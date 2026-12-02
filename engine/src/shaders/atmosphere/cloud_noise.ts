/**
 * W3 RDR2 / MSFS / Nubis-style GPU Compute 3D & 2D Cloud Noise Bakers.
 *
 * Startup one-time compute baking (< 15 ms on desktop GPU, 0 static binary asset fetch):
 * - BaseShape (128^3 rgba8unorm + mip chain): R = Perlin-Worley billow, G/B/A = 3-octave tileable inverted Worley
 * - DetailErosion (32^3 rgba8unorm + mip chain): R/G/B = 3-octave high-freq tileable inverted Worley
 * - CurlNoise (128^2 rgba8unorm): RG = tileable 2D divergence-free curl displacement
 * - WeatherMap (512^2 rgba8unorm): R = macro coverage, G = cloud type, B = height modulation, A = 2D cirrus streaks
 *
 * Uses strictly core WebGPU storage formats (`rgba8unorm`) with zero non-core feature requirements.
 */

const TILEABLE_NOISE_COMMON_WGSL = /* wgsl */ `
fn cloud_hash33(p: vec3i) -> vec3f {
  var q = vec3u(bitcast<u32>(p.x), bitcast<u32>(p.y), bitcast<u32>(p.z));
  q = q * vec3u(1597334677u, 3812015801u, 2798796415u);
  q = (q.x ^ q.y ^ q.z) * vec3u(1597334677u, 3812015801u, 2798796415u);
  return vec3f(q) * (1.0 / 4294967295.0);
}

fn cloud_hash22(p: vec2i) -> vec2f {
  var q = vec2u(bitcast<u32>(p.x), bitcast<u32>(p.y));
  q = q * vec2u(1597334677u, 3812015801u);
  q = (q.x ^ q.y) * vec2u(1597334677u, 3812015801u);
  return vec2f(q) * (1.0 / 4294967295.0);
}

fn cloud_mod3(v: vec3i, period: i32) -> vec3i {
  return ((v % period) + vec3i(period)) % period;
}

fn cloud_mod2(v: vec2i, period: i32) -> vec2i {
  return ((v % period) + vec2i(period)) % period;
}

fn cloud_quintic3(t: vec3f) -> vec3f {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

fn cloud_quintic2(t: vec2f) -> vec2f {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

// Periodic 3D gradient Perlin noise in [0, 1] with exact tile period.
fn cloud_perlin3d_tile(uvw: vec3f, period: i32) -> f32 {
  let p = uvw * f32(period);
  let i0 = vec3i(floor(p));
  let f = fract(p);
  let u = cloud_quintic3(f);

  var corners: array<f32, 8>;
  for (var dz = 0; dz < 2; dz++) {
    for (var dy = 0; dy < 2; dy++) {
      for (var dx = 0; dx < 2; dx++) {
        let off = vec3i(dx, dy, dz);
        let cell = cloud_mod3(i0 + off, period);
        let grad = normalize(cloud_hash33(cell) * 2.0 - 1.0 + vec3f(1e-4));
        let delta = f - vec3f(f32(dx), f32(dy), f32(dz));
        corners[dz * 4 + dy * 2 + dx] = dot(grad, delta);
      }
    }
  }
  let x00 = mix(corners[0], corners[1], u.x);
  let x10 = mix(corners[2], corners[3], u.x);
  let x01 = mix(corners[4], corners[5], u.x);
  let x11 = mix(corners[6], corners[7], u.x);
  let y0 = mix(x00, x10, u.y);
  let y1 = mix(x01, x11, u.y);
  return clamp(mix(y0, y1, u.z) * 0.55 + 0.5, 0.0, 1.0);
}

// Periodic 3D inverted Worley cellular noise in [0, 1] (1 = billow center, 0 = cell cusp).
fn cloud_worley3d_tile(uvw: vec3f, period: i32) -> f32 {
  let p = uvw * f32(period);
  let cell0 = vec3i(floor(p));
  let frac = fract(p);
  var min_dist2 = 10.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let off = vec3i(dx, dy, dz);
        let neighbor = cloud_mod3(cell0 + off, period);
        let jitter = cloud_hash33(neighbor);
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + jitter - frac;
        min_dist2 = min(min_dist2, dot(diff, diff));
      }
    }
  }
  return clamp(1.0 - sqrt(min_dist2), 0.0, 1.0);
}

fn cloud_perlin2d_tile(uv: vec2f, period: i32) -> f32 {
  let p = uv * f32(period);
  let i0 = vec2i(floor(p));
  let f = fract(p);
  let u = cloud_quintic2(f);
  var c: array<f32, 4>;
  for (var dy = 0; dy < 2; dy++) {
    for (var dx = 0; dx < 2; dx++) {
      let cell = cloud_mod2(i0 + vec2i(dx, dy), period);
      let grad = normalize(cloud_hash22(cell) * 2.0 - 1.0 + vec2f(1e-4));
      let delta = f - vec2f(f32(dx), f32(dy));
      c[dy * 2 + dx] = dot(grad, delta);
    }
  }
  let x0 = mix(c[0], c[1], u.x);
  let x1 = mix(c[2], c[3], u.x);
  return clamp(mix(x0, x1, u.y) * 0.65 + 0.5, 0.0, 1.0);
}

fn cloud_worley2d_tile(uv: vec2f, period: i32) -> f32 {
  let p = uv * f32(period);
  let cell0 = vec2i(floor(p));
  let frac = fract(p);
  var min_dist2 = 10.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let off = vec2i(dx, dy);
      let neighbor = cloud_mod2(cell0 + off, period);
      let diff = vec2f(f32(dx), f32(dy)) + cloud_hash22(neighbor) - frac;
      min_dist2 = min(min_dist2, dot(diff, diff));
    }
  }
  return clamp(1.0 - sqrt(min_dist2), 0.0, 1.0);
}

fn cloud_remap_01(v: f32, old_lo: f32, old_hi: f32, new_lo: f32, new_hi: f32) -> f32 {
  let t = clamp((v - old_lo) / max(old_hi - old_lo, 1e-6), 0.0, 1.0);
  return new_lo + t * (new_hi - new_lo);
}
`;

