import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { readImageTextureDirectory } from "../../../engine/.test-dist/assets/ImageTextureProduct.js";
import { localAssetPaths } from "../../lib/local-asset-paths.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
process.env.EENGINE_ASSET_COMPILER_STORE ??= join(root, ".local/aerial-rocks-terrain/compiler-store");
const { AssetCompilerStore, canonicalJson, contentHash } = await import("../../../engine/tools/asset-compiler-store.mjs");
const { planAssetRelease, verifyAssetRelease } = await import("../../../engine/tools/asset-package-planner.mjs");
const { readBlob } = await import("../../../engine/tools/asset-release-accounting.mjs");
const { composeAssetReleases } = await import("../../../engine/tools/compose-asset-releases.mjs");
const { publishScenePackage } = await import("../../../engine/tools/extreme-web-asset/scene-package.mjs");
const { verifyOfflineScene } = await import("../../../engine/tools/verify-offline-scene.mjs");
const paths = localAssetPaths(root, "virtual-texture-terrain");
const sky = resolve(root, "examples/modules/sky-atmosphere/assets/cooked");
const sourceOption = process.argv.indexOf("--source");
if (sourceOption >= 0 && !process.argv[sourceOption + 1]) throw new Error("--source requires a Blender asset file/directory");
const input = sourceOption >= 0 ? resolve(process.argv[sourceOption + 1]) : "D:/models/aerial_rocks_02_8k.blend";
const run = (args) => new Promise((accept, reject) => {
  const child = spawn(process.execPath, args, { cwd: root, stdio: "inherit", windowsHide: true });
  child.once("error", reject);
  child.once("exit", (code) => code === 0 ? accept() : reject(new Error(`Terrain preparation/cook exited ${code}`)));
});
const forwarded = [];
for (const flag of ["--memory-mib", "--system-reserve-mib"]) {
  const index = process.argv.indexOf(flag);
  if (index >= 0) {
    if (!process.argv[index + 1]) throw new Error(`${flag} requires a value`);
    forwarded.push(flag, process.argv[index + 1]);
  }
}
await run(["examples/modules/virtual-texture-terrain/prepare-terrain.mjs", input]);
const sourceReport = JSON.parse(await readFile(join(root, ".local/aerial-rocks-terrain/source/source-report.json"), "utf8"));
const terrain = join(paths.cook, "terrain");
await run(["engine/tools/cook-offline-scene.mjs", sourceReport.target, terrain, "1",
  "--vt", "--fixed", "--geometry-concurrency", "1", ...forwarded]);
const skyClosure = await verifyAssetRelease(sky);
const terrainClosure = await verifyAssetRelease(terrain);
const terrainRoot = terrainClosure.root;
const terrainScene = JSON.parse(await readBlob(terrain, terrainClosure.rows, terrainRoot.scene));
const terrainMaterials = JSON.parse(await readBlob(terrain, terrainClosure.rows, terrainScene.material));
assert.equal(terrainScene.sourceTriangles, sourceReport.geometry.triangles);
assert.equal(terrainScene.placements, 1);
assert.equal(terrainMaterials.instances.length, 1);
assert.equal(terrainMaterials.definitions[terrainMaterials.instances[0].definition].alphaMode, 0);
assert.equal(terrainScene.images.length, 3);
for (const identity of terrainScene.images) {
  const image = readImageTextureDirectory(await readBlob(terrain, terrainClosure.rows, identity));
  assert.equal(image.width, 8192);
  assert.equal(image.height, 8192);
  assert.equal(image.mipCount, 14);
  assert.ok(image.planes.every((plane) => plane.mode === "virtual" && plane.addressU === "clamp-to-edge" && plane.addressV === "clamp-to-edge"));
  assert.ok(image.items.every((item) => item.kind === "bc-page"));
}
const identity = contentHash(Buffer.concat([
  await readFile(fileURLToPath(import.meta.url)),
  Buffer.from(skyClosure.root.releaseId + terrainRoot.releaseId)
]));
const receiptPath = join(paths.root, "cook-assets-receipt.json");
const prior = await readFile(receiptPath, "utf8").then(JSON.parse, error => {
  if (error.code !== "ENOENT") throw error;
  return null;
});

