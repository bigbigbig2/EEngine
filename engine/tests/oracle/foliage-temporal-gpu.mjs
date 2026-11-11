import { ALPHA_HASH_WGSL } from "../../src/shaders/alpha_hash.ts";
import { FOLIAGE_FAST_SAMPLING_WGSL } from "../../src/shaders/foliage_sampling.ts";
import {
  FSR3_FOLIAGE_MEASURE_WGSL,
  FSR3_FOLIAGE_DIFFUSE_WGSL
} from "../../src/render/passes/fsr3/Fsr3FoliagePass.ts";
import { packFsr3UpscalerConstants } from "../../src/render/passes/fsr3/Fsr3UpscalerConstants.ts";
import { floatToHalf } from "../../src/loaders/float16.ts";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};

/** Production sampling and foliage kernels, independent finite-sequence and
 * scalar-array expectations. Separate from the real tree visual measurements. */
export async function verifyFoliageTemporal(device) {
  const owned = [];
  const buffer = (size, usage) => {
    const value = device.createBuffer({ size, usage });
    owned.push(value);
    return value;
  };
  const texture = (size, format, storage = false) => {
    const value = device.createTexture({
      size,
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        (storage ? GPUTextureUsage.STORAGE_BINDING : 0)
    });
    owned.push(value);
    return value;
  };
  const pipeline = async (code) => {
    const module = device.createShaderModule({ code });
    const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === "error");
    check(errors.length === 0, JSON.stringify(errors));
    return device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
  };
  const dispatch = (encoder, p, resources, width, height = 1) => {
    const group = device.createBindGroup({
      layout: p.getBindGroupLayout(0),
      entries: resources.map((resource, binding) => ({ binding, resource }))
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(p);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(width, height);
    pass.end();
  };
  device.pushErrorScope("validation");
  let scope = true;
  try {
    const count = 65536;
    const result = buffer(count * 8, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const read = buffer(count * 8, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const strata = await pipeline(`${ALPHA_HASH_WGSL}
@group(0) @binding(0) var<storage, read_write> output: array<vec2f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x;
  let rotation = (f32(index >> 4u) + 0.371) / 4096.0;
  let phase = index & 15u;
  output[index] = vec2f(alpha_hash_temporal_threshold(rotation, phase),
    alpha_hash_temporal_threshold(rotation, phase + 16u));
}`);
    let encoder = device.createCommandEncoder();
    dispatch(encoder, strata, [{ buffer: result }], count / 64);
    encoder.copyBufferToBuffer(result, 0, read, 0, read.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    let values = new Float32Array(read.getMappedRange().slice(0));
    read.unmap();
    let maxCoverageError = 0;
    for (let rotation = 0; rotation < 4096; rotation++) {
      for (const alpha of [0, 0.1, 0.25, 0.5, 0.9, 1]) {
        let accepted = 0;
        for (let phase = 0; phase < 16; phase++) {
          const i = rotation * 16 + phase;
          check(values[i * 2] === values[i * 2 + 1], "stratified phase wrap changed");
          check(Number.isFinite(values[i * 2]), "nonfinite temporal threshold");
          accepted += alpha >= values[i * 2];
        }
        const error = Math.abs(accepted / 16 - alpha);
        maxCoverageError = Math.max(maxCoverageError, error);
        check(error <= 1 / 16 + 1e-7, "stratified sequence lost uniform coverage");
        if (alpha === 0 || alpha === 1) check(error === 0, "alpha endpoint changed");
      }
    }
    const bytes = new Uint8Array(
      await (
        await fetch(new URL("../../src/render/assets/foliage/fast-uniform-r8.bin", import.meta.url))
      ).arrayBuffer()
    );
    check(bytes.length === 128 * 128 * 32, "FAST extent mismatch");
    const noise = texture([128, 128, 32], "r8unorm");
    device.queue.writeTexture(
      { texture: noise },
      bytes,
      { bytesPerRow: 128, rowsPerImage: 128 },
      [128, 128, 32]
    );
    const fast = await pipeline(`${ALPHA_HASH_WGSL}
@group(0) @binding(0) var foliage_noise: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> output: array<vec2f>;
${FOLIAGE_FAST_SAMPLING_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  let pixel = vec2u((i >> 6u) & 127u, (i >> 13u) & 127u);
  output[i] = vec2f(foliage_fast_threshold(pixel, 193u, 71u, 9u, i & 63u),
    foliage_fast_threshold(pixel, 193u, 71u, 17u, i & 63u));
}`);
    encoder = device.createCommandEncoder();
    dispatch(encoder, fast, [noise.createView({ dimension: "2d-array" }), { buffer: result }], count / 64);
    encoder.copyBufferToBuffer(result, 0, read, 0, read.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    values = new Float32Array(read.getMappedRange().slice(0));
    read.unmap();
    const seed = (slot, lifetime) => {
      let n = (slot ^ Math.imul(lifetime, 0x9e3779b9)) >>> 0;
      n = Math.imul(n ^ (n >>> 16), 0x7feb352d) >>> 0;
      n = Math.imul(n ^ (n >>> 15), 0x846ca68b) >>> 0;
      return (n ^ (n >>> 16)) & 65535;
    };
    let mismatch = 0,
      joint = 0,
      first = 0,
      second = 0;
    for (let i = 0; i < count; i++) {
      for (let layer = 0; layer < 2; layer++) {
        const s = seed(193 ^ 71, layer === 0 ? 9 : 17);
        const x = (((i >> 6) & 127) + (s & 127)) & 127;
        const y = (((i >> 13) & 127) + ((s >> 7) & 127)) & 127;
        const z = ((i & 63) + (s >> 14)) & 31;
        const expected = (bytes[(z * 128 + y) * 128 + x] + 0.5) / 256;
        mismatch += Math.abs(values[i * 2 + layer] - expected) > 1e-7;
      }
      first += values[i * 2] < 0.5;
      second += values[i * 2 + 1] < 0.5;
      joint += values[i * 2] < 0.5 && values[i * 2 + 1] < 0.5;
    }
    check(mismatch === 0, "FAST lookup differs from independent byte addressing");
    check(Math.abs(joint / count - 0.25) < 0.02, "overlapping primitive thresholds are correlated");

    const width = 16,
      height = 16;
    const mask = texture([width, height], "rgba8unorm");
    const depth = device.createTexture({
      size: [width, height],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
    });
    owned.push(depth);
    const velocity = texture([width, height], "rg16float");
    const previous = texture([width, height], "rgba16float");
    const luma = texture([width, height], "r16float");
    const receiver = texture([width, height], "rgba32float");
    const transparent = texture([width, height], "r8unorm");
    const current = texture([width, height], "rgba16float", true);
    const raw = texture([width, height], "r8unorm", true);
    const masks = texture([width, height], "rgba8unorm");
    const relaxed = texture([width, height], "r8unorm", true);
    const constants = buffer(160, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(
      constants,
      0,
      packFsr3UpscalerConstants({
        renderSize: [width, height],
        previousFrameRenderSize: [width, height],
        upscaleSize: [width, height],
        previousFrameUpscaleSize: [width, height],
        maxRenderSize: [width, height],
        maxUpscaleSize: [width, height],
        deviceToViewDepth: [0, 0.1, 1, 1],
        jitterOffset: [0, 0],
        previousFrameJitterOffset: [0, 0],
        motionVectorScale: [-1, -1],
        downscaleFactor: [1, 1],
        motionVectorJitterCancellation: [0, 0],
        tanHalfFOV: 1,
        jitterPhaseCount: 16,
        deltaTime: 1 / 60,
        deltaPreExposure: 1,
        viewSpaceToMetersFactor: 1,
        frameIndex: 64,
        velocityFactor: 1,
        reactivenessScale: 1,
        shadingChangeScale: 1,
        accumulationAddedPerFrame: 1 / 3,
        minDisocclusionAccumulation: -1 / 3
      })
    );
    const writeHalf = (target, channels, fn) => {
      const data = new Uint16Array(width * height * channels);
      for (let i = 0; i < width * height; i++) data.set(fn(i).map(floatToHalf), i * channels);
      device.queue.writeTexture({ texture: target }, data, { bytesPerRow: width * channels * 2 }, [
        width,
        height
      ]);
    };
    writeHalf(previous, 4, () => [0.5, 0.5, 0.2, 1]);
    writeHalf(luma, 1, () => [1]);
    const measure = await pipeline(FSR3_FOLIAGE_MEASURE_WGSL);
    const diffuse = await pipeline(FSR3_FOLIAGE_DIFFUSE_WGSL);
    const depthWriter = await device.createRenderPipelineAsync({
      layout: "auto",
      vertex: {
        module: device.createShaderModule({
          code: `
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],0.5,1);
}`
        }),
        entryPoint: "vertex"
      },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });
    const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
    const output = buffer(width * height * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const outputRead = buffer(output.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const reader = await pipeline(`
@group(0) @binding(0) var state: texture_2d<f32>;
@group(0) @binding(1) var confidence: texture_2d<f32>;
@group(0) @binding(2) var relaxation: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let p=vec2i(id.xy); output[id.y*16u+id.x]=vec4f(textureLoad(state,p,0).xz,
    textureLoad(confidence,p,0).x,textureLoad(relaxation,p,0).x);
}`);
    const cases = [];
    for (const mode of [
      "partial",
      "no-foliage",
      "hard-invalid",
      "overlay",
      "fast-motion",
      "depth-change",
      "shading-change"
    ]) {
      const data = new Uint8Array(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        data[i * 4 + 1] = 255;
        data[i * 4 + 2] = mode === "hard-invalid" ? 255 : 0;
        data[i * 4 + 3] = mode !== "no-foliage" && ((i % width) + Math.floor(i / width)) & 1 ? 32 : 0;
      }
      device.queue.writeTexture({ texture: mask }, data, { bytesPerRow: width * 4 }, [width, height]);
      writeHalf(velocity, 2, () => (mode === "fast-motion" ? [0.2, 0] : [0, 0]));
      writeHalf(previous, 4, () => [0.5, 0.5, mode === "depth-change" ? 2 : 0.2, 1]);
      const overlay = new Float32Array(width * height * 4);
      if (mode === "overlay") for (let i = 0; i < width * height; i++) overlay.set([0, 0, 0.75, 1], i * 4);
      device.queue.writeTexture({ texture: receiver }, overlay, { bytesPerRow: width * 16 }, [width, height]);
      const reaction = new Uint8Array(width * height * 4);
      if (mode === "shading-change") for (let i = 0; i < width * height; i++) reaction[i * 4 + 2] = 255;
      device.queue.writeTexture({ texture: masks }, reaction, { bytesPerRow: width * 4 }, [width, height]);
      encoder = device.createCommandEncoder();
      const raster = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: depth.createView(),
          depthLoadOp: "clear",
          depthStoreOp: "store",
          depthClearValue: 0
        }
      });
      raster.setPipeline(depthWriter);
      raster.draw(3);
      raster.end();
      dispatch(
        encoder,
        measure,
        [
          mask.createView(),
          depth.createView(),
          velocity.createView(),
          previous.createView(),
          luma.createView(),
          receiver.createView(),
          transparent.createView(),
          sampler,
          { buffer: constants },
          current.createView(),
          raw.createView()
        ],
        2,
        2
      );
      dispatch(
        encoder,
        diffuse,
        [
          current.createView(),
          raw.createView(),
          masks.createView(),
          { buffer: constants },
          relaxed.createView()
        ],
        2,
        2
      );
      dispatch(
        encoder,
        reader,
        [current.createView(), raw.createView(), relaxed.createView(), { buffer: output }],
        2,
        2
      );
      encoder.copyBufferToBuffer(output, 0, outputRead, 0, output.size);
      device.queue.submit([encoder.finish()]);
      await outputRead.mapAsync(GPUMapMode.READ);
      const v = new Float32Array(outputRead.getMappedRange().slice(0));
      outputRead.unmap();
      let maximum = 0,
        minimum = 1;
      for (let i = 0; i < width * height; i++) {
        check(Array.from(v.subarray(i * 4, i * 4 + 4)).every(Number.isFinite), `nonfinite ${mode}`);
        maximum = Math.max(maximum, v[i * 4 + 3]);
        minimum = Math.min(minimum, v[i * 4 + 3]);
        if (mode === "partial")
          check(
            Math.abs(v[i * 4] - (((i % width) + Math.floor(i / width)) & 1 ? 0.5625 : 0.4375)) < 0.001,
            "coverage EMA differs"
          );
      }
      if (mode === "partial") check(minimum > 0.95, "partial coverage did not reach its consumer");
      else check(maximum === 0, `${mode} retained stale relaxed history`);
      cases.push({ mode, minimum, maximum });
    }
    const validation = await device.popErrorScope();
    scope = false;
    check(!validation, validation?.message);
    return {
      stratified: { rotations: 4096, phases: 16, maxCoverageError },
      fast: { samples: count, mismatch, first: first / count, second: second / count, joint: joint / count },
      foliage: cases
    };
  } finally {
    if (scope) await device.popErrorScope();
    await device.queue.onSubmittedWorkDone();
    for (const resource of owned) resource.destroy();
  }
}
