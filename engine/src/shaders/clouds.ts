/**
 * W3-R Faithful Volumetric Clouds & High-Altitude Cirrus WGSL.
 *
 * Faithfully ported from:
 * - turanszkij/WickedEngine (commit accaa68f838f95ec4b381f877cc86fcee9f4b60b, MIT):
 *   volumetricCloudsHF.hlsli::{SampleGradient, GetWeatherTypeMask, SampleHeightGradient,
 *     SampleAnvilDeformation, SampleCloudDensity, DecodeCurlNoise},
 *   volumetricCloud_renderCS.hlsl::{ParticipatingMedia, ParticipatingMediaPhase,
 *     VolumetricShadow, VolumetricGroundContribution, SampleAmbientLight, VolumetricCloudLighting},
 *   volumetricCloud_shadow_renderCS.hlsl (3-channel Beer Shadow Map)
 * - Jendersie & d'Eon (SIGGRAPH 2023) HG-Draine phase function (primary scattering lobe)
 *
 * Licenses: engine/src/render/assets/clouds/LICENSE-WickedEngine.txt.
 *
 * Key physics & architecture:
 * - Dual-layer cloud model: Layer 1 cumulus/stratocumulus/cumulonimbus (3 height gradients,
 *   anvil deformation, 3-channel Curl advection, height-dilated Worley erosion) + Layer 2
 *   high-altitude cirrus/altostratus with real transmittance and HG-Draine scattering.
 * - Energy-conserving 4-octave multiple scattering (MS_COUNT = 4, albedo <= 0.99, zero non-conserving
 *   silver-lining or ambient multipliers) + VolumetricGroundContribution + physical SkyIrradiance LUT.
 * - 2-Cascade 3-channel Beer Shadow Map (frontDepthKm, meanExtinction, maxOpticalDepth) actively
 *   consumed by OpaqueDirectionalLight, NativeSurface, FogView, EnvironmentResolvePass, and cloud
 *   VolumetricShadow macro-shadowing.
 * - Shell-intersection early-out before atmosphere LUT fetches (paired with HZB depth truncation).
 * - Genuinely lightweight coarse CLOUD_IBL_WGSL using 1-tap BSM sunlight & 2-octave fast MS.
 */
import { HG_DRAINE_PHASE_WGSL } from "./atmosphere/height_fog.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "./atmosphere/runtime.js";

export const CLOUD_PARAMETERS_BYTES = 320;

export const CLOUD_TYPES_WGSL = /* wgsl */ `
struct CloudParameters {
  // x: enabled (0/1), y: coverage (0..1), z: time_seconds, w: world_to_km (default 0.001)
  control: vec4f,
  // xyz: sun_direction_world, w: density_scale (1/m extinction scale)
  sun_scattering: vec4f,
  // rgb: sun_irradiance, w: absorption_ratio (0.01..0.45)
  irradiance_absorption: vec4f,
  // x: cloud_base_m, y: cloud_top_m, z: cirrus_altitude_m, w: cirrus_coverage (0..1)
  shell_and_cirrus: vec4f,
  // x: cloud_type_bias (0..1), y: erosion_strength (0..1.5), z: curl_strength (0..2), w: shape_tile_m
  shaping: vec4f,
  // x: detail_tile_m, y: weather_tile_m, z: wind_advect_x_m, w: wind_advect_z_m
  detail_and_wind: vec4f,
  // x: wind_dir_x, y: wind_dir_z, z: wind_shear_m, w: ms_scattering_decay (a <= 0.82)
  wind_shear: vec4f,
  // x: sun_light_steps (3..6), y: self_shadow_dist_m, z: phase_g, w: ms_extinction_decay (b in [0.25..0.85])
  lighting: vec4f,
  // x: max_steps (32..96), y: empty_step_mult (2.5), z: jitter_mode (0/1/2), w: upsample_reactive (0..1)
  march: vec4f,
  // xyz: bsm_light_x, w: cascade0_extent_m (USGRF near: 2048 m -> 16 m/texel)
  light_x: vec4f,
  // xyz: bsm_light_y, w: cascade1_extent_m (USGRF mid: 14000 m)
  light_y: vec4f,
  // xyz: bsm_light_z, w: ambient_ground_multiplier (WickedEngine SampleAmbientLight, 0..0.85)
  light_z: vec4f,
  // xyz: cascade0 snapped world anchor (m), w: bsm_extinction_scale
  cascade0_anchor: vec4f,
  // xyz: cascade1 snapped world anchor (m), w: ground_bounce_scale
  cascade1_anchor: vec4f,
  // xyz: moon_direction_world, w: moon_intensity
  ambient_and_moon: vec4f,
  // rgb: ground_albedo, w: sky_luminance_scale
  ground_albedo_and_sky: vec4f,
  // xyz: W6 intra-cloud lightning flash world pos (m), w: radius_m (0 = inactive)
  lightning_pos_radius: vec4f,
  // rgb: W6 intra-cloud flash linear Rec.709 color, w: intensity (0 = inactive)
  lightning_color_intensity: vec4f,
  // xyz: cascade2 snapped world anchor (m), w: cascade2_extent_m (USGRF far: 65000 m)
  cascade2_anchor: vec4f,
  // xyz: view-independent 64x64x16 Cloud Light Grid snapped world anchor (m), w: half_extent_m (16000 m)
  light_grid_origin_extent: vec4f,
};

struct CloudOptics {
  luminance: vec3f,
  transmittance: vec3f,
};

const CLOUD_PLANET_RADIUS_M: f32 = 6360000.0;
const CLOUD_PI: f32 = 3.141592653589793;
const CLOUD_INV_4PI: f32 = 0.07957747154594767;
const CLOUD_INV_2PI: f32 = 0.15915494309189535;
const CLOUD_MS_COUNT: u32 = 4u;

fn cloud_identity() -> CloudOptics {
  return CloudOptics(vec3f(0.0), vec3f(1.0));
}

fn cloud_compose(front: CloudOptics, back: CloudOptics) -> CloudOptics {
  return CloudOptics(
    front.luminance + front.transmittance * back.luminance,
    front.transmittance * back.transmittance
  );
}

fn cloud_planet(world: vec3f, parameters: CloudParameters) -> vec3f {
  // Clamp altitude >= 0 so cameras below y = 0 never enter the Earth sphere interior.
  let safe_world = vec3f(world.x, max(world.y, 0.0), world.z);
  return safe_world * (parameters.control.w * 1000.0) + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
}

fn cloud_sphere(origin: vec3f, direction: vec3f, radius: f32) -> vec2f {
  let b = dot(origin, direction);
  // Factored radial difference avoids catastrophic f32 cancellation at R ~ 6.36e6 m.
  let radial = length(origin);
  let c = (radial - radius) * (radial + radius);
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2f(1e30, -1e30);
  }
  let h = sqrt(disc);
  return vec2f(-b - h, -b + h);
}

fn cloud_remap_unclamped(v: f32, orig_min: f32, orig_max: f32, new_min: f32, new_max: f32) -> f32 {
  return new_min + ((v - orig_min) / max(orig_max - orig_min, 1e-6)) * (new_max - new_min);
}

fn cloud_remap(v: f32, lo: f32, hi: f32) -> f32 {
  return clamp((v - lo) / max(hi - lo, 1e-6), 0.0, 1.0);
}

fn cloud_decode_curl(c: vec3f) -> vec3f {
  return (c - 0.5) * 2.0;
}
`;

/**
 * 2-Cascade rgba16float 3-Channel Beer Shadow Map (BSM) sampling WGSL.
 * Ported from WickedEngine volumetricCloud_shadow_renderCS.hlsl.
 * Only requires 2 bindings (cloud_parameters + cloud_bsm), using 4-tap manual bilinear
 * textureLoad so OpaqueDirectionalLight, NativeSurface, FogView, and GI need 0 extra samplers.
 *
 * BSM texel layout (rgba16float):
 * - R: frontDepthKm       (sun-ray distance from cloud-top sphere to first cloud hit, km)
 * - G: meanExtinction     (average extinction inside cloud along sun ray, 1/m)
 * - B: maxOpticalDepth    (total column optical depth across full cloud shell)
 * - A: canopyCoverage     (normalized max cloud coverage [0..1])
 */
