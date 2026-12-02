/**
 * Hillaire EGSR 2020 4-LUT + SkyIrradiance compute shaders.
 * Faithfully ported from sebh/UnrealEngineSkyAtmosphere
 * (commit 183ead5bdacc701b3b626347a680a2f3cd3d4fbd, MIT).
 * License: engine/src/render/assets/atmosphere/LICENSE-UnrealEngineSkyAtmosphere.txt.
 *
 * Stages:
 * 1. Transmittance LUT (256x64 rgba16float, World)
 * 2. MultiScattering LUT (32x32 rgba16float, World, 64-thread workgroup reduction)
 * 3. SkyView LUT (192x108 rgba16float, World & per-View)
 * 4. SkyIrradiance LUT (64x16 rgba16float, World, cosine-weighted upper hemisphere)
 * 5. AerialPerspective Volume (32x32x32 rgba16float, per-View frustum)
 */
import { ATMOSPHERE_RUNTIME_WGSL } from "./runtime.js";

export const HILLAIRE_TRANSMITTANCE_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}

@group(0) @binding(0) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(1) var output_transmittance: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_transmittance);
  if (any(id.xy >= dims)) {
    return;
  }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(dims);
  let x_mu = atmosphere_from_sub_uv_to_unit(uv.x, f32(dims.x));
  let x_r = atmosphere_from_sub_uv_to_unit(uv.y, f32(dims.y));

  let bottom = environment.bottom_radius;
  let top = environment.top_radius;
  let h = atmosphere_sqrt_safe(top * top - bottom * bottom);
  let rho = h * x_r;
  let view_height = sqrt(rho * rho + bottom * bottom);

  let d_min = top - view_height;
  let d_max = rho + h;
  let d = d_min + x_mu * (d_max - d_min);
  let mu = select(
    clamp((h * h - rho * rho - d * d) / max(2.0 * view_height * d, 1e-6), -1.0, 1.0),
    1.0,
    d <= 1e-6
  );

  let origin = vec3f(0.0, view_height, 0.0);
  let dir = vec3f(atmosphere_sqrt_safe(1.0 - mu * mu), mu, 0.0);
  let t_max = atmosphere_distance_to_top(view_height, mu, top);

  const sample_count: u32 = 64u;
  let dt = t_max / f32(sample_count);
  var optical_depth = vec3f(0.0);
  for (var i = 0u; i < sample_count; i++) {
    let t = (f32(i) + 0.5) * dt;
    let p = origin + dir * t;
    let altitude = length(p) - bottom;
    let medium = atmosphere_sample_medium(altitude, environment);
    optical_depth += medium.extinction * dt;
  }
  let transmittance = clamp(exp(-optical_depth), vec3f(0.0), vec3f(1.0));
  textureStore(output_transmittance, id.xy, vec4f(transmittance, 1.0));
}
`;

export const HILLAIRE_MULTI_SCATTERING_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}

@group(0) @binding(0) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(1) var transmittance_lut: texture_2d<f32>;
@group(0) @binding(2) var lut_sampler: sampler;
@group(0) @binding(3) var output_multi_scat: texture_storage_2d<rgba16float, write>;

var<workgroup> ms_as_1_shared: array<vec3f, 64>;
var<workgroup> ms_l_shared: array<vec3f, 64>;

@compute @workgroup_size(1, 1, 64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let dims = textureDimensions(output_multi_scat);
  if (any(wg_id.xy >= dims)) {
    return;
  }
  let uv_raw = (vec2f(wg_id.xy) + 0.5) / vec2f(dims);
  let uv = vec2f(
    atmosphere_from_sub_uv_to_unit(uv_raw.x, f32(dims.x)),
    atmosphere_from_sub_uv_to_unit(uv_raw.y, f32(dims.y))
  );

  let bottom = environment.bottom_radius;
  let top = environment.top_radius;
  let cos_sun = uv.x * 2.0 - 1.0;
  let sun_dir = vec3f(atmosphere_sqrt_safe(1.0 - cos_sun * cos_sun), cos_sun, 0.0);
  let view_height = bottom +
    clamp(uv.y + ATMOSPHERE_PLANET_RADIUS_OFFSET, 0.0, 1.0) *
    max(top - bottom - ATMOSPHERE_PLANET_RADIUS_OFFSET, 0.001);
  let origin = vec3f(0.0, view_height, 0.0);

  const sqrt_samples: u32 = 8u;
  let lane = lid.z;
  let i = 0.5 + f32(lane / sqrt_samples);
  let j = 0.5 + f32(lane % sqrt_samples);
  let rand_a = i / f32(sqrt_samples);
  let rand_b = j / f32(sqrt_samples);
  let theta = 2.0 * ATMOSPHERE_PI * rand_a;
  let phi = acos(clamp(1.0 - 2.0 * rand_b, -1.0, 1.0));
  let sin_phi = sin(phi);
  let dir = vec3f(cos(theta) * sin_phi, cos(phi), sin(theta) * sin_phi);

  let t_bottom = atmosphere_ray_sphere_intersect_nearest(origin, dir, bottom);
  let t_top = atmosphere_ray_sphere_intersect_nearest(origin, dir, top);
  var t_max = 0.0;
  if (t_bottom < 0.0) {
    t_max = max(t_top, 0.0);
  } else if (t_top > 0.0) {
    t_max = min(t_top, t_bottom);
  }

  const sample_count: u32 = 20u;
  const isotropic_phase: f32 = 1.0 / (4.0 * ATMOSPHERE_PI);
  let dt = t_max / f32(sample_count);
  var l_accum = vec3f(0.0);
  var f_ms_accum = vec3f(0.0);
  var throughput = vec3f(1.0);

  for (var s = 0u; s < sample_count; s++) {
    let new_t = (f32(s) + 0.5) * dt;
    let p = origin + dir * new_t;
    let r = length(p);
    let up = p / max(r, 1e-6);
    let medium = atmosphere_sample_medium(r - bottom, environment);
    let sample_trans = exp(-medium.extinction * dt);

    let sun_zenith_cos = clamp(dot(sun_dir, up), -1.0, 1.0);
    let t_uv = atmosphere_transmittance_uv_radii(r, sun_zenith_cos, bottom, top);
    let trans_to_sun = textureSampleLevel(transmittance_lut, lut_sampler, t_uv, 0.0).rgb;

    let t_earth = atmosphere_ray_sphere_intersect_nearest(
      p - up * ATMOSPHERE_PLANET_RADIUS_OFFSET,
      sun_dir,
      bottom
    );
    let earth_shadow = select(1.0, 0.0, t_earth >= 0.0);

    let ms_int = (medium.scattering - medium.scattering * sample_trans) / medium.extinction;
    f_ms_accum += throughput * ms_int;

    let scat = earth_shadow * trans_to_sun * medium.scattering * isotropic_phase;
    let s_int = (scat - scat * sample_trans) / medium.extinction;
    l_accum += throughput * s_int;
    throughput *= sample_trans;
  }

  if (t_bottom > 0.0 && abs(t_max - t_bottom) <= 1e-4) {
    let p = origin + dir * t_bottom;
    let r = length(p);
    let up = p / max(r, 1e-6);
    let sun_zenith_cos = clamp(dot(sun_dir, up), -1.0, 1.0);
    let t_uv = atmosphere_transmittance_uv_radii(r, sun_zenith_cos, bottom, top);
    let trans_to_sun = textureSampleLevel(transmittance_lut, lut_sampler, t_uv, 0.0).rgb;
    let n_dot_l = clamp(dot(up, sun_dir), 0.0, 1.0);
    l_accum += trans_to_sun * throughput * n_dot_l * environment.ground_albedo / ATMOSPHERE_PI;
  }

  let sample_weight = (4.0 * ATMOSPHERE_PI) / 64.0;
  ms_as_1_shared[lane] = f_ms_accum * sample_weight;
  ms_l_shared[lane] = l_accum * sample_weight;
  workgroupBarrier();

  if (lane < 32u) {
    ms_as_1_shared[lane] += ms_as_1_shared[lane + 32u];
    ms_l_shared[lane] += ms_l_shared[lane + 32u];
  }
  workgroupBarrier();

  if (lane < 16u) {
    ms_as_1_shared[lane] += ms_as_1_shared[lane + 16u];
    ms_l_shared[lane] += ms_l_shared[lane + 16u];
  }
  workgroupBarrier();

  if (lane < 8u) {
    ms_as_1_shared[lane] += ms_as_1_shared[lane + 8u];
    ms_l_shared[lane] += ms_l_shared[lane + 8u];
  }
  workgroupBarrier();

  if (lane < 4u) {
    ms_as_1_shared[lane] += ms_as_1_shared[lane + 4u];
    ms_l_shared[lane] += ms_l_shared[lane + 4u];
  }
  workgroupBarrier();

  if (lane < 2u) {
    ms_as_1_shared[lane] += ms_as_1_shared[lane + 2u];
    ms_l_shared[lane] += ms_l_shared[lane + 2u];
  }
  workgroupBarrier();

  if (lane == 0u) {
    let f_ms = (ms_as_1_shared[0] + ms_as_1_shared[1]) * isotropic_phase;
    let l_2nd = (ms_l_shared[0] + ms_l_shared[1]) * isotropic_phase;
    let psi_ms = l_2nd / max(vec3f(1.0) - f_ms, vec3f(1e-3));
    textureStore(output_multi_scat, wg_id.xy, vec4f(clamp(psi_ms, vec3f(0.0), vec3f(65000.0)), 1.0));
  }
}
`;

