import { decodeVertexFormatV4, geometryVertexPayloadBytes } from "./GeometryAbiV4.js";
import { RangeIoTransport } from "./RangeIoTransport.js";
import { readAssetBlock, decodeAssetBlock, type AssetBlock } from "./AssetBlocks.js";
import {
  OEGPACK_V4_ASSET_STRIDE,
  OEGPACK_V4_GROUP_DIRECTORY_STRIDE,
  OEGPACK_V4_GROUP_HEADER_BYTES,
  OEGPACK_V4_HEADER_BYTES,
  OEGPACK_V4_HIERARCHY_STRIDE,
  OEGPACK_V4_INVALID_ID,
  OEGPACK_V4_MESHLET_HEADER_BYTES,
  OEGPACK_V4_PAGE_BYTES,
  OEGPACK_V4_PAGE_SHIFT,
  OEGPACK_V4_VERTEX_FORMAT_STRIDE,
  decodeHierarchyNodeV4,
  decodeGroupHeaderV4,
  decodeMeshletHeaderV4,
  hierarchyNodeChildCountV4,
  hierarchyNodeChildStartV4,
  hierarchyNodeGroupIdV4,
  hierarchyNodeIsGroupV4,
  type GeometryAssetRecordV4,
  type GeometryGroupDirectoryV4,
  type GeometryHierarchyNodeV4,
  type GeometryPageDirectoryV4,
  type VertexFormatRecordV4
} from "./GeometryAbiV4.js";
import { loadAssetBatch } from "./AssetLoadBatch.js";
import type { GeometryPageReadPurpose } from "./geometry-product/GeometryProductV1.js";
import { decodeMeshSdfSectionV1, type MeshSdfSectionV1 } from "./MeshSdfFormatV1.js";

const MAGIC = new Uint8Array([79, 69, 71, 80, 65, 67, 75, 0]);
const DEFAULT_COALESCED_MAX_BLOCK_BYTES = 16 * 1024 * 1024;
const DEFAULT_COALESCED_MAX_GAP_BYTES = 64n * 1024n;
const DEFAULT_COALESCED_CONCURRENCY = 4;

export class OegPackV6Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OegPackV6Error";
  }
}

export interface RangeReadablePackV6 {
  read(byteOffset: bigint, byteLength: number, signal?: AbortSignal): Promise<ArrayBuffer>;
}

export class MemoryRangeReadablePackV6 implements RangeReadablePackV6 {
  readonly #bytes: Uint8Array;
  constructor(bytes: ArrayBuffer | Uint8Array) {
    this.#bytes =
      bytes instanceof Uint8Array
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
  }
  async read(byteOffset: bigint, byteLength: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    signal?.throwIfAborted();
    const offset = safeNumber(byteOffset, "memory range offset");
    if (!Number.isInteger(byteLength) || byteLength < 0 || offset + byteLength > this.#bytes.byteLength) {
      throw new OegPackV6Error("memory range is outside pack bounds");
    }
    return this.#bytes.slice(offset, offset + byteLength).buffer;
  }
}

/**
 * Browser fetch priority for one range read at engine urgency 0..2. fetch()
 * already defaults to High in Chrome, so urgency 0 stays "high" and everything
 * else is marked "low": over HTTP/1.1 the six connections per origin are the
 * transport bound, and Chrome hands a freed connection to the highest-priority
 * pending request.
 */
export function rangeFetchPriority(urgency: 0 | 1 | 2): RequestPriority {
  return urgency === 0 ? "high" : "low";
}

export class HttpRangeReadablePackV6 implements RangeReadablePackV6 {
  constructor(
    readonly url: string,
    readonly init: Omit<RequestInit, "headers"> = {}
  ) {}
  async read(
    byteOffset: bigint,
    byteLength: number,
    signal?: AbortSignal,
    fetchPriority?: RequestPriority
  ): Promise<ArrayBuffer> {
    if (!Number.isInteger(byteLength) || byteLength <= 0)
      throw new OegPackV6Error("HTTP range length must be positive");
    const init: Omit<RequestInit, "headers"> = fetchPriority ? { ...this.init, priority: fetchPriority } : this.init;
    // In a page, fetch and drain the body on an IO Worker (same contract).
    const transport = RangeIoTransport.shared();
    if (transport && RangeIoTransport.forwardable(init)) {
      return transport.read(
        this.url,
        init,
        byteOffset,
        byteLength,
        signal ?? this.init.signal,
        (message) => new OegPackV6Error(message)
      );
    }
    const end = byteOffset + BigInt(byteLength) - 1n;
    const response = await fetch(this.url, {
      ...init,
      signal: signal ?? this.init.signal,
      headers: { Range: `bytes=${byteOffset}-${end}`, "Accept-Encoding": "identity" }
    });
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new OegPackV6Error(`server did not honor byte range (${response.status})`);
    }
    const contentRange = response.headers.get("content-range");
    const expectedRange = `bytes ${byteOffset}-${end}/`;
    if (!contentRange?.startsWith(expectedRange) || !/^bytes \d+-\d+\/(?:\d+|\*)$/u.test(contentRange)) {
      await response.body?.cancel();
      throw new OegPackV6Error("HTTP Content-Range does not match the requested byte interval");
    }
    const encoding = response.headers.get("content-encoding");
    if (encoding && encoding !== "identity") {
      await response.body?.cancel();
      throw new OegPackV6Error(`oegpack range used forbidden Content-Encoding '${encoding}'`);
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) !== byteLength) {
      await response.body?.cancel();
      throw new OegPackV6Error("HTTP range response length mismatch");
    }
    const reader = response.body?.getReader();
    if (!reader) {
      throw new OegPackV6Error("HTTP range response has no body");
    }
    const bytes = new Uint8Array(byteLength);
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        if (size + chunk.value.byteLength > byteLength) {
          throw new OegPackV6Error("HTTP range response exceeded its reserved byte domain");
        }
        bytes.set(chunk.value, size);
        size += chunk.value.byteLength;
      }
      if (size !== byteLength) {
        throw new OegPackV6Error("HTTP range response length mismatch");
      }
      return bytes.buffer;
    } finally {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  }
}

