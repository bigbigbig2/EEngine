import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { imageWorkerAssets } from "../../../engine/tools/image-worker-assets-plugin.mjs";
import { localAssetMounts } from "../../../examples/lib/local-assets-plugin.mjs";
import { imageKernelsPlugin } from "../../../examples/shared/image-kernels-plugin.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const directory = process.env.EENGINE_PINE_V0_RELEASE;
if (!directory) throw new Error("A V0 Release directory is required");

const matchCoverage = process.env.EENGINE_PINE_V0_MATCH_COVERAGE === "1";
const coverageDiagnostic = {
  name: "pine-v0-match-coverage-footprint",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!id.replaceAll("\\", "/").endsWith("/shaders/native/native_packet_visibility.ts")) return;
    for (const dimension of ["x", "y"]) {
      for (const argument of ["input_${slot}", "fragment.object_position"]) {
        const token = `dpd${dimension}(${argument})`;
        if (code.split(token).length !== 2) throw new Error(`Coverage diagnostic expected one ${token}`);
        code = code.replace(token, `(2.0 * ${token})`);
      }
    }
    return code;
  }
};

export default defineConfig({
  root: resolve(root, "validation"),
  publicDir: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  worker: { format: "es", plugins: () => [imageWorkerAssets()] },
  plugins: [...(matchCoverage ? [coverageDiagnostic] : []), imageWorkerAssets(), imageKernelsPlugin(resolve(root, "examples")),
    localAssetMounts("pine-v0-release", [
      { route: "/__pine-v0/release.json", file: resolve(directory, "release.json") },
      ...["shards", "locators", "startup"].map((name) => ({
        route: `/__pine-v0/${name}/`, root: resolve(directory, name)
      }))
    ])],
  server: {
    host: "127.0.0.1", port: 0, hmr: false, open: false, watch: null, preTransformRequests: false,
    fs: { allow: [resolve(root, "validation"), resolve(root, "engine"), resolve(root, "examples")] },
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
  }
});
