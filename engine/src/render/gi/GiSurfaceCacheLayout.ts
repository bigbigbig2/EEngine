// GI P3-S1: host-side planning of the surface cache (docs/design/eengine-gi-2026-11.md, "P3").
//
// Pure functions only, so Node contract tests check the exact contract the GPU owner
// (GiSurfaceCache) uploads:
//   - the card atlas tiers and their bytes (the GiGpuOwner admission ceiling);
//   - a deterministic page + buddy allocator: 128^2 pages, cards 8^2..128^2 (powers of two);
//   - axis-aligned cards derived at run time from an asset's mip-0 SDF bricks, split into
//     brick clusters (<= 4 m per cluster, <= 64 cards per product). The cooker is unchanged;
//     S4 moves this derivation offline.

import {
  MESH_SDF_BRICK_SPAN_V1,
  MESH_SDF_BRIXEL_METRES_V1,
  meshSdfMipBrixelMetresV1,
  type MeshSdfSectionV1
} from "../../assets/MeshSdfFormatV1.js";

export const GI_CARD_PAGE_TEXELS = 128;
export const GI_CARD_MIN_TEXELS = 8;
export const GI_CARD_MAX_TEXELS = 128;
/** Card record: 4 x vec4f (origin + axis, extent, atlas rect, instance / flags). */
export const GI_CARD_RECORD_BYTES = 64;
export const GI_CARD_MAX_CARDS = 16384;
export const GI_CARD_MAX_PER_PRODUCT = 64;
/** SDF instances the instance -> card side table covers (firstCard, cardCount: 8 B each). */
export const GI_CARD_MAX_INSTANCES = 65536;
export const GI_CARD_INSTANCE_RANGE_BYTES = 8;
export const GI_CARD_CLUSTER_METRES = 4;
/** Card texels captured per frame (Σ size² of the cards encoded in one capture pass). */
export const GI_CARD_CAPTURE_TEXEL_BUDGET = 262144;
/** Cards captured per frame at most (one 256 B view slot each). */
export const GI_CARD_CAPTURE_MAX_CARDS = 256;
/** A direction whose projected brick coverage is below this ratio gets no card. */
export const GI_CARD_MIN_COVERAGE = 0.05;

/**
 * Bytes per atlas texel of the capture channels: albedo + opacity rgba8unorm,
 * octahedral normal + depth rgba8unorm, emissive rgba8unorm (fixed-scale HDR encode, GI_CARD_EMISSIVE_SCALE). Radiance (rgba16float) joins in S2.
 */
export const GI_CARD_TEXEL_BYTES = 4 + 4 + 8;

export interface GiCardAtlasTier {
  readonly size: number;
}

/** Default (performance) tier 2048^2 = 256 pages; quality 4096^2 = 1024 pages. */
export const GI_CARD_ATLAS_TIERS = Object.freeze({
  performance: Object.freeze({ size: 2048 }) as GiCardAtlasTier,
  quality: Object.freeze({ size: 4096 }) as GiCardAtlasTier
});

export function giCardAtlasPages(tier: GiCardAtlasTier): number {
  const perAxis = tier.size / GI_CARD_PAGE_TEXELS;
  return perAxis * perAxis;
}

/** Texture bytes of a tier plus the card table and instance side table: the owner's byte ceiling. */
export function giCardAtlasBytes(tier: GiCardAtlasTier): number {
  return (
    tier.size * tier.size * GI_CARD_TEXEL_BYTES +
    GI_CARD_MAX_CARDS * GI_CARD_RECORD_BYTES +
    GI_CARD_MAX_INSTANCES * GI_CARD_INSTANCE_RANGE_BYTES
  );
}

export interface GiCardRect {
  readonly x: number;
  readonly y: number;
  readonly size: number;
}

function isCardSize(size: number): boolean {
  return Number.isInteger(size) && size >= GI_CARD_MIN_TEXELS && size <= GI_CARD_MAX_TEXELS && (size & (size - 1)) === 0;
}

/**
 * Page + quadtree buddy allocator. Each 128^2 page is a quadtree whose leaves are 8^2;
 * a page is opened only when no partially used page has room, so fragmentation stays
 * inside few pages. Deterministic: lowest page, then lowest quadrant.
 */
export class GiCardAtlasAllocator {
  readonly pagesPerAxis: number;
  /** Free 8^2 leaf count per page (256 = empty page). */
  private readonly pageFree: Uint16Array;
  /** Per page, one bit per 8^2 cell (16 x 16 = 256 cells): set = used. */
  private readonly cells: Uint32Array;
  private allocated = 0;

  constructor(readonly tier: GiCardAtlasTier) {
    if (tier.size % GI_CARD_PAGE_TEXELS !== 0 || tier.size <= 0) {
      throw new RangeError(`GI card atlas ${tier.size} is not a multiple of ${GI_CARD_PAGE_TEXELS}`);
    }
    this.pagesPerAxis = tier.size / GI_CARD_PAGE_TEXELS;
    const pages = this.pagesPerAxis * this.pagesPerAxis;
    this.pageFree = new Uint16Array(pages).fill(256);
    this.cells = new Uint32Array(pages * 8);
  }

