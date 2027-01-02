import { WEATHER_REDUCTION_WGSL, weatherWord } from "../../devtools/WeatherMetrics.js";
import { cloudBindingsWgsl } from "../../shaders/clouds.js";
import { cloudLayoutEntries, cloudEntries, type CloudSelection } from "../environment/CloudResources.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline, PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { resolveDepthAttachmentView, resolveTextureView } from "../RenderTargetViews.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../shaders/atmosphere/runtime.js";
import { atmosphereCelestialWgsl } from "../../shaders/atmosphere/celestial.js";
import { FOG_TYPES_AND_SAMPLING_WGSL, FOG_RGB_CAMERA_WGSL } from "../../shaders/fog.js";
import { OPTICAL_TRANSPORT_WGSL } from "../../shaders/working_color.js";
import { lightingTermsCaptureArmed } from "../../devtools/LightingTermsCapture.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../../shaders/native/native_environment_sample.js";
import type { EnvironmentSource } from "../environment/PhysicalEnvironmentState.js";
import { NATIVE_LAYERED_OIT_WGSL, NATIVE_OIT_ARENA_WGSL, NATIVE_OIT_EXACT_RESOLVE_WGSL } from "../../shaders/native/native_transparency.js";

export interface EnvironmentResolveControls {
  source: EnvironmentSource;
  exposure: number;
  blur: number;
  timeSeconds?: number;
}

function packEnvironmentResolveControls(settings: EnvironmentResolveControls): Float32Array<ArrayBuffer> {
  const values = new Float32Array(4);
  values[0] = settings.source === "physical" ? 1 : settings.source === "authored" ? 2 : 0;
  values[1] = settings.exposure;
  values[2] = settings.blur;
  values[3] = settings.timeSeconds ?? 0;
  return values;
}

const ENVIRONMENT_RESOLVE_CONTROLS_WGSL = /* wgsl */ `
struct EnvironmentResolveControls {
  control: vec4f,
}
`;

/** One output writer; existing atmosphere, W2 unified three-segment fog
 * and octahedral kernels compose once into FinalHDR. 8x8 independent pixels, no atomics/barriers. */
