import { GPU_FRAME_INSTANCE_WGSL } from "./GpuFrameInstanceAbi.js";

/**
 * Card G.3: `8x8` Dual-Bitmap `POPC` Variable-Slab (`0 / 16 / 32 B/px`) OpenPBR 1.1 Sparse Closure Pool ABI.
 *
 * Completely retires full-screen `RT3` (`31.64 MiB` @ 1080p) and `Scope 365 Extended HW MRT`
 * (`40 B > 32 B` WebGPU Core `maxColorAttachmentBytesPerSample`).
 *
 * All read-only consumers (`OpaqueDeferredLightingPass`, `SssrRuntime`, `EcpAuditReadback`) bind ONLY
 * one 16-byte-aligned `GPUBuffer` as `array<vec4u>` (`1` binding slot replacing `RT3` 1:1):
 *   - Meta Header (`vec4u[0..3]`, 64 B):
 *       vec4[0] = (tiles_x, tiles_y, headers_word_base=16, slab1_word_base)
 *       vec4[1] = (slab1_cap, slab2_word_base, slab2_cap, mixed_nodes_word_base)
 *       vec4[2] = (mixed_nodes_cap, mixed_tiles_word_base, slab1_cursor, slab2_cursor)
 *       vec4[3] = (mixed_node_cursor, mixed_tile_count, 1, 1)
 *   - Per-Tile Dual-Bitmap `POPC` Headers (`2 × vec4u` = 32 B/tile at `vec4` index `4 + tile_idx * 2`):
 *       hdr0 = (slab1_mask_lo, slab1_mask_hi, pool_base1, tile_closure_flags)
 *       hdr1 = (slab2_mask_lo, slab2_mask_hi, pool_base2, 0)
 *       Invariant: `mask2 ⊆ mask1` strictly enforced; `tile_closure_flags == 0u` => 0 B pool reads.
 *   - `Slab 1` Pool (`1 × vec4u` = 16 B/px at `(slab1_word_base >> 2) + idx1`):
 *       w0 = emissive_rgb9e5 (IEEE/DXGI shared-exponent HDR emissive)
 *       w1 = pack4x8unorm(coat_weight, encode_rough(coat_roughness), coat_darkening_delta, coat_eta_norm)
 *       w2 = (oct16_coat_normal & 0xffff) | (eon_diffuse_rough_u8 << 16) | (pixel_flags_u8 << 24)
 *       w3 = (coat_tint_rgb565 & 0xffff) | (canopy_atten_u8 << 16) | (thin_film_u8 << 24)
 *   - `Slab 2` Pool (`1 × vec4u` = 16 B/px at `(slab2_word_base >> 2) + idx2`, allocated ONLY when Slab 2 needed):
 *       w0 = pack4x8unorm(f82_tint_rgb, anisotropy_strength)
 *       w1 = (oct16_aniso_tangent & 0xffff) | (fuzz_weight_u8 << 16) | (fuzz_rough_u8 << 24)
 *       w2 = (fuzz_color_rgb565 & 0xffff) | (subsurface_thickness_u8 << 16) | (subsurface_power_u8 << 24)
 *       w3 = pack4x8unorm(translucency_rgb, translucency_weight)
 *   - Mixed-Tile Staging Nodes (`3 × vec4u` = 48 B/node, used ONLY for rare multi-bin mixed 8x8 tiles):
 *       v0 = (next_plus1, bit64 | (has_slab2 << 6) | ((tile_flags & 0xff) << 8), 0, 0)
 *       v1 = slab1, v2 = slab2
 *
 * Writer-only companion `closureCtrl` (`array<atomic<u32>>`, `~256 KiB` @ 1080p, `0 B` when no extended
 * materials, NEVER bound in lighting/SSSR consumers):
 *   - `[0..3]`: atomic cursors (`slab1_cursor`, `slab2_cursor`, `mixed_node_cursor`, `mixed_tile_count`)
 *   - `[4..5]`: indirect dispatch `(1, 1)` (indirect args at byte offset 12: `[mixed_tile_count, 1, 1]`)
 *   - `[6..7]`: `tile_count`, `mixed_tiles_list_base`
 *   - `[8 .. 8 + tile_count - 1]`: per-tile mixed head (`next_plus1` + bit31 staged flag in `mixed_flags`)
 *   - `[8 + tile_count .. + tile_count - 1]`: deduplicated `mixed_tiles[]` list.
 * Keeping data slabs & headers non-atomic `array<vec4u>` replaces 4.4M L2-bypassing scalar `atomicLoad/Store`s
 * with coalesced 128-bit `STG.128` / `LDG.128` L1-cached vector operations.
 */

export const SPARSE_CLOSURE_POOL_META_WORDS = 16;
export const SPARSE_CLOSURE_POOL_META_V4 = 4;
export const SPARSE_CLOSURE_POOL_META_BYTES = SPARSE_CLOSURE_POOL_META_WORDS * 4;
export const SPARSE_CLOSURE_TILE_HEADER_WORDS = 8;
export const SPARSE_CLOSURE_TILE_HEADER_V4 = 2;
export const SPARSE_CLOSURE_TILE_HEADER_BYTES = SPARSE_CLOSURE_TILE_HEADER_WORDS * 4;
export const SPARSE_CLOSURE_SLAB_WORDS = 4;
export const SPARSE_CLOSURE_SLAB_BYTES = SPARSE_CLOSURE_SLAB_WORDS * 4;
export const SPARSE_CLOSURE_MIXED_NODE_WORDS = 12;
export const SPARSE_CLOSURE_MIXED_NODE_V4 = 3;
export const SPARSE_CLOSURE_INDIRECT_BYTE_OFFSET = 13 * 4; // pool [13]=mixed_tile_count, [14]=1, [15]=1
export const SPARSE_CLOSURE_CTRL_META_WORDS = 8;
export const SPARSE_CLOSURE_CTRL_INDIRECT_BYTE_OFFSET = 3 * 4; // ctrl [3]=mixed_tile_count, [4]=1, [5]=1
export const OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING = 17;
export const NATIVE_MRT_CLOSURE_POOL_BINDING = 26;
export const NATIVE_MRT_CLOSURE_CTRL_BINDING = 27;

