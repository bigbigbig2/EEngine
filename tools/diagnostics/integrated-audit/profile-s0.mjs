#!/usr/bin/env node
/**
 * Stage 0 (S0.3) Real-Hardware GPU Timestamp + Cold-Start Waterfall + Hot-Toggle Profiler for `hello-standard`.
 *
 * Measures (strictly serial GPU, unquantized WebGPU timestamps):
 *   1. Fresh cold-start phase-by-phase breakdown (`initialize`, `setup/bake`, `publication/textures/materials`,
 *      `pipeline prepare`, `first submit/complete`, Top-25 slowest PSO compilations);
 *   2. Exact hardware GPU timestamp per-scope breakdown (`perf.capture`, 48f + 12w) at BOTH `0.67x` (default)
 *      and `1.0x` (`?quality=quality`), 1920x1080 `s0_atrium`, with GPU clock bracketing;
 *   3. Live unpaused rAF frame pacing + hot-toggle stalls (`renderScale`, `heightFog`, `sssr`, `clouds`).
 *
 * Output: `.local/validation/integrated-audit/hello-standard/perf-profile-s0.json`
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { acquireGpuLock } from "../../ecp/gpu-lock.mjs";
import { sampleGpuClocks } from "../lib/gpu-clock.mjs";
import { REPO_ROOT, openSession } from "../browser/session.mjs";

const VIEWPORT = [1920, 1080];
const argVal = (flag) => {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
};
const OUT_PATH = resolve(
  REPO_ROOT,
  argVal("--out") ?? ".local/validation/integrated-audit/hello-standard/perf-profile-s0.json"
);
const SCREENSHOT_PATH = argVal("--screenshot") ? resolve(REPO_ROOT, argVal("--screenshot")) : null;
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));

function pct(arr, q) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((q / 100) * (s.length - 1)))];
}

async function waitFirstFrameAndStartupEvidence(page, url) {
  const navStartHostMs = performance.now();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120000 });
  const deadline = Date.now() + 180000;
  let ready = null;
  while (Date.now() < deadline) {
    ready = await page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      const sc = b?.scene;
      if (!r || !sc) return null;
      const fc = Number(r.frame_count ?? 0);
      const boot = typeof r.sceneUsesBootstrapShading === "function" ? r.sceneUsesBootstrapShading(sc) : false;
      if (fc < 2 || boot) return null;
      const init = typeof r.initializationEvidence === "function" ? r.initializationEvidence(sc) : null;
      const nav = performance.getEntriesByType("navigation")[0];
      return {
        nowMs: performance.now(),
        frameCount: fc,
        renderScale: r.internal_resolution_scale,
        domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : null,
        init
      };
    });
    if (ready) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) throw new Error(`Timed out waiting for first full-material frame on ${url}`);
  const navWallHostMs = performance.now() - navStartHostMs;
  return { ...ready, navWallHostMs };
}

async function captureGpuScopes(page, { frames = 48, warmup = 12 } = {}) {
  const clockBefore = sampleGpuClocks();
  const data = await page.evaluate(
    async ({ frames, warmup }) => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b.renderer;
      const sc = b.scene;
      // Pause external animation / let rAF continue driving frames during perf.capture!
      const res = await b.invoke("perf", "capture", {
        frames,
        warmup,
        includeDocument: true,
        timeoutMs: 120000
      });
      const doc = res?.document;
      const docScopes = doc?.catalogs?.scopes ?? doc?.catalog?.scopes ?? [];
      const cat = new Map(docScopes.map((s) => [s.id, s]));
      const series = new Map();
      const gpuUnionSamples = [];
      const gpuSumSamples = [];
      const cpuFrameSamples = [];
      let submittedComplete = 0;

      for (const fr of doc?.frames ?? []) {
        if (fr.outcome !== "submitted" || fr.finalization !== "complete") continue;
        submittedComplete++;
        if (typeof fr.gpuUnionMs === "number") gpuUnionSamples.push(fr.gpuUnionMs);
        else if (typeof fr.summary?.gpuUnionMs === "number") gpuUnionSamples.push(fr.summary.gpuUnionMs);
        if (typeof fr.cpuFrameMs === "number") cpuFrameSamples.push(fr.cpuFrameMs);
        else if (typeof fr.summary?.cpuFrameMs === "number") cpuFrameSamples.push(fr.summary.cpuFrameMs);

        const perFrame = new Map();
        let frameGpuSum = 0;
        for (const t of fr.timings ?? []) {
          const scMeta = cat.get(t.scopeId);
          if (!scMeta || scMeta.domain !== "gpu" || scMeta.role !== "production") continue;
          if (t.status !== "available" || t.durationMs == null) continue;
          const key = `${scMeta.owner}/${scMeta.name}`;
          perFrame.set(key, {
            owner: scMeta.owner,
            name: scMeta.name,
            ms: (perFrame.get(key)?.ms ?? 0) + t.durationMs
          });
          frameGpuSum += t.durationMs;
        }
        gpuSumSamples.push(frameGpuSum);
        for (const [k, v] of perFrame) {
          if (!series.has(k)) series.set(k, { owner: v.owner, name: v.name, samples: [] });
          series.get(k).samples.push(v.ms);
        }
      }

      const p = (arr, q) => {
        if (!arr.length) return null;
        const s = [...arr].sort((a, b) => a - b);
        return s[Math.min(s.length - 1, Math.floor((q / 100) * (s.length - 1)))];
      };

      const scopes = [...series.values()]
        .map((e) => ({
          owner: e.owner,
          name: e.name,
          samples: e.samples.length,
          meanMs: e.samples.reduce((a, b) => a + b, 0) / e.samples.length,
          p50Ms: p(e.samples, 50),
          p95Ms: p(e.samples, 95),
          p99Ms: p(e.samples, 99)
        }))
        .sort((a, b) => b.p50Ms - a.p50Ms);

      const gpuUnionFromSummary = res?.summary?.gpuUnionMs ?? res?.gpuUnionMs ?? null;
      const vram = typeof r.resourceAccountingSnapshot === "function"
        ? r.resourceAccountingSnapshot()
        : (res?.summary?.vram ?? null);

      const cfg = {
        renderScale: r.internal_resolution_scale,
        internalSize: r.internalSize ?? null,
        outputSize: r.outputSize ?? null,
        sssr: r.screenSpaceReflectionsSettings ?? null,
        gi: r.globalIlluminationSettings ?? null,
        ao: r.ambientOcclusionSettings ?? null,
        vsm: r.vsmSettings ?? null,
        postProcess: sc.postProcess?.snapshot ?? null,
        clouds: sc.physical_environment?.weather?.snapshot?.() ?? null,
        heightFog: sc.volumetrics?.heightFog ?? null
      };

      return {
        submittedComplete,
        rawSummary: res?.summary ?? null,
        gpuUnionFromSummary,
        gpuUnionSamples,
        gpuSumSamples,
        cpuFrameSamples,
        scopes,
        vram,
        cfg
      };
    },
    { frames, warmup }
  );
  const clockAfter = sampleGpuClocks();
  return {
    submittedComplete: data.submittedComplete,
    gpuUnionP50Ms: data.gpuUnionSamples.length ? pct(data.gpuUnionSamples, 50) : (data.rawSummary?.gpuUnionP50Ms ?? data.rawSummary?.gpuProductionUnionP50Ms ?? null),
    gpuUnionP95Ms: data.gpuUnionSamples.length ? pct(data.gpuUnionSamples, 95) : (data.rawSummary?.gpuUnionP95Ms ?? data.rawSummary?.gpuProductionUnionP95Ms ?? null),
    gpuSumP50Ms: pct(data.gpuSumSamples, 50),
    gpuSumP95Ms: pct(data.gpuSumSamples, 95),
    cpuFrameP50Ms: pct(data.cpuFrameSamples, 50),
    rawSummary: data.rawSummary,
    scopeCount: data.scopes.length,
    scopes: data.scopes,
    vram: data.vram,
    cfg: data.cfg,
    clock: { before: clockBefore, after: clockAfter }
  };
}

async function measureLivePacingAndToggles(page) {
  return page.evaluate(async () => {
    const b = globalThis.__EENGINE_ECP__;
    const r = b.renderer;
    const sc = b.scene;
    const measureRaf = (count = 45) =>
      new Promise((resolve) => {
        const dts = [];
        let last = performance.now();
        let n = 0;
        const step = (now) => {
          dts.push(now - last);
          last = now;
          n++;
          if (n >= count) resolve(dts.slice(2));
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });

    const dts = await measureRaf(45);
    const sorted = [...dts].sort((a, b) => a - b);
    const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor((q / 100) * (sorted.length - 1)))];

    const measureToggle = async (label, fn) => {
      // Wait for any previous background PSO compile to drain before starting the next toggle probe
      const drainStart = performance.now();
      while (performance.now() - drainStart < 15000) {
        const ev = typeof r.pipelinePreparationEvidence === "function" ? r.pipelinePreparationEvidence() : null;
        if (!ev || (ev.queued === 0 && ev.active === 0)) break;
        await new Promise((res) => requestAnimationFrame(res));
      }
      const startFc = Number(r.frame_count ?? 0);
      const t0 = performance.now();
      let lastRaf = t0;
      let maxRafGapMs = 0;
      let firstTwoFramesAt = null;
      fn();
      await new Promise((resolve) => {
        const check = (now) => {
          const gap = now - lastRaf;
          if (gap > maxRafGapMs) maxRafGapMs = gap;
          lastRaf = now;
          const cur = Number(r.frame_count ?? 0);
          if (firstTwoFramesAt === null && cur >= startFc + 2) {
            firstTwoFramesAt = performance.now();
            resolve();
            return;
          }
          if (performance.now() - t0 > 15000) {
            resolve();
            return;
          }
          requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      });
      await r.device.queue.onSubmittedWorkDone();
      const stallMs = performance.now() - t0;
      const advancedFrames = Number(r.frame_count ?? 0) - startFc;

      // Also track full async convergence (all queued/active PSOs drained + 2 live frames on new state)
      let settledFrames = 0;
      await new Promise((resolve) => {
        const check = (now) => {
          const gap = now - lastRaf;
          if (gap > maxRafGapMs) maxRafGapMs = gap;
          lastRaf = now;
          const ev = typeof r.pipelinePreparationEvidence === "function" ? r.pipelinePreparationEvidence() : null;
          const busy = ev ? ev.queued > 0 || ev.active > 0 : false;
          if (!busy) settledFrames++;
          else settledFrames = 0;
          if (settledFrames >= 2 || performance.now() - t0 > 20000) resolve();
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      });
      const asyncConvergeMs = performance.now() - t0;
      return {
        label,
        stallMs: Number(stallMs.toFixed(1)),
        maxRafGapMs: Number(maxRafGapMs.toFixed(1)),
        asyncConvergeMs: Number(asyncConvergeMs.toFixed(1)),
        advancedFrames
      };
    };

    const toggles = [];
    toggles.push(await measureToggle("renderScale_067_to_100", () => { r.internal_resolution_scale = 1.0; }));
    toggles.push(await measureToggle("renderScale_100_to_067", () => { r.internal_resolution_scale = 0.67; }));
    toggles.push(await measureToggle("heightFog_off", () => { sc.volumetrics.configureHeight({ enabled: false }); }));
    toggles.push(await measureToggle("heightFog_on", () => { sc.volumetrics.configureHeight({ enabled: true }); }));
    toggles.push(await measureToggle("sssr_off", () => { r.setScreenSpaceReflectionsSettings({ enabled: false }); }));
    toggles.push(await measureToggle("sssr_on", () => { r.setScreenSpaceReflectionsSettings({ enabled: true }); }));
    toggles.push(await measureToggle("clouds_on", () => { sc.physical_environment.weather.configure({ enabled: true, coverage: 0.38 }); }));
    toggles.push(await measureToggle("clouds_off", () => { sc.physical_environment.weather.configure({ enabled: false, coverage: 0.38 }); }));

    return {
      pacing: {
        framesMeasured: dts.length,
        p50Ms: Number(pick(50).toFixed(2)),
        p95Ms: Number(pick(95).toFixed(2)),
        p99Ms: Number(pick(99).toFixed(2)),
        maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
        hitchesOver33ms: dts.filter((x) => x > 33.3).length,
        hitchesOver50ms: dts.filter((x) => x > 50).length
      },
      toggles
    };
  });
}

function summarizeStartup(startupRaw) {
  const init = startupRaw.init ?? {};
  const comps = [...(init.pipelines?.compilations ?? [])].sort((a, b) => b.durationMs - a.durationMs);
  const byOwner = new Map();
  for (const c of comps) {
    const owner = String(c.label ?? "unknown").split(/[/:(]/)[0].trim();
    const cur = byOwner.get(owner) ?? { owner, count: 0, sumMs: 0, maxMs: 0 };
    cur.count++;
    cur.sumMs += c.durationMs;
    cur.maxMs = Math.max(cur.maxMs, c.durationMs);
    byOwner.set(owner, cur);
  }
  const ownerSummary = [...byOwner.values()]
    .map((e) => ({ ...e, sumMs: Number(e.sumMs.toFixed(1)), maxMs: Number(e.maxMs.toFixed(1)) }))
    .sort((a, b) => b.sumMs - a.sumMs);

  const initDur =
    init.initializeReadyAtMs != null && init.initializeStartedAtMs != null
      ? init.initializeReadyAtMs - init.initializeStartedAtMs
      : null;
  const setupGapMs =
    init.firstPrepareStartedAtMs != null && init.initializeReadyAtMs != null
      ? init.firstPrepareStartedAtMs - init.initializeReadyAtMs
      : null;
  const pipelinePrepWallMs =
    init.firstPrepareReadyAtMs != null && init.firstPrepareStartedAtMs != null
      ? init.firstPrepareReadyAtMs - init.firstPrepareStartedAtMs
      : null;

  return {
    navWallHostMs: Number(startupRaw.navWallHostMs.toFixed(1)),
    domContentLoadedMs: startupRaw.domContentLoadedMs != null ? Number(startupRaw.domContentLoadedMs.toFixed(1)) : null,
    initializeStartedAtMs: init.initializeStartedAtMs != null ? Number(init.initializeStartedAtMs.toFixed(1)) : null,
    initializeReadyAtMs: init.initializeReadyAtMs != null ? Number(init.initializeReadyAtMs.toFixed(1)) : null,
    initializeDurationMs: initDur != null ? Number(initDur.toFixed(1)) : null,
    setupAndBakeGapMs: setupGapMs != null ? Number(setupGapMs.toFixed(1)) : null,
    publicationBuildMs: init.publicationBuildMs != null ? Number(init.publicationBuildMs.toFixed(1)) : null,
    textureProductsMs: init.textureProductsMs != null ? Number(init.textureProductsMs.toFixed(1)) : null,
    nativeMaterialsMs: init.nativeMaterialsMs != null ? Number(init.nativeMaterialsMs.toFixed(1)) : null,
    firstPrepareStartedAtMs: init.firstPrepareStartedAtMs != null ? Number(init.firstPrepareStartedAtMs.toFixed(1)) : null,
    firstPrepareReadyAtMs: init.firstPrepareReadyAtMs != null ? Number(init.firstPrepareReadyAtMs.toFixed(1)) : null,
    pipelinePrepareWallMs: pipelinePrepWallMs != null ? Number(pipelinePrepWallMs.toFixed(1)) : null,
    firstGraphLowerMs: init.firstGraphLowerMs != null ? Number(init.firstGraphLowerMs.toFixed(1)) : null,
    firstEncodeMs: init.firstEncodeMs != null ? Number(init.firstEncodeMs.toFixed(1)) : null,
    firstSubmitMs: init.firstSubmitMs != null ? Number(init.firstSubmitMs.toFixed(1)) : null,
    firstSubmittedAtMs: init.firstSubmittedAtMs != null ? Number(init.firstSubmittedAtMs.toFixed(1)) : null,
    firstCompletedAtMs: init.firstCompletedAtMs != null ? Number(init.firstCompletedAtMs.toFixed(1)) : null,
    firstFullMaterialCompletedAtMs:
      init.firstFullMaterialCompletedAtMs != null ? Number(init.firstFullMaterialCompletedAtMs.toFixed(1)) : null,
    pipelinesMeta: init.pipelines
      ? {
          completed: init.pipelines.completed,
          failed: init.pipelines.failed,
          concurrency: init.pipelines.concurrency,
          queueMs: Number((init.pipelines.queueMs ?? 0).toFixed(1)),
          compileMs: Number((init.pipelines.compileMs ?? 0).toFixed(1)),
          recordedCount: comps.length
        }
      : null,
    top25SlowestPsos: comps.slice(0, 25).map((c) => ({
      label: c.label,
      durationMs: Number(c.durationMs.toFixed(1)),
      queuedAt: Number(c.queuedAt.toFixed(1)),
      startedAt: Number(c.startedAt.toFixed(1)),
      finishedAt: Number(c.finishedAt.toFixed(1))
    })),
    psoByOwner: ownerSummary.slice(0, 20)
  };
}

async function main() {
  const releaseLock = await acquireGpuLock({ owner: "profile-s0", timeoutMs: 60000 });
  let session067 = null;
  let session100 = null;
  try {
    // 1. Fresh Chrome cold-start + 0.67x GPU timestamp capture + live pacing/toggles
    log("session-067-open");
    session067 = await openSession({ viewport: VIEWPORT, headed: false });
    const url067 = `${session067.origin}/modules/hello-standard/index.html?ecp=1`;
    log("cold-start-067-begin", { url: url067 });
    const startup067 = await waitFirstFrameAndStartupEvidence(session067.page, url067);
    const startupSummary = summarizeStartup(startup067);
    log("cold-start-067-done", {
      navWallHostMs: startupSummary.navWallHostMs,
      firstCompletedAtMs: startupSummary.firstCompletedAtMs,
      setupAndBakeGapMs: startupSummary.setupAndBakeGapMs,
      pipelinePrepareWallMs: startupSummary.pipelinePrepareWallMs,
      psoCount: startupSummary.pipelinesMeta?.completed
    });

    // Wait 1500ms for steady-state GI/SSSR/VSM warmup before hardware timestamp capture
    await new Promise((r) => setTimeout(r, 1500));
    if (SCREENSHOT_PATH) {
      mkdirSync(dirname(SCREENSHOT_PATH), { recursive: true });
      await session067.page.screenshot({ path: SCREENSHOT_PATH });
      log("screenshot-saved", { path: SCREENSHOT_PATH });
    }
    log("gpu-capture-067-begin");
    const gpu067 = await captureGpuScopes(session067.page, { frames: 48, warmup: 12 });
    log("gpu-capture-067-done", {
      gpuUnionP50Ms: gpu067.gpuUnionP50Ms,
      gpuSumP50Ms: gpu067.gpuSumP50Ms,
      scopeCount: gpu067.scopeCount
    });

    log("live-pacing-toggles-begin");
    const d5 = await measureLivePacingAndToggles(session067.page);
    log("live-pacing-toggles-done", { pacingP50: d5.pacing.p50Ms, toggles: d5.toggles });
    const consoleErrors067 = [...session067.consoleErrors];
    await session067.close();
    session067 = null;

    // 2. Fresh Chrome 1.0x GPU timestamp capture for exact 0.67x vs 1.0x Roofline delta
    log("session-100-open");
    session100 = await openSession({ viewport: VIEWPORT, headed: false });
    const url100 = `${session100.origin}/modules/hello-standard/index.html?ecp=1&quality=quality`;
    await waitFirstFrameAndStartupEvidence(session100.page, url100);
    await new Promise((r) => setTimeout(r, 1500));
    log("gpu-capture-100-begin");
    const gpu100 = await captureGpuScopes(session100.page, { frames: 48, warmup: 12 });
    log("gpu-capture-100-done", {
      gpuUnionP50Ms: gpu100.gpuUnionP50Ms,
      gpuSumP50Ms: gpu100.gpuSumP50Ms,
      scopeCount: gpu100.scopeCount
    });
    const consoleErrors100 = [...session100.consoleErrors];
    await session100.close();
    session100 = null;

    const u067 = gpu067.gpuUnionP50Ms ?? gpu067.gpuSumP50Ms;
    const u100 = gpu100.gpuUnionP50Ms ?? gpu100.gpuSumP50Ms;
    const savingsPct = u067 != null && u100 != null && u100 > 0 ? Number((((u100 - u067) / u100) * 100).toFixed(2)) : null;

    const report = {
      generatedAt: new Date().toISOString(),
      scene: "hello-standard",
      viewport: VIEWPORT,
      coldStart067: startupSummary,
      gpu067,
      gpu100,
      scaleSavingsPct: savingsPct,
      d5,
      consoleErrors: { scale067: consoleErrors067, scale100: consoleErrors100 }
    };

    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
    log("done", { out: OUT_PATH, scaleSavingsPct: savingsPct });
  } finally {
    await session067?.close().catch(() => {});
    await session100?.close().catch(() => {});
    if (typeof releaseLock === "function") await releaseLock();
    else if (typeof releaseLock?.release === "function") await releaseLock.release();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
