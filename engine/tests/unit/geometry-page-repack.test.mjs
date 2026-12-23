import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeProvokingMeshlet8BitDirect,
  generateProvokingMeshlet8Bit,
  offlineProvokingBlobBytes,
  packOfflineProvokingTrianglesU32,
  provokingMeshletExtraWords,
  writeProvokingMeshletTables
} from "../../.test-dist/geometry/ProvokingMeshlet8Bit.js";
import {
  decodeMeshletHeaderV5,
  decodeMeshletPositionsV5,
  encodeMeshletHeaderV5,
  encodeVertexFormatV5,
  geometryMeshletVertexBytesV5,
  geometryPositionHighOffsetV5,
  geometryVertexFormatV5,
  GEOMETRY_V5_MESHLET_FLAGS,
  GEOMETRY_V5_MESHLET_HEADER_BYTES
} from "../../.test-dist/assets/GeometryAbiV5.js";
import {
  prepareResidentClusterPage,
  prepareResidentClusterPageSync
} from "../../.test-dist/assets/geometry-product/ResidentClusterPage.js";
import { computeResidentClusterCone, HOT_CULL_CLUSTER_WORDS, HOT_RASTER_CLUSTER_WORDS } from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";

function makeDeterministicMesh(triCount, vertCount, seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const tris = new Uint8Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const a = next() % vertCount;
    let b = (a + 1 + (next() % Math.max(1, vertCount - 1))) % vertCount;
    let c = (b + 1 + (next() % Math.max(1, vertCount - 1))) % vertCount;
    if (c === a && vertCount >= 3) c = (a + 2) % vertCount;
    tris[t * 3] = a;
    tris[t * 3 + 1] = b;
    tris[t * 3 + 2] = c;
  }
  return tris;
}

function makeReferenceProvokingWords(tris, triCount, vertCount) {
  const ref = generateProvokingMeshlet8Bit(tris, triCount, vertCount);
  const extraWords = provokingMeshletExtraWords(ref.triangleCount, ref.totalSlots);
  const buf = new ArrayBuffer((triCount + extraWords) * 4);
  const view = new DataView(buf);
  for (let t = 0; t < triCount; t++) {
    const i0 = ref.rotatedTriangles[t * 3];
    const i1 = ref.rotatedTriangles[t * 3 + 1];
    const i2 = ref.rotatedTriangles[t * 3 + 2];
    const rot = ref.rotations[t] & 3;
    view.setUint32(t * 4, (i0 | (i1 << 8) | (i2 << 16) | (rot << 24)) >>> 0, true);
  }
  writeProvokingMeshletTables(view, triCount * 4, ref);
  return { words: new Uint32Array(buf), extraWords, ref };
}

test("encodeProvokingMeshlet8BitDirect is bit-exact with generateProvokingMeshlet8Bit + writeProvokingMeshletTables", () => {
  const cases = [
    [1, 3, 1],
    [2, 4, 2],
    [3, 5, 3],
    [7, 6, 4],     // forces cloned provoking vertices (T > V)
    [15, 16, 5],
    [16, 12, 6],
    [17, 17, 7],
    [63, 40, 8],
    [64, 64, 9],
    [127, 96, 10],
    [128, 128, 11], // max V5 cluster
    [128, 3, 12]    // extreme clone stress (128 tris on 3 verts)
  ];
  for (const [triCount, vertCount, seed] of cases) {
    const tris = makeDeterministicMesh(triCount, vertCount, seed);
    const padBefore = 7;
    const padded = new Uint8Array(padBefore + tris.length + 5);
    padded.fill(0xee);
    padded.set(tris, padBefore);

    const { words: expected, extraWords: expectedExtra, ref } = makeReferenceProvokingWords(tris, triCount, vertCount);

    const dstWordOffset = 5;
    const sentinel = 0xdeadbeef;
    const dst = new Uint32Array(dstWordOffset + triCount + expectedExtra + 4);
    dst.fill(sentinel);
    const actualExtra = encodeProvokingMeshlet8BitDirect(padded, padBefore, triCount, vertCount, dst, dstWordOffset);

    assert.equal(actualExtra, expectedExtra, `extraWords mismatch for T=${triCount}, V=${vertCount}`);
    for (let i = 0; i < dstWordOffset; i++) assert.equal(dst[i], sentinel, "underflow overwrite");
    for (let i = 0; i < expected.length; i++) {
      assert.equal(dst[dstWordOffset + i], expected[i], `word ${i} mismatch for T=${triCount}, V=${vertCount}`);
    }
    for (let i = dstWordOffset + expected.length; i < dst.length; i++) {
      assert.equal(dst[i], sentinel, "overflow overwrite");
    }

    // Verify cyclic CCW un-rotation recovers original (a,b,c) bit-exact for every triangle.
    for (let t = 0; t < triCount; t++) {
      const w = dst[dstWordOffset + t];
      const p0 = w & 0xff, p1 = (w >>> 8) & 0xff, p2 = (w >>> 16) & 0xff, rot = (w >>> 24) & 3;
      const a = tris[t * 3], b = tris[t * 3 + 1], c = tris[t * 3 + 2];
      if (rot === 0) assert.deepEqual([p0, p1, p2], [a, b, c]);
      else if (rot === 1) assert.deepEqual([p0, p1, p2], [b, c, a]);
      else if (rot === 2) assert.deepEqual([p0, p1, p2], [c, a, b]);
      else assert.fail(`invalid rotation code ${rot}`);
      assert.equal(ref.reorderTable[t], p0, "slot8 == localPrimitive recovers provoking vertex");
    }
  }
});

