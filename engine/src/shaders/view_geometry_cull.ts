import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GPU_INSTANCE_GROUP_EMPTY_SLOT, GPU_INSTANCE_GROUP_WGSL } from "../gpu/GpuInstanceGroups.js";
import { GEOMETRY_PRODUCT_GPU_WGSL_V1 } from "../gpu/GeometryProductGpuAbiV1.js";
import { hierarchyShadowLodWgsl } from "./hierarchy_lod.js";
import { SHADOW_TILE_QUERY_WGSL } from "./shadow_tile_domain.js";

export const VIEW_CULL_SETTINGS_WORDS = 12;
export const VIEW_CULL_SETTINGS_BYTES = VIEW_CULL_SETTINGS_WORDS * 4;

const CULL_SETTINGS_WGSL = /* wgsl */ `
struct ViewCullSettings {
  // x: group_count, y: high_water, z: max_groups_per_dim, w: mode_bits (bit0=patch_mode, bit1=shadow_mode)
  counts: vec4u,
  // x: required_flags, y: excluded_flags, z: visible_groups_capacity, w: visible_slots_capacity
  flags: vec4u,
  // x: conservative world-space wind displacement pad (meters),
  // y: reserved, z: impostor_switch_pixels (0 disables), w: impostor_hysteresis [0, 0.45]
  wind: vec4f,
}

struct VisibleIndexList {
  count: atomic<u32>,
  items: array<u32>,
}

struct VisibleIndexListRead {
  count: u32,
  items: array<u32>,
}

fn cull_write_dispatch_2d(
  out: ptr<storage, array<u32>, read_write>,
  offset: u32,
  groups: u32,
  max_dim: u32
) {
  let limit = max(max_dim, 1u);
  let x = min(groups, limit);
  (*out)[offset] = x;
  (*out)[offset + 1u] = (groups + max(x, 1u) - 1u) / max(x, 1u);
  (*out)[offset + 2u] = 1u;
  (*out)[offset + 3u] = 0u;
}
`;

const FRUSTUM_AABB_TEST_WGSL = /* wgsl */ `
fn cull_world_aabb_visible(
  world_min: vec3f,
  world_max: vec3f,
  view: ptr<uniform, EEngineHierarchyView>,
  static_only: bool
) -> bool {
  let center = (world_min + world_max) * 0.5;
  let extent = (world_max - world_min) * 0.5;
  if ((*view).orthographic.w != 0.0 && !hierarchy_shadow_aabb_requested_layer(world_min, world_max, static_only)) {
    return false;
  }
  for (var i = 0u; i < 6u; i++) {
    let plane = (*view).frustum_planes[i];
    let guard = (dot(abs(plane.xyz), abs(center)) + abs(plane.w)) * 0.0000019073486328125;
    if (dot(plane.xyz, center) + plane.w + dot(abs(plane.xyz), extent) < -guard) {
      return false;
    }
  }
  return true;
}
`;

/**
 * Coarse 64-instance spatial group frustum/shadow/flag pre-cull.
 * Shadow views short-circuit immediately when VSM selected 0 dirty pages.
 */
