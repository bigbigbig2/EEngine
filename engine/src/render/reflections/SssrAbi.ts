import {giSourceHeightHitBytes} from "../../shaders/gi/gi_source_height_context.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { screenSpaceReflectionRate, type ScreenSpaceReflectionResolution } from "./ScreenSpaceReflectionsSettings.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../../shaders/deferred_surface_read.js";

export const REFL_TRACE_DIAGNOSTICS = Object.freeze({
  "revert.m4-history-nearest": 1 << 7,
  "revert.m4-fast-bilinear": 1 << 8,
  "revert.m4-primary-motion": 1 << 9,
  "revert.m4-secondary-motion": 1 << 10,
  "revert.m4-secondary-temporal": 1 << 11,
  "revert.m4-secondary-cone": 1 << 12,
  "revert.m4-secondary-producer": 1 << 13
});

export const REFL_COMPOSITE_DIAGNOSTICS = Object.freeze({
  "revert.m4-confidence-composite": 1 << 1,
  "revert.m4-secondary-consumer": 1 << 6,
  "revert.m4-clearcoat-overflow-fallback": 1 << 7,
  "revert.m4-secondary-bilinear": 1 << 8
});

const traceEntries = Object.entries(REFL_TRACE_DIAGNOSTICS) as [keyof typeof REFL_TRACE_DIAGNOSTICS, number][];
const compositeEntries = Object.entries(REFL_COMPOSITE_DIAGNOSTICS) as [keyof typeof REFL_COMPOSITE_DIAGNOSTICS, number][];

export function reflectionDiagnosticBits(domain: "trace" | "composite"): number {
  const entries = domain === "trace" ? traceEntries : compositeEntries;
  let mask = 0;
  for (const [id, bit] of entries) if (captureAmortizationOff(id)) mask |= bit;
  return mask;
}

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
/** Counters + 64-bin histogram/offsets/cursors for BOTH primary scatter AND post-Hi-Z miss compaction:
 *  [0]=activeTiles, [1]=cwbvhMissCount, [2]=sdfMissCount, [3]=secTileCount,
 *  [4..67]=binHist[64], [68]=totalTraceRays, [72..135]=binOffsets[64], [136..199]=binCursors[64],
 *  [200..263]=missBinHist[64], [264..327]=missBinOffsets[64], [328..391]=missBinCursors[64] -> 400 u32 = 1600 B. */
export const SSSR_COUNT_BYTES = 1636; // through actual ordinary coarse fallback count (408)
/** Actual current-chart estimate subset, disjoint from exact completion. */
export const REFL_PROVISIONAL_ESTIMATE_OFFSET=400*4;
/** Actual ordinary coarse query population, accepted scene-radiance hits, exact fallback. */
export const REFL_COARSE_ATTEMPT_OFFSET=406*4;
export const REFL_COARSE_ACCEPT_OFFSET=407*4;
export const REFL_COARSE_FALLBACK_OFFSET=408*4;
/** Cumulative GPU world-fallback reflection ray demand across primary and secondary batches. */
export const REFL_WORLD_WORK_COUNT_OFFSET = 392 * 4;
/** Actual medium pending samples; not cleared by secondary continuation. */
export const REFL_MEDIUM_PENDING_OFFSET=396*4;
/** True compact continuation still owing physical transport after current service. */
export const REFL_SHARED_TAIL_DEBT_OFFSET=397*4;
export const SSSR_TRACE_ARGS_BYTES = 16;
export const REFL_RAY_ENTRY_BYTES = 8;
/** HitLight chunk size (24,576 = 3 x 8,192):
 *  - Reduces overflow chunk count 3x (72 -> 24 @ 1080p, 36 -> 12 @ 0.67x) to cut empty ExecuteIndirect barriers
 *    and merge small-chunk CWBVH-8 / DirectShadow / MirrorBounce straggler tails into higher-occupancy waves.
 *  - Preserves 0 B extra hitWorkBuf at 4K (16.32 MiB rayAndMiss > 4.59 MiB chunk), +1.13 MiB total @ 1080p,
 *    4K full-rate ordinaryChunks = 88 > 72, hlChunkCap << 98,304 MATERIAL_ENTRIES, and ceil(24576/32) = 768 << 65,535. */
export const REFL_HITLIGHT_CHUNK_SIZE = 24576;
// Core WebGPU guarantees 64 KiB of uniform binding; each batch has two 16 B records.
export const REFL_HITLIGHT_MAX_CHUNKS = Math.floor((65536 - 144) / 32);
export function reflectionChunkCount(capacity:number,chunkSize=REFL_HITLIGHT_CHUNK_SIZE):number {
  return Math.ceil(capacity/chunkSize);
}
/** Private shared-only encoded stride; material capacity remains independently
 * qualified by the actual world/secondary owner. Factor1 is legacy bitwise. */
export function reflectionSharedChunkSize(admitted:number):number {
  return REFL_HITLIGHT_CHUNK_SIZE*(Number.isFinite(admitted)?Math.max(1,Math.min(128,Math.floor(admitted/REFL_HITLIGHT_CHUNK_SIZE))):1);
}
export const REFL_MIRROR_ARGS_SLOT = 1;
export function reflectionMirrorArgsOffset(chunk: number): number {
  return (REFL_MIRROR_ARGS_SLOT + chunk) * 16;
}
/** One indirect 0/1-workgroup gate per actual nonempty world chunk. */
export function reflectionAlphaGateArgsOffset(chunks:number,chunk:number):number {
  return reflectionMirrorArgsOffset(chunks)+chunk*16;
}
/** Indirect dispatch offsets inside `ReflIndirectWork`:
 *  0: cwbvh_args, 16: sdf_args, 32: denoise_args, 48: trace_args, 64: scatter_args, 80: world_shade_args,
 *  96: reserved, 112: compact_args, 128: sec_denoise_args,
 *  144..: two aligned batch arrays. */
