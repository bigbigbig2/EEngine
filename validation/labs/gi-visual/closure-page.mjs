// Page half of the GI closure session (closure.mjs): GPU pass timing through the
// renderer's own devtools capture while frames are stepped by window.giVisual, and
// reprojected D flicker (engine/tests/oracle/reference/gi-reprojection.mjs).
import { prepareRendererProfile } from "../../../engine/src/devtools/RendererInstrumentation.ts";
import { gpuFrameIntervals } from "../../../engine/src/devtools/FrameQueries.ts";
import { flickerDetail, reprojectedFlicker, viewOf } from "../../../engine/tests/oracle/reference/gi-reprojection.mjs";

function decodeHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
}

async function readD(device, texture) {
  const bytesPerRow = Math.ceil((texture.width * 8) / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const halves = new Uint16Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  const rowHalves = bytesPerRow / 2, n = texture.width * texture.height;
  const color = new Float32Array(n * 3), depth = new Float32Array(n);
  for (let y = 0; y < texture.height; y++) {
    for (let x = 0; x < texture.width; x++) {
      const at = y * rowHalves + x * 4, k = y * texture.width + x;
      depth[k] = decodeHalf(halves[at + 3]);
      for (let c = 0; c < 3; c++) color[k * 3 + c] = decodeHalf(halves[at + c]);
    }
  }
  return { width: texture.width, height: texture.height, color, depth };
}

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return { n: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.5) - 1] ?? null,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null, max: sorted.at(-1) ?? null };
}

/** Summed duration of one scope in a captured frame (same rule as architecture-reconstruction/analyze.mjs). */
function scopeTime(frame, id) {
  const command = frame.timings.find((timing) => timing.scopeId === 227 && timing.status === "available");
  const timings = frame.timings.filter((timing) => timing.scopeId === id);
  if (!command || !timings.length || !timings.every((timing) =>
    timing.status === "available" && timing.clockDomain === command.clockDomain)) {
    return null;
  }
  return timings.reduce((sum, timing) => sum + timing.durationMs, 0);
}

// Real-time walks (closure step 6, W8 P0): pose from wall time t (s), no head bob.
const deg = Math.PI / 180;
const look = (p, yaw, pitch) => [p, [p[0] + Math.cos(yaw) * Math.cos(pitch), p[1] + Math.sin(pitch), p[2] + Math.sin(yaw) * Math.cos(pitch)]];
const triangle = (t, period) => { const x = (t / period) % 1; return x < 0.5 ? 2 * x : 2 - 2 * x; };
export const WALKS = Object.freeze({
  // Ground-floor arcade, 1.4 m/s, view swinging +-30 deg around -30 deg.
  arcade: (t) => look([-8 + 1.4 * (t % 10), 1.6, 3.5], (-30 + 30 * Math.sin((2 * Math.PI * t) / 5)) * deg, 0),
  // Atrium nave at the demo speed (3 m/s), back and forth every 6 s, view swinging +-40 deg.
  atrium: (t) => look([-9 + 18 * triangle(t, 12), 1.7, -0.3],
    ((Math.floor(t / 6) % 2) ? 180 : 0) * deg + 40 * deg * Math.sin((2 * Math.PI * t) / 3), 0.05)
});

