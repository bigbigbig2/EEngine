// OEGPACK 7 vegetation section (§3.7–§3.8) and Release side tables (§3.10).
// Contract: docs/design/eengine-vegetation-2026-11.md.
// C++ mirror: engine/tools/asset-core/include/eengine_asset/VegetationFormat.h.
import { decodeFloat16, encodeFloat16 } from "../../core/Float16.js";

export const VEGETATION_INVALID_ID = 0xffffffff;

export const VEGETATION_TABLE = Object.freeze({
  assetToAssembly: 0,
  assembly: 1,
  assemblyDomain: 2,
  partInstance: 3,
  partProxy: 4,
  impostorDescriptor: 5,
  frameLocation: 6,
  atlasPage: 7,
  groundTile: 8,
  skeleton: 9,
  impostorDepthGrid: 10,
  partInstancePage: 11,
  packImport: 12
});
/** PartInstance entries per integrity page (64 KiB of 64-byte records), §3.11. */
export const PART_INSTANCES_PER_PAGE = 1024;
/** PartInstance blob alignment in the page data region. */
export const PART_INSTANCE_BLOB_ALIGNMENT = 65536;
/** Hard limit on any vegetation pack's first frame. */
export const VEGETATION_FIRST_FRAME_LIMIT_BYTES = 64 * 1024 * 1024;
export type VegetationTableName = keyof typeof VEGETATION_TABLE;
export const VEGETATION_TABLE_NAMES = Object.freeze(
  Object.keys(VEGETATION_TABLE) as VegetationTableName[]
);
export const VEGETATION_TABLE_STRIDE: Readonly<Record<VegetationTableName, number>> = Object.freeze({
  assetToAssembly: 4,
  assembly: 64,
  assemblyDomain: 16,
  partInstance: 64,
  partProxy: 16,
  impostorDescriptor: 64,
  frameLocation: 4,
  atlasPage: 16,
  groundTile: 16,
  skeleton: 64,
  impostorDepthGrid: 352,
  partInstancePage: 32,
  packImport: 48
});
export const VEGETATION_TABLE_COUNT = VEGETATION_TABLE_NAMES.length;
export const VEGETATION_DIRECTORY_ENTRY_BYTES = 16;
export const VEGETATION_DIRECTORY_BYTES = VEGETATION_TABLE_COUNT * VEGETATION_DIRECTORY_ENTRY_BYTES;
/** Tables start 8-byte aligned so u64 fields stay naturally aligned. */
export const VEGETATION_TABLE_ALIGNMENT = 8;

export const ASSEMBLY_CLASS = Object.freeze({ tree: 0, foliageOnly: 1, solid: 2 });
export const ASSEMBLY_FLAGS = Object.freeze({
  classMask: 0x3,
  /** Decision (27): former hasVoxel bit, must be zero. */
  reservedMustBeZero: 1 << 2,
  scatterPatch: 1 << 3,
  hasImpostor: 1 << 4
});
const ASSEMBLY_KNOWN_FLAGS = 0x1b;
export const IMPOSTOR_GRID_SIZES = Object.freeze([8, 12, 16]);
export const DEPTH_GRID_VERTICES_PER_SIDE = 17;
export const DEPTH_GRID_CELLS_PER_SIDE = 16;
export const ATLAS_POOL = Object.freeze({ base: 0, full: 1 });
export const ATLAS_CODEC = Object.freeze({ bc: 0, astcReserved: 1 });
export const PLANT_FLAGS = Object.freeze({ impostorAllowed: 1 << 0, hasCullDistance: 1 << 1 });
export const PLANT_RECORD_BYTES = 32;
export const CELL_RECORD_BYTES = 48;

type Vec3 = readonly [number, number, number];
type Vec4 = readonly [number, number, number, number];

function f32(view: DataView, at: number, count: 3): Vec3;
function f32(view: DataView, at: number, count: 4): Vec4;
function f32(view: DataView, at: number, count: number): readonly number[];
function f32(view: DataView, at: number, count: number): readonly number[] {
  return Object.freeze(Array.from({ length: count }, (_, i) => view.getFloat32(at + i * 4, true)));
}
function setF32(view: DataView, at: number, values: readonly number[]): void {
  values.forEach((value, i) => view.setFloat32(at + i * 4, value, true));
}
function requireZero(value: number | bigint, what: string): void {
  if (value !== 0 && value !== 0n) throw new RangeError(`Vegetation ${what} must be zero`);
}

// --- Directory --------------------------------------------------------------

