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
const STARTUP_ONLY = process.argv.includes("--startup-only");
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
  let drainedAt = null;
  while (Date.now() < deadline) {
    const sample = await page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      const sc = b?.scene;
      if (!r || !sc) return null;
      const init = typeof r.initializationEvidence === "function" ? r.initializationEvidence(sc) : null;
      if (!init) return null;
      const pipes = init.pipelines ?? null;
      const fullMat = init.firstFullMaterialCompletedAtMs != null;
      const fullOpt = init.firstFullOpticalCompletedAtMs != null;
      const opticalUnverified = init.lastOpticalReceipt?.reasons?.includes("current optical producer/consumer qualification unavailable") === true;
      const queueIdle = pipes ? pipes.queued === 0 && pipes.active === 0 : true;
      const nav = performance.getEntriesByType("navigation")[0];
      return {
        nowMs: performance.now(),
        frameCount: Number(r.frame_count ?? 0),
        renderScale: r.internal_resolution_scale,
        domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : null,
        fullMat,
        fullOpt,
        opticalUnverified,
        queueIdle,
        init
      };
    });
    if (sample && sample.fullMat && (sample.fullOpt || sample.opticalUnverified) && sample.queueIdle) {
      drainedAt ??= Date.now();
      // Observe startup drainage even when actual optical qualification is unavailable.
      // Do not hang waiting for a timestamp that the current producer cannot certify.
      if (Date.now() - drainedAt >= 400) {
        ready = sample;
        break;
      }
    } else {
      drainedAt = null;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) throw new Error(`Timed out waiting for material + optical qualification status + background drain on ${url}`);
  const navWallHostMs = performance.now() - navStartHostMs;
  return { ...ready, navWallHostMs };
}

