// Zorah 运行时帧预算：一次加载、约 5 分钟，按固定阶段拆分帧时间花在哪里。
//
//   node validation/labs/zorah-interaction/frame-budget.mjs <新输出目录> [origin] [assets-origin]
//
// 阶段：静止概览 → 纯转向（只拖鼠标）→ 键鼠行走（W + 拖动）→ 同样行走但 3 帧在途
// → 跳到 detail 视点（加载尖峰）→ 静止 detail。每个阶段先开一个探针窗口
// （逐个 render() 的 CPU 与不出帧原因、每次 submit 的 GPU 完成时刻、rAF 间隔、
// writeBuffer、主线程长任务、流式与 cooked 准备层计数），静止与运动阶段之后
// 再做一次全 scope GPU 采集（时间戳本身有开销，所以不与探针窗口重叠）。
// 结果：summary.json、report.md 与各阶段的 capture-*.json。
// 必须有头运行，跑的时候不要动这台电脑、不要遮挡或最小化浏览器窗口。
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { analyzeCapture } from "./frame-budget-analyze.mjs";

const ts = createRequire(new URL("../../../engine/package.json", import.meta.url))("typescript");
const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5177";
const assets = process.argv[4] ?? "";
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
await fs.mkdir(output, { recursive: true });
const PROBE_MS = Number(process.env.FRAME_BUDGET_PROBE_MS ?? 6000);
const engineFs = "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/";
const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