export const CLOSURE_TILE_FLAG_EMISSIVE = 1;
export const CLOSURE_TILE_FLAG_COAT = 2;
export const CLOSURE_TILE_FLAG_TRANSLUCENCY = 4;
export const CLOSURE_TILE_FLAG_CANOPY = 8;
export const CLOSURE_TILE_FLAG_EON = 16;
export const CLOSURE_TILE_FLAG_SLAB2 = 32;
export const CLOSURE_TILE_FLAG_MIXED_STAGED = 0x80000000;

export const CLOSURE_PIXEL_FLAG_EMISSIVE = 1;
export const CLOSURE_PIXEL_FLAG_COAT = 2;
export const CLOSURE_PIXEL_FLAG_TRANSLUCENCY = 4;
export const CLOSURE_PIXEL_FLAG_CANOPY = 8;
export const CLOSURE_PIXEL_FLAG_EON = 16;
export const CLOSURE_PIXEL_FLAG_THIN_FILM = 32;
export const CLOSURE_PIXEL_FLAG_SLAB2 = 64;
export const CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL = 128;

export interface SparseTileClosurePoolPlan {
  readonly enabled: boolean;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tileCount: number;
  readonly headersWordBase: number;
  readonly headerBytes: number;
  readonly slab1WordBase: number;
  readonly slab1Cap: number;
  readonly slab2WordBase: number;
  readonly slab2Cap: number;
  readonly mixedNodesWordBase: number;
  readonly mixedNodesCap: number;
  readonly mixedTilesWordBase: number;
  readonly mixedTilesCap: number;
  readonly totalBytes: number;
  readonly headerClearBytes: number;
  readonly ctrlBytes: number;
  readonly ctrlHeadClearBytes: number;
}

export function planSparseTileClosurePool(
  width: number,
  height: number,
  hasExtended: boolean,
  hasSlab2 = true,
  slab1RatioOverride?: number,
  slab2RatioOverride?: number
): SparseTileClosurePoolPlan {
  const tilesX = Math.ceil(width / 8);
  const tilesY = Math.ceil(height / 8);
  const tileCount = tilesX * tilesY;
  if (!hasExtended) {
    return Object.freeze({
      enabled: false,
      tilesX: 0,
      tilesY: 0,
      tileCount: 0,
      headersWordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      headerBytes: 0,
      slab1WordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      slab1Cap: 0,
      slab2WordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      slab2Cap: 0,
      mixedNodesWordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      mixedNodesCap: 0,
      mixedTilesWordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      mixedTilesCap: 0,
      totalBytes: 0,
      headerClearBytes: 0,
      ctrlBytes: 0,
      ctrlHeadClearBytes: 0
    });
  }
  const pixels = width * height;
  const headersWordBase = SPARSE_CLOSURE_POOL_META_WORDS;
  const headerWords = tileCount * SPARSE_CLOSURE_TILE_HEADER_WORDS;
  const slab1WordBase = headersWordBase + headerWords;
  // Bounded variable-slab capacity: 100% on small/close-up viewports (<= 300k px, <= 4.5 MiB) to guarantee
  // zero non-deterministic tile drops; 37.5% initial compact pool at 1080p+ (<= 13.8 MiB Slab 1 only = -56%
  // vs 31.64 MiB RT3) with async next-frame watermark growth up to 100% when full-screen clearcoat/emissive exceeds cap;
  // strictly 0 B when zero authored extended materials exist.
  const defaultRatio = pixels <= 300_000 ? 1.0 : 0.375;
  const s1Ratio = Math.min(1.0, Math.max(defaultRatio, slab1RatioOverride ?? defaultRatio));
  const s2Ratio = Math.min(1.0, Math.max(defaultRatio, slab2RatioOverride ?? defaultRatio));
  const slab1Cap = Math.min(pixels, Math.max(16384, Math.ceil(pixels * s1Ratio)));
  const slab2WordBase = slab1WordBase + slab1Cap * SPARSE_CLOSURE_SLAB_WORDS;
  // Allocate Slab 2 ONLY when Slab 2 materials (translucency/fuzz/aniso/F82) exist (0 B when absent!).
  const slab2Cap = hasSlab2 ? Math.min(pixels, Math.max(16384, Math.ceil(pixels * s2Ratio))) : 0;
  const mixedNodesWordBase = slab2WordBase + slab2Cap * SPARSE_CLOSURE_SLAB_WORDS;
  // With single-bin partial 8x8 tiles staying tile-aligned, mixed staging only serves true multi-bin tiles (<1%).
  const mixedRatio = pixels <= 300_000 ? 0.03125 : 0.01;
  const mixedNodesCap = Math.min(pixels, Math.max(4096, Math.ceil(pixels * mixedRatio)));
  const mixedTilesWordBase = mixedNodesWordBase + mixedNodesCap * SPARSE_CLOSURE_MIXED_NODE_WORDS;
  const mixedTilesCap = Math.min(tileCount, 65535);
  const totalWords = Math.ceil(mixedTilesWordBase / 4) * 4;
  // Companion atomic control buffer: 8 meta words + tileCount mixed-head words + mixedTilesCap list words.
  const ctrlWords = SPARSE_CLOSURE_CTRL_META_WORDS + tileCount + mixedTilesCap;
  const ctrlBytes = Math.ceil((ctrlWords * 4) / 16) * 16;
  return Object.freeze({
    enabled: true,
    tilesX,
    tilesY,
    tileCount,
    headersWordBase,
    headerBytes: headerWords * 4,
    slab1WordBase,
    slab1Cap,
    slab2WordBase,
    slab2Cap,
    mixedNodesWordBase,
    mixedNodesCap,
    mixedTilesWordBase,
    mixedTilesCap,
    totalBytes: totalWords * 4,
    headerClearBytes: headerWords * 4,
    ctrlBytes,
    ctrlHeadClearBytes: tileCount * 4
  });
}

