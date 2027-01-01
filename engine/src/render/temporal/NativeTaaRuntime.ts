import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { abortCaptureTaps, captureTapArmed, commitCaptureTaps, recordCaptureTap } from "../../devtools/CaptureTaps.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import {
  NATIVE_TEMPORAL_GROUND_COVER_SENTINEL,
  NATIVE_TEMPORAL_HASHED_COVERAGE_BIT,
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_VIEW_BYTES,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  NATIVE_TEMPORAL_SKY_SENTINEL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../../gpu/FinalPixelAbi.js";
import {
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_RECORD_WGSL
} from "../../gpu/GpuInstanceAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { fsr3JitterPhaseCount } from "../TemporalJitterController.js";
import { NATIVE_TSR_EDGE_RCAS_WGSL } from "../../shaders/post/dual_gated_rcas.js";
import { REC2020_GAMUT_PROJECT_WGSL } from "../../shaders/working_color.js";
import type { NativeTemporalSeed, NativeTemporalSeedGraphBinder } from "./NativeTemporalSeed.js";

export { NATIVE_TSR_EDGE_RCAS_WGSL };

/**
 * 104 × 4 B = 416 B (16-byte aligned):
 *   - Words  0..31  (128 B): core temporal parameters + M6 ablation/state flags
 *   - Words 32..35  ( 16 B): `snap_epochs` (4 ring slot epoch IDs `1..255`, `0` = empty)
 *   - Words 36..39  ( 16 B): `snap_meta` (`curr_write_epoch, newest_slot, snap_width, snap_height`)
 *   - Words 40..103 (256 B): `snap_clip_from_curr_ndc[4]` (`snapViewProj[slot] * currInvViewProj`, Float64-composed)
 */
export const NATIVE_TAA_UNIFORM_BYTES = 416;
const EDGE_RCAS_UNIFORM_BYTES = 16;

const FLAG_T2_PASSTHROUGH = 1 << 0;
const FLAG_REVERT_UNIFIED = 1 << 1;
const FLAG_REVERT_RESURRECTION = 1 << 2;
const FLAG_REVERT_OPTICAL_VMOTION = 1 << 3;
const FLAG_HAS_RESURRECTION = 1 << 4;
const FLAG_RESURRECT_LINEAR = 1 << 5;
const FLAG_HAS_SCENE_LUMA_STATS = 1 << 6;
const FLAG_CAMERA_STATIC = 1 << 7;
const FLAG_HAS_HASHED_COVERAGE = 1 << 8;

const TAA_EXT_DISPATCH_X_STRIDE = 32768;
const TAA_EXT_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0]);

/** History Resurrection snapshot cadence (M6 §2.2: every K = 6 frames, plus early warmup at frame 3). */
const RESURRECTION_CADENCE_FRAMES = 6;
const RESURRECTION_WARMUP_FRAME = 3;
const RESURRECTION_SLOTS = 4;

export interface NativeTaaFrameInput {
  readonly width: number;
  readonly height: number;
  /** Output domain width (defaults to `width` for 1:1 2-Pass fused; `> width` activates 3-Pass Native TSR v2). */
  readonly outputWidth?: number;
  /** Output domain height (defaults to `height` for 1:1 2-Pass fused; `> height` activates 3-Pass Native TSR v2). */
  readonly outputHeight?: number;
  readonly jitter: readonly [number, number];
  readonly reset: boolean;
  readonly inlineClassify: boolean;
  readonly hasTransparentReceiver?: boolean;
  readonly hasTransparencyMask?: boolean;
  /** Explicit previous-depth availability for R10 disocclusion (defaults to `true` when omitted for legacy callers). */
  readonly hasPreviousDepth?: boolean;
  /** True when the scene has hashed alpha-tested geometry that can emit hashed-coverage pixels (defaults to `true`). */
  readonly hasHashedCoverage?: boolean;
  /** True when M4 reflection or merged M4+M5 optical virtual motion texture is bound. */
  readonly hasReflectionVirtualMotion?: boolean;
  /** Optional current unjittered ViewProjection (column-major 16 floats) for exact History Resurrection projection. */
  readonly unjitteredViewProj?: Float32Array | readonly number[] | null;
  /** Optional truly unjittered camera ViewProjection (without Halton jitter) for exact static-camera detection. */
  readonly cameraUnjitteredViewProj?: Float32Array | readonly number[] | null;
  /** Optional current inverse unjittered ViewProjection (column-major 16 floats) for History Resurrection projection. */
  readonly inverseViewProj?: Float32Array | readonly number[] | null;
  readonly historyReadIndex?: 0 | 1;
}

export interface NativeTaaGraphInput {
  readonly color: ResourceId;
  readonly depth: ResourceId;
  /** Previous frame reverse-Z depth32float texture for perspective-adaptive same-owner disocclusion (R10). */
  readonly previousDepth?: ResourceId | null;
  readonly seed: ResourceId;
  readonly response?: ResourceId;
  readonly identity?: ResourceId;
  readonly previousIdentity?: ResourceId;
  readonly seedView?: ResourceId;
  readonly instanceRevs?: ResourceId;
  readonly sourceInstances?: ResourceId;
  readonly reactiveMask?: ResourceId | null;
  readonly transparencyMask?: ResourceId | null;
  readonly transparentReceiver?: ResourceId;
  /** Optional HybridReflectionsRuntime FrameGraph state dependency providing R9/R4 virtualMotion (0 B when off). */
  readonly reflectionState?: ResourceId;
  /** Optional merged M4+M5 optical virtual motion texture (`SolidGlassRefractionPass`, 0 B when no refractive glass). */
  readonly opticalVirtualMotion?: ResourceId | null;
  /** Optional runtime predicate returning true only when `opticalVirtualMotion` was populated this frame. */
  readonly isOpticalVirtualMotionPopulated?: () => boolean;
  readonly preExposure: ResourceId;
  readonly priorExposure: ResourceId;
  readonly width: number;
  readonly height: number;
  readonly outputWidth?: number;
  readonly outputHeight?: number;
  readonly inlineClassify: boolean;
  readonly temporalSeed?: NativeTemporalSeed;
  readonly bindSeed?: NativeTemporalSeedGraphBinder;
}

export interface NativeTsrEdgeRcasGraphInput {
  readonly inputHdr: ResourceId;
  readonly preExposure: ResourceId;
  readonly width: number;
  readonly height: number;
  readonly strength?: number;
  readonly resolveStrength?: () => number;
  readonly usePreExposure?: boolean;
}

interface NativeTaaHistoryPair {
  readonly width: number;
  readonly height: number;
  readonly color: readonly [GPUTexture, GPUTexture];
}

/**
 * Unified TSR + 1:1 auxiliary histories (strictly <= 24 MiB at 1920x1080 for BOTH 0.67x and 1.0x;
 * strictly 0 B in bypass via `releaseHistory()`):
 *   - `luma`:        `rgba8unorm` at `ceil(in/2)` (4-frame log-luma ring; 1.78 MiB @ 0.67x, 3.96 MiB @ 1.0x)
 *   - `rawLuma`:     `r16float` at `in` (<1.0x, 3.56 MiB) or `ceil(in/2)` (1:1, 1.98 MiB)
 *   - `blockMemory`: `rgba32uint` at `ceil(in/4)` (8-frame f16 log-luma ring; 1.78 MiB @ 0.67x, 3.96 MiB @ 1.0x)
 *   - `convergence`: `rg8unorm` at `output` (`R = C_t` Jacobian-diluted density, `G = S_t` Halton stability; 7.91 MiB)
 *   - `resurrect`:   `storage buffer` `array<u32>` 3 words/px at `0.5x` output (`rgb9e5, id, f16(z)|ct8|epoch8`; 5.93 MiB)
 * Total @ 1080p: 20.97 MiB (0.67x) / 23.75 MiB (1.0x) — both strictly <= 24 MiB!
 */
interface NativeTsrHistorySet {
  readonly upscale: boolean;
  readonly renderWidth: number;
  readonly renderHeight: number;
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly rawLumaWidth: number;
  readonly rawLumaHeight: number;
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly snapWidth: number;
  readonly snapHeight: number;
  readonly luma: readonly [GPUTexture, GPUTexture];
  readonly rawLuma: readonly [GPUTexture, GPUTexture];
  readonly blockMemory: readonly [GPUTexture, GPUTexture];
  readonly convergence: readonly [GPUTexture, GPUTexture];
  readonly resurrectBuffer: GPUBuffer;
  readonly resurrectBytes: number;
}

interface NativeTaaCheckpoint {
  readonly histories: NativeTaaHistoryPair | null;
  readonly tsrHistories: NativeTsrHistorySet | null;
  readonly renderSize: readonly [number, number];
  readonly size: readonly [number, number];
  readonly index: 0 | 1;
  readonly generation: number;
  readonly frameIndex: number;
  readonly jitter: readonly [number, number];
  readonly valid: boolean;
  readonly snapEpochCounter: number;
  readonly snapNewestSlot: number;
  readonly snapSlotEpochs: readonly number[];
  readonly snapViewProjs: readonly (Float64Array | null)[];
  readonly lastCommittedViewProj: Float32Array | null;
}

