/**
 * Celestial rendering helpers for physical sky background composition:
 * - Anti-aliased solar disk (physical solar angular radius 0.004675 rad)
 * - Anti-aliased lunar disk with 3D multi-octave fBm maria & cellular crater albedo,
 *   physical Lommel-Seeliger lunar regolith shading, phase terminator, and Earthshine
 * - Equal-area cube-projected 3x3 neighbor-search starfield (zero cell-edge clipping),
 *   Planckian O/B/A/F/G/K/M blackbody colors, power-law magnitude distribution,
 *   airmass-dependent atmospheric scintillation, and Transmittance LUT extinction
 *
 * Per architecture contract (docs/history/design/eengine-dynamic-sky-weather-2026-12.md):
 * no artificial solar/lunar 22-degree ice halo, lens flare, or rainbow is synthesized here;
 * atmospheric glow around the sun and moon comes strictly from Hillaire Rayleigh + Mie scattering.
 */
export function atmosphereCelestialWgsl(compute = false): string {
  const filterExpr = (varName: string, targetDir: string) =>
    compute
      ? `max(abs(dot(ray_x - ${targetDir}, ray_x - ${targetDir}) - ${varName}) + abs(dot(ray_y - ${targetDir}, ray_y - ${targetDir}) - ${varName}), 1e-12)`
      : `max(fwidth(${varName}), 1e-12)`;

  return /* wgsl */ `
const ATMOSPHERE_SUN_ANGULAR_RADIUS: f32 = 0.004675;
// Offline double-precision 2 * (1 - cos(radius)) to avoid f32 catastrophic cancellation.
const ATMOSPHERE_SUN_CHORD_THRESHOLD: f32 = ${2 * (1 - Math.cos(0.004675))};
const ATMOSPHERE_MOON_ANGULAR_RADIUS: f32 = 0.00455;
const ATMOSPHERE_MOON_CHORD_THRESHOLD: f32 = ${2 * (1 - Math.cos(0.00455))};
const ATMOSPHERE_INV_HALF_PI: f32 = 0.6366197723675814;

fn atmosphere_sun_coverage(
  ray: vec3f,
  sun: vec3f${compute ? ",\n  ray_x: vec3f,\n  ray_y: vec3f" : ""}
) -> f32 {
  let chord = ray - sun;
  let chord_squared = dot(chord, chord);
  let filter_width = ${filterExpr("chord_squared", "sun")};
  if (chord_squared < ATMOSPHERE_SUN_CHORD_THRESHOLD) {
    return 1.0 - smoothstep(
      ATMOSPHERE_SUN_CHORD_THRESHOLD - filter_width,
      ATMOSPHERE_SUN_CHORD_THRESHOLD,
      chord_squared
    );
  }
  return 0.0;
}

fn atmosphere_solar_luminance(irradiance: vec3f) -> vec3f {
  // Cap to rgba16float finite max (65504) so SI-unit physical skies never inject +Inf on direct sun-disc pixels;
  // default EV100-normalized irradiance (~27,850) stays bit-identical.
  return min(
    irradiance / (3.141592653589793 *
      ATMOSPHERE_SUN_ANGULAR_RADIUS * ATMOSPHERE_SUN_ANGULAR_RADIUS) *
      vec3f(98242.786222, 69954.398112, 66475.012354) * ATMOSPHERE_LUMINANCE_SCALE,
    vec3f(65504.0)
  );
}

// Full-resolution physical Mie inner solar corona (restores only the sharp 0.3-4 deg forward
// aerosol peak under-sampled by the 192x108 SkyView LUT without double-counting the LUT's broad
// >4 deg Mie gradient or squaring atmospheric transmittance into a murky peach halo).
fn atmosphere_solar_aureole_radiance(
  ray: vec3f,
  sun: vec3f,
  sun_direct_irr: vec3f,
  sky_transmittance: vec3f,
  mie_scattering_r: f32
) -> vec3f {
  let cos_theta = dot(ray, sun);
  // Early out outside ~16 deg (and below horizon where sky_transmittance == 0).
  let above_horizon = smoothstep(0.0, 0.02, max(sky_transmittance.r, max(sky_transmittance.g, sky_transmittance.b)));
  if (cos_theta <= 0.96 || above_horizon <= 0.0 || all(sun_direct_irr <= vec3f(1e-7))) {
    return vec3f(0.0);
  }
  let theta = acos(clamp(cos_theta, -1.0, 1.0));
  let turb = clamp(mie_scattering_r / 0.003996, 0.25, 3.0);
  // C2 smooth cutoff window guarantees exact zero value and slope well before 16 deg.
  let window = smoothstep(0.96, 0.994, cos_theta);
  // Tight crisp inner corona hugging the 0.27-deg solar disk + delicate ~2-deg Mie bridge into SkyView LUT.
  let inner_corona = exp(-pow(theta / 0.009, 1.15)) * 0.14;
  let soft_veil = exp(-pow(theta / 0.032, 1.35)) * 0.018;
  let turbidity_scale = 0.65 + 0.35 * turb;
  // sun_direct_irr already carries single-path ground transmittance T (do not multiply by T^2).
  return sun_direct_irr * ((inner_corona + soft_veil) * window * turbidity_scale * above_horizon);
}

fn atmosphere_moon_coverage(
  ray: vec3f,
  moon: vec3f${compute ? ",\n  ray_x: vec3f,\n  ray_y: vec3f" : ""}
) -> f32 {
  let chord = ray - moon;
  let chord_squared = dot(chord, chord);
  let filter_width = ${filterExpr("chord_squared", "moon")};
  if (chord_squared < ATMOSPHERE_MOON_CHORD_THRESHOLD) {
    return 1.0 - smoothstep(
      ATMOSPHERE_MOON_CHORD_THRESHOLD - filter_width,
      ATMOSPHERE_MOON_CHORD_THRESHOLD,
      chord_squared
    );
  }
  return 0.0;
}

fn atmosphere_celestial_hash3(p: vec3f) -> vec3f {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.xxy + q.yxx) * q.zyx);
}

fn atmosphere_celestial_hash1(p: vec3f) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

fn atmosphere_moon_value_noise(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let n000 = atmosphere_celestial_hash1(i + vec3f(0.0, 0.0, 0.0));
  let n100 = atmosphere_celestial_hash1(i + vec3f(1.0, 0.0, 0.0));
  let n010 = atmosphere_celestial_hash1(i + vec3f(0.0, 1.0, 0.0));
  let n110 = atmosphere_celestial_hash1(i + vec3f(1.0, 1.0, 0.0));
  let n001 = atmosphere_celestial_hash1(i + vec3f(0.0, 0.0, 1.0));
  let n101 = atmosphere_celestial_hash1(i + vec3f(1.0, 0.0, 1.0));
  let n011 = atmosphere_celestial_hash1(i + vec3f(0.0, 1.0, 1.0));
  let n111 = atmosphere_celestial_hash1(i + vec3f(1.0, 1.0, 1.0));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  let nxy0 = mix(nx00, nx10, u.y);
  let nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
}

fn atmosphere_moon_fbm(p: vec3f) -> f32 {
  var pos = p;
  var sum = 0.0;
  var amp = 0.52;
  for (var o = 0u; o < 4u; o++) {
    sum += amp * atmosphere_moon_value_noise(pos);
    pos = pos * 2.07 + vec3f(13.7, 7.3, 19.1);
    amp *= 0.48;
  }
  return sum;
}

fn atmosphere_moon_crater_field(p: vec3f) -> f32 {
  let base = floor(p);
  let local = fract(p);
  var min_d2 = 4.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let off = vec3f(f32(dx), f32(dy), f32(dz));
        let h = atmosphere_celestial_hash3(base + off);
        let delta = off + h - local;
        min_d2 = min(min_d2, dot(delta, delta));
      }
    }
  }
  let r = sqrt(min_d2);
  // Subtle crater bowl darkening and bright ejecta rim.
  let bowl = smoothstep(0.18, 0.42, r);
  let rim = exp(-pow((r - 0.42) * 8.5, 2.0)) * 0.14;
  return clamp(0.84 + 0.16 * bowl + rim, 0.72, 1.12);
}

fn atmosphere_moon_disk_radiance(
  ray: vec3f,
  moon_dir: vec3f,
  sun_dir: vec3f,
  moon_intensity: f32${compute ? ",\n  ray_x: vec3f,\n  ray_y: vec3f" : ""}
) -> vec3f {
  if (moon_intensity <= 0.0) {
    return vec3f(0.0);
  }
  let coverage = atmosphere_moon_coverage(ray, moon_dir${compute ? ", ray_x, ray_y" : ""});
  if (coverage <= 0.0) {
    return vec3f(0.0);
  }
  let ref_up = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(moon_dir.y) > 0.99);
  let tangent_x = normalize(cross(ref_up, moon_dir));
  let tangent_y = cross(moon_dir, tangent_x);
  let local_uv = vec2f(dot(ray - moon_dir, tangent_x), dot(ray - moon_dir, tangent_y)) /
    ATMOSPHERE_MOON_ANGULAR_RADIUS;
  let r2 = dot(local_uv, local_uv);
  let sphere_z = sqrt(max(1.0 - r2, 0.0));
  let sphere_local = normalize(vec3f(local_uv, sphere_z));
  let world_normal = normalize(tangent_x * local_uv.x + tangent_y * local_uv.y - moon_dir * sphere_z);

  // 3D sphere-mapped dark basaltic maria basins + micro-crater highlands albedo.
  let maria_raw = atmosphere_moon_fbm(sphere_local * 2.6 + vec3f(1.4, -0.8, 2.1));
  let maria_mask = smoothstep(0.42, 0.66, maria_raw);
  let micro_detail = atmosphere_moon_fbm(sphere_local * 9.5 + vec3f(-3.1, 4.2, 1.7));
  let craters = atmosphere_moon_crater_field(sphere_local * 5.8 + vec3f(2.3, 1.1, -0.9));
  let regolith_albedo = mix(
    vec3f(0.44, 0.45, 0.48),
    vec3f(0.92, 0.93, 0.95),
    maria_mask
  ) * (0.86 + 0.24 * micro_detail) * craters;

  // Physical Lommel-Seeliger lunar regolith reflectance (flat full-moon brightness, sharp terminator)
  // plus subtle Earthshine on the shadowed crescent hemisphere.
  let mu_v = max(sphere_z, 0.02);
  let mu_l = dot(world_normal, sun_dir);
  let lit_cos = max(mu_l, 0.0);
  let terminator = smoothstep(-0.04, 0.06, mu_l);
  let lommel_seeliger = (lit_cos / max(lit_cos + mu_v, 0.05)) * 2.0 * terminator;
  let earthshine = 0.018 * (0.45 + 0.55 * sphere_z);
  let edge_soft = 0.72 + 0.28 * smoothstep(0.0, 0.28, sphere_z);
  let lunar_tint = vec3f(0.95, 0.97, 1.02);
  return regolith_albedo * lunar_tint * (moon_intensity * 0.95 * (lommel_seeliger + earthshine) * edge_soft * coverage);
}

fn atmosphere_star_blackbody_tint(u: f32) -> vec3f {
  // Approximate Planckian stellar distribution: rare hot O/B blue-white, common F/G white, warm K/M amber.
  if (u < 0.22) {
    let t = u / 0.22;
    return mix(vec3f(0.64, 0.78, 1.00), vec3f(0.86, 0.92, 1.00), t);
  }
  if (u < 0.68) {
    let t = (u - 0.22) / 0.46;
    return mix(vec3f(0.86, 0.92, 1.00), vec3f(1.00, 0.96, 0.89), t);
  }
  let t = (u - 0.68) / 0.32;
  return mix(vec3f(1.00, 0.96, 0.89), vec3f(1.00, 0.72, 0.46), t);
}

fn atmosphere_direction_to_cube_face(direction: vec3f) -> vec3f {
  let a = abs(direction);
  var face = 0.0;
  var uv = vec2f(0.0);
  if (a.x >= a.y && a.x >= a.z) {
    let inv_m = 1.0 / max(a.x, 1e-6);
    if (direction.x >= 0.0) {
      face = 0.0;
      uv = vec2f(-direction.z, direction.y) * inv_m;
    } else {
      face = 1.0;
      uv = vec2f(direction.z, direction.y) * inv_m;
    }
  } else if (a.y >= a.x && a.y >= a.z) {
    let inv_m = 1.0 / max(a.y, 1e-6);
    if (direction.y >= 0.0) {
      face = 2.0;
      uv = vec2f(direction.x, -direction.z) * inv_m;
    } else {
      face = 3.0;
      uv = vec2f(direction.x, direction.z) * inv_m;
    }
  } else {
    let inv_m = 1.0 / max(a.z, 1e-6);
    if (direction.z >= 0.0) {
      face = 4.0;
      uv = vec2f(direction.x, direction.y) * inv_m;
    } else {
      face = 5.0;
      uv = vec2f(-direction.x, direction.y) * inv_m;
    }
  }
  // Equal-angle atan warp eliminates cube-corner star bunching for uniform celestial density.
  let equal_uv = atan(uv) * ATMOSPHERE_INV_HALF_PI;
  return vec3f(equal_uv * 0.5 + 0.5, face);
}

fn atmosphere_starfield_layer(
  cube_face: vec3f,
  grid_scale: f32,
  threshold: f32,
  psf_sharpness: f32,
  time_seconds: f32,
  scintillation_strength: f32,
  seed_offset: f32
) -> vec3f {
  let scaled = cube_face.xy * grid_scale;
  let base_cell = floor(scaled);
  let max_cell = grid_scale - 1.0;
  var accum = vec3f(0.0);

  // 3x3 neighbor cell search eliminates star PSF clipping across cell boundaries.
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let cell = base_cell + vec2f(f32(dx), f32(dy));
      if (cell.x < 0.0 || cell.y < 0.0 || cell.x > max_cell || cell.y > max_cell) {
        continue;
      }
      let key = vec3f(cell, cube_face.z * 17.0 + seed_offset);
      let h1 = atmosphere_celestial_hash3(key);
      if (h1.x < threshold) {
        continue;
      }
      let h2 = atmosphere_celestial_hash3(key + vec3f(41.3, 19.7, 7.1));
      // Keep star center inset so PSF never clips on cube-face perimeter edges either.
      let star_pos = cell + vec2f(0.24, 0.24) + h1.yz * 0.52;
      let delta = scaled - star_pos;
      let d2 = dot(delta, delta);
      let core = exp(-d2 * psf_sharpness);
      if (core < 1e-4) {
        continue;
      }
      let rank = (h1.x - threshold) / max(1.0 - threshold, 1e-5);
      let magnitude = 0.14 + 2.2 * pow(rank, 4.0);
      let color = atmosphere_star_blackbody_tint(h2.x);
      let freq = 2.4 + 4.2 * h2.y;
      let phase = time_seconds * freq + h2.z * 62.831853;
      let twinkle = 1.0 + scintillation_strength * (0.30 * sin(phase) + 0.14 * sin(phase * 2.17 + h1.y * 6.283));
      accum += color * (core * magnitude * max(twinkle, 0.35));
    }
  }
  return accum;
}

fn atmosphere_starfield_radiance(
  direction: vec3f,
  star_intensity: f32,
  transmittance: vec3f,
  time_seconds: f32
) -> vec3f {
  if (star_intensity <= 0.0 || direction.y <= 0.0 || max(transmittance.r, max(transmittance.g, transmittance.b)) < 1e-4) {
    return vec3f(0.0);
  }
  let horizon_fade = smoothstep(0.0, 0.14, direction.y);
  // Atmospheric turbulence increases scintillation toward the horizon (higher airmass).
  let scintillation = clamp(0.16 + 0.62 * pow(1.0 - clamp(direction.y, 0.0, 1.0), 1.6), 0.16, 0.78);
  let cube_face = atmosphere_direction_to_cube_face(direction);

  // Layer 1: crisp Nyquist-matched 1st-3rd magnitude hero stars (~2 px diameter at 1080p).
  let bright_stars = atmosphere_starfield_layer(
    cube_face,
    176.0,
    0.962,
    140.0,
    time_seconds,
    scintillation,
    0.0
  );
  // Layer 2: dense fine 4th-6th magnitude background stars (~1.5 px diameter at 1080p).
  let faint_stars = atmosphere_starfield_layer(
    cube_face,
    320.0,
    0.972,
    85.0,
    time_seconds,
    scintillation * 0.85,
    101.0
  );
  let stars = bright_stars * 1.35 + faint_stars * 0.45;
  return stars * transmittance * (star_intensity * horizon_fade * 0.042);
}
`;
}

export const ATMOSPHERE_CELESTIAL_WGSL = atmosphereCelestialWgsl();