test("packOfflineProvokingTrianglesU32 matches per-triangle 3B+2bit unpack across unrolled and tail lengths", () => {
  for (const triCount of [1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 63, 127, 128]) {
    const rotTriOff = 13;
    const rotCodesOff = rotTriOff + ((triCount * 3 + 3) & ~3) + 4;
    const rotCodeBytes = ((triCount + 15) >>> 4) * 4;
    const pageU8 = new Uint8Array(rotCodesOff + rotCodeBytes + 8);
    const tris = makeDeterministicMesh(triCount, Math.max(3, Math.min(128, triCount)), triCount * 97);
    pageU8.set(tris, rotTriOff);
    for (let t = 0; t < triCount; t++) {
      const rot = (t * 5 + 1) % 3;
      pageU8[rotCodesOff + (t >>> 2)] |= rot << ((t & 3) * 2);
    }
    const dstOff = 3;
    const actual = new Uint32Array(dstOff + triCount + 2).fill(0x55aa55aa);
    packOfflineProvokingTrianglesU32(pageU8, rotTriOff, rotCodesOff, triCount, actual, dstOff);
    assert.equal(actual[dstOff - 1], 0x55aa55aa);
    assert.equal(actual[dstOff + triCount], 0x55aa55aa);
    for (let t = 0; t < triCount; t++) {
      const i0 = pageU8[rotTriOff + t * 3];
      const i1 = pageU8[rotTriOff + t * 3 + 1];
      const i2 = pageU8[rotTriOff + t * 3 + 2];
      const rot = (pageU8[rotCodesOff + (t >>> 2)] >>> ((t & 3) * 2)) & 3;
      const expected = (i0 | (i1 << 8) | (i2 << 16) | (rot << 24)) >>> 0;
      assert.equal(actual[dstOff + t], expected, `offline tri ${t} mismatch for T=${triCount}`);
    }
  }
});

