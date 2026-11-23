import { giV3BrickOrigin, giV3WrapCoordinate } from "./GiV3Math.js";
import type { GiV3Settings } from "./GiV3Settings.js";

/**
 * GI world V4 stage 1: host-side planning of the persistent clipmap residency.
 *
 * Pure functions only. The GPU residency passes (`gi_world_residency.ts`) are
 * generated from the same constants, so these functions are the contract the
 * Node tests check: which rows a window move invalidates, how physical slots are
 * reserved per level, which surface bricks a full pool demotes first, and when
 * the geometry source must be captured again.
 */

/**
 * Hysteresis of each level's window, in bricks of that level. A window
 * re-centres only when the camera leaves the window's central brick by more than
 * this, so a camera moving back and forth across a brick boundary (head bob,
 * standing on a boundary) does not scroll the window on every crossing.
 */
export const GI_RESIDENCY_HYSTERESIS_BRICKS = 0.25;

/** Row dirty bits (GPU rows, word `dirty`). */
export const GI_ROW_DIRTY = Object.freeze({
  /** Geometry must be counted and built (new key, instance change). */
  build: 1,
  /** Material attributes changed; geometry slot and generation are kept. */
  material: 2,
  /** Source cut / pages changed: recount, keep the built slot when the assignment digest matches. */
  soft: 4,
  /** Needs a physical slot that the pool could not grant; retried when slots free up. */
  starved: 8,
  /** A source of this brick is not resident or not admitted; retried on the next source change. */
  blocked: 16
});

/** Row states (GPU rows, word `state`). */
export const GI_ROW_STATE = Object.freeze({ pending: 0, empty: 1, ready: 2 });

export type GiLevelOrigin = readonly [number, number, number];
export type GiLevelOrigins = readonly GiLevelOrigin[];

/** Window origins (brick coordinate of the low corner) of every level for a
 * camera position, keeping each previous origin inside its hysteresis band. */
export function giClipmapOrigins(
  position: readonly [number, number, number],
  settings: Pick<GiV3Settings, "baseVoxelSize" | "levels" | "logicalBricksPerAxis">,
  previous?: GiLevelOrigins | null
): GiLevelOrigins {
  const dimension = settings.logicalBricksPerAxis;
  const half = Math.floor(dimension / 2);
  if (previous !== undefined && previous !== null && previous.length !== settings.levels) {
    throw new RangeError("GI previous clipmap origins have a different level count");
  }
  const origins: GiLevelOrigin[] = [];
  for (let level = 0; level < settings.levels; level++) {
    const size = settings.baseVoxelSize * 2 ** level;
    const edge = 8 * size;
    const origin: [number, number, number] = [0, 0, 0];
    for (let axis = 0; axis < 3; axis++) {
      let value = giV3BrickOrigin(position[axis]!, size, dimension);
      const kept = previous?.[level]?.[axis];
      if (kept !== undefined) {
        // Camera position relative to the kept window's central brick, in bricks.
        const offset = position[axis]! / edge - (kept + half);
        if (offset >= -GI_RESIDENCY_HYSTERESIS_BRICKS && offset < 1 + GI_RESIDENCY_HYSTERESIS_BRICKS) {
          value = kept;
        }
      }
      origin[axis] = value;
    }
    origins.push(Object.freeze(origin));
  }
  return Object.freeze(origins);
}

