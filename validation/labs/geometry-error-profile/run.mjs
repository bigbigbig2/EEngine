// LOD error-profile comparison: the same release content cooked with different
// hierarchy algorithms, rendered from fixed cameras at several SSE thresholds.
// Per (view, SSE): selected/emitted triangles, resident pages and bytes, settle
// time, an image of the canvas and (at one SSE) GPU scope timings.
//
// Usage (the page is served by the example dev server; the release by
// examples/lib/fast-asset-server.mjs, so the same page can load any release):
//   node validation/labs/geometry-error-profile/run.mjs <new output dir> [origin]
//   env: ZORAH_QUERY="?assets=http://127.0.0.1:5178"  E1_SSE="8,4,2,0.5"  E1_GPU_SSE=4  ZORAH_HEADED=1
//   SSE levels run coarse to fine; the resident set recorded after each level is the
//   cumulative working set of all views at that level.
//
// Views are derived from the scene bounds plus the example's own presets, so
// every release with the same placements gets the same cameras.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const ts = createRequire(new URL("../../../engine/package.json", import.meta.url))("typescript");
const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5177";
const query = process.env.ZORAH_QUERY ?? "";
const sseList = (process.env.E1_SSE ?? "8,4,2,0.5")
  .split(",")
  .map(Number)
  .sort((a, b) => b - a);
const gpuSse = Number(process.env.E1_GPU_SSE ?? 4);
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
assert.ok(
  sseList.every((value) => Number.isFinite(value) && value > 0),
  "E1_SSE must be positive numbers"
);
await fs.mkdir(output, { recursive: true });
const engineFs = "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/";

