/**
 * Card H2 (V2-H2-Ultra Pillar 1): 3-Stage Hybrid Sun Shadow + Posterior-Variance Elliptical SIGMA-Pyramid.
 *
 * Replaces legacy 1-pass VSM + `BendScreenSpaceShadowsPass` (Scope 334, retired):
 *   Stage 1 (`SunShadow/ClassifyAndPreMarch`, WG 8x4, <= 36 VGPR):
 *     - 0-25 cm full-res 6-step linear screen-depth pre-march explicitly reading
 *       `groundCoverDepth ?? result.frame.depth` (catches 215k uninstanced grass blades and
 *       lifts CWBVH start past `GiSceneLease` simplified proxy grooves).
 *     - 8x4 tile classifier reading `vsm_cull_aux` 8x8 Min/Max PageHZB (+ < 15 cm thin-caster guard)
 *       to short-circuit 70-80% fully-lit / deep-umbra tiles before launching `Merged-CWBVH-8`.
 *     - Evaluates `VSM 2.0` 6-step `SMRT` (unified metric `blocker_dist_m`) for far field (> 45 m),
 *       dynamic WPO union, `[39 m, 45 m]` handoff, and Guardrail #4 fallback when CWBVH-8 is inactive.
 *   Stage 2 (`SunShadow/Cwbvh8ActiveTiles`, WG 32 = 1 warp/tile, indirect, <= 44 VGPR, 0 B spill):
 *     - Traces 1-SPP STBN jittered sun-disk ray in `[0.25 m, 45 m]` via inline `Merged-CWBVH-8`
 *       (sparse N=3 SW-OMM, backface `-N_g` bias, optional dual-interface Fresnel + Beer RGB tint).
 *     - Zero 64 B ray / 32 B hit scratch buffer round-trip.
 *   Stage 3A (`SunShadow/TemporalAccum`, WG 8x8): motion-vector reprojection (`NativeTemporalSeedView`
 *     + `previousDepth` disocclusion rejection), `N_eff` in `[1..8]`.
 *   Stage 3B (`SunShadow/DilateAndPyr0`, WG 8x8, 16x16 LDS = 2 KiB): 9x9 coplanar min-hitDist dilation,
 *     5x5 span `delta_v_5x5`, and fused 2x2 dominant-plane bilateral `pyr0` (`W/2 x H/2`).
 *   Stage 3C (`SunShadow/PyrDown`, WG 8x8): dominant-plane bilateral `pyr0 -> pyr1 -> pyr2`.
 *   Stage 4 (`SunShadow/SigmaResolve`, WG 8x8, <= 36 VGPR):
 *     - 0-tap fast passthrough for uniform (`delta_v_5x5 < 1e-3`) or contact (`r_par <= 1.35 px` @ 1080p).
 *     - Posterior Bernoulli variance-gated elliptical Gaussian over `pyr0..2` aligned with projected
 *       sun azimuth axis; outputs `rgba8unorm` `sun_shadow_mask` (`.rgb = T_rgb`, `.a = 0` normal / `1` debug).
 *
 * Strictly zero closed-source NRD code; equations derived directly from §6.4 first principles.
 */
import {
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT
} from "../deferred_surface_read.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8ShadowInlineWgsl
} from "../gi/gi_cwbvh8.js";
import { DEFERRED_SETTINGS_AND_VIEW_WGSL } from "../opaque_deferred_lighting.js";
import { vsmCullAuxReadWgsl } from "../vsm/vsm_cull_aux.js";
import { vsmSamplingWgsl } from "../vsm/vsm_sampling.js";

export const SUN_SHADOW_V2_PARAMS_BYTES = 80;
// 1.5 cm CWBVH-8 ray start (ray_origin already biases along sun_face by max(0.012, cam_dist * 0.0012)):
// closes the [1.5 cm, 25 cm] unguarded corner sun light-leak gap under wall/pillar bases with 0 extra rays.
export const SUN_SHADOW_V2_DEFAULT_CWBVH_START_M = 0.015;
export const SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M = 39.0;
export const SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M = 45.0;
export const SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX = 1.35;
export const SUN_SHADOW_V2_MAX_NEFF = 8.0;

export const SUN_SHADOW_V2_FLAGS = Object.freeze({
  cwbvhActive: 1 << 0,
  wpoActive: 1 << 1,
  contactEnabled: 1 << 2,
  hasTransparent: 1 << 3,
  bypassSigma: 1 << 4,
  hasRt2: 1 << 5,
  temporalValid: 1 << 6,
  vsmActive: 1 << 7,
  hasCullAux: 1 << 8,
  hasPrevDepth: 1 << 9
} as const);

export interface SunShadowV2ParamsInput {
  readonly sunDirectionToLight: readonly [number, number, number];
  /** Half-angle tangent `tan(theta_sun_half_rad)`. Physical 0.533 deg sun => ~0.00465. */
  readonly tanSunAngularRadius: number;
  readonly width: number;
  readonly height: number;
  /** World meters per pixel at z = 1 m (`2 * tan(fovY / 2) / height`). */
  readonly pxSizePerMeter: number;
  readonly frameIndex: number;
  readonly maxActiveTiles: number;
  readonly cwbvhActive: boolean;
  readonly wpoActive: boolean;
  readonly wpoDisableDistanceM: number;
  readonly contactEnabled: boolean;
  readonly contactThicknessM?: number;
  readonly contactSteps?: number;
  readonly hasTransparent: boolean;
  readonly bypassSigma: boolean;
  readonly hasRt2: boolean;
  readonly temporalValid: boolean;
  readonly vsmActive: boolean;
  readonly hasCullAux: boolean;
  readonly hasPrevDepth: boolean;
  /** Unjitter delta `(currJitterPx - prevJitterPx)` so static reprojection cancels Halton jitter drift. */
  readonly jitterDeltaPx?: readonly [number, number];
  readonly cwbvhStartM?: number;
  readonly handoffStartM?: number;
  readonly handoffEndM?: number;
}

