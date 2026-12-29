import {
  REFL_HITLIGHT_CHUNK_SIZE, REFL_CHUNK64_ARGS_OFFSET,
  REFL_CHUNK32_ARGS_OFFSET, REFL_COMPACT_ARGS_OFFSET, reflectionAlphaGateArgsOffset,
  SSSR_COUNT_BYTES, SSSR_INDIRECT_ARGS_BYTES, SSSR_UNIFORM_BYTES, SSSR_INDIRECT_LAYOUT_WGSL
} from "../../.test-dist/render/reflections/SssrAbi.js";
import { REFL_CHUNK_AND_QUEUE_WGSL } from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import { reflCwbvhDirectEvalWgsl } from "./reference/reflection-legacy-hit-light.mjs";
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
    const gateBytes=reflectionAlphaGateArgsOffset(74,74);
    const gates=make(gateBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST);
    const read = make(SSSR_INDIRECT_ARGS_BYTES + resultBytes+gateBytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const prepGroup = bind(prepare, [frame, counts, args,gates]);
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
      device.queue.writeBuffer(gates,0,new Uint32Array(gateBytes/4).fill(poison));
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
      encoder.copyBufferToBuffer(gates,0,read,SSSR_INDIRECT_ARGS_BYTES+resultBytes,gateBytes);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(read.getMappedRange());
      const expect = (index, value) => {
        if (words[index] !== value) throw new Error(`count=${count}, word=${index}, actual=${words[index]}, expected=${value}`);
      };
      for (let batch = 0; batch < Math.ceil(capacity / chunkSize); batch++) {
        const size = Math.min(chunkSize, Math.max(0, count - batch * chunkSize));
        const gateIndex=(SSSR_INDIRECT_ARGS_BYTES+resultBytes+reflectionAlphaGateArgsOffset(74,batch))/4;
        [Number(size>0),1,1,size].forEach((value,lane)=>expect(gateIndex+lane,value));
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

    // R0.30/K01: cover the original declared count cliffs, including the
    // 2^22 +/- 1 dispatch boundary. Use the actual production argument emitter
    // and 64-bin compactor, rather than extrapolating from the 130-entry fixture.
    const k01Counts = [253952, 253953, 262144, 589824, 589825, 593920, 593921,
      2 ** 22 - 1, 2 ** 22, 2 ** 22 + 1];
    const tailCount = 3, gapCount = 5;
    const maxCapacity = k01Counts.at(-1) + tailCount + gapCount;
    const maxWords = maxCapacity * 2;
    const largeInput = new Uint32Array(maxWords);
    const largePoison = new Uint32Array(maxWords).fill(poison);
    const largeUnsorted = make(largeInput.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const largeSorted = make(largeInput.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    const largeRead = make(SSSR_INDIRECT_ARGS_BYTES + largeInput.byteLength, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const largeGroup = bind(compact, [frame, args, largeUnsorted, counts, largeSorted]);
    const seenIds = new Uint8Array(k01Counts.at(-1));
    const traceBase = 0x01000000;
    const deviceLimit = device.limits.maxComputeWorkgroupsPerDimension;
    const k01 = [];
    for (const [count, flat] of [...k01Counts.map(count => [count, false]), [k01Counts.at(-1), true]]) {
      const requestCapacity = count + tailCount + gapCount;
      const wordCount = requestCapacity * 2;
      largeInput.fill(poison, 0, wordCount);
      seenIds.fill(0, 0, count);
      const histogram = new Uint32Array(SSSR_COUNT_BYTES / 4);
      histogram[1] = count;
      histogram[2] = tailCount;
      for (let id = 0; id < count; id++) {
        const bin = (id * 31) & 63;
        largeInput[2 * id] = traceBase + (id >>> 1);
        largeInput[2 * id + 1] = (id & 3) | (bin << 2) | ((id & 1) << 8);
        histogram[200 + bin]++;
      }
      for (let index = requestCapacity - tailCount; index < requestCapacity; index++) {
        largeInput[index * 2] = 0x02000000 + index;
        largeInput[index * 2 + 1] = 0;
      }
      const frameWords = new Uint32Array(SSSR_UNIFORM_BYTES / 4);
      frameWords[13] = deviceLimit;
      frameWords[15] = requestCapacity;
      if (flat) frameWords[23] = 512; // frame.work.w, bypass bin sorting without dropping requests
      device.queue.writeBuffer(frame, 0, frameWords);
      device.queue.writeBuffer(largeUnsorted, 0, largeInput, 0, wordCount);
      device.queue.writeBuffer(largeSorted, 0, largePoison, 0, wordCount);
      device.queue.writeBuffer(counts, 0, histogram);
      device.queue.writeBuffer(args, 0, new Uint32Array(SSSR_INDIRECT_ARGS_BYTES / 4).fill(poison));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(prepare);
      pass.setBindGroup(0, prepGroup);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(compact);
      pass.setBindGroup(0, largeGroup);
      pass.dispatchWorkgroupsIndirect(args, REFL_COMPACT_ARGS_OFFSET);
      pass.end();
      encoder.copyBufferToBuffer(args, 0, largeRead, 0, SSSR_INDIRECT_ARGS_BYTES);
      encoder.copyBufferToBuffer(largeSorted, 0, largeRead, SSSR_INDIRECT_ARGS_BYTES, wordCount * 4);
      device.queue.submit([encoder.finish()]);
      await largeRead.mapAsync(GPUMapMode.READ, 0, SSSR_INDIRECT_ARGS_BYTES + wordCount * 4);
      try {
        const words = new Uint32Array(largeRead.getMappedRange(0, SSSR_INDIRECT_ARGS_BYTES + wordCount * 4));
        const argumentWords = SSSR_INDIRECT_ARGS_BYTES / 4;
        const checkArgs = (offset, expected) => expected.forEach((value, lane) => {
          if (words[offset / 4 + lane] !== value) {
            throw new Error("K01 count=" + count + " indirect word=" + (offset / 4 + lane));
          }
        });
        const dispatchFor = n => {
          const groups = Math.ceil(n / 64);
          const x = Math.min(groups, deviceLimit);
          return [x, Math.ceil(groups / Math.max(x, 1)), Number(n > 0), n];
        };
        checkArgs(REFL_COMPACT_ARGS_OFFSET, dispatchFor(count + tailCount));
        // Ordinary CWBVH batches have a distinct exact count even when a tail is present.
        let sum = 0;
        const chunks = Math.ceil(requestCapacity / REFL_HITLIGHT_CHUNK_SIZE);
        for (let batch = 0; batch < chunks; batch++) {
          const size = Math.min(REFL_HITLIGHT_CHUNK_SIZE, Math.max(0, count - batch * REFL_HITLIGHT_CHUNK_SIZE));
          checkArgs(REFL_CHUNK64_ARGS_OFFSET + batch * 16, [Math.ceil(size / 64), Number(size > 0), Number(size > 0), size]);
          checkArgs(REFL_CHUNK32_ARGS_OFFSET + batch * 16, [Math.ceil(size / 32), Number(size > 0), Number(size > 0), size]);
          sum += size;
        }
        if (sum !== count) throw new Error("K01 CWBVH request conservation");
        let lastBin = -1;
        for (let index = 0; index < count; index++) {
          const trace = words[argumentWords + 2 * index], meta = words[argumentWords + 2 * index + 1];
          const source = (trace - traceBase) * 2 + ((meta >>> 8) & 1);
          const bin = (meta >>> 2) & 63;
          if (source < 0 || source >= count || seenIds[source] || largeInput[source * 2 + 1] !== meta ||
              (flat ? source !== index : bin < lastBin)) {
            throw new Error("K01 count=" + count + " invalid/duplicate request at " + index + " source=" + source);
          }
          seenIds[source] = 1;
          lastBin = bin;
        }
        for (let index = count * 2; index < wordCount; index++) {
          if (words[argumentWords + index] !== largeInput[index]) throw new Error("K01 tail/gap modified: " + count + "/" + index);
        }
        k01.push({ count, variant: flat ? "flat-copy" : "64-bin", requestCapacity, checkedRequestIds: count,
          checkedChunks: chunks, compactDispatch: dispatchFor(count + tailCount), sdfTail: tailCount,
          untouchedGapWords: gapCount * 2 });
      } finally { largeRead.unmap(); }
    }
    return { cases: totals, capacity, compactedLobes: seen.size, sdfTail: histogram[2], k01 };
  } finally {
    for (const buffer of resources) buffer.destroy();
  }
}
