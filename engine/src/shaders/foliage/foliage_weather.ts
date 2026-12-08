/**
 * W7 Physical Surface Weather Response for Channel B GroundCover & Octahedral Impostors.
 *
 * Consumes the existing shared 64 B `SurfaceWeatherUniform` at Group 1 `@binding(23)`
 * (zero new bind groups, zero extra storage buffers, V5 zero-tax when `surfaceWeather`
 * is disabled on non-weather scenes).
 *
 * Palette & physics match `native_surface_weather.ts` (Lagarde Water Drop cuticle gloss +
 * UE5 icy-blue/white powder snow accumulation) so terrain, 3D NativeSurface trees,
 * GPU grass/ferns, and distant Octahedral Impostors respond seamlessly as one ecosystem.
 */
import {
  SURFACE_WEATHER_UNIFORM_BYTES,
  SURFACE_WEATHER_UNIFORM_STRUCT_WGSL
} from "../atmosphere/precipitation.js";

/** Matches `NATIVE_SURFACE_WEATHER_UNIFORM_BINDING` (Group 1 `@binding(23)`). */
export const FOLIAGE_WEATHER_UNIFORM_BINDING = 23;

export function foliageWeatherLayoutEntry(
  visibility: GPUShaderStageFlags
): GPUBindGroupLayoutEntry {
  return {
    binding: FOLIAGE_WEATHER_UNIFORM_BINDING,
    visibility,
    buffer: { type: "uniform", minBindingSize: SURFACE_WEATHER_UNIFORM_BYTES }
  };
}

