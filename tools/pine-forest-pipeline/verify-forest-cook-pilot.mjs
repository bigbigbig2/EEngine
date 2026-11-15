import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { verifyAssetRelease } from "../../engine/tools/offline-release-verifier.mjs";
import { verifyOfflineScene } from "../../engine/tools/verify-offline-scene.mjs";
import { createReleaseReader } from "../../engine/tools/offline-release-reader.mjs";

const root = resolve(process.argv[2]);
const release = await verifyAssetRelease(root);
const checked = await verifyOfflineScene(root, { workers: 1 });
const read = createReleaseReader(root, release.rows, { maxCachedBytes: 8 * 1024 ** 2 });
const readJson = async id => JSON.parse(new TextDecoder().decode(await read(id, 8 * 1024 ** 2)));
const scene = await readJson(release.root.scene);
const material = await readJson(scene.material);
assert.equal(scene.sourcePlacements, 3);
assert.equal(checked.instances, 3);
assert.equal(checked.leafTriangles, 9185);
assert.equal(material.instances.length, 3);
const evidence = { schema: "pine-forest-local-cook-v1", releaseId: release.root.releaseId,
  materialInstances: material.instances.length, images: scene.images.length,
  checked, size: JSON.parse(await readFile(join(root, 'size-accounting.json'), 'utf8')).TOTAL,
  scope: "Three real primitives, 9185 triangles and 11 image products; not full forest Cook" };
await writeFile(join(root, 'independent-verification.json'), JSON.stringify(evidence, null, 2), { flag: 'wx' });
console.log(evidence);