export interface VegetationTableEntry {
  /** Relative to the vegetation section start. */
  readonly offset: number;
  readonly count: number;
  readonly stride: number;
}
export type VegetationDirectory = Readonly<Record<VegetationTableName, VegetationTableEntry>>;

/**
 * Validates the fixed 11-entry directory: canonical strides, empty tables at offset 0,
 * 8-byte aligned non-overlapping tables after the directory, all inside the section,
 * and no skeleton records before M8.
 */
export function decodeVegetationDirectory(view: DataView, sectionBytes: number): VegetationDirectory {
  if (sectionBytes < VEGETATION_DIRECTORY_BYTES || view.byteLength < VEGETATION_DIRECTORY_BYTES) {
    throw new RangeError("Vegetation section is smaller than its directory");
  }
  const entries = {} as Record<VegetationTableName, VegetationTableEntry>;
  const spans: [number, number][] = [];
  for (const name of VEGETATION_TABLE_NAMES) {
    const at = VEGETATION_TABLE[name] * VEGETATION_DIRECTORY_ENTRY_BYTES;
    const offset64 = view.getBigUint64(at, true);
    const count = view.getUint32(at + 8, true);
    const stride = view.getUint32(at + 12, true);
    if (stride !== VEGETATION_TABLE_STRIDE[name]) throw new RangeError(`Vegetation ${name} stride mismatch`);
    if (offset64 > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`Vegetation ${name} offset overflow`);
    const offset = Number(offset64);
    if (count === 0) {
      requireZero(offset, `${name} offset of an empty table`);
    } else if (name === "partInstance") {
      // §3.11: absolute file offset into the page data region; the pack validator checks
      // that the blob lies in [firstFrameEnd, fileBytes) and matches its page hashes.
      if (offset % PART_INSTANCE_BLOB_ALIGNMENT !== 0) {
        throw new RangeError("Vegetation partInstance blob is not 64 KiB aligned");
      }
    } else {
      const end = offset + count * stride;
      if (offset < VEGETATION_DIRECTORY_BYTES || offset % VEGETATION_TABLE_ALIGNMENT !== 0 || end > sectionBytes) {
        throw new RangeError(`Vegetation ${name} table is outside the section`);
      }
      spans.push([offset, end]);
    }
    entries[name] = Object.freeze({ offset, count, stride });
  }
  if (entries.skeleton.count !== 0) throw new RangeError("Vegetation skeleton table is reserved until M8");
  spans.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < spans.length; ++i) {
    if (spans[i]![0] < spans[i - 1]![1]) throw new RangeError("Vegetation tables overlap");
  }
  return Object.freeze(entries);
}

export function encodeVegetationDirectory(view: DataView, directory: VegetationDirectory): void {
  for (const name of VEGETATION_TABLE_NAMES) {
    const at = VEGETATION_TABLE[name] * VEGETATION_DIRECTORY_ENTRY_BYTES;
    const entry = directory[name];
    view.setBigUint64(at, BigInt(entry.offset), true);
    view.setUint32(at + 8, entry.count, true);
    view.setUint32(at + 12, entry.stride, true);
  }
}

/** Canonical layout: tables in directory order, each 8-byte aligned, empty tables at 0. */
export function layoutVegetationDirectory(
  counts: Readonly<Partial<Record<VegetationTableName, number>>>
): { readonly directory: VegetationDirectory; readonly sectionBytes: number } {
  let cursor = VEGETATION_DIRECTORY_BYTES;
  const entries = {} as Record<VegetationTableName, VegetationTableEntry>;
  for (const name of VEGETATION_TABLE_NAMES) {
    const count = counts[name] ?? 0;
    const stride = VEGETATION_TABLE_STRIDE[name];
    if (count === 0) {
      entries[name] = Object.freeze({ offset: 0, count: 0, stride });
      continue;
    }
    if (name === "partInstance") {
      // Lives in the page data region (§3.11); the pack writer patches the absolute offset.
      entries[name] = Object.freeze({ offset: 0, count, stride });
      continue;
    }
    cursor = Math.ceil(cursor / VEGETATION_TABLE_ALIGNMENT) * VEGETATION_TABLE_ALIGNMENT;
    entries[name] = Object.freeze({ offset: cursor, count, stride });
    cursor += count * stride;
  }
  return Object.freeze({ directory: Object.freeze(entries), sectionBytes: cursor });
}

// --- Records ----------------------------------------------------------------

export interface AssemblyRecord {
  readonly boundsSphere: Vec4;
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
  readonly firstDomain: number;
  readonly domainCount: number;
  readonly flags: number;
  readonly impostor: number;
  readonly lodScale: number;
  readonly cullDistance: number;
  readonly queryCutError: number;
}

