/**
 * W3 RDR2 / MSFS / Nubis-style Volumetric Clouds & Analytical 2D High-Altitude Cirrus WGSL.
 *
 * Key physics & architecture (docs/design/eengine-dynamic-sky-weather-2026-12.md §3.3):
 * - 4-channel GPU-baked Nubis noise (128^3 Perlin-Worley + 3x Worley, 32^3 Worley erosion, 128^2 2D Curl, 512^2 WeatherMap)
 * - 2-Cascade rgba16float Beer Shadow Map (BSM) for ground, mountains, IBL, GI, and W2 FogView cloud-gap rays
 * - Coarse-to-fine empty-space skipping state machine (2.5x empty stride, detail-free sun light steps)
 * - Jendersie & d'Eon (SIGGRAPH 2023) HG-Draine Mie phase + 3-octave energy-conserving multiple scattering
 * - Cool sky fill + warm sunlit ground bounce on cloud bases (eliminating muddy grey underbellies)
 * - Analytical 2D high-altitude Cirrus (9.5-11 km) + pre-allocated W6 intra-cloud lightning flash slot
 * - Direct GlobalWindField advection + single post-loop AerialPerspective lookup at t_mean (Anchor A3/A4)
 */
import { HG_DRAINE_PHASE_WGSL } from "./atmosphere/height_fog.js";

export const CLOUD_PARAMETERS_BYTES = 288;

export const CLOUD_TYPES_WGSL = /* wgsl */ `
struct CloudParameters {
  // x: enabled (0/1), y: coverage (0..1), z: time_seconds, w: world_to_km (default 0.001)
  control: vec4f,
  // xyz: sun_direction_world, w: density_scale (1/m extinction scale)
  sun_scattering: vec4f,
  // rgb: sun_irradiance, w: absorption_ratio (0..0.3)
  irradiance_absorption: vec4f,
  // x: cloud_base_m, y: cloud_top_m, z: cirrus_altitude_m, w: cirrus_coverage (0..1)
  shell_and_cirrus: vec4f,
  // x: cloud_type_bias (0..1), y: erosion_strength (0..1), z: curl_strength (0..1), w: shape_tile_m
  shaping: vec4f,
  // x: detail_tile_m, y: weather_tile_m, z: wind_advect_x_m, w: wind_advect_z_m
  detail_and_wind: vec4f,
  // x: wind_dir_x, y: wind_dir_z, z: wind_shear_m, w: multi_scatter_boost
  wind_shear: vec4f,
  // x: sun_light_steps (4..6), y: self_shadow_dist_m, z: phase_g, w: silver_lining_boost
  lighting: vec4f,
  // x: max_steps (32..64), y: empty_step_mult (2.5), z: jitter_mode (0/1/2), w: upsample_reactive (0..1)
  march: vec4f,
  // xyz: bsm_light_x, w: cascade0_extent_m
  light_x: vec4f,
  // xyz: bsm_light_y, w: cascade1_extent_m
  light_y: vec4f,
  // xyz: bsm_light_z, w: sky_occlusion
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
};

struct CloudOptics {
  luminance: vec3f,
  transmittance: vec3f,
};

const CLOUD_PLANET_RADIUS_M: f32 = 6360000.0;
const CLOUD_PI: f32 = 3.141592653589793;
const CLOUD_INV_4PI: f32 = 0.07957747154594767;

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
  return world * (parameters.control.w * 1000.0) + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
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

fn cloud_remap(v: f32, lo: f32, hi: f32) -> f32 {
  return clamp((v - lo) / max(hi - lo, 1e-6), 0.0, 1.0);
}
`;

/**
 * 2-Cascade rgba16float Beer Shadow Map (BSM) sampling WGSL.
 * Only requires 2 bindings (`cloud_parameters` + `cloud_bsm`), using 4-tap manual bilinear
 * textureLoad so OpaqueDirectionalLight, NativeSurface, FogView, and GI need 0 extra samplers.
 *
 * BSM texel layout (rgba16float):
 * - R: total column optical depth (tau_total)
 * - G: sun-ray entry distance from light plane (km)
 * - B: mean extinction (1/m)
 * - A: normalized cloud canopy coverage [0..1]
 */
