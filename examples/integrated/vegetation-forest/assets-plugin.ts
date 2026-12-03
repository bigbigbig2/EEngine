import type { Plugin } from "vite";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

function resolveCookedDir(examplesRoot: string): string {
  if (process.env.VEGETATION_FOREST_COOKED_DIR) {
    return resolve(process.env.VEGETATION_FOREST_COOKED_DIR);
  }
  return resolve(examplesRoot, "../.local/assets/vegetation-forest-cooked");
}

/**
 * Pure offline cooked asset mount for the PolyHaven Pine Forest demo.
 * Serves the self-contained immutable AssetRelease (OEGPACK V5 + VT BC7/BC5/R8),
 * pre-baked octahedral impostor atlas, pre-baked Channel B ground-cover bundle,
 * and authored HDRI sky without requiring any runtime cooker or raw source textures.
 */
export function vegetationForestAssets(examplesRoot: string): Plugin {
  const cookedDir = resolveCookedDir(examplesRoot);
  return localAssetMounts("vegetation-forest-assets", [
    {
      route: "/__veg-forest-cooked/",
      root: cookedDir,
      hint: "Run npm --prefix examples run prepare:vegetation-forest."
    }
  ]) as Plugin;
}
