import { RESIDENT_GEOMETRY_WGSL } from "./resident_geometry.js";
import { RESIDENT_WINNER_WORK_WGSL } from "../gpu/ResidentClusterAbi.js";

/**
 * Invocation-private decoded winner reader consuming 32 B HotRasterCluster + 64 B HotFrameInstance.
 * Parameterized on bankCount (1 unified geometry_pool on Desktop; 4 on 128 MiB Mobile fallback).
 */
export function residentSurfaceReaderWgsl(bankCount = 1): string {
  const bankAccess =
    bankCount === 1
      ? `fn resident_bank_word(_bank: u32, word: u32) -> u32 { return product_bank_0[word]; }`
      : `fn resident_bank_word(bank: u32, word: u32) -> u32 {
  if bank == 0u { return product_bank_0[word]; }
  if bank == 1u { return product_bank_1[word]; }
  if bank == 2u { return product_bank_2[word]; }
  return product_bank_3[word];
}`;
  return /* wgsl */ `
${bankAccess}
${RESIDENT_GEOMETRY_WGSL}
${RESIDENT_WINNER_WORK_WGSL}
var<private> surface_cluster: HotRasterCluster;
var<private> surface_cluster_slot: u32 = 0xffffffffu;

fn geometry_resolve_work_slot(decoded: EEngineVisibilityKeyResolveResult) -> EEngineResolvedGeometryWork {
  let descriptor = hot_raster_cluster_read(&source_heap, decoded.descriptor_slot);
  surface_cluster = descriptor;
  surface_cluster_slot = decoded.descriptor_slot;
  let slot = decoded.instance_slot;
  let inst = frame_instances[slot];
  return EEngineResolvedGeometryWork(
    slot,
    0u,
    decoded.descriptor_slot,
    hot_instance_material(inst),
    inst.flags,
    decoded.descriptor_slot
  );
}
fn geometry_resolve_work(decoded: EEngineVisibilityKeyResolveResult,
  instance: EEngineFrameInstanceRecord) -> EEngineResolvedGeometryWork {
  let descriptor = hot_raster_cluster_read(&source_heap, decoded.descriptor_slot);
  surface_cluster = descriptor;
  surface_cluster_slot = decoded.descriptor_slot;
  return EEngineResolvedGeometryWork(
    decoded.instance_slot,
    0u,
    decoded.descriptor_slot,
    hot_instance_material(instance),
    instance.flags,
    decoded.descriptor_slot
  );
}
fn geometry_key_in_range(decoded: EEngineVisibilityKeyResolveResult) -> bool {
  return decoded.valid != 0u && decoded.instance_slot < arrayLength(&frame_instances) &&
    decoded.descriptor_slot < source_heap[0];
}
fn surface_source_load(work: EEngineResolvedGeometryWork) -> vec2u {
  if surface_cluster_slot != work.descriptor_slot {
    surface_cluster = hot_raster_cluster_read(&source_heap, work.descriptor_slot);
    surface_cluster_slot = work.descriptor_slot;
  }
  return vec2u(hot_raster_vertex_count(surface_cluster), hot_raster_triangle_count(surface_cluster));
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
}

export const RESIDENT_SURFACE_READER_WGSL = residentSurfaceReaderWgsl(4);
