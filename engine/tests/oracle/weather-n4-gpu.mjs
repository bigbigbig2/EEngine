import assert from "node:assert/strict";
import { FogView } from "../../.test-dist/render/environment/FogView.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { fogBindingsWgsl } from "../../.test-dist/shaders/fog.js";
import { PhysicalEnvironmentInput } from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import { packCloudParameters } from "../../.test-dist/render/environment/PhysicalWeather.js";
import { cloudEntries } from "../../.test-dist/render/environment/CloudResources.js";
import { environmentResolveWgsl } from "../../.test-dist/render/passes/EnvironmentResolvePass.js";
import { WeatherEndpoints } from "../../.test-dist/render/environment/WeatherEndpoints.js";
import { GPUCameraState } from "../../.test-dist/render/GPUCameraState.js";
import { WEATHER_ENDPOINT_ABI_WGSL, WEATHER_ENDPOINT_FORMAT } from "../../.test-dist/shaders/weather_endpoint_abi.js";

export async function runWeatherN4Gpu(device) {
  const graphics = new GraphicsContext(device);
  const owner = new FogView(device);
  const retained = [];
  const texture = (descriptor) => {
    const result = device.createTexture(descriptor);
    retained.push(result);
    return result;
  };
  const buffer = (data, usage) => {
    const result = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
    new Uint8Array(result.getMappedRange()).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    );
    result.unmap();
    retained.push(result);
    return result;
  };
  try {
    await owner.prepare();
    const scene = new Scene();
    scene.volumetrics.configureHeight({
      enabled: true,
      scattering: [0.001, 0.002, 0.003],
      extinction: [0.004, 0.005, 0.006],
      heightFalloff: 0,
      maxDistance: 1000,
      solarLighting: false,
      shadows: true,
      localLighting: false
    });
    const camera = new PerspectiveCamera({ aspect: 2, near: 0.1, far: 2000 });
    camera.position.set(0, 10, 0);
    camera.lookAt({ x: 0, y: 10, z: -100 });
    camera.update();
    const input = new PhysicalEnvironmentInput();
    const parameters = buffer(
      packCloudParameters(input.weather.snapshot(), 0, 0.001, [0, 1, 0], [1, 1, 1], [0, 0, 0]),
      GPUBufferUsage.UNIFORM
    );
    const trans = texture({
      size: [256, 64],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    device.queue.writeTexture(
      { texture: trans },
      new Uint16Array(256 * 64 * 4).fill(0x3c00),
      { bytesPerRow: 256 * 8 },
      [256, 64]
    );
    const scatter = texture({
      size: [1, 1, 1],
      dimension: "3d",
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const weather = texture({ size: [1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING });
    const shadow = texture({
      size: [1, 1, 18],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const frame = owner.stage(command, scene, camera, 32, 16, null);
    const coefficientOffset = (21 + scene.volumetrics.snapshot().volumes.length * 7) * 16;
    const coefficients = new Float32Array(frame.cells * 16);
    for (let index = 0; index < frame.cells; index++) {
      coefficients.set([0.004, 0.005, 0.006, 1, 0, 0, 0, 0, 1, 2, 3, 0, 0, 0, 0, 0], index * 16);
    }
    command.writeBuffer(frame.buffer, coefficientOffset, coefficients.buffer, 0, coefficients.byteLength);
    const selection = {
      parameters,
      fogBuffer: frame.buffer,
      shadow: shadow.createView({ dimension: "2d-array" }),
      totalTau: shadow.createView({ dimension: "2d-array" }),
      weather: weather.createView(),
      shape: scatter.createView(),
      detail: scatter.createView(),
      sampler,
      irradiance: weather.createView()
    };
    const environment = {
      luts: {
        views: {
          transmittance: trans.createView(),
          scattering: scatter.createView(),
          higherOrderScattering: scatter.createView()
        },
        sampler
      }
    };
    owner.encodePrefix(command, frame, environment, selection);
    const distances = [0.05, 0.1, 0.4, 7, 35, 200, 900];
    const out = device.createBuffer({
      size: distances.length * 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const read = device.createBuffer({
      size: out.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    retained.push(out, read);
    const code = `${fogBindingsWgsl(0)}
fn fog_sunlight(point: vec3f) -> vec3f { return vec3f(0.0); }
fn fog_skylight(point: vec3f) -> vec3f { return vec3f(0.0); }
fn cloud_solar_world(point: vec3f) -> vec3f { return vec3f(1.0); }
@group(0) @binding(0) var<storage, read_write> result: array<vec4f>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let distances = array<f32, ${distances.length}>(${distances.map((distance) => `${distance}`).join(",")});
  let value = fog_camera_prefix(vec2f(.5), distances[id.x]);
  result[id.x * 2u] = vec4f(value[0], f32(fog_camera_prefix_available(distances[id.x])));
  result[id.x * 2u + 1u] = vec4f(value[1], 0.0);
}`;
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code }),
        entryPoint: "main"
      }
    });
    const pass = command.gpu_encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: out } },
          { binding: 34, resource: { buffer: frame.buffer } }
        ]
      })
    );
    pass.dispatchWorkgroups(distances.length);
    pass.end();
    command.gpu_encoder.copyBufferToBuffer(out, 0, read, 0, out.size);
    command.finish();
    await command.gpuDone;
    await read.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(read.getMappedRange());
    let maximumError = 0;
    distances.forEach((distance, index) => {
      assert.equal(values[index * 8 + 3], 1);
      [0.004, 0.005, 0.006].forEach((sigma, channel) => {
        const expectedT = Math.exp(-sigma * distance);
        const expectedL = ([0.001, 0.004, 0.009][channel] * (1 - expectedT)) / sigma;
        for (const [actual, expected] of [
          [values[index * 8 + channel], expectedL],
          [values[index * 8 + 4 + channel], expectedT]
        ]) {
          maximumError = Math.max(maximumError, Math.abs(actual - expected));
          assert.ok(Math.abs(actual - expected) < 2e-5, `${distance}/${channel}: ${actual} != ${expected}`);
        }
      });
    });
    read.unmap();
    const endpoints = new WeatherEndpoints(device);
    await endpoints.prepare();
    const width = 37,
      height = 21;
    const depth = texture({
      size: [width, height],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
    });
    const lowL = texture({ size: [10, 6], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    const lowT = texture({ size: [10, 6], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    const packedEndpoint = texture({
      size: [width, height],
      format: WEATHER_ENDPOINT_FORMAT,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING
    });
    const view = buffer(new Uint32Array([10, 6, 1, 4, 0, 0, 0, 0]), GPUBufferUsage.UNIFORM);
    const table = buffer(new Uint32Array(61).fill(0xffffffff), GPUBufferUsage.STORAGE);
    const prefix = buffer(new Uint32Array(128), GPUBufferUsage.STORAGE);
    const neutralFog = buffer(new Uint32Array(84), GPUBufferUsage.STORAGE);
    const cameraGpu = new GPUCameraState(device, camera);
    const repairCommand = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    cameraGpu.update(repairCommand);
    const clear = repairCommand.gpu_encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depth.createView(),
        depthLoadOp: "clear",
        depthStoreOp: "store",
        depthClearValue: 0.5
      }
    });
    clear.end();
    const scheduled = endpoints.encode(repairCommand, {
      width,
      height,
      camera: cameraGpu.buffer,
      depth: depth.createView(),
      luminance: lowL.createView(),
      transmission: lowT.createView(),
      output: packedEndpoint.createView(),
      selection: { ...selection, fogBuffer: neutralFog },
      parameters: view,
      table,
      prefix,
      air: [trans.createView(), scatter.createView(), scatter.createView()],
      sampler
    });
    const queueCopy = device.createBuffer({
      size: scheduled.queue.size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const queueRead = device.createBuffer({
      size: scheduled.queue.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const imageRead = device.createBuffer({
      size: 768 * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    retained.push(queueCopy, queueRead, imageRead);
    const copyPipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read_write> result: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) { if id.x < arrayLength(&source) { result[id.x] = source[id.x]; } }
`
        })
      }
    });
    const copy = repairCommand.gpu_encoder.beginComputePass();
    copy.setPipeline(copyPipeline);
    copy.setBindGroup(
      0,
      device.createBindGroup({
        layout: copyPipeline.getBindGroupLayout(0),
        entries: [scheduled.queue, queueCopy].map((buffer, binding) => ({ binding, resource: { buffer } }))
      })
    );
    copy.dispatchWorkgroups(Math.ceil(scheduled.queue.size / 256));
    copy.end();
    repairCommand.gpu_encoder.copyBufferToBuffer(queueCopy, 0, queueRead, 0, queueCopy.size);
    repairCommand.gpu_encoder.copyTextureToBuffer(
      { texture: packedEndpoint },
      { buffer: imageRead, bytesPerRow: 768 },
      [width, height]
    );
    repairCommand.finish();
    await repairCommand.gpuDone;
    await queueRead.mapAsync(GPUMapMode.READ);
    const queueWords = new Uint32Array(queueRead.getMappedRange());
    assert.equal(queueWords[0], width * height, "all NPOT endpoints repaired without truncation");
    assert.equal(
      new Set(queueWords.slice(4, 4 + width * height)).size,
      width * height,
      "unique endpoint writers"
    );
    queueRead.unmap();
    await imageRead.mapAsync(GPUMapMode.READ);
    const optics = new Uint32Array(imageRead.getMappedRange());
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const word = row * 192 + column * 4;
        assert.deepEqual([...optics.slice(word, word + 3)], [0, 0, 0], "clear repair luminance exact");
        assert.equal(optics[word + 3], 0x3fffffff, "clear full-repair RGB transmission exact");
      }
    }
    imageRead.unmap();
    const maskInput = texture({ size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING });
    const maskOutput = texture({ size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.STORAGE_BINDING });
    const transparency = texture({
      size: [width, height], format: "r8unorm", usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const resolved = texture({ size: [width, height], format: "rgba16float", usage: GPUTextureUsage.STORAGE_BINDING });
    const sceneColor = texture({ size: [width, height], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    const exposure = buffer(new Float32Array([1]), GPUBufferUsage.STORAGE);
    const settings = buffer(new Float32Array(4), GPUBufferUsage.UNIFORM);
    const sky = buffer(new Uint32Array(128), GPUBufferUsage.UNIFORM);
    const resolveMasks = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: environmentResolveWgsl(true, false, true, true) }),
        entryPoint: "main"
      }
    });
    const maskEncoder = device.createCommandEncoder();
    const maskPass = maskEncoder.beginComputePass();
    maskPass.setPipeline(resolveMasks);
    maskPass.setBindGroup(0, device.createBindGroup({
      layout: resolveMasks.getBindGroupLayout(0),
      entries: [
        [0, sceneColor.createView()], [1, depth.createView()], [2, { buffer: cameraGpu.buffer }],
        [3, { buffer: settings }], [4, { buffer: exposure }], [5, lowL.createView()],
        [6, resolved.createView()], [7, { buffer: sky }], [11, sampler],
        [14, maskInput.createView()], [15, maskOutput.createView()], [16, transparency.createView()],
        [19, lowL.createView()], [20, lowT.createView()], [21, { buffer: parameters }],
        [28, { buffer: view }], [37, packedEndpoint.createView()]
      ].map(([binding, resource]) => ({ binding, resource }))
    }));
    maskPass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    maskPass.end();
    maskEncoder.copyTextureToBuffer({ texture: transparency }, { buffer: imageRead, bytesPerRow: 256 }, [width, height]);
    device.queue.submit([maskEncoder.finish()]);
    await imageRead.mapAsync(GPUMapMode.READ);
    const transparencyPixels = new Uint8Array(imageRead.getMappedRange());
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        assert.equal(transparencyPixels[row * 256 + column], 0, "T&C uses repaired clear opaque T, not zero low-rate T");
      }
    }
    imageRead.unmap();
    const transmissionInputs = Array.from({ length: 11 }, (_, index) => [
      index / 10, (10 - index) / 10, (index * 7 % 11) / 10, 0
    ]).flat();
    const codecInputs = buffer(new Float32Array(transmissionInputs), GPUBufferUsage.STORAGE);
    const codecResult = device.createBuffer({ size: 11 * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const codecRead = device.createBuffer({ size: codecResult.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    retained.push(codecResult, codecRead);
    const codec = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({ code: `
${WEATHER_ENDPOINT_ABI_WGSL}
@group(0) @binding(0) var<storage, read> inputs: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> outputs: array<vec4f>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let luminance = vec3f(1e-15, 123456.0, 3e30);
  let packed = weather_endpoint_pack(luminance, inputs[id.x].xyz);
  outputs[id.x * 2u] = vec4f(weather_endpoint_luminance(packed), 0.0);
  outputs[id.x * 2u + 1u] = vec4f(weather_endpoint_transmittance(packed), 0.0);
}
` })
      }
    });
    const codecEncoder = device.createCommandEncoder();
    const codecPass = codecEncoder.beginComputePass();
    codecPass.setPipeline(codec);
    codecPass.setBindGroup(0, device.createBindGroup({
      layout: codec.getBindGroupLayout(0),
      entries: [codecInputs, codecResult].map((buffer, binding) => ({ binding, resource: { buffer } }))
    }));
    codecPass.dispatchWorkgroups(11);
    codecPass.end();
    codecEncoder.copyBufferToBuffer(codecResult, 0, codecRead, 0, codecResult.size);
    device.queue.submit([codecEncoder.finish()]);
    await codecRead.mapAsync(GPUMapMode.READ);
    const decoded = new Float32Array(codecRead.getMappedRange());
    let endpointTransmissionError = 0;
    for (let index = 0; index < 11; index++) {
      assert.deepEqual([...decoded.slice(index * 8, index * 8 + 3)], [1e-15, 123456, 3e30].map(Math.fround));
      for (let channel = 0; channel < 3; channel++) {
        const expected = Math.fround(transmissionInputs[index * 4 + channel]);
        endpointTransmissionError = Math.max(endpointTransmissionError, Math.abs(decoded[index * 8 + 4 + channel] - expected));
      }
    }
    assert.ok(endpointTransmissionError <= 1 / 2046 + 1e-7);
    codecRead.unmap();
    cameraGpu.destroy();
    const resolve = environmentResolveWgsl(true, true, true, true);
    assert.ok(!resolve.includes("fn cloud_segment"), "Resolve must not embed the heavy transport");
    assert.ok(!resolve.includes("fn cloud_to_depth"), "Resolve must not own endpoint repair");
    assert.ok(!resolve.includes("fn fog_world_value"), "Resolve consumes published optical products");
    assert.equal(cloudEntries(selection, 8).filter((entry) => entry.binding === 34).length, 1);
    return {
      verdict: "passed",
      homogeneousQueries: distances.length,
      maximumError,
      endpointTransmissionError,
      endpointTransparencyMask: true,
      finiteRgbPrefix: true,
      lightweightResolve: true,
      prefixBytes: frame.cells * 32,
      completeNpotEndpointRepair: width * height
    };
  } finally {
    owner.destroy();
    retained.forEach((resource) => resource.destroy());
    graphics.destroy();
  }
}
