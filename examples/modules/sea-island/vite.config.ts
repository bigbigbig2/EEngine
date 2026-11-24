// @ts-expect-error Shared build tooling is plain ESM.
import { imageWorkerAssets } from "../../../engine/tools/image-worker-assets-plugin.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const examplesRoot = fileURLToPath(new URL("../../", import.meta.url));

import { localCookedAssets } from "../../lib/local-assets-plugin.mjs";

export default defineConfig({
  root: examplesRoot,
  worker: { format: "es", plugins: () => [imageWorkerAssets()] },
  plugins: [imageWorkerAssets(), localCookedAssets(examplesRoot, ["sea-island"])],
  publicDir: false,
  server: {
    port: 5192,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp"
    },
    fs: {
      allow: [examplesRoot, resolve(examplesRoot, "../engine")]
    }
  },
  build: {
    outDir: resolve(examplesRoot, "examples-static/sea-island"),
    emptyOutDir: true,
    rollupOptions: {
      input: fileURLToPath(new URL("./index.html", import.meta.url))
    }
  }
});
