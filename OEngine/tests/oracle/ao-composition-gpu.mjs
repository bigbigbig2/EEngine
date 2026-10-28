import assert from "node:assert/strict";
import { NATIVE_DIFFUSE_AO_WGSL } from "../../.test-dist/shaders/ambient_occlusion_composition.js";

// Independent numerical integration contract: zero/neutral visibility, scalar
// lower bound, RGB reflectance response and one application of donor polynomial.
export async function runAoCompositionGpuOracle(device) {
  const inputs = [];
  for (const visibility of [0, 0.1, 0.25, 0.5, 0.75, 1]) {
    for (const albedo of [[0, 0, 0], [0.65, 0.65, 0.65], [0.1, 0.5, 0.9], [1, 1, 1]]) {
      inputs.push([visibility, ...albedo]);
    }
  }
  const resources = [];
  const buffer = (size, usage) => {
    const value = device.createBuffer({ size, usage }); resources.push(value); return value;
  };
  const source = buffer(inputs.length * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const output = buffer(inputs.length * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const readback = buffer(inputs.length * 16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  try {
    device.queue.writeBuffer(source, 0, new Float32Array(inputs.flat()));
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: {
      module: device.createShaderModule({ code: NATIVE_DIFFUSE_AO_WGSL + `
@group(0) @binding(0) var<storage, read> source: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&source)) { return; }
  let value = source[id.x];
  output[id.x] = vec4f(native_diffuse_multi_bounce(value.x, value.yzw), 1.0);
}` }), entryPoint: "main"
    }});
    const command = device.createCommandEncoder();
    const pass = command.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: source } }, { binding: 1, resource: { buffer: output } }
    ]}));
    pass.dispatchWorkgroups(1); pass.end();
    command.copyBufferToBuffer(output, 0, readback, 0, inputs.length * 16);
    device.queue.submit([command.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());
    // Donor fit at visibility=albedo=1 is 1.0001; preserve its small fitting overshoot.
    let maxError = 0;
    for (let i = 0; i < inputs.length; i++) {
      const [v, ...albedo] = inputs[i];
      for (let c = 0; c < 3; c++) {
        const r = albedo[c];
        const expected = Math.max(v, v * (0.6903 + 2.7552*r) + v*v*(0.6417 - 4.7951*r) + v*v*v*(2.0404*r - 0.3324));
        const actual = values[i*4+c];
        maxError = Math.max(maxError, Math.abs(actual - expected));
        assert.ok(Number.isFinite(actual) && actual >= v - 1e-6 && actual <= 1.0002);
        assert.ok(Math.abs(actual - expected) < 1e-6, `${i}/${c}: ${actual} != ${expected}`);
      }
    }
    readback.unmap();
    return { status: "passed", samples: inputs.length, maxError, zeroAndNeutral: true };
  } finally {
    await device.queue.onSubmittedWorkDone(); resources.forEach((r) => r.destroy());
  }
}
