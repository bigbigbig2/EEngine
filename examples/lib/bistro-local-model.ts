import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { localAssetMounts, localCookedAssets } from "./local-assets-plugin.mjs";

export function bistroLocalModel(examplesRoot: string): Plugin[] {
  const localOprc = resolve(examplesRoot, "../.local/models/bistro_full_scene_10m_master.oprc.pak");
  const fallbackOprc = resolve(
    examplesRoot,
    "assets/local-bistro/bistro_full_scene_10m_master.oprc.pak"
  );
  return [
    localCookedAssets(examplesRoot, ["bistro"]),
    { ...localCookedAssets(examplesRoot, ["bistro-smoke"]), apply: "serve" },
    localAssetMounts("bistro-source-models", [
      {
        route: "/assets/local-bistro/BistroExterior_static_fixed_occlusion.glb",
        file: resolve(examplesRoot, "../.local/models/BistroExterior_static_fixed_occlusion.glb")
      },
      {
        route: "/assets/local-bistro/smoke.glb",
        file: resolve(examplesRoot, "../validation/public/assets/eengine/glb-web-product-v1.glb")
      },
      {
        route: "/assets/local-bistro-oprc/bistro_full_scene_10m_master.oprc.pak",
        file: !existsSync(localOprc) && existsSync(fallbackOprc) ? fallbackOprc : localOprc,
        hint: "Place bistro_full_scene_10m_master.oprc.pak in .local/models/."
      }
    ])
  ];
}