export const CLOUD_SOLAR_WGSL = /* wgsl */ `
fn cloud_bsm_sample_cascade(pos_m: vec3f, cascade: u32) -> vec4f {
  let p = cloud_parameters;
  let anchor = select(
    select(p.cascade0_anchor.xyz, p.cascade1_anchor.xyz, cascade == 1u),
    p.cascade2_anchor.xyz,
    cascade >= 2u
  );
  let extent = select(
    select(p.light_x.w, p.light_y.w, cascade == 1u),
    max(p.cascade2_anchor.w, 1.0),
    cascade >= 2u
  );
  let rel = pos_m - anchor;
  let uv = vec2f(dot(rel, p.light_x.xyz), dot(rel, p.light_y.xyz)) / max(2.0 * extent, 1.0) + vec2f(0.5);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) {
    return vec4f(0.0);
  }
  let dims = vec2i(textureDimensions(cloud_bsm));
  let texel = uv * vec2f(dims) - vec2f(0.5);
  let base = vec2i(floor(texel));
  let frac = fract(texel);
  let c00 = clamp(base, vec2i(0), dims - vec2i(1));
  let c10 = clamp(base + vec2i(1, 0), vec2i(0), dims - vec2i(1));
  let c01 = clamp(base + vec2i(0, 1), vec2i(0), dims - vec2i(1));
  let c11 = clamp(base + vec2i(1, 1), vec2i(0), dims - vec2i(1));
  let max_layer = max(i32(textureNumLayers(cloud_bsm)) - 1, 0);
  let layer = min(i32(cascade), max_layer);
  let v00 = textureLoad(cloud_bsm, c00, layer, 0);
  let v10 = textureLoad(cloud_bsm, c10, layer, 0);
  let v01 = textureLoad(cloud_bsm, c01, layer, 0);
  let v11 = textureLoad(cloud_bsm, c11, layer, 0);
  return mix(mix(v00, v10, frac.x), mix(v01, v11, frac.x), frac.y);
}

fn cloud_bsm_query(pos_m: vec3f) -> vec4f {
  let p = cloud_parameters;
  if (p.control.x <= 0.0) {
    return vec4f(0.0);
  }
  let rel0 = pos_m - p.cascade0_anchor.xyz;
  let d0 = max(abs(dot(rel0, p.light_x.xyz)), abs(dot(rel0, p.light_y.xyz)));
  let ext0 = max(p.light_x.w, 1.0);
  if (d0 < ext0 * 0.95) {
    let s0 = cloud_bsm_sample_cascade(pos_m, 0u);
    let blend01 = smoothstep(ext0 * 0.78, ext0 * 0.95, d0);
    if (blend01 > 0.0) {
      let s1 = cloud_bsm_sample_cascade(pos_m, 1u);
      return mix(s0, s1, blend01);
    }
    return s0;
  }
  let rel1 = pos_m - p.cascade1_anchor.xyz;
  let d1 = max(abs(dot(rel1, p.light_x.xyz)), abs(dot(rel1, p.light_y.xyz)));
  let ext1 = max(p.light_y.w, 1.0);
  if (d1 < ext1 * 0.95 || p.cascade2_anchor.w <= 1.0) {
    let s1 = cloud_bsm_sample_cascade(pos_m, 1u);
    if (p.cascade2_anchor.w > 1.0) {
      let blend12 = smoothstep(ext1 * 0.78, ext1 * 0.95, d1);
      if (blend12 > 0.0) {
        let s2 = cloud_bsm_sample_cascade(pos_m, 2u);
        return mix(s1, s2, blend12);
      }
    }
    return s1;
  }
  return cloud_bsm_sample_cascade(pos_m, 2u);
}

// Consumes all 3 Beer Shadow Map channels: (frontDepthKm, meanExtinction, maxOpticalDepth).
// Accurately resolves sunlight occlusion above, inside, and below the cloud altitude band.
fn cloud_bsm_optical_depth(pos_m: vec3f) -> f32 {
  let p = cloud_parameters;
  if (p.control.x <= 0.0 || p.control.y <= 1e-4) {
    return 0.0;
  }
  let planet_pt = pos_m + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  let r_top = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.y;
  if (length(planet_pt) >= r_top) {
    return 0.0;
  }
  let bsm = cloud_bsm_query(pos_m);
  let max_tau = max(bsm.b, 0.0);
  if (max_tau <= 1e-5) {
    return 0.0;
  }
  let sun_dir = normalize(p.sun_scattering.xyz);
  let to_top_m = max(0.0, cloud_sphere(planet_pt, sun_dir, r_top).y);
  let receiver_depth_km = to_top_m * 0.001;
  let front_depth_km = max(bsm.r, 0.0);
  let mean_ext = max(bsm.g, 0.0);
  let depth_in_cloud_m = max(0.0, (receiver_depth_km - front_depth_km) * 1000.0);
  let beer_tau = min(max_tau, depth_in_cloud_m * mean_ext);
  return beer_tau * p.cascade0_anchor.w;
}

// Fast 1-tap 3-cascade 3-channel BSM optical depth for far cloud-on-cloud macro shadowing.
fn cloud_bsm_macro_tau_fast(pos_m: vec3f) -> f32 {
  let p = cloud_parameters;
  if (p.control.x <= 0.0 || p.control.y <= 1e-4) {
    return 0.0;
  }
  let planet_pt = pos_m + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  let r_top = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.y;
  if (length(planet_pt) >= r_top) {
    return 0.0;
  }
  let rel0 = pos_m - p.cascade0_anchor.xyz;
  let ext0 = max(p.light_x.w, 1.0);
  let d0 = max(abs(dot(rel0, p.light_x.xyz)), abs(dot(rel0, p.light_y.xyz)));
  var cascade = 0u;
  var rel = rel0;
  var ext = ext0;
  if (d0 >= ext0 * 0.95) {
    let rel1 = pos_m - p.cascade1_anchor.xyz;
    let ext1 = max(p.light_y.w, 1.0);
    let d1 = max(abs(dot(rel1, p.light_x.xyz)), abs(dot(rel1, p.light_y.xyz)));
    if (d1 < ext1 * 0.95 || p.cascade2_anchor.w <= 1.0) {
      cascade = 1u;
      rel = rel1;
      ext = ext1;
    } else {
      cascade = 2u;
      rel = pos_m - p.cascade2_anchor.xyz;
      ext = max(p.cascade2_anchor.w, 1.0);
    }
  }
  let uv = vec2f(dot(rel, p.light_x.xyz), dot(rel, p.light_y.xyz)) / (2.0 * ext) + vec2f(0.5);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) {
    return 0.0;
  }
  let dims = vec2i(textureDimensions(cloud_bsm));
  let coord = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));
  let layer = min(i32(cascade), max(i32(textureNumLayers(cloud_bsm)) - 1, 0));
  let bsm = textureLoad(cloud_bsm, coord, layer, 0);
  let max_tau = max(bsm.b, 0.0);
  if (max_tau <= 1e-5) {
    return 0.0;
  }
  let sun_dir = normalize(p.sun_scattering.xyz);
  let to_top_m = max(0.0, cloud_sphere(planet_pt, sun_dir, r_top).y);
  let depth_in_cloud_m = max(0.0, to_top_m - max(bsm.r, 0.0) * 1000.0);
  return min(max_tau, depth_in_cloud_m * max(bsm.g, 0.0)) * p.cascade0_anchor.w;
}

// Direct sunlight cloud transmittance for ground, mountains, OpaqueDirectionalLight,
// NativeSurface, GI SurfaceCache, and W2 FogView volumetric cloud-gap God Rays.
fn cloud_solar_world(world: vec3f) -> f32 {
  let p = cloud_parameters;
  if (p.control.x <= 0.0) {
    return 1.0;
  }
  let pos_m = world * (p.control.w * 1000.0);
  let tau = cloud_bsm_optical_depth(pos_m);
  return exp(-min(tau, 40.0));
}
`;

export function cloudBindingsWgsl(group: number, first: number, solarOnly = false): string {
  if (solarOnly) {
    return /* wgsl */ `
${CLOUD_TYPES_WGSL}
@group(${group}) @binding(${first}) var<uniform> cloud_parameters: CloudParameters;
@group(${group}) @binding(${first + 1}) var cloud_bsm: texture_2d_array<f32>;
${CLOUD_SOLAR_WGSL}
`;
  }
  return /* wgsl */ `
${CLOUD_TYPES_WGSL}
@group(${group}) @binding(${first}) var<uniform> cloud_parameters: CloudParameters;
@group(${group}) @binding(${first + 1}) var cloud_weather: texture_2d<f32>;
@group(${group}) @binding(${first + 2}) var cloud_shape: texture_3d<f32>;
@group(${group}) @binding(${first + 3}) var cloud_detail: texture_3d<f32>;
@group(${group}) @binding(${first + 4}) var cloud_curl: texture_2d<f32>;
@group(${group}) @binding(${first + 5}) var cloud_sampler: sampler;
@group(${group}) @binding(${first + 6}) var cloud_irradiance: texture_2d<f32>;
@group(${group}) @binding(${first + 7}) var cloud_bsm: texture_2d_array<f32>;
@group(${group}) @binding(${first + 8}) var cloud_light_grid: texture_3d<f32>;
${CLOUD_SOLAR_WGSL}
${CLOUD_DENSITY_AND_LIGHTING_WGSL}
`;
}

/**
 * Pure WickedEngine cloud density evaluation WGSL (zero atmosphere/irradiance/BSM dependencies —
 * shared identically between BSM compute pass and screen raymarch).
 */
