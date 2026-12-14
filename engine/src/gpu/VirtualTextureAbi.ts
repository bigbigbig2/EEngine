export const VT_TILE_SIZE = 144;
export const VT_ATLAS_TILES = 16;
export const VT_ATLAS_SIZE = VT_TILE_SIZE * VT_ATLAS_TILES;
export const VT_PAGE_CAPACITY = 1_048_576;
export const VT_TABLE_WIDTH = 1024;
export const VT_FEEDBACK_CAPACITY = 65_536;
export const VT_FEEDBACK_HEADER_WORDS = 16;
export const VT_MIP_WORDS = 4;
/** Compact per-VT-texture metadata footprint: [w0, h0, base0, packed_levels_tail_flags]. */
export const VT_COMPACT_WORDS = 4;
/** Schema4 logical dimensions reach 65536: log2(65536) + 1. */
export const VT_MAX_MIP_LEVELS = 17;
export const VT_FEEDBACK_MAILBOX_WORDS = 256;
/** Non-atomic Pass 1 tile feedback slab: compact hashed 4096x4 hits + 4096 miss + 2048 fallback (88 KiB). */
export const VT_FEEDBACK_TILE_SLOTS = 4_096 * 4;
export const VT_FEEDBACK_MISS_SLOTS = 4_096;
export const VT_FEEDBACK_FALLBACK_SLOTS = 2_048;
export const VT_FEEDBACK_TILE_WORDS =
  VT_FEEDBACK_TILE_SLOTS + VT_FEEDBACK_MISS_SLOTS + VT_FEEDBACK_FALLBACK_SLOTS;
export const VT_MISSING = 0xffffffff;
/** Sentinel physical slot value in the rgba16uint page table. */
export const VT_SLOT_MISSING = 0xffff;
export const VT_WANTED = 0x40000000;
export const VT_USED = 0x80000000;
export const VT_IMPORTANT = 0x20000000;
export const VT_PAGE_MASK = VT_PAGE_CAPACITY - 1;

export interface VirtualTextureSettings {
  readonly colorBytes: number;
  readonly linearBytes: number;
  readonly scalarBytes: number;
  readonly metadataBytes: number;
  readonly uploadBytes: number;
  readonly copies: number;
  /** Opt-in UV-motion speculation. False avoids work on unproven trajectories. */
  readonly prefetch: boolean;
  /** Opt-in central-screen scheduling; physical batching remains intact. */
  readonly screenPriority: boolean;
  /** Zero-recook load-time promotion of <=1K POT virtual textures into resident 2D arrays. */
  readonly promoteSmallVirtualTextures: boolean;
  /** Resident VRAM cap for promoted <=1K virtual textures (default 256 MiB). */
  readonly smallPromotionBudgetBytes: number;
}
/** Card G.6a: VRAM ceiling below which constrained 4 GiB tier budgets apply (preserving 144 MiB atlas). */
export const VT_4GIB_VRAM_THRESHOLD_BYTES = Math.floor(4.5 * 1024 ** 3);

export function virtualTextureBudgetSummary(settings: VirtualTextureSettings): Readonly<{
  readonly physicalAtlasBytes: number;
  readonly metadataBytes: number;
  readonly uploadBytes: number;
  readonly smallPromotionBudgetBytes: number;
  readonly totalBytes: number;
}> {
  const physicalAtlasBytes = settings.colorBytes + settings.linearBytes + settings.scalarBytes;
  const totalBytes =
    physicalAtlasBytes + settings.metadataBytes + settings.uploadBytes + settings.smallPromotionBudgetBytes;
  return Object.freeze({
    physicalAtlasBytes,
    metadataBytes: settings.metadataBytes,
    uploadBytes: settings.uploadBytes,
    smallPromotionBudgetBytes: settings.smallPromotionBudgetBytes,
    totalBytes,
  });
}

