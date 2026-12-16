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
import { REC2020_GAMUT_PROJECT_WGSL } from "../../shaders/working_color.js";
import type { NativeTemporalSeed, NativeTemporalSeedGraphBinder } from "./NativeTemporalSeed.js";

/** 32 × 4 B = 128 B (16-byte aligned; preserves slots 0..27 compatibility and adds previous_jitter_offset). */
export const NATIVE_TAA_UNIFORM_BYTES = 128;

export interface NativeTaaFrameInput {
  readonly width: number;
  readonly height: number;
  /** Output domain width (defaults to `width` for 1:1 native TAA; `> width` activates 3-Pass Native TSR v2). */
  readonly outputWidth?: number;
  /** Output domain height (defaults to `height` for 1:1 native TAA; `> height` activates 3-Pass Native TSR v2). */
  readonly outputHeight?: number;
  readonly jitter: readonly [number, number];
  readonly reset: boolean;
  readonly inlineClassify: boolean;
  readonly hasTransparentReceiver?: boolean;
  readonly hasTransparencyMask?: boolean;
  /** Explicit previous-depth availability for R10 disocclusion (defaults to `true` when omitted for legacy callers). */
  readonly hasPreviousDepth?: boolean;
  /** True when HybridReflectionsRuntime publishes half-res R9/R4 virtual motion + reactivity. */
  readonly hasReflectionVirtualMotion?: boolean;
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
  /** Optional HybridReflectionsRuntime FrameGraph state dependency providing R9/R4 virtualMotion after Refl executes (0 B when off). */
  readonly reflectionState?: ResourceId;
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

interface NativeTaaHistoryPair {
  readonly width: number;
  readonly height: number;
  readonly color: readonly [GPUTexture, GPUTexture];
}

/** 3-Pass Native TSR v2 extra histories (allocated strictly when `< 1.0x` upscale is active; 0 B in 1.0x / bypass). */
interface NativeTsrHistorySet {
  readonly renderWidth: number;
  readonly renderHeight: number;
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  /** 4-frame de-exposed physical luma ring (`rgba16float`, internal res). */
  readonly luma: readonly [GPUTexture, GPUTexture];
  /** Raw unblurred physical luma (`r16float`, internal res) for exact FSR3 5-tap sorted-set shading change. */
  readonly rawLuma: readonly [GPUTexture, GPUTexture];
  /** 8-frame `f16` log-luma block ring (`rgba32uint`, ceil(W_in/4) x ceil(H_in/4)). */
  readonly blockMemory: readonly [GPUTexture, GPUTexture];
  /** Normalized subpixel convergence memory `M_t / 16` (`r8unorm`, output res, isolated from color.a `lock`). */
  readonly convergence: readonly [GPUTexture, GPUTexture];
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
}

const TEMPORAL_SHARED_MATH_WGSL = /* wgsl */ `
struct NativeTaaUniforms {
  resolution: vec2u,            // internal render resolution
  inv_resolution: vec2f,        // 1.0 / internal render resolution
  output_resolution: vec2u,     // output display resolution
  inv_output_resolution: vec2f,
  downscale_factor: vec2f,      // vec2f(resolution) / vec2f(output_resolution)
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
  reserved0: f32,
  half_viewport_width: f32,     // length(vec2f(resolution) * 0.5)
  knee_k: f32,                  // piecewise-linear knee threshold (strictly linear on [0, K])
  jitter_phase_count: f32,      // fsr3JitterPhaseCount(renderWidth, outputWidth)
  frame_ring_slot: u32,         // frameIndex % 8u for 8-frame f16 block memory ring
  has_previous_depth: u32,      // 1u when valid previousDepth is bound
  previous_jitter_offset: vec2f, // previous frame raster pixel jitter offset for raw luma matching
  has_reflection_vmotion: u32,   // 1u when HybridReflectionsRuntime R9/R4 virtual motion texture is bound
  pad1: u32,
}

const KNEE_SPAN: f32 = 2.0;
const FP16_MAX_SAFE: f32 = 65504.0;

fn max3(v: vec3f) -> f32 {
  return max(v.x, max(v.y, v.z));
}

// Piecewise-linear + C1 logarithmic knee compression (Architecture V2 §7.2, Q12 & R12):
// - Strictly linear identity on [0, K] -> zero Jensen darkening on standard midtones & bright diffuse.
// - C1-smooth logarithmic compression above K: f(m) = K + K * ln(1 + (m - K) / K), exact analytical
//   inverse m = K + K * (exp((y - K) / K) - 1) with full f32 precision up to 65504 (no rational
//   asymptote crash on 128 -> 8192 HDR boundaries).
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

fn lanczos2_approx(offset: f32) -> f32 {
  return lanczos2_approx_sq(offset * offset);
}

// 1.5-px Blackman-Harris sub-pixel reconstruction kernel over [-0.5, 0.5] Halton jitter.
// Analytical 2D mean over [-0.5, 0.5]^2 is 0.2824 -> dividing by 0.2824 preserves E[sample_w] == 1.0.
fn taa_bh15(offset_px: f32) -> f32 {
  let u = 6.28318530718 * (clamp(offset_px, -0.75, 0.75) * (1.0 / 1.5) + 0.5);
  let c1 = cos(u);
  let c2 = 2.0 * c1 * c1 - 1.0;
  let c3 = (4.0 * c1 * c1 - 3.0) * c1;
  return max(0.35875 - 0.48829 * c1 + 0.14128 * c2 - 0.01168 * c3, 0.0);
}

// Google Filament taa.mat (41f996de, Apache-2.0) YCoCg ray-box clipping
fn clip_ycocg_to_box(box_min: vec3f, box_max: vec3f, current_color: vec3f, history_color: vec3f) -> vec3f {
  if (all(history_color >= box_min) && all(history_color <= box_max)) {
    return history_color;
  }
  let ray = current_color - history_color;
  let safe_ray = select(
    max(ray, vec3f(1e-5)),
    min(ray, vec3f(-1e-5)),
    ray < vec3f(0.0)
  );
  let inv_ray = 1.0 / safe_ray;
  let t_max = (box_max - history_color) * inv_ray;
  let t_min = (box_min - history_color) * inv_ray;
  let entry = min(t_max, t_min);
  let t = clamp(max3(entry), 0.0, 1.0);
  return history_color + ray * t;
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
`;

// Shared 4-tap manual bilinear depth disocclusion (Fsr3PrepareReactivityPass.ts:60-98, MIT + RenderTargets depthPrevious).
// Compares reprojected linear view-Z `expected_depth` against reverse-Z `previous_depth` decoded via `seed_view.previous_projection`.
// Works for both infinite reverse-Z (PerspectiveCamera: p22=0, p32=near) and finite reverse-Z (p22=n/(f-n), p32=f*n/(f-n)).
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
  // When a static background pixel has no foreground anywhere in its current 3x3 (!need_dilated_depth),
  // check if previous_depth[pixel] belonged to a >=2x2 solid foreground occluder that just moved away:
  // catches jitter-straddled trailing wakes where the 2x2 bilinear box clipped the old edge (potential=false)
  // while staying immune to static edges (guarded by !need_dilated_depth) and static subpixel wires.
  if (check_static_solid_wake) {
    let px = clamp(vec2i(floor(curr_uv * res_f)), vec2i(0), res_i - vec2i(1));
    let c_prev_z = previous_view_depth_from_ndc(textureLoad(previous_depth, px, 0));
    let c_diff = expected_depth - c_prev_z;
    let c_req = 1.37e-5 * params.half_viewport_width * max(expected_depth, c_prev_z);
    if (c_diff > c_req) {
      let l_z = previous_view_depth_from_ndc(textureLoad(previous_depth, clamp(px + vec2i(-1, 0), vec2i(0), res_i - vec2i(1)), 0));
      let r_z = previous_view_depth_from_ndc(textureLoad(previous_depth, clamp(px + vec2i(1, 0), vec2i(0), res_i - vec2i(1)), 0));
      let u_z = previous_view_depth_from_ndc(textureLoad(previous_depth, clamp(px + vec2i(0, -1), vec2i(0), res_i - vec2i(1)), 0));
      let d_z = previous_view_depth_from_ndc(textureLoad(previous_depth, clamp(px + vec2i(0, 1), vec2i(0), res_i - vec2i(1)), 0));
      let h_solid = (expected_depth - l_z > c_req) || (expected_depth - r_z > c_req);
      let v_solid = (expected_depth - u_z > c_req) || (expected_depth - d_z > c_req);
      if (h_solid && v_solid) {
        return clamp(1.0 - c_req / c_diff, 0.0, 1.0);
      }
    }
  }
  return 0.0;
}
`;

// Shared 12-tap Lanczos2 cross history sampler (FidelityFX SDK 1.1.4, MIT) in linear RGB with
// bit-exact 1-tap static fast path and strict center 2x2 deringing clamp (eliminates outer negative-lobe ringing).
const HISTORY_SAMPLE_12TAP_WGSL = /* wgsl */ `
fn sample_history_lanczos12(uv: vec2f, delta_pre_exposure: f32) -> vec4f {
  let size = vec2i(params.output_resolution);
  let sample_pos = uv * vec2f(size) - vec2f(0.5);
  let nearest = round(sample_pos);
  if (all(abs(sample_pos - nearest) < vec2f(2e-3))) {
    let exact = clamp(vec2i(nearest), vec2i(0), size - vec2i(1));
    let raw_s = textureLoad(previous_history, exact, 0);
    return vec4f(sanitize_hdr(raw_s.rgb * delta_pre_exposure), clamp(raw_s.a, 0.0, 2.0));
  }
  let frac = fract(sample_pos);
  let base = vec2i(floor(sample_pos));
  var min_center = vec4f(3.402823466e38);
  var max_center = vec4f(-3.402823466e38);
  var hw: array<f32, 4>;
  var vw: array<f32, 4>;
  for (var tap = 0; tap < 4; tap++) {
    let dx = f32(tap - 1) - frac.x;
    let dy = f32(tap - 1) - frac.y;
    hw[tap] = lanczos2_approx_sq(dx * dx);
    vw[tap] = lanczos2_approx_sq(dy * dy);
  }
  var result = vec4f(0.0);
  var weight_sum = 0.0;
  for (var row = 0; row < 4; row++) {
    let wy = vw[row];
    let outer_row = row == 0 || row == 3;
    for (var col = 0; col < 4; col++) {
      if (outer_row && (col == 0 || col == 3)) {
        continue;
      }
      let p = clamp(base + vec2i(col - 1, row - 1), vec2i(0), size - vec2i(1));
      let raw = textureLoad(previous_history, p, 0);
      let s = vec4f(sanitize_hdr(raw.rgb * delta_pre_exposure), clamp(raw.a, 0.0, 2.0));
      if (row >= 1 && row <= 2 && col >= 1 && col <= 2) {
        min_center = min(min_center, s);
        max_center = max(max_center, s);
      }
      let w = hw[col] * wy;
      result += s * w;
      weight_sum += w;
    }
  }
  let inv_w = 1.0 / max(weight_sum, 1e-6);
  return clamp(result * inv_w, min_center, max_center);
}
`;

// Single-pass 1:1 native-scale temporal anti-aliasing (aligned with Native TSR v2:
// perspective-adaptive depthPrevious disocclusion R10, linear-domain 12-tap center-2x2 history,
// piecewise-linear knee blend Q12, full FP16 65504 specular preservation R12, no static_lock collapse).
export const NATIVE_TAA_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

// Color, depth and temporal inputs
@group(0) @binding(0) var input_color: texture_2d<f32>;
@group(0) @binding(1) var input_depth: texture_depth_2d;
@group(0) @binding(2) var previous_history: texture_2d<f32>;
@group(0) @binding(3) var temporal_seed: texture_2d<u32>;
@group(0) @binding(4) var response_or_mask: texture_2d<f32>;
@group(0) @binding(5) var current_identity: texture_2d<u32>;
@group(0) @binding(6) var previous_identity: texture_2d<u32>;
@group(0) @binding(7) var transparent_receiver: texture_2d<f32>;
@group(0) @binding(8) var transparency_mask: texture_2d<f32>;
@group(0) @binding(9) var linear_clamp: sampler;

// Frame state and GPU pre-exposure buffers
@group(0) @binding(10) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(11) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(12) var<storage, read> prior_exposure: array<f32>;

// Reconstructed output (unsharpened working-linear Rec.2020 * P_t + sample confidence in alpha)
@group(0) @binding(13) var output_history: texture_storage_2d<rgba16float, write>;

// Analytic static reprojection + lossless per-instance revision factorization + previous depth
@group(0) @binding(14) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(15) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(16) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(17) var previous_depth: texture_depth_2d;
@group(0) @binding(18) var reflection_virtual_motion: texture_2d<f32>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}
${DEPTH_DISOCCLUSION_HELPER_WGSL}
${HISTORY_SAMPLE_12TAP_WGSL}

const TILE_BORDER: i32 = 1;
const TILE_DIM: u32 = 10u;
const FLAG_HASHED_ALPHA: u32 = 1u;
const FLAG_THRESHOLD_MASK: u32 = 2u;

var<workgroup> tile_ycocg_depth: array<vec4f, 100>;
var<workgroup> tile_flags: array<u32, 100>;

fn clamp_pixel(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(params.resolution) - vec2i(1));
}

fn decode_tile_flags(facts: vec4f) -> u32 {
  var flags = 0u;
  if (params.inline_classify != 0u) {
    if (facts.z > 0.25 && facts.z < 0.75) {
      flags |= FLAG_HASHED_ALPHA;
    }
    if (facts.z > 0.75) {
      flags |= FLAG_THRESHOLD_MASK;
    }
  } else {
    let mask_bits = u32(round(facts.w * 255.0));
    if ((mask_bits & ${NATIVE_TEMPORAL_HASHED_COVERAGE_BIT}u) != 0u) {
      flags |= FLAG_HASHED_ALPHA;
    }
  }
  return flags;
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let tile_origin = vec2i(group_id.xy * 8u) - vec2i(TILE_BORDER);
  let pixel = vec2i(global_id.xy);
  let local_center = vec2i(local_id.xy) + vec2i(TILE_BORDER);
  let center_idx = u32(local_center.y) * TILE_DIM + u32(local_center.x);

  let own_coord = clamp_pixel(pixel);
  let own_safe_hdr = sanitize_hdr(textureLoad(input_color, own_coord, 0).rgb);
  let center_depth = textureLoad(input_depth, own_coord, 0);
  let center_facts = textureLoad(response_or_mask, own_coord, 0);
  tile_ycocg_depth[center_idx] = vec4f(rgb_to_ycocg(own_safe_hdr), center_depth);
  tile_flags[center_idx] = decode_tile_flags(center_facts);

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
    let b_idx = by * TILE_DIM + bx;
    let b_coord = clamp_pixel(tile_origin + vec2i(i32(bx), i32(by)));
    let b_safe_hdr = sanitize_hdr(textureLoad(input_color, b_coord, 0).rgb);
    let b_depth = textureLoad(input_depth, b_coord, 0);
    let b_facts = textureLoad(response_or_mask, b_coord, 0);
    tile_ycocg_depth[b_idx] = vec4f(rgb_to_ycocg(b_safe_hdr), b_depth);
    tile_flags[b_idx] = decode_tile_flags(b_facts);
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.resolution)) {
    return;
  }

  let uv = (vec2f(global_id.xy) + vec2f(0.5)) * params.inv_resolution;

  // Phase A: Depth dilation, analytic reprojection, and identity + depth disocclusion (R10).
  var nearest_depth = center_depth;
  var nearest_offset = vec2i(0);
  var hashed_count = 0u;
  var nearest_leaf_depth = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let tile_coord = local_center + vec2i(dx, dy);
      let tile_slot = u32(tile_coord.y) * TILE_DIM + u32(tile_coord.x);
      let sample_depth = tile_ycocg_depth[tile_slot].w;
      let sample_flags = tile_flags[tile_slot];
      if (sample_depth > nearest_depth) {
        nearest_depth = sample_depth;
        nearest_offset = vec2i(dx, dy);
      }
      if ((sample_flags & FLAG_HASHED_ALPHA) != 0u) {
        hashed_count += 1u;
        nearest_leaf_depth = max(nearest_leaf_depth, sample_depth);
      }
    }
  }

  var history_uv = uv;
  var motion_speed_px = 0.0;
  var raw_react = 0.0;
  var disocclusion = 0.0;
  var foliage_bernoulli = 0.0;
  var hard_invalid = false;
  {
    let curr_id = textureLoad(current_identity, pixel, 0).x;
    let center_reproj = temporal_reproject_pixel(global_id.xy, center_depth, curr_id);
    let center_motion = center_reproj.motion;
    let center_motion_valid = center_facts.y > 0.5 && center_reproj.valid;
    let center_has_rev = center_reproj.has_rev;
    let center_curr_rev = center_reproj.curr_rev.xyz;
    var dilated_motion = center_motion;
    var dilated_uv_ref = uv;
    var dilated_id_ref = curr_id;
    var dilated_expected_depth = center_reproj.expected_depth;
    var motion_valid = center_motion_valid;
    let need_dilated_depth = any(nearest_offset != vec2i(0)) &&
      abs(nearest_depth - center_depth) > max(center_depth, 1e-6) * 0.01;
    if (need_dilated_depth) {
      let dilated_pixel = clamp_pixel(pixel + nearest_offset);
      let dilated_id = textureLoad(current_identity, dilated_pixel, 0).x;
      let dilated_uv = (vec2f(dilated_pixel) + vec2f(0.5)) * params.inv_resolution;
      var dilated_static = dilated_id == curr_id && center_has_rev && (center_reproj.curr_rev.w & 6u) == 0u && center_reproj.valid;
      if (!dilated_static && dilated_id >= 1u && dilated_id < ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u) {
        let d_slot = dilated_id - 1u;
        if (d_slot < seed_view.rev_control.z && seed_view.rev_control.x + d_slot < arrayLength(&instance_revs)) {
          let d_flags = instance_revs[seed_view.rev_control.x + d_slot].w;
          dilated_static = (d_flags & 1u) != 0u && (d_flags & 6u) == 0u;
        }
      }
      if (dilated_static) {
        let cand_motion = temporal_reproject_static_motion(vec2u(dilated_pixel), nearest_depth);
        if (inside_unit_uv(dilated_uv - cand_motion)) {
          dilated_motion = cand_motion;
          dilated_uv_ref = dilated_uv;
          dilated_id_ref = dilated_id;
          let dilated_static_reproj = temporal_reproject_pixel(vec2u(dilated_pixel), nearest_depth, dilated_id);
          dilated_expected_depth = select(nearest_depth, dilated_static_reproj.expected_depth, dilated_static_reproj.valid);
          motion_valid = true;
        }
      } else {
        let dilated_reproj = temporal_reproject_pixel(vec2u(dilated_pixel), nearest_depth, dilated_id);
        if (dilated_reproj.valid) {
          dilated_motion = dilated_reproj.motion;
          dilated_uv_ref = dilated_uv;
          dilated_id_ref = dilated_id;
          dilated_expected_depth = dilated_reproj.expected_depth;
          motion_valid = true;
        }
      }
    }

    var reactive = clamp(center_facts.x, 0.0, 1.0);
    hard_invalid = !motion_valid;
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

    let unjittered_motion_geom = select(vec2f(0.0), dilated_motion - params.jitter_delta_uv, motion_valid);
    var unjittered_motion = unjittered_motion_geom;
    let center_unjittered_motion = select(vec2f(0.0), center_motion - params.jitter_delta_uv, center_motion_valid);
    motion_speed_px = length(unjittered_motion * vec2f(params.resolution));
    var id_disocclusion = 0.0;

    if (params.inline_classify != 0u) {
      if ((tile_flags[center_idx] & FLAG_THRESHOLD_MASK) != 0u) {
        let n_mismatch =
          textureLoad(current_identity, clamp_pixel(pixel + vec2i(-1, 0)), 0).x != curr_id ||
          textureLoad(current_identity, clamp_pixel(pixel + vec2i(1, 0)), 0).x != curr_id ||
          textureLoad(current_identity, clamp_pixel(pixel + vec2i(0, -1)), 0).x != curr_id ||
          textureLoad(current_identity, clamp_pixel(pixel + vec2i(0, 1)), 0).x != curr_id;
        if (n_mismatch) {
          reactive = max(reactive, 0.15);
        }
      }
      if (motion_valid && params.history_valid != 0u) {
        // Parity with TSR Pass 1: evaluate disocclusion on the exact surface whose velocity drives history warp
        // (dilated_uv_ref / dilated_motion / dilated_id_ref) and enable check_static_solid_wake on static pixels
        // behind moving silhouettes so slow-moving boxes (2-4 px/frame) do not tear or smear along their top rim.
        let id_prev_uv = dilated_uv_ref - dilated_motion;
        if (!inside_unit_uv(id_prev_uv)) {
          hard_invalid = true;
        } else {
          // Physical depth disocclusion catches same-instance (curr_id == prev_id) & moving-box wakes (R10).
          let depth_disocc = compute_depth_disocclusion(
            dilated_uv_ref,
            dilated_motion,
            dilated_expected_depth,
            !need_dilated_depth && motion_speed_px < 0.25
          );
          id_disocclusion = max(id_disocclusion, depth_disocc);
          let id_coord = id_prev_uv * vec2f(params.resolution) - vec2f(0.5);
          let id_round = vec2i(round(id_coord));
          var any_instance_match = textureLoad(previous_identity, clamp_pixel(id_round), 0).x == dilated_id_ref;
          if (!any_instance_match) {
            let id_base = vec2i(floor(id_coord));
            for (var tap = 0u; tap < 4u; tap++) {
              let tap_coord = clamp_pixel(id_base + vec2i(i32(tap & 1u), i32(tap >> 1u)));
              if (textureLoad(previous_identity, tap_coord, 0).x == dilated_id_ref) {
                any_instance_match = true;
                break;
              }
            }
          }
          if (!any_instance_match) {
            for (var ry = -1; ry <= 1; ry++) {
              for (var rx = -1; rx <= 1; rx++) {
                let tap_coord = clamp_pixel(id_round + vec2i(rx, ry));
                if (textureLoad(previous_identity, tap_coord, 0).x == dilated_id_ref) {
                  any_instance_match = true;
                  break;
                }
              }
              if (any_instance_match) {
                break;
              }
            }
          }
          if (any_instance_match) {
            let curr_full = select(
              temporal_identity_expand(dilated_id_ref, seed_view.rev_control.x, seed_view.rev_control.z),
              vec4u(curr_id, center_curr_rev.x, center_curr_rev.y, center_curr_rev.z),
              center_has_rev && dilated_id_ref == curr_id
            );
            let prev_full = temporal_identity_expand(dilated_id_ref, seed_view.rev_control.y, seed_view.rev_control.z);
            if (prev_full.y != curr_full.y || (prev_full.w == curr_full.w && prev_full.z != curr_full.z)) {
              hard_invalid = true;
            }
          } else if (foliage_bernoulli <= 0.0 && motion_speed_px > 0.25) {
            let same_cross =
              u32(textureLoad(current_identity, clamp_pixel(pixel + vec2i(-1, 0)), 0).x == dilated_id_ref) +
              u32(textureLoad(current_identity, clamp_pixel(pixel + vec2i(1, 0)), 0).x == dilated_id_ref) +
              u32(textureLoad(current_identity, clamp_pixel(pixel + vec2i(0, -1)), 0).x == dilated_id_ref) +
              u32(textureLoad(current_identity, clamp_pixel(pixel + vec2i(0, 1)), 0).x == dilated_id_ref);
            if (same_cross == 4u && motion_speed_px > 4.0) {
              hard_invalid = true;
            } else if (same_cross >= 2u) {
              id_disocclusion = max(id_disocclusion, smoothstep(0.5, 4.0, motion_speed_px) * 0.85);
            } else {
              id_disocclusion = max(id_disocclusion, smoothstep(1.0, 8.0, motion_speed_px) * 0.30);
            }
          }
        }
      }
    } else {
      if (center_facts.z > 0.5) {
        hard_invalid = true;
      } else {
        let mask_bits = u32(round(center_facts.w * 255.0));
        if ((mask_bits & 1u) != 0u && foliage_bernoulli <= 0.0 && motion_speed_px > 0.25) {
          id_disocclusion = smoothstep(0.5, 3.5, motion_speed_px) * 0.85;
        }
      }
    }
    // Card I/TSR-b: Wire HybridReflectionsRuntime R9 curved virtual motion + R4 variance reactivity (0 B when off).
    if (params.has_reflection_vmotion != 0u && center_depth > 1e-6 && !oit_overlay) {
      let vm = textureSampleLevel(reflection_virtual_motion, linear_clamp, uv, 0.0);
      let vm_w_dom = clamp(vm.z, 0.0, 1.0);
      let vm_r4 = clamp(vm.w, 0.0, 1.0);
      reactive = max(reactive, vm_r4 * 0.65);
      if (vm_w_dom > 0.30) {
        let v_virt_unjit = vm.xy - params.jitter_delta_uv;
        let v_diff_px = length((v_virt_unjit - unjittered_motion) * vec2f(params.resolution));
        let virt_blend = smoothstep(0.30, 0.72, vm_w_dom) * smoothstep(0.25, 1.0, v_diff_px);
        let cand_uv = uv - v_virt_unjit;
        if (virt_blend > 0.0 && inside_unit_uv(cand_uv)) {
          unjittered_motion = mix(unjittered_motion, v_virt_unjit, virt_blend);
          motion_speed_px = length(unjittered_motion * vec2f(params.resolution));
        }
      }
    }
    history_uv = uv - unjittered_motion;
    let motion_div_px = length((unjittered_motion_geom - center_unjittered_motion) * vec2f(params.resolution));
    let motion_divergence = smoothstep(0.75, 4.0, motion_div_px) * 0.85;
    raw_react = max(reactive, transparency);
    disocclusion = clamp(max(id_disocclusion, motion_divergence), 0.0, 1.0);
  }

  // Phase B1: 12-tap linear Lanczos2 history resample with center 2x2 deringing.
  let has_history = params.history_valid != 0u && !hard_invalid && inside_unit_uv(history_uv);
  var history_ycocg = vec3f(0.0);
  var prev_samples = 0.0;
  if (has_history) {
    let cur_exp = pre_exposure[0];
    let pri_exp = prior_exposure[0];
    let exp_valid = cur_exp > 0.0 && pri_exp > 0.0 && cur_exp < 1e6 && pri_exp < 1e6;
    let delta_pre_exposure = select(1.0, clamp(cur_exp / pri_exp, 1e-4, 1e4), exp_valid);
    let history_sample = sample_history_lanczos12(history_uv, delta_pre_exposure);
    history_ycocg = rgb_to_ycocg(history_sample.rgb);
    prev_samples = clamp(history_sample.a, 0.0, 1.0) * 64.0;
  }

  // Phase B2: 3x3 linear YCoCg Lanczos2 filter + variance ellipsoid + piecewise-linear knee blend.
  let center_ycocg = tile_ycocg_depth[center_idx].xyz;
  var box9_min = center_ycocg;
  var box9_max = center_ycocg;
  var moment1 = vec3f(0.0);
  var moment2 = vec3f(0.0);
  let wx = vec3f(
    lanczos2_approx(-1.0 - params.jitter_offset.x),
    lanczos2_approx(0.0 - params.jitter_offset.x),
    lanczos2_approx(1.0 - params.jitter_offset.x)
  );
  let wy = vec3f(
    lanczos2_approx(-1.0 - params.jitter_offset.y),
    lanczos2_approx(0.0 - params.jitter_offset.y),
    lanczos2_approx(1.0 - params.jitter_offset.y)
  );
  var filtered_accum = vec3f(0.0);
  var filter_weight_sum = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    let wy_v = wy[dy + 1];
    for (var dx = -1; dx <= 1; dx++) {
      let tile_coord = local_center + vec2i(dx, dy);
      let sample_ycocg = tile_ycocg_depth[u32(tile_coord.y) * TILE_DIM + u32(tile_coord.x)].xyz;
      box9_min = min(box9_min, sample_ycocg);
      box9_max = max(box9_max, sample_ycocg);
      moment1 += sample_ycocg;
      moment2 += sample_ycocg * sample_ycocg;
      let w = wx[dx + 1] * wy_v;
      filtered_accum += sample_ycocg * w;
      filter_weight_sum += w;
    }
  }
  var filtered_ycocg = center_ycocg;
  if (abs(filter_weight_sum) > 1e-5) {
    filtered_ycocg = clamp(filtered_accum / filter_weight_sum, box9_min, box9_max);
  }
  let vel_pan_1x = smoothstep(0.6, 10.0, motion_speed_px);
  // At 1.0x once temporal supersampling converges (Karis SIGGRAPH 2014), accumulate the raw jittered
  // center sample directly instead of double-blurring every frame through the 3x3 spatial Lanczos2 kernel
  // (keep 3x3 Lanczos2 on frame 0 and freshly disoccluded pixels for alias-free reset).
  let converged_1x = select(0.0, smoothstep(2.0, 8.0, prev_samples) * (1.0 - disocclusion), has_history);
  filtered_ycocg = mix(filtered_ycocg, center_ycocg, max(0.65 * vel_pan_1x, converged_1x));
  let mean9 = moment1 * (1.0 / 9.0);
  let sigma9 = sqrt(abs(moment2 * (1.0 / 9.0) - mean9 * mean9));

  if (!has_history) {
    let reset_rgb = eengine_rec2020_project_rec709_gamut(sanitize_hdr(ycocg_to_rgb(filtered_ycocg)));
    textureStore(output_history, pixel, vec4f(reset_rgb, 1.0 / 64.0));
    return;
  }

  let luma_curr = max(filtered_ycocg.x, 0.0);
  let luma_hist_raw = max(history_ycocg.x, 0.0);
  let span_x = max(box9_max.x - box9_min.x, 0.0);
  let hull_outside = max(max(box9_min.x - luma_hist_raw, luma_hist_raw - box9_max.x), 0.0);
  let lighting_shift = smoothstep(
    0.35,
    0.95,
    hull_outside / max(span_x * 1.4 + 0.012, max(luma_curr, luma_hist_raw) * 0.20 + 0.004)
  ) * (1.0 - smoothstep(0.08, 0.25, raw_react));
  let activity = max(raw_react, max(disocclusion, lighting_shift));

  let box_scale_t = max(
    clamp(motion_speed_px / 20.0, 0.0, 1.0),
    max(disocclusion, max(sqrt(raw_react), lighting_shift))
  );
  let base_gamma = mix(3.0, 1.0, box_scale_t);
  let gamma = mix(base_gamma, params.foliage_gamma_max, foliage_bernoulli);
  let scaled_box = max(sigma9 * vec3f(1.7, 1.0, 1.0) * gamma, vec3f(1e-4));
  let ellip = (history_ycocg - mean9) / scaled_box;
  let ellip_len = length(ellip);
  var clipped_history = select(history_ycocg, (ellip / ellip_len) * scaled_box + mean9, ellip_len > 1.0);
  // Under disocclusion or strong lighting shift, tighten onto the 3x3 convex hull.
  let hull_clipped = clip_ycocg_to_box(box9_min, box9_max, filtered_ycocg, clipped_history);
  clipped_history = mix(clipped_history, hull_clipped, max(disocclusion, lighting_shift) * (1.0 - foliage_bernoulli));

  let vel_decay_1x = smoothstep(14.0, 56.0, motion_speed_px);
  let moving_cap_1x = mix(mix(20.0, 8.0, vel_pan_1x), 4.0, vel_decay_1x);
  let max_accum_1x = mix(moving_cap_1x, 64.0, (1.0 - smoothstep(0.5, 4.0, motion_speed_px)) * (1.0 - activity));
  let effective_prev = min(prev_samples * (1.0 - 0.85 * max(disocclusion, lighting_shift)), max_accum_1x);
  let curr_samples = clamp(effective_prev + 1.0, 1.0, 64.0);
  let bh_w = (taa_bh15(params.jitter_offset.x) * taa_bh15(params.jitter_offset.y)) * (1.0 / 0.2824);
  let static_bh = converged_1x * (1.0 - smoothstep(0.5, 4.0, motion_speed_px)) * (1.0 - activity);
  let sample_w = mix(1.0, bh_w, static_bh);
  var alpha = clamp(sample_w / curr_samples, 0.0, 1.0);
  alpha = max(alpha, max(raw_react * 0.45, max(disocclusion * 0.85, lighting_shift * 0.45)));

  let k = params.knee_k;
  let hist_k = rgb_to_ycocg(knee_tonemap(ycocg_to_rgb(clipped_history), k));
  let curr_k = rgb_to_ycocg(knee_tonemap(ycocg_to_rgb(filtered_ycocg), k));
  let resolved_k = mix(hist_k, curr_k, alpha);
  let resolved_rgb = eengine_rec2020_project_rec709_gamut(knee_untonemap(ycocg_to_rgb(resolved_k), k));
  textureStore(output_history, pixel, vec4f(resolved_rgb, curr_samples / 64.0));
}
`;