export function sparseClosurePoolMetaWords(plan: SparseTileClosurePoolPlan): Uint32Array {
  const words = new Uint32Array(SPARSE_CLOSURE_POOL_META_WORDS);
  words[0] = plan.tilesX;
  words[1] = plan.tilesY;
  words[2] = plan.headersWordBase;
  words[3] = plan.slab1WordBase;
  words[4] = plan.slab1Cap;
  words[5] = plan.slab2WordBase;
  words[6] = plan.slab2Cap;
  words[7] = plan.mixedNodesWordBase;
  words[8] = plan.mixedNodesCap;
  words[9] = plan.mixedTilesWordBase;
  words[10] = 0; // slab1_cursor (mirrored from ctrl[0])
  words[11] = 0; // slab2_cursor (mirrored from ctrl[1])
  words[12] = 0; // mixed_node_cursor (mirrored from ctrl[2])
  words[13] = 0; // mixed_tile_count (mirrored from ctrl[3])
  words[14] = 1; // dispatch.y
  words[15] = 1; // dispatch.z
  return words;
}

export function sparseClosureCtrlInitWords(plan: SparseTileClosurePoolPlan): Uint32Array {
  const words = new Uint32Array(SPARSE_CLOSURE_CTRL_META_WORDS);
  words[0] = 0; // slab1_cursor
  words[1] = 0; // slab2_cursor
  words[2] = 0; // mixed_node_cursor
  words[3] = 0; // mixed_tile_count (dispatch.x at byte 12)
  words[4] = 1; // dispatch.y
  words[5] = 1; // dispatch.z
  words[6] = plan.tileCount;
  words[7] = SPARSE_CLOSURE_CTRL_META_WORDS + plan.tileCount; // mixed_tiles list base in ctrl
  return words;
}

export const SPARSE_CLOSURE_POOL_CODEC_WGSL = /* wgsl */ `
fn closure_pack_rgb565(c_in: vec3f) -> u32 {
  let c = clamp(c_in, vec3f(0.0), vec3f(1.0));
  let r = u32(round(c.r * 31.0)) & 31u;
  let g = u32(round(c.g * 63.0)) & 63u;
  let b = u32(round(c.b * 31.0)) & 31u;
  return r | (g << 5u) | (b << 11u);
}

fn closure_unpack_rgb565(p: u32) -> vec3f {
  let r = f32(p & 31u) * (1.0 / 31.0);
  let g = f32((p >> 5u) & 63u) * (1.0 / 63.0);
  let b = f32((p >> 11u) & 31u) * (1.0 / 31.0);
  return vec3f(r, g, b);
}

fn closure_popc_before(lo: u32, hi: u32, bit: u32) -> u32 {
  if (bit < 32u) {
    let mask = select((1u << bit) - 1u, 0u, bit == 0u);
    return countOneBits(lo & mask);
  }
  let sub = bit - 32u;
  let mask = select((1u << sub) - 1u, 0u, sub == 0u);
  return countOneBits(lo) + countOneBits(hi & mask);
}

fn closure_mask_has_bit(lo: u32, hi: u32, bit: u32) -> bool {
  if (bit < 32u) {
    return (lo & (1u << bit)) != 0u;
  }
  return (hi & (1u << (bit - 32u))) != 0u;
}
`;

/** Read-only 128-bit coalesced `vec4u` POPC closure pool decoder for Lighting, SSSR & ECP consumers.
 * Expects `deferred_closure_pool: array<vec4u>` and `DEFERRED_OCT_CODEC_WGSL` / `DEFERRED_RGB9E5_CODEC_WGSL`.
 * 2 coalesced 128-bit loads per extended pixel (tile header L1-broadcast across 64 lanes + 16 B Slab 1). */
