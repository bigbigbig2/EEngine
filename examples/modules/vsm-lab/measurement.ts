import { gpuFrameIntervals, type CaptureDocument } from "../../../engine/src/devtools.ts";

export function distribution(values: readonly number[]) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  const percentile = (fraction: number) =>
    sorted.length ? sorted[Math.ceil(sorted.length * fraction) - 1]! : null;
  return { samples: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) ?? null };
}

export async function signature(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function compareMeasurements(
  baseline: { parityHash: string; summary: ReturnType<typeof summarizeCapture> },
  candidate: { parityHash: string; summary: ReturnType<typeof summarizeCapture> }
) {
  if (baseline.parityHash !== candidate.parityHash)
    throw new Error("A/B conditions differ: parityHash mismatch");
  if (
    baseline.summary.frames < 1 ||
    candidate.summary.frames < 1 ||
    baseline.summary.state !== "finalized" ||
    candidate.summary.state !== "finalized" ||
    baseline.summary.completeGpuFrames !== baseline.summary.frames ||
    candidate.summary.completeGpuFrames !== candidate.summary.frames
  )
    throw new Error("A/B requires complete GPU captures");
  const before = baseline.summary.commandMs.p50;
  const after = candidate.summary.commandMs.p50;
  return {
    baseline: baseline.summary,
    candidate: candidate.summary,
    commandP50DifferenceMs: before !== null && after !== null ? after - before : null,
    meaning:
      "Difference of capture medians, not a per-frame delta distribution or an equal-quality speedup claim"
  };
}

export function summarizeCapture(capture: CaptureDocument) {
  const catalog = new Map(capture.catalogs.scopes.map((scope) => [scope.id, scope]));
  const scopes = capture.catalogs.scopes.filter((scope) => scope.owner.startsWith("Vsm"));
  const lookup = {
    scope: (id: number) => {
      const scope = catalog.get(id);
      if (!scope) throw new Error(`Unknown captured scope ${id}`);
      return scope;
    }
  };
  const intervals = capture.frames.map((frame) => gpuFrameIntervals(lookup, frame));
  const perPass = scopes.map((scope) => {
    const values: number[] = [];
    let unavailableFrames = 0;
    let absentFrames = 0;
    for (const frame of capture.frames) {
      const samples = frame.timings.filter((timing) => timing.scopeId === scope.id);
      if (!samples.length) absentFrames++;
      else if (samples.some((sample) => sample.status !== "available" || sample.durationMs === null))
        unavailableFrames++;
      else values.push(samples.reduce((sum, sample) => sum + sample.durationMs!, 0));
    }
    return { id: scope.id, name: scope.name, ...distribution(values), absentFrames, unavailableFrames };
  });
  const producer: number[] = [];
  for (const [index, frame] of capture.frames.entries()) {
    if (!intervals[index]!.complete) continue;
    const samples = frame.timings.filter((timing) => catalog.get(timing.scopeId)?.owner.startsWith("Vsm"));
    if (
      samples.length &&
      samples.every((sample) => sample.status === "available" && sample.durationMs !== null)
    ) {
      producer.push(samples.reduce((sum, sample) => sum + sample.durationMs!, 0));
    }
  }
  const counters = ["vsm.invalidatedPages", "vsm.dirtyPages", "vsm.selectedPages", "vsm.pendingPages"].map(
    (id) => {
      const samples = capture.frames.flatMap((frame) =>
        frame.metrics.filter((sample) => sample.metricId === id)
      );
      const statuses: Record<string, number> = {};
      for (const sample of samples) statuses[sample.status] = (statuses[sample.status] ?? 0) + 1;
      return {
        id,
        statuses,
        ...distribution(
          samples.flatMap((sample) =>
            sample.status === "available" && typeof sample.value === "number" ? [sample.value] : []
          )
        )
      };
    }
  );
  return {
    state: capture.capture.state,
    frames: capture.frames.length,
    completeGpuFrames: intervals.filter((interval) => interval.complete).length,
    commandMs: distribution(
      intervals.flatMap((interval) =>
        interval.complete && interval.commandMs !== null ? [interval.commandMs] : []
      )
    ),
    vsmProducerScopeSumMs: distribution(producer),
    perPass,
    counters,
    notes: [
      "VSM sampling is inside Native Surface; producer sums exclude sampling.",
      "Selected pages are scheduled pages, not completed raster pages.",
      "Absent/skipped and unavailable samples are not replaced with zero.",
      "Command span includes instrumentation and command gaps; it is not display scanout."
    ]
  };
}
