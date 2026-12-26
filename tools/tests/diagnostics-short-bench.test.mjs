import test from "node:test";
import assert from "node:assert/strict";
import { checkSequence, compareShort, replayShort, shortFrame } from "../diagnostics/lib/short-frame.mjs";
import { shortOptions } from "../diagnostics/short-bench.mjs";

const catalog = [227, 241].map(id => ({ id, domain: "gpu", role: id === 227 ? "instrumentation" : "production" }));
const timing = (scopeId, occurrence, start, end) => ({ scopeId, occurrence, clockDomain: "gpu", status: "available",
  rawStartNs: String(BigInt(start) * 1000000n), rawEndNs: String(BigInt(end) * 1000000n) });
const make = (index, change = () => {}) => {
  const frame = { key: { sessionId: "a", deviceEpoch: 0, attemptSerial: index + 1 },
    context: { rendererFrameIndex: index, submissionSerial: index + 5 }, incompleteReasons: [],
    finalization: "complete", outcome: "submitted", timings: [timing(227, 0, 0, 10), timing(241, 0, 1, 6), timing(241, 1, 4, 7)] };
  const observation = { rendererIndex: index, view: index + 1, dispatches: [0, 1].map(occurrence => ({ scope: 241,
    occurrence, ordinal: 0, groups: [0, 1, 1], status: "available" })) };
  change(frame, observation);
  return shortFrame(catalog, frame, observation, "counts", 241);
};

test("same ID occurrences are distinct; union is not a sum; zero work is measured", () => {
  const rows = [make(1), make(2)];
  checkSequence(rows, 2);
  assert.equal(rows[0].unionMs, 6);
  assert.equal(rows[0].uncoveredMs, 4);
  assert.equal(rows[0].commandMs, 10);
  assert.equal(rows[0].observed.dispatches[1].groups[0], 0);
  assert.throws(() => checkSequence([rows[0], rows[0]], 2), /sequence/);
});

test("missing samples, orphan dispatches, duplicate identities and mixed clocks cannot pass", () => {
  for (const mutate of [frame => frame.timings[1].rawStartNs = null, frame => frame.timings[1].clockDomain = "other",
    frame => frame.timings[2].occurrence = 0, frame => frame.timings[1].rawEndNs = "11000000",
    (_, observation) => observation.dispatches.pop(), (_, observation) => observation.dispatches[1].groups = null,
    (_, observation) => observation.rendererIndex++]) {
    assert.throws(() => checkSequence([make(1, mutate)], 1), /frame/);
  }
  assert.equal(make(1, frame => frame.timings[1].rawStartNs = null).unionMs, null);
});

test("strict selection and comparison never bless attribution legs", () => {
  assert.throws(() => shortOptions("abba", ["--variable", "ao,gi"]));
  assert.throws(() => shortOptions("quick", ["--frames", "0"]));
  assert.throws(() => shortOptions("quick", ["--timeout", "120001"]));
  const leg = { mode: "ordinary", expected: 1, condition: { pose: "test" }, frames: [make(1)] };
  assert.equal(compareShort(leg, leg).meanDeltaMs, 0);
  assert.throws(() => compareShort(leg, { ...leg, mode: "split" }), /attribution/);
  assert.throws(() => compareShort(leg, { ...leg, condition: {} }), /different/);
});

test("compare replays raw timestamp bounds instead of trusting saved command totals", () => {
  const frame = make(1);
  frame.observed.dispatches = [];
  frame.observed.sample = { animT: 1 };
  frame.observed.camera = { fov: 46 };
  const report = { status: "MEASURED", probeHash: "test", legs: [{ mode: "ordinary", state: "finalized", expected: 1,
    bootstrap: false, pending: {}, catalog, condition: { device: "test", samples: [{ sample: { animT: 1 }, camera: { fov: 46 } }] }, frames: [frame] }] };
  assert.equal(replayShort(report).frames[0].commandMs, 10);
  frame.commandMs++;
  assert.throws(() => replayShort(report), /replay mismatch/);
});

