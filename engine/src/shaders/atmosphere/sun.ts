/** Takram SunNode / runtime.getSolarLuminance / SkyNode composition,
 * b012ad06d858fc035d88aacfd73f092f93c994e4 (MIT / Bruneton BSD).
 * Notices: tools/atmosphere-port/upstream/atmosphere/LICENSE.
 * Fragment-only: evaluate coverage before depth/diagnostic discard. */
export function atmosphereSunWgsl(compute = false): string {
  return /* wgsl */ `
const ATMOSPHERE_SUN_ANGULAR_RADIUS: f32 = 0.004675;
// Evaluate 2 * (1 - cos(radius)) offline in double precision. A runtime f32
// cosine subtraction loses precision at this small angular radius.
const ATMOSPHERE_SUN_CHORD_THRESHOLD: f32 = ${2 * (1 - Math.cos(0.004675))};
fn atmosphere_sun_coverage(ray: vec3f, sun: vec3f${compute ? ", ray_x: vec3f, ray_y: vec3f" : ""}) -> f32 {
  let chord = ray - sun;
  let chord_squared = dot(chord, chord);
  let filter_width = ${compute ? `max(abs(dot(ray_x - sun, ray_x - sun) - chord_squared) +
    abs(dot(ray_y - sun, ray_y - sun) - chord_squared), 1e-12)` : "max(fwidth(chord_squared), 1e-12)"};
  if (chord_squared < ATMOSPHERE_SUN_CHORD_THRESHOLD) {
    // Same inward edge filter as SunNode, with increasing smoothstep edges
    // as required by WGSL instead of the upstream reversed-edge expression.
    return 1.0 - smoothstep(ATMOSPHERE_SUN_CHORD_THRESHOLD - filter_width,
      ATMOSPHERE_SUN_CHORD_THRESHOLD, chord_squared);
  }
  return 0.0;
}
fn atmosphere_solar_luminance(irradiance: vec3f) -> vec3f {
  return irradiance / (3.141592653589793 *
    ATMOSPHERE_SUN_ANGULAR_RADIUS * ATMOSPHERE_SUN_ANGULAR_RADIUS) *
    vec3f(98242.786222, 69954.398112, 66475.012354) * ATMOSPHERE_LUMINANCE_SCALE;
}
`;
}
export const ATMOSPHERE_SUN_WGSL = atmosphereSunWgsl();
