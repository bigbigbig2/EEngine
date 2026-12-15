import { screenSpaceReflectionRate, type ScreenSpaceReflectionResolution } from "./ScreenSpaceReflectionsSettings.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../../shaders/deferred_surface_read.js";

export type SssrProfile = "off" | "base" | "base-coat";
export type SssrLobeCount = 1 | 2;
export type SssrDiagnosticMode =
  "hit-confidence" | "history-acceptance" | "sampling" | "reprojection-reason" | "endpoint-length";
export type SssrSignalCaptureMode = "raw" | "reprojected";

export function isSssrProfile(profile: SssrProfile | undefined): boolean {
  return profile === "base" || profile === "base-coat";
}

/** Uniform frame buffer: 6 vec4 headers (96 B) + 9 mat4x4f (576 B) = 672 B (adds view_projection for off-axis fog). */
export const SSSR_UNIFORM_BYTES = 672;
/** Compact 16 B work surface shared with Pass 2B:
 *  pixel (u32), z (f32), packed_normal (u32 oct16), packed_meta (u32: f16 alpha | lobe | motion_valid | eligible | traced | tag). */
export const SSSR_WORK_SURFACE_BYTES = 16;
/** Compact 8 B decoupled geometry hit record (`vec2u`) written by `Refl/TraceGeometry` and consumed by `Refl/ShadeHits`. */
export const REFL_HIT_RECORD_BYTES = 8;
/** Number of direction-roughness-depth ray-coherence bins (`16` octant × `2` depth × `2` roughness). */
export const REFL_BIN_COUNT = 64;
/** Hit kind tags packed in `ReflHitRecord.w1[0..2]`. */
export const REFL_HIT_KIND = Object.freeze({
  missOct: 0,
  screenHiz: 1,
  cwbvh8Tri: 2,
  worldSdf: 3,
  skyEscape: 4
} as const);
/** Legacy mirror item size constant preserved for unit contract helpers. */
export const SSSR_MIRROR_ITEM_BYTES = 32;
export const SSSR_MIRROR_QUEUE_MAX = 4096;

/** Dynamic world-miss queue capacity (covers full work-pixel count with zero truncation). */
export function sssrMirrorQueueCapacity(tiles: number): number {
  return Math.min(Math.max(SSSR_MIRROR_QUEUE_MAX, Math.floor(tiles * 10.5)), 85680);
}
/** Counters + 64-bin histogram/offsets/cursors:
 *  [0]=activeTiles, [1]=cwbvhMissCount, [2]=sdfMissCount, [3]=secTileCount,
 *  [4..67]=binHist[64], [68]=totalTraceRays, [72..135]=binOffsets[64], [136..199]=binCursors[64] -> 208 u32 = 832 B. */
export const SSSR_COUNT_BYTES = 832;
export const SSSR_TRACE_ARGS_BYTES = 16;
/** Indirect dispatch offsets inside `ReflIndirectWork` (112 B = 7 × vec4u):
 *  0: cwbvh_args, 16: sdf_args, 32: denoise_args, 48: trace_args, 64: scatter_args, 80: world_shade_args,
 *  96: hitlight_args (`@workgroup_size(32)` for single-chunk exact CWBVH-8 Hit Lighting). */
export const REFL_CWBVH_ARGS_OFFSET = 0;
export const REFL_SDF_ARGS_OFFSET = 16;
export const SSSR_SPARSE_DENOISE_ARGS_OFFSET = 32;
export const SSSR_TRACE_RAYS_ARGS_OFFSET = 48;
export const REFL_SCATTER_ARGS_OFFSET = 64;
export const REFL_WORLD_SHADE_ARGS_OFFSET = 80;
export const REFL_HITLIGHT_ARGS_OFFSET = 96;
export const SSSR_INDIRECT_ARGS_BYTES = 112;
/** Exact CWBVH-8 Hit Lighting single-chunk cap ABI (reuses GiSceneMaterials with 0 extra material PSOs and 0 empty chunk loops). */
export const REFL_HIT_LIGHT_MAX_HITS = 98304;
export const REFL_CWBVH_GEO_MAT_BYTES = 16;
export const REFL_CWBVH_SHADED_BYTES = 32;
export const SSSR_MAX_DEPTH_MIPS = 7;
export const SSSR_NOISE_BYTES = 819200;
export const SSSR_SOURCE_REVISION = "c6efa6bf7f2027b3ec94f28578bb5965eabb9e55";

