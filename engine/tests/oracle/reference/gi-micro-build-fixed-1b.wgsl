
@group(0) @binding(0) var<storage, read> resident_bank_0: array<u32>;
fn resident_bank_word(_bank: u32, word: u32) -> u32 { return resident_bank_0[word]; }
fn gi_bt_bank_len(bank: u32) -> u32 {
  if (bank == 0u) {
    return arrayLength(&resident_bank_0);
  }
  return 0u;
}

struct GiCwbvh8Node {
  p_e_imask: vec4u,
  base_meta: vec4u,
  q_x: vec4u,
  q_y: vec4u,
  q_z: vec4u,
}

struct GiCwbvh8Leaf {
  directoryBase: u32,
  row: u32,
  firstTri: u32,
  triCount: u32,
}
// Full exact variants have no feedback storage. The partial query ABI
// replaces this marker with its actual leaf-ordinal atomic bitset writer.
fn gi_note_missing_leaf(leafIndex:u32) {}


struct GiCwbvh8Tri {
  v0x: f32,
  v0y: f32,
  v0z: f32,
  v1x: f32,
  v1y: f32,
  v1z: f32,
  v2x: f32,
  v2y: f32,
  v2z: f32,
}

struct GiTopNode {
  low: vec3f,
  instance: u32,
  high: vec3f,
  occupied: u32,
}

struct GiSceneAsset {
  key: vec4u,
  ranges: vec4u,
}


struct GiBuildTrianglesConfig {
  main: vec4u,     // x = outerNodeCount, y = outerLeafCount, z = subdivideEnabled, w = clusterHeaderWordOffset
  hotCache: vec4u, // x = hotTriWordOffset, y = hotTriCapacity, z = 0, w = 0
}

@group(0) @binding(4) var<storage, read_write> gi_leaf_directory: array<u32>;
@group(0) @binding(6) var<uniform> buildConfig: GiBuildTrianglesConfig;
@group(0) @binding(7) var<storage, read_write> cwbvh8Nodes: array<GiCwbvh8Node>;
@group(0) @binding(8) var<storage, read_write> cwbvh8Leaves: array<GiCwbvh8Leaf>;

const GI_BT_FORMAT_ADDRESS: u32 = 0x80000000u;
var<private> gi_leaf_bank: u32;
var<private> gi_leaf_format_word: u32;
var<private> gi_leaf_directory_base: u32;

fn gi_leaf_word(word: u32) -> u32 {
  return gi_leaf_directory[gi_leaf_directory_base + word];
}