test("prepareResidentClusterPageSync matches offline provoking, wide odd-vertex alignment, and cone reference", async () => {
  // Construct a synthetic 1-page product with 1 group + 2 meshlets:
  //   meshlet 0: widePosition + offlineProvoking + odd vertexCount=5 (odd srcHighBase with tangentSignEncoding=1!)
  //   meshlet 1: standard position + runtime provoking + attributeMask=63 (24B AoS stride)
  const format = geometryVertexFormatV5(63, 1, -10);
  const vertexFormats = new Uint8Array(16);
  encodeVertexFormatV5(new DataView(vertexFormats.buffer), 0, format);

  const m0Verts = 5; // odd vertexCount -> ceil(5/8)=1 byte tangent sign -> srcHighBase is odd!
  const m0TrisRaw = new Uint8Array([0, 1, 2, 0, 2, 3, 0, 3, 4]);
  const m0TrisCount = 3;
  const m0Prov = generateProvokingMeshlet8Bit(m0TrisRaw, m0TrisCount, m0Verts);
  const m0TriBlobBytes = offlineProvokingBlobBytes(m0TrisCount, m0Prov.totalSlots);

  const m1Verts = 4;
  const m1TrisRaw = new Uint8Array([0, 1, 2, 0, 2, 3]);
  const m1TrisCount = 2;
  const m1TriBlobBytes = (m1TrisCount * 3 + 3) & ~3;

  const headerEnd = 64 + 2 * GEOMETRY_V5_MESHLET_HEADER_BYTES;
  const triStart = Math.ceil(headerEnd / 16) * 16;
  const m0TriOff = triStart;
  const m1TriOff = m0TriOff + m0TriBlobBytes;
  const vertStart = Math.ceil((m1TriOff + m1TriBlobBytes) / 16) * 16;
  const m0VertBytes = geometryMeshletVertexBytesV5(m0Verts, format, true);
  const m1VertBytes = geometryMeshletVertexBytesV5(m1Verts, format, false);
  const m0VertOff = vertStart;
  const m1VertOff = m0VertOff + m0VertBytes;
  const payloadBytes = Math.ceil((m1VertOff + m1VertBytes) / 16) * 16;

  const pageBuf = new ArrayBuffer(payloadBytes);
  const pageView = new DataView(pageBuf);
  const pageU8 = new Uint8Array(pageBuf);

  // GroupHeaderV4
  pageView.setUint16(44, 2, true); // meshletCount
  pageView.setUint8(46, 0); // lodLevel
  pageView.setUint8(47, 0); // vertexFormatId
  pageView.setUint32(48, 64, true); // meshletHeaderOffset
  pageView.setUint32(52, triStart, true);
  pageView.setUint32(56, vertStart, true);
  pageView.setUint32(60, payloadBytes, true);

  // Meshlet 0 header (widePosition + offline provoking)
  const m0Header = {
    vertexCount: m0Verts,
    triangleCount: m0TrisCount,
    flags: GEOMETRY_V5_MESHLET_FLAGS.opaque | GEOMETRY_V5_MESHLET_FLAGS.widePosition | GEOMETRY_V5_MESHLET_FLAGS.provoking8Bit,
    vertexByteOffset: m0VertOff,
    triangleByteOffset: m0TriOff,
    refineGroupId: 0xffffffff,
    materialId: 7,
    bboxMin: [0, 0, 0],
    bboxMax: [100, 100, 100],
    positionOrigin: [-500, 1200, -300]
  };
  encodeMeshletHeaderV5(pageView, 64, m0Header);

  // Meshlet 1 header (standard + runtime provoking)
  const m1Header = {
    vertexCount: m1Verts,
    triangleCount: m1TrisCount,
    flags: GEOMETRY_V5_MESHLET_FLAGS.opaque,
    vertexByteOffset: m1VertOff,
    triangleByteOffset: m1TriOff,
    refineGroupId: 0xffffffff,
    materialId: 11,
    bboxMin: [0, 0, 0],
    bboxMax: [10, 10, 10],
    positionOrigin: [10, 20, 30]
  };
  encodeMeshletHeaderV5(pageView, 64 + GEOMETRY_V5_MESHLET_HEADER_BYTES, m1Header);

  // Write meshlet 0 offline provoking blob
  pageU8.set(m0Prov.rotatedTriangles, m0TriOff);
  let pCur = m0TriOff + ((m0TrisCount * 3 + 3) & ~3);
  pageView.setUint32(pCur, (m0Prov.totalSlots | (m0Prov.clonedProvokingCount << 16)) >>> 0, true);
  pCur += 4;
  pCur += writeProvokingMeshletTables(pageView, pCur, m0Prov);
  let rotWord = 0;
  for (let t = 0; t < m0TrisCount; t++) rotWord |= (m0Prov.rotations[t] & 3) << (t * 2);
  pageView.setUint32(pCur, rotWord >>> 0, true);

  // Write meshlet 1 raw triangles
  pageU8.set(m1TrisRaw, m1TriOff);

  // Populate meshlet 0 wide vertices (non-planar fan with wide high words + negative/positive tangent sign bits)
  const m0Coords = [
    [100, 200, 300],
    [70000, 250, 310],
    [70500, 68000, 330],
    [150, 69000, 66000],
    [300, 400, 132000]
  ];
  const m0SignOff = m0VertOff + m0Verts * format.streamBytesPerVertex;
  const m0HighOff = m0VertOff + geometryPositionHighOffsetV5(m0Verts, format);
  assert.equal(m0HighOff & 1, 1, "expected odd srcHighBase for odd vertexCount=5 with bitmask tangent sign");
  pageU8[m0SignOff] = 0b01010; // v1, v3 negative sign
  for (let v = 0; v < m0Verts; v++) {
    const [x, y, z] = m0Coords[v];
    pageView.setUint32(m0VertOff + v * 4, ((x & 0xffff) | ((y & 0xffff) << 16)) >>> 0, true);
    pageView.setUint16(m0VertOff + format.positionZOffset * m0Verts + v * 2, z & 0xffff, true);
    pageView.setUint16(m0HighOff + v * 6, x >>> 16, true);
    pageView.setUint16(m0HighOff + v * 6 + 2, y >>> 16, true);
    pageView.setUint16(m0HighOff + v * 6 + 4, z >>> 16, true);
    pageView.setUint32(m0VertOff + format.normalOffset * m0Verts + v * 4, 0x11110000 + v, true);
    pageView.setUint32(m0VertOff + format.tangentOffset * m0Verts + v * 4, 0x22220000 + v, true);
    pageView.setUint32(m0VertOff + format.uv0Offset * m0Verts + v * 4, 0x33330000 + v, true);
    pageView.setUint32(m0VertOff + format.uv1Offset * m0Verts + v * 4, 0x44440000 + v, true);
    pageView.setUint32(m0VertOff + format.colorOffset * m0Verts + v * 4, 0x55550000 + v, true);
  }

  // Populate meshlet 1 standard vertices
  const m1Coords = [[0, 0, 0], [1000, 0, 0], [1000, 1000, 50], [0, 1000, 100]];
  for (let v = 0; v < m1Verts; v++) {
    const [x, y, z] = m1Coords[v];
    pageView.setUint32(m1VertOff + v * 4, ((x & 0xffff) | ((y & 0xffff) << 16)) >>> 0, true);
    pageView.setUint16(m1VertOff + format.positionZOffset * m1Verts + v * 2, z & 0xffff, true);
  }

  // Minimal valid GeometryProductDescriptorV1 tables needed by prepareResidentClusterPage
  const assetRecords = new Uint8Array(128);
  const arV = new DataView(assetRecords.buffer);
  arV.setUint32(88, 0, true); // groupBegin=0
  arV.setUint32(92, 1, true); // groupCount=1
  const groupDirectory = new Uint8Array(16);
  const gdV = new DataView(groupDirectory.buffer);
  gdV.setUint32(8, payloadBytes, true);
  gdV.setUint32(12, 1, true); // GROUP_BOOTSTRAP flag for root group
  const pageRecords = new Uint8Array(32);
  const prV = new DataView(pageRecords.buffer);
  prV.setUint32(16, 0, true);
  prV.setUint32(20, 1, true);
  prV.setUint32(24, payloadBytes, true);

  // Minimal valid G5 controlIndex (64B header + 1 group * 80B + 2 clusters * 16B)
  const controlBytes = 64 + 80 + 2 * 16;
  const controlIndex = new Uint8Array(controlBytes);
  const cv = new DataView(controlIndex.buffer);
  cv.setUint32(0, 0x3543474f, true); // 'OGC5'
  cv.setUint32(4, 5, true);
  cv.setUint32(8, controlBytes, true);
  cv.setUint32(12, 1, true); // groupCount
  cv.setUint32(16, 2, true); // clusterCount
  cv.setUint32(20, 64, true); // groups offset
  cv.setUint32(24, 64 + 80, true); // clusters offset
  // Group 0 control entry at 64
  cv.setUint32(64 + 12, 2, true); // meshletCount=2
  cv.setUint32(64 + 24, 1, true); // flags=GROUP_BOOTSTRAP
  // Cluster 0 & 1 control entries at 144
  cv.setUint32(144, 0xffffffff, true);
  cv.setUint32(144 + 4, (m0Verts << 16) | m0TrisCount, true);
  cv.setUint32(144 + 12, 64, true);
  cv.setUint32(144 + 16, 0xffffffff, true);
  cv.setUint32(144 + 20, (m1Verts << 16) | m1TrisCount, true);
  cv.setUint32(144 + 28, 64 + GEOMETRY_V5_MESHLET_HEADER_BYTES, true);

  const descriptor = {
    producerKind: "web-runtime",
    assetRecords,
    groupDirectory,
    pageRecords,
    vertexFormats,
    controlIndex
  };

  const syncRes = prepareResidentClusterPageSync(descriptor, 0, pageBuf);
  const asyncRes = await prepareResidentClusterPage(descriptor, 0, pageBuf);
  assert.deepEqual(new Uint8Array(syncRes.repackedBytes), new Uint8Array(asyncRes.repackedBytes));
  assert.equal(syncRes.provokingStats.offlineClusters, 1);
  assert.equal(syncRes.provokingStats.runtimeClusters, 1);

  // Verify wide coordinates & tangent sign f32 bits for meshlet 0
  const repView = new DataView(syncRes.repackedBytes);
  const m0PosByte = syncRes.rasterRows[0] * 4;
  const m0AttrByte = syncRes.rasterRows[1] * 4;
  for (let v = 0; v < m0Verts; v++) {
    assert.equal(repView.getUint32(m0PosByte + v * 12, true), m0Coords[v][0]);
    assert.equal(repView.getUint32(m0PosByte + v * 12 + 4, true), m0Coords[v][1]);
    assert.equal(repView.getUint32(m0PosByte + v * 12 + 8, true), m0Coords[v][2]);
    const expectedSign = v === 1 || v === 3 ? -1.0 : 1.0;
    assert.equal(repView.getFloat32(m0AttrByte + v * 24 + 20, true), expectedSign);
  }

  // Verify cone matches reference decodeMeshletPositionsV5 + SoA bit-exact for both meshlets!
  for (const [idx, hdr, tris] of [[0, m0Header, m0Prov.rotatedTriangles], [1, m1Header, m1TrisRaw]]) {
    const pos = decodeMeshletPositionsV5(pageView, decodeMeshletHeaderV5(pageView, 64 + idx * GEOMETRY_V5_MESHLET_HEADER_BYTES), format);
    const n = hdr.vertexCount;
    const soa = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { soa[i] = pos[i * 3]; soa[n + i] = pos[i * 3 + 1]; soa[n * 2 + i] = pos[i * 3 + 2]; }
    const expectedCone = computeResidentClusterCone(soa, n, tris, hdr.triangleCount);
    assert.equal(syncRes.cullRows[idx * HOT_CULL_CLUSTER_WORDS + 3], expectedCone, `cone mismatch on meshlet ${idx}`);
  }
});

