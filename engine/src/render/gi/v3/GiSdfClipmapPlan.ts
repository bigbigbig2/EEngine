// GI P2-3: host planning of the composed clipmap (docs/design/eengine-gi-p2-sdf-2026-11.md §5.2).
//
// Pure functions, checked by Node contract tests:
//   - a 64-bit content signature per ring row (brick coordinate, the listed
//     instances with their placement, asset and resident mips): a row is recomposed
//     exactly when its signature differs from the one it was composed with;
//   - the composition order: coarsest level first, then nearest the camera.

import { giRingCoord, type GiLevelOrigins } from "./GiWorldResidencyPlan.js";
import type { GiSdfAssetInput, GiSdfInstanceGrid, GiSdfInstanceInput } from "./GiSdfLayout.js";

export interface GiClipmapGeometry {
  readonly origins: GiLevelOrigins;
  readonly baseVoxelSize: number;
  readonly levels: number;
  readonly bricksPerAxis: number;
}

export function giClipmapRows(geometry: Pick<GiClipmapGeometry, "levels" | "bricksPerAxis">): number {
  return geometry.levels * geometry.bricksPerAxis ** 3;
}

/** FNV-1a over u32 words, two independent seeds (64-bit signature). */
class Signature {
  a = 2166136261;
  b = 3735928559;
  add(word: number): void {
    for (let shift = 0; shift < 32; shift += 8) {
      const byte = (word >>> shift) & 255;
      this.a = Math.imul(this.a ^ byte, 16777619) >>> 0;
      this.b = Math.imul(this.b ^ byte, 1099511) >>> 0;
    }
  }
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function floatBits(value: number): number {
  f32[0] = value;
  return u32[0]!;
}

function stringHash(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) hash = Math.imul(hash ^ value.charCodeAt(index), 16777619) >>> 0;
  return hash;
}

/** Per-instance signature: scene slot, asset identity, resident mip mask and placement. */
export function giSdfInstanceSignatures(
  assets: readonly GiSdfAssetInput[],
  instances: readonly GiSdfInstanceInput[],
  assetMipMasks: ArrayLike<number>
): Uint32Array {
  const keys = assets.map((asset) => stringHash(asset.key));
  const out = new Uint32Array(instances.length);
  instances.forEach((instance, index) => {
    const signature = new Signature();
    signature.add(instance.sceneSlot);
    signature.add(keys[instance.asset]!);
    signature.add(assetMipMasks[instance.asset] ?? 0);
    for (const at of [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14]) signature.add(floatBits(instance.transform[at]!));
    out[index] = signature.a;
  });
  return out;
}

/** Two u32 per ring row (lo, hi); identical rows compose identically. */
export function giRowSignatures(
  geometry: GiClipmapGeometry,
  grid: GiSdfInstanceGrid,
  instanceSignatures: Uint32Array
): Uint32Array {
  const rows = giClipmapRows(geometry);
  const out = new Uint32Array(rows * 2);
  for (let row = 0; row < rows; row++) {
    const { coord, level } = giRingCoord(row, geometry.origins, geometry.bricksPerAxis);
    const signature = new Signature();
    signature.add(level);
    signature.add(coord[0] >>> 0);
    signature.add(coord[1] >>> 0);
    signature.add(coord[2] >>> 0);
    for (let at = grid.offsets[row]!; at < grid.offsets[row + 1]!; at++) {
      signature.add(instanceSignatures[grid.instances[at]!]!);
    }
    out[row * 2] = signature.a;
    out[row * 2 + 1] = signature.b;
  }
  return out;
}

