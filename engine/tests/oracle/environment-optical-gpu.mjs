import assert from "node:assert/strict";
import { OPTICAL_TRANSPORT_WGSL } from "../../.test-dist/shaders/working_color.js";

/** Independent double matrix calculation vs the exact shared production helper. */
export async function runEnvironmentOpticalGpu(device) {
  const source = [2, 0.3, 0.1],
    light = [0.4, 0.1, 0.2],
    t = [0.2, 0.7, 0.9];
  const M = [
    [0.627404, 0.329282, 0.0433136],
    [0.069097, 0.91954, 0.0113612],
    [0.0163916, 0.0880132, 0.895595]
  ];
  const inv = [
    [1.660490394, -0.587639093, -0.072851598],
    [-0.12454997, 1.13289988, -0.008347965],
    [-0.018151119, -0.100578725, 1.11872983]
  ];
  const mul = (a, b) => a.map((row) => row.reduce((sum, value, i) => sum + value * b[i], 0));
  const c = mul(inv, source),
    expected = mul(
      M,
      light.map((v, i) => v + t[i] * c[i])
    );
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({
        code: `${OPTICAL_TRANSPORT_WGSL}
@group(0) @binding(0) var<storage,read_write> out: array<vec4f>;
@compute @workgroup_size(1) fn main(){
 let c=vec3f(2.0,0.3,0.1); let l=vec3f(0.4,0.1,0.2); let t=vec3f(0.2,0.7,0.9);
 out[0]=vec4f(eengine_apply_optical_transport(c,l,t),1.0);
 out[1]=vec4f(eengine_apply_optical_transport(c,vec3f(0.0),vec3f(1.0)),1.0);
 out[2]=vec4f(eengine_apply_optical_transport(c*4.0,l*4.0,t),1.0);
}`
      })
    }
  });
  const output = device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: 48, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: output } }]
      })
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, 48);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const actual = Array.from(new Float32Array(read.getMappedRange()));
    read.unmap();
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(actual[i] - expected[i]) < 2e-6);
      assert.ok(Math.abs(actual[4 + i] - source[i]) < 2e-6);
      assert.ok(Math.abs(actual[8 + i] - 4 * expected[i]) < 8e-6);
    }
    const wrong = source.map((v, i) => v * t[i] + mul(M, light)[i]);
    assert.ok(
      expected.some((v, i) => Math.abs(v - wrong[i]) > 0.01),
      "negative control rejects cross-basis diagonal multiply"
    );
    return { actual, expected, wrong, identity: true, exposure: true };
  } finally {
    await device.queue.onSubmittedWorkDone();
    output.destroy();
    read.destroy();
  }
}
