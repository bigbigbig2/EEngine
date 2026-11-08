import assert from "node:assert/strict";
import { VIEW_GEOMETRY_WINDOW_WGSL } from "../../.test-dist/shaders/view_geometry_window.js";

/** Independent patterned references exercise the real bounded-copy loop at
 * full packet and control-queue capacity, including non-multiple tails. */
export async function runViewGeometryWindowGpuOracle(device) {
  const owned = [];
  const make = (size, usage) => {
    const buffer = device.createBuffer({ size, usage });
    owned.push(buffer);
    return buffer;
  };
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const source = make(64 + 1048576 * 8, storage);
  const packet = make(64 + 65536 * 8, storage);
  const settings = make(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const read = make(packet.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const module = device.createShaderModule({ code: VIEW_GEOMETRY_WINDOW_WGSL });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto", compute: { module, entryPoint: "publish_window" }
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [settings, source, packet].map((buffer, binding) => ({ binding, resource: { buffer } }))
  });
  const input = new Uint32Array(source.size / 4);
  input[2] = 97;
  input[10] = 1234567;
  for (let index = 0; index < 1048576; index++) {
    input[16 + index * 2] = (index * 17 + 3) >>> 0;
    input[17 + index * 2] = (index * 31 + 7) >>> 0;
  }
  let windows = 0, checkedRefs = 0;
  try {
    for (const capacity of [16384, 65536]) {
    for (const count of [0, 1, capacity - 1, capacity, capacity + 1, 1048576]) {
      input[0] = count;
      device.queue.writeBuffer(source, 0, input);
      for (let first = 0; first <= count; first += capacity) {
        device.queue.writeBuffer(settings, 0, new Uint32Array([first, capacity, 0, 0]));
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(16);
        pass.end();
        encoder.copyBufferToBuffer(packet, 0, read, 0, read.size);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const actual = new Uint32Array(read.getMappedRange());
        const expected = Math.min(capacity, count - first);
        assert.equal(actual[0], expected);
        assert.equal(actual[2], 97);
        assert.equal(actual[10], 1234567, "window publication must retain cumulative completion facts");
        for (let local = 0; local < expected; local++) {
          assert.equal(actual[16 + local * 2], ((first + local) * 17 + 3) >>> 0);
          assert.equal(actual[17 + local * 2], ((first + local) * 31 + 7) >>> 0);
        }
        checkedRefs += expected;
        windows++;
        read.unmap();
      }
    }
    }
    return { pass: true, windows, checkedRefs, packetCapacities: [16384, 65536], queueCapacity: 1048576 };
  } finally {
    for (const buffer of owned) buffer.destroy();
  }
}