export const CLOUD_DENSITY_WGSL = /* wgsl */ `
struct CloudSample {
  density: f32,
  height_frac: f32,
  coverage: f32,
  cloud_type: f32,
  rain: f32,
};

// WickedEngine volumetricCloudsHF.hlsli::SampleGradient
fn cloud_sample_gradient(gradient: vec4f, h: f32) -> f32 {
  return smoothstep(gradient.x, gradient.y, h) - smoothstep(gradient.z, gradient.w, h);
}

// WickedEngine volumetricCloudsHF.hlsli::GetWeatherTypeMask
fn cloud_weather_type_mask(cloud_type: f32) -> vec3f {
  let small_type = 1.0 - clamp(cloud_type * 2.0, 0.0, 1.0);
  let medium_type = 1.0 - abs(cloud_type - 0.5) * 2.0;
  let large_type = clamp(cloud_type - 0.5, 0.0, 0.5) * 2.0;
  return vec3f(small_type, medium_type, large_type);
}

fn cloud_height_gradient_params(type_mask: vec3f) -> vec4f {
  // WickedEngine 3-type cloud gradients tuned for [base_m, top_m] layer span:
  // small = crisp flat-bottomed humilis/stratocumulus bands,
  // medium = broad sculpted flat-bottomed cumulus mediocris,
  // large = towering congestus/cumulonimbus
  const GRAD_SMALL = vec4f(0.01, 0.09, 0.16, 0.34);
  const GRAD_MEDIUM = vec4f(0.01, 0.10, 0.32, 0.62);
  const GRAD_LARGE = vec4f(0.01, 0.08, 0.62, 0.96);
  return GRAD_SMALL * type_mask.x + GRAD_MEDIUM * type_mask.y + GRAD_LARGE * type_mask.z;
}

fn cloud_anvil_params(type_mask: vec3f) -> vec4f {
  // amountTop, offsetTop, amountBot, offsetBot (WickedEngine ShaderInterop_Weather.h)
  // Keep small & medium cumulus organic rounded domes; apply anvil flare only to towering large cumulonimbus.
  const ANVIL_SMALL = vec4f(0.0, 0.0, 0.0, 0.0);
  const ANVIL_MEDIUM = vec4f(0.0, 0.0, 0.0, 0.0);
  const ANVIL_LARGE = vec4f(3.0, 0.32, 2.2, 0.22);
  return ANVIL_SMALL * type_mask.x + ANVIL_MEDIUM * type_mask.y + ANVIL_LARGE * type_mask.z;
}

// WickedEngine volumetricCloudsHF.hlsli::SampleHeightGradient
fn cloud_sample_height_gradient(h: f32, type_mask: vec3f) -> f32 {
  return cloud_sample_gradient(cloud_height_gradient_params(type_mask), h);
}

// WickedEngine volumetricCloudsHF.hlsli::SampleAnvilDeformation (non-eager pow guard)
fn cloud_sample_anvil_with_grad(h: f32, type_mask: vec3f, grad: vec4f) -> f32 {
  if (type_mask.z <= 1e-4) {
    return 1.0;
  }
  let anvil = vec4f(3.0, 0.32, 2.2, 0.22) * type_mask.z;
  let top_base = clamp(h + anvil.y + (1.0 - grad.w), 0.0, 1.0);
  let bot_base = clamp((1.0 - h) + anvil.w + grad.x, 0.0, 1.0);
  var top_term = 1.0;
  if (anvil.x > 1e-4) {
    top_term = pow(max(top_base, 1e-5), anvil.x);
  }
  var bot_term = 1.0;
  if (anvil.z > 1e-4) {
    bot_term = pow(max(bot_base, 1e-5), anvil.z);
  }
  return clamp(top_term + bot_term, 0.35, 1.0);
}

fn cloud_sample_anvil_deformation(h: f32, type_mask: vec3f) -> f32 {
  return cloud_sample_anvil_with_grad(h, type_mask, cloud_height_gradient_params(type_mask));
}

struct CloudDensityConsts {
  base_m: f32,
  top_m: f32,
  inv_thickness: f32,
  cov_lo: f32,
  inv_cov_span: f32,
  cov_scale: f32,
  inv_weather_tile: f32,
  inv_shape_tile: f32,
  inv_detail_tile: f32,
  inv_curl_tile: f32,
  max_grad_w: f32,
};

fn cloud_prepare_density_consts() -> CloudDensityConsts {
  let p = cloud_parameters;
  let base_m = p.shell_and_cirrus.x;
  let top_m = p.shell_and_cirrus.y;
  let inv_thickness = 1.0 / max(top_m - base_m, 1.0);
  let cov_lo = clamp((1.0 - p.control.y) * 0.72, 0.0, 0.94);
  let cov_hi = clamp(cov_lo + 0.55, cov_lo + 0.1, 1.0);
  let inv_cov_span = 1.0 / max(cov_hi - cov_lo, 1e-6);
  let cov_scale = clamp(p.control.y * 1.25, 0.0, 1.0);
  let inv_weather_tile = 1.0 / max(p.detail_and_wind.y, 1000.0);
  let inv_shape_tile = 1.0 / max(p.shaping.w, 1000.0);
  let detail_tile = max(p.detail_and_wind.x, 200.0);
  let inv_detail_tile = 1.0 / detail_tile;
  let inv_curl_tile = 1.0 / (detail_tile * 4.2);
  let max_ct = clamp(0.45 + 0.55 * p.shaping.x, 0.0, 1.0);
  let max_grad_w = cloud_height_gradient_params(cloud_weather_type_mask(max_ct)).w;
  return CloudDensityConsts(
    base_m, top_m, inv_thickness, cov_lo, inv_cov_span, cov_scale,
    inv_weather_tile, inv_shape_tile, inv_detail_tile, inv_curl_tile, max_grad_w
  );
}

fn cloud_sphere_prepped(cam_r: f32, b_origin: f32, radius: f32) -> vec2f {
  let c = (cam_r - radius) * (cam_r + radius);
  let disc = b_origin * b_origin - c;
  if (disc < 0.0) {
    return vec2f(1e30, -1e30);
  }
  let h = sqrt(disc);
  return vec2f(-b_origin - h, -b_origin + h);
}

fn cloud_shell_interval(cam_r: f32, b_origin: f32, rb: f32, rt: f32, ray_limit: f32) -> vec2f {
  let hit_b = cloud_sphere_prepped(cam_r, b_origin, rb);
  let hit_t = cloud_sphere_prepped(cam_r, b_origin, rt);
  var ts = 0.0;
  var te = 0.0;
  if (cam_r < rb) {
    if (hit_b.y > 0.0 && hit_t.y > 0.0) {
      ts = max(0.0, hit_b.y);
      te = min(hit_t.y, ray_limit);
    }
  } else if (cam_r > rt) {
    if (hit_t.x > 0.0) {
      ts = hit_t.x;
      te = min(select(hit_t.y, min(hit_b.x, hit_t.y), hit_b.x > 0.0), ray_limit);
    }
  } else {
    ts = 0.0;
    te = min(select(hit_t.y, min(hit_b.x, hit_t.y), hit_b.x > 0.0), ray_limit);
  }
  return vec2f(ts, te);
}

fn cloud_sample_density_fast(
  local_pos: vec3f,
  alt_m: f32,
  shape_mip: f32,
  detail_mip: f32,
  with_detail: bool,
  allow_curl: bool,
  dc: CloudDensityConsts
) -> CloudSample {
  let p = cloud_parameters;
  var out = CloudSample(0.0, 0.0, 0.0, 0.5, 0.0);
  if (alt_m <= dc.base_m || alt_m >= dc.top_m) {
    return out;
  }
  let rel_alt = alt_m - dc.base_m;
  let h = clamp(rel_alt * dc.inv_thickness, 0.0, 1.0);
  out.height_frac = h;

  let wind_advect = p.detail_and_wind.zw;
  let shear_offset = p.wind_shear.xy * (h * p.wind_shear.z);
  let adv_xz = local_pos.xz - wind_advect;
  let weather_uv = (adv_xz + shear_offset * 0.45) * dc.inv_weather_tile;
  let weather = textureSampleLevel(cloud_weather, cloud_sampler, weather_uv, 0.0);

  if (weather.r <= 0.002 && p.control.y < 0.98) {
    out.coverage = -1.0;
    return out;
  }
  let eff_cov = clamp((weather.r - dc.cov_lo) * dc.inv_cov_span, 0.0, 1.0) * dc.cov_scale;
  if (eff_cov <= 0.02) {
    if (weather.r < dc.cov_lo - 0.06) {
      out.coverage = -1.0;
    }
    return out;
  }

  let cloud_type = clamp(mix(weather.g, p.shaping.x, 0.55), 0.0, 1.0);
  let type_mask = cloud_weather_type_mask(cloud_type);
  let grad_params = cloud_height_gradient_params(type_mask);
  if (h <= grad_params.x || h >= grad_params.w) {
    return out;
  }
  let height_grad = cloud_sample_gradient(grad_params, h);
  if (height_grad <= 1e-4) {
    return out;
  }

  out.coverage = eff_cov;
  out.cloud_type = cloud_type;
  out.rain = weather.b;

  let sheared_xz = adv_xz + shear_offset;
  let low_pos = vec3f(sheared_xz.x, rel_alt + (local_pos.x * 0.045 + local_pos.z * 0.02), sheared_xz.y);
  let shape_tex = textureSampleLevel(cloud_shape, cloud_sampler, low_pos * dc.inv_shape_tile, max(shape_mip, 0.0));
  let low_freq_fbm = clamp(shape_tex.g * 0.625 + shape_tex.b * 0.25 + shape_tex.a * 0.125, 0.0, 1.0);
  var cloud_sample = cloud_remap_unclamped(shape_tex.r, -(1.0 - low_freq_fbm), 1.0, 0.0, 1.0);
  cloud_sample *= height_grad;
  cloud_sample = cloud_remap_unclamped(cloud_sample, 1.0 - eff_cov, 1.0, 0.0, 1.0);
  if (cloud_sample <= 1e-4) {
    return out;
  }

  let anvil = cloud_sample_anvil_with_grad(h, type_mask, grad_params);
  let soft_bottom = mix(0.46, 1.0, smoothstep(0.0, 0.20, h));
  let cov_pow = eff_cov * (0.892 + eff_cov * (0.148 - 0.040 * eff_cov));
  cloud_sample *= cov_pow * anvil * soft_bottom;
  if (cloud_sample <= 1e-4) {
    return out;
  }

  if (with_detail && p.shaping.y > 1e-3 && detail_mip < 2.65) {
    var high_pos = vec3f(sheared_xz.x, rel_alt, sheared_xz.y);
    if (allow_curl && p.shaping.z > 1e-3 && detail_mip < 1.25) {
      let curl_raw = textureSampleLevel(cloud_curl, cloud_sampler, high_pos.xz * dc.inv_curl_tile, 0.0).rgb;
      let curl = cloud_decode_curl(curl_raw);
      let curl_lod = 1.0 - smoothstep(0.70, 1.25, detail_mip);
      let omh = clamp(1.0 - h, 0.0, 1.0);
      let omh_p = omh * omh * (1.18 - 0.18 * omh);
      let curl_weight = (0.28 + 0.72 * omh_p) * p.shaping.z * (0.34 / dc.inv_detail_tile) * curl_lod;
      high_pos += vec3f(curl.x, curl.z, curl.y) * curl_weight;
    }
    let detail_tex = textureSampleLevel(cloud_detail, cloud_sampler, high_pos * dc.inv_detail_tile, max(detail_mip, 0.0)).rgb;
    let high_freq_fbm = clamp(detail_tex.r * 0.625 + detail_tex.g * 0.25 + detail_tex.b * 0.125, 0.0, 1.0);
    let detail_mod = mix(high_freq_fbm, 1.0 - high_freq_fbm, clamp(h * 4.5, 0.0, 1.0));
    let lod_fade = 1.0 - smoothstep(1.85, 2.65, detail_mip);
    cloud_sample = cloud_remap_unclamped(cloud_sample, detail_mod * p.shaping.y * 0.50 * lod_fade, 1.0, 0.0, 1.0);
  }

  out.density = max(cloud_sample, 0.0) * p.sun_scattering.w;
  return out;
}

fn cloud_sample_density(
  planet_m: vec3f,
  shape_mip: f32,
  detail_mip: f32,
  with_detail: bool
) -> CloudSample {
  let p = cloud_parameters;
  if (p.control.x <= 0.0 || p.control.y <= 1e-4) {
    return CloudSample(0.0, 0.0, 0.0, 0.5, 0.0);
  }
  let dc = cloud_prepare_density_consts();
  let alt_m = length(planet_m) - CLOUD_PLANET_RADIUS_M;
  let local_pos = planet_m - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  var res = cloud_sample_density_fast(local_pos, alt_m, shape_mip, detail_mip, with_detail, with_detail, dc);
  res.coverage = max(res.coverage, 0.0);
  return res;
}
`;