export interface OegPackHeaderV5 {
  readonly formatMajor: 6;
  readonly productId: string;
  readonly formatMinor: 0;
  readonly pageShift: 18;
  readonly pageBytes: 262144;
  readonly flags: number;
  readonly defaultCodec: number;
  readonly assetCount: number;
  readonly rootNodeIndexCount: number;
  readonly hierarchyNodeCount: number;
  readonly groupCount: number;
  readonly pageCount: number;
  readonly vertexFormatCount: number;
  readonly bootstrapPageCount: number;
  readonly assetDirectoryOffset: bigint;
  readonly rootNodeIndexOffset: bigint;
  readonly hierarchyOffset: bigint;
  readonly groupDirectoryOffset: bigint;
  readonly pageDirectoryOffset: bigint;
  readonly vertexFormatOffset: bigint;
  readonly bootstrapPageOffset: bigint;
  readonly pageBlobOffset: bigint;
  readonly fileBytes: bigint;
  readonly recipeHash: string;
  readonly packContentHash: string;
  readonly queryIndexOffset: bigint;
  readonly queryIndexBytes: bigint;
  readonly controlIndexOffset: bigint;
  readonly controlIndexBytes: bigint;
  /** Mesh SDF section in metadata (header bytes 272 / 280); both 0 = no section. */
  readonly sdfSectionOffset: bigint;
  readonly sdfSectionBytes: bigint;
}

export interface OegPackOpenOptionsV5 {
  readonly signal?: AbortSignal;
  /**
   * When false, skips redundant whole-page SHA-256 digest computation after
   * compressed CRC32 and 256 KiB structural validation succeed. Defaults to true.
   */
  readonly verifyPageSha256?: boolean;
}

export interface OegPackV6 {
  readonly source: RangeReadablePackV6;
  readonly header: OegPackHeaderV5;
  readonly assets: readonly GeometryAssetRecordV4[];
  readonly rootNodeIndices: Uint32Array;
  readonly hierarchy: readonly GeometryHierarchyNodeV4[];
  readonly hierarchyBytes: Uint8Array;
  readonly groups: readonly GeometryGroupDirectoryV4[];
  readonly pages: readonly OegPackPageV5[];
  readonly vertexFormats: readonly VertexFormatRecordV4[];
  readonly bootstrapPageIds: Uint32Array;
  readonly queryIndex: Uint8Array;
  readonly controlIndex: Uint8Array;
  /** GI P2 mesh SDF directory; null for packs cooked before the section existed. */
  readonly meshSdf: MeshSdfSectionV1 | null;
  /** Decoded bricks of one mesh SDF page (MESH_SDF_BRICK_BYTES_V1 each, page i holds bricks 128 i ...). */
  readMeshSdfPage(pageId: number, signal?: AbortSignal): Promise<Uint8Array>;
  readPage(
    pageId: number,
    signal?: AbortSignal,
    purpose?: GeometryPageReadPurpose
  ): Promise<OegPackDecodedPageV5>;
  readPages?(
    pageIds: ArrayLike<number>,
    signal?: AbortSignal,
    purpose?: GeometryPageReadPurpose
  ): Promise<readonly OegPackDecodedPageV5[]>;
}

/** Decoded page plus the whole-page digest. The digest is an integrity probe for this transport,
 *  not the page identity carried by the page directory (which rolls up Group payloads). */
export interface OegPackPageV5 extends GeometryPageDirectoryV4 {
  readonly geometry: AssetBlock;
  readonly query: AssetBlock;
}

export interface OegPackDecodedPageV5 {
  readonly queryBytes?: ArrayBuffer;
  readonly bytes: Uint8Array;
  readonly integrity: "decoded-sha256" | "encoded-crc32";
  /** Absent under the explicit encoded-CRC32 policy; never a Page identity. */
  readonly decodedPageHash128?: string;
  /** Diagnostic wall time of this decode: block identity + codec, validation, decoded hash. */
  readonly phaseMs?: { readonly block: number; readonly validate: number; readonly hash: number };
}