test("VirtualGeometryResidency.preparePageForUpload skips draw repack on already-resident completed pages", async () => {
  globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4 };
  const gpu = {
    features: new Set(["primitive-index"]),
    lost: new Promise(() => {}),
    limits: { maxBufferSize: 16 * 1024 ** 2, maxStorageBufferBindingSize: 16 * 1024 ** 2, maxStorageBuffersPerShaderStage: 16 },
    queue: {
      writeBuffer(buffer, offset, data) {
        const src = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        buffer.bytes.set(src, offset);
      },
      onSubmittedWorkDone: async () => {}
    },
    createBuffer(descriptor) {
      return { ...descriptor, bytes: new Uint8Array(descriptor.size), destroy() {}, getMappedRange() { return this.bytes.buffer; }, unmap() {} };
    }
  };
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * 1024 ** 2 }
  });
  try {
    const fixture = await streamingProductFixture(2);
    const residency = (await runtime.load(fixture.source)).residency;
    // Page 0 is already pinned & resident after activation. Re-reading it without Worker draw
    // (e.g., query upgrade) must NOT crash and tryStagePage must accept it without re-uploading.
    const uploadedBefore = residency.evidence().uploadedBytes;
    const redelivered = await fixture.source.readPage(0);
    await residency.preparePageForUpload(redelivered);
    assert.equal(residency.tryStagePage(redelivered), true);
    assert.equal(residency.evidence().uploadedBytes, uploadedBefore, "resident completed page must not re-upload");
    // Negative control: page 1 is NOT resident, so preparePageForUpload MUST still build draw and stage it!
    const page1 = await fixture.source.readPage(1);
    await residency.preparePageForUpload(page1);
    assert.equal(residency.tryStagePage(page1), true);
    assert.ok(residency.evidence().uploadedBytes > uploadedBefore, "non-resident page must build and upload");
  } finally {
    runtime.destroy();
  }
});
