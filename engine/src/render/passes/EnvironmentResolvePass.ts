import { WEATHER_REDUCTION_WGSL, weatherWord } from "../../devtools/WeatherMetrics.js";
import { cloudBindingsWgsl } from "../../shaders/clouds.js";
import { cloudLayoutEntries, cloudEntries, type CloudSelection } from "../environment/CloudResources.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../shaders/atmosphere/runtime.js";
import { atmosphereCelestialWgsl } from "../../shaders/atmosphere/celestial.js";
import { OPTICAL_TRANSPORT_WGSL } from "../../shaders/working_color.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../../shaders/native/native_environment_sample.js";
import type { EnvironmentSource } from "../environment/PhysicalEnvironmentState.js";
import { NATIVE_LAYERED_OIT_WGSL } from "../../shaders/native/native_transparency.js";
import { WeatherEndpoints } from "../environment/WeatherEndpoints.js";
import { WEATHER_ENDPOINT_ABI_WGSL, WEATHER_ENDPOINT_FORMAT } from "../../shaders/weather_endpoint_abi.js";

/** One output writer; existing atmosphere and octahedral kernels are reused.
 * 8x8 independent pixels, sequential image reads/writes, no atomics/barriers. */
export function environmentResolveWgsl(
  physical: boolean,
  oit = false,
  masks = false,
  clouds = false,
  diagnostic = false
): string {
  let source = /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${OPTICAL_TRANSPORT_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${physical ? ATMOSPHERE_RUNTIME_WGSL + atmosphereCelestialWgsl(true) : ""}
@group(0) @binding(0) var scene_color: texture_2d<f32>;
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> camera: CommandEncoder;
@group(0) @binding(3) var<uniform> settings: vec4f; // source, authored P, blur, reserved
@group(0) @binding(4) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(5) var source_environment: texture_2d<f32>;
${
  clouds
    ? `${cloudBindingsWgsl(0, 21, true)}
${WEATHER_ENDPOINT_ABI_WGSL}
@group(0) @binding(37) var opaque_endpoint: texture_2d<u32>;
struct CloudViewParameters { size: vec4u, origin: vec4f, }
@group(0) @binding(28) var<uniform> cloud_view: CloudViewParameters;
@group(0) @binding(19) var cloud_l:texture_2d<f32>;
@group(0) @binding(20) var cloud_t:texture_2d<f32>;`
    : ""
}
@group(0) @binding(6) var output: texture_storage_2d<rgba16float, write>;
${
  physical
    ? `
@group(0) @binding(7) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(8) var transmittance: texture_2d<f32>;
@group(0) @binding(9) var sky_view: texture_2d<f32>;
@group(0) @binding(10) var aerial_perspective: texture_3d<f32>;
@group(0) @binding(11) var lut_sampler: sampler;
`
    : "@group(0) @binding(11) var lut_sampler: sampler;"
}
${
  oit
    ? `
@group(0) @binding(12) var oit_accum: texture_2d<f32>;
@group(0) @binding(13) var oit_reveal: texture_2d<f32>;
${NATIVE_LAYERED_OIT_WGSL}
@group(0) @binding(17) var oit_near: texture_2d<f32>;
@group(0) @binding(18) var<storage, read> oit_layers: array<u32>;
`
    : ""
}
${
  masks
    ? `
@group(0) @binding(14) var opaque_mask: texture_2d<f32>;
@group(0) @binding(15) var final_mask: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(16) var final_transparency: texture_storage_2d<r8unorm, write>;
`
    : ""
}
fn resolve_direction(pixel: vec2f, size: vec2f) -> vec3f {
  let ndc = (pixel + 0.5) / size * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let point = camera.view_projection_matrix_inverse * vec4f(ndc, 1.0, 1.0);
  return normalize(point.xyz / point.w - camera.transform[3].xyz);
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(scene_color);
  if (any(id.xy >= size)) { return; }
  let pixel = vec2i(id.xy);
  let color = textureLoad(scene_color, pixel, 0);
  let z = textureLoad(depth, pixel, 0);
  let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let origin = camera.transform[3].xyz;
  // Near-plane point stays finite under infinite Reverse-Z (far w may be zero).
  let near_point = camera.view_projection_matrix_inverse * vec4f(ndc, 1.0, 1.0);
  let direction = normalize(near_point.xyz / near_point.w - origin);
  let exposure = max(pre_exposure[0], 1e-6);
  var result = color.rgb;
  if (z == 0.0) {
    if (settings.x == 2.0) {
      let roughness = clamp(settings.z, 0.0, 1.0);
      let lod = (1.0 - (1.0 - roughness) * (1.0 - roughness)) *
        f32(native_environment_max_mip(source_environment));
      let low = u32(floor(lod));
      let high = min(low + 1u, native_environment_max_mip(source_environment));
      // Authored texture and current native environment are linear Rec.709.
      let radiance = mix(sample_native_environment_atlas_mip(source_environment, lut_sampler, direction, low),
        sample_native_environment_atlas_mip(source_environment, lut_sampler, direction, high), fract(lod));
      result = eengine_linear_rec709_to_rec2020(radiance * settings.y * exposure);
    }
    ${
      physical && !clouds
        ? `else if (settings.x == 1.0 &&
      (environment.diagnostic_mode == 0u || environment.diagnostic_mode == 1u)) {
      let position = atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius);
      let sun = normalize(environment.sun_direction_world);
      let moon = normalize(environment.moon_direction_world);
      let sky = atmosphere_sky_transport_lut(
        position,
        direction,
        environment,
        transmittance,
        sky_view,
        lut_sampler
      );
      var disk = 0.0;
      var moon_disk = vec3f(0.0);
      let sun_chord = direction - sun;
      let moon_chord = direction - moon;
      let need_quad =
        (dot(sun_chord, sun_chord) < ATMOSPHERE_SUN_CHORD_THRESHOLD && environment.solar_disabled == 0u) ||
        (dot(moon_chord, moon_chord) < ATMOSPHERE_MOON_CHORD_THRESHOLD && environment.moon_intensity > 0.0);
      if (need_quad) {
        let quad = id.xy & vec2u(0xfffffffeu);
        let q00 = resolve_direction(vec2f(quad), vec2f(size));
        let q10 = resolve_direction(vec2f(quad + vec2u(1u, 0u)), vec2f(size));
        let q01 = resolve_direction(vec2f(quad + vec2u(0u, 1u)), vec2f(size));
        let q11 = resolve_direction(vec2f(quad + vec2u(1u, 1u)), vec2f(size));
        let neighbor_x = select(select(q10, q00, (id.x & 1u) != 0u),
          select(q11, q01, (id.x & 1u) != 0u), (id.y & 1u) != 0u);
        let neighbor_y = select(select(q01, q11, (id.x & 1u) != 0u),
          select(q00, q10, (id.x & 1u) != 0u), (id.y & 1u) != 0u);
        if (environment.solar_disabled == 0u) {
          disk = atmosphere_sun_coverage(direction, sun, neighbor_x, neighbor_y);
        }
        moon_disk = atmosphere_moon_disk_radiance(
          direction,
          moon,
          sun,
          environment.moon_intensity,
          neighbor_x,
          neighbor_y
        );
      }
      let stars = atmosphere_starfield_radiance(direction, environment.star_intensity, sky.transmittance);
      let radiance = sky.luminance * environment.sky_luminance_scale +
        (atmosphere_solar_luminance(environment.sun_irradiance) * disk + moon_disk) * sky.transmittance +
        stars;
      result = eengine_linear_rec709_to_rec2020(radiance * exposure);
    }`
        : ""
    }
  } ${
    physical && !clouds
      ? `else if (environment.aerial_disabled == 0u &&
    (environment.diagnostic_mode == 0u || environment.diagnostic_mode == 5u)) {
    let point = camera.view_projection_matrix_inverse * vec4f(ndc, z, 1.0);
    let transport = atmosphere_aerial_lookup(
      uv,
      atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius),
      atmosphere_world_to_planet_radius(point.xyz / point.w, environment.world_to_unit, environment.bottom_radius),
      environment,
      transmittance,
      aerial_perspective,
      lut_sampler
    );
    result = eengine_apply_optical_transport(color.rgb,
      transport.inscattering * environment.sky_luminance_scale * exposure, transport.transmittance);
  }`
      : ""
  }
  ${
    clouds
      ? `
  let cloud_pixel = clamp(pixel / i32(cloud_view.size.w), vec2i(0), vec2i(textureDimensions(cloud_l)) - 1);
  var optical_l = vec4f(0.0);
  var optical_t = vec3f(1.0);
  if z == 0.0 {
    optical_l = textureLoad(cloud_l, cloud_pixel, 0);
    optical_t = textureLoad(cloud_t, cloud_pixel, 0).rgb;
    // The cloud grid is unjittered; sample it where this jittered pixel looks.
    let jitter_px = camera.projection_matrix[2].xy * vec2f(.5, -.5) * vec2f(size);
    let position = (vec2f(id.xy) + .5 + jitter_px) / f32(cloud_view.size.w) - .5;
    let base = vec2i(floor(position));
    let fraction = fract(position);
    var sum_l = vec3f(0.0);
    var sum_t = vec3f(0.0);
    var weights = 0.0;
    // Sky pixels magnify the quarter-resolution cloud grid by 4x. Bilinear
    // magnification shows the grid as stair steps on hard cloud edges, so use
    // a 4x4 cubic B-spline (C2, non-negative weights, no ringing) instead.
    let f = fraction; let f2 = f * f; let f3 = f2 * f;
    var bw = array<vec2f, 4>((1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0,
      (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0,
      (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0) / 6.0,
      f3 / 6.0);
    // Optional sharp filter: Catmull-Rom (no blur), clamped to the nearest
    // 2x2 texels so it cannot overshoot into halos or amplify reprojection.
    // reserved.w: 1 = Catmull-Rom; 2 = BC cubic blending the B-spline and
    // Catmull-Rom kernels by temporal.w (0 = smooth, 1 = sharp; 0.67 ~ Mitchell).
    let sharp = cloud_parameters.reserved.w > 0.0;
    var cw = array<vec2f, 4>(f * (-.5 + f * (1.0 - .5 * f)), 1.0 + f2 * (-2.5 + 1.5 * f),
      f * (.5 + f * (2.0 - 1.5 * f)), f2 * (-.5 + .5 * f));
    if cloud_parameters.reserved.w > 1.5 {
      let k = clamp(cloud_parameters.temporal.w, 0.0, 1.0);
      for (var i = 0u; i < 4u; i++) { cw[i] = mix(bw[i], cw[i], k); }
    }
    var cr_l = vec3f(0.0); var cr_t = vec3f(0.0); var cr_w = 0.0;
    var cr_low_l = vec3f(1e30); var cr_high_l = vec3f(-1e30);
    var cr_low_t = vec3f(1e30); var cr_high_t = vec3f(-1e30);
    for (var tap = 0u; tap < 16u; tap++) {
      let offset = vec2i(i32(tap & 3u) - 1, i32(tap >> 2u) - 1);
      let coord = clamp(base + offset, vec2i(0), vec2i(textureDimensions(cloud_l)) - 1);
      let l = textureLoad(cloud_l, coord, 0);
      let t = textureLoad(cloud_t, coord, 0);
      if t.a > 0.0 { continue; }
      let weight = bw[tap & 3u].x * bw[tap >> 2u].y;
      sum_l += l.rgb * weight;
      sum_t += t.rgb * weight;
      weights += weight;
      if sharp {
        let cweight = cw[tap & 3u].x * cw[tap >> 2u].y;
        cr_l += l.rgb * cweight; cr_t += t.rgb * cweight; cr_w += cweight;
        if all(offset >= vec2i(0)) && all(offset <= vec2i(1)) {
          cr_low_l = min(cr_low_l, l.rgb); cr_high_l = max(cr_high_l, l.rgb);
          cr_low_t = min(cr_low_t, t.rgb); cr_high_t = max(cr_high_t, t.rgb);
        }
      }
    }
    if sharp && cr_w > .5 && all(cr_high_l >= cr_low_l) {
      optical_l = vec4f(clamp(cr_l / cr_w, cr_low_l, cr_high_l), optical_l.a);
      optical_t = clamp(cr_t / cr_w, cr_low_t, cr_high_t);
    } else if weights > 0.0 {
      optical_l = vec4f(sum_l / weights, optical_l.a);
      optical_t = sum_t / weights;
    }
  }
  if z > 0.0 {
    let endpoint = textureLoad(opaque_endpoint, pixel, 0);
    optical_t = weather_endpoint_transmittance(endpoint);
    result = eengine_apply_optical_transport(color.rgb,
      weather_endpoint_luminance(endpoint) * exposure, optical_t);
  } else if settings.x==1.0 {
    var disk = 0.0;
    var moon_disk = vec3f(0.0);
    let sun = normalize(environment.sun_direction_world);
    let moon = normalize(environment.moon_direction_world);
    if (environment.solar_disabled == 0u || environment.moon_intensity > 0.0) {
      let quad = id.xy & vec2u(0xfffffffeu);
      let q00 = resolve_direction(vec2f(quad), vec2f(size));
      let q10 = resolve_direction(vec2f(quad + vec2u(1u, 0u)), vec2f(size));
      let q01 = resolve_direction(vec2f(quad + vec2u(0u, 1u)), vec2f(size));
      let q11 = resolve_direction(vec2f(quad + vec2u(1u, 1u)), vec2f(size));
      let nx = select(select(q10, q00, (id.x & 1u) != 0u), select(q11, q01, (id.x & 1u) != 0u), (id.y & 1u) != 0u);
      let ny = select(select(q01, q11, (id.x & 1u) != 0u), select(q00, q10, (id.x & 1u) != 0u), (id.y & 1u) != 0u);
      if (environment.solar_disabled == 0u) {
        disk = atmosphere_sun_coverage(direction, sun, nx, ny);
      }
      moon_disk = atmosphere_moon_disk_radiance(direction, moon, sun, environment.moon_intensity, nx, ny);
    }
    let far_celestial = atmosphere_solar_luminance(environment.sun_irradiance) * disk + moon_disk;
    let stars = atmosphere_starfield_radiance(direction, environment.star_intensity, optical_t);
    result = eengine_linear_rec709_to_rec2020((optical_l.rgb * environment.sky_luminance_scale + optical_t * far_celestial + stars) * exposure);
  } else {
    result=eengine_apply_optical_transport(result,optical_l.rgb*exposure,optical_t);
  }

  `
      : ""
  }
  ${
    oit
      ? `
  let accumulation = textureLoad(oit_accum, pixel, 0);
  let reveal = clamp(textureLoad(oit_reveal, pixel, 0).r, 0.0, 1.0);
  let coverage = 1.0 - reveal;
  let offset = (id.y * size.x + id.x) * NATIVE_OIT_LAYERS;
  var transmission = 1.0;
  for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
    let layer = oit_layers[offset + i];
    if layer != 0xffffffffu { transmission *= native_oit_transmission(layer); }
  }
  let near = textureLoad(oit_near, pixel, 0);
  let tail_coverage = select(0.0, max(0.0, transmission - reveal), accumulation.a > 0.0);
  var contribution = near.rgb;
  if accumulation.a > 0.0 { contribution += tail_coverage * accumulation.rgb / accumulation.a; }
  let weight_sum = near.a + tail_coverage;
  result = reveal * result;
  if weight_sum > 0.0 { result += coverage * contribution / weight_sum; }

  ${
    masks
      ? `
  let prior = textureLoad(opaque_mask, pixel, 0);
  let mixed_coverage = coverage * (1.0 - coverage);
  textureStore(final_mask, pixel, vec4f(${clouds ? "max(prior.r,max(mixed_coverage,clamp(1.0-dot(optical_t,vec3f(.333333)),0.0,1.0)*cloud_parameters.composite.x))" : "max(prior.r,mixed_coverage)"}, prior.g, prior.ba));
  textureStore(final_transparency, pixel, vec4f(${clouds ? "max(mixed_coverage,clamp(1.0-dot(optical_t,vec3f(.333333)),0.0,1.0)*cloud_parameters.composite.x)" : "mixed_coverage"}));
  `
      : ""
  }
  `
      : ""
  }
  ${
    clouds && masks && !oit
      ? `
  let prior=textureLoad(opaque_mask,pixel,0);
  // composite.x scales how strongly cloud opacity marks pixels reactive for
  // the upscaler (1 = original). The cloud grid has its own temporal
  // reconstruction, so a lower value lets the upscaler accumulate clouds.
  let coverage=clamp(1.0-dot(optical_t,vec3f(.333333)),0.0,1.0)*cloud_parameters.composite.x;
  textureStore(final_mask,pixel,vec4f(max(prior.r,coverage),prior.g,prior.ba));
  textureStore(final_transparency,pixel,vec4f(coverage));
`
      : ""
  }
  textureStore(output, pixel, vec4f(result, color.a));
}
`;
  if (diagnostic && clouds) {
    for (const anchor of ["@compute @workgroup_size(8, 8)\nfn main"]) {
      if (!source.includes(anchor)) {
        throw new Error(`Resolve diagnostic shader anchor missing: ${anchor}`);
      }
    }
    source = source.replace(
      "@compute @workgroup_size(8, 8)\nfn main(@builtin(global_invocation_id) id: vec3u)",
      "fn resolve_pixel(id: vec3u)"
    );
    source +=
      WEATHER_REDUCTION_WGSL +
      `
var<private> resolve_work: vec4u;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  resolve_pixel(id);
  weather_publish(lane, ${weatherWord("resolveDepthFallback")}u, resolve_work);
}
`;
  }
  return source;
}

export class EnvironmentResolvePass {
  private readonly groups = new GpuBindGroupCache();
  private readonly pipelines = new Map<string, PreparedComputePipeline>();
  private readonly black: GPUTexture;
  private readonly blackView: GPUTextureView;
  private readonly sampler: GPUSampler;
  private endpoints?: WeatherEndpoints;

  constructor(private readonly device: GPUDevice) {
    this.black = device.createTexture({
      label: "Environment/unused authored source",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.blackView = this.black.createView();
    this.sampler = device.createSampler({
      label: "Environment/optical LUT",
      minFilter: "linear",
      magFilter: "linear"
    });
  }

  private pipeline(
    physical: boolean,
    oit: boolean,
    masks: boolean,
    clouds = false,
    diagnostic = false
  ): PreparedComputePipeline {
    const key = `${physical}/${oit}/${masks}/${clouds}/${diagnostic}`;
    let pipeline = this.pipelines.get(key);
    if (pipeline) {
      return pipeline;
    }
    const texture = (
      binding: number,
      sampleType: GPUTextureSampleType,
      viewDimension: GPUTextureViewDimension = "2d"
    ): GPUBindGroupLayoutEntry => ({ binding, visibility: 4, texture: { sampleType, viewDimension } });
    const buffer = (binding: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: 4,
      buffer: { type }
    });
    const entries: GPUBindGroupLayoutEntry[] = [
      texture(0, "unfilterable-float"),
      texture(1, "depth"),
      buffer(2, "uniform"),
      buffer(3, "uniform"),
      buffer(4, "read-only-storage"),
      texture(5, "float"),
      { binding: 6, visibility: 4, storageTexture: { format: "rgba16float", access: "write-only" } }
    ];
    if (!physical) {
      entries.push({ binding: 11, visibility: 4, sampler: { type: "filtering" } });
    }
    if (physical) {
      entries.push(
        buffer(7, "uniform"),
        texture(8, "float"),
        texture(9, "float", "2d"),
        texture(10, "float", "3d"),
        { binding: 11, visibility: 4, sampler: { type: "filtering" } }
      );
    }
    if (oit) {
      entries.push(texture(12, "unfilterable-float"), texture(13, "unfilterable-float"));
    }
    if (oit) {
      entries.push(texture(17, "float"), buffer(18, "read-only-storage"));
    }
    if (clouds) {
      this.endpoints ??= new WeatherEndpoints(this.device);
      entries.push(
        texture(19, "float"),
        texture(20, "float"),
        ...cloudLayoutEntries(21, 4, true),
        buffer(28, "uniform"),
        texture(37, "uint")
      );
    }
    if (masks) {
      entries.push(
        texture(14, "float"),
        { binding: 15, visibility: 4, storageTexture: { format: "rgba8unorm", access: "write-only" } },
        { binding: 16, visibility: 4, storageTexture: { format: "r8unorm", access: "write-only" } }
      );
    }
    if (diagnostic) {
      entries.push(buffer(33, "storage"));
    }
    const layout = this.device.createBindGroupLayout({ entries });
    pipeline = new PreparedComputePipeline(this.device, {
      label: `Environment/Resolve ${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: {
        module: this.device.createShaderModule({
          code: environmentResolveWgsl(physical, oit, masks, clouds, diagnostic)
        }),
        entryPoint: "main"
      }
    });
    this.pipelines.set(key, pipeline);
    return pipeline;
  }

  async preparePipelines(profile?: {
    physical: boolean;
    oit: boolean;
    masks: boolean;
    clouds: boolean;
    diagnostic?: boolean;
  }): Promise<void> {
    if (profile) {
      const { physical, oit, masks, clouds, diagnostic } = profile;
      await this.pipeline(physical, oit, masks, clouds, false).prepare();
      if (clouds) {
        await this.endpoints!.prepare();
      }
      if (diagnostic && clouds) {
        await this.pipeline(physical, oit, masks, clouds, true).prepare();
        await this.endpoints!.prepareDiagnostics();
      }
      return;
    }
    await Promise.all([
      this.pipeline(false, false, false).prepare(),
      this.pipeline(true, false, false).prepare()
    ]);
  }

  addToGraph(
    graph: FrameGraph,
    input: {
      oit?: { accumulation: ResourceId; reveal: ResourceId; nearColor: ResourceId; layers: ResourceId };
      clouds?: {
        luminance: ResourceId;
        transmission: ResourceId;
        table: ResourceId;
        prefix: ResourceId;
        parameters: ResourceId;
        selection: CloudSelection;
      };
      temporal?: { opaque: ResourceId; output: ResourceId; transparency: ResourceId };
      scene: ResourceId;
      depth: ResourceId;
      camera: ResourceId;
      preExposure: ResourceId;
      source?: ResourceId;
      environment?: ResourceId;
      transmittance?: ResourceId;
      skyView?: ResourceId;
      aerialPerspective?: ResourceId;
      multiScattering?: ResourceId;
      width: number;
      height: number;
      settings: { source: EnvironmentSource; exposure: number; blur: number };
    }
  ): ResourceId {
    const physical = input.environment !== undefined;
    let opaqueEndpoint: ResourceId | undefined;
    if (input.clouds) {
      const { width, height } = input;
      const limits = this.device.limits;
      const queueBytes = 32 + width * height * 4;
      const rayGroups = Math.ceil((width * height) / 64);
      if (
        ![width, height].every((extent) =>
          Number.isSafeInteger(extent) && extent > 0 && extent <= limits.maxTextureDimension2D &&
          Math.ceil(extent / 8) <= limits.maxComputeWorkgroupsPerDimension
        ) ||
        !Number.isSafeInteger(queueBytes) ||
        width * height > 0xffffffff - 63 ||
        queueBytes > limits.maxStorageBufferBindingSize ||
        queueBytes > limits.maxBufferSize ||
        Math.min(65535, rayGroups) > limits.maxComputeWorkgroupsPerDimension ||
        Math.ceil(rayGroups / 65535) > limits.maxComputeWorkgroupsPerDimension
      ) {
        throw new RangeError("Complete weather endpoint working set exceeds negotiated capacity");
      }
      const endpoint = graph.add("Weather/opaque endpoint transport", input, (data, resources, context) => {
        this.endpoints!.encode(context.encoder as GPUCommandContext, {
          width: data.width,
          height: data.height,
          camera: resources.get(data.camera) as GPUBuffer,
          depth: resolveTextureView(resources.get(data.depth)),
          luminance: resolveTextureView(resources.get(data.clouds!.luminance)),
          transmission: resolveTextureView(resources.get(data.clouds!.transmission)),
          output: resolveTextureView(resources.get(opaqueEndpoint!)),
          selection: data.clouds!.selection,
          parameters: resources.get(data.clouds!.parameters) as GPUBuffer,
          table: resources.get(data.clouds!.table) as GPUBuffer,
          prefix: resources.get(data.clouds!.prefix) as GPUBuffer,
          air: [data.transmittance!, data.skyView!, data.multiScattering!].map((id) =>
            resolveTextureView(resources.get(id))
          ),
          sampler: this.sampler
        });
      });
      opaqueEndpoint = endpoint.create("Weather/opaque endpoint optics", {
        kind: "transient_texture",
        width: input.width,
        height: input.height,
        format: WEATHER_ENDPOINT_FORMAT,
        domain: "internal-full",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
      endpoint.write(opaqueEndpoint);
      for (const id of [
        input.camera,
        input.depth,
        input.clouds.luminance,
        input.clouds.transmission,
        input.clouds.parameters,
        input.clouds.table,
        input.clouds.prefix,
        input.transmittance!,
        input.skyView!,
        input.multiScattering!
      ]) {
        endpoint.read(id);
      }
    }
    const pipeline = this.pipeline(physical, !!input.oit, !!input.temporal, !!input.clouds);
    const diagnosticPipeline = input.clouds
      ? this.pipeline(physical, !!input.oit, !!input.temporal, true, true)
      : null;
    const node = graph.add("Environment/Unified Resolve", input, (data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const settings = data.settings;
      const values = new Float32Array([
        settings.source === "physical" ? 1 : settings.source === "authored" ? 2 : 0,
        settings.exposure,
        settings.blur,
        0
      ]);
      const parameters = command.allocateTransientBufferAndLoad(values.buffer, GPUBufferUsage.UNIFORM);
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: resolveTextureView(resources.get(data.scene)) },
        { binding: 1, resource: resolveTextureView(resources.get(data.depth)) },
        { binding: 2, resource: { buffer: resources.get(data.camera) as GPUBuffer } },
        { binding: 3, resource: { buffer: parameters } },
        { binding: 4, resource: { buffer: resources.get(data.preExposure) as GPUBuffer } },
        {
          binding: 5,
          resource:
            data.source === undefined ? this.blackView : resolveTextureView(resources.get(data.source))
        },
        { binding: 6, resource: resolveTextureView(resources.get(output)) }
      ];
      if (physical) {
        entries.push(
          { binding: 7, resource: { buffer: resources.get(data.environment!) as GPUBuffer } },
          { binding: 8, resource: resolveTextureView(resources.get(data.transmittance!)) },
          { binding: 9, resource: resolveTextureView(resources.get(data.skyView!)) },
          { binding: 10, resource: resolveTextureView(resources.get(data.aerialPerspective!)) },
          { binding: 11, resource: this.sampler }
        );
      } else {
        entries.push({ binding: 11, resource: this.sampler });
      }
      if (data.clouds)
        entries.push(
          ...cloudEntries(data.clouds.selection, 21, true),
          { binding: 28, resource: { buffer: resources.get(data.clouds.parameters) as GPUBuffer } },
          { binding: 19, resource: resolveTextureView(resources.get(data.clouds.luminance)) },
          { binding: 20, resource: resolveTextureView(resources.get(data.clouds.transmission)) },
          { binding: 37, resource: resolveTextureView(resources.get(opaqueEndpoint!)) }
        );
      if (data.oit) {
        entries.push(
          { binding: 12, resource: resolveTextureView(resources.get(data.oit.accumulation)) },
          { binding: 13, resource: resolveTextureView(resources.get(data.oit.reveal)) }
        );
        if (data.oit.layers !== undefined) {
          entries.push(
            { binding: 17, resource: resolveTextureView(resources.get(data.oit.nearColor!)) },
            { binding: 18, resource: { buffer: resources.get(data.oit.layers) as GPUBuffer } }
          );
        }
      }
      if (data.temporal) {
        entries.push(
          { binding: 14, resource: resolveTextureView(resources.get(data.temporal.opaque)) },
          { binding: 15, resource: resolveTextureView(resources.get(data.temporal.output)) },
          { binding: 16, resource: resolveTextureView(resources.get(data.temporal.transparency)) }
        );
      }
      const diagnosticBuffer = data.clouds ? command.diagnostics?.weatherCounterBuffer : null;
      if (diagnosticBuffer) {
        entries.push({ binding: 33, resource: { buffer: diagnosticBuffer } });
      }
      const gpu = (diagnosticBuffer ? diagnosticPipeline! : pipeline).requirePrepared();
      const group = this.groups.create(this.device, {
        label: "Environment/Resolve",
        layout: gpu.getBindGroupLayout(0),
        entries
      });
      const pass = beginNativeComputePass(command, 164, { label: "Environment/Unified Resolve" });
      pass.setPipeline(gpu);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
      pass.end();
    });
    const output = node.create("Environment/FinalHDR", {
      kind: "transient_texture",
      width: input.width,
      height: input.height,
      format: "rgba16float",
      domain: "internal-full",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    for (const resource of [
      input.scene,
      input.depth,
      input.camera,
      input.preExposure,
      input.source,
      input.environment,
      input.transmittance,
      input.skyView,
      input.aerialPerspective,
      input.clouds?.table,
      input.clouds?.prefix,
      input.clouds?.parameters,
      input.clouds?.luminance,
      input.clouds?.transmission,
      input.oit?.accumulation,
      input.oit?.reveal,
      input.oit?.nearColor,
      input.oit?.layers,
      input.temporal?.opaque,
      opaqueEndpoint
    ]) {
      if (resource !== undefined) {
        node.read(resource);
      }
    }
    if (input.temporal) {
      const target = (name: string, format: GPUTextureFormat): ResourceId =>
        node.create(name, {
          kind: "transient_texture",
          width: input.width,
          height: input.height,
          format,
          domain: "internal-full",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
        });
      input.temporal.output = target("Transparency/final temporal facts", "rgba8unorm");
      input.temporal.transparency = target("Transparency/final T&C", "r8unorm");
    }
    return node.write(output);
  }

  destroy(): void {
    this.groups.clear();
    this.black.destroy();
  }
}