export const VIEW_GEOMETRY_CULL_GROUPS_WGSL = /* wgsl */ `
${GPU_INSTANCE_GROUP_WGSL}
${hierarchyShadowLodWgsl()}
${SHADOW_TILE_QUERY_WGSL.replace("@group(2) @binding(15)", "@group(0) @binding(3)")}
${CULL_SETTINGS_WGSL}
${FRUSTUM_AABB_TEST_WGSL}

@group(0) @binding(0) var<uniform> view: EEngineHierarchyView;
@group(0) @binding(1) var<uniform> cull: ViewCullSettings;
@group(0) @binding(2) var<storage, read> groups: array<EEngineInstanceGroup>;
@group(0) @binding(4) var<storage, read_write> visible_groups: VisibleIndexList;

var<workgroup> group_has_work: u32;
var<workgroup> group_prefix: array<u32, 64>;
var<workgroup> group_base: u32;

@compute @workgroup_size(64)
fn cull_groups(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    let shadow_active = (cull.counts.w & 2u) == 0u || shadow_domain_any_selected();
    group_has_work = select(0u, 1u, shadow_active);
  }
  workgroupBarrier();
  if (workgroupUniformLoad(&group_has_work) == 0u) {
    return;
  }

  let group_id = (workgroup.x + workgroup.y * grid.x) * 64u + lane;
  var keep = 0u;
  if (group_id < cull.counts.x && group_id < arrayLength(&groups)) {
    let group = groups[group_id];
    let count = eengine_instance_group_count(group);
    let flags_union = group.flags_union;
    let flags_and = eengine_instance_group_flags_and(group);
    let required = cull.flags.x;
    let excluded = cull.flags.y & 0xffffu;
    if (
      count > 0u &&
      (flags_union & ${GPU_INSTANCE_FLAGS.Active}u) != 0u &&
      (flags_union & required) == required &&
      (flags_and & excluded) == 0u
    ) {
      let is_shadow = view.orthographic.w != 0.0;
      let group_has_wind = (flags_union & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u;
      let wind_pad = select(
        select(0.0, max(cull.wind.x, 0.0), group_has_wind),
        select(0.0, max(shadow_tiles.wpo_control.z, 0.0), group_has_wind),
        is_shadow
      );
      let static_only = is_shadow && !group_has_wind;
      if (
        eengine_instance_group_unbounded(group) ||
        cull_world_aabb_visible(group.aabb_min - vec3f(wind_pad), group.aabb_max + vec3f(wind_pad), &view, static_only)
      ) {
        keep = 1u;
      }
    }
  }

  group_prefix[lane] = keep;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    var add = 0u;
    if (lane >= stride) {
      add = group_prefix[lane - stride];
    }
    workgroupBarrier();
    group_prefix[lane] += add;
    workgroupBarrier();
  }

  if (lane == 0u) {
    let total = group_prefix[63u];
    if (total != 0u) {
      group_base = atomicAdd(&visible_groups.count, total);
    } else {
      group_base = 0u;
    }
  }
  workgroupBarrier();

  if (keep != 0u) {
    let dst = group_base + group_prefix[lane] - 1u;
    if (dst < cull.flags.z && dst < arrayLength(&visible_groups.items)) {
      visible_groups.items[dst] = group_id;
    }
  }
}
`;

/**
 * Translates GPU-compacted visible group / visible slot / patch slot counts into
 * 2D indirect compute dispatch arguments (zero workgroups when count == 0).
 */
export const VIEW_GEOMETRY_CULL_PREPARE_WGSL = /* wgsl */ `
${CULL_SETTINGS_WGSL}

@group(0) @binding(0) var<uniform> cull: ViewCullSettings;
@group(0) @binding(1) var<storage, read> visible_groups: VisibleIndexListRead;
@group(0) @binding(2) var<storage, read> visible_slots: VisibleIndexListRead;
@group(0) @binding(3) var<storage, read> patch_slots: VisibleIndexListRead;
@group(0) @binding(4) var<storage, read_write> cull_dispatch: array<u32>;

@compute @workgroup_size(1)
fn prepare_cull_instances_dispatch() {
  let group_count = min(visible_groups.count, cull.flags.z);
  cull_write_dispatch_2d(&cull_dispatch, 0u, group_count, cull.counts.z);
}

@compute @workgroup_size(1)
fn prepare_snapshot_dispatch() {
  let patch_mode = (cull.counts.w & 1u) != 0u;
  let raw_count = select(visible_slots.count, patch_slots.count, patch_mode);
  let slot_count = min(raw_count, cull.flags.w);
  let groups = (slot_count + 63u) / 64u;
  cull_write_dispatch_2d(&cull_dispatch, 4u, groups, cull.counts.z);
}
`;

/**
 * Fine per-instance frustum/shadow/flag cull, dispatched indirectly with one
 * 64-lane workgroup per surviving spatial group. Populates `visible_bitmap`,
 * `visible_slots`, and (for shadow patch views) offscreen `patch_slots`.
 */
export const VIEW_GEOMETRY_CULL_INSTANCES_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${hierarchyShadowLodWgsl()}
${SHADOW_TILE_QUERY_WGSL.replace("@group(2) @binding(15)", "@group(0) @binding(4)")}
${CULL_SETTINGS_WGSL}

