import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { crc32, zstdCompressSync } from "node:zlib";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";
import { planAssetRelease } from "../../tools/asset-package-planner.mjs";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { accountScene, writeAssetSizeReport } from "../../tools/asset-size-accounting.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const json = (path, value) => writeFile(path, JSON.stringify(value));

// Hand-written ABI fixture: two assets interleave IDs across two LOD pages.
// Leaf groups: 272 B, 4 vertices, 2 triangles. Parent: 240 B, 3 vertices, 1 triangle.
async function geometryFixture(root) {
  const groups = [272, 240, 272, 240].map((length, id) => {
    const b = Buffer.alloc(length),
      vertices = id % 2 ? 3 : 4;
    b.writeUInt16LE(1, 44);
    b[46] = id % 2;
    b.writeUInt32LE(64, 48);
    b.writeUInt32LE(112, 52);
    b.writeUInt32LE(128, 56);
    b.writeUInt32LE(length, 60);
    b[64] = vertices;
    b[65] = id % 2 ? 1 : 2;
    b.writeUInt32LE(128, 68);
    b.writeUInt32LE(112, 72);
    b.writeUInt32LE(0xffffffff, 76);
    return b;
  });
  const pages = [
    [1, 3],
    [0, 2]
  ].map((ids, page) => {
    const decoded = Buffer.alloc(262144);
    let offset = 0;
    const identity = createHash("sha256").update("EENGINE-GEOMETRY-PAGE-IDENTITY-V1");
    const n = Buffer.alloc(4);
    n.writeUInt32LE(2);
    identity.update(n);
    for (const id of ids) {
      groups[id].copy(decoded, offset);
      offset += groups[id].length;
      const record = Buffer.alloc(8);
      record.writeUInt32LE(id);
      record.writeUInt32LE(groups[id].length, 4);
      identity.update(record).update(Buffer.from(hash(groups[id]), "hex"));
    }
    return {
      ids,
      decoded,
      encoded: page ? decoded : zstdCompressSync(decoded),
      codec: page ? 0 : 1,
      identity: identity.digest().subarray(0, 16)
    };
  });
  // Query4 root and independently authenticated per-page correspondence.
  const query = Buffer.alloc(512);
  [0x3549474f, 4, 128, 512].forEach((value, i) => query.writeUInt32LE(value, i * 4));
  [4, 4, 2, 2, 128, 384, 416].forEach((value, i) => query.writeUInt32LE(value, 48 + i * 4));
  const queryPages = pages.map((page, pageId) => {
    const counts = page.ids.map((id) => ({ triangles: id % 2 ? 1 : 2, vertices: id % 2 ? 3 : 4 }));
    const values = counts.reduce((n, c) => n + c.triangles + c.vertices, 0);
    const bytes = Buffer.alloc(104 + values * 4);
    [0x3550514f, 4, pageId, 2, bytes.length, 64, 104].forEach((value, i) =>
      bytes.writeUInt32LE(value, i * 4)
    );
    let cursor = 0;
    page.ids.forEach((id, i) => {
      const at = 64 + i * 20,
        c = counts[i];
      bytes.writeUInt32LE(id, at);
      bytes.writeUInt32LE(1, at + 4);
      bytes.writeUInt32LE(cursor, at + 8);
      cursor += c.triangles;
      bytes.writeUInt32LE(1, at + 12);
      bytes.writeUInt32LE(cursor, at + 16);
      cursor += c.vertices;
      query.writeUInt32LE(id % 2 ? id - 1 : 0xffffffff, 384 + id * 8);
      query.writeUInt32LE(c.triangles | (c.vertices << 16), 388 + id * 8);
    });
    Buffer.from(hash(bytes), "hex").copy(query, 416 + pageId * 48);
    query.writeUInt32LE(bytes.length, 448 + pageId * 48);
    query.writeUInt32LE(2, 452 + pageId * 48);
    return bytes;
  });
  Buffer.from(hash(query), "hex").copy(query, 80);
  const header = Buffer.alloc(256);
  header.write("OEGPACK\0");
  for (const [at, value] of [
    [8, 5],
    [16, 0x01020304],
    [20, 256],
    [24, 18],
    [28, 262144],
    [36, 1],
    [40, 2],
    [44, 2],
    [48, 4],
    [52, 4],
    [56, 2],
    [60, 1],
    [64, 1]
  ])
    header.writeUInt32LE(value, at);
  for (const [at, value] of [
    [72, 256],
    [80, 512],
    [88, 528],
    [96, 720],
    [104, 784],
    [120, 848],
    [112, 864],
    [208, 880],
    [216, 512],
    [128, 1792]
  ])
    header.writeBigUInt64LE(BigInt(value), at);
  // Effective prefixes have no decoded 256KiB tail.
  pages.forEach((page, index) => {
    page.decoded = page.decoded.subarray(0, index ? 544 : 480);
    page.encoded = index ? page.decoded : zstdCompressSync(page.decoded);
  });
  const file = Buffer.alloc(
    1792 + pages.reduce((sum, page, i) => sum + page.encoded.length + queryPages[i].length, 0)
  );
  header.writeBigUInt64LE(BigInt(file.length), 136);
  header.copy(file);
  file.writeUInt32LE(2, 360);
  file.writeUInt32LE(2, 488);
  file.writeUInt16LE(32, 864);
  file.writeUInt16LE(63, 866);
  file[868] = 0;
  file[869] = 12;
  file[870] = 16;
  file[871] = 20;
  file[872] = 24;
  file[873] = 28;
  file[874] = 2;
  file[875] = 1;
  query.copy(file, 880);
  let encodedAt = 1792;
  pages.forEach((page, index) => {
    const pa = 784 + index * 32;
    page.identity.copy(file, pa);
    file.writeUInt32LE(page.ids[0], pa + 16);
    file.writeUInt32LE(2, pa + 20);
    file.writeUInt32LE(page.decoded.length, pa + 24);
    for (const [kind, encoded, decoded, codec] of [
      [0, page.encoded, page.decoded.length, page.codec],
      [1, queryPages[index], queryPages[index].length, 0]
    ]) {
      const at = 1392 + index * 128 + kind * 64;
      Buffer.from(hash(encoded), "hex").copy(file, at);
      file.writeBigUInt64LE(BigInt(encodedAt), at + 32);
      [encoded.length, decoded, codec, crc32(encoded), kind, index].forEach((value, i) =>
        file.writeUInt32LE(value, at + 40 + i * 4)
      );
      encoded.copy(file, encodedAt);
      encodedAt += encoded.length;
    }
    let offset = 0;
    page.ids.forEach((id) => {
      const at = 720 + id * 16;
      file.writeUInt32LE(index, at);
      file.writeUInt32LE(offset, at + 4);
      file.writeUInt32LE(groups[id].length, at + 8);
      offset += groups[id].length;
    });
  });
  Buffer.from(hash(file.subarray(0, 1792)), "hex").copy(file, 176);
  await writeFile(join(root, "geometry.oegpack"), file);
  const scene = {
    schema: "eengine-scene-v4",
    packs: [{ uri: "geometry.oegpack" }],
    assets: [{}, {}],
    instances: [
      { asset: 0, flags: 6, transform: matrix },
      { asset: 1, flags: 6, transform: matrix }
    ]
  };
  await json(join(root, "scene.oescene"), scene);
  return { scene, file, parentEncodedBytes: pages[0].encoded.length };
}

