import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localAssetPaths, localAssetScenes } from "../lib/local-asset-paths.mjs";
import { verifyAssetRelease } from "../../engine/tools/asset-package-planner.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
for (const [scene, definition] of Object.entries(localAssetScenes)) {
  const paths = localAssetPaths(root, scene);
  try {
    const { files } = await verifyAssetRelease(paths.root);
    if (definition.metadataRoute) JSON.parse(await readFile(resolve(paths.root, "scene-info.json"), "utf8"));
    console.log(`OK ${scene}: ${files.size + 1} release files`);
  } catch (error) {
    process.exitCode = 1;
    console.error(
      `MISSING/INVALID ${scene}: ${error.message}\n  Run npm run ${definition.command} in examples/`
    );
  }
}
