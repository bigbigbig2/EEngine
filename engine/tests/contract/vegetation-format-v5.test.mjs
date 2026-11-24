import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { compilerProbe } from "../../tools/native-compiler.mjs";
import {
  OEGPACK_V7_HEADER_BYTES,
  OEGPACK_V7_FORMAT_MAJOR,
  GEOMETRY_V5_MESHLET_HEADER_BYTES,
  decodeOegPackHeaderTailV7,
  encodeOegPackHeaderTailV7,
  encodeMeshletHeaderV5,
  decodeMeshletHeaderV5,
  geometryVertexFormatV5,
  encodeVertexFormatV5,
  decodeVertexFormatV5,
  geometryVertexPayloadBytesV5,
  encodeVoxelClusterHeaderV5,
  decodeVoxelClusterHeaderV5,
  encodeVoxelBrickV5,
  decodeVoxelBrickV5,
  encodeVoxelAttributeV5,
  decodeVoxelAttributeV5,
  voxelAttributeIndexV5,
  decodeQuantizedPositionV5,
  packPartRefV5,
  hierarchyNodeIsPartRefV5,
  hierarchyNodePartInstanceV5
} from "../../.test-dist/assets/GeometryAbiV5.js";
import { hierarchyNodeIsGroupV4 } from "../../.test-dist/assets/GeometryAbiV4.js";
import * as V from "../../.test-dist/assets/geometry-product/VegetationSections.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const NONE = 0xffffffff;

// Sample values shared with engine/tools/asset-core/tests/VegetationFormatV5Test.cpp.
const S = {
  tail: {
    vegetationSection: { offset: 0x1000n, bytes: 0x2345n },
    atlasBlob: { offset: 0x10000n, bytes: 0x20000n },
    groundBlob: { offset: 0x30000n, bytes: 0x400n },
    bakeEnvironmentHash128: Array.from({ length: 16 }, (_, i) => (i + 1).toString(16).padStart(2, "0")).join("")
  },
  meshlet: {
    vertexCount: 64, triangleCount: 124, flags: 0x11, vertexByteOffset: 256, triangleByteOffset: 1024,
    refineGroupId: 7, materialId: 3, bboxMin: [-1, -2, -3], bboxMax: [4, 5, 6], positionOrigin: [-100000, 2, 16777000]
  },
  formats: [[63, 2, -14], [3, 0, -10], [7, 1, -20]],
  cluster: { origin: [1.5, -2.25, 3], voxelSize: 0.125, firstBrick: 9, brickCount: 128, flags: 1, firstAttribute: 77, refineGroupId: NONE },
  brick: { occupancy: [0xdeadbeef, 0x01234567], coord: [1, 2, 3], attributeOffset: 11 },
  attribute: { sqrtAlbedoRgb565: 0xf81f, normalOct: [-127, 64], normalCoherence: 200, coverage: 255, transmission: 17, ao: 99 },
  assembly: {
    boundsSphere: [0, 10, 0, 12], boundsMin: [-6, 0, -6], boundsMax: [6, 20, 6], firstDomain: 5, domainCount: 3,
    flags: V.ASSEMBLY_CLASS.tree | V.ASSEMBLY_FLAGS.hasImpostor, impostor: 2, lodScale: 1.25, cullDistance: 0,
    queryCutError: Math.fround(0.05)
  },
  domain: { asset: 40, firstPartInstance: 100, partInstanceCount: 25, material: 7 },
  part: { partToAssembly: Array.from({ length: 12 }, (_, i) => i * 0.5 - 2), partAsset: 41, bone: 0xffff, flags: 1, proxyGroup: 900 },
  proxy: { group: 900, domainAsset: 40, partInstance: 13, error: 0.0625 },
  impostor: {
    centerRadius: [0, 9, 0, 11], boxMin: [-5, 0, -5], grid: 12, mips: 6, klass: 0, flags: 1, boxMax: [5, 18, 5],
    texelMetres: Math.fround(0.02), frameHalfExtent: [9.5, 11], frameRes: [256, 384], firstFrameLocation: 288,
    transmissionRgb8: 0x00336699
  },
  frame: { layer: 5, slotX: 17, slotY: 1023 },
  page: { pool: V.ATLAS_POOL.full, codec: V.ATLAS_CODEC.bc, layer: 63, bytes: 4194304, blobOffset: 0x123456789n },
  ground: { cell: 12, firstPage: 400, tilesX: 8, tilesY: 4, texelMetres: 0.5 },
  depth: {
    height: Uint8Array.from({ length: 289 }, (_, i) => (i * 7) & 0xff),
    emptyCellMask: Array.from({ length: 8 }, (_, i) => (0x11111111 * i) >>> 0)
  },
  instancePage: { sha256Prefix: Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i), firstEntry: 2048, entryCount: 1024 },
  packImport: { packContentHash: Uint8Array.from({ length: 32 }, (_, i) => i * 5 + 1), assetCount: 173 },
  plant: {
    firstInstanceRow: 1000, domainCount: 2, flags: V.PLANT_FLAGS.impostorAllowed | V.PLANT_FLAGS.hasCullDistance,
    assembly: 4, cell: 77, seed: 0xcafebabe, tint: 0x8040ff20, lodScale: 1.5, cullDistance: 250
  },
  cell: { boundsMin: [-64, 0, -64], boundsMax: [64, 40, 64], firstPlant: 300, plantCount: 120, maxCullDistance: 500, firstGroundTile: 9, groundTileCount: 4 },
  quantized: [[-100000, 65535, -14], [2, 7, 3], [16777000, 215, -24]]
};

