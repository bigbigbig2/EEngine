import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { describeOfflineSourceImages, readOfflineSourceImage, offlineRelativeSourcePath,
  readOfflineSourceRange } from "../../tools/offline-source-image.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWioAAAAASUVORK5CYII=", "base64");
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "eengine-source-images-"));
  const input = join(root, "scene.gltf");
  const geometry = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const imageBuffer = Buffer.concat([Buffer.alloc(16, 55), png, Buffer.alloc(4)]);
  const document = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    buffers: [{ uri: "geometry.bin", byteLength: geometry.length },
      { uri: "images.bin", byteLength: imageBuffer.length }],
    bufferViews: [{ buffer: 0, byteLength: geometry.length }, { buffer: 1, byteOffset: 16, byteLength: png.length }],
    accessors: [{ bufferView: 0, componentType: 5126, type: "VEC3", count: 3, min: [0, 0, 0], max: [1, 1, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ uri: "external%20image.png" }, { bufferView: 1, mimeType: "image/png" },
      { uri: "data:image/png;base64," + png.toString("base64") }]
  };
  await writeFile(join(root, "geometry.bin"), geometry);
  await writeFile(join(root, "images.bin"), imageBuffer);
  await writeFile(join(root, "external image.png"), png);
  await writeFile(input, JSON.stringify(document));
  return { root, input, document, geometry, imageBuffer };
}

test("one immutable catalog authenticates external, multi-bufferView and inline source images", async () => {
  const source = await fixture();
  const catalog = await readOfflineCatalog(source.input);
  const prior = catalog.sourceSnapshot;
  try {
    assert.equal(catalog.imageSources.length, 3);
    assert.equal(catalog.metrics.sourceHashReads, 4, "root + geometry + image buffer + external image");
    assert.equal(catalog.sourceBytes, (await readFile(source.input)).length + source.geometry.length + source.imageBuffer.length + png.length);
    for (const image of catalog.imageSources) {
      assert.equal(image.mimeType, "image/png");
      assert.deepEqual(await readOfflineSourceImage(image), png);
    }
    const reads = catalog.metrics.sourceHashReads;
    await catalog.assertSnapshot();
    assert.equal(catalog.metrics.sourceHashReads, reads);
    if (process.platform === "win32") {
      await assert.rejects(writeFile(join(source.root, "external image.png"), png), /EPERM|EACCES|EBUSY/);
      await assert.rejects(writeFile(join(source.root, "images.bin"), source.imageBuffer), /EPERM|EACCES|EBUSY/);
    }
  } finally { await catalog.close(); }
  const changed = Buffer.concat([png, Buffer.from([0])]);
  await writeFile(join(source.root, "external image.png"), changed);
  const fresh = await readOfflineCatalog(source.input);
  try {
    assert.notEqual(fresh.sourceSnapshot, prior);
    assert.deepEqual(await readOfflineSourceImage(fresh.imageSources[0]), changed);
  } finally { await fresh.close(); }
});

test("embedded GLB image span resolves the same bytes with one source range contract", async () => {
  const source = await fixture();
  const document = structuredClone(source.document);
  document.images = [{ bufferView: 1, mimeType: "image/png" }];
  document.buffers = [{ byteLength: 36 + png.length }];
  document.bufferViews[1] = { buffer: 0, byteOffset: 36, byteLength: png.length };
  const json = Buffer.from(JSON.stringify(document)), jsonPad = Buffer.alloc((4 - json.length % 4) % 4, 32);
  const bin = Buffer.concat([source.geometry, png]);
  const binPad = Buffer.alloc((4 - bin.length % 4) % 4);
  const header = Buffer.alloc(20), binHeader = Buffer.alloc(8);
  header.writeUInt32LE(0x46546c67); header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + jsonPad.length + bin.length + binPad.length, 8);
  header.writeUInt32LE(json.length + jsonPad.length, 12); header.writeUInt32LE(0x4e4f534a, 16);
  binHeader.writeUInt32LE(bin.length + binPad.length); binHeader.writeUInt32LE(0x004e4942, 4);
  const path = join(source.root, "embedded.glb");
  await writeFile(path, Buffer.concat([header, json, jsonPad, binHeader, bin, binPad]));
  const catalog = await readOfflineCatalog(path);
  try {
    assert.equal(catalog.metrics.sourceHashReads, 1);
    assert.equal(catalog.imageSources[0].offset, 28 + json.length + jsonPad.length + 36);
    assert.deepEqual(await readOfflineSourceImage(catalog.imageSources[0]), png);
  } finally { await catalog.close(); }
});

test("malformed URI, MIME, view extent, source truncation and aborted reads fail explicitly", async () => {
  const source = await fixture();
  for (const uri of ["https://example.com/a.png", "C%3A/a.png", "%00.png", "/absolute.png", "file.png#fragment"])
    assert.throws(() => offlineRelativeSourcePath(source.input, uri), /relative path/);
  const badMime = { document: { images: [{ uri: "external%20image.png", mimeType: "image/jpeg" }] } };
  await assert.rejects(describeOfflineSourceImages(source.input, badMime), /MIME/);
  const view = structuredClone(source.document);
  view.images = [{ bufferView: 1, mimeType: "image/png" }];
  view.bufferViews[1].byteLength += 1000;
  await assert.rejects(describeOfflineSourceImages(source.input, { document: view }), /exceeds declared/);
  await assert.rejects(readOfflineSourceRange(join(source.root, "images.bin"), 0, 1024), /exceeds source/);
  await assert.rejects(describeOfflineSourceImages(source.input, {
    document: { images: [{ uri: "data:image/png;base64,!!!!" }] }
  }), /data URI/);
  const abort = new AbortController();
  abort.abort(new Error("test abort"));
  await assert.rejects(readOfflineSourceRange(join(source.root, "images.bin"), 0, 12, abort.signal), /test abort/);
  const descriptors = await describeOfflineSourceImages(source.input, { document: source.document });
  await writeFile(join(source.root, "external image.png"), Buffer.from("truncated"));
  await assert.rejects(readOfflineSourceImage(descriptors[0]), /exceeds source|signature/);
  await writeFile(join(source.root, "external image.png"), png);
  const retried = await describeOfflineSourceImages(source.input, { document: source.document });
  assert.deepEqual(await readOfflineSourceImage(retried[0]), png);
});