export const REFL_CWBVH_ARGS_OFFSET = 0;
export const REFL_SDF_ARGS_OFFSET = 16;
export const SSSR_SPARSE_DENOISE_ARGS_OFFSET = 32;
export const SSSR_TRACE_RAYS_ARGS_OFFSET = 48;
export const REFL_SCATTER_ARGS_OFFSET = 64;
export const REFL_WORLD_SHADE_ARGS_OFFSET = 80;
export const REFL_COARSE_ARGS_OFFSET = 96;
export const REFL_COMPACT_ARGS_OFFSET = 112;
export const REFL_SEC_DENOISE_ARGS_OFFSET = 128;
export const REFL_CHUNK64_ARGS_OFFSET = 144;
export const REFL_CHUNK32_ARGS_OFFSET = 144 + REFL_HITLIGHT_MAX_CHUNKS * 16;
export const SSSR_INDIRECT_ARGS_BYTES = REFL_CHUNK32_ARGS_OFFSET + REFL_HITLIGHT_MAX_CHUNKS * 16;

export function selectReflectionWorldRoute(geometryReady: boolean, virtualMaterial: boolean, feedbackReady: boolean,
  sdfReady: boolean, allowMixedSdf: boolean): { readonly cwbvh: boolean; readonly sdf: boolean; readonly flags: number } {
  const cwbvh = geometryReady && (!virtualMaterial || feedbackReady);
  const sdf = sdfReady && (!cwbvh || allowMixedSdf);
  return { cwbvh, sdf, flags: Number(sdf) | (Number(cwbvh) << 1) };
}

/** Unified M4 roughness routing thresholds (single CPU/GPU source of truth):
 *  - `r <= 0.55` (`alpha <= 0.3025`): exact CWBVH-8 + HitLight across 100% of active SSSR range (eliminates grazing r=0.45 dip!).
 *  - `r in [0.44, 0.55]` (`alpha in [0.1936, 0.3025]`): smooth C1 cubic Hermite handoff directly into GI octFiltered/SH-L1.
 *  - Clearcoat secondary base lobe traced up to `base_alpha < max_alpha` (not hard-cut at r < 0.22). */
export const REFL_CWBVH8_MAX_ROUGHNESS = 0.55;
export const REFL_CWBVH8_MAX_ALPHA = Math.fround(REFL_CWBVH8_MAX_ROUGHNESS * REFL_CWBVH8_MAX_ROUGHNESS);
export const REFL_SECONDARY_MAX_ROUGHNESS = 0.55;
/** Sentinel packed `r32uint` value (`0u`, matches WebGPU zero-init!) encoding `conf = 0`; valid black encodes as `0x08000000u` (exp=1, rgb=0 -> exact 0.0). */
export const REFL_RADIANCE_INVALID_U32 = 0;
/** Compact GPU blue-noise table (`128x128 x 2 u8` = 32 KiB, down from 819,200 B). */
export const REFL_NOISE_COMPACT_BYTES = 128 * 128 * 2;
export const REFL_CWBVH_GEO_MAT_BYTES = 16;
/** 48 B (`3 x vec4u`) shaded HitLight record (mat0..3, direct9e5+coat+bounce2_rad+bounce2_meta, bounce2_pos+n). */
export const REFL_CWBVH_SHADED_BYTES = 48;
export const SSSR_MAX_DEPTH_MIPS = 7;
export const SSSR_NOISE_BYTES = REFL_NOISE_COMPACT_BYTES;
export const SSSR_SOURCE_REVISION = "c6efa6bf7f2027b3ec94f28578bb5965eabb9e55";

export const SSSR_INDIRECT_LAYOUT_WGSL = /* wgsl */ `
const REFL_HITLIGHT_CHUNK_SIZE: u32 = ${REFL_HITLIGHT_CHUNK_SIZE}u;
const REFL_HITLIGHT_MAX_CHUNKS: u32 = ${REFL_HITLIGHT_MAX_CHUNKS}u;
struct SssrIndirectWork {
  cwbvh_args: vec4u,
  sdf_args: vec4u,
  denoise_args: vec4u,
  trace_args: vec4u,
  scatter_args: vec4u,
  world_shade_args: vec4u,
  reserved_args: vec4u,
  compact_args: vec4u,
  sec_denoise_args: vec4u,
  chunk64: array<vec4u, ${REFL_HITLIGHT_MAX_CHUNKS}>,
  chunk32: array<vec4u, ${REFL_HITLIGHT_MAX_CHUNKS}>,
}
`;

export interface HybridReflectionsSecondaryLayout {
  readonly maxSecondaryTiles: number;
  readonly mapOffsetWords: number;
  readonly mapBankWords: number;
  readonly poolOffsetWords: number;
  readonly poolBankWords: number;
  readonly skyOffsetWords: number;
  readonly directionOffsetWords: number;
  readonly candidateOffsetWords: number;
  readonly secondaryTilesOffsetWords: number;
  readonly historyOffsetWords: number;
  readonly historyBankWords: number;
  readonly historyMetaOffsetWords: number;
  readonly historyMetaBankWords: number;
  readonly historySourceOffsetWords: number;
  readonly primaryTraceSourceOffsetWords: number;
  readonly primaryMetaOffsetWords: number;
  readonly primaryMetaBankWords: number;
  readonly totalBytes: number;
}

