import assert from "node:assert/strict";
import {
  VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET,
  VIEW_GEOMETRY_WINDOW_COPY_GROUPS,
  VIEW_GEOMETRY_WINDOW_WGSL
} from "../../.test-dist/shaders/view_geometry_window.js";
import { VIEW_GEOMETRY_CONTROL_BYTES, VIEW_GEOMETRY_WGSL, viewGeometryWideCounterAdd, viewGeometryControlSnapshot } from "../../.test-dist/gpu/ViewGeometryAbi.js";

/** Independent patterned references exercise the production prepare + indirect
 * copy pair at full packet and control-queue capacity, including non-multiple
 * tails, the previous-window commit, and zero copy workgroups past the count. */
export async function runViewGeometryWindowGpuOracle(device) {
  const owned = [];
  const make = (size, usage) => {
    const buffer = device.createBuffer({ size, usage });
    owned.push(buffer);
    return buffer;
  };
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const headerWords = VIEW_GEOMETRY_CONTROL_BYTES / 4;
  const source = make(VIEW_GEOMETRY_CONTROL_BYTES + 1048576 * 8, storage);
  const packet = make(VIEW_GEOMETRY_CONTROL_BYTES + 65536 * 8, storage);
  const settings = make(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const args = make(VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET + 16,
    GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const read = make(packet.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const readArgs = make(16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const module = device.createShaderModule({ code: VIEW_GEOMETRY_WINDOW_WGSL });
  const entry = (binding, type) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } });
  const windowLayout = device.createBindGroupLayout({
    entries: [entry(0, "uniform"), entry(1, "storage"), entry(2, "storage")]
  });
  const dispatchLayout = device.createBindGroupLayout({ entries: [entry(0, "storage")] });
  const prepare = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [windowLayout, dispatchLayout] }),
    compute: { module, entryPoint: "prepare_window" }
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [windowLayout] }),
    compute: { module, entryPoint: "publish_window" }
  });
  const group = device.createBindGroup({
    layout: windowLayout,
    entries: [settings, source, packet].map((buffer, binding) => ({ binding, resource: { buffer } }))
  });
  const argsGroup = device.createBindGroup({ layout: dispatchLayout, entries: [{ binding: 0, resource: { buffer: args } }] });
  const input = new Uint32Array(source.size / 4);
  input[2] = 97;
  input[10] = 1234567;
  input[18] = 3;
  for (let index = 0; index < 1048576; index++) {
    input[headerWords + index * 2] = (index * 17 + 3) >>> 0;
    input[headerWords + 1 + index * 2] = (index * 31 + 7) >>> 0;
  }
  let windows = 0, checkedRefs = 0, emptyWindows = 0;
  try {
    for (const capacity of [16384, 65536]) {
    for (const count of [0, 1, capacity - 1, capacity, capacity + 1, 1048576]) {
      input[0] = count;
      device.queue.writeBuffer(source, 0, input);
      for (let first = 0; first <= count; first += capacity) {
        device.queue.writeBuffer(settings, 0, new Uint32Array([first, capacity, 0, 0]));
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setBindGroup(0, group);
        pass.setBindGroup(1, argsGroup);
        pass.setPipeline(prepare);
        pass.dispatchWorkgroups(1);
        pass.setPipeline(pipeline);
        pass.dispatchWorkgroupsIndirect(args, VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET);
        pass.end();
        encoder.copyBufferToBuffer(packet, 0, read, 0, read.size);
        encoder.copyBufferToBuffer(args, VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET, readArgs, 0, 16);
        device.queue.submit([encoder.finish()]);
        await Promise.all([read.mapAsync(GPUMapMode.READ), readArgs.mapAsync(GPUMapMode.READ)]);
        const actual = new Uint32Array(read.getMappedRange());
        const expected = Math.min(capacity, count - first);
        const grid = new Uint32Array(readArgs.getMappedRange().slice(0));
        readArgs.unmap();
        assert.deepEqual([...grid.subarray(0, 3)],
          [Math.min(VIEW_GEOMETRY_WINDOW_COPY_GROUPS, Math.ceil(expected / 64)), 1, 1],
          "copy grid must follow the GPU-known count; empty windows dispatch zero workgroups");
        if (expected === 0) emptyWindows++;
        assert.equal(actual[0], expected);
        assert.equal(actual[2], 97);
        assert.equal(actual[10], 1234567, "window publication must retain cumulative completion facts");
        assert.equal(actual[18], 3, "wide diagnostics must survive every window including empty tails");
        for (let local = 0; local < expected; local++) {
          assert.equal(actual[headerWords + local * 2], ((first + local) * 17 + 3) >>> 0);
          assert.equal(actual[headerWords + 1 + local * 2], ((first + local) * 31 + 7) >>> 0);
        }
        checkedRefs += expected;
        windows++;
        read.unmap();
      }
    }
    }
    const wideModule = device.createShaderModule({ code: `${VIEW_GEOMETRY_WGSL}
      @group(0) @binding(0) var<storage, read_write> output: ViewClusterQueue;
      @compute @workgroup_size(64) fn carry() {
        ${viewGeometryWideCounterAdd("output", "emitted_triangles", "127u")}
        ${viewGeometryWideCounterAdd("output", "selected_vertices", "256u")}
      }` });
    const widePipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: wideModule, entryPoint: "carry" } });
    const initial = new Uint32Array(headerWords);
    initial[2] = 97;
    initial[10] = initial[15] = 0xfffffff0;
    initial[18] = 3;
    initial[19] = 2;
    device.queue.writeBuffer(packet, 0, initial);
    const wideGroup = device.createBindGroup({ layout: widePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: packet } }] });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(widePipeline); pass.setBindGroup(0, wideGroup); pass.dispatchWorkgroups(1); pass.end();
    encoder.copyBufferToBuffer(packet, 0, read, 0, VIEW_GEOMETRY_CONTROL_BYTES);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const wide = viewGeometryControlSnapshot(read.getMappedRange(0, VIEW_GEOMETRY_CONTROL_BYTES).slice(0));
    read.unmap();
    assert.equal(wide.emittedTriangles, 3 * 2 ** 32 + 0xfffffff0 + 64 * 127);
    assert.equal(wide.selectedVertices, 2 * 2 ** 32 + 0xfffffff0 + 64 * 256);
    assert.equal(wide.generation, 97);
    return { pass: true, windows, emptyWindows, checkedRefs, wideCounters: wide, packetCapacities: [16384, 65536], queueCapacity: 1048576 };
  } finally {
    for (const buffer of owned) buffer.destroy();
  }
}