test("R0.08: queue heads are not capacities, skipped groups differ from missing and expired samples", async () => {
  const { dispatchWork } = await import("../diagnostics/lib/dispatch-work.mjs");
  const frame = make(4);
  const params = [1280, 720, 80, 45, 16, 8, 4, 0, 0, 0, 0, 0, 80, 45, 1, 2];
  frame.observed.headers = { "GI/screen probe params": params, "GI/edge stabilize params": [1280, 720, 80, 45, 640, 360, 2] };
  frame.observed.dispatches = [
    { scope: 241, variant: "GI/screen probe march 8x8", groups: [225, 1, 1] },
    { scope: 241, variant: "GI/edge stabilize", groups: [40, 23, 1] },
    { scope: 241, indirectOffset: 0, groups: [225, 1, 1], word3: 14400 },
    { scope: 241, indirectOffset: 16, groups: [0, 1, 1], word3: 0 },
    { scope: 396, groups: [0, 0, 0] }
  ];
  frame.rows.push({ id: 396 }, { id: 390 });
  const read = () => dispatchWork(frame, [1280, 720]);
  assert.deepEqual(read().scopes.map(scope => scope.status), ["active", "unknown", "inactive", "zero-work"]);
  assert.equal(read().gi.scheduled, 14400);
  assert.equal(read().gi.edgePixels, 230400);
  frame.observed.headers["HybridRefl/64-bin counters & cursors"] = [0, 193, 0];
  frame.observed.headers["HybridRefl/indirect dispatch args"] = [4, 1, 1, 193, 0, 0, 0, 0];
  frame.observed.dispatches.push(
    { scope: 390, variant: "HybridRefl/traceCwbvh8Hybrid", groups: [1, 1, 1], word3: 64 },
    { scope: 396, variant: "HybridRefl/traceShadeTail", groups: [2, 2, 1], word3: 129 }
  );
  assert.equal(read().reflection.tracedRays, 193);
  frame.observed.dispatches.at(-1).groups[1] = 1;
  assert.throws(read, /reflection dispatch grid mismatch/);
  frame.observed.dispatches.at(-1).groups[1] = 2;
  frame.observed.dispatches[3].word3 = 1;
  assert.throws(read, /head mismatch/);
  frame.observed.dispatches[3].groups[0] = 1;
  assert.throws(read, /overflow/);
  params[6]--;
  assert.throws(read, /expired/);
});

test("transport readiness requires explicit positive bytes and excludes ordinary timing and census", () => {
  const args = ["--event", "core-transport", "--frames", "32", "--transport-readiness-bytes"];
  assert.equal(shortOptions("quick", [...args, "2048"])["transport-readiness-bytes"], "2048");
  for (const value of ["0", "1.5", "Infinity"]) {
    assert.throws(() => shortOptions("quick", [...args, value]), /readiness/);
  }
  assert.throws(() => shortOptions("quick", [...args, "2048", "--transport-census", "1"]), /readiness/);
  assert.throws(() => shortOptions("quick", ["--transport-readiness-bytes", "2048"]), /readiness/);
});

test("opaque transport scope isolates Gate B from downstream optical acceptance", () => {
  const args = ["--event", "core-transport", "--frames", "32", "--size", "1920x1080", "--scene", "hello-standard", "--pose", "atrium"];
  assert.equal(shortOptions("quick", [...args, "--transport-scope", "opaque"])["transport-scope"], "opaque");
  assert.equal(shortOptions("quick", [...args, "--transport-scope", "reflection"])["transport-scope"], "reflection");
  assert.equal(shortOptions("quick", [...args, "--transport-scope", "full"])["transport-scope"], "full");
  assert.throws(() => shortOptions("quick", [...args, "--transport-scope", "optical"]), /transport-scope/);
  assert.throws(() => shortOptions("quick", ["--transport-scope", "opaque"]), /transport-scope/);
});

test("core baseline fixes real natural grid/trajectory and only resumes missing diagnostics",()=>{
  const args=["--event","core-baseline","--frames","32","--size","1920x1080","--scene","hello-standard","--pose","atrium"];
  assert.equal(shortOptions("quick",[...args,"--scale","0.67"]).event,"core-baseline");
  assert.equal(shortOptions("quick",[...args,"--scale","1","--mode","baseline-diagnostics"]).mode,"baseline-diagnostics");
  for(const override of [["--frames","16"],["--size","640x360"],["--scale","0.5"],["--mode","counts"]])
    assert.throws(()=>shortOptions("quick",[...args,...override]));
  assert.throws(()=>shortOptions("quick",["--mode","baseline-diagnostics"]),/requires core-baseline/);
});
