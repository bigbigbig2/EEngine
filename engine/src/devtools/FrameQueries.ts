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

/** Cold same-clock interval accounting. Diagnostic spans never enter production totals. */
export function gpuFrameIntervals(catalog: Pick<DevToolsRuntime["catalog"], "scope">, frame: CapturedFrame) {
  const gpu = frame.timings.filter((t) => catalog.scope(t.scopeId).domain === "gpu");
  const command = gpu.find(
    (t) => t.scopeId === 227 && t.status === "available" && t.rawStartNs !== null && t.rawEndNs !== null,
  );
  const domain =
    command?.clockDomain ?? gpu.find((t) => t.status === "available" && t.rawStartNs !== null)?.clockDomain;
  const available = gpu.filter(
    (t) =>
      t.status === "available" && t.rawStartNs !== null && t.rawEndNs !== null && t.clockDomain === domain,
  );
  const invalidIntervals = available.filter(
    (t) => BigInt(t.rawEndNs!) < BigInt(t.rawStartNs!),
  ).length;
  const origin = command
    ? BigInt(command.rawStartNs!)
    : available.reduce<bigint | null>(
        (low, t) => (low === null || BigInt(t.rawStartNs!) < low ? BigInt(t.rawStartNs!) : low),
        null,
      );
  const end = command
    ? BigInt(command.rawEndNs!)
    : available.reduce<bigint | null>(
        (high, t) => (high === null || BigInt(t.rawEndNs!) > high ? BigInt(t.rawEndNs!) : high),
        null,
      );
  const intervals = available.map((timing) => ({
    timing,
    startMs: Number(BigInt(timing.rawStartNs!) - origin!) * 1e-6,
    endMs: Number(BigInt(timing.rawEndNs!) - origin!) * 1e-6,
    production: catalog.scope(timing.scopeId).role === "production",
  }));
  const span = origin !== null && end !== null ? Number(end - origin) * 1e-6 : null;
  const production = intervals.filter((i) => i.production).sort((a, b) => a.startMs - b.startMs);
  let covered = 0;
  let right = 0;
  let sum = 0;
  let outside = false;
  for (const i of production) {
    const start = Math.max(0, i.startMs);
    const finish = Math.min(span ?? i.endMs, i.endMs);
    outside ||= i.startMs < 0 || (span !== null && i.endMs > span) || i.endMs < i.startMs;
    covered += Math.max(0, finish - Math.max(start, right));
    right = Math.max(right, finish);
    sum += Math.max(0, i.endMs - i.startMs);
  }
  const missing = gpu.filter(
    (t) =>
      catalog.scope(t.scopeId).role === "production" &&
      (t.status !== "available" || t.rawStartNs === null || t.rawEndNs === null),
  ).length;
  const mixedClocks =
    available.length !==
    gpu.filter((t) => t.status === "available" && t.rawStartNs !== null && t.rawEndNs !== null).length;
  const complete =
    frame.finalization === "complete" &&
    frame.outcome === "submitted" &&
    !!command &&
    production.length > 0 &&
    missing === 0 &&
    !outside &&
    !mixedClocks &&
    invalidIntervals === 0 &&
    frame.incompleteReasons.length === 0;
  return {
    intervals,
    clockDomain: domain ?? null,
    commandMs: command && BigInt(command.rawEndNs!) >= BigInt(command.rawStartNs!) ? span : null,
    observedSpanMs: span,
    productionUnionMs: covered,
    unattributedMs: command && !outside && !mixedClocks && invalidIntervals === 0 ? Math.max(0, span! - covered) : null,
    overlapMs: Math.max(0, sum - covered),
    missing,
    mixedClocks,
    invalidIntervals,
    outside,
    complete,
  };
}
