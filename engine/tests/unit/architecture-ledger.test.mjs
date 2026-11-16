import assert from "node:assert/strict";
import test from "node:test";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { layoutLedger } from "../../../validation/labs/architecture-reconstruction/layout.mjs";
import { distribution, summarizeRun } from "../../../validation/labs/architecture-reconstruction/analyze.mjs";

test("resource event replay counts physical memory once across borrowers, slices and retirement", () => {
  const ledger = new ResourceAccounting();
  const physical = {};
  const input = { kind: "buffer", owner: "World", bytes: 1024 };
  const handle = ledger.created(input, physical);
  assert.equal(ledger.created(input, physical), handle);
  ledger.beginRecording(32);
  ledger.recordRelation(handle, "Camera");
  ledger.recordRelation(handle, "Shadow", 256, 512);
  ledger.setRetired(handle, true);
  ledger.setRetired(handle, true);
  const candidate = ledger.created({ kind: "buffer", owner: "World", bytes: 2048 });
  ledger.destroyed(handle);
  ledger.setRetired(candidate, true);
  ledger.setRetired(candidate, false);
  ledger.destroyed(candidate);
  const recording = ledger.endRecording();
  const rows = new Map(recording.initial.map((r) => [r.id, { bytes: r.bytes, retired: r.retired }]));
  for (const event of recording.events) {
    if (event.action === "created") rows.set(event.resourceId, { bytes: event.bytes, retired: false });
    if (event.action === "destroyed") rows.delete(event.resourceId);
    if (event.action === "retired") rows.get(event.resourceId).retired = true;
    if (event.action === "reactivated") rows.get(event.resourceId).retired = false;
    assert.equal([...rows.values()].reduce((n, r) => n + r.bytes, 0), event.totalBytes);
    assert.equal([...rows.values()].filter((r) => r.retired).reduce((n, r) => n + r.bytes, 0), event.retiredBytes);
  }
  assert.equal(recording.droppedEvents, 0);
  assert.equal(recording.events.filter((r) => r.action === "retired").length, 2);
  assert.equal(ledger.snapshot().peakBytes, 3072);
  assert.equal(ledger.snapshot().totalBytes, 0);
  assert.throws(() => ledger.recordRelation(handle, "dead"));
});

test("bounded resource recording reports loss rather than silently claiming complete memory history", () => {
  const ledger = new ResourceAccounting();
  ledger.beginRecording(1);
  const handle = ledger.created({ kind: "buffer", owner: "Test", bytes: 4 });
  assert.throws(() => ledger.recordRelation(handle, "bad", 2, 4));
  ledger.destroyed(handle);
  const r = ledger.endRecording();
  assert.equal(r.events.length, 1);
  assert.equal(r.droppedEvents, 1);
  assert.throws(() => ledger.endRecording());
});

test("graph byte peak follows executable simultaneous lifetimes and excludes culled allocations", () => {
  const graph = new FrameGraph("bytes");
  const a = graph.add("a", {}, () => {});
  const x = a.create("x", { kind: "transient_buffer", size: 100 });
  const b = graph.add("b", {}, () => {});
  b.read(x);
  const y = b.create("y", { kind: "transient_texture", width: 4, height: 4, format: "rgba16float" });
  const c = graph.add("c", {}, () => {});
  c.read(y); c.make_side_effect();
  graph.add("culled", {}, () => {}).create("cold", { kind: "transient_buffer", size: 100000 });
  graph.compile();
  assert.equal(graph.evidence().transientLogicalBytePeak, 228);
  assert.equal(graph.evidence().transientUnknownSizeCount, 0);
  assert.equal(graph.evidence().transientResourcePeak, 2);
});

test("design capacity checks do not claim shader or large allocation qualification", () => {
  const limits = { minStorageBufferOffsetAlignment: 256, maxBufferSize: 128 * 1024 ** 2,
    maxStorageBufferBindingSize: 128 * 1024 ** 2, maxSampledTexturesPerShaderStage: 16,
    maxStorageBuffersPerShaderStage: 16 };
  const ledger = layoutLedger(limits);
  assert.ok(ledger.banks.every((r) => !r.aggregateCapacityFits));
  assert.equal(ledger.fusedDirectional.fitsTextureCount, false);
  assert.equal(ledger.kind, "design-only");
  assert.equal(distribution([]).p95, null);
  assert.equal(summarizeRun({ targetMatched: false, windows: [], errors: [] }).qualification,
    "not qualified for requested target");
});
