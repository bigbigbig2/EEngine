import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Plugin } from "vite";

/** Dynamic manifest/item fetches are not discovered by Vite's import graph. */
export function helloImageAssetsPlugin(examplesRoot: string): Plugin {
  const root = resolve(examplesRoot, "modules/hello-hdr-gltf/assets");
  return {
    name: "hello-image-assets",
    async generateBundle() {
      for (const name of ["venice_mask.glb", "venice_sunset_1k.hdr", "SOURCE.md"]) {
        this.emitFile({
          type: "asset",
          fileName: `modules/hello-hdr-gltf/assets/${name}`,
          source: await readFile(resolve(root, name))
        });
      }
    }
  };
}