export const HILLAIRE_SKY_VIEW_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}

struct SkyViewUniform {
  camera_planet_height_km: f32,
  sun_zenith_cos: f32,
  moon_zenith_cos: f32,
  reserved: f32,
};

@group(0) @binding(0) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(1) var<uniform> view_params: SkyViewUniform;
@group(0) @binding(2) var transmittance_lut: texture_2d<f32>;
@group(0) @binding(3) var multi_scat_lut: texture_2d<f32>;
@group(0) @binding(4) var lut_sampler: sampler;
@group(0) @binding(5) var output_sky_view: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_sky_view);
  if (any(id.xy >= dims)) {
    return;
  }
  let uv_raw = (vec2f(id.xy) + 0.5) / vec2f(dims);
  let uv = vec2f(
    atmosphere_from_sub_uv_to_unit(uv_raw.x, f32(dims.x)),
    atmosphere_from_sub_uv_to_unit(uv_raw.y, f32(dims.y))
  );

  let bottom = environment.bottom_radius;
  let top = environment.top_radius;
  let view_height = clamp(view_params.camera_planet_height_km, bottom + 0.0005, top - 0.001);

  let v_horizon = atmosphere_sqrt_safe(view_height * view_height - bottom * bottom);
  let cos_beta = clamp(v_horizon / max(view_height, 1e-5), -1.0, 1.0);
  let beta = acos(cos_beta);
  let zenith_horizon_angle = ATMOSPHERE_PI - beta;

  var view_zenith_cos = 1.0;
  if (uv.y < 0.5) {
    var coord = 2.0 * uv.y;
    coord = 1.0 - coord;
    coord = coord * coord;
    coord = 1.0 - coord;
    view_zenith_cos = cos(zenith_horizon_angle * coord);
  } else {
    var coord = uv.y * 2.0 - 1.0;
    coord = coord * coord;
    view_zenith_cos = cos(zenith_horizon_angle + beta * coord);
  }

  let light_coord = uv.x * uv.x;
  let light_view_cos = -(light_coord * 2.0 - 1.0);

  let sun_zenith_cos = clamp(view_params.sun_zenith_cos, -1.0, 1.0);
  let sun_dir = vec3f(atmosphere_sqrt_safe(1.0 - sun_zenith_cos * sun_zenith_cos), sun_zenith_cos, 0.0);

  let view_zenith_sin = atmosphere_sqrt_safe(1.0 - view_zenith_cos * view_zenith_cos);
  let dir = vec3f(
    view_zenith_sin * light_view_cos,
    view_zenith_cos,
    view_zenith_sin * atmosphere_sqrt_safe(1.0 - light_view_cos * light_view_cos)
  );
  let origin = vec3f(0.0, view_height, 0.0);

  let t_bottom = atmosphere_ray_sphere_intersect_nearest(origin, dir, bottom);
  let t_top = atmosphere_ray_sphere_intersect_nearest(origin, dir, top);
  var t_max = 0.0;
  if (t_bottom < 0.0) {
    if (t_top < 0.0) {
      textureStore(output_sky_view, id.xy, vec4f(0.0, 0.0, 0.0, 1.0));
      return;
    }
    t_max = t_top;
  } else if (t_top > 0.0) {
    t_max = min(t_top, t_bottom);
  }

  if (environment.solar_disabled != 0u && environment.moon_intensity <= 0.0) {
    textureStore(output_sky_view, id.xy, vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }

  let sample_count = mix(16.0, 32.0, clamp(t_max * 0.01, 0.0, 1.0));
  let sample_count_floor = max(floor(sample_count), 1.0);
  let t_max_floor = t_max * sample_count_floor / sample_count;
  let steps = u32(ceil(sample_count));

  let cos_theta = dot(dir, sun_dir);
  let ray_phase = atmosphere_rayleigh_phase(cos_theta);
  let mie_phase = atmosphere_mie_phase(environment.mie_phase_g, cos_theta);
  let global_l = select(
    environment.sun_irradiance * ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE,
    vec3f(0.0),
    environment.solar_disabled != 0u
  );
  let moon_zenith_cos = clamp(view_params.moon_zenith_cos, -1.0, 1.0);
  let lunar_l = atmosphere_lunar_radiance_scale(environment);

  var luminance = vec3f(0.0);
  var throughput = vec3f(1.0);
  for (var s = 0u; s < steps; s++) {
    var t0 = f32(s) / sample_count_floor;
    var t1 = f32(s + 1u) / sample_count_floor;
    t0 = t0 * t0;
    t1 = t1 * t1;
    t0 = t_max_floor * t0;
    if (t1 > 1.0) {
      t1 = t_max;
    } else {
      t1 = t_max_floor * t1;
    }
    let dt = max(t1 - t0, 1e-6);
    let t = t0 + dt * 0.5;
    let p = origin + dir * t;
    let r = length(p);
    let up = p / max(r, 1e-6);
    let medium = atmosphere_sample_medium(r - bottom, environment);
    let sample_trans = exp(-medium.extinction * dt);

    var source = vec3f(0.0);
    if (environment.solar_disabled == 0u) {
      let local_sun_cos = clamp(dot(sun_dir, up), -1.0, 1.0);
      let t_uv = atmosphere_transmittance_uv_radii(r, local_sun_cos, bottom, top);
      let trans_to_sun = textureSampleLevel(transmittance_lut, lut_sampler, t_uv, 0.0).rgb;

      let t_earth = atmosphere_ray_sphere_intersect_nearest(
        p - up * ATMOSPHERE_PLANET_RADIUS_OFFSET,
        sun_dir,
        bottom
      );
      let earth_shadow = select(1.0, 0.0, t_earth >= 0.0);

      let ms_uv = atmosphere_multi_scattering_uv(r, local_sun_cos, bottom, top);
      let ms = textureSampleLevel(multi_scat_lut, lut_sampler, ms_uv, 0.0).rgb;

      let phase_scat = medium.scattering_mie * mie_phase + medium.scattering_ray * ray_phase;
      source += global_l * (earth_shadow * trans_to_sun * phase_scat + ms * medium.scattering);
    }
    if (environment.moon_intensity > 0.0) {
      // Isotropic lunar multi-scattering depends only on altitude and lunar zenith angle,
      // pairing cleanly with exact directional lunar single-scattering in runtime.ts.
      let moon_ms_uv = atmosphere_multi_scattering_uv(r, moon_zenith_cos, bottom, top);
      let moon_ms = textureSampleLevel(multi_scat_lut, lut_sampler, moon_ms_uv, 0.0).rgb;
      source += lunar_l * (moon_ms * medium.scattering);
    }
    let s_int = (source - source * sample_trans) / medium.extinction;
    luminance += throughput * s_int;
    throughput *= sample_trans;
  }

  textureStore(output_sky_view, id.xy, vec4f(clamp(luminance, vec3f(0.0), vec3f(65000.0)), 1.0));
}
`;

/** Cosine-weighted hemispherical indirect sky irradiance LUT (64x16 rgba16float)
 * in unit solar irradiance space (matching clouds.ts & FogView sky irradiance contract). */
export const HILLAIRE_SKY_IRRADIANCE_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}

@group(0) @binding(0) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(1) var transmittance_lut: texture_2d<f32>;
@group(0) @binding(2) var multi_scat_lut: texture_2d<f32>;
@group(0) @binding(3) var lut_sampler: sampler;
@group(0) @binding(4) var output_irradiance: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_irradiance);
  if (any(id.xy >= dims)) {
    return;
  }
  let uv_raw = (vec2f(id.xy) + 0.5) / vec2f(dims);
  let u = atmosphere_from_sub_uv_to_unit(uv_raw.x, f32(dims.x));
  let v = atmosphere_from_sub_uv_to_unit(uv_raw.y, f32(dims.y));

  let bottom = environment.bottom_radius;
  let top = environment.top_radius;
  let sun_cos = clamp(u * 2.0 - 1.0, -1.0, 1.0);
  let sun_dir = vec3f(atmosphere_sqrt_safe(1.0 - sun_cos * sun_cos), sun_cos, 0.0);
  let view_height = bottom + v * (top - bottom) + 0.001;
  let origin = vec3f(0.0, view_height, 0.0);

  // Stratified 8 azimuth x 4 elevation upper-hemisphere cosine-weighted integral.
  const az_count: u32 = 8u;
  const el_count: u32 = 4u;
  var irradiance = vec3f(0.0);
  var weight_sum = 0.0;

  for (var e = 0u; e < el_count; e++) {
    let cos_el = (f32(e) + 0.5) / f32(el_count);
    let sin_el = atmosphere_sqrt_safe(1.0 - cos_el * cos_el);
    for (var a = 0u; a < az_count; a++) {
      let phi = (2.0 * ATMOSPHERE_PI) * (f32(a) + 0.5) / f32(az_count);
      let dir = vec3f(sin_el * cos(phi), cos_el, sin_el * sin(phi));
      let t_max = atmosphere_distance_to_top(view_height, cos_el, top);
      let cos_theta = dot(dir, sun_dir);
      let ray_phase = atmosphere_rayleigh_phase(cos_theta);
      let mie_phase = atmosphere_mie_phase(environment.mie_phase_g, cos_theta);

      const march_steps: u32 = 12u;
      let ds = t_max / f32(march_steps);
      var ray_l = vec3f(0.0);
      var throughput = vec3f(1.0);
      for (var s = 0u; s < march_steps; s++) {
        let t = (f32(s) + 0.5) * ds;
        let p = origin + dir * t;
        let r = length(p);
        let up = p / max(r, 1e-6);
        let medium = atmosphere_sample_medium(r - bottom, environment);
        let sample_trans = exp(-medium.extinction * ds);
        let local_sun_cos = clamp(dot(sun_dir, up), -1.0, 1.0);
        let t_uv = atmosphere_transmittance_uv_radii(r, local_sun_cos, bottom, top);
        let trans_to_sun = textureSampleLevel(transmittance_lut, lut_sampler, t_uv, 0.0).rgb;
        let earth_shadow = select(1.0, 0.0, atmosphere_ground(r, local_sun_cos, bottom));
        let ms_uv = atmosphere_multi_scattering_uv(r, local_sun_cos, bottom, top);
        let ms = textureSampleLevel(multi_scat_lut, lut_sampler, ms_uv, 0.0).rgb;
        let scat = earth_shadow * trans_to_sun *
          (medium.scattering_ray * ray_phase + medium.scattering_mie * mie_phase) +
          ms * medium.scattering;
        ray_l += throughput * (scat - scat * sample_trans) / medium.extinction;
        throughput *= sample_trans;
      }
      // Cosine-weighted hemisphere irradiance: integral L(w) cos(theta) dw (normalized by pi * mean).
      irradiance += ray_l * cos_el;
      weight_sum += cos_el;
    }
  }
  let result = irradiance * (ATMOSPHERE_PI / max(weight_sum, 1e-5)) * environment.sun_irradiance;
  textureStore(output_irradiance, id.xy, vec4f(clamp(result, vec3f(0.0), vec3f(65000.0)), 1.0));
}
`;

