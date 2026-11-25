// GI P2-2: host-side planning of the GPU mesh SDF world (docs/design/eengine-gi-2026-11.md).
//
// Pure functions only, so Node contract tests check the exact contract the GPU owner
// (GiSdfWorld.ts) uploads:
//   - which (asset, mip) bricks must be resident: the GI clipmap windows decide, including
//     off-screen and behind the camera, coarse mips before fine ones;
//   - a deterministic slot allocation in one brick atlas (8^3 r8unorm texels per brick);
//   - the asset record table and the dense per-(asset, mip) brick lookup;
//   - the SDF instance records (world -> asset affine, conservative distance scale);
//   - the instance grid: for every clipmap brick (ring row, GiClipmapWindowPlan.giRingIndex),
//     the instances whose SDF box of that level's mip reaches it (composition input).

import {
  MESH_SDF_BRICK_BRIXELS_V1,
  MESH_SDF_BRICK_BYTES_V1,
  MESH_SDF_BRICK_SPAN_V1,
  MESH_SDF_MIP_COUNT_V1,
  meshSdfMipBrixelMetresV1,
  type MeshSdfAssetRecordV1,
  type MeshSdfSectionV1
} from "../../assets/MeshSdfFormatV1.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_OFFSETS,
  GPU_INSTANCE_RECORD_STRIDE
} from "../../gpu/GpuInstanceAbi.js";
import { giRingIndex, type GiLevelOrigins } from "./GiClipmapWindowPlan.js";
import type { GiWorldSettings } from "./GiWorldSettings.js";

export const GI_SDF_ASSET_RECORD_BYTES = 64;
export const GI_SDF_INSTANCE_RECORD_BYTES = 96;
/** Lookup entry of a grid cell without a brick: every sample there is at least the band. */
export const GI_SDF_LOOKUP_EMPTY = 0xffffffff;
/** Asset record word of a mip whose lookup is absent (not resident, or no brick at all). */
export const GI_SDF_NO_LOOKUP = 0xffffffff;
/** Asset record flag bits 0..2: mip m is usable (resident, or resident-empty). */
export const GI_SDF_ASSET_MIP_RESIDENT = (mip: number): number => 1 << mip;
/** Section asset flags (MESH_SDF_ASSET_FLAGS) live in bits 8..15 of the asset record flags. */
export const GI_SDF_ASSET_SECTION_FLAGS_SHIFT = 8;

export interface GiSdfAtlasLayout {
  /** Bricks per atlas axis; the 3D texture is 8x these texels. */
  readonly bricks: readonly [number, number, number];
}

/** Default atlas: 64 x 64 x 16 = 65,536 bricks, a 512 x 512 x 128 r8unorm texture (32 MiB). */
export const GI_SDF_DEFAULT_ATLAS: GiSdfAtlasLayout = Object.freeze({
  bricks: Object.freeze([64, 64, 16]) as readonly [number, number, number]
});

export function giSdfAtlasCapacity(layout: GiSdfAtlasLayout): number {
  return layout.bricks[0] * layout.bricks[1] * layout.bricks[2];
}

/** Texel origin of an atlas slot (x fastest, then y, then z). */
export function giSdfSlotTexel(layout: GiSdfAtlasLayout, slot: number): [number, number, number] {
  const [x, y] = layout.bricks;
  return [
    (slot % x) * MESH_SDF_BRICK_BRIXELS_V1,
    (Math.floor(slot / x) % y) * MESH_SDF_BRICK_BRIXELS_V1,
    Math.floor(slot / (x * y)) * MESH_SDF_BRICK_BRIXELS_V1
  ];
}

/** SDF mip a clipmap level samples: level k voxels are 0.2 m x 2^k, mips 0.1 / 0.2 / 0.4 m. */
export function giSdfLevelMip(level: number): number {
  return Math.min(level, MESH_SDF_MIP_COUNT_V1 - 1);
}

