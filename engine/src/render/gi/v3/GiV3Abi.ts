/** Internal GI world ABI (scheme S). No production owner is switched by this module.
 * CPU and WGSL layouts below are the single source of truth for the world store,
 * its trace consumers and the world lighting update. */
export const GI_V3_ABI = Object.freeze({
  version: 2,
  brickEdge: 8,
  voxelsPerBrick: 512,
  workgroupSize: 128
});

/** Residency row / source catalog record ABI (GI world V4). Row state 0 pending,
 * 1 known empty, 2 sources ready; rows are addressed by ring index. */
export const GI_V3_WORLD_ABI = Object.freeze({
  brickBytes: 64,
  rowBytes: 32,
  clusterBytes: 64,
  assetCoverageBytes: 48,
  referenceBytes: 16,
  row: Object.freeze({
    flags: 0,
    count: 4,
    offset: 8,
    state: 12,
    slot: 16,
    generation: 20,
    dirty: 24,
    reserved: 28
  }),
  state: Object.freeze({ pending: 0, knownEmpty: 1, sourcesReady: 2 }),
  flags: Object.freeze({
    missingProduct: 1,
    deformation: 2,
    material: 4,
    transparent: 8,
    missingCoverage: 16,
    countOverflow: 32,
    invalidTransform: 64
  })
});

/**
 * Persistent world store (one per GiWorld device epoch).
 *
 * `bricks` buffer, u32 words:
 *   [lookupBase, +ringCount*4)        toroidal lookup, one vec4u per ring index
 *   [chunkOwnerBase, +chunkCapacity)  owner slot | ordinal << 16, or invalid
 *   [slotBase, +brickCapacity*160)    per physical slot: header 16, occupancy 16, r8 distance 128
 *
 * `voxels` buffer, u32 words, `voxelWords(faces)` per compact occupied voxel:
 *   0 albedo sqrt-RGB8 + coverage8, 1 emissive RGB9E5, 2 normal 15+15 + two-sided + partial,
 *   3 epoch16 | samples16, 4 f16 mean luminance | f16 variance, 5 updated serial,
 *   6 shape (V4 stage 2: plane offset unorm8 in [-1, 1] voxels, bit 8 planar),
 *   7.. incident irradiance / pi per stored face, RGB9E5 (performance 3, quality 6).
 * Coverage is the blocking probability of the voxel: geometric (triangle area in the
 * cell against the winner plane's section, or twice the area for a box cell) times
 * the MASK alpha-tested fraction. A planar voxel blocks only rays that cross its plane.
 *
 * `cache` buffer (V4 stage 2), `cacheWords` per ring row (lookup index): brick radiance
 * cache of incident radiance at the brick, f32: L1 SH (c00, c1 x, c1 y, c1 z; RGB each)
 * in words 0..11, sky visibility in 12, u32 resolved frames in 13, key hash of
 * (coord, level) in 14. `cacheAccumulate`: per row `cacheAccumulateWords` atomic words
 * of the current frame's samples: 12 SH and the sky as i32 fixed point (x
 * cacheFixedScale; SH relative to the row's scale, sky absolute), sample tickets in 13,
 * the frame's peak sample magnitude in 14 (f32 bits, atomicMax) and the scale samples
 * use in 15 (f32 bits; twice the previous sampled frame's peak, 0 until one exists).
 * The next world lighting frame resolves and clears them. Relative fixed point keeps
 * physical radiance (Sponza D ~1e-4) as precise as unit radiance.
 */
