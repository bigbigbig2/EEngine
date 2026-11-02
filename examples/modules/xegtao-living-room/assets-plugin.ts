import type { Plugin } from "vite";
import { localCookedAssets } from "../../lib/local-assets-plugin.mjs";

export function livingRoomAssets(examplesRoot: string): Plugin {
  return localCookedAssets(examplesRoot, ["xegtao-living-room"]);
}