export const REFL_SECONDARY_NOT_REQUESTED = 0x7fffffff;
export const REFL_SECONDARY_PENDING = 0x7ffffffe;
// The lower nine bits store 1 + (bin * 4 + sub); zero means no request.
export const REFL_SECONDARY_REQUEST_BITS = 9;
export const REFL_SECONDARY_REQUEST_MASK = (1 << REFL_SECONDARY_REQUEST_BITS) - 1;

/** Computes exact packed layout of `refl_secondary_base: array<u32>` (ping-pong temporal + 3-level A-Trous):
 *  - `[0..3]`: header `(trace_w, trace_h, trace_tiles_x, max_sec_tiles)`
 *  - `[4 .. 4 + 2*mapBankWords - 1]`: two u32 tile-map banks. A value below maxSec is a slot.
 *    Inactive tiles, active tiles without a request, and pending secondary tiles have distinct sentinels.
 *  - `[poolOffsetWords .. skyOffsetWords - 1]`: 2 ping-pong banks of `64 u32/tile` packed `rgb9e5` (sentinel `0xffffffffu`)
 *    Batch-local direction/radiance workspace, indexed by the current tile map.
 *  - `[skyOffsetWords ..]`: 4-px packed `u8` `sky_frac` per trace pixel (`term_env_spec` vs `term_gi_spec` split),
 *    followed by one stable secondary direction and candidate per trace pixel, a list of all requested
 *    tiles, and two full per-trace-pixel temporal history banks. After the final trace, the direction
 *    plane becomes the spatial result consumed by Pass 2B. */
export function planHybridReflectionsSecondaryLayout(
  tiles: number,
  workWidth: number,
  workHeight: number,
  maxSecondaryTilesCap = 1024,
  maxSecondaryDivisor = 4,
  primaryWorkWidth = workWidth,
  primaryWorkHeight = workHeight,
  primaryHalfWidth = primaryWorkWidth,
  primaryHalfHeight = primaryWorkHeight
): HybridReflectionsSecondaryLayout {
  const safeTiles = Math.max(1, tiles);
  const maxSecondaryTiles = Math.min(
    Math.max(64, Math.min(maxSecondaryTilesCap, Math.ceil(safeTiles / Math.max(1, maxSecondaryDivisor)))),
    safeTiles
  );
  const mapOffsetWords = 4;
  // Lock-free 1 u32/tile x 2 ping-pong banks (prevents adjacent-workgroup RMW races while costing only 31 KiB @ 1080p).
  const mapBankWords = safeTiles;
  const poolOffsetWords = mapOffsetWords + mapBankWords * 2;
  const poolBankWords = maxSecondaryTiles * 64;
  const skyOffsetWords = poolOffsetWords + poolBankWords * 2;
  const skyRowWords = Math.max(1, Math.ceil(Math.max(1, workWidth) / 4));
  const skyWords = Math.max(1, skyRowWords * Math.max(1, workHeight));
  const directionOffsetWords = skyOffsetWords + skyWords;
  const tracePixels = Math.max(1, workWidth * workHeight);
  const candidateOffsetWords = directionOffsetWords + tracePixels;
  const secondaryTilesOffsetWords = candidateOffsetWords + tracePixels;
  const historyOffsetWords = secondaryTilesOffsetWords + safeTiles;
  const historyBankWords = tracePixels;
  const historyMetaOffsetWords = historyOffsetWords + historyBankWords * 2;
  const historyMetaBankWords = tracePixels;
  const historySourceOffsetWords=historyMetaOffsetWords+historyMetaBankWords*2;
  const primaryTraceSourceOffsetWords=historySourceOffsetWords+historyMetaBankWords*2;
  // Primary metadata belongs to each existing statistics bank, not one
  // monolithic trace buffer (full-rate 4K otherwise exceeds 128 MiB).
  const primaryMetaOffsetWords=Math.max(1,Math.ceil(primaryHalfWidth/2)*primaryHalfHeight);
  const primaryMetaBankWords=Math.max(1,primaryWorkWidth*primaryWorkHeight);
  const totalBytes=(primaryTraceSourceOffsetWords+tracePixels)*4;
  return Object.freeze({
    maxSecondaryTiles,
    mapOffsetWords,
    mapBankWords,
    poolOffsetWords,
    poolBankWords,
    skyOffsetWords,
    directionOffsetWords,
    candidateOffsetWords,
    secondaryTilesOffsetWords,
    historyOffsetWords,
    historyBankWords,
    historyMetaOffsetWords,
    historyMetaBankWords,
    historySourceOffsetWords,
    primaryTraceSourceOffsetWords,
    primaryMetaOffsetWords,
    primaryMetaBankWords,
    totalBytes
  });
}

