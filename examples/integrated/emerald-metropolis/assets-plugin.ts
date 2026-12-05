import type { Plugin } from "vite";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

function resolveCookedDir(examplesRoot: string): string {
  if (process.env.EMERALD_METROPOLIS_COOKED_DIR) {
    return resolve(process.env.EMERALD_METROPOLIS_COOKED_DIR);
  }
  return resolve(examplesRoot, "../.local/assets/emerald-metropolis-cooked");
}

/**
 * Pure offline cooked asset mount for the 50x50 Cities: Skylines-style Emerald Metropolis showcase.
 * Serves the immutable AssetRelease (OEGPACK V7 + 10-bit AVIF high -> MIT GPU BC7/BC5/BC4
 * + 256m spatial cells + frustum startup index + 12km mountain/river/bay geography) and
 * pre-baked Japanese_Maple Octahedral Impostor atlas.
 */
export function emeraldMetropolisAssets(examplesRoot: string): Plugin {
  const cookedDir = resolveCookedDir(examplesRoot);
  return localAssetMounts("emerald-metropolis-assets", [
    {
      route: "/__emerald-metropolis-cooked/",
      root: cookedDir,
      hint: "Run npm --prefix examples run prepare:emerald-metropolis."
    }
  ]) as Plugin;
}
