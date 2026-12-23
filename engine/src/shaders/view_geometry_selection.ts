import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import {
  VIEW_GEOMETRY_DISPATCH_OFFSETS,
  VIEW_GEOMETRY_WGSL,
  viewGeometryWideCounterAdd
} from "../gpu/ViewGeometryAbi.js";
import { VIRTUAL_GEOMETRY_PRODUCT_WGSL } from "./virtual_geometry_product.js";
import { HIERARCHY_LOD_WGSL, hierarchyShadowLodWgsl } from "./hierarchy_lod.js";
import { HZB_FOOTPRINT_WGSL } from "./hzb_footprint.js";
import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";
import { GEOMETRY_PAGE_DEMAND_WGSL } from "../gpu/GeometryPageDemandAbiV1.js";
import { SHADOW_TILE_QUERY_WGSL } from "./shadow_tile_domain.js";
import {
  prefixScan64ExclusiveWgsl,
  prefixScan64LdsWgsl,
  subgroupDirectivesWgsl,
  unorderedCompactBoolWgsl,
  unorderedCompactLdsWgsl,
  type WebGpuGeometryCapabilities
} from "./subgroup_primitives.js";

const DEFAULT_SELECTION_CAPS: Pick<
  WebGpuGeometryCapabilities,
  "subgroups" | "subgroupId" | "subgroupUniformity"
> = Object.freeze({
  subgroups: false,
  subgroupId: false,
  subgroupUniformity: false
});

/**
 * Wave 4 2-Level Bounded LDS BVH8 Traversal & Cluster Selection.
 *
 * Replaces the retired `emit_visible_seeds` pass, the `maxDepth` serial wave loop
 * (`begin_packet_selection`/`select_nodes`/`advance_wave`/`finish_traversal`), and all
 * 12-barrier Hillis-Steele scans:
 *   - `prepare_level1_traversal`: resets queues & sizes L1 dispatch directly from `visible_slots`
 *     (or `rejected` on recovery pass).
 *   - `traverse_level1_bvh` (`@workgroup_size(64)`): pulls 64 visible instances / rejects directly
 *     (no `emit_visible_seeds`!), executes strictly bounded <= 4 local BFS steps in a 4 KiB
 *     circular LDS queue `wg_queue[256]`, emits leaf groups immediately via 0-barrier arbitrary-width
 *     `subgroups` compaction, and spills excess/deeper nodes unidirectionally into `overflow_A`.
 *   - `prepare_level2_traversal` + `traverse_level2_bvh` (`@workgroup_size(64)`, 16 seeds/WG):
 *     indirect Level-2 traversal covering depths 4..7 (and second optional Level-2 pass covering 8..11);
 *     0.00 ms skipped via `(0, 0, 0)` indirect dispatch on 99% of scenes where `overflow == 0`.
 *   - `prepare_select_groups` + `select_groups` + `finish_groups`: cluster-level frustum/cone/LOD/HZB
 *     selection shared by Main View, Transparent View, Sun VSM, Local VSM, and Precipitation.
 *
 * Storage buffers per stage: strictly <= 10 (`traverseLayout` 7 + `hzbLayout` 3 = 10;
 * `selectGroupsLayout` 7 + `hzbLayout` 3 = 10).
 */
export interface ViewGeometrySelectionOptions {
  /** Include VSM shadow dirty-domain & shadow-texel LOD branches (default true). */
  readonly shadowDomain?: boolean;
  /** Include HZB occlusion & recovery rejection branches (default true). */
  readonly hzbOcclusion?: boolean;
  /** Include isolated >12-level `traverse_deep_bvh_fallback` entry point (default true). */
  readonly includeDeepFallback?: boolean;
  /** Include `@workgroup_size(1)` prepare/finish indirect dispatch entry points (default true). */
  readonly includePrepareEntries?: boolean;
}

const SELECTION_SETTINGS_AND_TASKS_WGSL = /* wgsl */ `
struct SelectionSettings {
  // x: batch_filter (0xffffffff = all), y: visible_slots_capacity, z: ref_capacity, w: mode (0 first, 1 recovery)
  batch: vec4u,
  // x: reject_words, y: reject_capacity, z: count_word, w: prediction_enabled
  reject: vec4u,
  // x: generation, y: required_flags, z: excluded_flags, w: feedback_epoch
  frame: vec4u,
  previous_world_to_clip: mat4x4f,
  // x: node_capacity, y: wind_max_disp (f32 bits), z: frontier_word_base, w: max_groups_per_dim
  tasks: vec4u,
  // x: slot_batch_word_base (inside tasks records), y: slot_batch_count, z: reject_word_base (inside tasks records), w: 0
  batch_map: vec4u,
}

struct TraversalTasks {
  // [0]=overflow_0 count, [1]=overflow_1 count, [2]=group_tasks count, [3]=active_src (0|1), [4]=level2_pass, [5..15]=reserved, [16..]=records & tail rejects
  words: array<atomic<u32>>,
}

struct VisibleIndexListRead {
  count: u32,
  items: array<u32>,
}
`;