/**
 * WickedEngine 4-octave energy-conserving multiple scattering (MS_COUNT = 4),
 * SIGGRAPH 2023 HG-Draine primary phase, VolumetricShadow + BSM macro-shadowing,
 * VolumetricGroundContribution, physical SkyIrradiance SampleAmbientLight,
 * Layer 2 high-altitude Cirrus, W1-aligned moonlight, and W6 lightning slot.
 */
export const CLOUD_DENSITY_AND_LIGHTING_WGSL = /* wgsl */ `
${HG_DRAINE_PHASE_WGSL}
${CLOUD_DENSITY_WGSL}

struct CloudParticipatingMedia {
  scattering_weight: array<f32, 4>,
  extinction_scale: array<f32, 4>,
  transmittance_to_light: array<vec3f, 4>,
};

struct CloudParticipatingMediaPhase {
  phase: array<f32, 4>,
};

// Energy-conserving 4-octave ParticipatingMedia (WickedEngine SampleParticipatingMedia generalized to MS_COUNT = 4).
// Single-scattering albedo strictly <= 0.99; each higher octave decays by a^n <= 0.82^n and b^n <= 0.85^n.
fn cloud_sample_participating_media(
  ms_scat_factor: f32,
  ms_ext_factor: f32,
  initial_trans: vec3f
) -> CloudParticipatingMedia {
  var media: CloudParticipatingMedia;
  var a_pow = 1.0;
  var b_pow = 1.0;
  for (var ms = 0u; ms < CLOUD_MS_COUNT; ms++) {
    media.scattering_weight[ms] = a_pow;
    media.extinction_scale[ms] = b_pow;
    media.transmittance_to_light[ms] = initial_trans;
    a_pow *= ms_scat_factor;
    b_pow *= ms_ext_factor;
  }
  return media;
}

// Energy-conserving 4-octave ParticipatingMediaPhase (WickedEngine SampleParticipatingMediaPhase + HG-Draine).
// Primary lobe uses SIGGRAPH 2023 HG-Draine; higher octaves isotropize toward UniformPhase = 1/(4*pi).
fn cloud_sample_participating_media_phase(cos_theta: f32, base_g: f32) -> CloudParticipatingMediaPhase {
  var out: CloudParticipatingMediaPhase;
  out.phase[0] = fog_hg_draine_phase(cos_theta, base_g);
  const MS_ECC: f32 = 0.58;
  var ecc_pow = MS_ECC;
  for (var ms = 1u; ms < CLOUD_MS_COUNT; ms++) {
    let hg_n = fog_hg_phase(base_g * ecc_pow, cos_theta);
    out.phase[ms] = mix(CLOUD_INV_4PI, hg_n, ecc_pow);
    ecc_pow *= MS_ECC;
  }
  return out;
}

// WickedEngine VolumetricShadow: squared non-linear light march with near-surface detail self-shadowing
// + 3-channel BSM macro-shadowing.
fn cloud_volumetric_shadow_tau(
  planet_m: vec3f,
  light_dir: vec3f,
  shape_mip: f32,
  detail_mip: f32,
  allow_detail_shadow: bool,
  use_bsm_macro: bool
) -> f32 {
  let p = cloud_parameters;
  let steps = u32(clamp(p.lighting.x, 3.0, 6.0));
  let shadow_len = max(p.lighting.y, 600.0);
  let r_base = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.x;
  let r_top = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.y;

  var tau_base = 0.0;
  var lod_off = 0.4;
  let inv_n = 1.0 / f32(steps);
  for (var s = 0u; s < steps; s++) {
    let f0 = f32(s) * inv_n;
    let f1 = f32(s + 1u) * inv_n;
    let t0 = f0 * f0;
    let t1 = f1 * f1;
    let delta = t1 - t0;
    let t_mid = t0 + delta * 0.5;
    let sample_p = planet_m + light_dir * (shadow_len * t_mid);
    let r = length(sample_p);
    if (r < r_base || r > r_top) {
      break;
    }
    let use_detail = s == 0u && allow_detail_shadow && detail_mip < 1.6;
    let sample_s = cloud_sample_density(
      sample_p,
      max(shape_mip + lod_off, 0.85),
      max(detail_mip + 0.8, 1.4),
      use_detail
    );
    tau_base += sample_s.density * (delta * shadow_len);
    lod_off += 0.5;
  }

  if (use_bsm_macro) {
    let far_world_m = (planet_m + light_dir * (shadow_len + 600.0)) - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
    tau_base += cloud_bsm_macro_tau_fast(far_world_m) * 0.55;
  }
  return tau_base;
}

fn cloud_volumetric_shadow(
  media: ptr<function, CloudParticipatingMedia>,
  planet_m: vec3f,
  light_dir: vec3f,
  shape_mip: f32,
  detail_mip: f32,
  allow_detail_shadow: bool,
  use_bsm_macro: bool
) {
  let tau_base = cloud_volumetric_shadow_tau(
    planet_m,
    light_dir,
    shape_mip,
    detail_mip,
    allow_detail_shadow,
    use_bsm_macro
  );
  for (var ms = 0u; ms < CLOUD_MS_COUNT; ms++) {
    let ext_ms = (*media).extinction_scale[ms];
    (*media).transmittance_to_light[ms] *= exp(-min(tau_base * ext_ms, 40.0));
  }
}

// Faithful WickedEngine volumetricCloud_renderCS.hlsl::VolumetricGroundContribution.
// Marches 2 squared downward steps to cloud base and computes Lambertian sunlit ground bounce.
fn cloud_volumetric_ground_contribution(
  planet_m: vec3f,
  light_dir: vec3f,
  light_irr_base: vec3f,
  sky_irr_hemi: vec3f,
  shape_mip: f32
) -> vec3f {
  let p = cloud_parameters;
  if (p.cascade1_anchor.w <= 1e-4) {
    return vec3f(0.0);
  }
  let r_base = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.x;
  let height_to_bottom = max(length(planet_m) - r_base, 0.0);
  let contrib_len = min(4000.0, height_to_bottom);

  var tau_down = 0.0;
  if (contrib_len > 20.0) {
    // 1-step mid-column L2-resident downward optical depth toward cloud base
    let sample_p = planet_m + vec3f(0.0, -1.0, 0.0) * (contrib_len * 0.45);
    let gs = cloud_sample_density(sample_p, max(shape_mip + 1.5, 1.75), 4.0, false);
    tau_down = gs.density * contrib_len;
  }

  // Exact Lambertian bottom-hemisphere isotropic transfer: (groundAlbedo / pi) * NdotL * (2*pi * 1/(4*pi))
  let ndotl = max(light_dir.y, 0.0);
  let ground_brdf = ndotl * (p.ground_albedo_and_sky.rgb / CLOUD_PI);
  let ground_iso_transfer = ground_brdf * (2.0 * CLOUD_PI * CLOUD_INV_4PI);
  let sun_bounce = light_irr_base * ground_iso_transfer;
  let sky_bounce = (sky_irr_hemi / CLOUD_PI) * p.ground_albedo_and_sky.rgb * 0.5;
  return (sun_bounce + sky_bounce) * exp(-min(tau_down, 25.0)) * p.cascade1_anchor.w;
}

// Faithful WickedEngine SampleAmbientLight: physical hemispherical SkyIrradiance LUT / (2*pi)
// weighted by height-dependent sky visibility clamp(ambientGroundMultiplier + heightFraction, 0, 1),
// with energy-neutral cool sky-scatter tint on cloud undersides (UE5/MSFS clean silver-slate bases).
fn cloud_sample_ambient_light(height_frac: f32, sky_irr_hemi: vec3f) -> vec3f {
  let top_contrib = clamp(cloud_parameters.light_z.w + height_frac, 0.0, 1.0);
  let cool_base = mix(vec3f(0.88, 0.95, 1.12), vec3f(1.0), smoothstep(0.0, 0.45, height_frac));
  return top_contrib * cool_base * (sky_irr_hemi * CLOUD_INV_2PI);
}

// W6 pre-allocated intra-cloud lightning point light slot (0 cost when intensity == 0).
fn cloud_eval_lightning(planet_m: vec3f) -> vec3f {
  let p = cloud_parameters;
  if (p.lightning_color_intensity.w <= 0.0 || p.lightning_pos_radius.w <= 1.0) {
    return vec3f(0.0);
  }
  let world_m = planet_m - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  let delta = p.lightning_pos_radius.xyz - world_m;
  let dist2 = dot(delta, delta);
  let r = p.lightning_pos_radius.w;
  if (dist2 >= r * r) {
    return vec3f(0.0);
  }
  let norm_d = sqrt(dist2) / r;
  let atten = 1.0 - norm_d * norm_d;
  return p.lightning_color_intensity.rgb * (p.lightning_color_intensity.w * atten * atten * CLOUD_INV_4PI);
}

// Layer 2: High-Altitude Cirrus / Altostratus ice-crystal layer (physical transmittance + HG-Draine).
fn cloud_eval_cirrus(
  origin_planet: vec3f,
  view_dir: vec3f,
  max_dist_m: f32,
  sun_irr_cirrus: vec3f,
  sky_irr_hemi: vec3f,
  light_dir: vec3f
) -> CloudOptics {
  let p = cloud_parameters;
  let cirrus_cov = p.shell_and_cirrus.w;
  if (p.control.x <= 0.0 || cirrus_cov <= 1e-4 || view_dir.y <= 0.015) {
    return cloud_identity();
  }
  let cirrus_r = CLOUD_PLANET_RADIUS_M + max(p.shell_and_cirrus.z, 8000.0);
  let hit = cloud_sphere(origin_planet, view_dir, cirrus_r);
  let t = select(hit.x, hit.y, hit.x < 0.0);
  if (t <= 0.0 || t >= max_dist_m || t > 180000.0) {
    return cloud_identity();
  }
  let hit_planet = origin_planet + view_dir * t;
  let hit_local = hit_planet - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  // High-altitude jet stream advects cirrus ~1.4x faster than lower cumulus
  let wind_advect = p.detail_and_wind.zw * 1.4;
  let weather_tile = max(p.detail_and_wind.y, 1000.0) * 1.15;
  let local_rel = hit_local.xz - wind_advect;
  let uv_macro = local_rel / weather_tile;
  let macro_mask = textureSampleLevel(cloud_weather, cloud_sampler, uv_macro, 0.0).a;
  if (macro_mask <= 0.10) {
    return cloud_identity();
  }

  // Anisotropically sheared high-frequency fibrous ice-crystal filaments sampled from 128^3 shape & 32^3 detail
  // (eliminates blurry 512px smudge streaks while adding 0 VRAM and staying cache-friendly).
  let w_len = length(p.wind_shear.xy);
  let w_dir = select(vec2f(0.866, 0.5), p.wind_shear.xy / max(w_len, 1e-4), w_len > 1e-4);
  let w_perp = vec2f(-w_dir.y, w_dir.x);
  let along = dot(local_rel, w_dir);
  let across = dot(local_rel, w_perp);
  let curl_c = cloud_decode_curl(
    textureSampleLevel(cloud_curl, cloud_sampler, vec2f(along * 0.00004, across * 0.00011), 0.0).rgb
  ).xy;
  let fiber_p1 = vec3f(along * 0.000048 + curl_c.x * 0.06, 0.27, across * 0.00024 + curl_c.y * 0.06);
  let f1 = textureSampleLevel(cloud_shape, cloud_sampler, fiber_p1, 0.5);
  let streak = cloud_remap(f1.r * 0.55 + f1.g * 0.45, 0.34, 0.84);
  if (streak <= 0.04) {
    return cloud_identity();
  }
  let fiber_p2 = vec3f(along * 0.00013 - curl_c.y * 0.04, 0.63, across * 0.00056 + curl_c.x * 0.04);
  let f2 = textureSampleLevel(cloud_detail, cloud_sampler, fiber_p2, 0.5).rgb;
  let wisp = cloud_remap(f2.r * 0.62 + f2.g * 0.38, 0.28, 0.86);
  let raw_cirrus = clamp(macro_mask * (streak * 0.68 + streak * wisp * 0.55), 0.0, 1.0);

  let thr = (1.0 - cirrus_cov) * 0.58;
  let density = cloud_remap(raw_cirrus, thr, clamp(thr + 0.46, 0.22, 1.0)) * cirrus_cov;
  if (density <= 1e-4) {
    return cloud_identity();
  }
  let airmass_atten = exp(-t / 120000.0);
  let horizon_fade = smoothstep(0.015, 0.14, view_dir.y) * airmass_atten;
  let tau = density * 0.24 * horizon_fade;
  let trans = exp(-tau);
  let cos_theta = dot(view_dir, light_dir);
  let phases = cloud_sample_participating_media_phase(cos_theta, 0.68);
  let cir_media = cloud_sample_participating_media(0.50, 0.50, vec3f(1.0));
  // Energy-conserving ice-crystal multiple scattering (single-scattering albedo <= 0.99, zero W4 magic constants).
  var direct = vec3f(0.0);
  for (var ms = 0u; ms < CLOUD_MS_COUNT; ms++) {
    direct += sun_irr_cirrus * (cir_media.scattering_weight[ms] * phases.phase[ms] * exp(-tau * cir_media.extinction_scale[ms]));
  }
  let ambient = sky_irr_hemi * CLOUD_INV_2PI;
  let ice_albedo = 0.99;
  let in_light = ice_albedo * (direct + ambient);
  return CloudOptics(max(in_light * (1.0 - trans), vec3f(0.0)), vec3f(trans));
}

struct CloudRayResult {
  luminance: vec3f,
  transmittance: f32,
  mean_depth_m: f32,
  front_depth_m: f32,
  cloud_hit: bool,
};

// Evaluates solar/lunar irradiance & hemispherical sky irradiance outside the raymarch loop.
struct CloudLightEnv {
  light_dir: vec3f,
  irr_base: vec3f,
  irr_top: vec3f,
  irr_cirrus: vec3f,
  sky_irr_hemi: vec3f,
  use_moon: bool,
};

fn cloud_prepare_light_env(
  trans_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> CloudLightEnv {
  let p = cloud_parameters;
  let sun_dir = normalize(p.sun_scattering.xyz);
  let use_moon = sun_dir.y < -0.05 && p.ambient_and_moon.w > 0.0;
  let light_dir = select(sun_dir, normalize(p.ambient_and_moon.xyz), use_moon);

  let base_alt_km = p.shell_and_cirrus.x * 0.001;
  let top_alt_km = p.shell_and_cirrus.y * 0.001;
  let mid_alt_km = 0.5 * (base_alt_km + top_alt_km);
  let cirrus_alt_km = max(p.shell_and_cirrus.z, 8000.0) * 0.001;

  let base_r = clamp(ATMOSPHERE_BOTTOM_RADIUS + base_alt_km, ATMOSPHERE_BOTTOM_RADIUS + 0.01, ATMOSPHERE_TOP_RADIUS);
  let top_r = clamp(ATMOSPHERE_BOTTOM_RADIUS + top_alt_km, ATMOSPHERE_BOTTOM_RADIUS + 0.01, ATMOSPHERE_TOP_RADIUS);
  let mid_r = 0.5 * (base_r + top_r);
  let cirrus_r = clamp(ATMOSPHERE_BOTTOM_RADIUS + cirrus_alt_km, ATMOSPHERE_BOTTOM_RADIUS + 0.01, ATMOSPHERE_TOP_RADIUS);

  let sun_cos = clamp(sun_dir.y, -1.0, 1.0);
  let base_h_sin = ATMOSPHERE_BOTTOM_RADIUS / base_r;
  let base_h_cos = -sqrt(max(1.0 - base_h_sin * base_h_sin, 0.0));
  let base_sun_hor = smoothstep(-base_h_sin * 0.004675, base_h_sin * 0.004675, sun_cos - base_h_cos);

  let top_h_sin = ATMOSPHERE_BOTTOM_RADIUS / top_r;
  let top_h_cos = -sqrt(max(1.0 - top_h_sin * top_h_sin, 0.0));
  let top_sun_hor = smoothstep(-top_h_sin * 0.004675, top_h_sin * 0.004675, sun_cos - top_h_cos);

  let cir_h_sin = ATMOSPHERE_BOTTOM_RADIUS / cirrus_r;
  let cir_h_cos = -sqrt(max(1.0 - cir_h_sin * cir_h_sin, 0.0));
  let cir_sun_hor = smoothstep(-cir_h_sin * 0.004675, cir_h_sin * 0.004675, sun_cos - cir_h_cos);

  let sun_scale = p.irradiance_absorption.rgb * ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
  var irr_base = sun_scale * textureSampleLevel(trans_lut, lut_sampler, atmosphere_transmittance_uv(base_r, sun_cos), 0.0).rgb * base_sun_hor;
  var irr_top = sun_scale * textureSampleLevel(trans_lut, lut_sampler, atmosphere_transmittance_uv(top_r, sun_cos), 0.0).rgb * top_sun_hor;
  var irr_cirrus = sun_scale * textureSampleLevel(trans_lut, lut_sampler, atmosphere_transmittance_uv(cirrus_r, sun_cos), 0.0).rgb * cir_sun_hor;

  // Physical hemispherical SkyIrradiance LUT (exact Rec.709 luminance scale, zero magic multipliers!)
  let alt_u = atmosphere_unit_coord(mid_alt_km / max(ATMOSPHERE_TOP_RADIUS - ATMOSPHERE_BOTTOM_RADIUS, 1.0), 16.0);
  let sun_irr_uv = vec2f(atmosphere_unit_coord(sun_cos * 0.5 + 0.5, 64.0), alt_u);
  var sky_irr_hemi = textureSampleLevel(cloud_irradiance, lut_sampler, sun_irr_uv, 0.0).rgb *
    ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;

  // W1-R aligned lunar irradiance & lunar sky ambient
  if (p.ambient_and_moon.w > 0.0) {
    let moon_cos = clamp(p.ambient_and_moon.y, -1.0, 1.0);
    let mid_h_sin = ATMOSPHERE_BOTTOM_RADIUS / mid_r;
    let mid_h_cos = -sqrt(max(1.0 - mid_h_sin * mid_h_sin, 0.0));
    let moon_hor = smoothstep(-mid_h_sin * 0.00455, mid_h_sin * 0.00455, moon_cos - mid_h_cos);
    if (moon_hor > 0.0) {
      let m_trans = textureSampleLevel(trans_lut, lut_sampler, atmosphere_transmittance_uv(mid_r, moon_cos), 0.0).rgb * moon_hor;
      let lunar_scale = ATMOSPHERE_LUNAR_BASE_SCALE * ATMOSPHERE_LUNAR_SPECTRUM_TINT * p.ambient_and_moon.w;
      let lunar_irr = sun_scale * lunar_scale * m_trans;
      irr_base += lunar_irr;
      irr_top += lunar_irr;
      irr_cirrus += lunar_irr;

      let moon_irr_uv = vec2f(atmosphere_unit_coord(moon_cos * 0.5 + 0.5, 64.0), alt_u);
      let moon_sky_hemi = textureSampleLevel(cloud_irradiance, lut_sampler, moon_irr_uv, 0.0).rgb *
        ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE * lunar_scale;
      sky_irr_hemi += moon_sky_hemi;
    }
  }

  return CloudLightEnv(light_dir, irr_base, irr_top, irr_cirrus, max(sky_irr_hemi, vec3f(0.0)), use_moon);
}

// USGRF Pillar 1: View-independent 64x64x16 Cloud Light Grid trilinear lookup (rgb = ambient + ground + lightning,
// a = optical depth tau_sun along sun ray). Seamlessly crossfades at [0.85, 1.0] * half_extent to 1-tap 3-cascade
// BSM macro optical depth + analytic ambient/lightning beyond +-16 km. Never pre-bakes view-dependent phase.
fn cloud_sample_light_grid(
  planet_m: vec3f,
  height_frac: f32,
  light_env: CloudLightEnv
) -> vec4f {
  let p = cloud_parameters;
  let world_m = planet_m - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  let half_ext = p.light_grid_origin_extent.w;
  let rel_xz = world_m.xz - p.light_grid_origin_extent.xz;
  let max_rel = max(abs(rel_xz.x), abs(rel_xz.y));
  let h_clamped = clamp(height_frac, 0.0, 1.0);
  if (half_ext > 1.0 && max_rel < half_ext) {
    let raw_u = rel_xz.x / (2.0 * half_ext) + 0.5;
    let raw_v = rel_xz.y / (2.0 * half_ext) + 0.5;
    // Clamp inside half-texel border so cloud_sampler (addressMode = repeat) never wraps grid edges.
    let uvw = clamp(
      vec3f(raw_u, raw_v, h_clamped),
      vec3f(0.5 / 64.0, 0.5 / 64.0, 0.5 / 16.0),
      vec3f(1.0 - 0.5 / 64.0, 1.0 - 0.5 / 64.0, 1.0 - 0.5 / 16.0)
    );
    let lg = textureSampleLevel(cloud_light_grid, cloud_sampler, uvw, 0.0);
    let edge_fade = smoothstep(half_ext * 0.85, half_ext, max_rel);
    if (edge_fade <= 0.0) {
      return lg;
    }
    var far_tau = 0.5;
    if (!light_env.use_moon) {
      far_tau = cloud_bsm_macro_tau_fast(world_m);
    }
    let far_env = cloud_sample_ambient_light(h_clamped, light_env.sky_irr_hemi) + cloud_eval_lightning(planet_m);
    return mix(lg, vec4f(far_env, far_tau), edge_fade);
  }
  var far_tau = 0.5;
  if (!light_env.use_moon) {
    far_tau = cloud_bsm_macro_tau_fast(world_m);
  }
  let far_env = cloud_sample_ambient_light(h_clamped, light_env.sky_irr_hemi) + cloud_eval_lightning(planet_m);
  return vec4f(far_env, far_tau);
}

fn cloud_sample_light_grid_local(
  world_m: vec3f,
  height_frac: f32,
  light_env: CloudLightEnv,
  inv_two_half_ext: f32
) -> vec4f {
  let p = cloud_parameters;
  let half_ext = p.light_grid_origin_extent.w;
  let rel_xz = world_m.xz - p.light_grid_origin_extent.xz;
  let max_rel = max(abs(rel_xz.x), abs(rel_xz.y));
  let h_clamped = clamp(height_frac, 0.0, 1.0);
  if (half_ext > 1.0 && max_rel < half_ext) {
    let raw_u = rel_xz.x * inv_two_half_ext + 0.5;
    let raw_v = rel_xz.y * inv_two_half_ext + 0.5;
    let uvw = clamp(
      vec3f(raw_u, raw_v, h_clamped),
      vec3f(0.5 / 64.0, 0.5 / 64.0, 0.5 / 16.0),
      vec3f(1.0 - 0.5 / 64.0, 1.0 - 0.5 / 64.0, 1.0 - 0.5 / 16.0)
    );
    let lg = textureSampleLevel(cloud_light_grid, cloud_sampler, uvw, 0.0);
    let edge_fade = smoothstep(half_ext * 0.85, half_ext, max_rel);
    if (edge_fade <= 0.0) {
      return lg;
    }
    var far_tau = 0.5;
    if (!light_env.use_moon) {
      far_tau = cloud_bsm_macro_tau_fast(world_m);
    }
    let planet_m = world_m + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
    let far_env = cloud_sample_ambient_light(h_clamped, light_env.sky_irr_hemi) + cloud_eval_lightning(planet_m);
    return mix(lg, vec4f(far_env, far_tau), edge_fade);
  }
  var far_tau = 0.5;
  if (!light_env.use_moon) {
    far_tau = cloud_bsm_macro_tau_fast(world_m);
  }
  let planet_m = world_m + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  let far_env = cloud_sample_ambient_light(h_clamped, light_env.sky_irr_hemi) + cloud_eval_lightning(planet_m);
  return vec4f(far_env, far_tau);
}

fn cloud_march_ray_prepped(
  origin_local: vec3f,
  origin_planet: vec3f,
  cam_r: f32,
  view_dir: vec3f,
  max_dist_m: f32,
  jitter_01: f32,
  pixel_rad: f32,
  light_env: CloudLightEnv,
  dc: CloudDensityConsts,
  scat_w: vec4f,
  ext_s: vec4f
) -> CloudRayResult {
  let p = cloud_parameters;
  var res = CloudRayResult(vec3f(0.0), 1.0, max_dist_m, max_dist_m, false);
  if (p.control.x <= 0.0) {
    return res;
  }

  let b_origin = dot(origin_planet, view_dir);
  let r_base = CLOUD_PLANET_RADIUS_M + dc.base_m;
  let r_top = CLOUD_PLANET_RADIUS_M + dc.top_m;
  let hit_ground = cloud_sphere_prepped(cam_r, b_origin, CLOUD_PLANET_RADIUS_M);

  var ray_limit = min(max_dist_m, 95000.0);
  if (hit_ground.x > 0.0) {
    ray_limit = min(ray_limit, hit_ground.x);
  }

  let full_iv = cloud_shell_interval(cam_r, b_origin, r_base, r_top, ray_limit);
  let full_t0 = full_iv.x;
  let full_t1 = min(full_iv.y, full_t0 + 34000.0);

  let thickness = max(dc.top_m - dc.base_m, 1.0);
  let r_base_act = CLOUD_PLANET_RADIUS_M + dc.base_m + thickness * 0.008;
  let r_top_act = CLOUD_PLANET_RADIUS_M + dc.base_m + thickness * min(dc.max_grad_w + 0.005, 1.0);
  let act_iv = cloud_shell_interval(cam_r, b_origin, r_base_act, r_top_act, full_t1);
  let t_start = max(act_iv.x, full_t0);
  let t_end = min(act_iv.y, full_t1);

  let has_layer1 = t_end > t_start + 1.0 && p.control.y > 1e-4;
  var has_layer2 = false;
  if (p.shell_and_cirrus.w > 1e-4 && view_dir.y > 0.015) {
    let cirrus_r = CLOUD_PLANET_RADIUS_M + max(p.shell_and_cirrus.z, 8000.0);
    let c_hit = cloud_sphere_prepped(cam_r, b_origin, cirrus_r);
    let c_t = select(c_hit.x, c_hit.y, c_hit.x < 0.0);
    has_layer2 = c_t > 0.0 && c_t < max_dist_m && c_t < 180000.0;
  }

  if (!has_layer1 && !has_layer2) {
    return res;
  }

  let cos_theta = dot(view_dir, light_env.light_dir);
  let phases = cloud_sample_participating_media_phase(cos_theta, clamp(p.lighting.z, 0.25, 0.92));
  let phase_weights = vec4f(
    scat_w.x * phases.phase[0],
    scat_w.y * phases.phase[1],
    scat_w.z * phases.phase[2],
    scat_w.w * phases.phase[3]
  );
  let neg_ext_log2e = -1.44269504 * ext_s;
  let inv_two_half_ext = 0.5 / max(p.light_grid_origin_extent.w, 1.0);

  var accum_l = vec3f(0.0);
  var accum_t = 1.0;
  var depth_weighted = 0.0;
  var depth_weight_sum = 0.0;
  var front_depth = max_dist_m;

  if (has_layer1) {
    let full_span = max(full_t1 - full_t0, t_end - t_start);
    let max_steps = u32(clamp(p.march.x, 16.0, 96.0));
    let step_k = 0.00004;
    let fine_step_base = log(1.0 + step_k * full_span) / max(step_k * f32(max_steps), 1.0e-6);
    let coarse_mult = clamp(p.march.y * 1.24, 1.8, 4.2);
    let shape_mip_scale = max(pixel_rad * 0.50, 0.00028) * 128.0 * dc.inv_shape_tile;
    let detail_mip_scale = max(pixel_rad * 0.60, 0.00032) * 64.0 * dc.inv_detail_tile;
    let detail_mip_offset = log2(max(detail_mip_scale / max(shape_mip_scale, 1e-12), 1e-6));

    let cam_alt_m = cam_r - CLOUD_PLANET_RADIUS_M;
    let inv_cam_r = 1.0 / max(cam_r, 1.0);
    let dir_radial = b_origin * inv_cam_r;
    let curvature_k = 0.5 * max(1.0 - dir_radial * dir_radial, 0.0) * inv_cam_r;

    var t = t_start + fine_step_base * jitter_01;
    var coarse = true;
    var zero_streak = 0u;
    var coarse_hit_t = 0.0;
    var iter = 0u;
    let max_iters = max_steps + 4u;

    loop {
      if (t >= t_end || accum_t <= 0.024 || iter >= max_iters) {
        break;
      }
      iter++;

      // Match step growth to both intra-shell travel and camera distance (Nyquist-consistent with 3D mip LOD),
      // and lengthen analytical Beer-Lambert steps once behind the front 78% cloud silhouette (accum_t < 0.22).
      let dist_growth = 1.0 + step_k * max(t - full_t0, 0.0) + 0.000042 * max(t - 3200.0, 0.0);
      let core_mult = select(1.0, 1.48, !coarse && accum_t < 0.22);
      let fine_step = fine_step_base * dist_growth * core_mult;
      let ds = select(fine_step, fine_step * coarse_mult, coarse);
      let step_len = min(ds, t_end - t);
      let sample_t = t + step_len * 0.5;
      let local_pos = origin_local + view_dir * sample_t;
      let alt_m = cam_alt_m + sample_t * (dir_radial + sample_t * curvature_k);

      if (coarse) {
        let shape_mip = clamp(log2(max(sample_t * shape_mip_scale, 1.0)), 0.0, 3.8);
        let coarse_s = cloud_sample_density_fast(local_pos, alt_m, shape_mip, 4.0, false, false, dc);
        if (coarse_s.density > 1e-5) {
          coarse = false;
          zero_streak = 0u;
          coarse_hit_t = sample_t;
          t = max(t_start, t - fine_step * 0.65);
          continue;
        }
        let skip_mult = select(1.0, 1.75, coarse_s.coverage < -0.5);
        t += min(step_len * skip_mult, t_end - t);
      } else {
        let raw_mip = log2(max(sample_t * shape_mip_scale, 0.125));
        let shape_mip = clamp(raw_mip, 0.0, 3.8);
        let detail_mip = clamp(raw_mip + detail_mip_offset, 0.0, 3.2);
        let fine_s = cloud_sample_density_fast(
          local_pos, alt_m, shape_mip, detail_mip, accum_t > 0.12, accum_t > 0.28, dc
        );
        if (fine_s.density > 1e-5) {
          zero_streak = 0u;
          if (!res.cloud_hit) {
            front_depth = sample_t;
            res.cloud_hit = true;
          }
          let sigma_t = fine_s.density;
          let step_trans = exp2(max(-1.44269504 * sigma_t * step_len, -58.0));

          let lg = cloud_sample_light_grid_local(local_pos, fine_s.height_frac, light_env, inv_two_half_ext);
          let tau_sun = max(lg.a, 0.0);

          let local_light_irr = mix(light_env.irr_base, light_env.irr_top, clamp(fine_s.height_frac, 0.0, 1.0));
          let ms_trans = exp2(max(tau_sun * neg_ext_log2e, vec4f(-58.0)));
          let direct_scatter = local_light_irr * dot(ms_trans, phase_weights);

          let env_lum = max(lg.rgb, vec3f(0.0));
          let coalbedo = p.irradiance_absorption.w * (1.0 + fine_s.rain);
          let local_albedo = clamp(1.0 - coalbedo, 0.5, 0.99);
          let total_in_light = local_albedo * (direct_scatter + env_lum);

          let contribution_w = accum_t * (1.0 - step_trans);
          accum_l += contribution_w * total_in_light;
          accum_t *= step_trans;
          depth_weighted += sample_t * contribution_w;
          depth_weight_sum += contribution_w;
        } else if (sample_t >= coarse_hit_t) {
          zero_streak++;
          if (zero_streak >= 2u) {
            coarse = true;
          }
        }
        t += step_len;
      }
    }
  }

  if (has_layer2 && accum_t > 0.015) {
    let cirrus = cloud_eval_cirrus(
      origin_planet, view_dir, max_dist_m, light_env.irr_cirrus, light_env.sky_irr_hemi, light_env.light_dir
    );
    let c_alpha = 1.0 - cirrus.transmittance.x;
    if (c_alpha > 1e-4) {
      let cirrus_dist = clamp(
        (max(p.shell_and_cirrus.z, 8000.0) - (cam_r - CLOUD_PLANET_RADIUS_M)) / max(view_dir.y, 0.05),
        5000.0,
        150000.0
      );
      if (!res.cloud_hit) {
        front_depth = cirrus_dist;
        res.cloud_hit = true;
      }
      accum_l += accum_t * cirrus.luminance;
      let cw = accum_t * c_alpha;
      depth_weighted += cirrus_dist * cw;
      depth_weight_sum += cw;
      accum_t *= cirrus.transmittance.x;
    }
  }

  let mean_depth = select(max_dist_m, depth_weighted / max(depth_weight_sum, 1e-6), depth_weight_sum > 1e-5);
  res.luminance = max(accum_l, vec3f(0.0));
  res.transmittance = clamp(accum_t, 0.0, 1.0);
  res.mean_depth_m = mean_depth;
  res.front_depth_m = min(front_depth, mean_depth);
  return res;
}

fn cloud_march_ray(
  origin_planet: vec3f,
  view_dir: vec3f,
  max_dist_m: f32,
  jitter_01: f32,
  pixel_rad: f32,
  trans_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> CloudRayResult {
  let light_env = cloud_prepare_light_env(trans_lut, lut_sampler);
  let dc = cloud_prepare_density_consts();
  let ms_a = clamp(cloud_parameters.wind_shear.w, 0.0, 0.82);
  let ms_b = clamp(cloud_parameters.lighting.w, 0.15, 0.85);
  let scat_w = vec4f(1.0, ms_a, ms_a * ms_a, ms_a * ms_a * ms_a);
  let ext_s = vec4f(1.0, ms_b, ms_b * ms_b, ms_b * ms_b * ms_b);
  let origin_local = origin_planet - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  return cloud_march_ray_prepped(
    origin_local, origin_planet, length(origin_planet), view_dir, max_dist_m,
    jitter_01, pixel_rad, light_env, dc, scat_w, ext_s
  );
}
`;