export const SPARSE_CLOSURE_POOL_READ_WGSL = /* wgsl */ `
${SPARSE_CLOSURE_POOL_CODEC_WGSL}

struct ClosureSlab1Load {
  valid: bool,
  slab1: vec4u,
  header_v4: u32,
  bit: u32,
  pixel_flags: u32,
}

struct ClosureSlab2Load {
  valid: bool,
  slab2: vec4u,
}

fn closure_pool_active() -> bool {
  return deferred_closure_pool[0u].x != 0u;
}

fn closure_pool_load_slab1(pixel: vec2u) -> ClosureSlab1Load {
  let meta0 = deferred_closure_pool[0u];
  let tiles_x = meta0.x;
  if (tiles_x == 0u) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let h0 = deferred_closure_pool[h_v4];
  if ((h0.w & 0x7fffffffu) == 0u) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  }
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  if (!closure_mask_has_bit(h0.x, h0.y, bit)) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  }
  let idx1 = h0.z + closure_popc_before(h0.x, h0.y, bit);
  let s1_cap = deferred_closure_pool[1u].x;
  if (idx1 >= s1_cap) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  }
  let s1 = deferred_closure_pool[(meta0.w >> 2u) + idx1];
  return ClosureSlab1Load(true, s1, h_v4, bit, (s1.z >> 24u) & 255u);
}

fn closure_pool_load_slab2(s1: ClosureSlab1Load) -> ClosureSlab2Load {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2}u) == 0u) {
    return ClosureSlab2Load(false, vec4u(0u));
  }
  let meta1 = deferred_closure_pool[1u];
  let s2_cap = meta1.z;
  if (s2_cap == 0u) {
    return ClosureSlab2Load(false, vec4u(0u));
  }
  let h1 = deferred_closure_pool[s1.header_v4 + 1u];
  if (!closure_mask_has_bit(h1.x, h1.y, s1.bit)) {
    return ClosureSlab2Load(false, vec4u(0u));
  }
  let idx2 = h1.z + closure_popc_before(h1.x, h1.y, s1.bit);
  if (idx2 >= s2_cap) {
    return ClosureSlab2Load(false, vec4u(0u));
  }
  let s2 = deferred_closure_pool[(meta1.y >> 2u) + idx2];
  return ClosureSlab2Load(true, s2);
}

fn closure_slab1_emissive(s1: ClosureSlab1Load) -> vec3f {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_EMISSIVE}u) == 0u) {
    return vec3f(0.0);
  }
  return deferred_unpack_rgb9e5(s1.slab1.x);
}

fn closure_slab1_coat_weight(s1: ClosureSlab1Load) -> f32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) {
    return 0.0;
  }
  return unpack4x8unorm(s1.slab1.y).x;
}

fn closure_slab1_coat_roughness(s1: ClosureSlab1Load) -> f32 {
  return deferred_decode_roughness(unpack4x8unorm(s1.slab1.y).y);
}

fn closure_slab1_coat_darkening(s1: ClosureSlab1Load) -> f32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) {
    return 1.0;
  }
  return unpack4x8unorm(s1.slab1.y).z;
}

fn closure_slab1_coat_ior(s1: ClosureSlab1Load) -> f32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) {
    return 1.5;
  }
  return 1.0 + unpack4x8unorm(s1.slab1.y).w * 1.5;
}

fn closure_slab1_coat_normal(s1: ClosureSlab1Load, base_mapped_normal: vec3f) -> vec3f {
  if ((s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL}u) != 0u) {
    return base_mapped_normal;
  }
  return deferred_unpack_oct8(s1.slab1.z & 0xffffu);
}

fn closure_slab1_coat_tint(s1: ClosureSlab1Load) -> vec3f {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) {
    return vec3f(1.0);
  }
  return closure_unpack_rgb565(s1.slab1.w & 0xffffu);
}

fn closure_slab1_canopy_atten(s1: ClosureSlab1Load) -> f32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_CANOPY}u) == 0u) {
    return 1.0;
  }
  return f32((s1.slab1.w >> 16u) & 255u) * (1.0 / 255.0);
}

fn closure_slab1_eon_roughness(s1: ClosureSlab1Load) -> f32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_EON}u) == 0u) {
    return 0.0;
  }
  return f32((s1.slab1.z >> 16u) & 255u) * (1.0 / 255.0);
}

fn closure_slab1_thin_film_nm(s1: ClosureSlab1Load) -> f32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM}u) == 0u) {
    return 0.0;
  }
  return f32((s1.slab1.w >> 24u) & 255u) * (1200.0 / 255.0);
}

fn closure_slab2_f82_tint(s2: ClosureSlab2Load) -> vec3f {
  if (!s2.valid) {
    return vec3f(1.0);
  }
  return unpack4x8unorm(s2.slab2.x).rgb;
}

fn closure_slab2_anisotropy_strength(s2: ClosureSlab2Load) -> f32 {
  if (!s2.valid) {
    return 0.0;
  }
  return unpack4x8unorm(s2.slab2.x).a;
}

fn closure_slab2_aniso_tangent(s2: ClosureSlab2Load, fallback: vec3f) -> vec3f {
  if (!s2.valid) {
    return fallback;
  }
  let t = deferred_unpack_oct8(s2.slab2.y & 0xffffu);
  let len2 = dot(t, t);
  return select(fallback, t * inverseSqrt(max(len2, 1.0e-12)), len2 > 1.0e-8);
}

fn closure_slab2_fuzz_weight(s2: ClosureSlab2Load) -> f32 {
  if (!s2.valid) {
    return 0.0;
  }
  return f32((s2.slab2.y >> 16u) & 255u) * (1.0 / 255.0);
}

fn closure_slab2_fuzz_roughness(s2: ClosureSlab2Load) -> f32 {
  if (!s2.valid) {
    return 0.5;
  }
  return f32((s2.slab2.y >> 24u) & 255u) * (1.0 / 255.0);
}

fn closure_slab2_fuzz_color(s2: ClosureSlab2Load) -> vec3f {
  if (!s2.valid) {
    return vec3f(1.0);
  }
  return closure_unpack_rgb565(s2.slab2.z & 0xffffu);
}

fn closure_slab2_thin_film_weight(s1: ClosureSlab1Load, s2: ClosureSlab2Load) -> f32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM}u) == 0u) {
    return 0.0;
  }
  if (!s2.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_TRANSLUCENCY}u) != 0u) {
    return 1.0;
  }
  return f32((s2.slab2.z >> 16u) & 255u) * (1.0 / 255.0);
}

fn closure_slab2_thin_film_ior(s1: ClosureSlab1Load, s2: ClosureSlab2Load) -> f32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM}u) == 0u) {
    return 1.3;
  }
  if (!s2.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_TRANSLUCENCY}u) != 0u) {
    return 1.3;
  }
  return 1.0 + f32((s2.slab2.z >> 24u) & 255u) * (1.5 / 255.0);
}

fn closure_slab2_translucency_color(s2: ClosureSlab2Load) -> vec3f {
  return unpack4x8unorm(s2.slab2.w).rgb;
}

fn closure_slab2_translucency_weight(s2: ClosureSlab2Load) -> f32 {
  if (!s2.valid) {
    return 0.0;
  }
  return unpack4x8unorm(s2.slab2.w).a;
}

fn closure_slab2_subsurface_thickness(s2: ClosureSlab2Load) -> f32 {
  return f32((s2.slab2.z >> 16u) & 255u) * (1.0 / 255.0);
}

fn closure_slab2_subsurface_power(s2: ClosureSlab2Load) -> f32 {
  return 0.5 + f32((s2.slab2.z >> 24u) & 255u) * (63.5 / 255.0);
}
`;

/** Workgroup-cooperative 8x8 Dual-Bitmap POPC closure writer for Pass 1 (`NativeSurface/GBuffer`).
 * Expects `SPARSE_CLOSURE_POOL_CODEC_WGSL` (via `DEFERRED_PACK_MRT_WGSL`),
 * `deferred_closure_pool: array<vec4u>` (coalesced 128-bit L1-cached data/header writes), and
 * `deferred_closure_ctrl: array<atomic<u32>>` (4 global atomic cursors + rare mixed-tile heads).
 * - Single-bin full & partial 8x8 tiles (99%+): 1 global atomic per tile, coalesced `vec4u` header & slab stores.
 * - Rare multi-bin mixed 8x8 tiles (<1%): pushes to bounded staging list compacted by `TileClosureCompactMixed`. */
