import {
  VSM_MAX_CLIP_LEVELS,
  VSM_SPATIAL_HEADER_WORDS,
  VSM_SPATIAL_VALID,
  VSM_SPATIAL_EMPTY_DEPTH,
  VSM_SPATIAL_EMPTY_FILTER,
  VSM_DEPTH_DEFERRAL_WGSL
} from "../../gpu/GpuVsmProjectionAbi.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { VSM_CASTER_DAMAGE_WGSL } from "./vsm_depth_bounds.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";
import { VSM_FILTER_SUPPORT_WGSL } from "./vsm_filter_support.js";
import { VSM_WPO_WEIGHT_WGSL } from "./vsm_foliage_wpo.js";

/**
 * R2.06 Directional VSM spatial coverage with exact per-page refcounting:
 * - Full rebuild (`main` + `publish`) runs ONLY on projection/clip/lightSize/deferral/WPO-config change.
 * - Local caster motion / removal / addition runs race-free 2-stage incremental delta
 *   (`prepare_delta` -> `delta_counts` -> `delta_sync_bits` -> indirect `publish` fallback)
 *   sized solely to `damages.count`, updating `descriptor_mutations` ONLY for pages whose
 *   empty/covered bit actually flipped (`0 -> 1` or `1 -> 0`).
 * - Both full rebuild and incremental delta compute identical light-space XY rectangles from
 *   the exact same `xy = vec4f(minX, minY, maxX, maxY)` formula, guaranteeing zero refcount drift.
 */
export const VSM_SPATIAL_COVERAGE_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${VSM_CASTER_DAMAGE_WGSL}
${VSM_FILTER_SUPPORT_WGSL}
${VSM_DEPTH_DEFERRAL_WGSL}
${VSM_WPO_WEIGHT_WGSL}
struct SpatialConstants {
  light_view: mat4x4f,
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u,
  control: vec4u,
  parameters: vec4f,
  depth: vec4f,
  identity: vec4u,
  selector: vec4f,
  footprint: vec4f,
}
struct CasterDamagesRead {
  count: u32,
  invalid: u32,
  all_dirty: u32,
  dirty_slots: u32,
  records: array<CasterDamage>,
}
@group(0) @binding(0) var<uniform> constants: SpatialConstants;
@group(0) @binding(1) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> active_slots: array<u32>;
@group(0) @binding(3) var<storage, read_write> coverage: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> spatial_counts: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> damages: CasterDamagesRead;
@group(0) @binding(6) var<storage, read_write> delta_indirect: array<u32>;
@group(0) @binding(7) var<storage, read_write> descriptor_mutations: array<atomic<u32>>;

var<workgroup> receiver_farthest: atomic<u32>;
var<workgroup> receiver_unknown: atomic<u32>;

fn vsm_spatial_mark_descriptor(page: u32) {
  let at = 4u + page / 32u;
  if (at < arrayLength(&descriptor_mutations)) {
    atomicOr(&descriptor_mutations[at], 1u << (page % 32u));
  }
}

fn accumulate_receiver(id: u32) {
  if id >= constants.control.y { return; }
  let slot = active_slots[id];
  if slot >= arrayLength(&instances) {
    atomicOr(&receiver_unknown, 1u);
    return;
  }
  let instance = instances[slot];
  if !eengine_instance_active(instance) || (instance.flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) == 0u {
    return;
  }
  let minimum = instance.bounds_min.xyz;
  let maximum = instance.bounds_max.xyz;
  let transform = eengine_instance_current_object_to_world(instance);
  let center = (minimum + maximum) * 0.5;
  let half_extent = (maximum - minimum) * 0.5;
  let light_z = vec3f(constants.light_view[0].z, constants.light_view[1].z, constants.light_view[2].z);
  let world_center = (transform * vec4f(center, 1.0)).xyz;
  let world_radius = abs(transform[0].xyz) * half_extent.x + abs(transform[1].xyz) * half_extent.y +
    abs(transform[2].xyz) * half_extent.z;
  let local_magnitude = abs(center) + half_extent;
  let world_magnitude = abs(transform[0].xyz) * local_magnitude.x + abs(transform[1].xyz) * local_magnitude.y +
    abs(transform[2].xyz) * local_magnitude.z + abs(transform[3].xyz);
  let magnitude = dot(abs(light_z), world_magnitude) + abs(constants.light_view[3].z);
  let farthest = dot(light_z, world_center) + constants.light_view[3].z + dot(abs(light_z), world_radius) +
    (magnitude + 1.0) * 0.000008;
  if !all(maximum >= minimum) || !(abs(farthest) < 1e19) || !(magnitude < 1e19) {
    atomicOr(&receiver_unknown, 1u);
    return;
  }
  atomicMax(&receiver_farthest, vsm_ordered_depth(farthest));
}

