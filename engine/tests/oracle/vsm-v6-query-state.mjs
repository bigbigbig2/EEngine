import { VSM_SAMPLING_WGSL } from "../../.test-dist/shaders/vsm_sampling.js";
import {
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD,
  VSM_DEPTH_RANGE_BYTE_OFFSET,
  VSM_SELECTOR_WORD,
} from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
const check = (v, m) => {
  if (!v) throw new Error(m);
};
/** Independently authored descriptors exercise the production query's fine,
 * coarse, stale/dirty/missing rejection and transition endpoint eligibility. */
export async function queryStateOracle(device) {
  const owned = [];
  const make = (size, usage, data) => {
    const b = device.createBuffer({ size, usage });
    owned.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const bytes = new ArrayBuffer(VSM_PROJECTION_CONSTANT_BYTES),
    f = new Float32Array(bytes),
    u = new Uint32Array(bytes);
  f.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  for (let i = 0; i < 3; i++) f.set([-32 * 2 ** i, -32 * 2 ** i, 64 * 2 ** i, 2 ** i / 64], 16 + i * 4);
  u.set([64, 64, 4, 1], VSM_DIMENSIONS_WORD);
  u.set([3, 1, 0, 0], VSM_CONTROL_WORD);
  f.set([0, 0, 0.16, 0], VSM_PARAMETERS_WORD);
  f.set([0, 1, 1, 1], VSM_DEPTH_RANGE_BYTE_OFFSET / 4);
  f.set([0, 0, 0, 1], VSM_SELECTOR_WORD);
  const constants = make(bytes.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, bytes);
  const per = 4096 + 16,
    words = new Uint32Array(per * 3 * 4);
  for (let i = 0; i < words.length / 4; i++) words[i * 4 + 2] = 2;
  const descriptors = make(words.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, words);
  const output = make(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC),
    readback = make(16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const module = device.createShaderModule({
    code: `
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,}
${VSM_SAMPLING_WGSL}
@group(0) @binding(0) var<uniform> vsm_constants:VsmSamplingConstants;
@group(0) @binding(1) var<storage,read> vsm_sampling_descriptors:array<VsmSamplingDescriptor>;
@group(0) @binding(2) var<storage,read_write> output:vec4u;
@group(0) @binding(3) var vsm_atlas_depth:texture_depth_2d;
@group(0) @binding(4) var vsm_atlas_sampler:sampler_comparison;
@compute @workgroup_size(1) fn main(){
 let query=vsm_query_selected(vec2f(.25),1u);
 let weight=vsm_clip_transition_weight(60.0,1u);
 let next=vsm_lookup(2u,vec2f(.25),0u);
 let eligible=query.status==VSM_QUERY_FINE&&query.level==1u&&weight>0.0&&next.status==VSM_QUERY_FINE;
 output=vec4u(query.status,query.level,query.target_status,select(0u,1u,eligible));
}`,
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" },
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: constants } },
      { binding: 1, resource: { buffer: descriptors } },
      { binding: 2, resource: { buffer: output } },
    ],
  });
  const cases = [
    { name: "fine", fine: 0, next: 2, coarse: 2, expected: [0, 1, 0, 0] },
    { name: "ready transition", fine: 0, next: 0, coarse: 2, expected: [0, 1, 0, 1] },
    { name: "dirty fine falls to coarse", fine: 4, next: 2, coarse: 1, expected: [1, 1, 4, 0] },
    { name: "stale fine falls to coarse", fine: 3, next: 2, coarse: 1, expected: [1, 1, 3, 0] },
    { name: "missing fine falls to adjacent fine", fine: 2, next: 0, coarse: 1, expected: [0, 2, 2, 0] },
    { name: "coarse is no transition endpoint", fine: 0, next: 2, coarse: 1, expected: [0, 1, 0, 0] },
    { name: "all missing neutral query", fine: 2, next: 2, coarse: 2, expected: [2, 1, 2, 0] },
  ];
  try {
    for (const c of cases) {
      for (let i = 0; i < words.length / 4; i++) words[i * 4 + 2] = 2;
      words[(per + 0) * 4 + 2] = c.fine;
      words[(per * 2 + 0) * 4 + 2] = c.next;
      words[(per + 4096) * 4 + 2] = c.coarse;
      device.queue.writeBuffer(descriptors, 0, words);
      const encoder = device.createCommandEncoder(),
        p = encoder.beginComputePass();
      p.setPipeline(pipeline);
      p.setBindGroup(0, group);
      p.dispatchWorkgroups(1);
      p.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const result = Array.from(new Uint32Array(readback.getMappedRange()));
      readback.unmap();
      check(
        result.every((v, i) => v === c.expected[i]),
        c.name + ": " + result + " expected " + c.expected,
      );
    }
    return { cases: cases.map((c) => c.name) };
  } finally {
    for (const b of owned) b.destroy();
  }
}