export const CLOUD_SOLAR_WGSL = /* wgsl */ `
fn cloud_bsm_sample_cascade(pos_m: vec3f, cascade: u32) -> vec4f {
  let p = cloud_parameters;
  let anchor = select(p.cascade0_anchor.xyz, p.cascade1_anchor.xyz, cascade > 0u);
  let extent = select(p.light_x.w, p.light_y.w, cascade > 0u);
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
  let layer = i32(cascade);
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
    let blend = smoothstep(ext0 * 0.78, ext0 * 0.95, d0);
    if (blend > 0.0) {
      let s1 = cloud_bsm_sample_cascade(pos_m, 1u);
      return mix(s0, s1, blend);
    }
    return s0;
  }
  return cloud_bsm_sample_cascade(pos_m, 1u);
}

// Direct sunlight cloud transmittance for ground, mountains, OpaqueDirectionalLight,
// NativeSurface, GI, and W2 FogView volumetric cloud-gap God Rays (云隙光).
fn cloud_solar_world(world: vec3f) -> f32 {
  let p = cloud_parameters;
  if (p.control.x <= 0.0) {
    return 1.0;
  }
  let pos_m = world * (p.control.w * 1000.0);
  // Points above the cloud top receive unobstructed sunlight.
  if (pos_m.y >= p.shell_and_cirrus.y) {
    return 1.0;
  }
  let bsm = cloud_bsm_query(pos_m);
  let tau = max(bsm.r, 0.0) * p.cascade0_anchor.w;
  // Smooth height interpolation when receiver sits inside the cloud altitude band (e.g. tall peaks).
  let height_frac = clamp(
    (p.shell_and_cirrus.y - pos_m.y) / max(p.shell_and_cirrus.y - p.shell_and_cirrus.x, 1.0),
    0.0,
    1.0
  );
  return exp(-tau * height_frac);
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
${CLOUD_DENSITY_AND_LIGHTING_WGSL}
`;
}

/**
 * Pure density evaluation WGSL (zero atmosphere/irradiance dependencies — safe for BSM compute pass).
 */