export function decodeAssemblyRecord(view: DataView, at: number): AssemblyRecord {
  const flags = view.getUint16(at + 46, true);
  if ((flags & ASSEMBLY_FLAGS.reservedMustBeZero) !== 0) throw new RangeError("Vegetation section: assembly reserved flag bit 2 must be zero");
  if ((flags & ~ASSEMBLY_KNOWN_FLAGS) !== 0 || (flags & ASSEMBLY_FLAGS.classMask) > ASSEMBLY_CLASS.solid) {
    throw new RangeError("Unknown assembly flags");
  }
  const impostor = view.getUint32(at + 48, true);
  if (((flags & ASSEMBLY_FLAGS.hasImpostor) !== 0) !== (impostor !== VEGETATION_INVALID_ID)) {
    throw new RangeError("Assembly impostor flag and descriptor disagree");
  }
  return Object.freeze({
    boundsSphere: f32(view, at, 4),
    boundsMin: f32(view, at + 16, 3),
    boundsMax: f32(view, at + 28, 3),
    firstDomain: view.getUint32(at + 40, true),
    domainCount: view.getUint16(at + 44, true),
    flags,
    impostor,
    lodScale: view.getFloat32(at + 52, true),
    cullDistance: view.getFloat32(at + 56, true),
    queryCutError: view.getFloat32(at + 60, true)
  });
}

export function encodeAssemblyRecord(view: DataView, at: number, record: AssemblyRecord): void {
  setF32(view, at, record.boundsSphere);
  setF32(view, at + 16, record.boundsMin);
  setF32(view, at + 28, record.boundsMax);
  view.setUint32(at + 40, record.firstDomain, true);
  view.setUint16(at + 44, record.domainCount, true);
  view.setUint16(at + 46, record.flags, true);
  view.setUint32(at + 48, record.impostor, true);
  view.setFloat32(at + 52, record.lodScale, true);
  view.setFloat32(at + 56, record.cullDistance, true);
  view.setFloat32(at + 60, record.queryCutError, true);
}

export interface AssemblyDomain {
  readonly asset: number;
  readonly firstPartInstance: number;
  readonly partInstanceCount: number;
  readonly material: number;
}

export function decodeAssemblyDomain(view: DataView, at: number): AssemblyDomain {
  return Object.freeze({
    asset: view.getUint32(at, true),
    firstPartInstance: view.getUint32(at + 4, true),
    partInstanceCount: view.getUint32(at + 8, true),
    material: view.getUint32(at + 12, true)
  });
}

export function encodeAssemblyDomain(view: DataView, at: number, domain: AssemblyDomain): void {
  view.setUint32(at, domain.asset, true);
  view.setUint32(at + 4, domain.firstPartInstance, true);
  view.setUint32(at + 8, domain.partInstanceCount, true);
  view.setUint32(at + 12, domain.material, true);
}

export interface PartInstance {
  /** 3x4 column-major affine, part space to assembly space. */
  readonly partToAssembly: readonly number[];
  readonly partAsset: number;
  readonly bone: number;
  readonly flags: number;
  readonly proxyGroup: number;
}

export function decodePartInstance(view: DataView, at: number): PartInstance {
  requireZero(view.getUint32(at + 60, true), "part instance reserved word");
  return Object.freeze({
    partToAssembly: f32(view, at, 12),
    partAsset: view.getUint32(at + 48, true),
    bone: view.getUint16(at + 52, true),
    flags: view.getUint16(at + 54, true),
    proxyGroup: view.getUint32(at + 56, true)
  });
}

export function encodePartInstance(view: DataView, at: number, part: PartInstance): void {
  if (part.partToAssembly.length !== 12) throw new RangeError("Part transform must have 12 floats");
  setF32(view, at, part.partToAssembly);
  view.setUint32(at + 48, part.partAsset, true);
  view.setUint16(at + 52, part.bone, true);
  view.setUint16(at + 54, part.flags, true);
  view.setUint32(at + 56, part.proxyGroup, true);
  view.setUint32(at + 60, 0, true);
}

export interface PartProxyRecord {
  readonly group: number;
  readonly domainAsset: number;
  readonly partInstance: number;
  /** E_proxy in assembly space. */
  readonly error: number;
}

export function decodePartProxyRecord(view: DataView, at: number): PartProxyRecord {
  return Object.freeze({
    group: view.getUint32(at, true),
    domainAsset: view.getUint32(at + 4, true),
    partInstance: view.getUint32(at + 8, true),
    error: view.getFloat32(at + 12, true)
  });
}