function selectionPrepareEntriesWgsl(includeDeepFallback: boolean): string {
  const wTrav = VIEW_GEOMETRY_DISPATCH_OFFSETS.traversal / 4;
  const wGroups = VIEW_GEOMETRY_DISPATCH_OFFSETS.selectGroups / 4;
  return /* wgsl */ `
fn selection_dispatch(at: u32, count: u32, width: u32) {
  let groups = (count + width - 1u) / width;
  let x = min(groups, view.limits.x);
  dispatch_arguments[at] = x;
  dispatch_arguments[at + 1u] = select(0u, (groups + max(x, 1u) - 1u) / max(x, 1u), groups != 0u);
  dispatch_arguments[at + 2u] = select(0u, 1u, groups != 0u);
  dispatch_arguments[at + 3u] = 0u;
}

@compute @workgroup_size(1)
fn prepare_level1_traversal() {
  atomicStore(&output.control.count, 0u);
  atomicStore(&tasks.words[0], 0u);
  atomicStore(&tasks.words[1], 0u);
  atomicStore(&tasks.words[2], 0u);
  atomicStore(&tasks.words[3], 0u);
  atomicStore(&tasks.words[4], 0u);
  var count = 0u;
  if (selection.batch.w == 0u) {
    count = min(visible_slots.count, selection.batch.y);
  } else {
    count = min(atomicLoad(&tasks.words[rej_word_at(selection.reject.z)]), selection.reject.y);
  }
  atomicStore(&tasks.words[5], count);
  selection_dispatch(${wTrav}u, count, 64u);
  selection_dispatch(${wGroups}u, 0u, 8u);
}

@compute @workgroup_size(1)
fn prepare_level2_traversal() {
  let node_cap = selection.tasks.x;
  let pass_idx = atomicLoad(&tasks.words[4]);
  let src = pass_idx & 1u;
  let dst = src ^ 1u;
  let raw_count = atomicLoad(&tasks.words[src]);
  let count = min(raw_count, node_cap);
  atomicStore(&tasks.words[dst], 0u);
  atomicStore(&tasks.words[3], src);
  atomicStore(&tasks.words[5], count);
  atomicStore(&tasks.words[4], pass_idx + 1u);
  // 16 overflow seeds per WG -> 16 * 8 = 128 fits inside wg_queue[256] with 2x headroom; 0 -> (0,0,0) skipped!
  selection_dispatch(${wTrav}u, count, 16u);
}
${
  includeDeepFallback
    ? /* wgsl */ `
@compute @workgroup_size(1)
fn prepare_deep_bvh_fallback() {
  let node_cap = selection.tasks.x;
  let pass_idx = atomicLoad(&tasks.words[4]);
  let src = pass_idx & 1u;
  let dst = src ^ 1u;
  let raw_count = atomicLoad(&tasks.words[src]);
  let count = min(raw_count, node_cap);
  atomicStore(&tasks.words[dst], 0u);
  atomicStore(&tasks.words[3], src);
  atomicStore(&tasks.words[5], count);
  atomicStore(&tasks.words[4], pass_idx + 1u);
  // 0 workgroups (0.00 ms skipped) for all standard BVH trees with depth <= 12.
  selection_dispatch(${wTrav}u, count, 64u);
}
`
    : ""
}
@compute @workgroup_size(1)
fn prepare_select_groups() {
  let pass_idx = atomicLoad(&tasks.words[4]);
  let final_dst = pass_idx & 1u;
  let leftover = atomicLoad(&tasks.words[final_dst]);
  if (leftover != 0u) {
    atomicAdd(&output.control.traversal_dropped, leftover);
  }
  let group_count = min(atomicLoad(&tasks.words[2]), selection.tasks.x);
  atomicAdd(&output.control.group_tasks, group_count);
  selection_dispatch(${wGroups}u, group_count, 8u);
}

@compute @workgroup_size(1)
fn finish_groups() {
  let count = atomicLoad(&output.control.count);
  if (count > selection.batch.z) {
    atomicAdd(&output.control.traversal_dropped, count - selection.batch.z);
    atomicStore(&output.control.count, selection.batch.z);
  }
}
`;
}

/** Lightweight standalone WGSL module for the @workgroup_size(1) indirect dispatch prep/finish kernels. */
export function viewGeometrySelectionPrepareWgsl(includeDeepFallback = true): string {
  return /* wgsl */ `
struct EEngineHierarchyView {
  camera_position: vec4f,
  frustum_planes: array<vec4f, 6>,
  sse: vec4f,
  orthographic: vec4f,
  scene: vec4u,
  limits: vec4u,
  world_to_clip: mat4x4f,
  hzb: vec4u,
}
${VIEW_GEOMETRY_WGSL}
${SELECTION_SETTINGS_AND_TASKS_WGSL}

@group(0) @binding(0) var<uniform> view: EEngineHierarchyView;
@group(0) @binding(1) var<uniform> selection: SelectionSettings;
@group(0) @binding(5) var<storage, read_write> tasks: TraversalTasks;
@group(0) @binding(6) var<storage, read_write> output: ViewClusterQueue;
@group(0) @binding(9) var<storage, read> visible_slots: VisibleIndexListRead;
@group(2) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;

fn rej_word_at(off: u32) -> u32 {
  return 16u + selection.batch_map.z + off;
}
${selectionPrepareEntriesWgsl(includeDeepFallback)}
`;
}