/** Encodes the same records as the C++ oracle, in the same order. */
function encodeAllInTs() {
  const bytes = new Uint8Array(1568);
  const view = new DataView(bytes.buffer);
  let at = 0;
  const header = new DataView(bytes.buffer, 0, OEGPACK_V7_HEADER_BYTES);
  bytes.set([0x4f, 0x45, 0x47, 0x50, 0x41, 0x43, 0x4b, 0], 0);
  [[8, 7], [12, 0], [16, 0x01020304], [20, 352], [24, 18], [28, 1 << 18]].forEach(([o, v]) => header.setUint32(o, v, true));
  header.setBigUint64(136, 0x40000n, true);
  encodeOegPackHeaderTailV7(header, S.tail);
  at += OEGPACK_V7_HEADER_BYTES;
  encodeMeshletHeaderV5(view, at, S.meshlet);
  at += GEOMETRY_V5_MESHLET_HEADER_BYTES;
  for (const [mask, sign, step] of S.formats) {
    encodeVertexFormatV5(view, at, geometryVertexFormatV5(mask, sign, step));
    at += 16;
  }
  encodeVoxelClusterHeaderV5(view, at, S.cluster);
  at += 32;
  encodeVoxelBrickV5(view, at, S.brick);
  at += 16;
  encodeVoxelAttributeV5(view, at, S.attribute);
  at += 8;
  const directory = Object.fromEntries(
    V.VEGETATION_TABLE_NAMES.map((name, i) => [name, { offset: 208 + i * 1000, count: i, stride: V.VEGETATION_TABLE_STRIDE[name] }])
  );
  V.encodeVegetationDirectory(new DataView(bytes.buffer, at), directory);
  at += V.VEGETATION_DIRECTORY_BYTES;
  const records = [
    [V.encodeAssemblyRecord, S.assembly, 64],
    [V.encodeAssemblyDomain, S.domain, 16],
    [V.encodePartInstance, S.part, 64],
    [V.encodePartProxyRecord, S.proxy, 16],
    [V.encodeImpostorDescriptor, S.impostor, 64]
  ];
  for (const [encode, value, stride] of records) {
    encode(view, at, value);
    at += stride;
  }
  view.setUint32(at, V.packFrameLocation(S.frame), true);
  at += 4;
  V.encodeAtlasPage(view, at, S.page);
  at += 16;
  V.encodeGroundTile(view, at, S.ground);
  at += 16 + 64; // skeleton record stays zero
  V.encodeImpostorDepthGrid(view, at, S.depth);
  at += 352;
  V.encodePartInstancePage(view, at, S.instancePage);
  at += 32;
  V.encodePackImport(view, at, S.packImport);
  at += 48;
  V.encodePlantRecord(view, at, S.plant);
  at += 32;
  V.encodeCellRecord(view, at, S.cell);
  at += 48;
  for (const [origin, value, step] of S.quantized) {
    view.setFloat32(at, decodeQuantizedPositionV5([origin, 0, 0], [value, 0, 0], step)[0], true);
    at += 4;
  }
  assert.equal(at, bytes.length);
  return bytes;
}

