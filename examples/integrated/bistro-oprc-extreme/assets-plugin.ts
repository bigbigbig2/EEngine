import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

export function bistroOprcAssets(examplesRoot: string): Plugin {
  const localOprc = resolve(examplesRoot, "../.local/models/bistro_full_scene_10m_master.oprc.pak");
  const fallbackOprc = resolve(
    examplesRoot,
    "assets/local-bistro/bistro_full_scene_10m_master.oprc.pak"
  );
  return localAssetMounts("bistro-oprc-local-model", [
    {
      route: "/assets/local-bistro-oprc/bistro_full_scene_10m_master.oprc.pak",
      file: !existsSync(localOprc) && existsSync(fallbackOprc) ? fallbackOprc : localOprc,
      hint: "Place bistro_full_scene_10m_master.oprc.pak in .local/models/."
    }
  ]);
}
