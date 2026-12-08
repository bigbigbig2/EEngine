import type { Plugin } from "vite";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

function resolveCookedDir(examplesRoot: string): string {
  if (process.env.FOLIAGE_LAB_COOKED_DIR) {
    return resolve(process.env.FOLIAGE_LAB_COOKED_DIR);
  }
  return resolve(examplesRoot, "../.local/assets/foliage-lab-cooked");
}

function resolveImpostorsDir(examplesRoot: string): string {
  if (process.env.FOLIAGE_LAB_IMPOSTORS_DIR) {
    return resolve(process.env.FOLIAGE_LAB_IMPOSTORS_DIR);
  }
  return resolveCookedDir(examplesRoot);
}

/**
 * Read-only local mounts for Foliage Lab:
 * - `/__foliage-lab-cooked/`    : 4 scale-tier AssetReleases (10k/35k/75k/100k) + GroundCover height/density maps
 * - `/__foliage-lab-impostors/` : 3D-matched 8x8 @ 256px 2x2 SSAA Octahedral Impostor atlas (baked directly from Foliage Lab materials)
 */
export function foliageLabAssets(examplesRoot: string): Plugin {
  return localAssetMounts("foliage-lab-assets", [
    {
      route: "/__foliage-lab-cooked/",
      root: resolveCookedDir(examplesRoot),
      hint: "Run npm --prefix examples run prepare:foliage-lab."
    },
    {
      route: "/__foliage-lab-impostors/",
      root: resolveImpostorsDir(examplesRoot),
      hint: "Run node examples/modules/foliage-lab/bake-impostors.mjs."
    }
  ]) as Plugin;
}