export function giSameOrigin(a: GiLevelOrigin | undefined, b: GiLevelOrigin | undefined): boolean {
  return a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** Levels whose origin differs between two origin sets (all levels when `previous` is null). */
export function giChangedLevels(previous: GiLevelOrigins | null, next: GiLevelOrigins): number[] {
  const changed: number[] = [];
  for (let level = 0; level < next.length; level++) {
    if (previous === null || !giSameOrigin(previous[level], next[level])) {
      changed.push(level);
    }
  }
  return changed;
}

/** Ring index (row) of a brick coordinate: level-major, x fastest, toroidal. */
export function giRingIndex(level: number, coord: GiLevelOrigin, dimension: number): number {
  return (
    level * dimension ** 3 +
    giV3WrapCoordinate(coord[0], dimension) +
    dimension * (giV3WrapCoordinate(coord[1], dimension) + dimension * giV3WrapCoordinate(coord[2], dimension))
  );
}

/** The unique brick coordinate a ring row holds for a window origin (the GPU
 * `residency_scroll` computes exactly this). */
export function giRingCoord(ring: number, origins: GiLevelOrigins, dimension: number): {
  readonly level: number;
  readonly coord: GiLevelOrigin;
} {
  const cube = dimension ** 3;
  const level = Math.floor(ring / cube);
  const local = ring % cube;
  const wrapped = [local % dimension, Math.floor(local / dimension) % dimension, Math.floor(local / dimension ** 2)];
  const origin = origins[level];
  if (origin === undefined) {
    throw new RangeError("GI ring index exceeds the clipmap levels");
  }
  const coord = [0, 1, 2].map((axis) => {
    const base = giV3WrapCoordinate(origin[axis]!, dimension);
    return origin[axis]! + ((wrapped[axis]! - base + dimension) % dimension);
  }) as [number, number, number];
  return { level, coord };
}

/** Rows whose brick key changes when the window origins move: exactly the bricks
 * that enter the windows. All other rows keep their slot, content and history. */
export function giScrolledRows(previous: GiLevelOrigins | null, next: GiLevelOrigins, dimension: number): number[] {
  const rows: number[] = [];
  const cube = dimension ** 3;
  for (const level of giChangedLevels(previous, next)) {
    for (let local = 0; local < cube; local++) {
      const ring = level * cube + local;
      const after = giRingCoord(ring, next, dimension).coord;
      if (previous === null || !giSameOrigin(giRingCoord(ring, previous, dimension).coord, after)) {
        rows.push(ring);
      }
    }
  }
  return rows;
}

/** Chebyshev distance of a window cell from the window centre, in bricks
 * (0 for the central cells, `half - 1` for the boundary shell). */
export function giWindowDistance(local: GiLevelOrigin, dimension: number): number {
  const half = Math.floor(dimension / 2);
  return Math.max(...local.map((offset) => Math.max(offset - half, half - 1 - offset)));
}

export interface GiSlotReservation {
  /** Physical slots reserved per level (index = level); zero for shared levels. */
  readonly reserved: readonly number[];
  /** Slots any level may use. */
  readonly shared: number;
  /** Levels below this one may be demoted when the pool is full; reserved levels never are. */
  readonly evictableLevels: number;
}

/** Fraction of a level window reserved for the coarsest level and the next one
 * (Bistro stage 0: about 90 of 1728 and 320 of 1728 bricks carry surfaces). */
const RESERVED_FRACTION = Object.freeze([0.052, 0.185]);

/** Reserved physical slots: the two coarsest levels keep a fixed share of the pool
 * so the coarse fallback of every trace is always buildable; finer levels share
 * the rest and are the only ones a full pool demotes. */
export function giSlotReservation(
  settings: Pick<GiV3Settings, "levels" | "logicalBricksPerAxis" | "brickCapacity">
): GiSlotReservation {
  const cube = settings.logicalBricksPerAxis ** 3;
  const reserved = new Array<number>(settings.levels).fill(0);
  const coarse = Math.min(RESERVED_FRACTION.length, Math.max(0, settings.levels - 1));
  for (let i = 0; i < coarse; i++) {
    reserved[settings.levels - 1 - i] = Math.min(cube, Math.ceil(cube * RESERVED_FRACTION[i]!));
  }
  const total = reserved.reduce((sum, value) => sum + value, 0);
  if (total >= settings.brickCapacity) {
    throw new RangeError("GI reserved coarse-level slots exceed the physical brick pool");
  }
  return Object.freeze({
    reserved: Object.freeze(reserved),
    shared: settings.brickCapacity - total,
    evictableLevels: settings.levels - coarse
  });
}

export interface GiEvictionCandidate {
  readonly level: number;
  /** Window distance of the brick (see giWindowDistance). */
  readonly distance: number;
}

/** Demotion order of surface bricks when the pool is full: finest level first,
 * within a level the farthest first. Reserved levels are never candidates.
 * The GPU `residency_select` pass walks exactly this order. */
export function giEvictionOrder<T extends GiEvictionCandidate>(
  candidates: readonly T[],
  reservation: Pick<GiSlotReservation, "evictableLevels">
): T[] {
  return candidates
    .filter((candidate) => candidate.level < reservation.evictableLevels && candidate.distance > 0)
    .sort((a, b) => a.level - b.level || b.distance - a.distance);
}

/** Identity of everything the captured geometry source depends on. */
export interface GiSourceKey {
  /** Origin of the coarsest window: the query domain covers exactly this window. */
  readonly coarseOrigin: GiLevelOrigin;
  /** Scene instance publication (object identity of the bindings plus revision). */
  readonly instances: object;
  readonly instanceRevision: number;
  readonly products: readonly {
    readonly product: object;
    readonly revision: number;
    readonly generation: number;
  }[];
  readonly materialRevision: number;
  readonly materialIdentity: object;
  readonly coverageRevision: number;
  /** Numeric hash of the resident (ready) clusters of every captured cut. */
  readonly readyHash: number;
}

export interface GiSourceChange {
  readonly rebuild: boolean;
  /** A new capture (instance snapshot and query working sets) is required. */
  readonly capture: boolean;
  readonly reasons: Readonly<{
    initial: boolean;
    window: boolean;
    instances: boolean;
    products: boolean;
    material: boolean;
    coverage: boolean;
    pages: boolean;
  }>;
  /** Row dirty bits the residency applies to every live row with the new source. */
  readonly dirty: number;
}

/** Whether the geometry source must be rebuilt. Moving a finer window never does:
 * the query domain is the coarsest window, which contains every finer window. */
export function giSourceChange(previous: GiSourceKey | null, next: GiSourceKey): GiSourceChange {
  if (previous === null) {
    return Object.freeze({
      rebuild: true,
      capture: true,
      reasons: Object.freeze({
        initial: true, window: false, instances: false, products: false, material: false, coverage: false, pages: false
      }),
      dirty: GI_ROW_DIRTY.build
    });
  }
  const window = !giSameOrigin(previous.coarseOrigin, next.coarseOrigin);
  const instances = previous.instances !== next.instances || previous.instanceRevision !== next.instanceRevision;
  // A Product's identity (object and generation). Its content revision also counts page
  // residency (every streamed page commit); that is the ready-page set (readyHash) here,
  // so a revision change alone is no rebuild reason (GI world V4: every page commit
  // re-captured the source and rebuilt every row).
  const products =
    previous.products.length !== next.products.length ||
    previous.products.some((entry, i) => {
      const other = next.products[i]!;
      return entry.product !== other.product || entry.generation !== other.generation;
    });
  const material = previous.materialRevision !== next.materialRevision || previous.materialIdentity !== next.materialIdentity;
  const coverage = previous.coverageRevision !== next.coverageRevision;
  const pages = previous.readyHash !== next.readyHash;
  const reasons = Object.freeze({ initial: false, window, instances, products, material, coverage, pages });
  let dirty = 0;
  if (instances || products) {
    dirty |= GI_ROW_DIRTY.build;
  }
  if (window || pages || coverage) {
    dirty |= GI_ROW_DIRTY.soft;
  }
  if (material) {
    dirty |= GI_ROW_DIRTY.material;
  }
  return Object.freeze({
    rebuild: window || instances || products || material || coverage || pages,
    capture: window || instances || products,
    reasons,
    dirty
  });
}

/** FNV-1a over cluster ids, chained across cuts; replaces string signatures. */
export function giHashClusters(hash: number, clusters: ArrayLike<number>): number {
  let value = hash >>> 0;
  for (let i = 0; i < clusters.length; i++) {
    const cluster = clusters[i]! >>> 0;
    for (let byte = 0; byte < 4; byte++) {
      value ^= (cluster >>> (byte * 8)) & 255;
      value = Math.imul(value, 16777619) >>> 0;
    }
  }
  // Mix in the length so a prefix never hashes equal to the whole list.
  value ^= clusters.length & 0xffffffff;
  return Math.imul(value, 16777619) >>> 0;
}

export const GI_HASH_SEED = 2166136261;