export function reflSecondaryPoolWgsl(bufName = "secondary_base"): string {
  return /* wgsl */ `
fn refl_secondary_map_bank_words(tiles_total: u32) -> u32 {
  return max(tiles_total, 1u);
}

fn refl_secondary_sky_offset_words() -> u32 {
  let tiles_total = max(${bufName}[2] * ((${bufName}[1] + 7u) >> 3u), 1u);
  let map_words = refl_secondary_map_bank_words(tiles_total) * 2u;
  return 4u + map_words + ${bufName}[3] * 128u;
}

fn refl_secondary_direction_offset_words() -> u32 {
  let sky_row_words = (${bufName}[0] + 3u) >> 2u;
  return refl_secondary_sky_offset_words() + sky_row_words * ${bufName}[1];
}

fn refl_secondary_tiles_offset_words() -> u32 {
  let trace_pixels = max(${bufName}[0] * ${bufName}[1], 1u);
  return refl_secondary_direction_offset_words() + trace_pixels * 2u;
}

fn refl_secondary_candidate_word(trace_coord: vec2u) -> u32 {
  return refl_secondary_direction_offset_words() +
    max(${bufName}[0] * ${bufName}[1], 1u) + trace_coord.y * ${bufName}[0] + trace_coord.x;
}

fn refl_secondary_history_offset_words(bank: u32) -> u32 {
  let trace_pixels = max(${bufName}[0] * ${bufName}[1], 1u);
  return refl_secondary_tiles_offset_words() +
    max(${bufName}[2] * ((${bufName}[1] + 7u) >> 3u), 1u) + bank * trace_pixels;
}

fn refl_secondary_direction_word(trace_coord: vec2u) -> u32 {
  return refl_secondary_direction_offset_words() + trace_coord.y * ${bufName}[0] + trace_coord.x;
}

fn refl_secondary_history_word(trace_coord: vec2u, bank: u32) -> u32 {
  return refl_secondary_history_offset_words(bank) + trace_coord.y * ${bufName}[0] + trace_coord.x;
}

// Per-trace secondary sample age/provenance: age[0..4] (0=invalid),
// actual receiver subpixel[5..6], hit ordinal[7..20] (0x3fff unknown),
// log hit distance[21..30] (1023 sky), SDF source[31]. No primary-age borrowing.
fn refl_secondary_history_meta_word(trace_coord:vec2u,bank:u32)->u32 {
  let pixels=max(${bufName}[0]*${bufName}[1],1u);
  return refl_secondary_history_offset_words(0u)+pixels*(2u+(bank&1u))+trace_coord.y*${bufName}[0]+trace_coord.x;
}
fn refl_secondary_meta_age(m:u32)->u32 {return m&31u;}
fn refl_secondary_meta_sub(m:u32)->u32 {return (m>>5u)&3u;}
fn refl_secondary_meta_ordinal(m:u32)->u32 {return (m>>7u)&0x3fffu;}
fn refl_secondary_meta_distance(m:u32)->u32 {return (m>>21u)&1023u;}
fn refl_secondary_meta_is_sdf(m:u32)->bool {return (m&0x80000000u)!=0u;}
fn refl_secondary_meta_pack(age:u32,sub:u32,ordinal:u32,d10:u32,is_sdf:bool)->u32 {
  return min(age,31u)|((sub&3u)<<5u)|(min(ordinal,0x3fffu)<<7u)|((d10&1023u)<<21u)|select(0u,0x80000000u,is_sdf);
}
fn refl_secondary_meta_read(trace_coord:vec2u,bank:u32)->u32 {
  let w=refl_secondary_history_meta_word(trace_coord,bank);
  if w>=arrayLength(&${bufName}) {return 0u;}return ${bufName}[w];
}
// Exact u24 source identity, separate from the old compact 14-bit motion
// sentinel. Source kind 1 = sky, 2 = screen instance, 3 = world lease
// instance. Unknown source is never an admissible temporal counterpart.
fn refl_source_pack(ordinal:u32,kind:u32)->u32 {
  if kind==1u {return 1u<<24u;}
  if (kind!=2u&&kind!=3u)||ordinal>=0xffffffu{return 0u;}
  return ordinal|(kind<<24u);
}
fn refl_secondary_history_source_word(trace_coord:vec2u,bank:u32)->u32 {
  let pixels=max(${bufName}[0]*${bufName}[1],1u);
  return refl_secondary_history_offset_words(0u)+pixels*(4u+(bank&1u))+trace_coord.y*${bufName}[0]+trace_coord.x;
}
fn refl_secondary_source_read(trace_coord:vec2u,bank:u32)->u32 {
  let w=refl_secondary_history_source_word(trace_coord,bank);
  if w>=arrayLength(&${bufName}) {return 0u;}return ${bufName}[w];
}
fn refl_primary_trace_source_word(trace_coord:vec2u)->u32 {
  let pixels=max(${bufName}[0]*${bufName}[1],1u);
  return refl_secondary_history_offset_words(0u)+pixels*6u+trace_coord.y*${bufName}[0]+trace_coord.x;
}
fn refl_primary_trace_source_read(trace_coord:vec2u)->u32 {
  let w=refl_primary_trace_source_word(trace_coord);
  if w>=arrayLength(&${bufName}) {return 0u;}return ${bufName}[w];
}
// Primary ray qualification shares unused upper bits of the per-trace
// secondary candidate word; low 19 bits retain request and hit distance.
fn refl_primary_candidate_meta(trace_coord:vec2u)->u32 {
  let w=refl_secondary_candidate_word(trace_coord);
  if w>=arrayLength(&${bufName}) {return 0u;}
  return (${bufName}[w]>>19u)&15u;
}

fn refl_secondary_read_slot(
  tile_idx: u32,
  tiles_total: u32,
  map_bank: u32
) -> u32 {
  let bank_words = refl_secondary_map_bank_words(tiles_total);
  return ${bufName}[4u + (map_bank & 1u) * bank_words + tile_idx];
}

fn refl_secondary_read_base(
  trace_coord: vec2u,
  history_bank: u32,
  filtered: bool
) -> vec4f {
  let work_w = ${bufName}[0];
  let work_h = ${bufName}[1];
  let tiles_x = ${bufName}[2];
  let max_sec = ${bufName}[3];
  if (work_w == 0u || work_h == 0u || max_sec == 0u) {
    return vec4f(0.0);
  }
  let c = min(trace_coord, vec2u(work_w - 1u, work_h - 1u));
  let result_word = select(refl_secondary_history_word(c, history_bank & 1u), refl_secondary_direction_word(c), filtered);
  if (result_word >= arrayLength(&${bufName})) {
    return vec4f(0.0);
  }
  let packed = ${bufName}[result_word];
  if (packed == ${REFL_RADIANCE_INVALID_U32}u) {
    return vec4f(0.0);
  }
  return vec4f(deferred_unpack_rgb9e5(packed), 1.0);
}

fn refl_secondary_read_base_bilinear(
  work_coord: vec2u,
  trace_mode: u32,
  history_bank: u32,
  filtered: bool
) -> vec4f {
  if (trace_mode == 0u) {
    return refl_secondary_read_base(work_coord, history_bank, filtered);
  }
  let work_w = ${bufName}[0];
  let work_h = ${bufName}[1];
  if (work_w == 0u || work_h == 0u || ${bufName}[3] == 0u) {
    return vec4f(0.0);
  }
  let step_f = vec2f(select(1.0, 2.0, trace_mode >= 1u), select(1.0, 2.0, trace_mode == 2u));
  let t_pos = (vec2f(work_coord) + vec2f(0.5)) / step_f - vec2f(0.5);
  let t0 = vec2i(floor(t_pos));
  let f = clamp(t_pos - vec2f(t0), vec2f(0.0), vec2f(1.0));
  let tmax = vec2i(i32(work_w) - 1, i32(work_h) - 1);
  let c00 = vec2u(clamp(t0, vec2i(0), tmax));
  let c10 = vec2u(clamp(t0 + vec2i(1, 0), vec2i(0), tmax));
  let c01 = vec2u(clamp(t0 + vec2i(0, 1), vec2i(0), tmax));
  let c11 = vec2u(clamp(t0 + vec2i(1, 1), vec2i(0), tmax));
  let s00 = refl_secondary_read_base(c00, history_bank, filtered);
  let s10 = refl_secondary_read_base(c10, history_bank, filtered);
  let s01 = refl_secondary_read_base(c01, history_bank, filtered);
  let s11 = refl_secondary_read_base(c11, history_bank, filtered);
  let w00 = (1.0 - f.x) * (1.0 - f.y) * s00.a;
  let w10 = f.x * (1.0 - f.y) * s10.a;
  let w01 = (1.0 - f.x) * f.y * s01.a;
  let w11 = f.x * f.y * s11.a;
  let wsum = w00 + w10 + w01 + w11;
  if (wsum <= 1.0e-4) {
    return vec4f(0.0);
  }
  // Radiance is normalized over valid taps; confidence retains the actual
  // fraction of the requested support, rather than manufacturing full coverage.
  return vec4f((s00.rgb * w00 + s10.rgb * w10 + s01.rgb * w01 + s11.rgb * w11) / wsum, clamp(wsum,0.0,1.0));
}

fn refl_secondary_read_sky_frac(
  trace_coord: vec2u
) -> f32 {
  let work_w = ${bufName}[0];
  let work_h = ${bufName}[1];
  let tiles_x = ${bufName}[2];
  let max_sec = ${bufName}[3];
  if (work_w == 0u || work_h == 0u) {
    return 0.0;
  }
  let c = min(trace_coord, vec2u(work_w - 1u, work_h - 1u));
  let tiles_y = (work_h + 7u) >> 3u;
  let tiles_total = max(tiles_x * tiles_y, 1u);
  let map_words = refl_secondary_map_bank_words(tiles_total) * 2u;
  let sky_offset = 4u + map_words + max_sec * 128u;
  let sky_row_words = (work_w + 3u) >> 2u;
  let packed = ${bufName}[sky_offset + c.y * sky_row_words + (c.x >> 2u)];
  let shift = (c.x & 3u) * 8u;
  return f32((packed >> shift) & 0xffu) * (1.0 / 255.0);
}
`;
}