/** Composition priority: coarsest level first, then brick centre nearest the camera, then row. */
export function giComposeOrder(geometry: GiClipmapGeometry, camera: readonly [number, number, number]): Uint32Array {
  const rows = giClipmapRows(geometry);
  const key = new Float64Array(rows);
  for (let row = 0; row < rows; row++) {
    const { coord, level } = giRingCoord(row, geometry.origins, geometry.bricksPerAxis);
    const edge = 8 * geometry.baseVoxelSize * 2 ** level;
    const d = Math.hypot(
      (coord[0] + 0.5) * edge - camera[0],
      (coord[1] + 0.5) * edge - camera[1],
      (coord[2] + 0.5) * edge - camera[2]
    );
    key[row] = d;
  }
  const order = Uint32Array.from({ length: rows }, (_, row) => row);
  const cube = geometry.bricksPerAxis ** 3;
  return order.sort((a, b) => {
    const la = Math.floor(a / cube),
      lb = Math.floor(b / cube);
    return lb - la || key[a]! - key[b]! || a - b;
  });
}

/**
 * Composed state of the ring rows against a target signature set. `take` returns the
 * next rows to compose in priority order and marks them in flight; `commit` /
 * `revert` settle them with their submission.
 */
export class GiComposeState {
  readonly #composed: Uint32Array;
  readonly #known: Uint8Array;
  #target: Uint32Array | null = null;
  #order: Uint32Array = new Uint32Array(0);
  /** Row -> signature and submission serial of its latest encoded composition. */
  readonly #inFlight = new Map<number, { readonly a: number; readonly b: number; readonly serial: number }>();
  constructor(readonly rows: number) {
    this.#composed = new Uint32Array(rows * 2);
    this.#known = new Uint8Array(rows);
  }

  setTarget(signatures: Uint32Array, order: Uint32Array): void {
    if (signatures.length !== this.rows * 2 || order.length !== this.rows)
      throw new RangeError("GI compose target does not cover every ring row");
    this.#target = signatures;
    this.#order = order;
  }

  dirty(row: number): boolean {
    const target = this.#target;
    if (target === null) return false;
    const flight = this.#inFlight.get(row);
    if (flight !== undefined) return flight.a !== target[row * 2] || flight.b !== target[row * 2 + 1];
    return (
      this.#known[row] === 0 ||
      this.#composed[row * 2] !== target[row * 2] ||
      this.#composed[row * 2 + 1] !== target[row * 2 + 1]
    );
  }

  /** Dirty rows of one level (or every level), counted against the target. */
  dirtyCount(level?: number, cube?: number): number {
    let count = 0;
    for (let row = 0; row < this.rows; row++) {
      if (level !== undefined && Math.floor(row / cube!) !== level) continue;
      if (this.dirty(row)) count++;
    }
    return count;
  }

  /** `serial` identifies the submission that composes the returned rows. */
  take(limit: number, serial: number): number[] {
    const target = this.#target;
    if (target === null) return [];
    const out: number[] = [];
    for (const row of this.#order) {
      if (out.length >= limit) break;
      if (!this.dirty(row)) continue;
      this.#inFlight.set(row, { a: target[row * 2]!, b: target[row * 2 + 1]!, serial });
      out.push(row);
    }
    return out;
  }

  /** The submission composed these rows; a later in-flight composition of a row stays pending. */
  commit(rows: readonly number[], serial: number, signatures: readonly (readonly [number, number])[]): void {
    rows.forEach((row, index) => {
      const signature = signatures[index]!;
      this.#composed[row * 2] = signature[0];
      this.#composed[row * 2 + 1] = signature[1];
      this.#known[row] = 1;
      if (this.#inFlight.get(row)?.serial === serial) this.#inFlight.delete(row);
    });
  }

  revert(rows: readonly number[], serial: number): void {
    for (const row of rows) {
      if (this.#inFlight.get(row)?.serial === serial) this.#inFlight.delete(row);
    }
  }

  /** Signatures the rows are about to be composed with (for commit). */
  signaturesOf(rows: readonly number[]): (readonly [number, number])[] {
    const target = this.#target!;
    return rows.map((row) => [target[row * 2]!, target[row * 2 + 1]!] as const);
  }
}
