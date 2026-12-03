/**
 * W3-R GPU Compute Volumetric Cloud Noise Baking WGSL.
 *
 * Faithfully ported from:
 * - turanszkij/WickedEngine (commit accaa68f838f95ec4b381f877cc86fcee9f4b60b, MIT):
 *   volumetricCloudsHF.hlsli, volumetricCloud_{shapenoise,detailnoise,curlnoise,weathermap}CS.hlsl
 * - sebh/TileableVolumeNoise (commit 1f879a26b89aaa4b5a7f112f14ec149d08057661, MIT):
 *   TileableVolumeNoise.cpp (exact positive-modulo 3D cell tiling)
 *
 * Licenses: engine/src/render/assets/clouds/{LICENSE-WickedEngine, LICENSE-TileableVolumeNoise}.txt.
 *
 * One-time lazy GPU compute bake (0 static binary cloud assets):
 * 1. BaseShape 128^3 RGBA8 + 8-level 3D mip chain:
 *    R = DilatePerlinWorley(GetPerlin_7_Octaves(4), GetWorley_3_Octaves(6), 0.3)
 *    G = Worley3(6), B = Worley3(12), A = Worley3(24)
 * 2. DetailErosion 32^3 RGBA8 + 6-level 3D mip chain:
 *    RGB = 3-frequency tileable Worley3 (5, 8, 10), remapped [-1, 1] -> [0, 1]
 * 3. CurlNoise 128^2 RGBA8:
 *    RGB = 3-channel tileable CurlNoise encoded to [0, 1] (zero DC bias)
 * 4. WeatherMap 512^2 RGBA8:
 *    R = Layer 1 synoptic cumulus coverage (DilatePerlinWorley - clearing Perlin)
 *    G = Layer 1 cloud type (small humilis -> medium mediocris -> large congestus/anvil)
 *    B = Layer 1 rain / density modulation
 *    A = Layer 2 high-altitude cirrus / altostratus wispy distribution
 */

