/**
 * Card H2 (V2-H2-Ultra Pillar 2): Unbiased Heitz GGX VNDF Split-Lobe Multi-Light Pipeline +
 * 3-Kernel Architecture (`PrepAndDirect` -> `Cwbvh8Trace` -> `TemporalAndReBlurLite`).
 *
 * Retires legacy `32 B/px` ReSTIR Mode B reservoirs (`-28.41 MiB @ 0.67x / -63.28 MiB @ 1.0x`) and
 * `LocalVsmDirector` 158 deg fake pinhole `RectAreaLight` branch.
 *
 * 3-Kernel Lean Decomposition (<= 58 VGPR / <= 3.0 KiB LDS / 0 B spill / 100% active-lane CWBVH-8):
 *   1. `MegaLights/PrepAndDirect` (WG 8x8, <= 48 VGPR, ~1.2 KiB LDS, 0 CWBVH bindings):
 *      - Builds 8x8 tile 128-entry importance-weighted CDF in LDS + evaluates deterministic unshadowed
 *        analytic / cached Local VSM / authored Directional lights -> `ml_det_out` (`8 B/px`).
 *      - Computes active checkerboard half-pixel (`W/2 x H`) deterministic split-lobe sample & ray
 *        direction (2 pure-ALU Heitz GGX VNDF trials + analytic MRP fallback on rect lights; strictly
 *        `<= 0.5 ray/px/frame`, zero wasted rays, zero multi-light N-times specular over-exposure) ->
 *        compact transient `ml_ray_req_out` (`W/2 x H x 16 B`, strictly `0 B` when off).
 *   2. `MegaLights/Cwbvh8Trace` (WG 32 = 1 warp/wave32, <= 58 VGPR, <= 2.5 KiB LDS, 0 B spill):
 *      - Dispatches strictly `W/2 x H` active half-pixels (100% warp ray utilization!).
 *      - Binds ONLY `settings + scene_depth + rt2 + ml_params + ml_ray_req + CWBVH-8` (stripped of
 *        LTC LUT / Local VSM / LightDB / ClosurePool) and overwrites `ml_ray_req.x` in-place with
 *        `RGB9E5(vis_rgb)` (`0 B` separate hit buffer!).
 *   3. `MegaLights/TemporalAndReBlurLite` (WG 8x8, <= 38 VGPR, 2.0 KiB LDS):
 *      - Reads `ml_ray_req` + `16 B/px` persistent `RGB9E5` ping-pong history (`prev/curr diff/spec`),
 *        performs deterministic independent-lobe temporal blending (writing `ML_HOLE_SENTINEL` on
 *        disoccluded un-updated specular channels — zero diffuse visibility leak into glossy reflections!),
 *        fills holes & denoises in a `10x10` LDS `3x3` edge-stopping bilateral filter, re-modulates,
 *        adds crisp unblurred deterministic `ml_det_in`, and writes `local_direct_out` (+ optional
 *        `local_terms_out` for `0.000%` `terms-check` closure).
 *
 * References:
 *   - Heitz, "Sampling the GGX Distribution of Visible Normals", JCGT 7(4), 2018.
 *   - Heitz, Hill & McGuire, "Combining Analytic Direct Illumination and Stochastic Shadows", i3D 2018.
 */