export function installClosure() {
  const host = window.rendererDevTools;
  const renderer = host.inspectRenderer();
  const gv = window.giVisual;
  if (!gv) throw new Error("install gi-visual/page.mjs first");
  const screen = () => [...renderer.worldStates.values()].filter((state) => state?.gi)
    .flatMap((state) => [...state.gi.views.values()].map((view) => view.screen)).find(Boolean) ?? null;
  // Camera of the last submitted frame (the example passes it to renderer.render).
  let camera = null;
  const render = renderer.render;
  renderer.render = function (...args) {
    camera = args[1] ?? camera;
    return render.apply(this, args);
  };
  let previous = null, previousView = null;
  const api = {
    reprojectReset() {
      previous = null;
      previousView = null;
    },
    /** Reprojected D flicker of the frame just stepped against the previous call, and
     * its source split (flickerDetail counts of this frame). */
    async reprojectFrame() {
      const current = screen();
      if (!current || !camera) return null;
      const d = await readD(renderer.device, current.diffuse);
      const view = viewOf(camera.viewProjectionMatrix, [camera.position.x, camera.position.y, camera.position.z],
        [camera.forward.x, camera.forward.y, camera.forward.z]);
      const detail = flickerDetail();
      const value = reprojectedFlicker(previous, previousView, d, view, current.width, current.height, 3, detail);
      previous = d;
      previousView = view;
      return { value, detail };
    },
    /** Ray class histogram of the last submitted frame: rays[].w rounded (gi_screen.ts
     * GI_SCREEN_RAY_CLASS); diagnostics readback outside any timed span. */
    async rayHistogram() {
      const current = screen();
      if (!current) return null;
      const count = current.tracedRays;
      const source = current.diagnosticResources.rays;
      const staging = renderer.device.createBuffer({ size: count * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyBufferToBuffer(source, 0, staging, 0, count * 16);
      renderer.device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const f = new Float32Array(staging.getMappedRange().slice(0));
      staging.destroy();
      const names = { 0: "none", 1: "screenRadiance", 4: "worldHit", 5: "environmentMiss", 6: "worldCached", 7: "worldNearest", 8: "worldUnlit" };
      const counts = {};
      for (let i = 0; i < count; i++) {
        const w = f[i * 4 + 3];
        const key = w < 0 ? "pending" : names[Math.round(w)] ?? `class${Math.round(w)}`;
        counts[key] = (counts[key] ?? 0) + 1;
      }
      const fractions = Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, +(v / count).toFixed(4)]));
      return { rays: count, counts, fractions };
    },
    /** GI trace stats of the last submitted frame (world_resolve rays that entered the
     * world trace): totals and 64-bin step/sample histograms. Needs pipelines built with
     * trace stats (walk-timing --trace-stats); all zero otherwise. Diagnostics readback. */
    async traceStats() {
      const current = screen();
      if (!current) return null;
      const { work, traceStatsOffset } = current.diagnosticResources;
      const words = 4 + 2 * 64;
      const staging = renderer.device.createBuffer({ size: words * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyBufferToBuffer(work, traceStatsOffset, staging, 0, words * 4);
      renderer.device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const u = new Uint32Array(staging.getMappedRange().slice(0));
      staging.destroy();
      const rays = u[0];
      const percentile = (offset, q) => {
        let seen = 0;
        for (let bin = 0; bin < 64; bin++) {
          seen += u[offset + bin];
          if (seen >= q * rays) return bin;
        }
        return 63;
      };
      return { rays, meanSteps: rays ? u[1] / rays : 0, meanSamples: rays ? u[2] / rays : 0, meanRestarts: rays ? u[3] / rays : 0,
        p50Steps: percentile(4, 0.5), p95Steps: percentile(4, 0.95), p50Samples: percentile(68, 0.5), p95Samples: percentile(68, 0.95),
        stepHistogram: [...u.subarray(4, 68)], sampleHistogram: [...u.subarray(68, 132)] };
    },
    /** GiRenderer.cost snapshot: frameDispatches is a formula (GiRenderer.ts cost), not measured. */
    cost() {
      const c = gv.giEvidence();
      if (!c) return null;
      const s = c.sdf;
      return { frameDispatches: c.frameDispatches, frameDispatchesSource: "formula (GiRenderer.cost)",
        worldPasses: c.worldPasses, screenPasses: c.screenPasses, capturePasses: c.capturePasses,
        worldBytes: c.worldBytes, screenBytes: c.screenBytes, prepare: c.prepare,
        sdf: s ? { atlasBytes: s.atlasBytes, residentBricks: s.residentBricks, pendingUploadBricks: s.pendingUploadBricks,
          uploadedBricks: s.uploadedBricks, uploadedBytes: s.uploadedBytes, residentMips: s.residentMips, missingMips: s.missingMips,
          productsWithoutSdf: s.productsWithoutSdf, unmappedInstances: s.unmappedInstances, products: s.products, instances: s.instances } : null };
    },
    walkPose(name) {
      const [position, target] = WALKS[name](0);
      gv.pose(position, target, true);
    },
    /** Real-time walk: one render per requestAnimationFrame, the pose from wall time.
     * Produced frames per second, intervals between produced frames, and long frames:
     * intervals above 2.5 vsync periods (vsync = median rAF interval), i.e. frames that
     * stalled three or more vsyncs. Also the GI source directory rebuilds meanwhile. */
    async walk(name, seconds = 10) {
      const path = WALKS[name];
      if (!path) throw new Error(`unknown walk ${name}`);
      const prepare = () => gv.giEvidence()?.prepare ?? null;
      const sdf = () => gv.giEvidence()?.sdf ?? null;
      const before = prepare();
      const sdfBefore = sdf();
      const ticks = [], produced = [];
      let start = null;
      for (;;) {
        const now = await new Promise((resolve) => requestAnimationFrame(resolve));
        start ??= now;
        const t = (now - start) / 1000;
        if (t >= seconds) break;
        const [position, target] = path(t);
        gv.pose(position, target, false);
        const previous = ticks.at(-1);
        if (gv.renderOnce(previous === undefined ? 1 / 60 : Math.min((now - previous) / 1000, 0.1))) produced.push(now);
        ticks.push(now);
      }
      const gaps = (list) => list.slice(1).map((value, i) => value - list[i]);
      const vsync = distribution(gaps(ticks)).p50;
      const frames = gaps(produced);
      const long = frames.filter((gap) => gap > 2.5 * vsync);
      const after = prepare();
      const sdfAfter = sdf();
      const elapsed = (produced.at(-1) - produced[0]) / 1000;
      return { name, seconds, vsyncMs: vsync, produced: produced.length,
        producedFps: elapsed > 0 ? (produced.length - 1) / elapsed : null,
        frameMs: distribution(frames), longFrames: long.length, longPer10s: (long.length * 10) / seconds,
        longMaxMs: long.length ? Math.max(...long) : 0,
        giRebuilds: before && after ? after.rebuilds - before.rebuilds : null,
        giRebuildReasons: before && after ? Object.fromEntries(Object.keys(after.reasons ?? {}).map((k) => [k, after.reasons[k] - (before.reasons?.[k] ?? 0)])) : null,
        giMaxRebuildMs: after?.maxRebuildMs ?? null,
        giFullRebuilds: before && after && Number.isFinite(after.fullRebuilds) ? after.fullRebuilds - before.fullRebuilds : null,
        giComposedRowsSubmitted: before && after && Number.isFinite(after.composedRowsSubmitted) ? after.composedRowsSubmitted - before.composedRowsSubmitted : null,
        // SDF atlas uploads meanwhile (GiSdfWorld.evidence uploadedBytes is cumulative).
        sdfUploadedBytes: sdfBefore && sdfAfter ? sdfAfter.uploadedBytes - sdfBefore.uploadedBytes : null,
        sdfUploadBytesPerFrame: sdfBefore && sdfAfter && produced.length > 1 ? (sdfAfter.uploadedBytes - sdfBefore.uploadedBytes) / produced.length : null,
        sdfPendingUploadBricks: sdfAfter?.pendingUploadBricks ?? null, sdfResidentBricks: sdfAfter?.residentBricks ?? null };
    },
    /** GI world V4 acceptance diagnostics: GPU timestamps while walking a closure walk
     * path, stepped `dt` seconds of path time per frame (no warm-up: bricks entering the
     * clipmap are built inside the window). Per scope p50 / p95 / max, the per-frame
     * command span and CPU time of each step. */
    async walkTiming(name, frames = 128, dt = 1 / 30, timeoutMs = 240000, { coverageEvery = 0 } = {}) {
      const path = WALKS[name];
      if (!path) throw new Error(`unknown walk ${name}`);
      const runtime = renderer.devtools;
      if (frames > runtime.capacities.captureFrameSlots) throw new Error("timing window exceeds capture capacity");
      runtime.startCapture({ profileId: prepareRendererProfile(runtime, {
        mode: "capture", commandSpan: true, timestampEveryAttempts: 1, producerGroups: ["work"], vsmHeaders: false }),
        warmupSuccessfulFrames: 0, limits: { maxFrames: frames, maxBytes: 512 * 1024 * 1024,
          maxSpansPerFrame: runtime.capacities.spansPerFrame, maxMetricSamplesPerFrame: 128,
          maxJobs: runtime.capacities.maxJobs, maxTopologyVersions: runtime.capacities.maxTopologies,
          prepareTimeoutMs: timeoutMs, warmupTimeoutMs: timeoutMs, maxRecordDurationMs: timeoutMs, drainTimeoutMs: 10000 } });
      runtime.capturePrepared();
      const started = performance.now();
      const cpu = [];
      const batches = [];
      // Private owner, read for diagnostics only.
      const residency = renderer.worldStates?.values?.().next?.().value?.gi?.world?.residencyOwner ?? null;
      let step = 0;
      const giSteps = [];
      try {
        while (!["finalized", "partial"].includes(runtime.captureState)) {
          if (performance.now() - started > timeoutMs) throw new Error(`walk timing timeout (${runtime.captureState})`);
          const [position, target] = path(step * dt);
          gv.pose(position, target, false);
          // Renderer frame index of the frame this step submits (the capture frame's rendererFrameIndex):
          // pairs GI on/off frames by walk step, not by capture order.
          const frameIndex = renderer.frame_count;
          const before = performance.now();
          await gv.step(1);
          cpu.push(performance.now() - before);
          {
            // GI state of the step (diagnostics, outside the timed GPU span).
            const e = gv.giEvidence();
            const coverage = coverageEvery > 0 && e && step % coverageEvery === 0 ? (await gv.d())?.supportedFraction ?? null : null;
            giSteps.push({ step, frameIndex, active: e?.worldReady ?? false, snapshot: e?.viewSnapshot ?? null,
              viewSerial: e?.viewSerial ?? null, epoch: e?.worldEpoch ?? null, epochCycles: e?.epochCycles ?? null,
              updates: e?.worldUpdates ?? null, coverage });
          }
          if (residency?.control) {
            // Diagnostics readback (outside the timed GPU span): this frame's batch.
            const staging = renderer.device.createBuffer({ size: 64, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const encoder = renderer.device.createCommandEncoder();
            encoder.copyBufferToBuffer(residency.control, 0, staging, 0, 64);
            renderer.device.queue.submit([encoder.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            const w = new Uint32Array(staging.getMappedRange().slice(0));
            staging.destroy();
            batches.push({ bricks: w[1], scheduled: w[6], references: w[11], densest: w[12], densestLevel: w[13], pending: w[5] });
          }
          step++;
        }
        const document = runtime.captureDocument();
        const intervals = document.frames.map((frame) => gpuFrameIntervals(runtime.catalog, frame));
        const ids = [...new Set(document.frames.flatMap((frame) =>
          frame.timings.filter((timing) => timing.status === "available").map((timing) => timing.scopeId)))];
        const perFrame = Object.fromEntries(ids.map((id) => [id, document.frames.map((frame) => scopeTime(frame, id))]));
        const scopes = Object.fromEntries(ids.map((id) => {
          const d = distribution(perFrame[id]);
          return [id, { p50: d.p50, p95: d.p95, max: d.max }];
        }));
        // Frames whose command span exceeds 1.2 x the median: the scopes above their own median.
        const median = distribution(intervals.map((interval) => interval.commandMs)).p50;
        const spikes = intervals.map((interval, frame) => ({ frame, interval })).filter(({ interval }) => interval.commandMs > 1.2 * median)
          .map(({ frame, interval }) => ({ frame, commandMs: +interval.commandMs.toFixed(2), unionMs: +interval.productionUnionMs.toFixed(2),
            above: ids.map((id) => ({ id, ms: +((perFrame[id][frame] ?? 0) - (scopes[id].p50 ?? 0)).toFixed(2) }))
              .filter((entry) => entry.ms > 0.3).sort((a, b) => b.ms - a.ms).slice(0, 8) }));
        runtime.releaseCapture();
        return { name, dt, steps: step, frames: document.frames.length, spikes, batches,
          unionMs: intervals.map((interval) => +interval.productionUnionMs.toFixed(3)),
          commandMs: intervals.map((interval) => +interval.commandMs.toFixed(3)),
          cpuMs: cpu.map((value) => +value.toFixed(2)), scopes,
          frameIndex: document.frames.map((frame) => frame.context?.rendererFrameIndex ?? null),
          perFrame: Object.fromEntries(ids.map((id) => [id, perFrame[id].map((value) => value === null ? null : +value.toFixed(4))])),
          giSteps };
      } finally {
        if (!["finalized", "partial", null, undefined].includes(runtime.captureState)) runtime.stopCapture("walk-timing-failed");
      }
    },
    /** GPU timestamps of `frames` stepped frames: command span, production union and per-scope p50/p95. */
    async timing(frames = 128, timeoutMs = 240000) {
      const runtime = renderer.devtools;
      if (frames > runtime.capacities.captureFrameSlots) throw new Error("timing window exceeds capture capacity");
      runtime.startCapture({ profileId: prepareRendererProfile(runtime, {
        mode: "capture", commandSpan: true, timestampEveryAttempts: 1, producerGroups: ["work"], vsmHeaders: false }),
        warmupSuccessfulFrames: 0, limits: { maxFrames: frames, maxBytes: 512 * 1024 * 1024,
          maxSpansPerFrame: runtime.capacities.spansPerFrame, maxMetricSamplesPerFrame: 128,
          maxJobs: runtime.capacities.maxJobs, maxTopologyVersions: runtime.capacities.maxTopologies,
          prepareTimeoutMs: timeoutMs, warmupTimeoutMs: timeoutMs, maxRecordDurationMs: timeoutMs, drainTimeoutMs: 10000 } });
      runtime.capturePrepared();
      const started = performance.now();
      try {
        while (!["finalized", "partial"].includes(runtime.captureState)) {
          if (performance.now() - started > timeoutMs) throw new Error(`timing window timeout (${runtime.captureState})`);
          await gv.step(1);
        }
        const complete = runtime.captureState === "finalized";
        const document = runtime.captureDocument();
        const intervals = document.frames.map((frame) => gpuFrameIntervals(runtime.catalog, frame));
        const ids = [...new Set(document.frames.flatMap((frame) =>
          frame.timings.filter((timing) => timing.status === "available").map((timing) => timing.scopeId)))];
        const scopes = Object.fromEntries(ids.map((id) => {
          const d = distribution(document.frames.map((frame) => scopeTime(frame, id)));
          return [id, { p50: d.p50, p95: d.p95 }];
        }));
        runtime.releaseCapture();
        return { complete, frames: document.frames.length,
          commandMs: distribution(intervals.map((interval) => interval.commandMs)),
          unionMs: distribution(intervals.map((interval) => interval.productionUnionMs)), scopes };
      } finally {
        if (!["finalized", "partial", null, undefined].includes(runtime.captureState)) runtime.stopCapture("closure-timing-failed");
        runtime.setMode("off");
      }
    }
  };
  window.giClosure = api;
  return { policy: screen()?.policy ?? null };
}