const CLOUD_NOISE_CORE_WGSL = /* wgsl */ `
fn cloud_pos_mod3(v: vec3f, s: f32) -> vec3f {
  return v - floor(v / s) * s;
}

fn cloud_remap_01(v: f32, low: f32, high: f32) -> f32 {
  return clamp((v - low) / max(high - low, 1e-6), 0.0, 1.0);
}

fn cloud_interpolation_c2(x: vec3f) -> vec3f {
  return x * x * x * (x * (x * 6.0 - 15.0) + 10.0);
}

struct CloudPerlinHashes {
  lowz_0: vec4f,
  lowz_1: vec4f,
  lowz_2: vec4f,
  highz_0: vec4f,
  highz_1: vec4f,
  highz_2: vec4f,
};

// Brian Sharpe GPU-Noise-Lib / WickedEngine PerlinHash with exact positive-modulo 3D tiling.
fn cloud_perlin_hash(gridcell_in: vec3f, s: f32, tile: bool) -> CloudPerlinHashes {
  const OFFSET = vec2f(50.0, 161.0);
  const DOMAIN = 69.0;
  const SOMELARGEFLOATS = vec3f(635.298681, 682.357502, 668.926525);
  const ZINC = vec3f(48.500388, 65.294118, 63.934599);

  var gc = select(gridcell_in, cloud_pos_mod3(gridcell_in, s), tile);
  var gc1 = select(gridcell_in + 1.0, cloud_pos_mod3(gridcell_in + 1.0, s), tile);

  gc = gc - floor(gc * (1.0 / DOMAIN)) * DOMAIN;
  gc1 = gc1 - floor(gc1 * (1.0 / DOMAIN)) * DOMAIN;

  var p = vec4f(gc.xy, gc1.xy) + OFFSET.xyxy;
  p *= p;
  p = p.xzxz * p.yyww;
  let lowz_mod = vec3f(1.0) / (SOMELARGEFLOATS + gc.zzz * ZINC);
  let highz_mod = vec3f(1.0) / (SOMELARGEFLOATS + gc1.zzz * ZINC);

  return CloudPerlinHashes(
    fract(p * lowz_mod.xxxx),
    fract(p * lowz_mod.yyyy),
    fract(p * lowz_mod.zzzz),
    fract(p * highz_mod.xxxx),
    fract(p * highz_mod.yyyy),
    fract(p * highz_mod.zzzz)
  );
}

// WickedEngine volumetricCloudsHF.hlsli::Perlin
fn cloud_perlin(p_in: vec3f, s: f32, tile: bool) -> f32 {
  let p = p_in * s;
  let pi = floor(p);
  let pf = p - pi;
  let pf_min1 = pf - 1.0;

  let h = cloud_perlin_hash(pi, s, tile);
  let grad_x0 = h.lowz_0 - 0.49999;
  let grad_y0 = h.lowz_1 - 0.49999;
  let grad_z0 = h.lowz_2 - 0.49999;
  let grad_x1 = h.highz_0 - 0.49999;
  let grad_y1 = h.highz_1 - 0.49999;
  let grad_z1 = h.highz_2 - 0.49999;

  let px = vec2f(pf.x, pf_min1.x).xyxy;
  let py = vec2f(pf.y, pf_min1.y).xxyy;
  let grad_res0 = inverseSqrt(max(grad_x0 * grad_x0 + grad_y0 * grad_y0 + grad_z0 * grad_z0, vec4f(1e-8))) *
    (px * grad_x0 + py * grad_y0 + pf.zzzz * grad_z0);
  let grad_res1 = inverseSqrt(max(grad_x1 * grad_x1 + grad_y1 * grad_y1 + grad_z1 * grad_z1, vec4f(1e-8))) *
    (px * grad_x1 + py * grad_y1 + pf_min1.zzzz * grad_z1);

  let blend = cloud_interpolation_c2(pf);
  let res0 = mix(grad_res0, grad_res1, blend.z);
  let blend2 = vec4f(blend.xy, vec2f(1.0) - blend.xy);
  let raw = dot(res0, blend2.zxzx * blend2.wwyy) * (1.0 / sqrt(0.75));
  return ((raw * 1.5) + 1.0) * 0.5;
}

// WickedEngine volumetricCloudsHF.hlsli::GetPerlin_5_Octaves
fn cloud_get_perlin_5_octaves(p: vec3f, s: f32, tile: bool) -> f32 {
  var f = 1.0;
  var a = 1.0;
  var val = 0.0;
  for (var i = 0u; i < 5u; i++) {
    val += a * cloud_perlin(p, s * f, tile);
    a *= 0.5;
    f *= 2.0;
  }
  return val;
}

// WickedEngine volumetricCloudsHF.hlsli::GetPerlin_7_Octaves
fn cloud_get_perlin_7_octaves(p: vec3f, s: f32, tile: bool) -> f32 {
  var f = 1.0;
  var a = 1.0;
  var val = 0.0;
  for (var i = 0u; i < 7u; i++) {
    val += a * cloud_perlin(p, s * f, tile);
    a *= 0.5;
    f *= 2.0;
  }
  return val;
}

// WickedEngine VoronoiHash + sebh/TileableVolumeNoise positive modulo cell wrapping.
fn cloud_voronoi_hash(x_in: vec3f, s: f32) -> vec3f {
  let x = cloud_pos_mod3(x_in, s);
  let h = vec3f(
    dot(x, vec3f(127.1, 311.7, 74.7)),
    dot(x, vec3f(269.5, 183.3, 246.1)),
    dot(x, vec3f(113.5, 271.9, 124.6))
  );
  return fract(sin(h) * 43758.5453123);
}

// WickedEngine volumetricCloudsHF.hlsli::Voronoi
fn cloud_voronoi(x_in: vec3f, s: f32, seed: f32, inverted: bool) -> f32 {
  let x = x_in * s + 0.5;
  let p = floor(x);
  let f = fract(x);
  var min_d2 = 1.0;
  for (var k = -1; k <= 1; k++) {
    for (var j = -1; j <= 1; j++) {
      for (var i = -1; i <= 1; i++) {
        let b = vec3f(f32(i), f32(j), f32(k));
        let r = b - f + cloud_voronoi_hash(p + b + vec3f(seed * 10.0), s);
        min_d2 = min(min_d2, dot(r, r));
      }
    }
  }
  return select(min_d2, 1.0 - min_d2, inverted);
}

// WickedEngine volumetricCloudsHF.hlsli::GetWorley_2_Octaves
fn cloud_get_worley_2_octaves(p: vec3f, s: f32, seed: f32) -> f32 {
  let w1 = clamp(cloud_voronoi(p, 1.0 * s, seed, true), 0.0, 1.0);
  let w2 = clamp(cloud_voronoi(p, 2.0 * s, seed, false), 0.0, 1.0);
  return w1 - w2 * 0.25;
}

// WickedEngine volumetricCloudsHF.hlsli::GetWorley_3_Octaves
fn cloud_get_worley_3_octaves(p: vec3f, s: f32, seed: f32) -> f32 {
  let w1 = clamp(cloud_voronoi(p, 1.0 * s, seed, true), 0.0, 1.0);
  let w2 = clamp(cloud_voronoi(p, 2.0 * s, seed, false), 0.0, 1.0);
  let w3 = clamp(cloud_voronoi(p, 4.0 * s, seed, false), 0.0, 1.0);
  return w1 - w2 * 0.3 - w3 * 0.3;
}

// WickedEngine volumetricCloudsHF.hlsli::DilatePerlinWorley
fn cloud_dilate_perlin_worley(p: f32, w: f32, x_in: f32) -> f32 {
  const CURVE = 0.75;
  if (x_in < 0.5) {
    let x = x_in / 0.5;
    let n = p + w * x;
    return n * mix(1.0, 0.5, pow(max(x, 1e-6), CURVE));
  }
  let x = (x_in - 0.5) / 0.5;
  let n = w + p * (1.0 - x);
  return n * mix(0.5, 1.0, pow(max(x, 1e-6), 1.0 / CURVE));
}

// WickedEngine volumetricCloudsHF.hlsli::CurlNoise (exact tileable 3D curl of 5-octave Perlin)
fn cloud_curl_noise(pos: vec3f, freq: f32) -> vec3f {
  let e_cell = 0.05;
  let e = e_cell / freq;
  let inv_2e = 1.0 / (2.0 * e_cell);

  let py1 = cloud_get_perlin_5_octaves(pos + vec3f(0.0, e, 0.0), freq, true);
  let py2 = cloud_get_perlin_5_octaves(pos - vec3f(0.0, e, 0.0), freq, true);
  let pz1 = cloud_get_perlin_5_octaves(pos + vec3f(0.0, 0.0, e), freq, true);
  let pz2 = cloud_get_perlin_5_octaves(pos - vec3f(0.0, 0.0, e), freq, true);
  let px1 = cloud_get_perlin_5_octaves(pos + vec3f(e, 0.0, 0.0), freq, true);
  let px2 = cloud_get_perlin_5_octaves(pos - vec3f(e, 0.0, 0.0), freq, true);

  let dx = (px1 - px2) * inv_2e;
  let dy = (py1 - py2) * inv_2e;
  let dz = (pz1 - pz2) * inv_2e;

  return vec3f(dy - dz, dz - dx, dx - dy);
}
`;

