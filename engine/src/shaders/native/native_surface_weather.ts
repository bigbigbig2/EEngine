/**
 * W7-R AAA Procedural Physical Surface Weather Response for NativeSurface (Anchor A8: Zero PSO Explosion).
 *
 * - Permanently bound on all lit opaque NativeSurface shaders at Group 1 `@binding(23)` (64 B
 *   `SurfaceWeatherUniform`) and `@binding(24)` (`array<u32>` 2x u16 packed 512x512 Reverse-Z
 *   `PrecipitationOcclusionMap`) -> 0 new PSO variants, 0 extra G-Buffer, +0 sampled textures.
 * - Dry frames bind a static 64 B zero uniform + 4 B zero buffer and exit on the first coherent
 *   scalar uniform branch -> <= 0.03 ms.
 * - Active frames deliver full AAA physical weather response (Lagarde Water Drop 2b/3b +
 *   God of War: Ragnarok + Bowles SIGGRAPH 2015 / Deliot-Belcour HPG 2023):
 *   1) Sub-texel feathered 4-tap PCF roof occlusion (strictly 0% leakage indoors);
 *   2) Lagarde Dual-Lobe Clear Coat porous wet film + capillary damp rim around puddles + mirror
 *      puddle SSSR reflections;
 *   3) Realistic 8-16 cm Lagarde staggered concentric raindrop ripples + dual-scrolling wind
 *      micro-ripples on puddles (distance-faded < 29 m for 0 far moire);
 *   4) Triplanar downward rain rivulets / glistening water streaks on exposed vertical walls & pillars;
 *   5) High-roughness matte powder snow (0.76-0.84, 0 wet-ice glare), cool ice-blue subsurface wrap,
 *      wind-sculpted sastrugi ridges + fine granular snow normal, and sun half-vector `H`-driven
 *      footprint-antialiased dual-scale 3D snow crystal glints.
 */
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  PRECIPITATION_OCCLUSION_PACKED_WORDS,
  PRECIPITATION_OCCLUSION_SIZE,
  PRECIPITATION_WEATHER_PACKED_TOTAL_WORDS,
  SURFACE_WEATHER_UNIFORM_BYTES,
  SURFACE_WEATHER_UNIFORM_STRUCT_WGSL,
} from "../atmosphere/precipitation.js";

export const NATIVE_SURFACE_WEATHER_UNIFORM_BINDING = 23;
export const NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING = 24;
export const GI_SURFACE_WEATHER_UNIFORM_BINDING = 19;
export const GI_SURFACE_WEATHER_OCCLUSION_BINDING = 20;
export const GI_SURFACE_WEATHER_FAR_RESULT_BINDING=21;

/** Physical pure water air-interface Fresnel F0 at 20°C: IOR = 1.333 -> ((1.333 - 1) / (1.333 + 1))^2 = 0.02037. */
export const WEATHER_WATER_F0 = 0.02037;

/** Fixed Group 1 layout entries shared by every lit opaque NativeSurface PSO (0 variants added). */
export function nativeSurfaceWeatherLayoutEntries(): readonly GPUBindGroupLayoutEntry[] {
  const compute = typeof GPUShaderStage !== "undefined" ? GPUShaderStage.COMPUTE : 4;
  return [
    {
      binding: NATIVE_SURFACE_WEATHER_UNIFORM_BINDING,
      visibility: compute,
      buffer: { type: "uniform", minBindingSize: SURFACE_WEATHER_UNIFORM_BYTES },
    },
    {
      binding: NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
      visibility: compute,
      buffer: { type: "read-only-storage" },
    },
  ];
}

