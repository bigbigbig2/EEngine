import type { Plugin } from "vite";
import { resolve } from "node:path";
import { mkdir, copyFile, readFile } from "node:fs/promises";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";

export function pineForestAssets(examplesRoot: string): Plugin {
  const directory = resolve(process.env.PINE_FOREST_RELEASE_DIR ?? resolve(examplesRoot, "../.local/assets/pine-forest"));
  const plugin = localAssetMounts("pine-forest-release", [
    { route: "/__pine/release.json", file: resolve(directory, "release.json") },
    { route: "/__pine/scene-info.json", file: resolve(directory, "scene-info.json") },
    { route: "/__pine/shards/", root: resolve(directory, "shards") },
    { route: "/__pine/locators/", root: resolve(directory, "locators") }
  ]) as Plugin;
  let output = "";
  return {
    ...plugin,
    configResolved(config) {
      if (config.command === "build") output = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      if (!output) return;
      // Offline verification requires compiled tooling only during static publication.
      const { verifyAssetRelease } = await import(new URL("../../../engine/tools/asset-package-planner.mjs", import.meta.url).href);
      const closure = await verifyAssetRelease(directory);
      const info = JSON.parse(await readFile(resolve(directory, "scene-info.json"), "utf8"));
      if (info.releaseId !== closure.root.releaseId) throw new Error("Pine Forest scene identity mismatch");
      // Stream file copies after Rollup; the complete release stays out of its
      // in-memory source buffers. Root is copied last, as in package publication.
      const destination = resolve(output, "__pine");
      for (const [uri, record] of closure.files) {
        const target = resolve(destination, uri);
        await mkdir(resolve(target, ".."), { recursive: true });
        await copyFile(record.path, target);
      }
      await copyFile(resolve(directory, "scene-info.json"), resolve(destination, "scene-info.json"));
      await copyFile(resolve(directory, "release.json"), resolve(destination, "release.json"));
    }
  };
}