export const SSSR_INDIRECT_LAYOUT_WGSL = /* wgsl */ `
struct SssrIndirectWork {
  cwbvh_args: vec4u,
  sdf_args: vec4u,
  denoise_args: vec4u,
  trace_args: vec4u,
  scatter_args: vec4u,
  world_shade_args: vec4u,
  hitlight_args: vec4u,
}
`;

export interface HybridReflectionsSecondaryLayout {
  readonly maxSecondaryTiles: number;
  readonly mapOffsetWords: number;
  readonly poolOffsetWords: number;
  readonly skyOffsetWords: number;
  readonly totalBytes: number;
}

/** Computes exact packed layout of `refl_secondary_base: array<u32>`:
 *  - `[0..3]`: header `(work_w, work_h, tiles_x, max_sec_tiles)`
 *  - `[4..4+tiles-1]`: `secondary_tile_map[tile_idx]` (`0xffffffffu` when absent, else `0..maxSecTiles-1`)
 *  - `[poolOffsetWords .. skyOffsetWords-1]`: sparse dual-sharp base radiance pool (`64 px/tile × 2 u32/px` f16x4)
 *  - `[skyOffsetWords .. end]`: 4-px packed `u8` `sky_frac` per work pixel (`term_env_spec` vs `term_gi_spec` split). */
export function planHybridReflectionsSecondaryLayout(
  tiles: number,
  workWidth: number,
  workHeight: number
): HybridReflectionsSecondaryLayout {
  const safeTiles = Math.max(1, tiles);
  const maxSecondaryTiles = Math.min(Math.max(32, Math.ceil(safeTiles / 12)), safeTiles);
  const mapOffsetWords = 4;
  const poolOffsetWords = mapOffsetWords + safeTiles;
  const skyOffsetWords = poolOffsetWords + maxSecondaryTiles * 128;
  const skyRowWords = Math.max(1, Math.ceil(Math.max(1, workWidth) / 4));
  const skyWords = Math.max(1, skyRowWords * Math.max(1, workHeight));
  const totalBytes = (skyOffsetWords + skyWords) * 4;
  return Object.freeze({
    maxSecondaryTiles,
    mapOffsetWords,
    poolOffsetWords,
    skyOffsetWords,
    totalBytes
  });
}

export const REFL_SECONDARY_POOL_WGSL = /* wgsl */ `
fn refl_secondary_read_base(
  buf: ptr<storage, array<u32>, read>,
  work_coord: vec2u
) -> vec4f {
  let work_w = (*buf)[0];
  let work_h = (*buf)[1];
  let tiles_x = (*buf)[2];
  let max_sec = (*buf)[3];
  if (work_w == 0u || work_h == 0u || max_sec == 0u) {
    return vec4f(0.0);
  }
  let c = min(work_coord, vec2u(work_w - 1u, work_h - 1u));
  let tile_xy = c >> vec2u(3u);
  let tile_idx = tile_xy.y * tiles_x + tile_xy.x;
  let tiles_y = (work_h + 7u) >> 3u;
  let tiles_total = tiles_x * tiles_y;
  let slot = (*buf)[4u + tile_idx];
  if (slot >= max_sec) {
    return vec4f(0.0);
  }
  let local_idx = (c.y & 7u) * 8u + (c.x & 7u);
  let base_word = 4u + tiles_total + slot * 128u + local_idx * 2u;
  let rg = unpack2x16float((*buf)[base_word]);
  let ba = unpack2x16float((*buf)[base_word + 1u]);
  return vec4f(rg.x, rg.y, ba.x, ba.y);
}

fn refl_secondary_read_sky_frac(
  buf: ptr<storage, array<u32>, read>,
  work_coord: vec2u
) -> f32 {
  let work_w = (*buf)[0];
  let work_h = (*buf)[1];
  let tiles_x = (*buf)[2];
  let max_sec = (*buf)[3];
  if (work_w == 0u || work_h == 0u) {
    return 0.0;
  }
  let c = min(work_coord, vec2u(work_w - 1u, work_h - 1u));
  let tiles_y = (work_h + 7u) >> 3u;
  let tiles_total = max(tiles_x * tiles_y, 1u);
  let sky_offset = 4u + tiles_total + max_sec * 128u;
  let sky_row_words = (work_w + 3u) >> 2u;
  let packed = (*buf)[sky_offset + c.y * sky_row_words + (c.x >> 2u)];
  let shift = (c.x & 3u) * 8u;
  return f32((packed >> shift) & 0xffu) * (1.0 / 255.0);
}
`;

