// @ts-expect-error Shared build tooling is plain ESM.
import { imageWorkerAssets } from "../../../engine/tools/image-worker-assets-plugin.mjs";
import { imageKernelsPlugin } from "../../shared/image-kernels-plugin";
import { skyAtmosphereAssets } from "../sky-atmosphere/assets-plugin";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const examplesRoot = fileURLToPath(new URL("../../", import.meta.url));

// The ground release is the Mesa Commons template closure, published by its plugin.
export default defineConfig({
  root: examplesRoot,
  worker: { format: "es", plugins: () => [imageWorkerAssets()] },
  plugins: [imageWorkerAssets(), imageKernelsPlugin(examplesRoot), skyAtmosphereAssets(examplesRoot)],
  publicDir: false,
  server: {
    port: 5193,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp"
    },
    fs: {
      allow: [examplesRoot, resolve(examplesRoot, "../engine")]
    }
  },
  build: {
    outDir: resolve(examplesRoot, "examples-static"),
    emptyOutDir: true,
    rollupOptions: {
      input: fileURLToPath(new URL("./index.html", import.meta.url))
    }
  }
});
