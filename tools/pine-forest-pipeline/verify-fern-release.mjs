import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { verifyOfflineScene } from "../../engine/tools/verify-offline-scene.mjs";
import { verifyAssetRelease } from "../../engine/tools/offline-release-verifier.mjs";
import { createReleaseReader } from "../../engine/tools/offline-release-reader.mjs";
import { hashFile } from "../../engine/tools/asset-compiler-store.mjs";
import { readImageTextureDirectory } from "../../engine/.test-dist/assets/ImageTextureProduct.js";
import { readInstanceProduct } from "../../engine/.test-dist/assets/InstanceProduct.js";
import { DrawSide, TransparencyMode } from "../../engine/.test-dist/material/enums.js";

const [pipeline, releaseRoot, comparison, evidence] = process.argv.slice(2, 6).map(p => resolve(p));
const candidateDirectory = resolve(pipeline, process.argv[6] ?? "fern-material-candidates-v2");
const placementSuffix = process.argv[7] ?? "";
assert(pipeline && releaseRoot && comparison && evidence, "verify-fern-release.mjs <pipeline> <releases> <opacity screen> <evidence JSON>");
const json = async path => JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");
const packed = await json(join(candidateDirectory, "candidates.json"));
const blend = join(pipeline, "..", "polyhaven_pine_fir_forest.blend");
assert.equal(await hashFile(blend), "fdce77741081f462f11e5cefe8bf79a0bc796727dbb6e51d12fc6cf20e9c9cfb");
const results = [];
for (const [name, candidateName, method] of [["fixed", "fixed-mask", "nvtt-bilinear-coverage-v1"],
  ["mean", "mean-opacity", "mean-alpha-v1"]]) {
  const directory = join(releaseRoot, name);
  const { root, rows, files } = await verifyAssetRelease(directory);
  const checked = await verifyOfflineScene(directory, { workers: 1 });
  const read = createReleaseReader(directory, rows, { maxCachedBytes: 8 * 1024 ** 2 });
  const readJson = async id => JSON.parse(new TextDecoder().decode(await read(id, 8 * 1024 ** 2)));
  const scene = await readJson(root.scene);
  assert.equal(scene.sourcePlacements, 3289);
  assert.equal(scene.placements, 3289);
  assert.equal(checked.instances, 3289);
  assert.equal(checked.leafTriangles, 78);
  assert.equal(scene.evidence.qualityEvaluated, false);
  const placements = join(pipeline, `fern-${name}${placementSuffix}-placements`);
  const source = await json(join(placements, "scene.gltf"));
  const catalogCheck = await json(join(placements, "verification.json"));
  assert.equal(scene.source.sha256, catalogCheck.output_gltf_sha256);
  const seen = new Uint8Array(source.nodes.length);
  for (const id of scene.cellPages) for (const cell of await readJson(id)) {
    for (const block of (await readJson(cell.blob)).blocks) {
      const product = readInstanceProduct(await read(block.blob, 4 * 1024 ** 2));
      assert.equal(product.ids.length, block.count);
      for (let row = 0; row < product.ids.length; row++) {
        const id = product.ids[row];
        assert(id < seen.length && seen[id]++ === 0, `Missing or duplicate instance ${id}`);
        assert.equal(product.flags[row], 7);
        for (let axis = 0; axis < 16; axis++) {
          const got = product.matrices[row * 16 + axis], expected = source.nodes[id].matrix[axis];
          assert(Object.is(got, expected) || (got === 0 && expected === 0), `Matrix ${id}/${axis} changed`);
        }
      }
    }
  }
  assert(seen.every(value => value === 1));
  const material = await readJson(scene.material);
  const instance = material.instances[0], definition = material.definitions[instance.definition];
  assert.equal(definition.side, DrawSide.Double);
  assert.equal(definition.alphaMode, TransparencyMode.AlphaTested);
  assert.equal(instance.alphaCutoff, .5);
  const candidate = packed.candidates.find(c => c.name === candidateName);
  if (candidate.hash) assert.deepEqual(instance.alphaHash, candidate.hash);
  else assert.equal(instance.alphaHash, undefined);
  const dirs = await Promise.all(scene.images.map(id => read(id).then(readImageTextureDirectory)));
  assert.equal(dirs.length, 3);
  const alpha = dirs.find(d => d.coverageProfile);
  assert.equal(alpha.coverageProfile.method, method);
  assert.equal(alpha.colorEncoding, candidate.hash ? "premultiplied-linear-v1" : undefined);
  const plane = alpha.planes.findIndex(p => p.semantic === "exact-r");
  assert(plane >= 0);
  const originalPath = join(candidateDirectory, "images", candidate.image);
  assert.equal(await hashFile(originalPath), packed.outputs[candidate.image].sha256);
  const original = await sharp(originalPath).raw().toBuffer({ resolveWithObject: true });
  assert.equal(original.info.channels, 4);
  assert.equal(original.info.width, alpha.width);
  assert.equal(original.info.height, alpha.height);
  const visited = new Uint8Array(alpha.width * alpha.height);
  const exactItems = alpha.items.filter(item => item.plane === plane);
  for (const item of exactItems.filter(i => i.mip === 0)) {
    assert.equal(item.kind, "exact");
    const payload = await read(item.sha256, 4 * 1024 ** 2);
    const data = item.codec === "zstd" ? zstdDecompressSync(payload) : payload;
    assert.equal(data.length, item.width * item.height);
    for (let y = 0; y < item.height; y++) for (let x = 0; x < item.width; x++) {
      const pixel = (item.y + y) * alpha.width + item.x + x;
      assert(visited[pixel]++ === 0, "Exact alpha mip zero overlaps");
      if (data[y * item.width + x] !== original.data[pixel * 4 + 3])
        throw new Error(`Exact alpha mismatch at texel ${pixel}`);
    }
  }
  assert(visited.every(n => n === 1));
  const decodedR8 = exactItems.reduce((sum, item) => sum + item.decodedBytes, 0);
  const intermediate = (await json(join(directory, "cook-receipt.json"))).products;
  const intermediateProducts = [];
  for (const product of intermediate) {
    const receipt = await json(join(directory, product.receipt));
    assert.equal(receipt.identity, product.identity);
    const size = (await stat(join(directory, product.uri))).size;
    assert.equal(size, product.byteLength);
    intermediateProducts.push({ imageIndex: receipt.imageIndex, directoryBytes: size, payloadBytes: receipt.payloadBytes });
  }
  const accounting = await json(join(directory, "size-accounting.json"));
  results.push({ candidateName, release: directory, releaseId: root.releaseId, checked,
    matrixValuesChecked: 16 * checked.instances, exactAlphaBaseTexelsChecked: visited.length,
    baseDimensions: packed.baseDimensions,
    exactAlpha: { method, bytesReferenced: exactItems.reduce((sum, item) => sum + item.bytes, 0), decodedR8 },
    imageTargets: dirs.map(d => d.planes.map(p => [p.semantic, p.target, p.mode])),
    sourceBytes: scene.source.bytes,
    shardAndLocatorBytes: [...files.values()].reduce((sum, file) => sum + file.bytes, 0),
    releaseClosureBytes: accounting.TOTAL.physicalBytes,
    cook: await json(join(releaseRoot, name + ".resources.json")),
    intermediateProducts, accounting });
}
const opacity = await json(join(comparison, "opacity.json"));
const screens = Object.entries(opacity.views).map(([candidate, views]) => ({ candidate, views: views.length,
  minIou: Math.min(...views.map(x => x.silhouette_iou)),
  maxCoverageError: Math.max(...views.map(x => Math.abs(x.coverage_relative_error))),
  passedViews: views.filter(x => x.screen_pass).length }));
