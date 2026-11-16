import type { Plugin } from "vite";
import { resolve } from "node:path";
import { mkdir, copyFile } from "node:fs/promises";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";
// @ts-expect-error The release readiness tool is plain ESM.
import { repo, releaseDirectory, prepareRelease } from "./prepare.mjs";

/** Shared by the examples gallery and standalone host; payloads stay external. */
export function zorahAssets(): Plugin {
  const license = resolve(repo, "examples/integrated/zorah-virtual-geometry/SOURCE-LICENSE.txt");
  const mounts = localAssetMounts("zorah-runtime-release", [
    { route: "/__zorah/release.json", file: resolve(releaseDirectory, "release.json") },
    { route: "/__zorah/shards/", root: resolve(releaseDirectory, "shards") },
    { route: "/__zorah/locators/", root: resolve(releaseDirectory, "locators") },
    { route: "/__zorah/LICENSE.txt", file: license },
    { route: "/__zorah/scene-info.json", file: resolve(releaseDirectory, "scene-info.json"), hint: "Run npm run cook:zorah." }
  ]) as Plugin;
  let output = "";
  return {
    ...mounts,
    configResolved(config) { if (config.command === "build") output = resolve(config.root, config.build.outDir); },
    async closeBundle() {
      if (!output) return;
      // Offline verification requires compiled tooling only during static publication.
      const { verifyAssetRelease } = await import(new URL("../../../engine/tools/asset-package-planner.mjs", import.meta.url).href);
      await prepareRelease();
      const closure = await verifyAssetRelease(releaseDirectory);
      const destination = resolve(output, "__zorah");
      // Copy after bundling; tens of GB of Rollup emitFile source buffers
      // would make the complete scene unbuildable with bounded memory.
      for (const [uri, record] of closure.files) {
        const target = resolve(destination, uri);
        await mkdir(resolve(target, ".."), { recursive: true });
        await copyFile(record.path, target);
      }
      await copyFile(resolve(releaseDirectory, "scene-info.json"), resolve(destination, "scene-info.json"));
      await copyFile(license, resolve(destination, "LICENSE.txt"));
      await copyFile(resolve(releaseDirectory, "release.json"), resolve(destination, "release.json"));
    }
  };
}
