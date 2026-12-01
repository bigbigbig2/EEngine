/**
 * Celestial rendering helpers for physical sky background composition:
 * - Anti-aliased solar disk (matching physical solar angular radius 0.004675 rad)
 * - Anti-aliased lunar disk with subtle procedural maria albedo modulation
 * - Night airglow & procedural multi-scale starfield (occluded by transmittance & clouds)
 *
 * Per architecture contract (docs/design/eengine-dynamic-sky-weather-2026-12.md):
 * no artificial solar halo, 22-degree ice halo, lens flare, or rainbow is synthesized here;
 * atmospheric glow around the sun/moon comes strictly from Hillaire Mie scattering.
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
  return irradiance / (3.141592653589793 *
    ATMOSPHERE_SUN_ANGULAR_RADIUS * ATMOSPHERE_SUN_ANGULAR_RADIUS) *
    vec3f(98242.786222, 69954.398112, 66475.012354) * ATMOSPHERE_LUMINANCE_SCALE;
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
  let normal = normalize(tangent_x * local_uv.x + tangent_y * local_uv.y - moon_dir * sphere_z);
  let phase_lit = max(dot(normal, sun_dir), 0.12);
  let limb = 0.65 + 0.35 * sphere_z;
  let maria = 0.82 + 0.18 * sin(local_uv.x * 5.2 + 0.7) * cos(local_uv.y * 4.7 - 0.4);
  let lunar_tint = vec3f(0.86, 0.91, 1.0);
  // Subtle physical lunar disk luminance scaled so moonlit night sky reads naturally under exposure.
  return lunar_tint * (moon_intensity * 3.5 * phase_lit * limb * maria * coverage);
}

fn atmosphere_star_hash(p: vec3f) -> vec3f {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.xxy + q.yxx) * q.zyx);
}

fn atmosphere_starfield_layer(direction: vec3f, grid_scale: f32, threshold: f32) -> vec3f {
  let scaled = direction * grid_scale;
  let cell = floor(scaled);
  let h = atmosphere_star_hash(cell);
  if (h.x < threshold) {
    return vec3f(0.0);
  }
  let center = normalize(cell + 0.25 + 0.5 * h);
  let d = length(direction - center) * grid_scale;
  let core = exp(-d * d * 28.0);
  let magnitude = pow((h.x - threshold) / (1.0 - threshold), 3.0);
  let temp = mix(vec3f(0.75, 0.84, 1.0), vec3f(1.0, 0.86, 0.72), h.y);
  return temp * (core * magnitude);
}

fn atmosphere_starfield_radiance(
  direction: vec3f,
  star_intensity: f32,
  transmittance: vec3f
) -> vec3f {
  if (star_intensity <= 0.0 || direction.y <= 0.0) {
    return vec3f(0.0);
  }
  let horizon_fade = smoothstep(0.0, 0.18, direction.y);
  let stars =
    atmosphere_starfield_layer(direction, 180.0, 0.985) * 1.4 +
    atmosphere_starfield_layer(direction, 320.0, 0.991) * 0.75;
  return stars * transmittance * (star_intensity * horizon_fade * 0.06);
}
`;
}

export const ATMOSPHERE_CELESTIAL_WGSL = atmosphereCelestialWgsl();
