// Build and run an independent installed-dist consumer. No source aliases or asset plugins.
import assert from "node:assert/strict";
import { cp, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { build, preview } from "../engine/node_modules/vite/dist/node/index.js";
import { launchChrome } from "./gpu-oracle/browser.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
await mkdir(resolve(root, ".local/distribution"), { recursive: true });
const workspace = await mkdtemp(resolve(root, ".local/distribution/consumer-"));
const installed = resolve(workspace, "node_modules/eengine");
await cp(resolve(root, "engine/dist"), installed, { recursive: true });
const pkg = JSON.parse(await readFile(resolve(installed, "package.json"), "utf8"));
assert.deepEqual(Object.keys(pkg.exports), [".", "./assets", "./integration", "./devtools"]);
for (const entry of Object.values(pkg.exports)) {
  await readFile(resolve(installed, entry.import));
  await readFile(resolve(installed, entry.types));
}
for (const notice of [
  "tools/asset-core/THIRD_PARTY_NOTICES.md",
  "tools/web-geometry-cooker/THIRD_PARTY_NOTICES.md",
  "src/assets/codec/vendor/image-resample/LICENSE",
  "src/render/ao/LICENSE-XeGTAO.txt",
  "src/render/assets/surfel-gi/LICENSE.webgiya.txt",
  "src/render/assets/surfel-gi/NOTICE.txt",
  "src/render/assets/surfel-gi/source.json"
]) {
  assert.ok((await readFile(resolve(installed, "notices", notice))).length > 0);
}
await writeFile(resolve(workspace, "package.json"), '{"private":true,"type":"module"}');
const kernelDirectory = process.env.EENGINE_IMAGE_KERNELS_DIR;
const scope = process.env.EENGINE_IMAGE_KERNELS_SCOPE;
assert.ok(
  kernelDirectory && ["local-evaluation", "authorized-production"].includes(scope),
  "Set EENGINE_IMAGE_KERNELS_DIR and explicit EENGINE_IMAGE_KERNELS_SCOPE for the real image/GPU consumer"
);
const baseline = JSON.parse(
  await readFile(resolve(root, "engine/tools/extreme-web-asset/e0-baseline.json"), "utf8")
);
const shaders = {};
for (const [key, name] of Object.entries({
  "bc7-rgb": "spark_bc7_rgb.wgsl",
  "bc7-rgba": "spark_bc7_rgba.wgsl",
  "bc5-rg": "spark_bc5_rg.wgsl",
  "bc4-r": "spark_bc4_r.wgsl",
  utils: "utils.wgsl"
})) {
  const bytes = await readFile(resolve(kernelDirectory, name));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), baseline.sparkFiles[`src/shaders/${name}`]);
  shaders[key] = bytes.toString("utf8");
}
await mkdir(resolve(workspace, "public"));
await writeFile(
  resolve(workspace, "public/image-kernels.json"),
  JSON.stringify({ revision: baseline.sourceTrees.spark.revision, scope, shaders })
);
await copyFile(resolve(root, "engine/tests/distribution/consumer.ts"), resolve(workspace, "main.ts"));
await copyFile(
  resolve(root, "engine/tests/helpers/model-glb-fixture.mjs"),
  resolve(workspace, "model-glb-fixture.mjs")
);
await writeFile(
  resolve(workspace, "index.html"),
  '<!doctype html><html><body><script type="module" src="./main.ts"></script></body></html>'
);
await writeFile(
  resolve(workspace, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      noEmit: true,
      allowJs: true,
      skipLibCheck: false,
      types: [],
      lib: ["ES2022", "DOM"],
      typeRoots: [resolve(root, "engine/node_modules/@webgpu")]
    },
    files: ["main.ts", resolve(root, "engine/node_modules/@webgpu/types/dist/index.d.ts")]
  })
);
const types = spawnSync(
  process.execPath,
  [resolve(root, "engine/node_modules/typescript/bin/tsc"), "-p", resolve(workspace, "tsconfig.json")],
  { encoding: "utf8" }
);
await writeFile(resolve(workspace, "typecheck.log"), types.stdout + types.stderr);
assert.equal(types.status, 0, types.stdout + types.stderr);
await build({
  root: workspace,
  configFile: false,
  base: "./",
  worker: { format: "es" },
  build: { assetsInlineLimit: 0, minify: false, outDir: "built" }
});
const server = await preview({
  root: workspace,
  configFile: false,
  build: { outDir: "built" },
  preview: {
    host: "127.0.0.1",
    port: 0,
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
  }
});
let chrome;
try {
  const require = createRequire(resolve(root, "validation/package.json"));
  chrome = await launchChrome({
    chromium: require("playwright-core").chromium,
    executablePath:
      process.env.EENGINE_CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu"]
  });
  const pageErrors = [],
    failedRequests = [],
    responses = [];
  chrome.page.on("pageerror", (error) => pageErrors.push(String(error)));
  chrome.page.on("requestfailed", (request) =>
    failedRequests.push({ url: request.url(), failure: request.failure() })
  );
  chrome.page.on("response", (response) =>
    responses.push({ url: response.url(), status: response.status() })
  );
  await chrome.page.goto(server.resolvedUrls.local[0]);
  const result = await chrome.page.evaluate(() =>
    Promise.race([
      globalThis.distributionResult,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Distribution GPU consumer exceeded 180s")), 180_000)
      )
    ])
  );
  const report = { workspace, result, pageErrors, failedRequests, responses };
  await writeFile(resolve(workspace, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  assert.equal(result?.ok, true, JSON.stringify(result));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(failedRequests, []);
  assert.deepEqual(
    responses.filter((response) => response.status >= 400),
    []
  );
} finally {
  await chrome?.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}
