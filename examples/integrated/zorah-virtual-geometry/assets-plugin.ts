import type { Plugin } from "vite";
import { resolve } from "node:path";
import { localAssetMounts } from "../../lib/local-assets-plugin.mjs";
// @ts-expect-error The spatial-index generator is plain ESM.
import { releaseDirectory, indexPath } from "./prepare.mjs";

/** Shared by the examples gallery and standalone host; payloads stay external. */
export function zorahAssets(): Plugin {
  return localAssetMounts("zorah-runtime-release", [
    { route: "/__zorah/release.json", file: resolve(releaseDirectory, "release.json") },
    { route: "/__zorah/shards/", root: resolve(releaseDirectory, "shards") },
    { route: "/__zorah/locators/", root: resolve(releaseDirectory, "locators") },
    { route: "/__zorah/stream-index.json", file: indexPath, hint: "Run npm run prepare:zorah." }
  ]) as Plugin;
}
