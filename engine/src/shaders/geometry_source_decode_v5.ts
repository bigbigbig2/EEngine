import { GEOMETRY_LAYOUT_V5 as L } from "../assets/GeometryLayoutV5.generated.js";

/**
 * Geometry ABI V5 (OEGPACK 7) vertex decode, WGSL fragment only — not yet wired
 * into any pass (P1-3 remainder). Layout constants come from the single source
 * GeometryLayoutV5.generated.ts; CPU oracle is GeometryAbiV5.decodeMeshletPositionsV5
 * for positions and the existing oct/half/snorm/unorm CPU decoders for attributes.
 *
 * The consumer must define, before this fragment:
 *   fn geometry_v5_word(word: u32) -> u32   // little-endian u32 at byte word*4
 * Byte addresses passed in are absolute in that address space. Pure read-only
 * scalar loads; no workgroup storage, atomics or capability requirements.
 */
const M = L.meshlet;
const V = L.vertex;
const F = L.meshletFlags;

export const GEOMETRY_SOURCE_DECODE_V5_WGSL = /* wgsl */ `
struct GeometryV5Meshlet {
  vertex_count: u32,
  triangle_count: u32,
  flags: u32,
  vertex_byte_offset: u32,
  triangle_byte_offset: u32,
  refine_group_id: u32,
  material_id: u32,
  bbox_min: vec3f,
  bbox_max: vec3f,
  position_origin: vec3i,
}
struct GeometryV5Format {
  stride: u32,
  mask: u32,
  normal_offset: u32,
  tangent_offset: u32,
  uv0_offset: u32,
  uv1_offset: u32,
  color_offset: u32,
  position_z_offset: u32,
  tangent_sign_encoding: u32,
  position_step_log2: i32,
}
fn geometry_v5_u8(byte: u32) -> u32 {
  return (geometry_v5_word(byte >> 2u) >> ((byte & 3u) * 8u)) & 0xffu;
}
fn geometry_v5_u16(byte: u32) -> u32 {
  let w = byte >> 2u;
  let rem = byte & 3u;
  let word0 = geometry_v5_word(w);
  if rem <= 2u {
    return (word0 >> (rem * 8u)) & 0xffffu;
  }
  return (word0 >> 24u) | ((geometry_v5_word(w + 1u) & 0xffu) << 8u);
}
fn geometry_v5_u32(byte: u32) -> u32 {
  let w = byte >> 2u;
  let rem = byte & 3u;
  let word0 = geometry_v5_word(w);
  if rem == 0u {
    return word0;
  }
  let shift = rem * 8u;
  return (word0 >> shift) | (geometry_v5_word(w + 1u) << (32u - shift));
}
/** Reads the ${L.meshletHeaderBytes}-byte V5 meshlet header at byte address at. */
fn geometry_v5_meshlet_header(at: u32) -> GeometryV5Meshlet {
  var m: GeometryV5Meshlet;
  m.vertex_count = geometry_v5_u8(at + ${M.vertexCount}u);
  m.triangle_count = geometry_v5_u8(at + ${M.triangleCount}u);
  m.flags = geometry_v5_u16(at + ${M.flags}u);
  m.vertex_byte_offset = geometry_v5_u32(at + ${M.vertexByteOffset}u);
  m.triangle_byte_offset = geometry_v5_u32(at + ${M.triangleByteOffset}u);
  m.refine_group_id = geometry_v5_u32(at + ${M.refineGroupId}u);
  m.material_id = geometry_v5_u32(at + ${M.materialId}u);
  for (var i = 0u; i < 3u; i++) {
    m.bbox_min[i] = bitcast<f32>(geometry_v5_u32(at + ${M.bboxMin}u + i * 4u));
    m.bbox_max[i] = bitcast<f32>(geometry_v5_u32(at + ${M.bboxMax}u + i * 4u));
    m.position_origin[i] = bitcast<i32>(geometry_v5_u32(at + ${M.positionOrigin}u + i * 4u));
  }
  return m;
}
/** Decodes a 16-byte V5 vertex format record (offsets as stored; z offset derived). */
fn geometry_v5_format(at: u32) -> GeometryV5Format {
  var f: GeometryV5Format;
  f.stride = geometry_v5_u16(at);
  f.mask = geometry_v5_u16(at + 2u);
  f.normal_offset = geometry_v5_u8(at + 5u);
  f.tangent_offset = geometry_v5_u8(at + 6u);
  f.uv0_offset = geometry_v5_u8(at + 7u);
  f.uv1_offset = geometry_v5_u8(at + 8u);
  f.color_offset = geometry_v5_u8(at + 9u);
  f.tangent_sign_encoding = geometry_v5_u8(at + 11u);
  f.position_step_log2 = bitcast<i32>(geometry_v5_u8(at + ${V.positionStepLog2RecordByte}u) << 24u) >> 24u;
  f.position_z_offset = ${V.optionalStreamBegin}u + ${V.optionalStreamWidth}u * countOneBits(f.mask & 60u);
  return f;
}
/**
 * Repacked V5 AoS helpers: the layout written by ResidentClusterPage (ResidentClusterAbi RESIDENT_AOS_STRIDE_*), the
 * same one resident_geometry.ts reads through HotRasterCluster stride codes:
 *   - Position stream at base (word = base >> 2):
 *       wide == 0: 8 B/v (2 words: [xy_u32, z16 | tangent_sign_bit16])
 *       wide == 1: 12 B/v (3 words: [x_u32, y_u32, z_u32])
 *   - Attribute AoS stream at attr_word = (base >> 2) + n * select(2u, 3u, wide), per vertex:
 *       none (mask & 0x3e == 0): 0 words
 *       8 B  (no tangent / uv1 / color):          [normal, uv0]
 *       12 B (tangent, !wide, no uv1 / color):    [normal, tangent, uv0]   tangent sign = position word 1 bit 16
 *       24 B (uv1 or color, or wide + tangent):   [normal, tangent, uv0, uv1, color, tangent_sign_f32_bits]
 * 2026-12-11 (M1): this used to assume 16 B [normal, tangent, uv0, sign] for every non-24 B format, a layout the
 * repacker never writes; every 8 B / 12 B mesh decoded garbage UV / normal / tangent here (GI exact-leaf UV read
 * position words as f16: NaN and +-1e4), which made every textured GI hit sample a texture-edge texel.
 */
fn geometry_v5_aos_attr_word(base: u32, m: GeometryV5Meshlet) -> u32 {
  let is_wide = (m.flags & ${F.widePosition}u) != 0u;
  return (base >> 2u) + m.vertex_count * select(2u, 3u, is_wide);
}
/** Words per vertex of the attribute stream; same rule as ResidentClusterAbi.residentAosStrideCode. */
fn geometry_v5_aos_stride_words(mask: u32, m: GeometryV5Meshlet) -> u32 {
  if (mask & 0x3eu) == 0u { return 0u; }
  let is_wide = (m.flags & ${F.widePosition}u) != 0u;
  if (mask & 48u) != 0u || (is_wide && (mask & 4u) != 0u) { return 6u; }
  if (mask & 4u) != 0u { return 3u; }
  return 2u;
}
/** base: 4-byte aligned byte address of the meshlet's repacked position block (pre-scaled fast path). */
fn frame_vertex_position_v5_scaled(
  base: u32,
  m: GeometryV5Meshlet,
  _f: GeometryV5Format,
  pos_scale: f32,
  vertex: u32
) -> vec3f {
  let pos_word = base >> 2u;
  var offset: vec3u;
  if (m.flags & ${F.widePosition}u) == 0u {
    let at = pos_word + vertex * 2u;
    let xy = geometry_v5_word(at);
    let z = geometry_v5_word(at + 1u);
    offset = vec3u(xy & 0xffffu, xy >> 16u, z & 0xffffu);
  } else {
    let at = pos_word + vertex * 3u;
    offset = vec3u(geometry_v5_word(at), geometry_v5_word(at + 1u), geometry_v5_word(at + 2u));
  }
  return vec3f(m.position_origin + bitcast<vec3i>(offset)) * pos_scale;
}
/** base: 4-byte aligned byte address of the meshlet's repacked position block. */
fn frame_vertex_position_v5(base: u32, m: GeometryV5Meshlet, f: GeometryV5Format, vertex: u32) -> vec3f {
  return frame_vertex_position_v5_scaled(base, m, f, exp2(f32(f.position_step_log2)), vertex);
}
fn geometry_v5_high_offset(n: u32, f: GeometryV5Format) -> u32 {
  return n * f.stride + select(0u, (n + 7u) / 8u, f.tangent_sign_encoding == 1u);
}
fn geometry_v5_oct_decode(packed: u32) -> vec3f {
  let e = unpack2x16snorm(packed);
  var v = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  if v.z < 0.0 { v = vec3f((1.0 - abs(e.y)) * select(-1.0, 1.0, e.x >= 0.0), (1.0 - abs(e.x)) * select(-1.0, 1.0, e.y >= 0.0), v.z); }
  return normalize(v);
}
fn frame_vertex_normal_v5(base: u32, m: GeometryV5Meshlet, f: GeometryV5Format, vertex: u32) -> vec3f {
  let stride = geometry_v5_aos_stride_words(f.mask, m);
  if stride == 0u { return vec3f(0.0, 1.0, 0.0); }
  return geometry_v5_oct_decode(geometry_v5_word(geometry_v5_aos_attr_word(base, m) + vertex * stride));
}
fn frame_vertex_tangent_v5(base: u32, m: GeometryV5Meshlet, f: GeometryV5Format, vertex: u32) -> vec4f {
  if (f.mask & 4u) == 0u { return vec4f(1.0, 0.0, 0.0, 1.0); }
  let stride = geometry_v5_aos_stride_words(f.mask, m);
  let at = geometry_v5_aos_attr_word(base, m) + vertex * stride;
  let xyz = geometry_v5_oct_decode(geometry_v5_word(at + 1u));
  if stride == 3u {
    // 12 B: sign in bit 16 of the (non-wide) position word 1.
    let z_bits = geometry_v5_word((base >> 2u) + vertex * 2u + 1u);
    return vec4f(xyz, select(1.0, -1.0, (z_bits & 0x10000u) != 0u));
  }
  return vec4f(xyz, bitcast<f32>(geometry_v5_word(at + 5u)));
}
fn frame_vertex_uv_v5(base: u32, m: GeometryV5Meshlet, f: GeometryV5Format, vertex: u32, uv_set: u32) -> vec2f {
  let stride = geometry_v5_aos_stride_words(f.mask, m);
  if uv_set == 0u && (f.mask & 8u) != 0u && stride != 0u {
    let at = geometry_v5_aos_attr_word(base, m) + vertex * stride + select(2u, 1u, stride == 2u);
    return unpack2x16float(geometry_v5_word(at));
  }
  if uv_set == 1u && (f.mask & 16u) != 0u && stride == 6u {
    return unpack2x16float(geometry_v5_word(geometry_v5_aos_attr_word(base, m) + vertex * 6u + 3u));
  }
  return vec2f(0.0);
}
fn frame_vertex_color_v5(base: u32, m: GeometryV5Meshlet, f: GeometryV5Format, vertex: u32) -> vec4f {
  if (f.mask & 32u) == 0u || geometry_v5_aos_stride_words(f.mask, m) != 6u { return vec4f(1.0); }
  return unpack4x8unorm(geometry_v5_word(geometry_v5_aos_attr_word(base, m) + vertex * 6u + 4u));
}
/**
 * Nanite (SIGGRAPH 2021, Karis et al., Slide 134) analytic per-triangle implicit tangent frame.
 * Computes exact tangent + handedness directly from world/object triangle edges and UV deltas
 * without relying on 2x2 screen-space quad derivatives (eliminating edge/quad seams).
 */
fn frame_implicit_tangent_from_edges_v5(
  edge1: vec3f,
  edge2: vec3f,
  duv1: vec2f,
  duv2: vec2f,
  normal: vec3f
) -> vec4f {
  let det = duv1.x * duv2.y - duv1.y * duv2.x;
  let det_sign = select(-1.0, 1.0, det >= 0.0);
  let raw_t = (edge1 * duv2.y - edge2 * duv1.y) * det_sign;
  // glTF 2.0 sec 3.9.3 / MikkTSpace: textures are top-down (+v down) while OpenGL normal maps encode +Y up,
  // so bitangent aligns with -dP/dv (matching authored MikkTSpace tangents and Blender Cycles).
  let raw_b = (edge1 * duv2.x - edge2 * duv1.x) * det_sign;
  let t_proj = raw_t - normal * dot(normal, raw_t);
  let t_len2 = dot(t_proj, t_proj);
  let ref_axis = select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(normal.z) > 0.99);
  let fb_raw = cross(ref_axis, normal);
  let fb_len2 = dot(fb_raw, fb_raw);
  let fallback = select(vec3f(1.0, 0.0, 0.0), fb_raw * inverseSqrt(fb_len2), fb_len2 > 1e-20);
  let valid = abs(det) > 1e-12 && t_len2 > 1e-20;
  let tangent = select(fallback, t_proj * inverseSqrt(t_len2), valid);
  let handedness = select(1.0, select(-1.0, 1.0, dot(cross(normal, tangent), raw_b) >= 0.0), valid);
  return vec4f(tangent, handedness);
}
fn frame_implicit_tangent_v5(
  p0: vec3f,
  p1: vec3f,
  p2: vec3f,
  uv0: vec2f,
  uv1: vec2f,
  uv2: vec2f,
  normal: vec3f
) -> vec4f {
  return frame_implicit_tangent_from_edges_v5(p1 - p0, p2 - p0, uv1 - uv0, uv2 - uv0, normal);
}
`;