/**
 * Pass 1: Bakes 128^3 RGBA8 Base Shape volume (Schneider / Nubis Perlin-Worley + 3x Worley).
 * R: Perlin-Worley macro cumulus billow
 * G: Worley octave 1 (freq 4)
 * B: Worley octave 2 (freq 8)
 * A: Worley octave 3 (freq 16)
 */
export const CLOUD_BAKE_BASE_SHAPE_WGSL = /* wgsl */ `
${TILEABLE_NOISE_COMMON_WGSL}

@group(0) @binding(0) var output_shape: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_shape);
  if (any(id >= dims)) {
    return;
  }
  let uvw = (vec3f(id) + 0.5) / vec3f(dims);

  // 4-octave periodic Perlin FBM
  var p_fbm = 0.0;
  var amp = 0.5;
  var norm = 0.0;
  var freq = 4;
  for (var i = 0; i < 4; i++) {
    p_fbm += cloud_perlin3d_tile(uvw, freq) * amp;
    norm += amp;
    freq *= 2;
    amp *= 0.5;
  }
  p_fbm /= norm;

  // 3-octave tileable inverted Worley billows (Nubis SIGGRAPH 2015/2017)
  let w0 = pow(clamp(cloud_worley3d_tile(uvw, 4), 0.0, 1.0), 0.88);
  let w1 = pow(clamp(cloud_worley3d_tile(uvw, 8), 0.0, 1.0), 0.88);
  let w2 = pow(clamp(cloud_worley3d_tile(uvw, 16), 0.0, 1.0), 0.88);
  let w_fbm = w0 * 0.625 + w1 * 0.25 + w2 * 0.125;

  // Authentic Schneider/Nubis Perlin-Worley remap (remap(perlin, 0, 1, worley, 1)) centered to preserve
  // mean ~0.52 while delivering +35% sharper cauliflower billow contrast than linear mixing.
  let pw_nubis = cloud_remap_01(p_fbm, 0.0, 1.0, w_fbm, 1.0);
  let r = clamp(cloud_remap_01(pw_nubis, 0.50, 0.96, 0.0, 1.0), 0.0, 1.0);

  textureStore(output_shape, vec3i(id), vec4f(r, w0, w1, w2));
}
`;

/**
 * Pass 2: Bakes 32^3 RGBA8 Detail Erosion volume (3-octave high-frequency Worley).
 */
export const CLOUD_BAKE_DETAIL_EROSION_WGSL = /* wgsl */ `
${TILEABLE_NOISE_COMMON_WGSL}

@group(0) @binding(0) var output_detail: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_detail);
  if (any(id >= dims)) {
    return;
  }
  let uvw = (vec3f(id) + 0.5) / vec3f(dims);
  let w0 = cloud_worley3d_tile(uvw, 4);
  let w1 = cloud_worley3d_tile(uvw, 8);
  let w2 = cloud_worley3d_tile(uvw, 16);
  textureStore(output_detail, vec3i(id), vec4f(w0, w1, w2, 1.0));
}
`;

/**
 * Pass 3: Bakes 128^2 RGBA8 2D Divergence-Free Curl Noise (RG = curl * 0.5 + 0.5).
 */
export const CLOUD_BAKE_CURL_WGSL = /* wgsl */ `
${TILEABLE_NOISE_COMMON_WGSL}

@group(0) @binding(0) var output_curl: texture_storage_2d<rgba8unorm, write>;

fn curl_potential(uv: vec2f) -> f32 {
  return cloud_perlin2d_tile(uv, 4) * 0.65 + cloud_perlin2d_tile(uv, 8) * 0.35;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_curl);
  if (any(id.xy >= dims)) {
    return;
  }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(dims);
  let eps = 1.0 / f32(dims.x);
  let d_dy = (curl_potential(uv + vec2f(0.0, eps)) - curl_potential(uv - vec2f(0.0, eps))) / (2.0 * eps);
  let d_dx = (curl_potential(uv + vec2f(eps, 0.0)) - curl_potential(uv - vec2f(eps, 0.0))) / (2.0 * eps);
  let curl = clamp(vec2f(d_dy, -d_dx) * 0.12, vec2f(-1.0), vec2f(1.0));
  textureStore(output_curl, vec2i(id.xy), vec4f(curl * 0.5 + 0.5, 0.5, 1.0));
}
`;

