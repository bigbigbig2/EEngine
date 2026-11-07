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
import { CLOUD_PREFIX_QUERY_WGSL } from "../../.test-dist/render/environment/CloudView.js";

export async function runWeatherM3Gpu(device) {
  const environment = new PhysicalEnvironmentRuntime(device),
    view = new CloudView(device),
    demand = new CloudDemand(device);
  const graphics = new GraphicsContext(device);
  const input = new PhysicalEnvironmentInput();
  const base = input.weather.snapshot().layers;
  input.weather.configure({
    enabled: true,
    coverage: 0.65,
    layers: base.map((l) => ({ ...l, density: l.density * 0.01 })),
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
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
    });
    const solarRead = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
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
 let optics=cloud_step(vec3f(.2,.4,.8),vec3f(.3,.5,.7),3.0);
 output[8]=vec4f(optics.luminance,0.0);output[9]=vec4f(optics.transmittance,0.0);
 let partial=cloud_partial(cloud_identity(),optics,.25);
 output[10]=vec4f(partial.luminance,0.0);output[11]=vec4f(partial.transmittance,0.0);
}`,
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    const output = device.createBuffer({
      size: 12 * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const read = device.createBuffer({
      size: 12 * 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const e = device.createCommandEncoder();
    const pass = e.beginComputePass();
    pass.setPipeline(pipeline);
    // Auto layout eliminates unused air/irradiance and sampler declarations.
    const entries = cloudEntries(selection, 0).filter((entry) => entry.binding <= 5);
    entries.push({ binding: 7, resource: { buffer: output } });
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
    pass.dispatchWorkgroups(1);
    pass.end();
    e.copyBufferToBuffer(output, 0, read, 0, 12 * 16);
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
        "step analytic",
      );
      assert.ok(
        Math.abs(values[40 + i] - (source * (1 - Math.exp(-sigma * 0.75))) / sigma) < 2e-6,
        "partial analytic",
      );
    }
    assert.ok(values.every(Number.isFinite));
    const transmissionErrors = Array.from({ length: 8 }, (_, i) =>
      Math.abs(Math.exp(-values[i * 4 + 1]) - Math.exp(-values[i * 4 + 2])),
    );
    assert.ok(
      Math.max(...transmissionErrors) < 0.02,
      `selected BSM profile transmission error at sampled depths ${JSON.stringify({ transmissionErrors, values: values.slice(0, 32) })}`,
    );
    const lifecycle = [];
    for (const time of [0.01, 0.09, 0.1]) {
      input.setTimeSeconds(time);
      const c = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const frame = input.snapshot();
      const g = environment.record(c.gpu_encoder, frame);
      if (g !== null) environment.writeParameters((b, d) => c.writeBuffer(b, 0, d, 0, d.byteLength));
      const qs = device.createQuerySet({ type: "timestamp", count: 2 });
      const qr = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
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
        resources: environment.clouds.evidence,
      });
    }
    assert.equal(lifecycle[0].sameIbl, true);
    assert.equal(lifecycle[1].sameIbl, true);
    assert.equal(lifecycle[2].sameIbl, false);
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
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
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
          depthClearValue: 0,
        },
      })
      .end();
    const mark = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({
          code: "@group(0) @binding(0) var<storage,read_write> table:array<u32>; @compute @workgroup_size(1) fn main(){table[0]=0x7f7fffffu;}",
        }),
        entryPoint: "main",
      },
    });
    view.encode(
      c,
      cloud,
      gpuCamera.buffer,
      depth,
      [
        environment.luts.views.transmittance,
        environment.luts.views.scattering,
        environment.luts.views.higherOrderScattering,
      ],
      environment.luts.sampler,
      (table) => {
        const pass = c.gpu_encoder.beginComputePass();
        pass.setPipeline(mark);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: mark.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: table } }],
          }),
        );
        pass.dispatchWorkgroups(1);
        pass.end();
      },
      frame.timeSeconds,
      String(frame.weather.revision),
      true,
    );
    c.finish();
    await c.gpuDone;
    if (g2 !== null) environment.commit(g2, c.gpuDone);
    environment.commitViews(c.gpuDone);
    const queryModule = device.createShaderModule({
      code: `${ATMOSPHERE_RUNTIME_WGSL}\n${cloudBindingsWgsl(0, 0)}\n${CLOUD_TRANSPORT_WGSL}\n${CLOUD_PREFIX_QUERY_WGSL.replaceAll("@group(1)", "@group(0)")}