fn add_rect_counts_and_bits(level: u32, mip: u32, low: vec2f, high: vec2f, filtered: bool) {
  let pages = constants.dimensions.x;
  let clip = constants.clips[level];
  let minimum = vsm_window_minimum(clip, mip, pages);
  let maximum = minimum + vsm_window_size(clip, mip, pages) - vec2i(1);
  let first = max(minimum, vsm_world_page(low, clip, mip, pages));
  let last = min(maximum, vsm_world_page(high, clip, mip, pages));
  let entries = constants.control.x * vsm_entries_per_clip_level(pages);
  let words = (entries + 31u) / 32u;
  let count_offset = select(0u, entries, filtered);
  let bit_offset = ${VSM_SPATIAL_HEADER_WORDS}u + select(0u, words, filtered);
  for (var row = first.y; row <= last.y; row++) {
    for (var column = first.x; column <= last.x; column++) {
      let page = vsm_world_page_entry_index(level, mip, vec2i(column, row), pages);
      let prev = atomicAdd(&spatial_counts[count_offset + page], 1u);
      if (prev == 0u) {
        atomicOr(&coverage[bit_offset + page / 32u], 1u << (page % 32u));
      }
    }
  }
}

fn rect_page_bounds(level: u32, mip: u32, xy: vec4f, pad: vec2f) -> vec4i {
  let pages = constants.dimensions.x;
  let clip = constants.clips[level];
  let minimum = vsm_window_minimum(clip, mip, pages);
  let maximum = minimum + vsm_window_size(clip, mip, pages) - vec2i(1);
  let first = max(minimum, vsm_world_page(xy.xy - pad, clip, mip, pages));
  let last = min(maximum, vsm_world_page(xy.zw + pad, clip, mip, pages));
  return vec4i(first, last);
}

fn adjust_plane_diff(
  level: u32,
  mip: u32,
  old_on: bool,
  old_xy: vec4f,
  old_pad: vec2f,
  new_on: bool,
  new_xy: vec4f,
  new_pad: vec2f,
  filtered: bool,
  lane: u32
) {
  let pages = constants.dimensions.x;
  var o = vec4i(1, 1, 0, 0);
  var n = vec4i(1, 1, 0, 0);
  if (old_on) { o = rect_page_bounds(level, mip, old_xy, old_pad); }
  if (new_on) { n = rect_page_bounds(level, mip, new_xy, new_pad); }
  let ov = old_on && o.x <= o.z && o.y <= o.w;
  let nv = new_on && n.x <= n.z && n.y <= n.w;
  // Exact symmetric-difference skip: identical page rect contributes net zero delta.
  if (ov == nv && (!ov || all(o == n))) { return; }
  let entries = constants.control.x * vsm_entries_per_clip_level(pages);
  let count_offset = select(0u, entries, filtered);
  if (ov) {
    let ow = u32(o.z - o.x + 1);
    let o_area = ow * u32(o.w - o.y + 1);
    for (var k = lane; k < o_area; k += 64u) {
      let cx = o.x + i32(k % ow);
      let cy = o.y + i32(k / ow);
      if (nv && cx >= n.x && cx <= n.z && cy >= n.y && cy <= n.w) { continue; }
      let page = vsm_world_page_entry_index(level, mip, vec2i(cx, cy), pages);
      atomicSub(&spatial_counts[count_offset + page], 1u);
    }
  }
  if (nv) {
    let nw = u32(n.z - n.x + 1);
    let n_area = nw * u32(n.w - n.y + 1);
    for (var k = lane; k < n_area; k += 64u) {
      let cx = n.x + i32(k % nw);
      let cy = n.y + i32(k / nw);
      if (ov && cx >= o.x && cx <= o.z && cy >= o.y && cy <= o.w) { continue; }
      let page = vsm_world_page_entry_index(level, mip, vec2i(cx, cy), pages);
      atomicAdd(&spatial_counts[count_offset + page], 1u);
    }
  }
}