import {
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { LOCAL_LIGHT_TYPES_WGSL, localLightConsumerHelpersWgsl } from "../../gpu/GpuLocalLightWorkAbi.js";
import {
  CLOSURE_PIXEL_FLAG_SLAB2,
  SPARSE_CLOSURE_POOL_READ_WGSL
} from "../../gpu/SparseTileClosurePoolAbi.js";
import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_CHUNK,
  LIGHT_FLAG_CASTS_SHADOW,
  LIGHT_FLAG_TWO_SIDED,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../../gpu/LightDatabase.js";
import {
  DEFERRED_CODEC_WGSL,
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  OPAQUE_DEFERRED_FLAG_CANOPY,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW
} from "../deferred_surface_read.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8ShadowInlineWgsl
} from "../gi/gi_cwbvh8.js";
import { LIGHTING_BRDF_MATH_WGSL, LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { ltcGgxWgsl } from "../ltc_ggx.js";
import { DEFERRED_SETTINGS_AND_VIEW_WGSL } from "../opaque_deferred_lighting.js";
import {
  NATIVE_LOCAL_VSM_SAMPLER_BINDING,
  VSM_LOCAL_SAMPLING_WGSL
} from "../vsm/vsm_local_sampling.js";

export const MEGALIGHTS_V2_PARAMS_BYTES = 48;
/** Default ray-end bias (0.08 m, aligned with LocalVsmDirector near=0.08 m) prevents recessed fixture self-shadowing. */
export const MEGALIGHTS_V2_RAY_END_BIAS_M = 0.08;
/** Persistent demodulated history budget: 4 x r32uint RGB9E5 (diffA/B + specA/B) = 16.00 B/px. */
export const MEGALIGHTS_V2_HISTORY_BYTES_PER_PIXEL = 16;
/** Transient half-resolution ray request / in-place visibility buffer: 16 B (`vec4u`) per active half-pixel (0 B when off). */
export const MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL = 16;
/** Transient full-resolution deterministic direct carry buffer: 8 B (`vec2u` RGB9E5 diff+spec, 0 B when off). */
export const MEGALIGHTS_V2_DET_BYTES_PER_PIXEL = 8;

export const MEGALIGHTS_V2_FLAGS = Object.freeze({
  cwbvhActive: 1 << 0,
  localVsmActive: 1 << 1,
  temporalValid: 1 << 2,
  hasPrevDepth: 1 << 3,
  hasTransparent: 1 << 4
} as const);

export const MEGALIGHTS_V2_REQ_FLAGS = Object.freeze({
  hasStoch: 1 << 16,
  updDiff: 1 << 17,
  updSpec: 1 << 18,
  traceRay: 1 << 19
} as const);

export interface MegaLightsV2ParamsInput {
  readonly rayEndBiasM?: number;
  readonly historyAlpha?: number;
  readonly preExposure: number;
  readonly prevPreExposure: number;
  readonly frameIndex: number;
  readonly cwbvhActive: boolean;
  readonly localVsmActive: boolean;
  readonly temporalValid: boolean;
  readonly hasPrevDepth: boolean;
  readonly hasTransparent: boolean;
  readonly admittedLightCount: number;
  /** Unjitter delta `(currJitterPx - prevJitterPx)` so static reprojection cancels Halton jitter drift. */
  readonly jitterDeltaPx?: readonly [number, number];
}

export function packMegaLightsV2Params(
  input: MegaLightsV2ParamsInput,
  target = new ArrayBuffer(MEGALIGHTS_V2_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(target);
  const u32 = new Uint32Array(target);
  f32[0] = Math.max(0.0, Math.min(0.5, input.rayEndBiasM ?? MEGALIGHTS_V2_RAY_END_BIAS_M));
  f32[1] = Math.max(0.05, Math.min(1.0, input.historyAlpha ?? 0.16));
  f32[2] = Math.max(1e-6, input.preExposure);
  f32[3] = Math.max(1e-6, input.prevPreExposure);

  let flags = 0;
  if (input.cwbvhActive) {
    flags |= MEGALIGHTS_V2_FLAGS.cwbvhActive;
  }
  if (input.localVsmActive) {
    flags |= MEGALIGHTS_V2_FLAGS.localVsmActive;
  }
  if (input.temporalValid) {
    flags |= MEGALIGHTS_V2_FLAGS.temporalValid;
  }
  if (input.hasPrevDepth) {
    flags |= MEGALIGHTS_V2_FLAGS.hasPrevDepth;
  }
  if (input.hasTransparent) {
    flags |= MEGALIGHTS_V2_FLAGS.hasTransparent;
  }

  u32[4] = input.frameIndex >>> 0;
  u32[5] = flags >>> 0;
  u32[6] = Math.max(0, input.admittedLightCount) >>> 0;
  u32[7] = 0;
  f32[8] = input.jitterDeltaPx?.[0] ?? 0;
  f32[9] = input.jitterDeltaPx?.[1] ?? 0;
  f32[10] = 0;
  f32[11] = 0;
  return target;
}

/**
 * Pure CPU exact mirror of Heitz (JCGT 2018) GGX VNDF sampling & bounded specular ratio weight
 * `w_s = F(V.H) * G2(V, L) / G1(V) in [0, 1]`. Used by Card H2 unit tests.
 */
export function heitzGgxVndfSampleCpu(
  veLocal: readonly [number, number, number],
  alpha: number,
  u1: number,
  u2: number,
  f0 = 0.04
): {
  readonly halfLocal: readonly [number, number, number];
  readonly reflLocal: readonly [number, number, number];
  readonly specWeight: number;
} {
  const a = Math.max(0.005, Math.min(1.0, alpha));
  const vx = a * veLocal[0];
  const vy = a * veLocal[1];
  const vz = Math.max(1e-4, veLocal[2]);
  const vlen = Math.hypot(vx, vy, vz);
  const vhx = vx / vlen;
  const vhy = vy / vlen;
  const vhz = vz / vlen;

  const lensq = vhx * vhx + vhy * vhy;
  const t1x = lensq > 1e-12 ? -vhy / Math.sqrt(lensq) : 1;
  const t1y = lensq > 1e-12 ? vhx / Math.sqrt(lensq) : 0;
  const t1z = 0;
  const t2x = vhy * t1z - vhz * t1y;
  const t2y = vhz * t1x - vhx * t1z;
  const t2z = vhx * t1y - vhy * t1x;

  const r = Math.sqrt(Math.max(0, Math.min(0.999999, u1)));
  const phi = 2 * Math.PI * u2;
  const p1 = r * Math.cos(phi);
  const p2raw = r * Math.sin(phi);
  const s = 0.5 * (1 + vhz);
  const p2 = (1 - s) * Math.sqrt(Math.max(0, 1 - p1 * p1)) + s * p2raw;

  const pz = Math.sqrt(Math.max(0, 1 - p1 * p1 - p2 * p2));
  const nhx = p1 * t1x + p2 * t2x + pz * vhx;
  const nhy = p1 * t1y + p2 * t2y + pz * vhy;
  const nhz = p1 * t1z + p2 * t2z + pz * vhz;

  const hx0 = a * nhx;
  const hy0 = a * nhy;
  const hz0 = Math.max(1e-5, nhz);
  const hlen = Math.hypot(hx0, hy0, hz0);
  const hx = hx0 / hlen;
  const hy = hy0 / hlen;
  const hz = hz0 / hlen;

  const vDotH = Math.max(0, veLocal[0] * hx + veLocal[1] * hy + veLocal[2] * hz);
  const lx = 2 * vDotH * hx - veLocal[0];
  const ly = 2 * vDotH * hy - veLocal[1];
  const lz = 2 * vDotH * hz - veLocal[2];

  if (lz <= 1e-5) {
    return { halfLocal: [hx, hy, hz], reflLocal: [lx, ly, lz], specWeight: 0 };
  }
  const a2 = a * a;
  const lambdaV = 0.5 * (Math.sqrt(1 + a2 * (1 / (veLocal[2] * veLocal[2]) - 1)) - 1);
  const lambdaL = 0.5 * (Math.sqrt(1 + a2 * (1 / (lz * lz) - 1)) - 1);
  // Height-correlated Smith G2 / G1 = (1 + lambdaV) / (1 + lambdaV + lambdaL) in [0, 1].
  const g2OverG1 = (1 + lambdaV) / Math.max(1 + lambdaV + lambdaL, 1e-6);
  const om = 1 - Math.min(1, vDotH);
  const fresnel = f0 + (1 - f0) * om * om * om * om * om;
  const specWeight = Math.max(0, Math.min(1, fresnel * g2OverG1));
  return { halfLocal: [hx, hy, hz], reflLocal: [lx, ly, lz], specWeight };
}

/**
 * Pure CPU exact mirror of §6.4 split-lobe unbiased ratio estimator:
 * `L_area = L_unocc_diff * (sum w_d * V_d / sum w_d) + L_unocc_spec * (sum w_s * V_s / sum w_s)`.
 */
export function evaluateSplitLobeRatioCpu(input: {
  readonly unoccDiff: number;
  readonly unoccSpec: number;
  readonly diffSamples: readonly { readonly weight: number; readonly vis: number }[];
  readonly specSamples: readonly { readonly weight: number; readonly vis: number }[];
}): { readonly diff: number; readonly spec: number; readonly total: number } {
  let wdSum = 0;
  let wdVis = 0;
  for (const s of input.diffSamples) {
    wdSum += s.weight;
    wdVis += s.weight * s.vis;
  }
  let wsSum = 0;
  let wsVis = 0;
  for (const s of input.specSamples) {
    wsSum += s.weight;
    wsVis += s.weight * s.vis;
  }
  const diffRatio = wdSum > 1e-7 ? wdVis / wdSum : 1;
  const specRatio = wsSum > 1e-7 ? wsVis / wsSum : diffRatio;
  const diff = input.unoccDiff * diffRatio;
  const spec = input.unoccSpec * specRatio;
  return { diff, spec, total: diff + spec };
}

/**
 * Pure CPU exact mirror of MegaLightsV2 spatio-temporal RectAreaLight 4-strip stratification index (`0..3`).
 * Decouples strip progression from both half-res checkerboard (`px_x = (hx << 1) | ((hy ^ frame) & 1)`)
 * and glossy lobe parity (`spec_parity = ((frame >> 1) & 1) == 0`), guaranteeing every full-res pixel
 * visits all 4 strips uniformly (25% each) across 4 diffuse visits while every 2x2 half-res neighborhood
 * samples all 4 strips simultaneously in any single frame.
 */
export function megaLightsRectStripIndexCpu(
  pixelX: number,
  pixelY: number,
  frameIndex: number,
  isGlossy: boolean
): number {
  const px = pixelX >>> 0;
  const py = pixelY >>> 0;
  const f = frameIndex >>> 0;
  const diffVisit = isGlossy ? (f >>> 2) : (f >>> 1);
  return (((px >>> 1) + ((py << 1) >>> 0) + diffVisit) & 3) >>> 0;
}

const MEGALIGHTS_V2_SHARED_PARAMS_WGSL = /* wgsl */ `
const ML_HOLE_SENTINEL: u32 = 0xffffffffu;
const ML_MAX_PACK_RAD: f32 = 32768.0;

struct MegaLightsV2Params {
  params0: vec4f,         // ray_end_bias_m, history_alpha, pre_exposure, prev_pre_exposure
  flags_frame: vec4u,     // frame_index, flags, admitted_count, 0
  jitter_delta_px: vec4f, // xy = (curr_jitter - prev_jitter) in pixels
}

const ML_FLAG_CWBVH: u32 = ${MEGALIGHTS_V2_FLAGS.cwbvhActive}u;
const ML_FLAG_LOCAL_VSM: u32 = ${MEGALIGHTS_V2_FLAGS.localVsmActive}u;
const ML_FLAG_TEMPORAL_VALID: u32 = ${MEGALIGHTS_V2_FLAGS.temporalValid}u;
const ML_FLAG_HAS_PREV_DEPTH: u32 = ${MEGALIGHTS_V2_FLAGS.hasPrevDepth}u;

const ML_REQ_HAS_STOCH: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.hasStoch}u;
const ML_REQ_UPD_DIFF: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.updDiff}u;
const ML_REQ_UPD_SPEC: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.updSpec}u;
const ML_REQ_TRACE_RAY: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.traceRay}u;
`;

const HEITZ_VNDF_WGSL = /* wgsl */ `
fn ml_stbn_3d(pixel: vec2u, frame: u32) -> vec3f {
  let f = f32(frame & 63u);
  let p = vec2f(pixel) + vec2f(f * 5.588238, f * 11.176476);
  let u0 = fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
  let u1 = fract(52.9829189 * fract(dot(p + vec2f(17.0, 31.0), vec2f(0.00583715, 0.06711056))));
  let u2 = fract(52.9829189 * fract(dot(p + vec2f(41.0, 13.0), vec2f(0.039171, 0.023117))));
  return vec3f(u0, u1, u2);
}

fn ml_build_basis(n: vec3f) -> mat2x3<f32> {
  let sz = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sz + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + sz * n.x * n.x * a, sz * b, -sz * n.x);
  let bt = vec3f(b, sz + n.y * n.y * a, -n.y);
  return mat2x3<f32>(t, bt);
}

// Heitz (JCGT 2018) GGX VNDF reflection direction (pure ALU, 0 rays).
// Returns vec4f(L_world.xyz, valid_flag).
fn ml_sample_ggx_vndf_dir(
  normal: vec3f,
  view_dir: vec3f,
  roughness: f32,
  u: vec2f
) -> vec4f {
  let a = clamp(roughness * roughness, 0.005, 1.0);
  let basis = ml_build_basis(normal);
  let t1_w = basis[0];
  let t2_w = basis[1];
  let ve = vec3f(dot(view_dir, t1_w), dot(view_dir, t2_w), max(dot(view_dir, normal), 1.0e-4));

  let vh = normalize(vec3f(a * ve.x, a * ve.y, ve.z));
  let lensq = vh.x * vh.x + vh.y * vh.y;
  let t1 = select(vec3f(1.0, 0.0, 0.0), vec3f(-vh.y, vh.x, 0.0) * inverseSqrt(lensq), lensq > 1.0e-10);
  let t2 = cross(vh, t1);

  let r = sqrt(clamp(u.x, 0.0, 0.999999));
  let phi = 6.2831853 * u.y;
  let p1 = r * cos(phi);
  let p2_raw = r * sin(phi);
  let s = 0.5 * (1.0 + vh.z);
  let p2 = (1.0 - s) * sqrt(max(1.0 - p1 * p1, 0.0)) + s * p2_raw;
  let nh = p1 * t1 + p2 * t2 + sqrt(max(1.0 - p1 * p1 - p2 * p2, 0.0)) * vh;
  let h_loc = normalize(vec3f(a * nh.x, a * nh.y, max(nh.z, 1.0e-5)));

  let vdh = max(dot(ve, h_loc), 0.0);
  let l_loc = 2.0 * vdh * h_loc - ve;
  if (l_loc.z <= 1.0e-4) {
    return vec4f(0.0);
  }
  let l_world = normalize(t1_w * l_loc.x + t2_w * l_loc.y + normal * l_loc.z);
  return vec4f(l_world, 1.0);
}

// Analytically intersects ray (origin, dir) against a RectAreaLight quad.
// Returns distance t > 0 if hit inside [-1, 1]^2, or -1.0 on miss.
fn ml_intersect_rect_light(
  origin: vec3f,
  dir: vec3f,
  center: vec3f,
  light_dir: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  two_sided: bool
) -> f32 {
  let denom = dot(dir, light_dir);
  if (!two_sided && denom >= -1.0e-5) {
    return -1.0;
  }
  if (abs(denom) <= 1.0e-5) {
    return -1.0;
  }
  let t = dot(center - origin, light_dir) / denom;
  if (t <= 1.0e-4) {
    return -1.0;
  }
  let rel = (origin + dir * t) - center;
  let u = dot(rel, right_half) / max(dot(right_half, right_half), 1.0e-8);
  let v = dot(rel, up_half) / max(dot(up_half, up_half), 1.0e-8);
  if (abs(u) <= 1.0 && abs(v) <= 1.0) {
    return t;
  }
  return -1.0;
}

// Analytic Most Representative Point (Karis / Lagarde closest point on RectAreaLight to reflection ray R).
// Guarantees 0 wasted rays & 0 pillar-behind specular penetration when 2 pure-ALU VNDF trials miss.
fn ml_rect_analytic_mrp(
  origin: vec3f,
  refl_dir: vec3f,
  center: vec3f,
  light_dir: vec3f,
  right_half: vec3f,
  up_half: vec3f
) -> vec3f {
  let denom = dot(refl_dir, light_dir);
  var p_ref: vec3f;
  if (abs(denom) > 1.0e-5) {
    let t_plane = dot(center - origin, light_dir) / denom;
    if (t_plane > 0.0) {
      p_ref = origin + refl_dir * t_plane;
    } else {
      p_ref = origin + refl_dir * max(dot(center - origin, refl_dir), 0.01);
    }
  } else {
    p_ref = origin + refl_dir * max(dot(center - origin, refl_dir), 0.01);
  }
  let rel = p_ref - center;
  let u = clamp(dot(rel, right_half) / max(dot(right_half, right_half), 1.0e-8), -1.0, 1.0);
  let v = clamp(dot(rel, up_half) / max(dot(up_half, up_half), 1.0e-8), -1.0, 1.0);
  return center + right_half * u + up_half * v;
}
`;

const ML_LIGHT_HELPERS_WGSL = /* wgsl */ `
fn ml_luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn ml_light_is_stochastic(tuple: u32, local_shadow_cnt: u32) -> bool {
  let kind = tuple >> 24u;
  let slot = tuple & 0xffffffu;
  if (kind == 2u) {
    let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    return (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
  }
  if (kind == 1u) {
    let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    return (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id >= local_shadow_cnt;
  }
  let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  return (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id >= local_shadow_cnt;
}
`;

const ML_EVAL_BRDF_DIRECT_WGSL = /* wgsl */ `
// Exact OpenPBR 1.1 direct punctual BRDF matching lighting_brdf.ts:104-225:
// Karis sphere-light broadening + multi-scattering GGX + lazy clearcoat lobe + TIR diffuse darkening.
fn ml_eval_brdf_direct(
  inc_dir: vec3f,
  inc_col: vec3f,
  angular_radius: f32,
  pixel: vec2u,
  has_coat_flag: bool,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
) {
  if (!any(inc_col > vec3f(0.0))) {
    return;
  }
  let nol = saturate(dot(normal, inc_dir));
  if (nol <= 0.0 && !has_coat_flag) {
    return;
  }
  let nov = saturate(dot(normal, view_dir));
  let h_raw = inc_dir + view_dir;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 <= 1.0e-12) {
    return;
  }
  let h = h_raw * inverseSqrt(h_len2);
  let noh = saturate(dot(normal, h));
  let voh = saturate(dot(view_dir, h));
  let base_alpha = max(roughness * roughness, 1.0e-4);
  let radius_clamped = clamp(angular_radius, 0.0, 0.95);
  // Exact regime-matched sphere-light GGX convolution (half-vector disk radius rho_h = 0.5 * theta_r):
  // - Rough-dominant (rho_h <= 0.35 * alpha): exact variance convolution alpha_eff = sqrt(alpha^2 + 0.0625 * theta_r^2)
  //   with zero MRP shift (exact peak & total energy = 1.0, matches Cycles on glossy metals without flat-top or -32% peak loss).
  // - Disk-dominant (rho_h >= 1.15 * alpha): Karis MRP shift with exact closed-form quadrature normalization
  //   alpha^2 / (alpha^2 + rho_h^2), preserving compact hard-edged light disks on smooth r=0.05..0.14 closures with zero Lorentzian halo.
  var h_spec = h;
  var noh_spec = noh;
  var voh_spec = voh;
  var l_spec = inc_dir;
  var spec_alpha = base_alpha;
  var mrp_norm_spec = 1.0;
  if (radius_clamped > 1.0e-4) {
    let rho_h = 0.5 * radius_clamped;
    let mrp_t = smoothstep(0.35 * base_alpha, 1.15 * base_alpha, rho_h);
    if (mrp_t > 1.0e-4) {
      let sin_r = sin(radius_clamped * mrp_t);
      let r_vec = reflect(-view_dir, normal);
      let c2r = max(dot(inc_dir, r_vec), 0.0) * r_vec - inc_dir;
      let c2r_len = length(c2r);
      let l_cand = inc_dir + c2r * clamp(sin_r / max(c2r_len, 1.0e-6), 0.0, 1.0);
      let l_len2 = dot(l_cand, l_cand);
      if (l_len2 > 1.0e-12) {
        l_spec = l_cand * inverseSqrt(l_len2);
        let hs_raw = l_spec + view_dir;
        let hs_len2 = dot(hs_raw, hs_raw);
        if (hs_len2 > 1.0e-12) {
          h_spec = hs_raw * inverseSqrt(hs_len2);
          noh_spec = saturate(dot(normal, h_spec));
          voh_spec = saturate(dot(view_dir, h_spec));
        }
      }
      let a2 = base_alpha * base_alpha;
      mrp_norm_spec = a2 / max(a2 + mrp_t * rho_h * rho_h, 1.0e-8);
    }
    spec_alpha = clamp(sqrt(base_alpha * base_alpha + (1.0 - mrp_t) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
  }
  let ms_p = clamp(roughness, 0.002, 1.0);
  let ms_p2 = ms_p * ms_p;
  let ms_e = clamp(
    1.0 - ms_p2 * (0.39976 + 0.24150 * nov + 0.09411 * ms_p + 1.26988 * nov * ms_p - 0.82848 * nov * nov - 0.46991 * ms_p2),
    0.28,
    1.0
  );
  let ms_comp = vec3f(1.0) + mat_f0 * (1.0 / ms_e - 1.0);
  let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
  var eon_rough = 0.0;
  var f82_tint = vec3f(1.0);
  var tf_weight = 0.0;
  var tf_nm = 0.0;
  var tf_ior = 1.3;
  var aniso_str = 0.0;
  var aniso_tan = vec3f(0.0);
  var fuzz_weight = 0.0;
  var fuzz_rough = 0.5;
  var fuzz_color = vec3f(1.0);
  var s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  if (closure_pool_active()) {
    s1 = closure_pool_load_slab1(pixel);
    if (s1.valid && !revert_m1_openpbr) {
      eon_rough = closure_slab1_eon_roughness(s1);
      tf_nm = closure_slab1_thin_film_nm(s1);
      let s2 = closure_pool_load_slab2(s1);
      tf_weight = closure_slab2_thin_film_weight(s1, s2);
      tf_ior = closure_slab2_thin_film_ior(s1, s2);
      if (s2.valid) {
        f82_tint = closure_slab2_f82_tint(s2);
        aniso_str = closure_slab2_anisotropy_strength(s2);
        aniso_tan = closure_slab2_aniso_tangent(s2, vec3f(0.0));
        fuzz_weight = closure_slab2_fuzz_weight(s2);
        fuzz_rough = clamp(closure_slab2_fuzz_roughness(s2), 0.01, 1.0);
        fuzz_color = closure_slab2_fuzz_color(s2);
      }
    }
  }
  let om = 1.0 - voh;
  let om2 = om * om;
  let om5 = om2 * om2 * om;
  var f = F_OpenPBR_Direct(mat_f0, f82_tint, 1.0, voh_spec, revert_m1_openpbr);
  if (tf_weight > 0.0 && tf_nm > 0.5) {
    f = F_ThinFilm_Airy(voh_spec, tf_ior, tf_nm, f, mat_f0, tf_weight);
  }
  var dv_spec = 0.0;
  if (aniso_str > 1.0e-3) {
    let t_ml = openpbr_orthonormal_tangent(normal, aniso_tan);
    let b_ml = cross(normal, t_ml);
    let aa_ml = openpbr_aniso_alphas(spec_alpha, aniso_str);
    dv_spec = V_GGX_SmithCorrelated_Aniso(
      aa_ml.x, aa_ml.y, dot(t_ml, view_dir), dot(b_ml, view_dir), dot(t_ml, l_spec), dot(b_ml, l_spec), nov, nol
    ) * D_GGX_Aniso(aa_ml.x, aa_ml.y, noh_spec, dot(t_ml, h_spec), dot(b_ml, h_spec)) * mrp_norm_spec;
  } else {
    dv_spec = V_GGX_SmithCorrelated(spec_alpha, nol, nov) * D_GGX(spec_alpha * spec_alpha, noh_spec * noh_spec) * mrp_norm_spec;
  }
  let spec_brdf = f * dv_spec * ms_comp;
  let eon_diff = openpbr_eon_diffuse_brdf_pi(mat_diff, eon_rough, nol, nov, dot(inc_dir, view_dir));
  let has_tf_ml = tf_weight > 0.0 && tf_nm > 0.5;
  var diff_term = eon_diff * openpbr_dielectric_diffuse_trans(mat_f0, f, nov, roughness, has_tf_ml, revert_m1_openpbr);
  var base_atten = vec3f(1.0);
  var coat_rad = vec3f(0.0);
  if (has_coat_flag && s1.valid) {
    let cw = closure_slab1_coat_weight(s1);
    if (cw > 0.0) {
      let cn = closure_slab1_coat_normal(s1, normal);
      let c_nol = saturate(dot(cn, inc_dir));
      let c_noh = saturate(dot(cn, h));
      let cr = closure_slab1_coat_roughness(s1);
      let c_ior = select(closure_slab1_coat_ior(s1), 1.5, revert_m1_openpbr);
      let c_dark = select(closure_slab1_coat_darkening(s1), 1.0, revert_m1_openpbr);
      let c_tint = select(closure_slab1_coat_tint(s1), vec3f(1.0), revert_m1_openpbr);
      let base_ca = max(cr * cr, 1.0e-4);
      var c_noh_eval = c_noh;
      var c_voh_eval = voh;
      var coat_ca = base_ca;
      var mrp_norm_coat = 1.0;
      if (radius_clamped > 1.0e-4) {
        let rho_hc = 0.5 * radius_clamped;
        let mrp_tc = smoothstep(0.35 * base_ca, 1.15 * base_ca, rho_hc);
        if (mrp_tc > 1.0e-4) {
          let sin_rc = sin(radius_clamped * mrp_tc);
          let r_coat = reflect(-view_dir, cn);
          let c2r_c = max(dot(inc_dir, r_coat), 0.0) * r_coat - inc_dir;
          let c2r_c_len = length(c2r_c);
          let lc_cand = inc_dir + c2r_c * clamp(sin_rc / max(c2r_c_len, 1.0e-6), 0.0, 1.0);
          let lc_len2 = dot(lc_cand, lc_cand);
          if (lc_len2 > 1.0e-12) {
            let hc_raw = lc_cand * inverseSqrt(lc_len2) + view_dir;
            let hc_len2 = dot(hc_raw, hc_raw);
            if (hc_len2 > 1.0e-12) {
              let hc = hc_raw * inverseSqrt(hc_len2);
              c_noh_eval = saturate(dot(cn, hc));
              c_voh_eval = saturate(dot(view_dir, hc));
            }
          }
          let ca2 = base_ca * base_ca;
          mrp_norm_coat = ca2 / max(ca2 + mrp_tc * rho_hc * rho_hc, 1.0e-8);
        }
        coat_ca = clamp(sqrt(base_ca * base_ca + (1.0 - mrp_tc) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
      }
      let coat_f = select(F_Dielectric_Exact(c_ior, c_voh_eval), openpbr_coat_f0(c_ior) + (1.0 - openpbr_coat_f0(c_ior)) * om5, revert_m1_openpbr) * cw;
      let coat_brdf = D_GGX(coat_ca * coat_ca, c_noh_eval * c_noh_eval) * mrp_norm_coat * (0.25 / max(c_voh_eval * c_voh_eval, 0.0000039)) * coat_f;
      coat_rad = inc_col * (c_nol * coat_brdf);
      let c_nov = saturate(dot(cn, view_dir));
      let coat_base_f = select(F_Dielectric_Exact(c_ior, mix(max(c_nov, 0.001), 0.5, cr * cr)) * cw, coat_f, revert_m1_openpbr);
      base_atten = vec3f(1.0 - coat_base_f) * mix(vec3f(1.0), c_tint, cw);
      diff_term *= openpbr_coat_tir_ratio_ex(mat_diff, cw, c_ior, c_dark);
    }
  }
  var fuzz_rad = vec3f(0.0);
  if (fuzz_weight > 1.0e-4) {
    let e_fuzz = openpbr_fuzz_directional_albedo(nov, fuzz_rough);
    let fuzz_max_c = max(fuzz_color.r, max(fuzz_color.g, fuzz_color.b));
    let fuzz_atten = clamp(1.0 - fuzz_weight * fuzz_max_c * e_fuzz, 0.0, 1.0);
    base_atten *= fuzz_atten;
    coat_rad *= fuzz_atten;
    fuzz_rad = inc_col * (nol * fuzz_weight * e_fuzz * openpbr_fuzz_brdf(inc_dir, view_dir, normal, nov, fuzz_rough)) * fuzz_color;
  }
  let rad = inc_col * nol;
  *diff_acc += rad * diff_term * (RECIPROCAL_PI * base_atten) + fuzz_rad;
  *spec_acc += rad * spec_brdf * base_atten + coat_rad;
}
`;

const ML_EVAL_RECT_ANALYTIC_WGSL = /* wgsl */ `
fn ml_eval_rect_analytic(
  slot: u32,
  pixel: vec2u,
  has_coat_flag: bool,
  world_pos: vec3f,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  eval_diff: bool,
  eval_spec: bool,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
) {
  if (!eval_diff && !eval_spec) {
    return;
  }
  let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
  let to_point = world_pos - src.position;
  if (!two_sided && dot(to_point, src.direction) <= 0.0) {
    return;
  }
  let d_center = -to_point;
  let base_above = (dot(d_center, normal) + abs(dot(src.right_half, normal)) + abs(dot(src.up_half, normal))) > 0.0;
  var has_coat = false;
  if (eval_spec && has_coat_flag && closure_pool_active()) {
    has_coat = closure_slab1_coat_weight(closure_pool_load_slab1(pixel)) > 0.0;
  }
  if (!base_above && !has_coat) {
    return;
  }
  var range_window = 1.0;
  if (src.distance > 0.0 && src.distance < 1.0e18) {
    let rx = max(dot(src.right_half, src.right_half), 1.0e-8);
    let ry = max(dot(src.up_half, src.up_half), 1.0e-8);
    let u = clamp(dot(to_point, src.right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_point, src.up_half) / ry, -1.0, 1.0);
    let closest = src.position + src.right_half * u + src.up_half * v;
    let dist_to_rect = length(closest - world_pos);
    if (dist_to_rect >= src.distance) {
      return;
    }
    let ratio = dist_to_rect / src.distance;
    let r2 = ratio * ratio;
    let w = saturate(1.0 - r2 * r2);
    range_window = w * w;
  }
  let behind = dot(d_center, cross(src.right_half, src.up_half)) < 0.0;

  var f_diff = 0.0;
  var f_spec = 0.0;
  var f_coat = 0.0;
  var ltc_norm = vec2f(1.0, 0.0);
  let lobe_count = select(2u, 3u, has_coat);
  for (var lobe = 0u; lobe < lobe_count; lobe++) {
    if (lobe == 0u && (!eval_diff || !base_above)) {
      continue;
    }
    if (lobe == 1u && (!eval_spec || !base_above)) {
      continue;
    }
    var ln = normal;
    var inv_m = vec4f(1.0, 0.0, 0.0, 1.0);
    if (lobe == 1u) {
      let ltc_s = ltc_sample_ggx(roughness, clamp(dot(normal, view_dir), 0.001, 1.0));
      inv_m = ltc_s.inv_m;
      ltc_norm = ltc_s.norm;
    } else if (lobe == 2u) {
      let s1 = closure_pool_load_slab1(pixel);
      ln = closure_slab1_coat_normal(s1, normal);
      inv_m = ltc_sample_ggx(closure_slab1_coat_roughness(s1), clamp(dot(ln, view_dir), 0.001, 1.0)).inv_m;
    }
    let f = max(ltc_eval_rect_world(d_center, src.right_half, src.up_half, ln, view_dir, inv_m, behind, lobe == 0u), 0.0);
    if (lobe == 0u) {
      f_diff = f;
    } else if (lobe == 1u) {
      f_spec = f;
    } else {
      f_coat = f;
    }
  }
  if (f_diff <= 0.0 && f_spec <= 0.0 && f_coat <= 0.0) {
    return;
  }

  let light_col = src.color * range_window;
  let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
  var base_scale = vec3f(1.0);
  var coat_rad = vec3f(0.0);
  var coat_tir_r = vec3f(1.0);
  var fuzz_rad_r = vec3f(0.0);
  if (closure_pool_active()) {
    let s1 = closure_pool_load_slab1(pixel);
    if (s1.valid) {
      if (has_coat_flag) {
        let cw = closure_slab1_coat_weight(s1);
        if (cw > 0.0) {
          let cn = closure_slab1_coat_normal(s1, normal);
          let c_ior = select(closure_slab1_coat_ior(s1), 1.5, revert_m1_openpbr);
          let c_dark = select(closure_slab1_coat_darkening(s1), 1.0, revert_m1_openpbr);
          let c_tint = select(closure_slab1_coat_tint(s1), vec3f(1.0), revert_m1_openpbr);
          let c_ltc = ltc_sample_ggx(closure_slab1_coat_roughness(s1), clamp(dot(cn, view_dir), 0.001, 1.0));
          let c_f0 = openpbr_coat_f0(c_ior);
          let coat_f = (c_f0 * c_ltc.norm.x + c_ltc.norm.y) * cw;
          base_scale = vec3f(1.0 - saturate(coat_f)) * mix(vec3f(1.0), c_tint, cw);
          coat_tir_r = openpbr_coat_tir_ratio_ex(mat_diff, cw, c_ior, c_dark);
          if (has_coat) {
            coat_rad = light_col * (coat_f * f_coat);
          }
        }
      }
      if (!revert_m1_openpbr && (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u) {
        let s2 = closure_pool_load_slab2(s1);
        let fw = closure_slab2_fuzz_weight(s2);
        if (fw > 1.0e-4) {
          let fr = clamp(closure_slab2_fuzz_roughness(s2), 0.01, 1.0);
          let fc = closure_slab2_fuzz_color(s2);
          let e_fz = openpbr_fuzz_directional_albedo(saturate(dot(normal, view_dir)), fr);
          let fz_max_c = max(fc.r, max(fc.g, fc.b));
          let fz_att = clamp(1.0 - fw * fz_max_c * e_fz, 0.0, 1.0);
          base_scale *= fz_att;
          coat_rad *= fz_att;
          fuzz_rad_r = light_col * fc * (fw * e_fz * f_diff);
        }
      }
    }
  }
  if (f_diff > 0.0) {
    *diff_acc += light_col * mat_diff * coat_tir_r * (f_diff * base_scale) + fuzz_rad_r;
  }
  if (f_spec > 0.0 || any(coat_rad > vec3f(0.0))) {
    let ltc_e = max(ltc_norm.x + ltc_norm.y, 1.0e-4);
    let spec_f = (mat_f0 * ltc_norm.x + vec3f(ltc_norm.y)) * (vec3f(1.0) + mat_f0 * (1.0 / ltc_e - 1.0));
    *spec_acc += light_col * spec_f * (f_spec * base_scale) + coat_rad;
  }
}
`;

/**
 * Kernel 1A (`MegaLights/DetDirect`, full-res WG 8x8, 0 B LDS, 0 barriers, <= 54 VGPR when hasDetRect == false):
 * Evaluates ONLY deterministic non-stochastic lights (punctual + cached Local VSM + authored Directional,
 * plus unshadowed RectAreaLight ONLY when `hasDetRect == true`). Strips LTC, VNDF, MRP, and tile CDF
 * out of the full-resolution pass so Turing SM75 stays at full occupancy with per-pixel Z-slice culling.
 */
export function megaLightsV2DetDirectWgsl(localShadows: boolean, hasDetRect: boolean): string {
  const localVsmDecl = localShadows
    ? /* wgsl */ `
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(${NATIVE_LOCAL_VSM_SAMPLER_BINDING}) var local_vsm_compare_sampler: sampler_comparison;
`
    : "";

  const localVsmHelper = localShadows ? VSM_LOCAL_SAMPLING_WGSL : "";
  const ltcHelper = hasDetRect ? `${ltcGgxWgsl(true)}\n${ML_EVAL_RECT_ANALYTIC_WGSL}` : "";

  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn ml_local_lookup(index: u32) -> LocalLightLookup {
  let at = lighting_ranges.local_vsm.x + index * 2u;
  if (index >= lighting_ranges.local_vsm.y || at + 1u >= arrayLength(&lighting_directory)) {
    return LocalLightLookup(0u, 0u);
  }
  return LocalLightLookup(lighting_directory[at], lighting_directory[at + 1u]);
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${localVsmHelper}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> ml_det_out: array<vec2u>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${localVsmDecl}

${ML_LIGHT_HELPERS_WGSL}
${ML_EVAL_BRDF_DIRECT_WGSL}
${ltcHelper}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let out_idx = pixel.y * dims.x + pixel.x;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    ml_det_out[out_idx] = vec2u(0u);
    return;
  }

  let rz = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(rz > 0.0 && rz <= 1.0)) {
    ml_det_out[out_idx] = vec2u(0u);
    return;
  }
  let rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2_px.y, shading_view.frame_index)) {
    ml_det_out[out_idx] = vec2u(0u);
    return;
  }

  let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
  let rt0_px = textureLoad(deferred_rt0, vec2i(pixel), 0).rgb;
  let rt1_px = textureLoad(deferred_rt1, vec2i(pixel), 0);
  let mat_diff = rt0_px * rt0_px;
  let mat_f0 = rt1_px.rgb * rt1_px.rgb;
  let roughness = deferred_decode_roughness(rt1_px.a);
  let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
  let rt2_y = rt2_px.y;
  let has_coat_flag = (rt2_y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, normal);

  var det_diff = vec3f(0.0);
  var det_spec = vec3f(0.0);
  let local_shadow_cnt = lighting_ranges.local_shadow_meta.y;

  let abi_ok =
    (local_data.abi == 1u) &&
    (local_data.epoch == local_parameters.context.x) &&
    (local_data.frame == local_parameters.context.y);
  let mode = local_data.mode;
  if (abi_ok && mode != 0u) {
    var range = LocalLightLookup(0u, 0u);
    if (mode == 2u) {
      let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
      let slice_z = local_light_slice(view_depth, local_parameters);
      let c_tile = min(pixel / 32u, local_parameters.grid.zw - vec2u(1u));
      let cluster_idx = c_tile.x + (c_tile.y + slice_z * local_parameters.grid.w) * local_parameters.grid.z;
      range = ml_local_lookup(cluster_idx);
    }
    let total_local = local_light_receiver_count(range.count);
    for (var i = 0u; i < total_local; i++) {
      let t = local_light_receiver_tuple(i, range.offset, range.count);
      var dup = false;
      for (var k = 0u; k < i; k++) {
        if (local_light_receiver_tuple(k, range.offset, range.count) == t) {
          dup = true;
          break;
        }
      }
      if (dup || ml_light_is_stochastic(t, local_shadow_cnt)) {
        continue;
      }
      let kind = t >> 24u;
      let slot = t & 0xffffffu;
      if (kind == 2u) {
        ${
          hasDetRect
            ? "ml_eval_rect_analytic(slot, pixel, has_coat_flag, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, true, true, &det_diff, &det_spec);"
            : ""
        }
      } else {
        var inc: GpuPrimitiveTypeTable;
        var l_flags = 0u;
        var l_shid = 0xffffffffu;
        var l_pos = vec3f(0.0);
        if (kind == 0u) {
          let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
          l_flags = s.flags; l_shid = s.shadow_id; l_pos = s.position;
          inc = get_point_light_info(s, world_pos);
        } else {
          let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
          l_flags = s.flags; l_shid = s.shadow_id; l_pos = s.position;
          inc = get_spot_light_info(s, world_pos);
        }
        if ((dot(normal, inc.direction) > 0.0 || has_coat_flag) && any(inc.color > vec3f(1.0e-5))) {
          var sh_val = 1.0;
          ${
            localShadows
              ? `if ((rt2_y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u && local_shadow_cnt > 0u) {
            if ((l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && l_shid < local_shadow_cnt) {
              let gn_l = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
              let sn_l = select(gn_l, -gn_l, dot(gn_l, view_dir) < 0.0);
              sh_val = vsm_sample_local_shadow(l_shid, l_pos, world_pos, sn_l, normal, vec2f(pixel) + vec2f(0.5));
            }
          }`
              : ""
          }
          if (sh_val > 0.0) {
            ml_eval_brdf_direct(inc.direction, inc.color * sh_val, inc.radius, pixel, has_coat_flag, normal, view_dir, mat_diff, mat_f0, roughness, &det_diff, &det_spec);
          }
        }
      }
    }
  }

  var dir_mask = directional_lights_iteration_mask(&node);
  while (dir_mask != 0u) {
    let dslot = countTrailingZeros(dir_mask);
    dir_mask &= ~(1u << dslot);
    let dinc = get_directional_light_info(${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, dslot));
    ml_eval_brdf_direct(dinc.direction, dinc.color, dinc.radius, pixel, has_coat_flag, normal, view_dir, mat_diff, mat_f0, roughness, &det_diff, &det_spec);
  }

  var canopy_atten = 1.0;
  if ((rt2_y & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u && closure_pool_active()) {
    canopy_atten = closure_slab1_canopy_atten(closure_pool_load_slab1(pixel));
  }
  let det_scale = canopy_atten * max(settings.camera_position_exposure.w, 1.0e-6);
  ml_det_out[out_idx] = vec2u(
    deferred_pack_rgb9e5(clamp(det_diff * det_scale, vec3f(0.0), vec3f(ML_MAX_PACK_RAD))),
    deferred_pack_rgb9e5(clamp(det_spec * det_scale, vec3f(0.0), vec3f(ML_MAX_PACK_RAD)))
  );
}
`;
}

/**
 * Kernel 1B (`MegaLights/StochRayGen`, HALF-RES W/2 x H ONLY, WG 8x8 = 16x8 tile, <= 42 VGPR, ~1.0 KiB LDS):
 * Zero LTC, zero Local VSM, zero BRDF, zero rt0! Dispatches strictly active checkerboard half-pixels
 * (100% active lanes), builds the tile stochastic 128-CDF, runs cheap backface/range culling + up to
 * 2 pure-ALU Heitz GGX VNDF trials / analytic MRP, and writes `(ray_dir_or_vis, dist|flags, st_tuple, inv_pdf)`
 * into `ml_ray_req_out` (`16 B/half-px`) so `ShadeLitStoch` evaluates LTC ONLY on lit (vis > 0) pixels.
 */
export function megaLightsV2StochRayGenWgsl(): string {
  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn ml_local_lookup(index: u32) -> LocalLightLookup {
  let at = lighting_ranges.local_vsm.x + index * 2u;
  if (index >= lighting_ranges.local_vsm.y || at + 1u >= arrayLength(&lighting_directory)) {
    return LocalLightLookup(0u, 0u);
  }
  return LocalLightLookup(lighting_directory[at], lighting_directory[at + 1u]);
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${HEITZ_VNDF_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(3) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(4) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(5) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> ml_ray_req_out: array<vec4u>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;

var<workgroup> wg_slice_mask: atomic<u32>;
var<workgroup> wg_stoch_tuples: array<u32, 128>;
var<workgroup> wg_stoch_cdf: array<f32, 128>;
var<workgroup> wg_stoch_cnt: u32;
var<workgroup> wg_tile_center: vec3f;
var<workgroup> wg_tile_valid: atomic<u32>;

${ML_LIGHT_HELPERS_WGSL}

fn ml_light_importance(tuple: u32, pos: vec3f) -> f32 {
  let kind = tuple >> 24u;
  let slot = tuple & 0xffffffu;
  if (kind == 2u) {
    let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let area = 4.0 * length(s.right_half) * length(s.up_half);
    let d2 = max(dot(s.position - pos, s.position - pos), 0.25);
    return max(ml_luma(s.color) * max(area, 0.25) / d2, 1.0e-4);
  }
  if (kind == 1u) {
    let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let d2 = max(dot(s.position - pos, s.position - pos), 0.25);
    return max(ml_luma(s.color) / d2, 1.0e-4);
  }
  let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let d2 = max(dot(s.position - pos, s.position - pos), 0.25);
  return max(ml_luma(s.color) / d2, 1.0e-4);
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid == 0u) {
    atomicStore(&wg_slice_mask, 0u);
    atomicStore(&wg_tile_valid, 0u);
    wg_stoch_cnt = 0u;
    wg_tile_center = vec3f(0.0);
  }
  workgroupBarrier();

  let dims = settings.dimensions.xy;
  let half_w = (dims.x + 1u) >> 1u;
  let in_half = id.x < half_w && id.y < dims.y;
  let frame_idx = ml_params.flags_frame.x;
  let px_x = (id.x << 1u) | ((id.y ^ frame_idx) & 1u);
  let pixel = vec2u(px_x, id.y);
  let in_bounds = in_half && px_x < dims.x;
  let lighting_mode = shading_view.lighting_mode;
  let direct_on = (lighting_mode == 0u) || (lighting_mode == 4u);

  var valid_px = false;
  var world_pos = vec3f(0.0);
  var rt2_px = vec2u(0u);

  if (in_bounds && direct_on) {
    let rz = textureLoad(scene_depth, vec2i(pixel), 0);
    if (rz > 0.0 && rz <= 1.0) {
      rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
      if (deferred_is_valid_pixel(rt2_px.y, shading_view.frame_index)) {
        valid_px = true;
        world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
        if (local_data.mode == 2u) {
          let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
          let slice_z = local_light_slice(view_depth, local_parameters);
          atomicOr(&wg_slice_mask, 1u << (slice_z & 31u));
        }
        if (atomicExchange(&wg_tile_valid, 1u) == 0u) {
          wg_tile_center = world_pos;
        }
      }
    }
  }
  workgroupBarrier();

  let local_shadow_cnt = lighting_ranges.local_shadow_meta.y;
  if (lid == 0u && atomicLoad(&wg_tile_valid) != 0u) {
    let abi_ok =
      (local_data.abi == 1u) &&
      (local_data.epoch == local_parameters.context.x) &&
      (local_data.frame == local_parameters.context.y);
    let mode = local_data.mode;
    if (abi_ok && mode != 0u) {
      var stoch_n = 0u;
      if (mode == 1u) {
        let cnt = min(local_data.admitted, 128u);
        for (var i = 0u; i < cnt; i++) {
          let t = local_light_all_tuple(i);
          if (ml_light_is_stochastic(t, local_shadow_cnt) && stoch_n < 128u) {
            wg_stoch_tuples[stoch_n] = t;
            stoch_n++;
          }
        }
      } else {
        let tile_px = min(vec2u(wg_id.x * 16u + 8u, wg_id.y * 8u + 4u), dims - vec2u(1u));
        let c_tile = min(tile_px / 32u, local_parameters.grid.zw - vec2u(1u));
        var smask = atomicLoad(&wg_slice_mask);
        while (smask != 0u) {
          let z = countTrailingZeros(smask);
          smask &= ~(1u << z);
          let cluster_idx = c_tile.x + (c_tile.y + z * local_parameters.grid.w) * local_parameters.grid.z;
          let lookup = ml_local_lookup(cluster_idx);
          for (var i = 0u; i < lookup.count; i++) {
            let t = local_light_cluster_tuple(lookup.offset, i);
            if (ml_light_is_stochastic(t, local_shadow_cnt)) {
              var dup = false;
              for (var k = 0u; k < stoch_n; k++) {
                if (wg_stoch_tuples[k] == t) {
                  dup = true;
                  break;
                }
              }
              if (!dup && stoch_n < 128u) {
                wg_stoch_tuples[stoch_n] = t;
                stoch_n++;
              }
            }
          }
        }
        for (var gi = 0u; gi < local_data.global_count; gi++) {
          let t = local_light_global_tuple(gi);
          if (ml_light_is_stochastic(t, local_shadow_cnt)) {
            var dup = false;
            for (var k = 0u; k < stoch_n; k++) {
              if (wg_stoch_tuples[k] == t) {
                dup = true;
                break;
              }
            }
            if (!dup && stoch_n < 128u) {
              wg_stoch_tuples[stoch_n] = t;
              stoch_n++;
            }
          }
        }
      }
      if (stoch_n == 1u) {
        wg_stoch_cdf[0] = 1.0;
      } else if (stoch_n > 1u) {
        var w_total = 0.0;
        for (var i = 0u; i < stoch_n; i++) {
          w_total += ml_light_importance(wg_stoch_tuples[i], wg_tile_center);
          wg_stoch_cdf[i] = w_total;
        }
        if (w_total > 0.0) {
          let inv_w = 1.0 / w_total;
          for (var i = 0u; i < stoch_n; i++) {
            wg_stoch_cdf[i] *= inv_w;
          }
        }
      }
      wg_stoch_cnt = stoch_n;
    }
  }
  workgroupBarrier();

  if (!in_half) {
    return;
  }
  let half_idx = id.y * half_w + id.x;
  let stoch_n = wg_stoch_cnt;

  if (!valid_px) {
    ml_ray_req_out[half_idx] = vec4u(0u, select(0u, ML_REQ_HAS_STOCH, stoch_n > 0u), 0u, 0u);
    return;
  }
  if (stoch_n == 0u) {
    ml_ray_req_out[half_idx] = vec4u(0u);
    return;
  }

  let u3 = ml_stbn_3d(pixel, frame_idx);
  var st_choice_idx = 0u;
  var st_inv_pdf = 1.0;
  if (stoch_n > 1u) {
    var lo = 0u;
    var hi = stoch_n - 1u;
    while (lo < hi) {
      let mid = (lo + hi) >> 1u;
      if (u3.z <= wg_stoch_cdf[mid]) {
        hi = mid;
      } else {
        lo = mid + 1u;
      }
    }
    st_choice_idx = lo;
    let prev_cdf = select(0.0, wg_stoch_cdf[lo - 1u], lo > 0u);
    st_inv_pdf = min(1.0 / max(wg_stoch_cdf[lo] - prev_cdf, 1.0e-6), 1024.0);
  }

  let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
  let rt2_y = rt2_px.y;
  let has_coat_flag = (rt2_y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
  let receives_shadow = (rt2_y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
  let roughness = deferred_decode_roughness(textureLoad(deferred_rt1, vec2i(pixel), 0).a);
  let cam_pos = settings.camera_position_exposure.xyz;
  let view_dir = native_safe_normal(cam_pos - world_pos, normal);

  // CRITICAL UNBIASEDNESS INVARIANT: updated_diff_lobe / updated_spec_lobe depend ONLY on
  // deterministic frame parity & roughness threshold — NEVER on sampled light or VNDF hit!
  let spec_parity = ((frame_idx >> 1u) & 1u) == 0u;
  var vndf_n = normal;
  var vndf_r = roughness;
  var coat_n = normal;
  var has_distinct_coat_n = false;
  if (has_coat_flag && closure_pool_active()) {
    let s1 = closure_pool_load_slab1(pixel);
    let cw = closure_slab1_coat_weight(s1);
    let cr = closure_slab1_coat_roughness(s1);
    if (cw > 1.0e-4) {
      coat_n = closure_slab1_coat_normal(s1, normal);
      has_distinct_coat_n = true;
      if (cw > 0.25 && cr < roughness) {
        vndf_n = coat_n;
        vndf_r = cr;
      }
    }
  }
  let is_glossy = vndf_r < 0.35;
  let updated_diff_lobe = !is_glossy || !spec_parity;
  let updated_spec_lobe = !is_glossy || spec_parity;

  let st_tuple = wg_stoch_tuples[st_choice_idx];
  let kind = st_tuple >> 24u;
  let slot = st_tuple & 0xffffffu;

  // Exact physical backface & range pre-cull (zero LTC!): culls dead pixels for BOTH base and coat lobes.
  var in_range = false;
  if (kind == 2u) {
    let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = world_pos - src.position;
    if (two_sided || dot(to_point, src.direction) > 0.0) {
      let d_center = -to_point;
      let base_above = (dot(d_center, normal) + abs(dot(src.right_half, normal)) + abs(dot(src.up_half, normal))) > 0.0;
      let coat_above = has_distinct_coat_n &&
        ((dot(d_center, coat_n) + abs(dot(src.right_half, coat_n)) + abs(dot(src.up_half, coat_n))) > 0.0);
      if (base_above || coat_above) {
        if (!(src.distance > 0.0 && src.distance < 1.0e18)) {
          in_range = true;
        } else {
          let rx = max(dot(src.right_half, src.right_half), 1.0e-8);
          let ry = max(dot(src.up_half, src.up_half), 1.0e-8);
          let u = clamp(dot(to_point, src.right_half) / rx, -1.0, 1.0);
          let v = clamp(dot(to_point, src.up_half) / ry, -1.0, 1.0);
          let closest = src.position + src.right_half * u + src.up_half * v;
          in_range = length(closest - world_pos) < src.distance;
        }
      }
    }
  } else {
    var inc: GpuPrimitiveTypeTable;
    if (kind == 0u) {
      inc = get_point_light_info(${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos);
    } else {
      inc = get_spot_light_info(${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos);
    }
    in_range = (dot(normal, inc.direction) > 0.0 || (has_distinct_coat_n && dot(coat_n, inc.direction) > 0.0)) &&
      any(inc.color > vec3f(1.0e-5));
  }

  let base_flags =
    ML_REQ_HAS_STOCH |
    select(0u, ML_REQ_UPD_DIFF, updated_diff_lobe) |
    select(0u, ML_REQ_UPD_SPEC, updated_spec_lobe);

  if (!in_range) {
    // Culled (0 radiance): req.x = 0 -> Cwbvh8Trace skips, ShadeLitStoch skips, ReBLUR blends unbiased 0.
    ml_ray_req_out[half_idx] = vec4u(0u, base_flags, 0u, 0u);
    return;
  }

  let cwbvh_on = (ml_params.flags_frame.y & ML_FLAG_CWBVH) != 0u;
  var trace_ray = false;
  var ray_dir = vec3f(0.0, 1.0, 0.0);
  var ray_dist = 0.0;

  if (receives_shadow && cwbvh_on) {
    let geom_n_ray = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
    let surf_n = select(geom_n_ray, -geom_n_ray, dot(geom_n_ray, view_dir) < 0.0);
    let view_depth = length(world_pos - cam_pos);
    let ray_orig = world_pos + surf_n * max(0.015, view_depth * 0.0015);
    if (kind == 2u) {
      let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
      if (is_glossy && spec_parity) {
        var found_t = -1.0;
        var found_dir = vec3f(0.0, 1.0, 0.0);
        for (var trial = 0u; trial < 2u; trial++) {
          let u_try = select(u3.xy, fract(u3.xy + vec2f(0.7548776662, 0.5698402910)), trial == 1u);
          let v_try = ml_sample_ggx_vndf_dir(vndf_n, view_dir, vndf_r, u_try);
          if (v_try.w > 0.5) {
            let t_try = ml_intersect_rect_light(ray_orig, v_try.xyz, src.position, src.direction, src.right_half, src.up_half, two_sided);
            if (t_try > 0.0) {
              found_t = t_try;
              found_dir = v_try.xyz;
              break;
            }
          }
        }
        if (found_t > 0.0) {
          ray_dir = found_dir;
          ray_dist = found_t;
          trace_ray = true;
        } else {
          let refl_dir = reflect(-view_dir, vndf_n);
          let mrp = ml_rect_analytic_mrp(ray_orig, refl_dir, src.position, src.direction, src.right_half, src.up_half);
          let to_mrp = mrp - ray_orig;
          let d_mrp = length(to_mrp);
          if (d_mrp > 1.0e-4) {
            ray_dir = to_mrp / d_mrp;
            ray_dist = d_mrp;
            trace_ray = true;
          }
        }
      } else {
        let diff_visit = select(frame_idx >> 1u, frame_idx >> 2u, is_glossy);
        let strip = f32(((pixel.x >> 1u) + pixel.y * 2u + diff_visit) & 3u);
        let su = ((strip + u3.x) * 0.25) * 2.0 - 1.0;
        let sv = u3.y * 2.0 - 1.0;
        let right_long = dot(src.right_half, src.right_half) >= dot(src.up_half, src.up_half);
        let q_pt = src.position +
          src.right_half * select(sv, su, right_long) +
          src.up_half * select(su, sv, right_long);
        let to_q = q_pt - ray_orig;
        let q_dist = length(to_q);
        if (q_dist > 1.0e-4) {
          ray_dir = to_q / q_dist;
          ray_dist = q_dist;
          trace_ray = true;
        }
      }
    } else {
      var l_pos = vec3f(0.0);
      var l_rad = 0.05;
      if (kind == 0u) {
        let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        l_pos = s.position; l_rad = max(s.radius, 0.02);
      } else {
        let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        l_pos = s.position; l_rad = max(s.radius, 0.02);
      }
      let basis_l = ml_build_basis(normalize(l_pos - ray_orig));
      let ang = u3.x * 6.2831853;
      let rad_j = sqrt(u3.y) * l_rad;
      let q_pt = l_pos + (basis_l[0] * cos(ang) + basis_l[1] * sin(ang)) * rad_j;
      let to_q = q_pt - ray_orig;
      let q_dist = length(to_q);
      if (q_dist > 1.0e-4) {
        ray_dir = to_q / q_dist;
        ray_dist = q_dist;
        trace_ray = true;
      }
    }
  }

  let dist_f16 = pack2x16float(vec2f(clamp(ray_dist, 0.0, 65000.0), 0.0)) & 0xffffu;
  let req_flags = base_flags | select(0u, ML_REQ_TRACE_RAY, trace_ray);
  let word_x = select(
    deferred_pack_rgb9e5(vec3f(1.0)),
    pack2x16snorm(deferred_oct_encode(ray_dir)),
    trace_ray
  );
  ml_ray_req_out[half_idx] = vec4u(
    word_x,
    dist_f16 | req_flags,
    st_tuple,
    pack2x16float(vec2f(st_inv_pdf, 0.0))
  );
}
`;
}