export function encodePartProxyRecord(view: DataView, at: number, proxy: PartProxyRecord): void {
  view.setUint32(at, proxy.group, true);
  view.setUint32(at + 4, proxy.domainAsset, true);
  view.setUint32(at + 8, proxy.partInstance, true);
  view.setFloat32(at + 12, proxy.error, true);
}

export interface ImpostorDescriptor {
  readonly centerRadius: Vec4;
  readonly boxMin: Vec3;
  readonly grid: number;
  readonly mips: number;
  readonly klass: number;
  readonly flags: number;
  readonly boxMax: Vec3;
  readonly texelMetres: number;
  /** Metres; stored as f16. */
  readonly frameHalfExtent: readonly [number, number];
  readonly frameRes: readonly [number, number];
  readonly firstFrameLocation: number;
  readonly transmissionRgb8: number;
}

export function decodeImpostorDescriptor(view: DataView, at: number): ImpostorDescriptor {
  const grid = view.getUint8(at + 28);
  const klass = view.getUint8(at + 30);
  const flags = view.getUint8(at + 31);
  if (!IMPOSTOR_GRID_SIZES.includes(grid) || klass > ASSEMBLY_CLASS.solid || (flags & ~1) !== 0) {
    throw new RangeError("Invalid impostor descriptor");
  }
  return Object.freeze({
    centerRadius: f32(view, at, 4),
    boxMin: f32(view, at + 16, 3),
    grid,
    mips: view.getUint8(at + 29),
    klass,
    flags,
    boxMax: f32(view, at + 32, 3),
    texelMetres: view.getFloat32(at + 44, true),
    frameHalfExtent: Object.freeze([
      decodeFloat16(view.getUint16(at + 48, true)),
      decodeFloat16(view.getUint16(at + 50, true))
    ]) as readonly [number, number],
    frameRes: Object.freeze([view.getUint16(at + 52, true), view.getUint16(at + 54, true)]) as readonly [number, number],
    firstFrameLocation: view.getUint32(at + 56, true),
    transmissionRgb8: view.getUint32(at + 60, true)
  });
}

export function encodeImpostorDescriptor(view: DataView, at: number, descriptor: ImpostorDescriptor): void {
  setF32(view, at, descriptor.centerRadius);
  setF32(view, at + 16, descriptor.boxMin);
  view.setUint8(at + 28, descriptor.grid);
  view.setUint8(at + 29, descriptor.mips);
  view.setUint8(at + 30, descriptor.klass);
  view.setUint8(at + 31, descriptor.flags);
  setF32(view, at + 32, descriptor.boxMax);
  view.setFloat32(at + 44, descriptor.texelMetres, true);
  view.setUint16(at + 48, encodeFloat16(descriptor.frameHalfExtent[0]), true);
  view.setUint16(at + 50, encodeFloat16(descriptor.frameHalfExtent[1]), true);
  view.setUint16(at + 52, descriptor.frameRes[0], true);
  view.setUint16(at + 54, descriptor.frameRes[1], true);
  view.setUint32(at + 56, descriptor.firstFrameLocation, true);
  view.setUint32(at + 60, descriptor.transmissionRgb8, true);
}

/** Frame location entries per descriptor: base grid², then full grid² when flags bit0. */
export function impostorFrameLocationCount(descriptor: ImpostorDescriptor): number {
  const frames = descriptor.grid * descriptor.grid;
  return descriptor.flags & 1 ? frames * 2 : frames;
}

export interface FrameLocation {
  readonly layer: number;
  readonly slotX: number;
  readonly slotY: number;
}

export function packFrameLocation(location: FrameLocation): number {
  const { layer, slotX, slotY } = location;
  if (layer < 0 || layer > 0xfff || slotX < 0 || slotX > 0x3ff || slotY < 0 || slotY > 0x3ff) {
    throw new RangeError("Frame location is outside 12:10:10 bits");
  }
  return (layer | (slotX << 12) | (slotY << 22)) >>> 0;
}

export function unpackFrameLocation(packed: number): FrameLocation {
  return Object.freeze({ layer: packed & 0xfff, slotX: (packed >>> 12) & 0x3ff, slotY: (packed >>> 22) & 0x3ff });
}

export interface AtlasPage {
  readonly pool: number;
  readonly codec: number;
  readonly layer: number;
  readonly bytes: number;
  /** Relative to atlasBlobOffset; the four attributes are stored back to back. */
  readonly blobOffset: bigint;
}