function mulMat4F64ToF32(
  a: Float64Array | Float32Array | readonly number[],
  b: Float64Array | Float32Array | readonly number[],
  out: Float32Array,
  outOffset: number
): void {
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4 + 0]!;
    const b1 = b[c * 4 + 1]!;
    const b2 = b[c * 4 + 2]!;
    const b3 = b[c * 4 + 3]!;
    out[outOffset + c * 4 + 0] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[outOffset + c * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[outOffset + c * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[outOffset + c * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
}

function writeIdentityMat4(out: Float32Array, outOffset: number): void {
  out.fill(0, outOffset, outOffset + 16);
  out[outOffset + 0] = 1;
  out[outOffset + 5] = 1;
  out[outOffset + 10] = 1;
  out[outOffset + 15] = 1;
}

const TEMPORAL_SHARED_MATH_WGSL = /* wgsl */ `
struct NativeTaaUniforms {
  resolution: vec2u,             // internal render resolution
  inv_resolution: vec2f,         // 1.0 / internal render resolution
  output_resolution: vec2u,      // output display resolution
  inv_output_resolution: vec2f,
  downscale_factor: vec2f,       // vec2f(resolution) / vec2f(output_resolution)
  jitter_offset: vec2f,
  jitter_delta_uv: vec2f,
  base_blend_alpha: f32,
  variance_gamma: f32,
  history_valid: u32,
  inline_classify: u32,
  has_transparent_receiver: u32,
  has_transparency_mask: u32,
  foliage_gamma_max: f32,
  avg_lanczos_scale: f32,
  reserved0: f32,                // 1.0 when revert.taa-shadow-shift-unlock is armed
  half_viewport_width: f32,      // length(vec2f(resolution) * 0.5)
  knee_k: f32,                   // piecewise-linear knee threshold (strictly linear on [0, K])
  jitter_phase_count: f32,       // fsr3JitterPhaseCount(renderWidth, outputWidth)
  frame_ring_slot: u32,          // frameIndex % 8u for 8-frame f16 block memory ring
  has_previous_depth: u32,       // 1u when valid previousDepth is bound
  previous_jitter_offset: vec2f, // previous frame raster pixel jitter offset
  has_reflection_vmotion: u32,   // 1u when M4 reflection or merged M4+M5 optical virtual motion is bound
  flags: u32,                    // M6 control & revert flags
  snap_epochs: vec4u,            // valid epoch IDs (1..255) for the 4 resurrection ring slots (0 = empty)
  snap_meta: vec4u,              // (curr_write_epoch, newest_slot_idx, snap_width, snap_height)
  snap_clip_from_curr_ndc: array<mat4x4f, 4>,
}

const FLAG_T2_PASSTHROUGH: u32 = ${FLAG_T2_PASSTHROUGH}u;
const FLAG_REVERT_UNIFIED: u32 = ${FLAG_REVERT_UNIFIED}u;
const FLAG_REVERT_RESURRECTION: u32 = ${FLAG_REVERT_RESURRECTION}u;
const FLAG_REVERT_OPTICAL_VMOTION: u32 = ${FLAG_REVERT_OPTICAL_VMOTION}u;
const FLAG_HAS_RESURRECTION: u32 = ${FLAG_HAS_RESURRECTION}u;
const FLAG_RESURRECT_LINEAR: u32 = ${FLAG_RESURRECT_LINEAR}u;
const FLAG_HAS_SCENE_LUMA_STATS: u32 = ${FLAG_HAS_SCENE_LUMA_STATS}u;
const FLAG_CAMERA_STATIC: u32 = ${FLAG_CAMERA_STATIC}u;
const FLAG_HAS_HASHED_COVERAGE: u32 = ${FLAG_HAS_HASHED_COVERAGE}u;

const FP16_MAX_SAFE: f32 = 65504.0;
const LUMA_LOG_MIN: f32 = -10.0;
const LUMA_LOG_SPAN: f32 = 26.0;

fn max3(v: vec3f) -> f32 {
  return max(v.x, max(v.y, v.z));
}

// Piecewise-linear + C1 logarithmic knee compression (Q12 zero midtone darkening + R12 full 65504 HDR).
fn knee_tonemap(rgb: vec3f, k_in: f32) -> vec3f {
  let clean = clamp(rgb, vec3f(0.0), vec3f(FP16_MAX_SAFE));
  let m = max3(clean);
  let k = max(k_in, 1.0);
  if (m <= k) {
    return clean;
  }
  let over = m - k;
  let mapped_m = k + k * log(1.0 + over / k);
  return clean * (mapped_m / max(m, 1e-6));
}

fn knee_untonemap(mapped: vec3f, k_in: f32) -> vec3f {
  let clean = max(mapped, vec3f(0.0));
  let y = max3(clean);
  let k = max(k_in, 1.0);
  if (y <= k) {
    return clamp(clean, vec3f(0.0), vec3f(FP16_MAX_SAFE));
  }
  let max_log_arg = log(1.0 + (FP16_MAX_SAFE - k) / k);
  let t = min((y - k) / k, max_log_arg);
  let m = k + k * (exp(t) - 1.0);
  return clamp(clean * (m / max(y, 1e-6)), vec3f(0.0), vec3f(FP16_MAX_SAFE));
}

fn knee_blend_rgb(hist_rgb: vec3f, curr_rgb: vec3f, alpha: f32, k_in: f32) -> vec3f {
  let k = max(k_in, 1.0);
  if (max(max3(hist_rgb), max3(curr_rgb)) <= k && all(hist_rgb >= vec3f(0.0)) && all(curr_rgb >= vec3f(0.0))) {
    return mix(hist_rgb, curr_rgb, alpha);
  }
  let hist_k = knee_tonemap(hist_rgb, k);
  let curr_k = knee_tonemap(curr_rgb, k);
  return knee_untonemap(mix(hist_k, curr_k, alpha), k);
}

${REC2020_GAMUT_PROJECT_WGSL}

fn rgb_to_ycocg(rgb: vec3f) -> vec3f {
  let y = dot(rgb, vec3f(0.25, 0.5, 0.25));
  let co = dot(rgb, vec3f(0.5, 0.0, -0.5));
  let cg = dot(rgb, vec3f(-0.25, 0.5, -0.25));
  return vec3f(y, co, cg);
}

fn ycocg_to_rgb(ycocg: vec3f) -> vec3f {
  let y = ycocg.x;
  let co = ycocg.y;
  let cg = ycocg.z;
  return vec3f(y + co - cg, y + cg, y - co - cg);
}

fn min_divided_by_max(a: f32, b: f32, fallback: f32) -> f32 {
  let hi = max(a, b);
  if (hi > 1e-7) {
    return min(a, b) / hi;
  }
  return fallback;
}

// FidelityFX SDK 1.1.4 (c6efa6bf, MIT) Lanczos2ApproxSq(x^2)
fn lanczos2_approx_sq(x2_in: f32) -> f32 {
  let x = min(x2_in, 4.0);
  let a = 0.4 * x - 1.0;
  let b = 0.25 * x - 1.0;
  return (1.5625 * a * a - 0.5625) * (b * b);
}

fn inside_unit_uv(uv: vec2f) -> bool {
  return all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0));
}

fn sanitize_hdr(raw_hdr: vec3f) -> vec3f {
  return select(
    vec3f(0.0),
    clamp(raw_hdr, vec3f(0.0), vec3f(FP16_MAX_SAFE)),
    all(abs(raw_hdr) <= vec3f(3.402823e38))
  );
}

// Branchless IEEE-754 FP16 round-to-nearest-even prior to rgba16float textureStore.
// Eliminates NVIDIA/D3D12 hardware RTZ truncation darkening (-0.55%..-0.70% EMA drift on textured/jittered signals)
// while remaining bit-exact on GPUs that already round-to-nearest-even.
fn round_f16_rne_rgb(rgb: vec3f) -> vec3f {
  let c = clamp(rgb, vec3f(0.0), vec3f(FP16_MAX_SAFE));
  let u = bitcast<vec3u>(c);
  let r = (u + vec3u(0x0fffu) + ((u >> vec3u(13u)) & vec3u(1u))) & vec3u(0xffffe000u);
  return select(min(bitcast<vec3f>(r), vec3f(FP16_MAX_SAFE)), c, c < vec3f(6.103515625e-5));
}

// Compact RGB9E5 physical linear HDR codec for 0.5x History Resurrection storage buffer (4 B/px, 31 stops).
fn pack_rgb9e5(rgb_in: vec3f) -> u32 {
  let rgb = clamp(rgb_in, vec3f(0.0), vec3f(65408.0));
  let max_c = max3(rgb);
  if (!(max_c > 1e-8)) {
    return 0u;
  }
  let exp_shared = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  let denom = exp2(f32(exp_shared - 24));
  let max_s = floor(max_c / denom + 0.5);
  var e = exp_shared;
  if (max_s >= 512.0 && e < 31) {
    e += 1;
  }
  let inv_d = exp2(f32(24 - e));
  let r = min(u32(floor(rgb.x * inv_d + 0.5)), 511u);
  let g = min(u32(floor(rgb.y * inv_d + 0.5)), 511u);
  let b = min(u32(floor(rgb.z * inv_d + 0.5)), 511u);
  return r | (g << 9u) | (b << 18u) | (u32(e) << 27u);
}

fn unpack_rgb9e5(bits: u32) -> vec3f {
  if (bits == 0u) {
    return vec3f(0.0);
  }
  let r = f32(bits & 511u);
  let g = f32((bits >> 9u) & 511u);
  let b = f32((bits >> 18u) & 511u);
  let e = i32((bits >> 27u) & 31u);
  let scale = exp2(f32(e - 24));
  return vec3f(r, g, b) * scale;
}

fn pack_resurrect_meta(linear_z: f32, ct: f32, epoch_u8: u32) -> u32 {
  let z_lo = pack2x16float(vec2f(clamp(linear_z, 0.0, FP16_MAX_SAFE), 0.0)) & 0xffffu;
  let ct_u8 = min(u32(round(clamp(ct, 0.0, 1.0) * 255.0)), 255u);
  return z_lo | (ct_u8 << 16u) | ((epoch_u8 & 0xffu) << 24u);
}

fn unpack_resurrect_z(meta_word: u32) -> f32 {
  return unpack2x16float(meta_word & 0xffffu).x;
}

fn unpack_resurrect_ct(meta_word: u32) -> f32 {
  return f32((meta_word >> 16u) & 0xffu) * (1.0 / 255.0);
}

fn unpack_resurrect_epoch(meta_word: u32) -> u32 {
  return (meta_word >> 24u) & 0xffu;
}

fn encode_log_luma_u8(phys_luma: f32) -> f32 {
  let lg = clamp(log2(max(phys_luma, 1e-4)), LUMA_LOG_MIN, LUMA_LOG_MIN + LUMA_LOG_SPAN);
  // Reserve 0.0 for empty slot; valid values occupy [1/255, 1.0].
  return clamp((lg - LUMA_LOG_MIN) * (1.0 / LUMA_LOG_SPAN) * (254.0 / 255.0) + (1.0 / 255.0), 1.0 / 255.0, 1.0);
}

fn decode_log_luma_u8(u: f32) -> f32 {
  let norm = clamp((u - (1.0 / 255.0)) * (255.0 / 254.0), 0.0, 1.0);
  return LUMA_LOG_MIN + norm * LUMA_LOG_SPAN;
}

fn epoch_age_u8(curr_ep: u32, old_ep: u32) -> u32 {
  if (old_ep == 0u || curr_ep == 0u) {
    return 255u;
  }
  // Epochs cycle 1..255 (period 255, skipping 0).
  return select((curr_ep + 255u - old_ep), (curr_ep - old_ep), curr_ep >= old_ep);
}
`;

// Shared 4-tap perspective-adaptive depth disocclusion (R10) + view-Z decoder.
const DEPTH_DISOCCLUSION_HELPER_WGSL = /* wgsl */ `
fn previous_view_depth_from_ndc(d: f32) -> f32 {
  let p22 = seed_view.previous_projection[2].z;
  let p32 = seed_view.previous_projection[3].z;
  let denom = d + p22;
  if (!(d > 0.0) || !(denom > 1e-7) || !(p32 > 0.0)) {
    return 1e9;
  }
  return p32 / denom;
}

fn compute_depth_disocclusion(
  curr_uv: vec2f,
  jittered_motion: vec2f,
  expected_depth: f32,
  check_static_solid_wake: bool
) -> f32 {
  if (
    params.has_previous_depth == 0u ||
    params.history_valid == 0u ||
    !(expected_depth > 0.0) ||
    abs(seed_view.previous_projection[2].w + 1.0) > 0.01 ||
    !(seed_view.previous_projection[3].z > 0.0)
  ) {
    return 0.0;
  }
  let prev_uv = curr_uv - jittered_motion;
  if (!inside_unit_uv(prev_uv)) {
    return 1.0;
  }
  let res_f = vec2f(params.resolution);
  let res_i = vec2i(params.resolution);
  let sample_pos = prev_uv * res_f - vec2f(0.5);
  let base = vec2i(floor(sample_pos));
  let frac = fract(sample_pos);
  let offsets = array<vec2i, 4>(
    vec2i(0, 0),
    vec2i(1, 0),
    vec2i(0, 1),
    vec2i(1, 1)
  );
  let weights = array<f32, 4>(
    (1.0 - frac.x) * (1.0 - frac.y),
    frac.x * (1.0 - frac.y),
    (1.0 - frac.x) * frac.y,
    frac.x * frac.y
  );
  var disocclusion = 0.0;
  var weight_sum = 0.0;
  var potential = true;
  for (var i = 0; i < 4 && potential; i++) {
    let w = weights[i];
    if (w > 0.00061) {
      let coord = clamp(base + offsets[i], vec2i(0), res_i - vec2i(1));
      let prev_ndc = textureLoad(previous_depth, coord, 0);
      let prev_view_z = previous_view_depth_from_ndc(prev_ndc);
      let depth_diff = expected_depth - prev_view_z;
      potential = potential && depth_diff > 1.175494351e-38;
      if (potential) {
        let depth_threshold = max(expected_depth, prev_view_z);
        let required_separation = 1.37e-5 * params.half_viewport_width * depth_threshold;
        disocclusion += clamp(required_separation / depth_diff, 0.0, 1.0) * w;
        weight_sum += w;
      }
    }
  }
  if (potential && weight_sum > 0.0) {
    return clamp(1.0 - disocclusion / weight_sum, 0.0, 1.0);
  }
  return 0.0;
}
`;

// M6 §2.1 & §2.5: Hot 5-tap hardware bilinear exact-linear-reproducing sharpened cubic (beta = 0.80):
// - Partition of unity (sum w_i == 1) + exact linear reproduction (-w0 + w2 + 2*w3 == f, 0.000000 bias)
// - Non-negative inner weights (w1, w2 >= 0 -> bilinear offset w2/w12 in [0, 1]) + H(1.5) = 1.0037
// - Algebraic lo_rgb/hi_rgb directional anti-ringing clamp (-6 VGPRs vs separate peak_m/trough_m)
// - Pure vec4f return (zero cold tangent/span registers carried across Stage 2's 9-tap LDS loop).
const HISTORY_SAMPLE_CATMULL_ROM_5TAP_WGSL = /* wgsl */ `
fn sample_history_catmull_rom_5tap(uv: vec2f, delta_pre_exposure: f32) -> vec4f {
  let size = vec2i(params.output_resolution);
  let size_f = vec2f(params.output_resolution);
  let inv_size = params.inv_output_resolution;
  let sample_pos = uv * size_f - vec2f(0.5);
  let nearest = round(sample_pos);
  if (all(abs(sample_pos - nearest) < vec2f(2e-3))) {
    let exact = clamp(vec2i(nearest), vec2i(0), size - vec2i(1));
    let raw_s = textureLoad(previous_history, exact, 0);
    let exact_rgb = sanitize_hdr(raw_s.rgb * delta_pre_exposure);
    return vec4f(exact_rgb, clamp(raw_s.a, 0.0, 2.0));
  }
  let floor_p = floor(sample_pos);
  let tc = floor_p + vec2f(0.5);
  let f = sample_pos - floor_p;
  let omf = vec2f(1.0) - f;

  let w0 = -0.80 * f * omf * omf;
  let w3 = -0.80 * f * f * omf;
  let w2 = f + w0 - 2.0 * w3;
  let w1 = omf - 2.0 * w0 + w3;

  let w12 = w1 + w2;
  let uv_lo = inv_size * 0.5;
  let uv_hi = vec2f(1.0) - uv_lo;
  let tc12 = clamp((tc + w2 / max(w12, vec2f(1e-5))) * inv_size, uv_lo, uv_hi);
  let tc0 = clamp((tc - vec2f(1.0)) * inv_size, uv_lo, uv_hi);
  let tc3 = clamp((tc + vec2f(2.0)) * inv_size, uv_lo, uv_hi);

  let wt = w12.x * w0.y;
  let wl = w0.x * w12.y;
  let wm = w12.x * w12.y;
  let wr = w3.x * w12.y;
  let wb = w12.x * w3.y;
  let inv_w = 1.0 / max(wt + wl + wm + wr + wb, 1e-5);

  let r_mid = textureSampleLevel(previous_history, linear_clamp, tc12, 0.0);
  let c_mid = max(r_mid.rgb, vec3f(0.0));
  let mid165 = c_mid * 1.65;
  var raw_rgb = c_mid * wm;

  let c_left = max(textureSampleLevel(previous_history, linear_clamp, vec2f(tc0.x, tc12.y), 0.0).rgb, vec3f(0.0));
  raw_rgb += c_left * wl;

  let c_right = max(textureSampleLevel(previous_history, linear_clamp, vec2f(tc3.x, tc12.y), 0.0).rgb, vec3f(0.0));
  raw_rgb += c_right * wr;

  let h_min = min(c_left, c_right);
  let h_max = max(c_left, c_right);
  var lo_rgb = min(h_min, mid165 - h_min * 0.65);
  var hi_rgb = max(h_max, mid165 - h_max * 0.65);

  let c_top = max(textureSampleLevel(previous_history, linear_clamp, vec2f(tc12.x, tc0.y), 0.0).rgb, vec3f(0.0));
  raw_rgb += c_top * wt;

  let c_bot = max(textureSampleLevel(previous_history, linear_clamp, vec2f(tc12.x, tc3.y), 0.0).rgb, vec3f(0.0));
  raw_rgb += c_bot * wb;

  let v_min = min(c_top, c_bot);
  let v_max = max(c_top, c_bot);
  lo_rgb = max(min(lo_rgb, min(v_min, mid165 - v_min * 0.65)), vec3f(0.0));
  hi_rgb = max(hi_rgb, max(v_max, mid165 - v_max * 0.65));

  let clamped_rgb = clamp(raw_rgb * inv_w, lo_rgb, hi_rgb);
  return vec4f(sanitize_hdr(clamped_rgb * delta_pre_exposure), clamp(r_mid.a, 0.0, 2.0));
}

// Lean Motion 5-tap sharpened Catmull-Rom (0 ULP exact vs above when motion_px >= 0.015):
// drops dead nearest-snap textureLoad branch, 6 hardware-redundant clamp()s (linear_clamp already clamps),
// 5 redundant non-negative clamps (previous_history is guaranteed finite >= 0), and simplifies inv_w algebraically.
fn sample_history_catmull_rom_5tap_motion(uv: vec2f, delta_pre_exposure: f32) -> vec4f {
  let size_f = vec2f(params.output_resolution);
  let inv_size = params.inv_output_resolution;
  let sample_pos = uv * size_f - vec2f(0.5);
  let floor_p = floor(sample_pos);
  let tc = floor_p + vec2f(0.5);
  let f = sample_pos - floor_p;
  let omf = vec2f(1.0) - f;

  let w0 = -0.80 * f * omf * omf;
  let w3 = -0.80 * f * f * omf;
  let w2 = f + w0 - 2.0 * w3;
  let w1 = omf - 2.0 * w0 + w3;

  let w12 = w1 + w2;
  let tc12 = (tc + w2 / w12) * inv_size;
  let tc0 = (tc - vec2f(1.0)) * inv_size;
  let tc3 = (tc + vec2f(2.0)) * inv_size;

  let wt = w12.x * w0.y;
  let wl = w0.x * w12.y;
  let wm = w12.x * w12.y;
  let wr = w3.x * w12.y;
  let wb = w12.x * w3.y;
  let inv_w = 1.0 / (w12.x + (1.0 - w12.x) * w12.y);

  let r_mid = textureSampleLevel(previous_history, linear_clamp, tc12, 0.0);
  let c_mid = r_mid.rgb;
  let mid165 = c_mid * 1.65;
  var raw_rgb = c_mid * wm;

  let c_left = textureSampleLevel(previous_history, linear_clamp, vec2f(tc0.x, tc12.y), 0.0).rgb;
  raw_rgb += c_left * wl;

  let c_right = textureSampleLevel(previous_history, linear_clamp, vec2f(tc3.x, tc12.y), 0.0).rgb;
  raw_rgb += c_right * wr;

  let h_min = min(c_left, c_right);
  let h_max = max(c_left, c_right);
  var lo_rgb = min(h_min, mid165 - h_min * 0.65);
  var hi_rgb = max(h_max, mid165 - h_max * 0.65);

  let c_top = textureSampleLevel(previous_history, linear_clamp, vec2f(tc12.x, tc0.y), 0.0).rgb;
  raw_rgb += c_top * wt;

  let c_bot = textureSampleLevel(previous_history, linear_clamp, vec2f(tc12.x, tc3.y), 0.0).rgb;
  raw_rgb += c_bot * wb;

  let v_min = min(c_top, c_bot);
  let v_max = max(c_top, c_bot);
  lo_rgb = max(min(lo_rgb, min(v_min, mid165 - v_min * 0.65)), vec3f(0.0));
  hi_rgb = max(hi_rgb, max(v_max, mid165 - v_max * 0.65));

  let clamped_rgb = clamp(raw_rgb * inv_w, lo_rgb, hi_rgb) * delta_pre_exposure;
  return vec4f(clamp(clamped_rgb, vec3f(0.0), vec3f(FP16_MAX_SAFE)), clamp(r_mid.a, 0.0, 2.0));
}
`;

// Shared Prepare core (used identically by <1.0x Pass 1 Prepare and 1:1 Pass 2 Fused Prepare+Accumulate).
// Assumes bindings: input_depth, previous_depth, temporal_seed, response_or_mask, current_identity,
// previous_identity, transparent_receiver, transparency_mask, reflection_virtual_motion, linear_clamp,
// params, seed_view, instance_revs, source_instances, TILE_STRIDE, tile_depth[], load_tile_luma(), tile_is_hashed().
const TEMPORAL_PREPARE_CORE_WGSL = /* wgsl */ `
const TILE_BORDER: i32 = 1;

fn clamp_render_pixel(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(params.resolution) - vec2i(1));
}

fn is_hashed_alpha_facts(facts: vec4f) -> bool {
  if (params.inline_classify != 0u) {
    return facts.z > 0.25 && facts.z < 0.75;
  }
  return (u32(round(facts.w * 255.0)) & ${NATIVE_TEMPORAL_HASHED_COVERAGE_BIT}u) != 0u;
}

// FidelityFX SDK 1.1.4 (Fsr3PrepareReactivityPass.ts:127-163, MIT) 9-tap 4-quadrant blob-excluding thin ridge detector.
// Zero-VGPR-array formulation with exact early-exit when center is not within 0.1*span of [luma_min, luma_max].
fn compute_thin_feature_confidence(local_center: vec2i) -> f32 {
  let c0 = load_tile_luma(u32(local_center.y) * TILE_STRIDE + u32(local_center.x));
  var luma_min = c0;
  var luma_max = c0;
  for (var dy = -1; dy <= 1; dy++) {
    let row = u32(local_center.y + dy) * TILE_STRIDE;
    for (var dx = -1; dx <= 1; dx++) {
      let v = load_tile_luma(row + u32(local_center.x + dx));
      luma_min = min(luma_min, v);
      luma_max = max(luma_max, v);
    }
  }
  let span = luma_max - luma_min;
  if (!(span > 1e-4)) {
    return 0.0;
  }
  if (c0 > luma_min + 0.1 * span && c0 < luma_max - 0.1 * span) {
    return 0.0;
  }
  let inv_span = 1.0 / span;
  var dissimilar_min = 3.402823466e38;
  var dissimilar_max = 0.0;
  var pattern = 1u;
  var bit = 1u;
  for (var dy = -1; dy <= 1; dy++) {
    let row = u32(local_center.y + dy) * TILE_STRIDE;
    for (var dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let v = load_tile_luma(row + u32(local_center.x + dx));
      if (abs(v - c0) * inv_span < 0.9) {
        pattern |= 1u << bit;
      } else {
        dissimilar_min = min(dissimilar_min, v);
        dissimilar_max = max(dissimilar_max, v);
      }
      bit += 1u;
    }
  }
  if (!(c0 > dissimilar_max || c0 < dissimilar_min)) {
    return 0.0;
  }
  let m0 = (1u << 1u) | (1u << 2u) | (1u << 4u) | 1u;
  let m1 = (1u << 2u) | (1u << 3u) | (1u << 5u) | 1u;
  let m2 = (1u << 4u) | (1u << 6u) | (1u << 7u) | 1u;
  let m3 = (1u << 5u) | (1u << 7u) | (1u << 8u) | 1u;
  if ((pattern & m0) == m0 || (pattern & m1) == m1 || (pattern & m2) == m2 || (pattern & m3) == m3) {
    return 0.0;
  }
  return clamp(1.0 - luma_min / max(luma_max, 1e-6), 0.0, 1.0);
}

struct PreparedPixel {
  unjittered_motion: vec2f,
  hard_invalid: bool,
  thin_conf: f32,
  farthest_view_z: f32,
  total_disocc: f32,
  foliage_bernoulli: f32,
  reactive: f32,
  curr_id: u32,
  virt_mv_blend: f32,
}

fn prepare_temporal_pixel(
  pixel_u: vec2u,
  local_center: vec2i,
  center_depth: f32,
  center_facts: vec4f,
  center_luma: f32
) -> PreparedPixel {
  let pixel = vec2i(pixel_u);
  let uv = (vec2f(pixel_u) + vec2f(0.5)) * params.inv_resolution;
  let revert_unified = (params.flags & FLAG_REVERT_UNIFIED) != 0u;

  var nearest_depth = center_depth;
  var farthest_depth = center_depth;
  var nearest_offset = vec2i(0);
  var hashed_count = 0u;
  var nearest_leaf_depth = 0.0;

  if (USE_LDS_PREPARE) {
    for (var dy = -1; dy <= 1; dy++) {
      let row = u32(local_center.y + dy) * TILE_STRIDE;
      for (var dx = -1; dx <= 1; dx++) {
        let tile_slot = row + u32(local_center.x + dx);
        let sample_depth = tile_depth_at(tile_slot);
        if (sample_depth > nearest_depth) {
          nearest_depth = sample_depth;
          nearest_offset = vec2i(dx, dy);
        }
        if (sample_depth > 0.0 && (farthest_depth <= 0.0 || sample_depth < farthest_depth)) {
          farthest_depth = sample_depth;
        }
        if (tile_is_hashed(tile_slot)) {
          hashed_count += 1u;
          nearest_leaf_depth = max(nearest_leaf_depth, sample_depth);
        }
      }
    }
  } else {
    // 1:1 fused 5-tap cross depth scan from shared 10x10 tile_depth LDS (1.56 loads/thread vs 5.0, 0 extra barriers).
    let d_l = tile_depth_offset(pixel, local_center, vec2i(-1, 0));
    let d_r = tile_depth_offset(pixel, local_center, vec2i(1, 0));
    let d_t = tile_depth_offset(pixel, local_center, vec2i(0, -1));
    let d_b = tile_depth_offset(pixel, local_center, vec2i(0, 1));
    if (d_l > nearest_depth) { nearest_depth = d_l; nearest_offset = vec2i(-1, 0); }
    if (d_r > nearest_depth) { nearest_depth = d_r; nearest_offset = vec2i(1, 0); }
    if (d_t > nearest_depth) { nearest_depth = d_t; nearest_offset = vec2i(0, -1); }
    if (d_b > nearest_depth) { nearest_depth = d_b; nearest_offset = vec2i(0, 1); }
    let fd_c = select(1.0, center_depth, center_depth > 0.0);
    let fd_min = min(
      min(fd_c, min(select(1.0, d_l, d_l > 0.0), select(1.0, d_r, d_r > 0.0))),
      min(select(1.0, d_t, d_t > 0.0), select(1.0, d_b, d_b > 0.0))
    );
    farthest_depth = select(0.0, fd_min, fd_min < 1.0 || center_depth > 0.0);
    // Skip 8-neighbor response_or_mask scan when the scene has no hashed alpha-tested geometry
    // or on >92% non-hashed flat-depth interior pixels.
    if ((params.flags & FLAG_HAS_HASHED_COVERAGE) != 0u) {
      let center_hashed = is_hashed_alpha_facts(center_facts);
      let depth_edge = abs(nearest_depth - center_depth) > max(center_depth, 1e-6) * 0.01;
      if (center_hashed || depth_edge) {
        let n_prep_taps = select(9u, 0u, params.resolution.x == 0u);
        for (var tap = 0u; tap < n_prep_taps; tap++) {
          let dx = i32(tap % 3u) - 1;
          let dy = i32(tap / 3u) - 1;
          let s_px = clamp_render_pixel(pixel + vec2i(dx, dy));
          var s_facts = center_facts;
          if (tap != 4u) {
            s_facts = textureLoad(response_or_mask, s_px, 0);
          }
          if (is_hashed_alpha_facts(s_facts)) {
            hashed_count += 1u;
            let leaf_d = tile_depth_offset(pixel, local_center, vec2i(dx, dy));
            nearest_leaf_depth = max(nearest_leaf_depth, leaf_d);
          }
        }
      }
    }
  }

  let thin_conf = select(0.0, compute_thin_feature_confidence(local_center), USE_LDS_PREPARE && center_depth > 1e-6);

  let curr_id = textureLoad(current_identity, pixel, 0).x;
  let center_reproj = temporal_reproject_pixel(pixel_u, center_depth, curr_id);
  let center_motion_valid = center_facts.y > 0.5 && center_reproj.valid;
  let center_unjittered_motion = select(vec2f(0.0), center_reproj.motion - params.jitter_delta_uv, center_motion_valid);

  var dilated_motion = center_reproj.motion;
  var dilated_expected_depth = center_reproj.expected_depth;
  var dilated_uv_ref = uv;
  var dilated_id_ref = curr_id;
  var dilated_has_rev = center_reproj.has_rev;
  var dilated_curr_rev = center_reproj.curr_rev.xyz;
  var motion_valid = center_motion_valid;
  var used_dilated = false;

  let need_dilated_depth = any(nearest_offset != vec2i(0)) &&
    abs(nearest_depth - center_depth) > max(center_depth, 1e-6) * 0.01;
  if (need_dilated_depth) {
    let dilated_pixel = clamp_render_pixel(pixel + nearest_offset);
    let dilated_id = textureLoad(current_identity, dilated_pixel, 0).x;
    let dilated_reproj = temporal_reproject_pixel(vec2u(dilated_pixel), nearest_depth, dilated_id);
    if (dilated_reproj.valid) {
      let fg_unjit = dilated_reproj.motion - params.jitter_delta_uv;
      let rel_vel_px = (fg_unjit - center_unjittered_motion) * vec2f(params.output_resolution);
      let is_trailing_wake = !revert_unified && dot(rel_vel_px, vec2f(nearest_offset)) > 1.0;
      if (!is_trailing_wake) {
        dilated_motion = dilated_reproj.motion;
        dilated_expected_depth = dilated_reproj.expected_depth;
        dilated_uv_ref = (vec2f(dilated_pixel) + vec2f(0.5)) * params.inv_resolution;
        dilated_id_ref = dilated_id;
        dilated_has_rev = dilated_reproj.has_rev;
        dilated_curr_rev = dilated_reproj.curr_rev.xyz;
        motion_valid = true;
        used_dilated = true;
      }
    }
  }

  var reactive = clamp(center_facts.x, 0.0, 1.0);
  var hard_invalid = !motion_valid;
  var oit_overlay = false;

  if (params.has_transparent_receiver != 0u) {
    let foreground = textureLoad(transparent_receiver, pixel, 0);
    if (abs(foreground.w) >= 0.5 && foreground.z > nearest_depth) {
      oit_overlay = true;
      dilated_motion = foreground.xy;
      motion_valid = foreground.w > 0.0;
      hard_invalid = foreground.w < 0.0;
    }
  }

  var transparency = 0.0;
  if (params.has_transparency_mask != 0u) {
    transparency = clamp(textureSampleLevel(transparency_mask, linear_clamp, uv, 0.0).x, 0.0, 1.0);
  }

  var foliage_bernoulli = 0.0;
  if (
    !oit_overlay &&
    transparency <= 0.05 &&
    hashed_count > 0u &&
    hashed_count < 9u &&
    nearest_leaf_depth > 0.0 &&
    center_depth <= nearest_leaf_depth * 1.02
  ) {
    let coverage = f32(hashed_count) * (1.0 / 9.0);
    foliage_bernoulli = clamp(4.0 * coverage * (1.0 - coverage), 0.0, 1.0);
  }

  let raw_unjittered_motion = select(vec2f(0.0), dilated_motion - params.jitter_delta_uv, motion_valid);
  let raw_speed_px = length(raw_unjittered_motion * vec2f(params.output_resolution));
  // Snap sub-0.005 px f16 temporal_seed quantization residuals to exact 0.0 so static pixels hit 1-tap history.
  let geom_unjittered_motion = select(raw_unjittered_motion, vec2f(0.0), raw_speed_px < 5e-3);
  var unjittered_motion = geom_unjittered_motion;
  var motion_speed_px = select(raw_speed_px, 0.0, raw_speed_px < 5e-3);
  var disocclusion = 0.0;

  if (params.inline_classify != 0u) {
    if (center_facts.z > 0.75) {
      let n_mismatch =
        textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(-1, 0)), 0).x != curr_id ||
        textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(1, 0)), 0).x != curr_id ||
        textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(0, -1)), 0).x != curr_id ||
        textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(0, 1)), 0).x != curr_id;
      if (n_mismatch) {
        reactive = max(reactive, 0.15);
      }
    }
    if (motion_valid && params.history_valid != 0u) {
      let id_prev_uv = dilated_uv_ref - dilated_motion;
      if (!inside_unit_uv(id_prev_uv)) {
        hard_invalid = true;
      } else {
        let id_coord = id_prev_uv * vec2f(params.resolution) - vec2f(0.5);
        let id_round = clamp_render_pixel(vec2i(round(id_coord)));
        let prev_id_near = textureLoad(previous_identity, id_round, 0).x;
        var any_instance_match = prev_id_near == dilated_id_ref;

        // Exact static fast path: when both jitter-compensated previous_identity[id_round] and same-cache-line
        // previous_identity[pixel] match the static rigid instance ID, self-disocclusion is impossible ->
        // skips previous_depth DRAM load on 99%+ static pixels across 100% of Halton jitter frames (saves 8.3 MiB @ 1080p!).
        var depth_disocc = 0.0;
        let is_static_bg = !used_dilated && motion_speed_px < 0.25;
        let same_px = all(id_round == pixel);
        var prev_id_direct = prev_id_near;
        var static_same_id = any_instance_match && !used_dilated && motion_speed_px < 0.05;
        if (static_same_id && !same_px) {
          prev_id_direct = textureLoad(previous_identity, pixel, 0).x;
          static_same_id = prev_id_direct == dilated_id_ref;
        }
        if (params.has_previous_depth != 0u && !static_same_id) {
          let prev_z_near = previous_view_depth_from_ndc(textureLoad(previous_depth, id_round, 0));
          let near_behind = dilated_expected_depth - prev_z_near > 1.175494351e-38;
          if (!revert_unified && is_static_bg) {
            if (!same_px && !any_instance_match) {
              prev_id_direct = textureLoad(previous_identity, pixel, 0).x;
            } else if (!same_px && motion_speed_px >= 0.05) {
              prev_id_direct = textureLoad(previous_identity, pixel, 0).x;
            }
            if (prev_id_direct != dilated_id_ref) {
              let prev_z_direct = select(
                previous_view_depth_from_ndc(textureLoad(previous_depth, pixel, 0)),
                prev_z_near,
                same_px
              );
              let direct_sep = 1.37e-5 * params.half_viewport_width * max(dilated_expected_depth, prev_z_direct);
              if (dilated_expected_depth - prev_z_direct > direct_sep) {
                disocclusion = 1.0;
              }
            }
          }
          if (disocclusion < 0.99 && (near_behind || !any_instance_match)) {
            depth_disocc = compute_depth_disocclusion(
              dilated_uv_ref,
              dilated_motion,
              dilated_expected_depth,
              is_static_bg
            );
            disocclusion = max(disocclusion, depth_disocc);
          }
        }
        if (!any_instance_match) {
          // Exact 2x2 bilinear cell check (3 remaining corners around id_coord instead of 8-tap 3x3 loop).
          let id_floor = vec2i(floor(id_coord));
          for (var i = 0u; i < 4u; i++) {
            let tap_coord = clamp_render_pixel(id_floor + vec2i(i32(i & 1u), i32(i >> 1u)));
            if (all(tap_coord == id_round)) {
              continue;
            }
            if (textureLoad(previous_identity, tap_coord, 0).x == dilated_id_ref) {
              any_instance_match = true;
              break;
            }
          }
        }
        if (any_instance_match) {
          if (dilated_id_ref != 0u) {
            var curr_full = vec4u(dilated_id_ref, dilated_curr_rev.x, dilated_curr_rev.y, dilated_curr_rev.z);
            if (!dilated_has_rev) {
              curr_full = temporal_identity_expand(dilated_id_ref, seed_view.rev_control.x, seed_view.rev_control.z);
            }
            let prev_full = temporal_identity_expand(dilated_id_ref, seed_view.rev_control.y, seed_view.rev_control.z);
            if (prev_full.y != curr_full.y || (prev_full.w == curr_full.w && prev_full.z != curr_full.z)) {
              hard_invalid = true;
            }
          }
        } else if (foliage_bernoulli <= 0.0 && (!revert_unified || motion_speed_px > 0.25)) {
          // M6 fix: newly uncovered static background behind moving foreground occluder has motion_speed_px == 0
          // and zero matching IDs in 3x3 previous_identity -> unconditionally mark disocclusion when same_cross >= 2.
          let same_cross =
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(-1, 0)), 0).x == dilated_id_ref) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(1, 0)), 0).x == dilated_id_ref) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(0, -1)), 0).x == dilated_id_ref) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(0, 1)), 0).x == dilated_id_ref);
          if (revert_unified) {
            if (same_cross == 4u && motion_speed_px > 4.0) {
              hard_invalid = true;
            } else if (same_cross >= 2u) {
              disocclusion = max(disocclusion, smoothstep(0.5, 4.0, motion_speed_px) * 0.85);
            } else {
              disocclusion = max(disocclusion, smoothstep(1.0, 8.0, motion_speed_px) * 0.30);
            }
          } else {
            // Keep geometric uncovering strictly in disocclusion (NOT hard_invalid) so History Resurrection
            // can revive occluded static background while hard_invalid stays reserved for true invalidation
            // (slot/owner revision replacement, invalid motion, off-screen).
            if (same_cross >= 2u) {
              disocclusion = max(disocclusion, select(0.95, 1.0, same_cross >= 3u || depth_disocc > 0.20));
            } else if (motion_speed_px > 0.25) {
              disocclusion = max(disocclusion, smoothstep(1.0, 8.0, motion_speed_px) * 0.35);
            }
          }
        }
      }
    }
  } else {
    if (center_facts.z > 0.5) {
      hard_invalid = true;
    } else {
      let mask_bits = u32(round(center_facts.w * 255.0));
      if ((mask_bits & 1u) != 0u && foliage_bernoulli <= 0.0 && (!revert_unified || motion_speed_px > 0.25)) {
        disocclusion = select(0.95, smoothstep(0.5, 3.5, motion_speed_px) * 0.85, revert_unified);
      }
    }
  }

  // M6 §2.4: Unified M4 reflection + M5 solid/thin glass optical virtual motion contract (0 B when off).
  var virt_mv_blend = 0.0;
  if (
    params.has_reflection_vmotion != 0u &&
    (params.flags & FLAG_REVERT_OPTICAL_VMOTION) == 0u &&
    center_depth > 1e-6 &&
    !oit_overlay
  ) {
    let vm_dim = textureDimensions(reflection_virtual_motion);
    let vm_px = clamp(vec2i(uv * vec2f(vm_dim)), vec2i(0), vec2i(vm_dim) - vec2i(1));
    let vm = textureLoad(reflection_virtual_motion, vm_px, 0);
    // A reconstructed glass distribution is already scene-linear temporal
    // output. It has no single virtual endpoint; do not average that aggregate
    // a second time against unrelated final-HDR history.
    if(vm.z==-1.0&&vm.w==1.0){hard_invalid=true;reactive=1.0;}
    let vm_w_dom = clamp(vm.z, 0.0, 1.0);
    let vm_opt_react = clamp(vm.w, 0.0, 1.0);
    // Allow high optical reactivity (moving curved crystal lenses / TIR >= 0.85) to flush non-rigid optical history.
    reactive = max(reactive, vm_opt_react * mix(0.72, 0.96, smoothstep(0.70, 0.95, vm_opt_react)));
    if (vm_w_dom > 0.25) {
      let v_virt_unjit = vm.xy - params.jitter_delta_uv;
      let v_diff_px = length((v_virt_unjit - unjittered_motion) * vec2f(params.output_resolution));
      // Do not interpolate two different physical correspondences into a
      // nonexistent motion vector. Only a dominant optical signal can choose
      // the alternative correspondence; disagreement remains reactive.
      let cand_uv=uv-v_virt_unjit;
      if(vm_w_dom>=0.95 && v_diff_px>0.15 && inside_unit_uv(cand_uv)){
        unjittered_motion=v_virt_unjit;
        motion_speed_px=length(unjittered_motion*vec2f(params.output_resolution));
        virt_mv_blend=1.0-vm_opt_react;
        if(!hard_invalid){disocclusion*=1.0-0.75*virt_mv_blend;}
      }else{
        reactive=max(reactive,vm_w_dom*smoothstep(0.15,0.8,v_diff_px));
      }

    }
  }

  let motion_div_px = length((geom_unjittered_motion - center_unjittered_motion) * vec2f(params.output_resolution));
  let motion_divergence = smoothstep(4.0, 16.0, motion_div_px);
  let total_disocc = select(clamp(disocclusion, 0.0, 1.0), 1.0, hard_invalid);
  let sky_sun_reactive = select(0.0, smoothstep(8.0, 40.0, center_luma) * 0.85, center_depth <= 1e-6);
  let react_or_trans = clamp(max(max(max(reactive, transparency), motion_divergence * 0.25), sky_sun_reactive), 0.0, 1.0);
  let farthest_view_z_m = min(previous_view_depth_from_ndc(farthest_depth), FP16_MAX_SAFE);

  return PreparedPixel(
    select(unjittered_motion, vec2f(0.0), hard_invalid),
    hard_invalid,
    clamp(thin_conf, 0.0, 1.0),
    farthest_view_z_m,
    total_disocc,
    clamp(foliage_bernoulli, 0.0, 1.0),
    react_or_trans,
    curr_id,
    virt_mv_blend
  );
}
`;

// History Resurrection lookup (bound ONLY on <1.0x Accumulate; 1:1 fused uses a zero-binding stub).
const TEMPORAL_RESURRECTION_LOOKUP_WGSL = /* wgsl */ `
struct ResurrectResult {
  hit: bool,
  rgb: vec3f,
  ct: f32,
}

fn snap_epoch_at(slot: u32) -> u32 {
  if (slot == 0u) { return params.snap_epochs.x; }
  if (slot == 1u) { return params.snap_epochs.y; }
  if (slot == 2u) { return params.snap_epochs.z; }
  return params.snap_epochs.w;
}

// Constant-indexed uniform matrix multiply avoids dynamic array indexing (saves ~16 VGPRs + 32 SGPRs).
fn snap_project_ndc(slot: u32, ndc_curr: vec4f) -> vec4f {
  if (slot == 0u) { return params.snap_clip_from_curr_ndc[0] * ndc_curr; }
  if (slot == 1u) { return params.snap_clip_from_curr_ndc[1] * ndc_curr; }
  if (slot == 2u) { return params.snap_clip_from_curr_ndc[2] * ndc_curr; }
  return params.snap_clip_from_curr_ndc[3] * ndc_curr;
}

fn resurrect_view_depth_from_ndc(d: f32) -> f32 {
  let p22 = seed_view.previous_projection[2].z;
  let p32 = seed_view.previous_projection[3].z;
  let denom = d + p22;
  if (!(d > 0.0) || !(denom > 1e-7) || !(p32 > 0.0)) {
    return 1e9;
  }
  return p32 / denom;
}

fn lookup_resurrection_history(
  uv: vec2f,
  curr_ndc_depth: f32,
  curr_id: u32,
  cur_exp_safe: f32
) -> ResurrectResult {
  let empty = ResurrectResult(false, vec3f(0.0), 0.0);
  if (
    (params.flags & FLAG_HAS_RESURRECTION) == 0u ||
    (params.flags & FLAG_REVERT_RESURRECTION) != 0u ||
    curr_id == 0u ||
    !(curr_ndc_depth > 1e-6)
  ) {
    return empty;
  }
  let snap_w = params.snap_meta.z;
  let snap_h = params.snap_meta.w;
  if (snap_w == 0u || snap_h == 0u) {
    return empty;
  }
  let curr_linear_z = resurrect_view_depth_from_ndc(curr_ndc_depth);
  if (!(curr_linear_z > 0.0) || curr_linear_z >= FP16_MAX_SAFE) {
    return empty;
  }
  let use_linear = (params.flags & FLAG_RESURRECT_LINEAR) != 0u;
  let ndc_curr = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, curr_ndc_depth, 1.0);
  let snap_dims_f = vec2f(f32(snap_w), f32(snap_h));
  let snap_dims_i = vec2i(i32(snap_w), i32(snap_h));
  let newest = params.snap_meta.y & 3u;

  // Runtime-bounded 4-epoch exact-cell scan prevents 4x DXC unroll (cuts ~12 VGPRs + ~4 KB ISA on Accumulate).
  let n_steps = select(4u, 0u, snap_w == 0u);
  for (var step = 0u; step < n_steps; step++) {
    let slot = (newest + 4u - step) & 3u;
    let want_epoch = snap_epoch_at(slot);
    if (want_epoch == 0u) {
      continue;
    }
    var snap_uv = uv;
    var expected_z = curr_linear_z;
    if (!use_linear) {
      let clip = snap_project_ndc(slot, ndc_curr);
      if (abs(clip.w) <= 1e-6) {
        continue;
      }
      let snap_ndc = clip.xyz / clip.w;
      snap_uv = vec2f(snap_ndc.x * 0.5 + 0.5, 0.5 - snap_ndc.y * 0.5);
      expected_z = resurrect_view_depth_from_ndc(snap_ndc.z);
    }
    if (!inside_unit_uv(snap_uv) || !(expected_z > 0.0) || expected_z >= FP16_MAX_SAFE) {
      continue;
    }
    let z_tol = max(expected_z, 0.05) * 0.04;
    let near_p = clamp(vec2i(floor(snap_uv * snap_dims_f)), vec2i(0), snap_dims_i - vec2i(1));
    let near_idx = (u32(near_p.y) * snap_w + u32(near_p.x)) * 3u;
    if (resurrect_buf[near_idx + 1u] == curr_id) {
      let nm = resurrect_buf[near_idx + 2u];
      if (
        unpack_resurrect_epoch(nm) == want_epoch &&
        unpack_resurrect_ct(nm) >= 0.10 &&
        abs(unpack_resurrect_z(nm) - expected_z) <= z_tol
      ) {
        let restored_rgb = sanitize_hdr(unpack_rgb9e5(resurrect_buf[near_idx]) * cur_exp_safe);
        return ResurrectResult(true, restored_rgb, clamp(unpack_resurrect_ct(nm), 0.35, 0.80));
      }
    }
  }
  return empty;
}
`;

const TEMPORAL_RESURRECTION_STUB_WGSL = /* wgsl */ `
struct ResurrectResult {
  hit: bool,
  rgb: vec3f,
  ct: f32,
}
fn lookup_resurrection_history(
  _uv: vec2f,
  _curr_ndc_depth: f32,
  _curr_id: u32,
  _cur_exp_safe: f32
) -> ResurrectResult {
  return ResurrectResult(false, vec3f(0.0), 0.0);
}
`;

// Unified physical accumulation core (used identically by <1.0x Pass 3 Accumulate AND 1:1 Pass 2 Fused).
const TEMPORAL_RESURRECTION_AND_ACCUMULATE_CORE_WGSL = /* wgsl */ `

struct AccumulateOutput {
  color_lock: vec4f,
  conv_rg: vec2f,
}

// Lazy thin-feature confidence for 1:1 fused path: reads 10x10 LDS tsr_tile_ycocg directly (0 texture loads)
// with exact [box9_min.x, box9_max.x] early-exit skipping 98%+ of pixels.
fn compute_lazy_thin_conf_1x(
  tile_origin: vec2i,
  local_base: vec2i,
  tile_stride: u32,
  c0: f32,
  luma_min: f32,
  luma_max: f32
) -> f32 {
  let span = luma_max - luma_min;
  if (!(span > 1e-4)) {
    return 0.0;
  }
  if (c0 > luma_min + 0.1 * span && c0 < luma_max - 0.1 * span) {
    return 0.0;
  }
  let inv_span = 1.0 / span;
  var dissimilar_min = 3.402823466e38;
  var dissimilar_max = 0.0;
  var pattern = 1u;
  var bit = 1u;
  let n_taps = select(9u, 0u, params.resolution.x == 0u);
  for (var tap = 0u; tap < n_taps; tap++) {
    if (tap == 4u) {
      continue;
    }
    let dx = i32(tap % 3u) - 1;
    let dy = i32(tap / 3u) - 1;
    let v = tsr_tile_sample(tile_origin, local_base + vec2i(dx, dy), tile_stride).x;
    if (abs(v - c0) * inv_span < 0.9) {
      pattern |= 1u << bit;
    } else {
      dissimilar_min = min(dissimilar_min, v);
      dissimilar_max = max(dissimilar_max, v);
    }
    bit += 1u;
  }
  if (!(c0 > dissimilar_max || c0 < dissimilar_min)) {
    return 0.0;
  }
  let m0 = (1u << 1u) | (1u << 2u) | (1u << 4u) | 1u;
  let m1 = (1u << 2u) | (1u << 3u) | (1u << 5u) | 1u;
  let m2 = (1u << 4u) | (1u << 6u) | (1u << 7u) | 1u;
  let m3 = (1u << 5u) | (1u << 7u) | (1u << 8u) | 1u;
  if ((pattern & m0) == m0 || (pattern & m1) == m1 || (pattern & m2) == m2 || (pattern & m3) == m3) {
    return 0.0;
  }
  return clamp(1.0 - luma_min / max(luma_max, 1e-6), 0.0, 1.0);
}

fn tsr_accumulate_core(
  pixel: vec2i,
  unjittered_motion: vec2f,
  hard_invalid: bool,
  det_j: f32,
  thin_conf_in: f32,
  farthest_view_z: f32,
  disocclusion_in: f32,
  foliage_bernoulli: f32,
  reactive: f32,
  raw_instability: f32,
  shading_change: f32,
  tile_origin: vec2i,
  tile_dim: vec2u
) -> AccumulateOutput {
  let revert_unified = (params.flags & FLAG_REVERT_UNIFIED) != 0u;
  let t2_passthrough = (params.flags & FLAG_T2_PASSTHROUGH) != 0u;
  let cur_exp = pre_exposure[0];
  let cur_exp_safe = select(1.0, cur_exp, cur_exp > 0.0 && cur_exp < 1e6);

  let destination = vec2f(pixel) + vec2f(0.5);
  let uv = destination * params.inv_output_resolution;

  // T2 zero-history passthrough (V3): return un-accumulated jittered sample directly.
  if (t2_passthrough) {
    let pt_center = select(pixel, vec2i(floor(destination * params.downscale_factor + params.jitter_offset)), IS_SUB_NATIVE);
    let pt_local = pt_center - tile_origin;
    let c_ycocg = tsr_tile_sample(tile_origin, pt_local, tile_dim.x).xyz;
    let passthrough_rgb = eengine_rec2020_project_rec709_gamut(sanitize_hdr(ycocg_to_rgb(c_ycocg)));
    return AccumulateOutput(vec4f(passthrough_rgb, 0.0), vec2f(0.0, 0.0));
  }

  let motion_speed_px = length(unjittered_motion * vec2f(params.output_resolution));
  var slow_guard_w = select(
    0.0,
    smoothstep(0.03, 0.08, motion_speed_px) * (1.0 - smoothstep(0.28, 0.33, motion_speed_px)),
    !revert_unified && disocclusion_in < 0.99 && reactive < 0.99
  );

  // Stage 1: Mutually exclusive History Resurrection (< 1% sub-native disoccluded) vs 5-tap sharpened cubic history.
  let history_uv = uv - unjittered_motion;
  var has_history = params.history_valid != 0u && !hard_invalid && inside_unit_uv(history_uv);
  var disocclusion = disocclusion_in;
  var history_ycocg = vec3f(0.0);
  var lock = 0.0;
  var prev_ct = 0.0;
  var prev_st = 0.0;
  var resurrected = false;
  var shading_change_eff = shading_change;

  if (
    IS_SUB_NATIVE &&
    !hard_invalid &&
    disocclusion > 0.5 &&
    inside_unit_uv(history_uv) &&
    reactive < 0.35
  ) {
    let res_px = clamp_render_pixel(vec2i(floor(destination * params.downscale_factor + params.jitter_offset)));
    let res_depth = textureLoad(input_depth, res_px, 0);
    let res_id = textureLoad(current_identity, res_px, 0).x;
    let res = lookup_resurrection_history(uv, res_depth, res_id, cur_exp_safe);
    if (res.hit) {
      resurrected = true;
      has_history = true;
      history_ycocg = rgb_to_ycocg(res.rgb);
      prev_ct = clamp(res.ct, 0.55, 0.85);
      disocclusion = 0.0;
      shading_change_eff = 0.0;
    }
  }

  if (has_history && !resurrected) {
    let pri_exp = prior_exposure[0];
    let exp_valid = cur_exp > 0.0 && pri_exp > 0.0 && cur_exp < 1e6 && pri_exp < 1e6;
    let delta_pre_exposure = select(1.0, clamp(cur_exp / pri_exp, 1e-4, 1e4), exp_valid);
    let history_fetch = sample_history_catmull_rom_5tap(history_uv, delta_pre_exposure);
    history_ycocg = rgb_to_ycocg(history_fetch.rgb);
    lock = history_fetch.a;
    var conv_rg: vec2f;
    if (motion_speed_px < 2e-3) {
      conv_rg = textureLoad(prev_convergence, pixel, 0).rg;
    } else {
      let conv_uv = clamp(history_uv, params.inv_output_resolution * 0.5, vec2f(1.0) - params.inv_output_resolution * 0.5);
      conv_rg = textureSampleLevel(prev_convergence, linear_clamp, conv_uv, 0.0).rg;
    }
    prev_ct = clamp(conv_rg.x, 0.0, 1.0);
    prev_st = clamp(conv_rg.y, 0.0, 1.0);
  }

  let source_position = select(destination, destination * params.downscale_factor, IS_SUB_NATIVE);
  let nearest_input = vec2i(floor(source_position + params.jitter_offset));
  let center_input = select(pixel, nearest_input, IS_SUB_NATIVE);
  let phase_count = max(params.jitter_phase_count, 8.0);

  // M6 §2.2: Continuous Jacobian-diluted coverage density C_t + Halton-period steady confidence S_t.
  let cycle_w_norm = 16.0;
  var ct = select(0.0, prev_ct, has_history);
  if (!revert_unified) {
    if (!resurrected) {
      ct *= clamp(det_j, 0.25, 1.0);
    }
    ct = mix(ct, 0.0, clamp(shading_change_eff * 1.15, 0.0, 1.0));
    ct *= (1.0 - clamp(reactive * mix(0.65, 0.96, smoothstep(0.70, 0.92, reactive)), 0.0, 0.96));
    ct = select(ct * (1.0 - disocclusion), 0.0, disocclusion > 0.60);
  } else {
    ct = mix(ct, 0.0, shading_change_eff);
    ct = clamp(mix(ct, min(-1.0 / 3.0, ct), disocclusion), 0.0, 1.0);
    ct *= select(0.0, 1.0, round(ct * 100.0) > 1.0);
  }

  // Stage 2: 10x10 LDS tile + runtime-bounded flat 9-tap loop (1.56 input_color loads/thread + <=68 VGPRs;
  // Padé rational Gaussian replaces 9x exp() SFU stalls; linear ramp replaces 18x smoothstep()).
  let local_base = center_input - tile_origin;
  let need_reset = !has_history || ct <= 0.002;
  let unjittered_center = vec2f(center_input) + vec2f(0.5) - params.jitter_offset;
  let base_offset = unjittered_center - source_position;
  let inv_down = vec2f(1.0) / max(params.downscale_factor, vec2f(0.25));
  let kernel_max = min(1.99, inv_down.x);
  let kernel_min = select(max(1.0, (1.0 + kernel_max) * 0.3), max(1.22, kernel_max * 0.82), IS_SUB_NATIVE);
  // Attenuate spatial kernel bias only in the sub-pixel crawl band (0.05..1.5 px/f) to avoid phase aliasing;
  // steady sweeps (>= 1.5 px/f) keep full sharp kernel_bias on converged non-disoccluded surfaces.
  let slow_crawl_band = clamp(motion_speed_px * 4.0, 0.0, 1.0) * (1.0 - smoothstep(0.65, 1.50, motion_speed_px));
  let move_hist_cap = mix(ct, min(ct, 0.15), slow_crawl_band);
  let kernel_weight = min(1.0 - disocclusion * 0.5, min(1.0 - shading_change_eff, clamp(move_hist_cap * 5.0, 0.0, 1.0)));
  let kernel_bias = mix(kernel_min, kernel_max, kernel_weight);
  let kernel_bias_sq = kernel_bias * kernel_bias;
  let moving_blend = select(smoothstep(0.02, 0.20, motion_speed_px), 1.0, revert_unified || resurrected);

  var up_accum = vec3f(0.0);
  var up_w_sum = 0.0;
  var box_sum = vec3f(0.0);
  var box_sum2 = vec3f(0.0);
  var box_weight = 0.0;
  var box9_min = vec3f(3.402823466e38);
  var box9_max = vec3f(-3.402823466e38);
  let center_cached = tsr_tile_sample(tile_origin, local_base, tile_dim.x);
  let center_ycocg = center_cached.xyz;
  let center_on = center_cached.w;

  // Flat runtime-bounded 9-tap LDS loop (keeps Turing register occupancy high) + pure-FMA cubic fit to exp(-2.3 d^2).
  // When moving_blend == 0.0, |base_offset +/- 1| * inv_down >= 0.51 for all 8 neighbors -> only center tap has sw > 0!
  let n_taps = select(9u, 0u, params.resolution.x == 0u);
  for (var tap = 0u; tap < n_taps; tap++) {
    let dx = i32(tap % 3u) - 1;
    let dy = i32(tap / 3u) - 1;
    var cached = center_cached;
    if (tap != 4u) {
      cached = tsr_tile_sample(tile_origin, local_base + vec2i(dx, dy), tile_dim.x);
    }
    let s_ycocg = cached.xyz;
    let on_f = cached.w;
    let sample_off = base_offset + vec2f(f32(dx), f32(dy));
    let off_sq = dot(sample_off, sample_off);

    box9_min = min(box9_min, s_ycocg);
    box9_max = max(box9_max, s_ycocg);

    let tg = max(1.0 - 0.54 * off_sq, 0.0);
    let gw = tg * tg * tg * on_f;
    box_sum += s_ycocg * gw;
    box_sum2 += s_ycocg * s_ycocg * gw;
    box_weight += gw;

    if (moving_blend > 0.0) {
      var tap_w = lanczos2_approx_sq(off_sq * kernel_bias_sq) * on_f;
      if (moving_blend < 1.0) {
        let out_off = sample_off * inv_down;
        let sw =
          clamp((0.51 - abs(out_off.x)) * 11.111111, 0.0, 1.0) *
          clamp((0.51 - abs(out_off.y)) * 11.111111, 0.0, 1.0) *
          on_f;
        tap_w = mix(sw, tap_w, moving_blend);
      }
      up_accum += s_ycocg * tap_w;
      up_w_sum += tap_w;
    }
  }

  let inv_box_w = 1.0 / max(box_weight, 1e-6);
  let mean = box_sum * inv_box_w;
  let sigma = sqrt(abs(box_sum2 * inv_box_w - mean * mean));
  var upsampled_ycocg = mean;
  var sample_w = 0.0;
  if (moving_blend == 0.0) {
    if (!IS_SUB_NATIVE) {
      upsampled_ycocg = center_ycocg;
      sample_w = 1.0;
    } else {
      let out_off = base_offset * inv_down;
      let sw_c =
        clamp((0.51 - abs(out_off.x)) * 11.111111, 0.0, 1.0) *
        clamp((0.51 - abs(out_off.y)) * 11.111111, 0.0, 1.0) *
        center_on;
      if (sw_c > 0.000061) {
        upsampled_ycocg = center_ycocg;
        sample_w = sw_c;
      }
    }
  } else if (up_w_sum > 0.000061) {
    upsampled_ycocg = clamp(up_accum / up_w_sum, box9_min, box9_max);
    sample_w = select(up_w_sum, up_w_sum * (0.74 / 16.0), revert_unified);
  }

  // Fold 3x3 convex-hull consistency into slow_guard_w while box9_min/box9_max are hot (0 extra live VGPRs).
  if (slow_guard_w > 0.0) {
    let luma_out = max(0.0, max(box9_min.x - history_ycocg.x, history_ycocg.x - box9_max.x));
    let chroma_out = length(
      max(vec2f(0.0), max(box9_min.yz - history_ycocg.yz, history_ycocg.yz - box9_max.yz))
    );
    slow_guard_w *=
      (1.0 - smoothstep(0.55, 0.85, luma_out)) *
      (1.0 - smoothstep(0.08, 0.20, chroma_out));
  }

  // Lazy thin_conf on 1:1 LDS path (0 texture loads; skips 98%+ of pixels via Stage 2 box9_min/max early-exit).
  var thin_conf = thin_conf_in;
  if (!IS_SUB_NATIVE && farthest_view_z < FP16_MAX_SAFE * 0.99) {
    thin_conf = compute_lazy_thin_conf_1x(tile_origin, local_base, tile_dim.x, center_ycocg.x, box9_min.x, box9_max.x);
  }

  // Geometric thin-feature lock (FidelityFX FSR3 lock lifetime).
  let lock_lifetime = max(smoothstep(0.15, 0.45, shading_change_eff), max(reactive, disocclusion));
  lock = max(0.0, lock - lock_lifetime * 2.0);
  let lock_contribution = clamp(lock - 1.0, 0.0, 1.0);
  let lock_target_px = vec2i(
    floor((vec2f(nearest_input) + vec2f(0.5) - params.jitter_offset) / params.downscale_factor)
  );
  let new_lock = select(0.0, thin_conf * (1.0 - reactive), all(lock_target_px == pixel));
  lock = clamp(lock + new_lock, 0.0, 2.0);
  lock = max(0.0, lock - (0.1 / phase_count) * (1.0 - lock_lifetime));
  lock *= select(0.0, 1.0, inside_unit_uv(history_uv));

  // Validate Resurrection luminance range against Stage 2's 3x3 neighborhood (zero extra loop).
  if (resurrected && (history_ycocg.x < box9_min.x * 0.25 - 0.05 || history_ycocg.x > box9_max.x * 4.0 + 0.05)) {
    resurrected = false;
    has_history = false;
    ct = 0.0;
  }

  // Crisp zero-bleed reset path: exact pixel at 1:1, positive Gaussian mean at <1.0x (matches FSR3 initial reset);
  // keep low init_ct = 0.004 so frame t+1 immediately sharpens non-resurrected disocclusion borders.
  if (!has_history || ct <= 0.002) {
    let reset_ycocg = select(mean, center_ycocg, !IS_SUB_NATIVE);
    let reset_rgb = round_f16_rne_rgb(eengine_rec2020_project_rec709_gamut(sanitize_hdr(ycocg_to_rgb(reset_ycocg))));
    let init_ct = select(0.004, 1.0 / 3.0, revert_unified);
    return AccumulateOutput(vec4f(reset_rgb, lock), vec2f(init_ct, 0.0));
  }

  // Evaluate 3x3 structure tensor from 10x10 LDS ONLY inside slow_motion_band (< 0.5% pixels, 0 texture loads).
  var edge_guard = 0.0;
  var guard_converged = 0.0;
  var guarded_history_ycocg = history_ycocg;
  if (slow_guard_w > 0.0) {
    var jxx = 0.0;
    var jyy = 0.0;
    var jxy = 0.0;
    let n_q = select(4u, 0u, params.resolution.x == 0u);
    for (var qi = 0u; qi < n_q; qi++) {
      let qx = i32(qi & 1u) - 1;
      let qy = i32(qi >> 1u) - 1;
      let q_base = local_base + vec2i(qx, qy);
      let a00 = tsr_tile_sample(tile_origin, q_base, tile_dim.x).x;
      let a10 = tsr_tile_sample(tile_origin, q_base + vec2i(1, 0), tile_dim.x).x;
      let a01 = tsr_tile_sample(tile_origin, q_base + vec2i(0, 1), tile_dim.x).x;
      let a11 = tsr_tile_sample(tile_origin, q_base + vec2i(1, 1), tile_dim.x).x;
      let gx = (a10 - a00) + (a11 - a01);
      let gy = (a01 - a00) + (a11 - a10);
      jxx += gx * gx;
      jyy += gy * gy;
      jxy += gx * gy;
    }
    let tr_j = jxx + jyy;
    let disc_j = sqrt(max((jxx - jyy) * (jxx - jyy) + 4.0 * jxy * jxy, 0.0));
    let anisotropy = select(0.0, disc_j / (tr_j + 1e-5), tr_j > 1e-4);

    // On-demand 4-tap tangent/span fetch ONLY inside cold slow_motion_band (<0.5% pixels; saves 10 VGPRs globally).
    var history_span = 0.0;
    var history_tang_ycocg = history_ycocg;
    if (!resurrected) {
      let pri_exp = prior_exposure[0];
      let exp_valid = cur_exp > 0.0 && pri_exp > 0.0 && cur_exp < 1e6 && pri_exp < 1e6;
      let d_exp = select(1.0, clamp(cur_exp / pri_exp, 1e-4, 1e4), exp_valid);
      let inv_o = params.inv_output_resolution;
      let uv_lo = inv_o * 0.5;
      let uv_hi = vec2f(1.0) - uv_lo;
      let lw = vec3f(0.2627, 0.6780, 0.0593);
      let c_l = sanitize_hdr(textureSampleLevel(previous_history, linear_clamp, clamp(history_uv - vec2f(inv_o.x, 0.0), uv_lo, uv_hi), 0.0).rgb * d_exp);
      let c_r = sanitize_hdr(textureSampleLevel(previous_history, linear_clamp, clamp(history_uv + vec2f(inv_o.x, 0.0), uv_lo, uv_hi), 0.0).rgb * d_exp);
      let gx_h = abs(dot(c_r - c_l, lw));
      var raw_tang = (c_l + c_r) * 0.5;
      var h_min = min(c_l, c_r);
      var h_max = max(c_l, c_r);
      let c_t = sanitize_hdr(textureSampleLevel(previous_history, linear_clamp, clamp(history_uv - vec2f(0.0, inv_o.y), uv_lo, uv_hi), 0.0).rgb * d_exp);
      let c_b = sanitize_hdr(textureSampleLevel(previous_history, linear_clamp, clamp(history_uv + vec2f(0.0, inv_o.y), uv_lo, uv_hi), 0.0).rgb * d_exp);
      let gy_h = abs(dot(c_b - c_t, lw));
      if (gx_h >= gy_h) {
        raw_tang = (c_t + c_b) * 0.5;
      }
      let aniso_hv = abs(gx_h - gy_h) / max(gx_h + gy_h, 1e-4);
      history_tang_ycocg = mix(history_ycocg, rgb_to_ycocg(raw_tang), smoothstep(0.15, 0.55, aniso_hv));
      h_min = min(h_min, min(c_t, c_b));
      h_max = max(h_max, max(c_t, c_b));
      history_span = max(dot(h_max - h_min, lw), 0.0);
    }

    let hist_edge_skirt = smoothstep(0.004, 0.025, history_span / max(history_ycocg.x + 0.1, 0.1));
    let edge_aniso_gate = max(smoothstep(0.68, 0.85, max(anisotropy, thin_conf * 2.0)), hist_edge_skirt);
    let opt_free = 1.0 - smoothstep(0.05, 0.20, reactive);
    // Optical-flow continuity gate: only lock slow-moving edge phase across uniform flow (camera pan / interior
    // rigid-body edge); release across velocity-discontinuity silhouettes (object sliding over static background).
    let flow_uniform = sample_slow_edge_flow_uniformity(pixel, unjittered_motion, motion_speed_px);
    edge_guard =
      edge_aniso_gate *
      opt_free *
      flow_uniform *
      slow_guard_w *
      (1.0 - smoothstep(0.22, 0.48, shading_change_eff)) *
      (1.0 - disocclusion);
    guard_converged = edge_guard * smoothstep(0.22, 0.45, ct);
    guarded_history_ycocg = mix(history_ycocg, history_tang_ycocg, guard_converged * 0.30);
    if (!revert_unified && sample_w > 0.0) {
      upsampled_ycocg = mix(upsampled_ycocg, mean, edge_guard);
    }
  }

  // Scene-adaptive piecewise-linear knee (ISO-100 saturation key 9.6 * L_avg on extreme HDR, strictly knee_k normally).
  var k = params.knee_k;
  if ((params.flags & FLAG_HAS_SCENE_LUMA_STATS) != 0u) {
    let stat_cnt = scene_luma_stats[1];
    if (stat_cnt > 0u) {
      let stats_raw = scene_luma_stats[0];
      if (f32(stats_raw) > 105.0 * f32(stat_cnt) || cur_exp_safe > 1.01) {
        let avg_log = f32(stats_raw) / (16.0 * f32(stat_cnt)) - 6.0;
        let scene_lavg = exp2(avg_log) * cur_exp_safe;
        let hdr_key = clamp(scene_lavg * 9.6, params.knee_k, 4096.0);
        k = mix(params.knee_k, hdr_key, smoothstep(1.5, 4.0, scene_lavg));
      }
    }
  }

  let is_steady =
    !revert_unified &&
    !resurrected &&
    disocclusion < 0.05 &&
    shading_change_eff < 0.05 &&
    reactive < 0.05 &&
    motion_speed_px < 0.05 &&
    det_j > 0.98;
  let next_st = select(0.0, clamp(prev_st + 1.0 / phase_count, 0.0, 1.0), is_steady);
  let instability = select(0.0, raw_instability, ct > 0.85) * (1.0 - shading_change_eff);
  let frozen_history = !revert_unified && ct >= 0.85 && next_st >= 0.90 && is_steady && instability < 0.15;

  // Precompute frozen-steady alpha clamp so history_ycocg dies before Stage 3 register peak.
  // Never prematurely freeze thin sub-pixel bevels / high-contrast edges (thin_conf > 0.25 or local
  // contrast > 1.5), allowing full Halton(2,3) super-resolution coverage instead of welding dashed lines.
  let edge_contrast_ratio = (box9_max.x - box9_min.x) / max(box9_min.x + 0.05, 0.05);
  let luma_drift = abs(upsampled_ycocg.x - history_ycocg.x) / max(history_ycocg.x, 0.1);
  let frozen_clamp =
    frozen_history &&
    thin_conf <= 0.25 &&
    edge_contrast_ratio <= 1.5 &&
    ((luma_drift <= 0.01) || (shading_change_eff < 0.02 && luma_drift <= 0.08));

  // Stage 3: Ellipsoidal variance rectification + Bayesian blend + direct RGB knee mix (0 redundant YCoCg transforms).
  // Bridge the [0.05, 0.65] px/f slow-motion deadzone: engage clean_rigid smoothly right alongside motion_limit
  // (0.04..0.25 px/f) so slow rigid camera crawls retain super-resolution history (move_cap_eff = 6.5, box = 2.35s)
  // instead of collapsing to 3.243 / 1.0s while fast 5 px/f pans stay sharper!
  let motion_limit = clamp(motion_speed_px * 4.0, 0.0, 1.0);
  let clean_rigid =
    smoothstep(0.04, 0.25, motion_speed_px) *
    clamp((ct - 0.35) * 2.5, 0.0, 1.0) *
    clamp((select(0.14, 0.20, IS_SUB_NATIVE) - shading_change_eff) * 6.667, 0.0, 1.0) *
    clamp((0.15 - disocclusion) * 7.692, 0.0, 1.0) *
    clamp((0.20 - reactive) * 6.667, 0.0, 1.0);
  let depth_tighten = select(
    clamp(0.75 - farthest_view_z / 20.0, 0.0, 0.75) *
      smoothstep(0.05, 0.50, motion_speed_px) *
      (1.0 - clean_rigid * 0.75),
    clamp(0.75 - farthest_view_z / 20.0, 0.0, 1.0),
    revert_unified
  );
  let ct_tighten = (1.0 - ct) * mix(0.45, 1.0, motion_limit);
  let box_scale_t = max(
    clamp(motion_speed_px * 0.1, 0.0, 1.0),
    max(depth_tighten, max(ct_tighten, max(sqrt(reactive), shading_change_eff)))
  );
  let move_cap_eff = mix(cycle_w_norm, mix(3.243, select(5.0, 8.0, IS_SUB_NATIVE), clean_rigid), motion_limit);
  var box_scale = mix(3.0, 1.0, box_scale_t);
  if (!revert_unified) {
    // Preserve super-resolved 1080p high-frequency detail during clean rigid camera sweeps while
    // retaining 1.0 sigma anti-ghosting on disocclusions, shading changes, and optical/reactive surfaces.
    box_scale = max(box_scale, mix(1.0, select(2.35, 2.65, IS_SUB_NATIVE), clean_rigid));
  }
  if (edge_guard > 0.0) {
    box_scale = max(box_scale, mix(box_scale, 3.0, edge_guard * ct));
  }
  if (resurrected) {
    box_scale = max(box_scale, 2.8);
  }
  let scaled_box = max(sigma * vec3f(1.7, 1.0, 1.0) * box_scale, vec3f(1e-4));
  let ellip = (guarded_history_ycocg - mean) / scaled_box;
  let ellip_len = length(ellip);
  var clipped_history = guarded_history_ycocg;
  if (ellip_len > 1.0) {
    let clamped_hist = (ellip / ellip_len) * scaled_box + mean;
    let lock_ct_scale = smoothstep(0.05, 0.35, ct);
    let escape = clamp(
      max(
        max(max(instability * ct, lock_contribution * lock_ct_scale), foliage_bernoulli * 0.95 * ct),
        max(select(0.0, 0.96, resurrected), guard_converged * 0.995)
      ) *
        (1.0 - disocclusion),
      0.0,
      1.0
    );
    clipped_history = mix(clamped_hist, guarded_history_ycocg, escape);
  }

  var alpha = 0.0;
  var next_ct = 0.0;
  if (revert_unified) {
    let legacy_base_w = min(ct, mix(ct, 0.15, clamp(motion_speed_px * 4.0, 0.0, 1.0)));
    let eff_hist_w = legacy_base_w * select(0.0, 1.0, legacy_base_w > 0.000061);
    let total_w = max(0.000061, eff_hist_w + sample_w);
    alpha = clamp(sample_w / total_w, 0.0, 1.0);
    next_ct = clamp(ct + (1.0 / 3.0), 0.0, 1.0);
  } else {
    let w_prev = ct * cycle_w_norm;
    let eff_hist_samples = min(w_prev, move_cap_eff);
    let total_samples = max(1e-4, eff_hist_samples + sample_w);
    alpha = clamp(sample_w / total_samples, 0.0, 1.0);
    alpha = mix(alpha, min(alpha, 0.004 * max(sample_w, 0.25)), guard_converged);
    if (frozen_clamp) {
      alpha = min(alpha, 0.02 * clamp(sample_w, 0.25, 1.0));
    }
    if (resurrected) {
      alpha = min(alpha, 0.12 * clamp(sample_w, 0.20, 1.0));
    }
    next_ct = clamp((w_prev + sample_w) / cycle_w_norm, 0.0, 1.0);
  }

  // Edge-aware perceptual Karis blend knee: keep flat & low-contrast regions (incl. uniform HDR chips)
  // strictly at high linear knee k (0.00% linear energy bias!), while smoothly engaging perceptual
  // Karis compression (k_blend -> 1.0) ONLY across high-contrast >= 3:1 slanted edges / emissive strips
  // so 100:1 LED coves and skylight silhouettes anti-alias smoothly instead of forming bright stair-steps.
  let edge_karis_w = smoothstep(2.5, 9.0, edge_contrast_ratio);
  let k_blend = mix(k, min(k, 1.0), edge_karis_w);
  let hist_k = knee_tonemap(ycocg_to_rgb(clipped_history), k_blend);
  let curr_k = knee_tonemap(ycocg_to_rgb(upsampled_ycocg), k_blend);
  let raw_resolved = knee_untonemap(mix(hist_k, curr_k, alpha), k_blend);
  // Convex Rec.709 gamut cone fast path: static 1-tap history + convex neighborhood blend cannot escape gamut.
  var resolved_rgb = clamp(raw_resolved, vec3f(0.0), vec3f(FP16_MAX_SAFE));
  if (motion_speed_px >= 2e-3 || any(raw_resolved < vec3f(0.0))) {
    resolved_rgb = eengine_rec2020_project_rec709_gamut(raw_resolved);
  }
  resolved_rgb = round_f16_rne_rgb(resolved_rgb);

  return AccumulateOutput(vec4f(resolved_rgb, lock), vec2f(next_ct, next_st));
}
`;

// ============================================================================
// < 1.0x Pass 1: Temporal/NativeTSR prepare (Scope 360, Internal Resolution)
// Bindings: 10 read textures <= 16, 2 uniforms <= 12, 3 storage buffers <= 8, 3 write storage textures <= 4.
// ============================================================================
export const NATIVE_TSR_PREPARE_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var input_depth: texture_depth_2d;
@group(0) @binding(1) var previous_depth: texture_depth_2d;
@group(0) @binding(2) var input_color: texture_2d<f32>;
@group(0) @binding(3) var temporal_seed: texture_2d<u32>;
@group(0) @binding(4) var response_or_mask: texture_2d<f32>;
@group(0) @binding(5) var current_identity: texture_2d<u32>;
@group(0) @binding(6) var previous_identity: texture_2d<u32>;
@group(0) @binding(7) var transparent_receiver: texture_2d<f32>;
@group(0) @binding(8) var transparency_mask: texture_2d<f32>;
@group(0) @binding(9) var reflection_virtual_motion: texture_2d<f32>;
@group(0) @binding(10) var linear_clamp: sampler;
@group(0) @binding(11) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(12) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(13) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(14) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(15) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(16) var dilated_velocity_out: texture_storage_2d<rg16float, write>;
@group(0) @binding(17) var tsr_meta_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(18) var curr_raw_luma_out: texture_storage_2d<r16float, write>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}
${DEPTH_DISOCCLUSION_HELPER_WGSL}

const USE_LDS_PREPARE: bool = true;
const TILE_STRIDE: u32 = 10u;
var<workgroup> tile_depth: array<f32, 100>;
var<workgroup> tile_luma: array<f32, 100>;

fn tile_depth_at(idx: u32) -> f32 {
  return tile_depth[idx];
}

fn tile_depth_offset(_pixel: vec2i, local_center: vec2i, d: vec2i) -> f32 {
  return tile_depth[u32(local_center.y + d.y) * TILE_STRIDE + u32(local_center.x + d.x)];
}

fn load_tile_luma(idx: u32) -> f32 {
  return abs(tile_luma[idx]);
}

fn tile_is_hashed(idx: u32) -> bool {
  return tile_luma[idx] < 0.0;
}

${TEMPORAL_PREPARE_CORE_WGSL}

fn physical_luma(coord: vec2i, inv_exp: f32) -> f32 {
  let rgb = sanitize_hdr(textureLoad(input_color, coord, 0).rgb);
  let y = dot(rgb, vec3f(0.2627, 0.6780, 0.0593)) * inv_exp;
  return clamp(y, 0.0, FP16_MAX_SAFE);
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let cur_exp_raw = pre_exposure[0];
  let inv_exp = select(1.0, 1.0 / cur_exp_raw, cur_exp_raw > 1e-6 && cur_exp_raw < 1e6);

  let tile_origin = vec2i(group_id.xy * 8u) - vec2i(TILE_BORDER);
  let pixel = vec2i(global_id.xy);
  let local_center = vec2i(local_id.xy) + vec2i(TILE_BORDER);
  let center_idx = u32(local_center.y) * TILE_STRIDE + u32(local_center.x);
  let own_coord = clamp_render_pixel(pixel);
  let center_depth = textureLoad(input_depth, own_coord, 0);
  let center_facts = textureLoad(response_or_mask, own_coord, 0);
  let center_luma = physical_luma(own_coord, inv_exp);
  tile_depth[center_idx] = center_depth;
  tile_luma[center_idx] = select(center_luma, -(center_luma + 1e-6), is_hashed_alpha_facts(center_facts));

  if (local_index < 36u) {
    var bx = 0u;
    var by = 0u;
    if (local_index < 10u) {
      bx = local_index;
      by = 0u;
    } else if (local_index < 20u) {
      bx = local_index - 10u;
      by = 9u;
    } else if (local_index < 28u) {
      bx = 0u;
      by = local_index - 19u;
    } else {
      bx = 9u;
      by = local_index - 27u;
    }
    let b_idx = by * TILE_STRIDE + bx;
    let b_coord = clamp_render_pixel(tile_origin + vec2i(i32(bx), i32(by)));
    tile_depth[b_idx] = textureLoad(input_depth, b_coord, 0);
    let b_luma = physical_luma(b_coord, inv_exp);
    let b_hashed = is_hashed_alpha_facts(textureLoad(response_or_mask, b_coord, 0));
    tile_luma[b_idx] = select(b_luma, -(b_luma + 1e-6), b_hashed);
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.resolution)) {
    return;
  }

  // Emit un-averaged point-sampled half-res physical luma (0 extra reads, 4x less VRAM/BW).
  // Exact 1x1 point samples preserve set-membership invariance for 5-tap sorted-set shading change
  // across subpixel jitter phases (2x2 box averaging / bilinear filtering creates synthetic intermediate
  // values on slanted/fractional edges that break sorted-set matching).
  if ((local_id.x & 1u) == 0u && (local_id.y & 1u) == 0u) {
    textureStore(curr_raw_luma_out, vec2i(global_id.xy >> vec2u(1u)), vec4f(center_luma, 0.0, 0.0, 0.0));
  }

  let prep = prepare_temporal_pixel(global_id.xy, local_center, center_depth, center_facts, center_luma);
  // Compact rg16float velocity (4 B/px, matches FSR3; |vel| > 4.0 encodes hard_invalid); pack thin_conf in tsr_meta.w.
  let vel_xy = select(prep.unjittered_motion, vec2f(1e4, 0.0), prep.hard_invalid);
  textureStore(
    dilated_velocity_out,
    pixel,
    vec4f(vel_xy, 0.0, 0.0)
  );
  textureStore(
    tsr_meta_out,
    pixel,
    vec4f(prep.total_disocc, prep.foliage_bernoulli, prep.reactive, prep.thin_conf)
  );
}
`;

// Shared BlockShadingChange + 4-frame log-luma instability + scene-luma reduction helpers.
const BLOCK_SHADING_HELPERS_WGSL = /* wgsl */ `
fn tsr_sort5(v: ptr<function, array<f32, 5>>) {
  var t: f32;
  t = min((*v)[0], (*v)[3]); (*v)[3] = max((*v)[0], (*v)[3]); (*v)[0] = t;
  t = min((*v)[1], (*v)[4]); (*v)[4] = max((*v)[1], (*v)[4]); (*v)[1] = t;
  t = min((*v)[0], (*v)[2]); (*v)[2] = max((*v)[0], (*v)[2]); (*v)[0] = t;
  t = min((*v)[1], (*v)[3]); (*v)[3] = max((*v)[1], (*v)[3]); (*v)[1] = t;
  t = min((*v)[0], (*v)[1]); (*v)[1] = max((*v)[0], (*v)[1]); (*v)[0] = t;
  t = min((*v)[2], (*v)[4]); (*v)[4] = max((*v)[2], (*v)[4]); (*v)[2] = t;
  t = min((*v)[1], (*v)[2]); (*v)[2] = max((*v)[1], (*v)[2]); (*v)[1] = t;
  t = min((*v)[3], (*v)[4]); (*v)[4] = max((*v)[3], (*v)[4]); (*v)[3] = t;
  t = min((*v)[2], (*v)[3]); (*v)[3] = max((*v)[2], (*v)[3]); (*v)[2] = t;
}

