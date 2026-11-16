import { prepareRendererProfile } from "../../../engine/src/devtools/RendererInstrumentation.ts";
import { gpuFrameIntervals } from "../../../engine/src/devtools/FrameQueries.ts";

export function installLedger() {
  const host = window.rendererDevTools;
  const renderer = host.inspectRenderer();
  let active = null;
  const render = renderer.render;
  const restores = [];
  function observe(owner, name, label) {
    if (!owner || typeof owner[name] !== "function") return;
    const original = owner[name];
    owner[name] = function (...args) {
      if (!active) return original.apply(this, args);
      const at = performance.now();
      try { return original.apply(this, args); }
      finally { active.cpuScopes.push({ label, at, ms: performance.now() - at, frame: renderer.frame_count }); }
    };
    restores.push(() => { owner[name] = original; });
  }
  observe(renderer._frameCoordinator, "beginFrame", "FrameCoordinator.beginFrame");
  observe(renderer._frameCoordinator, "submitFrame", "FrameCoordinator.submitFrame");
  observe(renderer._defaultViewState?.surface, "prepareFrameNow", "NativeSurface.prepareFrameNow");
  observe(renderer.graphics.render_world, "update", "GpuRenderWorld.update");
  renderer.render = function (...args) {
    if (!active) return render.apply(this, args);
    const at = performance.now(), before = renderer.frame_count;
    try { return render.apply(this, args); }
    finally { active.attempts.push({ at, before, after: renderer.frame_count, cpuMs: performance.now() - at }); }
  };
  const detail = () => ({ report: host.report(), resolution: renderer.resolutionEvidence(),
    resources: renderer.graphics.resource_accounting.snapshot(true),
    resourceDetails: renderer.graphics.resource_accounting.resourceDetails(),
    graph: renderer.mainFrameGraphEvidence(), admission: renderer.frameSubmissionEvidence(),
    pipelines: renderer.pipelinePreparationEvidence(), temporal: renderer.temporalHistoryEvidence(),
    profile: { ao: renderer.ambientOcclusionSettings, sssr: renderer.screenSpaceReflectionsSettings,
      gi: renderer.surfelGiSettings, fsr3: renderer.fsr3_enabled, bloom: renderer.bloom_enabled,
      shadows: renderer.shadowVisibilityEnabled, sse: renderer.packed_visibility_sse_threshold },
    heap: performance.memory ? { used: performance.memory.usedJSHeapSize,
      total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit } : null });
  async function run(kind, frames, timeoutMs) {
    const runtime = renderer.devtools;
    if (kind === "timestamp") {
      if (frames > runtime.capacities.captureFrameSlots) {
        throw Error("Timestamp window exceeds capture capacity; runner must split bounded chunks");
      }
      runtime.startCapture({ profileId: prepareRendererProfile(runtime, {
        mode: "capture", commandSpan: true, timestampEveryAttempts: 1, producerGroups: ["work"] }),
        warmupSuccessfulFrames: 0, limits: { maxFrames: frames, maxBytes: 512 * 1024 * 1024,
          maxSpansPerFrame: runtime.capacities.spansPerFrame,
          maxMetricSamplesPerFrame: 128,
          maxJobs: runtime.capacities.maxJobs, maxTopologyVersions: runtime.capacities.maxTopologies,
          prepareTimeoutMs: timeoutMs, warmupTimeoutMs: timeoutMs, maxRecordDurationMs: timeoutMs,
          drainTimeoutMs: 10000 } });
      runtime.capturePrepared();
    } else runtime.setMode("off");
    const window = { kind, before: detail(), attempts: [], cpuScopes: [], intervals: [], started: performance.now() };
    renderer.graphics.resource_accounting.beginRecording();
    active = window;
    const start = renderer.frame_count;
    try {
      while (kind === "timestamp" ? !["finalized", "partial"].includes(runtime.captureState)
        : renderer.frame_count - start < frames) {
        if (performance.now() - window.started > timeoutMs) throw Error("Window timeout");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      window.complete = kind !== "timestamp" || runtime.captureState === "finalized";
      if (kind === "timestamp") {
        window.capture = runtime.captureDocument();
        window.intervals = window.capture.frames.map((f) => ({ key: f.key,
          ...gpuFrameIntervals(runtime.catalog, f) }));
        runtime.releaseCapture();
      }
    } catch (error) {
      window.complete = false;
      window.failure = String(error.stack ?? error);
      if (!["finalized", "partial", null].includes(runtime.captureState)) {
        runtime.stopCapture("phase0-window-failed");
      }
    } finally {
      active = null;
      window.events = renderer.graphics.resource_accounting.endRecording();
      window.after = detail();
      window.ended = performance.now();
      runtime.setMode("off");
    }
    return window;
  }
  return { detail, run, dispose() {
    renderer.render = render;
    for (const restore of restores.reverse()) restore();
    renderer.devtools.setMode("off");
  } };
}
