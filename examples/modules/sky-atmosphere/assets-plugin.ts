import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Plugin } from "vite";

/** Publish the checked-in immutable release closure with the example build. */
export function skyAtmosphereAssets(examplesRoot: string): Plugin {
  const directory = resolve(examplesRoot, "modules/sky-atmosphere/assets/cooked");
  const route = "modules/sky-atmosphere/assets/cooked/";
  return {
    name: "sky-atmosphere-static-assets",
    async generateBundle() {
      // Offline verification requires compiled tooling only during static publication.
      const { verifyAssetRelease } = await import(new URL("../../../engine/tools/asset-package-planner.mjs", import.meta.url).href);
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
