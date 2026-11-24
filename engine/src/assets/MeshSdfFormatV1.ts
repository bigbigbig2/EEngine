// Mesh SDF section of an OEGPACK (GI P2-1).
// Contract: docs/design/eengine-gi-p2-sdf-2026-11.md §4.3.
// C++ owner: engine/tools/asset-core/include/eengine_asset/MeshSdfFormat.h (byte layout and validation must match).

import { readAssetBlock, type AssetBlock } from "./AssetBlocks.js";

export const MESH_SDF_MAGIC_V1 = 0x4644534f; // "OSDF"
export const MESH_SDF_VERSION_V1 = 1;
export const MESH_SDF_HEADER_BYTES_V1 = 64;
export const MESH_SDF_MIP_COUNT_V1 = 3;
export const MESH_SDF_BRICK_BRIXELS_V1 = 8;
export const MESH_SDF_BRICK_SPAN_V1 = MESH_SDF_BRICK_BRIXELS_V1 - 1;
export const MESH_SDF_BRICK_BYTES_V1 = MESH_SDF_BRICK_BRIXELS_V1 ** 3;
export const MESH_SDF_BAND_BRIXELS_V1 = 4;
export const MESH_SDF_BRICKS_PER_PAGE_V1 = 128;
export const MESH_SDF_ASSET_RECORD_BYTES_V1 = 64;
export const MESH_SDF_BRICK_RECORD_BYTES_V1 = 8;
export const MESH_SDF_PAGE_RECORD_BYTES_V1 = 64;
/** World-space h of mip 0, stored as f32 in the section header. Each asset stores its own h in asset units. */
export const MESH_SDF_BRIXEL_METRES_V1 = Math.fround(0.1);
export const MESH_SDF_ASSET_BLOCK_KIND = 2;

export const MESH_SDF_ASSET_FLAGS = Object.freeze({
  /** Some MASK triangles were excluded: no usable alpha coverage was supplied for them. */
  maskExcluded: 1 << 0,
  /** BLEND triangles never contribute distance. */
  blendExcluded: 1 << 1,
  /** MASK triangles contribute only where the material's alpha reaches its cutoff. */
  maskCoverage: 1 << 2
});
const KNOWN_ASSET_FLAGS =
  MESH_SDF_ASSET_FLAGS.maskExcluded | MESH_SDF_ASSET_FLAGS.blendExcluded | MESH_SDF_ASSET_FLAGS.maskCoverage;

export interface MeshSdfAssetRecordV1 {
  readonly origin: readonly [number, number, number];
  readonly flags: number;
  /** h of mip 0 in asset units: MESH_SDF_BRIXEL_METRES_V1 / largest instance scale. */
  readonly brixelSize: number;
  readonly firstBrick: readonly [number, number, number];
  readonly brickCount: readonly [number, number, number];
  /** Bricks per axis of each mip. */
  readonly gridBricks: readonly (readonly [number, number, number])[];
}

export interface MeshSdfSectionV1 {
  readonly sectionBytes: number;
  readonly brickCount: number;
  readonly pageCount: number;
  readonly brixelMetres: number;
  readonly assets: readonly MeshSdfAssetRecordV1[];
  /** x, y, z per brick; brick i lives in page i / 128, slot i % 128. */
  readonly brickCoords: Uint16Array;
  readonly brickMips: Uint8Array;
  readonly pages: readonly AssetBlock[];
}

export interface MeshSdfSectionLayoutV1 {
  readonly assetRecordOffset: number;
  readonly brickTableOffset: number;
  readonly pageDirectoryOffset: number;
  readonly sectionBytes: number;
}

export class MeshSdfFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MeshSdfFormatError";
  }
}

const align16 = (value: number) => (value + 15) & ~15;

export function meshSdfPageCountV1(brickCount: number): number {
  return Math.ceil(brickCount / MESH_SDF_BRICKS_PER_PAGE_V1);
}

