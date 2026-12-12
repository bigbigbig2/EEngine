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

export const NATIVE_TAA_UNIFORM_BYTES = 96;

export interface NativeTaaFrameInput {
  readonly width: number;
  readonly height: number;
  /** Output domain width (defaults to `width` for 1:1 native TAA; `> width` activates 2-Pass Native TSR). */
  readonly outputWidth?: number;
  /** Output domain height (defaults to `height` for 1:1 native TAA; `> height` activates 2-Pass Native TSR). */
  readonly outputHeight?: number;
  readonly jitter: readonly [number, number];
  readonly reset: boolean;
  readonly inlineClassify: boolean;
  readonly hasTransparentReceiver?: boolean;
  readonly hasTransparencyMask?: boolean;
  readonly historyReadIndex?: 0 | 1;
}

export interface NativeTaaGraphInput {
  readonly color: ResourceId;
  readonly depth: ResourceId;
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

interface NativeTaaCheckpoint {
  readonly histories: NativeTaaHistoryPair | null;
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
  resolution: vec2u,         // internal render resolution
  inv_resolution: vec2f,     // 1.0 / internal render resolution
  output_resolution: vec2u,  // output display resolution
  inv_output_resolution: vec2f,
  downscale_factor: vec2f,   // vec2f(resolution) / vec2f(output_resolution)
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
  reserved1: f32,
}

fn max3(v: vec3f) -> f32 {
  return max(v.x, max(v.y, v.z));
}

fn karis_tonemap(rgb: vec3f) -> vec3f {
  let clean = clamp(rgb, vec3f(0.0), vec3f(65504.0));
  return clean / (1.0 + max3(clean));
}

fn karis_untonemap(mapped: vec3f) -> vec3f {
  let clean = clamp(mapped, vec3f(0.0), vec3f(65503.0 / 65504.0));
  return clean / max(1.0 / 65504.0, 1.0 - max3(clean));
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

// FidelityFX SDK (c6efa6bf, MIT) Lanczos2ApproxSq(x^2)
fn lanczos2_approx_sq(x2_in: f32) -> f32 {
  let x2 = clamp(x2_in, 0.0, 4.0);
  var wa = x2 - 4.0;
  var wb = x2 * wa - wa;
  wa = wa * wa;
  wb = wb * wa;
  return wb * (1.0 / 64.0);
}

fn lanczos2_approx(offset: f32) -> f32 {
  return lanczos2_approx_sq(offset * offset);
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
`;

// Single-pass 1:1 native-scale temporal anti-aliasing (V6 Module M1 + Wave 1 1-tap static fast path).
// Combines 10x10 workgroup shared-memory neighborhood preload (Wicked Engine temporalaaCS.hlsl, MIT),
// 5-tap Jimenez Catmull-Rom bicubic history with 1-tap bit-exact static fast path + reversible max3 Karis
// YCoCg ray-box clipping + Lottes anti-flicker modulation (Google Filament taa.mat, Apache-2.0),
// and EEngine 128-bit identity disocclusion + foreground-shielded hashed foliage Bernoulli relaxation.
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

// Reconstructed output (unsharpened working-linear Rec.2020 * P_t + confidence in alpha)
@group(0) @binding(13) var output_history: texture_storage_2d<rgba16float, write>;

// Analytic static reprojection + lossless per-instance revision factorization
@group(0) @binding(14) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(15) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(16) var<storage, read> source_instances: array<EEngineInstanceRecord>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

const TILE_BORDER: i32 = 1;
const TILE_DIM: u32 = 10u;
const TILE_COUNT: u32 = 100u;
const FLAG_HASHED_ALPHA: u32 = 1u;
const FLAG_THRESHOLD_MASK: u32 = 2u;

var<workgroup> tile_ycocg_depth: array<vec4f, 100>;
var<workgroup> tile_flags: array<u32, 100>;

fn sample_history_catmull_rom(uv: vec2f, delta_pre_exposure: f32) -> vec4f {
  let res = vec2f(params.output_resolution);
  let sample_pos = uv * res;
  // Static camera / zero-motion bit-exact 1-tap fast path (tolerates float32 reverse-Z round-trip < 0.015 px).
  let nearest = floor(sample_pos) + vec2f(0.5);
  if (all(abs(sample_pos - nearest) < vec2f(1.5e-2))) {
    let exact = clamp(vec2i(floor(sample_pos)), vec2i(0), vec2i(params.output_resolution) - vec2i(1));
    let raw_s = textureLoad(previous_history, exact, 0);
    return vec4f(karis_tonemap(max(raw_s.rgb, vec3f(0.0)) * delta_pre_exposure), clamp(raw_s.a, 0.0, 1.0));
  }
  let tex_pos1 = floor(sample_pos - vec2f(0.5)) + vec2f(0.5);
  let f = sample_pos - tex_pos1;
  let f2 = f * f;
  let f3 = f2 * f;

  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + vec2f(1.0);
  let w3 = 0.5 * (f3 - f2);
  let w2 = vec2f(1.0) - w0 - w1 - w3;
  let w12 = max(w1 + w2, vec2f(1e-6));

  let tex_pos0 = (tex_pos1 - vec2f(1.0)) * params.inv_output_resolution;
  let tex_pos3 = (tex_pos1 + vec2f(2.0)) * params.inv_output_resolution;
  let tex_pos12 = (tex_pos1 + w2 / w12) * params.inv_output_resolution;

  let k0 = w12.x * w0.y;
  let k1 = w0.x * w12.y;
  let k2 = w12.x * w12.y;
  let k3 = w3.x * w12.y;
  let k4 = w12.x * w3.y;

  let s0 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos12.x, tex_pos0.y), 0.0);
  let s1 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos0.x, tex_pos12.y), 0.0);
  let s2 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos12.x, tex_pos12.y), 0.0);
  let s3 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos3.x, tex_pos12.y), 0.0);
  let s4 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos12.x, tex_pos3.y), 0.0);

  // Filter in Karis perceptual domain so bright HDR highlights never ring negative lobes or
  // overshoot toward the 1/(1-m) singularity during inverse tonemap.
  let t0 = karis_tonemap(max(s0.rgb, vec3f(0.0)) * delta_pre_exposure);
  let t1 = karis_tonemap(max(s1.rgb, vec3f(0.0)) * delta_pre_exposure);
  let t2 = karis_tonemap(max(s2.rgb, vec3f(0.0)) * delta_pre_exposure);
  let t3 = karis_tonemap(max(s3.rgb, vec3f(0.0)) * delta_pre_exposure);
  let t4 = karis_tonemap(max(s4.rgb, vec3f(0.0)) * delta_pre_exposure);

  let weight_sum = max(k0 + k1 + k2 + k3 + k4, 1e-6);
  let raw_rgb = (k0 * t0 + k1 * t1 + k2 * t2 + k3 * t3 + k4 * t4) / weight_sum;
  let raw_a = (k0 * s0.a + k1 * s1.a + k2 * s2.a + k3 * s3.a + k4 * s4.a) / weight_sum;
  let ring_min = min(min(min(t0, t1), min(t2, t3)), t4);
  let ring_max = max(max(max(t0, t1), max(t2, t3)), t4);
  let a_min = min(min(min(s0.a, s1.a), min(s2.a, s3.a)), s4.a);
  let a_max = max(max(max(s0.a, s1.a), max(s2.a, s3.a)), s4.a);
  let rgb_margin = (ring_max - ring_min) * 0.125;
  // Preserve dark negative-lobe sharpness while strictly capping upper bound at ring_max (zero firefly overshoot).
  let safe_rgb = clamp(raw_rgb, max(ring_min - rgb_margin, vec3f(0.0)), ring_max);
  return vec4f(safe_rgb, clamp(raw_a, a_min, a_max));
}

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
  // Load 8x8 interior directly per thread (retaining center_facts in register — eliminates 64 duplicate
  // response_or_mask loads without any LDS array!), then lanes 0..35 load the 36 border texels.
  let own_coord = clamp_pixel(pixel);
  let own_raw_hdr = textureLoad(input_color, own_coord, 0).rgb;
  let own_safe_hdr = select(vec3f(0.0), clamp(own_raw_hdr, vec3f(0.0), vec3f(65504.0)), all(abs(own_raw_hdr) <= vec3f(3.402823e38)));
  let center_depth = textureLoad(input_depth, own_coord, 0);
  let center_facts = textureLoad(response_or_mask, own_coord, 0);
  tile_ycocg_depth[center_idx] = vec4f(rgb_to_ycocg(karis_tonemap(own_safe_hdr)), center_depth);
  tile_flags[center_idx] = decode_tile_flags(center_facts);

  if (local_index < 36u) {
    // Map 0..35 onto the 36 perimeter cells of the 10x10 tile:
    // 0..9: top row (y=0), 10..19: bottom row (y=9), 20..27: left col (x=0, y=1..8), 28..35: right col (x=9, y=1..8).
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
    let b_raw_hdr = textureLoad(input_color, b_coord, 0).rgb;
    let b_safe_hdr = select(vec3f(0.0), clamp(b_raw_hdr, vec3f(0.0), vec3f(65504.0)), all(abs(b_raw_hdr) <= vec3f(3.402823e38)));
    let b_depth = textureLoad(input_depth, b_coord, 0);
    let b_facts = textureLoad(response_or_mask, b_coord, 0);
    tile_ycocg_depth[b_idx] = vec4f(rgb_to_ycocg(karis_tonemap(b_safe_hdr)), b_depth);
    tile_flags[b_idx] = decode_tile_flags(b_facts);
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.resolution)) {
    return;
  }

  let uv = (vec2f(global_id.xy) + vec2f(0.5)) * params.inv_resolution;

  // Phase A: Depth dilation, analytic reprojection, and identity disocclusion ONLY.
  // Keeping 3x3 color box/moment accumulation strictly in Phase B eliminates 27 overlapping
  // VGPRs across temporal_reproject_pixel & previous_identity (95 VGPR -> <= 72 VGPR).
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
  var raw_activity = 0.0;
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
          motion_valid = true;
        }
      } else {
        let dilated_reproj = temporal_reproject_pixel(vec2u(dilated_pixel), nearest_depth, dilated_id);
        if (dilated_reproj.valid) {
          dilated_motion = dilated_reproj.motion;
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

    let unjittered_motion = select(vec2f(0.0), dilated_motion - params.jitter_delta_uv, motion_valid);
    let center_unjittered_motion = select(vec2f(0.0), center_motion - params.jitter_delta_uv, center_motion_valid);
    motion_speed_px = length(unjittered_motion * vec2f(params.resolution));
    var disocclusion_activity = 0.0;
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
        let id_prev_uv = uv - center_motion;
        if (!inside_unit_uv(id_prev_uv)) {
          hard_invalid = true;
        } else {
          let id_coord = id_prev_uv * vec2f(params.resolution) - vec2f(0.5);
          let id_round = vec2i(round(id_coord));
          var any_instance_match = textureLoad(previous_identity, clamp_pixel(id_round), 0).x == curr_id;
          if (!any_instance_match) {
            let id_base = vec2i(floor(id_coord));
            for (var tap = 0u; tap < 4u; tap++) {
              let tap_coord = clamp_pixel(id_base + vec2i(i32(tap & 1u), i32(tap >> 1u)));
              if (textureLoad(previous_identity, tap_coord, 0).x == curr_id) {
                any_instance_match = true;
                break;
              }
            }
          }
          if (!any_instance_match) {
            for (var ry = -1; ry <= 1; ry++) {
              for (var rx = -1; rx <= 1; rx++) {
                let tap_coord = clamp_pixel(id_round + vec2i(rx, ry));
                if (textureLoad(previous_identity, tap_coord, 0).x == curr_id) {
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
              temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z),
              vec4u(curr_id, center_curr_rev.x, center_curr_rev.y, center_curr_rev.z),
              center_has_rev
            );
            let prev_full = temporal_identity_expand(curr_id, seed_view.rev_control.y, seed_view.rev_control.z);
            if (prev_full.y != curr_full.y || (prev_full.w == curr_full.w && prev_full.z != curr_full.z)) {
              hard_invalid = true;
            }
          } else if (foliage_bernoulli <= 0.0 && motion_speed_px > 0.25) {
            let same_cross =
              u32(textureLoad(current_identity, clamp_pixel(pixel + vec2i(-1, 0)), 0).x == curr_id) +
              u32(textureLoad(current_identity, clamp_pixel(pixel + vec2i(1, 0)), 0).x == curr_id) +
              u32(textureLoad(current_identity, clamp_pixel(pixel + vec2i(0, -1)), 0).x == curr_id) +
              u32(textureLoad(current_identity, clamp_pixel(pixel + vec2i(0, 1)), 0).x == curr_id);
            if (same_cross == 4u && motion_speed_px > 4.0) {
              hard_invalid = true;
            } else if (same_cross >= 2u) {
              disocclusion_activity = smoothstep(0.5, 4.0, motion_speed_px) * 0.85;
            } else {
              disocclusion_activity = smoothstep(1.0, 8.0, motion_speed_px) * 0.30;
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
          disocclusion_activity = smoothstep(0.5, 3.5, motion_speed_px) * 0.85;
        }
      }
    }
    history_uv = uv - unjittered_motion;
    let motion_div_px = length((unjittered_motion - center_unjittered_motion) * vec2f(params.resolution));
    let motion_divergence = smoothstep(4.0, 24.0, motion_div_px) * 0.45;
    raw_react = max(reactive, transparency);
    raw_activity = max(raw_react, max(motion_divergence, disocclusion_activity));
  }

  // Phase B1: Sample Catmull-Rom history BEFORE the 3x3 LDS color loop so 5-tap history temps
  // (s0..s4, t0..t4 ~35 VGPRs) die completely before box5/box9/moment1/moment2 (~24 VGPRs) go live!
  let has_history = params.history_valid != 0u && !hard_invalid && inside_unit_uv(history_uv);
  var history_ycocg = vec3f(0.0);
  var prev_samples = 0.0;
  if (has_history) {
    let cur_exp = pre_exposure[0];
    let pri_exp = prior_exposure[0];
    let exp_valid = cur_exp > 0.0 && pri_exp > 0.0 && cur_exp < 1e6 && pri_exp < 1e6;
    let delta_pre_exposure = select(1.0, clamp(cur_exp / pri_exp, 1e-4, 1e4), exp_valid);
    let history_sample = sample_history_catmull_rom(history_uv, delta_pre_exposure);
    history_ycocg = rgb_to_ycocg(history_sample.rgb);
    prev_samples = clamp(history_sample.a, 0.0, 1.0) * 64.0;
  }

  // Phase B2: 3x3 LDS color filtering, variance hull, and temporal resolve.
  let center_ycocg = tile_ycocg_depth[center_idx].xyz;
  var box5_min = center_ycocg;
  var box5_max = center_ycocg;
  var box9_min = center_ycocg;
  var box9_max = center_ycocg;
  var rgb9_max = max(ycocg_to_rgb(center_ycocg), vec3f(0.0));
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
      rgb9_max = max(rgb9_max, max(ycocg_to_rgb(sample_ycocg), vec3f(0.0)));
      if (dx == 0 || dy == 0) {
        box5_min = min(box5_min, sample_ycocg);
        box5_max = max(box5_max, sample_ycocg);
      }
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
  // Under continuous camera motion, blend toward the crisp center tap so moving frames
  // do not compound 3x3 Lanczos2 pre-blur on top of Catmull-Rom history resampling (0% change when static).
  let vel_pan_1x = smoothstep(0.6, 10.0, motion_speed_px);
  filtered_ycocg = mix(filtered_ycocg, center_ycocg, 0.65 * vel_pan_1x);
  let mean9 = moment1 * (1.0 / 9.0);
  let sigma9 = sqrt(abs(moment2 * (1.0 / 9.0) - mean9 * mean9));

  if (!has_history) {
    let reset_karis = clamp(ycocg_to_rgb(filtered_ycocg), vec3f(0.0), min(rgb9_max, vec3f(0.9995)));
    let reset_rgb = eengine_rec2020_project_rec709_gamut(karis_untonemap(reset_karis));
    textureStore(output_history, pixel, vec4f(reset_rgb, 1.0 / 64.0));
    return;
  }

  let luma_curr = max(filtered_ycocg.x, 0.0);
  let luma_hist_raw = max(history_ycocg.x, 0.0);
  let span_x = max(box9_max.x - box9_min.x, 0.0);
  let mean_delta = abs(max(mean9.x, 0.0) - luma_hist_raw) / max(span_x * 2.5, 0.12);
  // Strictly hull-outside luminance shift on smooth non-reactive surfaces detects uniform dark-room GI
  // convergence (history outside the entire 3x3 hull) without disturbing static stochastic SSSR chrome.
  // M3 (2026-12-11): also unlock static_lock when a moving shadow/light sweeps across a static textured
  // or penumbra surface (hull_outside_1x exceeds local 3x3 contrast span_x; 0 on static jittered edges
  // where history stays inside [box9_min, box9_max]).
  let hull_outside_1x = max(max(box9_min.x - luma_hist_raw, luma_hist_raw - box9_max.x), 0.0);
  let is_smooth_1x = (1.0 - smoothstep(0.015, 0.06, span_x)) * (1.0 - smoothstep(0.04, 0.14, raw_react));
  let smooth_shift_1x = smoothstep(0.30, 0.90, hull_outside_1x / max(span_x * 2.5, max(luma_curr, luma_hist_raw) * 0.22 + 0.004)) * is_smooth_1x;
  let revert_shadow_unlock_1x = params.reserved0 > 0.5;
  let shadow_shift_1x = select(
    smoothstep(0.45, 1.15, hull_outside_1x / max(span_x * 1.15 + 0.012, max(luma_curr, luma_hist_raw) * 0.18)) *
      (1.0 - smoothstep(0.08, 0.25, raw_react)),
    0.0,
    revert_shadow_unlock_1x
  );
  let lighting_shift_1x = max(smooth_shift_1x, shadow_shift_1x);
  // Suppress steady static GI/gloss reactivity ONLY when both camera motion and lighting delta
  // are genuinely quiet; any camera pan or shifting reflection immediately unleashes full reactivity.
  let quiet_static = motion_speed_px < 0.05 && mean_delta < 0.55 && lighting_shift_1x < 0.25;
  let activity = select(raw_activity, raw_activity * 0.10, quiet_static);
  let effective_react = select(raw_react, raw_react * 0.10, quiet_static);
  let static_lock_base =
    (1.0 - smoothstep(0.02, 0.25, motion_speed_px)) *
    (1.0 - activity) *
    smoothstep(5.0, 16.0, prev_samples);
  let static_lock = select(static_lock_base * (1.0 - 0.85 * shadow_shift_1x), static_lock_base, revert_shadow_unlock_1x);
  let base_gamma = mix(mix(params.variance_gamma, 3.0, static_lock), 0.95, activity);
  let gamma = mix(base_gamma, params.foliage_gamma_max, foliage_bernoulli);

  let hull_blend = max(foliage_bernoulli, static_lock);
  let hull_min = mix(mix(box5_min, box9_min, 0.5), box9_min, hull_blend);
  let hull_max = mix(mix(box5_max, box9_max, 0.5), box9_max, hull_blend);
  let clip_min = max(hull_min, mean9 - gamma * sigma9);
  let clip_max = min(hull_max, mean9 + gamma * sigma9);
  let safe_min = min(clip_min, clip_max);
  let safe_max = max(clip_min, clip_max);

  var clipped_history = clip_ycocg_to_box(safe_min, safe_max, filtered_ycocg, history_ycocg);
  // Static pixel lock preserves subpixel super-sampling without bypassing reactive or hull-outside lighting shifts.
  let lock_escape_1x = static_lock * (1.0 - smoothstep(0.50, 1.20, mean_delta)) * (1.0 - lighting_shift_1x) * (1.0 - smoothstep(0.10, 0.35, effective_react));
  clipped_history = mix(clipped_history, history_ycocg, lock_escape_1x);

  // Velocity-adaptive history cap: full AA when static, crisp 4.5..14-frame shed on smooth pans (0.6..10 px/frame),
  // and rapid 3.5-frame shed on sprints/whips (14..56 px/frame) to prevent stacked Catmull-Rom motion smear.
  let vel_decay_1x = smoothstep(14.0, 56.0, motion_speed_px);
  let moving_cap_1x = mix(mix(14.0, 4.5, vel_pan_1x), 3.5, vel_decay_1x);
  let max_accum_1x = mix(moving_cap_1x, 64.0, static_lock);
  let effective_prev = min(prev_samples * (1.0 - 0.72 * activity), max_accum_1x);
  let curr_samples = clamp(effective_prev + 1.0, 1.0, 64.0);
  let static_floor = mix(max(params.base_blend_alpha, mix(0.24 * vel_pan_1x, 0.34, vel_decay_1x)), 0.0, static_lock);
  let target_floor = mix(static_floor, 0.08, foliage_bernoulli);
  var alpha = clamp(max(target_floor, 1.0 / curr_samples), 0.0, 1.0);
  alpha = max(alpha, effective_react * 0.45);

  let luma_hist = max(clipped_history.x, 0.0);
  let luma_diff = 1.0 - abs(luma_curr - luma_hist) / (0.004 + max(luma_curr, luma_hist));
  let luma_diff_cube = luma_diff * luma_diff * luma_diff;
  // Suppress high-contrast subpixel strobe during static lock & slow drift while keeping steady pans/whips crisp.
  let move_flicker = mix(0.65 + 0.35 * luma_diff_cube, 1.0, max(activity, max(vel_decay_1x, 0.55 * vel_pan_1x)));
  let static_flicker = mix(0.03 + 0.97 * luma_diff_cube, 1.0, lighting_shift_1x);
  let flicker_weight = mix(move_flicker, static_flicker, static_lock);
  let min_alpha = mix(0.025, mix(0.0, 0.08, lighting_shift_1x), static_lock);
  alpha = clamp(alpha * flicker_weight, min_alpha, 1.0);

  let resolved_ycocg = mix(clipped_history, filtered_ycocg, alpha);
  let hist_karis = max(ycocg_to_rgb(history_ycocg), vec3f(0.0));
  let rgb_cap = min(mix(rgb9_max, max(rgb9_max, hist_karis), lock_escape_1x), vec3f(0.9990));
  let resolved_karis = clamp(ycocg_to_rgb(resolved_ycocg), vec3f(0.0), rgb_cap);
  let resolved_rgb = eengine_rec2020_project_rec709_gamut(karis_untonemap(resolved_karis));
  textureStore(output_history, pixel, vec4f(resolved_rgb, curr_samples / 64.0));
}
`;

// Native TSR Pass 1 (Internal Resolution): 3x3 closest-depth velocity dilation, 128-bit identity
// disocclusion, hashed foliage Bernoulli estimation, and reactive/transparency meta packing.
export const NATIVE_TSR_PREPARE_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var input_depth: texture_depth_2d;
@group(0) @binding(1) var temporal_seed: texture_2d<u32>;
@group(0) @binding(2) var response_or_mask: texture_2d<f32>;
@group(0) @binding(3) var current_identity: texture_2d<u32>;
@group(0) @binding(4) var previous_identity: texture_2d<u32>;
@group(0) @binding(5) var transparent_receiver: texture_2d<f32>;
@group(0) @binding(6) var transparency_mask: texture_2d<f32>;
@group(0) @binding(7) var linear_clamp: sampler;
@group(0) @binding(8) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(9) var dilated_velocity_out: texture_storage_2d<rg16float, write>;
@group(0) @binding(10) var tsr_meta_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(11) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(12) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(13) var<storage, read> source_instances: array<EEngineInstanceRecord>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

const TILE_BORDER: i32 = 1;
const TILE_DIM: u32 = 10u;
const TILE_COUNT: u32 = 100u;
const FLAG_HASHED_ALPHA: u32 = 1u;
const FLAG_THRESHOLD_MASK: u32 = 2u;

var<workgroup> tile_depth: array<f32, 100>;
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
  let own_coord = clamp_render_pixel(pixel);
  let center_depth = textureLoad(input_depth, own_coord, 0);
  let center_facts = textureLoad(response_or_mask, own_coord, 0);
  tile_depth[center_idx] = center_depth;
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
    tile_flags[b_idx] = decode_prep_flags(textureLoad(response_or_mask, b_coord, 0));
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.resolution)) {
    return;
  }

