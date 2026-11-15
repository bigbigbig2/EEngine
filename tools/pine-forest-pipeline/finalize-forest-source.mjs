/** Seal a verified source, keep audit sidecars separate from Cook inputs. */
import assert from 'node:assert/strict';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hashFile } from '../../engine/tools/asset-compiler-store.mjs';

const root = resolve(process.argv[2]);
const json = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
const assembly = await json(join(root, 'source-assembly.json'));
const verification = await json(join(root, 'verification.json'));
const document = await json(join(root, 'forest.gltf'));
assert.equal(verification.missingRoots + verification.missingComponents + verification.duplicateComponents, 0);
assert.equal(verification.authoredRootsChecked, assembly.roots);
assert(!document.materials.some(m => m.name === 'river_flow'));
assert(!assembly.objects.some(o => o.object === 'river_water'));
const pipeline = resolve(root, '..');
const pilot = await json(join(pipeline, 'forest-cook-pilot-v2/independent-verification.json'));
const gpuPath = resolve('.local/pine-forest/cooked-material-pilot-gpu-summary.json');
const gpu = await json(gpuPath);
assert.equal(gpu.status, 'passed');
const materialReceipt = await json(join(pipeline, 'forest-materials-v4/materials.json'));
const prototypes = await json('.local/pine-forest/source-v3/prototypes.json');
const sourceAssets = await json('tools/pine-forest-audit/results-2026-11-14/assets.json');
const frozen = await json('.local/pine-forest/source-v3/manifest.json');
assert.equal(await hashFile(frozen.source.path), frozen.source.sha256);
const rockPath = join(pipeline, 'rock-selected-screen-v1/comparison.json');
const rock = await json(rockPath);
for (const row of rock.results.filter(r => r.label === 'candidate')) {
  assert(row.finite && row.silhouette_iou >= .99);
  if (row.case === 'shadow') assert(row.receiver_shadow_iou >= .99);
}
const assetRows = assembly.objects.map(object => {
  const original = prototypes.find(p => p.object === object.object) ?? sourceAssets.find(p => p.blender_object === object.object);
  return { asset_id: `blender:${object.object}`, blender_object: object.object,
    source_collection: original?.source_collection ?? 'unknown', type: original?.type ?? 'unknown',
    raw_triangles: original?.raw_triangles ?? 'unknown', evaluated_triangles: object.logicalTriangles,
    unique_component_triangles: object.uniqueMeshTriangles, instances: object.sourceRootCount,
    component_instances: object.componentPlacements,
    instanced_triangles: object.logicalTriangles * object.sourceRootCount,
    materials: original?.materials ?? 'unknown', texture_bytes: original?.texture_bytes ?? 'unknown',
    original_lod: original?.original_lod ?? 'unknown',
    recommended_processing: object.object === 'rock_moss_set_01_a_lod0' ? 'selected meshoptimizer 50%; preserve attributes' : 'preserve authored Render geometry; share components; existing Cooker owns DAG',
    target_triangles: object.logicalTriangles, expected_size: 'unknown',
    risk: 'Full forest native visual, contact, motion and residency qualification belongs to Showcase integration' };
});
await writeFile(join(root, 'assets.json'), JSON.stringify(assetRows, null, 2));
const fields = Object.keys(assetRows[0]);
const csv = value => '"' + (typeof value === 'object' ? JSON.stringify(value) : String(value)).replaceAll('"', '""') + '"';
await writeFile(join(root, 'assets.csv'), [fields.join(','), ...assetRows.map(row => fields.map(f => csv(row[f])).join(','))].join('\n') + '\n');
const files = [];
for (const name of new Set(['forest.gltf', ...document.buffers.map(b => b.uri), ...document.images.map(i => i.uri)])) {
  assert(!name.includes('..'));
  const path = join(root, name);
  files.push({ path: name, bytes: (await stat(path)).size, sha256: await hashFile(path) });
}
const textureBytes = files.filter(f => f.path.startsWith('images/')).reduce((sum, f) => sum + f.bytes, 0);
const logicalTriangles = assetRows.reduce((sum, a) => sum + a.instanced_triangles, 0);
const receipt = { schema: 'pine-forest-cook-source-v1', status: 'cook_input_ready',
  scope: 'Complete no-water source; bounded native product checks passed. Full forest Cook and Showcase not executed.',
  gltf: join(root, 'forest.gltf'), authoredRoots: assembly.roots, ordinaryObjects: assembly.ordinaryMembers,
  componentPlacements: assembly.componentPlacements, sharedMeshes: assembly.meshes,
  primitiveCount: verification.primitiveCount, uniqueTriangles: verification.nativeUniqueTriangles, logicalTriangles,
  materials: document.materials.length, textureBindings: document.textures.length,
  uniqueImageFiles: files.filter(f => f.path.startsWith('images/')).length, textureSourceBytes: textureBytes,
  cookSourceBytes: files.reduce((sum, f) => sum + f.bytes, 0), geometryBytes: assembly.sourceGeometryBytes,
  placementBytes: assembly.placementBytes, metadataBytes: assembly.gltfBytes,
  textureProfile: { colorAndNormal: '2048 maximum', roughness: '1024 maximum', coverageAndMask: '4096 maximum',
    basis: 'Existing canonical resampler; content dedup by bytes, semantic bindings distinct. Signed-Z normals use linear XYZ.' },
  geometryProfile: assembly.geometrySelection, waterExcluded: assembly.excludedWater,
  immutableSource: frozen.source, selectedRockScreen: { path: rockPath, sha256: await hashFile(rockPath) },
  materialsKnownDifferences: materialReceipt.materials.filter(m => m.differences?.length).map(m => ({ material: m.material, differences: m.differences })),
  visualNotes: ['Pine bark uses the previously selected softer offline normal.',
    'Tree trunk source extreme bump and dead tree BOX blend have visible differences; simplified normal/parameter mixture is explicit, not Cycles parity.',
    'Fir tint uses a 2D world slice; pine cover fixed cutoff changes soft coverage. Inspect these in Showcase.',
    'Terrain shader displacement baked to existing grid; final riverbank/root contact remains integration qualification.'],
  localCook: pilot, gpu: { path: gpuPath, sha256: await hashFile(gpuPath), status: gpu.status, results: gpu.summary.results },
  sourceVerificationSha256: await hashFile(join(root, 'verification.json')), files,
  unknown: ['Complete Geometry DAG/release bytes', 'Complete image release bytes', 'Full Cook time/memory',
    'Cold start bytes', 'GPU working set', 'RTX 2060 SUPER frame time'],
  nextCook: { command: `node engine/tools/cook-offline-scene.mjs "${join(root, 'forest.gltf')}" <new-output-directory> 1 --vt --fixed --memory-mib 16384 --geometry-concurrency 1`,
    executed: false, note: 'Full Cook is the next module; this receipt authorizes no automatic launch.' } };
await writeFile(join(root, 'cook-input.json'), JSON.stringify(receipt, null, 2), { flag: 'wx' });
console.log({ status: receipt.status, uniqueTriangles: receipt.uniqueTriangles, logicalTriangles,
  roots: receipt.authoredRoots, bytes: receipt.cookSourceBytes, images: receipt.uniqueImageFiles });
