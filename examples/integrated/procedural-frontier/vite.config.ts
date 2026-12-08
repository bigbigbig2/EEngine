import { defineConfig } from "vite";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error Shared worker tooling is ESM.
import { imageWorkerAssets } from "../../../engine/tools/image-worker-assets-plugin.mjs";
import { imageKernelsPlugin } from "../../shared/image-kernels-plugin";
import { proceduralFrontierAssets } from "./assets-plugin";

const root = fileURLToPath(new URL("../../", import.meta.url));
export default defineConfig({
  root,
  publicDir: false,
  worker: { format: "es", plugins: () => [imageWorkerAssets()] },
  plugins: [proceduralFrontierAssets(root), imageWorkerAssets(), imageKernelsPlugin(root)],
  server: {
    host: "127.0.0.1",
    port: 5197,
    strictPort: true,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp"
    },
    fs: { allow: [root, resolve(root, "../engine")] }
  },
  build: {
    outDir: resolve(root, "examples-static/integrated/procedural-frontier"),
    emptyOutDir: true,
    rollupOptions: { input: fileURLToPath(new URL("./index.html", import.meta.url)) }
  }
});