export const SSSR_ROUGHNESS_ROUTING_WGSL = /* wgsl */ `
fn sssr_roughness_weight(alpha: f32, maximum_alpha: f32) -> f32 {
  return 1.0 - smoothstep(maximum_alpha * (81.0 / 121.0), maximum_alpha, alpha);
}
`;

/** Compact 16 B unified single-lobe work surface shared by Refl/Trace, Refl/Denoise, and Pass 2B composite. */
export const SSSR_WORK_SURFACE_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}

struct SssrWorkSurface {
  pixel: u32,
  z: f32,
  packed_normal: u32,
  packed_meta: u32,
}

fn sssr_pack_work_meta_tagged(
  alpha: f32,
  lobe: u32,
  motion_valid: bool,
  eligible: bool,
  traced: bool,
  frame_tag: u32
) -> u32 {
  let a16 = pack2x16float(vec2f(clamp(alpha, 0.0, 1.0), 0.0)) & 0xffffu;
  return a16 |
    ((lobe & 1u) << 16u) |
    select(0u, 0x20000u, motion_valid) |
    select(0u, 0x40000u, eligible) |
    select(0u, 0x80000u, traced) |
    ((frame_tag & 0xfffu) << 20u);
}

fn sssr_pack_work_meta_traced(alpha: f32, lobe: u32, motion_valid: bool, eligible: bool, traced: bool) -> u32 {
  return sssr_pack_work_meta_tagged(alpha, lobe, motion_valid, eligible, traced, 0u);
}

fn sssr_pack_work_meta(alpha: f32, lobe: u32, motion_valid: bool, eligible: bool) -> u32 {
  return sssr_pack_work_meta_tagged(alpha, lobe, motion_valid, eligible, true, 0u);
}

fn sssr_work_eligible(surface: SssrWorkSurface) -> bool {
  return (surface.packed_meta & 0x40000u) != 0u;
}

fn sssr_work_eligible_tagged(surface: SssrWorkSurface, expected_tag: u32) -> bool {
  return (surface.packed_meta & 0x40000u) != 0u &&
    (expected_tag == 0u || ((surface.packed_meta >> 20u) == expected_tag));
}

fn sssr_work_traced(surface: SssrWorkSurface) -> bool {
  return (surface.packed_meta & 0x80000u) != 0u;
}

fn sssr_work_lobe(surface: SssrWorkSurface) -> u32 {
  return (surface.packed_meta >> 16u) & 1u;
}

fn sssr_work_motion_valid(surface: SssrWorkSurface) -> bool {
  return (surface.packed_meta & 0x20000u) != 0u;
}

fn sssr_work_alpha(surface: SssrWorkSurface) -> f32 {
  return unpack2x16float(surface.packed_meta & 0xffffu).x;
}

