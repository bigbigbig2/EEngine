import assert from "node:assert/strict";
import { CloudResources } from "../../.test-dist/render/environment/CloudResources.js";
import { CloudView } from "../../.test-dist/render/environment/CloudView.js";
import { CloudDemand } from "../../.test-dist/render/environment/CloudDemand.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import { PhysicalEnvironmentInput } from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { cloudBindingsWgsl, CLOUD_TRANSPORT_WGSL } from "../../.test-dist/shaders/clouds.js";
import { cloudEntries } from "../../.test-dist/render/environment/CloudResources.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../.test-dist/shaders/atmosphere/runtime.js";
import { GPUCameraState } from "../../.test-dist/render/GPUCameraState.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { packCloudParameters } from "../../.test-dist/render/environment/PhysicalWeather.js";
import { CLOUD_DENSITY_WGSL, CLOUD_TYPES_WGSL } from "../../.test-dist/shaders/clouds.js";
import {
  CLOUD_PREFIX_QUERY_WGSL,
  CLOUD_VARIANCE_CLIP_WGSL
} from "../../.test-dist/render/environment/CloudView.js";

export async function runWeatherM3Gpu(device) {
  const environment = new PhysicalEnvironmentRuntime(device),
    view = new CloudView(device),
    demand = new CloudDemand(device);
  const graphics = new GraphicsContext(device);
  const input = new PhysicalEnvironmentInput();
  const base = input.weather.snapshot().layers;
  // This oracle verifies the 2x2 four-phase sparse closure against a full
  // reference; pin it instead of following the engine default (4x4 + march
  // jitter since 2026-11-24, whose per-refresh offsets differ from the reference).
  input.weather.configure({
    enabled: true,
    viewPhaseStride: 2,
    marchJitter: false,
    coverage: 0.65,
    layers: base.map((l) => ({ ...l, density: l.density * 0.01 }))
  });
  try {
    await environment.preparePipelines();
    await environment.clouds.prepare();
    await environment.ibl.prepareCloudPipelines();
    await view.prepare();
    await demand.prepare();
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const snapshot = input.snapshot();
    const generation = environment.record(command.gpu_encoder, snapshot);
    if (generation !== null)
      environment.writeParameters((buffer, data) => command.writeBuffer(buffer, 0, data, 0, data.byteLength));
    const scope = {};
    const timestamps = device.createQuerySet({ type: "timestamp", count: 2 });
    const solarTimes = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
    });
    const solarRead = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    command.gpu_encoder
      .beginComputePass({ timestampWrites: { querySet: timestamps, beginningOfPassWriteIndex: 0 } })
      .end();
    const selected = environment.selectView(command, snapshot, [0, 0, 0], true, scope);
    command.gpu_encoder
      .beginComputePass({ timestampWrites: { querySet: timestamps, endOfPassWriteIndex: 1 } })
      .end();
    command.gpu_encoder.resolveQuerySet(timestamps, 0, 2, solarTimes, 0);
    command.gpu_encoder.copyBufferToBuffer(solarTimes, 0, solarRead, 0, 16);
    assert.ok(selected.clouds && selected.ibl);
    command.finish();
    await command.gpuDone;
    if (generation !== null) environment.commit(generation, command.gpuDone);
    environment.commitViews(command.gpuDone);
    await solarRead.mapAsync(GPUMapMode.READ);
    const times = new BigUint64Array(solarRead.getMappedRange());
    const initialSolarIblMs = Number(times[1] - times[0]) / 1e6;
    solarRead.unmap();
    solarRead.destroy();
    solarTimes.destroy();
    timestamps.destroy();
    const selection = selected.clouds;
    // Actual production density/phase/BSM helper and joint transport, with an
    // independent high-step solar reference in the same fixed density field.
    const module = device.createShaderModule({
      code: `${ATMOSPHERE_RUNTIME_WGSL}\n${cloudBindingsWgsl(0, 0)}\n${CLOUD_TRANSPORT_WGSL}
@group(0) @binding(8) var check_t:texture_2d<f32>;
@group(0) @binding(9) var check_s:texture_3d<f32>;
@group(0) @binding(10) var check_h:texture_3d<f32>;
@group(0) @binding(11) var check_sampler:sampler;
@group(0) @binding(7) var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(1) fn main(){
 for(var i=0u;i<8u;i++){
  let world=vec3f(0.0,f32(i)*1000.0,0.0);let planet=world+vec3f(0.0,6360000.0,0.0);
  let media=cloud_media(planet,0.0);let sun=cloud_parameters.sun_scattering.xyz;
  let intervals=cloud_intervals(planet,sun,200000.0,cloud_parameters);
  var tau=0.0;
  for(var layer=0u;layer<intervals.count;layer++){
   let range=intervals.ranges[layer];let ds=(range.y-range.x)/1024.0;
   for(var j=0u;j<1024u;j++){tau+=cloud_media(planet+sun*(range.x+(f32(j)+.5)*ds),0.0).extinction*ds;}
  }
  output[i]=vec4f(media.extinction,cloud_solar_tau(world,0.0),tau,cloud_multiple(tau,.2));
 }
 output[12]=vec4f(cloud_solar_world(vec3f(0.0)),exp(-cloud_solar_tau(vec3f(0.0),0.0)),cloud_phase(.2,1.0),cloud_multiple(1.3,.2));
 var carried=cloud_ray_state(vec3f(0.0,1.0,0.0));var error_t=0.0;var error_l=0.0;
 let origin=vec3f(0.0,6360000.0,0.0);
 for(var segment=0u;segment<10u;segment++) {
  let low=1000.0+f32(segment)*200.0;let high=low+200.0;
  cloud_update_air(&carried,origin,vec3f(0.0,1.0,0.0),low,high,check_t,check_s,check_h,check_sampler);
  let equivalent=cloud_step(carried.sigma_air,carried.air_source,200.0);
  let exact=cloud_air(origin+vec3f(0.0,low,0.0),origin+vec3f(0.0,high,0.0),check_t,check_s,check_h,check_sampler);
  error_t=max(error_t,max(max(abs(equivalent.transmittance.x-exact.transmittance.x),abs(equivalent.transmittance.y-exact.transmittance.y)),abs(equivalent.transmittance.z-exact.transmittance.z)));
  error_l=max(error_l,max(max(abs(equivalent.luminance.x-exact.luminance.x),abs(equivalent.luminance.y-exact.luminance.y)),abs(equivalent.luminance.z-exact.luminance.z)));
 }
 output[13]=vec4f(error_t,error_l,0.0,0.0);
 let optics=cloud_step(vec3f(.2,.4,.8),vec3f(.3,.5,.7),3.0);
 output[8]=vec4f(optics.luminance,0.0);output[9]=vec4f(optics.transmittance,0.0);
 let partial=cloud_partial(cloud_identity(),optics,.25);
 output[10]=vec4f(partial.luminance,0.0);output[11]=vec4f(partial.transmittance,0.0);
}`
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" }
    });
    const output = device.createBuffer({
      size: 14 * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const read = device.createBuffer({
      size: 14 * 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const e = device.createCommandEncoder();
    const pass = e.beginComputePass();
    pass.setPipeline(pipeline);
    // Auto layout eliminates unused air/irradiance and sampler declarations.
    const entries = cloudEntries(selection, 0).filter((entry) => entry.binding <= 5 || entry.binding === 31);
    entries.push(
      { binding: 7, resource: { buffer: output } },
      { binding: 8, resource: environment.luts.views.transmittance },
      { binding: 9, resource: environment.luts.views.scattering },
      { binding: 10, resource: environment.luts.views.higherOrderScattering },
      { binding: 11, resource: environment.luts.sampler },
      { binding: 6, resource: selection.irradiance }
    );
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
    pass.dispatchWorkgroups(1);
    pass.end();
    e.copyBufferToBuffer(output, 0, read, 0, 14 * 16);
    device.queue.submit([e.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const values = [...new Float32Array(read.getMappedRange())];
    read.unmap();
    read.destroy();
    output.destroy();
    for (let i = 0; i < 3; i++) {
      const sigma = [0.2, 0.4, 0.8][i],
        source = [0.3, 0.5, 0.7][i];
      assert.ok(
        Math.abs(values[32 + i] - (source * (1 - Math.exp(-sigma * 3))) / sigma) < 2e-6,
        "step analytic"
      );
      assert.ok(
        Math.abs(values[40 + i] - (source * (1 - Math.exp(-sigma * 0.75))) / sigma) < 2e-6,
        "partial analytic"
      );
    }
    assert.ok(values.every(Number.isFinite));
    assert.ok(
      values[52] < 0.0001 && values[53] < 0.0001,
      "carried atmosphere endpoints agree with existing interval mathematics"
    );
    assert.ok(
      Math.abs(values[48] - values[49]) < 0.001,
      "total solar agrees with full depth nodes below clouds"
    );
    const phase = (cosine, attenuation) =>
      [0.7, -0.2].reduce((sum, base) => {
        const g = base * attenuation;
        return (
          sum +
          ((0.5 / (4 * Math.PI)) * (1 - g * g)) / Math.max(1e-7, Math.pow(1 + g * g - 2 * g * cosine, 1.5))
        );
      }, 0);
    assert.ok(Math.abs(values[50] - phase(0.2, 1)) < 1e-7, "independent dual HG phase");
    let multiple = 0;
    for (let octave = 0; octave < 8; octave++) {
      const c = Math.pow(0.5, octave);
      multiple += c * Math.exp(-1.3 * c) * phase(0.2, c);
    }
    assert.ok(Math.abs(values[51] - multiple) < 1e-7, "independent eight-octave scattering");
    const transmissionErrors = Array.from({ length: 8 }, (_, i) =>
      Math.abs(Math.exp(-values[i * 4 + 1]) - Math.exp(-values[i * 4 + 2]))
    );
    assert.ok(
      Math.max(...transmissionErrors) < 0.02,
      `selected BSM profile transmission error at sampled depths ${JSON.stringify({ transmissionErrors, values: values.slice(0, 32) })}`
    );
    const lifecycle = [];
    for (const time of [0.01, 0.09, 0.1, 0.11, 0.12, 0.13, 0.14, 0.15, 0.16]) {
      input.setTimeSeconds(time);
      const c = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const frame = input.snapshot();
      const g = environment.record(c.gpu_encoder, frame);
      if (g !== null) environment.writeParameters((b, d) => c.writeBuffer(b, 0, d, 0, d.byteLength));
      const qs = device.createQuerySet({ type: "timestamp", count: 2 });
      const qr = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      });
      const rb = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      c.gpu_encoder
        .beginComputePass({ timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0 } })
        .end();
      const next = environment.selectView(c, frame, [time * 100, 0, 0], true, scope);
      c.gpu_encoder.beginComputePass({ timestampWrites: { querySet: qs, endOfPassWriteIndex: 1 } }).end();
      c.gpu_encoder.resolveQuerySet(qs, 0, 2, qr, 0);
      c.gpu_encoder.copyBufferToBuffer(qr, 0, rb, 0, 16);
      c.finish();
      await c.gpuDone;
      if (g !== null) environment.commit(g, c.gpuDone);
      environment.commitViews(c.gpuDone);
      await rb.mapAsync(GPUMapMode.READ);
      const ticks = new BigUint64Array(rb.getMappedRange());
      const solarIblMs = Number(ticks[1] - ticks[0]) / 1e6;
      rb.unmap();
      rb.destroy();
      qr.destroy();
      qs.destroy();
      lifecycle.push({
        solarIblMs,
        time,
        sameIbl: next.ibl.specularTexture === selected.ibl.specularTexture,
        resources: environment.clouds.evidence
      });
    }
    assert.equal(lifecycle[0].sameIbl, true);
    assert.equal(lifecycle[1].sameIbl, true);
    for (let i = 2; i < 8; i++) assert.equal(lifecycle[i].sameIbl, true, "incomplete IBL stays unpublished");
    assert.equal(lifecycle[8].sameIbl, false, "complete generation published on following submission");
    const before = environment.queryGeneration;
    input.setTimeSeconds(0.2);
    const aborted = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const g = environment.record(aborted.gpu_encoder, input.snapshot());
    environment.selectView(aborted, input.snapshot(), [0, 0, 0], true, scope);
    aborted.abort(new Error("M3 deliberate abort"));
    environment.abortViews();
    if (g !== null) environment.abort(g);
    assert.equal(environment.queryGeneration, before);
    const camera = new PerspectiveCamera({ aspect: 1 });
    camera.position.set(0, 0, 0);
    camera.lookAt({ x: 0, y: 1, z: 0 });
    camera.update();
    const gpuCamera = new GPUCameraState(device, camera);
    const depth = device.createTexture({
      size: [2, 2],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
    });
    const p = view.allocate(2, 2, true, 512);
    const c = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const frame = input.snapshot();
    const g2 = environment.record(c.gpu_encoder, frame);
    if (g2 !== null) environment.writeParameters((b, d) => c.writeBuffer(b, 0, d, 0, d.byteLength));
    const cloud = environment.selectView(c, frame, [0, 0, 0], false).clouds;
    gpuCamera.update(c);
    c.gpu_encoder
      .beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: depth.createView(),
          depthLoadOp: "clear",
          depthStoreOp: "store",
          depthClearValue: 0
        }
      })
      .end();
    const mark = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({
          code: "@group(0) @binding(0) var<storage,read_write> table:array<u32>; @compute @workgroup_size(1) fn main(){table[0]=bitcast<u32>(10000.0); }"
        }),
        entryPoint: "main"
      }
    });
    view.encode(
      c,
      cloud,
      gpuCamera.buffer,
      depth,
      [
        environment.luts.views.transmittance,
        environment.luts.views.scattering,
        environment.luts.views.higherOrderScattering
      ],
      environment.luts.sampler,
      (table) => {
        const pass = c.gpu_encoder.beginComputePass();
        pass.setPipeline(mark);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: mark.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: table } }]
          })
        );
        pass.dispatchWorkgroups(1);
        pass.end();
      },
      frame.timeSeconds,
      String(frame.weather.revision),
      true
    );
    c.finish();
    await c.gpuDone;
    if (g2 !== null) environment.commit(g2, c.gpuDone);
    environment.commitViews(c.gpuDone);
    const prefixLimitRead = device.createBuffer({size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    const prefixLimitCopy = device.createCommandEncoder();
    prefixLimitCopy.copyBufferToBuffer(p.prefix, 60, prefixLimitRead, 0, 4);
    device.queue.submit([prefixLimitCopy.finish()]);
    await prefixLimitRead.mapAsync(GPUMapMode.READ);
    assert.equal(new Float32Array(prefixLimitRead.getMappedRange())[0], 10000,
      "prefix publication ends at the farthest requested transparent depth, not background clouds");
    prefixLimitRead.unmap();prefixLimitRead.destroy();
    const queryModule = device.createShaderModule({
      code: `${ATMOSPHERE_RUNTIME_WGSL}\n${cloudBindingsWgsl(0, 0)}\n${CLOUD_TRANSPORT_WGSL}\n${CLOUD_PREFIX_QUERY_WGSL.replaceAll("@group(1)", "@group(0)")}
@group(0) @binding(7) var air_t:texture_2d<f32>;
@group(0) @binding(8) var air_s:texture_3d<f32>;
@group(0) @binding(9) var air_h:texture_3d<f32>;
@group(0) @binding(10) var air_sampler:sampler;
@group(0) @binding(11) var<storage,read_write> result:array<vec4f>;
fn reference_span(origin:vec3f,direction:vec3f,low:f32,high:f32)->CloudOptics {
 var result=cloud_identity(); let ds=(high-low)/1024.0;
 let phases=cloud_ray_state(direction).phases;
 for(var sample=0u;sample<1024u;sample++) {
  let start=origin+direction*(low+f32(sample)*ds);let end=start+direction*ds;let point=(start+end)*.5;
  let air=cloud_air(start,end,air_t,air_s,air_h,air_sampler);
  let sigma=-log(max(air.transmittance,vec3f(1e-20)))/ds;
  let air_source=select(air.luminance/ds,air.luminance*sigma/max(1.0-air.transmittance,vec3f(1e-20)),sigma>vec3f(1e-7));
  let media=cloud_media(point,0.0);
  var lighting=cloud_ray_state(direction);
  cloud_update_air(&lighting,origin,direction,low+f32(sample)*ds,low+f32(sample+1u)*ds,air_t,air_s,air_h,air_sampler);
  var source=air_source;
  if media.extinction>1e-5 {source+=cloud_source(point,phases,media,lighting.sunlight,lighting.skylight,0.0);}
  result=cloud_compose(result,cloud_step(sigma+vec3f(media.extinction),source,ds));
 }
 return result;
}
@compute @workgroup_size(1) fn main(){
 let origin=cloud_planet(vec3f(0.0),cloud_parameters);let direction=vec3f(0.0,1.0,0.0);
 for(var i=0u;i<12u;i++){
  let directions=array<vec3f,6>(vec3f(0.0,1.0,0.0),normalize(vec3f(1.0,.1,0.0)),normalize(vec3f(1.0,.025,0.0)),normalize(vec3f(-.4,.3,.1)),normalize(vec3f(.1,.6,.3)),vec3f(0.0,1.0,0.0));
  let sample_direction=select(direction,directions[min(i-6u,5u)],i>=6u);
  let distance=select(select(f32(i)*2000.0,12000.0,i==5u),120000.0,i>=6u);
  var value=cloud_to_depth(vec2u(0u),vec3f(0.0),direction*distance,air_t,air_s,air_h,air_sampler);
  if i>=6u {value=cloud_segment(origin,sample_direction,distance,air_t,air_s,air_h,air_sampler);}
  result[i*4u]=vec4f(value.luminance,0.0);result[i*4u+1u]=vec4f(value.transmittance,0.0);
  let intervals=cloud_intervals(origin,sample_direction,distance,cloud_parameters);var reference=cloud_identity();var last=0.0;
  for(var j=0u;j<intervals.count;j++){
    let range=intervals.ranges[j];reference=cloud_compose(reference,cloud_air(origin+sample_direction*last,origin+sample_direction*range.x,air_t,air_s,air_h,air_sampler));
    reference=cloud_compose(reference,reference_span(origin,sample_direction,range.x,range.y));last=range.y;
  }
  reference=cloud_compose(reference,cloud_air(origin+sample_direction*last,origin+sample_direction*distance,air_t,air_s,air_h,air_sampler));
  result[i*4u+2u]=vec4f(reference.luminance,0.0);result[i*4u+3u]=vec4f(reference.transmittance,0.0);
 }
}`
    });
    const query = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: queryModule, entryPoint: "main" }
    });
    const result = device.createBuffer({
      size: 12 * 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const readback = device.createBuffer({
      size: 12 * 64,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const encoder = device.createCommandEncoder();
    const queryPass = encoder.beginComputePass();
    queryPass.setPipeline(query);
    queryPass.setBindGroup(
      0,
      device.createBindGroup({
        layout: query.getBindGroupLayout(0),
        entries: [
          ...cloudEntries(cloud, 0).filter(entry=>entry.binding!==35 && entry.binding!==36),
          { binding: 7, resource: environment.luts.views.transmittance },
          { binding: 8, resource: environment.luts.views.scattering },
          { binding: 9, resource: environment.luts.views.higherOrderScattering },
          { binding: 10, resource: environment.luts.sampler },
          { binding: 11, resource: { buffer: result } },
          { binding: 28, resource: { buffer: p.parameters } },
          { binding: 29, resource: { buffer: p.table } },
          { binding: 30, resource: { buffer: p.prefix } }
        ]
      })
    );
    queryPass.dispatchWorkgroups(1);
    queryPass.end();
    encoder.copyBufferToBuffer(result, 0, readback, 0, result.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const prefixValues = [...new Float32Array(readback.getMappedRange())];
    readback.unmap();
    readback.destroy();
    result.destroy();

    assert.ok(prefixValues.every(Number.isFinite));
    const prefixErrors = Array.from({ length: 12 }, (_, i) => ({
      distance: i < 5 ? i * 2000 : i === 5 ? 12000 : 120000,
      route: i < 5 ? "prefix" : i === 5 ? "beyond-prefix-direct" : "direct-oblique",
      luminance: Math.max(
        ...[0, 1, 2].map((k) => Math.abs(prefixValues[i * 16 + k] - prefixValues[i * 16 + 8 + k]))
      ),
      transmission: Math.max(
        ...[0, 1, 2].map((k) => Math.abs(prefixValues[i * 16 + 4 + k] - prefixValues[i * 16 + 12 + k]))
      )
    }));
    assert.ok(
      Math.max(...prefixErrors.map((v) => v.transmission)) < 0.03,
      `prefix high-step transmission ${JSON.stringify(prefixErrors)}`
    );
    const prefixAndJointBaseline = { luminance: .03, transmission: .03 };
    assert.ok(Math.max(...prefixErrors.map(v=>v.luminance)) < prefixAndJointBaseline.luminance,
      `joint high-step luminance ${JSON.stringify(prefixErrors)}`);
    for (let i = 1; i < 6; i++)
      for (let k = 0; k < 3; k++)
        assert.ok(
          prefixValues[i * 16 + 4 + k] <= prefixValues[(i - 1) * 16 + 4 + k] + 0.001,
          "prefix transmission monotonic"
        );
    const clipOracle = await verifyVarianceClip(device);
    const densityOracle = await verifyDensity(device, input);
    const sparseClosure = await verifySparseClosure(device, environment, graphics, input);
    input.weather.configure({
      coverage: 0.45,
      layers: base.map((l, i) => ({
        ...l,
        altitude: [3300, 7200, 11000][i],
        thickness: [1600, 1300, 350][i],
        density: [0.018, 0.008, 0.002][i]
      }))
    });
    const exampleDensityClosure = await verifySparseClosure(device, environment, graphics, input);
    const lowSunDirection = [0.9998, 0.02, 0];
    input.setSun(lowSunDirection, [1.474, 1.8504, 1.91198]);
    const lowSunClosure = await verifySparseClosure(device, environment, graphics, input);
    const oddGridClosure = await verifySparseClosure(device, environment, graphics, input, 130, 98, 8);
    const fastRotationClosure = await verifySparseClosure(device, environment, graphics, input, 512, 384, 12, true);
    const horizon = await verifyHorizon(device,environment,graphics,input);
    depth.destroy();
    gpuCamera.destroy();
    return {
      clipOracle,
      densityOracle,
      sparseClosure,
      exampleDensityClosure,
      lowSunClosure,
      oddGridClosure,
      fastRotationClosure,
      horizon,
      initialSolarIblMs,
      prefixErrors,
      transmissionErrors,
      lifecycle,
      compiled: true,
      clouds: !!selected.clouds,
      ibl: !!selected.ibl,
      solar: Array.from({ length: 8 }, (_, i) => ({
        height: i * 1000,
        extinction: values[i * 4],
        bsmTau: values[i * 4 + 1],
        directTau: values[i * 4 + 2]
      })),
      analytic: values.slice(32),
      resources: environment.clouds.evidence
    };
  } finally {
    view.destroy();
    environment.destroy();
    graphics.destroy();
  }
}

async function verifyHorizon(device, environment, graphics, input) {
  const az=220*Math.PI/180,el=20*Math.PI/180;
  input.setSun([Math.sin(az)*Math.cos(el),Math.sin(el),Math.cos(az)*Math.cos(el)],[1.474*.7,1.8504*.7,1.91198*.7]);
  const command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
  const snapshot=input.snapshot(), generation=environment.record(command.gpu_encoder,snapshot);
  if(generation!==null) environment.writeParameters((b,d)=>command.writeBuffer(b,0,d,0,d.byteLength));
  const selection=environment.selectView(command,snapshot,[0,3900,0],false,{}).clouds;
  command.finish();await command.gpuDone;if(generation!==null)environment.commit(generation,command.gpuDone);environment.commitViews(command.gpuDone);
  const module=device.createShaderModule({code:`${ATMOSPHERE_RUNTIME_WGSL}\n${cloudBindingsWgsl(0,0)}\n${CLOUD_TRANSPORT_WGSL}
@group(0) @binding(7) var t:texture_2d<f32>;
@group(0) @binding(8) var s:texture_3d<f32>;
@group(0) @binding(9) var h:texture_3d<f32>;
@group(0) @binding(10) var sm:sampler;
@group(0) @binding(11) var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
 let origin=vec3f(0.0,6363900.0,0.0);let mu=-.045+f32(id.x)*.0005;
 let ray=normalize(vec3f(0.0,mu,-sqrt(1.0-mu*mu)));
 let ground=cloud_sphere(origin,ray,6360000.0);let maximum=select(200000.0,min(200000.0,ground.x),ground.x>0.0);
 let intervals=cloud_intervals(origin,ray,maximum,cloud_parameters);let end=select(0.0,intervals.ranges[max(1u,intervals.count)-1u].y,intervals.count>0u);
 let optics=cloud_segment_footprint(origin,ray,end,2.0/480.0,t,s,h,sm);
 let tail=atmosphere_sky_transport((origin+ray*end)*.001,ray,cloud_parameters.sun_scattering.xyz,t,s,h,sm);
 let sky=atmosphere_sky_transport(origin*.001,ray,cloud_parameters.sun_scattering.xyz,t,s,h,sm);
 output[id.x*5u]=vec4f(optics.luminance+optics.transmittance*tail.luminance,mu);
 output[id.x*5u+1u]=vec4f(sky.luminance,end);
 output[id.x*5u+2u]=vec4f(optics.luminance,0.0);
 output[id.x*5u+3u]=vec4f(tail.luminance,0.0);
 output[id.x*5u+4u]=vec4f(optics.transmittance,0.0);
 if id.x<16u {
   let radius=6360.0+f32(id.x%4u)*1.3;
   let distance=select(1.6,100.0,id.x>=8u);
   let cosine=select(.02,-.01,(id.x&4u)!=0u);
   output[500u+id.x]=vec4f(atmosphere_transmittance_ratio(vec3f(1e-8),vec3f(1e-8),radius,cosine,distance,false),0.0);
 }
}`});
  const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});
  const output=device.createBuffer({size:516*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  const read=device.createBuffer({size:output.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const encoder=device.createCommandEncoder(),pass=encoder.beginComputePass();pass.setPipeline(pipeline);
  pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[...cloudEntries(selection,0).filter(e=>e.binding!==35&&e.binding!==36),
    {binding:7,resource:environment.luts.views.transmittance},{binding:8,resource:environment.luts.views.scattering},
    {binding:9,resource:environment.luts.views.higherOrderScattering},{binding:10,resource:environment.luts.sampler},{binding:11,resource:{buffer:output}}]}));
  pass.dispatchWorkgroups(100);pass.end();encoder.copyBufferToBuffer(output,0,read,0,output.size);device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);const values=[...new Float32Array(read.getMappedRange())];read.unmap();output.destroy();read.destroy();
  assert.ok(values.every(Number.isFinite));
  const rows=Array.from({length:100},(_,i)=>values.slice(i*20,(i+1)*20));
  // Fixed scene crosses the old half-LUT denominator floor. Its blue optical
  // output jumped from ~.048 to .15 while adjacent rays remained continuous.
  const band=rows.filter(row=>row[3]>-.037&&row[3]<-.033);
  assert.ok(band.length>4&&band.every(row=>row[2]<.06),"no blue tangent extinction spike");
  for(let i=0;i<16;i++) {
    const r=6360+(i%4)*1.3,d=i>=8?100:1.6,mu=(i&4)!==0?-.01:.02;
    const tau=[0,0,0],count=4096,ds=d/count;
    for(let j=0;j<count;j++) {
      const t=(j+.5)*ds,height=Math.max(0,Math.sqrt(r*r+t*(2*r*mu+t))-6360);
      const ozone=Math.min(1,Math.max(0,Math.min(height/15-2/3,8/3-height/15)));
      for(let c=0;c<3;c++) tau[c]+=([.005802,.013558,.0331][c]*Math.exp(-height/8)+.00444*Math.exp(-height/1.2)+[.00065,.001881,.000085][c]*ozone)*ds;
    }
    for(let c=0;c<3;c++) assert.ok(Math.abs(values[2000+i*4+c]-Math.exp(-tau[c]))<.0005,
      `under-resolved half LUT fallback / CPU4096 i=${i} c=${c}`);
  }
  return rows;
}

async function verifySparseClosure(device, environment, graphics, input, width = 512, height = 384, frameCount = 64, fastRotation = false) {
  const sparse = new CloudView(device),
    reference = new CloudView(device);
  await sparse.prepare();
  await reference.prepare();
  const halfWidth = Math.ceil(width / 4), halfHeight = Math.ceil(height / 4);
  const rowBytes = Math.ceil(halfWidth * 8 / 256) * 256;
  const p = sparse.allocate(width, height, true, halfWidth * halfHeight * 512);
  reference.allocate(width, height, true, halfWidth * halfHeight * 512);
  const camera = new PerspectiveCamera({ aspect: width / height });
  camera.position.set(0, 0, 0);
  camera.lookAt({ x: 0.3, y: 1, z: 0.1 });
  camera.update();
  const gpu = new GPUCameraState(device, camera);
  const depth = device.createTexture({
    size: [width, height],
    format: "depth32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
  });
  const mark = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({
        code: `
    @group(0) @binding(0) var<storage,read_write> table:array<u32>;
    @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {if id.x<${halfWidth * halfHeight}u {table[id.x]=0x7f7fffffu;}}
  `
      })
    }
  });
  const unpackHalf = (bits) => {
    const sign = bits & 32768 ? -1 : 1,
      exp = (bits >> 10) & 31,
      m = bits & 1023;
    return (
      sign *
      (exp === 0
        ? (Math.pow(2, -14) * m) / 1024
        : exp === 31
          ? m
            ? NaN
            : Infinity
          : Math.pow(2, exp - 15) * (1 + m / 1024))
    );
  };
  const rows = [];
  try {
    for (let frame = 0; frame < frameCount; frame++) {
      input.setTimeSeconds(0.3 + frame / 60);
      if (fastRotation && frame >= 5 && frame < 8) {
        const angle = (frame - 4) * 8 * Math.PI / 180;
        camera.lookAt({ x: .3 * Math.cos(angle) + Math.sin(angle), y: Math.cos(angle) - .3 * Math.sin(angle), z: .1 });
        camera.update();
      }
      if (frame >= 20 && frame < 44) {
        camera.position.set((frame - 20) * 0.25, 0, 0);
        camera.lookAt({ x: 100 + (frame - 20) * 0.5, y: 4000, z: 100 });
        camera.update();
      }
      if (frame >= 8 && frame < 12) {
        camera.position.set((frame - 7) * 3, 0, 0);
        camera.lookAt({ x: 100, y: 4000, z: 100 });
        camera.update();
      }
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const snapshot = input.snapshot();
      const generation = environment.record(command.gpu_encoder, snapshot);
      if (generation !== null)
        environment.writeParameters((b, d) => command.writeBuffer(b, 0, d, 0, d.byteLength));
      const cloud = environment.selectView(
        command,
        snapshot,
        [camera.position.x, camera.position.y, camera.position.z],
        false
      ).clouds;
      gpu.update(command);
      command.gpu_encoder
        .beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: depth.createView(),
            depthLoadOp: "clear",
            depthStoreOp: "store",
            depthClearValue: 0
          }
        })
        .end();
      const luts = [
        environment.luts.views.transmittance,
        environment.luts.views.scattering,
        environment.luts.views.higherOrderScattering
      ];
      const forced = frame === 14;
      const demand = (table) => {
        if (!forced) return;
        const pass = command.gpu_encoder.beginComputePass();
        pass.setPipeline(mark);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: mark.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: table } }]
          })
        );
        pass.dispatchWorkgroups(Math.ceil((halfWidth * halfHeight) / 64));
        pass.end();
      };
      sparse.encode(
        command,
        cloud,
        gpu.buffer,
        depth,
        luts,
        environment.luts.sampler,
        demand,
        snapshot.timeSeconds,
        String(snapshot.weather.revision),
        frame === 0 || frame === 12
      );
      reference.encode(
        command,
        cloud,
        gpu.buffer,
        depth,
        luts,
        environment.luts.sampler,
        demand,
        snapshot.timeSeconds,
        String(snapshot.weather.revision),
        true
      );
      const images = [sparse.luminance, sparse.transmission, reference.luminance, reference.transmission];
      const bytes = rowBytes * halfHeight;
      const read = device.createBuffer({
        size: 16 + images.length * bytes,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      command.gpu_encoder.copyBufferToBuffer(p.queue, 0, read, 0, 16);
      images.forEach((texture, i) =>
        command.gpu_encoder.copyTextureToBuffer(
          { texture },
          { buffer: read, offset: 16 + i * bytes, bytesPerRow: rowBytes },
          [halfWidth, halfHeight]
        )
      );
      command.finish();
      await command.gpuDone;
      if (generation !== null) environment.commit(generation, command.gpuDone);
      environment.commitViews(command.gpuDone);
      await read.mapAsync(GPUMapMode.READ);
      const mapped = read.getMappedRange();
      const header = [...new Uint32Array(mapped, 0, 4)];
      const values = new Uint16Array(mapped, 16);
      let maxL = 0,
        maxT = 0,
        meanL = 0,
        meanT = 0;
      const errorL = [],
        errorT = [];
      for (let pixel = 0; pixel < halfWidth * halfHeight; pixel++)
        for (let k = 0; k < 3; k++) {
          const index = Math.floor(pixel / halfWidth) * (rowBytes / 2) + (pixel % halfWidth) * 4 + k,
            stride = (rowBytes / 2) * halfHeight;
          const l = Math.abs(unpackHalf(values[index]) - unpackHalf(values[stride * 2 + index]));
          const t = Math.abs(unpackHalf(values[stride + index]) - unpackHalf(values[stride * 3 + index]));
          assert.ok(Number.isFinite(l) && Number.isFinite(t));
          maxL = Math.max(maxL, l);
          maxT = Math.max(maxT, t);
          meanL += l;
          meanT += t;
          errorL.push(l);
          errorT.push(t);
        }
      errorL.sort((a, b) => a - b);
      errorT.sort((a, b) => a - b);
      const percentile = (a, p) => a[Math.ceil(a.length * p) - 1];
      read.unmap();
      read.destroy();
      const row = {
        frame,
        initial: header[1],
        repair: header[0],
        rays: halfWidth * halfHeight,
        maxL,
        maxT,
        p95L: percentile(errorL, 0.95),
        p99L: percentile(errorL, 0.99),
        p95T: percentile(errorT, 0.95),
        p99T: percentile(errorT, 0.99),
        meanL: meanL / (halfWidth * halfHeight * 3),
        meanT: meanT / (halfWidth * halfHeight * 3),
        forced
      };
      rows.push(row);
      assert.ok(header[0] + header[1] <= halfWidth * halfHeight, "one current integration per ray");
      if (frame === 0 || frame === 12 || forced)
        assert.equal(header[1], halfWidth * halfHeight, "cut and transparent demand force current work");
      assert.ok(maxT < 0.03, `sparse transmission error ${JSON.stringify(row)}`);
      assert.ok(maxL < 0.01, `sparse luminance error ${JSON.stringify(row)}`);
    }
    if (halfWidth >= 128) {
      assert.ok(rows.slice(1, 8).some(row => row.initial + row.repair < row.rays * .75),
        "stable cloud actually skips integration " + JSON.stringify(rows));
    } else {
      assert.ok(rows.every(row => row.initial === row.rays), "low resolution motion requires complete current support");
    }
    assert.ok(
      environment.clouds.evidence.bytes < 5 * 1024 * 1024 * 10,
      "solar pool remains bounded under repeated frames"
    );
    return rows;
  } finally {
    sparse.destroy();
    reference.destroy();
    gpu.destroy();
    depth.destroy();
  }
}