export function decodeAtlasPage(view: DataView, at: number): AtlasPage {
  const pool = view.getUint8(at);
  const codec = view.getUint8(at + 1);
  if (pool > ATLAS_POOL.full || codec !== ATLAS_CODEC.bc) throw new RangeError("Unsupported atlas page pool or codec");
  return Object.freeze({
    pool,
    codec,
    layer: view.getUint16(at + 2, true),
    bytes: view.getUint32(at + 4, true),
    blobOffset: view.getBigUint64(at + 8, true)
  });
}

export function encodeAtlasPage(view: DataView, at: number, page: AtlasPage): void {
  view.setUint8(at, page.pool);
  view.setUint8(at + 1, page.codec);
  view.setUint16(at + 2, page.layer, true);
  view.setUint32(at + 4, page.bytes, true);
  view.setBigUint64(at + 8, page.blobOffset, true);
}

export interface GroundTile {
  readonly cell: number;
  readonly firstPage: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly texelMetres: number;
}

export function decodeGroundTile(view: DataView, at: number): GroundTile {
  return Object.freeze({
    cell: view.getUint32(at, true),
    firstPage: view.getUint32(at + 4, true),
    tilesX: view.getUint16(at + 8, true),
    tilesY: view.getUint16(at + 10, true),
    texelMetres: view.getFloat32(at + 12, true)
  });
}

export function encodeGroundTile(view: DataView, at: number, tile: GroundTile): void {
  view.setUint32(at, tile.cell, true);
  view.setUint32(at + 4, tile.firstPage, true);
  view.setUint16(at + 8, tile.tilesX, true);
  view.setUint16(at + 10, tile.tilesY, true);
  view.setFloat32(at + 12, tile.texelMetres, true);
}

export interface ImpostorDepthGrid {
  /** 17×17 vertex heights, frame space [-1, 1] mapped to 0..255, rounded towards the viewer. */
  readonly height: Uint8Array;
  /** 16×16 empty-cell bits as 8 words; cell = x + 16y. */
  readonly emptyCellMask: readonly number[];
}

const DEPTH_GRID_HEIGHTS = DEPTH_GRID_VERTICES_PER_SIDE * DEPTH_GRID_VERTICES_PER_SIDE;

export function decodeImpostorDepthGrid(view: DataView, at: number): ImpostorDepthGrid {
  for (let i = DEPTH_GRID_HEIGHTS; i < 320; ++i) requireZero(view.getUint8(at + i), "depth grid padding");
  return Object.freeze({
    height: new Uint8Array(view.buffer.slice(view.byteOffset + at, view.byteOffset + at + DEPTH_GRID_HEIGHTS)),
    emptyCellMask: Object.freeze(Array.from({ length: 8 }, (_, i) => view.getUint32(at + 320 + i * 4, true)))
  });
}

export function encodeImpostorDepthGrid(view: DataView, at: number, grid: ImpostorDepthGrid): void {
  if (grid.height.length !== DEPTH_GRID_HEIGHTS || grid.emptyCellMask.length !== 8) {
    throw new RangeError("Depth grid must have 289 heights and 8 mask words");
  }
  new Uint8Array(view.buffer, view.byteOffset + at, 320).fill(0).set(grid.height);
  grid.emptyCellMask.forEach((word, i) => view.setUint32(at + 320 + i * 4, word, true));
}

export function depthGridCellIsEmpty(grid: ImpostorDepthGrid, x: number, y: number): boolean {
  const cell = x + DEPTH_GRID_CELLS_PER_SIDE * y;
  return ((grid.emptyCellMask[cell >>> 5]! >>> (cell & 31)) & 1) !== 0;
}

// --- Pack split side tables (§3.11) ------------------------------------------

export interface PartInstancePage {
  /** First 16 bytes of SHA-256 over the page's PartInstance record bytes. */
  readonly sha256Prefix: Uint8Array;
  readonly firstEntry: number;
  readonly entryCount: number;
}

export function decodePartInstancePage(view: DataView, at: number): PartInstancePage {
  requireZero(view.getBigUint64(at + 24, true), "partInstancePage reserved");
  return Object.freeze({
    sha256Prefix: new Uint8Array(view.buffer.slice(view.byteOffset + at, view.byteOffset + at + 16)),
    firstEntry: view.getUint32(at + 16, true),
    entryCount: view.getUint32(at + 20, true)
  });
}