// Native TSR v2 Pass 1 (Internal Resolution, Scope 360):
// 3x3 closest-depth velocity dilation + farthest-depth tracking, 128-bit identity + perspective-adaptive
// depthPrevious disocclusion (R10), 4-frame de-exposed physical luma instability history (Fsr3LumaInstabilityPass, MIT),
// raw physical luma output for Pass 2 exact 5-tap sorted-set shading change, and 9-tap 4-quadrant blob-excluding
// thin_feature_confidence (Fsr3PrepareReactivityPass, MIT).
// Bindings: 10 read textures <= 16, 2 uniforms <= 12, 3 storage buffers <= 8, 4 write-only storage textures <= 4.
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
@group(0) @binding(9) var prev_luma_history: texture_2d<f32>;
@group(0) @binding(10) var linear_clamp: sampler;
@group(0) @binding(11) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(12) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(13) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(14) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(15) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(16) var dilated_velocity_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(17) var tsr_meta_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(18) var next_luma_history_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(19) var curr_raw_luma_out: texture_storage_2d<r16float, write>;
@group(0) @binding(20) var prev_convergence: texture_2d<f32>;
@group(0) @binding(21) var reflection_virtual_motion: texture_2d<f32>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}
${DEPTH_DISOCCLUSION_HELPER_WGSL}

