import {
  REFL_HITLIGHT_CHUNK_SIZE, REFL_CHUNK64_ARGS_OFFSET,
  REFL_CHUNK32_ARGS_OFFSET, REFL_COMPACT_ARGS_OFFSET,
  SSSR_COUNT_BYTES, SSSR_INDIRECT_ARGS_BYTES, SSSR_UNIFORM_BYTES, SSSR_INDIRECT_LAYOUT_WGSL
} from "../../.test-dist/render/reflections/SssrAbi.js";
import { REFL_CHUNK_AND_QUEUE_WGSL, reflCwbvhDirectEvalWgsl } from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import { reflCompactWorldMiss64BinWgsl, reflPrepareWorldArgsWgsl } from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import { CLOUD_PARAMETERS_BYTES } from "../../.test-dist/shaders/clouds.js";

export async function runReflectionHitRankGpu(device) {
  const resources = [];
  const buffer = (size, usage, data) => {
    const result = device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
    resources.push(result);
    if (data) device.queue.writeBuffer(result, 0, data);
    return result;
  };
  const texture = (format, usage) => {
    const result = device.createTexture({ size: [1, 1], format, usage: GPUTextureUsage.TEXTURE_BINDING | usage });
    resources.push(result);
    return result;
  };
  const uniform = GPUBufferUsage.UNIFORM;
  const storage = GPUBufferUsage.STORAGE;
  const copy = GPUBufferUsage.COPY_SRC;
  try {
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: {
      module: device.createShaderModule({ code: reflCwbvhDirectEvalWgsl() }), entryPoint: "main"
    } });
    const frameData = new Uint32Array(SSSR_UNIFORM_BYTES / 4);
    frameData.set([1, 1], 0);
    frameData.set([1, 1, 1], 20);
    const frameFloats = new Float32Array(frameData.buffer);
    for (let offset = 24; offset < 24 + 9 * 16; offset += 16) {
      for (let diagonal = 0; diagonal < 16; diagonal += 5) frameFloats[offset + diagonal] = 1;
    }
    const frame = buffer(SSSR_UNIFORM_BYTES, uniform, frameData);
    const descriptors = new Uint32Array(SSSR_INDIRECT_ARGS_BYTES / 4);
    descriptors.set([1, 1, 1, 1, 1, 1, 1, 3], REFL_CHUNK64_ARGS_OFFSET / 4);
    const args = buffer(SSSR_INDIRECT_ARGS_BYTES, uniform | GPUBufferUsage.INDIRECT, descriptors);
    const chunk = buffer(16, uniform);
    const raw = buffer(8, storage, Uint32Array.of(0x7fff7fff, 0));
    const rayWords = new Uint32Array((REFL_HITLIGHT_CHUNK_SIZE + 3) * 2);
    const rays = buffer(rayWords.byteLength, storage, rayWords);
    const secondary = buffer(32, storage, Uint32Array.of(1, 1, 1, 1, 0xffffffff, 0xffffffff, 0, 0));
    const materialData = Float32Array.of(0.75, 0.5, 0.25, 1, 3, 2, 1, 0, 0, 0, 1, 0);
    new Uint32Array(materialData.buffer).set([0x50503366], 7);
    const materials = buffer(3 * 48, storage);
    const geometry = buffer(3 * 16, storage | copy);
    const work = buffer(3 * 192, storage | copy);
    const rt1 = texture("rgba8unorm", GPUTextureUsage.COPY_DST);
    const rt2 = texture("rg32uint", GPUTextureUsage.COPY_DST);
    const depth = texture("depth32float", GPUTextureUsage.RENDER_ATTACHMENT);
    const cloud = texture("r32float", 0);
    device.queue.writeTexture({ texture: rt1 }, Uint8Array.of(0, 0, 0, 128), {}, [1, 1]);
    device.queue.writeTexture({ texture: rt2 }, Uint32Array.of(0, 0), {}, [1, 1]);
    const world = buffer(48, uniform, Float32Array.of(0, 0, 1, 0, 4, 3, 2, 0, 0, 0, 0, 0));
    const grid = buffer(32, uniform);
    const lights = buffer(64, storage);
    const lightData = buffer(256, storage);
    const cloudUniform = buffer(CLOUD_PARAMETERS_BYTES, uniform);
    const groups = [
      [frame, args, chunk, raw, rays, secondary, materials, geometry, work, rt1.createView(), rt2.createView(), depth.createView()],
      [world, grid, lights, lightData, cloudUniform, cloud.createView({ dimension: "2d-array" })]
    ].map((bindings, group) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(group),
      entries: bindings.map((bindingResource, binding) => ({ binding,
        resource: bindingResource instanceof GPUBuffer ? { buffer: bindingResource } : bindingResource }))
    }));
    const read = buffer(64, GPUBufferUsage.MAP_READ);
    const samples = [];
    for (const metadata of [0, 0x100]) {
      let head;
      for (const [batch, lane] of [[0, 0], [1, 2]]) {
        const rayOffset = (batch * REFL_HITLIGHT_CHUNK_SIZE + lane) * 8;
        device.queue.writeBuffer(rays, rayOffset, Uint32Array.of(0, metadata | (batch * 41 << 2)));
        device.queue.writeBuffer(chunk, 0, Uint32Array.of(batch, batch * REFL_HITLIGHT_CHUNK_SIZE, 3, 0));
        device.queue.writeBuffer(materials, lane * 48, materialData);
        const geo = new Uint32Array(3 * 4);
        geo[lane * 4 + 3] = 0x01000001;
        device.queue.writeBuffer(geometry, 0, geo);
        const hitData = new Float32Array(3 * 48);
        hitData[lane * 48 + 8] = 2;
        hitData[lane * 48 + 26] = 1;
        device.queue.writeBuffer(work, 0, hitData);
        const encoder = device.createCommandEncoder();
        encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
          view: depth.createView(), depthClearValue: 0.5, depthLoadOp: "clear", depthStoreOp: "store"
        } }).end();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        groups.forEach((group, index) => pass.setBindGroup(index, group));
        pass.dispatchWorkgroupsIndirect(args, REFL_CHUNK64_ARGS_OFFSET + batch * 16);
        pass.end();
        encoder.copyBufferToBuffer(geometry, lane * 16, read, 0, 16);
        encoder.copyBufferToBuffer(work, lane * 192, read, 16, 48);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const actual = Array.from(new Uint32Array(read.getMappedRange()));
        read.unmap();
        if (!actual[0] || !actual[1] || !actual[10] || actual[11] !== 0x50503366) {
          throw new Error("Material, emissive, sun shadow request or coat never reached DirectEval");
        }
        if (head && actual.some((word, index) => word !== head[index])) throw new Error("Hit shading changed with queue rank");
        head = actual;
      }
      samples.push({ lobe: metadata ? "secondary" : "primary", emit: head[1], sun: head[10], coat: head[11] });
    }
    return { samples, comparedWords: 32, head: 0, tail: REFL_HITLIGHT_CHUNK_SIZE + 2 };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}

