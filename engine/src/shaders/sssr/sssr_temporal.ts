import { SSSR_FRAME_WGSL, SSSR_MATH_WGSL } from "./sssr_common.js";
import { SSSR_INDIRECT_LAYOUT_WGSL } from "../../render/reflections/SssrAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import {
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../../gpu/FinalPixelAbi.js";

/**
 * Pass Scope 2 (`Refl/Denoise`): Fused Spatio-Temporal Denoiser, dispatched sparsely over `active_tiles`.
 * Replaces BOTH retired `sssr_temporal` AND `sssr_spatial` (deletes `set.temporal` -3.96 MiB):
 *   - Stage 1 (`10x10` LDS = 2,400 B <= 16 KiB Core): Roughness-adaptive 3x3 bilateral pre-filter on
 *     current-frame `raw` ONLY (bypassed when r < 0.08 so mirrors stay razor-sharp; ramps over [0.08, 0.25])
 *     + rough firefly clamp + identity/normal-matched neighborhood (mean, sigma). Zero multi-frame spatial blur!
 *   - Stage 2: FFX dual-motion (surface + virtual parallax) reprojection with lossless 128-bit `r32uint+revTable`
 *     identity & exact lobe match, writing directly to single-lobe `history_radiance[cur]` & `history_statistics[cur]`.
 */
export const SSSR_TEMPORAL_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(2) var<storage, read> previous_exposure: array<f32>;
@group(0) @binding(3) var<storage, read> work_surface: array<SssrWorkSurface>;
@group(0) @binding(4) var work_identity: texture_2d<u32>;
@group(0) @binding(5) var previous_identity: texture_2d<u32>;

@group(1) @binding(0) var raw: texture_2d<f32>;
@group(1) @binding(1) var history_signal: texture_2d<f32>;
@group(1) @binding(2) var history_statistics: texture_2d<f32>;
@group(1) @binding(3) var<storage, read> history_surface: array<SssrWorkSurface>;
@group(1) @binding(4) var ray_length: texture_2d<f32>;
@group(1) @binding(5) var temporal_seed: texture_2d<u32>;
@group(1) @binding(6) var out_radiance: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var out_statistics: texture_storage_2d<rgba16float, write>;
@group(1) @binding(8) var<storage, read_write> debug_values: array<f32>;
@group(1) @binding(9) var<storage, read> active_tiles: array<u32>;
@group(1) @binding(10) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(11) var<uniform> seed_view: NativeTemporalSeedView;
@group(1) @binding(12) var<storage, read> instance_revs: array<vec4u>;
@group(1) @binding(13) var<storage, read> source_instances: array<EEngineInstanceRecord>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

// 10x10 halo: 100 * (16 + 8) = 2,400 B LDS (<= 16,384 B WebGPU Core).
var<workgroup> halo_raw: array<vec4f, 100>;
var<workgroup> halo_surf: array<vec2u, 100>; // x = packed_normal, y = packed_meta

struct Candidate {
  color: vec3f,
  statistics: vec4f,
  weight: f32,
  confidence: f32,
}

fn sssr_work_identity(surface: SssrWorkSurface) -> u32 {
  return textureLoad(work_identity, vec2i(sssr_work_pixel(surface)), 0).x;
}

