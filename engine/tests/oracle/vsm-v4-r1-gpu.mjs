import { VSM_DEPTH_BOUNDS_WGSL } from "../../.test-dist/shaders/vsm/vsm_depth_bounds.js";
import { VSM_INVALIDATION_WGSL } from "../../.test-dist/shaders/vsm/vsm_invalidation.js";
import { VSM_RECEIVER_DEMAND_WGSL } from "../../.test-dist/shaders/vsm/vsm_receiver_demand.js";
import { VSM_ALLOCATE_PAGES_WGSL } from "../../.test-dist/shaders/vsm/vsm_allocate_pages.js";
import { VSM_ATLAS_PAGE_CLEAR_WGSL } from "../../.test-dist/shaders/vsm/vsm_atlas_raster.js";
import { GPU_INSTANCE_RECORD_OFFSETS, packGpuInstanceRecords } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { VSM_DIMENSIONS_WORD, VSM_RESIDENCY_CONSTANT_BYTES } from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_WORK_WORDS } from "../../.test-dist/gpu/GpuVsmAdmissionAbi.js";
import { VSM_CASTER_SNAPSHOT_BYTES } from "../../.test-dist/shaders/vsm/vsm_depth_bounds.js";
import { packVsmProjection } from "../../.test-dist/render/vsm/VsmProjection.js";
import { vsmWorldPageEntryIndex, vsmEntriesPerClipLevel } from "../../.test-dist/render/vsm/VsmPageState.js";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};