const TILE_BORDER: i32 = 1;
const TILE_DIM: u32 = 10u;
const FLAG_HASHED_ALPHA: u32 = 1u;
const FLAG_THRESHOLD_MASK: u32 = 2u;

var<workgroup> tile_depth: array<f32, 100>;
var<workgroup> tile_luma: array<f32, 100>;
var<workgroup> tile_flags: array<u32, 100>;

fn clamp_render_pixel(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(params.resolution) - vec2i(1));
}

fn decode_prep_flags(facts: vec4f) -> u32 {
  var flags = 0u;
  if (params.inline_classify != 0u) {
    if (facts.z > 0.25 && facts.z < 0.75) {
      flags |= FLAG_HASHED_ALPHA;
    }
    if (facts.z > 0.75) {
      flags |= FLAG_THRESHOLD_MASK;
    }
  } else {
    let mask_bits = u32(round(facts.w * 255.0));
    if ((mask_bits & ${NATIVE_TEMPORAL_HASHED_COVERAGE_BIT}u) != 0u) {
      flags |= FLAG_HASHED_ALPHA;
    }
  }
  return flags;
}

fn physical_luma(coord: vec2i, inv_exp: f32) -> f32 {
  let rgb = sanitize_hdr(textureLoad(input_color, coord, 0).rgb);
  // True ITU-R BT.2020 physical luminance (matches Rec.709 Y exactly across Rec.709<->Rec.2020 gamut).
  let y = dot(rgb, vec3f(0.2627, 0.6780, 0.0593)) * inv_exp;
  return clamp(y, 0.0, FP16_MAX_SAFE);
}

// FidelityFX SDK 1.1.4 (Fsr3PrepareReactivityPass.ts:127-163, MIT) 9-tap 4-quadrant blob-excluding thin ridge detector.
fn compute_thin_feature_confidence(local_center: vec2i) -> f32 {
  let offsets = array<vec2i, 9>(
    vec2i(0, 0),
    vec2i(-1, -1), vec2i(0, -1), vec2i(1, -1),
    vec2i(-1, 0),                 vec2i(1, 0),
    vec2i(-1, 1),  vec2i(0, 1),  vec2i(1, 1)
  );
  var samples: array<f32, 9>;
  var luma_min = 3.402823466e38;
  var luma_max = 1.175494351e-38;
  for (var i = 0; i < 9; i++) {
    let c = local_center + offsets[i];
    let v = tile_luma[u32(c.y) * TILE_DIM + u32(c.x)];
    samples[i] = v;
    luma_min = min(luma_min, v);
    luma_max = max(luma_max, v);
  }
  let span = luma_max - luma_min;
  if (!(span > 1e-4)) {
    return 0.0;
  }
  var dissimilar_min = 3.402823466e38;
  var dissimilar_max = 0.0;
  var pattern = 1u;
  for (var i = 1; i < 9; i++) {
    let diff = abs(samples[i] - samples[0]) / span;
    if (diff < 0.9) {
      pattern |= 1u << u32(i);
    } else {
      dissimilar_min = min(dissimilar_min, samples[i]);
      dissimilar_max = max(dissimilar_max, samples[i]);
    }
  }
  if (!(samples[0] > dissimilar_max || samples[0] < dissimilar_min)) {
    return 0.0;
  }
  let masks = array<u32, 4>(
    (1u << 1u) | (1u << 2u) | (1u << 4u) | 1u,
    (1u << 2u) | (1u << 3u) | (1u << 5u) | 1u,
    (1u << 4u) | (1u << 6u) | (1u << 7u) | 1u,
    (1u << 5u) | (1u << 7u) | (1u << 8u) | 1u
  );
  for (var i = 0; i < 4; i++) {
    if ((pattern & masks[i]) == masks[i]) {
      return 0.0;
    }
  }
  return clamp(1.0 - luma_min / max(luma_max, 1e-6), 0.0, 1.0);
}

struct InstabilityResult {
  history: vec4f,
  raw_flag: f32,
}

