import { GPU_FRAME_INSTANCE_WGSL } from "./GpuFrameInstanceAbi.js";
import { FINAL_PIXEL_DIRECTORY_WGSL } from "./FinalPixelAbi.js";
import { nativePublicationAccessors } from "./NativePublicationAbi.js";

/**
 * R0.19 / Card G.3: `8x8` Dual-Bitmap Pure-POPC Variable-Slab (`0 / 16 / 32 B/px`) OpenPBR 1.1
 * Sparse Tile Closure Pool ABI with Count-Prefix & Same-Frame Wave Spill.
 *
 * Completely retires full-screen `RT3` (`31.64 MiB` @ 1080p) and `Scope 365 Extended HW MRT`
 * (`40 B > 32 B` WebGPU Core `maxColorAttachmentBytesPerSample`) while simultaneously guaranteeing:
 *   1. True sparse VRAM (`0 B` when `!hasExtended`, `0 B` Slab 2 when `!hasSlab2`, `~4.94 / 8.90 MiB`
 *      at 1080p vs `31.64 MiB` RT3 & `64.3 MiB` dense — NO full-screen `tileCount * 64` allocation).
 *   2. Strict WebGPU Core `maxStorageBufferBindingSize` (`128 MiB`) compliance even at 4K/8K
 *      (`35.60 MiB << 128 MiB` at `3840x2160` Slab 1 + Slab 2, dynamically clamped to device limits).
 *   3. Lossless Frame-1 coverage (ZERO silent drops, ZERO next-frame watermark growth): tiles that
 *      exceed the per-wave sparse pool spill via Count-Prefix into disjoint same-frame waves `1..W-1`.
 *   4. Single canonical pure-POPC addressing format (`idx = h.base + closure_popc_before(lo, hi, bit)`)
 *      with ZERO legacy Direct-64 vs POPC dual-branch fallback.
 *
 * All read-only consumers (`OpaqueDeferredLightingPass`, `InlineVbao`, `SssrRuntime`, `EcpAuditReadback`)
 * bind ONLY one 16-byte-aligned `GPUBuffer` as `array<vec4u>` (`1` binding slot replacing `RT3` 1:1):
 *   - Meta Header (`vec4u[0..3]`, 64 B):
 *       vec4[0] = (tiles_x, tiles_y, headers_word_base=16, slab1_word_base)
 *       vec4[1] = (slab1_cap, slab2_word_base, slab2_cap, mixed_nodes_word_base)
 *       vec4[2] = (eon_word_base_or_zero, mixed_tiles_word_base, total_s1_committed, total_s2_committed)
 *       vec4[3] = (total_waves_executed, last_wave_active_tiles, 1, wave0_mode=1 legacy / 2 full single slab)
 *   - Per-Tile Dual-Bitmap Pure-POPC Headers (`2 x vec4u` = 32 B/tile at `vec4` index `4 + tile_idx * 2`):
 *       hdr0 = (slab1_mask_lo, slab1_mask_hi, pool_base1, tile_closure_flags)
 *       hdr1 = (slab2_mask_lo, slab2_mask_hi, pool_base2, 0)
 *       Invariant: `mask2 ⊆ mask1` strictly enforced; `tile_closure_flags == 0u` => 0 B pool reads.
 *   - `Slab 1` Pool (`1 x vec4u` = 16 B/px, sparse `slab1Cap` slots when `hasExtended`, `0 B` otherwise):
 *       w0 = emissive_rgb9e5 (IEEE/DXGI shared-exponent HDR emissive)
 *       w1 = pack4x8unorm(coat_weight, encode_rough(coat_roughness), coat_darkening_delta, coat_eta_norm)
 *       w2 = (oct16_coat_normal & 0xffff) | (eon_diffuse_rough_u8 << 16) | (pixel_flags_u8 << 24)
 *       w3 = (coat_tint_rgb565 & 0xffff) | (canopy_atten_u8 << 16) | (thin_film_u8 << 24)
 *   - `Slab 2` Pool (`1 x vec4u` = 16 B/px, sparse `slab2Cap` slots ONLY when `hasSlab2`, `0 B` otherwise):
 *       w0 = pack4x8unorm(f82_tint_rgb, anisotropy_strength)
 *       w1 = (oct16_aniso_tangent & 0xffff) | (fuzz_weight_u8 << 16) | (fuzz_rough_u8 << 24)
 *       w2 = (fuzz_color_rgb565 & 0xffff) | (subsurface_thickness_u8 << 16) | (subsurface_power_u8 << 24)
 *       w3 = pack4x8unorm(translucency_rgb, translucency_weight)
 *
 * Writer/Wave-Spill companion `closureCtrl` (`array<atomic<u32>>`, `0 B` when `!hasExtended`):
 *   - `[0..3]`:   per-frame cleared atomic counters (`slab1_cursor`, `slab2_cursor`, `spill_count_a`, `wave_active_count`)
 *   - `[4..7]`:   static layout offsets (`spill_list_a_base`, `spill_list_b_base`, `tile_count`, `wave_tiles_base`)
 *   - `[8..10]`:  per-frame cleared 2D indirect mirror (`spill_plan_dx, dy, dz`) at byte offset 32
 *   - `[11]`:     per-frame cleared `spill_count_b` (ping-pong spill list counter)
 *   - `[12..14]`: per-frame cleared wave scratch (`prev_wave_active_snapshot`, `spill_in_snapshot`, `reserved`)
 *   - `[15]`:     per-frame cleared `total_waves_executed`
 *   - `[16..19]`: per-frame cleared telemetry (`total_s1_committed`, `total_s2_committed`, `wave0_spilled_tiles`, `parity`)
 *   - `[20 .. 20 + tileCount * 6 - 1]`: per-frame cleared 6-word tile state (`state, m1_lo, m1_hi, m2_lo, m2_hi, tflags`)
 *                 `state`: 0 = empty, 1 = active in current wave, 2 = spill pending, 3 = completed
 *   - `[wave_tiles_base ..]`:   `tileCount` active tile indices for current wave (no 65,535 cap)
 *   - `[spill_list_a_base ..]`: `tileCount` spilled tile indices (ping-pong bank A)
 *   - `[spill_list_b_base ..]`: `tileCount` spilled tile indices (ping-pong bank B)
 */

export const SPARSE_CLOSURE_POOL_META_WORDS = 16;
export const SPARSE_CLOSURE_POOL_META_V4 = 4;
export const SPARSE_CLOSURE_POOL_META_BYTES = SPARSE_CLOSURE_POOL_META_WORDS * 4;
export const SPARSE_CLOSURE_TILE_HEADER_WORDS = 8;
export const SPARSE_CLOSURE_TILE_HEADER_V4 = 2;
export const SPARSE_CLOSURE_TILE_HEADER_BYTES = SPARSE_CLOSURE_TILE_HEADER_WORDS * 4;
export const SPARSE_CLOSURE_SLAB_WORDS = 4;
export const SPARSE_CLOSURE_SLAB_BYTES = SPARSE_CLOSURE_SLAB_WORDS * 4;
export const SPARSE_CLOSURE_CTRL_META_WORDS = 8;
export const SPARSE_CLOSURE_CTRL_INDIRECT_WORDS = 8;
export const SPARSE_CLOSURE_CTRL_INDIRECT_BYTE_OFFSET = SPARSE_CLOSURE_CTRL_INDIRECT_WORDS * 4;
export const SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET = 20;
export const SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS = 6; // [state, m1_lo, m1_hi, m2_lo, m2_hi, tflags]
export const SPARSE_CLOSURE_DISPATCH_X_STRIDE = 256;

/** Dedicated 80 B `STORAGE | INDIRECT | COPY_DST` buffer layout (zero indirect/storage aliasing):
 *   - byte  0 (words  0..2):  `clear_prev_wave_headers` 2D indirect args (64 tiles/wg)
 *   - byte 16 (words  4..6):  `plan_spill_wave` 2D indirect args (64 tiles/wg)
 *   - byte 32 (words  8..10): `wave_tile` 2D indirect args (1 wg/tile, shared by Wave Local & Env Resolve)
 *   - byte 48 (words 12..14): `wave_coat_tile` 2D indirect args (0,0,0 when wave has 0 COAT tiles; gates VBAO & Half-GI)
 *   - byte 64 (words 16..18): `wave_full_route_tile` 2D indirect args */
export const SPARSE_CLOSURE_WAVE_INDIRECT_BYTES = 80;
export const SPARSE_CLOSURE_WAVE_CLEAR_INDIRECT_OFFSET = 0;
export const SPARSE_CLOSURE_WAVE_PLAN_INDIRECT_OFFSET = 16;
export const SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET = 32;
export const SPARSE_CLOSURE_WAVE_COAT_INDIRECT_OFFSET = 48;
export const SPARSE_CLOSURE_WAVE_FULL_ROUTE_INDIRECT_OFFSET = 64;

/** True sparse per-wave ratio: 12.5% of viewport pixels per wave.
 *  - 1080p (`!hasSlab2`): 4.94 MiB (-84.4% vs 31.64 MiB RT3, -92.3% vs 64.3 MiB dense)
 *  - 1080p (`hasSlab2`):  8.90 MiB (-71.9% vs 31.64 MiB RT3, -86.2% vs 64.3 MiB dense)
 *  - 4K    (`hasSlab2`): 35.60 MiB (27.8% of WebGPU Core 128 MiB `maxStorageBufferBindingSize`)
 *  - Covers 1%–12.5% extended scenes in 1 single wave (0 spill); covers 100% coverage in `<= 8` waves.
 *  - Matching `slab2Cap == slab1Cap` when `hasSlab2` guarantees (by `mask2 ⊆ mask1 => c2 <= c1`)
 *    that Slab 2 can NEVER overflow before Slab 1, proving `maxWaves <= 8` across all pixel layouts. */
export const SPARSE_CLOSURE_DEFAULT_SLAB1_RATIO = 0.125;
export const SPARSE_CLOSURE_DEFAULT_SLAB2_RATIO = 0.125;
export const SPARSE_CLOSURE_DEFAULT_MAX_STORAGE_BYTES = 128 * 1024 * 1024;

export const OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING = 17;
export const NATIVE_MRT_CLOSURE_POOL_BINDING = 26;
export const NATIVE_MRT_CLOSURE_CTRL_BINDING = 27;

export const CLOSURE_TILE_FLAG_EMISSIVE = 1;
export const CLOSURE_TILE_FLAG_COAT = 2;
export const CLOSURE_TILE_FLAG_TRANSLUCENCY = 4;
export const CLOSURE_TILE_FLAG_CANOPY = 8;
export const CLOSURE_TILE_FLAG_THIN_FILM = 16;
export const CLOSURE_TILE_FLAG_SLAB2 = 32;
export const CLOSURE_TILE_FLAG_INDEPENDENT = 64;
/** Set strictly by `pre_alloc_extended_tiles` when spilling a tile after recording its complete 64-px masks
 *  into `ctrl[st + 1..5]`, allowing Scheme 2B HW MRT `closure_pool_write_fragment` to skip spilled tiles in 1 load. */
export const CLOSURE_TILE_FLAG_PREALLOC_COMPLETE = 128;
/** Marks a tile containing a fractional-F90 pixel so LocalLightTileCull only pre-routes pure independent tiles. */
export const CLOSURE_TILE_FLAG_F90 = 256;

export const CLOSURE_PIXEL_FLAG_EMISSIVE = 1;
export const CLOSURE_PIXEL_FLAG_COAT = 2;
export const CLOSURE_PIXEL_FLAG_TRANSLUCENCY = 4;
export const CLOSURE_PIXEL_FLAG_CANOPY = 8;
export const CLOSURE_PIXEL_FLAG_INDEPENDENT = 16;
export const CLOSURE_PIXEL_FLAG_THIN_FILM = 32;
export const CLOSURE_PIXEL_FLAG_SLAB2 = 64;
export const CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL = 128;

export interface SparseTileClosurePoolOptions {
  /** Device `Math.min(maxBufferSize, maxStorageBufferBindingSize)` cap (defaults to 128 MiB Core). */
  readonly maxStorageBytes?: number;
  /** Independent u8 plane; absent on non-EON publications. */
  readonly hasEon?: boolean;
  readonly hasF90Tail?:boolean;
  /** True only when a material requires a real extension record, not EON alone. */
  readonly hasSlab1?: boolean;
  /** Optional explicit Slab 1 per-wave ratio override in `(0, 1]` (defaults to `0.125`). */
  readonly slab1Ratio?: number;
  /** Optional explicit Slab 2 per-wave ratio override in `(0, 1]` (defaults to `slab1Ratio` when `hasSlab2`). */
  readonly slab2Ratio?: number;
  /** Previous fully consumed actual Slab1 demand, used only for a single-slab default plan. Advisory, never a bound on the next frame. */
  readonly observedSingleSlabPixels?: number;
  /** Previous fully consumed actual (Slab1, Slab2) demand for a dual-slab default plan. Advisory, never a bound on the next frame. */
  readonly observedDualSlabPixels?: readonly [number, number];
}

export interface SparseTileClosurePoolPlan {
  readonly enabled: boolean;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tileCount: number;
  readonly headersWordBase: number;
  readonly headerBytes: number;
  readonly eonWordBase: number;
  readonly eonBytes: number;
  readonly f90TailWordBase:number;
  readonly slab1WordBase: number;
  readonly slab1Cap: number;
  /** Actual observed single-slab demand plus tile slack fit this capacity; Wave 0 may use the full cap. */
  readonly fullSlab1Wave0: boolean;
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
  readonly waveTilesBase: number;
  readonly spillListABase: number;
  readonly spillListBBase: number;
  /** Exact mathematical worst-case total waves (Wave 0 + spill waves) guaranteed to cover 100% of pixels on Frame 1. */
  readonly maxWaves: number;
}

