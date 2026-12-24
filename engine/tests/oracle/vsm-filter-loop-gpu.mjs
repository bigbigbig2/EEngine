import { VSM_SAMPLING_WGSL, vsmSamplingWgsl } from "../../.test-dist/shaders/vsm/vsm_sampling.js";
import { VSM_RECEIVER_DEMAND_WGSL } from "../../.test-dist/shaders/vsm/vsm_receiver_demand.js";
import { VSM_FILTER_SUPPORT_WGSL } from "../../.test-dist/shaders/vsm/vsm_filter_support.js";
import {
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD,
  VSM_DEPTH_RANGE_BYTE_OFFSET,
  VSM_FOOTPRINT_WORD,
  VSM_PCSS_PROJECTION_WORD
} from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";

/** Independent scalar atlas sampler: exercises the shared loop kernels with
 * patterned depths, reverse Z, plane correction, gutters and missing neighbours.
 * The full page/transition lifecycle remains in vsm-quality-contract. */
export async function runVsmFilterLoopGpuOracle(device) {
  const owned = [];
  const buffer = (size, usage, data) => {
    const result = device.createBuffer({ size, usage, mappedAtCreation: !!data });
    owned.push(result);
    if (data) {
      new Uint8Array(result.getMappedRange()).set(new Uint8Array(data.buffer));
      result.unmap();
    }
    return result;
  };
  const mod = (n, d) => ((n % d) + d) % d;
  const fract = (n) => n - Math.floor(n);
  const depth = (x, y) => mod(x * 5 + y * 3, 17) / 32;
  const visible = (stored, reference) => (stored > 0 && stored > reference ? 0 : 1);
  const mix = (a, b, t) => a * (1 - t) + b * t;
  const lookup = (x, y) => {
    const wx = Math.floor(x / 8),
      wy = Math.floor(y / 8);
    if (wx < -2 || wx >= 2 || wy < -2 || wy >= 2) return null;
    const key = mod(wy, 4) * 4 + mod(wx, 4);
    return key === 5 ? null : [mod(wx, 4), mod(wy, 4)];
  };
  const readOffset = (light, slot, offset) => {
    const p = light.map((v, axis) => fract(v / 8) * 8 + offset[axis]);
    if (p.every((v) => v >= -1 && v < 9)) {
      return depth(slot[0] * 10 + 1 + Math.floor(p[0]), slot[1] * 10 + 1 + Math.floor(p[1]));
    }
    const target = light.map((v, axis) => v + offset[axis]);
    const next = lookup(...target);
    if (!next) return 0;
    const texel = target.map((v) => Math.max(-1, Math.min(8, Math.floor(fract(v / 8) * 8))));
    return depth(next[0] * 10 + 1 + texel[0], next[1] * 10 + 1 + texel[1]);
  };
  const tap = (light, slot, position, reference, gradient) => {
    const receiver = light.map((v) => fract(v / 8) * 8);
    const lower = position.map((v) => Math.floor(v - 0.5));
    const fraction = position.map((v) => fract(v - 0.5));
    const values = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1]
    ].map((corner) => {
      const offset = corner.map((v, axis) => lower[axis] + v + 0.5 - receiver[axis]);
      const stored = readOffset(light, slot, offset);
      return visible(stored, reference + offset[0] * gradient[0] + offset[1] * gradient[1]);
    });
    return mix(mix(values[0], values[1], fraction[0]), mix(values[2], values[3], fraction[0]), fraction[1]);
  };
  const castano = (light, slot, reference, gradient) => {
    const receiver = light.map((v) => fract(v / 8) * 8);
    const axes = receiver.map((value) => {
      const s = fract(value + 0.5);
      const weights = [4 - 3 * s, 7, 1 + 3 * s];
      return {
        base: Math.floor(value + 0.5) - 0.5,
        weights,
        offsets: [(3 - 2 * s) / weights[0] - 2, (3 + s) / 7, s / weights[2] + 2]
      };
    });
    let sum = 0;
    for (let y = 0; y < 3; y++)
      for (let x = 0; x < 3; x++) {
        sum +=
          axes[0].weights[x] *
          axes[1].weights[y] *
          tap(
            light,
            slot,
            [axes[0].base + axes[0].offsets[x], axes[1].base + axes[1].offsets[y]],
            reference,
            gradient
          );
      }
    return sum / 144;
  };
  const blockers = [
    [0.125, -0.375],
    [-0.125, 0.375],
    [0.625, 0.125],
    [-0.375, -0.625],
    [-0.625, 0.625],
    [-0.875, -0.125],
    [0.375, 0.875],
    [0.875, -0.875]
  ];
  const spiral = [
    [-0.7071, 0.7071],
    [0, -0.875],
    [0.5303, 0.5303],
    [-0.625, 0],
    [0.3536, -0.3536],
    [0, 0.375],
    [-0.1768, -0.1768],
    [0.125, 0]
  ];
  // Static source IGN uses phase 1. Match its f32 noise arithmetic before
  // evaluating the independent scalar eight-tap Jimenez convolution.
  const f = Math.fround;
  const rotation = (frame) => {
    const phase = f(f(5.588238) * frame);
    const noise = fract(f(f(52.9829189) * fract(f(f(f(0.06711056) * phase) + f(f(0.00583715) * phase)))));
    const angle = f(f(6.283185307179586) * noise);
    return [Math.sin(angle), Math.cos(angle)];
  };
  const inputs = [],
    expected = [];
  for (const x of [-15.75, -8.125, -0.25, 0.125, 7.875, 15.75]) {
    for (const y of [-15.25, -8.125, -0.125, 0.375, 7.875, 15.25]) {
      const light = [x, y],
        slot = lookup(x, y);
      if (!slot) continue;
      for (const reference of [0.173, 0.373, 0.573])
        for (const gradient of [
          [0, 0],
          [0.007, -0.003],
          [-0.011, 0.005]
        ]) {
          inputs.push(x, y, reference, 0, gradient[0], gradient[1], 0, 0);
          const stable = castano(light, slot, reference, gradient);
          const receiver = light.map((v) => fract(v / 8) * 8);
          const bilinear = tap(
            light,
            slot,
            receiver.map((v, i) => v + [5.25, -4.75][i]),
            reference,
            gradient
          );
          const blockerDepths = blockers
            .map((p) => {
              const offset = p.map((v) => v * 2);
              const receiver = light.map((value) => fract(value / 8) * 8);
              const point = receiver.map((value, axis) => value + offset[axis] - 0.5);
              const lower = point.map(Math.floor);
              const fraction = point.map(fract);
              const depths = [[0, 0], [1, 0], [0, 1], [1, 1]].map((corner) =>
                readOffset(light, slot, corner.map((value, axis) => lower[axis] + value + 0.5 - receiver[axis])));
              const stored = mix(mix(depths[0], depths[1], fraction[0]), mix(depths[2], depths[3], fraction[0]), fraction[1]);
              return stored > 0 && stored > reference + offset[0] * gradient[0] + offset[1] * gradient[1]
                ? stored
                : null;
            })
            .filter((v) => v !== null);
          const softAtPhase = (frame) => {
            const [sine, cosine] = rotation(frame);
            const average = blockerDepths.reduce((a, b) => a + b, 0) / Math.max(blockerDepths.length, 1);
            const gap = blockerDepths.length ? average - reference : 0;
            const blur = Math.max((gap * 2) / Math.max(1 + reference, 0.001), 0.5);
            const radius = (0.015 + ((1 - 0.00390625) * (0.035 - 0.015)) / (0.022949219 - 0.00390625)) * blur;
            return (
              spiral.reduce(
                (sum, p) =>
                  sum +
                  tap(
                    light,
                    slot,
                    [
                      receiver[0] + (cosine * p[0] + sine * p[1]) * radius,
                      receiver[1] + (-sine * p[0] + cosine * p[1]) * radius
                    ],
                    reference,
                    gradient
                  ),
                0
              ) / 8
            );
          };
          const pointOffset = receiver.map((v) => Math.floor(v) + 0.5 - v);
          const point = visible(
            readOffset(light, slot, pointOffset),
            reference + pointOffset[0] * gradient[0] + pointOffset[1] * gradient[1]
          );
          expected.push({ stable, bilinear, query: [point, stable], softAtPhase, noBlocker: blockerDepths.length === 0 });
        }
    }
  }
  try {
    const constants = new Float32Array(VSM_PROJECTION_CONSTANT_BYTES / 4),
      words = new Uint32Array(constants.buffer);
    constants.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    constants.set([-16, -16, 32, 1], 16);
    words.set([4, 8, 1, 4, 1, 1, 1, 0], VSM_DIMENSIONS_WORD);
    constants.set([0, 0, 0, 2], VSM_PARAMETERS_WORD);
    constants.set([0, 1, 1, 1], VSM_DEPTH_RANGE_BYTE_OFFSET / 4);
    constants.set([2, 0.001, 4, 1], VSM_PCSS_PROJECTION_WORD);
    constants.set([0.1, 0, 0, 1], VSM_FOOTPRINT_WORD);
    const descriptors = new Uint32Array(20 * 4);
    for (let key = 0; key < 20; key++)
      descriptors.set([key % 4, Math.floor(key / 4), key === 5 ? 2 : 0, 0], key * 4);
    const storage = GPUBufferUsage.STORAGE;
    const uniform = buffer(constants.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, constants);
    const directory = buffer(descriptors.byteLength, storage, descriptors);
    const positions = buffer(inputs.length * 4, storage, new Float32Array(inputs));
    const output = buffer(expected.length * 16, storage | GPUBufferUsage.COPY_SRC);
    const readback = buffer(output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const atlas = device.createTexture({
      size: [40, 40],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    owned.push(atlas);
    const shader = device.createShaderModule({
      code: `
@vertex fn vs(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  return vec4f(array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],0,1);
}
@fragment fn fs(@builtin(position) p:vec4f) -> @builtin(frag_depth) f32 {
  return f32((u32(p.x)*5u+u32(p.y)*3u)%17u)/32.0;
}`
    });
    const raster = await device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vs" },
      fragment: { module: shader, entryPoint: "fs", targets: [] },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });
    const source = `
struct GpuPrimitiveTypeTable { direction:vec3f, color:vec3f, }
${VSM_SAMPLING_WGSL}
@group(0) @binding(0) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(1) var<storage,read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(0) @binding(2) var vsm_atlas_depth: texture_depth_2d;
@group(0) @binding(3) var vsm_atlas_sampler: sampler;
struct Input { point:vec4f, gradient:vec4f, }
@group(0) @binding(4) var<storage,read> inputs: array<Input>;
@group(0) @binding(5) var<storage,read_write> output: array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
  if id.x >= arrayLength(&inputs) { return; }
  let input=inputs[id.x]; let light=input.point.xy; let reference=input.point.z;
  let query=vsm_lookup(0u,light,0u); let receiver=fract(light/8.0)*8.0;
  vsm_prepare_filter_context(query,light);
  output[id.x]=vec4f(vsm_sample_castano_thirteen(query,light,reference,input.gradient.xy,false),
    vsm_bilinear_tap(query,light,receiver+vec2f(5.25,-4.75),receiver,reference,input.gradient.xy),
    vsm_sample_query(query,light,vec3f(input.gradient.xy,1),reference,0,vec2f(0),vsm_constants.control.w!=0u,false),0);
}`;
    const module = device.createShaderModule({ code: source });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" }
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: { buffer: directory } },
        { binding: 2, resource: atlas.createView() },
        { binding: 3, resource: device.createSampler() },
        { binding: 4, resource: { buffer: positions } },
        { binding: 5, resource: { buffer: output } }
      ]
    });
    const variants = new Map();
    for (const mode of ["point", "stable-pcf", "soft-pcss"]) {
      const module = device.createShaderModule({
        code: source.replace(VSM_SAMPLING_WGSL, vsmSamplingWgsl(false, mode))
      });
      const specialized = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "main" }
      });
      const entries = [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: { buffer: directory } },
        { binding: 2, resource: atlas.createView() },
        { binding: 3, resource: device.createSampler() },
        { binding: 4, resource: { buffer: positions } },
        { binding: 5, resource: { buffer: output } }
      ];
      variants.set(mode, {
        pipeline: specialized,
        group: device.createBindGroup({ layout: specialized.getBindGroupLayout(0), entries })
      });
    }
    const initial = device.createCommandEncoder();
    const pass = initial.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: atlas.createView(),
        depthLoadOp: "clear",
        depthStoreOp: "store",
        depthClearValue: 0
      }
    });
    pass.setPipeline(raster);
    pass.draw(3);
    pass.end();
    device.queue.submit([initial.finish()]);
    let maxError = 0,
      comparisons = 0;
    for (const [caseIndex, mode, footprint, temporalControl] of [
      [0, 0, 0.1, 0],
      [1, 1, 0.1, 0],
      [2, 2, 0.1, 0],
      [3, 2, 512, 0],
      [3, 2, 512, 1],
      [3, 2, 512, 2],
      [3, 2, 512, 64]
    ]) {
      words[VSM_CONTROL_WORD + 2] = mode;
      constants[VSM_FOOTPRINT_WORD] = footprint;
      words[VSM_CONTROL_WORD + 3] = temporalControl;
      device.queue.writeBuffer(uniform, 0, constants);
      const modeName = ["point", "stable-pcf", "soft-pcss"][mode];
      for (const variant of [{ pipeline, group }, variants.get(modeName)]) {
        const encoder = device.createCommandEncoder(),
          compute = encoder.beginComputePass();
        compute.setPipeline(variant.pipeline);
        compute.setBindGroup(0, variant.group);
        compute.dispatchWorkgroups(Math.ceil(expected.length / 64));
        compute.end();
        encoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
        device.queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const actual = new Float32Array(readback.getMappedRange().slice(0));
        readback.unmap();
        expected.forEach((e, i) =>
          [e.stable, e.bilinear, mode === 2 ? e.softAtPhase(temporalControl === 0 ? 1 : temporalControl - 1) : e.query[caseIndex]].forEach((value, lane) => {
            const error = Math.abs(actual[i * 4 + lane] - value);
            maxError = Math.max(maxError, error);
            comparisons++;
            if (!(error < 2e-5))
              throw new Error(
                `VSM filter mode=${mode} sample=${i} lane=${lane}: ${actual[i * 4 + lane]} != ${value}`
              );
          })
        );
      }
    }
    const coarseDescriptors = new Uint32Array(4112 * 4);
    for (let key = 0; key < 4112; key++) coarseDescriptors[key * 4 + 2] = 2;
    coarseDescriptors.set([0, 0, 1, 0], 4099 * 4);
    coarseDescriptors.set([3, 3, 1, 0], 4096 * 4);
    const coarseDirectory = buffer(coarseDescriptors.byteLength, storage | GPUBufferUsage.COPY_DST, coarseDescriptors);
    constants.set([-256, -256, 512, 1], 16);
    words[VSM_DIMENSIONS_WORD] = 64;
    device.queue.writeBuffer(uniform, 0, constants);
    const coarseModule = device.createShaderModule({ code: `
struct GpuPrimitiveTypeTable { direction:vec3f, color:vec3f, }
${VSM_SAMPLING_WGSL}
@group(0) @binding(0) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(1) var<storage,read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(0) @binding(2) var vsm_atlas_depth: texture_depth_2d;
@group(0) @binding(3) var vsm_atlas_sampler: sampler;
@group(0) @binding(5) var<storage,read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main() {
  let light = vec2f(-8.0, 8.0);
  let query = vsm_lookup(0u, light, 5u);
  vsm_prepare_filter_context(query,light);
  output[0] = vec4f(vsm_sample_depth_offset(query, light, vec2f(2.0, 0.0)), 0, 0, 0);
}` });
    const coarsePipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: coarseModule, entryPoint: "main" } });
    const coarseGroup = device.createBindGroup({ layout: coarsePipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: { buffer: coarseDirectory } },
      { binding: 2, resource: atlas.createView() },
      { binding: 5, resource: { buffer: output } },
    ] });
    const coarseEncoder = device.createCommandEncoder();
    const coarsePass = coarseEncoder.beginComputePass();
    coarsePass.setPipeline(coarsePipeline);
    coarsePass.setBindGroup(0, coarseGroup);
    coarsePass.dispatchWorkgroups(1);
    coarsePass.end();
    coarseEncoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    device.queue.submit([coarseEncoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const coarseActual = new Float32Array(readback.getMappedRange().slice(0, 16))[0];
    readback.unmap();
    const coarseExpected = depth(32, 31);
    if (coarseActual !== coarseExpected) throw new Error(`VSM coarse cross-page: ${coarseActual} != ${coarseExpected}`);
    const fallbackModule = device.createShaderModule({ code: `
struct GpuPrimitiveTypeTable { direction:vec3f, color:vec3f, }
${VSM_SAMPLING_WGSL}
@group(0) @binding(0) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(1) var<storage,read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(0) @binding(2) var vsm_atlas_depth: texture_depth_2d;
@group(0) @binding(3) var vsm_atlas_sampler: sampler;
@group(0) @binding(5) var<storage,read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main() {
  let query = VsmPageQuery(0u,0u,0u,0u,0u,0u,0u);
  let light = vec2f(-8.0,8.0);
  vsm_prepare_filter_context(query,light);
  vsm_sampling_complete = true;
  let stored = vsm_sample_depth_offset(query,light,vec2f(64.0,0.0));
  output[0] = vec4f(stored,select(0.0,1.0,vsm_sampling_complete),0,0);
}` });
    const fallbackPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: fallbackModule, entryPoint: "main" } });
    const fallbackGroup = device.createBindGroup({ layout: fallbackPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: { buffer: coarseDirectory } },
      { binding: 2, resource: atlas.createView() },
      { binding: 5, resource: { buffer: output } }
    ] });
    const fallbackEncoder = device.createCommandEncoder();
    const fallbackPass = fallbackEncoder.beginComputePass();
    fallbackPass.setPipeline(fallbackPipeline);
    fallbackPass.setBindGroup(0, fallbackGroup);
    fallbackPass.dispatchWorkgroups(1);
    fallbackPass.end();
    fallbackEncoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    device.queue.submit([fallbackEncoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const fallbackActual = Array.from(new Float32Array(readback.getMappedRange().slice(0, 16)));
    readback.unmap();
    if (fallbackActual[0] !== coarseExpected || fallbackActual[1] !== 1) throw new Error(`VSM missing fine page did not resolve ready coarse: ${fallbackActual}`);
    coarseDescriptors[4096 * 4 + 2] = 4;
    device.queue.writeBuffer(coarseDirectory, 0, coarseDescriptors);
    const missingEncoder = device.createCommandEncoder();
    const missingPass = missingEncoder.beginComputePass();
    missingPass.setPipeline(fallbackPipeline);
    missingPass.setBindGroup(0, fallbackGroup);
    missingPass.dispatchWorkgroups(1);
    missingPass.end();
    missingEncoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    device.queue.submit([missingEncoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const missingActual = Array.from(new Float32Array(readback.getMappedRange().slice(0, 16)));
    readback.unmap();
    if (missingActual[1] !== 0) throw new Error("VSM dirty coarse depth was mistaken for valid empty coverage");
    const emptyModule = device.createShaderModule({ code: `
struct GpuPrimitiveTypeTable { direction:vec3f, color:vec3f, }
${VSM_SAMPLING_WGSL}
@group(0) @binding(0) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(1) var<storage,read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(0) @binding(2) var vsm_atlas_depth: texture_depth_2d;
@group(0) @binding(3) var vsm_atlas_sampler: sampler;
@group(0) @binding(5) var<storage,read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main() {
  let query = vsm_lookup(0u,vec2f(0.0),0u);
  output[0] = vec4f(f32(query.status),vsm_sample_query(query,vec2f(0),vec3f(0,1,0),0.5,0,vec2f(0),false,false),0,0);
}` });
    coarseDescriptors.set([0, 0, 2, 7], 0);
    device.queue.writeBuffer(coarseDirectory, 0, coarseDescriptors);
    const emptyPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: emptyModule, entryPoint: "main" } });
    const emptyGroup = device.createBindGroup({ layout: emptyPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: { buffer: coarseDirectory } },
      { binding: 2, resource: atlas.createView() },
      { binding: 3, resource: device.createSampler() },
      { binding: 5, resource: { buffer: output } }
    ] });
    const emptyEncoder = device.createCommandEncoder();
    const emptyPass = emptyEncoder.beginComputePass();
    emptyPass.setPipeline(emptyPipeline);
    emptyPass.setBindGroup(0, emptyGroup);
    emptyPass.dispatchWorkgroups(1);
    emptyPass.end();
    emptyEncoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    device.queue.submit([emptyEncoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const emptyActual = Array.from(new Float32Array(readback.getMappedRange().slice(0, 16)));
    readback.unmap();
    if (emptyActual[0] !== 6 || emptyActual[1] !== 1) throw new Error("Unresident certified empty page did not bypass filtering");
    const requested = buffer(Math.ceil(8224 / 32) * 4, storage | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    const seeds = new Uint32Array(Math.ceil(8224 / 32));
    const minimumDepth = new Uint32Array(8224);
    const seedPage = 4112;
    seeds[seedPage >>> 5] = 1 << (seedPage & 31);
    minimumDepth[seedPage] = new Uint32Array(new Float32Array([0.5]).buffer)[0];
    const seedBuffer = buffer(seeds.byteLength, storage, seeds);
    const minimumBuffer = buffer(minimumDepth.byteLength, storage, minimumDepth);
    // Current receiver producer preserves the compact active seed-word list.
    // Supply the one actual word the isolated expand_support dispatch consumes,
    // rather than the old pre-compaction zero buffer. The 3x3 expected support
    // below is unchanged (same negative/wrapped coordinates and blur).
    const summaryWords=Math.ceil(seeds.length/32);
    const activityWords=new Uint32Array(4+summaryWords+seeds.length);
    activityWords[3]=1;
    activityWords[4+summaryWords]=seedPage>>>5;
    const activity = buffer(activityWords.byteLength, storage, activityWords);
    const coverageWords = new Uint32Array(4 + seeds.length * 2).fill(0xffffffff);
    const coverage = buffer(coverageWords.byteLength, storage, coverageWords);
    constants.set([-256, -256, 512, 1], 20);
    words[VSM_CONTROL_WORD] = 2;
    words.set([16, 16, 8, 64], VSM_DIMENSIONS_WORD);
    constants.set([1 / 16, 1 / 16, 4, 1], VSM_PARAMETERS_WORD);
    device.queue.writeBuffer(uniform, 0, constants);
    const supportModule = device.createShaderModule({ code: VSM_RECEIVER_DEMAND_WGSL });
    const supportPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: supportModule, entryPoint: "expand_support" } });
    const supportGroup = device.createBindGroup({ layout: supportPipeline.getBindGroupLayout(0), entries: [
      { binding: 3, resource: { buffer: uniform } },
      { binding: 4, resource: { buffer: requested } },
      { binding: 9, resource: { buffer: activity } },
      { binding: 11, resource: { buffer: minimumBuffer } },
      { binding: 12, resource: { buffer: seedBuffer } },
      { binding: 13, resource: { buffer: coverage } },
    ] });
    const supportEncoder = device.createCommandEncoder();
    const supportPass = supportEncoder.beginComputePass();
    supportPass.setPipeline(supportPipeline);
    supportPass.setBindGroup(0, supportGroup);
    supportPass.dispatchWorkgroups(5);
    supportPass.end();
    supportEncoder.copyBufferToBuffer(requested, 0, readback, 0, requested.size);
    device.queue.submit([supportEncoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const supportWords = new Uint32Array(readback.getMappedRange().slice(0, requested.size));
    readback.unmap();
    const expectedSupport = new Uint32Array(seeds.length);
    for (let row = -1; row <= 1; row++) for (let column = -1; column <= 1; column++) {
      const page = 4112 + mod(row, 64) * 64 + mod(column, 64);
      expectedSupport[page >>> 5] |= 1 << (page & 31);
    }
    if (!supportWords.every((word, index) => word === expectedSupport[index])) throw new Error("VSM PCSS support lost a negative-coordinate or wrapped page");
    const invariantModule = device.createShaderModule({ code: `
${VSM_FILTER_SUPPORT_WGSL}
@group(0) @binding(0) var<storage,read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main() {
  let ranges = array<vec2f,3>(vec2f(-8.0,8.0),vec2f(-64.0,64.0),vec2f(-16.0,256.0));
  for (var index = 0u; index < 3u; index++) {
    let range = ranges[index];
    let inverse = 1.0 / (range.y - range.x);
    let receiver = (range.y - 2.0) * inverse;
    let blocker = (range.y + 3.0) * inverse;
    let gap = (blocker - receiver) / inverse;
    let light_z = range.y - receiver / inverse;
    output[index] = vec4f(vsm_pcss_blur(gap,light_z,4.0,vec4f(10.0,0.01,20.0,1.0)),gap,light_z,0);
  }
}` });
    const invariantPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: invariantModule, entryPoint: "main" } });
    const invariantGroup = device.createBindGroup({ layout: invariantPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: output } }] });
    const invariantEncoder = device.createCommandEncoder();
    const invariantPass = invariantEncoder.beginComputePass();
    invariantPass.setPipeline(invariantPipeline);
    invariantPass.setBindGroup(0, invariantGroup);
    invariantPass.dispatchWorkgroups(1);
    invariantPass.end();
    invariantEncoder.copyBufferToBuffer(output, 0, readback, 0, 48);
    device.queue.submit([invariantEncoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const invariantActual = Array.from(new Float32Array(readback.getMappedRange().slice(0, 48)));
    readback.unmap();
    for (let index = 0; index < 3; index++) {
      if (Math.abs(invariantActual[index * 4] - 2.5) > 2e-5 ||
        Math.abs(invariantActual[index * 4 + 1] - 5) > 2e-5) throw new Error("PCSS penumbra changed with cache depth encoding");
    }
    const noBlockerFiltered = expected.filter((sample) => sample.noBlocker && sample.softAtPhase(1) < 0.9).length;
    if (noBlockerFiltered === 0) throw new Error("VSM regression fixture did not cover a missed blocker with a surviving filtered shadow");

    const debtAtlas = device.createTexture({ size: [4, 4], format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    owned.push(debtAtlas);
    const cornerShader = device.createShaderModule({ code: `
@vertex fn vs(@builtin(vertex_index) corner: u32) -> @builtin(position) vec4f {
  return vec4f(array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3))[corner], 0, 1);
}
@fragment fn fs(@builtin(position) pixel: vec4f) -> @builtin(frag_depth) f32 {
  return select(0.75, 0.5, all(vec2u(pixel.xy) == vec2u(1u)));
}
@fragment fn old_fs(@builtin(position) pixel: vec4f) -> @builtin(frag_depth) f32 {
  return select(0.75, 0.0, all(vec2u(pixel.xy) == vec2u(1u)));
}` });
    const cornerPipeline = (entryPoint) => device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module: cornerShader, entryPoint: "vs" },
      fragment: { module: cornerShader, entryPoint, targets: [] },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });
    const cornerPipelines = [await cornerPipeline("old_fs"), await cornerPipeline("fs")];
    const debtSample = device.createShaderModule({ code: `
struct GpuPrimitiveTypeTable { direction: vec3f, color: vec3f, }
${VSM_SAMPLING_WGSL}
@group(0) @binding(0) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(1) var<storage, read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(0) @binding(2) var vsm_atlas_depth: texture_depth_2d;
@group(0) @binding(3) var vsm_atlas_sampler: sampler;
@group(0) @binding(4) var<storage, read_write> output: array<f32>;
@compute @workgroup_size(1) fn main() {
  let light = vec2f(1.0);
  let query = vsm_lookup(0u, light, 0u);
  vsm_prepare_filter_context(query, light);
  let depth = vsm_bilinear_depth(query, light, vec2f(0.0));
  output[0] = depth;
  output[1] = f32(depth > 0.6);
}` });
    const debtPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: debtSample, entryPoint: "main" } });
    const debtDirectory = buffer(16, storage, new Uint32Array([0, 0, 0, 0]));
    const debtGroup = device.createBindGroup({ layout: debtPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: debtDirectory } },
      { binding: 2, resource: debtAtlas.createView() }, { binding: 3, resource: device.createSampler() },
      { binding: 4, resource: { buffer: output } }
    ] });
    constants.set([0, 0, 2, 1], 16);
    words.set([1, 2, 1, 1], VSM_DIMENSIONS_WORD);
    device.queue.writeBuffer(uniform, 0, constants);
    const blockerMixedDepth = [];
    for (const corner of cornerPipelines) {
      const encoder = device.createCommandEncoder();
      const init = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
        view: debtAtlas.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0.75
      } });
      init.setPipeline(corner);
      init.draw(3);
      init.end();
      const pass = encoder.beginComputePass();
      pass.setPipeline(debtPipeline);
      pass.setBindGroup(0, debtGroup);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 8);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      blockerMixedDepth.push([...new Float32Array(readback.getMappedRange(0, 8))]);
      readback.unmap();
    }
    if (JSON.stringify(blockerMixedDepth) !== JSON.stringify([[0.5625, 0], [0.6875, 1]])) {
      throw new Error(`A below-reference changed corner must still affect interpolated PCSS blocker: ${blockerMixedDepth}`);
    }
    return {
      samples: expected.length,
      comparisons,
      maxError,
      modes: ["point", "stable-pcf", "pcss-jimenez"],
      patternedAtlas: true,
      crossPageAndMissing: true,
      noBlockerSamples: expected.filter((sample) => sample.noBlocker).length,
      noBlockerFiltered,
      temporalPhases: [0, 1, 63],
      coarseCrossPage: { actual: coarseActual, expected: coarseExpected },
      pcssSupportPages: 9,
      missingFineUsesCoarse: true,
      dirtyCoarseUnqualified: true,
      independentDepthEncoding: true,
      blockerMixedDepth,
      certifiedEmptyUnresident: true
    };
  } finally {
    owned.forEach((resource) => resource.destroy());
  }
}
