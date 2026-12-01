/**
 * Runtime Hillaire EGSR 2020 4-LUT sampling & transport WGSL.
 * Ported from sebh/UnrealEngineSkyAtmosphere (commit 183ead5bdacc701b3b626347a680a2f3cd3d4fbd, MIT).
 * License: engine/src/render/assets/atmosphere/LICENSE-UnrealEngineSkyAtmosphere.txt.
 *
 * Adapted to EEngine Y-up planet coordinates, linear Rec.709 physical luminance units,
 * World/View LUT isolation, and smooth solar-to-lunar night transitions.
 */
import { ATMOSPHERE_WORLD_COORDINATES_WGSL } from "./coordinates.js";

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
const ATMOSPHERE_BOTTOM_RADIUS: f32 = 6360.0;
const ATMOSPHERE_TOP_RADIUS: f32 = 6460.0;

// 176-byte aligned uniform matching packPhysicalAtmosphereUniform in PhysicalEnvironmentState.ts.
struct PhysicalEnvironmentParameters {
  sun_direction_world: vec3f,
  world_to_unit: f32,
  sun_irradiance: vec3f,
  generation: f32,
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

fn atmosphere_sun_irradiance(
  world: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  s: sampler
) -> vec3f {
  if (environment.solar_disabled != 0u) {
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
  let sun_dir = normalize(environment.sun_direction_world);
  let cosine = clamp(dot(up, sun_dir), -1.0, 1.0);
  let sin_horizon = environment.bottom_radius / radius;
  let cos_horizon = -sqrt(max(1.0 - sin_horizon * sin_horizon, 0.0));
  let horizon = smoothstep(-sin_horizon * 0.004675, sin_horizon * 0.004675, cosine - cos_horizon);
  let uv = atmosphere_transmittance_uv_radii(
    radius,
    cosine,
    environment.bottom_radius,
    environment.top_radius
  );
  let transmission = textureSampleLevel(trans, s, uv, 0.0).rgb * horizon;
  var direct = environment.sun_irradiance * transmission *
    ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;

  // Smooth moonlight handoff when the sun is below the horizon and moon is above it.
  if (environment.moon_intensity > 0.0) {
    let moon_dir = normalize(environment.moon_direction_world);
    let moon_cos = clamp(dot(up, moon_dir), -1.0, 1.0);
    let moon_horizon = smoothstep(
      -sin_horizon * 0.00455,
      sin_horizon * 0.00455,
      moon_cos - cos_horizon
    );
    if (moon_horizon > 0.0) {
      let moon_uv = atmosphere_transmittance_uv_radii(
        radius,
        moon_cos,
        environment.bottom_radius,
        environment.top_radius
      );
      let moon_trans = textureSampleLevel(trans, s, moon_uv, 0.0).rgb * moon_horizon;
      let lunar_irradiance = vec3f(0.022, 0.030, 0.048) * environment.moon_intensity;
      direct += lunar_irradiance * moon_trans;
    }
  }
  return direct;
}

// Smooth analytic lunar sky scatter evaluated omnidirectionally from Transmittance + MultiScatter,
// so the moon can occupy any azimuth independent of the sun without LUT frame switching.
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
  let radius = atmosphere_clamp_radius(
    length(planet_pos),
    environment.bottom_radius,
    environment.top_radius
  );
  let up = planet_pos / max(length(planet_pos), 1e-6);
  let moon_dir = normalize(environment.moon_direction_world);
  let moon_cos = dot(up, moon_dir);
  let moon_elev = smoothstep(-0.08, 0.12, moon_cos);
  if (moon_elev <= 0.0) {
    return vec3f(0.0);
  }
  let view_cos = dot(up, direction);
  let cos_theta = dot(direction, moon_dir);
  let ray_phase = atmosphere_rayleigh_phase(cos_theta);
  let mie_phase = atmosphere_mie_phase(environment.mie_phase_g, cos_theta);
  let moon_uv = atmosphere_transmittance_uv_radii(
    radius,
    max(moon_cos, -0.1),
    environment.bottom_radius,
    environment.top_radius
  );
  let moon_trans = textureSampleLevel(trans, s, moon_uv, 0.0).rgb;
  let optical_len = clamp(1.0 / max(view_cos + 0.15, 0.12), 0.5, 8.0);
  let ray_scatter = environment.rayleigh_scattering * 10.0 * ray_phase * optical_len;
  let mie_scatter = environment.mie_scattering * 1.4 * mie_phase * min(optical_len, 4.0);
  // Scaled into the same linear Rec.709 physical luminance space as daytime SkyView LUT.
  let lunar_color = vec3f(0.28, 0.42, 0.72) * (environment.moon_intensity * moon_elev) *
    ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
  return max((ray_scatter + mie_scatter) * moon_trans * lunar_color, vec3f(0.0));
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

// View-frustum Aerial Perspective 3D LUT lookup (1x trilinear + colored transmittance).
fn atmosphere_aerial_lookup(
  screen_uv: vec2f,
  start_km: vec3f,
  end_km: vec3f,
  environment: PhysicalEnvironmentParameters,
  trans: texture_2d<f32>,
  aerial_lut: texture_3d<f32>,
  s: sampler
) -> AtmosphereTransport {
  let delta = end_km - start_km;
  let dist_km = length(delta);
  let start_offset = environment.aerial_start_distance_km;
  if (dist_km <= start_offset + 1e-5) {
    return AtmosphereTransport(vec3f(1.0), vec3f(0.0));
  }
  let range_km = max(environment.aerial_max_distance_km - start_offset, 1e-3);
  let effective_km = min(dist_km - start_offset, range_km);
  let normalized = clamp(effective_km / range_km, 0.0, 1.0);
  var slice = normalized * ATMOSPHERE_AERIAL_SLICE_COUNT;
  var weight = 1.0;
  if (slice < 0.5) {
    weight = clamp(slice * 2.0, 0.0, 1.0);
    slice = 0.5;
  }
  let w = sqrt(slice / ATMOSPHERE_AERIAL_SLICE_COUNT);
  let ap = weight * textureSampleLevel(aerial_lut, s, vec3f(screen_uv, w), 0.0);
  let seg_start = select(start_km, start_km + (delta / dist_km) * start_offset, start_offset > 0.0);
  let transmittance = atmosphere_transmittance_between(seg_start, end_km, environment, trans, s);
  return AtmosphereTransport(transmittance, max(ap.rgb, vec3f(0.0)));
}

// Arbitrary world-space segment atmospheric transport using Transmittance + MultiScattering (2D LUTs).
// Used by non-frustum rays (SSSR reflections and transitional W1 cloud/fog segments).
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
  let sun_dir = normalize(environment.sun_direction_world);
  let cos_theta = dot(dir, sun_dir);
  let ray_phase = atmosphere_rayleigh_phase(cos_theta);
  let mie_phase = atmosphere_mie_phase(environment.mie_phase_g, cos_theta);
  let sun_scale = select(
    environment.sun_irradiance * ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE,
    vec3f(0.0),
    environment.solar_disabled != 0u
  );

  let steps = u32(clamp(ceil(dist * 0.5), 2.0, 8.0));
  let ds = dist / f32(steps);
  var luminance = vec3f(0.0);
  var throughput = vec3f(1.0);
  for (var i = 0u; i < steps; i++) {
    let t = (f32(i) + 0.5) * ds;
    let p = start_km + dir * t;
    let r = atmosphere_clamp_radius(length(p), environment.bottom_radius, environment.top_radius);
    let up = p / max(length(p), 1e-6);
    let medium = atmosphere_sample_medium(r - environment.bottom_radius, environment);
    let sample_trans = exp(-medium.extinction * ds);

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
    let source = sun_scale * (earth_shadow * sun_trans * phase_scatter + ms * medium.scattering);
    let s_int = (source - source * sample_trans) / medium.extinction;
    luminance += throughput * s_int;
    throughput *= sample_trans;
  }
  return AtmosphereTransport(
    clamp(throughput, vec3f(0.0), vec3f(1.0)),
    max(luminance, vec3f(0.0))
  );
}

// Transitional segment transport helper for W1 cloud/fog callers that only pass
// sun direction, solar irradiance, and the 2D Transmittance + MultiScattering LUTs.
fn atmosphere_cloud_segment(
  start_km: vec3f,
  end_km: vec3f,
  sun_dir: vec3f,
  sun_irradiance: vec3f,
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
  let cos_theta = dot(dir, sun_dir);
  let ray_phase = atmosphere_rayleigh_phase(cos_theta);
  let mie_phase = atmosphere_mie_phase(0.8, cos_theta);
  let sun_scale = sun_irradiance * ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;

  let steps = u32(clamp(ceil(dist * 0.4), 2.0, 6.0));
  let ds = dist / f32(steps);
  var luminance = vec3f(0.0);
  var throughput = vec3f(1.0);
  for (var i = 0u; i < steps; i++) {
    let t = (f32(i) + 0.5) * ds;
    let p = start_km + dir * t;
    let r = atmosphere_clamp_radius(length(p), ATMOSPHERE_BOTTOM_RADIUS, ATMOSPHERE_TOP_RADIUS);
    let up = p / max(length(p), 1e-6);
    let h = max(r - ATMOSPHERE_BOTTOM_RADIUS, 0.0);
    let s_ray = exp(-h * 0.125) * vec3f(0.005802, 0.013558, 0.0331);
    let d_mie = exp(-h * 0.8333333333333334);
    let s_mie = d_mie * vec3f(0.003996);
    let e_mie = d_mie * vec3f(0.00444);
    let a_ozo = clamp(1.0 - abs(h - 25.0) / 15.0, 0.0, 1.0) * vec3f(0.00065, 0.001881, 0.000085);
    let scattering = s_ray + s_mie;
    let extinction = max(s_ray + e_mie + a_ozo, vec3f(1e-7));
    let sample_trans = exp(-extinction * ds);

    let sun_cos = clamp(dot(up, sun_dir), -1.0, 1.0);
    let t_uv = atmosphere_transmittance_uv_radii(
      r,
      sun_cos,
      ATMOSPHERE_BOTTOM_RADIUS,
      ATMOSPHERE_TOP_RADIUS
    );
    let sun_trans = textureSampleLevel(trans, s, t_uv, 0.0).rgb;
    let earth_shadow = select(1.0, 0.0, atmosphere_ground(r, sun_cos, ATMOSPHERE_BOTTOM_RADIUS));
    let ms_uv = atmosphere_multi_scattering_uv(
      r,
      sun_cos,
      ATMOSPHERE_BOTTOM_RADIUS,
      ATMOSPHERE_TOP_RADIUS
    );
    let ms = textureSampleLevel(multi_scat, s, ms_uv, 0.0).rgb;

    let phase_scat = s_ray * ray_phase + s_mie * mie_phase;
    let source = sun_scale * (earth_shadow * sun_trans * phase_scat + ms * scattering);
    let s_int = (source - source * sample_trans) / extinction;
    luminance += throughput * s_int;
    throughput *= sample_trans;
  }
  return AtmosphereTransport(
    clamp(throughput, vec3f(0.0), vec3f(1.0)),
    max(luminance, vec3f(0.0))
  );
}

fn atmosphere_sky_transport_cloud(
  planet_pos: vec3f,
  direction: vec3f,
  sun_dir: vec3f,
  trans: texture_2d<f32>,
  sky_view: texture_2d<f32>,
  s: sampler
) -> AtmosphereSkyTransport {
  let radius = atmosphere_clamp_radius(length(planet_pos), ATMOSPHERE_BOTTOM_RADIUS, ATMOSPHERE_TOP_RADIUS);
  let up = planet_pos / max(length(planet_pos), 1e-6);
  let mu = clamp(dot(up, direction), -1.0, 1.0);
  var transmittance = vec3f(0.0);
  if (!atmosphere_ground(radius, mu, ATMOSPHERE_BOTTOM_RADIUS)) {
    let t_uv = atmosphere_transmittance_uv_radii(
      radius,
      mu,
      ATMOSPHERE_BOTTOM_RADIUS,
      ATMOSPHERE_TOP_RADIUS
    );
    transmittance = textureSampleLevel(trans, s, t_uv, 0.0).rgb;
  }
  let uv = atmosphere_sky_view_direction_uv(planet_pos, direction, sun_dir, ATMOSPHERE_BOTTOM_RADIUS);
  let luminance = max(textureSampleLevel(sky_view, s, uv, 0.0).rgb, vec3f(0.0));
  return AtmosphereSkyTransport(luminance, transmittance);
}
`;
}

export const ATMOSPHERE_RUNTIME_WGSL = atmosphereRuntimeWgsl();
