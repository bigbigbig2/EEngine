import { geometryQueryDomain, type GeometryQueryDomain } from "../../../gpu/GeometryQueryDomain.js";
import { giV3BrickOrigin, giV3WrapCoordinate } from "./GiV3Math.js";
import type { GiV3Settings } from "./GiV3Settings.js";

export interface GiBrickDemand {
  readonly key: string;
  readonly level: number;
  readonly ringIndex: number;
  readonly coord: readonly [number, number, number];
  readonly bounds: GeometryQueryDomain;
}

/**
 * W8 P0: hysteresis of each level's window, in bricks of that level. A window
 * re-centres only when the camera leaves the window's central brick by more than
 * this. Without it a camera moving back and forth across a brick boundary (head
 * bob, standing on a boundary, a walk along it) changed the demand revision on
 * every crossing, and every change rebuilt the complete source directory
 * (Sponza arcade walk: 23 rebuilds in 6 s, each a 30-55 ms main-thread stall).
 * The camera keeps at least half - 1 - hysteresis bricks to the window edge.
 */
export const GI_DEMAND_HYSTERESIS_BRICKS = 0.25;

interface ViewWindow {
  readonly position: readonly [number, number, number];
  /** Window origin (brick coordinate of its low corner) per level. */
  readonly origins: readonly (readonly [number, number, number])[];
}

/** CPU camera domains only. Scene visibility and physical work remain GPU decisions.
 * A second View adds a second logical window; collisions never alias world keys. */
export class GiWorldDemand {
  private readonly views = new Map<object, ViewWindow>();
  private revision = 0;
  private capturedRevision = -1;
  private captured: readonly GiBrickDemand[] = [];
  /** Bricks of one level window, keyed by level and origin: a capture after a
   * window moved rebuilds only the levels whose origin changed (W8 P0). */
  private readonly windows = new Map<string, readonly GiBrickDemand[]>();

  constructor(private readonly settings: GiV3Settings) {}

  setView(view: object, position: readonly [number, number, number]): void {
    // Validate every axis/level before mutating the registry.
    const previous = this.views.get(view);
    const dimension = this.settings.logicalBricksPerAxis;
    const half = Math.floor(dimension / 2);
    const origins: (readonly [number, number, number])[] = [];
    let changed = previous === undefined;
    for (let level = 0; level < this.settings.levels; level++) {
      const size = this.settings.baseVoxelSize * 2 ** level;
      const edge = 8 * size;
      const origin: [number, number, number] = [0, 0, 0];
      for (let axis = 0; axis < 3; axis++) {
        let value = giV3BrickOrigin(position[axis]!, size, dimension);
        if (previous !== undefined) {
          const kept = previous.origins[level]![axis]!;
          // Camera position relative to the kept window's central brick, in bricks.
          const offset = position[axis]! / edge - (kept + half);
          if (offset >= -GI_DEMAND_HYSTERESIS_BRICKS && offset < 1 + GI_DEMAND_HYSTERESIS_BRICKS) {
            value = kept;
          }
          if (value !== kept) {
            changed = true;
          }
        }
        origin[axis] = value;
      }
      origins.push(Object.freeze(origin));
    }
    if (changed) {
      if (this.revision >= Number.MAX_SAFE_INTEGER) {
        throw new RangeError("GI View demand revision exhausted");
      }
      this.revision++;
    }
    this.views.set(view, Object.freeze({
      position: Object.freeze([...position]) as readonly [number, number, number],
      origins: Object.freeze(origins)
    }));
  }

  releaseView(view: object): void {
    if (this.views.delete(view)) {
      this.revision++;
    }
  }

  get version(): number {
    return this.revision;
  }

