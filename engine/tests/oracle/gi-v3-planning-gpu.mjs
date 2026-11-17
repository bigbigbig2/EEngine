import assert from "node:assert/strict";
import { GI_V3_EXCEPTION_WGSL } from "../../.test-dist/render/gi/v3/GiV3Abi.js";
import { GI_V3_DISTANCE_BOUND_WGSL } from "../../.test-dist/render/gi/v3/GiV3Math.js";
import { GI_V3_SPONZA_PLANNING } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import { planGiV3Capacity } from "../../.test-dist/render/gi/v3/GiV3Capacity.js";

/** Minimal M0 feasibility only: no voxelizer, distance transform, DDA, solver,
 * scene or production consumer is claimed by this oracle. */
export async function runGiV3PlanningGpu(device) {
  const plan = planGiV3Capacity(1920, 1080, device.limits, GI_V3_SPONZA_PLANNING);
  const cases = [];
  const seeds = [[0, 0, 0], [7, 7, 7], [3, 4, 2]];
  for (const h of [0.2, 1, 3.2]) {
    for (let z = 0; z < 8; z++) {
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          for (const offset of [[0, 0, 0], [-0.49, 0.49, 0.25]]) {
            const center = [x, y, z];
            const p = center.map((c, a) => Math.fround((c + 0.5 + offset[a]) * h));
            const m = Math.min(...seeds.map((s) => s.reduce((v, c, a) => v + Math.abs(c - center[a]), 0)));
            const delta = Math.fround(Math.hypot(...offset.map((c) => c * h)));
            const boundary = Math.max(0, Math.min(...p.flatMap((c) => [c, 8 * h - c])));
            const truth = Math.min(...seeds.map((s) => Math.hypot(...s.map((c, a) => Math.max(c * h - p[a], 0, p[a] - (c + 1) * h)))));
            cases.push({ input: [m, Math.fround(h), delta, Math.fround(boundary)], truth: Math.min(truth, boundary) });
          }
        }
      }
    }
  }
  // Unknown/empty-local-seed cells are limited by valid-domain exit.
  cases.push({ input: [1000, 1, 0, 0], truth: 0 });
  cases.push({ input: [1000, 1, 0, 0.125], truth: 0.125 });
  const count = cases.length;
  const source = device.createBuffer({ size: count * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const output = device.createBuffer({ size: (count + 16) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readback = device.createBuffer({ size: output.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const attachments = device.createBuffer({ size: 192, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const bankBuffers = [];
  try {
    for (let bank = 0; bank < 4; bank++) {
      const buffer = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(buffer, 0, new Uint32Array([1000 + bank]));
      bankBuffers.push(buffer);
    }
    device.queue.writeBuffer(source, 0, Float32Array.from(cases.flatMap((c) => c.input)));
    const attachmentWords = new Uint32Array(48);
    attachmentWords[24] = 0xfedcba98;
    attachmentWords[24 + 16] = 0x12345678;
    attachmentWords[24 + 22] = 0x7ffffffe;
    device.queue.writeBuffer(attachments, 0, attachmentWords);
    const code = `
${GI_V3_EXCEPTION_WGSL}
${GI_V3_DISTANCE_BOUND_WGSL}
@group(0) @binding(0) var<storage, read> cases: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> output: array<f32>;
@group(0) @binding(2) var<storage, read> attachments: array<GiExceptionSurface>;
@group(0) @binding(3) var<storage, read> bank_0: array<u32>;
@group(0) @binding(4) var<storage, read> bank_1: array<u32>;
@group(0) @binding(5) var<storage, read> bank_2: array<u32>;
@group(0) @binding(6) var<storage, read> bank_3: array<u32>;
var<workgroup> distance_scratch: array<u32, 512>;
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  for (var at = lane; at < 512u; at += 128u) {
    distance_scratch[at] = at;
  }
  workgroupBarrier();
  if (id.x < arrayLength(&cases)) {
    let c = cases[id.x];
    output[id.x] = gi_local_distance_lower_bound(u32(c.x), c.y, c.z, c.w);
  }
  if (id.x == 0u) {
    output[arrayLength(&cases)] = f32(distance_scratch[511]);
    output[arrayLength(&cases) + 1u] = f32(arrayLength(&attachments));
    output[arrayLength(&cases) + 2u] = select(0.0, 1.0,
      attachments[1].instance_identity.x == 0xfedcba98u &&
      attachments[1].state.x == 0x12345678u &&
      attachments[1].candidate_radiance.x == 0x7ffffffeu);
    output[arrayLength(&cases) + 3u] = f32(bank_0[0] + bank_1[0] + bank_2[0] + bank_3[0]);
  }
}
`;
    const module = device.createShaderModule({ label: "GI V3/M0 lower-bound feasibility", code });
    const info = await module.getCompilationInfo();
    assert.deepEqual(info.messages.filter((m) => m.type === "error"), []);
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: source } },
      { binding: 1, resource: { buffer: output } },
      { binding: 2, resource: { buffer: attachments } },
      ...bankBuffers.map((buffer, index) => ({ binding: index + 3, resource: { buffer } }))
    ] });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(count / 128));
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());
    let positive = 0;
    for (let i = 0; i < count; i++) {
      assert.ok(Number.isFinite(values[i]) && values[i] >= 0, `case ${i} finite lower bound`);
      assert.ok(values[i] <= cases[i].truth, `case ${i}: ${values[i]} exceeds box-union distance ${cases[i].truth}`);
      if (values[i] > 0) positive++;
    }
    assert.ok(positive > 1000, "a permanently zero distance cannot pass");
    assert.equal(values[count], 511);
    assert.equal(values[count + 1], 2, "exception record stride is 96 bytes");
    assert.equal(values[count + 2], 1, "exception identity/state/radiance offsets match full u32 lanes");
    assert.equal(values[count + 3], 4006, "four explicit storage banks require no binding arrays");
    for (let i = count + 4; i < count + 16; i++) assert.equal(values[i], 0, "tail remains initialized");
    readback.unmap();
    return { scope: "M0 scalar bound/workgroup feasibility, not production distance transform", cases: count, positive,
      worldBytes: plan.worldBytes, viewBytes: plan.viewBytes, requiredWorkgroupBytes: 2048 };
  } finally {
    source.destroy();
    output.destroy();
    readback.destroy();
    attachments.destroy();
    for (const buffer of bankBuffers) buffer.destroy();
  }
}