// FidelityFX SDK 1.1.4 (Fsr3LumaInstabilityPass.ts:48-72, MIT) 4-frame same-sign oscillation detector.
// Operates on de-exposed physical luma so exposure changes never trigger false instability.
fn compute_luma_instability(prev_hist: vec4f, current: f32) -> InstabilityResult {
  let diff0 = current - prev_hist.x;
  let sim0 = min_divided_by_max(current, prev_hist.x, 1.0);
  var max_sim = sim0;
  var instab = 0.0;
  if (sim0 < 1.0) {
    let h1 = prev_hist.y;
    let h2 = prev_hist.z;
    let h3 = prev_hist.w;
    let diffs = array<f32, 3>(current - h1, current - h2, current - h3);
    let sims = array<f32, 3>(
      min_divided_by_max(current, h1, 0.0),
      min_divided_by_max(current, h2, 0.0),
      min_divided_by_max(current, h3, 0.0)
    );
    for (var i = 0; i < 3; i++) {
      if (sign(diff0) == sign(diffs[i])) {
        max_sim = max(max_sim, sims[i]);
      }
    }
    if (max_sim > sim0) {
      instab = 1.0;
    }
  }
  let next_hist = vec4f(current, prev_hist.x, prev_hist.y, prev_hist.z);
  let flag = select(0.0, instab, next_hist.w > 0.0);
  return InstabilityResult(next_hist, flag);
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
  let center_idx = u32(local_center.y) * TILE_DIM + u32(local_center.x);
  let own_coord = clamp_render_pixel(pixel);
  let center_depth = textureLoad(input_depth, own_coord, 0);
  let center_facts = textureLoad(response_or_mask, own_coord, 0);
  let center_luma = physical_luma(own_coord, inv_exp);
  tile_depth[center_idx] = center_depth;
  tile_luma[center_idx] = center_luma;
  tile_flags[center_idx] = decode_prep_flags(center_facts);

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
    let b_idx = by * TILE_DIM + bx;
    let b_coord = clamp_render_pixel(tile_origin + vec2i(i32(bx), i32(by)));
    tile_depth[b_idx] = textureLoad(input_depth, b_coord, 0);
    tile_luma[b_idx] = physical_luma(b_coord, inv_exp);
    tile_flags[b_idx] = decode_prep_flags(textureLoad(response_or_mask, b_coord, 0));
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.resolution)) {
    return;
  }

  let uv = (vec2f(global_id.xy) + vec2f(0.5)) * params.inv_resolution;

  var nearest_depth = center_depth;
  var farthest_depth = center_depth;
  var nearest_offset = vec2i(0);
  var hashed_count = 0u;
  var nearest_leaf_depth = 0.0;

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let tile_coord = local_center + vec2i(dx, dy);
      let tile_slot = u32(tile_coord.y) * TILE_DIM + u32(tile_coord.x);
      let sample_depth = tile_depth[tile_slot];
      let sample_flags = tile_flags[tile_slot];
      if (sample_depth > nearest_depth) {
        nearest_depth = sample_depth;
        nearest_offset = vec2i(dx, dy);
      }
      if (sample_depth > 0.0 && (farthest_depth <= 0.0 || sample_depth < farthest_depth)) {
        farthest_depth = sample_depth;
      }
      if ((sample_flags & FLAG_HASHED_ALPHA) != 0u) {
        hashed_count += 1u;
        nearest_leaf_depth = max(nearest_leaf_depth, sample_depth);
      }
    }
  }

  let thin_conf = select(0.0, compute_thin_feature_confidence(local_center), center_depth > 1e-6);

  let curr_id = textureLoad(current_identity, pixel, 0).x;
  let center_reproj = temporal_reproject_pixel(global_id.xy, center_depth, curr_id);
  let center_motion = center_reproj.motion;
  let center_motion_valid = center_facts.y > 0.5 && center_reproj.valid;
  let center_has_rev = center_reproj.has_rev;
  let center_curr_rev = center_reproj.curr_rev.xyz;
  let center_unjittered_motion = select(vec2f(0.0), center_motion - params.jitter_delta_uv, center_motion_valid);
  var dilated_motion = center_motion;
  var dilated_expected_depth = center_reproj.expected_depth;
  var dilated_uv_ref = uv;
  var dilated_id_ref = curr_id;
  var dilated_has_rev = center_has_rev;
  var dilated_curr_rev = center_curr_rev;
  var motion_valid = center_motion_valid;
  let need_dilated_depth = any(nearest_offset != vec2i(0)) &&
    abs(nearest_depth - center_depth) > max(center_depth, 1e-6) * 0.01;
  if (need_dilated_depth) {
    let dilated_pixel = clamp_render_pixel(pixel + nearest_offset);
    let dilated_id = textureLoad(current_identity, dilated_pixel, 0).x;
    let dilated_uv = (vec2f(dilated_pixel) + vec2f(0.5)) * params.inv_resolution;
    let dilated_reproj = temporal_reproject_pixel(vec2u(dilated_pixel), nearest_depth, dilated_id);
    if (dilated_reproj.valid) {
      dilated_motion = dilated_reproj.motion;
      dilated_expected_depth = dilated_reproj.expected_depth;
      dilated_uv_ref = dilated_uv;
      dilated_id_ref = dilated_id;
      dilated_has_rev = dilated_reproj.has_rev;
      dilated_curr_rev = dilated_reproj.curr_rev.xyz;
      motion_valid = true;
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
    if ((tile_flags[center_idx] & FLAG_THRESHOLD_MASK) != 0u) {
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
      // Evaluate disocclusion on the exact surface whose velocity drives Pass 3 reprojection:
      // when depth-dilated onto a moving foreground edge, check the foreground surface's reprojection
      // (matching FSR3 compute_disocclusion(uv, dilated_motion, dilated_depth)), so 1-px moving silhouettes
      // keep smooth temporal edge convergence while 2+ px background wakes behind moving occluders still reset cleanly.
      let id_prev_uv = dilated_uv_ref - dilated_motion;
      if (!inside_unit_uv(id_prev_uv)) {
        hard_invalid = true;
      } else {
        // R10: Perspective-adaptive depth disocclusion detects same-owner (curr_id == prev_id) wakes.
        let depth_disocc = compute_depth_disocclusion(
          dilated_uv_ref,
          dilated_motion,
          dilated_expected_depth,
          !need_dilated_depth && motion_speed_px < 0.25
        );
        disocclusion = max(disocclusion, depth_disocc);

        let id_coord = id_prev_uv * vec2f(params.resolution) - vec2f(0.5);
        let id_round = vec2i(round(id_coord));
        var any_instance_match = textureLoad(previous_identity, clamp_render_pixel(id_round), 0).x == dilated_id_ref;
        if (!any_instance_match) {
          let id_base = vec2i(floor(id_coord));
          for (var tap = 0u; tap < 4u; tap++) {
            let tap_coord = clamp_render_pixel(id_base + vec2i(i32(tap & 1u), i32(tap >> 1u)));
            if (textureLoad(previous_identity, tap_coord, 0).x == dilated_id_ref) {
              any_instance_match = true;
              break;
            }
          }
        }
        if (!any_instance_match) {
          for (var ry = -1; ry <= 1; ry++) {
            for (var rx = -1; rx <= 1; rx++) {
              let tap_coord = clamp_render_pixel(id_round + vec2i(rx, ry));
              if (textureLoad(previous_identity, tap_coord, 0).x == dilated_id_ref) {
                any_instance_match = true;
                break;
              }
            }
            if (any_instance_match) {
              break;
            }
          }
        }
        if (any_instance_match) {
          let curr_full = select(
            temporal_identity_expand(dilated_id_ref, seed_view.rev_control.x, seed_view.rev_control.z),
            vec4u(dilated_id_ref, dilated_curr_rev.x, dilated_curr_rev.y, dilated_curr_rev.z),
            dilated_has_rev
          );
          let prev_full = temporal_identity_expand(dilated_id_ref, seed_view.rev_control.y, seed_view.rev_control.z);
          if (prev_full.y != curr_full.y || (prev_full.w == curr_full.w && prev_full.z != curr_full.z)) {
            hard_invalid = true;
          }
        } else if (foliage_bernoulli <= 0.0 && motion_speed_px > 0.25) {
          let same_cross =
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(-1, 0)), 0).x == dilated_id_ref) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(1, 0)), 0).x == dilated_id_ref) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(0, -1)), 0).x == dilated_id_ref) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(0, 1)), 0).x == dilated_id_ref);
          if (same_cross == 4u && motion_speed_px > 4.0) {
            hard_invalid = true;
          } else if (same_cross >= 2u) {
            disocclusion = max(disocclusion, smoothstep(0.5, 4.0, motion_speed_px) * 0.85);
          } else {
            disocclusion = max(disocclusion, smoothstep(1.0, 8.0, motion_speed_px) * 0.30);
          }
        }
      }
    }
  } else {
    if (center_facts.z > 0.5) {
      hard_invalid = true;
    } else {
      let mask_bits = u32(round(center_facts.w * 255.0));
      if ((mask_bits & 1u) != 0u && foliage_bernoulli <= 0.0 && motion_speed_px > 0.25) {
        disocclusion = smoothstep(0.5, 3.5, motion_speed_px) * 0.85;
      }
    }
  }

  // Card I/TSR-b: Wire HybridReflectionsRuntime R9 curved virtual motion + R4 variance reactivity (0 B when off).
  if (params.has_reflection_vmotion != 0u && center_depth > 1e-6 && !oit_overlay) {
    let vm = textureSampleLevel(reflection_virtual_motion, linear_clamp, uv, 0.0);
    let vm_w_dom = clamp(vm.z, 0.0, 1.0);
    let vm_r4 = clamp(vm.w, 0.0, 1.0);
    reactive = max(reactive, vm_r4 * 0.65);
    if (vm_w_dom > 0.30) {
      let v_virt_unjit = vm.xy - params.jitter_delta_uv;
      let v_diff_px = length((v_virt_unjit - unjittered_motion) * vec2f(params.output_resolution));
      let virt_blend = smoothstep(0.30, 0.72, vm_w_dom) * smoothstep(0.25, 1.0, v_diff_px);
      let cand_uv = uv - v_virt_unjit;
      if (virt_blend > 0.0 && inside_unit_uv(cand_uv)) {
        unjittered_motion = mix(unjittered_motion, v_virt_unjit, virt_blend);
        motion_speed_px = length(unjittered_motion * vec2f(params.output_resolution));
      }
    }
  }

  // Keep disocclusion strictly geometric; fold hard_invalid (slot reuse / invalid motion) into
  // total_disocc in jittered mask space (exact Fsr3PrepareReactivityPass.ts:196 contract) instead of
  // sentinel velocity in unjittered dilated_velocity (which caused border bleed on static replacement edges).
  let motion_div_px = length((geom_unjittered_motion - center_unjittered_motion) * vec2f(params.output_resolution));
  let motion_divergence = smoothstep(4.0, 16.0, motion_div_px);
  let total_disocc = select(clamp(disocclusion, 0.0, 1.0), 1.0, hard_invalid);
  let sky_sun_reactive = select(0.0, smoothstep(8.0, 40.0, center_luma) * 0.85, center_depth <= 1e-6);
  let react_or_trans = clamp(max(max(max(reactive, transparency), motion_divergence * 0.25), sky_sun_reactive), 0.0, 1.0);

  // Update 4-frame de-exposed physical luma ring in UNJITTERED render coordinates (FidelityFX FSR3, MIT).
  // Reset history ring on hard_invalid / strong disocclusion so newly revealed surfaces never inherit stale oscillation.
  let luma_pos = vec2f(local_center) + params.jitter_offset;
  let luma_base = clamp(vec2i(floor(luma_pos)), vec2i(0), vec2i(i32(TILE_DIM) - 2));
  let luma_frac = clamp(luma_pos - vec2f(luma_base), vec2f(0.0), vec2f(1.0));
  let l00 = tile_luma[u32(luma_base.y) * TILE_DIM + u32(luma_base.x)];
  let l10 = tile_luma[u32(luma_base.y) * TILE_DIM + u32(luma_base.x + 1)];
  let l01 = tile_luma[u32(luma_base.y + 1) * TILE_DIM + u32(luma_base.x)];
  let l11 = tile_luma[u32(luma_base.y + 1) * TILE_DIM + u32(luma_base.x + 1)];
  let unjittered_luma = mix(mix(l00, l10, luma_frac.x), mix(l01, l11, luma_frac.x), luma_frac.y);

  var luma_res = InstabilityResult(vec4f(0.0), 0.0);
  // Exact Fsr3LumaInstabilityPass.ts:81-99 contract: reproject using previous_jitter_offset and
  // clear luma history whenever previous convergence <= 0.9 (e.g. after shading_change or slot reuse).
  let prev_luma_uv = uv + params.previous_jitter_offset * params.inv_resolution - unjittered_motion;
  let prev_conv_uv = clamp(uv - unjittered_motion, params.inv_output_resolution * 0.5, vec2f(1.0) - params.inv_output_resolution * 0.5);
  let prev_conv_val = select(0.0, textureSampleLevel(prev_convergence, linear_clamp, prev_conv_uv, 0.0).x, params.history_valid != 0u);
  if (
    params.history_valid != 0u &&
    !hard_invalid &&
    total_disocc < 0.5 &&
    prev_conv_val > 0.9 &&
    inside_unit_uv(prev_luma_uv)
  ) {
    let clamped_uv = clamp(prev_luma_uv, params.inv_resolution * 0.5, vec2f(1.0) - params.inv_resolution * 0.5);
    let prev_hist = max(textureSampleLevel(prev_luma_history, linear_clamp, clamped_uv, 0.0), vec4f(0.0));
    luma_res = compute_luma_instability(prev_hist, unjittered_luma);
  }

  // Pre-attenuate instability by motion, disocclusion, and reactivity BEFORE bilinear filtering in Pass 3
  // (exact Fsr3LumaInstabilityPass.ts:107 contract): full 1.0 escape on static pixels (speed == 0.0)
  // while rolling off smoothly to 0.0 by 0.20 px/frame so slow boxes (0.25 px/f) and creep cards stay ghost-free.
  let instab_static_w = 1.0 - smoothstep(0.02, 0.20, motion_speed_px);
  let filtered_instab = clamp(
    luma_res.raw_flag * instab_static_w * (1.0 - total_disocc) * (1.0 - react_or_trans),
    0.0,
    1.0
  );

  // Pack full-precision (out_velocity.xy, thin_conf, farthest_view_z_m) into rgba16float dilated_velocity_out
  // so all 4 channels of rgba8unorm tsr_meta_out (disocc, foliage, reactive, instability) remain continuous
  // and bilinearly filterable in Pass 3 (exact FSR3 match; zero bit-packing quantization or jitter-coord drift).
  let out_velocity = select(unjittered_motion, vec2f(0.0), hard_invalid);
  let farthest_view_z_m = min(previous_view_depth_from_ndc(farthest_depth), FP16_MAX_SAFE);

  textureStore(
    dilated_velocity_out,
    pixel,
    vec4f(out_velocity, clamp(thin_conf, 0.0, 1.0), farthest_view_z_m)
  );
  textureStore(
    tsr_meta_out,
    pixel,
    vec4f(
      total_disocc,
      clamp(foliage_bernoulli, 0.0, 1.0),
      react_or_trans,
      filtered_instab
    )
  );
  textureStore(next_luma_history_out, pixel, luma_res.history);
  textureStore(curr_raw_luma_out, pixel, vec4f(center_luma, 0.0, 0.0, 0.0));
}
`;

// Native TSR v2 Pass 2 (Block Resolution ceil(W_in/4) x ceil(H_in/4), Scope 375):
// Exact FSR3 5-tap sorted-set raw-luma matcher across all 16 pixels of each 4x4 block (zero bilinear blur
// leakage on static Siemens stars / MASK edges / moving silhouettes) + 8-frame f16 log-luma ring gated by
// a Total-Variation Straightness Invariant (0% false Halton triggers on static thin features while tracking
// slow multi-frame light ramps).
// Bindings: 4 read textures <= 16, 1 uniform <= 12, 1 read-write storage buffer <= 8, 2 write-only storage textures <= 4.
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

var<workgroup> wg_log_sum: array<f32, 64>;
var<workgroup> wg_log_cnt: array<u32, 64>;

// FidelityFX SDK 1.1.4 (c6efa6bf, MIT) 5-tap sorted-set luma matcher:
// Returns 0.0 whenever any pixel in the 5-tap cross matches between frame t and frame t-1
// (completely immune to subpixel Halton jitter on thin wires, Siemens stars, and slanted edges),
// while returning the exact signed fractional illumination shift on real light jumps / moving shadows.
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

fn clamp_render_pixel(p: vec2i, res_i: vec2i) -> vec2i {
  return clamp(p, vec2i(0), res_i - vec2i(1));
}

fn load_curr_luma(p: vec2i, res_i: vec2i) -> f32 {
  return max(textureLoad(curr_raw_luma, clamp_render_pixel(p, res_i), 0).x, 0.000061);
}

fn load_prev_luma(p: vec2i, res_i: vec2i) -> f32 {
  return max(textureLoad(prev_raw_luma, clamp_render_pixel(p, res_i), 0).x, 0.000061);
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let block_dims = (params.resolution + vec2u(3u)) / vec2u(4u);
  let in_bounds = all(global_id.xy < block_dims);
  var thread_log_shifted = 0.0;
  var thread_cnt = 0u;

  if (in_bounds) {
  let res_i = vec2i(params.resolution);
  let res_f = vec2f(params.resolution);
  let base_px = vec2i(i32(global_id.x) * 4, i32(global_id.y) * 4);

  // Full 4x4 raw-luma reduction + exact FSR3 5-tap sorted-set difference across all 16 pixels,
  // packed into 4 half-res (2x2) quadrants in rgba8unorm so Pass 3 gets render_size/2 spatial localization
  // (exact FSR3 shading_change resolution) with 0 extra threads.
  var linear_sum = 0.0;
  var diff_sum = 0.0;
  var sign_sum = 0.0;
  var q_diff = vec4f(0.0);
  var q_sign = vec4f(0.0);
  var q_curr_sum = vec4f(0.0);
  var q_prev_sum = vec4f(0.0);
  var q_cnt = vec4f(0.0);
  for (var dy = 0; dy < 4; dy++) {
    for (var dx = 0; dx < 4; dx++) {
      let p = clamp_render_pixel(base_px + vec2i(dx, dy), res_i);
      linear_sum += textureLoad(curr_raw_luma, p, 0).x;
      if (params.history_valid != 0u) {
        let raw_m = textureLoad(dilated_velocity, p, 0).xy;
        let m_invalid = any(abs(raw_m) > vec2f(4.0));
        // On static same-slot owner replacements (m_invalid), match at zero velocity just like FSR3
        // PrepareInputs so border quadrants cleanly catch illumination jumps across replacement edges.
        let m = select(raw_m, vec2f(0.0), m_invalid);
        let p_uv = (vec2f(p) + vec2f(0.5)) * params.inv_resolution;
        let prev_uv = p_uv - m + params.previous_jitter_offset * params.inv_resolution;
        if (all(prev_uv >= vec2f(0.0)) && all(prev_uv <= vec2f(1.0))) {
          let cb = vec2i(floor(vec2f(p) + vec2f(0.5) + params.jitter_offset));
          let pb = vec2i(floor(prev_uv * res_f));
          let c5 = array<f32, 5>(
            load_curr_luma(cb, res_i),
            load_curr_luma(cb + vec2i(-1, 0), res_i),
            load_curr_luma(cb + vec2i(1, 0), res_i),
            load_curr_luma(cb + vec2i(0, -1), res_i),
            load_curr_luma(cb + vec2i(0, 1), res_i)
          );
          let p5 = array<f32, 5>(
            load_prev_luma(pb, res_i),
            load_prev_luma(pb + vec2i(-1, 0), res_i),
            load_prev_luma(pb + vec2i(1, 0), res_i),
            load_prev_luma(pb + vec2i(0, -1), res_i),
            load_prev_luma(pb + vec2i(0, 1), res_i)
          );
          let d = tsr_sorted5_diff(c5, p5);
          let sd = select(0.0, sign(d), d != 0.0);
          diff_sum += d;
          sign_sum += sd;
          let qx = dx >> 1;
          let qy = dy >> 1;
          let q_mask = vec4f(
            f32(qx == 0 && qy == 0),
            f32(qx == 1 && qy == 0),
            f32(qx == 0 && qy == 1),
            f32(qx == 1 && qy == 1)
          );
          q_diff += q_mask * d;
          q_sign += q_mask * sd;
          q_curr_sum += q_mask * c5[0];
          q_prev_sum += q_mask * p5[0];
          q_cnt += q_mask;
        }
      }
    }
  }
  let curr_log = clamp(log2(max(linear_sum * (1.0 / 16.0), 1e-4)), -14.0, 16.0);
  let block_raw = clamp(abs((diff_sum * (1.0 / 16.0)) * (sign_sum * (1.0 / 16.0))), 0.0, 1.0);
  let q_diff_avg = clamp(q_diff * 0.25, vec4f(-1.0), vec4f(1.0));
  let q_sign_avg = clamp(q_sign * 0.25, vec4f(-1.0), vec4f(1.0));

  let center_px = min(base_px + vec2i(2, 2), res_i - vec2i(1));
  let motion = textureLoad(dilated_velocity, center_px, 0).xy;
  let hard_invalid = any(abs(motion) > vec2f(4.0));
  let block_uv = (vec2f(global_id.xy) + vec2f(0.5)) / vec2f(block_dims);
  let prev_uv_blk = block_uv - motion;
  let motion_px = length(motion * vec2f(params.output_resolution));

  var ring: array<f32, 8>;
  var block_shading = 0.0;
  var emit_diff = vec4f(0.0);
  var emit_sign = vec4f(0.0);

  if (params.history_valid == 0u || hard_invalid || !inside_unit_uv(prev_uv_blk)) {
    for (var i = 0; i < 8; i++) {
      ring[i] = curr_log;
    }
  } else {
    let prev_coord = clamp(
      vec2i(floor(prev_uv_blk * vec2f(block_dims))),
      vec2i(0),
      vec2i(block_dims) - vec2i(1)
    );
    let packed = textureLoad(prev_block_memory, prev_coord, 0);
    let p0 = unpack2x16float(packed.x);
    let p1 = unpack2x16float(packed.y);
    let p2 = unpack2x16float(packed.z);
    let p3 = unpack2x16float(packed.w);
    ring[0] = p0.x;
    ring[1] = p0.y;
    ring[2] = p1.x;
    ring[3] = p1.y;
    ring[4] = p2.x;
    ring[5] = p2.y;
    ring[6] = p3.x;
    ring[7] = p3.y;

    let slot = params.frame_ring_slot & 7u;
    ring[slot] = curr_log;

    // Total-Variation Straightness Invariant over chronological 8-frame ring:
    // True monotonic illumination ramps have |net| / sum(|step_k|) -> 1.0 with consistent step signs,
    // whereas Halton(2,3) jitter aliasing on static Siemens stars / thin wires oscillates frame-to-frame
    // (|net| / TV << 0.5), giving 0% false static triggers while cleanly unlocking slow light ramps.
    let oldest = ring[(slot + 1u) & 7u];
    let newest = ring[slot];
    let net_ev = newest - oldest;
    let abs_net_ev = abs(net_ev);
    let net_sign = sign(net_ev);
    let min_real_step = max(0.008, abs_net_ev * 0.04);
    var total_var = 0.0;
    var max_step = 0.0;
    var step_same = 0u;
    var prev_v = oldest;
    for (var k = 1u; k < 8u; k++) {
      let cur_v = ring[(slot + 1u + k) & 7u];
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
    let static_block = 1.0 - smoothstep(0.25, 2.0, motion_px);
    // Reject single-frame Halton wire/edge spikes (max_step > 0.38 * |net_ev|) while keeping smooth multi-frame ramps.
    let ramp_shading = select(
      0.0,
      smoothstep(0.14, 0.55, abs_net_ev) * static_block,
      straightness > 0.78 && step_same >= 5u && abs_net_ev > 0.14 && max_step <= abs_net_ev * 0.38
    );
    // Unanimous 4-quadrant illumination step (>1.1 EV in same direction across all four 2x2 quadrants):
    // catches instant global light steps on high-contrast textures where 5-tap sorted-set overlaps,
    // while staying 0.0 on static thin wires/Siemens stars (quadrants oscillate with opposite signs).
    let q_valid = all(q_cnt > vec4f(3.5));
    let q_ev = log2(max(q_curr_sum, vec4f(1e-4)) / max(q_prev_sum, vec4f(1e-4)));
    let all_pos = all(q_ev > vec4f(1.0));
    let all_neg = all(q_ev < vec4f(-1.0));
    let min_abs_ev = min(min(abs(q_ev.x), abs(q_ev.y)), min(abs(q_ev.z), abs(q_ev.w)));
    let unan_ev = select(0.0, min_abs_ev, q_valid && (all_pos || all_neg));
    let step_shading = smoothstep(1.10, 1.60, unan_ev) * static_block;

    let revert_unlock = params.reserved0 > 0.5;
    if (!revert_unlock) {
      emit_diff = q_diff_avg;
      emit_sign = q_sign_avg;
      block_shading = clamp(max(block_raw, max(ramp_shading, step_shading)), 0.0, 1.0);
    }
  }

  let out_packed = vec4u(
    pack2x16float(vec2f(ring[0], ring[1])),
    pack2x16float(vec2f(ring[2], ring[3])),
    pack2x16float(vec2f(ring[4], ring[5])),
    pack2x16float(vec2f(ring[6], ring[7]))
  );
  textureStore(next_block_memory_out, vec2i(global_id.xy), out_packed);

  // Store signed (q_diff_avg, q_sign_avg) at half-resolution (render_size/2) so Pass 3 bilinearly
  // filters (diff, sign) BEFORE multiplying abs(diff * sign) (exact Fsr3ShadingChangePass.ts:31-38).
  let half_dims = (params.resolution + vec2u(1u)) / vec2u(2u);
  let q_base = vec2i(global_id.xy * 2u);
  let q_diffs = array<f32, 4>(emit_diff.x, emit_diff.y, emit_diff.z, emit_diff.w);
  let q_signs = array<f32, 4>(emit_sign.x, emit_sign.y, emit_sign.z, emit_sign.w);
  for (var qi = 0u; qi < 4u; qi++) {
    let qp = q_base + vec2i(i32(qi & 1u), i32(qi >> 1u));
    if (all(vec2u(qp) < half_dims)) {
      textureStore(
        shading_change_out,
        qp,
        vec4f(q_diffs[qi] * 0.5 + 0.5, q_signs[qi] * 0.5 + 0.5, block_shading, 0.0)
      );
    }
  }
  thread_log_shifted = clamp(curr_log, -6.0, 16.0) + 6.0;
  thread_cnt = 1u;
  }

  // Uniform workgroup reduction of geometric-mean physical log-luma into 16 B scene_luma_stats
  // (1 atomicAdd per 8x8 block workgroup = ~600 atomics @ 1080p, 0 extra passes, < 0.002 ms).
  wg_log_sum[local_index] = thread_log_shifted;
  wg_log_cnt[local_index] = thread_cnt;
  workgroupBarrier();
  if (local_index < 32u) {
    wg_log_sum[local_index] += wg_log_sum[local_index + 32u];
    wg_log_cnt[local_index] += wg_log_cnt[local_index + 32u];
  }
  workgroupBarrier();
  if (local_index < 16u) {
    wg_log_sum[local_index] += wg_log_sum[local_index + 16u];
    wg_log_cnt[local_index] += wg_log_cnt[local_index + 16u];
  }
  workgroupBarrier();
  if (local_index < 8u) {
    wg_log_sum[local_index] += wg_log_sum[local_index + 8u];
    wg_log_cnt[local_index] += wg_log_cnt[local_index + 8u];
  }
  workgroupBarrier();
  if (local_index < 4u) {
    wg_log_sum[local_index] += wg_log_sum[local_index + 4u];
    wg_log_cnt[local_index] += wg_log_cnt[local_index + 4u];
  }
  workgroupBarrier();
  if (local_index < 2u) {
    wg_log_sum[local_index] += wg_log_sum[local_index + 2u];
    wg_log_cnt[local_index] += wg_log_cnt[local_index + 2u];
  }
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

// Native TSR v2 Pass 3 (Output Resolution, Scope 361):
// FidelityFX FSR3 (c6efa6bf, MIT) linear YCoCg 3x3 Lanczos2 upsample (kernel_max <= 1.99, zero R11 floor),
// 12-tap linear Lanczos2 cross history with center 2x2 deringing clamp, independent r8unorm convergenceHistory
// (isolated from f16 color.a geometric lock), YCoCg variance ellipsoid with continuous escape
// max(instability, lock_contribution, foliage), decoupled shading_change relaxation, and
// piecewise-linear knee blend (Q12 zero midtone darkening + R12 full 65504 HDR preservation).
// Bindings: 6 read textures <= 16, 1 uniform <= 12, 3 storage buffers <= 8, 2 write-only storage textures <= 4.
export const NATIVE_TSR_ACCUMULATE_WGSL = /* wgsl */ `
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
@group(0) @binding(11) var next_convergence: texture_storage_2d<r8unorm, write>;
@group(0) @binding(12) var<storage, read> scene_luma_stats: array<u32>;