export async function openOegPackV6(
  source: RangeReadablePackV6,
  options: OegPackOpenOptionsV5 = {}
): Promise<OegPackV6> {
  const verifyPageSha256 = options.verifyPageSha256 !== false;
  const headerBytes = new Uint8Array(await source.read(0n, OEGPACK_V4_HEADER_BYTES, options.signal));
  const header = parseHeader(headerBytes);
  const metadataBytesLength = safeNumber(header.pageBlobOffset, "metadata byte length");
  if (metadataBytesLength < OEGPACK_V4_HEADER_BYTES || metadataBytesLength > 64 * 1024 ** 2)
    throw new OegPackV6Error("metadata ends before fixed header");
  const metadata = new Uint8Array(metadataBytesLength);
  metadata.set(headerBytes);
  if (metadata.byteLength > OEGPACK_V4_HEADER_BYTES) {
    metadata.set(new Uint8Array(await source.read(BigInt(OEGPACK_V4_HEADER_BYTES), metadata.byteLength - OEGPACK_V4_HEADER_BYTES, options.signal)), OEGPACK_V4_HEADER_BYTES);
  }
  const expectedHash = header.packContentHash;
  metadata.fill(0, 176, 208);
  if ((await sha256Hex(metadata)) !== expectedHash) throw new OegPackV6Error("pack content hash mismatch");
  const view = new DataView(metadata.buffer);
  validateTableRanges(header, metadata.byteLength);
  const assets = Object.freeze(
    Array.from({ length: header.assetCount }, (_, index) =>
      parseAsset(view, offset(header.assetDirectoryOffset) + index * OEGPACK_V4_ASSET_STRIDE)
    )
  );
  const rootNodeIndices = readU32Table(view, header.rootNodeIndexOffset, header.rootNodeIndexCount);
  const hierarchyOffset = offset(header.hierarchyOffset);
  const hierarchy = Object.freeze(
    Array.from({ length: header.hierarchyNodeCount }, (_, index) =>
      decodeHierarchyNodeV4(view, hierarchyOffset + index * OEGPACK_V4_HIERARCHY_STRIDE)
    )
  );
  const hierarchyBytes = metadata.slice(
    hierarchyOffset,
    hierarchyOffset + header.hierarchyNodeCount * OEGPACK_V4_HIERARCHY_STRIDE
  );
  const groups = Object.freeze(
    Array.from({ length: header.groupCount }, (_, index) =>
      decodeGroupDirectoryV4(
        view,
        offset(header.groupDirectoryOffset) + index * OEGPACK_V4_GROUP_DIRECTORY_STRIDE
      )
    )
  );
  const blockOffset = (offset(header.controlIndexOffset + header.controlIndexBytes) + 15) & ~15;
  if (blockOffset + header.pageCount * 128 > metadata.length)
    throw new Error("Asset block directory escapes metadata");
  let blockEnd = header.pageBlobOffset;
  const pages = Object.freeze(
    Array.from({ length: header.pageCount }, (_, pageId): OegPackPageV5 => {
      const at = offset(header.pageDirectoryOffset) + pageId * 32;
      const geometry = readAssetBlock(view, blockOffset + pageId * 128);
      const query = readAssetBlock(view, blockOffset + pageId * 128 + 64);
      for (const [block, kind] of [
        [geometry, 0],
        [query, 1]
      ] as const) {
        if (
          block.kind !== kind ||
          block.logicalId !== pageId ||
          block.offset !== blockEnd ||
          block.offset + BigInt(block.encodedBytes) > header.fileBytes
        )
          throw new Error("Noncanonical asset block coverage");
        blockEnd += BigInt(block.encodedBytes);
      }
      const decodedBytes = view.getUint32(at + 24, true);
      if (geometry.decodedBytes !== decodedBytes)
        throw new Error("Geometry block differs from its page prefix");
      return Object.freeze({
        geometry,
        query,
        compressedFileOffset: geometry.offset,
        compressedBytes: geometry.encodedBytes,
        decodedBytes,
        firstGroup: view.getUint32(at + 16, true),
        groupCount: view.getUint32(at + 20, true),
        codec: geometry.codec,
        flags: view.getUint32(at + 28, true),
        compressedChecksum: geometry.checksum,
        decodedContentHash128: hex(metadata.subarray(at, at + 16))
      });
    })
  );
  const blockDirectoryEnd = blockOffset + header.pageCount * 128;
  let metadataEnd = blockDirectoryEnd;
  let meshSdf: MeshSdfSectionV1 | null = null;
  if (header.sdfSectionBytes !== 0n) {
    const sdfOffset = offset(header.sdfSectionOffset);
    const sdfBytes = safeNumber(header.sdfSectionBytes, "mesh SDF section bytes");
    if (sdfOffset !== ((blockDirectoryEnd + 15) & ~15) || sdfOffset + sdfBytes > metadata.length)
      throw new OegPackV6Error("mesh SDF section does not follow the block directory");
    meshSdf = decodeMeshSdfSectionV1(new DataView(metadata.buffer, metadata.byteOffset + sdfOffset, sdfBytes), header.assetCount);
    for (const block of meshSdf.pages) {
      if (block.offset !== blockEnd || block.offset + BigInt(block.encodedBytes) > header.fileBytes)
        throw new Error("Noncanonical mesh SDF block coverage");
      blockEnd += BigInt(block.encodedBytes);
    }
    metadataEnd = sdfOffset + sdfBytes;
  }
  if (BigInt((metadataEnd + 255) & ~255) !== header.pageBlobOffset)
    throw new OegPackV6Error("noncanonical metadata extent");
  if (blockEnd !== header.fileBytes) throw new Error("Unindexed asset payload bytes");
  const vertexFormats = Object.freeze(
    Array.from({ length: header.vertexFormatCount }, (_, index) =>
      parseVertexFormat(view, offset(header.vertexFormatOffset) + index * OEGPACK_V4_VERTEX_FORMAT_STRIDE)
    )
  );
  const bootstrapPageIds = readU32Table(view, header.bootstrapPageOffset, header.bootstrapPageCount);
  const queryIndex = metadata.slice(
    offset(header.queryIndexOffset),
    offset(header.queryIndexOffset + header.queryIndexBytes)
  );
  const controlIndex = metadata.slice(offset(header.controlIndexOffset), offset(header.controlIndexOffset + header.controlIndexBytes));
  validateMetadata(
    header,
    assets,
    rootNodeIndices,
    hierarchy,
    groups,
    pages,
    vertexFormats,
    bootstrapPageIds
  );

  const ranges = [
    [header.assetDirectoryOffset, header.assetCount * 128],
    [header.rootNodeIndexOffset, header.rootNodeIndexCount * 4],
    [header.hierarchyOffset, header.hierarchyNodeCount * 48],
    [header.groupDirectoryOffset, header.groupCount * 16],
    [header.pageDirectoryOffset, header.pageCount * 32],
    [header.bootstrapPageOffset, header.bootstrapPageCount * 4],
    [header.vertexFormatOffset, header.vertexFormatCount * 16],
    [header.queryIndexOffset, Number(header.queryIndexBytes)],
    [header.controlIndexOffset, Number(header.controlIndexBytes)]
  ] as const;
  const parts: Uint8Array[] = [
    new TextEncoder().encode("EENGINE-GEOMETRY-PRODUCT-V5"),
    fromHex(header.recipeHash)
  ];
  for (let i = 0; i < ranges.length; i++) {
    const [start, length] = ranges[i]!;
    const record = new Uint8Array(12),
      words = new DataView(record.buffer);
    words.setUint32(0, i, true);
    words.setBigUint64(4, BigInt(length), true);
    const payload = metadata.subarray(offset(start), offset(start) + length);
    parts.push(record, new Uint8Array(await crypto.subtle.digest("SHA-256", payload)));
  }
  const identity = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let cursor = 0;
  for (const part of parts) {
    identity.set(part, cursor);
    cursor += part.length;
  }
  if ((await sha256Hex(identity)) !== header.productId) throw new Error("Geometry Product identity mismatch");
  const readPage = async (
    pageId: number,
    signal?: AbortSignal,
    purpose: GeometryPageReadPurpose = "query"
  ): Promise<OegPackDecodedPageV5> => {
    assertIndex(pageId, pages.length, "pageId");
    const page = pages[pageId]!;
    const encoded = new Uint8Array(
      await source.read(
        page.geometry.offset,
        page.geometry.encodedBytes + (purpose === "query" ? page.query.encodedBytes : 0),
        signal
      )
    );
    return decodeOegPackPageV5(
      pageId,
      encoded.subarray(0, page.geometry.encodedBytes),
      purpose === "query" ? encoded.subarray(page.geometry.encodedBytes) : undefined,
      page,
      groups,
      vertexFormats,
      verifyPageSha256
    );
  };
  return Object.freeze({
    source,
    header,
    assets,
    rootNodeIndices,
    hierarchy,
    hierarchyBytes,
    groups,
    pages,
    vertexFormats,
    bootstrapPageIds,
    queryIndex,
    controlIndex,
    meshSdf,
    async readMeshSdfPage(pageId: number, signal?: AbortSignal): Promise<Uint8Array> {
      if (meshSdf === null) throw new OegPackV6Error("pack has no mesh SDF section");
      assertIndex(pageId, meshSdf.pages.length, "mesh SDF page");
      const block = meshSdf.pages[pageId]!;
      const encoded = new Uint8Array(await source.read(block.offset, block.encodedBytes, signal));
      return decodeAssetBlock(block, encoded);
    },
    readPage,
    async readPages(
      pageIds: ArrayLike<number>,
      signal?: AbortSignal,
      purpose: GeometryPageReadPurpose = "query"
    ): Promise<readonly OegPackDecodedPageV5[]> {
      if (pageIds.length > 64) throw new RangeError("OEGPACK batch exceeds 64 complete G/Q pairs");
      const ids = [...new Set(Array.from(pageIds))];
      for (const id of ids) assertIndex(id, pages.length, "pageId");
      ids.sort((a, b) => (pages[a]!.geometry.offset < pages[b]!.geometry.offset ? -1 : 1));
      const blocks: { offset: bigint; bytes: number; ids: number[] }[] = [];
      for (const id of ids) {
        const page = pages[id]!,
          last = blocks.at(-1);
        const end =
          purpose === "query"
            ? page.query.offset + BigInt(page.query.encodedBytes)
            : page.geometry.offset + BigInt(page.geometry.encodedBytes);
        if (
          last &&
          page.geometry.offset <=
            last.offset + BigInt(last.bytes) + (purpose === "query" ? DEFAULT_COALESCED_MAX_GAP_BYTES : 0n) &&
          end - last.offset <= BigInt(DEFAULT_COALESCED_MAX_BLOCK_BYTES)
        ) {
          last.bytes = Number(end - last.offset);
          last.ids.push(id);
        } else {
          blocks.push({ offset: page.geometry.offset, bytes: Number(end - page.geometry.offset), ids: [id] });
        }
      }
      const result = new Map<number, OegPackDecodedPageV5>();
      await loadAssetBatch(
        blocks,
        DEFAULT_COALESCED_CONCURRENCY,
        signal ?? new AbortController().signal,
        async (block, _index, batchSignal) => {
          const bytes = new Uint8Array(await source.read(block.offset, block.bytes, batchSignal));
          for (const id of block.ids) {
            const page = pages[id]!,
              at = Number(page.geometry.offset - block.offset);
            result.set(
              id,
              await decodeOegPackPageV5(
                id,
                bytes.subarray(at, at + page.geometry.encodedBytes),
                purpose === "query"
                  ? bytes.subarray(
                      at + page.geometry.encodedBytes,
                      at + page.geometry.encodedBytes + page.query.encodedBytes
                    )
                  : undefined,
                page,
                groups,
                vertexFormats,
                verifyPageSha256
              )
            );
          }
        }
      );
      return Object.freeze(Array.from(pageIds, (id) => result.get(id)!));
    }
  });
}