test("hand-counted LOD/attributes/Query/padding and interleaved page membership reconcile", async () => {
  const root = await mkdtemp(join(tmpdir(), "asset-size-geometry-"));
  const { file, parentEncodedBytes } = await geometryFixture(root);
  const report = await accountScene(root, { manifestName: "scene.oescene" });
  const {
    leaf,
    parent,
    packs: [pack]
  } = report.geometry;
  assert.deepEqual([leaf.vertices, leaf.triangles, leaf.payloadBytes], [8, 4, 544]);
  assert.deepEqual([parent.vertices, parent.triangles, parent.payloadBytes], [6, 2, 480]);
  assert.equal(leaf.positionBytes, 96);
  assert.equal(leaf.tangentSignBytes, 2);
  assert.equal(leaf.uv1Bytes, 32);
  assert.equal(leaf.vertexAlignmentBytes, 6);
  assert.equal(leaf.internalAlignmentBytes, 58);
  assert.equal(parent.internalAlignmentBytes, 64);
  assert.equal(pack.encodedPageBytes, 544 + parentEncodedBytes);
  assert.equal(pack.effectivePrefixBytes, 1024);
  assert.equal(pack.decodedPageBytes, 1024);
  assert.equal(pack.packagingBytes, 420);
  assert.equal(pack.directoryBytes, 668);
  assert.equal(pack.hierarchyBytes, 192);
  assert.equal(report.query.encodedBytes, 800);
  assert.equal(report.query.primitiveMapBytes, 24);
  assert.equal(report.query.vertexMapBytes, 56);
  assert.equal(report.query.leafVertexMapBytes, 32);
  assert.equal(report.query.parentVertexMapBytes, 24);
  assert.equal(report.TOTAL.physicalBytes, file.length + (await stat(join(root, "scene.oescene"))).size);
  assert.equal(report.runtime.vramPeakBytes, null);
  assert.ok(report.remarks.some((r) => /Material Usage/.test(r.reason)));
});

