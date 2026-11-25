// GI P2-2: the mesh SDF of one Geometry Product, as the runtime reads it
// (docs/design/eengine-gi-2026-11.md).
//
// Every producer offers the same shape: the validated section (asset records, brick table,
// page directory) plus an async reader of decoded pages. The offline route reads pages from the
// OEGPACK or its Release blobs; the Web route holds the pages its WASM stage produced.

import { decodeAssetBlock, type AssetBlock } from "../AssetBlocks.js";
import type { OegPackV6 } from "../OegPackV6.js";
import type { OegPackV7 } from "../OegPackV7.js";
import {
  MESH_SDF_BRICK_BYTES_V1,
  MESH_SDF_BRICKS_PER_PAGE_V1,
  decodeMeshSdfSectionV1,
  meshSdfPageBricksV1,
  type MeshSdfSectionV1
} from "../MeshSdfFormatV1.js";

export interface GeometryMeshSdfSourceV1 {
  /** Validated against the Product's asset count. */
  readonly section: MeshSdfSectionV1;
  /** Decoded page `page`: bricks [128 page, 128 page + 128), 512 B each, authenticated. */
  readPage(page: number, signal?: AbortSignal): Promise<Uint8Array>;
}

/** Bricks of one page that belong to [first, first + count) of the section brick order. */
export function meshSdfBrickRangePagesV1(first: number, count: number): readonly number[] {
  if (count <= 0) return [];
  const begin = Math.floor(first / MESH_SDF_BRICKS_PER_PAGE_V1);
  const end = Math.floor((first + count - 1) / MESH_SDF_BRICKS_PER_PAGE_V1);
  return Array.from({ length: end - begin + 1 }, (_, index) => begin + index);
}

/** Byte view of brick `brick` inside its decoded page. */
export function meshSdfBrickBytesV1(page: Uint8Array, brick: number): Uint8Array {
  const slot = brick % MESH_SDF_BRICKS_PER_PAGE_V1;
  return page.subarray(slot * MESH_SDF_BRICK_BYTES_V1, (slot + 1) * MESH_SDF_BRICK_BYTES_V1);
}

/** The pack's SDF section (OEGPACK 6, or OEGPACK 7 per decision (28)), or null when the pack has none. */
export function meshSdfSourceFromPackV1(
  pack: Pick<OegPackV6, "meshSdf" | "readMeshSdfPage"> | Pick<OegPackV7, "meshSdf" | "readMeshSdfPage">
): GeometryMeshSdfSourceV1 | null {
  const section = pack.meshSdf;
  if (section === null) return null;
  return Object.freeze({
    section,
    readPage: (page: number, signal?: AbortSignal) => pack.readMeshSdfPage(page, signal)
  });
}

/**
 * Pages already decoded in memory (the Web cooker's stage output). Each page is checked
 * against its directory record (size and SHA-256) on first read.
 */
export function meshSdfSourceFromPagesV1(
  sectionBytes: Uint8Array,
  assetCount: number,
  pages: readonly ArrayBuffer[]
): GeometryMeshSdfSourceV1 {
  const section = decodeMeshSdfSectionV1(
    new DataView(sectionBytes.buffer, sectionBytes.byteOffset, sectionBytes.byteLength),
    assetCount
  );
  if (pages.length !== section.pageCount) throw new Error("mesh SDF page count differs from its section");
  const verified = new Map<number, Promise<Uint8Array>>();
  return Object.freeze({
    section,
    readPage(page: number, signal?: AbortSignal): Promise<Uint8Array> {
      signal?.throwIfAborted();
      if (!Number.isInteger(page) || page < 0 || page >= section.pageCount)
        return Promise.reject(new RangeError(`mesh SDF page ${page} is out of range`));
      let pending = verified.get(page);
      if (!pending) {
        pending = verifyRawPage(section.pages[page]!, pages[page]!, section.brickCount, page);
        verified.set(page, pending);
      }
      return pending;
    }
  });
}

/**
 * Pages held as separately addressed blobs (an asset Release): `readBlob(page)` returns the
 * encoded page bytes, which are decoded and authenticated by the section's block record.
 */
export function meshSdfSourceFromBlobsV1(
  section: MeshSdfSectionV1,
  readBlob: (page: number, block: AssetBlock, signal?: AbortSignal) => Promise<Uint8Array>
): GeometryMeshSdfSourceV1 {
  return Object.freeze({
    section,
    async readPage(page: number, signal?: AbortSignal): Promise<Uint8Array> {
      if (!Number.isInteger(page) || page < 0 || page >= section.pageCount)
        throw new RangeError(`mesh SDF page ${page} is out of range`);
      const block = section.pages[page]!;
      const encoded = await readBlob(page, block, signal);
      const decoded = await decodeAssetBlock(block, encoded);
      if (decoded.byteLength !== meshSdfPageBricksV1(section.brickCount, page) * MESH_SDF_BRICK_BYTES_V1)
        throw new Error(`mesh SDF page ${page} decoded to the wrong size`);
      return decoded;
    }
  });
}

/** Pages already decoded and authenticated by an earlier source (a materialized copy). */
export function meshSdfSourceFromDecodedPagesV1(
  section: MeshSdfSectionV1,
  pages: readonly Uint8Array[]
): GeometryMeshSdfSourceV1 {
  if (pages.length !== section.pageCount) throw new Error("mesh SDF page count differs from its section");
  pages.forEach((bytes, page) => {
    if (bytes.byteLength !== meshSdfPageBricksV1(section.brickCount, page) * MESH_SDF_BRICK_BYTES_V1)
      throw new Error(`mesh SDF page ${page} has the wrong size`);
  });
  return Object.freeze({
    section,
    readPage(page: number, signal?: AbortSignal): Promise<Uint8Array> {
      signal?.throwIfAborted();
      const bytes = pages[page];
      return bytes === undefined
        ? Promise.reject(new RangeError(`mesh SDF page ${page} is out of range`))
        : Promise.resolve(bytes);
    }
  });
}

/** Reads every page of `source` into memory, so the copy outlives the producer. */
export async function materializeMeshSdfSourceV1(
  source: GeometryMeshSdfSourceV1,
  signal?: AbortSignal
): Promise<GeometryMeshSdfSourceV1> {
  const pages: Uint8Array[] = [];
  for (let page = 0; page < source.section.pageCount; page++) pages.push(await source.readPage(page, signal));
  return meshSdfSourceFromDecodedPagesV1(source.section, pages);
}

/** Decoded bytes a source holds once materialized. */
export function meshSdfDecodedBytesV1(section: MeshSdfSectionV1): number {
  return section.brickCount * MESH_SDF_BRICK_BYTES_V1;
}

async function verifyRawPage(
  block: AssetBlock,
  bytes: ArrayBuffer,
  brickCount: number,
  page: number
): Promise<Uint8Array> {
  if (
    block.codec !== 0 ||
    bytes.byteLength !== block.decodedBytes ||
    bytes.byteLength !== meshSdfPageBricksV1(brickCount, page) * MESH_SDF_BRICK_BYTES_V1
  )
    throw new Error(`mesh SDF page ${page} does not match its record`);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
  if (hex !== block.blobId) throw new Error(`mesh SDF page ${page} hash differs from its record`);
  return new Uint8Array(bytes);
}
