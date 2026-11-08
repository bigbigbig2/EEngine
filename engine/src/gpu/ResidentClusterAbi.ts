/** G5 immutable resident-cluster address product. Raw words avoid vec3 padding.
 * Slot zero is invalid; the 24-bit visibility namespace reserves its last slot. */
export const RESIDENT_CLUSTER_WORDS = 20;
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
  sourceMap: 18,
  topology: 19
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
  source_map: u32,
  topology: u32,
}
fn resident_cluster_read(heap: ptr<storage, array<u32>, read>, slot: u32) -> ResidentCluster {
  let at = slot * RESIDENT_CLUSTER_WORDS;
  return ResidentCluster(
    (*heap)[at], (*heap)[at + 1u], (*heap)[at + 2u], (*heap)[at + 3u], (*heap)[at + 4u],
    (*heap)[at + 5u], (*heap)[at + 6u], (*heap)[at + 7u], (*heap)[at + 8u], (*heap)[at + 9u],
    (*heap)[at + 10u], (*heap)[at + 11u],
    bitcast<vec3f>(vec3u((*heap)[at + 12u], (*heap)[at + 13u], (*heap)[at + 14u])),
    bitcast<vec3f>(vec3u((*heap)[at + 15u], (*heap)[at + 16u], (*heap)[at + 17u])),
    (*heap)[at + 18u], (*heap)[at + 19u]
  );
}
`;

/** Device-independent packed format: mask in bits0..5, sign encoding6..7.
 * Positions are f32 SoA, normal oct16, optional streams in mask order. */
export function residentClusterFormat(mask: number, tangentSignEncoding: number): number {
  if ((mask & 3) !== 3 || (mask & ~63) !== 0 || tangentSignEncoding < 0 || tangentSignEncoding > 2) {
    throw new RangeError("Resident cluster format is invalid");
  }
  return mask | (tangentSignEncoding << 6);
}