function buildCppOracle() {
  const probe = compilerProbe();
  if (!probe.usable) return { skip: probe.reason };
  const out = join(root, ".local/vegetation-format-v5");
  mkdirSync(out, { recursive: true });
  const exe = join(out, process.platform === "win32" ? "oracle.exe" : "oracle");
  const core = join(root, "engine/tools/asset-core");
  for (const [command, args] of [
    [probe.compiler, ["-std=c++20", "-O1", "-Wall", "-Wextra", "-Werror", `-I${join(core, "include")}`,
      join(core, "tests/VegetationFormatV5Test.cpp"), "-o", exe]],
    [exe, [out]]
  ]) {
    const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 120_000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
  }
  return { bytes: new Uint8Array(readFileSync(join(out, "vegetation-v5-layout.bin"))) };
}

test("C++ and TS V5 / vegetation layouts are byte-identical in both directions", (t) => {
  const cpp = buildCppOracle();
  if (cpp.skip) return t.skip(`原生编译器不可用：${cpp.skip}`);
  const ts = encodeAllInTs();
  assert.equal(cpp.bytes.length, ts.length);
  const firstDiff = cpp.bytes.findIndex((b, i) => b !== ts[i]);
  assert.equal(firstDiff, -1, `first differing byte at ${firstDiff}`);

  // C++ -> TS: every decoder reproduces the C++ sample values.
  const view = new DataView(cpp.bytes.buffer, cpp.bytes.byteOffset, cpp.bytes.byteLength);
  const tail = decodeOegPackHeaderTailV7(view, 0x40000n);
  assert.deepEqual(tail, S.tail);
  assert.equal(view.getUint32(8, true), OEGPACK_V7_FORMAT_MAJOR);
  let at = OEGPACK_V7_HEADER_BYTES;
  assert.deepEqual(decodeMeshletHeaderV5(view, at), S.meshlet);
  at += 56;
  for (const [mask, sign, step] of S.formats) {
    assert.deepEqual(decodeVertexFormatV5(view, at), geometryVertexFormatV5(mask, sign, step));
    at += 16;
  }
  assert.deepEqual(decodeVoxelClusterHeaderV5(view, at), S.cluster);
  at += 32;
  assert.deepEqual(decodeVoxelBrickV5(view, at), S.brick);
  at += 16;
  assert.deepEqual(decodeVoxelAttributeV5(view, at), S.attribute);
  at += 8 + V.VEGETATION_DIRECTORY_BYTES;
  assert.deepEqual(V.decodeAssemblyRecord(view, at), S.assembly);
  assert.deepEqual(V.decodeAssemblyDomain(view, at + 64), S.domain);
  assert.deepEqual(V.decodePartInstance(view, at + 80), S.part);
  assert.deepEqual(V.decodePartProxyRecord(view, at + 144), S.proxy);
  assert.deepEqual(V.decodeImpostorDescriptor(view, at + 160), S.impostor);
  assert.deepEqual(V.unpackFrameLocation(view.getUint32(at + 224, true)), S.frame);
  assert.deepEqual(V.decodeAtlasPage(view, at + 228), S.page);
  assert.deepEqual(V.decodeGroundTile(view, at + 244), S.ground);
  const depth = V.decodeImpostorDepthGrid(view, at + 324);
  assert.deepEqual([...depth.height], [...S.depth.height]);
  assert.deepEqual(depth.emptyCellMask, S.depth.emptyCellMask);
  assert.deepEqual(V.decodePartInstancePage(view, at + 676), S.instancePage);
  assert.deepEqual(V.decodePackImport(view, at + 708), S.packImport);
  assert.deepEqual(V.decodePlantRecord(view, at + 756), S.plant);
  assert.deepEqual(V.decodeCellRecord(view, at + 788), S.cell);
});

test("PART_REF packing is disjoint from internal and group nodes", () => {
  for (const ordinal of [0, 1, 4095, 65535]) {
    const packed = packPartRefV5(ordinal);
    assert.ok(hierarchyNodeIsPartRefV5(packed) && !hierarchyNodeIsGroupV4(packed));
    assert.equal(hierarchyNodePartInstanceV5(packed), ordinal);
  }
  assert.ok(!hierarchyNodeIsPartRefV5(1 | (5 << 1)));          // group leaf
  assert.ok(!hierarchyNodeIsPartRefV5(((5 << 1) | (2 << 28)) >>> 0)); // internal node
  assert.throws(() => packPartRefV5(65536));
  assert.throws(() => packPartRefV5(-1));
});

