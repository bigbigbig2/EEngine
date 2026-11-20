// Page half of the GI closure session (closure.mjs): GPU pass timing through the
// renderer's own devtools capture while frames are stepped by window.giVisual.
import { prepareRendererProfile } from "../../../engine/src/devtools/RendererInstrumentation.ts";
import { gpuFrameIntervals } from "../../../engine/src/devtools/FrameQueries.ts";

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

export function installClosure() {
  const host = window.rendererDevTools;
  const renderer = host.inspectRenderer();
  const gv = window.giVisual;
  if (!gv) throw new Error("install gi-visual/page.mjs first");
  const screen = () => [...renderer.worldStates.values()].filter((state) => state?.gi)
    .flatMap((state) => [...state.gi.views.values()].map((view) => view.screen)).find(Boolean) ?? null;
  const api = {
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