fn tsr_sorted5_diff(curr_in: array<f32, 5>, prev_in: array<f32, 5>) -> f32 {
  var curr = curr_in;
  var prev = prev_in;
  tsr_sort5(&curr);
  tsr_sort5(&prev);
  var min_diff = 65503.0;
  var a = 0;
  var b = 0;
  if (min(curr[4], prev[4]) > 1.175494351e-38) {
    for (var i = 0; i < 5 && min_diff < 65504.0; i++) {
      var diff = curr[a] - prev[b];
      if (abs(diff) > 0.000061) {
        diff = sign(diff) * (1.0 - min_divided_by_max(curr[a], prev[b], 0.0));
        if (abs(diff) < abs(min_diff)) {
          min_diff = diff;
        }
        if (curr[a] < prev[b]) {
          a = min(a + 1, 4);
        }
        if (curr[a] >= prev[b]) {
          b = min(b + 1, 4);
        }
      } else {
        min_diff = 65504.0;
      }
    }
  }
  return min_diff * select(0.0, 1.0, min_diff < 65503.0);
}

struct InstabilityLogResult {
  history_u8: vec4f,
  raw_flag: f32,
}

// 4-frame same-sign oscillation detector on compact rgba8unorm log2 de-exposed physical luma.
fn compute_luma_instability_log(prev_hist_u8: vec4f, current_luma: f32) -> InstabilityLogResult {
  let curr_u8 = encode_log_luma_u8(current_luma);
  let curr_log = decode_log_luma_u8(curr_u8);
  var instab = 0.0;
  if (prev_hist_u8.x > 0.0) {
    let h0 = decode_log_luma_u8(prev_hist_u8.x);
    let diff0 = curr_log - h0;
    let sim0 = exp2(-abs(diff0));
    var max_sim = sim0;
    if (sim0 < 0.995) {
      let hs = array<f32, 3>(prev_hist_u8.y, prev_hist_u8.z, prev_hist_u8.w);
      for (var i = 0; i < 3; i++) {
        if (hs[i] > 0.0) {
          let hi = decode_log_luma_u8(hs[i]);
          let di = curr_log - hi;
          let si = exp2(-abs(di));
          if (sign(diff0) == sign(di)) {
            max_sim = max(max_sim, si);
          }
        }
      }
      if (max_sim > sim0) {
        instab = 1.0;
      }
    }
  }
  let next_hist = vec4f(curr_u8, prev_hist_u8.x, prev_hist_u8.y, prev_hist_u8.z);
  let flag = select(0.0, instab, next_hist.w > 0.0);
  return InstabilityLogResult(next_hist, flag);
}

struct BlockRingEvalResult {
  packed: vec4u,
  block_shading: f32,
}

fn ring_get8(a: vec4f, b: vec4f, idx: u32) -> f32 {
  let lo = select(select(a.z, a.w, idx == 3u), select(a.x, a.y, idx == 1u), idx < 2u);
  let hi = select(select(b.z, b.w, idx == 7u), select(b.x, b.y, idx == 5u), idx < 6u);
  return select(hi, lo, idx < 4u);
}

fn evaluate_block_ring_and_steps(
  curr_log: f32,
  block_raw: f32,
  q_curr_sum: vec4f,
  q_prev_sum: vec4f,
  q_cnt: vec4f,
  motion_px: f32,
  prev_valid: bool,
  prev_packed: vec4u
) -> BlockRingEvalResult {
  if (!prev_valid) {
    let p_init = pack2x16float(vec2f(curr_log, curr_log));
    return BlockRingEvalResult(vec4u(p_init, p_init, p_init, p_init), 0.0);
  }
  let p0 = unpack2x16float(prev_packed.x);
  let p1 = unpack2x16float(prev_packed.y);
  let p2 = unpack2x16float(prev_packed.z);
  let p3 = unpack2x16float(prev_packed.w);
  let slot = params.frame_ring_slot & 7u;
  let r_lo = vec4f(
    select(p0.x, curr_log, slot == 0u),
    select(p0.y, curr_log, slot == 1u),
    select(p1.x, curr_log, slot == 2u),
    select(p1.y, curr_log, slot == 3u)
  );
  let r_hi = vec4f(
    select(p2.x, curr_log, slot == 4u),
    select(p2.y, curr_log, slot == 5u),
    select(p3.x, curr_log, slot == 6u),
    select(p3.y, curr_log, slot == 7u)
  );
  let out_packed = vec4u(
    pack2x16float(r_lo.xy),
    pack2x16float(r_lo.zw),
    pack2x16float(r_hi.xy),
    pack2x16float(r_hi.zw)
  );

  var block_shading = 0.0;
  if (params.reserved0 <= 0.5) {
    var ramp_shading = 0.0;
    var step_shading = 0.0;
    // Bit-exact gate: static_block = 1 - smoothstep(0.02, 0.12, motion_px) is strictly 0 for motion_px >= 0.12.
    if (motion_px < 0.12) {
      let oldest = ring_get8(r_lo, r_hi, (slot + 1u) & 7u);
      let net_ev = curr_log - oldest;
      let abs_net_ev = abs(net_ev);
      let net_sign = sign(net_ev);
      let min_real_step = max(0.008, abs_net_ev * 0.04);
      var total_var = 0.0;
      var max_step = 0.0;
      var step_same = 0u;
      var prev_v = oldest;
      for (var k = 1u; k < 8u; k++) {
        let cur_v = ring_get8(r_lo, r_hi, (slot + 1u + k) & 7u);
        let step_d = cur_v - prev_v;
        let abs_step = abs(step_d);
        total_var += abs_step;
        max_step = max(max_step, abs_step);
        if (sign(step_d) == net_sign && abs_step > min_real_step) {
          step_same += 1u;
        }
        prev_v = cur_v;
      }
      let straightness = abs_net_ev / max(total_var, 1e-4);
      let static_block = 1.0 - smoothstep(0.02, 0.12, motion_px);
      ramp_shading = select(
        0.0,
        smoothstep(0.08, 0.22, abs_net_ev) * static_block,
        straightness > 0.78 && step_same >= 5u && abs_net_ev > 0.08 && max_step <= abs_net_ev * 0.38
      );
      let q_valid = all(q_cnt > vec4f(3.5));
      if (q_valid) {
        let q_ev = log2(max(q_curr_sum, vec4f(1e-4)) / max(q_prev_sum, vec4f(1e-4)));
        let all_pos = all(q_ev > vec4f(1.0));
        let all_neg = all(q_ev < vec4f(-1.0));
        let min_abs_ev = min(min(abs(q_ev.x), abs(q_ev.y)), min(abs(q_ev.z), abs(q_ev.w)));
        let unan_ev = select(0.0, min_abs_ev, all_pos || all_neg);
        step_shading = smoothstep(1.10, 1.60, unan_ev) * static_block;
      }
    }
    if (motion_px < 2.0) {
      let eff_raw =
        mix(block_raw, smoothstep(0.48, 0.82, block_raw), smoothstep(0.04, 0.20, motion_px)) *
        (1.0 - smoothstep(0.80, 2.00, motion_px));
      block_shading = clamp(max(eff_raw, max(ramp_shading, step_shading)), 0.0, 1.0);
    }
  }
  return BlockRingEvalResult(out_packed, block_shading);
}
`;

// ============================================================================
// < 1.0x Pass 2: Temporal/NativeTSR block shading (Scope 375, ceil(in/4))
// Computes 5-tap sorted-set shading change + 8-frame TV straightness + 4-frame log-luma instability + scene_luma_stats.
// Bindings: 6 read textures <= 16, 1 uniform <= 12, 1 storage buffer <= 8, 3 write storage textures <= 4.
// ============================================================================
export const NATIVE_TSR_BLOCK_SHADING_WGSL = /* wgsl */ `
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var curr_raw_luma: texture_2d<f32>;
@group(0) @binding(1) var prev_raw_luma: texture_2d<f32>;
@group(0) @binding(2) var prev_block_memory: texture_2d<u32>;
@group(0) @binding(3) var dilated_velocity: texture_2d<f32>;
@group(0) @binding(4) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(5) var next_block_memory_out: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var shading_change_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(7) var<storage, read_write> scene_luma_stats: array<atomic<u32>>;
@group(0) @binding(8) var prev_luma_history: texture_2d<f32>;
@group(0) @binding(9) var prev_convergence: texture_2d<f32>;
@group(0) @binding(10) var linear_clamp: sampler;
@group(0) @binding(11) var next_luma_history_out: texture_storage_2d<rgba8unorm, write>;

${BLOCK_SHADING_HELPERS_WGSL}

// 18x18 half-res quadrant luma tile (16x16 interior for 8x8 workgroup of 4x4 blocks + 1-ring halo = 1.3 KiB LDS).
// Reduces per-block shading change from 16 pixels (96 curr + 80 prev fetches) to 4 hardware-bilinear 2x2 quadrants
// (4 curr + 20 prev fetches), matching FSR3's half-res mip1 shading change at 5x lower GPU time.
var<workgroup> wg_qluma: array<f32, 324>;
var<workgroup> wg_log_sum: array<f32, 64>;
var<workgroup> wg_log_cnt: array<u32, 64>;

fn clamp_render_pixel(p: vec2i, res_i: vec2i) -> vec2i {
  return clamp(p, vec2i(0), res_i - vec2i(1));
}

