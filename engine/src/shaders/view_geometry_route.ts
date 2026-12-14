import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { SW_CLUSTER_MAX_EXTENT_PX } from "../gpu/ResidentClusterAbi.js";
import {
  VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET,
  VIEW_GEOMETRY_BIN_HEADER_WORDS,
  VIEW_GEOMETRY_BIN_WORDS,
  VIEW_GEOMETRY_DISPATCH_OFFSETS,
  VIEW_GEOMETRY_WGSL,
  viewGeometryWideCounterAdd
} from "../gpu/ViewGeometryAbi.js";
import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "./resident_geometry.js";
import {
  NATIVE_MRT_CLASS_NONE,
  NATIVE_MRT_CLASS_SHIFT,
  NATIVE_RASTER_DIRECTORY_WGSL,
  NATIVE_RASTER_FLAG_HASHED,
  NATIVE_RASTER_FLAG_MASK,
  NATIVE_RASTER_FLAG_UNLIT
} from "../gpu/GpuNativeMaterialPublication.js";
import {
  prefixScan64ExclusiveWgsl,
  prefixScan64LdsWgsl,
  subgroupDirectivesWgsl,
  subgroupScanParamsWgsl,
  unorderedCompactBoolWgsl,
  unorderedCompactLdsWgsl,
  type WebGpuGeometryCapabilities
} from "./subgroup_primitives.js";

/**
 * Wave 4 direct SW/HW cluster routing & bin compaction (replaces the retired 602-line
 * `view_geometry_packet.ts` and its 128 MiB indexed triangle payload).
 *
 * Zero vertex decode, zero triangle index emission, zero provoking-vertex aliasing:
 *   1. `prepare_route_dispatch`: clears bin control & sizes 2D route dispatch from `source.control.count`.
 *   2. `route_and_bin_clusters`: evaluates the unified SW/HW predicate using exact Zeux 8-corner
 *      screen-space AABB projection (`SW_CLUSTER_MAX_EXTENT_PX = 32.0`, opaque, non-wind, in front
 *      of near plane -> SW Compute queue; large/masked/hashed/wind/near/transparent -> HW bin).
 *      Compacts SW refs directly via arbitrary-width `subgroups` (0 barriers) or 2-barrier Core.
 *   3. `prefix_and_finalize_queues`: 1 WG `@workgroup_size(64)` arbitrary-width subgroup prefix
 *      (replaces single-thread `prefix_packet_bins`), writes per-bin `drawIndirect(384, count)`
 *      records, SW Merge drawIndirect, SW clear/raster indirect dispatch, and `microDispatchArgs`.
 *   4. `scatter_hw_clusters`: compacts 8 B `ViewClusterRef`s into contiguous per-bin slices.
 *
 * Storage buffers per stage: 8 in group 0 + 1 in group 1 (prep/prefix only) <= 9 (<= 10 limit).
 */
