/**
 * Card I/M6 Solid Glass Dual-Interface Refraction & Volume Transport (`SolidGlass/DualInterfaceRefract`, Scope 386).
 *
 * Physical optical pipeline (ZERO primitive hardcoding; works on arbitrary closed or thin triangle meshes):
 * 1. Exact unpolarized dielectric Fresnel `F_1(cos_i, eta)` and entry Snell refraction `t_1 = refract(-V, N, 1 / ior)`.
 * 2. Exact dual-interface exit via `Merged-CWBVH-8` (`rfr_trace_closest_hit(..., filterOrdinal = instOrdinal)`):
 *    - Traces inside the solid triangle mesh to find actual exit triangle `(p_exit, n_exit, d_slab)`.
 *    - Supports up to 2 Total Internal Reflection (TIR) internal bounces (`ior^2 * (1 - cos^2) > 1`),
 *      accumulating exact internal Beer-Lambert path length `d_total`.
 *    - Computes Beer-Lambert absorption `T_vol = exp(-sigma_a * d_total)`, exit Fresnel transmittance `T_2 = 1 - F_2`,
 *      and dielectric radiance-transport Jacobian `(eta_out / eta_in)^2` (exact `1.0` for air->glass->air;
 *      `(1/ior)^2` for single-interface entry).
 * 3. Refracted background radiance: projects exit ray onto `opaque_hdr` with roughness-cone 4-tap filter & depth
 *    foreground-rejection, falling back cleanly to `SkyCloudIBL` on off-screen escape, plus Card I/M6 off-axis
 *    media segment `(T_RH, S_RH)` when FogView is active.
 * 4. Surface reflection (`F_1 * SkyCloudIBL` + direct sun GGX specular via `SharedShadowVolume`) composited with
 *    exact energy conservation (`F_1 * L_refl + (1 - F_1) * transmission * T_2 * T_vol * baseColor * L_refr`).
 *
 * Strictly on-demand: `0 Pass / 0 B` when `publication.hasRefractiveTransmission === false`.
 */
import { giCwbvh8RefractTraceInlineWgsl } from "../gi/gi_cwbvh8.js";
import { SHARED_SHADOW_VOLUME_CONSUMER_WGSL } from "./shared_shadow_volume.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import { FOG_TYPES_AND_SAMPLING_WGSL } from "../atmosphere/height_fog.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";

export const SOLID_GLASS_PARAMS_BYTES = 208; // mat4 invVP (64) + mat4 VP (64) + 5 vec4f (80)

export interface SolidGlassParamsInput {
  readonly inverseViewProjection: Float32Array;
  readonly viewProjection: Float32Array;
  readonly cameraPosition: readonly [number, number, number];
  readonly preExposure: number;
  readonly sunDirection: readonly [number, number, number];
  readonly sunActive: boolean;
  readonly sunIrradiance: readonly [number, number, number];
  readonly hasCwbvh: boolean;
  readonly width: number;
  readonly height: number;
  readonly hasFog: boolean;
  readonly hasSharedShadow: boolean;
  readonly skyScale: number;
}

export function packSolidGlassParams(
  input: SolidGlassParamsInput,
  out = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(out);
  const u32 = new Uint32Array(out);
  f32.fill(0);
  f32.set(input.inverseViewProjection.subarray(0, 16), 0);
  f32.set(input.viewProjection.subarray(0, 16), 16);
  // [32..35] cameraPos.xyz, preExposure
  f32[32] = input.cameraPosition[0];
  f32[33] = input.cameraPosition[1];
  f32[34] = input.cameraPosition[2];
  f32[35] = Math.min(Math.max(input.preExposure, 1e-6), 1e6);
  // [36..39] sunDir.xyz, sunActive
  f32[36] = input.sunDirection[0];
  f32[37] = input.sunDirection[1];
  f32[38] = input.sunDirection[2];
  f32[39] = input.sunActive ? 1.0 : 0.0;
  // [40..43] sunIrr.rgb, skyScale
  f32[40] = input.sunIrradiance[0];
  f32[41] = input.sunIrradiance[1];
  f32[42] = input.sunIrradiance[2];
  f32[43] = Math.max(input.skyScale, 0);
  // [44..47] dims.xy (u32), flags (u32): bit0=cwbvh, bit1=fog, bit2=shv
  u32[44] = Math.max(1, input.width >>> 0);
  u32[45] = Math.max(1, input.height >>> 0);
  u32[46] =
    (input.hasCwbvh ? 1 : 0) |
    (input.hasFog ? 2 : 0) |
    (input.hasSharedShadow ? 4 : 0);
  u32[47] = 0;
  return out;
}