test("quantized vertex formats are canonical; z follows every 4-byte stream", () => {
  for (let mask = 3; mask <= 63; mask += 4) {
    for (const sign of mask & 4 ? [1, 2] : [0]) {
      const format = geometryVertexFormatV5(mask, sign, -12);
      const fourByteStreams = 2 + [4, 8, 16, 32].filter((bit) => mask & bit).length;
      assert.equal(format.positionZOffset, fourByteStreams * 4);
      assert.equal(format.streamBytesPerVertex, fourByteStreams * 4 + 2 + (sign === 2 ? 2 : 0));
      const bytes = new Uint8Array(16);
      encodeVertexFormatV5(new DataView(bytes.buffer), 0, format);
      assert.deepEqual(decodeVertexFormatV5(new DataView(bytes.buffer), 0), format);
      for (const byte of [0, 2, 4, 5, 10, 11, 13, 15]) {
        const corrupt = bytes.slice();
        corrupt[byte] ^= 0x40;
        assert.throws(() => decodeVertexFormatV5(new DataView(corrupt.buffer), 0));
      }
      for (const count of [1, 7, 8, 9, 128]) {
        const raw = count * format.streamBytesPerVertex + (sign === 1 ? Math.ceil(count / 8) : 0);
        assert.equal(geometryVertexPayloadBytesV5(count, format), Math.ceil(raw / 4) * 4);
      }
    }
  }
  // Position goes from 12 B (F32 SoA) to 6 B.
  assert.equal(geometryVertexFormatV5(3, 0, 0).streamBytesPerVertex, 10);
  assert.throws(() => geometryVertexFormatV5(3, 0, -25));
  assert.throws(() => geometryVertexFormatV5(3, 0, 9));
  assert.throws(() => geometryVertexFormatV5(3, 0, 0.5));
});

test("quantized decode is exact: shared integer vertices decode to identical floats", () => {
  const step = -12;
  for (const [originA, originB, shared] of [[[0, 0, 0], [1000, -5, 7], [3000, 70, 9]], [[-1 << 20, 4, 4], [(-1 << 20) + 65535, 4, 4], [65535, 1, 1]]]) {
    const absolute = shared.map((v, i) => originA[i] + v);
    const a = decodeQuantizedPositionV5(originA, shared, step);
    const b = decodeQuantizedPositionV5(originB, absolute.map((v, i) => v - originB[i]), step);
    assert.deepEqual(a, b);
    absolute.forEach((v, i) => assert.equal(a[i], v * 2 ** step));
  }
});

test("voxel attribute ordinals follow popcount order across both occupancy words", () => {
  const cluster = { firstAttribute: 100, origin: [0, 0, 0], voxelSize: 1, firstBrick: 0, brickCount: 1, flags: 0, refineGroupId: NONE };
  const brick = { occupancy: [0x80000005, 0x00000003], coord: [0, 0, 0], attributeOffset: 10 };
  assert.equal(voxelAttributeIndexV5(cluster, brick, 0), 110);
  assert.equal(voxelAttributeIndexV5(cluster, brick, 1), -1);
  assert.equal(voxelAttributeIndexV5(cluster, brick, 2), 111);
  assert.equal(voxelAttributeIndexV5(cluster, brick, 31), 112);
  assert.equal(voxelAttributeIndexV5(cluster, brick, 32), 113);
  assert.equal(voxelAttributeIndexV5(cluster, brick, 33), 114);
  assert.equal(voxelAttributeIndexV5(cluster, brick, 63), -1);
  assert.throws(() => encodeVoxelBrickV5(new DataView(new ArrayBuffer(16)), 0, { ...brick, coord: [1024, 0, 0] }));
  const zero = new DataView(new ArrayBuffer(32));
  assert.throws(() => decodeVoxelClusterHeaderV5(zero, 0));
});

