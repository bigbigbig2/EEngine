/**
 * Runtime Hillaire EGSR 2020 4-LUT sampling & transport WGSL.
 * Ported from:
 * - sebh/UnrealEngineSkyAtmosphere (commit 183ead5bdacc701b3b626347a680a2f3cd3d4fbd, MIT)
 * - turanszkij/WickedEngine skyHF.hlsli / skyAtmosphere_cameraVolumeLutCS.hlsl
 *   (commit accaa68f838f95ec4b381f877cc86fcee9f4b60b, MIT)
 * Licenses: engine/src/render/assets/atmosphere/{LICENSE-UnrealEngineSkyAtmosphere, LICENSE-WickedEngine}.txt.
 *
 * Adapted to EEngine Y-up planet coordinates, linear Rec.709 physical luminance units,
 * World/View LUT isolation, exact distance-linear AerialPerspective lookup, and
 * physical multi-step lunar atmospheric scattering with spherical Earth shadow.
 */
import { ATMOSPHERE_WORLD_COORDINATES_WGSL } from "./coordinates.js";

export function atmosphereUniformSunWgsl(): string {
  return /* wgsl */ `
${ATMOSPHERE_WORLD_COORDINATES_WGSL}
const ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE: vec3f = vec3f(98242.786222, 69954.398112, 66475.012354);
const ATMOSPHERE_LUMINANCE_SCALE: f32 = 0.000013207021769386792;
const ATMOSPHERE_LUNAR_BASE_SCALE: f32 = 0.05;
const ATMOSPHERE_LUNAR_SPECTRUM_TINT: vec3f = vec3f(0.88, 0.95, 1.08);
struct PhysicalEnvironmentParameters {
  sun_direction_world: vec3f,
  world_to_unit: f32,
  sun_irradiance: vec3f,
  sun_angular_radius: f32,
  sky_luminance_scale: f32,
  diagnostic_mode: u32,
  aerial_disabled: u32,
  solar_disabled: u32,
  sky_ibl_scale: f32,
  bottom_radius: f32,
  top_radius: f32,
  mie_phase_g: f32,
  rayleigh_scattering: vec3f,
  rayleigh_density_exp_scale: f32,
  mie_scattering: vec3f,
  mie_density_exp_scale: f32,
  mie_extinction: vec3f,
  aerial_start_distance_km: f32,
  absorption_extinction: vec3f,
  aerial_max_distance_km: f32,
  ground_albedo: vec3f,
  moon_intensity: f32,
  moon_direction_world: vec3f,
  star_intensity: f32,
  night_airglow: vec3f,
  lightning_sky_flash: f32,
  ground_sun_transmittance: vec4f,
  ground_moon_transmittance: vec4f,
};
fn atmosphere_sun_irradiance_uniform(
  world: vec3f,
  environment: PhysicalEnvironmentParameters
) -> vec3f {
  if (environment.ground_sun_transmittance.w > 0.5) {
    return select(vec3f(0.0), environment.sun_irradiance, environment.solar_disabled == 0u);
  }
  let point = atmosphere_world_to_planet_radius(
    world,
    environment.world_to_unit,
    environment.bottom_radius
  );
  let len = length(point);
  let radius = clamp(len, environment.bottom_radius + 0.0001, environment.top_radius);
  let up = point / max(len, 1e-6);
  let sin_horizon = environment.bottom_radius / radius;
  let cos_horizon = -sqrt(max(1.0 - sin_horizon * sin_horizon, 0.0));
  var total = vec3f(0.0);
  if (environment.solar_disabled == 0u) {
    let sun_dir = normalize(environment.sun_direction_world);
    let cosine = clamp(dot(up, sun_dir), -1.0, 1.0);
    let horizon = smoothstep(-sin_horizon * environment.sun_angular_radius, sin_horizon * environment.sun_angular_radius, cosine - cos_horizon);
    if (horizon > 0.0) {
      total += environment.sun_irradiance * (environment.ground_sun_transmittance.rgb * horizon) *
        ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
    }
  }
  if (environment.moon_intensity > 0.0) {
    let moon_dir = normalize(environment.moon_direction_world);
    let moon_cos = clamp(dot(up, moon_dir), -1.0, 1.0);
    let moon_horizon = smoothstep(-sin_horizon * 0.00455, sin_horizon * 0.00455, moon_cos - cos_horizon);
    if (moon_horizon > 0.0) {
      let lunar_scale = environment.sun_irradiance *
        ATMOSPHERE_LUNAR_SPECTRUM_TINT *
        (environment.moon_intensity * ATMOSPHERE_LUNAR_BASE_SCALE) *
        ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE *
        ATMOSPHERE_LUMINANCE_SCALE;
      total += lunar_scale * (environment.ground_moon_transmittance.rgb * moon_horizon);
    }
  }
  return total;
}
`;
}

/**
 * Minimal opaque aerial-perspective LUT lookup helpers designed to pair directly with
 * `atmosphereUniformSunWgsl()` inside `opaqueDeferredEnvGiWgsl` without duplicating structs or constants.
 */