fn candidate(
  uv: vec2f,
  curr_id: u32,
  curr_full: vec4u,
  curr_normal: vec3f,
  curr_alpha: f32,
  curr_lobe: u32,
  expected_depth: f32
) -> Candidate {
  var result: Candidate;
  if (!sssr_inside(uv)) {
    return result;
  }
  let coordinate = uv * vec2f(frame.dimensions.xy) / f32(frame.work.z) - vec2f(0.5);
  let lower = vec2i(floor(coordinate));
  let exp_ratio = current_exposure[0] / max(previous_exposure[0], 1e-20);
  for (var tap = 0u; tap < 4u; tap++) {
    let pixel = lower + vec2i(i32(tap & 1u), i32(tap >> 1u));
    if (any(pixel < vec2i(0)) || any(pixel >= vec2i(frame.work.xy))) {
      continue;
    }
    let old = history_surface[sssr_work_index(vec2u(pixel))];
    if (!sssr_work_eligible(old) || old.z <= 0.0 || sssr_work_lobe(old) != curr_lobe) {
      continue;
    }
    let old_full_px = sssr_work_pixel(old);
    let prev_id = textureLoad(previous_identity, vec2i(old_full_px), 0).x;
    if (prev_id != curr_id) {
      continue;
    }
    let prev_full = temporal_identity_expand(prev_id, seed_view.rev_control.y, seed_view.rev_control.z);
    if (any(prev_full != curr_full)) {
      continue;
    }
    let old_depth = sssr_linear_depth(sssr_uv(vec2i(old_full_px)), old.z, frame.previous_inv_projection);
    let relative_error = abs(old_depth - expected_depth) / max(expected_depth, 1e-5);
    let similarity = dot(sssr_work_normal(old), curr_normal);
    if (relative_error > 0.03 || similarity < 0.9 || abs(sssr_work_alpha(old) - curr_alpha) > 0.1) {
      continue;
    }
    let signal = textureLoad(history_signal, pixel, 0);
    let color = signal.rgb * exp_ratio;
    if (!sssr_finite3(color) || any(abs(color) > vec3f(65504.0))) {
      continue;
    }
    let previous_center = vec2f(old_full_px) + vec2f(0.5);
    let footprint = max(vec2f(0.0), vec2f(1.0) - abs(previous_center - uv * vec2f(frame.dimensions.xy)) / f32(frame.work.z));
    let weight = footprint.x * footprint.y * exp(-relative_error * 80.0) * pow(max(similarity, 0.0), 16.0);
    result.color += color * weight;
    result.confidence += saturate(signal.a) * weight;
    result.statistics += textureLoad(history_statistics, pixel, 0) * weight;
    result.weight += weight;
  }
  if (result.weight > 0.0) {
    result.color /= result.weight;
    result.confidence /= result.weight;
    result.statistics /= result.weight;
  }
  return result;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile_idx = group.y * groups.x + group.x;
  if (tile_idx >= work_args.active_tile_count) {
    return;
  }
  let packed_tile = active_tiles[tile_idx];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let work_xy = tile_xy * 8u + local_id.xy;
  let valid = all(work_xy < frame.work.xy);
  let pixel = vec2i(work_xy);
  let index = select(0u, sssr_work_index(work_xy), valid);

  let origin = vec2i(tile_xy * 8u) - vec2i(1);
  for (var halo_index = lane; halo_index < 100u; halo_index += 64u) {
    let hp = sssr_work_clamp(origin + vec2i(i32(halo_index % 10u), i32(halo_index / 10u)));
    halo_raw[halo_index] = textureLoad(raw, hp, 0);
    let hs = work_surface[sssr_work_index(vec2u(hp))];
    halo_surf[halo_index] = vec2u(hs.packed_normal, hs.packed_meta);
  }
  workgroupBarrier();
  if (!valid) {
    return;
  }

  let surface = work_surface[index];
  let current = halo_raw[(local_id.y + 1u) * 10u + local_id.x + 1u];
  var result = current.rgb;
  var confidence = saturate(current.a);
  var stats = vec4f(0.0);
  var accepted = false;
  var reason = 1u;

  if (sssr_work_eligible(surface)) {
    let curr_normal = sssr_work_normal(surface);
    let curr_alpha = sssr_work_alpha(surface);
    let curr_lobe = sssr_work_lobe(surface);
    let curr_id = sssr_work_identity(surface);
    let exp_cur = current_exposure[0];

    var other_mean = vec3f(0.0);
    var other_second = vec3f(0.0);
    var other_total = 0.0;
    var filt_rgb = current.rgb;
    var filt_conf = confidence;
    var filt_w = 1.0;

    // Stage 1: Single 3x3 LDS pass computes both neighborhood moments AND roughness-adaptive pre-temporal bilateral filter.
    for (var y = 0u; y < 3u; y++) {
      for (var x = 0u; x < 3u; x++) {
        if (x == 1u && y == 1u) {
          continue;
        }
        let h_idx = (local_id.y + y) * 10u + local_id.x + x;
        let hs = halo_surf[h_idx];
        if ((hs.y & 0x40000u) == 0u || ((hs.y >> 16u) & 1u) != curr_lobe) {
          continue;
        }
        let n_dot = dot(deferred_oct_decode(unpack2x16snorm(hs.x)), curr_normal);
        let a_diff = abs(unpack2x16float(hs.y & 0xffffu).x - curr_alpha);
        if (n_dot > 0.9 && a_diff <= 0.12) {
          let nbr_val = halo_raw[h_idx];
          other_mean += nbr_val.rgb;
          other_second += nbr_val.rgb * nbr_val.rgb;
          other_total += 1.0;
          let k_spat = select(0.25, 0.50, x == 1u || y == 1u);
          let bw = k_spat * pow(max(n_dot, 0.0), 16.0) * exp(-a_diff * 14.0);
          filt_rgb += nbr_val.rgb * bw;
          filt_conf += saturate(nbr_val.a) * bw;
          filt_w += bw;
        }
      }
    }

    // Rough-surface firefly clamp (r >= 0.25 -> alpha >= 0.0625), leaving smooth mirrors untouched.
    var cur_rgb = current.rgb;
    let rough_clamp = smoothstep(0.0625, 0.16, curr_alpha);
    if (rough_clamp > 0.0 && other_total >= 3.0) {
      let nbr_mean = other_mean / other_total;
      let nbr_dev = sqrt(max(other_second / other_total - nbr_mean * nbr_mean, vec3f(0.0)));
      let cur_luma = sssr_luma(cur_rgb, exp_cur);
      let nbr_luma = sssr_luma(nbr_mean, exp_cur);
      let nbr_dev_luma = sssr_luma(nbr_dev, exp_cur);
      let firefly_cap = max(nbr_luma + 3.0 * nbr_dev_luma, nbr_luma * 4.0) + 0.0002 * exp_cur;
      if (cur_luma > firefly_cap) {
        cur_rgb *= mix(1.0, firefly_cap / max(cur_luma, 1e-10), rough_clamp);
      }
    }

    // Roughness-adaptive pre-temporal spatial blend: 0.0 for r < 0.08 (alpha < 0.0064 -> razor-sharp mirrors!),
    // ramps smoothly across r in [0.08, 0.25] so disoccluded rough tiles heal on frame 1 with 0 multi-frame blur.
    let spatial_w = smoothstep(0.0064, 0.0625, curr_alpha) * 0.80;
    if (spatial_w > 1e-3 && filt_w > 1.0) {
      let inv_fw = 1.0 / filt_w;
      cur_rgb = mix(cur_rgb, filt_rgb * inv_fw, spatial_w);
      confidence = mix(confidence, filt_conf * inv_fw, spatial_w);
    }

    result = cur_rgb;
    let total = other_total + 1.0;
    let mean = (other_mean + cur_rgb) / total;
    let second = other_second + cur_rgb * cur_rgb;
    let deviation = sqrt(max(second / total - mean * mean, vec3f(0.0)));

    let full_pixel = vec2i(sssr_work_pixel(surface));
    let uv = sssr_uv(full_pixel);
    let reproj = temporal_reproject_pixel(vec2u(full_pixel), surface.z, curr_id);
    let motion_valid = sssr_work_motion_valid(surface);
    let disoccluded = !motion_valid || !reproj.valid;
    let luminance = sssr_luma(cur_rgb, exp_cur);
    let moment = luminance / (1.0 + luminance);
    stats = vec4f(1.0, 1.0, moment, moment * moment);
    reason = select(2u, 3u, !motion_valid);

    // Stage 2: FFX Dual-Motion Temporal Accumulation (surface + virtual hit parallax).
    if (frame.state.z != 0u && !disoccluded) {
      let curr_full = temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z);
      let expected_depth = reproj.expected_depth;
      let surface_uv = uv - reproj.motion;
      let surface_history = candidate(surface_uv, curr_id, curr_full, curr_normal, curr_alpha, curr_lobe, expected_depth);
      var hit_history: Candidate;
      let distance = textureLoad(ray_length, pixel, 0).x;
      if (distance >= 0.0) {
        var view_ray = sssr_unproject(vec3f(uv, surface.z), frame.inv_projection);
        let length_surface = length(view_ray);
        view_ray *= (length_surface + distance) / max(length_surface, 1e-20);
        let virtual_world = (frame.inv_view * vec4f(view_ray, 1.0)).xyz;
        let hit_uv = sssr_project(virtual_world, frame.previous_view_projection).xy;
        hit_history = candidate(hit_uv, curr_id, curr_full, curr_normal, curr_alpha, curr_lobe, expected_depth);
      }
      var selected = surface_history;
      reason = 6u;
      if (hit_history.weight > 0.1 && (surface_history.weight <= 0.1 ||
          length(hit_history.color - mean) < length(surface_history.color - mean))) {
        selected = hit_history;
        reason = 7u;
      }
      accepted = selected.weight > 0.1;
      if (accepted) {
        let max_hist = mix(32.0, 12.0, smoothstep(0.0225, 0.16, curr_alpha));
        let count = min(selected.statistics.y + 1.0, max_hist);
        let history_weight = min(1.0 - 1.0 / count, 0.8 + 0.18 * frame.settings.z);
        let sigma_mult = mix(1.5, 2.5, smoothstep(0.0225, 0.16, curr_alpha));
        let extent = sigma_mult * deviation + abs(mean) * 0.02 + vec3f(0.0001 * exp_cur);
        let clipped = clamp(selected.color, mean - extent, mean + extent);
        result = mix(cur_rgb, clipped, history_weight);
        confidence = mix(confidence, selected.confidence, history_weight);
        let moments = mix(vec2f(moment, moment * moment), selected.statistics.zw, history_weight);
        stats = vec4f(max(moments.y - moments.x * moments.x, 0.0), count, moments);
      } else {
        reason = 5u;
      }
    }
    if (frame.state.z == 0u) {
      reason = 1u;
    }
  }

  textureStore(out_radiance, pixel, vec4f(clamp(result, vec3f(-65504.0), vec3f(65504.0)), confidence));
  textureStore(out_statistics, pixel, stats);
  if (frame.state.w == 2u) {
    debug_values[index] = select(0.0, 1.0, accepted);
  } else if (frame.state.w == 4u) {
    debug_values[index] = f32(reason);
  }
}
`;
