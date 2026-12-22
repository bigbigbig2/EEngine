import type { Plugin } from "vite";
import { localCookedAssets } from "../lib/local-assets-plugin.mjs";

export const BLENDER_COOKED_SCENE_KEYS = [
  "blender-classroom",
  "blender-barcelona",
  "blender-lone-monk"
] as const;

export function blenderScenesAssets(examplesRoot: string): Plugin {
  return localCookedAssets(examplesRoot, [...BLENDER_COOKED_SCENE_KEYS]);
}