export const GI_WORLD_STORE_ABI = Object.freeze({
  chunkVoxels: 64,
  maximumChunksPerBrick: 8,
  lookupWords: 4,
  slotWords: 160,
  slot: Object.freeze({
    key: 0,
    generation: 4,
    state: 5,
    count: 6,
    flags: 7,
    chunks: 8,
    occupancy: 16,
    distance: 32
  }),
  slotState: Object.freeze({ invalid: 0, built: 1, rejected: 2, building: 3 }),
  /** pending: inside the window, not built yet (traces continue one level coarser). */
  lookupStatus: Object.freeze({ outside: 0, empty: 1, surface: 2, pending: 3 }),
  voxel: Object.freeze({
    material: 0,
    emissive: 1,
    normal: 2,
    history: 3,
    statistics: 4,
    updated: 5,
    shape: 6,
    faces: 7
  }),
  /** Shape word: planar flag + 8-bit plane offset; a box voxel keeps its empty 2x2x2
   * sub-cells in the low 8 bits instead (bit x + 2y + 4z; 0 = all occupied). */
  shape: Object.freeze({ planar: 256, subcellEmpty: 255 }),
  distanceFar: 255,
  cacheWords: 16,
  cacheAccumulateWords: 16,
  cacheFixedScale: 1048576,
  /** Samples one row accepts per frame (bounds the fixed-point sums). */
  cacheMaxSamples: 256,
  /** Store control (atomic) header words; queues follow at `controlHeaderWords`. */
  controlHeaderWords: 32,
  control: Object.freeze({
    fault: 0,
    freeChunks: 1,
    coldHead: 2,
    coldTail: 3,
    visibleHead: 4,
    visibleTail: 5,
    ageCursor: 6,
    rejectedBricks: 7,
    coldDropped: 8,
    visibleDropped: 9,
    liveVoxels: 10,
    builtBricks: 11,
    initialized: 16,
    updated: 17,
    exhaustedSamples: 18,
    hitSamples: 19,
    missSamples: 20,
    faultUpdates: 21,
    gatherRays: 22,
    scheduled: 23
  }),
  fault: Object.freeze({
    nonFinite: 1,
    textureMissing: 2,
    triangleDecode: 4,
    referenceRange: 8,
    clusterSize: 16,
    staleAssignment: 32
  }),
  /** Build list entry: row, slot, generation, flags, key xyz, level, M1 dirty, digest, reserved x2. */
  buildEntryWords: 12,
  buildScratchHeaderWords: 16,
  /** Cross-frame build state in the scratch header (GI world V4): phase (0 idle,
   * 1 a batch in flight), its entry count, the next frame's reference window, the
   * windows the batch needs, and this frame's window. */
  buildHeader: Object.freeze({ phase: 0, count: 1, nextRound: 2, rounds: 3, round: 4 }),
  /** Per queued brick scratch: winner, coverage flags and fixed-point triangle area per cell. */
  buildCellWords: 3,
  /** Fixed-point scale of the per-cell triangle area (voxel units squared). */
  buildAreaScale: 4096,
  workItemWords: 4,
  /** exhausted: the step limit ran out (callers read the brick radiance cache). */
  traceStatus: Object.freeze({ miss: 0, hit: 1, exhausted: 2 })
});

export function giWorldVoxelWords(faces: 3 | 6): number {
  return GI_WORLD_STORE_ABI.voxel.faces + faces;
}

const STORE = GI_WORLD_STORE_ABI;

