import { VSM_MAX_CLIP_LEVELS, VSM_SPATIAL_HEADER_WORDS, VSM_SPATIAL_VALID,
  VSM_SPATIAL_EMPTY_DEPTH, VSM_SPATIAL_EMPTY_FILTER, VSM_DEPTH_DEFERRAL_WGSL } from "../../gpu/GpuVsmProjectionAbi.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";
import { VSM_FILTER_SUPPORT_WGSL } from "./vsm_filter_support.js";
import { VSM_WPO_WEIGHT_WGSL } from "./vsm_foliage_wpo.js";

export const VSM_SPATIAL_COVERAGE_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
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
@group(0) @binding(0) var<uniform> constants: SpatialConstants;
@group(0) @binding(1) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> active_slots: array<u32>;
@group(0) @binding(3) var<storage, read_write> coverage: array<atomic<u32>>;

var<workgroup> receiver_farthest: atomic<u32>;
var<workgroup> receiver_unknown: atomic<u32>;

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

fn mark_rectangle(level: u32, mip: u32, low: vec2f, high: vec2f, filtered: bool) {
  let pages = constants.dimensions.x;
  let clip = constants.clips[level];
  let axis = vsm_storage_axis(pages, mip);
  let minimum = vsm_window_minimum(clip, mip, pages);
  let maximum = minimum + vsm_window_size(clip, mip, pages) - vec2i(1);
  let first = max(minimum, vsm_world_page(low, clip, mip, pages));
  let last = min(maximum, vsm_world_page(high, clip, mip, pages));
  let words = (constants.control.x * vsm_entries_per_clip_level(pages) + 31u) / 32u;
  let offset = ${VSM_SPATIAL_HEADER_WORDS}u + select(0u, words, filtered);
  for (var row = first.y; row <= last.y; row++) {
    var column = first.x;
    while (column <= last.x) {
      let page = vsm_world_page_entry_index(level, mip, vec2i(column, row), pages);
      let count = min(min(u32(last.x - column + 1), 32u - page % 32u), axis - vsm_floor_mod(column, axis));
      atomicOr(&coverage[offset + page / 32u], (0xffffffffu >> (32u - count)) << (page % 32u));
      column += i32(count);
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
  if (wpo_w > 0.0) {
    let wind_pad = constants.depth.x * wpo_w;
    radius += vec2f(
      length(vec3f(constants.light_view[0].x, constants.light_view[1].x, constants.light_view[2].x)),
      length(vec3f(constants.light_view[0].y, constants.light_view[1].y, constants.light_view[2].y))
    ) * wind_pad;
  }
  if (any(half_extent < vec3f(0.0)) || !all(abs(light) + radius < vec2f(1e19))) {
    atomicStore(&coverage[0], 1u); return;
  }
  let margin = (abs(light) + radius + vec2f(1.0)) * 0.000004;
  for (var level = 0u; level < constants.control.x; level++) {
    let texel = constants.clips[level].z / f32(constants.dimensions.x * constants.dimensions.z);
    for (var plane = 0u; plane < 2u; plane++) {
      let mip = plane * 5u;
      let actual_texel = texel * exp2(f32(mip));
      let depth_margin = margin + vec2f(actual_texel * 2.0);
      mark_rectangle(level, mip, light - radius - depth_margin, light + radius + depth_margin, false);
      let transition_texel = select(actual_texel, constants.clips[min(level + 1u, constants.control.x - 1u)].z /
        f32(constants.dimensions.x * constants.dimensions.z), mip == 0u);
      let support = max(constants.parameters.w, vsm_minimum_filter_world(max(actual_texel, transition_texel)));
      mark_rectangle(level, mip, light - radius - depth_margin - vec2f(support),
        light + radius + depth_margin + vec2f(support), true);
    }
  }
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
