import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL, viewGeometryWideCounterAdd } from "../gpu/ViewGeometryAbi.js";
import { VIRTUAL_GEOMETRY_PRODUCT_WGSL } from "./virtual_geometry_product.js";
import { hierarchyShadowLodWgsl } from "./hierarchy_lod.js";
import { HZB_FOOTPRINT_WGSL } from "./hzb_footprint.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "./resident_geometry.js";
import { GEOMETRY_PAGE_DEMAND_WGSL } from "../gpu/GeometryPageDemandAbiV1.js";
import { SHADOW_TILE_QUERY_WGSL } from "./shadow_tile_domain.js";

/** Finite dispatch-ordered node wavefront and packed group/cluster tasks.
 * Eight group ranges share each 64-lane cluster tile. No global polling, device address
 * or wave-width assumption. Each group reserves its compact 8B refs once.
 * Predicted rejections retain disjoint node continuations for same-frame HZB.
 * Queue capacity is a GPU fact (review 10.20): work a full node, group or ref
 * queue cannot hold is dropped and counted in traversal_dropped, never a
 * failed frame; the renderer widens SSE while drops continue. */
export function viewGeometrySelectionWgsl(banks: number): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${VIRTUAL_GEOMETRY_PRODUCT_WGSL}
${hierarchyShadowLodWgsl()}
${HZB_FOOTPRINT_WGSL}
${residentGeometryBanks(0, 8, banks)}
${RESIDENT_GEOMETRY_WGSL}
${GEOMETRY_PAGE_DEMAND_WGSL}
${SHADOW_TILE_QUERY_WGSL.replace("@group(2) @binding(15)", "@group(1) @binding(3)")}
struct SelectionSettings {
  // seed first/count, ref capacity, mode (0 first, 1 recovery)
  batch: vec4u,
  // reject arena first/capacity, count-word, prediction enabled
  reject: vec4u,
  // frame generation, required flags, excluded flags, feedback epoch
  frame: vec4u,
  previous_world_to_clip: mat4x4f,
  // node/group capacity, wind_max_disp (f32 bits), frontier word base, maxGroupsPerDim
  tasks: vec4u,
}
@group(0) @binding(0) var<uniform> view: EEngineHierarchyView;
@group(0) @binding(1) var<uniform> selection: SelectionSettings;
@group(0) @binding(2) var<storage, read> metadata: array<u32>;
@group(0) @binding(3) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(4) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
struct TraversalTasks {
  // node counts[2], group count, ping-pong phase; twelve reserved words
  header: array<atomic<u32>, 16>,
  records: array<vec4u>,
}
@group(0) @binding(5) var<storage, read_write> tasks: TraversalTasks;
@group(0) @binding(6) var<storage, read_write> output: ViewClusterQueue;
// First words are per-batch atomic counts, followed by 8-word reject records.
@group(0) @binding(7) var<storage, read_write> rejected: array<atomic<u32>>;
@group(1) @binding(0) var hzb: texture_2d<f32>;
@group(1) @binding(1) var<storage, read_write> demand: array<atomic<u32>>;
@group(1) @binding(2) var<storage, read_write> demand_mask: EEngineGeometryPageDemandMaskV1;
// Only begin/advance bind this group. Indirect consumers have a two-group
// pipeline layout, so storage and indirect never overlap in one dispatch.
@group(2) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;

var<workgroup> node_prefix: array<vec2u, 64>;
var<workgroup> node_base: vec2u;
var<workgroup> local_count: atomic<u32>;
var<workgroup> append_base: u32;
var<workgroup> rejected_mask: array<atomic<u32>, 32>;
var<workgroup> fail_open_group: array<u32, 8>;
var<workgroup> group_recovered_mask: atomic<u32>;
var<workgroup> task_valid: u32;