/**
 * Genuinely lightweight IBL cloud ray evaluator (for PhysicalSkyIblResources octahedral radiance pass).
 * Uses 12-step coarse detail-free raymarch + 1-tap 3-channel BSM sunlight + 2-octave fast MS + 2D cirrus
 * (zero 3D detail/curl reads, zero multi-step light march, zero ground-bounce loop).
 */
export const CLOUD_IBL_WGSL = /* wgsl */ `
fn cloud_eval_ibl(
  camera_world: vec3f,
  direction: vec3f,
  trans_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> CloudOptics {
  let p = cloud_parameters;
  if (p.control.x <= 0.0 || direction.y < -0.02) {
    return cloud_identity();
  }
  let origin_planet = cloud_planet(camera_world, p);
  let r_base = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.x;
  let r_top = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.y;
  let cam_r = length(origin_planet);
  let hit_base = cloud_sphere(origin_planet, direction, r_base);
  let hit_top = cloud_sphere(origin_planet, direction, r_top);

  var t_start = 0.0;
  var t_end = 0.0;
  if (cam_r < r_base) {
    if (hit_base.y > 0.0 && hit_top.y > 0.0) {
      t_start = max(0.0, hit_base.y);
      t_end = min(hit_top.y, 65000.0);
    }
  } else if (cam_r > r_top) {
    if (hit_top.x > 0.0) {
      t_start = hit_top.x;
      t_end = min(select(hit_top.y, min(hit_base.x, hit_top.y), hit_base.x > 0.0), 65000.0);
    }
  } else {
    t_end = min(select(hit_top.y, min(hit_base.x, hit_top.y), hit_base.x > 0.0), 65000.0);
  }

  let has_layer1 = t_end > t_start + 1.0 && p.control.y > 1e-4;
  if (has_layer1) {
    // WickedEngine maxMarchingDistance cap prevents runaway step budgets at horizon grazing angles
    t_end = min(t_end, t_start + 34000.0);
  }
  let has_layer2 = p.shell_and_cirrus.w > 1e-4 && direction.y > 0.02;
  if (!has_layer1 && !has_layer2) {
    return cloud_identity();
  }

  let light_env = cloud_prepare_light_env(trans_lut, lut_sampler);
  let cos_theta = dot(direction, light_env.light_dir);
  let p0 = fog_hg_phase(clamp(p.lighting.z, 0.25, 0.85), cos_theta);
  let p1 = mix(CLOUD_INV_4PI, fog_hg_phase(clamp(p.lighting.z * 0.45, 0.1, 0.5), cos_theta), 0.45);
  let ms_scat = clamp(p.wind_shear.w, 0.0, 0.82);
  let ms_ext = clamp(p.lighting.w, 0.15, 0.85);
  let ms_scat2 = ms_scat * ms_scat;
  let ms_scat3 = ms_scat2 * ms_scat;
  let ms_ext2 = ms_ext * ms_ext;
  let ms_ext3 = ms_ext2 * ms_ext;
  let albedo = clamp(1.0 - p.irradiance_absorption.w, 0.5, 0.99);
  let ndotl_g = max(light_env.light_dir.y, 0.0);
  let ground_alb = p.ground_albedo_and_sky.rgb;
  let ground_bounce_base =
    (light_env.irr_base * (ndotl_g * ground_alb * (0.5 / CLOUD_PI)) +
      (light_env.sky_irr_hemi * (0.5 / CLOUD_PI)) * ground_alb) *
    p.cascade1_anchor.w;

  var accum_l = vec3f(0.0);
  var accum_t = 1.0;

  if (has_layer1) {
    const IBL_STEPS: u32 = 12u;
    let ds = (t_end - t_start) / f32(IBL_STEPS);
    for (var i = 0u; i < IBL_STEPS; i++) {
      if (accum_t <= 0.02) {
        break;
      }
      let sample_t = t_start + (f32(i) + 0.5) * ds;
      let pos_planet = origin_planet + direction * sample_t;
      // Coarse mip-2 density only: zero 32^3 detail erosion, zero 2D curl reads
      let s = cloud_sample_density(pos_planet, 2.0, 4.0, false);
      if (s.density > 1e-5) {
        let step_trans = exp(-min(s.density * ds, 30.0));
        // USGRF Pillar 1: 1-tap trilinear Cloud Light Grid (ambient + ground + intra-cloud lightning + tau_sun)
        // combined with real-time HG-Draine 4-octave phase matching CloudView!
        let lg = cloud_sample_light_grid(pos_planet, s.height_frac, light_env);
        let tau_sun = max(lg.a, 0.0);
        let local_irr = mix(light_env.irr_base, light_env.irr_top, clamp(s.height_frac, 0.0, 1.0));
        let direct = local_irr * (
          exp(-min(tau_sun, 30.0)) * p0 +
          ms_scat * exp(-min(tau_sun * ms_ext, 30.0)) * p1 +
          (ms_scat2 * exp(-min(tau_sun * ms_ext2, 30.0)) +
            ms_scat3 * exp(-min(tau_sun * ms_ext3, 30.0))) * CLOUD_INV_4PI
        );
        let env_and_flash = max(lg.rgb, vec3f(0.0));
        accum_l += accum_t * (1.0 - step_trans) * (albedo * (direct + env_and_flash));
        accum_t *= step_trans;
      }
    }
  }

  if (has_layer2 && accum_t > 0.02) {
    let cirrus = cloud_eval_cirrus(
      origin_planet,
      direction,
      140000.0,
      light_env.irr_cirrus,
      light_env.sky_irr_hemi,
      light_env.light_dir
    );
    accum_l += accum_t * cirrus.luminance;
    accum_t *= cirrus.transmittance.x;
  }

  return CloudOptics(max(accum_l, vec3f(0.0)), vec3f(clamp(accum_t, 0.0, 1.0)));
}
`;

