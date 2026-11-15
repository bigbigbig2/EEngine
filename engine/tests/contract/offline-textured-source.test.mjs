import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { cookOfflineScene } from "../../tools/cook-offline-scene.mjs";
import { cookRangeScene } from "../../tools/cook-range-gltf-scene.mjs";
import { verifyAssetRelease } from "../../tools/offline-release-verifier.mjs";

const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");

test("textured external glTF uses the common Image producer, immutable dependencies and atomic retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "eengine-textured-source-"));
  const input = join(root, "scene.gltf"), output = join(root, "out"), cas = join(root, "cas");
  const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const uv = Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1]).buffer);
  await writeFile(join(root, "mesh.bin"), Buffer.concat([positions, uv]));
  const encoded = await sharp(Buffer.from([100, 180, 20, 255, 30, 60, 20, 0,
    50, 140, 10, 100, 80, 130, 60, 220]), { raw: { width: 2, height: 2, channels: 4 } }).png().toBuffer();
  const image = join(root, "cutout.png");
  await writeFile(image, encoded);
  const document = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    buffers: [{ uri: "mesh.bin", byteLength: positions.length + uv.length }],
    bufferViews: [{ buffer: 0, byteLength: positions.length },
      { buffer: 0, byteOffset: positions.length, byteLength: uv.length }],
    accessors: [{ bufferView: 0, componentType: 5126, type: "VEC3", count: 3, min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, type: "VEC2", count: 3 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    images: [{ uri: "cutout.png" }], textures: [{ source: 0 }],
    materials: [{ alphaMode: "MASK", alphaCutoff: .5, doubleSided: true,
      pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 },
      extras: { eengineFoliage: { preserveCoverage: true, translucencyWeight: .3 } } }] };
  await writeFile(input, JSON.stringify(document));
  const options = { input, output, cas, workers: 1, tiled: true, cookMode: "fixed",
    memoryLimit: 1024 ** 3, assemblyMemoryBudget: 1024 ** 3,
    domainCapacityBytes: 128 * 1024 ** 2 };
  await cookRangeScene(options);
  const release = await readFile(join(output, "release.json"));
  const first = await verifyAssetRelease(output);
  assert(first.rows.some(r => r.kind === "image-product"));
  assert(first.rows.some(r => r.kind === "exact-alpha"));
  const receipt = JSON.parse(await readFile(join(output, "cook-receipt.json"), "utf8"));
  assert.equal(receipt.source.cookedImages, 1);
  assert.equal(receipt.evidence.qualityEvaluated, false);
  assert.equal(receipt.source.rootBytes, Buffer.byteLength(JSON.stringify(document)));
  await cookOfflineScene({ ...options, publishOnly: true });
  assert.deepEqual(await readFile(join(output, "release.json")), release);
  await writeFile(image, Buffer.concat([encoded, Buffer.from([0])]));
  await assert.rejects(cookOfflineScene({ ...options, publishOnly: true }), /checkpoint differs/);
  assert.deepEqual(await readFile(join(output, "release.json")), release);
  await writeFile(image, encoded);
  await cookOfflineScene({ ...options, publishOnly: true });
  assert.deepEqual(await readFile(join(output, "release.json")), release);
  await verifyAssetRelease(output);
  const controller = new AbortController();
  controller.abort(new Error("cancel textured source"));
  await assert.rejects(cookRangeScene({ ...options, signal: controller.signal }), /cancel textured source/);
  assert.deepEqual(await readFile(join(output, "release.json")), release);
});