export interface SolidGlassRefractionCpuInput {
  readonly viewDir: readonly [number, number, number]; // unit vector from surface toward camera
  readonly entryNormal: readonly [number, number, number]; // outward unit normal at entry
  readonly exitNormal: readonly [number, number, number]; // outward unit normal at exit (ignored if singleInterface)
  readonly ior: number;
  readonly slabThicknessM: number;
  readonly sigmaA: readonly [number, number, number];
  readonly singleInterface?: boolean;
}

export interface SolidGlassRefractionCpuResult {
  readonly fresnelEntry: number;
  readonly fresnelExit: number;
  readonly totalInternalReflection: boolean;
  readonly refractedExitDir: readonly [number, number, number];
  readonly beerLambert: readonly [number, number, number];
  readonly radianceJacobian: number;
  readonly totalTransmittance: readonly [number, number, number];
}

function norm3Cpu(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 1, 0];
}

function dot3Cpu(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function fresnelDielectricExactCpu(cosThetaI: number, etaI: number, etaT: number): number {
  const ci = Math.min(Math.max(Math.abs(cosThetaI), 0), 1);
  const sin2I = Math.max(0, 1 - ci * ci);
  const eta = etaI / Math.max(etaT, 1e-6);
  const sin2T = eta * eta * sin2I;
  if (sin2T >= 1) {
    return 1.0;
  }
  const ct = Math.sqrt(Math.max(0, 1 - sin2T));
  const rs = (etaI * ci - etaT * ct) / Math.max(etaI * ci + etaT * ct, 1e-7);
  const rp = (etaT * ci - etaI * ct) / Math.max(etaT * ci + etaI * ct, 1e-7);
  return Math.min(Math.max(0.5 * (rs * rs + rp * rp), 0), 1);
}

/**
 * Pure CPU exact mirror of Card I/M6 solid glass refraction physics:
 * exact unpolarized Fresnel, Snell entry/exit, TIR detection, Beer-Lambert `exp(-sigma_a * d)`,
 * and exact dielectric radiance-transport Jacobian `(eta_out / eta_in)^2`.
 */
export function evaluateSolidGlassRefractionCpu(
  input: SolidGlassRefractionCpuInput
): SolidGlassRefractionCpuResult {
  const ior = Math.max(input.ior, 1.0);
  const v = norm3Cpu(input.viewDir);
  const n1 = norm3Cpu(input.entryNormal);
  const inc1: [number, number, number] = [-v[0], -v[1], -v[2]];
  const cosI1 = Math.min(Math.max(dot3Cpu(v, n1), 0), 1);
  const f1 = fresnelDielectricExactCpu(cosI1, 1.0, ior);
  const eta1 = 1.0 / ior;
  const k1 = Math.max(0, 1 - eta1 * eta1 * (1 - cosI1 * cosI1));
  const cosT1 = Math.sqrt(k1);
  const t1 = norm3Cpu([
    eta1 * inc1[0] + (eta1 * cosI1 - cosT1) * n1[0],
    eta1 * inc1[1] + (eta1 * cosI1 - cosT1) * n1[1],
    eta1 * inc1[2] + (eta1 * cosI1 - cosT1) * n1[2]
  ]);
  const d = Math.max(input.slabThicknessM, 0);
  const beer: [number, number, number] = [
    Math.exp(-Math.max(input.sigmaA[0], 0) * d),
    Math.exp(-Math.max(input.sigmaA[1], 0) * d),
    Math.exp(-Math.max(input.sigmaA[2], 0) * d)
  ];

  if (input.singleInterface) {
    const jacobian = eta1 * eta1; // (eta_in / eta_out)^2 for radiance entering medium
    const tNet: [number, number, number] = [
      (1 - f1) * beer[0] * jacobian,
      (1 - f1) * beer[1] * jacobian,
      (1 - f1) * beer[2] * jacobian
    ];
    return {
      fresnelEntry: f1,
      fresnelExit: 0,
      totalInternalReflection: false,
      refractedExitDir: t1,
      beerLambert: beer,
      radianceJacobian: jacobian,
      totalTransmittance: tNet
    };
  }

  const n2Out = norm3Cpu(input.exitNormal);
  const n2In: [number, number, number] = [-n2Out[0], -n2Out[1], -n2Out[2]];
  const cosI2 = Math.min(Math.max(-dot3Cpu(t1, n2In), 0), 1);
  const eta2 = ior;
  const sin2T2 = eta2 * eta2 * Math.max(0, 1 - cosI2 * cosI2);
  if (sin2T2 >= 1.0) {
    const refl: [number, number, number] = [
      t1[0] + 2 * cosI2 * n2In[0],
      t1[1] + 2 * cosI2 * n2In[1],
      t1[2] + 2 * cosI2 * n2In[2]
    ];
    return {
      fresnelEntry: f1,
      fresnelExit: 1.0,
      totalInternalReflection: true,
      refractedExitDir: norm3Cpu(refl),
      beerLambert: beer,
      radianceJacobian: 1.0,
      totalTransmittance: [0, 0, 0]
    };
  }
  const f2 = fresnelDielectricExactCpu(cosI2, ior, 1.0);
  const cosT2 = Math.sqrt(Math.max(0, 1 - sin2T2));
  const t2 = norm3Cpu([
    eta2 * t1[0] + (eta2 * cosI2 - cosT2) * n2In[0],
    eta2 * t1[1] + (eta2 * cosI2 - cosT2) * n2In[1],
    eta2 * t1[2] + (eta2 * cosI2 - cosT2) * n2In[2]
  ]);
  const tNet: [number, number, number] = [
    (1 - f1) * (1 - f2) * beer[0],
    (1 - f1) * (1 - f2) * beer[1],
    (1 - f1) * (1 - f2) * beer[2]
  ];
  return {
    fresnelEntry: f1,
    fresnelExit: f2,
    totalInternalReflection: false,
    refractedExitDir: t2,
    beerLambert: beer,
    radianceJacobian: 1.0,
    totalTransmittance: tNet
  };
}

export function solidGlassRefractionWgsl(
  withCwbvh: boolean,
  withFog: boolean,
  lightingTerms = false
): string {
  const cwbvhBlock = withCwbvh ? giCwbvh8RefractTraceInlineWgsl(64, 1, true) : /* wgsl */ `
struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}
@group(1) @binding(8) var<storage, read> shi_optics: array<GiCwbvh8ShadowOptics>;
`;
  const fogBlock = withFog
    ? /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
@group(2) @binding(0) var<uniform> fog_params: FogParameters;
@group(2) @binding(1) var<uniform> env_params: PhysicalEnvironmentParameters;
@group(2) @binding(2) var fog_scatter_3d: texture_3d<f32>;
@group(2) @binding(3) var fog_trans_lut: texture_2d<f32>;
@group(2) @binding(4) var fog_sky_irr_lut: texture_2d<f32>;
`
    : "";

  return /* wgsl */ `
const GLASS_PI: f32 = 3.141592653589793;
${OPTICAL_TRANSPORT_WGSL}
${SHARED_SHADOW_VOLUME_CONSUMER_WGSL}
${cwbvhBlock}
${fogBlock}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var opaque_hdr: texture_2d<f32>;
@group(0) @binding(4) var opaque_depth: texture_depth_2d;
@group(0) @binding(5) var sky_spec_ibl: texture_2d<f32>;
@group(0) @binding(6) var linear_sampler: sampler;
@group(0) @binding(7) var shared_shadow_vol: texture_3d<f32>;
@group(0) @binding(8) var<uniform> shared_shadow_params: SharedShadowVolumeParams;
@group(0) @binding(9) var output_hdr: texture_storage_2d<rgba16float, write>;
${lightingTerms ? "@group(0) @binding(10) var<storage, read_write> trans_terms: array<vec2u>;" : ""}

fn glass_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let l2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(l2, 1.0e-20)), l2 > 1.0e-20);
}