export const CLOUD_DENSITY_WGSL = /* wgsl */ `
struct CloudSample {
  density: f32,
  height_frac: f32,
  coverage: f32,
  cloud_type: f32,
};

fn cloud_height_gradient(h: f32, cloud_type: f32, top_mod: f32) -> f32 {
  let max_h = clamp(mix(0.32, 1.0, top_mod), 0.22, 1.0);
  if (h <= 0.0 || h >= max_h) {
    return 0.0;
  }
  let hn = h / max_h;
  // Crisp flat condensation level at cloud base with billowing rounded upper turrets
  let stratus = smoothstep(0.0, 0.045, hn) * smoothstep(0.45, 0.22, hn);
  let stratocumulus = smoothstep(0.0, 0.055, hn) * smoothstep(0.84, 0.46, hn);
  let cumulus = smoothstep(0.0, 0.045, hn) * smoothstep(1.0, 0.64, hn);
  let low_blend = mix(stratus, stratocumulus, clamp(cloud_type * 2.0, 0.0, 1.0));
  return mix(low_blend, cumulus, clamp(cloud_type * 2.0 - 1.0, 0.0, 1.0));
}

// Evaluates 4-channel Nubis cloud density at planet-centered position (meters).
// When with_detail == false (coarse empty-space skip & sun self-shadow steps), skips 2D Curl & 32^3 Detail.
fn cloud_sample_density(
  planet_m: vec3f,
  shape_mip: f32,
  detail_mip: f32,
  with_detail: bool
) -> CloudSample {
  let p = cloud_parameters;
  var out = CloudSample(0.0, 0.0, 0.0, 0.5);
  if (p.control.x <= 0.0 || p.control.y <= 1e-4) {
    return out;
  }
  let alt_m = length(planet_m) - CLOUD_PLANET_RADIUS_M;
  let base_m = p.shell_and_cirrus.x;
  let top_m = p.shell_and_cirrus.y;
  if (alt_m <= base_m || alt_m >= top_m) {
    return out;
  }
  let h = (alt_m - base_m) / max(top_m - base_m, 1.0);
  out.height_frac = h;

  let local = planet_m - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  let wind_advect = p.detail_and_wind.zw;
  let weather_tile = max(p.detail_and_wind.y, 1000.0);
  let weather_uv = (local.xz - wind_advect) / weather_tile;
  let weather = textureSampleLevel(cloud_weather, cloud_sampler, weather_uv, 0.0);

  // Remap synoptic weather map against user global coverage [0..1]
  let cov_threshold = 1.0 - p.control.y;
  let eff_cov = cloud_remap(weather.r, cov_threshold * 0.85, clamp(cov_threshold * 0.85 + 0.52, 0.12, 1.0));
  if (eff_cov <= 1e-4) {
    return out;
  }
  let cloud_type = clamp(mix(weather.g, p.shaping.x, 0.55), 0.0, 1.0);
  let height_grad = cloud_height_gradient(h, cloud_type, weather.b);
  if (height_grad <= 1e-4) {
    return out;
  }

  out.coverage = eff_cov;
  out.cloud_type = cloud_type;

  // Altitude wind shear tilts cloud tops naturally downwind
  let shear_offset = p.wind_shear.xy * (h * p.wind_shear.z);
  let shape_tile = max(p.shaping.w, 1000.0);
  let sample_pos = vec3f(
    local.x - wind_advect.x + shear_offset.x,
    alt_m - base_m,
    local.z - wind_advect.y + shear_offset.y
  );
  let shape_uvw = sample_pos / shape_tile;
  let shape_tex = textureSampleLevel(cloud_shape, cloud_sampler, shape_uvw, max(shape_mip, 0.0));

  // Nubis 4-channel Perlin-Worley + 3-octave Worley billow carving (positive carve threshold creates dramatic cauliflower relief)
  let low_freq_fbm = shape_tex.g * 0.625 + shape_tex.b * 0.25 + shape_tex.a * 0.125;
  let base_shape = cloud_remap(shape_tex.r, (1.0 - low_freq_fbm) * 0.56, 1.0);
  var base_cloud = cloud_remap(base_shape * height_grad, 1.0 - eff_cov, 1.0);
  if (base_cloud <= 1e-4) {
    return out;
  }

  if (with_detail && p.shaping.y > 1e-3 && detail_mip < 3.6) {
    let detail_tile = max(p.detail_and_wind.x, 200.0);
    var detail_pos = sample_pos;
    if (p.shaping.z > 1e-3) {
      let curl = textureSampleLevel(cloud_curl, cloud_sampler, sample_pos.xz / (detail_tile * 1.5), 0.0).rg * 2.0 - 1.0;
      let curl_amp = p.shaping.z * detail_tile * 0.22 * (1.0 - h * 0.55);
      detail_pos = vec3f(detail_pos.x + curl.x * curl_amp, detail_pos.y, detail_pos.z + curl.y * curl_amp);
    }
    let detail_tex = textureSampleLevel(cloud_detail, cloud_sampler, detail_pos / detail_tile, max(detail_mip, 0.0));
    let high_freq_fbm = detail_tex.r * 0.625 + detail_tex.g * 0.25 + detail_tex.b * 0.125;
    // Wispy bottom, crisp sculpted cauliflower turrets toward cloud top
    let high_freq_mod = mix(high_freq_fbm, 1.0 - high_freq_fbm, clamp(h * 3.2, 0.0, 1.0));
    let lod_fade = 1.0 - smoothstep(2.0, 3.6, detail_mip);
    let erode = high_freq_mod * p.shaping.y * 0.62 * lod_fade;
    base_cloud = cloud_remap(base_cloud, erode, 1.0);
  }

  // Height-dependent liquid-water content: crisp flat condensation base + dense sculpted upper billows
  let density_profile = smoothstep(0.0, 0.07, h) * mix(0.92, 1.22, h);
  out.density = pow(clamp(base_cloud * density_profile, 0.0, 1.0), 1.05) * p.sun_scattering.w;
  return out;
}
`;

/**
 * Nubis 4-channel density evaluation, HG-Draine + 3-octave multi-scattering,
 * cool-blue/warm-ground ambient, W6 intra-cloud lightning slot, and 2D high-altitude Cirrus.
 */
