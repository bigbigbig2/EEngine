import assert from "node:assert/strict";
import test from "node:test";

const { GeometryPageSchedulerV1 } = await import("../../.test-dist/gpu/GeometryPageScheduler.js");

test("adaptive scheduler stays within caps and throttles stable high-pressure frames", () => {
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 8,
    maxInFlightBytes: 8 * 1024 * 1024,
    maxUploadBytesPerFrame: 4 * 1024 * 1024,
    minConcurrentReads: 1,
    minInFlightBytes: 262144,
    minUploadBytesPerFrame: 262144,
  });
  const cap = scheduler.budget();
  const stable = scheduler.setPressure({
    cameraState: "stable",
    gpuPressure: 0.9,
    frameTimeMs: 30,
    targetFrameTimeMs: 16.67,
    ioThroughputBytesPerSecond: 4 * 1024 * 1024,
  });
  assert.ok(stable.maxConcurrentReads < cap.maxConcurrentReads);
  assert.ok(stable.maxInFlightBytes < cap.maxInFlightBytes);
  assert.ok(stable.maxUploadBytesPerFrame < cap.maxUploadBytesPerFrame);
  assert.ok(stable.maxConcurrentReads >= 1);
  assert.ok(scheduler.evidence().adaptive.throttledFrames >= 1);
});

test("camera cuts preserve IO supply while GPU pressure independently limits uploads", () => {
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 4,
    maxInFlightBytes: 2 * 1024 * 1024,
    maxUploadBytesPerFrame: 1024 * 1024,
  });
  const cap = scheduler.budget();
  const cut = scheduler.setPressure({
    cameraState: "cut",
    gpuPressure: 1,
    frameTimeMs: 100,
    targetFrameTimeMs: 16.67,
  });
  assert.equal(cut.maxConcurrentReads, cap.maxConcurrentReads);
  assert.equal(cut.maxInFlightBytes, cap.maxInFlightBytes);
  assert.ok(cut.maxUploadBytesPerFrame > 0);
  assert.ok(cut.maxUploadBytesPerFrame < cap.maxUploadBytesPerFrame);
  assert.equal(scheduler.evidence().adaptive.cameraCutBursts, 1);
});

test("pressure validation rejects invalid values", () => {
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: 262144,
    maxUploadBytesPerFrame: 262144,
  });
  assert.throws(() => scheduler.setPressure({ gpuPressure: 2 }), /gpuPressure/);
  assert.throws(() => scheduler.setPressure({ frameTimeMs: -1 }), /frame time/);
  assert.throws(() => scheduler.setPressure({ cameraState: "invalid" }), /camera state/);
});

test("IO and GPU credits react independently and recover slowly", () => {
  const options = {
    maxConcurrentReads: 4,
    maxInFlightBytes: 8 * 1024 * 1024,
    maxUploadBytesPerFrame: 4 * 1024 * 1024,
  };
  const scheduler = new GeometryPageSchedulerV1(options);
  const cap = scheduler.budget();
  const gpu = scheduler.setPressure({ gpuPressure: 1 });
  assert.equal(gpu.maxConcurrentReads, cap.maxConcurrentReads);
  assert.equal(gpu.maxInFlightBytes, cap.maxInFlightBytes);
  assert.ok(gpu.maxUploadBytesPerFrame < cap.maxUploadBytesPerFrame);
  const recovering = scheduler.setPressure({});
  assert.ok(recovering.maxUploadBytesPerFrame > gpu.maxUploadBytesPerFrame);
  assert.ok(recovering.maxUploadBytesPerFrame < cap.maxUploadBytesPerFrame);
  const other = new GeometryPageSchedulerV1(options);
  const io = other.setPressure({ ioThroughputBytesPerSecond: 0 });
  assert.equal(io.maxUploadBytesPerFrame, cap.maxUploadBytesPerFrame);
  assert.ok(io.maxConcurrentReads > 1 && io.maxConcurrentReads < cap.maxConcurrentReads);
});

test("a steadily slow scene is not throttled; only a spike against its own cadence is", () => {
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 4,
    maxInFlightBytes: 8 * 1024 * 1024,
    maxUploadBytesPerFrame: 4 * 1024 * 1024,
  });
  const cap = scheduler.budget();
  // 40 ms is far slower than 60 Hz, but it is this scene's steady cadence.
  for (let frame = 0; frame < 32; frame++) {
    const budget = scheduler.setPressure({ cameraState: "stable", frameTimeMs: 40 });
    assert.equal(budget.maxUploadBytesPerFrame, cap.maxUploadBytesPerFrame);
  }
  assert.equal(scheduler.evidence().adaptive.lastPressure.framePressure, 0);
  assert.equal(scheduler.evidence().adaptive.throttledFrames, 0);
  // 120 ms is three times the steady median: a real spike.
  const spike = scheduler.setPressure({ cameraState: "stable", frameTimeMs: 120 });
  assert.ok(scheduler.evidence().adaptive.lastPressure.framePressure > 0.35);
  assert.ok(spike.maxUploadBytesPerFrame < cap.maxUploadBytesPerFrame);
  // Too few samples give no baseline and therefore no relative pressure.
  const fresh = new GeometryPageSchedulerV1({
    maxConcurrentReads: 4,
    maxInFlightBytes: 8 * 1024 * 1024,
    maxUploadBytesPerFrame: 4 * 1024 * 1024,
  });
  fresh.setPressure({ frameTimeMs: 200 });
  assert.equal(fresh.evidence().adaptive.lastPressure.framePressure, 0);
  // An explicit target keeps the absolute contract.
  fresh.setPressure({ frameTimeMs: 30, targetFrameTimeMs: 16.67 });
  assert.ok(fresh.evidence().adaptive.lastPressure.framePressure > 0);
});