fn glass_oct_encode(d: vec3f) -> vec2f {
  let l1 = abs(d.x) + abs(d.y) + abs(d.z);
  var p = d.xy / max(l1, 1.0e-20);
  if (d.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * s;
  }
  return p * 0.5 + vec2f(0.5);
}

fn glass_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let clip = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return clip.xyz / max(clip.w, 1.0e-6);
}

fn glass_fresnel_exact(cos_i_in: f32, eta_i: f32, eta_t: f32) -> f32 {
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

fn glass_sample_sky(dir: vec3f, rough: f32) -> vec3f {
  let uv = glass_oct_encode(normalize(dir));
  let mips = f32(max(textureNumLevels(sky_spec_ibl), 1u) - 1u);
  let lod = clamp(rough * mips, 0.0, mips);
  let rad709 = textureSampleLevel(sky_spec_ibl, linear_sampler, uv, lod).rgb * params.sun_irr_sky_scale.w;
  return eengine_linear_rec709_to_rec2020_fp16_safe(max(rad709, vec3f(0.0))) * params.camera_pos_exposure.w;
}

fn glass_ggx_sun_spec(n: vec3f, v: vec3f, l: vec3f, rough: f32, f0: f32) -> f32 {
  let nl = max(dot(n, l), 0.0);
  if (nl <= 0.0) {
    return 0.0;
  }
  let nv = max(dot(n, v), 1.0e-4);
  let h = normalize(v + l);
  let nh = max(dot(n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let a = max(rough * rough, 0.002);
  let a2 = a * a;
  let d_den = nh * nh * (a2 - 1.0) + 1.0;
  let d = a2 / max(GLASS_PI * d_den * d_den, 1.0e-8);
  let gv = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  let gl = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  let vis = 0.5 / max(gv + gl, 1.0e-6);
  let om = 1.0 - vh;
  let om2 = om * om;
  let f = f0 + (1.0 - f0) * (om2 * om2 * om);
  return f * d * vis * nl;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = params.dims_flags.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let px = vec2i(id.xy);
  let g_rz = textureLoad(glass_depth, px, 0);
  let bg_hdr = textureLoad(opaque_hdr, px, 0);
  // Instant early-out for all non-refractive pixels (pass-through opaque HDR).
  if (!(g_rz > 0.0 && g_rz <= 1.0)) {
    textureStore(output_hdr, px, bg_hdr);
    return;
  }

  let g0 = textureLoad(glass_gbuf, px, 0);
  let mat_slot = g0.w & 0xffffu;
  let inst_ord = g0.w >> 16u;
  let n_sh = glass_oct_decode(unpack2x16snorm(g0.x));
  let n_geom = glass_oct_decode(unpack2x16snorm(g0.y));
  let br = unpack4x8unorm(g0.z);
  let base_col = br.rgb * br.rgb;
  let rough = clamp(br.a * br.a, 0.002, 1.0);

  let cam_pos = params.camera_pos_exposure.xyz;
  let pre_exp = params.camera_pos_exposure.w;
  let p_entry = glass_reconstruct_world(id.xy, dims, g_rz);
  let to_cam = cam_pos - p_entry;
  let entry_dist = max(length(to_cam), 1.0e-4);
  let v_dir = to_cam / entry_dist;
  let n1 = select(n_sh, -n_sh, dot(n_sh, v_dir) < 0.0);
  let ng1 = select(n_geom, -n_geom, dot(n_geom, v_dir) < 0.0);

  var sigma_a = vec3f(0.0);
  var ior = 1.5;
  var min_slab = 0.02;
  var transmission = 1.0;
  if (mat_slot < arrayLength(&shi_optics)) {
    let opt = shi_optics[mat_slot];
    sigma_a = max(opt.sigmaAIor.rgb, vec3f(0.0));
    ior = max(opt.sigmaAIor.w, 1.0);
    min_slab = max(bitcast<f32>(opt.optMeta.x), 0.005);
    let tr_raw = bitcast<f32>(opt.optMeta.w);
    if (tr_raw > 0.0) {
      transmission = clamp(tr_raw, 0.0, 1.0);
    }
  }

  // 1. Entry interface (air -> glass)
  let cos_i1 = clamp(dot(v_dir, n1), 0.0, 1.0);
  let f1 = glass_fresnel_exact(cos_i1, 1.0, ior);
  let eta_in = 1.0 / ior;
  var ray_dir = refract(-v_dir, n1, eta_in);
  if (dot(ray_dir, ray_dir) < 1.0e-8) {
    ray_dir = -v_dir;
  } else {
    ray_dir = normalize(ray_dir);
  }

  // 2. Dual-interface exit & TIR inside the solid triangle mesh via Merged-CWBVH-8!
  var p_exit = p_entry + ray_dir * min_slab;
  var exit_dir = ray_dir;
  var d_total = min_slab;
  var exit_trans = 1.0 - f1;
  var escaped_solid = false;

  ${
    withCwbvh
      ? `if ((params.dims_flags.z & 1u) != 0u) {
    var cur_o = p_entry - ng1 * 0.003;
    var cur_d = ray_dir;
    d_total = 0.0;
    for (var bounce = 0u; bounce < 3u; bounce++) {
      let ex = rfr_trace_closest_hit(cur_o, cur_d, 0.004, 16.0, 7u, inst_ord, false, lid);
      if (!ex.hit) {
        if (bounce == 0u) {
          d_total = min_slab;
          p_exit = p_entry + cur_d * min_slab;
          exit_dir = cur_d;
          escaped_solid = true;
        }
        break;
      }
      d_total += ex.hitT;
      p_exit = cur_o + cur_d * ex.hitT;
      let n_in = select(ex.worldNormal, -ex.worldNormal, dot(ex.worldNormal, cur_d) > 0.0);
      let cos_i2 = clamp(-dot(cur_d, n_in), 0.0, 1.0);
      let sin2_t2 = ior * ior * max(0.0, 1.0 - cos_i2 * cos_i2);
      if (sin2_t2 >= 1.0) {
        // Total Internal Reflection (TIR): bounce internally and accumulate exact Beer-Lambert length!
        cur_d = normalize(reflect(cur_d, n_in));
        cur_o = p_exit + n_in * 0.003;
        continue;
      }
      let f2 = glass_fresnel_exact(cos_i2, ior, 1.0);
      exit_trans = (1.0 - f1) * (1.0 - f2);
      exit_dir = normalize(refract(cur_d, n_in, ior));
      escaped_solid = true;
      break;
    }
    if (!escaped_solid) {
      exit_trans = 0.0;
    }
  } else {
    let f2 = glass_fresnel_exact(cos_i1, ior, 1.0);
    exit_trans = (1.0 - f1) * (1.0 - f2);
    escaped_solid = true;
  }`
      : `let f2 = glass_fresnel_exact(cos_i1, ior, 1.0);
  exit_trans = (1.0 - f1) * (1.0 - f2);
  escaped_solid = true;`
  }

  let beer_t = exp(-sigma_a * max(d_total, 0.0));

  // 3. Sample refracted background scene along (p_exit, exit_dir) with screen-space depth march + SkyCloudIBL fallback!
  var refr_rad = vec3f(0.0);
  if (exit_trans > 1.0e-4) {
    let op_rz_center = textureLoad(opaque_depth, px, 0);
    var bg_dist = 4.0;
    if (op_rz_center > 0.0 && op_rz_center <= 1.0) {
      let p_bg_c = glass_reconstruct_world(id.xy, dims, op_rz_center);
      bg_dist = clamp(length(p_bg_c - p_exit), 0.05, 64.0);
    }
    // 4-step screen-space intersection refinement along refracted exit ray (converges onto behind-glass surfaces!).
    var sample_uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(dims);
    var hit_screen = false;
    var hit_world = p_exit + exit_dir * bg_dist;
    for (var s = 0u; s < 4u; s++) {
      let frac = (f32(s) + 1.0) * 0.25;
      let p_try = p_exit + exit_dir * (bg_dist * frac);
      let clip = params.view_proj * vec4f(p_try, 1.0);
      if (clip.w > 1.0e-4) {
        let ndc = clip.xy / clip.w;
        let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
        if (all(uv >= vec2f(0.002)) && all(uv <= vec2f(0.998))) {
          let spx = clamp(vec2i(uv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
          let s_rz = textureLoad(opaque_depth, spx, 0);
          if (s_rz > 0.0 && s_rz <= 1.0 && s_rz < g_rz) {
            sample_uv = uv;
            hit_world = glass_reconstruct_world(vec2u(spx), dims, s_rz);
            hit_screen = true;
            if (s_rz >= clip.z / clip.w) {
              break;
            }
          }
        }
      }
    }

    if (hit_screen) {
      // Roughness-scaled 4-tap cone filter (frosted glass) with foreground depth rejection.
      let blur_px = rough * rough * 12.0;
      let inv_dims = vec2f(1.0) / vec2f(dims);
      var sum_c = vec3f(0.0);
      var sum_w = 0.0;
      let offsets = array<vec2f, 4>(
        vec2f(-0.5, -0.5),
        vec2f(0.5, -0.5),
        vec2f(-0.5, 0.5),
        vec2f(0.5, 0.5)
      );
      for (var k = 0u; k < 4u; k++) {
        let tuv = clamp(sample_uv + offsets[k] * blur_px * inv_dims, vec2f(0.0), vec2f(0.9999));
        let tpx = clamp(vec2i(tuv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
        let trz = textureLoad(opaque_depth, tpx, 0);
        if (trz < g_rz) {
          sum_c += textureLoad(opaque_hdr, tpx, 0).rgb;
          sum_w += 1.0;
        }
      }
      refr_rad = select(bg_hdr.rgb, sum_c / sum_w, sum_w > 0.5);
      ${
        withFog
          ? `if ((params.dims_flags.z & 2u) != 0u) {
        let seg = fog_evaluate_off_axis_segment(
          p_exit,
          hit_world,
          params.view_proj,
          fog_params,
          env_params,
          fog_scatter_3d,
          fog_trans_lut,
          fog_sky_irr_lut,
          linear_sampler
        );
        refr_rad = eengine_apply_optical_transport(
          refr_rad,
          eengine_linear_rec709_to_rec2020_fp16_safe(seg.inscattering) * pre_exp,
          seg.transmittance
        );
      }`
          : ""
      }
    } else {
      refr_rad = glass_sample_sky(exit_dir, rough);
    }
  }

  // 4. Surface reflection (SkyCloudIBL + direct sun GGX specular via SharedShadowVolume!)
  let refl_dir = reflect(-v_dir, n1);
  var refl_rad = glass_sample_sky(refl_dir, rough);
  if (params.sun_dir_active.w > 0.5) {
    let sun_dir = normalize(params.sun_dir_active.xyz);
    var sun_vis = vec3f(1.0);
    if ((params.dims_flags.z & 4u) != 0u && shared_shadow_volume_is_active(shared_shadow_params)) {
      let lin_z = max(entry_dist, 0.05);
      sun_vis = shared_shadow_volume_sample_world(p_entry, lin_z, shared_shadow_params, shared_shadow_vol, linear_sampler).rgb;
    }
    let f0_dielectric = ((ior - 1.0) / (ior + 1.0)) * ((ior - 1.0) / (ior + 1.0));
    let spec_brdf = glass_ggx_sun_spec(n1, v_dir, sun_dir, rough, f0_dielectric);
    let sun_spec_709 = params.sun_irr_sky_scale.rgb * sun_vis * spec_brdf;
    refl_rad += eengine_linear_rec709_to_rec2020_fp16_safe(max(sun_spec_709, vec3f(0.0))) * pre_exp;
  }

  // Energy-conserving glass composite (base_col tints transmitted volume; reflection stays achromatic dielectric Fresnel).
  let final_rgb = clamp(
    f1 * refl_rad + exit_trans * transmission * beer_t * base_col * refr_rad,
    vec3f(0.0),
    vec3f(65504.0)
  );
  textureStore(output_hdr, px, vec4f(final_rgb, bg_hdr.a));
  ${
    lightingTerms
      ? `{
    let delta_709 = eengine_linear_rec2020_to_rec709(final_rgb - bg_hdr.rgb) / max(pre_exp, 1.0e-20);
    let clamped = clamp(delta_709, vec3f(-65504.0), vec3f(65504.0));
    let idx = id.y * dims.x + id.x;
    trans_terms[idx] = vec2u(pack2x16float(clamped.rg), pack2x16float(vec2f(clamped.b, 1.0)));
  }`
      : ""
  }
}
`;
}