export const REFL_PRIMARY_META_WGSL = /* wgsl */ `
fn refl_primary_history_meta_word(work_coord:vec2u,work_dims:vec2u,bank_words:u32)->u32 {
  let pixels=max(work_dims.x*work_dims.y,1u);
  return bank_words-min(pixels,bank_words)+work_coord.y*work_dims.x+work_coord.x;
}
fn refl_primary_meta_pack(source:u32,sub:u32,lobe:u32,valid:bool)->u32 {
  // Bit31 tags a display-only current surface incident observation with
  // actual source identity. It must never be confused with exact endpoint
  // history or bit30 independent-observation aggregate mode.
  return (source&0x83ffffffu)|((sub&3u)<<26u)|((lobe&1u)<<28u)|select(0u,1u<<29u,valid);
}
fn refl_primary_meta_sub(m:u32)->u32 {return (m>>26u)&3u;}
fn refl_primary_meta_lobe(m:u32)->u32 {return (m>>28u)&1u;}
fn refl_primary_meta_valid(m:u32)->bool {return (m&(1u<<29u))!=0u;}
fn refl_primary_meta_source(m:u32)->u32 {return m&0x83ffffffu;}
`;

export const REFL_SECONDARY_POOL_WGSL = reflSecondaryPoolWgsl("secondary_base");

/** One physical receiver-lobe choice, shared by classify, trace, shade and
 * temporal consumers. Requires SSSR_SURFACE_LOBES_WGSL (actual first winner).
 * A positive represented coat is never omitted merely for being below .02.
 */