if (!process.argv.includes("--force") && prior?.identity === identity) {
  const published = await verifyAssetRelease(paths.root);
  console.log(JSON.stringify({ state: "ready", releaseId: published.root.releaseId, reused: true }));
} else {
  const read = id => readBlob(sky, skyClosure.rows, id);
  const json = async id => JSON.parse(await read(id));
  const source = await json(skyClosure.root.scene);
  const material = await json(source.material);
  // The copied sky scene's attachMaterials contract identifies slot 0 as ground.
  const groundModel = await json(source.models[0]);
  assert.deepEqual(groundModel.materials, [0], "Sky ground material ownership changed");
  assert.equal(groundModel.domains.length, 1);
  assert.equal(groundModel.domains[0].boundsSphere[1], 0);
  const geometry = await json(groundModel.geometry);
  const groundInstance = material.instances[0];
  const bindings = material.bindings[groundInstance.bindings];
  const images = [...new Set(bindings.flatMap(binding => binding.image === null ? [] : [binding.image]))];
  assert.equal(images.length, 1, "Expected the original offline grid image");

  const scratch = join(paths.cook, "ground-selection");
  await mkdir(scratch, { recursive: true });
  const store = new AssetCompilerStore(join(paths.cook, "store"));
  const rows = new Map(skyClosure.rows.map(row => [row.id, row]));
  const blobs = new Map();
  const put = async (bytes, kind) => {
    const id = contentHash(bytes);
    if (!blobs.has(id)) {
      const path = join(scratch, id);
      await writeFile(path, bytes);
      const blob = await store.put(path);
      blobs.set(id, { ...blob, kind, priority: 1, affinity: kind });
    }
    return id;
  };
  const putJson = (value, kind) => put(Buffer.from(canonicalJson(value)), kind);
  const retain = async id => {
    const row = rows.get(id);
    assert.ok(row, "Ground dependency missing from the original release");
    assert.equal(await put(await read(id), row.kind), id, "Reused bytes must preserve their hash");
  };
  for (const id of [source.models[0], groundModel.geometry, geometry.metadata,
    ...geometry.pages.flatMap(page => [page.geometry, page.query])]) await retain(id);
  for (const id of images) {
    await retain(id);
    for (const item of readImageTextureDirectory(await read(id)).items) await retain(item.sha256);
  }

  const cells = [];
  let placements = 0;
  for (const page of source.cellPages) {
    for (const entry of await json(page)) {
      const cell = await json(entry.blob);
      const blocks = cell.blocks.filter(block => block.model === 0);
      if (!blocks.length) continue;
      for (const block of blocks) await retain(block.blob);
      const count = blocks.reduce((sum, block) => sum + block.count, 0);
      placements += count;
      cells.push({ ...entry, count, blob: await putJson({ ...cell, blocks }, "cell") });
    }
  }
  assert.equal(placements, 1, "Keep exactly the original ground placement");
  const groundMaterial = {
    ...material,
    definitions: [material.definitions[groundInstance.definition]],
    parameters: [material.parameters[groundInstance.parameters]],
    bindings: [bindings],
    instances: [{ ...groundInstance, definition: 0, parameters: 0, bindings: 0 }]
  };
  const groundScene = await putJson({
    ...source,
    material: await putJson(groundMaterial, "material"),
    models: [source.models[0]],
    images,
    cellPages: [await putJson(cells, "cell-directory")],
    cellCount: cells.length,
    placements: 1,
    sourcePlacements: 1,
    sourceTriangles: 2,
    source: { ...source.source, triangles: 2, meshes: 1, primitives: 1, materials: 1 },
    selection: { releaseId: skyClosure.root.releaseId, model: source.models[0] }
  }, "scene");
  const ground = join(paths.cook, "ground");
  await planAssetRelease({ output: ground, store, blobs: [...blobs.values()], scene: groundScene,
    qualityEvaluated: skyClosure.root.qualityEvaluated });
  const groundVerified = await verifyOfflineScene(ground, { workers: 1, ioConcurrency: 1 });
  assert.equal(groundVerified.leafTriangles, 2);
  const composed = join(paths.cook, "composed");
  await composeAssetReleases([ground, terrain], composed, {
    framing: { center: [0, 2.45, 0], radius: 36 },
    example: { id: "virtual-texture-terrain", terrainReleaseId: terrainRoot.releaseId, groundTriangles: 2 }
  });
  const verification = await verifyOfflineScene(composed, { workers: 1, ioConcurrency: 1 });
  assert.equal(verification.leafTriangles, sourceReport.geometry.triangles + 2);
  assert.equal(verification.instances, 2);
  const publication = await publishScenePackage(composed, paths.root);
  const release = JSON.parse(await readFile(join(paths.root, "release.json"), "utf8"));
  const receipt = { identity, releaseId: release.releaseId, skyReleaseId: skyClosure.root.releaseId,
    terrainReleaseId: terrainRoot.releaseId, groundTriangles: 2, sourceTriangles: verification.leafTriangles,
    reusedGroundGeometry: true, reusedGroundImages: true, sourceReport: sourceReport.target, verification, publication };
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
  console.log(JSON.stringify(receipt, null, 2));
}