export function environmentResolveWgsl(
  physical: boolean,
  oit = false,
  masks = false,
  clouds = false,
  fog = false,
  diagnostic = false,
  lightingTerms = false,
  rgbExtinction=false
): string {
  const useFog = physical && fog;
  const useRgbFog=useFog&&rgbExtinction;
  let source = /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${OPTICAL_TRANSPORT_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_RESOLVE_CONTROLS_WGSL}
${physical ? ATMOSPHERE_RUNTIME_WGSL + atmosphereCelestialWgsl(true) : ""}
${useFog ? FOG_TYPES_AND_SAMPLING_WGSL : ""}
${useRgbFog?FOG_RGB_CAMERA_WGSL:""}
@group(0) @binding(0) var scene_color: texture_2d<f32>;
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> camera: CommandEncoder;
@group(0) @binding(3) var<uniform> settings: EnvironmentResolveControls; // source, authored P, blur, reserved
@group(0) @binding(4) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(5) var source_environment: texture_2d<f32>;
${
  clouds
    ? `${cloudBindingsWgsl(0, 21, true)}
struct CloudViewParameters { size: vec4u, extra: vec4u, }
@group(0) @binding(28) var<uniform> cloud_view: CloudViewParameters;
@group(0) @binding(19) var cloud_l: texture_2d<f32>;
@group(0) @binding(20) var cloud_t: texture_2d<f32>;

// WickedEngine volumetricCloud_upsamplePS.hlsl::Gaussian
fn cloud_upsample_gaussian(x: f32, sigma: f32) -> f32 {
  return exp(-(x * x) / (2.0 * sigma * sigma));
}

// Ringing-clamped 5-tap Catmull-Rom bicubic upsampler for interior sky clouds:
// preserves crisp cauliflower silhouettes without bilinear softening or bright-edge ringing halos.
fn cloud_sample_catmull_rom_clamped(
  uv: vec2f,
  c00: vec2i,
  c10: vec2i,
  c01: vec2i,
  c11: vec2i,
  samp: sampler
) -> vec4f {
  let tex_size = vec2f(textureDimensions(cloud_l));
  let sample_pos = uv * tex_size;
  let tex_pos1 = floor(sample_pos - 0.5) + 0.5;
  let f = sample_pos - tex_pos1;

  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);

  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2f(1e-5));

  let inv_size = vec2f(1.0) / tex_size;
  let uv0 = clamp((tex_pos1 - 1.0) * inv_size, vec2f(0.0), vec2f(1.0));
  let uv3 = clamp((tex_pos1 + 2.0) * inv_size, vec2f(0.0), vec2f(1.0));
  let uv12 = clamp((tex_pos1 + offset12) * inv_size, vec2f(0.0), vec2f(1.0));

  let wt = w12.x * w0.y;
  let wl = w0.x * w12.y;
  let wc = w12.x * w12.y;
  let wr = w3.x * w12.y;
  let wb = w12.x * w3.y;
  let w_sum = wt + wl + wc + wr + wb;

  var res = vec4f(0.0);
  res += textureSampleLevel(cloud_l, samp, vec2f(uv12.x, uv0.y), 0.0) * wt;
  res += textureSampleLevel(cloud_l, samp, vec2f(uv0.x, uv12.y), 0.0) * wl;
  res += textureSampleLevel(cloud_l, samp, vec2f(uv12.x, uv12.y), 0.0) * wc;
  res += textureSampleLevel(cloud_l, samp, vec2f(uv3.x, uv12.y), 0.0) * wr;
  res += textureSampleLevel(cloud_l, samp, vec2f(uv12.x, uv3.y), 0.0) * wb;
  res /= max(w_sum, 1e-5);

  let s00 = textureLoad(cloud_l, c00, 0);
  let s10 = textureLoad(cloud_l, c10, 0);
  let s01 = textureLoad(cloud_l, c01, 0);
  let s11 = textureLoad(cloud_l, c11, 0);
  let lo = min(min(s00, s10), min(s01, s11));
  let hi = max(max(s00, s10), max(s01, s11));
  let clamped = clamp(res, lo, hi);
  return vec4f(max(clamped.rgb, vec3f(0.0)), clamp(clamped.a, 0.0, 1.0));
}

// WickedEngine volumetricCloud_upsamplePS.hlsl: ringing-clamped Catmull-Rom interior + 3x3 Gaussian bilateral edge filter.
fn cloud_upsample_bilateral(
  pixel_id: vec2u,
  full_size: vec2u,
  t_scene_km: f32,
  jitter_px: vec2f,
  samp: sampler
) -> vec4f {
  let cloud_dims = vec2i(textureDimensions(cloud_l));
  let cloud_dims_f = vec2f(cloud_dims);
  let inv_dims = vec2f(1.0) / cloud_dims_f;
  // Resolution-independent UV mapping handles renderScale != 1 cleanly when cloud_l targets output res.
  let cloud_uv = clamp((vec2f(pixel_id) + 0.5 + jitter_px) / vec2f(max(full_size, vec2u(1u))), vec2f(0.0), vec2f(1.0));
  let cpos = cloud_uv * cloud_dims_f;

  let cbase = vec2i(floor(cpos - 0.5));
  let c00 = clamp(cbase, vec2i(0), cloud_dims - vec2i(1));
  let c10 = clamp(cbase + vec2i(1, 0), vec2i(0), cloud_dims - vec2i(1));
  let c01 = clamp(cbase + vec2i(0, 1), vec2i(0), cloud_dims - vec2i(1));
  let c11 = clamp(cbase + vec2i(1, 1), vec2i(0), cloud_dims - vec2i(1));

  let ep00 = textureLoad(cloud_t, c00, 0).z;
  let ep10 = textureLoad(cloud_t, c10, 0).z;
  let ep01 = textureLoad(cloud_t, c01, 0).z;
  let ep11 = textureLoad(cloud_t, c11, 0).z;
  let d00 = select(ep00, 200.0, ep00 <= 1e-4);
  let d10 = select(ep10, 200.0, ep10 <= 1e-4);
  let d01 = select(ep01, 200.0, ep01 <= 1e-4);
  let d11 = select(ep11, 200.0, ep11 <= 1e-4);

  let diff_max = max(
    max(abs(t_scene_km - d00), abs(t_scene_km - d10)),
    max(abs(t_scene_km - d01), abs(t_scene_km - d11))
  );
  if (diff_max < t_scene_km * 0.2) {
    return cloud_sample_catmull_rom_clamped(cloud_uv, c00, c10, c01, c11, samp);
  }

  // Depth discontinuity silhouette: WickedEngine 3x3 Gaussian spatial * range bilateral filter
  let center_coord = clamp(vec2i(cpos), vec2i(0), cloud_dims - vec2i(1));
  var sum_col = vec4f(0.0);
  var sum_w = 0.0;
  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      let nc = clamp(center_coord + vec2i(ox, oy), vec2i(0), cloud_dims - vec2i(1));
      let nd = textureLoad(cloud_t, nc, 0);
      let n_ep = select(nd.z, 200.0, nd.z <= 1e-4);
      let spatial_w = cloud_upsample_gaussian(length(vec2f(f32(ox), f32(oy))), 0.5);
      let range_w = cloud_upsample_gaussian(abs(t_scene_km - n_ep), 1.0);
      let w = spatial_w * range_w;
      let nc_uv = (vec2f(nc) + 0.5) * inv_dims;
      sum_col += textureSampleLevel(cloud_l, samp, nc_uv, 0.0) * w;
      sum_w += w;
    }
  }
  if (sum_w > 1e-5) {
    return sum_col / sum_w;
  }
  return textureLoad(cloud_l, center_coord, 0);
}

// Conservative 4-tap minimum cloud transmittance for ultra-bright 50,000-radiance celestial disks:
// prevents half-res filtering at cloud edges from leaking T=1 clear sky across the sun,
// and ensures 95%+ opaque clouds smoothly extinguish direct sun disk burn-through.
fn cloud_celestial_visibility(pixel_id: vec2u, full_size: vec2u, jitter_px: vec2f) -> f32 {
  let cloud_dims = vec2i(textureDimensions(cloud_l));
  let cloud_uv = clamp((vec2f(pixel_id) + 0.5 + jitter_px) / vec2f(max(full_size, vec2u(1u))), vec2f(0.0), vec2f(1.0));
  let cpos = cloud_uv * vec2f(cloud_dims);
  let cbase = vec2i(floor(cpos - 0.5));
  let c00 = clamp(cbase, vec2i(0), cloud_dims - vec2i(1));
  let c10 = clamp(cbase + vec2i(1, 0), vec2i(0), cloud_dims - vec2i(1));
  let c01 = clamp(cbase + vec2i(0, 1), vec2i(0), cloud_dims - vec2i(1));
  let c11 = clamp(cbase + vec2i(1, 1), vec2i(0), cloud_dims - vec2i(1));
  let t00 = clamp(textureLoad(cloud_l, c00, 0).a, 0.0, 1.0);
  let t10 = clamp(textureLoad(cloud_l, c10, 0).a, 0.0, 1.0);
  let t01 = clamp(textureLoad(cloud_l, c01, 0).a, 0.0, 1.0);
  let t11 = clamp(textureLoad(cloud_l, c11, 0).a, 0.0, 1.0);
  let min_t = min(min(t00, t10), min(t01, t11));
  return pow(smoothstep(0.05, 0.90, min_t), 1.8);
}`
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
  useFog
    ? `
@group(0) @binding(34) var<uniform> fog_params: FogParameters;
@group(0) @binding(35) var fog_integrated: texture_3d<f32>;
@group(0) @binding(36) var fog_sky_irradiance: texture_2d<f32>;
${useRgbFog?"@group(0) @binding(37) var fog_integrated_transmittance:texture_3d<f32>;":""}
`
    : ""
}
${
  oit
    ? `
@group(0) @binding(12) var oit_accum: texture_2d<f32>;
@group(0) @binding(13) var oit_reveal: texture_2d<f32>;
${NATIVE_LAYERED_OIT_WGSL}
@group(0) @binding(17) var oit_near: texture_2d<f32>;
@group(0) @binding(18) var<storage, read> oit_layers: array<u32>;
${NATIVE_OIT_ARENA_WGSL}
${NATIVE_OIT_EXACT_RESOLVE_WGSL}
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
${
  lightingTerms
    ? `
@group(0) @binding(39) var<storage, read_write> media_terms: array<vec2u>;
@group(0) @binding(40) var<storage, read_write> trans_terms: array<vec2u>;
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
  ${
    useFog
      ? `// Near-plane point stays finite under infinite Reverse-Z (far w may be zero).
  let near_point = camera.view_projection_matrix_inverse * vec4f(ndc, 1.0, 1.0);
  let direction = normalize(near_point.xyz / near_point.w - origin);`
      : ""
  }
  let exposure = max(pre_exposure[0], 1e-6);
  var result = color.rgb;
  var optical_t = vec3f(1.0);

  if (z == 0.0) {
    ${
      useFog
        ? ""
        : `let near_point = camera.view_projection_matrix_inverse * vec4f(ndc, 1.0, 1.0);
    let direction = normalize(near_point.xyz / near_point.w - origin);`
    }
    if (settings.control.x == 2.0) {
      let roughness = clamp(settings.control.z, 0.0, 1.0);
      let lod = (1.0 - (1.0 - roughness) * (1.0 - roughness)) *
        f32(native_environment_max_mip(source_environment));
      let low = u32(floor(lod));
      let high = min(low + 1u, native_environment_max_mip(source_environment));
      let radiance = mix(sample_native_environment_atlas_mip(source_environment, lut_sampler, direction, low),
        sample_native_environment_atlas_mip(source_environment, lut_sampler, direction, high), fract(lod));
      let authored = radiance;
      result = eengine_linear_rec709_to_rec2020(authored * settings.control.y * exposure);
    }
    ${
      physical
        ? `else if (settings.control.x == 1.0 &&
      (environment.diagnostic_mode == 0u || environment.diagnostic_mode == 1u)) {
      var sky_radiance = vec3f(0.0);
      ${
        clouds
          ? `
      let safe_origin = vec3f(origin.x, max(origin.y, 0.0), origin.z);
      let position = atmosphere_world_to_planet_radius(safe_origin, environment.world_to_unit, environment.bottom_radius);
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
      // WickedEngine Gaussian depth-weighted bilateral cloud upsample on sky pixels
      let jitter_px = camera.projection_matrix[2].xy * vec2f(0.5, -0.5) * vec2f(size);
      let cloud_sample = cloud_upsample_bilateral(id.xy, size, 200.0, jitter_px, lut_sampler);
      let cloud_rgb = max(cloud_sample.rgb, vec3f(0.0));
      let cloud_trans = clamp(cloud_sample.a, 0.0, 1.0);
      optical_t = vec3f(cloud_trans);

      var disk = 0.0;
      var moon_disk = vec3f(0.0);
      let sun_chord = direction - sun;
      let moon_chord = direction - moon;
      let need_quad =
        (dot(sun_chord, sun_chord) < atmosphere_sun_chord_threshold(environment.sun_angular_radius) && environment.solar_disabled == 0u) ||
        (dot(moon_chord, moon_chord) < ATMOSPHERE_MOON_CHORD_THRESHOLD && environment.moon_intensity > 0.0);
      if (need_quad) {
        let quad = id.xy & vec2u(0xfffffffeu);
        let q00 = resolve_direction(vec2f(quad), vec2f(size));
        let q10 = resolve_direction(vec2f(quad + vec2u(1u, 0u)), vec2f(size));
        let q01 = resolve_direction(vec2f(quad + vec2u(0u, 1u)), vec2f(size));
        let q11 = resolve_direction(vec2f(quad + vec2u(1u, 1u)), vec2f(size));
        let nx = select(select(q10, q00, (id.x & 1u) != 0u), select(q11, q01, (id.x & 1u) != 0u), (id.y & 1u) != 0u);
        let ny = select(select(q01, q11, (id.x & 1u) != 0u), select(q00, q10, (id.x & 1u) != 0u), (id.y & 1u) != 0u);
        if (environment.solar_disabled == 0u) {
          disk = atmosphere_sun_coverage(direction, sun, environment.sun_angular_radius, nx, ny);
        }
        moon_disk = atmosphere_moon_disk_radiance(direction, moon, sun, environment.moon_intensity, nx, ny);
      }
      let far_celestial = (atmosphere_solar_luminance(environment.sun_irradiance,environment.sun_angular_radius) * disk + moon_disk) * sky.transmittance;
      let celestial_vis = select(cloud_trans, cloud_celestial_visibility(id.xy, size, jitter_px), need_quad);
      var solar_aureole = vec3f(0.0);
      if (environment.solar_disabled == 0u && dot(direction, sun) > 0.96) {
        let sun_dir_irr = atmosphere_sun_direct_irradiance(origin, environment, transmittance, lut_sampler);
        solar_aureole = atmosphere_solar_aureole_radiance(
          direction,
          sun,
          sun_dir_irr,
          sky.transmittance,
          environment.mie_scattering.x
        );
      }
      let stars = atmosphere_starfield_radiance(direction, environment.star_intensity, sky.transmittance * cloud_trans, settings.control.w);
      sky_radiance = cloud_rgb * environment.sky_luminance_scale +
        cloud_trans * (sky.luminance * environment.sky_luminance_scale + solar_aureole) +
        celestial_vis * far_celestial +
        stars;
          `
          : `
      let safe_origin = vec3f(origin.x, max(origin.y, 0.0), origin.z);
      let position = atmosphere_world_to_planet_radius(safe_origin, environment.world_to_unit, environment.bottom_radius);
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
        (dot(sun_chord, sun_chord) < atmosphere_sun_chord_threshold(environment.sun_angular_radius) && environment.solar_disabled == 0u) ||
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
          disk = atmosphere_sun_coverage(direction, sun, environment.sun_angular_radius, neighbor_x, neighbor_y);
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
      var solar_aureole = vec3f(0.0);
      if (environment.solar_disabled == 0u && dot(direction, sun) > 0.96) {
        let sun_dir_irr = atmosphere_sun_direct_irradiance(origin, environment, transmittance, lut_sampler);
        solar_aureole = atmosphere_solar_aureole_radiance(
          direction,
          sun,
          sun_dir_irr,
          sky.transmittance,
          environment.mie_scattering.x
        );
      }
      let stars = atmosphere_starfield_radiance(direction, environment.star_intensity, sky.transmittance, settings.control.w);
      sky_radiance = sky.luminance * environment.sky_luminance_scale + solar_aureole +
        (atmosphere_solar_luminance(environment.sun_irradiance,environment.sun_angular_radius) * disk + moon_disk) * sky.transmittance +
        stars;
          `
      }
      ${
        useFog
          ? `if (fog_is_enabled(fog_params)) {
        var sky_fog_cloud_vis = 1.0;
        ${
          clouds
            ? `if ((fog_params.control_and_counts.x & FOG_FLAG_CLOUDS_BSM_BIT) != 0u) {
          let sky_far_start = select(0.0, fog_froxel_far_ray_distance(direction, fog_params), fog_is_froxel_enabled(fog_params));
          let sky_far_end = min(fog_params.height_range_and_flags.y, sky_far_start + 5000.0);
          let v0 = cloud_solar_world(origin + direction * mix(sky_far_start, sky_far_end, 0.15));
          let v1 = cloud_solar_world(origin + direction * mix(sky_far_start, sky_far_end, 0.48));
          let v2 = cloud_solar_world(origin + direction * mix(sky_far_start, sky_far_end, 0.82));
          let raw_sky_cvis = (v0 + v1 + v2) * 0.33333334;
          sky_fog_cloud_vis = select(raw_sky_cvis, 0.72 + 0.28 * raw_sky_cvis, (fog_params.control_and_counts.x & FOG_FLAG_REVERT_W4_CLOUD_FLOOR_BIT) != 0u);
        }`
            : ""
        }
        let sky_h_dir = normalize(vec3f(direction.x, max(direction.y, 0.004), direction.z));
        let sky_h_rad = atmosphere_sky_radiance_lut(
          position,
          sky_h_dir,
          environment,
          transmittance,
          sky_view,
          lut_sampler
        ) * environment.sky_luminance_scale;
        let sky_fog_origin = vec3f(origin.x, max(origin.y, 0.0), origin.z);
        var sky_fog_dist = fog_params.height_range_and_flags.y;
        ${
          clouds
            ? `let c_dims_sky = vec2i(textureDimensions(cloud_t));
        let c_coord_sky = clamp(vec2i(uv * vec2f(c_dims_sky)), vec2i(0), c_dims_sky - vec2i(1));
        let c_depth_sky = textureLoad(cloud_t, c_coord_sky, 0);
        if (c_depth_sky.w > 0.5 && c_depth_sky.y > 0.1) {
          let cloud_cov = 1.0 - cloud_trans;
          let cloud_front_m = c_depth_sky.y * 1000.0;
          sky_fog_dist = mix(sky_fog_dist, min(sky_fog_dist, cloud_front_m), smoothstep(0.15, 0.85, cloud_cov));
        }`
            : ""
        }
        let fog_sky = ${useRgbFog?"fog_evaluate_unified_horizon_lit_rgb":"fog_evaluate_unified_horizon_lit"}(
          uv,
          sky_fog_origin,
          direction,
          0.0,
          sky_fog_dist,
          true,
          sky_fog_cloud_vis,
          sky_h_rad,
          fog_params,
          environment,
          fog_integrated,${useRgbFog?"fog_integrated_transmittance,":""}
          transmittance,
          fog_sky_irradiance,
          lut_sampler
        );
        sky_radiance = fog_sky.inscattering + fog_sky.transmittance * sky_radiance;
        optical_t *= fog_sky.transmittance;
      }`
          : ""
      }
      result = clamp(
        eengine_linear_rec709_to_rec2020_fp16_safe(sky_radiance) * exposure,
        vec3f(0.0),
        vec3f(65504.0)
      );
    }`
        : ""
    }
  } ${
    physical
      ? `else if (environment.diagnostic_mode == 0u || environment.diagnostic_mode == 5u) {
    let point = camera.view_projection_matrix_inverse * vec4f(ndc, z, 1.0);
    let end_world = point.xyz / point.w;
    let opaque_ray_dist = length(end_world - origin);
    let linear_depth = max(-(camera.view_matrix * vec4f(end_world, 1.0)).z, 0.0);
    var seg_inscatter = vec3f(0.0);
    var seg_trans = vec3f(1.0);
    ${
      useFog
        ? `if (fog_is_enabled(fog_params)) {
      let op_raw_max = fog_params.height_range_and_flags.y;
      let op_far_start = select(0.0, fog_froxel_far_ray_distance(direction, fog_params), fog_is_froxel_enabled(fog_params));
      let op_far_end = select(min(opaque_ray_dist, op_raw_max), opaque_ray_dist, op_raw_max <= 0.0);
      var op_fog_cloud_vis = 1.0;
      var op_h_rad = vec3f(-1.0);
      // Only evaluate far-segment cloud BSM and directional SkyView horizon radiance (including the
      // 10-step lunar scattering integral at night) when the pixel actually extends past the Froxel
      // range; opaque geometry inside Froxel range never enters fog_eval_analytic_height_raw.
      if (op_far_end > op_far_start + 1e-3) {
        ${
          clouds
            ? `if ((fog_params.control_and_counts.x & FOG_FLAG_CLOUDS_BSM_BIT) != 0u) {
          let seg_end = min(op_far_end, op_far_start + 5000.0);
          let v0 = cloud_solar_world(origin + direction * mix(op_far_start, seg_end, 0.15));
          let v1 = cloud_solar_world(origin + direction * mix(op_far_start, seg_end, 0.48));
          let v2 = cloud_solar_world(origin + direction * mix(op_far_start, seg_end, 0.82));
          let raw_op_cvis = (v0 + v1 + v2) * 0.33333334;
          op_fog_cloud_vis = select(raw_op_cvis, 0.72 + 0.28 * raw_op_cvis, (fog_params.control_and_counts.x & FOG_FLAG_REVERT_W4_CLOUD_FLOOR_BIT) != 0u);
        }`
            : ""
        }
        let op_cam_pos = atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius);
        let op_h_dir = normalize(vec3f(direction.x, max(direction.y, 0.004), direction.z));
        op_h_rad = atmosphere_sky_radiance_lut(
          op_cam_pos,
          op_h_dir,
          environment,
          transmittance,
          sky_view,
          lut_sampler
        ) * environment.sky_luminance_scale;
      }
      let fog_opt = ${useRgbFog?"fog_evaluate_unified_horizon_lit_rgb":"fog_evaluate_unified_horizon_lit"}(
        uv,
        origin,
        direction,
        linear_depth,
        opaque_ray_dist,
        false,
        op_fog_cloud_vis,
        op_h_rad,
        fog_params,
        environment,
        fog_integrated,${useRgbFog?"fog_integrated_transmittance,":""}
        transmittance,
        fog_sky_irradiance,
        lut_sampler
      );
      seg_inscatter = fog_opt.inscattering;
      seg_trans = fog_opt.transmittance;
    }`
        : ""
    }
    if (environment.aerial_disabled == 0u) {
      let cos_view_ap = max(linear_depth / max(opaque_ray_dist, 1e-4), 0.1);
      let aerial_start_km = environment.aerial_start_distance_km / cos_view_ap;
      if (opaque_ray_dist * environment.world_to_unit > aerial_start_km) {
        let transport = atmosphere_aerial_lookup_offset(
          uv,
          atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius),
          atmosphere_world_to_planet_radius(end_world, environment.world_to_unit, environment.bottom_radius),
          aerial_start_km,
          environment,
          transmittance,
          aerial_perspective,
          lut_sampler
        );
        // AerialPerspective starts at aerial_start_distance_km / cos_view (= froxel_far / cos_view),
        // so Froxel, Analytic Height Fog, and AerialPerspective never double-count even at FOV corners.
        seg_inscatter += seg_trans * transport.inscattering * environment.sky_luminance_scale;
        seg_trans *= transport.transmittance;
      }
    }
    optical_t = seg_trans;
    result = eengine_apply_optical_transport(color.rgb, seg_inscatter * exposure, seg_trans);
    ${
      clouds
        ? `{
      // WickedEngine Gaussian bilateral opaque cloud composite using independent frontDepthKm (cd.y)
      // and hit mask (cd.w): distant peaks behind low cloud banks composite smoothly while foreground
      // buildings/silhouettes remain razor-sharp with zero cloud bleed.
      let dist_km = opaque_ray_dist * environment.world_to_unit;
      // Frostbite / WickedEngine physical cloud shell early-out: skip the 9-tap bilateral
      // cloud composite on foreground opaque geometry strictly closer than the cloud layer.
      let cam_alt_m = max(origin.y, 0.0) * (cloud_parameters.control.w * 1000.0);
      let min_cloud_dist_km = max(
        max(cloud_parameters.shell_and_cirrus.x - cam_alt_m, cam_alt_m - cloud_parameters.shell_and_cirrus.y),
        0.0
      ) * 0.001;
      if (dist_km > max(min_cloud_dist_km * 0.9, 0.15)) {
        let c_dims = vec2i(textureDimensions(cloud_l));
        let center_c = clamp(vec2i(uv * vec2f(c_dims)), vec2i(0), c_dims - vec2i(1));
        var c_sum_rad = vec3f(0.0);
        var c_sum_t = 0.0;
        var c_sum_blend = 0.0;
        var c_sum_w = 0.0;
        for (var oy = -1; oy <= 1; oy++) {
          for (var ox = -1; ox <= 1; ox++) {
            let coord = clamp(center_c + vec2i(ox, oy), vec2i(0), c_dims - vec2i(1));
            let cd = textureLoad(cloud_t, coord, 0);
            let n_ep = select(cd.z, 200.0, cd.z <= 1e-4);
            let sw = cloud_upsample_gaussian(length(vec2f(f32(ox), f32(oy))), 0.5);
            let rw = cloud_upsample_gaussian(abs(dist_km - n_ep), 1.0);
            let w = sw * rw;
            if (cd.w > 0.5 && cd.y > 0.05 && dist_km > cd.y + 0.15) {
              let cl = textureLoad(cloud_l, coord, 0);
              let db = smoothstep(cd.y + 0.15, cd.y + 0.85, dist_km);
              c_sum_rad += max(cl.rgb, vec3f(0.0)) * (w * db);
              c_sum_t += mix(1.0, clamp(cl.a, 0.0, 1.0), db) * w;
              c_sum_blend += db * w;
              c_sum_w += w;
            }
          }
        }
        if (c_sum_w > 1e-4 && c_sum_blend > 1e-4) {
          let ct = clamp(c_sum_t / c_sum_w, 0.0, 1.0);
          let c_rad = eengine_linear_rec709_to_rec2020((c_sum_rad / c_sum_w) * environment.sky_luminance_scale * exposure);
          result = result * ct + c_rad;
          optical_t *= vec3f(ct);
        }
      }
    }`
        : ""
    }
  }`
      : ""
  }
  ${
    lightingTerms
      ? `let pre_oit_result = result;
  {
    let term_idx = id.y * size.x + id.x;
    if (z > 1e-6) {
      let media_709 = clamp(
        eengine_linear_rec2020_to_rec709(pre_oit_result - color.rgb) / max(exposure, 1.0e-20),
        vec3f(-65504.0),
        vec3f(65504.0)
      );
      media_terms[term_idx] = vec2u(pack2x16float(media_709.rg), pack2x16float(vec2f(media_709.b, 1.0)));
    } else {
      media_terms[term_idx] = vec2u(0u, 0u);
    }
  }`
      : ""
  }
  ${
    oit
      ? `
  // Load r32float reveal first; skip 40 B/px (accum + near + layers) reads on opaque pixels (reveal >= 1.0).
  let reveal = clamp(textureLoad(oit_reveal, pixel, 0).r, 0.0, 1.0);
  let coverage = 1.0 - reveal;
  let oitPixels=size.x*size.y;let oitPixel=id.y*size.x+id.x;
  var oitHasRecord=false;
  if arrayLength(&oit_layers)>=native_oit_records(oitPixels){
    oitHasRecord=oit_layers[native_oit_header(oitPixels)]!=0u&&oit_layers[native_oit_header(oitPixels)+4u+oitPixel]!=0u;
  }
  if (reveal < 1.0 || oitHasRecord) {
    let exact=native_oit_exact(oitPixels,oitPixel);
    if exact.valid {result=exact.color+exact.transmission*result;} else {
    let accumulation = textureLoad(oit_accum, pixel, 0);
    let offset = (id.y * size.x + id.x) * NATIVE_OIT_LAYERS;
    var transmission = 1.0;
    for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
      let layer = oit_layers[offset + i];
      if (layer != 0xffffffffu) {
        transmission *= native_oit_transmission(layer);
      }
    }
    let raw_near = textureLoad(oit_near, pixel, 0);
    let near = select(vec4f(0.0), clamp(raw_near, vec4f(0.0), vec4f(65000.0)), all(abs(raw_near) <= vec4f(3.402823e38)));
    let safe_accum = select(vec4f(0.0), clamp(accumulation, vec4f(0.0), vec4f(65000.0)), all(abs(accumulation) <= vec4f(3.402823e38)));
    let tail_coverage = select(0.0, max(0.0, transmission - reveal), safe_accum.a > 0.0);
    var contribution = near.rgb;
    if (safe_accum.a > 0.0) {
      contribution += tail_coverage * safe_accum.rgb / safe_accum.a;
    }
    let weight_sum = near.a + tail_coverage;
    result = reveal * result;
    if (weight_sum > 0.0) {
      result += coverage * contribution / weight_sum;
    }
    }
  }
  ${
    lightingTerms
      ? `{
    let term_idx = id.y * size.x + id.x;
    if (reveal < 1.0 || oitHasRecord) {
      let trans_709 = clamp(
        eengine_linear_rec2020_to_rec709(result - pre_oit_result) / max(exposure, 1.0e-20),
        vec3f(-65504.0),
        vec3f(65504.0)
      );
      trans_terms[term_idx] = vec2u(pack2x16float(trans_709.rg), pack2x16float(vec2f(trans_709.b, 1.0)));
    } else {
      trans_terms[term_idx] = vec2u(0u, 0u);
    }
  }`
      : ""
  }

  ${
    masks
      ? `
  let prior = textureLoad(opaque_mask, pixel, 0);
  let mixed_coverage = coverage * (1.0 - coverage);
  textureStore(final_mask, pixel, vec4f(${clouds ? "max(prior.r,max(mixed_coverage,clamp(1.0-dot(optical_t,vec3f(.333333)),0.0,1.0)*cloud_parameters.march.w))" : "max(prior.r,mixed_coverage)"}, prior.g, prior.ba));
  textureStore(final_transparency, pixel, vec4f(${clouds ? "max(mixed_coverage,clamp(1.0-dot(optical_t,vec3f(.333333)),0.0,1.0)*cloud_parameters.march.w)" : "mixed_coverage"}));
  `
      : ""
  }
  `
      : lightingTerms
        ? `trans_terms[id.y * size.x + id.x] = vec2u(0u, 0u);`
        : ""
  }
  ${
    clouds && masks && !oit
      ? `
  let prior = textureLoad(opaque_mask, pixel, 0);
  let coverage = clamp(1.0 - dot(optical_t, vec3f(.333333)), 0.0, 1.0) * cloud_parameters.march.w;
  textureStore(final_mask, pixel, vec4f(max(prior.r, coverage), prior.g, prior.ba));
  textureStore(final_transparency, pixel, vec4f(coverage));
`
      : ""
  }
  // Preserve solar chromaticity while keeping rgba16float output finite and inside FP16 range
  // (<= 65000, preserving dark-adapted highlights when preExposure is large; TAA clamps YCoCg in RGB).
  var out_rgb = select(vec3f(0.0), max(result, vec3f(0.0)), all(abs(result) <= vec3f(3.402823e38)));
  let peak_out = max(out_rgb.r, max(out_rgb.g, out_rgb.b));
  if (peak_out > 65000.0) {
    out_rgb *= 65000.0 / peak_out;
  }
  textureStore(output, pixel, vec4f(out_rgb, color.a));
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

/**
 * V2-W2 (W2-C, Scope 373): Sky-Only Hardware Early-Z RenderPass (`depthCompare: "equal"`, `z = 0.0`)
 * targeting `input.scene` in-place (`loadOp: "load"`, `depthReadOnly: true`).
 * Rejects 90-99.9% of opaque pixels in Hi-Z and eliminates the 16.6 MiB `Environment/FinalHDR` copy
 * whenever `!oit && !clouds && !fog && !lightShafts && (!physical || !aerialPerspective)`.
 */
export function environmentSkyOnlyWgsl(physical: boolean, fog = false, rgbExtinction = false): string {
  const useFog = physical && fog;
  const useRgbFog = useFog && rgbExtinction;
  return /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${OPTICAL_TRANSPORT_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_RESOLVE_CONTROLS_WGSL}
${physical ? ATMOSPHERE_RUNTIME_WGSL + atmosphereCelestialWgsl(true) : ""}
${useFog ? FOG_TYPES_AND_SAMPLING_WGSL : ""}
${useRgbFog ? FOG_RGB_CAMERA_WGSL : ""}

@group(0) @binding(0) var<uniform> camera: CommandEncoder;
@group(0) @binding(1) var<uniform> settings: EnvironmentResolveControls; // source, authored P, blur, timeSeconds
@group(0) @binding(2) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(3) var source_environment: texture_2d<f32>;
@group(0) @binding(4) var lut_sampler: sampler;
${
  physical
    ? `
@group(0) @binding(5) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(6) var transmittance: texture_2d<f32>;
@group(0) @binding(7) var sky_view: texture_2d<f32>;
`
    : ""
}
${
  useFog
    ? `
@group(0) @binding(8) var<uniform> fog_params: FogParameters;
@group(0) @binding(9) var fog_integrated: texture_3d<f32>;
@group(0) @binding(10) var fog_sky_irradiance: texture_2d<f32>;
${useRgbFog ? "@group(0) @binding(11) var fog_integrated_transmittance: texture_3d<f32>;" : ""}
`
    : ""
}

struct SkyVsOut {
  @builtin(position) pos: vec4f,
  @location(0) ndc: vec2f,
}

@vertex
fn vs_sky(@builtin(vertex_index) vid: u32) -> SkyVsOut {
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  return SkyVsOut(vec4f(x, y, 0.0, 1.0), vec2f(x, y));
}

@fragment
fn fs_sky(in: SkyVsOut) -> @location(0) vec4f {
  let origin = camera.transform[3].xyz;
  let near_point = camera.view_projection_matrix_inverse * vec4f(in.ndc, 1.0, 1.0);
  let direction = normalize(near_point.xyz / near_point.w - origin);
  let dir_dx = dpdx(direction);
  let dir_dy = dpdy(direction);
  let exposure = max(pre_exposure[0], 1e-6);
  var result = vec3f(0.0);

  if (settings.control.x == 2.0) {
    let roughness = clamp(settings.control.z, 0.0, 1.0);
    let lod = (1.0 - (1.0 - roughness) * (1.0 - roughness)) *
      f32(native_environment_max_mip(source_environment));
    let low = u32(floor(lod));
    let high = min(low + 1u, native_environment_max_mip(source_environment));
    let radiance = mix(
      sample_native_environment_atlas_mip(source_environment, lut_sampler, direction, low),
      sample_native_environment_atlas_mip(source_environment, lut_sampler, direction, high),
      fract(lod)
    );
    let authored = radiance;
    result = eengine_linear_rec709_to_rec2020(authored * settings.control.y * exposure);
  }
  ${
    physical
      ? `else if (settings.control.x == 1.0 &&
    (environment.diagnostic_mode == 0u || environment.diagnostic_mode == 1u)) {
    let safe_origin = vec3f(origin.x, max(origin.y, 0.0), origin.z);
    let position = atmosphere_world_to_planet_radius(safe_origin, environment.world_to_unit, environment.bottom_radius);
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
      (dot(sun_chord, sun_chord) < atmosphere_sun_chord_threshold(environment.sun_angular_radius) && environment.solar_disabled == 0u) ||
      (dot(moon_chord, moon_chord) < ATMOSPHERE_MOON_CHORD_THRESHOLD && environment.moon_intensity > 0.0);
    if (need_quad) {
      let neighbor_x = normalize(direction + dir_dx);
      let neighbor_y = normalize(direction + dir_dy);
      if (environment.solar_disabled == 0u) {
        disk = atmosphere_sun_coverage(direction, sun, environment.sun_angular_radius, neighbor_x, neighbor_y);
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
    var solar_aureole = vec3f(0.0);
    if (environment.solar_disabled == 0u && dot(direction, sun) > 0.96) {
      let sun_dir_irr = atmosphere_sun_direct_irradiance(origin, environment, transmittance, lut_sampler);
      solar_aureole = atmosphere_solar_aureole_radiance(
        direction,
        sun,
        sun_dir_irr,
        sky.transmittance,
        environment.mie_scattering.x
      );
    }
    let stars = atmosphere_starfield_radiance(direction, environment.star_intensity, sky.transmittance, settings.control.w);
    var sky_radiance = sky.luminance * environment.sky_luminance_scale + solar_aureole +
      (atmosphere_solar_luminance(environment.sun_irradiance,environment.sun_angular_radius) * disk + moon_disk) * sky.transmittance +
      stars;
    ${
      useFog
        ? `if (fog_is_enabled(fog_params)) {
      let uv = vec2f(in.ndc.x * 0.5 + 0.5, 0.5 - in.ndc.y * 0.5);
      let sky_h_dir = normalize(vec3f(direction.x, max(direction.y, 0.004), direction.z));
      let sky_h_rad = atmosphere_sky_radiance_lut(
        position,
        sky_h_dir,
        environment,
        transmittance,
        sky_view,
        lut_sampler
      ) * environment.sky_luminance_scale;
      let sky_fog_origin = vec3f(origin.x, max(origin.y, 0.0), origin.z);
      let sky_fog_dist = fog_params.height_range_and_flags.y;
      let fog_sky = ${useRgbFog ? "fog_evaluate_unified_horizon_lit_rgb" : "fog_evaluate_unified_horizon_lit"}(
        uv,
        sky_fog_origin,
        direction,
        0.0,
        sky_fog_dist,
        true,
        1.0,
        sky_h_rad,
        fog_params,
        environment,
        fog_integrated,${useRgbFog ? "fog_integrated_transmittance," : ""}
        transmittance,
        fog_sky_irradiance,
        lut_sampler
      );
      sky_radiance = fog_sky.inscattering + fog_sky.transmittance * sky_radiance;
    }`
        : ""
    }
    result = clamp(
      eengine_linear_rec709_to_rec2020_fp16_safe(sky_radiance) * exposure,
      vec3f(0.0),
      vec3f(65504.0)
    );
  }`
      : ""
  }

  var out_rgb = max(result, vec3f(0.0));
  let peak_out = max(out_rgb.r, max(out_rgb.g, out_rgb.b));
  if (peak_out > 65000.0) {
    out_rgb *= 65000.0 / peak_out;
  }
  return vec4f(out_rgb, 1.0);
}
`;
}

const ENV_FOG_FRAME_GRID_X = 16;
const ENV_FOG_FRAME_GRID_Y = 16;
const ENV_FOG_FRAME_BUFFER_BYTES = 32;

export const ENV_FOG_FRAME_STRUCT_WGSL = /* wgsl */ `
struct EnvFogFrameData {
  // x = 1.0 when analytic fast fog active, y = eff_start, z = base_exp1, w = 1.0 when fast_h1 valid
  flags_and_h1: vec4f,
  // x = sky_weight, yzw = reserved
  extra: vec4f,
}
`;

/**
 * Single-workgroup (16x16 = 256 lanes) precomputation of frame-uniform analytic height-fog lighting
 * and hardware-bilinear 16x16 direction-dependent inscatter + horizon tables (`rgba16float`).
 * Moves ALL atmosphere LUT lookups, solar/moon HG phase math, and ambient mixing out of the
 * 2M-pixel `Environment/Opaque Aerial` compute kernel.
 */
export function environmentFogFramePrecomputeWgsl(): string {
  return /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${ENV_FOG_FRAME_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> camera: CommandEncoder;
@group(0) @binding(1) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(2) var transmittance: texture_2d<f32>;
@group(0) @binding(3) var sky_view: texture_2d<f32>;
@group(0) @binding(4) var lut_sampler: sampler;
@group(0) @binding(5) var<uniform> fog_params: FogParameters;
@group(0) @binding(6) var fog_sky_irradiance: texture_2d<f32>;
@group(0) @binding(7) var<storage, read_write> fog_frame: EnvFogFrameData;
@group(0) @binding(8) var fog_inscatter_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var fog_horizon_out: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_pre_enabled: u32;
var<workgroup> wg_pre_origin: vec3f;
var<workgroup> wg_pre_cam_pos: vec3f;
var<workgroup> wg_pre_sun_dir: vec3f;
var<workgroup> wg_pre_sun_irr: vec3f;
var<workgroup> wg_pre_moon_dir: vec3f;
var<workgroup> wg_pre_moon_irr: vec3f;
var<workgroup> wg_pre_sky_irr_amb: vec3f;
var<workgroup> wg_pre_base_amb: vec3f;
var<workgroup> wg_pre_albedo: vec3f;
var<workgroup> wg_pre_emissive: vec3f;
var<workgroup> wg_pre_phase_params: vec4f;
var<workgroup> wg_pre_params: vec4f; // x = sky_weight, y = ms_enable, z = thick_fog, w = moon_on

@compute @workgroup_size(${ENV_FOG_FRAME_GRID_X}, ${ENV_FOG_FRAME_GRID_Y})
fn main(
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid == 0u) {
    let fog_active =
      fog_is_enabled(fog_params) &&
      !fog_is_froxel_enabled(fog_params) &&
      fog_params.height_range_and_flags.y > 0.0 &&
      fog_params.height_range_and_flags.y <= 500.0 &&
      (environment.diagnostic_mode == 0u || environment.diagnostic_mode == 5u);
    wg_pre_enabled = select(0u, 1u, fog_active);
    if (!fog_active) {
      fog_frame.flags_and_h1 = vec4f(0.0);
      fog_frame.extra = vec4f(0.0);
    } else {
      let origin_wg = camera.transform[3].xyz;
      let op_cam_pos = atmosphere_world_to_planet_radius(
        origin_wg,
        environment.world_to_unit,
        environment.bottom_radius
      );
      let sun_dir_wg = normalize(environment.sun_direction_world);
      let moon_dir_wg = normalize(environment.moon_direction_world);
      var s_irr = vec3f(0.0);
      var m_irr = vec3f(0.0);
      if ((fog_params.control_and_counts.x & FOG_FLAG_SOLAR_BIT) != 0u && environment.solar_disabled == 0u) {
        s_irr = atmosphere_sun_direct_irradiance(origin_wg, environment, transmittance, lut_sampler);
        if (environment.moon_intensity > 0.0) {
          m_irr = atmosphere_moon_direct_irradiance(origin_wg, environment, transmittance, lut_sampler);
        }
      }
      let sky_weight_wg = fog_params.lightning_flash_and_sky.w;
      let ms_enable_wg = smoothstep(0.05, 0.25, sky_weight_wg);
      var sun_self_t_wg = 1.0;
      if (ms_enable_wg > 0.0) {
        sun_self_t_wg = fog_sun_self_transmittance(origin_wg.y, sun_dir_wg.y, fog_params);
      }
      let thick_fog_wg = 1.0 - sun_self_t_wg;
      var sky_irr_amb = vec3f(0.0);
      if (sky_weight_wg > 0.0) {
        let r = atmosphere_clamp_radius(length(op_cam_pos), environment.bottom_radius, environment.top_radius);
        let up = op_cam_pos / max(length(op_cam_pos), 1e-6);
        let sun_cos = clamp(dot(up, sun_dir_wg), -1.0, 1.0);
        let irr_uv = vec2f(
          atmosphere_unit_coord(sun_cos * 0.5 + 0.5, 64.0),
          atmosphere_unit_coord(
            (r - environment.bottom_radius) / max(environment.top_radius - environment.bottom_radius, 1.0),
            16.0
          )
        );
        let sky_irr = textureSampleLevel(fog_sky_irradiance, lut_sampler, irr_uv, 0.0).rgb *
          ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
        sky_irr_amb = (sky_irr * FOG_INV_2PI + environment.night_airglow) * environment.sky_luminance_scale;
      }
      var ground_b = vec3f(0.0);
      if (ms_enable_wg > 0.0 && any(s_irr > vec3f(1e-7))) {
        ground_b = s_irr * environment.ground_albedo * (max(sun_dir_wg.y, 0.0) * FOG_INV_4PI * 0.55 * ms_enable_wg);
      }
      let sigma_t_wg = fog_params.primary_extinction_falloff.rgb;
      let albedo_wg = fog_params.primary_scattering_g.rgb / max(sigma_t_wg, vec3f(1e-7));
      let emissive_wg = fog_emissive_color(fog_params);
      let eff_g_wg = select(
        fog_params.primary_scattering_g.w,
        mix(0.24, fog_params.primary_scattering_g.w, sun_self_t_wg),
        ms_enable_wg > 0.0
      );
      let eff_exp_wg = select(
        fog_params.inscatter_exp_and_filter.x,
        fog_params.inscatter_exp_and_filter.x * sun_self_t_wg,
        ms_enable_wg > 0.0
      );
      let self_atten_wg = select(1.0, mix(0.22, 1.0, sun_self_t_wg), ms_enable_wg > 0.0);
      let ms_energy_wg = select(0.0, thick_fog_wg * 0.58 * ms_enable_wg, ms_enable_wg > 0.0 && thick_fog_wg > 1e-4);
      let eff_start_wg = max(fog_params.camera_forward_and_start.w, 0.0);
      let base_h1 = fog_params.height_range_and_flags.x;
      let falloff1 = fog_params.primary_extinction_falloff.w;
      let ha1 = max(origin_wg.y - base_h1, 0.0);
      let base_exp1 = exp(-min(falloff1 * ha1, 80.0));
      let fast_h1 = select(0.0, 1.0, origin_wg.y >= base_h1 && eff_start_wg <= 1e-5 && falloff1 > 1e-6);

      fog_frame.flags_and_h1 = vec4f(1.0, eff_start_wg, base_exp1, fast_h1);
      fog_frame.extra = vec4f(sky_weight_wg, 0.0, 0.0, 0.0);

      wg_pre_origin = origin_wg;
      wg_pre_cam_pos = op_cam_pos;
      wg_pre_sun_dir = sun_dir_wg;
      wg_pre_sun_irr = s_irr;
      wg_pre_moon_dir = moon_dir_wg;
      wg_pre_moon_irr = m_irr;
      wg_pre_sky_irr_amb = sky_irr_amb;
      wg_pre_base_amb = ground_b + fog_params.lightning_flash_and_sky.rgb * FOG_INV_4PI;
      wg_pre_albedo = albedo_wg;
      wg_pre_emissive = emissive_wg;
      wg_pre_phase_params = vec4f(eff_g_wg, eff_exp_wg, self_atten_wg, ms_energy_wg);
      wg_pre_params = vec4f(sky_weight_wg, ms_enable_wg, thick_fog_wg, select(0.0, 1.0, any(m_irr > vec3f(1e-7))));
    }
  }
  workgroupBarrier();
  if (wg_pre_enabled == 0u) {
    return;
  }
  let cell_uv = (vec2f(local_id.xy) + 0.5) / vec2f(${ENV_FOG_FRAME_GRID_X}.0, ${ENV_FOG_FRAME_GRID_Y}.0);
  let cell_ndc = cell_uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let cell_near = camera.view_projection_matrix_inverse * vec4f(cell_ndc, 1.0, 1.0);
  let cell_dir = normalize(cell_near.xyz / cell_near.w - wg_pre_origin);
  let op_h_dir = normalize(vec3f(cell_dir.x, max(cell_dir.y, 0.004), cell_dir.z));
  let h_rad = atmosphere_sky_radiance_lut(
    wg_pre_cam_pos,
    op_h_dir,
    environment,
    transmittance,
    sky_view,
    lut_sampler
  ) * environment.sky_luminance_scale;
  let sky_weight = wg_pre_params.x;
  let ms_enable = wg_pre_params.y;
  let thick_fog = wg_pre_params.z;
  var sky_amb = vec3f(0.0);
  if (sky_weight > 0.0) {
    if (h_rad.x >= 0.0 && ms_enable > 0.0) {
      let sky_h_amb = h_rad * (1.0 / 0.96);
      let h_mix = clamp(0.42 + 0.46 * thick_fog, 0.0, 0.88) * ms_enable;
      sky_amb = mix(wg_pre_sky_irr_amb, sky_h_amb, h_mix) * sky_weight;
    } else {
      sky_amb = wg_pre_sky_irr_amb * sky_weight;
    }
  }
  let pp = wg_pre_phase_params;
  var direct_light = vec3f(0.0);
  let sun_irr = wg_pre_sun_irr;
  if (any(sun_irr > vec3f(1e-7))) {
    let cos_theta = dot(cell_dir, wg_pre_sun_dir);
    let phase = fog_solar_phase(cos_theta, pp.x, pp.y, true);
    let inscatter_tint = fog_params.inscatter_color_and_max_opacity.rgb;
    var direct_ms = vec3f(0.0);
    if (pp.w > 0.0) {
      let ms_phase = mix(FOG_INV_4PI, fog_hg_phase(0.28, cos_theta), 0.35);
      direct_ms = sun_irr * mix(vec3f(1.0), inscatter_tint, 0.45) * (ms_phase * pp.w);
    }
    direct_light = sun_irr * inscatter_tint * (phase * pp.z) + direct_ms;
  }
  if (wg_pre_params.w > 0.5) {
    let moon_phase = fog_hg_phase(
      min(fog_params.primary_scattering_g.w, 0.45),
      dot(cell_dir, wg_pre_moon_dir)
    );
    direct_light += wg_pre_moon_irr * moon_phase;
  }
  let base_in_rad = clamp(
    (direct_light + sky_amb + wg_pre_base_amb) * wg_pre_albedo + wg_pre_emissive,
    vec3f(0.0),
    vec3f(65000.0)
  );
  let horiz_in_rad = clamp(
    (h_rad * (1.0 / 0.96) + direct_light * 0.15) * wg_pre_albedo + wg_pre_emissive,
    vec3f(0.0),
    vec3f(65000.0)
  );
  textureStore(fog_inscatter_out, vec2i(local_id.xy), vec4f(base_in_rad, select(0.0, 1.0, h_rad.x >= 0.0)));
  textureStore(fog_horizon_out, vec2i(local_id.xy), vec4f(horiz_in_rad, 0.0));
}
`;
}

/**
 * Ultra-lean (~24–34 VGPR) opaque+OIT physical aerial perspective pass paired with `Environment/Sky-Only Early-Z`.
 * Eliminates the ~100-VGPR sky/sun/moon/aureole/starfield register-spill cliff on 95%+ opaque indoor/outdoor views
 * (including OIT + temporal masks, using hardware `dst-alpha * sky + dst.rgb` blending on sky pixels).
 */
export function environmentOpaqueAerialWgsl(
  oit = false,
  masks = false,
  fog = false,
  rgbExtinction = false,
  analyticFastFog = false
): string {
  const useRgbFog = fog && rgbExtinction;
  const useAnalyticOnly = fog && analyticFastFog && !useRgbFog;
  return /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${OPTICAL_TRANSPORT_WGSL}
${ATMOSPHERE_RUNTIME_WGSL}
${fog ? FOG_TYPES_AND_SAMPLING_WGSL : ""}
${useRgbFog ? FOG_RGB_CAMERA_WGSL : ""}
${useAnalyticOnly ? ENV_FOG_FRAME_STRUCT_WGSL : ""}

@group(0) @binding(0) var scene_color: texture_2d<f32>;
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> camera: CommandEncoder;
@group(0) @binding(3) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(4) var output: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(6) var transmittance: texture_2d<f32>;
@group(0) @binding(7) var aerial_perspective: texture_3d<f32>;
@group(0) @binding(8) var lut_sampler: sampler;
${
  useAnalyticOnly
    ? `
@group(0) @binding(34) var<uniform> fog_params: FogParameters;
@group(0) @binding(38) var<storage, read> fog_frame: EnvFogFrameData;
@group(0) @binding(39) var fog_inscatter_tex: texture_2d<f32>;
@group(0) @binding(40) var fog_horizon_tex: texture_2d<f32>;
`
    : fog
      ? `
@group(0) @binding(9) var sky_view: texture_2d<f32>;
@group(0) @binding(34) var<uniform> fog_params: FogParameters;
@group(0) @binding(35) var fog_integrated: texture_3d<f32>;
@group(0) @binding(36) var fog_sky_irradiance: texture_2d<f32>;
${useRgbFog ? "@group(0) @binding(37) var fog_integrated_transmittance: texture_3d<f32>;" : ""}
`
      : ""
}
${
  oit
    ? `
@group(0) @binding(12) var oit_accum: texture_2d<f32>;
@group(0) @binding(13) var oit_reveal: texture_2d<f32>;
${NATIVE_LAYERED_OIT_WGSL}
@group(0) @binding(17) var oit_near: texture_2d<f32>;
@group(0) @binding(18) var<storage, read> oit_layers: array<u32>;
${NATIVE_OIT_ARENA_WGSL}
${NATIVE_OIT_EXACT_RESOLVE_WGSL}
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

${
  fog && !useAnalyticOnly
    ? `
var<workgroup> wg_fog_h_rad: vec3f;
var<workgroup> wg_fog_sun_irr: vec3f;
var<workgroup> wg_fog_moon_irr: vec3f;
var<workgroup> wg_fog_ambient_base: vec3f;
var<workgroup> wg_fog_sun_dir: vec3f;
var<workgroup> wg_fog_albedo: vec3f;
var<workgroup> wg_fog_emissive: vec3f;
var<workgroup> wg_fog_phase_params: vec4f;
`
    : ""
}

@compute @workgroup_size(16, 16)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let size = textureDimensions(scene_color);
  ${
    fog && !useAnalyticOnly
      ? `let tile_fast_fog =
    fog_is_enabled(fog_params) &&
    !fog_is_froxel_enabled(fog_params) &&
    fog_params.height_range_and_flags.y > 0.0 &&
    fog_params.height_range_and_flags.y <= 500.0 &&
    (environment.diagnostic_mode == 0u || environment.diagnostic_mode == 5u);
  if (tile_fast_fog) {
    if (lid == 0u) {
      let origin_wg = camera.transform[3].xyz;
      let tile_px = min(wg_id.xy * 16u + vec2u(8u), max(size, vec2u(1u)) - vec2u(1u));
      let tile_uv = (vec2f(tile_px) + 0.5) / vec2f(max(size, vec2u(1u)));
      let tile_ndc = tile_uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
      let tile_near = camera.view_projection_matrix_inverse * vec4f(tile_ndc, 1.0, 1.0);
      let tile_dir = normalize(tile_near.xyz / tile_near.w - origin_wg);
      let op_cam_pos = atmosphere_world_to_planet_radius(origin_wg, environment.world_to_unit, environment.bottom_radius);
      let op_h_dir = normalize(vec3f(tile_dir.x, max(tile_dir.y, 0.004), tile_dir.z));
      let h_rad_wg = atmosphere_sky_radiance_lut(
        op_cam_pos,
        op_h_dir,
        environment,
        transmittance,
        sky_view,
        lut_sampler
      ) * environment.sky_luminance_scale;
      wg_fog_h_rad = h_rad_wg;
      let sun_dir_wg = normalize(environment.sun_direction_world);
      wg_fog_sun_dir = sun_dir_wg;
      var s_irr = vec3f(0.0);
      var m_irr = vec3f(0.0);
      if ((fog_params.control_and_counts.x & FOG_FLAG_SOLAR_BIT) != 0u && environment.solar_disabled == 0u) {
        s_irr = atmosphere_sun_direct_irradiance(origin_wg, environment, transmittance, lut_sampler);
        if (environment.moon_intensity > 0.0) {
          m_irr = atmosphere_moon_direct_irradiance(origin_wg, environment, transmittance, lut_sampler);
        }
      }
      wg_fog_sun_irr = s_irr;
      wg_fog_moon_irr = m_irr;
      let sky_weight_wg = fog_params.lightning_flash_and_sky.w;
      let ms_enable_wg = select(0.0, smoothstep(0.05, 0.25, sky_weight_wg), h_rad_wg.x >= 0.0);
      var sun_self_t_wg = 1.0;
      if (ms_enable_wg > 0.0) {
        sun_self_t_wg = fog_sun_self_transmittance(origin_wg.y, sun_dir_wg.y, fog_params);
      }
      let thick_fog_wg = 1.0 - sun_self_t_wg;
      var sky_amb = vec3f(0.0);
      if (sky_weight_wg > 0.0) {
        let r = atmosphere_clamp_radius(length(op_cam_pos), environment.bottom_radius, environment.top_radius);
        let up = op_cam_pos / max(length(op_cam_pos), 1e-6);
        let sun_cos = clamp(dot(up, sun_dir_wg), -1.0, 1.0);
        let irr_uv = vec2f(
          atmosphere_unit_coord(sun_cos * 0.5 + 0.5, 64.0),
          atmosphere_unit_coord((r - environment.bottom_radius) / max(environment.top_radius - environment.bottom_radius, 1.0), 16.0)
        );
        let sky_irr = textureSampleLevel(fog_sky_irradiance, lut_sampler, irr_uv, 0.0).rgb *
          ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
        let sky_irr_amb = (sky_irr * FOG_INV_2PI + environment.night_airglow) * environment.sky_luminance_scale;
        if (h_rad_wg.x >= 0.0 && ms_enable_wg > 0.0) {
          let sky_h_amb = h_rad_wg * (1.0 / 0.96);
          let h_mix = clamp(0.42 + 0.46 * thick_fog_wg, 0.0, 0.88) * ms_enable_wg;
          sky_amb = mix(sky_irr_amb, sky_h_amb, h_mix) * sky_weight_wg;
        } else {
          sky_amb = sky_irr_amb * sky_weight_wg;
        }
      }
      var ground_b = vec3f(0.0);
      if (ms_enable_wg > 0.0 && any(s_irr > vec3f(1e-7))) {
        ground_b = s_irr * environment.ground_albedo * (max(sun_dir_wg.y, 0.0) * FOG_INV_4PI * 0.55 * ms_enable_wg);
      }
      wg_fog_ambient_base = sky_amb + ground_b + fog_params.lightning_flash_and_sky.rgb * FOG_INV_4PI;
      let sigma_t_wg = fog_params.primary_extinction_falloff.rgb;
      wg_fog_albedo = fog_params.primary_scattering_g.rgb / max(sigma_t_wg, vec3f(1e-7));
      wg_fog_emissive = fog_emissive_color(fog_params);
      let eff_g_wg = select(fog_params.primary_scattering_g.w, mix(0.24, fog_params.primary_scattering_g.w, sun_self_t_wg), ms_enable_wg > 0.0);
      let eff_exp_wg = select(fog_params.inscatter_exp_and_filter.x, fog_params.inscatter_exp_and_filter.x * sun_self_t_wg, ms_enable_wg > 0.0);
      let self_atten_wg = select(1.0, mix(0.22, 1.0, sun_self_t_wg), ms_enable_wg > 0.0);
      let ms_energy_wg = select(0.0, thick_fog_wg * 0.58 * ms_enable_wg, ms_enable_wg > 0.0 && thick_fog_wg > 1e-4);
      wg_fog_phase_params = vec4f(eff_g_wg, eff_exp_wg, self_atten_wg, ms_energy_wg);
    }
    workgroupBarrier();
  }`
      : ""
  }
  if (any(id.xy >= size)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let z = textureLoad(depth, pixel, 0);
  if (z == 0.0) {
    ${
      oit
        ? `
    let reveal = clamp(textureLoad(oit_reveal, pixel, 0).r, 0.0, 1.0);
    let coverage = 1.0 - reveal;
    let oitPixels = size.x * size.y;
    let oitPixel = id.y * size.x + id.x;
    var oitHasRecord = false;
    if (arrayLength(&oit_layers) >= native_oit_records(oitPixels)) {
      oitHasRecord = oit_layers[native_oit_header(oitPixels)] != 0u && oit_layers[native_oit_header(oitPixels) + 4u + oitPixel] != 0u;
    }
    var oit_add = vec3f(0.0);
    var oit_trans = 1.0;
    if (reveal < 1.0 || oitHasRecord) {
      let exact = native_oit_exact(oitPixels, oitPixel);
      if (exact.valid) {
        oit_add = exact.color;
        oit_trans = exact.transmission;
      } else {
        let accumulation = textureLoad(oit_accum, pixel, 0);
        let offset = oitPixel * NATIVE_OIT_LAYERS;
        var transmission = 1.0;
        for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
          let layer = oit_layers[offset + i];
          if (layer != 0xffffffffu) {
            transmission *= native_oit_transmission(layer);
          }
        }
        let raw_near = textureLoad(oit_near, pixel, 0);
        let near = select(vec4f(0.0), clamp(raw_near, vec4f(0.0), vec4f(65000.0)), all(abs(raw_near) <= vec4f(3.402823e38)));
        let safe_accum = select(vec4f(0.0), clamp(accumulation, vec4f(0.0), vec4f(65000.0)), all(abs(accumulation) <= vec4f(3.402823e38)));
        let tail_coverage = select(0.0, max(0.0, transmission - reveal), safe_accum.a > 0.0);
        var contribution = near.rgb;
        if (safe_accum.a > 0.0) {
          contribution += tail_coverage * safe_accum.rgb / safe_accum.a;
        }
        let weight_sum = near.a + tail_coverage;
        oit_trans = reveal;
        if (weight_sum > 0.0) {
          oit_add = coverage * contribution / weight_sum;
        }
      }
    }
    var safe_add = select(vec3f(0.0), max(oit_add, vec3f(0.0)), all(abs(oit_add) <= vec3f(3.402823e38)));
    let peak_add = max(safe_add.r, max(safe_add.g, safe_add.b));
    if (peak_add > 65000.0) {
      safe_add *= 65000.0 / peak_add;
    }
    textureStore(output, pixel, vec4f(safe_add, clamp(oit_trans, 0.0, 1.0)));
    ${
      masks
        ? `
    let prior = textureLoad(opaque_mask, pixel, 0);
    let mixed_coverage = coverage * (1.0 - coverage);
    textureStore(final_mask, pixel, vec4f(max(prior.r, mixed_coverage), prior.g, prior.ba));
    textureStore(final_transparency, pixel, vec4f(mixed_coverage));`
        : ""
    }`
        : masks
          ? `
    let prior = textureLoad(opaque_mask, pixel, 0);
    textureStore(final_mask, pixel, prior);
    textureStore(final_transparency, pixel, vec4f(0.0));`
          : ""
    }
    return;
  }
  let color = textureLoad(scene_color, pixel, 0);
  var result = color.rgb;
  if (environment.diagnostic_mode == 0u || environment.diagnostic_mode == 5u) {
    let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
    let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
    let origin = camera.transform[3].xyz;
    let point = camera.view_projection_matrix_inverse * vec4f(ndc, z, 1.0);
    let end_world = point.xyz / point.w;
    let delta_world = end_world - origin;
    let opaque_ray_dist = length(delta_world);
    var seg_inscatter = vec3f(0.0);
    var seg_trans = vec3f(1.0);
    ${
      useAnalyticOnly
        ? `if (fog_frame.flags_and_h1.x > 0.5) {
      let eff_start = fog_frame.flags_and_h1.y;
      let t_end = min(opaque_ray_dist, fog_params.height_range_and_flags.y);
      let sigma_t = fog_params.primary_extinction_falloff.rgb;
      if (t_end > eff_start + 1e-4 && any(sigma_t > vec3f(1e-8))) {
        let dir_y = delta_world.y / max(opaque_ray_dist, 1e-6);
        var total_path = 0.0;
        if (fog_frame.flags_and_h1.w > 0.5 && end_world.y >= fog_params.height_range_and_flags.x) {
          let k1 = fog_params.primary_extinction_falloff.w * dir_y;
          let x1 = k1 * t_end;
          let base_exp1 = fog_frame.flags_and_h1.z;
          if (abs(x1) < 1e-3) {
            total_path = base_exp1 * t_end * (1.0 - 0.5 * x1 + (x1 * x1) * 0.16666667);
          } else {
            total_path = base_exp1 * (1.0 - exp(-clamp(x1, -80.0, 80.0))) / k1;
          }
          total_path = max(total_path, 0.0);
        } else {
          total_path = fog_exponential_layer_integral(
            origin.y, dir_y, eff_start, t_end,
            fog_params.height_range_and_flags.x, fog_params.primary_extinction_falloff.w
          );
        }
        let density2 = fog_params.second_layer_and_noise.x;
        if (density2 > 1e-6) {
          total_path += density2 * fog_exponential_layer_integral(
            origin.y, dir_y, eff_start, t_end,
            fog_params.height_range_and_flags.z, fog_params.height_range_and_flags.w
          );
        }
        if (total_path > 1e-6) {
          let tau = min(sigma_t * total_path, vec3f(60.0));
          let trans_raw = exp(-tau);
          let base_s = textureSampleLevel(fog_inscatter_tex, lut_sampler, uv, 0.0);
          var in_rad = base_s.rgb;
          let sky_weight = fog_frame.extra.x;
          if (base_s.a > 0.5 && sky_weight > 0.0) {
            let far_opacity = clamp(1.0 - dot(trans_raw, vec3f(0.33333334)), 0.0, 1.0);
            let dist_ramp = smoothstep(eff_start, eff_start + 1600.0, t_end);
            let optical_ramp = smoothstep(0.15, 0.78, far_opacity) * smoothstep(eff_start, eff_start + 450.0, t_end);
            let horizon_blend = max(dist_ramp, optical_ramp) * clamp(sky_weight, 0.0, 1.0);
            if (horizon_blend > 1e-4) {
              let horiz_rad = textureSampleLevel(fog_horizon_tex, lut_sampler, uv, 0.0).rgb;
              in_rad = mix(in_rad, horiz_rad, horizon_blend);
            }
          }
          let insc_raw = max(in_rad * (vec3f(1.0) - trans_raw), vec3f(0.0));
          let fog_opt = fog_apply_max_opacity(FogOpticalResult(insc_raw, clamp(trans_raw, vec3f(0.0), vec3f(1.0))), fog_params);
          seg_inscatter = fog_opt.inscattering;
          seg_trans = fog_opt.transmittance;
        }
      }
    }`
        : fog
          ? `if (tile_fast_fog) {
      let direction = delta_world / max(opaque_ray_dist, 1e-6);
      let eff_start = max(fog_params.camera_forward_and_start.w, 0.0);
      let t_end = min(opaque_ray_dist, fog_params.height_range_and_flags.y);
      let sigma_t = fog_params.primary_extinction_falloff.rgb;
      if (t_end > eff_start + 1e-4 && any(sigma_t > vec3f(1e-8))) {
        var total_path = fog_exponential_layer_integral(
          origin.y, direction.y, eff_start, t_end,
          fog_params.height_range_and_flags.x, fog_params.primary_extinction_falloff.w
        );
        let density2 = fog_params.second_layer_and_noise.x;
        if (density2 > 1e-6) {
          total_path += density2 * fog_exponential_layer_integral(
            origin.y, direction.y, eff_start, t_end,
            fog_params.height_range_and_flags.z, fog_params.height_range_and_flags.w
          );
        }
        if (total_path > 1e-6) {
          let trans_raw = exp(-min(sigma_t * total_path, vec3f(60.0)));
          let pp = wg_fog_phase_params;
          var direct_light = vec3f(0.0);
          let sun_irr = wg_fog_sun_irr;
          if (any(sun_irr > vec3f(1e-7))) {
            let cos_theta = dot(direction, wg_fog_sun_dir);
            let phase = fog_solar_phase(cos_theta, pp.x, pp.y, true);
            let inscatter_tint = fog_params.inscatter_color_and_max_opacity.rgb;
            var direct_ms = vec3f(0.0);
            if (pp.w > 0.0) {
              let ms_phase = mix(FOG_INV_4PI, fog_hg_phase(0.28, cos_theta), 0.35);
              direct_ms = sun_irr * mix(vec3f(1.0), inscatter_tint, 0.45) * (ms_phase * pp.w);
            }
            direct_light = sun_irr * inscatter_tint * (phase * pp.z) + direct_ms;
          }
          let moon_irr = wg_fog_moon_irr;
          if (any(moon_irr > vec3f(1e-7))) {
            let moon_dir = normalize(environment.moon_direction_world);
            let moon_phase = fog_hg_phase(min(fog_params.primary_scattering_g.w, 0.45), dot(direction, moon_dir));
            direct_light += moon_irr * moon_phase;
          }
          var in_light = direct_light + wg_fog_ambient_base;
          let sky_weight = fog_params.lightning_flash_and_sky.w;
          let h_rad = wg_fog_h_rad;
          if (h_rad.x >= 0.0 && sky_weight > 0.0) {
            let far_opacity = clamp(1.0 - dot(trans_raw, vec3f(0.33333334)), 0.0, 1.0);
            let dist_ramp = smoothstep(eff_start, eff_start + 1600.0, t_end);
            let optical_ramp = smoothstep(0.15, 0.78, far_opacity) * smoothstep(eff_start, eff_start + 450.0, t_end);
            let horizon_blend = max(dist_ramp, optical_ramp) * clamp(sky_weight, 0.0, 1.0);
            let target_horizon = h_rad * (1.0 / 0.96) + direct_light * 0.15;
            in_light = mix(in_light, target_horizon, horizon_blend);
          }
          let insc_raw = max((in_light * wg_fog_albedo + wg_fog_emissive) * (vec3f(1.0) - trans_raw), vec3f(0.0));
          let fog_opt = fog_apply_max_opacity(FogOpticalResult(insc_raw, clamp(trans_raw, vec3f(0.0), vec3f(1.0))), fog_params);
          seg_inscatter = fog_opt.inscattering;
          seg_trans = fog_opt.transmittance;
        }
      }
    } else if (fog_is_enabled(fog_params)) {
      let linear_depth = max(-(camera.view_matrix * vec4f(end_world, 1.0)).z, 0.0);
      let direction = delta_world / max(opaque_ray_dist, 1e-6);
      let op_raw_max = fog_params.height_range_and_flags.y;
      let op_far_start = select(0.0, fog_froxel_far_ray_distance(direction, fog_params), fog_is_froxel_enabled(fog_params));
      let op_far_end = select(min(opaque_ray_dist, op_raw_max), opaque_ray_dist, op_raw_max <= 0.0);
      var op_h_rad = vec3f(-1.0);
      if (op_far_end > op_far_start + 1e-3) {
        let op_cam_pos = atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius);
        let op_h_dir = normalize(vec3f(direction.x, max(direction.y, 0.004), direction.z));
        op_h_rad = atmosphere_sky_radiance_lut(
          op_cam_pos,
          op_h_dir,
          environment,
          transmittance,
          sky_view,
          lut_sampler
        ) * environment.sky_luminance_scale;
      }
      let fog_opt = ${useRgbFog ? "fog_evaluate_unified_horizon_lit_rgb" : "fog_evaluate_unified_horizon_lit"}(
        uv,
        origin,
        direction,
        linear_depth,
        opaque_ray_dist,
        false,
        1.0,
        op_h_rad,
        fog_params,
        environment,
        fog_integrated,${useRgbFog ? "fog_integrated_transmittance," : ""}
        transmittance,
        fog_sky_irradiance,
        lut_sampler
      );
      seg_inscatter = fog_opt.inscattering;
      seg_trans = fog_opt.transmittance;
    }`
          : ""
    }
    if (environment.aerial_disabled == 0u && opaque_ray_dist * environment.world_to_unit > environment.aerial_start_distance_km) {
      let linear_depth_ap = max(-(camera.view_matrix * vec4f(end_world, 1.0)).z, 0.0);
      let cos_view_ap = max(linear_depth_ap / max(opaque_ray_dist, 1e-4), 0.1);
      let aerial_start_km = environment.aerial_start_distance_km / cos_view_ap;
      if (opaque_ray_dist * environment.world_to_unit > aerial_start_km) {
        let transport = atmosphere_aerial_lookup_offset(
          uv,
          atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius),
          atmosphere_world_to_planet_radius(end_world, environment.world_to_unit, environment.bottom_radius),
          aerial_start_km,
          environment,
          transmittance,
          aerial_perspective,
          lut_sampler
        );
        seg_inscatter += seg_trans * transport.inscattering * environment.sky_luminance_scale;
        seg_trans *= transport.transmittance;
      }
    }
    let exposure = max(pre_exposure[0], 1e-6);
    result = eengine_apply_optical_transport(color.rgb, seg_inscatter * exposure, seg_trans);
  }
  ${
    oit
      ? `
  let reveal = clamp(textureLoad(oit_reveal, pixel, 0).r, 0.0, 1.0);
  let coverage = 1.0 - reveal;
  let oitPixels = size.x * size.y;
  let oitPixel = id.y * size.x + id.x;
  var oitHasRecord = false;
  if (arrayLength(&oit_layers) >= native_oit_records(oitPixels)) {
    oitHasRecord = oit_layers[native_oit_header(oitPixels)] != 0u && oit_layers[native_oit_header(oitPixels) + 4u + oitPixel] != 0u;
  }
  if (reveal < 1.0 || oitHasRecord) {
    let exact = native_oit_exact(oitPixels, oitPixel);
    if (exact.valid) {
      result = exact.color + exact.transmission * result;
    } else {
      let accumulation = textureLoad(oit_accum, pixel, 0);
      let offset = oitPixel * NATIVE_OIT_LAYERS;
      var transmission = 1.0;
      for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
        let layer = oit_layers[offset + i];
        if (layer != 0xffffffffu) {
          transmission *= native_oit_transmission(layer);
        }
      }
      let raw_near = textureLoad(oit_near, pixel, 0);
      let near = select(vec4f(0.0), clamp(raw_near, vec4f(0.0), vec4f(65000.0)), all(abs(raw_near) <= vec4f(3.402823e38)));
      let safe_accum = select(vec4f(0.0), clamp(accumulation, vec4f(0.0), vec4f(65000.0)), all(abs(accumulation) <= vec4f(3.402823e38)));
      let tail_coverage = select(0.0, max(0.0, transmission - reveal), safe_accum.a > 0.0);
      var contribution = near.rgb;
      if (safe_accum.a > 0.0) {
        contribution += tail_coverage * safe_accum.rgb / safe_accum.a;
      }
      let weight_sum = near.a + tail_coverage;
      result = reveal * result;
      if (weight_sum > 0.0) {
        result += coverage * contribution / weight_sum;
      }
    }
  }
  ${
    masks
      ? `
  let prior = textureLoad(opaque_mask, pixel, 0);
  let mixed_coverage = coverage * (1.0 - coverage);
  textureStore(final_mask, pixel, vec4f(max(prior.r, mixed_coverage), prior.g, prior.ba));
  textureStore(final_transparency, pixel, vec4f(mixed_coverage));`
      : ""
  }`
      : masks
        ? `
  let prior = textureLoad(opaque_mask, pixel, 0);
  textureStore(final_mask, pixel, prior);
  textureStore(final_transparency, pixel, vec4f(0.0));`
        : ""
  }
  var out_rgb = select(vec3f(0.0), max(result, vec3f(0.0)), all(abs(result) <= vec3f(3.402823e38)));
  let peak_out = max(out_rgb.r, max(out_rgb.g, out_rgb.b));
  if (peak_out > 65000.0) {
    out_rgb *= 65000.0 / peak_out;
  }
  textureStore(output, pixel, vec4f(out_rgb, color.a));
}
`;
}

