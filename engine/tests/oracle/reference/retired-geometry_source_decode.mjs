// Independent historical reference, originally engine/src/shaders/geometry_source_decode.ts at 08495d88d.
// Exact ES2022 output of the former source; only module/asset paths relocated.
import { GPU_GEOMETRY_RECORD_WGSL, GPU_MESHLET_RECORD_WGSL, GPU_GEOMETRY_VERTEX_DECODE_WGSL, GPU_UV_FORMAT, GPU_NORMAL_FORMAT } from "../../../.test-dist/gpu/GpuGeometryAbi.js";
import { VIRTUAL_GEOMETRY_PRODUCT_WGSL, virtualGeometryVertexHeadersWgsl } from "../../../.test-dist/shaders/virtual_geometry_product.js";
import { GEOMETRY_VERTEX_DATA_TYPE_CODE as T } from "../../../.test-dist/assets/GeometryAssetPackage.js";
import { GEOMETRY_LAYOUT_V5 as V5 } from "../../../.test-dist/assets/GeometryLayoutV5.generated.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../../../.test-dist/shaders/geometry_source_decode_v5.js";
/** Selected meshlet-local vertices once per frame; ordinary decode is the
 * published Geometry ABI; Product attributes are decoded directly on the GPU
 * from the raw 256 KiB page slot in the shared four-bank page owner. */
