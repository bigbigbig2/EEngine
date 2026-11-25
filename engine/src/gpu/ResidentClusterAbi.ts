/** G5 immutable resident-cluster address product. Raw words avoid vec3 padding.
 * Slot zero is invalid; the 24-bit visibility namespace reserves its last slot. */
export const RESIDENT_CLUSTER_WORDS = 24;
export const RESIDENT_CLUSTER_BYTES = RESIDENT_CLUSTER_WORDS * 4;
export const RESIDENT_CLUSTER_MAX_SLOT = 0x00fffffe;
export const RESIDENT_CLUSTER_OFFSETS = Object.freeze({
  bank: 0,
  vertexByte: 1,
  triangleByte: 2,
  counts: 3,
  format: 4,
  product: 5,
  asset: 6,
  group: 7,
  cluster: 8,
  material: 9,
  generation: 10,
  flags: 11,
  boundsMin: 12,
  boundsMax: 15,
  cone: 18,
  topology: 19,
  /** V5 cluster integer position origin (i32 x3, units of 2^positionStep). */
  positionOrigin: 20,
  /** V5 position step log2 (i32); wide offsets use flags bit widePosition. */
  positionStep: 23
});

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
const RESIDENT_CLUSTER_WORDS: u32 = ${RESIDENT_CLUSTER_WORDS}u;
struct ResidentCluster {
  bank: u32,
  vertex_byte: u32,
  triangle_byte: u32,
  counts: u32,
  format: u32,
  product: u32,
  asset: u32,
  group: u32,
  cluster: u32,
  material: u32,
  generation: u32,
  flags: u32,
  bounds_min: vec3f,
  bounds_max: vec3f,
  cone: u32,
  topology: u32,
  position_origin: vec3i,
  position_step: i32,
}
fn resident_cluster_read(heap: ptr<storage, array<u32>, read>, slot: u32) -> ResidentCluster {
  let at = slot * RESIDENT_CLUSTER_WORDS;
  return ResidentCluster(
    (*heap)[at], (*heap)[at + 1u], (*heap)[at + 2u], (*heap)[at + 3u], (*heap)[at + 4u],
    (*heap)[at + 5u], (*heap)[at + 6u], (*heap)[at + 7u], (*heap)[at + 8u], (*heap)[at + 9u],
    (*heap)[at + 10u], (*heap)[at + 11u],
    bitcast<vec3f>(vec3u((*heap)[at + 12u], (*heap)[at + 13u], (*heap)[at + 14u])),
    bitcast<vec3f>(vec3u((*heap)[at + 15u], (*heap)[at + 16u], (*heap)[at + 17u])),
    (*heap)[at + 18u], (*heap)[at + 19u],
    bitcast<vec3i>(vec3u((*heap)[at + 20u], (*heap)[at + 21u], (*heap)[at + 22u])),
    bitcast<i32>((*heap)[at + 23u])
  );
}
`;

/** Device-independent packed format: mask in bits0..5, sign encoding6..7.
 * Vertex block is Geometry ABI V5 (quantized u16 positions + origin/step words);
 * stream offsets are derived from mask/sign exactly as geometryVertexFormatV5. */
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
  triangleCount: number
): number {
  if (
    vertexCount < 3 ||
    triangleCount < 1 ||
    triangleCount > 512 ||
    positions.length < vertexCount * 3 ||
    triangles.length < triangleCount * 3
  ) {
    return 0;
  }
  const yBase = vertexCount;
  const zBase = vertexCount * 2;
  let validTriangles = 0;
  for (let i = 0; i < triangleCount; i++) {
    const tri = i * 3;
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
