import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWrite, embedGltf, fetchSourceFile, sha256, sourcePath } from "./source.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";

import { localAssetPaths } from "../../lib/local-asset-paths.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const paths = localAssetPaths(root, "sponza");
const assets = paths.root;
const source = fileURLToPath(new URL("./assets/source/", import.meta.url));
const scratch = paths.cook;
const lock = JSON.parse(await readFile(new URL("./source-lock.json", import.meta.url), "utf8"));
const allowed = new Set(["--download-only"]);
for (const argument of process.argv.slice(2)) {
  if (!allowed.has(argument)) throw new Error(`Unknown Sponza preparation option: ${argument}`);
}
function run(script, args = []) {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [resolve(root, script), ...args], {
      cwd: root,
      windowsHide: true,
      stdio: "inherit"
    });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? accept() : reject(new Error(`${script}: exit ${code}`))));
  });
}

let next = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (next < lock.files.length) {
      const entry = lock.files[next++];
      let failure;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await fetchSourceFile(source, entry);
          failure = null;
          break;
        } catch (error) {
          failure = error;
          if (attempt < 2) await new Promise((done) => setTimeout(done, 1000 * (attempt + 1)));
        }
      }
      if (failure) throw failure;
      console.log(`Verified ${entry.path}`);
    }
  })
);
const document = JSON.parse(await readFile(resolve(source, "Sponza.gltf"), "utf8"));
const packed = await embedGltf(document, (uri) => readFile(sourcePath(source, uri)));
assert.equal(packed.document.images.length, 69);
assert.deepEqual(packed.document.nodes, document.nodes);
assert.deepEqual(packed.document.meshes, document.meshes);
assert.deepEqual(packed.document.materials, document.materials);
assert.deepEqual(packed.document.accessors, document.accessors);
const glb = resolve(source, "Sponza.source.glb");
await atomicWrite(glb, packed.bytes);
const sourceIdentity = { revision: lock.revision, files: lock.files, packedSha256: sha256(packed.bytes) };
await atomicWrite(resolve(source, "source-identity.json"), JSON.stringify(sourceIdentity, null, 2) + "\n");
if (!process.argv.includes("--download-only")) {
  // A fresh emitted cooker and native binary are part of the recipe, not old-schema cache repair.
  await run("tools/test-build.mjs");
  await run("engine/tools/build-native-cooker.mjs");
  await stat(resolve(root, ".local/image-resample-build/image-resample.exe"));
  await run("engine/tools/cook-offline-scene.mjs", [glb, scratch, "4", "--vt", "--fixed"]);
  const manifest = JSON.parse(await readFile(resolve(scratch, "cook-receipt.json"), "utf8"));
  assert.equal(manifest.source.sha256, sourceIdentity.packedSha256);
  assert.equal(manifest.source.triangles, 262267);
  assert.equal(manifest.source.primitives, 103);
  assert.equal(manifest.source.materials, 25);
  assert.equal(manifest.source.images, 69);
  assert.equal(document.materials.filter((m) => m.alphaMode === "MASK").length, 3);
  const published = await publishScenePackage(scratch, paths.root);
  // The AVIF encoder build record is provenance only; the BC cook path does not consume it.
  const nativeBuildPath = resolve(root, ".local/extreme-web-asset/native-build.json");
  const nativeBuild = await readFile(nativeBuildPath, "utf8").then(JSON.parse, (error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  await atomicWrite(
    resolve(assets, "scene-info.json"),
    JSON.stringify(
      {
        revision: lock.revision,
        sourceSha256: sourceIdentity.packedSha256,
        source: manifest.source,
        cook: manifest.evidence,
        nativeBuild,
        published,
        sourceBytes: lock.files
          .filter((entry) => !entry.path.startsWith("LICENSES/"))
          .reduce((sum, entry) => sum + entry.bytes, 0),
        bounds: {
          min: [-15.367568112732783, -1.0115400260729146, -9.462457480692592],
          max: [14.399265332365871, 11.435466363467981, 8.84340862316435]
        },
        metersPerWorldUnit: 1,
        adaptations: [
          "Container-only external glTF to embedded GLB; original root scale retained",
          "No three.js runtime, probe grid, light bake or material overrides"
        ],
        qualitySearchPassed: false
      },
      null,
      2
    ) + "\n"
  );
  console.log(JSON.stringify({ published, sourceSha256: sourceIdentity.packedSha256 }, null, 2));
}
