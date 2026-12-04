import { RESIDENT_GEOMETRY_WGSL } from "./resident_geometry.js";
import { RESIDENT_WINNER_WORK_WGSL } from "../gpu/ResidentClusterAbi.js";

/** Invocation-private decoded winner. This struct is never stored in a GPU
 * work queue; immutable address/format fields live once in resident heap. */
export const RESIDENT_SURFACE_READER_WGSL = /* wgsl */ `
fn resident_bank_word(bank: u32, word: u32) -> u32 {
  if bank == 0u { return product_bank_0[word]; }
  if bank == 1u { return product_bank_1[word]; }
  if bank == 2u { return product_bank_2[word]; }
  return product_bank_3[word];
}
${RESIDENT_GEOMETRY_WGSL}
${RESIDENT_WINNER_WORK_WGSL}
var<private> surface_cluster: ResidentCluster;
var<private> surface_cluster_slot: u32 = 0xffffffffu;

fn geometry_resolve_work_slot(decoded: EEngineVisibilityKeyResolveResult) -> EEngineResolvedGeometryWork {
  let descriptor = resident_cluster_read(&source_heap, decoded.descriptor_slot);
  surface_cluster = descriptor;
  surface_cluster_slot = decoded.descriptor_slot;
  let slot = decoded.instance_slot;
  return EEngineResolvedGeometryWork(
    slot,
    frame_instances[slot].source.geometry_record_index,
    descriptor.cluster,
    frame_instances[slot].source.material_handle,
    frame_instances[slot].source.flags,
    decoded.descriptor_slot
  );
}
fn geometry_resolve_work(decoded: EEngineVisibilityKeyResolveResult,
  instance: EEngineFrameInstanceRecord) -> EEngineResolvedGeometryWork {
  let descriptor = resident_cluster_read(&source_heap, decoded.descriptor_slot);
  surface_cluster = descriptor;
  surface_cluster_slot = decoded.descriptor_slot;
  return EEngineResolvedGeometryWork(decoded.instance_slot, instance.source.geometry_record_index,
    descriptor.cluster, instance.source.material_handle, instance.source.flags, decoded.descriptor_slot);
}
fn geometry_key_in_range(decoded: EEngineVisibilityKeyResolveResult) -> bool {
  return decoded.valid != 0u && decoded.instance_slot < arrayLength(&frame_instances) &&
    decoded.descriptor_slot < source_heap[0];
}
fn surface_source_load(work: EEngineResolvedGeometryWork) -> vec2u {
  if surface_cluster_slot != work.descriptor_slot {
    surface_cluster = resident_cluster_read(&source_heap, work.descriptor_slot);
    surface_cluster_slot = work.descriptor_slot;
  }
  return vec2u(surface_cluster.counts & 255u, (surface_cluster.counts >> 8u) & 255u);
}
fn surface_source_vertex_position(vertex: u32) -> vec3f { return resident_position(surface_cluster, vertex); }
fn surface_source_vertex_normal(vertex: u32) -> vec4f { return vec4f(resident_normal(surface_cluster, vertex), 0.0); }
fn surface_source_vertex_tangent(vertex: u32) -> vec4f { return resident_tangent(surface_cluster, vertex); }
fn surface_source_vertex_uv(vertex: u32, uv_set: u32) -> vec2f { return resident_uv(surface_cluster, vertex, uv_set); }
fn surface_source_vertex_color(vertex: u32) -> vec4f { return resident_color(surface_cluster, vertex); }
fn surface_source_has_vertex_color() -> bool { return resident_has_vertex_color(surface_cluster); }
fn surface_source_triangle(primitive: u32) -> vec3u {
  return resident_triangle(surface_cluster, primitive);
}
fn surface_source_triangle_corner(primitive: u32, corner: u32) -> u32 {
  return surface_source_triangle(primitive)[corner];
}
`;
