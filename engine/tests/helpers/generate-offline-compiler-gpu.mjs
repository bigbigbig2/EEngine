import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { modelGlbFixture } from "./model-glb-fixture.mjs";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";

const root = resolve(".local/validation/offline-compiler-gpu");
await mkdir(root, { recursive: true });
const { glb } = modelGlbFixture((document, accessor) => {
  document.scene = 0;
  document.scenes = [{ nodes: [0, 1] }];
  const translations = accessor(new Float32Array([-1, 0, 0, 1, 0, 0]), "VEC3");
  document.nodes = [
    { mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: translations } } } },
    { mesh: 0, translation: [0, 1.5, 0] }
  ];
  document.materials.push({ pbrMetallicRoughness: { baseColorFactor: [0.1, 0.8, 0.2, 1] } });
  document.meshes[0].primitives.push({ ...document.meshes[0].primitives[0], material: 1 });
  delete document.animations;
});
const input = join(root, "source.glb");
await writeFile(input, glb);
const run = spawnSync(
  process.execPath,
  [resolve("engine/tools/cook-offline-scene.mjs"), input, root, "1", "--fixed"],
  {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, EENGINE_NATIVE_COOKER_OUTPUT: NATIVE_COOKER_PATH }
  }
);
if (run.status !== 0) throw new Error(run.stderr || run.stdout);
const { verifyAssetRelease } = await import("../../tools/asset-package-planner.mjs");
const { readBlob } = await import("../../tools/asset-release-accounting.mjs");
const release = await verifyAssetRelease(root);
const scene = JSON.parse(await readBlob(root, release.rows, release.root.scene));
if (scene.models.length !== 1 || scene.placements !== 3)
  throw new Error("GPU fixture lost prototype/placements");
console.log(JSON.stringify({ root, prototypes: 1, logicalPlacements: 3, physicalDomains: 6 }));