export const SSSR_RECEIVER_LOBES_WGSL = /* wgsl */ `
struct ReflReceiverLobes {
  base_normal:vec3f, base_alpha:f32, base_eligible:bool,
  coat_normal:vec3f, coat_alpha:f32, coat_eligible:bool,
}
fn refl_receiver_lobes(pixel:vec2u,flags:u32,mapped_normal:vec3f,base_alpha:f32,allow_coat:bool,max_alpha:f32)->ReflReceiverLobes {
  let independent=sssr_read_independent_lobe(pixel,mapped_normal);
  let base_normal=independent.normal;
  let coat=sssr_read_coat_lobe(pixel,flags,mapped_normal);
  let coat_alpha=coat.roughness*coat.roughness;
  return ReflReceiverLobes(base_normal,base_alpha,base_alpha<max_alpha,coat.normal,coat_alpha,
    allow_coat&&!coat.pending&&coat.weight>0.0&&coat_alpha<max_alpha);
}
fn refl_receiver_normal(lobes:ReflReceiverLobes,is_secondary:bool)->vec3f {
  return select(lobes.base_normal,lobes.coat_normal,!is_secondary&&lobes.coat_eligible);
}
fn refl_receiver_alpha(lobes:ReflReceiverLobes,is_secondary:bool)->f32 {
  return select(lobes.base_alpha,lobes.coat_alpha,!is_secondary&&lobes.coat_eligible);
}
`;