export function encodePartInstancePage(view: DataView, at: number, page: PartInstancePage): void {
  if (page.sha256Prefix.length !== 16) throw new RangeError("PartInstancePage hash prefix must be 16 bytes");
  new Uint8Array(view.buffer, view.byteOffset + at, 16).set(page.sha256Prefix);
  view.setUint32(at + 16, page.firstEntry, true);
  view.setUint32(at + 20, page.entryCount, true);
  view.setBigUint64(at + 24, 0n, true);
}

/** Pages tile the PartInstance table in order, 1,024 entries each, last page may be short. */
export function validatePartInstancePages(pages: readonly PartInstancePage[], partInstanceCount: number): void {
  const expected = Math.ceil(partInstanceCount / PART_INSTANCES_PER_PAGE);
  if (pages.length !== expected) throw new RangeError("Vegetation partInstancePage count does not cover the table");
  pages.forEach((page, i) => {
    const first = i * PART_INSTANCES_PER_PAGE;
    const count = Math.min(PART_INSTANCES_PER_PAGE, partInstanceCount - first);
    if (page.firstEntry !== first || page.entryCount !== count) {
      throw new RangeError("Vegetation partInstancePage range is not canonical");
    }
  });
}

export interface PackImport {
  readonly packContentHash: Uint8Array;
  readonly assetCount: number;
}

export function decodePackImport(view: DataView, at: number): PackImport {
  for (let i = 0; i < 3; ++i) requireZero(view.getUint32(at + 36 + i * 4, true), "packImport reserved");
  return Object.freeze({
    packContentHash: new Uint8Array(view.buffer.slice(view.byteOffset + at, view.byteOffset + at + 32)),
    assetCount: view.getUint32(at + 32, true)
  });
}

export function encodePackImport(view: DataView, at: number, entry: PackImport): void {
  if (entry.packContentHash.length !== 32) throw new RangeError("PackImport hash must be 32 bytes");
  new Uint8Array(view.buffer, view.byteOffset + at, 48).fill(0).set(entry.packContentHash);
  view.setUint32(at + 32, entry.assetCount, true);
}

// --- Whole section ----------------------------------------------------------

export interface VegetationSection {
  readonly partInstancePages: readonly PartInstancePage[];
  readonly packImports: readonly PackImport[];
  readonly directory: VegetationDirectory;
  readonly assetToAssembly: Uint32Array;
  readonly assemblies: readonly AssemblyRecord[];
  readonly domains: readonly AssemblyDomain[];
  readonly partInstances: readonly PartInstance[];
  readonly partProxies: readonly PartProxyRecord[];
  readonly impostors: readonly ImpostorDescriptor[];
  readonly frameLocations: Uint32Array;
  readonly atlasPages: readonly AtlasPage[];
  readonly groundTiles: readonly GroundTile[];
  readonly depthGrids: readonly ImpostorDepthGrid[];
}

export interface VegetationSectionLimits {
  readonly assetCount: number;
  readonly materialCount: number;
  readonly groupCount: number;
  readonly atlasBlobBytes: bigint;
}

function decodeTable<T>(
  view: DataView,
  entry: VegetationTableEntry,
  decode: (view: DataView, at: number) => T
): readonly T[] {
  return Object.freeze(Array.from({ length: entry.count }, (_, i) => decode(view, entry.offset + i * entry.stride)));
}

/**
 * Decodes the whole section and checks every cross-table reference, so a writer bug
 * is reported at load instead of surfacing as a GPU fault.
 */
export function decodeVegetationSection(
  bytes: Uint8Array,
  limits: VegetationSectionLimits,
  /** §3.11: the PartInstance blob read from the page data region (count × 64 B). */
  partInstanceBlob?: Uint8Array
): VegetationSection {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const directory = decodeVegetationDirectory(view, bytes.byteLength);
  const partEntry = directory.partInstance;
  const partBytes = partEntry.count * partEntry.stride;
  if (partEntry.count !== 0 && (partInstanceBlob === undefined || partInstanceBlob.byteLength !== partBytes)) {
    throw new RangeError("Vegetation partInstance blob is missing or has the wrong size");
  }
  const partView = partInstanceBlob
    ? new DataView(partInstanceBlob.buffer, partInstanceBlob.byteOffset, partInstanceBlob.byteLength)
    : view;
  const pages = decodeTable(view, directory.partInstancePage, decodePartInstancePage);
  validatePartInstancePages(pages, partEntry.count);
  const imports = decodeTable(view, directory.packImport, decodePackImport);
  const u32Table = (entry: VegetationTableEntry): Uint32Array =>
    Uint32Array.from({ length: entry.count }, (_, i) => view.getUint32(entry.offset + i * 4, true));
  const section: VegetationSection = Object.freeze({
    directory,
    assetToAssembly: u32Table(directory.assetToAssembly),
    assemblies: decodeTable(view, directory.assembly, decodeAssemblyRecord),
    domains: decodeTable(view, directory.assemblyDomain, decodeAssemblyDomain),
    partInstances: Object.freeze(
      Array.from({ length: partEntry.count }, (_, i) => decodePartInstance(partView, (partInstanceBlob ? 0 : partEntry.offset) + i * partEntry.stride))
    ),
    partProxies: decodeTable(view, directory.partProxy, decodePartProxyRecord),
    impostors: decodeTable(view, directory.impostorDescriptor, decodeImpostorDescriptor),
    frameLocations: u32Table(directory.frameLocation),
    atlasPages: decodeTable(view, directory.atlasPage, decodeAtlasPage),
    groundTiles: decodeTable(view, directory.groundTile, decodeGroundTile),
    depthGrids: decodeTable(view, directory.impostorDepthGrid, decodeImpostorDepthGrid),
    partInstancePages: pages,
    packImports: imports
  });
  validateVegetationReferences(section, limits);
  return section;
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new RangeError(`Vegetation section: ${message}`);
}

