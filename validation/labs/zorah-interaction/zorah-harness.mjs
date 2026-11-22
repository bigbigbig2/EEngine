// Shared harness for Zorah runtime measurements (frame-budget.mjs, motion-attribution.mjs).
//
// One headed Chrome, one load of the example. Provides:
// - probeWindow(ms): every render() (CPU, submitted or why not), every queue.submit (GPU
//   completion time, command buffers), rAF intervals, writeBuffer traffic, main-thread long
//   tasks, renderer frame count, streaming and cooked preparation counters;
// - capture(name): one all-scope GPU timestamp capture (separate from probe windows, since
//   timestamps themselves cost GPU time);
// - setPath(name): a scripted, time-based camera path ("walk", "turn") that replaces keyboard
//   and mouse input, so motion phases are comparable across runs and versions (review 10.16 T5);
// - freeze(mode): "none" | "no-upload" (pages are read but never staged) | "no-stream" (no new
//   reads and no staging) by patching the live GeometryPageSchedulerV1 prototype (T1).
// Read-only for engine state except while a freeze is active; restored by freeze("none").
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { analyzeCapture } from "./frame-budget-analyze.mjs";

const ts = createRequire(new URL("../../../engine/package.json", import.meta.url))("typescript");

export const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

export function quantile(values, q) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  return sorted.length
    ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] * 100) / 100
    : null;
}

