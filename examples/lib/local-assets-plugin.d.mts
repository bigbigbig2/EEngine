import type { Plugin } from "vite";
export interface LocalAssetMount {
  route: string;
  root?: string;
  file?: string;
  hint?: string;
}
export function localAssetMounts(name: string, mounts: readonly LocalAssetMount[]): Plugin;
export function localCookedAssets(examplesRoot: string, scenes: readonly string[]): Plugin;