fn selection_frontier_node(node: u32) -> bool {
  let word = selection.tasks.z + node / 32u;
  return (tasks.records[word / 4u][word & 3u] & (1u << (node & 31u))) != 0u;
}

fn selection_wind_pad(flags: u32) -> f32 {
  if ((flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) == 0u) {
    return 0.0;
  }
  return max(bitcast<f32>(selection.tasks.y), 0.0);
}

fn selection_bounds_visible_precomputed(
  low: vec3f,
  high: vec3f,
  transform: mat4x4f,
  abs_t0: vec3f,
  abs_t1: vec3f,
  abs_t2: vec3f,
  abs_t3: vec3f,
  wind_pad: f32,
  static_only: bool
) -> bool {
  let center = (low + high) * 0.5;
  let extent = (high - low) * 0.5;
  let world = (transform * vec4f(center, 1.0)).xyz;
  let absolute = abs_t0 * abs(center.x) + abs_t1 * abs(center.y) + abs_t2 * abs(center.z) + abs_t3;
  let radius = abs_t0 * extent.x + abs_t1 * extent.y + abs_t2 * extent.z +
    absolute * 0.0000019073486328125 + vec3f(wind_pad);
  if (view.orthographic.w != 0.0 && !hierarchy_shadow_requested_layer(EEngineWorldSphere(world, length(radius)), static_only)) {
    return false;
  }
  for (var i = 0u; i < 6u; i++) {
    let plane = view.frustum_planes[i];
    let guard = (dot(abs(plane.xyz), abs(world)) + abs(plane.w)) * 0.0000019073486328125;
    if dot(plane.xyz, world) + plane.w + dot(abs(plane.xyz), radius) < -guard { return false; }
  }
  return true;
}
fn selection_bounds_visible(low: vec3f, high: vec3f, transform: mat4x4f, wind_pad: f32, static_only: bool) -> bool {
  return selection_bounds_visible_precomputed(
    low, high, transform,
    abs(transform[0].xyz), abs(transform[1].xyz), abs(transform[2].xyz), abs(transform[3].xyz),
    wind_pad, static_only
  );
}
fn selection_cone_occluded(low: vec3f, high: vec3f, cone: u32, eye_obj: vec3f) -> bool {
  let unpacked = unpack4x8snorm(cone);
  let center = (low + high) * 0.5;
  let radius = length((high - low) * 0.5);
  let to_center = center - eye_obj;
  let dist = length(to_center);
  if !(dist > radius) { return false; }
  let guard = (dist + radius + length(eye_obj)) * 1e-4;
  return dot(to_center, unpacked.xyz) >= unpacked.w * dist + radius + guard;
}
fn selection_hzb_clip_matrix(instance: EEngineFrameInstanceRecord, transform: mat4x4f) -> mat4x4f {
  if selection.batch.w != 0u {
    return instance.object_to_clip;
  }
  var prev_model = transform;
  if !eengine_instance_motion_identity(instance.source) {
    prev_model = eengine_instance_previous_from_current(instance.source) * transform;
  }
  return selection.previous_world_to_clip * prev_model;
}
fn selection_occluded_clip(low: vec3f, high: vec3f, clip_mat: mat4x4f) -> bool {
  let d = high - low;
  let dx = clip_mat[0] * d.x;
  let dy = clip_mat[1] * d.y;
  let dz = clip_mat[2] * d.z;
  let c000 = clip_mat * vec4f(low, 1.0);
  var uv_min = vec2f(1.0);
  var uv_max = vec2f(0.0);
  var nearest = 0.0;
  for (var zi = 0u; zi < 2u; zi++) {
    let base = select(c000, c000 + dz, zi != 0u);
    let c0 = base;
    let c1 = base + dx;
    let c2 = base + dy;
    let c3 = c1 + dy;
    if any(abs(c0) >= vec4f(3.402823466e38)) || any(c0 != c0) || c0.w <= 1e-6 || c0.z > c0.w || c0.z < 0.0 ||
       any(abs(c1) >= vec4f(3.402823466e38)) || any(c1 != c1) || c1.w <= 1e-6 || c1.z > c1.w || c1.z < 0.0 ||
       any(abs(c2) >= vec4f(3.402823466e38)) || any(c2 != c2) || c2.w <= 1e-6 || c2.z > c2.w || c2.z < 0.0 ||
       any(abs(c3) >= vec4f(3.402823466e38)) || any(c3 != c3) || c3.w <= 1e-6 || c3.z > c3.w || c3.z < 0.0 {
      return false;
    }
    let iw0 = 1.0 / c0.w; let uv0 = c0.xy * iw0 * vec2f(0.5, -0.5) + vec2f(0.5);
    let iw1 = 1.0 / c1.w; let uv1 = c1.xy * iw1 * vec2f(0.5, -0.5) + vec2f(0.5);
    let iw2 = 1.0 / c2.w; let uv2 = c2.xy * iw2 * vec2f(0.5, -0.5) + vec2f(0.5);
    let iw3 = 1.0 / c3.w; let uv3 = c3.xy * iw3 * vec2f(0.5, -0.5) + vec2f(0.5);
    uv_min = min(uv_min, min(min(uv0, uv1), min(uv2, uv3)));
    uv_max = max(uv_max, max(max(uv0, uv1), max(uv2, uv3)));
    nearest = max(nearest, max(max(c0.z * iw0, c1.z * iw1), max(c2.z * iw2, c3.z * iw3)));
  }
  // Bounds outside the viewport cannot borrow clamped edge occlusion.
  if any(uv_min < vec2f(0.0)) || any(uv_max > vec2f(1.0)) { return false; }
  return nearest + 1e-6 < hzb_footprint_min_depth(hzb, uv_min, uv_max);
}
fn selection_group_word(asset: EEngineGeometryProductResolvedAssetV1, global_group: u32) -> u32 {
  return asset.group_word_offset + (global_group - metadata[asset.asset_word_offset + 22u]) * 24u;
}
fn selection_group_error_scaled(asset: EEngineGeometryProductResolvedAssetV1, global_group: u32, transform: mat4x4f, scale: f32) -> f32 {
  let at = selection_group_word(asset, global_group) + 4u;
  let sphere = bitcast<vec4f>(vec4u(metadata[at + 8u], metadata[at + 9u], metadata[at + 10u], metadata[at + 11u]));
  return hierarchy_projected_error_pixels(bitcast<f32>(metadata[at + 7u]),
    hierarchy_transform_sphere(sphere, transform), scale, &view);
}
fn selection_group_error(asset: EEngineGeometryProductResolvedAssetV1, global_group: u32, transform: mat4x4f) -> f32 {
  return selection_group_error_scaled(asset, global_group, transform, hierarchy_conservative_scale(transform));
}
fn selection_demand(asset: EEngineGeometryProductResolvedAssetV1, page: u32, usage: bool, error_pixels: f32) {
  let priority = eengine_geometry_demand_priority(error_pixels, view.sse.x, view.limits.z);
  if !eengine_geometry_page_demand_accumulate(&demand, &demand_mask, view.limits.w,
    asset.page_begin + page, asset.product_table_slot, asset.product_generation, page,
    priority, view.limits.z, usage) {
    atomicOr(&output.control.status, 2u);
  }
}
// Optimization pressure is fail-open. A refused continuation stays in the
// first pass; rejected work is never discarded to satisfy an arena budget.
fn selection_reject(instance_slot: u32, geometry: u32, node: u32, mask: vec4u, kind: u32) -> bool {
  let index = atomicAdd(&rejected[selection.reject.z], 1u);
  if index >= selection.reject.y {
    atomicAdd(&output.control.reject_pressure, 1u);
    return false;
  }
  let at = selection.reject.x + index * 8u;
  atomicStore(&rejected[at], instance_slot);
  atomicStore(&rejected[at + 1u], geometry);
  atomicStore(&rejected[at + 2u], node);
  for (var i = 0u; i < 4u; i++) { atomicStore(&rejected[at + 3u + i], mask[i]); }
  atomicStore(&rejected[at + 7u], kind);
  atomicAdd(&output.control.predicted_nodes, 1u);
  return true;
}
fn selection_dispatch(at: u32, count: u32, width: u32) {
  let groups = (count + width - 1u) / width;
  let x = min(groups, view.limits.x);
  dispatch_arguments[at] = x;
  dispatch_arguments[at + 1u] = (groups + max(x, 1u) - 1u) / max(x, 1u);
  dispatch_arguments[at + 2u] = 1u;
}
@compute @workgroup_size(1)
fn begin_packet_selection() {
  atomicStore(&output.control.count, 0u);
  var count = 0u;
  if (selection.batch.w == 0u) {
    let raw_count = atomicLoad(&tasks.header[0]);
    if (raw_count > selection.tasks.x) {
      atomicAdd(&output.control.traversal_dropped, raw_count - selection.tasks.x);
    }
    count = min(raw_count, selection.tasks.x);
  } else {
    count = min(atomicLoad(&rejected[selection.reject.z]), selection.reject.y);
  }
  atomicStore(&tasks.header[0], count);
  atomicStore(&tasks.header[1], 0u);
  atomicStore(&tasks.header[2], 0u);
  atomicStore(&tasks.header[3], 0u);
  atomicStore(&tasks.header[4], 0u);
  selection_dispatch(0u, count, 64u);
  selection_dispatch(4u, 0u, 8u);
}
@compute @workgroup_size(1)
fn advance_wave() {
  let old = atomicLoad(&tasks.header[3]);
  let next = old ^ 1u;
  atomicStore(&tasks.header[old], 0u);
  atomicStore(&tasks.header[3], next);
  atomicAdd(&tasks.header[4], 1u);
  selection_dispatch(0u, atomicLoad(&tasks.header[next]), 64u);
  selection_dispatch(4u, atomicLoad(&tasks.header[2]), 8u);
}
@compute @workgroup_size(64)
fn select_nodes(@builtin(workgroup_id) workgroup: vec3u, @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  let task = (workgroup.x + workgroup.y * grid.x) * 64u + lane;
  let phase = atomicLoad(&tasks.header[3]);
  let wave = atomicLoad(&tasks.header[4]);
  var seed = vec4u(0u);
  var children = 0u;
  var child_begin = 0u;
  var group_task = 0u;
  if task < min(atomicLoad(&tasks.header[phase]), selection.tasks.x) {
    if wave == 0u && selection.batch.w != 0u {
      let at = selection.reject.x + task * 8u;
      seed = vec4u(atomicLoad(&rejected[at]), atomicLoad(&rejected[at + 1u]), atomicLoad(&rejected[at + 2u]),
        select(0u, at, atomicLoad(&rejected[at + 7u]) == 1u));
    } else {
      seed = tasks.records[phase * selection.tasks.x + task];
    }
    let instance = instances[seed.x];
    let transform = eengine_instance_current_object_to_world(instance.source);
    let asset = eengine_geometry_product_resolve_asset_v1(&metadata, seed.y, eengine_instance_geometry_generation(instance.source));
    let node = eengine_virtual_hierarchy_node_v1(&metadata, asset, seed.z);
    let valid = eengine_instance_active(instance.source) && instance.generation == selection.frame.x &&
      (instance.source.flags & selection.frame.y) == selection.frame.y && (instance.source.flags & selection.frame.z) == 0u;
    let shadow_mode = view.orthographic.w != 0.0;
    let effective_sse = select(
      view.sse.x,
      view.sse.x * shadow_alpha_tested_lod_scale(),
      shadow_mode && (instance.source.flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u
    );
    var node_wind_pad = selection_wind_pad(instance.source.flags);
    var node_static_only = false;
    if (shadow_mode) {
      let node_shadow_wpo = shadow_wpo_weight(transform[3].xyz, instance.source.flags);
      node_wind_pad = max(shadow_tiles.wpo_control.z, 0.0) * node_shadow_wpo;
      node_static_only = node_shadow_wpo <= 0.0;
    }
    if !asset.valid || !node.valid { atomicOr(&output.control.status, 1u); }
    else if valid && selection_frontier_node(seed.z) && selection_bounds_visible(node.bounds_min, node.bounds_max, transform, node_wind_pad, node_static_only) &&
      (((instance.source.flags & 64u) != 0u) || hierarchy_projected_error_pixels(node.max_parent_error, hierarchy_transform_sphere(node.bounds_sphere, transform),
        hierarchy_conservative_scale(transform), &view) > effective_sse) {
      var visible = true;
      if (selection.batch.w != 0u || selection.reject.w != 0u) &&
        selection_wind_pad(instance.source.flags) <= 0.0 &&
        (selection.batch.w != 0u || eengine_instance_motion_valid(instance.source)) &&
        selection_occluded_clip(node.bounds_min, node.bounds_max, selection_hzb_clip_matrix(instance, transform)) {
        if selection.batch.w != 0u { visible = false; }
        else { visible = !selection_reject(seed.x, seed.y, seed.z, vec4u(0xffffffffu), 0u); }
      }
      if visible {
        if eengine_virtual_node_is_group_v1(node) {
          let group_id = eengine_virtual_node_group_id_v1(node);
          let group = eengine_virtual_group_v1(&metadata, asset, group_id);
          if !group.valid { atomicOr(&output.control.status, 1u); }
          else {
            let error_pixels = select(selection_group_error(asset, group_id, transform),
              3.402823466e38, (instance.source.flags & 64u) != 0u);
            if error_pixels > effective_sse {
              let location = eengine_geometry_product_lookup_page_heap_v1(&metadata, asset, group.page_id);
              if (group.flags & EENGINE_VIRTUAL_GROUP_EFFECTIVE) != 0u && location.valid {
                group_task = 1u;
                selection_demand(asset, group.page_id, true, error_pixels);
              } else {
                selection_demand(asset, group.page_id, false, error_pixels);
              }
            }
          }
        } else {
          children = eengine_virtual_node_child_count_v1(node);
          child_begin = eengine_virtual_node_child_begin_v1(node);
        }
      }
    }
  }
  node_prefix[lane] = vec2u(children, group_task);
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    var add = vec2u(0u);
    if lane >= stride { add = node_prefix[lane - stride]; }
    workgroupBarrier();
    node_prefix[lane] += add;
    workgroupBarrier();
  }
  if lane == 0u {
    let first_task = (workgroup.x + workgroup.y * grid.x) * 64u;
    let inputs = min(atomicLoad(&tasks.header[phase]), selection.tasks.x);
    atomicAdd(&output.control.visited_nodes, min(64u, inputs - min(inputs, first_task)));
    atomicAdd(&output.control.group_tasks, node_prefix[63u].y);
    node_base = vec2u(atomicAdd(&tasks.header[phase ^ 1u], node_prefix[63u].x),
      atomicAdd(&tasks.header[2], node_prefix[63u].y));
    atomicMax(&output.control.traversal_peak_wave, node_base.x + node_prefix[63u].x);
    let capacity = vec2u(selection.tasks.x);
    let end = node_base + node_prefix[63u];
    let dropped = end - min(end, capacity) - (node_base - min(node_base, capacity));
    if any(dropped != vec2u(0u)) { atomicAdd(&output.control.traversal_dropped, dropped.x + dropped.y); }
  }
  workgroupBarrier();
  let base = node_base + node_prefix[lane] - vec2u(children, group_task);
  for (var i = 0u; i < children; i++) {
    if base.x + i < selection.tasks.x {
      tasks.records[(phase ^ 1u) * selection.tasks.x + base.x + i] = vec4u(seed.xy, child_begin + i, 0u);
    }
  }
  if group_task != 0u && base.y < selection.tasks.x {
    tasks.records[selection.tasks.x * 2u + base.y] = seed;
  }
}
// An unfinished wave after maxDepth is a topology error. A group queue past
// capacity was already counted as dropped by select_nodes.
@compute @workgroup_size(1)
fn finish_traversal() {
  if atomicLoad(&tasks.header[atomicLoad(&tasks.header[3])]) != 0u {
    atomicOr(&output.control.status, 2u);
  }
}
// Every ref consumer reads count: publish at most the ref capacity.
@compute @workgroup_size(1)
fn finish_groups() {
  let count = atomicLoad(&output.control.count);
  if count > selection.batch.z {
    atomicAdd(&output.control.traversal_dropped, count - selection.batch.z);
    atomicStore(&output.control.count, selection.batch.z);
  }
}
@compute @workgroup_size(64)
fn select_groups(@builtin(workgroup_id) workgroup: vec3u, @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  let tile = workgroup.x + workgroup.y * grid.x;
  let group_lane = lane / 8u;
  let cluster_lane = lane & 7u;
  let group_count = min(atomicLoad(&tasks.header[2]), selection.tasks.x);
  let task = tile * 8u + group_lane;
  let group_live = task < group_count;
  if lane == 0u {
    task_valid = select(0u, 1u, tile * 8u < group_count);
    atomicStore(&local_count, 0u);
    atomicStore(&group_recovered_mask, 0u);
  }
  if lane < 32u { atomicStore(&rejected_mask[lane], 0u); }
  workgroupBarrier();
  if workgroupUniformLoad(&task_valid) == 0u { return; }
  // Inactive tail lanes use a valid record for address safety, but never
  // publish refs, demand, masks or counters for the repeated group.
  let seed = tasks.records[selection.tasks.x * 2u + min(task, group_count - 1u)];
  let instance = instances[seed.x];
  let transform = eengine_instance_current_object_to_world(instance.source);
  let asset = eengine_geometry_product_resolve_asset_v1(&metadata, seed.y, eengine_instance_geometry_generation(instance.source));
  let node = eengine_virtual_hierarchy_node_v1(&metadata, asset, seed.z);
  let global_group = eengine_virtual_node_group_id_v1(node);
  let group = eengine_virtual_group_v1(&metadata, asset, global_group);
  let location = eengine_geometry_product_lookup_page_heap_v1(&metadata, asset, group.page_id);
  let control_at = selection_group_word(asset, global_group) + 4u;
  let first_cluster = metadata[control_at + 2u];
  let count = metadata[control_at + 3u];
  let first = location.descriptor_first + group.descriptor_offset;
  let group_valid = count >= 1u && count <= 128u && group.descriptor_offset + count <= location.descriptor_count;
  if group_live && cluster_lane == 0u && !group_valid { atomicOr(&output.control.status, 4u); }
  // Every following keep/rank/mask consumer has the same exact group extent.
  // Do not initialize or scan the 128-cluster capacity tail for small foliage
  // groups. Invalid metadata still rejects the frame; inactive lanes still
  // participate in every workgroup barrier without publishing a repeated task.
  let det = instance.normal_x.w;
  let shadow_mode = view.orthographic.w != 0.0;
  let effective_group_sse = select(
    view.sse.x,
    view.sse.x * shadow_alpha_tested_lod_scale(),
    shadow_mode && (instance.source.flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u
  );
  var group_wind_pad = selection_wind_pad(instance.source.flags);
  var group_static_only = false;
  if (shadow_mode) {
    let group_shadow_wpo = shadow_wpo_weight(transform[3].xyz, instance.source.flags);
    group_wind_pad = max(shadow_tiles.wpo_control.z, 0.0) * group_shadow_wpo;
    group_static_only = group_shadow_wpo <= 0.0;
  }
  let cone_enabled = (view.hzb.w & 1u) != 0u && view.orthographic.y <= 0.5 &&
    (instance.source.flags & (${GPU_INSTANCE_FLAGS.DoubleSided}u | ${GPU_INSTANCE_FLAGS.WindAnimated}u)) == 0u && abs(det) > 1e-12;
  var eye_obj = vec3f(0.0);
  if cone_enabled {
    let d_eye = view.camera_position.xyz - transform[3].xyz;
    eye_obj = vec3f(
      dot(instance.normal_x.xyz, d_eye),
      dot(instance.normal_y, d_eye),
      dot(instance.normal_z.xyz, d_eye)
    ) / det;
  }
  let cluster_count = select(0u, min(count, 128u), group_live && group_valid);
  let abs_t0 = abs(transform[0].xyz);
  let abs_t1 = abs(transform[1].xyz);
  let abs_t2 = abs(transform[2].xyz);
  let abs_t3 = abs(transform[3].xyz);
  let transform_scale = hierarchy_conservative_scale(transform);
  let table_group_base = metadata[metadata[4u] + asset.product_table_slot * 16u + 8u];
  let hzb_enabled = (selection.batch.w != 0u || selection.reject.w != 0u) &&
    selection_wind_pad(instance.source.flags) <= 0.0 &&
    (selection.batch.w != 0u || eengine_instance_motion_valid(instance.source));
  var hzb_clip_mat = mat4x4f();
  if hzb_enabled && cluster_count > 0u {
    hzb_clip_mat = selection_hzb_clip_matrix(instance, transform);
  }
  let mask_base = group_lane * 4u;
  var lane_keep_mask = 0u;
  var lane_verts = 0u;
  var lane_rej_mask = 0u;
  var lane_rej_verts = 0u;
  for (var local = cluster_lane; local < cluster_count; local += 8u) {
    let step = local >> 3u;
    var selected = group_live && group_valid && local < count;
    var vertices = 0u;
    var rejected_here = false;
    if selected && seed.w != 0u {
      selected = (atomicLoad(&rejected[seed.w + 3u + local / 32u]) & (1u << (local & 31u))) != 0u;
    }
    if selected {
      let c_at = (first + local) * RESIDENT_CLUSTER_WORDS;
      let c_gen = resident_heap[c_at + 10u];
      let c_id = resident_heap[c_at + 8u];
      if c_gen != location.descriptor_generation || c_id != first_cluster + local {
        atomicOr(&output.control.status, 4u); selected = false;
      } else {
        let c_min = bitcast<vec3f>(vec3u(resident_heap[c_at + 12u], resident_heap[c_at + 13u], resident_heap[c_at + 14u]));
        let c_max = bitcast<vec3f>(vec3u(resident_heap[c_at + 15u], resident_heap[c_at + 16u], resident_heap[c_at + 17u]));
        selected = selection_bounds_visible_precomputed(
          c_min, c_max, transform,
          abs_t0, abs_t1, abs_t2, abs_t3, group_wind_pad, group_static_only
        );
        if selected && cone_enabled {
          let c_cone = resident_heap[c_at + 18u];
          if c_cone != 0u {
            selected = !selection_cone_occluded(c_min, c_max, c_cone, eye_obj);
          }
        }
        if selected {
          let header = location.byte_offset + group.offset_in_page + 64u + local * 56u; // V5 meshlet header (GEOMETRY_V5_MESHLET_HEADER_BYTES)
          let fine_local = resident_bank_word(location.bank_index, (header + 12u) / 4u);
          if fine_local != 0xffffffffu {
            let fine = eengine_virtual_refine_group_v1(&metadata, asset, fine_local);
            if !fine.valid { atomicOr(&output.control.status, 1u); selected = false; }
            else {
              let fine_location = eengine_geometry_product_lookup_page_heap_v1(&metadata, asset, fine.page_id);
              if fine_location.valid && (fine.flags & EENGINE_VIRTUAL_GROUP_EFFECTIVE) != 0u {
                selected = (instance.source.flags & 64u) == 0u &&
                  selection_group_error_scaled(asset, table_group_base + fine_local, transform, transform_scale) <= effective_group_sse;
              }
            }
          }
        }
        if selected && selection.batch.w != 0u { atomicAdd(&output.control.current_cluster_tests, 1u); }
        if selected {
          vertices = resident_heap[c_at + 3u] & 255u;
          if hzb_enabled &&
            selection_occluded_clip(c_min, c_max, hzb_clip_mat) {
            if selection.batch.w == 0u {
              atomicOr(&rejected_mask[mask_base + local / 32u], 1u << (local & 31u));
              rejected_here = true;
            }
            selected = false;
          }
        }
      }
    }
    if selected {
      lane_keep_mask |= 1u << step;
      lane_verts += vertices;
    } else if rejected_here {
      lane_rej_mask |= 1u << step;
      lane_rej_verts += vertices;
    }
  }
  workgroupBarrier();
  if cluster_lane == 0u {
    let mask = vec4u(atomicLoad(&rejected_mask[mask_base]), atomicLoad(&rejected_mask[mask_base + 1u]),
      atomicLoad(&rejected_mask[mask_base + 2u]), atomicLoad(&rejected_mask[mask_base + 3u]));
    fail_open_group[group_lane] = 0u;
    if group_live && any(mask != vec4u(0u)) {
      fail_open_group[group_lane] = select(1u, 0u, selection_reject(seed.x, seed.y, seed.z, mask, 1u));
      if fail_open_group[group_lane] == 0u {
        atomicAdd(&output.control.predicted_clusters,
          countOneBits(mask.x) + countOneBits(mask.y) + countOneBits(mask.z) + countOneBits(mask.w));
      }
    }
  }
  workgroupBarrier();
  if fail_open_group[group_lane] != 0u {
    lane_keep_mask |= lane_rej_mask;
    lane_verts += lane_rej_verts;
  }
  // Low 11 bits count refs (at most 1024); high bits sum descriptor vertices
  // (at most 131072). One atomic per lane reserves a contiguous output range.
  let lane_refs = countOneBits(lane_keep_mask);
  var lane_rank = 0u;
  if lane_refs != 0u {
    lane_rank = atomicAdd(&local_count, lane_refs | (lane_verts << 11u)) & 2047u;
    if selection.batch.w != 0u && group_live {
      atomicOr(&group_recovered_mask, 1u << group_lane);
    }
  }
  workgroupBarrier();
  if lane == 0u {
    let packed_count = atomicLoad(&local_count);
    let total = packed_count & 2047u;
    ${viewGeometryWideCounterAdd("output", "selected_vertices", "packed_count >> 11u")}
    append_base = atomicAdd(&output.control.count, total);
    atomicAdd(&output.control.selected_clusters, total);
    if selection.batch.w != 0u {
      let rec = countOneBits(atomicLoad(&group_recovered_mask));
      if rec != 0u {
        atomicAdd(&output.control.recovered_nodes, rec);
      }
    }
  }
  workgroupBarrier();
  let base = workgroupUniformLoad(&append_base);
  var out_idx = base + lane_rank;
  var out_mask = lane_keep_mask;
  while out_mask != 0u {
    let step = countTrailingZeros(out_mask);
    out_mask &= out_mask - 1u;
    if out_idx < selection.batch.z {
      output.refs[out_idx] = ViewClusterRef(seed.x, first + step * 8u + cluster_lane);
    }
    out_idx += 1u;
  }
}
`;
}