/**
 * USGRF Pillar 1: View-independent 64x64x16 rgba16float (0.50 MiB) Cloud Light Grid compute shader.
 * Caches view-independent rgb = ambient sky + ground bounce + W6 intra-cloud lightning emission,
 * and a = optical depth tau_sun (local 4-step squared self-shadow + 3-cascade BSM macro-shadow).
 * Never pre-bakes view-dependent HG+Draine phase functions.
 */
export const CLOUD_LIGHT_GRID_COMPUTE_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${CLOUD_TYPES_WGSL}
@group(0) @binding(0) var<uniform> cloud_parameters: CloudParameters;
@group(0) @binding(1) var cloud_weather: texture_2d<f32>;
@group(0) @binding(2) var cloud_shape: texture_3d<f32>;
@group(0) @binding(3) var cloud_detail: texture_3d<f32>;
@group(0) @binding(4) var cloud_curl: texture_2d<f32>;
@group(0) @binding(5) var cloud_sampler: sampler;
@group(0) @binding(6) var cloud_irradiance: texture_2d<f32>;
@group(0) @binding(7) var cloud_bsm: texture_2d_array<f32>;
@group(0) @binding(8) var trans_lut: texture_2d<f32>;
@group(0) @binding(9) var lut_sampler: sampler;
@group(0) @binding(10) var output_light_grid: texture_storage_3d<rgba16float, write>;
${CLOUD_SOLAR_WGSL}
${CLOUD_DENSITY_WGSL}