let browser;
try {
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: process.env.ZORAH_HEADED !== "1",
    transport: "auto",
    extraArgs: [
      "--enable-unsafe-webgpu",
      "--force-device-scale-factor=1",
      ...(query.includes("https") ? ["--ignore-certificate-errors"] : [])
    ]
  });
  const page = browser.page;
  page.setDefaultTimeout(120000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const performanceSource = (
    await fs.readFile(new URL("../zorah-interaction/performance.ts", import.meta.url), "utf8")
  ).replaceAll("../../../engine/", engineFs);
  await page.route("**/__lab_performance.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: ts.transpileModule(performanceSource, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
      }).outputText
    })
  );
  // Read-only access to the example's own camera, renderer and source.
  await page.route("**/integrated/zorah-virtual-geometry/main.ts*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        'import { installZorahPerformanceObserver } from "/__lab_performance.js";\n' +
        (await response.text()) +
        "\nwindow.__e1 = { camera, orbit, fly, scene, renderer: () => renderer, source: () => source, views, install() { if (renderer) installZorahPerformanceObserver(renderer); return !!renderer; } };\n"
    });
  });
  await page.goto(origin + "/integrated/zorah-virtual-geometry/index.html" + query);
  await page.waitForFunction(
    () =>
      window.__zorah?.report().frame > 2 && window.__e1?.source()?.product?.bounds && window.__e1.install(),
    undefined,
    { timeout: 180000 }
  );
  const identity = await page.evaluate(() => {
    const r = window.__zorah.report();
    const renderer = window.__e1.renderer();
    // Deterministic frames: no sub-pixel jitter or temporal upscaling between captures.
    renderer.temporal_jitter_enabled = false;
    renderer.fsr3_enabled = false;
    return {
      releaseId: r.releaseId,
      sourceTriangles: r.sourceTriangles,
      placements: r.totalPlacements,
      bounds: window.__e1.source().product.bounds,
      adapter: r.adapter,
      presets: window.__e1.views
    };
  });
  assert.equal(identity.adapter?.vendor, "nvidia", "Hardware NVIDIA adapter required");
  const b = identity.bounds;
  const [lo, hi] = Array.isArray(b) ? [b.slice(0, 3), b.slice(3, 6)] : [b.min, b.max];
  const center = lo.map((v, i) => (v + hi[i]) / 2);
  const diagonal = Math.hypot(...hi.map((v, i) => v - lo[i]));
  const views = Object.entries(identity.presets).map(([name, v]) => ({
    name,
    position: v.position,
    target: v.target
  }));
  for (const [k, azimuth] of [30, 120, 210, 300].entries()) {
    const radians = (azimuth * Math.PI) / 180;
    const distance = (k % 2 ? 0.12 : 0.3) * diagonal;
    views.push({
      name: `orbit-${azimuth}`,
      position: [
        center[0] + Math.cos(radians) * distance,
        center[1] + distance * 0.35,
        center[2] + Math.sin(radians) * distance
      ],
      target: center
    });
  }
  await fs.writeFile(
    resolve(output, "identity.json"),
    JSON.stringify({ ...identity, views, sseList, query }, null, 2)
  );

  const state = () =>
    page.evaluate(() => {
      const r = window.__zorah.report();
      const s = r.streaming;
      const products = s?.products ?? [];
      const sum = (key) => products.reduce((total, p) => total + (p[key] ?? 0), 0);
      return {
        refinement: r.refinement?.phase,
        pendingModels: r.publication?.worlds?.[0]?.pendingModels,
        pending: s?.scheduler?.pending ?? 0,
        staged: s?.scheduler?.staged ?? 0,
        work: s?.workStatus?.header ?? null,
        residentPages: sum("residentPages"),
        residentBytes: sum("residentBytes"),
        fetchedBytes: r.fetchedBytes,
        observedAssetBytes: r.observedAssetBytes,
        sse: r.sse
      };
    });
  async function settle() {
    const started = Date.now();
    let consecutive = 0;
    while (Date.now() - started < 300000) {
      const s = await state();
      const ok =
        s.refinement === "view-settled" && s.pending === 0 && s.staged === 0 && s.pendingModels === 0;
      consecutive = ok ? consecutive + 1 : 0;
      if (consecutive >= 3) return { ...s, settleSeconds: (Date.now() - started) / 1000 };
      await page.waitForTimeout(500);
    }
    throw new Error("settle timeout");
  }
  async function gpuScopes(label) {
    const doc = await page.evaluate((name) => window.testGpuCaptureFull(name), label);
    const names = new Map(doc.scopeNames.map((scope) => [scope.id, scope.name]));
    const totals = new Map();
    let frames = 0;
    for (const frame of doc.frames) {
      frames++;
      for (const timing of frame.timings) {
        if (!names.has(timing.scopeId) || timing.status !== "available") continue;
        const key = `${timing.scopeId} ${names.get(timing.scopeId)}`;
        totals.set(key, (totals.get(key) ?? 0) + timing.durationMs);
      }
    }
    return Object.fromEntries(
      [...totals]
        .sort((x, y) => y[1] - x[1])
        .slice(0, 10)
        .map(([k, v]) => [k, Number((v / frames).toFixed(3))])
    );
  }
  const rows = [];
  for (const sse of sseList) {
    for (const view of views) {
      await page.evaluate(
        ({ view, sse }) => {
          // Same sequence as the example's own viewpoint().
          const { camera, orbit, fly } = window.__e1;
          const renderer = window.__e1.renderer();
          renderer.packed_visibility_sse_threshold = sse;
          camera.position.set(...view.position);
          orbit.target.set(...view.target);
          camera.lookAt(orbit.target);
          camera.update();
          orbit.reset();
          fly.lookAt(orbit.target);
          fly.stop();
          renderer.invalidateTemporalHistory();
        },
        { view, sse }
      );
      await page.waitForTimeout(300);
      const settled = await settle();
      await page.waitForTimeout(1500);
      const image = `${view.name}-sse${sse}.png`;
      await page
        .locator("canvas")
        .first()
        .screenshot({ path: resolve(output, image) });
      const row = { view: view.name, sse, image, ...settled };
      if (sse === gpuSse) row.gpuMs = await gpuScopes(`${view.name}-sse${sse}`);
      rows.push(row);
      console.log(
        JSON.stringify({
          view: view.name,
          sse,
          tris: row.work?.emittedTriangles,
          clusters: row.work?.selectedClusters,
          pages: row.residentPages,
          settle: row.settleSeconds
        })
      );
    }
    const level = await state();
    rows.push({
      level: true,
      sse,
      residentPages: level.residentPages,
      residentBytes: level.residentBytes,
      fetchedBytes: level.fetchedBytes,
      observedAssetBytes: level.observedAssetBytes
    });
  }
  await fs.writeFile(resolve(output, "results.json"), JSON.stringify(rows, null, 2));
} finally {
  await browser?.close();
}
