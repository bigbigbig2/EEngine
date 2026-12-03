import type { Plugin } from "vite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

const DEFAULT_TEXTURE_SOURCE_DIR =
  "D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2";

function resolvePackDir(examplesRoot: string): string {
  if (process.env.VEGETATION_FOREST_PACK_DIR) {
    return resolve(process.env.VEGETATION_FOREST_PACK_DIR);
  }
  const preferred = resolve(examplesRoot, "../.local/assets/vegetation-forest");
  if (existsSync(resolve(preferred, "scene-manifest.json"))) {
    return preferred;
  }
  return resolve(examplesRoot, "../.local/validation/m5-pine-forest-pack");
}

function resolveTextureImagesDir(): string {
  if (process.env.VEGETATION_FOREST_TEX_DIR) {
    return resolve(process.env.VEGETATION_FOREST_TEX_DIR);
  }
  return resolve(DEFAULT_TEXTURE_SOURCE_DIR, "images");
}

/**
 * Local dev-server mounts for the dual-channel PolyHaven Pine Forest pack.
 * Keeps large local assets outside Vite's module graph and requires zero
 * offline cooker imports at dev-config load time.
 */
export function vegetationForestAssets(examplesRoot: string): Plugin {
  const packDir = resolvePackDir(examplesRoot);
  const imagesDir = resolveTextureImagesDir();
  return localAssetMounts("vegetation-forest-assets", [
    { route: "/__veg-forest/", root: packDir },
    { route: "/__veg-forest-tex/images/", root: imagesDir }
  ]) as Plugin;
}
