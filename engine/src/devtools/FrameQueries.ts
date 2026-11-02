import type { DevToolsRuntime } from "./DevToolsRuntime.js";
import type { CapturedFrame } from "./CaptureSchema.js";

/** Explicit cold query. Consumers own no history and must not run this in the frame writer path. */
export function readDevToolsFrames(
  runtime: DevToolsRuntime,
  limit = Number.MAX_SAFE_INTEGER
): CapturedFrame[] {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Invalid frame query limit");
  }
  const frames: CapturedFrame[] = [];
  const keys = runtime.cursor().keys;
  for (let index = Math.max(0, keys.length - limit); index < keys.length; index++) {
    const frame = runtime.snapshot(keys[index]!);
    if (frame) {
      frames.push(frame);
    }
  }
  return frames;
}

/** Native query duration sum only, never elapsed GPU frame time or uncovered copy/clear cost. */
export function nativeScopeSummary(
  runtime: DevToolsRuntime,
  frame: CapturedFrame
): {
  count: number;
  complete: boolean;
  scopeSumMs: number | null;
  commandSpanMs: number | null;
  stageScopeSumMs: Record<string, number>;
} {
  let count = 0,
    sum = 0,
    complete = frame.incompleteReasons.length === 0;
  const byStage = new Map<string, { sum: number; complete: boolean }>();
  let commandSpanMs: number | null = null;
  for (const timing of frame.timings) {
    if (timing.scopeId === 227 && timing.status === "available") {
      commandSpanMs = timing.durationMs;
    }
    const scope = runtime.catalog.scope(timing.scopeId);
    if (scope.domain !== "gpu" || scope.role !== "production") {
      continue;
    }
    const parent = timing.parentTimingIndex === null ? null : frame.timings[timing.parentTimingIndex];
    if (parent && runtime.catalog.scope(parent.scopeId).domain === "gpu") {
      continue;
    }
    count++;
    const available = timing.status === "available" && timing.durationMs !== null;
    complete &&= available;
    sum += timing.durationMs ?? 0;
    const topology = timing.topologyId === null ? null : runtime.topology(timing.topologyId);
    const pass = topology?.passes.find((pass) => pass.id === timing.passId);
    if (pass) {
      const stage = byStage.get(pass.stage) ?? { sum: 0, complete: true };
      stage.complete &&= available;
      stage.sum += timing.durationMs ?? 0;
      byStage.set(pass.stage, stage);
    }
  }
  complete &&= count > 0;
  return {
    count,
    complete,
    scopeSumMs: complete ? sum : null,
    commandSpanMs,
    stageScopeSumMs: Object.fromEntries(
      [...byStage].filter(([, value]) => value.complete).map(([stage, value]) => [stage, value.sum])
    )
  };
}