export function frameGeometrySourceWgsl(product, perInvocation = false, directProduct = false) {
    if (product && !directProduct) {
        // V5 decode needs the meshlet header (position origin); no work record carries it.
        throw new Error("Product geometry decode requires the direct Product entry points");
    }
    if (directProduct && !product) {
        throw new Error("Direct Product decode requires Product geometry");
    }
    const sources = product
        ? /* wgsl */ `
${directProduct ? VIRTUAL_GEOMETRY_PRODUCT_WGSL : ""}
@group(0) @binding(8) var<storage, read> product_heap: array<u32>;
${Array.from({ length: 4 }, (_, i) => `@group(0) @binding(${i + 9}) var<storage, read> product_bank_${i}: array<u32>;`).join("\n")}
fn frame_vertex_word(bank: u32, word: u32) -> u32 {
${Array.from({ length: 4 }, (_, i) => `  if bank == ${i}u { return product_bank_${i}[word]; }`).join("\n")}
  return 0u;
}
fn frame_vertex_bank_words(bank: u32) -> u32 {
${Array.from({ length: 4 }, (_, i) => `  if bank == ${i}u { return arrayLength(&product_bank_${i}); }`).join("\n")}
  return 0u;
}
${directProduct ? virtualGeometryVertexHeadersWgsl() : ""}
${directProduct
            ? /* wgsl */ `
fn frame_vertex_group_header(location: EEngineGeometryPageLookupV1, group: EEngineVirtualGroupV1) -> EEngineVirtualGroupHeaderV1 {
  return frame_vertex_checked_group_header(location.bank_index, location, group);
}
fn frame_vertex_meshlet_header(location: EEngineGeometryPageLookupV1, group: EEngineVirtualGroupV1,
  header: EEngineVirtualGroupHeaderV1, local: u32) -> EEngineVirtualMeshletHeaderV1 {
  return frame_vertex_checked_meshlet_header(location.bank_index, location, group, header, local);
}
`
            : ""}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
var<workgroup> source_bank: u32;
var<workgroup> source_triangle_byte: u32;
var<workgroup> source_vertex_byte: u32;
var<workgroup> source_format_word: u32;
var<workgroup> source_meshlet: GeometryV5Meshlet;
var<workgroup> source_format: GeometryV5Format;
var<workgroup> source_vertex_count: u32;
fn geometry_v5_word(word: u32) -> u32 { return frame_vertex_word(source_bank, word); }
/** Raw 16 B V5 format record (GeometryAbiV5.encodeVertexFormatV5) from the metadata heap. */
fn frame_vertex_load_format(word: u32) {
  source_format_word = word;
  let w0 = product_heap[word];
  let w1 = product_heap[word + 1u];
  let w2 = product_heap[word + 2u];
  let w3 = product_heap[word + 3u];
  var f: GeometryV5Format;
  f.stride = w0 & 0xffffu;
  f.mask = w0 >> 16u;
  f.normal_offset = (w1 >> 8u) & 0xffu;
  f.tangent_offset = (w1 >> 16u) & 0xffu;
  f.uv0_offset = w1 >> 24u;
  f.uv1_offset = w2 & 0xffu;
  f.color_offset = (w2 >> 8u) & 0xffu;
  f.tangent_sign_encoding = w2 >> 24u;
  f.position_step_log2 = bitcast<i32>(w3 << 24u) >> 24u;
  f.position_z_offset = ${V5.vertex.optionalStreamBegin}u + ${V5.vertex.optionalStreamWidth}u * countOneBits(f.mask & 60u);
  source_format = f;
}
${directProduct
            ? /* wgsl */ `
fn frame_vertex_load_resident(location: EEngineGeometryPageLookupV1,
    group: EEngineVirtualGroupV1, local_meshlet: u32, format_word: u32,
    format_count: u32, expected_format: u32) -> vec2u {
  if !group.valid || !location.valid || location.bank_index >= 4u { return vec2u(0u); }
  let header = frame_vertex_group_header(location, group);
  let meshlet = frame_vertex_meshlet_header(location, group, header, local_meshlet);
  if !header.valid || !meshlet.valid || header.vertex_format_id >= format_count ||
      (expected_format != 0xffffffffu && header.vertex_format_id != expected_format) { return vec2u(0u); }
  let group_byte = location.byte_offset + group.offset_in_page;
  source_bank = location.bank_index;
  source_vertex_count = meshlet.vertex_count;
  source_triangle_byte = group_byte + meshlet.triangle_byte_offset;
  source_vertex_byte = group_byte + meshlet.vertex_byte_offset;
  var m: GeometryV5Meshlet;
  m.vertex_count = meshlet.vertex_count;
  m.triangle_count = meshlet.triangle_count;
  m.flags = meshlet.flags;
  m.vertex_byte_offset = meshlet.vertex_byte_offset;
  m.triangle_byte_offset = meshlet.triangle_byte_offset;
  m.refine_group_id = meshlet.refine_group_id;
  m.material_id = meshlet.material_id;
  m.bbox_min = meshlet.bounds_min;
  m.bbox_max = meshlet.bounds_max;
  m.position_origin = meshlet.position_origin;
  source_meshlet = m;
  frame_vertex_load_format(format_word + select(header.vertex_format_id * 4u, 0u, expected_format != 0xffffffffu));
  return vec2u(meshlet.vertex_count, meshlet.triangle_count);
}
fn frame_vertex_load_product(asset: EEngineGeometryProductResolvedAssetV1,
    group_id: u32, local_meshlet: u32) -> vec2u {
  if !asset.valid { return vec2u(0u); }
  let group = eengine_virtual_group_v1(&product_heap, asset, group_id);
  let location = eengine_geometry_product_lookup_page_heap_v1(&product_heap, asset, group.page_id);
  return frame_vertex_load_resident(location, group, local_meshlet,
    asset.vertex_format_word_offset, asset.vertex_format_count, 0xffffffffu);
}
`
            : ""}
fn frame_vertex_position(vertex: u32) -> vec3f {
  return frame_vertex_position_v5(source_vertex_byte, source_meshlet, source_format, vertex);
}
fn frame_vertex_normal(vertex: u32) -> vec4f {
  return vec4f(frame_vertex_normal_v5(source_vertex_byte, source_meshlet, source_format, vertex), 0.0);
}
fn frame_vertex_tangent(vertex: u32) -> vec4f {
  return frame_vertex_tangent_v5(source_vertex_byte, source_meshlet, source_format, vertex);
}
fn frame_vertex_uv(vertex: u32, uvSet: u32) -> vec2f {
  return frame_vertex_uv_v5(source_vertex_byte, source_meshlet, source_format, vertex, uvSet);
}
fn frame_vertex_color(vertex: u32) -> vec4f {
  return frame_vertex_color_v5(source_vertex_byte, source_meshlet, source_format, vertex);
}
fn frame_triangle_corner(triangle: u32, corner: u32) -> u32 {
  let byte = source_triangle_byte + triangle * 3u + corner;
  return (frame_vertex_word(source_bank, byte >> 2u) >> ((byte & 3u) * 8u)) & 255u;
}`
        : /* wgsl */ `
${GPU_GEOMETRY_RECORD_WGSL}
${GPU_MESHLET_RECORD_WGSL}
${GPU_GEOMETRY_VERTEX_DECODE_WGSL}
@group(0) @binding(3) var<storage, read> geometries: array<GpuGeometryRecord>;
@group(0) @binding(4) var<storage, read> meshlets: array<GpuMeshletRecord>;
@group(0) @binding(5) var<storage, read> meshlet_vertices: array<u32>;
@group(0) @binding(6) var<storage, read> meshlet_triangles: array<u32>;
@group(0) @binding(7) var<storage, read> vertex_payload: array<u32>;
var<workgroup> source_geometry: GpuGeometryRecord;
var<workgroup> source_meshlet: GpuMeshletRecord;
fn frame_vertex_load_source(work: EEngineMeshletRasterWork) -> vec2u {
  if work.geometry_slot >= arrayLength(&geometries) || work.meshlet_slot >= arrayLength(&meshlets) { return vec2u(0u); }
  source_geometry = geometries[work.geometry_slot]; source_meshlet = meshlets[work.meshlet_slot];
  return vec2u(source_meshlet.vertex_count, source_meshlet.triangle_count);
}
fn frame_vertex_position(vertex: u32) -> vec3f {
  return eengine_geometry_position(&vertex_payload, source_geometry, meshlet_vertices[source_meshlet.vertex_offset + vertex]);
}
fn frame_vertex_normal(vertex: u32) -> vec4f {
  let index = meshlet_vertices[source_meshlet.vertex_offset + vertex];
  if source_geometry.normal_format == ${GPU_NORMAL_FORMAT.OctSnorm16x2}u {
    let byte = source_geometry.normal_byte_offset + index * source_geometry.normal_stride;
    return vec4f(frame_oct_decode(vertex_payload[byte >> 2u]), 0.0);
  }
  return frame_stream(vertex, source_geometry.normal_byte_offset, source_geometry.normal_stride,
    source_geometry.normal_format, source_geometry.normal_normalized, 3u, vec4f(0.0, 0.0, 1.0, 0.0));
}
fn frame_vertex_tangent(vertex: u32) -> vec4f {
  return frame_stream(vertex, source_geometry.tangent_byte_offset, source_geometry.tangent_stride,
    source_geometry.tangent_format, source_geometry.tangent_normalized, 4u, vec4f(1.0, 0.0, 0.0, 1.0));
}
fn frame_source_u8(byte: u32) -> u32 { return (vertex_payload[byte >> 2u] >> ((byte & 3u) * 8u)) & 255u; }
fn frame_source_u16(byte: u32) -> u32 { return frame_source_u8(byte) | (frame_source_u8(byte + 1u) << 8u); }
fn frame_component(byte: u32, format: u32, normalized: bool) -> f32 {
  switch format {
    case ${T.int8}u: { let v = bitcast<i32>(frame_source_u8(byte) << 24u) >> 24u; return select(f32(v), max(f32(v) / 127.0, -1.0), normalized); }
    case ${T.uint8}u: { let v = f32(frame_source_u8(byte)); return select(v, v / 255.0, normalized); }
    case ${T.int16}u: { let v = bitcast<i32>(frame_source_u16(byte) << 16u) >> 16u; return select(f32(v), max(f32(v) / 32767.0, -1.0), normalized); }
    case ${T.uint16}u: { let v = f32(frame_source_u16(byte)); return select(v, v / 65535.0, normalized); }
    case ${T.int32}u: { let v = f32(bitcast<i32>(vertex_payload[byte >> 2u])); return select(v, max(v / 2147483647.0, -1.0), normalized); }
    case ${T.uint32}u: { let v = f32(vertex_payload[byte >> 2u]); return select(v, v / 4294967295.0, normalized); }
    default: { return bitcast<f32>(vertex_payload[byte >> 2u]); }
  }
}
fn frame_stream(vertex: u32, offset: u32, stride: u32, format: u32, normalized: u32, components: u32, fallback: vec4f) -> vec4f {
  if format == 0u { return fallback; }
  let index = meshlet_vertices[source_meshlet.vertex_offset + vertex];
  let at = offset + index * stride;
  let bytes = select(4u, select(2u, 1u, format <= ${T.uint8}u), format <= ${T.uint16}u);
  var value = fallback;
  for (var channel = 0u; channel < components; channel++) { value[channel] = frame_component(at + channel * bytes, format, normalized != 0u); }
  return value;
}
fn frame_vertex_uv(vertex: u32, uvSet: u32) -> vec2f {
  let index = meshlet_vertices[source_meshlet.vertex_offset + vertex];
  var offset = source_geometry.uv0_byte_offset; var stride = source_geometry.uv0_stride; var format = source_geometry.uv0_format;
  if uvSet == 1u { offset = source_geometry.uv1_byte_offset; stride = source_geometry.uv1_stride; format = source_geometry.uv1_format; }
  if uvSet == 2u { offset = source_geometry.uv2_byte_offset; stride = source_geometry.uv2_stride; format = source_geometry.uv2_format; }
  let byte = offset + index * stride;
  if format == ${GPU_UV_FORMAT.Float32x2}u { let at = byte >> 2u; return vec2f(bitcast<f32>(vertex_payload[at]), bitcast<f32>(vertex_payload[at + 1u])); }
  if format == ${GPU_UV_FORMAT.Float16x2}u { return unpack2x16float(vertex_payload[byte >> 2u]); }
  if format == ${GPU_UV_FORMAT.Unorm8x2}u { return vec2f(f32(frame_source_u8(byte)), f32(frame_source_u8(byte + 1u))) / 255.0; }
  if format == ${GPU_UV_FORMAT.Unorm16x2}u { return vec2f(f32(frame_source_u16(byte)), f32(frame_source_u16(byte + 2u))) / 65535.0; }
  return vec2f(0.0);
}
fn frame_vertex_color(vertex: u32) -> vec4f {
  return frame_stream(vertex, source_geometry.color_byte_offset, source_geometry.color_stride,
    source_geometry.color_format, source_geometry.color_normalized, source_geometry.color_components, vec4f(1.0));
}
fn frame_triangle_corner(triangle: u32, corner: u32) -> u32 {
  let byte = source_meshlet.triangle_byte_offset + triangle * 3u + corner;
  return (meshlet_triangles[byte >> 2u] >> ((byte & 3u) * 8u)) & 255u;
}`;
    return perInvocation ? sources.replaceAll("var<workgroup>", "var<private>") : sources;
}
export const FRAME_ATTRIBUTE_OCT_DECODE_WGSL = /* wgsl */ `
fn frame_oct_decode(packed: u32) -> vec3f {
  let encoded = unpack2x16snorm(packed);
  var n = vec3f(encoded, 1.0 - abs(encoded.x) - abs(encoded.y));
  if n.z < 0.0 { n = vec3f((1.0 - abs(n.y)) * select(-1.0, 1.0, n.x >= 0.0), (1.0 - abs(n.x)) * select(-1.0, 1.0, n.y >= 0.0), n.z); }
  return normalize(n);
}
`;
