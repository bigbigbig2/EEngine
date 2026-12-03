import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("gallery dev config loads without compiled offline tooling", async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../vite.config.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    write: false,
    metafile: true,
    plugins: [{
      name: "reject-test-build-dependency",
      setup(bundler) {
        bundler.onResolve({ filter: /\.test-dist[\\/]/ }, ({ path }) => ({
          errors: [{ text: `Dev config must not require a test build: ${path}` }]
        }));
      }
    }]
  });
  const inputs = Object.keys(result.metafile.inputs);
  assert(inputs.some((path) => path.endsWith("vegetation-forest/assets-plugin.ts")));
  assert(inputs.some((path) => path.endsWith("procedural-forest/assets-plugin.ts")));
  assert(inputs.some((path) => path.endsWith("sky-atmosphere/assets-plugin.ts")));
  assert(inputs.some((path) => path.endsWith("zorah-virtual-geometry/assets-plugin.ts")));
  assert(!inputs.some((path) => /asset-package-planner|offline-release-verifier|\.test-dist/.test(path)));
});
