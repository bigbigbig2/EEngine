import { GPU_FRAME_INSTANCE_WGSL } from "./GpuFrameInstanceAbi.js";

/**
 * R0.19 / Card G.3: `8x8` Direct-64 + Dual-Bitmap Variable-Slab (`0 / 16 / 32 B/px`) OpenPBR 1.1 Sparse Closure Pool ABI.
 *
 * Completely retires full-screen `RT3` (`31.64 MiB` @ 1080p when no extended materials exist) and
 * `Scope 365 Extended HW MRT` (`40 B > 32 B` WebGPU Core `maxColorAttachmentBytesPerSample`), while
 * guaranteeing **lossless Frame-1 coverage** (zero silent drops on Slab 1, Slab 2, mixed tiles, or
 * viewports with `> 65,535` tiles, and zero next-frame watermark growth).
 *
 * All read-only consumers (`OpaqueDeferredLightingPass`, `InlineVbao`, `SssrRuntime`, `EcpAuditReadback`)
 * bind ONLY one 16-byte-aligned `GPUBuffer` as `array<vec4u>` (`1` binding slot replacing `RT3` 1:1):
 *   - Meta Header (`vec4u[0..3]`, 64 B):
 *       vec4[0] = (tiles_x, tiles_y, headers_word_base=16, slab1_word_base)
 *       vec4[1] = (slab1_cap, slab2_word_base, slab2_cap, mixed_nodes_word_base)
 *       vec4[2] = (mixed_nodes_cap=0, mixed_tiles_word_base, slab1_cursor, slab2_cursor)
 *       vec4[3] = (0, mixed_tile_count, 1, 1)
 *   - Per-Tile Dual-Bitmap Headers (`2 × vec4u` = 32 B/tile at `vec4` index `4 + tile_idx * 2`):
 *       hdr0 = (slab1_mask_lo, slab1_mask_hi, pool_base1, tile_closure_flags | DIRECT_64)
 *       hdr1 = (slab2_mask_lo, slab2_mask_hi, pool_base2, DIRECT_64_if_slab2)
 *       Invariant: `mask2 ⊆ mask1` strictly enforced; `tile_closure_flags == 0u` => 0 B pool reads.
 *       Bit 31 (`CLOSURE_TILE_FLAG_DIRECT_64 = 0x80000000`) selects wait-free direct tile addressing
 *       (`idx = pool_base + bit`, disjoint `[tile_idx*64 .. tile_idx*64+63]`) with zero overflow;
 *       bit 31 == 0 remains supported for packed POPC headers (`idx = pool_base + popc_before(mask, bit)`).
 *   - `Slab 1` Pool (`1 × vec4u` = 16 B/px, `tileCount * 64` slots when `hasExtended`, `0 B` otherwise):
 *       w0 = emissive_rgb9e5 (IEEE/DXGI shared-exponent HDR emissive)
 *       w1 = pack4x8unorm(coat_weight, encode_rough(coat_roughness), coat_darkening_delta, coat_eta_norm)
 *       w2 = (oct16_coat_normal & 0xffff) | (eon_diffuse_rough_u8 << 16) | (pixel_flags_u8 << 24)
 *       w3 = (coat_tint_rgb565 & 0xffff) | (canopy_atten_u8 << 16) | (thin_film_u8 << 24)
 *   - `Slab 2` Pool (`1 × vec4u` = 16 B/px, `tileCount * 64` slots ONLY when `hasSlab2`, `0 B` otherwise):
 *       w0 = pack4x8unorm(f82_tint_rgb, anisotropy_strength)
 *       w1 = (oct16_aniso_tangent & 0xffff) | (fuzz_weight_u8 << 16) | (fuzz_rough_u8 << 24)
 *       w2 = (fuzz_color_rgb565 & 0xffff) | (subsurface_thickness_u8 << 16) | (subsurface_power_u8 << 24)
 *       w3 = pack4x8unorm(translucency_rgb, translucency_weight)
 *
 * Writer-only companion `closureCtrl` (`array<atomic<u32>>`, `0 B` when `!hasExtended`, NEVER bound in consumers):
 *   - `[0..3]`: per-frame cleared atomic counters (`slab1_cursor`, `slab2_cursor`, `reserved=0`, `mixed_tile_count`)
 *   - `[4..5]`: reserved constants `(1, 1)`
 *   - `[6..7]`: `tile_count`, `mixed_tiles_list_base`
 *   - `[8..10]`: per-frame cleared 2D indirect dispatch args `(dispatch_x, dispatch_y, dispatch_z)` at byte offset 32
 *     (`dispatch_x <= 256`, `dispatch_y = ceil(ceil(mixed_tile_count / 64) / 256)`, `dispatch_z = 1`; `(0,0,0)` when idle)
 *   - `[11]`: padding
 *   - `[12 .. 12 + tile_count * 6 - 1]`: per-frame cleared wait-free mixed tile state (`registered, m1_lo, m1_hi, m2_lo, m2_hi, tflags`)
 *   - `[list_base .. list_base + tile_count - 1]`: deduplicated `mixed_tiles[]` list (no 65,535 cap).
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
export const SPARSE_CLOSURE_INDIRECT_BYTE_OFFSET = 13 * 4; // legacy pool meta mirror [13]=mixed_tile_count, [14]=1, [15]=1
export const SPARSE_CLOSURE_CTRL_META_WORDS = 8;
export const SPARSE_CLOSURE_CTRL_INDIRECT_WORDS = 8;
export const SPARSE_CLOSURE_CTRL_INDIRECT_BYTE_OFFSET = SPARSE_CLOSURE_CTRL_INDIRECT_WORDS * 4; // ctrl [8..10] = (dispatch_x, dispatch_y, dispatch_z)
export const SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET = 12;
export const SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS = 6; // [registered, m1_lo, m1_hi, m2_lo, m2_hi, tflags]
export const SPARSE_CLOSURE_DISPATCH_X_STRIDE = 256;
export const OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING = 17;
export const NATIVE_MRT_CLOSURE_POOL_BINDING = 26;
export const NATIVE_MRT_CLOSURE_CTRL_BINDING = 27;

export const CLOSURE_TILE_FLAG_EMISSIVE = 1;
export const CLOSURE_TILE_FLAG_COAT = 2;
export const CLOSURE_TILE_FLAG_TRANSLUCENCY = 4;
export const CLOSURE_TILE_FLAG_CANOPY = 8;
export const CLOSURE_TILE_FLAG_EON = 16;
export const CLOSURE_TILE_FLAG_SLAB2 = 32;
export const CLOSURE_TILE_FLAG_DIRECT_64 = 0x80000000;
export const CLOSURE_TILE_FLAG_MIXED_STAGED = CLOSURE_TILE_FLAG_DIRECT_64;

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
  hasSlab2 = true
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
  const headersWordBase = SPARSE_CLOSURE_POOL_META_WORDS;
  const headerWords = tileCount * SPARSE_CLOSURE_TILE_HEADER_WORDS;
  const slab1WordBase = headersWordBase + headerWords;
  // R0.19: First-frame lossless Direct-64 backing (`tileCount * 64` disjoint slots).
  // Every tile `t` owns `[t*64 .. t*64+63]`: zero silent drops at 100% Slab 1/Slab 2/mixed coverage on Frame 1,
  // zero next-frame watermark growth, 0 B mixed-node linked-list staging, 0 B Slab 2 when `!hasSlab2`, and 0 B when `!hasExtended`.
  const maxTilePixels = tileCount * 64;
  const slab1Cap = maxTilePixels;
  const slab2WordBase = slab1WordBase + slab1Cap * SPARSE_CLOSURE_SLAB_WORDS;
  const slab2Cap = hasSlab2 ? maxTilePixels : 0;
  const mixedNodesWordBase = slab2WordBase + slab2Cap * SPARSE_CLOSURE_SLAB_WORDS;
  const mixedNodesCap = 0;
  const mixedTilesWordBase = mixedNodesWordBase;
  // Uncapped deduplicated mixed tile list (supports arbitrary >65,535 tile viewports via 2D indirect dispatch).
  const mixedTilesCap = tileCount;
  const totalWords = Math.ceil(mixedTilesWordBase / 4) * 4;
  // Companion atomic control buffer:
  //   [0..7]   meta words (ctrl[0..3] cleared per frame; ctrl[6]=tileCount, ctrl[7]=listBase)
  //   [8..11]  2D indirect dispatch args (dispatch_x, dispatch_y, dispatch_z, pad) — cleared per frame
  //   [12..]   per-tile 6-word wait-free mixed accumulator — cleared per frame
  //   [list..] tileCount deduplicated mixed tile indices
  const ctrlPerFrameClearWords =
    (SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET - SPARSE_CLOSURE_CTRL_META_WORDS) +
    tileCount * SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS;
  const ctrlWords = SPARSE_CLOSURE_CTRL_META_WORDS + ctrlPerFrameClearWords + mixedTilesCap;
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
    ctrlHeadClearBytes: ctrlPerFrameClearWords * 4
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
  words[12] = 0; // reserved (mirrored from ctrl[2])
  words[13] = 0; // mixed_tile_count (mirrored from ctrl[3])
  words[14] = 1; // legacy constant y
  words[15] = 1; // legacy constant z
  return words;
}

export function sparseClosureCtrlInitWords(plan: SparseTileClosurePoolPlan): Uint32Array {
  const words = new Uint32Array(SPARSE_CLOSURE_CTRL_META_WORDS);
  words[0] = 0; // slab1_cursor
  words[1] = 0; // slab2_cursor
  words[2] = 0; // reserved
  words[3] = 0; // mixed_tile_count
  words[4] = 1; // reserved constant
  words[5] = 1; // reserved constant
  words[6] = plan.tileCount;
  words[7] =
    SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET +
    plan.tileCount * SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS; // mixed_tiles list base in ctrl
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
  let is_direct = (h0.w & ${CLOSURE_TILE_FLAG_DIRECT_64}u) != 0u;
  let idx1 = h0.z + select(closure_popc_before(h0.x, h0.y, bit), bit, is_direct);
  let s1_cap = deferred_closure_pool[1u].x;
  if (idx1 >= s1_cap) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  }
  let s1 = deferred_closure_pool[(meta0.w >> 2u) + idx1];
  let pflags = (s1.z >> 24u) & 255u;
  if (pflags == 0u) {
    return ClosureSlab1Load(false, vec4u(0u), h_v4, bit, 0u);
  }
  return ClosureSlab1Load(true, s1, h_v4, bit, pflags);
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
  let is_direct2 = (h1.w & ${CLOSURE_TILE_FLAG_DIRECT_64}u) != 0u;
  let idx2 = h1.z + select(closure_popc_before(h1.x, h1.y, s1.bit), s1.bit, is_direct2);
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

/** Workgroup-cooperative 8x8 Direct-64 closure writer for Pass 1 (`NativeSurface/GBuffer`).
 * Expects `SPARSE_CLOSURE_POOL_CODEC_WGSL` (via `DEFERRED_PACK_MRT_WGSL`),
 * `deferred_closure_pool: array<vec4u>` (coalesced 128-bit L1-cached data/header writes), and
 * `deferred_closure_ctrl: array<atomic<u32>>` (live counters, 2D indirect args & wait-free per-tile masks).
 * - Single-bin full & partial 8x8 tiles: 1 atomic counter update per tile, coalesced sequential `vec4u` stores.
 * - Multi-bin / HW+SW mixed 8x8 tiles: wait-free direct slot writes + atomic tile mask merge via `TileClosureCompactMixed`
 *   (zero linked lists, zero overflow drops on Frame 1, 2D indirect dispatch safe beyond 65,535 tiles). */