export const SPARSE_CLOSURE_POOL_WRITE_WGSL = /* wgsl */ `
var<workgroup> wg_cl_tiles_x: u32;
var<workgroup> wg_cl_meta0: vec4u;
var<workgroup> wg_cl_meta1: vec4u;
var<workgroup> wg_cl_m1_lo: atomic<u32>;
var<workgroup> wg_cl_m1_hi: atomic<u32>;
var<workgroup> wg_cl_m2_lo: atomic<u32>;
var<workgroup> wg_cl_m2_hi: atomic<u32>;
var<workgroup> wg_cl_tflags: atomic<u32>;
var<workgroup> wg_cl_base1: u32;
var<workgroup> wg_cl_base2: u32;
var<workgroup> wg_cl_ok1: u32;
var<workgroup> wg_cl_ok2: u32;
var<workgroup> wg_cl_tile_idx: u32;

fn closure_pool_emit_workgroup(
  lane: u32,
  is_uniform_tile: bool,
  pixel: vec2u,
  has_slab1: bool,
  has_slab2: bool,
  tile_flags: u32,
  slab1: vec4u,
  slab2: vec4u
) {
  if (lane == 0u) {
    let m0 = deferred_closure_pool[0u];
    let t0_idx = (pixel.y >> 3u) * m0.x + (pixel.x >> 3u);
    let prev_clear = m0.x == 0u || !is_uniform_tile ||
      (deferred_closure_pool[${SPARSE_CLOSURE_POOL_META_V4}u + t0_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u].w & 0x7fffffffu) == 0u;
    let eff_u = is_uniform_tile && prev_clear;
    wg_cl_tiles_x = (m0.x & 0x7fffffffu) | select(0u, 0x80000000u, eff_u);
    wg_cl_tile_idx = t0_idx;
    wg_cl_meta0 = m0;
    wg_cl_meta1 = deferred_closure_pool[1u];
    atomicStore(&wg_cl_m1_lo, 0u);
    atomicStore(&wg_cl_m1_hi, 0u);
    atomicStore(&wg_cl_m2_lo, 0u);
    atomicStore(&wg_cl_m2_hi, 0u);
    atomicStore(&wg_cl_tflags, 0u);
    wg_cl_ok1 = 0u;
    wg_cl_ok2 = 0u;
  }
  let packed_tx = workgroupUniformLoad(&wg_cl_tiles_x);
  let tiles_x = packed_tx & 0x7fffffffu;
  if (tiles_x == 0u) {
    return;
  }
  let eff_uniform = (packed_tx & 0x80000000u) != 0u;
  let meta0 = wg_cl_meta0;
  let meta1 = wg_cl_meta1;
  let s1_v4_base = meta0.w >> 2u;
  let s1_cap = meta1.x;
  let s2_v4_base = meta1.y >> 2u;
  let s2_cap = meta1.z;
  let eff_s2 = has_slab1 && has_slab2 && s2_cap != 0u;
  let tile_bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);

  if (eff_uniform) {
    if (has_slab1) {
      if (tile_bit < 32u) {
        atomicOr(&wg_cl_m1_lo, 1u << tile_bit);
      } else {
        atomicOr(&wg_cl_m1_hi, 1u << (tile_bit - 32u));
      }
      atomicOr(&wg_cl_tflags, tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2));
      if (eff_s2) {
        if (tile_bit < 32u) {
          atomicOr(&wg_cl_m2_lo, 1u << tile_bit);
        } else {
          atomicOr(&wg_cl_m2_hi, 1u << (tile_bit - 32u));
        }
      }
    }
    workgroupBarrier();
    let m1_lo = atomicLoad(&wg_cl_m1_lo);
    let m1_hi = atomicLoad(&wg_cl_m1_hi);
    let m2_lo = atomicLoad(&wg_cl_m2_lo);
    let m2_hi = atomicLoad(&wg_cl_m2_hi);
    if (lane == 0u && (m1_lo | m1_hi) != 0u) {
      let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
      let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
      let b1 = atomicAdd(&deferred_closure_ctrl[0u], c1);
      if (b1 + c1 <= s1_cap) {
        wg_cl_base1 = b1;
        wg_cl_ok1 = 1u;
        var b2 = 0u;
        var ok2 = 0u;
        if (c2 != 0u && s2_cap != 0u) {
          b2 = atomicAdd(&deferred_closure_ctrl[1u], c2);
          if (b2 + c2 <= s2_cap) {
            wg_cl_base2 = b2;
            ok2 = 1u;
          }
        }
        wg_cl_ok2 = ok2;
        let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + wg_cl_tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        let tf = atomicLoad(&wg_cl_tflags) & select(~${CLOSURE_TILE_FLAG_SLAB2}u, 0x7fffffffu, ok2 != 0u);
        deferred_closure_pool[h_v4] = vec4u(m1_lo, m1_hi, b1, tf);
        deferred_closure_pool[h_v4 + 1u] = vec4u(
          select(0u, m2_lo, ok2 != 0u),
          select(0u, m2_hi, ok2 != 0u),
          select(0u, b2, ok2 != 0u),
          0u
        );
      }
    }
    workgroupBarrier();
    if (has_slab1 && wg_cl_ok1 != 0u) {
      let idx1 = wg_cl_base1 + closure_popc_before(m1_lo, m1_hi, tile_bit);
      deferred_closure_pool[s1_v4_base + idx1] = slab1;
      if (eff_s2 && wg_cl_ok2 != 0u) {
        let idx2 = wg_cl_base2 + closure_popc_before(m2_lo, m2_hi, tile_bit);
        deferred_closure_pool[s2_v4_base + idx2] = slab2;
      }
    }
    return;
  }

  // Rare multi-bin mixed 8x8 tile: push onto tile's bounded linked list; compacted into exact POPC order by TileClosureCompactMixed.
  if (has_slab1) {
    let mixed_v4_base = meta1.w >> 2u;
    let mixed_cap = deferred_closure_pool[2u].x;
    let node_idx = atomicAdd(&deferred_closure_ctrl[2u], 1u);
    if (node_idx < mixed_cap) {
      let n_v4 = mixed_v4_base + node_idx * ${SPARSE_CLOSURE_MIXED_NODE_V4}u;
      let eff_flags = (tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2)) & 0xffu;
      let prev = atomicExchange(&deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_META_WORDS}u + tile_idx], node_idx + 1u);
      deferred_closure_pool[n_v4] = vec4u(
        prev,
        (tile_bit & 63u) | select(0u, 64u, eff_s2) | (eff_flags << 8u),
        0u,
        0u
      );
      deferred_closure_pool[n_v4 + 1u] = slab1;
      if (eff_s2) {
        deferred_closure_pool[n_v4 + 2u] = slab2;
      }
      if (prev == 0u) {
        let mt = atomicAdd(&deferred_closure_ctrl[3u], 1u);
        let list_base = atomicLoad(&deferred_closure_ctrl[7u]);
        if (mt < 65535u) {
          atomicStore(&deferred_closure_ctrl[list_base + mt], tile_idx);
        }
      }
    }
  }
}
`;