/** A small, fully cross-referenced section: two trees (one with an impostor) and a scatter patch. */
function sampleSection() {
  const frames = 8 * 8;
  const counts = {
    assetToAssembly: 8, assembly: 3, assemblyDomain: 4, partInstance: 6, partProxy: 6,
    impostorDescriptor: 1, frameLocation: frames, atlasPage: 1, impostorDepthGrid: frames, groundTile: 1,
    partInstancePage: 1
  };
  const { directory, sectionBytes } = V.layoutVegetationDirectory(counts);
  const bytes = new Uint8Array(sectionBytes);
  const view = new DataView(bytes.buffer);
  V.encodeVegetationDirectory(view, directory);
  // assets 0..3 = domains, 4..6 = parts, 7 = ordinary mesh
  [0, 0, 1, 2, NONE, NONE, NONE, NONE].forEach((a, i) => view.setUint32(directory.assetToAssembly.offset + i * 4, a, true));
  const box = { boundsSphere: [0, 5, 0, 6], boundsMin: [-3, 0, -3], boundsMax: [3, 10, 3], lodScale: 1, cullDistance: 0, queryCutError: 0.1 };
  [
    { ...box, firstDomain: 0, domainCount: 2, flags: V.ASSEMBLY_FLAGS.hasImpostor, impostor: 0 },
    { ...box, firstDomain: 2, domainCount: 1, flags: V.ASSEMBLY_CLASS.solid, impostor: NONE },
    { ...box, firstDomain: 3, domainCount: 1, flags: V.ASSEMBLY_CLASS.foliageOnly | V.ASSEMBLY_FLAGS.scatterPatch, impostor: NONE, cullDistance: 80 }
  ].forEach((r, i) => V.encodeAssemblyRecord(view, directory.assembly.offset + i * 64, r));
  [[0, 0, 2, 0], [1, 2, 1, 1], [2, 3, 1, 0], [3, 4, 2, 1]].forEach(([asset, first, count, material], i) =>
    V.encodeAssemblyDomain(view, directory.assemblyDomain.offset + i * 16, { asset, firstPartInstance: first, partInstanceCount: count, material }));
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  // §3.11: PartInstance records live in a separate blob (page data region), not in the section.
  const partBlob = new Uint8Array(6 * 64);
  const partView = new DataView(partBlob.buffer);
  V.encodePartInstancePage(view, directory.partInstancePage.offset, { sha256Prefix: new Uint8Array(16), firstEntry: 0, entryCount: 6 });
  for (let i = 0; i < 6; ++i) {
    V.encodePartInstance(partView, i * 64, { partToAssembly: identity, partAsset: 4 + (i % 3), bone: 0xffff, flags: 0, proxyGroup: 20 + i });
    V.encodePartProxyRecord(view, directory.partProxy.offset + i * 16, { group: 20 + i, domainAsset: [0, 0, 1, 2, 3, 3][i], partInstance: i, error: 0.01 * (i + 1) });
  }
  V.encodeImpostorDescriptor(view, directory.impostorDescriptor.offset, { ...S.impostor, grid: 8, flags: 0, firstFrameLocation: 0 });
  for (let i = 0; i < frames; ++i) {
    view.setUint32(directory.frameLocation.offset + i * 4, V.packFrameLocation({ layer: 0, slotX: i % 8, slotY: i >> 3 }), true);
    V.encodeImpostorDepthGrid(view, directory.impostorDepthGrid.offset + i * 352, S.depth);
  }
  V.encodeAtlasPage(view, directory.atlasPage.offset, { pool: 0, codec: 0, layer: 0, bytes: 1024, blobOffset: 0n });
  V.encodeGroundTile(view, directory.groundTile.offset, S.ground);
  return { bytes, partBlob, directory, limits: { assetCount: 8, materialCount: 2, groupCount: 64, atlasBlobBytes: 4096n } };
}

