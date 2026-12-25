/** Frame-local local-light product. Offsets address payload words, never header words. */
export const LOCAL_LIGHT_ABI_VERSION = 1;
export const LOCAL_LIGHT_HEADER_WORDS = 32;
export const LOCAL_LIGHT_PARAMETERS_BYTES = 128;
export const LOCAL_LIGHT_TILE_SIZE = 32;
export const LOCAL_LIGHT_DEPTH_SLICES = 24;
export const LOCAL_LIGHT_MAX_ADMITTED = 16_380;
export const LOCAL_LIGHT_INDEX_CAPACITY = 1_048_576;
export const LOCAL_LIGHT_FRAME_BUDGET = 6 * 1024 * 1024;
export const LOCAL_LIGHT_FRAME_CAPACITY = 3;
export const LOCAL_LIGHT_PEAK_BUDGET = LOCAL_LIGHT_FRAME_CAPACITY * LOCAL_LIGHT_FRAME_BUDGET;
export const LOCAL_LIGHT_MODE = { NONE: 0, DIRECT: 1, SPARSE: 2 } as const;
export const LOCAL_LIGHT_FLAGS = {
  REGION_BUDGET: 1,
  INDEX_CAPACITY: 2,
  COUNT_SCATTER_MISMATCH: 4,
  INVALID_WORK: 8,
} as const;

export function localLightId(slot: number, type: number): number {
  if (!Number.isInteger(slot) || slot < 0 || slot > 0xffffff || (type !== 0 && type !== 1 && type !== 2)) {
    throw new RangeError("Local light identity cannot be represented");
  }
  return (slot | (type << 24)) >>> 0;
}

export function localLightDepthSlice(depth: number, near: number, far: number): number {
  return Math.min(
    23,
    Math.max(0, Math.floor((Math.log2(Math.max(depth, near) / near) * 23) / Math.log2(far / near))),
  );
}

export interface LocalLightLookupCpu {
  readonly offset: number;
  readonly count: number;
}

export interface LocalLightTileUnionCpu {
  readonly exactTile: boolean;
  readonly overflow: boolean;
  readonly tuples: Uint32Array;
}

export function localLightAllTupleCpu(ids: ArrayLike<number>, allOffset: number, index: number): number {
  return (ids[allOffset + index] ?? 0) >>> 0;
}

export function localLightGlobalTupleCpu(ids: ArrayLike<number>, globalOffset: number, index: number, allOffset = 0): number {
  return localLightAllTupleCpu(ids, allOffset, (ids[globalOffset + index] ?? 0) >>> 0);
}

export function localLightClusterTupleCpu(
  ids: ArrayLike<number>,
  indicesOffset: number,
  rangeOffset: number,
  index: number,
  allOffset = 0,
): number {
  return localLightAllTupleCpu(ids, allOffset, (ids[indicesOffset + rangeOffset + index] ?? 0) >>> 0);
}

export function localLightReceiverCountCpu(
  mode: number,
  admitted: number,
  globalCount: number,
  rangeCount: number,
): number {
  if (mode === LOCAL_LIGHT_MODE.DIRECT) {
    return admitted >>> 0;
  }
  if (mode === LOCAL_LIGHT_MODE.SPARSE) {
    return ((rangeCount >>> 0) + (globalCount >>> 0)) >>> 0;
  }
  return 0;
}

export function localLightReceiverTupleCpu(
  ids: ArrayLike<number>,
  mode: number,
  allOffset: number,
  globalOffset: number,
  indicesOffset: number,
  rangeOffset: number,
  rangeCount: number,
  index: number,
): number {
  if (mode === LOCAL_LIGHT_MODE.DIRECT) {
    return localLightAllTupleCpu(ids, allOffset, index);
  }
  if (index < rangeCount) {
    return localLightClusterTupleCpu(ids, indicesOffset, rangeOffset, index, allOffset);
  }
  return localLightGlobalTupleCpu(ids, globalOffset, index - rangeCount, allOffset);
}

/**
 * Exact CPU reference of consumer workgroup tile-union gathering across occupied depth slices (`0..23`),
 * deduplicating across `global` and per-slice `cluster` lists (and across `all_offset` when `admitted <= maxTileLights`).
 */
