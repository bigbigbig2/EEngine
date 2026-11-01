import { open, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { crc32, zstdDecompressSync } from "node:zlib";

// Reuse the production layout source; this tool never creates or rewrites a pack.
const layout = JSON.parse(await readFile(new URL("./asset-core/geometry-layout-v4.json", import.meta.url), "utf8"));
const PAGE_BYTES = 262144;
const fields = ["groups", "meshlets", "vertices", "triangles", "positionBytes", "normalBytes",
  "tangentBytes", "tangentSignBytes", "uv0Bytes", "uv1Bytes", "colorBytes", "vertexBytes",
  "triangleBytes", "meshletHeaderBytes", "groupHeaderBytes", "vertexAlignmentBytes", "internalAlignmentBytes", "payloadBytes"];
export const geometryCounts = () => Object.fromEntries(fields.map((key) => [key, 0]));
export function addCounts(target, source) {
  for (const [key, value] of Object.entries(source)) {
    const sum = (target[key] ?? 0) + value;
    if (!Number.isSafeInteger(sum) || sum < 0) throw new Error(`Accounting overflow: ${key}`);
    target[key] = sum;
  }
}
function requireCount(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid accounting extent: ${label}`);
  return value;
}

/** A page and a small table slice at a time. No whole-pack or whole-query allocation. */
export async function inspectGeometryPack(path, { signal, blob, remark } = {}) {
  const file = await open(path, "r");
  try {
    const size = (await file.stat()).size;
    const read = async (at, bytes) => {
      signal?.throwIfAborted();
      requireCount(at, "offset"); requireCount(bytes, "length");
      if (bytes > PAGE_BYTES || bytes > size - at) throw new Error("Pack accounting read exceeds its bounded extent");
      const result = Buffer.alloc(bytes);
      let done = 0;
      while (done < bytes) {
        const { bytesRead } = await file.read(result, done, bytes - done, at + done);
        if (!bytesRead) throw new Error("Short pack accounting read");
        done += bytesRead;
      }
      return result;
    };
    const header = await read(0, 256);
    const u32 = (at) => header.readUInt32LE(at);
    const u64 = (at) => requireCount(Number(header.readBigUInt64LE(at)), "u64 offset");
    if (header.subarray(0, 8).toString("ascii") !== "OEGPACK\0" || u32(8) !== 4 || u32(12) !== 0 ||
        u32(16) !== 0x01020304 || u32(20) !== 256 || u32(28) !== PAGE_BYTES || u64(136) !== size) {
      throw new Error("Size accounting requires a complete current OEGPACK4");
    }
    const result = {
      fileBytes: size, encodedPageBytes: 0, decodedPageBytes: 0, effectivePrefixBytes: 0,
      groupPayloadBytes: 0, pagePaddingBytes: 0, tailPaddingBytes: 0, interGroupAlignmentBytes: 0,
      pageCount: u32(56), assetCount: u32(40), sourceTriangles: 0,
      hierarchyBytes: u32(48) * 48, directoryBytes: 0, packagingBytes: 256,
      bootstrapEncodedBytes: 0, bootstrapDecodedBytes: 0, bootstrapPrefixBytes: 0,
      recipeHash: header.subarray(144, 176).toString("hex"), productHash: header.subarray(176, 208).toString("hex"),
      leaf: geometryCounts(), parent: geometryCounts(), byLod: {}, query: {},
      mixedLodEncodedBytes: 0
    };
    let cursor = 256;
    for (const [offset, count, stride] of [[72, 40, 128], [80, 44, 4], [88, 48, 48],
      [96, 52, 16], [104, 56, 64], [120, 64, 4], [112, 60, 16]]) {
      const begin = u64(offset), bytes = u32(count) * stride;
      if (begin < cursor || begin % 16 || begin + bytes > u64(208)) throw new Error("Pack table extent is invalid");
      result.packagingBytes += begin - cursor;
      if (offset !== 88) result.directoryBytes += bytes;
      cursor = begin + bytes;
    }
    const queryOffset = u64(208), queryBytes = u64(216), prefix = u64(128);
    if (queryOffset !== cursor || queryBytes < 160 || queryBytes > prefix - queryOffset || prefix > size) {
      throw new Error("Pack Query extent is invalid");
    }
    const query = await read(queryOffset, 160);
    if (query.readUInt32LE(0) !== 0x3251474f || query.readUInt32LE(4) !== 3 ||
        query.readUInt32LE(8) !== 160 || query.readUInt32LE(12) !== queryBytes ||
        !query.subarray(16, 48).equals(header.subarray(144, 176))) throw new Error("Invalid current Query header");
    cursor = 160;
    for (const [name, countAt, offsetAt, stride] of [["assetBytes", 48, 72, 32], ["clusterBytes", 52, 76, 80],
      ["childrenBytes", 56, 80, 4], ["rootsBytes", 60, 84, 4], ["minimumBytes", 64, 88, 4],
      ["pageMappingBytes", 68, 92, 4], ["primitiveMapBytes", 96, 104, 4], ["vertexMapBytes", 100, 108, 4]]) {
      const bytes = query.readUInt32LE(countAt) * stride;
      if (query.readUInt32LE(offsetAt) !== cursor || bytes > queryBytes - cursor) throw new Error("Invalid Query table accounting");
      result.query[name] = bytes; cursor += bytes;
    }
    if (cursor !== queryBytes || query.readUInt32LE(48) !== result.assetCount) throw new Error("Query byte formula disagrees");
    Object.assign(result.query, { headerBytes: 160, decodedBytes: queryBytes, encodedBytes: queryBytes,
      graphBytes: 160 + result.query.assetBytes + result.query.childrenBytes + result.query.rootsBytes + result.query.minimumBytes + result.query.pageMappingBytes });
    Object.assign(result.query, { leafPrimitiveMapBytes: 0, parentPrimitiveMapBytes: 0, leafVertexMapBytes: 0, parentVertexMapBytes: 0 });
    const clusters = query.readUInt32LE(52), clusterOffset = queryOffset + query.readUInt32LE(76);
    let previousCluster = null;
    const finishCluster = (vertexEnd) => {
      if (!previousCluster) return;
      const { leaf, vertices, triangles } = previousCluster;
      if (vertexEnd <= vertices || vertexEnd - vertices > 128) throw new Error("Invalid Query vertex mapping extent");
      result.query[leaf ? "leafPrimitiveMapBytes" : "parentPrimitiveMapBytes"] += triangles * 4;
      result.query[leaf ? "leafVertexMapBytes" : "parentVertexMapBytes"] += (vertexEnd - vertices) * 4;
    };
    for (let begin = 0; begin < clusters; begin += 3276) {
      const count = Math.min(3276, clusters - begin), records = await read(clusterOffset + begin * 80, count * 80);
      for (let index = 0; index < count; index++) {
        const at = index * 80, vertices = records.readUInt32LE(at + 76);
        finishCluster(vertices);
        previousCluster = { vertices, triangles: records.readUInt32LE(at + 12), leaf: (records.readUInt32LE(at + 24) & 1) !== 0 };
      }
    }
    finishCluster(query.readUInt32LE(100));
    if (result.query.leafPrimitiveMapBytes + result.query.parentPrimitiveMapBytes !== result.query.primitiveMapBytes ||
        result.query.leafVertexMapBytes + result.query.parentVertexMapBytes !== result.query.vertexMapBytes) throw new Error("Query map component counts disagree");
    const queryHash = createHash("sha256");
    for await (const bytes of createReadStream(path, { start: queryOffset, end: queryOffset + queryBytes - 1, signal })) queryHash.update(bytes);
    blob?.(queryHash.digest("hex"), queryBytes, "query");
    result.packagingBytes += prefix - queryOffset - queryBytes;
    // Authenticate the same metadata prefix as the writer, with its hash field zeroed.
    const metadataHash = createHash("sha256");
    const zeroedHeader = Buffer.from(header); zeroedHeader.fill(0, 176, 208); metadataHash.update(zeroedHeader);
    if (prefix > 256) for await (const bytes of createReadStream(path, { start: 256, end: prefix - 1, signal })) metadataHash.update(bytes);
    if (metadataHash.digest("hex") !== result.productHash) throw new Error("Pack metadata identity mismatch");
    for (let asset = 0; asset < result.assetCount; asset++) {
      const record = await read(u64(72) + asset * 128, 128);
      result.sourceTriangles += record.readUInt32LE(104);
    }
    const formats = await read(u64(112), u32(60) * 16);
    const seenFormats = new Set();
    // Pages can interleave groups from different assets. firstGroup/groupCount
    // summarize membership; they do not declare a contiguous group-ID range.
    const groupCount = u32(52), indexBytes = groupCount * 4 + result.pageCount * 8;
    if (indexBytes > 32 * 1024 * 1024) throw new Error("Geometry accounting group index exceeds 32 MiB");
    const nextGroup = new Int32Array(groupCount).fill(-1);
    const heads = new Int32Array(result.pageCount).fill(-1), tails = new Int32Array(result.pageCount).fill(-1);
    for (let begin = 0; begin < groupCount; begin += 16384) {
      const count = Math.min(16384, groupCount - begin), records = await read(u64(96) + begin * 16, count * 16);
      for (let index = 0; index < count; index++) {
        const page = records.readUInt32LE(index * 16), group = begin + index;
        if (page >= result.pageCount) throw new Error("Group page is outside its directory");
        if (tails[page] === -1) heads[page] = group;
        else nextGroup[tails[page]] = group;
        tails[page] = group;
      }
    }
    result.accountingIndexBytes = indexBytes;
    let previous = prefix, groupsRead = 0;
    for (let page = 0; page < result.pageCount; page++) {
      const record = await read(u64(104) + page * 64, 64);
      const at = requireCount(Number(record.readBigUInt64LE(0)), "page offset"), encodedBytes = record.readUInt32LE(8);
      const codec = record.readUInt32LE(24), first = record.readUInt32LE(16), count = record.readUInt32LE(20);
      if (at !== previous || !encodedBytes || encodedBytes > PAGE_BYTES || record.readUInt32LE(12) !== PAGE_BYTES ||
          ![0, 1].includes(codec) || !count || count > PAGE_BYTES / 64 || first !== heads[page]) {
        throw new Error("Invalid page accounting extent/codec");
      }
      const encoded = await read(at, encodedBytes);
      if (crc32(encoded) !== record.readUInt32LE(48)) throw new Error("Page checksum mismatch");
      const decoded = codec === 0 ? encoded : zstdDecompressSync(encoded, { maxOutputLength: PAGE_BYTES });
      if (decoded.length !== PAGE_BYTES) throw new Error("Decoded page size mismatch");
      blob?.(createHash("sha256").update(encoded).digest("hex"), encodedBytes, "geometry");
      const ids = [];
      for (let group = heads[page]; group !== -1; group = nextGroup[group]) ids.push(group);
      if (ids.length !== count) throw new Error("Page group summary omits actual membership");
      const identity = createHash("sha256").update("EENGINE-GEOMETRY-PAGE-IDENTITY-V1");
      const word = Buffer.alloc(4); word.writeUInt32LE(count); identity.update(word);
      const lods = new Set(); let end = 0, payloadSum = 0;
      for (let local = 0; local < count; local++) {
        const group = ids[local], directory = await read(u64(96) + group * 16, 16);
        const begin = directory.readUInt32LE(4), bytes = directory.readUInt32LE(8);
        if (directory.readUInt32LE(0) !== page || begin < end || begin % 16 || bytes < 64 || bytes > decoded.length - begin) throw new Error("Invalid group extent");
        const data = decoded.subarray(begin, begin + bytes), formatId = data.readUInt8(47);
        if (formatId >= u32(60) || data.readUInt32LE(60) !== bytes) throw new Error("Invalid group format/length");
        const key = Buffer.alloc(8); key.writeUInt32LE(group); key.writeUInt32LE(bytes, 4);
        identity.update(key).update(createHash("sha256").update(data).digest());
        const row = geometryCounts(), lod = data.readUInt8(46), meshlets = data.readUInt16LE(44), f = formatId * 16;
        const mask = formats.readUInt16LE(f + 2), sign = formats.readUInt8(f + 11), stride = formats.readUInt16LE(f);
        const expectedStride = 16 + [4, 8, 16, 32].filter((bit) => mask & bit).length * 4 + (sign === 2 ? 2 : 0);
        if ((mask & 3) !== 3 || mask & ~63 || formats.readUInt8(f + 10) !== 2 || stride !== expectedStride ||
            (mask & 4 ? ![1, 2].includes(sign) : sign !== 0)) throw new Error("Unsupported geometry vertex representation");
        if (!seenFormats.has(formatId)) {
          seenFormats.add(formatId);
          for (const [bit, name] of [[4, "tangent"], [8, "uv0"], [16, "uv1"], [32, "color"]]) if (mask & bit) {
            remark?.({ object: `${result.productHash}/format/${formatId}/${name}`, decision: "retained", consumer: "current geometry attribute stream",
              reason: "Material Usage IR is not emitted yet; product presence alone cannot prove a dead consumer", evidence: "measured" });
          }
        }
        const meshletAt = data.readUInt32LE(48), triangleAt = data.readUInt32LE(52), vertexAt = data.readUInt32LE(56);
        if (!meshlets || meshlets > 128 || meshletAt !== 64 || meshletAt + meshlets * layout.meshletHeaderBytes > triangleAt ||
            triangleAt > vertexAt || vertexAt > bytes) throw new Error("Invalid group sections");
        Object.assign(row, { groups: 1, meshlets, groupHeaderBytes: 64, meshletHeaderBytes: meshlets * layout.meshletHeaderBytes, payloadBytes: bytes });
        let triangleCursor = triangleAt, vertexCursor = vertexAt;
        for (let m = 0; m < meshlets; m++) {
          const ma = meshletAt + m * layout.meshletHeaderBytes;
          const vertices = data.readUInt8(ma), triangles = data.readUInt8(ma + 1);
          const signBytes = sign === 1 ? Math.ceil(vertices / 8) : sign === 2 ? vertices * 2 : 0;
          const vertexBytes = Math.ceil((vertices * stride + (sign === 1 ? signBytes : 0)) / 4) * 4;
          if (!vertices || vertices > 128 || !triangles || data.readUInt32LE(ma + 4) !== vertexCursor ||
              data.readUInt32LE(ma + 4) + vertexBytes > bytes || data.readUInt32LE(ma + 8) < triangleAt ||
              data.readUInt32LE(ma + 8) !== triangleCursor || data.readUInt32LE(ma + 8) + triangles * 3 > vertexAt) throw new Error("Invalid meshlet extent");
          triangleCursor += Math.ceil(triangles * 3 / 4) * 4; vertexCursor += vertexBytes;
          row.vertices += vertices; row.triangles += triangles;
          row.positionBytes += vertices * 12; row.normalBytes += vertices * 4;
          row.tangentBytes += mask & 4 ? vertices * 4 : 0; row.tangentSignBytes += signBytes;
          row.uv0Bytes += mask & 8 ? vertices * 4 : 0; row.uv1Bytes += mask & 16 ? vertices * 4 : 0;
          row.colorBytes += mask & 32 ? vertices * 4 : 0; row.vertexBytes += vertexBytes;
          row.triangleBytes += triangles * 3;
        }
        const attributes = row.positionBytes + row.normalBytes + row.tangentBytes + row.tangentSignBytes + row.uv0Bytes + row.uv1Bytes + row.colorBytes;
        row.vertexAlignmentBytes = row.vertexBytes - attributes;
        row.internalAlignmentBytes = bytes - attributes - row.triangleBytes - row.meshletHeaderBytes - row.groupHeaderBytes;
        if (Math.ceil(triangleCursor / 16) * 16 !== vertexAt || Math.ceil(vertexCursor / 16) * 16 !== bytes) throw new Error("Group stream accounting disagrees with its layout");
        if (row.internalAlignmentBytes < 0) throw new Error("Geometry byte components overlap");
        const lodRow = result.byLod[lod] ??= { ...geometryCounts(), encodedPageBytes: 0, decodedPageBytes: 0 };
        addCounts(lodRow, row); addCounts(lod === 0 ? result.leaf : result.parent, row);
        lods.add(lod); end = begin + bytes; payloadSum += bytes;
      }
      if (!identity.digest().subarray(0, 16).equals(record.subarray(32, 48))) throw new Error("Page group identity mismatch");
      if (lods.size === 1) {
        const row = result.byLod[[...lods][0]]; row.encodedPageBytes += encodedBytes; row.decodedPageBytes += PAGE_BYTES;
      } else result.mixedLodEncodedBytes += encodedBytes;
      result.encodedPageBytes += encodedBytes; result.decodedPageBytes += PAGE_BYTES;
      result.groupPayloadBytes += payloadSum; result.effectivePrefixBytes += end; result.pagePaddingBytes += PAGE_BYTES - payloadSum;
      result.tailPaddingBytes += PAGE_BYTES - end; result.interGroupAlignmentBytes += end - payloadSum;
      if (record.readUInt32LE(28) & 1) {
        result.bootstrapEncodedBytes += encodedBytes; result.bootstrapDecodedBytes += PAGE_BYTES; result.bootstrapPrefixBytes += end;
      }
      previous += encodedBytes; groupsRead += count;
    }
    if (previous !== size || groupsRead !== u32(52) || result.leaf.triangles !== result.sourceTriangles ||
        result.encodedPageBytes + result.query.encodedBytes + result.hierarchyBytes + result.directoryBytes + result.packagingBytes !== size) {
      throw new Error("Pack byte/source coverage reconciliation failed");
    }
    return result;
  } finally {
    await file.close();
  }
}