  capture(maximumBricks: number): readonly GiBrickDemand[] {
    if (!Number.isSafeInteger(maximumBricks) || maximumBricks < 0) {
      throw new RangeError("GI logical directory capacity must be a nonnegative safe integer");
    }
    if (this.capturedRevision === this.revision) {
      if (this.captured.length > maximumBricks) {
        throw new RangeError("GI View union exceeds admitted logical directory");
      }
      return this.captured;
    }
    // The snapshot consumes bricks sorted by toroidal ring index, then by
    // coordinate (two Views may share a ring slot). Bucketing by ring index gives
    // that order in linear time; only shared slots are sorted.
    const dimension = this.settings.logicalBricksPerAxis;
    const buckets: (GiBrickDemand | GiBrickDemand[] | undefined)[] =
      new Array(this.settings.levels * dimension ** 3);
    const seen = this.views.size > 1 ? new Set<string>() : null;
    const used = new Set<string>();
    let count = 0;
    for (const window of this.views.values()) {
      for (let level = 0; level < this.settings.levels; level++) {
        const origin = window.origins[level]!;
        const windowKey = `${level}/${origin[0]}/${origin[1]}/${origin[2]}`;
        used.add(windowKey);
        let bricks = this.windows.get(windowKey);
        if (bricks === undefined) {
          bricks = this.levelWindow(level, origin);
          this.windows.set(windowKey, bricks);
        }
        for (const brick of bricks) {
          if (seen !== null) {
            if (seen.has(brick.key)) {
              continue;
            }
            seen.add(brick.key);
          }
          if (count >= maximumBricks) {
            throw new RangeError("GI View union exceeds admitted logical directory; no View was truncated");
          }
          count++;
          const slot = buckets[brick.ringIndex];
          if (slot === undefined) {
            buckets[brick.ringIndex] = brick;
          } else if (Array.isArray(slot)) {
            slot.push(brick);
          } else {
            buckets[brick.ringIndex] = [slot, brick];
          }
        }
      }
    }
    for (const key of [...this.windows.keys()]) {
      if (!used.has(key)) {
        this.windows.delete(key);
      }
    }
    const result: GiBrickDemand[] = new Array(count);
    let at = 0;
    for (const slot of buckets) {
      if (slot === undefined) {
        continue;
      }
      if (Array.isArray(slot)) {
        slot.sort((a, b) => a.coord[0] - b.coord[0] || a.coord[1] - b.coord[1] || a.coord[2] - b.coord[2]);
        for (const brick of slot) {
          result[at++] = brick;
        }
      } else {
        result[at++] = slot;
      }
    }
    this.captured = Object.freeze(result);
    this.capturedRevision = this.revision;
    return this.captured;
  }

  /** The dimension³ bricks of one level window (frozen, reused across captures). */
  private levelWindow(level: number, origin: readonly [number, number, number]): readonly GiBrickDemand[] {
    const dimension = this.settings.logicalBricksPerAxis;
    const edge = this.settings.baseVoxelSize * 2 ** level * 8;
    const bricks: GiBrickDemand[] = [];
    for (let z = 0; z < dimension; z++) {
      for (let y = 0; y < dimension; y++) {
        for (let x = 0; x < dimension; x++) {
          const coord = Object.freeze([origin[0] + x, origin[1] + y, origin[2] + z] as const);
          const min = [coord[0] * edge, coord[1] * edge, coord[2] * edge] as const;
          const max = [min[0] + edge, min[1] + edge, min[2] + edge] as const;
          const ringIndex = level * dimension ** 3 + giV3WrapCoordinate(coord[0], dimension) +
            dimension * (giV3WrapCoordinate(coord[1], dimension) + dimension * giV3WrapCoordinate(coord[2], dimension));
          bricks.push(Object.freeze({
            key: `${level}/${coord[0]}/${coord[1]}/${coord[2]}`,
            level,
            ringIndex,
            coord,
            bounds: geometryQueryDomain([{ min, max }], 0)
          }));
        }
      }
    }
    return Object.freeze(bricks);
  }

  clear(): void {
    this.views.clear();
    this.windows.clear();
    this.captured = [];
    this.revision++;
  }
}
