import { viewInstanceBindingsWgsl } from "../gpu/ViewInstanceAbi.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { VIEW_INSTANCE_VALUE_WGSL } from "../gpu/ViewInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL, viewGeometryWideCounterAdd } from "../gpu/ViewGeometryAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "./resident_geometry.js";
import { NATIVE_RASTER_DIRECTORY_WGSL } from "../gpu/GpuNativeMaterialPublication.js";

/** Resident indexed pulling: compact triangle indices and exact primitive IDs.
 * No clip/owner output or per-triangle geometric culling. Native clipping and
 * vertex reuse stay with the hardware. All bins partition one bounded scratch. */
export function viewGeometryPacketWgsl(banks: number, provoking: boolean): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${VIEW_INSTANCE_VALUE_WGSL}
${VIEW_GEOMETRY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}
struct PacketSettings {
  // packet capacity, bin count, maximum compute workgroups, generation
  capacity: vec4u,
  // uint32 index, original primitive word bases, reserved
  payload: vec4u,
}
@group(0) @binding(0) var<uniform> settings: PacketSettings;
@group(0) @binding(1) var<storage, read_write> source: ViewClusterQueue;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
${viewInstanceBindingsWgsl("instances",0,3)}
@group(0) @binding(4) var<storage, read> materials: array<NativeRasterDirectoryEntry>;
@group(0) @binding(5) var<storage, read_write> packet: array<u32>;
// 16-word header, then 12 words/bin: certified V/T, V/T base, actual V/T,
// drawIndexed(5 words), reserved. CPU never reads counts to encode this frame.
@group(0) @binding(6) var<storage, read_write> control: array<atomic<u32>>;
// Only preparation binds this group. Indirect consumer layouts exclude it.
@group(1) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;
var<workgroup> bin_ids: array<u32, 64>;
var<workgroup> bin_triangles: array<u32, 64>;
var<workgroup> triangle_base: u32;
var<workgroup> task_valid: u32;