export function foliageWeatherWgsl(): string {
  return /* wgsl */ `
${SURFACE_WEATHER_UNIFORM_STRUCT_WGSL}
@group(1) @binding(${FOLIAGE_WEATHER_UNIFORM_BINDING}) var<uniform> surface_weather: SurfaceWeatherUniform;

struct FoliageWeatherResult {
  albedo: vec3f,
  roughness: f32,
  spec_f0: vec3f,
  ao: f32,
  trans_weight: f32,
  snow_mask: f32,
}

fn foliage_weather_hash21(p_in: vec2f) -> f32 {
  var p = fract(p_in * vec2f(127.1, 311.7));
  p = p + vec2f(dot(p, p + vec2f(34.23, 19.17)));
  return fract(p.x * p.y);
}

fn foliage_weather_noise_2d(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = foliage_weather_hash21(i);
  let b = foliage_weather_hash21(i + vec2f(1.0, 0.0));
  let c = foliage_weather_hash21(i + vec2f(0.0, 1.0));
  let d = foliage_weather_hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn foliage_weather_snow_noise(world_xz_m: vec2f) -> f32 {
  // Rotated dual-octave snow drift noise matching native_surface_weather.ts (zero grid regularity)
  let r1 = vec2f(world_xz_m.x * 0.84 + world_xz_m.y * 0.54, -world_xz_m.x * 0.54 + world_xz_m.y * 0.84);
  let n1 = foliage_weather_noise_2d(r1 * vec2f(0.24, 0.54) + vec2f(3.1, -7.4));
  let r2 = vec2f(world_xz_m.x * 0.62 - world_xz_m.y * 0.78, world_xz_m.x * 0.78 + world_xz_m.y * 0.62);
  let n2 = foliage_weather_noise_2d(r2 * 1.15 + vec2f(-12.7, 5.2));
  return n1 * 0.58 + n2 * 0.42;
}

fn foliage_apply_ground_cover_weather(
  albedo_in: vec3f,
  roughness_in: f32,
  spec_f0_in: vec3f,
  ao_in: f32,
  trans_in: f32,
  world_pos_m: vec3f,
  world_normal: vec3f,
  height_norm: f32
) -> FoliageWeatherResult {
  var out = FoliageWeatherResult(albedo_in, roughness_in, spec_f0_in, ao_in, trans_in, 0.0);
  let wetness = saturate(surface_weather.params.x);
  let snow_level = saturate(surface_weather.params.z);
  if (wetness <= 1.0e-4 && snow_level <= 1.0e-4) {
    return out;
  }

  if (wetness > 1.0e-4) {
    // Botanical waxy cuticle wet sheen: darker saturated leaf + low roughness rain glaze
    out.albedo *= mix(1.0, 0.72, wetness * 0.78);
    out.roughness = mix(out.roughness, 0.16, wetness * 0.72);
    out.spec_f0 = mix(out.spec_f0, vec3f(0.036), wetness * 0.65);
  }

  if (snow_level > 1.0e-4) {
    let n_snow = foliage_weather_snow_noise(world_pos_m.xz);
    let ground_burial = 1.0 - smoothstep(0.10, 0.92, height_norm);
    let up_dust = smoothstep(-0.18, 0.65, world_normal.y);
    let snow_cov = snow_level * 1.44 - (1.0 - n_snow) * 0.34;
    let snow_mask =
      smoothstep(0.08, 0.36, snow_cov) *
      mix(0.45, 1.0, max(ground_burial * 0.88, up_dust)) *
      smoothstep(0.0, 0.06, snow_level);

    if (snow_mask > 0.005) {
      let snow_albedo = mix(vec3f(0.80, 0.90, 1.00), vec3f(0.95, 0.985, 1.00), clamp(0.32 + 0.52 * n_snow, 0.0, 1.0));
      out.albedo = mix(out.albedo, snow_albedo, snow_mask);
      out.roughness = mix(out.roughness, 0.78 - 0.08 * n_snow, snow_mask);
      out.spec_f0 = mix(out.spec_f0, vec3f(0.038, 0.040, 0.045), snow_mask);
      out.ao = mix(out.ao, 1.0, snow_mask * 0.68);
      out.trans_weight = out.trans_weight * (1.0 - snow_mask * 0.84);
      out.snow_mask = snow_mask;
    }
  }
  return out;
}

fn foliage_apply_impostor_weather(
  albedo_in: vec3f,
  roughness_in: f32,
  spec_f0_in: vec3f,
  ao_in: f32,
  trans_in: f32,
  world_pos_m: vec3f,
  world_normal: vec3f,
  sky_vis: f32,
  rel_y: f32,
  is_foliage: bool
) -> FoliageWeatherResult {
  var out = FoliageWeatherResult(albedo_in, roughness_in, spec_f0_in, ao_in, trans_in, 0.0);
  let wetness = saturate(surface_weather.params.x);
  let snow_level = saturate(surface_weather.params.z);
  if (wetness <= 1.0e-4 && snow_level <= 1.0e-4) {
    return out;
  }

  if (wetness > 1.0e-4) {
    let dark = select(0.64, 0.74, is_foliage);
    let wet_r = select(0.24, 0.30, is_foliage);
    out.albedo *= mix(1.0, dark, wetness * 0.80);
    out.roughness = mix(out.roughness, wet_r, wetness * 0.68);
    out.spec_f0 = mix(out.spec_f0, vec3f(0.034), wetness * 0.60);
  }

  if (snow_level > 1.0e-4) {
    let n_snow = foliage_weather_snow_noise(world_pos_m.xz + vec2f(world_pos_m.y * 0.31, -world_pos_m.y * 0.23));
    let slope_thresh = clamp(surface_weather.occlusion_depth_and_time.w, 0.30, 0.96);
    // Open upper pine boughs (high sky_vis & upward normal) catch realistic heavy snow caps,
    // while shadowed undersides and deep interior boughs keep dark evergreen contrast.
    let crown_elev = smoothstep(-0.85, 0.65, rel_y);
    let bough_catch =
      smoothstep(
        slope_thresh - 0.52,
        slope_thresh + 0.06,
        world_normal.y * 0.64 + sky_vis * 0.54 + crown_elev * 0.14 + (n_snow - 0.5) * 0.20
      ) * smoothstep(0.18, 0.68, sky_vis);
    let trunk_catch = smoothstep(
      slope_thresh - 0.04,
      min(slope_thresh + 0.18, 0.98),
      world_normal.y + (n_snow - 0.5) * 0.14
    );
    let snow_cov = snow_level * 1.48 - (1.0 - n_snow) * 0.34;
    let snow_mask =
      smoothstep(0.08, 0.34, snow_cov) *
      select(trunk_catch, bough_catch, is_foliage) *
      smoothstep(0.0, 0.06, snow_level);

    if (snow_mask > 0.005) {
      let snow_albedo = mix(
        vec3f(0.80, 0.90, 1.00),
        vec3f(0.95, 0.985, 1.00),
        clamp(0.30 + 0.48 * n_snow + 0.20 * sky_vis, 0.0, 1.0)
      );
      out.albedo = mix(out.albedo, snow_albedo, snow_mask);
      out.roughness = mix(out.roughness, 0.78 - 0.08 * n_snow, snow_mask);
      out.spec_f0 = mix(out.spec_f0, vec3f(0.038, 0.040, 0.045), snow_mask);
      out.ao = mix(out.ao, 1.0, snow_mask * 0.72);
      out.trans_weight = out.trans_weight * (1.0 - snow_mask * 0.85);
      out.snow_mask = snow_mask;
    }
  }
  return out;
}
`;
}
