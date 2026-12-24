import { open, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { crc32, zstdDecompressSync } from "node:zlib";
import { decodeMeshTransport } from "./decode-asset-transport.mjs";
import {
  OEGPACK_V7_HEADER_BYTES as HEADER_BYTES,
  GEOMETRY_V5_MESHLET_HEADER_BYTES,
  GEOMETRY_V5_MESHLET_FLAGS,
  decodeMeshletHeaderV5,
  decodeOegPackHeaderTailV7,
  decodeVertexFormatV5,
  geometryMeshletVertexBytesV5,
  geometryPositionHighOffsetV5
} from "../.test-dist/assets/GeometryAbiV5.js";
import { decodeMeshSdfSectionV1, meshSdfSectionLayoutV1 } from "../.test-dist/assets/MeshSdfFormatV1.js";
import { inspectOfflineProvokingMeshlet8Bit, offlineProvokingBlobBytes } from "../.test-dist/geometry/ProvokingMeshlet8Bit.js";

// Reuse the production V5 layout (OEGPACK 7); this tool never creates or rewrites a pack.
const layout = { meshletHeaderBytes: GEOMETRY_V5_MESHLET_HEADER_BYTES };
const PAGE_BYTES = 262144;
const fields = [
  "groups",
  "meshlets",
  "vertices",
  "triangles",
  "positionBytes",
  "normalBytes",
  "tangentBytes",
  "tangentSignBytes",
  "uv0Bytes",
  "uv1Bytes",
  "colorBytes",
  "vertexBytes",
  "triangleBytes",
  "provokingBytes",
  "meshletHeaderBytes",
  "groupHeaderBytes",
  "vertexAlignmentBytes",
  "internalAlignmentBytes",
  "payloadBytes"
];
export const geometryCounts = () => Object.fromEntries(fields.map((key) => [key, 0]));
export function addCounts(target, source) {
  for (const [key, value] of Object.entries(source)) {
    const sum = (target[key] ?? 0) + value;
    if (!Number.isSafeInteger(sum) || sum < 0) throw new Error(`Accounting overflow: ${key}`);
    target[key] = sum;
  }
}
// The V5 producer optionally appends resident-ready provoking data to each
// word-aligned triangle stream. These are physical payload bytes, not padding.
export function accountMeshletTriangleStreamV5(view, meshlet, vertexAt) {
  const { triangleCount, vertexCount, triangleByteOffset, flags } = meshlet;
  const rawBytes = Math.ceil(triangleCount * 3 / 4) * 4;
  if (
    triangleCount < 1 || triangleCount > 128 || vertexCount < 1 || vertexCount > 128 ||
    triangleByteOffset < 0 || triangleByteOffset % 4 || vertexAt > view.byteLength ||
    triangleByteOffset + rawBytes > vertexAt
  ) throw new Error("Invalid meshlet triangle extent");
  if (!(flags & GEOMETRY_V5_MESHLET_FLAGS.provoking8Bit)) return { streamBytes: rawBytes, provokingBytes: 0 };
  const provoking = inspectOfflineProvokingMeshlet8Bit(view, triangleByteOffset, triangleCount, vertexCount, vertexAt);
  if (
    !provoking || provoking.totalSlots > triangleCount + vertexCount - 1 ||
    provoking.clonedProvokingCount >= triangleCount
  ) throw new Error("Invalid meshlet provoking extent");
  const streamBytes = offlineProvokingBlobBytes(triangleCount, provoking.totalSlots);
  if (triangleByteOffset + streamBytes > vertexAt) throw new Error("Invalid meshlet provoking extent");
  return { streamBytes, provokingBytes: streamBytes - rawBytes };
}

function requireCount(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid accounting extent: ${label}`);
  return value;
}

/** A page and a small table slice at a time. No whole-pack or whole-query allocation. */
export async function inspectGeometryPack(path, { signal, blob, remark, readRange, fileBytes } = {}) {
  const file = readRange ? null : await open(path, "r");
  try {
    const size = readRange ? fileBytes : (await file.stat()).size;
    const read = async (at, bytes) => {
      signal?.throwIfAborted();
      requireCount(at, "offset");
      requireCount(bytes, "length");
      if (bytes > 524288 || bytes > size - at)
        throw new Error("Pack accounting read exceeds its bounded extent");
      if (readRange) {
        const result = await readRange(at, bytes);
        if (result.length !== bytes) throw new Error("Short release accounting read");
        return Buffer.from(result.buffer, result.byteOffset, result.byteLength);
      }
      const result = Buffer.alloc(bytes);
      let done = 0;
      while (done < bytes) {
        const { bytesRead } = await file.read(result, done, bytes - done, at + done);
        if (!bytesRead) throw new Error("Short pack accounting read");
        done += bytesRead;
      }
      return result;
    };
    const stream = async function* (start, end) {
      for (let at = start; at <= end; at += 524288) yield await read(at, Math.min(524288, end - at + 1));
    };
    const header = await read(0, HEADER_BYTES);
    const u32 = (at) => header.readUInt32LE(at);
    const u64 = (at) => requireCount(Number(header.readBigUInt64LE(at)), "u64 offset");
    if (
      header.subarray(0, 8).toString("ascii") !== "OEGPACK\0" ||
      u32(8) !== 7 ||
      u32(12) !== 0 ||
      u32(16) !== 0x01020304 ||
      u32(20) !== HEADER_BYTES ||
      u32(28) !== PAGE_BYTES ||
      u64(136) !== size
    ) {
      throw new Error("Size accounting requires a complete current OEGPACK7");
    }
    const tail = decodeOegPackHeaderTailV7(
      new DataView(header.buffer, header.byteOffset, header.byteLength),
      BigInt(size)
    );
    const vegetationOffset = Number(tail.vegetationSection.offset),
      vegetationBytes = Number(tail.vegetationSection.bytes);
    const result = {
      fileBytes: size,
      encodedPageBytes: 0,
      decodedPageBytes: 0,
      effectivePrefixBytes: 0,
      groupPayloadBytes: 0,
      pagePaddingBytes: 0,
      tailPaddingBytes: 0,
      interGroupAlignmentBytes: 0,
      pageCount: u32(56),
      assetCount: u32(40),
      sourceTriangles: 0,
      hierarchyBytes: u32(48) * 48,
      directoryBytes: 0,
      packagingBytes: HEADER_BYTES,
      bootstrapEncodedBytes: 0,
      bootstrapDecodedBytes: 0,
      bootstrapPrefixBytes: 0,
      recipeHash: header.subarray(144, 176).toString("hex"),
      productHash: header.subarray(176, 208).toString("hex"),
      leaf: geometryCounts(),
      parent: geometryCounts(),
      byLod: {},
      query: {},
      mixedLodEncodedBytes: 0
    };
    let cursor = HEADER_BYTES;
    for (const [offset, count, stride] of [
      [72, 40, 128],
      [80, 44, 4],
      [88, 48, 48],
      [96, 52, 16],
      [104, 56, 32],
      [120, 64, 4],
      [112, 60, 16]
    ]) {
      const begin = u64(offset),
        bytes = u32(count) * stride;
      if (begin < cursor || begin % 16 || begin + bytes > u64(208))
        throw new Error("Pack table extent is invalid");
      result.packagingBytes += begin - cursor;
      if (offset !== 88) result.directoryBytes += bytes;
      cursor = begin + bytes;
    }
    const queryOffset = u64(208),
      queryBytes = u64(216),
      prefix = u64(128);
    if (queryOffset !== cursor || queryBytes < 128 || queryBytes > prefix - queryOffset || prefix > size) {
      throw new Error("Pack Query extent is invalid");
    }
    const query = await read(queryOffset, 128);
    if (
      query.readUInt32LE(0) !== 0x3549474f ||
      query.readUInt32LE(4) !== 5 ||
      query.readUInt32LE(8) !== 128 ||
      query.readUInt32LE(12) !== queryBytes ||
      !query.subarray(16, 48).equals(header.subarray(144, 176))
    )
      throw new Error("Invalid Query index");
    const queryGroups = query.readUInt32LE(48),
      clusters = query.readUInt32LE(52),
      queryPages = query.readUInt32LE(56);
    if (
      query.readUInt32LE(64) !== 128 ||
      query.readUInt32LE(68) !== 128 + queryGroups * 64 ||
      query.readUInt32LE(72) !== 128 + queryGroups * 64 + clusters * 8 ||
      queryBytes !== 128 + queryGroups * 64 + clusters * 8 + queryPages * 48 ||
      queryPages !== result.pageCount
    )
      throw new Error("Query index formula mismatch");
    const indexHash = createHash("sha256");
    const indexHeader = Buffer.from(query);
    indexHeader.fill(0, 80, 112);
    indexHash.update(indexHeader);
    if (queryBytes > 128)
      for await (const chunk of stream(queryOffset + 128, queryOffset + queryBytes - 1))
        indexHash.update(chunk);
    if (indexHash.digest("hex") !== query.subarray(80, 112).toString("hex"))
      throw new Error("Query index content hash mismatch");
    Object.assign(result.query, {
      headerBytes: 128,
      graphBytes: queryBytes,
      clusterBytes: clusters * 8,
      primitiveMapBytes: 0,
      vertexMapBytes: 0,
      leafPrimitiveMapBytes: 0,
      parentPrimitiveMapBytes: 0,
      leafVertexMapBytes: 0,
      parentVertexMapBytes: 0,
      childrenBytes: 0,
      rootsBytes: 0,
      minimumBytes: 0,
      pageMappingBytes: queryPages * 48,
      decodedBytes: queryBytes,
      encodedBytes: queryBytes
    });
    const controlOffset = u64(256), controlBytes = u64(264);
    if (controlOffset !== Math.ceil((queryOffset + queryBytes) / 16) * 16 || controlBytes < 64)
      throw new Error("Invalid G5 control directory extent");
    const control = await read(controlOffset, 64);
    if (control.readUInt32LE(0) !== 0x3543474f || control.readUInt32LE(4) !== 5 ||
        control.readUInt32LE(8) !== controlBytes || control.readUInt32LE(12) !== queryGroups ||
        control.readUInt32LE(16) !== clusters || controlBytes !== 64 + queryGroups * 80 + clusters * 16)
      throw new Error("Invalid G5 control directory counts");
    const blockOffset = Math.ceil((controlOffset + controlBytes) / 16) * 16,
      blockBytes = result.pageCount * 128;
    // GI P2-1 mesh SDF directory follows the block directory; its pages follow the geometry blocks.
    const sdfOffset = u64(272),
      sdfBytes = u64(280);
    if ((sdfOffset === 0) !== (sdfBytes === 0) || (sdfBytes && sdfOffset !== Math.ceil((blockOffset + blockBytes) / 16) * 16))
      throw new Error("Invalid mesh SDF section extent");
    const beforeVegetation = sdfBytes ? sdfOffset + sdfBytes : blockOffset + blockBytes;
    // OEGPACK 7: the vegetation section directory follows the mesh SDF (or block) directory.
    if (vegetationBytes && vegetationOffset !== Math.ceil(beforeVegetation / 16) * 16)
      throw new Error("Invalid vegetation section extent");
    if (Math.ceil((vegetationBytes ? vegetationOffset + vegetationBytes : beforeVegetation) / 256) * 256 !== prefix)
      throw new Error("Invalid block directory extent");
    result.vegetationSectionBytes = vegetationBytes;
    result.directoryBytes += blockBytes + controlBytes + sdfBytes + vegetationBytes;
    result.packagingBytes +=
      prefix - queryOffset - queryBytes - controlBytes - blockBytes - sdfBytes - vegetationBytes;
    const readSection = async (at, bytes) => {
      if (bytes <= 524288) return read(at, bytes);
      if (bytes > 64 * 1024 ** 2) throw new Error("Pack accounting section exceeds 64 MiB");
      const out = Buffer.allocUnsafe(bytes);
      for (let done = 0; done < bytes; done += 524288) {
        const chunk = Math.min(524288, bytes - done);
        (await read(at + done, chunk)).copy(out, done);
      }
      return out;
    };
    const sdfSection = sdfBytes
      ? decodeMeshSdfSectionV1(
          (({ buffer, byteOffset, byteLength }) => new DataView(buffer, byteOffset, byteLength))(await readSection(sdfOffset, sdfBytes)),
          result.assetCount
        )
      : null;
    result.meshSdf = {
      sectionBytes: sdfBytes,
      bricks: sdfSection?.brickCount ?? 0,
      pages: sdfSection?.pageCount ?? 0,
      encodedBytes: 0,
      decodedBytes: 0
    };
    const blockName = (kind) => (kind === 0 ? "geometry" : kind === 1 ? "query" : "mesh-sdf");
    const blockTitle = (kind) => (kind === 0 ? "Geometry" : kind === 1 ? "Query" : "Mesh SDF");
    const readBlock = async (record, kind, id, expected) => {
      const at = requireCount(Number(record.readBigUInt64LE(32)), "block offset"),
        encodedBytes = record.readUInt32LE(40),
        decodedBytes = record.readUInt32LE(44),
        codec = record.readUInt32LE(48);
      if (
        at !== expected ||
        record.readUInt32LE(56) !== kind ||
        record.readUInt32LE(60) !== id ||
        !encodedBytes ||
        encodedBytes > 524288 ||
        !decodedBytes ||
        decodedBytes > (kind ? 524288 : PAGE_BYTES) ||
        ![0, 1, 2].includes(codec) ||
        (codec === 0 && encodedBytes !== decodedBytes)
      )
        throw new Error("Invalid asset block extent");
      const encoded = await read(at, encodedBytes);
      if (
        crc32(encoded) !== record.readUInt32LE(52) ||
        createHash("sha256").update(encoded).digest("hex") !== record.subarray(0, 32).toString("hex")
      )
        throw new Error("Asset block identity mismatch");
      const decoded =
        codec === 0
          ? encoded
          : codec === 2
            ? await decodeMeshTransport(encoded, decodedBytes)
            : zstdDecompressSync(encoded, { maxOutputLength: decodedBytes });
      if (decoded.length !== decodedBytes) throw new Error("Block decode extent mismatch");
      result.transport ??= {};
      const transport = (result.transport[`${blockName(kind)}/${codec}`] ??= {
        blocks: 0,
        encodedBytes: 0,
        decodedBytes: 0
      });
      transport.blocks++;
      transport.encodedBytes += encodedBytes;
      transport.decodedBytes += decodedBytes;
      if (codec === 2)
        remark?.({
          object: `${blockTitle(kind)} page ${id}`,
          action: "exact-transport",
          decision: "encoded",
          evidence: "measured",
          reason:
            "Pinned meshlet codec and Zstd transport includes inverse cyclic corner rotations and exact residual attributes",
          before: { logicalBytes: decodedBytes },
          after: { physicalBytes: encodedBytes }
        });
      else
        remark?.({
          object: `${blockTitle(kind)} page ${id}`,
          action: "exact-transport",
          decision: "retained",
          evidence: "derived",
          reason:
            "Raw/Zstd retained; the complete checksummed meshlet transport candidate must be strictly smaller to be selected",
          before: { logicalBytes: decodedBytes },
          after: { physicalBytes: encodedBytes }
        });
      blob?.(record.subarray(0, 32).toString("hex"), encodedBytes, blockName(kind));
      return { at, encodedBytes, decodedBytes, decoded };
    };
    // Authenticate the same metadata prefix as the writer, with its hash field zeroed.
    const metadataHash = createHash("sha256");
    const zeroedHeader = Buffer.from(header);
    zeroedHeader.fill(0, 176, 208);
    metadataHash.update(zeroedHeader);
    if (prefix > HEADER_BYTES) for await (const bytes of stream(HEADER_BYTES, prefix - 1)) metadataHash.update(bytes);
    if (metadataHash.digest("hex") !== result.productHash) throw new Error("Pack metadata identity mismatch");
    for (let asset = 0; asset < result.assetCount; asset++) {
      const record = await read(u64(72) + asset * 128, 128);
      result.sourceTriangles += record.readUInt32LE(104);
    }
    const formats = await read(u64(112), u32(60) * 16);
    const seenFormats = new Set();
    // Pages can interleave groups from different assets. firstGroup/groupCount
    // summarize membership; they do not declare a contiguous group-ID range.
    const groupCount = u32(52),
      indexBytes = groupCount * 4 + result.pageCount * 8;
    if (indexBytes > 32 * 1024 * 1024) throw new Error("Geometry accounting group index exceeds 32 MiB");
    const nextGroup = new Int32Array(groupCount).fill(-1);
    const heads = new Int32Array(result.pageCount).fill(-1),
      tails = new Int32Array(result.pageCount).fill(-1);
    for (let begin = 0; begin < groupCount; begin += 16384) {
      const count = Math.min(16384, groupCount - begin),
        records = await read(u64(96) + begin * 16, count * 16);
      for (let index = 0; index < count; index++) {
        const page = records.readUInt32LE(index * 16),
          group = begin + index;
        if (page >= result.pageCount) throw new Error("Group page is outside its directory");
        if (tails[page] === -1) heads[page] = group;
        else nextGroup[tails[page]] = group;
        tails[page] = group;
      }
    }
    result.accountingIndexBytes = indexBytes;
    let previous = prefix,
      groupsRead = 0;
    for (let page = 0; page < result.pageCount; page++) {
      const record = await read(u64(104) + page * 32, 32);
      const first = record.readUInt32LE(16),
        count = record.readUInt32LE(20);
      if (!count || first !== heads[page]) throw new Error("Invalid page membership");
      const blocks = await read(blockOffset + page * 128, 128);
      const geometry = await readBlock(blocks.subarray(0, 64), 0, page, previous);
      const { encodedBytes, decodedBytes, decoded } = geometry;
      if (decodedBytes !== record.readUInt32LE(24)) throw new Error("Page prefix mismatch");
      const identities = await readBlock(blocks.subarray(64), 1, page, geometry.at + encodedBytes);
      const queryPage = identities.decoded;
      const declared = await read(queryOffset + query.readUInt32LE(72) + page * 48, 48);
      if (
        createHash("sha256").update(queryPage).digest("hex") !== declared.subarray(0, 32).toString("hex") ||
        queryPage.length !== declared.readUInt32LE(32) ||
        queryPage.readUInt32LE(0) !== 0x3550514f
      )
        throw new Error("Query page hash mismatch");
      result.query.decodedBytes += queryPage.length;
      result.query.encodedBytes += identities.encodedBytes;
      const recordCount = queryPage.readUInt32LE(12),
        data = queryPage.readUInt32LE(24);
      for (let c = 0; c < recordCount; c++) {
        const at = 64 + c * 20,
          cluster = queryPage.readUInt32LE(at);
        const clusterRecord = await read(queryOffset + query.readUInt32LE(68) + cluster * 8, 8);
        const leaf = clusterRecord.readUInt32LE(0) === 0xffffffff,
          packed = clusterRecord.readUInt32LE(4);
        for (const [column, name, n] of [
          [0, "Primitive", packed & 65535],
          [1, "Vertex", packed >>> 16]
        ]) {
          const mode = queryPage.readUInt32LE(at + 4 + column * 8),
            physical = mode === 1 ? n * 4 : 0;
          result.query[(leaf ? "leaf" : "parent") + name + "MapBytes"] += physical;
          result.query[name === "Primitive" ? "primitiveMapBytes" : "vertexMapBytes"] += physical;
        }
      }
      previous = identities.at + identities.encodedBytes;
      const ids = [];
      for (let group = heads[page]; group !== -1; group = nextGroup[group]) ids.push(group);
      if (ids.length !== count) throw new Error("Page group summary omits actual membership");
      const identity = createHash("sha256").update("EENGINE-GEOMETRY-PAGE-IDENTITY-V1");
      const word = Buffer.alloc(4);
      word.writeUInt32LE(count);
      identity.update(word);
      const lods = new Set();
      let end = 0,
        payloadSum = 0;
      for (let local = 0; local < count; local++) {
        const group = ids[local],
          directory = await read(u64(96) + group * 16, 16);
        const begin = directory.readUInt32LE(4),
          bytes = directory.readUInt32LE(8);
        if (
          directory.readUInt32LE(0) !== page ||
          begin < end ||
          begin % 16 ||
          bytes < 64 ||
          bytes > decoded.length - begin
        )
          throw new Error("Invalid group extent");
        const data = decoded.subarray(begin, begin + bytes),
          formatId = data.readUInt8(47);
        if (formatId >= u32(60) || data.readUInt32LE(60) !== bytes)
          throw new Error("Invalid group format/length");
        const key = Buffer.alloc(8);
        key.writeUInt32LE(group);
        key.writeUInt32LE(bytes, 4);
        identity.update(key).update(createHash("sha256").update(data).digest());
        const row = geometryCounts(),
          lod = data.readUInt8(46),
          meshlets = data.readUInt16LE(44),
          f = formatId * 16;
        const format = (() => {
          try {
            return decodeVertexFormatV5(new DataView(formats.buffer, formats.byteOffset, formats.byteLength), f);
          } catch {
            throw new Error("Unsupported geometry vertex representation");
          }
        })();
        const mask = format.attributeMask,
          sign = format.tangentSignEncoding;
        if (!seenFormats.has(formatId)) {
          seenFormats.add(formatId);
          for (const [bit, name] of [
            [4, "tangent"],
            [8, "uv0"],
            [16, "uv1"],
            [32, "color"]
          ])
            if (mask & bit) {
              remark?.({
                object: `${result.productHash}/format/${formatId}/${name}`,
                decision: "retained",
                consumer: "current geometry attribute stream",
                reason:
                  "Material Usage emission retains this attribute for a live consumer; source/usage remarks identify the owner",
                evidence: "measured"
              });
            }
        }
        const meshletAt = data.readUInt32LE(48),
          triangleAt = data.readUInt32LE(52),
          vertexAt = data.readUInt32LE(56);
        if (
          !meshlets ||
          meshlets > 128 ||
          meshletAt !== 64 ||
          meshletAt + meshlets * layout.meshletHeaderBytes > triangleAt ||
          triangleAt > vertexAt ||
          vertexAt > bytes
        )
          throw new Error("Invalid group sections");
        Object.assign(row, {
          groups: 1,
          meshlets,
          groupHeaderBytes: 64,
          meshletHeaderBytes: meshlets * layout.meshletHeaderBytes,
          payloadBytes: bytes
        });
        let triangleCursor = triangleAt,
          vertexCursor = vertexAt;
        const groupView = new DataView(data.buffer, data.byteOffset, data.byteLength);
        for (let m = 0; m < meshlets; m++) {
          const ma = meshletAt + m * layout.meshletHeaderBytes;
          const meshlet = decodeMeshletHeaderV5(groupView, ma);
          const vertices = meshlet.vertexCount,
            triangles = meshlet.triangleCount;
          const wide = (meshlet.flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0;
          const signBytes = sign === 1 ? Math.ceil(vertices / 8) : sign === 2 ? vertices * 2 : 0;
          const vertexBytes = geometryMeshletVertexBytesV5(vertices, format, wide);
          if (
            !vertices ||
            vertices > 128 ||
            !triangles ||
            triangles > 128 ||
            meshlet.vertexByteOffset !== vertexCursor ||
            meshlet.vertexByteOffset + vertexBytes > bytes ||
            meshlet.triangleByteOffset < triangleAt ||
            meshlet.triangleByteOffset !== triangleCursor ||
            meshlet.triangleByteOffset + triangles * 3 > vertexAt ||
            geometryPositionHighOffsetV5(vertices, format) > vertexBytes
          )
            throw new Error("Invalid meshlet extent");
          const triangleStream = accountMeshletTriangleStreamV5(groupView, meshlet, vertexAt);
          triangleCursor += triangleStream.streamBytes;
          row.provokingBytes += triangleStream.provokingBytes;
          vertexCursor += vertexBytes;
          row.vertices += vertices;
          row.triangles += triangles;
          // V5 quantized position: u16 x|y stream, u16 z stream, optional u16×3 wide high words.
          row.positionBytes += vertices * (6 + (wide ? 6 : 0));
          row.normalBytes += vertices * 4;
          row.tangentBytes += mask & 4 ? vertices * 4 : 0;
          row.tangentSignBytes += signBytes;
          row.uv0Bytes += mask & 8 ? vertices * 4 : 0;
          row.uv1Bytes += mask & 16 ? vertices * 4 : 0;
          row.colorBytes += mask & 32 ? vertices * 4 : 0;
          row.vertexBytes += vertexBytes;
          row.triangleBytes += triangles * 3;
        }
        const attributes =
          row.positionBytes +
          row.normalBytes +
          row.tangentBytes +
          row.tangentSignBytes +
          row.uv0Bytes +
          row.uv1Bytes +
          row.colorBytes;
        row.vertexAlignmentBytes = row.vertexBytes - attributes;
        row.internalAlignmentBytes =
          bytes - attributes - row.triangleBytes - row.provokingBytes - row.meshletHeaderBytes - row.groupHeaderBytes;
        if (Math.ceil(triangleCursor / 16) * 16 !== vertexAt || Math.ceil(vertexCursor / 16) * 16 !== bytes)
          throw new Error("Group stream accounting disagrees with its layout");
        if (row.internalAlignmentBytes < 0) throw new Error("Geometry byte components overlap");
        const lodRow = (result.byLod[lod] ??= {
          ...geometryCounts(),
          encodedPageBytes: 0,
          decodedPageBytes: 0
        });
        addCounts(lodRow, row);
        addCounts(lod === 0 ? result.leaf : result.parent, row);
        lods.add(lod);
        end = begin + bytes;
        payloadSum += bytes;
      }
      if (!identity.digest().subarray(0, 16).equals(record.subarray(0, 16)))
        throw new Error("Page group identity mismatch");
      if (lods.size === 1) {
        const row = result.byLod[[...lods][0]];
        row.encodedPageBytes += encodedBytes;
        row.decodedPageBytes += decodedBytes;
      } else result.mixedLodEncodedBytes += encodedBytes;
      result.encodedPageBytes += encodedBytes;
      result.decodedPageBytes += decodedBytes;
      result.groupPayloadBytes += payloadSum;
      result.effectivePrefixBytes += end;
      result.pagePaddingBytes += PAGE_BYTES - payloadSum;
      result.tailPaddingBytes += decodedBytes - end;
      result.interGroupAlignmentBytes += end - payloadSum;
      if (record.readUInt32LE(28) & 1) {
        result.bootstrapEncodedBytes += encodedBytes;
        result.bootstrapDecodedBytes += decodedBytes;
        result.bootstrapPrefixBytes += end;
      }
      groupsRead += count;
    }
    for (let page = 0; page < result.meshSdf.pages; page++) {
      const directory = meshSdfSectionLayoutV1(result.assetCount, sdfSection.brickCount).pageDirectoryOffset;
      const record = await read(sdfOffset + directory + page * 64, 64);
      const block = await readBlock(record, 2, page, previous);
      if (block.decodedBytes !== sdfSection.pages[page].decodedBytes) throw new Error("Mesh SDF page extent mismatch");
      result.meshSdf.encodedBytes += block.encodedBytes;
      result.meshSdf.decodedBytes += block.decodedBytes;
      previous = block.at + block.encodedBytes;
    }
    if (
      previous !== size ||
      groupsRead !== u32(52) ||
      result.leaf.triangles !== result.sourceTriangles ||
      result.encodedPageBytes +
        result.query.encodedBytes +
        result.meshSdf.encodedBytes +
        result.hierarchyBytes +
        result.directoryBytes +
        result.packagingBytes !==
        size
    ) {
      throw new Error("Pack byte/source coverage reconciliation failed");
    }
    return result;
  } finally {
    await file?.close();
  }
}