fn sample_curr_quad_luma(qp: vec2i, half_i: vec2i) -> f32 {
  return max(textureLoad(curr_raw_luma, clamp(qp, vec2i(0), half_i - vec2i(1)), 0).x, 0.000061);
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let res_i = vec2i(params.resolution);
  let half_dims = (params.resolution + vec2u(1u)) / vec2u(2u);
  let half_i = vec2i(half_dims);
  let block_dims = (params.resolution + vec2u(3u)) / vec2u(4u);

  // Fill 16x16 interior of 18x18 half-res quadrant LDS tile (exact 1:1 texel loads from half-res curr_raw_luma).
  let q_origin = vec2i(group_id.xy * 16u) - vec2i(1);
  let q_local_base = vec2i(local_id.xy * 2u) + vec2i(1);
  let q_global_base = vec2i(global_id.xy * 2u);
  var q_vals: array<f32, 4>;
  for (var qi = 0u; qi < 4u; qi++) {
    let off = vec2i(i32(qi & 1u), i32(qi >> 1u));
    let ql = sample_curr_quad_luma(q_global_base + off, half_i);
    q_vals[qi] = ql;
    let lc = q_local_base + off;
    wg_qluma[u32(lc.y) * 18u + u32(lc.x)] = ql;
  }
  // Fill 68 perimeter halo cells of 18x18 tile.
  for (var h_idx = local_index; h_idx < 68u; h_idx += 64u) {
    var hx = 0u;
    var hy = 0u;
    if (h_idx < 18u) {
      hx = h_idx; hy = 0u;
    } else if (h_idx < 36u) {
      hx = h_idx - 18u; hy = 17u;
    } else if (h_idx < 52u) {
      hx = 0u; hy = h_idx - 35u;
    } else {
      hx = 17u; hy = h_idx - 51u;
    }
    wg_qluma[hy * 18u + hx] = sample_curr_quad_luma(q_origin + vec2i(i32(hx), i32(hy)), half_i);
  }
  workgroupBarrier();

  let in_bounds = all(global_id.xy < block_dims);
  var thread_log_shifted = 0.0;
  var thread_cnt = 0u;

  if (in_bounds) {
    let linear_avg = (q_vals[0] + q_vals[1] + q_vals[2] + q_vals[3]) * 0.25;
    let curr_log = clamp(log2(max(linear_avg, 1e-4)), -14.0, 16.0);
    let inv_half = vec2f(1.0) / vec2f(max(half_dims, vec2u(1u)));
    let uv_lo = inv_half * 0.5;
    let uv_hi = vec2f(1.0) - uv_lo;

    var q_diff = vec4f(0.0);
    var q_sign = vec4f(0.0);
    var q_curr_sum = vec4f(0.0);
    var q_prev_sum = vec4f(0.0);
    var q_cnt = vec4f(0.0);
    var q_motions: array<vec2f, 4>;
    var block_motion = vec2f(0.0);
    var block_valid = false;

    for (var qi = 0u; qi < 4u; qi++) {
      let off = vec2i(i32(qi & 1u), i32(qi >> 1u));
      let qp = q_global_base + off;
      let q_px = clamp_render_pixel(qp * 2, res_i);
      let raw_m = textureLoad(dilated_velocity, q_px, 0).xy;
      let m_valid = all(abs(raw_m) <= vec2f(4.0));
      let m = select(vec2f(0.0), raw_m, m_valid);
      q_motions[qi] = m;
      if (qi == 0u) {
        block_motion = m;
        block_valid = m_valid;
      }
      let q_mask = vec4f(f32(qi == 0u), f32(qi == 1u), f32(qi == 2u), f32(qi == 3u));
      if (params.history_valid != 0u && m_valid) {
        let qp_uv = (vec2f(qp) + vec2f(0.5)) * inv_half;
        let prev_uv = qp_uv - m - params.jitter_delta_uv;
        if (all(prev_uv >= vec2f(0.0)) && all(prev_uv <= vec2f(1.0))) {
          let lc = q_local_base + off;
          let idx_c = u32(lc.y) * 18u + u32(lc.x);
          let c5 = array<f32, 5>(
            wg_qluma[idx_c],
            wg_qluma[idx_c - 1u],
            wg_qluma[idx_c + 1u],
            wg_qluma[idx_c - 18u],
            wg_qluma[idx_c + 18u]
          );
          let prev_base = vec2i(floor(prev_uv * vec2f(half_dims)));
          let prev_max = half_i - vec2i(1);
          let p5 = array<f32, 5>(
            max(textureLoad(prev_raw_luma, clamp(prev_base, vec2i(0), prev_max), 0).x, 0.000061),
            max(textureLoad(prev_raw_luma, clamp(prev_base + vec2i(-1, 0), vec2i(0), prev_max), 0).x, 0.000061),
            max(textureLoad(prev_raw_luma, clamp(prev_base + vec2i(1, 0), vec2i(0), prev_max), 0).x, 0.000061),
            max(textureLoad(prev_raw_luma, clamp(prev_base + vec2i(0, -1), vec2i(0), prev_max), 0).x, 0.000061),
            max(textureLoad(prev_raw_luma, clamp(prev_base + vec2i(0, 1), vec2i(0), prev_max), 0).x, 0.000061)
          );
          let d = tsr_sorted5_diff(c5, p5);
          let sd_val = select(0.0, sign(d), d != 0.0);
          q_diff += q_mask * d;
          q_sign += q_mask * sd_val;
          q_curr_sum += q_mask * (c5[0] * 4.0);
          q_prev_sum += q_mask * (p5[0] * 4.0);
          q_cnt += q_mask * 4.0;
        }
      } else {
        q_curr_sum += q_mask * (q_vals[qi] * 4.0);
      }
    }

    let diff_avg = (q_diff.x + q_diff.y + q_diff.z + q_diff.w) * 0.25;
    let sign_avg = (q_sign.x + q_sign.y + q_sign.z + q_sign.w) * 0.25;
    let block_raw = clamp(abs(diff_avg * sign_avg), 0.0, 1.0);

    let block_uv = (vec2f(global_id.xy) + vec2f(0.5)) / vec2f(block_dims);
    let prev_uv_blk = block_uv - block_motion;
    let motion_px = length(block_motion * vec2f(params.output_resolution));
    let prev_ok = params.history_valid != 0u && block_valid && inside_unit_uv(prev_uv_blk);
    var prev_packed = vec4u(0u);
    if (prev_ok) {
      let prev_coord = clamp(vec2i(floor(prev_uv_blk * vec2f(block_dims))), vec2i(0), vec2i(block_dims) - vec2i(1));
      prev_packed = textureLoad(prev_block_memory, prev_coord, 0);
    }

    let ring_res = evaluate_block_ring_and_steps(
      curr_log,
      block_raw,
      q_curr_sum,
      q_prev_sum,
      q_cnt,
      motion_px,
      prev_ok,
      prev_packed
    );
    let block_shading = ring_res.block_shading;
    let packed_sc = select(0.0, clamp(block_shading, 0.0, 1.0), prev_ok && params.reserved0 <= 0.5);

    textureStore(next_block_memory_out, vec2i(global_id.xy), ring_res.packed);

    // Zero-extra-read 4x4-block Jacobian det(I - dm/dx) packed into shading_change_out.z (16x fewer threads,
    // eliminates 2nd workgroupBarrier() + tile_motion LDS in both Prepare and 1xFused!).
    let q_dm_dx = clamp(
      ((q_motions[1] - q_motions[0]) + (q_motions[3] - q_motions[2])) * (0.25 * vec2f(params.resolution)),
      vec2f(-0.45),
      vec2f(0.45)
    );
    let q_dm_dy = clamp(
      ((q_motions[2] - q_motions[0]) + (q_motions[3] - q_motions[1])) * (0.25 * vec2f(params.resolution)),
      vec2f(-0.45),
      vec2f(0.45)
    );
    let block_det_j = clamp((1.0 - q_dm_dx.x) * (1.0 - q_dm_dy.y) - q_dm_dy.x * q_dm_dx.y, 0.25, 1.0);

    for (var qi = 0u; qi < 4u; qi++) {
      let qp = q_global_base + vec2i(i32(qi & 1u), i32(qi >> 1u));
      if (all(vec2u(qp) < half_dims)) {
        let qp_uv = (vec2f(qp) + vec2f(0.5)) * inv_half;
        let qm = q_motions[qi];
        let q_speed = length(qm * vec2f(params.output_resolution));
        let prev_l_uv = qp_uv - qm;
        let instab_static_w = 1.0 - smoothstep(0.02, 0.20, q_speed);
        var lres = InstabilityLogResult(vec4f(encode_log_luma_u8(q_vals[qi]), 0.0, 0.0, 0.0), 0.0);
        if (q_speed < 0.20 && params.history_valid != 0u && inside_unit_uv(prev_l_uv) && block_shading < 0.25) {
          let conv_c = textureSampleLevel(
            prev_convergence,
            linear_clamp,
            clamp(prev_l_uv, params.inv_output_resolution * 0.5, vec2f(1.0) - params.inv_output_resolution * 0.5),
            0.0
          ).x;
          if (conv_c > 0.85) {
            let ph = textureSampleLevel(
              prev_luma_history,
              linear_clamp,
              clamp(prev_l_uv, inv_half * 0.5, vec2f(1.0) - inv_half * 0.5),
              0.0
            );
            lres = compute_luma_instability_log(ph, q_vals[qi]);
          }
        }
        let filtered_instab = clamp(lres.raw_flag * instab_static_w * (1.0 - block_shading), 0.0, 1.0);
        textureStore(next_luma_history_out, qp, lres.history_u8);
        textureStore(
          shading_change_out,
          qp,
          vec4f(packed_sc, filtered_instab, block_det_j, 1.0)
        );
      }
    }

    thread_log_shifted = clamp(curr_log, -6.0, 16.0) + 6.0;
    thread_cnt = 1u;
  }

  wg_log_sum[local_index] = thread_log_shifted;
  wg_log_cnt[local_index] = thread_cnt;
  workgroupBarrier();
  if (local_index < 32u) { wg_log_sum[local_index] += wg_log_sum[local_index + 32u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 32u]; }
  workgroupBarrier();
  if (local_index < 16u) { wg_log_sum[local_index] += wg_log_sum[local_index + 16u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 16u]; }
  workgroupBarrier();
  if (local_index < 8u) { wg_log_sum[local_index] += wg_log_sum[local_index + 8u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 8u]; }
  workgroupBarrier();
  if (local_index < 4u) { wg_log_sum[local_index] += wg_log_sum[local_index + 4u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 4u]; }
  workgroupBarrier();
  if (local_index < 2u) { wg_log_sum[local_index] += wg_log_sum[local_index + 2u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 2u]; }
  workgroupBarrier();
  if (local_index == 0u) {
    let total_cnt = wg_log_cnt[0] + wg_log_cnt[1];
    if (total_cnt > 0u) {
      let total_log = wg_log_sum[0] + wg_log_sum[1];
      atomicAdd(&scene_luma_stats[0], u32(round(total_log * 16.0)));
      atomicAdd(&scene_luma_stats[1], total_cnt);
    }
  }
}
`;

// ============================================================================
// 1:1 Pass 1: Unified PreLuma + BlockShadingChange + LumaInstability (Scope 375, ceil(out/4))
// Computes exact same 5-tap sorted-set shading change + 8-frame TV straightness + 4-frame log-luma instability
// + ISO-100 scene_luma_stats directly from input_color with ZERO full-res intermediate Prepare textures!
// Bindings: 8 read textures <= 16, 2 uniforms <= 12, 4 storage buffers <= 8, 4 write storage textures <= 4.
// ============================================================================
export function buildNativeTsr1xBlockShadingWgsl(useSubgroups = false): string {
  return /* wgsl */ `${useSubgroups ? "enable subgroups;\n" : ""}
override IS_STATIC_CAMERA: u32 = 0u;
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var input_color: texture_2d<f32>;
@group(0) @binding(1) var input_depth: texture_depth_2d;
@group(0) @binding(2) var temporal_seed: texture_2d<u32>;
@group(0) @binding(3) var current_identity: texture_2d<u32>;
@group(0) @binding(4) var prev_raw_luma: texture_2d<f32>;
@group(0) @binding(5) var prev_block_memory: texture_2d<u32>;
@group(0) @binding(6) var prev_luma_history: texture_2d<f32>;
@group(0) @binding(7) var prev_convergence: texture_2d<f32>;
@group(0) @binding(8) var linear_clamp: sampler;
@group(0) @binding(9) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(10) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(11) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(12) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(13) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(14) var<storage, read_write> scene_luma_stats: array<atomic<u32>>;
@group(0) @binding(15) var next_block_memory_out: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(16) var shading_change_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(17) var next_luma_history_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(18) var curr_raw_luma_out: texture_storage_2d<r16float, write>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}
${BLOCK_SHADING_HELPERS_WGSL}

// 18x18 half-res quadrant luma tile (1.3 KiB) + 18x18 static prev_raw_luma tile (1.3 KiB) + 8x8 block motion LDS (0.5 KiB).
var<workgroup> wg_qluma: array<f32, 324>;
var<workgroup> wg_prev_qluma: array<f32, 324>;
var<workgroup> wg_bmotion: array<vec2f, 64>;
${useSubgroups ? "" : "var<workgroup> wg_log_sum: array<f32, 64>;\nvar<workgroup> wg_log_cnt: array<u32, 64>;"}

fn clamp_px(p: vec2i, res_i: vec2i) -> vec2i {
  return clamp(p, vec2i(0), res_i - vec2i(1));
}

// Exact 1x1 point sample at (qp * 2) -> 4x fewer input_color fetches AND preserves set-membership invariance
// for 5-tap sorted-set shading change across subpixel jitter phases (zero synthetic 2x2 edge averages).
fn load_phys_luma_2x2(qp: vec2i, res_i: vec2i, inv_exp: f32) -> f32 {
  let rgb = sanitize_hdr(textureLoad(input_color, clamp_px(qp * 2, res_i), 0).rgb);
  let y = dot(rgb, vec3f(0.2627, 0.6780, 0.0593)) * inv_exp;
  return max(clamp(y, 0.0, FP16_MAX_SAFE), 0.000061);
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let res_i = vec2i(params.resolution);
  let half_dims = (params.resolution + vec2u(1u)) / vec2u(2u);
  let half_i = vec2i(half_dims);
  let half_f = vec2f(half_dims);
  let block_dims = (params.resolution + vec2u(3u)) / vec2u(4u);
  let cur_exp_raw = pre_exposure[0];
  let inv_exp = select(1.0, 1.0 / cur_exp_raw, cur_exp_raw > 1e-6 && cur_exp_raw < 1e6);

  // Stage 0: Single temporal_reproject_pixel per 4x4 block BEFORE live quadrant accumulators (cuts 4x reprojections
  // and drops peak VGPRs from 83 -> ~56, sharing block motion via wg_bmotion before the existing single barrier!).
  let q_global_base = vec2i(global_id.xy * 2u);
  let blk_px = clamp_px(q_global_base * 2 + vec2i(1, 1), res_i);
  let blk_sid = textureLoad(current_identity, blk_px, 0).x;
  let blk_depth = textureLoad(input_depth, blk_px, 0);
  let blk_reproj = temporal_reproject_pixel(vec2u(blk_px), blk_depth, blk_sid);
  let block_valid = blk_reproj.valid;
  let block_motion = select(vec2f(0.0), blk_reproj.motion - params.jitter_delta_uv, block_valid);
  wg_bmotion[local_index] = block_motion;

  // Fill 16x16 interior of 18x18 quadrant LDS tile (4 quadrants per thread = 16 pixels).
  let q_origin = vec2i(group_id.xy * 16u) - vec2i(1);
  let q_local_base = vec2i(local_id.xy * 2u) + vec2i(1);
  let prev_max_wg = half_i - vec2i(1);
  let j_shift = vec2i(floor(vec2f(0.5) - params.jitter_delta_uv * half_f));
  let static_prev_lds = IS_STATIC_CAMERA != 0u && params.history_valid != 0u;
  var q_vals: array<f32, 4>;
  for (var qi = 0u; qi < 4u; qi++) {
    let off = vec2i(i32(qi & 1u), i32(qi >> 1u));
    let qp = q_global_base + off;
    let ql = load_phys_luma_2x2(qp, res_i, inv_exp);
    q_vals[qi] = ql;
    let lc = q_local_base + off;
    let lds_at = u32(lc.y) * 18u + u32(lc.x);
    wg_qluma[lds_at] = ql;
    if (static_prev_lds) {
      wg_prev_qluma[lds_at] = max(textureLoad(prev_raw_luma, clamp(qp + j_shift, vec2i(0), prev_max_wg), 0).x, 0.000061);
    }
    if (all(vec2u(qp) < half_dims)) {
      textureStore(curr_raw_luma_out, qp, vec4f(ql, 0.0, 0.0, 0.0));
    }
  }
  // Fill 68 perimeter halo cells of 18x18 tile (top 18 + bottom 18 + left 16 + right 16 = 68).
  for (var h_idx = local_index; h_idx < 68u; h_idx += 64u) {
    var hx = 0u;
    var hy = 0u;
    if (h_idx < 18u) {
      hx = h_idx; hy = 0u;
    } else if (h_idx < 36u) {
      hx = h_idx - 18u; hy = 17u;
    } else if (h_idx < 52u) {
      hx = 0u; hy = h_idx - 35u;
    } else {
      hx = 17u; hy = h_idx - 51u;
    }
    let hq = q_origin + vec2i(i32(hx), i32(hy));
    let h_slot = hy * 18u + hx;
    wg_qluma[h_slot] = load_phys_luma_2x2(hq, res_i, inv_exp);
    if (static_prev_lds) {
      wg_prev_qluma[h_slot] = max(textureLoad(prev_raw_luma, clamp(hq + j_shift, vec2i(0), prev_max_wg), 0).x, 0.000061);
    }
  }
  workgroupBarrier();

  let in_bounds = all(global_id.xy < block_dims);
  var thread_log_shifted = 0.0;
  var thread_cnt = 0u;

  if (in_bounds) {
    let linear_avg = (q_vals[0] + q_vals[1] + q_vals[2] + q_vals[3]) * 0.25;
    let curr_log = clamp(log2(max(linear_avg, 1e-4)), -14.0, 16.0);
    let inv_half = vec2f(1.0) / max(half_f, vec2f(1.0));

    let block_uv = (vec2f(global_id.xy) + vec2f(0.5)) / vec2f(block_dims);
    let prev_uv_blk = block_uv - block_motion;
    let motion_px = length(block_motion * vec2f(params.output_resolution));
    let prev_ok = params.history_valid != 0u && block_valid && inside_unit_uv(prev_uv_blk);

    var q_diff = vec4f(0.0);
    var q_sign = vec4f(0.0);
    var q_curr_sum = vec4f(0.0);
    var q_prev_sum = vec4f(0.0);
    var q_cnt = vec4f(0.0);

    // Bit-exact gate: block_shading eff_raw is multiplied by (1 - smoothstep(0.80, 2.00, motion_px)) == 0
    // when motion_px >= 2.0, so skip all 20 prev_raw_luma loads & 4x sorted5 networks on fast motion!
    // When motion_px < 2.0, all 4 quadrants share identical block_motion, so their 4x 5-tap crosses
    // cover only 12 unique prev_raw_luma texels (-40% loads on static/slow frames!).
    if (params.history_valid != 0u && block_valid && motion_px < 2.0) {
      let prev_max = prev_max_wg;
      let qp0_uv = (vec2f(q_global_base) + vec2f(0.5)) * inv_half;
      let prev0_uv = qp0_uv - block_motion - params.jitter_delta_uv;
      let pbase = vec2i(floor(prev0_uv * vec2f(half_dims)));
      var p_10: f32; var p_20: f32;
      var p_01: f32; var p_11: f32; var p_21: f32; var p_31: f32;
      var p_02: f32; var p_12: f32; var p_22: f32; var p_32: f32;
      var p_13: f32; var p_23: f32;
      if (static_prev_lds && all(pbase == q_global_base + j_shift)) {
        let idx0 = u32(q_local_base.y) * 18u + u32(q_local_base.x);
        p_10 = wg_prev_qluma[idx0 - 18u];
        p_20 = wg_prev_qluma[idx0 - 17u];
        p_01 = wg_prev_qluma[idx0 - 1u];
        p_11 = wg_prev_qluma[idx0];
        p_21 = wg_prev_qluma[idx0 + 1u];
        p_31 = wg_prev_qluma[idx0 + 2u];
        p_02 = wg_prev_qluma[idx0 + 17u];
        p_12 = wg_prev_qluma[idx0 + 18u];
        p_22 = wg_prev_qluma[idx0 + 19u];
        p_32 = wg_prev_qluma[idx0 + 20u];
        p_13 = wg_prev_qluma[idx0 + 36u];
        p_23 = wg_prev_qluma[idx0 + 37u];
      } else {
        p_10 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(0, -1), vec2i(0), prev_max), 0).x, 0.000061);
        p_20 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(1, -1), vec2i(0), prev_max), 0).x, 0.000061);
        p_01 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(-1, 0), vec2i(0), prev_max), 0).x, 0.000061);
        p_11 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(0, 0), vec2i(0), prev_max), 0).x, 0.000061);
        p_21 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(1, 0), vec2i(0), prev_max), 0).x, 0.000061);
        p_31 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(2, 0), vec2i(0), prev_max), 0).x, 0.000061);
        p_02 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(-1, 1), vec2i(0), prev_max), 0).x, 0.000061);
        p_12 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(0, 1), vec2i(0), prev_max), 0).x, 0.000061);
        p_22 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(1, 1), vec2i(0), prev_max), 0).x, 0.000061);
        p_32 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(2, 1), vec2i(0), prev_max), 0).x, 0.000061);
        p_13 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(0, 2), vec2i(0), prev_max), 0).x, 0.000061);
        p_23 = max(textureLoad(prev_raw_luma, clamp(pbase + vec2i(1, 2), vec2i(0), prev_max), 0).x, 0.000061);
      }

      let n_quads = select(4u, 0u, params.resolution.x == 0u);
      for (var qi = 0u; qi < n_quads; qi++) {
        let off = vec2i(i32(qi & 1u), i32(qi >> 1u));
        let prev_uv = prev0_uv + vec2f(off) * inv_half;
        if (all(prev_uv >= vec2f(0.0)) && all(prev_uv <= vec2f(1.0))) {
          let lc = q_local_base + off;
          let idx_c = u32(lc.y) * 18u + u32(lc.x);
          let c5 = array<f32, 5>(
            wg_qluma[idx_c],
            wg_qluma[idx_c - 1u],
            wg_qluma[idx_c + 1u],
            wg_qluma[idx_c - 18u],
            wg_qluma[idx_c + 18u]
          );
          var p5: array<f32, 5>;
          if (qi == 0u) {
            p5 = array<f32, 5>(p_11, p_01, p_21, p_10, p_12);
          } else if (qi == 1u) {
            p5 = array<f32, 5>(p_21, p_11, p_31, p_20, p_22);
          } else if (qi == 2u) {
            p5 = array<f32, 5>(p_12, p_02, p_22, p_11, p_13);
          } else {
            p5 = array<f32, 5>(p_22, p_12, p_32, p_21, p_23);
          }
          let d = tsr_sorted5_diff(c5, p5);
          let sd_val = select(0.0, sign(d), d != 0.0);
          let q_mask = vec4f(f32(qi == 0u), f32(qi == 1u), f32(qi == 2u), f32(qi == 3u));
          q_diff += q_mask * d;
          q_sign += q_mask * sd_val;
          q_curr_sum += q_mask * (c5[0] * 4.0);
          q_prev_sum += q_mask * (p5[0] * 4.0);
          q_cnt += q_mask * 4.0;
        }
      }
    }

    let diff_avg = (q_diff.x + q_diff.y + q_diff.z + q_diff.w) * 0.25;
    let sign_avg = (q_sign.x + q_sign.y + q_sign.z + q_sign.w) * 0.25;
    let block_raw = clamp(abs(diff_avg * sign_avg), 0.0, 1.0);

    var prev_packed = vec4u(0u);
    if (prev_ok) {
      let prev_coord = clamp(vec2i(floor(prev_uv_blk * vec2f(block_dims))), vec2i(0), vec2i(block_dims) - vec2i(1));
      prev_packed = textureLoad(prev_block_memory, prev_coord, 0);
    }

    let ring_res = evaluate_block_ring_and_steps(
      curr_log,
      block_raw,
      q_curr_sum,
      q_prev_sum,
      q_cnt,
      motion_px,
      prev_ok,
      prev_packed
    );
    let block_shading = ring_res.block_shading;
    let packed_sc = select(0.0, clamp(block_shading, 0.0, 1.0), prev_ok && params.reserved0 <= 0.5);

    textureStore(next_block_memory_out, vec2i(global_id.xy), ring_res.packed);

    // Zero-extra-read 4x4-block Jacobian det(I - dm/dx) from neighbor wg_bmotion in 8x8 LDS tile.
    let lx = local_id.x;
    let ly = local_id.y;
    let xm = wg_bmotion[ly * 8u + select(lx - 1u, 0u, lx == 0u)];
    let xp = wg_bmotion[ly * 8u + min(lx + 1u, 7u)];
    let ym = wg_bmotion[select(ly - 1u, 0u, ly == 0u) * 8u + lx];
    let yp = wg_bmotion[min(ly + 1u, 7u) * 8u + lx];
    let dx_span = f32(min(lx + 1u, 7u) - select(lx - 1u, 0u, lx == 0u)) * 4.0;
    let dy_span = f32(min(ly + 1u, 7u) - select(ly - 1u, 0u, ly == 0u)) * 4.0;
    let q_dm_dx = clamp((xp - xm) * (vec2f(params.resolution) / max(dx_span, 4.0)), vec2f(-0.45), vec2f(0.45));
    let q_dm_dy = clamp((yp - ym) * (vec2f(params.resolution) / max(dy_span, 4.0)), vec2f(-0.45), vec2f(0.45));
    let block_det_j = clamp((1.0 - q_dm_dx.x) * (1.0 - q_dm_dy.y) - q_dm_dy.x * q_dm_dx.y, 0.25, 1.0);

    let instab_static_w = 1.0 - smoothstep(0.02, 0.20, motion_px);
    let static_blk = motion_px < 0.05;
    let out_max_i = vec2i(params.output_resolution) - vec2i(1);
    for (var qi = 0u; qi < 4u; qi++) {
      let qp = q_global_base + vec2i(i32(qi & 1u), i32(qi >> 1u));
      if (all(vec2u(qp) < half_dims)) {
        let qp_uv = (vec2f(qp) + vec2f(0.5)) * inv_half;
        let prev_l_uv = qp_uv - block_motion;
        var lres = InstabilityLogResult(vec4f(encode_log_luma_u8(q_vals[qi]), 0.0, 0.0, 0.0), 0.0);
        if (motion_px < 0.20 && params.history_valid != 0u && inside_unit_uv(prev_l_uv) && block_shading < 0.25) {
          var conv_c = 0.0;
          if (static_blk) {
            conv_c = textureLoad(prev_convergence, clamp(qp * 2, vec2i(0), out_max_i), 0).x;
          } else {
            conv_c = textureSampleLevel(
              prev_convergence,
              linear_clamp,
              clamp(prev_l_uv, params.inv_output_resolution * 0.5, vec2f(1.0) - params.inv_output_resolution * 0.5),
              0.0
            ).x;
          }
          if (conv_c > 0.85) {
            var ph: vec4f;
            if (static_blk) {
              ph = textureLoad(prev_luma_history, qp, 0);
            } else {
              ph = textureSampleLevel(
                prev_luma_history,
                linear_clamp,
                clamp(prev_l_uv, inv_half * 0.5, vec2f(1.0) - inv_half * 0.5),
                0.0
              );
            }
            lres = compute_luma_instability_log(ph, q_vals[qi]);
          }
        }
        let filtered_instab = clamp(lres.raw_flag * instab_static_w * (1.0 - block_shading), 0.0, 1.0);
        textureStore(next_luma_history_out, qp, lres.history_u8);
        textureStore(
          shading_change_out,
          qp,
          vec4f(packed_sc, filtered_instab, block_det_j, 1.0)
        );
      }
    }

    thread_log_shifted = clamp(curr_log, -6.0, 16.0) + 6.0;
    thread_cnt = 1u;
  }

${
  useSubgroups
    ? `  // 0-barrier warp-level atomic reduction via subgroupAdd (deletes all 6 workgroupBarrier()s!).
  let sg_log = subgroupAdd(thread_log_shifted);
  let sg_cnt = subgroupAdd(thread_cnt);
  let is_elect = subgroupElect();
  if (sg_cnt > 0u && is_elect) {
    atomicAdd(&scene_luma_stats[0], u32(round(sg_log * 16.0)));
    atomicAdd(&scene_luma_stats[1], sg_cnt);
  }`
    : `  wg_log_sum[local_index] = thread_log_shifted;
  wg_log_cnt[local_index] = thread_cnt;
  workgroupBarrier();
  if (local_index < 32u) { wg_log_sum[local_index] += wg_log_sum[local_index + 32u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 32u]; }
  workgroupBarrier();
  if (local_index < 16u) { wg_log_sum[local_index] += wg_log_sum[local_index + 16u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 16u]; }
  workgroupBarrier();
  if (local_index < 8u) { wg_log_sum[local_index] += wg_log_sum[local_index + 8u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 8u]; }
  workgroupBarrier();
  if (local_index < 4u) { wg_log_sum[local_index] += wg_log_sum[local_index + 4u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 4u]; }
  workgroupBarrier();
  if (local_index < 2u) { wg_log_sum[local_index] += wg_log_sum[local_index + 2u]; wg_log_cnt[local_index] += wg_log_cnt[local_index + 2u]; }
  workgroupBarrier();
  if (local_index == 0u) {
    let total_cnt = wg_log_cnt[0] + wg_log_cnt[1];
    if (total_cnt > 0u) {
      let total_log = wg_log_sum[0] + wg_log_sum[1];
      atomicAdd(&scene_luma_stats[0], u32(round(total_log * 16.0)));
      atomicAdd(&scene_luma_stats[1], total_cnt);
    }
  }`
}
}
`;
}

export const NATIVE_TSR_1X_BLOCK_SHADING_WGSL = buildNativeTsr1xBlockShadingWgsl(false);

// ============================================================================
// < 1.0x Pass 3: Temporal/NativeTSR accumulate (Scope 361, Output Resolution)
// Bindings: 8 read textures <= 16, 2 uniforms <= 12, 4 storage buffers <= 8, 2 write storage textures <= 4.
// ============================================================================
export const NATIVE_TSR_ACCUMULATE_WGSL = /* wgsl */ `
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var input_color: texture_2d<f32>;
@group(0) @binding(1) var previous_history: texture_2d<f32>;
@group(0) @binding(2) var dilated_velocity: texture_2d<f32>;
@group(0) @binding(3) var tsr_meta: texture_2d<f32>;
@group(0) @binding(4) var shading_change_tex: texture_2d<f32>;
@group(0) @binding(5) var prev_convergence: texture_2d<f32>;
@group(0) @binding(6) var linear_clamp: sampler;
@group(0) @binding(7) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(8) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(9) var<storage, read> prior_exposure: array<f32>;
@group(0) @binding(10) var output_history: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var next_convergence: texture_storage_2d<rg8unorm, write>;
@group(0) @binding(12) var<storage, read> scene_luma_stats: array<u32>;
@group(0) @binding(13) var<storage, read> resurrect_buf: array<u32>;
@group(0) @binding(14) var input_depth: texture_depth_2d;
@group(0) @binding(15) var current_identity: texture_2d<u32>;
@group(0) @binding(16) var<uniform> seed_view: NativeTemporalSeedView;

${HISTORY_SAMPLE_CATMULL_ROM_5TAP_WGSL}

fn clamp_render_pixel(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(params.resolution) - vec2i(1));
}

fn load_input_ycocg(coord: vec2i) -> vec3f {
  let safe_hdr = sanitize_hdr(textureLoad(input_color, coord, 0).rgb);
  return rgb_to_ycocg(safe_hdr);
}

// Cold-branch (<0.5% pixels) cross-neighbor velocity continuity check for slow-edge guard.
fn sample_slow_edge_flow_uniformity(pixel: vec2i, unjittered_motion: vec2f, motion_speed_px: f32) -> f32 {
  let vp = clamp_render_pixel(vec2i(floor((vec2f(pixel) + vec2f(0.5)) * params.downscale_factor)));
  let out_f = vec2f(params.output_resolution);
  let v_l = textureLoad(dilated_velocity, clamp_render_pixel(vp + vec2i(-1, 0)), 0).xy;
  let v_r = textureLoad(dilated_velocity, clamp_render_pixel(vp + vec2i(1, 0)), 0).xy;
  let v_t = textureLoad(dilated_velocity, clamp_render_pixel(vp + vec2i(0, -1)), 0).xy;
  let v_b = textureLoad(dilated_velocity, clamp_render_pixel(vp + vec2i(0, 1)), 0).xy;
  let d_lr = max(length((v_l - unjittered_motion) * out_f), length((v_r - unjittered_motion) * out_f));
  let d_tb = max(length((v_t - unjittered_motion) * out_f), length((v_b - unjittered_motion) * out_f));
  let max_dv = max(d_lr, d_tb);
  return 1.0 - smoothstep(0.15, 0.45, max_dv / max(motion_speed_px, 0.05));
}

const IS_SUB_NATIVE: bool = true;
const TSR_LDS_MAX_DIM: u32 = 10u;
var<workgroup> tsr_tile_ycocg: array<vec4f, 100>;

fn tsr_tile_sample(_tile_origin: vec2i, local_p: vec2i, tile_stride: u32) -> vec4f {
  return tsr_tile_ycocg[u32(local_p.y) * tile_stride + u32(local_p.x)];
}

${TEMPORAL_RESURRECTION_LOOKUP_WGSL}
${TEMPORAL_RESURRECTION_AND_ACCUMULATE_CORE_WGSL}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let wg_min_dst = vec2f(group_id.xy * 8u) + vec2f(0.5);
  let wg_max_dst = vec2f(group_id.xy * 8u + vec2u(7u)) + vec2f(0.5);
  let wg_min_near = vec2i(floor(wg_min_dst * params.downscale_factor + params.jitter_offset));
  let wg_max_near = vec2i(floor(wg_max_dst * params.downscale_factor + params.jitter_offset));
  let tile_origin = wg_min_near - vec2i(1);
  let raw_dim = max(wg_max_near - wg_min_near + vec2i(3), vec2i(1));
  let tile_dim = min(vec2u(raw_dim), vec2u(TSR_LDS_MAX_DIM));
  let render_res = vec2i(params.resolution);

  // Zero-idiv fast LDS fill for <= 0.75x (100% of 0.67x/0.58x/0.50x tiles have tile_dim <= 8x8).
  if (tile_dim.x <= 8u && tile_dim.y <= 8u) {
    if (all(local_id.xy < tile_dim)) {
      let sample_pos = tile_origin + vec2i(local_id.xy);
      let on_screen = all(sample_pos >= vec2i(0)) && all(sample_pos < render_res);
      tsr_tile_ycocg[local_id.y * tile_dim.x + local_id.x] =
        vec4f(load_input_ycocg(clamp_render_pixel(sample_pos)), select(0.0, 1.0, on_screen));
    }
  } else {
    let tile_count = tile_dim.x * tile_dim.y;
    for (var idx = local_index; idx < tile_count; idx += 64u) {
      let offset = vec2i(i32(idx % tile_dim.x), i32(idx / tile_dim.x));
      let sample_pos = tile_origin + offset;
      let on_screen = all(sample_pos >= vec2i(0)) && all(sample_pos < render_res);
      tsr_tile_ycocg[idx] = vec4f(load_input_ycocg(clamp_render_pixel(sample_pos)), select(0.0, 1.0, on_screen));
    }
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.output_resolution)) {
    return;
  }

  let pixel = vec2i(global_id.xy);
  let destination = vec2f(pixel) + vec2f(0.5);
  let source_position = destination * params.downscale_factor;
  let input_position = vec2i(floor(source_position));
  let nearest_input = vec2i(floor(source_position + params.jitter_offset));

  // Single compact rg16float dilated_velocity load (4 B/px; hard_invalid via |vel| > 4.0); thin_conf packed in tsr_meta.w.
  let vel_px = clamp_render_pixel(input_position);
  let vel_data = textureLoad(dilated_velocity, vel_px, 0);
  let hard_invalid = any(abs(vel_data.xy) > vec2f(4.0));
  let unjittered_motion = select(vel_data.xy, vec2f(0.0), hard_invalid);
  let meta_px = clamp_render_pixel(nearest_input);

  let jittered_meta_uv = clamp(
    (source_position + params.jitter_offset) * params.inv_resolution,
    params.inv_resolution * 0.5,
    vec2f(1.0) - params.inv_resolution * 0.5
  );
  let tsr_masks = textureSampleLevel(tsr_meta, linear_clamp, jittered_meta_uv, 0.0);
  var disocclusion = clamp(tsr_masks.x, 0.0, 1.0);
  if (disocclusion > 0.10) {
    let disocc_point = clamp(textureLoad(tsr_meta, meta_px, 0).x, 0.0, 1.0);
    disocclusion = max(disocclusion, select(0.0, disocc_point, disocc_point > 0.75));
  }
  let foliage_bernoulli = clamp(tsr_masks.y, 0.0, 1.0);
  let reactive = clamp(tsr_masks.z, 0.0, 1.0);
  let thin_conf = clamp(tsr_masks.w, 0.0, 1.0);
  var farthest_view_z = FP16_MAX_SAFE;
  if ((params.flags & FLAG_REVERT_UNIFIED) != 0u) {
    farthest_view_z = min(resurrect_view_depth_from_ndc(textureLoad(input_depth, vel_px, 0)), FP16_MAX_SAFE);
  }

  let half_dims_f = vec2f(max((params.resolution + vec2u(1u)) / vec2u(2u), vec2u(1u)));
  let sc_uv = clamp(
    (source_position + params.jitter_offset) * 0.5,
    vec2f(0.5),
    half_dims_f - vec2f(0.5)
  ) / half_dims_f;
  let sc_sample = textureSampleLevel(shading_change_tex, linear_clamp, sc_uv, 0.0);
  let shading_change = clamp(sc_sample.x, 0.0, 1.0);
  let raw_instability = clamp(sc_sample.y, 0.0, 1.0);
  let det_j = clamp(sc_sample.z, 0.25, 1.0);

  let out_res = tsr_accumulate_core(
    pixel,
    unjittered_motion,
    hard_invalid,
    det_j,
    thin_conf,
    farthest_view_z,
    disocclusion,
    foliage_bernoulli,
    reactive,
    raw_instability,
    shading_change,
    tile_origin,
    tile_dim
  );
  textureStore(output_history, pixel, out_res.color_lock);
  textureStore(next_convergence, pixel, vec4f(out_res.conv_rg, 0.0, 0.0));
}
`;

// ============================================================================
// 1:1 Pass 2: Unified Fused Prepare + Accumulate (Scope 304, Output Resolution)
// Shares 100% of prepare_temporal_pixel(), sample_history_catmull_rom_5tap(),
// lookup_resurrection_history(), and tsr_accumulate_core() with <1.0x (ZERO divergence!).
// Bindings: 13 read textures <= 16, 2 uniforms <= 12, 6 storage buffers <= 8, 2 write storage textures <= 4.
// ============================================================================
export const NATIVE_TSR_1X_FUSED_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var input_color: texture_2d<f32>;
@group(0) @binding(1) var input_depth: texture_depth_2d;
@group(0) @binding(2) var previous_depth: texture_depth_2d;
@group(0) @binding(3) var previous_history: texture_2d<f32>;
@group(0) @binding(4) var temporal_seed: texture_2d<u32>;
@group(0) @binding(5) var response_or_mask: texture_2d<f32>;
@group(0) @binding(6) var current_identity: texture_2d<u32>;
@group(0) @binding(7) var previous_identity: texture_2d<u32>;
@group(0) @binding(8) var transparent_receiver: texture_2d<f32>;
@group(0) @binding(9) var transparency_mask: texture_2d<f32>;
@group(0) @binding(10) var reflection_virtual_motion: texture_2d<f32>;
@group(0) @binding(11) var shading_change_tex: texture_2d<f32>;
@group(0) @binding(12) var prev_convergence: texture_2d<f32>;
@group(0) @binding(13) var linear_clamp: sampler;
@group(0) @binding(14) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(15) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(16) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(17) var<storage, read> prior_exposure: array<f32>;
@group(0) @binding(18) var<storage, read> scene_luma_stats: array<u32>;
@group(0) @binding(19) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(20) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(21) var output_history: texture_storage_2d<rgba16float, write>;
@group(0) @binding(22) var next_convergence: texture_storage_2d<rg8unorm, write>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}
${DEPTH_DISOCCLUSION_HELPER_WGSL}
${HISTORY_SAMPLE_CATMULL_ROM_5TAP_WGSL}

const USE_LDS_PREPARE: bool = false;
const TILE_STRIDE: u32 = 10u;
var<workgroup> tile_depth: array<f32, 100>;

fn tile_depth_at(idx: u32) -> f32 {
  return tile_depth[idx];
}

fn tile_depth_offset(_pixel: vec2i, local_center: vec2i, d: vec2i) -> f32 {
  return tile_depth[u32(local_center.y + d.y) * TILE_STRIDE + u32(local_center.x + d.x)];
}

fn load_tile_luma(_idx: u32) -> f32 {
  return 0.0;
}

fn tile_is_hashed(_idx: u32) -> bool {
  return false;
}

${TEMPORAL_PREPARE_CORE_WGSL}

fn load_input_ycocg(coord: vec2i) -> vec3f {
  let safe_hdr = sanitize_hdr(textureLoad(input_color, coord, 0).rgb);
  return rgb_to_ycocg(safe_hdr);
}

// Cold-branch (<0.5% pixels) cross-neighbor dynamic-velocity continuity check for 1:1 slow-edge guard.
fn sample_slow_edge_flow_uniformity(pixel: vec2i, _unjittered_motion: vec2f, motion_speed_px: f32) -> f32 {
  let out_f = vec2f(params.output_resolution);
  let c_vel = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel), 0).xy).motion;
  let v_l = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel + vec2i(-1, 0)), 0).xy).motion;
  let v_r = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel + vec2i(1, 0)), 0).xy).motion;
  let v_t = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel + vec2i(0, -1)), 0).xy).motion;
  let v_b = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel + vec2i(0, 1)), 0).xy).motion;
  let d_lr = max(length((v_l - c_vel) * out_f), length((v_r - c_vel) * out_f));
  let d_tb = max(length((v_t - c_vel) * out_f), length((v_b - c_vel) * out_f));
  let max_dv = max(d_lr, d_tb);
  return 1.0 - smoothstep(0.15, 0.45, max_dv / max(motion_speed_px, 0.05));
}

const IS_SUB_NATIVE: bool = false;
var<workgroup> tsr_tile_ycocg: array<vec4f, 100>;

fn tsr_tile_sample(_tile_origin: vec2i, local_p: vec2i, tile_stride: u32) -> vec4f {
  return tsr_tile_ycocg[u32(local_p.y) * tile_stride + u32(local_p.x)];
}
${TEMPORAL_RESURRECTION_STUB_WGSL}
${TEMPORAL_RESURRECTION_AND_ACCUMULATE_CORE_WGSL}

// Compact 8x8 WG with 10x10 color+depth LDS (2.0 KiB, 1.56 loads/thread for both color & depth, 1 barrier).
@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let tile_origin = vec2i(group_id.xy * 8u) - vec2i(1);
  let render_res = vec2i(params.resolution);
  let pixel = vec2i(global_id.xy);
  let own_coord = clamp_render_pixel(pixel);
  let own_on = all(pixel >= vec2i(0)) && all(pixel < render_res);
  let own_ycocg = load_input_ycocg(own_coord);
  let center_depth = textureLoad(input_depth, own_coord, 0);
  let own_slot = u32(local_id.y + 1u) * 10u + u32(local_id.x + 1u);
  tsr_tile_ycocg[own_slot] = vec4f(own_ycocg, select(0.0, 1.0, own_on));
  tile_depth[own_slot] = center_depth;

  if (local_index < 36u) {
    var bx = 0u;
    var by = 0u;
    if (local_index < 10u) {
      bx = local_index; by = 0u;
    } else if (local_index < 20u) {
      bx = local_index - 10u; by = 9u;
    } else if (local_index < 28u) {
      bx = 0u; by = local_index - 19u;
    } else {
      bx = 9u; by = local_index - 27u;
    }
    let b_pos = tile_origin + vec2i(i32(bx), i32(by));
    let b_on = all(b_pos >= vec2i(0)) && all(b_pos < render_res);
    let b_clamped = clamp_render_pixel(b_pos);
    let b_slot = by * 10u + bx;
    tsr_tile_ycocg[b_slot] = vec4f(load_input_ycocg(b_clamped), select(0.0, 1.0, b_on));
    tile_depth[b_slot] = textureLoad(input_depth, b_clamped, 0);
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.output_resolution)) {
    return;
  }

  let center_facts = textureLoad(response_or_mask, own_coord, 0);
  var center_luma = 0.0;
  if (center_depth <= 1e-6) {
    let cur_exp_raw = pre_exposure[0];
    let inv_exp = select(1.0, 1.0 / cur_exp_raw, cur_exp_raw > 1e-6 && cur_exp_raw < 1e6);
    center_luma = clamp(own_ycocg.x * inv_exp, 0.0, FP16_MAX_SAFE);
  }

  let local_center = vec2i(local_id.xy) + vec2i(1);
  let prep = prepare_temporal_pixel(global_id.xy, local_center, center_depth, center_facts, center_luma);

  let destination = vec2f(pixel) + vec2f(0.5);
  let half_dims_f = vec2f(max((params.resolution + vec2u(1u)) / vec2u(2u), vec2u(1u)));
  let sc_uv = clamp(
    (destination + params.jitter_offset) * 0.5,
    vec2f(0.5),
    half_dims_f - vec2f(0.5)
  ) / half_dims_f;
  let sc_sample = textureSampleLevel(shading_change_tex, linear_clamp, sc_uv, 0.0);
  // When 1:1 optical virtual MV overrides static geometric MV, suppress stale geometric BlockShadingChange.
  let shading_change = clamp(sc_sample.x, 0.0, 1.0) * (1.0 - prep.virt_mv_blend);
  let raw_instability = clamp(sc_sample.y, 0.0, 1.0);
  let det_j = clamp(sc_sample.z, 0.25, 1.0);

  let out_res = tsr_accumulate_core(
    pixel,
    prep.unjittered_motion,
    prep.hard_invalid,
    det_j,
    prep.thin_conf,
    prep.farthest_view_z,
    prep.total_disocc,
    prep.foliage_bernoulli,
    prep.reactive,
    raw_instability,
    shading_change,
    tile_origin,
    vec2u(10u, 10u)
  );
  textureStore(output_history, pixel, out_res.color_lock);
  textureStore(next_convergence, pixel, vec4f(out_res.conv_rg, 0.0, 0.0));
}
`;

