// Zorah 工作量扫描：同一默认机位，逐个改变 SSE 与内部分辨率，每档等待收敛后测
// 10 秒正常提交窗口 + 32 帧全 scope GPU timestamp，并记录几何工作量计数。
// 用法：node validation/labs/zorah-interaction/sweep.mjs <新输出目录> [origin]
// 环境：ZORAH_SWEEP_SSE=2,4,8,2,1   ZORAH_SWEEP_SCALE=0.75,0.5（在 SSE 2 下测，最后恢复 1.0）

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const ts = createRequire(new URL("../../../engine/package.json", import.meta.url))("typescript");

const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5173";
assert.ok(process.argv[2], "output directory required");
assert.ok(!existsSync(output), "output directory must be new");
await fs.mkdir(output, { recursive: true });
const sseList = (process.env.ZORAH_SWEEP_SSE ?? "2,4,8,2,1").split(",").map(Number);
const scaleList = (process.env.ZORAH_SWEEP_SCALE ?? "0.75,0.5").split(",").filter(Boolean).map(Number);
const settleTimeoutMs = Number(process.env.ZORAH_SWEEP_TIMEOUT_S ?? 420) * 1000;
const save = (name, value) => fs.writeFile(resolve(output, name + ".json"), JSON.stringify(value, null, 2));
const engineFs = "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/";

