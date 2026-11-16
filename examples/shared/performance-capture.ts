import type { Renderer } from "../../engine/src/index.ts";
import { readDevToolsFrames, prepareRendererProfile, gpuFrameIntervals } from "../../engine/src/devtools.ts";

/** Existing timestamp accounting, independent of scene ownership. */
export function createPerformanceCapture(options: {
  getRenderer: () => Renderer | undefined;
  isReady: () => boolean;
  isDisposed: () => boolean;
  hasFailed: () => boolean;
  report: () => unknown;
  isPlaying: () => boolean;
  timeStep?: () => number | null;
  timeSeconds: () => number;
  cloudsEnabled: () => boolean;
}) {
  const { getRenderer, isReady, isDisposed, hasFailed, report, isPlaying, timeSeconds, cloudsEnabled } =
    options;
  const timeStep = options.timeStep ?? (() => null);
  type HostTick = { at: number; raf: number; cpu: number; before: number; after: number };
  let hostSamples: HostTick[] | null = null;
  let lastRafAt = 0;
  const distribution = (values: number[]) => {
    const samples = values.filter(Number.isFinite).sort((a, b) => a - b);
    return {
      samples: samples.length,
      mean: samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : null,
      p50: samples.length ? samples[Math.ceil(samples.length * 0.5) - 1] : null,
      p95: samples.length ? samples[Math.ceil(samples.length * 0.95) - 1] : null,
      max: samples.at(-1) ?? null
    };
  };
  let profiling = false;
  let performanceResult: Record<string, unknown> | null = null;
  function performanceSummary(): Record<string, unknown> | null {
    if (!performanceResult) return null;
    const { perFrame, graph, ...summary } = performanceResult;
    return summary;
  }
  async function capturePerformance(
    frames = 90,
    instrumentation: "full" | "work" | "span" | "off" = "full"
  ): Promise<unknown> {
    if (!Number.isSafeInteger(frames) || frames < 1 || frames > 90)
      throw new RangeError("采样帧数须为 1..90（Live 保留 120 帧）");
    if (!getRenderer() || !isReady() || profiling) throw new Error("Renderer未就绪或正在采样");
    const owner = getRenderer()!,
      mode = owner.devtoolsPort.read.status().mode;
    profiling = true;
    const keys = new Set(readDevToolsFrames(owner.devtools, 256).map((f) => JSON.stringify(f.key)));
    const deadline = performance.now() + 180000;
    let unsubscribe = () => {};
    try {
      if (instrumentation === "off") {
        owner.devtoolsPort.control.mode("off");
      } else {
        owner.devtoolsPort.control.mode("live");
        const profile = prepareRendererProfile(owner.devtools, {
          mode: "live",
          timestampEveryAttempts: 1,
          commandSpan: true,
          geometryHeaders: instrumentation === "work",
          vsmHeaders: instrumentation === "work",
          producerGroups:
            instrumentation === "work" ? ["work", "weather"] : instrumentation === "full" ? ["work"] : []
        });
        if (instrumentation === "span") {
          const id = "weather-command-span-only";
          if (!owner.devtools.profile(id))
            owner.devtools.registerProfile(
              { ...owner.devtools.profile(profile)!, id, timestampScopes: [227] },
              []
            );
          owner.devtools.selectProfile(id);
        } else {
          owner.devtools.selectProfile(profile);
        }
      }
      // Profile selection may compile diagnostic pipelines. Warm actual submitted
      // frames before starting host throughput; never report compilation as FPS.
      const preparationAt = performance.now();
      const warmFrame = owner.frame_count + 3;
      while (owner.frame_count < warmFrame) {
        if (isDisposed() || hasFailed() || performance.now() > deadline)
          throw new Error("诊断管线准备未完成");
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      const preparationMs = performance.now() - preparationAt;
      const target = owner.frame_count + frames;
      hostSamples = [];
      const submissionTimes: number[] = [];
      const submitted = () => submissionTimes.push(performance.now());
      owner.onFrameFinished.add(submitted);
      unsubscribe = () => owner.onFrameFinished.remove(submitted);
      const inputStart = {
        scene: report(),
        graph: owner.mainFrameGraphEvidence()?.cacheKey,
        playing: isPlaying(),
        diagnosticTimeStep: timeStep()
      };
      const startFrame = owner.frame_count,
        started = performance.now();
      const admissionBefore = owner.frameSubmissionEvidence();
      while (owner.frame_count < target) {
        if (isDisposed() || hasFailed() || performance.now() > deadline) throw new Error("GPU采样未完成");
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      const ended = performance.now(),
        endFrame = owner.frame_count;
      owner.onFrameFinished.remove(submitted);
      const host = hostSamples;
      hostSamples = null;
      const admissionAfter = owner.frameSubmissionEvidence();
      await owner.device.queue.onSubmittedWorkDone();
      // Let the existing asynchronous timestamp reader publish; no scene work readback.
      // Wait for the exact submitted range to settle, not an assumed readback delay.
      const drainDeadline = performance.now() + 10000;
      while (
        instrumentation !== "off" &&
        readDevToolsFrames(owner.devtools, 256).some(
          (f) =>
            f.context.rendererFrameIndex >= startFrame &&
            f.context.rendererFrameIndex < endFrame &&
            (f.timings.some((t) => t.status === "pending") || f.metrics.some((m) => m.status === "pending"))
        )
      ) {
        if (performance.now() > drainDeadline) {
          throw new Error("诊断回读未在期限内完成");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const captured = readDevToolsFrames(owner.devtools, 256).filter(
        (f) =>
          !keys.has(JSON.stringify(f.key)) &&
          f.context.rendererFrameIndex >= startFrame &&
          f.context.rendererFrameIndex < endFrame &&
          f.outcome === "submitted"
      );
      const groups = new Map<string, number[]>();
      const validGpuFrames: typeof captured = [];
      const perFrame: Record<string, unknown>[] = [];
      const normal: number[] = [],
        iblUpdate: number[] = [],
        residual: number[] = [];
      const cpuGroups = new Map<string, number[]>();
      for (const frame of captured) {
        const accounting = gpuFrameIntervals(owner.devtools.catalog, frame);
        const valid = instrumentation === "span" ? accounting.commandMs !== null : accounting.complete;
        if (valid) {
          validGpuFrames.push(frame);
        }
        const sums = new Map<string, number>();
        const cpuSums = new Map<string, number>();
        let command: number | null = null,
          totalNative = 0,
          ibl = 0;
        const unavailable: Record<string, number> = {};
        for (const t of frame.timings) {
          const scope = owner.devtools.catalog.scope(t.scopeId);
          if (t.status !== "available" || t.durationMs === null) {
            unavailable[t.status] = (unavailable[t.status] ?? 0) + 1;
            continue;
          }
          if (scope.domain === "cpu") {
            cpuSums.set(scope.name, (cpuSums.get(scope.name) ?? 0) + t.durationMs);
            continue;
          }
          if (t.scopeId === 227) command = t.durationMs;
          if (scope.role === "production" && t.parentTimingIndex === null) totalNative += t.durationMs;
          if (t.scopeId === 136 || (t.scopeId >= 292 && t.scopeId <= 295)) ibl += t.durationMs;
          const key =
            (
              {
                136: "Cloud IBL (capture + filtering)",
                292: "Cloud IBL capture",
                293: "Cloud IBL diffuse",
                294: "Cloud IBL source mips",
                295: "Cloud IBL GGX",
                288: "Cloud solar transport",
                289: "Cloud view integration / reset",
                290: "Cloud temporal reconstruction",
                291: "Cloud demand",
                265: "Fog source / light records",
                266: "Fog current coefficients",
                267: "Fog light receiver union"
              } as Record<number, string>
            )[t.scopeId] ?? (t.scopeId === 227 ? "Command span" : scope.name);
          if (scope.role !== "production" && t.scopeId !== 227) continue;
          sums.set(key, (sums.get(key) ?? 0) + t.durationMs);
        }
        for (const [key, value] of cpuSums) {
          const values = cpuGroups.get(key) ?? [];
          values.push(value);
          cpuGroups.set(key, values);
        }
        if (command !== null && valid) {
          (ibl > 0 ? iblUpdate : normal).push(command);
          if (instrumentation !== "span" && accounting.unattributedMs !== null)
            residual.push(accounting.unattributedMs);
        }
        perFrame.push({
          frame: frame.context.rendererFrameIndex,
          serial: frame.context.submissionSerial,
          issued: frame.issuedAtHostMs,
          completed: frame.completionObservedAtHostMs,
          wall: frame.cpuEndMs === null ? null : frame.cpuEndMs - frame.cpuBeginMs,
          command,
          nativeSum: totalNative,
          uncovered: accounting.unattributedMs,
          accounting: { ...accounting, intervals: undefined },
          valid,
          metrics: frame.metrics,

          key: frame.key,
          timings: frame.timings,
          iblUpdate: ibl > 0,
          gpu: Object.fromEntries(sums),
          cpu: Object.fromEntries(cpuSums),
          unavailable,
          gaps: frame.incompleteReasons
        });
        if (!valid) continue;
        for (const [key, value] of sums) {
          const samples = groups.get(key) ?? [];
          samples.push(value);
          groups.set(key, samples);
        }
      }
      performanceResult = {
        inputStart,
        inputEnd: { scene: report(), graph: owner.mainFrameGraphEvidence()?.cacheKey },
        output: owner.resolutionEvidence(),
        configuration: {
          clouds: cloudsEnabled(),
          sssr: owner.screenSpaceReflectionsSettings.enabled,
          vsm: owner.shadowVisibilityEnabled,
          sse: owner.packed_visibility_sse_threshold,
          fsr: owner.fsr3_enabled,
          diagnosticMode: instrumentation,
          deviceFeatures: [...owner.device.features]
        },
        playing: isPlaying(),
        time: timeSeconds(),
        diagnosticTimeStep: timeStep(),
        frames: captured.length,
        validGpuFrames: validGpuFrames.length,
        invalidGpuFrames: captured.length - validGpuFrames.length,
        graph: owner.mainFrameGraphEvidence(),
        temporal: owner.temporalHistoryEvidence(),
        camera: undefined,
        instrumentation,
        preparationMs,
        host: {
          submitted: endFrame - startFrame,
          elapsedMs: ended - started,
          fps: ((endFrame - startFrame) * 1000) / (ended - started),
          rafInterval: distribution(host.map((v) => v.raf)),
          renderCall: distribution(host.map((v) => v.cpu)),
          renderedCalls: distribution(host.filter((v) => v.after > v.before).map((v) => v.cpu)),
          deferredCalls: host.filter((v) => v.after === v.before).length,
          submissionInterval: distribution(submissionTimes.slice(1).map((v, i) => v - submissionTimes[i]!)),
          admissionBefore,
          admissionAfter
        },
        total: {
          allCommand: distribution([...normal, ...iblUpdate]),
          regularCommand:
            instrumentation !== "span" && instrumentation !== "off" ? distribution(normal) : null,
          iblUpdateCommand:
            instrumentation !== "span" && instrumentation !== "off" ? distribution(iblUpdate) : null,
          uncovered: instrumentation !== "span" && instrumentation !== "off" ? distribution(residual) : null
        },
        cpu: [...cpuGroups].map(([scope, values]) => ({ scope, ...distribution(values) })),
        perFrame,

        rows: [...groups]
          .map(([name, executed]) => {
            const values = perFrame
              .filter((f) => f.valid)
              .map((f) => (f.gpu as Record<string, number>)[name] ?? 0);
            return {
              owner: name,
              executedFrames: executed.length,
              frequency: executed.length / Math.max(1, validGpuFrames.length),
              conditional: distribution(executed),
              ...distribution(values)
            };
          })
          .sort((a, b) => (b.mean ?? 0) - (a.mean ?? 0))
      };

      return performanceResult;
    } finally {
      unsubscribe();
      hostSamples = null;
      profiling = false;
      if (!isDisposed()) owner.devtoolsPort.control.mode(mode === "off" ? "off" : "live");
    }
  }
  return {
    capture: capturePerformance,
    summary: performanceSummary,
    get result() {
      return performanceResult;
    },
    get busy() {
      return profiling;
    },
    record(now: number, at: number, cpu: number, before: number, after: number) {
      hostSamples?.push({ at, raf: now - lastRafAt, cpu, before, after });
      lastRafAt = now;
    },
    frames: () => {
      const r = getRenderer();
      return r ? readDevToolsFrames(r.devtools, 256) : [];
    }
  };
}
