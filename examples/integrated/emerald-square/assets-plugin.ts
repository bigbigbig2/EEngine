import type { Plugin } from "vite";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

function resolveCookedDir(examplesRoot: string): string {
  if (process.env.EMERALD_SQUARE_COOKED_DIR) {
    return resolve(process.env.EMERALD_SQUARE_COOKED_DIR);
  }
  return resolve(examplesRoot, "../.local/assets/emerald-square-cooked");
}

/**
 * Pure offline cooked asset mount for the 6x6 NVIDIA ORCA Emerald Square online showcase.
 * Serves the immutable AssetRelease (OEGPACK V7 + 10-bit AVIF high -> Spark GPU BC7/BC5/BC4
 * + locality-repacked shards + frustum startup index + lazy GI Mesh SDF), pre-baked
 * Japanese_Maple Octahedral Impostor atlas, and Central Park GPU GroundCover bundle.
 */
export function emeraldSquareAssets(examplesRoot: string): Plugin {
  const cookedDir = resolveCookedDir(examplesRoot);
  return localAssetMounts("emerald-square-assets", [
    {
      route: "/__emerald-square-cooked/",
      root: cookedDir,
      hint: "Run npm --prefix examples run prepare:emerald-square."
    }
  ]) as Plugin;
}