export function validateVegetationReferences(section: VegetationSection, limits: VegetationSectionLimits): void {
  const { assetToAssembly, assemblies, domains, partInstances, partProxies, impostors } = section;
  check(
    assetToAssembly.length === 0 || assetToAssembly.length === limits.assetCount,
    "AssetToAssembly must have one entry per asset"
  );
  for (const assembly of assetToAssembly) {
    check(assembly === VEGETATION_INVALID_ID || assembly < assemblies.length, "asset maps to a missing assembly");
  }
  // §3.11 asset ordinal space: imported packs' assets (import order), then this pack's assets.
  // AssetToAssembly is indexed by local asset, domain.asset is an ordinal (M2-0-3, V1).
  const importedAssets = section.packImports.reduce((sum, entry) => sum + entry.assetCount, 0);
  const localOf = (asset: number): number => asset - importedAssets;
  let nextDomain = 0;
  assemblies.forEach((assembly, index) => {
    check(assembly.firstDomain === nextDomain && assembly.domainCount > 0, "assembly domains must be contiguous");
    nextDomain += assembly.domainCount;
    check(nextDomain <= domains.length, "assembly domain range exceeds the table");
    check(
      assembly.impostor === VEGETATION_INVALID_ID || assembly.impostor < impostors.length,
      "assembly references a missing impostor"
    );
    check(
      (assembly.flags & ASSEMBLY_FLAGS.scatterPatch) === 0 || assembly.impostor === VEGETATION_INVALID_ID,
      "scatter patches have no impostor (I20)"
    );
    for (let d = assembly.firstDomain; d < assembly.firstDomain + assembly.domainCount; ++d) {
      const local = localOf(domains[d]!.asset);
      check(local >= 0 && local < assetToAssembly.length && assetToAssembly[local] === index, "domain asset does not map back to its assembly");
    }
  });
  // Decision 24: a pack without Assembly records (current cooker output, e.g. cell packs holding only
  // patch domains) carries bare domains; C++ ValidateOegPackV7File accepts that, so TS does too.
  check(assemblies.length === 0 || nextDomain === domains.length, "every domain belongs to exactly one assembly");
  let nextPart = 0;
  for (const domain of domains) {
    // Domain assets are ordinals too (§3.11, decision 24): they must name one of this pack's own assets.
    const ownDomain = localOf(domain.asset);
    check(ownDomain >= 0 && ownDomain < limits.assetCount && domain.material < limits.materialCount, "domain asset or material out of range");
    check(domain.firstPartInstance === nextPart, "domain part instances must be contiguous");
    check(domain.partInstanceCount <= 65536, "domain exceeds the PART_REF ordinal limit");
    nextPart += domain.partInstanceCount;
  }
  check(nextPart === partInstances.length, "every part instance belongs to exactly one domain");
  for (const part of partInstances) {
    check(part.partAsset < importedAssets + limits.assetCount, "part asset out of range");
    const local = localOf(part.partAsset);
    check(local < 0 || assetToAssembly.length === 0 || assetToAssembly[local] === VEGETATION_INVALID_ID, "a part asset cannot be an assembly domain");
    // Decision 24: patch instances carry no PART_PROXY group (INVALID), as the C++ writer emits.
    check(part.proxyGroup === VEGETATION_INVALID_ID || part.proxyGroup < limits.groupCount, "part proxy group out of range");
  }
  for (const proxy of partProxies) {
    check(proxy.group < limits.groupCount && proxy.domainAsset < limits.assetCount, "proxy group or asset out of range");
    check(proxy.partInstance < partInstances.length, "proxy references a missing part instance");
    check(partInstances[proxy.partInstance]!.proxyGroup === proxy.group, "proxy and part instance disagree on the group");
    check(Number.isFinite(proxy.error) && proxy.error >= 0, "proxy error must be finite and non-negative");
  }
  let nextFrame = 0;
  for (const impostor of impostors) {
    check(impostor.firstFrameLocation === nextFrame, "impostor frame locations must be contiguous");
    nextFrame += impostorFrameLocationCount(impostor);
  }
  check(nextFrame === section.frameLocations.length, "frame location count mismatch");
  const baseFrames = impostors.reduce((sum, d) => sum + d.grid * d.grid, 0);
  check(section.depthGrids.length === baseFrames, "one depth grid per base-level frame");
  for (const page of section.atlasPages) {
    check(page.blobOffset + BigInt(page.bytes) <= limits.atlasBlobBytes, "atlas page is outside the atlas blob");
  }
}

