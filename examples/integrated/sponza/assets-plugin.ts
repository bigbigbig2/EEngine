import type { Plugin } from "vite";
import { localCookedAssets } from "../../lib/local-assets-plugin.mjs";

export function sponzaAssets(examplesRoot: string): Plugin {
  return localCookedAssets(examplesRoot, ["sponza"]);
}