// ============================================================================
// Phase 6 Wave 6M: Ultra-lean (~38 VGPR) 1:1 Static-Camera Fast Path + Indirect
// Fused Fallback (`NATIVE_TSR_1X_STATIC_FAST_WGSL` + `NATIVE_TSR_1X_FUSED_EXT_WGSL`).
// When the camera is bit-exact stationary, 85-95% of pixels have exact zero motion,
// flat depth, matching static identity, and no optical/OIT/hashed exceptions: they
// execute 1-tap history + 3x3 LDS variance + Karis knee blend with zero Catmull-Rom,
// Lanczos-2, structure-tensor, or reprojection VGPR spill. Every remaining pixel is
// bit-masked into `ext_jobs` and shaded bit-exactly by `NATIVE_TSR_1X_FUSED_EXT_WGSL`
// via `dispatchWorkgroupsIndirect` inside the same Scope 304 compute pass.
// ============================================================================
export function buildNativeTsr1xStaticFastWgsl(useF16 = false, useSubgroups = false): string {
  const tileVecType = useF16 ? "vec4<f16>" : "vec4f";
  const tilePack = (rgbExpr: string, onExpr: string): string =>
    useF16
      ? `vec4<f16>(vec3<f16>(${rgbExpr}), f16(select(0.0, 1.0, ${onExpr})))`
      : `vec4f(${rgbExpr}, select(0.0, 1.0, ${onExpr}))`;
  const tileReadVec4 = (slotExpr: string): string =>
    useF16 ? `vec4f(tsr_tile_ycocg[${slotExpr}])` : `tsr_tile_ycocg[${slotExpr}]`;
  const tileReadLuma = (slotExpr: string): string =>
    useF16 ? `f32(tsr_tile_ycocg[${slotExpr}].x)` : `tsr_tile_ycocg[${slotExpr}].x`;

  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}${useSubgroups ? "enable subgroups;\n" : ""}override IS_STATIC_CAMERA: u32 = 0u;
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var input_color: texture_2d<f32>;
@group(0) @binding(1) var input_depth: texture_depth_2d;
@group(0) @binding(2) var previous_history: texture_2d<f32>;
@group(0) @binding(3) var response_or_mask: texture_2d<f32>;
@group(0) @binding(4) var current_identity: texture_2d<u32>;
@group(0) @binding(5) var previous_identity: texture_2d<u32>;
@group(0) @binding(6) var transparent_receiver: texture_2d<f32>;
@group(0) @binding(7) var transparency_mask: texture_2d<f32>;
@group(0) @binding(8) var reflection_virtual_motion: texture_2d<f32>;
@group(0) @binding(9) var shading_change_tex: texture_2d<f32>;
@group(0) @binding(10) var prev_convergence: texture_2d<f32>;
@group(0) @binding(11) var linear_clamp: sampler;
@group(0) @binding(12) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(13) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(14) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(15) var<storage, read> prior_exposure: array<f32>;
@group(0) @binding(16) var<storage, read> scene_luma_stats: array<u32>;
@group(0) @binding(17) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(18) var output_history: texture_storage_2d<rgba16float, write>;
@group(0) @binding(19) var next_convergence: texture_storage_2d<rg8unorm, write>;
@group(0) @binding(20) var<storage, read_write> ext_jobs: array<atomic<u32>>;
@group(0) @binding(21) var previous_depth: texture_depth_2d;

${HISTORY_SAMPLE_CATMULL_ROM_5TAP_WGSL}

var<workgroup> tsr_tile_ycocg: array<${tileVecType}, 100>;
var<workgroup> tile_depth: array<f32, 100>;
var<workgroup> wg_sf_gw: array<f32, 9>;
var<workgroup> wg_sf_knee_k: f32;
var<workgroup> wg_sf_delta_exp: f32;
var<workgroup> wg_sf_inv_exp: f32;${
    useSubgroups
      ? ""
      : "\nvar<workgroup> wg_taa_ext_count: atomic<u32>;\nvar<workgroup> wg_taa_ext_base: u32;"
  }

fn sf_clamp_render_pixel(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(params.resolution) - vec2i(1));
}

fn sf_load_ycocg(coord: vec2i) -> vec3f {
  return rgb_to_ycocg(sanitize_hdr(textureLoad(input_color, coord, 0).rgb));
}

fn sf_prev_view_depth(d: f32) -> f32 {
  let p22 = seed_view.previous_projection[2].z;
  let p32 = seed_view.previous_projection[3].z;
  let denom = d + p22;
  if (!(d > 0.0) || !(denom > 1e-7) || !(p32 > 0.0)) {
    return FP16_MAX_SAFE;
  }
  return p32 / denom;
}

fn sf_lazy_thin_conf(local_base: vec2i, c0: f32, luma_min: f32, luma_max: f32) -> f32 {
  let span = luma_max - luma_min;
  if (!(span > 1e-4) || (c0 > luma_min + 0.1 * span && c0 < luma_max - 0.1 * span)) {
    return 0.0;
  }
  let thresh = 0.9 * span;
  var dissimilar_min = 3.402823466e38;
  var dissimilar_max = 0.0;
  var pattern = 1u;
  let r0 = u32(local_base.y - 1) * 10u + u32(local_base.x - 1);
  let r1 = r0 + 10u;
  let r2 = r0 + 20u;
  let v1 = ${tileReadLuma("r0")}; if (abs(v1 - c0) < thresh) { pattern |= 2u; } else { dissimilar_min = min(dissimilar_min, v1); dissimilar_max = max(dissimilar_max, v1); }
  let v2 = ${tileReadLuma("r0 + 1u")}; if (abs(v2 - c0) < thresh) { pattern |= 4u; } else { dissimilar_min = min(dissimilar_min, v2); dissimilar_max = max(dissimilar_max, v2); }
  let v3 = ${tileReadLuma("r0 + 2u")}; if (abs(v3 - c0) < thresh) { pattern |= 8u; } else { dissimilar_min = min(dissimilar_min, v3); dissimilar_max = max(dissimilar_max, v3); }
  let v4 = ${tileReadLuma("r1")}; if (abs(v4 - c0) < thresh) { pattern |= 16u; } else { dissimilar_min = min(dissimilar_min, v4); dissimilar_max = max(dissimilar_max, v4); }
  let v5 = ${tileReadLuma("r1 + 2u")}; if (abs(v5 - c0) < thresh) { pattern |= 32u; } else { dissimilar_min = min(dissimilar_min, v5); dissimilar_max = max(dissimilar_max, v5); }
  let v6 = ${tileReadLuma("r2")}; if (abs(v6 - c0) < thresh) { pattern |= 64u; } else { dissimilar_min = min(dissimilar_min, v6); dissimilar_max = max(dissimilar_max, v6); }
  let v7 = ${tileReadLuma("r2 + 1u")}; if (abs(v7 - c0) < thresh) { pattern |= 128u; } else { dissimilar_min = min(dissimilar_min, v7); dissimilar_max = max(dissimilar_max, v7); }
  let v8 = ${tileReadLuma("r2 + 2u")}; if (abs(v8 - c0) < thresh) { pattern |= 256u; } else { dissimilar_min = min(dissimilar_min, v8); dissimilar_max = max(dissimilar_max, v8); }
  if (!(c0 > dissimilar_max || c0 < dissimilar_min)) {
    return 0.0;
  }
  if ((pattern & 23u) == 23u || (pattern & 45u) == 45u || (pattern & 209u) == 209u || (pattern & 417u) == 417u) {
    return 0.0;
  }
  return clamp(1.0 - luma_min / max(luma_max, 1e-6), 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  // WGSL §13.3.1 zero-initializes wg_taa_ext_count automatically.
  if (local_index == 0u) {
    let cur_exp = pre_exposure[0];
    let cur_exp_safe = select(1.0, cur_exp, cur_exp > 0.0 && cur_exp < 1e6);
    wg_sf_inv_exp = select(1.0, 1.0 / cur_exp, cur_exp > 1e-6 && cur_exp < 1e6);
    let pri_exp = prior_exposure[0];
    let exp_valid = cur_exp > 0.0 && pri_exp > 0.0 && cur_exp < 1e6 && pri_exp < 1e6;
    wg_sf_delta_exp = select(1.0, clamp(cur_exp / pri_exp, 1e-4, 1e4), exp_valid);
    var k = params.knee_k;
    if ((params.flags & FLAG_HAS_SCENE_LUMA_STATS) != 0u) {
      let stat_cnt = scene_luma_stats[1];
      if (stat_cnt > 0u) {
        let stats_raw = scene_luma_stats[0];
        if (f32(stats_raw) > 105.0 * f32(stat_cnt) || cur_exp_safe > 1.01) {
          let avg_log = f32(stats_raw) / (16.0 * f32(stat_cnt)) - 6.0;
          let scene_lavg = exp2(avg_log) * cur_exp_safe;
          let hdr_key = clamp(scene_lavg * 9.6, params.knee_k, 4096.0);
          k = mix(params.knee_k, hdr_key, smoothstep(1.5, 4.0, scene_lavg));
        }
      }
    }
    wg_sf_knee_k = k;
  }
  if (local_index < 9u) {
    let gdx = f32(i32(local_index % 3u) - 1);
    let gdy = f32(i32(local_index / 3u) - 1);
    let off = vec2f(gdx, gdy) - params.jitter_offset;
    let tg = max(1.0 - 0.54 * dot(off, off), 0.0);
    wg_sf_gw[local_index] = tg * tg * tg;
  }
  ${useSubgroups ? "var need_ext = false;" : "var my_ext_slot = 0xffffffffu;"}
  let tile_origin = vec2i(group_id.xy * 8u) - vec2i(1);
  let render_res = vec2i(params.resolution);
  let pixel = vec2i(global_id.xy);
  let own_coord = sf_clamp_render_pixel(pixel);
  let own_on = all(pixel >= vec2i(0)) && all(pixel < render_res);
  let own_ycocg = sf_load_ycocg(own_coord);
  let center_depth = textureLoad(input_depth, own_coord, 0);
  let own_slot = u32(local_id.y + 1u) * 10u + u32(local_id.x + 1u);
  tsr_tile_ycocg[own_slot] = ${tilePack("own_ycocg", "own_on")};
  tile_depth[own_slot] = center_depth;

  // Balanced dual-warp border preload: warp 0 loads 20 horizontal border pixels (0..19),
  // warp 1 loads 16 vertical border pixels (32..47) in parallel!
  if (local_index < 20u) {
    let is_bot = local_index >= 10u;
    let bx = select(local_index, local_index - 10u, is_bot);
    let by = select(0u, 9u, is_bot);
    let b_pos = tile_origin + vec2i(i32(bx), i32(by));
    let b_on = all(b_pos >= vec2i(0)) && all(b_pos < render_res);
    let b_clamped = sf_clamp_render_pixel(b_pos);
    let b_slot = by * 10u + bx;
    tsr_tile_ycocg[b_slot] = ${tilePack("sf_load_ycocg(b_clamped)", "b_on")};
    tile_depth[b_slot] = textureLoad(input_depth, b_clamped, 0);
  } else if (local_index >= 32u && local_index < 48u) {
    let v_idx = local_index - 32u;
    let bx = select(0u, 9u, v_idx >= 8u);
    let by = (v_idx & 7u) + 1u;
    let b_pos = tile_origin + vec2i(i32(bx), i32(by));
    let b_on = all(b_pos >= vec2i(0)) && all(b_pos < render_res);
    let b_clamped = sf_clamp_render_pixel(b_pos);
    let b_slot = by * 10u + bx;
    tsr_tile_ycocg[b_slot] = ${tilePack("sf_load_ycocg(b_clamped)", "b_on")};
    tile_depth[b_slot] = textureLoad(input_depth, b_clamped, 0);
  }
  workgroupBarrier();

  if (all(global_id.xy < params.output_resolution)) {
    let center_facts = textureLoad(response_or_mask, own_coord, 0);
    let d_l = tile_depth[own_slot - 1u];
    let d_r = tile_depth[own_slot + 1u];
    let d_t = tile_depth[own_slot - 10u];
    let d_b = tile_depth[own_slot + 10u];
    var nearest_depth = center_depth;
    var nearest_offset = vec2i(0);
    if (d_l > nearest_depth) { nearest_depth = d_l; nearest_offset = vec2i(-1, 0); }
    if (d_r > nearest_depth) { nearest_depth = d_r; nearest_offset = vec2i(1, 0); }
    if (d_t > nearest_depth) { nearest_depth = d_t; nearest_offset = vec2i(0, -1); }
    if (d_b > nearest_depth) { nearest_depth = d_b; nearest_offset = vec2i(0, 1); }
    let fd_c = select(1.0, center_depth, center_depth > 0.0);
    let fd_min = min(
      min(fd_c, min(select(1.0, d_l, d_l > 0.0), select(1.0, d_r, d_r > 0.0))),
      min(select(1.0, d_t, d_t > 0.0), select(1.0, d_b, d_b > 0.0))
    );
    let farthest_depth = select(0.0, fd_min, fd_min < 1.0 || center_depth > 0.0);
    let dz_local = max(
      max(abs(d_l - center_depth), abs(d_r - center_depth)),
      max(abs(d_t - center_depth), abs(d_b - center_depth))
    );
    let dz_curv = max(abs(d_l + d_r - 2.0 * center_depth), abs(d_t + d_b - 2.0 * center_depth));
    let depth_c_safe = max(center_depth, 1e-6);
    // Planar 2nd-difference check recognizes smooth oblique floors/walls without false silhouette spills.
    let depth_flat =
      abs(nearest_depth - center_depth) <= depth_c_safe * 0.01 ||
      (dz_curv <= depth_c_safe * 0.004 && dz_local <= depth_c_safe * 0.05);
    let center_hashed = center_facts.z > 0.25 && center_facts.z < 0.75;

    let is_sky = center_depth <= 1e-6;
    var fast_ok =
      seed_view.control.z != 0u &&
      center_depth <= 1.0 &&
      center_facts.y > 0.5 &&
      !center_hashed;

    let uv = (vec2f(global_id.xy) + vec2f(0.5)) * params.inv_resolution;
    var extra_reactive = 0.0;
    var fast_passthrough = false;
    var id_prev_uv = uv - params.jitter_delta_uv;
    var unjittered_motion = vec2f(0.0);
    var motion_px = 0.0;
    if (fast_ok) {
      let curr_id = textureLoad(current_identity, own_coord, 0).x;
      let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
      if (is_sky) {
        if (curr_id == ${NATIVE_TEMPORAL_SKY_SENTINEL}u && depth_flat) {
          if (IS_STATIC_CAMERA == 0u) {
            let point = seed_view.current_inverse_projection * vec4f(ndc, 1.0, 1.0);
            let sky_dir = normalize(point.xyz / max(abs(point.w), 1e-6));
            let sky_world = seed_view.current_inverse_view * vec4f(sky_dir, 0.0);
            let sky_clip = seed_view.previous_projection * (seed_view.previous_view * sky_world);
            if (all(abs(sky_clip) < vec4f(3.402823466e38)) && sky_clip.w > 1e-6) {
              id_prev_uv = sky_clip.xy / sky_clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
              unjittered_motion = (uv - id_prev_uv) - params.jitter_delta_uv;
              motion_px = length(unjittered_motion * vec2f(params.output_resolution));
            } else {
              fast_ok = false;
            }
          }
          if (fast_ok && inside_unit_uv(id_prev_uv) && inside_unit_uv(uv - unjittered_motion)) {
            let id_coord = id_prev_uv * vec2f(params.resolution) - vec2f(0.5);
            let id_round = sf_clamp_render_pixel(vec2i(round(id_coord)));
            let prev_id_near = textureLoad(previous_identity, id_round, 0).x;
            let same_px = all(id_round == pixel);
            if (IS_STATIC_CAMERA != 0u || motion_px <= 0.08) {
              fast_ok = prev_id_near == curr_id &&
                (same_px || textureLoad(previous_identity, pixel, 0).x == curr_id);
            } else {
              fast_ok = prev_id_near == curr_id &&
                (params.has_previous_depth == 0u || textureLoad(previous_depth, id_round, 0) <= 1e-6);
            }
            if (fast_ok) {
              let sky_luma = clamp(own_ycocg.x * wg_sf_inv_exp, 0.0, FP16_MAX_SAFE);
              extra_reactive = smoothstep(8.0, 40.0, sky_luma) * 0.85;
            }
          } else {
            fast_ok = false;
          }
        } else {
          fast_ok = false;
        }
      } else {
        let rev_cap = seed_view.rev_control.z;
        let slot = curr_id - 1u;
        if (
          curr_id >= 1u &&
          curr_id < ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u &&
          slot < rev_cap &&
          seed_view.rev_control.x + slot < arrayLength(&instance_revs) &&
          seed_view.rev_control.y + slot < arrayLength(&instance_revs)
        ) {
          let curr_rev = instance_revs[seed_view.rev_control.x + slot];
          let prev_rev = instance_revs[seed_view.rev_control.y + slot];
          let rev_ok =
            (curr_rev.w & 7u) == 1u &&
            prev_rev.x == curr_rev.x &&
            (prev_rev.z != curr_rev.z || prev_rev.y == curr_rev.y);
          if (rev_ok) {
            var expected_view_z = 1.0;
            var reproj_ok = true;
            if (IS_STATIC_CAMERA == 0u) {
              let ndc4 = vec4f(ndc, center_depth, 1.0);
              let w_cv = dot(seed_view.curr_inv_proj_row3, ndc4);
              let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1e-12);
              let prev_clip = (seed_view.prev_clip_from_curr_ndc * ndc4) * inv_w;
              expected_view_z = max(dot(seed_view.prev_neg_z_from_curr_ndc, ndc4) * inv_w, 0.0);
              reproj_ok =
                all(abs(prev_clip) < vec4f(3.402823466e38)) &&
                prev_clip.w > 1e-6 &&
                prev_clip.z >= 0.0 &&
                prev_clip.z <= prev_clip.w &&
                expected_view_z > 0.0;
              if (reproj_ok) {
                id_prev_uv = prev_clip.xy / prev_clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
                unjittered_motion = (uv - id_prev_uv) - params.jitter_delta_uv;
                motion_px = length(unjittered_motion * vec2f(params.output_resolution));
              }
            }
            if (reproj_ok) {
              if (inside_unit_uv(id_prev_uv) && inside_unit_uv(uv - unjittered_motion)) {
                let id_coord = id_prev_uv * vec2f(params.resolution) - vec2f(0.5);
                let id_round = sf_clamp_render_pixel(vec2i(round(id_coord)));
                let prev_id_near = textureLoad(previous_identity, id_round, 0).x;
                if (IS_STATIC_CAMERA != 0u || motion_px <= 0.08) {
                  let same_px = all(id_round == pixel);
                  fast_ok = prev_id_near == curr_id &&
                    (same_px || textureLoad(previous_identity, pixel, 0).x == curr_id);
                  if (fast_ok && (!depth_flat || center_facts.z > 0.75)) {
                    let same_cross =
                      textureLoad(current_identity, sf_clamp_render_pixel(pixel + vec2i(-1, 0)), 0).x == curr_id &&
                      textureLoad(current_identity, sf_clamp_render_pixel(pixel + vec2i(1, 0)), 0).x == curr_id &&
                      textureLoad(current_identity, sf_clamp_render_pixel(pixel + vec2i(0, -1)), 0).x == curr_id &&
                      textureLoad(current_identity, sf_clamp_render_pixel(pixel + vec2i(0, 1)), 0).x == curr_id;
                    if (!depth_flat) {
                      if (!same_cross) {
                        fast_ok = false;
                      } else {
                        let dil_px = sf_clamp_render_pixel(pixel + nearest_offset);
                        let dil_prev_uv = (vec2f(dil_px) + vec2f(0.5)) * params.inv_resolution - params.jitter_delta_uv;
                        if (!inside_unit_uv(dil_prev_uv)) {
                          fast_ok = false;
                        } else {
                          let dil_round = sf_clamp_render_pixel(vec2i(round(dil_prev_uv * vec2f(params.resolution) - vec2f(0.5))));
                          fast_ok = textureLoad(previous_identity, dil_round, 0).x == curr_id;
                        }
                      }
                    } else if (!same_cross) {
                      extra_reactive = 0.15;
                    }
                  }
                } else {
                  fast_ok = prev_id_near == curr_id;
                  if (fast_ok && params.has_previous_depth != 0u) {
                    // Slope-aware one-sided disocclusion gate (expected_view_z > prev_view_z): accounts for
                    // <= 0.5 px integer rounding on smooth oblique planes of the SAME object instance.
                    let prev_view_z = sf_prev_view_depth(textureLoad(previous_depth, id_round, 0));
                    let slope_frac = select(0.0, min(dz_local / depth_c_safe, 0.05) * 0.75, depth_flat);
                    let z_tol = max(expected_view_z, 0.05) * (select(0.025, 0.035, depth_flat) + slope_frac);
                    if (!(prev_view_z < FP16_MAX_SAFE * 0.5) || (expected_view_z - prev_view_z) > z_tol) {
                      fast_ok = false;
                    }
                  }
                  var same_cross_checked = false;
                  var same_cross = true;
                  if (fast_ok && (!depth_flat || center_facts.z > 0.75)) {
                    same_cross_checked = true;
                    same_cross =
                      textureLoad(current_identity, sf_clamp_render_pixel(pixel + vec2i(-1, 0)), 0).x == curr_id &&
                      textureLoad(current_identity, sf_clamp_render_pixel(pixel + vec2i(1, 0)), 0).x == curr_id &&
                      textureLoad(current_identity, sf_clamp_render_pixel(pixel + vec2i(0, -1)), 0).x == curr_id &&
                      textureLoad(current_identity, sf_clamp_render_pixel(pixel + vec2i(0, 1)), 0).x == curr_id;
                    if (!depth_flat && !same_cross) {
                      fast_ok = false;
                    }
                  }
                  if (fast_ok && center_facts.z > 0.75 && (!same_cross_checked || !same_cross)) {
                    extra_reactive = 0.15;
                  }
                }
              } else {
                fast_ok = false;
              }
            } else {
              fast_ok = false;
            }
          } else {
            fast_ok = false;
          }
        } else {
          fast_ok = false;
        }
      }
    }

    if (fast_ok && params.has_transparent_receiver != 0u) {
      let fg = textureLoad(transparent_receiver, pixel, 0);
      if (abs(fg.w) >= 0.5 && fg.z > nearest_depth) {
        fast_ok = false;
      }
    }

    if (fast_ok && !is_sky && params.has_reflection_vmotion != 0u && (params.flags & FLAG_REVERT_OPTICAL_VMOTION) == 0u) {
      let vm_dim = textureDimensions(reflection_virtual_motion);
      let vm_px = clamp(vec2i(uv * vec2f(vm_dim)), vec2i(0), vec2i(vm_dim) - vec2i(1));
      let vm = textureLoad(reflection_virtual_motion, vm_px, 0);
      if (vm.z == -1.0 && vm.w == 1.0) {
        fast_passthrough = true;
      } else if (vm.z < 0.0) {
        fast_ok = false;
      } else {
        let vm_opt_react = clamp(vm.w, 0.0, 1.0);
        extra_reactive = max(extra_reactive, vm_opt_react * mix(0.72, 0.96, smoothstep(0.70, 0.95, vm_opt_react)));
        let vm_w_dom = clamp(vm.z, 0.0, 1.0);
        if (vm_w_dom > 0.25) {
          let v_virt_unjit = vm.xy - params.jitter_delta_uv;
          let v_diff_px = length((v_virt_unjit - unjittered_motion) * vec2f(params.output_resolution));
          let cand_uv = uv - v_virt_unjit;
          if (vm_w_dom >= 0.95 && v_diff_px > 0.15) {
            if (inside_unit_uv(cand_uv)) {
              unjittered_motion = v_virt_unjit;
              motion_px = length(unjittered_motion * vec2f(params.output_resolution));
            } else {
              fast_ok = false;
            }
          } else {
            extra_reactive = max(extra_reactive, vm_w_dom * smoothstep(0.15, 0.8, v_diff_px));
          }
        }
      }
    }

    if (!fast_ok) {
      ${useSubgroups ? "need_ext = true;" : "my_ext_slot = atomicAdd(&wg_taa_ext_count, 1u);"}
    } else if (fast_passthrough) {
      let reset_rgb = round_f16_rne_rgb(eengine_rec2020_project_rec709_gamut(sanitize_hdr(ycocg_to_rgb(own_ycocg))));
      textureStore(output_history, pixel, vec4f(reset_rgb, 0.0));
      textureStore(next_convergence, pixel, vec4f(0.004, 0.0, 0.0, 0.0));
    } else {
      var reactive = clamp(max(center_facts.x, extra_reactive), 0.0, 1.0);
      if (params.has_transparency_mask != 0u) {
        let transparency = clamp(textureSampleLevel(transparency_mask, linear_clamp, uv, 0.0).x, 0.0, 1.0);
        reactive = max(reactive, transparency);
      }

      // Fetch previous_history / prev_convergence / shading_change_tex BEFORE the 9-tap LDS variance loop
      // so mean/sigma/thin_conf are NOT live across 5-tap CR (preserves TU117 occupancy in Motion!).
      let delta_pre_exposure = wg_sf_delta_exp;
      let history_uv = uv - unjittered_motion;
      var hist_sample: vec4f;
      if (IS_STATIC_CAMERA != 0u || motion_px < 0.015) {
        let raw_h = textureLoad(previous_history, pixel, 0);
        hist_sample = vec4f(sanitize_hdr(raw_h.rgb * delta_pre_exposure), clamp(raw_h.a, 0.0, 2.0));
      } else {
        hist_sample = sample_history_catmull_rom_5tap_motion(history_uv, delta_pre_exposure);
      }
      let history_ycocg = rgb_to_ycocg(hist_sample.rgb);
      var lock = hist_sample.a;
      var conv_rg: vec2f;
      if (IS_STATIC_CAMERA != 0u || motion_px < 0.02) {
        conv_rg = textureLoad(prev_convergence, pixel, 0).rg;
      } else {
        conv_rg = textureSampleLevel(prev_convergence, linear_clamp, history_uv, 0.0).rg;
      }
      let prev_ct = clamp(conv_rg.x, 0.0, 1.0);
      let prev_st = clamp(conv_rg.y, 0.0, 1.0);

      let destination = vec2f(pixel) + vec2f(0.5);
      let half_dims_f = vec2f(max((params.resolution + vec2u(1u)) / vec2u(2u), vec2u(1u)));
      let sc_uv = clamp(
        (destination + params.jitter_offset) * 0.5,
        vec2f(0.5),
        half_dims_f - vec2f(0.5)
      ) / half_dims_f;
      let sc_sample = textureSampleLevel(shading_change_tex, linear_clamp, sc_uv, 0.0);
      let shading_change = clamp(sc_sample.x, 0.0, 1.0);
      let raw_instability = clamp(sc_sample.y, 0.0, 1.0);
      let det_j = clamp(sc_sample.z, 0.25, 1.0);

      var ct = prev_ct * det_j;
      ct = mix(ct, 0.0, clamp(shading_change * 1.15, 0.0, 1.0));
      ct *= (1.0 - clamp(reactive * mix(0.65, 0.96, smoothstep(0.70, 0.92, reactive)), 0.0, 0.96));

      var box_sum = vec3f(0.0);
      var box_sum2 = vec3f(0.0);
      var box_weight = 0.0;
      var box9_min = vec3f(3.402823466e38);
      var box9_max = vec3f(-3.402823466e38);
      var tap_idx = 0u;
      for (var dy = -1; dy <= 1; dy++) {
        let row_base = u32(i32(local_id.y) + 1 + dy) * 10u + local_id.x;
        for (var dx = 0u; dx < 3u; dx++) {
          let cached = ${tileReadVec4("row_base + dx")};
          let s_ycocg = cached.xyz;
          box9_min = min(box9_min, s_ycocg);
          box9_max = max(box9_max, s_ycocg);
          let gw = wg_sf_gw[tap_idx] * cached.w;
          box_sum += s_ycocg * gw;
          box_sum2 += s_ycocg * s_ycocg * gw;
          box_weight += gw;
          tap_idx += 1u;
        }
      }
      let inv_box_w = 1.0 / max(box_weight, 1e-6);
      let mean = box_sum * inv_box_w;
      let sigma = sqrt(abs(box_sum2 * inv_box_w - mean * mean));
      let edge_contrast_ratio = (box9_max.x - box9_min.x) / max(box9_min.x + 0.05, 0.05);

      var thin_conf = 0.0;
      let prev_p22 = seed_view.previous_projection[2].z;
      let prev_p32 = seed_view.previous_projection[3].z;
      if (farthest_depth > 1e-6 && prev_p32 > 0.0 && (farthest_depth + prev_p22) > prev_p32 * (1.0 / (FP16_MAX_SAFE * 0.99))) {
        thin_conf = sf_lazy_thin_conf(vec2i(local_id.xy) + vec2i(1), own_ycocg.x, box9_min.x, box9_max.x);
      }

      let phase_count = max(params.jitter_phase_count, 8.0);
      let lock_lifetime = max(smoothstep(0.15, 0.45, shading_change), reactive);
      lock = max(0.0, lock - lock_lifetime * 2.0);
      let lock_contribution = clamp(lock - 1.0, 0.0, 1.0);
      let nearest_input = vec2i(floor(destination + params.jitter_offset));
      let lock_target_px = vec2i(floor(vec2f(nearest_input) + vec2f(0.5) - params.jitter_offset));
      let new_lock = select(0.0, thin_conf * (1.0 - reactive), all(lock_target_px == pixel));
      lock = clamp(lock + new_lock, 0.0, 2.0);
      lock = max(0.0, lock - (0.1 / phase_count) * (1.0 - lock_lifetime));

      if (ct <= 0.002) {
        let reset_rgb = round_f16_rne_rgb(eengine_rec2020_project_rec709_gamut(sanitize_hdr(ycocg_to_rgb(own_ycocg))));
        textureStore(output_history, pixel, vec4f(reset_rgb, lock));
        textureStore(next_convergence, pixel, vec4f(0.004, 0.0, 0.0, 0.0));
      } else {
        let k = wg_sf_knee_k;

        let is_steady = motion_px < 0.15 && shading_change < 0.05 && reactive < 0.05 && det_j > 0.98;
        let next_st = select(0.0, clamp(prev_st + 1.0 / phase_count, 0.0, 1.0), is_steady);
        let instability = select(0.0, raw_instability, ct > 0.85) * (1.0 - shading_change);
        let frozen_history = ct >= 0.85 && next_st >= 0.90 && is_steady && instability < 0.15;
        let luma_drift = abs(own_ycocg.x - history_ycocg.x) / max(history_ycocg.x, 0.1);
        let frozen_clamp =
          frozen_history &&
          thin_conf <= 0.25 &&
          edge_contrast_ratio <= 1.5 &&
          ((luma_drift <= 0.01) || (shading_change < 0.02 && luma_drift <= 0.08));

        let motion_tighten = smoothstep(0.25, 3.0, motion_px) * 0.45;
        let box_scale_t = max(max((1.0 - ct) * 0.45, motion_tighten), max(sqrt(reactive), shading_change));
        let box_scale = mix(3.0, 1.0, box_scale_t);
        let scaled_box = max(sigma * vec3f(1.7, 1.0, 1.0) * box_scale, vec3f(1e-4));
        let ellip = (history_ycocg - mean) / scaled_box;
        let ellip_len = length(ellip);
        var clipped_history = history_ycocg;
        if (ellip_len > 1.0) {
          let clamped_hist = (ellip / ellip_len) * scaled_box + mean;
          let escape = clamp(max(instability * ct, lock_contribution * smoothstep(0.05, 0.35, ct)), 0.0, 1.0);
          clipped_history = mix(clamped_hist, history_ycocg, escape);
        }

        let w_prev = ct * 16.0;
        var alpha = clamp(1.0 / max(1e-4, min(w_prev, 16.0) + 1.0), 0.0, 1.0);
        if (frozen_clamp) {
          alpha = min(alpha, 0.02);
        }
        let next_ct = clamp((w_prev + 1.0) / 16.0, 0.0, 1.0);

        let edge_karis_w = smoothstep(2.5, 9.0, edge_contrast_ratio);
        let k_blend = mix(k, min(k, 1.0), edge_karis_w);
        let raw_resolved = knee_blend_rgb(ycocg_to_rgb(clipped_history), ycocg_to_rgb(own_ycocg), alpha, k_blend);
        var resolved_rgb = clamp(raw_resolved, vec3f(0.0), vec3f(FP16_MAX_SAFE));
        if (any(raw_resolved < vec3f(0.0))) {
          resolved_rgb = eengine_rec2020_project_rec709_gamut(raw_resolved);
        }
        resolved_rgb = round_f16_rne_rgb(resolved_rgb);
        textureStore(output_history, pixel, vec4f(resolved_rgb, lock));
        textureStore(next_convergence, pixel, vec4f(next_ct, next_st, 0.0, 0.0));
      }
    }
  }

  ${
    useSubgroups
      ? `// Zero-barrier subgroup compaction replaces workgroupUniformLoad (2 barriers) + Barrier #4!
  let ext_ballot = subgroupBallot(need_ext);
  let warp_ext_cnt = countOneBits(ext_ballot.x) + countOneBits(ext_ballot.y) + countOneBits(ext_ballot.z) + countOneBits(ext_ballot.w);
  let my_ext_off = subgroupExclusiveAdd(select(0u, 1u, need_ext));
  let is_elect = subgroupElect();
  var warp_ext_base = 0u;
  if (warp_ext_cnt > 0u && is_elect) {
    warp_ext_base = atomicAdd(&ext_jobs[3u], warp_ext_cnt);
    let max_px = max(arrayLength(&ext_jobs), 4u) - 4u;
    let end_cnt = min(warp_ext_base + warp_ext_cnt, max_px);
    let wgs = (end_cnt + 63u) >> 6u;
    atomicMax(&ext_jobs[0u], min(wgs, ${TAA_EXT_DISPATCH_X_STRIDE}u));
    atomicMax(&ext_jobs[1u], (wgs + ${TAA_EXT_DISPATCH_X_STRIDE - 1}u) / ${TAA_EXT_DISPATCH_X_STRIDE}u);
  }
  let base_px = subgroupBroadcastFirst(warp_ext_base);
  if (need_ext) {
    let dst = 4u + base_px + my_ext_off;
    if (dst < arrayLength(&ext_jobs)) {
      atomicStore(&ext_jobs[dst], (global_id.x & 0xffffu) | ((global_id.y & 0xffffu) << 16u));
    }
  }`
      : `let ext_cnt = workgroupUniformLoad(&wg_taa_ext_count);
  if (ext_cnt == 0u) {
    return;
  }
  if (local_index == 0u) {
    let base = atomicAdd(&ext_jobs[3u], ext_cnt);
    wg_taa_ext_base = base;
    let max_px = max(arrayLength(&ext_jobs), 4u) - 4u;
    let end_cnt = min(base + ext_cnt, max_px);
    let wgs = (end_cnt + 63u) >> 6u;
    atomicMax(&ext_jobs[0u], min(wgs, ${TAA_EXT_DISPATCH_X_STRIDE}u));
    atomicMax(&ext_jobs[1u], (wgs + ${TAA_EXT_DISPATCH_X_STRIDE - 1}u) / ${TAA_EXT_DISPATCH_X_STRIDE}u);
  }
  workgroupBarrier();
  if (my_ext_slot != 0xffffffffu) {
    let dst = 4u + wg_taa_ext_base + my_ext_slot;
    if (dst < arrayLength(&ext_jobs)) {
      atomicStore(&ext_jobs[dst], (global_id.x & 0xffffu) | ((global_id.y & 0xffffu) << 16u));
    }
  }`
  }
}
`;
}

export const NATIVE_TSR_1X_STATIC_FAST_WGSL = buildNativeTsr1xStaticFastWgsl(false);

export const NATIVE_TSR_1X_FUSED_EXT_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var input_color: texture_2d<f32>;
@group(0) @binding(1) var input_depth: texture_depth_2d;
@group(0) @binding(2) var previous_depth: texture_depth_2d;
@group(0) @binding(3) var previous_history: texture_2d<f32>;
@group(0) @binding(4) var temporal_seed: texture_2d<u32>;
@group(0) @binding(5) var response_or_mask: texture_2d<f32>;
@group(0) @binding(6) var current_identity: texture_2d<u32>;
@group(0) @binding(7) var previous_identity: texture_2d<u32>;
@group(0) @binding(8) var transparent_receiver: texture_2d<f32>;
@group(0) @binding(9) var transparency_mask: texture_2d<f32>;
@group(0) @binding(10) var reflection_virtual_motion: texture_2d<f32>;
@group(0) @binding(11) var shading_change_tex: texture_2d<f32>;
@group(0) @binding(12) var prev_convergence: texture_2d<f32>;
@group(0) @binding(13) var linear_clamp: sampler;
@group(0) @binding(14) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(15) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(16) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(17) var<storage, read> prior_exposure: array<f32>;
@group(0) @binding(18) var<storage, read> scene_luma_stats: array<u32>;
@group(0) @binding(19) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(20) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(21) var output_history: texture_storage_2d<rgba16float, write>;
@group(0) @binding(22) var next_convergence: texture_storage_2d<rg8unorm, write>;
@group(0) @binding(23) var<storage, read> ext_jobs: array<u32>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}
${DEPTH_DISOCCLUSION_HELPER_WGSL}
${HISTORY_SAMPLE_CATMULL_ROM_5TAP_WGSL}

const USE_LDS_PREPARE: bool = false;
const TILE_STRIDE: u32 = 3u;

fn tile_depth_at(_idx: u32) -> f32 {
  return 0.0;
}

fn tile_depth_offset(pixel: vec2i, _local_center: vec2i, d: vec2i) -> f32 {
  return textureLoad(input_depth, clamp(pixel + d, vec2i(0), vec2i(params.resolution) - vec2i(1)), 0);
}

fn load_tile_luma(_idx: u32) -> f32 {
  return 0.0;
}

fn tile_is_hashed(_idx: u32) -> bool {
  return false;
}

${TEMPORAL_PREPARE_CORE_WGSL}

fn load_input_ycocg(coord: vec2i) -> vec3f {
  let safe_hdr = sanitize_hdr(textureLoad(input_color, coord, 0).rgb);
  return rgb_to_ycocg(safe_hdr);
}

fn sample_slow_edge_flow_uniformity(pixel: vec2i, _unjittered_motion: vec2f, motion_speed_px: f32) -> f32 {
  let out_f = vec2f(params.output_resolution);
  let c_vel = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel), 0).xy).motion;
  let v_l = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel + vec2i(-1, 0)), 0).xy).motion;
  let v_r = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel + vec2i(1, 0)), 0).xy).motion;
  let v_t = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel + vec2i(0, -1)), 0).xy).motion;
  let v_b = unpack_temporal_seed(textureLoad(temporal_seed, clamp_render_pixel(pixel + vec2i(0, 1)), 0).xy).motion;
  let d_lr = max(length((v_l - c_vel) * out_f), length((v_r - c_vel) * out_f));
  let d_tb = max(length((v_t - c_vel) * out_f), length((v_b - c_vel) * out_f));
  let max_dv = max(d_lr, d_tb);
  return 1.0 - smoothstep(0.15, 0.45, max_dv / max(motion_speed_px, 0.05));
}

const IS_SUB_NATIVE: bool = false;

fn tsr_tile_sample(tile_origin: vec2i, local_p: vec2i, _tile_stride: u32) -> vec4f {
  let p = tile_origin + local_p;
  let on = all(p >= vec2i(0)) && all(p < vec2i(params.resolution));
  return vec4f(load_input_ycocg(clamp_render_pixel(p)), select(0.0, 1.0, on));
}

${TEMPORAL_RESURRECTION_STUB_WGSL}
${TEMPORAL_RESURRECTION_AND_ACCUMULATE_CORE_WGSL}

// 1D compacted full-warp (WG=64) fallback for the sparse edge/dynamic/hashed pixels rejected by tsr1xStaticFast.
// Eliminates redundant 10x10 LDS reloads and idle lanes on sparse edge tiles (100% warp occupancy, L1-cached 3x3).
@compute @workgroup_size(64, 1, 1)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let linear_idx = (group_id.y * ${TAA_EXT_DISPATCH_X_STRIDE}u + group_id.x) * 64u + local_index;
  let max_px = max(arrayLength(&ext_jobs), 4u) - 4u;
  let total_px = min(ext_jobs[3u], max_px);
  if (linear_idx >= total_px) {
    return;
  }
  let packed_px = ext_jobs[4u + linear_idx];
  let global_xy = vec2u(packed_px & 0xffffu, packed_px >> 16u);
  if (any(global_xy >= params.output_resolution)) {
    return;
  }
  let pixel = vec2i(global_xy);
  let own_coord = clamp_render_pixel(pixel);
  let center_depth = textureLoad(input_depth, own_coord, 0);
  let center_facts = textureLoad(response_or_mask, own_coord, 0);
  var center_luma = 0.0;
  if (center_depth <= 1e-6) {
    let cur_exp_raw = pre_exposure[0];
    let inv_exp = select(1.0, 1.0 / cur_exp_raw, cur_exp_raw > 1e-6 && cur_exp_raw < 1e6);
    center_luma = clamp(load_input_ycocg(own_coord).x * inv_exp, 0.0, FP16_MAX_SAFE);
  }

  let tile_origin = pixel - vec2i(1);
  let prep = prepare_temporal_pixel(global_xy, vec2i(1), center_depth, center_facts, center_luma);

  let destination = vec2f(pixel) + vec2f(0.5);
  let half_dims_f = vec2f(max((params.resolution + vec2u(1u)) / vec2u(2u), vec2u(1u)));
  let sc_uv = clamp(
    (destination + params.jitter_offset) * 0.5,
    vec2f(0.5),
    half_dims_f - vec2f(0.5)
  ) / half_dims_f;
  let sc_sample = textureSampleLevel(shading_change_tex, linear_clamp, sc_uv, 0.0);
  let shading_change = clamp(sc_sample.x, 0.0, 1.0) * (1.0 - prep.virt_mv_blend);
  let raw_instability = clamp(sc_sample.y, 0.0, 1.0);
  let det_j = clamp(sc_sample.z, 0.25, 1.0);

  let out_res = tsr_accumulate_core(
    pixel,
    prep.unjittered_motion,
    prep.hard_invalid,
    det_j,
    prep.thin_conf,
    prep.farthest_view_z,
    prep.total_disocc,
    prep.foliage_bernoulli,
    prep.reactive,
    raw_instability,
    shading_change,
    tile_origin,
    vec2u(3u, 3u)
  );
  textureStore(output_history, pixel, out_res.color_lock);
  textureStore(next_convergence, pixel, vec4f(out_res.conv_rg, 0.0, 0.0));
}
`;