fn packet_bin(cluster_ref: ViewClusterRef) -> u32 {
  let slot = cluster_ref.instance_slot;
  if slot >= world_instance_count() || view_instance_generation(slot) != settings.capacity.w { return 0xffffffffu; }
  let handle = world_instance_material(slot);
  if handle >= arrayLength(&materials) { return 0xffffffffu; }
  let material = materials[handle];
  if material.valid == 0u || material.raster_class >= settings.capacity.y / 2u { return 0xffffffffu; }
  return material.raster_class * 2u + select(0u, 1u, (world_instance_flags(slot) & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u);
}
fn packet_alias_vertex(cluster: ResidentCluster, alias_index: u32) -> u32 {
  ${provoking ? "return resident_heap[cluster.topology + 2u + alias_index];" : "return alias_index;"}
}
fn packet_alias_triangle(cluster: ResidentCluster, primitive: u32) -> vec3u {
  ${provoking ? `let alias_count = resident_heap[cluster.topology];
  let index_base = cluster.topology + 2u + alias_count;
  let corner = primitive * 3u;
  let a = resident_heap[index_base + corner / 2u];
  let b = resident_heap[index_base + (corner + 1u) / 2u];
  let c = resident_heap[index_base + (corner + 2u) / 2u];
  return vec3u((a >> ((corner & 1u) * 16u)) & 65535u,
    (b >> (((corner + 1u) & 1u) * 16u)) & 65535u,
    (c >> (((corner + 2u) & 1u) * 16u)) & 65535u);` : "return resident_triangle(cluster, primitive);"}
}
@compute @workgroup_size(64)
fn prepare_packet_dispatch(@builtin(local_invocation_index) lane: u32) {
  for (var word = lane; word < arrayLength(&control); word += 64u) {
    atomicStore(&control[word], 0u);
  }
  storageBarrier();
  if lane != 0u { return; }
  let count = select(0u, atomicLoad(&source.control.count), atomicLoad(&source.control.status) == 0u && atomicLoad(&source.control.count) <= settings.capacity.x);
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
  let emit_x = min(count, settings.capacity.z);
  dispatch_arguments[7] = emit_x;
  dispatch_arguments[8] = (count + max(emit_x, 1u) - 1u) / max(emit_x, 1u);
  dispatch_arguments[9] = 1u;
  if atomicLoad(&source.control.count) > settings.capacity.x || atomicLoad(&source.control.status) != 0u {
    atomicOr(&control[0], atomicLoad(&source.control.status) | 2u);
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
    let cluster = resident_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
    bin = packet_bin(cluster_ref);
    let vertices = cluster.counts & 255u;
    triangles = (cluster.counts >> 8u) & 255u;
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
@compute @workgroup_size(1)
fn prefix_packet_bins() {
  var vertices = 0u;
  var triangles = 0u;
  for (var bin = 0u; bin < settings.capacity.y; bin++) {
    let at = 16u + bin * 12u;
    atomicStore(&control[at + 2u], vertices);
    atomicStore(&control[at + 3u], triangles);
    vertices += atomicLoad(&control[at]);
    triangles += atomicLoad(&control[at + 1u]);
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
  if triangles > settings.capacity.x * 128u || atomicLoad(&source.control.count) > settings.capacity.x || atomicLoad(&source.control.status) != 0u {
    atomicOr(&control[0], atomicLoad(&source.control.status) | 2u);
  }
}
@compute @workgroup_size(64)
fn emit_indexed_packet(@builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let index = group.x + group.y * grid.x;
  if lane == 0u {
    task_valid = select(0u, 1u, index < min(atomicLoad(&source.control.count), settings.capacity.x) && atomicLoad(&control[0]) == 0u);
  }
  workgroupBarrier();
  if workgroupUniformLoad(&task_valid) == 0u { return; }
  let cluster_ref = source.refs[index];
  let cluster = resident_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let bin = packet_bin(cluster_ref);
  let triangles = (cluster.counts >> 8u) & 255u;
  if lane == 0u {
    if bin == 0xffffffffu {
      atomicOr(&control[0], 1u);
      task_valid = 0u;
    } else {
      let at = 16u + bin * 12u;
      let offset = atomicAdd(&control[at + 5u], triangles);
      triangle_base = atomicLoad(&control[at + 3u]) + offset;
      task_valid = select(0u, 1u, offset + triangles <= atomicLoad(&control[at + 1u]));
      if task_valid == 0u { atomicOr(&control[0], 2u); }
      atomicAdd(&control[3], triangles);
    }
  }
  workgroupBarrier();
  if workgroupUniformLoad(&task_valid) == 0u { return; }
  let base = workgroupUniformLoad(&triangle_base);
  let vertices = cluster.counts & 255u;
  let alias_count = ${provoking ? "resident_heap[cluster.topology]" : "vertices"};
  let mirror = world_instance_normal(cluster_ref.instance_slot, false, 0u).w < 0.0;
  for (var primitive = lane; primitive < triangles; primitive += 64u) {
    let aliases = packet_alias_triangle(cluster, primitive);
    if any(aliases >= vec3u(alias_count)) || any(vec3u(
      packet_alias_vertex(cluster, aliases.x), packet_alias_vertex(cluster, aliases.y),
      packet_alias_vertex(cluster, aliases.z)) >= vec3u(vertices)) {
      atomicOr(&control[0], 8u);
      continue;
    }
    // Native vertex cache identity is the compact ref plus its resident alias.
    // No transformed positions, owners or per-frame vertex compaction exist.
    let indices = vec3u(index << 8u) | aliases;
    let destination = base + primitive;
    let at = settings.payload.x + destination * 3u;
    packet[at] = indices.x;
    packet[at + 1u] = select(indices.y, indices.z, mirror);
    packet[at + 2u] = select(indices.z, indices.y, mirror);
    ${provoking ? "" : "packet[settings.payload.y + destination] = primitive;"}
  }
}
@compute @workgroup_size(64)
fn finalize_packet(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  if id.x == 0u {
    atomicOr(&source.control.status, atomicLoad(&control[0]));
    ${viewGeometryWideCounterAdd("source", "transformed_vertices", "atomicLoad(&control[1])")}
    ${viewGeometryWideCounterAdd("source", "emitted_vertices", "atomicLoad(&control[2])")}
    ${viewGeometryWideCounterAdd("source", "emitted_triangles", "atomicLoad(&control[3])")}
    atomicAdd(&source.control.culled_triangles, atomicLoad(&control[4]));
  }
  let valid = atomicLoad(&control[0]) == 0u && atomicLoad(&source.control.status) == 0u;
  for (var bin = id.x; bin < settings.capacity.y; bin += grid.x * 64u) {
    let at = 16u + bin * 12u;
    atomicStore(&control[at + 6u], select(0u, atomicLoad(&control[at + 5u]) * 3u, valid));
  }
}
`;
}
