import { FOG_MEDIA_OCCUPANCY_WGSL } from "../fog.js";
import { transparentReceiverBoundsWgsl } from "../transparent_receiver_bounds.js";
import {
  VSM_DEPTH_DEFERRAL_WGSL,
  VSM_MAX_CLIP_LEVELS,
  VSM_SPATIAL_HEADER_WORDS
} from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_FILTER_SUPPORT_WGSL } from "./vsm_filter_support.js";
import { VSM_BLOCKER_OFFSETS_WGSL } from "../../gpu/GpuVsmFilterAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { NATIVE_TEMPORAL_GROUND_COVER_SENTINEL } from "../../gpu/FinalPixelAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";

/** Complete two-level demand, aggregated into 128 slots per 64-lane group.
 * Footprints may exceed the hash capacity: probe exhaustion publishes both
 * the bit and score directly, without dropping demand. */
export const VSM_RECEIVER_AGGREGATION_WGSL = /* wgsl */ `
fn mark_requested_page(page: u32) {
  let word = page / 32u;
  let prior = atomicOr(&requested[word], 1u << (page % 32u));
  if (prior == 0u) {
    atomicOr(&demand_words[4u + word / 32u], 1u << (word % 32u));
  }
}
var<workgroup> receiver_keys: array<atomic<u32>, 128>;
var<workgroup> receiver_scores: array<atomic<u32>, 128>;

fn record_receiver_page(page: u32, weight: u32) {
  if (page == VSM_INVALID_SLOT) {
    return;
  }
  let key = page + 1u;
  var slot = (page * 2654435761u) & 127u;
  for (var attempt = 0u; attempt < 128u; attempt++) {
    let reservation = atomicCompareExchangeWeak(&receiver_keys[slot], 0u, key);
    if (reservation.exchanged || reservation.old_value == key) {
      atomicAdd(&receiver_scores[slot], weight);
      return;
    }
    if (reservation.old_value != 0u) {
      slot = (slot + 1u) & 127u;
    }
  }
  mark_requested_page(page);
  atomicAdd(&receiver_priority[page], weight);
}

fn publish_receiver_pages(pair: vec2u, lane: u32) {
  record_receiver_page(pair.x, 2u);
  record_receiver_page(pair.y, 1u);
  workgroupBarrier();
  for (var slot = lane; slot < 128u; slot += 64u) {
    let key = atomicLoad(&receiver_keys[slot]);
    if (key != 0u) {
      let page = key - 1u;
      mark_requested_page(page);
      atomicAdd(&receiver_priority[page], atomicLoad(&receiver_scores[slot]));
    }
  }
}
`;

/** Receiver-driven directional VSM demand. GPU allocation consumes this bounded buffer next. */
export const VSM_RECEIVER_DEMAND_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
${VSM_DEPTH_DEFERRAL_WGSL}
${VSM_BLOCKER_OFFSETS_WGSL}
${VSM_FILTER_SUPPORT_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${transparentReceiverBoundsWgsl(10)}

struct Camera {
  transform: mat4x4f,
  transform_inverse: mat4x4f,
  view_matrix: mat4x4f,
  view_matrix_inverse: mat4x4f,
  projection_matrix: mat4x4f,
  projection_matrix_inverse: mat4x4f,
  view_projection_matrix: mat4x4f,
  view_projection_matrix_inverse: mat4x4f,
  frustum: array<vec4f,
  6>,
  device_depth_to_view_space: vec4f,
};

struct Constants {
  light_view: mat4x4f,
  clip_origin_extent: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u,
  control: vec4u,
  viewport: vec4f,
  depth_range: vec4f,
  identity: vec4u,
  selector: vec4f, // camera world position, distance multiplier
  footprint: vec4f, // bounded maximum filter radius (texels), reserved
  caster_bounds: vec4f,
  pcss_projection: vec4f,
  caster_depth: vec4f,
};

@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var receiver_depth: texture_depth_2d;
@group(0) @binding(2) var instance_id_tex: texture_2d<u32>;
@group(0) @binding(3) var<uniform> constants: Constants;
@group(0) @binding(4) var<storage, read_write> requested: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> meshlet_work: ViewClusterQueueRead;
@group(0) @binding(6) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(0) @binding(8) var<storage, read_write> receiver_priority: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> demand_words: array<atomic<u32>>;
@group(0) @binding(11) var<storage, read_write> receiver_minimum_depth: array<atomic<u32>>;
@group(0) @binding(12) var<storage, read> receiver_seeds: array<u32>;
@group(0) @binding(13) var<storage, read> spatial_coverage: array<u32>;
@group(0) @binding(14) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;

fn receiver_page_may_filter(page: u32) -> bool {
  let entries = constants.control.x * vsm_entries_per_clip_level(constants.dimensions.w);
  let words = (entries + 31u) / 32u;
  let at = ${VSM_SPATIAL_HEADER_WORDS}u + words + page / 32u;
  return at >= arrayLength(&spatial_coverage) || (spatial_coverage[at] & (1u << (page % 32u))) != 0u;
}

fn world_from_depth(pixel: vec2u, depth: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) * constants.viewport.xy;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let projected = camera.view_projection_matrix_inverse * vec4f(ndc, depth, 1.0);
  return projected.xyz / projected.w;
}