/**
 * Single-RenderPass Hardware-Blend In-Place Opaque Aerial Perspective + Height Fog
 * (`depthCompare: "less"`, `z = 0.0`, `depthReadOnly: true`, targeting `NativeSurface/HDR` directly).
 * Eliminates the 16.6 MiB `Environment/FinalHDR` allocation and 33.2 MiB compute copy by blending
 * `src_add + dst * trans` in hardware ROPs right before `Sky-Only Early-Z` in the same RenderPass.
 */
export function environmentOpaqueAerialInPlaceWgsl(
  fog = false,
  analyticFastFog = false,
  dualSource = false
): string {
  const useAnalyticOnly = fog && analyticFastFog;
  return /* wgsl */ `${dualSource ? "enable dual_source_blending;\n" : ""}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${OPTICAL_TRANSPORT_WGSL}
${ATMOSPHERE_RUNTIME_WGSL}
${fog ? FOG_TYPES_AND_SAMPLING_WGSL : ""}
${useAnalyticOnly ? ENV_FOG_FRAME_STRUCT_WGSL : ""}

@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var<uniform> camera: CommandEncoder;
@group(0) @binding(2) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(3) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(4) var transmittance: texture_2d<f32>;
@group(0) @binding(5) var aerial_perspective: texture_3d<f32>;
@group(0) @binding(6) var lut_sampler: sampler;
${
  useAnalyticOnly
    ? `
@group(0) @binding(7) var<uniform> fog_params: FogParameters;
@group(0) @binding(8) var<storage, read> fog_frame: EnvFogFrameData;
@group(0) @binding(9) var fog_inscatter_tex: texture_2d<f32>;
@group(0) @binding(10) var fog_horizon_tex: texture_2d<f32>;
`
    : fog
      ? `
@group(0) @binding(7) var<uniform> fog_params: FogParameters;
@group(0) @binding(8) var sky_view: texture_2d<f32>;
@group(0) @binding(9) var fog_integrated: texture_3d<f32>;
@group(0) @binding(10) var fog_sky_irradiance: texture_2d<f32>;
`
      : ""
}

struct AerialInPlaceVsOut {
  @builtin(position) pos: vec4f,
  @location(0) ndc: vec2f,
}

@vertex
fn vs_aerial(@builtin(vertex_index) vid: u32) -> AerialInPlaceVsOut {
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  return AerialInPlaceVsOut(vec4f(x, y, 0.0, 1.0), vec2f(x, y));
}

${
  dualSource
    ? `struct AerialBlendOut {
  @location(0) @blend_src(0) add_rad: vec4f,
  @location(0) @blend_src(1) mul_trans: vec4f,
}
@fragment
fn fs_aerial(in: AerialInPlaceVsOut) -> AerialBlendOut {`
    : `@fragment
fn fs_aerial(in: AerialInPlaceVsOut) -> @location(0) vec4f {`
}
  if (environment.diagnostic_mode != 0u && environment.diagnostic_mode != 5u) {
    discard;
  }
  let pixel = vec2i(in.pos.xy);
  let z = textureLoad(depth, pixel, 0);
  if (z <= 0.0) {
    discard;
  }
  let size = textureDimensions(depth);
  let uv = (vec2f(pixel) + 0.5) / vec2f(max(size, vec2u(1u)));
  let origin = camera.transform[3].xyz;
  let point = camera.view_projection_matrix_inverse * vec4f(in.ndc, z, 1.0);
  let end_world = point.xyz / point.w;
  let delta_world = end_world - origin;
  let opaque_ray_dist = length(delta_world);
  var seg_inscatter = vec3f(0.0);
  var seg_trans = vec3f(1.0);
  ${
    useAnalyticOnly
      ? `if (fog_frame.flags_and_h1.x > 0.5) {
    let eff_start = fog_frame.flags_and_h1.y;
    let t_end = min(opaque_ray_dist, fog_params.height_range_and_flags.y);
    let sigma_t = fog_params.primary_extinction_falloff.rgb;
    if (t_end > eff_start + 1e-4 && any(sigma_t > vec3f(1e-8))) {
      let dir_y = delta_world.y / max(opaque_ray_dist, 1e-6);
      var total_path = 0.0;
      if (fog_frame.flags_and_h1.w > 0.5 && end_world.y >= fog_params.height_range_and_flags.x) {
        let k1 = fog_params.primary_extinction_falloff.w * dir_y;
        let x1 = k1 * t_end;
        let base_exp1 = fog_frame.flags_and_h1.z;
        if (abs(x1) < 1e-3) {
          total_path = base_exp1 * t_end * (1.0 - 0.5 * x1 + (x1 * x1) * 0.16666667);
        } else {
          total_path = base_exp1 * (1.0 - exp(-clamp(x1, -80.0, 80.0))) / k1;
        }
        total_path = max(total_path, 0.0);
      } else {
        total_path = fog_exponential_layer_integral(
          origin.y, dir_y, eff_start, t_end,
          fog_params.height_range_and_flags.x, fog_params.primary_extinction_falloff.w
        );
      }
      let density2 = fog_params.second_layer_and_noise.x;
      if (density2 > 1e-6) {
        total_path += density2 * fog_exponential_layer_integral(
          origin.y, dir_y, eff_start, t_end,
          fog_params.height_range_and_flags.z, fog_params.height_range_and_flags.w
        );
      }
      if (total_path > 1e-6) {
        let tau = min(sigma_t * total_path, vec3f(60.0));
        let trans_raw = exp(-tau);
        let base_s = textureSampleLevel(fog_inscatter_tex, lut_sampler, uv, 0.0);
        var in_rad = base_s.rgb;
        let sky_weight = fog_frame.extra.x;
        if (base_s.a > 0.5 && sky_weight > 0.0 && (t_end > eff_start + 32.0 || dot(trans_raw, vec3f(0.33333334)) < 0.85)) {
          let far_opacity = clamp(1.0 - dot(trans_raw, vec3f(0.33333334)), 0.0, 1.0);
          let dist_ramp = smoothstep(eff_start, eff_start + 1600.0, t_end);
          let optical_ramp = smoothstep(0.15, 0.78, far_opacity) * smoothstep(eff_start, eff_start + 450.0, t_end);
          let horizon_blend = max(dist_ramp, optical_ramp) * clamp(sky_weight, 0.0, 1.0);
          if (horizon_blend > 1e-4) {
            let horiz_rad = textureSampleLevel(fog_horizon_tex, lut_sampler, uv, 0.0).rgb;
            in_rad = mix(in_rad, horiz_rad, horizon_blend);
          }
        }
        let insc_raw = max(in_rad * (vec3f(1.0) - trans_raw), vec3f(0.0));
        let fog_opt = fog_apply_max_opacity(FogOpticalResult(insc_raw, clamp(trans_raw, vec3f(0.0), vec3f(1.0))), fog_params);
        seg_inscatter = fog_opt.inscattering;
        seg_trans = fog_opt.transmittance;
      }
    }
  }`
      : fog
        ? `if (fog_is_enabled(fog_params)) {
    let linear_depth = max(-(camera.view_matrix * vec4f(end_world, 1.0)).z, 0.0);
    let direction = delta_world / max(opaque_ray_dist, 1e-6);
    let op_raw_max = fog_params.height_range_and_flags.y;
    let op_far_start = select(0.0, fog_froxel_far_ray_distance(direction, fog_params), fog_is_froxel_enabled(fog_params));
    let op_far_end = select(min(opaque_ray_dist, op_raw_max), opaque_ray_dist, op_raw_max <= 0.0);
    var op_h_rad = vec3f(-1.0);
    if (op_far_end > op_far_start + 1e-3) {
      let op_cam_pos = atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius);
      let op_h_dir = normalize(vec3f(direction.x, max(direction.y, 0.004), direction.z));
      op_h_rad = atmosphere_sky_radiance_lut(
        op_cam_pos,
        op_h_dir,
        environment,
        transmittance,
        sky_view,
        lut_sampler
      ) * environment.sky_luminance_scale;
    }
    let fog_opt = fog_evaluate_unified_horizon_lit(
      uv,
      origin,
      direction,
      linear_depth,
      opaque_ray_dist,
      false,
      1.0,
      op_h_rad,
      fog_params,
      environment,
      fog_integrated,
      transmittance,
      fog_sky_irradiance,
      lut_sampler
    );
    seg_inscatter = fog_opt.inscattering;
    seg_trans = fog_opt.transmittance;
  }`
        : ""
  }
  if (environment.aerial_disabled == 0u && opaque_ray_dist * environment.world_to_unit > environment.aerial_start_distance_km) {
    let linear_depth_ap = max(-(camera.view_matrix * vec4f(end_world, 1.0)).z, 0.0);
    let cos_view_ap = max(linear_depth_ap / max(opaque_ray_dist, 1e-4), 0.1);
    let aerial_start_km = environment.aerial_start_distance_km / cos_view_ap;
    if (opaque_ray_dist * environment.world_to_unit > aerial_start_km) {
      let transport = atmosphere_aerial_lookup_offset(
        uv,
        atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius),
        atmosphere_world_to_planet_radius(end_world, environment.world_to_unit, environment.bottom_radius),
        aerial_start_km,
        environment,
        transmittance,
        aerial_perspective,
        lut_sampler
      );
      seg_inscatter += seg_trans * transport.inscattering * environment.sky_luminance_scale;
      seg_trans *= transport.transmittance;
    }
  }
  if (all(seg_trans >= vec3f(0.99999)) && all(seg_inscatter <= vec3f(1.0e-7))) {
    discard;
  }
  let exposure = max(pre_exposure[0], 1e-6);
  let add_raw = eengine_linear_rec709_to_rec2020_fp16_safe(max(seg_inscatter, vec3f(0.0)) * exposure);
  let add_safe = select(vec3f(0.0), clamp(add_raw, vec3f(0.0), vec3f(65000.0)), all(abs(add_raw) <= vec3f(3.402823e38)));
  ${
    dualSource
      ? `let t_2020 = clamp(vec3f(
    dot(vec3f(1.041798, -0.041012, -0.000786), seg_trans),
    dot(vec3f(-0.040602, 1.041747, -0.001145), seg_trans),
    dot(vec3f(-0.000786, -0.000948, 1.001734), seg_trans)
  ), vec3f(0.0), vec3f(1.0));
  return AerialBlendOut(vec4f(add_safe, 1.0), vec4f(t_2020, 1.0));`
      : `let t_scalar = clamp(dot(seg_trans, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  return vec4f(add_safe, t_scalar);`
  }
}
`;
}

export class EnvironmentResolvePass {
  private readonly groups = new GpuBindGroupCache();
  private readonly pipelines = new Map<string, PreparedComputePipeline>();
  private readonly skyOnlyPipelines = new Map<string, PreparedRenderPipeline>();
  private readonly opaqueAerialPipes = new Map<string, PreparedComputePipeline>();
  private readonly opaqueAerialInPlacePipes = new Map<string, PreparedRenderPipeline>();
  private readonly supportsDualSource: boolean;
  private fogFramePrecomputePipe: PreparedComputePipeline | null = null;
  private fogFrameBuffer: GPUBuffer | null = null;
  private fogInscatterTex: GPUTexture | null = null;
  private fogInscatterView: GPUTextureView | null = null;
  private fogHorizonTex: GPUTexture | null = null;
  private fogHorizonView: GPUTextureView | null = null;
  private readonly black: GPUTexture;
  private readonly blackView: GPUTextureView;
  private readonly sampler: GPUSampler;
  private mediaTermsBuffer: GPUBuffer | null = null;
  private transmissionTermsBuffer: GPUBuffer | null = null;
  private multiDomainTermsInfo: { width: number; height: number; frame: number } | null = null;
  private multiDomainTermsFrame = 0;

  get lastMultiDomainTerms(): Readonly<{
    mediaBuffer: GPUBuffer;
    transmissionBuffer: GPUBuffer;
    width: number;
    height: number;
    frame: number;
  }> | null {
    if (
      this.mediaTermsBuffer === null ||
      this.transmissionTermsBuffer === null ||
      this.multiDomainTermsInfo === null
    ) {
      return null;
    }
    return {
      mediaBuffer: this.mediaTermsBuffer,
      transmissionBuffer: this.transmissionTermsBuffer,
      ...this.multiDomainTermsInfo
    };
  }

  get liveTransmissionTermsBuffer(): GPUBuffer | null {
    return lightingTermsCaptureArmed() ? this.transmissionTermsBuffer : null;
  }

  private ensureMultiDomainTermsBuffers(
    width: number,
    height: number
  ): { readonly media: GPUBuffer; readonly transmission: GPUBuffer } | null {
    if (!lightingTermsCaptureArmed()) {
      if (this.mediaTermsBuffer !== null || this.transmissionTermsBuffer !== null) {
        this.mediaTermsBuffer?.destroy();
        this.transmissionTermsBuffer?.destroy();
        this.mediaTermsBuffer = null;
        this.transmissionTermsBuffer = null;
        this.multiDomainTermsInfo = null;
        this.groups.clear();
      }
      return null;
    }
    const bytes = Math.max(8, width * height * 8);
    if (this.mediaTermsBuffer === null || this.mediaTermsBuffer.size !== bytes) {
      this.mediaTermsBuffer?.destroy();
      this.mediaTermsBuffer = this.device.createBuffer({
        label: `Environment/term_media ${width}x${height}`,
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      this.groups.clear();
    }
    if (this.transmissionTermsBuffer === null || this.transmissionTermsBuffer.size !== bytes) {
      this.transmissionTermsBuffer?.destroy();
      this.transmissionTermsBuffer = this.device.createBuffer({
        label: `Environment/term_transmission ${width}x${height}`,
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      this.groups.clear();
    }
    this.multiDomainTermsInfo = { width, height, frame: ++this.multiDomainTermsFrame };
    return { media: this.mediaTermsBuffer, transmission: this.transmissionTermsBuffer };
  }

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.supportsDualSource = device.features?.has("dual-source-blending" as GPUFeatureName) ?? false;
    this.black = device.createTexture({
      label: "Environment/unused authored source",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.accounting?.trackTexture(this.black, 8, "EnvironmentResolvePass", "resident");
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
    fog = false,
    diagnostic = false,
    lightingTerms = false,
    rgbExtinction=false
  ): PreparedComputePipeline {
    const useFog = physical && fog;
    const useRgbFog=useFog&&rgbExtinction;
    const key = `${physical}/${oit}/${masks}/${clouds}/${useFog}/${diagnostic}/${lightingTerms}/${useRgbFog}`;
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
    if (useFog) {
      entries.push(
        buffer(34, "uniform"),
        texture(35, "float", "3d"),
        texture(36, "float", "2d"),
        ...(useRgbFog?[texture(37,"float","3d")]:[])
      );
    }
    if (oit) {
      entries.push(
        texture(12, "unfilterable-float"),
        texture(13, "unfilterable-float"),
        texture(17, "float"),
        buffer(18, "read-only-storage")
      );
    }
    if (clouds) {
      entries.push(
        texture(19, "float"),
        texture(20, "float"),
        ...cloudLayoutEntries(21, 4, true),
        buffer(28, "uniform")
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
    if (lightingTerms) {
      entries.push(buffer(39, "storage"), buffer(40, "storage"));
    }
    const layout = this.device.createBindGroupLayout({ entries });
    pipeline = new PreparedComputePipeline(this.device, {
      label: `Environment/Resolve ${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: {
        module: this.device.createShaderModule({
          code: environmentResolveWgsl(physical, oit, masks, clouds, useFog, diagnostic, lightingTerms,useRgbFog)
        }),
        entryPoint: "main"
      }
    });
    this.pipelines.set(key, pipeline);
    return pipeline;
  }

  private skyOnlyPipeline(
    physical: boolean,
    blendOit = false,
    fog = false,
    rgbExtinction = false
  ): PreparedRenderPipeline {
    const useFog = physical && fog;
    const useRgbFog = useFog && rgbExtinction;
    const key = `${physical}/${blendOit}/${useFog}/${useRgbFog}`;
    let pipeline = this.skyOnlyPipelines.get(key);
    if (pipeline) {
      return pipeline;
    }
    const FRAG = GPUShaderStage.FRAGMENT;
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: FRAG, buffer: { type: "uniform" } },
      { binding: 1, visibility: FRAG, buffer: { type: "uniform" } },
      { binding: 2, visibility: FRAG, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: FRAG, texture: { sampleType: "float" } },
      { binding: 4, visibility: FRAG, sampler: { type: "filtering" } }
    ];
    if (physical) {
      entries.push(
        { binding: 5, visibility: FRAG, buffer: { type: "uniform" } },
        { binding: 6, visibility: FRAG, texture: { sampleType: "float" } },
        { binding: 7, visibility: FRAG, texture: { sampleType: "float" } }
      );
    }
    if (useFog) {
      entries.push(
        { binding: 8, visibility: FRAG, buffer: { type: "uniform" } },
        { binding: 9, visibility: FRAG, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 10, visibility: FRAG, texture: { sampleType: "float" } },
        ...(useRgbFog ? [{ binding: 11, visibility: FRAG, texture: { sampleType: "float" as const, viewDimension: "3d" as const } }] : [])
      );
    }
    const layout = this.device.createBindGroupLayout({ entries });
    const module = this.device.createShaderModule({
      label: `Environment/Sky-Only Early-Z ${key}`,
      code: environmentSkyOnlyWgsl(physical, useFog, useRgbFog)
    });
    const target: GPUColorTargetState = blendOit
      ? {
          format: "rgba16float",
          blend: {
            color: { srcFactor: "dst-alpha", dstFactor: "one", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "zero", operation: "add" }
          }
        }
      : { format: "rgba16float" };
    pipeline = new PreparedRenderPipeline(this.device, {
      label: `Environment/Sky-Only Early-Z ${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: "vs_sky" },
      fragment: {
        module,
        entryPoint: "fs_sky",
        targets: [target]
      },
      primitive: { topology: "triangle-list" },
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: false,
        depthCompare: "equal"
      }
    });
    this.skyOnlyPipelines.set(key, pipeline);
    return pipeline;
  }

  private ensureFogFrameResources(): {
    readonly buffer: GPUBuffer;
    readonly inscatterView: GPUTextureView;
    readonly horizonView: GPUTextureView;
  } {
    if (this.fogFrameBuffer === null) {
      this.fogFrameBuffer = this.device.createBuffer({
        label: "Environment/analytic fog frame header",
        size: ENV_FOG_FRAME_BUFFER_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM
      });
      this.accounting?.trackBuffer(
        this.fogFrameBuffer,
        "EnvironmentResolvePass",
        "resident"
      );
    }
    const texBytes = ENV_FOG_FRAME_GRID_X * ENV_FOG_FRAME_GRID_Y * 8;
    if (this.fogInscatterTex === null) {
      this.fogInscatterTex = this.device.createTexture({
        label: "Environment/analytic fog inscatter 16x16",
        size: [ENV_FOG_FRAME_GRID_X, ENV_FOG_FRAME_GRID_Y],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      this.accounting?.trackTexture(this.fogInscatterTex, texBytes, "EnvironmentResolvePass", "resident");
      this.fogInscatterView = this.fogInscatterTex.createView();
    }
    if (this.fogHorizonTex === null) {
      this.fogHorizonTex = this.device.createTexture({
        label: "Environment/analytic fog horizon 16x16",
        size: [ENV_FOG_FRAME_GRID_X, ENV_FOG_FRAME_GRID_Y],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      this.accounting?.trackTexture(this.fogHorizonTex, texBytes, "EnvironmentResolvePass", "resident");
      this.fogHorizonView = this.fogHorizonTex.createView();
    }
    return {
      buffer: this.fogFrameBuffer,
      inscatterView: this.fogInscatterView!,
      horizonView: this.fogHorizonView!
    };
  }

  /**
   * Runs the 1-workgroup (16x16) analytic height-fog frame precompute so Pass 2B (`OpaqueDeferredLightingPass`)
   * can apply analytic height fog + aerial perspective inline before writing HDR, allowing
   * `EnvironmentResolvePass` to skip the full-screen 1080p hardware-blend pass.
   */
  encodeFogFramePrecompute(
    command: GPUCommandContext,
    inputs: Readonly<{
      readonly camera: GPUBuffer;
      readonly environment: GPUBuffer;
      readonly transmittance: GPUTextureView;
      readonly skyView: GPUTextureView;
      readonly fogParams: GPUBuffer;
      readonly skyIrradiance: GPUTextureView;
    }>
  ): {
    readonly buffer: GPUBuffer;
    readonly inscatterView: GPUTextureView;
    readonly horizonView: GPUTextureView;
  } | null {
    const fogPrePipe = this.fogFramePrecomputePipeline();
    if (!fogPrePipe.isPrepared) {
      void fogPrePipe.prepare().catch(() => undefined);
      return null;
    }
    const fogFrameRes = this.ensureFogFrameResources();
    const fogPreGpu = fogPrePipe.requirePrepared();
    const fogPreGroup = this.groups.create(this.device, {
      label: "Environment/FogFramePrecompute inline",
      layout: fogPreGpu.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: inputs.camera } },
        { binding: 1, resource: { buffer: inputs.environment } },
        { binding: 2, resource: inputs.transmittance },
        { binding: 3, resource: inputs.skyView },
        { binding: 4, resource: this.sampler },
        { binding: 5, resource: { buffer: inputs.fogParams } },
        { binding: 6, resource: inputs.skyIrradiance },
        { binding: 7, resource: { buffer: fogFrameRes.buffer } },
        { binding: 8, resource: fogFrameRes.inscatterView },
        { binding: 9, resource: fogFrameRes.horizonView }
      ]
    });
    const prePass = beginNativeComputePass(command, 164, { label: "Environment/FogFramePrecompute" });
    prePass.setPipeline(fogPreGpu);
    prePass.setBindGroup(0, fogPreGroup);
    prePass.dispatchWorkgroups(1, 1, 1);
    prePass.end();
    return fogFrameRes;
  }

  private fogFramePrecomputePipeline(): PreparedComputePipeline {
    if (this.fogFramePrecomputePipe !== null) {
      return this.fogFramePrecomputePipe;
    }
    const COMPUTE = GPUShaderStage.COMPUTE;
    const layout = this.device.createBindGroupLayout({
      label: "Environment/FogFramePrecompute g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 3, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 4, visibility: COMPUTE, sampler: { type: "filtering" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 6, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 7, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 8, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 9, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });
    this.fogFramePrecomputePipe = new PreparedComputePipeline(this.device, {
      label: "Environment/FogFramePrecompute",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: {
        module: this.device.createShaderModule({
          label: "Environment/FogFramePrecompute",
          code: environmentFogFramePrecomputeWgsl()
        }),
        entryPoint: "main"
      }
    });
    return this.fogFramePrecomputePipe;
  }

  private opaqueAerialPipeline(
    oit = false,
    masks = false,
    fog = false,
    rgbExtinction = false,
    analyticFastFog = false
  ): PreparedComputePipeline {
    const useRgbFog = fog && rgbExtinction;
    const useAnalyticOnly = fog && analyticFastFog && !useRgbFog;
    const key = `${oit}/${masks}/${fog}/${useRgbFog}/${useAnalyticOnly}`;
    let pipeline = this.opaqueAerialPipes.get(key);
    if (pipeline) {
      return pipeline;
    }
    const COMPUTE = GPUShaderStage.COMPUTE;
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 2, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 3, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 5, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 6, visibility: COMPUTE, texture: { sampleType: "float" } },
      { binding: 7, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 8, visibility: COMPUTE, sampler: { type: "filtering" } }
    ];
    if (useAnalyticOnly) {
      entries.push(
        { binding: 34, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 38, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 39, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 40, visibility: COMPUTE, texture: { sampleType: "float" } }
      );
    } else if (fog) {
      entries.push(
        { binding: 9, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 34, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 35, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 36, visibility: COMPUTE, texture: { sampleType: "float" } },
        ...(useRgbFog ? [{ binding: 37, visibility: COMPUTE, texture: { sampleType: "float" as const, viewDimension: "3d" as const } }] : [])
      );
    }
    if (oit) {
      entries.push(
        { binding: 12, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 13, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 17, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 18, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
      );
    }
    if (masks) {
      entries.push(
        { binding: 14, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 15, visibility: COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } },
        { binding: 16, visibility: COMPUTE, storageTexture: { format: "r8unorm", access: "write-only" } }
      );
    }
    const layout = this.device.createBindGroupLayout({
      label: `Environment/Opaque Aerial g0 ${key}`,
      entries
    });
    pipeline = new PreparedComputePipeline(this.device, {
      label: `Environment/Opaque Aerial ${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: {
        module: this.device.createShaderModule({
          label: `Environment/Opaque Aerial ${key}`,
          code: environmentOpaqueAerialWgsl(oit, masks, fog, useRgbFog, useAnalyticOnly)
        }),
        entryPoint: "main"
      }
    });
    this.opaqueAerialPipes.set(key, pipeline);
    return pipeline;
  }

  private opaqueAerialInPlacePipeline(
    fog = false,
    analyticFastFog = false
  ): PreparedRenderPipeline {
    const useAnalyticOnly = fog && analyticFastFog;
    const dualSource = this.supportsDualSource;
    const key = `${fog}/${useAnalyticOnly}/${dualSource}`;
    let pipeline = this.opaqueAerialInPlacePipes.get(key);
    if (pipeline) {
      return pipeline;
    }
    const FRAG = GPUShaderStage.FRAGMENT;
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: FRAG, texture: { sampleType: "depth" } },
      { binding: 1, visibility: FRAG, buffer: { type: "uniform" } },
      { binding: 2, visibility: FRAG, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: FRAG, buffer: { type: "uniform" } },
      { binding: 4, visibility: FRAG, texture: { sampleType: "float" } },
      { binding: 5, visibility: FRAG, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 6, visibility: FRAG, sampler: { type: "filtering" } }
    ];
    if (useAnalyticOnly) {
      entries.push(
        { binding: 7, visibility: FRAG, buffer: { type: "uniform" } },
        { binding: 8, visibility: FRAG, buffer: { type: "read-only-storage" } },
        { binding: 9, visibility: FRAG, texture: { sampleType: "float" } },
        { binding: 10, visibility: FRAG, texture: { sampleType: "float" } }
      );
    } else if (fog) {
      entries.push(
        { binding: 7, visibility: FRAG, buffer: { type: "uniform" } },
        { binding: 8, visibility: FRAG, texture: { sampleType: "float" } },
        { binding: 9, visibility: FRAG, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 10, visibility: FRAG, texture: { sampleType: "float" } }
      );
    }
    const layout = this.device.createBindGroupLayout({
      label: `Environment/Opaque Aerial In-Place g0 ${key}`,
      entries
    });
    const module = this.device.createShaderModule({
      label: `Environment/Opaque Aerial In-Place ${key}`,
      code: environmentOpaqueAerialInPlaceWgsl(fog, useAnalyticOnly, dualSource)
    });
    const target: GPUColorTargetState = {
      format: "rgba16float",
      blend: {
        color: {
          srcFactor: "one",
          dstFactor: (dualSource ? "src1" : "src-alpha") as GPUBlendFactor,
          operation: "add"
        },
        alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" }
      }
    };
    pipeline = new PreparedRenderPipeline(this.device, {
      label: `Environment/Opaque Aerial In-Place ${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: "vs_aerial" },
      fragment: {
        module,
        entryPoint: "fs_aerial",
        targets: [target]
      },
      primitive: { topology: "triangle-list" },
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: false,
        depthCompare: "less"
      }
    });
    this.opaqueAerialInPlacePipes.set(key, pipeline);
    return pipeline;
  }

  async preparePipelines(profile?: {
    physical: boolean;
    oit: boolean;
    masks: boolean;
    clouds: boolean;
    fog?: boolean;
    analyticFog?: boolean;
    rgbExtinction?:boolean;
    diagnostic?: boolean;
  }): Promise<void> {
    if (profile) {
      const {
        physical,
        oit,
        masks,
        clouds,
        fog = false,
        analyticFog = false,
        diagnostic = false,
        rgbExtinction = false
      } = profile;
      const jobs: Promise<unknown>[] = [
        this.pipeline(physical, oit, masks, clouds, fog, false,false,rgbExtinction).prepare()
      ];
      if (!clouds) {
        jobs.push(this.skyOnlyPipeline(physical, oit, fog, rgbExtinction).prepare());
        if (physical) {
          const useAnalytic = fog && analyticFog && !rgbExtinction;
          jobs.push(this.opaqueAerialPipeline(oit, masks, fog, rgbExtinction, useAnalytic).prepare());
          if (!oit && !masks && !rgbExtinction) {
            jobs.push(this.opaqueAerialInPlacePipeline(fog, false).prepare());
            if (fog) {
              jobs.push(this.opaqueAerialInPlacePipeline(true, true).prepare());
              jobs.push(this.fogFramePrecomputePipeline().prepare());
            }
          }
          if (useAnalytic) {
            jobs.push(this.fogFramePrecomputePipeline().prepare());
          }
        }
      }
      if (diagnostic && clouds) {
        jobs.push(this.pipeline(physical, oit, masks, clouds, fog, true,false,rgbExtinction).prepare());
      }
      await Promise.all(jobs);
      return;
    }
    const jobs: Promise<unknown>[] = [
      this.skyOnlyPipeline(false).prepare(),
      this.skyOnlyPipeline(true).prepare(),
      this.opaqueAerialPipeline().prepare(),
      this.opaqueAerialInPlacePipeline(false, false).prepare()
    ];
    for (const physical of [false, true]) {
      for (const oit of [false, true]) {
        for (const masks of [false, true]) {
          jobs.push(this.pipeline(physical, oit, masks, false, false, false).prepare());
        }
      }
    }
    await Promise.all(jobs);
  }

  addToGraph(
    graph: FrameGraph,
    input: {
      scene: ResourceId;
      depth: ResourceId;
      camera: ResourceId;
      preExposure: ResourceId;
      source?: ResourceId;
      environment?: ResourceId;
      transmittance?: ResourceId;
      skyView?: ResourceId;
      aerialPerspective?: ResourceId;
      fog?: {
        parameters: ResourceId;
        integrated: ResourceId;
        integratedTransmittance?:ResourceId;
        skyIrradiance: ResourceId;
      };
      clouds?: {
        luminance: ResourceId;
        transmission: ResourceId;
        parameters: ResourceId;
        selection: CloudSelection;
      };
      oit?: { accumulation: ResourceId; reveal: ResourceId; nearColor?: ResourceId; layers?: ResourceId };
      temporal?: { opaque: ResourceId; output?: ResourceId; transparency?: ResourceId };
      width: number;
      height: number;
      settings: EnvironmentResolveControls;
      /** When enabled and Froxel is off within <= 500 m, run the lean analytic-only opaque aerial PSO. */
      analyticFastFog?: { readonly enabled: boolean };
      /** V2-W2 (W2-C): When true and no opaque post-composite work is active, run Sky-Only Early-Z in-place on `scene`. */
      skyOnlyInPlace?: boolean;
      /** Wave 4.8E: Single-RenderPass hardware-blend Opaque Aerial + Sky-Only Early-Z in-place on `scene` (0 FinalHDR VRAM). */
      inPlaceAerial?: boolean;
      /** Wave 4.8H-3: When true at encode time, Pass 2B already applied opaque aerial perspective inline -> draw Sky-Only Early-Z. */
      skipOpaqueAerial?: () => boolean;
    }
  ): ResourceId {
    const physical = input.environment !== undefined;
    const hasFog = physical && input.fog !== undefined;
    const hasRgbFog=hasFog&&input.fog?.integratedTransmittance!==undefined;
    if (
      input.inPlaceAerial === true &&
      physical &&
      !input.oit &&
      !input.temporal &&
      !input.clouds &&
      !hasRgbFog
    ) {
      const skyPipe = this.skyOnlyPipeline(true, false, hasFog, false);
      const aerialFullPipe = this.opaqueAerialInPlacePipeline(hasFog, false);
      const aerialAnalyticPipe = hasFog ? this.opaqueAerialInPlacePipeline(true, true) : null;
      const fogPrePipe = hasFog ? this.fogFramePrecomputePipeline() : null;
      const node = graph.add("Environment/In-Place Aerial & Sky", input, (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const settings = data.settings;
        const values = packEnvironmentResolveControls(settings);
        const parameters = command.allocateTransientBufferAndLoad(values.buffer, GPUBufferUsage.UNIFORM);
        const skipAerial = data.skipOpaqueAerial?.() === true;
        let aerialGpu: GPURenderPipeline | null = null;
        let aerialGroup: GPUBindGroup | null = null;
        if (!skipAerial) {
          const useAnalyticFog =
            hasFog &&
            data.fog !== undefined &&
            data.analyticFastFog?.enabled === true &&
            aerialAnalyticPipe !== null &&
            fogPrePipe !== null &&
            aerialAnalyticPipe.isPrepared &&
            fogPrePipe.isPrepared;
          let fogFrameRes: ReturnType<EnvironmentResolvePass["ensureFogFrameResources"]> | null = null;
          if (useAnalyticFog && data.fog && fogPrePipe !== null) {
            fogFrameRes = this.ensureFogFrameResources();
            const fogPreGpu = fogPrePipe.requirePrepared();
            const fogPreGroup = this.groups.create(this.device, {
              label: "Environment/FogFramePrecompute",
              layout: fogPreGpu.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: resources.get(data.camera) as GPUBuffer } },
                { binding: 1, resource: { buffer: resources.get(data.environment!) as GPUBuffer } },
                { binding: 2, resource: resolveTextureView(resources.get(data.transmittance!)) },
                { binding: 3, resource: resolveTextureView(resources.get(data.skyView!)) },
                { binding: 4, resource: this.sampler },
                { binding: 5, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
                { binding: 6, resource: resolveTextureView(resources.get(data.fog.skyIrradiance)) },
                { binding: 7, resource: { buffer: fogFrameRes.buffer } },
                { binding: 8, resource: fogFrameRes.inscatterView },
                { binding: 9, resource: fogFrameRes.horizonView }
              ]
            });
            const prePass = beginNativeComputePass(command, 164, { label: "Environment/FogFramePrecompute" });
            prePass.setPipeline(fogPreGpu);
            prePass.setBindGroup(0, fogPreGroup);
            prePass.dispatchWorkgroups(1, 1, 1);
            prePass.end();
          } else if (hasFog && data.analyticFastFog?.enabled === true) {
            if (aerialAnalyticPipe !== null && !aerialAnalyticPipe.isPrepared) {
              void aerialAnalyticPipe.prepare().catch(() => undefined);
            }
            if (fogPrePipe !== null && !fogPrePipe.isPrepared) {
              void fogPrePipe.prepare().catch(() => undefined);
            }
          }
          const activeAerialPipe = useAnalyticFog ? aerialAnalyticPipe! : aerialFullPipe;
          aerialGpu = activeAerialPipe.requirePrepared();
          const aerialEntries: GPUBindGroupEntry[] = [
            { binding: 0, resource: resolveTextureView(resources.get(data.depth)) },
            { binding: 1, resource: { buffer: resources.get(data.camera) as GPUBuffer } },
            { binding: 2, resource: { buffer: resources.get(data.preExposure) as GPUBuffer } },
            { binding: 3, resource: { buffer: resources.get(data.environment!) as GPUBuffer } },
            { binding: 4, resource: resolveTextureView(resources.get(data.transmittance!)) },
            { binding: 5, resource: resolveTextureView(resources.get(data.aerialPerspective!)) },
            { binding: 6, resource: this.sampler }
          ];
          if (useAnalyticFog && data.fog && fogFrameRes !== null) {
            aerialEntries.push(
              { binding: 7, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
              { binding: 8, resource: { buffer: fogFrameRes.buffer } },
              { binding: 9, resource: fogFrameRes.inscatterView },
              { binding: 10, resource: fogFrameRes.horizonView }
            );
          } else if (hasFog && data.fog) {
            aerialEntries.push(
              { binding: 7, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
              { binding: 8, resource: resolveTextureView(resources.get(data.skyView!)) },
              { binding: 9, resource: resolveTextureView(resources.get(data.fog.integrated)) },
              { binding: 10, resource: resolveTextureView(resources.get(data.fog.skyIrradiance)) }
            );
          }
          aerialGroup = this.groups.create(this.device, {
            label: "Environment/Opaque Aerial In-Place",
            layout: aerialGpu.getBindGroupLayout(0),
            entries: aerialEntries
          });
        }
        const skyGpu = skyPipe.requirePrepared();
        const skyEntries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: resources.get(data.camera) as GPUBuffer } },
          { binding: 1, resource: { buffer: parameters } },
          { binding: 2, resource: { buffer: resources.get(data.preExposure) as GPUBuffer } },
          {
            binding: 3,
            resource:
              data.source === undefined ? this.blackView : resolveTextureView(resources.get(data.source))
          },
          { binding: 4, resource: this.sampler },
          { binding: 5, resource: { buffer: resources.get(data.environment!) as GPUBuffer } },
          { binding: 6, resource: resolveTextureView(resources.get(data.transmittance!)) },
          { binding: 7, resource: resolveTextureView(resources.get(data.skyView!)) }
        ];
        if (hasFog && data.fog) {
          skyEntries.push(
            { binding: 8, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
            { binding: 9, resource: resolveTextureView(resources.get(data.fog.integrated)) },
            { binding: 10, resource: resolveTextureView(resources.get(data.fog.skyIrradiance)) }
          );
        }
        const skyGroup = this.groups.create(this.device, {
          label: "Environment/Sky-Only Early-Z",
          layout: skyGpu.getBindGroupLayout(0),
          entries: skyEntries
        });
        const pass = beginNativeRenderPass(command, 373, {
          label: skipAerial ? "Environment/Sky-Only Early-Z" : "Environment/In-Place Aerial & Sky",
          colorAttachments: [
            {
              view: resolveTextureView(resources.get(data.scene)),
              loadOp: "load",
              storeOp: "store"
            }
          ],
          depthStencilAttachment: {
            view: resolveDepthAttachmentView(resources.get(data.depth)),
            depthReadOnly: true
          }
        });
        if (aerialGpu !== null && aerialGroup !== null) {
          pass.setPipeline(aerialGpu);
          pass.setBindGroup(0, aerialGroup);
          pass.draw(3);
        }
        pass.setPipeline(skyGpu);
        pass.setBindGroup(0, skyGroup);
        pass.draw(3);
        pass.end();
        const termsBuffers = this.ensureMultiDomainTermsBuffers(data.width, data.height);
        if (termsBuffers !== null) {
          command.gpu_encoder.clearBuffer(termsBuffers.media, 0, termsBuffers.media.size);
          command.gpu_encoder.clearBuffer(termsBuffers.transmission, 0, termsBuffers.transmission.size);
        }
      });
      for (const resource of [
        input.depth,
        input.camera,
        input.preExposure,
        input.source,
        input.environment,
        input.transmittance,
        input.skyView,
        input.aerialPerspective,
        input.fog?.parameters,
        input.fog?.integrated,
        input.fog?.skyIrradiance
      ]) {
        if (resource !== undefined) {
          node.read(resource);
        }
      }
      return node.write(input.scene);
    }
    if (
      input.skyOnlyInPlace === true &&
      !input.oit &&
      !input.temporal &&
      !input.clouds &&
      !hasFog
    ) {
      const skyPipe = this.skyOnlyPipeline(physical);
      const node = graph.add("Environment/Sky-Only Early-Z", input, (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const settings = data.settings;
        const values = packEnvironmentResolveControls(settings);
        const parameters = command.allocateTransientBufferAndLoad(values.buffer, GPUBufferUsage.UNIFORM);
        const entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: resources.get(data.camera) as GPUBuffer } },
          { binding: 1, resource: { buffer: parameters } },
          { binding: 2, resource: { buffer: resources.get(data.preExposure) as GPUBuffer } },
          {
            binding: 3,
            resource:
              data.source === undefined ? this.blackView : resolveTextureView(resources.get(data.source))
          },
          { binding: 4, resource: this.sampler }
        ];
        if (physical) {
          entries.push(
            { binding: 5, resource: { buffer: resources.get(data.environment!) as GPUBuffer } },
            { binding: 6, resource: resolveTextureView(resources.get(data.transmittance!)) },
            { binding: 7, resource: resolveTextureView(resources.get(data.skyView!)) }
          );
        }
        const gpu = skyPipe.requirePrepared();
        const group = this.groups.create(this.device, {
          label: "Environment/Sky-Only Early-Z",
          layout: gpu.getBindGroupLayout(0),
          entries
        });
        const pass = beginNativeRenderPass(command, 373, {
          label: "Environment/Sky-Only Early-Z",
          colorAttachments: [
            {
              view: resolveTextureView(resources.get(data.scene)),
              loadOp: "load",
              storeOp: "store"
            }
          ],
          depthStencilAttachment: {
            view: resolveDepthAttachmentView(resources.get(data.depth)),
            depthReadOnly: true
          }
        });
        pass.setPipeline(gpu);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
        const termsBuffers = this.ensureMultiDomainTermsBuffers(data.width, data.height);
        if (termsBuffers !== null) {
          command.gpu_encoder.clearBuffer(termsBuffers.media, 0, termsBuffers.media.size);
          command.gpu_encoder.clearBuffer(termsBuffers.transmission, 0, termsBuffers.transmission.size);
        }
      });
      for (const resource of [
        input.depth,
        input.camera,
        input.preExposure,
        input.source,
        input.environment,
        input.transmittance,
        input.skyView
      ]) {
        if (resource !== undefined) {
          node.read(resource);
        }
      }
      return node.write(input.scene);
    }
    const pipeline = this.pipeline(
      physical,
      !!input.oit,
      !!input.temporal,
      !!input.clouds,
      hasFog,false,false,hasRgbFog
    );
    const diagnosticPipeline = input.clouds
      ? this.pipeline(physical, !!input.oit, !!input.temporal, true, hasFog, true,false,hasRgbFog)
      : null;
    const node = graph.add("Environment/Unified Resolve", input, (data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const settings = data.settings;
      const values = packEnvironmentResolveControls(settings);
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
      if (hasFog && data.fog) {
        entries.push(
          { binding: 34, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
          { binding: 35, resource: resolveTextureView(resources.get(data.fog.integrated)) },
          { binding: 36, resource: resolveTextureView(resources.get(data.fog.skyIrradiance)) },
          ...(hasRgbFog?[{binding:37,resource:resolveTextureView(resources.get(data.fog.integratedTransmittance!))}]:[])
        );
      }
      if (data.clouds) {
        entries.push(
          ...cloudEntries(data.clouds.selection, 21, true),
          { binding: 28, resource: { buffer: resources.get(data.clouds.parameters) as GPUBuffer } },
          { binding: 19, resource: resolveTextureView(resources.get(data.clouds.luminance)) },
          { binding: 20, resource: resolveTextureView(resources.get(data.clouds.transmission)) }
        );
      }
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
          { binding: 15, resource: resolveTextureView(resources.get(data.temporal.output!)) },
          { binding: 16, resource: resolveTextureView(resources.get(data.temporal.transparency!)) }
        );
      }
      const diagnosticBuffer = data.clouds ? command.diagnostics?.weatherCounterBuffer : null;
      const termsBuffers = this.ensureMultiDomainTermsBuffers(data.width, data.height);
      if (
        physical &&
        (!data.oit || data.oit.layers !== undefined) &&
        !data.clouds &&
        !diagnosticBuffer &&
        termsBuffers === null
      ) {
        const hasOitSplit = Boolean(data.oit);
        const hasMaskSplit = Boolean(data.temporal);
        const useAnalyticFog = hasFog && !hasRgbFog && data.analyticFastFog?.enabled === true;
        const opaquePipe = this.opaqueAerialPipeline(hasOitSplit, hasMaskSplit, hasFog, hasRgbFog, useAnalyticFog);
        const skyPipe = this.skyOnlyPipeline(true, hasOitSplit, hasFog, hasRgbFog);
        const fogPrePipe = useAnalyticFog ? this.fogFramePrecomputePipeline() : null;
        if (opaquePipe.isPrepared && skyPipe.isPrepared && (fogPrePipe === null || fogPrePipe.isPrepared)) {
          const opaqueGpu = opaquePipe.requirePrepared();
          const fogFrameRes = useAnalyticFog ? this.ensureFogFrameResources() : null;
          const opaqueEntries: GPUBindGroupEntry[] = [
            { binding: 0, resource: resolveTextureView(resources.get(data.scene)) },
            { binding: 1, resource: resolveTextureView(resources.get(data.depth)) },
            { binding: 2, resource: { buffer: resources.get(data.camera) as GPUBuffer } },
            { binding: 3, resource: { buffer: resources.get(data.preExposure) as GPUBuffer } },
            { binding: 4, resource: resolveTextureView(resources.get(output)) },
            { binding: 5, resource: { buffer: resources.get(data.environment!) as GPUBuffer } },
            { binding: 6, resource: resolveTextureView(resources.get(data.transmittance!)) },
            { binding: 7, resource: resolveTextureView(resources.get(data.aerialPerspective!)) },
            { binding: 8, resource: this.sampler }
          ];
          if (useAnalyticFog && data.fog && fogFrameRes !== null) {
            opaqueEntries.push(
              { binding: 34, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
              { binding: 38, resource: { buffer: fogFrameRes.buffer } },
              { binding: 39, resource: fogFrameRes.inscatterView },
              { binding: 40, resource: fogFrameRes.horizonView }
            );
          } else if (hasFog && data.fog) {
            opaqueEntries.push(
              { binding: 9, resource: resolveTextureView(resources.get(data.skyView!)) },
              { binding: 34, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
              { binding: 35, resource: resolveTextureView(resources.get(data.fog.integrated)) },
              { binding: 36, resource: resolveTextureView(resources.get(data.fog.skyIrradiance)) },
              ...(hasRgbFog
                ? [{ binding: 37, resource: resolveTextureView(resources.get(data.fog.integratedTransmittance!)) }]
                : [])
            );
          }
          if (data.oit) {
            opaqueEntries.push(
              { binding: 12, resource: resolveTextureView(resources.get(data.oit.accumulation)) },
              { binding: 13, resource: resolveTextureView(resources.get(data.oit.reveal)) },
              { binding: 17, resource: resolveTextureView(resources.get(data.oit.nearColor!)) },
              { binding: 18, resource: { buffer: resources.get(data.oit.layers!) as GPUBuffer } }
            );
          }
          if (data.temporal) {
            opaqueEntries.push(
              { binding: 14, resource: resolveTextureView(resources.get(data.temporal.opaque)) },
              { binding: 15, resource: resolveTextureView(resources.get(data.temporal.output!)) },
              { binding: 16, resource: resolveTextureView(resources.get(data.temporal.transparency!)) }
            );
          }
          const opaqueGroup = this.groups.create(this.device, {
            label: "Environment/Opaque Aerial",
            layout: opaqueGpu.getBindGroupLayout(0),
            entries: opaqueEntries
          });
          const opPass = beginNativeComputePass(command, 164, { label: "Environment/Opaque Aerial" });
          if (fogPrePipe !== null && data.fog && fogFrameRes !== null) {
            const fogPreGpu = fogPrePipe.requirePrepared();
            const fogPreGroup = this.groups.create(this.device, {
              label: "Environment/FogFramePrecompute",
              layout: fogPreGpu.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: resources.get(data.camera) as GPUBuffer } },
                { binding: 1, resource: { buffer: resources.get(data.environment!) as GPUBuffer } },
                { binding: 2, resource: resolveTextureView(resources.get(data.transmittance!)) },
                { binding: 3, resource: resolveTextureView(resources.get(data.skyView!)) },
                { binding: 4, resource: this.sampler },
                { binding: 5, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
                { binding: 6, resource: resolveTextureView(resources.get(data.fog.skyIrradiance)) },
                { binding: 7, resource: { buffer: fogFrameRes.buffer } },
                { binding: 8, resource: fogFrameRes.inscatterView },
                { binding: 9, resource: fogFrameRes.horizonView }
              ]
            });
            opPass.setPipeline(fogPreGpu);
            opPass.setBindGroup(0, fogPreGroup);
            opPass.dispatchWorkgroups(1, 1, 1);
          }
          opPass.setPipeline(opaqueGpu);
          opPass.setBindGroup(0, opaqueGroup);
          opPass.dispatchWorkgroups(Math.ceil(data.width / 16), Math.ceil(data.height / 16));
          opPass.end();

          const skyGpu = skyPipe.requirePrepared();
          const skyEntries: GPUBindGroupEntry[] = [
            { binding: 0, resource: { buffer: resources.get(data.camera) as GPUBuffer } },
            { binding: 1, resource: { buffer: parameters } },
            { binding: 2, resource: { buffer: resources.get(data.preExposure) as GPUBuffer } },
            {
              binding: 3,
              resource:
                data.source === undefined ? this.blackView : resolveTextureView(resources.get(data.source))
            },
            { binding: 4, resource: this.sampler },
            { binding: 5, resource: { buffer: resources.get(data.environment!) as GPUBuffer } },
            { binding: 6, resource: resolveTextureView(resources.get(data.transmittance!)) },
            { binding: 7, resource: resolveTextureView(resources.get(data.skyView!)) }
          ];
          if (hasFog && data.fog) {
            skyEntries.push(
              { binding: 8, resource: { buffer: resources.get(data.fog.parameters) as GPUBuffer } },
              { binding: 9, resource: resolveTextureView(resources.get(data.fog.integrated)) },
              { binding: 10, resource: resolveTextureView(resources.get(data.fog.skyIrradiance)) },
              ...(hasRgbFog
                ? [{ binding: 11, resource: resolveTextureView(resources.get(data.fog.integratedTransmittance!)) }]
                : [])
            );
          }
          const skyGroup = this.groups.create(this.device, {
            label: "Environment/Sky-Only Early-Z",
            layout: skyGpu.getBindGroupLayout(0),
            entries: skyEntries
          });
          const skyPass = beginNativeRenderPass(command, 373, {
            label: "Environment/Sky-Only Early-Z",
            colorAttachments: [
              {
                view: resolveTextureView(resources.get(output)),
                loadOp: "load",
                storeOp: "store"
              }
            ],
            depthStencilAttachment: {
              view: resolveDepthAttachmentView(resources.get(data.depth)),
              depthReadOnly: true
            }
          });
          skyPass.setPipeline(skyGpu);
          skyPass.setBindGroup(0, skyGroup);
          skyPass.draw(3);
          skyPass.end();
          return;
        }
        if (!opaquePipe.isPrepared) {
          void opaquePipe.prepare().catch((err) => {
            console.error("[EnvironmentResolvePass] opaqueAerialPipeline prepare failed:", err);
          });
        }
        if (!skyPipe.isPrepared) {
          void skyPipe.prepare().catch((err) => {
            console.error("[EnvironmentResolvePass] skyOnlyPipeline prepare failed:", err);
          });
        }
        if (fogPrePipe !== null && !fogPrePipe.isPrepared) {
          void fogPrePipe.prepare().catch((err) => {
            console.error("[EnvironmentResolvePass] fogFramePrecomputePipeline prepare failed:", err);
          });
        }
      }
      if (diagnosticBuffer) {
        entries.push({ binding: 33, resource: { buffer: diagnosticBuffer } });
      }
      let activePipeline = diagnosticBuffer ? diagnosticPipeline! : pipeline;
      if (termsBuffers !== null && !diagnosticBuffer) {
        const termsPipe = this.pipeline(
          physical,
          !!data.oit,
          !!data.temporal,
          !!data.clouds,
          hasFog,
          false,
          true,hasRgbFog
        );
        if (termsPipe.isPrepared) {
          activePipeline = termsPipe;
          entries.push(
            { binding: 39, resource: { buffer: termsBuffers.media } },
            { binding: 40, resource: { buffer: termsBuffers.transmission } }
          );
        } else {
          void termsPipe.prepare().catch((err) => {
            console.error("[EnvironmentResolvePass] lightingTerms pipeline prepare failed:", err);
          });
          command.gpu_encoder.clearBuffer(termsBuffers.media, 0, termsBuffers.media.size);
          command.gpu_encoder.clearBuffer(termsBuffers.transmission, 0, termsBuffers.transmission.size);
        }
      }
      const gpu = activePipeline.requirePrepared();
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
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC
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
      input.fog?.parameters,
      input.fog?.integrated,
      input.fog?.integratedTransmittance,
      input.fog?.skyIrradiance,
      input.clouds?.parameters,
      input.clouds?.luminance,
      input.clouds?.transmission,
      input.oit?.accumulation,
      input.oit?.reveal,
      input.oit?.nearColor,
      input.oit?.layers,
      input.temporal?.opaque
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
    if (this.fogFrameBuffer !== null) {
      this.accounting?.destroyedPhysical(this.fogFrameBuffer);
      this.fogFrameBuffer.destroy();
      this.fogFrameBuffer = null;
    }
    if (this.fogInscatterTex !== null) {
      this.accounting?.destroyedPhysical(this.fogInscatterTex);
      this.fogInscatterTex.destroy();
      this.fogInscatterTex = null;
      this.fogInscatterView = null;
    }
    if (this.fogHorizonTex !== null) {
      this.accounting?.destroyedPhysical(this.fogHorizonTex);
      this.fogHorizonTex.destroy();
      this.fogHorizonTex = null;
      this.fogHorizonView = null;
    }
    this.mediaTermsBuffer?.destroy();
    this.mediaTermsBuffer = null;
    this.transmissionTermsBuffer?.destroy();
    this.transmissionTermsBuffer = null;
    this.multiDomainTermsInfo = null;
    this.accounting?.destroyedPhysical(this.black);
    this.black.destroy();
  }
}