export function meshSdfPageBricksV1(brickCount: number, page: number): number {
  return Math.min(MESH_SDF_BRICKS_PER_PAGE_V1, brickCount - page * MESH_SDF_BRICKS_PER_PAGE_V1);
}

export function meshSdfMipBrixelMetresV1(brixelMetres: number, mip: number): number {
  return Math.fround(brixelMetres * 2 ** mip);
}

export function meshSdfSectionLayoutV1(assetCount: number, brickCount: number): MeshSdfSectionLayoutV1 {
  const assetRecordOffset = MESH_SDF_HEADER_BYTES_V1;
  const brickTableOffset = align16(assetRecordOffset + assetCount * MESH_SDF_ASSET_RECORD_BYTES_V1);
  const pageDirectoryOffset = align16(brickTableOffset + brickCount * MESH_SDF_BRICK_RECORD_BYTES_V1);
  const sectionBytes = pageDirectoryOffset + meshSdfPageCountV1(brickCount) * MESH_SDF_PAGE_RECORD_BYTES_V1;
  return { assetRecordOffset, brickTableOffset, pageDirectoryOffset, sectionBytes };
}

/**
 * Parses and validates a section with the same rules as ValidateMeshSdfSectionV1 (C++), plus the page records.
 * `view` covers exactly the section bytes.
 */