fn sssr_work_normal(surface: SssrWorkSurface) -> vec3f {
  return deferred_oct_decode(unpack2x16snorm(surface.packed_normal));
}
`;

export const SSSR_MIRROR_ITEM_WGSL = /* wgsl */ `
struct SssrMirrorItem {
  origin: vec3f,
  packed_tile: u32,
  direction: vec3f,
  mask_alpha: u32,
}
`;

export interface SssrMemorySettings {
  readonly maxBytes?: number;
  readonly ownerMaxBytes?: number;
}

export function resolveSssrMemorySettings(input: SssrMemorySettings = {}): Required<SssrMemorySettings> {
  const maxBytes = input.maxBytes ?? 384 * 1024 * 1024;
  const ownerMaxBytes = input.ownerMaxBytes ?? 768 * 1024 * 1024;
  if (
    ![maxBytes, ownerMaxBytes].every((value) => Number.isSafeInteger(value) && value > 0) ||
    ownerMaxBytes < maxBytes
  ) {
    throw new RangeError("SSSR memory ceilings must be positive safe integers, owner >= active");
  }
  return Object.freeze({ maxBytes, ownerMaxBytes });
}

export interface SssrCapacity {
  readonly lobeCount: 1;
  readonly width: number;
  readonly height: number;
  readonly pixels: number;
  readonly workWidth: number;
  readonly workHeight: number;
  readonly workPixels: number;
  readonly rate: 1 | 2 | 4;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tiles: number;
  readonly mirrorQueueCapacity: number;
  readonly rayQueueCapacity: number;
  readonly secondaryLayout: HybridReflectionsSecondaryLayout;
  readonly mipCount: number;
  readonly depthBytes: number;
  readonly receiverBytes: number;
  readonly rayBytes: number;
  readonly activeBytes: number;
  readonly ownedBytes: number;
}

export type HybridReflectionsProfile = SssrProfile;
export type HybridReflectionsLobeCount = SssrLobeCount;
export type HybridReflectionsDiagnosticMode = SssrDiagnosticMode;
export type HybridReflectionsSignalCaptureMode = SssrSignalCaptureMode;
export type HybridReflectionsMemorySettings = SssrMemorySettings;
export type HybridReflectionsCapacity = SssrCapacity;

export function planSssrCapacity(
  width: number,
  height: number,
  limits: Pick<
    GPUSupportedLimits,
    | "maxTextureDimension2D"
    | "maxTextureArrayLayers"
    | "maxBufferSize"
    | "maxStorageBufferBindingSize"
    | "maxUniformBufferBindingSize"
    | "maxComputeWorkgroupsPerDimension"
    | "maxStorageTexturesPerShaderStage"
    | "maxStorageBuffersPerShaderStage"
    | "maxSampledTexturesPerShaderStage"
    | "maxComputeWorkgroupStorageSize"
    | "maxComputeInvocationsPerWorkgroup"
    | "maxComputeWorkgroupSizeX"
    | "maxComputeWorkgroupSizeY"
  >,
  memory: SssrMemorySettings = {},
  debug = false,
  _lobeCount: SssrLobeCount = 1,
  signalCapture = false,
  reflectionResolution: ScreenSpaceReflectionResolution = "low-rate"
): SssrCapacity {
  if (
    ![width, height].every(
      (value) => Number.isSafeInteger(value) && value > 0 && value <= limits.maxTextureDimension2D
    )
  ) {
    throw new RangeError("SSSR viewport exceeds texture capacity");
  }
  const pixels = width * height;
  const rate = screenSpaceReflectionRate(reflectionResolution);
  const workWidth = Math.ceil(width / rate);
  const workHeight = Math.ceil(height / rate);
  const workPixels = workWidth * workHeight;
  const tilesX = Math.ceil(workWidth / 8);
  const tilesY = Math.ceil(workHeight / 8);
  const tiles = tilesX * tilesY;
  const secondaryLayout = planHybridReflectionsSecondaryLayout(tiles, workWidth, workHeight);
  const rayQueueCapacity = Math.max(1, workPixels + secondaryLayout.maxSecondaryTiles * 64);
  const mirrorQueueCapacity = rayQueueCapacity;
  const rayQueueBytes = rayQueueCapacity * (4 + REFL_HIT_RECORD_BYTES + 4);
  if (
    !Number.isSafeInteger(pixels) ||
    pixels > 0xffffffff ||
    Math.max(
      workPixels * SSSR_WORK_SURFACE_BYTES,
      rayQueueCapacity * REFL_HIT_RECORD_BYTES,
      secondaryLayout.totalBytes
    ) > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)
  ) {
    throw new RangeError("SSSR work surface exceeds storage binding capacity");
  }
  const groupLimit = limits.maxComputeWorkgroupsPerDimension;
  if (
    Math.ceil(width / 8) > groupLimit ||
    Math.ceil(height / 8) > groupLimit ||
    Math.ceil(rayQueueCapacity / 64) > groupLimit * groupLimit ||
    groupLimit < 16
  ) {
    throw new RangeError("SSSR dispatch exceeds two-dimensional capacity");
  }
  if (
    limits.maxStorageTexturesPerShaderStage < 4 ||
    limits.maxStorageBuffersPerShaderStage < 8 ||
    limits.maxSampledTexturesPerShaderStage < 12 ||
    limits.maxComputeWorkgroupStorageSize < 3584 ||
    limits.maxComputeInvocationsPerWorkgroup < 64 ||
    limits.maxComputeWorkgroupSizeX < 64 ||
    limits.maxComputeWorkgroupSizeY < 8 ||
    limits.maxUniformBufferBindingSize < SSSR_UNIFORM_BYTES ||
    limits.maxTextureDimension2D < 128
  ) {
    throw new RangeError(
      "Unified Reflections require four storage textures, eight storage buffers, twelve sampled textures and 3584 B shared memory"
    );
  }
  const mipCount = Math.min(SSSR_MAX_DEPTH_MIPS, Math.floor(Math.log2(Math.max(width, height))) + 1);
  // Card H/M7 HybridReflectionsRuntime decoupled 64-bin + R9/R4 + sparse dual-sharp clearcoat footprint:
  //   - 2 x history_radiance (rgba16float 8 B) = 16 B/workPx
  //   - 2 x history_statistics (rgba8unorm 4 B: sqrt(var), count/64, m1, sky_frac) = 8 B/workPx
  //   - 2 x work_surface (16 B) = 32 B/workPx
  //   - raw (rgba16float 8 B) + virtual_motion R9/R4 (rgba16float 8 B) = 16 B/workPx
  //   - ray_sort_aux (4 B: bin/hit_t + f16 kappa) + hit_inst_sky (4 B: 24b inst + 8b sky) = 8 B/workPx
  //   - sorted_rays (4 B) + hit_records (8 B) + world_miss_queue (4 B) = 16 B * rayQueueCapacity
  //   - secondary dual-sharp base pool + packed sky_frac (`secondaryLayout.totalBytes`)
  //   Total: ~49.8 MiB @ 1.0x 1080p half-res / ~22.4 MiB @ 0.67x half-res (strictly 0 B when off).
  const ownedBytes =
    80 * workPixels +
    rayQueueBytes +
    secondaryLayout.totalBytes +
    Math.max(1, tiles) * 4 +
    SSSR_NOISE_BYTES +
    SSSR_UNIFORM_BYTES +
    SSSR_COUNT_BYTES +
    SSSR_INDIRECT_ARGS_BYTES;
  const activeBytes =
    ownedBytes + (debug ? 4 * workPixels : 0) + (signalCapture ? 8 * workPixels : 0);
  if (activeBytes > resolveSssrMemorySettings(memory).maxBytes) {
    throw new RangeError("SSSR active working set exceeds its memory ceiling");
  }
  return Object.freeze({
    lobeCount: 1,
    width,
    height,
    pixels,
    workWidth,
    workHeight,
    workPixels,
    rate,
    tilesX,
    tilesY,
    tiles,
    mirrorQueueCapacity,
    rayQueueCapacity,
    secondaryLayout,
    mipCount,
    depthBytes: 0,
    receiverBytes: 0,
    rayBytes: rayQueueBytes,
    activeBytes,
    ownedBytes
  });
}

export const planHybridReflectionsCapacity = planSssrCapacity;
export const resolveHybridReflectionsMemorySettings = resolveSssrMemorySettings;
