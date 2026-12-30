import { VIEW_GEOMETRY_WGSL } from "../../gpu/ViewGeometryAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { DEFERRED_UNPACK_WGSL } from "../deferred_surface_read.js";
import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import {NATIVE_SURFACE_OCCLUSION_WGSL} from "../surface_occlusion.js";
import { CAUSTIC_PHYSICAL_GGX_WGSL } from "./caustic_physical_ggx.js";
import { FOG_CORE_TYPES_WGSL } from "../atmosphere/height_fog.js";
import { FOG_ANALYTIC_EXTINCTION_WGSL, FOG_LIGHT_AIR_TRANSMITTANCE_WGSL } from "../atmosphere/fog_analytic_extinction.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import { CAUSTIC_WORLD_EVENT_WGSL, CAUSTIC_WORLD_WRITE_WGSL,CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA } from "./caustic_world_product.js";
import { GPU_INSTANCE_RECORD_OFFSETS, GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { giMissingLeafFeedbackWgsl } from "../gi/gi_missing_leaf_feedback.js";
/**
 * M5 Per-Object Arbitrary-Triangle-Mesh Refractive Caustics (Directional Sun + Punctual Spot/Point)
 * (`Caustics/RefractivePhotonSplat`, Scope 384 + `Caustics/BilateralResolve`, Scope 385).
 *
 * WebGPU Core (`maxStorageBuffersPerShaderStage <= 8`) compliant:
 * - Uses 5-binding `@group(1)` Core-8 inline `Merged-CWBVH-8` (`4` read-only storage buffers + `1` uniform config),
 *   bringing total storage buffers in Scope 384 to `5 <= 8` and Scope 385 to `1 <= 8`.
 * - Dispatches tight per-caster photon grids (orthographic sun starting `8 cm` in front of each caster AABB +
 *   perspective punctual cones) in a single 3D dispatch (`id.z = emitterIndex`), unifying approach, upstream
 *   anyHit shadow check, internal TIR/exit, and receiver hit into STRICTLY ONE (`1`) `rfr_trace_ray` call site
 *   (`<= 44 VGPR`, `0 B` local-memory spill).
 * - Multi-slab photon tracing (up to 3 slabs = 6 interfaces) with smooth barycentric vertex normals, hollow-vessel &
 *   nested-glass support, Beer-Lambert absorption, Abbe RGB 3-wavelength Cauchy dispersion, and surface-area-conserving
 *   Jacobian flux deposition.
 * - Scope 385 performs a `3x3` octahedral-normal (`deferred_rt2`) + Reverse-Z depth bilateral resolve to prevent
 *   caustic bleeding across 90-degree corners.
 */
import { GI_CORE8_ALPHA_FLAGS } from "../gi/gi_core8_alpha.js";
import { GI_COMPACT_HIT_WGSL, giCwbvh8RefractTraceCore8InlineWgsl } from "../gi/gi_cwbvh8.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";
import {
  CAUSTICS_ALPHA_ABI_WGSL,
  CAUSTICS_ALPHA_INITIAL_MODE,
  CAUSTICS_ALPHA_TRACE_BINDINGS_WGSL,
  CAUSTICS_ALPHA_WORKGROUP,
  CAUSTICS_OUTCOME_WGSL
} from "./caustics_alpha_resume.js";

export const REFRACTIVE_CAUSTICS_GRID_DIM = 128;
export const REFRACTIVE_CAUSTICS_MAX_EMITTERS = 16;
export const REFRACTIVE_CAUSTICS_HEADER_WORDS = 48; // 192 B
export const REFRACTIVE_CAUSTICS_EMITTER_WORDS = 56; // 224 B, private source facts
export const REFRACTIVE_CAUSTICS_PARAMS_BYTES =
  (REFRACTIVE_CAUSTICS_HEADER_WORDS + REFRACTIVE_CAUSTICS_MAX_EMITTERS * REFRACTIVE_CAUSTICS_EMITTER_WORDS) * 4; // internal emitter table; 16 complete jobs
/** Fixed-point photon irradiance accumulator scale (1/4096 lux resolution, max ~1M lux before u32 overflow). */
export const REFRACTIVE_CAUSTICS_FP_SCALE = 4096.0;

export interface RefractiveCausticEmitterGpuJob {
  /** Directional: light plane center; Punctual: light world position. */
  readonly origin: readonly [number, number, number];
  /** Directional: cellAreaM2 (`spanU * spanV / gridDim^2`); Punctual: base tangent cell area (`tanUSpan * tanVSpan / gridDim^2`). */
  readonly cellMeasure: number;
  readonly basisU: readonly [number, number, number];
  readonly spanU: number;
  readonly basisV: readonly [number, number, number];
  readonly spanV: number;
  readonly basisDir: readonly [number, number, number];
  readonly maxTraceOrRangeM: number;
  /** Directional: ground sun irradiance (W/m^2); Punctual: radiant intensity `color * intensity` (W/sr). */
  readonly radiometry: readonly [number, number, number];
  readonly isPunctual: boolean;
  /** Physical emitter radius in meters for finite-sphere caustic stratification (0 = pinhole/sun). */
  readonly lightRadiusM?: number;
  readonly rectRightHalf?:readonly [number,number,number];
  readonly rectUpHalf?:readonly [number,number,number];
  readonly rectNormal?:readonly [number,number,number];
  readonly rectTwoSided?:boolean;
  readonly rectGlobalDirections?:boolean;
  readonly rectSmoothM2?:number;
  readonly sourceRangeM?:number;
  readonly tanUMid?: number;
  readonly tanVMid?: number;
  readonly cosOuter?: number;
  readonly invCosRange?: number;
  readonly spotAxis?: readonly [number, number, number];
  readonly isSpot?: boolean;
  /** Optional exclusive target caster world AABB so overlapping emitter grids never double-count adjacent casters. */
  readonly boxMin?: readonly [number, number, number];
  readonly boxMax?: readonly [number, number, number];
  readonly singleConvex?: boolean;
  readonly upstreamUnoccluded?: boolean;
  readonly sourceIdentity?:readonly[number,number,number,number];
  readonly casterIdentity?:readonly[number,number,number,number];
}

export interface RefractiveCausticsParamsInput {
  readonly viewProjection: Float32Array;
  readonly inverseViewProjection: Float32Array;
  readonly cameraPosition?: readonly [number, number, number];
  readonly preExposure: number;
  readonly width: number;
  readonly height: number;
  readonly gridDim?: number;
  readonly sampleSeed?:number;
  readonly sourceJobBase?:number;
  readonly sourceLease?:number;
  readonly sourceHasAir?:boolean;
  readonly sourceClouds?:boolean;
  readonly sunTanRadius?:number;
  readonly flags?: number;
  readonly accumCount?: number;
  readonly emitters?: readonly RefractiveCausticEmitterGpuJob[];
  // Legacy single-emitter fields retained for compatibility:
  readonly lightOrigin?: readonly [number, number, number];
  readonly cellAreaM2?: number;
  readonly lightTangentU?: readonly [number, number, number];
  readonly spanUM?: number;
  readonly lightTangentV?: readonly [number, number, number];
  readonly spanVM?: number;
  readonly lightDirToScene?: readonly [number, number, number];
  readonly maxTraceDistM?: number;
  readonly sunIrradiance?: readonly [number, number, number];
}

export function packRefractiveCausticsParams(
  input: RefractiveCausticsParamsInput,
  out = new ArrayBuffer(REFRACTIVE_CAUSTICS_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(out);
  const u32 = new Uint32Array(out);
  f32.fill(0);
  f32.set(input.viewProjection.subarray(0, 16), 0);
  f32.set(input.inverseViewProjection.subarray(0, 16), 16);

  const cam = input.cameraPosition ?? [0, 1.6, 4.0];
  f32[32] = cam[0];
  f32[33] = cam[1];
  f32[34] = cam[2];
  f32[35] = Math.min(Math.max(input.preExposure, 1e-6), 1e6);

  const w = Math.max(1, input.width >>> 0);
  const h = Math.max(1, input.height >>> 0);
  u32[36] = w;
  u32[37] = h;
  u32[38] = Math.max(1, (w + 1) >>> 1);
  u32[39] = Math.max(1, (h + 1) >>> 1);

  const fallbackEmitters: RefractiveCausticEmitterGpuJob[] =
    input.emitters !== undefined
      ? [...input.emitters]
      : input.lightOrigin &&
          input.lightTangentU &&
          input.lightTangentV &&
          input.lightDirToScene &&
          input.sunIrradiance
        ? [
            {
              origin: input.lightOrigin,
              cellMeasure: Math.max(input.cellAreaM2 ?? 1e-4, 1e-8),
              basisU: input.lightTangentU,
              spanU: Math.max(input.spanUM ?? 0.1, 0.02),
              basisV: input.lightTangentV,
              spanV: Math.max(input.spanVM ?? 0.1, 0.02),
              basisDir: input.lightDirToScene,
              maxTraceOrRangeM: Math.max(input.maxTraceDistM ?? 8.0, 0.5),
              radiometry: input.sunIrradiance,
              isPunctual: false
            }
          ]
        : [];

  if(fallbackEmitters.length>REFRACTIVE_CAUSTICS_MAX_EMITTERS)throw Error("caustic emitter ABI capacity exceeded; refusing truncated publication");
  const emitterCount = fallbackEmitters.length;
  u32[40] = Math.max(8, (input.gridDim ?? REFRACTIVE_CAUSTICS_GRID_DIM) >>> 0);
  u32[41] = emitterCount >>> 0;
  u32[42] = (input.flags ?? 0) >>> 0;
  u32[43] = (input.sampleSeed??0)>>>0;
  u32[44]=(input.sourceJobBase??0)>>>0;u32[45]=(input.sourceLease??0)>>>0;
  const accumDiv = Math.min(Math.max(input.accumCount ?? 1, 1), 255) >>> 0;
  f32[46]=input.sunTanRadius??0.00465;u32[47]=(Number(input.sourceHasAir===true)|(Number(input.sourceClouds===true)<<1)|(accumDiv<<8))>>>0;

  for (let i = 0; i < emitterCount; i++) {
    const e = fallbackEmitters[i]!;
    const base = REFRACTIVE_CAUSTICS_HEADER_WORDS + i * REFRACTIVE_CAUSTICS_EMITTER_WORDS;
    f32[base + 0] = e.origin[0];
    f32[base + 1] = e.origin[1];
    f32[base + 2] = e.origin[2];
    f32[base + 3] = Math.max(e.cellMeasure, 1e-9);

    f32[base + 4] = e.basisU[0];
    f32[base + 5] = e.basisU[1];
    f32[base + 6] = e.basisU[2];
    f32[base + 7] = Math.max(e.spanU, 1e-3);

    f32[base + 8] = e.basisV[0];
    f32[base + 9] = e.basisV[1];
    f32[base + 10] = e.basisV[2];
    f32[base + 11] = Math.max(e.spanV, 1e-3);

    f32[base + 12] = e.basisDir[0];
    f32[base + 13] = e.basisDir[1];
    f32[base + 14] = e.basisDir[2];
    f32[base + 15] = e.isPunctual ? e.maxTraceOrRangeM : Math.max(e.maxTraceOrRangeM, 0.25);

    f32[base + 16] = Math.max(e.radiometry[0], 0);
    f32[base + 17] = Math.max(e.radiometry[1], 0);
    f32[base + 18] = Math.max(e.radiometry[2], 0);
    // Encode finite punctual emitter radius cleanly above 1.0 so `im.w > 0.5` remains unchanged for punctual mode.
    f32[base + 19] = e.isPunctual ? 1.0 + Math.min(Math.max(e.lightRadiusM ?? 0, 0), 10.0) : 0.0;

    f32[base + 20] = e.tanUMid ?? 0.0;
    f32[base + 21] = e.tanVMid ?? 0.0;
    f32[base + 22] = e.cosOuter ?? -1.0;
    f32[base + 23] = e.invCosRange ?? 1.0;

    const axis = e.spotAxis ?? e.basisDir;
    f32[base + 24] = axis[0];
    f32[base + 25] = axis[1];
    f32[base + 26] = axis[2];
    f32[base + 27] = e.isSpot ? 1.0 : 0.0;

    if (e.boxMin && e.boxMax) {
      f32[base + 28] = e.boxMin[0];
      f32[base + 29] = e.boxMin[1];
      f32[base + 30] = e.boxMin[2];
      f32[base + 31] = 1.0;
      f32[base + 32] = e.boxMax[0];
      f32[base + 33] = e.boxMax[1];
      f32[base + 34] = e.boxMax[2];
      f32[base + 35] = (e.singleConvex ? 1.0 : 0.0) + (e.upstreamUnoccluded ? 2.0 : 0.0);
    } else {
      f32[base + 31] = 0.0;
    }
    const rr=e.rectRightHalf??[0,0,0],ru=e.rectUpHalf??[0,0,0],rn=e.rectNormal??[0,0,0];
    f32.set(rr,base+36);f32[base+39]=e.rectSmoothM2??0;
    f32.set(ru,base+40);f32[base+43]=e.sourceRangeM??e.maxTraceOrRangeM;
    f32.set(rn,base+44);f32[base+47]=e.rectNormal?(e.rectTwoSided?2:1)*(e.rectGlobalDirections?-1:1):0;
    u32.set(e.sourceIdentity??[0xffffffff,0,0xffffffff,0],base+48);u32.set(e.casterIdentity??[0xffffffff,0xffffffff,0xffffffff,0xffffffff],base+52);
  }
  return out;
}

/**
 * Pure CPU energy-conservation verification of photon flux deposition:
 * total deposited irradiance integrated over receiver surface area `sum(E_px * A_px)` equals
 * total incident transmitted photon flux `sum(Phi_photon * T_1 * T_2 * T_vol)`.
 */
export function evaluateRefractiveCausticFluxCpu(input: {
  readonly sunIrradiance: readonly [number, number, number];
  readonly cellAreaM2: number;
  readonly pixelFootprintAreaM2: number;
  readonly fresnelEntry: number;
  readonly fresnelExit: number;
  readonly beerLambert: readonly [number, number, number];
  readonly cosReceiver: number;
}): readonly [number, number, number] {
  const t12 = Math.max(0, 1 - input.fresnelEntry) * Math.max(0, 1 - input.fresnelExit);
  const cosR = Math.min(Math.max(input.cosReceiver, 0), 1);
  const areaRatio = input.cellAreaM2 / Math.max(input.pixelFootprintAreaM2, input.cellAreaM2 * 0.08);
  return [
    input.sunIrradiance[0] * t12 * input.beerLambert[0] * cosR * areaRatio,
    input.sunIrradiance[1] * t12 * input.beerLambert[1] * cosR * areaRatio,
    input.sunIrradiance[2] * t12 * input.beerLambert[2] * cosR * areaRatio
  ];
}

const CAUSTICS_PARAMS_STRUCT_WGSL = /* wgsl */ `
struct CausticEmitterGpu {
  origin_area: vec4f,
  u_span: vec4f,
  v_span: vec4f,
  dir_max_t: vec4f,
  irr_mode: vec4f,
  cone_uv_mid: vec4f,
  spot_axis: vec4f,
  box_min: vec4f,
  box_max: vec4f,
  rect_right_smooth:vec4f,
  rect_up_range:vec4f,
  rect_normal_sides:vec4f,
  source_identity:vec4u,
  caster_identity:vec4u,
}

struct RefractiveCausticsParams {
  view_proj: mat4x4f,
  inv_view_proj: mat4x4f,
  cam_pre_exp: vec4f,
  dims_half: vec4u,
  grid_counts: vec4u,
  world_meta:vec4u, // global job base, source lease, actual solar tan-half, reserved
  emitters: array<CausticEmitterGpu, ${REFRACTIVE_CAUSTICS_MAX_EMITTERS}>,
}
`;

const CAUSTICS_COMMON_MATH_WGSL = /* wgsl */ `
fn caustics_fresnel(cos_i_in: f32, eta_i: f32, eta_t: f32) -> f32 {
  let ci = clamp(abs(cos_i_in), 0.0, 1.0);
  let sin2_i = max(0.0, 1.0 - ci * ci);
  let eta = eta_i / max(eta_t, 1.0e-6);
  let sin2_t = eta * eta * sin2_i;
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let ct = sqrt(max(0.0, 1.0 - sin2_t));
  let rs = (eta_i * ci - eta_t * ct) / max(eta_i * ci + eta_t * ct, 1.0e-6);
  let rp = (eta_t * ci - eta_i * ct) / max(eta_t * ci + eta_i * ct, 1.0e-6);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

fn caustics_wavelength_ior(ior_d: f32, dispersion: f32, channel: u32) -> f32 {
  if (dispersion <= 1.0e-3 || ior_d <= 1.001) {
    return ior_d;
  }
  let delta_fc = (ior_d - 1.0) * (dispersion * 0.05);
  if (channel == 0u) {
    return max(1.001, ior_d - 0.305 * delta_fc);
  }
  if (channel == 2u) {
    return max(1.001, ior_d + 0.695 * delta_fc);
  }
  return ior_d;
}

fn caustics_ray_hits_box(
  orig: vec3f,
  dir: vec3f,
  bmin: vec3f,
  bmax: vec3f,
  tmax: f32,
  out_tn: ptr<function, f32>,
  out_tf: ptr<function, f32>
) -> bool {
  let safe_d = select(dir, select(vec3f(1.0e-18), vec3f(-1.0e-18), dir < vec3f(0.0)), abs(dir) < vec3f(1.0e-18));
  let inv_d = vec3f(1.0) / safe_d;
  let t0 = (bmin - orig) * inv_d;
  let t1 = (bmax - orig) * inv_d;
  let lo = min(t0, t1);
  let hi = max(t0, t1);
  let tn = max(0.0, max(lo.x, max(lo.y, lo.z)));
  let tf = min(tmax, min(hi.x, min(hi.y, hi.z)));
  *out_tn = tn;
  *out_tf = tf;
  return tn <= tf;
}

fn caustics_hash_word(s:u32)->u32{
  var h=s;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;h^=h>>16u;return h;
}
fn caustics_hash(s:u32)->f32{return (f32(caustics_hash_word(s)>>9u)+0.5)/8388608.0;}
fn caustics_rect_stratum(ix:u32,iy:u32,grid_dim:u32)->vec2u{
  let half_grid=grid_dim/2u;
  return vec2u(ix/half_grid,iy/half_grid);
}
fn caustics_source_origin(ix:u32,iy:u32,ez:u32,grid_dim:u32)->vec3f{
  let rns=params.emitters[ez].rect_normal_sides;
  let oa=params.emitters[ez].origin_area;
  if rns.w==0.0{return oa.xyz;}
  let stratum=caustics_rect_stratum(ix,iy,grid_dim);
  let seed=params.grid_counts.w^(ez*0x85ebca6bu)^(stratum.x*0x9e3779b9u)^(stratum.y*0xc2b2ae35u);
  let uv=(vec2f(stratum)+vec2f(caustics_hash(seed^0x2c1b3c6du),caustics_hash(seed^0x297a2d39u)))*0.5;
  let rrs=params.emitters[ez].rect_right_smooth;
  let rur=params.emitters[ez].rect_up_range;
  return oa.xyz+rrs.xyz*(2.0*uv.x-1.0)+rur.xyz*(2.0*uv.y-1.0);
}
fn caustics_eval_photon_flux(ix: u32, iy: u32, ez: u32, grid_dim: u32, out_orig: ptr<function, vec3f>, out_dir: ptr<function, vec3f>) -> vec3f {
  var u_norm = (f32(ix) + 0.5) / f32(grid_dim) - 0.5;
  var v_norm = (f32(iy) + 0.5) / f32(grid_dim) - 0.5;
  let rect=params.emitters[ez].rect_normal_sides;
  if abs(rect.w)>0.5{
    // All lanes of an 8x4 Jacobian group share one actual source point.
    // The four independent source-corner strata each span the complete
    // conservative direction domain; their combined measure is still A*dOmega.
    let hg=grid_dim/2u;let st=caustics_rect_stratum(ix,iy,grid_dim);
    let seed=params.grid_counts.w^(ez*0x85ebca6bu)^(st.x*0x9e3779b9u)^(st.y*0xc2b2ae35u);
    u_norm=(f32(ix%hg)+caustics_hash(seed^0xab731de5u))/f32(hg)-0.5;
    v_norm=(f32(iy%hg)+caustics_hash(seed^0x37f19b13u))/f32(hg)-0.5;
  }
  let oa = params.emitters[ez].origin_area;
  let us = params.emitters[ez].u_span;
  let vs = params.emitters[ez].v_span;
  let dm = params.emitters[ez].dir_max_t;
  let im = params.emitters[ez].irr_mode;
  // Deterministic 4x4 spatial stratification across the finite physical emitter disk (zero temporal flicker):
  let cell_idx = (ix & 3u) + ((iy & 3u) * 4u);
  let perm = (cell_idx * 7u + ((ix >> 2u) * 5u) + ((iy >> 2u) * 11u)) & 15u;
  let sx = (f32(perm & 3u) + 0.5) * 0.25;
  let sy = (f32(perm >> 2u) + 0.5) * 0.25;
  let disk_r = sqrt(sx);
  let disk_ang = sy * 6.28318530718;
  let disk_vec = us.xyz * cos(disk_ang) + vs.xyz * sin(disk_ang);
  if (im.w <= 0.5) {
    let base_orig = oa.xyz + us.xyz * (u_norm * us.w) + vs.xyz * (v_norm * vs.w);
    // Exact 0.533 deg physical solar disk stratification (half-angle = 0.00465 rad) smooths faceted TIR ripples.
    let tanHalf=bitcast<f32>(params.world_meta.z);let sun_d=normalize(dm.xyz+disk_vec*(disk_r*tanHalf));
    *out_orig = base_orig;
    *out_dir = sun_d;
    // Source plane normal is dm.xyz; quadrature over tangent disk with
    // actual solid-angle Jacobian and projected source-plane cosine.
    let c=dot(sun_d,dm.xyz);return im.rgb*oa.w*select(1.0,(1.0+tanHalf*tanHalf)*c*c*c*c,(params.grid_counts.z&2u)!=0u);
  }
  let cm = params.emitters[ez].cone_uv_mid;
  let sa = params.emitters[ez].spot_axis;
  let tan_u = cm.x + u_norm * us.w;
  let tan_v = cm.y + v_norm * vs.w;
  let base_ray = dm.xyz + us.xyz * tan_u + vs.xyz * tan_v;
  var d = normalize(base_ray);
  *out_orig = caustics_source_origin(ix,iy,ez,grid_dim);
  let sec2 = 1.0 + tan_u * tan_u + tan_v * tan_v;
  var d_omega = oa.w / (sec2 * sqrt(sec2));
  if rect.w<0.0{
    // A pole-crossing yet spatially separated source uses the complete
    // hemisphere (or sphere), with uniform solid-angle cell measure.
    let z=select(u_norm+0.5,2.0*u_norm,abs(rect.w)>1.5);
    let phi=6.28318530718*(v_norm+0.5);let r=sqrt(max(0.0,1.0-z*z));
    d=normalize(normalize(params.emitters[ez].rect_right_smooth.xyz)*(r*cos(phi))+normalize(params.emitters[ez].rect_up_range.xyz)*(r*sin(phi))+rect.xyz*z);
    d_omega=oa.w;
  }
  *out_dir = d;
  if abs(rect.w)>0.5{
    let cos_emit=select(max(dot(rect.xyz,d),0.0),abs(dot(rect.xyz,d)),abs(rect.w)>1.5);
    let area=4.0*length(cross(params.emitters[ez].rect_right_smooth.xyz,params.emitters[ez].rect_up_range.xyz));
    return im.rgb*(area*cos_emit*d_omega);
  }
  var spot_w = 1.0;
  if (sa.w > 0.5) {
    let cd = dot(d, normalize(sa.xyz));
    let t_cone = clamp((cd - cm.z) * cm.w, 0.0, 1.0);
    spot_w = t_cone * t_cone * (3.0 - 2.0 * t_cone);
  }
  if (spot_w <= 0.0) {
    return vec3f(0.0);
  }
  return im.rgb * (spot_w * d_omega);
}

fn caustics_source_measure(ez:u32,initialDirection:vec3f)->f32{
 let oa_w=params.emitters[ez].origin_area.w;
 if params.emitters[ez].irr_mode.w<=.5{return oa_w;}
 var m=oa_w;
 let rns_w=params.emitters[ez].rect_normal_sides.w;
 if rns_w>=0.0{let c=max(dot(initialDirection,params.emitters[ez].dir_max_t.xyz),0.0);m*=c*c*c;}
 if abs(rns_w)>.5{m*=4.0*length(cross(params.emitters[ez].rect_right_smooth.xyz,params.emitters[ez].rect_up_range.xyz));}
 return m;
}
fn caustics_oct_pack(n_in: vec3f) -> u32 {
  let n = normalize(n_in);
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-8);
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return pack2x16snorm(clamp(p, vec2f(-1.0), vec2f(1.0)));
}

fn caustics_oct_unpack(w: u32) -> vec3f {
  let e = unpack2x16snorm(w);
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}
`;

// Shared ordinary/alpha deposition, with unbiased rounding of the existing
// physical tap weight. Every channel's independent hashed draw has a stable
// original photon/tap identity. Compare fractional f32 bits in 24-bit chunks
// so even a small positive fraction is not deterministically below a RNG grid.
const CAUSTICS_FIXED_POINT_DEPOSIT_WGSL=/* wgsl */ `
fn caustics_round_up(fracIn:f32,seed:u32)->bool{
  var frac=fracIn;
  for(var i=0u;i<7u;i++){
    if !(frac>0.0){return false;}
    let scaled=frac*16777216.0;let whole=u32(floor(scaled));
    let draw=caustics_hash_word(seed^((i+1u)*0x9e3779b9u))&0xffffffu;
    if draw<whole{return true;}if draw>whole{return false;}
    frac=scaled-f32(whole);
  }
  return false;
}
fn caustics_deposit_tap(baseIdx:u32,irr:vec3f,weight:f32,photonSeed:u32)->bool{
  var deposited=false;
  for(var c=0u;c<3u;c++){
    let val=irr[c]*(weight*${REFRACTIVE_CAUSTICS_FP_SCALE});
    if !(val>=0.0&&val<4294967296.0){atomicAdd(&caustic_indirect[3],1u);continue;}
    let whole=floor(val);let seed=photonSeed^(baseIdx*0xc2b2ae35u)^((c+1u)*0x85ebca6bu);
    let q=u32(whole)+select(0u,1u,caustics_round_up(val-whole,seed));
    if q==0u{continue;}
    let dst=baseIdx+c;
    if dst>=arrayLength(&caustic_accum){atomicAdd(&caustic_indirect[3],1u);continue;}
    // Exact checked addition. An unrepresentable accumulated result remains
    // pending and the last representable value is never silently wrapped.
    var prev=atomicLoad(&caustic_accum[dst]);
    // At most 128*128*16 = 262,144 photons in a dispatch can touch any single word once;
    // when prev < 0x80000000u and q <= 8191u, prev + 262144*8191 <= 0xfffffeffu < 0xffffffffu,
    // proving hardware atomicAdd cannot wrap u32 and eliminating O(N^2) CAS focal contention.
    if (q <= 8191u && prev < 0x80000000u) {
      _ = atomicAdd(&caustic_accum[dst], q);
      deposited = true;
      continue;
    }
    loop{
      if prev>0xffffffffu-q{atomicAdd(&caustic_indirect[3],1u);break;}
      let result=atomicCompareExchangeWeak(&caustic_accum[dst],prev,prev+q);
      if result.exchanged{deposited=true;break;}
      prev=result.old_value;
    }
  }
  return deposited;
}
`;

const CAUSTICS_PHYSICAL_SOURCE_WGSL=/* wgsl */`
override caustic_world_primary:bool=false;
${CAUSTIC_PHYSICAL_GGX_WGSL}
${FOG_CORE_TYPES_WGSL}
${FOG_ANALYTIC_EXTINCTION_WGSL}
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_LIGHT_AIR_TRANSMITTANCE_WGSL}
@group(0) @binding(7) var<uniform> caustic_fog:FogParameters;
@group(0) @binding(8) var<uniform> caustic_air:PhysicalEnvironmentParameters;
@group(0) @binding(9) var caustic_air_trans:texture_2d<f32>;
@group(0) @binding(10) var caustic_air_sampler:sampler;
fn caustic_source_geometry_qualified(hit:GiCwbvh8RefractHit,compact:vec4u)->bool{
 if !hit.hit||(shi_inst_flags(hit.ordinal)&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u{return false;}
 let cluster=compact.z>>7u;let at=shi_core_meta_base()+cluster*8u;
 if cluster>=shi_core_cfg.offsets1.w||at>=arrayLength(&shi_core_meta)||8u>arrayLength(&shi_core_meta)-at{return false;}
 let h1=shi_core_meta[at+1u];let h2=shi_core_meta[at+2u];let format=(h2>>24u)&255u;
 // Constant source material still has a vertex-color operand. Prove
 // absence from the actual resident cluster; never assume a mesh default.
 return (h1&0x80000000u)!=0u&&(format&32u)==0u;
}
fn caustic_physical_air_segment(a:vec3f,b:vec3f)->vec4f{
 let d=b-a;let distance=length(d);if distance==0.0{return vec4f(1);}
 if !(distance>0.0&&distance<3.402823466e38){return vec4f(0);}
 if (params.world_meta.w&1u)!=0u{return fog_light_source_transmittance(a,d/distance,distance,caustic_fog,caustic_air,caustic_air_trans,caustic_air_sampler);}
 return fog_light_analytic_transmittance(a,d/distance,distance,false,caustic_fog);
}
fn caustic_physical_solar(p:vec3f,d:vec3f)->vec4f{
 // Header solar irradiance already owns independent atmospheric source.
 // Cloud direct transport is not a camera-independent receipt here yet.
 if (params.world_meta.w&2u)!=0u{return vec4f(0);}
 return fog_light_solar_transmittance(p,-d,caustic_fog);
}
fn caustic_physical_seed(ix:u32,iy:u32,ez:u32,step:u32)->u32{
 return params.grid_counts.w^((params.world_meta.x+ez)*0x9e3779b9u)^(ix*0x85ebca6bu)^(iy*0xc2b2ae35u)^(step*0x27d4eb2du);
}
`;
const CAUSTICS_RECEIVER_IDENTITY_WGSL=/* wgsl */`
fn caustics_receiver_identity(hit:GiCwbvh8RefractHit)->vec4u{
 let b=shi_core_cfg.offsets0.z+hit.ordinal*${GPU_INSTANCE_RECORD_STRIDE/4}u;
 return vec4u(hit.ordinal,hit.matSlot,shi_core_meta[b+${GPU_INSTANCE_RECORD_OFFSETS.product_table_slot/4}u],shi_core_meta[b+${GPU_INSTANCE_RECORD_OFFSETS.bounds_min/4+3}u]);
}
`;
const CAUSTICS_JACOBIAN_AND_SPLAT_WGSL = /* wgsl */ `
  let e_oct = unpack2x16snorm(recv_normal_oct);
  var rv = vec3f(e_oct.x, e_oct.y, 1.0 - abs(e_oct.x) - abs(e_oct.y));
  if (rv.z < 0.0) {
    let fld = (1.0 - abs(rv.yx)) * select(vec2f(-1.0), vec2f(1.0), rv.xy >= vec2f(0.0));
    rv = vec3f(fld.x, fld.y, rv.z);
  }
  let recv_normal = normalize(rv);
  let measureNormal=select(recv_normal,recv_geom_normal,(params.grid_counts.z&2u)!=0u);
  let cos_recv=clamp(-dot(cur_dir,measureNormal),0.0,1.0);
  if !(cos_recv>=0.0&&cos_recv<=1.0){atomicAdd(&caustic_indirect[3],1u);return;}
  if cos_recv<=0.0{return;}

  // Workgroup-local coplanar Jacobian photon beam footprint area (512 B LDS):
  // Focused caustics keep sharp 2x2 bilinear energy conservation; strongly diverged rays use their true
  // physical beam area + 3x3/5x5 smoothing so stray edge/bevel photons never produce isolated polka-dots.
  let lx = local_id.x;
  let ly = local_id.y;
  var du_len = -1.0;
  var dv_len = -1.0;
  var du_vec = vec3f(0.0);
  var dv_vec = vec3f(0.0);
  if (lx + 1u < 8u) {
    let nb = wg_recv_pos[ly * 8u + (lx + 1u)];
    if (nb.w > 0.5) {
      let d = nb.xyz - recv_pos;
      let l = length(d);
      if (abs(dot(d, recv_normal)) <= max(0.025, 0.35 * l) && (du_len < 0.0 || l < du_len)) {
        du_len = l;
        du_vec = d;
      }
    }
  }
  if (lx > 0u) {
    let nb = wg_recv_pos[ly * 8u + (lx - 1u)];
    if (nb.w > 0.5) {
      let d = recv_pos - nb.xyz;
      let l = length(d);
      if (abs(dot(d, recv_normal)) <= max(0.025, 0.35 * l) && (du_len < 0.0 || l < du_len)) {
        du_len = l;
        du_vec = d;
      }
    }
  }
  if (ly + 1u < 4u) {
    let nb = wg_recv_pos[(ly + 1u) * 8u + lx];
    if (nb.w > 0.5) {
      let d = nb.xyz - recv_pos;
      let l = length(d);
      if (abs(dot(d, recv_normal)) <= max(0.025, 0.35 * l) && (dv_len < 0.0 || l < dv_len)) {
        dv_len = l;
        dv_vec = d;
      }
    }
  }
  if (ly > 0u) {
    let nb = wg_recv_pos[(ly - 1u) * 8u + lx];
    if (nb.w > 0.5) {
      let d = recv_pos - nb.xyz;
      let l = length(d);
      if (abs(dot(d, recv_normal)) <= max(0.025, 0.35 * l) && (dv_len < 0.0 || l < dv_len)) {
        dv_len = l;
        dv_vec = d;
      }
    }
  }
  let has_2d_jacobian = du_len >= 0.0 && dv_len >= 0.0;
  var beam_area = 0.0;
  if (has_2d_jacobian) {
    beam_area = length(cross(du_vec, dv_vec));
  } else if (du_len >= 0.0) {
    beam_area = du_len * du_len;
  } else if (dv_len >= 0.0) {
    beam_area = dv_len * dv_len;
  } else {
    beam_area = 0.04;
  }

  var dummy_o = vec3f(0.0);
  var dummy_d = vec3f(0.0);
  var photon_flux = caustics_eval_photon_flux(id.x, id.y, ez, grid_dim, &dummy_o, &dummy_d);
  let is_punctual = params.emitters[ez].irr_mode.w > 0.5;
  if (is_punctual) {
    let rrs=params.emitters[ez].rect_right_smooth;
    let rur=params.emitters[ez].rect_up_range;
    var delta=recv_pos-dummy_o;var range_delta=delta;
    if abs(params.emitters[ez].rect_normal_sides.w)>0.5{
      let rr=rrs.xyz;let uu=rur.xyz;let rel=recv_pos-params.emitters[ez].origin_area.xyz;
      let u=clamp(dot(rel,rr)/max(dot(rr,rr),1e-12),-1.0,1.0);
      let v=clamp(dot(rel,uu)/max(dot(uu,uu),1e-12),-1.0,1.0);
      range_delta=rel-rr*u-uu*v;
    }
    // Same authored quadratic attenuation as the existing light law,
    // evaluated at the sampled emitter position, not the caster center.
    let d2=dot(delta,delta);let smoothM2=rrs.w;
    if smoothM2>0.0{photon_flux*=d2/(d2+smoothM2);}
    let range=rur.w;
    if range>0.0&&range<1e18{
      let ratio2=dot(range_delta,range_delta)/(range*range);
      let win=max(0.0,1.0-ratio2*ratio2);
      photon_flux*=win*win;
      if win<=0.0{return;}
    }
  }
  let throughput=select(vec3f(unpack2x16float(packed_th.x),unpack2x16float(packed_th.y).x),physicalTh,(params.grid_counts.z&2u)!=0u);
  if (params.grid_counts.z&2u)!=0u{
    var du=vec3f(0);var dv=vec3f(0);var uValid=false;var vValid=false;
    for(var axis=0u;axis<2u;axis++){
      for(var sign=0u;sign<2u;sign++){
        let x=i32(lx)+select(0,select(-1,1,sign==1u),axis==0u);
        let y=i32(ly)+select(0,select(-1,1,sign==1u),axis==1u);
        if x<0||x>=8||y<0||y>=4{continue;}
        let nb=u32(y*8+x);
        if wg_recv_pos[nb].w<=0.5||any(wg_recv_identity[nb]!=recv_identity)||wg_recv_primitive[nb]!=recv_primitive{continue;}
        let diff=wg_recv_pos[nb].xyz-recv_pos;
        if axis==0u{if !uValid||length(diff)<length(du){du=diff;uValid=true;}}
        else{if !vValid||length(diff)<length(dv){dv=diff;vValid=true;}}
      }
    }
    let footprint=select(0.0,abs(dot(cross(du,dv),recv_geom_normal)),uValid&&vValid&&(recv_path_flags&32u)!=0u);
    let flux=photon_flux*throughput;
    if all(flux>=vec3f(0))&&all(flux<=vec3f(3.402823466e38))&&any(flux>vec3f(0)){
      let pathFlags=recv_path_flags|select(0u,4u,footprint>0.0)|select(0u,16u,is_punctual);
      caustic_world_append(CausticWorldEvent(vec4f(recv_pos,recv_bary.x),vec4f(recv_geom_normal,recv_bary.y),
        vec4f(-cur_dir,footprint),vec4f(flux,caustics_source_measure(ez,dummy_d)),recv_identity,
        vec4u(recv_primitive,params.world_meta.x+ez,id.y*grid_dim+id.x,pathFlags)));
    }else if !all(flux>=vec3f(0))||!all(flux<=vec3f(3.402823466e38)){caustic_world_job_pending(params.world_meta.x+ez);}
    return;
  }
  let min_patch_area = select(params.emitters[ez].origin_area.w * 0.20, 1.0e-5, is_punctual);

  let clip = params.view_proj * vec4f(recv_pos, 1.0);
  if (clip.w <= 1.0e-4) {
    return;
  }
  let ndc = clip.xy / clip.w;
  let sample_uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (any(sample_uv < vec2f(0.0)) || any(sample_uv >= vec2f(1.0))) {
    return;
  }
  let full_px = clamp(vec2i(sample_uv * vec2f(params.dims_half.xy)), vec2i(0), vec2i(params.dims_half.xy) - vec2i(1));
  let screen_rz = textureLoad(scene_depth, full_px, 0);
  let hit_rz = clip.z / clip.w;
  if (!(screen_rz > 0.0 && screen_rz <= 1.0) || abs(hit_rz - screen_rz) > max(screen_rz * 0.015, 2.5e-5)) {
    return;
  }

  let half_dims = params.dims_half.zw;
  let px_u_world = params.inv_view_proj * vec4f(ndc + vec2f(4.0 / f32(params.dims_half.x), 0.0), hit_rz, 1.0);
  let px_v_world = params.inv_view_proj * vec4f(ndc + vec2f(0.0, 4.0 / f32(params.dims_half.y)), hit_rz, 1.0);
  let dp_u = px_u_world.xyz / max(px_u_world.w, 1.0e-6) - recv_pos;
  let dp_v = px_v_world.xyz / max(px_v_world.w, 1.0e-6) - recv_pos;
  let perp_cam_area = length(cross(dp_u, dp_v));
  let view_dir_to_cam = normalize(params.cam_pre_exp.xyz - recv_pos);
  let ndotv_cam = dot(recv_normal, view_dir_to_cam); if (ndotv_cam <= 1.0e-3) { return; } let cos_cam = max(ndotv_cam, 0.16);
  let surface_patch_area = max(perp_cam_area / cos_cam, min_patch_area);
  // Smoothly transition from razor-sharp 2x2 bilinear splat (focused solar caustics) to 3x3 or 5x5
  // energy-conserving footprint (finite-radius punctual lights or strongly diverged rays) so regular
  // photon lattices never create period-8 banding on close receivers while strictly conserving flux Phi.
  let diverge_ratio = beam_area / max(surface_patch_area, 1.0e-6);
  if (is_punctual && (!has_2d_jacobian || diverge_ratio >= 44.0)) {
    return;
  }
  let use_5x5_splat = is_punctual;
  let use_wide_splat = is_punctual || diverge_ratio > 2.2;
  // Enforce true physical Jacobian beam footprint when a strongly diverged grazing photon spans more than
  // the splat kernel support (7.5 half-res cells for 3x3, 18.0 for 5x5) so isolated rays never spike dots
  // while focused caustics keep 100% strict flux conservation (sum(w) = 1.0).
  let cap_mult = select(7.5, 18.0, is_punctual);
  let cap_area = beam_area * (1.0 / cap_mult);
  let eff_denom_area = select(surface_patch_area, max(surface_patch_area, cap_area), diverge_ratio > cap_mult);
  let punc_diverge_taper = select(1.0, smoothstep(44.0, 20.0, diverge_ratio), is_punctual);
  let deposit_irr = ((photon_flux * throughput) * punc_diverge_taper) / eff_denom_area;
  if (max(deposit_irr.r, max(deposit_irr.g, deposit_irr.b)) <= 0.0) {
    return;
  }

  let half_pos = sample_uv * vec2f(half_dims) - vec2f(0.5);
  let half_base = vec2i(floor(half_pos));
  let half_frac = fract(half_pos);
  var any_deposited = false;
  let photonSeed=params.grid_counts.w^(ez*0x27d4eb2du)^(id.x*0x165667b1u)^(id.y*0xd3a2646cu);
  if (!use_wide_splat) {
    for (var oy = 0; oy <= 1; oy++) {
      for (var ox = 0; ox <= 1; ox++) {
        let half_coord = half_base + vec2i(ox, oy);
        if (half_coord.x >= 0 && half_coord.y >= 0 && u32(half_coord.x) < half_dims.x && u32(half_coord.y) < half_dims.y) {
          let bilinear_w = select(1.0 - half_frac.x, half_frac.x, ox == 1) * select(1.0 - half_frac.y, half_frac.y, oy == 1);
          if (bilinear_w > 0.0) {
            let base_idx=(u32(half_coord.y)*half_dims.x+u32(half_coord.x))*3u;
          if caustics_deposit_tap(base_idx,deposit_irr,bilinear_w,photonSeed){any_deposited=true;}
          }
        }
      }
    }
  } else if (use_5x5_splat) {
    // Normalized 1D Gaussian (sigma = 1.45 half-res px, sum = 1.0) eliminates 4-half-res-px lattice banding.
    let center_coord = vec2i(round(half_pos));
    for (var oy = -2; oy <= 2; oy++) {
      let ay = abs(oy);
      let wy = select(select(0.11533, 0.23538, ay == 1), 0.29858, ay == 0);
      for (var ox = -2; ox <= 2; ox++) {
        let half_coord = center_coord + vec2i(ox, oy);
        if (half_coord.x >= 0 && half_coord.y >= 0 && u32(half_coord.x) < half_dims.x && u32(half_coord.y) < half_dims.y) {
          let ax = abs(ox);
          let wx = select(select(0.11533, 0.23538, ax == 1), 0.29858, ax == 0);
          let kw = wy * wx;
          let base_idx = (u32(half_coord.y) * half_dims.x + u32(half_coord.x)) * 3u;
          if (caustics_deposit_tap(base_idx, deposit_irr, kw, photonSeed)) {
            any_deposited = true;
          }
        }
      }
    }
  } else {
    let center_coord = vec2i(round(half_pos));
    for (var oy = -1; oy <= 1; oy++) {
      for (var ox = -1; ox <= 1; ox++) {
        let half_coord = center_coord + vec2i(ox, oy);
        if (half_coord.x >= 0 && half_coord.y >= 0 && u32(half_coord.x) < half_dims.x && u32(half_coord.y) < half_dims.y) {
          let kw = select(select(0.0625, 0.125, ox == 0 || oy == 0), 0.25, ox == 0 && oy == 0);
          let base_idx=(u32(half_coord.y)*half_dims.x+u32(half_coord.x))*3u;
          if caustics_deposit_tap(base_idx,deposit_irr,kw,photonSeed){any_deposited=true;}
        }
      }
    }
  }
  if (any_deposited) {
    let tiles_w = i32((params.dims_half.x + 7u) >> 3u);
    let tiles_h = i32((params.dims_half.y + 7u) >> 3u);
    let pad_t = select(select(2, 3, use_wide_splat), 4, use_5x5_splat);
    let tx0 = (half_base.x - pad_t) >> 2;
    let tx1 = (half_base.x + pad_t + 1) >> 2;
    let ty0 = (half_base.y - pad_t) >> 2;
    let ty1 = (half_base.y + pad_t + 1) >> 2;
    for (var ty = ty0; ty <= ty1; ty++) {
      for (var tx = tx0; tx <= tx1; tx++) {
        caustics_mark_screen_tile(tx, ty, tiles_w, tiles_h);
      }
    }
  }
`;

// Reach of the actual current query root, not a camera or nominal metre
// budget. A malformed/unrepresentable extent stays pending, never an escape.
const CAUSTICS_WORLD_REACH_WGSL = /* wgsl */ `
fn caustics_world_reach(origin:vec3f)->f32 {
  let leaves=shi_core_cfg.limits.w;
  if leaves==0u||leaves>0x80000u||shi_core_cfg.offsets0.y<shi_core_cfg.offsets0.x||leaves*16u>shi_core_cfg.offsets0.y-shi_core_cfg.offsets0.x{return -1.0;}
  let root=shi_load_top(1u);
  if any(root.low>root.high)||!all(abs(root.low)<vec3f(1.0e29))||!all(abs(root.high)<vec3f(1.0e29)){return -1.0;}
  let ext=max(abs(root.low-origin),abs(root.high-origin));
  let pad=max(max(abs(root.low),abs(root.high)),vec3f(1.0))*1.0e-5+vec3f(1.0e-4);
  let reach=length(ext+pad)+0.001;
  return select(-1.0,max(reach,0.025),reach<64999.0);
}
`;

export function refractiveCausticsSplatWgsl(withWpo = false, partial = false): string {
  return /* wgsl */ `
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(32, 1, 14, false, withWpo), partial)}
${GI_COMPACT_HIT_WGSL}
${CAUSTICS_WORLD_REACH_WGSL}
${CAUSTICS_PARAMS_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: RefractiveCausticsParams;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read_write> caustic_accum: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> caustic_tile_words: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> caustic_indirect: array<atomic<u32>>;
@group(0) @binding(5) var caustic_active_tiles: texture_storage_2d<r32uint, write>;
@group(0) @binding(6) var<storage,read_write> caustic_world:CausticWorldArena;
${CAUSTIC_WORLD_WRITE_WGSL}
${CAUSTICS_RECEIVER_IDENTITY_WGSL}
${CAUSTICS_PHYSICAL_SOURCE_WGSL}

fn caustics_mark_screen_tile(tx: i32, ty: i32, tiles_w: i32, tiles_h: i32) {
  if (tx < 0 || ty < 0 || tx >= tiles_w || ty >= tiles_h) {
    return;
  }
  let tile_idx = u32(ty * tiles_w + tx);
  let word_idx = tile_idx >> 5u;
  let bit = 1u << (tile_idx & 31u);
  let prev = atomicOr(&caustic_tile_words[word_idx], bit);
  if ((prev & bit) == 0u) {
    let slot = atomicAdd(&caustic_indirect[0], 1u);
    if (slot < 65536u) {
      textureStore(
        caustic_active_tiles,
        vec2i(i32(slot & 255u), i32(slot >> 8u)),
        vec4u((u32(ty) << 16u) | u32(tx), 0u, 0u, 0u)
      );
    } else {
      atomicAdd(&caustic_indirect[3], 1u);
    }
  }
}

${CAUSTICS_COMMON_MATH_WGSL}
${CAUSTICS_FIXED_POINT_DEPOSIT_WGSL}

var<workgroup> wg_recv_pos: array<vec4f, 32>;
var<workgroup> wg_recv_identity:array<vec4u,32>;
var<workgroup> wg_recv_primitive:array<u32,32>;

@compute @workgroup_size(8, 4, 1)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let grid_dim = params.grid_counts.x;
  let emitter_count = min(params.grid_counts.y, ${REFRACTIVE_CAUSTICS_MAX_EMITTERS}u);
  let ez = id.z;
  let admitted=id.x<grid_dim&&id.y<grid_dim&&ez<emitter_count;
  var alive=admitted;

  var cur_orig = vec3f(0.0);
  var cur_dir = vec3f(0.0, -1.0, 0.0);
  var phase1_tmin = 0.004;
  var phase1_tmax = 1.0;
  var has_target_box = false;
  var is_punctual_em = false;
  var is_single_convex = false;
  var need_upstream_vis = false;
  var state_bits = 1u << 22u;
  var medium = vec2u(0u);
  var deferred_n_packed = vec2u(0u, 0u);
  var packed_th = vec2u(pack2x16float(vec2f(1.0, 1.0)), pack2x16float(vec2f(1.0, 0.0)));
  let physicalPath=caustic_world_primary;
  var physicalTh=vec3f(1);var physicalOrigin=vec3f(0);var physicalDelta=true;var physicalFirstSeen=false;var physicalSourceDelta=false;
  var rem_or_dslab = 1.0;
  var ior_f1 = vec2f(1.5, 0.04);

  var recv_pos = vec3f(0.0);
  var recv_normal_oct = 0u;
  var recv_identity=vec4u(0xffffffffu);var recv_primitive=0xffffffffu;var recv_bary=vec2f(0);
  var recv_geom_normal=vec3f(0);var recv_path_flags=3u;
  var found_receiver = false;

  if alive&&(params.grid_counts.z&2u)!=0u&&(params.emitters[ez].caster_identity.x==0xffffffffu||params.emitters[ez].source_identity.w==0u){
    caustic_world_job_pending(params.world_meta.x+ez);alive=false;
  }
  if (alive) {
    phase1_tmax = params.emitters[ez].dir_max_t.w;
    has_target_box = params.emitters[ez].box_min.w > 0.5;
    let init_flux = caustics_eval_photon_flux(id.x, id.y, ez, grid_dim, &cur_orig, &cur_dir);
    physicalOrigin=cur_orig;
    if (max(init_flux.r, max(init_flux.g, init_flux.b)) <= 0.0) {
      alive = false;
    } else if (has_target_box) {
      let bmin = params.emitters[ez].box_min;
      let max_t0 = params.emitters[ez].dir_max_t.w;
      var box_tn = 0.0;
      var box_tf = max_t0;
      if (!caustics_ray_hits_box(cur_orig, cur_dir, bmin.xyz, params.emitters[ez].box_max.xyz, max_t0, &box_tn, &box_tf)) {
        alive = false;
      } else {
        phase1_tmin = max(0.004, box_tn - 0.02);
        phase1_tmax = min(max_t0, box_tf + 0.02);
      }
    }
    if (alive) {
      is_punctual_em = params.emitters[ez].irr_mode.w > 0.5;
      let box_flags = u32(round(max(params.emitters[ez].box_max.w, 0.0)));
      is_single_convex = (box_flags & 1u) != 0u;
      let upstream_clear = (box_flags & 2u) != 0u;
      // Always test upstream glass/opaque occlusion when multiple casters exist so downstream casters
      // never double-count photons already refracted through an upstream glass body.
      need_upstream_vis = (!upstream_clear || emitter_count > 1u) && has_target_box;
      state_bits = (1u << 22u) | select(1u << 29u, 0u, need_upstream_vis);
      rem_or_dslab = params.emitters[ez].dir_max_t.w;
    }
  }

  // Traversal control bits; medium ordinal and material slot are independent words.
  // state_bits:
  //   22..23 : phase (0 = upstream blocker anyHit, 1 = approach target glass [mask 4], 2 = medium exit/TIR, 3 = air to receiver)
  //   24..25 : slab_idx (0..2)
  //   26..27 : bounce_idx (0..3)
  //   28     : pre_thin_passed
  //   29     : upstream_checked
  //   30     : use_spectral_split
  //   31     : traversed_solid_slab
  if (alive) {
  for (var step_iter = 0u; step_iter < 9u; step_iter++) {
    let phase = (state_bits >> 22u) & 3u;
    var q_o = cur_orig;
    var q_d = cur_dir;
    var q_tmin = 0.004;
    var q_tmax = rem_or_dslab;
    var q_mask = 7u;
    var q_filter = 0xffffffffu;
    var q_any = false;
    var q_shadow = false;

    if (phase == 0u) {
      let def_ng = caustics_oct_unpack(deferred_n_packed.y);
      q_o = cur_orig + def_ng * 0.006;
      if (is_punctual_em) {
        let to_em = caustics_source_origin(id.x,id.y,ez,grid_dim) - q_o;
        let d_em = length(to_em);
        q_d = to_em / max(d_em, 1.0e-4);
        q_tmin = 0.015;
        q_tmax = max(q_tmin, d_em - 0.0001);
      } else {
        q_d = -cur_dir;
        q_tmin = 0.015;
        q_tmax = caustics_world_reach(q_o);
      }
      // Include both opaque blockers and upstream glass casters (excluding self) so nested casters
      // partition light paths cleanly with zero double-counting.
      q_mask = 7u;
      q_filter = 0x80000000u | medium.x;
      q_any = true;
      q_shadow = true;
    } else if (phase == 1u) {
      q_tmin = select(0.004, phase1_tmin, (state_bits & (1u << 28u)) == 0u);
      q_tmax = min(rem_or_dslab, phase1_tmax);
      q_mask = select(7u, 4u, has_target_box || need_upstream_vis);
      let target_ord = params.emitters[ez].caster_identity.x;
      if (physicalPath || (has_target_box && target_ord != 0xffffffffu)) {
        q_filter = target_ord;
      }
    } else if (phase == 2u) {
      q_tmin = 0.0025;
      q_tmax = caustics_world_reach(q_o);
      q_mask=select(4u,7u,physicalPath);
      q_filter=select(medium.x,0xffffffffu,physicalPath);
    } else if (phase == 3u) {
      let exited_flat_base = rem_or_dslab < 0.0;
      let allow_self_reentry = !is_single_convex && !exited_flat_base;
      // cur_orig is already offset 0.8 mm along outward normal; keep q_tmin = 0.0004 (0.4 mm) so
      // non-convex casters (e.g. goblet foot 1.5 mm above floor) never punch through resting receivers.
      q_tmin = select(0.0002, 0.0004, allow_self_reentry);
      q_tmax = caustics_world_reach(q_o);
      // Always test downstream refractive glass bodies (mask 4) even when the current caster is convex
      // (e.g., outer convex cylinder -> inner cobalt sphere), excluding only self for convex casters.
      q_mask = 7u;
      q_filter = select(0x80000000u | medium.x, 0xffffffffu, allow_self_reentry);
    }

    var compact_hit=vec4u(0u,GI_COMPACT_UNRESOLVED,0u,0u);
    if q_tmax>=q_tmin {compact_hit=rfr_trace_compact(q_o,q_d,q_tmin,q_tmax,q_mask,q_filter,false,q_any,q_shadow,lid);}

    if (compact_hit.y == GI_COMPACT_UNRESOLVED) {
      atomicAdd(&caustic_indirect[3], 1u);
      if (physicalPath) {
        caustic_world_job_pending(params.world_meta.x + ez);
      }
      alive = false;
      break;
    }

    if (phase == 0u) {
      if (compact_hit.y != GI_COMPACT_ESCAPED) {
        alive = false;
        break;
      }
      let def_n = caustics_oct_unpack(deferred_n_packed.x);
      let def_ng2 = caustics_oct_unpack(deferred_n_packed.y);
      if physicalPath{
        if medium.y>=shi_optics_count(){atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        let opt=shi_load_optics(medium.y);let tr=bitcast<f32>(opt.optMeta.w);
        if !caustic_physical_source_valid(opt.optMeta.y){atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        let sample=caustic_physical_sample(cur_dir,def_ng2,def_n,1.0,opt.sigmaAIor.w,caustic_physical_source_roughness(opt.optMeta.y),tr,unpack4x8unorm(opt.surfaceMeta.x).rgb,caustic_physical_seed(id.x,id.y,ez,step_iter),true);
        if !sample.valid{atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        if !sample.transmitted||!any(sample.weight>vec3f(0)){alive=false;break;}
        if !physicalFirstSeen{physicalFirstSeen=true;physicalSourceDelta=sample.delta&&sample.transmitted;}
        physicalTh*=sample.weight;physicalDelta=physicalDelta&&sample.delta;physicalOrigin=cur_orig;cur_dir=sample.direction;cur_orig-=def_ng2*.0025;
        rem_or_dslab=0.0;state_bits=(state_bits&~(3u<<22u))|(2u<<22u)|(1u<<29u)|(1u<<31u);continue;
      }
      let refr_after_sun = refract(cur_dir, def_n, 1.0 / ior_f1.x);
      if (dot(refr_after_sun, refr_after_sun) < 1.0e-8) {
        alive = false;
        break;
      }
      cur_dir = normalize(refr_after_sun);
      cur_orig = cur_orig - def_ng2 * 0.0025;
      rem_or_dslab = 0.0;
      state_bits = (state_bits & ~(3u << 22u)) | (2u << 22u) | (1u << 29u) | (1u << 31u);
      continue;
    }

    if (!gi_compact_hit_valid(compact_hit)) {
      if phase==2u {atomicAdd(&caustic_indirect[3],1u);if physicalPath{caustic_world_job_pending(params.world_meta.x+ez);}}
      alive = false;
      break;
    }
    let hit=rfr_decode_compact_hit(compact_hit,q_d);
    if physicalPath&&phase==1u&&any(caustics_receiver_identity(hit)!=params.emitters[ez].caster_identity){
      atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;
    }

    if (phase == 2u) {
      rem_or_dslab += hit.hitT;
      let p_exit = cur_orig + cur_dir * hit.hitT;
      let n_in = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, cur_dir) > 0.0);
      let n_in_g = select(hit.worldGeomNormal, -hit.worldGeomNormal, dot(hit.worldGeomNormal, cur_dir) > 0.0);
      if physicalPath{
        if hit.ordinal!=medium.x||hit.matSlot!=medium.y||medium.y>=shi_optics_count()||!caustic_source_geometry_qualified(hit,compact_hit){atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        let opt=shi_load_optics(medium.y);
        if !caustic_physical_source_valid(opt.optMeta.y){atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        let distance=length(p_exit-physicalOrigin);if !(distance>=0.0&&distance<3.402823466e38){atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        physicalTh*=exp(-opt.sigmaAIor.rgb*distance);
        let sample=caustic_physical_sample(cur_dir,n_in_g,n_in,opt.sigmaAIor.w,1.0,caustic_physical_source_roughness(opt.optMeta.y),bitcast<f32>(opt.optMeta.w),vec3f(1),caustic_physical_seed(id.x,id.y,ez,step_iter),false);
        if !sample.valid{atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        if !any(sample.weight>vec3f(0)){alive=false;break;}
        if !physicalFirstSeen{physicalFirstSeen=true;physicalSourceDelta=sample.delta&&sample.transmitted;}
        physicalTh*=sample.weight;physicalDelta=physicalDelta&&sample.delta;physicalOrigin=p_exit;cur_dir=sample.direction;
        if !all(physicalTh>=vec3f(0))||!all(physicalTh<=vec3f(3.402823466e38)){atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        if sample.transmitted{cur_orig=p_exit-n_in_g*.0008;rem_or_dslab=1.0;state_bits=(state_bits&~(3u<<22u))|(3u<<22u);}
        else{cur_orig=p_exit+n_in_g*.0025;}
        continue;
      }
      let cos_i2 = clamp(-dot(cur_dir, n_in), 0.0, 1.0);
      let sin2_t2 = ior_f1.x * ior_f1.x * max(0.0, 1.0 - cos_i2 * cos_i2);
      let b_idx = (state_bits >> 26u) & 3u;
      let mat_s = medium.y;
      var cur_sigma = vec3f(0.0);
      var cur_albedo = vec3f(1.0);
      var cur_tr = 1.0;
      var cur_coh = 1.0;
      if (mat_s < shi_optics_count()) {
        let opt = shi_load_optics(mat_s);
        cur_sigma = max(opt.sigmaAIor.rgb, vec3f(0.0));
        cur_tr = clamp(bitcast<f32>(opt.optMeta.w), 0.0, 1.0);
        cur_albedo = unpack4x8unorm(opt.surfaceMeta.x).rgb;
        let r_sq = unpack4x8unorm(opt.surfaceMeta.z).w;
        cur_coh = 1.0 - smoothstep(0.05, 0.22, clamp(r_sq * r_sq, 0.0, 1.0));
      }
      if (sin2_t2 >= 1.0) {
        if (b_idx + 1u >= 3u) {
          atomicAdd(&caustic_indirect[3],1u);
          alive = false;
          break;
        }
        // Principled BSDF dielectric internal TIR reflection is uncolored (1.0); cur_albedo is applied once at slab exit.
        cur_dir = normalize(reflect(cur_dir, n_in));
        cur_orig = p_exit + n_in_g * 0.0025;
        state_bits = (state_bits & ~(3u << 26u)) | ((b_idx + 1u) << 26u);
        continue;
      }
      let f2 = caustics_fresnel(cos_i2, ior_f1.x, 1.0);
      let exit_dir = normalize(refract(cur_dir, n_in, ior_f1.x));
      let beer_t = exp(-cur_sigma * max(rem_or_dslab, 0.0));
      let th_prev = vec3f(unpack2x16float(packed_th.x), unpack2x16float(packed_th.y).x);
      // 2-interface transmission weight cur_tr^2 matches Principled BSDF (entry cur_tr * exit cur_tr; 1^2 = 1 for pure glass).
      let th_next = th_prev * cur_albedo * beer_t * ((1.0 - ior_f1.y) * (1.0 - f2) * cur_tr * cur_tr * cur_coh);
      packed_th = vec2u(pack2x16float(th_next.rg), pack2x16float(vec2f(th_next.b, 0.0)));
      let exit_flat_base = n_in_g.y > 0.92 && cur_dir.y < -0.05;
      cur_orig = p_exit - n_in_g * select(0.0008, 0.0002, exit_flat_base);
      rem_or_dslab = select(1.0, -1.0, exit_flat_base);
      cur_dir = exit_dir;
      state_bits = (state_bits & ~(3u << 22u)) | (3u << 22u);
      continue;
    }

    // phase == 1u (approach target caster) or phase == 3u (air after slab exit)
    var cand_tr = 0.0;
    var cand_thick = 0.05;
    var cand_ior = 1.5;
    var cand_disp = 0.0;
    var cand_albedo = vec3f(1.0);
    var cand_rough = 0.04;
    if (hit.matSlot < shi_optics_count()) {
      let copt = shi_load_optics(hit.matSlot);
      cand_ior = max(copt.sigmaAIor.w, 1.0);
      cand_thick = max(bitcast<f32>(copt.optMeta.x), 0.0);
      cand_disp = select(0.0, clamp(bitcast<f32>(copt.optMeta.z), 0.0, 2.0), copt.optMeta.y == 0u);
      cand_tr = clamp(bitcast<f32>(copt.optMeta.w), 0.0, 1.0);
      cand_albedo = unpack4x8unorm(copt.surfaceMeta.x).rgb;
      let r_sq = unpack4x8unorm(copt.surfaceMeta.z).w;
      cand_rough = clamp(r_sq * r_sq, 0.0, 1.0);
    }

    if physicalPath{
      let actualP=cur_orig+cur_dir*hit.hitT;
      var gas:vec4f;
      if phase==1u&&!is_punctual_em{gas=caustic_physical_solar(actualP,cur_dir);}else{gas=caustic_physical_air_segment(physicalOrigin,actualP);}
      if gas.w==0.0{atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
      physicalTh*=gas.rgb;
      if !any(physicalTh>vec3f(0)){alive=false;break;}
      physicalOrigin=actualP;
    }
    if (phase == 1u) {
      if (cand_tr <= select(0.01,0.0,physicalPath)) {
        if physicalPath&&(shi_inst_flags(hit.ordinal)&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);}
        alive=false;
        break;
      }
      let p_cand = cur_orig + cur_dir * hit.hitT;
      let bmin = params.emitters[ez].box_min;
      let in_target = bmin.w <= 0.5 || (all(p_cand >= bmin.xyz) && all(p_cand <= params.emitters[ez].box_max.xyz));
      if (!in_target) {
        if physicalPath{atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
        if (cand_thick <= 1.0e-5 && (state_bits & (1u << 28u)) == 0u) {
          let n_sh = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, cur_dir) > 0.0);
          let ng_sh = select(hit.worldGeomNormal, -hit.worldGeomNormal, dot(hit.worldGeomNormal, cur_dir) > 0.0);
          let f_sh = caustics_fresnel(clamp(-dot(cur_dir, n_sh), 0.0, 1.0), 1.0, cand_ior);
          let t_sh = (1.0 - f_sh) / max(1.0 + f_sh, 1.0e-5);
          let th_prev = vec3f(unpack2x16float(packed_th.x), unpack2x16float(packed_th.y).x);
          let th_next = th_prev * cand_albedo * (cand_tr * t_sh);
          packed_th = vec2u(pack2x16float(th_next.rg), pack2x16float(vec2f(th_next.b, 0.0)));
          cur_orig = p_cand - ng_sh * 0.004;
          rem_or_dslab = max(0.05, rem_or_dslab - hit.hitT);
          state_bits |= (1u << 28u);
          continue;
        }
        alive = false;
        break;
      }
    } else if (cand_tr <= select(0.01,0.0,physicalPath)) {
      // phase == 3u hit opaque receiver!
      recv_pos = cur_orig + cur_dir * hit.hitT;
      let rn = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, cur_dir) > 0.0);
      let l1 = abs(rn.x) + abs(rn.y) + abs(rn.z);
      var oct = rn.xy / max(l1, 1.0e-8);
      if (rn.z < 0.0) {
        oct = (vec2f(1.0) - abs(oct.yx)) * select(vec2f(-1.0), vec2f(1.0), oct >= vec2f(0.0));
      }
      recv_normal_oct = pack2x16snorm(clamp(oct, vec2f(-1.0), vec2f(1.0)));
      if physicalPath&&(shi_inst_flags(hit.ordinal)&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
      var singularSource = false;
      if (physicalPath) {
        let source=params.emitters[ez];
        singularSource=physicalFirstSeen&&physicalSourceDelta&&source.source_identity.w!=0u&&source.source_identity.x!=0xffffffffu&&
          (source.source_identity.z==1u||source.source_identity.z==2u)&&source.irr_mode.w==1.0;
      }
      recv_path_flags=select(3u,9u|select(0u,32u,physicalDelta)|select(0u,${CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA}u,singularSource),physicalPath);
      recv_identity=caustics_receiver_identity(hit);recv_primitive=hit.origTriIdx;recv_bary=hit.baryUV;
      recv_geom_normal=select(hit.worldGeomNormal,-hit.worldGeomNormal,dot(hit.worldGeomNormal,cur_dir)>0.0);
      found_receiver = true;
      break;
    }

    // Enter refractive slab (from phase == 1u first hit or phase == 3u nested hit)
    var slab_idx = (state_bits >> 24u) & 3u;
    if (phase == 3u) {
      if (slab_idx + 1u >= 3u) {
        atomicAdd(&caustic_indirect[3],1u);if physicalPath{caustic_world_job_pending(params.world_meta.x+ez);}
        alive = false;
        break;
      }
      slab_idx++;
    }
    if physicalPath{
      if hit.matSlot>=shi_optics_count()||!caustic_source_geometry_qualified(hit,compact_hit){atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
      let opt=shi_load_optics(hit.matSlot);
      if !caustic_physical_source_valid(opt.optMeta.y)||!(cand_tr>0.0&&cand_thick>0.0)||bitcast<f32>(opt.optMeta.z)!=0.0{atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
      let p=physicalOrigin;let ng=select(hit.worldGeomNormal,-hit.worldGeomNormal,dot(hit.worldGeomNormal,cur_dir)>0.0);
      let ns=select(hit.worldNormal,-hit.worldNormal,dot(hit.worldNormal,cur_dir)>0.0);
      medium=vec2u(hit.ordinal,hit.matSlot);ior_f1=vec2f(cand_ior,0);
      if (state_bits&(1u<<29u))==0u{
        cur_orig=p;deferred_n_packed=vec2u(caustics_oct_pack(ns),caustics_oct_pack(ng));
        state_bits=(slab_idx<<24u);continue;
      }
      let sample=caustic_physical_sample(cur_dir,ng,ns,1.0,cand_ior,caustic_physical_source_roughness(opt.optMeta.y),cand_tr,cand_albedo,caustic_physical_seed(id.x,id.y,ez,step_iter),true);
      if !sample.valid{atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
      // Exterior reflection belongs to other path families, not the
      // declared complete transmitted-solid chain; this is a true null sample.
      if !sample.transmitted||!any(sample.weight>vec3f(0)){alive=false;break;}
      if !physicalFirstSeen{physicalFirstSeen=true;physicalSourceDelta=sample.delta&&sample.transmitted;}
        physicalTh*=sample.weight;physicalDelta=physicalDelta&&sample.delta;
      if !all(physicalTh>=vec3f(0))||!all(physicalTh<=vec3f(3.402823466e38)){atomicAdd(&caustic_indirect[3],1u);caustic_world_job_pending(params.world_meta.x+ez);alive=false;break;}
      cur_dir=sample.direction;cur_orig=p-ng*.0025;rem_or_dslab=0.0;
      state_bits=(2u<<22u)|(slab_idx<<24u)|(1u<<29u)|(1u<<31u);continue;
    }
    let coherent_w = 1.0 - smoothstep(0.05, 0.22, cand_rough);
    if (coherent_w <= 1.0e-3) {
      alive = false;
      break;
    }
    let wl_channel = (id.x + id.y * 2u) % 3u;
    var th_cur = vec3f(unpack2x16float(packed_th.x), unpack2x16float(packed_th.y).x);
    var use_spec = (state_bits & (1u << 30u)) != 0u;
    if (slab_idx == 0u && !use_spec && cand_disp > 1.0e-3) {
      use_spec = true;
      th_cur *= select(
        vec3f(0.0, 0.0, 3.0),
        select(vec3f(3.0, 0.0, 0.0), vec3f(0.0, 3.0, 0.0), wl_channel == 1u),
        wl_channel == 0u
      );
    }
    let p_enter = cur_orig + cur_dir * hit.hitT;
    let n_enter = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, cur_dir) > 0.0);
    let ng_enter = select(hit.worldGeomNormal, -hit.worldGeomNormal, dot(hit.worldGeomNormal, cur_dir) > 0.0);
    let eff_ior = select(cand_ior, caustics_wavelength_ior(cand_ior, cand_disp, wl_channel), use_spec);
    let f1 = caustics_fresnel(clamp(-dot(cur_dir, n_enter), 0.0, 1.0), 1.0, eff_ior);
    if (cand_thick <= 1.0e-5) {
      let t_sheet = (1.0 - f1) / max(1.0 + f1, 1.0e-5);
      th_cur *= cand_albedo * (cand_tr * t_sheet);
      packed_th = vec2u(pack2x16float(th_cur.rg), pack2x16float(vec2f(th_cur.b, 0.0)));
      cur_orig = p_enter - ng_enter * 0.004;
      state_bits =
        (state_bits & ~((3u << 22u) | (3u << 24u))) |
        (3u << 22u) |
        (slab_idx << 24u) |
        select(0u, 1u << 30u, use_spec);
      continue;
    }
    packed_th = vec2u(pack2x16float(th_cur.rg), pack2x16float(vec2f(th_cur.b, 0.0)));
    ior_f1 = vec2f(eff_ior, f1);
    if ((state_bits & (1u << 29u)) == 0u) {
      cur_orig = p_enter;
      deferred_n_packed = vec2u(caustics_oct_pack(n_enter), caustics_oct_pack(ng_enter));
      medium = vec2u(hit.ordinal, hit.matSlot);
      state_bits =
        (0u << 22u) |
        (slab_idx << 24u) |
        (state_bits & (1u << 28u)) |
        select(0u, 1u << 30u, use_spec);
      continue;
    }
    let refr_in = refract(cur_dir, n_enter, 1.0 / eff_ior);
    if (dot(refr_in, refr_in) < 1.0e-8) {
      alive = false;
      break;
    }
    cur_dir = normalize(refr_in);
    cur_orig = p_enter - ng_enter * 0.0025;
    rem_or_dslab = 0.0;
    medium = vec2u(hit.ordinal, hit.matSlot);
    state_bits =
      (2u << 22u) |
      (slab_idx << 24u) |
      (state_bits & (1u << 28u)) |
      (1u << 29u) |
      select(0u, 1u << 30u, use_spec) |
      (1u << 31u);
  }
  }

  if admitted&&physicalPath{caustic_world_job_settled(params.world_meta.x+ez);}
  let traversed_solid_slab = (state_bits & (1u << 31u)) != 0u;
  if alive&&!found_receiver{atomicAdd(&caustic_indirect[3],1u);if (params.grid_counts.z&2u)!=0u{caustic_world_job_pending(params.world_meta.x+ez);}}
  let valid_hit = alive && found_receiver && traversed_solid_slab;
  wg_recv_pos[lid] = select(vec4f(0.0), vec4f(recv_pos, 1.0), valid_hit);
  wg_recv_identity[lid]=recv_identity;wg_recv_primitive[lid]=recv_primitive;
  workgroupBarrier();

  if (!valid_hit) {
    return;
  }

${CAUSTICS_JACOBIAN_AND_SPLAT_WGSL}
}
`;
}

/**
 * R0.18 Stage 1: Alpha-continuation photon trace writing settled `CausticPhotonOutcome` records
 * indexed by exact original `photonIndex = (ez * grid_dim + iy) * grid_dim + ix`.
 * Preserves emission index, deterministic disk stratification, spectral channel, medium, and throughput
 * across arbitrary Native coverage waves. WebGPU Core compliant (`4 + 4 = 8 <= 8` storage buffers).
 */
export function refractiveCausticsTraceAlphaWgsl(withWpo = false, partial = false): string {
  return /* wgsl */ `
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(CAUSTICS_ALPHA_WORKGROUP, 1, 14, true, withWpo), partial)}
${GI_COMPACT_HIT_WGSL}
${CAUSTICS_WORLD_REACH_WGSL}
${CAUSTICS_PARAMS_STRUCT_WGSL}
${CAUSTICS_ALPHA_ABI_WGSL}

@group(0) @binding(0) var<uniform> params: RefractiveCausticsParams;
${CAUSTICS_ALPHA_TRACE_BINDINGS_WGSL}
${CAUSTICS_COMMON_MATH_WGSL}
${CAUSTICS_RECEIVER_IDENTITY_WGSL}
${CAUSTICS_PHYSICAL_SOURCE_WGSL}

@compute @workgroup_size(${CAUSTICS_ALPHA_WORKGROUP})
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let grid_dim = params.grid_counts.x;
  let emitter_count = min(params.grid_counts.y, ${REFRACTIVE_CAUSTICS_MAX_EMITTERS}u);
  let grid2 = grid_dim * grid_dim;
  let total_photons = grid2 * emitter_count;
  let initial_wave = caustic_alpha_batch.previousBase == ${CAUSTICS_ALPHA_INITIAL_MODE}u;
  let resume_lane = gid.x;

  var ix = 0u;
  var iy = 0u;
  var ez = 0u;
  var photon_index = 0u;
  var previous = 0u;
  var first_step = 0u;

  var alive = true;
  var cur_orig = vec3f(0.0);
  var cur_dir = vec3f(0.0, -1.0, 0.0);
  var phase1_tmin = 0.004;
  var phase1_tmax = 1.0;
  var has_target_box = false;
  var is_punctual_em = false;
  var is_single_convex = false;
  var need_upstream_vis = false;
  var state_bits = 1u << 22u;
  var medium = vec2u(0u);
  var deferred_n_packed = vec2u(0u, 0u);
  var packed_th = vec2u(pack2x16float(vec2f(1.0, 1.0)), pack2x16float(vec2f(1.0, 0.0)));
  let physicalPath=caustic_world_primary;
  var physicalTh=vec3f(1);var physicalOrigin=vec3f(0);var physicalDelta=true;var physicalFirstSeen=false;var physicalSourceDelta=false;
  var rem_or_dslab = 1.0;
  var ior_f1 = vec2f(1.5, 0.04);

  if (initial_wave) {
    if (resume_lane >= caustic_alpha_batch.capacity) {
      return;
    }
    photon_index = caustic_alpha_batch.photonBase + resume_lane;
    if (photon_index >= total_photons || photon_index >= arrayLength(&caustic_outcomes)) {
      return;
    }
    caustic_outcomes[photon_index] = CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));
    ez = photon_index / grid2;
    if physicalPath&&(params.emitters[ez].caster_identity.x==0xffffffffu||params.emitters[ez].source_identity.w==0u){return;}
    let rem = photon_index - ez * grid2;
    iy = rem / grid_dim;
    ix = rem - iy * grid_dim;

    phase1_tmax = params.emitters[ez].dir_max_t.w;
    has_target_box = params.emitters[ez].box_min.w > 0.5;
    let init_flux = caustics_eval_photon_flux(ix, iy, ez, grid_dim, &cur_orig, &cur_dir);
    physicalOrigin=cur_orig;
    if (max(init_flux.r, max(init_flux.g, init_flux.b)) <= 0.0) {
      caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;
    }
    if (has_target_box) {
      let bmin = params.emitters[ez].box_min;
      let max_t0 = params.emitters[ez].dir_max_t.w;
      var box_tn = 0.0;
      var box_tf = max_t0;
      if (!caustics_ray_hits_box(cur_orig, cur_dir, bmin.xyz, params.emitters[ez].box_max.xyz, max_t0, &box_tn, &box_tf)) {
        caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;
      }
      phase1_tmin = max(0.004, box_tn - 0.02);
      phase1_tmax = min(max_t0, box_tf + 0.02);
    }
    is_punctual_em = params.emitters[ez].irr_mode.w > 0.5;
    let box_flags = u32(round(max(params.emitters[ez].box_max.w, 0.0)));
    is_single_convex = (box_flags & 1u) != 0u;
    let upstream_clear = (box_flags & 2u) != 0u;
    need_upstream_vis = (!upstream_clear || emitter_count > 1u) && has_target_box;
    state_bits = (1u << 22u) | select(1u << 29u, 0u, need_upstream_vis);
    rem_or_dslab = params.emitters[ez].dir_max_t.w;
  } else {
    if (resume_lane >= min(caustic_alpha_batch.capacity, caustic_alpha_previous.w)) {
      return;
    }
    previous = caustic_alpha_batch.previousBase + resume_lane;
    let job = caustic_alpha_jobs[previous];
    cur_orig = job.originAndRem.xyz;
    rem_or_dslab = job.originAndRem.w;
    cur_dir = job.dirAndIor.xyz;
    ior_f1 = vec2f(job.dirAndIor.w, job.boundsAndF1.z);
    phase1_tmin = job.boundsAndF1.x;
    phase1_tmax = job.boundsAndF1.y;
    state_bits = job.stateAndMedium.x;
    medium = job.stateAndMedium.yz;
    let packed_flags = job.stateAndMedium.w;
    has_target_box = (packed_flags & 1u) != 0u;
    is_punctual_em = (packed_flags & 2u) != 0u;
    is_single_convex = (packed_flags & 4u) != 0u;
    need_upstream_vis = (packed_flags & 8u) != 0u;
    first_step = (packed_flags >> 8u) & 255u;
    deferred_n_packed = job.normalsAndTh.xy;
    packed_th = job.normalsAndTh.zw;
    physicalTh=job.physicalThroughput.xyz;physicalOrigin=job.physicalOrigin.xyz;let physicalBits=u32(job.physicalThroughput.w);physicalDelta=(physicalBits&1u)!=0u;physicalSourceDelta=(physicalBits&2u)!=0u;physicalFirstSeen=(physicalBits&4u)!=0u;
    ix = job.photonId.x;
    iy = job.photonId.y;
    ez = job.photonId.z;
    photon_index = job.photonId.w;
    if (photon_index >= arrayLength(&caustic_outcomes)) {
      return;
    }
    caustic_outcomes[photon_index] = CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));
  }

  var recv_pos = vec3f(0.0);
  var recv_normal_oct = 0u;
  var recv_identity=vec4u(0xffffffffu);var recv_primitive=0xffffffffu;var recv_bary=vec2f(0);
  var recv_geom_normal=vec3f(0);var recv_path_flags=3u;
  var found_receiver = false;

  for (var step_iter = first_step; step_iter < 9u; step_iter++) {
    let phase = (state_bits >> 22u) & 3u;
    var q_o = cur_orig;
    var q_d = cur_dir;
    var q_tmin = 0.004;
    var q_tmax = rem_or_dslab;
    var q_mask = 7u;
    var q_filter = 0xffffffffu;
    var q_any = false;
    var q_shadow = false;

    if (phase == 0u) {
      let def_ng = caustics_oct_unpack(deferred_n_packed.y);
      q_o = cur_orig + def_ng * 0.006;
      if (is_punctual_em) {
        let to_em = caustics_source_origin(ix,iy,ez,grid_dim) - q_o;
        let d_em = length(to_em);
        q_d = to_em / max(d_em, 1.0e-4);
        q_tmin = 0.015;
        q_tmax = max(q_tmin, d_em - 0.0001);
      } else {
        q_d = -cur_dir;
        q_tmin = 0.015;
        q_tmax = caustics_world_reach(q_o);
      }
      q_mask = 7u;
      q_filter = 0x80000000u | medium.x;
      q_any = true;
      q_shadow = true;
    } else if (phase == 1u) {
      q_tmin = select(0.004, phase1_tmin, (state_bits & (1u << 28u)) == 0u);
      q_tmax = min(rem_or_dslab, phase1_tmax);
      q_mask = select(7u, 4u, has_target_box || need_upstream_vis);
      let target_ord = params.emitters[ez].caster_identity.x;
      if (physicalPath || (has_target_box && target_ord != 0xffffffffu)) {
        q_filter = target_ord;
      }
    } else if (phase == 2u) {
      q_tmin = 0.0025;
      q_tmax = caustics_world_reach(q_o);
      q_mask=select(4u,7u,physicalPath);
      q_filter=select(medium.x,0xffffffffu,physicalPath);
    } else if (phase == 3u) {
      let exited_flat_base = rem_or_dslab < 0.0;
      let allow_self_reentry = !is_single_convex && !exited_flat_base;
      q_tmin = select(0.0002, 0.0004, allow_self_reentry);
      q_tmax = caustics_world_reach(q_o);
      q_mask = 7u;
      q_filter = select(0x80000000u | medium.x, 0xffffffffu, allow_self_reentry);
    }

    if q_tmax<q_tmin {caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0.0,0.0,0.0,-1.0),vec4u(0u),vec4u(0),vec4u(0),vec4f(0));return;}
    var compact_hit = vec4u(bitcast<u32>(q_tmax), GI_COMPACT_UNRESOLVED, 0u, 0u);
    var after = vec3u(0u);
    var needs_query = true;
    if (!initial_wave && step_iter == first_step) {
      let sampled = caustic_alpha_coverage[resume_lane].emission.w;
      let surface = caustic_alpha_jobs[previous].hitSurface;
      let key = vec3u(bitcast<u32>(surface.x), caustic_alpha_jobs[previous].hitIdentity.y,
        caustic_alpha_jobs[previous].hitLocation.z);
      if (sampled == 2.0) {
        compact_hit = vec4u(key, pack2x16unorm(surface.yz));
        needs_query = false;
      } else if (sampled == 1.0) {
        after = key;
      } else {
        // Unresolved or missing coverage route stays unresolved (never treated as transparent or visible).
        needs_query = false;
      }
    }
    if (needs_query) {
      let result = rfr_trace_with_alpha_candidate(q_o, q_d, q_tmin, q_tmax, q_mask, q_filter, false, q_any, q_shadow, lid, after);
      compact_hit = rfr_pack_compact(result, q_tmax);
      if (result.status == RFR_QUERY_ALPHA) {
        let hit = rfr_alpha_candidate_hit(result);
        if (hit.identity.x == 1u) {
          let slot = caustics_alpha_reserve();
          if (slot != 0xffffffffu) {
            let packed_flags =
              select(0u, 1u, has_target_box) |
              select(0u, 2u, is_punctual_em) |
              select(0u, 4u, is_single_convex) |
              select(0u, 8u, need_upstream_vis) |
              ((step_iter & 255u) << 8u);
            let cell_span = sqrt(max(params.emitters[ez].origin_area.w, 1.0e-8));
            let cone_slope = clamp(cell_span / max(q_tmax, 1.0), 0.00025, 0.05);
            let ray_flags = q_mask |
              select(0u, ${GI_CORE8_ALPHA_FLAGS.anyHit}u, q_any) |
              select(0u, ${GI_CORE8_ALPHA_FLAGS.requireCastsShadow}u, q_shadow);
            caustic_alpha_jobs[slot].originAndRem = vec4f(cur_orig, rem_or_dslab);
            caustic_alpha_jobs[slot].dirAndIor = vec4f(cur_dir, ior_f1.x);
            caustic_alpha_jobs[slot].boundsAndF1 = vec4f(phase1_tmin, phase1_tmax, ior_f1.y, 0.0);
            caustic_alpha_jobs[slot].stateAndMedium = vec4u(state_bits, medium.x, medium.y, packed_flags);
            caustic_alpha_jobs[slot].normalsAndTh = vec4u(deferred_n_packed, packed_th);
            caustic_alpha_jobs[slot].physicalThroughput=vec4f(physicalTh,f32(select(0u,1u,physicalDelta)|select(0u,2u,physicalSourceDelta)|select(0u,4u,physicalFirstSeen)));caustic_alpha_jobs[slot].physicalOrigin=vec4f(physicalOrigin,0);
            caustic_alpha_jobs[slot].photonId = vec4u(ix, iy, ez, photon_index);
            caustic_alpha_jobs[slot].ray = GiSceneRay(
              vec4f(q_o, q_tmin),
              vec4f(q_d, q_tmax),
              vec4u(ray_flags, q_filter, bitcast<u32>(cone_slope), 0u)
            );
            caustic_alpha_jobs[slot].hitIdentity = hit.identity;
            caustic_alpha_jobs[slot].hitGeometry = hit.geometry;
            caustic_alpha_jobs[slot].hitSurface = hit.surface;
            caustic_alpha_jobs[slot].hitLocation = vec4u(hit.work.z, bitcast<u32>(hit.uvUnknown.w), result.key.z, 0u);
            caustic_outcomes[photon_index] = CausticPhotonOutcome(vec4f(0.0, 0.0, 0.0, -1.0),vec4u(0u),vec4u(0),vec4u(0),vec4f(0));
            return;
          }
        }
        caustic_outcomes[photon_index] = CausticPhotonOutcome(vec4f(0.0, 0.0, 0.0, -1.0),vec4u(0u),vec4u(0),vec4u(0),vec4f(0));
        return;
      }
    }

    if (compact_hit.y == GI_COMPACT_UNRESOLVED) {
      caustic_outcomes[photon_index] = CausticPhotonOutcome(vec4f(0.0, 0.0, 0.0, -1.0),vec4u(0u),vec4u(0),vec4u(0),vec4f(0));
      return;
    }
    if (phase == 0u) {
      if (compact_hit.y != GI_COMPACT_ESCAPED) {
        alive = false;
        break;
      }
      let def_n = caustics_oct_unpack(deferred_n_packed.x);
      let def_ng2 = caustics_oct_unpack(deferred_n_packed.y);
      if physicalPath{
        if medium.y>=shi_optics_count(){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        let opt=shi_load_optics(medium.y);let tr=bitcast<f32>(opt.optMeta.w);
        if !caustic_physical_source_valid(opt.optMeta.y){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        let sample=caustic_physical_sample(cur_dir,def_ng2,def_n,1.0,opt.sigmaAIor.w,caustic_physical_source_roughness(opt.optMeta.y),tr,unpack4x8unorm(opt.surfaceMeta.x).rgb,caustic_physical_seed(ix,iy,ez,step_iter),true);
        if !sample.valid{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        if !sample.transmitted||!any(sample.weight>vec3f(0)){alive=false;break;}
        if !physicalFirstSeen{physicalFirstSeen=true;physicalSourceDelta=sample.delta&&sample.transmitted;}
        physicalTh*=sample.weight;physicalDelta=physicalDelta&&sample.delta;physicalOrigin=cur_orig;cur_dir=sample.direction;cur_orig-=def_ng2*.0025;
        rem_or_dslab=0.0;state_bits=(state_bits&~(3u<<22u))|(2u<<22u)|(1u<<29u)|(1u<<31u);continue;
      }
      let refr_after_sun = refract(cur_dir, def_n, 1.0 / ior_f1.x);
      if (dot(refr_after_sun, refr_after_sun) < 1.0e-8) {
        alive = false;
        break;
      }
      cur_dir = normalize(refr_after_sun);
      cur_orig = cur_orig - def_ng2 * 0.0025;
      rem_or_dslab = 0.0;
      state_bits = (state_bits & ~(3u << 22u)) | (2u << 22u) | (1u << 29u) | (1u << 31u);
      continue;
    }

    if (!gi_compact_hit_valid(compact_hit)) {
      if phase==2u {caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0.0,0.0,0.0,-1.0),vec4u(0u),vec4u(0),vec4u(0),vec4f(0));return;}
      alive = false;
      break;
    }
    let hit=rfr_decode_compact_hit(compact_hit,q_d);
    if physicalPath&&phase==1u&&any(caustics_receiver_identity(hit)!=params.emitters[ez].caster_identity){
      caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;
    }

    if (phase == 2u) {
      rem_or_dslab += hit.hitT;
      let p_exit = cur_orig + cur_dir * hit.hitT;
      let n_in = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, cur_dir) > 0.0);
      let n_in_g = select(hit.worldGeomNormal, -hit.worldGeomNormal, dot(hit.worldGeomNormal, cur_dir) > 0.0);
      if physicalPath{
        if hit.ordinal!=medium.x||hit.matSlot!=medium.y||medium.y>=shi_optics_count()||!caustic_source_geometry_qualified(hit,compact_hit){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        let opt=shi_load_optics(medium.y);
        if !caustic_physical_source_valid(opt.optMeta.y){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        let distance=length(p_exit-physicalOrigin);if !(distance>=0.0&&distance<3.402823466e38){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        physicalTh*=exp(-opt.sigmaAIor.rgb*distance);
        let sample=caustic_physical_sample(cur_dir,n_in_g,n_in,opt.sigmaAIor.w,1.0,caustic_physical_source_roughness(opt.optMeta.y),bitcast<f32>(opt.optMeta.w),vec3f(1),caustic_physical_seed(ix,iy,ez,step_iter),false);
        if !sample.valid{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        if !any(sample.weight>vec3f(0)){alive=false;break;}
        if !physicalFirstSeen{physicalFirstSeen=true;physicalSourceDelta=sample.delta&&sample.transmitted;}
        physicalTh*=sample.weight;physicalDelta=physicalDelta&&sample.delta;physicalOrigin=p_exit;cur_dir=sample.direction;
        if !all(physicalTh>=vec3f(0))||!all(physicalTh<=vec3f(3.402823466e38)){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        if sample.transmitted{cur_orig=p_exit-n_in_g*.0008;rem_or_dslab=1.0;state_bits=(state_bits&~(3u<<22u))|(3u<<22u);}
        else{cur_orig=p_exit+n_in_g*.0025;}
        continue;
      }
      let cos_i2 = clamp(-dot(cur_dir, n_in), 0.0, 1.0);
      let sin2_t2 = ior_f1.x * ior_f1.x * max(0.0, 1.0 - cos_i2 * cos_i2);
      let b_idx = (state_bits >> 26u) & 3u;
      let mat_s = medium.y;
      var cur_sigma = vec3f(0.0);
      var cur_albedo = vec3f(1.0);
      var cur_tr = 1.0;
      var cur_coh = 1.0;
      if (mat_s < shi_optics_count()) {
        let opt = shi_load_optics(mat_s);
        cur_sigma = max(opt.sigmaAIor.rgb, vec3f(0.0));
        cur_tr = clamp(bitcast<f32>(opt.optMeta.w), 0.0, 1.0);
        cur_albedo = unpack4x8unorm(opt.surfaceMeta.x).rgb;
        let r_sq = unpack4x8unorm(opt.surfaceMeta.z).w;
        cur_coh = 1.0 - smoothstep(0.05, 0.22, clamp(r_sq * r_sq, 0.0, 1.0));
      }
      if (sin2_t2 >= 1.0) {
        if (b_idx + 1u >= 3u) {
          caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0.0,0.0,0.0,-1.0),vec4u(0u),vec4u(0),vec4u(0),vec4f(0));return;
        }
        cur_dir = normalize(reflect(cur_dir, n_in));
        cur_orig = p_exit + n_in_g * 0.0025;
        state_bits = (state_bits & ~(3u << 26u)) | ((b_idx + 1u) << 26u);
        continue;
      }
      let f2 = caustics_fresnel(cos_i2, ior_f1.x, 1.0);
      let exit_dir = normalize(refract(cur_dir, n_in, ior_f1.x));
      let beer_t = exp(-cur_sigma * max(rem_or_dslab, 0.0));
      let th_prev = vec3f(unpack2x16float(packed_th.x), unpack2x16float(packed_th.y).x);
      let th_next = th_prev * cur_albedo * beer_t * ((1.0 - ior_f1.y) * (1.0 - f2) * cur_tr * cur_tr * cur_coh);
      packed_th = vec2u(pack2x16float(th_next.rg), pack2x16float(vec2f(th_next.b, 0.0)));
      let exit_flat_base = n_in_g.y > 0.92 && cur_dir.y < -0.05;
      cur_orig = p_exit - n_in_g * select(0.0008, 0.0002, exit_flat_base);
      rem_or_dslab = select(1.0, -1.0, exit_flat_base);
      cur_dir = exit_dir;
      state_bits = (state_bits & ~(3u << 22u)) | (3u << 22u);
      continue;
    }

    var cand_tr = 0.0;
    var cand_thick = 0.05;
    var cand_ior = 1.5;
    var cand_disp = 0.0;
    var cand_albedo = vec3f(1.0);
    var cand_rough = 0.04;
    if (hit.matSlot < shi_optics_count()) {
      let copt = shi_load_optics(hit.matSlot);
      cand_ior = max(copt.sigmaAIor.w, 1.0);
      cand_thick = max(bitcast<f32>(copt.optMeta.x), 0.0);
      cand_disp = select(0.0, clamp(bitcast<f32>(copt.optMeta.z), 0.0, 2.0), copt.optMeta.y == 0u);
      cand_tr = clamp(bitcast<f32>(copt.optMeta.w), 0.0, 1.0);
      cand_albedo = unpack4x8unorm(copt.surfaceMeta.x).rgb;
      let r_sq = unpack4x8unorm(copt.surfaceMeta.z).w;
      cand_rough = clamp(r_sq * r_sq, 0.0, 1.0);
    }

    if physicalPath{
      let actualP=cur_orig+cur_dir*hit.hitT;
      var gas:vec4f;
      if phase==1u&&!is_punctual_em{gas=caustic_physical_solar(actualP,cur_dir);}else{gas=caustic_physical_air_segment(physicalOrigin,actualP);}
      if gas.w==0.0{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
      physicalTh*=gas.rgb;
      if !any(physicalTh>vec3f(0)){alive=false;break;}
      physicalOrigin=actualP;
    }
    if (phase == 1u) {
      if (cand_tr <= select(0.01,0.0,physicalPath)) {
        if physicalPath&&(shi_inst_flags(hit.ordinal)&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        alive=false;
        break;
      }
      let p_cand = cur_orig + cur_dir * hit.hitT;
      let bmin = params.emitters[ez].box_min;
      let in_target = bmin.w <= 0.5 || (all(p_cand >= bmin.xyz) && all(p_cand <= params.emitters[ez].box_max.xyz));
      if (!in_target) {
        if physicalPath{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
        if (cand_thick <= 1.0e-5 && (state_bits & (1u << 28u)) == 0u) {
          let n_sh = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, cur_dir) > 0.0);
          let ng_sh = select(hit.worldGeomNormal, -hit.worldGeomNormal, dot(hit.worldGeomNormal, cur_dir) > 0.0);
          let f_sh = caustics_fresnel(clamp(-dot(cur_dir, n_sh), 0.0, 1.0), 1.0, cand_ior);
          let t_sh = (1.0 - f_sh) / max(1.0 + f_sh, 1.0e-5);
          let th_prev = vec3f(unpack2x16float(packed_th.x), unpack2x16float(packed_th.y).x);
          let th_next = th_prev * cand_albedo * (cand_tr * t_sh);
          packed_th = vec2u(pack2x16float(th_next.rg), pack2x16float(vec2f(th_next.b, 0.0)));
          cur_orig = p_cand - ng_sh * 0.004;
          rem_or_dslab = max(0.05, rem_or_dslab - hit.hitT);
          state_bits |= (1u << 28u);
          continue;
        }
        alive = false;
        break;
      }
    } else if (cand_tr <= select(0.01,0.0,physicalPath)) {
      recv_pos = cur_orig + cur_dir * hit.hitT;
      let rn = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, cur_dir) > 0.0);
      let l1 = abs(rn.x) + abs(rn.y) + abs(rn.z);
      var oct = rn.xy / max(l1, 1.0e-8);
      if (rn.z < 0.0) {
        oct = (vec2f(1.0) - abs(oct.yx)) * select(vec2f(-1.0), vec2f(1.0), oct >= vec2f(0.0));
      }
      recv_normal_oct = pack2x16snorm(clamp(oct, vec2f(-1.0), vec2f(1.0)));
      if physicalPath&&(shi_inst_flags(hit.ordinal)&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
      var singularSource = false;
      if (physicalPath) {
        let source=params.emitters[ez];
        singularSource=physicalFirstSeen&&physicalSourceDelta&&source.source_identity.w!=0u&&source.source_identity.x!=0xffffffffu&&
          (source.source_identity.z==1u||source.source_identity.z==2u)&&source.irr_mode.w==1.0;
      }
      recv_path_flags=select(3u,9u|select(0u,32u,physicalDelta)|select(0u,${CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA}u,singularSource),physicalPath);
      recv_identity=caustics_receiver_identity(hit);recv_primitive=hit.origTriIdx;recv_bary=hit.baryUV;
      recv_geom_normal=select(hit.worldGeomNormal,-hit.worldGeomNormal,dot(hit.worldGeomNormal,cur_dir)>0.0);
      found_receiver = true;
      break;
    }

    var slab_idx = (state_bits >> 24u) & 3u;
    if (phase == 3u) {
      if (slab_idx + 1u >= 3u) {
        caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0.0,0.0,0.0,-1.0),vec4u(0u),vec4u(0),vec4u(0),vec4f(0));return;
      }
      slab_idx++;
    }
    if physicalPath{
      if hit.matSlot>=shi_optics_count()||!caustic_source_geometry_qualified(hit,compact_hit){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
      let opt=shi_load_optics(hit.matSlot);
      if !caustic_physical_source_valid(opt.optMeta.y)||!(cand_tr>0.0&&cand_thick>0.0)||bitcast<f32>(opt.optMeta.z)!=0.0{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
      let p=physicalOrigin;let ng=select(hit.worldGeomNormal,-hit.worldGeomNormal,dot(hit.worldGeomNormal,cur_dir)>0.0);
      let ns=select(hit.worldNormal,-hit.worldNormal,dot(hit.worldNormal,cur_dir)>0.0);
      medium=vec2u(hit.ordinal,hit.matSlot);ior_f1=vec2f(cand_ior,0);
      if (state_bits&(1u<<29u))==0u{
        cur_orig=p;deferred_n_packed=vec2u(caustics_oct_pack(ns),caustics_oct_pack(ng));
        state_bits=(slab_idx<<24u);continue;
      }
      let sample=caustic_physical_sample(cur_dir,ng,ns,1.0,cand_ior,caustic_physical_source_roughness(opt.optMeta.y),cand_tr,cand_albedo,caustic_physical_seed(ix,iy,ez,step_iter),true);
      if !sample.valid{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
      // Exterior reflection belongs to other path families, not the
      // declared complete transmitted-solid chain; this is a true null sample.
      if !sample.transmitted||!any(sample.weight>vec3f(0)){alive=false;break;}
      if !physicalFirstSeen{physicalFirstSeen=true;physicalSourceDelta=sample.delta&&sample.transmitted;}
        physicalTh*=sample.weight;physicalDelta=physicalDelta&&sample.delta;
      if !all(physicalTh>=vec3f(0))||!all(physicalTh<=vec3f(3.402823466e38)){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0,0,0,-1),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
      cur_dir=sample.direction;cur_orig=p-ng*.0025;rem_or_dslab=0.0;
      state_bits=(2u<<22u)|(slab_idx<<24u)|(1u<<29u)|(1u<<31u);continue;
    }
    let coherent_w = 1.0 - smoothstep(0.05, 0.22, cand_rough);
    if (coherent_w <= 1.0e-3) {
      alive = false;
      break;
    }
    let wl_channel = (ix + iy * 2u) % 3u;
    var th_cur = vec3f(unpack2x16float(packed_th.x), unpack2x16float(packed_th.y).x);
    var use_spec = (state_bits & (1u << 30u)) != 0u;
    if (slab_idx == 0u && !use_spec && cand_disp > 1.0e-3) {
      use_spec = true;
      th_cur *= select(
        vec3f(0.0, 0.0, 3.0),
        select(vec3f(3.0, 0.0, 0.0), vec3f(0.0, 3.0, 0.0), wl_channel == 1u),
        wl_channel == 0u
      );
    }
    let p_enter = cur_orig + cur_dir * hit.hitT;
    let n_enter = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, cur_dir) > 0.0);
    let ng_enter = select(hit.worldGeomNormal, -hit.worldGeomNormal, dot(hit.worldGeomNormal, cur_dir) > 0.0);
    let eff_ior = select(cand_ior, caustics_wavelength_ior(cand_ior, cand_disp, wl_channel), use_spec);
    let f1 = caustics_fresnel(clamp(-dot(cur_dir, n_enter), 0.0, 1.0), 1.0, eff_ior);
    if (cand_thick <= 1.0e-5) {
      let t_sheet = (1.0 - f1) / max(1.0 + f1, 1.0e-5);
      th_cur *= cand_albedo * (cand_tr * t_sheet);
      packed_th = vec2u(pack2x16float(th_cur.rg), pack2x16float(vec2f(th_cur.b, 0.0)));
      cur_orig = p_enter - ng_enter * 0.004;
      state_bits =
        (state_bits & ~((3u << 22u) | (3u << 24u))) |
        (3u << 22u) |
        (slab_idx << 24u) |
        select(0u, 1u << 30u, use_spec);
      continue;
    }
    packed_th = vec2u(pack2x16float(th_cur.rg), pack2x16float(vec2f(th_cur.b, 0.0)));
    ior_f1 = vec2f(eff_ior, f1);
    if ((state_bits & (1u << 29u)) == 0u) {
      cur_orig = p_enter;
      deferred_n_packed = vec2u(caustics_oct_pack(n_enter), caustics_oct_pack(ng_enter));
      medium = vec2u(hit.ordinal, hit.matSlot);
      state_bits =
        (0u << 22u) |
        (slab_idx << 24u) |
        (state_bits & (1u << 28u)) |
        select(0u, 1u << 30u, use_spec);
      continue;
    }
    let refr_in = refract(cur_dir, n_enter, 1.0 / eff_ior);
    if (dot(refr_in, refr_in) < 1.0e-8) {
      alive = false;
      break;
    }
    cur_dir = normalize(refr_in);
    cur_orig = p_enter - ng_enter * 0.0025;
    rem_or_dslab = 0.0;
    medium = vec2u(hit.ordinal, hit.matSlot);
    state_bits =
      (2u << 22u) |
      (slab_idx << 24u) |
      (state_bits & (1u << 28u)) |
      (1u << 29u) |
      select(0u, 1u << 30u, use_spec) |
      (1u << 31u);
  }

  let traversed_solid_slab = (state_bits & (1u << 31u)) != 0u;
  if alive&&!found_receiver{caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0.0,0.0,0.0,-1.0),vec4u(0u),vec4u(0),vec4u(0),vec4f(0));return;}
  if (!alive||!traversed_solid_slab){caustic_outcomes[photon_index]=CausticPhotonOutcome(vec4f(0),vec4u(0),vec4u(0),vec4u(0),vec4f(0));return;}
  if (alive && found_receiver && traversed_solid_slab) {
    caustic_outcomes[photon_index] = CausticPhotonOutcome(
      vec4f(recv_pos, f32(recv_path_flags)),
      vec4u(caustics_oct_pack(cur_dir), recv_normal_oct, packed_th.x, packed_th.y),
      recv_identity,vec4u(recv_primitive,bitcast<u32>(recv_bary.x),bitcast<u32>(recv_bary.y),caustics_oct_pack(recv_geom_normal)),vec4f(physicalTh,0)
    );
  }
}
`;
}

/**
 * R0.18 Stage 2: Dedicated Jacobian + Splat compute pass over the original `(grid_dim, grid_dim, emitter_count)`
 * lattice after all alpha-continuation waves settle, guaranteeing bit-exact Jacobian neighborhoods,
 * zero wave-order dependence, and at-most-once photon deposition.
 */
export function refractiveCausticsJacobianSplatWgsl(): string {
  return /* wgsl */ `
${CAUSTICS_PARAMS_STRUCT_WGSL}
${CAUSTICS_OUTCOME_WGSL}

@group(0) @binding(0) var<uniform> params: RefractiveCausticsParams;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read_write> caustic_accum: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> caustic_tile_words: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> caustic_indirect: array<atomic<u32>>;
@group(0) @binding(5) var caustic_active_tiles: texture_storage_2d<r32uint, write>;
@group(0) @binding(6) var<storage, read> caustic_outcomes: array<CausticPhotonOutcome>;
@group(0) @binding(7) var<storage,read_write> caustic_world:CausticWorldArena;
${CAUSTIC_WORLD_WRITE_WGSL}

fn caustics_mark_screen_tile(tx: i32, ty: i32, tiles_w: i32, tiles_h: i32) {
  if (tx < 0 || ty < 0 || tx >= tiles_w || ty >= tiles_h) {
    return;
  }
  let tile_idx = u32(ty * tiles_w + tx);
  let word_idx = tile_idx >> 5u;
  let bit = 1u << (tile_idx & 31u);
  let prev = atomicOr(&caustic_tile_words[word_idx], bit);
  if ((prev & bit) == 0u) {
    let slot = atomicAdd(&caustic_indirect[0], 1u);
    if (slot < 65536u) {
      textureStore(
        caustic_active_tiles,
        vec2i(i32(slot & 255u), i32(slot >> 8u)),
        vec4u((u32(ty) << 16u) | u32(tx), 0u, 0u, 0u)
      );
    } else {
      atomicAdd(&caustic_indirect[3], 1u);
    }
  }
}

${CAUSTICS_COMMON_MATH_WGSL}
${CAUSTICS_FIXED_POINT_DEPOSIT_WGSL}

var<workgroup> wg_recv_pos: array<vec4f, 32>;
var<workgroup> wg_recv_identity:array<vec4u,32>;
var<workgroup> wg_recv_primitive:array<u32,32>;

@compute @workgroup_size(8, 4, 1)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let grid_dim = params.grid_counts.x;
  let emitter_count = min(params.grid_counts.y, ${REFRACTIVE_CAUSTICS_MAX_EMITTERS}u);
  let ez = id.z;
  let in_bounds = id.x < grid_dim && id.y < grid_dim && ez < emitter_count;
  var recv_pos = vec3f(0.0);
  var cur_dir = vec3f(0.0, -1.0, 0.0);
  var recv_normal_oct = 0u;
  var packed_th = vec2u(0u);var physicalTh=vec3f(0);
  var recv_identity=vec4u(0xffffffffu);var recv_primitive=0xffffffffu;var recv_bary=vec2f(0);
  var recv_geom_normal=vec3f(0);var recv_path_flags=3u;
  var valid_hit = false;

  if (in_bounds) {
    let photon_index = (ez * grid_dim + id.y) * grid_dim + id.x;
    if (photon_index < arrayLength(&caustic_outcomes)) {
      let outcome = caustic_outcomes[photon_index];
      if (params.grid_counts.z&2u)!=0u{caustic_world_job_settled(params.world_meta.x+ez);}
      if (outcome.posAndValid.w < -0.5) {
        atomicAdd(&caustic_indirect[3], 1u);
        if ((params.grid_counts.z & 2u) != 0u) {
          caustic_world_job_pending(params.world_meta.x + ez);
        }
      } else if (outcome.posAndValid.w > 0.5) {
        recv_pos = outcome.posAndValid.xyz;
        cur_dir = caustics_oct_unpack(outcome.dirAndMeta.x);
        recv_normal_oct = outcome.dirAndMeta.y;
        packed_th=outcome.dirAndMeta.zw;physicalTh=outcome.pathWeight.xyz;
        recv_identity=outcome.identity;recv_primitive=outcome.geometry.x;
        recv_bary=bitcast<vec2f>(outcome.geometry.yz);recv_geom_normal=caustics_oct_unpack(outcome.geometry.w);recv_path_flags=u32(outcome.posAndValid.w);
        valid_hit = true;
      }
    }
  }

  wg_recv_pos[lid] = select(vec4f(0.0), vec4f(recv_pos, 1.0), valid_hit);
  wg_recv_identity[lid]=recv_identity;wg_recv_primitive[lid]=recv_primitive;
  workgroupBarrier();

  if (!valid_hit) {
    return;
  }

${CAUSTICS_JACOBIAN_AND_SPLAT_WGSL}
}
`;
}

export const CAUSTICS_SCREEN_EVENT_SPLAT_WGSL=/* wgsl */`
${CAUSTICS_PARAMS_STRUCT_WGSL}
${CAUSTIC_WORLD_EVENT_WGSL}
${VIEW_GEOMETRY_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
const PI:f32=3.141592653589793;
const RECIPROCAL_PI:f32=.3183098861837907;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable{direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
struct CausticWorldReadArena {args:array<u32,64>,events:array<CausticWorldEvent>}
@group(0) @binding(0) var<uniform> params:RefractiveCausticsParams;
@group(0) @binding(1) var scene_depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read_write> caustic_accum:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> caustic_tile_words:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> caustic_indirect:array<atomic<u32>>;
@group(0) @binding(5) var caustic_active_tiles:texture_storage_2d<r32uint,write>;
@group(0) @binding(6) var<storage,read> caustic_world:CausticWorldReadArena;
@group(0) @binding(7) var deferred_rt0:texture_2d<f32>;
@group(0) @binding(8) var deferred_rt1:texture_2d<f32>;
@group(0) @binding(9) var deferred_rt2:texture_2d<u32>;
@group(0) @binding(10) var caustic_winner:texture_2d<u32>;
@group(0) @binding(11) var<storage,read> caustic_instances:array<EEngineInstanceRecord>;
@group(0) @binding(12) var<storage,read> caustic_ordinals:array<u32>;
@group(0) @binding(13) var<storage,read> deferred_closure_pool:array<vec4u>;
${DEFERRED_UNPACK_WGSL}
fn caustics_mark_screen_tile(tx: i32, ty: i32, tiles_w: i32, tiles_h: i32) {
  if (tx < 0 || ty < 0 || tx >= tiles_w || ty >= tiles_h) {
    return;
  }
  let tile_idx = u32(ty * tiles_w + tx);
  let word_idx = tile_idx >> 5u;
  let bit = 1u << (tile_idx & 31u);
  let prev = atomicOr(&caustic_tile_words[word_idx], bit);
  if ((prev & bit) == 0u) {
    let slot = atomicAdd(&caustic_indirect[0], 1u);
    if (slot < 65536u) {
      textureStore(
        caustic_active_tiles,
        vec2i(i32(slot & 255u), i32(slot >> 8u)),
        vec4u((u32(ty) << 16u) | u32(tx), 0u, 0u, 0u)
      );
    } else {
      atomicAdd(&caustic_indirect[3], 1u);
    }
  }
}
${CAUSTICS_COMMON_MATH_WGSL}
${CAUSTICS_FIXED_POINT_DEPOSIT_WGSL}
// Current raster footprint only. The event's actual ordinal/material/product/
// generation must match this winner, not an unrelated close-depth geometry.
struct CausticRasterReceiver{valid:bool,p:vec3f,n:vec3f,area:f32,response:vec3f}
fn caustic_unproject(ndc:vec2f,z:f32)->vec3f{
 let h=params.inv_view_proj*vec4f(ndc,z,1.0);
 return h.xyz/h.w;
}
fn caustic_raster_receiver(pixel:vec2i,event:CausticWorldEvent)->CausticRasterReceiver{
 var out:CausticRasterReceiver;
 let dims=params.dims_half.xy;
 if any(pixel<vec2i(0))||any(vec2u(pixel)>=dims){return out;}
 let winner=view_geometry_key_decode(textureLoad(caustic_winner,pixel,0).xy);
 if !winner.valid||winner.instance_slot>=arrayLength(&caustic_instances)||winner.instance_slot>=arrayLength(&caustic_ordinals){return out;}
 let inst=caustic_instances[winner.instance_slot];
 if (inst.flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||(inst.flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.HasImpostor|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor}u)!=0u{return out;}
 let source=vec4u(caustic_ordinals[winner.instance_slot],inst.material_handle,eengine_instance_product_table_slot(inst),eengine_instance_geometry_generation(inst));
 if any(source!=event.identity){return out;}
 let raw=textureLoad(deferred_rt2,pixel,0).xy;
 let frame=(params.grid_counts.z>>16u)&127u;
 if !deferred_is_valid_pixel(raw.y,frame)||(raw.y&130u)!=0u{return out;}
 let z=textureLoad(scene_depth,pixel,0);
 if !(z>0.0&&z<=1.0){return out;}
 let ndc=(vec2f(pixel)+vec2f(.5))/vec2f(dims)*vec2f(2,-2)+vec2f(-1,1);
 let p=caustic_unproject(ndc,z);
 let du=caustic_unproject(ndc+vec2f(4.0/f32(dims.x),0),z)-p;
 let dv=caustic_unproject(ndc+vec2f(0,4.0/f32(dims.y)),z)-p;
 let geom=deferred_unpack_oct8((raw.y>>8u)&65535u);
 let step=max(length(du),length(dv));let offset=p-event.p_baryU.xyz;
 // Quantized current geometric normal and actual 2x2 pixel plane support.
 // No unbounded depth tolerance and no reuse between different physical rows.
 if !all(abs(p)<vec3f(1.0e30))||!(step>0.0&&step<1.0e20)||dot(geom,event.Ng_baryV.xyz)<.98||
   length(offset)>max(.005,2.0*step)||abs(dot(offset,event.Ng_baryV.xyz))>max(.002,.15*step){return out;}
 let v=normalize(caustic_unproject(ndc,1.0)-caustic_unproject(ndc,.5));
 let wi=event.wi_footprint.xyz;
 let cosGeom=dot(event.Ng_baryV.xyz,wi);let cosView=dot(geom,v);
 if !(cosGeom>0.0&&cosView>0.0&&abs(dot(wi,wi)-1.0)<.002){return out;}
 let area=length(cross(du,dv))/cosView;if !(area>0.0&&area<1.0e30){return out;}
 // Genuine current Native sparse material/normal, including EON and
 // supported extended layers. A missing required closure payload is debt.
 let s1=closure_pool_load_slab1(vec2u(pixel));
 if (raw.y&4u)!=0u&&!s1.valid&&!deferred_is_water_coat(raw.y){return out;}
 let surface=deferred_surface_unpack_at(vec2u(pixel),raw);
 let g=SurfaceGeometry(surface.mapped_normal,surface.geometry_normal,p,v);
 let r=prepare_direct_physical(wi,g,surface.material);
 if !all(abs(r.diffuse)<=vec3f(3.402823466e38))||!all(abs(r.specular)<=vec3f(3.402823466e38))||
   !all(abs(r.base_attenuation)<=vec3f(3.402823466e38))||!finite_f32(r.no_l)||!finite_f32(r.coat_brdf)||!finite_f32(r.coat_no_l){return out;}
 var reflected:ReflectedLight;
 // Photon flux / geometric surface area is already projected E. Convert
 // to perpendicular incident E exactly once, then use actual Native BRDF.
 let invCos=1.0/cosGeom;if !finite_f32(invCos){return out;}
 // Macro photon visibility is already resolved. Apply the actual
 // authored micro aperture exactly once, as in the Native direct owner.
 let aperture=native_micro_aperture(dot(surface.mapped_normal,wi),surface.material.occlusion);
 apply_direct_physical(vec3f(invCos*aperture),r,&reflected);
 let response=reflected.diffuse+reflected.specular;
 if !all(response>=vec3f(0))||!all(response<=vec3f(3.402823466e38)){return out;}
 out.valid=true;out.p=p;out.n=geom;out.area=area;out.response=response;return out;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x==0u{atomicAdd(&caustic_indirect[3],caustic_world.args[6]+caustic_world.args[5]+caustic_world.args[10]);}
 let count=min(caustic_world.args[3],min(caustic_world.args[4],arrayLength(&caustic_world.events)-caustic_world.args[8]));
 if id.x>=count{return;}
 let event=caustic_world.events[caustic_world.args[8]+id.x];
 if (event.source.w&(${CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA}u|8u))!=(${CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA}u|8u){return;}
 let clip=params.view_proj*vec4f(event.p_baryU.xyz,1);
 if !(clip.w>0.0){return;}let ndc=clip.xyz/clip.w;let uv=ndc.xy*vec2f(.5,-.5)+vec2f(.5);
 if any(uv<vec2f(0))||any(uv>=vec2f(1))||!(ndc.z>0.0&&ndc.z<=1.0){return;}
 let full=vec2i(uv*vec2f(params.dims_half.xy));let z=textureLoad(scene_depth,full,0);
 // Actually closer current visible geometry occludes this screen photon.
 if z>ndc.z+max(.000025,.015*ndc.z){return;}
 let centerWinner=textureLoad(caustic_winner,full,0).xy;
 let center=caustic_raster_receiver(full,event);
 if !center.valid{atomicAdd(&caustic_indirect[3],1u);return;}
 let halfPos=uv*vec2f(params.dims_half.zw)-vec2f(.5);
 let base=vec2i(floor(halfPos));let frac=fract(halfPos);
 var taps:array<CausticRasterReceiver,4>;var weights:array<f32,4>;var sum=0.0;
 for(var k=0u;k<4u;k++){
   let o=vec2i(i32(k&1u),i32(k>>1u));let hc=base+o;
   if any(hc<vec2i(0))||any(vec2u(hc)>=params.dims_half.zw){continue;}
   let canonical=min(hc*2+vec2i(1),vec2i(params.dims_half.xy)-vec2i(1));
   if any(textureLoad(caustic_winner,canonical,0).xy!=centerWinner){continue;}
   let r=caustic_raster_receiver(canonical,event);if !r.valid{continue;}
   let w=select(1.0-frac.x,frac.x,o.x==1)*select(1.0-frac.y,frac.y,o.y==1);
   taps[k]=r;weights[k]=w;sum+=w;
 }
 if !(sum>0.0){atomicAdd(&caustic_indirect[3],1u);return;}
 let seed=params.grid_counts.w^(event.source.y*0x27d4eb2du)^(event.source.z*0x165667b1u);
 var deposited=false;
 for(var k=0u;k<4u;k++){
   if weights[k]<=0.0{continue;}
   let hc=base+vec2i(i32(k&1u),i32(k>>1u));
   let r=taps[k];let L=event.flux_measure.rgb*r.response/r.area;
   if !all(L>=vec3f(0))||!all(L<=vec3f(3.402823466e38)){atomicAdd(&caustic_indirect[3],1u);continue;}
   let index=(u32(hc.y)*params.dims_half.z+u32(hc.x))*3u;
   if caustics_deposit_tap(index,L,weights[k]/sum,seed){deposited=true;}
 }
 if deposited{
   let tw=i32((params.dims_half.x+7u)>>3u);let th=i32((params.dims_half.y+7u)>>3u);
   for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){caustics_mark_screen_tile((base.x>>2)+x,(base.y>>2)+y,tw,th);}}
 }
}
`;

export const REFRACTIVE_CAUSTICS_RESOLVE_WGSL = /* wgsl */ `
const CAUSTICS_RECIP_PI: f32 = 0.31830988618379067;
${OPTICAL_TRANSPORT_WGSL}
${CAUSTICS_PARAMS_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: RefractiveCausticsParams;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var scene_depth: texture_depth_2d;
@group(0) @binding(4) var<storage, read> caustic_accum: array<u32>;
@group(0) @binding(5) var hdr_in: texture_2d<f32>;
@group(0) @binding(6) var hdr_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var caustic_active_tiles: texture_2d<u32>;
@group(0) @binding(8) var caustic_resolve_winner:texture_2d<u32>;

fn caustics_decode_oct_normal(packed_word: u32) -> vec3f {
  let e = unpack2x16snorm(packed_word);
  var v = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let folded = (1.0 - abs(v.yx)) * select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f(folded.x, folded.y, v.z);
  }
  let len_v = length(v);
  return select(vec3f(0.0, 1.0, 0.0), v / len_v, len_v > 1.0e-5);
}

var<workgroup> wg_caustic_lds: array<vec3u, 64>;
var<workgroup> wg_caustic_nonzero: atomic<u32>;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg_id.x >= 65536u) {
    return;
  }
  let dims = params.dims_half.xy;
  let half_dims = params.dims_half.zw;
  let packed_tile = textureLoad(caustic_active_tiles, vec2i(i32(wg_id.x & 255u), i32(wg_id.x >> 8u)), 0).x;
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let id = vec3u(tile_xy * 8u + local_id.xy, 0u);
  let half_tile_base = vec2i(tile_xy * 4u) - vec2i(2, 2);

  if (lid == 0u) {
    atomicStore(&wg_caustic_nonzero, 0u);
  }
  workgroupBarrier();

  {
    let lx = i32(lid & 7u);
    let ly = i32(lid >> 3u);
    let th = clamp(half_tile_base + vec2i(lx, ly), vec2i(0), vec2i(half_dims) - vec2i(1));
    let idx = (u32(th.y) * half_dims.x + u32(th.x)) * 3u;
    let q = vec3u(caustic_accum[idx], caustic_accum[idx + 1u], caustic_accum[idx + 2u]);
    wg_caustic_lds[lid] = q;
    let any_bits = q.x | q.y | q.z;
    if (any_bits != 0u) {
      atomicOr(&wg_caustic_nonzero, 1u);
    }
  }
  workgroupBarrier();

  if (any(id.xy >= dims)) {
    return;
  }
  let pixel_coord = vec2i(id.xy);
  let base_hdr = textureLoad(hdr_in, pixel_coord, 0);
  if (atomicLoad(&wg_caustic_nonzero) == 0u) {
    textureStore(hdr_out, pixel_coord, base_hdr);
    return;
  }

  let center_rz = textureLoad(scene_depth, pixel_coord, 0);
  let singular=(params.grid_counts.z&2u)!=0u;
  var centerKey=vec2u(0);if singular{centerKey=textureLoad(caustic_resolve_winner,pixel_coord,0).xy;}
  if (!(center_rz > 0.0 && center_rz <= 1.0)) {
    textureStore(hdr_out, pixel_coord, base_hdr);
    return;
  }
  let use_normal_weight = (params.grid_counts.z & 1u) != 0u;
  var center_normal = vec3f(0.0, 1.0, 0.0);
  if (use_normal_weight) {
    center_normal = caustics_decode_oct_normal(textureLoad(deferred_rt2, pixel_coord, 0).x);
  }

  let half_pos = (vec2f(id.xy) + vec2f(0.5)) * 0.5 - vec2f(0.5);
  let half_center = vec2i(id.xy >> vec2u(1u));
  let lds_center = half_center - half_tile_base;
  var accum_irr = vec3f(0.0);
  var weight_sum = 0.0;
  for (var oy = -2; oy <= 2; oy++) {
    for (var ox = -2; ox <= 2; ox++) {
      let lds_xy = lds_center + vec2i(ox, oy);
      let lds_idx = u32(lds_xy.y * 8 + lds_xy.x);
      let q = wg_caustic_lds[lds_idx];
      let tap_half = clamp(half_center + vec2i(ox, oy), vec2i(0), vec2i(half_dims) - vec2i(1));
      let tap_full = clamp(tap_half * 2 + vec2i(1, 1), vec2i(0), vec2i(dims) - vec2i(1));
      let tap_rz = textureLoad(scene_depth, tap_full, 0);
      // Outgoing L is already evaluated for the canonical actual raster
      // receiver. Do not blend it across a different winner primitive.
      if singular&&any(textureLoad(caustic_resolve_winner,tap_full,0).xy!=centerKey){continue;}
      let dz = abs(tap_rz - center_rz) / max(center_rz, 1.0e-4);
      let d_sub = vec2f(half_center + vec2i(ox, oy)) - half_pos;
      let r2 = dot(d_sub, d_sub);
      let spatial_w = exp(-0.55 * r2);
      let depth_w = exp(-dz * 36.0);
      var normal_w = 1.0;
      if (use_normal_weight) {
        let tap_normal = caustics_decode_oct_normal(textureLoad(deferred_rt2, tap_full, 0).x);
        let ndot = max(dot(center_normal, tap_normal), 0.0);
        normal_w = pow(ndot, 16.0);
      }
      let filter_weight = spatial_w * depth_w * normal_w;
      let tap_irr = vec3f(f32(q.x), f32(q.y), f32(q.z)) * (1.0 / ${REFRACTIVE_CAUSTICS_FP_SCALE});
      accum_irr += tap_irr * filter_weight;
      weight_sum += filter_weight;
    }
  }
  if (weight_sum <= 1.0e-5) {
    textureStore(hdr_out, pixel_coord, base_hdr);
    return;
  }
  let accum_div = f32(max((params.world_meta.w >> 8u) & 255u, 1u));
  let filtered_irr = accum_irr / (weight_sum * accum_div);
  if (max(filtered_irr.r, max(filtered_irr.g, filtered_irr.b)) <= 1.0e-6) {
    textureStore(hdr_out, pixel_coord, base_hdr);
    return;
  }
  let rt0 = textureLoad(deferred_rt0, pixel_coord, 0).rgb;
  let albedo = rt0 * rt0;
  let caustic_rad709=select(albedo*filtered_irr*CAUSTICS_RECIP_PI,filtered_irr,singular);
  let caustic_rec2020 = eengine_linear_rec709_to_rec2020_fp16_safe(caustic_rad709) * params.cam_pre_exp.w;
  let final_rgb = clamp(base_hdr.rgb + caustic_rec2020, vec3f(0.0), vec3f(65504.0));
  textureStore(hdr_out, pixel_coord, vec4f(final_rgb, base_hdr.a));
}
`;
