import type { Plugin } from "vite";
import { localCookedAssets } from "../../lib/local-assets-plugin.mjs";

export function cornellAssets(examplesRoot: string): Plugin {
  return localCookedAssets(examplesRoot, ["scgi-cornell-box"]);
}
