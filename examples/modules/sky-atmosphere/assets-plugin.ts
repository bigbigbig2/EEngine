import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Plugin } from "vite";
// @ts-expect-error The production release verifier is plain ESM.
import { verifyAssetRelease } from "../../../engine/tools/asset-package-planner.mjs";

/** Publish the checked-in immutable release closure with the example build. */
export function skyAtmosphereAssets(examplesRoot: string): Plugin {
  const directory = resolve(examplesRoot, "modules/sky-atmosphere/assets/cooked");
  const route = "modules/sky-atmosphere/assets/cooked/";
  return {
    name: "sky-atmosphere-static-assets",
    async generateBundle() {
      const { files } = await verifyAssetRelease(directory);
      this.emitFile({
        type: "asset",
        fileName: route + "release.json",
        source: await readFile(resolve(directory, "release.json"))
      });
      for (const [uri, record] of files) {
        this.emitFile({
          type: "asset",
          fileName: route + uri,
          source: await readFile(record.path)
        });
      }
    }
  };
}