var<private> receiver_light_xy: vec2f;
var<private> receiver_pcss_blur_bits: u32;
var<private> receiver_light_z_ordered: u32;
fn project_pixel_depth_to_pages(pixel: vec2u, depth: f32) -> vec2u {
  return project_world_to_pages(world_from_depth(pixel, depth));
}
fn project_world_to_pages(world:vec3f)->vec2u {
  if (any(world != world) || any(abs(world) > vec3f(3.4028234663852886e38))) {
    return vec2u(VSM_INVALID_SLOT);
  }
  let light = constants.light_view * vec4f(world, 1.0);
  receiver_light_xy = light.xy;
  receiver_light_z_ordered = vsm_ordered_depth(light.z);
  let caster_minimum = select(constants.depth_range.x, constants.caster_depth.x, constants.caster_depth.w != 0.0);
  // Clamp SMRT support expansion depth span to 28.0 m to match vsm_sample_primary_smrt's exact
  // marchFinish = effNearT + 28.0 m (prevents grazing-sun scenes from over-expanding pages).
  let blur = select(
    vsm_pcss_blur(light.z - caster_minimum, light.z, constants.viewport.z, constants.pcss_projection),
    min(max(0.0, light.z - constants.depth_range.x), 28.0) * constants.footprint.y,
    constants.viewport.w == 2.0
  );
  receiver_pcss_blur_bits = bitcast<u32>(blur);
  let selected = vsm_select_clip(length(world - constants.selector.xyz),
    constants.clip_origin_extent[0].z, constants.selector.w, constants.control.x, constants.dimensions.w);
  var result = vec2u(VSM_INVALID_SLOT);
  for (var endpoint = 0u; endpoint < 2u; endpoint++) {
    let level = selected + endpoint;
    if (level >= constants.control.x) { break; }
    let clip = constants.clip_origin_extent[level];
    let page = vsm_world_page(light.xy, clip, 0u, constants.dimensions.w);
    if (vsm_world_in_window(page, clip, 0u, constants.dimensions.w)) {
      let index = vsm_world_page_entry_index(level, 0u, page, constants.dimensions.w);
      if (constants.viewport.w==2.0||receiver_page_may_filter(index)) { result[endpoint] = index; }
    }
  }
  return result;
}

