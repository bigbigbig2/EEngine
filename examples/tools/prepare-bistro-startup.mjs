import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { repackAssetRelease } from "../../engine/tools/repack-asset-release.mjs";
import { publishScenePackage } from "../../engine/tools/extreme-web-asset/scene-package.mjs";
import { localAssetPaths } from "../lib/local-asset-paths.mjs";

export async function prepareBistroStartup() {
  const repository = fileURLToPath(new URL("../../", import.meta.url));
  const paths = localAssetPaths(repository, "bistro");
  const output = resolve(repository, ".local/assets/bistro-startup");
  const result = await repackAssetRelease(paths.root, output, { startupIndex: true, layout: "locality" });
  await publishScenePackage(output, paths.root);
  return {
    releaseId: result.root.releaseId,
    scene: result.root.scene,
    startup: result.root.startup,
    shards: result.shards.length,
    uniqueBytes: result.uniqueBytes,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await prepareBistroStartup(), null, 2));
}