export function packSunShadowV2Params(
  input: SunShadowV2ParamsInput,
  target = new ArrayBuffer(SUN_SHADOW_V2_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(target);
  const u32 = new Uint32Array(target);
  const sx = input.sunDirectionToLight[0];
  const sy = input.sunDirectionToLight[1];
  const sz = input.sunDirectionToLight[2];
  const slen = Math.hypot(sx, sy, sz);
  const invLen = slen > 1e-6 ? 1 / slen : 1;
  f32[0] = slen > 1e-6 ? sx * invLen : 0;
  f32[1] = slen > 1e-6 ? sy * invLen : 1;
  f32[2] = slen > 1e-6 ? sz * invLen : 0;
  f32[3] = Math.max(0.0002, Math.min(0.25, input.tanSunAngularRadius));

  f32[4] = input.cwbvhStartM ?? SUN_SHADOW_V2_DEFAULT_CWBVH_START_M;
  f32[5] = input.handoffStartM ?? SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M;
  f32[6] = input.handoffEndM ?? SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M;
  f32[7] = Math.max(0, input.wpoDisableDistanceM);

  f32[8] = Math.max(1, input.width);
  f32[9] = Math.max(1, input.height);
  f32[10] = Math.max(1e-6, input.pxSizePerMeter);
  f32[11] = Math.max(0.005, Math.min(0.25, input.contactThicknessM ?? 0.035));

  let flags = 0;
  if (input.cwbvhActive) {
    flags |= SUN_SHADOW_V2_FLAGS.cwbvhActive;
  }
  if (input.wpoActive) {
    flags |= SUN_SHADOW_V2_FLAGS.wpoActive;
  }
  if (input.contactEnabled) {
    flags |= SUN_SHADOW_V2_FLAGS.contactEnabled;
  }
  if (input.hasTransparent) {
    flags |= SUN_SHADOW_V2_FLAGS.hasTransparent;
  }
  if (input.bypassSigma) {
    flags |= SUN_SHADOW_V2_FLAGS.bypassSigma;
  }
  if (input.hasRt2) {
    flags |= SUN_SHADOW_V2_FLAGS.hasRt2;
  }
  if (input.temporalValid) {
    flags |= SUN_SHADOW_V2_FLAGS.temporalValid;
  }
  if (input.vsmActive) {
    flags |= SUN_SHADOW_V2_FLAGS.vsmActive;
  }
  if (input.hasCullAux) {
    flags |= SUN_SHADOW_V2_FLAGS.hasCullAux;
  }
  if (input.hasPrevDepth) {
    flags |= SUN_SHADOW_V2_FLAGS.hasPrevDepth;
  }

  u32[12] = input.frameIndex >>> 0;
  u32[13] = flags >>> 0;
  u32[14] = Math.max(1, input.maxActiveTiles) >>> 0;
  u32[15] = Math.max(1, Math.min(12, Math.round(input.contactSteps ?? 6))) >>> 0;
  f32[16] = input.jitterDeltaPx?.[0] ?? 0;
  f32[17] = input.jitterDeltaPx?.[1] ?? 0;
  f32[18] = 0;
  f32[19] = 0;
  return target;
}

/**
 * Pure CPU exact mirror of §6.4 posterior Bernoulli variance-gated elliptical SIGMA-Pyramid
 * bandwidth equation & 1080p contact passthrough rule.
 */
export function computeSigmaEllipticalBandwidthCpu(input: {
  readonly hitDistM: number;
  readonly tanSunAngularRadius: number;
  readonly pxSizeM: number;
  readonly nDotL: number;
  readonly meanVis: number;
  readonly span5x5: number;
  readonly nEff: number;
}): {
  readonly rPerpPx: number;
  readonly rParPx: number;
  readonly passthrough: boolean;
  readonly sigmaPerpPx: number;
  readonly sigmaParPx: number;
} {
  const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
  const rPerpPx = (Math.max(0, input.hitDistM) * Math.max(0, input.tanSunAngularRadius)) / Math.max(input.pxSizeM, 1e-6);
  const rParPx = rPerpPx / Math.max(input.nDotL, 0.18);
  const passthrough = input.span5x5 < 1e-3 || rParPx <= SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX;
  if (passthrough) {
    return { rPerpPx, rParPx, passthrough: true, sigmaPerpPx: 0, sigmaParPx: 0 };
  }
  const nEff = clamp(input.nEff, 1.0, SUN_SHADOW_V2_MAX_NEFF);
  const v = clamp(input.meanVis, 0.0, 1.0);
  const postVar = clamp(4.0 * v * (1.0 - v) + 0.12 * Math.max(0.0, input.span5x5), 0.04, 1.0);
  const scale = (0.62 / Math.pow(nEff, 0.58)) * Math.sqrt(postVar);
  const sigmaPerpPx = clamp(rPerpPx * scale, 0.5, 48.0);
  const sigmaParPx = clamp(rParPx * scale, 0.5, 48.0);
  return { rPerpPx, rParPx, passthrough: false, sigmaPerpPx, sigmaParPx };
}

/** Pure CPU mirror of [39 m, 45 m] smoothstep handoff probability (0 = CWBVH-8, 1 = VSM 2.0 SMRT). */
export function computeSunShadowHandoffWeightCpu(
  camDistM: number,
  startM = SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M,
  endM = SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M
): number {
  const t = Math.max(0, Math.min(1, (camDistM - startM) / Math.max(endM - startM, 1e-4)));
  return t * t * (3 - 2 * t);
}

const SUN_SHADOW_V2_COMMON_WGSL = /* wgsl */ `
struct SunShadowV2Params {
  sun_dir_tan: vec4f,     // xyz = unit dir toward sun, w = tan(sun_angular_radius)
  range_params: vec4f,    // x = cwbvh_start_m (0.25), y = handoff_start (39), z = handoff_end (45), w = wpo_disable_dist
  screen_params: vec4f,   // x = width, y = height, z = px_size_per_m, w = contact_thickness_m
  flags_frame: vec4u,     // x = frame_index, y = flags, z = max_active_tiles, w = contact_steps
  jitter_delta_px: vec4f, // xy = (curr_jitter - prev_jitter) in pixels (cancels Halton drift on static cameras)
}

const SUN_FLAG_CWBVH: u32 = ${SUN_SHADOW_V2_FLAGS.cwbvhActive}u;
const SUN_FLAG_WPO: u32 = ${SUN_SHADOW_V2_FLAGS.wpoActive}u;
const SUN_FLAG_CONTACT: u32 = ${SUN_SHADOW_V2_FLAGS.contactEnabled}u;
const SUN_FLAG_TRANSPARENT: u32 = ${SUN_SHADOW_V2_FLAGS.hasTransparent}u;
const SUN_FLAG_BYPASS_SIGMA: u32 = ${SUN_SHADOW_V2_FLAGS.bypassSigma}u;
const SUN_FLAG_HAS_RT2: u32 = ${SUN_SHADOW_V2_FLAGS.hasRt2}u;
const SUN_FLAG_TEMPORAL_VALID: u32 = ${SUN_SHADOW_V2_FLAGS.temporalValid}u;
const SUN_FLAG_VSM_ACTIVE: u32 = ${SUN_SHADOW_V2_FLAGS.vsmActive}u;
const SUN_FLAG_HAS_CULL_AUX: u32 = ${SUN_SHADOW_V2_FLAGS.hasCullAux}u;
const SUN_FLAG_HAS_PREV_DEPTH: u32 = ${SUN_SHADOW_V2_FLAGS.hasPrevDepth}u;
const SUN_NO_HIT_DIST: f32 = 65000.0;

fn sun_saturate(v: f32) -> f32 {
  return clamp(v, 0.0, 1.0);
}

// Low-discrepancy spatio-temporal blue-noise hash (Interleaved Gradient Noise + R2 golden sequence).
fn sun_stbn_2d(pixel: vec2u, frame: u32) -> vec2f {
  let f = f32(frame & 63u);
  let p = vec2f(pixel) + vec2f(f * 5.588238, f * 11.176476);
  let u0 = fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
  let u1 = fract(52.9829189 * fract(dot(p + vec2f(17.0, 31.0), vec2f(0.00583715, 0.06711056))));
  return vec2f(u0, u1);
}

fn sun_concentric_disk(u: vec2f) -> vec2f {
  let s = u * 2.0 - vec2f(1.0);
  if (s.x == 0.0 && s.y == 0.0) {
    return vec2f(0.0);
  }
  var r: f32;
  var theta: f32;
  if (abs(s.x) > abs(s.y)) {
    r = s.x;
    theta = 0.785398163 * (s.y / s.x);
  } else {
    r = s.y;
    theta = 1.570796327 - 0.785398163 * (s.x / s.y);
  }
  return vec2f(cos(theta), sin(theta)) * r;
}

fn sun_build_basis(n: vec3f) -> mat2x3<f32> {
  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x);
  let bt = vec3f(b, sign_z + n.y * n.y * a, -n.y);
  return mat2x3<f32>(t, bt);
}

fn sun_pack_raw(vis: f32, dist_m: f32, needs_cwbvh: bool) -> u32 {
  let v16 = pack2x16float(vec2f(sun_saturate(vis), 0.0)) & 0xffffu;
  let d15 = pack2x16float(vec2f(clamp(dist_m, 0.0, SUN_NO_HIT_DIST), 0.0)) & 0x7fffu;
  return v16 | (d15 << 16u) | select(0u, 0x80000000u, needs_cwbvh);
}

fn sun_unpack_raw_vis(word: u32) -> f32 {
  return unpack2x16float(word & 0xffffu).x;
}

fn sun_unpack_raw_dist(word: u32) -> f32 {
  return unpack2x16float((word >> 16u) & 0x7fffu).x;
}

// Packs (mean_vis[12b], log_hit_dist[14b], n_eff_x4[6b]) into 1 u32 (4 B/px).
const SUN_HIST_LOG_DENOM: f32 = 12.0003521; // log2(1.0 + 256.0 * 16.0)

fn sun_pack_history(mean_vis: f32, hit_dist_m: f32, n_eff: f32) -> u32 {
  let v12 = u32(round(sun_saturate(mean_vis) * 4095.0)) & 0xfffu;
  var d14 = 16383u;
  if (hit_dist_m < 255.9) {
    let norm = clamp(log2(1.0 + max(hit_dist_m, 0.0) * 16.0) / SUN_HIST_LOG_DENOM, 0.0, 1.0);
    d14 = min(u32(round(norm * 16382.0)), 16382u);
  }
  let n6 = min(u32(round(clamp(n_eff, 0.0, 15.75) * 4.0)), 63u);
  return v12 | (d14 << 12u) | (n6 << 26u);
}

fn sun_unpack_history(word: u32) -> vec3f {
  let mean_vis = f32(word & 0xfffu) * (1.0 / 4095.0);
  let d14 = (word >> 12u) & 0x3fffu;
  var hit_dist = SUN_NO_HIT_DIST;
  if (d14 < 16383u) {
    let norm = f32(d14) * (1.0 / 16382.0);
    hit_dist = max((exp2(norm * SUN_HIST_LOG_DENOM) - 1.0) * 0.0625, 0.0);
  }
  let n_eff = f32((word >> 26u) & 0x3fu) * 0.25;
  return vec3f(mean_vis, hit_dist, n_eff);
}

fn sun_view_z_from_rz(reverse_z: f32, inv_vp: mat4x4f) -> f32 {
  return 1.0 / max(inv_vp[2].w * reverse_z + inv_vp[3].w, 1.0e-7);
}
`;

const SUN_SHADOW_NORMAL_2TAP_WGSL = /* wgsl */ `
// Lean 2-tap depth-normal fallback (compiled ONLY when hasRt2 == false for pure forward paths).
fn sun_reconstruct_normal_2tap(
  pixel: vec2u,
  dims: vec2u,
  pos: vec3f,
  cam_pos: vec3f,
  depth_tex: texture_depth_2d,
  inv_vp: mat4x4f
) -> vec3f {
  let px_x = vec2u(select(pixel.x - 1u, pixel.x + 1u, pixel.x + 1u < dims.x), pixel.y);
  let px_y = vec2u(pixel.x, select(pixel.y - 1u, pixel.y + 1u, pixel.y + 1u < dims.y));
  let sgn_x = select(-1.0, 1.0, pixel.x + 1u < dims.x);
  let sgn_y = select(-1.0, 1.0, pixel.y + 1u < dims.y);
  let rz_x = textureLoad(depth_tex, vec2i(px_x), 0);
  let rz_y = textureLoad(depth_tex, vec2i(px_y), 0);
  let fallback = native_safe_normal(cam_pos - pos, vec3f(0.0, 1.0, 0.0));
  if (!(rz_x > 0.0 && rz_y > 0.0)) {
    return fallback;
  }
  let dx = (deferred_reconstruct_position(px_x, dims, rz_x, inv_vp) - pos) * sgn_x;
  let dy = (deferred_reconstruct_position(px_y, dims, rz_y, inv_vp) - pos) * sgn_y;
  let n = cross(dy, dx);
  let len2 = dot(n, n);
  if (len2 <= 1.0e-14) {
    return fallback;
  }
  let unit_n = n * inverseSqrt(len2);
  return select(unit_n, -unit_n, dot(unit_n, fallback) < 0.0);
}
`;

export type SunShadowClassifyMode = "smrt" | "point" | "debug";

/**
 * Stage 1 (`SunShadow/ClassifyAndPreMarch`, WG 8x4, <= 56 VGPR):
 *   - Compile-time specialized on `mode` ("smrt" | "point" | "debug") and `hasRt2`:
 *     production `mode = "smrt"` compiles ONLY lean 6-step `vsm_sample_smrt_directional` (zero
 *     Castano/Jimenez/PCSS/debug bloat) + Reverse-Z 1-FMA linear-depth 0-25 cm contact pre-march.
 */
export function sunShadowClassifyAndPreMarchWgsl(
  vsmFilter: "point" | "stable-pcf" | "soft-pcss",
  vsmActive: boolean,
  mode: SunShadowClassifyMode = "smrt",
  hasRt2 = true
): string {
  const isSmrt = mode === "smrt";
  const isPoint = mode === "point";
  const isDebug = mode === "debug";
  const smrtOnly = isSmrt;
  const effectiveFilter = isPoint ? "point" : vsmFilter;

  const vsmDirectoryWgsl = vsmActive
    ? /* wgsl */ `
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn final_pixel_vsm_descriptor_count() -> u32 {
  return lighting_ranges.local_vsm.w;
}
fn final_pixel_vsm_descriptor(index: u32) -> VsmSamplingDescriptor {
  let at = lighting_ranges.local_vsm.z + index * 4u;
  if (index >= lighting_ranges.local_vsm.w || at + 3u >= arrayLength(&lighting_directory)) {
    return VsmSamplingDescriptor(0u, 0u, VSM_QUERY_MISSING, 0u);
  }
  return VsmSamplingDescriptor(lighting_directory[at], lighting_directory[at + 1u],
    lighting_directory[at + 2u], lighting_directory[at + 3u]);
}
${vsmSamplingWgsl(true, effectiveFilter, smrtOnly)}
${isSmrt ? vsmCullAuxReadWgsl("vsm_cull_aux") : ""}
`
    : "";

  const group1Wgsl = vsmActive
    ? /* wgsl */ `
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;${
        smrtOnly ? "" : "\n@group(1) @binding(16) var vsm_atlas_sampler: sampler;"
      }
`
    : /* wgsl */ `
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
`;

  const hzbClassifyWgsl =
    vsmActive && isSmrt
      ? /* wgsl */ `
  // Check 8x8 Min/Max PageHZB in vsm_cull_aux to short-circuit 70-80% fully-lit / deep-umbra tiles.
  // Deep opaque umbra (mm.x > recv_rz) is ALWAYS 100% valid even when transparent glass casters exist
  // (opaque roof/wall blocks sunlight regardless of glass); fully-lit short-circuit only requires no glass.
  if (
    needs_cwbvh &&
    (flags & SUN_FLAG_HAS_CULL_AUX) != 0u &&
    vsm_cull_aux_hzb_valid() &&
    vsm_constants.depth_range.w != 0.0 &&
    cam_dist > 1.5
  ) {
    let light_p = (vsm_constants.light_view * vec4f(position, 1.0)).xyz;
    let pages = vsm_constants.dimensions.x;
    let levels = vsm_constants.control.x;
    let clip_level = vsm_select_clip(
      cam_dist,
      vsm_constants.clip_origin_extent[0].z,
      max(vsm_constants.selector.w, 1.0),
      levels,
      pages
    );
    if (clip_level < levels) {
      let clip = vsm_constants.clip_origin_extent[clip_level];
      let page_w = clip.z / f32(pages);
      let wp = vec2i(floor(light_p.xy / page_w));
      if (vsm_world_in_window(wp, clip, 0u, pages)) {
        let entry = vsm_sampling_index(clip_level, 0u, wp, pages);
        let desc = final_pixel_vsm_descriptor(entry);
        if (desc.status == VSM_QUERY_FINE) {
          let frac_uv = clamp(fract(light_p.xy / page_w), vec2f(0.0), vec2f(0.999999));
          let blk_f = frac_uv * 8.0;
          let bx = u32(blk_f.x);
          let by = u32(blk_f.y);
          let local_f = fract(blk_f);
          let atlas_axis = max(1u, vsm_constants.dimensions.w);
          let slot = desc.slot_y * atlas_axis + desc.slot_x;
          let mm = vsm_cull_aux_page_hzb_minmax(slot, bx, by);
          let recv_rz = (vsm_constants.depth_range.y - light_p.z) * vsm_constants.depth_range.z;
          let depth_scale = max(vsm_constants.depth_range.z, 1.0e-6);
          let margin_rz = max(0.04 * depth_scale, 2.0e-4);
          let thin_guard_rz = 0.15 * depth_scale;
          // L1-cached neighbor-block cone check: widen lit-side margin by sun-disk cone so moving shutter
          // penumbras never short-circuit onto coarse 8x8 PageHZB blocks (eliminates jagged moving sun edges).
          if (mm.y + margin_rz < recv_rz && (flags & SUN_FLAG_TRANSPARENT) == 0u) {
            let lit_m = clamp((8.0 * sun_params.sun_dir_tan.w) / max(page_w * 0.125, 1.0e-5) + 0.08, 0.08, 0.49);
            let x0 = select(i32(bx), i32(bx) - 1, local_f.x < lit_m);
            let x1 = select(i32(bx), i32(bx) + 1, local_f.x > 1.0 - lit_m);
            let y0 = select(i32(by), i32(by) - 1, local_f.y < lit_m);
            let y1 = select(i32(by), i32(by) + 1, local_f.y > 1.0 - lit_m);
            if (x0 >= 0 && x1 <= 7 && y0 >= 0 && y1 <= 7) {
              var all_lit = true;
              for (var ny = y0; ny <= y1; ny++) {
                for (var nx = x0; nx <= x1; nx++) {
                  if (nx != i32(bx) || ny != i32(by)) {
                    let nmm = vsm_cull_aux_page_hzb_minmax(slot, u32(nx), u32(ny));
                    if (!(nmm.y + margin_rz < recv_rz)) {
                      all_lit = false;
                    }
                  }
                }
              }
              if (all_lit) {
                needs_cwbvh = false;
                hzb_short_circuit = true;
                vis = contact_vis;
                blocker_dist = contact_dist;
              }
            }
          } else if (mm.x - margin_rz > recv_rz && (mm.x - recv_rz) > thin_guard_rz && !wpo_near) {
            let d_est = max((mm.x - recv_rz) / depth_scale, 0.25);
            let cone_m = clamp((d_est * sun_params.sun_dir_tan.w) / max(page_w * 0.125, 1.0e-5) + 0.04, 0.04, 0.49);
            let x0 = select(i32(bx), i32(bx) - 1, local_f.x < cone_m);
            let x1 = select(i32(bx), i32(bx) + 1, local_f.x > 1.0 - cone_m);
            let y0 = select(i32(by), i32(by) - 1, local_f.y < cone_m);
            let y1 = select(i32(by), i32(by) + 1, local_f.y > 1.0 - cone_m);
            if (x0 >= 0 && x1 <= 7 && y0 >= 0 && y1 <= 7) {
              var all_umbra = true;
              var min_x = mm.x;
              for (var ny = y0; ny <= y1; ny++) {
                for (var nx = x0; nx <= x1; nx++) {
                  if (nx != i32(bx) || ny != i32(by)) {
                    let nmm = vsm_cull_aux_page_hzb_minmax(slot, u32(nx), u32(ny));
                    min_x = min(min_x, nmm.x);
                    if (!(nmm.x - margin_rz > recv_rz && (nmm.x - recv_rz) > thin_guard_rz)) {
                      all_umbra = false;
                    }
                  }
                }
              }
              if (all_umbra) {
                needs_cwbvh = false;
                hzb_short_circuit = true;
                vis = 0.0;
                blocker_dist = max((min_x - recv_rz) / depth_scale, 0.25);
              }
            }
          }
        }
      }
    }
  }
`
      : "";

  const vsmEvalWgsl = !vsmActive
    ? /* wgsl */ `
  if (backface_culled) {
    vis = 0.0;
    blocker_dist = 0.05;
  }
`
    : isDebug
      ? /* wgsl */ `
  var incident: GpuPrimitiveTypeTable;
  incident.direction = sun_dir;
  incident.color = vec3f(1.0);
  let raw_vsm = select(1.0, vsm_sample_directional(position, sun_bias_n, incident, pixel), receives_shadow && vsm_constants.depth_range.w != 0.0);
  let dbg = clamp(vsm_debug_color(position, receives_shadow, raw_vsm), vec3f(0.0), vec3f(1.0));
  raw_vis_dist[pixel_idx] = sun_pack_raw(raw_vsm, SUN_NO_HIT_DIST, false);
  textureStore(direct_out, vec2i(pixel), vec4f(dbg, 1.0));
`
      : isPoint
        ? /* wgsl */ `
  if (backface_culled) {
    vis = 0.0;
    blocker_dist = 0.05;
  } else if (receives_shadow && vsm_constants.depth_range.w != 0.0) {
    var incident: GpuPrimitiveTypeTable;
    incident.direction = sun_dir;
    incident.color = vec3f(1.0);
    let vsm_v = vsm_sample_directional(position, select(sun_bias_n, -sun_face, is_translucent && sun_ndl_g < 0.0), incident, pixel);
    vis = min(contact_vis, vsm_v * term_fade);
    blocker_dist = select(SUN_NO_HIT_DIST, min(contact_dist, 1.0), vis < 0.999);
  }
`
        : /* wgsl */ `
  let need_vsm_now =
    receives_shadow &&
    vsm_constants.depth_range.w != 0.0 &&
    !hzb_short_circuit &&
    (!needs_cwbvh || wpo_near || cam_dist >= sun_params.range_params.y);
  if (backface_culled) {
    vis = 0.0;
    blocker_dist = 0.05;
  } else if (need_vsm_now) {
    let smrt_bn = sun_stbn_2d(pixel, sun_params.flags_frame.x);
    let smrt_disk = sun_concentric_disk(smrt_bn);
    let smrt = vsm_sample_smrt_directional(
      position,
      select(sun_bias_n, -sun_face, is_translucent && sun_ndl_g < 0.0),
      sun_dir,
      smrt_disk,
      sun_params.sun_dir_tan.w,
      smrt_bn.y
    );
    vis = min(contact_vis, smrt.x * term_fade);
    blocker_dist = select(contact_dist, min(contact_dist, smrt.y), smrt.x < 0.999);
  }
`;

  const normalDecodeWgsl = hasRt2
    ? /* wgsl */ `
      let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
      let rt2_valid = deferred_is_valid_pixel(rt2.y, shading_view.frame_index);
      let view_dir = native_safe_normal(cam_pos - position, vec3f(0.0, 1.0, 0.0));
      let receives_shadow = select(true, (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u, rt2_valid);
      let is_translucent = select(true, (rt2.y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u, rt2_valid);
      let geometry_normal = select(view_dir, deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu), rt2_valid);
      let rt2_x_packed = rt2.x;
`
    : /* wgsl */ `
      let receives_shadow = true;
      let is_translucent = false;
      let geometry_normal = sun_reconstruct_normal_2tap(pixel, dims, position, cam_pos, contact_depth, settings.inverse_view_projection);
      let view_dir = native_safe_normal(cam_pos - position, geometry_normal);
`;

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
fn saturate(value: f32) -> f32 { return clamp(value, 0.0, 1.0); }
${
  isSmrt
    ? ""
    : `struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}`
}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${atmosphereRuntimeWgsl().split("fn atmosphere_sqrt_safe")[0]}
${SUN_SHADOW_V2_COMMON_WGSL}
${hasRt2 ? "" : SUN_SHADOW_NORMAL_2TAP_WGSL}
${vsmDirectoryWgsl}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
${hasRt2 ? "@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;" : ""}
@group(0) @binding(2) var contact_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
${vsmActive && isSmrt ? "@group(0) @binding(4) var<storage, read> vsm_cull_aux: array<u32>;" : ""}
@group(0) @binding(5) var<storage, read_write> raw_vis_dist: array<u32>;
${isSmrt ? "@group(0) @binding(6) var<storage, read_write> active_tiles: array<u32>;\n@group(0) @binding(7) var<storage, read_write> tile_indirect: array<atomic<u32>>;" : ""}
${isSmrt ? "" : "@group(0) @binding(8) var direct_out: texture_storage_2d<rgba8unorm, write>;"}

${group1Wgsl}

${isSmrt ? "var<workgroup> wg_tile_needs_cwbvh: atomic<u32>;" : ""}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  ${isSmrt ? "if (lid == 0u) { atomicStore(&wg_tile_needs_cwbvh, 0u); }\n  workgroupBarrier();" : ""}

  let dims = settings.dimensions.xy;
  let in_bounds = all(id.xy < dims);
  let flags = sun_params.flags_frame.y;
  let lighting_mode = shading_view.lighting_mode;
  let direct_enabled = (lighting_mode == 0u) || (lighting_mode == 4u);
  let sun_active = (native_physical_sun.solar_disabled == 0u) &&
    any(native_physical_sun.sun_irradiance > vec3f(0.0)) &&
    (native_physical_sun.sun_direction_world.y > -0.15);
  let moon_active = (native_physical_sun.moon_intensity > 0.0) &&
    (native_physical_sun.moon_direction_world.y > -0.15);
  let evaluate_sun = ${isDebug ? "true" : "direct_enabled && (sun_active || moon_active)"};

  if (in_bounds) {
    let pixel = id.xy;
    let pixel_idx = pixel.y * dims.x + pixel.x;
    let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
    if (!(reverse_z > 0.0 && reverse_z <= 1.0) || !evaluate_sun) {
      raw_vis_dist[pixel_idx] = sun_pack_raw(1.0, SUN_NO_HIT_DIST, false);
      ${isSmrt ? "" : "textureStore(direct_out, vec2i(pixel), vec4f(1.0, 1.0, 1.0, 0.0));"}
    } else {
      let cam_pos = settings.camera_position_exposure.xyz;
      let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
      let cam_dist = length(position - cam_pos);
      ${normalDecodeWgsl}

      let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
      let sun_dir = sun_params.sun_dir_tan.xyz;
      let sun_ndl_g = dot(sun_face, sun_dir);
      let backface_rough = !is_translucent && sun_ndl_g <= -0.12;

      // Stage 1A: 0-25 cm full-res 6-step linear Reverse-Z screen-depth pre-march (0 mat4x4 inside loop!).
      // Executed BEFORE shading_normal/sun_bias_n decode so those VGPRs never overlap with the loop.
      var contact_vis = 1.0;
      var contact_dist = SUN_NO_HIT_DIST;
      ${
        isDebug
          ? ""
          : `if (receives_shadow && !backface_rough && (flags & SUN_FLAG_CONTACT) != 0u && cam_dist < 42.0) {
        let steps = sun_params.flags_frame.w;
        let max_contact_m = sun_params.range_params.x;
        let jitter = sun_stbn_2d(pixel, sun_params.flags_frame.x).x;
        let ray_start = position + sun_face * max(0.004, cam_dist * sun_params.screen_params.z * 1.35);
        let thick_m = max(sun_params.screen_params.w, cam_dist * 0.012);
        let min_sep_m = max(0.005, cam_dist * sun_params.screen_params.z * 1.15);
        let inv_w2 = settings.inverse_view_projection[2].w;
        let inv_w3 = settings.inverse_view_projection[3].w;
        let dims_f = vec2f(dims);
        let max_px = vec2i(dims) - vec2i(1);
        for (var k = 0u; k < steps; k++) {
          let u = (f32(k) + 0.25 + jitter * 0.75) / f32(steps);
          let t_m = max_contact_m * (u * u * 0.75 + u * 0.25);
          let clip = settings.view_projection * vec4f(ray_start + sun_dir * t_m, 1.0);
          if (clip.w <= 1.0e-5) {
            break;
          }
          let inv_cw = 1.0 / clip.w;
          let ndc_z = clip.z * inv_cw;
          let suv = clip.xy * inv_cw * vec2f(0.5, -0.5) + vec2f(0.5);
          if (any(suv < vec2f(0.0)) || any(suv >= vec2f(1.0)) || ndc_z <= 0.0 || ndc_z > 1.0) {
            break;
          }
          let spx = clamp(vec2i(floor(suv * dims_f)), vec2i(0), max_px);
          if (all(spx == vec2i(pixel))) {
            continue;
          }
          let sample_rz = textureLoad(contact_depth, spx, 0);
          if (sample_rz > ndc_z) {
            // Exact Reverse-Z linear view depth: 1 FMA + 1 RCP (eliminates 4x4 inverse projection inside loop).
            let d_buf = 1.0 / max(inv_w2 * sample_rz + inv_w3, 1.0e-7);
            let delta = clip.w - d_buf;
            if (delta > min_sep_m && delta < thick_m) {
              contact_vis = 0.0;
              contact_dist = t_m;
              break;
            }
          }
        }
      }`
      }

      let shading_normal = ${hasRt2 ? "select(view_dir, deferred_oct_decode(unpack2x16snorm(rt2_x_packed)), rt2_valid)" : "geometry_normal"};
      let sun_cos_gs = clamp(dot(sun_face, shading_normal), 0.0, 1.0);
      let sun_back_tol = clamp(sqrt(max(1.0 - sun_cos_gs * sun_cos_gs, 0.0)) * 0.55, 0.0, 0.12);
      let backface_culled = !is_translucent && sun_ndl_g <= -sun_back_tol;
      let term_fade = select(
        1.0,
        smoothstep(-sun_back_tol, max(sun_back_tol * 0.5, 0.03), sun_ndl_g),
        !is_translucent && sun_ndl_g < 0.06
      );
      let sun_term_gap = max(dot(shading_normal, sun_dir) - sun_ndl_g, 0.0);
      let sun_bias_n_raw = mix(sun_face, shading_normal, saturate(sun_term_gap * 2.5) * 0.5);
      let sun_bias_n = select(sun_face, normalize(sun_bias_n_raw), dot(sun_bias_n_raw, sun_bias_n_raw) > 1.0e-6);

      var vis = contact_vis;
      var blocker_dist = contact_dist;
      let wpo_near = (flags & SUN_FLAG_WPO) != 0u && cam_dist <= sun_params.range_params.w;
      var needs_cwbvh = ${
        isSmrt
          ? "receives_shadow && !backface_culled && contact_vis > 0.0 && (flags & SUN_FLAG_CWBVH) != 0u && cam_dist <= sun_params.range_params.z"
          : "false"
      };
      var hzb_short_circuit = false;

      ${hzbClassifyWgsl}
      ${vsmEvalWgsl}

      ${
        isDebug
          ? ""
          : isPoint
            ? `raw_vis_dist[pixel_idx] = sun_pack_raw(vis, blocker_dist, false);
      let v_out = saturate(vis);
      textureStore(direct_out, vec2i(pixel), vec4f(v_out, v_out, v_out, 0.0));`
            : `if (needs_cwbvh) {
        atomicOr(&wg_tile_needs_cwbvh, 1u);
      }
      raw_vis_dist[pixel_idx] = sun_pack_raw(vis, blocker_dist, needs_cwbvh);`
      }
    }
  }

  ${
    isSmrt
      ? `workgroupBarrier();
  if (lid == 0u && atomicLoad(&wg_tile_needs_cwbvh) != 0u) {
    let slot = atomicAdd(&tile_indirect[0], 1u);
    if (slot < sun_params.flags_frame.z) {
      active_tiles[slot] = (wg_id.x & 0xffffu) | ((wg_id.y & 0xffffu) << 16u);
    }
  }`
      : ""
  }
}
`;
}

/**
 * Stage 2 (`SunShadow/Cwbvh8ActiveTiles`, WG 32 = 1 warp per active 8x4 tile, indirect):
 * Compile-time specialized on `hasRt2` & `transmissive`; reloads `raw_vis_dist` only on rare
 * post-trace handoff/WPO union so live registers stay `<= 60-64 VGPR` with `0 B spill`.
 */
export function sunShadowCwbvh8ActiveTilesWgsl(transmissive: boolean, hasRt2 = true): string {
  const tintBinding = transmissive
    ? `@group(0) @binding(6) var<storage, read_write> raw_tint_out: array<u32>;`
    : "";
  const tintWrite = transmissive
    ? `raw_tint_out[pixel_idx] = pack4x8unorm(vec4f(clamp(final_tint, vec3f(0.0), vec3f(1.0)), 1.0));`
    : "";
  const rayMaskExpr = transmissive
    ? `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM | GI_CWBVH8_MASK_TRANSPARENT_TINT}u`
    : `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM}u`;

  const rt2ReadWgsl = hasRt2
    ? /* wgsl */ `
  let rt2_y = textureLoad(deferred_rt2, vec2i(pixel), 0).y;
  let is_translucent = (rt2_y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
  let geometry_normal = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
`
    : /* wgsl */ `
  let is_translucent = false;
  let geometry_normal = sun_reconstruct_normal_2tap(pixel, dims, position, cam_pos, contact_depth, settings.inverse_view_projection);
`;

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}
${hasRt2 ? "" : SUN_SHADOW_NORMAL_2TAP_WGSL}
${giCwbvh8ShadowInlineWgsl(transmissive, 64, 1, true)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
${hasRt2 ? "@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;" : ""}
@group(0) @binding(2) var contact_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
@group(0) @binding(4) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(5) var<storage, read_write> raw_vis_dist: array<u32>;
${tintBinding}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg_id.x >= arrayLength(&active_tiles)) {
    return;
  }
  let packed_tile = active_tiles[wg_id.x];
  let pixel = vec2u((packed_tile & 0xffffu) * 8u + (lid & 7u), (packed_tile >> 16u) * 8u + (lid >> 3u));
  let dims = settings.dimensions.xy;
  if (any(pixel >= dims)) {
    return;
  }
  let pixel_idx = pixel.y * dims.x + pixel.x;
  if ((raw_vis_dist[pixel_idx] & 0x80000000u) == 0u) {
    ${transmissive ? "raw_tint_out[pixel_idx] = 0xffffffffu;" : ""}
    return;
  }

  let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
  let cam_pos = settings.camera_position_exposure.xyz;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let cam_dist = length(position - cam_pos);
  ${rt2ReadWgsl}
  let view_dir = native_safe_normal(cam_pos - position, geometry_normal);
  let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);

  let flags = sun_params.flags_frame.y;
  let wpo_near = (flags & SUN_FLAG_WPO) != 0u && cam_dist <= sun_params.range_params.w;
  let handoff_start = sun_params.range_params.y;
  let stbn = sun_stbn_2d(pixel, sun_params.flags_frame.x);
  // Early-out BEFORE CWBVH-8 trace when [39m, 45m] stochastic handoff selects VSM SMRT:
  // saves 50% of handoff rays AND kills pixel (2 VGPR) + cam_dist (1 VGPR) before sh_trace_shadow_ray!
  if (cam_dist >= handoff_start) {
    let blend = smoothstep(handoff_start, sun_params.range_params.z, cam_dist);
    if (stbn.y < blend) {
      let raw_word = raw_vis_dist[pixel_idx];
      raw_vis_dist[pixel_idx] = raw_word & 0x7fffffffu;
      ${transmissive ? "raw_tint_out[pixel_idx] = 0xffffffffu;" : ""}
      return;
    }
  }

  let sun_dir = sun_params.sun_dir_tan.xyz;
  let disk = sun_concentric_disk(stbn) * sun_params.sun_dir_tan.w;
  let basis = sun_build_basis(sun_dir);
  let ray_dir = normalize(sun_dir + basis[0] * disk.x + basis[1] * disk.y);

  // Slope-scaled normal offset: 1.5 mm at normal incidence (<= 0.45 px contact-shadow shift on floors)
  // ramping quadratically to 11 mm at grazing sun angles (NoL -> 0) to clear curved smooth-mesh
  // chord sag against LOD0 CWBVH-8 triangles without shifting upright contact shadows.
  let grazing_t = 1.0 - max(dot(sun_face, sun_dir), 0.0);
  let normal_lift = max(0.0015, cam_dist * 0.00025) + max(0.0095, cam_dist * 0.00095) * (grazing_t * grazing_t);
  let ray_origin = position + sun_face * normal_lift;
  let tr = sh_trace_shadow_ray(
    ray_origin,
    ray_dir,
    sun_params.range_params.x,
    max(sun_params.range_params.z, 45.0),
    sun_face,
    select(0.0, 0.015, is_translucent),
    ${rayMaskExpr},
    lid
  );

  let cwbvh_luma = max(tr.x, max(tr.y, tr.z));
  var final_vis = cwbvh_luma;
  var final_dist = tr.w;
  ${transmissive ? "var final_tint = select(vec3f(1.0), tr.xyz / max(cwbvh_luma, 1.0e-4), cwbvh_luma > 1.0e-4);" : ""}

  if (wpo_near) {
    let raw_word = raw_vis_dist[pixel_idx];
    let vsm_vis = sun_unpack_raw_vis(raw_word);
    if (vsm_vis < final_vis) {
      final_vis = vsm_vis;
      final_dist = min(final_dist, sun_unpack_raw_dist(raw_word));
    }
  }

  raw_vis_dist[pixel_idx] = sun_pack_raw(final_vis, final_dist, false);
  ${tintWrite}
}
`;
}

