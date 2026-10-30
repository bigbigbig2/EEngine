import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { publishScenePackage } from "../../../OEngine/tools/extreme-web-asset/scene-package.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const moduleRoot = resolve(root, "examples/modules/scgi-sponza");
const sourceRoot = resolve(moduleRoot, "assets/source");
const scratch = resolve(root, ".local/models/scgi-sponza-cooked");
const source = resolve(sourceRoot, "Sponza.source.glb");
const assets = resolve(moduleRoot, "assets");

function run(script, args) {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [resolve(root, script), ...args], {
      cwd: root,
      windowsHide: true,
      stdio: "inherit"
    });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? accept() : reject(new Error(`${script} exited ${code}`))));
  });
}

const sourceBytes = await readFile(source);
const sourceSha256 = createHash("sha256").update(sourceBytes).digest("hex");
await mkdir(scratch, { recursive: true });
await run("OEngine/tools/cook-offline-scene.mjs", [source, scratch, "4", "--vt", "--fixed", "--resume"]);
const publication = await publishScenePackage(scratch, resolve(assets, "cooked"));
const manifest = JSON.parse(await readFile(resolve(scratch, "scene.materials.json"), "utf8"));
const document = JSON.parse(sourceBytes.subarray(20, 20 + sourceBytes.readUInt32LE(12)).toString("utf8"));
const scale = document.nodes?.[0]?.scale?.[0] ?? 1;
const min = [Infinity, Infinity, Infinity];
const max = [-Infinity, -Infinity, -Infinity];
let triangles = 0;
let primitives = 0;
for (const primitive of document.meshes?.[0]?.primitives ?? []) {
  const position = document.accessors[primitive.attributes.POSITION];
  primitives += 1;
  triangles += Math.floor((document.accessors[primitive.indices]?.count ?? 0) / 3);
  for (let axis = 0; axis < 3; axis++) {
    min[axis] = Math.min(min[axis], position.min[axis] * scale);
    max[axis] = Math.max(max[axis], position.max[axis] * scale);
  }
}
const info = {
  source: "KhronosGroup/glTF-Sample-Assets Sponza",
  sourceRevision: "8f492390ddc7a2ae221a1369ef560589cf8c70fb",
  threeJsReferenceRevision: "7e89746a687bb88271253698fa108b1dd59825d0",
  sourceUrl: "https://github.com/KhronosGroup/glTF-Sample-Assets/tree/8f492390ddc7a2ae221a1369ef560589cf8c70fb/Models/Sponza",
  sourceGlb: "assets/source/Sponza.source.glb",
  sourceSha256,
  cookedSourceSha256: manifest.source.sha256,
  metersPerWorldUnit: 1,
  scaleBasis: "Sponza glTF node scale 0.008; resulting dimensions are authored metres",
  bounds: { min, max, size: max.map((value, axis) => value - min[axis]) },
  geometry: { meshes: 1, primitives, triangles, materials: document.materials?.length ?? 0, images: document.images?.length ?? 0, textures: document.textures?.length ?? 0 },
  alphaMaskMaterials: (document.materials ?? []).filter((value) => value.alphaMode === "MASK").length,
  doubleSidedMaterials: (document.materials ?? []).filter((value) => value.doubleSided === true).length,
  cookProfile: "full geometry + schema4 virtual images / fixed High",
  publication,
  license: "assets/source/LICENSES/CRYENGINE-Agreement.txt"
};
await mkdir(assets, { recursive: true });
await writeFile(resolve(assets, "scene-info.json.partial"), JSON.stringify(info, null, 2) + "\n");
await rename(resolve(assets, "scene-info.json.partial"), resolve(assets, "scene-info.json"));
console.log(JSON.stringify(info, null, 2));
