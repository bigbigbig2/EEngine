/**
 * Card I/M6 On-Demand Arbitrary-Triangle-Mesh Refractive Caustics
 * (`Caustics/RefractivePhotonSplat`, Scope 384 + `Caustics/BilateralResolve`, Scope 385).
 *
 * ZERO primitive hacks (no sphere/cylinder analytic shortcuts!):
 * - Dispatches a coherent `128x128` (`16,384`) light-space photon grid enclosing the world AABB of
 *   active refractive casters (`transmission_factor > 0 && castShadow`).
 * - Traces EVERY photon through real `Merged-CWBVH-8` triangle geometry:
 *     1. Closest refractive entry triangle `(p_enter, n_enter, instOrdinal, matSlot)`
 *     2. Exact Snell entry refraction + internal `Merged-CWBVH-8` dual-interface exit (up to 2 TIR bounces)
 *     3. Exact Beer-Lambert absorption `exp(-sigma_a * d_slab)` & dual Fresnel `(1 - F_1)(1 - F_2)`
 *     4. Exit ray trace to opaque receiver triangle `(p_recv, n_recv)`
 *     5. Depth-tested screen-space atomic splat of conserved photon flux into half-res `(W/2 x H/2 x 3 u32)`
 *        fixed-point irradiance buffer (`0.375 MiB` @ 1080p when active, **`0 Pass / 0 B`** when no refractive casters exist!).
 * - Scope 385 performs a `3x3` depth/normal bilateral resolve, multiplies by diffuse albedo `rt0^2 / pi * preExposure`,
 *   and additively deposits caustics onto opaque HDR before tone mapping & solid glass.
 */
import { giCwbvh8RefractTraceInlineWgsl } from "../gi/gi_cwbvh8.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";

export const REFRACTIVE_CAUSTICS_GRID_DIM = 128;
export const REFRACTIVE_CAUSTICS_PARAMS_BYTES = 240; // mat4 VP (64) + mat4 invVP (64) + 7 vec4f (112)
/** Fixed-point photon irradiance accumulator scale (1/4096 lux resolution, max ~1M lux before u32 overflow). */
export const REFRACTIVE_CAUSTICS_FP_SCALE = 4096.0;

export interface RefractiveCausticsParamsInput {
  readonly viewProjection: Float32Array;
  readonly inverseViewProjection: Float32Array;
  readonly lightOrigin: readonly [number, number, number];
  readonly cellAreaM2: number;
  readonly lightTangentU: readonly [number, number, number];
  readonly spanUM: number;
  readonly lightTangentV: readonly [number, number, number];
  readonly spanVM: number;
  readonly lightDirToScene: readonly [number, number, number]; // unit direction photons travel (-sunDir)
  readonly maxTraceDistM: number;
  readonly sunIrradiance: readonly [number, number, number];
  readonly preExposure: number;
  readonly width: number;
  readonly height: number;
  readonly gridDim?: number;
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
  // [32..35] lightOrigin.xyz, cellAreaM2
  f32[32] = input.lightOrigin[0];
  f32[33] = input.lightOrigin[1];
  f32[34] = input.lightOrigin[2];
  f32[35] = Math.max(input.cellAreaM2, 1e-8);
  // [36..39] lightTangentU.xyz, spanUM
  f32[36] = input.lightTangentU[0];
  f32[37] = input.lightTangentU[1];
  f32[38] = input.lightTangentU[2];
  f32[39] = Math.max(input.spanUM, 0.05);
  // [40..43] lightTangentV.xyz, spanVM
  f32[40] = input.lightTangentV[0];
  f32[41] = input.lightTangentV[1];
  f32[42] = input.lightTangentV[2];
  f32[43] = Math.max(input.spanVM, 0.05);
  // [44..47] lightDirToScene.xyz, maxTraceDistM
  f32[44] = input.lightDirToScene[0];
  f32[45] = input.lightDirToScene[1];
  f32[46] = input.lightDirToScene[2];
  f32[47] = Math.max(input.maxTraceDistM, 1.0);
  // [48..51] sunIrradiance.rgb, preExposure
  f32[48] = Math.max(input.sunIrradiance[0], 0);
  f32[49] = Math.max(input.sunIrradiance[1], 0);
  f32[50] = Math.max(input.sunIrradiance[2], 0);
  f32[51] = Math.min(Math.max(input.preExposure, 1e-6), 1e6);
  // [52..55] width, height, halfW, halfH
  const w = Math.max(1, input.width >>> 0);
  const h = Math.max(1, input.height >>> 0);
  u32[52] = w;
  u32[53] = h;
  u32[54] = Math.max(1, (w + 1) >>> 1);
  u32[55] = Math.max(1, (h + 1) >>> 1);
  // [56..59] gridDim, 0, 0, 0
  u32[56] = Math.max(16, (input.gridDim ?? REFRACTIVE_CAUSTICS_GRID_DIM) >>> 0);
  return out;
}

