import {
  REFL_FAST_CHUNK_SIZE, REFL_HITLIGHT_CHUNK_SIZE, REFL_CHUNK64_ARGS_OFFSET,
  REFL_CHUNK32_ARGS_OFFSET, REFL_CHUNK1_ARGS_OFFSET, REFL_TAIL_ARGS_OFFSET, REFL_COMPACT_ARGS_OFFSET,
  SSSR_COUNT_BYTES, SSSR_INDIRECT_ARGS_BYTES, SSSR_UNIFORM_BYTES, SSSR_INDIRECT_LAYOUT_WGSL
} from "../../.test-dist/render/reflections/SssrAbi.js";
import { REFL_CHUNK_AND_QUEUE_WGSL } from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import { reflCompactWorldMiss64BinWgsl, reflPrepareWorldArgsWgsl } from "../../.test-dist/shaders/sssr/sssr_intersect.js";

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
    { count: 73 * REFL_HITLIGHT_CHUNK_SIZE + 1 }, { count: 0 },
    { count: 2 * REFL_FAST_CHUNK_SIZE, fast: true },
    { count: 2 * REFL_FAST_CHUNK_SIZE + 129, fast: true }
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
      let count = select(args.chunk64[mode.x].w, args.tail_args.w, mode.y != 0u);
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
    for (const { count, fast = false } of cases) {
      const frameWords = new Uint32Array(SSSR_UNIFORM_BYTES / 4);
      frameWords[13] = 2;
      frameWords[15] = capacity;
      frameWords[23] = fast ? 8192 | (2 << 28) : 0;
      const chunkSize = fast ? REFL_FAST_CHUNK_SIZE : REFL_HITLIGHT_CHUNK_SIZE;
      const tail = fast ? Math.max(0, count - 2 * chunkSize) : 0;
      const chunk = count > 73 * chunkSize ? 73 : 31;
      const written = fast ? tail : Math.min(chunkSize, Math.max(0, count - chunk * chunkSize));
      device.queue.writeBuffer(frame, 0, frameWords);
      device.queue.writeBuffer(counts, 0, new Uint32Array([0, count, 0]));
      device.queue.writeBuffer(args, 0, new Uint32Array(SSSR_INDIRECT_ARGS_BYTES / 4).fill(poison));
      device.queue.writeBuffer(mode, 0, new Uint32Array([chunk, Number(fast), 0, 0]));
      device.queue.writeBuffer(result, 0, new Uint32Array(resultBytes / 4).fill(poison));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(prepare);
      pass.setBindGroup(0, prepGroup);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(consume);
      pass.setBindGroup(0, consumeGroup);
      pass.dispatchWorkgroupsIndirect(args, fast ? REFL_TAIL_ARGS_OFFSET : REFL_CHUNK64_ARGS_OFFSET + chunk * 16);
      pass.end();
      encoder.copyBufferToBuffer(args, 0, read, 0, SSSR_INDIRECT_ARGS_BYTES);
      encoder.copyBufferToBuffer(result, 0, read, SSSR_INDIRECT_ARGS_BYTES, resultBytes);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(read.getMappedRange());
      const expect = (index, value) => {
        if (words[index] !== value) throw new Error(`count=${count}, fast=${fast}, word=${index}, actual=${words[index]}, expected=${value}`);
      };
      for (let batch = 0; batch < Math.ceil(capacity / chunkSize); batch++) {
        const size = Math.min(chunkSize, Math.max(0, count - batch * chunkSize));
        for (const [offset, groups] of [[REFL_CHUNK64_ARGS_OFFSET, Math.ceil(size / 64)],
          [REFL_CHUNK32_ARGS_OFFSET, Math.ceil(size / 32)], [REFL_CHUNK1_ARGS_OFFSET, Number(size > 0)]]) {
          const index = offset / 4 + batch * 4;
          [groups, Number(size > 0), Number(size > 0), size].forEach((value, lane) => expect(index + lane, value));
        }
      }
      const tailGroups = Math.ceil(tail / 64);
      [Math.min(2, tailGroups), Math.ceil(tailGroups / 2), Number(tail > 0), tail].forEach(
        (value, lane) => expect(REFL_TAIL_ARGS_OFFSET / 4 + lane, value)
      );
      for (let sample = 0; sample < resultBytes / 16; sample++) {
        const expected = sample >= written ? [poison, poison, poison, poison]
          : [0x01000000 + sample, sample & 3, sample & 63, sample & 1];
        expected.forEach((value, lane) => expect(SSSR_INDIRECT_ARGS_BYTES / 4 + sample * 4 + lane, value));
      }
      read.unmap();
      totals.push({ count, fast, tail, written });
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