  let uv = (vec2f(global_id.xy) + vec2f(0.5)) * params.inv_resolution;

  var nearest_depth = center_depth;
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
      if ((sample_flags & FLAG_HASHED_ALPHA) != 0u) {
        hashed_count += 1u;
        nearest_leaf_depth = max(nearest_leaf_depth, sample_depth);
      }
    }
  }

  let curr_id = textureLoad(current_identity, pixel, 0).x;
  let center_reproj = temporal_reproject_pixel(global_id.xy, center_depth, curr_id);
  let center_motion = center_reproj.motion;
  let center_motion_valid = center_facts.y > 0.5 && center_reproj.valid;
  let center_has_rev = center_reproj.has_rev;
  let center_curr_rev = center_reproj.curr_rev.xyz;
  var dilated_motion = center_motion;
  var motion_valid = center_motion_valid;
  let need_dilated_depth = any(nearest_offset != vec2i(0)) &&
    abs(nearest_depth - center_depth) > max(center_depth, 1e-6) * 0.01;
  if (need_dilated_depth) {
    let dilated_pixel = clamp_render_pixel(pixel + nearest_offset);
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
        motion_valid = true;
      }
    } else {
      let dilated_reproj = temporal_reproject_pixel(vec2u(dilated_pixel), nearest_depth, dilated_id);
      if (dilated_reproj.valid) {
        dilated_motion = dilated_reproj.motion;
        motion_valid = true;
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

  let unjittered_motion = select(vec2f(0.0), dilated_motion - params.jitter_delta_uv, motion_valid);
  let center_unjittered_motion = select(vec2f(0.0), center_motion - params.jitter_delta_uv, center_motion_valid);
  let motion_speed_px = length(unjittered_motion * vec2f(params.output_resolution));
  var disocclusion_activity = 0.0;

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
      let id_prev_uv = uv - center_motion;
      if (!inside_unit_uv(id_prev_uv)) {
        hard_invalid = true;
      } else {
        let id_coord = id_prev_uv * vec2f(params.resolution) - vec2f(0.5);
        let id_round = vec2i(round(id_coord));
        var any_instance_match = textureLoad(previous_identity, clamp_render_pixel(id_round), 0).x == curr_id;
        if (!any_instance_match) {
          let id_base = vec2i(floor(id_coord));
          for (var tap = 0u; tap < 4u; tap++) {
            let tap_coord = clamp_render_pixel(id_base + vec2i(i32(tap & 1u), i32(tap >> 1u)));
            if (textureLoad(previous_identity, tap_coord, 0).x == curr_id) {
              any_instance_match = true;
              break;
            }
          }
        }
        if (!any_instance_match) {
          for (var ry = -1; ry <= 1; ry++) {
            for (var rx = -1; rx <= 1; rx++) {
              let tap_coord = clamp_render_pixel(id_round + vec2i(rx, ry));
              if (textureLoad(previous_identity, tap_coord, 0).x == curr_id) {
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
            temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z),
            vec4u(curr_id, center_curr_rev.x, center_curr_rev.y, center_curr_rev.z),
            center_has_rev
          );
          let prev_full = temporal_identity_expand(curr_id, seed_view.rev_control.y, seed_view.rev_control.z);
          if (prev_full.y != curr_full.y || (prev_full.w == curr_full.w && prev_full.z != curr_full.z)) {
            hard_invalid = true;
          }
        } else if (foliage_bernoulli <= 0.0 && motion_speed_px > 0.25) {
          let same_cross =
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(-1, 0)), 0).x == curr_id) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(1, 0)), 0).x == curr_id) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(0, -1)), 0).x == curr_id) +
            u32(textureLoad(current_identity, clamp_render_pixel(pixel + vec2i(0, 1)), 0).x == curr_id);
          if (same_cross == 4u && motion_speed_px > 4.0) {
            hard_invalid = true;
          } else if (same_cross >= 2u) {
            disocclusion_activity = smoothstep(0.5, 4.0, motion_speed_px) * 0.85;
          } else {
            disocclusion_activity = smoothstep(1.0, 8.0, motion_speed_px) * 0.30;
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
        disocclusion_activity = smoothstep(0.5, 3.5, motion_speed_px) * 0.85;
      }
    }
  }

  let motion_div_px = length((unjittered_motion - center_unjittered_motion) * vec2f(params.output_resolution));
  let motion_divergence = smoothstep(4.0, 24.0, motion_div_px) * 0.45;
  let react_or_trans = max(reactive, transparency);
  let activity = max(react_or_trans, max(motion_divergence, disocclusion_activity));

  textureStore(dilated_velocity_out, pixel, vec4f(unjittered_motion, 0.0, 0.0));
  textureStore(
    tsr_meta_out,
    pixel,
    vec4f(
      clamp(activity, 0.0, 1.0),
      clamp(foliage_bernoulli, 0.0, 1.0),
      clamp(react_or_trans, 0.0, 1.0),
      select(0.0, 1.0, hard_invalid)
    )
  );
}
`;

// Native TSR Pass 2 (Output Resolution): FidelityFX FSR3 (c6efa6bf, MIT) jitter-aware 3x3
// Lanczos2 spatial upsample + Gaussian rectification box + Filament (41f996de, Apache-2.0)
// 5-tap Catmull-Rom (1-tap static fast path) + Karis YCoCg clip + Lottes anti-flicker.
export const NATIVE_TSR_ACCUMULATE_WGSL = /* wgsl */ `
${TEMPORAL_SHARED_MATH_WGSL}

