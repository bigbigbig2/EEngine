import { vsmSamplingWgsl } from "../../.test-dist/shaders/vsm_sampling.js";
import {
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD,
  VSM_DEPTH_RANGE_BYTE_OFFSET,
} from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
const check = (v, m) => {
  if (!v) throw new Error(m);
};
export async function hardwareCompareOracle(device) {
  return { fast: await compareKernel(device, "fast"), quality: await compareKernel(device, "quality") };
}
async function compareKernel(device, quality) {
  const owned = [];
  const buffer = (size, usage, data) => {
    const b = device.createBuffer({ size, usage });
    owned.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const atlas = device.createTexture({
    size: [72, 72],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  owned.push(atlas);
  const rasterModule = device.createShaderModule({
    code: `
@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
  let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return vec4f(p[i],0,1);
}
@fragment fn fs(@builtin(position) p:vec4f)->@builtin(frag_depth) f32 {
  let x=u32(p.x); let y=u32(p.y);
  if ((x+3u*y)%7u==0u) { return 0.0; }
  return 0.3+f32((x+3u*y)%11u)*0.04;
}`,
  });
  const raster = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: { module: rasterModule, entryPoint: "vs" },
    fragment: { module: rasterModule, entryPoint: "fs", targets: [] },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
  });
  const cases = [];
  for (const xy of [
    [0, 0],
    [0.001, 63.999],
    [63.999, 0.001],
    [63.9, 63.9],
    [31.25, 14.75],
    [-0.01, -0.01],
    [64.01, 64.01],
  ])
    for (const reference of [-0.3, 0, 0.3, 0.5, 0.9, 1.2])
      for (const gradient of [
        [0, 0],
        [0.003, -0.002],
        [-0.005, 0.004],
        [0.2, -0.1],
      ])
        cases.push([...xy, reference, 0, ...gradient, 0, 0]);
  const inputs = buffer(
    cases.length * 32,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    new Float32Array(cases.flat()),
  );
  const data = new ArrayBuffer(VSM_PROJECTION_CONSTANT_BYTES),
    f = new Float32Array(data),
    u = new Uint32Array(data);
  f.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  f.set([0, 0, 64, 1], 16);
  u.set([1, 64, 4, 1], VSM_DIMENSIONS_WORD);
  u[VSM_CONTROL_WORD] = 1;
  const uniform = buffer(data.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, data);
  const output = buffer(cases.length * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const readback = buffer(output.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const module = device.createShaderModule({
    code: `
struct GpuPrimitiveTypeTable { direction:vec3f, color:vec3f, }
${vsmSamplingWgsl(false, quality)}
@group(0) @binding(0) var<uniform> vsm_constants:VsmSamplingConstants;
@group(0) @binding(1) var vsm_atlas_depth:texture_depth_2d;
@group(0) @binding(2) var vsm_atlas_sampler:sampler_comparison;
@group(0) @binding(3) var<storage,read> input:array<vec4f>;
@group(0) @binding(4) var<storage,read_write> output:array<f32>;
@group(0) @binding(5) var<storage,read> vsm_sampling_descriptors:array<VsmSamplingDescriptor>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=${cases.length}u){return;}
  let a=input[id.x*2u]; let b=input[id.x*2u+1u];
  let q=VsmPageQuery(vsm_zero_entry(),0u,VSM_QUERY_FINE,VSM_QUERY_FINE);
  output[id.x]=vsm_sample_hardware_pcf(q,a.xy,a.z,b.xy,0.01);
}`,
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" },
  });
  const descriptors = buffer(16, GPUBufferUsage.STORAGE);
  // Auto layout drops descriptor declarations that have no reachable consumer.
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: atlas.createView() },
      {
        binding: 2,
        resource: device.createSampler({
          compare: "greater-equal",
          minFilter: "linear",
          magFilter: "linear",
        }),
      },
      { binding: 3, resource: { buffer: inputs } },
      { binding: 4, resource: { buffer: output } },
    ],
  });
  try {
    const encoder = device.createCommandEncoder();
    const r = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: atlas.createView(),
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });
    r.setPipeline(raster);
    r.draw(3);
    r.end();
    const c = encoder.beginComputePass();
    c.setPipeline(pipeline);
    c.setBindGroup(0, group);
    c.dispatchWorkgroups(Math.ceil(cases.length / 64));
    c.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(readback.getMappedRange());
    let maxError = 0;
    const depth = (x, y) =>
      (x + 3 * y) % 7 === 0 ? 0 : Math.fround(0.3 + Math.fround(((x + 3 * y) % 11) * Math.fround(0.04)));
    const fract = (x) => x - Math.floor(x);
    for (let i = 0; i < cases.length; i++) {
      const [lx, ly, ref, , gx, gy] = cases[i].map(Math.fround);
      const rx = fract(lx / 64) * 64,
        ry = fract(ly / 64) * 64;
      const sx = fract(rx + 0.5),
        sy = fract(ry + 0.5),
        bx = Math.floor(rx + 0.5) - 0.5,
        by = Math.floor(ry + 0.5) - 0.5;
      const uw = [3 - 2 * sx, 1 + 2 * sx],
        vw = [3 - 2 * sy, 1 + 2 * sy];
      const us = [(2 - sx) / uw[0] - 1, sx / uw[1] + 1],
        vs = [(2 - sy) / vw[0] - 1, sy / vw[1] + 1];
      let expected = 0;
      for (let y = 0; y < (quality === "fast" ? 1 : 2); y++)
        for (let x = 0; x < (quality === "fast" ? 1 : 2); x++) {
          const cx = quality === "fast" ? rx : bx + us[x],
            cy = quality === "fast" ? ry : by + vs[y],
            px = 4 + cx - 0.5,
            py = 4 + cy - 0.5,
            x0 = Math.floor(px),
            y0 = Math.floor(py),
            fx = fract(px),
            fy = fract(py);
          const reference = Math.max(
            0,
            ref + (cx - rx) * gx + (cy - ry) * gy + Math.min(0.5 * (Math.abs(gx) + Math.abs(gy)), Math.fround(0.01)),
          );
          const a = reference >= depth(x0, y0) ? 1 : 0,
            b = reference >= depth(x0 + 1, y0) ? 1 : 0,
            c = reference >= depth(x0, y0 + 1) ? 1 : 0,
            d = reference >= depth(x0 + 1, y0 + 1) ? 1 : 0;
          expected +=
            (quality === "fast" ? 1 : uw[x] * vw[y] / 16) * ((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy);
        }
      const error = Math.abs(actual[i] - expected);
      maxError = Math.max(maxError, error);
      check(Number.isFinite(actual[i]) && error < 0.006, `Hardware PCF ${i}: ${actual[i]} vs ${expected}`);
    }
    readback.unmap();
    return {
      cases: cases.length,
      maxError,
      tolerance: 0.006,
      coverage:
        "reverse-Z, empty texels, negative reference, positive/negative plane slopes, full bilinear gutter footprint, signed page boundary",
    };
  } finally {
    for (const r of owned) r.destroy();
  }
}