export function atmosphereAerialLookupWgsl(): string {
  return /* wgsl */ `
const ATMOSPHERE_TRANSMITTANCE_WIDTH: f32 = 256.0;
const ATMOSPHERE_TRANSMITTANCE_HEIGHT: f32 = 64.0;
const ATMOSPHERE_AERIAL_SLICE_COUNT: f32 = 32.0;

struct AtmosphereMediumSample {
  scattering_ray: vec3f,
  scattering_mie: vec3f,
  scattering: vec3f,
  extinction: vec3f,
};

struct AtmosphereTransport {
  transmittance: vec3f,
  inscattering: vec3f,
};

fn atmosphere_sqrt_safe(v: f32) -> f32 {
  return sqrt(max(v, 0.0));
}

fn atmosphere_from_unit_to_sub_uv(u: f32, resolution: f32) -> f32 {
  return 0.5 / resolution + clamp(u, 0.0, 1.0) * (1.0 - 1.0 / resolution);
}

fn atmosphere_distance_to_top(r: f32, mu: f32, top_radius: f32) -> f32 {
  return max(
    -r * mu + atmosphere_sqrt_safe(r * r * (mu * mu - 1.0) + top_radius * top_radius),
    0.0
  );
}

fn atmosphere_clamp_radius(r: f32, bottom_radius: f32, top_radius: f32) -> f32 {
  return clamp(r, bottom_radius + 0.0001, top_radius);
}

fn atmosphere_ground(r: f32, mu: f32, bottom_radius: f32) -> bool {
  let radial = (r - bottom_radius) * (r + bottom_radius);
  return mu < 0.0 && (r * mu) * (r * mu) - radial >= 0.0;
}

fn atmosphere_sample_medium(
  altitude_km: f32,
  env: PhysicalEnvironmentParameters
) -> AtmosphereMediumSample {
  let h = max(altitude_km, 0.0);
  let density_ray = exp(-h * env.rayleigh_density_exp_scale);
  let density_mie = exp(-h * env.mie_density_exp_scale);
  let density_ozo = clamp(1.0 - abs(h - 25.0) / 15.0, 0.0, 1.0);

  let s_ray = density_ray * env.rayleigh_scattering;
  let s_mie = density_mie * env.mie_scattering;
  let e_mie = density_mie * env.mie_extinction;
  let a_ozo = density_ozo * env.absorption_extinction;

  var result: AtmosphereMediumSample;
  result.scattering_ray = s_ray;
  result.scattering_mie = s_mie;
  result.scattering = s_ray + s_mie;
  result.extinction = max(s_ray + e_mie + a_ozo, vec3f(1e-7));
  return result;
}

fn atmosphere_transmittance_uv_radii(
  r: f32,
  mu: f32,
  bottom_radius: f32,
  top_radius: f32
) -> vec2f {
  let h = atmosphere_sqrt_safe(top_radius * top_radius - bottom_radius * bottom_radius);
  let rho = atmosphere_sqrt_safe(r * r - bottom_radius * bottom_radius);
  let d = atmosphere_distance_to_top(r, mu, top_radius);
  let d_min = top_radius - r;
  let d_max = rho + h;
  let x_mu = (d - d_min) / max(d_max - d_min, 1e-6);
  let x_r = rho / max(h, 1e-6);
  return vec2f(
    atmosphere_from_unit_to_sub_uv(x_mu, ATMOSPHERE_TRANSMITTANCE_WIDTH),
    atmosphere_from_unit_to_sub_uv(x_r, ATMOSPHERE_TRANSMITTANCE_HEIGHT)
  );
}

fn atmosphere_transmittance_between(
  start_km: vec3f,
  end_km: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  s: sampler
) -> vec3f {
  let delta = end_km - start_km;
  let dist = length(delta);
  if (dist <= 1e-5) {
    return vec3f(1.0);
  }
  if (dist < 0.25) {
    let h_mid = length(0.5 * (start_km + end_km)) - environment.bottom_radius;
    return clamp(exp(-atmosphere_sample_medium(h_mid, environment).extinction * dist), vec3f(0.0), vec3f(1.0));
  }
  let direction = delta / dist;
  let r0 = atmosphere_clamp_radius(length(start_km), environment.bottom_radius, environment.top_radius);
  let r1 = atmosphere_clamp_radius(length(end_km), environment.bottom_radius, environment.top_radius);
  let mu0 = clamp(dot(start_km, direction) / max(r0, 1e-5), -1.0, 1.0);
  let mu1 = clamp(dot(end_km, direction) / max(r1, 1e-5), -1.0, 1.0);
  let ground = atmosphere_ground(r0, mu0, environment.bottom_radius);
  let t0 = textureSampleLevel(
    trans,
    s,
    atmosphere_transmittance_uv_radii(r0, select(mu0, -mu0, ground), environment.bottom_radius, environment.top_radius),
    0.0
  ).rgb;
  let t1 = textureSampleLevel(
    trans,
    s,
    atmosphere_transmittance_uv_radii(r1, select(mu1, -mu1, ground), environment.bottom_radius, environment.top_radius),
    0.0
  ).rgb;
  let numerator = select(t0, t1, ground);
  let denominator = select(t1, t0, ground);
  var ratio = min(numerator / max(denominator, vec3f(1e-20)), vec3f(1.0));
  let unresolved = min(t0, t1) < vec3f(1e-4);
  if (any(unresolved)) {
    let steps = 8u;
    let ds = dist / f32(steps);
    var tau = vec3f(0.0);
    for (var i = 0u; i < steps; i++) {
      let p = start_km + direction * ((f32(i) + 0.5) * ds);
      let h = length(p) - environment.bottom_radius;
      tau += atmosphere_sample_medium(h, environment).extinction * ds;
    }
    ratio = select(ratio, exp(-tau), unresolved);
  }
  return clamp(ratio, vec3f(0.0), vec3f(1.0));
}

fn atmosphere_aerial_lookup_offset(
  screen_uv: vec2f,
  start_km: vec3f,
  end_km: vec3f,
  start_offset: f32,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  aerial_lut: texture_3d<f32>,
  s: sampler
) -> AtmosphereTransport {
  let delta = end_km - start_km;
  let dist_km = length(delta);
  if (dist_km <= start_offset + 1e-5) {
    return AtmosphereTransport(vec3f(1.0), vec3f(0.0));
  }
  let range_km = max(environment.aerial_max_distance_km - start_offset, 1e-3);
  let effective_km = min(dist_km - start_offset, range_km);
  let normalized = clamp(effective_km / range_km, 0.0, 1.0);

  let n_max = ATMOSPHERE_AERIAL_SLICE_COUNT - 0.5;
  let first_unit = 0.5 / n_max;
  let first_norm = first_unit * first_unit;
  var w = 0.5 / ATMOSPHERE_AERIAL_SLICE_COUNT;
  var weight = 1.0;
  if (normalized <= first_norm) {
    weight = clamp(normalized / max(first_norm, 1e-12), 0.0, 1.0);
    w = 0.5 / ATMOSPHERE_AERIAL_SLICE_COUNT;
  } else {
    let slice_f = sqrt(normalized) * n_max;
    let z = min(floor(slice_f - 0.5), ATMOSPHERE_AERIAL_SLICE_COUNT - 2.0);
    let s0 = (z + 0.5) / n_max;
    let s1 = (z + 1.5) / n_max;
    let n0 = s0 * s0;
    let n1 = s1 * s1;
    let alpha = clamp((normalized - n0) / max(n1 - n0, 1e-12), 0.0, 1.0);
    w = (z + 0.5 + alpha) / ATMOSPHERE_AERIAL_SLICE_COUNT;
  }

  let ap = weight * textureSampleLevel(aerial_lut, s, vec3f(screen_uv, w), 0.0);
  let seg_start = select(start_km, start_km + (delta / dist_km) * start_offset, start_offset > 0.0);
  let transmittance = atmosphere_transmittance_between(seg_start, end_km, environment, trans, s);
  return AtmosphereTransport(transmittance, max(ap.rgb, vec3f(0.0)));
}
`;
}