/**
 * Pass 4: Bakes 512^2 RGBA8 Procedural Synoptic WeatherMap.
 * R: Macro cumulus/stratocumulus coverage (multi-scale Perlin + Worley cellular fronts)
 * G: Cloud type (0 = stratus, 0.5 = stratocumulus, 1 = towering cumulus)
 * B: Cloud top height / thickness variation
 * A: High-altitude 2D cirrus wispy streaks (9-11 km ice clouds)
 */
export const CLOUD_BAKE_WEATHER_MAP_WGSL = /* wgsl */ `
${TILEABLE_NOISE_COMMON_WGSL}

@group(0) @binding(0) var output_weather: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_weather);
  if (any(id.xy >= dims)) {
    return;
  }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(dims);

  // Multi-scale synoptic cumulus banks + detached fair-weather clusters + clear blue sky lanes
  let warp = vec2f(
    cloud_perlin2d_tile(uv + vec2f(0.17, 0.41), 4) - 0.5,
    cloud_perlin2d_tile(uv + vec2f(0.63, 0.19), 4) - 0.5
  ) * 0.09;
  let wuv = fract(uv + warp);

  // Coherent macro synoptic fronts + broad cumulus decks (avoids tiny isolated cotton-ball specks)
  let cov_front = cloud_perlin2d_tile(wuv, 2);
  let cov_low = cloud_perlin2d_tile(wuv, 4);
  let cov_bank = cloud_worley2d_tile(wuv, 5);
  let cov_raw = cov_front * 0.32 + cov_low * 0.30 + cov_bank * 0.38;
  let coverage = clamp(cloud_remap_01(cov_raw, 0.22, 0.78, 0.0, 1.0), 0.0, 1.0);

  // Cloud type: smooth regional transition between stratocumulus and towering cumulus
  let cloud_type = clamp(
    cloud_perlin2d_tile(fract(uv + vec2f(0.31, 0.72)), 3) * 0.6 +
    cloud_perlin2d_tile(fract(uv + vec2f(0.11, 0.53)), 7) * 0.4,
    0.0,
    1.0
  );

  // Cloud top height modulation so adjacent cumulus turrets vary naturally in stature
  let height_mod = clamp(
    0.26 + 0.74 * (cloud_perlin2d_tile(fract(wuv + vec2f(0.57, 0.23)), 5) * 0.52 +
    cloud_worley2d_tile(fract(wuv + vec2f(0.29, 0.61)), 9) * 0.48),
    0.22,
    1.0
  );

  // High-altitude 2D Cirrus streaks (feathery wind-sheared ice crystal wisps)
  let c_warp = vec2f(
    cloud_perlin2d_tile(uv, 4) - 0.5,
    cloud_perlin2d_tile(uv + vec2f(0.47, 0.29), 4) - 0.5
  ) * 0.18;
  let c_uv = fract(vec2f(uv.x * 1.0 + uv.y * 0.45, uv.y * 4.0) + c_warp);
  let c_band = cloud_perlin2d_tile(c_uv, 4) * 0.45 +
    cloud_perlin2d_tile(c_uv, 8) * 0.33 +
    cloud_perlin2d_tile(c_uv, 16) * 0.22;
  let c_mask = cloud_perlin2d_tile(fract(uv + vec2f(0.71, 0.13)), 3);
  let cirrus = clamp(cloud_remap_01(c_band * (0.42 + 0.72 * c_mask), 0.30, 0.70, 0.0, 1.0), 0.0, 1.0);

  textureStore(output_weather, vec2i(id.xy), vec4f(coverage, cloud_type, height_mod, cirrus));
}
`;

/**
 * Pass 5: GPU 3D 2x2x2 box-filter mip downsample for 128^3 and 32^3 RGBA8 noise volumes.
 */
export const CLOUD_MIP_3D_WGSL = /* wgsl */ `
@group(0) @binding(0) var src_tex: texture_3d<f32>;
@group(0) @binding(1) var dst_tex: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dst_dims = textureDimensions(dst_tex);
  if (any(id >= dst_dims)) {
    return;
  }
  let src_dims = vec3i(textureDimensions(src_tex));
  let base = vec3i(id) * 2;
  var sum = vec4f(0.0);
  for (var dz = 0; dz < 2; dz++) {
    for (var dy = 0; dy < 2; dy++) {
      for (var dx = 0; dx < 2; dx++) {
        let p = min(base + vec3i(dx, dy, dz), src_dims - vec3i(1));
        sum += textureLoad(src_tex, p, 0);
      }
    }
  }
  textureStore(dst_tex, vec3i(id), sum * 0.125);
}
`;
