import assert from "node:assert/strict";
import { FogView } from "../../.test-dist/render/environment/FogView.js";
import { CloudView } from "../../.test-dist/render/environment/CloudView.js";
import { CLOUD_TRANSPORT_WGSL, cloudBindingsWgsl } from "../../.test-dist/shaders/clouds.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../.test-dist/shaders/atmosphere/runtime.js";
export async function runFogM4Gpu(device) {
  const { GraphicsContext } = await import("../../.test-dist/gpu/GraphicsContext.js");
  const { GPUCommandContext } = await import("../../.test-dist/framegraph/GPUCommandContext.js");
  const { Scene } = await import("../../.test-dist/scene/Scene.js");
  const { PerspectiveCamera } = await import("../../.test-dist/camera/PerspectiveCamera.js");
  const { fogBindingsWgsl } = await import("../../.test-dist/shaders/fog.js");
  const scene = new Scene(),
    camera = new PerspectiveCamera({ aspect: 1, near: 0.1, far: 10000 });
  camera.position.set(0, 10, 0);
  camera.lookAt({ x: 0, y: 10, z: -100 });
  camera.update();
  scene.volumetrics.configureHeight({
    enabled: true,
    scattering: [0.001, 0.002, 0.003],
    extinction: [0.004, 0.005, 0.006],
    heightFalloff: 0,
    maxDistance: 1000,
    solarLighting: true,
    g: 0.4
  });
  const volume = {
    transform: { matrix: new Float32Array([20, 0, 0, 0, 0, 20, 0, 0, 0, 0, 20, 0, 0, 10, -30, 1]) },
    density: 1,
    fade_distance: 0,
    particle_spec: {
      scattering: [0.002, 0.001, 0.001],
      extinction: [0.003, 0.002, 0.004],
      g: -0.2,
      radius: 0
    }
  };
  scene.volumetrics.add(volume);
  const graphics = new GraphicsContext(device),
    owner = new FogView(device);
  await owner.prepare();
  const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  const frame = owner.stage(command, scene, camera, 64, 64, null, scene.volumetrics.snapshot(), 40);
  owner.encodeDensity(command, frame);
  const module = device.createShaderModule({
    code: `${fogBindingsWgsl(0, false)}
fn fog_geometry_visibility(p:vec3f)->f32{return 1.0;}
fn cloud_solar_world(p:vec3f)->vec3f{return vec3f(1.0);}
fn fog_sunlight(p:vec3f)->vec3f{return vec3f(2.0,3.0,4.0);}
fn fog_skylight(p:vec3f)->vec3f{return vec3f(.1,.1,.1);}
fn fog_light_count()->u32{return 0u;}
fn fog_light_index(i:u32)->u32{return i;}
@group(0) @binding(0) var<storage,read_write> result:array<vec4f>;
@compute @workgroup_size(1) fn main(){
 let p=vec3f(0.0,6360010.0,-30.0);let a=fog_direct_value(p,vec3f(0.0,0.0,-1.0));let b=fog_direct_value(p,vec3f(0.0,1.0,0.0));
 result[0]=vec4f(a.sigma,0.0);result[1]=vec4f(a.source,0.0);result[2]=vec4f(b.source,0.0);
 let step=fog_beer(vec3f(.004,.005,.006),vec3f(.001,.002,.003),17.0);result[3]=vec4f(step[0],0.0);result[4]=vec4f(step[1],0.0);
 result[5]=vec4f(fog_height_integral(10.0,0.0,17.0,0.0,.1),fog_height_integral(10.0,.7,17.0,0.0,.1),0.0,0.0);
 let thin=fog_box_interval(vec3f(0.0,6360010.0,0.0),vec3f(0.0,0.0,-1.0),mat4x4f(fog_words[21],fog_words[22],fog_words[23],fog_words[24]),1000.0);
 result[6]=vec4f(thin,0.0,0.0);
 let zero=fog_beer(vec3f(0.0),vec3f(1.0,2.0,3.0),.0001);result[7]=vec4f(zero[0],0.0);
}`
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" }
  });
  const out = device.createBuffer({ size: 128, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: 128, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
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
  pass.dispatchWorkgroups(1);
  pass.end();
  command.gpu_encoder.copyBufferToBuffer(out, 0, read, 0, 128);
  command.finish();
  await command.gpuDone;
  await read.mapAsync(GPUMapMode.READ);
  const data = Array.from(new Float32Array(read.getMappedRange()));
  read.unmap();
  const near = (v, e, t = 2e-5) => assert.ok(Math.abs(v - e) <= t * Math.max(1, Math.abs(e)), `${v} != ${e}`);
  [0.007, 0.007, 0.01].forEach((v, i) => near(data[i], v));
  [0.004, 0.005, 0.006].forEach((sigma, i) => {
    near(data[16 + i], Math.exp(-sigma * 17));
    near(data[12 + i], ([0.001, 0.002, 0.003][i] * (1 - Math.exp(-sigma * 17))) / sigma);
  });
  near(data[20], Math.exp(-1) * 17);
  near(data[21], (Math.exp(-1) * (1 - Math.exp(-0.07 * 17))) / 0.07);
  near(data[24], 20);
  near(data[25], 40);
  [0.0001, 0.0002, 0.0003].forEach((v, i) => near(data[28 + i], v));
  assert.ok(
    data.slice(4, 7).some((v, i) => Math.abs(v - data[8 + i]) > 1e-6),
    "direction-dependent HG source"
  );

  // Independent RGB slab oracle drives the real joint air/cloud/fog march.
  // Clear LUT is unit T / zero S, so no atmospheric source can mask lost fog.
  const { packCloudParameters } = await import("../../.test-dist/render/environment/PhysicalWeather.js");
  const packed = packCloudParameters(
    scene.physical_environment.weather.snapshot(),
    0,
    0.001,
    [0, 1, 0],
    [0, 0, 0],
    [0, 0, 0]
  );
  const parameters = device.createBuffer({
    size: packed.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(parameters, 0, packed);
  const trans = device.createTexture({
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
  const scattering = device.createTexture({
    size: [1, 1, 1],
    dimension: "3d",
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING
  });
  const irradiance = device.createTexture({
    size: [1, 1],
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING
  });
  const shadow = device.createTexture({
    size: [1, 1, 18],
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING
  });
  const depth = device.createTexture({
    size: [1, 1],
    format: "depth32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
  });
  const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  const joint = device.createShaderModule({
    code: `${ATMOSPHERE_RUNTIME_WGSL}
${cloudBindingsWgsl(0, 0)}
${CLOUD_TRANSPORT_WGSL}
@group(0) @binding(7) var<storage,read_write> result:array<vec4f>;
@group(0) @binding(8) var test_trans:texture_2d<f32>;
@group(0) @binding(9) var test_scatter:texture_3d<f32>;
@compute @workgroup_size(1) fn main(){
 let p=vec3f(0.0,6360010.0,0.0);
 let optical=cloud_segment(p,vec3f(0.0,0.0,-1.0),60.0,test_trans,test_scatter,test_scatter,cloud_sampler);
 result[0]=vec4f(optical.transmittance,0.0);result[1]=vec4f(optical.luminance,0.0);
 let point = p + vec3f(0.0,0.0,-30.0);
 result[2]=vec4f(fog_incident(point).sun, 0.0);
 result[3]=vec4f(fog_world_value(point,vec3f(0.0,0.0,-1.0)).source,0.0);
 result[4]=vec4f(fog_world_value(point,vec3f(0.0,1.0,0.0)).source,0.0);
 result[5]=vec4f(fog_project(point).z,fog_project(p+vec3f(0.0,0.0,30.0)).z,0.0,0.0);
 result[6]=vec4f(fog_incident(p+vec3f(0.0,0.0,30.0)).sun,0.0);
}`
  });
  const jointPipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: joint, entryPoint: "main" }
  });
  const jointOut = device.createBuffer({ size: 112, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const jointRead = device.createBuffer({
    size: 112,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const constants = new ArrayBuffer(432),
    cf = new Float32Array(constants),
    cu = new Uint32Array(constants);
  cf.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  for (let i = 0; i < 16; i++) {
    cf.set([-50, -50, 100, 1], 16 + i * 4);
  }
  cu.set([4, 1, 0, 1], 80);
  cu.set([2, 1, 0, 0], 84);
  cf.set([-100, 100, 0.005, 1], 92);
  cf.set([0, 10, 0, 1], 100);
  device.queue.writeBuffer(frame.buffer, frame.shadowOffset, constants);
  device.queue.writeBuffer(frame.buffer, frame.shadowOffset + 432, new Float32Array([40, 0, 0, 0]));
  device.queue.writeBuffer(frame.buffer, frame.shadowOffset + 448, new Uint32Array(40 * 4));
  device.queue.writeBuffer(frame.buffer, 124, new Float32Array([1]));
  const headerWords = 21 + scene.volumetrics.volumes.length * 7;
  const coefficients = new Float32Array(frame.cells * 16);
  for (let i = 0; i < frame.cells; i++) {
    // Extinction remains density-owned; incident is direction independent.
    coefficients.set([0.007, 0.007, 0.01, 0, 2, 3, 4, 0, 0.1, 0.1, 0.1, 0, 0, 0, 0, 0], i * 16);
  }
  device.queue.writeBuffer(frame.buffer, headerWords * 16, coefficients);
  const jointCommand = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  const depthClear = jointCommand.gpu_encoder.beginRenderPass({
    colorAttachments: [],
    depthStencilAttachment: {
      view: depth.createView(),
      depthClearValue: 0.9,
      depthLoadOp: "clear",
      depthStoreOp: "store"
    }
  });
  depthClear.end();
  const jointPass = jointCommand.gpu_encoder.beginComputePass();
  jointPass.setPipeline(jointPipeline);
  jointPass.setBindGroup(
    0,
    device.createBindGroup({
      layout: jointPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: parameters } },
        { binding: 1, resource: shadow.createView({ dimension: "2d-array" }) },
        { binding: 2, resource: irradiance.createView() },
        { binding: 3, resource: scattering.createView() },
        { binding: 4, resource: scattering.createView() },
        { binding: 5, resource: sampler },
        { binding: 6, resource: irradiance.createView() },
        { binding: 7, resource: { buffer: jointOut } },
        { binding: 8, resource: trans.createView() },
        { binding: 9, resource: scattering.createView() },
        { binding: 31, resource: shadow.createView({ dimension: "2d-array" }) },
        { binding: 34, resource: { buffer: frame.buffer } }
      ]
    })
  );
  jointPass.dispatchWorkgroups(1);
  jointPass.end();
  jointCommand.gpu_encoder.copyBufferToBuffer(jointOut, 0, jointRead, 0, 112);
  jointCommand.finish();
  await jointCommand.gpuDone;
  await jointRead.mapAsync(GPUMapMode.READ);
  const jointValues = Array.from(new Float32Array(jointRead.getMappedRange()));
  jointRead.unmap();
  [0.004 * 60 + 0.003 * 20, 0.005 * 60 + 0.002 * 20, 0.006 * 60 + 0.004 * 20].forEach((tau, i) =>
    near(jointValues[i], Math.exp(-tau), 5e-4)
  );
  assert.ok(jointValues.slice(3, 7).every(Number.isFinite));
  [2, 3, 4].forEach((value, i) => near(jointValues[8 + i], value));
  near(jointValues[20], 30);
  near(jointValues[21], -30);
  assert.ok(jointValues.slice(24, 27).every((value) => value === 0),
    "behind-camera query must use direct incident fallback, not the front-facing 2/3/4 grid");
  const phase = (cosine, g) => (1 - g * g) / (4 * Math.PI * Math.pow(1 + g * g - 2 * g * cosine, 1.5));
  const sun = scene.physical_environment.sunDirectionWorld;
  for (const [offset, cosine] of [
    [12, -sun[2]],
    [16, sun[1]]
  ]) {
    for (let i = 0; i < 3; i++) {
      const expected =
        [0.001, 0.002, 0.003][i] * (0.1 + [2, 3, 4][i] * phase(cosine, 0.4)) +
        [0.002, 0.001, 0.001][i] * (0.1 + [2, 3, 4][i] * phase(cosine, -0.2));
      near(jointValues[offset + i], expected);
    }
  }
  [parameters, trans, scattering, irradiance, shadow, depth, jointOut, jointRead].forEach((v) => v.destroy());
  const version = scene.volumetrics.version;
  volume.density = 0.25;
  assert.ok(scene.volumetrics.version > version, "direct edits change media publication");
  scene.volumetrics.remove(volume);
  const aborted = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  owner.stage(aborted, scene, camera, 64, 64, null);
  aborted.abort(new Error("intentional"));
  const retry = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  const retried = owner.stage(retry, scene, camera, 64, 64, null);
  assert.equal(retried.complex, false);
  assert.equal(retried.cells, 4 * 4 * 48);
  retry.finish();
  await retry.gpuDone;
  out.destroy();
  read.destroy();
  owner.destroy();
  graphics.destroy();
  return {
    compiled: true,
    numeric: data,
    joint: jointValues,
    complexBytes: frame.bytes,
    simpleBytes: retried.bytes,
    checks: 33
  };
}