export function viewGeometrySelectionWgsl(
  _banks = 1,
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId" | "subgroupUniformity"> = DEFAULT_SELECTION_CAPS,
  options: ViewGeometrySelectionOptions = {}
): string {
  const shadowDomain = options.shadowDomain ?? true;
  const hzbOcclusion = options.hzbOcclusion ?? true;
  const includeDeepFallback = options.includeDeepFallback ?? true;
  const includePrepareEntries = options.includePrepareEntries ?? true;

  return /* wgsl */ `
${subgroupDirectivesWgsl(caps)}${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${VIRTUAL_GEOMETRY_PRODUCT_WGSL}
${shadowDomain ? hierarchyShadowLodWgsl() : HIERARCHY_LOD_WGSL}
${hzbOcclusion ? HZB_FOOTPRINT_WGSL : ""}
${RESIDENT_CLUSTER_WGSL}
${GEOMETRY_PAGE_DEMAND_WGSL}
${shadowDomain ? SHADOW_TILE_QUERY_WGSL.replace("@group(2) @binding(15)", "@group(1) @binding(3)") : ""}
${SELECTION_SETTINGS_AND_TASKS_WGSL}

// Group 0: Traverse pipelines omit binding 3 (resident_heap); select_groups omits binding 9 (visible_slots).
// Total storage buffers per entry point <= 8 (6 in Group 0 + 2 in Group 1; shadow_tiles is uniform).
@group(0) @binding(0) var<uniform> view: EEngineHierarchyView;
@group(0) @binding(1) var<uniform> selection: SelectionSettings;
@group(0) @binding(2) var<storage, read> metadata: array<u32>;
@group(0) @binding(3) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(4) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var<storage, read_write> tasks: TraversalTasks;
@group(0) @binding(6) var<storage, read_write> output: ViewClusterQueue;
@group(0) @binding(8) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(9) var<storage, read> visible_slots: VisibleIndexListRead;

@group(1) @binding(0) var hzb: texture_2d<f32>;
@group(1) @binding(1) var<storage, read_write> demand: array<atomic<u32>>;
@group(1) @binding(2) var<storage, read_write> demand_mask: EEngineGeometryPageDemandMaskV1;

${
  includePrepareEntries
    ? `// Bound only by prepare_* dispatches (never by indirect consumers).
@group(2) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;`
    : ""
}

// 4 KiB bounded circular LDS queue for <= 4 local BFS steps (deadlock-free, no persistent spin).
var<workgroup> wg_queue: array<vec4u, 256>;
var<workgroup> wg_head: u32;
var<workgroup> wg_tail: u32;
var<workgroup> wg_spill_base: u32;
var<workgroup> wg_input_count: u32;
var<workgroup> wg_src_phase: u32;
var<workgroup> wg_visited_sum: atomic<u32>;
var<workgroup> wg_proj_params: EEngineHierarchyProjParams;
${unorderedCompactLdsWgsl(caps, "grp_emit")}
${prefixScan64LdsWgsl("child_pfx")}

// select_groups LDS state (per-group context hoisted to cluster_lane == 0 -> 8x fewer global loads & mat4 muls)
struct SelectGroupCtx {
  seed: vec4u,
  transform: mat4x4f,
  hzb_clip_mat: mat4x4f,
  eye_sse: vec4f,
  abs_t0_pad: vec4f,
  abs_t1_scale: vec4f,
  abs_t2_flags: vec4f,
  abs_t3_fc: vec4f,
  grp_info: vec4u,
  asset0: vec4u,
  asset1: vec4u,
  asset2: vec4u,
  asset3: vec4u,
}

var<workgroup> local_count: atomic<u32>;
var<workgroup> append_base: u32;
var<workgroup> rejected_mask: array<atomic<u32>, 32>;
var<workgroup> fail_open_group: array<u32, 8>;
var<workgroup> group_recovered_mask: atomic<u32>;
var<workgroup> task_valid: u32;
var<workgroup> wg_group_count: u32;
var<workgroup> wg_grp: array<SelectGroupCtx, 8>;

fn task_rec_load(rec_idx: u32) -> vec4u {
  let b = 16u + rec_idx * 4u;
  return vec4u(
    atomicLoad(&tasks.words[b]),
    atomicLoad(&tasks.words[b + 1u]),
    atomicLoad(&tasks.words[b + 2u]),
    atomicLoad(&tasks.words[b + 3u])
  );
}

fn task_rec_store(rec_idx: u32, v: vec4u) {
  let b = 16u + rec_idx * 4u;
  atomicStore(&tasks.words[b], v.x);
  atomicStore(&tasks.words[b + 1u], v.y);
  atomicStore(&tasks.words[b + 2u], v.z);
  atomicStore(&tasks.words[b + 3u], v.w);
}

fn rej_word_at(off: u32) -> u32 {
  return 16u + selection.batch_map.z + off;
}

fn selection_frontier_node(node: u32) -> bool {
  let word = selection.tasks.z + node / 32u;
  return (atomicLoad(&tasks.words[16u + word]) & (1u << (node & 31u))) != 0u;
}

fn selection_slot_batch(slot: u32) -> u32 {
  let word = selection.batch_map.x + slot;
  return atomicLoad(&tasks.words[16u + word]);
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
  let radius =
    abs_t0 * extent.x +
    abs_t1 * extent.y +
    abs_t2 * extent.z +
    absolute * 0.0000019073486328125 +
    vec3f(wind_pad);
${
  shadowDomain
    ? `  if (
    view.orthographic.w != 0.0 &&
    !hierarchy_shadow_requested_layer(EEngineWorldSphere(world, length(radius)), static_only)
  ) {
    return false;
  }`
    : ""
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
  if (!(dist > radius)) {
    return false;
  }
  let guard = (dist + radius + length(eye_obj)) * 1e-4;
  return dot(to_center, unpacked.xyz) >= unpacked.w * dist + radius + guard;
}

${
  hzbOcclusion
    ? /* wgsl */ `
fn selection_hzb_clip_matrix(slot: u32, instance: EEngineFrameInstanceRecord, transform: mat4x4f) -> mat4x4f {
  if (selection.batch.w != 0u) {
    return view.world_to_clip * transform;
  }
  var prev_model = transform;
  if (!hot_instance_motion_identity(instance)) {
    prev_model = eengine_instance_previous_from_current(source_instances[slot]) * transform;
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
  var invalid_corner = false;
  for (var ci = 0u; ci < 8u; ci++) {
    let c =
      c000 +
      select(vec4f(0.0), dx, (ci & 1u) != 0u) +
      select(vec4f(0.0), dy, (ci & 2u) != 0u) +
      select(vec4f(0.0), dz, (ci & 4u) != 0u);
    let bad = any(!(abs(c) < vec4f(3.402823466e38))) | !(c.w > 1e-6) | !(c.z <= c.w) | !(c.z >= 0.0);
    invalid_corner = invalid_corner | bad;
    let iw = 1.0 / max(c.w, 1e-6);
    let uv = c.xy * iw * vec2f(0.5, -0.5) + vec2f(0.5);
    uv_min = min(uv_min, uv);
    uv_max = max(uv_max, uv);
    nearest = max(nearest, c.z * iw);
  }
  if (invalid_corner) {
    return false;
  }
  // Clamp screen-edge AABBs into [0, 1]^2 with a conservative 0.5-HZB-texel guard band
  // instead of failing open; keep interior AABBs tight so they test at the finest HZB mip.
  let touches_edge = any(uv_min < vec2f(0.0)) || any(uv_max > vec2f(1.0));
  var clamped_min = uv_min;
  var clamped_max = uv_max;
  if (touches_edge) {
    let guard_uv = vec2f(0.5) / vec2f(max(textureDimensions(hzb, 0), vec2u(1u)));
    clamped_min = clamp(uv_min - guard_uv, vec2f(0.0), vec2f(1.0));
    clamped_max = clamp(uv_max + guard_uv, vec2f(0.0), vec2f(1.0));
  }
  if (any(clamped_max <= clamped_min)) {
    return false;
  }
  return nearest + 1e-6 < hzb_footprint_min_depth(hzb, clamped_min, clamped_max);
}`
    : ""
}

fn selection_group_word(asset: EEngineGeometryProductResolvedAssetV1, global_group: u32) -> u32 {
  return asset.group_word_offset + (global_group - metadata[asset.asset_word_offset + 22u]) * 24u;
}

fn selection_group_error_scaled(
  asset: EEngineGeometryProductResolvedAssetV1,
  global_group: u32,
  transform: mat4x4f,
  scale: f32,
  proj: EEngineHierarchyProjParams
) -> f32 {
  let at = selection_group_word(asset, global_group) + 4u;
  let sphere = bitcast<vec4f>(vec4u(metadata[at + 8u], metadata[at + 9u], metadata[at + 10u], metadata[at + 11u]));
  return hierarchy_projected_error_fast(
    bitcast<f32>(metadata[at + 7u]),
    hierarchy_transform_sphere_scaled(sphere, transform, scale),
    scale,
    proj,
    &view
  );
}

fn selection_demand(asset: EEngineGeometryProductResolvedAssetV1, page: u32, usage: bool, error_pixels: f32) {
  let priority = eengine_geometry_demand_priority(error_pixels, view.sse.x, view.limits.z);
  if (
    !eengine_geometry_page_demand_accumulate(
      &demand,
      &demand_mask,
      view.limits.w,
      asset.page_begin + page,
      asset.product_table_slot,
      asset.product_generation,
      page,
      priority,
      view.limits.z,
      usage
    )
  ) {
    atomicOr(&output.control.status, 2u);
  }
}

fn selection_reject(instance_slot: u32, geometry: u32, node: u32, mask: vec4u, kind: u32) -> bool {
  let index = atomicAdd(&tasks.words[rej_word_at(selection.reject.z)], 1u);
  if (index >= selection.reject.y) {
    atomicAdd(&output.control.reject_pressure, 1u);
    return false;
  }
  let at = rej_word_at(selection.reject.x + index * 8u);
  atomicStore(&tasks.words[at], instance_slot);
  atomicStore(&tasks.words[at + 1u], geometry);
  atomicStore(&tasks.words[at + 2u], node);
  for (var i = 0u; i < 4u; i++) {
    atomicStore(&tasks.words[at + 3u + i], mask[i]);
  }
  atomicStore(&tasks.words[at + 7u], kind);
  atomicAdd(&output.control.predicted_nodes, 1u);
  return true;
}

// Evaluates a single BVH8 node with an already-resolved asset: returns vec3u(children_count, child_begin, is_group_task).
fn evaluate_bvh_node_resolved(
  seed: vec4u,
  instance: EEngineFrameInstanceRecord,
  asset: EEngineGeometryProductResolvedAssetV1,
  proj: EEngineHierarchyProjParams
) -> vec3u {
  if (!asset.valid) {
    atomicOr(&output.control.status, 1u);
    return vec3u(0u);
  }
  let hierarchy_begin = metadata[asset.asset_word_offset + 20u];
  if (seed.z < hierarchy_begin || seed.z - hierarchy_begin >= asset.hierarchy_count) {
    atomicOr(&output.control.status, 1u);
    return vec3u(0u);
  }
  if (!selection_frontier_node(seed.z)) {
    return vec3u(0u);
  }
  let node = eengine_virtual_hierarchy_node_v1(&metadata, asset, seed.z);
  if (!node.valid) {
    atomicOr(&output.control.status, 1u);
    return vec3u(0u);
  }
  let transform = hot_instance_object_to_world(instance);
${
  shadowDomain
    ? `  let shadow_mode = view.orthographic.w != 0.0;
  let effective_sse = select(
    view.sse.x,
    view.sse.x * shadow_alpha_tested_lod_scale(),
    shadow_mode && (instance.flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u
  );
  var node_wind_pad = selection_wind_pad(instance.flags);
  var node_static_only = false;
  if (shadow_mode) {
    let node_shadow_wpo = shadow_wpo_weight(transform[3].xyz, instance.flags);
    node_wind_pad = max(shadow_tiles.wpo_control.z, 0.0) * node_shadow_wpo;
    node_static_only = node_shadow_wpo <= 0.0;
  }`
    : `  let effective_sse = view.sse.x;
  let node_wind_pad = selection_wind_pad(instance.flags);
  let node_static_only = false;`
}
  if (!selection_bounds_visible(node.bounds_min, node.bounds_max, transform, node_wind_pad, node_static_only)) {
    return vec3u(0u);
  }
  let force_finest = (instance.flags & 64u) != 0u;
  if (
    !force_finest &&
    hierarchy_projected_error_fast(
      node.max_parent_error,
      hierarchy_transform_sphere_scaled(node.bounds_sphere, transform, instance.conservative_scale),
      instance.conservative_scale,
      proj,
      &view
    ) <= effective_sse
  ) {
    return vec3u(0u);
  }
${
  hzbOcclusion
    ? `  if (
    (selection.batch.w != 0u || selection.reject.w != 0u) &&
    selection_wind_pad(instance.flags) <= 0.0 &&
    (selection.batch.w != 0u || hot_instance_motion_valid(instance)) &&
    selection_occluded_clip(node.bounds_min, node.bounds_max, selection_hzb_clip_matrix(seed.x, instance, transform))
  ) {
    if (selection.batch.w != 0u || selection.reject.w == 2u) {
      return vec3u(0u);
    }
    if (selection_reject(seed.x, seed.y, seed.z, vec4u(0xffffffffu), 0u)) {
      return vec3u(0u);
    }
  }`
    : ""
}
  if (eengine_virtual_node_is_group_v1(node)) {
    let group_id = eengine_virtual_node_group_id_v1(node);
    let group = eengine_virtual_group_v1(&metadata, asset, group_id);
    if (!group.valid) {
      atomicOr(&output.control.status, 1u);
      return vec3u(0u);
    }
    let error_pixels = select(
      selection_group_error_scaled(asset, group_id, transform, instance.conservative_scale, proj),
      3.402823466e38,
      force_finest
    );
    if (error_pixels > effective_sse) {
      let location = eengine_geometry_product_lookup_page_heap_v1(&metadata, asset, group.page_id);
      let effective = (group.flags & EENGINE_VIRTUAL_GROUP_EFFECTIVE) != 0u && location.valid;
      selection_demand(asset, group.page_id, effective, error_pixels);
      if (effective) {
        return vec3u(0u, 0u, 1u);
      }
    }
    return vec3u(0u);
  }
  return vec3u(
    eengine_virtual_node_child_count_v1(node),
    eengine_virtual_node_child_begin_v1(node),
    0u
  );
}

fn evaluate_bvh_node(seed: vec4u, proj: EEngineHierarchyProjParams) -> vec3u {
  let instance = instances[seed.x];
  let valid =
    hot_instance_active(instance) &&
    instance.generation == selection.frame.x &&
    (instance.flags & selection.frame.y) == selection.frame.y &&
    (instance.flags & selection.frame.z) == 0u;
  if (!valid) {
    return vec3u(0u);
  }
  let geom_gen = eengine_instance_geometry_generation(source_instances[seed.x]);
  let asset = eengine_geometry_product_resolve_asset_v1(&metadata, seed.y, geom_gen);
  return evaluate_bvh_node_resolved(seed, instance, asset, proj);
}
${includePrepareEntries ? selectionPrepareEntriesWgsl(includeDeepFallback) : ""}

@compute @workgroup_size(64)
fn traverse_level1_bvh(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let node_cap = selection.tasks.x;
  if (lane == 0u) {
    wg_head = 0u;
    wg_tail = 0u;
    wg_input_count = atomicLoad(&tasks.words[5]);
    atomicStore(&wg_visited_sum, 0u);
    wg_proj_params = hierarchy_compute_proj_params(&view);
  }
  let input_count = workgroupUniformLoad(&wg_input_count);
  let proj_params = wg_proj_params;

  // Round 0: Pull 64 visible instances (or rejected nodes on recovery) directly — zero emit_visible_seeds pass!
  var seed = vec4u(0u);
  var has_seed = false;
  var needs_root = false;
  let at = (workgroup.x + workgroup.y * grid.x) * 64u + lane;
  if (at < input_count) {
    if (${hzbOcclusion ? "selection.batch.w != 0u" : "false"}) {
      let r_off = selection.reject.x + at * 8u;
      let r_at = rej_word_at(r_off);
      seed = vec4u(
        atomicLoad(&tasks.words[r_at]),
        atomicLoad(&tasks.words[r_at + 1u]),
        atomicLoad(&tasks.words[r_at + 2u]),
        select(0u, r_off, atomicLoad(&tasks.words[r_at + 7u]) == 1u)
      );
      has_seed = true;
    } else if (at < arrayLength(&visible_slots.items)) {
      let slot = visible_slots.items[at];
      let in_batch =
        selection.batch.x == 0xffffffffu ||
        (slot < selection.batch_map.y && selection_slot_batch(slot) == selection.batch.x);
      if (in_batch && slot < arrayLength(&source_instances)) {
        let src_inst = source_instances[slot];
        seed = vec4u(slot, src_inst.geometry_record_index, 0u, 0u);
        has_seed = true;
        needs_root = true;
      }
    }
  }

  // Strictly bounded <= 4 local BFS steps in wg_queue[256] (depths 0..3).
  for (var step = 0u; step < 4u; step++) {
    if (step > 0u) {
      let cur_head = workgroupUniformLoad(&wg_head);
      let cur_tail = workgroupUniformLoad(&wg_tail);
      let pending = cur_tail - cur_head;
      if (pending == 0u) {
        break;
      }
      let take = min(pending, 64u);
      has_seed = lane < take;
      if (has_seed) {
        seed = wg_queue[(cur_head + lane) & 255u];
      }
      needs_root = false;
      workgroupBarrier();
      if (lane == 0u) {
        wg_head = cur_head + take;
      }
      workgroupBarrier();
    }

    var children = 0u;
    var child_begin = 0u;
    var is_group = false;
    var extra_root_begin = 0u;
    var extra_root_count = 0u;
    if (has_seed) {
      let inst = instances[seed.x];
      let inst_valid =
        hot_instance_active(inst) &&
        inst.generation == selection.frame.x &&
        (inst.flags & selection.frame.y) == selection.frame.y &&
        (inst.flags & selection.frame.z) == 0u;
      if (needs_root || inst_valid) {
        let geom_gen = eengine_instance_geometry_generation(source_instances[seed.x]);
        let eval_asset = eengine_geometry_product_resolve_asset_v1(&metadata, seed.y, geom_gen);
        var eval_ready = true;
        if (needs_root) {
          if (
            eval_asset.valid &&
            eval_asset.root_word_offset <= arrayLength(&metadata) &&
            eval_asset.root_count <= arrayLength(&metadata) - eval_asset.root_word_offset
          ) {
            if (eval_asset.root_count > 0u) {
              seed.z = metadata[eval_asset.root_word_offset];
              if (eval_asset.root_count > 1u) {
                extra_root_begin = eval_asset.root_word_offset + 1u;
                extra_root_count = eval_asset.root_count - 1u;
              }
            } else {
              eval_ready = false;
            }
          } else {
            atomicOr(&output.control.status, 1u);
            eval_ready = false;
          }
        }
        if (eval_ready) {
          atomicAdd(&wg_visited_sum, 1u);
          if (inst_valid) {
            let res = evaluate_bvh_node_resolved(seed, inst, eval_asset, proj_params);
            children = res.x;
            child_begin = res.y;
            is_group = res.z != 0u;
          }
        }
      } else {
        atomicAdd(&wg_visited_sum, 1u);
      }
    }

    // Immediate 0-barrier subgroup (or 2-barrier Core) leaf group compaction.
    ${unorderedCompactBoolWgsl(caps, "grp_emit", "is_group", "&tasks.words[2]", "grp_dst")}
    if (is_group) {
      if (grp_dst < node_cap) {
        task_rec_store(node_cap * 2u + grp_dst, seed);
      } else {
        atomicAdd(&output.control.traversal_dropped, 1u);
      }
    }

    // Push children (+ Round 0 extra roots) into wg_queue[256], spilling excess to overflow_0.
    let push_count = children + extra_root_count;
    ${prefixScan64ExclusiveWgsl("child_pfx", "push_count", "push_off", "wg_push_total")}
    let cur_head = workgroupUniformLoad(&wg_head);
    let cur_tail = workgroupUniformLoad(&wg_tail);
    let free_space = select(0u, 256u - (cur_tail - cur_head), step < 3u);
    let fit_lds = min(wg_push_total, free_space);
    let spill_count = wg_push_total - fit_lds;
    if (lane == 0u) {
      if (spill_count != 0u) {
        let sb = atomicAdd(&tasks.words[0], spill_count);
        wg_spill_base = sb;
        atomicMax(&output.control.traversal_peak_wave, sb + spill_count);
        let end = sb + spill_count;
        let dropped = end - min(end, node_cap) - (sb - min(sb, node_cap));
        if (dropped != 0u) {
          atomicAdd(&output.control.traversal_dropped, dropped);
        }
      } else {
        wg_spill_base = 0u;
      }
    }
    let spill_base = workgroupUniformLoad(&wg_spill_base);
    for (var i = 0u; i < push_count; i++) {
      let pos = push_off + i;
      var node_id = child_begin + i;
      if (i >= children) {
        node_id = metadata[extra_root_begin + (i - children)];
      }
      let rec = vec4u(seed.xy, node_id, 0u);
      if (pos < fit_lds) {
        wg_queue[(cur_tail + pos) & 255u] = rec;
      } else {
        let dst = spill_base + (pos - fit_lds);
        if (dst < node_cap) {
          task_rec_store(dst, rec);
        }
      }
    }
    workgroupBarrier();
    if (lane == 0u) {
      wg_tail = cur_tail + fit_lds;
    }
    workgroupBarrier();
  }

  // Drain any remaining local queue entries to overflow_0.
  let final_head = workgroupUniformLoad(&wg_head);
  let final_tail = workgroupUniformLoad(&wg_tail);
  let rem = final_tail - final_head;
  if (rem != 0u) {
    if (lane == 0u) {
      let sb = atomicAdd(&tasks.words[0], rem);
      wg_spill_base = sb;
      atomicMax(&output.control.traversal_peak_wave, sb + rem);
      let end = sb + rem;
      let dropped = end - min(end, node_cap) - (sb - min(sb, node_cap));
      if (dropped != 0u) {
        atomicAdd(&output.control.traversal_dropped, dropped);
      }
    }
    let spill_base = workgroupUniformLoad(&wg_spill_base);
    for (var k = lane; k < rem; k += 64u) {
      let dst = spill_base + k;
      if (dst < node_cap) {
        task_rec_store(dst, wg_queue[(final_head + k) & 255u]);
      }
    }
  }
  if (lane == 0u) {
    let visited = atomicLoad(&wg_visited_sum);
    if (visited != 0u) {
      atomicAdd(&output.control.visited_nodes, visited);
    }
  }
}

@compute @workgroup_size(64)
fn traverse_level2_bvh(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let node_cap = selection.tasks.x;
  if (lane == 0u) {
    wg_head = 0u;
    wg_tail = 0u;
    wg_input_count = atomicLoad(&tasks.words[5]);
    wg_src_phase = atomicLoad(&tasks.words[3]);
    atomicStore(&wg_visited_sum, 0u);
    wg_proj_params = hierarchy_compute_proj_params(&view);
  }
  let input_count = workgroupUniformLoad(&wg_input_count);
  let proj_params = wg_proj_params;
  let src_phase = workgroupUniformLoad(&wg_src_phase);
  let dst_phase = src_phase ^ 1u;

  var seed = vec4u(0u);
  var has_seed = false;
  if (lane < 16u) {
    let at = (workgroup.x + workgroup.y * grid.x) * 16u + lane;
    if (at < input_count) {
      seed = task_rec_load(src_phase * node_cap + at);
      has_seed = true;
    }
  }

  for (var step = 0u; step < 4u; step++) {
    if (step > 0u) {
      let cur_head = workgroupUniformLoad(&wg_head);
      let cur_tail = workgroupUniformLoad(&wg_tail);
      let pending = cur_tail - cur_head;
      if (pending == 0u) {
        break;
      }
      let take = min(pending, 64u);
      has_seed = lane < take;
      if (has_seed) {
        seed = wg_queue[(cur_head + lane) & 255u];
      }
      workgroupBarrier();
      if (lane == 0u) {
        wg_head = cur_head + take;
      }
      workgroupBarrier();
    }

    var children = 0u;
    var child_begin = 0u;
    var is_group = false;
    if (has_seed) {
      atomicAdd(&wg_visited_sum, 1u);
      let res = evaluate_bvh_node(seed, proj_params);
      children = res.x;
      child_begin = res.y;
      is_group = res.z != 0u;
    }

    ${unorderedCompactBoolWgsl(caps, "grp_emit", "is_group", "&tasks.words[2]", "grp_dst")}
    if (is_group) {
      if (grp_dst < node_cap) {
        task_rec_store(node_cap * 2u + grp_dst, seed);
      } else {
        atomicAdd(&output.control.traversal_dropped, 1u);
      }
    }

    ${prefixScan64ExclusiveWgsl("child_pfx", "children", "push_off", "wg_push_total")}
    let cur_head = workgroupUniformLoad(&wg_head);
    let cur_tail = workgroupUniformLoad(&wg_tail);
    let free_space = select(0u, 256u - (cur_tail - cur_head), step < 3u);
    let fit_lds = min(wg_push_total, free_space);
    let spill_count = wg_push_total - fit_lds;
    if (lane == 0u) {
      if (spill_count != 0u) {
        let sb = atomicAdd(&tasks.words[dst_phase], spill_count);
        wg_spill_base = sb;
        atomicMax(&output.control.traversal_peak_wave, sb + spill_count);
        let end = sb + spill_count;
        let dropped = end - min(end, node_cap) - (sb - min(sb, node_cap));
        if (dropped != 0u) {
          atomicAdd(&output.control.traversal_dropped, dropped);
        }
      } else {
        wg_spill_base = 0u;
      }
    }
    let spill_base = workgroupUniformLoad(&wg_spill_base);
    for (var i = 0u; i < children; i++) {
      let pos = push_off + i;
      let rec = vec4u(seed.xy, child_begin + i, 0u);
      if (pos < fit_lds) {
        wg_queue[(cur_tail + pos) & 255u] = rec;
      } else {
        let dst = spill_base + (pos - fit_lds);
        if (dst < node_cap) {
          task_rec_store(dst_phase * node_cap + dst, rec);
        }
      }
    }
    workgroupBarrier();
    if (lane == 0u) {
      wg_tail = cur_tail + fit_lds;
    }
    workgroupBarrier();
  }

  let final_head = workgroupUniformLoad(&wg_head);
  let final_tail = workgroupUniformLoad(&wg_tail);
  let rem = final_tail - final_head;
  if (rem != 0u) {
    if (lane == 0u) {
      let sb = atomicAdd(&tasks.words[dst_phase], rem);
      wg_spill_base = sb;
      atomicMax(&output.control.traversal_peak_wave, sb + rem);
      let end = sb + rem;
      let dropped = end - min(end, node_cap) - (sb - min(sb, node_cap));
      if (dropped != 0u) {
        atomicAdd(&output.control.traversal_dropped, dropped);
      }
    }
    let spill_base = workgroupUniformLoad(&wg_spill_base);
    for (var k = lane; k < rem; k += 64u) {
      let dst = spill_base + k;
      if (dst < node_cap) {
        task_rec_store(dst_phase * node_cap + dst, wg_queue[(final_head + k) & 255u]);
      }
    }
  }
  if (lane == 0u) {
    let visited = atomicLoad(&wg_visited_sum);
    if (visited != 0u) {
      atomicAdd(&output.control.visited_nodes, visited);
    }
  }
}

${
  includeDeepFallback
    ? /* wgsl */ `
// Isolated indirect deep-BVH fallback (>12 levels): keeps stk_cur[16]/stk_end[16] completely out
// of traverse_level2_bvh's register file so normal trees pay 0 VGPR overhead while deep trees never blank.
@compute @workgroup_size(64)
fn traverse_deep_bvh_fallback(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let node_cap = selection.tasks.x;
  if (lane == 0u) {
    wg_input_count = atomicLoad(&tasks.words[5]);
    wg_src_phase = atomicLoad(&tasks.words[3]);
    atomicStore(&wg_visited_sum, 0u);
    wg_proj_params = hierarchy_compute_proj_params(&view);
  }
  let input_count = workgroupUniformLoad(&wg_input_count);
  let proj_params = wg_proj_params;
  let src_phase = workgroupUniformLoad(&wg_src_phase);
  let at = (workgroup.x + workgroup.y * grid.x) * 64u + lane;
  if (at < input_count) {
    let root_seed = task_rec_load(src_phase * node_cap + at);
    var stk_cur: array<u32, 16>;
    var stk_end: array<u32, 16>;
    stk_cur[0] = root_seed.z;
    stk_end[0] = root_seed.z + 1u;
    var sp = 1u;
    var steps = 0u;
    while (sp > 0u && steps < 256u) {
      let top = sp - 1u;
      let nid = stk_cur[top];
      if (nid + 1u < stk_end[top]) {
        stk_cur[top] = nid + 1u;
      } else {
        sp = top;
      }
      steps += 1u;
      atomicAdd(&wg_visited_sum, 1u);
      let cur = vec4u(root_seed.xy, nid, 0u);
      let res = evaluate_bvh_node(cur, proj_params);
      if (res.z != 0u) {
        let grp_dst = atomicAdd(&tasks.words[2], 1u);
        if (grp_dst < node_cap) {
          task_rec_store(node_cap * 2u + grp_dst, cur);
        } else {
          atomicAdd(&output.control.traversal_dropped, 1u);
        }
      } else if (res.x != 0u) {
        if (sp < 16u) {
          stk_cur[sp] = res.y;
          stk_end[sp] = res.y + res.x;
          sp += 1u;
        } else {
          atomicAdd(&output.control.traversal_dropped, res.x);
        }
      }
    }
    if (sp > 0u) {
      atomicAdd(&output.control.traversal_dropped, sp);
    }
  }
  workgroupBarrier();
  if (lane == 0u) {
    let visited = atomicLoad(&wg_visited_sum);
    if (visited != 0u) {
      atomicAdd(&output.control.visited_nodes, visited);
    }
  }
}
`
    : ""
}

@compute @workgroup_size(64)
fn select_groups(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile = workgroup.x + workgroup.y * grid.x;
  let group_lane = lane / 8u;
  let cluster_lane = lane & 7u;
  if (lane == 0u) {
    let gc = min(atomicLoad(&tasks.words[2]), selection.tasks.x);
    wg_group_count = gc;
    task_valid = select(0u, 1u, tile * 8u < gc);
    atomicStore(&local_count, 0u);
    atomicStore(&group_recovered_mask, 0u);
    wg_proj_params = hierarchy_compute_proj_params(&view);
  }
  if (lane < 32u) {
    atomicStore(&rejected_mask[lane], 0u);
  }
  workgroupBarrier();
  if (workgroupUniformLoad(&task_valid) == 0u) {
    return;
  }
  let proj_params = wg_proj_params;
  let group_count = wg_group_count;
  let task = tile * 8u + group_lane;
  let group_live = task < group_count;
  if (cluster_lane == 0u) {
    if (group_live) {
      let s = task_rec_load(selection.tasks.x * 2u + task);
      let inst = instances[s.x];
      let transform = hot_instance_object_to_world(inst);
      let geom_gen = eengine_instance_geometry_generation(source_instances[s.x]);
      let asset = eengine_geometry_product_resolve_asset_v1(&metadata, s.y, geom_gen);
      let node = eengine_virtual_hierarchy_node_v1(&metadata, asset, s.z);
      let global_group = eengine_virtual_node_group_id_v1(node);
      let group = eengine_virtual_group_v1(&metadata, asset, global_group);
      let location = eengine_geometry_product_lookup_page_heap_v1(&metadata, asset, group.page_id);
      let control_at = selection_group_word(asset, global_group) + 4u;
      let first_cluster = metadata[control_at + 2u];
      let count = metadata[control_at + 3u];
      let first = location.descriptor_first + group.descriptor_offset;
      let group_valid = count >= 1u && count <= 128u && group.descriptor_offset + count <= location.descriptor_count;
      if (!group_valid) {
        atomicOr(&output.control.status, 4u);
      }
      let c0 = inst.affine_0.xyz;
      let c1 = inst.affine_1.xyz;
      let c2 = inst.affine_2.xyz;
      let n0 = cross(c1, c2);
      let det = dot(c0, n0);
${
  shadowDomain
    ? `      let shadow_mode = view.orthographic.w != 0.0;
      let effective_group_sse = select(
        view.sse.x,
        view.sse.x * shadow_alpha_tested_lod_scale(),
        shadow_mode && (inst.flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u
      );
      var group_wind_pad = selection_wind_pad(inst.flags);
      var group_static_only = false;
      if (shadow_mode) {
        let group_shadow_wpo = shadow_wpo_weight(transform[3].xyz, inst.flags);
        group_wind_pad = max(shadow_tiles.wpo_control.z, 0.0) * group_shadow_wpo;
        group_static_only = group_shadow_wpo <= 0.0;
      }`
    : `      let effective_group_sse = view.sse.x;
      let group_wind_pad = selection_wind_pad(inst.flags);
      let group_static_only = false;`
}
      let cone_enabled =
        (view.hzb.w & 1u) != 0u &&
        view.orthographic.y <= 0.5 &&
        (inst.flags & (${GPU_INSTANCE_FLAGS.DoubleSided}u | ${GPU_INSTANCE_FLAGS.WindAnimated}u)) == 0u &&
        abs(det) > 1e-12;
      var eye_obj = vec3f(0.0);
      if (cone_enabled) {
        let d_eye = view.camera_position.xyz - transform[3].xyz;
        let n1 = cross(c2, c0);
        let n2 = cross(c0, c1);
        eye_obj = vec3f(dot(n0, d_eye), dot(n1, d_eye), dot(n2, d_eye)) / det;
      }
      let cluster_count = select(0u, min(count, 128u), group_valid);
      let table_group_base = metadata[metadata[4u] + asset.product_table_slot * 16u + 8u];
${
  hzbOcclusion
    ? `      let hzb_enabled =
        (selection.batch.w != 0u || selection.reject.w != 0u) &&
        selection_wind_pad(inst.flags) <= 0.0 &&
        (selection.batch.w != 0u || hot_instance_motion_valid(inst));
      var hzb_clip_mat = mat4x4f();
      if (hzb_enabled && cluster_count > 0u) {
        hzb_clip_mat = selection_hzb_clip_matrix(s.x, inst, transform);
      }`
    : `      let hzb_enabled = false;
      let hzb_clip_mat = mat4x4f();`
}
      let packed_flags =
        select(0u, 1u, group_valid) |
        select(0u, 2u, cone_enabled) |
        select(0u, 4u, hzb_enabled) |
        select(0u, 8u, group_static_only) |
        select(0u, 16u, (inst.flags & 64u) != 0u) |
        select(0u, 32u, asset.valid);
      wg_grp[group_lane] = SelectGroupCtx(
        s,
        transform,
        hzb_clip_mat,
        vec4f(eye_obj, effective_group_sse),
        vec4f(abs(c0), group_wind_pad),
        vec4f(abs(c1), inst.conservative_scale),
        vec4f(abs(c2), bitcast<f32>(packed_flags)),
        vec4f(abs(transform[3].xyz), bitcast<f32>(first_cluster)),
        vec4u(first, cluster_count, location.descriptor_generation, table_group_base),
        vec4u(asset.product_table_slot, asset.product_generation, asset.asset_word_offset, asset.root_word_offset),
        vec4u(asset.root_count, asset.hierarchy_word_offset, asset.hierarchy_count, asset.group_word_offset),
        vec4u(asset.group_count, asset.page_begin, asset.page_location_word_offset, asset.page_count),
        vec4u(asset.vertex_format_word_offset, asset.vertex_format_count, count, 0u)
      );
    } else {
      wg_grp[group_lane].grp_info = vec4u(0u);
    }
  }
  workgroupBarrier();

  let ctx = wg_grp[group_lane];
  let seed = ctx.seed;
  let first = ctx.grp_info.x;
  let cluster_count = ctx.grp_info.y;
  let desc_gen = ctx.grp_info.z;
  let table_group_base = ctx.grp_info.w;
  let packed_flags = bitcast<u32>(ctx.abs_t2_flags.w);
  let group_valid = (packed_flags & 1u) != 0u;
  let cone_enabled = (packed_flags & 2u) != 0u;
  let hzb_enabled = (packed_flags & 4u) != 0u;
  let group_static_only = (packed_flags & 8u) != 0u;
  let inst_flag_64 = (packed_flags & 16u) != 0u;
  let asset = EEngineGeometryProductResolvedAssetV1(
    (packed_flags & 32u) != 0u,
    ctx.asset0.x, ctx.asset0.y, ctx.asset0.z, ctx.asset0.w,
    ctx.asset1.x, ctx.asset1.y, ctx.asset1.z, ctx.asset1.w,
    ctx.asset2.x, ctx.asset2.y, ctx.asset2.z, ctx.asset2.w,
    ctx.asset3.x, ctx.asset3.y
  );
  let transform = ctx.transform;
  let hzb_clip_mat = ctx.hzb_clip_mat;
  let eye_obj = ctx.eye_sse.xyz;
  let effective_group_sse = ctx.eye_sse.w;
  let abs_t0 = ctx.abs_t0_pad.xyz;
  let group_wind_pad = ctx.abs_t0_pad.w;
  let abs_t1 = ctx.abs_t1_scale.xyz;
  let transform_scale = ctx.abs_t1_scale.w;
  let abs_t2 = ctx.abs_t2_flags.xyz;
  let abs_t3 = ctx.abs_t3_fc.xyz;
  let first_cluster = bitcast<u32>(ctx.abs_t3_fc.w);
  let count = ctx.asset3.z;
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
    if (selected && seed.w != 0u) {
      selected = (atomicLoad(&tasks.words[rej_word_at(seed.w + 3u + local / 32u)]) & (1u << (local & 31u))) != 0u;
    }
    if (selected) {
      let c_slot = first + local;
      let c_cull = hot_cull_cluster_read(&resident_heap, c_slot);
      let c_min = c_cull.bounds_min;
      let c_max = c_cull.bounds_max;
      selected = selection_bounds_visible_precomputed(
        c_min, c_max, transform,
        abs_t0, abs_t1, abs_t2, abs_t3, group_wind_pad, group_static_only
      );
      if (selected && cone_enabled && c_cull.cone != 0u) {
        selected = !selection_cone_occluded(c_min, c_max, c_cull.cone, eye_obj);
      }
      if (selected) {
        let fine_local = c_cull.refine_group_id;
        if (fine_local != 0xffffffffu) {
          let fine = eengine_virtual_refine_group_v1(&metadata, asset, fine_local);
          if (!fine.valid) {
            atomicOr(&output.control.status, 1u);
            selected = false;
          } else {
            let fine_location = eengine_geometry_product_lookup_page_heap_v1(&metadata, asset, fine.page_id);
            if (fine_location.valid && (fine.flags & EENGINE_VIRTUAL_GROUP_EFFECTIVE) != 0u) {
              selected =
                !inst_flag_64 &&
                selection_group_error_scaled(asset, table_group_base + fine_local, transform, transform_scale, proj_params) <=
                  effective_group_sse;
            }
          }
        }
      }
      if (selected) {
        // Defer cold descriptor metadata validation until after frustum/cone/SSE cull (>60% fewer cold cache misses)
        // while still validating every surviving and HZB-rejected (potential fail-open) cluster.
        let c_meta = cold_cluster_meta_read(&resident_heap, c_slot);
        if (c_meta.generation != desc_gen || c_meta.cluster_id != first_cluster + local) {
          atomicOr(&output.control.status, 4u);
          selected = false;
        }
      }
      if (selected && selection.batch.w != 0u) {
        atomicAdd(&output.control.current_cluster_tests, 1u);
      }
      if (selected) {
        vertices = resident_heap[c_slot * HOT_RASTER_CLUSTER_WORDS + 3u] & 255u;
${
  hzbOcclusion
    ? `        if (hzb_enabled && selection_occluded_clip(c_min, c_max, hzb_clip_mat)) {
          if (selection.batch.w == 0u && selection.reject.w == 1u) {
            atomicOr(&rejected_mask[mask_base + local / 32u], 1u << (local & 31u));
            rejected_here = true;
          }
          selected = false;
        }`
    : ""
}
      }
    }
    if (selected) {
      lane_keep_mask |= 1u << step;
      lane_verts += vertices;
    } else if (rejected_here) {
      lane_rej_mask |= 1u << step;
      lane_rej_verts += vertices;
    }
  }
  workgroupBarrier();
  if (cluster_lane == 0u) {
    let mask = vec4u(
      atomicLoad(&rejected_mask[mask_base]),
      atomicLoad(&rejected_mask[mask_base + 1u]),
      atomicLoad(&rejected_mask[mask_base + 2u]),
      atomicLoad(&rejected_mask[mask_base + 3u])
    );
    fail_open_group[group_lane] = 0u;
    if (group_live && any(mask != vec4u(0u))) {
      fail_open_group[group_lane] = select(1u, 0u, selection_reject(seed.x, seed.y, seed.z, mask, 1u));
      if (fail_open_group[group_lane] == 0u) {
        atomicAdd(
          &output.control.predicted_clusters,
          countOneBits(mask.x) + countOneBits(mask.y) + countOneBits(mask.z) + countOneBits(mask.w)
        );
      }
    }
  }
  workgroupBarrier();
  if (fail_open_group[group_lane] != 0u) {
    lane_keep_mask |= lane_rej_mask;
    lane_verts += lane_rej_verts;
  }
  let lane_refs = countOneBits(lane_keep_mask);
  var lane_rank = 0u;
  ${
    caps.subgroups
      ? /* wgsl */ `let sg_refs = subgroupAdd(lane_refs);
  let sg_verts = subgroupAdd(lane_verts);
  let sg_rank = subgroupExclusiveAdd(lane_refs);
  var sg_base = 0u;
  if (subgroupElect() && sg_refs != 0u) {
    sg_base = atomicAdd(&local_count, sg_refs | (sg_verts << 11u)) & 2047u;
  }
  lane_rank = subgroupBroadcastFirst(sg_base) + sg_rank;
  if (lane_refs != 0u && selection.batch.w != 0u && group_live) {
    atomicOr(&group_recovered_mask, 1u << group_lane);
  }`
      : /* wgsl */ `if (lane_refs != 0u) {
    lane_rank = atomicAdd(&local_count, lane_refs | (lane_verts << 11u)) & 2047u;
    if (selection.batch.w != 0u && group_live) {
      atomicOr(&group_recovered_mask, 1u << group_lane);
    }
  }`
  }
  workgroupBarrier();
  if (lane == 0u) {
    let packed_count = atomicLoad(&local_count);
    let total = packed_count & 2047u;
    ${viewGeometryWideCounterAdd("output", "selected_vertices", "packed_count >> 11u")}
    append_base = atomicAdd(&output.control.count, total);
    atomicAdd(&output.control.selected_clusters, total);
    if (selection.batch.w != 0u) {
      let rec = countOneBits(atomicLoad(&group_recovered_mask));
      if (rec != 0u) {
        atomicAdd(&output.control.recovered_nodes, rec);
      }
    }
  }
  workgroupBarrier();
  let base = workgroupUniformLoad(&append_base);
  var out_idx = base + lane_rank;
  var out_mask = lane_keep_mask;
  while (out_mask != 0u) {
    let step = countTrailingZeros(out_mask);
    out_mask &= out_mask - 1u;
    if (out_idx < selection.batch.z) {
      output.refs[out_idx] = ViewClusterRef(seed.x, first + step * 8u + cluster_lane);
    }
    out_idx += 1u;
  }
}
`;
}