fn cloud_lg_prepare_light_env() -> vec3f {
  let p = cloud_parameters;
  let sun_dir = normalize(p.sun_scattering.xyz);
  let use_moon = sun_dir.y < -0.05 && p.ambient_and_moon.w > 0.0;
  return select(sun_dir, normalize(p.ambient_and_moon.xyz), use_moon);
}

fn cloud_lg_eval_lightning(planet_m: vec3f) -> vec3f {
  let p = cloud_parameters;
  if (p.lightning_color_intensity.w <= 0.0 || p.lightning_pos_radius.w <= 1.0) {
    return vec3f(0.0);
  }
  let world_m = planet_m - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  let delta = p.lightning_pos_radius.xyz - world_m;
  let dist2 = dot(delta, delta);
  let r = p.lightning_pos_radius.w;
  if (dist2 >= r * r) {
    return vec3f(0.0);
  }
  let norm_d = sqrt(dist2) / r;
  let atten = 1.0 - norm_d * norm_d;
  return p.lightning_color_intensity.rgb * (p.lightning_color_intensity.w * atten * atten * CLOUD_INV_4PI);
}

@compute @workgroup_size(8, 8, 2)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_light_grid);
  if (any(id >= dims)) {
    return;
  }
  let p = cloud_parameters;
  if (p.control.x <= 0.0 || p.control.y <= 1e-4) {
    textureStore(output_light_grid, vec3i(id), vec4f(0.0));
    return;
  }

  let uvw = (vec3f(id) + vec3f(0.5)) / vec3f(dims);
  let half_ext = max(p.light_grid_origin_extent.w, 1000.0);
  let world_x = p.light_grid_origin_extent.x + (uvw.x * 2.0 - 1.0) * half_ext;
  let world_z = p.light_grid_origin_extent.z + (uvw.y * 2.0 - 1.0) * half_ext;
  let base_m = p.shell_and_cirrus.x;
  let top_m = max(p.shell_and_cirrus.y, base_m + 100.0);
  let alt_m = mix(base_m, top_m, uvw.z);
  let world_m = vec3f(world_x, alt_m, world_z);
  let planet_m = world_m + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);

  let sun_dir = normalize(p.sun_scattering.xyz);
  let use_moon = sun_dir.y < -0.05 && p.ambient_and_moon.w > 0.0;
  let light_dir = cloud_lg_prepare_light_env();

  // Compute physical irradiance + hemispherical sky ambient matching cloud_prepare_light_env
  let base_alt_km = base_m * 0.001;
  let top_alt_km = top_m * 0.001;
  let mid_alt_km = 0.5 * (base_alt_km + top_alt_km);
  let base_r = clamp(ATMOSPHERE_BOTTOM_RADIUS + base_alt_km, ATMOSPHERE_BOTTOM_RADIUS + 0.01, ATMOSPHERE_TOP_RADIUS);
  let mid_r = clamp(ATMOSPHERE_BOTTOM_RADIUS + mid_alt_km, ATMOSPHERE_BOTTOM_RADIUS + 0.01, ATMOSPHERE_TOP_RADIUS);
  let sun_cos = clamp(sun_dir.y, -1.0, 1.0);
  let base_h_sin = ATMOSPHERE_BOTTOM_RADIUS / base_r;
  let base_h_cos = -sqrt(max(1.0 - base_h_sin * base_h_sin, 0.0));
  let base_sun_hor = smoothstep(-base_h_sin * 0.004675, base_h_sin * 0.004675, sun_cos - base_h_cos);
  let sun_scale = p.irradiance_absorption.rgb * ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
  var irr_base = sun_scale * textureSampleLevel(trans_lut, lut_sampler, atmosphere_transmittance_uv(base_r, sun_cos), 0.0).rgb * base_sun_hor;

  let alt_u = atmosphere_unit_coord(mid_alt_km / max(ATMOSPHERE_TOP_RADIUS - ATMOSPHERE_BOTTOM_RADIUS, 1.0), 16.0);
  let sun_irr_uv = vec2f(atmosphere_unit_coord(sun_cos * 0.5 + 0.5, 64.0), alt_u);
  var sky_irr_hemi = textureSampleLevel(cloud_irradiance, lut_sampler, sun_irr_uv, 0.0).rgb *
    ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;

  if (p.ambient_and_moon.w > 0.0) {
    let moon_cos = clamp(p.ambient_and_moon.y, -1.0, 1.0);
    let mid_h_sin = ATMOSPHERE_BOTTOM_RADIUS / mid_r;
    let mid_h_cos = -sqrt(max(1.0 - mid_h_sin * mid_h_sin, 0.0));
    let moon_hor = smoothstep(-mid_h_sin * 0.00455, mid_h_sin * 0.00455, moon_cos - mid_h_cos);
    if (moon_hor > 0.0) {
      let m_trans = textureSampleLevel(trans_lut, lut_sampler, atmosphere_transmittance_uv(mid_r, moon_cos), 0.0).rgb * moon_hor;
      let lunar_scale = ATMOSPHERE_LUNAR_BASE_SCALE * ATMOSPHERE_LUNAR_SPECTRUM_TINT * p.ambient_and_moon.w;
      irr_base += sun_scale * lunar_scale * m_trans;
      let moon_irr_uv = vec2f(atmosphere_unit_coord(moon_cos * 0.5 + 0.5, 64.0), alt_u);
      sky_irr_hemi += textureSampleLevel(cloud_irradiance, lut_sampler, moon_irr_uv, 0.0).rgb *
        ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE * lunar_scale;
    }
  }
  sky_irr_hemi = max(sky_irr_hemi, vec3f(0.0));

  // 1. View-independent 4-step squared self-shadow march + 3-cascade BSM macro optical depth -> tau_sun
  let steps = u32(clamp(p.lighting.x, 3.0, 6.0));
  let shadow_len = max(p.lighting.y, 600.0);
  let r_base = CLOUD_PLANET_RADIUS_M + base_m;
  let r_top = CLOUD_PLANET_RADIUS_M + top_m;
  var tau_base = 0.0;
  var lod_off = 0.5;
  let inv_n = 1.0 / f32(steps);
  for (var s = 0u; s < steps; s++) {
    let f0 = f32(s) * inv_n;
    let f1 = f32(s + 1u) * inv_n;
    let t0 = f0 * f0;
    let t1 = f1 * f1;
    let delta = t1 - t0;
    let t_mid = t0 + delta * 0.5;
    let sample_p = planet_m + light_dir * (shadow_len * t_mid);
    let r = length(sample_p);
    if (r < r_base || r > r_top) {
      break;
    }
    let sample_s = cloud_sample_density(sample_p, max(0.85 + lod_off, 1.0), 4.0, false);
    tau_base += sample_s.density * (delta * shadow_len);
    lod_off += 0.5;
  }
  if (!use_moon) {
    let far_world_m = (planet_m + light_dir * (shadow_len + 600.0)) - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
    tau_base += cloud_bsm_macro_tau_fast(far_world_m) * 0.55;
  }

  // 2. View-independent sky ambient + Lambertian ground bounce + W6 intra-cloud lightning volume emission
  let h = uvw.z;
  let top_contrib = clamp(p.light_z.w + h, 0.0, 1.0);
  let cool_base = mix(vec3f(0.88, 0.95, 1.12), vec3f(1.0), smoothstep(0.0, 0.45, h));
  var env_lum = top_contrib * cool_base * (sky_irr_hemi * CLOUD_INV_2PI);

  if (p.cascade1_anchor.w > 1e-4 && h < 0.72) {
    let height_to_bottom = max(alt_m - base_m, 0.0);
    let contrib_len = min(4000.0, height_to_bottom);
    var tau_down = 0.0;
    if (contrib_len > 20.0) {
      let gs = cloud_sample_density(planet_m + vec3f(0.0, -contrib_len * 0.45, 0.0), 1.85, 4.0, false);
      tau_down = gs.density * contrib_len;
    }
    let ndotl = max(light_dir.y, 0.0);
    let ground_iso_transfer = ndotl * (p.ground_albedo_and_sky.rgb / CLOUD_PI) * (2.0 * CLOUD_PI * CLOUD_INV_4PI);
    let sun_bounce = irr_base * ground_iso_transfer;
    let sky_bounce = (sky_irr_hemi / CLOUD_PI) * p.ground_albedo_and_sky.rgb * 0.5;
    env_lum += (sun_bounce + sky_bounce) * exp(-min(tau_down, 25.0)) * p.cascade1_anchor.w;
  }

  env_lum += cloud_lg_eval_lightning(planet_m);
  textureStore(
    output_light_grid,
    vec3i(id),
    vec4f(clamp(env_lum, vec3f(0.0), vec3f(65000.0)), clamp(tau_base, 0.0, 40.0))
  );
}
`;
