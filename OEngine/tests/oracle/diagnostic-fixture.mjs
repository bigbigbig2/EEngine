import { RendererInstrumentation } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { prepareRendererProfile } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { DEFAULT_RENDERER_DEVTOOLS_BUDGET } from "../../.test-dist/devtools/RendererInstrumentation.js";
export const ORACLE_DEVTOOLS_BUDGET = {
  ...DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  captureFrames: 512,
  maxBytes: 512 * 1024 * 1024
};

export function beginRendererCapture(renderer, frames, { warmup = 0, vsmHeaders = false, geometryHeaders = false } = {}) {
  const runtime = renderer.devtools,
    capacity = runtime.capacities;
  runtime.startCapture({
    profileId: prepareRendererProfile(runtime, { mode: "capture", timestampEveryAttempts: 1, vsmHeaders, geometryHeaders }),
    warmupSuccessfulFrames: warmup,
    limits: {
      maxFrames: frames,
      maxBytes: capacity.budgetBytes,
      maxSpansPerFrame: capacity.spansPerFrame,
      maxMetricSamplesPerFrame: capacity.metricsPerFrame,
      maxJobs: capacity.maxJobs,
      maxTopologyVersions: capacity.maxTopologies,
      prepareTimeoutMs: 120000,
      warmupTimeoutMs: 120000,
      maxRecordDurationMs: 120000,
      drainTimeoutMs: 10000
    }
  });
  runtime.capturePrepared();
}
export async function finishRendererCapture(renderer) {
  const runtime = renderer.devtools;
  while (runtime.captureState === "draining") {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (runtime.captureState !== "finalized") {
    throw new Error("Incomplete actual Renderer capture: " + runtime.captureState);
  }
  const capture = runtime.captureDocument();
  runtime.releaseCapture();
  return capture;
}

/** Minimal actual instrumentation/command fixture. No renderer substitute or additional query/readback owner. */
export function prepareCommandDiagnostics(graphics) {
  if (!graphics.instrumentation) {
    graphics.instrumentation = new RendererInstrumentation();
    graphics.instrumentation.attach(
      graphics.device,
      graphics.resource_accounting ?? new ResourceAccounting()
    );
  }
  const runtime = graphics.instrumentation.runtime;
  runtime.registerConfiguration({
    revision: 1,
    outputRevision: 1,
    outputWidth: 8,
    outputHeight: 8,
    internalWidth: 8,
    internalHeight: 8,
    cssWidth: null,
    cssHeight: null,
    pixelRatio: 1,
    renderScale: 1,
    admissionProfile: "latency",
    temporalPolicy: "none",
    debugViewId: "none",
    values: [],
    alteredWorkload: false,
    alteredReasons: []
  });
  runtime.selectProfile(prepareRendererProfile(runtime, { mode: "live", timestampEveryAttempts: 1 }));
  runtime.setMode("live");
  return runtime;
}

export function attachDiagnosticAttempt(command, runtime, index) {
  const frame = runtime.beginAttempt({
    rendererFrameIndex: index,
    submissionSerial: null,
    topologyId: null,
    configRevision: 1,
    outputRevision: 1,
    temporalRevision: 0,
    temporalFrameIndex: null
  });
  command.attachDiagnostics(frame);
  return frame;
}

export async function settleDiagnosticAttempt(command, runtime, frame) {
  command.diagnostics.end(command.wasSubmitted ? "submitted" : "aborted");
  if (command.wasSubmitted) {
    await command.gpuDone;
  }
  for (let wait = 0; wait < 200; wait++) {
    const snapshot = runtime.snapshot(frame);
    if (snapshot?.finalization === "complete") {
      return snapshot;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Actual diagnostic query did not settle");
}
