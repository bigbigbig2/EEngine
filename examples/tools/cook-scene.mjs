import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localAssetPaths } from "../lib/local-asset-paths.mjs";
import { publishScenePackage } from "../../engine/tools/extreme-web-asset/scene-package.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const recipes = {
  dungeon: "examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb",
  "hello-hdr-gltf": "examples/modules/hello-hdr-gltf/assets/venice_mask.glb",
  bistro: ".local/models/BistroExterior_static_fixed_occlusion.glb",
  "bistro-smoke": "validation/public/assets/eengine/glb-web-product-v1.glb"
};
const scene = process.argv[2];
if (process.argv.length !== 3 || !Object.hasOwn(recipes, scene)) {
  throw new Error("Usage: node tools/cook-scene.mjs dungeon|hello-hdr-gltf|bistro|bistro-smoke");
}
const paths = localAssetPaths(root, scene);
await new Promise((accept, reject) => {
  const child = spawn(
    process.execPath,
    [
      resolve(root, "engine/tools/cook-offline-scene.mjs"),
      resolve(root, recipes[scene]),
      paths.cook,
      "4",
      "--vt",
      "--fixed"
    ],
    { cwd: root, windowsHide: true, stdio: "inherit" }
  );
  child.once("error", reject);
  child.once("exit", (code) => (code === 0 ? accept() : reject(new Error(`Cook ${scene}: exit ${code}`))));
});
console.log(JSON.stringify(await publishScenePackage(paths.cook, paths.root), null, 2));