${HISTORY_SAMPLE_12TAP_WGSL}

fn clamp_render_pixel(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(params.resolution) - vec2i(1));
}

fn load_input_ycocg(coord: vec2i) -> vec3f {
  let safe_hdr = sanitize_hdr(textureLoad(input_color, coord, 0).rgb);
  return rgb_to_ycocg(safe_hdr);
}

const TSR_LDS_MAX_DIM: u32 = 10u;

// 1.6 KiB dynamic-bounds workgroup cache for linear YCoCg input samples + on-screen flag (.w).
var<workgroup> tsr_tile_ycocg: array<vec4f, 100>;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let wg_min_dst = vec2f(group_id.xy * 8u) + vec2f(0.5);
  let wg_max_dst = vec2f(group_id.xy * 8u + vec2u(7u)) + vec2f(0.5);
  // Stencil centers on unjittered 'floor(source_position)' (exact FSR3 3x3 stencil, avoids pulling
  // cross-edge samples at d > 1.0 into sigma on sharp edges).
  let wg_min_input = vec2i(floor(wg_min_dst * params.downscale_factor));
  let wg_max_input = vec2i(floor(wg_max_dst * params.downscale_factor));
  let tile_origin = wg_min_input - vec2i(1);
  let raw_dim = max(wg_max_input - wg_min_input + vec2i(3), vec2i(1));
  let tile_dim = min(vec2u(raw_dim), vec2u(TSR_LDS_MAX_DIM));
  let tile_count = tile_dim.x * tile_dim.y;
  let render_res = vec2i(params.resolution);

  for (var idx = local_index; idx < tile_count; idx += 64u) {
    let offset = vec2i(i32(idx % tile_dim.x), i32(idx / tile_dim.x));
    let sample_pos = tile_origin + offset;
    let on_screen = all(sample_pos >= vec2i(0)) && all(sample_pos < render_res);
    let clamped_pos = clamp_render_pixel(sample_pos);
    let s_ycocg = load_input_ycocg(clamped_pos);
    tsr_tile_ycocg[idx] = vec4f(s_ycocg, select(0.0, 1.0, on_screen));
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.output_resolution)) {
    return;
  }

  let pixel = vec2i(global_id.xy);
  let destination = vec2f(pixel) + vec2f(0.5);
  let uv = destination * params.inv_output_resolution;
  let source_position = destination * params.downscale_factor;
  let input_position = vec2i(floor(source_position));

  let nearest_input = vec2i(floor(source_position + params.jitter_offset));
  // Unjittered dilated velocity lookup matches FSR3 (vec2i(uv * render_size)), eliminating +/-0.5 px
  // jitter bleed of moving-object velocity onto adjacent static background pixels.
  let vel_px = clamp_render_pixel(input_position);
  let vel_data = textureLoad(dilated_velocity, vel_px, 0);
  let raw_motion = vel_data.xy;
  let hard_invalid = any(abs(raw_motion) > vec2f(4.0));
  let unjittered_motion = select(raw_motion, vec2f(0.0), hard_invalid);

  // Full-precision thin_conf (.z) and farthest_view_z_m (.w) from rgba16float dilated_velocity at nearest_input,
  // while all 4 channels of rgba8unorm tsr_meta are continuous & bilinearly filtered:
  //   .xyz (disocc, foliage, reactive) at jittered_meta_uv (exact FSR3 dilated_reactive match),
  //   .w (raw_instability) at UNJITTERED uv (exact FSR3 luma_instability match, full 0..1 dynamic range).
  let meta_px = clamp_render_pixel(nearest_input);
  let meta_vel = textureLoad(dilated_velocity, meta_px, 0);
  let thin_conf = clamp(meta_vel.z, 0.0, 1.0);
  let farthest_view_z = meta_vel.w;
  let depth_tighten = clamp(0.75 - farthest_view_z / 20.0, 0.0, 1.0);

  let jittered_meta_uv = clamp(
    (source_position + params.jitter_offset) * params.inv_resolution,
    params.inv_resolution * 0.5,
    vec2f(1.0) - params.inv_resolution * 0.5
  );
  let tsr_masks = textureSampleLevel(tsr_meta, linear_clamp, jittered_meta_uv, 0.0);
  // Preserve hard disocclusion wakes against bilinear dilution from adjacent foreground silhouettes
  // in matching jittered mask coordinates (meta_px aligns 1:1 with jittered_meta_uv).
  let disocc_point = clamp(textureLoad(tsr_meta, meta_px, 0).x, 0.0, 1.0);
  let disocclusion = max(clamp(tsr_masks.x, 0.0, 1.0), select(0.0, disocc_point, disocc_point > 0.75));
  let foliage_bernoulli = clamp(tsr_masks.y, 0.0, 1.0);
  let reactive = clamp(tsr_masks.z, 0.0, 1.0);
  let instab_uv = clamp(uv, params.inv_resolution * 0.5, vec2f(1.0) - params.inv_resolution * 0.5);
  let raw_instability = clamp(textureSampleLevel(tsr_meta, linear_clamp, instab_uv, 0.0).w, 0.0, 1.0);

  // Single hardware bilinear lookup into half-resolution signed (diff_avg, sign_avg, block_shading):
  // multiplies abs(diff * sign) AFTER bilinear filtering (exact Fsr3ShadingChangePass.ts:31-38),
  // eliminating 2x-3.5x shading_change over-triggering on thin wires and Siemens stars.
  let half_dims_f = vec2f(max((params.resolution + vec2u(1u)) / vec2u(2u), vec2u(1u)));
  let sc_uv = clamp(
    (source_position + params.jitter_offset) * 0.5,
    vec2f(0.5),
    half_dims_f - vec2f(0.5)
  ) / half_dims_f;
  let sc_sample = textureSampleLevel(shading_change_tex, linear_clamp, sc_uv, 0.0);
  let sc_diff = sc_sample.x * 2.0 - 1.0;
  let sc_sign = sc_sample.y * 2.0 - 1.0;
  let shading_change = clamp(max(abs(sc_diff * sc_sign), sc_sample.z), 0.0, 1.0);
  let motion_speed_px = length(unjittered_motion * vec2f(params.output_resolution));
  let history_uv = uv - unjittered_motion;
  let has_history = params.history_valid != 0u && !hard_invalid && inside_unit_uv(history_uv);

  let cur_exp = pre_exposure[0];
  let cur_exp_safe = select(1.0, cur_exp, cur_exp > 0.0 && cur_exp < 1e6);
  var history_ycocg = vec3f(0.0);
  var lock = 0.0;
  var prev_conv = 0.0;
  if (has_history) {
    let pri_exp = prior_exposure[0];
    let exp_valid = cur_exp > 0.0 && pri_exp > 0.0 && cur_exp < 1e6 && pri_exp < 1e6;
    let delta_pre_exposure = select(1.0, clamp(cur_exp / pri_exp, 1e-4, 1e4), exp_valid);
    let history_sample = sample_history_lanczos12(history_uv, delta_pre_exposure);
    history_ycocg = rgb_to_ycocg(history_sample.rgb);
    lock = clamp(history_sample.a, 0.0, 2.0);
    let conv_uv = clamp(history_uv, params.inv_output_resolution * 0.5, vec2f(1.0) - params.inv_output_resolution * 0.5);
    prev_conv = clamp(textureSampleLevel(prev_convergence, linear_clamp, conv_uv, 0.0).x, 0.0, 1.0);
  }

  // Release stale geometric locks on real shading steps / moving shadows (shading_change > 0.15)
  // so old pre-shadow radiance cannot bypass variance clamping (Fam 3), while ignoring sub-0.15 Halton
  // jitter residue on static 0.45 px thin wires so static geometric locks stay sharp (Fam 0).
  let lock_lifetime = max(smoothstep(0.15, 0.45, shading_change), max(reactive, disocclusion));
  lock = max(0.0, lock - lock_lifetime * 2.0);
  let lock_contribution = clamp(lock - 1.0, 0.0, 1.0);
  let lock_target_px = vec2i(
    floor((vec2f(nearest_input) + vec2f(0.5) - params.jitter_offset) / params.downscale_factor)
  );
  let new_lock = select(0.0, thin_conf * (1.0 - reactive), all(lock_target_px == pixel));
  lock = clamp(lock + new_lock, 0.0, 2.0);
  let phase_count = max(params.jitter_phase_count, 1.0);
  lock = max(0.0, lock - (0.1 / phase_count) * (1.0 - lock_lifetime));
  lock *= select(0.0, 1.0, inside_unit_uv(history_uv));

  // Convergence memory (r8unorm, completely isolated from color.a).
  // Exact FSR3 disocclusion reset (-1/3) guarantees 0% bleed on newly disoccluded wakes (R10),
  // and +1/3 per frame reaches sharp Lanczos2 convergence within 3 frames after disocclusion.
  var acc = select(0.0, prev_conv, has_history);
  acc = mix(acc, 0.0, shading_change);
  acc = clamp(mix(acc, min(-1.0 / 3.0, acc), disocclusion), 0.0, 1.0);
  acc *= select(0.0, 1.0, round(acc * 100.0) > 1.0);
  let vel_4k = motion_speed_px * 2.0;
  // Pass 1 already attenuated raw_instability by motion, disocclusion, and reactivity before bilinear filtering;
  // exact FSR3 base_hist_weight (0.15 moving floor prevents creep/slow-box smear) while kernel_weight scales
  // cleanly to 1.0 at base_hist_weight >= 0.15 so converged moving slanted edges keep full kernel_max sharpness.
  let instability = select(0.0, raw_instability, acc > 0.9) * (1.0 - shading_change);
  let motion_limit = clamp(vel_4k / 0.5, 0.0, 1.0);
  let base_hist_weight = min(acc, mix(acc, 0.15, motion_limit));

  // Jitter-aware 3x3 linear YCoCg Lanczos2 upsample + Gaussian variance box (FidelityFX FSR3, MIT).
  // Centering the 3x3 stencil on unjittered 'input_position' matches FSR3's exact subpixel edge snap.
  let unjittered_center = vec2f(input_position) + vec2f(0.5) - params.jitter_offset;
  let base_offset = unjittered_center - source_position;
  let kernel_max = min(1.99, 1.0 / max(params.downscale_factor.x, 0.25));
  let kernel_min = max(1.0, (1.0 + kernel_max) * 0.3);
  let kernel_weight = min(
    1.0 - disocclusion * 0.5,
    min(1.0 - shading_change, clamp(base_hist_weight * 5.0, 0.0, 1.0))
  );
  let kernel_bias = mix(kernel_min, kernel_max, kernel_weight);
  let kernel_bias_sq = kernel_bias * kernel_bias;

  let tile_dim_i = vec2i(tile_dim);
  let local_base = input_position - tile_origin;
  // Scene-adaptive piecewise-linear knee: strictly identical to params.knee_k = 2.0 on all normal scenes
  // (pre-exposed geometric mean L_avg <= 1.5), and smoothly transitions to the ISO 100 saturation key
  // (9.6 * L_avg, matching Fsr3LumaPyramidPass.ts:110-111) on unexposed extreme-HDR scenes (e.g. Fam 4).
  let stat_cnt = scene_luma_stats[1];
  var k = params.knee_k;
  if (stat_cnt > 0u) {
    let avg_log = f32(scene_luma_stats[0]) / (16.0 * f32(stat_cnt)) - 6.0;
    let scene_lavg = exp2(avg_log) * cur_exp_safe;
    let hdr_key = clamp(scene_lavg * 9.6, params.knee_k, 4096.0);
    k = mix(params.knee_k, hdr_key, smoothstep(1.5, 4.0, scene_lavg));
  }

  if (!has_history || acc <= 0.000061) {
    var reset_sum = vec3f(0.0);
    var reset_weight = 0.0;
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let rel = local_base + vec2i(dx, dy);
        var s_ycocg = vec3f(0.0);
        var on_f = 0.0;
        if (all(rel >= vec2i(0)) && all(rel < tile_dim_i)) {
          let cached = tsr_tile_ycocg[u32(rel.y) * tile_dim.x + u32(rel.x)];
          s_ycocg = cached.xyz;
          on_f = cached.w;
        } else {
          let sample_pos = input_position + vec2i(dx, dy);
          let on_screen = all(sample_pos >= vec2i(0)) && all(sample_pos < render_res);
          s_ycocg = load_input_ycocg(clamp_render_pixel(sample_pos));
          on_f = select(0.0, 1.0, on_screen);
        }
        let sample_off = base_offset + vec2f(f32(dx), f32(dy));
        let gw = exp(-2.3 * dot(sample_off, sample_off)) * on_f;
        let tm_sample = rgb_to_ycocg(knee_tonemap(ycocg_to_rgb(s_ycocg), k));
        reset_sum += tm_sample * gw;
        reset_weight += gw;
      }
    }
    let reset_mean = reset_sum * (1.0 / max(reset_weight, 1e-6));
    let reset_rgb = eengine_rec2020_project_rec709_gamut(knee_untonemap(ycocg_to_rgb(reset_mean), k));
    textureStore(output_history, pixel, vec4f(reset_rgb, lock));
    textureStore(next_convergence, pixel, vec4f(1.0 / 3.0, 0.0, 0.0, 0.0));
    return;
  }

  var upsampled_accum = vec3f(0.0);
  var upsampled_weight = 0.0;
  var box_sum = vec3f(0.0);
  var box_sum2 = vec3f(0.0);
  var box_weight = 0.0;
  var box9_min = vec3f(3.402823466e38);
  var box9_max = vec3f(-3.402823466e38);

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let rel = local_base + vec2i(dx, dy);
      var s_ycocg = vec3f(0.0);
      var on_f = 0.0;
      if (all(rel >= vec2i(0)) && all(rel < tile_dim_i)) {
        let cached = tsr_tile_ycocg[u32(rel.y) * tile_dim.x + u32(rel.x)];
        s_ycocg = cached.xyz;
        on_f = cached.w;
      } else {
        let sample_pos = input_position + vec2i(dx, dy);
        let on_screen = all(sample_pos >= vec2i(0)) && all(sample_pos < render_res);
        s_ycocg = load_input_ycocg(clamp_render_pixel(sample_pos));
        on_f = select(0.0, 1.0, on_screen);
      }

      let sample_off = base_offset + vec2f(f32(dx), f32(dy));
      let off_sq = dot(sample_off, sample_off);

      box9_min = min(box9_min, s_ycocg);
      box9_max = max(box9_max, s_ycocg);

      let gw = exp(-2.3 * off_sq) * on_f;
      box_sum += s_ycocg * gw;
      box_sum2 += s_ycocg * s_ycocg * gw;
      box_weight += gw;

      // Exact FidelityFX FSR3 signed Lanczos2 accumulation with 3x3 min/max deringing clamp:
      // preserves negative-lobe distance rejection on distant off-center samples while keeping high-frequency crispness.
      let lw = lanczos2_approx_sq(off_sq * kernel_bias_sq) * on_f;
      upsampled_accum += s_ycocg * lw;
      upsampled_weight += lw;
    }
  }

  let inv_box_w = 1.0 / max(box_weight, 1e-6);
  let mean = box_sum * inv_box_w;
  let sigma = sqrt(abs(box_sum2 * inv_box_w - mean * mean));

  var upsampled_ycocg = mean;
  var sample_w = 0.0;
  if (upsampled_weight > 0.000061) {
    upsampled_ycocg = clamp(upsampled_accum / upsampled_weight, box9_min, box9_max);
    // R11 fix: preserve true subpixel Lanczos selectivity (zero artificial 0.20..0.48 distance floor).
    sample_w = upsampled_weight * (0.74 / 16.0);
  }

  // FidelityFX FSR3 ellipsoidal variance rectification + continuous escape (no static_lock collapse).
  let box_scale_t = max(
    clamp(vel_4k / 20.0, 0.0, 1.0),
    max(depth_tighten, max(1.0 - acc, max(sqrt(reactive), shading_change)))
  );
  let box_scale = mix(3.0, 1.0, box_scale_t);
  let scaled_box = max(sigma * vec3f(1.7, 1.0, 1.0) * box_scale, vec3f(1e-4));
  let ellip = (history_ycocg - mean) / scaled_box;
  let ellip_len = length(ellip);
  var clipped_history = history_ycocg;
  if (ellip_len > 1.0) {
    let clamped_hist = (ellip / ellip_len) * scaled_box + mean;
    let escape = clamp(
      max(max(instability, lock_contribution), foliage_bernoulli * 0.95) *
        acc *
        (1.0 - disocclusion),
      0.0,
      1.0
    );
    clipped_history = mix(clamped_hist, history_ycocg, escape);
  }

  // Blend in piecewise-linear + C1 log knee domain (strictly linear on [0, K] for Q12, exact up to 65504 for R12).
  let eff_hist_w = base_hist_weight * select(0.0, 1.0, base_hist_weight > 0.000061);
  let total_w = max(0.000061, eff_hist_w + sample_w);
  let alpha = clamp(sample_w / total_w, 0.0, 1.0);

  let hist_k = rgb_to_ycocg(knee_tonemap(ycocg_to_rgb(clipped_history), k));
  let curr_k = rgb_to_ycocg(knee_tonemap(ycocg_to_rgb(upsampled_ycocg), k));
  let mixed_k = mix(hist_k, curr_k, alpha);
  let resolved_rgb = eengine_rec2020_project_rec709_gamut(knee_untonemap(ycocg_to_rgb(mixed_k), k));

  let next_conv = clamp(acc + (1.0 / 3.0), 0.0, 1.0);
  textureStore(output_history, pixel, vec4f(resolved_rgb, lock));
  textureStore(next_convergence, pixel, vec4f(next_conv, 0.0, 0.0, 0.0));
}
`;

export class NativeTaaRuntime {
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedComputePipeline;
  private readonly tsrPrepareLayout: GPUBindGroupLayout;
  private readonly tsrPreparePipeline: PreparedComputePipeline;
  private readonly tsrBlockShadingLayout: GPUBindGroupLayout;
  private readonly tsrBlockShadingPipeline: PreparedComputePipeline;
  private readonly tsrAccumulateLayout: GPUBindGroupLayout;
  private readonly tsrAccumulatePipeline: PreparedComputePipeline;
  private readonly bindGroups = new GpuBindGroupCache();
  private lastInputTex: GPUTexture | null = null;
  private readonly sampler: GPUSampler;
  private readonly uniforms: GPUBuffer;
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

  private histories: NativeTaaHistoryPair | null = null;
  private tsrHistories: NativeTsrHistorySet | null = null;
  private checkpoint: NativeTaaCheckpoint | null = null;
  private pending: {
    readonly jitter: readonly [number, number];
    readonly frameIndex: number;
    readonly inlineClassify: boolean;
    readonly upscale: boolean;
  } | null = null;
  private renderSize: readonly [number, number] = [0, 0];
  private size: readonly [number, number] = [0, 0];
  private index: 0 | 1 = 0;
  private generationValue = 0;
  private frameIndex = -1;
  private previousJitter: readonly [number, number] = [0, 0];
  /** Capture export only (plan V2 §2.2 step 2, A2): jitter delta of the prepared / last committed frame. */
  private preparedJitterDeltaUv: readonly [number, number] = [0, 0];
  private submittedJitterDelta: { readonly uv: readonly [number, number]; readonly frameIndex: number } | null = null;
  private historyValid = false;
  private lastFence: Promise<void> = Promise.resolve();
  private retiredBytes = 0;
  private permanentResourcesLive = true;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    programs?: NativeTaaRuntime
  ) {
    this.layout =
      programs?.layout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTaa layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 10,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 13,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba16float", access: "write-only" }
          },
          {
            binding: 14,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          },
          { binding: 15, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 16, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 17, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
          { binding: 18, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } }
        ]
      });
    this.pipeline =
      programs?.pipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/NativeTaa reconstruct",
        layout: device.createPipelineLayout({
          label: "Temporal/NativeTaa pipeline layout",
          bindGroupLayouts: [this.layout]
        }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/NativeTaa shader",
            code: NATIVE_TAA_WGSL
          }),
          entryPoint: "main"
        }
      });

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
            storageTexture: { format: "rgba16float", access: "write-only" }
          },
          {
            binding: 17,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba8unorm", access: "write-only" }
          },
          {
            binding: 18,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba16float", access: "write-only" }
          },
          {
            binding: 19,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "r16float", access: "write-only" }
          },
          { binding: 20, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 21, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } }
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
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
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
          { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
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
            storageTexture: { format: "r8unorm", access: "write-only" }
          },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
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

  async preparePipelines(upscale = false): Promise<void> {
    if (upscale) {
      await Promise.all([
        this.tsrPreparePipeline.prepare(),
        this.tsrBlockShadingPipeline.prepare(),
        this.tsrAccumulatePipeline.prepare()
      ]);
    } else {
      await this.pipeline.prepare();
    }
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

  get allocatedBytes(): number {
    let bytes = this.retiredBytes + (this.permanentResourcesLive ? NATIVE_TAA_UNIFORM_BYTES + 24 : 0);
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
    const lumaBytes = set.renderWidth * set.renderHeight * 8 * 2;
    const rawLumaBytes = set.renderWidth * set.renderHeight * 2 * 2;
    const blockBytes = set.blockWidth * set.blockHeight * 16 * 2;
    const convBytes = set.outputWidth * set.outputHeight * 1 * 2;
    return lumaBytes + rawLumaBytes + blockBytes + convBytes;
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
      valid: this.historyValid
    };
    try {
      this.prepareFrameCandidate(command, frame);
    } catch (error) {
      this.abort();
      throw error;
    }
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
    const tsrNeededChanged = upscale
      ? this.tsrHistories === null ||
        this.tsrHistories.renderWidth !== frame.width ||
        this.tsrHistories.renderHeight !== frame.height ||
        this.tsrHistories.outputWidth !== outputWidth ||
        this.tsrHistories.outputHeight !== outputHeight
      : this.tsrHistories !== null;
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
    if (upscale) {
      if (tsrNeededChanged) {
        this.allocateTsrHistories(frame.width, frame.height, outputWidth, outputHeight);
      }
    } else if (this.tsrHistories !== null) {
      // 1.0x native mode releases TSR-only histories on commit (0 B extra overhead).
      this.tsrHistories = null;
      this.bindGroups.clear();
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
    this.uniformF32[24] = 2.0; // knee_k: strictly linear on [0, 2.0] (Q12 zero midtone darkening), C1 log knee above 2.0 up to 65504 (R12)
    this.uniformF32[25] = phaseCount;
    this.uniformU32[26] = (nextFrameIndex & 7) >>> 0;
    this.uniformU32[27] = historyValid && (frame.hasPreviousDepth ?? true) ? 1 : 0;
    this.uniformF32[28] = previousJitter[0];
    this.uniformF32[29] = previousJitter[1];
    this.uniformU32[30] = frame.hasReflectionVirtualMotion ? 1 : 0;
    this.uniformU32[31] = 0;

    command.writeBuffer(this.uniforms, 0, this.uniformScratch, 0, NATIVE_TAA_UNIFORM_BYTES);
    this.pending = {
      jitter,
      frameIndex: nextFrameIndex,
      inlineClassify: frame.inlineClassify,
      upscale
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
    this.generationValue += 1;
    this.submittedJitterDelta = null;
    this.bindGroups.clear();
  }

  private allocateTsrHistories(
    renderWidth: number,
    renderHeight: number,
    outputWidth: number,
    outputHeight: number
  ): void {
    const blockWidth = Math.ceil(renderWidth / 4);
    const blockHeight = Math.ceil(renderHeight / 4);
    const created: GPUTexture[] = [];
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
      this.tsrHistories = {
        renderWidth,
        renderHeight,
        blockWidth,
        blockHeight,
        outputWidth,
        outputHeight,
        luma: makePair("Temporal/NativeTSR luma history", renderWidth, renderHeight, "rgba16float", 8),
        rawLuma: makePair("Temporal/NativeTSR raw luma", renderWidth, renderHeight, "r16float", 2),
        blockMemory: makePair("Temporal/NativeTSR block memory", blockWidth, blockHeight, "rgba32uint", 16),
        convergence: makePair("Temporal/NativeTSR convergence", outputWidth, outputHeight, "r8unorm", 1)
      };
    } catch (error) {
      for (const tex of created) {
        this.releaseResource(tex);
      }
      throw error;
    }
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
    if (this.histories === null || this.pending === null) {
      throw new Error("NativeTaaRuntime.prepareFrame must run before FrameGraph registration");
    }
    const outputWidth = input.outputWidth ?? input.width;
    const outputHeight = input.outputHeight ?? input.height;
    const upscale = input.width !== outputWidth || input.height !== outputHeight;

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

    const hasReceiver = input.transparentReceiver !== undefined;
    const hasTransparency =
      input.transparencyMask !== undefined && input.transparencyMask !== null;
    const hasPreviousDepth = input.previousDepth !== undefined && input.previousDepth !== null;
    const hasReflectionState = input.reflectionState !== undefined;
    const resolveReflectionVirtualMotionView = (
      resources: { get(id: ResourceId): unknown },
      runtime: NativeTaaRuntime
    ): GPUTextureView => {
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

    if (!upscale) {
      let writtenHistory = -1;
      const pass = graph.add(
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
          const group = runtime.bindGroups.create(runtime.device, {
            layout: runtime.layout,
            entries: [
              { binding: 0, resource: resolveTextureView(colorRes) },
              { binding: 1, resource: resolveTextureView(curDepthRes) },
              { binding: 2, resource: resolveTextureView(resources.get(previousHistory)) },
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
              { binding: 9, resource: runtime.sampler },
              { binding: 10, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
              { binding: 11, resource: { buffer: resources.get(data.input.preExposure) as GPUBuffer } },
              { binding: 12, resource: { buffer: resources.get(data.input.priorExposure) as GPUBuffer } },
              { binding: 13, resource: resolveTextureView(resources.get(writtenHistory)) },
              {
                binding: 14,
                resource: {
                  buffer:
                    seedViewId !== undefined
                      ? (resources.get(seedViewId) as GPUBuffer)
                      : runtime.dummySeedViewBuffer
                }
              },
              {
                binding: 15,
                resource: {
                  buffer:
                    instanceRevsId !== undefined
                      ? (resources.get(instanceRevsId) as GPUBuffer)
                      : runtime.dummyRevsBuffer
                }
              },
              {
                binding: 16,
                resource: {
                  buffer:
                    data.input.sourceInstances !== undefined
                      ? (resources.get(data.input.sourceInstances) as GPUBuffer)
                      : runtime.dummySourceInstancesBuffer
                }
              },
              { binding: 17, resource: prevDepthView },
              { binding: 18, resource: resolveReflectionVirtualMotionView(resources, runtime) }
            ]
          });
          const compute = beginNativeComputePass(command, 304, {
            label: "Temporal/NativeTaa reconstruct"
          });
          compute.setPipeline(runtime.pipeline.requirePrepared());
          compute.setBindGroup(0, group);
          compute.dispatchWorkgroups(
            Math.ceil(data.input.width / 8),
            Math.ceil(data.input.height / 8)
          );
          compute.end();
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

      pass.read(input.color);
      pass.read(input.depth);
      if (hasPreviousDepth) {
        pass.read(input.previousDepth!);
      }
      pass.read(previousHistory);
      pass.read(input.seed);
      pass.read(uniformsId);
      pass.read(input.preExposure);
      pass.read(input.priorExposure);
      if (identityId !== undefined) {
        pass.read(identityId);
      }
      if (seedViewId !== undefined) {
        pass.read(seedViewId);
      }
      if (instanceRevsId !== undefined) {
        pass.read(instanceRevsId);
      }
      if (input.sourceInstances !== undefined) {
        pass.read(input.sourceInstances);
      }
      if (input.inlineClassify) {
        if (input.response === undefined || identityId === undefined || previousIdentityId === undefined) {
          throw new Error("NativeTaa inline classification requires response, identity and previousIdentity");
        }
        pass.read(input.response);
        pass.read(previousIdentityId);
        pass.make_side_effect();
      } else {
        if (input.reactiveMask === undefined || input.reactiveMask === null) {
          throw new Error("NativeTaa external classification requires a classified mask");
        }
        pass.read(input.reactiveMask);
      }
      if (hasReceiver) {
        pass.read(input.transparentReceiver!);
      }
      if (hasTransparency) {
        pass.read(input.transparencyMask!);
      }
      if (hasReflectionState) {
        pass.read(input.reflectionState!);
      }
      writtenHistory = pass.write(currentHistory);
      return writtenHistory;
    }

    // 3-Pass Native TSR v2 (`renderScale < 1.0`):
    // Pass 1 Prepare (Scope 360) -> Pass 2 BlockShadingChange (Scope 375) -> Pass 3 Accumulate (Scope 361).
    if (this.tsrHistories === null) {
      throw new Error("NativeTSR v2 upscale requires allocated TSR histories");
    }
    const blockWidth = Math.ceil(input.width / 4);
    const blockHeight = Math.ceil(input.height / 4);

    const prevLumaHistory = graph.import_resource(
      "Temporal/NativeTSR previous luma history",
      { kind: "imported", domain: "internal-full" },
      bind("prev-luma-history", (runtime) => runtime.tsrHistories!.luma[runtime.readIndex])
    );
    const currLumaHistory = graph.import_resource(
      "Temporal/NativeTSR current luma history",
      { kind: "imported", domain: "internal-full" },
      bind("curr-luma-history", (runtime) => runtime.tsrHistories!.luma[runtime.writeIndex])
    );
    const prevRawLuma = graph.import_resource(
      "Temporal/NativeTSR previous raw luma",
      { kind: "imported", domain: "internal-full" },
      bind("prev-raw-luma", (runtime) => runtime.tsrHistories!.rawLuma[runtime.readIndex])
    );
    const currRawLuma = graph.import_resource(
      "Temporal/NativeTSR current raw luma",
      { kind: "imported", domain: "internal-full" },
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
    const sceneLumaStatsId = graph.import_resource(
      "Temporal/NativeTSR scene luma stats",
      { kind: "imported" },
      bind("scene-luma-stats", (runtime) => runtime.sceneLumaStatsBuffer)
    );

    let dilatedVelocityId = -1;
    let tsrMetaId = -1;
    let writtenLumaHistory = -1;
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
            { binding: 9, resource: resolveTextureView(resources.get(prevLumaHistory)) },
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
            { binding: 18, resource: resolveTextureView(resources.get(writtenLumaHistory)) },
            { binding: 19, resource: resolveTextureView(resources.get(writtenRawLuma)) },
            { binding: 20, resource: resolveTextureView(resources.get(prevConvergence)) },
            { binding: 21, resource: resolveReflectionVirtualMotionView(resources, runtime) }
          ]
        });
        const compute = beginNativeComputePass(command, 360, {
          label: "Temporal/NativeTSR prepare"
        });
        compute.setPipeline(runtime.tsrPreparePipeline.requirePrepared());
        compute.setBindGroup(0, group);
        compute.dispatchWorkgroups(
          Math.ceil(data.input.width / 8),
          Math.ceil(data.input.height / 8)
        );
        compute.end();

        if (data.input.inlineClassify && data.seedRef !== undefined) {
          data.seedRef.owner.acceptInlineClassification(command, data.seedRef.owner.frame);
        }
      }
    );

    preparePass.read(input.depth);
    if (hasPreviousDepth) {
      preparePass.read(input.previousDepth!);
    }
    preparePass.read(input.color);
    preparePass.read(input.seed);
    preparePass.read(prevLumaHistory);
    preparePass.read(prevConvergence);
    preparePass.read(uniformsId);
    preparePass.read(input.preExposure);
    if (identityId !== undefined) {
      preparePass.read(identityId);
    }
    if (seedViewId !== undefined) {
      preparePass.read(seedViewId);
    }
    if (instanceRevsId !== undefined) {
      preparePass.read(instanceRevsId);
    }
    if (input.sourceInstances !== undefined) {
      preparePass.read(input.sourceInstances);
    }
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
    if (hasReceiver) {
      preparePass.read(input.transparentReceiver!);
    }
    if (hasTransparency) {
      preparePass.read(input.transparencyMask!);
    }
    if (hasReflectionState) {
      preparePass.read(input.reflectionState!);
    }
    dilatedVelocityId = preparePass.create("Temporal/NativeTSR dilated velocity", {
      kind: "transient_texture",
      width: input.width,
      height: input.height,
      format: "rgba16float",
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
    writtenLumaHistory = preparePass.write(currLumaHistory);
    writtenRawLuma = preparePass.write(currRawLuma);

    // Pass 2: BlockShadingChange (Scope 375, ceil(W_in/4) x ceil(H_in/4) blocks, 8-frame f16 ring in rgba32uint).
    let writtenBlockMemory = -1;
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
            { binding: 7, resource: { buffer: statsBuffer } }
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
    blockPass.read(uniformsId);
    writtenBlockMemory = blockPass.write(currBlockMemory);
    writtenSceneLumaStats = blockPass.write(sceneLumaStatsId);
    const halfWidth = Math.ceil(input.width / 2);
    const halfHeight = Math.ceil(input.height / 2);
    shadingChangeId = blockPass.create("Temporal/NativeTSR shading change", {
      kind: "transient_texture",
      width: halfWidth,
      height: halfHeight,
      format: "rgba8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    blockPass.make_side_effect();

    // Pass 3: Subpixel Lanczos2 + Variance-Ellipsoid Accumulate (Scope 361, output resolution).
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
            { binding: 12, resource: { buffer: resources.get(writtenSceneLumaStats) as GPUBuffer } }
          ]
        });
        const compute = beginNativeComputePass(command, 361, {
          label: "Temporal/NativeTSR accumulate"
        });
        compute.setPipeline(runtime.tsrAccumulatePipeline.requirePrepared());
        compute.setBindGroup(0, group);
        compute.dispatchWorkgroups(
          Math.ceil(outputWidth / 8),
          Math.ceil(outputHeight / 8)
        );
        compute.end();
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
    accumPass.read(previousHistory);
    accumPass.read(dilatedVelocityId);
    accumPass.read(tsrMetaId);
    accumPass.read(shadingChangeId);
    accumPass.read(prevConvergence);
    accumPass.read(uniformsId);
    accumPass.read(input.preExposure);
    accumPass.read(input.priorExposure);
    accumPass.read(writtenSceneLumaStats);
    writtenHistory = accumPass.write(currentHistory);
    writtenConvergence = accumPass.write(currConvergence);
    return writtenHistory;
  }

  /** Cold diagnostic access to the latest committed reconstructed linear HDR texture. */
  get lastOutputTexture(): GPUTexture | null {
    if (this.histories === null || !this.historyValid) {
      return null;
    }
    return this.histories.color[this.index] ?? null;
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
    this.previousJitter = this.pending.jitter;
    this.frameIndex = this.pending.frameIndex;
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
    this.pending = null;
    this.checkpoint = null;
  }

  invalidate(): void {
    this.historyValid = false;
    this.frameIndex = -1;
    this.previousJitter = [0, 0];
    this.submittedJitterDelta = null;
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
    this.renderSize = [0, 0];
    this.size = [0, 0];
    this.index = 0;
    this.frameIndex = -1;
    this.previousJitter = [0, 0];
    this.historyValid = false;
    this.submittedJitterDelta = null;
    this.bindGroups.clear();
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
    const textures = [
      ...set.luma,
      ...set.rawLuma,
      ...set.blockMemory,
      ...set.convergence
    ];
    for (const texture of textures) {
      const handle = this.accountingHandles.get(texture);
      if (handle !== undefined) {
        this.accounting?.setRetired(handle, fence !== null);
      }
    }
    const destroyAll = (): void => {
      for (const texture of textures) {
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
