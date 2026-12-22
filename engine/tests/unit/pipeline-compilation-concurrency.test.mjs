import test from "node:test";
import assert from "node:assert/strict";
import {
  PIPELINE_COMPILATION_MAX_CONCURRENCY,
  PIPELINE_COMPILATION_MIN_CONCURRENCY,
  PipelineCompilationQueue,
  PipelineDeviceDestroyedError,
  pipelineCompilationConcurrency,
} from "../../.test-dist/gpu/PipelineCompilationQueue.js";

test("explicit device destruction cancels pending compilation without masking real loss", async () => {
  for (const reason of ["destroyed", "unknown"]) {
    const lost = Promise.withResolvers();
    const queue = PipelineCompilationQueue.forDevice({ lost: lost.promise });
    const job = queue.run(() => new Promise(() => {}));
    lost.resolve({ reason, message: "test" });
    const expected = (error) => error instanceof Error && (error instanceof PipelineDeviceDestroyedError) === (reason === "destroyed");
    await assert.rejects(job, expected);
    await assert.rejects(queue.run(() => Promise.resolve()), expected);
  }
});

test("pipeline compile credits follow the host CPU within fixed bounds", () => {
  assert.equal(PIPELINE_COMPILATION_MIN_CONCURRENCY, 4);
  assert.equal(PIPELINE_COMPILATION_MAX_CONCURRENCY, 8);
  assert.equal(pipelineCompilationConcurrency(2), 4);
  assert.equal(pipelineCompilationConcurrency(8), 4);
  assert.equal(pipelineCompilationConcurrency(12), 6);
  assert.equal(pipelineCompilationConcurrency(16), 8);
  assert.equal(pipelineCompilationConcurrency(64), 8);
  assert.equal(pipelineCompilationConcurrency(13.9), 6);
});

test("invalid processor counts use the default host size", () => {
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(pipelineCompilationConcurrency(value), 4);
  }
});
