/** Internal GI world ABI (P2, mesh SDF world). CPU and WGSL layouts below are the
 * single source of truth for the composed clipmap, its trace consumers and the brick
 * radiance cache. */
export const GI_WORLD_ABI = Object.freeze({
  version: 3,
  brickEdge: 8,
  voxelsPerBrick: 512
});

/**
 * GI world store (one per GiWorld device epoch), addressed by ring row: row r of
 * level k is giRingIndex(k, brick coordinate) (GiClipmapWindowPlan), 12^3 rows per
 * level by default; voxel v of the window is (wrap(brick) x 8 + v mod 8) on each axis.
 *
 * `field`: f32 per voxel, level-major, (x + D (y + D z)) with D = 8 x bricks per
 *   axis: a lower bound of the world distance (m) from the voxel centre to the
 *   nearest SDF surface, composed from the mesh SDF (gi_sdf_compose).
 * `rows`: vec4u per ring row: the brick coordinate xyz (i32 bits) whose voxels the
 *   row's field holds, and its state (0 never composed, 1 composed). A row whose key
 *   is not the brick the window holds there is pending: traces answer it one level
 *   coarser.
 * `cache`: `cacheWords` per ring row: brick radiance cache of incident radiance at the
 *   brick, f32: L1 SH (c00, c1 x, c1 y, c1 z; RGB each) in words 0..11, sky
 *   visibility in 12, u32 resolved frames in 13, key hash of (coord, level) in 14.
 * `cacheAccumulate`: per row `cacheAccumulateWords` atomic words of the current
 *   frame's samples: 12 SH and the sky as i32 fixed point (x cacheFixedScale; SH
 *   relative to the row's scale, sky absolute), sample tickets in 13, the frame's
 *   peak sample magnitude in 14 (f32 bits, atomicMax) and the scale samples use in 15
 *   (f32 bits; twice the previous sampled frame's peak, 0 until one exists). The next
 *   frame's cache_resolve folds and clears them. Relative fixed point keeps physical
 *   radiance (Sponza D ~1e-4) as precise as unit radiance.
 */
export const GI_WORLD_STORE_ABI = Object.freeze({
  rowWords: 4,
  rowState: Object.freeze({ none: 0, composed: 1 }),
  cacheWords: 16,
  cacheAccumulateWords: 16,
  cacheFixedScale: 1048576,
  /** Samples one row accepts per frame (bounds the fixed-point sums). */
  cacheMaxSamples: 256,
  /** Compose list entry: ring row, reserved x3. */
  composeEntryWords: 4,
  /** exhausted: the step limit ran out (callers read the brick radiance cache). */
  traceStatus: Object.freeze({ miss: 0, hit: 1, exhausted: 2 }),
  /** Uniform GiWorldParams bytes (16 level origins). */
  paramsBytes: 64 + 16 * 16,
  maxLevels: 16
});

const STORE = GI_WORLD_STORE_ABI;

/** Shared WGSL declarations and codecs for every world store producer/consumer. */
export const GI_WORLD_STORE_WGSL = /* wgsl */ `
const GI_INVALID: u32 = 0xffffffffu;
const GI_ROW_COMPOSED: u32 = ${STORE.rowState.composed}u;
const GI_CACHE_WORDS: u32 = ${STORE.cacheWords}u;
const GI_CACHE_ACCUMULATE_WORDS: u32 = ${STORE.cacheAccumulateWords}u;
const GI_CACHE_FIXED: f32 = ${STORE.cacheFixedScale}.0;
const GI_CACHE_MAX_SAMPLES: u32 = ${STORE.cacheMaxSamples}u;
const GI_TRACE_MISS: u32 = ${STORE.traceStatus.miss}u;
const GI_TRACE_HIT: u32 = ${STORE.traceStatus.hit}u;
const GI_TRACE_EXHAUSTED: u32 = ${STORE.traceStatus.exhausted}u;

struct GiWorldParams {
  grid: vec4u,        // levels, bricks per axis, trace step limit, frame serial
  scale: vec4f,       // base voxel size, radiance scale, reserved, reserved
  counts: vec4u,      // ring rows, voxels per level, reserved, reserved
  reserved: vec4u,
  origins: array<vec4i, ${STORE.maxLevels}>,  // window origin (brick coordinate) per level
}

fn gi_finite3(value: vec3f) -> bool {
  return all((bitcast<vec3u>(value) & vec3u(0x7f800000u)) != vec3u(0x7f800000u));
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

/** CPU encoding of GiWorldParams. */
export function encodeGiWorldParams(input: {
  readonly levels: number;
  readonly bricksPerAxis: number;
  readonly traceSteps: number;
  readonly serial: number;
  readonly baseVoxelSize: number;
  readonly radianceScale: number;
  readonly origins: readonly (readonly [number, number, number])[];
}): ArrayBuffer {
  if (input.origins.length !== input.levels || input.levels > STORE.maxLevels)
    throw new RangeError("GI world parameters need one origin per level");
  const bytes = new ArrayBuffer(STORE.paramsBytes);
  const u = new Uint32Array(bytes);
  const f = new Float32Array(bytes);
  const i = new Int32Array(bytes);
  const dimension = input.bricksPerAxis * 8;
  u.set([input.levels, input.bricksPerAxis, input.traceSteps, input.serial >>> 0], 0);
  f.set([input.baseVoxelSize, input.radianceScale, 0, 0], 4);
  u.set([input.levels * input.bricksPerAxis ** 3, dimension ** 3, 0, 0], 8);
  input.origins.forEach((origin, level) => i.set([origin[0], origin[1], origin[2], 0], 16 + level * 4));
  return bytes;
}