  get allocatedTexels(): number {
    return this.allocated;
  }

  get usedPages(): number {
    let used = 0;
    for (const free of this.pageFree) {
      if (free < 256) {
        used++;
      }
    }
    return used;
  }

  allocate(size: number): GiCardRect | null {
    if (!isCardSize(size)) {
      throw new RangeError(`GI card size ${size} is not a power of two in [8, 128]`);
    }
    const leaves = (size / GI_CARD_MIN_TEXELS) ** 2;
    // Partially used pages first, then the first empty page.
    for (const wantEmpty of [false, true]) {
      for (let page = 0; page < this.pageFree.length; page++) {
        const free = this.pageFree[page]!;
        if (free < leaves || (free === 256) !== wantEmpty) {
          continue;
        }
        const cell = this.findBlock(page, size / GI_CARD_MIN_TEXELS);
        if (cell === null) {
          continue;
        }
        this.mark(page, cell[0], cell[1], size / GI_CARD_MIN_TEXELS, true);
        this.pageFree[page] = free - leaves;
        this.allocated += size * size;
        const pageX = page % this.pagesPerAxis;
        const pageY = Math.floor(page / this.pagesPerAxis);
        return {
          x: pageX * GI_CARD_PAGE_TEXELS + cell[0] * GI_CARD_MIN_TEXELS,
          y: pageY * GI_CARD_PAGE_TEXELS + cell[1] * GI_CARD_MIN_TEXELS,
          size
        };
      }
    }
    return null;
  }

  free(rect: GiCardRect): void {
    const page = Math.floor(rect.y / GI_CARD_PAGE_TEXELS) * this.pagesPerAxis + Math.floor(rect.x / GI_CARD_PAGE_TEXELS);
    const cx = (rect.x % GI_CARD_PAGE_TEXELS) / GI_CARD_MIN_TEXELS;
    const cy = (rect.y % GI_CARD_PAGE_TEXELS) / GI_CARD_MIN_TEXELS;
    const span = rect.size / GI_CARD_MIN_TEXELS;
    if (!isCardSize(rect.size) || page >= this.pageFree.length || cx % span !== 0 || cy % span !== 0 || !this.isUsed(page, cx, cy, span)) {
      throw new RangeError(`GI card rect ${rect.x},${rect.y} ${rect.size} is not allocated`);
    }
    this.mark(page, cx, cy, span, false);
    this.pageFree[page] = this.pageFree[page]! + span * span;
    this.allocated -= rect.size * rect.size;
  }

  private bit(page: number, x: number, y: number): boolean {
    const index = y * 16 + x;
    return (this.cells[page * 8 + (index >>> 5)]! & (1 << (index & 31))) !== 0;
  }

  private isUsed(page: number, x0: number, y0: number, span: number): boolean {
    for (let y = y0; y < y0 + span; y++) {
      for (let x = x0; x < x0 + span; x++) {
        if (!this.bit(page, x, y)) {
          return false;
        }
      }
    }
    return true;
  }

  private findBlock(page: number, span: number): [number, number] | null {
    // Buddy alignment: a block of span s starts on a multiple of s. Morton order keeps
    // quadrants together (lowest quadrant first).
    const blocks = 16 / span;
    for (let index = 0; index < blocks * blocks; index++) {
      let bx = 0;
      let by = 0;
      for (let bit = 0; bit < 4; bit++) {
        bx |= ((index >>> (2 * bit)) & 1) << bit;
        by |= ((index >>> (2 * bit + 1)) & 1) << bit;
      }
      const x0 = bx * span;
      const y0 = by * span;
      let clear = true;
      for (let y = y0; y < y0 + span && clear; y++) {
        for (let x = x0; x < x0 + span; x++) {
          if (this.bit(page, x, y)) {
            clear = false;
            break;
          }
        }
      }
      if (clear) {
        return [x0, y0];
      }
    }
    return null;
  }

  private mark(page: number, x0: number, y0: number, span: number, used: boolean): void {
    for (let y = y0; y < y0 + span; y++) {
      for (let x = x0; x < x0 + span; x++) {
        const index = y * 16 + x;
        const word = page * 8 + (index >>> 5);
        const mask = 1 << (index & 31);
        this.cells[word] = used ? this.cells[word]! | mask : this.cells[word]! & ~mask;
      }
    }
  }
}

/** Card resolution by camera distance (metres): 4 tiers. */
export function giCardSizeForDistance(distance: number): number {
  if (distance <= 8) {
    return 128;
  }
  if (distance <= 16) {
    return 64;
  }
  if (distance <= 32) {
    return 32;
  }
  return distance <= 64 ? 16 : 8;
}

/** One axis card in asset space: it looks along -axis onto the face of its box at +axis. */
export interface GiCardDesc {
  /** 0..5 = +X, -X, +Y, -Y, +Z, -Z: the side of the box the card sits on (it faces outward). */
  readonly axis: number;
  /** Asset-space box of the cluster the card covers. */
  readonly boxMin: readonly [number, number, number];
  readonly boxMax: readonly [number, number, number];
  /** Projected brick coverage of the box face in [0, 1]. */
  readonly coverage: number;
  readonly cluster: number;
}

