/**
 * OEGPACK 7 reader (vegetation M1-7 + M1-8, implementation design §3.9).
 *
 * Mirrors C++ `ValidateOegPackV7File` (engine/tools/asset-core/src/package/OegPackWriterV7.cpp)
 * rule for rule on the resident metadata, the block directory, the first-frame range and the
 * §3.9 bootstrap rules; with `verifyPages` it also decodes every block and checks the page /
 * group mapping and bootstrap summaries. Not wired into the runtime before M2-1: only tests
 * import it directly (engine/AGENTS.md entry rules).
 */
import { readAssetBlock, decodeAssetBlock, type AssetBlock } from "./AssetBlocks.js";
import { decodeMeshSdfSectionV1, type MeshSdfSectionV1 } from "./MeshSdfFormatV1.js";
import { decodeGroupHeaderV4 } from "./GeometryAbiV4.js";
import {
  decodeMeshletHeaderV5, decodeMeshletPositionsV5, decodeVertexFormatV5, geometryMeshletVertexBytesV5,
  GEOMETRY_V5_MAX_QUANTIZED_MAGNITUDE, GEOMETRY_V5_MESHLET_FLAGS, GEOMETRY_V5_MESHLET_HEADER_BYTES, GEOMETRY_V5_MESHLET_KNOWN_FLAGS,
  type VertexFormatRecordV5
} from "./GeometryAbiV5.js";
import { GEOMETRY_LAYOUT_V5 } from "./GeometryLayoutV5.generated.js";
import type { RangeReadablePack } from "./OegPackRange.js";
import { decodeHierarchyNodeV4, type GeometryHierarchyNodeV4 } from "./GeometryAbiV4.js";
import { loadAssetBatch } from "./AssetLoadBatch.js";
import type { GeometryPageReadPurpose } from "./geometry-product/GeometryProductV1.js";
import { decodeVegetationSection, VEGETATION_TABLE, type PackImport, type VegetationSection } from "./geometry-product/VegetationSections.js";

const MAGIC = [79, 69, 71, 80, 65, 67, 75, 0];
const HEADER_BYTES = 352;
const INVALID = 0xffffffff;
const ASSET_STRIDE = 128;
const HIERARCHY_STRIDE = 48;
const GROUP_STRIDE = 16;
const PAGE_STRIDE = 32;
const FORMAT_STRIDE = 16;
const VEGETATION_TABLE_STRIDES = [4, 64, 16, 64, 16, 64, 4, 16, 16, 64, 352, 32, 48] as const;
const PART_INSTANCE_TABLE = 3;
const PART_INSTANCE_STRIDE = 64;
const PART_INSTANCE_ALIGNMENT = 65536n;
const FIRST_FRAME_LIMIT = 64n * 1024n * 1024n;
const VEGETATION_DIRECTORY_BYTES = VEGETATION_TABLE_STRIDES.length * 16;
const GROUP_BOOTSTRAP = GEOMETRY_LAYOUT_V5.groupFlags.bootstrap;
const GROUP_PART_PROXY = GEOMETRY_LAYOUT_V5.groupFlags.partProxy;
// Decision (27): the former voxel bits are reserved and must be zero.
const GROUP_RESERVED_MUST_BE_ZERO = GEOMETRY_LAYOUT_V5.groupFlags.reservedMustBeZero;
const ASSET_RESERVED_MUST_BE_ZERO = GEOMETRY_LAYOUT_V5.assetFlags.reservedMustBeZero;
const GROUP_COOK_MASK = 0xbf;
const ASSET_KNOWN_MASK = 0x17;
const ASSET_QUANTIZED = GEOMETRY_LAYOUT_V5.assetFlags.quantized;
const ASSET_SCATTER_PATCH = GEOMETRY_LAYOUT_V5.assetFlags.scatterPatch;
const ASSET_DOMAIN = GEOMETRY_LAYOUT_V5.assetFlags.assemblyDomain | ASSET_SCATTER_PATCH;
const MAX_PART_INSTANCES = 65536;
const COALESCED_MAX_BLOCK_BYTES = 16 * 1024 * 1024;
const COALESCED_MAX_GAP_BYTES = 64n * 1024n;
const COALESCED_CONCURRENCY = 4;

export class OegPackV7Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OegPackV7Error";
  }
}

export interface OegPackV7AssetRecord {
  /** Asset record bytes 0..80 are laid out as in OEGPACK 6 (id, bounds sphere, AABB). */
  readonly assetId: string;
  readonly boundsSphere: readonly [number, number, number, number];
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly rootNodeBegin: number;
  readonly rootNodeCount: number;
  readonly hierarchyBegin: number;
  readonly hierarchyCount: number;
  readonly groupBegin: number;
  readonly groupCount: number;
  readonly bootstrapPageBegin: number;
  readonly bootstrapPageCount: number;
  readonly sourceTriangleCount: number;
  readonly flags: number;
}

export interface OegPackV7Group {
  readonly pageId: number;
  readonly offsetInDecodedPage: number;
  readonly payloadBytes: number;
  readonly flags: number;
}

export interface OegPackV7Page {
  /** Page directory bytes 0..16 (same as OEGPACK 6); compressed* mirror the geometry block. */
  readonly decodedContentHash128: string;
  readonly compressedFileOffset: bigint;
  readonly compressedBytes: number;
  readonly codec: 0 | 1 | 2;
  readonly compressedChecksum: number;
  readonly firstGroup: number;
  readonly groupCount: number;
  readonly decodedBytes: number;
  readonly flags: number;
  readonly geometry: AssetBlock;
  readonly query: AssetBlock;
}

export interface OegPackV7 {
  readonly fileBytes: bigint;
  readonly pageBlobOffset: bigint;
  /** End of the first-frame range [0, firstFrameEnd) (§3.9). */
  readonly firstFrameEnd: bigint;
  readonly bootstrapPageCount: number;
  readonly vegetationSectionOffset: bigint;
  readonly vegetationSectionBytes: bigint;
  readonly assets: readonly OegPackV7AssetRecord[];
  readonly groups: readonly OegPackV7Group[];
  readonly pages: readonly OegPackV7Page[];
  readonly bootstrapPageIds: Uint32Array;
  readonly metadata: Uint8Array;
  /** Header packContentHash (bytes 176..208), the identity a PackImport entry names. */
  readonly packContentHash: Uint8Array;
  /** Decoded vegetation section (PartInstance blob included), or undefined when the pack has none. */
  readonly vegetation: VegetationSection | undefined;
  /** Number of PackImport entries (0 for a species pack). */
  readonly importCount: number;

  // ---- M2-1a runtime interface (shape aligned with OegPackV6 so M2-1d can switch directly) ----
  readonly source: RangeReadablePack;
  readonly header: OegPackHeaderV7;
  readonly rootNodeIndices: Uint32Array;
  readonly hierarchy: readonly GeometryHierarchyNodeV4[];
  /** Raw 48-byte hierarchy records (GPU upload form). */
  readonly hierarchyBytes: Uint8Array;
  readonly vertexFormats: readonly VertexFormatRecordV5[];
  readonly queryIndex: Uint8Array;
  readonly controlIndex: Uint8Array;
  /** Mesh SDF section (decision (28)), or null when the pack has none. */
  readonly meshSdf: MeshSdfSectionV1 | null;
  readMeshSdfPage(pageId: number, signal?: AbortSignal): Promise<Uint8Array>;
  readPage(pageId: number, signal?: AbortSignal, purpose?: GeometryPageReadPurpose): Promise<OegPackV7DecodedPage>;
  readPages(pageIds: ArrayLike<number>, signal?: AbortSignal, purpose?: GeometryPageReadPurpose): Promise<readonly OegPackV7DecodedPage[]>;
}

/** Decoded header fields the runtime consumes (byte offsets as in OEGPACK 6; V7 tail in §3.9). */
export interface OegPackHeaderV7 {
  readonly formatMajor: 7;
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
  readonly productId: string;
  readonly queryIndexOffset: bigint;
  readonly queryIndexBytes: bigint;
  readonly controlIndexOffset: bigint;
  readonly controlIndexBytes: bigint;
  readonly vegetationSectionOffset: bigint;
  readonly vegetationSectionBytes: bigint;
}

