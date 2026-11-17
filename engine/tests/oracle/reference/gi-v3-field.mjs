import assert from "node:assert/strict";
import { GI_QUERY_ABI as ABI } from "../../../.test-dist/render/gi/v3/GiQueryAbi.js";
import { GI_QUERY_FIELD_WGSL, GI_QUERY_GRID } from "../../../.test-dist/shaders/gi_hybrid_query.js";
import { GI_QUERY_ABI_WGSL } from "../../../.test-dist/render/gi/v3/GiQueryAbi.js";
import { geometryQueryPipelines } from "../../../.test-dist/gpu/GeometryQueryPipelines.js";

// Direct independent input -> actual six-sweep producer -> point consumer.
// CPU reference is Euclidean distance to a union of closed boxes and the
// exterior domain. It never computes Manhattan distance or calls GPU math.
export async function verifyGiField(device) {
  const buffers = [];
  const buffer = (
    size,
    usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  ) => {
    const result = device.createBuffer({ size: Math.max(16, size), usage });
    buffers.push(result);
    return result;
  };
  const uniform = (binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } });
  const storage = (binding, write = false) => ({
    binding,
    visibility: GPUShaderStage.COMPUTE,
    buffer: { type: write ? "storage" : "read-only-storage" },
  });
  const patterns = [
    [],
    [0],
    [511],
    [7, 56, 448],
    [73, 292, 438],
    Array.from({ length: 512 }, (_, i) => i).filter((i) => i % 8 === 3),
    Array.from({ length: 512 }, (_, i) => i),
    [],
  ];
  let random = 0xa64f;
  for (let i = 0; i < 24; i++) {
    const seeds = new Set();
    for (let n = 0; n < 1 + (i % 17); n++) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      seeds.add(random % 512);
    }
    patterns.push([...seeds]);
  }
  const count = patterns.length,
    low = [-0.4, 0.2, -1.6],
    high = [0.4, 1, -0.8];
  const geometry = buffer((32 + count * 512 * 8) * 4),
    geometryWords = new Uint32Array(geometry.size / 4);
  geometryWords[4] = 3;
  for (let b = 0; b < count; b++)
    for (const cell of patterns[b]) {
      geometryWords[32 + (b * 512 + cell) * 8] = 1;
      geometryWords[32 + (b * 512 + cell) * 8 + 6] = 2;
    }
  device.queue.writeBuffer(geometry, 0, geometryWords);
  const nodes = buffer(count * ABI.nodeWords * 4),
    nodeBytes = new ArrayBuffer(nodes.size),
    nf = new Float32Array(nodeBytes),
    nu = new Uint32Array(nodeBytes);
  const keys = buffer(count * 64),
    keyBytes = new ArrayBuffer(keys.size),
    kf = new Float32Array(keyBytes),
    ku = new Uint32Array(keyBytes);
  const bricks = buffer(count * 32),
    bw = new Uint32Array(bricks.size / 4);
  for (let b = 0; b < count; b++) {
    const at = b * ABI.nodeWords;
    nf.set(low, at);
    nf.set(high, at + 4);
    nf.set([...low, 0.1], at + 16);
    nf.set(high, at + 20);
    nu.set([b, 0, 0, 0], at + 24);
    bw.set([0, b, 3, 0, b === 7 ? 3 : 6, b, 0, b], b * 8);
    ku.set([b, 0, 0, 0], b * 16);
    kf.set(low, b * 16 + 4);
    kf.set(high, b * 16 + 8);
  }
  device.queue.writeBuffer(nodes, 0, nodeBytes);
  device.queue.writeBuffer(keys, 0, keyBytes);
  device.queue.writeBuffer(bricks, 0, bw);
  const params = buffer(96, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(params, 0, new Uint32Array([count * 2, count, 1, 3, 1, 1, 0, 0]));
  const window = buffer(32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(window, 0, new Uint32Array([0, 0, count, 3, 0, 0, 0, 0]));
  const masks = buffer(count * ABI.cellMaskWords * 4),
    field = buffer(count * 512 * 4),
    counters = buffer(64);
  const entries = [
    [uniform(0), storage(3, true), storage(4, true), storage(5, true), storage(6, true), storage(7, true)],
    [uniform(0), storage(1), storage(2)],
  ];
  const pipeline = await geometryQueryPipelines(device).prepare({
    label: "M3 actual six sweep oracle",
    layout: { bindGroupLayouts: entries.map((entries) => ({ entries })) },
    compute: { module: { code: GI_QUERY_FIELD_WGSL }, entryPoint: "build_window" },
  });
  const resources = [
    [params, undefined, undefined, bricks, nodes, masks, field, counters],
    [window, geometry, keys],
  ];
  const groups = entries.map((entries, i) =>
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(i),
      entries: entries.map((e) => ({ binding: e.binding, resource: { buffer: resources[i][e.binding] } })),
    }),
  );
  const points = [],
    expected = [];
  const sub = [0, 0.01, 0.5, 0.99, 1];
  for (let b = 0; b < count; b++)
    for (let cell = 0; cell < 512; cell++) {
      const c = [cell % 8, Math.floor(cell / 8) % 8, Math.floor(cell / 64)];
      const h = low.map((value, axis) => (Math.fround(high[axis]) - Math.fround(value)) / 8);
      for (let sample = 0; sample < 2; sample++) {
        const point = c.map((value, axis) =>
          Math.fround(Math.fround(low[axis]) + h[axis] * (value + sub[(cell + axis + sample) % sub.length])),
        );
        const boundary = Math.max(
          0,
          Math.min(
            ...point.map((v, axis) => Math.min(v - Math.fround(low[axis]), Math.fround(high[axis]) - v)),
          ),
        );
        let truth = boundary;
        if (b === 7) {
          truth = 0;
        }
        for (const seed of patterns[b]) {
          const sc = [seed % 8, Math.floor(seed / 8) % 8, Math.floor(seed / 64)];
          const distance = Math.hypot(
            ...point.map((v, axis) => {
              const lo = Math.fround(low[axis]) + h[axis] * sc[axis],
                hi = lo + h[axis];
              return Math.max(lo - v, 0, v - hi);
            }),
          );
          truth = Math.min(truth, distance);
        }
        points.push([...point, b * 512 + cell]);
        expected.push(truth);
      }
    }
  const input = buffer(points.length * 16),
    output = buffer(points.length * 4),
    readback = buffer(output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(input, 0, new Float32Array(points.flat()));
  const module = device.createShaderModule({
    code: `${GI_QUERY_ABI_WGSL}\n${GI_QUERY_GRID}
@group(0) @binding(0) var<storage,read> field:array<f32>;
@group(0) @binding(1) var<storage,read> points:array<vec4f>;
@group(0) @binding(2) var<storage,read_write> result:array<f32>;
@compute @workgroup_size(128) fn test(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=arrayLength(&points)) {return;}
  let p=points[id.x]; let cell=u32(p.w)%512u;
  result[id.x]=gi_point_bound(field[u32(p.w)],p.xyz,vec3f(${low.map(Math.fround).join(",")}),vec3f(${high.map(Math.fround).join(",")}),gi_cell_coord(cell),0.000001);
}
@compute @workgroup_size(1) fn offset_test(@builtin(global_invocation_id) id:vec3u) {
  let positions = array<vec3f, 3>(vec3f(0.0), vec3f(-1.0), vec3f(1000000.0));
  let p = positions[id.x / 2u];
  let n = vec3f(0.0, 0.0, 1.0);
  let d = n * select(-1.0, 1.0, (id.x & 1u) == 0u);
  let value = gi_query_offset(p, n, d, vec3f(0.000001));
  result[id.x * 3u] = value.x;
  result[id.x * 3u + 1u] = value.y;
  result[id.x * 3u + 2u] = value.z;
}`,
  });
  const test = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "test" },
  });
  const testGroup = device.createBindGroup({
    layout: test.getBindGroupLayout(0),
    entries: [field, input, output].map((buffer, binding) => ({ binding, resource: { buffer } })),
  });
  try {
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    groups.forEach((group, i) => pass.setBindGroup(i, group));
    pass.dispatchWorkgroups(count);
    pass.end();
    const check = encoder.beginComputePass();
    check.setPipeline(test);
    check.setBindGroup(0, testGroup);
    check.dispatchWorkgroups(Math.ceil(points.length / 128));
    check.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());
    let positive = 0;
    values.forEach((value, i) => {
      assert.ok(
        Number.isFinite(value) && value >= 0 && value <= expected[i],
        `point safe lower bound i=${i}: ${value} <= ${expected[i]}`,
      );
      if (value > 0) positive++;
    });
    readback.unmap();
    assert.ok(positive > 0);
    const offsetPipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "offset_test" },
    });
    const offsetGroup = device.createBindGroup({
      layout: offsetPipeline.getBindGroupLayout(0),
      entries: [{ binding: 2, resource: { buffer: output } }],
    });
    const offsetEncoder = device.createCommandEncoder(),
      offsetPass = offsetEncoder.beginComputePass();
    offsetPass.setPipeline(offsetPipeline);
    offsetPass.setBindGroup(0, offsetGroup);
    offsetPass.dispatchWorkgroups(6);
    offsetPass.end();
    offsetEncoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
    device.queue.submit([offsetEncoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const offsetValues = new Float32Array(readback.getMappedRange());
    for (let i = 0; i < 6; i++) {
      const position = [0, -1, 1000000][Math.floor(i / 2)],
        z = offsetValues[i * 3 + 2];
      assert.equal(offsetValues[i * 3], position);
      assert.equal(offsetValues[i * 3 + 1], position);
      assert.ok(
        Number.isFinite(z) && (i % 2 ? z < position : z > position),
        "offset rounds toward outgoing hemisphere",
      );
      assert.ok(
        Math.abs(z - position) < (i < 4 ? 0.00001 : 1),
        "offset scales with reconstruction error, not voxel size",
      );
    }
    readback.unmap();
    return { patterns: count, points: points.length, positive, offsets: 6 };
  } finally {
    for (const buffer of buffers) buffer.destroy();
  }
}
