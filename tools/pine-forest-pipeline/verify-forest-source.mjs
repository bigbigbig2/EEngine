/** Independently verify the whole root/component layout through Native Catalog.
 * No Cook, material substitution or placement sampling; every matrix is checked.
 */
import assert from "node:assert/strict";
import { open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hashFile } from "../../engine/tools/asset-compiler-store.mjs";
import { readOfflineCatalog } from "../../engine/tools/offline-asset-catalog.mjs";
import { offlineMaterialInputs } from "../../engine/tools/offline-material-usage.mjs";

const [inputArg, outputArg] = process.argv.slice(2);
assert(inputArg && outputArg);
const root = resolve(inputArg);
const json = async path => JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
const receipt = await json(join(root, "source-assembly.json"));
const document = await json(join(root, "forest.gltf"));
const manifestRoot = resolve(".local/pine-forest/source-v3");
const frozen = await json(join(manifestRoot, "manifest.json"));
const prototypes = await json(join(manifestRoot, "prototypes.json"));
const roots = await readFile(join(manifestRoot, "roots.f32.bin"));
assert.equal(await hashFile(join(root, "forest.gltf")), receipt.gltfSha256);
assert.equal(await hashFile(join(manifestRoot, "manifest.json")), receipt.sourceManifestSha256);
const native = await readOfflineCatalog(join(root, "forest.gltf"));
const ids = await open(join(root, "placement-identities.u32.bin"), "r");
const expected = await open(join(root, "placement-expected.f32.bin"), "r");
const rootSeen = new Uint8Array(frozen.root_count), componentCounts = new Uint32Array(frozen.root_count);
const componentExpected = new Map(receipt.objects.map(o => [o.object, o.components]));
const seen = new Set();
let index = 0, maxMatrixError = 0;
const idPage = Buffer.alloc(4096 * 24), matrixPage = Buffer.alloc(4096 * 80);
const started = performance.now();
try {
  assert.equal(native.placements.length, receipt.componentPlacements);
  assert.equal((await ids.stat()).size, receipt.componentPlacements * 24);
  assert.equal((await expected.stat()).size, receipt.componentPlacements * 80);
  for await (const row of native.placements) {
    const local = index % 4096;
    if (!local) {
      const count = Math.min(4096, receipt.componentPlacements - index);
      assert.equal((await ids.read(idPage, 0, count * 24, index * 24)).bytesRead, count * 24);
      assert.equal((await expected.read(matrixPage, 0, count * 80, index * 80)).bytesRead, count * 80);
    }
    const at = local * 24, matrixAt = local * 80;
    const prototype = idPage.readInt32LE(at), ordinal = idPage.readInt32LE(at + 4), pid = idPage.readInt32LE(at + 8);
    const component = idPage.readInt32LE(at + 12), mesh = idPage.readInt32LE(at + 16);
    assert.equal(row.mesh, mesh);
    assert.equal(row.mesh, matrixPage.readUInt32LE(matrixAt));
    assert.equal(ordinal, matrixPage.readUInt32LE(matrixAt + 4));
    const key = `${ordinal}/${component}`;
    assert(!seen.has(key), `Duplicate root/component ${key}`);
    seen.add(key);
    if (ordinal < frozen.root_count) {
      assert.equal(roots.readUInt32LE(ordinal * 80 + 64), prototype);
      assert.equal(roots.readInt32LE(ordinal * 80 + 68), pid);
      rootSeen[ordinal] = 1;
      componentCounts[ordinal]++;
    }
    for (let axis = 0; axis < 16; axis++) {
      const error = Math.abs(row.transform[axis] - matrixPage.readFloatLE(matrixAt + 16 + axis * 4));
      maxMatrixError = Math.max(maxMatrixError, error);
      assert(error <= 2e-5, `Native matrix ${index}/${axis}: ${error}`);
    }
    index++;
  }
  assert.equal(index, receipt.componentPlacements);
  for (let i = 0; i < frozen.root_count; i++) {
    assert.equal(rootSeen[i], 1, `Missing authored root ${i}`);
    const prototype = roots.readUInt32LE(i * 80 + 64);
    assert.equal(componentCounts[i], componentExpected.get(prototypes[prototype].object), `Missing branch component ${i}`);
  }
  const materialChecks = [];
  for (const material of document.materials) {
    if (material.name === "river_flow") {
      assert.throws(() => offlineMaterialInputs({ ...document, materials: [material] }), /transmission provider/);
      materialChecks.push({ material: material.name, status: "explicit_admission_blocked_not_silently_replaced" });
      continue;
    }
    const loaded = offlineMaterialInputs({ ...document, materials: [material] });
    const actual = loaded.materials[0], usage = loaded.usages[0];
    assert.equal(loaded.compatibility[0].alphaMode, material.alphaMode);
    assert(actual.appearance_definition?.graph);
    const alphaTextures = usage.textures.filter(t => t.exactAlphaRequired);
    if (material.alphaMode === "MASK") assert(alphaTextures.length > 0, `${material.name} lost independent alpha`);
    materialChecks.push({ material: material.name, status: "native_graph_compiled_visual_pending",
      samples: usage.textures.length, exactAlphaTextures: alphaTextures.length, normalUvSet: usage.geometry.normalUvSet });
  }
  const files = [];
  for (const name of ['forest.gltf', 'geometry.bin', 'placements.bin', 'placement-identities.u32.bin', 'placement-expected.f32.bin']) {
    files.push({ name, sha256: await hashFile(join(root, name)) });
  }
  await writeFile(resolve(outputArg), JSON.stringify({ schema: "pine-forest-source-verification-v1",
    status: "complete_layout_verified_not_cook_ready", authoredRootsChecked: rootSeen.length,
    componentPlacementsChecked: index, matrixComponentsChecked: index * 16, maxNativeMatrixError: maxMatrixError,
    duplicateComponents: 0, missingRoots: 0, missingComponents: 0,
    nativeUniqueTriangles: native.tasks.reduce((sum, t) => sum + t.triangles, 0),
    primitiveCount: native.tasks.length, materialChecks, files, wallSeconds: (performance.now() - started) / 1000,
    remaining: receipt.unresolved }, null, 2), { flag: 'wx' });
  console.log({ roots: rootSeen.length, componentPlacements: index, maxMatrixError, output: outputArg });
} finally {
  await Promise.all([native.close(), ids.close(), expected.close()]);
}