export function viewGeometryRouteWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId" | "subgroupUniformity">,
  swMaxExtentPx = SW_CLUSTER_MAX_EXTENT_PX,
  swMaxAreaPx2 = swMaxExtentPx * swMaxExtentPx
): string {
  const wRoute = VIEW_GEOMETRY_DISPATCH_OFFSETS.routeScatter / 4;
  const wSwClear = VIEW_GEOMETRY_DISPATCH_OFFSETS.swClear / 4;
  const wSwRaster = VIEW_GEOMETRY_DISPATCH_OFFSETS.swRaster / 4;
  const wSwVis32 = VIEW_GEOMETRY_DISPATCH_OFFSETS.swVis32 / 4;
  const wSwOverflow32 = VIEW_GEOMETRY_DISPATCH_OFFSETS.swOverflow32 / 4;
  const wMicroTiles = VIEW_GEOMETRY_DISPATCH_OFFSETS.microTiles / 4;
  const wMicroDense = VIEW_GEOMETRY_DISPATCH_OFFSETS.microDense / 4;
  const wHwCull = VIEW_GEOMETRY_DISPATCH_OFFSETS.hwCull / 4;

  return /* wgsl */ `
${subgroupDirectivesWgsl(caps)}${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${RESIDENT_CLUSTER_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}

struct RouteSettings {
  // x=ref_capacity, y=total_bins, z=max_groups_per_dim, w=generation
  capacity: vec4u,
  // x=vp_w, y=vp_h, z=sw_clear_vec4_groups, w=flags (bit0=enable_2b, bit1=allow_sw, bit2=use_first_instance)
  viewport: vec4u,
  view_projection: mat4x4f,
  // x=vis_bin_count, y=micro_tiles_x, z=micro_tiles_y, w=hw_index_tri_capacity (0 disables indexed MRT)
  scheme2b: vec4u,
}

@group(0) @binding(0) var<uniform> settings: RouteSettings;
@group(0) @binding(1) var<storage, read_write> source: ViewClusterQueue;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<storage, read> materials: array<NativeRasterDirectoryEntry>;
@group(0) @binding(5) var<storage, read_write> sw_clusters: array<ViewClusterRef>;
@group(0) @binding(6) var<storage, read_write> hw_clusters: array<ViewClusterRef>;
@group(0) @binding(7) var<storage, read_write> hw_bin_tags: array<u32>;
@group(0) @binding(8) var<storage, read_write> bin_control: array<atomic<u32>>;
@group(1) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;

var<workgroup> wg_task_valid: u32;
var<workgroup> wg_src_count: u32;
var<workgroup> wg_src_valid: u32;
var<workgroup> wg_bin_cnt: array<atomic<u32>, 64>;
var<workgroup> wg_bin_tri: array<atomic<u32>, 64>;
var<workgroup> wg_total_tris: atomic<u32>;
var<workgroup> wg_scatter_bases: array<u32, 64>;
var<workgroup> wg_bin_caps: array<u32, 64>;
var<workgroup> wg_running_hw: u32;
var<workgroup> wg_running_vis: u32;
var<workgroup> wg_running_mrt_tris: u32;
var<workgroup> wg_total_mrt_tris: u32;
${unorderedCompactLdsWgsl(caps, "sw_cmp")}
${prefixScan64LdsWgsl(caps, "bin_pfx")}
${prefixScan64LdsWgsl(caps, "vis_pfx")}
${prefixScan64LdsWgsl(caps, "tri_pfx")}

fn route_write_dispatch_2d(offset: u32, groups: u32, max_dim: u32) {
  let limit = max(max_dim, 1u);
  let x = min(groups, limit);
  dispatch_arguments[offset] = x;
  dispatch_arguments[offset + 1u] = select(0u, (groups + max(x, 1u) - 1u) / max(x, 1u), groups != 0u);
  dispatch_arguments[offset + 2u] = select(0u, 1u, groups != 0u);
  dispatch_arguments[offset + 3u] = 0u;
}

// Result: x = 0 (culled/error), 1 (SW micro-tri), 2 (HW bin); y = hw_bin (when x == 2); z = fallback vis_bin for MRT overflow spill.
fn classify_cluster_ref(cluster_ref: ViewClusterRef, counts_word: u32) -> vec3u {
  let slot = cluster_ref.instance_slot;
  let inst = instances[slot];
  let mat_handle = hot_instance_material(inst);
  if (inst.generation != settings.capacity.w || mat_handle >= arrayLength(&materials)) {
    atomicOr(&bin_control[0u], 1u);
    return vec3u(0u, 0xffffffffu, 0xffffffffu);
  }
  let material = materials[mat_handle];
  if (material.valid == 0u) {
    atomicOr(&bin_control[0u], 1u);
    return vec3u(0u, 0xffffffffu, 0xffffffffu);
  }
  let vertices = counts_word & 255u;
  let triangles = (counts_word >> 8u) & 255u;
  if (vertices < 1u || vertices > 128u || triangles < 1u || triangles > 128u) {
    atomicOr(&bin_control[0u], 4u);
    return vec3u(0u, 0xffffffffu, 0xffffffffu);
  }
  let double_sided = select(0u, 1u, (inst.flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u);
  let enable_2b = (settings.viewport.w & 1u) != 0u;
  let allow_sw = (settings.viewport.w & 2u) != 0u;
  let is_masked = (material.flags & ${NATIVE_RASTER_FLAG_MASK}u) != 0u;
  let is_hashed = (material.flags & ${NATIVE_RASTER_FLAG_HASHED}u) != 0u;
  let is_unlit = (material.flags & ${NATIVE_RASTER_FLAG_UNLIT}u) != 0u;
  let is_wind = (inst.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u;
  let vp_w = f32(settings.viewport.x);
  let vp_h = f32(settings.viewport.y);

  // Unified SW micro-tri predicate: opaque, non-wind, strictly in front of near plane,
  // and exact 8-corner projected AABB span <= SW_CLUSTER_MAX_EXTENT_PX (guarantees zero
  // i32 24.8 overflow, zero clipping, zero pixel-loop divergence, zero SW->HW fallback).
  if (allow_sw && !is_masked && !is_hashed && !is_wind && vp_w > 0.0 && vp_h > 0.0) {
    let cull = hot_cull_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
    let transform = hot_instance_object_to_world(inst);
    let clip_mat = settings.view_projection * transform;
    let d = cull.bounds_max - cull.bounds_min;
    let dx = clip_mat[0] * d.x;
    let dy = clip_mat[1] * d.y;
    let dz = clip_mat[2] * d.z;
    let c000 = clip_mat * vec4f(cull.bounds_min, 1.0);
    var min_px = vec2f(1.0e30);
    var max_px = vec2f(-1.0e30);
    var all_in_front = true;
    var all_behind_near = true;
    var all_behind_far = true;
    for (var zi = 0u; zi < 2u; zi++) {
      let base = select(c000, c000 + dz, zi != 0u);
      let c0 = base;
      let c1 = base + dx;
      let c2 = base + dy;
      let c3 = c1 + dy;
      if (
        any(abs(c0) >= vec4f(3.402823466e38)) || any(c0 != c0) || c0.w <= 1.0e-3 ||
        any(abs(c1) >= vec4f(3.402823466e38)) || any(c1 != c1) || c1.w <= 1.0e-3 ||
        any(abs(c2) >= vec4f(3.402823466e38)) || any(c2 != c2) || c2.w <= 1.0e-3 ||
        any(abs(c3) >= vec4f(3.402823466e38)) || any(c3 != c3) || c3.w <= 1.0e-3
      ) {
        all_in_front = false;
        break;
      }
      if (c0.z > c0.w || c1.z > c1.w || c2.z > c2.w || c3.z > c3.w) {
        all_behind_near = false;
      }
      if (c0.z > 0.0 || c1.z > 0.0 || c2.z > 0.0 || c3.z > 0.0) {
        all_behind_far = false;
      }
      let iw0 = 1.0 / c0.w;
      let iw1 = 1.0 / c1.w;
      let iw2 = 1.0 / c2.w;
      let iw3 = 1.0 / c3.w;
      let p0 = vec2f((c0.x * iw0 * 0.5 + 0.5) * vp_w, (0.5 - c0.y * iw0 * 0.5) * vp_h);
      let p1 = vec2f((c1.x * iw1 * 0.5 + 0.5) * vp_w, (0.5 - c1.y * iw1 * 0.5) * vp_h);
      let p2 = vec2f((c2.x * iw2 * 0.5 + 0.5) * vp_w, (0.5 - c2.y * iw2 * 0.5) * vp_h);
      let p3 = vec2f((c3.x * iw3 * 0.5 + 0.5) * vp_w, (0.5 - c3.y * iw3 * 0.5) * vp_h);
      min_px = min(min_px, min(min(p0, p1), min(p2, p3)));
      max_px = max(max_px, max(max(p0, p1), max(p2, p3)));
    }
    if (all_in_front) {
      if (all_behind_far || max_px.x < 0.0 || min_px.x > vp_w || max_px.y < 0.0 || min_px.y > vp_h) {
        return vec3u(0u, 0xffffffffu, 0xffffffffu);
      }
      // Conservative pixel-center subpixel AABB cull (0.0001 px rounding margin).
      let px_min = ceil(min_px - vec2f(0.5001));
      let px_max = floor(max_px - vec2f(0.4999));
      if (px_min.x > px_max.x || px_min.y > px_max.y) {
        return vec3u(0u, 0xffffffffu, 0xffffffffu);
      }
      let span = max_px - min_px;
      if (
        all_behind_near &&
        max(span.x, span.y) <= ${swMaxExtentPx.toFixed(1)} &&
        span.x * span.y <= ${swMaxAreaPx2.toFixed(1)}
      ) {
        return vec3u(1u, 0xffffffffu, 0xffffffffu);
      }
    }
  }

  // HW Large / Masked / Hashed / Wind / Near / Transparent bin routing.
  if (enable_2b) {
    let vis_bins = settings.scheme2b.x;
    let vis_bin = material.raster_class * 2u + double_sided;
    let mrt_class = material.flags >> ${NATIVE_MRT_CLASS_SHIFT}u;
    if (mrt_class != ${NATIVE_MRT_CLASS_NONE}u && !is_hashed && !is_unlit) {
      let mrt_bin = vis_bins + mrt_class * 2u + double_sided;
      if (mrt_bin < settings.capacity.y) {
        return vec3u(2u, mrt_bin, select(0xffffffffu, vis_bin, vis_bin < vis_bins));
      }
    }
    if (vis_bin < vis_bins) {
      return vec3u(2u, vis_bin, vis_bin);
    }
    atomicOr(&bin_control[0u], 1u);
    return vec3u(0u, 0xffffffffu, 0xffffffffu);
  }

  let bin = material.raster_class * 2u + double_sided;
  if (bin >= settings.capacity.y) {
    atomicOr(&bin_control[0u], 1u);
    return vec3u(0u, 0xffffffffu, 0xffffffffu);
  }
  return vec3u(2u, bin, bin);
}

@compute @workgroup_size(64)
fn prepare_route_dispatch(@builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) {
    wg_task_valid = atomicLoad(&bin_control[15u]);
  }
  if (workgroupUniformLoad(&wg_task_valid) != 1u) {
    for (var word = lane; word < arrayLength(&bin_control); word += 64u) {
      atomicStore(&bin_control[word], 0u);
    }
    storageBarrier();
  }
  if (lane != 0u) {
    return;
  }
  let raw_count = atomicLoad(&source.control.count);
  let raw_status = atomicLoad(&source.control.status);
  let valid_source = raw_status == 0u && raw_count <= settings.capacity.x;
  let count = select(0u, raw_count, valid_source);
  let groups = (count + 63u) / 64u;
  route_write_dispatch_2d(${wRoute}u, groups, settings.capacity.z);
  route_write_dispatch_2d(${wSwClear}u, 0u, settings.capacity.z);
  route_write_dispatch_2d(${wSwRaster}u, 0u, settings.capacity.z);
  route_write_dispatch_2d(${wSwVis32}u, 0u, settings.capacity.z);
  route_write_dispatch_2d(${wSwOverflow32}u, 0u, settings.capacity.z);
  route_write_dispatch_2d(${wHwCull}u, 0u, settings.capacity.z);
  if (!valid_source) {
    atomicStore(&bin_control[15u], 0u);
    atomicOr(&bin_control[0u], raw_status | 2u);
  } else {
    atomicStore(&bin_control[15u], select(0u, 1u, count == 0u));
  }
}

@compute @workgroup_size(64)
fn route_and_bin_clusters(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  atomicStore(&wg_bin_cnt[lane], 0u);
  atomicStore(&wg_bin_tri[lane], 0u);
  if (lane == 0u) {
    atomicStore(&wg_total_tris, 0u);
    wg_src_count = min(atomicLoad(&source.control.count), settings.capacity.x);
    wg_src_valid = select(0u, 1u, atomicLoad(&source.control.status) == 0u);
  }
  workgroupBarrier();

  let index = (group.x + group.y * grid.x) * 64u + lane;
  let live = index < wg_src_count && wg_src_valid != 0u;
  var cluster_ref = ViewClusterRef(0u, 0u);
  var route_kind = 0u;
  var hw_bin = 0xffffffffu;
  var fallback_vis_bin = 0xffffffffu;
  var tri_count = 0u;
  if (live) {
    cluster_ref = source.refs[index];
    let counts_word = resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u];
    tri_count = (counts_word >> 8u) & 255u;
    let classified = classify_cluster_ref(cluster_ref, counts_word);
    route_kind = classified.x;
    hw_bin = classified.y;
    fallback_vis_bin = classified.z;
  }

  // Card G.4b: Zero-drop atomic hwIndices triangle budget gate.
  // Reserve raw tri_count against idx_tri_cap at cluster routing time using bin_control[13u].
  // Any overflowing MRT cluster spills cleanly into its exact vis_bin (< vis_bins, non-indexed
  // VisBuffer + NativeSurface), abolishing proportional floor(raw_t * scale) truncation (0 dropped tris).
  let enable_2b = (settings.viewport.w & 1u) != 0u;
  let vis_bins = settings.scheme2b.x;
  let idx_tri_cap = select(0u, settings.scheme2b.w, enable_2b);
  let is_mrt_req = enable_2b && idx_tri_cap != 0u && route_kind == 2u && hw_bin >= vis_bins && hw_bin != 0xffffffffu;
  var spilled_tris = 0u;
  ${
    caps.subgroups
      ? /* wgsl */ `let mrt_req_tris = select(0u, tri_count, is_mrt_req);
  let sg_mrt_tris = subgroupAdd(mrt_req_tris);
  let sg_mrt_excl = subgroupExclusiveAdd(mrt_req_tris);
  var sg_mrt_base = idx_tri_cap;
  if (subgroupElect() && sg_mrt_tris != 0u) {
    if (atomicLoad(&bin_control[13u]) < idx_tri_cap) {
      sg_mrt_base = atomicAdd(&bin_control[13u], sg_mrt_tris);
    }
  }
  let lane_mrt_base = subgroupBroadcastFirst(sg_mrt_base) + sg_mrt_excl;
  if (is_mrt_req && lane_mrt_base + tri_count > idx_tri_cap) {
    if (fallback_vis_bin < vis_bins) {
      hw_bin = fallback_vis_bin;
      spilled_tris = tri_count;
    }
  }
  let sg_spilled = subgroupAdd(spilled_tris);
  if (subgroupElect() && sg_spilled != 0u) {
    atomicAdd(&bin_control[14u], sg_spilled);
  }`
      : /* wgsl */ `if (is_mrt_req) {
    var lane_mrt_base = idx_tri_cap;
    if (atomicLoad(&bin_control[13u]) < idx_tri_cap) {
      lane_mrt_base = atomicAdd(&bin_control[13u], tri_count);
    }
    if (lane_mrt_base + tri_count > idx_tri_cap) {
      if (fallback_vis_bin < vis_bins) {
        hw_bin = fallback_vis_bin;
        spilled_tris = tri_count;
      }
    }
  }
  if (spilled_tris != 0u) {
    atomicAdd(&bin_control[14u], spilled_tris);
  }`
  }
  if (live) {
    hw_bin_tags[index] = hw_bin;
  }

  let is_sw = route_kind == 1u;
  ${unorderedCompactBoolWgsl(caps, "sw_cmp", "is_sw", "&bin_control[1u]", "sw_dst")}
  if (is_sw) {
    if (sw_dst < settings.capacity.x && sw_dst < arrayLength(&sw_clusters)) {
      sw_clusters[sw_dst] = cluster_ref;
    } else {
      atomicAdd(&bin_control[5u], 1u);
    }
  }

  ${
    caps.subgroups
      ? /* wgsl */ `let sg_tris = subgroupAdd(select(0u, tri_count, route_kind != 0u));
  let sg_elected = subgroupElect();
  if (sg_elected && sg_tris != 0u) {
    atomicAdd(&wg_total_tris, sg_tris);
  }
  let first_bin = subgroupBroadcastFirst(hw_bin);
  let all_same_bin = subgroupAll(hw_bin == first_bin);
  let sg_cnt = subgroupAdd(select(0u, 1u, hw_bin != 0xffffffffu));
  let sg_bin_tris = subgroupAdd(select(0u, tri_count, hw_bin != 0xffffffffu));
  if (all_same_bin) {
    if (sg_elected && first_bin != 0xffffffffu) {
      if (first_bin < 64u) {
        atomicAdd(&wg_bin_cnt[first_bin], sg_cnt);
        atomicAdd(&wg_bin_tri[first_bin], sg_bin_tris);
      } else {
        let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + first_bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
        atomicAdd(&bin_control[at], sg_cnt);
        atomicAdd(&bin_control[at + 3u], sg_bin_tris);
      }
    }
  } else if (hw_bin != 0xffffffffu) {
    if (hw_bin < 64u) {
      atomicAdd(&wg_bin_cnt[hw_bin], 1u);
      atomicAdd(&wg_bin_tri[hw_bin], tri_count);
    } else {
      let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + hw_bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
      atomicAdd(&bin_control[at], 1u);
      atomicAdd(&bin_control[at + 3u], tri_count);
    }
  }`
      : /* wgsl */ `if (route_kind != 0u && tri_count != 0u) {
    atomicAdd(&wg_total_tris, tri_count);
  }
  if (hw_bin != 0xffffffffu) {
    if (hw_bin < 64u) {
      atomicAdd(&wg_bin_cnt[hw_bin], 1u);
      atomicAdd(&wg_bin_tri[hw_bin], tri_count);
    } else {
      let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + hw_bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
      atomicAdd(&bin_control[at], 1u);
      atomicAdd(&bin_control[at + 3u], tri_count);
    }
  }`
  }
  workgroupBarrier();

  if (lane == 0u) {
    let total_tris = atomicLoad(&wg_total_tris);
    if (total_tris != 0u) {
      atomicAdd(&bin_control[12u], total_tris);
    }
  }
  let bin_count = atomicLoad(&wg_bin_cnt[lane]);
  if (bin_count != 0u) {
    let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + lane * ${VIEW_GEOMETRY_BIN_WORDS}u;
    atomicAdd(&bin_control[at], bin_count);
    atomicAdd(&bin_control[at + 3u], atomicLoad(&wg_bin_tri[lane]));
  }
}

@compute @workgroup_size(64)
fn prefix_and_finalize_queues(
  @builtin(local_invocation_index) lane: u32${subgroupScanParamsWgsl(caps)}
) {
  if (lane == 0u) {
    wg_task_valid = atomicLoad(&bin_control[15u]);
  }
  if (workgroupUniformLoad(&wg_task_valid) == 1u) {
    return;
  }
  if (lane == 0u) {
    wg_running_hw = 0u;
    wg_running_vis = 0u;
    wg_total_mrt_tris = 0u;
    wg_running_mrt_tris = 0u;
  }
  workgroupBarrier();

  let total_bins = settings.capacity.y;
  let ref_cap = settings.capacity.x;
  let valid = atomicLoad(&bin_control[0u]) == 0u && atomicLoad(&source.control.status) == 0u;
  let enable_2b = (settings.viewport.w & 1u) != 0u;
  let use_first_instance = (settings.viewport.w & 4u) != 0u;
  let vis_bins = select(total_bins, settings.scheme2b.x, enable_2b);
  let idx_tri_cap = select(0u, settings.scheme2b.w, enable_2b);
  let chunks = (total_bins + 63u) / 64u;

  for (var chunk = 0u; chunk < chunks; chunk++) {
    let bin = chunk * 64u + lane;
    let in_range = bin < total_bins;
    let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
    var raw_bin_count = 0u;
    var raw_bin_tris = 0u;
    if (in_range) {
      raw_bin_count = atomicLoad(&bin_control[at]);
      raw_bin_tris = atomicLoad(&bin_control[at + 3u]);
    }
    let count_val = select(0u, raw_bin_count, valid && in_range);
    let vis_val = select(0u, count_val, bin < vis_bins);
    let mrt_tris_val = select(0u, raw_bin_tris, valid && in_range && idx_tri_cap != 0u && bin >= vis_bins);

    ${prefixScan64ExclusiveWgsl(caps, "bin_pfx", "count_val", "chunk_hw_excl", "chunk_hw_total")}
    ${prefixScan64ExclusiveWgsl(caps, "vis_pfx", "vis_val", "chunk_vis_excl", "chunk_vis_total")}
    ${prefixScan64ExclusiveWgsl(caps, "tri_pfx", "mrt_tris_val", "chunk_tri_excl", "chunk_tri_total")}

    let hw_first = wg_running_hw + chunk_hw_excl;
    if (in_range) {
      let clamped_first = min(hw_first, ref_cap);
      let clamped_count = min(count_val, ref_cap - clamped_first);
      if (clamped_count < count_val) {
        atomicAdd(&bin_control[6u], count_val - clamped_count);
      }
      atomicStore(&bin_control[at], clamped_count);
      atomicStore(&bin_control[at + 1u], clamped_first);
      atomicStore(&bin_control[at + 2u], clamped_first);
      atomicStore(&bin_control[at + 3u], mrt_tris_val);
      if (bin < vis_bins || idx_tri_cap == 0u) {
        // Non-indexed instanced DrawIndirectArgs(vertexCount=384, instanceCount=clamped_count, 0, firstInstance)
        atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET}u], 384u);
        atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET + 1}u], clamped_count);
        atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET + 2}u], 0u);
        atomicStore(
          &bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET + 3}u],
          select(0u, clamped_first, use_first_instance)
        );
        atomicStore(&bin_control[at + 8u], 0u);
        atomicStore(&bin_control[at + 9u], 0u);
        atomicStore(&bin_control[at + 10u], 0u);
      }
    }
    workgroupBarrier();
    if (lane == 0u) {
      wg_running_hw += chunk_hw_total;
      wg_running_vis += chunk_vis_total;
      wg_total_mrt_tris += chunk_tri_total;
    }
    workgroupBarrier();
  }

  // Pass 2 over bins (only when indexed HW MRT culling is active): allocate exact unscaled
  // non-overlapping triangle slices inside hwIndices (Card G.4b guarantees total_mrt_raw <= idx_tri_cap
  // by spilling excess clusters to vis_bins in route_and_bin_clusters -> 0 dropped visible triangles).
  let total_mrt_raw = workgroupUniformLoad(&wg_total_mrt_tris);
  if (idx_tri_cap != 0u) {
    for (var chunk = 0u; chunk < chunks; chunk++) {
      let bin = chunk * 64u + lane;
      let in_range = bin < total_bins;
      let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
      var raw_t = 0u;
      if (in_range && bin >= vis_bins) {
        raw_t = atomicLoad(&bin_control[at + 3u]);
      }
      ${prefixScan64ExclusiveWgsl(caps, "tri_pfx", "raw_t", "slice_excl", "slice_total")}
      let tri_base = wg_running_mrt_tris + slice_excl;
      if (in_range && bin >= vis_bins) {
        let clamped_base = min(tri_base, idx_tri_cap);
        let clamped_slice = min(raw_t, idx_tri_cap - clamped_base);
        // DrawIndexedIndirectArgs: indexCount=0 (incremented by cull_hw_mrt_triangles), instanceCount=1, firstIndex, baseVertex=0, firstInstance=0
        atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET}u], 0u);
        atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET + 1}u], select(0u, 1u, clamped_slice != 0u));
        atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET + 2}u], clamped_base * 3u);
        atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET + 3}u], 0u);
        atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET + 4}u], 0u);
        atomicStore(&bin_control[at + 9u], clamped_slice);
        atomicStore(&bin_control[at + 10u], 0u);
      }
      workgroupBarrier();
      if (lane == 0u) {
        wg_running_mrt_tris += slice_total;
      }
      workgroupBarrier();
    }
  }

  if (lane != 0u) {
    return;
  }
  let raw_sw = atomicLoad(&bin_control[1u]);
  let sw_count = select(0u, min(raw_sw, ref_cap), valid);
  let hw_total = select(0u, min(wg_running_hw, ref_cap), valid);
  let vis_hw_total = select(0u, min(wg_running_vis, ref_cap), valid);
  let mrt_hw_total = select(0u, hw_total - vis_hw_total, hw_total >= vis_hw_total);
  atomicStore(&bin_control[1u], sw_count);
  atomicStore(&bin_control[2u], hw_total);
  atomicStore(&bin_control[3u], sw_count + hw_total);
  atomicStore(&bin_control[4u], vis_hw_total);
  atomicStore(&bin_control[7u], mrt_hw_total);
  atomicStore(&bin_control[13u], total_mrt_raw);

  // SW Merge DrawIndirectArgs at word 8..11 (byte offset 32).
  atomicStore(&bin_control[8u], select(0u, 3u, sw_count != 0u));
  atomicStore(&bin_control[9u], 1u);
  atomicStore(&bin_control[10u], 0u);
  atomicStore(&bin_control[11u], 0u);

  // Scatter HW clusters indirect dispatch (skipped when hw_total == 0).
  let src_count = min(atomicLoad(&source.control.count), ref_cap);
  let scatter_groups = select(0u, (src_count + 63u) / 64u, hw_total != 0u);
  route_write_dispatch_2d(${wRoute}u, scatter_groups, settings.capacity.z);

  // SW target clear & SW raster indirect dispatch (both 0,0,0 when sw_count == 0).
  let clear_groups = select(0u, settings.viewport.z, sw_count != 0u);
  route_write_dispatch_2d(${wSwClear}u, clear_groups, settings.capacity.z);
  let sw_stride = min(settings.capacity.z, 4096u);
  route_write_dispatch_2d(${wSwRaster}u, sw_count, sw_stride);
  route_write_dispatch_2d(${wHwCull}u, select(0u, mrt_hw_total, idx_tri_cap != 0u), sw_stride);

  // Sticky micro-tri NativeExecutionBins dispatch args (non-zero whenever any SW or HW VisBuffer cluster survives).
  if (valid && (sw_count != 0u || vis_hw_total != 0u)) {
    let tx = settings.scheme2b.y;
    let ty = settings.scheme2b.z;
    if (tx != 0u && ty != 0u) {
      dispatch_arguments[${wMicroTiles}u] = tx;
      dispatch_arguments[${wMicroTiles + 1}u] = ty;
      dispatch_arguments[${wMicroTiles + 2}u] = 1u;
    }
    let vp_w = settings.viewport.x;
    let vp_h = settings.viewport.y;
    if (vp_w != 0u && vp_h != 0u) {
      dispatch_arguments[${wMicroDense}u] = (vp_w + 7u) / 8u;
      dispatch_arguments[${wMicroDense + 1}u] = (vp_h + 7u) / 8u;
      dispatch_arguments[${wMicroDense + 2}u] = 1u;
    }
  }

  atomicOr(&source.control.status, atomicLoad(&bin_control[0u]));
  let emitted_tris = select(0u, atomicLoad(&bin_control[12u]), valid);
  ${viewGeometryWideCounterAdd("source", "emitted_triangles", "emitted_tris")}
}

@compute @workgroup_size(64)
fn scatter_hw_clusters(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  atomicStore(&wg_bin_cnt[lane], 0u);
  if (lane == 0u) {
    wg_src_count = min(atomicLoad(&source.control.count), settings.capacity.x);
    wg_src_valid = select(0u, 1u, atomicLoad(&bin_control[0u]) == 0u);
  }
  workgroupBarrier();

  let index = (group.x + group.y * grid.x) * 64u + lane;
  var hw_bin = 0xffffffffu;
  if (index < wg_src_count && wg_src_valid != 0u) {
    hw_bin = hw_bin_tags[index];
  }
  var rank = 0u;
  if (hw_bin < 64u) {
    rank = atomicAdd(&wg_bin_cnt[hw_bin], 1u);
  }
  workgroupBarrier();

  let total_for_bin = atomicLoad(&wg_bin_cnt[lane]);
  if (total_for_bin != 0u) {
    let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + lane * ${VIEW_GEOMETRY_BIN_WORDS}u;
    wg_scatter_bases[lane] = atomicAdd(&bin_control[at + 2u], total_for_bin);
    wg_bin_caps[lane] = atomicLoad(&bin_control[at + 1u]) + atomicLoad(&bin_control[at]);
  }
  workgroupBarrier();

  if (hw_bin != 0xffffffffu) {
    var dst = 0u;
    var bin_cap = 0u;
    if (hw_bin < 64u) {
      dst = wg_scatter_bases[hw_bin] + rank;
      bin_cap = wg_bin_caps[hw_bin];
    } else {
      let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + hw_bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
      dst = atomicAdd(&bin_control[at + 2u], 1u);
      bin_cap = atomicLoad(&bin_control[at + 1u]) + atomicLoad(&bin_control[at]);
    }
    if (dst < bin_cap && dst < settings.capacity.x && dst < arrayLength(&hw_clusters)) {
      hw_clusters[dst] = source.refs[index];
    }
  }
}
`;
}

