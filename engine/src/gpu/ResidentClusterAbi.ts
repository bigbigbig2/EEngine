/**
 * Wave 2 Three-Stream Split Resident Cluster ABI (32 B + 32 B + 16 B = 80 B < 96 B legacy).
 *
 * All three contiguous SoA sub-arrays live inside `ResidentClusterHeap.buffer` (0 extra storage
 * buffer bindings) with slot 0 storing the 32 B heap header:
 *   heap[0] = descriptorCapacity
 *   heap[1] = cullWordBase      (word offset of HotCullCluster[capacity])
 *   heap[2] = coldWordBase      (word offset of ColdClusterMeta[capacity])
 *   heap[3] = 0                 (reserved)
 *
 * Slot `s` (`1..cap-1`):
 *   - HotRasterCluster (32 B = 8 words, 2/cache-line): at word `s * 8` (0 base offset!)
 *   - HotCullCluster   (32 B = 8 words, 2/cache-line): at word `heap[1] + s * 8`
 *   - ColdClusterMeta  (16 B = 4 words, 4/cache-line): at word `heap[2] + s * 4`
 */
export const HOT_RASTER_CLUSTER_WORDS = 8;
export const HOT_RASTER_CLUSTER_BYTES = HOT_RASTER_CLUSTER_WORDS * 4;
export const HOT_CULL_CLUSTER_WORDS = 8;
export const HOT_CULL_CLUSTER_BYTES = HOT_CULL_CLUSTER_WORDS * 4;
export const COLD_CLUSTER_META_WORDS = 4;
export const COLD_CLUSTER_META_BYTES = COLD_CLUSTER_META_WORDS * 4;
export const RESIDENT_CLUSTER_WORDS = HOT_RASTER_CLUSTER_WORDS + HOT_CULL_CLUSTER_WORDS + COLD_CLUSTER_META_WORDS;
export const RESIDENT_CLUSTER_BYTES = RESIDENT_CLUSTER_WORDS * 4; // 80 B total across 3 streams
export const RESIDENT_CLUSTER_MAX_SLOT = 0x00fffffe;

/** Unified Wave 2 <-> Wave 4 cluster routing threshold (calibrated 16.0 <= 32.0 px: routes true micro-tris to SW while 16-24 px clusters keep 80% HW vertex cache + free HW interpolators). */
export const SW_CLUSTER_MAX_EXTENT_PX = 16.0;

/** AoS attribute stride codes packed into HotRasterCluster.counts_format_flags bits 22..23. */
export const RESIDENT_AOS_STRIDE_NONE = 0; // 0 u32: Position-only
export const RESIDENT_AOS_STRIDE_8B = 1;   // 2 u32: [normal, uv0] (no tangent/uv1/color -> 50% smaller!)
export const RESIDENT_AOS_STRIDE_12B = 2;  // 3 u32: [normal, tangent, uv0] (tangent sign in !wide pos word1 bit16)
export const RESIDENT_AOS_STRIDE_24B = 3;  // 6 u32: [normal, tangent, uv0, uv1, color, tangent_sign_bits]

export const HOT_RASTER_CLUSTER_OFFSETS = Object.freeze({
  posWord: 0,
  attrWord: 1,
  triWord: 2,
  countsFormatFlags: 3, // v_cnt:8 | t_cnt:8 | attr_mask:6 | aos_stride:2 | bank:2 | wide_pos:1 | provoking_8bit:1
  positionOrigin: 4,    // 3 x i32 (words 4, 5, 6)
  posScale: 7           // f32 = exp2(positionStepLog2)
});

export const HOT_CULL_CLUSTER_OFFSETS = Object.freeze({
  boundsMin: 0,     // 3 x f32 (words 0, 1, 2)
  cone: 3,          // snorm8x4 backface cone
  boundsMax: 4,     // 3 x f32 (words 4, 5, 6)
  refineGroupId: 7  // V5 refineGroupId inlined here (0xffffffff = leaf, 0 bank reads in culling!)
});

export const COLD_CLUSTER_META_OFFSETS = Object.freeze({
  generation: 0,
  clusterId: 1,
  reserved: 2,
  productMaterial: 3  // (product & 0xffff) | ((material & 0xffff) << 16)
});

