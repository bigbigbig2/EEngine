import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineSemanticFixture } from "../helpers/offline-semantic-fixture.mjs";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";
import { readAssembledOfflineGeometry } from "../../tools/offline-assembled-geometry.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { cookRangeScene } from "../../tools/cook-range-gltf-scene.mjs";
import { AssetCompilerStore, hashFile } from "../../tools/asset-compiler-store.mjs";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";

test("completed pipeline restores without a checkpoint or LOD reads and publishes identical products", async () => {
  const root = await mkdtemp(join(tmpdir(), "publication-resume-"));
  const input = join(root, "source.glb"), output = join(root, "output"), cas = join(root, "cas");
  await writeFile(input, offlineSemanticFixture({ edit(document) {
    document.images = []; document.textures = [];
    document.materials = [{}, {}, {}];
    // One geometry product owns independent models; prototype count != pack count.
    document.meshes.push(structuredClone(document.meshes[0]));
    document.nodes[1].mesh = 1;
  } }).glb);
  const catalog = await readOfflineCatalog(input);
  try {
    const compiled = await compileOfflineGeometry({ input, output, cas, catalog });
    assert.ok(compiled.prototypes.length > compiled.packs.length);
    const restore = { output, cas, catalog: { ...catalog, semanticInput() { assert.fail("must not import"); } }, cookerHash: await hashFile(NATIVE_COOKER_PATH) };
    const lodIds = new Set(compiled.jobs.map((job) => job.lodBlob));
    const extent = AssetCompilerStore.prototype.extent;
    AssetCompilerStore.prototype.extent = function(id, ...args) {
      assert.ok(!lodIds.has(id), "publication restore cannot rescan unused intermediate LOD payload");
      return extent.call(this, id, ...args);
    };
    try { assert.deepEqual(await readAssembledOfflineGeometry(restore), compiled); }
    finally { AssetCompilerStore.prototype.extent = extent; }
    const baseline = await compileAssetRelease({ output, cas, compiled, catalog });
    const report = await cookRangeScene({ input, output, cas, resumePublication: true });
    assert.equal(report.geometryPipelineMode, "restore-assembled");
    assert.equal(report.source.triangles, compiled.sourceTriangles);
    assert.equal(JSON.parse(await readFile(join(output, "release.json"))).releaseId, baseline.root.releaseId);
    const saved = await readFile(join(output, "geometry-cook.json"));
    const altered = JSON.parse(saved); altered.jobs[0].actionKey = "0".repeat(64);
    await writeFile(join(output, "geometry-cook.json"), JSON.stringify(altered));
    await assert.rejects(readAssembledOfflineGeometry(restore), /mismatch/);
    await writeFile(join(output, "geometry-cook.json"), saved);
    const mapPath = join(output, "source-map.json"), mapSaved = await readFile(mapPath);
    const map = JSON.parse(mapSaved); map.placements.pop();
    await writeFile(mapPath, JSON.stringify(map));
    await assert.rejects(readAssembledOfflineGeometry(restore), /placement coverage/);
    await writeFile(mapPath, mapSaved);
    await assert.rejects(readAssembledOfflineGeometry({ ...restore, cookerHash: "0".repeat(64) }), /Missing committed action/);
    await assert.rejects(readAssembledOfflineGeometry({ ...restore, catalog: { ...catalog, sourceSnapshot: "0".repeat(64) } }), /Missing committed action/);
    const emptyCas = join(root, "empty-cas");
    await assert.rejects(readAssembledOfflineGeometry({ ...restore, cas: emptyCas }), /Missing committed action/);
    assert.deepEqual(await readdir(join(emptyCas, "commits")), [], "resume cannot create replacement geometry actions");
    assert.equal(JSON.parse(await readFile(join(output, "release.json"))).releaseId, baseline.root.releaseId);
    const controller = new AbortController(); controller.abort(new Error("cancel resume"));
    await assert.rejects(readAssembledOfflineGeometry({ ...restore, signal: controller.signal }), /cancel resume/);
    assert.deepEqual(await readAssembledOfflineGeometry(restore), compiled);
  } finally { await catalog.close(); }
});