/** One SDF asset in the GI world: a Product asset that has a section record. */
export interface GiSdfAssetInput {
  /** Stable identity across plans (Product identity + asset index). */
  readonly key: string;
  readonly section: MeshSdfSectionV1;
  /** Asset index within the section. */
  readonly asset: number;
}

export interface GiSdfInstanceInput {
  /** Index into the plan's asset list. */
  readonly asset: number;
  /** Asset -> world, column-major 4x4 (affine). */
  readonly transform: ArrayLike<number>;
  /** Scene slot of the instance, for diagnostics. */
  readonly sceneSlot: number;
  /**
   * Object-space box containing the instance's geometry (GpuScene bounds_min / bounds_max),
   * when known: the distance to it bounds the distance to every surface of the instance.
   */
  readonly boundsMin?: ArrayLike<number>;
  readonly boundsMax?: ArrayLike<number>;
}

export interface GiSdfWorldGeometry {
  readonly origins: GiLevelOrigins;
  readonly settings: Pick<GiWorldSettings, "baseVoxelSize" | "levels" | "logicalBricksPerAxis">;
  readonly camera: readonly [number, number, number];
}

export type GiAabb = readonly [number, number, number, number, number, number];

function record(input: GiSdfAssetInput): MeshSdfAssetRecordV1 {
  const value = input.section.assets[input.asset];
  if (value === undefined) throw new RangeError(`GI SDF asset ${input.key} is not in its section`);
  return value;
}

/** Asset-space box of one mip's brick grid: samples run from origin to origin + 7 G h. */
export function giSdfMipLocalBox(value: MeshSdfAssetRecordV1, mip: number): GiAabb {
  const h = meshSdfMipBrixelMetresV1(value.brixelSize, mip);
  const dims = value.gridBricks[mip]!;
  return [
    value.origin[0],
    value.origin[1],
    value.origin[2],
    value.origin[0] + dims[0] * MESH_SDF_BRICK_SPAN_V1 * h,
    value.origin[1] + dims[1] * MESH_SDF_BRICK_SPAN_V1 * h,
    value.origin[2] + dims[2] * MESH_SDF_BRICK_SPAN_V1 * h
  ];
}

/** World AABB of an asset-space box under a column-major affine. */
export function giTransformAabb(box: GiAabb, m: ArrayLike<number>): GiAabb {
  const out = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let corner = 0; corner < 8; corner++) {
    const x = corner & 1 ? box[3] : box[0],
      y = corner & 2 ? box[4] : box[1],
      z = corner & 4 ? box[5] : box[2];
    for (let axis = 0; axis < 3; axis++) {
      const value = m[axis]! * x + m[4 + axis]! * y + m[8 + axis]! * z + m[12 + axis]!;
      out[axis] = Math.min(out[axis]!, value);
      out[3 + axis] = Math.max(out[3 + axis]!, value);
    }
  }
  return out as unknown as GiAabb;
}

/** World box of clipmap level `level`'s window. */
export function giLevelWindowBox(geometry: GiSdfWorldGeometry, level: number): GiAabb {
  const edge = 8 * geometry.settings.baseVoxelSize * 2 ** level;
  const origin = geometry.origins[level];
  if (origin === undefined) throw new RangeError(`GI level ${level} has no window origin`);
  const span = geometry.settings.logicalBricksPerAxis * edge;
  return [
    origin[0] * edge,
    origin[1] * edge,
    origin[2] * edge,
    origin[0] * edge + span,
    origin[1] * edge + span,
    origin[2] * edge + span
  ];
}

export function giAabbIntersects(a: GiAabb, b: GiAabb): boolean {
  return a[0] <= b[3] && b[0] <= a[3] && a[1] <= b[4] && b[1] <= a[4] && a[2] <= b[5] && b[2] <= a[5];
}

