import assert from "node:assert/strict";
import test from "node:test";
import { summarizeRun } from "../labs/architecture-reconstruction/analyze.mjs";

test("V6 summary separates complete frame clocks, P99 tails and per-scope samples", () => {
  const timing = (scopeId, durationMs, clockDomain = "device") => ({
    scopeId, durationMs, clockDomain, status: "available",
  });
  const windows = [{
    kind: "timestamp",
    complete: true,
    attempts: [{ before: 0, after: 1, at: 1, cpuMs: 2 }],
    intervals: [
      { complete: true, commandMs: 55, productionUnionMs: 51 },
      { complete: true, commandMs: 101, productionUnionMs: 100 },
    ],
    capture: { frames: [
      { timings: [timing(227, 55), timing(199, 23), timing(199, 24)] },
      { timings: [timing(227, 101), timing(199, 90, "other-device")] },
    ] },
  }];
  const result = summarizeRun({ targetMatched: true, windows });
  const aggregate = result.aggregate.timestamp;
  assert.equal(aggregate.gpuCommandSpanMs.p99, 101);
  assert.equal(aggregate.gpuProductionUnionMs.p99, 100);
  assert.deepEqual(aggregate.gpuProductionTailFrames, { 30: 2, 50: 2, 100: 0 });
  assert.deepEqual(aggregate.gpuCommandTailFrames, { 30: 2, 50: 2, 100: 1 });
  assert.equal(result.windows[0].passTimesMs[199].n, 1);
  assert.equal(result.windows[0].passTimesMs[199].p50, 47);
  const incomplete = summarizeRun({ targetMatched: true, windows: [
    ...windows,
    { kind: "timestamp", complete: false, attempts: [], intervals: [{ complete: false, commandMs: 200 }] },
  ] });
  assert.equal(incomplete.qualification, "not qualified for requested target");
  assert.equal(incomplete.aggregate.timestamp.gpuCommandSpanMs.max, 101);
});