// ============================================================================
// Rolling K=6 History Resurrection Snapshot Pass (Scope 399, 0.5x Output Resolution)
// Majority-ID 2x2 downsample into compact 12 B/px storage buffer (`5.93 MiB @ 1080p`) with
// background-preserving overwrite guard (nearer foreground occluders never erase converged background).
// Bindings: 4 read textures <= 16, 2 uniforms <= 12, 2 storage buffers <= 8, 0 write storage textures.
// ============================================================================
export const NATIVE_TSR_RESURRECTION_SNAPSHOT_WGSL = /* wgsl */ `
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var curr_history: texture_2d<f32>;
@group(0) @binding(1) var curr_convergence: texture_2d<f32>;
@group(0) @binding(2) var input_depth: texture_depth_2d;
@group(0) @binding(3) var current_identity: texture_2d<u32>;
@group(0) @binding(4) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(5) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(6) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(7) var<storage, read_write> resurrect_buf: array<u32>;

fn snap_view_depth_from_ndc(d: f32) -> f32 {
  let p22 = seed_view.previous_projection[2].z;
  let p32 = seed_view.previous_projection[3].z;
  let denom = d + p22;
  if (!(d > 0.0) || !(denom > 1e-7) || !(p32 > 0.0)) {
    return 1e9;
  }
  return p32 / denom;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let snap_w = params.snap_meta.z;
  let snap_h = params.snap_meta.w;
  if (gid.x >= snap_w || gid.y >= snap_h) {
    return;
  }
  let out_max = vec2i(params.output_resolution) - vec2i(1);
  let in_max = vec2i(params.resolution) - vec2i(1);
  let base_out = vec2i(gid.xy * 2u);
  let cur_exp = pre_exposure[0];
  let inv_exp = select(1.0, 1.0 / cur_exp, cur_exp > 1e-6 && cur_exp < 1e6);

  // Pick jitter-aligned anchor ID & depth at (2*x, 2*y) mapped to internal domain, and reject foreground
  // occluder silhouette border cells so a foreground color can never be stamped with background ID.
  let anchor_out = clamp(base_out, vec2i(0), out_max);
  let anchor_in = clamp(
    vec2i(floor((vec2f(anchor_out) + vec2f(0.5)) * params.downscale_factor + params.jitter_offset)),
    vec2i(0),
    in_max
  );
  let anchor_id = textureLoad(current_identity, anchor_in, 0).x;
  let anchor_ndc = textureLoad(input_depth, anchor_in, 0);
  let anchor_z = snap_view_depth_from_ndc(anchor_ndc);
  if (anchor_id == 0u || !(anchor_z > 0.0) || anchor_z >= FP16_MAX_SAFE) {
    return;
  }
  let nb_offs = array<vec2i, 4>(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
  for (var ni = 0u; ni < 4u; ni++) {
    let np = clamp(anchor_in + nb_offs[ni], vec2i(0), in_max);
    let nid = textureLoad(current_identity, np, 0).x;
    if (nid != anchor_id) {
      let nz = snap_view_depth_from_ndc(textureLoad(input_depth, np, 0));
      if (nz > 0.0 && nz < anchor_z * 0.94) {
        return;
      }
    }
  }

  var rgb_sum = vec3f(0.0);
  var ct_sum = 0.0;
  var match_cnt = 0.0;
  var min_y = 3.402823466e38;
  var max_y = 0.0;
  for (var dy = 0; dy < 2; dy++) {
    for (var dx = 0; dx < 2; dx++) {
      let op = clamp(base_out + vec2i(dx, dy), vec2i(0), out_max);
      let ip = clamp(
        vec2i(floor((vec2f(op) + vec2f(0.5)) * params.downscale_factor + params.jitter_offset)),
        vec2i(0),
        in_max
      );
      if (textureLoad(current_identity, ip, 0).x == anchor_id) {
        let c = sanitize_hdr(textureLoad(curr_history, op, 0).rgb * inv_exp);
        let ct = clamp(textureLoad(curr_convergence, op, 0).x, 0.0, 1.0);
        let cy = dot(c, vec3f(0.2627, 0.6780, 0.0593));
        min_y = min(min_y, cy);
        max_y = max(max_y, cy);
        rgb_sum += c;
        ct_sum += ct;
        match_cnt += 1.0;
      }
    }
  }
  if (match_cnt < 1.0) {
    return;
  }
  let mean_ct = ct_sum / match_cnt;
  if (mean_ct < 0.10) {
    return;
  }
  let mean_rgb = rgb_sum / match_cnt;
  let mean_y = dot(mean_rgb, vec3f(0.2627, 0.6780, 0.0593));
  // Reject sub-2px high-frequency/aliased 2x2 cells (e.g. Nyquist checkerboards or thin wire edges)
  // so 0.5x resurrection never overwrites crisp high-res fresh samples with 2x2-averaged phase error.
  if (max_y - min_y > max(mean_y, 0.1) * 0.20) {
    return;
  }

  let idx = (gid.y * snap_w + gid.x) * 3u;
  let curr_epoch = params.snap_meta.x & 0xffu;
  let old_id = resurrect_buf[idx + 1u];
  let old_meta = resurrect_buf[idx + 2u];
  let old_ep = unpack_resurrect_epoch(old_meta);
  let old_ct = unpack_resurrect_ct(old_meta);
  let old_z = unpack_resurrect_z(old_meta);
  let old_age = epoch_age_u8(curr_epoch, old_ep);

  // Background-preserving rule: never overwrite a recent converged FARTHER background anchor
  // (age <= 3 epochs = 18-24 frames) with a nearer foreground occluder of a different ID.
  if (old_ep != 0u && old_age <= 3u && old_ct >= 0.10 && old_id != anchor_id && anchor_z < old_z * 0.94) {
    return;
  }

  resurrect_buf[idx] = pack_rgb9e5(mean_rgb);
  resurrect_buf[idx + 1u] = anchor_id;
  resurrect_buf[idx + 2u] = pack_resurrect_meta(anchor_z, mean_ct, curr_epoch);
}
`;

export class NativeTaaRuntime {
  private readonly tsrPrepareLayout: GPUBindGroupLayout;
  private readonly tsrPreparePipeline: PreparedComputePipeline;
  private readonly tsrBlockShadingLayout: GPUBindGroupLayout;
  private readonly tsrBlockShadingPipeline: PreparedComputePipeline;
  private readonly tsr1xBlockShadingLayout: GPUBindGroupLayout;
  private readonly tsr1xBlockShadingPipeline: PreparedComputePipeline;
  private readonly tsr1xBlockShadingStaticPipeline: PreparedComputePipeline;
  private readonly tsrAccumulateLayout: GPUBindGroupLayout;
  private readonly tsrAccumulatePipeline: PreparedComputePipeline;
  private readonly tsr1xFusedLayout: GPUBindGroupLayout;
  private readonly tsr1xFusedPipeline: PreparedComputePipeline;
  private readonly tsr1xStaticFastLayout: GPUBindGroupLayout;
  private readonly tsr1xStaticFastPipeline: PreparedComputePipeline;
  private readonly tsr1xStaticFastMotionPipeline: PreparedComputePipeline;
  private readonly tsr1xFusedExtLayout: GPUBindGroupLayout;
  private readonly tsr1xFusedExtPipeline: PreparedComputePipeline;
  private readonly resurrectSnapshotLayout: GPUBindGroupLayout;
  private readonly resurrectSnapshotPipeline: PreparedComputePipeline;
  private readonly edgeRcasLayout: GPUBindGroupLayout;
  private readonly edgeRcasPipeline: PreparedComputePipeline;

  private readonly bindGroups = new GpuBindGroupCache();
  private lastInputTex: GPUTexture | null = null;
  private readonly sampler: GPUSampler;
  private readonly uniforms: GPUBuffer;
  private readonly edgeRcasUniforms: GPUBuffer;
  private readonly dummyFloatTexture: GPUTexture;
  private readonly dummyUintTexture: GPUTexture;
  private readonly dummyDepthTexture: GPUTexture;
  private readonly dummyFloatView: GPUTextureView;
  private readonly dummyUintView: GPUTextureView;
  private readonly dummyDepthView: GPUTextureView;
  private readonly dummySeedViewBuffer: GPUBuffer;
  private readonly dummyRevsBuffer: GPUBuffer;
  private readonly dummySourceInstancesBuffer: GPUBuffer;
  private readonly sceneLumaStatsBuffer: GPUBuffer;
  private readonly accountingHandles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly uniformScratch = new ArrayBuffer(NATIVE_TAA_UNIFORM_BYTES);
  private readonly uniformU32 = new Uint32Array(this.uniformScratch);
  private readonly uniformF32 = new Float32Array(this.uniformScratch);
  private readonly edgeRcasScratch = new ArrayBuffer(EDGE_RCAS_UNIFORM_BYTES);
  private readonly edgeRcasU32 = new Uint32Array(this.edgeRcasScratch);
  private readonly edgeRcasF32 = new Float32Array(this.edgeRcasScratch);