/** Shared CPU kernel for custom sources and Dedicated Worker cooked preparation. */
export async function decodeOegPackPageV5(
  pageId: number,
  encoded: Uint8Array,
  encodedQuery: Uint8Array | undefined,
  page: OegPackPageV5,
  groups: readonly GeometryGroupDirectoryV4[],
  formats: readonly VertexFormatRecordV4[],
  verifyPageSha256: boolean
): Promise<OegPackDecodedPageV5> {
  const t0 = performance.now();
  const decoded = await decodeAssetBlock(page.geometry, encoded);
  const query = encodedQuery === undefined ? undefined : await decodeAssetBlock(page.query, encodedQuery);
  const t1 = performance.now();
  validateDecodedPage(pageId, decoded, page, groups, formats);
  const t2 = performance.now();
  const decodedPageHash128 = verifyPageSha256 ? await sha256Hex(decoded) : undefined;
  return {
    bytes: decoded,
    queryBytes: query?.buffer as ArrayBuffer | undefined,
    decodedPageHash128,
    integrity: verifyPageSha256 ? "decoded-sha256" : "encoded-crc32",
    phaseMs: { block: t1 - t0, validate: t2 - t1, hash: performance.now() - t2 }
  };
}

function parseHeader(bytes: Uint8Array): OegPackHeaderV5 {
  if (bytes.byteLength !== OEGPACK_V4_HEADER_BYTES || !MAGIC.every((value, index) => bytes[index] === value))
    throw new OegPackV6Error("invalid OEGPACK V4 magic/header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at: number) => view.getUint32(at, true);
  const u64 = (at: number) => view.getBigUint64(at, true);
  if (u32(8) !== 6 || u32(12) !== 0) {
    throw new OegPackV6Error("geometry requires OEGPACK V6.0; recook source");
  }
  if (u32(16) !== 0x01020304 || u32(20) !== OEGPACK_V4_HEADER_BYTES)
    throw new OegPackV6Error("invalid endian/header size marker");
  if ((u64(272) === 0n) !== (u64(280) === 0n) || u64(280) >= 0xffffffffn)
    throw new OegPackV6Error("mesh SDF section range is noncanonical");
  if (u32(24) !== OEGPACK_V4_PAGE_SHIFT || u32(28) !== OEGPACK_V4_PAGE_BYTES)
    throw new OegPackV6Error("V4 page size must be 256 KiB");
  if (u32(32) !== 0 || u32(36) !== 1 || u32(68) !== 0)
    throw new OegPackV6Error("V4 header flags/default codec/reserved bytes are invalid");
  return Object.freeze({
    formatMajor: 6,
    formatMinor: 0,
    pageShift: 18,
    pageBytes: 262144,
    flags: u32(32),
    defaultCodec: u32(36),
    assetCount: u32(40),
    rootNodeIndexCount: u32(44),
    hierarchyNodeCount: u32(48),
    groupCount: u32(52),
    pageCount: u32(56),
    vertexFormatCount: u32(60),
    bootstrapPageCount: u32(64),
    assetDirectoryOffset: u64(72),
    rootNodeIndexOffset: u64(80),
    hierarchyOffset: u64(88),
    groupDirectoryOffset: u64(96),
    pageDirectoryOffset: u64(104),
    vertexFormatOffset: u64(112),
    bootstrapPageOffset: u64(120),
    pageBlobOffset: u64(128),
    fileBytes: u64(136),
    recipeHash: hex(bytes.subarray(144, 176)),
    packContentHash: hex(bytes.subarray(176, 208)),
    productId: hex(bytes.subarray(224, 256)),
    queryIndexOffset: u64(208),
    queryIndexBytes: u64(216),
    controlIndexOffset: u64(256),
    controlIndexBytes: u64(264),
    sdfSectionOffset: u64(272),
    sdfSectionBytes: u64(280)
  });
}

function parseAsset(view: DataView, at: number): GeometryAssetRecordV4 {
  const f = (offset: number, count: number) =>
    Object.freeze(Array.from({ length: count }, (_, i) => view.getFloat32(at + offset + i * 4, true)));
  const u = (offset: number) => view.getUint32(at + offset, true);
  if (u(116) !== 0 || u(120) !== 0 || u(124) !== 0)
    throw new OegPackV6Error("asset flags/reserved fields are invalid");
  return Object.freeze({
    assetId: hex(new Uint8Array(view.buffer, view.byteOffset + at, 32)),
    boundsSphere: f(32, 4) as [number, number, number, number],
    boundsMin: f(48, 3) as [number, number, number],
    boundsMax: f(60, 3) as [number, number, number],
    rootNodeBegin: u(72),
    rootNodeCount: u(76),
    hierarchyBegin: u(80),
    hierarchyCount: u(84),
    groupBegin: u(88),
    groupCount: u(92),
    bootstrapPageBegin: u(96),
    bootstrapPageCount: u(100),
    sourceTriangleCount: u(104),
    leafMeshletCount: u(108),
    totalMeshletCount: u(112),
    flags: u(116)
  });
}

export function decodeGroupDirectoryV4(view: DataView, at: number): GeometryGroupDirectoryV4 {
  return Object.freeze({
    pageId: view.getUint32(at, true),
    offsetInDecodedPage: view.getUint32(at + 4, true),
    payloadBytes: view.getUint32(at + 8, true),
    flags: view.getUint32(at + 12, true)
  });
}

function parseVertexFormat(view: DataView, at: number): VertexFormatRecordV4 {
  return decodeVertexFormatV4(view, at);
}

function validateTableRanges(header: OegPackHeaderV5, metadataBytes: number): void {
  const tables: readonly [bigint, bigint, string][] = [
    [header.assetDirectoryOffset, BigInt(header.assetCount * OEGPACK_V4_ASSET_STRIDE), "asset"],
    [header.rootNodeIndexOffset, BigInt(header.rootNodeIndexCount * 4), "root"],
    [header.hierarchyOffset, BigInt(header.hierarchyNodeCount * OEGPACK_V4_HIERARCHY_STRIDE), "hierarchy"],
    [header.groupDirectoryOffset, BigInt(header.groupCount * OEGPACK_V4_GROUP_DIRECTORY_STRIDE), "group"],
    [header.pageDirectoryOffset, BigInt(header.pageCount * 32), "page"],
    [header.bootstrapPageOffset, BigInt(header.bootstrapPageCount * 4), "bootstrap"],
    [
      header.vertexFormatOffset,
      BigInt(header.vertexFormatCount * OEGPACK_V4_VERTEX_FORMAT_STRIDE),
      "vertex format"
    ],
    [header.queryIndexOffset, header.queryIndexBytes, "query section"],
    [header.controlIndexOffset, header.controlIndexBytes, "control section"]
  ];
  let previous = BigInt(OEGPACK_V4_HEADER_BYTES);
  for (const [start, length, name] of tables) {
    if (start < previous || start + length > BigInt(metadataBytes))
      throw new OegPackV6Error(`${name} table range is invalid`);
    previous = start + length;
  }
  if (header.fileBytes < header.pageBlobOffset) throw new OegPackV6Error("fileBytes precedes page blob");
  if (header.queryIndexBytes < 128n) throw new OegPackV6Error("query section is truncated");
}

function validateMetadata(
  header: OegPackHeaderV5,
  assets: readonly GeometryAssetRecordV4[],
  roots: Uint32Array,
  hierarchy: readonly GeometryHierarchyNodeV4[],
  groups: readonly GeometryGroupDirectoryV4[],
  pages: readonly GeometryPageDirectoryV4[],
  formats: readonly VertexFormatRecordV4[],
  bootstrap: Uint32Array
): void {
  if (
    !assets.length ||
    !roots.length ||
    !hierarchy.length ||
    !groups.length ||
    !pages.length ||
    !formats.length ||
    !bootstrap.length
  )
    throw new OegPackV6Error("required V4 table is empty");
  for (const root of roots) assertIndex(root, hierarchy.length, "root node");
  const bootstrapSet = new Set(bootstrap);
  for (const pageId of bootstrap) assertIndex(pageId, pages.length, "bootstrap page");
  for (const asset of assets) {
    assertRange(asset.rootNodeBegin, asset.rootNodeCount, roots.length, "asset roots");
    assertRange(asset.hierarchyBegin, asset.hierarchyCount, hierarchy.length, "asset hierarchy");
    assertRange(asset.groupBegin, asset.groupCount, groups.length, "asset groups");
    assertRange(
      asset.bootstrapPageBegin,
      asset.bootstrapPageCount,
      bootstrap.length,
      "asset bootstrap pages"
    );
    if (!asset.rootNodeCount || !asset.bootstrapPageCount)
      throw new OegPackV6Error("asset has no root/bootstrap cut");
    const nodeEnd = asset.hierarchyBegin + asset.hierarchyCount;
    const groupEnd = asset.groupBegin + asset.groupCount;
    const reachedNodes = new Uint8Array(asset.hierarchyCount);
    const reachedGroups = new Uint8Array(asset.groupCount);
    const stack: number[] = [];
    for (let i = 0; i < asset.rootNodeCount; i++) {
      const root = roots[asset.rootNodeBegin + i]!;
      if (root < asset.hierarchyBegin || root >= nodeEnd)
        throw new OegPackV6Error("asset root escapes its hierarchy range");
      stack.push(root);
    }
    while (stack.length) {
      const nodeId = stack.pop()!;
      if (reachedNodes[nodeId - asset.hierarchyBegin]) continue;
      reachedNodes[nodeId - asset.hierarchyBegin] = 1;
      const packed = hierarchy[nodeId]!.packedNodeData;
      if (hierarchyNodeIsGroupV4(packed)) {
        const group = hierarchyNodeGroupIdV4(packed);
        if (group < asset.groupBegin || group >= groupEnd)
          throw new OegPackV6Error("asset hierarchy leaf escapes its group range");
        reachedGroups[group - asset.groupBegin] = 1;
      } else {
        const begin = hierarchyNodeChildStartV4(packed);
        const count = hierarchyNodeChildCountV4(packed);
        if (begin < asset.hierarchyBegin || begin + count > nodeEnd)
          throw new OegPackV6Error("asset hierarchy child escapes its hierarchy range");
        for (let child = begin; child < begin + count; child++) stack.push(child);
      }
    }
    if (reachedNodes.includes(0))
      throw new OegPackV6Error("asset contains a hierarchy node unreachable from its roots");
    if (reachedGroups.includes(0))
      throw new OegPackV6Error("asset contains a group unreachable from its roots");
    const assetBootstrap = new Set<number>();
    for (let i = 0; i < asset.bootstrapPageCount; i++)
      assetBootstrap.add(bootstrap[asset.bootstrapPageBegin + i]!);
    if (assetBootstrap.size !== asset.bootstrapPageCount)
      throw new OegPackV6Error("asset bootstrap page list contains duplicates");
    const requiredBootstrap = new Set<number>();
    for (let group = asset.groupBegin; group < groupEnd; group++)
      if (groups[group]!.flags & 1) requiredBootstrap.add(groups[group]!.pageId);
    if (
      !requiredBootstrap.size ||
      requiredBootstrap.size !== assetBootstrap.size ||
      [...requiredBootstrap].some((page) => !assetBootstrap.has(page))
    ) {
      throw new OegPackV6Error("asset bootstrap cut is incomplete or contains unrelated pages");
    }
  }
  for (let index = 0; index < hierarchy.length; index++) {
    const node = hierarchy[index]!;
    if (![...node.boundsSphere, ...node.bboxMin, ...node.bboxMax, node.maxParentError].every(Number.isFinite))
      throw new OegPackV6Error(`hierarchy node ${index} is non-finite`);
    if (node.packedNodeData & 1)
      assertIndex(hierarchyNodeGroupIdV4(node.packedNodeData), groups.length, "hierarchy group");
    else {
      const count = node.packedNodeData >>> 28;
      assertRange((node.packedNodeData >>> 1) & 0x7ffffff, count, hierarchy.length, "hierarchy children");
      if (count < 1 || count > 8) throw new OegPackV6Error("hierarchy child count is outside [1,8]");
    }
  }
  const pageCounts = new Uint32Array(pages.length);
  const pageMinimumGroups = new Uint32Array(pages.length);
  pageMinimumGroups.fill(OEGPACK_V4_INVALID_ID);
  const pageHasBootstrap = new Uint8Array(pages.length);
  for (let groupId = 0; groupId < groups.length; groupId++) {
    const group = groups[groupId]!;
    assertIndex(group.pageId, pages.length, "group page");
    if (
      group.offsetInDecodedPage & 15 ||
      !group.payloadBytes ||
      group.offsetInDecodedPage + group.payloadBytes > pages[group.pageId]!.decodedBytes
    )
      throw new OegPackV6Error("group is not wholly contained and 16-byte aligned in its page");
    if ((group.flags & ~0xff) !== 0) throw new OegPackV6Error("group flags contain unknown V4 bits");
    if ((group.flags & 0xc0) !== 0)
      throw new OegPackV6Error("Retired continuity payload requires recook with SoA v8");
    pageCounts[group.pageId] = pageCounts[group.pageId]! + 1;
    pageMinimumGroups[group.pageId] = Math.min(pageMinimumGroups[group.pageId]!, groupId);
    if (group.flags & 1) pageHasBootstrap[group.pageId] = 1;
    if (group.flags & 1 && !bootstrapSet.has(group.pageId))
      throw new OegPackV6Error("bootstrap group is not in bootstrap page set");
  }
  let previousEnd = header.pageBlobOffset;
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index]!;
    if (
      page.decodedBytes < 1 ||
      page.decodedBytes > OEGPACK_V4_PAGE_BYTES ||
      !page.compressedBytes ||
      page.compressedBytes > OEGPACK_V4_PAGE_BYTES ||
      page.groupCount !== pageCounts[index] ||
      page.firstGroup !== pageMinimumGroups[index]
    )
      throw new OegPackV6Error(`page ${index} directory is inconsistent`);
    if (((page.flags & 1) !== 0) !== (pageHasBootstrap[index] !== 0))
      throw new OegPackV6Error(`page ${index} bootstrap summary is inconsistent`);
    if (
      page.compressedFileOffset < previousEnd ||
      page.compressedFileOffset + BigInt(page.compressedBytes) > header.fileBytes
    )
      throw new OegPackV6Error(`page ${index} compressed range overlaps or exceeds file`);
    previousEnd = page.compressedFileOffset + BigInt(page.compressedBytes);
  }
  for (let index = 0; index < formats.length; index++) {
    const format = formats[index]!;
    if (
      (format.attributeMask & 3) !== 3 ||
      (format.attributeMask & ~0x3f) !== 0 ||
      !format.streamBytesPerVertex ||
      (format.positionOffset & 3) !== 0 ||
      format.positionOffset + 12 > format.streamBytesPerVertex ||
      format.normalOffset + 4 > format.streamBytesPerVertex
    )
      throw new OegPackV6Error(`vertex format ${index} is invalid`);
    const optionalAttributes: ReadonlyArray<readonly [number, number]> = [
      [format.tangentOffset, 4],
      [format.uv0Offset, 4],
      [format.uv1Offset, 4],
      [format.colorOffset, 4]
    ];
    for (const [attributeOffset, width] of optionalAttributes)
      if (attributeOffset !== 0xff && attributeOffset + width > format.streamBytesPerVertex)
        throw new OegPackV6Error(`vertex format ${index} optional attribute range is invalid`);
  }
}

