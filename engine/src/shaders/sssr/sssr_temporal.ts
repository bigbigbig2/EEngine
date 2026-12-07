import { SSSR_TEMPORAL_COMMON_WGSL } from "./sssr_common.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import {
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../../gpu/FinalPixelAbi.js";

// V4 local fixed-cost temporal algorithm, dispatched sparsely over active 8x8 work tiles.
export const SSSR_TEMPORAL_WGSL = /* wgsl */ `
${SSSR_TEMPORAL_COMMON_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
@group(1) @binding(0) var raw: texture_2d<f32>;
@group(1) @binding(1) var history_signal: texture_2d<f32>;
@group(1) @binding(2) var history_statistics: texture_2d<f32>;
@group(1) @binding(3) var<storage, read> history_surface: array<SssrWorkSurface>;
@group(1) @binding(4) var ray_length: texture_2d<f32>;
@group(1) @binding(5) var temporal_seed: texture_2d<u32>;
@group(1) @binding(6) var temporal_response: texture_2d<f32>;
@group(1) @binding(7) var previous_identity: texture_2d<u32>;
@group(1) @binding(8) var temporal: texture_storage_2d<rgba16float, write>;
@group(1) @binding(9) var statistics: texture_storage_2d<rgba16float, write>;
@group(1) @binding(10) var<storage, read_write> debug_values: array<f32>;
@group(1) @binding(11) var<storage, read> active_tiles: array<u32>;
// Bound as uniform (128 B = 8xvec4u); word 31 (work_args_words[7].w) is SssrIndirectWork.active_tile_count.
@group(1) @binding(12) var<uniform> work_args_words: array<vec4u, 8>;
@group(1) @binding(13) var<uniform> seed_view: NativeTemporalSeedView;
@group(1) @binding(14) var<storage, read> instance_revs: array<vec4u>;
@group(1) @binding(15) var<storage, read> source_instances: array<EEngineInstanceRecord>;
${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}
var<workgroup> halo: array<vec4f, 100>;
struct Candidate {
  color: vec3f,
  statistics: vec4f,
  weight: f32,
  // Hit confidence carried with the premultiplied color (signal alpha).
  confidence: f32,
}
fn candidate(uv: vec2f, surface: SssrWorkSurface, curr_id: u32, curr_full: vec4u, guide: vec4f, expected_depth: f32) -> Candidate {
  var result: Candidate;
  if (!sssr_inside(uv)) {
    return result;
  }
  // Convert full-image UV to the fixed work grid (including odd final cells).
  let coordinate = uv * vec2f(frame.dimensions.xy) / f32(frame.work.z) - vec2f(0.5);
  let lower = vec2i(floor(coordinate));
  for (var tap = 0u; tap < 4u; tap++) {
    let pixel = lower + vec2i(i32(tap & 1u), i32(tap >> 1u));
    if (any(pixel < vec2i(0)) || any(pixel >= vec2i(frame.work.xy))) {
      continue;
    }
    let old = history_surface[sssr_work_index(vec2u(pixel))];
    let old_guide = sssr_work_guide(old);
    if (old.z <= 0.0 || old_guide.w < 0.0) {
      continue;
    }
    let prev_id = textureLoad(previous_identity, vec2i(sssr_work_pixel(old)), 0).x;
    if (prev_id != curr_id) {
      continue;
    }
    let prev_full = temporal_identity_expand(prev_id, seed_view.rev_control.y, seed_view.rev_control.z);
    if (any(prev_full != curr_full)) {
      continue;
    }
    let old_depth = sssr_linear_depth(sssr_uv(vec2i(sssr_work_pixel(old))), old.z, frame.previous_inv_projection);
    let relative_error = abs(old_depth - expected_depth) / max(expected_depth, 1e-5);
    let similarity = dot(sssr_normalize(old_guide.xyz), sssr_normalize(guide.xyz));
    if (relative_error > 0.03 || similarity < 0.9 || abs(old_guide.w - guide.w) > 0.1) {
      continue;
    }
    // Only qualified geometry may fetch expensive signal/statistics.
    let signal = textureLoad(history_signal, pixel, 0);
    let color = signal.rgb * (current_exposure[0] / previous_exposure[0]);
    if (!sssr_finite3(color) || any(abs(color) > vec3f(65504.0))) {
      continue;
    }
    let previous_center = vec2f(sssr_work_pixel(old)) + vec2f(0.5);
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
  let active_tile_count = work_args_words[7].w;
  if (tile_idx >= active_tile_count) {
    return;
  }
  let packed_tile = active_tiles[tile_idx];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let work_xy = tile_xy * 8u + local_id.xy;
  let valid = all(work_xy < frame.work.xy);
  let pixel = vec2i(work_xy);
  let index = sssr_work_index(work_xy);
  var surface: SssrWorkSurface;
  var guide = vec4f(0.0, 0.0, 0.0, -1.0);
  if (valid) {
    surface = work_surface[index];
    guide = sssr_work_guide(surface);
  }
  let origin = vec2i(tile_xy * 8u) - vec2i(1);
  for (var halo_index = lane; halo_index < 100u; halo_index += 64u) {
    halo[halo_index] = textureLoad(raw, sssr_work_clamp(origin + vec2i(i32(halo_index % 10u), i32(halo_index / 10u))), 0);
  }
  workgroupBarrier();
  if (!valid) {
    return;
  }
  let current = halo[(local_id.y + 1u) * 10u + local_id.x + 1u];
  var result = current.rgb;
  var confidence = saturate(current.a);
  var stats = vec4f(0.0);
  var accepted = false;
  var reason = 1u;
  if (guide.w >= 0.0) {
    let curr_id = sssr_work_identity(surface);
    var other_mean = vec3f(0.0);
    var other_second = vec3f(0.0);
    var other_total = 0.0;
    // Fixed 3x3 moments; incompatible surfaces never enlarge the color box.
    for (var y = 0u; y < 3u; y++) {
      for (var x = 0u; x < 3u; x++) {
        if (x == 1u && y == 1u) {
          continue;
        }
        let other_pixel = sssr_work_clamp(pixel + vec2i(i32(x), i32(y)) - vec2i(1));
        let other = work_surface[sssr_work_index(vec2u(other_pixel))];
        let other_guide = sssr_work_guide(other);
        if (sssr_work_identity(other) == curr_id && other_guide.w >= 0.0 &&
            dot(sssr_normalize(guide.xyz), sssr_normalize(other_guide.xyz)) > 0.9) {
          let value = halo[(local_id.y + y) * 10u + local_id.x + x].rgb;
          other_mean += value;
          other_second += value * value;
          other_total += 1.0;
        }
      }
    }
    // Suppress isolated 1-spp GGX / G4a fireflies on rough surfaces (r >= 0.25, guide.w >= 0.0625)
    // before both temporal blending and disocclusion passthrough, leaving smooth mirrors untouched.
    var cur_rgb = current.rgb;
    let rough_clamp = smoothstep(0.0625, 0.16, guide.w);
    if (rough_clamp > 0.0 && other_total >= 3.0) {
      let nbr_mean = other_mean / other_total;
      let nbr_dev = sqrt(max(other_second / other_total - nbr_mean * nbr_mean, vec3f(0.0)));
      let cur_luma = sssr_luma(cur_rgb);
      let nbr_luma = sssr_luma(nbr_mean);
      let nbr_dev_luma = sssr_luma(nbr_dev);
      let firefly_cap = max(nbr_luma + 3.0 * nbr_dev_luma, nbr_luma * 4.0) + 0.0002 * current_exposure[0];
      if (cur_luma > firefly_cap) {
        cur_rgb *= mix(1.0, firefly_cap / max(cur_luma, 1e-10), rough_clamp);
      }
    }
    result = cur_rgb;
    let total = other_total + 1.0;
    let mean = (other_mean + cur_rgb) / total;
    let second = other_second + cur_rgb * cur_rgb;
    let deviation = sqrt(max(second / total - mean * mean, vec3f(0.0)));
    let full_pixel = vec2i(sssr_work_pixel(surface));
    let uv = sssr_uv(full_pixel);
    let response = textureLoad(temporal_response, full_pixel, 0);
    let reproj = temporal_reproject_pixel(vec2u(full_pixel), surface.z, curr_id);
    let disoccluded = response.y < 0.5 || !reproj.valid;
    let reset = (u32(round(response.w * 255.0)) & 16u) != 0u;
    let luminance = sssr_luma(cur_rgb);
    let moment = luminance / (1.0 + luminance);
    stats = vec4f(1.0, 1.0, moment, moment * moment);
    reason = select(2u, 3u, reset);
    if (frame.state.z != 0u && !disoccluded && !reset) {
      let curr_full = temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z);
      let expected_depth = reproj.expected_depth;
      let surface_uv = uv - reproj.motion;
      let surface_history = candidate(surface_uv, surface, curr_id, curr_full, guide, expected_depth);
      var hit_history: Candidate;
      let distance = textureLoad(ray_length, pixel, 0).x;
      if (distance >= 0.0) {
        var view_ray = sssr_unproject(vec3f(uv, surface.z), frame.inv_projection);
        let length_surface = length(view_ray);
        view_ray *= (length_surface + distance) / max(length_surface, 1e-20);
        let virtual_world = (frame.inv_view * vec4f(view_ray, 1.0)).xyz;
        let hit_uv = sssr_project(virtual_world, frame.previous_view_projection).xy;
        hit_history = candidate(hit_uv, surface, curr_id, curr_full, guide, expected_depth);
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
        let count = min(selected.statistics.y + 1.0, 32.0);
        let history_weight = min(1.0 - 1.0 / count, 0.8 + 0.18 * frame.settings.z);
        let extent = 2.0 * deviation + abs(mean) * 0.02 + vec3f(0.0001 * current_exposure[0]);
        let clipped = clamp(selected.color, mean - extent, mean + extent);
        result = mix(cur_rgb, clipped, history_weight);
        // Premultiplied color and its confidence share one history weight.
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
  textureStore(temporal, pixel, vec4f(clamp(result, vec3f(-65504.0), vec3f(65504.0)), confidence));
  textureStore(statistics, pixel, stats);
  if (frame.capacity.w == frame.dimensions.w) {
    if (frame.state.w == 2u) {
      debug_values[index] = select(0.0, 1.0, accepted);
    }
    if (frame.state.w == 4u) {
      debug_values[index] = f32(reason);
    }
  }
}
`;