  private histories: NativeTaaHistoryPair | null = null;
  private tsrHistories: NativeTsrHistorySet | null = null;
  private taaExtJobsBuffer: GPUBuffer | null = null;
  private taaExtJobsBytes = 0;
  private lastCommittedViewProj: Float32Array | null = null;
  private checkpoint: NativeTaaCheckpoint | null = null;
  private pending: {
    readonly jitter: readonly [number, number];
    readonly frameIndex: number;
    readonly inlineClassify: boolean;
    readonly upscale: boolean;
    readonly useStaticFast1x: boolean;
    readonly cameraStatic: boolean;
    readonly currViewProj: Float32Array | null;
    readonly captureSnapshot: boolean;
    readonly snapSlot: number;
    readonly snapEpoch: number;
    readonly snapViewProj: Float64Array | null;
  } | null = null;
  private renderSize: readonly [number, number] = [0, 0];
  private size: readonly [number, number] = [0, 0];
  private index: 0 | 1 = 0;
  private generationValue = 0;
  private frameIndex = -1;
  private previousJitter: readonly [number, number] = [0, 0];
  private preparedJitterDeltaUv: readonly [number, number] = [0, 0];
  private submittedJitterDelta: { readonly uv: readonly [number, number]; readonly frameIndex: number } | null = null;
  private historyValid = false;
  private snapEpochCounter = 0;
  private snapNewestSlot = 0;
  private snapSlotEpochs: number[] = [0, 0, 0, 0];
  private snapViewProjs: (Float64Array | null)[] = [null, null, null, null];
  private lastFence: Promise<void> = Promise.resolve();
  private retiredBytes = 0;
  private permanentResourcesLive = true;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    programs?: NativeTaaRuntime
  ) {
    this.tsrPrepareLayout =
      programs?.tsrPrepareLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTSR prepare layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 10, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 11,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 13,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          },
          { binding: 14, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 15, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 16,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rg16float", access: "write-only" }
          },
          {
            binding: 17,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba8unorm", access: "write-only" }
          },
          {
            binding: 18,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "r16float", access: "write-only" }
          }
        ]
      });
    this.tsrPreparePipeline =
      programs?.tsrPreparePipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTSR prepare",
        layout: device.createPipelineLayout({
          label: "Temporal/NativeTSR prepare pipeline layout",
          bindGroupLayouts: [this.tsrPrepareLayout]
        }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/NativeTSR prepare shader",
            code: NATIVE_TSR_PREPARE_WGSL
          }),
          entryPoint: "main"
        }
      });

    this.tsrBlockShadingLayout =
      programs?.tsrBlockShadingLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTSR block shading layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          {
            binding: 4,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          {
            binding: 5,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba32uint", access: "write-only" }
          },
          {
            binding: 6,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba8unorm", access: "write-only" }
          },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 10, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 11,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba8unorm", access: "write-only" }
          }
        ]
      });
    this.tsrBlockShadingPipeline =
      programs?.tsrBlockShadingPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTSR block shading",
        layout: device.createPipelineLayout({
          label: "Temporal/NativeTSR block shading pipeline layout",
          bindGroupLayouts: [this.tsrBlockShadingLayout]
        }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/NativeTSR block shading shader",
            code: NATIVE_TSR_BLOCK_SHADING_WGSL
          }),
          entryPoint: "main"
        }
      });

    this.tsr1xBlockShadingLayout =
      programs?.tsr1xBlockShadingLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTSR 1x block shading layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 9,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          {
            binding: 10,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          },
          { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 13, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 14, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          {
            binding: 15,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba32uint", access: "write-only" }
          },
          {
            binding: 16,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba8unorm", access: "write-only" }
          },
          {
            binding: 17,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba8unorm", access: "write-only" }
          },
          {
            binding: 18,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "r16float", access: "write-only" }
          }
        ]
      });
    const useBlock1xSubgroups = device.features?.has("subgroups" as GPUFeatureName) ?? false;
    const tsr1xBlockShadingPipelineLayout =
      programs !== undefined
        ? null
        : device.createPipelineLayout({
            label: "Temporal/NativeTSR 1x block shading pipeline layout",
            bindGroupLayouts: [this.tsr1xBlockShadingLayout]
          });
    const tsr1xBlockShadingModule =
      programs !== undefined
        ? null
        : device.createShaderModule({
            label: `Temporal/NativeTSR 1x block shading shader${useBlock1xSubgroups ? " (+sg)" : ""}`,
            code: buildNativeTsr1xBlockShadingWgsl(useBlock1xSubgroups)
          });
    this.tsr1xBlockShadingPipeline =
      programs?.tsr1xBlockShadingPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTSR 1x block shading (motion)",
        layout: tsr1xBlockShadingPipelineLayout!,
        compute: {
          module: tsr1xBlockShadingModule!,
          entryPoint: "main",
          constants: { IS_STATIC_CAMERA: 0 }
        }
      });
    this.tsr1xBlockShadingStaticPipeline =
      programs?.tsr1xBlockShadingStaticPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTSR 1x block shading (static)",
        layout: tsr1xBlockShadingPipelineLayout!,
        compute: {
          module: tsr1xBlockShadingModule!,
          entryPoint: "main",
          constants: { IS_STATIC_CAMERA: 1 }
        }
      });

    this.tsrAccumulateLayout =
      programs?.tsrAccumulateLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTSR accumulate layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 7,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 10,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba16float", access: "write-only" }
          },
          {
            binding: 11,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rg8unorm", access: "write-only" }
          },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 13, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 14, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 15, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          {
            binding: 16,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          }
        ]
      });
    this.tsrAccumulatePipeline =
      programs?.tsrAccumulatePipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTSR accumulate",
        layout: device.createPipelineLayout({
          label: "Temporal/NativeTSR accumulate pipeline layout",
          bindGroupLayouts: [this.tsrAccumulateLayout]
        }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/NativeTSR accumulate shader",
            code: NATIVE_TSR_ACCUMULATE_WGSL
          }),
          entryPoint: "main"
        }
      });

    this.tsr1xFusedLayout =
      programs?.tsr1xFusedLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTaa unified 1x fused layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 11, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 13, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 14,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          {
            binding: 15,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          },
          { binding: 16, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 17, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 18, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 19, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 20, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 21,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba16float", access: "write-only" }
          },
          {
            binding: 22,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rg8unorm", access: "write-only" }
          }
        ]
      });
    this.tsr1xFusedPipeline =
      programs?.tsr1xFusedPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTaa reconstruct",
        layout: device.createPipelineLayout({
          label: "Temporal/NativeTaa unified 1x fused pipeline layout",
          bindGroupLayouts: [this.tsr1xFusedLayout]
        }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/NativeTaa unified 1x fused shader",
            code: NATIVE_TSR_1X_FUSED_WGSL
          }),
          entryPoint: "main"
        }
      });

    this.tsr1xStaticFastLayout =
      programs?.tsr1xStaticFastLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTaa 1x static fast layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 11, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 12,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          {
            binding: 13,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          },
          { binding: 14, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 15, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 16, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 17, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 18,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba16float", access: "write-only" }
          },
          {
            binding: 19,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rg8unorm", access: "write-only" }
          },
          { binding: 20, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          { binding: 21, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } }
        ]
      });
    const tsr1xStaticFastPipelineLayout =
      programs !== undefined
        ? null
        : device.createPipelineLayout({
            label: "Temporal/NativeTaa 1x static fast pipeline layout",
            bindGroupLayouts: [this.tsr1xStaticFastLayout]
          });
    const useStaticFastF16 = device.features?.has("shader-f16") ?? false;
    const useStaticFastSubgroups = device.features?.has("subgroups" as GPUFeatureName) ?? false;
    const tsr1xStaticFastModule =
      programs !== undefined
        ? null
        : device.createShaderModule({
            label: `Temporal/NativeTaa 1x static fast shader (${useStaticFastF16 ? "f16" : "f32"}${useStaticFastSubgroups ? "+sg" : ""})`,
            code: buildNativeTsr1xStaticFastWgsl(useStaticFastF16, useStaticFastSubgroups)
          });
    this.tsr1xStaticFastPipeline =
      programs?.tsr1xStaticFastPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTaa reconstruct static fast (static cam)",
        layout: tsr1xStaticFastPipelineLayout!,
        compute: {
          module: tsr1xStaticFastModule!,
          entryPoint: "main",
          constants: { IS_STATIC_CAMERA: 1 }
        }
      });
    this.tsr1xStaticFastMotionPipeline =
      programs?.tsr1xStaticFastMotionPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTaa reconstruct static fast (motion cam)",
        layout: tsr1xStaticFastPipelineLayout!,
        compute: {
          module: tsr1xStaticFastModule!,
          entryPoint: "main",
          constants: { IS_STATIC_CAMERA: 0 }
        }
      });

    this.tsr1xFusedExtLayout =
      programs?.tsr1xFusedExtLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTaa unified 1x fused ext layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 11, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 13, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 14,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          {
            binding: 15,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          },
          { binding: 16, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 17, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 18, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 19, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 20, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 21,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba16float", access: "write-only" }
          },
          {
            binding: 22,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rg8unorm", access: "write-only" }
          },
          { binding: 23, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
        ]
      });
    this.tsr1xFusedExtPipeline =
      programs?.tsr1xFusedExtPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTaa reconstruct ext",
        layout: device.createPipelineLayout({
          label: "Temporal/NativeTaa unified 1x fused ext pipeline layout",
          bindGroupLayouts: [this.tsr1xFusedExtLayout]
        }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/NativeTaa unified 1x fused ext shader",
            code: NATIVE_TSR_1X_FUSED_EXT_WGSL
          }),
          entryPoint: "main"
        }
      });

    this.resurrectSnapshotLayout =
      programs?.resurrectSnapshotLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTSR resurrection snapshot layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          {
            binding: 4,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          {
            binding: 5,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
        ]
      });
    this.resurrectSnapshotPipeline =
      programs?.resurrectSnapshotPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTSR resurrection snapshot",
        layout: device.createPipelineLayout({
          label: "Temporal/NativeTSR resurrection snapshot pipeline layout",
          bindGroupLayouts: [this.resurrectSnapshotLayout]
        }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/NativeTSR resurrection snapshot shader",
            code: NATIVE_TSR_RESURRECTION_SNAPSHOT_WGSL
          }),
          entryPoint: "main"
        }
      });

    this.edgeRcasLayout =
      programs?.edgeRcasLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTSR edge rcas layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          {
            binding: 2,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: EDGE_RCAS_UNIFORM_BYTES }
          },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 4,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba16float", access: "write-only" }
          }
        ]
      });
    this.edgeRcasPipeline =
      programs?.edgeRcasPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTSR edge rcas",
        layout: device.createPipelineLayout({
          label: "Temporal/NativeTSR edge rcas pipeline layout",
          bindGroupLayouts: [this.edgeRcasLayout]
        }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/NativeTSR edge rcas shader",
            code: NATIVE_TSR_EDGE_RCAS_WGSL
          }),
          entryPoint: "main"
        }
      });

    this.sampler = device.createSampler({
      label: "Temporal/NativeTaa linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });

    const created: (GPUBuffer | GPUTexture)[] = [];
    try {
      this.uniforms = device.createBuffer({
        label: "Temporal/NativeTaa uniforms",
        size: NATIVE_TAA_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      created.push(this.uniforms);
      this.edgeRcasUniforms = device.createBuffer({
        label: "Temporal/NativeTSR edge rcas uniforms",
        size: EDGE_RCAS_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      created.push(this.edgeRcasUniforms);
      this.dummyFloatTexture = device.createTexture({
        label: "Temporal/NativeTaa zero float",
        size: [1, 1],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      created.push(this.dummyFloatTexture);
      this.dummyUintTexture = device.createTexture({
        label: "Temporal/NativeTaa zero uint",
        size: [1, 1],
        format: NATIVE_TEMPORAL_IDENTITY_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      created.push(this.dummyUintTexture);
      this.dummyDepthTexture = device.createTexture({
        label: "Temporal/NativeTaa zero depth",
        size: [1, 1],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      created.push(this.dummyDepthTexture);
      this.dummySeedViewBuffer = device.createBuffer({
        label: "Temporal/NativeTaa dummy seed view",
        size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
        usage: GPUBufferUsage.UNIFORM
      });
      created.push(this.dummySeedViewBuffer);
      this.dummyRevsBuffer = device.createBuffer({
        label: "Temporal/NativeTaa dummy revs",
        size: 16,
        usage: GPUBufferUsage.STORAGE
      });
      created.push(this.dummyRevsBuffer);
      this.dummySourceInstancesBuffer = device.createBuffer({
        label: "Temporal/NativeTaa dummy source instances",
        size: GPU_INSTANCE_RECORD_STRIDE,
        usage: GPUBufferUsage.STORAGE
      });
      created.push(this.dummySourceInstancesBuffer);
      this.sceneLumaStatsBuffer = device.createBuffer({
        label: "Temporal/NativeTSR scene luma stats",
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      created.push(this.sceneLumaStatsBuffer);
      this.dummyFloatView = this.dummyFloatTexture.createView();
      this.dummyUintView = this.dummyUintTexture.createView();
      this.dummyDepthView = this.dummyDepthTexture.createView();

      this.track(this.uniforms, "buffer", NATIVE_TAA_UNIFORM_BYTES);
      this.track(this.edgeRcasUniforms, "buffer", EDGE_RCAS_UNIFORM_BYTES);
      this.track(this.dummyFloatTexture, "texture", 4);
      this.track(this.dummyUintTexture, "texture", 4);
      this.track(this.dummyDepthTexture, "texture", 4);
      this.track(this.dummySeedViewBuffer, "buffer", NATIVE_TEMPORAL_SEED_VIEW_BYTES);
      this.track(this.dummyRevsBuffer, "buffer", 16);
      this.track(this.dummySourceInstancesBuffer, "buffer", GPU_INSTANCE_RECORD_STRIDE);
      this.track(this.sceneLumaStatsBuffer, "buffer", 16);
    } catch (error) {
      for (const resource of created) {
        this.releaseResource(resource);
      }
      throw error;
    }
    void device.lost.then(() => {
      this.destroy();
    });
  }

  /** Prepares all unified 1:1 + <1.0x + Resurrection + Edge-RCAS compute pipelines in parallel (zero stall on renderScale switch). */
  async preparePipelines(_upscale = false): Promise<void> {
    await Promise.all([
      this.tsrPreparePipeline.prepare(),
      this.tsrBlockShadingPipeline.prepare(),
      this.tsr1xBlockShadingPipeline.prepare(),
      this.tsr1xBlockShadingStaticPipeline.prepare(),
      this.tsrAccumulatePipeline.prepare(),
      this.tsr1xFusedPipeline.prepare(),
      this.tsr1xStaticFastPipeline.prepare(),
      this.tsr1xStaticFastMotionPipeline.prepare(),
      this.tsr1xFusedExtPipeline.prepare(),
      this.resurrectSnapshotPipeline.prepare(),
      this.edgeRcasPipeline.prepare()
    ]);
  }

  /** M6 V1/§2.5 contract query for L1 oracle & diagnostics: true when dual-gated Post-TSR/R5 RCAS is active. */
  hasDualGatedRcas(): boolean {
    return !captureAmortizationOff("revert.m6-edge-rcas");
  }

  get generation(): number {
    return this.generationValue;
  }

  get policy(): "native-taa" | null {
    return this.histories === null ? null : "native-taa";
  }

  get readIndex(): 0 | 1 {
    return this.index;
  }

  get writeIndex(): 0 | 1 {
    return (1 - this.index) as 0 | 1;
  }

  get preparedFrameIndex(): number {
    return this.pending?.frameIndex ?? 0;
  }

  /** Exact jitter delta UV (`(curr - prev) / internalRes`) of the prepared frame for downstream R5 composite. */
  get preparedJitterDelta(): readonly [number, number] {
    return this.preparedJitterDeltaUv;
  }

  /** Total TSR-exclusive auxiliary history bytes (luma + rawLuma + blockMemory + convergence + resurrection). */
  get tsrExclusiveHistoryBytes(): number {
    return this.tsrHistoryBytes(this.tsrHistories);
  }

  get allocatedBytes(): number {
    const permanentBytes = this.permanentResourcesLive
      ? NATIVE_TAA_UNIFORM_BYTES +
        EDGE_RCAS_UNIFORM_BYTES +
        12 +
        NATIVE_TEMPORAL_SEED_VIEW_BYTES +
        16 +
        GPU_INSTANCE_RECORD_STRIDE +
        16
      : 0;
    let bytes = this.retiredBytes + permanentBytes + this.taaExtJobsBytes;
    bytes += this.historyBytes(this.histories);
    bytes += this.tsrHistoryBytes(this.tsrHistories);
    if (this.checkpoint !== null && this.checkpoint.histories !== this.histories) {
      bytes += this.historyBytes(this.checkpoint.histories);
    }
    if (this.checkpoint !== null && this.checkpoint.tsrHistories !== this.tsrHistories) {
      bytes += this.tsrHistoryBytes(this.checkpoint.tsrHistories);
    }
    return bytes;
  }

  private historyBytes(histories: NativeTaaHistoryPair | null): number {
    if (histories === null) {
      return 0;
    }
    return histories.width * histories.height * 8 * 2;
  }

  private tsrHistoryBytes(set: NativeTsrHistorySet | null): number {
    if (set === null) {
      return 0;
    }
    const lumaBytes = set.halfWidth * set.halfHeight * 4 * 2;
    const rawLumaBytes = set.rawLumaWidth * set.rawLumaHeight * 2 * 2;
    const blockBytes = set.blockWidth * set.blockHeight * 16 * 2;
    const convBytes = set.outputWidth * set.outputHeight * 2 * 2;
    return lumaBytes + rawLumaBytes + blockBytes + convBytes + set.resurrectBytes;
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    const handle = this.accounting?.created(
      {
        kind,
        bytes,
        owner: "NativeTaaRuntime",
        category: "history",
        label: resource.label
      },
      resource
    );
    if (handle !== undefined) {
      this.accountingHandles.set(resource, handle);
    }
  }

  private releaseResource(resource: GPUBuffer | GPUTexture): void {
    resource.destroy();
    const handle = this.accountingHandles.get(resource);
    if (handle !== undefined) {
      this.accounting!.destroyed(handle);
      this.accountingHandles.delete(resource);
    }
  }

  canRetainHistory(
    width: number,
    height: number,
    outputWidth = width,
    outputHeight = height
  ): boolean {
    return (
      this.histories !== null &&
      this.histories.width === outputWidth &&
      this.histories.height === outputHeight &&
      this.renderSize[0] === width &&
      this.renderSize[1] === height &&
      this.historyValid
    );
  }

  assertPreparedFrame(
    width: number,
    height: number,
    outputWidth = width,
    outputHeight = height
  ): void {
    if (
      this.pending === null ||
      this.histories === null ||
      this.tsrHistories === null ||
      this.renderSize[0] !== width ||
      this.renderSize[1] !== height ||
      this.size[0] !== outputWidth ||
      this.size[1] !== outputHeight
    ) {
      throw new Error("NativeTaa prepared frame does not match the Frame Program domain");
    }
    if (this.histories.color[0] === this.histories.color[1]) {
      throw new Error("NativeTaa read/write color history aliases");
    }
    for (const texture of this.histories.color) {
      if (texture.width !== outputWidth || texture.height !== outputHeight || texture.format !== "rgba16float") {
        throw new Error("NativeTaa color history descriptor changed");
      }
    }
  }

  prepareFrame(command: GPUCommandContext, frame: NativeTaaFrameInput): void {
    if (this.destroyed) {
      throw new Error("NativeTaaRuntime is destroyed");
    }
    if (this.pending !== null || this.checkpoint !== null) {
      throw new Error("NativeTaa frame already prepared");
    }
    this.checkpoint = {
      histories: this.histories,
      tsrHistories: this.tsrHistories,
      renderSize: this.renderSize,
      size: this.size,
      index: this.index,
      generation: this.generationValue,
      frameIndex: this.frameIndex,
      jitter: this.previousJitter,
      valid: this.historyValid,
      snapEpochCounter: this.snapEpochCounter,
      snapNewestSlot: this.snapNewestSlot,
      snapSlotEpochs: [...this.snapSlotEpochs],
      snapViewProjs: [...this.snapViewProjs],
      lastCommittedViewProj: this.lastCommittedViewProj ? new Float32Array(this.lastCommittedViewProj) : null
    };
    try {
      this.prepareFrameCandidate(command, frame);
    } catch (error) {
      this.abort();
      throw error;
    }
  }

  private resetResurrectionState(): void {
    // Advance monotonically past the 4-epoch window so pre-cut entries in resurrectBuffer immediately expire
    // (old_age > 3) and can never alias post-cut snapshot epochs without an extra clearBuffer.
    this.snapEpochCounter = ((this.snapEpochCounter + RESURRECTION_SLOTS) % 255) + 1;
    this.snapNewestSlot = 0;
    this.snapSlotEpochs = [0, 0, 0, 0];
    this.snapViewProjs = [null, null, null, null];
  }

  private prepareFrameCandidate(command: GPUCommandContext, frame: NativeTaaFrameInput): void {
    const outputWidth = frame.outputWidth ?? frame.width;
    const outputHeight = frame.outputHeight ?? frame.height;
    for (const dimension of [frame.width, frame.height, outputWidth, outputHeight]) {
      if (
        !Number.isSafeInteger(dimension) ||
        dimension < 1 ||
        dimension > this.device.limits.maxTextureDimension2D ||
        Math.ceil(dimension / 8) > this.device.limits.maxComputeWorkgroupsPerDimension
      ) {
        throw new RangeError("NativeTaa dimensions exceed the negotiated WebGPU limits");
      }
    }
    if (frame.width > outputWidth || frame.height > outputHeight) {
      throw new RangeError("NativeTSR render dimensions cannot exceed output dimensions");
    }
    if (!frame.jitter.every(Number.isFinite)) {
      throw new RangeError("NativeTaa requires finite jitter offsets");
    }
    if (
      frame.historyReadIndex !== undefined &&
      frame.historyReadIndex !== 0 &&
      frame.historyReadIndex !== 1
    ) {
      throw new RangeError("NativeTaa historyReadIndex must be 0 or 1");
    }

    const upscale = frame.width !== outputWidth || frame.height !== outputHeight;
    const outputChanged =
      this.histories === null ||
      this.histories.width !== outputWidth ||
      this.histories.height !== outputHeight;
    const renderChanged = this.renderSize[0] !== frame.width || this.renderSize[1] !== frame.height;
    const tsrNeededChanged =
      this.tsrHistories === null ||
      this.tsrHistories.upscale !== upscale ||
      this.tsrHistories.renderWidth !== frame.width ||
      this.tsrHistories.renderHeight !== frame.height ||
      this.tsrHistories.outputWidth !== outputWidth ||
      this.tsrHistories.outputHeight !== outputHeight;
    const historyValid =
      !outputChanged &&
      !renderChanged &&
      !tsrNeededChanged &&
      !frame.reset &&
      this.historyValid &&
      this.frameIndex >= 0;

    if (outputChanged) {
      this.allocate(outputWidth, outputHeight);
    } else {
      this.size = [outputWidth, outputHeight];
    }
    if (tsrNeededChanged) {
      this.allocateTsrHistories(frame.width, frame.height, outputWidth, outputHeight, upscale);
    }
    if (!historyValid) {
      this.resetResurrectionState();
    }
    this.renderSize = [frame.width, frame.height];

    if (frame.historyReadIndex !== undefined) {
      if (historyValid && this.index !== frame.historyReadIndex) {
        throw new Error("NativeTaa color history role differs from TemporalFabric");
      }
      this.index = frame.historyReadIndex;
    }

    const jitter: readonly [number, number] = [frame.jitter[0], frame.jitter[1]];
    const previousJitter = historyValid ? this.previousJitter : jitter;
    const nextFrameIndex = historyValid ? this.frameIndex + 1 : 0;
    const downX = frame.width / outputWidth;
    const downY = frame.height / outputHeight;
    const avgLanczosScale = Math.min(1.0, Math.max(0.35, 0.85 * Math.sqrt(downX * downY) + 0.15));
    const halfViewportWidth = Math.hypot(frame.width * 0.5, frame.height * 0.5);
    const phaseCount = fsr3JitterPhaseCount(frame.width, outputWidth);

    const t2Passthrough = captureAmortizationOff("t2.taa-passthrough");
    const revertUnified = captureAmortizationOff("revert.m6-unified-tsr");
    const revertResurrection = captureAmortizationOff("revert.m6-resurrection-history");
    const revertOpticalVmotion = captureAmortizationOff("revert.m6-optical-vmotion");

    const hasAnySnapshot = this.snapSlotEpochs.some((e) => e > 0);
    const hasMatrices =
      frame.unjitteredViewProj !== undefined &&
      frame.unjitteredViewProj !== null &&
      frame.inverseViewProj !== undefined &&
      frame.inverseViewProj !== null &&
      frame.unjitteredViewProj.length >= 16 &&
      frame.inverseViewProj.length >= 16;

    const captureSnapshot =
      !t2Passthrough &&
      !revertResurrection &&
      historyValid &&
      (nextFrameIndex === RESURRECTION_WARMUP_FRAME ||
        (nextFrameIndex >= RESURRECTION_CADENCE_FRAMES && nextFrameIndex % RESURRECTION_CADENCE_FRAMES === 0));

    let nextWriteEpoch = 0;
    let nextWriteSlot = this.snapNewestSlot;
    let nextSnapViewProj: Float64Array | null = null;
    if (captureSnapshot) {
      nextWriteEpoch = (this.snapEpochCounter % 255) + 1;
      nextWriteSlot = hasAnySnapshot ? (this.snapNewestSlot + 1) & (RESURRECTION_SLOTS - 1) : 0;
      if (hasMatrices) {
        nextSnapViewProj = Float64Array.from(frame.unjitteredViewProj!.slice(0, 16));
      }
    }

    let cameraStatic = false;
    let currViewProj: Float32Array | null = null;
    const camVpSrc = frame.cameraUnjitteredViewProj;
    if (camVpSrc !== undefined && camVpSrc !== null && camVpSrc.length >= 16) {
      currViewProj = Float32Array.from(camVpSrc.slice(0, 16));
      if (this.lastCommittedViewProj !== null) {
        cameraStatic = true;
        for (let m = 0; m < 16; m++) {
          if (Math.abs(currViewProj[m]! - this.lastCommittedViewProj[m]!) > 1e-7) {
            cameraStatic = false;
            break;
          }
        }
      }
    }

    let flags = FLAG_HAS_SCENE_LUMA_STATS;
    if (t2Passthrough) flags |= FLAG_T2_PASSTHROUGH;
    if (revertUnified) flags |= FLAG_REVERT_UNIFIED;
    if (revertResurrection) flags |= FLAG_REVERT_RESURRECTION;
    if (revertOpticalVmotion) flags |= FLAG_REVERT_OPTICAL_VMOTION;
    if (hasAnySnapshot && !revertResurrection && !t2Passthrough) flags |= FLAG_HAS_RESURRECTION;
    if (!hasMatrices) flags |= FLAG_RESURRECT_LINEAR;
    if (cameraStatic) flags |= FLAG_CAMERA_STATIC;
    if (frame.hasHashedCoverage ?? true) flags |= FLAG_HAS_HASHED_COVERAGE;

    this.uniformU32[0] = frame.width >>> 0;
    this.uniformU32[1] = frame.height >>> 0;
    this.uniformF32[2] = 1.0 / frame.width;
    this.uniformF32[3] = 1.0 / frame.height;
    this.uniformU32[4] = outputWidth >>> 0;
    this.uniformU32[5] = outputHeight >>> 0;
    this.uniformF32[6] = 1.0 / outputWidth;
    this.uniformF32[7] = 1.0 / outputHeight;
    this.uniformF32[8] = downX;
    this.uniformF32[9] = downY;
    this.uniformF32[10] = jitter[0];
    this.uniformF32[11] = jitter[1];
    this.uniformF32[12] = (jitter[0] - previousJitter[0]) / frame.width;
    this.uniformF32[13] = (jitter[1] - previousJitter[1]) / frame.height;
    this.preparedJitterDeltaUv = [this.uniformF32[12]!, this.uniformF32[13]!];
    this.uniformF32[14] = upscale ? 0.055 : 0.07;
    this.uniformF32[15] = 1.25;
    this.uniformU32[16] = historyValid ? 1 : 0;
    this.uniformU32[17] = frame.inlineClassify ? 1 : 0;
    this.uniformU32[18] = frame.hasTransparentReceiver ? 1 : 0;
    this.uniformU32[19] = frame.hasTransparencyMask ? 1 : 0;
    this.uniformF32[20] = 2.5;
    this.uniformF32[21] = avgLanczosScale;
    this.uniformF32[22] = captureAmortizationOff("revert.taa-shadow-shift-unlock") ? 1.0 : 0.0;
    this.uniformF32[23] = halfViewportWidth;
    this.uniformF32[24] = 8.0; // knee_k: strictly linear on [0, 8.0] (preserves 3-4 nit wires), C1 log knee above 8.0 up to 65504
    this.uniformF32[25] = phaseCount;
    this.uniformU32[26] = (nextFrameIndex & 7) >>> 0;
    this.uniformU32[27] = historyValid && (frame.hasPreviousDepth ?? true) ? 1 : 0;
    this.uniformF32[28] = previousJitter[0];
    this.uniformF32[29] = previousJitter[1];
    this.uniformU32[30] = frame.hasReflectionVirtualMotion ? 1 : 0;
    this.uniformU32[31] = flags >>> 0;

    // Words 32..35: valid snapshot epochs for reading in Accumulate
    for (let s = 0; s < RESURRECTION_SLOTS; s++) {
      this.uniformU32[32 + s] = (this.snapSlotEpochs[s] ?? 0) >>> 0;
    }
    // Words 36..39: snap_meta (curr_write_epoch, newest_read_slot, snap_width, snap_height)
    this.uniformU32[36] = nextWriteEpoch >>> 0;
    this.uniformU32[37] = this.snapNewestSlot >>> 0;
    this.uniformU32[38] = (this.tsrHistories?.snapWidth ?? 0) >>> 0;
    this.uniformU32[39] = (this.tsrHistories?.snapHeight ?? 0) >>> 0;

    // Words 40..103: snap_clip_from_curr_ndc[0..3]
    const currInv = hasMatrices ? Float64Array.from(frame.inverseViewProj!.slice(0, 16)) : null;
    for (let s = 0; s < RESURRECTION_SLOTS; s++) {
      const matOff = 40 + s * 16;
      const snapVp = this.snapViewProjs[s] ?? null;
      if (currInv !== null && snapVp !== null && (this.snapSlotEpochs[s] ?? 0) > 0) {
        mulMat4F64ToF32(snapVp, currInv, this.uniformF32, matOff);
      } else {
        writeIdentityMat4(this.uniformF32, matOff);
      }
    }

    command.writeBuffer(this.uniforms, 0, this.uniformScratch, 0, NATIVE_TAA_UNIFORM_BYTES);
    const useStaticFast1x =
      !upscale &&
      historyValid &&
      frame.inlineClassify &&
      !t2Passthrough &&
      !revertUnified;
    this.pending = {
      jitter,
      frameIndex: nextFrameIndex,
      inlineClassify: frame.inlineClassify,
      upscale,
      useStaticFast1x,
      cameraStatic,
      currViewProj,
      captureSnapshot,
      snapSlot: nextWriteSlot,
      snapEpoch: nextWriteEpoch,
      snapViewProj: nextSnapViewProj
    };
  }

  private allocate(width: number, height: number): void {
    const created: GPUTexture[] = [];
    const createHistory = (slot: 0 | 1): GPUTexture => {
      const texture = this.device.createTexture({
        label: `Temporal/NativeTaa color history ${slot}`,
        size: [width, height],
        format: "rgba16float",
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST
      });
      created.push(texture);
      this.track(texture, "texture", width * height * 8);
      return texture;
    };
    let next: NativeTaaHistoryPair;
    try {
      next = {
        width,
        height,
        color: [createHistory(0), createHistory(1)]
      };
    } catch (error) {
      for (const texture of created) {
        this.releaseResource(texture);
      }
      throw error;
    }
    this.histories = next;
    this.size = [width, height];
    this.index = 0;
    this.frameIndex = -1;
    this.previousJitter = [0, 0];
    this.historyValid = false;
    this.lastCommittedViewProj = null;
    this.generationValue += 1;
    this.submittedJitterDelta = null;
    this.resetResurrectionState();
    this.bindGroups.clear();
  }

  private allocateTsrHistories(
    renderWidth: number,
    renderHeight: number,
    outputWidth: number,
    outputHeight: number,
    upscale: boolean
  ): void {
    const halfWidth = Math.max(1, Math.ceil(renderWidth / 2));
    const halfHeight = Math.max(1, Math.ceil(renderHeight / 2));
    const rawLumaWidth = halfWidth;
    const rawLumaHeight = halfHeight;
    const blockWidth = Math.max(1, Math.ceil(renderWidth / 4));
    const blockHeight = Math.max(1, Math.ceil(renderHeight / 4));
    const snapWidth = Math.max(1, Math.ceil(outputWidth / 2));
    const snapHeight = Math.max(1, Math.ceil(outputHeight / 2));
    const resurrectBytes = snapWidth * snapHeight * 12;

    const created: (GPUTexture | GPUBuffer)[] = [];
    const makePair = (
      labelPrefix: string,
      w: number,
      h: number,
      format: GPUTextureFormat,
      bpp: number
    ): readonly [GPUTexture, GPUTexture] => {
      const pair: GPUTexture[] = [];
      for (const slot of [0, 1] as const) {
        const tex = this.device.createTexture({
          label: `${labelPrefix} ${slot}`,
          size: [w, h],
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
        });
        created.push(tex);
        this.track(tex, "texture", w * h * bpp);
        pair.push(tex);
      }
      return [pair[0]!, pair[1]!];
    };
    try {
      const resurrectBuffer = this.device.createBuffer({
        label: "Temporal/NativeTSR resurrection snapshot buffer",
        size: Math.max(16, resurrectBytes),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      created.push(resurrectBuffer);
      this.track(resurrectBuffer, "buffer", Math.max(16, resurrectBytes));

      this.tsrHistories = {
        upscale,
        renderWidth,
        renderHeight,
        halfWidth,
        halfHeight,
        rawLumaWidth,
        rawLumaHeight,
        blockWidth,
        blockHeight,
        outputWidth,
        outputHeight,
        snapWidth,
        snapHeight,
        luma: makePair("Temporal/NativeTSR luma history", halfWidth, halfHeight, "rgba8unorm", 4),
        rawLuma: makePair("Temporal/NativeTSR raw luma", rawLumaWidth, rawLumaHeight, "r16float", 2),
        blockMemory: makePair("Temporal/NativeTSR block memory", blockWidth, blockHeight, "rgba32uint", 16),
        convergence: makePair("Temporal/NativeTSR convergence", outputWidth, outputHeight, "rg8unorm", 2),
        resurrectBuffer,
        resurrectBytes: Math.max(16, resurrectBytes)
      };
    } catch (error) {
      for (const res of created) {
        this.releaseResource(res);
      }
      throw error;
    }
    this.resetResurrectionState();
    this.bindGroups.clear();
  }

  addToGraph(
    graph: FrameGraph,
    input: NativeTaaGraphInput,
    bind: <T extends object>(name: string, resolve: (runtime: NativeTaaRuntime) => T) => T = (
      _name,
      resolve
    ) => resolve(this)
  ): ResourceId {
    if (this.histories === null || this.tsrHistories === null || this.pending === null) {
      throw new Error("NativeTaaRuntime.prepareFrame must run before FrameGraph registration");
    }
    const outputWidth = input.outputWidth ?? input.width;
    const outputHeight = input.outputHeight ?? input.height;
    const upscale = input.width !== outputWidth || input.height !== outputHeight;
    const halfWidth = Math.max(1, Math.ceil(input.width / 2));
    const halfHeight = Math.max(1, Math.ceil(input.height / 2));
    const blockWidth = Math.max(1, Math.ceil(input.width / 4));
    const blockHeight = Math.max(1, Math.ceil(input.height / 4));

    const previousHistory = graph.import_resource(
      "Temporal/NativeTaa previous history",
      { kind: "imported", domain: "output-full" },
      bind("previous-history", (runtime) => runtime.histories!.color[runtime.readIndex])
    );
    const currentHistory = graph.import_resource(
      "Temporal/NativeTaa current history",
      { kind: "imported", domain: "output-full" },
      bind("current-history", (runtime) => runtime.histories!.color[runtime.writeIndex])
    );
    const uniformsId = graph.import_resource(
      "Temporal/NativeTaa uniforms",
      { kind: "imported" },
      bind("uniforms", (runtime) => runtime.uniforms)
    );
    const prevLumaHistory = graph.import_resource(
      "Temporal/NativeTSR previous luma history",
      { kind: "imported" },
      bind("prev-luma-history", (runtime) => runtime.tsrHistories!.luma[runtime.readIndex])
    );
    const currLumaHistory = graph.import_resource(
      "Temporal/NativeTSR current luma history",
      { kind: "imported" },
      bind("curr-luma-history", (runtime) => runtime.tsrHistories!.luma[runtime.writeIndex])
    );
    const prevRawLuma = graph.import_resource(
      "Temporal/NativeTSR previous raw luma",
      { kind: "imported" },
      bind("prev-raw-luma", (runtime) => runtime.tsrHistories!.rawLuma[runtime.readIndex])
    );
    const currRawLuma = graph.import_resource(
      "Temporal/NativeTSR current raw luma",
      { kind: "imported" },
      bind("curr-raw-luma", (runtime) => runtime.tsrHistories!.rawLuma[runtime.writeIndex])
    );
    const prevBlockMemory = graph.import_resource(
      "Temporal/NativeTSR previous block memory",
      { kind: "imported" },
      bind("prev-block-memory", (runtime) => runtime.tsrHistories!.blockMemory[runtime.readIndex])
    );
    const currBlockMemory = graph.import_resource(
      "Temporal/NativeTSR current block memory",
      { kind: "imported" },
      bind("curr-block-memory", (runtime) => runtime.tsrHistories!.blockMemory[runtime.writeIndex])
    );
    const prevConvergence = graph.import_resource(
      "Temporal/NativeTSR previous convergence",
      { kind: "imported", domain: "output-full" },
      bind("prev-convergence", (runtime) => runtime.tsrHistories!.convergence[runtime.readIndex])
    );
    const currConvergence = graph.import_resource(
      "Temporal/NativeTSR current convergence",
      { kind: "imported", domain: "output-full" },
      bind("curr-convergence", (runtime) => runtime.tsrHistories!.convergence[runtime.writeIndex])
    );
    const resurrectBufferId = upscale
      ? graph.import_resource(
          "Temporal/NativeTSR resurrection buffer",
          { kind: "imported" },
          bind("resurrect-buffer", (runtime) => runtime.tsrHistories!.resurrectBuffer)
        )
      : (-1 as ResourceId);
    const sceneLumaStatsId = graph.import_resource(
      "Temporal/NativeTSR scene luma stats",
      { kind: "imported" },
      bind("scene-luma-stats", (runtime) => runtime.sceneLumaStatsBuffer)
    );

    const hasReceiver = input.transparentReceiver !== undefined;
    const hasTransparency = input.transparencyMask !== undefined && input.transparencyMask !== null;
    const hasPreviousDepth = input.previousDepth !== undefined && input.previousDepth !== null;
    const hasReflectionState = input.reflectionState !== undefined;
    const hasOpticalVirtualMotion = input.opticalVirtualMotion !== undefined && input.opticalVirtualMotion !== null;

    const resolveOpticalVirtualMotionView = (
      resources: { get(id: ResourceId): unknown },
      runtime: NativeTaaRuntime
    ): GPUTextureView => {
      if (hasOpticalVirtualMotion && (input.isOpticalVirtualMotionPopulated?.() ?? true)) {
        const optTex = resources.get(input.opticalVirtualMotion!) as GPUTexture | null;
        if (optTex !== null && optTex !== undefined) {
          return resolveTextureView(optTex);
        }
      }
      if (!hasReflectionState) {
        return runtime.dummyFloatView;
      }
      const owner = resources.get(input.reflectionState!) as {
        readonly frame?: { readonly resolved?: { readonly virtualMotion?: GPUTexture } };
        readonly lastProducts?: { readonly virtualMotion?: GPUTexture } | null;
      } | null;
      const tex = owner?.lastProducts?.virtualMotion ?? owner?.frame?.resolved?.virtualMotion ?? null;
      return tex !== null ? resolveTextureView(tex) : runtime.dummyFloatView;
    };

    let identityId = input.identity;
    let previousIdentityId = input.previousIdentity;
    let seedViewId = input.seedView;
    let instanceRevsId = input.instanceRevs;
    const seedBinder = input.temporalSeed
      ? (input.bindSeed ?? ((_name, resolve) => resolve(input.temporalSeed!)))
      : undefined;
    if (identityId === undefined && seedBinder !== undefined) {
      identityId = graph.import_resource(
        "Temporal/TAA current identity",
        { kind: "imported", domain: "internal-full" },
        seedBinder("taa-current-identity", (owner) => owner.frame.identity)
      );
    }
    if (input.inlineClassify && previousIdentityId === undefined) {
      if (!seedBinder) {
        throw new Error("NativeTaa inline classification requires the prepared NativeTemporalSeed owner");
      }
      previousIdentityId = graph.import_resource(
        "Temporal/previous identity",
        { kind: "imported", domain: "internal-full" },
        seedBinder("previous-identity", (owner) => owner.frame.previousIdentity)
      );
    }
    if (seedViewId === undefined && seedBinder !== undefined) {
      seedViewId = graph.import_resource(
        "Temporal/TAA seed view",
        { kind: "imported" },
        seedBinder("taa-seed-view", (owner) => owner.frame.viewBuffer)
      );
    }
    if (instanceRevsId === undefined && seedBinder !== undefined) {
      instanceRevsId = graph.import_resource(
        "Temporal/TAA instance revs",
        { kind: "imported" },
        seedBinder("taa-instance-revs", (owner) => owner.frame.instanceRevs)
      );
    }

    const runtimeRef = bind("runtime", (runtime) => ({ runtime }));
    const seedRef = input.temporalSeed
      ? (input.bindSeed ?? ((_name, resolve) => resolve(input.temporalSeed!)))(
          "inline-seed-owner",
          (owner) => ({ owner })
        )
      : undefined;

    const encodeResurrectionSnapshotIfDue = (
      command: GPUCommandContext,
      runtime: NativeTaaRuntime,
      resources: { get(id: ResourceId): unknown },
      writtenHistId: ResourceId,
      writtenConvId: ResourceId
    ): void => {
      if (!runtime.pending?.captureSnapshot || runtime.tsrHistories === null) {
        return;
      }
      const snapW = runtime.tsrHistories.snapWidth;
      const snapH = runtime.tsrHistories.snapHeight;
      const snapGroup = runtime.bindGroups.create(runtime.device, {
        layout: runtime.resurrectSnapshotLayout,
        entries: [
          { binding: 0, resource: resolveTextureView(resources.get(writtenHistId)) },
          { binding: 1, resource: resolveTextureView(resources.get(writtenConvId)) },
          { binding: 2, resource: resolveTextureView(resources.get(input.depth)) },
          {
            binding: 3,
            resource:
              identityId !== undefined
                ? resolveTextureView(resources.get(identityId))
                : runtime.dummyUintView
          },
          { binding: 4, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
          {
            binding: 5,
            resource: {
              buffer:
                seedViewId !== undefined
                  ? (resources.get(seedViewId) as GPUBuffer)
                  : runtime.dummySeedViewBuffer
            }
          },
          { binding: 6, resource: { buffer: resources.get(input.preExposure) as GPUBuffer } },
          { binding: 7, resource: { buffer: resources.get(resurrectBufferId) as GPUBuffer } }
        ]
      });
      const snapPass = beginNativeComputePass(command, 399, {
        label: "Temporal/NativeTSR resurrection snapshot"
      });
      snapPass.setPipeline(runtime.resurrectSnapshotPipeline.requirePrepared());
      snapPass.setBindGroup(0, snapGroup);
      snapPass.dispatchWorkgroups(Math.ceil(snapW / 8), Math.ceil(snapH / 8));
      snapPass.end();
    };

    if (!upscale) {
      // ======================================================================
      // Unified 1:1 2-Pass Fused Topology:
      //   Pass 1 (in/4, Scope 375): PreLuma + BlockShading + LumaInstability + SceneLumaStats
      //   Pass 2 (out,  Scope 304): Fused Prepare + 5-tap CR + Resurrection + Accumulate
      // ======================================================================
      let writtenBlockMemory = -1;
      let writtenLumaHistory = -1;
      let writtenRawLuma = -1;
      let shadingChangeId = -1;
      let writtenSceneLumaStats = -1;
      const block1xPass = graph.add(
        "Temporal/NativeTSR block shading",
        { input, runtimeRef },
        (data, resources, context) => {
          const command = context.encoder as GPUCommandContext;
          const runtime = data.runtimeRef.runtime;
          const statsBuffer = resources.get(writtenSceneLumaStats) as GPUBuffer;
          (command.gpu_encoder ?? (command as unknown as GPUCommandEncoder)).clearBuffer(statsBuffer, 0, 16);
          const group = runtime.bindGroups.create(runtime.device, {
            layout: runtime.tsr1xBlockShadingLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(resources.get(data.input.color)) },
              { binding: 1, resource: resolveTextureView(resources.get(data.input.depth)) },
              { binding: 2, resource: resolveTextureView(resources.get(data.input.seed)) },
              {
                binding: 3,
                resource:
                  identityId !== undefined
                    ? resolveTextureView(resources.get(identityId))
                    : runtime.dummyUintView
              },
              { binding: 4, resource: resolveTextureView(resources.get(prevRawLuma)) },
              { binding: 5, resource: resolveTextureView(resources.get(prevBlockMemory)) },
              { binding: 6, resource: resolveTextureView(resources.get(prevLumaHistory)) },
              { binding: 7, resource: resolveTextureView(resources.get(prevConvergence)) },
              { binding: 8, resource: runtime.sampler },
              { binding: 9, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
              {
                binding: 10,
                resource: {
                  buffer:
                    seedViewId !== undefined
                      ? (resources.get(seedViewId) as GPUBuffer)
                      : runtime.dummySeedViewBuffer
                }
              },
              { binding: 11, resource: { buffer: resources.get(data.input.preExposure) as GPUBuffer } },
              {
                binding: 12,
                resource: {
                  buffer:
                    instanceRevsId !== undefined
                      ? (resources.get(instanceRevsId) as GPUBuffer)
                      : runtime.dummyRevsBuffer
                }
              },
              {
                binding: 13,
                resource: {
                  buffer:
                    data.input.sourceInstances !== undefined
                      ? (resources.get(data.input.sourceInstances) as GPUBuffer)
                      : runtime.dummySourceInstancesBuffer
                }
              },
              { binding: 14, resource: { buffer: statsBuffer } },
              { binding: 15, resource: resolveTextureView(resources.get(writtenBlockMemory)) },
              { binding: 16, resource: resolveTextureView(resources.get(shadingChangeId)) },
              { binding: 17, resource: resolveTextureView(resources.get(writtenLumaHistory)) },
              { binding: 18, resource: resolveTextureView(resources.get(writtenRawLuma)) }
            ]
          });
          const compute = beginNativeComputePass(command, 375, {
            label: "Temporal/NativeTSR block shading"
          });
          const blockPipe =
            runtime.pending?.cameraStatic === true && runtime.tsr1xBlockShadingStaticPipeline.isPrepared
              ? runtime.tsr1xBlockShadingStaticPipeline
              : runtime.tsr1xBlockShadingPipeline;
          compute.setPipeline(blockPipe.requirePrepared());
          compute.setBindGroup(0, group);
          compute.dispatchWorkgroups(Math.ceil(blockWidth / 8), Math.ceil(blockHeight / 8));
          compute.end();
        }
      );
      block1xPass.read(input.color);
      block1xPass.read(input.depth);
      block1xPass.read(input.seed);
      if (identityId !== undefined) block1xPass.read(identityId);
      block1xPass.read(prevRawLuma);
      block1xPass.read(prevBlockMemory);
      block1xPass.read(prevLumaHistory);
      block1xPass.read(prevConvergence);
      block1xPass.read(uniformsId);
      if (seedViewId !== undefined) block1xPass.read(seedViewId);
      block1xPass.read(input.preExposure);
      if (instanceRevsId !== undefined) block1xPass.read(instanceRevsId);
      if (input.sourceInstances !== undefined) block1xPass.read(input.sourceInstances);
      writtenBlockMemory = block1xPass.write(currBlockMemory);
      writtenLumaHistory = block1xPass.write(currLumaHistory);
      writtenRawLuma = block1xPass.write(currRawLuma);
      writtenSceneLumaStats = block1xPass.write(sceneLumaStatsId);
      shadingChangeId = block1xPass.create("Temporal/NativeTSR shading change", {
        kind: "transient_texture",
        width: halfWidth,
        height: halfHeight,
        format: "rgba8unorm",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      block1xPass.make_side_effect();

      let writtenHistory = -1;
      let writtenConvergence = -1;
      const fusedPass = graph.add(
        "Temporal/NativeTaa reconstruct",
        { input, runtimeRef, seedRef },
        (data, resources, context) => {
          const command = context.encoder as GPUCommandContext;
          const runtime = data.runtimeRef.runtime;
          const factsId = data.input.inlineClassify ? data.input.response! : data.input.reactiveMask!;
          const colorRes = resources.get(data.input.color) as GPUTexture & { gpu_texture?: GPUTexture };
          runtime.lastInputTex = colorRes?.gpu_texture ?? colorRes ?? null;
          if (captureTapArmed("taa.input")) {
            recordCaptureTap(command, "taa.input", runtime.lastInputTex, runtime.pending?.frameIndex ?? -1);
          }
          const curDepthRes = resources.get(data.input.depth);
          const prevDepthRes = hasPreviousDepth ? resources.get(data.input.previousDepth!) : null;
          const prevDepthView =
            prevDepthRes !== null && prevDepthRes !== curDepthRes
              ? resolveTextureView(prevDepthRes)
              : runtime.dummyDepthView;

          const groupsX = Math.ceil(outputWidth / 8);
          const groupsY = Math.ceil(outputHeight / 8);
          const fastPipe =
            runtime.pending?.cameraStatic === true
              ? runtime.tsr1xStaticFastPipeline
              : runtime.tsr1xStaticFastMotionPipeline;
          const useStaticFast =
            data.input.inlineClassify &&
            runtime.pending?.useStaticFast1x === true &&
            fastPipe.isPrepared &&
            runtime.tsr1xFusedExtPipeline.isPrepared;
          if (useStaticFast) {
            const extBuf = runtime.ensureTaaExtJobsBuffer(outputWidth, outputHeight);
            runtime.device.queue.writeBuffer(extBuf, 0, TAA_EXT_INDIRECT_RESET);
            const prevHistView = resolveTextureView(resources.get(previousHistory));
            const factsView = resolveTextureView(resources.get(factsId));
            const currIdView =
              identityId !== undefined
                ? resolveTextureView(resources.get(identityId))
                : runtime.dummyUintView;
            const prevIdView =
              data.input.inlineClassify && previousIdentityId !== undefined
                ? resolveTextureView(resources.get(previousIdentityId))
                : runtime.dummyUintView;
            const receiverView = hasReceiver
              ? resolveTextureView(resources.get(data.input.transparentReceiver!))
              : runtime.dummyFloatView;
            const transMaskView = hasTransparency
              ? resolveTextureView(resources.get(data.input.transparencyMask!))
              : runtime.dummyFloatView;
            const vmotionView = resolveOpticalVirtualMotionView(resources, runtime);
            const scView = resolveTextureView(resources.get(shadingChangeId));
            const prevConvView = resolveTextureView(resources.get(prevConvergence));
            const uBuf = resources.get(uniformsId) as GPUBuffer;
            const seedViewBuf =
              seedViewId !== undefined
                ? (resources.get(seedViewId) as GPUBuffer)
                : runtime.dummySeedViewBuffer;
            const preExpBuf = resources.get(data.input.preExposure) as GPUBuffer;
            const priorExpBuf = resources.get(data.input.priorExposure) as GPUBuffer;
            const lumaStatsBuf = resources.get(writtenSceneLumaStats) as GPUBuffer;
            const revsBuf =
              instanceRevsId !== undefined
                ? (resources.get(instanceRevsId) as GPUBuffer)
                : runtime.dummyRevsBuffer;
            const outHistView = resolveTextureView(resources.get(writtenHistory));
            const outConvView = resolveTextureView(resources.get(writtenConvergence));

            const fastGroup = runtime.bindGroups.create(runtime.device, {
              layout: runtime.tsr1xStaticFastLayout,
              entries: [
                { binding: 0, resource: resolveTextureView(colorRes) },
                { binding: 1, resource: resolveTextureView(curDepthRes) },
                { binding: 2, resource: prevHistView },
                { binding: 3, resource: factsView },
                { binding: 4, resource: currIdView },
                { binding: 5, resource: prevIdView },
                { binding: 6, resource: receiverView },
                { binding: 7, resource: transMaskView },
                { binding: 8, resource: vmotionView },
                { binding: 9, resource: scView },
                { binding: 10, resource: prevConvView },
                { binding: 11, resource: runtime.sampler },
                { binding: 12, resource: { buffer: uBuf } },
                { binding: 13, resource: { buffer: seedViewBuf } },
                { binding: 14, resource: { buffer: preExpBuf } },
                { binding: 15, resource: { buffer: priorExpBuf } },
                { binding: 16, resource: { buffer: lumaStatsBuf } },
                { binding: 17, resource: { buffer: revsBuf } },
                { binding: 18, resource: outHistView },
                { binding: 19, resource: outConvView },
                { binding: 20, resource: { buffer: extBuf } },
                { binding: 21, resource: prevDepthView }
              ]
            });
            const extGroup = runtime.bindGroups.create(runtime.device, {
              layout: runtime.tsr1xFusedExtLayout,
              entries: [
                { binding: 0, resource: resolveTextureView(colorRes) },
                { binding: 1, resource: resolveTextureView(curDepthRes) },
                { binding: 2, resource: prevDepthView },
                { binding: 3, resource: prevHistView },
                { binding: 4, resource: resolveTextureView(resources.get(data.input.seed)) },
                { binding: 5, resource: factsView },
                { binding: 6, resource: currIdView },
                { binding: 7, resource: prevIdView },
                { binding: 8, resource: receiverView },
                { binding: 9, resource: transMaskView },
                { binding: 10, resource: vmotionView },
                { binding: 11, resource: scView },
                { binding: 12, resource: prevConvView },
                { binding: 13, resource: runtime.sampler },
                { binding: 14, resource: { buffer: uBuf } },
                { binding: 15, resource: { buffer: seedViewBuf } },
                { binding: 16, resource: { buffer: preExpBuf } },
                { binding: 17, resource: { buffer: priorExpBuf } },
                { binding: 18, resource: { buffer: lumaStatsBuf } },
                { binding: 19, resource: { buffer: revsBuf } },
                {
                  binding: 20,
                  resource: {
                    buffer:
                      data.input.sourceInstances !== undefined
                        ? (resources.get(data.input.sourceInstances) as GPUBuffer)
                        : runtime.dummySourceInstancesBuffer
                  }
                },
                { binding: 21, resource: outHistView },
                { binding: 22, resource: outConvView },
                { binding: 23, resource: { buffer: extBuf } }
              ]
            });
            const compute = beginNativeComputePass(command, 304, {
              label: "Temporal/NativeTaa reconstruct"
            });
            compute.setPipeline(fastPipe.requirePrepared());
            compute.setBindGroup(0, fastGroup);
            compute.dispatchWorkgroups(groupsX, groupsY);
            compute.setPipeline(runtime.tsr1xFusedExtPipeline.requirePrepared());
            compute.setBindGroup(0, extGroup);
            compute.dispatchWorkgroupsIndirect(extBuf, 0);
            compute.end();
          } else {
            const group = runtime.bindGroups.create(runtime.device, {
              layout: runtime.tsr1xFusedLayout,
              entries: [
                { binding: 0, resource: resolveTextureView(colorRes) },
                { binding: 1, resource: resolveTextureView(curDepthRes) },
                { binding: 2, resource: prevDepthView },
                { binding: 3, resource: resolveTextureView(resources.get(previousHistory)) },
                { binding: 4, resource: resolveTextureView(resources.get(data.input.seed)) },
                { binding: 5, resource: resolveTextureView(resources.get(factsId)) },
                {
                  binding: 6,
                  resource:
                    identityId !== undefined
                      ? resolveTextureView(resources.get(identityId))
                      : runtime.dummyUintView
                },
                {
                  binding: 7,
                  resource:
                    data.input.inlineClassify && previousIdentityId !== undefined
                      ? resolveTextureView(resources.get(previousIdentityId))
                      : runtime.dummyUintView
                },
                {
                  binding: 8,
                  resource: hasReceiver
                    ? resolveTextureView(resources.get(data.input.transparentReceiver!))
                    : runtime.dummyFloatView
                },
                {
                  binding: 9,
                  resource: hasTransparency
                    ? resolveTextureView(resources.get(data.input.transparencyMask!))
                    : runtime.dummyFloatView
                },
                { binding: 10, resource: resolveOpticalVirtualMotionView(resources, runtime) },
                { binding: 11, resource: resolveTextureView(resources.get(shadingChangeId)) },
                { binding: 12, resource: resolveTextureView(resources.get(prevConvergence)) },
                { binding: 13, resource: runtime.sampler },
                { binding: 14, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
                {
                  binding: 15,
                  resource: {
                    buffer:
                      seedViewId !== undefined
                        ? (resources.get(seedViewId) as GPUBuffer)
                        : runtime.dummySeedViewBuffer
                  }
                },
                { binding: 16, resource: { buffer: resources.get(data.input.preExposure) as GPUBuffer } },
                { binding: 17, resource: { buffer: resources.get(data.input.priorExposure) as GPUBuffer } },
                { binding: 18, resource: { buffer: resources.get(writtenSceneLumaStats) as GPUBuffer } },
                {
                  binding: 19,
                  resource: {
                    buffer:
                      instanceRevsId !== undefined
                        ? (resources.get(instanceRevsId) as GPUBuffer)
                        : runtime.dummyRevsBuffer
                  }
                },
                {
                  binding: 20,
                  resource: {
                    buffer:
                      data.input.sourceInstances !== undefined
                        ? (resources.get(data.input.sourceInstances) as GPUBuffer)
                        : runtime.dummySourceInstancesBuffer
                  }
                },
                { binding: 21, resource: resolveTextureView(resources.get(writtenHistory)) },
                { binding: 22, resource: resolveTextureView(resources.get(writtenConvergence)) }
              ]
            });
            const compute = beginNativeComputePass(command, 304, {
              label: "Temporal/NativeTaa reconstruct"
            });
            compute.setPipeline(runtime.tsr1xFusedPipeline.requirePrepared());
            compute.setBindGroup(0, group);
            compute.dispatchWorkgroups(groupsX, groupsY);
            compute.end();
          }

          if (captureTapArmed("taa.output")) {
            const outRes = resources.get(writtenHistory) as GPUTexture & { gpu_texture?: GPUTexture };
            recordCaptureTap(
              command,
              "taa.output",
              outRes?.gpu_texture ?? outRes ?? null,
              runtime.pending?.frameIndex ?? -1
            );
          }
          if (data.input.inlineClassify && data.seedRef !== undefined) {
            data.seedRef.owner.acceptInlineClassification(command, data.seedRef.owner.frame);
          }
        }
      );

      fusedPass.read(input.color);
      fusedPass.read(input.depth);
      if (hasPreviousDepth) fusedPass.read(input.previousDepth!);
      fusedPass.read(previousHistory);
      fusedPass.read(input.seed);
      fusedPass.read(uniformsId);
      fusedPass.read(input.preExposure);
      fusedPass.read(input.priorExposure);
      fusedPass.read(shadingChangeId);
      fusedPass.read(prevConvergence);
      fusedPass.read(writtenSceneLumaStats);
      if (identityId !== undefined) fusedPass.read(identityId);
      if (seedViewId !== undefined) fusedPass.read(seedViewId);
      if (instanceRevsId !== undefined) fusedPass.read(instanceRevsId);
      if (input.sourceInstances !== undefined) fusedPass.read(input.sourceInstances);
      if (input.inlineClassify) {
        if (input.response === undefined || identityId === undefined || previousIdentityId === undefined) {
          throw new Error("NativeTaa inline classification requires response, identity and previousIdentity");
        }
        fusedPass.read(input.response);
        fusedPass.read(previousIdentityId);
        fusedPass.make_side_effect();
      } else {
        if (input.reactiveMask === undefined || input.reactiveMask === null) {
          throw new Error("NativeTaa external classification requires a classified mask");
        }
        fusedPass.read(input.reactiveMask);
      }
      if (hasReceiver) fusedPass.read(input.transparentReceiver!);
      if (hasTransparency) fusedPass.read(input.transparencyMask!);
      if (hasReflectionState) fusedPass.read(input.reflectionState!);
      if (hasOpticalVirtualMotion) fusedPass.read(input.opticalVirtualMotion!);
      writtenHistory = fusedPass.write(currentHistory);
      writtenConvergence = fusedPass.write(currConvergence);
      return writtenHistory;
    }

    // ========================================================================
    // Unified < 1.0x 3-Pass Native TSR v2 Topology:
    //   Pass 1 (in,   Scope 360): Prepare
    //   Pass 2 (in/4, Scope 375): BlockShading + LumaInstability + SceneLumaStats
    //   Pass 3 (out,  Scope 361): Accumulate (5-tap CR + Resurrection + Structure Tensor)
    // ========================================================================
    let dilatedVelocityId = -1;
    let tsrMetaId = -1;
    let writtenRawLuma = -1;
    const preparePass = graph.add(
      "Temporal/NativeTSR prepare",
      { input, runtimeRef, seedRef },
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const runtime = data.runtimeRef.runtime;
        const factsId = data.input.inlineClassify ? data.input.response! : data.input.reactiveMask!;
        const colorRes = resources.get(data.input.color) as GPUTexture & { gpu_texture?: GPUTexture };
        const curDepthRes = resources.get(data.input.depth);
        const prevDepthRes = hasPreviousDepth ? resources.get(data.input.previousDepth!) : null;
        const prevDepthView =
          prevDepthRes !== null && prevDepthRes !== curDepthRes
            ? resolveTextureView(prevDepthRes)
            : runtime.dummyDepthView;
        const group = runtime.bindGroups.create(runtime.device, {
          layout: runtime.tsrPrepareLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(curDepthRes) },
            { binding: 1, resource: prevDepthView },
            { binding: 2, resource: resolveTextureView(colorRes) },
            { binding: 3, resource: resolveTextureView(resources.get(data.input.seed)) },
            { binding: 4, resource: resolveTextureView(resources.get(factsId)) },
            {
              binding: 5,
              resource:
                identityId !== undefined
                  ? resolveTextureView(resources.get(identityId))
                  : runtime.dummyUintView
            },
            {
              binding: 6,
              resource:
                data.input.inlineClassify && previousIdentityId !== undefined
                  ? resolveTextureView(resources.get(previousIdentityId))
                  : runtime.dummyUintView
            },
            {
              binding: 7,
              resource: hasReceiver
                ? resolveTextureView(resources.get(data.input.transparentReceiver!))
                : runtime.dummyFloatView
            },
            {
              binding: 8,
              resource: hasTransparency
                ? resolveTextureView(resources.get(data.input.transparencyMask!))
                : runtime.dummyFloatView
            },
            { binding: 9, resource: resolveOpticalVirtualMotionView(resources, runtime) },
            { binding: 10, resource: runtime.sampler },
            { binding: 11, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
            { binding: 12, resource: { buffer: resources.get(data.input.preExposure) as GPUBuffer } },
            {
              binding: 13,
              resource: {
                buffer:
                  seedViewId !== undefined
                    ? (resources.get(seedViewId) as GPUBuffer)
                    : runtime.dummySeedViewBuffer
              }
            },
            {
              binding: 14,
              resource: {
                buffer:
                  instanceRevsId !== undefined
                    ? (resources.get(instanceRevsId) as GPUBuffer)
                    : runtime.dummyRevsBuffer
              }
            },
            {
              binding: 15,
              resource: {
                buffer:
                  data.input.sourceInstances !== undefined
                    ? (resources.get(data.input.sourceInstances) as GPUBuffer)
                    : runtime.dummySourceInstancesBuffer
              }
            },
            { binding: 16, resource: resolveTextureView(resources.get(dilatedVelocityId)) },
            { binding: 17, resource: resolveTextureView(resources.get(tsrMetaId)) },
            { binding: 18, resource: resolveTextureView(resources.get(writtenRawLuma)) }
          ]
        });
        const compute = beginNativeComputePass(command, 360, {
          label: "Temporal/NativeTSR prepare"
        });
        compute.setPipeline(runtime.tsrPreparePipeline.requirePrepared());
        compute.setBindGroup(0, group);
        compute.dispatchWorkgroups(Math.ceil(data.input.width / 8), Math.ceil(data.input.height / 8));
        compute.end();

        if (data.input.inlineClassify && data.seedRef !== undefined) {
          data.seedRef.owner.acceptInlineClassification(command, data.seedRef.owner.frame);
        }
      }
    );

    preparePass.read(input.depth);
    if (hasPreviousDepth) preparePass.read(input.previousDepth!);
    preparePass.read(input.color);
    preparePass.read(input.seed);
    preparePass.read(uniformsId);
    preparePass.read(input.preExposure);
    if (identityId !== undefined) preparePass.read(identityId);
    if (seedViewId !== undefined) preparePass.read(seedViewId);
    if (instanceRevsId !== undefined) preparePass.read(instanceRevsId);
    if (input.sourceInstances !== undefined) preparePass.read(input.sourceInstances);
    if (input.inlineClassify) {
      if (input.response === undefined || identityId === undefined || previousIdentityId === undefined) {
        throw new Error("NativeTSR inline classification requires response, identity and previousIdentity");
      }
      preparePass.read(input.response);
      preparePass.read(previousIdentityId);
      preparePass.make_side_effect();
    } else {
      if (input.reactiveMask === undefined || input.reactiveMask === null) {
        throw new Error("NativeTSR external classification requires a classified mask");
      }
      preparePass.read(input.reactiveMask);
    }
    if (hasReceiver) preparePass.read(input.transparentReceiver!);
    if (hasTransparency) preparePass.read(input.transparencyMask!);
    if (hasReflectionState) preparePass.read(input.reflectionState!);
    if (hasOpticalVirtualMotion) preparePass.read(input.opticalVirtualMotion!);
    dilatedVelocityId = preparePass.create("Temporal/NativeTSR dilated velocity", {
      kind: "transient_texture",
      width: input.width,
      height: input.height,
      format: "rg16float",
      domain: "internal-full",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    tsrMetaId = preparePass.create("Temporal/NativeTSR meta", {
      kind: "transient_texture",
      width: input.width,
      height: input.height,
      format: "rgba8unorm",
      domain: "internal-full",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    writtenRawLuma = preparePass.write(currRawLuma);

    // Pass 2: BlockShadingChange + LumaInstability (Scope 375, ceil(in/4))
    let writtenBlockMemory = -1;
    let writtenLumaHistory = -1;
    let shadingChangeId = -1;
    let writtenSceneLumaStats = -1;
    const blockPass = graph.add(
      "Temporal/NativeTSR block shading",
      { runtimeRef },
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const runtime = data.runtimeRef.runtime;
        const statsBuffer = resources.get(writtenSceneLumaStats) as GPUBuffer;
        (command.gpu_encoder ?? (command as unknown as GPUCommandEncoder)).clearBuffer(statsBuffer, 0, 16);
        const group = runtime.bindGroups.create(runtime.device, {
          layout: runtime.tsrBlockShadingLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(resources.get(writtenRawLuma)) },
            { binding: 1, resource: resolveTextureView(resources.get(prevRawLuma)) },
            { binding: 2, resource: resolveTextureView(resources.get(prevBlockMemory)) },
            { binding: 3, resource: resolveTextureView(resources.get(dilatedVelocityId)) },
            { binding: 4, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
            { binding: 5, resource: resolveTextureView(resources.get(writtenBlockMemory)) },
            { binding: 6, resource: resolveTextureView(resources.get(shadingChangeId)) },
            { binding: 7, resource: { buffer: statsBuffer } },
            { binding: 8, resource: resolveTextureView(resources.get(prevLumaHistory)) },
            { binding: 9, resource: resolveTextureView(resources.get(prevConvergence)) },
            { binding: 10, resource: runtime.sampler },
            { binding: 11, resource: resolveTextureView(resources.get(writtenLumaHistory)) }
          ]
        });
        const compute = beginNativeComputePass(command, 375, {
          label: "Temporal/NativeTSR block shading"
        });
        compute.setPipeline(runtime.tsrBlockShadingPipeline.requirePrepared());
        compute.setBindGroup(0, group);
        compute.dispatchWorkgroups(Math.ceil(blockWidth / 8), Math.ceil(blockHeight / 8));
        compute.end();
      }
    );
    blockPass.read(writtenRawLuma);
    blockPass.read(prevRawLuma);
    blockPass.read(prevBlockMemory);
    blockPass.read(dilatedVelocityId);
    blockPass.read(prevLumaHistory);
    blockPass.read(prevConvergence);
    blockPass.read(uniformsId);
    writtenBlockMemory = blockPass.write(currBlockMemory);
    writtenLumaHistory = blockPass.write(currLumaHistory);
    writtenSceneLumaStats = blockPass.write(sceneLumaStatsId);
    shadingChangeId = blockPass.create("Temporal/NativeTSR shading change", {
      kind: "transient_texture",
      width: halfWidth,
      height: halfHeight,
      format: "rgba8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    blockPass.make_side_effect();

    // Pass 3: Unified Accumulate + 5-tap CR + Resurrection + Structure Tensor (Scope 361)
    let writtenHistory = -1;
    let writtenConvergence = -1;
    const accumPass = graph.add(
      "Temporal/NativeTSR accumulate",
      { input, runtimeRef },
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const runtime = data.runtimeRef.runtime;
        const colorRes = resources.get(data.input.color) as GPUTexture & { gpu_texture?: GPUTexture };
        runtime.lastInputTex = colorRes?.gpu_texture ?? colorRes ?? null;
        if (captureTapArmed("taa.input")) {
          recordCaptureTap(command, "taa.input", runtime.lastInputTex, runtime.pending?.frameIndex ?? -1);
        }
        const group = runtime.bindGroups.create(runtime.device, {
          layout: runtime.tsrAccumulateLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(colorRes) },
            { binding: 1, resource: resolveTextureView(resources.get(previousHistory)) },
            { binding: 2, resource: resolveTextureView(resources.get(dilatedVelocityId)) },
            { binding: 3, resource: resolveTextureView(resources.get(tsrMetaId)) },
            { binding: 4, resource: resolveTextureView(resources.get(shadingChangeId)) },
            { binding: 5, resource: resolveTextureView(resources.get(prevConvergence)) },
            { binding: 6, resource: runtime.sampler },
            { binding: 7, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
            { binding: 8, resource: { buffer: resources.get(data.input.preExposure) as GPUBuffer } },
            { binding: 9, resource: { buffer: resources.get(data.input.priorExposure) as GPUBuffer } },
            { binding: 10, resource: resolveTextureView(resources.get(writtenHistory)) },
            { binding: 11, resource: resolveTextureView(resources.get(writtenConvergence)) },
            { binding: 12, resource: { buffer: resources.get(writtenSceneLumaStats) as GPUBuffer } },
            { binding: 13, resource: { buffer: resources.get(resurrectBufferId) as GPUBuffer } },
            { binding: 14, resource: resolveTextureView(resources.get(data.input.depth)) },
            {
              binding: 15,
              resource:
                identityId !== undefined
                  ? resolveTextureView(resources.get(identityId))
                  : runtime.dummyUintView
            },
            {
              binding: 16,
              resource: {
                buffer:
                  seedViewId !== undefined
                    ? (resources.get(seedViewId) as GPUBuffer)
                    : runtime.dummySeedViewBuffer
              }
            }
          ]
        });
        const compute = beginNativeComputePass(command, 361, {
          label: "Temporal/NativeTSR accumulate"
        });
        compute.setPipeline(runtime.tsrAccumulatePipeline.requirePrepared());
        compute.setBindGroup(0, group);
        compute.dispatchWorkgroups(Math.ceil(outputWidth / 8), Math.ceil(outputHeight / 8));
        compute.end();

        encodeResurrectionSnapshotIfDue(command, runtime, resources, writtenHistory, writtenConvergence);

        if (captureTapArmed("taa.output")) {
          const outRes = resources.get(writtenHistory) as GPUTexture & { gpu_texture?: GPUTexture };
          recordCaptureTap(
            command,
            "taa.output",
            outRes?.gpu_texture ?? outRes ?? null,
            runtime.pending?.frameIndex ?? -1
          );
        }
      }
    );

    accumPass.read(input.color);
    accumPass.read(input.depth);
    if (identityId !== undefined) accumPass.read(identityId);
    if (seedViewId !== undefined) accumPass.read(seedViewId);
    accumPass.read(previousHistory);
    accumPass.read(dilatedVelocityId);
    accumPass.read(tsrMetaId);
    accumPass.read(shadingChangeId);
    accumPass.read(prevConvergence);
    accumPass.read(uniformsId);
    accumPass.read(input.preExposure);
    accumPass.read(input.priorExposure);
    accumPass.read(writtenSceneLumaStats);
    accumPass.read(resurrectBufferId);
    writtenHistory = accumPass.write(currentHistory);
    writtenConvergence = accumPass.write(currConvergence);
    return writtenHistory;
  }

  /**
   * M6 §2.5 Post-R5 / Pre-DoF dual-gated RCAS compute pass (Scope 398, 10x10 LDS tile).
   * Gated by `C_t * snrConfidence` and skipped completely when `strength <= 0`, `t2.taa-passthrough`,
   * or `revert.m6-edge-rcas` is armed (returns `input.inputHdr` with zero extra pass/texture).
   */
  addEdgeRcasToGraph(
    graph: FrameGraph,
    input: NativeTsrEdgeRcasGraphInput,
    bind: <T extends object>(name: string, resolve: (runtime: NativeTaaRuntime) => T) => T = (
      _name,
      resolve
    ) => resolve(this)
  ): ResourceId {
    const runtimeRef = bind("runtime", (runtime) => ({ runtime }));
    const currConvergence = graph.import_resource(
      "Temporal/NativeTSR edge rcas convergence",
      { kind: "imported", domain: "output-full" },
      bind("edge-rcas-convergence", (runtime) => runtime.tsrHistories?.convergence[runtime.writeIndex] ?? runtime.dummyFloatTexture)
    );
    let outputHdrId = -1;
    const rcasPass = graph.add(
      "Temporal/NativeTSR edge rcas",
      { input, runtimeRef },
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const runtime = data.runtimeRef.runtime;
        const inRes = resources.get(data.input.inputHdr) as GPUTexture & { gpu_texture?: GPUTexture };
        const inTex = inRes?.gpu_texture ?? inRes;
        const outRes = resources.get(outputHdrId) as GPUTexture & { gpu_texture?: GPUTexture };
        const outTex = outRes?.gpu_texture ?? outRes;

        const strength = data.input.resolveStrength?.() ?? data.input.strength ?? 0.55;
        const disabled =
          captureAmortizationOff("t2.taa-passthrough") ||
          captureAmortizationOff("revert.m6-edge-rcas") ||
          !(strength > 1e-4);
        if (disabled) {
          command.gpu_encoder.copyTextureToTexture(
            { texture: inTex },
            { texture: outTex },
            [data.input.width, data.input.height, 1]
          );
          return;
        }
        runtime.edgeRcasU32[0] = data.input.width >>> 0;
        runtime.edgeRcasU32[1] = data.input.height >>> 0;
        runtime.edgeRcasF32[2] = Math.min(1.0, Math.max(0.0, strength));
        runtime.edgeRcasU32[3] = (data.input.usePreExposure ?? true) ? 1 : 0;
        command.writeBuffer(runtime.edgeRcasUniforms, 0, runtime.edgeRcasScratch, 0, EDGE_RCAS_UNIFORM_BYTES);

        const convRes = resources.get(currConvergence) as GPUTexture | null;
        const convView = convRes !== null ? resolveTextureView(convRes) : runtime.dummyFloatView;
        const group = runtime.bindGroups.create(runtime.device, {
          layout: runtime.edgeRcasLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(inTex) },
            { binding: 1, resource: convView },
            { binding: 2, resource: { buffer: runtime.edgeRcasUniforms } },
            { binding: 3, resource: { buffer: resources.get(data.input.preExposure) as GPUBuffer } },
            { binding: 4, resource: resolveTextureView(outTex) }
          ]
        });
        const compute = beginNativeComputePass(command, 398, {
          label: "Temporal/NativeTSR edge rcas"
        });
        compute.setPipeline(runtime.edgeRcasPipeline.requirePrepared());
        compute.setBindGroup(0, group);
        compute.dispatchWorkgroups(Math.ceil(data.input.width / 8), Math.ceil(data.input.height / 8));
        compute.end();
      }
    );
    rcasPass.read(input.inputHdr);
    rcasPass.read(currConvergence);
    rcasPass.read(input.preExposure);
    outputHdrId = rcasPass.create("Temporal/NativeTSR post-rcas HDR", {
      kind: "transient_texture",
      width: input.width,
      height: input.height,
      format: "rgba16float",
      domain: "output-full",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST
    });
    return outputHdrId;
  }

  /** Cold diagnostic access to the latest committed reconstructed linear HDR texture. */
  get lastOutputTexture(): GPUTexture | null {
    if (this.histories === null || !this.historyValid) {
      return null;
    }
    return this.histories.color[this.index] ?? null;
  }

  /** Cold diagnostic & L1 oracle access to the latest committed `rg8unorm` convergence texture (`C_t, S_t`). */
  get lastConvergenceTexture(): GPUTexture | null {
    if (this.tsrHistories === null) {
      return null;
    }
    return this.tsrHistories.convergence[this.pending !== null ? this.writeIndex : this.index] ?? null;
  }

  /** Cold diagnostic access to the latest pre-TAA/TSR linear HDR input texture. */
  get lastInputTexture(): GPUTexture | null {
    return this.lastInputTex;
  }

  commit(fence: Promise<void> = Promise.resolve()): void {
    if (this.pending === null || this.checkpoint === null) {
      throw new Error("NativeTaa commit requires a prepared frame");
    }
    if (this.checkpoint.histories !== null && this.checkpoint.histories !== this.histories) {
      this.retire(this.checkpoint.histories, this.lastFence);
    }
    if (this.checkpoint.tsrHistories !== null && this.checkpoint.tsrHistories !== this.tsrHistories) {
      this.retireTsrHistories(this.checkpoint.tsrHistories, this.lastFence);
    }
    if (this.pending.captureSnapshot) {
      this.snapEpochCounter = this.pending.snapEpoch;
      this.snapNewestSlot = this.pending.snapSlot;
      this.snapSlotEpochs[this.pending.snapSlot] = this.pending.snapEpoch;
      this.snapViewProjs[this.pending.snapSlot] = this.pending.snapViewProj;
    }
    this.previousJitter = this.pending.jitter;
    this.frameIndex = this.pending.frameIndex;
    this.lastCommittedViewProj = this.pending.currViewProj;
    this.submittedJitterDelta = Object.freeze({ uv: this.preparedJitterDeltaUv, frameIndex: this.pending.frameIndex });
    this.index = this.writeIndex;
    this.historyValid = true;
    this.lastFence = fence;
    this.pending = null;
    this.checkpoint = null;
    commitCaptureTaps(["taa.input", "taa.output"]);
  }

  abort(): void {
    abortCaptureTaps(["taa.input", "taa.output"]);
    if (this.checkpoint === null) {
      this.pending = null;
      return;
    }
    if (this.histories !== null && this.histories !== this.checkpoint.histories) {
      this.retire(this.histories, null);
    }
    if (this.tsrHistories !== null && this.tsrHistories !== this.checkpoint.tsrHistories) {
      this.retireTsrHistories(this.tsrHistories, null);
    }
    this.histories = this.checkpoint.histories;
    this.tsrHistories = this.checkpoint.tsrHistories;
    this.renderSize = this.checkpoint.renderSize;
    this.size = this.checkpoint.size;
    this.index = this.checkpoint.index;
    this.generationValue = this.checkpoint.generation;
    this.frameIndex = this.checkpoint.frameIndex;
    this.previousJitter = this.checkpoint.jitter;
    this.historyValid = this.checkpoint.valid;
    this.snapEpochCounter = this.checkpoint.snapEpochCounter;
    this.snapNewestSlot = this.checkpoint.snapNewestSlot;
    this.snapSlotEpochs = [...this.checkpoint.snapSlotEpochs];
    this.snapViewProjs = [...this.checkpoint.snapViewProjs];
    this.lastCommittedViewProj = this.checkpoint.lastCommittedViewProj;
    this.pending = null;
    this.checkpoint = null;
  }

  invalidate(): void {
    this.historyValid = false;
    this.frameIndex = -1;
    this.previousJitter = [0, 0];
    this.lastCommittedViewProj = null;
    this.submittedJitterDelta = null;
    this.resetResurrectionState();
  }

  releaseHistory(): void {
    this.abort();
    if (this.histories !== null) {
      this.retire(this.histories, this.lastFence);
      this.histories = null;
    }
    if (this.tsrHistories !== null) {
      this.retireTsrHistories(this.tsrHistories, this.lastFence);
      this.tsrHistories = null;
    }
    this.retireTaaExtJobsBuffer(this.lastFence);
    this.renderSize = [0, 0];
    this.size = [0, 0];
    this.index = 0;
    this.frameIndex = -1;
    this.previousJitter = [0, 0];
    this.historyValid = false;
    this.lastCommittedViewProj = null;
    this.submittedJitterDelta = null;
    this.resetResurrectionState();
    this.bindGroups.clear();
  }

  private ensureTaaExtJobsBuffer(width: number, height: number): GPUBuffer {
    const bytes = Math.max(64, (4 + width * height) * 4);
    if (this.taaExtJobsBuffer !== null && this.taaExtJobsBuffer.size >= bytes && this.taaExtJobsBuffer.size <= bytes * 2) {
      return this.taaExtJobsBuffer;
    }
    this.retireTaaExtJobsBuffer(this.lastFence);
    const buf = this.device.createBuffer({
      label: "Temporal/NativeTaa static ext pixel queue",
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    });
    if (this.accounting) {
      const handle = this.accounting.trackBuffer(buf, "NativeTaaRuntime", "work-cache");
      this.accountingHandles.set(buf, handle);
    }
    this.taaExtJobsBuffer = buf;
    this.taaExtJobsBytes = bytes;
    this.bindGroups.clear();
    return buf;
  }

  private retireTaaExtJobsBuffer(fence: Promise<void> | null): void {
    const buf = this.taaExtJobsBuffer;
    if (buf === null) {
      return;
    }
    const bytes = this.taaExtJobsBytes;
    this.taaExtJobsBuffer = null;
    this.taaExtJobsBytes = 0;
    const handle = this.accountingHandles.get(buf);
    if (handle !== undefined) {
      this.accounting?.setRetired(handle, fence !== null);
    }
    const release = (): void => {
      this.releaseResource(buf);
      if (fence !== null) {
        this.retiredBytes -= bytes;
      }
    };
    if (fence !== null) {
      this.retiredBytes += bytes;
      void fence.then(release, release);
    } else {
      release();
    }
  }

  private retire(histories: NativeTaaHistoryPair, fence: Promise<void> | null): void {
    const bytes = this.historyBytes(histories);
    for (const texture of histories.color) {
      const handle = this.accountingHandles.get(texture);
      if (handle !== undefined) {
        this.accounting?.setRetired(handle, fence !== null);
      }
    }
    const destroyAll = (): void => {
      for (const texture of histories.color) {
        this.releaseResource(texture);
      }
      if (fence !== null) {
        this.retiredBytes -= bytes;
      }
    };
    if (fence !== null) {
      this.retiredBytes += bytes;
      void fence.then(destroyAll, destroyAll);
    } else {
      destroyAll();
    }
  }

  private retireTsrHistories(set: NativeTsrHistorySet, fence: Promise<void> | null): void {
    const bytes = this.tsrHistoryBytes(set);
    const resources: (GPUTexture | GPUBuffer)[] = [
      ...set.luma,
      ...set.rawLuma,
      ...set.blockMemory,
      ...set.convergence,
      set.resurrectBuffer
    ];
    for (const res of resources) {
      const handle = this.accountingHandles.get(res);
      if (handle !== undefined) {
        this.accounting?.setRetired(handle, fence !== null);
      }
    }
    const destroyAll = (): void => {
      for (const res of resources) {
        this.releaseResource(res);
      }
      if (fence !== null) {
        this.retiredBytes -= bytes;
      }
    };
    if (fence !== null) {
      this.retiredBytes += bytes;
      void fence.then(destroyAll, destroyAll);
    } else {
      destroyAll();
    }
  }

  /** Capture export only: jitter delta (uv) the last committed frame removed from Seed motion, or null. */
  submittedJitterDeltaUv(): { readonly uv: readonly [number, number]; readonly frameIndex: number } | null {
    return this.submittedJitterDelta;
  }

  jitterEvidence() {
    if (this.size[0] <= 0) {
      return null;
    }
    const phaseCount = fsr3JitterPhaseCount(this.renderSize[0] || this.size[0], this.size[0]);
    return Object.freeze({
      phaseCount,
      submittedFrames: Math.max(0, this.frameIndex + 1),
      lastJitter: Object.freeze([...this.previousJitter]) as readonly [number, number]
    });
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.releaseHistory();
    this.permanentResourcesLive = false;
    const fence = this.lastFence;
    const permanents = [
      this.uniforms,
      this.edgeRcasUniforms,
      this.dummyFloatTexture,
      this.dummyUintTexture,
      this.dummyDepthTexture,
      this.dummySeedViewBuffer,
      this.dummyRevsBuffer,
      this.dummySourceInstancesBuffer,
      this.sceneLumaStatsBuffer
    ] as const;
    for (const resource of permanents) {
      const handle = this.accountingHandles.get(resource);
      if (handle !== undefined) {
        this.accounting?.setRetired(handle, true);
      }
    }
    const permanentBytes =
      NATIVE_TAA_UNIFORM_BYTES +
      EDGE_RCAS_UNIFORM_BYTES +
      12 +
      NATIVE_TEMPORAL_SEED_VIEW_BYTES +
      16 +
      GPU_INSTANCE_RECORD_STRIDE +
      16;
    this.retiredBytes += permanentBytes;
    const releasePermanent = (): void => {
      for (const resource of permanents) {
        this.releaseResource(resource);
      }
      this.retiredBytes -= permanentBytes;
    };
    void fence.then(releasePermanent, releasePermanent);
  }
}