function validateDecodedPage(
  pageId: number,
  decoded: Uint8Array,
  page: GeometryPageDirectoryV4,
  groups: readonly GeometryGroupDirectoryV4[],
  formats: readonly VertexFormatRecordV4[]
): void {
  const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  // A page owns a contiguous group range; scanning the rest of the Product
  // made validation O(groups) per page.
  const firstGroup = page.firstGroup;
  const groupEnd = Math.min(groups.length, firstGroup + page.groupCount);
  for (let groupId = firstGroup; groupId < groupEnd; groupId++) {
    const directory = groups[groupId]!;
    if (directory.pageId !== pageId) continue;
    if (directory.payloadBytes < OEGPACK_V4_GROUP_HEADER_BYTES)
      throw new OegPackV6Error(`group ${groupId} payload is too small`);
    const base = directory.offsetInDecodedPage;
    if (base + directory.payloadBytes > decoded.byteLength) {
      throw new OegPackV6Error(`group ${groupId} escapes its effective page prefix`);
    }
    const group = decodeGroupHeaderV4(view, base);
    if (group.payloadBytes !== directory.payloadBytes || group.meshletCount < 1 || group.meshletCount > 128)
      throw new OegPackV6Error(`group ${groupId} header is invalid`);
    assertIndex(group.vertexFormatId, formats.length, `group ${groupId} vertex format`);
    if (
      ![...group.boundsSphere, ...group.bboxMin, ...group.bboxMax, group.parentError].every(Number.isFinite)
    )
      throw new OegPackV6Error(`group ${groupId} contains non-finite metadata`);
    const headersEnd = group.meshletHeaderOffset + group.meshletCount * OEGPACK_V4_MESHLET_HEADER_BYTES;
    if (
      group.meshletHeaderOffset !== OEGPACK_V4_GROUP_HEADER_BYTES ||
      headersEnd > group.triangleDataOffset ||
      group.triangleDataOffset > group.vertexDataOffset ||
      group.vertexDataOffset > group.payloadBytes
    ) {
      throw new OegPackV6Error(`group ${groupId} section offsets are invalid`);
    }
    const format = formats[group.vertexFormatId]!;
    for (let meshletIndex = 0; meshletIndex < group.meshletCount; meshletIndex++) {
      const meshlet = decodeMeshletHeaderV4(
        view,
        base + group.meshletHeaderOffset + meshletIndex * OEGPACK_V4_MESHLET_HEADER_BYTES
      );
      if (
        meshlet.vertexCount < 1 ||
        meshlet.vertexCount > 128 ||
        meshlet.triangleCount < 1 ||
        meshlet.triangleCount > 128
      )
        throw new OegPackV6Error(`group ${groupId} meshlet ${meshletIndex} count is invalid`);
      if ((meshlet.flags & ~0x1f) !== 0)
        throw new OegPackV6Error(`group ${groupId} meshlet ${meshletIndex} flags are invalid`);
      if (meshlet.refineGroupId !== OEGPACK_V4_INVALID_ID)
        assertIndex(meshlet.refineGroupId, groups.length, `group ${groupId} refineGroupId`);
      const triangleEnd = meshlet.triangleByteOffset + meshlet.triangleCount * 3;
      const vertexEnd = meshlet.vertexByteOffset + geometryVertexPayloadBytes(meshlet.vertexCount, format);
      if (
        meshlet.triangleByteOffset < group.triangleDataOffset ||
        triangleEnd > group.vertexDataOffset ||
        meshlet.vertexByteOffset < group.vertexDataOffset ||
        vertexEnd > group.payloadBytes
      )
        throw new OegPackV6Error(`group ${groupId} meshlet ${meshletIndex} data range is invalid`);
      {
        for (let byte = meshlet.triangleByteOffset; byte < triangleEnd; byte++)
          if (decoded[base + byte]! >= meshlet.vertexCount)
            throw new OegPackV6Error(`group ${groupId} meshlet ${meshletIndex} has an invalid local index`);
      }
    }
  }
}

function readU32Table(view: DataView, start: bigint, count: number): Uint32Array {
  const result = new Uint32Array(count);
  const base = offset(start);
  for (let index = 0; index < count; index++) result[index] = view.getUint32(base + index * 4, true);
  return result;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return hex(new Uint8Array(digest));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}
function offset(value: bigint): number {
  return safeNumber(value, "metadata offset");
}
function safeNumber(value: bigint, name: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new OegPackV6Error(`${name} exceeds exact JavaScript range`);
  return Number(value);
}
function assertIndex(value: number, length: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value >= length)
    throw new OegPackV6Error(`${name} ${value} is outside [0,${length})`);
}
function assertRange(begin: number, count: number, length: number, name: string): void {
  if (
    !Number.isInteger(begin) ||
    !Number.isInteger(count) ||
    count < 0 ||
    begin < 0 ||
    begin + count > length
  )
    throw new OegPackV6Error(`${name} range is invalid`);
}

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(value.match(/../g)!, (part) => Number.parseInt(part, 16));
}