@group(0) @binding(0) var<uniform> view: EEngineHierarchyView;
@group(0) @binding(1) var<uniform> cull: ViewCullSettings;
@group(0) @binding(2) var<storage, read> group_members: array<u32>;
@group(0) @binding(3) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(5) var<storage, read> visible_groups: VisibleIndexListRead;
@group(0) @binding(6) var<storage, read> main_visible_bitmap: array<u32>;
@group(0) @binding(7) var<storage, read_write> visible_slots: VisibleIndexList;
@group(0) @binding(8) var<storage, read_write> patch_slots: VisibleIndexList;
@group(0) @binding(9) var<storage, read_write> visible_bitmap: array<atomic<u32>>;

var<workgroup> instance_prefix: array<vec2u, 64>;
var<workgroup> instance_base: vec2u;

fn cull_instance_bounds_visible(low: vec3f, high: vec3f, transform: mat4x4f, wind_pad: f32, static_only: bool) -> bool {
  if (any(low != low) || any(high != high) || any(high < low)) {
    return true;
  }
  let center = (low + high) * 0.5;
  let extent = (high - low) * 0.5;
  let world = (transform * vec4f(center, 1.0)).xyz;
  let absolute =
    abs(transform[0].xyz) * abs(center.x) +
    abs(transform[1].xyz) * abs(center.y) +
    abs(transform[2].xyz) * abs(center.z) +
    abs(transform[3].xyz);
  let radius =
    abs(transform[0].xyz) * extent.x +
    abs(transform[1].xyz) * extent.y +
    abs(transform[2].xyz) * extent.z +
    absolute * 0.0000019073486328125 +
    vec3f(wind_pad);
  if (any(world != world) || any(radius != radius) || any(abs(world) >= vec3f(1e19))) {
    return true;
  }
  if (view.orthographic.w != 0.0 && !hierarchy_shadow_aabb_requested_layer(world - radius, world + radius, static_only)) {
    return false;
  }
  for (var i = 0u; i < 6u; i++) {
    let plane = view.frustum_planes[i];
    let guard = (dot(abs(plane.xyz), abs(world)) + abs(plane.w)) * 0.0000019073486328125;
    if (dot(plane.xyz, world) + plane.w + dot(abs(plane.xyz), radius) < -guard) {
      return false;
    }
  }
  return true;
}