function pointBoxDistance(p: readonly [number, number, number], box: GiAabb): number {
  const dx = Math.max(box[0] - p[0], 0, p[0] - box[3]),
    dy = Math.max(box[1] - p[1], 0, p[1] - box[4]),
    dz = Math.max(box[2] - p[2], 0, p[2] - box[5]);
  return Math.hypot(dx, dy, dz);
}

/** Key of one asset mip in the residency. */
export const giSdfAssetMipKey = (key: string, mip: number): string => `${key}#${mip}`;

export interface GiSdfDemand {
  readonly key: string;
  readonly asset: number;
  readonly mip: number;
  /** Bricks of this asset mip (slots it needs; 0 is resident-empty). */
  readonly bricks: number;
  /** Camera distance of the nearest instance box intersecting a window that samples this mip. */
  readonly distance: number;
}

/**
 * Asset mips the clipmap windows sample: mip m is demanded when an instance's mip-m SDF box
 * intersects the window of a level sampling m. Order (the admission priority): coarse mips
 * first, then nearest, then key.
 */
export function giSdfDemands(
  assets: readonly GiSdfAssetInput[],
  instances: readonly GiSdfInstanceInput[],
  geometry: GiSdfWorldGeometry
): GiSdfDemand[] {
  const windows: GiAabb[][] = Array.from({ length: MESH_SDF_MIP_COUNT_V1 }, () => []);
  for (let level = 0; level < geometry.settings.levels; level++)
    windows[giSdfLevelMip(level)]!.push(giLevelWindowBox(geometry, level));
  const best = new Map<string, GiSdfDemand>();
  for (const instance of instances) {
    const input = assets[instance.asset];
    if (input === undefined) throw new RangeError("GI SDF instance references a missing asset");
    const value = record(input);
    for (let mip = 0; mip < MESH_SDF_MIP_COUNT_V1; mip++) {
      if (windows[mip]!.length === 0) continue;
      const box = giTransformAabb(giSdfMipLocalBox(value, mip), instance.transform);
      if (!windows[mip]!.some((window) => giAabbIntersects(box, window))) continue;
      const key = giSdfAssetMipKey(input.key, mip);
      const distance = pointBoxDistance(geometry.camera, box);
      const previous = best.get(key);
      if (previous === undefined || distance < previous.distance)
        best.set(key, { key, asset: instance.asset, mip, bricks: value.brickCount[mip]!, distance });
    }
  }
  return [...best.values()].sort(
    (a, b) => b.mip - a.mip || a.distance - b.distance || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

/** Persistent slot state of the atlas; plans are computed against a snapshot of it. */
export interface GiSdfAtlasState {
  readonly capacity: number;
  /** Asset-mip key -> its slots (brick i of the mip in section order -> slots[i]). */
  readonly resident: ReadonlyMap<string, Uint32Array>;
}

export interface GiSdfResidencyPlan {
  readonly evict: readonly string[];
  readonly admit: readonly { readonly demand: GiSdfDemand; readonly slots: Uint32Array }[];
  /** Kept from the snapshot (demanded and still admitted). */
  readonly keep: readonly string[];
  /** Demanded but over capacity: the composition falls back to a coarser mip. */
  readonly missing: readonly GiSdfDemand[];
  readonly resident: ReadonlyMap<string, Uint32Array>;
  readonly usedSlots: number;
}

/**
 * Greedy admission by priority: a demand is admitted when its bricks fit in the capacity left
 * by the demands before it (resident or not, so a near coarse mip displaces a far fine one).
 * Undemanded resident mips are evicted. New mips take the lowest free slots, so a fresh mip is
 * contiguous and its bricks upload in few runs.
 */
export function planGiSdfResidency(
  state: GiSdfAtlasState,
  demands: readonly GiSdfDemand[]
): GiSdfResidencyPlan {
  const target = new Set<string>();
  const missing: GiSdfDemand[] = [];
  let budget = state.capacity;
  for (const demand of demands) {
    if (demand.bricks <= budget) {
      target.add(demand.key);
      budget -= demand.bricks;
    } else missing.push(demand);
  }
  const evict = [...state.resident.keys()].filter((key) => !target.has(key)).sort();
  const used = new Uint8Array(state.capacity);
  for (const [key, slots] of state.resident) if (target.has(key)) for (const slot of slots) used[slot] = 1;
  const resident = new Map<string, Uint32Array>();
  const keep: string[] = [];
  const admit: { demand: GiSdfDemand; slots: Uint32Array }[] = [];
  let cursor = 0;
  for (const demand of demands) {
    if (!target.has(demand.key)) continue;
    const kept = state.resident.get(demand.key);
    if (kept !== undefined) {
      keep.push(demand.key);
      resident.set(demand.key, kept);
      continue;
    }
    const slots = new Uint32Array(demand.bricks);
    for (let index = 0; index < demand.bricks; index++) {
      while (used[cursor] === 1) cursor++;
      if (cursor >= state.capacity) throw new Error("GI SDF atlas accounting is inconsistent");
      used[cursor] = 1;
      slots[index] = cursor++;
    }
    admit.push({ demand, slots });
    resident.set(demand.key, slots);
  }
  return Object.freeze({
    evict: Object.freeze(evict),
    admit: Object.freeze(admit),
    keep: Object.freeze(keep),
    missing: Object.freeze(missing),
    resident,
    usedSlots: state.capacity - budget
  });
}

/** Mips of an asset whose bricks are uploaded, as the asset records publish them. */
export interface GiSdfPublishedMip {
  readonly asset: number;
  readonly mip: number;
  readonly slots: Uint32Array;
}

export interface GiSdfTables {
  /** GI_SDF_ASSET_RECORD_BYTES per asset of the plan. */
  readonly assets: Uint8Array<ArrayBuffer>;
  /** u32 entries: dense brick grid of each published mip (z, y, x order), slot or EMPTY. */
  readonly lookup: Uint32Array<ArrayBuffer>;
  readonly lookupEntries: number;
  /** Published mips refused because their dense lookup exceeds the remaining lookup budget. */
  readonly lookupOverflow: readonly GiSdfPublishedMip[];
}

/**
 * Asset record (64 B): origin f32x3, mip-0 brixel size f32 (asset units); per mip m (at
 * 16 + 12 m): grid x | y << 16, grid z, lookup offset (or GI_SDF_NO_LOOKUP); 52: flags (bits 0..2
 * mip usable, bits 8..15 section flags); 56, 60: zero.
 */
export function encodeGiSdfTables(
  assets: readonly GiSdfAssetInput[],
  published: readonly GiSdfPublishedMip[],
  maxLookupEntries: number
): GiSdfTables {
  const bytes = new Uint8Array(Math.max(1, assets.length) * GI_SDF_ASSET_RECORD_BYTES);
  const view = new DataView(bytes.buffer);
  const byAsset = new Map<number, GiSdfPublishedMip[]>();
  for (const item of published) {
    if (assets[item.asset] === undefined)
      throw new RangeError("GI SDF published mip references a missing asset");
    const list = byAsset.get(item.asset) ?? [];
    list.push(item);
    byAsset.set(item.asset, list);
  }
  let entries = 0;
  const layout: { item: GiSdfPublishedMip; offset: number }[] = [];
  const overflow: GiSdfPublishedMip[] = [];
  assets.forEach((input, asset) => {
    const value = record(input);
    const at = asset * GI_SDF_ASSET_RECORD_BYTES;
    view.setFloat32(at, value.origin[0], true);
    view.setFloat32(at + 4, value.origin[1], true);
    view.setFloat32(at + 8, value.origin[2], true);
    view.setFloat32(at + 12, value.brixelSize, true);
    let flags = (value.flags & 0xff) << GI_SDF_ASSET_SECTION_FLAGS_SHIFT;
    for (let mip = 0; mip < MESH_SDF_MIP_COUNT_V1; mip++) {
      const dims = value.gridBricks[mip]!;
      const word = at + 16 + mip * 12;
      if (dims[0] > 0xffff || dims[1] > 0xffff) throw new RangeError("GI SDF grid exceeds 16-bit axes");
      view.setUint32(word, dims[0] | (dims[1] << 16), true);
      view.setUint32(word + 4, dims[2], true);
      view.setUint32(word + 8, GI_SDF_NO_LOOKUP, true);
    }
    for (const item of (byAsset.get(asset) ?? []).sort((a, b) => a.mip - b.mip)) {
      const count = value.brickCount[item.mip]!;
      if (item.slots.length !== count)
        throw new RangeError("GI SDF published slots do not match the mip bricks");
      if (count === 0) {
        flags |= GI_SDF_ASSET_MIP_RESIDENT(item.mip);
        continue;
      }
      const dims = value.gridBricks[item.mip]!;
      const cells = dims[0] * dims[1] * dims[2];
      if (entries + cells > maxLookupEntries) {
        overflow.push(item);
        continue;
      }
      view.setUint32(at + 16 + item.mip * 12 + 8, entries, true);
      flags |= GI_SDF_ASSET_MIP_RESIDENT(item.mip);
      layout.push({ item, offset: entries });
      entries += cells;
    }
    view.setUint32(at + 52, flags, true);
  });
  const lookup = new Uint32Array(Math.max(1, entries)).fill(GI_SDF_LOOKUP_EMPTY);
  for (const { item, offset } of layout) {
    const input = assets[item.asset]!;
    const value = record(input);
    const dims = value.gridBricks[item.mip]!;
    const first = value.firstBrick[item.mip]!;
    for (let local = 0; local < item.slots.length; local++) {
      const brick = first + local;
      const x = input.section.brickCoords[brick * 3]!,
        y = input.section.brickCoords[brick * 3 + 1]!,
        z = input.section.brickCoords[brick * 3 + 2]!;
      lookup[offset + (z * dims[1] + y) * dims[0] + x] = item.slots[local]!;
    }
  }
  return Object.freeze({
    assets: bytes,
    lookup,
    lookupEntries: entries,
    lookupOverflow: Object.freeze(overflow)
  });
}

/** Smallest singular value of the 3x3 linear part: |A v| >= s |v|, so asset distance x s never overshoots. */
export function giMinLinearScale(m: ArrayLike<number>): number {
  // Eigenvalues of the symmetric A^T A (trigonometric solution).
  const c = [0, 1, 2].map((j) => [m[j * 4]!, m[j * 4 + 1]!, m[j * 4 + 2]!]);
  const dot = (a: number[], b: number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const a00 = dot(c[0]!, c[0]!),
    a11 = dot(c[1]!, c[1]!),
    a22 = dot(c[2]!, c[2]!),
    a01 = dot(c[0]!, c[1]!),
    a02 = dot(c[0]!, c[2]!),
    a12 = dot(c[1]!, c[2]!);
  const p1 = a01 * a01 + a02 * a02 + a12 * a12;
  let minimum: number;
  if (p1 <= 1e-30 * (a00 * a00 + a11 * a11 + a22 * a22)) minimum = Math.min(a00, a11, a22);
  else {
    const q = (a00 + a11 + a22) / 3;
    const p2 = (a00 - q) ** 2 + (a11 - q) ** 2 + (a22 - q) ** 2 + 2 * p1;
    const p = Math.sqrt(p2 / 6);
    const b00 = (a00 - q) / p,
      b11 = (a11 - q) / p,
      b22 = (a22 - q) / p,
      b01 = a01 / p,
      b02 = a02 / p,
      b12 = a12 / p;
    const det = b00 * (b11 * b22 - b12 * b12) - b01 * (b01 * b22 - b12 * b02) + b02 * (b01 * b12 - b11 * b02);
    const r = Math.min(1, Math.max(-1, det / 2));
    const phi = Math.acos(r) / 3;
    minimum = q + 2 * p * Math.cos(phi + (2 * Math.PI) / 3);
  }
  // Rounding may push a tiny eigenvalue below zero; shrink 1e-6 so the bound stays conservative.
  return Math.sqrt(Math.max(0, minimum)) * (1 - 1e-6);
}

/** Inverse of a column-major affine (asset -> world), as world -> asset. */
export function giInvertAffine(m: ArrayLike<number>): Float64Array {
  const a = m[0]!,
    b = m[4]!,
    c = m[8]!,
    d = m[1]!,
    e = m[5]!,
    f = m[9]!,
    g = m[2]!,
    h = m[6]!,
    i = m[10]!;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-30)
    throw new RangeError("GI SDF instance transform is singular");
  const inv = new Float64Array(16);
  inv[0] = (e * i - f * h) / det;
  inv[4] = (c * h - b * i) / det;
  inv[8] = (b * f - c * e) / det;
  inv[1] = (f * g - d * i) / det;
  inv[5] = (a * i - c * g) / det;
  inv[9] = (c * d - a * f) / det;
  inv[2] = (d * h - e * g) / det;
  inv[6] = (b * g - a * h) / det;
  inv[10] = (a * e - b * d) / det;
  for (let row = 0; row < 3; row++)
    inv[12 + row] = -(inv[row]! * m[12]! + inv[4 + row]! * m[13]! + inv[8 + row]! * m[14]!);
  inv[15] = 1;
  return inv;
}

/**
 * Instance record (96 B): world -> asset affine as three rows (vec4 each: local_r = dot(row_r,
 * [p, 1])); 48: asset record index u32; 52: distance scale f32 (asset distance x scale is a lower
 * bound of the world distance); 56: scene slot u32; 60: 1 when the linear part has orthogonal
 * columns (rotation x per-axis scale), else 0. Then the asset grid box is a world oriented box
 * whose axis scales are 1/|row_r|, so the distance to it is exact in world units. 64: geometry
 * box min f32x3, 76: 1.0 when the box is known (else 0: no bounds term), 80: max f32x3, 92: zero.
 */
export function encodeGiSdfInstances(instances: readonly GiSdfInstanceInput[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(Math.max(1, instances.length) * GI_SDF_INSTANCE_RECORD_BYTES);
  const view = new DataView(bytes.buffer);
  instances.forEach((instance, index) => {
    const inv = giInvertAffine(instance.transform);
    const at = index * GI_SDF_INSTANCE_RECORD_BYTES;
    for (let row = 0; row < 3; row++)
      for (let column = 0; column < 4; column++)
        view.setFloat32(at + row * 16 + column * 4, inv[column * 4 + row]!, true);
    view.setUint32(at + 48, instance.asset, true);
    view.setFloat32(at + 52, giMinLinearScale(instance.transform), true);
    view.setUint32(at + 56, instance.sceneSlot, true);
    view.setUint32(at + 60, giOrthogonalColumns(instance.transform) ? 1 : 0, true);
    const low = instance.boundsMin,
      high = instance.boundsMax;
    if (
      low !== undefined &&
      high !== undefined &&
      [0, 1, 2].every(
        (axis) => Number.isFinite(low[axis]) && Number.isFinite(high[axis]) && low[axis]! <= high[axis]!
      )
    ) {
      for (let axis = 0; axis < 3; axis++) {
        view.setFloat32(at + 64 + axis * 4, low[axis]!, true);
        view.setFloat32(at + 80 + axis * 4, high[axis]!, true);
      }
      view.setFloat32(at + 76, 1, true);
    }
  });
  return bytes;
}

/** True when the 3x3 linear part's columns are orthogonal (relative 1e-5): rotation x axis scale. */
export function giOrthogonalColumns(m: ArrayLike<number>): boolean {
  const c = [0, 1, 2].map((j) => [m[j * 4]!, m[j * 4 + 1]!, m[j * 4 + 2]!]);
  const dot = (a: number[], b: number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  for (const [i, j] of [
    [0, 1],
    [0, 2],
    [1, 2]
  ] as const) {
    if (Math.abs(dot(c[i]!, c[j]!)) > 1e-5 * Math.sqrt(dot(c[i]!, c[i]!) * dot(c[j]!, c[j]!))) return false;
  }
  return true;
}

export interface GiSdfInstanceGrid {
  /** rows + 1 offsets (row = giRingIndex of a clipmap brick). */
  readonly offsets: Uint32Array<ArrayBuffer>;
  readonly instances: Uint32Array<ArrayBuffer>;
  readonly entries: number;
}

/**
 * CSR list per clipmap ring row: the instances whose SDF box of the level's mip comes within
 * one brick of that brick of the window (the brick grown by its edge), in ascending instance
 * order. Every surface not listed is then at least one brick edge plus the distance to the
 * brick's faces away from any of its voxels, which bounds the composed field where no listed
 * instance is near. Independent of atlas residency: the composition reads residency from the
 * asset records and falls back to a coarser mip.
 */
export function buildGiSdfInstanceGrid(
  assets: readonly GiSdfAssetInput[],
  instances: readonly GiSdfInstanceInput[],
  geometry: GiSdfWorldGeometry,
  maxEntries: number
): GiSdfInstanceGrid {
  const dimension = geometry.settings.logicalBricksPerAxis;
  const rows = geometry.settings.levels * dimension ** 3;
  const counts = new Uint32Array(rows + 1);
  const visit = (emit: (row: number, instance: number) => void): void => {
    for (let level = 0; level < geometry.settings.levels; level++) {
      const mip = giSdfLevelMip(level);
      const edge = 8 * geometry.settings.baseVoxelSize * 2 ** level;
      const origin = geometry.origins[level]!;
      instances.forEach((instance, index) => {
        const box = giTransformAabb(
          giSdfMipLocalBox(record(assets[instance.asset]!), mip),
          instance.transform
        );
        const low = [0, 1, 2].map((axis) => Math.max(origin[axis]!, Math.floor((box[axis]! - edge) / edge)));
        const high = [0, 1, 2].map((axis) =>
          Math.min(origin[axis]! + dimension - 1, Math.floor((box[3 + axis]! + edge) / edge))
        );
        if (low.some((value, axis) => value > high[axis]!)) return;
        for (let z = low[2]!; z <= high[2]!; z++)
          for (let y = low[1]!; y <= high[1]!; y++)
            for (let x = low[0]!; x <= high[0]!; x++) emit(giRingIndex(level, [x, y, z], dimension), index);
      });
    }
  };
  let total = 0;
  visit((row) => {
    counts[row]!++;
    if (++total > maxEntries) throw new RangeError(`GI SDF instance grid exceeds ${maxEntries} entries`);
  });
  const offsets = new Uint32Array(rows + 1);
  for (let row = 0; row < rows; row++) offsets[row + 1] = offsets[row]! + counts[row]!;
  const cursor = offsets.slice(0, rows);
  const list = new Uint32Array(Math.max(1, total));
  visit((row, instance) => {
    list[cursor[row]!++] = instance;
  });
  return Object.freeze({ offsets, instances: list, entries: total });
}

/** One upload run: consecutive atlas slots along x in one brick row, texels packed for writeTexture. */
export interface GiSdfUploadRun {
  readonly slot: number;
  readonly bricks: number;
  /** 512 x bricks bytes: rows of 8 x bricks texels, 8 rows per image, 8 images. */
  readonly texels: Uint8Array<ArrayBuffer>;
}

/**
 * Groups (slot, brick bytes) pairs into runs of x-consecutive slots in one atlas brick row and
 * interleaves their texels, so one writeTexture covers each run.
 */
export function packGiSdfUploadRuns(
  layout: GiSdfAtlasLayout,
  bricks: readonly { readonly slot: number; readonly bytes: Uint8Array }[]
): GiSdfUploadRun[] {
  const sorted = [...bricks].sort((a, b) => a.slot - b.slot);
  const runs: GiSdfUploadRun[] = [];
  let begin = 0;
  const n = MESH_SDF_BRICK_BRIXELS_V1;
  while (begin < sorted.length) {
    let end = begin + 1;
    while (
      end < sorted.length &&
      sorted[end]!.slot === sorted[end - 1]!.slot + 1 &&
      sorted[end]!.slot % layout.bricks[0] !== 0
    )
      end++;
    const count = end - begin;
    const texels = new Uint8Array(count * MESH_SDF_BRICK_BYTES_V1);
    for (let local = 0; local < count; local++) {
      const source = sorted[begin + local]!.bytes;
      if (source.byteLength !== MESH_SDF_BRICK_BYTES_V1)
        throw new RangeError("GI SDF brick is not 512 bytes");
      for (let z = 0; z < n; z++)
        for (let y = 0; y < n; y++)
          texels.set(
            source.subarray((z * n + y) * n, (z * n + y) * n + n),
            (z * n + y) * n * count + local * n
          );
    }
    runs.push(Object.freeze({ slot: sorted[begin]!.slot, bricks: count, texels }));
    begin = end;
  }
  return runs;
}

/** A scene instance that maps to a Product with an SDF source. */
export interface GiSdfSceneProduct {
  readonly productTableSlot: number;
  readonly assetReferenceBegin: number;
  readonly assetCount: number;
  /** Plan asset index of each Product asset, or -1 when the asset has no SDF. */
  readonly assetIndices: readonly number[];
}

/**
 * Admitted scene instances of SDF Products, from the GpuScene CPU instance records (the same
 * columns the GPU instance buffer holds; GeometryPending rows are skipped).
 */
export function giSdfSceneInstances(
  records: DataView,
  count: number,
  products: readonly GiSdfSceneProduct[]
): { readonly instances: GiSdfInstanceInput[]; readonly unmapped: number } {
  const bySlot = new Map(products.map((product) => [product.productTableSlot, product]));
  const instances: GiSdfInstanceInput[] = [];
  let unmapped = 0;
  for (let slot = 0; slot < count; slot++) {
    const at = slot * GPU_INSTANCE_RECORD_STRIDE;
    const flags = records.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.flags, true);
    // Free slots (Active clear) keep a zero affine; they are not scene instances.
    if ((flags & GPU_INSTANCE_FLAGS.Active) === 0 || (flags & GPU_INSTANCE_FLAGS.GeometryPending) !== 0) continue;
    const product = bySlot.get(records.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.product_table_slot, true));
    const local =
      records.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index, true) -
      (product?.assetReferenceBegin ?? 0);
    const asset =
      product !== undefined && local >= 0 && local < product.assetCount ? product.assetIndices[local]! : -1;
    if (asset < 0) {
      unmapped++;
      continue;
    }
    const transform = new Float32Array(16);
    transform[15] = 1;
    for (let column = 0; column < 3; column++) {
      const packed = at + GPU_INSTANCE_RECORD_OFFSETS.current_affine + column * 16;
      transform[column * 4] = records.getFloat32(packed, true);
      transform[column * 4 + 1] = records.getFloat32(packed + 4, true);
      transform[column * 4 + 2] = records.getFloat32(packed + 8, true);
      transform[12 + column] = records.getFloat32(packed + 12, true);
    }
    const boundsMin = [0, 1, 2].map((axis) =>
      records.getFloat32(at + GPU_INSTANCE_RECORD_OFFSETS.bounds_min + axis * 4, true)
    );
    const boundsMax = [0, 1, 2].map((axis) =>
      records.getFloat32(at + GPU_INSTANCE_RECORD_OFFSETS.bounds_max + axis * 4, true)
    );
    instances.push(Object.freeze({ asset, transform, sceneSlot: slot, boundsMin, boundsMax }));
  }
  return { instances, unmapped };
}
