import type { Plugin } from "vite";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

function resolveCookedDir(examplesRoot: string): string {
  if (process.env.SIMREADY_WAREHOUSE_COOKED_DIR) {
    return resolve(process.env.SIMREADY_WAREHOUSE_COOKED_DIR);
  }
  return resolve(examplesRoot, "../.local/assets/warehouse");
}

/**
 * Pure offline cooked asset mount for the NVIDIA Physical AI SimReady Warehouse showcase.
 * Serves the immutable AssetRelease V2 (7 zones, 22,067 instances, 55.0M instanced tris,
 * 8.90M QEM-decimated unique tris, OEGPACK V7 Virtual Geometry + 10-bit AVIF VT -> MIT GPU BC7/BC5/BC4
 * + Scheme S GI Mesh SDF + locality-repacked shards + frustum startup index).
 */
export function simreadyWarehouseAssets(examplesRoot: string): Plugin {
  const cookedDir = resolveCookedDir(examplesRoot);
  return localAssetMounts("simready-warehouse-assets", [
    {
      route: "/__simready-warehouse-cooked/",
      root: cookedDir,
      hint: "Cook D:/data/warehouse_ee/warehouse_step1/warehouse_merged.gltf into .local/assets/warehouse."
    }
  ]) as Plugin;
}