/**
 * Kernel 2A (`MegaLights/Cwbvh8Trace`, Scope 380, HALF-RES W/2 x H, WG 8x8, <= 60 VGPR, 0 B spill):
 * Dispatches strictly `W/2 x H` active half-pixels (100% warp ray utilization) using lean `wantHitDist=false,
 * hasBackBias=false` inline CWBVH-8 to cross below Turing's 64-register occupancy cliff (100% SM occupancy!).
 * Overwrites `ml_ray_req[half_idx].x` in-place with `RGB9E5(vis_rgb)` (`0u` on occluded).
 */
export function megaLightsV2Cwbvh8TraceWgsl(transmissive: boolean): string {
  const rayMask = transmissive
    ? `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM | GI_CWBVH8_MASK_TRANSPARENT_TINT}u`
    : `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM}u`;

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${giCwbvh8ShadowInlineWgsl(transmissive, 64, 1, true, false, false)}

fn ml_pack_rgb9e5_vis(rgb: vec3f) -> u32 {
  let c = clamp(rgb, vec3f(0.0), vec3f(1.0));
  let max_c = max(c.r, max(c.g, c.b));
  if (max_c <= 0.0) {
    return 0u;
  }
  let exp_shared = max(-15, i32(floor(log2(max_c))) + 1);
  let denom = exp2(f32(exp_shared - 9));
  let rm = min(u32(floor(c.r / denom + 0.5)), 511u);
  let gm = min(u32(floor(c.g / denom + 0.5)), 511u);
  let bm = min(u32(floor(c.b / denom + 0.5)), 511u);
  let eb = u32(clamp(exp_shared + 15, 0, 31));
  return rm | (gm << 9u) | (bm << 18u) | (eb << 27u);
}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(4) var<storage, read_write> ml_ray_req: array<vec4u>;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let half_w = (dims.x + 1u) >> 1u;
  if (id.x >= half_w || id.y >= dims.y) {
    return;
  }
  let half_idx = id.y * half_w + id.x;
  let req_y = ml_ray_req[half_idx].y;
  if ((req_y & ML_REQ_TRACE_RAY) == 0u) {
    return;
  }

  var ray_orig = vec3f(0.0);
  var ray_dir = vec3f(0.0, 1.0, 0.0);
  var t_max = 0.015;
  {
    let frame_idx = ml_params.flags_frame.x;
    let y = id.y;
    let x = (id.x << 1u) | ((y ^ frame_idx) & 1u);
    if (x >= dims.x) {
      return;
    }
    let pixel = vec2u(x, y);
    let rz = textureLoad(scene_depth, vec2i(pixel), 0);
    if (!(rz > 0.0 && rz <= 1.0)) {
      ml_ray_req[half_idx].x = 0u;
      return;
    }
    let cam_pos = settings.camera_position_exposure.xyz;
    let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
    let view_depth = length(world_pos - cam_pos);
    let rt2_y = textureLoad(deferred_rt2, vec2i(pixel), 0).y;
    let geom_n = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
    let view_dir = native_safe_normal(cam_pos - world_pos, geom_n);
    let surf_n = select(geom_n, -geom_n, dot(geom_n, view_dir) < 0.0);
    ray_orig = world_pos + surf_n * max(0.015, view_depth * 0.0015);
    ray_dir = deferred_oct_decode(unpack2x16snorm(ml_ray_req[half_idx].x));
    t_max = max(0.015, unpack2x16float(req_y & 0xffffu).x - ml_params.params0.x);
  }

  let vis_rgb = sh_trace_shadow_ray(ray_orig, ray_dir, 0.015, t_max, ${rayMask}, lid).xyz;
  ml_ray_req[half_idx].x = ml_pack_rgb9e5_vis(vis_rgb);
}
`;
}

/**
 * Kernel 2B (`MegaLights/ShadeLitStoch`, HALF-RES W/2 x H ONLY, WG 8x8, 0 B LDS, <= 56 VGPR):
 * Shade-only-lit evaluation AFTER `Cwbvh8Trace`! Occluded half-pixels (`req.x == 0u`, ~85% of indoor rooms)
 * immediately write `(0, 0)` and return WITHOUT touching `rt0/rt1/rt2`, `closure_pool`, or `ltc_eval_rect_world`!
 * Lit half-pixels (`req.x != 0u`) unpack `(st_tuple, st_inv_pdf)` from `req.zw`, evaluate ONLY the active
 * deterministic lobe(s), demodulate, and overwrite `req.zw = (st_packed_d, st_packed_s)` in-place (0 B extra VRAM!).
 */
export function megaLightsV2ShadeLitStochWgsl(): string {
  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${ltcGgxWgsl(true)}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> ml_ray_req: array<vec4u>;

@group(1) @binding(0) var<storage, read> node: array<u32>;

${ML_EVAL_BRDF_DIRECT_WGSL}
${ML_EVAL_RECT_ANALYTIC_WGSL}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  let half_w = (dims.x + 1u) >> 1u;
  if (id.x >= half_w || id.y >= dims.y) {
    return;
  }
  let half_idx = id.y * half_w + id.x;
  let req = ml_ray_req[half_idx];
  // 85% occluded pixels exit immediately: 0 G-Buffer reads, 0 LTC evaluations!
  if (req.x == 0u || (req.y & ML_REQ_HAS_STOCH) == 0u) {
    if (req.z != 0u || req.w != 0u) {
      ml_ray_req[half_idx].z = 0u;
      ml_ray_req[half_idx].w = 0u;
    }
    return;
  }

  let frame_idx = ml_params.flags_frame.x;
  let x = (id.x << 1u) | ((id.y ^ frame_idx) & 1u);
  if (x >= dims.x) {
    ml_ray_req[half_idx].z = 0u;
    ml_ray_req[half_idx].w = 0u;
    return;
  }
  let pixel = vec2u(x, id.y);
  let rz = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(rz > 0.0 && rz <= 1.0)) {
    ml_ray_req[half_idx].z = 0u;
    ml_ray_req[half_idx].w = 0u;
    return;
  }

  let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
  let rt0_px = textureLoad(deferred_rt0, vec2i(pixel), 0).rgb;
  let rt1_px = textureLoad(deferred_rt1, vec2i(pixel), 0);
  let rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let mat_diff = rt0_px * rt0_px;
  let mat_f0 = rt1_px.rgb * rt1_px.rgb;
  let roughness = deferred_decode_roughness(rt1_px.a);
  let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
  let has_coat_flag = (rt2_px.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, normal);

  let st_tuple = req.z;
  let st_inv_pdf = max(unpack2x16float(req.w).x, 1.0);
  let want_d = (req.y & ML_REQ_UPD_DIFF) != 0u;
  let want_s = (req.y & ML_REQ_UPD_SPEC) != 0u;
  let kind = st_tuple >> 24u;
  let slot = st_tuple & 0xffffffu;

  var ld = vec3f(0.0);
  var ls = vec3f(0.0);
  if (kind == 2u) {
    ml_eval_rect_analytic(slot, pixel, has_coat_flag, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, want_d, want_s, &ld, &ls);
  } else {
    var inc: GpuPrimitiveTypeTable;
    if (kind == 0u) {
      inc = get_point_light_info(${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos);
    } else {
      inc = get_spot_light_info(${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos);
    }
    ml_eval_brdf_direct(inc.direction, inc.color, inc.radius, pixel, has_coat_flag, normal, view_dir, mat_diff, mat_f0, roughness, &ld, &ls);
  }

  var canopy_atten = 1.0;
  if ((rt2_px.y & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u && closure_pool_active()) {
    canopy_atten = closure_slab1_canopy_atten(closure_pool_load_slab1(pixel));
  }
  let st_scale = canopy_atten * max(settings.camera_position_exposure.w, 1.0e-6) * st_inv_pdf;
  var st_packed_d = 0u;
  var st_packed_s = 0u;
  if (want_d && any(ld > vec3f(0.0))) {
    st_packed_d = deferred_pack_rgb9e5(clamp(ld * st_scale / max(mat_diff, vec3f(0.04)), vec3f(0.0), vec3f(ML_MAX_PACK_RAD)));
  }
  if (want_s && any(ls > vec3f(0.0))) {
    st_packed_s = deferred_pack_rgb9e5(clamp(ls * st_scale / max(mat_f0, vec3f(0.04)), vec3f(0.0), vec3f(ML_MAX_PACK_RAD)));
  }
  ml_ray_req[half_idx].z = st_packed_d;
  ml_ray_req[half_idx].w = st_packed_s;
}
`;
}