const browser = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: false,
  transport: "auto",
  extraArgs: [
    "--enable-unsafe-webgpu",
    "--force-device-scale-factor=1",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
  ],
});
const result = { origin, assets, probeMs: PROBE_MS, phases: {} };
try {
  const page = browser.page;
  page.setDefaultTimeout(240000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.addInitScript(() => {
    const probe = (window.__fb = {
      active: false,
      writes: 0,
      writeBytes: 0,
      submits: [],
      longTasks: [],
      rafs: [],
    });
    const write = GPUQueue.prototype.writeBuffer;
    GPUQueue.prototype.writeBuffer = function (buffer, offset, data, dataOffset, size) {
      if (probe.active) {
        probe.writes++;
        probe.writeBytes +=
          size !== undefined
            ? size * (data.BYTES_PER_ELEMENT ?? 1)
            : (data.byteLength ?? 0) - (dataOffset ?? 0) * (data.BYTES_PER_ELEMENT ?? 1);
      }
      return write.apply(this, arguments);
    };
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function () {
      const out = submit.apply(this, arguments);
      if (probe.active) {
        const record = { at: performance.now(), done: null };
        probe.submits.push(record);
        this.onSubmittedWorkDone().then(() => (record.done = performance.now()));
      }
      return out;
    };
    new PerformanceObserver((list) => {
      if (!probe.active) return;
      for (const entry of list.getEntries())
        probe.longTasks.push({ at: entry.startTime, ms: entry.duration });
    }).observe({ type: "longtask", buffered: false });
    const tick = (now) => {
      if (probe.active) probe.rafs.push(now);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const performanceSource = (
    await fs.readFile("validation/labs/zorah-interaction/performance.ts", "utf8")
  ).replaceAll("../../../engine/", engineFs);
  await page.route("**/__lab_performance.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: ts.transpileModule(performanceSource, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    }),
  );
  await page.route("**/integrated/zorah-virtual-geometry/main.ts*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        'import { installZorahPerformanceObserver } from "/__lab_performance.js";\n' +
        (await response.text()) +
        "\nwindow.__fbHost = { renderer: () => renderer, install() { if (renderer) installZorahPerformanceObserver(renderer); return !!renderer; } };\n",
    });
  });
  const query = assets ? `?assets=${encodeURIComponent(assets)}` : "";
  const loadStart = Date.now();
  await page.goto(origin + "/integrated/zorah-virtual-geometry/index.html" + query);
  await page.waitForFunction(
    () => window.__zorah?.report().frame > 2 && window.__fbHost?.install(),
    undefined,
    { timeout: 240000 },
  );

  // Per render(): CPU time and, when it does not submit, why.
  await page.evaluate(() => {
    const probe = window.__fb;
    probe.renders = [];
    const renderer = window.__fbHost.renderer();
    const render = renderer.render;
    renderer.render = function (...args) {
      if (!probe.active) return render.apply(this, args);
      const before = this.frame_count;
      this._lastFrameDeferral = "none";
      const start = performance.now();
      try {
        return render.apply(this, args);
      } finally {
        const submitted = this.frame_count > before;
        probe.renders.push({
          at: start,
          ms: performance.now() - start,
          submitted,
          deferral: submitted ? null : this._lastFrameDeferral,
        });
      }
    };
  });

  const counters = () =>
    page.evaluate(async () => {
      const r = window.__zorah.report();
      const q = r.streaming?.scheduler ?? {};
      const loaded = (part) =>
        performance
          .getEntriesByType("resource")
          .map((entry) => entry.name)
          .find((name) => name.includes(part));
      let preparation = null;
      let rangeIo = null;
      try {
        const url = loaded("/src/assets/codec/CookedAssetPreparation.ts");
        if (url) {
          const module = await import(url);
          const e = module.cookedAssetPreparation().evidence();
          preparation = {
            geometryStagedRanges: e.geometryStagedRanges ?? null,
            geometryHttpRanges: e.geometryHttpRanges ?? null,
            creditWaiting: e.credit?.waiting ?? null,
            creditUsedTotal: e.credit?.used?.total ?? null,
          };
        }
        const transport = loaded("/src/assets/RangeIoTransport.ts");
        if (transport) rangeIo = (await import(transport)).RangeIoTransport.shared()?.evidence() ?? null;
      } catch (error) {
        preparation = { error: String(error) };
      }
      return {
        refinement: r.refinement?.phase,
        pending: q.pending ?? 0,
        staged: q.staged ?? 0,
        pendingModels: r.publication?.worlds?.[0]?.pendingModels ?? 0,
        uploadedBytes: q.uploadedBytes ?? 0,
        resident: q.resident ?? 0,
        admissionDeferrals: q.admissionDeferrals ?? null,
        uploadBudgetExhausted: q.uploadBudgetExhausted ?? 0,
        preparation,
        rangeIo: rangeIo && {
          requests: rangeIo.requests,
          staged: rangeIo.staged,
          inFlight: rangeIo.inFlight,
        },
        camera: r.camera?.position,
      };
    });
  const settle = async (label, limitMs) => {
    let consecutive = 0;
    const start = Date.now();
    while (Date.now() - start < limitMs) {
      const c = await counters();
      const done =
        c.refinement === "view-settled" && c.pending === 0 && c.staged === 0 && c.pendingModels === 0;
      consecutive = done ? consecutive + 1 : 0;
      if (consecutive >= 3) return { settled: true, seconds: (Date.now() - start) / 1000 };
      await page.waitForTimeout(1000);
    }
    log(label, "did not settle within", limitMs / 1000, "s");
    return { settled: false, seconds: (Date.now() - start) / 1000 };
  };

  // Input drivers. drag: mouse drag only (pure turning); walk: W + drag.
  let inputTimer = null;
  const startInput = async (kind) => {
    await page.mouse.move(960, 540);
    await page.mouse.click(960, 540);
    if (kind === "walk") await page.keyboard.down("KeyW");
    await page.mouse.down();
    let x = 960,
      direction = 1,
      stopped = false;
    const loop = (async () => {
      while (!stopped) {
        x += direction * 12;
        if (x > 1500 || x < 420) direction = -direction;
        await page.mouse.move(x, 540);
        await page.waitForTimeout(16);
      }
    })();
    inputTimer = async () => {
      stopped = true;
      await loop;
      await page.mouse.up();
      if (kind === "walk") await page.keyboard.up("KeyW");
    };
  };
  const stopInput = async () => {
    await inputTimer?.();
    inputTimer = null;
  };

  const probeWindow = async (ms) => {
    const before = await counters();
    await page.evaluate(() => {
      const p = window.__fb;
      Object.assign(p, {
        writes: 0,
        writeBytes: 0,
        submits: [],
        longTasks: [],
        rafs: [],
        renders: [],
        start: performance.now(),
        active: true,
      });
    });
    await page.waitForTimeout(ms);
    const raw = await page.evaluate(() => {
      const p = window.__fb;
      p.active = false;
      return {
        start: p.start,
        end: performance.now(),
        writes: p.writes,
        writeBytes: p.writeBytes,
        submits: p.submits,
        longTasks: p.longTasks,
        rafs: p.rafs,
        renders: p.renders,
      };
    });
    await page.waitForTimeout(300);
    const done = await page.evaluate(() => window.__fb.submits.map((s) => s.done));
    raw.submits.forEach((s, i) => (s.done = done[i] ?? s.done));
    const after = await counters();
    return { raw, summary: summarizeProbe(raw, before, after) };
  };
  const capture = async (name) => {
    const doc = await page.evaluate((label) => window.testGpuCaptureFull(label), name);
    await fs.writeFile(resolve(output, `capture-${name}.json`), JSON.stringify(doc));
    return analyzeCapture(doc);
  };
  const phase = async (name, run) => {
    log("phase", name);
    const value = await run();
    result.phases[name] = value;
    await fs.writeFile(resolve(output, "summary.json"), JSON.stringify(result, null, 1));
  };

  result.load = { firstFrameSeconds: (Date.now() - loadStart) / 1000, ...(await settle("load", 300000)) };
  result.load.totalSeconds = (Date.now() - loadStart) / 1000;
  log("loaded", JSON.stringify(result.load));
  await page.waitForTimeout(2000);

  await phase("static-overview", async () => {
    const probe = await probeWindow(PROBE_MS);
    return { ...probe.summary, gpu: await capture("static-overview") };
  });
  await phase("turn", async () => {
    await startInput("drag");
    await page.waitForTimeout(1500);
    const probe = await probeWindow(PROBE_MS);
    const gpu = await capture("turn");
    await stopInput();
    return { ...probe.summary, gpu };
  });
  await settle("after turn", 30000);
  await phase("walk", async () => {
    await startInput("walk");
    await page.waitForTimeout(1500);
    const probe = await probeWindow(PROBE_MS);
    const gpu = await capture("walk");
    await stopInput();
    return { ...probe.summary, gpu };
  });
  await page.evaluate(() => window.__zorah.viewpoint("overview"));
  await settle("back to overview", 60000);
  await phase("walk-3-in-flight", async () => {
    const previous = await page.evaluate(() => {
      const r = window.__fbHost.renderer();
      const old = r.frameAdmissionProfile;
      r.frameAdmissionProfile = "throughput";
      return old;
    });
    await startInput("walk");
    await page.waitForTimeout(1500);
    const probe = await probeWindow(PROBE_MS);
    await stopInput();
    await page.evaluate((old) => (window.__fbHost.renderer().frameAdmissionProfile = old), previous);
    return { ...probe.summary, admission: "throughput (3)", restored: previous };
  });
  await page.evaluate(() => window.__zorah.viewpoint("overview"));
  await settle("back to overview", 60000);
  await phase("cut-to-detail", async () => {
    await page.evaluate(() => window.__zorah.viewpoint("detail"));
    const probe = await probeWindow(PROBE_MS + 2000);
    return probe.summary;
  });
  await phase("static-detail", async () => {
    const settled = await settle("detail", 90000);
    const probe = await probeWindow(PROBE_MS);
    return { settled, ...probe.summary, gpu: await capture("static-detail") };
  });
  result.totalSeconds = (Date.now() - loadStart) / 1000;
  await fs.writeFile(resolve(output, "summary.json"), JSON.stringify(result, null, 1));
  await fs.writeFile(resolve(output, "report.md"), report(result));
  console.log(report(result));
} finally {
  await browser.close?.();
}

function quantile(values, q) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  return sorted.length
    ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] * 100) / 100
    : null;
}

