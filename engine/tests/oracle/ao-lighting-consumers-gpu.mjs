import assert from "node:assert/strict";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "../../.test-dist/shaders/surface_occlusion.js";
import { SCGI_OCCLUSION_WGSL } from "../../.test-dist/shaders/scgi_occlusion.js";
import { SCGI_ABI_WGSL, SCGI_IRRADIANCE_WGSL } from "../../.test-dist/render/gi/ScgiAbi.js";

export async function runAoLightingConsumersGpu(device) {
  const inputs = [];
  const normalize = (n) => n.map((v) => v / Math.hypot(...n));
  for (const visibility of [0, 0.03, 0.25, 0.6, 0.99, 1]) {
    for (const bent of [
      [0, 1, 0],
      [0.8, 0.5, 0.3],
      [-0.8, 0.5, 0.3]
    ].map(normalize)) {
      for (const light of [
        [0, 1, 0],
        [1, 0, 0],
        [-1, 0, 0],
        [0, -1, 0],
        [0.2, 0.3, 0.4]
      ].map(normalize)) {
        for (const geometric of [0, 0.2, 0.7, 1]) {
          for (const confidence of [0, 0.5, 1]) {
            for (const material of [0, 0.35, 1]) {
              for (const available of [0, 1]) {
                inputs.push([visibility, geometric, confidence, material, ...bent, 0, ...light, available]);
              }
            }
          }
        }
      }
    }
  }
  const source = device.createBuffer({
    size: inputs.length * 48,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const result = device.createBuffer({
    size: inputs.length * 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const staging = device.createBuffer({
    size: result.size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    device.queue.writeBuffer(source, 0, new Float32Array(inputs.flat()));
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({
          code: `${NATIVE_SURFACE_OCCLUSION_WGSL}
${SCGI_OCCLUSION_WGSL}
${SCGI_ABI_WGSL}
${SCGI_IRRADIANCE_WGSL}
@group(0) @binding(0) var<storage, read> inputs: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> outputs: array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&inputs) / 3u) { return; }
  let p = inputs[id.x * 3u];
  let bent = inputs[id.x * 3u + 1u].xyz;
  let light = inputs[id.x * 3u + 2u].xyz;
  let occlusion = NativeSurfaceOcclusion(p.x, p.w, min(p.x, p.w), bent, vec3f(0.0, 1.0, 0.0));
  let micro = native_micro_visibility(light, occlusion);
  let visibility = native_light_visibility(p.y, micro);
  // Signed correction is combined before the nonnegative operation. Screen
  // visibility must not attenuate this already-occluded transport a second time.
  let transport = max(vec3f(.4, .2, .1) + vec3f(-.3, .1, -.2), vec3f(0.0));
  let gi = scgi_compose_diffuse_irradiance(vec3f(2.0), vec3f(p.x), transport, p.w, inputs[id.x * 3u + 2u].w > 0.0);
  outputs[id.x * 2u] = vec4f(micro, visibility, gi.xy);
  outputs[id.x * 2u + 1u] = vec4f(gi.z,
    f32(scgi_has_transport_visibility(3u | (65535u << 10u))),
    f32(scgi_has_transport_visibility(scgi_irradiance_flags(1.0, p.z))),
    f32(scgi_has_transport_visibility(SCGI_TRANSPORT_VISIBILITY)));
}`
        }),
        entryPoint: "main"
      }
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: source } },
          { binding: 1, resource: { buffer: result } }
        ]
      })
    );
    pass.dispatchWorkgroups(Math.ceil(inputs.length / 64));
    pass.end();
    encoder.copyBufferToBuffer(result, 0, staging, 0, result.size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const output = new Float32Array(staging.getMappedRange());
    let maxError = 0;
    for (let i = 0; i < inputs.length; i++) {
      const [ao, geometric, confidence, material, x, y, z, , lx, ly, lz, available] = inputs[i];
      const cosine = Math.max(0, Math.min(1, x * lx + y * ly + z * lz));
      const screenMicro = ao === 1 ? 1 : Math.min(1, (cosine + 0.1) / Math.sqrt(1.0000001 - ao));
      const materialMicro =
        material === 1
          ? 1
          : Math.min(1, (Math.max(0, Math.min(1, ly)) + 0.1) / Math.sqrt(1.0000001 - material));
      const micro = Math.min(screenMicro, materialMicro);
      const gi = [0.1, 0.3, 0].map((v) => (available > 0 ? v * material : 2 * ao));
      const expected = [micro, Math.min(geometric, micro), ...gi];
      for (let c = 0; c < expected.length; c++) {
        const error = Math.abs(output[i * 8 + c] - expected[c]);
        maxError = Math.max(error, maxError);
        assert.ok(error <= 2e-6, `consumer case ${i}/${c}: ${output[i * 8 + c]} != ${expected[c]}`);
      }
      if (ao === 1 && material === 1) assert.equal(output[i * 8], 1);
      assert.ok(output[i * 8] <= materialMicro + 2e-6, "screen AO brightened material micro visibility");
      if (geometric === 0) assert.equal(output[i * 8 + 1], 0);
      assert.deepEqual(
        Array.from(output.slice(i * 8 + 5, i * 8 + 8)),
        [0, 1, 0],
        "confidence cannot replace transport provenance"
      );
    }
    staging.unmap();
    return {
      passed: true,
      cases: inputs.length,
      maxError,
      confidence: [0, 0.5, 1],
      zeroShadowExact: true,
      neutralExact: true
    };
  } finally {
    source.destroy();
    result.destroy();
    staging.destroy();
  }
}