// --- Release side tables ----------------------------------------------------

export interface PlantRecord {
  readonly firstInstanceRow: number;
  readonly domainCount: number;
  readonly flags: number;
  readonly assembly: number;
  readonly cell: number;
  readonly seed: number;
  /** RGB8 tint in the low 24 bits, dryness in the top byte. */
  readonly tint: number;
  /** Instance overrides stored as f16; 0 means use the assembly value. */
  readonly lodScale: number;
  readonly cullDistance: number;
}

export function decodePlantRecord(view: DataView, at: number): PlantRecord {
  const flags = view.getUint16(at + 6, true);
  if ((flags & ~3) !== 0) throw new RangeError("Unknown plant flags");
  requireZero(view.getUint32(at + 28, true), "plant reserved word");
  return Object.freeze({
    firstInstanceRow: view.getUint32(at, true),
    domainCount: view.getUint16(at + 4, true),
    flags,
    assembly: view.getUint32(at + 8, true),
    cell: view.getUint32(at + 12, true),
    seed: view.getUint32(at + 16, true),
    tint: view.getUint32(at + 20, true),
    lodScale: decodeFloat16(view.getUint16(at + 24, true)),
    cullDistance: decodeFloat16(view.getUint16(at + 26, true))
  });
}

export function encodePlantRecord(view: DataView, at: number, plant: PlantRecord): void {
  view.setUint32(at, plant.firstInstanceRow, true);
  view.setUint16(at + 4, plant.domainCount, true);
  view.setUint16(at + 6, plant.flags, true);
  view.setUint32(at + 8, plant.assembly, true);
  view.setUint32(at + 12, plant.cell, true);
  view.setUint32(at + 16, plant.seed, true);
  view.setUint32(at + 20, plant.tint, true);
  view.setUint16(at + 24, encodeFloat16(plant.lodScale), true);
  view.setUint16(at + 26, encodeFloat16(plant.cullDistance), true);
  view.setUint32(at + 28, 0, true);
}

export interface CellRecord {
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
  readonly firstPlant: number;
  readonly plantCount: number;
  /** 0 when the cell contains a plant without a draw distance. */
  readonly maxCullDistance: number;
  readonly firstGroundTile: number;
  readonly groundTileCount: number;
}

export function decodeCellRecord(view: DataView, at: number): CellRecord {
  requireZero(view.getUint32(at + 44, true), "cell reserved word");
  return Object.freeze({
    boundsMin: f32(view, at, 3),
    boundsMax: f32(view, at + 12, 3),
    firstPlant: view.getUint32(at + 24, true),
    plantCount: view.getUint32(at + 28, true),
    maxCullDistance: view.getFloat32(at + 32, true),
    firstGroundTile: view.getUint32(at + 36, true),
    groundTileCount: view.getUint32(at + 40, true)
  });
}

export function encodeCellRecord(view: DataView, at: number, cell: CellRecord): void {
  setF32(view, at, cell.boundsMin);
  setF32(view, at + 12, cell.boundsMax);
  view.setUint32(at + 24, cell.firstPlant, true);
  view.setUint32(at + 28, cell.plantCount, true);
  view.setFloat32(at + 32, cell.maxCullDistance, true);
  view.setUint32(at + 36, cell.firstGroundTile, true);
  view.setUint32(at + 40, cell.groundTileCount, true);
  view.setUint32(at + 44, 0, true);
}