const sourceFiles = ["extract-fern-material.py", "pack-fern-material.mjs", "assemble-gltf.mjs",
  "compare-fern-opacity.py", "verify-fern-release.mjs"];
const toolHashes = Object.fromEntries(await Promise.all(sourceFiles.map(async file =>
  [file, await hashFile(join(import.meta.dirname, file))])));
const report = { schema: "pine-fern-material-pilot-v1", scope: "isolated real fern material and all 3289 of its source placements",
  object: packed.source.object, sourceMaterial: packed.source.material, sourceImages: packed.source.textures,
  profiles: packed.candidates, packedImages: packed.outputs, baseDimensions: packed.baseDimensions,
  resamplingFilter: packed.filter,
  sourceConversion: { baseRoughnessAndMask: "normalized ushort to nearest UNORM8", normalFile: "unchanged; existing cooker owns canonical decode",
    transmission: "base-color-tinted constant weight; source weight is 0.5*a and attenuates the reflection branch" },
  shape: { sourceTriangles: 78, placements: 3289, logicalTriangles: 78 * 3289 }, results, screens, toolHashes,
  comparison: { path: comparison, resources: await json(join(comparison, "resources.json")), raw: opacity },
  qualification: "Offline product integrity and pre-codec opacity only; no native color, backlight, shadow, temporal or GPU qualification" };
await writeFile(evidence, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
console.log({ shape: report.shape, screens, results: results.map(r => [r.candidateName, r.releaseClosureBytes, r.exactAlpha.decodedR8]), evidence });