@compute @workgroup_size(64)
fn cull_instances(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let visible_index = workgroup.x + workgroup.y * grid.x;
  let visible_group_count = min(visible_groups.count, cull.flags.z);
  if (visible_index >= visible_group_count || visible_index >= arrayLength(&visible_groups.items)) {
    return;
  }

  let group_id = visible_groups.items[visible_index];
  let member_index = group_id * 64u + lane;
  var slot = ${GPU_INSTANCE_GROUP_EMPTY_SLOT}u;
  var keep = 0u;
  var needs_patch = 0u;

  if (member_index < arrayLength(&group_members)) {
    slot = group_members[member_index];
  }
  if (slot != ${GPU_INSTANCE_GROUP_EMPTY_SLOT}u && slot < cull.counts.y && slot < arrayLength(&source)) {
    let instance = source[slot];
    let flags_ok =
      eengine_instance_active(instance) &&
      (instance.flags & cull.flags.x) == cull.flags.x &&
      (instance.flags & cull.flags.y) == 0u;
    if (flags_ok) {
      let transform = eengine_instance_current_object_to_world(instance);
      var wind_pad = select(0.0, max(cull.wind.x, 0.0), (instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u);
      var static_only = false;
      var shadow_foliage_culled = false;
      if (view.orthographic.w != 0.0) {
        let wpo_w = shadow_wpo_weight(transform[3].xyz, instance.flags);
        wind_pad = max(shadow_tiles.wpo_control.z, 0.0) * wpo_w;
        static_only = wpo_w <= 0.0;
        let max_at_dist = shadow_alpha_tested_max_dist();
        if (max_at_dist > 0.0 && (instance.flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u) {
          let ws = hierarchy_transform_sphere(instance.bounds_sphere, transform);
          let cam_dist = length(ws.center - shadow_tiles.wpo_origin_dist.xyz) - ws.radius;
          if (cam_dist > max_at_dist) {
            shadow_foliage_culled = true;
          }
        }
      }
      if (!shadow_foliage_culled && cull_instance_bounds_visible(instance.bounds_min.xyz, instance.bounds_max.xyz, transform, wind_pad, static_only)) {
        let word = slot >> 5u;
        let bit = 1u << (slot & 31u);
        let is_main_perspective =
          (cull.counts.w & 3u) == 0u && view.orthographic.y == 0.0 && view.orthographic.w == 0.0;
        var route_impostor = false;
        var small_culled = false;
        if (is_main_perspective) {
          let has_imp = (instance.flags & ${GPU_INSTANCE_FLAGS.HasImpostor}u) != 0u;
          let need_proj = (has_imp && cull.wind.z > 0.0) || (!has_imp && cull.wind.y > 0.0);
          if (need_proj) {
            let world_sphere = hierarchy_transform_sphere(instance.bounds_sphere, transform);
            let dist = length(world_sphere.center - view.camera_position.xyz);
            let proj_scale = view.sse.y * abs(view.sse.z) * 0.5;
            let proj_px = (world_sphere.radius * 2.0 * proj_scale) / max(dist, 0.01);
            if (has_imp && cull.wind.z > 0.0) {
              let was_impostor =
                word < arrayLength(&main_visible_bitmap) && (main_visible_bitmap[word] & bit) != 0u;
              let h = clamp(cull.wind.w, 0.0, 0.45);
              let low = cull.wind.z * (1.0 - h);
              let high = cull.wind.z * (1.0 + h);
              route_impostor = select(proj_px < low, proj_px <= high, was_impostor);
            } else if (!has_imp && cull.wind.y > 0.0 && world_sphere.radius > 0.0 && proj_px < cull.wind.y) {
              small_culled = true;
            }
          }
        }
        if (route_impostor) {
          if ((instance.flags & ${GPU_INSTANCE_FLAGS.ImpostorProxyFollower}u) == 0u) {
            needs_patch = 1u;
          }
        } else if (!small_culled) {
          keep = 1u;
          if (word < arrayLength(&visible_bitmap)) {
            atomicOr(&visible_bitmap[word], bit);
          }
          if ((cull.counts.w & 1u) != 0u) {
            let already_main =
              word < arrayLength(&main_visible_bitmap) && (main_visible_bitmap[word] & bit) != 0u;
            needs_patch = select(1u, 0u, already_main);
          }
        }
      }
    }
  }

  instance_prefix[lane] = vec2u(keep, needs_patch);
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    var add = vec2u(0u);
    if (lane >= stride) {
      add = instance_prefix[lane - stride];
    }
    workgroupBarrier();
    instance_prefix[lane] += add;
    workgroupBarrier();
  }

  if (lane == 0u) {
    let total = instance_prefix[63u];
    var base_visible = 0u;
    var base_patch = 0u;
    if (total.x != 0u) {
      base_visible = atomicAdd(&visible_slots.count, total.x);
    }
    if (total.y != 0u) {
      base_patch = atomicAdd(&patch_slots.count, total.y);
    }
    instance_base = vec2u(base_visible, base_patch);
  }
  workgroupBarrier();

  if (keep != 0u) {
    let dst = instance_base.x + instance_prefix[lane].x - 1u;
    if (dst < cull.flags.w && dst < arrayLength(&visible_slots.items)) {
      visible_slots.items[dst] = slot;
    }
  }
  if (needs_patch != 0u) {
    let dst = instance_base.y + instance_prefix[lane].y - 1u;
    if (dst < cull.flags.w && dst < arrayLength(&patch_slots.items)) {
      patch_slots.items[dst] = slot;
    }
  }
}
`;

/**
 * Direct GPU-driven Wave 0 root-seed emission from compacted `visible_slots[]`.
 * Dispatches O(N_visible) threads (0 workgroups when `visible_slots.count == 0`),
 * resolving each visible instance's relocated root node IDs directly from the
 * Geometry Product metadata heap. Single-batch views set `batch.x = 0xffffffff`
 * to skip per-slot batch filtering; multi-batch views match `slot_batch[slot]`.
 */
export const VIEW_GEOMETRY_EMIT_SEEDS_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_PRODUCT_GPU_WGSL_V1}

struct SelectionSettings {
  // x: batch_filter (0xffffffff = all visible slots), y: visible_slots_capacity, z: ref_capacity, w: mode
  batch: vec4u,
  reject: vec4u,
  frame: vec4u,
  previous_world_to_clip: mat4x4f,
  // x: node_capacity, y: reserved, z: frontier_word_base, w: max_groups_per_dim
  tasks: vec4u,
}

struct TraversalTasks {
  header: array<atomic<u32>, 16>,
  records: array<vec4u>,
}

struct VisibleIndexListRead {
  count: u32,
  items: array<u32>,
}

@group(0) @binding(0) var<uniform> selection: SelectionSettings;
@group(0) @binding(1) var<storage, read> metadata: array<u32>;
@group(0) @binding(2) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(3) var<storage, read> visible_slots: VisibleIndexListRead;
@group(0) @binding(4) var<storage, read> slot_batch: array<u32>;
@group(0) @binding(5) var<storage, read_write> tasks: TraversalTasks;
@group(1) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;

var<workgroup> seed_prefix: array<u32, 64>;
var<workgroup> seed_base: u32;

@compute @workgroup_size(1)
fn prepare_emit_seeds_dispatch() {
  atomicStore(&tasks.header[0], 0u);
  let slot_count = min(visible_slots.count, selection.batch.y);
  let groups = (slot_count + 63u) / 64u;
  let limit = max(selection.tasks.w, 1u);
  let x = min(groups, limit);
  dispatch_arguments[0] = x;
  dispatch_arguments[1] = (groups + max(x, 1u) - 1u) / max(x, 1u);
  dispatch_arguments[2] = 1u;
  dispatch_arguments[3] = 0u;
}

@compute @workgroup_size(64)
fn emit_visible_seeds(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let at = (workgroup.x + workgroup.y * grid.x) * 64u + lane;
  let slot_count = min(visible_slots.count, selection.batch.y);
  var slot = 0u;
  var geometry = 0u;
  var root_word_offset = 0u;
  var root_count = 0u;
  var asset_valid = false;

  if (at < slot_count && at < arrayLength(&visible_slots.items)) {
    slot = visible_slots.items[at];
    let in_batch =
      selection.batch.x == 0xffffffffu ||
      (slot < arrayLength(&slot_batch) && slot_batch[slot] == selection.batch.x);
    if (in_batch && slot < arrayLength(&source)) {
      let instance = source[slot];
      geometry = instance.geometry_record_index;
      let asset = eengine_geometry_product_resolve_asset_v1(
        &metadata,
        geometry,
        eengine_instance_geometry_generation(instance)
      );
      if (
        asset.valid &&
        asset.root_word_offset <= arrayLength(&metadata) &&
        asset.root_count <= arrayLength(&metadata) - asset.root_word_offset
      ) {
        asset_valid = true;
        root_word_offset = asset.root_word_offset;
        root_count = asset.root_count;
      } else {
        // Fail-closed sentinel so select_nodes records status |= 1u.
        root_count = 1u;
      }
    }
  }

  seed_prefix[lane] = root_count;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    var add = 0u;
    if (lane >= stride) {
      add = seed_prefix[lane - stride];
    }
    workgroupBarrier();
    seed_prefix[lane] += add;
    workgroupBarrier();
  }

  if (lane == 0u) {
    let total = seed_prefix[63u];
    if (total != 0u) {
      seed_base = atomicAdd(&tasks.header[0], total);
    } else {
      seed_base = 0u;
    }
  }
  workgroupBarrier();

  if (root_count != 0u) {
    let dst_base = seed_base + seed_prefix[lane] - root_count;
    let max_records = min(selection.tasks.x, arrayLength(&tasks.records));
    for (var root_index = 0u; root_index < root_count; root_index++) {
      let dst = dst_base + root_index;
      if (dst < max_records) {
        var root_node = 0xffffffffu;
        if (asset_valid) {
          root_node = metadata[root_word_offset + root_index];
        }
        tasks.records[dst] = vec4u(slot, geometry, root_node, 0u);
      }
    }
  }
}
`;
