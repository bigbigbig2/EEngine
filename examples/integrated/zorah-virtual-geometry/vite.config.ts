import { defineConfig } from "vite";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error Existing worker build tool is JavaScript.
import { imageWorkerAssets } from "../../../engine/tools/image-worker-assets-plugin.mjs";
import { zorahAssets } from "./assets-plugin";
// @ts-expect-error Shared dev-server helper is plain ESM.
import { devHttps } from "../../lib/dev-https.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
export default defineConfig({
  root,
  publicDir: false,
  worker: { format: "es", plugins: () => [imageWorkerAssets()] },
  plugins: [
    imageWorkerAssets(),
    zorahAssets()
  ],
  server: {
    host: "127.0.0.1", port: 5186, strictPort: true,
    https: devHttps(resolve(root, "..")),
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
    fs: { allow: [root, resolve(root, "../engine")] }
  },
  build: {
    outDir: resolve(root, "examples-static/integrated/zorah-virtual-geometry"),
    emptyOutDir: true,
    rollupOptions: { input: fileURLToPath(new URL("./index.html", import.meta.url)) }
  }
});
