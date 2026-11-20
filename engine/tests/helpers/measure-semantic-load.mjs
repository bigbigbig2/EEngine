import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { startStaticServer, defaultAllowPrefixes } from "../../../tools/gpu-oracle/server.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { verifyTestBuild } from "../../../tools/test-build.mjs";

const root = resolve("."),
  output = resolve(process.argv[2]);
const directories = process.argv.slice(3).filter((arg) => !arg.startsWith("--"));
const repeats = Number(process.argv.find((arg) => arg.startsWith("--repeat="))?.split("=")[1] ?? 1);
const traceEnabled = process.argv.includes("--trace");
const replayPath = process.argv.find((arg) => arg.startsWith("--replay="))?.slice(9);
const replay = replayPath ? JSON.parse(await readFile(resolve(replayPath), "utf8")) : null;
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 20) throw new Error("Invalid repeat count");
if (!directories.length)
  throw new Error("Usage: measure-semantic-load.mjs <report.json> <release-directory>...");
await verifyTestBuild(root);
const require = createRequire(join(root, "validation/package.json"));
if (directories.some((directory) => directory.endsWith("-before"))) {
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
}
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
  // Round-robin releases to avoid grouping every cold/JIT sample by layout.
  for (const directory of Array.from({ length: repeats }, () => directories).flat()) {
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
        async ({ directory, traceEnabled, replay }) => {
          if (replay) {
            const { AssetRelease } = await import("/engine/.test-dist/assets/AssetRelease.js");
            const { imageRanges, fetchImageRange } =
              await import("/engine/.test-dist/assets/codec/ImageTextureDelivery.js");
            const { imageTextureHash } = await import("/engine/.test-dist/assets/ImageTextureProduct.js");
            const events = [],
              started = performance.now();
            const release = await AssetRelease.open(`/${directory}/release.json`, undefined, (event) =>
              events.push(event)
            );
            if (release.root.scene !== replay.scene) throw new Error("Trace scene identity mismatch");
            let firstGeometryMs = null,
              firstTexturePayloadMs = null,
              adjacentAccessUnits = 0;
            try {
              for (const event of replay.events) {
                if (event.cacheHit) continue;
                if (event.kind === "image") {
                  const locations = await Promise.all(event.ids.map((id) => release.location(id)));
                  const ranges = imageRanges(
                    locations.map((row, id) => ({ ...row, id, priority: event.priority }))
                  );
                  for (const range of ranges) {
                    if (range.items.length === 1) await release.readMany([locations[range.items[0]].id]);
                    else {
                      const bytes = await fetchImageRange(range, release.url, new AbortController().signal);
                      for (const index of range.items) {
                        const row = locations[index],
                          begin = Number(BigInt(row.offset) - BigInt(range.start));
                        if ((await imageTextureHash(bytes.subarray(begin, begin + row.bytes))) !== row.id)
                          throw new Error("Replay image hash mismatch");
                      }
                      events.push({ bytes: range.fetchedBytes, usefulBytes: range.usefulBytes, ranges: 1 });
                    }
                  }
                } else await release.readMany(event.ids);
                const actual = events.at(-1);
                if (event.accessUnit && actual.ranges === 1) adjacentAccessUnits++;
                if (firstGeometryMs === null && event.kind === "geometry-query")
                  firstGeometryMs = performance.now() - started;
                if (
                  firstTexturePayloadMs === null &&
                  (event.kind === "image" || event.kind === "exact-alpha")
                )
                  firstTexturePayloadMs = performance.now() - started;
              }
              return {
                directory,
                replay: true,
                scene: release.root.scene,
                fullLoadMs: performance.now() - started,
                firstGeometryMs,
                firstTexturePayloadMs,
                usefulBytes: events.reduce((sum, event) => sum + event.usefulBytes, 0),
                overfetchBytes: events.reduce((sum, event) => sum + event.bytes - event.usefulBytes, 0),
                actualRanges: events.reduce((sum, event) => sum + event.ranges, 0),
                adjacentAccessUnits,
                release: release.evidence(),
                scope:
                  "Same authenticated production readMany/imageRanges demand batches, sequential replay of a real cold runtime trace; no decode or GPU work. First texture payload is not resident latency. Separate full renderer runs measure residency."
              };
            } finally {
              release.close();
            }
          }
          const { Renderer } = await import("/engine/.test-dist/render/pipeline/RendererCore.js");
          const { Scene } = await import("/engine/.test-dist/scene/Scene.js");
          const { PerspectiveCamera } = await import("/engine/.test-dist/camera/PerspectiveCamera.js");
          const { evaluationImageKernels } = await import("/engine/tests/oracle/texture-fixture.mjs");
          const { loadAssetRelease } = await import(
            directory.endsWith("-before")
              ? "/.local/validation/offline-semantic-final/frozen-loader.mjs"
              : "/engine/.test-dist/loaders/loadAssetRelease.js"
          );
          const trace = [];
          const observeAccess = traceEnabled
            ? (event) => {
                if (trace.length >= 1000000) throw new Error("Trace capacity exceeded");
                trace.push({ ...event, order: trace.length });
              }
            : undefined;
          const { prepareRendererProfile, nativeScopeSummary, DEFAULT_RENDERER_DEVTOOLS_BUDGET } =
            await import("/engine/.test-dist/devtools.js");
          const scene = new Scene(),
            errors = [];
          const renderer = new Renderer({
            requiredFeatures: ["timestamp-query"],
            devtoolsBudget: {
              ...DEFAULT_RENDERER_DEVTOOLS_BUDGET,
              captureFrames: 128,
              maxBytes: 256 * 1024 ** 2
            },
            imageTextureKernels: await evaluationImageKernels(),
            enableVsm: true,
            enablePhysicalEnvironment: true,
            globalIllumination: { enabled: false },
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
            if (
              firstGeometryMs === null &&
              renderer.geometryStreamingEvidence(scene)?.residency?.residentPages > 0
            )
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
            content = await loadAssetRelease(`/${directory}/release.json`, undefined, observeAccess);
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
            const tick = async () => {
              const before = renderer.frame_count,
                cpuStart = performance.now();
              renderer.render(scene, camera);
              const cpuMs = performance.now() - cpuStart,
                fence = performance.now();
              await renderer.device.queue.onSubmittedWorkDone();
              return {
                cpuMs,
                queueFenceMs: performance.now() - fence,
                submitted: renderer.frame_count !== before
              };
            };
            const deadline = performance.now() + 180000;
            while (frames < 4 && performance.now() < deadline) {
              await tick();
              await new Promise((r) => setTimeout(r, 5));
            }
            if (frames < 4) throw new Error("Complete source did not submit");
            const initialLoadMs = performance.now() - started;
            let settled = false,
              settleError;
            void renderer.whenSceneSettled(scene).then(
              () => {
                settled = true;
              },
              (error) => {
                settled = true;
                settleError = error;
              }
            );
            while (!settled && performance.now() < deadline) {
              await tick();
              await new Promise((r) => setTimeout(r, 5));
            }
            if (!settled) throw new Error("Scene settling timed out while driving streaming frames");
            if (settleError) throw settleError;
            const fullLoadMs = performance.now() - started;
            // Warmup and sample actual native timestamp scopes via the existing
            // DevTools capture owner; queue-fence wall stays a separate metric.
            const runtime = renderer.devtools,
              cap = runtime.capacities;
            const profileId = prepareRendererProfile(runtime, { mode: "capture", timestampEveryAttempts: 1 });
            runtime.startCapture({
              profileId,
              warmupSuccessfulFrames: 16,
              limits: {
                maxFrames: 48,
                maxBytes: cap.budgetBytes,
                maxSpansPerFrame: cap.spansPerFrame,
                maxMetricSamplesPerFrame: cap.metricsPerFrame,
                maxJobs: cap.maxJobs,
                maxTopologyVersions: cap.maxTopologies,
                prepareTimeoutMs: 120000,
                warmupTimeoutMs: 120000,
                maxRecordDurationMs: 120000,
                drainTimeoutMs: 10000
              }
            });
            runtime.capturePrepared();
            const samples = [];
            let attempts = 0;
            while (runtime.captureState === "warmup" || runtime.captureState === "recording") {
              if (++attempts > 4096) throw new Error("Stable capture did not advance");
              const recording = runtime.captureState === "recording",
                value = await tick();
              if (recording && value.submitted) samples.push(value);
              await new Promise((r) => setTimeout(r, 1));
            }
            while (runtime.captureState === "draining") await new Promise((r) => setTimeout(r, 5));
            const capture = runtime.captureDocument();
            if (capture.capture.state !== "finalized" || capture.frames.length !== 48)
              throw new Error("Incomplete stable capture");
            const scopes = capture.frames.map((frame) => nativeScopeSummary(runtime, frame));
            const completeGpuCoverage = scopes.every((scope) => scope.complete);
            const distribution = (values) => {
              const sorted = [...values].sort((a, b) => a - b);
              return {
                n: sorted.length,
                p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
                p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
                max: sorted.at(-1)
              };
            };
            const stable = {
              cpuMs: distribution(samples.map((s) => s.cpuMs)),
              queueFenceWallMs: distribution(samples.map((s) => s.queueFenceMs)),
              gpuNativeScopeSumMs: completeGpuCoverage ? distribution(scopes.map((s) => s.scopeSumMs)) : null,
              gpuCoverage: {
                complete: completeGpuCoverage,
                incompleteFrames: capture.frames
                  .filter((frame, index) => !scopes[index].complete)
                  .map((frame) => ({
                    reasons: frame.incompleteReasons,
                    unavailable: frame.timings
                      .filter((timing) => timing.status !== "available")
                      .map((timing) => ({
                        scopeId: timing.scopeId,
                        reason: timing.reason,
                        status: timing.status
                      }))
                  })),
                limitation: completeGpuCoverage
                  ? null
                  : "No complete GPU sum: bounded diagnostic query/profile capacity or unavailable timestamps. Content/load/CPU samples remain independent; incomplete scope sums are never reported as GPU duration."
              },
              samples,
              scopeSamples: scopes
            };
            runtime.releaseCapture();
            sampleHeap();
            const result = {
              directory,
              trace: traceEnabled
                ? {
                    schema: "eengine-asset-access-trace-v1",
                    scene: content.release.root.scene,
                    events: trace.sort((a, b) => a.startedMs - b.startedMs || a.order - b.order)
                  }
                : null,
              initialLoadMs,
              fullLoadMs,
              stable,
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
                "Fresh Chrome/device and full source activation; loopback/no-store. First residency sampled every 20ms during prepare, not prepare-completion latency. JS heap is browser estimate, not whole-process RSS; VRAM is registered logical/allocated footprint, not driver residency; 48 timestamped frames after 16 warmup and view settling; scope sum excludes uninstrumented copies, JS heap is not process RSS"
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
        { directory: directory.replaceAll("\\", "/"), traceEnabled, replay }
      );
      if (result.trace)
        await writeFile(output + `.trace-${results.length}.json`, JSON.stringify(result.trace, null, 2));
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