// 1. BaseShape 128^3 RGBA8 (WickedEngine volumetricCloud_shapenoiseCS.hlsl)
export const CLOUD_BAKE_BASE_SHAPE_WGSL = /* wgsl */ `
${CLOUD_NOISE_CORE_WGSL}

@group(0) @binding(0) var out_tex: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(out_tex);
  if (any(id >= dims)) {
    return;
  }
  let pos = (vec3f(id) + 0.5) / vec3f(dims);

  let perlin_dilate = cloud_remap_01(cloud_get_perlin_7_octaves(pos, 4.0, true), 0.3, 1.4);
  let worley_base = cloud_get_worley_3_octaves(pos, 6.0, 0.0);
  let worley_dilate = cloud_remap_01(worley_base, -0.3, 1.3);

  let perlin_worley = clamp(cloud_dilate_perlin_worley(perlin_dilate, worley_dilate, 0.3), 0.0, 1.0);
  let worley_large = cloud_remap_01(worley_base, -0.4, 1.0);
  let worley_medium = cloud_remap_01(cloud_get_worley_3_octaves(pos, 12.0, 0.0), -0.4, 1.0);
  let worley_small = cloud_remap_01(cloud_get_worley_3_octaves(pos, 24.0, 0.0), -0.4, 1.0);

  textureStore(out_tex, vec3i(id), vec4f(perlin_worley, worley_large, worley_medium, worley_small));
}
`;