async function verifyDensity(device, input) {
  const original = input.weather.snapshot();
  const layers = original.layers.map((layer, i) => ({
    ...layer,
    altitude: 1000 + i * 250,
    thickness: 2500,
    density: 0.05 * (i + 1),
    profile: [0.2, 0.3, 0.4, 0.5]
  }));
  const weather = { ...original, layers, coverage: 0.65 };
  const data = packCloudParameters(weather, 0, 0.001, [0, 1, 0], [1, 1, 1], [0, 0, 0]);
  const parameters = device.createBuffer({
    size: data.byteLength,
    usage: GPUBufferUsage.UNIFORM,
    mappedAtCreation: true
  });
  new Float32Array(parameters.getMappedRange()).set(data);
  parameters.unmap();
  const texture = (dimension, value) => {
    const t = device.createTexture({
      size: [1, 1, 1],
      dimension,
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    device.queue.writeTexture(
      { texture: t },
      new Uint8Array(value),
      { bytesPerRow: 4, rowsPerImage: 1 },
      [1, 1, 1]
    );
    return t;
  };
  const field = texture("2d", [170, 190, 210, 255]),
    shape = texture("3d", [160, 0, 0, 255]),
    detail = texture("3d", [90, 0, 0, 255]);
  const output = device.createBuffer({
    size: 32 * 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const read = device.createBuffer({
    size: output.size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
   ${CLOUD_TYPES_WGSL}
   @group(0) @binding(0) var<uniform> cloud_parameters:CloudParameters;
   @group(0) @binding(1) var cloud_weather:texture_2d<f32>;
   @group(0) @binding(2) var cloud_shape:texture_3d<f32>;
   @group(0) @binding(3) var cloud_detail:texture_3d<f32>;
   @group(0) @binding(4) var cloud_sampler:sampler;
   @group(0) @binding(5) var<storage,read_write> output:array<vec4f>;
   ${CLOUD_DENSITY_WGSL}
   @compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
    let height=800.0+f32(id.x)*100.0;let point=vec3f(0.0,6360000.0+height,0.0);
    let media=cloud_media(point,0.0);var selected=vec3f(0.0);
    for(var layer=0u;layer<3u;layer++){selected[layer]=cloud_media_selected(point,0.0,layer).extinction;}
    output[id.x*2u]=vec4f(media.extinction,media.weight);output[id.x*2u+1u]=vec4f(selected,height);
   }`
        })
      }
    });
    const e = device.createCommandEncoder();
    const pass = e.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: parameters } },
          { binding: 1, resource: field.createView() },
          { binding: 2, resource: shape.createView() },
          { binding: 3, resource: detail.createView() },
          { binding: 4, resource: device.createSampler({ minFilter: "linear", magFilter: "linear" }) },
          { binding: 5, resource: { buffer: output } }
        ]
      })
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    e.copyBufferToBuffer(output, 0, read, 0, output.size);
    device.queue.submit([e.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const values = [...new Float32Array(read.getMappedRange())];
    read.unmap();
    const clamp = (x) => Math.min(1, Math.max(0, x)),
      remap = (x, a, b) => clamp((x - a) / Math.max(b - a, 1e-6));
    let error = 0,
      selectedError = 0;
    for (let sample = 0; sample < 32; sample++) {
      const h = 800 + sample * 100;
      const density = layers.map((l, i) => {
        if (h < l.altitude || h > l.altitude + l.thickness) return 0;
        const fraction = remap(h, l.altitude, l.altitude + l.thickness),
          biased = Math.pow(fraction, l.heightBias),
          cap = 1 - Math.pow(Math.max(-1, Math.min(1, biased * 2 - 1)), 2),
          factor = 1 - weather.coverage * cap;
        const w = [170, 190, 210][i] / 255;
        let d = remap(
          Math.pow(w, l.weatherExponent) * (1 - l.filterWidth) + l.filterWidth,
          factor,
          factor + l.filterWidth
        );
        d = remap(d, (1 - 160 / 255) * l.shape, 1);
        const n = 90 / 255,
          mix = remap(fraction, 0.2, 0.4),
          modifier = (Math.pow(n, 6) * (1 - mix) + (1 - n) * mix) * l.detail;
        d = remap(d * 2, modifier * 0.5, 1);
        const profile = l.profile;
        return clamp(
          d * l.density * (profile[0] * Math.exp(profile[1] * fraction) + profile[2] * fraction + profile[3])
        );
      });
      const sigma = density.map((d) => d * (weather.scattering + weather.absorption)),
        sum = sigma.reduce((a, b) => a + b, 0);
      error = Math.max(error, Math.abs(values[sample * 8] - sum));
      for (let i = 0; i < 3; i++)
        selectedError = Math.max(selectedError, Math.abs(values[sample * 8 + 4 + i] - sigma[i]));
    }
    assert.ok(
      error < 1e-6 && selectedError < 1e-6,
      `independent overlapping density ${JSON.stringify({ error, selectedError })}`
    );
    return { samples: 32, error, selectedError };
  } finally {
    parameters.destroy();
    field.destroy();
    shape.destroy();
    detail.destroy();
    output.destroy();
    read.destroy();
  }
}

async function verifyVarianceClip(device) {
  const cases = [
    { history: [2, -0.5, 1], low: [0, 0, 0], high: [1, 1, 1] },
    { history: [1000, 1, 0.25], low: [0.2, 0.1, 0], high: [4, 2, 0.5] },
    { history: [0.5, 0.5, 0.5], low: [0.5, 0.5, 0.5], high: [0.5, 0.5, 0.5] },
    { history: [0.2, 0.3, 0.4], low: [0, 0, 0], high: [1, 1, 1] }
  ];
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({
        code: `${CLOUD_VARIANCE_CLIP_WGSL}
@group(0) @binding(0) var<storage, read> data: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  output[id.x] = vec4f(cloud_clip_aabb(data[id.x*3u].rgb,data[id.x*3u+1u].rgb,data[id.x*3u+2u].rgb),0.0);
}`
      })
    }
  });
  const data = device.createBuffer({
    size: cases.length * 48,
    usage: GPUBufferUsage.STORAGE,
    mappedAtCreation: true
  });
  new Float32Array(data.getMappedRange()).set(
    cases.flatMap((c) => [...c.history, 0, ...c.low, 0, ...c.high, 0])
  );
  data.unmap();
  const output = device.createBuffer({
    size: cases.length * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const read = device.createBuffer({
    size: output.size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  try {
    const e = device.createCommandEncoder(),
      pass = e.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: data } },
          { binding: 1, resource: { buffer: output } }
        ]
      })
    );
    pass.dispatchWorkgroups(cases.length);
    pass.end();
    e.copyBufferToBuffer(output, 0, read, 0, output.size);
    device.queue.submit([e.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const values = [...new Float32Array(read.getMappedRange())];
    read.unmap();
    let maxError = 0;
    cases.forEach((c, i) => {
      const center = c.low.map((x, k) => (x + c.high[k]) * 0.5),
        extent = c.low.map((x, k) => (c.high[k] - x) * 0.5 + 1e-7);
      const delta = c.history.map((x, k) => x - center[k]),
        scale = Math.max(1, ...delta.map((x, k) => Math.abs(x / extent[k])));
      center.forEach((x, k) => {
        maxError = Math.max(maxError, Math.abs(values[i * 4 + k] - (x + delta[k] / scale)));
      });
    });
    assert.ok(maxError < 1e-6, `donor ray/AABB clip independent double ${maxError}`);
    return { cases: cases.length, maxError };
  } finally {
    data.destroy();
    output.destroy();
    read.destroy();
  }
}
