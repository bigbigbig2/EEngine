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
if (!scene || !Object.hasOwn(recipes, scene)) {
  throw new Error("Usage: node tools/cook-scene.mjs dungeon|hello-hdr-gltf|bistro|bistro-smoke [cook-offline-scene flags...]");
}
const extraFlags = [];
for (let i = 3; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (["--memory-mib", "--system-reserve-mib", "--geometry-concurrency", "--profile", "--layout"].includes(arg)) {
    if (!process.argv[i + 1]) throw new Error(`${arg} requires a value`);
    extraFlags.push(arg, process.argv[++i]);
  } else if (["--startup-index"].includes(arg)) {
    extraFlags.push(arg);
  } else {
    throw new Error(`Unsupported cook-scene option: ${arg}`);
  }
}
if (scene === "bistro") {
  if (!extraFlags.includes("--layout")) extraFlags.push("--layout", "locality");
  if (!extraFlags.includes("--startup-index")) extraFlags.push("--startup-index");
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
      "--fixed",
      ...extraFlags
    ],
    { cwd: root, windowsHide: true, stdio: "inherit" }
  );
  child.once("error", reject);
  child.once("exit", (code) => (code === 0 ? accept() : reject(new Error(`Cook ${scene}: exit ${code}`))));
});
console.log(JSON.stringify(await publishScenePackage(paths.cook, paths.root, { prune: true }), null, 2));
