/**
 * W7 Procedural Physical Surface Weather Response for NativeSurface (Anchor A8: Zero PSO Explosion).
 *
 * - Permanently bound on all lit opaque NativeSurface shaders at Group 1 `@binding(23)` (64 B
 *   `SurfaceWeatherUniform`) and `@binding(24)` (`array<u32>` 2x u16 packed 512x512 Reverse-Z
 *   `PrecipitationOcclusionMap`) -> 0 new PSO variants, 0 extra G-Buffer, +0 sampled textures.
 * - Dry frames bind a static 64 B zero uniform + 4 B zero buffer and exit on the first coherent
 *   scalar uniform branch (`wetness <= 1e-4 && puddleLevel <= 1e-4 && snow <= 1e-4`) -> <= 0.03 ms.
 * - Wet/snow frames apply:
 *   1) 4-tap bilinear PCF roof occlusion (indoor pixels under roofs/arcades stay strictly dry/snow-free);
 *   2) Lagarde (2012) porous diffuse darkening + glossy roughness drop (auto-routes into active SSSR);
 *   3) Horizontal world-space procedural puddles + 2-layer staggered analytic raindrop ripples
 *      (distance-faded < 29 m to eliminate far aliasing/moire);
 *   4) Upward-facing slope snow accumulation (strictly 0 on vertical walls) + subtle anti-aliased
 *      ice-crystal micro-sparkles.
 */
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  PRECIPITATION_OCCLUSION_PACKED_WORDS,
  PRECIPITATION_OCCLUSION_SIZE,
  SURFACE_WEATHER_UNIFORM_BYTES,
  SURFACE_WEATHER_UNIFORM_STRUCT_WGSL,
} from "../atmosphere/precipitation.js";

const COMPUTE = GPUShaderStage.COMPUTE;

export const NATIVE_SURFACE_WEATHER_UNIFORM_BINDING = 23;
export const NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING = 24;

/** Fixed Group 1 layout entries shared by every lit opaque NativeSurface PSO (0 variants added). */
export function nativeSurfaceWeatherLayoutEntries(): readonly GPUBindGroupLayoutEntry[] {
  return [
    {
      binding: NATIVE_SURFACE_WEATHER_UNIFORM_BINDING,
      visibility: COMPUTE,
      buffer: { type: "uniform", minBindingSize: SURFACE_WEATHER_UNIFORM_BYTES },
    },
    {
      binding: NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" },
    },
  ];
}

/** Pure procedural W7 WGSL emitted inside lit opaque NativeSurface shaders. */
export function nativeSurfaceWeatherWgsl(): string {
  const occSize = PRECIPITATION_OCCLUSION_SIZE;
  const occHalf = PRECIPITATION_OCCLUSION_SIZE / 2;
  const occWords = PRECIPITATION_OCCLUSION_PACKED_WORDS;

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
  let p3 = fract(vec3f(p_in.xyx) * vec3f(0.1031, 0.1030, 0.0973));
  let q = p3 + vec3f(dot(p3, p3.yzx + vec3f(33.33)));
  return fract((q.xx + q.yz) * q.zy);
}

// Fast scalar 2D value noise (no derivative ALU) used by puddle masks.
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

// Smooth 2D value noise returning vec3f(value, dValue/dx, dValue/dy) for analytic snow drift gradients.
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

// 4-tap bilinear PCF roof exposure [0 = strictly sheltered indoors, 1 = exposed outdoors].
fn native_weather_roof_exposure(world_pos_m: vec3f, geom_normal_y: f32) -> f32 {
  // Ceilings / soffits facing downward never accumulate rain or snow.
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

  let pcf = mix(mix(e00, e10, frac.x), mix(e01, e11, frac.x), frac.y);
  let border_blend = smoothstep(0.46, 0.50, edge_dist);
  return mix(pcf, 1.0, border_blend) * soffit_mask;
}