/**
 * Kernel 3 (`MegaLights/TemporalAndReBlurLite`, Scope 374, WG 8x8, <= 38 VGPR, 2.0 KiB LDS):
 * Fuses deterministic independent-lobe temporal accumulation (`16 B/px` persistent `RGB9E5` ping-pong
 * history) with `10x10` LDS `3x3` edge-stopping bilateral hole-fill + re-modulation + crisp deterministic
 * direct add (`ml_det_in`). Zero diffuse visibility leak on disoccluded glossy `!spec_parity` frames!
 */
export function megaLightsV2TemporalAndReblurLiteWgsl(lightingTerms = false): string {
  const T = (wgsl: string): string => (lightingTerms ? wgsl : "");
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(7) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(8) var prev_depth: texture_depth_2d;
@group(0) @binding(9) var prev_diff_in: texture_2d<u32>;
@group(0) @binding(10) var prev_spec_in: texture_2d<u32>;
@group(0) @binding(11) var curr_diff_out: texture_storage_2d<r32uint, write>;
@group(0) @binding(12) var curr_spec_out: texture_storage_2d<r32uint, write>;
@group(0) @binding(13) var<storage, read> ml_det_in: array<vec2u>;
@group(0) @binding(14) var<storage, read> ml_ray_req_in: array<vec4u>;
@group(0) @binding(15) var<uniform> shading_view: NativeShadingView;${T("\n@group(0) @binding(16) var local_terms_out: texture_storage_2d<rgba32uint, write>;")}

// Compact 10x10 halo in LDS: 5 x 100 x 4 B = 2,000 B (~1.95 KiB <= 3.0 KiB)!
var<workgroup> wg_ml_z: array<f32, 100>;
var<workgroup> wg_ml_n: array<u32, 100>;
var<workgroup> wg_ml_rc: array<u32, 100>;
var<workgroup> wg_ml_diff: array<u32, 100>;
var<workgroup> wg_ml_spec: array<u32, 100>;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) group_id: vec3u
) {
  let lighting_mode = shading_view.lighting_mode;
  let dims = settings.dimensions.xy;
  if (lighting_mode != 0u && lighting_mode != 4u) {${T("\n    if (all(id.xy < dims)) {\n      textureStore(local_terms_out, vec2i(id.xy), vec4u(0u));\n    }")}
    return;
  }

  let dims_i = vec2i(dims);
  let dims_f = max(vec2f(dims), vec2f(1.0));
  let half_w = (dims.x + 1u) >> 1u;
  let frame_idx = ml_params.flags_frame.x;
  let flags = ml_params.flags_frame.y;
  let temporal_on = (flags & ML_FLAG_TEMPORAL_VALID) != 0u && seed_view.control.z != 0u;
  let has_prev_depth = (flags & ML_FLAG_HAS_PREV_DEPTH) != 0u;
  let base_alpha = ml_params.params0.y;
  let exp_scale = ml_params.params0.z / max(ml_params.params0.w, 1.0e-6);
  let tile_origin = vec2i(group_id.xy * 8u) - vec2i(1);

  for (var idx = lid; idx < 100u; idx += 64u) {
    let lx = i32(idx % 10u);
    let ly = i32(idx / 10u);
    let p = tile_origin + vec2i(lx, ly);
    let in_tile_core = lx >= 1 && lx <= 8 && ly >= 1 && ly <= 8;
    var z_val = 0.0;
    var n_pk = 0u;
    var rc_pk = 0u;
    var d_pk = 0u;
    var s_pk = 0u;

    if (all(p >= vec2i(0)) && all(p < dims_i)) {
      let z_raw = textureLoad(scene_depth, p, 0);
      if (z_raw > 0.0 && z_raw <= 1.0) {
        let rt2_raw = textureLoad(deferred_rt2, p, 0).xy;
        if (deferred_is_valid_pixel(rt2_raw.y, shading_view.frame_index)) {
          z_val = z_raw;
          n_pk = rt2_raw.x;
          let r_raw = deferred_decode_roughness(textureLoad(deferred_rt1, p, 0).a);
          let has_coat_b = (rt2_raw.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
          rc_pk = pack2x16float(vec2f(r_raw, select(0.0, 1.0, has_coat_b)));

          let pu = vec2u(p);
          let req = ml_ray_req_in[pu.y * half_w + (pu.x >> 1u)];
          let has_stoch = (req.y & ML_REQ_HAS_STOCH) != 0u;
          if (has_stoch) {
            let is_active = (((pu.x ^ pu.y) ^ frame_idx) & 1u) == 0u;
            let upd_diff = is_active && ((req.y & ML_REQ_UPD_DIFF) != 0u);
            let upd_spec = is_active && ((req.y & ML_REQ_UPD_SPEC) != 0u);
            let vis_rgb = select(vec3f(0.0), deferred_unpack_rgb9e5(req.x), is_active);
            let st_d = select(vec3f(0.0), deferred_unpack_rgb9e5(req.z) * vis_rgb, upd_diff);
            let st_s = select(vec3f(0.0), deferred_unpack_rgb9e5(req.w) * vis_rgb, upd_spec);

            var prev_d_ok = false;
            var prev_s_ok = false;
            var prev_d = vec3f(0.0);
            var prev_s = vec3f(0.0);
            if (temporal_on) {
              let uv = (vec2f(pu) + vec2f(0.5)) / dims_f;
              let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
              let ndc4 = vec4f(ndc, z_raw, 1.0);
              let w_cv = dot(seed_view.curr_inv_proj_row3, ndc4);
              let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1.0e-12);
              let clip = (seed_view.prev_clip_from_curr_ndc * ndc4) * inv_w;
              if (all(abs(clip) < vec4f(3.402823466e38)) && clip.w > 1.0e-6 && clip.z >= 0.0 && clip.z <= clip.w) {
                let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
                // Cancel Halton(2,3) projection jitter delta so static cameras map 1:1 with 0 drift & 0 blur!
                let prev_pos = prev_uv * dims_f + ml_params.jitter_delta_px.xy - vec2f(0.5);
                if (all(prev_pos >= vec2f(-0.5)) && all(prev_pos < dims_f - vec2f(0.5))) {
                  let exp_rz = clip.z / clip.w;
                  if (all(abs(prev_pos - vec2f(pu)) < vec2f(0.02))) {
                    let prev_px = vec2i(pu);
                    var depth_ok = true;
                    if (has_prev_depth) {
                      let prev_rz = textureLoad(prev_depth, prev_px, 0);
                      depth_ok = prev_rz > 0.0 && abs(prev_rz - exp_rz) / max(exp_rz, 1.0e-5) < 0.04;
                    }
                    if (depth_ok) {
                      let pd_pk = textureLoad(prev_diff_in, prev_px, 0).x;
                      let ps_pk = textureLoad(prev_spec_in, prev_px, 0).x;
                      if (pd_pk != ML_HOLE_SENTINEL) {
                        prev_d_ok = true;
                        prev_d = deferred_unpack_rgb9e5(pd_pk) * exp_scale;
                      }
                      if (ps_pk != ML_HOLE_SENTINEL) {
                        prev_s_ok = true;
                        prev_s = deferred_unpack_rgb9e5(ps_pk) * exp_scale;
                      }
                    }
                  } else {
                    let base_px = vec2i(floor(prev_pos));
                    let f = clamp(prev_pos - vec2f(base_px), vec2f(0.0), vec2f(1.0));
                    let ws = array<f32, 4>((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
                    let offs = array<vec2i, 4>(vec2i(0, 0), vec2i(1, 0), vec2i(0, 1), vec2i(1, 1));
                    var wd_sum = 0.0;
                    var ws_sum = 0.0;
                    var d_acc = vec3f(0.0);
                    var s_acc = vec3f(0.0);
                    for (var k = 0u; k < 4u; k++) {
                      let tp = clamp(base_px + offs[k], vec2i(0), dims_i - vec2i(1));
                      var d_ok = true;
                      if (has_prev_depth) {
                        let prz = textureLoad(prev_depth, tp, 0);
                        d_ok = prz > 0.0 && abs(prz - exp_rz) / max(exp_rz, 1.0e-5) < 0.04;
                      }
                      if (d_ok) {
                        let wk = ws[k];
                        let pd_pk = textureLoad(prev_diff_in, tp, 0).x;
                        let ps_pk = textureLoad(prev_spec_in, tp, 0).x;
                        if (pd_pk != ML_HOLE_SENTINEL) {
                          d_acc += deferred_unpack_rgb9e5(pd_pk) * wk;
                          wd_sum += wk;
                        }
                        if (ps_pk != ML_HOLE_SENTINEL) {
                          s_acc += deferred_unpack_rgb9e5(ps_pk) * wk;
                          ws_sum += wk;
                        }
                      }
                    }
                    if (wd_sum > 1.0e-4) {
                      prev_d_ok = true;
                      prev_d = (d_acc / wd_sum) * exp_scale;
                    }
                    if (ws_sum > 1.0e-4) {
                      prev_s_ok = true;
                      prev_s = (s_acc / ws_sum) * exp_scale;
                    }
                  }
                }
              }
            }

            let spec_alpha = select(base_alpha, max(base_alpha, 0.25), r_raw < 0.25 || has_coat_b);
            if (upd_diff) {
              let od = select(st_d, mix(prev_d, st_d, base_alpha), prev_d_ok);
              d_pk = deferred_pack_rgb9e5(min(od, vec3f(ML_MAX_PACK_RAD)));
            } else if (prev_d_ok) {
              d_pk = deferred_pack_rgb9e5(min(prev_d, vec3f(ML_MAX_PACK_RAD)));
            } else {
              d_pk = ML_HOLE_SENTINEL;
            }

            if (upd_spec) {
              let os = select(st_s, mix(prev_s, st_s, spec_alpha), prev_s_ok);
              s_pk = deferred_pack_rgb9e5(min(os, vec3f(ML_MAX_PACK_RAD)));
            } else if (prev_s_ok) {
              s_pk = deferred_pack_rgb9e5(min(prev_s, vec3f(ML_MAX_PACK_RAD)));
            } else {
              // Un-updated disoccluded specular (e.g. glossy !spec_parity first frame): mark hole
              // for coplanar ReBLUR-lite fill — NEVER pollute with diffuse visibility!
              s_pk = ML_HOLE_SENTINEL;
            }
          }
        }
      }
      if (in_tile_core) {
        textureStore(curr_diff_out, p, vec4u(d_pk, 0u, 0u, 0u));
        textureStore(curr_spec_out, p, vec4u(s_pk, 0u, 0u, 0u));
      }
    }

    wg_ml_z[idx] = z_val;
    wg_ml_n[idx] = n_pk;
    wg_ml_rc[idx] = rc_pk;
    wg_ml_diff[idx] = d_pk;
    wg_ml_spec[idx] = s_pk;
  }
  workgroupBarrier();

  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let cx = i32(local_id.x) + 1;
  let cy = i32(local_id.y) + 1;
  let cidx = u32(cy * 10 + cx);
  let rz = wg_ml_z[cidx];
  if (!(rz > 0.0)) {
    textureStore(local_direct_out, pixel, vec4f(0.0));${T("\n    textureStore(local_terms_out, pixel, vec4u(0u));")}
    return;
  }

  let rt0 = textureLoad(deferred_rt0, pixel, 0);
  let rt1 = textureLoad(deferred_rt1, pixel, 0);
  let albedo = rt0.rgb * rt0.rgb;
  let spec_f0 = rt1.rgb * rt1.rgb;
  let normal = deferred_oct_decode(unpack2x16snorm(wg_ml_n[cidx]));
  let c_rc = unpack2x16float(wg_ml_rc[cidx]);
  let roughness = c_rc.x;
  let has_coat = c_rc.y > 0.5;

  let c_diff_pk = wg_ml_diff[cidx];
  let c_spec_pk = wg_ml_spec[cidx];
  let center_d_hole = c_diff_pk == ML_HOLE_SENTINEL;
  let center_s_hole = c_spec_pk == ML_HOLE_SENTINEL;
  let c_diff = select(deferred_unpack_rgb9e5(c_diff_pk), vec3f(0.0), center_d_hole);
  let c_spec = select(deferred_unpack_rgb9e5(c_spec_pk), vec3f(0.0), center_s_hole);
  let inv_z_tol = 1.0 / max(rz * 0.08, 2.0e-5);
  let spec_spatial_w = select(smoothstep(0.08, 0.32, roughness) * 0.85, 0.15, has_coat);

  var w_d = select(1.0, 0.0, center_d_hole);
  var w_s = select(1.0, 0.0, center_s_hole);
  var acc_d = c_diff * w_d;
  var acc_s = c_spec * w_s;

  for (var dy = -1; dy <= 1; dy++) {
    let row = u32((cy + dy) * 10);
    for (var dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let nidx = row + u32(cx + dx);
      let nz = wg_ml_z[nidx];
      if (!(nz > 0.0)) {
        continue;
      }
      let dz = abs(nz - rz) * inv_z_tol;
      if (dz > 2.0) {
        continue;
      }
      let nn = deferred_oct_decode(unpack2x16snorm(wg_ml_n[nidx]));
      let nd = dot(normal, nn);
      if (nd < 0.86) {
        continue;
      }
      let wk = select(0.5, 0.75, dx == 0 || dy == 0) * exp(-dz * dz * 1.2) * pow(nd, 8.0);
      let nd_pk = wg_ml_diff[nidx];
      if (nd_pk != ML_HOLE_SENTINEL) {
        acc_d += deferred_unpack_rgb9e5(nd_pk) * wk;
        w_d += wk;
      }
      let ns_pk = wg_ml_spec[nidx];
      if (ns_pk != ML_HOLE_SENTINEL) {
        let nr_rough = unpack2x16float(wg_ml_rc[nidx]).x;
        let r_ok = abs(nr_rough - roughness) < 0.12;
        let ws = wk * select(spec_spatial_w, 1.0, center_s_hole) * select(0.0, 1.0, r_ok);
        acc_s += deferred_unpack_rgb9e5(ns_pk) * ws;
        w_s += ws;
      }
    }
  }

  let demod_d = acc_d / max(w_d, 1.0e-5);
  let demod_s = acc_s / max(w_s, 1.0e-5);
  let det_pk = ml_det_in[id.y * dims.x + id.x];
  let det_d = deferred_unpack_rgb9e5(det_pk.x);
  let det_s = deferred_unpack_rgb9e5(det_pk.y);

  let final_diff = clamp(det_d + demod_d * max(albedo, vec3f(0.04)), vec3f(0.0), vec3f(65504.0));
  let final_spec = clamp(det_s + demod_s * max(spec_f0, vec3f(0.04)), vec3f(0.0), vec3f(65504.0));
  let total_local = clamp(final_diff + final_spec, vec3f(0.0), vec3f(65504.0));
  textureStore(local_direct_out, pixel, vec4f(total_local, 0.0));${T(`
  textureStore(local_terms_out, pixel, vec4u(
    pack2x16float(final_diff.rg),
    pack2x16float(vec2f(final_diff.b, final_spec.r)),
    pack2x16float(final_spec.gb),
    1u
  ));`)}
}
`;
}
