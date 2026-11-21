import { prepareRendererProfile } from "../../../engine/src/devtools/RendererInstrumentation.ts";

/** Isolated validation observer. Uses normal frames and the existing bounded
 * timestamp capture owner; never drives a submit or changes scene settings. */
export function installZorahPerformanceObserver(renderer: any): void {
  const target = window as any;
  if (target.testPerfBegin) return;
  let active: any = null;
  const render = renderer.render;
  renderer.render = function (...args: any[]) {
    const start = performance.now();
    const before = this.frame_count;
    try {
      return render.apply(this, args);
    } finally {
      if (active) active.cpuCalls.push({ at: start, ms: performance.now() - start,
        submitted: this.frame_count > before });
    }
  };
  renderer.onFrameFinished.add(() => {
    if (active) active.submits.push(performance.now());
  });
  target.testPerfBegin = (name: string) => {
    if (active) throw new Error("Performance window is already active");
    active = {
      name, start: performance.now(), cpuCalls: [], submits: [],
      before: renderer.frameSubmissionEvidence(), memoryBefore: renderer.memoryEvidence()
    };
  };
  target.testPerfEnd = () => {
    if (!active) throw new Error("Performance window is not active");
    const result = { ...active, end: performance.now(), after: renderer.frameSubmissionEvidence(),
      memoryAfter: renderer.memoryEvidence() };
    active = null;
    return result;
  };
  target.testGpuCapture = async (name: string) => {
    const runtime = renderer.devtools;
    const baseId = prepareRendererProfile(runtime, { mode: "capture", commandSpan: true, timestampEveryAttempts: 1 });
    const base = runtime.profile(baseId), profileId = baseId + "-zorah-command-traversal";
    if (!runtime.profile(profileId)) {
      runtime.registerProfile({ ...base, id: profileId, timestampScopes: [227, 247, 248] },
        runtime.catalog.metrics.map((metric: any, index: number) => ({ metric: index, capability: "supported",
          everyAttempts: 1, reason: null })).filter((entry: any) => {
            const metric = runtime.catalog.metrics[entry.metric];
            return metric.origin !== "gpu" && base.groups.includes(metric.group);
          }));
    }
    const capacity = runtime.capacities;
    runtime.startCapture({ profileId, warmupSuccessfulFrames: 8,
      conditions: { scene: "Complete current Zorah", camera: name, residency: "settled before capture", thermal: null },
      limits: { maxFrames: 32, maxBytes: 128 * 1024 ** 2, maxSpansPerFrame: capacity.spansPerFrame,
        maxMetricSamplesPerFrame: capacity.metricsPerFrame, maxJobs: capacity.maxJobs,
        maxTopologyVersions: capacity.maxTopologies, prepareTimeoutMs: 60000, warmupTimeoutMs: 60000,
        maxRecordDurationMs: 60000, drainTimeoutMs: 10000 } });
    runtime.capturePrepared();
    const start = performance.now();
    while (!["finalized", "partial"].includes(runtime.captureState)) {
      if (performance.now() - start > 80000) throw new Error("Zorah timestamp capture timeout");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const document = runtime.captureDocument();
    runtime.releaseCapture();
    return document;
  };
  /** Opt-in per-pass breakdown: the same bounded capture owner with every native
   * GPU scope selected. More timestamp passes than the 3-scope capture, so its
   * command span is reported separately and never replaces the 3-scope one. */
  target.testGpuCaptureFull = async (name: string) => {
    const runtime = renderer.devtools;
    const profileId = prepareRendererProfile(runtime, { mode: "capture", commandSpan: true, timestampEveryAttempts: 1 });
    const capacity = runtime.capacities;
    runtime.startCapture({ profileId, warmupSuccessfulFrames: 8,
      conditions: { scene: "Complete current Zorah", camera: name + " (all scopes)", residency: "settled before capture", thermal: null },
      limits: { maxFrames: 32, maxBytes: 128 * 1024 ** 2, maxSpansPerFrame: capacity.spansPerFrame,
        maxMetricSamplesPerFrame: capacity.metricsPerFrame, maxJobs: capacity.maxJobs,
        maxTopologyVersions: capacity.maxTopologies, prepareTimeoutMs: 60000, warmupTimeoutMs: 60000,
        maxRecordDurationMs: 60000, drainTimeoutMs: 10000 } });
    runtime.capturePrepared();
    const start = performance.now();
    while (!["finalized", "partial"].includes(runtime.captureState)) {
      if (performance.now() - start > 80000) throw new Error("Zorah all-scope capture timeout");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const document = runtime.captureDocument();
    runtime.releaseCapture();
    const scopes = runtime.catalog.scopes.filter((scope: any) => scope.domain === "gpu")
      .map((scope: any) => ({ id: scope.id, name: scope.name ?? scope.label ?? String(scope.id) }));
    return { ...document, scopeNames: scopes };
  };
}