export async function runReflectionQueueAddressesGpu(device) {
  const resources = [];
  const make = (size, usage) => {
    const buffer = device.createBuffer({ size, usage });
    resources.push(buffer);
    return buffer;
  };
  const pipeline = code => device.createComputePipelineAsync({
    layout: "auto", compute: { module: device.createShaderModule({ code }), entryPoint: "main" }
  });
  const bind = (owner, buffers) => device.createBindGroup({
    layout: owner.getBindGroupLayout(0), entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } }))
  });
  const edge = 31 * REFL_HITLIGHT_CHUNK_SIZE;
  const cases = [
    { count: edge - 1 }, { count: edge }, { count: edge + 1 },
    { count: 73 * REFL_HITLIGHT_CHUNK_SIZE + 129 }, { count: 0 }
  ];
  const capacity = 74 * REFL_HITLIGHT_CHUNK_SIZE;
  const resultBytes = 256 * 16;
  const prepare = await pipeline(reflPrepareWorldArgsWgsl());
  const compact = await pipeline(reflCompactWorldMiss64BinWgsl());
  const consume = await pipeline(/* wgsl */ `
    ${SSSR_INDIRECT_LAYOUT_WGSL}
    ${REFL_CHUNK_AND_QUEUE_WGSL.slice(0, REFL_CHUNK_AND_QUEUE_WGSL.indexOf("fn refl_sec_write_bank"))}
    @group(0) @binding(0) var<uniform> args: SssrIndirectWork;
    @group(0) @binding(1) var<uniform> mode: vec4u;
    @group(0) @binding(2) var<storage, read_write> result: array<vec4u>;
    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u) {
      let i = gid.y * groups.x * 64u + gid.x;
      let count = args.chunk64[mode.x].w;
      if (i >= count || i >= arrayLength(&result)) { return; }
      let id = 0x01000000u + i;
      let entry = refl_pack_ray_entry(id, i, i, (i & 1u) != 0u);
      result[i] = vec4u(refl_entry_trace_idx(entry), refl_entry_sub(entry), refl_entry_bin64(entry),
        select(0u, 1u, refl_entry_is_secondary(entry)));
    }
  `);
  try {
    const frame = make(SSSR_UNIFORM_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const counts = make(SSSR_COUNT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const args = make(SSSR_INDIRECT_ARGS_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM |
      GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    const mode = make(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const result = make(resultBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    const read = make(SSSR_INDIRECT_ARGS_BYTES + resultBytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const prepGroup = bind(prepare, [frame, counts, args]);
    const consumeGroup = bind(consume, [args, mode, result]);
    const poison = 0xdeadbeef;
    const totals = [];
    for (const { count } of cases) {
      const frameWords = new Uint32Array(SSSR_UNIFORM_BYTES / 4);
      frameWords[13] = 2;
      frameWords[15] = capacity;
      const chunkSize = REFL_HITLIGHT_CHUNK_SIZE;
      const chunk = count > 73 * chunkSize ? 73 : 31;
      const written = Math.min(chunkSize, Math.max(0, count - chunk * chunkSize));
      device.queue.writeBuffer(frame, 0, frameWords);
      device.queue.writeBuffer(counts, 0, new Uint32Array([0, count, 0]));
      device.queue.writeBuffer(args, 0, new Uint32Array(SSSR_INDIRECT_ARGS_BYTES / 4).fill(poison));
      device.queue.writeBuffer(mode, 0, new Uint32Array([chunk, 0, 0, 0]));
      device.queue.writeBuffer(result, 0, new Uint32Array(resultBytes / 4).fill(poison));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(prepare);
      pass.setBindGroup(0, prepGroup);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(consume);
      pass.setBindGroup(0, consumeGroup);
      pass.dispatchWorkgroupsIndirect(args, REFL_CHUNK64_ARGS_OFFSET + chunk * 16);
      pass.end();
      encoder.copyBufferToBuffer(args, 0, read, 0, SSSR_INDIRECT_ARGS_BYTES);
      encoder.copyBufferToBuffer(result, 0, read, SSSR_INDIRECT_ARGS_BYTES, resultBytes);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(read.getMappedRange());
      const expect = (index, value) => {
        if (words[index] !== value) throw new Error(`count=${count}, word=${index}, actual=${words[index]}, expected=${value}`);
      };
      for (let batch = 0; batch < Math.ceil(capacity / chunkSize); batch++) {
        const size = Math.min(chunkSize, Math.max(0, count - batch * chunkSize));
        for (const [offset, groups] of [[REFL_CHUNK64_ARGS_OFFSET, Math.ceil(size / 64)],
          [REFL_CHUNK32_ARGS_OFFSET, Math.ceil(size / 32)]]) {
          const index = offset / 4 + batch * 4;
          [groups, Number(size > 0), Number(size > 0), size].forEach((value, lane) => expect(index + lane, value));
        }
      }
      for (let sample = 0; sample < resultBytes / 16; sample++) {
        const expected = sample >= written ? [poison, poison, poison, poison]
          : [0x01000000 + sample, sample & 3, sample & 63, sample & 1];
        expected.forEach((value, lane) => expect(SSSR_INDIRECT_ARGS_BYTES / 4 + sample * 4 + lane, value));
      }
      read.unmap();
      totals.push({ count, written });
    }
    const compactCount = 130;
    const compactCapacity = 136;
    const input = new Uint32Array(compactCapacity * 2).fill(poison);
    const histogram = new Uint32Array(SSSR_COUNT_BYTES / 4);
    histogram[1] = compactCount;
    histogram[2] = 3;
    for (let index = 0; index < compactCount; index++) {
      const bin = (index * 31) & 63;
      input[index * 2] = 0x01000000 + (index >> 1);
      input[index * 2 + 1] = (index & 3) | (bin << 2) | ((index & 1) << 8);
      histogram[200 + bin]++;
    }
    for (let index = compactCapacity - histogram[2]; index < compactCapacity; index++) {
      input[index * 2] = 0x02000000 + index;
      input[index * 2 + 1] = 0;
    }
    const unsorted = make(input.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const sorted = make(input.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    const compactGroup = bind(compact, [frame, args, unsorted, counts, sorted]);
    const compactFrame = new Uint32Array(SSSR_UNIFORM_BYTES / 4);
    compactFrame[13] = 2;
    compactFrame[15] = compactCapacity;
    device.queue.writeBuffer(frame, 0, compactFrame);
    device.queue.writeBuffer(unsorted, 0, input);
    device.queue.writeBuffer(sorted, 0, new Uint32Array(input.length).fill(poison));
    device.queue.writeBuffer(counts, 0, histogram);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(prepare);
    pass.setBindGroup(0, prepGroup);
    pass.dispatchWorkgroups(1);
    pass.setPipeline(compact);
    pass.setBindGroup(0, compactGroup);
    pass.dispatchWorkgroupsIndirect(args, REFL_COMPACT_ARGS_OFFSET);
    pass.end();
    encoder.copyBufferToBuffer(sorted, 0, read, 0, input.byteLength);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const actual = new Uint32Array(read.getMappedRange()).slice(0, input.length);
    read.unmap();
    const seen = new Set();
    let lastBin = -1;
    for (let index = 0; index < compactCount; index++) {
      const meta = actual[index * 2 + 1];
      const source = (actual[index * 2] - 0x01000000) * 2 + (meta >>> 8);
      const bin = (meta >>> 2) & 63;
      if (source < 0 || source >= compactCount || seen.has(source) || bin < lastBin || input[source * 2 + 1] !== meta) {
        throw new Error("lost, duplicated or misordered lobe");
      }
      seen.add(source);
      lastBin = bin;
    }
    for (let index = compactCount * 2; index < input.length; index++) {
      if (actual[index] !== input[index]) throw new Error("SDF tail or queue gap changed during compaction");
    }
    return { cases: totals, capacity, compactedLobes: seen.size, sdfTail: histogram[2] };
  } finally {
    for (const buffer of resources) buffer.destroy();
  }
}