// Single-layer 2x2 nearest-cell expanding concentric raindrop rings returning analytic XZ gradient.
// Uses compact-support polynomial window (0 exp() SFUs, early dist2 reject, 1 rsqrt instead of sqrt+div).
fn native_weather_ripple_layer_grad(pos_xz: vec2f, time_s: f32, layer_offset: vec2f) -> vec2f {
  let p = pos_xz + layer_offset;
  let base_cell = floor(p - vec2f(0.5));
  var grad = vec2f(0.0);

  for (var oy: i32 = 0; oy <= 1; oy = oy + 1) {
    for (var ox: i32 = 0; ox <= 1; ox = ox + 1) {
      let c = base_cell + vec2f(f32(ox), f32(oy));
      let rnd = native_weather_hash22(c);
      let center = c + vec2f(0.28) + rnd * 0.44;
      let dvec = p - center;
      let dist2 = dot(dvec, dvec);
      if (dist2 > 0.25) {
        continue;
      }
      let phase = fract(time_s * (0.95 + 0.55 * rnd.x) + rnd.y * 7.13);
      let ring_r = phase * 0.44;
      let r_outer = ring_r + 0.23;
      if (dist2 > r_outer * r_outer) {
        continue;
      }
      let inv_d = inverseSqrt(max(dist2, 4.0e-4));
      let dist = dist2 * inv_d;
      let delta = dist - ring_r;
      let w = 1.0 - delta * delta * 19.0;
      if (w <= 0.0) {
        continue;
      }
      let env = (w * w) * (1.0 - phase) * smoothstep(0.0, 0.06, phase) * smoothstep(0.50, 0.34, dist);
      let wave = sin(delta * 34.0);
      grad = grad + dvec * (inv_d * wave * env);
    }
  }
  return grad;
}

fn native_weather_rain_ripples_grad(pos_xz: vec2f, time_s: f32, strength: f32, dist_m: f32) -> vec2f {
  let g0 = native_weather_ripple_layer_grad(pos_xz * 1.65, time_s * 1.18, vec2f(0.0, 0.0));
  var g = g0;
  if (dist_m < 14.5) {
    let g1 = native_weather_ripple_layer_grad(pos_xz * 2.55, time_s * 1.46 + 3.7, vec2f(11.3, -5.9));
    let near_w = 1.0 - smoothstep(10.0, 14.5, dist_m);
    g = g0 * (1.0 - 0.36 * near_w) + g1 * (0.36 * near_w);
  }
  return g * (0.40 * strength);
}