export function decodeMeshSdfSectionV1(view: DataView, packAssetCount: number): MeshSdfSectionV1 {
  const size = view.byteLength;
  if (size < MESH_SDF_HEADER_BYTES_V1) throw new MeshSdfFormatError("mesh SDF section extent is invalid");
  const u32 = (at: number) => view.getUint32(at, true);
  const brickCount = u32(20);
  const pageCount = u32(24);
  const brixelMetres = view.getFloat32(32, true);
  if (
    u32(0) !== MESH_SDF_MAGIC_V1 ||
    u32(4) !== MESH_SDF_VERSION_V1 ||
    u32(8) !== MESH_SDF_HEADER_BYTES_V1 ||
    u32(12) !== size ||
    u32(16) !== packAssetCount ||
    u32(28) !== MESH_SDF_BRICKS_PER_PAGE_V1 ||
    brixelMetres !== MESH_SDF_BRIXEL_METRES_V1 ||
    u32(36) !== MESH_SDF_MIP_COUNT_V1 ||
    u32(40) !== MESH_SDF_BRICK_BRIXELS_V1 ||
    u32(44) !== MESH_SDF_BAND_BRIXELS_V1 ||
    u32(60) !== 0 ||
    pageCount !== meshSdfPageCountV1(brickCount)
  )
    throw new MeshSdfFormatError("mesh SDF section header is invalid");
  const layout = meshSdfSectionLayoutV1(packAssetCount, brickCount);
  if (
    layout.sectionBytes !== size ||
    layout.assetRecordOffset !== u32(48) ||
    layout.brickTableOffset !== u32(52) ||
    layout.pageDirectoryOffset !== u32(56)
  )
    throw new MeshSdfFormatError("mesh SDF section layout is noncanonical");
  const bytes = new Uint8Array(view.buffer, view.byteOffset, size);
  const assetsEnd = layout.assetRecordOffset + packAssetCount * MESH_SDF_ASSET_RECORD_BYTES_V1;
  const bricksEnd = layout.brickTableOffset + brickCount * MESH_SDF_BRICK_RECORD_BYTES_V1;
  if (
    bytes.subarray(assetsEnd, layout.brickTableOffset).some((value) => value !== 0) ||
    bytes.subarray(bricksEnd, layout.pageDirectoryOffset).some((value) => value !== 0)
  )
    throw new MeshSdfFormatError("mesh SDF section padding is nonzero");

  const brickCoords = new Uint16Array(brickCount * 3);
  const brickMips = new Uint8Array(brickCount);
  for (let brick = 0; brick < brickCount; brick++) {
    const at = layout.brickTableOffset + brick * MESH_SDF_BRICK_RECORD_BYTES_V1;
    brickCoords[brick * 3] = view.getUint16(at, true);
    brickCoords[brick * 3 + 1] = view.getUint16(at + 2, true);
    brickCoords[brick * 3 + 2] = view.getUint16(at + 4, true);
    brickMips[brick] = view.getUint8(at + 6);
    if (view.getUint8(at + 7) !== 0) throw new MeshSdfFormatError("mesh SDF brick record is invalid");
  }

  let running = 0;
  const assets: MeshSdfAssetRecordV1[] = [];
  for (let asset = 0; asset < packAssetCount; asset++) {
    const at = layout.assetRecordOffset + asset * MESH_SDF_ASSET_RECORD_BYTES_V1;
    const origin = [0, 4, 8].map((offset) => view.getFloat32(at + offset, true)) as [number, number, number];
    const flags = u32(at + 12);
    const brixelSize = view.getFloat32(at + 60, true);
    if (
      (flags & ~KNOWN_ASSET_FLAGS) !== 0 ||
      !origin.every(Number.isFinite) ||
      view.getUint16(at + 58, true) !== 0 ||
      !(brixelSize > 0) ||
      !Number.isFinite(brixelSize)
    )
      throw new MeshSdfFormatError("mesh SDF asset record is invalid");
    const firstBrick: number[] = [];
    const counts: number[] = [];
    const gridBricks: [number, number, number][] = [];
    for (let mip = 0; mip < MESH_SDF_MIP_COUNT_V1; mip++) {
      const first = u32(at + 16 + mip * 4);
      const count = u32(at + 28 + mip * 4);
      const dims = [0, 1, 2].map((axis) => view.getUint16(at + 40 + mip * 6 + axis * 2, true)) as [number, number, number];
      if (first !== running || (count !== 0 && dims.some((value) => value === 0)) || running + count > brickCount)
        throw new MeshSdfFormatError("mesh SDF asset brick range is invalid");
      let previousKey = -1;
      for (let local = 0; local < count; local++) {
        const brick = running + local;
        const x = brickCoords[brick * 3]!;
        const y = brickCoords[brick * 3 + 1]!;
        const z = brickCoords[brick * 3 + 2]!;
        if (brickMips[brick] !== mip || x >= dims[0] || y >= dims[1] || z >= dims[2])
          throw new MeshSdfFormatError("mesh SDF brick record is invalid");
        const key = (z * dims[1] + y) * dims[0] + x;
        if (key <= previousKey) throw new MeshSdfFormatError("mesh SDF bricks are not strictly ordered");
        previousKey = key;
      }
      firstBrick.push(first);
      counts.push(count);
      gridBricks.push(dims);
      running += count;
    }
    assets.push(
      Object.freeze({
        origin: Object.freeze(origin),
        flags,
        brixelSize,
        firstBrick: Object.freeze(firstBrick) as unknown as [number, number, number],
        brickCount: Object.freeze(counts) as unknown as [number, number, number],
        gridBricks: Object.freeze(gridBricks.map((dims) => Object.freeze(dims)))
      })
    );
  }
  if (running !== brickCount) throw new MeshSdfFormatError("mesh SDF bricks are not owned by exactly one asset");

  const pages = Array.from({ length: pageCount }, (_, page) => {
    const block = readAssetBlock(view, layout.pageDirectoryOffset + page * MESH_SDF_PAGE_RECORD_BYTES_V1);
    if (
      block.kind !== MESH_SDF_ASSET_BLOCK_KIND ||
      block.logicalId !== page ||
      block.decodedBytes !== meshSdfPageBricksV1(brickCount, page) * MESH_SDF_BRICK_BYTES_V1
    )
      throw new MeshSdfFormatError("mesh SDF page record is invalid");
    return block;
  });

  return Object.freeze({
    sectionBytes: size,
    brickCount,
    pageCount,
    brixelMetres,
    assets: Object.freeze(assets),
    brickCoords,
    brickMips,
    pages: Object.freeze(pages)
  });
}