export const SPARSE_CLOSURE_POOL_WRITE_WGSL = /* wgsl */ `
var<workgroup> wg_cl_tiles_x: u32;
var<workgroup> wg_cl_meta0: vec4u;
var<workgroup> wg_cl_meta1: vec4u;
var<workgroup> wg_cl_m1_lo: atomic<u32>;
var<workgroup> wg_cl_m1_hi: atomic<u32>;
var<workgroup> wg_cl_m2_lo: atomic<u32>;
var<workgroup> wg_cl_m2_hi: atomic<u32>;
var<workgroup> wg_cl_tflags: atomic<u32>;
var<workgroup> wg_cl_ok1: u32;
var<workgroup> wg_cl_ok2: u32;
var<workgroup> wg_cl_tile_idx: u32;

fn closure_pool_stage_mixed_pixel(
  tile_idx: u32,
  tile_bit: u32,
  s1_v4_base: u32,
  s1_cap: u32,
  s2_v4_base: u32,
  s2_cap: u32,
  eff_s2: bool,
  tile_flags: u32,
  slab1: vec4u,
  slab2: vec4u
) {
  let idx = tile_idx * 64u + tile_bit;
  if (idx >= s1_cap) {
    return;
  }
  deferred_closure_pool[s1_v4_base + idx] = slab1;
  let write_s2 = eff_s2 && idx < s2_cap;
  if (write_s2) {
    deferred_closure_pool[s2_v4_base + idx] = slab2;
  }
  let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  if (tile_bit < 32u) {
    atomicOr(&deferred_closure_ctrl[st + 1u], 1u << tile_bit);
  } else {
    atomicOr(&deferred_closure_ctrl[st + 2u], 1u << (tile_bit - 32u));
  }
  if (write_s2) {
    if (tile_bit < 32u) {
      atomicOr(&deferred_closure_ctrl[st + 3u], 1u << tile_bit);
    } else {
      atomicOr(&deferred_closure_ctrl[st + 4u], 1u << (tile_bit - 32u));
    }
  }
  let eff_flags = (tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, write_s2)) & 0xffu;
  atomicOr(&deferred_closure_ctrl[st + 5u], max(eff_flags, 1u));
  if (atomicLoad(&deferred_closure_ctrl[st]) == 0u) {
    if (atomicExchange(&deferred_closure_ctrl[st], 1u) == 0u) {
      let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
      let mt = atomicAdd(&deferred_closure_ctrl[3u], 1u);
      if (mt < tile_cap) {
        let list_base = atomicLoad(&deferred_closure_ctrl[7u]);
        atomicStore(&deferred_closure_ctrl[list_base + mt], tile_idx);
        let tile_wg = mt >> 6u;
        atomicMax(
          &deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS}u],
          min(tile_wg + 1u, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u)
        );
        atomicMax(
          &deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 1}u],
          (tile_wg >> 8u) + 1u
        );
        atomicStore(&deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 2}u], 1u);
      }
    }
  }
}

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
    let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
    let in_tile_bounds = m0.x != 0u && t0_idx < tile_cap;
    let st0 = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + t0_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
    let prev_clear = !in_tile_bounds || !is_uniform_tile || (
      (deferred_closure_pool[${SPARSE_CLOSURE_POOL_META_V4}u + t0_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u].w & 0x7fffffffu) == 0u &&
      atomicLoad(&deferred_closure_ctrl[st0]) == 0u
    );
    let eff_u = is_uniform_tile && in_tile_bounds && prev_clear;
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
      let eff_tf = max(tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2), 1u);
      atomicOr(&wg_cl_tflags, eff_tf);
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
      let base_slot = wg_cl_tile_idx * 64u;
      if (base_slot + 64u <= s1_cap) {
        let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
        let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
        atomicAdd(&deferred_closure_ctrl[0u], c1);
        wg_cl_ok1 = 1u;
        let has_s2_tile = c2 != 0u && s2_cap != 0u && (base_slot + 64u <= s2_cap);
        if (has_s2_tile) {
          atomicAdd(&deferred_closure_ctrl[1u], c2);
        }
        wg_cl_ok2 = select(0u, 1u, has_s2_tile);
        let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + wg_cl_tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        let tf = (atomicLoad(&wg_cl_tflags) & select(~${CLOSURE_TILE_FLAG_SLAB2}u, 0x7fffffffu, has_s2_tile)) | ${CLOSURE_TILE_FLAG_DIRECT_64}u;
        deferred_closure_pool[h_v4] = vec4u(m1_lo, m1_hi, base_slot, tf);
        deferred_closure_pool[h_v4 + 1u] = vec4u(
          select(0u, m2_lo, has_s2_tile),
          select(0u, m2_hi, has_s2_tile),
          select(0u, base_slot, has_s2_tile),
          select(0u, ${CLOSURE_TILE_FLAG_DIRECT_64}u, has_s2_tile)
        );
      }
    }
    workgroupBarrier();
    if (has_slab1 && wg_cl_ok1 != 0u) {
      let slot = wg_cl_tile_idx * 64u + tile_bit;
      deferred_closure_pool[s1_v4_base + slot] = slab1;
      if (eff_s2 && wg_cl_ok2 != 0u) {
        deferred_closure_pool[s2_v4_base + slot] = slab2;
      }
    }
    return;
  }

  // Wait-free Direct-64 mixed tile write: zero linked-list cap, zero overflow drops on Frame 1.
  if (has_slab1) {
    closure_pool_stage_mixed_pixel(
      tile_idx,
      tile_bit,
      s1_v4_base,
      s1_cap,
      s2_v4_base,
      s2_cap,
      eff_s2,
      tile_flags,
      slab1,
      slab2
    );
  }
}
`;