fn sync_page_bit(page: u32, count_offset: u32, bit_offset: u32) {
  let want = atomicLoad(&spatial_counts[count_offset + page]) != 0u;
  let word = bit_offset + page / 32u;
  let bit = 1u << (page % 32u);
  let cur = (atomicLoad(&coverage[word]) & bit) != 0u;
  if (cur == want) { return; }
  if (want) {
    if ((atomicOr(&coverage[word], bit) & bit) == 0u) {
      vsm_spatial_mark_descriptor(page);
    }
  } else {
    if ((atomicAnd(&coverage[word], ~bit) & bit) != 0u) {
      vsm_spatial_mark_descriptor(page);
    }
  }
}

fn sync_plane_diff(
  level: u32,
  mip: u32,
  old_on: bool,
  old_xy: vec4f,
  old_pad: vec2f,
  new_on: bool,
  new_xy: vec4f,
  new_pad: vec2f,
  filtered: bool,
  lane: u32
) {
  let pages = constants.dimensions.x;
  var o = vec4i(1, 1, 0, 0);
  var n = vec4i(1, 1, 0, 0);
  if (old_on) { o = rect_page_bounds(level, mip, old_xy, old_pad); }
  if (new_on) { n = rect_page_bounds(level, mip, new_xy, new_pad); }
  let ov = old_on && o.x <= o.z && o.y <= o.w;
  let nv = new_on && n.x <= n.z && n.y <= n.w;
  if (ov == nv && (!ov || all(o == n))) { return; }
  let entries = constants.control.x * vsm_entries_per_clip_level(pages);
  let words = (entries + 31u) / 32u;
  let count_offset = select(0u, entries, filtered);
  let bit_offset = ${VSM_SPATIAL_HEADER_WORDS}u + select(0u, words, filtered);
  if (ov) {
    let ow = u32(o.z - o.x + 1);
    let o_area = ow * u32(o.w - o.y + 1);
    for (var k = lane; k < o_area; k += 64u) {
      let cx = o.x + i32(k % ow);
      let cy = o.y + i32(k / ow);
      if (nv && cx >= n.x && cx <= n.z && cy >= n.y && cy <= n.w) { continue; }
      let page = vsm_world_page_entry_index(level, mip, vec2i(cx, cy), pages);
      sync_page_bit(page, count_offset, bit_offset);
    }
  }
  if (nv) {
    let nw = u32(n.z - n.x + 1);
    let n_area = nw * u32(n.w - n.y + 1);
    for (var k = lane; k < n_area; k += 64u) {
      let cx = n.x + i32(k % nw);
      let cy = n.y + i32(k / nw);
      if (ov && cx >= o.x && cx <= o.z && cy >= o.y && cy <= o.w) { continue; }
      let page = vsm_world_page_entry_index(level, mip, vec2i(cx, cy), pages);
      sync_page_bit(page, count_offset, bit_offset);
    }
  }
}

fn add_xy_counts_and_bits(xy: vec4f) {
  let margin = (max(abs(xy.xy), abs(xy.zw)) + vec2f(1.0)) * 0.000004;
  for (var level = 0u; level < constants.control.x; level++) {
    let texel = constants.clips[level].z / f32(constants.dimensions.x * constants.dimensions.z);
    for (var plane = 0u; plane < 2u; plane++) {
      let mip = plane * 5u;
      let actual_texel = texel * exp2(f32(mip));
      let depth_margin = margin + vec2f(actual_texel * 2.0);
      add_rect_counts_and_bits(level, mip, xy.xy - depth_margin, xy.zw + depth_margin, false);
      let transition_texel = select(actual_texel, constants.clips[min(level + 1u, constants.control.x - 1u)].z /
        f32(constants.dimensions.x * constants.dimensions.z), mip == 0u);
      let support = max(constants.parameters.w, vsm_minimum_filter_world(max(actual_texel, transition_texel)));
      add_rect_counts_and_bits(level, mip, xy.xy - depth_margin - vec2f(support),
        xy.zw + depth_margin + vec2f(support), true);
    }
  }
}