test("a cross-referenced vegetation section round-trips and its references are checked", () => {
  const { bytes, partBlob, limits } = sampleSection();
  const section = V.decodeVegetationSection(bytes, limits, partBlob);
  assert.equal(section.assemblies.length, 3);
  assert.equal(section.partInstances.length, 6);
  assert.equal(section.partInstancePages.length, 1);
  assert.equal(section.packImports.length, 0);
  assert.equal(section.depthGrids.length, 64);
  assert.ok(!V.depthGridCellIsEmpty(section.depthGrids[0], 4, 0)); // word 0 = 0
  assert.ok(V.depthGridCellIsEmpty(section.depthGrids[0], 0, 2)); // cell 32 = word 1 bit 0
  assert.throws(() => V.decodeVegetationSection(bytes, limits), /blob is missing/);
  const corrupt = (mutate, pattern) => {
    const copy = bytes.slice();
    const dv = new DataView(copy.buffer);
    mutate(dv, section.directory);
    assert.throws(() => V.decodeVegetationSection(copy, limits, partBlob), pattern);
  };
  const corruptPart = (at, value, pattern) => {
    const blob = partBlob.slice();
    new DataView(blob.buffer).setUint32(at, value, true);
    assert.throws(() => V.decodeVegetationSection(bytes, limits, blob), pattern);
  };
  corrupt((dv, d) => dv.setUint32(d.assembly.offset + 64 + 40, 3, true), /contiguous/);
  corrupt((dv, d) => dv.setUint32(d.assetToAssembly.offset + 4, 2, true), /map back/);
  corrupt((dv, d) => dv.setUint32(d.partProxy.offset + 8, 9, true), /missing part/);
  corruptPart(56, 999, /group out of range/);
  corruptPart(48, 0, /cannot be an assembly domain/);
  corrupt((dv, d) => { dv.setUint16(d.assembly.offset + 128 + 46, V.ASSEMBLY_FLAGS.scatterPatch | V.ASSEMBLY_FLAGS.hasImpostor, true); dv.setUint32(d.assembly.offset + 128 + 48, 0, true); }, /scatter patches have no impostor/);
  corrupt((dv, d) => dv.setUint32(d.atlasPage.offset + 4, 5000, true), /atlas blob/);
  corrupt((dv) => dv.setUint32(V.VEGETATION_TABLE.skeleton * 16 + 8, 1, true), /stride|skeleton|outside/);
  corrupt((dv) => dv.setUint32(V.VEGETATION_TABLE.assembly * 16 + 12, 60, true), /stride/);
  corrupt((dv, d) => dv.setBigUint64(V.VEGETATION_TABLE.assemblyDomain * 16, BigInt(d.assembly.offset + 8), true), /overlap|outside/);
  corruptPart(60, 1, /reserved/);
  corrupt((dv, d) => dv.setUint32(d.partInstancePage.offset + 20, 5, true), /partInstancePage range/);
  corrupt((dv, d) => dv.setUint32(d.partInstancePage.offset + 24, 1, true), /reserved/);
  corrupt((dv) => dv.setBigUint64(V.VEGETATION_TABLE.partInstance * 16, 4096n, true), /64 KiB aligned/);
});

test("directory layout is canonical: ordered, 8-byte aligned, empty tables at offset 0", () => {
  const { directory, sectionBytes } = V.layoutVegetationDirectory({ assetToAssembly: 3, assembly: 1, frameLocation: 1, impostorDepthGrid: 1 });
  assert.equal(directory.assetToAssembly.offset, 208);
  assert.equal(directory.assembly.offset, 224);
  assert.equal(directory.partInstance.offset, 0);
  assert.equal(directory.frameLocation.offset, 288);
  assert.equal(directory.impostorDepthGrid.offset, 296);
  assert.equal(sectionBytes, 296 + 352);
  const bytes = new Uint8Array(sectionBytes);
  V.encodeVegetationDirectory(new DataView(bytes.buffer), directory);
  assert.deepEqual(V.decodeVegetationDirectory(new DataView(bytes.buffer), sectionBytes), directory);
  assert.throws(() => V.decodeVegetationDirectory(new DataView(bytes.buffer), sectionBytes - 1), /outside/);
});

test("header tail rejects ranges outside the file and non-canonical empty ranges", () => {
  const header = new DataView(new ArrayBuffer(OEGPACK_V7_HEADER_BYTES));
  const empty = { offset: 0n, bytes: 0n };
  const tail = { vegetationSection: { offset: 352n, bytes: 100n }, atlasBlob: empty, groundBlob: empty, bakeEnvironmentHash128: "0".repeat(32) };
  encodeOegPackHeaderTailV7(header, tail);
  assert.deepEqual(decodeOegPackHeaderTailV7(header, 452n), tail);
  assert.throws(() => decodeOegPackHeaderTailV7(header, 451n), /outside/);
  encodeOegPackHeaderTailV7(header, { ...tail, atlasBlob: { offset: 352n, bytes: 0n } });
  assert.throws(() => decodeOegPackHeaderTailV7(header, 452n), /atlas/);
  encodeOegPackHeaderTailV7(header, { ...tail, vegetationSection: { offset: 100n, bytes: 10n } });
  assert.throws(() => decodeOegPackHeaderTailV7(header, 452n), /vegetation/);
});