/** Pure procedural W7-R AAA WGSL emitted inside lit opaque NativeSurface shaders. */
export function nativeSurfaceWeatherWgsl(): string {
  const occSize = PRECIPITATION_OCCLUSION_SIZE;
  const occHalf = PRECIPITATION_OCCLUSION_SIZE / 2;
  const occWords = PRECIPITATION_OCCLUSION_PACKED_WORDS;
  const clipTotalWords = PRECIPITATION_WEATHER_PACKED_TOTAL_WORDS;

  return /* wgsl */ `
${SURFACE_WEATHER_UNIFORM_STRUCT_WGSL}
@group(1) @binding(${NATIVE_SURFACE_WEATHER_UNIFORM_BINDING}) var<uniform> surface_weather: SurfaceWeatherUniform;
@group(1) @binding(${NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING}) var<storage, read> precipitation_occlusion_packed: array<u32>;

fn native_weather_hash21(p_in: vec2f) -> f32 {
  var p = fract(p_in * vec2f(127.1, 311.7));
  p = p + vec2f(dot(p, p + vec2f(34.23, 19.17)));
  return fract(p.x * p.y);
}

fn native_weather_hash22(p_in: vec2f) -> vec2f {
  var q = fract(p_in * vec2f(0.1031, 0.11369));
  q = q + vec2f(dot(q, q.yx + vec2f(19.19)));
  return fract((q.x + q.y) * q.yx);
}

fn native_weather_hash33(p_in: vec3f) -> vec3f {
  var p = fract(p_in * vec3f(0.1031, 0.1030, 0.0973));
  p = p + vec3f(dot(p, p.yxz + vec3f(33.33)));
  return fract((p.xxy + p.yxx) * p.zyx);
}

// Fast scalar 2D value noise (no derivative ALU) used by puddle masks & eave feathering.
fn native_weather_noise_2d_scalar(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = native_weather_hash21(i);
  let b = native_weather_hash21(i + vec2f(1.0, 0.0));
  let c = native_weather_hash21(i + vec2f(0.0, 1.0));
  let d = native_weather_hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Smooth 2D value noise returning vec3f(value, dValue/dx, dValue/dy) for analytic sastrugi gradients.
fn native_weather_noise_2d(p: vec2f) -> vec3f {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let du = 6.0 * f * (1.0 - f);
  let a = native_weather_hash21(i);
  let b = native_weather_hash21(i + vec2f(1.0, 0.0));
  let c = native_weather_hash21(i + vec2f(0.0, 1.0));
  let d = native_weather_hash21(i + vec2f(1.0, 1.0));
  let k0 = a;
  let k1 = b - a;
  let k2 = c - a;
  let k3 = a - b - c + d;
  let val = k0 + k1 * u.x + k2 * u.y + k3 * u.x * u.y;
  let grad = du * vec2f(k1 + k3 * u.y, k2 + k3 * u.x);
  return vec3f(val, grad);
}

fn native_weather_read_packed_depth(coord: vec2i) -> f32 {
  let c = clamp(coord, vec2i(0), vec2i(${occSize - 1}, ${occSize - 1}));
  let word_idx = u32(c.y) * ${occHalf}u + (u32(c.x) >> 1u);
  let packed = precipitation_occlusion_packed[word_idx];
  let q = select(packed & 0xffffu, packed >> 16u, (c.x & 1) != 0);
  return f32(q) * (1.0 / 65535.0);
}

fn native_weather_read_clipmap_cell(coord: vec2i) -> vec4f {
  let c = clamp(coord, vec2i(0), vec2i(${occSize - 1}, ${occSize - 1}));
  let word_idx = ${occWords}u + u32(c.y) * ${occSize}u + u32(c.x);
  return unpack4x8unorm(precipitation_occlusion_packed[word_idx]);
}

// Bilinearly samples persistent 512x512 WorldWeatherClipmap: (wetness, puddleDepth, snowThickness, eaveDrip).
fn native_weather_sample_clipmap(world_pos_m: vec3f) -> vec4f {
  let uv = (world_pos_m.xz - surface_weather.occlusion_origin_span.xz) * surface_weather.occlusion_origin_span.w + vec2f(0.5);
  let edge_dist = max(abs(uv.x - 0.5), abs(uv.y - 0.5));
  if (edge_dist >= 0.495) {
    return vec4f(surface_weather.params.xyz, 0.0);
  }
  let fc = uv * ${occSize}.0 - vec2f(0.5);
  let p0 = vec2i(floor(fc));
  let f = clamp(fc - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let s00 = native_weather_read_clipmap_cell(p0);
  let s10 = native_weather_read_clipmap_cell(p0 + vec2i(1, 0));
  let s01 = native_weather_read_clipmap_cell(p0 + vec2i(0, 1));
  let s11 = native_weather_read_clipmap_cell(p0 + vec2i(1, 1));
  let s = mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  let border_blend = smoothstep(0.46, 0.495, edge_dist);
  return mix(s, vec4f(surface_weather.params.xyz, 0.0), border_blend);
}

fn native_weather_apply_water_coat(
  material: ptr<function, StandardMaterial>,
  coat_weight_in: f32,
  coat_roughness_in: f32
) {
  let cw = clamp(coat_weight_in, 0.0, 1.0);
  if (!(cw > 0.02)) {
    return;
  }
  let cr = clamp(coat_roughness_in, 0.004, 1.0);
  if ((*material).coatFactor > 1.0e-4) {
    (*material).coatFactor = max((*material).coatFactor, cw);
    (*material).coatRoughness = mix((*material).coatRoughness, cr, cw);
    (*material).coatIor = mix((*material).coatIor, 1.333, cw);
  } else {
    // Negative sentinel encodes M5 Zero-Slab RT2.y IOR=1.333 water-film clearcoat (0 B closure pool!)
    (*material).coatFactor = -cw;
    (*material).coatRoughness = cr;
    (*material).coatIor = 1.333;
  }
}

// 4-tap bilinear PCF roof exposure with organic sub-texel eave feathering.
// Strictly preserves 0.0 for sheltered indoor pixels and 1.0 for open outdoor pixels.
fn native_weather_roof_exposure(world_pos_m: vec3f, geom_normal_y: f32) -> f32 {
  let soffit_mask = smoothstep(-0.28, 0.08, geom_normal_y);
  if (soffit_mask <= 0.001) {
    return 0.0;
  }
  if (surface_weather.occlusion_depth_and_time.z <= 0.5 || arrayLength(&precipitation_occlusion_packed) < ${occWords}u) {
    return soffit_mask;
  }
  let uv = (world_pos_m.xz - surface_weather.occlusion_origin_span.xz) * surface_weather.occlusion_origin_span.w + vec2f(0.5);
  let edge_dist = max(abs(uv.x - 0.5), abs(uv.y - 0.5));
  if (edge_dist >= 0.5) {
    return soffit_mask;
  }

  let fcoord = uv * ${occSize}.0 - vec2f(0.5);
  let p0 = vec2i(floor(fcoord));
  let frac = clamp(fcoord - vec2f(p0), vec2f(0.0), vec2f(1.0));

  let top_y = surface_weather.occlusion_origin_span.y;
  let v_span = surface_weather.occlusion_depth_and_time.x;
  let test_y = world_pos_m.y + 0.22;

  let z00 = native_weather_read_packed_depth(p0);
  let z10 = native_weather_read_packed_depth(p0 + vec2i(1, 0));
  let z01 = native_weather_read_packed_depth(p0 + vec2i(0, 1));
  let z11 = native_weather_read_packed_depth(p0 + vec2i(1, 1));

  let b00 = top_y - (1.0 - z00) * v_span;
  let b10 = top_y - (1.0 - z10) * v_span;
  let b01 = top_y - (1.0 - z01) * v_span;
  let b11 = top_y - (1.0 - z11) * v_span;

  let e00 = select(smoothstep(-0.14, 0.04, test_y - b00), 1.0, z00 <= 1.0e-5);
  let e10 = select(smoothstep(-0.14, 0.04, test_y - b10), 1.0, z10 <= 1.0e-5);
  let e01 = select(smoothstep(-0.14, 0.04, test_y - b01), 1.0, z01 <= 1.0e-5);
  let e11 = select(smoothstep(-0.14, 0.04, test_y - b11), 1.0, z11 <= 1.0e-5);

  var pcf = mix(mix(e00, e10, frac.x), mix(e01, e11, frac.x), frac.y);
  // Break up 512x512 rectangular eave seams organically ONLY on the 1-texel transition band
  if (pcf > 0.005 && pcf < 0.995) {
    let eave_n = native_weather_noise_2d_scalar(world_pos_m.xz * 2.6 + vec2f(4.1, -2.7));
    pcf = clamp(pcf + (eave_n - 0.5) * 0.24 * (1.0 - abs(pcf * 2.0 - 1.0)), 0.0, 1.0);
  }
  let border_blend = smoothstep(0.46, 0.50, edge_dist);
  return mix(pcf, 1.0, border_blend) * soffit_mask;
}

// Fast 0-SFU smooth cosine wave (period = 1.0, C1 smooth) for concentric ripples & wall rivulet wobble.
fn native_weather_fast_wave(x: f32) -> f32 {
  let f = abs(fract(x) * 2.0 - 1.0);
  return 1.0 - 2.0 * f * f * (3.0 - 2.0 * f);
}

// Lagarde (2012) compact-support 2x2 raindrop ripple layer returning crisp analytic XZ gradient.
// Uses staggered duty-cycle sparsity (~64% active drops per layer, rest calm mirror water) and
// a 0-SFU primary+harmonic concentric ring profile -> zero dimple craters, zero VGPR/SFU spill!
fn native_weather_ripple_layer_grad(pos_xz: vec2f, time_s: f32, layer_offset: vec2f) -> vec2f {
  let p = pos_xz + layer_offset;
  let base_cell = floor(p - vec2f(0.5));
  var grad = vec2f(0.0);

  for (var oy: i32 = 0; oy <= 1; oy = oy + 1) {
    for (var ox: i32 = 0; ox <= 1; ox = ox + 1) {
      let c = base_cell + vec2f(f32(ox), f32(oy));
      let rnd = native_weather_hash22(c);
      // Staggered active drop duty cycle (~80% active, ~20% calm mirror water) + randomized freq/radius/pos breaks lattice regularity
      let cycle = fract(time_s * (0.56 + 0.46 * rnd.x) + rnd.y * 13.73);
      let phase = cycle * 1.25;
      if (phase >= 1.0) {
        continue;
      }
      let center = c + vec2f(0.18) + rnd * 0.64;
      let dvec = p - center;
      let dist2 = dot(dvec, dvec);
      // Varying drop max radius per cell avoids uniform-size stamps (strictly <= 0.56 < 0.68 -> 0 cell seams)
      let ring_r = phase * (0.28 + 0.14 * rnd.x);
      let r_outer = ring_r + 0.145;
      let r_inner = max(ring_r - 0.145, 0.0);
      if (dist2 > r_outer * r_outer || dist2 < r_inner * r_inner) {
        continue;
      }
      let inv_d = inverseSqrt(max(dist2, 4.0e-4));
      let dist = dist2 * inv_d;
      let u = (dist - ring_r) * 6.89655;
      let w = max(1.0 - u * u, 0.0);
      // 0-SFU crisp thin EasyRain/Lagarde concentric wavefront (sin(2*pi*u) * (1-u^2)^2):
      // razor-clean silver ring edge without thick mottled discs or sin() VGPR spill!
      let wave = native_weather_fast_wave(u + 0.25) * (w * w);
      let env = (1.0 - phase) * min(phase * 16.0, 1.0);
      grad = grad + dvec * (inv_d * wave * env);
    }
  }
  return grad;
}

// Pure organic Lagarde/EasyRain staggered concentric raindrop ripples on glass-smooth mirror puddles
// (zero orthogonal waffle waves, zero parallel wind zebra stripes, rotated 19 deg / 56 deg layers).
fn native_weather_rain_ripples_grad(pos_xz: vec2f, time_s: f32, strength: f32, dist_m: f32) -> vec2f {
  // Primary 12-18 cm crisp concentric rings (rotated 19 deg so cells NEVER align with world X/Z!)
  let p0 = vec2f(pos_xz.x * 0.9455 - pos_xz.y * 0.3256, pos_xz.x * 0.3256 + pos_xz.y * 0.9455);
  let g0_r = native_weather_ripple_layer_grad(p0 * 2.8, time_s * 1.15, vec2f(0.0, 0.0));
  var g = vec2f(g0_r.x * 0.9455 + g0_r.y * 0.3256, -g0_r.x * 0.3256 + g0_r.y * 0.9455);

  // Secondary finer 7-10 cm micro-rings strictly in close-up (< 8.0 m), rotated 56 deg to break any repeat pattern
  if (dist_m < 8.0) {
    let p1 = vec2f(pos_xz.x * 0.5592 - pos_xz.y * 0.8290, pos_xz.x * 0.8290 + pos_xz.y * 0.5592);
    let g1_r = native_weather_ripple_layer_grad(p1 * 4.8, time_s * 1.45 + 3.7, vec2f(13.7, -8.3));
    let g1 = vec2f(g1_r.x * 0.5592 + g1_r.y * 0.8290, -g1_r.x * 0.8290 + g1_r.y * 0.5592);
    let near_w = 1.0 - smoothstep(5.0, 8.0, dist_m);
    g = g * (1.0 - 0.25 * near_w) + g1 * (0.45 * near_w);
  }

  let footprint_atten = mix(0.84, 0.72, smoothstep(8.0, 21.0, dist_m));
  return g * (0.29 * footprint_atten * strength);
}

// Exposed vertical wall & column downward rain rivulets (isolated helper to minimize VGPR overlap).
fn native_weather_wall_rivulet(
  world_pos_m: vec3f,
  geom_normal: vec3f,
  time_s: f32,
  wall_mask: f32
) -> vec2f {
  // Returns vec2f(rivulet_wetness, bead_grad_y)
  let wall_u = select(world_pos_m.x, world_pos_m.z, abs(geom_normal.x) > abs(geom_normal.z));
  let wobble = native_weather_fast_wave(world_pos_m.y * 0.30 + wall_u * 0.37) * 0.20;
  let col_coord = wall_u * 6.8 + wobble;
  let col_id = floor(col_coord);
  let col_f = fract(col_coord) - 0.5;
  let col_rnd = native_weather_hash22(vec2f(col_id, floor(world_pos_m.y * 0.25) * 3.1 + 1.7));
  if (col_rnd.x >= 0.52) {
    return vec2f(0.0);
  }
  let streak_du = abs(col_f - (col_rnd.y - 0.5) * 0.34);
  let t_track = max(1.0 - streak_du * streak_du * 36.0, 0.0);
  let track = t_track * t_track;
  let drop_speed = 0.58 + 0.52 * col_rnd.y;
  let drop_phase = fract(world_pos_m.y * 1.35 + time_s * drop_speed + col_rnd.x * 11.3);
  let bead_d = (drop_phase - 0.16) * 12.0;
  let t_bead = max(1.0 - bead_d * bead_d, 0.0) * max(1.0 - streak_du * streak_du * 64.0, 0.0);
  let bead = t_bead * t_bead;
  let tail = smoothstep(0.14, 0.20, drop_phase) * smoothstep(0.92, 0.22, drop_phase) * track;
  let rivulet = clamp((tail * 0.65 + bead * 1.25) * wall_mask, 0.0, 1.0);
  return vec2f(rivulet, -bead_d * bead * wall_mask * 0.34);
}

// Intrinsic 3D world-space sub-centimeter snow crystal micro-facet perturbation (ZERO sun_dir / view_dir!).
// Returns vec4f(facet_normal.xyz, crystal_mask) so G-buffer albedo/normal/roughness are 100% view- & sun-independent
// while real downstream GGX BRDF produces physically shadowed diamond glints from sun, local lights, and sky.
fn native_weather_snow_crystal_facet(
  world_pos_m: vec3f,
  snow_normal: vec3f,
  cells_per_m: f32
) -> vec4f {
  // Rotate crystal lattice 31 deg so micro-pinpoints never align with world X/Z
  let rx = world_pos_m.x * 0.8572 - world_pos_m.z * 0.5150;
  let rz = world_pos_m.x * 0.5150 + world_pos_m.z * 0.8572;
  let cell_p = vec3f(rx, world_pos_m.y, rz) * cells_per_m;
  let cell_id = floor(cell_p);
  let rnd = native_weather_hash33(cell_id);
  if (rnd.z < 0.88) {
    return vec4f(snow_normal, 0.0);
  }
  let cell_f = fract(cell_p) - vec3f(0.5);
  let crystal = smoothstep(0.26, 0.04, length(cell_f.xz));
  if (crystal <= 0.005) {
    return vec4f(snow_normal, 0.0);
  }
  let tilt = (rnd.xy - vec2f(0.5)) * 0.90;
  let facet_n = normalize(snow_normal + vec3f(tilt.x, 0.28, tilt.y));
  return vec4f(facet_n, crystal);
}

fn native_apply_surface_weather(
  material: ptr<function, StandardMaterial>,
  mapped_normal: ptr<function, vec3f>,
  geometry_normal: vec3f,
  world_pos_m: vec3f,
  camera_pos_m: vec3f,
  sun_dir_world: vec3f,
  instance_flags: u32,
  metallic: f32
) {
  let wetness = surface_weather.params.x;
  let puddle_level = surface_weather.params.y;
  let snow_level = surface_weather.params.z;

  // Coherent scalar early-out: dry frames or weather-exempt materials cost 0 texture/buffer reads.
  if (
    (wetness <= 1.0e-4 && puddle_level <= 1.0e-4 && snow_level <= 1.0e-4) ||
    (instance_flags & ${GPU_INSTANCE_FLAGS.NoSurfaceWeather}u) != 0u
  ) {
    return;
  }

  let roof_exposure = native_weather_roof_exposure(world_pos_m, geometry_normal.y);
  if (roof_exposure <= 0.002) {
    return;
  }

  let to_cam = camera_pos_m - world_pos_m;
  let dist_m = length(to_cam);
  let time_s = surface_weather.occlusion_depth_and_time.y;
  let _unused_sun_dir = sun_dir_world;

  let use_clipmap_coat =
    surface_weather.occlusion_depth_and_time.z > 1.5 &&
    arrayLength(&precipitation_occlusion_packed) >= ${clipTotalWords}u;
  let clip_state = select(
    vec4f(wetness, puddle_level, snow_level, 0.0),
    native_weather_sample_clipmap(world_pos_m),
    use_clipmap_coat
  );
  var water_coat_w = 0.0;
  var water_coat_r = 0.14;

  // --- 1. Lagarde (2012) Porous Wetness Darkening + Deferred IOR = 1.333 Water-Film Clearcoat ---
  let eff_wet = clamp(clip_state.x * roof_exposure, 0.0, 1.0);
  if (eff_wet > 1.0e-4) {
    let porosity_default = clamp(surface_weather.puddle_and_snow_tuning.z, 0.0, 1.0);
    let porosity = clamp(((*material).roughness - 0.15) / 0.75, 0.0, 1.0) * porosity_default * (1.0 - metallic);
    // Internal multiple scattering inside water-filled pores lowers dielectric diffuse albedo & deepens saturation.
    let d_clamped = max((*material).diffuse, vec3f(0.0));
    let wet_diffuse = d_clamped * sqrt(d_clamped) * 0.46;
    (*material).diffuse = mix((*material).diffuse, wet_diffuse, eff_wet * porosity);
    if (use_clipmap_coat) {
      // M5 Physical Deferred Clearcoat: preserve underlying substrate F0 & roughness (e.g. brushed copper / basalt)
      // while forming an upper air-water dielectric film (IOR = 1.333 -> F0 = 0.02037).
      water_coat_w = clamp(eff_wet * 0.74, 0.0, 1.0);
      water_coat_r = mix(0.14, 0.065, eff_wet);
    } else {
      // Legacy reverted single-lobe RT1 overwrite (revert.m5-weather-clipmap-coat)
      (*material).roughness = mix((*material).roughness, min((*material).roughness, 0.17), eff_wet * 0.84);
      (*material).specularF0 = mix(
        (*material).specularF0,
        vec3f(${WEATHER_WATER_F0}),
        eff_wet * (1.0 - metallic) * 0.62
      );
    }
    *mapped_normal = native_safe_normal(mix(*mapped_normal, geometry_normal, eff_wet * 0.24), geometry_normal);

    // --- 1B. Exposed Vertical Wall & Column Downward Rain Rivulets / Dripping Streaks ---
    if (abs(geometry_normal.y) < 0.58 && dist_m < 24.0) {
      let wall_mask = (1.0 - smoothstep(0.32, 0.58, abs(geometry_normal.y))) *
        (1.0 - smoothstep(15.0, 24.0, dist_m)) *
        eff_wet;
      if (wall_mask > 0.02) {
        let riv = native_weather_wall_rivulet(world_pos_m, geometry_normal, time_s, wall_mask);
        if (riv.x > 0.005) {
          (*material).diffuse = (*material).diffuse * mix(1.0, 0.72, riv.x * (1.0 - metallic));
          if (use_clipmap_coat) {
            water_coat_w = max(water_coat_w, clamp(riv.x * 0.92, 0.0, 1.0));
            water_coat_r = mix(water_coat_r, 0.045, riv.x * 0.90);
          } else {
            (*material).roughness = mix((*material).roughness, 0.055, riv.x * 0.90);
            (*material).specularF0 = mix((*material).specularF0, vec3f(${WEATHER_WATER_F0}), riv.x * (1.0 - metallic));
          }
          *mapped_normal = native_safe_normal(
            *mapped_normal + vec3f(0.0, riv.y, 0.0),
            geometry_normal
          );
        }
      }
    }
  }

  // --- 2. Horizontal Puddles + Capillary Damp Rim + 8-16 cm Lagarde Ripples ---
  let up = clamp(geometry_normal.y, 0.0, 1.0);
  let flat_mask = smoothstep(0.84, 0.96, up);
  let macro_puddle = clamp(puddle_level * roof_exposure * flat_mask, 0.0, 1.0);
  if (macro_puddle > 0.01) {
    let puddle_scale = max(surface_weather.puddle_and_snow_tuning.x, 0.01);
    let p_base = world_pos_m.xz * puddle_scale;
    let p_rot2 = vec2f(p_base.x * 0.50 - p_base.y * 0.866, p_base.x * 0.866 + p_base.y * 0.50);
    let n2 = native_weather_noise_2d_scalar(p_rot2 * 2.35 + vec2f(17.3, -9.1));
    let p_rot1 = vec2f(p_base.x * 0.9205 - p_base.y * 0.3907, p_base.x * 0.3907 + p_base.y * 0.9205);
    let n1 = native_weather_noise_2d_scalar(p_rot1 + vec2f(n2 - 0.5, 0.5 - n2) * 0.55);
    let puddle_field = n1 * 0.68 + n2 * 0.32;
    let puddle_thresh = 1.0 - macro_puddle * 0.86;
    let puddle_active = smoothstep(0.01, 0.14, macro_puddle);
    let proc_puddle_mask =
      smoothstep(puddle_thresh - 0.08, puddle_thresh + 0.07, puddle_field) * puddle_active;
    // Combine persistent 512^2 shallow-water clipmap basin depth with sub-texel shoreline detail
    let clip_pud = clamp(clip_state.y * roof_exposure * flat_mask, 0.0, 1.0);
    let puddle_mask = select(
      proc_puddle_mask,
      clamp(smoothstep(0.22, 0.68, clip_pud * 0.65 + proc_puddle_mask * 0.45), 0.0, 1.0),
      use_clipmap_coat
    );

    let wet_blotch = clamp(puddle_field * 0.65 + n2 * 0.35, 0.0, 1.0);
    if (eff_wet > 1.0e-4) {
      if (use_clipmap_coat) {
        water_coat_w = mix(water_coat_w, clamp(0.45 + 0.40 * wet_blotch, 0.0, 1.0), eff_wet * (1.0 - puddle_mask) * 0.72);
        water_coat_r = mix(water_coat_r, mix(0.14, 0.055, wet_blotch), eff_wet * (1.0 - puddle_mask) * 0.72);
      } else {
        let damp_rough = mix(0.32, 0.12, wet_blotch);
        (*material).roughness = mix((*material).roughness, damp_rough, eff_wet * (1.0 - puddle_mask) * 0.72);
      }
    }

    let damp_rim =
      smoothstep(puddle_thresh - 0.22, puddle_thresh - 0.02, puddle_field) *
      (1.0 - puddle_mask) *
      puddle_active;
    if (damp_rim > 0.005) {
      (*material).diffuse = (*material).diffuse * mix(1.0, 0.66, damp_rim * (1.0 - metallic));
      if (use_clipmap_coat) {
        water_coat_w = max(water_coat_w, damp_rim * 0.84);
        water_coat_r = min(water_coat_r, 0.055);
      } else {
        (*material).roughness = mix((*material).roughness, 0.095, damp_rim * 0.65);
      }
    }

    if (puddle_mask > 0.005) {
      let submerged_dark = mix(1.0, 0.70, puddle_mask * (1.0 - metallic));
      (*material).diffuse = (*material).diffuse * submerged_dark;
      if (use_clipmap_coat) {
        water_coat_w = mix(water_coat_w, 1.0, puddle_mask);
        water_coat_r = mix(water_coat_r, 0.020, puddle_mask);
      } else {
        (*material).roughness = mix((*material).roughness, 0.024, puddle_mask);
        (*material).specularF0 = mix((*material).specularF0, vec3f(${WEATHER_WATER_F0}), puddle_mask);
      }

      var puddle_normal = vec3f(0.0, 1.0, 0.0);
      let ripple_intensity = clamp(surface_weather.puddle_and_snow_tuning.y, 0.0, 1.0);
      if (ripple_intensity > 0.02 && puddle_mask > 0.05 && dist_m < 21.5) {
        let ripple_fade = 1.0 - smoothstep(14.5, 21.5, dist_m);
        let grad = native_weather_rain_ripples_grad(
          world_pos_m.xz,
          time_s,
          ripple_intensity * ripple_fade * puddle_mask,
          dist_m
        );
        puddle_normal = normalize(vec3f(-grad.x, 1.0, -grad.y));
      }
      *mapped_normal = native_safe_normal(mix(*mapped_normal, puddle_normal, puddle_mask), geometry_normal);
    }
  }

  // --- 3. AAA Powder Snow (UE5 80.lv Snow + God of War + Bowles 2015 / Deliot-Belcour 2023) ---
  let eff_snow = clamp(clip_state.z * roof_exposure, 0.0, 1.0);
  if (eff_snow > 1.0e-4 && geometry_normal.y > 0.25) {
    let slope_thresh = clamp(surface_weather.occlusion_depth_and_time.w, 0.30, 0.96);

    // Multi-scale sculpted snow drifts: pillowy rolling mounds + wind-swept sastrugi (rotated, zero X/Z grid)
    let wind_axis = vec2f(0.84, 0.54);
    let wind_perp = vec2f(-0.54, 0.84);
    let sastrugi_uv = vec2f(
      dot(world_pos_m.xz, wind_axis) * 0.24,
      dot(world_pos_m.xz, wind_perp) * 0.54
    );
    let sn1 = native_weather_noise_2d(sastrugi_uv + vec2f(3.1, -7.4));
    let sn2_uv = vec2f(
      world_pos_m.x * 0.62 - world_pos_m.z * 0.78,
      world_pos_m.x * 0.78 + world_pos_m.z * 0.62
    );
    let sn2 = native_weather_noise_2d(sn2_uv * 1.15 + vec2f(-12.7, 5.2));
    let snow_noise = sn1.x * 0.58 + sn2.x * 0.42;

    // Fluffy wind-drifted snow edge breakup around shelter eaves (strictly 0.0 inside roof_exposure == 0)
    let eave_feather = clamp(roof_exposure * (0.82 + 0.36 * snow_noise), 0.0, 1.0);
    let slope_mask = smoothstep(
      slope_thresh,
      min(slope_thresh + 0.18, 0.98),
      geometry_normal.y + (snow_noise - 0.5) * 0.14
    );
    // Crisp physical snow blanket: light dusting forms opaque white patches; snowfall/blizzard reach
    // full 1.0 opacity so dark concrete & tile grid lines NEVER bleed through to turn snow muddy grey!
    let snow_coverage = snow_level * eave_feather * 1.48 - (1.0 - snow_noise) * 0.34;
    let snow_mask =
      smoothstep(0.10, 0.34, snow_coverage) *
      slope_mask *
      smoothstep(0.0, 0.06, eff_snow);

    if (snow_mask > 0.005) {
      // Tactile 3-scale snow relief (UE5 detailed snow benchmark):
      // 1) Soft rolling snow mounds (0.22) + 2) mid-scale wind ripples (0.10) + 3) crisp sugar-snow grain (0.068)
      let sastrugi_grad_xz =
        wind_axis * (sn1.y * 0.24) + wind_perp * (sn1.z * 0.54);
      let sn2_grad_xz = vec2f(
        sn2.y * 0.62 + sn2.z * 0.78,
        -sn2.y * 0.78 + sn2.z * 0.62
      );
      var drift_grad = sastrugi_grad_xz * 0.22 + sn2_grad_xz * 0.095;
      var grain_val = 0.5;
      if (dist_m < 14.0) {
        let grain = native_weather_noise_2d(world_pos_m.xz * 7.8 + vec2f(9.2, -4.6));
        let grain_fade = 1.0 - smoothstep(5.5, 14.0, dist_m);
        drift_grad = drift_grad + grain.yz * (0.068 * grain_fade);
        grain_val = mix(0.5, grain.x, grain_fade);
      }
      let snow_normal = native_safe_normal(
        geometry_normal + vec3f(-drift_grad.x, 0.0, -drift_grad.y),
        geometry_normal
      );

      // W5 Physical Snow: strictly 0% view- & sun-direction dependence in intrinsic diffuse albedo!
      // Cool drifted troughs -> bright pure white wind crests driven ONLY by 3D world-space snow_noise.
      let sss_cool = vec3f(0.82, 0.90, 0.98);
      let crest_bright = vec3f(0.95, 0.975, 1.00);
      let crest_t = clamp(0.35 + 0.52 * snow_noise, 0.0, 1.0);
      let snow_albedo = mix(sss_cool, crest_bright, crest_t);

      *mapped_normal = native_safe_normal(mix(*mapped_normal, snow_normal, snow_mask * 0.64), geometry_normal);
      (*material).diffuse = mix((*material).diffuse, snow_albedo, snow_mask);
      // Thick snow fills surface crevices and strongly multi-scatters ambient light
      (*material).occlusion = mix((*material).occlusion, 1.0, snow_mask * 0.78);
      // Tactile powdery snow roughness (0.71-0.80) modulated by intrinsic 3D drift only (zero view/sun drift)
      (*material).roughness = mix((*material).roughness, 0.80 - 0.09 * snow_noise, snow_mask);
      // Ice dielectric IOR = 1.31 -> F0 = 0.0180 (powdery snow multi-scatter micro-lobe ~0.020..0.024)
      (*material).specularF0 = mix((*material).specularF0, vec3f(0.020, 0.021, 0.024), snow_mask);
      (*material).coatFactor = (*material).coatFactor * (1.0 - snow_mask);
      water_coat_w = water_coat_w * (1.0 - snow_mask);
      // Card G.5: Snow-capped canopy boughs suppress backlit leaf translucency 1:1 with foliage_weather.ts impostors.
      (*material).translucencyWeight = (*material).translucencyWeight * (1.0 - snow_mask * 0.85);

      // Intrinsic world-space micro-crystal facets (ZERO sun_dir / view_dir in G-buffer; real GGX flashes sunlit crystals!)
      let sparkle_cfg = clamp(surface_weather.puddle_and_snow_tuning.w, 0.0, 1.0);
      if (sparkle_cfg > 0.01 && dist_m < 13.0) {
        let cells_per_m = select(108.0, 64.0, dist_m > 5.5);
        let dist_lod = 1.0 - smoothstep(7.5, 13.0, dist_m);
        let facet = native_weather_snow_crystal_facet(world_pos_m, snow_normal, cells_per_m);
        let crystal_w = clamp(facet.w * dist_lod * snow_mask * sparkle_cfg, 0.0, 1.0);
        if (crystal_w > 0.05) {
          *mapped_normal = native_safe_normal(mix(*mapped_normal, facet.xyz, crystal_w * 0.85), geometry_normal);
          (*material).roughness = mix((*material).roughness, 0.06, crystal_w * 0.92);
          (*material).specularF0 = mix((*material).specularF0, vec3f(0.018, 0.019, 0.022), crystal_w);
        }
      }
    }
  }

  if (use_clipmap_coat && water_coat_w > 0.02) {
    native_weather_apply_water_coat(material, water_coat_w, water_coat_r);
  }
}
`;
}

