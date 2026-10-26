import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyGpuSubmitLabel,
  submitGpuCommands,
  gpuQueueFacts,
  writeGpuBuffer,
  gpuBufferWriteByteLength,
  gpuTextureWriteBytes
} from "../../.test-dist/gpu/GpuQueueEvidence.js";

test("multi-Product publication submit has an explicit GPU owner", () => {
  assert.equal(classifyGpuSubmitLabel("Renderer/GpuRenderWorld/multi-product-append"), "tool");
});

test("successful issued serials belong to the queue; rejected submits and other queues do not alias", () => {
  let fail = false;
  const device = {
    queue: {
      submit() {
        if (fail) {
          throw new Error("submit rejected");
        }
      }
    }
  };
  assert.equal(submitGpuCommands(device, "Renderer/visibility-frame", []).serial, 1);
  fail = true;
  assert.throws(() => submitGpuCommands(device, "Renderer/visibility-frame", []), /rejected/);
  assert.equal(gpuQueueFacts(device.queue).serial, 1);
  fail = false;
  assert.equal(submitGpuCommands(device, "GraphicsContext/one-shot-maintenance", []).serial, 2);
  assert.equal(submitGpuCommands({ queue: { submit() {} } }, "Renderer/visibility-frame", []).serial, 1);
});

test("upload facts distinguish TypedArray elements, DataView bytes and unknown/padded texture footprints", () => {
  assert.equal(gpuBufferWriteByteLength(new Uint16Array(8), 2, 4), 8);
  assert.equal(gpuBufferWriteByteLength(new Uint32Array(8), 2), 24);
  assert.equal(gpuBufferWriteByteLength(new DataView(new ArrayBuffer(32)), 4, 8), 8);
  const queue = { writeBuffer() {} };
  writeGpuBuffer(queue, "unframed", {}, 0, new Uint32Array(4), 1, 2);
  assert.equal(gpuQueueFacts(queue).uploadBytes, 8);
  assert.deepEqual(
    gpuTextureWriteBytes(
      { texture: { format: "bc1-rgba-unorm" } },
      { bytesPerRow: 64, rowsPerImage: 4 },
      [8, 8, 2]
    ),
    { logicalBytes: 64, sourceFootprintBytes: 336 }
  );
  assert.equal(gpuTextureWriteBytes({ texture: { format: "depth24plus" } }, {}, [4, 4]), null);
});
