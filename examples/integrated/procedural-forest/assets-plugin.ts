import type { Plugin } from "vite";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

function resolveCookedDir(examplesRoot: string): string {
  if (process.env.PROCEDURAL_FOREST_COOKED_DIR) {
    return resolve(process.env.PROCEDURAL_FOREST_COOKED_DIR);
  }
  return resolve(examplesRoot, "../.local/assets/procedural-forest-cooked");
}

/**
 * Pure offline cooked asset mount for the WickedEngine-ported Procedural Forest demo.
 * Serves the self-contained immutable AssetRelease (OEGPACK V5 + Resident BC7/BC5/R8),
 * pre-baked 10-species unified whole-tree octahedral impostor atlas, and Channel B
 * ground-cover + live WickedEngine biome re-scatter bundle.
 */
export function proceduralForestAssets(examplesRoot: string): Plugin {
  const cookedDir = resolveCookedDir(examplesRoot);
  return localAssetMounts("procedural-forest-assets", [
    {
      route: "/__proc-forest-cooked/",
      root: cookedDir,
      hint: "Run npm --prefix examples run prepare:procedural-forest."
    }
  ]) as Plugin;
}