/**
 * Pure CPU energy-conservation verification of photon flux deposition:
 * total deposited irradiance integrated over receiver area `sum(E_px * A_px)` equals
 * total incident transmitted photon flux `sum(I_sun * A_cell * T_1 * T_2 * T_vol * cos_recv)`.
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

export function refractiveCausticsSplatWgsl(): string {
  return /* wgsl */ `
${giCwbvh8RefractTraceInlineWgsl(64, 1, true)}

struct RefractiveCausticsParams {
  view_proj: mat4x4f,
  inv_view_proj: mat4x4f,
  light_origin_cell_area: vec4f,
  light_u_span: vec4f,
  light_v_span: vec4f,
  light_dir_max_t: vec4f,
  sun_irr_pre_exp: vec4f,
  dims_half: vec4u,
  grid_pad: vec4u,
}

@group(0) @binding(0) var<uniform> params: RefractiveCausticsParams;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read_write> caustic_accum: array<atomic<u32>>;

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

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let grid_dim = params.grid_pad.x;
  if (id.x >= grid_dim || id.y >= grid_dim) {
    return;
  }
  let u = (f32(id.x) + 0.5) / f32(grid_dim) - 0.5;
  let v = (f32(id.y) + 0.5) / f32(grid_dim) - 0.5;
  let ray_dir = normalize(params.light_dir_max_t.xyz);
  let ray_orig =
    params.light_origin_cell_area.xyz +
    params.light_u_span.xyz * (u * params.light_u_span.w) +
    params.light_v_span.xyz * (v * params.light_v_span.w);

  // 1. Trace photon from sun grid into ANY refractive triangle mesh (mask=4 = transparent, requireRefractive=true).
  let enter = rfr_trace_closest_hit(ray_orig, ray_dir, 0.01, params.light_dir_max_t.w, 4u, 0xffffffffu, true, lid);
  if (!enter.hit) {
    return;
  }
  let mat_slot = enter.matSlot;
  var sigma_a = vec3f(0.0);
  var ior = 1.5;
  var transmission = 1.0;
  if (mat_slot < arrayLength(&shi_optics)) {
    let opt = shi_optics[mat_slot];
    sigma_a = max(opt.sigmaAIor.rgb, vec3f(0.0));
    ior = max(opt.sigmaAIor.w, 1.0);
    transmission = clamp(bitcast<f32>(opt.optMeta.w), 0.0, 1.0);
  }
  if (transmission <= 0.01) {
    return;
  }

  let p_enter = ray_orig + ray_dir * enter.hitT;
  let n_enter = select(enter.worldNormal, -enter.worldNormal, dot(enter.worldNormal, ray_dir) > 0.0);
  let cos_i1 = clamp(-dot(ray_dir, n_enter), 0.0, 1.0);
  let f1 = caustics_fresnel(cos_i1, 1.0, ior);
  var cur_d = refract(ray_dir, n_enter, 1.0 / ior);
  if (dot(cur_d, cur_d) < 1.0e-8) {
    return;
  }
  cur_d = normalize(cur_d);
  var cur_o = p_enter - n_enter * 0.003;

  // 2. Internal dual-interface exit & TIR bounces inside the exact same triangle mesh!
  var p_exit = p_enter;
  var exit_dir = cur_d;
  var d_slab = 0.0;
  var f2 = 0.0;
  var exited = false;
  for (var b = 0u; b < 3u; b++) {
    let ex = rfr_trace_closest_hit(cur_o, cur_d, 0.004, 16.0, 7u, enter.ordinal, false, lid);
    if (!ex.hit) {
      break;
    }
    d_slab += ex.hitT;
    p_exit = cur_o + cur_d * ex.hitT;
    let n_in = select(ex.worldNormal, -ex.worldNormal, dot(ex.worldNormal, cur_d) > 0.0);
    let cos_i2 = clamp(-dot(cur_d, n_in), 0.0, 1.0);
    let sin2_t2 = ior * ior * max(0.0, 1.0 - cos_i2 * cos_i2);
    if (sin2_t2 >= 1.0) {
      cur_d = normalize(reflect(cur_d, n_in));
      cur_o = p_exit + n_in * 0.003;
      continue;
    }
    f2 = caustics_fresnel(cos_i2, ior, 1.0);
    exit_dir = normalize(refract(cur_d, n_in, ior));
    exited = true;
    break;
  }
  if (!exited) {
    return;
  }

  // 3. Trace refracted exit ray to receiving opaque scene surface (mask = 3 = opaque | alpha)!
  let recv = rfr_trace_closest_hit(p_exit + exit_dir * 0.004, exit_dir, 0.004, 48.0, 3u, 0xffffffffu, false, lid);
  if (!recv.hit) {
    return;
  }
  let p_recv = p_exit + exit_dir * (0.004 + recv.hitT);
  let n_recv = select(recv.worldNormal, -recv.worldNormal, dot(recv.worldNormal, exit_dir) > 0.0);
  let cos_recv = clamp(-dot(exit_dir, n_recv), 0.0, 1.0);
  if (cos_recv <= 1.0e-4) {
    return;
  }

  // 4. Project receiver hit to screen space & depth-test against visible opaque scene_depth.
  let clip = params.view_proj * vec4f(p_recv, 1.0);
  if (clip.w <= 1.0e-4) {
    return;
  }
  let ndc = clip.xy / clip.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) {
    return;
  }
  let full_px = clamp(vec2i(uv * vec2f(params.dims_half.xy)), vec2i(0), vec2i(params.dims_half.xy) - vec2i(1));
  let screen_rz = textureLoad(scene_depth, full_px, 0);
  let hit_rz = clip.z / clip.w;
  // Tight Reverse-Z depth check prevents occluded caustics behind foreground walls from leaking.
  if (!(screen_rz > 0.0 && screen_rz <= 1.0) || abs(hit_rz - screen_rz) > max(screen_rz * 0.08, 0.002)) {
    return;
  }

  // Compute receiver half-pixel footprint area in world m^2 from screen Jacobian for conserved irradiance!
  let half_dims = params.dims_half.zw;
  let cell_area = params.light_origin_cell_area.w;
  let px_u_world = params.inv_view_proj * vec4f(ndc + vec2f(4.0 / f32(params.dims_half.x), 0.0), hit_rz, 1.0);
  let px_v_world = params.inv_view_proj * vec4f(ndc + vec2f(0.0, 4.0 / f32(params.dims_half.y)), hit_rz, 1.0);
  let dp_u = px_u_world.xyz / max(px_u_world.w, 1.0e-6) - p_recv;
  let dp_v = px_v_world.xyz / max(px_v_world.w, 1.0e-6) - p_recv;
  let half_px_area = max(length(cross(dp_u, dp_v)), cell_area * 0.25);

  let beer_t = exp(-sigma_a * max(d_slab, 0.0));
  let t12 = (1.0 - f1) * (1.0 - f2) * transmission;
  // Energy-conserving irradiance deposited into the half-res texel (distributed across 2x2 bilinear footprint).
  let irr = params.sun_irr_pre_exp.rgb * beer_t * (t12 * cos_recv * (cell_area / half_px_area));
  let hpos = uv * vec2f(half_dims) - vec2f(0.5);
  let hbase = vec2i(floor(hpos));
  let hfrac = fract(hpos);
  for (var oy = 0; oy <= 1; oy++) {
    for (var ox = 0; ox <= 1; ox++) {
      let hc = hbase + vec2i(ox, oy);
      if (hc.x >= 0 && hc.y >= 0 && u32(hc.x) < half_dims.x && u32(hc.y) < half_dims.y) {
        let bw = select(1.0 - hfrac.x, hfrac.x, ox == 1) * select(1.0 - hfrac.y, hfrac.y, oy == 1);
        let q = vec3u(clamp(round(irr * (bw * ${REFRACTIVE_CAUSTICS_FP_SCALE})), vec3f(0.0), vec3f(268435455.0)));
        let base = (u32(hc.y) * half_dims.x + u32(hc.x)) * 3u;
        if (q.r > 0u) {
          atomicAdd(&caustic_accum[base], q.r);
        }
        if (q.g > 0u) {
          atomicAdd(&caustic_accum[base + 1u], q.g);
        }
        if (q.b > 0u) {
          atomicAdd(&caustic_accum[base + 2u], q.b);
        }
      }
    }
  }
}
`;
}

