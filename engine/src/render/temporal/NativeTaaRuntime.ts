import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import {
  NATIVE_TEMPORAL_HASHED_COVERAGE_BIT,
  TEMPORAL_SEED_CODEC_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { fsr3JitterPhaseCount } from "../TemporalJitterController.js";
import type { NativeTemporalSeed, NativeTemporalSeedGraphBinder } from "./NativeTemporalSeed.js";

export const NATIVE_TAA_UNIFORM_BYTES = 64;

export interface NativeTaaFrameInput {
  readonly width: number;
  readonly height: number;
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
  readonly reactiveMask?: ResourceId | null;
  readonly transparencyMask?: ResourceId | null;
  readonly transparentReceiver?: ResourceId;
  readonly preExposure: ResourceId;
  readonly priorExposure: ResourceId;
  readonly width: number;
  readonly height: number;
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
  readonly size: readonly [number, number];
  readonly index: 0 | 1;
  readonly generation: number;
  readonly frameIndex: number;
  readonly jitter: readonly [number, number];
  readonly valid: boolean;
}

// Single-pass 1:1 native-scale temporal anti-aliasing (V6 Module M1).
// Combines 10x10 workgroup shared-memory neighborhood preload (reference: Wicked Engine
// temporalaaCS.hlsl), 5-tap Jimenez Catmull-Rom bicubic history + reversible max3 Karis
// YCoCg ray-box clipping + Lottes anti-flicker modulation (reference: Google Filament
// taa.mat), and EEngine 128-bit identity disocclusion + foreground-shielded hashed
// foliage Bernoulli variance relaxation.
export const NATIVE_TAA_WGSL = /* wgsl */ `
${TEMPORAL_SEED_CODEC_WGSL}

struct NativeTaaUniforms {
  resolution: vec2u,
  inv_resolution: vec2f,
  jitter_offset: vec2f,
  jitter_delta_uv: vec2f,
  history_valid: u32,
  inline_classify: u32,
  has_transparent_receiver: u32,
  has_transparency_mask: u32,
  base_blend_alpha: f32,
  variance_gamma: f32,
  foliage_gamma_max: f32,
  reserved: f32,
}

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

const TILE_BORDER: i32 = 1;
const TILE_DIM: u32 = 10u;
const TILE_COUNT: u32 = 100u;
const FLAG_HASHED_ALPHA: u32 = 1u;
const FLAG_THRESHOLD_MASK: u32 = 2u;

var<workgroup> tile_ycocg_depth: array<vec4f, 100>;
var<workgroup> tile_flags: array<u32, 100>;

fn max3(v: vec3f) -> f32 {
  return max(v.x, max(v.y, v.z));
}

fn karis_tonemap(rgb: vec3f) -> vec3f {
  let clean = clamp(rgb, vec3f(0.0), vec3f(65504.0));
  return clean / (1.0 + max3(clean));
}

fn karis_untonemap(mapped: vec3f) -> vec3f {
  let clean = max(mapped, vec3f(0.0));
  return clean / max(1.0 / 65504.0, 1.0 - max3(clean));
}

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

fn lanczos2_approx(offset: f32) -> f32 {
  let x2 = clamp(offset * offset, 0.0, 4.0);
  var wa = x2 - 4.0;
  var wb = x2 * wa - wa;
  wa = wa * wa;
  wb = wb * wa;
  return wb * (1.0 / 64.0);
}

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

fn sample_history_catmull_rom(uv: vec2f) -> vec4f {
  let res = vec2f(params.resolution);
  let sample_pos = uv * res;
  let tex_pos1 = floor(sample_pos - vec2f(0.5)) + vec2f(0.5);
  let f = sample_pos - tex_pos1;
  let f2 = f * f;
  let f3 = f2 * f;

  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + vec2f(1.0);
  let w3 = 0.5 * (f3 - f2);
  let w2 = vec2f(1.0) - w0 - w1 - w3;
  let w12 = max(w1 + w2, vec2f(1e-6));

  let tex_pos0 = (tex_pos1 - vec2f(1.0)) * params.inv_resolution;
  let tex_pos3 = (tex_pos1 + vec2f(2.0)) * params.inv_resolution;
  let tex_pos12 = (tex_pos1 + w2 / w12) * params.inv_resolution;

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

  let weight_sum = max(k0 + k1 + k2 + k3 + k4, 1e-6);
  let raw = (k0 * s0 + k1 * s1 + k2 * s2 + k3 * s3 + k4 * s4) / weight_sum;
  let ring_min = min(min(min(s0, s1), min(s2, s3)), s4);
  let ring_max = max(max(max(s0, s1), max(s2, s3)), s4);
  return clamp(raw, ring_min, ring_max);
}

fn clamp_pixel(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(params.resolution) - vec2i(1));
}

fn inside_unit_uv(uv: vec2f) -> bool {
  return all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0));
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  let tile_origin = vec2i(group_id.xy * 8u) - vec2i(TILE_BORDER);
  for (var idx = local_index; idx < TILE_COUNT; idx += 64u) {
    let offset = vec2i(i32(idx % TILE_DIM), i32(idx / TILE_DIM));
    let sample_coord = clamp_pixel(tile_origin + offset);
    let raw_hdr = textureLoad(input_color, sample_coord, 0).rgb;
    let safe_hdr = select(vec3f(0.0), clamp(raw_hdr, vec3f(0.0), vec3f(65504.0)), all(abs(raw_hdr) <= vec3f(3.402823e38)));
    let ycocg = rgb_to_ycocg(karis_tonemap(safe_hdr));
    let depth = textureLoad(input_depth, sample_coord, 0);
    let facts = textureLoad(response_or_mask, sample_coord, 0);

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

    tile_ycocg_depth[idx] = vec4f(ycocg, depth);
    tile_flags[idx] = flags;
  }
  workgroupBarrier();

  if (any(global_id.xy >= params.resolution)) {
    return;
  }

  let pixel = vec2i(global_id.xy);
  let uv = (vec2f(global_id.xy) + vec2f(0.5)) * params.inv_resolution;
  let local_center = vec2i(local_id.xy) + vec2i(TILE_BORDER);
  let center_idx = u32(local_center.y) * TILE_DIM + u32(local_center.x);
  let center_sample = tile_ycocg_depth[center_idx];
  let center_ycocg = center_sample.xyz;
  let center_depth = center_sample.w;

  // Neighborhood moments, cross/full bounding boxes, reverse-Z closest depth dilation,
  // and foreground-shielded hashed-alpha coverage count from shared memory.
  var box5_min = center_ycocg;
  var box5_max = center_ycocg;
  var box9_min = center_ycocg;
  var box9_max = center_ycocg;
  var moment1 = vec3f(0.0);
  var moment2 = vec3f(0.0);
  var nearest_depth = center_depth;
  var nearest_offset = vec2i(0);
  var hashed_count = 0u;
  var nearest_leaf_depth = 0.0;

  let wx0 = lanczos2_approx(-1.0 - params.jitter_offset.x);
  let wx1 = lanczos2_approx(0.0 - params.jitter_offset.x);
  let wx2 = lanczos2_approx(1.0 - params.jitter_offset.x);
  let wy0 = lanczos2_approx(-1.0 - params.jitter_offset.y);
  let wy1 = lanczos2_approx(0.0 - params.jitter_offset.y);
  let wy2 = lanczos2_approx(1.0 - params.jitter_offset.y);
  let weights_x = array<f32, 3>(wx0, wx1, wx2);
  let weights_y = array<f32, 3>(wy0, wy1, wy2);

  var filtered_accum = vec3f(0.0);
  var filter_weight_sum = 0.0;

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let tile_coord = local_center + vec2i(dx, dy);
      let tile_slot = u32(tile_coord.y) * TILE_DIM + u32(tile_coord.x);
      let neighbor = tile_ycocg_depth[tile_slot];
      let sample_ycocg = neighbor.xyz;
      let sample_depth = neighbor.w;
      let sample_flags = tile_flags[tile_slot];

      box9_min = min(box9_min, sample_ycocg);
      box9_max = max(box9_max, sample_ycocg);
      if (dx == 0 || dy == 0) {
        box5_min = min(box5_min, sample_ycocg);
        box5_max = max(box5_max, sample_ycocg);
      }
      moment1 += sample_ycocg;
      moment2 += sample_ycocg * sample_ycocg;

      if (sample_depth > nearest_depth) {
        nearest_depth = sample_depth;
        nearest_offset = vec2i(dx, dy);
      }
      if ((sample_flags & FLAG_HASHED_ALPHA) != 0u) {
        hashed_count += 1u;
        nearest_leaf_depth = max(nearest_leaf_depth, sample_depth);
      }

      let w = weights_x[dx + 1] * weights_y[dy + 1];
      filtered_accum += sample_ycocg * w;
      filter_weight_sum += w;
    }
  }

  var filtered_ycocg = center_ycocg;
  if (abs(filter_weight_sum) > 1e-5) {
    filtered_ycocg = clamp(filtered_accum / filter_weight_sum, box9_min, box9_max);
  }

  let center_seed = unpack_temporal_seed(textureLoad(temporal_seed, pixel, 0).xy);
  var dilated_motion = center_seed.motion;
  if (any(nearest_offset != vec2i(0))) {
    dilated_motion = unpack_temporal_seed(
      textureLoad(temporal_seed, clamp_pixel(pixel + nearest_offset), 0).xy
    ).motion;
  }

  let center_facts = textureLoad(response_or_mask, pixel, 0);
  let center_motion_valid = center_facts.y > 0.5;
  var motion_valid = center_motion_valid;
  var reactive = clamp(center_facts.x, 0.0, 1.0);
  var hard_invalid = !motion_valid;
  var oit_overlay = false;

  if (params.has_transparent_receiver != 0u) {
    let foreground = textureLoad(transparent_receiver, pixel, 0);
    // Only let substantially opaque transparent layers (>= 0.5 coverage) take over primary
    // motion; thin glass/windows must preserve the background opaque surface's motion vector.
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

  // Mixed stochastic hashed-alpha footprint: exempted from sky/leaf alternating
  // identity disocclusion, but strictly gated off when occluded by closer geometry
  // or overlaid by OIT transparency.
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

  // previous_history lives on the unjittered output pixel grid. Compute unjittered motion
  // BEFORE checking motion_speed_px so static subpixel jitter never trips disocclusion_activity.
  let unjittered_motion = select(vec2f(0.0), dilated_motion - params.jitter_delta_uv, motion_valid);
  let center_unjittered_motion = select(vec2f(0.0), center_seed.motion - params.jitter_delta_uv, center_motion_valid);
  let motion_speed_px = length(unjittered_motion * vec2f(params.resolution));
  var disocclusion_activity = 0.0;
  if (params.inline_classify != 0u) {
    let curr_id = textureLoad(current_identity, pixel, 0);
    if ((tile_flags[center_idx] & FLAG_THRESHOLD_MASK) != 0u) {
      let cross = array<vec2i, 4>(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
      for (var i = 0u; i < 4u; i++) {
        let neighbor_id = textureLoad(current_identity, clamp_pixel(pixel + cross[i]), 0);
        if (neighbor_id.x != curr_id.x) {
          reactive = max(reactive, 0.15);
        }
      }
    }
    if (motion_valid && params.history_valid != 0u) {
      // previous_identity lives on the previous frame's jittered raster grid.
      let id_prev_uv = uv - center_seed.motion;
      if (!inside_unit_uv(id_prev_uv)) {
        hard_invalid = true;
      } else {
        let id_coord = id_prev_uv * vec2f(params.resolution) - vec2f(0.5);
        let id_base = vec2i(floor(id_coord));
        var any_instance_match = false;
        var revision_mutated = false;
        for (var tap = 0u; tap < 4u; tap++) {
          let tap_coord = clamp_pixel(id_base + vec2i(i32(tap & 1u), i32(tap >> 1u)));
          let prev_id = textureLoad(previous_identity, tap_coord, 0);
          if (prev_id.x == curr_id.x) {
            any_instance_match = true;
            if (prev_id.y != curr_id.y || (prev_id.w == curr_id.w && prev_id.z != curr_id.z)) {
              revision_mutated = true;
            }
          }
        }
        if (revision_mutated) {
          hard_invalid = true;
        } else if (!any_instance_match && foliage_bernoulli <= 0.0 && motion_speed_px > 0.05) {
          disocclusion_activity = clamp(motion_speed_px, 0.5, 1.0);
        }
      }
    }
  } else {
    if (center_facts.z > 0.5) {
      hard_invalid = true;
    } else {
      let mask_bits = u32(round(center_facts.w * 255.0));
      if ((mask_bits & 1u) != 0u && foliage_bernoulli <= 0.0 && motion_speed_px > 0.05) {
        disocclusion_activity = clamp(motion_speed_px, 0.5, 1.0);
      }
    }
  }

  let history_uv = uv - unjittered_motion;

  if (params.history_valid == 0u || hard_invalid || !inside_unit_uv(history_uv)) {
    let reset_rgb = clamp(karis_untonemap(ycocg_to_rgb(filtered_ycocg)), vec3f(0.0), vec3f(65504.0));
    textureStore(output_history, pixel, vec4f(reset_rgb, 1.0 / 32.0));
    return;
  }

  let cur_exp = pre_exposure[0];
  let pri_exp = prior_exposure[0];
  let exp_valid = cur_exp > 0.0 && pri_exp > 0.0 && cur_exp < 1e6 && pri_exp < 1e6;
  let delta_pre_exposure = select(1.0, clamp(cur_exp / pri_exp, 1e-4, 1e4), exp_valid);
  let history_sample = sample_history_catmull_rom(history_uv);
  let history_hdr = max(history_sample.rgb, vec3f(0.0)) * delta_pre_exposure;
  let history_ycocg = rgb_to_ycocg(karis_tonemap(history_hdr));
  let prev_samples = clamp(history_sample.a, 0.0, 1.0) * 32.0;

  let mean9 = moment1 * (1.0 / 9.0);
  let variance9 = abs(moment2 * (1.0 / 9.0) - mean9 * mean9);
  let sigma9 = sqrt(variance9);

  // Foreground/background velocity divergence tightens variance clipping across
  // intra-instance self-disocclusion silhouettes without requiring atomic depth.
  // Compare unjittered motions so static invalid-neighbor jitter never triggers false divergence.
  let motion_divergence = clamp(
    length((unjittered_motion - center_unjittered_motion) * vec2f(params.resolution)) * 0.5,
    0.0,
    1.0
  );
  let activity = max(max(reactive, transparency), max(motion_divergence, disocclusion_activity));
  // UE5 TSR / FSR3 static convergence lock: once a stationary pixel has accumulated enough
  // jittered subpixel samples with zero motion/reactivity, relax variance clipping toward box9
  // and lower the blend floor so thin 1px geometry (trusses, cables) stops oscillating.
  let static_lock =
    (1.0 - smoothstep(0.02, 0.25, motion_speed_px)) *
    (1.0 - activity) *
    smoothstep(4.0, 14.0, prev_samples);
  let base_gamma = mix(mix(params.variance_gamma, 2.25, static_lock), 0.75, activity);
  let gamma = mix(base_gamma, params.foliage_gamma_max, foliage_bernoulli);

  let hull_blend = max(foliage_bernoulli, static_lock);
  let hull_min = mix(mix(box5_min, box9_min, 0.5), box9_min, hull_blend);
  let hull_max = mix(mix(box5_max, box9_max, 0.5), box9_max, hull_blend);
  let clip_min = max(hull_min, mean9 - gamma * sigma9);
  let clip_max = min(hull_max, mean9 + gamma * sigma9);
  let safe_min = min(clip_min, clip_max);
  let safe_max = max(clip_min, clip_max);

  let clipped_history = clip_ycocg_to_box(safe_min, safe_max, filtered_ycocg, history_ycocg);

  let effective_prev = prev_samples * (1.0 - 0.85 * activity);
  let curr_samples = clamp(effective_prev + 1.0, 1.0, 32.0);
  let static_floor = mix(params.base_blend_alpha, 0.02, static_lock);
  let target_floor = mix(static_floor, 0.055, foliage_bernoulli);
  var alpha = clamp(max(target_floor, 1.0 / curr_samples), 0.02, 1.0);
  alpha = max(alpha, max(reactive, transparency) * 0.65);

  // Lottes luminance contrast damping suppresses subpixel specular & thin-edge shimmer.
  let luma_curr = max(filtered_ycocg.x, 0.0);
  let luma_hist = max(clipped_history.x, 0.0);
  let luma_diff = 1.0 - abs(luma_curr - luma_hist) / (0.002 + max(luma_curr, luma_hist));
  let flicker_weight = mix(luma_diff * luma_diff, 1.0, activity);
  let min_alpha = mix(0.035, 0.008, static_lock);
  alpha = clamp(alpha * flicker_weight, min_alpha, 1.0);

  let resolved_ycocg = mix(clipped_history, filtered_ycocg, alpha);
  let resolved_rgb = clamp(karis_untonemap(ycocg_to_rgb(resolved_ycocg)), vec3f(0.0), vec3f(65504.0));
  textureStore(output_history, pixel, vec4f(resolved_rgb, curr_samples / 32.0));
}
`;

export class NativeTaaRuntime {
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedComputePipeline;
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly sampler: GPUSampler;
  private readonly uniforms: GPUBuffer;
  private readonly dummyFloatTexture: GPUTexture;
  private readonly dummyUintTexture: GPUTexture;
  private readonly dummyFloatView: GPUTextureView;
  private readonly dummyUintView: GPUTextureView;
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
  } | null = null;
  private size: readonly [number, number] = [0, 0];
  private index: 0 | 1 = 0;
  private generationValue = 0;
  private frameIndex = -1;
  private previousJitter: readonly [number, number] = [0, 0];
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
          }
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
        format: "rgba32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      created.push(this.dummyUintTexture);
      this.dummyFloatView = this.dummyFloatTexture.createView();
      this.dummyUintView = this.dummyUintTexture.createView();

      this.track(this.uniforms, "buffer", NATIVE_TAA_UNIFORM_BYTES);
      this.track(this.dummyFloatTexture, "texture", 4);
      this.track(this.dummyUintTexture, "texture", 16);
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

  async preparePipelines(): Promise<void> {
    await this.pipeline.prepare();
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

  canRetainHistory(width: number, height: number): boolean {
    return (
      this.histories !== null &&
      this.histories.width === width &&
      this.histories.height === height &&
      this.historyValid
    );
  }

  assertPreparedFrame(width: number, height: number): void {
    if (
      this.pending === null ||
      this.histories === null ||
      this.size[0] !== width ||
      this.size[1] !== height
    ) {
      throw new Error("NativeTaa prepared frame does not match the Frame Program domain");
    }
    if (this.histories.color[0] === this.histories.color[1]) {
      throw new Error("NativeTaa read/write color history aliases");
    }
    for (const texture of this.histories.color) {
      if (texture.width !== width || texture.height !== height || texture.format !== "rgba16float") {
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
    for (const dimension of [frame.width, frame.height]) {
      if (
        !Number.isSafeInteger(dimension) ||
        dimension < 1 ||
        dimension > this.device.limits.maxTextureDimension2D ||
        Math.ceil(dimension / 8) > this.device.limits.maxComputeWorkgroupsPerDimension
      ) {
        throw new RangeError("NativeTaa dimensions exceed the negotiated WebGPU limits");
      }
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

    const extentChanged =
      this.histories === null ||
      this.histories.width !== frame.width ||
      this.histories.height !== frame.height;
    const historyValid = !extentChanged && !frame.reset && this.historyValid && this.frameIndex >= 0;

    if (extentChanged) {
      this.allocate(frame.width, frame.height);
    } else {
      this.size = [frame.width, frame.height];
    }

    if (frame.historyReadIndex !== undefined) {
      if (historyValid && this.index !== frame.historyReadIndex) {
        throw new Error("NativeTaa color history role differs from TemporalFabric");
      }
      this.index = frame.historyReadIndex;
    }

    const jitter: readonly [number, number] = [frame.jitter[0], frame.jitter[1]];
    const previousJitter = historyValid ? this.previousJitter : jitter;
    const nextFrameIndex = historyValid ? this.frameIndex + 1 : 0;

    this.uniformU32[0] = frame.width >>> 0;
    this.uniformU32[1] = frame.height >>> 0;
    this.uniformF32[2] = 1.0 / frame.width;
    this.uniformF32[3] = 1.0 / frame.height;
    this.uniformF32[4] = jitter[0];
    this.uniformF32[5] = jitter[1];
    this.uniformF32[6] = (jitter[0] - previousJitter[0]) / frame.width;
    this.uniformF32[7] = (jitter[1] - previousJitter[1]) / frame.height;
    this.uniformU32[8] = historyValid ? 1 : 0;
    this.uniformU32[9] = frame.inlineClassify ? 1 : 0;
    this.uniformU32[10] = frame.hasTransparentReceiver ? 1 : 0;
    this.uniformU32[11] = frame.hasTransparencyMask ? 1 : 0;
    this.uniformF32[12] = 0.08;
    this.uniformF32[13] = 1.25;
    this.uniformF32[14] = 2.5;
    this.uniformF32[15] = 0.0;

    command.writeBuffer(this.uniforms, 0, this.uniformScratch, 0, NATIVE_TAA_UNIFORM_BYTES);
    this.pending = {
      jitter,
      frameIndex: nextFrameIndex,
      inlineClassify: frame.inlineClassify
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

    let previousIdentityId = input.previousIdentity;
    if (input.inlineClassify && previousIdentityId === undefined) {
      if (!input.temporalSeed) {
        throw new Error("NativeTaa inline classification requires the prepared NativeTemporalSeed owner");
      }
      const seedBinder = input.bindSeed ?? ((_name, resolve) => resolve(input.temporalSeed!));
      previousIdentityId = graph.import_resource(
        "Temporal/previous identity",
        { kind: "imported", domain: "internal-full" },
        seedBinder("previous-identity", (owner) => owner.frame.previousIdentity)
      );
    }

    const runtimeRef = bind("runtime", (runtime) => ({ runtime }));
    const seedRef = input.temporalSeed
      ? (input.bindSeed ?? ((_name, resolve) => resolve(input.temporalSeed!)))(
          "inline-seed-owner",
          (owner) => ({ owner })
        )
      : undefined;

    let writtenHistory = -1;
    const pass = graph.add(
      "Temporal/NativeTaa reconstruct",
      { input, runtimeRef, seedRef },
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const runtime = data.runtimeRef.runtime;
        const factsId = data.input.inlineClassify ? data.input.response! : data.input.reactiveMask!;
        const group = runtime.bindGroups.create(runtime.device, {
          layout: runtime.layout,
          entries: [
            { binding: 0, resource: resolveTextureView(resources.get(data.input.color)) },
            { binding: 1, resource: resolveTextureView(resources.get(data.input.depth)) },
            { binding: 2, resource: resolveTextureView(resources.get(previousHistory)) },
            { binding: 3, resource: resolveTextureView(resources.get(data.input.seed)) },
            { binding: 4, resource: resolveTextureView(resources.get(factsId)) },
            {
              binding: 5,
              resource:
                data.input.inlineClassify && data.input.identity !== undefined
                  ? resolveTextureView(resources.get(data.input.identity))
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
            { binding: 13, resource: resolveTextureView(resources.get(writtenHistory)) }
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
    if (input.inlineClassify) {
      if (input.response === undefined || input.identity === undefined || previousIdentityId === undefined) {
        throw new Error("NativeTaa inline classification requires response, identity and previousIdentity");
      }
      pass.read(input.response);
      pass.read(input.identity);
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

  commit(fence: Promise<void> = Promise.resolve()): void {
    if (this.pending === null || this.checkpoint === null) {
      throw new Error("NativeTaa commit requires a prepared frame");
    }
    if (this.checkpoint.histories !== null && this.checkpoint.histories !== this.histories) {
      this.retire(this.checkpoint.histories, this.lastFence);
    }
    this.previousJitter = this.pending.jitter;
    this.frameIndex = this.pending.frameIndex;
    this.index = this.writeIndex;
    this.historyValid = true;
    this.lastFence = fence;
    this.pending = null;
    this.checkpoint = null;
  }

  abort(): void {
    if (this.checkpoint === null) {
      this.pending = null;
      return;
    }
    if (this.histories !== null && this.histories !== this.checkpoint.histories) {
      this.retire(this.histories, null);
    }
    this.histories = this.checkpoint.histories;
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
  }

  releaseHistory(): void {
    this.abort();
    if (this.histories !== null) {
      this.retire(this.histories, this.lastFence);
      this.histories = null;
    }
    this.size = [0, 0];
    this.index = 0;
    this.frameIndex = -1;
    this.previousJitter = [0, 0];
    this.historyValid = false;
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

  jitterEvidence() {
    if (this.size[0] <= 0) {
      return null;
    }
    const phaseCount = fsr3JitterPhaseCount(this.size[0], this.size[0]);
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
    const permanents = [this.uniforms, this.dummyFloatTexture, this.dummyUintTexture] as const;
    for (const resource of permanents) {
      const handle = this.accountingHandles.get(resource);
      if (handle !== undefined) {
        this.accounting?.setRetired(handle, true);
      }
    }
    const permanentBytes = NATIVE_TAA_UNIFORM_BYTES + 20;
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
