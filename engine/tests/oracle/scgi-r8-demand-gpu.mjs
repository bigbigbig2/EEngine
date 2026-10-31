import assert from "node:assert/strict";
import { scgiDemandWgsl } from "../../.test-dist/render/gi/ScgiDemand.js";

export async function runScgiR8DemandGpuOracle(device) {
  const results = [];
  for (const [width, height, q] of [
    [1, 1, 1],
    [7, 5, 5],
    [65, 65, 257],
    [1280, 720, 8192],
    [1707, 811, 8192],
    [1920, 1080, 8192]
  ]) {
    const w = Math.ceil(width / 2),
      n = w * Math.ceil(height / 2);
    const output = device.createBuffer({
      size: n * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const read = device.createBuffer({
      size: n * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    const params = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
${scgiDemandWgsl(n, w)}
@group(0) @binding(0) var<storage,read_write> output:array<u32>;
@group(0) @binding(1) var<uniform> first:vec4u;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
 if(id.x<${n}u) { output[id.x]=scgi_demand_priority(id.x,first.x); }
}`
        })
      }
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: output } },
        { binding: 1, resource: { buffer: params } }
      ]
    });
    // Independent f64 integer coprime reference, not production CPU output.
    let multiplier = Math.min(w + 1, Math.floor(4294967295 / Math.max(1, n - 1)));
    const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
    while (multiplier > 1 && gcd(multiplier, n) !== 1) multiplier--;
    if (n === 1) multiplier = 1;
    try {
      for (const frame of [0, 1, 7, 65535]) {
        const first = Number((BigInt(frame) * BigInt(q)) % BigInt(n));
        device.queue.writeBuffer(params, 0, new Uint32Array([first, 0, 0, 0]));
        const encoder = device.createCommandEncoder(),
          pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(n / 64));
        pass.end();
        encoder.copyBufferToBuffer(output, 0, read, 0, n * 4);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const data = new Uint32Array(read.getMappedRange()),
          seen = new Uint8Array(n);
        let selected = 0;
        for (let i = 0; i < n; i++) {
          const expected = Number((BigInt(i) * BigInt(multiplier) + BigInt(n) - BigInt(first)) % BigInt(n));
          assert.equal(data[i], expected);
          assert.equal(seen[data[i]], 0);
          seen[data[i]] = 1;
          selected += Number(data[i] < Math.min(q, n));
        }
        assert.equal(selected, Math.min(q, n));
        read.unmap();
      }
      results.push({ width, height, n, q, multiplier, phases: 4 });
    } finally {
      output.destroy();
      read.destroy();
      params.destroy();
    }
  }
  return {
    results,
    exactBijection: true,
    scope: "actual demand WGSL vs independent BigInt whole-domain reference"
  };
}
