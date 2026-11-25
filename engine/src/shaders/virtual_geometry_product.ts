import { GEOMETRY_GROUP_EFFECTIVE } from "../gpu/GeometryGroupReadiness.js";
import { GEOMETRY_LAYOUT_V5 as L } from "../assets/GeometryLayoutV5.generated.js";
import { OEGPACK_V4_PAGE_BYTES } from "../assets/GeometryAbiV4.js";
import { GEOMETRY_V5_MESHLET_HEADER_BYTES } from "../assets/GeometryAbiV5.js";
import { GEOMETRY_PRODUCT_GPU_WGSL_V1 } from "../gpu/GeometryProductGpuAbiV1.js";

/**
 * Geometry Product V1 hierarchy/address helpers shared by the production
 * hierarchy and MeshletWork specializations.
 *
 * Provenance: Nyx `MeshletStructs.h` and `DAGCull.slang` at the hashes frozen
 * by docs/porting/geometry.md. The raw Product heap replaces Nyx bindless SRVs;
 * every lookup remains generation/range checked before a physical bank read.
 */
export const VIRTUAL_GEOMETRY_PRODUCT_WGSL = /* wgsl */ `
${GEOMETRY_PRODUCT_GPU_WGSL_V1}

const EENGINE_VIRTUAL_GEOMETRY_PAGE_BYTES_V1: u32 = ${OEGPACK_V4_PAGE_BYTES}u;
const EENGINE_VIRTUAL_GEOMETRY_GROUP_HEADER_BYTES_V1: u32 = 64u;
const EENGINE_VIRTUAL_GEOMETRY_MESHLET_HEADER_BYTES_V1: u32 = ${GEOMETRY_V5_MESHLET_HEADER_BYTES}u;
const EENGINE_VIRTUAL_GEOMETRY_GROUP_FLAGS_MASK_V1: u32 = 0x1ffu;
const EENGINE_VIRTUAL_GROUP_EFFECTIVE: u32 = ${GEOMETRY_GROUP_EFFECTIVE}u;

struct EEngineVirtualHierarchyNodeV1 {
  valid: bool,
  bounds_sphere: vec4f,
  bounds_min: vec3f,
  bounds_max: vec3f,
  max_parent_error: f32,
  packed_node_data: u32,
};

struct EEngineVirtualGroupV1 {
  valid: bool,
  page_id: u32,
  offset_in_page: u32,
  payload_bytes: u32,
  flags: u32,
  descriptor_offset: u32,
};

struct EEngineVirtualGroupHeaderV1 {
  valid: bool,
  bounds_sphere: vec4f,
  parent_error: f32,
  meshlet_count: u32,
  lod_level: u32,
  vertex_format_id: u32,
  meshlet_header_offset: u32,
  triangle_data_offset: u32,
  vertex_data_offset: u32,
  payload_bytes: u32,
};

struct EEngineVirtualMeshletHeaderV1 {
  valid: bool,
  vertex_count: u32,
  triangle_count: u32,
  vertex_byte_offset: u32,
  triangle_byte_offset: u32,
  refine_group_id: u32,
  material_id: u32,
  flags: u32,
  bounds_min: vec3f,
  bounds_max: vec3f,
  position_origin: vec3i,
};

fn eengine_virtual_invalid_hierarchy_node_v1() -> EEngineVirtualHierarchyNodeV1 {
  return EEngineVirtualHierarchyNodeV1(
    false, vec4f(0.0), vec3f(0.0), vec3f(0.0), 0.0, 0u
  );
}

fn eengine_virtual_invalid_group_v1() -> EEngineVirtualGroupV1 {
  return EEngineVirtualGroupV1(false, 0u, 0u, 0u, 0u, 0u);
}

fn eengine_virtual_invalid_group_header_v1() -> EEngineVirtualGroupHeaderV1 {
  return EEngineVirtualGroupHeaderV1(
    false, vec4f(0.0), 0.0, 0u, 0u, 0u, 0u, 0u, 0u, 0u
  );
}

fn eengine_virtual_invalid_meshlet_header_v1() -> EEngineVirtualMeshletHeaderV1 {
  return EEngineVirtualMeshletHeaderV1(
    false, 0u, 0u, 0u, 0u, 0xffffffffu, 0u, 0u,
    vec3f(0.0), vec3f(0.0), vec3i(0)
  );
}

fn eengine_virtual_hierarchy_node_v1(
  heap: ptr<storage, array<u32>, read>,
  asset: EEngineGeometryProductResolvedAssetV1,
  node_id: u32
) -> EEngineVirtualHierarchyNodeV1 {
  if (!asset.valid) { return eengine_virtual_invalid_hierarchy_node_v1(); }
  let hierarchy_begin = (*heap)[asset.asset_word_offset + 20u];
  if (node_id < hierarchy_begin) { return eengine_virtual_invalid_hierarchy_node_v1(); }
  let local_node = node_id - hierarchy_begin;
  if (local_node >= asset.hierarchy_count) {
    return eengine_virtual_invalid_hierarchy_node_v1();
  }
  let at = asset.hierarchy_word_offset + local_node * 12u;
  if (at > arrayLength(heap) || arrayLength(heap) - at < 12u) {
    return eengine_virtual_invalid_hierarchy_node_v1();
  }
  let sphere = vec4f(
    bitcast<f32>((*heap)[at]), bitcast<f32>((*heap)[at + 1u]),
    bitcast<f32>((*heap)[at + 2u]), bitcast<f32>((*heap)[at + 3u])
  );
  let bounds_min = vec3f(
    bitcast<f32>((*heap)[at + 4u]), bitcast<f32>((*heap)[at + 5u]),
    bitcast<f32>((*heap)[at + 6u])
  );
  let bounds_max = vec3f(
    bitcast<f32>((*heap)[at + 7u]), bitcast<f32>((*heap)[at + 8u]),
    bitcast<f32>((*heap)[at + 9u])
  );
  let parent_error = bitcast<f32>((*heap)[at + 10u]);
  let finite = all(sphere == sphere) && all(bounds_min == bounds_min) &&
    all(bounds_max == bounds_max) && parent_error == parent_error &&
    all(abs(sphere) <= vec4f(3.402823466e38)) &&
    all(abs(bounds_min) <= vec3f(3.402823466e38)) &&
    all(abs(bounds_max) <= vec3f(3.402823466e38)) &&
    abs(parent_error) <= 3.402823466e38 && sphere.w >= 0.0 &&
    all(bounds_min <= bounds_max) && parent_error >= 0.0;
  return EEngineVirtualHierarchyNodeV1(
    finite, sphere, bounds_min, bounds_max, parent_error, (*heap)[at + 11u]
  );
}

fn eengine_virtual_node_is_group_v1(node: EEngineVirtualHierarchyNodeV1) -> bool {
  return node.valid && (node.packed_node_data & 1u) != 0u;
}

fn eengine_virtual_node_child_begin_v1(node: EEngineVirtualHierarchyNodeV1) -> u32 {
  return (node.packed_node_data >> 1u) & 0x07ffffffu;
}

fn eengine_virtual_node_child_count_v1(node: EEngineVirtualHierarchyNodeV1) -> u32 {
  return node.packed_node_data >> 28u;
}

fn eengine_virtual_node_group_id_v1(node: EEngineVirtualHierarchyNodeV1) -> u32 {
  return (node.packed_node_data >> 1u) & 0x00ffffffu;
}

fn eengine_virtual_node_meshlet_count_v1(node: EEngineVirtualHierarchyNodeV1) -> u32 {
  return ((node.packed_node_data >> 25u) & 0x7fu) + 1u;
}

fn eengine_virtual_group_v1(
  heap: ptr<storage, array<u32>, read>,
  asset: EEngineGeometryProductResolvedAssetV1,
  group_id: u32
) -> EEngineVirtualGroupV1 {
  if (!asset.valid) { return eengine_virtual_invalid_group_v1(); }
  let group_begin = (*heap)[asset.asset_word_offset + 22u];
  if (group_id < group_begin) { return eengine_virtual_invalid_group_v1(); }
  let local_group = group_id - group_begin;
  if (local_group >= asset.group_count) { return eengine_virtual_invalid_group_v1(); }
  let at = asset.group_word_offset + local_group * 24u;
  if (at > arrayLength(heap) || arrayLength(heap) - at < 4u) {
    return eengine_virtual_invalid_group_v1();
  }
  let page_id = (*heap)[at];
  let offset_in_page = (*heap)[at + 1u] & 0x3ffffu;
  let descriptor_offset = (*heap)[at + 1u] >> 18u;
  let payload_bytes = (*heap)[at + 2u];
  let flags = (*heap)[at + 3u];
  let valid = page_id < asset.page_count && (offset_in_page & 15u) == 0u &&
    payload_bytes >= EENGINE_VIRTUAL_GEOMETRY_GROUP_HEADER_BYTES_V1 &&
    payload_bytes <= EENGINE_VIRTUAL_GEOMETRY_PAGE_BYTES_V1 &&
    offset_in_page <= EENGINE_VIRTUAL_GEOMETRY_PAGE_BYTES_V1 - payload_bytes &&
    (flags & ~EENGINE_VIRTUAL_GEOMETRY_GROUP_FLAGS_MASK_V1) == 0u;
  return EEngineVirtualGroupV1(
    valid, page_id, offset_in_page, payload_bytes, flags, descriptor_offset
  );
}

// Meshlet refine IDs are relative to the Product, not its individual asset.
fn eengine_virtual_refine_group_v1(
  heap: ptr<storage, array<u32>, read>,
  asset: EEngineGeometryProductResolvedAssetV1,
  product_local_id: u32
) -> EEngineVirtualGroupV1 {
  if (!asset.valid) { return eengine_virtual_invalid_group_v1(); }
  let table = (*heap)[4u] + asset.product_table_slot * 16u;
  let group_begin = (*heap)[table + 8u];
  if (product_local_id >= (*heap)[table + 9u] || product_local_id > 0xffffffffu - group_begin) {
    return eengine_virtual_invalid_group_v1();
  }
  return eengine_virtual_group_v1(heap, asset, group_begin + product_local_id);
}

fn eengine_virtual_group_header_v1(
  bank: ptr<storage, array<u32>, read>,
  location: EEngineGeometryPageLookupV1,
  group: EEngineVirtualGroupV1
) -> EEngineVirtualGroupHeaderV1 {
  if (!location.valid || !group.valid || group.payload_bytes > location.payload_bytes ||
    group.offset_in_page > location.payload_bytes - group.payload_bytes) {
    return eengine_virtual_invalid_group_header_v1();
  }
  let byte_at = location.byte_offset + group.offset_in_page;
  let at = byte_at >> 2u;
  if (at > arrayLength(bank) || arrayLength(bank) - at < 16u ||
      (group.payload_bytes >> 2u) > arrayLength(bank) - at) {
    return eengine_virtual_invalid_group_header_v1();
  }
  let counts = (*bank)[at + 11u];
  let meshlet_count = counts & 0xffffu;
  let meshlet_offset = (*bank)[at + 12u];
  let triangle_offset = (*bank)[at + 13u];
  let vertex_offset = (*bank)[at + 14u];
  let payload_bytes = (*bank)[at + 15u];
  let parent_error = bitcast<f32>((*bank)[at + 10u]);
  let sphere = vec4f(
    bitcast<f32>((*bank)[at]), bitcast<f32>((*bank)[at + 1u]),
    bitcast<f32>((*bank)[at + 2u]), bitcast<f32>((*bank)[at + 3u])
  );
  let header_valid = payload_bytes == group.payload_bytes &&
    meshlet_count > 0u && meshlet_count <= 128u &&
    meshlet_offset >= EENGINE_VIRTUAL_GEOMETRY_GROUP_HEADER_BYTES_V1 &&
    (meshlet_offset & 3u) == 0u &&
    meshlet_offset <= payload_bytes &&
    meshlet_count <= (payload_bytes - meshlet_offset) /
      EENGINE_VIRTUAL_GEOMETRY_MESHLET_HEADER_BYTES_V1 &&
    triangle_offset >= meshlet_offset + meshlet_count *
      EENGINE_VIRTUAL_GEOMETRY_MESHLET_HEADER_BYTES_V1 &&
    triangle_offset <= vertex_offset && vertex_offset <= payload_bytes &&
    parent_error == parent_error &&
    abs(parent_error) <= 3.402823466e38 && parent_error >= 0.0 &&
    all(sphere == sphere) && all(abs(sphere) <= vec4f(3.402823466e38)) &&
    sphere.w >= 0.0;
  return EEngineVirtualGroupHeaderV1(
    header_valid, sphere, parent_error, meshlet_count,
    (counts >> 16u) & 0xffu, counts >> 24u, meshlet_offset,
    triangle_offset, vertex_offset, payload_bytes
  );
}

fn eengine_virtual_meshlet_header_v1(
  bank: ptr<storage, array<u32>, read>,
  location: EEngineGeometryPageLookupV1,
  group: EEngineVirtualGroupV1,
  header: EEngineVirtualGroupHeaderV1,
  local_meshlet: u32
) -> EEngineVirtualMeshletHeaderV1 {
  if (!header.valid || local_meshlet >= header.meshlet_count) {
    return eengine_virtual_invalid_meshlet_header_v1();
  }
  let byte_at = location.byte_offset + group.offset_in_page +
    header.meshlet_header_offset + local_meshlet *
      EENGINE_VIRTUAL_GEOMETRY_MESHLET_HEADER_BYTES_V1;
  let at = byte_at >> 2u;
  if (at > arrayLength(bank) || arrayLength(bank) - at < ${L.meshletHeaderBytes / 4}u) {
    return eengine_virtual_invalid_meshlet_header_v1();
  }
  let counts = (*bank)[at];
  let vertex_count = counts & 0xffu;
  let triangle_count = (counts >> 8u) & 0xffu;
  let vertex_offset = (*bank)[at + ${L.meshlet.vertexByteOffset / 4}u];
  let triangle_offset = (*bank)[at + ${L.meshlet.triangleByteOffset / 4}u];
  let bounds_min = vec3f(
    bitcast<f32>((*bank)[at + ${L.meshlet.bboxMin / 4}u]), bitcast<f32>((*bank)[at + ${L.meshlet.bboxMin / 4 + 1}u]),
    bitcast<f32>((*bank)[at + ${L.meshlet.bboxMin / 4 + 2}u])
  );
  let bounds_max = vec3f(
    bitcast<f32>((*bank)[at + ${L.meshlet.bboxMax / 4}u]), bitcast<f32>((*bank)[at + ${L.meshlet.bboxMax / 4 + 1}u]),
    bitcast<f32>((*bank)[at + ${L.meshlet.bboxMax / 4 + 2}u])
  );
  let valid = vertex_count > 0u && vertex_count <= 128u &&
    triangle_count > 0u && triangle_count <= 128u &&
    vertex_offset >= header.vertex_data_offset &&
    vertex_offset <= header.payload_bytes &&
    triangle_offset >= header.triangle_data_offset &&
    triangle_offset <= header.vertex_data_offset &&
    triangle_count * 3u <= header.vertex_data_offset - triangle_offset &&
    all(bounds_min == bounds_min) && all(bounds_max == bounds_max) &&
    all(abs(bounds_min) <= vec3f(3.402823466e38)) &&
    all(abs(bounds_max) <= vec3f(3.402823466e38)) &&
    all(bounds_min <= bounds_max);
  return EEngineVirtualMeshletHeaderV1(
    valid, vertex_count, triangle_count, vertex_offset, triangle_offset,
    (*bank)[at + ${L.meshlet.refineGroupId / 4}u], (*bank)[at + ${L.meshlet.materialId / 4}u], counts >> 16u,
    bounds_min, bounds_max,
    vec3i(bitcast<i32>((*bank)[at + ${L.meshlet.positionOrigin / 4}u]), bitcast<i32>((*bank)[at + ${L.meshlet.positionOrigin / 4 + 1}u]),
      bitcast<i32>((*bank)[at + ${L.meshlet.positionOrigin / 4 + 2}u]))
  );
}
`;

/** Vertex recovery selects a bank per load, not four copies of header validation.
 * This is the same checked reader; pointer-based hierarchy consumers keep theirs. */
export function virtualGeometryVertexHeadersWgsl(): string {
  const start = VIRTUAL_GEOMETRY_PRODUCT_WGSL.indexOf("fn eengine_virtual_group_header_v1(");
  return VIRTUAL_GEOMETRY_PRODUCT_WGSL.slice(start)
    .replaceAll("bank: ptr<storage, array<u32>, read>", "bank: u32")
    .replaceAll("arrayLength(bank)", "frame_vertex_bank_words(bank)")
    .replace(/\(\*bank\)\[([^\]]+)\]/g, "frame_vertex_word(bank, $1)")
    .replaceAll("eengine_virtual_group_header_v1", "frame_vertex_checked_group_header")
    .replaceAll("eengine_virtual_meshlet_header_v1", "frame_vertex_checked_meshlet_header");
}
