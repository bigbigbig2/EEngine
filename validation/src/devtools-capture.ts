import {
  DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  prepareRendererProfile,
  nativeScopeSummary
} from "../../engine/src/devtools.ts";
import { type Renderer } from "../../engine/src/index.ts";

/** Explicit host-side CPU reservation for up to 512 diagnostic attempts; GPU work/profile is unchanged. */
export const VALIDATION_DEVTOOLS_BUDGET = Object.freeze({
  ...DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  captureFrames: 512,
  maxBytes: 512 * 1024 * 1024
});

/** Validation scheduling only. Runtime retains every GPU value; this helper stores only separate host observations. */
export async function captureRendererFrames<T>(
  renderer: Renderer,
  options: {
    frames: number;
    warmup?: number;
    tick: () => Promise<T>;
    vsmHeaders?: boolean;
    timeoutMs?: number;
  }
) {
  const runtime = renderer.devtools,
    capacity = runtime.capacities;
  const profileId = prepareRendererProfile(runtime, {
    mode: "capture",
    timestampEveryAttempts: 1,
    vsmHeaders: options.vsmHeaders
  });
  const timeout = options.timeoutMs ?? 120000;
  runtime.startCapture({
    profileId,
    warmupSuccessfulFrames: options.warmup ?? 0,
    limits: {
      maxFrames: options.frames,
      maxBytes: capacity.budgetBytes,
      maxSpansPerFrame: capacity.spansPerFrame,
      maxMetricSamplesPerFrame: capacity.metricsPerFrame,
      maxJobs: capacity.maxJobs,
      maxTopologyVersions: capacity.maxTopologies,
      prepareTimeoutMs: timeout,
      warmupTimeoutMs: timeout,
      maxRecordDurationMs: timeout,
      drainTimeoutMs: 10000
    }
  });
  runtime.capturePrepared();
  const hostSamples: T[] = [];
  try {
    const maxAttempts = (options.frames + (options.warmup ?? 0)) * 32;
    let attempts = 0;
    while (runtime.captureState === "warmup" || runtime.captureState === "recording") {
      if (++attempts > maxAttempts) {
        throw new Error("Capture did not advance through renderer admission");
      }
      const recording = runtime.captureState === "recording",
        before = renderer.frame_count;
      const result = await options.tick();
      if (recording && renderer.frame_count !== before) {
        hostSamples.push(result);
      }
    }
    while (runtime.captureState === "draining") {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const capture = runtime.captureDocument();
    if (capture.capture.state !== "finalized" || capture.frames.length !== options.frames) {
      throw new Error("Partial capture: " + capture.capture.reasons.join(","));
    }
    const scopeSummaries = capture.frames.map((frame) => nativeScopeSummary(runtime, frame));
    if (!scopeSummaries.every((scope) => scope.complete)) {
      throw new Error("Native timing coverage incomplete");
    }
    return { capture, hostSamples, scopeSummaries };
  } finally {
    if (runtime.captureState && !["finalized", "partial"].includes(runtime.captureState)) {
      runtime.stopCapture("validation-capture-failed");
    }
    if (runtime.captureState === "finalized" || runtime.captureState === "partial") {
      runtime.releaseCapture();
    }
  }
}