function summarizeProbe(raw, before, after) {
  const seconds = (raw.end - raw.start) / 1000;
  const submits = raw.submits;
  const intervals = submits.slice(1).map((s, i) => s.at - submits[i].at);
  const done = submits.map((s) => s.done).filter((v) => v !== null);
  const doneIntervals = done.slice(1).map((v, i) => v - done[i]);
  const latency = submits.filter((s) => s.done !== null).map((s) => s.done - s.at);
  const rafIntervals = raw.rafs.slice(1).map((v, i) => v - raw.rafs[i]);
  const submitted = raw.renders.filter((r) => r.submitted);
  const deferred = raw.renders.filter((r) => !r.submitted);
  const reasons = {};
  for (const r of deferred) reasons[r.deferral ?? "unknown"] = (reasons[r.deferral ?? "unknown"] ?? 0) + 1;
  const renderMs = raw.renders.reduce((sum, r) => sum + r.ms, 0);
  const longMs = raw.longTasks.reduce((sum, t) => sum + t.ms, 0);
  const delta = (key) => (after[key] ?? 0) - (before[key] ?? 0);
  return {
    seconds: Math.round(seconds * 10) / 10,
    fps: Math.round((submits.length / seconds) * 10) / 10,
    frameIntervalMs: {
      p50: quantile(intervals, 0.5),
      p90: quantile(intervals, 0.9),
      p99: quantile(intervals, 0.99),
      max: quantile(intervals, 1),
    },
    over16_7: intervals.filter((v) => v > 16.7 * 1.2).length,
    over33: intervals.filter((v) => v > 33.4).length,
    gpuCompletionIntervalMs: { p50: quantile(doneIntervals, 0.5), p90: quantile(doneIntervals, 0.9) },
    submitToGpuDoneMs: { p50: quantile(latency, 0.5), p90: quantile(latency, 0.9) },
    rafIntervalMs: {
      p50: quantile(rafIntervals, 0.5),
      p90: quantile(rafIntervals, 0.9),
      max: quantile(rafIntervals, 1),
    },
    renderCpuMs: {
      p50: quantile(
        submitted.map((r) => r.ms),
        0.5,
      ),
      p95: quantile(
        submitted.map((r) => r.ms),
        0.95,
      ),
      max: quantile(
        submitted.map((r) => r.ms),
        1,
      ),
    },
    renderCalls: raw.renders.length,
    nonSubmittingCalls: deferred.length,
    deferralReasons: reasons,
    mainThread: {
      renderBusyPct: Math.round((renderMs / (seconds * 1000)) * 1000) / 10,
      longTasks: raw.longTasks.length,
      longTaskMs: Math.round(longMs),
      longestTaskMs: Math.round(Math.max(0, ...raw.longTasks.map((t) => t.ms))),
    },
    queueWrites: {
      perFrame: submits.length ? Math.round(raw.writes / submits.length) : null,
      MiB: Math.round((raw.writeBytes / 2 ** 20) * 10) / 10,
    },
    streaming: {
      uploadedMiB: Math.round((delta("uploadedBytes") / 2 ** 20) * 10) / 10,
      residentPagesDelta: delta("resident"),
      admissionDeferrals: after.admissionDeferrals === null ? null : delta("admissionDeferrals"),
      uploadBudgetExhausted: delta("uploadBudgetExhausted"),
      pendingAtEnd: after.pending,
      stagedRangesDelta:
        after.preparation?.geometryStagedRanges == null
          ? null
          : after.preparation.geometryStagedRanges - (before.preparation?.geometryStagedRanges ?? 0),
      httpRangesDelta:
        after.preparation?.geometryHttpRanges == null
          ? null
          : after.preparation.geometryHttpRanges - (before.preparation?.geometryHttpRanges ?? 0),
      creditWaitingAtEnd: after.preparation?.creditWaiting ?? null,
      rangeIo: after.rangeIo,
    },
  };
}