export function packHotRasterCountsFormatFlags(
  vertexCount: number,
  triangleCount: number,
  attrMask: number,
  aosStrideCode: number,
  bankIndex: number,
  widePosition: boolean,
  hasProvoking8Bit = false
): number {
  return (
    (vertexCount & 0xff) |
    ((triangleCount & 0xff) << 8) |
    ((attrMask & 0x3f) << 16) |
    ((aosStrideCode & 0x3) << 22) |
    ((bankIndex & 0x3) << 24) |
    (widePosition ? 1 << 26 : 0) |
    (hasProvoking8Bit ? 1 << 27 : 0)
  ) >>> 0;
}

export function residentAosStrideCode(attrMask: number, wide = false): number {
  if ((attrMask & 0x3e) === 0) {
    return RESIDENT_AOS_STRIDE_NONE;
  }
  if ((attrMask & (16 | 32)) !== 0 || (wide && (attrMask & 4) !== 0)) {
    return RESIDENT_AOS_STRIDE_24B;
  }
  if ((attrMask & 4) !== 0) {
    return RESIDENT_AOS_STRIDE_12B;
  }
  return RESIDENT_AOS_STRIDE_8B;
}

export function residentAosStrideWords(strideCode: number): number {
  if (strideCode === RESIDENT_AOS_STRIDE_8B) return 2;
  if (strideCode === RESIDENT_AOS_STRIDE_12B) return 3;
  if (strideCode === RESIDENT_AOS_STRIDE_24B) return 6;
  return 0;
}

/** Invocation-local winner fields used by Surface and its Temporal writer. */
export const RESIDENT_WINNER_WORK_WGSL = /* wgsl */ `
struct EEngineResolvedGeometryWork {
  instance_slot: u32,
  geometry_slot: u32,
  meshlet_slot: u32,
  material_slot_or_range: u32,
  packed_raster_flags: u32,
  descriptor_slot: u32,
}
`;

export const RESIDENT_CLUSTER_WGSL = /* wgsl */ `
const HOT_RASTER_CLUSTER_WORDS: u32 = ${HOT_RASTER_CLUSTER_WORDS}u;
const HOT_CULL_CLUSTER_WORDS: u32 = ${HOT_CULL_CLUSTER_WORDS}u;
const COLD_CLUSTER_META_WORDS: u32 = ${COLD_CLUSTER_META_WORDS}u;
const RESIDENT_AOS_STRIDE_NONE: u32 = ${RESIDENT_AOS_STRIDE_NONE}u;
const RESIDENT_AOS_STRIDE_8B: u32 = ${RESIDENT_AOS_STRIDE_8B}u;
const RESIDENT_AOS_STRIDE_12B: u32 = ${RESIDENT_AOS_STRIDE_12B}u;
const RESIDENT_AOS_STRIDE_24B: u32 = ${RESIDENT_AOS_STRIDE_24B}u;

struct HotRasterCluster {
  pos_word: u32,
  attr_word: u32,
  tri_word: u32,
  counts_format_flags: u32,
  position_origin: vec3i,
  pos_scale: f32,
}

struct HotCullCluster {
  bounds_min: vec3f,
  cone: u32,
  bounds_max: vec3f,
  refine_group_id: u32,
}

struct ColdClusterMeta {
  generation: u32,
  cluster_id: u32,
  reserved: u32,
  product_material: u32,
}

fn hot_raster_vertex_count(c: HotRasterCluster) -> u32 { return c.counts_format_flags & 0xffu; }
fn hot_raster_triangle_count(c: HotRasterCluster) -> u32 { return (c.counts_format_flags >> 8u) & 0xffu; }
fn hot_raster_attr_mask(c: HotRasterCluster) -> u32 { return (c.counts_format_flags >> 16u) & 0x3fu; }
fn hot_raster_aos_stride_code(c: HotRasterCluster) -> u32 { return (c.counts_format_flags >> 22u) & 0x3u; }
fn hot_raster_aos_stride_words(c: HotRasterCluster) -> u32 {
  let code = hot_raster_aos_stride_code(c);
  return select(
    select(0u, 2u, code == RESIDENT_AOS_STRIDE_8B),
    select(3u, 6u, code == RESIDENT_AOS_STRIDE_24B),
    code >= RESIDENT_AOS_STRIDE_12B
  );
}
fn hot_raster_bank(c: HotRasterCluster) -> u32 { return (c.counts_format_flags >> 24u) & 0x3u; }
fn hot_raster_wide_position(c: HotRasterCluster) -> bool { return (c.counts_format_flags & (1u << 26u)) != 0u; }
fn hot_raster_has_provoking_8bit(c: HotRasterCluster) -> bool { return (c.counts_format_flags & (1u << 27u)) != 0u; }

fn cold_cluster_product(m: ColdClusterMeta) -> u32 { return m.product_material & 0xffffu; }
fn cold_cluster_material(m: ColdClusterMeta) -> u32 { return m.product_material >> 16u; }

fn hot_raster_cluster_read(heap: ptr<storage, array<u32>, read>, slot: u32) -> HotRasterCluster {
  let at = slot * HOT_RASTER_CLUSTER_WORDS;
  return HotRasterCluster(
    (*heap)[at],
    (*heap)[at + 1u],
    (*heap)[at + 2u],
    (*heap)[at + 3u],
    bitcast<vec3i>(vec3u((*heap)[at + 4u], (*heap)[at + 5u], (*heap)[at + 6u])),
    bitcast<f32>((*heap)[at + 7u])
  );
}

fn hot_cull_cluster_read(heap: ptr<storage, array<u32>, read>, slot: u32) -> HotCullCluster {
  let at = (*heap)[1] + slot * HOT_CULL_CLUSTER_WORDS;
  return HotCullCluster(
    bitcast<vec3f>(vec3u((*heap)[at], (*heap)[at + 1u], (*heap)[at + 2u])),
    (*heap)[at + 3u],
    bitcast<vec3f>(vec3u((*heap)[at + 4u], (*heap)[at + 5u], (*heap)[at + 6u])),
    (*heap)[at + 7u]
  );
}

fn cold_cluster_meta_read(heap: ptr<storage, array<u32>, read>, slot: u32) -> ColdClusterMeta {
  let at = (*heap)[2] + slot * COLD_CLUSTER_META_WORDS;
  return ColdClusterMeta((*heap)[at], (*heap)[at + 1u], (*heap)[at + 2u], (*heap)[at + 3u]);
}
`;