@group(0) @binding(0) var input_color: texture_2d<f32>;
@group(0) @binding(1) var previous_history: texture_2d<f32>;
@group(0) @binding(2) var dilated_velocity: texture_2d<f32>;
@group(0) @binding(3) var tsr_meta: texture_2d<f32>;
@group(0) @binding(4) var linear_clamp: sampler;
@group(0) @binding(5) var<uniform> params: NativeTaaUniforms;
@group(0) @binding(6) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(7) var<storage, read> prior_exposure: array<f32>;
@group(0) @binding(8) var output_history: texture_storage_2d<rgba16float, write>;

fn clamp_render_pixel(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(params.resolution) - vec2i(1));
}

fn load_input_ycocg(coord: vec2i) -> vec3f {
  let raw_hdr = textureLoad(input_color, coord, 0).rgb;
  let safe_hdr = select(vec3f(0.0), clamp(raw_hdr, vec3f(0.0), vec3f(65504.0)), all(abs(raw_hdr) <= vec3f(3.402823e38)));
  return rgb_to_ycocg(karis_tonemap(safe_hdr));
}

fn sample_history_catmull_rom(uv: vec2f, delta_pre_exposure: f32) -> vec4f {
  let res = vec2f(params.output_resolution);
  let sample_pos = uv * res;
  let nearest = floor(sample_pos) + vec2f(0.5);
  if (all(abs(sample_pos - nearest) < vec2f(1.5e-2))) {
    let exact = clamp(vec2i(floor(sample_pos)), vec2i(0), vec2i(params.output_resolution) - vec2i(1));
    let raw_s = textureLoad(previous_history, exact, 0);
    return vec4f(karis_tonemap(max(raw_s.rgb, vec3f(0.0)) * delta_pre_exposure), clamp(raw_s.a, 0.0, 1.0));
  }
  let tex_pos1 = floor(sample_pos - vec2f(0.5)) + vec2f(0.5);
  let f = sample_pos - tex_pos1;
  let f2 = f * f;
  let f3 = f2 * f;

  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + vec2f(1.0);
  let w3 = 0.5 * (f3 - f2);
  let w2 = vec2f(1.0) - w0 - w1 - w3;
  let w12 = max(w1 + w2, vec2f(1e-6));

  let tex_pos0 = (tex_pos1 - vec2f(1.0)) * params.inv_output_resolution;
  let tex_pos3 = (tex_pos1 + vec2f(2.0)) * params.inv_output_resolution;
  let tex_pos12 = (tex_pos1 + w2 / w12) * params.inv_output_resolution;

  let k0 = w12.x * w0.y;
  let k1 = w0.x * w12.y;
  let k2 = w12.x * w12.y;
  let k3 = w3.x * w12.y;
  let k4 = w12.x * w3.y;

  let s0 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos12.x, tex_pos0.y), 0.0);
  let s1 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos0.x, tex_pos12.y), 0.0);
  let s2 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos12.x, tex_pos12.y), 0.0);
  let s3 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos3.x, tex_pos12.y), 0.0);
  let s4 = textureSampleLevel(previous_history, linear_clamp, vec2f(tex_pos12.x, tex_pos3.y), 0.0);

  let t0 = karis_tonemap(max(s0.rgb, vec3f(0.0)) * delta_pre_exposure);
  let t1 = karis_tonemap(max(s1.rgb, vec3f(0.0)) * delta_pre_exposure);
  let t2 = karis_tonemap(max(s2.rgb, vec3f(0.0)) * delta_pre_exposure);
  let t3 = karis_tonemap(max(s3.rgb, vec3f(0.0)) * delta_pre_exposure);
  let t4 = karis_tonemap(max(s4.rgb, vec3f(0.0)) * delta_pre_exposure);

  let weight_sum = max(k0 + k1 + k2 + k3 + k4, 1e-6);
  let raw_rgb = (k0 * t0 + k1 * t1 + k2 * t2 + k3 * t3 + k4 * t4) / weight_sum;
  let raw_a = (k0 * s0.a + k1 * s1.a + k2 * s2.a + k3 * s3.a + k4 * s4.a) / weight_sum;
  let ring_min = min(min(min(t0, t1), min(t2, t3)), t4);
  let ring_max = max(max(max(t0, t1), max(t2, t3)), t4);
  let a_min = min(min(min(s0.a, s1.a), min(s2.a, s3.a)), s4.a);
  let a_max = max(max(max(s0.a, s1.a), max(s2.a, s3.a)), s4.a);
  let rgb_margin = (ring_max - ring_min) * 0.125;
  let safe_rgb = clamp(raw_rgb, max(ring_min - rgb_margin, vec3f(0.0)), ring_max);
  return vec4f(safe_rgb, clamp(raw_a, a_min, a_max));
}