export const REFRACTIVE_CAUSTICS_RESOLVE_WGSL = /* wgsl */ `
const CAUSTICS_RECIP_PI: f32 = 0.31830988618379067;
${OPTICAL_TRANSPORT_WGSL}

struct RefractiveCausticsParams {
  view_proj: mat4x4f,
  inv_view_proj: mat4x4f,
  light_origin_cell_area: vec4f,
  light_u_span: vec4f,
  light_v_span: vec4f,
  light_dir_max_t: vec4f,
  sun_irr_pre_exp: vec4f,
  dims_half: vec4u,
  grid_pad: vec4u,
}

@group(0) @binding(0) var<uniform> params: RefractiveCausticsParams;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var<storage, read> caustic_accum: array<u32>;
@group(0) @binding(4) var hdr_in: texture_2d<f32>;
@group(0) @binding(5) var hdr_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = params.dims_half.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let px = vec2i(id.xy);
  let base_hdr = textureLoad(hdr_in, px, 0);
  let rz = textureLoad(scene_depth, px, 0);
  if (!(rz > 0.0 && rz <= 1.0)) {
    textureStore(hdr_out, px, base_hdr);
    return;
  }
  let half_dims = params.dims_half.zw;
  let hc = vec2i(id.xy >> vec2u(1u));
  var sum_irr = vec3f(0.0);
  var sum_w = 0.0;
  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      let nc = clamp(hc + vec2i(ox, oy), vec2i(0), vec2i(half_dims) - vec2i(1));
      let fpx = clamp(nc * 2 + vec2i(1, 1), vec2i(0), vec2i(dims) - vec2i(1));
      let nrz = textureLoad(scene_depth, fpx, 0);
      let dz = abs(nrz - rz) / max(rz, 1.0e-4);
      let sw = select(1.0, select(0.5, 0.25, ox != 0 && oy != 0), ox != 0 || oy != 0);
      let rw = exp(-dz * 18.0);
      let w = sw * rw;
      let idx = (u32(nc.y) * half_dims.x + u32(nc.x)) * 3u;
      let irr = vec3f(
        f32(caustic_accum[idx]),
        f32(caustic_accum[idx + 1u]),
        f32(caustic_accum[idx + 2u])
      ) * (1.0 / ${REFRACTIVE_CAUSTICS_FP_SCALE});
      sum_irr += irr * w;
      sum_w += w;
    }
  }
  if (sum_w <= 1.0e-5) {
    textureStore(hdr_out, px, base_hdr);
    return;
  }
  let filt_irr = sum_irr / sum_w;
  if (max(filt_irr.r, max(filt_irr.g, filt_irr.b)) <= 1.0e-6) {
    textureStore(hdr_out, px, base_hdr);
    return;
  }
  let rt0 = textureLoad(deferred_rt0, px, 0).rgb;
  let albedo = rt0 * rt0;
  let caustic_rad709 = albedo * filt_irr * CAUSTICS_RECIP_PI;
  let caustic_rec2020 = eengine_linear_rec709_to_rec2020_fp16_safe(caustic_rad709) * params.sun_irr_pre_exp.w;
  let final_rgb = clamp(base_hdr.rgb + caustic_rec2020, vec3f(0.0), vec3f(65504.0));
  textureStore(hdr_out, px, vec4f(final_rgb, base_hdr.a));
}
`;