let browser;
const errors = [];
const results = [];
try {
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: process.env.ZORAH_HEADED !== "1",
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"]
  });
  const page = browser.page;
  page.setDefaultTimeout(120000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.on("pageerror", (error) => errors.push(String(error.stack ?? error)));
  const performanceSource = (await fs.readFile(new URL("./performance.ts", import.meta.url), "utf8")).replaceAll(
    "../../../engine/",
    engineFs
  );
  await page.route("**/__lab_performance.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: ts.transpileModule(performanceSource, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
      }).outputText
    })
  );
  await page.route("**/integrated/zorah-virtual-geometry/main.ts*", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    await route.fulfill({
      response,
      body:
        'import { installZorahPerformanceObserver } from "/__lab_performance.js";\n' +
        body +
        `\nwindow.testSweep = {
  install() { if (renderer) installZorahPerformanceObserver(renderer); return !!renderer; },
  setSse(value) { renderer.packed_visibility_sse_threshold = value; return renderer.packed_visibility_sse_threshold; },
  resize(width, height) { renderer.resize(width, height); camera.aspect = 1920 / 1080; camera.update(); return renderer.resolutionEvidence(); }
};\n`
    });
  });
  await page.goto(origin + "/integrated/zorah-virtual-geometry/index.html");
  await page.waitForFunction(() => window.__zorah?.report().frame > 2 && window.testSweep?.install(), undefined, {
    timeout: 120000
  });

  const state = () =>
    page.evaluate(() => {
      const r = window.__zorah.report();
      const s = r.streaming;
      const products = s?.products ?? [];
      const sum = (key) => products.reduce((total, p) => total + (p[key] ?? 0), 0);
      return {
        phase: r.phase,
        failure: r.failure,
        frame: r.frame,
        sse: r.sse,
        resolution: r.resolution,
        refinement: r.refinement?.phase,
        pendingModels: r.publication?.worlds?.[0]?.pendingModels,
        pending: s?.scheduler?.pending ?? 0,
        staged: s?.scheduler?.staged ?? 0,
        work: s?.workStatus?.header ?? null,
        geometryGpu: r.geometryGpu,
        resident: { pages: sum("residentPages"), bytes: sum("residentBytes"), evictions: sum("evictedPages") },
        gpuErrors: r.gpuErrors
      };
    });

  async function settle(label) {
    const started = Date.now();
    let consecutive = 0;
    let last;
    while (Date.now() - started < settleTimeoutMs) {
      last = await state();
      if (last.failure) throw new Error(`${label}: ${last.failure}`);
      const settled =
        last.refinement === "view-settled" && last.pending === 0 && last.staged === 0 && last.pendingModels === 0;
      consecutive = settled ? consecutive + 1 : 0;
      if (consecutive >= 5) return { ...last, settleSeconds: (Date.now() - started) / 1000 };
      await page.waitForTimeout(1000);
    }
    return { ...last, settleSeconds: (Date.now() - started) / 1000, timedOut: true };
  }

  async function measure(label) {
    const settled = await settle(label);
    await page.evaluate((name) => window.testPerfBegin(name), label);
    await page.waitForTimeout(10000);
    const window_ = await page.evaluate(() => window.testPerfEnd());
    const capture = await page.evaluate((name) => window.testGpuCaptureFull(name), label);
    const after = await state();
    const names = new Map(capture.scopeNames.map((scope) => [scope.id, scope.name]));
    const perScope = new Map();
    for (const frame of capture.frames) {
      const sums = new Map();
      for (const timing of frame.timings) {
        if (!names.has(timing.scopeId) || timing.status !== "available") continue;
        sums.set(timing.scopeId, (sums.get(timing.scopeId) ?? 0) + timing.durationMs);
      }
      for (const [scope, ms] of sums) perScope.set(scope, [...(perScope.get(scope) ?? []), ms]);
    }
    const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? null;
    const scopes = [...perScope]
      .map(([scope, values]) => ({ scope, name: names.get(scope), median: median(values), mean: values.reduce((a, b) => a + b, 0) / values.length }))
      .sort((a, b) => b.mean - a.mean);
    const intervals = window_.submits.slice(1).map((time, index) => time - window_.submits[index]);
    const cpu = window_.cpuCalls.filter((call) => call.submitted).map((call) => call.ms);
    const result = {
      label,
      settled,
      after: { work: after.work, resident: after.resident, geometryGpu: after.geometryGpu, gpuErrors: after.gpuErrors },
      captureState: capture.capture?.state,
      frames: capture.frames.length,
      submittedFps: window_.submits.length / ((window_.end - window_.start) / 1000),
      submitIntervalMedianMs: median(intervals),
      renderCpuMedianMs: median(cpu),
      commandSpanMedianMs: scopes.find((scope) => scope.scope === 227)?.median ?? null,
      scopes: scopes.filter((scope) => scope.scope !== 227).slice(0, 14)
    };
    await save(label, { ...result, rawCapture: undefined });
    await fs.writeFile(resolve(output, label + "-capture.json"), JSON.stringify(capture));
    results.push(result);
    const header = after.work ?? {};
    console.log(
      JSON.stringify({
        label,
        settleSeconds: settled.settleSeconds,
        timedOut: settled.timedOut ?? false,
        command: result.commandSpanMedianMs?.toFixed(2),
        fps: result.submittedFps.toFixed(1),
        clusters: header.selectedClusters,
        triangles: (header.emittedTriangles ?? 0) + (header.culledTriangles ?? 0),
        emitted: header.emittedTriangles,
        residentMiB: Math.round(after.resident.bytes / 2 ** 20),
        top: result.scopes.slice(0, 5).map((scope) => `${scope.scope}:${scope.median.toFixed(2)}`)
      })
    );
  }

  for (const sse of sseList) {
    await page.evaluate((value) => window.testSweep.setSse(value), sse);
    await measure(`sse-${sse}`);
  }
  await page.evaluate(() => window.testSweep.setSse(2));
  for (const scale of scaleList) {
    await page.evaluate(
      ([width, height]) => window.testSweep.resize(width, height),
      [Math.round(1920 * scale), Math.round(1080 * scale)]
    );
    await measure(`sse-2-scale-${scale}`);
  }
  await page.evaluate(() => window.testSweep.resize(1920, 1080));
  await save("summary", { at: new Date().toISOString(), errors, results: results.map((r) => ({ ...r, scopes: r.scopes.slice(0, 8) })) });
  assert.equal(errors.length, 0, errors.join("\n"));
} catch (error) {
  await save("failure", { error: String(error.stack ?? error), errors });
  throw error;
} finally {
  await browser?.close();
}
