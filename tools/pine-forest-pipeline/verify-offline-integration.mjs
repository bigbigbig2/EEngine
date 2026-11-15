/** Capture local, source-bound Offline integration evidence; no forest Cook. */
import assert from "node:assert/strict";
import { readFile, writeFile, stat } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { hashFile } from "../../engine/tools/asset-compiler-store.mjs";
import { NATIVE_COOKER_PATH } from "../../engine/tools/native-compiler.mjs";

const json = async file => JSON.parse(await readFile(file, "utf8"));
const capacity = await json(resolve(".local/pine-forest/placement-capacity-result.json"));
assert.equal(capacity.status, "passed");
assert.equal(capacity.count, 1114999);
assert.equal(capacity.published, capacity.count);
assert.equal(capacity.blocks, 273);
const binary = resolve(NATIVE_COOKER_PATH), receipt = await json(join(dirname(binary), "source.json"));
assert.equal(await hashFile(binary), receipt.binarySha256);
for (const path of ["src/import/GltfImporter.cpp", "cli/main.cpp", "include/eengine_asset/GeometryCooker.h"])
  assert.equal(await hashFile(resolve("engine/tools/asset-core", path)), receipt.inputs[`asset-core/${path}`]);
const logs = [];
for (const [name, passed, failed] of [
  ["placement-tests.log", 14, 0],
  ["placement-dependent-tests.log", 16, 6],
  ["placement-semantic-rerun.log", 10, 0],
  ["placement-lifecycle-final.log", 2, 0]
]) {
  const path = resolve(".local/pine-forest", name), text = await readFile(path, "utf8");
  assert(new RegExp(`pass ${passed}(?:\\r?\\n|$)`).test(text), name);
  assert(new RegExp(`fail ${failed}(?:\\r?\\n|$)`).test(text), name);
  logs.push({ path, bytes: (await stat(path)).size, sha256: await hashFile(path), passed, failed });
}
const files = [
  "engine/tools/asset-core/src/import/GltfImporter.cpp", "engine/tools/asset-core/cli/main.cpp",
  "engine/tools/asset-core/include/eengine_asset/GeometryCooker.h",
  "engine/tools/offline-asset-catalog.mjs", "engine/tools/offline-placement-store.mjs",
  "engine/tools/offline-instance-spool.mjs", "engine/tools/offline-geometry-products.mjs",
  "engine/tools/compile-offline-geometry.mjs", "engine/tools/offline-assembled-geometry.mjs",
  "engine/tools/compile-asset-release.mjs", "engine/tools/offline-source-image.mjs",
  "engine/tools/cook-offline-scene.mjs", "engine/tools/cook-range-gltf-scene.mjs",
  "engine/tests/contract/offline-placement-stream.test.mjs",
  "engine/tests/contract/offline-catalog.test.mjs",
  "engine/tests/contract/offline-geometry-checkpoint.test.mjs",
  "engine/tests/contract/offline-publication-resume.test.mjs",
  "engine/tests/contract/offline-publication-concurrency.test.mjs",
  "engine/tests/contract/offline-semantic-optimization.test.mjs",
  "engine/tests/helpers/model-glb-fixture.mjs", "engine/tests/helpers/offline-semantic-fixture.mjs",
  "engine/tests/helpers/geometry-liveness-fixture.mjs",
  "engine/tests/contract/offline-source-images.test.mjs", "engine/tests/contract/offline-textured-source.test.mjs"
];
const sourceHashes = {};
for (const path of files) sourceHashes[path] = await hashFile(resolve(path));
const blend = resolve("D:/data/opensourceModel/forest/polyhaven_pine_fir_forest.blend");
const blendHash = await hashFile(blend);
assert.equal(blendHash, "fdce77741081f462f11e5cefe8bf79a0bc796727dbb6e51d12fc6cf20e9c9cfb");
const report = { schema: "pine-offline-integration-evidence-v1", status: "passed_targeted_scope",
  sourceBlend: { path: blend, sha256: blendHash, unchanged: true },
  native: { path: binary, sha256: receipt.binarySha256, upstreamCgltf: "Nyx bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b; existing pinned cgltf, no algorithm change" },
  capacity, logs, sourceHashes,
  distinctCurrentChecks: 36,
  failuresRetained: ["2 initial Catalog test failures retained in tool transcript: array access and Windows EBUSY; no separate raw log saved for that run",
    "6 dependent test failures in placement-dependent-tests.log; migrated image/clone/cache/Windows-lease fixtures, then 10/10 semantic tests passed"],
  review: ["Native matrix emission has no scene-count-sized vector; decoded instance views still have 64MiB admission",
    "Catalog and Model placement readers authenticate page counts and complete digests; no array compatibility owner",
    "JSONL source-map reconciles every identity on resume; changed hashes cannot bless identity tampering",
    "Cell/model spill uses at most 16 writers and 4096 rows per writer, explicit 65536 group admission",
    "Standalone geometry output copies its placement store before closing its internal source session; close/abort is checked per row and between expanded Models, including buffered rows",
    "All placement pages and source snapshots complete before atomic Release root publication",
    "No runtime, Geometry/Query format, SSE, instance layout or texture encoding kernel changed"],
  notVerified: ["forest conversion/quality selection is not complete", "full forest Cook/Release",
    "Showcase, GPU limits/residency, visual qualification or RTX2060SUPER performance",
    "sampled Node memory is not a formal peak or an aggregate of Native/worker processes"] };
const output = resolve("tools/pine-forest-pipeline/results-2026-11-14/offline-integration.json");
await writeFile(output, JSON.stringify(report, null, 2) + "\n");
console.log({ status: report.status, distinctCurrentChecks: report.distinctCurrentChecks,
  placements: capacity.published, blocks: capacity.blocks, output });