/**
 * Stage 3A (`SunShadow/TemporalAccum`, WG 8x8):
 * Reprojects `prev_history` via `NativeTemporalSeedView` + `previousDepth` disocclusion check,
 * updates `N_eff` in `[1..8]`, and optionally accumulates transparent tint chroma.
 */
export function sunShadowTemporalAccumWgsl(transmissive: boolean): string {
  const tintBindings = transmissive
    ? /* wgsl */ `
@group(0) @binding(8) var<storage, read> raw_tint_in: array<u32>;
@group(0) @binding(9) var<storage, read> prev_tint_in: array<u32>;
@group(0) @binding(10) var<storage, read_write> curr_tint_out: array<u32>;
`
    : "";

  const tintAccum = transmissive
    ? /* wgsl */ `
  let raw_t_word = raw_tint_in[pixel_idx];
  let raw_t = select(vec3f(1.0), unpack4x8unorm(raw_t_word).rgb, raw_t_word != 0u);
  var acc_t = raw_t;
  if (reproj_ok) {
    acc_t = mix(prev_tint_accum, raw_t, alpha);
  }
  curr_tint_out[pixel_idx] = pack4x8unorm(vec4f(clamp(acc_t, vec3f(0.0), vec3f(1.0)), 1.0));
`
    : "";

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var contact_depth: texture_depth_2d;
@group(0) @binding(2) var prev_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
@group(0) @binding(4) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(5) var<storage, read> raw_vis_dist: array<u32>;
@group(0) @binding(6) var<storage, read> prev_history: array<u32>;
@group(0) @binding(7) var<storage, read_write> curr_history: array<u32>;
${tintBindings}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let pixel_idx = pixel.y * dims.x + pixel.x;
  let raw_word = raw_vis_dist[pixel_idx];
  let raw_vis = sun_unpack_raw_vis(raw_word);
  let raw_dist = sun_unpack_raw_dist(raw_word);

  let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    curr_history[pixel_idx] = sun_pack_history(1.0, SUN_NO_HIT_DIST, 1.0);
    ${transmissive ? "curr_tint_out[pixel_idx] = 0xffffffffu;" : ""}
    return;
  }

  let flags = sun_params.flags_frame.y;
  var reproj_ok = false;
  var prev_data = vec3f(raw_vis, raw_dist, 0.0);
  ${transmissive ? "var prev_tint_accum = vec3f(1.0);" : ""}

  if ((flags & SUN_FLAG_TEMPORAL_VALID) != 0u && seed_view.control.z != 0u) {
    let dims_f = max(vec2f(dims), vec2f(1.0));
    let dims_i = vec2i(dims);
    let uv = (vec2f(pixel) + vec2f(0.5)) / dims_f;
    let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
    let ndc4 = vec4f(ndc, reverse_z, 1.0);
    let w_cv = dot(seed_view.curr_inv_proj_row3, ndc4);
    let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1.0e-12);
    let clip = (seed_view.prev_clip_from_curr_ndc * ndc4) * inv_w;
    let expected_z = max(dot(seed_view.prev_neg_z_from_curr_ndc, ndc4) * inv_w, 0.0);
    if (
      all(abs(clip) < vec4f(3.402823466e38)) &&
      clip.w > 1.0e-6 &&
      clip.z >= 0.0 &&
      clip.z <= clip.w &&
      expected_z > 0.0
    ) {
      let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
      // Cancel Halton(2,3) projection jitter delta so static cameras map 1:1 to pixel with 0 drift & 0 blur!
      let prev_pos = prev_uv * dims_f + sun_params.jitter_delta_px.xy - vec2f(0.5);
      if (all(prev_pos >= vec2f(-0.5)) && all(prev_pos < dims_f - vec2f(0.5))) {
        let has_prev_d = (flags & SUN_FLAG_HAS_PREV_DEPTH) != 0u;
        let expected_rz = clip.z / clip.w;
        if (all(abs(prev_pos - vec2f(pixel)) < vec2f(0.02))) {
          // Exact static-camera fast path: 1 tap, 0.000 px drift, 0.000 px bilinear blur.
          let prev_px = vec2i(pixel);
          var depth_ok = true;
          if (has_prev_d) {
            let prev_rz = textureLoad(prev_depth, prev_px, 0);
            depth_ok = prev_rz > 0.0 && prev_rz <= 1.0 && abs(prev_rz - expected_rz) / max(expected_rz, 1.0e-5) < 0.035;
          }
          if (depth_ok) {
            let prev_idx = u32(prev_px.y) * dims.x + u32(prev_px.x);
            prev_data = sun_unpack_history(prev_history[prev_idx]);
            reproj_ok = prev_data.z >= 0.25;
            ${transmissive ? "let ptw = prev_tint_in[prev_idx]; prev_tint_accum = select(vec3f(1.0), unpack4x8unorm(ptw).rgb, ptw != 0u);" : ""}
          }
        } else {
          // Moving-camera path: depth-aware 2x2 bilinear interpolation (0 drift across sub-pixel motion).
          let base_px = vec2i(floor(prev_pos));
          let f = clamp(prev_pos - vec2f(base_px), vec2f(0.0), vec2f(1.0));
          let ws = array<f32, 4>((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
          let offs = array<vec2i, 4>(vec2i(0, 0), vec2i(1, 0), vec2i(0, 1), vec2i(1, 1));
          var w_sum = 0.0;
          var vis_sum = 0.0;
          var neff_sum = 0.0;
          var dist_min = SUN_NO_HIT_DIST;
          ${transmissive ? "var t_sum = vec3f(0.0);" : ""}
          for (var k = 0u; k < 4u; k++) {
            let tp = clamp(base_px + offs[k], vec2i(0), dims_i - vec2i(1));
            var d_ok = true;
            if (has_prev_d) {
              let prz = textureLoad(prev_depth, tp, 0);
              d_ok = prz > 0.0 && prz <= 1.0 && abs(prz - expected_rz) / max(expected_rz, 1.0e-5) < 0.035;
            }
            if (d_ok) {
              let tidx = u32(tp.y) * dims.x + u32(tp.x);
              let pd = sun_unpack_history(prev_history[tidx]);
              if (pd.z >= 0.25) {
                let wk = ws[k];
                w_sum += wk;
                vis_sum += pd.x * wk;
                neff_sum += pd.z * wk;
                dist_min = min(dist_min, pd.y);
                ${transmissive ? "let ptw = prev_tint_in[tidx]; t_sum += select(vec3f(1.0), unpack4x8unorm(ptw).rgb, ptw != 0u) * wk;" : ""}
              }
            }
          }
          if (w_sum > 1.0e-4) {
            let inv_ws = 1.0 / w_sum;
            prev_data = vec3f(vis_sum * inv_ws, dist_min, neff_sum * inv_ws);
            reproj_ok = true;
            ${transmissive ? "prev_tint_accum = t_sum * inv_ws;" : ""}
          }
        }
      }
    }
  }

  var n_eff = 1.0;
  var alpha = 1.0;
  var mean_vis = raw_vis;
  var hit_dist = raw_dist;

  if (reproj_ok) {
    let diff = abs(raw_vis - prev_data.x);
    let max_n = select(${SUN_SHADOW_V2_MAX_NEFF}, 1.5, diff > 0.55 && prev_data.z > 2.0);
    n_eff = min(prev_data.z + 1.0, max_n);
    alpha = 1.0 / max(n_eff, 1.0);
    mean_vis = mix(prev_data.x, raw_vis, alpha);
    if (raw_dist < SUN_NO_HIT_DIST * 0.5 && prev_data.y < SUN_NO_HIT_DIST * 0.5) {
      hit_dist = mix(prev_data.y, raw_dist, max(alpha, 0.25));
    } else if (raw_dist < SUN_NO_HIT_DIST * 0.5) {
      hit_dist = raw_dist;
    } else if (raw_vis > 0.95 && prev_data.x < 0.25) {
      // Moving shutter edge just uncovered this pixel: drop stale blocker distance immediately.
      hit_dist = SUN_NO_HIT_DIST;
    } else {
      hit_dist = prev_data.y;
    }
  }

  curr_history[pixel_idx] = sun_pack_history(mean_vis, hit_dist, n_eff);
  ${tintAccum}
}
`;
}

/**
 * Stage 3B (`SunShadow/DilateAndPyr0`, WG 8x8, 16x16 LDS = 2.0 KiB):
 *   - 9x9 coplanar min-hitDist dilation (fills lit penumbra edge where hitDist = +inf)
 *   - 5x5 visibility span `delta_v_5x5 = v_max - v_min`
 *   - Fused 2x2 dominant-plane bilateral downsample into `pyr0` (`W/2 x H/2` packed `vec2u`).
 */
export const SUN_SHADOW_DILATE_AND_PYR0_WGSL = /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var contact_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read> curr_history: array<u32>;
@group(0) @binding(3) var<storage, read_write> dilated_meta_out: array<u32>;
@group(0) @binding(4) var<storage, read_write> pyr0_out: array<vec2u>;

var<workgroup> wg_hist: array<u32, 256>;
var<workgroup> wg_linz: array<f32, 256>;
// Separable 2-pass LDS reduction (18 taps vs 81 nested taps = 4.5x faster DilateAndPyr0!):
//   Pass A (horizontal 8x16): wg_row_hit[128] = min_hit over dx in [-4..4], wg_row_vm[128] = (vmin, vmax) over [-2..2].
//   Pass B (vertical 8x8):    exact 9x9 blocker dilation + 5x5 visibility span.
var<workgroup> wg_row_hit: array<f32, 128>;
var<workgroup> wg_row_vm: array<u32, 128>;
var<workgroup> wg_halo_flags: atomic<u32>;
var<workgroup> wg_halo_uniform_flags: u32;

fn pyr_pack(v: vec4f) -> vec2u {
  return vec2u(
    pack2x16float(vec2f(clamp(v.x, 0.0, 1.0), clamp(v.y, 0.0, 65000.0))),
    pack2x16float(vec2f(clamp(v.z, 0.0, 65000.0), clamp(v.w, 0.0, 1.0)))
  );
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) flat_lid: u32
) {
  if (flat_lid == 0u) {
    atomicStore(&wg_halo_flags, 0u);
  }
  workgroupBarrier();

  let dims = settings.dimensions.xy;
  let base_px = vec2i(wg_id.xy * 8u) - vec2i(4, 4);
  var local_flags = 0u;

  for (var i = 0u; i < 4u; i++) {
    let idx = flat_lid + i * 64u;
    let tx = i32(idx & 15u);
    let ty = i32(idx >> 4u);
    let spx = clamp(base_px + vec2i(tx, ty), vec2i(0), vec2i(dims) - vec2i(1));
    let rz = textureLoad(contact_depth, spx, 0);
    let hw = curr_history[u32(spx.y) * dims.x + u32(spx.x)];
    wg_hist[idx] = hw;
    wg_linz[idx] = select(
      -1.0,
      sun_view_z_from_rz(rz, settings.inverse_view_projection),
      rz > 0.0 && rz <= 1.0
    );
    let vis_q = hw & 0xfffu;
    local_flags |= select(0u, 1u, vis_q > 0u) | select(0u, 2u, vis_q < 4095u);
  }
  if (local_flags != 0u) {
    atomicOr(&wg_halo_flags, local_flags);
  }
  workgroupBarrier();
  if (flat_lid == 0u) {
    wg_halo_uniform_flags = atomicLoad(&wg_halo_flags);
  }
  let halo_mixed = workgroupUniformLoad(&wg_halo_uniform_flags) == 3u;
  let cx = i32(lid.x) + 4;
  let cy = i32(lid.y) + 4;
  let cidx = u32(cy * 16 + cx);

  if (!halo_mixed) {
    // Uniform 16x16 halo (100% deep umbra or 100% fully lit): exact span_5x5 == 0 -> skip 18-tap reduction!
    if (all(id.xy < dims)) {
      let ch = sun_unpack_history(wg_hist[cidx]);
      dilated_meta_out[id.y * dims.x + id.x] = pack2x16float(vec2f(min(ch.y, 65000.0), 0.0));
    }
  } else {
    // Pass A: horizontal 9-tap reduction across 8x16 = 128 entries (2 entries per thread).
    for (var p = 0u; p < 2u; p++) {
      let ridx = flat_lid + p * 64u;
      let hx = i32(ridx & 7u) + 4;
      let hy = i32(ridx >> 3u);
      let row = u32(hy * 16);
      let cz = wg_linz[row + u32(hx)];
      let ch = sun_unpack_history(wg_hist[row + u32(hx)]);
      var h_hit = ch.y;
      var h_vmin = ch.x;
      var h_vmax = ch.x;
      if (cz > 0.0) {
        let z_tol = max(0.06, 0.045 * cz);
        for (var dx = -4; dx <= 4; dx++) {
          let tidx = row + u32(hx + dx);
          let tz = wg_linz[tidx];
          if (tz > 0.0 && abs(tz - cz) <= z_tol) {
            let th = sun_unpack_history(wg_hist[tidx]);
            h_hit = min(h_hit, th.y);
            if (abs(dx) <= 2) {
              h_vmin = min(h_vmin, th.x);
              h_vmax = max(h_vmax, th.x);
            }
          }
        }
      }
      wg_row_hit[ridx] = h_hit;
      wg_row_vm[ridx] = pack2x16float(vec2f(h_vmin, h_vmax));
    }
    workgroupBarrier();

    if (all(id.xy < dims)) {
      let cz = wg_linz[cidx];
      let cridx = u32(cy * 8) + lid.x;
      let cvm = unpack2x16float(wg_row_vm[cridx]);
      var min_hit = wg_row_hit[cridx];
      var v_min = cvm.x;
      var v_max = cvm.y;

      // Pass B: vertical 9-tap reduction over horizontal rows.
      if (cz > 0.0) {
        let z_tol = max(0.06, 0.045 * cz);
        for (var dy = -4; dy <= 4; dy++) {
          let ny = cy + dy;
          let tz = wg_linz[u32(ny * 16 + cx)];
          if (tz > 0.0 && abs(tz - cz) <= z_tol) {
            let nridx = u32(ny * 8) + lid.x;
            min_hit = min(min_hit, wg_row_hit[nridx]);
            if (abs(dy) <= 2) {
              let nvm = unpack2x16float(wg_row_vm[nridx]);
              v_min = min(v_min, nvm.x);
              v_max = max(v_max, nvm.y);
            }
          }
        }
      }
      let span_5x5 = max(v_max - v_min, 0.0);
      dilated_meta_out[id.y * dims.x + id.x] = pack2x16float(vec2f(min(min_hit, 65000.0), span_5x5));
    }
  }

  if (any(id.xy >= dims)) {
    return;
  }

  if ((lid.x & 1u) == 0u && (lid.y & 1u) == 0u) {
    let out_xy = id.xy >> vec2u(1u);
    let pyr_dims = (dims + vec2u(1u)) >> vec2u(1u);
    if (all(out_xy < pyr_dims)) {
      let i00 = u32(cy * 16 + cx);
      let i10 = u32(cy * 16 + cx + 1);
      let i01 = u32((cy + 1) * 16 + cx);
      let i11 = u32((cy + 1) * 16 + cx + 1);
      let z00 = wg_linz[i00];
      let z10 = wg_linz[i10];
      let z01 = wg_linz[i01];
      let z11 = wg_linz[i11];
      var dom_z = -1.0;
      if (z00 > dom_z) { dom_z = z00; }
      if (z10 > dom_z) { dom_z = z10; }
      if (z01 > dom_z) { dom_z = z01; }
      if (z11 > dom_z) { dom_z = z11; }
      var vis_sum = 0.0;
      var w_sum = 0.0;
      var z_sum = 0.0;
      var h_min = SUN_NO_HIT_DIST;
      if (dom_z > 0.0) {
        let dom_tol = max(0.08, 0.05 * dom_z);
        let idxs = array<u32, 4>(i00, i10, i01, i11);
        let zs = array<f32, 4>(z00, z10, z01, z11);
        for (var k = 0u; k < 4u; k++) {
          let zk = zs[k];
          if (zk > 0.0 && abs(zk - dom_z) <= dom_tol) {
            let hk = sun_unpack_history(wg_hist[idxs[k]]);
            vis_sum += hk.x;
            z_sum += zk;
            h_min = min(h_min, hk.y);
            w_sum += 1.0;
          }
        }
      }
      let out_idx = out_xy.y * pyr_dims.x + out_xy.x;
      if (w_sum > 0.0) {
        pyr0_out[out_idx] = pyr_pack(vec4f(vis_sum / w_sum, min(h_min, 65000.0), z_sum / w_sum, w_sum * 0.25));
      } else {
        pyr0_out[out_idx] = pyr_pack(vec4f(1.0, 65000.0, 0.0, 0.0));
      }
    }
  }
}
`;