export const SSSR_ROUGHNESS_ROUTING_WGSL = /* wgsl */ `
fn sssr_roughness_weight(alpha: f32, maximum_alpha: f32) -> f32 {
  // M4 smooth C1 cubic Hermite handoff over [0.45 * max_alpha, max_alpha] (r in [0.369, 0.55] when maxR = 0.55):
  // exact 1.0 across [0.002, 0.369], 0.941 at r = 0.40, 0.649 midpoint at r = 0.45 -> smooth GI octFiltered continuity.
  return 1.0 - smoothstep(maximum_alpha * 0.45, maximum_alpha, alpha);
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
  const maxBytes = input.maxBytes ?? Math.min(384 * 1024 * 1024, input.ownerMaxBytes ?? Infinity);
  const ownerMaxBytes = input.ownerMaxBytes ?? 768 * 1024 * 1024;
  if (
    ![maxBytes, ownerMaxBytes].every((value) => Number.isSafeInteger(value) && value > 0) ||
    ownerMaxBytes < maxBytes
  ) {
    throw new RangeError("SSSR memory ceilings must be positive safe integers, owner >= active");
  }
  return Object.freeze({ maxBytes, ownerMaxBytes });
}

export type ReflTraceMode = 0 | 1 | 2; // 0 = 1x1 work grid, 1 = 2x1 checkerboard (0.67x full), 2 = 2x2 interleaved quad (1.0x full)

export interface SssrCapacity {
  readonly lobeCount: 1;
  readonly width: number;
  readonly height: number;
  readonly pixels: number;
  readonly workWidth: number;
  readonly workHeight: number;
  readonly workPixels: number;
  readonly traceMode: ReflTraceMode;
  readonly traceWidth: number;
  readonly traceHeight: number;
  readonly tracePixels: number;
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly halfPixels: number;
  readonly rate: 1 | 2 | 4;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tiles: number;
  readonly glossyBitmaskWords: number;
  readonly traceTilesX: number;
  readonly traceTilesY: number;
  readonly traceTiles: number;
  readonly mirrorQueueCapacity: number;
  readonly rayQueueCapacity: number;
  readonly ordinaryChunks:number; // maximum legacy-size slots for all effective shared strides
  readonly hitLightChunkSize:number; // allocated private shared scratch stride
  readonly chunkUniformStride: number;
  readonly secondaryContinuationCount: number;
  readonly bounceArgsBytes: number;
  readonly sourceHeight: boolean;
  readonly secondaryExact:boolean;
  readonly secondaryExtended:boolean;
  readonly sharedTransport:boolean;
  readonly secondaryLayout: HybridReflectionsSecondaryLayout;
  readonly mipCount: number;
  readonly depthBytes: number;
  readonly receiverBytes: number;
  readonly rayBytes: number;
  readonly activeBytes: number;
  readonly ownedBytes: number;
}

/**
 * A continuation can scatter exactly one secondary request per valid pixel
 * in its admitted tile batch, never primary requests (reflBinScatter).
 * Bound CPU command encoding by that batch's possible rays, not full-frame
 * queue allocation. The last batch may be smaller; absent requests still
 * produce zero indirect arguments. No work/quality capacity is reduced.
 */
export function reflectionContinuationChunkCount(capacity:SssrCapacity,batchIndex:number,chunkSize=REFL_HITLIGHT_CHUNK_SIZE):number {
  const maxTiles = capacity.secondaryLayout.maxSecondaryTiles;
  const batchTiles = Math.max(0, Math.min(maxTiles, capacity.traceTiles - (batchIndex + 1) * maxTiles));
  return reflectionChunkCount(batchTiles*64,chunkSize);
}

export type HybridReflectionsProfile = SssrProfile;
export type HybridReflectionsLobeCount = SssrLobeCount;
export type HybridReflectionsDiagnosticMode = SssrDiagnosticMode;
export type HybridReflectionsSignalCaptureMode = SssrSignalCaptureMode;
export type HybridReflectionsMemorySettings = SssrMemorySettings;
export type HybridReflectionsCapacity = SssrCapacity;

export type SssrDeviceLimits = Pick<
    GPUSupportedLimits,
    | "minUniformBufferOffsetAlignment"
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
  >;

export function planSssrCapacity(
  width: number,
  height: number,
  limits: SssrDeviceLimits,
  memory: SssrMemorySettings = {},
  debug = false,
  _lobeCount: SssrLobeCount = 1,
  signalCapture = false,
  reflectionResolution: ScreenSpaceReflectionResolution = "low-rate",
  sourceHeight=false,secondaryExact=false,secondaryExtended=false,sharedTransport=false,
  admittedSharedChunkSize=REFL_HITLIGHT_CHUNK_SIZE,
  preferSingleSecondaryDomain=sharedTransport,
  secondaryDomainTiles?:number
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
  const disableCheckerboard =
    captureAmortizationOff("sssr.checkerboard") &&
    resolveSssrMemorySettings(memory).maxBytes >= 96 * 1024 * 1024;
  // M6 s^2 proportional reflection trace scaling:
  // At rate === 1, keep 2x2 interleaved tracing (`traceMode = 2`) across all production scales
  // (1.0x 1920x1080 -> 518k rays, 0.67x 1286x724 -> 233k = 0.45x, 0.58x -> 174k = 0.34x, 0.50x -> 130k = 0.25x),
  // eliminating the legacy 0.67x 2x1 trace leak that ran 466k rays (90% of 1.0x) and erased TSR savings.
  const traceMode: ReflTraceMode =
    rate === 1 && !disableCheckerboard
      ? workPixels > 320_000
        ? 2
        : 0
      : 0;
  const traceWidth = traceMode >= 1 ? Math.ceil(workWidth / 2) : workWidth;
  const traceHeight = traceMode === 2 ? Math.ceil(workHeight / 2) : workHeight;
  const tracePixels = traceWidth * traceHeight;
  const halfWidth = rate === 1 ? Math.ceil(workWidth / 2) : workWidth;
  const halfHeight = rate === 1 ? Math.ceil(workHeight / 2) : workHeight;
  const halfPixels = halfWidth * halfHeight;
  const tilesX = Math.ceil(workWidth / 8);
  const tilesY = Math.ceil(workHeight / 8);
  const tiles = tilesX * tilesY;
  const traceTilesX = Math.ceil(traceWidth / 8);
  const traceTilesY = Math.ceil(traceHeight / 8);
  const traceTiles = traceTilesX * traceTilesY;
  const expandSecondary = captureAmortizationOff("sssr.secondary-capacity") &&
    resolveSssrMemorySettings(memory).maxBytes >= 96 * 1024 * 1024;
  const secondaryLayout = planHybridReflectionsSecondaryLayout(
    traceTiles,
    traceWidth,
    traceHeight,
    secondaryDomainTiles??(preferSingleSecondaryDomain ? traceTiles : expandSecondary ? 16384 : 1024),
    (preferSingleSecondaryDomain||secondaryDomainTiles!==undefined) ? 1 : expandSecondary ? 2 : 4,
    workWidth,workHeight,halfWidth,halfHeight
  );
  // Full current-domain pool is preferred. If actual owner/device capacity
  // prevents it, find the largest admissible complete per-slot batch rather
  // than immediately dropping to the historical fixed 1024-tile partition.
  // All other current tiles still receive exact in-command continuation.
  const retrySmallerSecondary=(error:string):SssrCapacity=>{
    if(!preferSingleSecondaryDomain)throw new RangeError(error);
    let low=Math.min(64,traceTiles),high=secondaryLayout.maxSecondaryTiles-1;
    let best:SssrCapacity|undefined;
    while(low<=high){
      const mid=low+Math.floor((high-low)/2);
      try{
        const candidate=planSssrCapacity(width,height,limits,memory,debug,_lobeCount,signalCapture,reflectionResolution,sourceHeight,secondaryExact,secondaryExtended,sharedTransport,admittedSharedChunkSize,false,mid);
        best=candidate;low=mid+1;
      }catch(e){if(!(e instanceof RangeError))throw e;high=mid-1;}
    }
    if(best)return best;
    throw new RangeError(error);
  };
  const statisticsBankBytes=(secondaryLayout.primaryMetaOffsetWords+secondaryLayout.primaryMetaBankWords)*4;
  const rayQueueCapacity = Math.max(1, tracePixels + secondaryLayout.maxSecondaryTiles * 64);
  const mirrorQueueCapacity = rayQueueCapacity;
  const ordinaryChunks = reflectionChunkCount(rayQueueCapacity);
  const chunkUniformStride = Math.max(16, limits.minUniformBufferOffsetAlignment ?? 256);
  const secondaryContinuationCount = Math.ceil(traceTiles / secondaryLayout.maxSecondaryTiles) - 1;
  const secondaryIndexBytes = secondaryContinuationCount * chunkUniformStride;
  const bounceArgsBytes = reflectionAlphaGateArgsOffset(ordinaryChunks,ordinaryChunks);
  const chunkUniformBytes = ordinaryChunks * chunkUniformStride;
  const rayAndMissBytes = Math.max(8, rayQueueCapacity * REFL_RAY_ENTRY_BYTES);
  const hitLightChunkSize=sharedTransport?reflectionSharedChunkSize(admittedSharedChunkSize):REFL_HITLIGHT_CHUNK_SIZE;
  const texChunkCap=Math.min(rayQueueCapacity,hitLightChunkSize);
  const hitWorkBytes = Math.max(rayAndMissBytes, sharedTransport?texChunkCap*16:sourceHeight?giSourceHeightHitBytes(texChunkCap):texChunkCap*196); // compact shared first hit receipt or old exact mirror request list
  const rawAndAuxBytes = Math.max(8, tracePixels * 8);
  const hlTexGeoBytes = Math.ceil(Math.max(16, texChunkCap * REFL_CWBVH_GEO_MAT_BYTES) / 256) * 256;
  const hlTexMatBytes = Math.max(48, texChunkCap * 48);
  const hlMatGeoBytes = sharedTransport?16:hlTexGeoBytes + hlTexMatBytes;
  const hlSecondaryBytes=secondaryExact&&!sharedTransport?texChunkCap*(secondaryExtended?192:96):0;
  const secondaryTransportBytes=sharedTransport?texChunkCap*48+48:0;
  const rayQueueBytes = rayAndMissBytes + hitWorkBytes;
  if (
    !Number.isSafeInteger(pixels) ||
    pixels > 0xffffffff ||
    ordinaryChunks > REFL_HITLIGHT_MAX_CHUNKS ||
    SSSR_INDIRECT_ARGS_BYTES > limits.maxUniformBufferBindingSize ||
    Math.max(chunkUniformBytes, secondaryIndexBytes) > limits.maxBufferSize ||
    Math.max(
      workPixels * 4,
      rawAndAuxBytes,
      hitWorkBytes,
      rayAndMissBytes,
      hlMatGeoBytes,hlSecondaryBytes,secondaryTransportBytes,
      secondaryLayout.totalBytes,
      statisticsBankBytes
    ) > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)
  ) {
    return retrySmallerSecondary("SSSR work surface exceeds storage binding capacity");
  }
  const groupLimit = limits.maxComputeWorkgroupsPerDimension;
  if (
    Math.ceil(width / 8) > groupLimit ||
    Math.ceil(height / 8) > groupLimit ||
    Math.ceil(rayQueueCapacity / 64) > groupLimit * groupLimit ||
    traceTiles > groupLimit * groupLimit ||
    groupLimit < Math.ceil(hitLightChunkSize/32)
  ) {
    return retrySmallerSecondary("SSSR dispatch exceeds two-dimensional capacity");
  }
  if (
    limits.maxStorageTexturesPerShaderStage < 4 ||
    limits.maxStorageBuffersPerShaderStage < 8 ||
    limits.maxSampledTexturesPerShaderStage < 12 ||
    limits.maxComputeWorkgroupStorageSize < 4096 ||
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
  // M4 Compact Full-Rate Hybrid Reflections VRAM Ledger (incl. ALL HitLight scratch!):
  //   - 2 x radiance (r32uint rgb9e5, 4 B/workPx) = 8 B/workPx  (15.82 MiB @ 1080p full-rate / 7.10 MiB @ 0.67x)
  //   - 2 x statistics (packed u16 storage buf, 2 B/halfPx) = 4 B/halfPx (1.98 MiB @ 1080p / 0.89 MiB @ 0.67x)
  //   - virtualMotion (rgba16float, 8 B/halfPx, exact M6 ABI) = 8 B/halfPx (3.96 MiB @ 1080p / 1.78 MiB @ 0.67x)
  //   - rawAndAux (tracePixels * 8 B) + rayAndMissBuf + hitWorkBuf (aliased with chunked GiSceneHit & A-Trous L2!)
  //   - hlMatGeoBytes (chunked 8,192 x 64 B = 0.50 MiB, 0 overflow!)
  //   - secondaryBase (sparse dual-sharp clearcoat + temporal + sky_frac)
  //   - activeTiles (traceTiles * 4 B) + 32 KiB compact noise + uniform/counts/args
  //   - ZERO work_surface[0,1] (G-buffer + previousDepth read directly -> saves 15.8-63.3 MiB!)
  // Row-aligned packed u16 half-res statistics (2 px/u32, even/odd halfWidth race-free!).
  const statsBytes = statisticsBankBytes * 2;
  const glossyBitmaskWords = Math.ceil(Math.max(1, tiles) / 32);
  const ownedBytes =
    8 * workPixels +
    statsBytes +
    8 * halfPixels +
    rawAndAuxBytes +
    rayQueueBytes +
    hlMatGeoBytes + hlSecondaryBytes + secondaryTransportBytes +
    secondaryLayout.totalBytes +
    Math.max(1, traceTiles) * 4 +
    (Math.max(1, tiles) + glossyBitmaskWords) * 4 +
    bounceArgsBytes + // one mirror request list
    SSSR_NOISE_BYTES +
    SSSR_UNIFORM_BYTES +
    SSSR_COUNT_BYTES +
    SSSR_INDIRECT_ARGS_BYTES +
    chunkUniformBytes +
    secondaryIndexBytes;
  const activeBytes =
    ownedBytes + (debug ? 4 * workPixels : 0) + (signalCapture ? 8 * workPixels : 0);
  if (activeBytes > resolveSssrMemorySettings(memory).maxBytes) {
    return retrySmallerSecondary("SSSR active working set exceeds its memory ceiling");
  }
  return Object.freeze({
    lobeCount: 1,
    width,
    height,
    pixels,
    workWidth,
    workHeight,
    workPixels,
    traceMode,
    traceWidth,
    traceHeight,
    tracePixels,
    halfWidth,
    halfHeight,
    halfPixels,
    rate,
    tilesX,
    tilesY,
    tiles,
    glossyBitmaskWords,
    traceTilesX,
    traceTilesY,
    traceTiles,
    mirrorQueueCapacity,
    rayQueueCapacity,
    ordinaryChunks,hitLightChunkSize,
    chunkUniformStride,
    secondaryContinuationCount,
    bounceArgsBytes,
    sourceHeight,secondaryExact,secondaryExtended,sharedTransport,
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

export function resolveReflectionCapacity(
  width: number,
  height: number,
  limits: SssrDeviceLimits,
  memory: SssrMemorySettings | undefined,
  requested: ScreenSpaceReflectionResolution,
  preserveRequested = false
): SssrCapacity {
  if (requested === "low-rate" && !preserveRequested) {
    try {
      return planSssrCapacity(width, height, limits, memory, false, 1, false, "full-rate");
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return planSssrCapacity(width, height, limits, memory, false, 1, false, requested);
}
