/**
 * Capture-only physical sky bake for the T1 Cycles oracle (render diagnostics, P1 Cycles parity).
 *
 * Evaluates the SAME Hillaire sky the engine renders (atmosphere runtime WGSL, the scene's world
 * Transmittance + WorldSkyView LUTs and parameters) for every texel of an equirectangular map laid out in
 * Blender's Environment Texture convention, so Cycles can be lit by exactly the engine's sky.
 *   texel (x, y), row 0 = top: u = (x + 0.5) / W, v = 1 - (y + 0.5) / H
 *   phi = (0.5 - u) * 2 pi, theta = (v - 0.5) * pi, Blender dir = (cos t cos p, cos t sin p, sin t) (Z up)
 *   engine dir = (bx, bz, -by)
 * Output radiance is the camera-visible sky (LUT * sky_luminance_scale, no sun disk). sky_ibl_scale, the
 * engine's surface-only sky-light scale, is returned separately so a non-unit value shows up as a gap
 * instead of being baked into the truth.
 * Never runs in a production frame: one dispatch + readback on explicit ECP request.
 */
import { atmosphereRuntimeWgsl } from "../shaders/atmosphere/runtime.js";
import type { PhysicalEnvironmentRuntime } from "../render/environment/PhysicalEnvironmentRuntime.js";

const BAKE_WGSL = /* wgsl */ `
${atmosphereRuntimeWgsl()}
struct SkyBakeArgs {
  size: vec4u,
  camera: vec4f,
}
@group(0) @binding(0) var<uniform> atmosphere: PhysicalEnvironmentParameters;
@group(0) @binding(1) var transmittance: texture_2d<f32>;
@group(0) @binding(2) var sky_view: texture_2d<f32>;
@group(0) @binding(3) var atmosphere_sampler: sampler;
@group(0) @binding(4) var<uniform> args: SkyBakeArgs;
@group(0) @binding(5) var<storage, read_write> out_rgba: array<vec4f>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let w = args.size.x;
  let h = args.size.y;
  if (id.x == 0u && id.y == 0u) {
    out_rgba[w * h] = vec4f(atmosphere.sky_luminance_scale, atmosphere.sky_ibl_scale, atmosphere.world_to_unit, atmosphere.bottom_radius);
  }
  if (id.x >= w || id.y >= h) {
    return;
  }
  let u = (f32(id.x) + 0.5) / f32(w);
  let v_center = 1.0 - (f32(id.y) + 0.5) / f32(h);
  let phi = (0.5 - u) * 6.283185307179586;
  let theta_center = (v_center - 0.5) * 3.141592653589793;
  let planet = atmosphere_world_to_planet_radius(args.camera.xyz, atmosphere.world_to_unit, atmosphere.bottom_radius);
  var radiance = vec3f(0.0);
  // 4x vertical sub-texel box filter near the Earth horizon (|theta| < 0.015 rad) prevents a single
  // point sample from snapping an equirect row straddling the horizon to 100% sky or 100% ground.
  if (abs(theta_center) < 0.015) {
    let inv_h = 1.0 / f32(h);
    for (var s = 0u; s < 4u; s++) {
      let v = 1.0 - (f32(id.y) + (f32(s) + 0.5) * 0.25) * inv_h;
      let theta = (v - 0.5) * 3.141592653589793;
      let bd = vec3f(cos(theta) * cos(phi), cos(theta) * sin(phi), sin(theta));
      let dir = normalize(vec3f(bd.x, bd.z, -bd.y));
      radiance += atmosphere_sky_radiance_lut(planet, dir, atmosphere, transmittance, sky_view, atmosphere_sampler) * 0.25;
    }
    radiance *= atmosphere.sky_luminance_scale;
  } else {
    let bd = vec3f(cos(theta_center) * cos(phi), cos(theta_center) * sin(phi), sin(theta_center));
    let dir = normalize(vec3f(bd.x, bd.z, -bd.y));
    radiance = atmosphere_sky_radiance_lut(planet, dir, atmosphere, transmittance, sky_view, atmosphere_sampler) *
      atmosphere.sky_luminance_scale;
  }
  out_rgba[id.y * w + id.x] = vec4f(max(radiance, vec3f(0.0)), 1.0);
}
`;

export interface SkyEquirectBake {
  readonly width: number;
  readonly height: number;
  /** Linear RGB radiance, rows top-to-bottom, Blender equirect convention. */
  readonly rgb: Float32Array;
  readonly skyLuminanceScale: number;
  readonly skyIblScale: number;
  readonly worldToUnit: number;
}

const pipelines = new WeakMap<GPUDevice, GPUComputePipeline>();

export async function bakeSkyEquirect(
  device: GPUDevice,
  physical: PhysicalEnvironmentRuntime,
  cameraPosition: readonly [number, number, number],
  width = 1024,
  height = 512,
  skyViewOverride?: GPUTextureView
): Promise<SkyEquirectBake> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 4 || width > 8192 || height > 4096) {
    throw new RangeError(`sky bake size ${width}x${height} out of range`);
  }
  let pipeline = pipelines.get(device);
  if (!pipeline) {
    pipeline = device.createComputePipeline({
      label: "Capture/SkyEquirectBake",
      layout: "auto",
      compute: { module: device.createShaderModule({ label: "Capture/SkyEquirectBake", code: BAKE_WGSL }), entryPoint: "main" }
    });
    pipelines.set(device, pipeline);
  }
  const texels = width * height;
  const bytes = (texels + 1) * 16;
  const argsBuffer = device.createBuffer({ label: "Capture/SkyEquirectBake args", size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const args = new ArrayBuffer(32);
  new Uint32Array(args, 0, 4).set([width, height, 0, 0]);
  new Float32Array(args, 16, 4).set([cameraPosition[0], cameraPosition[1], cameraPosition[2], 0]);
  device.queue.writeBuffer(argsBuffer, 0, args);
  const out = device.createBuffer({ label: "Capture/SkyEquirectBake out", size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ label: "Capture/SkyEquirectBake read", size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  try {
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: physical.parameters } },
        { binding: 1, resource: physical.luts.views.transmittance },
        { binding: 2, resource: skyViewOverride ?? physical.luts.views.worldSkyView },
        { binding: 3, resource: physical.luts.sampler },
        { binding: 4, resource: { buffer: argsBuffer } },
        { binding: 5, resource: { buffer: out } }
      ]
    });
    const encoder = device.createCommandEncoder({ label: "Capture/SkyEquirectBake" });
    const pass = encoder.beginComputePass({ label: "Capture/SkyEquirectBake" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
    encoder.copyBufferToBuffer(out, 0, read, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const rgba = new Float32Array(read.getMappedRange().slice(0));
    read.unmap();
    const rgb = new Float32Array(texels * 3);
    for (let i = 0; i < texels; i++) {
      rgb[i * 3] = rgba[i * 4]!;
      rgb[i * 3 + 1] = rgba[i * 4 + 1]!;
      rgb[i * 3 + 2] = rgba[i * 4 + 2]!;
    }
    const meta = texels * 4;
    return { width, height, rgb, skyLuminanceScale: rgba[meta]!, skyIblScale: rgba[meta + 1]!, worldToUnit: rgba[meta + 2]! };
  } finally {
    argsBuffer.destroy();
    out.destroy();
    read.destroy();
  }
}
