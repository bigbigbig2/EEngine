import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimFreshDirectory, inputFile, validatePerfCapture } from "../truth-lab/evidence.mjs";
import { findOracle, oracles, historicalOracles } from "../gpu-oracle/registry.mjs";

test("truth-lab remembers missing sources and refuses replacing partial/raw evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "truth-lab-test-"));
  try {
    const run = join(dir, "nested", "run");
    claimFreshDirectory(run);
    assert.throws(() => claimFreshDirectory(run), /EEXIST/);
    const path = join(run, "source");
    assert.equal(inputFile(path).status, "MISSING");
    writeFileSync(path, "abc");
    assert.equal(inputFile(path).sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("partial or invalid timestamps cannot qualify as a production observation", () => {
  const a = { capturedFrames: 2, completeGpuFrames: 2, hasTimestampQuery: true, frameSamples: { commandMs: [1,2] }, gpuCommandMs: { count: 2 } };
  assert.deepEqual(validatePerfCapture(a, 2), []);
  assert.ok(validatePerfCapture({...a, completeGpuFrames: 1}, 2).includes("complete-gpu-frame-count"));
  assert.ok(validatePerfCapture({...a, frameSamples: { commandMs: [1,NaN] }}, 2).includes("command-samples"));
  assert.ok(validatePerfCapture({...a, hasTimestampQuery: false}, 2).includes("timestamp-query-required"));
});
test("historical deleted-owner oracles stay distinct from current registered mechanisms", () => {
  assert.ok(historicalOracles.some(o => o.name === "transport-direct-estimator"));
  assert.ok(historicalOracles.length > 0);
  for (const o of historicalOracles) assert.equal(findOracle(o.name), null);
  assert.equal(new Set([...oracles,...historicalOracles].map(o => o.name)).size, oracles.length+historicalOracles.length);
  assert.ok(findOracle("wrf-production-state"));
});