export async function runVsmR1GpuOracle(device) {
  const retained = [];
  const buffer = (size, usage, data) => {
    const result = device.createBuffer({ size, usage, mappedAtCreation: data !== undefined });
    if (data !== undefined) {
      new Uint8Array(result.getMappedRange()).set(
        new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)
      );
      result.unmap();
    }
    retained.push(result);
    return result;
  };
  const inspect = async (source) => {
    const readback = buffer(source.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(source, 0, readback, 0, source.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const bytes = readback.getMappedRange().slice(0);
    readback.unmap();
    return bytes;
  };
  const compile = async (label, code) => {
    const module = device.createShaderModule({ label, code });
    const info = await module.getCompilationInfo();
    check(
      !info.messages.some((message) => message.type === "error"),
      `${label}: ${info.messages.map((message) => message.message).join("\n")}`
    );
    return module;
  };
  device.pushErrorScope("validation");
  try {
    for (const [label, code] of Object.entries({
      receiver: VSM_RECEIVER_DEMAND_WGSL,
      allocation: VSM_ALLOCATE_PAGES_WGSL,
      clear: VSM_ATLAS_PAGE_CLEAR_WGSL
    })) {
      await compile(label, code);
    }
    const boundsModule = await compile("depth", VSM_DEPTH_BOUNDS_WGSL);
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        ...[7, 8, 9, 10].map((binding) => ({
          binding,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" }
        }))
      ]
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const first = await device.createComputePipelineAsync({
      layout: pipelineLayout,
      compute: { module: boundsModule, entryPoint: "instance_bounds" }
    });
    const final = await device.createComputePipelineAsync({
      layout: pipelineLayout,
      compute: { module: boundsModule, entryPoint: "publish_depth" }
    });
    const matrix = [1, 0, 0.75, 0, -0.5, 2, -0.25, 0, 0, 0.3, -3, 0, 4, -2, 7, 1];
    const minimum = [-2, -3, -1],
      maximum = [1, 2, 4];
    const records = Array.from({ length: 130 }, (_, i) => ({
      geometryRecordIndex: 0,
      geometryGeneration: 1,
      materialHandle: 0,
      flags: i === 0 ? 7 : 5,
      debugId: i,
      boundsSphere: [0, 0, 0, 10],
      boundsMin: minimum,
      boundsMax: maximum,
      currentObjectToWorld: matrix,
      previousObjectToWorld: matrix
    }));
    const bytes = packGpuInstanceRecords(records);
    const instances = buffer(bytes.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, bytes);
    const constantsBytes = new ArrayBuffer(96);
    new Float32Array(constantsBytes).set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    new Uint32Array(constantsBytes).set([130, 130, 3, 1], 16);
    new Uint32Array(constantsBytes)[22] = 1;
    const constants = buffer(96, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, constantsBytes);
    const scratch = buffer(3 * 32, GPUBufferUsage.STORAGE);
    const product = buffer(48, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const snapshots = buffer(130 * VSM_CASTER_SNAPSHOT_BYTES, GPUBufferUsage.STORAGE);
    const sources = buffer(16, GPUBufferUsage.STORAGE);
    const damages = buffer(16 + 130 * 48, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const influences = buffer(32, GPUBufferUsage.STORAGE);
    const activeSlots = buffer(130 * 4, GPUBufferUsage.STORAGE, Uint32Array.from(records, (_, ordinal) => ordinal));
    const previous = buffer(VSM_CASTER_SNAPSHOT_BYTES, GPUBufferUsage.STORAGE);
    const ordinals = buffer(4, GPUBufferUsage.STORAGE);
    const group = device.createBindGroup({
      layout,
      entries: [constants, instances, scratch, product, snapshots, sources, damages, influences,
        activeSlots, previous, ordinals].map(
        (buffer, binding) => ({
          binding,
          resource: { buffer }
        })
      )
    });
    const reduce = async () => {
      const encoder = device.createCommandEncoder();
      encoder.clearBuffer(damages, 0, 16);
      for (const [pipeline, count] of [
        [first, 3],
        [final, 1]
      ]) {
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(count);
        pass.end();
      }
      device.queue.submit([encoder.finish()]);
      return [...new Float32Array(await inspect(product))];
    };
    const depth = await reduce();
    const corners = [];
    for (let corner = 0; corner < 8; corner++) {
      const p = minimum.map((value, axis) => (corner & (1 << axis) ? maximum[axis] : value));
      corners.push(matrix[2] * p[0] + matrix[6] * p[1] + matrix[10] * p[2] + matrix[14]);
    }
    const low = Math.min(...corners),
      high = Math.max(...corners);
    check(
      depth[3] === 1 && depth[0] < low && depth[1] > high,
      "GPU range must conservatively contain all independent eight-corner depths"
    );
    check(
      depth[8] === low && depth[9] === high && depth[10] === 1 && depth[11] === 1,
      "The observed caster interval must equal the independent corner interval"
    );
    const quantum = 2 ** Math.ceil(Math.log2(high - low + 0.02));
    check(depth[0] === (Math.floor((low - 0.01) / quantum) - 1) * quantum &&
      depth[1] === (Math.ceil((high + 0.01) / quantum) + 1) * quantum,
      "Published cache depth must use the declared guard-band quantization");
    new DataView(bytes.buffer, bytes.byteOffset).setFloat32(GPU_INSTANCE_RECORD_OFFSETS.bounds_min, NaN, true);
    device.queue.writeBuffer(instances, 0, bytes);
    check((await reduce())[3] === 0, "invalid caster bounds cannot publish valid depth");
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(GPU_INSTANCE_RECORD_OFFSETS.flags, 5, true);
    device.queue.writeBuffer(instances, 0, bytes);
    const empty = await reduce();
    check(
      empty[3] === 1 && empty[0] === -4 && empty[1] === 4 && empty[10] === 0 && empty[11] === 1,
      "no-caster domain must publish the quantized finite empty depth"
    );

    const pagesPerAxis = 8,
      entryCount = vsmEntriesPerClipLevel(pagesPerAxis);
    const pageWords = new Uint32Array(entryCount * 12),
      metaWords = new Uint32Array(3 * 8);
    const worlds = [
      [-3, -3],
      [-4, -3],
      [3, -3]
    ];
    worlds.forEach(([x, y], slot) => {
      const index = vsmWorldPageEntryIndex(0, 0, x, y, pagesPerAxis);
      pageWords.set([slot, 0, 0, 9, 7, 0, 3, 7, x >>> 0, y >>> 0, 19, 0], index * 12);
      metaWords.set([index, 0, 7, 9, 7, slot, 3, 0], slot * 8);
    });
    const pages = buffer(pageWords.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, pageWords);
    const metas = buffer(metaWords.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, metaWords);
    const content = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const packed = packVsmProjection({
      lightView: Array(16).fill(0),
      clipOriginExtent: [[-3, -4, 8, 1], [-6, -8, 16, 2]],
      cameraPosition: [0, 0, 0],
      generation: 7,
      projectionEpoch: 7,
      namespace: 19
    });
    new Uint32Array(packed).set([8, 3, 0, 0, 7, 0, 0, 0], VSM_DIMENSIONS_WORD);
    const windowConstants = buffer(packed.byteLength, GPUBufferUsage.UNIFORM, packed);
    const windowPipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: await compile("window", VSM_INVALIDATION_WGSL), entryPoint: "main" }
    });
    const mutations = buffer(16 + (Math.ceil(entryCount / 32) + 1) * 4, GPUBufferUsage.STORAGE);
    const windowGroup = device.createBindGroup({
      layout: windowPipeline.getBindGroupLayout(0),
      entries: [windowConstants, pages, metas, content, mutations].map((buffer, binding) => ({
        binding,
        resource: { buffer }
      }))
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(windowPipeline);
    pass.setBindGroup(0, windowGroup);
    pass.dispatchWorkgroups(Math.ceil(entryCount / 64));
    pass.end();
    device.queue.submit([encoder.finish()]);
    const resultPages = new Uint32Array(await inspect(pages)),
      resultMetas = new Uint32Array(await inspect(metas));
    worlds.forEach(([x, y], slot) => {
      const index = vsmWorldPageEntryIndex(0, 0, x, y, pagesPerAxis);
      const expected = slot === 1 ? 0 : 9;
      check(
        resultPages[index * 12 + 3] === expected && resultMetas[slot * 8 + 3] === expected,
        "rolling must preserve intersection and release departed slot"
      );
    });
    await checkSelectedPageProjection(device, buffer, inspect, compile);
    const error = await device.popErrorScope();
    check(error === null, error?.message);
    return {
      depth,
      expectedCasterRange: [low, high],
      empty,
      rolling: "preserved 2, released 1",
      shaderCompile: "passed",
      selectedPageProjection: "fine/coarse cells and distinct atlas rows"
    };
  } finally {
    for (const resource of retained) resource.destroy();
  }
}

async function checkSelectedPageProjection(device, buffer, inspect, compile) {
  const axis = 64;
  const atlasAxis = 56;
  const entryCount = 2 * vsmEntriesPerClipLevel(axis);
  const generation = 7;
  const cases = [
    { slot: 0, level: 0, mip: 5, world: [-1, 1], cell: 36, origin: [4, 4] },
    { slot: 57, level: 1, mip: 0, world: [5, -3], cell: 2.5, origin: [76, 76] },
    { slot: 112, level: 0, mip: 0, world: [4, -2], cell: 1.125, origin: [4, 148] },
  ];
  const words = new Uint32Array(VSM_RESIDENCY_CONSTANT_BYTES / 4);
  words.set([generation, 1, 113, 2, axis, atlasAxis, entryCount, 4, 11, 19, 1, 3]);
  new Float32Array(words.buffer).set([0, 0, 72, 0, 0, 0, 160, 0], 12);
  const pages = new Uint32Array(entryCount * 12);
  const metas = new Uint32Array(113 * 8);
  const dirtyOffset = 4 + Math.ceil(entryCount / 32);
  const mutations = new Uint32Array(dirtyOffset + Math.ceil(113 / 32));
  for (const expected of cases) {
    const { slot, level, mip, world } = expected;
    const index = vsmWorldPageEntryIndex(level, mip, ...world, axis);
    pages.set([slot % atlasAxis, Math.floor(slot / atlasAxis), mip, 11, generation, 5, 0, 11,
      ...world, 19, 0], index * 12);
    metas.set([index, mip, 0, 11, generation, slot, 0, 1], slot * 8);
    mutations[dirtyOffset + (slot >>> 5)] |= 1 << (slot & 31);
  }
  const storage = GPUBufferUsage.STORAGE;
  const selected = buffer((4 + cases.length * VSM_PAGE_WORK_WORDS) * 4, storage | GPUBufferUsage.COPY_SRC);
  const bindings = [
    [0, buffer(words.byteLength, GPUBufferUsage.UNIFORM, words)],
    [1, buffer(Math.ceil(entryCount / 32) * 4, storage)],
    [4, buffer(pages.byteLength, storage, pages)],
    [5, buffer(metas.byteLength, storage, metas)],
    [6, selected],
    [8, buffer(32, storage)],
    [11, buffer(mutations.byteLength, storage, mutations)],
    [12, buffer(64, storage)],
  ];
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: await compile("selected page projection", VSM_ALLOCATE_PAGES_WGSL), entryPoint: "publish_dirty" },
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: bindings.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
  });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(1);
  pass.end();
  device.queue.submit([encoder.finish()]);
  const bytes = await inspect(selected);
  const result = new Uint32Array(bytes);
  const cells = new Float32Array(bytes);
  check(result[1] === cases.length && result[2] === 0 && result[3] === generation, "Selected page domain changed");
  for (const [index, expected] of cases.entries()) {
    const base = 4 + index * VSM_PAGE_WORK_WORDS;
    check(result[base + 1] === expected.slot && cells[base + 2] === expected.cell,
      `Selected page ${expected.slot} has incorrect slot or light-space cell`);
    const origin = result[base + 5];
    check((origin & 0xffff) === expected.origin[0] && (origin >>> 16) === expected.origin[1],
      `Selected page ${expected.slot} has incorrect atlas origin`);
  }
}
