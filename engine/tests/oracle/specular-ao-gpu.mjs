import assert from "node:assert/strict";
import { SPECULAR_AMBIENT_OCCLUSION_WGSL } from "../../.test-dist/shaders/specular_ambient_occlusion.js";

export async function runSpecularAoGpuOracle(device) {
  const inputs = [];
  for (const noV of [-0.2, 0, 0.25, 0.5, 1, 1.2]) {
    for (const visibility of [-0.1, 0, 0.1, 0.25, 0.5, 0.75, 1, 1.1]) {
      for (const roughness of [-0.2, 0, 0.04, 0.1, 0.25, 0.5, 0.75, 1, 1.2]) {
        inputs.push([noV, visibility, roughness, 0]);
      }
    }
  }
  const source = device.createBuffer({
    size: inputs.length * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const output = device.createBuffer({
    size: inputs.length * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const readback = device.createBuffer({
    size: inputs.length * 4,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  try {
    device.queue.writeBuffer(source, 0, new Float32Array(inputs.flat()));
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({
          code: SPECULAR_AMBIENT_OCCLUSION_WGSL + `
@group(0) @binding(0) var<storage, read> inputs: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> outputs: array<f32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&inputs)) {
    return;
  }
  let input = inputs[id.x];
  outputs[id.x] = eengine_specular_ao_lagarde(input.x, input.y, input.z);
}`
        }),
        entryPoint: "main"
      }
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: source } },
        { binding: 1, resource: { buffer: output } }
      ]
    });
    const command = device.createCommandEncoder();
    const pass = command.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(inputs.length / 64));
    pass.end();
    command.copyBufferToBuffer(output, 0, readback, 0, inputs.length * 4);
    device.queue.submit([command.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(readback.getMappedRange());
    let maxError = 0;
    for (let index = 0; index < inputs.length; index++) {
      const [noV, visibility, roughness] = inputs[index];
      const nv = Math.min(1, Math.max(0, noV));
      const ao = Math.min(1, Math.max(0, visibility));
      const r = Math.min(1, Math.max(0, roughness));
      const expected = Math.min(1, Math.max(0, (nv + ao) ** (2 ** (-16 * r * r - 1)) - 1 + ao));
      maxError = Math.max(maxError, Math.abs(actual[index] - expected));
      assert.ok(Number.isFinite(actual[index]), `non-finite output at ${index}`);
      assert.ok(actual[index] >= 0 && actual[index] <= 1, `out of range at ${index}`);
      assert.ok(Math.abs(actual[index] - expected) <= 2e-6, `${index}: ${actual[index]} != ${expected}`);
      if (visibility === 1) {
        assert.equal(actual[index], 1, "neutral AO must preserve specular response");
      }
    }
    readback.unmap();
    return { status: "passed", samples: inputs.length, maxError };
  } finally {
    await device.queue.onSubmittedWorkDone();
    source.destroy();
    output.destroy();
    readback.destroy();
  }
}
