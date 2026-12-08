import type { Plugin } from "vite";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

function resolveCookedDir(examplesRoot: string): string {
  if (process.env.PROCEDURAL_FRONTIER_COOKED_DIR) {
    return resolve(process.env.PROCEDURAL_FRONTIER_COOKED_DIR);
  }
  return resolve(examplesRoot, "../.local/assets/procedural-frontier-cooked");
}

/**
 * Offline cooked AssetRelease mount for the Procedural Frontier AAA hybrid showcase.
 * Serves the immutable OEGPACK V5 + Resident BC7/BC5 release, pre-baked 8×8 whole-tree
 * Octahedral Impostor atlas, and Channel B 3D PBR GroundCover pack.
 */
export function proceduralFrontierAssets(examplesRoot: string): Plugin {
  const cookedDir = resolveCookedDir(examplesRoot);
  return localAssetMounts("procedural-frontier-assets", [
    {
      route: "/__proc-frontier-cooked/",
      root: cookedDir,
      hint: "Run npm --prefix examples run prepare:procedural-frontier."
    }
  ]) as Plugin;
}