export function atmosphereRuntimeWgsl(): string {
  return /* wgsl */ `
${ATMOSPHERE_WORLD_COORDINATES_WGSL}

const ATMOSPHERE_PI: f32 = 3.14159265358979323846;
const ATMOSPHERE_PLANET_RADIUS_OFFSET: f32 = 0.01;
const ATMOSPHERE_TRANSMITTANCE_WIDTH: f32 = 256.0;
const ATMOSPHERE_TRANSMITTANCE_HEIGHT: f32 = 64.0;
const ATMOSPHERE_MULTI_SCAT_RES: f32 = 32.0;
const ATMOSPHERE_SKY_VIEW_WIDTH: f32 = 192.0;
const ATMOSPHERE_SKY_VIEW_HEIGHT: f32 = 108.0;
const ATMOSPHERE_AERIAL_SLICE_COUNT: f32 = 32.0;
const ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE: vec3f = vec3f(114974.91644, 71305.954816, 65310.548555);
const ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE: vec3f = vec3f(98242.786222, 69954.398112, 66475.012354);
const ATMOSPHERE_LUMINANCE_SCALE: f32 = 0.000013207021769386792;
// Top-of-atmosphere lunar irradiance ratio relative to solar spectrum at moon_intensity = 1.0,
// shared across direct moonlight, lunar single/multi-scattering, and lunar aerial perspective.
const ATMOSPHERE_LUNAR_BASE_SCALE: f32 = 0.05;
const ATMOSPHERE_LUNAR_SPECTRUM_TINT: vec3f = vec3f(0.88, 0.95, 1.08);
const ATMOSPHERE_BOTTOM_RADIUS: f32 = 6360.0;
const ATMOSPHERE_TOP_RADIUS: f32 = 6460.0;

// 208-byte aligned uniform matching packPhysicalAtmosphereUniform in PhysicalEnvironmentState.ts.
struct PhysicalEnvironmentParameters {
  sun_direction_world: vec3f,
  world_to_unit: f32,
  sun_irradiance: vec3f,
  sun_angular_radius: f32,
  sky_luminance_scale: f32,
  diagnostic_mode: u32,
  aerial_disabled: u32,
  solar_disabled: u32,
  sky_ibl_scale: f32,
  bottom_radius: f32,
  top_radius: f32,
  mie_phase_g: f32,
  rayleigh_scattering: vec3f,
  rayleigh_density_exp_scale: f32,
  mie_scattering: vec3f,
  mie_density_exp_scale: f32,
  mie_extinction: vec3f,
  aerial_start_distance_km: f32,
  absorption_extinction: vec3f,
  aerial_max_distance_km: f32,
  ground_albedo: vec3f,
  moon_intensity: f32,
  moon_direction_world: vec3f,
  star_intensity: f32,
  night_airglow: vec3f,
  lightning_sky_flash: f32,
  ground_sun_transmittance: vec4f,
  ground_moon_transmittance: vec4f,
};

struct AtmosphereMediumSample {
  scattering_ray: vec3f,
  scattering_mie: vec3f,
  scattering: vec3f,
  extinction: vec3f,
};

struct AtmosphereTransport {
  transmittance: vec3f,
  inscattering: vec3f,
};

struct AtmosphereSkyTransport {
  luminance: vec3f,
  transmittance: vec3f,
};

fn atmosphere_sqrt_safe(v: f32) -> f32 {
  return sqrt(max(v, 0.0));
}

fn atmosphere_from_unit_to_sub_uv(u: f32, resolution: f32) -> f32 {
  return 0.5 / resolution + clamp(u, 0.0, 1.0) * (1.0 - 1.0 / resolution);
}

fn atmosphere_unit_coord(v: f32, size: f32) -> f32 {
  return atmosphere_from_unit_to_sub_uv(v, size);
}

fn atmosphere_from_sub_uv_to_unit(u: f32, resolution: f32) -> f32 {
  return clamp((u - 0.5 / resolution) / (1.0 - 1.0 / resolution), 0.0, 1.0);
}

fn atmosphere_lunar_radiance_scale(environment: PhysicalEnvironmentParameters) -> vec3f {
  return environment.sun_irradiance *
    ATMOSPHERE_LUNAR_SPECTRUM_TINT *
    (environment.moon_intensity * ATMOSPHERE_LUNAR_BASE_SCALE) *
    ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE *
    ATMOSPHERE_LUMINANCE_SCALE;
}

fn atmosphere_lunar_irradiance_scale(environment: PhysicalEnvironmentParameters) -> vec3f {
  return environment.sun_irradiance *
    ATMOSPHERE_LUNAR_SPECTRUM_TINT *
    (environment.moon_intensity * ATMOSPHERE_LUNAR_BASE_SCALE) *
    ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE *
    ATMOSPHERE_LUMINANCE_SCALE;
}

fn atmosphere_ray_sphere_intersect_nearest(
  origin: vec3f,
  direction: vec3f,
  radius: f32
) -> f32 {
  let a = dot(direction, direction);
  let b = 2.0 * dot(direction, origin);
  let c = dot(origin, origin) - radius * radius;
  let delta = b * b - 4.0 * a * c;
  if (delta < 0.0 || a == 0.0) {
    return -1.0;
  }
  let sq = sqrt(delta);
  let sol0 = (-b - sq) / (2.0 * a);
  let sol1 = (-b + sq) / (2.0 * a);
  if (sol0 < 0.0 && sol1 < 0.0) {
    return -1.0;
  }
  if (sol0 < 0.0) {
    return max(0.0, sol1);
  }
  if (sol1 < 0.0) {
    return max(0.0, sol0);
  }
  return max(0.0, min(sol0, sol1));
}

fn atmosphere_distance_to_top(r: f32, mu: f32, top_radius: f32) -> f32 {
  return max(
    -r * mu + atmosphere_sqrt_safe(r * r * (mu * mu - 1.0) + top_radius * top_radius),
    0.0
  );
}

fn atmosphere_clamp_radius(r: f32, bottom_radius: f32, top_radius: f32) -> f32 {
  return clamp(r, bottom_radius + 0.0001, top_radius);
}

fn atmosphere_ground(r: f32, mu: f32, bottom_radius: f32) -> bool {
  let radial = (r - bottom_radius) * (r + bottom_radius);
  return mu < 0.0 && (r * mu) * (r * mu) - radial >= 0.0;
}

fn atmosphere_sample_medium(
  altitude_km: f32,
  env: PhysicalEnvironmentParameters
) -> AtmosphereMediumSample {
  let h = max(altitude_km, 0.0);
  let density_ray = exp(-h * env.rayleigh_density_exp_scale);
  let density_mie = exp(-h * env.mie_density_exp_scale);
  let density_ozo = clamp(1.0 - abs(h - 25.0) / 15.0, 0.0, 1.0);

  let s_ray = density_ray * env.rayleigh_scattering;
  let s_mie = density_mie * env.mie_scattering;
  let e_mie = density_mie * env.mie_extinction;
  let a_ozo = density_ozo * env.absorption_extinction;

  var result: AtmosphereMediumSample;
  result.scattering_ray = s_ray;
  result.scattering_mie = s_mie;
  result.scattering = s_ray + s_mie;
  result.extinction = max(s_ray + e_mie + a_ozo, vec3f(1e-7));
  return result;
}

fn atmosphere_rayleigh_phase(cos_theta: f32) -> f32 {
  return (3.0 / (16.0 * ATMOSPHERE_PI)) * (1.0 + cos_theta * cos_theta);
}

fn atmosphere_mie_phase(g: f32, cos_theta: f32) -> f32 {
  let g2 = g * g;
  let k = (3.0 / (8.0 * ATMOSPHERE_PI)) * (1.0 - g2) / (2.0 + g2);
  let denom = max(1.0 + g2 - 2.0 * g * cos_theta, 1e-6);
  return k * (1.0 + cos_theta * cos_theta) / (denom * sqrt(denom));
}

fn atmosphere_transmittance_uv_radii(
  r: f32,
  mu: f32,
  bottom_radius: f32,
  top_radius: f32
) -> vec2f {
  let h = atmosphere_sqrt_safe(top_radius * top_radius - bottom_radius * bottom_radius);
  let rho = atmosphere_sqrt_safe(r * r - bottom_radius * bottom_radius);
  let d = atmosphere_distance_to_top(r, mu, top_radius);
  let d_min = top_radius - r;
  let d_max = rho + h;
  let x_mu = (d - d_min) / max(d_max - d_min, 1e-6);
  let x_r = rho / max(h, 1e-6);
  return vec2f(
    atmosphere_from_unit_to_sub_uv(x_mu, ATMOSPHERE_TRANSMITTANCE_WIDTH),
    atmosphere_from_unit_to_sub_uv(x_r, ATMOSPHERE_TRANSMITTANCE_HEIGHT)
  );
}

fn atmosphere_transmittance_uv(r: f32, mu: f32) -> vec2f {
  return atmosphere_transmittance_uv_radii(r, mu, ATMOSPHERE_BOTTOM_RADIUS, ATMOSPHERE_TOP_RADIUS);
}

fn atmosphere_multi_scattering_uv(
  r: f32,
  sun_zenith_cos: f32,
  bottom_radius: f32,
  top_radius: f32
) -> vec2f {
  let u = clamp(sun_zenith_cos * 0.5 + 0.5, 0.0, 1.0);
  let v = clamp((r - bottom_radius) / max(top_radius - bottom_radius, 1e-5), 0.0, 1.0);
  return vec2f(
    atmosphere_from_unit_to_sub_uv(u, ATMOSPHERE_MULTI_SCAT_RES),
    atmosphere_from_unit_to_sub_uv(v, ATMOSPHERE_MULTI_SCAT_RES)
  );
}

fn atmosphere_sky_view_params_to_uv(
  bottom_radius: f32,
  intersect_ground: bool,
  view_zenith_cos: f32,
  light_view_cos: f32,
  view_height: f32
) -> vec2f {
  let v_horizon = atmosphere_sqrt_safe(view_height * view_height - bottom_radius * bottom_radius);
  let cos_beta = clamp(v_horizon / max(view_height, 1e-5), -1.0, 1.0);
  let beta = acos(cos_beta);
  let zenith_horizon_angle = ATMOSPHERE_PI - beta;
  let view_angle = acos(clamp(view_zenith_cos, -1.0, 1.0));

  var v = 0.0;
  if (!intersect_ground) {
    var coord = clamp(view_angle / max(zenith_horizon_angle, 1e-5), 0.0, 1.0);
    coord = 1.0 - coord;
    coord = sqrt(max(coord, 0.0));
    coord = 1.0 - coord;
    v = coord * 0.5;
  } else {
    var coord = clamp((view_angle - zenith_horizon_angle) / max(beta, 1e-5), 0.0, 1.0);
    coord = sqrt(max(coord, 0.0));
    v = coord * 0.5 + 0.5;
  }

  let u = sqrt(clamp(-light_view_cos * 0.5 + 0.5, 0.0, 1.0));
  return vec2f(
    atmosphere_from_unit_to_sub_uv(u, ATMOSPHERE_SKY_VIEW_WIDTH),
    atmosphere_from_unit_to_sub_uv(v, ATMOSPHERE_SKY_VIEW_HEIGHT)
  );
}

fn atmosphere_sky_view_direction_uv(
  planet_pos: vec3f,
  direction: vec3f,
  sun_dir: vec3f,
  bottom_radius: f32
) -> vec2f {
  let view_height = max(length(planet_pos), bottom_radius + 0.0005);
  let up_vector = planet_pos / max(length(planet_pos), 1e-6);
  let view_zenith_cos = clamp(dot(direction, up_vector), -1.0, 1.0);

  let raw_side = cross(up_vector, direction);
  let side_len = length(raw_side);
  var light_view_cos = 1.0;
  if (side_len > 1e-5) {
    let side_vector = raw_side / side_len;
    let forward_vector = normalize(cross(side_vector, up_vector));
    let light_on_plane = vec2f(dot(sun_dir, forward_vector), dot(sun_dir, side_vector));
    let plane_len = length(light_on_plane);
    if (plane_len > 1e-5) {
      light_view_cos = clamp(light_on_plane.x / plane_len, -1.0, 1.0);
    }
  }

  let intersect_ground = atmosphere_ground(view_height, view_zenith_cos, bottom_radius);
  return atmosphere_sky_view_params_to_uv(
    bottom_radius,
    intersect_ground,
    view_zenith_cos,
    light_view_cos,
    view_height
  );
}

fn atmosphere_sun_direct_irradiance(
  world: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  s: sampler
) -> vec3f {
  if (environment.solar_disabled != 0u) {
    return vec3f(0.0);
  }
  if (environment.ground_sun_transmittance.w > 0.5) {
    return environment.sun_irradiance;
  }
  let point = atmosphere_world_to_planet_radius(
    world,
    environment.world_to_unit,
    environment.bottom_radius
  );
  let radius = atmosphere_clamp_radius(
    length(point),
    environment.bottom_radius,
    environment.top_radius
  );
  let up = point / max(length(point), 1e-6);
  let sun_dir = normalize(environment.sun_direction_world);
  let cosine = clamp(dot(up, sun_dir), -1.0, 1.0);
  let sin_horizon = environment.bottom_radius / radius;
  let cos_horizon = -sqrt(max(1.0 - sin_horizon * sin_horizon, 0.0));
  let horizon = smoothstep(-sin_horizon * environment.sun_angular_radius, sin_horizon * environment.sun_angular_radius, cosine - cos_horizon);
  if (horizon <= 0.0) {
    return vec3f(0.0);
  }
  let uv = atmosphere_transmittance_uv_radii(
    radius,
    cosine,
    environment.bottom_radius,
    environment.top_radius
  );
  let transmission = textureSampleLevel(trans, s, uv, 0.0).rgb * horizon;
  return environment.sun_irradiance * transmission *
    ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
}

fn atmosphere_moon_direct_irradiance(
  world: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  s: sampler
) -> vec3f {
  if (environment.moon_intensity <= 0.0) {
    return vec3f(0.0);
  }
  let point = atmosphere_world_to_planet_radius(
    world,
    environment.world_to_unit,
    environment.bottom_radius
  );
  let radius = atmosphere_clamp_radius(
    length(point),
    environment.bottom_radius,
    environment.top_radius
  );
  let up = point / max(length(point), 1e-6);
  let moon_dir = normalize(environment.moon_direction_world);
  let moon_cos = clamp(dot(up, moon_dir), -1.0, 1.0);
  let sin_horizon = environment.bottom_radius / radius;
  let cos_horizon = -sqrt(max(1.0 - sin_horizon * sin_horizon, 0.0));
  let moon_horizon = smoothstep(
    -sin_horizon * 0.00455,
    sin_horizon * 0.00455,
    moon_cos - cos_horizon
  );
  if (moon_horizon <= 0.0) {
    return vec3f(0.0);
  }
  let moon_uv = atmosphere_transmittance_uv_radii(
    radius,
    moon_cos,
    environment.bottom_radius,
    environment.top_radius
  );
  let moon_trans = textureSampleLevel(trans, s, moon_uv, 0.0).rgb * moon_horizon;
  return atmosphere_lunar_irradiance_scale(environment) * moon_trans;
}

fn atmosphere_sun_irradiance(
  world: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  s: sampler
) -> vec3f {
  return atmosphere_sun_direct_irradiance(world, environment, trans, s) +
    atmosphere_moon_direct_irradiance(world, environment, trans, s);
}

fn atmosphere_sun_irradiance_uniform(
  world: vec3f,
  environment: PhysicalEnvironmentParameters
) -> vec3f {
  if (environment.ground_sun_transmittance.w > 0.5) {
    return select(vec3f(0.0), environment.sun_irradiance, environment.solar_disabled == 0u);
  }
  let point = atmosphere_world_to_planet_radius(
    world,
    environment.world_to_unit,
    environment.bottom_radius
  );
  let radius = atmosphere_clamp_radius(
    length(point),
    environment.bottom_radius,
    environment.top_radius
  );
  let up = point / max(length(point), 1e-6);
  let sin_horizon = environment.bottom_radius / radius;
  let cos_horizon = -sqrt(max(1.0 - sin_horizon * sin_horizon, 0.0));
  var total = vec3f(0.0);
  if (environment.solar_disabled == 0u) {
    let sun_dir = normalize(environment.sun_direction_world);
    let cosine = clamp(dot(up, sun_dir), -1.0, 1.0);
    let horizon = smoothstep(-sin_horizon * environment.sun_angular_radius, sin_horizon * environment.sun_angular_radius, cosine - cos_horizon);
    if (horizon > 0.0) {
      total += environment.sun_irradiance * (environment.ground_sun_transmittance.rgb * horizon) *
        ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
    }
  }
  if (environment.moon_intensity > 0.0) {
    let moon_dir = normalize(environment.moon_direction_world);
    let moon_cos = clamp(dot(up, moon_dir), -1.0, 1.0);
    let moon_horizon = smoothstep(-sin_horizon * 0.00455, sin_horizon * 0.00455, moon_cos - cos_horizon);
    if (moon_horizon > 0.0) {
      total += atmosphere_lunar_irradiance_scale(environment) *
        (environment.ground_moon_transmittance.rgb * moon_horizon);
    }
  }
  return total;
}

// Physical multi-step lunar single-scattering integral ported from
// sebh/RenderSkyRayMarching.hlsl::IntegrateScatteredLuminance and WickedEngine/skyHF.hlsli.
// Pairs with isotropic lunar MultiScattering integrated into SkyView LUT so arbitrary
// independent moon azimuths produce exact Rayleigh + Cornette-Shanks Mie + Earth shadow
// with zero extra textures and 0.0 ms cost in daytime (moon_intensity == 0).
fn atmosphere_lunar_sky_radiance(
  planet_pos: vec3f,
  direction: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  s: sampler
) -> vec3f {
  if (environment.moon_intensity <= 0.0) {
    return vec3f(0.0);
  }
  let bottom = environment.bottom_radius;
  let top = environment.top_radius;
  let radius = atmosphere_clamp_radius(length(planet_pos), bottom, top - 0.001);
  let origin = normalize(planet_pos) * radius;

  let t_bottom = atmosphere_ray_sphere_intersect_nearest(origin, direction, bottom);
  let t_top = atmosphere_ray_sphere_intersect_nearest(origin, direction, top);
  var t_max = 0.0;
  if (t_bottom < 0.0) {
    if (t_top <= 0.0) {
      return vec3f(0.0);
    }
    t_max = t_top;
  } else if (t_top > 0.0) {
    t_max = min(t_top, t_bottom);
  }
  if (t_max <= 1e-5) {
    return vec3f(0.0);
  }

  let moon_dir = normalize(environment.moon_direction_world);
  let cos_theta = dot(direction, moon_dir);
  let ray_phase = atmosphere_rayleigh_phase(cos_theta);
  let mie_phase = atmosphere_mie_phase(environment.mie_phase_g, cos_theta);
  let lunar_l = atmosphere_lunar_radiance_scale(environment);

  const steps: u32 = 10u;
  const inv_steps: f32 = 1.0 / f32(steps);
  var luminance = vec3f(0.0);
  var throughput = vec3f(1.0);
  for (var i = 0u; i < steps; i++) {
    let f0 = f32(i) * inv_steps;
    let f1 = f32(i + 1u) * inv_steps;
    let t0 = t_max * (f0 * f0);
    let t1 = t_max * (f1 * f1);
    let dt = max(t1 - t0, 1e-6);
    let t = t0 + dt * 0.5;
    let p = origin + direction * t;
    let r = length(p);
    let up = p / max(r, 1e-6);
    let medium = atmosphere_sample_medium(r - bottom, environment);
    let sample_trans = exp(-medium.extinction * dt);

    let local_moon_cos = clamp(dot(moon_dir, up), -1.0, 1.0);
    let t_earth = atmosphere_ray_sphere_intersect_nearest(
      p - up * ATMOSPHERE_PLANET_RADIUS_OFFSET,
      moon_dir,
      bottom
    );
    if (t_earth < 0.0) {
      let m_uv = atmosphere_transmittance_uv_radii(r, local_moon_cos, bottom, top);
      let trans_to_moon = textureSampleLevel(trans, s, m_uv, 0.0).rgb;
      let phase_scat = medium.scattering_mie * mie_phase + medium.scattering_ray * ray_phase;
      let source = lunar_l * trans_to_moon * phase_scat;
      let s_int = (source - source * sample_trans) / medium.extinction;
      luminance += throughput * s_int;
    }
    throughput *= sample_trans;
  }
  return max(luminance, vec3f(0.0));
}

fn atmosphere_sky_radiance_lut(
  planet_pos: vec3f,
  direction: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  sky_view: texture_2d<f32>,
  s: sampler
) -> vec3f {
  let sun_dir = normalize(environment.sun_direction_world);
  let uv = atmosphere_sky_view_direction_uv(
    planet_pos,
    direction,
    sun_dir,
    environment.bottom_radius
  );
  var luminance = textureSampleLevel(sky_view, s, uv, 0.0).rgb;
  luminance += atmosphere_lunar_sky_radiance(planet_pos, direction, environment, trans, s);
  luminance += environment.night_airglow * (0.4 + 0.6 * clamp(direction.y, 0.0, 1.0));
  if (environment.lightning_sky_flash > 0.0) {
    luminance += vec3f(0.65, 0.78, 1.0) * environment.lightning_sky_flash;
  }
  return max(luminance, vec3f(0.0));
}

fn atmosphere_sky_transport_lut(
  planet_pos: vec3f,
  direction: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  sky_view: texture_2d<f32>,
  s: sampler
) -> AtmosphereSkyTransport {
  let radius = atmosphere_clamp_radius(
    length(planet_pos),
    environment.bottom_radius,
    environment.top_radius
  );
  let up = planet_pos / max(length(planet_pos), 1e-6);
  let mu = clamp(dot(up, direction), -1.0, 1.0);
  let hit_ground = atmosphere_ground(radius, mu, environment.bottom_radius);
  var transmittance = vec3f(0.0);
  if (!hit_ground) {
    let t_uv = atmosphere_transmittance_uv_radii(
      radius,
      mu,
      environment.bottom_radius,
      environment.top_radius
    );
    transmittance = textureSampleLevel(trans, s, t_uv, 0.0).rgb;
  }
  let luminance = atmosphere_sky_radiance_lut(
    planet_pos,
    direction,
    environment,
    trans,
    sky_view,
    s
  );
  return AtmosphereSkyTransport(luminance, transmittance);
}

// Fast RGB transmittance ratio with analytical integration guard on grazing paths.
fn atmosphere_transmittance_between(
  start_km: vec3f,
  end_km: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  s: sampler
) -> vec3f {
  let delta = end_km - start_km;
  let dist = length(delta);
  if (dist <= 1e-5) {
    return vec3f(1.0);
  }
  // Over <= 250 m (vs 1.2-8.0 km atmospheric scale heights), midpoint Beer-Lambert is exact to < 1e-6
  // and eliminates 2x transmittance LUT fetches, spherical UV sqrts, and the 8-step raymarch loop indoors.
  if (dist < 0.25) {
    let h_mid = length(0.5 * (start_km + end_km)) - environment.bottom_radius;
    return clamp(exp(-atmosphere_sample_medium(h_mid, environment).extinction * dist), vec3f(0.0), vec3f(1.0));
  }
  let direction = delta / dist;
  let r0 = atmosphere_clamp_radius(length(start_km), environment.bottom_radius, environment.top_radius);
  let r1 = atmosphere_clamp_radius(length(end_km), environment.bottom_radius, environment.top_radius);
  let mu0 = clamp(dot(start_km, direction) / max(r0, 1e-5), -1.0, 1.0);
  let mu1 = clamp(dot(end_km, direction) / max(r1, 1e-5), -1.0, 1.0);
  let ground = atmosphere_ground(r0, mu0, environment.bottom_radius);
  let t0 = textureSampleLevel(
    trans,
    s,
    atmosphere_transmittance_uv_radii(r0, select(mu0, -mu0, ground), environment.bottom_radius, environment.top_radius),
    0.0
  ).rgb;
  let t1 = textureSampleLevel(
    trans,
    s,
    atmosphere_transmittance_uv_radii(r1, select(mu1, -mu1, ground), environment.bottom_radius, environment.top_radius),
    0.0
  ).rgb;
  let numerator = select(t0, t1, ground);
  let denominator = select(t1, t0, ground);
  var ratio = min(numerator / max(denominator, vec3f(1e-20)), vec3f(1.0));
  let unresolved = min(t0, t1) < vec3f(1e-4);
  if (any(unresolved)) {
    let steps = 8u;
    let ds = dist / f32(steps);
    var tau = vec3f(0.0);
    for (var i = 0u; i < steps; i++) {
      let p = start_km + direction * ((f32(i) + 0.5) * ds);
      let h = length(p) - environment.bottom_radius;
      tau += atmosphere_sample_medium(h, environment).extinction * ds;
    }
    ratio = select(ratio, exp(-tau), unresolved);
  }
  return clamp(ratio, vec3f(0.0), vec3f(1.0));
}

// View-frustum Aerial Perspective 3D LUT lookup with explicit Euclidean start offset (km).
// Uses exact distance-linear intra-slice blending for the squared slice distribution
// ((id.z + 0.5) / (N - 0.5))^2 so slices 0..3 (0..500 m) stay accurate without convexity bias.
fn atmosphere_aerial_lookup_offset(
  screen_uv: vec2f,
  start_km: vec3f,
  end_km: vec3f,
  start_offset: f32,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  aerial_lut: texture_3d<f32>,
  s: sampler
) -> AtmosphereTransport {
  let delta = end_km - start_km;
  let dist_km = length(delta);
  if (dist_km <= start_offset + 1e-5) {
    return AtmosphereTransport(vec3f(1.0), vec3f(0.0));
  }
  let range_km = max(environment.aerial_max_distance_km - start_offset, 1e-3);
  let effective_km = min(dist_km - start_offset, range_km);
  let normalized = clamp(effective_km / range_km, 0.0, 1.0);

  let n_max = ATMOSPHERE_AERIAL_SLICE_COUNT - 0.5;
  let first_unit = 0.5 / n_max;
  let first_norm = first_unit * first_unit;
  var w = 0.5 / ATMOSPHERE_AERIAL_SLICE_COUNT;
  var weight = 1.0;
  if (normalized <= first_norm) {
    weight = clamp(normalized / max(first_norm, 1e-12), 0.0, 1.0);
    w = 0.5 / ATMOSPHERE_AERIAL_SLICE_COUNT;
  } else {
    let slice_f = sqrt(normalized) * n_max;
    let z = min(floor(slice_f - 0.5), ATMOSPHERE_AERIAL_SLICE_COUNT - 2.0);
    let s0 = (z + 0.5) / n_max;
    let s1 = (z + 1.5) / n_max;
    let n0 = s0 * s0;
    let n1 = s1 * s1;
    let alpha = clamp((normalized - n0) / max(n1 - n0, 1e-12), 0.0, 1.0);
    w = (z + 0.5 + alpha) / ATMOSPHERE_AERIAL_SLICE_COUNT;
  }

  let ap = weight * textureSampleLevel(aerial_lut, s, vec3f(screen_uv, w), 0.0);
  let seg_start = select(start_km, start_km + (delta / dist_km) * start_offset, start_offset > 0.0);
  let transmittance = atmosphere_transmittance_between(seg_start, end_km, environment, trans, s);
  return AtmosphereTransport(transmittance, max(ap.rgb, vec3f(0.0)));
}

fn atmosphere_aerial_lookup(
  screen_uv: vec2f,
  start_km: vec3f,
  end_km: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  aerial_lut: texture_3d<f32>,
  s: sampler
) -> AtmosphereTransport {
  return atmosphere_aerial_lookup_offset(
    screen_uv,
    start_km,
    end_km,
    environment.aerial_start_distance_km,
    environment,
    trans,
    aerial_lut,
    s
  );
}

// Actual local Air source/extinction from the same finite off-axis transport.
struct AtmosphereSegmentField { source:vec3f, extinction:vec3f, valid:bool }
fn atmosphere_segment_field_km(p:vec3f,direction:vec3f,environment:PhysicalEnvironmentParameters,
    trans:texture_2d<f32>,multi_scat:texture_2d<f32>,s:sampler)->AtmosphereSegmentField {
  let sun_dir = normalize(environment.sun_direction_world);
  let cos_theta = dot(direction, sun_dir);
  let ray_phase = atmosphere_rayleigh_phase(cos_theta);
  let mie_phase = atmosphere_mie_phase(environment.mie_phase_g, cos_theta);
  let sun_scale = select(
    environment.sun_irradiance * ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE,
    vec3f(0.0),
    environment.solar_disabled != 0u
  );
  let moon_dir = normalize(environment.moon_direction_world);
  let moon_cos_theta = dot(direction, moon_dir);
  let moon_ray_phase = atmosphere_rayleigh_phase(moon_cos_theta);
  let moon_mie_phase = atmosphere_mie_phase(environment.mie_phase_g, moon_cos_theta);
  let lunar_scale = atmosphere_lunar_radiance_scale(environment);

    let r = atmosphere_clamp_radius(length(p), environment.bottom_radius, environment.top_radius);
    let up = p / max(length(p), 1e-6);
    let medium = atmosphere_sample_medium(r - environment.bottom_radius, environment);


    let sun_cos = clamp(dot(up, sun_dir), -1.0, 1.0);
    let t_uv = atmosphere_transmittance_uv_radii(
      r,
      sun_cos,
      environment.bottom_radius,
      environment.top_radius
    );
    let sun_trans = textureSampleLevel(trans, s, t_uv, 0.0).rgb;
    let earth_shadow = select(1.0, 0.0, atmosphere_ground(r, sun_cos, environment.bottom_radius));
    let ms_uv = atmosphere_multi_scattering_uv(
      r,
      sun_cos,
      environment.bottom_radius,
      environment.top_radius
    );
    let ms = textureSampleLevel(multi_scat, s, ms_uv, 0.0).rgb;

    let phase_scatter = medium.scattering_ray * ray_phase + medium.scattering_mie * mie_phase;
    var source = sun_scale * (earth_shadow * sun_trans * phase_scatter + ms * medium.scattering);
    if (environment.moon_intensity > 0.0) {
      let moon_cos = clamp(dot(up, moon_dir), -1.0, 1.0);
      let moon_shadow = select(1.0, 0.0, atmosphere_ground(r, moon_cos, environment.bottom_radius));
      let m_t_uv = atmosphere_transmittance_uv_radii(
        r,
        moon_cos,
        environment.bottom_radius,
        environment.top_radius
      );
      let moon_trans = textureSampleLevel(trans, s, m_t_uv, 0.0).rgb;
      let m_ms_uv = atmosphere_multi_scattering_uv(
        r,
        moon_cos,
        environment.bottom_radius,
        environment.top_radius
      );
      let moon_ms = textureSampleLevel(multi_scat, s, m_ms_uv, 0.0).rgb;
      let moon_phase_scatter =
        medium.scattering_ray * moon_ray_phase + medium.scattering_mie * moon_mie_phase;
      source += lunar_scale * (moon_shadow * moon_trans * moon_phase_scatter + moon_ms * medium.scattering);
    }

  return AtmosphereSegmentField(source,medium.extinction,true);
}
// Convert existing source units (per km) exactly to the common current
// gas field units (per world unit). No camera projection or aerial LUT.
fn atmosphere_world_segment_field(world:vec3f,direction:vec3f,environment:PhysicalEnvironmentParameters,
    trans:texture_2d<f32>,multi_scat:texture_2d<f32>,s:sampler)->AtmosphereSegmentField {
  if environment.aerial_disabled!=0u||environment.diagnostic_mode!=0u{return AtmosphereSegmentField(vec3f(0.0),vec3f(0.0),true);}
  if !(environment.world_to_unit>0.0)||!all(abs(world)<=vec3f(3.402823466e38))||!all(abs(direction)<=vec3f(1.0001)){return AtmosphereSegmentField(vec3f(0.0),vec3f(0.0),false);}
  let p=atmosphere_world_to_planet_radius(world,environment.world_to_unit,environment.bottom_radius);
  if length(p)>environment.top_radius{return AtmosphereSegmentField(vec3f(0.0),vec3f(0.0),true);}
  let field=atmosphere_segment_field_km(p,direction,environment,trans,multi_scat,s);
  let source=field.source*environment.world_to_unit*environment.sky_luminance_scale;
  let extinction=field.extinction*environment.world_to_unit;
  let valid=field.valid&&all(source>=vec3f(0.0))&&all(source<=vec3f(3.402823466e38))&&all(extinction>=vec3f(0.0))&&all(extinction<=vec3f(3.402823466e38));
  return AtmosphereSegmentField(source,extinction,valid);
}

// Arbitrary world-space segment atmospheric transport using Transmittance + MultiScattering (2D LUTs).
// Used by non-frustum rays (SSSR reflections).
fn atmosphere_segment_transport(
  start_km: vec3f,
  end_km: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  multi_scat: texture_2d<f32>,
  s: sampler
) -> AtmosphereTransport {
  let delta = end_km - start_km;
  let dist = length(delta);
  if (dist <= 1e-5) {
    return AtmosphereTransport(vec3f(1.0), vec3f(0.0));
  }
  let dir = delta / dist;
  let steps = u32(clamp(ceil(dist * 0.5), 2.0, 8.0));
  let ds = dist / f32(steps);
  var luminance = vec3f(0.0);
  var throughput = vec3f(1.0);
  for (var i = 0u; i < steps; i++) {
    let t = (f32(i) + 0.5) * ds;
    let p = start_km + dir * t;
    let field=atmosphere_segment_field_km(p,dir,environment,trans,multi_scat,s);
    let sample_trans=exp(-field.extinction*ds);
    let s_int = (field.source - field.source * sample_trans) / field.extinction;
    luminance += throughput * s_int;
    throughput *= sample_trans;
  }
  return AtmosphereTransport(
    clamp(throughput, vec3f(0.0), vec3f(1.0)),
    max(luminance, vec3f(0.0))
  );
}
`;
}

export const ATMOSPHERE_RUNTIME_WGSL = atmosphereRuntimeWgsl();