function report(result) {
  const lines = [
    "# Zorah 运行时帧预算",
    "",
    `origin ${result.origin}${result.assets ? `，资产 ${result.assets}` : ""}；探针窗口 ${result.probeMs / 1000} s；总耗时 ${result.totalSeconds?.toFixed?.(0)} s。`,
    "",
  ];
  lines.push(
    `加载：首帧 ${result.load?.firstFrameSeconds?.toFixed(1)} s，收敛 ${result.load?.settled ? "是" : "否"}，共 ${result.load?.totalSeconds?.toFixed(1)} s。`,
    "",
  );
  lines.push(
    "| 阶段 | FPS | 帧间隔 p50/p90/p99 | >33ms | GPU 完成间隔 p50 | GPU span p50 | render() CPU p50/p95 | 不出帧 render() | 上传 MiB |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const [name, p] of Object.entries(result.phases)) {
    const i = p.frameIntervalMs ?? {};
    lines.push(
      `| ${name} | ${p.fps} | ${i.p50}/${i.p90}/${i.p99} | ${p.over33} | ${p.gpuCompletionIntervalMs?.p50} | ${p.gpu?.gpuSpanP50 ?? "—"} | ${p.renderCpuMs?.p50}/${p.renderCpuMs?.p95} | ${p.nonSubmittingCalls} ${JSON.stringify(p.deferralReasons)} | ${p.streaming?.uploadedMiB} |`,
    );
  }
  for (const [name, p] of Object.entries(result.phases)) {
    if (!p.gpu) continue;
    lines.push(
      "",
      `## ${name}：GPU / CPU scope（全 scope 采集，ms/帧）`,
      "",
      `GPU span p50 ${p.gpu.gpuSpanP50}，命名 scope 合计 ${p.gpu.namedGpuMean}，未归属 ${p.gpu.unattributedGpuMean}；采集期间帧间隔 p50 ${p.gpu.cadence.issueIntervalP50}、GPU 完成间隔 p50 ${p.gpu.cadence.completionIntervalP50}。`,
      "",
    );
    lines.push(
      "| id | 域 | scope | p50 | p90 | 调用/帧 | 近空调用 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const row of p.gpu.rows.filter((r) => r.mean >= 0.03 && r.id !== 227)) {
      lines.push(
        `| ${row.id} | ${row.domain} | ${row.name} | ${row.p50} | ${row.p90} | ${row.calls} | ${row.small} |`,
      );
    }
  }
  return lines.join("\n") + "\n";
}
