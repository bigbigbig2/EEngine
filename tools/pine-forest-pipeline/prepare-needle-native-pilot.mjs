/** Isolated pine_twig native Image6/BC pilot. Does not publish a forest release. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, copyFile, stat } from "node:fs/promises";
import { join, resolve, basename } from "node:path";
import { OfflineTextureWorker } from "../../engine/tools/offline-texture-worker.mjs";
import { readImagePayload } from "../../engine/tools/image-payloads.mjs";
import { hashFile } from "../../engine/tools/asset-compiler-store.mjs";

const [input, output] = process.argv.slice(2).map(p => resolve(p));
assert(input && output);
const source = JSON.parse(await readFile(join(input, "inspection.json"), "utf8"));
assert.equal(source.objects.length, 1);
assert.equal(source.objects[0].triangles, 4312);
const material = source.materials.find(m => m.name === "pine_twig");
const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");
await mkdir(output, { recursive: false });
await mkdir(join(output, "source"));
const geometry = JSON.parse(await readFile(join(input, "geometry.gltf"), "utf8"));
assert.equal(geometry.meshes.length, 1);
assert.equal(geometry.meshes[0].primitives.length, 1);
assert.equal(geometry.accessors[geometry.meshes[0].primitives[0].indices].count, 4312 * 3);
for (const buffer of geometry.buffers) {
  await copyFile(join(input, buffer.uri), join(output, basename(buffer.uri)));
  buffer.uri = basename(buffer.uri);
}
await writeFile(join(output, "geometry.gltf"), JSON.stringify(geometry));
const images = {};
for (const [role, name] of Object.entries({ base: "Image Texture.001", roughness: "Image Texture.002",
  normal: "Image Texture.003", alpha: "Image Texture.004", mask: "Image Texture.005" })) {
  const image = material.nodes.find(n => n.name === name).image;
  assert.equal(await hashFile(image.path), image.sha256);
  const instance = sharp(image.path), metadata = await instance.metadata();
  assert.equal(metadata.depth, "uchar");
  const decoded = await instance.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(decoded.info.channels, 3);
  assert.equal(decoded.info.width, 4096); assert.equal(decoded.info.height, 4096);
  images[role] = { descriptor: image, ...decoded };
}
const base = Buffer.alloc(4096 ** 2 * 4), orm = Buffer.alloc(4096 ** 2 * 3);
for (let i = 0; i < 4096 ** 2; i++) {
  for (let c = 0; c < 3; c++) base[4 * i + c] = images.base.data[3 * i + c];
  base[4 * i + 3] = images.alpha.data[3 * i];
  orm[3 * i] = 255; orm[3 * i + 1] = images.roughness.data[3 * i];
}
await sharp(base, { raw: { width: 4096, height: 4096, channels: 4 } }).png().toFile(join(output, "source/base.png"));
await sharp(orm, { raw: { width: 4096, height: 4096, channels: 3 } }).png().toFile(join(output, "source/orm.png"));
for (const role of ["normal", "mask"]) await copyFile(images[role].descriptor.path, join(output, `source/${role}.png`));
const worker = new OfflineTextureWorker(resolve("engine/tools/cook-offline-scene.mjs"));
const products = {}, started = performance.now();
try {
  for (const [role, semantic, channelMask, exactAlpha] of [
    ["base", "color-rgba", 15, true], ["normal", "normal-xy", 7, false],
    ["orm", "data-rgb", 7, false], ["mask", "color-rgb", 7, false]
  ]) {
    const sourcePath = join(output, `source/${role}.png`), folder = join(output, role);
    await mkdir(folder);
    const task = { imageSource: { source: sourcePath, offset: 0, length: (await stat(sourcePath)).size, mimeType: "image/png" },
      imageIndex: Object.keys(products).length, mimeType: "image/png",
      options: { semantic, channelMask, exactAlpha, addressU: "repeat", addressV: "repeat" },
      output: join(folder, "directory.json"), virtual: true, quality: "high", cookMode: "fixed", bcThreads: 4 };
    const path = join(folder, "task.json");
    await writeFile(path, JSON.stringify(task));
    await worker.run(path);
    const receipt = JSON.parse(await readFile(task.output + ".receipt.json", "utf8"));
    // Loose locators are bounded diagnostic copies of authenticated packed data;
    // they use the existing ImageTextureSource.open transport convention.
    for (const item of new Map(receipt.directory.items.map(i => [i.sha256, i])).values()) {
      await writeFile(join(folder, item.sha256 + ".blob"), await readImagePayload(folder, item.sha256));
    }
    products[role] = { directory: `${role}/directory.json`, identity: receipt.identity, byteLength: receipt.byteLength,
      payloadBytes: receipt.payloadBytes, wallMs: receipt.wallMs, logicalSemantic: receipt.directory.logicalSemantic,
      planes: receipt.directory.planes.map(p => [p.semantic, p.target, p.mode]),
      sourceSha256: await hashFile(sourcePath) };
  }
} finally {
  await worker.close();
}
await writeFile(join(output, "pilot.json"), JSON.stringify({ source: source.objects[0], geometry: "geometry.gltf", products,
  images: Object.fromEntries(Object.entries(images).map(([role, image]) => [role, image.descriptor])),
  wallMs: performance.now() - started,
  scope: "4312-triangle source geometry and four 4K native Image6 products; prototype-only, no final spec/forest release" }, null, 2));
console.log({ output, products });
