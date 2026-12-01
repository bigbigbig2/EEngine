/**
 * Shared World-level global wind field WGSL contract and gust texture bake shader.
 * Consumed by W2 volumetric fog noise, W3 volumetric clouds, W5 precipitation,
 * and W7 surface rain/ripple advection so all weather layers share one physical wind source.
 */

export const GLOBAL_WIND_UNIFORM_BYTES = 64;
export const GLOBAL_WIND_GUST_SIZE = 256;

export const GLOBAL_WIND_TYPES_WGSL = /* wgsl */ `
struct GlobalWindParameters {
  // xy: normalized horizontal wind direction (XZ), z: speed (m/s), w: gust strength [0..1+]
  direction_speed_gust: vec4f,
  // xy: monotonically integrated horizontal advection offset (m), z: time_seconds, w: gust_frequency_hz
  advect_time_freq: vec4f,
  // x: inv_gust_domain_m (1/256m), y: vertical_shear_scale, z: revision_f32, w: reserved
  turbulence_shear_pad: vec4f,
  reserved: vec4f,
};

fn wind_advect_xz(world_xz: vec2f, wind: GlobalWindParameters, speed_scale: f32) -> vec2f {
  return world_xz - wind.advect_time_freq.xy * speed_scale;
}

fn wind_sample_world(
  world_pos: vec3f,
  wind: GlobalWindParameters,
  gust_tex: texture_2d<f32>,
  gust_sampler: sampler
) -> vec3f {
  let base_dir = wind.direction_speed_gust.xy;
  let base_speed = wind.direction_speed_gust.z;
  let gust_strength = wind.direction_speed_gust.w;
  let inv_domain = wind.turbulence_shear_pad.x;
  let shear_scale = wind.turbulence_shear_pad.y;

  // Altitude wind shear: slightly stronger winds higher above ground (logarithmic boundary layer).
  let alt_factor = 1.0 + shear_scale * log2(1.0 + max(world_pos.y, 0.0) * 0.02);

  let uv_primary = fract((world_pos.xz - wind.advect_time_freq.xy * 1.15) * inv_domain);
  let uv_detail = fract((world_pos.xz * 2.3 - wind.advect_time_freq.xy * 1.65) * inv_domain);
  let gust_a = textureSampleLevel(gust_tex, gust_sampler, uv_primary, 0.0);
  let gust_b = textureSampleLevel(gust_tex, gust_sampler, uv_detail, 0.0);

  let pulse = 0.5 + 0.5 * sin(
    wind.advect_time_freq.z * wind.advect_time_freq.w * 6.28318530718 +
    (gust_a.a + gust_b.a) * 3.14159265
  );
  let gust_vec = (gust_a.xy * 0.7 + gust_b.xy * 0.3) * (gust_strength * (0.45 + 0.55 * pulse));
  let turb_y = (gust_a.z * 0.65 + gust_b.z * 0.35) * (gust_strength * base_speed * 0.12);

  let horizontal = (base_dir + gust_vec) * (base_speed * alt_factor);
  return vec3f(horizontal.x, turb_y, horizontal.y);
}
`;

/** One-time compute bake for the tileable 256x256 rgba16float gust & curl turbulence field. */
export const GLOBAL_WIND_GUST_BAKE_WGSL = /* wgsl */ `
@group(0) @binding(0) var output_gust: texture_storage_2d<rgba16float, write>;

fn wind_hash2(p: vec2f, period: vec2f) -> f32 {
  let wp = p - floor(p / period) * period;
  let h = dot(wp, vec2f(127.1, 311.7));
  return fract(sin(h) * 43758.5453123);
}

fn wind_tile_noise(uv: vec2f, freq: f32) -> f32 {
  let p = uv * freq;
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let period = vec2f(freq);
  let a = wind_hash2(i, period);
  let b = wind_hash2(i + vec2f(1.0, 0.0), period);
  let c = wind_hash2(i + vec2f(0.0, 1.0), period);
  let d = wind_hash2(i + vec2f(1.0, 1.0), period);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn wind_tile_fbm(uv: vec2f) -> f32 {
  var value = 0.0;
  var amp = 0.5;
  var freq = 4.0;
  for (var o = 0u; o < 4u; o++) {
    value += amp * wind_tile_noise(uv, freq);
    freq *= 2.0;
    amp *= 0.5;
  }
  return value;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_gust);
  if (any(id.xy >= dims)) {
    return;
  }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(dims);
  let eps = 1.0 / f32(dims.x);

  // Compute divergence-free 2D curl from scalar FBM potential for smooth wind eddies.
  let n_xp = wind_tile_fbm(fract(uv + vec2f(eps, 0.0)));
  let n_xm = wind_tile_fbm(fract(uv - vec2f(eps, 0.0)));
  let n_yp = wind_tile_fbm(fract(uv + vec2f(0.0, eps)));
  let n_ym = wind_tile_fbm(fract(uv - vec2f(0.0, eps)));
  let dndx = (n_xp - n_xm) / (2.0 * eps);
  let dndy = (n_yp - n_ym) / (2.0 * eps);
  let curl = clamp(vec2f(dndy, -dndx) * 0.08, vec2f(-1.0), vec2f(1.0));
  let turb = (wind_tile_fbm(fract(uv + vec2f(0.37, 0.71))) - 0.5) * 2.0;
  let mask = wind_tile_fbm(fract(uv + vec2f(0.13, 0.59)));

  textureStore(output_gust, id.xy, vec4f(curl.x, curl.y, turb, mask));
}
`;
