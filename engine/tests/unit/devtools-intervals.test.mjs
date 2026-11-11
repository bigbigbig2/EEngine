import assert from "node:assert/strict";
import test from "node:test";
import { gpuFrameIntervals } from "../../.test-dist/devtools/FrameQueries.js";
const catalog = {
  scope: (id) => ({ id, domain: "gpu", role: id === 227 ? "instrumentation" : "production" }),
};
const timing = (id, start, end, extra = {}) => ({
  scopeId: id,
  occurrence: 0,
  parentTimingIndex: null,
  clockDomain: "device/0",
  status: "available",
  rawStartNs: String(9000000000000000n + BigInt(start) * 1000000n),
  rawEndNs: String(9000000000000000n + BigInt(end) * 1000000n),
  durationMs: end - start,
  ...extra,
});
test("GPU interval union preserves holes and overlap without adding command or children twice", () => {
  const frame = {
    outcome: "submitted",
    finalization: "complete",
    incompleteReasons: [],
    timings: [
      timing(227, 0, 10),
      timing(1, 1, 4),
      timing(2, 2, 3, { parentTimingIndex: 1 }),
      timing(3, 6, 8),
    ],
  };
  const r = gpuFrameIntervals(catalog, frame);
  assert.equal(r.commandMs, 10);
  assert.equal(r.productionUnionMs, 5);
  assert.equal(r.unattributedMs, 5);
  assert.equal(r.overlapMs, 1);
  assert.equal(r.complete, true);
  assert.equal(r.intervals[1].startMs, 1);
});
test("Missing queries, wrong clocks and out-of-span intervals cannot qualify as complete", () => {
  for (const t of [
    timing(1, 1, 2, { status: "dropped", rawStartNs: null, rawEndNs: null }),
    timing(1, 1, 2, { clockDomain: "device/1" }),
    timing(1, 9, 11),
  ]) {
    assert.equal(
      gpuFrameIntervals(catalog, { outcome: "submitted", finalization: "complete", incompleteReasons: [], timings: [timing(227, 0, 10), t] }).complete,
      false,
    );
  }
  assert.equal(
    gpuFrameIntervals(catalog, { incompleteReasons: [], timings: [timing(227, 0, 10)] }).complete,
    false,
  );
  const observed = gpuFrameIntervals(catalog, { incompleteReasons: [], timings: [timing(1, 1, 3)] });
  assert.equal(observed.commandMs, null);
  assert.equal(observed.observedSpanMs, 2);
  assert.equal(observed.unattributedMs, null);
});
test("Partial or aborted attempts cannot qualify as elapsed production frames", () => {
  for (const [outcome, finalization] of [["aborted", "complete"], ["submitted-with-error", "complete"], ["submitted", "partial"]]) {
    assert.equal(gpuFrameIntervals(catalog, {
      outcome, finalization, incompleteReasons: [], timings: [timing(227, 0, 10), timing(1, 1, 9)],
    }).complete, false);
  }
});
test("A reversed command interval cannot qualify even if its production list is empty", () => {
  const result = gpuFrameIntervals(catalog, {
    outcome: "submitted", finalization: "complete", incompleteReasons: [],
    timings: [timing(227, 10, 0)],
  });
  assert.equal(result.invalidIntervals, 1);
  assert.equal(result.commandMs, null);
  assert.equal(result.unattributedMs, null);
  assert.equal(result.complete, false);
});