/** Same shape as OegPackDecodedPageV5. */
export interface OegPackV7DecodedPage {
  readonly queryBytes?: ArrayBuffer;
  readonly bytes: Uint8Array;
  readonly integrity: "decoded-sha256" | "encoded-crc32";
  readonly decodedPageHash128?: string;
  readonly phaseMs?: { readonly block: number; readonly validate: number; readonly hash: number };
}

/** An imported pack, given either as an already opened pack or as a range source to open (§3.11). */
export type OegPackV7ImportSource = OegPackV7 | RangeReadablePack;

export interface OegPackV7OpenOptions {
  readonly signal?: AbortSignal;
  /** Decode every block and check page / group summaries (CLI `validate` without --metadata-only). */
  readonly verifyPages?: boolean;
  /** As OEGPACK 6: when false, readPage skips the decoded-page SHA-256 after CRC32 + structural checks. Defaults to true. */
  readonly verifyPageSha256?: boolean;
  /**
   * §3.11 imported packs, in PackImport order. When given, every import is checked (hash, asset
   * count, import depth 1) and imported part ordinals are checked against the imported assets.
   * When omitted, only the local-ordinal rules run (a cell pack can be validated on its own).
   */
  readonly imports?: readonly OegPackV7ImportSource[];
}

const fail = (message: string): never => {
  throw new OegPackV7Error(message);
};

