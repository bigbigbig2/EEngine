import assert from "node:assert/strict";
import { viewGeometrySelectionWgsl } from "../../.test-dist/shaders/view_geometry_selection.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { packWorldViewFixture } from "./world-view-instance-fixture.mjs";
import { GPU_INSTANCE_RECORD_OFFSETS as INSTANCE, GPU_INSTANCE_RECORD_STRIDE } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { packHierarchyViewUniform } from "../../.test-dist/render/GeometryViewUniform.js";
import { SHADOW_TILE_DOMAIN_BYTES } from "../../.test-dist/shaders/shadow_tile_domain.js";

/** Actual production select_groups over independent task x cluster identities.
 * The same dirty output is reused across full, partial, invalid and empty runs.
 * No frozen shader ABI, raster tolerance or CPU-selected visibility is used. */
export async function runViewGeometryGroupExtentGpuOracle(device) {
  const owned = [];
  const make = (value, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) => {
    const buffer = device.createBuffer({ size: typeof value === "number" ? value : value.byteLength, usage });
    owned.push(buffer);
    if (typeof value !== "number") device.queue.writeBuffer(buffer, 0, value);
    return buffer;
  };
  const layout = entries => device.createBindGroupLayout({ entries: entries.map(([binding, type]) => ({
    binding, visibility: GPUShaderStage.COMPUTE, buffer: { type }
  })) });
  const bind = (layout, buffers) => device.createBindGroup({ layout,
    entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) });
  const tasksCount = 17, nodeCapacity = 32;
  try {
    const metadata = new Uint32Array(136);
    metadata.set([8, 1, 1, 136, 16, 32, 36, 68, 72, 84, 108, 116, 8192]);
    metadata.set([7, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1], 16);
    metadata.set([0, 7, 0, 0], 32);
    metadata.set([0, 1, 0, 1, 0, 1], 36 + 18);
    new Float32Array(metadata.buffer)[72 + 3] = 1;
    metadata[72 + 11] = 1;
    metadata.set([0, 0, 8192, 0x100], 84);
    metadata.set([4, 0, 7, 8192, 1, 128, 9, 0], 108);
    const heap = new Uint32Array(129 * 20);
    heap[0] = 129;
    const bankWords = new Uint32Array(2048);
    for (let cluster = 0; cluster < 128; cluster++) {
      const at = (cluster + 1) * 20;
      heap.set([0, 0, 0, 3 | (1 << 8), 3, 0, 0, 0, cluster, 0, 9], at);
      new Float32Array(heap.buffer).set([-0.5, -0.5, 0, 0.5, 0.5, 0], at + 12);
      bankWords[(64 + cluster * 44 + 12) / 4] = 0xffffffff;
    }
    const frames = new Uint8Array(tasksCount * GPU_INSTANCE_RECORD_STRIDE);
    const frameView = new DataView(frames.buffer);
    for (let task = 0; task < tasksCount; task++) {
      const at = task * GPU_INSTANCE_RECORD_STRIDE;
      frameView.setUint32(at + INSTANCE.geometry_generation, 7, true);
      frameView.setUint32(at + INSTANCE.flags, 1, true);
      new Float32Array(frames.buffer, at + INSTANCE.current_affine, 12).set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    }
    const packed = packWorldViewFixture(frames, 1);
    const world = make(packed.world);
    const tasks = new Uint32Array(16 + nodeCapacity * 12);
    tasks[2] = tasksCount;
    for (let task = 0; task < tasksCount; task++) tasks.set([task, 0, 0, 0], 16 + nodeCapacity * 8 + task * 4);
    const settings = new Uint32Array(32);
    settings.set([0, tasksCount, tasksCount * 128, 0]);
    settings.set([0, 1, 0, 0], 4);
    settings[8] = 1;
    settings.set([nodeCapacity, 0, 0, 0], 28);
    const view = packHierarchyViewUniform({ kind: "orthographic", cameraPosition: [0, 0, 2],
      viewportHeight: 256, verticalWorldSize: 2, frustumPlanes: Array.from({ length: 6 }, () => [0, 0, 0, 1]) },
    2, tasksCount, tasksCount, 1, false, 65535, { pageDemandMaskWordCount: 1 });
    const output = make(VIEW_GEOMETRY_CONTROL_BYTES + tasksCount * 128 * 8);
    const meta = make(metadata), seeds = make(tasks), bank = make(bankWords);
    const selectionLayout = layout([[0, "uniform"], [1, "uniform"], [2, "read-only-storage"], [3, "read-only-storage"],
      [4, "read-only-storage"], [5, "storage"], [6, "storage"], [7, "storage"],
      ...[8, 9, 10, 11, 30].map(binding => [binding, "read-only-storage"])]);
    const selectionBuffers = [make(view, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      make(settings, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST), meta, make(heap), make(packed.view),
      seeds, output, make(64), bank, bank, bank, bank];
    const selection = device.createBindGroup({ layout: selectionLayout, entries: [
      ...selectionBuffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
      { binding: 30, resource: { buffer: world } }
    ] });
    const hzbLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: 4, texture: { sampleType: "unfilterable-float" } },
      ...[1, 2].map(binding => ({ binding, visibility: 4, buffer: { type: "storage" } })),
      { binding: 3, visibility: 4, buffer: { type: "read-only-storage" } }
    ] });
    const hzb = device.createTexture({ size: [1, 1], format: "r32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    owned.push(hzb);
    device.queue.writeTexture({ texture: hzb }, new Float32Array([0]), {}, [1, 1]);
    const hzbGroup = device.createBindGroup({ layout: hzbLayout, entries: [
      { binding: 0, resource: hzb.createView() }, { binding: 1, resource: { buffer: make(64) } },
      { binding: 2, resource: { buffer: make(20) } },
      { binding: 3, resource: { buffer: make(SHADOW_TILE_DOMAIN_BYTES) } }
    ] });
    const module = device.createShaderModule({ code: viewGeometrySelectionWgsl(4) });
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [selectionLayout, hzbLayout] }),
      compute: { module, entryPoint: "select_groups" }
    });
    const inspection = make(output.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const results = [];
    for (const clusters of [128, 1, 7, 8, 9, 31, 32, 127, 0, 129, 1]) {
      metadata[84 + 7] = clusters;
      device.queue.writeBuffer(meta, 0, metadata);
      const encoder = device.createCommandEncoder();
      encoder.clearBuffer(output);
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline); pass.setBindGroup(0, selection); pass.setBindGroup(1, hzbGroup);
      pass.dispatchWorkgroups(Math.ceil(tasksCount / 8)); pass.end();
      encoder.copyBufferToBuffer(output, 0, inspection, 0, output.size);
      device.queue.submit([encoder.finish()]);
      await inspection.mapAsync(GPUMapMode.READ);
      const actual = new Uint32Array(inspection.getMappedRange());
      const valid = clusters >= 1 && clusters <= 128;
      assert.equal(actual[1], valid ? 0 : 4);
      assert.equal(actual[0], valid ? tasksCount * clusters : 0);
      assert.equal(actual[15], valid ? tasksCount * clusters * 3 : 0);
      const seen = new Set();
      for (let ref = 0; ref < actual[0]; ref++) {
        const at = VIEW_GEOMETRY_CONTROL_BYTES / 4 + ref * 2;
        assert.ok(actual[at] < tasksCount);
        assert.ok(actual[at + 1] >= 1 && actual[at + 1] <= clusters);
        seen.add(`${actual[at]}/${actual[at + 1]}`);
      }
      assert.equal(seen.size, actual[0]);
      results.push({ clusters, status: actual[1], refs: actual[0] });
      inspection.unmap();
    }
    return { status: "passed", tasks: tasksCount, results, partialWorkgroup: true, invalidThenRetry: true };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const resource of owned) resource.destroy();
  }
}
