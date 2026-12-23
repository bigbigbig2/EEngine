/** Shared CPU/WGSL directional projection layout. Mips are semantic, not planes. */
export const VSM_MAX_CLIP_LEVELS = 16;
export const VSM_PAGE_SIZE = 64;
/** Card H2 (VSM 2.0): borderless 64x64 power-of-2 physical slots aligned to Turing 16x16/32x32 Z-Cull tiles. */
export const VSM_BORDER = 0;
/** Card H2 (VSM 2.0): per-frame deferred invalidation soft cap (camera-distance prioritized). */
export const VSM_DEFERRED_INVALIDATION_BUDGET = 48;
/** Reserved paired composite slots inside the single physical atlas when separated static/dynamic WPO caching is active. */
export const VSM_DYNAMIC_COMPOSITE_POOL_SLOTS = 256;
/** 8x8 texel blocks (64 words) + whole-page slot min/max (word 64) per 64x64 physical page (260 B/slot). */
export const VSM_PAGE_HZB_AXIS = 8;
export const VSM_PAGE_HZB_WORDS_PER_SLOT = VSM_PAGE_HZB_AXIS * VSM_PAGE_HZB_AXIS + 1;
/** Packed header words at the start of `vsm_cull_aux` (single storage binding for ShadowMeshletBounds). */
export const VSM_CULL_AUX_HEADER_WORDS = 16;
/**
 * 6-level 2-bit Hierarchical Page Bitmask (HPB) per clip level (64x64 -> 32x32 -> 16x16 -> 8x8 -> 4x4 -> 2x2):
 *   L0: 4096 pages = 256 u32
 *   L1: 1024 pages = 64 u32
 *   L2: 256 pages  = 16 u32
 *   L3: 64 pages   = 4 u32
 *   L4: 16 pages   = 1 u32
 *   L5: 4 pages    = 1 u32 (low 8 bits)
 * Total = 342 u32/clip = 1,368 B/clip (13.36 KiB for 10 clips).
 */
export const VSM_HPB_WORDS_PER_CLIP = 256 + 64 + 16 + 4 + 1 + 1;
export const VSM_HPB_MIP_WORD_OFFSETS = Object.freeze([0, 256, 320, 336, 340, 341] as const);

export interface VsmCullAuxLayout {
  readonly headerWords: number;
  readonly hpbOffsetWords: number;
  readonly hpbWords: number;
  readonly dilatedMaskOffsetWords: number;
  readonly dilatedMaskWords: number;
  readonly dilatedDepthOffsetWords: number;
  readonly dilatedDepthWords: number;
  readonly pageHzbOffsetWords: number;
  readonly pageHzbWords: number;
  readonly totalWords: number;
  readonly totalBytes: number;
}

export function computeVsmCullAuxLayout(
  clipLevels: number,
  virtualEntryCount: number,
  residentSlots: number
): VsmCullAuxLayout {
  const headerWords = VSM_CULL_AUX_HEADER_WORDS;
  const hpbOffsetWords = headerWords;
  const hpbWords = Math.max(1, clipLevels * VSM_HPB_WORDS_PER_CLIP);
  const dilatedMaskOffsetWords = hpbOffsetWords + hpbWords;
  const dilatedMaskWords = Math.max(1, virtualEntryCount);
  const dilatedDepthOffsetWords = dilatedMaskOffsetWords + dilatedMaskWords;
  const dilatedDepthWords = Math.max(1, virtualEntryCount);
  const pageHzbOffsetWords = dilatedDepthOffsetWords + dilatedDepthWords;
  const pageHzbWords = Math.max(1, residentSlots * VSM_PAGE_HZB_WORDS_PER_SLOT);
  const totalWords = pageHzbOffsetWords + pageHzbWords;
  return Object.freeze({
    headerWords,
    hpbOffsetWords,
    hpbWords,
    dilatedMaskOffsetWords,
    dilatedMaskWords,
    dilatedDepthOffsetWords,
    dilatedDepthWords,
    pageHzbOffsetWords,
    pageHzbWords,
    totalWords,
    totalBytes: totalWords * 4
  });
}

export const VSM_DIMENSIONS_WORD = 16 + VSM_MAX_CLIP_LEVELS * 4;
export const VSM_CONTROL_WORD = VSM_DIMENSIONS_WORD + 4;
export const VSM_PARAMETERS_WORD = VSM_CONTROL_WORD + 4;
export const VSM_DEPTH_RANGE_BYTE_OFFSET = (VSM_PARAMETERS_WORD + 4) * 4;
export const VSM_IDENTITY_BYTE_OFFSET = VSM_DEPTH_RANGE_BYTE_OFFSET + 16;
export const VSM_SELECTOR_WORD = VSM_IDENTITY_BYTE_OFFSET / 4 + 4;
export const VSM_FOOTPRINT_WORD = VSM_SELECTOR_WORD + 4;
export const VSM_CASTER_BOUNDS_BYTE_OFFSET = (VSM_FOOTPRINT_WORD + 4) * 4;
export const VSM_PCSS_PROJECTION_WORD = VSM_CASTER_BOUNDS_BYTE_OFFSET / 4 + 4;
export const VSM_CASTER_DEPTH_BYTE_OFFSET = (VSM_PCSS_PROJECTION_WORD + 4) * 4;
export const VSM_PROJECTION_CONSTANT_BYTES = VSM_CASTER_DEPTH_BYTE_OFFSET + 16;
export const VSM_SPATIAL_HEADER_WORDS = 4;
export const VSM_SPATIAL_VALID = 4;
export const VSM_SPATIAL_EMPTY_DEPTH = 1;
export const VSM_SPATIAL_EMPTY_FILTER = 2;
export const VSM_RESIDENCY_CONSTANT_BYTES = 64 + VSM_MAX_CLIP_LEVELS * 16;
export const VSM_SHADOW_DOMAIN_HEADER_BYTES = 512;
export const VSM_SHADOW_DOMAIN_CONSTANT_BYTES = (VSM_DIMENSIONS_WORD + 4) * 4;
export const VSM_RECEIVER_DESCRIPTOR_REFERENCES = VSM_MAX_CLIP_LEVELS * 2;
export const VSM_DEPTH_DEFERRAL_WGSL = /* wgsl */ `
fn vsm_ordered_depth(depth: f32) -> u32 {
  let bits = bitcast<u32>(depth);
  return bits ^ select(0x80000000u, 0xffffffffu, (bits & 0x80000000u) != 0u);
}
fn vsm_decode_ordered_depth(ordered: u32) -> f32 {
  return bitcast<f32>(ordered ^ select(0xffffffffu, 0x80000000u, (ordered & 0x80000000u) != 0u));
}
`;
