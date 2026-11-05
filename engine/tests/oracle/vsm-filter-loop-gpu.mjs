import { VSM_SAMPLING_WGSL, vsmSamplingWgsl } from "../../.test-dist/shaders/vsm_sampling.js";
import {
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD,
  VSM_DEPTH_RANGE_BYTE_OFFSET,
  VSM_FOOTPRINT_WORD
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
  const f = Math.fround,
    phase = f(5.588238);
  const noise = fract(f(f(52.9829189) * fract(f(f(f(0.06711056) * phase) + f(f(0.00583715) * phase)))));
  const angle = f(f(6.283185307179586) * noise),
    sine = Math.sin(angle),
    cosine = Math.cos(angle);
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
              const stored = readOffset(light, slot, offset);
              return stored > 0 && stored > reference + offset[0] * gradient[0] + offset[1] * gradient[1]
                ? stored
                : null;
            })
            .filter((v) => v !== null);
          const blocked = blockerDepths.length > 0;
          let soft = 1;
          if (blocked) {
            const average = blockerDepths.reduce((a, b) => a + b, 0) / blockerDepths.length;
            const blur = Math.max(((average - reference) * 2) / Math.max(reference, 0.001), 0.5);
            const radius = (0.015 + ((1 - 0.00390625) * (0.035 - 0.015)) / (0.022949219 - 0.00390625)) * blur;
            soft =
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
              ) / 8;
          }
          const pointOffset = receiver.map((v) => Math.floor(v) + 0.5 - v);
          const point = visible(
            readOffset(light, slot, pointOffset),
            reference + pointOffset[0] * gradient[0] + pointOffset[1] * gradient[1]
          );
          expected.push({ stable, bilinear, query: [point, stable, blocked ? stable : 1, soft] });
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
  output[id.x]=vec4f(vsm_sample_castano_thirteen(query,light,reference,input.gradient.xy),
    vsm_bilinear_tap(query,light,receiver+vec2f(5.25,-4.75),receiver,reference,input.gradient.xy),
    vsm_sample_query(query,light,vec3f(input.gradient.xy,1),reference,0,vec2f(0),false),0);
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
    for (const [caseIndex, mode, footprint] of [
      [0, 0, 0.1],
      [1, 1, 0.1],
      [2, 2, 0.1],
      [3, 2, 512]
    ]) {
      words[VSM_CONTROL_WORD + 2] = mode;
      constants[VSM_FOOTPRINT_WORD] = footprint;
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
          [e.stable, e.bilinear, e.query[caseIndex]].forEach((value, lane) => {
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
    return {
      samples: expected.length,
      comparisons,
      maxError,
      modes: ["point", "stable-pcf", "pcss-bounded-fallback", "pcss-jimenez"],
      patternedAtlas: true,
      crossPageAndMissing: true
    };
  } finally {
    owned.forEach((resource) => resource.destroy());
  }
}