fn caster_coverage(id: vec3u) {
  if (id.x >= constants.control.y) { return; }
  let slot = active_slots[id.x];
  if (slot >= arrayLength(&instances)) { atomicStore(&coverage[0], 1u); return; }
  let instance = instances[slot];
  if ((instance.flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u) !=
      ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u ||
      (instance.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) { return; }
  let object_to_world = eengine_instance_current_object_to_world(instance);
  let transform = constants.light_view * object_to_world;
  let center = (instance.bounds_min.xyz + instance.bounds_max.xyz) * 0.5;
  let half_extent = (instance.bounds_max.xyz - instance.bounds_min.xyz) * 0.5;
  let light = (transform * vec4f(center, 1.0)).xy;
  var radius = abs(transform[0].xy) * half_extent.x + abs(transform[1].xy) * half_extent.y +
    abs(transform[2].xy) * half_extent.z;
  let wpo_w = vsm_wpo_weight(
    object_to_world[3].xyz,
    instance.flags,
    constants.footprint,
    constants.depth.x,
    constants.depth.y
  );
  if (any(half_extent < vec3f(0.0)) || !all(abs(light) + radius < vec2f(1e19))) {
    atomicStore(&coverage[0], 1u); return;
  }
  var xy = vec4f(light - radius, light + radius);
  if (wpo_w > 0.0) {
    let wind_pad = constants.depth.x * wpo_w;
    let pad_xy = vec2f(
      length(vec3f(constants.light_view[0].x, constants.light_view[1].x, constants.light_view[2].x)),
      length(vec3f(constants.light_view[0].y, constants.light_view[1].y, constants.light_view[2].y))
    ) * wind_pad;
    xy += vec4f(-pad_xy, pad_xy);
  }
  add_xy_counts_and_bits(xy);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  if constants.control.z != 0u {
    if lane == 0u {
      atomicStore(&receiver_farthest, 0u);
      atomicStore(&receiver_unknown, 0u);
    }
    workgroupBarrier();
    accumulate_receiver(id.x);
    workgroupBarrier();
    if lane == 0u {
      atomicMax(&coverage[1], atomicLoad(&receiver_farthest));
      atomicOr(&coverage[2], atomicLoad(&receiver_unknown));
    }
  }
  caster_coverage(id);
}

@compute @workgroup_size(64)
fn receiver_farthest_only(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  if lane == 0u {
    atomicStore(&receiver_farthest, 0u);
    atomicStore(&receiver_unknown, 0u);
  }
  workgroupBarrier();
  accumulate_receiver(id.x);
  workgroupBarrier();
  if lane == 0u {
    atomicMax(&coverage[1], atomicLoad(&receiver_farthest));
    atomicOr(&coverage[2], atomicLoad(&receiver_unknown));
  }
}

@compute @workgroup_size(1)
fn prepare_delta() {
  let raw_count = damages.count;
  let max_records = min(arrayLength(&damages.records), 65535u);
  let invalid = damages.invalid != 0u || raw_count > max_records || atomicLoad(&coverage[0]) != 0u;
  if (invalid) {
    atomicStore(&coverage[0], 1u);
    delta_indirect[0] = 0u;
    delta_indirect[1] = 0u;
    delta_indirect[2] = 0u;
    delta_indirect[3] = 0u;
    let words = (constants.control.x * vsm_entries_per_clip_level(constants.dimensions.x) + 31u) / 32u;
    let pub_groups = (words + 63u) / 64u;
    delta_indirect[4] = pub_groups;
    delta_indirect[5] = select(0u, 1u, pub_groups != 0u);
    delta_indirect[6] = select(0u, 1u, pub_groups != 0u);
    delta_indirect[7] = 1u;
  } else {
    let levels = constants.control.x;
    delta_indirect[0] = raw_count;
    delta_indirect[1] = select(0u, levels, raw_count != 0u);
    delta_indirect[2] = select(0u, 1u, raw_count != 0u);
    delta_indirect[3] = raw_count;
    delta_indirect[4] = 0u;
    delta_indirect[5] = 0u;
    delta_indirect[6] = 0u;
    delta_indirect[7] = 0u;
  }
}

@compute @workgroup_size(64)
fn delta_counts(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) lane: u32) {
  let dmg_idx = wg.x;
  let level = wg.y;
  let count = min(damages.count, arrayLength(&damages.records));
  if (dmg_idx >= count || level >= constants.control.x) { return; }
  let dmg = damages.records[dmg_idx];
  let old_on = (dmg.caster_enabled.x & 1u) != 0u;
  let new_on = (dmg.caster_enabled.y & 1u) != 0u;
  if (old_on == new_on && (!old_on || all(dmg.old_xy == dmg.new_xy))) { return; }
  let old_margin = select(vec2f(0.0), (max(abs(dmg.old_xy.xy), abs(dmg.old_xy.zw)) + vec2f(1.0)) * 0.000004, old_on);
  let new_margin = select(vec2f(0.0), (max(abs(dmg.new_xy.xy), abs(dmg.new_xy.zw)) + vec2f(1.0)) * 0.000004, new_on);
  let texel = constants.clips[level].z / f32(constants.dimensions.x * constants.dimensions.z);
  for (var plane = 0u; plane < 2u; plane++) {
    let mip = plane * 5u;
    let actual_texel = texel * exp2(f32(mip));
    let d_old = old_margin + vec2f(actual_texel * 2.0);
    let d_new = new_margin + vec2f(actual_texel * 2.0);
    adjust_plane_diff(level, mip, old_on, dmg.old_xy, d_old, new_on, dmg.new_xy, d_new, false, lane);
    let transition_texel = select(actual_texel, constants.clips[min(level + 1u, constants.control.x - 1u)].z /
      f32(constants.dimensions.x * constants.dimensions.z), mip == 0u);
    let support = max(constants.parameters.w, vsm_minimum_filter_world(max(actual_texel, transition_texel)));
    adjust_plane_diff(level, mip, old_on, dmg.old_xy, d_old + vec2f(support), new_on, dmg.new_xy, d_new + vec2f(support), true, lane);
  }
}