/**
 * Standalone `NativeSurface/TileClosureCompactMixed` compute shader (`@workgroup_size(64)`).
 * Dispatched indirectly via `closure_ctrl` byte offset 32 (`dispatch_x <= 256`, `dispatch_y`, `dispatch_z = 1`):
 * - `0.000 ms` (`0, 0, 0` indirect args) when 0 multi-bin mixed extended tiles exist.
 * - 1 thread per mixed tile (64 mixed tiles/workgroup): merges per-tile atomic bitmasks & flags with any
 *   existing Direct-64 header and updates live `slab1_cursor / slab2_cursor` with zero data copying or drops.
 */
export const TILE_CLOSURE_COMPACT_MIXED_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> pool: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> ctrl: array<atomic<u32>>;

@compute @workgroup_size(64)
fn compact_mixed_tiles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile_cap = atomicLoad(&ctrl[6u]);
  let mixed_count = min(atomicLoad(&ctrl[3u]), tile_cap);
  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let mixed_idx = (linear_wg << 6u) + lane;
  if (mixed_idx >= mixed_count) {
    return;
  }
  let list_base = atomicLoad(&ctrl[7u]);
  let tile_idx = atomicLoad(&ctrl[list_base + mixed_idx]);
  if (tile_idx >= tile_cap) {
    return;
  }
  let meta1 = pool[1u];
  let s1_cap = meta1.x;
  let s2_cap = meta1.z;
  let base_slot = tile_idx * 64u;
  if (base_slot + 64u > s1_cap) {
    return;
  }

  let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  let add_m1_lo = atomicLoad(&ctrl[st + 1u]);
  let add_m1_hi = atomicLoad(&ctrl[st + 2u]);
  let add_m2_lo = atomicLoad(&ctrl[st + 3u]);
  let add_m2_hi = atomicLoad(&ctrl[st + 4u]);
  let add_tf = atomicLoad(&ctrl[st + 5u]) & 0x7fffffffu;

  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let old_h0 = pool[h_v4];
  let old_h1 = pool[h_v4 + 1u];
  let has_old = (old_h0.w & 0x7fffffffu) != 0u;
  let old_m1_lo = select(0u, old_h0.x, has_old);
  let old_m1_hi = select(0u, old_h0.y, has_old);
  let old_has_s2 = has_old && (old_h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && s2_cap != 0u;
  let old_m2_lo = select(0u, old_h1.x, old_has_s2);
  let old_m2_hi = select(0u, old_h1.y, old_has_s2);
  let old_tf = select(0u, old_h0.w & 0x7fffffffu, has_old);

  let m1_lo = old_m1_lo | add_m1_lo;
  let m1_hi = old_m1_hi | add_m1_hi;
  let can_s2 = s2_cap != 0u && (base_slot + 64u <= s2_cap);
  let m2_lo = select(0u, (old_m2_lo | add_m2_lo) & m1_lo, can_s2);
  let m2_hi = select(0u, (old_m2_hi | add_m2_hi) & m1_hi, can_s2);

  let new_c1 = countOneBits(add_m1_lo & ~old_m1_lo) + countOneBits(add_m1_hi & ~old_m1_hi);
  let new_c2 = countOneBits(m2_lo & ~old_m2_lo) + countOneBits(m2_hi & ~old_m2_hi);
  if (new_c1 != 0u) {
    atomicAdd(&ctrl[0u], new_c1);
  }
  if (new_c2 != 0u) {
    atomicAdd(&ctrl[1u], new_c2);
  }
  let has_s2 = (m2_lo | m2_hi) != 0u;
  let tf = (max(old_tf | add_tf, 1u) & select(~${CLOSURE_TILE_FLAG_SLAB2}u, 0x7fffffffu, has_s2)) | ${CLOSURE_TILE_FLAG_DIRECT_64}u;
  if ((m1_lo | m1_hi) != 0u) {
    pool[h_v4] = vec4u(m1_lo, m1_hi, base_slot, tf);
    pool[h_v4 + 1u] = vec4u(
      select(0u, m2_lo, has_s2),
      select(0u, m2_hi, has_s2),
      select(0u, base_slot, has_s2),
      select(0u, ${CLOSURE_TILE_FLAG_DIRECT_64}u, has_s2)
    );
  } else {
    pool[h_v4] = vec4u(0u);
    pool[h_v4 + 1u] = vec4u(0u);
  }
}
`;

/**
 * Lock-free fragment-stage writer for `Scheme 2B Extended-Sparse HW MRT` (`16 B RT0..RT2 <= 32 B` Core WebGPU,
 * `RT3 = 0 B`). Runs strictly AFTER `depthCompare == "equal"` + Card G.4a `winner_vis == expected_vis` guard:
 * - Fast path (99.9%+): reads tile header pre-allocated by `TileClosurePreAlloc` and performs a single
 *   non-atomic coalesced 128-bit `vec4u` store directly into the exact Direct-64 `Slab 1 / Slab 2` slot.
 * - Fallback (<0.1%, mixed HW+SW tile or HZB Phase-2 recovery): wait-free Direct-64 store + atomic tile mask
 *   registration finalized by `NativeSurface/TileClosureCompactMixed` (zero linked-list cap or silent drops).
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
  let eff_s2 = has_slab1 && has_slab2 && meta1.z != 0u;
  if ((h0.w & 0x7fffffffu) != 0u && closure_mask_has_bit(h0.x, h0.y, tile_bit)) {
    let h1 = deferred_closure_pool[h_v4 + 1u];
    let s2_prealloc = !eff_s2 || ((h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && closure_mask_has_bit(h1.x, h1.y, tile_bit));
    if (s2_prealloc) {
      let is_direct1 = (h0.w & ${CLOSURE_TILE_FLAG_DIRECT_64}u) != 0u;
      let idx1 = h0.z + select(closure_popc_before(h0.x, h0.y, tile_bit), tile_bit, is_direct1);
      if (idx1 < meta1.x) {
        // If a material slot dynamically evaluated has_slab1=false on this texel (e.g. black emissive map),
        // write zeroed slab (pflags=0) so any downstream read stays cleanly neutral.
        deferred_closure_pool[(meta0.w >> 2u) + idx1] = select(vec4u(0u), slab1, has_slab1);
      }
      if (meta1.z != 0u && (h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && closure_mask_has_bit(h1.x, h1.y, tile_bit)) {
        let is_direct2 = (h1.w & ${CLOSURE_TILE_FLAG_DIRECT_64}u) != 0u;
        let idx2 = h1.z + select(closure_popc_before(h1.x, h1.y, tile_bit), tile_bit, is_direct2);
        if (idx2 < meta1.z) {
          deferred_closure_pool[(meta1.y >> 2u) + idx2] = select(vec4u(0u), slab2, eff_s2);
        }
      }
      return;
    }
  }
  if (has_slab1) {
    let idx = tile_idx * 64u + tile_bit;
    if (idx >= meta1.x) {
      return;
    }
    deferred_closure_pool[(meta0.w >> 2u) + idx] = slab1;
    let write_s2 = eff_s2 && idx < meta1.z;
    if (write_s2) {
      deferred_closure_pool[(meta1.y >> 2u) + idx] = slab2;
    }
    let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
    if (tile_bit < 32u) {
      atomicOr(&deferred_closure_ctrl[st + 1u], 1u << tile_bit);
    } else {
      atomicOr(&deferred_closure_ctrl[st + 2u], 1u << (tile_bit - 32u));
    }
    if (write_s2) {
      if (tile_bit < 32u) {
        atomicOr(&deferred_closure_ctrl[st + 3u], 1u << tile_bit);
      } else {
        atomicOr(&deferred_closure_ctrl[st + 4u], 1u << (tile_bit - 32u));
      }
    }
    let eff_flags = (tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, write_s2)) & 0xffu;
    atomicOr(&deferred_closure_ctrl[st + 5u], max(eff_flags, 1u));
    if (atomicLoad(&deferred_closure_ctrl[st]) == 0u) {
      if (atomicExchange(&deferred_closure_ctrl[st], 1u) == 0u) {
        let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
        let mt = atomicAdd(&deferred_closure_ctrl[3u], 1u);
        if (mt < tile_cap) {
          let list_base = atomicLoad(&deferred_closure_ctrl[7u]);
          atomicStore(&deferred_closure_ctrl[list_base + mt], tile_idx);
          let tile_wg = mt >> 6u;
          atomicMax(
            &deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS}u],
            min(tile_wg + 1u, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u)
          );
          atomicMax(
            &deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 1}u],
            (tile_wg >> 8u) + 1u
          );
          atomicStore(&deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 2}u], 1u);
        }
      }
    }
  }
}
`;

