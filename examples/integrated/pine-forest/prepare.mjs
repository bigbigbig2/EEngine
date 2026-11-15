import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishScenePackage } from '../../../engine/tools/extreme-web-asset/scene-package.mjs';
import { verifyOfflineScene } from '../../../engine/tools/verify-offline-scene.mjs';
import { verifyAssetRelease } from '../../../engine/tools/asset-package-planner.mjs';
import { createReleaseReader } from '../../../engine/tools/offline-release-reader.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const pipeline = resolve(process.env.PINE_FOREST_PIPELINE_DIR ?? 'D:/data/opensourceModel/forest/pipeline-2026-11-14');
const cooked = resolve(process.env.PINE_FOREST_COOK_DIR ?? join(pipeline, 'forest-full-cook-v1'));
const output = resolve(process.env.PINE_FOREST_RELEASE_DIR ?? join(repo, '.local/assets/pine-forest'));
const json = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
const seal = await json(join(pipeline, 'forest-cook-source-v2/cook-input.json'));
const receipt = await json(join(cooked, 'cook-receipt.json'));
assert.equal(seal.status, 'cook_input_ready');
assert.equal(receipt.source.triangles, seal.uniqueTriangles);
assert.equal(receipt.source.materials, 30);
const verified = await verifyOfflineScene(cooked, { workers: 1,
  onProgress: event => console.log(JSON.stringify(event)) });
await writeFile(join(cooked, 'full-verification.json'), JSON.stringify(verified, null, 2));
// Source primitives retain material/mesh identity; the compiler also interns
// identical geometry domains. Verify their exact asset membership, not the
// pre-intern sum (eight repeated sapling domains account for 502 triangles).
const geometry = await json(join(cooked, 'geometry-cook.json'));
const uniqueAssets = new Map();
for (const prototype of geometry.prototypes) for (const domain of prototype.domains) {
  const job = geometry.jobs.find(j => j.mesh === prototype.mesh && j.primitive === domain.sourcePrimitive);
  assert(job);
  assert.equal(job.leafTriangles, job.sourceTriangles);
  const prior = uniqueAssets.get(domain.asset);
  if (prior !== undefined) assert.equal(prior, job.leafTriangles);
  uniqueAssets.set(domain.asset, job.leafTriangles);
}
assert.equal(geometry.sourceTriangles, seal.uniqueTriangles);
assert.equal(verified.leafTriangles, [...uniqueAssets.values()].reduce((sum, count) => sum + count, 0));
const release = await verifyAssetRelease(cooked);
const read = createReleaseReader(cooked, release.rows, { maxCachedBytes: 8 * 1024 ** 2 });
const scene = JSON.parse(new TextDecoder().decode(await read(release.root.scene, 8 * 1024 ** 2)));
assert.equal(scene.sourcePlacements, seal.componentPlacements);
const authored = await json(join(repo, '.local/pine-forest/source-v3/cameras.json'));
const names = { 'trunk-near': '树皮近景', 'canopy-up': '仰望树冠', 'dense-forest': '林间小径',
  'grass-near': '草地近景', 'road-rock': '河岸与岩石', 'terrain-far': '森林全景',
  'needle-backlight': '针叶逆光', 'lod-transition': '林间远望' };
const basis = value => [value[0], value[2], -value[1]];
const cameras = authored.cameras.map(view => {
  const matrix = view.matrix_world;
  const eye = view.eye ?? matrix.slice(0, 3).map(row => row[3]);
  const target = view.target ?? eye.map((v, axis) => v - matrix[axis][2] * 10);
  const lens = view.lens ?? 35;
  // Blender AUTO sensor fit uses horizontal sensor width at landscape output.
  const fov = 2 * Math.atan(36 / (2 * lens) / (1920 / 1080)) * 180 / Math.PI;
  return { id: view.id, label: names[view.id], eye: basis(eye), target: basis(target), fov };
});
const published = await publishScenePackage(cooked, output);
const info = { schema: 'pine-forest-scene-info-v1', releaseId: release.root.releaseId,
  source: receipt.source, authoredRoots: seal.authoredRoots, sourceComponentPlacements: seal.componentPlacements,
  runtimePlacements: scene.placements, cells: scene.cellCount, bounds: scene.bounds,
  cameras, published, verification: verified,
  size: (await json(join(cooked, 'size-accounting.json'))).TOTAL,
  water: false, sourceBlendSha256: seal.immutableSource.sha256,
  provenance: { name: 'Poly Haven Pine Forest', url: 'https://polyhaven.com/collections/pine_forest', license: 'CC0' },
  quality: 'Moderate offline material profile; original placement density. Full native Showcase qualification is separate.' };
await writeFile(join(output, 'scene-info.json'), JSON.stringify(info, null, 2));
console.log(JSON.stringify({ output, releaseId: release.root.releaseId, published }, null, 2));