async function measureSteadyStateZeroWrap(page, { waitFrames = 80, checkFrames = 20 } = {}) {
  return page.evaluate(
    ({ waitFrames, checkFrames }) =>
      new Promise((resolve) => {
        const b = globalThis.__EENGINE_ECP__;
        const r = b?.renderer;
        if (!r || typeof r.pipelinePreparationEvidence !== "function") {
          resolve(null);
          return;
        }
        const startFrame = Number(r.frame_count ?? 0);
        let phase = "wait";
        let wrapsBefore = 0;
        let framesBefore = 0;
        const deadline = performance.now() + 30000;
        const tick = () => {
          const fc = Number(r.frame_count ?? 0);
          const ev = r.pipelinePreparationEvidence();
          if (phase === "wait") {
            if (!ev.firstUseObservationActive || fc >= startFrame + waitFrames || performance.now() > deadline) {
              phase = "check";
              wrapsBefore = ev.encoderWrapCount ?? 0;
              framesBefore = fc;
            }
          } else if (fc >= framesBefore + checkFrames || performance.now() > deadline) {
            resolve({
              framesWaited: framesBefore - startFrame,
              framesChecked: fc - framesBefore,
              firstUseObservationActive: Boolean(ev.firstUseObservationActive),
              wrapsBefore,
              wrapsAfter: ev.encoderWrapCount ?? 0,
              steadyStateWrapDelta: (ev.encoderWrapCount ?? 0) - wrapsBefore,
              firstUseObservedCount: ev.firstUseObservedCount ?? 0,
              unobservedBoundCount: ev.unobservedBoundCount ?? ev.unusedCompletedCount ?? null,
              firstNonEmptySubmittedCount: ev.firstNonEmptySubmittedCount ?? null,
              unresolvedNonEmptyWorkCount: ev.unresolvedNonEmptyWorkCount ?? null
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { waitFrames, checkFrames }
  );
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
  const rawComps = [...(init.pipelines?.compilations ?? [])];
  const comps = [...rawComps].sort((a, b) => b.durationMs - a.durationMs);
  const byOwner = new Map();
  let nullPhaseCount = 0;
  let unknownCallerCount = 0;
  let genericLabelCount = 0;
  for (const c of comps) {
    if (!c.phase) nullPhaseCount++;
    if (!c.caller || c.caller === "unknown") unknownCallerCount++;
    if (c.label === "pipeline") genericLabelCount++;
    const owner = String(c.caller ?? c.label ?? "unknown").split(/[/:(.]/)[0].trim();
    const cur = byOwner.get(owner) ?? { owner, count: 0, serviceTimeSumMs: 0, maxMs: 0, firstUseObserved: 0 };
    cur.count++;
    cur.serviceTimeSumMs += c.durationMs;
    cur.maxMs = Math.max(cur.maxMs, c.durationMs);
    if (c.firstUseAt != null) cur.firstUseObserved++;
    byOwner.set(owner, cur);
  }
  const ownerSummary = [...byOwner.values()]
    .map((e) => ({
      ...e,
      serviceTimeSumMs: Number(e.serviceTimeSumMs.toFixed(1)),
      maxMs: Number(e.maxMs.toFixed(1))
    }))
    .sort((a, b) => b.serviceTimeSumMs - a.serviceTimeSumMs);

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
  const r = (v) => (v != null && Number.isFinite(v) ? Number(v.toFixed(2)) : null);
  const p = init.pipelines ?? null;

  return {
    navWallHostMs: r(startupRaw.navWallHostMs),
    domContentLoadedMs: r(startupRaw.domContentLoadedMs),
    initializeStartedAtMs: r(init.initializeStartedAtMs),
    initializeReadyAtMs: r(init.initializeReadyAtMs),
    initializeDurationMs: r(initDur),
    setupAndBakeGapMs: r(setupGapMs),
    publicationBuildMs: r(init.publicationBuildMs),
    textureProductsMs: r(init.textureProductsMs),
    nativeMaterialsMs: r(init.nativeMaterialsMs),
    firstPrepareStartedAtMs: r(init.firstPrepareStartedAtMs),
    firstPrepareReadyAtMs: r(init.firstPrepareReadyAtMs),
    pipelinePrepareWallMs: r(pipelinePrepWallMs),
    firstGraphLowerMs: r(init.firstGraphLowerMs),
    firstEncodeMs: r(init.firstEncodeMs),
    firstSubmitMs: r(init.firstSubmitMs),
    firstSubmittedAtMs: r(init.firstSubmittedAtMs),
    firstCompletedAtMs: r(init.firstCompletedAtMs),
    firstFullMaterialCompletedAtMs: r(init.firstFullMaterialCompletedAtMs),
    firstFullOpticalCompletedAtMs: r(init.firstFullOpticalCompletedAtMs),
    backgroundDrainCompletedAtMs: r(init.backgroundDrainCompletedAtMs ?? p?.backgroundDrainCompletedAtMs),
    pipelinesMeta: p
      ? {
          totalEnqueued: p.totalEnqueued ?? comps.length,
          completed: p.completed,
          failed: p.failed,
          cancelled: p.cancelled ?? 0,
          queued: p.queued,
          active: p.active,
          concurrency: p.concurrency,
          recordedCount: comps.length,
          truncated: (p.totalEnqueued ?? comps.length) !== comps.length,
          activeWallUnionMs: r(p.activeWallUnionMs),
          enqueuedWallSpanMs: r(p.enqueuedWallSpanMs),
          serviceTimeSumMs: r(p.serviceTimeSumMs ?? p.compileMs),
          queueWaitSumMs: r(p.queueWaitSumMs ?? p.queueMs),
          firstUseObservedCount: p.firstUseObservedCount ?? 0,
          unobservedBoundCount: p.unobservedBoundCount ?? p.unusedCompletedCount ?? null,
          firstNonEmptySubmittedCount: p.firstNonEmptySubmittedCount ?? null,
          unresolvedNonEmptyWorkCount: p.unresolvedNonEmptyWorkCount ?? null,
          firstUseObservationActive: Boolean(p.firstUseObservationActive),
          encoderWrapCount: p.encoderWrapCount ?? 0,
          nullPhaseCount,
          unknownCallerCount,
          genericLabelCount
        }
      : null,
    dag: p?.dag ?? null,
    byPhase: p?.byPhase ?? null,
    top25SlowestPsos: comps.slice(0, 25).map((c) => ({
      jobId: c.jobId,
      label: c.label,
      caller: c.caller,
      phase: c.phase,
      priority: c.priority,
      logicalDependenciesCount: c.dependencies?.length ?? 0,
      observedWaits: c.waitedOn ?? null,
      durationMs: r(c.durationMs),
      queueWaitMs: r(c.queueWaitMs),
      enqueuedAt: r(c.enqueuedAt ?? c.queuedAt),
      startedAt: r(c.startedAt),
      finishedAt: r(c.finishedAt),
      firstUseAt: r(c.firstUseAt),
      firstUseFrame: c.firstUseFrame ?? null,
      firstUseLagMs: r(c.firstUseLagMs),
      firstBoundAt: r(c.firstBoundAt ?? c.firstUseAt),
      firstNonEmptyEncodedAt: r(c.firstNonEmptyEncodedAt),
      firstNonEmptyWorkAt: r(c.firstNonEmptyWorkAt),
      firstNonEmptySubmittedAt: r(c.firstNonEmptySubmittedAt),
      firstNonEmptyGpuCompletedAt: r(c.firstNonEmptyGpuCompletedAt),
      firstNonEmptyGpuCompletionError: c.firstNonEmptyGpuCompletionError ?? null,
      firstIndirectEncodedAt: r(c.firstIndirectEncodedAt),
      firstIndirectSubmittedAt: r(c.firstIndirectSubmittedAt)
    })),
    psoByOwner: ownerSummary.slice(0, 25)
  };
}

async function main() {
  const releaseLock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "profile-s0", waitMs: 0 });
  let session067 = null;
  let session100 = null;
  try {
    // 1. Fresh Chrome cold-start + 0.67x GPU timestamp capture + live pacing/toggles
    log("session-067-open");
    session067 = await openSession({ viewport: VIEWPORT, headed: false });
    const net067 = {
      requests: 0,
      range206: 0,
      totalBytes: 0,
      cookedRequests: 0,
      cookedBytes: 0,
      failedStatus: []
    };
    session067.page.on("response", (res) => {
      try {
        const url = res.url();
        const status = res.status();
        const headers = res.headers();
        const cl = Number(headers["content-length"] ?? 0);
        const bytes = Number.isFinite(cl) && cl > 0 ? cl : 0;
        net067.requests++;
        if (status === 206) net067.range206++;
        if (status >= 400) net067.failedStatus.push({ url, status });
        net067.totalBytes += bytes;
        if (
          url.includes("/cooked/") ||
          url.endsWith(".oepack") ||
          url.endsWith(".oelc") ||
          url.endsWith(".bin")
        ) {
          net067.cookedRequests++;
          net067.cookedBytes += bytes;
        }
      } catch {}
    });
    const url067 = `${session067.origin}/modules/hello-standard/index.html?ecp=1`;
    log("cold-start-067-begin", { url: url067 });
    const startup067 = await waitFirstFrameAndStartupEvidence(session067.page, url067);
    const startupSummary = summarizeStartup(startup067);
    const l2Audit067 = await session067.page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      const sc = b?.scene;
      if (!r || !sc) return null;
      const init = typeof r.initializationEvidence === "function" ? r.initializationEvidence(sc) : null;
      const comps = init?.pipelines?.compilations ?? [];
      const bakerJobs = comps.filter((c) => /ProceduralMaterialBaker|procedural.*bake/i.test(c.label ?? "")).length;
      const transcoderJobs = comps.filter((c) => /ImageTextureTranscoder|bc7/i.test(c.label ?? "")).length;
      const mem = typeof r.memoryEvidence === "function" ? r.memoryEvidence() : null;
      const sub = typeof r.frameSubmissionEvidence === "function" ? r.frameSubmissionEvidence() : null;
      const resEntries = performance.getEntriesByType("resource");
      let perfTransferBytes = 0;
      let perfEncodedBytes = 0;
      for (const e of resEntries) {
        perfTransferBytes += Number(e.transferSize ?? 0);
        perfEncodedBytes += Number(e.encodedBodySize ?? 0);
      }
      return {
        bakerJobs,
        transcoderJobs,
        frameCount: Number(r.frame_count ?? 0),
        frameSubmission: sub,
        stagingOwnerBytes: mem?.owners?.GPUStagingBufferAllocator ?? null,
        totalAllocatedBytes: mem?.allocatedBytes ?? null,
        retiringBytes: mem?.retiringBytes ?? null,
        peakAccountedBytes: mem?.accounting?.peakBytes ?? null,
        perfResourceCount: resEntries.length,
        perfTransferBytes,
        perfEncodedBytes
      };
    });
    const networkAtColdReady = { ...net067, failedStatus: [...net067.failedStatus] };
    log("cold-start-067-done", {
      navWallHostMs: startupSummary.navWallHostMs,
      firstCompletedAtMs: startupSummary.firstCompletedAtMs,
      firstFullMaterialCompletedAtMs: startupSummary.firstFullMaterialCompletedAtMs,
      firstFullOpticalCompletedAtMs: startupSummary.firstFullOpticalCompletedAtMs,
      backgroundDrainCompletedAtMs: startupSummary.backgroundDrainCompletedAtMs,
      totalEnqueued: startupSummary.pipelinesMeta?.totalEnqueued,
      recordedCount: startupSummary.pipelinesMeta?.recordedCount,
      activeWallUnionMs: startupSummary.pipelinesMeta?.activeWallUnionMs,
      serviceTimeSumMs: startupSummary.pipelinesMeta?.serviceTimeSumMs,
      firstUseObservedCount: startupSummary.pipelinesMeta?.firstUseObservedCount,
      dagEdges: startupSummary.dag?.edgeCount,
      dagMaxDepth: startupSummary.dag?.maxDepth,
      dagCriticalPathStatus: startupSummary.dag?.criticalPathStatus ?? "LEGACY_UNOBSERVED",
      dagWaitEdges: startupSummary.dag?.waitEdgeCount ?? null,
      dagKnownCompilePathMs: startupSummary.dag?.protocol === "eengine-compilation-dag-v2" ? startupSummary.dag.criticalPathMs : null
    });

    const steadyStateObserverCheck = await measureSteadyStateZeroWrap(session067.page);
    log("steady-state-observer-check", steadyStateObserverCheck ?? {});

    if (STARTUP_ONLY) {
      const consoleErrors067 = [...session067.consoleErrors];
      await session067.close();
      session067 = null;
      const report = {
        generatedAt: new Date().toISOString(),
        scene: "hello-standard",
        mode: "startup-only",
        viewport: VIEWPORT,
        coldStart067: startupSummary,
        l2Audit067: { ...l2Audit067, networkAtColdReady },
        steadyStateObserverCheck,
        consoleErrors: { scale067: consoleErrors067 }
      };
      mkdirSync(dirname(OUT_PATH), { recursive: true });
      writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
      log("done", { out: OUT_PATH, mode: "startup-only" });
      return;
    }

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
      l2Audit067: { ...l2Audit067, networkAtColdReady },
      steadyStateObserverCheck,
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