fn geometry_v5_word(word: u32) -> u32 {
  let formatBase = GI_BT_FORMAT_ADDRESS >> 2u;
  if (word >= formatBase) {
    return gi_leaf_word(gi_leaf_format_word + (word - formatBase));
  }
  return resident_bank_word(gi_leaf_bank, word);
}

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
/** Reads the 56-byte V5 meshlet header at byte address at. */
fn geometry_v5_meshlet_header(at: u32) -> GeometryV5Meshlet {
  var m: GeometryV5Meshlet;
  m.vertex_count = geometry_v5_u8(at + 0u);
  m.triangle_count = geometry_v5_u8(at + 1u);
  m.flags = geometry_v5_u16(at + 2u);
  m.vertex_byte_offset = geometry_v5_u32(at + 4u);
  m.triangle_byte_offset = geometry_v5_u32(at + 8u);
  m.refine_group_id = geometry_v5_u32(at + 12u);
  m.material_id = geometry_v5_u32(at + 16u);
  for (var i = 0u; i < 3u; i++) {
    m.bbox_min[i] = bitcast<f32>(geometry_v5_u32(at + 20u + i * 4u));
    m.bbox_max[i] = bitcast<f32>(geometry_v5_u32(at + 32u + i * 4u));
    m.position_origin[i] = bitcast<i32>(geometry_v5_u32(at + 44u + i * 4u));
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
  f.position_step_log2 = bitcast<i32>(geometry_v5_u8(at + 12u) << 24u) >> 24u;
  f.position_z_offset = 8u + 4u * countOneBits(f.mask & 60u);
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
  let is_wide = (m.flags & 32u) != 0u;
  return (base >> 2u) + m.vertex_count * select(2u, 3u, is_wide);
}
/** Words per vertex of the attribute stream; same rule as ResidentClusterAbi.residentAosStrideCode. */
fn geometry_v5_aos_stride_words(mask: u32, m: GeometryV5Meshlet) -> u32 {
  if (mask & 0x3eu) == 0u { return 0u; }
  let is_wide = (m.flags & 32u) != 0u;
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
  if (m.flags & 32u) == 0u {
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


fn gi_leaf_tri_indices(bank: u32, triBaseWord: u32, primitive: u32) -> vec3u {
  let w = resident_bank_word(bank, triBaseWord + primitive);
  let i0 = w & 0xffu;
  let i1 = (w >> 8u) & 0xffu;
  let i2 = (w >> 16u) & 0xffu;
  let rot = (w >> 24u) & 3u;
  if (rot == 1u) {
    return vec3u(i2, i0, i1);
  }
  if (rot == 2u) {
    return vec3u(i1, i2, i0);
  }
  return vec3u(i0, i1, i2);
}

var<workgroup> wg_v0: array<vec3f, 128>;
var<workgroup> wg_v1: array<vec3f, 128>;
var<workgroup> wg_v2: array<vec3f, 128>;
var<workgroup> wg_rmin: array<vec3f, 128>;
var<workgroup> wg_rmax: array<vec3f, 128>;
var<workgroup> wg_keys: array<u32, 128>;
var<workgroup> wg_build_missing: u32;
var<workgroup> wg_invalid_tri: atomic<u32>;

fn gi_bt_expand5(v_in: u32) -> u32 {
  var x = v_in & 31u;
  x = (x | (x << 8u)) & 0x0300f00fu;
  x = (x | (x << 4u)) & 0x030c30c3u;
  x = (x | (x << 2u)) & 0x09249249u;
  return x;
}

fn gi_bt_quant_exp(extent: f32) -> u32 {
  let stepRaw = max(extent, 1.0e-6) * (1.0 / 255.0);
  let biased = (bitcast<u32>(stepRaw) + 0x007fffffu) >> 23u;
  return clamp(biased, 1u, 254u);
}

fn gi_bt_build_node(
  nodeIdx: u32,
  childNodeBase: u32,
  leafBase: u32,
  count: u32,
  isInternal: bool,
  srcOffset: u32
) -> array<vec3f, 2> {
  var pLow = vec3f(3.0e38);
  var pHigh = vec3f(-3.0e38);
  for (var k = 0u; k < count; k++) {
    pLow = min(pLow, wg_v0[srcOffset + k]);
    pHigh = max(pHigh, wg_v1[srcOffset + k]);
  }
  if (pLow.x > pHigh.x) {
    pLow = vec3f(0.0);
    pHigh = vec3f(0.0);
  }
  let padEps = max(vec3f(1.0e-5), max(abs(pLow), abs(pHigh)) * 4.0e-6);
  pLow -= padEps;
  pHigh += padEps;
  let ext = max(pHigh - pLow, vec3f(1.0e-6));
  let ex = gi_bt_quant_exp(ext.x);
  let ey = gi_bt_quant_exp(ext.y);
  let ez = gi_bt_quant_exp(ext.z);
  let invStep = vec3f(
    1.0 / bitcast<f32>(ex << 23u),
    1.0 / bitcast<f32>(ey << 23u),
    1.0 / bitcast<f32>(ez << 23u)
  );
  var meta0 = 0u;
  var meta1 = 0u;
  var imask = 0u;
  var qLoX0 = 0u; var qLoX1 = 0u; var qHiX0 = 0u; var qHiX1 = 0u;
  var qLoY0 = 0u; var qLoY1 = 0u; var qHiY0 = 0u; var qHiY1 = 0u;
  var qLoZ0 = 0u; var qLoZ1 = 0u; var qHiZ0 = 0u; var qHiZ1 = 0u;
  for (var k = 0u; k < count; k++) {
    let cLow = wg_v0[srcOffset + k] - padEps;
    let cHigh = wg_v1[srcOffset + k] + padEps;
    let qLo = vec3u(clamp(floor((cLow - pLow) * invStep), vec3f(0.0), vec3f(254.0)));
    let qHi = vec3u(clamp(max(vec3f(qLo) + vec3f(1.0), ceil((cHigh - pLow) * invStep)), vec3f(1.0), vec3f(255.0)));
    let sh = (k & 3u) * 8u;
    let slotMeta = select(128u | k, 32u | k, isInternal);
    if (isInternal) {
      imask |= (1u << k);
    }
    if (k < 4u) {
      meta0 |= slotMeta << sh;
      qLoX0 |= qLo.x << sh; qHiX0 |= qHi.x << sh;
      qLoY0 |= qLo.y << sh; qHiY0 |= qHi.y << sh;
      qLoZ0 |= qLo.z << sh; qHiZ0 |= qHi.z << sh;
    } else {
      meta1 |= slotMeta << sh;
      qLoX1 |= qLo.x << sh; qHiX1 |= qHi.x << sh;
      qLoY1 |= qLo.y << sh; qHiY1 |= qHi.y << sh;
      qLoZ1 |= qLo.z << sh; qHiZ1 |= qHi.z << sh;
    }
  }
  cwbvh8Nodes[nodeIdx] = GiCwbvh8Node(
    vec4u(bitcast<u32>(pLow.x), bitcast<u32>(pLow.y), bitcast<u32>(pLow.z), ex | (ey << 8u) | (ez << 16u) | (imask << 24u)),
    vec4u(childNodeBase, leafBase, meta0, meta1),
    vec4u(qLoX0, qLoX1, qHiX0, qHiX1),
    vec4u(qLoY0, qLoY1, qHiY0, qHiY1),
    vec4u(qLoZ0, qLoZ1, qHiZ0, qHiZ1)
  );
  return array<vec3f, 2>(pLow, pHigh);
}

@compute @workgroup_size(128)
fn gi_cwbvh8_build_triangles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let leafIdx = group.x + group.y * 65535u;
  if (leafIdx >= buildConfig.main.y) {
    return;
  }
  let leaf = cwbvh8Leaves[leafIdx];
  let compactFirstTri = leaf.firstTri;
  let hdrBase = buildConfig.main.w + leafIdx * 8u;
  if (lane == 0u) {
    wg_build_missing = select(0u, 1u, leaf.directoryBase == 0x7ffffffdu);
    atomicStore(&wg_invalid_tri, 0u);
    if (leaf.directoryBase == 0x7ffffffdu && hdrBase + 7u < arrayLength(&gi_leaf_directory)) {
      gi_leaf_directory[hdrBase + 1u] = 0u;
    }
  }
  if (workgroupUniformLoad(&wg_build_missing) != 0u) {
    return;
  }
  let hasDir = leaf.directoryBase != 0xffffffffu;
  let dirBase = select(0u, leaf.directoryBase, hasDir);
  let row = leaf.row;
  gi_leaf_directory_base = dirBase;
  let at = 8u + row * 28u;
  let dirLen = arrayLength(&gi_leaf_directory);
  let validRow = hasDir && dirBase < dirLen && at + 28u <= dirLen - dirBase && row < gi_leaf_word(2u);
  let rawTriCount = select(0u, gi_leaf_word(at + 3u), validRow);
  let triCount = min(rawTriCount, 128u);
  let remapBase = select(0u, gi_leaf_word(at + 18u), validRow);

  var validMeshlet = false;
  var bank = 0u;
  var base = 0u;
  var meshlet: GeometryV5Meshlet;
  var format: GeometryV5Format;
  var posScale = 1.0;
  if (validRow && triCount > 0u && rawTriCount <= 128u) {
    bank = gi_leaf_word(at + 20u);
    base = gi_leaf_word(at + 21u);
    let payload = gi_leaf_word(at + 22u);
    let meshletOff = 64u + gi_leaf_word(at + 2u) * 56u;
    if (
      bank < 1u &&
      payload >= 64u &&
      meshletOff + 56u <= payload
    ) {
      gi_leaf_bank = bank;
      gi_leaf_format_word = at + 24u;
      meshlet = geometry_v5_meshlet_header(base + meshletOff);
      format = geometry_v5_format(GI_BT_FORMAT_ADDRESS);
      let triByte = base + meshlet.triangle_byte_offset;
      let vertByte = base + meshlet.vertex_byte_offset;
      if (
        meshlet.triangle_count == triCount &&
        meshlet.material_id == gi_leaf_word(at + 4u) &&
        (triByte >> 2u) < 0x40000000u &&
        (vertByte >> 2u) < 0x20000000u
      ) {
        posScale = exp2(f32(format.position_step_log2));
        validMeshlet = true;
      }
    }
  }

  let doSubdivide = validMeshlet && triCount > 4u && buildConfig.main.z != 0u;

  var v0 = vec3f(0.0);
  var v1 = vec3f(0.0);
  var v2 = vec3f(0.0);
  if (validMeshlet && lane < triCount) {
    let triBaseWord = (base + meshlet.triangle_byte_offset) >> 2u;
    let vertex = base + meshlet.vertex_byte_offset;
    let posBaseWord = vertex >> 2u;
    let isWide = (meshlet.flags & 32u) != 0u;
    let bankWords = gi_bt_bank_len(bank);
    let vertWords = meshlet.vertex_count * select(2u, 3u, isWide);
    if (
      meshlet.vertex_count < 3u ||
      triBaseWord > bankWords ||
      triCount > bankWords - triBaseWord ||
      posBaseWord > bankWords ||
      vertWords > bankWords - posBaseWord
    ) {
      atomicStore(&wg_invalid_tri, 1u);
    } else {
      let rawTriWord = resident_bank_word(bank, triBaseWord + lane);
      let corners = gi_leaf_tri_indices(bank, triBaseWord, lane);
      if (((rawTriWord >> 24u) & 3u) == 3u || any(corners >= vec3u(meshlet.vertex_count))) {
        atomicStore(&wg_invalid_tri, 1u);
      } else {
        v0 = frame_vertex_position_v5_scaled(vertex, meshlet, format, posScale, corners.x);
        v1 = frame_vertex_position_v5_scaled(vertex, meshlet, format, posScale, corners.y);
        v2 = frame_vertex_position_v5_scaled(vertex, meshlet, format, posScale, corners.z);
      }
    }
  }
  if (doSubdivide && lane < triCount) {
    wg_v0[lane] = v0;
    wg_v1[lane] = v1;
    wg_v2[lane] = v2;
    let cent = (v0 + v1 + v2) * (1.0 / 3.0);
    wg_rmin[lane] = cent;
    wg_rmax[lane] = cent;
  } else {
    wg_rmin[lane] = vec3f(3.0e38);
    wg_rmax[lane] = vec3f(-3.0e38);
  }
  workgroupBarrier();

  let allTrisValid = atomicLoad(&wg_invalid_tri) == 0u;
  let recWord = dirBase + at;
  let canHotCache =
    validMeshlet &&
    allTrisValid &&
    recWord <= 0x00ffffffu &&
    compactFirstTri < buildConfig.hotCache.y &&
    triCount <= buildConfig.hotCache.y - compactFirstTri &&
    buildConfig.hotCache.x <= dirLen &&
    (compactFirstTri + triCount) * 9u <= dirLen - buildConfig.hotCache.x;
  let hotWordBase = buildConfig.hotCache.x + compactFirstTri * 9u;

  if (lane == 0u && hdrBase + 7u < dirLen) {
    if (validMeshlet) {
      let triBaseWord = (base + meshlet.triangle_byte_offset) >> 2u;
      let posBaseWord = (base + meshlet.vertex_byte_offset) >> 2u;
      let isWideBit = select(0u, 0x40000000u, (meshlet.flags & 32u) != 0u);
      let isHotBit = select(0u, 0x20000000u, canHotCache);
      let aosStride = geometry_v5_aos_stride_words(format.mask, meshlet);
      let stepBits = (u32(format.position_step_log2) & 0xffu) << 24u;
      gi_leaf_directory[recWord + 17u] = dirBase + remapBase;
      gi_leaf_directory[hdrBase + 0u] = ((bank & 3u) << 30u) | (triBaseWord & 0x3fffffffu);
      gi_leaf_directory[hdrBase + 1u] = 0x80000000u | isWideBit | isHotBit | (posBaseWord & 0x1fffffffu);
      gi_leaf_directory[hdrBase + 2u] =
        (meshlet.vertex_count & 0xffu) |
        ((triCount & 0xffu) << 8u) |
        ((aosStride & 0xffu) << 16u) |
        ((format.mask & 0xffu) << 24u);
      gi_leaf_directory[hdrBase + 3u] = select(bitcast<u32>(posScale), hotWordBase, canHotCache);
      gi_leaf_directory[hdrBase + 4u] = bitcast<u32>(meshlet.position_origin.x);
      gi_leaf_directory[hdrBase + 5u] = bitcast<u32>(meshlet.position_origin.y);
      gi_leaf_directory[hdrBase + 6u] = bitcast<u32>(meshlet.position_origin.z);
      gi_leaf_directory[hdrBase + 7u] = select(recWord, stepBits | (recWord & 0x00ffffffu), canHotCache);
    } else {
      gi_leaf_directory[hdrBase + 1u] = 0u;
    }

    if (!validMeshlet) {
      cwbvh8Leaves[leafIdx] = GiCwbvh8Leaf(dirBase, row, 0u, 0u);
    } else if (!doSubdivide) {
      if (triCount <= 4u) {
        cwbvh8Leaves[leafIdx] = GiCwbvh8Leaf(dirBase, row, 0x03020100u, ((leafIdx & 0x03ffffffu) << 3u) | triCount);
      } else {
        cwbvh8Leaves[leafIdx] = GiCwbvh8Leaf(dirBase, row, triCount, 0x40000000u | (leafIdx & 0x3fffffffu));
      }
    }
  }

  for (var stride = 64u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      wg_rmin[lane] = min(wg_rmin[lane], wg_rmin[lane + stride]);
      wg_rmax[lane] = max(wg_rmax[lane], wg_rmax[lane + stride]);
    }
    workgroupBarrier();
  }

  if (doSubdivide && lane < triCount) {
    let cLo = wg_rmin[0u];
    let cExt = max(wg_rmax[0u] - cLo, vec3f(1.0e-6));
    let cent = (v0 + v1 + v2) * (1.0 / 3.0);
    let u = clamp((cent - cLo) / cExt, vec3f(0.0), vec3f(1.0));
    let q = vec3u(min(u * 31.0 + vec3f(0.5), vec3f(31.0)));
    let m15 = gi_bt_expand5(q.x) | (gi_bt_expand5(q.y) << 1u) | (gi_bt_expand5(q.z) << 2u);
    wg_keys[lane] = (m15 << 7u) | lane;
  } else {
    wg_keys[lane] = 0xffffffffu;
  }
  workgroupBarrier();

  for (var k = 2u; k <= 128u; k <<= 1u) {
    for (var j = k >> 1u; j > 0u; j >>= 1u) {
      let ixj = lane ^ j;
      if (ixj > lane) {
        let a = wg_keys[lane];
        let b = wg_keys[ixj];
        let asc = (lane & k) == 0u;
        if ((asc && a > b) || (!asc && a < b)) {
          wg_keys[lane] = b;
          wg_keys[ixj] = a;
        }
      }
      workgroupBarrier();
    }
  }

  var sv0 = vec3f(0.0);
  var sv1 = vec3f(0.0);
  var sv2 = vec3f(0.0);
  if (doSubdivide && lane < triCount) {
    let origLane = wg_keys[lane] & 127u;
    sv0 = wg_v0[origLane];
    sv1 = wg_v1[origLane];
    sv2 = wg_v2[origLane];
  }
  if (canHotCache && lane < triCount) {
    let hv0 = select(v0, sv0, doSubdivide);
    let hv1 = select(v1, sv1, doSubdivide);
    let hv2 = select(v2, sv2, doSubdivide);
    let tAt = hotWordBase + lane * 9u;
    gi_leaf_directory[tAt + 0u] = bitcast<u32>(hv0.x);
    gi_leaf_directory[tAt + 1u] = bitcast<u32>(hv0.y);
    gi_leaf_directory[tAt + 2u] = bitcast<u32>(hv0.z);
    gi_leaf_directory[tAt + 3u] = bitcast<u32>(hv1.x);
    gi_leaf_directory[tAt + 4u] = bitcast<u32>(hv1.y);
    gi_leaf_directory[tAt + 5u] = bitcast<u32>(hv1.z);
    gi_leaf_directory[tAt + 6u] = bitcast<u32>(hv2.x);
    gi_leaf_directory[tAt + 7u] = bitcast<u32>(hv2.y);
    gi_leaf_directory[tAt + 8u] = bitcast<u32>(hv2.z);
  }
  workgroupBarrier();

  if (doSubdivide && lane < triCount) {
    wg_rmin[lane] = min(sv0, min(sv1, sv2));
    wg_rmax[lane] = max(sv0, max(sv1, sv2));
  }
  workgroupBarrier();

  let numSubLeaves = (triCount + 3u) >> 2u;
  let subNodeBase = buildConfig.main.x + leafIdx * 5u;
  let subLeafBase = buildConfig.main.y + leafIdx * 32u;

  if (doSubdivide && lane < numSubLeaves) {
    let s0 = lane * 4u;
    let sCnt = min(4u, triCount - s0);
    var bLo = vec3f(3.0e38);
    var bHi = vec3f(-3.0e38);
    var packedLanes = 0u;
    for (var i = 0u; i < sCnt; i++) {
      let origLane = wg_keys[s0 + i] & 127u;
      packedLanes |= origLane << (i * 8u);
      bLo = min(bLo, wg_rmin[s0 + i]);
      bHi = max(bHi, wg_rmax[s0 + i]);
    }
    wg_v0[lane] = bLo;
    wg_v1[lane] = bHi;
    let sLaneBits =
      ((lane & 1u) << 7u) |
      ((lane & 2u) << 14u) |
      ((lane & 4u) << 21u) |
      ((lane & 8u) << 28u);
    let sLaneHi = (lane & 16u) << 25u;
    cwbvh8Leaves[subLeafBase + lane] = GiCwbvh8Leaf(
      dirBase,
      row,
      packedLanes | sLaneBits,
      sLaneHi | ((leafIdx & 0x03ffffffu) << 3u) | sCnt
    );
  }
  workgroupBarrier();

  let numGroups = (numSubLeaves + 7u) >> 3u;
  if (doSubdivide && numSubLeaves > 8u && lane < numGroups) {
    let gStart = lane * 8u;
    let gCount = min(8u, numSubLeaves - gStart);
    let gBox = gi_bt_build_node(subNodeBase + 1u + lane, 0u, subLeafBase + gStart, gCount, false, gStart);
    wg_v0[32u + lane] = gBox[0];
    wg_v1[32u + lane] = gBox[1];
  }
  workgroupBarrier();

  if (doSubdivide && lane == 0u) {
    if (numSubLeaves <= 8u) {
      let _r = gi_bt_build_node(subNodeBase, 0u, subLeafBase, numSubLeaves, false, 0u);
    } else {
      let _r = gi_bt_build_node(subNodeBase, subNodeBase + 1u, 0u, numGroups, true, 32u);
    }
    cwbvh8Leaves[leafIdx].triCount = 0x80000000u | (subNodeBase & 0x00ffffffu);
  }
}