/**
 * Lightweight 8x8 Direct-64 tile header pre-allocator (`~0.04 ms` @ 1080p) for `Scheme 2B Extended-Sparse HW MRT`.
 * Scans `visibility` (`rg32uint`) after Depth+ID & SW Merge; for every unmixed 8x8 tile containing
 * large-triangle Extended-Sparse HW MRT winners (zero SW/compute VisBuffer pixels in the same tile),
 * writes the 32 B Direct-64 tile header (`base_slot = tile_idx * 64`) so the subsequent HW fragment pass
 * writes `Slab 1/2` completely lock-free with zero atomics and zero overflow drops.
 * Mixed HW+SW edge tiles are left zeroed so both writers merge losslessly via `TileClosureCompactMixed`.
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
      let tile_idx = group.y * tiles_x + group.x;
      let base_slot = tile_idx * 64u;
      if (base_slot + 64u <= s1_cap) {
        let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
        atomicAdd(&ctrl[0u], c1);
        let m2_lo = atomicLoad(&wg_m2_lo);
        let m2_hi = atomicLoad(&wg_m2_hi);
        let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
        let has_s2 = c2 != 0u && s2_cap != 0u && (base_slot + 64u <= s2_cap);
        if (has_s2) {
          atomicAdd(&ctrl[1u], c2);
        }
        let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        let tf = (atomicLoad(&wg_tflags) & select(~${CLOSURE_TILE_FLAG_SLAB2}u, 0x7fffffffu, has_s2)) | ${CLOSURE_TILE_FLAG_DIRECT_64}u;
        pool[h_v4] = vec4u(m1_lo, m1_hi, base_slot, tf);
        pool[h_v4 + 1u] = vec4u(
          select(0u, m2_lo, has_s2),
          select(0u, m2_hi, has_s2),
          select(0u, base_slot, has_s2),
          select(0u, ${CLOSURE_TILE_FLAG_DIRECT_64}u, has_s2)
        );
      }
    }
  }
}
`;
