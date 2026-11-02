import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { startStaticServer, defaultAllowPrefixes } from "../../../tools/gpu-oracle/server.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { verifyTestBuild } from "../../../tools/test-build.mjs";

const root = resolve("."),
  output = resolve(process.argv[2]);
const directories = process.argv.slice(3);
if (!directories.length)
  throw new Error("Usage: measure-semantic-load.mjs <report.json> <release-directory>...");
await verifyTestBuild(root);
const require = createRequire(join(root, "validation/package.json"));
const ts = createRequire(join(root, "engine/package.json"))("typescript");
const frozen = spawnSync(
  "git",
  ["show", "7055dd163a68136bd3bbfb01c77444c37ec30ce5:engine/src/loaders/loadAssetRelease.ts"],
  { encoding: "utf8", windowsHide: true }
);
if (frozen.status !== 0) throw new Error(frozen.stderr);
// Test-only frozen reader: old assets never enter production's clean-cut loader.
const text = ts
  .transpileModule(frozen.stdout, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }
  })
  .outputText.replaceAll('"../', '"/engine/.test-dist/');
const scratch = join(root, ".local/validation/offline-semantic-final");
await mkdir(scratch, { recursive: true });
await writeFile(join(scratch, "frozen-loader.mjs"), text);
const server = await startStaticServer({
  root,
  harnessRoot: join(root, "tools/gpu-oracle"),
  allowPrefixes: [
    ...defaultAllowPrefixes,
    ".local/validation/",
    ".local/extreme-web-asset/",
    "engine/src/render/assets/"
  ],
  vendorRoots: [join(root, "engine/node_modules")]
});
const results = [];
try {
  for (const directory of directories) {
    const browser = await launchChrome({
      chromium: require("playwright-core").chromium,
      executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
      headless: true,
      extraArgs: ["--enable-unsafe-webgpu"]
    });
    const requests = [];
    browser.page.on("response", (response) => {
      const url = response.url();
      if (url.includes(`/${directory.replaceAll("\\", "/")}/`))
        requests.push({
          url,
          status: response.status(),
          length: Number(response.headers()["content-length"] ?? 0),
          range: response.request().headers()["range"] ?? null
        });
    });
    try {
      await browser.page.goto(server.origin + "/__gpu-oracle/page/json-safe.mjs");
      await browser.page.addScriptTag({
        type: "importmap",
        content: JSON.stringify({
          imports: {
            "gl-matrix": "/__gpu-oracle/vendor/gl-matrix/esm/index.js",
            "node:assert/strict": "/__gpu-oracle/page/assert-strict.mjs"
          }
        })
      });
      const result = await browser.page.evaluate(
        async ({ directory }) => {
          const { Renderer } = await import("/engine/.test-dist/render/pipeline/RendererCore.js");
          const { Scene } = await import("/engine/.test-dist/scene/Scene.js");
          const { PerspectiveCamera } = await import("/engine/.test-dist/camera/PerspectiveCamera.js");
          const { evaluationImageKernels } = await import("/engine/tests/oracle/texture-fixture.mjs");
          const { loadAssetRelease } = await import(
            directory.endsWith("-before")
              ? "/.local/validation/offline-semantic-final/frozen-loader.mjs"
              : "/engine/.test-dist/loaders/loadAssetRelease.js"
          );
          const scene = new Scene(),
            errors = [];
          const renderer = new Renderer({
            imageTextureKernels: await evaluationImageKernels(),
            enableVsm: true,
            enablePhysicalEnvironment: true,
            surfaceCacheGi: { enabled: false },
            screenSpaceReflections: { enabled: false },
            ambientOcclusion: { enabled: false },
            autoExposure: false
          });
          let content;
          const started = performance.now(),
            heap = () => performance.memory?.usedJSHeapSize ?? null;
          const initialHeap = heap();
          let peakHeap = initialHeap,
            deviceReady = false,
            firstGeometryMs = null,
            firstTextureMs = null;
          const sampleHeap = () => {
            const next = heap();
            if (next !== null) peakHeap = Math.max(peakHeap ?? 0, next);
            if (!deviceReady) return;
            if (firstGeometryMs === null && renderer.sourcePublicationEvidence()?.products?.active > 0)
              firstGeometryMs = performance.now() - started;
            if (firstTextureMs === null) {
              const texture = renderer.graphics.texture_residency.evidence();
              if (texture.logicalResidentBytes > 0 || texture.virtual?.residentBytes > 0)
                firstTextureMs = performance.now() - started;
            }
          };
          const timer = setInterval(sampleHeap, 20);
          const cells = [];
          try {
            content = await loadAssetRelease(`/${directory}/release.json`);
            for await (const cell of content.cells()) {
              cells.push(cell);
              await content.activateCell(cell, scene);
            }
            const activationMs = performance.now() - started;
            await renderer.initialize();
            deviceReady = true;
            renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            renderer.resize(64, 64);
            renderer.fsr3_enabled = false;
            renderer.bloom_enabled = false;
            renderer.temporal_jitter_enabled = false;
            await renderer.prepare(scene);
            sampleHeap();
            const prepareCompleteMs = performance.now() - started;
            const bounds = content.product.bounds,
              center = bounds.slice(0, 3).map((n, i) => (n + bounds[i + 3]) / 2);
            const radius = Math.max(...center.map((n, i) => (bounds[i + 3] - bounds[i]) / 2));
            const camera = new PerspectiveCamera();
            camera.position.set(center[0], center[1] + radius / 3, center[2] + radius * 1.5 + 1);
            camera.lookAt({ x: center[0], y: center[1], z: center[2] });
            scene.physical_environment.setSun([0, 0.70710678, 0.70710678], [3, 3, 3]);
            let frames = 0;
            const surface = renderer._defaultViewState.surface,
              encode = surface.encode.bind(surface);
            surface.encode = (...args) => {
              frames++;
              return encode(...args);
            };
            const deadline = performance.now() + 180000;
            while (frames < 4 && performance.now() < deadline) {
              renderer.render(scene, camera);
              const t = renderer.graphics.texture_residency.evidence();
              if (firstTextureMs === null && (t.logicalResidentBytes > 0 || t.virtual?.residentBytes > 0))
                firstTextureMs = performance.now() - started;
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            if (frames < 4) throw new Error("Complete source did not render four frames");
            await renderer.device.queue.onSubmittedWorkDone();
            sampleHeap();
            const result = {
              directory,
              activationMs,
              firstGeometryMs,
              firstTextureMs,
              prepareCompleteMs,
              frames,
              wallMs: performance.now() - started,
              initialJsHeapBytes: initialHeap,
              peakJsHeapBytes: peakHeap,
              finalJsHeapBytes: heap(),
              release: content.evidence(),
              memory: renderer.memoryEvidence(),
              texture: renderer.graphics.texture_residency.evidence(),
              geometry: renderer.geometryStreamingEvidence(scene),
              physicalDomainRows: renderer.graphics.render_world.runtime(scene).instanceCount,
              errors,
              scope:
                "Fresh Chrome/device and full source activation; loopback/no-store. First residency sampled every 20ms during prepare, not prepare-completion latency. JS heap is browser estimate, not whole-process RSS; VRAM is registered logical/allocated footprint, not driver residency; four frames are not steady-state FPS qualification"
            };
            if (errors.length) throw new Error(errors.join("\n"));
            for (const cell of cells) content.deactivateCell(cell.key);
            await renderer.releaseScene(scene);
            return result;
          } finally {
            clearInterval(timer);
            renderer.destroy();
            await content?.close();
          }
        },
        { directory: directory.replaceAll("\\", "/") }
      );
      results.push({
        ...result,
        requests,
        rangeRequests: requests.filter((r) => r.range).length,
        metadataRequests: requests.filter((r) => !r.range).length,
        requestedBytes: requests.reduce((sum, r) => sum + r.length, 0)
      });
      await writeFile(output, JSON.stringify(results, null, 2) + "\n");
      console.log(
        JSON.stringify({
          directory,
          rows: result.release.instances,
          models: result.release.models,
          rangeRequests: results.at(-1).rangeRequests,
          firstGeometryMs: result.firstGeometryMs,
          firstTextureMs: result.firstTextureMs
        })
      );
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}