export async function openOegPackV7(source: RangeReadablePack, options: OegPackV7OpenOptions = {}): Promise<OegPackV7> {
  const head = new Uint8Array(await source.read(0n, HEADER_BYTES, options.signal));
  if (head.byteLength !== HEADER_BYTES || !MAGIC.every((v, i) => head[i] === v)) fail("invalid OEGPACK magic");
  const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const u32 = (at: number) => hv.getUint32(at, true);
  const u64 = (at: number) => hv.getBigUint64(at, true);
  if (u32(8) !== 7 || u32(12) !== 0) fail("not an OEGPACK 7.0 pack");
  if (u32(16) !== 0x01020304 || u32(20) !== HEADER_BYTES) fail("invalid endian/header contract");
  if (u32(24) !== 18 || u32(28) !== 262144) fail("invalid page size contract");
  if (u32(32) !== 0 || u32(36) !== 1 || u32(68) !== 0) fail("header flags/default codec/reserved bytes are invalid");
  if ((u64(280) === 0n) !== (u64(272) === 0n) || u64(280) >= 0xffffffffn) fail("mesh SDF section range is noncanonical");
  if (u64(304) !== 0n || u64(312) !== 0n || u64(320) !== 0n || u64(328) !== 0n) fail("atlas / ground blobs are not admitted before M4 / M5");
  if (head.subarray(336, 352).some((v) => v !== 0)) fail("bake environment hash must be zero without bakes");
  const vegOffset = u64(288), vegBytes = u64(296);
  if ((vegBytes === 0n) !== (vegOffset === 0n)) fail("vegetation section range is noncanonical");
  const fileBytes = u64(136), pageBlobOffset = u64(128);
  if (pageBlobOffset > fileBytes || pageBlobOffset > 512n * 1024n * 1024n || pageBlobOffset % 256n !== 0n)
    fail("pack file size / page blob offset is inconsistent");
  const metadataLength = Number(pageBlobOffset);
  if (metadataLength < HEADER_BYTES) fail("pack file size / page blob offset is inconsistent");
  const metadata = new Uint8Array(metadataLength);
  metadata.set(head);
  if (metadataLength > HEADER_BYTES)
    metadata.set(new Uint8Array(await source.read(BigInt(HEADER_BYTES), metadataLength - HEADER_BYTES, options.signal)), HEADER_BYTES);
  const view = new DataView(metadata.buffer);
  const w = (at: number) => view.getUint32(at, true);
  const f = (at: number) => view.getFloat32(at, true);

  const assetCount = u32(40), rootCount = u32(44), nodeCount = u32(48), groupCount = u32(52), pageCount = u32(56);
  const formatCount = u32(60), bootstrapCount = u32(64);
  let previous = BigInt(HEADER_BYTES);
  const table = (start: bigint, size: bigint, name: string) => {
    if (start % 16n !== 0n || start < previous || start > pageBlobOffset || size > pageBlobOffset - start)
      fail(`${name} table range/alignment is invalid`);
    previous = start + size;
  };
  table(u64(72), BigInt(assetCount * ASSET_STRIDE), "asset");
  table(u64(80), BigInt(rootCount * 4), "root node");
  table(u64(88), BigInt(nodeCount * HIERARCHY_STRIDE), "hierarchy");
  table(u64(96), BigInt(groupCount * GROUP_STRIDE), "group");
  table(u64(104), BigInt(pageCount * PAGE_STRIDE), "page");
  table(u64(120), BigInt(bootstrapCount * 4), "bootstrap");
  table(u64(112), BigInt(formatCount * FORMAT_STRIDE), "vertex format");
  const queryOffset = u64(208), queryBytes = u64(216);
  if (queryBytes < 128n || queryBytes >= 0xffffffffn) fail("query section size is invalid");
  table(queryOffset, queryBytes, "query section");
  const controlOffset = u64(256), controlBytes = u64(264);
  if (controlBytes < 64n || controlBytes > 64n * 1024n * 1024n) fail("Invalid control section extent");
  table(controlOffset, controlBytes, "control section");
  const blockOffset = Number((controlOffset + controlBytes + 15n) & ~15n);
  table(BigInt(blockOffset), BigInt(pageCount * 2 * 64), "asset blocks");
  // Decision (28): the mesh SDF section directory follows the block directory, before the vegetation section.
  const sdfOffset = u64(272), sdfBytes = u64(280);
  let meshSdf: MeshSdfSectionV1 | null = null;
  if (sdfBytes !== 0n) {
    if (sdfOffset !== ((previous + 15n) & ~15n)) fail("mesh SDF section does not follow the block directory");
    table(sdfOffset, sdfBytes, "mesh SDF section");
    try {
      meshSdf = decodeMeshSdfSectionV1(new DataView(metadata.buffer, metadata.byteOffset + Number(sdfOffset), Number(sdfBytes)), assetCount);
    } catch (error) {
      throw new OegPackV7Error((error as Error).message);
    }
  }
  if (vegBytes !== 0n) {
    if (vegOffset !== ((previous + 15n) & ~15n)) fail("vegetation section does not follow the block directory");
    if (vegBytes < BigInt(VEGETATION_DIRECTORY_BYTES)) fail("vegetation section is shorter than its directory");
    table(vegOffset, vegBytes, "vegetation section");
    const at = Number(vegOffset);
    for (let t = 0; t < VEGETATION_TABLE_STRIDES.length; t++) {
      const offset = view.getBigUint64(at + t * 16, true), count = w(at + t * 16 + 8), stride = w(at + t * 16 + 12);
      if (t === PART_INSTANCE_TABLE) {
        // §3.11 / decision (17): absolute file offset into the page data region, checked after the page walk.
        if (stride !== PART_INSTANCE_STRIDE || (count !== 0 && offset % PART_INSTANCE_ALIGNMENT !== 0n))
          fail("vegetation partInstance table range is invalid");
        continue;
      }
      if (stride !== VEGETATION_TABLE_STRIDES[t] || (count !== 0 && (offset < BigInt(VEGETATION_DIRECTORY_BYTES) ||
        offset % 16n !== 0n || offset > vegBytes || BigInt(count) * BigInt(stride) > vegBytes - offset)))
        fail("vegetation table range is invalid");
    }
  }
  if (((previous + 255n) & ~255n) !== pageBlobOffset) fail("Noncanonical metadata extent");
  {
    const copy = metadata.slice();
    copy.fill(0, 176, 208);
    if (!equalBytes(await sha256(copy), metadata.subarray(176, 208))) fail("pack content hash mismatch");
  }
  if (!equalBytes(await productIdentity(metadata), metadata.subarray(224, 256))) fail("Geometry Product identity mismatch");

  const assets: OegPackV7AssetRecord[] = [];
  for (let a = 0; a < assetCount; a++) {
    const at = Number(u64(72)) + a * ASSET_STRIDE;
    const f32 = (offset: number, count: number) =>
      Object.freeze(Array.from({ length: count }, (_, i) => view.getFloat32(at + offset + i * 4, true)));
    assets.push({
      assetId: Array.from(metadata.subarray(at, at + 32), (b) => b.toString(16).padStart(2, "0")).join(""),
      boundsSphere: f32(32, 4) as unknown as readonly [number, number, number, number],
      boundsMin: f32(48, 3) as unknown as readonly [number, number, number],
      boundsMax: f32(60, 3) as unknown as readonly [number, number, number],
      rootNodeBegin: w(at + 72), rootNodeCount: w(at + 76), hierarchyBegin: w(at + 80), hierarchyCount: w(at + 84),
      groupBegin: w(at + 88), groupCount: w(at + 92), bootstrapPageBegin: w(at + 96), bootstrapPageCount: w(at + 100),
      sourceTriangleCount: w(at + 104), flags: w(at + 116)
    });
    if (w(at + 120) !== 0 || w(at + 124) !== 0) fail("asset flags/reserved fields are invalid");
  }
  const roots = Array.from({ length: rootCount }, (_, i) => w(Number(u64(80)) + i * 4));
  const nodeAt = (n: number) => Number(u64(88)) + n * HIERARCHY_STRIDE;
  const packed = (n: number) => w(nodeAt(n) + 44);
  const groups: OegPackV7Group[] = Array.from({ length: groupCount }, (_, g) => {
    const at = Number(u64(96)) + g * GROUP_STRIDE;
    return { pageId: w(at), offsetInDecodedPage: w(at + 4), payloadBytes: w(at + 8), flags: w(at + 12) };
  });
  const bootstrap = new Uint32Array(bootstrapCount);
  for (let i = 0; i < bootstrapCount; i++) bootstrap[i] = w(Number(u64(120)) + i * 4);
  const pageRecords = Array.from({ length: pageCount }, (_, p) => {
    const at = Number(u64(104)) + p * PAGE_STRIDE;
    const hash128 = Array.from(metadata.subarray(at, at + 16), (v) => v.toString(16).padStart(2, "0")).join("");
    return { decodedContentHash128: hash128, firstGroup: w(at + 16), groupCount: w(at + 20), decodedBytes: w(at + 24), flags: w(at + 28) };
  });
  const isProxy = (g: OegPackV7Group) => (g.flags & GROUP_PART_PROXY) !== 0;
  // Decision 26 / F15: only groups with vertex data need formats; a pack whose groups are all
  // PART_PROXY (or that has no groups) carries no vertex formats.
  if (assetCount === 0 || rootCount === 0 || nodeCount === 0 || (formatCount === 0 && groups.some((g) => !isProxy(g))))
    fail(`required resident metadata table is empty (${assetCount === 0 ? "assets " : ""}${rootCount === 0 ? "roots " : ""}${nodeCount === 0 ? "hierarchy " : ""}${formatCount === 0 ? "formats" : ""})`);
  for (const root of roots) if (root >= nodeCount) fail("root node index is invalid");
  for (const g of groups) {
    if ((g.flags & GROUP_RESERVED_MUST_BE_ZERO) !== 0) fail("group reserved flag bit 6 must be zero");
    if ((g.flags & ~GROUP_COOK_MASK) !== 0) fail("group flags are invalid");
    if (isProxy(g) && (g.pageId !== INVALID || g.payloadBytes !== 0 || g.offsetInDecodedPage !== 0 || (g.flags & GROUP_BOOTSTRAP) !== 0))
      fail("PART_PROXY group must be an unpaged, non-bootstrap header");
    if (!isProxy(g) && g.pageId >= pageCount) fail("payload group page id is invalid");
  }
  const owner = new Uint32Array(groupCount).fill(INVALID);
  assets.forEach((asset, a) => {
    if (asset.rootNodeBegin + asset.rootNodeCount > rootCount || asset.hierarchyBegin + asset.hierarchyCount > nodeCount ||
      asset.groupBegin + asset.groupCount > groupCount || asset.bootstrapPageBegin + asset.bootstrapPageCount > bootstrapCount)
      fail("asset metadata range is invalid");
    if ((asset.flags & ASSET_RESERVED_MUST_BE_ZERO) !== 0) fail("asset reserved flag bit 3 must be zero");
    if ((asset.flags & ~ASSET_KNOWN_MASK) !== 0 || (asset.flags & ASSET_QUANTIZED) === 0) fail("asset flags/reserved fields are invalid");
    const domain = (asset.flags & ASSET_DOMAIN) !== 0;
    if (domain && asset.sourceTriangleCount !== 0) fail("assembly / patch domain must have sourceTriangleCount = 0");
    if (asset.rootNodeCount === 0) fail("asset has no root");
    for (let g = asset.groupBegin; g < asset.groupBegin + asset.groupCount; g++) {
      if (owner[g] !== INVALID) fail("asset group ranges overlap");
      owner[g] = a;
      if (isProxy(groups[g]!) && !domain) fail("PART_PROXY group outside an assembly / patch domain");
    }
    if (asset.groupCount === 0 && (asset.flags & ASSET_SCATTER_PATCH) === 0) fail("only scatter-patch domains may have 0 groups");
  });
  for (const asset of assets) {
    const domain = (asset.flags & ASSET_DOMAIN) !== 0;
    const nodeEnd = asset.hierarchyBegin + asset.hierarchyCount, groupEnd = asset.groupBegin + asset.groupCount;
    const reachedNodes = new Uint8Array(asset.hierarchyCount), reachedGroups = new Uint8Array(asset.groupCount);
    const stack: number[] = [];
    for (let i = 0; i < asset.rootNodeCount; i++) {
      const root = roots[asset.rootNodeBegin + i]!;
      if (root < asset.hierarchyBegin || root >= nodeEnd) fail("asset root escapes its hierarchy range");
      stack.push(root);
    }
    while (stack.length) {
      const n = stack.pop()!;
      if (reachedNodes[n - asset.hierarchyBegin]) continue;
      reachedNodes[n - asset.hierarchyBegin] = 1;
      const at = nodeAt(n);
      for (let k = 0; k < 11; k++) if (!Number.isFinite(f(at + k * 4))) fail("hierarchy bounds are non-finite");
      const p = packed(n);
      if ((p & 1) !== 0) {
        const g = (p >>> 1) & 0x00ffffff;
        if (g < asset.groupBegin || g >= groupEnd || isProxy(groups[g]!)) fail("asset hierarchy leaf escapes its payload groups");
        reachedGroups[g - asset.groupBegin] = 1;
      } else if (p >>> 28 === 0) {
        if (!domain || ((p >>> 1) & 0x07ffffff) >= MAX_PART_INSTANCES) fail("PART_REF node is invalid");
      } else {
        const start = (p >>> 1) & 0x07ffffff, count = (p >>> 28) & 0xf;
        if (count === 0 || count > 8 || start < asset.hierarchyBegin || start + count > nodeEnd) fail("asset hierarchy child escapes its hierarchy range");
        for (let c = start; c < start + count; c++) stack.push(c);
      }
    }
    if (reachedNodes.includes(0)) fail("asset contains a hierarchy node unreachable from its roots");
    for (let g = asset.groupBegin; g < groupEnd; g++)
      if (!reachedGroups[g - asset.groupBegin] && !isProxy(groups[g]!)) fail("asset contains a group unreachable from its roots");
  }
  const edges = validateQueryIndex(view, Number(queryOffset), Number(queryBytes), metadata.subarray(144, 176), assets, groups, nodeCount, packed, pageCount, formatCount);

  let bootstrapPrefix = 0;
  while (bootstrapPrefix < pageCount && (pageRecords[bootstrapPrefix]!.flags & GROUP_BOOTSTRAP) !== 0) bootstrapPrefix++;
  for (let p = bootstrapPrefix; p < pageCount; p++) if ((pageRecords[p]!.flags & GROUP_BOOTSTRAP) !== 0) fail("bootstrap pages are not a page-id prefix");
  const bootstrapSet = new Set(bootstrap);
  for (const id of bootstrap) if (id >= bootstrapPrefix) fail("bootstrap page id is invalid");

  let cursor = pageBlobOffset, firstFrameEnd = pageBlobOffset;
  const pages: OegPackV7Page[] = [];
  // §3.11 page data order: bootstrap pages → PartInstance blob (64 KiB aligned) → non-bootstrap pages.
  const partDirAt = Number(vegOffset) + PART_INSTANCE_TABLE * 16;
  const partCount = vegBytes !== 0n ? w(partDirAt + 8) : 0;
  const partOffset = vegBytes !== 0n ? view.getBigUint64(partDirAt, true) : 0n;
  const partBytes = BigInt(partCount) * BigInt(PART_INSTANCE_STRIDE);
  let partBlob: Uint8Array | undefined;
  const placePartBlob = async () => {
    if (partCount === 0) return;
    const canonical = (firstFrameEnd + PART_INSTANCE_ALIGNMENT - 1n) & ~(PART_INSTANCE_ALIGNMENT - 1n);
    if (partOffset !== canonical || partOffset < firstFrameEnd || partBytes > fileBytes - partOffset)
      fail("PartInstance blob is not at the canonical 64 KiB-aligned position in [firstFrameEnd, fileBytes)");
    if (partOffset > cursor) {
      const gap = new Uint8Array(await source.read(cursor, Number(partOffset - cursor), options.signal));
      if (gap.some((v) => v !== 0)) fail("PartInstance blob alignment padding is not zero");
    }
    partBlob = new Uint8Array(await source.read(partOffset, Number(partBytes), options.signal));
    if (partBlob.byteLength !== Number(partBytes)) fail("PartInstance blob is truncated");
    cursor = partOffset + partBytes;
  };
  // Decision 25: reject an over-limit first frame from the claimed extent of the last bootstrap query block
  // before walking block coverage, so the 64 MiB rule is reported as itself.
  if (bootstrapPrefix > 0) {
    const lastQuery = blockOffset + (bootstrapPrefix - 1) * 128 + 64;
    if (view.getBigUint64(lastQuery + 32, true) + BigInt(w(lastQuery + 40)) > FIRST_FRAME_LIMIT)
      fail("first-frame range exceeds the 64 MiB bootstrap limit");
  }
  for (let p = 0; p < pageCount; p++) {
    if (p === bootstrapPrefix) await placePartBlob();
    const page = pageRecords[p]!;
    if ((page.flags & ~GROUP_BOOTSTRAP) !== 0 || page.decodedBytes === 0 || page.decodedBytes > 262144 || page.firstGroup >= groupCount || page.groupCount === 0)
      fail("Invalid geometry page record");
    const at = blockOffset + p * 128;
    if (w(at + 48) > 2 || w(at + 64 + 48) > 1) fail("OEGPACK 7 geometry blocks admit codec 0..2 and query blocks admit raw / Zstd only");
    let geometry: AssetBlock, query: AssetBlock;
    try {
      geometry = readAssetBlock(view, at);
      query = readAssetBlock(view, at + 64);
    } catch (error) {
      throw new OegPackV7Error((error as Error).message);
    }
    for (const [block, kind] of [[geometry, 0], [query, 1]] as const) {
      if (block.kind !== kind || block.logicalId !== p || block.offset !== cursor || block.offset + BigInt(block.encodedBytes) > fileBytes)
        fail("Noncanonical asset block coverage");
      cursor += BigInt(block.encodedBytes);
    }
    if (p < bootstrapPrefix) firstFrameEnd = cursor;
    if (geometry.decodedBytes !== page.decodedBytes) fail("Geometry block differs from authenticated page prefix");
    pages.push({ ...page, geometry, query, compressedFileOffset: geometry.offset, compressedBytes: geometry.encodedBytes, codec: geometry.codec, compressedChecksum: geometry.checksum });
  }
  if (bootstrapPrefix === pageCount) await placePartBlob();
  if (meshSdf !== null) {
    // Decision (28): SDF pages follow every geometry page, in page order (same rules as ValidateOegPackV7File).
    for (let page = 0; page < meshSdf.pages.length; page++) {
      const block = meshSdf.pages[page]!;
      if (block.codec > 1 || block.offset !== cursor || block.offset + BigInt(block.encodedBytes) > fileBytes)
        fail("mesh SDF page record is invalid");
      cursor += BigInt(block.encodedBytes);
    }
  }
  if (cursor !== fileBytes) fail("pack has trailing or unindexed page bytes");
  if (firstFrameEnd > FIRST_FRAME_LIMIT) fail("first-frame range exceeds the 64 MiB bootstrap limit");
  const packContentHash = metadata.slice(176, 208);
  let vegetation: VegetationSection | undefined;
  if (vegBytes !== 0n) {
    // Decision 25: resolve imports (hash / count / depth) before the section's ordinal-range checks, the
    // order C++ ValidateOegPackV7File uses, so an import violation is reported as itself.
    const importDir = Number(vegOffset) + VEGETATION_TABLE.packImport * 16;
    const importAt = Number(vegOffset) + Number(view.getBigUint64(importDir, true)), importCount = w(importDir + 8);
    if (importCount > 0 && importAt + importCount * 48 <= Number(vegOffset + vegBytes)) {
      const early: PackImport[] = [];
      for (let i = 0; i < importCount; i++)
        early.push({ packContentHash: metadata.slice(importAt + i * 48, importAt + i * 48 + 32), assetCount: w(importAt + i * 48 + 32) } as PackImport);
      await resolveImports(early, options);
    }
    try {
      vegetation = decodeVegetationSection(metadata.subarray(Number(vegOffset), Number(vegOffset + vegBytes)), {
        assetCount, materialCount: 0xffffffff, groupCount, atlasBlobBytes: u64(312)
      }, partBlob);
    } catch (error) {
      throw new OegPackV7Error((error as Error).message);
    }
    for (const page of vegetation.partInstancePages) {
      const bytes = partBlob!.subarray(page.firstEntry * PART_INSTANCE_STRIDE, (page.firstEntry + page.entryCount) * PART_INSTANCE_STRIDE);
      if (!equalBytes((await sha256(bytes)).subarray(0, 16), page.sha256Prefix)) fail("PartInstance page hash mismatch");
    }
    const imported = await resolveImports(vegetation.packImports, options);
    const importedAssets = vegetation.packImports.reduce((sum, entry) => sum + entry.assetCount, 0);
    for (const part of vegetation.partInstances) {
      if (part.partAsset >= importedAssets + assetCount) fail("PART_REF part asset is outside the import + local ordinal space");
      let local = part.partAsset - importedAssets;
      if (local >= 0) {
        if ((assets[local]!.flags & ASSET_DOMAIN) !== 0) fail("PART_REF part asset is an assembly / patch domain");
      } else if (imported) {
        local = part.partAsset;
        for (const pack of imported) {
          if (local < pack.assets.length) {
            if ((pack.assets[local]!.flags & ASSET_DOMAIN) !== 0) fail("PART_REF part asset is an imported assembly / patch domain");
            break;
          }
          local -= pack.assets.length;
        }
      }
    }
  }
  // M2-0-1 F1 / F2 (mirrors C++): after serialization every PART_REF is re-checked against its domain
  // record, its PART_PROXY group (query graph error, bit-exact) and E_proxy. Ground handoff skips F2.
  {
    const importedAssets = vegetation?.packImports.reduce((sum, entry) => sum + entry.assetCount, 0) ?? 0;
    const domainOf = new Map<number, { firstPartInstance: number; partInstanceCount: number }>();
    for (const domain of vegetation?.domains ?? []) domainOf.set(domain.asset - importedAssets, domain);
    const parts = vegetation?.partInstances ?? [];
    const eProxy = new Map<number, number>();
    for (const proxy of vegetation?.partProxies ?? []) eProxy.set(proxy.partInstance, proxy.error);
    const bits = new DataView(new ArrayBuffer(4));
    assets.forEach((asset, a) => {
      if ((asset.flags & ASSET_DOMAIN) === 0) return;
      for (let n = asset.hierarchyBegin; n < asset.hierarchyBegin + asset.hierarchyCount; n++) {
        const p = packed(n);
        if ((p & 1) !== 0 || p >>> 28 !== 0) continue;
        const domain = domainOf.get(a);
        if (!domain) fail("PART_REF domain asset has no AssemblyDomain record");
        const ref = (p >>> 1) & 0x07ffffff;
        if (ref >= domain!.partInstanceCount) fail("PART_REF ordinal exceeds its domain partInstanceCount");
        const instance = domain!.firstPartInstance + ref;
        const proxyGroup = parts[instance]!.proxyGroup;
        if (proxyGroup === INVALID) continue;
        if (proxyGroup >= asset.groupCount || !isProxy(groups[asset.groupBegin + proxyGroup]!))
          fail("PART_REF proxy group is not a PART_PROXY group of its domain");
        const error = f(nodeAt(n) + 40);
        bits.setFloat32(0, error, true);
        if (w(Number(queryOffset) + 128 + (asset.groupBegin + proxyGroup) * 64 + 28) !== bits.getUint32(0, true))
          fail("PART_REF switch error differs from its PART_PROXY group error");
        const e = eProxy.get(instance);
        if (e !== undefined && !(error >= e)) fail("PART_REF switch error is below E_proxy");
      }
    });
  }
  if (options.verifyPages) {
    // M2-0-1 (F3): the C++ ValidateOegPackV7File page walk, rule for rule and message for message.
    const present = new Uint8Array(groupCount);
    const q = Number(queryOffset);
    const qw = (at: number) => w(q + at), qr = (at: number) => f(q + at);
    const clusterOffset = qw(68), queryPageOffset = qw(72);
    const formats: VertexFormatRecordV5[] = [];
    try {
      for (let i = 0; i < formatCount; i++) formats.push(decodeVertexFormatV5(view, Number(u64(112)) + i * FORMAT_STRIDE));
    } catch (error) {
      throw new OegPackV7Error((error as Error).message);
    }
    const leafSeen = assets.map((a) => new Uint8Array(Math.ceil(a.sourceTriangleCount / 8)));
    const leafCount = new Uint32Array(assetCount);
    for (let p = 0; p < pageCount; p++) {
      const page = pages[p]!;
      const encoded = new Uint8Array(await source.read(page.geometry.offset, page.geometry.encodedBytes + page.query.encodedBytes, options.signal));
      let decoded: Uint8Array, qp: Uint8Array;
      try {
        decoded = await decodeAssetBlock(page.geometry, encoded.subarray(0, page.geometry.encodedBytes));
        qp = await decodeAssetBlock(page.query, encoded.subarray(page.geometry.encodedBytes));
      } catch (error) {
        throw new OegPackV7Error((error as Error).message);
      }
      const qv = new DataView(qp.buffer, qp.byteOffset, qp.byteLength);
      const pw = (at: number) => qv.getUint32(at, true);
      const queryAt = queryPageOffset + p * 48;
      if (qp.byteLength < 64 || !equalBytes(await sha256(qp), metadata.subarray(q + queryAt, q + queryAt + 32)) || qp.byteLength !== qw(queryAt + 32) ||
        pw(0) !== 0x3550514f || pw(4) !== 5 || pw(8) !== p || pw(12) !== qw(queryAt + 36) || pw(16) !== qp.byteLength || pw(20) !== 64 ||
        pw(24) !== 64 + pw(12) * 20 || pw(24) > qp.byteLength || qp.subarray(28, 64).some((v) => v !== 0))
        fail("Query page identity/extent mismatch");
      let queryRecord = 0, queryValue = 0;
      const mapValue = (at: number, mode: number, count: number, local: number, vertex: boolean): number => {
        const base = pw(at);
        if (mode === 0) { if (base + count > INVALID) fail("Query sequence overflows identity domain"); return base + local; }
        if (mode === 2 && vertex && base === INVALID) return INVALID;
        if (mode !== 1 || base !== queryValue || pw(24) + (base + count) * 4 > qp.byteLength) fail("Invalid query correspondence range/encoding");
        return pw(pw(24) + (base + local) * 4);
      };
      let containsBootstrap = false;
      const ids: number[] = [], sizes: number[] = [], digests: Uint8Array[] = [];
      for (let g = page.firstGroup; g < page.firstGroup + page.groupCount; g++) {
        if (g >= groupCount) fail("Page group range exceeds directory");
        const group = groups[g]!;
        if (isProxy(group)) fail("PART_PROXY group inside a page range");
        containsBootstrap ||= (group.flags & GROUP_BOOTSTRAP) !== 0;
        if (group.pageId !== p || group.offsetInDecodedPage % 16 !== 0 || group.offsetInDecodedPage + group.payloadBytes > decoded.byteLength || group.payloadBytes < 64)
          fail("group page mapping is invalid");
        const groupBytes = decoded.subarray(group.offsetInDecodedPage, group.offsetInDecodedPage + group.payloadBytes);
        ids.push(g); sizes.push(group.payloadBytes); digests.push(await sha256(groupBytes));
        const gv = new DataView(groupBytes.buffer, groupBytes.byteOffset, groupBytes.byteLength);
        const header = decodeGroupHeaderV4(gv, 0);
        if (header.payloadBytes !== group.payloadBytes || header.meshletCount === 0 || header.meshletCount > 128 || header.vertexFormatId >= formats.length)
          fail("group header is invalid");
        if (!header.boundsSphere.every(Number.isFinite)) fail("group sphere is non-finite");
        if (!Number.isFinite(header.parentError)) fail("group parent error is non-finite");
        if (header.meshletHeaderOffset !== 64 || 64 + header.meshletCount * GEOMETRY_V5_MESHLET_HEADER_BYTES > header.triangleDataOffset ||
          header.triangleDataOffset > header.vertexDataOffset || header.vertexDataOffset > header.payloadBytes) fail("group section offsets are invalid");
        present[g] = 1;
        const format = formats[header.vertexFormatId]!;
        const graphAt = 128 + g * 64, owner = qw(graphAt + 4);
        for (let m = 0; m < header.meshletCount; m++) {
          const meshlet = decodeMeshletHeaderV5(gv, 64 + m * GEOMETRY_V5_MESHLET_HEADER_BYTES);
          if (meshlet.vertexCount === 0 || meshlet.vertexCount > 128 || meshlet.triangleCount === 0 || meshlet.triangleCount > 128) fail("meshlet count exceeds limits");
          if ((meshlet.flags & ~GEOMETRY_V5_MESHLET_KNOWN_FLAGS) !== 0) fail("meshlet flags are invalid");
          const cluster = qw(graphAt + 8) + m;
          const record = 64 + queryRecord++ * 20;
          if (queryRecord > pw(12) || pw(record) !== cluster || qw(graphAt + 12) !== header.meshletCount || qw(graphAt + 16) !== header.vertexFormatId ||
            qw(graphAt + 20) !== header.lodLevel || qw(clusterOffset + cluster * 8) !== meshlet.refineGroupId ||
            qw(clusterOffset + cluster * 8 + 4) !== ((meshlet.triangleCount | (meshlet.vertexCount << 16)) >>> 0))
            fail("Query graph/page disagrees with shared geometry");
          const primitiveMode = pw(record + 4), vertexMode = pw(record + 12);
          for (let t = 0; t < meshlet.triangleCount; t++) {
            const id = mapValue(record + 8, primitiveMode, meshlet.triangleCount, t, false);
            if (id === INVALID) fail("Invalid query primitive identity");
            if (meshlet.refineGroupId === INVALID) {
              const seen = leafSeen[owner]!;
              if (id >= assets[owner]!.sourceTriangleCount || (seen[id >>> 3]! & (1 << (id & 7)))) fail("Query leaf mapping is not bijective");
              seen[id >>> 3]! |= 1 << (id & 7); leafCount[owner]!++;
            }
          }
          if (primitiveMode === 1) queryValue += meshlet.triangleCount;
          for (let v = 0; v < meshlet.vertexCount; v++) {
            const id = mapValue(record + 16, vertexMode, meshlet.vertexCount, v, true);
            if (meshlet.refineGroupId === INVALID && id === INVALID) fail("Exact leaf lacks source vertex correspondence");
          }
          if (vertexMode === 1) queryValue += meshlet.vertexCount;
          const wide = (meshlet.flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0;
          const triangleEnd = meshlet.triangleByteOffset + meshlet.triangleCount * 3;
          const vertexEnd = meshlet.vertexByteOffset + geometryMeshletVertexBytesV5(meshlet.vertexCount, format, wide);
          if (meshlet.triangleByteOffset < header.triangleDataOffset || triangleEnd > header.vertexDataOffset ||
            meshlet.vertexByteOffset < header.vertexDataOffset || vertexEnd > header.payloadBytes) fail("meshlet data offset is invalid");
          for (let i = 0; i < meshlet.triangleCount * 3; i++) if (groupBytes[meshlet.triangleByteOffset + i]! >= meshlet.vertexCount) fail("meshlet local triangle index is invalid");
          for (let k = 0; k < 3; k++) if (Math.abs(meshlet.positionOrigin[k]!) >= GEOMETRY_V5_MAX_QUANTIZED_MAGNITUDE) fail("meshlet position origin exceeds the 2^24 lattice");
          const positions = decodeMeshletPositionsV5(gv, meshlet, format);
          for (let i = 0; i < positions.length; i++) {
            const k = i % 3, value = positions[i]!;
            if (!Number.isFinite(value) || value < meshlet.bboxMin[k]! || value > meshlet.bboxMax[k]! || value < header.bboxMin[k]! || value > header.bboxMax[k]! ||
              value < qr(graphAt + 32 + k * 4) || value > qr(graphAt + 44 + k * 4))
              fail("query/shared bounds do not contain decoded quantized vertex");
          }
        }
      }
      if (queryRecord !== pw(12) || pw(24) + queryValue * 4 !== qp.byteLength) fail("Query page has unowned clusters/correspondence");
      if (((page.flags & GROUP_BOOTSTRAP) !== 0) !== containsBootstrap) fail("page bootstrap summary is inconsistent");
      const pageRecordAt = Number(u64(104)) + p * PAGE_STRIDE;
      if (!equalBytes(await pageIdentity(ids, sizes, digests), metadata.subarray(pageRecordAt, pageRecordAt + 16))) fail("decoded page identity mismatch");
    }
    for (let g = 0; g < groupCount; g++) if (!isProxy(groups[g]!) && !present[g]) fail("a group payload was not decoded from any page");
    assets.forEach((asset, a) => { if (leafCount[a] !== asset.sourceTriangleCount) fail("Query exact cut omits primitives"); });
  }
  if (vegBytes !== 0n && vegOffset + vegBytes > firstFrameEnd) fail("vegetation section lies outside the first-frame range");
  for (let p = bootstrapPrefix; p < pageCount; p++) if (pages[p]!.geometry.offset < firstFrameEnd) fail("non-bootstrap page block lies inside the first-frame range");

  // §3.9 bootstrap rules, per asset and on payload groups only.
  const parents: number[][] = Array.from({ length: groupCount }, () => []);
  const children: number[][] = Array.from({ length: groupCount }, () => []);
  for (const [a, b] of edges) { parents[b]!.push(a); children[a]!.push(b); }
  for (const asset of assets) {
    const domain = (asset.flags & ASSET_DOMAIN) !== 0;
    const groupEnd = asset.groupBegin + asset.groupCount;
    const assetBootstrap = new Set<number>(), required = new Set<number>();
    for (let i = 0; i < asset.bootstrapPageCount; i++) {
      const id = bootstrap[asset.bootstrapPageBegin + i]!;
      if (!bootstrapSet.has(id) || assetBootstrap.has(id)) fail("asset bootstrap range is invalid");
      assetBootstrap.add(id);
    }
    let hasPayload = false;
    const stack: number[] = [];
    for (let g = asset.groupBegin; g < groupEnd; g++) {
      const group = groups[g]!;
      if (isProxy(group)) continue;
      hasPayload = true;
      const boot = (group.flags & GROUP_BOOTSTRAP) !== 0, root = parents[g]!.length === 0;
      if (boot) { required.add(group.pageId); stack.push(g); }
      if (domain) {
        if (root && !boot) fail("domain bootstrap set omits a refine-DAG root");
        if (boot) for (const parent of parents[g]!) if ((groups[parent]!.flags & GROUP_BOOTSTRAP) === 0) fail("domain bootstrap set is not upward closed");
      } else if (boot !== root) fail("bootstrap group set does not equal refine-DAG roots");
    }
    if (required.size !== assetBootstrap.size || [...required].some((id) => !assetBootstrap.has(id)))
      fail("asset bootstrap cut is incomplete or contains unrelated pages");
    if (hasPayload ? assetBootstrap.size === 0 : !domain) fail("asset has no complete bootstrap page cut");
    if (!hasPayload) continue;
    const reached = new Uint8Array(groupCount);
    while (stack.length) {
      const g = stack.pop()!;
      if (reached[g]) continue;
      reached[g] = 1;
      for (const c of children[g]!) stack.push(c);
    }
    for (let g = asset.groupBegin; g < groupEnd; g++) if (!reached[g]) fail("bootstrap refine-DAG cut leaves an unreachable group hole");
  }
  // ---- M2-1a runtime interface ----
  const vertexFormats: VertexFormatRecordV5[] = [];
  try {
    for (let i = 0; i < formatCount; i++) vertexFormats.push(decodeVertexFormatV5(view, Number(u64(112)) + i * FORMAT_STRIDE));
  } catch (error) {
    throw new OegPackV7Error((error as Error).message);
  }
  Object.freeze(vertexFormats);
  const hierarchyAt = Number(u64(88));
  const hierarchy = Object.freeze(Array.from({ length: nodeCount }, (_, n) => decodeHierarchyNodeV4(view, hierarchyAt + n * HIERARCHY_STRIDE)));
  const hierarchyBytes = metadata.slice(hierarchyAt, hierarchyAt + nodeCount * HIERARCHY_STRIDE);
  const rootNodeIndices = Uint32Array.from(roots);
  const queryIndex = metadata.slice(Number(queryOffset), Number(queryOffset + queryBytes));
  const controlIndex = metadata.slice(Number(controlOffset), Number(controlOffset + controlBytes));
  const hexOf = (a: number, b: number) => Array.from(metadata.subarray(a, b), (v) => v.toString(16).padStart(2, "0")).join("");
  const header: OegPackHeaderV7 = Object.freeze({
    formatMajor: 7, formatMinor: 0, pageShift: 18, pageBytes: 262144, flags: u32(32), defaultCodec: u32(36),
    assetCount, rootNodeIndexCount: rootCount, hierarchyNodeCount: nodeCount, groupCount, pageCount,
    vertexFormatCount: formatCount, bootstrapPageCount: bootstrapCount,
    assetDirectoryOffset: u64(72), rootNodeIndexOffset: u64(80), hierarchyOffset: u64(88), groupDirectoryOffset: u64(96),
    pageDirectoryOffset: u64(104), vertexFormatOffset: u64(112), bootstrapPageOffset: u64(120), pageBlobOffset, fileBytes,
    recipeHash: hexOf(144, 176), packContentHash: hexOf(176, 208), productId: hexOf(224, 256),
    queryIndexOffset: queryOffset, queryIndexBytes: queryBytes, controlIndexOffset: controlOffset, controlIndexBytes: controlBytes,
    vegetationSectionOffset: vegOffset, vegetationSectionBytes: vegBytes
  } as const);
  const verifyPageSha256 = options.verifyPageSha256 !== false;
  const checkPageId = (id: number) => {
    if (!Number.isInteger(id) || id < 0 || id >= pageCount) throw new OegPackV7Error(`pageId ${id} is outside [0,${pageCount})`);
  };
  const decodePage = (id: number, encoded: Uint8Array, encodedQuery: Uint8Array | undefined) =>
    decodeOegPackV7Page(id, encoded, encodedQuery, pages[id]!, groups, vertexFormats, verifyPageSha256);
  const readPage = async (id: number, signal?: AbortSignal, purpose: GeometryPageReadPurpose = "query"): Promise<OegPackV7DecodedPage> => {
    checkPageId(id);
    const page = pages[id]!;
    const withQuery = purpose === "query";
    const encoded = new Uint8Array(await source.read(page.geometry.offset, page.geometry.encodedBytes + (withQuery ? page.query.encodedBytes : 0), signal));
    return decodePage(id, encoded.subarray(0, page.geometry.encodedBytes), withQuery ? encoded.subarray(page.geometry.encodedBytes) : undefined);
  };
  const readPages = async (pageIds: ArrayLike<number>, signal?: AbortSignal, purpose: GeometryPageReadPurpose = "query"): Promise<readonly OegPackV7DecodedPage[]> => {
    if (pageIds.length > 64) throw new RangeError("OEGPACK batch exceeds 64 complete G/Q pairs");
    const ids = [...new Set(Array.from(pageIds))];
    for (const id of ids) checkPageId(id);
    ids.sort((a, b) => (pages[a]!.geometry.offset < pages[b]!.geometry.offset ? -1 : 1));
    const withQuery = purpose === "query";
    const blocks: { offset: bigint; bytes: number; ids: number[] }[] = [];
    for (const id of ids) {
      const page = pages[id]!, last = blocks.at(-1);
      const end = withQuery ? page.query.offset + BigInt(page.query.encodedBytes) : page.geometry.offset + BigInt(page.geometry.encodedBytes);
      if (last && page.geometry.offset <= last.offset + BigInt(last.bytes) + (withQuery ? COALESCED_MAX_GAP_BYTES : 0n) &&
        end - last.offset <= BigInt(COALESCED_MAX_BLOCK_BYTES)) {
        last.bytes = Number(end - last.offset);
        last.ids.push(id);
      } else blocks.push({ offset: page.geometry.offset, bytes: Number(end - page.geometry.offset), ids: [id] });
    }
    const result = new Map<number, OegPackV7DecodedPage>();
    await loadAssetBatch(blocks, COALESCED_CONCURRENCY, signal ?? new AbortController().signal,
      async (block, _index, batchSignal) => {
        const bytes = new Uint8Array(await source.read(block.offset, block.bytes, batchSignal));
        for (const id of block.ids) {
          const page = pages[id]!, at = Number(page.geometry.offset - block.offset);
          result.set(id, await decodePage(id, bytes.subarray(at, at + page.geometry.encodedBytes),
            withQuery ? bytes.subarray(at + page.geometry.encodedBytes, at + page.geometry.encodedBytes + page.query.encodedBytes) : undefined));
        }
      });
    return Object.freeze(Array.from(pageIds, (id) => result.get(id)!));
  };
  return Object.freeze({
    source, header, rootNodeIndices, hierarchy, hierarchyBytes, vertexFormats, queryIndex, controlIndex, meshSdf,
    async readMeshSdfPage(pageId: number, signal?: AbortSignal): Promise<Uint8Array> {
      if (meshSdf === null) throw new OegPackV7Error("OEGPACK 7 pack has no mesh SDF section");
      if (!Number.isInteger(pageId) || pageId < 0 || pageId >= meshSdf.pages.length) throw new RangeError(`mesh SDF page ${pageId} is out of range`);
      const block = meshSdf.pages[pageId]!;
      const encoded = new Uint8Array(await source.read(block.offset, block.encodedBytes, signal));
      return decodeAssetBlock(block, encoded);
    },
    readPage, readPages,
    fileBytes, pageBlobOffset, firstFrameEnd, bootstrapPageCount: bootstrapPrefix,
    vegetationSectionOffset: vegOffset, vegetationSectionBytes: vegBytes,
    assets, groups, pages, bootstrapPageIds: bootstrap, metadata,
    packContentHash, vegetation, importCount: vegetation?.packImports.length ?? 0
  });
}

/**
 * M2-1a runtime page decode (shape of decodeOegPackPageV5): block identity + codec, then the per-page
 * structural checks the renderer relies on (group headers, meshlet counts / flags / ranges / local
 * indices, V5 wide-position sizing). The exhaustive cook-time walk stays behind `verifyPages`.
 */
export async function decodeOegPackV7Page(
  pageId: number, encoded: Uint8Array, encodedQuery: Uint8Array | undefined, page: OegPackV7Page,
  groups: readonly OegPackV7Group[], formats: readonly VertexFormatRecordV5[], verifyPageSha256: boolean
): Promise<OegPackV7DecodedPage> {
  const t0 = performance.now();
  let decoded: Uint8Array, query: Uint8Array | undefined;
  try {
    decoded = await decodeAssetBlock(page.geometry, encoded);
    query = encodedQuery === undefined ? undefined : await decodeAssetBlock(page.query, encodedQuery);
  } catch (error) {
    throw new OegPackV7Error((error as Error).message);
  }
  const t1 = performance.now();
  if (decoded.byteLength !== page.decodedBytes) fail(`page ${pageId} decoded size differs from its directory`);
  const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  const M = GEOMETRY_LAYOUT_V5.meshlet;
  for (let g = page.firstGroup; g < Math.min(groups.length, page.firstGroup + page.groupCount); g++) {
    const directory = groups[g]!;
    if ((directory.flags & GROUP_PART_PROXY) !== 0) fail(`group ${g}: PART_PROXY group inside a page range`);
    if (directory.pageId !== pageId) fail(`group ${g} page mapping is invalid`);
    const base = directory.offsetInDecodedPage;
    const payloadBytes = directory.payloadBytes;
    if (base % 16 !== 0 || payloadBytes < 64 || base + payloadBytes > decoded.byteLength) fail(`group ${g} escapes its page`);
    const headerPayloadBytes = view.getUint32(base + 60, true);
    const meshletCount = view.getUint16(base + 44, true);
    const vertexFormatId = view.getUint8(base + 47);
    if (headerPayloadBytes !== payloadBytes || meshletCount < 1 || meshletCount > 128 || vertexFormatId >= formats.length)
      fail(`group ${g} header is invalid`);
    // boundsSphere (4) + bboxMin (3) + bboxMax (3) + parentError (1) occupy 11 contiguous f32s at bytes 0..40.
    for (let fOff = 0; fOff <= 40; fOff += 4) {
      if (!Number.isFinite(view.getFloat32(base + fOff, true))) fail(`group ${g} contains non-finite metadata`);
    }
    const meshletHeaderOffset = view.getUint32(base + 48, true);
    const triangleDataOffset = view.getUint32(base + 52, true);
    const vertexDataOffset = view.getUint32(base + 56, true);
    if (meshletHeaderOffset !== 64 || 64 + meshletCount * GEOMETRY_V5_MESHLET_HEADER_BYTES > triangleDataOffset ||
      triangleDataOffset > vertexDataOffset || vertexDataOffset > headerPayloadBytes) fail(`group ${g} section offsets are invalid`);
    const format = formats[vertexFormatId]!;
    for (let m = 0; m < meshletCount; m++) {
      const mAt = base + 64 + m * GEOMETRY_V5_MESHLET_HEADER_BYTES;
      const vertexCount = view.getUint8(mAt + M.vertexCount);
      const triangleCount = view.getUint8(mAt + M.triangleCount);
      const flags = view.getUint16(mAt + M.flags, true);
      const vertexByteOffset = view.getUint32(mAt + M.vertexByteOffset, true);
      const triangleByteOffset = view.getUint32(mAt + M.triangleByteOffset, true);
      const refineGroupId = view.getUint32(mAt + M.refineGroupId, true);
      if (vertexCount < 1 || vertexCount > 128 || triangleCount < 1 || triangleCount > 128) fail(`group ${g} meshlet ${m} count is invalid`);
      if ((flags & ~GEOMETRY_V5_MESHLET_KNOWN_FLAGS) !== 0) fail(`group ${g} meshlet ${m} flags are invalid`);
      if (refineGroupId !== INVALID && refineGroupId >= groups.length) fail(`group ${g} meshlet ${m} refineGroupId is invalid`);
      const wide = (flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0;
      const triangleEnd = triangleByteOffset + triangleCount * 3;
      const vertexEnd = vertexByteOffset + geometryMeshletVertexBytesV5(vertexCount, format, wide);
      if (triangleByteOffset < triangleDataOffset || triangleEnd > vertexDataOffset ||
        vertexByteOffset < vertexDataOffset || vertexEnd > headerPayloadBytes) fail(`group ${g} meshlet ${m} data range is invalid`);
      const triStart = base + triangleByteOffset;
      const triStop = base + triangleEnd;
      for (let i = triStart; i < triStop; i++) if (decoded[i]! >= vertexCount) fail(`group ${g} meshlet ${m} has an invalid local index`);
    }
  }
  const t2 = performance.now();
  const decodedPageHash128 = verifyPageSha256 ? Array.from(await sha256(decoded), (v) => v.toString(16).padStart(2, "0")).join("") : undefined;
  return {
    bytes: decoded,
    queryBytes: query ? (query.byteOffset === 0 && query.byteLength === query.buffer.byteLength ? query.buffer as ArrayBuffer : query.slice().buffer) : undefined,
    decodedPageHash128,
    integrity: verifyPageSha256 ? "decoded-sha256" : "encoded-crc32",
    phaseMs: { block: t1 - t0, validate: t2 - t1, hash: performance.now() - t2 }
  };
}
function isOpenedPack(source: OegPackV7ImportSource): source is OegPackV7 {
  return (source as OegPackV7).packContentHash instanceof Uint8Array && Array.isArray((source as OegPackV7).assets);
}

/** Depth 1, no cycles: an imported pack must itself import nothing (§3.11 closure rule). */
async function resolveImports(entries: readonly PackImport[], options: OegPackV7OpenOptions): Promise<readonly OegPackV7[] | undefined> {
  if (options.imports === undefined) return undefined;
  if (options.imports.length !== entries.length) fail("imported pack list does not match the PackImport table");
  const packs: OegPackV7[] = [];
  for (let i = 0; i < entries.length; i++) {
    const given = options.imports[i]!;
    const pack = isOpenedPack(given) ? given : await openOegPackV7(given, { signal: options.signal });
    if (!equalBytes(pack.packContentHash, entries[i]!.packContentHash)) fail("imported pack content hash mismatch");
    if (pack.assets.length !== entries[i]!.assetCount) fail("imported pack asset count mismatch");
    if (pack.importCount !== 0) fail("imported pack has its own imports (import depth must be 1)");
    packs.push(pack);
  }
  return packs;
}

function validateQueryIndex(
  view: DataView, base: number, size: number, recipeHash: Uint8Array, assets: readonly OegPackV7AssetRecord[],
  groups: readonly OegPackV7Group[], nodeCount: number, packed: (n: number) => number, pageCount: number, formatCount: number
): [number, number][] {
  const w = (at: number) => view.getUint32(base + at, true);
  const r = (at: number) => view.getFloat32(base + at, true);
  const bytes = new Uint8Array(view.buffer, view.byteOffset + base, size);
  if (size < 128 || size > 32 * 1024 * 1024 || w(0) !== 0x3549474f || w(4) !== 5 || w(8) !== 128 || w(12) !== size || !equalBytes(bytes.subarray(16, 48), recipeHash))
    fail("Unsupported OEGPACK 7 query index contract");
  if (w(76) !== 0 || bytes.subarray(112, 128).some((v) => v !== 0)) fail("Invalid query index content hash/revision");
  const nGroups = w(48), nClusters = w(52), nPages = w(56), nAssets = w(60), groupOffset = w(64), clusterOffset = w(68), pageOffset = w(72);
  if (nGroups !== groups.length || nAssets !== assets.length || nPages !== pageCount || groupOffset !== 128 ||
    clusterOffset !== 128 + nGroups * 64 || pageOffset !== clusterOffset + nClusters * 8 || pageOffset + nPages * 48 !== size)
    fail("Invalid query index tables");
  const counts = new Uint32Array(groups.length);
  for (let n = 0; n < nodeCount; n++) {
    const p = packed(n);
    if ((p & 1) === 0) continue;
    const g = (p >>> 1) & 0x00ffffff;
    if (g >= counts.length) fail("Query hierarchy group invalid");
    counts[g] = (p >>> 25) + 1;
  }
  const edges: [number, number][] = [];
  let next = 0;
  for (let g = 0; g < nGroups; g++) {
    const at = groupOffset + g * 64, owner = w(at + 4), begin = w(at + 8), count = w(at + 12);
    const proxy = (groups[g]!.flags & GROUP_PART_PROXY) !== 0;
    const asset = assets[owner];
    if (!asset || g < asset.groupBegin || g >= asset.groupBegin + asset.groupCount || w(at) !== groups[g]!.pageId || begin !== next ||
      (proxy ? count !== 0 : count !== counts[g] || count === 0 || count > 128) || begin + count > nClusters || (proxy ? w(at + 16) !== 0 : w(at + 16) >= formatCount) ||
      w(at + 20) > 254 || w(at + 24) !== groups[g]!.flags || w(at + 56) !== 0 || w(at + 60) !== 0 || !Number.isFinite(r(at + 28)) || r(at + 28) < 0)
      fail("Invalid OEGPACK 7 query group/cluster domain");
    next += count;
    for (let k = 0; k < 3; k++)
      if (!Number.isFinite(r(at + 32 + k * 4)) || !Number.isFinite(r(at + 44 + k * 4)) || r(at + 32 + k * 4) > r(at + 44 + k * 4)) fail("Invalid query graph bounds");
    for (let c = begin; c < begin + count; c++) {
      const fine = w(clusterOffset + c * 8), pc = w(clusterOffset + c * 8 + 4);
      if ((pc & 65535) === 0 || (pc & 65535) > 128 || pc >>> 16 === 0 || pc >>> 16 > 128) fail("Invalid query cluster counts");
      if (fine === INVALID) { if (w(at + 20) !== 0) fail("Exact leaf has nonzero LOD"); continue; }
      if (fine >= nGroups) fail("Invalid refinement group");
      const child = groupOffset + fine * 64;
      if (w(child + 4) !== owner || w(child + 20) >= w(at + 20)) fail("Query refinement cycle/asset escape");
      for (let k = 0; k < 3; k++)
        if (r(at + 32 + k * 4) > r(child + 32 + k * 4) || r(at + 44 + k * 4) < r(child + 44 + k * 4)) fail("Query bounds omit descendants");
      edges.push([g, fine]);
    }
  }
  if (next !== nClusters) fail("Unowned query clusters");
  return edges;
}

/** Same identity as OEGPACK 6 (pack_detail::ProductIdentity): the V4 fields keep their offsets. */
async function productIdentity(metadata: Uint8Array): Promise<Uint8Array> {
  const view = new DataView(metadata.buffer, metadata.byteOffset, metadata.byteLength);
  const u32 = (at: number) => view.getUint32(at, true);
  const u64 = (at: number) => Number(view.getBigUint64(at, true));
  const ranges: [number, number][] = [
    [u64(72), u32(40) * 128], [u64(80), u32(44) * 4], [u64(88), u32(48) * 48], [u64(96), u32(52) * 16],
    [u64(104), u32(56) * 32], [u64(120), u32(64) * 4], [u64(112), u32(60) * 16], [u64(208), u64(216)], [u64(256), u64(264)]
  ];
  const parts: Uint8Array[] = [new TextEncoder().encode("EENGINE-GEOMETRY-PRODUCT-V5"), metadata.subarray(144, 176)];
  for (let i = 0; i < ranges.length; i++) {
    const [start, length] = ranges[i]!;
    if (start > metadata.byteLength || length > metadata.byteLength - start) fail("Product identity range exceeds metadata");
    const record = new Uint8Array(12), words = new DataView(record.buffer);
    words.setUint32(0, i, true);
    words.setBigUint64(4, BigInt(length), true);
    parts.push(record, await sha256(metadata.subarray(start, start + length)));
  }
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { joined.set(part, at); at += part.length; }
  return sha256(joined);
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}

/** C++ ComputeGeometryPageIdentityV1: SHA-256 prefix over the page's (group id, bytes, payload digest) list. */
async function pageIdentity(ids: readonly number[], sizes: readonly number[], digests: readonly Uint8Array[]): Promise<Uint8Array> {
  const tag = new TextEncoder().encode("EENGINE-GEOMETRY-PAGE-IDENTITY-V1");
  const joined = new Uint8Array(tag.length + 4 + ids.length * 40);
  const view = new DataView(joined.buffer);
  joined.set(tag, 0);
  let at = tag.length;
  view.setUint32(at, ids.length, true); at += 4;
  for (let i = 0; i < ids.length; i++) {
    view.setUint32(at, ids[i]!, true); view.setUint32(at + 4, sizes[i]!, true);
    joined.set(digests[i]!, at + 8); at += 40;
  }
  return (await sha256(joined)).subarray(0, 16);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
