// @ts-expect-error Shared worker build tooling is plain ESM.
import { imageWorkerAssets } from "../../../OEngine/tools/image-worker-assets-plugin.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { cornellAssets } from "./assets-plugin";

const root = fileURLToPath(new URL("../../", import.meta.url));
export default defineConfig({
  root,
  publicDir: false,
  worker: { format: "es", plugins: () => [imageWorkerAssets()] },
  plugins: [imageWorkerAssets(), cornellAssets(root)],
  server: {
    port: 5183,
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
    fs: { allow: [root, resolve(root, "../OEngine")] }
  },
  build: {
    outDir: resolve(root, "examples-static/modules/scgi-cornell-box"),
    emptyOutDir: true,
    rollupOptions: { input: fileURLToPath(new URL("./index.html", import.meta.url)) }
  }
});