export const CLOUD_DENSITY_AND_LIGHTING_WGSL = /* wgsl */ `
${HG_DRAINE_PHASE_WGSL}
${CLOUD_DENSITY_WGSL}

// 3-octave energy-conserving multiple scattering with Jendersie & d'Eon (2023) HG-Draine phase.
// Produces MSFS-style bright silver linings and luminous cream cloud volumes (zero grey collapse).
fn cloud_eval_multi_scatter(tau_sun: f32, cos_theta: f32, g: f32, ms_boost: f32, silver_boost: f32) -> f32 {
  let p0 = fog_hg_draine_phase(cos_theta, g);
  let p1 = fog_hg_phase(g * 0.48, cos_theta);
  let p2 = mix(fog_hg_phase(g * 0.18, cos_theta), CLOUD_INV_4PI, 0.65);

  // Subtle forward silver-lining boost tightly aligned around sun direction
  let silver = p0 * (1.0 + silver_boost * smoothstep(0.65, 0.995, cos_theta));
  let oct0 = exp(-tau_sun) * silver;
  let oct1 = 0.65 * exp(-tau_sun * 0.34) * p1 * ms_boost;
  let oct2 = 0.45 * exp(-tau_sun * 0.12) * p2 * ms_boost;
  return oct0 + oct1 + oct2;
}

// Sun self-shadow light march (4-6 exponentially spaced steps + 1 far step).
// First 2 near steps sample 32^3 detail erosion for crisp 3D cauliflower crevice relief!
fn cloud_march_sun_tau(planet_m: vec3f, light_dir: vec3f, shape_mip: f32) -> f32 {
  let p = cloud_parameters;
  let steps = u32(clamp(p.lighting.x, 3.0, 6.0));
  let total_dist = max(p.lighting.y, 400.0);
  let denom = exp2(f32(steps)) - 1.0;
  var step_len = total_dist / max(denom, 1.0);
  var dist = 0.0;
  var tau = 0.0;
  for (var i = 0u; i < steps; i++) {
    let sample_p = planet_m + light_dir * (dist + step_len * 0.5);
    let use_detail = i < 2u;
    let s = cloud_sample_density(sample_p, shape_mip + f32(i) * 0.3, 0.6 + f32(i) * 0.5, use_detail);
    tau += s.density * step_len;
    dist += step_len;
    step_len *= 2.0;
  }
  // +1 far macro self-shadow probe (2.2 km ahead) for dramatic anvil & neighboring bank shadows
  let far_p = planet_m + light_dir * (dist + 1200.0);
  let far_s = cloud_sample_density(far_p, shape_mip + 2.0, 4.0, false);
  tau += far_s.density * 1400.0 * 0.55;
  return tau;
}

// Computes direct + multi-scatter + cool sky + warm ground bounce + W6 lightning in-scattering.
fn cloud_eval_lighting(
  planet_m: vec3f,
  view_dir: vec3f,
  sample: CloudSample,
  sun_irr: vec3f,
  sky_irr: vec3f,
  light_dir: vec3f,
  shape_mip: f32
) -> vec3f {
  let p = cloud_parameters;
  let cos_theta = dot(view_dir, light_dir);
  let tau_sun = cloud_march_sun_tau(planet_m, light_dir, shape_mip);
  let scatter = cloud_eval_multi_scatter(
    tau_sun,
    cos_theta,
    clamp(p.lighting.z, 0.3, 0.92),
    max(p.wind_shear.w, 0.2),
    max(p.lighting.w, 0.0)
  );

  // Balanced Beer-Powder micro-shadowing: sculpts crevices without collapsing shadow sides to muddy charcoal
  let powder = mix(1.0 - 0.38 * exp(-tau_sun * 1.8 - sample.density * 140.0), 1.0, smoothstep(0.10, 0.80, cos_theta));
  var radiance = sun_irr * (scatter * powder);

  // Upward sky visibility & luminous cool-blue sky fill on cloud bases (RDR2 / MSFS anti-muddy-grey fill)
  let h = sample.height_frac;
  let up_factor = mix(0.32, 1.0, pow(clamp(h, 0.0, 1.0), 0.62));
  let sky_occ = exp(-sample.density * 110.0 * (1.0 - h) * p.light_z.w);
  let top_sky = sky_irr * (CLOUD_INV_4PI * 1.45 * up_factor * sky_occ);
  let cool_base_fill = sky_irr * vec3f(0.76, 0.90, 1.26) * (CLOUD_INV_4PI * 0.50 * (1.0 - h * 0.50));
  radiance += top_sky + cool_base_fill;

  // Warm sunlit ground bounce illuminating cloud undersides
  let sun_elev = max(p.sun_scattering.y, 0.0);
  let ground_light = (sun_irr * sun_elev + sky_irr * 0.35) * p.ground_albedo_and_sky.rgb;
  let ground_bounce = ground_light * (CLOUD_INV_4PI * 1.4 * p.cascade1_anchor.w * (1.0 - h * 0.75));
  radiance += ground_bounce;

  // Pre-allocated W6 intra-cloud lightning flash slot (intensity == 0 => zero runtime work)
  if (p.lightning_color_intensity.w > 0.0 && p.lightning_pos_radius.w > 1.0) {
    let world_m = planet_m - vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
    let delta = p.lightning_pos_radius.xyz - world_m;
    let dist2 = dot(delta, delta);
    let r = p.lightning_pos_radius.w;
    if (dist2 < r * r) {
      let norm_d = sqrt(dist2) / r;
      let atten = (1.0 - norm_d * norm_d);
      radiance += p.lightning_color_intensity.rgb * (p.lightning_color_intensity.w * atten * atten * CLOUD_INV_4PI);
    }
  }

  let albedo = clamp(1.0 - p.irradiance_absorption.w, 0.5, 1.0);
  return max(radiance * albedo, vec3f(0.0));
}

// Analytical 2D high-altitude Cirrus layer (9.5-11 km ice crystal wisps, ~0.02 ms).
fn cloud_eval_cirrus(
  origin_planet: vec3f,
  view_dir: vec3f,
  max_dist_m: f32,
  sun_irr: vec3f,
  sky_irr: vec3f,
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
  // High-altitude jet stream drifts ~1.4x faster than low cumulus
  let wind_advect = p.detail_and_wind.zw * 1.4;
  let weather_tile = max(p.detail_and_wind.y, 1000.0) * 1.35;
  let uv0 = (hit_local.xz - wind_advect) / weather_tile;
  let curl = textureSampleLevel(cloud_curl, cloud_sampler, uv0 * 2.2, 0.0).rg * 2.0 - 1.0;
  let uv1 = uv0 + curl * 0.045;
  let c0 = textureSampleLevel(cloud_weather, cloud_sampler, uv1, 0.0).a;
  let c1 = textureSampleLevel(cloud_weather, cloud_sampler, uv1 * 2.35 + vec2f(0.37, 0.19), 0.0).a;
  let raw_cirrus = c0 * 0.68 + c1 * 0.32;
  let thr = 1.0 - cirrus_cov;
  let density = cloud_remap(raw_cirrus, thr * 0.82, clamp(thr * 0.82 + 0.42, 0.15, 1.0)) * cirrus_cov;
  if (density <= 1e-4) {
    return cloud_identity();
  }
  // Smooth horizon distance fade so cirrus melts gracefully into distant sky haze
  let horizon_fade = smoothstep(0.015, 0.14, view_dir.y) * smoothstep(175000.0, 55000.0, t);
  let tau = density * 0.52 * horizon_fade;
  let trans = exp(-tau);
  let cos_theta = dot(view_dir, light_dir);
  let phase = mix(fog_hg_draine_phase(cos_theta, 0.72), CLOUD_INV_4PI, 0.35);
  let in_light = sun_irr * (phase * 1.65) + sky_irr * (CLOUD_INV_4PI * 1.25);
  return CloudOptics(max(in_light * (1.0 - trans), vec3f(0.0)), vec3f(trans));
}

struct CloudRayResult {
  luminance: vec3f,
  transmittance: f32,
  mean_depth_m: f32,
  cloud_hit: bool,
};

// Coarse-to-fine empty-space skipping screen-space volumetric cloud + 2D cirrus march.
// Zero 3D atmosphere sampling inside the loop; caller applies 1x AerialPerspective at mean_depth_m.
fn cloud_march_ray(
  origin_planet: vec3f,
  view_dir: vec3f,
  max_dist_m: f32,
  jitter_01: f32,
  pixel_rad: f32,
  trans_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> CloudRayResult {
  let p = cloud_parameters;
  var res = CloudRayResult(vec3f(0.0), 1.0, max_dist_m, false);
  if (p.control.x <= 0.0) {
    return res;
  }

  // Determine active light direction (smooth solar-to-lunar night handoff matching W1).
  let sun_dir = normalize(p.sun_scattering.xyz);
  let use_moon = sun_dir.y < -0.05 && p.ambient_and_moon.w > 0.0;
  let light_dir = select(sun_dir, normalize(p.ambient_and_moon.xyz), use_moon);

  // Pre-evaluate solar/lunar irradiance at cloud base & top altitudes (2x 2D LUT fetches outside loop)
  // so low-sun golden-hour clouds get warm sunlit tops and deeper twilight bases.
  let base_alt_km = p.shell_and_cirrus.x * 0.001;
  let top_alt_km = p.shell_and_cirrus.y * 0.001;
  let mid_alt_km = 0.5 * (base_alt_km + top_alt_km);
  let base_r = clamp(ATMOSPHERE_BOTTOM_RADIUS + base_alt_km, ATMOSPHERE_BOTTOM_RADIUS + 0.01, ATMOSPHERE_TOP_RADIUS);
  let top_r = clamp(ATMOSPHERE_BOTTOM_RADIUS + top_alt_km, ATMOSPHERE_BOTTOM_RADIUS + 0.01, ATMOSPHERE_TOP_RADIUS);
  let mid_r = 0.5 * (base_r + top_r);
  let sun_cos = clamp(sun_dir.y, -1.0, 1.0);
  let base_h_sin = ATMOSPHERE_BOTTOM_RADIUS / base_r;
  let base_h_cos = -sqrt(max(1.0 - base_h_sin * base_h_sin, 0.0));
  let base_sun_hor = smoothstep(-base_h_sin * 0.004675, base_h_sin * 0.004675, sun_cos - base_h_cos);
  let top_h_sin = ATMOSPHERE_BOTTOM_RADIUS / top_r;
  let top_h_cos = -sqrt(max(1.0 - top_h_sin * top_h_sin, 0.0));
  let top_sun_hor = smoothstep(-top_h_sin * 0.004675, top_h_sin * 0.004675, sun_cos - top_h_cos);
  let sun_trans_base = textureSampleLevel(trans_lut, lut_sampler, atmosphere_transmittance_uv(base_r, sun_cos), 0.0).rgb * base_sun_hor;
  let sun_trans_top = textureSampleLevel(trans_lut, lut_sampler, atmosphere_transmittance_uv(top_r, sun_cos), 0.0).rgb * top_sun_hor;
  let sun_scale = p.irradiance_absorption.rgb * ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
  var light_irr_base = sun_scale * sun_trans_base;
  var light_irr_top = sun_scale * sun_trans_top;

  if (p.ambient_and_moon.w > 0.0) {
    let horizon_sin = ATMOSPHERE_BOTTOM_RADIUS / mid_r;
    let horizon_cos = -sqrt(max(1.0 - horizon_sin * horizon_sin, 0.0));
    let moon_cos = clamp(p.ambient_and_moon.y, -1.0, 1.0);
    let moon_hor = smoothstep(-horizon_sin * 0.00455, horizon_sin * 0.00455, moon_cos - horizon_cos);
    if (moon_hor > 0.0) {
      let m_uv = atmosphere_transmittance_uv(mid_r, moon_cos);
      let m_trans = textureSampleLevel(trans_lut, lut_sampler, m_uv, 0.0).rgb * moon_hor;
      // Match W1 Hillaire lunar scattering luminance scale so moonlit clouds stay in physical equilibrium with night sky.
      let lunar_irr = vec3f(0.26, 0.38, 0.64) * p.ambient_and_moon.w * m_trans *
        ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
      light_irr_base += lunar_irr;
      light_irr_top += lunar_irr;
    }
  }
  let light_irr = 0.5 * (light_irr_base + light_irr_top);

  let irr_uv = vec2f(
    atmosphere_unit_coord(sun_cos * 0.5 + 0.5, 64.0),
    atmosphere_unit_coord(mid_alt_km / max(ATMOSPHERE_TOP_RADIUS - ATMOSPHERE_BOTTOM_RADIUS, 1.0), 16.0)
  );
  var sky_irr = textureSampleLevel(cloud_irradiance, lut_sampler, irr_uv, 0.0).rgb *
    ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE * 2.8;
  // Subtle moonlit ambient sky light at night
  if (p.ambient_and_moon.w > 0.0) {
    let m_elev = smoothstep(-0.08, 0.15, p.ambient_and_moon.y);
    sky_irr += vec3f(0.036, 0.058, 0.115) * (p.ambient_and_moon.w * m_elev);
  }

  // Intersect ray with planetary cumulus shell [base_m, top_m]
  let r_base = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.x;
  let r_top = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.y;
  let cam_r = length(origin_planet);
  let hit_base = cloud_sphere(origin_planet, view_dir, r_base);
  let hit_top = cloud_sphere(origin_planet, view_dir, r_top);
  let hit_ground = cloud_sphere(origin_planet, view_dir, CLOUD_PLANET_RADIUS_M);

  var ray_limit = min(max_dist_m, 90000.0);
  if (hit_ground.x > 0.0) {
    ray_limit = min(ray_limit, hit_ground.x);
  }

  var t_start = 0.0;
  var t_end = 0.0;
  if (cam_r < r_base) {
    // Camera below cloud layer (standard ground/mountain/aircraft below base)
    if (hit_base.y <= 0.0 || hit_top.y <= 0.0) {
      t_end = 0.0;
    } else {
      t_start = max(0.0, hit_base.y);
      t_end = min(hit_top.y, ray_limit);
    }
  } else if (cam_r > r_top) {
    // Camera above cloud top
    if (hit_top.x > 0.0) {
      t_start = hit_top.x;
      t_end = select(hit_top.y, min(hit_base.x, hit_top.y), hit_base.x > 0.0);
      t_end = min(t_end, ray_limit);
    }
  } else {
    // Camera inside cloud band altitude (e.g. very high alpine peak)
    t_start = 0.0;
    t_end = select(hit_top.y, min(hit_base.x, hit_top.y), hit_base.x > 0.0);
    t_end = min(t_end, ray_limit);
  }

  var accum_l = vec3f(0.0);
  var accum_t = 1.0;
  var depth_weighted = 0.0;
  var depth_weight_sum = 0.0;

  if (t_end > t_start + 1.0 && p.control.y > 1e-4) {
    let span = t_end - t_start;
    let max_steps = u32(clamp(p.march.x, 16.0, 96.0));
    // Distance-adaptive step sizing: 2x finer steps on near/mid clouds at grazing horizon angles
    // while normalized by log(1 + k*span) so max_steps still traverses the full shell cleanly.
    let step_k = 0.00004;
    let fine_step_base = max(log(1.0 + step_k * span) / (step_k * f32(max_steps)), 40.0);
    let coarse_mult = clamp(p.march.y, 1.5, 4.0);
    let shape_tile = max(p.shaping.w, 1000.0);
    let detail_tile = max(p.detail_and_wind.x, 200.0);

    var t = t_start + fine_step_base * jitter_01;
    var coarse = true;
    var zero_streak = 0u;
    var iter = 0u;
    let max_iters = max_steps + 24u;

    loop {
      if (t >= t_end || accum_t <= 0.005 || iter >= max_iters) {
        break;
      }
      iter++;

      let fine_step = fine_step_base * (1.0 + step_k * max(t - t_start, 0.0));
      let ds = select(fine_step, fine_step * coarse_mult, coarse);
      let step_len = min(ds, t_end - t);
      let sample_t = t + step_len * 0.5;
      let pos_planet = origin_planet + view_dir * sample_t;

      // Per-pixel footprint mip selection (uses crisp sub-footprint bias so cauliflower turrets stay razor sharp!)
      let footprint_m = sample_t * max(pixel_rad * 0.45, 0.0003);
      let shape_mip = clamp(log2(max(footprint_m * 128.0 / shape_tile, 1.0)), 0.0, 4.0);
      let detail_mip = clamp(log2(max(footprint_m * 32.0 / detail_tile, 1.0)), 0.0, 3.0);

      if (coarse) {
        let coarse_s = cloud_sample_density(pos_planet, shape_mip, 4.0, false);
        if (coarse_s.density > 1e-5) {
          // Hit cloud boundary: back up one coarse step and switch to full fine mode!
          coarse = false;
          zero_streak = 0u;
          t = max(t_start, t - fine_step * (coarse_mult - 0.5));
          continue;
        }
        t += step_len;
      } else {
        let fine_s = cloud_sample_density(pos_planet, shape_mip, detail_mip, true);
        if (fine_s.density > 1e-5) {
          zero_streak = 0u;
          res.cloud_hit = true;
          let sigma_t = fine_s.density;
          let step_trans = exp(-min(sigma_t * step_len, 40.0));
          let local_light_irr = mix(light_irr_base, light_irr_top, clamp(fine_s.height_frac, 0.0, 1.0));
          let in_light = cloud_eval_lighting(
            pos_planet,
            view_dir,
            fine_s,
            local_light_irr,
            sky_irr,
            light_dir,
            shape_mip
          );
          // Energy-conserving analytical step integration (Hillaire 2015 / Schneider)
          let step_scatter = in_light * (1.0 - step_trans);
          let contribution_w = accum_t * (1.0 - step_trans);
          accum_l += accum_t * step_scatter;
          accum_t *= step_trans;
          depth_weighted += sample_t * contribution_w;
          depth_weight_sum += contribution_w;
        } else {
          zero_streak++;
          if (zero_streak >= 3u) {
            coarse = true;
          }
        }
        t += step_len;
      }
    }
  }

  // Analytical 2D High-Altitude Cirrus (9.5-11 km) composited behind lower cumulus
  if (accum_t > 0.01 && p.shell_and_cirrus.w > 1e-4) {
    let cirrus = cloud_eval_cirrus(origin_planet, view_dir, max_dist_m, light_irr, sky_irr, light_dir);
    let c_alpha = 1.0 - cirrus.transmittance.x;
    if (c_alpha > 1e-4) {
      res.cloud_hit = true;
      accum_l += accum_t * cirrus.luminance;
      let cirrus_dist = clamp(
        (max(p.shell_and_cirrus.z, 8000.0) - (cam_r - CLOUD_PLANET_RADIUS_M)) / max(view_dir.y, 0.05),
        5000.0,
        140000.0
      );
      let cw = accum_t * c_alpha;
      depth_weighted += cirrus_dist * cw;
      depth_weight_sum += cw;
      accum_t *= cirrus.transmittance.x;
    }
  }

  // Smooth horizon attenuation beyond 55 km so clouds dissolve organically into distant aerial haze
  let mean_depth = select(max_dist_m, depth_weighted / max(depth_weight_sum, 1e-6), depth_weight_sum > 1e-5);
  if (res.cloud_hit && mean_depth > 48000.0) {
    let fade = smoothstep(88000.0, 48000.0, mean_depth);
    accum_l *= fade;
    accum_t = mix(1.0, accum_t, fade);
  }

  res.luminance = max(accum_l, vec3f(0.0));
  res.transmittance = clamp(accum_t, 0.0, 1.0);
  res.mean_depth_m = mean_depth;
  return res;
}
`;

/**
 * Lightweight IBL cloud ray evaluator (for PhysicalSkyIblResources octahedral radiance pass).
 * Uses coarse-only march + 2D cirrus for blazing 6-stage IBL sky updates.
 */
export const CLOUD_IBL_WGSL = /* wgsl */ `
fn cloud_eval_ibl(
  camera_world: vec3f,
  direction: vec3f,
  trans_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> CloudOptics {
  if (cloud_parameters.control.x <= 0.0 || direction.y < -0.02) {
    return cloud_identity();
  }
  let origin_planet = cloud_planet(camera_world, cloud_parameters);
  let r = cloud_march_ray(origin_planet, direction, 90000.0, 0.5, 0.015, trans_lut, lut_sampler);
  return CloudOptics(r.luminance, vec3f(r.transmittance));
}
`;
