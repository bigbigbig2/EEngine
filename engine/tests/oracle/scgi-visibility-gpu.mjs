import assert from "node:assert/strict";
import { SCGI_VISIBILITY_WGSL } from "../../.test-dist/render/gi/ScgiVisibility.js";

export async function runScgiVisibilityGpu(device) {
  const input = new Float32Array([
    1,1,.5,0,
    .25,.0625,.5,0,
    .2,.05,.6,0,
    .8,.65,.9,0,
    0,0,0,0,
    .1,.0100001,.8,0
  ]);
  const source = device.createBuffer({ size: input.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const output = device.createBuffer({ size: 1024, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: output.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  try {
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { entryPoint: "main", module: device.createShaderModule({ code: `
${SCGI_VISIBILITY_WGSL}
@group(0) @binding(0) var<storage, read> input: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < 6u) { let v = input[id.x]; output[id.x] = vec4f(scgi_moment_weight(v.xy, v.z), 0.0, 0.0, 0.0); }
  if (id.x < 48u) {
    let normal = select(vec3f(0.0, 0.0, 1.0), normalize(vec3f(0.3, 0.4, 0.5)), id.x >= 16u);
    let direction = scgi_visibility_direction(normal, id.x % 16u);
    output[8u + id.x] = vec4f(scgi_visibility_uv(normal, direction), dot(normal, direction), length(direction));
  }
}` }) }
    });
    device.queue.writeBuffer(source, 0, input);
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [source,output].map((buffer,binding) => ({ binding, resource: { buffer } })) }));
    pass.dispatchWorkgroups(1); pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, read.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(read.getMappedRange());
    for (let i = 0; i < 6; i++) {
      const [mean, mean2, distance] = input.subarray(i*4,i*4+3);
      const variance = Math.abs(mean2 - mean*mean);
      const expected = distance <= mean ? 1 : (variance / (variance + (distance-mean)**2)) ** 3;
      assert.ok(Math.abs(values[i*4] - expected) < 2e-6, "independent f64 moment acceptance");
    }
    assert.equal(values[4], 0, "zero-variance occluder rejects a point beyond it");
    assert.equal(values[0], 1, "open birth does not pretend to have measured an occluder");
    for (let i = 0; i < 48; i++) {
      const at = (8+i)*4;
      assert.ok(Math.abs(values[at] - (i%4)) < 2e-6, "hemioct x roundtrip");
      assert.ok(Math.abs(values[at+1] - Math.floor((i%16)/4)) < 2e-6, "hemioct y roundtrip");
      assert.ok(values[at+2] > 0 && Math.abs(values[at+3]-1) < 2e-6);
    }
    read.unmap();
    return { passed: true, momentCases: 6, directionRoundtrips: 48, profile: "f32 normalized 4x4 hemisphere depth moments" };
  } finally { source.destroy(); output.destroy(); read.destroy(); }
}
