import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { localAssetMounts, localCookedAssets } from "../../lib/local-assets-plugin.mjs";

const assetRoute = "/integrated/dungeon-warkarma-texture-compression/assets/";

export function dungeonLocalModel(
  examplesRoot: string,
  packages: readonly string[] = ["cooked", "playground-cooked"]
): Plugin[] {
  const scenes = packages.map((name) => {
    if (name === "cooked") return "dungeon";
    if (name === "playground-cooked") return "dungeon-playground";
    throw new Error(`Unknown dungeon package: ${name}`);
  });
  const source = resolve(
    examplesRoot,
    "integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb"
  );
  const external = process.env.EENGINE_SCGI10_COOKED_ROOT;
  return [
    localCookedAssets(examplesRoot, scenes),
    {
      ...localAssetMounts("dungeon-source-model", [
        { route: assetRoute + "dungeon_warkarma.glb", file: source },
        ...(external ? [{ route: assetRoute + "scgi10-dungeon-cooked/", root: resolve(external) }] : [])
      ]),
      async generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: assetRoute.slice(1) + "dungeon_warkarma.glb",
          source: await readFile(source)
        });
      }
    }
  ];
}
