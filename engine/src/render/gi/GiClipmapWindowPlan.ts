import { giClipmapBrickOrigin, giClipmapWrapCoordinate } from "./GiClipmapMath.js";
import type { GiWorldSettings } from "./GiWorldSettings.js";

/**
 * GI world: host-side planning of the clipmap windows (P2: the composed mesh SDF
 * clipmap, GiSdfClipmapPlan.ts). Pure functions: window origins with hysteresis, ring
 * rows (toroidal addressing shared with the WGSL) and the rows a window move changes.
 */

/**
 * Hysteresis of each level's window, in bricks of that level. A window
 * re-centres only when the camera leaves the window's central brick by more than
 * this, so a camera moving back and forth across a brick boundary (head bob,
 * standing on a boundary) does not scroll the window on every crossing.
 */
export const GI_RESIDENCY_HYSTERESIS_BRICKS = 0.25;

export type GiLevelOrigin = readonly [number, number, number];
export type GiLevelOrigins = readonly GiLevelOrigin[];

/** Window origins (brick coordinate of the low corner) of every level for a
 * camera position, keeping each previous origin inside its hysteresis band. */
export function giClipmapOrigins(
  position: readonly [number, number, number],
  settings: Pick<GiWorldSettings, "baseVoxelSize" | "levels" | "logicalBricksPerAxis">,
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
      let value = giClipmapBrickOrigin(position[axis]!, size, dimension);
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
    giClipmapWrapCoordinate(coord[0], dimension) +
    dimension * (giClipmapWrapCoordinate(coord[1], dimension) + dimension * giClipmapWrapCoordinate(coord[2], dimension))
  );
}

/** The unique brick coordinate a ring row holds for a window origin (the GPU
 * composition (gi_sdf_compose) computes exactly this). */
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
    const base = giClipmapWrapCoordinate(origin[axis]!, dimension);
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