fn native_apply_surface_weather(
  material: ptr<function, StandardMaterial>,
  mapped_normal: ptr<function, vec3f>,
  geometry_normal: vec3f,
  world_pos_m: vec3f,
  camera_pos_m: vec3f,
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
  let view_dir = to_cam / max(dist_m, 1.0e-4);

  // --- 1. Lagarde (2012) Porous Wetness Darkening + Glossy Film (Triggers SSSR) ---
  let eff_wet = clamp(wetness * roof_exposure, 0.0, 1.0);
  if (eff_wet > 1.0e-4) {
    let porosity_default = clamp(surface_weather.puddle_and_snow_tuning.z, 0.0, 1.0);
    let porosity = clamp(((*material).roughness - 0.15) / 0.75, 0.0, 1.0) * porosity_default * (1.0 - metallic);
    // Internal multiple scattering inside water-filled pores lowers albedo & deepens saturation.
    let wet_diffuse = pow(max((*material).diffuse, vec3f(1.0e-5)), vec3f(1.55)) * 0.56;
    (*material).diffuse = mix((*material).diffuse, wet_diffuse, eff_wet * porosity);
    // Thin water film drops roughness so active SSSR catches real-time wet reflections.
    (*material).roughness = mix((*material).roughness, min((*material).roughness, 0.15), eff_wet * 0.85);
    (*material).specularF0 = mix(
      (*material).specularF0,
      max((*material).specularF0, vec3f(0.025)),
      eff_wet * (1.0 - metallic) * 0.55
    );
    *mapped_normal = native_safe_normal(mix(*mapped_normal, geometry_normal, eff_wet * 0.24), geometry_normal);
  }

  // --- 2. Horizontal World-Space Puddles + Procedural Analytic Raindrop Ripples ---
  let up = clamp(geometry_normal.y, 0.0, 1.0);
  let flat_mask = smoothstep(0.84, 0.96, up);
  let eff_puddle = clamp(puddle_level * roof_exposure * flat_mask, 0.0, 1.0);
  if (eff_puddle > 0.01) {
    let puddle_scale = max(surface_weather.puddle_and_snow_tuning.x, 0.01);
    let n1 = native_weather_noise_2d_scalar(world_pos_m.xz * puddle_scale);
    let n2 = native_weather_noise_2d_scalar(world_pos_m.xz * (puddle_scale * 2.65) + vec2f(17.3, -9.1));
    let puddle_field = n1 * 0.68 + n2 * 0.32;
    let puddle_thresh = 1.0 - eff_puddle * 0.86;
    let puddle_mask =
      smoothstep(puddle_thresh - 0.10, puddle_thresh + 0.08, puddle_field) *
      smoothstep(0.01, 0.14, eff_puddle);

    if (puddle_mask > 0.005) {
      let submerged_dark = mix(1.0, 0.80, puddle_mask * (1.0 - metallic));
      (*material).diffuse = (*material).diffuse * submerged_dark;
      // Mirror-smooth water roughness (0.035) guarantees crisp SSSR reflections.
      (*material).roughness = mix((*material).roughness, 0.035, puddle_mask);
      (*material).specularF0 = mix((*material).specularF0, vec3f(0.022), puddle_mask);

      var puddle_normal = vec3f(0.0, 1.0, 0.0);
      let ripple_intensity = clamp(surface_weather.puddle_and_snow_tuning.y, 0.0, 1.0);
      if (ripple_intensity > 0.02 && puddle_mask > 0.05 && dist_m < 29.5) {
        let ripple_fade = 1.0 - smoothstep(17.0, 29.0, dist_m);
        let grad = native_weather_rain_ripples_grad(
          world_pos_m.xz,
          surface_weather.occlusion_depth_and_time.y,
          ripple_intensity * ripple_fade * puddle_mask,
          dist_m
        );
        puddle_normal = normalize(vec3f(-grad.x, 1.0, -grad.y));
      }
      *mapped_normal = native_safe_normal(mix(*mapped_normal, puddle_normal, puddle_mask), geometry_normal);
    }
  }

  // --- 3. Upward-Facing Slope Snow Accumulation + Anti-Aliased Ice-Crystal Micro-Sparkles ---
  let eff_snow = clamp(snow_level * roof_exposure, 0.0, 1.0);
  if (eff_snow > 1.0e-4 && geometry_normal.y > 0.25) {
    let slope_thresh = clamp(surface_weather.occlusion_depth_and_time.w, 0.30, 0.96);
    let sn1 = native_weather_noise_2d(world_pos_m.xz * 0.24 + vec2f(3.1, -7.4));
    let sn2 = native_weather_noise_2d(world_pos_m.xz * 1.15 + vec2f(-12.7, 5.2));
    let snow_noise = sn1.x * 0.62 + sn2.x * 0.38;
    // Feather eave/colonnade border organically while keeping strictly sheltered pixels (roof_exposure==0) 0% snow
    let eave_feather = clamp(roof_exposure * (0.84 + 0.32 * snow_noise), 0.0, 1.0);
    let slope_mask = smoothstep(
      slope_thresh,
      min(slope_thresh + 0.22, 0.98),
      geometry_normal.y + (snow_noise - 0.5) * 0.14
    );
    let snow_mask =
      smoothstep(0.06, 0.78, snow_level * eave_feather * 1.15 - (1.0 - snow_noise) * 0.38) *
      slope_mask *
      smoothstep(0.0, 0.08, eff_snow);

    if (snow_mask > 0.005) {
      // Subtle cool snow luminance drift variation so open snowfields retain organic depth instead of flat white
      let snow_albedo = vec3f(0.82, 0.86, 0.92) * (0.91 + 0.12 * snow_noise);
      // Soft wind-sculpted snow drift normal blended with residual underlying surface relief
      let drift_grad = (sn1.yz * 0.24 + sn2.yz * 0.14) * 0.45;
      let snow_normal = native_safe_normal(
        geometry_normal + vec3f(-drift_grad.x, 0.0, -drift_grad.y),
        geometry_normal
      );
      *mapped_normal = native_safe_normal(mix(*mapped_normal, snow_normal, snow_mask * 0.68), geometry_normal);
      (*material).diffuse = mix((*material).diffuse, snow_albedo, snow_mask);
      (*material).roughness = mix((*material).roughness, 0.48 - 0.08 * snow_noise, snow_mask);
      (*material).specularF0 = mix((*material).specularF0, vec3f(0.032), snow_mask);
      (*material).coatFactor = (*material).coatFactor * (1.0 - snow_mask);

      // Distance-faded view-dependent ice-crystal micro-sparkles (anti-aliased, 0 distant shimmer)
      let sparkle_cfg = clamp(surface_weather.puddle_and_snow_tuning.w, 0.0, 1.0);
      if (sparkle_cfg > 0.01 && dist_m < 18.0) {
        let sparkle_fade = (1.0 - smoothstep(6.0, 17.5, dist_m)) * snow_mask * sparkle_cfg;
        let cell_id = floor(world_pos_m.xz * 44.0 + vec2f(floor(world_pos_m.y * 16.0) * 13.7));
        let rnd = native_weather_hash22(cell_id);
        let facet_n = normalize(vec3f((rnd.x - 0.5) * 1.2, 1.0, (rnd.y - 0.5) * 1.2));
        let align = max(dot(facet_n, view_dir), 0.0);
        let glint = pow(align, 32.0) * step(0.82, native_weather_hash21(cell_id + vec2f(5.3, 9.1))) * sparkle_fade;
        (*material).roughness = mix((*material).roughness, 0.10, clamp(glint * 0.85, 0.0, 0.85));
        (*material).specularF0 = (*material).specularF0 + vec3f(0.28, 0.32, 0.38) * glint;
      }
    }
  }
}
`;
}