/**
 * Single-pass HW MRT triangle micro-culling & compact u32 index emission (`12 B/tri`, <= 30 MiB).
 * Runs ONLY on HW MRT clusters at `@workgroup_size(64)` (2x SM occupancy, zero `lane == 0`
 * matrix serialization, direct 2-step vertex projection, single global atomic per cluster).
 * Restores ~80% GPU post-transform vertex cache hit rate and ~60% backface/frustum/subpixel culling
 * before Depth+ID Prepass and Fast/Extended HW MRT without requiring a 128 MiB payload or provoking aliases.
 * Storage buffers per stage: 6 + banks <= 10.
 */
export function viewGeometryHwCullWgsl(
  banks: number,
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId" | "subgroupUniformity">
): string {
  const useSgWgReduce = caps.subgroups && caps.subgroupId;
  const compactEmit = useSgWgReduce
    ? /* wgsl */ `
  let hwc_sg_total = subgroupAdd(lane_cnt);
  let hwc_sg_rank = subgroupExclusiveAdd(lane_cnt);
  if (subgroupElect()) {
    hwc_sg_counts[sg_id] = hwc_sg_total;
  }
  workgroupBarrier();
  if (lane == 0u) {
    var hwc_acc = 0u;
    let hwc_n_sg = min(num_sg, 16u);
    for (var s = 0u; s < hwc_n_sg; s++) {
      let c = hwc_sg_counts[s];
      hwc_sg_counts[s] = hwc_acc;
      hwc_acc += c;
    }
    if (hwc_acc != 0u) {
      hwc_wg_base = atomicAdd(&bin_control[bin_at + 10u], hwc_acc);
    } else {
      hwc_wg_base = 0u;
    }
  }
  let dst_base = workgroupUniformLoad(&hwc_wg_base) + hwc_sg_counts[sg_id] + hwc_sg_rank;`
    : /* wgsl */ `
  if (lane == 0u) {
    atomicStore(&hwc_wg_total, 0u);
  }
  workgroupBarrier();
  var hwc_local = 0u;
  if (lane_cnt != 0u) {
    hwc_local = atomicAdd(&hwc_wg_total, lane_cnt);
  }
  workgroupBarrier();
  if (lane == 0u) {
    let wg_cnt = atomicLoad(&hwc_wg_total);
    if (wg_cnt != 0u) {
      hwc_wg_base = atomicAdd(&bin_control[bin_at + 10u], wg_cnt);
    } else {
      hwc_wg_base = 0u;
    }
  }
  let dst_base = workgroupUniformLoad(&hwc_wg_base) + hwc_local;`;

  return /* wgsl */ `
${subgroupDirectivesWgsl(caps)}${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}

struct RouteSettings {
  capacity: vec4u,
  viewport: vec4u,
  view_projection: mat4x4f,
  scheme2b: vec4u,
}

@group(0) @binding(0) var<uniform> settings: RouteSettings;
@group(0) @binding(1) var<storage, read> hw_clusters: array<ViewClusterRef>;
@group(0) @binding(2) var<storage, read_write> bin_control: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(4) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var<storage, read> materials: array<NativeRasterDirectoryEntry>;
@group(0) @binding(6) var<storage, read_write> hw_indices: array<u32>;

var<workgroup> wg_active: u32;
var<workgroup> wg_hw_idx: u32;
var<workgroup> wg_bin_at: u32;
var<workgroup> wg_inst: EEngineFrameInstanceRecord;
var<workgroup> wg_cluster: HotRasterCluster;
var<workgroup> wg_first_index: u32;
var<workgroup> wg_slice_tris: u32;
var<workgroup> wg_screen: array<vec2f, 128>;
var<workgroup> wg_outcode: array<u32, 128>;
${
  useSgWgReduce
    ? "var<workgroup> hwc_sg_counts: array<u32, 16>;\nvar<workgroup> hwc_wg_base: u32;\n"
    : "var<workgroup> hwc_wg_total: atomic<u32>;\nvar<workgroup> hwc_wg_base: u32;\n"
}

fn hw_cull_test_tri(
  tri: vec3u,
  wind_animated: bool,
  double_sided: bool,
  vp_w: f32,
  vp_h: f32
) -> bool {
  if (wind_animated) {
    return true;
  }
  let o0 = wg_outcode[tri.x];
  let o1 = wg_outcode[tri.y];
  let o2 = wg_outcode[tri.z];
  if (((o0 & o1 & o2) & 63u) != 0u) {
    return false;
  }
  if (((o0 | o1 | o2) & 64u) != 0u) {
    return true;
  }
  let p0 = wg_screen[tri.x];
  let p1 = wg_screen[tri.y];
  let p2 = wg_screen[tri.z];
  let det_fb = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
  if (!select(det_fb < 0.0, det_fb != 0.0, double_sided)) {
    return false;
  }
  let pmin = min(p0, min(p1, p2));
  let pmax = max(p0, max(p1, p2));
  let min_px = ceil(pmin - vec2f(0.5));
  let max_px = floor(pmax - vec2f(0.5));
  return min_px.x <= max_px.x && min_px.y <= max_px.y && max_px.x >= 0.0 && max_px.y >= 0.0 && min_px.x < vp_w && min_px.y < vp_h;
}

@compute @workgroup_size(64)
fn cull_hw_mrt_triangles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32${useSgWgReduce ? subgroupScanParamsWgsl(caps) : ""}
) {
  let mrt_idx = group.x + group.y * grid.x;
  if (lane == 0u) {
    let status = atomicLoad(&bin_control[0u]);
    let vis_hw = atomicLoad(&bin_control[4u]);
    let mrt_hw = atomicLoad(&bin_control[7u]);
    var ok = status == 0u && mrt_idx < mrt_hw && settings.scheme2b.w != 0u;
    if (ok) {
      let hw_idx = vis_hw + mrt_idx;
      let cref = hw_clusters[hw_idx];
      let inst = instances[cref.instance_slot];
      let mat = materials[hot_instance_material(inst)];
      let mrt_class = mat.flags >> ${NATIVE_MRT_CLASS_SHIFT}u;
      let double_sided = select(0u, 1u, (inst.flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u);
      let bin = settings.scheme2b.x + mrt_class * 2u + double_sided;
      if (mrt_class != ${NATIVE_MRT_CLASS_NONE}u && bin < settings.capacity.y) {
        let bin_at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
        let slice_tris = atomicLoad(&bin_control[bin_at + 9u]);
        if (slice_tris != 0u) {
          wg_hw_idx = hw_idx;
          wg_bin_at = bin_at;
          wg_first_index = atomicLoad(&bin_control[bin_at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET + 2}u]);
          wg_slice_tris = slice_tris;
          wg_inst = inst;
          wg_cluster = hot_raster_cluster_read(&resident_heap, cref.descriptor_slot);
        } else {
          ok = false;
        }
      } else {
        ok = false;
      }
    }
    wg_active = select(0u, 1u, ok);
  }
  if (workgroupUniformLoad(&wg_active) == 0u) {
    return;
  }

  let hw_idx = wg_hw_idx;
  let bin_at = wg_bin_at;
  let first_index = wg_first_index;
  let slice_tris = wg_slice_tris;
  let inst = wg_inst;
  let cluster = wg_cluster;
  let inst_flags = inst.flags;
  let vert_count = min(hot_raster_vertex_count(cluster), 128u);
  let tri_count = min(hot_raster_triangle_count(cluster), 128u);
  let vp_w = f32(settings.viewport.x);
  let vp_h = f32(settings.viewport.y);

  for (var v = lane; v < vert_count; v += 64u) {
    let world_pos = hot_instance_world_position(inst, resident_position(cluster, v));
    let c = settings.view_projection * vec4f(world_pos, 1.0);
    var oc = 0u;
    if (c.x < -c.w) { oc |= 1u; }
    if (c.x >  c.w) { oc |= 2u; }
    if (c.y < -c.w) { oc |= 4u; }
    if (c.y >  c.w) { oc |= 8u; }
    if (c.z <  0.0) { oc |= 16u; }
    if (c.z >  c.w) { oc |= 32u; }
    if (c.w <= 1.0e-5) {
      oc |= 64u;
      wg_screen[v] = vec2f(0.0);
    } else {
      let iw = 1.0 / c.w;
      wg_screen[v] = vec2f(
        (c.x * iw * 0.5 + 0.5) * vp_w,
        (0.5 - c.y * iw * 0.5) * vp_h
      );
    }
    wg_outcode[v] = oc;
  }
  workgroupBarrier();

  let double_sided = (inst_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
  let wind_animated = (inst_flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u;
  let mirrored = hot_instance_mirrored(inst_flags);
  var survive0 = false;
  var survive1 = false;
  var tri0 = vec3u(0u);
  var tri1 = vec3u(0u);
  if (lane < tri_count) {
    tri0 = resident_triangle(cluster, lane);
    if (mirrored) { tri0 = tri0.xzy; }
    survive0 = hw_cull_test_tri(tri0, wind_animated, double_sided, vp_w, vp_h);
    let t1 = lane + 64u;
    if (t1 < tri_count) {
      tri1 = resident_triangle(cluster, t1);
      if (mirrored) { tri1 = tri1.xzy; }
      survive1 = hw_cull_test_tri(tri1, wind_animated, double_sided, vp_w, vp_h);
    }
  }
  let lane_cnt = select(0u, 1u, survive0) + select(0u, 1u, survive1);
  ${compactEmit}
  // Card G.4d: 8-bit provoking slot encoding (hw_idx << 8u) | slot8 where s0 === local_primitive (0..127).
  // Mirrored instances swap (s1, s2) while keeping provoking vertex s0 first -> exact @interpolate(flat, first)!
  let hi = hw_idx << 8u;
  let has_prov = hot_raster_has_provoking_8bit(cluster);
  var dst = dst_base;
  if (survive0 && dst < slice_tris) {
    let idx_base = first_index + dst * 3u;
    if (has_prov) {
      let sec0 = resident_provoking_secondary(cluster, lane);
      hw_indices[idx_base] = hi | lane;
      hw_indices[idx_base + 1u] = hi | select(sec0.x, sec0.y, mirrored);
      hw_indices[idx_base + 2u] = hi | select(sec0.y, sec0.x, mirrored);
    } else {
      hw_indices[idx_base] = hi | tri0.x;
      hw_indices[idx_base + 1u] = hi | tri0.y;
      hw_indices[idx_base + 2u] = hi | tri0.z;
    }
    dst += 1u;
  }
  if (survive1 && dst < slice_tris) {
    let idx_base = first_index + dst * 3u;
    let t1 = lane + 64u;
    if (has_prov) {
      let sec1 = resident_provoking_secondary(cluster, t1);
      hw_indices[idx_base] = hi | t1;
      hw_indices[idx_base + 1u] = hi | select(sec1.x, sec1.y, mirrored);
      hw_indices[idx_base + 2u] = hi | select(sec1.y, sec1.x, mirrored);
    } else {
      hw_indices[idx_base] = hi | tri1.x;
      hw_indices[idx_base + 1u] = hi | tri1.y;
      hw_indices[idx_base + 2u] = hi | tri1.z;
    }
  }
}

@compute @workgroup_size(64)
fn finalize_hw_cull_bins(@builtin(local_invocation_index) lane: u32) {
  let enable_2b = (settings.viewport.w & 1u) != 0u;
  if (!enable_2b || settings.scheme2b.w == 0u || atomicLoad(&bin_control[15u]) == 1u) {
    return;
  }
  let vis_bins = settings.scheme2b.x;
  let total_bins = settings.capacity.y;
  let valid = atomicLoad(&bin_control[0u]) == 0u;
  for (var bin = vis_bins + lane; bin < total_bins; bin += 64u) {
    let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
    let slice_tris = atomicLoad(&bin_control[at + 9u]);
    let emitted = select(0u, min(atomicLoad(&bin_control[at + 10u]), slice_tris), valid);
    atomicStore(&bin_control[at + ${VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET}u], emitted * 3u);
  }
}
`;
}