export const HILLAIRE_AERIAL_PERSPECTIVE_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}

struct AerialViewUniform {
  inverse_view_projection: mat4x4f,
  camera_world: vec4f,
};

@group(0) @binding(0) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(1) var<uniform> aerial_view: AerialViewUniform;
@group(0) @binding(2) var transmittance_lut: texture_2d<f32>;
@group(0) @binding(3) var multi_scat_lut: texture_2d<f32>;
@group(0) @binding(4) var lut_sampler: sampler;
@group(0) @binding(5) var output_aerial: texture_storage_3d<rgba16float, write>;

@compute @workgroup_size(8, 4, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_aerial);
  if (any(id.xy >= dims.xy)) {
    return;
  }
  if (environment.solar_disabled != 0u && environment.moon_intensity <= 0.0) {
    for (var z = 0u; z < dims.z; z++) {
      textureStore(output_aerial, vec3u(id.xy, z), vec4f(0.0, 0.0, 0.0, 0.0));
    }
    return;
  }

  let uv = (vec2f(id.xy) + 0.5) / vec2f(dims.xy);
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  // Reverse-Z near plane (z = 1.0) stays finite for infinite far plane projections.
  let near_point = aerial_view.inverse_view_projection * vec4f(ndc, 1.0, 1.0);
  let origin_world = aerial_view.camera_world.xyz;
  let dir = normalize(near_point.xyz / near_point.w - origin_world);
  let center_point = aerial_view.inverse_view_projection * vec4f(0.0, 0.0, 1.0, 1.0);
  let forward_dir = normalize(center_point.xyz / center_point.w - origin_world);
  let cos_view = max(dot(dir, forward_dir), 0.1);

  let bottom = environment.bottom_radius;
  let top = environment.top_radius;
  let cam_planet = atmosphere_world_to_planet_radius(origin_world, environment.world_to_unit, bottom);
  // Align AerialPerspective start offset along slanted rays with Froxel linear view-Z far plane
  // (froxel_far / cos_view), preventing screen-corner double-counting (Anchor A3).
  let start_offset = environment.aerial_start_distance_km / cos_view;
  let range_km = max(environment.aerial_max_distance_km - start_offset, 1e-3);
  let ray_origin = cam_planet + dir * start_offset;

  var t_limit = range_km;
  let t_top = atmosphere_ray_sphere_intersect_nearest(ray_origin, dir, top);
  if (t_top >= 0.0 && length(ray_origin) < top) {
    t_limit = min(t_limit, t_top);
  }
  let t_ground = atmosphere_ray_sphere_intersect_nearest(
    ray_origin,
    dir,
    bottom + ATMOSPHERE_PLANET_RADIUS_OFFSET
  );
  if (t_ground >= 0.0) {
    t_limit = min(t_limit, t_ground);
  }

  let sun_dir = normalize(environment.sun_direction_world);
  let cos_theta = dot(dir, sun_dir);
  let ray_phase = atmosphere_rayleigh_phase(cos_theta);
  let mie_phase = atmosphere_mie_phase(environment.mie_phase_g, cos_theta);
  let global_l = select(
    environment.sun_irradiance * ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE,
    vec3f(0.0),
    environment.solar_disabled != 0u
  );
  let has_sun = environment.solar_disabled == 0u;
  let has_moon = environment.moon_intensity > 0.0;
  let moon_dir = normalize(environment.moon_direction_world);
  let moon_cos_theta = dot(dir, moon_dir);
  let moon_ray_phase = atmosphere_rayleigh_phase(moon_cos_theta);
  let moon_mie_phase = atmosphere_mie_phase(environment.mie_phase_g, moon_cos_theta);
  let lunar_l = atmosphere_lunar_radiance_scale(environment);

  // Prefix-integrate forward through all 32 squared slices (2 midpoint sub-steps per slice = 64 steps total),
  // eliminating 7x redundant per-slice raymarching while guaranteeing strict monotonicity and higher accuracy.
  let inv_n_max = 1.0 / max(f32(dims.z) - 0.5, 1.0);
  var t_prev = 0.0;
  var luminance = vec3f(0.0);
  var throughput = vec3f(1.0);
  for (var z = 0u; z < dims.z; z++) {
    let slice_unit = (f32(z) + 0.5) * inv_n_max;
    let t_target = min(slice_unit * slice_unit * range_km, t_limit);
    let seg_dt = t_target - t_prev;
    if (seg_dt > 1e-6) {
      let ds = seg_dt * 0.5;
      for (var sub = 0u; sub < 2u; sub++) {
        let t = t_prev + (f32(sub) + 0.5) * ds;
        let p = ray_origin + dir * t;
        let r = max(length(p), bottom + 0.0005);
        let up = p / max(length(p), 1e-6);
        let medium = atmosphere_sample_medium(r - bottom, environment);
        let sample_trans = exp(-medium.extinction * ds);

        var source = vec3f(0.0);
        if (has_sun) {
          let local_sun_cos = clamp(dot(sun_dir, up), -1.0, 1.0);
          let t_uv = atmosphere_transmittance_uv_radii(r, local_sun_cos, bottom, top);
          let trans_to_sun = textureSampleLevel(transmittance_lut, lut_sampler, t_uv, 0.0).rgb;
          let t_earth = atmosphere_ray_sphere_intersect_nearest(
            p - up * ATMOSPHERE_PLANET_RADIUS_OFFSET,
            sun_dir,
            bottom
          );
          let earth_shadow = select(1.0, 0.0, t_earth >= 0.0);
          let ms_uv = atmosphere_multi_scattering_uv(r, local_sun_cos, bottom, top);
          let ms = textureSampleLevel(multi_scat_lut, lut_sampler, ms_uv, 0.0).rgb;

          let phase_scat = medium.scattering_mie * mie_phase + medium.scattering_ray * ray_phase;
          source += global_l * (earth_shadow * trans_to_sun * phase_scat + ms * medium.scattering);
        }
        if (has_moon) {
          let local_moon_cos = clamp(dot(moon_dir, up), -1.0, 1.0);
          let t_earth_moon = atmosphere_ray_sphere_intersect_nearest(
            p - up * ATMOSPHERE_PLANET_RADIUS_OFFSET,
            moon_dir,
            bottom
          );
          let moon_earth_shadow = select(1.0, 0.0, t_earth_moon >= 0.0);
          let m_uv = atmosphere_transmittance_uv_radii(r, local_moon_cos, bottom, top);
          let trans_to_moon = textureSampleLevel(transmittance_lut, lut_sampler, m_uv, 0.0).rgb;
          let moon_ms_uv = atmosphere_multi_scattering_uv(r, local_moon_cos, bottom, top);
          let moon_ms = textureSampleLevel(multi_scat_lut, lut_sampler, moon_ms_uv, 0.0).rgb;
          let moon_scat = medium.scattering_mie * moon_mie_phase + medium.scattering_ray * moon_ray_phase;
          source += lunar_l * (moon_earth_shadow * trans_to_moon * moon_scat + moon_ms * medium.scattering);
        }
        let s_int = (source - source * sample_trans) / medium.extinction;
        luminance += throughput * s_int;
        throughput *= sample_trans;
      }
      t_prev = t_target;
    }

    let mean_trans = dot(throughput, vec3f(1.0 / 3.0));
    let opacity = clamp(1.0 - mean_trans, 0.0, 1.0);
    textureStore(output_aerial, vec3u(id.xy, z), vec4f(clamp(luminance, vec3f(0.0), vec3f(65000.0)), opacity));
  }
}
`;