/**
 * Derive axis cards of one asset from its mip-0 SDF bricks. Bricks are grouped into clusters
 * of <= GI_CARD_CLUSTER_METRES (world metres at the asset's largest placement scale, which is
 * how brixelSize was chosen); if the product would exceed maxCards, the cluster edge doubles.
 */
export function deriveGiAssetCards(
  section: MeshSdfSectionV1,
  asset: number,
  maxCards = GI_CARD_MAX_PER_PRODUCT
): GiCardDesc[] {
  const record = section.assets[asset];
  if (record === undefined) {
    throw new RangeError(`GI card asset ${asset} is not in its section`);
  }
  const first = record.firstBrick[0];
  const count = record.brickCount[0];
  if (count === 0) {
    return [];
  }
  const h = meshSdfMipBrixelMetresV1(record.brixelSize, 0);
  const brickAsset = MESH_SDF_BRICK_SPAN_V1 * h;
  // brixelSize = 0.1 m / maxScale, so one asset unit is 0.1 / brixelSize metres at most.
  const metresPerUnit = MESH_SDF_BRIXEL_METRES_V1 / record.brixelSize;
  let clusterBricks = Math.max(1, Math.floor(GI_CARD_CLUSTER_METRES / (brickAsset * metresPerUnit)));
  for (;;) {
    const cards = clusterCards(section, record.origin, first, count, brickAsset, clusterBricks);
    if (cards.length <= maxCards) {
      return cards;
    }
    clusterBricks *= 2;
  }
}

function clusterCards(
  section: MeshSdfSectionV1,
  origin: readonly [number, number, number],
  first: number,
  count: number,
  brickAsset: number,
  clusterBricks: number
): GiCardDesc[] {
  const clusters = new Map<string, number[]>();
  for (let brick = first; brick < first + count; brick++) {
    const x = section.brickCoords[brick * 3]!;
    const y = section.brickCoords[brick * 3 + 1]!;
    const z = section.brickCoords[brick * 3 + 2]!;
    const key = `${Math.floor(x / clusterBricks)},${Math.floor(y / clusterBricks)},${Math.floor(z / clusterBricks)}`;
    let list = clusters.get(key);
    if (list === undefined) {
      list = [];
      clusters.set(key, list);
    }
    list.push(x, y, z);
  }
  const keys = [...clusters.keys()].sort();
  const cards: GiCardDesc[] = [];
  for (let cluster = 0; cluster < keys.length; cluster++) {
    const coords = clusters.get(keys[cluster]!)!;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < coords.length; i += 3) {
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a]!, coords[i + a]!);
        hi[a] = Math.max(hi[a]!, coords[i + a]! + 1);
      }
    }
    const boxMin = [0, 1, 2].map((a) => origin[a]! + lo[a]! * brickAsset) as [number, number, number];
    const boxMax = [0, 1, 2].map((a) => origin[a]! + hi[a]! * brickAsset) as [number, number, number];
    for (let axis = 0; axis < 3; axis++) {
      // Projection along `axis`: occupied (u, v) brick columns over the face area.
      const u = (axis + 1) % 3;
      const v = (axis + 2) % 3;
      const columns = new Set<number>();
      for (let i = 0; i < coords.length; i += 3) {
        columns.add((coords[i + u]! - lo[u]!) * 65536 + (coords[i + v]! - lo[v]!));
      }
      const area = (hi[u]! - lo[u]!) * (hi[v]! - lo[v]!);
      const coverage = columns.size / area;
      if (coverage < GI_CARD_MIN_COVERAGE) {
        continue;
      }
      for (const sign of [0, 1]) {
        cards.push({ axis: axis * 2 + sign, boxMin, boxMax, coverage, cluster });
      }
    }
  }
  return cards;
}

export interface GiCardDemandInstance {
  readonly instance: number;
  /** Cards of the instance's asset. */
  readonly cards: number;
  /** World distance from the camera to the instance bounds (metres). */
  readonly distance: number;
}

export interface GiCardAdmission {
  readonly instance: number;
  readonly card: number;
  readonly size: number;
}

/**
 * Admission order: nearest instance first; within the budget of cards and texels the atlas can
 * hold. Eviction is the complement (farthest first) — distance LRU, no GPU readback.
 */
export function planGiCardAdmission(
  instances: readonly GiCardDemandInstance[],
  tier: GiCardAtlasTier,
  maxCards = GI_CARD_MAX_CARDS
): { admitted: GiCardAdmission[]; rejected: number } {
  const order = [...instances].sort((a, b) => a.distance - b.distance || a.instance - b.instance);
  const allocator = new GiCardAtlasAllocator(tier);
  const admitted: GiCardAdmission[] = [];
  let rejected = 0;
  for (const entry of order) {
    const size = giCardSizeForDistance(entry.distance);
    for (let card = 0; card < entry.cards; card++) {
      if (admitted.length >= maxCards || allocator.allocate(size) === null) {
        rejected++;
        continue;
      }
      admitted.push({ instance: entry.instance, card, size });
    }
  }
  return { admitted, rejected };
}