@group(0) @binding(7) var air_t:texture_2d<f32>;
@group(0) @binding(8) var air_s:texture_3d<f32>;
@group(0) @binding(9) var air_h:texture_3d<f32>;
@group(0) @binding(10) var air_sampler:sampler;
@group(0) @binding(11) var<storage,read_write> result:array<vec4f>;
@compute @workgroup_size(1) fn main(){
 let origin=cloud_planet(vec3f(0.0),cloud_parameters);let direction=vec3f(0.0,1.0,0.0);
 for(var i=0u;i<6u;i++){
  let distance=f32(i)*2000.0;
  let value=cloud_to_depth(vec2u(0u),vec3f(0.0),direction*distance,air_t,air_s,air_h,air_sampler);
  result[i*4u]=vec4f(value.luminance,0.0);result[i*4u+1u]=vec4f(value.transmittance,0.0);
  let intervals=cloud_intervals(origin,direction,distance,cloud_parameters);var reference=cloud_identity();var last=0.0;
  for(var j=0u;j<intervals.count;j++){
    let range=intervals.ranges[j];reference=cloud_compose(reference,cloud_air(origin+direction*last,origin+direction*range.x,air_t,air_s,air_h,air_sampler));
    reference=cloud_compose(reference,cloud_integrate_span(origin,direction,range.x,range.y,1024u,air_t,air_s,air_h,air_sampler));last=range.y;
  }
  reference=cloud_compose(reference,cloud_air(origin+direction*last,origin+direction*distance,air_t,air_s,air_h,air_sampler));
  result[i*4u+2u]=vec4f(reference.luminance,0.0);result[i*4u+3u]=vec4f(reference.transmittance,0.0);
 }
}`,
    });
    const query = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: queryModule, entryPoint: "main" },
    });
    const result = device.createBuffer({
      size: 6 * 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = device.createBuffer({
      size: 6 * 64,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    const queryPass = encoder.beginComputePass();
    queryPass.setPipeline(query);
    queryPass.setBindGroup(
      0,
      device.createBindGroup({
        layout: query.getBindGroupLayout(0),
        entries: [
          ...cloudEntries(cloud, 0),
          { binding: 7, resource: environment.luts.views.transmittance },
          { binding: 8, resource: environment.luts.views.scattering },
          { binding: 9, resource: environment.luts.views.higherOrderScattering },
          { binding: 10, resource: environment.luts.sampler },
          { binding: 11, resource: { buffer: result } },
          { binding: 28, resource: { buffer: p.parameters } },
          { binding: 29, resource: { buffer: p.table } },
          { binding: 30, resource: { buffer: p.prefix } },
        ],
      }),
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
    depth.destroy();
    gpuCamera.destroy();
    assert.ok(prefixValues.every(Number.isFinite));
    const prefixErrors = Array.from({ length: 6 }, (_, i) => ({
      distance: i * 2000,
      luminance: Math.max(
        ...[0, 1, 2].map((k) => Math.abs(prefixValues[i * 16 + k] - prefixValues[i * 16 + 8 + k])),
      ),
      transmission: Math.max(
        ...[0, 1, 2].map((k) => Math.abs(prefixValues[i * 16 + 4 + k] - prefixValues[i * 16 + 12 + k])),
      ),
    }));
    assert.ok(
      Math.max(...prefixErrors.map((v) => v.transmission)) < 0.03,
      `prefix high-step transmission ${JSON.stringify(prefixErrors)}`,
    );
    for (let i = 1; i < 6; i++)
      for (let k = 0; k < 3; k++)
        assert.ok(
          prefixValues[i * 16 + 4 + k] <= prefixValues[(i - 1) * 16 + 4 + k] + 0.001,
          "prefix transmission monotonic",
        );
    return {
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
        directTau: values[i * 4 + 2],
      })),
      analytic: values.slice(32),
      resources: environment.clouds.evidence,
    };
  } finally {
    view.destroy();
    environment.destroy();
    graphics.destroy();
  }
}