export function localLightTileSliceUnionCpu(params: {
  readonly ids: ArrayLike<number>;
  readonly mode: number;
  readonly admitted: number;
  readonly allOffset: number;
  readonly globalOffset: number;
  readonly globalCount: number;
  readonly indicesOffset: number;
  readonly lookups: ArrayLike<LocalLightLookupCpu>;
  readonly tileX: number;
  readonly tileY: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly sliceMask: number;
  readonly maxTileLights?: number;
}): LocalLightTileUnionCpu {
  const maxTile = params.maxTileLights ?? 128;
  const admitted = params.admitted >>> 0;
  if (admitted === 0 || params.mode === LOCAL_LIGHT_MODE.NONE) {
    return { exactTile: true, overflow: false, tuples: new Uint32Array(0) };
  }
  if (admitted <= maxTile || params.mode === LOCAL_LIGHT_MODE.DIRECT) {
    const unique: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < admitted; i++) {
      const t = localLightAllTupleCpu(params.ids, params.allOffset, i);
      if (!seen.has(t)) {
        seen.add(t);
        unique.push(t);
      }
    }
    return { exactTile: true, overflow: false, tuples: Uint32Array.from(unique) };
  }
  if (params.mode !== LOCAL_LIGHT_MODE.SPARSE) {
    return { exactTile: false, overflow: true, tuples: new Uint32Array(0) };
  }
  const mask = (params.sliceMask >>> 0) & 0x00ffffff;
  if (mask === 0) {
    return { exactTile: true, overflow: false, tuples: new Uint32Array(0) };
  }
  const unique: number[] = [];
  const seen = new Set<number>();
  for (let gi = 0; gi < params.globalCount; gi++) {
    const t = localLightGlobalTupleCpu(params.ids, params.globalOffset, gi, params.allOffset);
    if (seen.has(t)) {
      continue;
    }
    seen.add(t);
    unique.push(t);
  }
  const tx = Math.min(Math.max(0, params.tileX | 0), Math.max(0, params.tilesX - 1));
  const ty = Math.min(Math.max(0, params.tileY | 0), Math.max(0, params.tilesY - 1));
  for (let s = 0; s < LOCAL_LIGHT_DEPTH_SLICES; s++) {
    if (((mask >>> s) & 1) === 0) {
      continue;
    }
    const cluster = tx + (ty + s * params.tilesY) * params.tilesX;
    const range = params.lookups[cluster] ?? { offset: 0, count: 0 };
    for (let ci = 0; ci < range.count; ci++) {
      const t = localLightClusterTupleCpu(params.ids, params.indicesOffset, range.offset, ci, params.allOffset);
      if (seen.has(t)) {
        continue;
      }
      seen.add(t);
      unique.push(t);
    }
  }
  return { exactTile: true, overflow: false, tuples: Uint32Array.from(unique) };
}

/**
 * Shared module-scoped WGSL addressing helpers for `LocalLightData` consumers
 * (avoids Naga restrictions on `ptr<storage, LocalLightData>` containing a runtime-sized `ids` array
 * while guaranteeing every consumer adds `all_offset`, `global_offset`, and `indices_offset` identically).
 */
export function localLightConsumerHelpersWgsl(dataIdent = "local_data", prefix = "local_light"): string {
  return /* wgsl */ `
fn ${prefix}_all_tuple(index: u32) -> u32 {
  return ${dataIdent}.ids[${dataIdent}.all_offset + index];
}
// Sparse payload entries are exact publication ordinals; all-list entries
// remain complete typed tuples. This keeps buffer sizes unchanged.
fn ${prefix}_global_ordinal(index: u32) -> u32 {
  return ${dataIdent}.ids[${dataIdent}.global_offset + index];
}
fn ${prefix}_cluster_ordinal(range_offset: u32, index: u32) -> u32 {
  return ${dataIdent}.ids[${dataIdent}.indices_offset + range_offset + index];
}
fn ${prefix}_global_tuple(index: u32) -> u32 {
  return ${prefix}_all_tuple(${prefix}_global_ordinal(index));
}
fn ${prefix}_cluster_tuple(range_offset: u32, index: u32) -> u32 {
  return ${prefix}_all_tuple(${prefix}_cluster_ordinal(range_offset, index));
}
fn ${prefix}_receiver_count(range_count: u32) -> u32 {
  if (${dataIdent}.mode == 1u) {
    return ${dataIdent}.admitted;
  }
  if (${dataIdent}.mode == 2u) {
    return range_count + ${dataIdent}.global_count;
  }
  return 0u;
}
fn ${prefix}_receiver_tuple(index: u32, range_offset: u32, range_count: u32) -> u32 {
  if (${dataIdent}.mode == 1u) {
    return ${prefix}_all_tuple(index);
  }
  if (index < range_count) {
    return ${prefix}_cluster_tuple(range_offset, index);
  }
  return ${prefix}_global_tuple(index - range_count);
}
`;
}

export const LOCAL_LIGHT_TYPES_WGSL = /* wgsl */ `
struct LocalLightParameters {
  grid: vec4u, // width, height, tilesX, tilesY
  context: vec4u, // epoch, frame, publication, admitted
  depth: vec4f, // near, far, device-depth conversion X/Y
  projection: vec4f, // projection X/Y scale, jitter NDC X/Y
  view: mat4x4f,
}
struct LocalLightLookup {
  offset: u32,
  count: u32,
}
struct LocalLightData {
  abi: u32,
  mode: u32,
  flags: u32,
  epoch: u32,
  frame: u32,
  publication: u32,
  admitted: u32,
  all_offset: u32,
  global_count: u32,
  global_offset: u32,
  clusters: u32,
  capacity: u32,
  indices_offset: u32,
  written: u32,
  tasks: u32,
  task_budget: u32,
  reserved: array<u32, 16>,
  ids: array<u32>,
}
fn local_light_slice(depth: f32, parameters: LocalLightParameters) -> u32 {
  let scale = 23.0 / log2(parameters.depth.y / parameters.depth.x);
  return u32(clamp(floor(log2(max(depth, parameters.depth.x) / parameters.depth.x) * scale), 0.0, 23.0));
}
fn local_light_cluster(pixel: vec2u, depth: f32, parameters: LocalLightParameters) -> u32 {
  let tile = min(pixel / 32u, parameters.grid.zw - vec2u(1u));
  return tile.x + (tile.y + local_light_slice(depth, parameters) * parameters.grid.w) * parameters.grid.z;
}
`;