// 2. DetailErosion 64^3 RGBA8 (WickedEngine volumetricCloud_detailnoiseCS.hlsl)
export const CLOUD_BAKE_DETAIL_EROSION_WGSL = /* wgsl */ `
${CLOUD_NOISE_CORE_WGSL}

@group(0) @binding(0) var out_tex: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(out_tex);
  if (any(id >= dims)) {
    return;
  }
  let pos = (vec3f(id) + 0.5) / vec3f(dims);

  // Nyquist-safe periodic Worley cell counts (4, 7, 11) in 64^3:
  // preserves razor-sharp cauliflower billows at both mip 0 (64^3) and mip 1 (32^3) without grey washout.
  let worley_large = cloud_remap_01(cloud_get_worley_3_octaves(pos, 4.0, 0.0), -0.35, 0.88);
  let worley_medium = cloud_remap_01(cloud_get_worley_3_octaves(pos, 7.0, 0.0), -0.35, 0.88);
  let worley_small = cloud_remap_01(cloud_get_worley_3_octaves(pos, 11.0, 0.0), -0.35, 0.88);

  textureStore(out_tex, vec3i(id), vec4f(worley_large, worley_medium, worley_small, 1.0));
}
`;

// 3. CurlNoise 128^2 RGBA8 (WickedEngine volumetricCloud_curlnoiseCS.hlsl)
export const CLOUD_BAKE_CURL_WGSL = /* wgsl */ `
${CLOUD_NOISE_CORE_WGSL}

@group(0) @binding(0) var out_tex: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(out_tex);
  if (any(id.xy >= dims)) {
    return;
  }
  let pos = vec3f((vec2f(id.xy) + 0.5) / vec2f(dims), 0.13);
  let curl = cloud_curl_noise(pos, 4.0);
  // Symmetric zero-bias EncodeCurlNoise into [0, 1]; DecodeCurlNoise = (c - 0.5) * 2.0.
  let encoded = clamp(curl * 0.35, vec3f(-1.0), vec3f(1.0)) * 0.5 + 0.5;
  textureStore(out_tex, vec2i(id.xy), vec4f(encoded, 1.0));
}
`;