/**
 * Standalone `NativeSurface/TileClosureCompactMixed` compute shader (`@workgroup_size(64)`).
 * Dispatched indirectly via `closure_ctrl` byte offset 12 (`x = mixed_tile_count, y = 1, z = 1`):
 * - `0.000 ms` when 0 multi-bin mixed extended tiles exist (99%+ of frames).
 * - Compacts each rare multi-bin mixed tile's staged pixels into contiguous `Slab 1 / Slab 2` POPC slices
 *   with coalesced 128-bit `vec4u` reads/writes before lighting/SSSR consumers run.
 */
export const TILE_CLOSURE_COMPACT_MIXED_WGSL = /* wgsl */ `
${SPARSE_CLOSURE_POOL_CODEC_WGSL}

@group(0) @binding(0) var<storage, read_write> pool: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> ctrl: array<atomic<u32>>;

var<workgroup> wg_active: u32;
var<workgroup> wg_tile: u32;
var<workgroup> wg_old_h0: vec4u;
var<workgroup> wg_old_h1: vec4u;
var<workgroup> wg_m1_lo: u32;
var<workgroup> wg_m1_hi: u32;
var<workgroup> wg_m2_lo: u32;
var<workgroup> wg_m2_hi: u32;
var<workgroup> wg_base1: u32;
var<workgroup> wg_base2: u32;
var<workgroup> wg_ok1: u32;
var<workgroup> wg_ok2: u32;
var<workgroup> wg_slab1: array<vec4u, 64>;
var<workgroup> wg_slab2: array<vec4u, 64>;

@compute @workgroup_size(64)
fn compact_mixed_tiles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    let mixed_count = min(atomicLoad(&ctrl[3u]), 65535u);
    wg_active = select(0u, 1u, group.x < mixed_count);
  }
  if (workgroupUniformLoad(&wg_active) == 0u) {
    return;
  }
  let meta0 = pool[0u];
  let meta1 = pool[1u];
  let meta2 = pool[2u];
  let s1_v4_base = meta0.w >> 2u;
  let s1_cap = meta1.x;
  let s2_v4_base = meta1.y >> 2u;
  let s2_cap = meta1.z;
  let mixed_v4_base = meta1.w >> 2u;
  let mixed_cap = meta2.x;

  if (lane == 0u) {
    let list_base = atomicLoad(&ctrl[7u]);
    let tile_idx = atomicLoad(&ctrl[list_base + group.x]);
    wg_tile = tile_idx;
    let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
    wg_old_h0 = pool[h_v4];
    wg_old_h1 = pool[h_v4 + 1u];
  }
  workgroupBarrier();

  // Losslessly unpack any existing Phase-1 direct POPC pixels in parallel across all 64 lanes before overlaying mixed nodes.
  let old_h0 = wg_old_h0;
  let old_h1 = wg_old_h1;
  let has_old = (old_h0.w & 0x7fffffffu) != 0u;
  if (has_old && closure_mask_has_bit(old_h0.x, old_h0.y, lane)) {
    let old_idx1 = old_h0.z + closure_popc_before(old_h0.x, old_h0.y, lane);
    if (old_idx1 < s1_cap) {
      wg_slab1[lane] = pool[s1_v4_base + old_idx1];
    }
    if ((old_h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && s2_cap != 0u && closure_mask_has_bit(old_h1.x, old_h1.y, lane)) {
      let old_idx2 = old_h1.z + closure_popc_before(old_h1.x, old_h1.y, lane);
      if (old_idx2 < s2_cap) {
        wg_slab2[lane] = pool[s2_v4_base + old_idx2];
      }
    }
  }
  workgroupBarrier();

  if (lane == 0u) {
    let tile_idx = wg_tile;
    let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
    var cur = atomicLoad(&ctrl[${SPARSE_CLOSURE_CTRL_META_WORDS}u + tile_idx]);
    var m1_lo = select(0u, old_h0.x, has_old);
    var m1_hi = select(0u, old_h0.y, has_old);
    var m2_lo = select(0u, old_h1.x, has_old && (old_h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && s2_cap != 0u);
    var m2_hi = select(0u, old_h1.y, has_old && (old_h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && s2_cap != 0u);
    var tflags = select(0u, old_h0.w & 0x7fffffffu, has_old);
    var seen_lo = 0u;
    var seen_hi = 0u;
    var steps = 0u;
    while (cur != 0u && steps < 128u) {
      let node_idx = cur - 1u;
      if (node_idx >= mixed_cap) {
        break;
      }
      let n_v4 = mixed_v4_base + node_idx * ${SPARSE_CLOSURE_MIXED_NODE_V4}u;
      let hdr = pool[n_v4];
      let next_p1 = hdr.x;
      let node_meta = hdr.y;
      let bit = node_meta & 63u;
      let has_s2 = ((node_meta & 64u) != 0u) && (s2_cap != 0u);
      let nf = (node_meta >> 8u) & 255u;
      let already = closure_mask_has_bit(seen_lo, seen_hi, bit);
      if (!already) {
        if (bit < 32u) { seen_lo |= (1u << bit); m1_lo |= (1u << bit); } else { seen_hi |= (1u << (bit - 32u)); m1_hi |= (1u << (bit - 32u)); }
        tflags |= nf;
        wg_slab1[bit] = pool[n_v4 + 1u];
        if (has_s2) {
          if (bit < 32u) { m2_lo |= (1u << bit); } else { m2_hi |= (1u << (bit - 32u)); }
          wg_slab2[bit] = pool[n_v4 + 2u];
        } else {
          if (bit < 32u) { m2_lo &= ~(1u << bit); } else { m2_hi &= ~(1u << (bit - 32u)); }
        }
      }
      cur = next_p1;
      steps += 1u;
    }
    wg_m1_lo = m1_lo;
    wg_m1_hi = m1_hi;
    wg_m2_lo = m2_lo;
    wg_m2_hi = m2_hi;
    wg_ok1 = 0u;
    wg_ok2 = 0u;
    let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
    let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
    if (c1 != 0u) {
      let b1 = atomicAdd(&ctrl[0u], c1);
      if (b1 + c1 <= s1_cap) {
        wg_base1 = b1;
        wg_ok1 = 1u;
        var b2 = 0u;
        var ok2 = 0u;
        if (c2 != 0u && s2_cap != 0u) {
          b2 = atomicAdd(&ctrl[1u], c2);
          if (b2 + c2 <= s2_cap) {
            wg_base2 = b2;
            ok2 = 1u;
          }
        }
        wg_ok2 = ok2;
        pool[h_v4] = vec4u(m1_lo, m1_hi, b1, tflags & select(~${CLOSURE_TILE_FLAG_SLAB2}u, 0x7fffffffu, ok2 != 0u));
        pool[h_v4 + 1u] = vec4u(
          select(0u, m2_lo, ok2 != 0u),
          select(0u, m2_hi, ok2 != 0u),
          select(0u, b2, ok2 != 0u),
          0u
        );
      } else {
        pool[h_v4] = vec4u(0u);
        pool[h_v4 + 1u] = vec4u(0u);
      }
    } else {
      pool[h_v4] = vec4u(0u);
    }
  }
  workgroupBarrier();

  if (wg_ok1 != 0u && closure_mask_has_bit(wg_m1_lo, wg_m1_hi, lane)) {
    let idx1 = wg_base1 + closure_popc_before(wg_m1_lo, wg_m1_hi, lane);
    pool[s1_v4_base + idx1] = wg_slab1[lane];
    if (wg_ok2 != 0u && closure_mask_has_bit(wg_m2_lo, wg_m2_hi, lane)) {
      let idx2 = wg_base2 + closure_popc_before(wg_m2_lo, wg_m2_hi, lane);
      pool[s2_v4_base + idx2] = wg_slab2[lane];
    }
  }
}
`;

