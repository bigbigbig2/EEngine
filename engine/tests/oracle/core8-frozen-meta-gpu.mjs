import assert from "node:assert/strict";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";

export async function runCore8FrozenMetaGpu(device) {
  const buffers = [];
  const buffer = (size, usage, values) => {
    const result = device.createBuffer({ size, usage, mappedAtCreation: Boolean(values) });
    buffers.push(result);
    if (values) {
      new Uint32Array(result.getMappedRange()).set(values);
      result.unmap();
    }
    return result;
  };
  const source = (words, first) => buffer(words * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, [first]);
  const opticsA = source(12, 101), opticsB = source(12, 201), opticsC = source(24, 301);
  const ommA = source(4, 102), ommB = source(8, 302);
  const accounting = new ResourceAccounting();
  const query = Object.assign(Object.create(GiSceneQuery.prototype), {
    device, accounting, owner: "Core8 probe", maximumBytes: 16384,
    handles: new Map(), buffers: [], coreMetaSnapshots: [], coreMetaRevision: 1, coreMetaCommand: null,
    top: source(16, 1), instanceCwbvh: source(4, 2),
    source: { count: 17, sourceSnapshot: source(12, 3), records: source(16, 4) },
    leases: [{ banks: [source(9, 5)] }], directories: source(4, 6), empty: source(4, 7), physToOrdinal: source(4, 8),
    clusterHeadersEnabled: true, clusterHeaderWordOffset: 0, outerClusterCount: 1,
    cwbvh8Nodes: source(20, 9), cwbvh8Leaves: source(4, 10),
    index: { primitives: 19 }, physToOrdinalCount: 4, leafCount: 32,
    shadowOpticsBuffer: opticsA, shadowOmmWords: ommA, shadowOpticsEpochValue: 1, shadowOmmEpochValue: 1,
    observe() {}, ensureTopLevelBuilt() {}
  });
  const read = (binding, type = "read-only-storage") => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } });
  const shadow = device.createBindGroupLayout({ entries: [read(0), read(1), read(2), read(3), read(4, "uniform")] });
  const shade = device.createBindGroupLayout({ entries: [read(0), read(1), read(2, "uniform")] });
  const outputLayout = device.createBindGroupLayout({ entries: [read(0, "storage")] });
  const pipeline = async layout => {
    const shadowPath = layout === shadow;
    const code = `
@group(0) @binding(${shadowPath ? 3 : 1}) var<storage, read> arena: array<u32>;
@group(0) @binding(${shadowPath ? 4 : 2}) var<uniform> cfg: array<vec4u, 5>;
@group(1) @binding(0) var<storage, read_write> out: array<vec4u>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  out[id.x] = vec4u(arena[cfg[2].x], arena[cfg[2].y], cfg[3].w, arena[cfg[1].x]);
}
`;
    return device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [layout, outputLayout] }),
      compute: { module: device.createShaderModule({ code }), entryPoint: "main" } });
  };
  const shadowPipe = await pipeline(shadow), shadePipe = await pipeline(shade);
  let copies=0,copyBytes=0;
  const enter = () => {
    const encoder = device.createCommandEncoder();
    const observers = [];
    return { encoder, device, observers,
      copyBufferToBuffer(...arguments_) { copies++;copyBytes+=arguments_[4];encoder.copyBufferToBuffer(...arguments_); },
      observeSubmission(observer) { observers.push(observer); }
    };
  };
  const overrides = [
    { optics: opticsA, ommWords: ommA, smoothNormals: true },
    { optics: opticsB, opticsEpoch: 1, ommWords: ommA, smoothNormals: false },
    { optics: opticsC, opticsEpoch: 1, ommWords: ommB, ommEpoch: 1, smoothNormals: true }
  ];
  const expected = [[101, 102, 19, 1], [201, 102, 0, 1], [301, 302, 19, 1]];
  const run = async (order, expectedCopies) => {
    const command = enter();
    const began = copies;
    const readback = buffer(order.length*16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const outputs = order.map(() => buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC));
    for (const [ordinal, index] of order.entries()) {
      const isShade = ordinal === 1;
      const group = isShade ? query.encodeInlineCore8ShadeGroup(command, shade, overrides[index]) :
        query.encodeInlineCore8ShadowGroup(command, shadow, overrides[index]);
      assert.ok(group);
      const pass = command.encoder.beginComputePass();
      pass.setPipeline(isShade ? shadePipe : shadowPipe);
      pass.setBindGroup(0, group);
      pass.setBindGroup(1, device.createBindGroup({ layout: outputLayout, entries: [{ binding: 0, resource: { buffer: outputs[ordinal] } }] }));
      pass.dispatchWorkgroups(1);
      pass.end();
      command.encoder.copyBufferToBuffer(outputs[ordinal], 0, readback, ordinal * 16, 16);
    }
    device.queue.submit([command.encoder.finish()]);
    const fence = device.queue.onSubmittedWorkDone();
    command.observers.forEach(observer => observer.submitted?.(fence));
    await readback.mapAsync(GPUMapMode.READ);
    const result = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    assert.deepEqual(result, order.flatMap(index => expected[index]));
    assert.equal(copies - began, expectedCopies);
    return result;
  };
  try {
    const forward = await run([0, 1, 2], 27);
    const reverse = await run([2, 0, 1], 0);
    query.invalidateTopLevel();
    const refreshed = await run([1, 2, 0], 12);
    const command = enter();
    const before = query.encodeInlineCore8ShadeGroup(command, shade, { optics: opticsA });
    const update = source(12, 401);
    const mutableOpts = buffer(48, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST, [501]);
    const initial = query.encodeInlineCore8ShadeGroup(command, shade, { optics: mutableOpts, opticsEpoch: 1 });
    command.copyBufferToBuffer(update, 0, mutableOpts, 0, 48);
    const next = query.encodeInlineCore8ShadowGroup(command, shadow, { optics: mutableOpts, opticsEpoch: 2 });
    const again = query.encodeInlineCore8ShadowGroup(command, shadow, { optics: mutableOpts, opticsEpoch: 1 });
    assert.equal(query.encodeInlineCore8ShadowGroup(command, shadow, { optics: mutableOpts }), null);
    const readback = buffer(64, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    for (const [i, [group, pipe]] of [[next, shadowPipe], [before, shadePipe], [again, shadowPipe], [initial, shadePipe]].entries()) {
      assert.ok(group);
      const out = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const pass = command.encoder.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, group);
      pass.setBindGroup(1, device.createBindGroup({ layout: outputLayout, entries: [{ binding: 0, resource: { buffer: out } }] }));
      pass.dispatchWorkgroups(1);
      pass.end();
      command.encoder.copyBufferToBuffer(out, 0, readback, i * 16, 16);
    }
    device.queue.submit([command.encoder.finish()]);
    const fence = device.queue.onSubmittedWorkDone();
    command.observers.forEach(observer => observer.submitted?.(fence));
    await readback.mapAsync(GPUMapMode.READ);
    const sameEncoder = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    assert.deepEqual(sameEncoder, [401, 102, 19, 1, 101, 102, 19, 1, 501, 102, 19, 1, 501, 102, 19, 1]);
    await fence;
    // New immutable source but identical arena layout, across submitted commands.
    const freshOptics=source(12,601);overrides.push({optics:freshOptics,opticsEpoch:3,ommWords:ommA,smoothNormals:true});expected.push([601,102,19,1]);
    const originalBudget=query.maximumBytes;query.maximumBytes=query.byteLength+80;
    assert.equal(query.canEncodeCoreMeta(freshOptics,ommA),true,"physically reusable Core8 arena must pass preflight at the exact budget");
    const opticalBefore=copyBytes,immutableOptics=await run([3],1),opticalBytes=copyBytes-opticalBefore;assert.equal(opticalBytes,48);
    query.maximumBytes=originalBudget;
    const freshOmm=source(4,701);overrides.push({optics:freshOptics,opticsEpoch:3,ommWords:freshOmm,ommEpoch:2,smoothNormals:true});expected.push([601,701,19,1]);
    const ommBefore=copyBytes,immutableOmm=await run([4],1),ommBytes=copyBytes-ommBefore;assert.equal(ommBytes,16);
    const resized=await run([2],9);
    return { forward, reverse, refreshed, sameEncoder, immutableOptics,immutableOmm,opticalBytes,ommBytes,resized,copies, allocatedBytes: query.byteLength };
  } finally {
    for (const item of [...buffers, ...query.buffers]) item.destroy();
  }
}