export function planSparseTileClosurePool(
  width: number,
  height: number,
  hasExtended: boolean,
  hasSlab2 = true,
  options?: SparseTileClosurePoolOptions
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
      eonWordBase: 0,
      eonBytes: 0,
      f90TailWordBase:0,
      slab1WordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      slab1Cap: 0,
      fullSlab1Wave0: false,
      slab2WordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      slab2Cap: 0,
      mixedNodesWordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      mixedNodesCap: 0,
      mixedTilesWordBase: SPARSE_CLOSURE_POOL_META_WORDS,
      mixedTilesCap: 0,
      totalBytes: 0,
      headerClearBytes: 0,
      ctrlBytes: 0,
      ctrlHeadClearBytes: 0,
      waveTilesBase: SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET,
      spillListABase: SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET,
      spillListBBase: SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET,
      maxWaves: 0
    });
  }
  const maxTilePixels = tileCount * 64;
  const headersWordBase = SPARSE_CLOSURE_POOL_META_WORDS;
  const headerWords = tileCount * SPARSE_CLOSURE_TILE_HEADER_WORDS;
  const headerBytes = headerWords * 4;
  const hasEon = options?.hasEon === true;
  const hasSlab1 = options?.hasSlab1 !== false;
  hasSlab2 = hasSlab1 && hasSlab2;
  const hasF90Tail=hasSlab1&&options?.hasF90Tail===true;
  // Tile-major compact, padded only to the existent 8x8 coverage. Each word
  // holds four independently written pixels; all bytes reset at frame start.
  const eonWordBase = hasEon ? headersWordBase + headerWords : 0;
  const eonBytes = hasEon ? maxTilePixels : 0;
  const maxStorageBytes = Math.min(
    Math.max(SPARSE_CLOSURE_POOL_META_BYTES, Math.floor(options?.maxStorageBytes ?? SPARSE_CLOSURE_DEFAULT_MAX_STORAGE_BYTES)),
    0xffffffff
  );
  const availSlabSlots = Math.floor(
    (maxStorageBytes - SPARSE_CLOSURE_POOL_META_BYTES - headerBytes - eonBytes) / SPARSE_CLOSURE_SLAB_BYTES
  );
  const minRequiredSlots = !hasSlab1 ? 0 : hasSlab2 ? 128 : 64;
  if (availSlabSlots < minRequiredSlots) {
    throw new RangeError(
      `SparseTileClosurePool headers (${headerBytes} B) + minimum 1-tile wave exceed maxStorageBytes (${maxStorageBytes} B)`
    );
  }

  const explicitS1 = options?.slab1Ratio;
  const explicitS2 = options?.slab2Ratio;
  const s1Ratio = Math.min(1.0, Math.max(0.0, explicitS1 ?? SPARSE_CLOSURE_DEFAULT_SLAB1_RATIO));
  const s2Ratio = hasSlab2
    ? Math.min(1.0, Math.max(0.0, explicitS2 ?? explicitS1 ?? SPARSE_CLOSURE_DEFAULT_SLAB2_RATIO))
    : 0;

  // Align per-wave sparse slab capacities to whole 64-pixel tiles.
  // For the default sparse ratio, add +64 slots (+1 KiB) of tile-fragmentation slack so
  // `cap - 63 >= maxTilePixels * 0.125`, bounding worst-case waves cleanly to `<= 8` at 100% coverage.
  let slab1Cap = hasSlab1 ? Math.min(maxTilePixels, Math.max(64, Math.ceil((maxTilePixels * s1Ratio) / 64) * 64)) : 0;
  if (hasSlab1 && explicitS1 === undefined && slab1Cap + 64 <= maxTilePixels) {
    slab1Cap += 64;
  }
  // Only a verified previous single-slab demand can increase the default
  // sparse allocation. It is advisory: the next frame can demand every tile.
  const observation = options?.observedSingleSlabPixels;
  const observedSingleSlab = hasSlab1 && !hasSlab2 && explicitS1 === undefined && explicitS2 === undefined &&
    observation !== undefined && Number.isSafeInteger(observation) && observation > 0 && observation <= maxTilePixels;
  const observedCap = observedSingleSlab ? Math.min(maxTilePixels, Math.ceil((observation! + 63) / 64) * 64) : 0;
  if (observedSingleSlab) slab1Cap = Math.max(slab1Cap, observedCap);
  const dualObs = options?.observedDualSlabPixels;
  const observedDualSlab =
    hasSlab1 &&
    hasSlab2 &&
    explicitS1 === undefined &&
    explicitS2 === undefined &&
    dualObs !== undefined &&
    Number.isSafeInteger(dualObs[0]) &&
    dualObs[0] > 0 &&
    dualObs[0] <= maxTilePixels &&
    Number.isSafeInteger(dualObs[1]) &&
    dualObs[1] >= 0 &&
    dualObs[1] <= dualObs[0];
  const dualCap1 = observedDualSlab ? Math.min(maxTilePixels, Math.ceil((dualObs![0] + 63) / 64) * 64) : 0;
  const dualCap2 = observedDualSlab
    ? Math.min(maxTilePixels, Math.max(64, Math.ceil((Math.max(1, dualObs![1]) + 63) / 64) * 64))
    : 0;
  let slab2Cap = hasSlab2
    ? Math.min(maxTilePixels, Math.max(64, Math.ceil((maxTilePixels * s2Ratio) / 64) * 64))
    : 0;
  if (hasSlab2 && explicitS2 === undefined && explicitS1 === undefined && slab2Cap + 64 <= maxTilePixels) {
    slab2Cap += 64;
  }
  if (observedDualSlab) {
    slab1Cap = Math.max(slab1Cap, dualCap1);
    slab2Cap = Math.max(slab2Cap, dualCap2);
  }

  // Capability clamp: keep single-binding `closurePool` strictly `<= maxStorageBytes` (e.g. 128 MiB WebGPU Core)
  // even at 4K/8K or on devices with lower `maxStorageBufferBindingSize`, shrinking per-wave capacity and
  // letting same-frame wave spill absorb the extra waves without dropping a single pixel.
  if (slab1Cap + slab2Cap > availSlabSlots) {
    if (!hasSlab2) {
      slab1Cap = Math.max(64, Math.floor(availSlabSlots / 64) * 64);
    } else if (slab1Cap === slab2Cap) {
      const each = Math.max(64, Math.floor(availSlabSlots / 128) * 64);
      slab1Cap = each;
      slab2Cap = each;
    } else {
      const share1 = slab1Cap / (slab1Cap + slab2Cap);
      let c1 = Math.max(64, Math.floor((availSlabSlots * share1) / 64) * 64);
      let c2 = Math.max(64, Math.floor((availSlabSlots - c1) / 64) * 64);
      if (c1 + c2 > availSlabSlots) {
        c1 = Math.max(64, Math.floor((availSlabSlots - 64) / 64) * 64);
        c2 = Math.max(64, Math.floor((availSlabSlots - c1) / 64) * 64);
      }
      slab1Cap = c1;
      slab2Cap = c2;
    }
  }

  // A constrained allocation may fall short; in that case retain existing
  // tier priorities. Full-screen cap is sufficient even without extra slack.
  if(hasF90Tail){
    const available=maxStorageBytes-SPARSE_CLOSURE_POOL_META_BYTES-headerBytes-eonBytes;
    const required=64*(20+(hasSlab2?16:0));
    if(available<required)throw new RangeError("Sparse F90 tail minimum wave exceeds storage budget");
    const cost=20*slab1Cap+16*slab2Cap;
    if(cost>available){
      const scale=available/cost;
      slab1Cap=Math.max(64,Math.floor(slab1Cap*scale/64)*64);
      slab2Cap=hasSlab2?Math.max(64,Math.floor(slab2Cap*scale/64)*64):0;
      while(20*slab1Cap+16*slab2Cap>available){
        if(slab1Cap>=slab2Cap&&slab1Cap>64)slab1Cap-=64;
        else if(slab2Cap>64)slab2Cap-=64;
        else if(slab1Cap>64)slab1Cap-=64;
        else throw new RangeError("Sparse F90 tail capacity");
      }
    }
  }
  const fullSlab1Wave0 =
    (observedSingleSlab && slab1Cap >= observedCap) ||
    (observedDualSlab && slab1Cap >= dualCap1 && slab2Cap >= dualCap2);

  // Mathematical worst-case wave bound:
  // In Wave 0 (`pre_alloc_extended_tiles`), 3-tier priority reserves Wave 0 capacity for SSSR/VBAO/Half-GI:
  //   - Tier 1 (`COAT`): full `[0, slab1Cap)`
  //   - Tier 2 (`SLAB2` without `COAT`): `[0, slab1Cap - max(64, floor(slab1Cap / 4)))`
  //   - Tier 3 (non-coat/non-Slab2): `s1LowCap = max(64, floor(slab1Cap / 16))`
  // Spill waves (`w >= 1`) use the full `(slab1Cap, slab2Cap)` without soft-cap, committing at least
  // `max(1, cap - 63)` slots per full wave (and always >= 1 tile since `cap >= 64`).
  // By invariant `mask2 ⊆ mask1 => c2 <= c1`, whenever `!hasSlab2 || slab2Cap >= slab1Cap`, Slab 2 can
  // NEVER overflow before Slab 1, so `slab1Cap` is the sole bottleneck.
  let maxWaves: number;
  if (!hasSlab1 || slab1Cap >= maxTilePixels && (!hasSlab2 || slab2Cap >= maxTilePixels)) {
    maxWaves = 1;
  } else if (!hasSlab2 || slab2Cap >= slab1Cap) {
    const s1LowCap = Math.max(64, slab1Cap - Math.max(64, Math.floor(slab1Cap / 8)));
    const eff0 = Math.max(1, (fullSlab1Wave0 ? slab1Cap : s1LowCap) - 63);
    const eff1 = Math.max(1, slab1Cap - 63);
    const remAfterWave0 = Math.max(0, maxTilePixels - eff0);
    maxWaves = Math.min(tileCount, 1 + Math.ceil(remAfterWave0 / eff1));
  } else {
    const s1LowCap = Math.max(64, slab1Cap - Math.max(64, Math.floor(slab1Cap / 8)));
    const eff0 = Math.max(1, (fullSlab1Wave0 ? Math.min(slab1Cap, slab2Cap) : s1LowCap) - 63);
    const eff1 = Math.max(1, slab1Cap - 63);
    const eff2 = Math.max(1, slab2Cap - 63);
    const remAfterWave0 = Math.max(0, maxTilePixels - eff0);
    maxWaves = Math.min(tileCount, 1 + Math.ceil(remAfterWave0 / eff1) + Math.ceil(maxTilePixels / eff2));
  }

  const slab1WordBase = headersWordBase + headerWords + eonBytes / 4;
  const slab2WordBase = slab1WordBase + slab1Cap * SPARSE_CLOSURE_SLAB_WORDS;
  const f90TailWordBase=hasF90Tail?slab2WordBase+slab2Cap*SPARSE_CLOSURE_SLAB_WORDS:0;
  const mixedNodesWordBase = slab2WordBase + slab2Cap * SPARSE_CLOSURE_SLAB_WORDS+(hasF90Tail?slab1Cap:0);
  const mixedNodesCap = 0;
  const mixedTilesWordBase = mixedNodesWordBase;
  const mixedTilesCap = tileCount;
  const totalWords = Math.ceil(mixedTilesWordBase / 4) * 4;
  const totalBytes = totalWords * 4;

  // Companion atomic control buffer:
  //   [0..7]   meta words (ctrl[0..3] cleared per frame; ctrl[4..7] static layout offsets)
  //   [8..19]  per-frame cleared wave/spill counters, 2D indirect mirror, telemetry & parity
  //   [20..]   tileCount x 6-word per-tile mask/state table (cleared per frame)
  //   [lists]  wave_tiles[tileCount] + spill_list_a[tileCount] + spill_list_b[tileCount]
  //            + full_route_tiles[tileCount] (at spillListBBase + tileCount)
  //            + coat_tiles[tileCount]       (at spillListBBase + tileCount * 2)
  const ctrlPerFrameClearWords =
    (SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET - SPARSE_CLOSURE_CTRL_META_WORDS) +
    tileCount * SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS;
  const waveTilesBase =
    SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET + tileCount * SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS;
  const spillListABase = waveTilesBase + tileCount;
  const spillListBBase = spillListABase + tileCount;
  const ctrlWords = spillListBBase + tileCount * 3;
  const ctrlBytes = Math.ceil((ctrlWords * 4) / 16) * 16;
  if (totalBytes > maxStorageBytes || ctrlBytes > maxStorageBytes) {
    throw new RangeError(
      `SparseTileClosurePool (${totalBytes} B pool, ${ctrlBytes} B ctrl) exceeds maxStorageBytes (${maxStorageBytes} B)`
    );
  }
  return Object.freeze({
    enabled: true,
    tilesX,
    tilesY,
    tileCount,
    headersWordBase,
    headerBytes,
    eonWordBase,
    eonBytes,
    f90TailWordBase,
    slab1WordBase,
    slab1Cap,
    fullSlab1Wave0,
    slab2WordBase,
    slab2Cap,
    mixedNodesWordBase,
    mixedNodesCap,
    mixedTilesWordBase,
    mixedTilesCap,
    totalBytes,
    headerClearBytes: headerBytes + eonBytes,
    ctrlBytes,
    ctrlHeadClearBytes: ctrlPerFrameClearWords * 4,
    waveTilesBase,
    spillListABase,
    spillListBBase,
    maxWaves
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
  words[8] = plan.eonWordBase; // independent packed EON plane, zero when absent
  words[9] = plan.mixedTilesWordBase;
  words[10] = 0; // total_s1_committed (mirrored from ctrl[16])
  words[11] = 0; // total_s2_committed (mirrored from ctrl[17])
  words[12] = 0; // total_waves_executed (mirrored from ctrl[15])
  words[13] = 0; // last_wave_active_tiles (mirrored from ctrl[3])
  words[14] = plan.f90TailWordBase || 1; // optional exact tail, legacy default unchanged
  words[15] = plan.fullSlab1Wave0 ? (plan.slab2Cap > 0 ? 3 : 2) : 1; // private Wave-0 observed capacity mode (2=single-slab, 3=dual-slab)
  return words;
}

export function sparseClosureCtrlInitWords(plan: SparseTileClosurePoolPlan): Uint32Array {
  const words = new Uint32Array(SPARSE_CLOSURE_CTRL_META_WORDS);
  words[0] = 0; // slab1_cursor
  words[1] = 0; // slab2_cursor
  words[2] = 0; // spill_count_a
  words[3] = 0; // wave_active_count
  words[4] = plan.spillListABase;
  words[5] = plan.spillListBBase;
  words[6] = plan.tileCount;
  words[7] = plan.waveTilesBase;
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

/** Read-only 128-bit coalesced `vec4u` pure-POPC closure pool decoder for Lighting, SSSR & ECP consumers.
 * Single canonical format (ZERO bit31 Direct-64 fallback): `idx = h.base + closure_popc_before(lo, hi, bit)`.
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

fn closure_pool_eon_roughness(pixel: vec2u) -> f32 {
  let tiles_x = deferred_closure_pool[0u].x;
  if (tiles_x == 0u) { return 0.0; }
  let base = deferred_closure_pool[2u].x;
  if (base == 0u) { return 0.0; }
  let tile = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  let word = base + tile * 16u + (bit >> 2u);
  let v4 = deferred_closure_pool[word >> 2u];
  return f32((v4[word & 3u] >> ((bit & 3u) * 8u)) & 255u) * (1.0 / 255.0);
}

fn closure_pool_load_slab1(pixel: vec2u) -> ClosureSlab1Load {
  let meta0 = deferred_closure_pool[0u];
  let tiles_x = meta0.x;
  if (tiles_x == 0u || deferred_closure_pool[1u].x == 0u) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let h0 = deferred_closure_pool[h_v4];
  if (h0.w == 0u) {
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
  if closure_slab1_independent_kind(s1)!=0u {return vec3f(1.0);}
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) {
    return vec3f(1.0);
  }
  return closure_unpack_rgb565(s1.slab1.w & 0xffffu);
}

fn closure_slab1_canopy_atten(s1: ClosureSlab1Load) -> f32 {
  if closure_slab1_independent_kind(s1)!=0u {return 1.0;}
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_CANOPY}u) == 0u) {
    return 1.0;
  }
  return f32((s1.slab1.w >> 16u) & 255u) * (1.0 / 255.0);
}

fn closure_slab1_f90_source(s1:ClosureSlab1Load)->u32{
  if !s1.valid||(s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_INDEPENDENT}u)!=0u{return 0u;}
  return (s1.slab1.z>>16u)&255u;
}
fn closure_slab1_f90(s1:ClosureSlab1Load,fallback:f32)->f32{
  let selector=closure_slab1_f90_source(s1);
  if selector==1u{return bitcast<f32>(s1.slab1.x);}
  if selector==2u{return bitcast<f32>(s1.slab1.y);}
  if selector==3u{
    let base=deferred_closure_pool[3u].z;let h=deferred_closure_pool[s1.header_v4];
    let index=h.z+closure_popc_before(h.x,h.y,s1.bit);
    if base>1u&&index<deferred_closure_pool[1u].x{
      let word=base+index;return bitcast<f32>(deferred_closure_pool[word>>2u][word&3u]);
    }
    return -1.0;
  }
  return fallback;
}
fn closure_slab1_independent_kind(s1: ClosureSlab1Load) -> u32 {
  if (!s1.valid || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_INDEPENDENT}u) == 0u) { return 0u; }
  return (s1.slab1.z >> 16u) & 255u;
}
fn closure_slab1_independent_normal(s1: ClosureSlab1Load, fallback:vec3f) -> vec3f {
  if closure_slab1_independent_kind(s1)==0u { return fallback; }
  let e=unpack2x16snorm(s1.slab1.w);
  var n=vec3f(e,1.0-abs(e.x)-abs(e.y));
  if n.z<0.0 {let sg=select(vec2f(-1.0),vec2f(1.0),n.xy>=vec2f(0.0));n=vec3f((1.0-abs(n.yx))*sg,n.z);}
  return normalize(n);
}
fn closure_slab1_thin_film_nm(s1: ClosureSlab1Load) -> f32 {
  if closure_slab1_independent_kind(s1)!=0u {return 0.0;}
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

/** Workgroup-cooperative 8x8 Pure-POPC closure writer for Pass 1 (`NativeSurface/GBuffer`)
 * and Same-Frame Wave Spill (`w >= 1`).
 *
 * - Fast path (all Wave 0 pre-allocated tiles AND all Wave `w >= 1` spilled tiles — uniform,
 *   partial, multi-bin mixed, and HW+SW mixed): writes `Slab 1/2` completely lock-free into
 *   `h0.z + closure_popc_before(h0.x, h0.y, tile_bit)`.
 * - Spill-pending tiles (`state == 2u`, `h0.w == 0u`): already queued in `spill_list_a[]` for
 *   Wave `>= 1` (atomically ORs any dynamic extra bits into `ctrl[st + 1..5]`).
 * - Un-pre-allocated fallback (direct ABI / recovery without PreAlloc):
 *     * Single-bin uniform/partial tile: wait-free O(1) pure-POPC Wave 0 reservation, spilling
 *       cleanly to `spill_list_a[]` when `(s1_cap, s2_cap)` is full (ZERO silent drops!).
 *     * Multi-bin mixed tile without PreAlloc: merges per-tile masks into `ctrl[st]` and queues
 *       `tile_idx` into `spill_list_a[]` so Wave 1 allocates its exact packed pure-POPC header
 *       and writes every bin lock-free (ZERO linked-list cap, ZERO 1% overflow!). */
// Writable view shares the same private allocation as the read-only vec4 view.
// Atomic word stores retain disjoint slab/header ownership and support four
// independent fragment/compute winner lanes in one u8 plane word.
export const SPARSE_CLOSURE_POOL_ATOMIC_ACCESS_WGSL = /* wgsl */ `
fn closure_pool_load_v4(i:u32)->vec4u {
  let a=i*4u;
  return vec4u(atomicLoad(&deferred_closure_pool[a]),atomicLoad(&deferred_closure_pool[a+1u]),atomicLoad(&deferred_closure_pool[a+2u]),atomicLoad(&deferred_closure_pool[a+3u]));
}
fn closure_pool_store_v4(i:u32,v:vec4u) {
  let a=i*4u;
  atomicStore(&deferred_closure_pool[a],v.x); atomicStore(&deferred_closure_pool[a+1u],v.y);
  atomicStore(&deferred_closure_pool[a+2u],v.z); atomicStore(&deferred_closure_pool[a+3u],v.w);
}
fn closure_pool_store_f90_tail(index:u32,value:u32){
  if value==0u{return;}
  let base=atomicLoad(&deferred_closure_pool[14u]);
  if base>1u&&base+index<arrayLength(&deferred_closure_pool){atomicStore(&deferred_closure_pool[base+index],value);}
}
fn closure_pool_write_eon(pixel:vec2u,value:u32) {
  if (value==0u) { return; }
  let tiles_x=atomicLoad(&deferred_closure_pool[0u]);
  if (tiles_x==0u) { return; }
  let base=atomicLoad(&deferred_closure_pool[8u]);
  if (base==0u) { return; }
  let tile=(pixel.y>>3u)*tiles_x+(pixel.x>>3u);
  let bit=((pixel.y&7u)<<3u)|(pixel.x&7u);
  // Each qualified final winner owns its byte once, after frame clear.
  atomicOr(&deferred_closure_pool[base+tile*16u+(bit>>2u)],(value&255u)<<((bit&3u)*8u));
}
`;

export const SPARSE_CLOSURE_POOL_WRITE_WGSL = /* wgsl */ `
${SPARSE_CLOSURE_POOL_ATOMIC_ACCESS_WGSL}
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
var<workgroup> wg_cl_prealloc_h0: vec4u;
var<workgroup> wg_cl_prealloc_h1: vec4u;
var<workgroup> wg_cl_eon_base:u32;
var<workgroup> wg_cl_eon_bytes:array<u32,64>;

fn closure_pool_tile_has_bit(pixel: vec2u) -> bool {
  let meta0 = closure_pool_load_v4(0u);
  let tiles_x = meta0.x;
  if (tiles_x == 0u) {
    return false;
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let h0 = closure_pool_load_v4(h_v4);
  if (h0.w == 0u) {
    return false;
  }
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  return closure_mask_has_bit(h0.x, h0.y, bit);
}

fn closure_pool_enqueue_spill_tile(
  tile_idx: u32,
  m1_lo: u32,
  m1_hi: u32,
  m2_lo: u32,
  m2_hi: u32,
  tflags: u32
) {
  let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
  if (tile_idx >= tile_cap) {
    return;
  }
  let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  let eff_tf = max(tflags & 0x7fu, 1u);
  if (atomicLoad(&deferred_closure_ctrl[st]) == 2u) {
    let cur_m1_lo = atomicLoad(&deferred_closure_ctrl[st + 1u]);
    let cur_m1_hi = atomicLoad(&deferred_closure_ctrl[st + 2u]);
    let cur_m2_lo = atomicLoad(&deferred_closure_ctrl[st + 3u]);
    let cur_m2_hi = atomicLoad(&deferred_closure_ctrl[st + 4u]);
    let cur_tf = atomicLoad(&deferred_closure_ctrl[st + 5u]);
    if (
      (m1_lo & ~cur_m1_lo) == 0u &&
      (m1_hi & ~cur_m1_hi) == 0u &&
      (m2_lo & ~cur_m2_lo) == 0u &&
      (m2_hi & ~cur_m2_hi) == 0u &&
      (eff_tf & ~cur_tf) == 0u
    ) {
      return;
    }
  }
  if (m1_lo != 0u) { atomicOr(&deferred_closure_ctrl[st + 1u], m1_lo); }
  if (m1_hi != 0u) { atomicOr(&deferred_closure_ctrl[st + 2u], m1_hi); }
  if (m2_lo != 0u) { atomicOr(&deferred_closure_ctrl[st + 3u], m2_lo); }
  if (m2_hi != 0u) { atomicOr(&deferred_closure_ctrl[st + 4u], m2_hi); }
  atomicOr(&deferred_closure_ctrl[st + 5u], eff_tf);
  if (atomicLoad(&deferred_closure_ctrl[st]) != 2u) {
    if (atomicExchange(&deferred_closure_ctrl[st], 2u) != 2u) {
      let sp_idx = atomicAdd(&deferred_closure_ctrl[2u], 1u);
      if (sp_idx < tile_cap) {
        let sp_base = atomicLoad(&deferred_closure_ctrl[4u]);
        atomicStore(&deferred_closure_ctrl[sp_base + sp_idx], tile_idx);
        atomicAdd(&deferred_closure_ctrl[18u], 1u);
        let plan_wg = sp_idx >> 6u;
        atomicMax(
          &deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS}u],
          min(plan_wg + 1u, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u)
        );
        atomicMax(
          &deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 1}u],
          (plan_wg >> 8u) + 1u
        );
        atomicStore(&deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 2}u], 1u);
      }
    }
  }
}

fn closure_pool_try_reserve(word_idx: u32, amount: u32, cap: u32) -> u32 {
  var cur = atomicLoad(&deferred_closure_ctrl[word_idx]);
  loop {
    if (cur > cap || amount > cap - cur) {
      return 0xffffffffu;
    }
    let res = atomicCompareExchangeWeak(&deferred_closure_ctrl[word_idx], cur, cur + amount);
    if (res.exchanged) {
      return cur;
    }
    cur = res.old_value;
  }
}

fn closure_pool_write_prealloc_pixel(
  tile_idx: u32,
  tile_bit: u32,
  s1_v4_base: u32,
  s1_cap: u32,
  s2_v4_base: u32,
  s2_cap: u32,
  has_slab1: bool,
  is_neutral_clear: bool,
  eff_s2: bool,
  tile_flags: u32,
  slab1: vec4u,
  slab2: vec4u,
  f90_tail:u32
) -> bool {
  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let h0 = closure_pool_load_v4(h_v4);
  if (h0.w == 0u) {
    return false;
  }
  // Inactive / other-bin lane (!has_slab1): NEVER clobber another bin's pre-allocated slot!
  if (!has_slab1) {
    return true;
  }
  let has_bit1 = closure_mask_has_bit(h0.x, h0.y, tile_bit);
  if (has_bit1) {
    let h1 = closure_pool_load_v4(h_v4 + 1u);
    let s2_bit_ok = !eff_s2 || ((h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && closure_mask_has_bit(h1.x, h1.y, tile_bit));
    if (s2_bit_ok) {
      let idx1 = h0.z + closure_popc_before(h0.x, h0.y, tile_bit);
      if (idx1 < s1_cap) {
        closure_pool_store_v4(s1_v4_base + idx1, select(slab1, vec4u(0u), is_neutral_clear));
        if !is_neutral_clear{closure_pool_store_f90_tail(idx1,f90_tail);}
      }
      if (s2_cap != 0u && (h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && closure_mask_has_bit(h1.x, h1.y, tile_bit)) {
        let idx2 = h1.z + closure_popc_before(h1.x, h1.y, tile_bit);
        if (idx2 < s2_cap) {
          closure_pool_store_v4(s2_v4_base + idx2, select(vec4u(0u), slab2, eff_s2));
        }
      }
      return true;
    }
  }
  if (is_neutral_clear) {
    return true;
  }
  // Rare dynamic/recovery pixel in an already Wave-0-allocated tile: merge old header masks + new bit
  // into spill state so Wave 1 packs the complete union into pure POPC with zero dropped pixels.
  let h1 = closure_pool_load_v4(h_v4 + 1u);
  let b1_lo = select(0u, 1u << tile_bit, tile_bit < 32u);
  let b1_hi = select(0u, 1u << (tile_bit - 32u), tile_bit >= 32u);
  let old_s2 = (h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && s2_cap != 0u;
  let m1_lo = h0.x | b1_lo;
  let m1_hi = h0.y | b1_hi;
  let m2_lo = select(0u, h1.x, old_s2) | select(0u, b1_lo, eff_s2);
  let m2_hi = select(0u, h1.y, old_s2) | select(0u, b1_hi, eff_s2);
  let tf = (h0.w | tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2 || old_s2)) & 0xffu;
  closure_pool_enqueue_spill_tile(tile_idx, m1_lo, m1_hi, m2_lo, m2_hi, tf);
  return true;
}

fn closure_pool_emit_workgroup(
  lane: u32,
  is_uniform_tile: bool,
  pixel: vec2u,
  has_slab1: bool,
  has_slab2: bool,
  tile_flags: u32,
  slab1: vec4u,
  slab2: vec4u,
  eon_value:u32,
  eon_final_owner:bool,
  f90_tail:u32
) {
  if (lane == 0u) {
    let m0 = closure_pool_load_v4(0u);
    let t0_idx = (pixel.y >> 3u) * m0.x + (pixel.x >> 3u);
    let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
    let in_tile_bounds = m0.x != 0u && t0_idx < tile_cap;
    let st0 = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + t0_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
    var h0_init = vec4u(0u);
    var h1_init = vec4u(0u);
    var st0_val = 0u;
    if (in_tile_bounds && is_uniform_tile) {
      let h0_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + t0_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
      h0_init = closure_pool_load_v4(h0_v4);
      st0_val = atomicLoad(&deferred_closure_ctrl[st0]);
      if (h0_init.w != 0u && st0_val == 1u) {
        h1_init = closure_pool_load_v4(h0_v4 + 1u);
      }
    }
    let prev_clear = !in_tile_bounds || !is_uniform_tile || (h0_init.w == 0u && st0_val == 0u);
    let eff_u = is_uniform_tile && in_tile_bounds && prev_clear;
    let eff_prealloc_u = is_uniform_tile && in_tile_bounds && !prev_clear && h0_init.w != 0u && st0_val == 1u;
    wg_cl_eon_base=0u;
    if(eon_final_owner && m0.x!=0u){wg_cl_eon_base=atomicLoad(&deferred_closure_pool[8u]);}
    wg_cl_tiles_x = (m0.x & 0x1fffffffu) | select(0u, 0x80000000u, eff_u) | select(0u,0x40000000u,wg_cl_eon_base!=0u) | select(0u, 0x20000000u, eff_prealloc_u);
    wg_cl_tile_idx = t0_idx;
    wg_cl_prealloc_h0 = h0_init;
    wg_cl_prealloc_h1 = h1_init;
    wg_cl_meta0 = m0;
    wg_cl_meta1 = closure_pool_load_v4(1u);
    atomicStore(&wg_cl_m1_lo, 0u);
    atomicStore(&wg_cl_m1_hi, 0u);
    atomicStore(&wg_cl_m2_lo, 0u);
    atomicStore(&wg_cl_m2_hi, 0u);
    atomicStore(&wg_cl_tflags, 0u);
    wg_cl_base1 = 0u;
    wg_cl_base2 = 0u;
    wg_cl_ok1 = 0u;
    wg_cl_ok2 = 0u;
  }
  let packed_tx = workgroupUniformLoad(&wg_cl_tiles_x);
  let tiles_x = packed_tx & 0x1fffffffu;
  let uniform_meta1 = workgroupUniformLoad(&wg_cl_meta1);
  if((packed_tx & 0x40000000u)!=0u) {
    // Full/partial single-bin tiles have 64 unique row-major queue lanes,
    // including explicit padding. Four byte contributions become one OR.
    // Other mixed-bin queues are not tile-coherent: retain exact lane OR.
    if(is_uniform_tile) {
      wg_cl_eon_bytes[lane]=eon_value;
      workgroupBarrier();
      if(lane<16u) {
        let i=lane*4u;
        let packed=wg_cl_eon_bytes[i]|(wg_cl_eon_bytes[i+1u]<<8u)|(wg_cl_eon_bytes[i+2u]<<16u)|(wg_cl_eon_bytes[i+3u]<<24u);
        if(packed!=0u){atomicOr(&deferred_closure_pool[wg_cl_eon_base+wg_cl_tile_idx*16u+lane],packed);}
      }
    } else {
      closure_pool_write_eon(pixel,eon_value);
    }
  }
  if (tiles_x == 0u || uniform_meta1.x == 0u) {
    return;
  }
  let eff_uniform = (packed_tx & 0x80000000u) != 0u;
  let eff_prealloc_uniform = (packed_tx & 0x20000000u) != 0u;
  let meta0 = wg_cl_meta0;
  let meta1 = uniform_meta1;
  let s1_v4_base = meta0.w >> 2u;
  let s1_cap = meta1.x;
  let s2_v4_base = meta1.y >> 2u;
  let s2_cap = meta1.z;
  let is_neutral_clear = has_slab1 && ((slab1.z >> 24u) == 0u);
  let emit_s1 = has_slab1 && !is_neutral_clear;
  let eff_s2 = emit_s1 && has_slab2 && s2_cap != 0u;
  let tile_bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);

  // Uniform pre-allocated Wave 0 tile fast path: lane 0 already loaded h0/h1 once into LDS
  // (eliminates 64x redundant global atomicLoad tile-header traffic -> 640 -> 10 atomics/tile!).
  // Keep zero non-uniform early returns before the subsequent uniform workgroupBarrier() path.
  if (eff_prealloc_uniform) {
    if (has_slab1) {
      let h0 = wg_cl_prealloc_h0;
      let h1 = wg_cl_prealloc_h1;
      let has_bit1 = closure_mask_has_bit(h0.x, h0.y, tile_bit);
      let has_s2_tile = s2_cap != 0u && (h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u;
      let has_bit2 = has_s2_tile && closure_mask_has_bit(h1.x, h1.y, tile_bit);
      if (has_bit1 && (!eff_s2 || has_bit2)) {
        let idx1 = h0.z + closure_popc_before(h0.x, h0.y, tile_bit);
        if (idx1 < s1_cap) {
          closure_pool_store_v4(s1_v4_base + idx1, select(slab1, vec4u(0u), is_neutral_clear));
          if !is_neutral_clear{closure_pool_store_f90_tail(idx1,f90_tail);}
        }
        if (has_bit2) {
          let idx2 = h1.z + closure_popc_before(h1.x, h1.y, tile_bit);
          if (idx2 < s2_cap) {
            closure_pool_store_v4(s2_v4_base + idx2, select(vec4u(0u), slab2, eff_s2));
          }
        }
      } else if (!is_neutral_clear) {
        let b1_lo = select(0u, 1u << tile_bit, tile_bit < 32u);
        let b1_hi = select(0u, 1u << (tile_bit - 32u), tile_bit >= 32u);
        let old_s2 = (h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && s2_cap != 0u;
        let m1_lo = h0.x | b1_lo;
        let m1_hi = h0.y | b1_hi;
        let m2_lo = select(0u, h1.x, old_s2) | select(0u, b1_lo, eff_s2);
        let m2_hi = select(0u, h1.y, old_s2) | select(0u, b1_hi, eff_s2);
        let tf = (h0.w | tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2 || old_s2)) & 0xffu;
        closure_pool_enqueue_spill_tile(tile_idx, m1_lo, m1_hi, m2_lo, m2_hi, tf);
      }
    }
    return;
  }

  if (eff_uniform) {
    if (emit_s1) {
      if (tile_bit < 32u) {
        atomicOr(&wg_cl_m1_lo, 1u << tile_bit);
      } else {
        atomicOr(&wg_cl_m1_hi, 1u << (tile_bit - 32u));
      }
      let eff_tf = max((tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2)) & 0xffu, 1u);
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
      let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
      let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
      let has_s2_tile = c2 != 0u && s2_cap != 0u;
      let eff_c2 = select(0u, c2, has_s2_tile);
      let tf = max(atomicLoad(&wg_cl_tflags) & select(~${CLOSURE_TILE_FLAG_SLAB2}u, 0xffu, has_s2_tile), 1u);
      var ok = false;
      var b1 = 0u;
      var b2 = 0u;
      if (eff_c2 == 0u || s2_cap >= s1_cap) {
        b1 = closure_pool_try_reserve(0u, c1, s1_cap);
        if (b1 != 0xffffffffu) {
          if (eff_c2 != 0u) {
            b2 = atomicAdd(&deferred_closure_ctrl[1u], eff_c2);
          }
          ok = true;
        }
      } else {
        b2 = closure_pool_try_reserve(1u, eff_c2, s2_cap);
        if (b2 != 0xffffffffu) {
          b1 = closure_pool_try_reserve(0u, c1, s1_cap);
          if (b1 != 0xffffffffu) {
            ok = true;
          }
        }
      }
      if (ok) {
        wg_cl_base1 = b1;
        wg_cl_base2 = b2;
        wg_cl_ok1 = 1u;
        wg_cl_ok2 = select(0u, 1u, has_s2_tile);
        let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + wg_cl_tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        closure_pool_store_v4(h_v4, vec4u(m1_lo, m1_hi, b1, tf));
        closure_pool_store_v4(h_v4 + 1u, vec4u(
          select(0u, m2_lo, has_s2_tile),
          select(0u, m2_hi, has_s2_tile),
          select(0u, b2, has_s2_tile),
          0u
        ));
        let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + wg_cl_tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
        atomicStore(&deferred_closure_ctrl[st + 1u], m1_lo);
        atomicStore(&deferred_closure_ctrl[st + 2u], m1_hi);
        atomicStore(&deferred_closure_ctrl[st + 3u], select(0u, m2_lo, has_s2_tile));
        atomicStore(&deferred_closure_ctrl[st + 4u], select(0u, m2_hi, has_s2_tile));
        atomicStore(&deferred_closure_ctrl[st + 5u], tf);
        atomicStore(&deferred_closure_ctrl[st], 1u);
        atomicAdd(&deferred_closure_ctrl[16u], c1);
        if (eff_c2 != 0u) {
          atomicAdd(&deferred_closure_ctrl[17u], eff_c2);
        }
        atomicMax(&deferred_closure_ctrl[15u], 1u);
        let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
        let w_slot = atomicAdd(&deferred_closure_ctrl[3u], 1u);
        if (w_slot < tile_cap) {
          let wt_base = atomicLoad(&deferred_closure_ctrl[7u]);
          atomicStore(&deferred_closure_ctrl[wt_base + w_slot], wg_cl_tile_idx);
        }
      } else {
        closure_pool_enqueue_spill_tile(
          wg_cl_tile_idx,
          m1_lo,
          m1_hi,
          select(0u, m2_lo, has_s2_tile),
          select(0u, m2_hi, has_s2_tile),
          tf
        );
      }
    }
    workgroupBarrier();
    if (emit_s1 && wg_cl_ok1 != 0u) {
      let idx1 = wg_cl_base1 + closure_popc_before(m1_lo, m1_hi, tile_bit);
      if (idx1 < s1_cap) {
        closure_pool_store_v4(s1_v4_base + idx1, slab1);
        closure_pool_store_f90_tail(idx1,f90_tail);
      }
      if (eff_s2 && wg_cl_ok2 != 0u) {
        let idx2 = wg_cl_base2 + closure_popc_before(m2_lo, m2_hi, tile_bit);
        if (idx2 < s2_cap) {
          closure_pool_store_v4(s2_v4_base + idx2, slab2);
        }
      }
    }
    return;
  }

  let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
  if (!has_slab1 || tile_idx >= tile_cap) {
    return;
  }
  // Fast lock-free path for ALL pre-allocated Wave 0 & Spill Wave tiles (uniform, multi-bin mixed, HW+SW mixed).
  if (closure_pool_write_prealloc_pixel(
    tile_idx,
    tile_bit,
    s1_v4_base,
    s1_cap,
    s2_v4_base,
    s2_cap,
    has_slab1,
    is_neutral_clear,
    eff_s2,
    tile_flags,
    slab1,
    slab2,
    f90_tail
  )) {
    return;
  }
  // Either already SPILL_PENDING (state == 2u) or un-pre-allocated multi-bin mixed tile:
  // merge masks atomically into ctrl[st] and queue once into spill_list_a[] for Wave 1+ pure-POPC packing.
  if (emit_s1) {
    let b1_lo = select(0u, 1u << tile_bit, tile_bit < 32u);
    let b1_hi = select(0u, 1u << (tile_bit - 32u), tile_bit >= 32u);
    let tf = (tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2)) & 0xffu;
    closure_pool_enqueue_spill_tile(
      tile_idx,
      b1_lo,
      b1_hi,
      select(0u, b1_lo, eff_s2),
      select(0u, b1_hi, eff_s2),
      tf
    );
  }
}
`;

/**
 * Lock-free fragment-stage Pure-POPC writer for `Scheme 2B Extended-Sparse HW MRT`
 * (`16 B RT0..RT2 <= 32 B` Core WebGPU, `RT3 = 0 B`). Runs strictly AFTER `depthCompare == "equal"`
 * + Card G.4a `winner_vis == expected_vis` guard:
 * - Fast path (all Wave 0 pre-allocated tiles, including HW+SW mixed tiles): reads pure-POPC header
 *   from `TileClosurePreAlloc` and performs a single lock-free coalesced 128-bit `vec4u` store.
 * - Spill/recovery path: records exact masks into `ctrl[st]` and queues tile once into `spill_list_a[]`
 *   so same-frame Wave `>= 1` shades & resolves it losslessly on Frame 1.
 */
export const SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL = /* wgsl */ `
${SPARSE_CLOSURE_POOL_ATOMIC_ACCESS_WGSL}
fn closure_pool_write_fragment(
  pixel: vec2u,
  has_slab1: bool,
  has_slab2: bool,
  tile_flags: u32,
  slab1: vec4u,
  slab2: vec4u,
  f90_tail:u32
) {
  let meta0 = closure_pool_load_v4(0u);
  let tiles_x = meta0.x;
  if (tiles_x == 0u || closure_pool_load_v4(1u).x == 0u) {
    return;
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
  if (tile_idx >= tile_cap) {
    return;
  }
  let tile_bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let h0 = closure_pool_load_v4(h_v4);
  let meta1 = closure_pool_load_v4(1u);
  let eff_s2 = has_slab1 && has_slab2 && meta1.z != 0u;
  if (h0.w != 0u) {
    if (closure_mask_has_bit(h0.x, h0.y, tile_bit)) {
      let h1 = closure_pool_load_v4(h_v4 + 1u);
      let s2_prealloc = !eff_s2 || ((h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && closure_mask_has_bit(h1.x, h1.y, tile_bit));
      if (s2_prealloc) {
        let idx1 = h0.z + closure_popc_before(h0.x, h0.y, tile_bit);
        if (idx1 < meta1.x) {
          closure_pool_store_v4((meta0.w >> 2u) + idx1, select(vec4u(0u), slab1, has_slab1));
          if has_slab1{closure_pool_store_f90_tail(idx1,f90_tail);}
        }
        if (meta1.z != 0u && (h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && closure_mask_has_bit(h1.x, h1.y, tile_bit)) {
          let idx2 = h1.z + closure_popc_before(h1.x, h1.y, tile_bit);
          if (idx2 < meta1.z) {
            closure_pool_store_v4((meta1.y >> 2u) + idx2, select(vec4u(0u), slab2, eff_s2));
          }
        }
        return;
      }
    }
    if (!has_slab1) {
      return;
    }
  }
  if (has_slab1) {
    let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
    if (h0.w == 0u && (atomicLoad(&deferred_closure_ctrl[st + 5u]) & ${CLOSURE_TILE_FLAG_PREALLOC_COMPLETE}u) != 0u) {
      return;
    }
    let b_lo = select(0u, 1u << tile_bit, tile_bit < 32u);
    let b_hi = select(0u, 1u << (tile_bit - 32u), tile_bit >= 32u);
    var m1_lo = b_lo;
    var m1_hi = b_hi;
    var m2_lo = select(0u, b_lo, eff_s2);
    var m2_hi = select(0u, b_hi, eff_s2);
    var tf = (tile_flags | select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u, eff_s2)) & 0x7fu;
    if (h0.w != 0u) {
      let h1 = closure_pool_load_v4(h_v4 + 1u);
      let old_s2 = (h0.w & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u && meta1.z != 0u;
      m1_lo |= h0.x;
      m1_hi |= h0.y;
      if (old_s2) {
        m2_lo |= h1.x;
        m2_hi |= h1.y;
      }
      tf = (tf | h0.w) & 0x7fu;
    }
    let eff_tf = max(tf, 1u);
    if (m1_lo != 0u) { atomicOr(&deferred_closure_ctrl[st + 1u], m1_lo); }
    if (m1_hi != 0u) { atomicOr(&deferred_closure_ctrl[st + 2u], m1_hi); }
    if (m2_lo != 0u) { atomicOr(&deferred_closure_ctrl[st + 3u], m2_lo); }
    if (m2_hi != 0u) { atomicOr(&deferred_closure_ctrl[st + 4u], m2_hi); }
    atomicOr(&deferred_closure_ctrl[st + 5u], eff_tf);
    if (atomicLoad(&deferred_closure_ctrl[st]) != 2u) {
      if (atomicExchange(&deferred_closure_ctrl[st], 2u) != 2u) {
        let sp_idx = atomicAdd(&deferred_closure_ctrl[2u], 1u);
        if (sp_idx < tile_cap) {
          let sp_base = atomicLoad(&deferred_closure_ctrl[4u]);
          atomicStore(&deferred_closure_ctrl[sp_base + sp_idx], tile_idx);
          atomicAdd(&deferred_closure_ctrl[18u], 1u);
          let plan_wg = sp_idx >> 6u;
          atomicMax(
            &deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS}u],
            min(plan_wg + 1u, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u)
          );
          atomicMax(
            &deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 1}u],
            (plan_wg >> 8u) + 1u
          );
          atomicStore(&deferred_closure_ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 2}u], 1u);
        }
      }
    }
  }
}
`;

/**
 * Lightweight 8x8 Pure-POPC Count & Wave-0 Pre-Allocator (`~0.04 ms` @ 1080p).
 * Scans `visibility` (`rg32uint`) for ALL extended pixels (BOTH Scheme 2B HW MRT AND SW/compute
 * VisBuffer — including multi-bin mixed and HW+SW mixed edge tiles):
 *   - Saves exact per-tile `(m1_lo, m1_hi, m2_lo, m2_hi, tflags)` into `ctrl[st]`.
 *   - Packs tiles that fit inside Wave 0's sparse `(s1_cap, s2_cap)` into pure-POPC headers so
 *     both HW MRT and SW VisBuffer write lock-free with ZERO mixed linked list and ZERO drops.
 *   - Enqueues tiles that overflow Wave 0 into `spill_list_a[]` for same-frame Count-Prefix Wave Spill.
 *
 * Preserves the exact 6-binding group(0) contract expected by `ViewGeometryExecution.ts`.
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
var<workgroup> wg_eon: array<u32,64>;

fn prealloc_try_reserve(word_idx: u32, amount: u32, cap: u32) -> u32 {
  var cur = atomicLoad(&ctrl[word_idx]);
  if (cur <= cap && amount + 4096u <= cap - cur) {
    let prev = atomicAdd(&ctrl[word_idx], amount);
    if (prev <= cap && amount <= cap - prev) {
      return prev;
    }
    atomicSub(&ctrl[word_idx], amount);
    cur = atomicLoad(&ctrl[word_idx]);
  }
  loop {
    if (cur > cap || amount > cap - cur) {
      return 0xffffffffu;
    }
    let res = atomicCompareExchangeWeak(&ctrl[word_idx], cur, cur + amount);
    if (res.exchanged) {
      return cur;
    }
    cur = res.old_value;
  }
}

@compute @workgroup_size(8, 8)
fn pre_alloc_extended_tiles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  // Final EON publication is requested only by the post-recovery NativeSurface owner.
  let final_eon=(settings.tiles_y & 0x80000000u)!=0u;
  let slab_enabled=(settings.tiles_y & 0x40000000u)==0u;
  let tiles_y=settings.tiles_y & 0x3fffffffu;
  if (lane == 0u && slab_enabled) {
    atomicStore(&wg_m1_lo, 0u);
    atomicStore(&wg_m1_hi, 0u);
    atomicStore(&wg_m2_lo, 0u);
    atomicStore(&wg_m2_hi, 0u);
    atomicStore(&wg_tflags, 0u);
  }
  workgroupBarrier();

  let pixel = group.xy * 8u + lid.xy;
  let meta0 = pool[0u];
  let meta1 = pool[1u];
  let tiles_x = meta0.x;
  let s1_cap = meta1.x;
  let s2_cap = meta1.z;

  let has_work = tiles_x != 0u && ((slab_enabled && s1_cap != 0u) || final_eon);
  var eon = 0u;
  if (has_work && pixel.x < settings.width && pixel.y < settings.height) {
    let vis = textureLoad(visibility, vec2i(pixel), 0).xy;
    // Fast HW MRT pixels (bit 31 set in vis.y) NEVER have extendedSlab1 (emitExtendedSparseMrt=false),
    // so when !final_eon we skip frame_instances & raster_directory gathers on ~90% of screen pixels.
    let skip_mrt = !final_eon && (vis.y & 0x80000000u) != 0u;
    if (!skip_mrt && !(vis.x == 0xffffffffu && vis.y == 0xffffffffu)) {
      let inst_slot = vis.x;
      if (inst_slot < arrayLength(&frame_instances)) {
        let mat_slot = frame_instances[inst_slot].material_and_bin & 0xffffu;
        if (mat_slot < arrayLength(&raster_directory)) {
          let rdir = raster_directory[mat_slot];
          let rflags = rdir.z;
          if (final_eon && (rdir.w & 3u) == 3u) {
            eon = (rdir.w >> 8u) & 255u;
          }
          if (slab_enabled && s1_cap != 0u && (rflags & 16u) != 0u) {
            let bit = (lid.y << 3u) | lid.x;
            if (bit < 32u) {
              atomicOr(&wg_m1_lo, 1u << bit);
            } else {
              atomicOr(&wg_m1_hi, 1u << (bit - 32u));
            }
            let tf_hint = max((rflags >> 6u) & 0x17fu, 1u);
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
  if (final_eon) {
    wg_eon[lane] = eon;
  }
  workgroupBarrier();

  // Four lanes own four disjoint vec4 words (16 bytes/lane). Skip zero writes since pool EON region was cleared.
  if (final_eon && lane < 4u && tiles_x != 0u && group.x < settings.tiles_x && group.y < tiles_y) {
    let base = pool[2u].x;
    if (base != 0u) {
      var packed = vec4u(0u);
      for (var w = 0u; w < 4u; w++) {
        let i = lane * 16u + w * 4u;
        packed[w] = wg_eon[i] | (wg_eon[i + 1u] << 8u) | (wg_eon[i + 2u] << 16u) | (wg_eon[i + 3u] << 24u);
      }
      if (any(packed != vec4u(0u))) {
        let tile_idx = group.y * tiles_x + group.x;
        pool[(base >> 2u) + tile_idx * 4u + lane] = packed;
      }
    }
  }
  if (slab_enabled && lane == 0u && tiles_x != 0u && group.x < settings.tiles_x && group.y < tiles_y) {
    let m1_lo = atomicLoad(&wg_m1_lo);
    let m1_hi = atomicLoad(&wg_m1_hi);
    if ((m1_lo | m1_hi) != 0u) {
      let tile_idx = group.y * tiles_x + group.x;
      let tile_cap = atomicLoad(&ctrl[6u]);
      if (tile_idx < tile_cap) {
        let m2_lo = atomicLoad(&wg_m2_lo) & m1_lo;
        let m2_hi = atomicLoad(&wg_m2_hi) & m1_hi;
        let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
        let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
        let has_s2 = c2 != 0u && s2_cap != 0u;
        let eff_c2 = select(0u, c2, has_s2);
        let base_tf = max(atomicLoad(&wg_tflags) & select(0x17fu & ~${CLOSURE_TILE_FLAG_SLAB2}u, 0x17fu, has_s2), 1u);
        let tf = base_tf;
        let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
        atomicStore(&ctrl[st + 1u], m1_lo);
        atomicStore(&ctrl[st + 2u], m1_hi);
        atomicStore(&ctrl[st + 3u], select(0u, m2_lo, has_s2));
        atomicStore(&ctrl[st + 4u], select(0u, m2_hi, has_s2));
        atomicStore(&ctrl[st + 5u], tf);

        // R0.19 3-Tier Wave-0 Priority Partition for SSSR + VBAO + Half-GI:
        //   Tier 1 (COAT): full [0, s1_cap) -> guarantees 100% of COAT tiles fit in Wave 0 (0 wave VBAO/Half-GI!).
        //   Tier 2 (SLAB2 without COAT): 93.75% of s1_cap -> preserves 6.25% exclusive headroom for COAT.
        //   Tier 3 (emissive/canopy/thin-film; EON now lives in its own eonWordBase u8 plane):
        //     87.5% of s1_cap -> avoids artificial 6.25% Wave-1 spill & full-scene software Wave-0 replay
        //     while still reserving 12.5% exclusive priority headroom for COAT/SLAB2.
        // Mode 2 is published only after a prior actual single-slab demand fit
        // the selected cap including tile slack. Never apply it to dual slabs.
        // Any larger current demand still enters the same exact spill path.
        let full_single_slab_wave0 = pool[3u].w == 2u && s2_cap == 0u;
        let full_dual_slab_wave0 = pool[3u].w == 3u;
        let sparse_mode = s1_cap < tile_cap * 64u && !full_single_slab_wave0 && !full_dual_slab_wave0;
        let is_coat_tile = (tf & ${CLOSURE_TILE_FLAG_COAT}u) != 0u;
        let is_s2_tile = (tf & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u;
        let s1_low_cap = max(64u, s1_cap - max(64u, s1_cap >> 3u));
        let s1_s2_cap = max(s1_low_cap, s1_cap - max(64u, s1_cap >> 4u));
        let eff_s1_cap = select(s1_cap, select(select(s1_low_cap, s1_s2_cap, is_s2_tile), s1_cap, is_coat_tile), sparse_mode);

        var ok = false;
        var b1 = 0u;
        var b2 = 0u;
        if (eff_c2 == 0u || s2_cap >= s1_cap) {
          b1 = prealloc_try_reserve(0u, c1, eff_s1_cap);
          if (b1 != 0xffffffffu) {
            if (eff_c2 != 0u) {
              b2 = atomicAdd(&ctrl[1u], eff_c2);
            }
            ok = true;
          }
        } else {
          b2 = prealloc_try_reserve(1u, eff_c2, s2_cap);
          if (b2 != 0xffffffffu) {
            b1 = prealloc_try_reserve(0u, c1, eff_s1_cap);
            if (b1 != 0xffffffffu) {
              ok = true;
            }
          }
        }
        if (ok) {
          let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
          pool[h_v4] = vec4u(m1_lo, m1_hi, b1, tf);
          pool[h_v4 + 1u] = vec4u(
            select(0u, m2_lo, has_s2),
            select(0u, m2_hi, has_s2),
            select(0u, b2, has_s2),
            0u
          );
          atomicStore(&ctrl[st], 1u);
          atomicAdd(&ctrl[16u], c1);
          if (eff_c2 != 0u) {
            atomicAdd(&ctrl[17u], eff_c2);
          }
          if (atomicLoad(&ctrl[15u]) == 0u) {
            atomicMax(&ctrl[15u], 1u);
          }
          let w_slot = atomicAdd(&ctrl[3u], 1u);
          if (w_slot < tile_cap) {
            let wt_base = atomicLoad(&ctrl[7u]);
            atomicStore(&ctrl[wt_base + w_slot], tile_idx);
          }
        } else {
          atomicStore(&ctrl[st + 5u], tf | ${CLOSURE_TILE_FLAG_PREALLOC_COMPLETE}u);
          atomicStore(&ctrl[st], 2u);
          let sp_idx = atomicAdd(&ctrl[2u], 1u);
          if (sp_idx < tile_cap) {
            let sp_base = atomicLoad(&ctrl[4u]);
            atomicStore(&ctrl[sp_base + sp_idx], tile_idx);
            atomicAdd(&ctrl[18u], 1u);
            let plan_wg = sp_idx >> 6u;
            atomicMax(
              &ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS}u],
              min(plan_wg + 1u, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u)
            );
            atomicMax(
              &ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 1}u],
              (plan_wg >> 8u) + 1u
            );
            atomicStore(&ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 2}u], 1u);
          }
        }
      }
    }
  }
}
`;

/**
 * Wave 4.8H-7B Zero-UAV `ConstExtFastMrt` (`RT3_AUX` `r32uint`) TileClosurePreAlloc + POPC Materializer.
 * Allocates Wave 0 POPC headers + publishes EON exactly like `TILE_CLOSURE_PRE_ALLOC_WGSL`, AND in the
 * SAME single compute pass directly materializes bit-exact `Slab 1` + `Slab 2` + `reflection_lobes`
 * for all `ConstExtFastMrt` pixels (`(vis.y & 0x80000000u) != 0u && (rdir.w & 4u) != 0u`).
 * Also provides `materialize_const_ext_wave` for lossless Wave 1+ multi-wave spill safety at 4K/8K.
 */
export function tileClosurePreAllocConstExtWgsl(exactReflectionF90: boolean): string {
  const lobeFormat = exactReflectionF90 ? "rgba32uint" : "rg32uint";
  return /* wgsl */ `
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
@group(0) @binding(6) var rt3_aux_tex: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> const_closures: array<vec4u>;
@group(0) @binding(8) var reflection_lobes_out: texture_storage_2d<${lobeFormat}, write>;

var<workgroup> wg_m1_lo: atomic<u32>;
var<workgroup> wg_m1_hi: atomic<u32>;
var<workgroup> wg_m2_lo: atomic<u32>;
var<workgroup> wg_m2_hi: atomic<u32>;
var<workgroup> wg_tflags: atomic<u32>;
var<workgroup> wg_eon: array<u32, 64>;
var<workgroup> wg_alloc_ok: u32;
var<workgroup> wg_wave_tile: u32;
var<workgroup> wg_h0: vec4u;
var<workgroup> wg_h1: vec4u;

fn prealloc_popc_before(lo: u32, hi: u32, bit: u32) -> u32 {
  if (bit < 32u) {
    let mask = select((1u << bit) - 1u, 0u, bit == 0u);
    return countOneBits(lo & mask);
  }
  let sub = bit - 32u;
  let mask = select((1u << sub) - 1u, 0u, sub == 0u);
  return countOneBits(lo) + countOneBits(hi & mask);
}

fn prealloc_mask_has_bit(lo: u32, hi: u32, bit: u32) -> bool {
  if (bit < 32u) {
    return (lo & (1u << bit)) != 0u;
  }
  return (hi & (1u << (bit - 32u))) != 0u;
}

fn const_ext_materialize_pixel(
  pixel: vec2u,
  mat_slot: u32,
  bit: u32,
  h0: vec4u,
  h1: vec4u,
  s1_v4_base: u32,
  s2_v4_base: u32,
  s1_cap: u32,
  s2_cap: u32,
  emissive_enabled: bool
) {
  let rec_base = mat_slot * 2u;
  if (rec_base + 1u >= arrayLength(&const_closures)) {
    return;
  }
  let rec0 = const_closures[rec_base];
  let rec1 = const_closures[rec_base + 1u];
  let aux = textureLoad(rt3_aux_tex, vec2i(pixel), 0).x;
  var pflags = (rec0.z >> 24u) & 255u;
  if (!emissive_enabled) {
    pflags &= ~${CLOSURE_PIXEL_FLAG_EMISSIVE}u;
  }
  let has_coat = (pflags & ${CLOSURE_PIXEL_FLAG_COAT}u) != 0u;
  let has_s2 = (pflags & ${CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u;
  let has_aniso = has_s2 && ((rec1.x >> 24u) != 0u);
  let coat_same_n = ((aux >> 24u) & 1u) != 0u;
  if (coat_same_n) {
    pflags |= ${CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL}u;
  }
  let s1_w0 = select(0u, rec0.x, emissive_enabled);
  let coat_rough_u8 = (aux >> 16u) & 255u;
  let s1_w1 = select(rec0.y, (rec0.y & 0xffff00ffu) | (coat_rough_u8 << 8u), has_coat);
  let coat_oct = select(0u, aux & 0xffffu, has_coat && !coat_same_n && !has_aniso);
  let s1_w2 = coat_oct | (pflags << 24u);
  let slab1 = vec4u(s1_w0, s1_w1, s1_w2, rec0.w);
  let aniso_oct = select(0u, aux & 0xffffu, has_aniso);
  let slab2 = vec4u(rec1.x, (rec1.y & 0xffff0000u) | aniso_oct, rec1.z, rec1.w);
  let p1 = prealloc_popc_before(h0.x, h0.y, bit);
  if (h0.z + p1 < s1_cap) {
    pool[s1_v4_base + h0.z + p1] = slab1;
  }
  if (has_s2 && s2_cap != 0u && prealloc_mask_has_bit(h1.x, h1.y, bit)) {
    let p2 = prealloc_popc_before(h1.x, h1.y, bit);
    if (h1.z + p2 < s2_cap) {
      pool[s2_v4_base + h1.z + p2] = slab2;
    }
  }
  if ((has_coat || has_aniso) && textureDimensions(reflection_lobes_out).x > 1u) {
    let lobe0 = (slab1.y & 0xffffu) | ((slab1.z & 0xffffu) << 16u);
    let lobe1 = (slab2.y & 0xffffu) | ((slab2.x >> 24u) << 16u) | (slab1.z & 0xff000000u);
    textureStore(reflection_lobes_out, vec2i(pixel), vec4u(lobe0, lobe1, 0u, 0u));
  }
}

fn prealloc_try_reserve(word_idx: u32, amount: u32, cap: u32) -> u32 {
  var cur = atomicLoad(&ctrl[word_idx]);
  if (cur <= cap && amount + 4096u <= cap - cur) {
    let prev = atomicAdd(&ctrl[word_idx], amount);
    if (prev <= cap && amount <= cap - prev) {
      return prev;
    }
    atomicSub(&ctrl[word_idx], amount);
    cur = atomicLoad(&ctrl[word_idx]);
  }
  loop {
    if (cur > cap || amount > cap - cur) {
      return 0xffffffffu;
    }
    let res = atomicCompareExchangeWeak(&ctrl[word_idx], cur, cur + amount);
    if (res.exchanged) {
      return cur;
    }
    cur = res.old_value;
  }
}

@compute @workgroup_size(8, 8)
fn pre_alloc_extended_tiles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let final_eon = (settings.tiles_y & 0x80000000u) != 0u;
  let slab_enabled = (settings.tiles_y & 0x40000000u) == 0u;
  let emissive_enabled = (settings.tiles_y & 0x20000000u) == 0u;
  // WGSL §13.3.1 zero-initializes all var<workgroup> atomics/scalars before invocation entry;
  // skipping the redundant zero-clear + Barrier #1 lets all 64 lanes issue visibility DRAM fetches at cycle 0.
  let tiles_y = settings.tiles_y & 0x1fffffffu;

  let pixel = group.xy * 8u + lid.xy;
  let meta0 = pool[0u];
  let meta1 = pool[1u];
  let tiles_x = meta0.x;
  let s1_cap = meta1.x;
  let s2_cap = meta1.z;

  let has_work = tiles_x != 0u && ((slab_enabled && s1_cap != 0u) || final_eon);
  var eon = 0u;
  var px_mat_slot = 0xffffffffu;
  var px_is_const_ext = false;
  let bit = (lid.y << 3u) | lid.x;
  if (has_work && pixel.x < settings.width && pixel.y < settings.height) {
    let vis = textureLoad(visibility, vec2i(pixel), 0).xy;
    if (!(vis.x == 0xffffffffu && vis.y == 0xffffffffu)) {
      let inst_slot = vis.x;
      if (inst_slot < arrayLength(&frame_instances)) {
        let mat_slot = frame_instances[inst_slot].material_and_bin & 0xffffu;
        if (mat_slot < arrayLength(&raster_directory)) {
          let rdir = raster_directory[mat_slot];
          let rflags = rdir.z;
          if (final_eon && (rdir.w & 3u) == 3u) {
            eon = (rdir.w >> 8u) & 255u;
          }
          if (slab_enabled && s1_cap != 0u && (rflags & 16u) != 0u) {
            px_mat_slot = mat_slot;
            px_is_const_ext = ((vis.y & 0x80000000u) != 0u) && ((rdir.w & 4u) != 0u);
            if (bit < 32u) {
              atomicOr(&wg_m1_lo, 1u << bit);
            } else {
              atomicOr(&wg_m1_hi, 1u << (bit - 32u));
            }
            let tf_hint = max((rflags >> 6u) & 0x17fu, 1u);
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
  if (final_eon) {
    wg_eon[lane] = eon;
  }
  workgroupBarrier();

  if (final_eon && lane < 4u && tiles_x != 0u && group.x < settings.tiles_x && group.y < tiles_y) {
    let base = pool[2u].x;
    if (base != 0u) {
      var packed = vec4u(0u);
      for (var w = 0u; w < 4u; w++) {
        let i = lane * 16u + w * 4u;
        packed[w] = wg_eon[i] | (wg_eon[i + 1u] << 8u) | (wg_eon[i + 2u] << 16u) | (wg_eon[i + 3u] << 24u);
      }
      if (any(packed != vec4u(0u))) {
        let tile_idx = group.y * tiles_x + group.x;
        pool[(base >> 2u) + tile_idx * 4u + lane] = packed;
      }
    }
  }
  if (slab_enabled && lane == 0u && tiles_x != 0u && group.x < settings.tiles_x && group.y < tiles_y) {
    let m1_lo = atomicLoad(&wg_m1_lo);
    let m1_hi = atomicLoad(&wg_m1_hi);
    if ((m1_lo | m1_hi) != 0u) {
      let tile_idx = group.y * tiles_x + group.x;
      let tile_cap = atomicLoad(&ctrl[6u]);
      if (tile_idx < tile_cap) {
        let m2_lo = atomicLoad(&wg_m2_lo) & m1_lo;
        let m2_hi = atomicLoad(&wg_m2_hi) & m1_hi;
        let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
        let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
        let has_s2 = c2 != 0u && s2_cap != 0u;
        let eff_c2 = select(0u, c2, has_s2);
        let base_tf = max(atomicLoad(&wg_tflags) & select(0x17fu & ~${CLOSURE_TILE_FLAG_SLAB2}u, 0x17fu, has_s2), 1u);
        let tf = base_tf;
        let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
        atomicStore(&ctrl[st + 1u], m1_lo);
        atomicStore(&ctrl[st + 2u], m1_hi);
        atomicStore(&ctrl[st + 3u], select(0u, m2_lo, has_s2));
        atomicStore(&ctrl[st + 4u], select(0u, m2_hi, has_s2));
        atomicStore(&ctrl[st + 5u], tf);

        let full_single_slab_wave0 = pool[3u].w == 2u && s2_cap == 0u;
        let full_dual_slab_wave0 = pool[3u].w == 3u;
        let sparse_mode = s1_cap < tile_cap * 64u && !full_single_slab_wave0 && !full_dual_slab_wave0;
        let is_coat_tile = (tf & ${CLOSURE_TILE_FLAG_COAT}u) != 0u;
        let is_s2_tile = (tf & ${CLOSURE_TILE_FLAG_SLAB2}u) != 0u;
        let s1_low_cap = max(64u, s1_cap - max(64u, s1_cap >> 3u));
        let s1_s2_cap = max(s1_low_cap, s1_cap - max(64u, s1_cap >> 4u));
        let eff_s1_cap = select(s1_cap, select(select(s1_low_cap, s1_s2_cap, is_s2_tile), s1_cap, is_coat_tile), sparse_mode);

        var ok = false;
        var b1 = 0u;
        var b2 = 0u;
        if (eff_c2 == 0u || s2_cap >= s1_cap) {
          b1 = prealloc_try_reserve(0u, c1, eff_s1_cap);
          if (b1 != 0xffffffffu) {
            if (eff_c2 != 0u) {
              b2 = atomicAdd(&ctrl[1u], eff_c2);
            }
            ok = true;
          }
        } else {
          b2 = prealloc_try_reserve(1u, eff_c2, s2_cap);
          if (b2 != 0xffffffffu) {
            b1 = prealloc_try_reserve(0u, c1, eff_s1_cap);
            if (b1 != 0xffffffffu) {
              ok = true;
            }
          }
        }
        if (ok) {
          let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
          let h0 = vec4u(m1_lo, m1_hi, b1, tf);
          let h1 = vec4u(
            select(0u, m2_lo, has_s2),
            select(0u, m2_hi, has_s2),
            select(0u, b2, has_s2),
            0u
          );
          pool[h_v4] = h0;
          pool[h_v4 + 1u] = h1;
          wg_h0 = h0;
          wg_h1 = h1;
          wg_alloc_ok = 1u;
          atomicStore(&ctrl[st], 1u);
          atomicAdd(&ctrl[16u], c1);
          if (eff_c2 != 0u) {
            atomicAdd(&ctrl[17u], eff_c2);
          }
          if (atomicLoad(&ctrl[15u]) == 0u) {
            atomicMax(&ctrl[15u], 1u);
          }
          let w_slot = atomicAdd(&ctrl[3u], 1u);
          if (w_slot < tile_cap) {
            let wt_base = atomicLoad(&ctrl[7u]);
            atomicStore(&ctrl[wt_base + w_slot], tile_idx);
          }
        } else {
          atomicStore(&ctrl[st + 5u], tf | ${CLOSURE_TILE_FLAG_PREALLOC_COMPLETE}u);
          atomicStore(&ctrl[st], 2u);
          let sp_idx = atomicAdd(&ctrl[2u], 1u);
          if (sp_idx < tile_cap) {
            let sp_base = atomicLoad(&ctrl[4u]);
            atomicStore(&ctrl[sp_base + sp_idx], tile_idx);
            atomicAdd(&ctrl[18u], 1u);
            let plan_wg = sp_idx >> 6u;
            atomicMax(
              &ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS}u],
              min(plan_wg + 1u, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u)
            );
            atomicMax(
              &ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 1}u],
              (plan_wg >> 8u) + 1u
            );
            atomicStore(&ctrl[${SPARSE_CLOSURE_CTRL_INDIRECT_WORDS + 2}u], 1u);
          }
        }
      }
    }
  }
  workgroupBarrier();
  if (px_is_const_ext && wg_alloc_ok != 0u) {
    const_ext_materialize_pixel(
      pixel,
      px_mat_slot,
      bit,
      wg_h0,
      wg_h1,
      meta0.w >> 2u,
      meta1.y >> 2u,
      s1_cap,
      s2_cap,
      emissive_enabled
    );
  }
}

@compute @workgroup_size(8, 8)
fn materialize_const_ext_wave(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let meta0 = pool[0u];
  let meta1 = pool[1u];
  let tiles_x = meta0.x;
  let s1_cap = meta1.x;
  let s2_cap = meta1.z;
  if (lane == 0u) {
    wg_alloc_ok = 0u;
    if (tiles_x != 0u && s1_cap != 0u) {
      let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
      let active_cnt = atomicLoad(&ctrl[3u]);
      if (linear_wg < active_cnt) {
        let wt_base = atomicLoad(&ctrl[7u]);
        let tile_idx = atomicLoad(&ctrl[wt_base + linear_wg]);
        let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        wg_wave_tile = tile_idx;
        wg_h0 = pool[h_v4];
        wg_h1 = pool[h_v4 + 1u];
        wg_alloc_ok = 1u;
      }
    }
  }
  workgroupBarrier();
  if (wg_alloc_ok == 0u) {
    return;
  }
  let tile_idx = wg_wave_tile;
  let h0 = wg_h0;
  let h1 = wg_h1;
  let bit = (lid.y << 3u) | lid.x;
  if (!prealloc_mask_has_bit(h0.x, h0.y, bit)) {
    return;
  }
  let tile_x = tile_idx % tiles_x;
  let tile_y = tile_idx / tiles_x;
  let pixel = vec2u(tile_x * 8u + lid.x, tile_y * 8u + lid.y);
  if (pixel.x >= settings.width || pixel.y >= settings.height) {
    return;
  }
  let vis = textureLoad(visibility, vec2i(pixel), 0).xy;
  if ((vis.y & 0x80000000u) == 0u || (vis.x == 0xffffffffu && vis.y == 0xffffffffu)) {
    return;
  }
  let inst_slot = vis.x;
  if (inst_slot >= arrayLength(&frame_instances)) {
    return;
  }
  let mat_slot = frame_instances[inst_slot].material_and_bin & 0xffffu;
  if (mat_slot >= arrayLength(&raster_directory)) {
    return;
  }
  let rdir = raster_directory[mat_slot];
  if ((rdir.w & 4u) == 0u) {
    return;
  }
  let emissive_enabled = (settings.tiles_y & 0x20000000u) == 0u;
  const_ext_materialize_pixel(
    pixel,
    mat_slot,
    bit,
    h0,
    h1,
    meta0.w >> 2u,
    meta1.y >> 2u,
    s1_cap,
    s2_cap,
    emissive_enabled
  );
}
`;
}

/**
 * Same-Frame Count-Prefix Wave Spill Planner (`TILE_CLOSURE_WAVE_PREPARE_WGSL`).
 *
 * All 4 entry points execute cleanly inside ONE fused `GPUComputePassEncoder` with ZERO
 * `INDIRECT | STORAGE` aliasing (`wave_indirect` is bound ONLY by the two 1-thread direct
 * entry points, and consumed ONLY as an indirect argument buffer by the two indirect entry points):
 *   1. `prepare_wave_clear_indirect` (direct 1 wg, bindings `[pool, ctrl, wave_indirect]`):
 *      Checks `spill_in_count`; if 0, writes `(0,0,0)` to all 3 indirect slots (leaving Wave 0
 *      headers 100% intact for SSSR/ECP/audit!). Otherwise emits 2D indirect args for clearing
 *      previous wave headers and planning the next spill wave, and resets per-wave cursors.
 *   2. `clear_prev_wave_headers` (indirect offset 0, bindings `[pool, ctrl]`):
 *      Zeroes ONLY the previous wave's active tile headers (`O(prev_wave_tiles)`).
 *   3. `plan_spill_wave` (indirect offset 16, bindings `[pool, ctrl]`):
 *      Workgroup-cooperative 64-tile Count-Prefix scan packs as many spilled tiles as fit into
 *      `(s1_cap, s2_cap)` with pure-POPC headers, appending still-overflowing tiles to `spill_out[]`.
 *   4. `finalize_wave_tile_indirect` (direct 1 wg, bindings `[pool, ctrl, wave_indirect]`):
 *      Emits 2D indirect args (`dx <= 256`, `dy <= 65535`, `1` wg/tile) at `wave_indirect[8..10]`
 *      for Wave Shade & Wave Resolve, flips ping-pong `parity`, and mirrors telemetry into `pool[2..3]`.
 */
export const TILE_CLOSURE_WAVE_PREPARE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> pool: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> ctrl: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> wave_indirect: array<u32>;

@compute @workgroup_size(1)
fn prepare_wave_clear_indirect() {
  let tile_cap = atomicLoad(&ctrl[6u]);
  let parity = atomicLoad(&ctrl[19u]) & 1u;
  let in_count_word = select(2u, 11u, parity != 0u);
  let out_count_word = select(11u, 2u, parity != 0u);
  let spill_in = min(atomicLoad(&ctrl[in_count_word]), tile_cap);
  if (spill_in == 0u) {
    wave_indirect[0u] = 0u;
    wave_indirect[1u] = 0u;
    wave_indirect[2u] = 0u;
    wave_indirect[4u] = 0u;
    wave_indirect[5u] = 0u;
    wave_indirect[6u] = 0u;
    wave_indirect[8u] = 0u;
    wave_indirect[9u] = 0u;
    wave_indirect[10u] = 0u;
    wave_indirect[12u] = 0u;
    wave_indirect[13u] = 0u;
    wave_indirect[14u] = 0u;
    wave_indirect[16u] = 0u;
    wave_indirect[17u] = 0u;
    wave_indirect[18u] = 0u;

    atomicStore(&ctrl[8u], 0u);
    atomicStore(&ctrl[9u], 0u);
    atomicStore(&ctrl[13u], 0u);
    atomicStore(&ctrl[14u], 0u);
    let m2 = pool[2u];
    pool[2u] = vec4u(m2.x, m2.y, atomicLoad(&ctrl[16u]), atomicLoad(&ctrl[17u]));
    pool[3u] = vec4u(atomicLoad(&ctrl[15u]), atomicLoad(&ctrl[3u]), pool[3u].z, pool[3u].w);
    return;
  }
  let prev_active = min(atomicLoad(&ctrl[3u]), tile_cap);
  let clear_wg = (prev_active + 63u) >> 6u;
  wave_indirect[0u] = min(clear_wg, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
  wave_indirect[1u] = select(0u, (clear_wg + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE - 1}u) >> 8u, clear_wg != 0u);
  wave_indirect[2u] = select(0u, 1u, clear_wg != 0u);

  let plan_wg = (spill_in + 63u) >> 6u;
  wave_indirect[4u] = min(plan_wg, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
  wave_indirect[5u] = (plan_wg + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE - 1}u) >> 8u;
  wave_indirect[6u] = 1u;

  wave_indirect[8u] = 0u;
  wave_indirect[9u] = 0u;
  wave_indirect[10u] = 0u;
  wave_indirect[12u] = 0u;
  wave_indirect[13u] = 0u;
  wave_indirect[14u] = 0u;
  wave_indirect[16u] = 0u;
  wave_indirect[17u] = 0u;
  wave_indirect[18u] = 0u;

  atomicStore(&ctrl[8u], 0u);
  atomicStore(&ctrl[9u], 0u);
  atomicStore(&ctrl[12u], prev_active);
  atomicStore(&ctrl[13u], spill_in);
  atomicStore(&ctrl[14u], 0u);
  atomicStore(&ctrl[0u], 0u);
  atomicStore(&ctrl[1u], 0u);
  atomicStore(&ctrl[3u], 0u);
  atomicStore(&ctrl[out_count_word], 0u);
}

@compute @workgroup_size(1)
fn finalize_wave_tile_indirect() {
  let spill_in = atomicLoad(&ctrl[13u]);
  if (spill_in == 0u) {
    return;
  }
  let tile_cap = atomicLoad(&ctrl[6u]);
  let wave_active = min(atomicLoad(&ctrl[3u]), tile_cap);
  let tile_dx = min(wave_active, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
  let tile_dy = select(0u, (wave_active + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE - 1}u) >> 8u, wave_active != 0u);
  let tile_dz = select(0u, 1u, wave_active != 0u);
  wave_indirect[8u] = tile_dx;
  wave_indirect[9u] = tile_dy;
  wave_indirect[10u] = tile_dz;

  let wave_coat = min(atomicLoad(&ctrl[8u]), tile_cap);
  wave_indirect[12u] = min(wave_coat, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
  wave_indirect[13u] = select(0u, (wave_coat + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE - 1}u) >> 8u, wave_coat != 0u);
  wave_indirect[14u] = select(0u, 1u, wave_coat != 0u);

  let wave_fr = min(atomicLoad(&ctrl[14u]), tile_cap);
  wave_indirect[16u] = min(wave_fr, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
  wave_indirect[17u] = select(0u, (wave_fr + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE - 1}u) >> 8u, wave_fr != 0u);
  wave_indirect[18u] = select(0u, 1u, wave_fr != 0u);

  if (wave_active > 0u) {
    atomicAdd(&ctrl[15u], 1u);
  }
  let old_parity = atomicLoad(&ctrl[19u]) & 1u;
  let old_in_word = select(2u, 11u, old_parity != 0u);
  atomicStore(&ctrl[old_in_word], 0u);
  atomicStore(&ctrl[13u], 0u);
  atomicStore(&ctrl[19u], old_parity ^ 1u);

  let m2 = pool[2u];
  pool[2u] = vec4u(m2.x, m2.y, atomicLoad(&ctrl[16u]), atomicLoad(&ctrl[17u]));
  pool[3u] = vec4u(atomicLoad(&ctrl[15u]), wave_active, pool[3u].z, pool[3u].w);
}

// MegaLights must finish all material samples before its frame-wide history filter.
// If it consumed more than one wave, start the environment resolve from the
// immutable tile masks; the previous material payload addresses have expired.
@compute @workgroup_size(1)
fn prepare_wave_replay() {
  let replay = atomicLoad(&ctrl[15u]) > 1u;
  let tile_cap = atomicLoad(&ctrl[6u]);
  let groups = select(0u, (tile_cap + 63u) >> 6u, replay);
  wave_indirect[0u] = min(groups, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
  wave_indirect[1u] = (groups + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE - 1}u) >> 8u;
  wave_indirect[2u] = select(0u, 1u, groups != 0u);
  if (replay) {
    atomicStore(&ctrl[2u], tile_cap);
    atomicStore(&ctrl[3u], 0u);
    atomicStore(&ctrl[11u], 0u);
    atomicStore(&ctrl[15u], 0u);
    atomicStore(&ctrl[16u], 0u);
    atomicStore(&ctrl[17u], 0u);
    atomicStore(&ctrl[19u], 0u);
  }
}
`;

/** Indirect 2-binding wave execution kernels (`[pool, ctrl]` ONLY — zero `wave_indirect` binding!). */
export const TILE_CLOSURE_WAVE_PLAN_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> pool: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> ctrl: array<atomic<u32>>;

var<workgroup> wg_scan1: array<u32, 64>;
var<workgroup> wg_scan2: array<u32, 64>;
var<workgroup> wg_scan3: array<u32, 64>;
var<workgroup> wg_fit_count: u32;
var<workgroup> wg_asym_fallback: u32;
var<workgroup> wg_base1: u32;
var<workgroup> wg_base2: u32;
var<workgroup> wg_base3: u32;
var<workgroup> wg_ok_c1: atomic<u32>;
var<workgroup> wg_ok_c2: atomic<u32>;

fn wave_try_reserve(word_idx: u32, amount: u32, cap: u32) -> u32 {
  var cur = atomicLoad(&ctrl[word_idx]);
  loop {
    if (cur > cap || amount > cap - cur) {
      return 0xffffffffu;
    }
    let res = atomicCompareExchangeWeak(&ctrl[word_idx], cur, cur + amount);
    if (res.exchanged) {
      return cur;
    }
    cur = res.old_value;
  }
}

@compute @workgroup_size(64)
fn clear_prev_wave_headers(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile_cap = atomicLoad(&ctrl[6u]);
  let prev_active = min(atomicLoad(&ctrl[12u]), tile_cap);
  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let idx = (linear_wg << 6u) + lane;
  if (idx >= prev_active) {
    return;
  }
  let wt_base = atomicLoad(&ctrl[7u]);
  let tile_idx = atomicLoad(&ctrl[wt_base + idx]);
  if (tile_idx >= tile_cap) {
    return;
  }
  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  pool[h_v4] = vec4u(0u);
  pool[h_v4 + 1u] = vec4u(0u);
  let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  _ = atomicCompareExchangeWeak(&ctrl[st], 1u, 3u);
}

@compute @workgroup_size(64)
fn requeue_wave_tiles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile = ((group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x) << 6u) + lane;
  if (tile >= atomicLoad(&ctrl[6u])) { return; }
  let state = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  let mask = atomicLoad(&ctrl[state + 1u]) | atomicLoad(&ctrl[state + 2u]);
  if (mask != 0u) {
    let header = ${SPARSE_CLOSURE_POOL_META_V4}u + tile * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
    pool[header] = vec4u(0u);
    pool[header + 1u] = vec4u(0u);
    atomicStore(&ctrl[state], 2u);
  }
  // The next planner already skips empty masks. Each lane owns one queue
  // slot, so replay never needs an atomic append or a second tile list.
  atomicStore(&ctrl[atomicLoad(&ctrl[4u]) + tile], tile);
}

@compute @workgroup_size(64)
fn plan_spill_wave(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile_cap = atomicLoad(&ctrl[6u]);
  let spill_in = min(atomicLoad(&ctrl[13u]), tile_cap);
  let parity = atomicLoad(&ctrl[19u]) & 1u;
  let in_base = atomicLoad(&ctrl[select(4u, 5u, parity != 0u)]);
  let out_base = atomicLoad(&ctrl[select(5u, 4u, parity != 0u)]);
  let out_count_word = select(11u, 2u, parity != 0u);
  let wt_base = atomicLoad(&ctrl[7u]);
  let meta1 = pool[1u];
  let s1_cap = meta1.x;
  let s2_cap = meta1.z;

  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let idx = (linear_wg << 6u) + lane;

  var valid = false;
  var tile_idx = 0u;
  var m1_lo = 0u;
  var m1_hi = 0u;
  var m2_lo = 0u;
  var m2_hi = 0u;
  var tf = 0u;
  var c1 = 0u;
  var c2 = 0u;

  if (idx < spill_in) {
    tile_idx = atomicLoad(&ctrl[in_base + idx]);
    if (tile_idx < tile_cap) {
      let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
      m1_lo = atomicLoad(&ctrl[st + 1u]);
      m1_hi = atomicLoad(&ctrl[st + 2u]);
      if ((m1_lo | m1_hi) != 0u) {
        valid = true;
        let raw_m2_lo = atomicLoad(&ctrl[st + 3u]);
        let raw_m2_hi = atomicLoad(&ctrl[st + 4u]);
        let can_s2 = s2_cap != 0u;
        m2_lo = select(0u, raw_m2_lo & m1_lo, can_s2);
        m2_hi = select(0u, raw_m2_hi & m1_hi, can_s2);
        c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
        c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
        let has_s2 = c2 != 0u;
        let raw_tf = atomicLoad(&ctrl[st + 5u]) & 0x7fu;
        tf = max(raw_tf & select(~${CLOSURE_TILE_FLAG_SLAB2}u, 0x7fu, has_s2), 1u);
      }
    }
  }

  // Workgroup-cooperative 64-tile Count-Prefix inclusive scan (Hillis-Steele in LDS).
  wg_scan1[lane] = c1;
  wg_scan2[lane] = c2;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    var add1 = 0u;
    var add2 = 0u;
    if (lane >= stride) {
      add1 = wg_scan1[lane - stride];
      add2 = wg_scan2[lane - stride];
    }
    workgroupBarrier();
    wg_scan1[lane] += add1;
    wg_scan2[lane] += add2;
    workgroupBarrier();
  }

  if (lane == 0u) {
    wg_fit_count = 0u;
    wg_asym_fallback = 0u;
    wg_base1 = 0u;
    wg_base2 = 0u;
    wg_base3 = 0u;
    atomicStore(&wg_ok_c1, 0u);
    atomicStore(&wg_ok_c2, 0u);
    let tot1 = wg_scan1[63u];
    let tot2 = wg_scan2[63u];
    // Zero-contention workgroup-level Count-Prefix reservation (at most 1 CAS per 64 tiles, zero per-thread spin-lock!).
    // When s2_cap >= s1_cap (or tot2 == 0), mask2 subset mask1 => sum(c2) <= sum(c1) <= s1_cap <= s2_cap.
    // If full 64-tile tot1 exceeds remaining s1_cap, binary-search wg_scan1[0..63] in LDS for the maximal
    // fitting prefix (proving committed >= s1_cap - 63 per full wave with ZERO per-thread CAS contention!).
    if (tot1 > 0u && (tot2 == 0u || s2_cap >= s1_cap)) {
      var cur = atomicLoad(&ctrl[0u]);
      loop {
        if (cur >= s1_cap) {
          break;
        }
        let rem = s1_cap - cur;
        var fit = 0u;
        var need1 = 0u;
        var need2 = 0u;
        if (tot1 <= rem) {
          fit = 64u;
          need1 = tot1;
          need2 = tot2;
        } else {
          var lo = 0u;
          var hi = 64u;
          while (lo < hi) {
            let mid = (lo + hi) >> 1u;
            if (wg_scan1[mid] <= rem) {
              lo = mid + 1u;
            } else {
              hi = mid;
            }
          }
          fit = lo;
          if (fit == 0u) {
            break;
          }
          need1 = wg_scan1[fit - 1u];
          need2 = wg_scan2[fit - 1u];
        }
        let res = atomicCompareExchangeWeak(&ctrl[0u], cur, cur + need1);
        if (res.exchanged) {
          wg_base1 = cur;
          wg_base2 = select(0u, atomicAdd(&ctrl[1u], need2), need2 != 0u);
          wg_fit_count = fit;
          break;
        }
        cur = res.old_value;
      }
    } else if (tot1 > 0u) {
      wg_asym_fallback = 1u;
    }
  }
  workgroupBarrier();

  var ok = false;
  var b1 = 0u;
  var b2 = 0u;
  if (valid) {
    if (lane < wg_fit_count) {
      b1 = wg_base1 + wg_scan1[lane] - c1;
      b2 = wg_base2 + wg_scan2[lane] - c2;
      ok = true;
    } else if (wg_asym_fallback != 0u && atomicLoad(&ctrl[0u]) + c1 <= s1_cap && atomicLoad(&ctrl[1u]) + c2 <= s2_cap) {
      b2 = wave_try_reserve(1u, c2, s2_cap);
      if (b2 != 0xffffffffu) {
        b1 = wave_try_reserve(0u, c1, s1_cap);
        if (b1 != 0xffffffffu) {
          ok = true;
        }
      }
    }
  }

  // Workgroup-cooperative 64-tile bulk list push (64x fewer global atomics on wave_tiles, spill_out, full_route_tiles!).
  let is_full_route = valid && ok;
  let is_coat = valid && ok && ((tf & ${CLOSURE_TILE_FLAG_COAT}u) != 0u);
  wg_scan1[lane] = select(0u, 1u, valid && !ok);
  wg_scan2[lane] = select(0u, 1u, valid && ok);
  wg_scan3[lane] = select(0u, 1u, is_full_route);
  if (valid && ok) {
    atomicAdd(&wg_ok_c1, c1);
    if (c2 != 0u) {
      atomicAdd(&wg_ok_c2, c2);
    }
  }
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    var add_sp = 0u;
    var add_ok = 0u;
    var add_fr = 0u;
    if (lane >= stride) {
      add_sp = wg_scan1[lane - stride];
      add_ok = wg_scan2[lane - stride];
      add_fr = wg_scan3[lane - stride];
    }
    workgroupBarrier();
    wg_scan1[lane] += add_sp;
    wg_scan2[lane] += add_ok;
    wg_scan3[lane] += add_fr;
    workgroupBarrier();
  }
  if (lane == 0u) {
    let tot_sp = wg_scan1[63u];
    let tot_ok = wg_scan2[63u];
    let tot_fr = wg_scan3[63u];
    wg_base1 = select(0u, atomicAdd(&ctrl[out_count_word], tot_sp), tot_sp > 0u);
    wg_base2 = select(0u, atomicAdd(&ctrl[3u], tot_ok), tot_ok > 0u);
    wg_base3 = select(0u, atomicAdd(&ctrl[14u], tot_fr), tot_fr > 0u);
    if (tot_ok > 0u) {
      let sc1 = atomicLoad(&wg_ok_c1);
      let sc2 = atomicLoad(&wg_ok_c2);
      if (sc1 > 0u) { atomicAdd(&ctrl[16u], sc1); }
      if (sc2 > 0u) { atomicAdd(&ctrl[17u], sc2); }
    }
  }
  workgroupBarrier();

  if (!valid) {
    return;
  }

  let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  if (ok) {
    let has_s2 = c2 != 0u;
    let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
    pool[h_v4] = vec4u(m1_lo, m1_hi, b1, tf);
    pool[h_v4 + 1u] = vec4u(
      select(0u, m2_lo, has_s2),
      select(0u, m2_hi, has_s2),
      select(0u, b2, has_s2),
      0u
    );
    atomicStore(&ctrl[st], 1u);
    let w_slot = wg_base2 + wg_scan2[lane] - 1u;
    if (w_slot < tile_cap) {
      atomicStore(&ctrl[wt_base + w_slot], tile_idx);
    }
    if (is_full_route) {
      let fr_base = atomicLoad(&ctrl[5u]) + tile_cap;
      let fr_slot = wg_base3 + wg_scan3[lane] - 1u;
      if (fr_slot < tile_cap) {
        atomicStore(&ctrl[fr_base + fr_slot], tile_idx);
      }
    }
    if (is_coat) {
      let ct_base = atomicLoad(&ctrl[5u]) + tile_cap * 2u;
      let ct_slot = atomicAdd(&ctrl[8u], 1u);
      if (ct_slot < tile_cap) {
        atomicStore(&ctrl[ct_base + ct_slot], tile_idx);
      }
    }
  } else {
    atomicStore(&ctrl[st], 2u);
    let sp_slot = wg_base1 + wg_scan1[lane] - 1u;
    if (sp_slot < tile_cap) {
      atomicStore(&ctrl[out_base + sp_slot], tile_idx);
    }
  }
}
`;

/**
 * Compact wave-spill micro-vis queue builder (`TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL`) for VT
 * `microVisAttr` routes during same-frame Wave Spill (`w >= 1`). Reuses `NativeExecutionBins.queue`
 * & `scratch` after `encodeGBuffer` completes with zero extra material PSOs or large buffers.
 */
export const TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL = /* wgsl */ `
${GPU_FRAME_INSTANCE_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}

struct WaveMicroQueueSettings {
  dims_bins_meta: vec4u,      // x=width, y=height, z=bins, w=metadata_words
  chunk_info: vec4u,          // x=chunk_cap, y=chunk_count, z=chunk_table_offset, w=max_groups
  extra: vec4u,               // x=pixels, y=0, z=0, w=0
}

@group(0) @binding(0) var<uniform> settings: WaveMicroQueueSettings;
@group(0) @binding(1) var visibility: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(3) var<storage, read> native_publication: array<u32>;
@group(0) @binding(4) var<storage, read> pool: array<vec4u>;
@group(0) @binding(5) var<storage, read> ctrl: array<u32>;
@group(0) @binding(6) var<storage, read_write> scratch: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> queue: array<u32>;

${nativePublicationAccessors("native_publication")}

fn wm_tile_has_bit(pixel: vec2u) -> bool {
  let tiles_x = pool[0u].x;
  if (tiles_x == 0u) {
    return false;
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let h0 = pool[${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u];
  if (h0.w == 0u) {
    return false;
  }
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  if (bit < 32u) {
    return (h0.x & (1u << bit)) != 0u;
  }
  return (h0.y & (1u << (bit - 32u))) != 0u;
}

fn wm_pixel_bin(pixel: vec2u) -> u32 {
  let raw_key = textureLoad(visibility, vec2i(pixel), 0).xy;
  if (all(raw_key == vec2u(0xffffffffu)) || all(raw_key == vec2u(0xfffffffeu))) {
    return 0xffffffffu;
  }
  let inst_slot = raw_key.x;
  if (inst_slot >= arrayLength(&frame_instances)) {
    return 0xffffffffu;
  }
  let mat_slot = frame_instances[inst_slot].material_and_bin & 0xffffu;
  if (mat_slot >= native_material_count()) {
    return 0xffffffffu;
  }
  let entry = native_material_entry(mat_slot);
  if (entry.program_index == 0xffffffffu || entry.execution_bin >= settings.dims_bins_meta.z) {
    return 0xffffffffu;
  }
  return entry.execution_bin;
}

@compute @workgroup_size(64)
fn wave_micro_reset(@builtin(local_invocation_index) lane: u32) {
  let bins = settings.dims_bins_meta.z;
  let scratch_words = 4u + bins * 4u;
  for (var i = lane; i < scratch_words; i += 64u) {
    atomicStore(&scratch[i], 0u);
  }
  for (var b = lane; b < bins; b += 64u) {
    let bin_base = b * 8u;
    queue[bin_base] = 0u;
    queue[bin_base + 1u] = 0u;
    queue[bin_base + 2u] = 0u;
    queue[bin_base + 3u] = 0u;
    queue[bin_base + 4u] = 0u;
  }
  let chunk_count = settings.chunk_info.y;
  let table_off = settings.chunk_info.z;
  for (var c = lane; c < chunk_count; c += 64u) {
    let base = table_off + c * 4u;
    queue[base] = 0u;
    queue[base + 1u] = 0u;
    queue[base + 2u] = 0u;
    queue[base + 3u] = 0u;
  }
  let rec_total = chunk_count * bins;
  let rec_base = table_off + chunk_count * 4u;
  for (var r = lane; r < rec_total; r += 64u) {
    let rec = rec_base + r * 8u;
    queue[rec] = 0u;
    queue[rec + 1u] = 0u;
    queue[rec + 2u] = 0u;
    queue[rec + 3u] = 0u;
  }
}

@compute @workgroup_size(64)
fn wave_micro_count(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tiles_x = pool[0u].x;
  let wave_count = ctrl[14u];
  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  if (linear_wg >= wave_count || tiles_x == 0u) {
    return;
  }
  let fr_base = ctrl[5u] + ctrl[6u];
  let tile_idx = ctrl[fr_base + linear_wg];
  let pixel = vec2u((tile_idx % tiles_x) * 8u + (lane & 7u), (tile_idx / tiles_x) * 8u + (lane >> 3u));
  if (pixel.x >= settings.dims_bins_meta.x || pixel.y >= settings.dims_bins_meta.y || !wm_tile_has_bit(pixel)) {
    return;
  }
  let bin = wm_pixel_bin(pixel);
  if (bin != 0xffffffffu) {
    atomicAdd(&scratch[4u + bin], 1u);
  }
}

var<workgroup> wm_scan: array<u32, 64>;
var<workgroup> wm_running: u32;
var<workgroup> wm_active: u32;

@compute @workgroup_size(64)
fn wave_micro_finalize(@builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) {
    wm_active = ctrl[14u];
    wm_running = 0u;
  }
  if (workgroupUniformLoad(&wm_active) == 0u) {
    return;
  }
  let bins = settings.dims_bins_meta.z;
  let meta_words = settings.dims_bins_meta.w;
  let chunk_cap = settings.chunk_info.x;
  let chunk_count = settings.chunk_info.y;
  let table_off = settings.chunk_info.z;
  let max_groups = settings.chunk_info.w;
  let pixels = settings.extra.x;
  let bin_chunks = (bins + 63u) / 64u;
  for (var bc = 0u; bc < bin_chunks; bc++) {
    let bin = bc * 64u + lane;
    let count = select(0u, min(atomicLoad(&scratch[4u + bin]), pixels), bin < bins);
    wm_scan[lane] = count;
    workgroupBarrier();
    for (var stride = 1u; stride < 64u; stride <<= 1u) {
      var prev = 0u;
      if (lane >= stride) {
        prev = wm_scan[lane - stride];
      }
      workgroupBarrier();
      wm_scan[lane] += prev;
      workgroupBarrier();
    }
    let exclusive = wm_running + wm_scan[lane] - count;
    if (bin < bins) {
      let base = bin * 8u;
      queue[base] = meta_words + exclusive;
      queue[base + 1u] = count;
      let bin_groups = (count + 63u) / 64u;
      let bx = min(bin_groups, max_groups);
      let by = select(0u, (bin_groups + max(bx, 1u) - 1u) / max(bx, 1u), bin_groups != 0u);
      queue[base + 2u] = bx;
      queue[base + 3u] = by;
      queue[base + 4u] = select(0u, 1u, bin_groups != 0u);
      let bin_end = exclusive + count;
      let table_base = table_off + chunk_count * 4u;
      for (var c = 0u; c < chunk_count; c++) {
        let c_start = c * chunk_cap;
        let c_end = c_start + chunk_cap;
        let ov_start = max(exclusive, c_start);
        let ov_end = min(bin_end, c_end);
        let ov_count = select(0u, ov_end - ov_start, ov_end > ov_start);
        let ov_groups = (ov_count + 63u) / 64u;
        let ox = min(ov_groups, max_groups);
        let oy = select(0u, (ov_groups + max(ox, 1u) - 1u) / max(ox, 1u), ov_groups != 0u);
        let rec = table_base + (c * bins + bin) * 8u;
        queue[rec] = ox;
        queue[rec + 1u] = oy;
        queue[rec + 2u] = select(0u, 1u, ov_groups != 0u);
        queue[rec + 3u] = ov_count;
        queue[rec + 4u] = meta_words + ov_start;
        queue[rec + 5u] = ov_start - c_start;
        queue[rec + 6u] = exclusive;
        queue[rec + 7u] = 0u;
      }
    }
    workgroupBarrier();
    if (lane == 0u) {
      wm_running += wm_scan[63u];
    }
    workgroupBarrier();
  }
  let total_px = min(wm_running, pixels);
  for (var c = lane; c < chunk_count; c += 64u) {
    let c_start = c * chunk_cap;
    let c_count = select(0u, min(total_px - c_start, chunk_cap), total_px > c_start);
    let c_groups = (c_count + 63u) / 64u;
    let cx = min(c_groups, max_groups);
    let cy = select(0u, (c_groups + max(cx, 1u) - 1u) / max(cx, 1u), c_groups != 0u);
    let base = table_off + c * 4u;
    queue[base] = cx;
    queue[base + 1u] = cy;
    queue[base + 2u] = select(0u, 1u, c_groups != 0u);
    queue[base + 3u] = c_count;
  }
}

@compute @workgroup_size(64)
fn wave_micro_scatter(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tiles_x = pool[0u].x;
  let wave_count = ctrl[14u];
  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  if (linear_wg >= wave_count || tiles_x == 0u) {
    return;
  }
  let fr_base = ctrl[5u] + ctrl[6u];
  let tile_idx = ctrl[fr_base + linear_wg];
  let pixel = vec2u((tile_idx % tiles_x) * 8u + (lane & 7u), (tile_idx / tiles_x) * 8u + (lane >> 3u));
  if (pixel.x >= settings.dims_bins_meta.x || pixel.y >= settings.dims_bins_meta.y || !wm_tile_has_bit(pixel)) {
    return;
  }
  let bin = wm_pixel_bin(pixel);
  if (bin != 0xffffffffu) {
    let bins = settings.dims_bins_meta.z;
    let slot = atomicAdd(&scratch[4u + bins + bin], 1u);
    let dest = queue[bin * 8u] + slot;
    let packed_xy = (pixel.x & 0x3fffu) | ((pixel.y & 0x3fffu) << 16u);
    if (dest < settings.dims_bins_meta.w + settings.extra.x) {
      queue[dest] = packed_xy;
    }
  }
}
`;