/**
 * Lock-free fragment-stage writer for `Scheme 2B Extended-Sparse HW MRT` (`16 B RT0..RT2 <= 32 B` Core WebGPU,
 * `RT3 = 0 B`). Runs strictly AFTER `depthCompare == "equal"` + Card G.4a `winner_vis == expected_vis` guard:
 * - Fast path (99.9%+): reads tile header pre-allocated by `TileClosurePreAlloc` and performs a single
 *   non-atomic coalesced 128-bit `vec4u` store directly into the exact POPC `Slab 1 / Slab 2` slot.
 * - Fallback (<0.1%, mixed HW+SW tile or HZB Phase-2 recovery): pushes onto lock-free `mixed` staging list,
 *   losslessly merged & compacted by `NativeSurface/TileClosureCompactMixed`.
 */
export const SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL = /* wgsl */ `
fn closure_pool_write_fragment(
  pixel: vec2u,
  has_slab1: bool,
  has_slab2: bool,
  tile_flags: u32,
  slab1: vec4u,
  slab2: vec4u
) {
  let meta0 = deferred_closure_pool[0u];
  let tiles_x = meta0.x;
  if (tiles_x == 0u) {
    return;
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let tile_bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let h0 = deferred_closure_pool[h_v4];
  let meta1 = deferred_closure_pool[1u];
  if ((h0.w & 0x7fffffffu) != 0u && closure_mask_has_bit(h0.x, h0.y, tile_bit)) {
    let idx1 = h0.z + closure_popc_before(h0.x, h0.y, tile_bit);
    if (idx1 < meta1.x) {
      // If a material slot dynamically evaluated has_slab1=false on this texel (e.g. black emissive map),
      // write zeroed slab (pflags=0) so any downstream read stays cleanly neutral.
      deferred_closure_pool[(meta0.w >> 2u) + idx1] = select(vec4u(0u), slab1, has_slab1);
    }
    if (meta1.z != 0u && (h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u) {
      let h1 = deferred_closure_pool[h_v4 + 1u];
      if (closure_mask_has_bit(h1.x, h1.y, tile_bit)) {
        let idx2 = h1.z + closure_popc_before(h1.x, h1.y, tile_bit);
        if (idx2 < meta1.z) {
          deferred_closure_pool[(meta1.y >> 2u) + idx2] = select(vec4u(0u), slab2, has_slab1 && has_slab2);
        }
      }
    }
    return;
  }
  if (has_slab1) {
    let eff_s2 = has_slab2 && meta1.z != 0u;
    let mixed_v4_base = meta1.w >> 2u;
    let mixed_cap = deferred_closure_pool[2u].x;
    let node_idx = atomicAdd(&deferred_closure_ctrl[2u], 1u);
    if (node_idx < mixed_cap) {
      let n_v4 = mixed_v4_base + node_idx * ${SPARSE_CLOSURE_MIXED_NODE_V4}u;
      let eff_flags = (tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2)) & 0xffu;
      let prev = atomicExchange(&deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_META_WORDS}u + tile_idx], node_idx + 1u);
      deferred_closure_pool[n_v4] = vec4u(
        prev,
        (tile_bit & 63u) | select(0u, 64u, eff_s2) | (eff_flags << 8u),
        0u,
        0u
      );
      deferred_closure_pool[n_v4 + 1u] = slab1;
      if (eff_s2) {
        deferred_closure_pool[n_v4 + 2u] = slab2;
      }
      if (prev == 0u) {
        let mt = atomicAdd(&deferred_closure_ctrl[3u], 1u);
        let list_base = atomicLoad(&deferred_closure_ctrl[7u]);
        if (mt < 65535u) {
          atomicStore(&deferred_closure_ctrl[list_base + mt], tile_idx);
        }
      }
    }
  }
}
`;

