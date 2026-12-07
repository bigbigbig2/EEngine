import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { SW_CLUSTER_MAX_EXTENT_PX } from "../gpu/ResidentClusterAbi.js";
import { VIEW_GEOMETRY_WGSL, viewGeometryWideCounterAdd } from "../gpu/ViewGeometryAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "./resident_geometry.js";
import {
  NATIVE_MRT_CLASS_NONE,
  NATIVE_MRT_CLASS_SHIFT,
  NATIVE_RASTER_DIRECTORY_WGSL,
  NATIVE_RASTER_FLAG_HASHED,
  NATIVE_RASTER_FLAG_MASK,
  NATIVE_RASTER_FLAG_UNLIT
} from "../gpu/GpuNativeMaterialPublication.js";

/** Resident indexed pulling: compact triangle indices and exact primitive IDs.
 * No clip/owner output or per-triangle geometric culling. Native clipping and
 * vertex reuse stay with the hardware. All bins partition one bounded scratch;
 * reservations come from GPU pre-cull counts, never from a CPU certificate. */
export function viewGeometryPacketWgsl(banks: number, provoking: boolean): string {
  return /* wgsl */ `
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}
struct PacketSettings {
  // packet capacity, total bin count, maximum compute workgroups, generation
  capacity: vec4u,
  // uint32 index, original primitive word bases, packed viewport, triangle cap
  payload: vec4u,
  // current frame view-projection matrix (HotFrameInstance is view-independent 64 B)
  view_projection: mat4x4f,
  // Scheme 2B routing: x=vis_bin_count, y=enable_2b, z=micro_tiles_x, w=micro_tiles_y
  scheme2b: vec4u,
}
@group(0) @binding(0) var<uniform> settings: PacketSettings;
@group(0) @binding(1) var<storage, read_write> source: ViewClusterQueue;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<storage, read> materials: array<NativeRasterDirectoryEntry>;
@group(0) @binding(5) var<storage, read_write> packet: array<u32>;
// 16-word header (0 status, 1-4 diagnostics, 5 scaled bins, 6 dropped
// triangles, 15 empty flag), then 12 words/bin: pre-cull V / reserved T,
// V/T base, actual V/T, drawIndexed(5 words), reserved. CPU never reads
// counts to encode this frame.
@group(0) @binding(6) var<storage, read_write> control: array<atomic<u32>>;
// Only preparation binds this group. Indirect consumer layouts exclude it.
@group(1) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;
var<workgroup> bin_ids: array<u32, 64>;
var<workgroup> bin_triangles: array<u32, 64>;
var<workgroup> triangle_base: u32;
var<workgroup> write_limit: u32;
var<workgroup> task_valid: u32;
var<workgroup> wg_clip: array<vec4f, 128>;
var<workgroup> wg_survive: atomic<u32>;
var<workgroup> wg_fin_written: atomic<u32>;
var<workgroup> wg_fin_survived: atomic<u32>;
var<workgroup> wg_fin_dropped: atomic<u32>;
var<workgroup> wg_fin_micro_written: atomic<u32>;
var<workgroup> wg_cluster: HotRasterCluster;
var<workgroup> wg_topology: u32;
var<workgroup> wg_clip_mat: mat4x4f;
var<workgroup> wg_bin: u32;
var<workgroup> wg_triangles: u32;
var<workgroup> wg_vertices: u32;
var<workgroup> wg_alias_count: u32;
var<workgroup> wg_flags: u32;

fn packet_bin_for_ref(cluster_ref: ViewClusterRef) -> u32 {
  let slot = cluster_ref.instance_slot;
  let inst = instances[slot];
  let mat_handle = hot_instance_material(inst);
  if inst.generation != settings.capacity.w || mat_handle >= arrayLength(&materials) { return 0xffffffffu; }
  let material = materials[mat_handle];
  let double_sided = select(0u, 1u, (inst.flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u);
  if material.valid == 0u { return 0xffffffffu; }
  if (settings.scheme2b.y != 0u) {
    let vis_bins = settings.scheme2b.x;
    let mrt_class = material.flags >> ${NATIVE_MRT_CLASS_SHIFT}u;
    let is_masked = (material.flags & ${NATIVE_RASTER_FLAG_MASK}u) != 0u;
    let is_hashed = (material.flags & ${NATIVE_RASTER_FLAG_HASHED}u) != 0u;
    let is_unlit = (material.flags & ${NATIVE_RASTER_FLAG_UNLIT}u) != 0u;
    let is_wind = (inst.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u;
    if (mrt_class != ${NATIVE_MRT_CLASS_NONE}u && !is_hashed && !is_unlit) {
      var route_hw_mrt = is_masked || is_wind;
      if (!route_hw_mrt) {
        let cull = hot_cull_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
        let local_c = (cull.bounds_min + cull.bounds_max) * 0.5;
        let local_r = length(cull.bounds_max - cull.bounds_min) * 0.5;
        let world_c = hot_instance_world_position(inst, local_c);
        let world_r = local_r * inst.conservative_scale;
        let clip_c = settings.view_projection * vec4f(world_c, 1.0);
        let crosses_near = clip_c.w <= world_r * 1.15 + 1.0e-4;
        if (crosses_near) {
          route_hw_mrt = true;
        } else {
          let vp_w = f32(settings.payload.z & 0xffffu);
          let vp_h = f32(settings.payload.z >> 16u);
          let row0 = vec3f(settings.view_projection[0].x, settings.view_projection[1].x, settings.view_projection[2].x);
          let row1 = vec3f(settings.view_projection[0].y, settings.view_projection[1].y, settings.view_projection[2].y);
          let proj_scale = max(length(row0) * vp_w, length(row1) * vp_h);
          let max_extent_px = (world_r / max(clip_c.w, 1.0e-4)) * proj_scale;
          route_hw_mrt = max_extent_px > ${SW_CLUSTER_MAX_EXTENT_PX.toFixed(1)};
        }
      }
      if (route_hw_mrt) {
        let mrt_bin = vis_bins + mrt_class * 2u + double_sided;
        if (mrt_bin < settings.capacity.y) {
          return mrt_bin;
        }
      }
    }
    let vis_bin = material.raster_class * 2u + double_sided;
    if (vis_bin >= vis_bins) { return 0xffffffffu; }
    return vis_bin;
  }
  if material.raster_class >= settings.capacity.y / 2u { return 0xffffffffu; }
  return material.raster_class * 2u + double_sided;
}
fn packet_alias_vertex(topology: u32, alias_index: u32) -> u32 {
  ${provoking ? "return resident_heap[topology + 2u + alias_index];" : "return alias_index;"}
}
fn packet_alias_triangle(cluster: HotRasterCluster, topology: u32, alias_count: u32, primitive: u32) -> vec3u {
  ${provoking ? `let index_base = topology + 2u + alias_count;
  let corner = primitive * 3u;
  let w = index_base + (corner >> 1u);
  let w0 = resident_heap[w];
  let w1 = resident_heap[w + 1u];
  if (corner & 1u) == 0u {
    return vec3u(w0 & 65535u, w0 >> 16u, w1 & 65535u);
  }
  return vec3u(w0 >> 16u, w1 & 65535u, w1 >> 16u);` : "return resident_triangle(cluster, primitive);"}
}
// Pre-projected vertex record in wg_clip[v]:
//  - Non-finite vertex: w >= 3.402823466e38 (keeps triangle conservatively)
//  - Near-plane / behind-camera vertex: w <= 1e-6 (raw clip coords; kept if any w > 0)
//  - Ordinary vertex (1e-6 < w < 3.4e38): xy = precomputed framebuffer (px, py), z = clip.z, w = clip.w
fn packet_triangle_visible(c0: vec4f, c1: vec4f, c2: vec4f, vp_w: f32, vp_h: f32, double_sided: bool) -> bool {
  if c0.w >= 3.402823466e38 || c1.w >= 3.402823466e38 || c2.w >= 3.402823466e38 {
    return true;
  }
  if c0.w <= 0.0 && c1.w <= 0.0 && c2.w <= 0.0 { return false; }
  // Triangles straddling the camera plane w <= 1e-6 keep full hardware clipping.
  if c0.w <= 1e-6 || c1.w <= 1e-6 || c2.w <= 1e-6 { return true; }
  let w_scale = max(1.0, max(c0.w, max(c1.w, c2.w)));
  let eps = 1e-5 * w_scale;
  if (c0.z < -eps && c1.z < -eps && c2.z < -eps) ||
      (c0.z > c0.w + eps && c1.z > c1.w + eps && c2.z > c2.w + eps) {
    return false;
  }
  let p0 = c0.xy;
  let p1 = c1.xy;
  let p2 = c2.xy;
  let e1 = p1 - p0;
  let e2 = p2 - p0;
  let det_fb = e1.x * e2.y - e2.x * e1.y;
  let perim = abs(e1.x) + abs(e1.y) + abs(e2.x) + abs(e2.y) + abs(p2.x - p1.x) + abs(p2.y - p1.y);
  let coord_max = max(max(abs(p0.x), abs(p0.y)), max(max(abs(p1.x), abs(p1.y)), max(abs(p2.x), abs(p2.y))));
  let eta = (1.0 / 128.0) + 4e-6 * coord_max;
  if !double_sided {
    // WebGPU Y-down framebuffer: frontFace == "ccw" is front-facing iff det_fb < 0.
    if det_fb >= perim * eta { return false; }
  } else if perim == 0.0 {
    return false;
  }
  let bmin = min(p0, min(p1, p2)) - vec2f(eta);
  let bmax = max(p0, max(p1, p2)) + vec2f(eta);
  if bmax.x < 0.0 || bmin.x > vp_w || bmax.y < 0.0 || bmin.y > vp_h { return false; }
  if coord_max < 8388608.0 {
    if ceil(bmin.x - 0.5) > floor(bmax.x - 0.5) || ceil(bmin.y - 0.5) > floor(bmax.y - 0.5) {
      return false;
    }
  }
  return true;
}
@compute @workgroup_size(64)
fn prepare_packet_dispatch(@builtin(local_invocation_index) lane: u32) {
  if lane == 0u {
    task_valid = atomicLoad(&control[15]);
  }
  if workgroupUniformLoad(&task_valid) != 1u {
    for (var word = lane; word < arrayLength(&control); word += 64u) {
      atomicStore(&control[word], 0u);
    }
    storageBarrier();
  }
  if lane != 0u { return; }
  let raw_count = atomicLoad(&source.control.count);
  let raw_status = atomicLoad(&source.control.status);
  let valid_source = raw_status == 0u && raw_count <= settings.capacity.x;
  let count = select(0u, raw_count, valid_source);
  // Complete records overwrite the previous full/empty/failed packet. These
  // three independent argument records are immutable until the next packet.
  dispatch_arguments[0] = select(0u, 1u, count != 0u);
  dispatch_arguments[1] = 1u;
  dispatch_arguments[2] = 1u;
  let groups = (count + 63u) / 64u;
  let x = min(groups, settings.capacity.z);
  dispatch_arguments[3] = x;
  dispatch_arguments[4] = (groups + max(x, 1u) - 1u) / max(x, 1u);
  dispatch_arguments[5] = 1u;
  let emit_stride = min(settings.capacity.z, 4096u);
  let emit_x = min(count, emit_stride);
  dispatch_arguments[7] = emit_x;
  dispatch_arguments[8] = (count + max(emit_x, 1u) - 1u) / max(emit_x, 1u);
  dispatch_arguments[9] = 1u;
  if !valid_source {
    atomicStore(&control[15], 0u);
    atomicOr(&control[0], raw_status | 2u);
  } else {
    atomicStore(&control[15], select(0u, 1u, count == 0u));
  }
}
@compute @workgroup_size(64)
fn count_packet_bins(@builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let index = (group.x + group.y * grid.x) * 64u + lane;
  var bin = 0xffffffffu;
  var triangles = 0u;
  if index < min(atomicLoad(&source.control.count), settings.capacity.x) && atomicLoad(&source.control.status) == 0u {
    let cluster_ref = source.refs[index];
    let counts = resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u];
    bin = packet_bin_for_ref(cluster_ref);
    let vertices = counts & 255u;
    triangles = (counts >> 8u) & 255u;
    if bin == 0xffffffffu {
      atomicOr(&control[0], 1u);
    } else if vertices < 1u || vertices > 128u || triangles < 1u || triangles > 128u {
      atomicOr(&control[0], 4u);
      bin = 0xffffffffu;
    }
  }
  bin_ids[lane] = bin;
  bin_triangles[lane] = triangles;
  workgroupBarrier();
  // Reserve once per distinct bin in this packed tile. The usual one/two-bin
  // case takes 64 sums, without a global atomic for every cluster and vertex.
  var leader = bin != 0xffffffffu;
  for (var i = 0u; i < lane; i++) {
    if bin_ids[i] == bin { leader = false; break; }
  }
  if leader {
    var total = 0u;
    for (var i = lane; i < 64u; i++) {
      total += select(0u, bin_triangles[i], bin_ids[i] == bin);
    }
    atomicAdd(&control[17u + bin * 12u], total);
  }
}
// Pre-cull sums are a GPU fact, not a CPU bound. When they exceed the payload,
// every bin reserves the same fraction of its demand. The triangle cull keeps
// well under that fraction in practice; a surviving remainder is dropped and
// reported (packet_dropped_triangles) instead of failing the frame.
@compute @workgroup_size(1)
fn prefix_packet_bins() {
  let tri_limit = select(settings.capacity.x * 128u, settings.payload.w, settings.payload.w != 0u);
  var total = 0u;
  for (var bin = 0u; bin < settings.capacity.y; bin++) {
    total += atomicLoad(&control[16u + bin * 12u + 1u]);
  }
  let scale = select(1.0, f32(tri_limit) / f32(max(total, 1u)), total > tri_limit);
  var vertices = 0u;
  var triangles = 0u;
  var scaled = 0u;
  for (var bin = 0u; bin < settings.capacity.y; bin++) {
    let at = 16u + bin * 12u;
    let demand = atomicLoad(&control[at + 1u]);
    var reserve = demand;
    if total > tri_limit {
      reserve = min(min(u32(f32(demand) * scale), demand), tri_limit - triangles);
      if reserve < demand { scaled += 1u; }
    }
    atomicStore(&control[at + 1u], reserve);
    atomicStore(&control[at + 2u], vertices);
    atomicStore(&control[at + 3u], triangles);
    vertices += atomicLoad(&control[at]);
    triangles += reserve;
    atomicStore(&control[at + 4u], 0u);
    atomicStore(&control[at + 5u], 0u);
    // Full drawIndexed record is initialized even when no work survives.
    atomicStore(&control[at + 6u], 0u);
    atomicStore(&control[at + 7u], 1u);
    atomicStore(&control[at + 8u], atomicLoad(&control[at + 3u]) * 3u);
    atomicStore(&control[at + 9u], 0u);
    atomicStore(&control[at + 10u], 0u);
    atomicStore(&control[at + 11u], 0u);
  }
  atomicStore(&control[5], scaled);
  // Save total pre-cull triangle demand in header word 7 so finalize_packet derives exact
  // culled / emitted / dropped counts without 10k-workgroup global atomic contention.
  atomicStore(&control[7], total);
  if atomicLoad(&source.control.count) > settings.capacity.x || atomicLoad(&source.control.status) != 0u {
    atomicOr(&control[0], atomicLoad(&source.control.status) | 2u);
  }
}
@compute @workgroup_size(64)
fn emit_indexed_packet(@builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let index = group.x + group.y * grid.x;
  if lane == 0u {
    let valid_index = index < min(atomicLoad(&source.control.count), settings.capacity.x) && atomicLoad(&control[0]) == 0u;
    if !valid_index {
      task_valid = 0u;
    } else {
      let cluster_ref = source.refs[index];
      let slot = cluster_ref.instance_slot;
      let bin = packet_bin_for_ref(cluster_ref);
      if bin == 0xffffffffu {
        atomicOr(&control[0], 1u);
        task_valid = 0u;
      } else {
        let c = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
        let triangles = min(hot_raster_triangle_count(c), 128u);
        let vertices = hot_raster_vertex_count(c);
        let c_topology = ${provoking ? "cold_cluster_meta_read(&resident_heap, cluster_ref.descriptor_slot).topology" : "0u"};
        let alias_count = ${provoking ? "resident_heap[c_topology]" : "vertices"};
        let vp_packed = settings.payload.z;
        let vp_w = f32(vp_packed & 0xffffu);
        let vp_h = f32(vp_packed >> 16u);
        let inst = instances[slot];
        let micro_cull = vp_w > 0.0 && vp_h > 0.0 &&
          (inst.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) == 0u;
        let mirror = hot_instance_mirrored(inst.flags);
        let double_sided = (bin & 1u) != 0u;
        wg_cluster = c;
        wg_topology = c_topology;
        wg_bin = bin;
        wg_triangles = triangles;
        wg_vertices = vertices;
        wg_alias_count = alias_count;
        wg_flags = select(0u, 1u, micro_cull) | select(0u, 2u, mirror) | select(0u, 4u, double_sided);
        if triangles == 0u {
          task_valid = 0u;
        } else if micro_cull {
          let raw_clip = settings.view_projection * hot_instance_object_to_world(inst);
          let pos_scale = c.pos_scale;
          wg_clip_mat = mat4x4f(
            raw_clip[0] * pos_scale,
            raw_clip[1] * pos_scale,
            raw_clip[2] * pos_scale,
            raw_clip[3]
          );
          atomicStore(&wg_survive, 0u);
          task_valid = 2u;
        } else {
          // R2 fast path (!micro_cull, including all wind foliage): reserve the exact
          // cluster triangle span up front on lane 0, avoiding wg_clip transforms,
          // 128x/cluster shared-memory atomics, and extra workgroup barriers.
          let at = 16u + bin * 12u;
          let offset = atomicAdd(&control[at + 5u], triangles);
          let reserve = atomicLoad(&control[at + 1u]);
          let writable = min(triangles, reserve - min(reserve, offset));
          triangle_base = atomicLoad(&control[at + 3u]) + offset;
          write_limit = writable;
          task_valid = 1u;
        }
      }
    }
  }
  let mode = workgroupUniformLoad(&task_valid);
  if mode == 0u { return; }
  let cluster = wg_cluster;
  let topology = wg_topology;
  let triangles = wg_triangles;
  let vertices = wg_vertices;
  let alias_count = wg_alias_count;
  let flags = wg_flags;
  let mirror = (flags & 2u) != 0u;
  if mode == 1u {
    let base = triangle_base;
    let limit = write_limit;
    if lane < triangles {
      let aliases = packet_alias_triangle(cluster, topology, alias_count, lane);
      let v0 = packet_alias_vertex(topology, aliases.x);
      let v1 = packet_alias_vertex(topology, aliases.y);
      let v2 = packet_alias_vertex(topology, aliases.z);
      if any(aliases >= vec3u(alias_count)) || any(vec3u(v0, v1, v2) >= vec3u(vertices)) {
        atomicOr(&control[0], 8u);
      } else if lane < limit {
        let indices = vec3u(index << 8u) | aliases;
        let destination = base + lane;
        let at = settings.payload.x + destination * 3u;
        packet[at] = indices.x;
        packet[at + 1u] = select(indices.y, indices.z, mirror);
        packet[at + 2u] = select(indices.z, indices.y, mirror);
        ${provoking ? "" : "packet[settings.payload.y + destination] = lane;"}
      }
    }
    let p1 = lane + 64u;
    if p1 < triangles {
      let aliases = packet_alias_triangle(cluster, topology, alias_count, p1);
      let v0 = packet_alias_vertex(topology, aliases.x);
      let v1 = packet_alias_vertex(topology, aliases.y);
      let v2 = packet_alias_vertex(topology, aliases.z);
      if any(aliases >= vec3u(alias_count)) || any(vec3u(v0, v1, v2) >= vec3u(vertices)) {
        atomicOr(&control[0], 8u);
      } else if p1 < limit {
        let indices = vec3u(index << 8u) | aliases;
        let destination = base + p1;
        let at = settings.payload.x + destination * 3u;
        packet[at] = indices.x;
        packet[at + 1u] = select(indices.y, indices.z, mirror);
        packet[at + 2u] = select(indices.z, indices.y, mirror);
        ${provoking ? "" : "packet[settings.payload.y + destination] = p1;"}
      }
    }
    return;
  }
  let safe_vertices = min(vertices, 128u);
  let clip_mat = wg_clip_mat;
  let vp_packed = settings.payload.z;
  let vp_w = f32(vp_packed & 0xffffu);
  let vp_h = f32(vp_packed >> 16u);
  let half_vp = vec2f(vp_w, vp_h) * 0.5;
  let scale_vp = vec2f(half_vp.x, -half_vp.y);
  let bank = hot_raster_bank(cluster);
  let is_wide = hot_raster_wide_position(cluster);
  for (var v = lane; v < safe_vertices; v += 64u) {
    var offset: vec3u;
    if !is_wide {
      let at = cluster.pos_word + v * 2u;
      let xy = resident_bank_word(bank, at);
      let z = resident_bank_word(bank, at + 1u);
      offset = vec3u(xy & 0xffffu, xy >> 16u, z & 0xffffu);
    } else {
      let at = cluster.pos_word + v * 3u;
      offset = vec3u(
        resident_bank_word(bank, at),
        resident_bank_word(bank, at + 1u),
        resident_bank_word(bank, at + 2u)
      );
    }
    let q = vec3f(cluster.position_origin + bitcast<vec3i>(offset));
    let c = clip_mat[0] * q.x + clip_mat[1] * q.y + clip_mat[2] * q.z + clip_mat[3];
    if !all(abs(c) < vec4f(3.402823466e38)) {
      wg_clip[v] = vec4f(0.0, 0.0, 0.0, 3.402823466e38);
    } else if c.w > 1e-6 {
      let inv_w = 1.0 / c.w;
      wg_clip[v] = vec4f(c.xy * inv_w * scale_vp + half_vp, c.z, c.w);
    } else {
      wg_clip[v] = c;
    }
  }
  workgroupBarrier();
  let double_sided = (flags & 4u) != 0u;
  var keep0 = false;
  var out0 = vec3u(0u);
  var keep1 = false;
  var out1 = vec3u(0u);
  if lane < triangles {
    let aliases = packet_alias_triangle(cluster, topology, alias_count, lane);
    let v0 = packet_alias_vertex(topology, aliases.x);
    let v1 = packet_alias_vertex(topology, aliases.y);
    let v2 = packet_alias_vertex(topology, aliases.z);
    if any(aliases >= vec3u(alias_count)) || any(vec3u(v0, v1, v2) >= vec3u(vertices)) {
      atomicOr(&control[0], 8u);
    } else {
      let mv1 = select(v1, v2, mirror);
      let mv2 = select(v2, v1, mirror);
      keep0 = packet_triangle_visible(wg_clip[v0], wg_clip[mv1], wg_clip[mv2], vp_w, vp_h, double_sided);
      if keep0 {
        let indices = vec3u(index << 8u) | aliases;
        out0 = vec3u(indices.x, select(indices.y, indices.z, mirror), select(indices.z, indices.y, mirror));
      }
    }
  }
  let p1 = lane + 64u;
  if p1 < triangles {
    let aliases = packet_alias_triangle(cluster, topology, alias_count, p1);
    let v0 = packet_alias_vertex(topology, aliases.x);
    let v1 = packet_alias_vertex(topology, aliases.y);
    let v2 = packet_alias_vertex(topology, aliases.z);
    if any(aliases >= vec3u(alias_count)) || any(vec3u(v0, v1, v2) >= vec3u(vertices)) {
      atomicOr(&control[0], 8u);
    } else {
      let mv1 = select(v1, v2, mirror);
      let mv2 = select(v2, v1, mirror);
      keep1 = packet_triangle_visible(wg_clip[v0], wg_clip[mv1], wg_clip[mv2], vp_w, vp_h, double_sided);
      if keep1 {
        let indices = vec3u(index << 8u) | aliases;
        out1 = vec3u(indices.x, select(indices.y, indices.z, mirror), select(indices.z, indices.y, mirror));
      }
    }
  }
  // Compact surviving static triangles with at most 1 shared-memory atomic per
  // lane (only when keeping 1 or 2 tris) and 1 barrier instead of a 13-barrier scan.
  let k0 = select(0u, 1u, keep0);
  let k1 = select(0u, 1u, keep1);
  let lane_total = k0 + k1;
  var slot0 = 0u;
  if lane_total != 0u {
    slot0 = atomicAdd(&wg_survive, lane_total);
  }
  let slot1 = slot0 + k0;
  workgroupBarrier();
  if lane == 0u {
    let survived = atomicLoad(&wg_survive);
    if survived == 0u {
      task_valid = 0u;
    } else {
      let at = 16u + wg_bin * 12u;
      let offset = atomicAdd(&control[at + 5u], survived);
      let reserve = atomicLoad(&control[at + 1u]);
      // Write the prefix that fits so [base, base + reserve) stays complete;
      // finalize clamps the draw to the reservation and aggregates exact totals.
      let writable = min(survived, reserve - min(reserve, offset));
      triangle_base = atomicLoad(&control[at + 3u]) + offset;
      write_limit = writable;
      task_valid = select(0u, 1u, writable != 0u);
    }
  }
  if workgroupUniformLoad(&task_valid) == 0u { return; }
  let base = triangle_base;
  let limit = write_limit;
  if keep0 && slot0 < limit {
    let destination = base + slot0;
    let at = settings.payload.x + destination * 3u;
    packet[at] = out0.x;
    packet[at + 1u] = out0.y;
    packet[at + 2u] = out0.z;
    ${provoking ? "" : "packet[settings.payload.y + destination] = lane;"}
  }
  if keep1 && slot1 < limit {
    let destination = base + slot1;
    let at = settings.payload.x + destination * 3u;
    packet[at] = out1.x;
    packet[at + 1u] = out1.y;
    packet[at + 2u] = out1.z;
    ${provoking ? "" : "packet[settings.payload.y + destination] = lane + 64u;"}
  }
}
@compute @workgroup_size(64)
fn finalize_packet(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u, @builtin(local_invocation_index) lane: u32) {
  if lane == 0u {
    atomicStore(&wg_fin_written, 0u);
    atomicStore(&wg_fin_survived, 0u);
    atomicStore(&wg_fin_dropped, 0u);
    atomicStore(&wg_fin_micro_written, 0u);
  }
  workgroupBarrier();
  let valid = atomicLoad(&control[0]) == 0u && atomicLoad(&source.control.status) == 0u;
  let vis_bins = select(settings.capacity.y, settings.scheme2b.x, settings.scheme2b.y != 0u);
  var local_written = 0u;
  var local_survived = 0u;
  var local_dropped = 0u;
  var local_micro = 0u;
  for (var bin = id.x; bin < settings.capacity.y; bin += grid.x * 64u) {
    let at = 16u + bin * 12u;
    let survived_bin = atomicLoad(&control[at + 5u]);
    let reserve_bin = atomicLoad(&control[at + 1u]);
    let written_bin = min(survived_bin, reserve_bin);
    atomicStore(&control[at + 6u], select(0u, written_bin * 3u, valid));
    local_written += written_bin;
    local_survived += survived_bin;
    local_dropped += survived_bin - written_bin;
    if (bin < vis_bins) {
      local_micro += written_bin;
    }
  }
  if local_written != 0u { atomicAdd(&wg_fin_written, local_written); }
  if local_survived != 0u { atomicAdd(&wg_fin_survived, local_survived); }
  if local_dropped != 0u { atomicAdd(&wg_fin_dropped, local_dropped); }
  if local_micro != 0u { atomicAdd(&wg_fin_micro_written, local_micro); }
  workgroupBarrier();
  if id.x == 0u {
    let total_written = atomicLoad(&wg_fin_written);
    let total_survived = atomicLoad(&wg_fin_survived);
    let total_dropped = atomicLoad(&wg_fin_dropped);
    let micro_written = atomicLoad(&wg_fin_micro_written);
    let pre_cull = atomicLoad(&control[7]);
    let total_culled = select(0u, pre_cull - min(pre_cull, total_survived), valid);
    atomicStore(&control[3], total_written);
    atomicStore(&control[4], total_culled);
    atomicStore(&control[6], total_dropped);
    atomicStore(&control[8], select(0u, micro_written, valid));
    if (valid && micro_written != 0u) {
      let tx = settings.scheme2b.z;
      let ty = settings.scheme2b.w;
      if (tx != 0u && ty != 0u) {
        dispatch_arguments[10] = tx;
        dispatch_arguments[11] = ty;
        dispatch_arguments[12] = 1u;
      }
      let vp_w = settings.payload.z & 0xffffu;
      let vp_h = settings.payload.z >> 16u;
      if (vp_w != 0u && vp_h != 0u) {
        dispatch_arguments[13] = (vp_w + 7u) / 8u;
        dispatch_arguments[14] = (vp_h + 7u) / 8u;
        dispatch_arguments[15] = 1u;
      }
    }
    atomicOr(&source.control.status, atomicLoad(&control[0]));
    ${viewGeometryWideCounterAdd("source", "transformed_vertices", "atomicLoad(&control[1])")}
    ${viewGeometryWideCounterAdd("source", "emitted_vertices", "atomicLoad(&control[2])")}
    ${viewGeometryWideCounterAdd("source", "emitted_triangles", "total_written")}
    atomicAdd(&source.control.culled_triangles, total_culled);
    atomicAdd(&source.control.packet_scaled_bins, atomicLoad(&control[5]));
    atomicAdd(&source.control.packet_dropped_triangles, total_dropped);
  }
}
`;
}