// 4. WeatherMap 512^2 RGBA8 (WickedEngine volumetricCloud_weathermapCS.hlsl + Layer 2 Cirrus)
export const CLOUD_BAKE_WEATHER_MAP_WGSL = /* wgsl */ `
${CLOUD_NOISE_CORE_WGSL}

@group(0) @binding(0) var out_tex: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(out_tex);
  if (any(id.xy >= dims)) {
    return;
  }
  let pos = fract((vec2f(id.xy) + 0.5) / vec2f(dims) + vec2f(0.16, -0.14));

  // Multi-scale synoptic WeatherMap (RDR2 / Horizon Nubis / Reference A1-A2 composition):
  // STRICT INTEGER frequencies & UV multipliers only so every channel wraps 100% seamlessly across [0, 1]^2!
  // Broad sculpted cumulus banks (freq 4 + Worley 6) + small detached fair-weather islands (Worley 11)
  // carved by wide deep-blue sky corridors; sparse convective super-cells (p_tower, ~15-20% of clouds)
  // drive heroic towering Congestus/Anvil peaks strictly inside dense cloud cores without walling off the sky.
  let p_tower = cloud_remap_01(cloud_get_perlin_7_octaves(vec3f(pos, 0.23), 3.0, true), 0.86, 1.38);
  let p_macro = cloud_remap_01(cloud_get_perlin_7_octaves(vec3f(pos, 0.07), 4.0, true), 0.76, 1.24);
  let w_mid = cloud_remap_01(cloud_get_worley_2_octaves(vec3f(pos, 0.07), 6.0, 1.0), 0.38, 0.88);
  let w_small = cloud_remap_01(cloud_get_worley_2_octaves(vec3f(pos, 0.43), 11.0, 2.0), 0.56, 0.94);
  let p_type = cloud_remap_01(cloud_get_perlin_7_octaves(vec3f(pos, 0.31), 4.0, true), 0.76, 1.48);
  let p_rain = cloud_remap_01(cloud_get_perlin_7_octaves(vec3f(pos, 0.57), 4.0, true), 0.66, 1.36);
  let p_clear = cloud_remap_01(cloud_get_perlin_7_octaves(vec3f(pos, 0.83), 3.0, true), 0.94, 1.34);

  // Layer 1 coverage: preserve airy blue-sky gaps & crisp silver-lined rims
  let raw_cov = cloud_dilate_perlin_worley(p_macro, w_mid, 0.60);
  let coverage = clamp(raw_cov + w_small * 0.14 - p_clear * 0.50, 0.0, 1.0);

  // Meteorologically coupled Layer 1 cloud_type:
  // Only select dense updraft cores erupt vertically into towering Congestus/Anvil landmarks (0.8..1.0),
  // surrounded by crisp low Humilis & mid Mediocris for strong A1/A2 silhouette contrast.
  let core_lift = smoothstep(0.45, 0.88, coverage);
  let cloud_type = clamp(
    pow(p_tower, 1.35) * (0.25 + 0.72 * core_lift) + p_type * (0.16 + 0.30 * core_lift),
    0.0,
    1.0
  );

  // Layer 1 rain / density modulation
  let rain_density = p_rain;

  // Layer 2 sweeping grand-scale jet-stream ice-crystal cirrus corridors (exact integer periods -> zero seams!)
  let c_warp = cloud_curl_noise(vec3f(pos, 0.41), 2.0).xy * 0.036;
  let c_pos = fract(pos + c_warp);
  let cirrus_band = cloud_remap_01(cloud_get_perlin_7_octaves(vec3f(c_pos.x, c_pos.y * 3.0, 0.69), 2.0, true), 0.78, 1.34);
  let cirrus_fiber = cloud_remap_01(cloud_get_perlin_5_octaves(vec3f(c_pos.x, c_pos.y * 4.0, 0.19), 3.0, true), 0.78, 1.32);
  let cirrus = clamp(cirrus_band * (0.55 + 0.55 * cirrus_fiber), 0.0, 1.0);

  textureStore(out_tex, vec2i(id.xy), vec4f(coverage, cloud_type, rain_density, cirrus));
}
`;

// 5. 3D Box-Filter Mip Generator for 128^3 BaseShape & 32^3 DetailErosion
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
  var acc = vec4f(0.0);
  for (var dz = 0; dz < 2; dz++) {
    for (var dy = 0; dy < 2; dy++) {
      for (var dx = 0; dx < 2; dx++) {
        let coord = min(base + vec3i(dx, dy, dz), src_dims - vec3i(1));
        acc += textureLoad(src_tex, coord, 0);
      }
    }
  }
  textureStore(dst_tex, vec3i(id), acc * 0.125);
}
`;