/**
 * Lightweight 8x8 tile POPC pre-allocator (`~0.04 ms` @ 1080p) for `Scheme 2B Extended-Sparse HW MRT`.
 * Scans `visibility` (`rg32uint`) after Depth+ID & SW Merge; for every unmixed 8x8 tile containing
 * large-triangle Extended-Sparse HW MRT winners (zero SW/compute VisBuffer pixels in the same tile),
 * allocates exact `POPC` Slab 1/2 base offsets with 1 atomic/tile and writes the 32 B tile header so
 * the subsequent HW fragment pass writes `Slab 1/2` completely lock-free with zero atomics.
 * Mixed HW+SW edge tiles are left zeroed so both writers stage cleanly into `TileClosureCompactMixed`.
 */
export const TILE_CLOSURE_PRE_ALLOC_WGSL = /* wgsl */ `
${GPU_FRAME_INSTANCE_WGSL}

struct TileClosurePreAllocSettings {
  width: u32,
  height: u32,
  tiles_x: u32,
  tiles_y: u32,
}

@group(0) @binding(0) var<uniform> settings: TileClosurePreAllocSettings;
@group(0) @binding(1) var visibility: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(3) var<storage, read> raster_directory: array<vec4u>;
@group(0) @binding(4) var<storage, read_write> pool: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> ctrl: array<atomic<u32>>;

var<workgroup> wg_m1_lo: atomic<u32>;
var<workgroup> wg_m1_hi: atomic<u32>;
var<workgroup> wg_m2_lo: atomic<u32>;
var<workgroup> wg_m2_hi: atomic<u32>;
var<workgroup> wg_tflags: atomic<u32>;
var<workgroup> wg_has_sw: atomic<u32>;

@compute @workgroup_size(8, 8)
fn pre_alloc_extended_tiles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    atomicStore(&wg_m1_lo, 0u);
    atomicStore(&wg_m1_hi, 0u);
    atomicStore(&wg_m2_lo, 0u);
    atomicStore(&wg_m2_hi, 0u);
    atomicStore(&wg_tflags, 0u);
    atomicStore(&wg_has_sw, 0u);
  }
  workgroupBarrier();

  let pixel = group.xy * 8u + lid.xy;
  let meta0 = pool[0u];
  let meta1 = pool[1u];
  let tiles_x = meta0.x;
  let s1_cap = meta1.x;
  let s2_cap = meta1.z;

  if (tiles_x != 0u && pixel.x < settings.width && pixel.y < settings.height) {
    let vis = textureLoad(visibility, vec2i(pixel), 0).xy;
    if (!(vis.x == 0xffffffffu && vis.y == 0xffffffffu)) {
      // Bit 31 (VIEW_GEOMETRY_KEY_MRT_BIT = 0x80000000u) marks HW MRT winners vs SW/compute VisBuffer pixels.
      if ((vis.y & 0x80000000u) == 0u) {
        atomicStore(&wg_has_sw, 1u);
      } else {
        let inst_slot = vis.x;
        if (inst_slot < arrayLength(&frame_instances)) {
          let mat_slot = hot_instance_material(frame_instances[inst_slot]);
          if (mat_slot < arrayLength(&raster_directory)) {
            let rflags = raster_directory[mat_slot].z;
            if ((rflags & 16u) != 0u) {
              let bit = (lid.y << 3u) | lid.x;
              if (bit < 32u) {
                atomicOr(&wg_m1_lo, 1u << bit);
              } else {
                atomicOr(&wg_m1_hi, 1u << (bit - 32u));
              }
              let tf_hint = max((rflags >> 6u) & 31u, 1u);
              let want_s2 = ((rflags & 32u) != 0u) && s2_cap != 0u;
              atomicOr(&wg_tflags, tf_hint | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, want_s2));
              if (want_s2) {
                if (bit < 32u) {
                  atomicOr(&wg_m2_lo, 1u << bit);
                } else {
                  atomicOr(&wg_m2_hi, 1u << (bit - 32u));
                }
              }
            }
          }
        }
      }
    }
  }
  workgroupBarrier();

  if (lane == 0u && tiles_x != 0u && group.x < settings.tiles_x && group.y < settings.tiles_y && atomicLoad(&wg_has_sw) == 0u) {
    let m1_lo = atomicLoad(&wg_m1_lo);
    let m1_hi = atomicLoad(&wg_m1_hi);
    if ((m1_lo | m1_hi) != 0u) {
      let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
      let b1 = atomicAdd(&ctrl[0u], c1);
      if (b1 + c1 <= s1_cap) {
        let m2_lo = atomicLoad(&wg_m2_lo);
        let m2_hi = atomicLoad(&wg_m2_hi);
        let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
        var b2 = 0u;
        var ok2 = 0u;
        if (c2 != 0u && s2_cap != 0u) {
          b2 = atomicAdd(&ctrl[1u], c2);
          if (b2 + c2 <= s2_cap) {
            ok2 = 1u;
          }
        }
        let tile_idx = group.y * tiles_x + group.x;
        let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        let tf = atomicLoad(&wg_tflags) & select(~${CLOSURE_TILE_FLAG_SLAB2}u, 0x7fffffffu, ok2 != 0u);
        pool[h_v4] = vec4u(m1_lo, m1_hi, b1, tf);
        pool[h_v4 + 1u] = vec4u(
          select(0u, m2_lo, ok2 != 0u),
          select(0u, m2_hi, ok2 != 0u),
          select(0u, b2, ok2 != 0u),
          0u
        );
      }
    }
  }
}
`;