export function virtualTextureSettings(
  input: Partial<VirtualTextureSettings> = {},
  limits?: Partial<Pick<GPUSupportedLimits, "maxStorageBufferBindingSize">>,
  vramBudgetBytes?: number,
): VirtualTextureSettings {
  const desktopLimits =
    limits === undefined ||
    Number(limits.maxStorageBufferBindingSize ?? 512 * 1024 ** 2) >= 512 * 1024 ** 2;
  // Card G.6a: Bind VT memory policy to real GpuVramGovernor VRAM tier instead of maxStorageBufferBindingSize alone.
  // On <= 4 GiB GPUs (e.g. GTX 1650 Ti), preserve the full 144 MiB physical atlas (preventing -1.58 MIP thrash
  // under Uber-VT-Pure) while cutting bloated smallPromotionBudgetBytes (256 -> 32 MiB), metadata (32 -> 16 MiB),
  // and upload staging (16 -> 4 MiB) -> 196 MiB + <= 2 MiB NTC ring <= 198 MiB (vs 520 MiB legacy, freeing ~322 MiB).
  const isConstrained4GiB =
    !desktopLimits ||
    (vramBudgetBytes !== undefined &&
      Number.isFinite(vramBudgetBytes) &&
      vramBudgetBytes > 0 &&
      vramBudgetBytes <= VT_4GIB_VRAM_THRESHOLD_BYTES);
  const result = {
    colorBytes: 64 * 1024 ** 2,
    linearBytes: 64 * 1024 ** 2,
    scalarBytes: (desktopLimits ? 16 : 8) * 1024 ** 2,
    metadataBytes: (isConstrained4GiB ? 16 : 32) * 1024 ** 2,
    uploadBytes: (isConstrained4GiB ? 4 : 16) * 1024 ** 2,
    copies: isConstrained4GiB ? 128 : 256,
    prefetch: false,
    screenPriority: false,
    promoteSmallVirtualTextures: desktopLimits,
    smallPromotionBudgetBytes: (isConstrained4GiB ? 32 : 256) * 1024 ** 2,
    ...input,
  };
  for (const [key, value] of Object.entries(result)) {
    if (key === "prefetch" || key === "screenPriority" || key === "promoteSmallVirtualTextures") {
      if (typeof value !== "boolean") throw new TypeError(`VT ${key} must be boolean`);
      continue;
    }
    if (key === "smallPromotionBudgetBytes") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`VT ${key} must be a non-negative integer`);
      }
      continue;
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`VT ${key} must be a positive integer`);
    }
  }
  if (
    result.colorBytes + result.linearBytes + result.scalarBytes > 1024 * 1024 ** 2 ||
    result.metadataBytes > 32 * 1024 ** 2 ||
    result.uploadBytes > 32 * 1024 ** 2 ||
    result.copies > 512 ||
    result.smallPromotionBudgetBytes > 512 * 1024 ** 2
  ) {
    throw new RangeError("VT settings exceed the admitted v2 working set");
  }
  return Object.freeze(result);
}
export function virtualTextureFeedbackLayout(
  pages: number,
  capacity = VT_FEEDBACK_CAPACITY,
  importance = false,
  tileSlab = false,
) {
  if (
    !Number.isSafeInteger(pages) ||
    pages < 1 ||
    pages > VT_PAGE_CAPACITY ||
    !Number.isSafeInteger(capacity) ||
    capacity < 1 ||
    capacity > VT_FEEDBACK_CAPACITY
  ) {
    throw new RangeError("VT feedback exceeds its page/append capacity");
  }
  const words = Math.ceil(pages / 32);
  const wanted = VT_FEEDBACK_HEADER_WORDS;
  const used = wanted + words;
  const union = used + words;
  const important = union + words;
  const queue = important + (importance ? words : 0);
  const tileOffset = tileSlab ? queue + capacity : 0;
  const tileWords = tileSlab ? VT_FEEDBACK_TILE_WORDS : 0;
  return Object.freeze({
    words,
    wanted,
    used,
    union,
    important,
    queue,
    capacity,
    tileOffset,
    tileWords,
    bytes: (queue + capacity + tileWords) * 4,
  });
}

export interface VirtualTextureMipRoute {
  readonly width: number;
  readonly height: number;
  readonly gridWidth: number;
  readonly base: number;
  readonly origin: readonly [number, number];
}
export interface VirtualTextureRoute {
  readonly table: GPUTexture;
  readonly tableView: GPUTextureView;
  readonly atlas: GPUTexture;
  readonly atlasView: GPUTextureView;
  readonly tailFirst: number;
  readonly screenPriority?: boolean;
  /** Channel slot inside rgba16uint page table: 0=.r, 1=.g, 2=.b. */
  readonly channel?: number;
  readonly mips: readonly VirtualTextureMipRoute[];
}