test("Release Image5 counts logical refs separately from unique payloads and excludes compiler artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "asset-size-images-")),
    store = new AssetCompilerStore(join(root, "cas")),
    blobs = [];
  const put = async (bytes, kind) => {
    const path = join(root, hash(bytes));
    await writeFile(path, bytes);
    const blob = await store.put(path);
    blobs.push({ ...blob, kind, priority: 0 });
    return blob.id;
  };
  const inputs = [
    {
      width: 2,
      height: 2,
      rgba: new Uint8Array([0, 1, 2, 255, 4, 5, 6, 254, 8, 9, 10, 255, 12, 13, 14, 255])
    },
    { width: 1, height: 1, rgba: new Uint8Array([15, 16, 17, 255]) }
  ];
  const images = [];
  for (let index = 0; index < 3; index++) {
    const result = await cookImageTexture(
      {
        semantic: "color-rgb",
        quality: "high",
        mode: "resident",
        mips: "provided",
        inputs,
        exactCoverage: inputs,
        toolHash: String(index).repeat(64)
      },
      {
        imageCodec: "png",
        encodeAvif: async (input) => new Uint8Array(input.width === 2 ? [1, 2, 3] : [4, 5]),
        put: async (_id, bytes) =>
          put(bytes, (bytes.length <= 2 && bytes[0] === 255) || bytes.length === 4 ? "exact-alpha" : "image")
      }
    );
    images.push(await put(result.bytes, "image-product"));
  }
  const material = await put(
    Buffer.from(
      JSON.stringify({
        schema: "eengine-material-product-v1",
        definitions: [],
        parameters: [],
        bindings: [],
        samplers: [],
        transforms: [],
        instances: []
      })
    ),
    "material"
  );
  const scene = await put(
    Buffer.from(
      JSON.stringify({
        schema: "eengine-scene-product-v1",
        material,
        images,
        models: [],
        cellPages: [],
        cellCount: 0,
        placements: 0,
        sourcePlacements: 0,
        sourceTriangles: 0
      })
    ),
    "scene"
  );
  const release = await planAssetRelease({ output: root, store, blobs, scene });
  await json(join(root, "compiler-release.json"), release);
  await writeFile(join(root, "obsolete.bin"), Buffer.alloc(10000));
  const report = await writeAssetSizeReport(root);
  assert.equal(report.image.logicalPayloadBytes, 30);
  assert.equal(report.image.encodedBytes, 10);
  assert.equal(report.image.bySemantic["exact-r"].encodedBytes, 15);
  assert.equal(report.image.byMip[1].encodedBytes, 9);
  assert.ok(report.cas.dedupSavings >= 20);
  assert.ok(!report.files.some((record) => /obsolete|size-accounting|compiler-release/.test(record.uri)));
  assert.equal(
    report.TOTAL.physicalBytes,
    report.files.reduce((n, record) => n + record.bytes, 0)
  );
  const previous = await readFile(join(root, "size-accounting.json"));
  const shard = join(root, release.rows[0].uri);
  const damaged = await readFile(shard);
  damaged[0] ^= 1;
  await writeFile(shard, damaged);
  await assert.rejects(writeAssetSizeReport(root), /hash/);
  assert.deepEqual(await readFile(join(root, "size-accounting.json")), previous);
});

test("corrupt pages, unsupported u64, cancellation and output collisions fail without publishing a report", async () => {
  const root = await mkdtemp(join(tmpdir(), "asset-size-failure-"));
  const { file } = await geometryFixture(root);
  await assert.rejects(
    writeAssetSizeReport(root, { manifestName: "scene.oescene", output: join(root, "scene.oescene") }),
    /overwrite/
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    accountScene(root, { manifestName: "scene.oescene", signal: controller.signal }),
    /abort/i
  );
  const bad = Buffer.from(file);
  bad[bad.length - 1] ^= 1;
  await writeFile(join(root, "geometry.oegpack"), bad);
  await assert.rejects(writeAssetSizeReport(root, { manifestName: "scene.oescene" }), /identity mismatch/);
  bad.writeBigUInt64LE(0xffffffffffffffffn, 104);
  await writeFile(join(root, "geometry.oegpack"), bad);
  await assert.rejects(accountScene(root, { manifestName: "scene.oescene" }), /extent/);
  await assert.rejects(stat(join(root, "size-accounting.json")), { code: "ENOENT" });
});