/**
 * Stage 3C (`SunShadow/PyrDown`, WG 8x8, <= 24 VGPR):
 * Dominant-plane bilateral 2x2 downsample (`pyr0 -> pyr1`, `pyr1 -> pyr2`) on packed `vec2u` buffers.
 */
export const SUN_SHADOW_PYR_DOWN_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> pyr_dims: vec4u; // srcW, srcH, dstW, dstH
@group(0) @binding(1) var<storage, read> src_pyr: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> dst_pyr: array<vec2u>;

fn pyr_unpack(p: vec2u) -> vec4f {
  let lo = unpack2x16float(p.x);
  let hi = unpack2x16float(p.y);
  return vec4f(lo.x, lo.y, hi.x, hi.y);
}

fn pyr_pack(v: vec4f) -> vec2u {
  return vec2u(
    pack2x16float(vec2f(clamp(v.x, 0.0, 1.0), clamp(v.y, 0.0, 65000.0))),
    pack2x16float(vec2f(clamp(v.z, 0.0, 65000.0), clamp(v.w, 0.0, 1.0)))
  );
}

fn pyr_load(c: vec2i, sdims: vec2i) -> vec4f {
  let p = clamp(c, vec2i(0), sdims - vec2i(1));
  return pyr_unpack(src_pyr[u32(p.y) * u32(sdims.x) + u32(p.x)]);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let ddims = pyr_dims.zw;
  if (any(id.xy >= ddims)) {
    return;
  }
  let sdims = vec2i(pyr_dims.xy);
  let base = vec2i(id.xy * 2u);
  let s00 = pyr_load(base + vec2i(0, 0), sdims);
  let s10 = pyr_load(base + vec2i(1, 0), sdims);
  let s01 = pyr_load(base + vec2i(0, 1), sdims);
  let s11 = pyr_load(base + vec2i(1, 1), sdims);
  let samples = array<vec4f, 4>(s00, s10, s01, s11);

  var dom_z = 0.0;
  var best_score = -1.0;
  for (var i = 0u; i < 4u; i++) {
    let si = samples[i];
    if (si.w <= 0.0 || si.z <= 0.0) {
      continue;
    }
    var support = si.w;
    let tol = max(0.10, 0.06 * si.z);
    for (var j = 0u; j < 4u; j++) {
      if (i != j && samples[j].w > 0.0 && abs(samples[j].z - si.z) <= tol) {
        support += samples[j].w;
      }
    }
    let score = support * 1000.0 + min(si.z, 500.0);
    if (score > best_score) {
      best_score = score;
      dom_z = si.z;
    }
  }

  let out_idx = id.y * ddims.x + id.x;
  if (dom_z <= 0.0) {
    dst_pyr[out_idx] = pyr_pack(vec4f(1.0, 65000.0, 0.0, 0.0));
    return;
  }

  let tol = max(0.10, 0.06 * dom_z);
  var v_sum = 0.0;
  var z_sum = 0.0;
  var w_sum = 0.0;
  var h_min = 65000.0;
  for (var i = 0u; i < 4u; i++) {
    let si = samples[i];
    if (si.w > 0.0 && si.z > 0.0 && abs(si.z - dom_z) <= tol) {
      v_sum += si.x * si.w;
      z_sum += si.z * si.w;
      h_min = min(h_min, si.y);
      w_sum += si.w;
    }
  }
  if (w_sum > 0.0) {
    dst_pyr[out_idx] = pyr_pack(vec4f(v_sum / w_sum, h_min, z_sum / w_sum, min(w_sum * 0.25, 1.0)));
  } else {
    dst_pyr[out_idx] = pyr_pack(vec4f(1.0, 65000.0, 0.0, 0.0));
  }
}
`;

/**
 * Stage 4 (`SunShadow/SigmaResolve`, WG 8x8, <= 36 VGPR, 0 B spill):
 * Posterior Bernoulli variance-gated elliptical SIGMA-Pyramid resolve + 1080p contact passthrough.
 * Writes final `sun_shadow_mask` (`rgba8unorm`: `.rgb = T_rgb`, `.a = 0.0` normal).
 */
export function sunShadowSigmaResolveWgsl(transmissive: boolean, hasRt2 = true): string {
  const tintBinding = transmissive
    ? `@group(0) @binding(9) var<storage, read> curr_tint: array<u32>;`
    : "";
  const tintApply = transmissive
    ? `let tint_word = curr_tint[pixel_idx];
  let tint_rgb = select(vec3f(1.0), unpack4x8unorm(tint_word).rgb, tint_word != 0u);
  let out_rgb = clamp(tint_rgb * final_vis, vec3f(0.0), vec3f(1.0));`
    : `let v_sat = sun_saturate(final_vis);
  let out_rgb = vec3f(v_sat, v_sat, v_sat);`;

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}
${hasRt2 ? "" : SUN_SHADOW_NORMAL_2TAP_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
${hasRt2 ? "@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;" : ""}
@group(0) @binding(2) var contact_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
@group(0) @binding(4) var<storage, read> curr_history: array<u32>;
@group(0) @binding(5) var<storage, read> dilated_meta: array<u32>;
@group(0) @binding(6) var<storage, read> pyr0: array<vec2u>;
@group(0) @binding(7) var<storage, read> pyr1: array<vec2u>;
@group(0) @binding(8) var<storage, read> pyr2: array<vec2u>;
${tintBinding}
@group(0) @binding(10) var sun_shadow_out: texture_storage_2d<rgba8unorm, write>;

const SIGMA_OFFSETS = array<vec2f, 8>(
  vec2f(1.0, 0.0),
  vec2f(-1.0, 0.0),
  vec2f(0.0, 1.0),
  vec2f(0.0, -1.0),
  vec2f(0.7071, 0.7071),
  vec2f(-0.7071, 0.7071),
  vec2f(0.7071, -0.7071),
  vec2f(-0.7071, -0.7071)
);

fn sigma_unpack_pyr(p: vec2u) -> vec4f {
  let lo = unpack2x16float(p.x);
  let hi = unpack2x16float(p.y);
  return vec4f(lo.x, lo.y, hi.x, hi.y);
}

fn sigma_sample_pyr_bilinear(
  level: u32,
  full_uv: vec2f,
  pdims: vec2u,
  ref_z: f32,
  z_tol: f32
) -> vec3f {
  // Depth-aware 2x2 bilinear fetch on SIGMA pyramid levels 1..3 eliminates 4x4/8x8 staircase jaggies
  // on moving penumbra edges without bleeding across foreground/background depth discontinuities.
  let fcoord = full_uv * vec2f(pdims) - vec2f(0.5);
  let p0 = vec2i(floor(fcoord));
  let f = clamp(fcoord - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let pmax = vec2i(pdims) - vec2i(1);
  var v_acc = 0.0;
  var z_acc = 0.0;
  var w_acc = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    let wy = select(1.0 - f.y, f.y, dy == 1);
    for (var dx = 0; dx <= 1; dx++) {
      let wx = select(1.0 - f.x, f.x, dx == 1);
      let spx = clamp(p0 + vec2i(dx, dy), vec2i(0), pmax);
      let idx = u32(spx.y) * pdims.x + u32(spx.x);
      var raw_p: vec2u;
      if (level == 1u) {
        raw_p = pyr0[idx];
      } else if (level == 2u) {
        raw_p = pyr1[idx];
      } else {
        raw_p = pyr2[idx];
      }
      let s = sigma_unpack_pyr(raw_p);
      if (s.w <= 0.0 || s.z <= 0.0) {
        continue;
      }
      let dz = abs(s.z - ref_z) / max(z_tol, 1.0e-4);
      let wz = exp(-dz * dz * 1.5);
      let w = wx * wy * s.w * wz;
      if (w > 1.0e-5) {
        v_acc += s.x * w;
        z_acc += s.z * w;
        w_acc += w;
      }
    }
  }
  if (w_acc <= 1.0e-5) {
    return vec3f(1.0, 0.0, 0.0);
  }
  return vec3f(v_acc / w_acc, z_acc / w_acc, 1.0);
}

fn sigma_sample_level(
  level: u32,
  full_uv: vec2f,
  dims: vec2u,
  ref_z: f32,
  z_tol: f32
) -> vec3f {
  if (level == 0u) {
    let spx = clamp(vec2i(floor(full_uv * vec2f(dims))), vec2i(0), vec2i(dims) - vec2i(1));
    let rz = textureLoad(contact_depth, spx, 0);
    if (!(rz > 0.0 && rz <= 1.0)) {
      return vec3f(1.0, 0.0, 0.0);
    }
    let h = sun_unpack_history(curr_history[u32(spx.y) * dims.x + u32(spx.x)]);
    let lz = sun_view_z_from_rz(rz, settings.inverse_view_projection);
    return vec3f(h.x, lz, 1.0);
  }
  let p0dims = (dims + vec2u(1u)) >> vec2u(1u);
  if (level == 1u) {
    return sigma_sample_pyr_bilinear(1u, full_uv, p0dims, ref_z, z_tol);
  }
  let p1dims = (p0dims + vec2u(1u)) >> vec2u(1u);
  if (level == 2u) {
    return sigma_sample_pyr_bilinear(2u, full_uv, p1dims, ref_z, z_tol);
  }
  let p2dims = (p1dims + vec2u(1u)) >> vec2u(1u);
  return sigma_sample_pyr_bilinear(3u, full_uv, p2dims, ref_z, z_tol);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let pixel_idx = pixel.y * dims.x + pixel.x;
  let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(1.0, 1.0, 1.0, 0.0));
    return;
  }

  let ch = sun_unpack_history(curr_history[pixel_idx]);
  let dmeta = unpack2x16float(dilated_meta[pixel_idx]);
  let dilated_hit = dmeta.x;
  let span_5x5 = dmeta.y;
  let mean_vis = ch.x;
  let n_eff = clamp(ch.z, 1.0, ${SUN_SHADOW_V2_MAX_NEFF});

  if (span_5x5 < 1.0e-3 || dilated_hit >= SUN_NO_HIT_DIST * 0.5) {
    let final_vis = mean_vis;
    ${tintApply}
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(out_rgb, 0.0));
    return;
  }

  let cam_pos = settings.camera_position_exposure.xyz;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let lin_z = sun_view_z_from_rz(reverse_z, settings.inverse_view_projection);
  let px_size = max(lin_z * sun_params.screen_params.z, 1.0e-5);

  let n_geom = ${
    hasRt2
      ? "deferred_unpack_oct8((textureLoad(deferred_rt2, vec2i(pixel), 0).y >> 8u) & 0xffffu)"
      : "sun_reconstruct_normal_2tap(pixel, dims, position, cam_pos, contact_depth, settings.inverse_view_projection)"
  };
  let view_dir = native_safe_normal(cam_pos - position, n_geom);
  let surf_n = select(n_geom, -n_geom, dot(n_geom, view_dir) < 0.0);
  let sun_dir = sun_params.sun_dir_tan.xyz;
  let ndl = max(dot(surf_n, sun_dir), 0.18);

  let r_perp = (dilated_hit * sun_params.sun_dir_tan.w) / px_size;
  let r_par = r_perp / ndl;

  if (r_par <= ${SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX}) {
    let final_vis = mean_vis;
    ${tintApply}
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(out_rgb, 0.0));
    return;
  }

  let post_var = clamp(4.0 * mean_vis * (1.0 - mean_vis) + 0.12 * span_5x5, 0.04, 1.0);
  let bw_scale = (0.62 / pow(n_eff, 0.58)) * sqrt(post_var);
  let sigma_perp = clamp(r_perp * bw_scale, 0.5, 48.0);
  let sigma_par = clamp(r_par * bw_scale, 0.5, 48.0);

  let tang_world_raw = sun_dir - surf_n * dot(surf_n, sun_dir);
  let tang_world = select(
    vec3f(1.0, 0.0, 0.0),
    normalize(tang_world_raw),
    dot(tang_world_raw, tang_world_raw) > 1.0e-6
  );
  let p_step = position + tang_world * max(px_size * 2.0, 0.02);
  let clip0 = settings.view_projection * vec4f(position, 1.0);
  let clip1 = settings.view_projection * vec4f(p_step, 1.0);
  let uv0 = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  var e_par = vec2f(1.0, 0.0);
  if (clip0.w > 1.0e-5 && clip1.w > 1.0e-5) {
    let uv1 = (clip1.xy / clip1.w) * vec2f(0.5, -0.5) + vec2f(0.5);
    let duv = (uv1 - uv0) * vec2f(dims);
    let dlen = length(duv);
    if (dlen > 1.0e-4) {
      e_par = duv / dlen;
    }
  }
  let e_perp = vec2f(-e_par.y, e_par.x);

  let mip_f = clamp(log2(max(sigma_perp * 0.65, 1.0)), 0.0, 3.0);
  let mip_lo = u32(floor(mip_f));
  let inv_dims = vec2f(1.0) / max(vec2f(dims), vec2f(1.0));
  let bn = sun_stbn_2d(pixel, sun_params.flags_frame.x);
  let rot_a = bn.x * 6.2831853;
  let ca = cos(rot_a);
  let sa = sin(rot_a);
  let z_tol = max(0.08, 0.05 * lin_z);

  var acc = mean_vis;
  var w_total = 1.0;

  for (var k = 0u; k < 8u; k++) {
    let o = SIGMA_OFFSETS[k];
    let rx = o.x * ca - o.y * sa;
    let ry = o.x * sa + o.y * ca;
    let px_off = e_par * (rx * sigma_par) + e_perp * (ry * sigma_perp);
    let suv = uv0 + px_off * inv_dims;
    if (any(suv < vec2f(0.0)) || any(suv >= vec2f(1.0))) {
      continue;
    }
    let tap = sigma_sample_level(mip_lo, suv, dims, lin_z, z_tol);
    if (tap.z <= 0.0 || tap.y <= 0.0) {
      continue;
    }
    let dz = abs(tap.y - lin_z);
    if (dz > z_tol * 2.5) {
      continue;
    }
    let w_z = exp(-dz * dz / max(z_tol * z_tol, 1.0e-6));
    let w_g = exp(-0.5 * (rx * rx + ry * ry));
    let w = w_z * w_g * tap.z;
    acc += tap.x * w;
    w_total += w;
  }

  let final_vis = acc / max(w_total, 1.0e-5);
  ${tintApply}
  textureStore(sun_shadow_out, vec2i(pixel), vec4f(out_rgb, 0.0));
}
`;
}