// Distance selection is discontinuous across clip shells. Equal corner
// indices do not prove that an interior pixel selects the same finer level.
// Only exact per-receiver requests are merged by the page-key aggregation below.
fn receiver_pages(id: vec3u) -> vec2u {
  let stride_cfg = constants.control.w;
  let px_coord = select(
    id.xy,
    id.xy * 2u + vec2u((stride_cfg >> 1u) & 1u, (stride_cfg >> 2u) & 1u),
    (stride_cfg & 1u) != 0u
  );
  if (px_coord.x >= constants.dimensions.x || px_coord.y >= constants.dimensions.y) {
    return vec2u(VSM_INVALID_SLOT);
  }
  let pixel = vec2i(px_coord);
  let depth = textureLoad(receiver_depth, pixel, 0);
  if (!(depth > 0.0 && depth <= 1.0)) {
    return vec2u(VSM_INVALID_SLOT);
  }
  let raw_id = textureLoad(instance_id_tex, pixel, 0).x;
  if (raw_id == 0u || raw_id >= ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u) {
    return vec2u(VSM_INVALID_SLOT);
  }
  let instance_slot = raw_id - 1u;
  if (instance_slot >= arrayLength(&frame_instances)) {
    return vec2u(VSM_INVALID_SLOT);
  }
  let flags = frame_instances[instance_slot].flags;
  if ((flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.ReceivesShadow}u) != ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.ReceivesShadow}u ||
      (flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u || eengine_instance_shading_bin_id(flags) < 4u) {
    return vec2u(VSM_INVALID_SLOT);
  }
  return project_pixel_depth_to_pages(px_coord, depth);
}

${VSM_RECEIVER_AGGREGATION_WGSL}

// Card H2 (VSM 2.0): Split receiver_pcss_blur (plane 0), true deepest receiver light.z
// (plane 1 -> receiver_min_rz), and 8x4 sub-page ReceiverMask (plane 2) cleanly without slot conflicts.
fn record_receiver_planes(pair: vec2u) {
  let pages = constants.dimensions.w;
  let entries = constants.control.x * vsm_entries_per_clip_level(pages);
  let depth_plane = entries;
  let mask_plane = entries * 2u;
  let has_split_planes = arrayLength(&receiver_minimum_depth) >= entries * 3u;
  for (var endpoint = 0u; endpoint < 2u; endpoint++) {
    let page = pair[endpoint];
    if (page == VSM_INVALID_SLOT) {
      continue;
    }
    if (constants.viewport.w != 0.0) {
      atomicMax(&receiver_minimum_depth[page], receiver_pcss_blur_bits);
    }
    if (has_split_planes&&constants.viewport.w!=2.0) {
      atomicMax(&receiver_minimum_depth[depth_plane + page], receiver_light_z_ordered);
      let coord = vsm_page_entry_coordinates(page, pages);
      let clip = constants.clip_origin_extent[min(coord.x, ${VSM_MAX_CLIP_LEVELS - 1}u)];
      let page_world = clip.z / f32(max(1u, pages));
      let local_uv = fract(receiver_light_xy / page_world);
      let sub_x = min(7u, u32(max(local_uv.x, 0.0) * 8.0));
      let sub_y = min(3u, u32(max(local_uv.y, 0.0) * 4.0));
      atomicOr(&receiver_minimum_depth[mask_plane + page], 1u << (sub_y * 8u + sub_x));
    }
  }
}