export async function openZorah({ origin, assets, output }) {
  const engineFs = "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/";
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
  const page = browser.page;
  page.setDefaultTimeout(240000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.addInitScript(() => {
    // Module lookups below search resource timing; the default buffer holds only 250 entries.
    performance.setResourceTimingBufferSize(1000000);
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
    GPUQueue.prototype.submit = function (buffers) {
      const out = submit.apply(this, arguments);
      if (probe.active) {
        const record = { at: performance.now(), done: null, buffers: buffers?.length ?? 0 };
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
        "\nwindow.__fbHost = { renderer: () => renderer, camera, orbit, fly, install() { if (renderer) installZorahPerformanceObserver(renderer); return !!renderer; } };\n",
    });
  });
  const query = assets ? `?assets=${encodeURIComponent(assets)}` : "";
  const loadStart = Date.now();
  await page.goto(origin + "/integrated/zorah-virtual-geometry/index.html" + query);
  await page.waitForFunction(
    () => window.__zorah?.report().frame > 2 && window.__fbHost?.install(),
    undefined,
    {
      timeout: 240000,
    },
  );
  const firstFrameSeconds = (Date.now() - loadStart) / 1000;

  // render() wrapper and the scripted camera path.
  await page.evaluate(() => {
    const probe = window.__fb;
    probe.renders = [];
    const host = window.__fbHost;
    const renderer = host.renderer();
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
    // Time-based paths from the overview viewpoint; identical on every run.
    const path = (window.__fbPath = { name: null, t0: 0, applied: 0 });
    const from = [46, 6.45, 0.32];
    const to = [38, 5.8, 0.53];
    const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    const yaw0 = Math.atan2(d[2], d[0]);
    const pitch = Math.asin(d[1] / Math.hypot(d[0], d[1], d[2]));
    const degrees = Math.PI / 180;
    const apply = () => {
      if (!path.name) return false;
      const t = (performance.now() - path.t0) / 1000;
      let p = from;
      let yaw = yaw0;
      if (path.name === "turn") {
        // ±50° yaw sweep, 6 s period: peak about 52°/s.
        yaw = yaw0 + 50 * degrees * Math.sin((2 * Math.PI * t) / 6);
      } else if (path.name === "walk") {
        // 24 m out and back along the view direction, 14 s period (peak about 5.4 m/s),
        // with a ±25° look sweep, 5 s period.
        const s = ((1 - Math.cos((2 * Math.PI * t) / 14)) / 2) * 24;
        p = [from[0] + Math.cos(yaw0) * s, from[1], from[2] + Math.sin(yaw0) * s];
        yaw = yaw0 + 25 * degrees * Math.sin((2 * Math.PI * t) / 5);
      }
      const c = Math.cos(pitch);
      host.camera.position.set(p[0], p[1], p[2]);
      host.camera.lookAt({
        x: p[0] + Math.cos(yaw) * c,
        y: p[1] + Math.sin(pitch),
        z: p[2] + Math.sin(yaw) * c,
      });
      path.applied++;
      return true;
    };
    for (const control of [host.orbit, host.fly]) {
      const update = control.update.bind(control);
      control.update = (delta) => (apply() ? true : update(delta));
    }
  });

  const counters = () =>
    page.evaluate(async (engine) => {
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
          const e = (await import(url)).cookedAssetPreparation().evidence();
          preparation = {
            geometryStagedRanges: e.geometryStagedRanges ?? null,
            geometryHttpRanges: e.geometryHttpRanges ?? null,
            creditWaiting: e.credit?.waiting ?? null,
          };
        }
        const transport = loaded("/src/assets/RangeIoTransport.ts");
        if (transport) rangeIo = (await import(transport)).RangeIoTransport.shared()?.evidence() ?? null;
      } catch (error) {
        preparation = { error: String(error) };
      }
      return {
        frame: window.__fbHost.renderer().frame_count,
        refinement: r.refinement?.phase,
        pending: q.pending ?? 0,
        staged: q.staged ?? 0,
        pendingModels: r.publication?.worlds?.[0]?.pendingModels ?? 0,
        uploadedBytes: q.uploadedBytes ?? 0,
        resident: q.resident ?? 0,
        admissionDeferrals: q.admissionDeferrals ?? null,
        movingUploadCapped: q.movingUploadCapped ?? null,
        packetOverflowFrames: r.streaming?.packetOverflow?.frames ?? null,
        residency: (() => {
          const products = r.streaming?.products ?? [];
          if (!products.length) return null;
          const sum = (key) => products.reduce((total, p) => total + (p[key] ?? 0), 0);
          return {
            residentPages: sum("residentPages"),
            residentBytes: sum("residentBytes"),
            capacityBytes: sum("profileCapacityBytes"),
            globalLimitBytes: products[0].globalCapacityLimitBytes ?? null,
            evictedPages: sum("evictedPages"),
            reloads: sum("reloads"),
            shortTermRerequests: sum("shortTermRerequests"),
            thrashBytes: sum("thrashBytes"),
            lifetimeFrames: products[0].averagePageLifetimeFrames ?? null,
            allocationFailure: products[0].allocationFailure ?? null,
          };
        })(),
        packetDroppedTriangles: r.streaming?.packetOverflow?.droppedTriangles ?? null,
        traversalDropped: r.streaming?.packetOverflow?.traversalDropped ?? null,
        traversalPeakWave: r.streaming?.packetOverflow?.peakWave ?? null,
        uploadBudgetExhausted: q.uploadBudgetExhausted ?? 0,
        preparation,
        rangeIo: rangeIo && {
          requests: rangeIo.requests,
          staged: rangeIo.staged,
          inFlight: rangeIo.inFlight,
        },
      };
    }, engineFs);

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

  const probeWindow = async (ms) => {
    const before = await counters();
    await page.evaluate(() => {
      Object.assign(window.__fb, {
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
    await page.waitForTimeout(400);
    const done = await page.evaluate(() => window.__fb.submits.map((s) => s.done));
    raw.submits.forEach((s, i) => (s.done = done[i] ?? s.done));
    const after = await counters();
    return summarizeProbe(raw, before, after);
  };

  const capture = async (name) => {
    const doc = await page.evaluate((label) => window.testGpuCaptureFull(label), name);
    await fs.writeFile(resolve(output, `capture-${name}.json`), JSON.stringify(doc));
    return analyzeCapture(doc);
  };

  const setPath = (name) =>
    page.evaluate((value) => {
      const path = window.__fbPath;
      path.name = value;
      path.t0 = performance.now();
      path.applied = 0;
    }, name);

  const freeze = (mode) =>
    page.evaluate(
      async ({ value, engine }) => {
        const url =
          performance
            .getEntriesByType("resource")
            .map((entry) => entry.name)
            .find((name) => name.includes("/src/gpu/GeometryPageScheduler.ts")) ??
          engine + "src/gpu/GeometryPageScheduler.ts";
        const proto = (await import(url)).GeometryPageSchedulerV1.prototype;
        const original = (window.__fbFreeze ??= { pump: proto.pump, drain: proto.drainStageBudget });
        proto.pump = value === "no-stream" ? function () {} : original.pump;
        proto.drainStageBudget = value === "no-stream" || value === "no-upload" ? () => 0 : original.drain;
        return value;
      },
      { value: mode, engine: engineFs },
    );

  const viewpoint = (name) => page.evaluate((value) => window.__zorah.viewpoint(value), name);
  const setAdmission = (profile) =>
    page.evaluate((value) => {
      const renderer = window.__fbHost.renderer();
      const previous = renderer.frameAdmissionProfile;
      renderer.frameAdmissionProfile = value;
      return previous;
    }, profile);

  return {
    browser,
    page,
    loadStart,
    firstFrameSeconds,
    counters,
    settle,
    probeWindow,
    capture,
    setPath,
    freeze,
    viewpoint,
    setAdmission,
    close: () => browser.close?.(),
  };
}

export function summarizeProbe(raw, before, after) {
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
  const frames = delta("frame");
  return {
    seconds: Math.round(seconds * 10) / 10,
    fps: Math.round((frames / seconds) * 10) / 10,
    frames,
    submits: submits.length,
    commandBuffersPerSubmit: quantile(
      submits.map((s) => s.buffers),
      0.5,
    ),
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
      perFrame: frames ? Math.round(raw.writes / frames) : null,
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
      movingUploadCapped: after.movingUploadCapped === null ? null : delta("movingUploadCapped"),
      packetOverflowFrames: after.packetOverflowFrames === null ? null : delta("packetOverflowFrames"),
      residency:
        after.residency && before.residency
          ? {
              residentPagesAtEnd: after.residency.residentPages,
              residentMiBAtEnd: Math.round(after.residency.residentBytes / 1048576),
              capacityMiB: Math.round(after.residency.capacityBytes / 1048576),
              globalLimitMiB:
                after.residency.globalLimitBytes === null ? null : Math.round(after.residency.globalLimitBytes / 1048576),
              evictedPages: after.residency.evictedPages - before.residency.evictedPages,
              reloads: after.residency.reloads - before.residency.reloads,
              shortTermRerequests: after.residency.shortTermRerequests - before.residency.shortTermRerequests,
              thrashMiB: Math.round(((after.residency.thrashBytes - before.residency.thrashBytes) / 1048576) * 10) / 10,
              lifetimeFrames: Math.round(after.residency.lifetimeFrames ?? 0),
              allocationFailure: after.residency.allocationFailure,
            }
          : null,
      packetDroppedTriangles: after.packetDroppedTriangles === null ? null : delta("packetDroppedTriangles"),
      traversalDropped: after.traversalDropped === null ? null : delta("traversalDropped"),
      traversalPeakWave: after.traversalPeakWave,
      rangeIo: after.rangeIo,
    },
  };
}