@compute @workgroup_size(64)
fn delta_sync_bits(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) lane: u32) {
  let dmg_idx = wg.x;
  let level = wg.y;
  let count = min(damages.count, arrayLength(&damages.records));
  if (dmg_idx >= count || level >= constants.control.x) { return; }
  let dmg = damages.records[dmg_idx];
  let old_on = (dmg.caster_enabled.x & 1u) != 0u;
  let new_on = (dmg.caster_enabled.y & 1u) != 0u;
  if (old_on == new_on && (!old_on || all(dmg.old_xy == dmg.new_xy))) { return; }
  let old_margin = select(vec2f(0.0), (max(abs(dmg.old_xy.xy), abs(dmg.old_xy.zw)) + vec2f(1.0)) * 0.000004, old_on);
  let new_margin = select(vec2f(0.0), (max(abs(dmg.new_xy.xy), abs(dmg.new_xy.zw)) + vec2f(1.0)) * 0.000004, new_on);
  let texel = constants.clips[level].z / f32(constants.dimensions.x * constants.dimensions.z);
  for (var plane = 0u; plane < 2u; plane++) {
    let mip = plane * 5u;
    let actual_texel = texel * exp2(f32(mip));
    let d_old = old_margin + vec2f(actual_texel * 2.0);
    let d_new = new_margin + vec2f(actual_texel * 2.0);
    sync_plane_diff(level, mip, old_on, dmg.old_xy, d_old, new_on, dmg.new_xy, d_new, false, lane);
    let transition_texel = select(actual_texel, constants.clips[min(level + 1u, constants.control.x - 1u)].z /
      f32(constants.dimensions.x * constants.dimensions.z), mip == 0u);
    let support = max(constants.parameters.w, vsm_minimum_filter_world(max(actual_texel, transition_texel)));
    sync_plane_diff(level, mip, old_on, dmg.old_xy, d_old + vec2f(support), new_on, dmg.new_xy, d_new + vec2f(support), true, lane);
  }
}

@compute @workgroup_size(64)
fn publish(@builtin(global_invocation_id) id: vec3u) {
  let words = (constants.control.x * vsm_entries_per_clip_level(constants.dimensions.x) + 31u) / 32u;
  if (id.x >= words) { return; }
  let valid = atomicLoad(&coverage[0]) == 0u;
  let depth_bits = atomicLoad(&coverage[${VSM_SPATIAL_HEADER_WORDS}u + id.x]);
  let filter_bits = atomicLoad(&coverage[${VSM_SPATIAL_HEADER_WORDS}u + words + id.x]);
  atomicStore(&coverage[${VSM_SPATIAL_HEADER_WORDS}u + id.x], select(0xffffffffu, depth_bits, valid));
  atomicStore(&coverage[${VSM_SPATIAL_HEADER_WORDS}u + words + id.x], select(0xffffffffu, filter_bits, valid));
}
`;

export const VSM_SPATIAL_FLAGS_WGSL = /* wgsl */ `
fn vsm_spatial_flags(index: u32, entries: u32) -> u32 {
  let word = index / 32u;
  let bit = 1u << (index % 32u);
  let words = (entries + 31u) / 32u;
  if (${VSM_SPATIAL_HEADER_WORDS}u + words + word >= arrayLength(&spatial_coverage)) { return 0u; }
  return ${VSM_SPATIAL_VALID}u |
    select(0u, ${VSM_SPATIAL_EMPTY_DEPTH}u, (spatial_coverage[${VSM_SPATIAL_HEADER_WORDS}u + word] & bit) == 0u) |
    select(0u, ${VSM_SPATIAL_EMPTY_FILTER}u, (spatial_coverage[${VSM_SPATIAL_HEADER_WORDS}u + words + word] & bit) == 0u);
}
`;