// Bound is negotiated by the CPU before encoding; each endpoint visits <= 3x3
// pages. Gutter-covered taps need no neighbour residency; larger kernels expand demand.
fn record_receiver_footprint(id: vec3u, pair: vec2u) {
  record_receiver_planes(pair);
  if (all(pair == vec2u(VSM_INVALID_SLOT))) { return; }
  let light = receiver_light_xy;
  let pages = constants.dimensions.w;
  if (constants.viewport.w != 0.0) {
    // PCSS / SMRT mode: solar-disk oblique rays drift across 1 adjacent light-space page over long
    // blocker distances (e.g. barcelona tall trees / classroom roof). Request the immediate 4-neighbor
    // cross pages around pair.x at low priority so SMRT stays on VSM_QUERY_FINE instead of falling back
    // to mip-5 coarse pages / expensive full-scene software CWBVH-8!
    let p0 = pair.x;
    if (p0 != VSM_INVALID_SLOT) {
      let c0 = vsm_page_entry_coordinates(p0, pages);
      let level = c0.x;
      let clip = constants.clip_origin_extent[level];
      let base_w = vsm_world_page(light, clip, 0u, pages);
      let offs = array<vec2i, 4>(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
      for (var k = 0u; k < 4u; k++) {
        let nb = base_w + offs[k];
        if (!vsm_world_in_window(nb, clip, 0u, pages)) { continue; }
        let nb_page = vsm_world_page_entry_index(level, 0u, nb, pages);
        if (nb_page != p0 && (constants.viewport.w == 2.0 || receiver_page_may_filter(nb_page))) {
          record_receiver_page(nb_page, 1u);
        }
      }
    }
    return;
  }
  if (constants.footprint.x <= constants.footprint.w) { return; }
  for (var endpoint = 0u; endpoint < 2u; endpoint++) {
    if (pair[endpoint] == VSM_INVALID_SLOT) { continue; }
    let level = vsm_page_entry_coordinates(pair[endpoint], pages).x;
    let clip = constants.clip_origin_extent[level];
    let radius_world = constants.footprint.x * clip.w;
    let lo = vsm_world_page(light - vec2f(radius_world), clip, 0u, pages);
    let hi = vsm_world_page(light + vec2f(radius_world), clip, 0u, pages);
    for (var y = lo.y; y <= hi.y; y++) {
      for (var x = lo.x; x <= hi.x; x++) {
        let world = vec2i(x, y);
        if (!vsm_world_in_window(world, clip, 0u, pages)) { continue; }
        let page = vsm_world_page_entry_index(level, 0u, world, pages);
        if (page != pair[endpoint]) { record_receiver_page(page, select(2u, 1u, endpoint == 1u)); }
      }
    }
  }
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  let pair = receiver_pages(id);
  record_receiver_footprint(id, pair);

  publish_receiver_pages(pair, lane);
}
${FOG_MEDIA_OCCUPANCY_WGSL}
@compute @workgroup_size(8, 8)
fn media_receivers(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  var pair = vec2u(VSM_INVALID_SLOT);
  let coarse_dims = vec3u(40u, 24u, 16u);
  if (fog_is_froxel_enabled(fog_params) && (fog_params.control_and_counts.x & FOG_FLAG_SHADOWS_BIT) != 0u && all(id < coarse_dims)) {
    let uv = (vec2f(id.xy) + 0.5) / vec2f(coarse_dims.xy);
    let slice = (f32(id.z) + 0.5) / f32(coarse_dims.z);
    let depth = fog_froxel_slice_to_depth(slice, fog_params.camera_world_and_near.w, fog_params.grid_dims_and_far.w);
    let point = fog_world_pos_from_uv_depth(uv, depth, fog_params.inv_view_proj, fog_params.camera_world_and_near.xyz);
    // Depth-cull mid-air fog probes behind opaque walls (Reverse-Z: closer >= scene_z; sky == 0.0)
    // so occluded froxels never flood VSM page demand or starve visible surfaces.
    let depth_dims = textureDimensions(receiver_depth);
    let px = clamp(vec2i(uv * vec2f(depth_dims)), vec2i(0), vec2i(depth_dims) - vec2i(1));
    let scene_z = textureLoad(receiver_depth, px, 0);
    let clip = camera.view_projection_matrix * vec4f(point, 1.0);
    let point_z = select(-1.0, clip.z / clip.w, clip.w > 1e-4);
    if (point_z >= scene_z && fog_point_has_media(point, fog_params, &fog_volumes)) {
      pair = project_world_to_pages(point);
      let m_entries = constants.control.x * vsm_entries_per_clip_level(constants.dimensions.w);
      if (constants.viewport.w!=2.0&&arrayLength(&receiver_minimum_depth) >= m_entries * 3u) {
        for (var ep = 0u; ep < 2u; ep++) {
          if (pair[ep] != VSM_INVALID_SLOT) {
            atomicMax(&receiver_minimum_depth[m_entries + pair[ep]], receiver_light_z_ordered);
            atomicStore(&receiver_minimum_depth[m_entries * 2u + pair[ep]], 0xffffffffu);
          }
        }
      }
    }
  }
  publish_receiver_pages(pair, lane);
}
// Conservative receiver bounds union before allocation. Every live transparent
// meshlet reads its source AABB; the distance interval includes both clip
// endpoints and filter expansion. No pixel-depth approximation.
@group(1) @binding(0) var<storage, read_write> receiver_dispatch: array<u32>;
@compute @workgroup_size(1)
fn transparent_prepare() {
  let count = min(meshlet_work.control.count, arrayLength(&meshlet_work.refs));
  let groups = (count + 63u) / 64u;
  receiver_dispatch[0] = min(groups, 65535u);
  receiver_dispatch[1] = (groups + 65534u) / 65535u;
  receiver_dispatch[2] = 1u;
}
@compute @workgroup_size(64)
fn transparent_bounds(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x + id.y * 65535u * 64u;
  if slot >= min(meshlet_work.control.count, arrayLength(&meshlet_work.refs)) { return; }
  let work = meshlet_work.refs[slot];
  if work.instance_slot >= arrayLength(&instances) { return; }
  let instance = instances[work.instance_slot];
  if (instance.flags & 5u) != 5u || eengine_instance_shading_bin_id(instance.flags) < 4u { return; }
  let bound = transparent_receiver_bounds(work, instance.bounds_min.xyz, instance.bounds_max.xyz);
  let transform = constants.light_view * eengine_instance_current_object_to_world(instance);
  var minimum = vec2f(1e30);
  var maximum = vec2f(-1e30);
  var maximum_z = -1e30;
  for (var corner = 0u; corner < 8u; corner++) {
    let point = vec3f(select(bound.low.x, bound.high.x, (corner & 1u) != 0u),
      select(bound.low.y, bound.high.y, (corner & 2u) != 0u),
      select(bound.low.z, bound.high.z, (corner & 4u) != 0u));
    let light = (transform * vec4f(point, 1.0)).xyz;
    minimum = min(minimum, light.xy); maximum = max(maximum, light.xy);
    maximum_z = max(maximum_z, light.z);
  }
  let margin = (max(abs(minimum), abs(maximum)) + vec2f(1.0)) * 0.000004;
  minimum -= margin; maximum += margin;
  let world_transform = eengine_instance_current_object_to_world(instance);
  let center = (world_transform * vec4f((bound.low + bound.high) * 0.5, 1.0)).xyz;
  let half_extent = (bound.high - bound.low) * 0.5;
  let world_radius = abs(world_transform[0].xyz) * half_extent.x + abs(world_transform[1].xyz) * half_extent.y + abs(world_transform[2].xyz) * half_extent.z;
  let distance = length(center - constants.selector.xyz);
  let radius = length(world_radius);
  let pages = constants.dimensions.w;
  let first = vsm_select_clip(max(0.0, distance - radius - (distance + radius + 1.0) * 0.000004), constants.clip_origin_extent[0].z,
    constants.selector.w, constants.control.x, pages);
  let last = min(constants.control.x - 1u, 1u + vsm_select_clip(distance + radius + (distance + radius + 1.0) * 0.000004,
    constants.clip_origin_extent[0].z, constants.selector.w, constants.control.x, pages));
  for (var level = first; level <= last; level++) {
    let clip = constants.clip_origin_extent[level];
    let radius = constants.footprint.x * clip.w;
    let window = vsm_window_minimum(clip, 0u, pages);
    let lo = max(window, vsm_world_page(minimum - vec2f(radius), clip, 0u, pages));
    let hi = min(window + vec2i(i32(pages) - 1), vsm_world_page(maximum + vec2f(radius), clip, 0u, pages));
    for (var y = lo.y; y <= hi.y; y++) {
      for (var x = lo.x; x <= hi.x; x++) {
        let page = vsm_world_page_entry_index(level, 0u, vec2i(x, y), pages);
        if (!receiver_page_may_filter(page)) { continue; }
        mark_requested_page(page);
        if (constants.viewport.w != 0.0) {
          let caster_minimum = select(constants.depth_range.x, constants.caster_depth.x, constants.caster_depth.w != 0.0);
          let blur = vsm_pcss_blur(maximum_z - caster_minimum, maximum_z, constants.viewport.z, constants.pcss_projection);
          atomicMax(&receiver_minimum_depth[page], bitcast<u32>(blur));
        }
        let t_entries = constants.control.x * vsm_entries_per_clip_level(pages);
        if (constants.viewport.w!=2.0&&arrayLength(&receiver_minimum_depth) >= t_entries * 3u) {
          atomicMax(&receiver_minimum_depth[t_entries + page], vsm_ordered_depth(maximum_z));
          atomicStore(&receiver_minimum_depth[t_entries * 2u + page], 0xffffffffu);
        }
        // Saturating benefit avoids wrap from repeated bounds on huge meshes.
        atomicMax(&receiver_priority[page], 1u);
      }
    }
  }
}

fn mark_support_row(level: u32, first: i32, last: i32, row: i32, pages: u32) {
  var column = first;
  while (column <= last) {
    let page = vsm_world_page_entry_index(level, 0u, vec2i(column, row), pages);
    let count = min(min(u32(last - column + 1), 32u - page % 32u), pages - vsm_floor_mod(column, pages));
    let mask = (0xffffffffu >> (32u - count)) << (page % 32u);
    let word = page / 32u;
    let depth_word = ${VSM_SPATIAL_HEADER_WORDS}u + word;
    var qualified_mask = mask;
    if (depth_word < arrayLength(&spatial_coverage)) { qualified_mask &= spatial_coverage[depth_word]; }
    let prior = atomicOr(&requested[word], qualified_mask);
    if (prior == 0u && qualified_mask != 0u) { atomicOr(&demand_words[4u + word / 32u], 1u << (word % 32u)); }
    column += i32(count);
  }
}

fn mark_support_rectangle(level: u32, minimum: vec2i, maximum: vec2i, pages: u32) {
  let window = vsm_window_minimum(constants.clip_origin_extent[level], 0u, pages);
  let lo = max(window, minimum);
  let hi = min(window + vec2i(i32(pages) - 1), maximum);
  for (var row = lo.y; row <= hi.y; row++) {
    mark_support_row(level, lo.x, hi.x, row, pages);
  }
}

@compute @workgroup_size(1)
fn prepare_support() {
  let total = atomicLoad(&demand_words[3]);
  let groups = (total + 1u) / 2u;
  receiver_dispatch[0] = min(groups, 65535u);
  receiver_dispatch[1] = select(0u, (groups + 65534u) / 65535u, groups != 0u);
  receiver_dispatch[2] = select(0u, 1u, groups != 0u);
  receiver_dispatch[3] = total;
}

@compute @workgroup_size(64)
fn expand_support(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (constants.viewport.w == 0.0) { return; }
  let total = atomicLoad(&demand_words[3]);
  let wg_idx = workgroup.x + workgroup.y * grid.x;
  let active_slot = wg_idx * 2u + (lane >> 5u);
  if (active_slot >= total) { return; }
  let summaries = (arrayLength(&receiver_seeds) + 31u) / 32u;
  let word = atomicLoad(&demand_words[4u + summaries + active_slot]);
  if (word >= arrayLength(&receiver_seeds)) { return; }
  let bit = lane & 31u;
  if ((receiver_seeds[word] & (1u << bit)) == 0u) { return; }
  let pages = constants.dimensions.w;
  let page = word * 32u + bit;
  let coordinates = vsm_page_entry_coordinates(page, pages);
  if (coordinates.y != 0u || coordinates.x >= constants.control.x) { return; }
  let blur = bitcast<f32>(atomicLoad(&receiver_minimum_depth[page]));
  if (!(blur > 0.0)) { return; }
  let clip = constants.clip_origin_extent[coordinates.x];
  let page_world = clip.z / f32(pages);
  let texel = page_world / f32(constants.dimensions.z);
  let light_size = constants.viewport.z;
  let spacing = 0.015 + (texel - 0.00390625) * (0.035 - 0.015) / (0.022949219 - 0.00390625);
  let radius = select(spacing*blur,blur,constants.viewport.w==2.0)+texel;
  let window = vsm_window_minimum(clip, 0u, pages);
  let world = window + vec2i(
    i32(vsm_floor_mod(i32(coordinates.z) - window.x, pages)),
    i32(vsm_floor_mod(i32(coordinates.w) - window.y, pages)));
  let expansion = i32(min(ceil(radius / page_world), f32(pages)));
  let box_lo = world - vec2i(expansion);
  let box_hi = world + vec2i(expansion);
  mark_support_rectangle(coordinates.x, box_lo, box_hi, pages);
  if constants.viewport.w==2.0{return;}
  // D3D_SAMPLE_POINT_POSITIONS max(|x|,|y|) == 0.875; skip the 8-tap loop completely whenever
  // the entire sun-disc tap hull already lies inside [world - expansion, world + expansion].
  let max_tap_ext = i32(ceil((0.875 * light_size + texel) / page_world));
  if (max_tap_ext > expansion) {
    let margin = texel / page_world;
    for (var tap = 0u; tap < 8u; tap++) {
      let offset = D3D_SAMPLE_POINT_POSITIONS[tap] * light_size / page_world;
      let first = world + vec2i(floor(offset - vec2f(margin)));
      let last = world + vec2i(ceil(offset + vec2f(margin)));
      if (all(first >= box_lo) && all(last <= box_hi)) { continue; }
      mark_support_rectangle(coordinates.x, first, last, pages);
    }
  }
}
@compute @workgroup_size(64)
fn mark_coarse(@builtin(global_invocation_id) id: vec3u) {
  let pages = constants.dimensions.w;
  let axis = vsm_storage_axis(pages, 5u);
  let level = id.x / (axis * axis);
  if (level >= constants.control.x || constants.depth_range.w == 0.0) {
    return;
  }
  let local = id.x % (axis * axis);
  let clip = constants.clip_origin_extent[level];
  let minimum = vsm_window_minimum(clip, 5u, pages);
  let world = minimum + vec2i(i32(local % axis), i32(local / axis));
  if (!vsm_world_in_window(world, clip, 5u, pages)) {
    return;
  }
  let entry = vsm_world_page_entry_index(level, 5u, world, pages);
  if (!receiver_page_may_filter(entry)) {
    return;
  }
  mark_requested_page(entry);
}

`;

/** Temporary diagnostic specialization. Reuse the exact production receiver
 * predicate/projection and aggregation. Adds 256B pages + 16B atomics, two
 * barriers and one 16B write per group. Raw counts are logical receiver
 * attempts before aggregation, not the new global atomic count. Never time this.
 */
export function vsmReceiverDemandDiagnosticWgsl(): string {
  const begin = VSM_RECEIVER_DEMAND_WGSL.indexOf("@compute @workgroup_size(8, 8, 1)");
  const end = VSM_RECEIVER_DEMAND_WGSL.indexOf("@compute @workgroup_size(64)", begin);
  const original = VSM_RECEIVER_DEMAND_WGSL.slice(begin, end);
  if (begin < 0 || end < 0 || !original.includes("publish_receiver_pages(pair, lane);")) {
    throw new Error("VSM diagnostic receiver specialization no longer matches its producer");
  }
  const main = /* wgsl */ `
@group(0) @binding(7) var<storage, read_write> diagnostic_workgroups: array<vec4u>;
var<workgroup> diagnostic_pages: array<u32, 64>;
var<workgroup> diagnostic_totals: array<atomic<u32>, 4>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u) {
  let pair = receiver_pages(id);
  record_receiver_footprint(id, pair);
  let page = pair.x;
  diagnostic_pages[lane] = page;
  publish_receiver_pages(pair, lane);
  workgroupBarrier();
  if (page != VSM_INVALID_SLOT) {
    var first_page = true;
    var first_word = true;
    for (var previous = 0u; previous < lane; previous++) {
      let other = diagnostic_pages[previous];
      first_page = first_page && other != page;
      first_word = first_word && (other == VSM_INVALID_SLOT || other / 32u != page / 32u);
    }
    atomicAdd(&diagnostic_totals[0], 1u);
    if (first_page) { atomicAdd(&diagnostic_totals[1], 1u); }
    if (first_word) { atomicAdd(&diagnostic_totals[2], 1u); }
  }
  workgroupBarrier();
  if (lane == 0u) {
    let index = group.y * groups.x + group.x;
    let raw = atomicLoad(&diagnostic_totals[0]);
    let pages = atomicLoad(&diagnostic_totals[1]);
    let words = atomicLoad(&diagnostic_totals[2]);
    let global_attempts = atomicLoad(&diagnostic_totals[3]);
    diagnostic_workgroups[index + 1u] = vec4u(raw, pages, words, global_attempts);
    if (index == 0u) {
      diagnostic_workgroups[0] = vec4u(constants.dimensions.xy, constants.control.y, groups.x * groups.y);
    }
  }
}
`;
  // Count both exhausted-probe publication and normal slot publication. This
  // specialization is absent from timed/production shaders.
  const aggregation = VSM_RECEIVER_AGGREGATION_WGSL.replaceAll(
    "atomicOr(&requested[",
    "atomicAdd(&diagnostic_totals[3], 1u);\n    atomicOr(&requested["
  );
  const prefix = VSM_RECEIVER_DEMAND_WGSL.slice(0, begin).replace(VSM_RECEIVER_AGGREGATION_WGSL, aggregation);
  return prefix + main + VSM_RECEIVER_DEMAND_WGSL.slice(end);
}

/** Previous submitted demand owns the sorted active list until the first View
 * clears it. Read-only storage and indirect use share this buffer safely. */
export const VSM_RESET_DEMAND_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> active_words: array<u32>;
@group(0) @binding(1) var<storage, read_write> requested: array<u32>;
@group(0) @binding(2) var<storage, read_write> priority: array<u32>;
@group(0) @binding(3) var<storage, read_write> admitted: array<u32>;
@group(0) @binding(4) var<storage, read_write> peak_priority: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= active_words[3]) { return; }
  let summaries = (arrayLength(&requested) + 31u) / 32u;
  let word = active_words[4u + summaries + id.x];
  var bits = requested[word];
  requested[word] = 0u;
  admitted[word] = 0u;
  while (bits != 0u) {
    let bit = firstTrailingBit(bits);
    bits &= bits - 1u;
    priority[word * 32u + bit] = 0u;
    peak_priority[word * 32u + bit] = 0u;
  }
}
@compute @workgroup_size(64)
fn reset_scores(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= active_words[3]) { return; }
  let summaries = (arrayLength(&requested) + 31u) / 32u;
  let word = active_words[4u + summaries + id.x];
  var bits = requested[word];
  while (bits != 0u) {
    let bit = firstTrailingBit(bits);
    bits &= bits - 1u;
    priority[word * 32u + bit] = 0u;
  }
}
@compute @workgroup_size(64)
fn merge_scores(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= active_words[3]) { return; }
  let summaries = (arrayLength(&requested) + 31u) / 32u;
  let word = active_words[4u + summaries + id.x];
  var bits = requested[word];
  while (bits != 0u) {
    let bit = firstTrailingBit(bits);
    bits &= bits - 1u;
    let page = word * 32u + bit;
    let score = max(peak_priority[page], priority[page]);
    peak_priority[page] = score;
    priority[page] = score;
  }
}
`;