/** Shared WGSL declarations and codecs for every world store producer/consumer. */
export const GI_WORLD_STORE_WGSL = /* wgsl */ `
const GI_INVALID: u32 = 0xffffffffu;
const GI_CHUNK_VOXELS: u32 = ${STORE.chunkVoxels}u;
const GI_SLOT_WORDS: u32 = ${STORE.slotWords}u;
const GI_SLOT_KEY: u32 = ${STORE.slot.key}u;
const GI_SLOT_GENERATION: u32 = ${STORE.slot.generation}u;
const GI_SLOT_STATE: u32 = ${STORE.slot.state}u;
const GI_SLOT_COUNT: u32 = ${STORE.slot.count}u;
const GI_SLOT_FLAGS: u32 = ${STORE.slot.flags}u;
const GI_SLOT_CHUNKS: u32 = ${STORE.slot.chunks}u;
const GI_SLOT_OCCUPANCY: u32 = ${STORE.slot.occupancy}u;
const GI_SLOT_DISTANCE: u32 = ${STORE.slot.distance}u;
const GI_SLOT_INVALID: u32 = ${STORE.slotState.invalid}u;
const GI_SLOT_BUILT: u32 = ${STORE.slotState.built}u;
const GI_SLOT_REJECTED: u32 = ${STORE.slotState.rejected}u;
const GI_SLOT_BUILDING: u32 = ${STORE.slotState.building}u;
const GI_LOOKUP_OUTSIDE: u32 = ${STORE.lookupStatus.outside}u;
const GI_LOOKUP_EMPTY: u32 = ${STORE.lookupStatus.empty}u;
const GI_LOOKUP_SURFACE: u32 = ${STORE.lookupStatus.surface}u;
const GI_LOOKUP_PENDING: u32 = ${STORE.lookupStatus.pending}u;
const GI_VOXEL_MATERIAL: u32 = ${STORE.voxel.material}u;
const GI_VOXEL_EMISSIVE: u32 = ${STORE.voxel.emissive}u;
const GI_VOXEL_NORMAL: u32 = ${STORE.voxel.normal}u;
const GI_VOXEL_HISTORY: u32 = ${STORE.voxel.history}u;
const GI_VOXEL_STATISTICS: u32 = ${STORE.voxel.statistics}u;
const GI_VOXEL_UPDATED: u32 = ${STORE.voxel.updated}u;
const GI_VOXEL_SHAPE: u32 = ${STORE.voxel.shape}u;
const GI_SHAPE_PLANAR: u32 = ${STORE.shape.planar}u;
const GI_SHAPE_SUBCELL_EMPTY: u32 = ${STORE.shape.subcellEmpty}u;
const GI_VOXEL_FACES: u32 = ${STORE.voxel.faces}u;
const GI_DISTANCE_FAR: u32 = ${STORE.distanceFar}u;
const GI_CACHE_WORDS: u32 = ${STORE.cacheWords}u;
const GI_CACHE_ACCUMULATE_WORDS: u32 = ${STORE.cacheAccumulateWords}u;
const GI_CACHE_FIXED: f32 = ${STORE.cacheFixedScale}.0;
const GI_CACHE_MAX_SAMPLES: u32 = ${STORE.cacheMaxSamples}u;
const GI_TRACE_MISS: u32 = ${STORE.traceStatus.miss}u;
const GI_TRACE_HIT: u32 = ${STORE.traceStatus.hit}u;
const GI_TRACE_EXHAUSTED: u32 = ${STORE.traceStatus.exhausted}u;
const GI_CONTROL_HEADER_WORDS: u32 = ${STORE.controlHeaderWords}u;
const GI_CONTROL_FAULT: u32 = ${STORE.control.fault}u;
const GI_CONTROL_FREE_CHUNKS: u32 = ${STORE.control.freeChunks}u;
const GI_CONTROL_COLD_HEAD: u32 = ${STORE.control.coldHead}u;
const GI_CONTROL_COLD_TAIL: u32 = ${STORE.control.coldTail}u;
const GI_CONTROL_VISIBLE_HEAD: u32 = ${STORE.control.visibleHead}u;
const GI_CONTROL_VISIBLE_TAIL: u32 = ${STORE.control.visibleTail}u;
const GI_CONTROL_AGE_CURSOR: u32 = ${STORE.control.ageCursor}u;
const GI_CONTROL_REJECTED: u32 = ${STORE.control.rejectedBricks}u;
const GI_CONTROL_COLD_DROPPED: u32 = ${STORE.control.coldDropped}u;
const GI_CONTROL_VISIBLE_DROPPED: u32 = ${STORE.control.visibleDropped}u;
const GI_CONTROL_LIVE_VOXELS: u32 = ${STORE.control.liveVoxels}u;
const GI_CONTROL_BUILT_BRICKS: u32 = ${STORE.control.builtBricks}u;
const GI_CONTROL_INITIALIZED: u32 = ${STORE.control.initialized}u;
const GI_CONTROL_UPDATED: u32 = ${STORE.control.updated}u;
const GI_CONTROL_EXHAUSTED: u32 = ${STORE.control.exhaustedSamples}u;
const GI_CONTROL_HITS: u32 = ${STORE.control.hitSamples}u;
const GI_CONTROL_MISSES: u32 = ${STORE.control.missSamples}u;
const GI_CONTROL_FAULT_UPDATES: u32 = ${STORE.control.faultUpdates}u;
const GI_CONTROL_GATHER_RAYS: u32 = ${STORE.control.gatherRays}u;
const GI_CONTROL_SCHEDULED: u32 = ${STORE.control.scheduled}u;

struct GiWorldParams {
  offsets: vec4u,      // lookup word base, chunk owner word base, slot word base, ring count
  capacity: vec4u,    // brick capacity, chunk capacity, voxel stride words, stored face count
  grid: vec4u,        // levels, logical bricks per axis, trace step limit, frame serial
  scale: vec4f,       // base voxel size, radiance scale, reserved, reserved
  queues: vec4u,      // cold queue word base, cold capacity, visible queue word base, visible capacity
}

fn gi_finite3(value: vec3f) -> bool {
  return all((bitcast<vec3u>(value) & vec3u(0x7f800000u)) != vec3u(0x7f800000u));
}

// Shared-exponent RGB9E5 (D3D/Vulkan definition), saturating at 65408 and
// flushing values below 2^-24. NaN and negative inputs encode zero.
fn gi_rgb9e5_pack(value: vec3f) -> u32 {
  let clamped = clamp(select(vec3f(0.0), value, value == value), vec3f(0.0), vec3f(65408.0));
  let maximum = max(max(clamped.x, clamped.y), clamped.z);
  if (!(maximum > 0.0000000596)) {
    return 0u;
  }
  var exponent = max(-16, i32(floor(log2(maximum)))) + 16;
  var denominator = exp2(f32(exponent - 24));
  if (u32(floor(maximum / denominator + 0.5)) >= 512u) {
    exponent = exponent + 1;
    denominator = denominator * 2.0;
  }
  let mantissa = min(vec3u(floor(clamped / denominator + vec3f(0.5))), vec3u(511u));
  return mantissa.x | (mantissa.y << 9u) | (mantissa.z << 18u) | (u32(exponent) << 27u);
}

fn gi_rgb9e5_unpack(word: u32) -> vec3f {
  let scale = exp2(f32(i32(word >> 27u) - 24));
  return vec3f(f32(word & 511u), f32((word >> 9u) & 511u), f32((word >> 18u) & 511u)) * scale;
}

// sqrt-encoded albedo keeps dark reflectance precision in 8 bits.
fn gi_albedo_pack(albedo: vec3f, coverage: f32) -> u32 {
  let encoded = vec4f(sqrt(clamp(albedo, vec3f(0.0), vec3f(1.0))), clamp(coverage, 0.0, 1.0));
  return pack4x8unorm(encoded);
}

fn gi_albedo_unpack(word: u32) -> vec4f {
  let encoded = unpack4x8unorm(word);
  return vec4f(encoded.rgb * encoded.rgb, encoded.a);
}

// Octahedral normal, 15 bits per axis; bit 30 two-sided, bit 31 partial coverage.
fn gi_normal_pack(normal: vec3f, two_sided: bool, masked: bool) -> u32 {
  var p = normal.xy / max(abs(normal.x) + abs(normal.y) + abs(normal.z), 1e-20);
  if (normal.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  let quantized = vec2u(clamp(p * 0.5 + vec2f(0.5), vec2f(0.0), vec2f(1.0)) * 32767.0 + vec2f(0.5));
  return quantized.x | (quantized.y << 15u) | select(0u, 1u << 30u, two_sided) | select(0u, 1u << 31u, masked);
}

fn gi_normal_unpack(word: u32) -> vec3f {
  let p = vec2f(f32(word & 32767u), f32((word >> 15u) & 32767u)) / 32767.0 * 2.0 - vec2f(1.0);
  var n = vec3f(p, 1.0 - abs(p.x) - abs(p.y));
  if (n.z < 0.0) {
    n = vec3f((vec2f(1.0) - abs(n.yx)) * select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0)), n.z);
  }
  return normalize(n);
}

fn gi_normal_two_sided(word: u32) -> bool {
  return (word & (1u << 30u)) != 0u;
}

// Solstice 7f12a9e7 (MIT, gi_voxel-LICENSE.txt): math.wgsl PCG hash.
fn gi_pcg(value: u32) -> u32 {
  let state = value * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn gi_unit_random(value: u32) -> f32 {
  return f32(gi_pcg(value) >> 8u) / 16777216.0;
}
`;
