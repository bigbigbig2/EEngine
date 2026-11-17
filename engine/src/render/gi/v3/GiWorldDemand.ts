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

/** CPU camera domains only. Scene visibility and physical work remain GPU decisions.
 * A second View adds a second logical window; collisions never alias world keys. */
export class GiWorldDemand {
  private readonly views = new Map<object, readonly [number, number, number]>();
  private revision = 0;
  private capturedRevision = -1;
  private captured: readonly GiBrickDemand[] = [];

  constructor(private readonly settings: GiV3Settings) {}

  setView(view: object, position: readonly [number, number, number]): void {
    // Validate every axis/level before mutating the registry.
    const previous = this.views.get(view);
    let changed = previous === undefined;
    for (let level = 0; level < this.settings.levels; level++) {
      const size = this.settings.baseVoxelSize * 2 ** level;
      for (let axis = 0; axis < 3; axis++) {
        const origin = giV3BrickOrigin(position[axis]!, size, this.settings.logicalBricksPerAxis);
        if (previous !== undefined && giV3BrickOrigin(previous[axis]!, size, this.settings.logicalBricksPerAxis) !== origin) {
          changed = true;
        }
      }
    }
    if (changed) {
      if (this.revision >= Number.MAX_SAFE_INTEGER) { throw new RangeError("GI View demand revision exhausted"); }
      this.revision++;
    }
    this.views.set(view, Object.freeze([...position]) as readonly [number, number, number]);
  }

  releaseView(view: object): void {
    if (this.views.delete(view)) {
      this.revision++;
    }
  }

  get version(): number { return this.revision; }

  capture(maximumBricks: number): readonly GiBrickDemand[] {
    if (!Number.isSafeInteger(maximumBricks) || maximumBricks < 0) {
      throw new RangeError("GI logical directory capacity must be a nonnegative safe integer");
    }
    if (this.capturedRevision === this.revision) {
      if (this.captured.length > maximumBricks) { throw new RangeError("GI View union exceeds admitted logical directory"); }
      return this.captured;
    }
    const keys = new Map<string, GiBrickDemand>();
    const dimension = this.settings.logicalBricksPerAxis;
    for (const position of this.views.values()) {
      for (let level = 0; level < this.settings.levels; level++) {
        const h = this.settings.baseVoxelSize * 2 ** level;
        const edge = h * 8;
        const origin = position.map((value) => giV3BrickOrigin(value, h, dimension));
        for (let z = 0; z < dimension; z++) {
          for (let y = 0; y < dimension; y++) {
            for (let x = 0; x < dimension; x++) {
              const coord = [origin[0]! + x, origin[1]! + y, origin[2]! + z] as const;
              const key = `${level}/${coord.join("/")}`;
              if (keys.has(key)) {
                continue;
              }
              if (keys.size >= maximumBricks) {
                throw new RangeError("GI View union exceeds admitted logical directory; no View was truncated");
              }
              const min = coord.map((value) => value * edge) as [number, number, number];
              const max = min.map((value) => value + edge) as [number, number, number];
              const ringIndex = level * dimension ** 3 + giV3WrapCoordinate(coord[0], dimension) +
                dimension * (giV3WrapCoordinate(coord[1], dimension) + dimension * giV3WrapCoordinate(coord[2], dimension));
              keys.set(key, Object.freeze({ key, level, ringIndex, coord, bounds: geometryQueryDomain([{ min, max }], 0) }));
            }
          }
        }
      }
    }
    this.captured = Object.freeze([...keys.values()].sort((a, b) => a.ringIndex - b.ringIndex ||
      a.coord[0] - b.coord[0] || a.coord[1] - b.coord[1] || a.coord[2] - b.coord[2]));
    this.capturedRevision = this.revision;
    return this.captured;
  }

  clear(): void {
    this.views.clear();
    this.captured = [];
    this.revision++;
  }
}