/** Device-independent packed format validator (kept for unit tests & AoS format checks). */
export function residentClusterFormat(mask: number, tangentSignEncoding: number): number {
  if ((mask & 3) !== 3 || (mask & ~63) !== 0 || tangentSignEncoding < 0 || tangentSignEncoding > 2) {
    throw new RangeError("Resident cluster format is invalid");
  }
  return mask | (tangentSignEncoding << 6);
}

const CONE_NORMALS = new Float32Array(512 * 3);

function quantizeSnorm8(value: number): number {
  const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
  return Math.trunc(clamped * 127 + (clamped >= 0 ? 0.5 : -0.5));
}

/** Faithful port of meshoptimizer meshletutils.cpp normal-cone fit + s8 error bound
 * over decoded SoA4 positions [x0..xn-1, y0..yn-1, z0..zn-1] and u8 indices.
 * Returns 0 (trivial-accept sentinel) when degenerate or wider than ~168 degrees. */
export function computeResidentClusterCone(
  positions: Float32Array,
  vertexCount: number,
  triangles: Uint8Array,
  triangleCount: number,
  triangleByteOffset = 0
): number {
  if (
    vertexCount < 3 ||
    triangleCount < 1 ||
    triangleCount > 512 ||
    positions.length < vertexCount * 3 ||
    triangleByteOffset < 0 ||
    triangleByteOffset + triangleCount * 3 > triangles.length
  ) {
    return 0;
  }
  const yBase = vertexCount;
  const zBase = vertexCount * 2;
  let validTriangles = 0;
  for (let i = 0; i < triangleCount; i++) {
    const tri = triangleByteOffset + i * 3;
    const a = triangles[tri]!;
    const b = triangles[tri + 1]!;
    const c = triangles[tri + 2]!;
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) continue;
    const p0x = positions[a]!, p0y = positions[yBase + a]!, p0z = positions[zBase + a]!;
    const p10x = positions[b]! - p0x, p10y = positions[yBase + b]! - p0y, p10z = positions[zBase + b]! - p0z;
    const p20x = positions[c]! - p0x, p20y = positions[yBase + c]! - p0y, p20z = positions[zBase + c]! - p0z;
    const nx = p10y * p20z - p10z * p20y;
    const ny = p10z * p20x - p10x * p20z;
    const nz = p10x * p20y - p10y * p20x;
    const area = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(area > 0)) continue;
    const invArea = 1 / area;
    const dst = validTriangles * 3;
    CONE_NORMALS[dst] = nx * invArea;
    CONE_NORMALS[dst + 1] = ny * invArea;
    CONE_NORMALS[dst + 2] = nz * invArea;
    validTriangles++;
  }
  if (validTriangles === 0) return 0;

  let minX = 0, maxX = 0, minY = 0, maxY = 0, minZ = 0, maxZ = 0;
  let tminX = Infinity, tmaxX = -Infinity;
  let tminY = Infinity, tmaxY = -Infinity;
  let tminZ = Infinity, tmaxZ = -Infinity;
  for (let i = 0; i < validTriangles; i++) {
    const at = i * 3;
    const nx = CONE_NORMALS[at]!, ny = CONE_NORMALS[at + 1]!, nz = CONE_NORMALS[at + 2]!;
    if (nx < tminX) { tminX = nx; minX = i; }
    if (nx > tmaxX) { tmaxX = nx; maxX = i; }
    if (ny < tminY) { tminY = ny; minY = i; }
    if (ny > tmaxY) { tmaxY = ny; maxY = i; }
    if (nz < tminZ) { tminZ = nz; minZ = i; }
    if (nz > tmaxZ) { tmaxZ = nz; maxZ = i; }
  }
  const pairDist = (i0: number, i1: number): number => {
    const a0 = i0 * 3, a1 = i1 * 3;
    const dx = CONE_NORMALS[a1]! - CONE_NORMALS[a0]!;
    const dy = CONE_NORMALS[a1 + 1]! - CONE_NORMALS[a0 + 1]!;
    const dz = CONE_NORMALS[a1 + 2]! - CONE_NORMALS[a0 + 2]!;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  };
  let pMin = minX, pMax = maxX, pAxisDr = pairDist(minX, maxX);
  const drY = pairDist(minY, maxY);
  if (drY > pAxisDr) { pAxisDr = drY; pMin = minY; pMax = maxY; }
  const drZ = pairDist(minZ, maxZ);
  if (drZ > pAxisDr) { pAxisDr = drZ; pMin = minZ; pMax = maxZ; }

  const p1 = pMin * 3, p2 = pMax * 3;
  const k0 = pAxisDr > 0 ? 0.5 : 0;
  let cx = CONE_NORMALS[p1]! + (CONE_NORMALS[p2]! - CONE_NORMALS[p1]!) * k0;
  let cy = CONE_NORMALS[p1 + 1]! + (CONE_NORMALS[p2 + 1]! - CONE_NORMALS[p1 + 1]!) * k0;
  let cz = CONE_NORMALS[p1 + 2]! + (CONE_NORMALS[p2 + 2]! - CONE_NORMALS[p1 + 2]!) * k0;
  let radius = pAxisDr * 0.5;
  for (let i = 0; i < validTriangles; i++) {
    const at = i * 3;
    const dx = CONE_NORMALS[at]! - cx;
    const dy = CONE_NORMALS[at + 1]! - cy;
    const dz = CONE_NORMALS[at + 2]! - cz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > radius) {
      const k = d > 0 ? (d - radius) / (2 * d) : 0;
      cx += k * dx;
      cy += k * dy;
      cz += k * dz;
      radius = (radius + d) * 0.5;
    }
  }

  const axisLength = Math.sqrt(cx * cx + cy * cy + cz * cz);
  if (!(axisLength > 0)) return 0;
  const invAxis = 1 / axisLength;
  const ax = cx * invAxis, ay = cy * invAxis, az = cz * invAxis;
  let mindp = 1;
  for (let i = 0; i < validTriangles; i++) {
    const at = i * 3;
    const dp = CONE_NORMALS[at]! * ax + CONE_NORMALS[at + 1]! * ay + CONE_NORMALS[at + 2]! * az;
    if (dp < mindp) mindp = dp;
  }
  if (!(mindp > 0.1)) return 0;

  const coneCutoff = Math.sqrt(Math.max(0, 1 - mindp * mindp));
  const qx = quantizeSnorm8(ax);
  const qy = quantizeSnorm8(ay);
  const qz = quantizeSnorm8(az);
  const e0 = Math.abs(qx / 127 - ax);
  const e1 = Math.abs(qy / 127 - ay);
  const e2 = Math.abs(qz / 127 - az);
  const coneCutoffS8 = Math.trunc(127 * (coneCutoff + e0 + e1 + e2) + 1);
  if (coneCutoffS8 >= 127) return 0;
  return ((qx & 0xff) | ((qy & 0xff) << 8) | ((qz & 0xff) << 16) | ((coneCutoffS8 & 0xff) << 24)) >>> 0;
}
