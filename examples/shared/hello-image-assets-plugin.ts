import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { localAssetMounts, localCookedAssets } from "../lib/local-assets-plugin.mjs";

/** The authored HDR and the verified offline release share dev/build URLs. */
export function helloImageAssetsPlugin(examplesRoot: string): Plugin[] {
  const route = "modules/hello-hdr-gltf/assets/";
  const root = resolve(examplesRoot, route);
  return [
    localCookedAssets(examplesRoot, ["hello-hdr-gltf", "hello-standard"]),
    {
      ...localAssetMounts("hello-authored-assets", [
        { route: "/" + route + "venice_sunset_1k.hdr", file: resolve(root, "venice_sunset_1k.hdr") },
        { route: "/" + route + "SOURCE.md", file: resolve(root, "SOURCE.md") }
      ]),
      async generateBundle() {
        for (const name of ["venice_sunset_1k.hdr", "SOURCE.md"]) {
          this.emitFile({
            type: "asset",
            fileName: route + name,
            source: await readFile(resolve(root, name))
          });
        }
      }
    }
  ];
}