const TSR_LDS_MAX_DIM: u32 = 10u;
const TSR_LDS_MAX_COUNT: u32 = 100u;

// 1.6 KiB dynamic-bounds workgroup cache for Karis+YCoCg input samples + on-screen flag (.w).
// Since 0 < downscale_factor <= 1.0, an 8x8 output tile spans at most 10x10 render pixels (<= 8x8 at 0.67x).
var<workgroup> tsr_tile_ycocg: array<vec4f, 100>;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let wg_min_dst = vec2f(group_id.xy * 8u) + vec2f(0.5);
  let wg_max_dst = vec2f(group_id.xy * 8u + vec2u(7u)) + vec2f(0.5);
  let wg_min_nearest = vec2i(floor(wg_min_dst * params.downscale_factor + params.jitter_offset));
  let wg_max_nearest = vec2i(floor(wg_max_dst * params.downscale_factor + params.jitter_offset));
  let tile_origin = wg_min_nearest - vec2i(1);
  let raw_dim = max(wg_max_nearest - wg_min_nearest + vec2i(3), vec2i(1));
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

  // Map output pixel into internal render domain (FidelityFX FSR3 ffx_fsr3upscaler_upsample.h).
  let source_position = destination * params.downscale_factor;

  // Center on nearest_input = floor(source_position + jitter_offset) so BOTH dilated velocity /
  // TSR metadata AND the 3x3 Lanczos2 taps align with the exact jittered raster sample grid,
  // eliminating +-0.75 output-px Halton phase slip along moving vertical posts and silhouettes.
  let nearest_input = vec2i(floor(source_position + params.jitter_offset));
  let vel_px = clamp_render_pixel(nearest_input);
  let unjittered_motion = textureLoad(dilated_velocity, vel_px, 0).xy;
  let tsr_info = textureLoad(tsr_meta, vel_px, 0);
  let activity = tsr_info.x;
  let foliage_bernoulli = tsr_info.y;
  let react_or_trans = tsr_info.z;
  let hard_invalid = tsr_info.w > 0.5;
  let motion_speed_px = length(unjittered_motion * vec2f(params.output_resolution));

  let history_uv = uv - unjittered_motion;
  let has_history = params.history_valid != 0u && !hard_invalid && inside_unit_uv(history_uv);

  var history_karis_rgb = vec3f(0.0);
  var history_ycocg = vec3f(0.0);
  var prev_samples = 0.0;
  if (has_history) {
    let cur_exp = pre_exposure[0];
    let pri_exp = prior_exposure[0];
    let exp_valid = cur_exp > 0.0 && pri_exp > 0.0 && cur_exp < 1e6 && pri_exp < 1e6;
    let delta_pre_exposure = select(1.0, clamp(cur_exp / pri_exp, 1e-4, 1e4), exp_valid);
    let history_sample = sample_history_catmull_rom(history_uv, delta_pre_exposure);
    history_karis_rgb = history_sample.rgb;
    history_ycocg = rgb_to_ycocg(history_karis_rgb);
    prev_samples = clamp(history_sample.a, 0.0, 1.0) * 64.0;
  }

  // Jitter-aware symmetric 3x3 Lanczos2 upsample + Gaussian-weighted YCoCg rectification box.
  // base_offset is strictly in (-0.5, +0.5] so all 9 taps cover the exact closest [-1.5, +1.5] render samples.
  let base_offset = (vec2f(nearest_input) + vec2f(0.5) - params.jitter_offset) - source_position;

  // Cap kernel_max <= 1.38 (at worst subpixel corner off_sq=0.5, 0.5*1.38^2=0.952 < 1.0) and keep
  // full sharp Lanczos2 across normal camera pans (0..24 px/frame), relaxing only under extreme whips.
  let kernel_max = min(1.38, 1.0 / max(params.downscale_factor.x, 0.25));
  let kernel_min = 1.0;
  let motion_kernel_relax = 1.0 - smoothstep(24.0, 72.0, motion_speed_px) * 0.5;
  let kernel_weight = min(1.0 - activity * 0.5, clamp(prev_samples * (1.0 / 6.0), 0.0, 1.0)) * motion_kernel_relax;
  let kernel_bias = mix(kernel_min, kernel_max, kernel_weight);
  let kernel_bias_sq = kernel_bias * kernel_bias;

  var upsampled_accum = vec3f(0.0);
  var upsampled_weight = 0.0;
  var box_sum = vec3f(0.0);
  var box_sum2 = vec3f(0.0);
  var box_weight = 0.0;
  var box9_min = vec3f(1e9);
  var box9_max = vec3f(-1e9);
  var rgb9_max = vec3f(0.0);

  let tile_dim_i = vec2i(tile_dim);
  let local_base = nearest_input - tile_origin;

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
        let sample_pos = nearest_input + vec2i(dx, dy);
        let on_screen = all(sample_pos >= vec2i(0)) && all(sample_pos < render_res);
        s_ycocg = load_input_ycocg(clamp_render_pixel(sample_pos));
        on_f = select(0.0, 1.0, on_screen);
      }

      let sample_off = base_offset + vec2f(f32(dx), f32(dy));
      let off_sq = dot(sample_off, sample_off);

      box9_min = min(box9_min, s_ycocg);
      box9_max = max(box9_max, s_ycocg);
      rgb9_max = max(rgb9_max, max(ycocg_to_rgb(s_ycocg), vec3f(0.0)));

      // Fast rational approximation of exp(-2.3 * off_sq) (< 1% error on [0, 1.5], 0 SFU exp calls).
      let gw = (1.0 / (1.0 + (2.3 + 2.64 * off_sq) * off_sq)) * on_f;
      box_sum += s_ycocg * gw;
      box_sum2 += s_ycocg * s_ycocg * gw;
      box_weight += gw;

      let lw = lanczos2_approx_sq(off_sq * kernel_bias_sq) * on_f;
      upsampled_accum += s_ycocg * lw;
      upsampled_weight += lw;
    }
  }

  let inv_box_w = 1.0 / max(box_weight, 1e-6);
  let mean = box_sum * inv_box_w;
  let variance = abs(box_sum2 * inv_box_w - mean * mean);
  let sigma = sqrt(variance);

  var upsampled_ycocg = mean;
  if (upsampled_weight > 1e-4) {
    upsampled_ycocg = clamp(upsampled_accum / upsampled_weight, box9_min, box9_max);
  }

  if (!has_history) {
    let reset_karis = clamp(ycocg_to_rgb(upsampled_ycocg), vec3f(0.0), min(rgb9_max, vec3f(0.9995)));
    let reset_rgb = eengine_rec2020_project_rec709_gamut(karis_untonemap(reset_karis));
    textureStore(output_history, pixel, vec4f(reset_rgb, 1.0 / 64.0));
    return;
  }

  let luma_curr = max(upsampled_ycocg.x, 0.0);
  let luma_hist_raw = max(history_ycocg.x, 0.0);
  let span_x = max(box9_max.x - box9_min.x, 0.0);
  let mean_delta = abs(max(mean.x, 0.0) - luma_hist_raw) / max(span_x * 2.5, 0.12);
  let hull_outside = max(max(box9_min.x - luma_hist_raw, luma_hist_raw - box9_max.x), 0.0);
  let is_smooth = (1.0 - smoothstep(0.015, 0.06, span_x)) * (1.0 - smoothstep(0.04, 0.14, react_or_trans));
  let smooth_shift = smoothstep(0.30, 0.90, hull_outside / max(span_x * 2.5, max(luma_curr, luma_hist_raw) * 0.22 + 0.004)) * is_smooth;
  let revert_shadow_unlock = params.reserved0 > 0.5;
  let shadow_shift = select(
    smoothstep(0.45, 1.15, hull_outside / max(span_x * 1.15 + 0.012, max(luma_curr, luma_hist_raw) * 0.18)) *
      (1.0 - smoothstep(0.08, 0.25, react_or_trans)),
    0.0,
    revert_shadow_unlock
  );
  let lighting_shift = max(smooth_shift, shadow_shift);
  let quiet_static = motion_speed_px < 0.05 && mean_delta < 0.55 && lighting_shift < 0.25;
  let effective_activity = select(activity, activity * 0.10, quiet_static);
  let effective_react = select(react_or_trans, react_or_trans * 0.10, quiet_static);

  let static_lock_base =
    (1.0 - smoothstep(0.02, 0.25, motion_speed_px)) *
    (1.0 - effective_activity) *
    smoothstep(5.0, 16.0, prev_samples);
  let static_lock = select(static_lock_base * (1.0 - 0.85 * shadow_shift), static_lock_base, revert_shadow_unlock);
  let base_scale = mix(mix(1.50, 3.0, static_lock), 0.95, effective_activity);
  let box_scale = mix(base_scale, params.foliage_gamma_max, foliage_bernoulli);

  // FidelityFX FSR3 ellipsoidal variance rectification + static lock preservation.
  let scaled_box = max(sigma * vec3f(1.7, 1.0, 1.0) * box_scale, vec3f(1.0e-4));
  let ellip = (history_ycocg - mean) / scaled_box;
  let ellip_len = length(ellip);
  var clipped_history = select(history_ycocg, (ellip / ellip_len) * scaled_box + mean, ellip_len > 1.0);
  // Under motion/activity, keep history inside the 3x3 convex hull to suppress ghosting.
  let moving_hull = clip_ycocg_to_box(box9_min, box9_max, upsampled_ycocg, clipped_history);
  clipped_history = mix(moving_hull, clipped_history, max(static_lock, foliage_bernoulli));

  // Static lock escape preserves 0.67x subpixel super-sampling without bypassing hull-outside lighting/gloss shifts.
  let lock_escape = static_lock * (1.0 - smoothstep(0.50, 1.20, mean_delta)) * (1.0 - lighting_shift) * (1.0 - smoothstep(0.10, 0.35, effective_react));
  clipped_history = mix(clipped_history, history_ycocg, lock_escape);

  // Velocity-adaptive history decay: full super-sampling when static, crisp 4.5..14-frame shed on smooth pans
  // (0.6..10 px/frame), and fast 3.5-frame shed on sprints/whips (18..64 px/frame).
  let vel_pan = smoothstep(0.6, 10.0, motion_speed_px);
  let vel_decay = smoothstep(18.0, 64.0, motion_speed_px);
  let raw_contrib = clamp(upsampled_weight * params.avg_lanczos_scale, 0.0, 1.0);
  let sample_contrib = max(raw_contrib, mix(mix(0.20, 0.38, vel_pan), 0.48, vel_decay));
  let moving_cap = mix(mix(14.0, 4.5, vel_pan), 3.5, vel_decay);
  let max_accum = mix(moving_cap, 64.0, static_lock);
  let effective_prev = min(prev_samples * (1.0 - 0.72 * effective_activity), max_accum);
  let curr_samples = clamp(effective_prev + sample_contrib, 1.0, 64.0);
  let total_w = max(effective_prev + sample_contrib, 1.0e-4);
  var alpha = clamp(sample_contrib / total_w, 0.0, 1.0);
  let moving_floor = mix(max(params.base_blend_alpha, mix(0.24 * vel_pan, 0.34, vel_decay)), 0.0, static_lock);
  let target_floor = mix(moving_floor, 0.08, foliage_bernoulli);
  alpha = max(alpha, max(target_floor * sample_contrib, effective_react * 0.45));

  let luma_hist = max(clipped_history.x, 0.0);
  let luma_diff = 1.0 - abs(luma_curr - luma_hist) / (0.004 + max(luma_curr, luma_hist));
  let luma_diff_cube = luma_diff * luma_diff * luma_diff;
  // Mild moving anti-flicker suppresses high-contrast LED/wire strobe while keeping steady pans/whips crisp.
  let move_damp = mix(0.65 + 0.35 * luma_diff_cube, 1.0, max(effective_activity, max(vel_decay, 0.55 * vel_pan)));
  let static_damp = mix(0.03 + 0.97 * luma_diff_cube, 1.0, lighting_shift);
  let flicker_damp = mix(move_damp, static_damp, static_lock);
  let min_alpha = mix(0.025, mix(0.0, 0.08, lighting_shift), static_lock);
  alpha = clamp(alpha * flicker_damp, min_alpha, 1.0);

  let resolved_ycocg = mix(clipped_history, upsampled_ycocg, alpha);
  let rgb_cap = min(mix(rgb9_max, max(rgb9_max, history_karis_rgb), lock_escape), vec3f(0.9990));
  let resolved_karis = clamp(ycocg_to_rgb(resolved_ycocg), vec3f(0.0), rgb_cap);
  let resolved_rgb = eengine_rec2020_project_rec709_gamut(karis_untonemap(resolved_karis));
  textureStore(output_history, pixel, vec4f(resolved_rgb, curr_samples / 64.0));
}
`;

export class NativeTaaRuntime {
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedComputePipeline;
  private readonly tsrPrepareLayout: GPUBindGroupLayout;
  private readonly tsrPreparePipeline: PreparedComputePipeline;
  private readonly tsrAccumulateLayout: GPUBindGroupLayout;
  private readonly tsrAccumulatePipeline: PreparedComputePipeline;
  private readonly bindGroups = new GpuBindGroupCache();
  private lastInputTex: GPUTexture | null = null;
  private readonly sampler: GPUSampler;
  private readonly uniforms: GPUBuffer;
  private readonly dummyFloatTexture: GPUTexture;
  private readonly dummyUintTexture: GPUTexture;
  private readonly dummyFloatView: GPUTextureView;
  private readonly dummyUintView: GPUTextureView;
  private readonly dummySeedViewBuffer: GPUBuffer;
  private readonly dummyRevsBuffer: GPUBuffer;
  private readonly dummySourceInstancesBuffer: GPUBuffer;
  private readonly accountingHandles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly uniformScratch = new ArrayBuffer(NATIVE_TAA_UNIFORM_BYTES);
  private readonly uniformU32 = new Uint32Array(this.uniformScratch);
  private readonly uniformF32 = new Float32Array(this.uniformScratch);

  private histories: NativeTaaHistoryPair | null = null;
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
  /** Capture export only (plan V2 §2.2 step 2, A2): jitter delta of the prepared / last committed frame, so
   * ECP velocity can be unjittered exactly as this pass does (`motion - jitter_delta_uv`). Never read on GPU. */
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
          { binding: 16, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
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
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 8,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          {
            binding: 9,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rg16float", access: "write-only" }
          },
          {
            binding: 10,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba8unorm", access: "write-only" }
          },
          {
            binding: 11,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
          },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 13, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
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

    this.tsrAccumulateLayout =
      programs?.tsrAccumulateLayout ??
      device.createBindGroupLayout({
        label: "Temporal/NativeTSR accumulate layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 5,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "uniform", minBindingSize: NATIVE_TAA_UNIFORM_BYTES }
          },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          {
            binding: 8,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "rgba16float", access: "write-only" }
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
      this.dummyFloatView = this.dummyFloatTexture.createView();
      this.dummyUintView = this.dummyUintTexture.createView();

      this.track(this.uniforms, "buffer", NATIVE_TAA_UNIFORM_BYTES);
      this.track(this.dummyFloatTexture, "texture", 4);
      this.track(this.dummyUintTexture, "texture", 4);
      this.track(this.dummySeedViewBuffer, "buffer", NATIVE_TEMPORAL_SEED_VIEW_BYTES);
      this.track(this.dummyRevsBuffer, "buffer", 16);
      this.track(this.dummySourceInstancesBuffer, "buffer", GPU_INSTANCE_RECORD_STRIDE);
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
    let bytes = this.retiredBytes + (this.permanentResourcesLive ? NATIVE_TAA_UNIFORM_BYTES + 20 : 0);
    bytes += this.historyBytes(this.histories);
    if (this.checkpoint !== null && this.checkpoint.histories !== this.histories) {
      bytes += this.historyBytes(this.checkpoint.histories);
    }
    return bytes;
  }

  private historyBytes(histories: NativeTaaHistoryPair | null): number {
    if (histories === null) {
      return 0;
    }
    return histories.width * histories.height * 8 * 2;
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
    const historyValid =
      !outputChanged && !renderChanged && !frame.reset && this.historyValid && this.frameIndex >= 0;

    if (outputChanged) {
      this.allocate(outputWidth, outputHeight);
    } else {
      this.size = [outputWidth, outputHeight];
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
    // Average per-frame Lanczos energy normalization scaled by render-to-output ratio.
    const avgLanczosScale = Math.min(1.0, Math.max(0.35, 0.85 * Math.sqrt(downX * downY) + 0.15));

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
    this.uniformF32[23] = 0.0;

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
          // Capture-only (plan V2 §2.2 step 3): copy the real reconstruction input before the transient aliases.
          if (captureTapArmed("taa.input")) recordCaptureTap(command, "taa.input", runtime.lastInputTex, runtime.pending?.frameIndex ?? -1);
          const group = runtime.bindGroups.create(runtime.device, {
            layout: runtime.layout,
            entries: [
              { binding: 0, resource: resolveTextureView(colorRes) },
              { binding: 1, resource: resolveTextureView(resources.get(data.input.depth)) },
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
              }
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
      pass.read(previousHistory);
      pass.read(input.seed);
      pass.read(uniformsId);
      pass.read(input.preExposure);
      pass.read(input.priorExposure);
      if (identityId !== undefined) pass.read(identityId);
      if (seedViewId !== undefined) pass.read(seedViewId);
      if (instanceRevsId !== undefined) pass.read(instanceRevsId);
      if (input.sourceInstances !== undefined) pass.read(input.sourceInstances);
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
      writtenHistory = pass.write(currentHistory);
      return writtenHistory;
    }

    // 2-Pass Native TSR (`renderScale < 1.0`): Pass 1 Prepare (internal res) -> Pass 2 Accumulate (output res).
    let dilatedVelocityId = -1;
    let tsrMetaId = -1;
    const preparePass = graph.add(
      "Temporal/NativeTSR prepare",
      { input, runtimeRef, seedRef },
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const runtime = data.runtimeRef.runtime;
        const factsId = data.input.inlineClassify ? data.input.response! : data.input.reactiveMask!;
        const group = runtime.bindGroups.create(runtime.device, {
          layout: runtime.tsrPrepareLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(resources.get(data.input.depth)) },
            { binding: 1, resource: resolveTextureView(resources.get(data.input.seed)) },
            { binding: 2, resource: resolveTextureView(resources.get(factsId)) },
            {
              binding: 3,
              resource:
                identityId !== undefined
                  ? resolveTextureView(resources.get(identityId))
                  : runtime.dummyUintView
            },
            {
              binding: 4,
              resource:
                data.input.inlineClassify && previousIdentityId !== undefined
                  ? resolveTextureView(resources.get(previousIdentityId))
                  : runtime.dummyUintView
            },
            {
              binding: 5,
              resource: hasReceiver
                ? resolveTextureView(resources.get(data.input.transparentReceiver!))
                : runtime.dummyFloatView
            },
            {
              binding: 6,
              resource: hasTransparency
                ? resolveTextureView(resources.get(data.input.transparencyMask!))
                : runtime.dummyFloatView
            },
            { binding: 7, resource: runtime.sampler },
            { binding: 8, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
            { binding: 9, resource: resolveTextureView(resources.get(dilatedVelocityId)) },
            { binding: 10, resource: resolveTextureView(resources.get(tsrMetaId)) },
            {
              binding: 11,
              resource: {
                buffer:
                  seedViewId !== undefined
                    ? (resources.get(seedViewId) as GPUBuffer)
                    : runtime.dummySeedViewBuffer
              }
            },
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
            }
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
    preparePass.read(input.seed);
    preparePass.read(uniformsId);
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
    if (hasReceiver) {
      preparePass.read(input.transparentReceiver!);
    }
    if (hasTransparency) {
      preparePass.read(input.transparencyMask!);
    }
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

    let writtenHistory = -1;
    const accumPass = graph.add(
      "Temporal/NativeTSR accumulate",
      { input, runtimeRef },
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const runtime = data.runtimeRef.runtime;
        const colorRes = resources.get(data.input.color) as GPUTexture & { gpu_texture?: GPUTexture };
        runtime.lastInputTex = colorRes?.gpu_texture ?? colorRes ?? null;
        // Capture-only (plan V2 §2.2 step 3): copy the real reconstruction input before the transient aliases.
        if (captureTapArmed("taa.input")) recordCaptureTap(command, "taa.input", runtime.lastInputTex, runtime.pending?.frameIndex ?? -1);
        const group = runtime.bindGroups.create(runtime.device, {
          layout: runtime.tsrAccumulateLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(colorRes) },
            { binding: 1, resource: resolveTextureView(resources.get(previousHistory)) },
            { binding: 2, resource: resolveTextureView(resources.get(dilatedVelocityId)) },
            { binding: 3, resource: resolveTextureView(resources.get(tsrMetaId)) },
            { binding: 4, resource: runtime.sampler },
            { binding: 5, resource: { buffer: resources.get(uniformsId) as GPUBuffer } },
            { binding: 6, resource: { buffer: resources.get(data.input.preExposure) as GPUBuffer } },
            { binding: 7, resource: { buffer: resources.get(data.input.priorExposure) as GPUBuffer } },
            { binding: 8, resource: resolveTextureView(resources.get(writtenHistory)) }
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
    accumPass.read(uniformsId);
    accumPass.read(input.preExposure);
    accumPass.read(input.priorExposure);
    writtenHistory = accumPass.write(currentHistory);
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
    this.histories = this.checkpoint.histories;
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
      this.dummySeedViewBuffer,
      this.dummyRevsBuffer,
      this.dummySourceInstancesBuffer
    ] as const;
    for (const resource of permanents) {
      const handle = this.accountingHandles.get(resource);
      if (handle !== undefined) {
        this.accounting?.setRetired(handle, true);
      }
    }
    const permanentBytes =
      NATIVE_TAA_UNIFORM_BYTES +
      8 +
      NATIVE_TEMPORAL_SEED_VIEW_BYTES +
      16 +
      GPU_INSTANCE_RECORD_STRIDE;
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