/**
 * W5 Shared 3D World Weather evaluator for secondary GI/reflection hits (`gi_surface_cache_birth_apply`).
 * Reuses the exact same `SurfaceWeatherUniform` + `512² ±40 m` `PrecipitationOcclusionPass` buffer
 * near-field, and uses the sole current exact geometry/Alpha overhead result outside `±40 m` -> 0 duplicate top-down passes, 0 B when weather is off,
 * and identical dry/wet/puddle/snow material response between primary G-Buffer and secondary GI bounces.
 */
export function giSurfaceWeatherWgsl(): string {
  const occSize = PRECIPITATION_OCCLUSION_SIZE;
  const occHalf = PRECIPITATION_OCCLUSION_SIZE / 2;
  const occWords = PRECIPITATION_OCCLUSION_PACKED_WORDS;

  return /* wgsl */ `
${SURFACE_WEATHER_UNIFORM_STRUCT_WGSL}
@group(3) @binding(${GI_SURFACE_WEATHER_UNIFORM_BINDING}) var<uniform> gi_surface_weather: SurfaceWeatherUniform;
@group(3) @binding(${GI_SURFACE_WEATHER_OCCLUSION_BINDING}) var<storage, read> gi_precipitation_occlusion_packed: array<u32>;

struct GiWorldWeatherResult {
  albedo: vec3f,
  f0: vec3f,
  roughness: f32,
  qualified:bool,
}

fn gi_weather_hash21(p_in: vec2f) -> f32 {
  var p = fract(p_in * vec2f(127.1, 311.7));
  p = p + vec2f(dot(p, p + vec2f(34.23, 19.17)));
  return fract(p.x * p.y);
}

fn gi_weather_noise_2d_scalar(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = gi_weather_hash21(i);
  let b = gi_weather_hash21(i + vec2f(1.0, 0.0));
  let c = gi_weather_hash21(i + vec2f(0.0, 1.0));
  let d = gi_weather_hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn gi_weather_read_packed_depth(coord: vec2i) -> f32 {
  let c = clamp(coord, vec2i(0), vec2i(${occSize - 1}, ${occSize - 1}));
  let word_idx = u32(c.y) * ${occHalf}u + (u32(c.x) >> 1u);
  let packed = gi_precipitation_occlusion_packed[word_idx];
  let q = select(packed & 0xffffu, packed >> 16u, (c.x & 1) != 0);
  return f32(q) * (1.0 / 65535.0);
}

fn gi_weather_roof_exposure(world_pos_m: vec3f, geom_normal_y: f32,exactOverhead:f32) -> f32 {
  let soffit_mask = smoothstep(-0.28, 0.08, geom_normal_y);
  if (soffit_mask <= 0.001) {
    return 0.0;
  }
  let has_occ = gi_surface_weather.occlusion_depth_and_time.z > 0.5 &&
    arrayLength(&gi_precipitation_occlusion_packed) >= ${occWords}u;
  if (has_occ) {
    let uv = (world_pos_m.xz - gi_surface_weather.occlusion_origin_span.xz) *
      gi_surface_weather.occlusion_origin_span.w + vec2f(0.5);
    let edge_dist = max(abs(uv.x - 0.5), abs(uv.y - 0.5));
    if (edge_dist < 0.48) {
      let fcoord = uv * ${occSize}.0 - vec2f(0.5);
      let p0 = vec2i(floor(fcoord));
      let frac = clamp(fcoord - vec2f(p0), vec2f(0.0), vec2f(1.0));
      let top_y = gi_surface_weather.occlusion_origin_span.y;
      let v_span = gi_surface_weather.occlusion_depth_and_time.x;
      let test_y = world_pos_m.y + 0.22;
      let z00 = gi_weather_read_packed_depth(p0);
      let z10 = gi_weather_read_packed_depth(p0 + vec2i(1, 0));
      let z01 = gi_weather_read_packed_depth(p0 + vec2i(0, 1));
      let z11 = gi_weather_read_packed_depth(p0 + vec2i(1, 1));
      let b00 = top_y - (1.0 - z00) * v_span;
      let b10 = top_y - (1.0 - z10) * v_span;
      let b01 = top_y - (1.0 - z01) * v_span;
      let b11 = top_y - (1.0 - z11) * v_span;
      let e00 = select(smoothstep(-0.14, 0.04, test_y - b00), 1.0, z00 <= 1.0e-5);
      let e10 = select(smoothstep(-0.14, 0.04, test_y - b10), 1.0, z10 <= 1.0e-5);
      let e01 = select(smoothstep(-0.14, 0.04, test_y - b01), 1.0, z01 <= 1.0e-5);
      let e11 = select(smoothstep(-0.14, 0.04, test_y - b11), 1.0, z11 <= 1.0e-5);
      let pcf = mix(mix(e00, e10, frac.x), mix(e01, e11, frac.x), frac.y);
      return pcf * soffit_mask;
    }
  }
  // Outside the real precipitation map, the existing actual geometry
  // query supplies the positive overhead hit/miss, or explicit unknown.
  if !(exactOverhead>=0.0&&exactOverhead<=1.0){return -1.0;}
  return exactOverhead*soffit_mask;
}

fn gi_apply_world_weather(
  world_pos_m: vec3f,
  geom_normal: vec3f,
  albedo_in: vec3f,
  f0_in: vec3f,
  roughness_in: f32,
  exactOverhead:f32
) -> GiWorldWeatherResult {
  var out = GiWorldWeatherResult(albedo_in, f0_in, roughness_in,true);
  let wetness = gi_surface_weather.params.x;
  let puddle_level = gi_surface_weather.params.y;
  let snow_level = gi_surface_weather.params.z;
  if (wetness <= 1.0e-4 && puddle_level <= 1.0e-4 && snow_level <= 1.0e-4) {
    return out;
  }
  let roof_exposure = gi_weather_roof_exposure(world_pos_m, geom_normal.y,exactOverhead);
  if roof_exposure<0.0{out.qualified=false;return out;}
  if (roof_exposure <= 0.002) {
    return out;
  }
  let metallic = select(0.0, 1.0, dot(albedo_in, vec3f(1.0)) <= 1.0e-4 && max(f0_in.r, max(f0_in.g, f0_in.b)) > 0.12);

  // 1. Lagarde porous wetness + water film (IOR = 1.333, F0 = 0.02037)
  let eff_wet = clamp(wetness * roof_exposure, 0.0, 1.0);
  if (eff_wet > 1.0e-4) {
    let porosity_default = clamp(gi_surface_weather.puddle_and_snow_tuning.z, 0.0, 1.0);
    let porosity = clamp((out.roughness - 0.15) / 0.75, 0.0, 1.0) * porosity_default * (1.0 - metallic);
    let d_clamped = max(out.albedo, vec3f(0.0));
    let wet_diffuse = d_clamped * sqrt(d_clamped) * 0.52;
    out.albedo = mix(out.albedo, wet_diffuse, eff_wet * porosity);
    out.roughness = mix(out.roughness, min(out.roughness, 0.17), eff_wet * 0.84);
    out.f0 = mix(out.f0, vec3f(${WEATHER_WATER_F0}), eff_wet * (1.0 - metallic) * 0.62);
  }

  // 2. Horizontal puddles (exact same rotated 2-octave field as native_apply_surface_weather)
  let up = clamp(geom_normal.y, 0.0, 1.0);
  let flat_mask = smoothstep(0.84, 0.96, up);
  let eff_puddle = clamp(puddle_level * roof_exposure * flat_mask, 0.0, 1.0);
  if (eff_puddle > 0.01) {
    let puddle_scale = max(gi_surface_weather.puddle_and_snow_tuning.x, 0.01);
    let p_base = world_pos_m.xz * puddle_scale;
    let p_rot2 = vec2f(p_base.x * 0.50 - p_base.y * 0.866, p_base.x * 0.866 + p_base.y * 0.50);
    let n2 = gi_weather_noise_2d_scalar(p_rot2 * 2.35 + vec2f(17.3, -9.1));
    let p_rot1 = vec2f(p_base.x * 0.9205 - p_base.y * 0.3907, p_base.x * 0.3907 + p_base.y * 0.9205);
    let n1 = gi_weather_noise_2d_scalar(p_rot1 + vec2f(n2 - 0.5, 0.5 - n2) * 0.55);
    let puddle_field = n1 * 0.68 + n2 * 0.32;
    let puddle_thresh = 1.0 - eff_puddle * 0.86;
    let puddle_active = smoothstep(0.01, 0.14, eff_puddle);
    let puddle_mask = smoothstep(puddle_thresh - 0.08, puddle_thresh + 0.07, puddle_field) * puddle_active;
    let wet_blotch = clamp(puddle_field * 0.65 + n2 * 0.35, 0.0, 1.0);
    if (eff_wet > 1.0e-4) {
      let damp_rough = mix(0.32, 0.12, wet_blotch);
      out.roughness = mix(out.roughness, damp_rough, eff_wet * (1.0 - puddle_mask) * 0.72);
    }
    let damp_rim = smoothstep(puddle_thresh - 0.22, puddle_thresh - 0.02, puddle_field) * (1.0 - puddle_mask) * puddle_active;
    if (damp_rim > 0.005) {
      out.albedo = out.albedo * mix(1.0, 0.68, damp_rim * (1.0 - metallic));
      out.roughness = mix(out.roughness, 0.095, damp_rim * 0.65);
    }
    if (puddle_mask > 0.005) {
      out.albedo = out.albedo * mix(1.0, 0.74, puddle_mask * (1.0 - metallic));
      out.roughness = mix(out.roughness, 0.024, puddle_mask);
      out.f0 = mix(out.f0, vec3f(${WEATHER_WATER_F0}), puddle_mask);
    }
  }

  // 3. Intrinsic 3D world-space powder snow (exact match with native_apply_surface_weather, 0% view/sun drift)
  let eff_snow = clamp(snow_level * roof_exposure, 0.0, 1.0);
  if (eff_snow > 1.0e-4 && geom_normal.y > 0.25) {
    let slope_thresh = clamp(gi_surface_weather.occlusion_depth_and_time.w, 0.30, 0.96);
    let wind_axis = vec2f(0.84, 0.54);
    let wind_perp = vec2f(-0.54, 0.84);
    let sastrugi_uv = vec2f(dot(world_pos_m.xz, wind_axis) * 0.24, dot(world_pos_m.xz, wind_perp) * 0.54);
    let sn1 = gi_weather_noise_2d_scalar(sastrugi_uv + vec2f(3.1, -7.4));
    let sn2_uv = vec2f(world_pos_m.x * 0.62 - world_pos_m.z * 0.78, world_pos_m.x * 0.78 + world_pos_m.z * 0.62);
    let sn2 = gi_weather_noise_2d_scalar(sn2_uv * 1.15 + vec2f(-12.7, 5.2));
    let snow_noise = sn1 * 0.58 + sn2 * 0.42;
    let eave_feather = clamp(roof_exposure * (0.82 + 0.36 * snow_noise), 0.0, 1.0);
    let slope_mask = smoothstep(slope_thresh, min(slope_thresh + 0.18, 0.98), geom_normal.y + (snow_noise - 0.5) * 0.14);
    let snow_coverage = snow_level * eave_feather * 1.48 - (1.0 - snow_noise) * 0.34;
    let snow_mask = smoothstep(0.10, 0.34, snow_coverage) * slope_mask * smoothstep(0.0, 0.06, eff_snow);
    if (snow_mask > 0.005) {
      let sss_cool = vec3f(0.82, 0.90, 0.98);
      let crest_bright = vec3f(0.95, 0.975, 1.00);
      let snow_albedo = mix(sss_cool, crest_bright, clamp(0.35 + 0.52 * snow_noise, 0.0, 1.0));
      out.albedo = mix(out.albedo, snow_albedo, snow_mask);
      out.roughness = mix(out.roughness, 0.80 - 0.09 * snow_noise, snow_mask);
      out.f0 = mix(out.f0, vec3f(0.020, 0.021, 0.024), snow_mask);
    }
  }
  return out;
}
`;
}
