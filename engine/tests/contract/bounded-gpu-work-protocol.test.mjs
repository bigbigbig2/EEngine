import assert from "node:assert/strict";
import test from "node:test";

import { planBoundedGpuWorkStream } from "../oracle/reference/retired-BoundedGpuWorkProtocol.mjs";
const limits = { maxBufferBytes: 1 << 20, maxStorageBindingBytes: 1 << 20 };

test("bounded stream rejects missing GPU closure and unsafe capacity", () => {
  const base = {
    name: "test",
    producer: "GPU producer",
    gpuConsumer: "GPU consumer",
    elementAbi: "test/v1",
    capacity: 8,
    elementBytes: 4,
    prefixBytes: 16,
    counters: ["attempted", "written", "overflow"],
    overflow: "suppress-indirect-output",
    execution: "dispatch-indirect",
    ...limits
  };
  assert.throws(() => planBoundedGpuWorkStream({ ...base, gpuConsumer: "" }), /gpuConsumer/);
  assert.throws(() => planBoundedGpuWorkStream({ ...base, counters: ["written", "overflow"] }), /attempted/);
  assert.throws(() => planBoundedGpuWorkStream({ ...base, capacity: 1 << 20 }), /maxBufferSize/);
});
