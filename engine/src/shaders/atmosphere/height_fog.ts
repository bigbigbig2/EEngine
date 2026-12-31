import {FOG_INCIDENT_READ_WGSL} from "./fog_incident.js";
/**
 * Unified three-segment fog optical math:
 * - Jendersie & d'Eon (SIGGRAPH 2023) HG-Draine physical Mie phase function
 * - WickedEngine fogHF.hlsli (MIT, rev accaa68f) height fog startDistance / maxOpacity / directional solar inscatter
 * - Closed-form analytic dual-layer exponential height fog (primary + valley/ground layer)
 * - Exponential Froxel depth slicing & hardware 3D trilinear lookup
 * - Exact Anchor A3 zero double-counting across full FOV corners (froxel_far / cos_view)
 *
 * All optical integration stays in linear Rec.709 physical luminance space;
 * Rec.2020 & pre-exposure conversion happens once at the Resolve / OIT consumer boundary (Anchor A4).
 */

export const FOG_UNIFORM_BYTES = 320;

export const FOG_FLAG_ENABLED = 1 << 0;
export const FOG_FLAG_FROXEL_ENABLED = 1 << 1;
export const FOG_FLAG_SOLAR_LIGHTING = 1 << 2;
export const FOG_FLAG_LOCAL_LIGHTING = 1 << 3;
export const FOG_FLAG_SHADOWS = 1 << 4;
export const FOG_FLAG_HISTORY_VALID = 1 << 5;
export const FOG_FLAG_CLOUDS_BSM = 1 << 6;
export const FOG_FLAG_SPATIAL_FILTER = 1 << 7;
export const FOG_FLAG_REVERT_GI_OFF = 1 << 8;
export const FOG_FLAG_REVERT_W4_CLOUD_FLOOR = 1 << 9;
export const FOG_FLAG_OFFAXIS_ISOTROPIC=1<<10;

export const HG_DRAINE_PHASE_WGSL = /* wgsl */ `
const FOG_PI: f32 = 3.141592653589793;
const FOG_INV_2PI: f32 = 0.15915494309189535;
const FOG_INV_4PI: f32 = 0.07957747154594767;

fn fog_hg_phase(g: f32, cos_theta: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cos_theta, 1e-5);
  let inv_s = inverseSqrt(denom);
  return FOG_INV_4PI * (1.0 - g2) * (inv_s * inv_s * inv_s);
}

// Jendersie & d'Eon (SIGGRAPH 2023): Draine phase function.
fn fog_draine_phase(g: f32, alpha: f32, cos_theta: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cos_theta, 1e-5);
  let inv_s = inverseSqrt(denom);
  let num = (1.0 - g2) * (1.0 + alpha * cos_theta * cos_theta);
  let norm = 1.0 + alpha * (1.0 + 2.0 * g2) / 3.0;
  return FOG_INV_4PI * num * (inv_s * inv_s * inv_s) / max(norm, 1e-5);
}

// Jendersie & d'Eon (SIGGRAPH 2023) HG-Draine physical Mie blend for fog/cloud droplets.
// For strong forward anisotropy (g > 0.2), blends HG + Draine using droplet-fit parameters;
// smoothly reduces to exact Henyey-Greenstein for low/isotropic/backscattering g <= 0.2.
fn fog_hg_draine_phase(cos_theta: f32, g: f32) -> f32 {
  let clamped_g = clamp(g, -0.98, 0.98);
  let blend_regime = smoothstep(0.2, 0.55, clamped_g);
  if (blend_regime <= 0.0) {
    return fog_hg_phase(clamped_g, cos_theta);
  }
  // Map anisotropy g in [0.55, 0.92] -> droplet diameter d in [5, 30] microns (Jendersie 2023 Eq. 7-10).
  let d = clamp(5.0 + ((clamped_g - 0.55) / 0.37) * 25.0, 5.0, 50.0);
  let g_hg = exp(-0.0990567 / max(d - 1.67154, 0.5));
  let g_d = exp(-2.20679 / (d + 3.91029) - 0.428934);
  let alpha = exp(3.62489 - 8.29288 / (d + 5.52825));
  let w_d = exp(-0.599085 / (d - 0.641583) - 0.665888);
  let mie = mix(fog_hg_phase(g_hg, cos_theta), fog_draine_phase(g_d, alpha, cos_theta), w_d);
  return mix(fog_hg_phase(clamped_g, cos_theta), mie, blend_regime);
}
`;

export const FOG_CORE_TYPES_WGSL = /* wgsl */ `
struct FogParameters {
  inv_view_proj: mat4x4f,
  prev_view_proj: mat4x4f,
  // xyz: camera world position, w: froxel_near_m (default 0.5)
  camera_world_and_near: vec4f,
  // xyz: froxel grid dims (e.g. 160, 90, 64), w: froxel_far_m (default 300.0)
  grid_dims_and_far: vec4f,
  // rgb: primary height-fog scattering (1/m), w: anisotropy g
  primary_scattering_g: vec4f,
  // rgb: primary height-fog extinction (1/m), w: primary height_falloff (1/m)
  primary_extinction_falloff: vec4f,
  // x: primary base_height (m), y: max_distance (m), z: second base_height (m), w: second height_falloff (1/m)
  height_range_and_flags: vec4f,
  // x: second layer density multiplier (scales primary scattering/extinction), y: noise_strength, z: noise_scale, w: temporal_blend
  second_layer_and_noise: vec4f,
  // x: flags bitmask, y: local volume count, z: frame index, w: local light count
  control_and_counts: vec4u,
  // rgb: W6 lightning_flash radiance slot (0 when inactive), w: sky_contribution
  lightning_flash_and_sky: vec4f,
  // xyz: unit camera forward world direction, w: start_distance (m)
  camera_forward_and_start: vec4f,
  // rgb: directional solar inscatter tint, w: max_opacity in [0, 1]
  inscatter_color_and_max_opacity: vec4f,
  // x: directional solar cone exponent (0 = pure atmospheric HG), y: spatial_filter_strength [0, 1],
  // z: emissive_color.r, w: emissive_color.g (linear Rec.709 custom fog ambient/emissive floor)
  inscatter_exp_and_filter: vec4f,
  // xyz: previous-frame camera world position (for view-ray parallax anti-comet-tail guard), w: emissive_color.b
  prev_camera_world_and_pad: vec4f,
};

struct FogOpticalResult {
  inscattering: vec3f,
  transmittance: vec3f,
};

const FOG_FLAG_ENABLED_BIT: u32 = 1u;
const FOG_FLAG_FROXEL_BIT: u32 = 2u;
const FOG_FLAG_SOLAR_BIT: u32 = 4u;
const FOG_FLAG_LOCAL_LIGHTS_BIT: u32 = 8u;
const FOG_FLAG_SHADOWS_BIT: u32 = 16u;
const FOG_FLAG_HISTORY_VALID_BIT: u32 = 32u;
const FOG_FLAG_CLOUDS_BSM_BIT: u32 = 64u;
const FOG_FLAG_SPATIAL_FILTER_BIT: u32 = 128u;
const FOG_FLAG_REVERT_GI_OFF_BIT: u32 = 256u;
const FOG_FLAG_REVERT_W4_CLOUD_FLOOR_BIT: u32 = 512u;
const FOG_FLAG_OFFAXIS_ISOTROPIC_BIT:u32=1024u;

fn fog_is_enabled(fog: FogParameters) -> bool {
  return (fog.control_and_counts.x & FOG_FLAG_ENABLED_BIT) != 0u;
}

fn fog_is_froxel_enabled(fog: FogParameters) -> bool {
  return (fog.control_and_counts.x & FOG_FLAG_FROXEL_BIT) != 0u;
}

fn fog_emissive_color(fog: FogParameters) -> vec3f {
  return max(
    vec3f(
      fog.inscatter_exp_and_filter.z,
      fog.inscatter_exp_and_filter.w,
      fog.prev_camera_world_and_pad.w
    ),
    vec3f(0.0)
  );
}

// Compute exact Euclidean ray distance where Froxel linear view-Z ends (froxel_far / cos_view).
// Eliminates screen-corner double-counting against Analytic Height Fog and AerialPerspective (Anchor A3).
fn fog_froxel_far_ray_distance(dir_world: vec3f, fog: FogParameters) -> f32 {
  let cos_view = max(dot(dir_world, fog.camera_forward_and_start.xyz), 0.1);
  return fog.grid_dims_and_far.w / cos_view;
}

// Godot 4 volumetric_fog_process.glsl NaN/Inf/negative sanitization for rgba16float volumes.
fn fog_sanitize_vec4(v: vec4f) -> vec4f {
  let ok_r = v.r >= 0.0 && v.r <= 65504.0;
  let ok_g = v.g >= 0.0 && v.g <= 65504.0;
  let ok_b = v.b >= 0.0 && v.b <= 65504.0;
  let ok_a = v.a >= 0.0 && v.a <= 65504.0;
  return vec4f(
    select(0.0, v.r, ok_r),
    select(0.0, v.g, ok_g),
    select(0.0, v.b, ok_b),
    select(0.0, v.a, ok_a)
  );
}

// Exponential depth distribution matching Hillaire 2015 / Wronski 2014:
// z(s) = near * (far / near)^s, s in [0, 1].
fn fog_froxel_slice_to_depth(slice_norm: f32, near_m: f32, far_m: f32) -> f32 {
  let n = max(near_m, 0.05);
  let f = max(far_m, n + 1.0);
  return n * pow(f / n, clamp(slice_norm, 0.0, 1.0));
}

fn fog_froxel_depth_to_slice(linear_depth: f32, near_m: f32, far_m: f32) -> f32 {
  let n = max(near_m, 0.05);
  let f = max(far_m, n + 1.0);
  let d = clamp(linear_depth, n, f);
  return log(d / n) / log(f / n);
}

// Exact closed-form integral of exp(-falloff * max(y0 + t * dy - base_h, 0)) over t in [t0, t1].
// Uses Taylor expansion when |dy * falloff| < 1e-4 to avoid 0/0 singularities on horizontal rays.
fn fog_exponential_layer_integral(
  y0: f32,
  dy: f32,
  t0: f32,
  t1: f32,
  base_h: f32,
  falloff: f32
) -> f32 {
  let seg_len = max(t1 - t0, 0.0);
  if (seg_len <= 1e-5) {
    return 0.0;
  }
  if (falloff <= 1e-6) {
    return seg_len;
  }
  // Split at y = base_h so altitudes below base_h clamp cleanly to density = 1.0 (not > 1.0!).
  let h0 = y0 + dy * t0 - base_h;
  let h1 = y0 + dy * t1 - base_h;
  if (h0 <= 0.0 && h1 <= 0.0) {
    return seg_len;
  }

  var a = t0;
  var b = t1;
  var clamped_part = 0.0;
  if (h0 < 0.0 && h1 > 0.0) {
    let t_cross = (base_h - y0) / max(dy, 1e-6);
    clamped_part = clamp(t_cross - t0, 0.0, seg_len);
    a = clamp(t_cross, t0, t1);
  } else if (h0 > 0.0 && h1 < 0.0) {
    let t_cross = (base_h - y0) / min(dy, -1e-6);
    clamped_part = clamp(t1 - t_cross, 0.0, seg_len);
    b = clamp(t_cross, t0, t1);
  }

  let exp_len = max(b - a, 0.0);
  if (exp_len <= 1e-5) {
    return clamped_part;
  }
  let ha = max(y0 + dy * a - base_h, 0.0);
  let k = falloff * dy;
  let base_exp = exp(-min(falloff * ha, 80.0));
  var exp_part = 0.0;
  if (abs(k * exp_len) < 1e-3) {
    // Second-order Taylor expansion around k * exp_len = 0.
    let x = k * exp_len;
    exp_part = base_exp * exp_len * (1.0 - 0.5 * x + (x * x) / 6.0);
  } else {
    let decay = exp(-clamp(k * exp_len, -80.0, 80.0));
    exp_part = base_exp * (1.0 - decay) / k;
  }
  return clamped_part + max(exp_part, 0.0);
}

// Closed-form O(1) solar self-extinction through the dual-layer height fog along the sun ray:
// prevents thick low-visibility fog (e.g. 0.4 km soup fog) from focusing unattenuated sunlight
// into an artificial sharp hotspot while preserving crisp morning/dusk mist shafts.
fn fog_sun_self_transmittance(sample_y: f32, sun_y: f32, fog: FogParameters) -> f32 {
  let sigma_t = dot(fog.primary_extinction_falloff.rgb, vec3f(0.33333334));
  if (sigma_t <= 1e-8) {
    return 1.0;
  }
  let dy = max(sun_y, 0.035);
  let base_h1 = fog.height_range_and_flags.x;
  let falloff1 = fog.primary_extinction_falloff.w;
  let base_h2 = fog.height_range_and_flags.z;
  let falloff2 = fog.height_range_and_flags.w;
  let density2 = fog.second_layer_and_noise.x;
  let p1 = fog_exponential_layer_integral(sample_y, dy, 0.0, 12000.0, base_h1, falloff1);
  var p2 = 0.0;
  if (density2 > 1e-6) {
    p2 = density2 * fog_exponential_layer_integral(sample_y, dy, 0.0, 12000.0, base_h2, falloff2);
  }
  return exp(-min(sigma_t * (p1 + p2), 20.0));
}
`;

export const FOG_SOLAR_PHASE_WGSL=/* wgsl */ `
fn fog_solar_phase(cos_theta: f32, g: f32, inscatter_exp: f32, is_far_analytic: bool) -> f32 {
  let atm_g = clamp(g, -0.92, 0.85);
  let base_phase = select(
    fog_hg_phase(atm_g, cos_theta),
    mix(fog_hg_phase(min(atm_g, 0.35), cos_theta), fog_hg_phase(atm_g, cos_theta), 0.35),
    is_far_analytic
  );
  if (inscatter_exp <= 1e-4) {
    return base_phase;
  }
  let cone_phase = ((inscatter_exp + 1.0) / (2.0 * FOG_PI)) * pow(max(cos_theta, 0.0), inscatter_exp);
  return mix(base_phase, cone_phase, 0.65);
}

`;

export const FOG_TYPES_AND_SAMPLING_WGSL = /* wgsl */ `
${HG_DRAINE_PHASE_WGSL}
${FOG_CORE_TYPES_WGSL}

// Energy-conserving atmospheric fog solar phase function combining smooth Henyey-Greenstein Mie
// (bandwidth-safe for 160x90 Froxel grids — avoids 14-micron cloud-droplet g=0.992 diffraction spikes)
// with optional WickedEngine/UE5 directional solar cone exponent (integrates to 1 over the sphere).
${FOG_SOLAR_PHASE_WGSL}

// Applies UE5/WickedEngine maxOpacity clamp once on the composed fog optical result while
// preserving the physical inscattering-to-opacity color ratio.
fn fog_apply_max_opacity(res: FogOpticalResult, fog: FogParameters) -> FogOpticalResult {
  let max_op = clamp(fog.inscatter_color_and_max_opacity.w, 0.0, 1.0);
  if (max_op >= 0.9999) {
    return res;
  }
  let raw_op = clamp(vec3f(1.0) - res.transmittance, vec3f(0.0), vec3f(1.0));
  let clamped_op = min(raw_op, vec3f(max_op));
  let scale = select(vec3f(1.0), clamped_op / max(raw_op, vec3f(1e-6)), raw_op > vec3f(1e-6));
  return FogOpticalResult(
    max(res.inscattering * scale, vec3f(0.0)),
    clamp(vec3f(1.0) - clamped_op, vec3f(0.0), vec3f(1.0))
  );
}

// Internal analytic dual-layer exponential height fog over [max(t_start, startDistance), t_end]
// with optional cloud BSM solar visibility modulation and directional SkyView horizon radiance
// (pass horizon_sky_radiance.x < 0.0 to use pure isotropic SkyIrradiance only).
fn fog_eval_analytic_height_raw(
  origin_world: vec3f,
  dir_world: vec3f,
  t_start: f32,
  t_end: f32,
  sun_cloud_vis: f32,
  horizon_sky_radiance: vec3f,
  fog: FogParameters,
  env: PhysicalEnvironmentParameters,
  trans_lut: texture_2d<f32>,
  sky_irr_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> FogOpticalResult {
  let eff_start = max(t_start, max(fog.camera_forward_and_start.w, 0.0));
  if (!fog_is_enabled(fog) || t_end <= eff_start + 1e-4) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  let sigma_s = fog.primary_scattering_g.rgb;
  let sigma_t = fog.primary_extinction_falloff.rgb;
  if (all(sigma_t <= vec3f(1e-8))) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }

  let base_h1 = fog.height_range_and_flags.x;
  let falloff1 = fog.primary_extinction_falloff.w;
  let base_h2 = fog.height_range_and_flags.z;
  let falloff2 = fog.height_range_and_flags.w;
  let density2 = fog.second_layer_and_noise.x;

  let path_primary = fog_exponential_layer_integral(
    origin_world.y,
    dir_world.y,
    eff_start,
    t_end,
    base_h1,
    falloff1
  );
  var path_secondary = 0.0;
  if (density2 > 1e-6) {
    path_secondary = density2 * fog_exponential_layer_integral(
      origin_world.y,
      dir_world.y,
      eff_start,
      t_end,
      base_h2,
      falloff2
    );
  }
  let total_path = path_primary + path_secondary;
  if (total_path <= 1e-6) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }

  let optical_depth = sigma_t * total_path;
  let transmittance = exp(-min(optical_depth, vec3f(60.0)));
  let albedo = sigma_s / max(sigma_t, vec3f(1e-7));

  // Evaluate representative mid-segment lighting using Hillaire Transmittance + SkyIrradiance.
  let t_mid = mix(eff_start, min(t_end, eff_start + 2000.0), 0.35);
  let sample_world = origin_world + dir_world * t_mid;
  let sun_dir = normalize(env.sun_direction_world);

  let sky_weight = fog.lightning_flash_and_sky.w;
  let ms_enable = select(0.0, smoothstep(0.05, 0.25, sky_weight), horizon_sky_radiance.x >= 0.0);
  var sun_self_t = 1.0;
  if (ms_enable > 0.0) {
    sun_self_t = fog_sun_self_transmittance(sample_world.y, sun_dir.y, fog);
  }
  let thick_fog = 1.0 - sun_self_t;

  var direct_light = vec3f(0.0);
  var ground_bounce = vec3f(0.0);
  if ((fog.control_and_counts.x & FOG_FLAG_SOLAR_BIT) != 0u && env.solar_disabled == 0u && sun_cloud_vis > 1e-5) {
    // Strictly evaluate solar direct irradiance along sun_dir (never moonlight along an underground sun!).
    let sun_irr = atmosphere_sun_direct_irradiance(sample_world, env, trans_lut, lut_sampler);
    if (any(sun_irr > vec3f(1e-7))) {
      let cos_theta = dot(dir_world, sun_dir);
      var eff_g = fog.primary_scattering_g.w;
      var eff_exp = fog.inscatter_exp_and_filter.x;
      var self_atten = 1.0;
      if (ms_enable > 0.0) {
        eff_g = mix(0.24, eff_g, sun_self_t);
        eff_exp = eff_exp * sun_self_t;
        self_atten = mix(0.22, 1.0, sun_self_t);
      }
      let phase = fog_solar_phase(cos_theta, eff_g, eff_exp, true);
      let inscatter_tint = fog.inscatter_color_and_max_opacity.rgb;
      let direct_1 = sun_irr * inscatter_tint * (phase * sun_cloud_vis * self_atten);
      // Energy-conserving 2-octave multiple scattering in dense fog (matches Froxel InjectAndScatter):
      // returns self-scattered sunlight as a luminous isotropic mist glow so 0.4 km soup fog stays bright.
      var direct_ms = vec3f(0.0);
      if (ms_enable > 0.0 && thick_fog > 1e-4) {
        let ms_shadow = mix(0.55, 1.0, sun_cloud_vis);
        let ms_phase = mix(FOG_INV_4PI, fog_hg_phase(0.28, cos_theta), 0.35);
        let ms_energy = thick_fog * 0.58 * ms_enable;
        direct_ms = sun_irr * mix(vec3f(1.0), inscatter_tint, 0.45) * (ms_phase * ms_shadow * ms_energy);
      }
      direct_light = direct_1 + direct_ms;
      if (ms_enable > 0.0) {
        ground_bounce =
          sun_irr *
          env.ground_albedo *
          (max(sun_dir.y, 0.0) * FOG_INV_4PI * 0.55 * mix(0.45, 1.0, sun_cloud_vis) * ms_enable);
      }
    }
    // Separate physically aligned lunar fog scattering along moon_dir (cool neutral, never underground sun!).
    if (env.moon_intensity > 0.0) {
      let moon_irr = atmosphere_moon_direct_irradiance(sample_world, env, trans_lut, lut_sampler);
      if (any(moon_irr > vec3f(1e-7))) {
        let moon_dir = normalize(env.moon_direction_world);
        let moon_phase = fog_hg_phase(min(fog.primary_scattering_g.w, 0.45), dot(dir_world, moon_dir));
        direct_light += moon_irr * (moon_phase * sun_cloud_vis);
      }
    }
  }

  // Indirect hemisphere sky light via Hillaire SkyIrradiance LUT (64x16) fused with directional SkyView horizon.
  var ambient_light = vec3f(0.0);
  if (sky_weight > 0.0) {
    let planet = atmosphere_world_to_planet_radius(sample_world, env.world_to_unit, env.bottom_radius);
    let r = atmosphere_clamp_radius(length(planet), env.bottom_radius, env.top_radius);
    let up = planet / max(length(planet), 1e-6);
    let sun_cos = clamp(dot(up, sun_dir), -1.0, 1.0);
    let irr_uv = vec2f(
      atmosphere_unit_coord(sun_cos * 0.5 + 0.5, 64.0),
      atmosphere_unit_coord((r - env.bottom_radius) / max(env.top_radius - env.bottom_radius, 1.0), 16.0)
    );
    let sky_irr = textureSampleLevel(sky_irr_lut, lut_sampler, irr_uv, 0.0).rgb *
      ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
    // Exact upper-hemisphere isotropic sky in-scattering: E_sky / (2pi), smoothly fused with directional
    // SkyView horizon radiance to match Froxel InjectAndScatter at all visibilities (0.3-60 km).
    let sky_irr_amb = (sky_irr * FOG_INV_2PI + env.night_airglow) * env.sky_luminance_scale;
    if (horizon_sky_radiance.x >= 0.0 && ms_enable > 0.0) {
      let sky_h_amb = horizon_sky_radiance * (1.0 / 0.96);
      let h_mix = clamp(0.42 + 0.46 * thick_fog, 0.0, 0.88) * ms_enable;
      ambient_light = mix(sky_irr_amb, sky_h_amb, h_mix) * sky_weight;
    } else {
      ambient_light = sky_irr_amb * sky_weight;
    }
  }

  var in_light = direct_light + ambient_light + ground_bounce;

  // Far-distance directional SkyView horizon fusion (UE5 ExponentialHeightFog & WickedEngine fogHF):
  // preserves user fogColor (albedo tint) while melting distant ground/sky haze into the horizon glow.
  if (horizon_sky_radiance.x >= 0.0 && sky_weight > 0.0) {
    let far_opacity = clamp(1.0 - dot(transmittance, vec3f(0.33333334)), 0.0, 1.0);
    let dist_ramp = smoothstep(eff_start, eff_start + 1600.0, t_end);
    let optical_ramp = smoothstep(0.15, 0.78, far_opacity) * smoothstep(eff_start, eff_start + 450.0, t_end);
    let horizon_blend = max(dist_ramp, optical_ramp) * clamp(sky_weight, 0.0, 1.0);
    let target_horizon = horizon_sky_radiance * (1.0 / 0.96) + direct_light * 0.15;
    in_light = mix(in_light, target_horizon, horizon_blend);
  }

  // W6 lightning flash slot (0 when inactive).
  in_light += fog.lightning_flash_and_sky.rgb * FOG_INV_4PI;

  let emissive = fog_emissive_color(fog);
  let inscattering = (in_light * albedo + emissive) * (vec3f(1.0) - transmittance);
  return FogOpticalResult(max(inscattering, vec3f(0.0)), clamp(transmittance, vec3f(0.0), vec3f(1.0)));
}

// Analytic dual-layer exponential height fog over distance interval [t_start, t_end].
// Uses Hillaire Transmittance + SkyIrradiance for physically consistent solar & sky in-scattering.
fn fog_eval_analytic_height(
  origin_world: vec3f,
  dir_world: vec3f,
  t_start: f32,
  t_end: f32,
  fog: FogParameters,
  env: PhysicalEnvironmentParameters,
  trans_lut: texture_2d<f32>,
  sky_irr_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> FogOpticalResult {
  let raw = fog_eval_analytic_height_raw(
    origin_world,
    dir_world,
    t_start,
    t_end,
    1.0,
    vec3f(-1.0),
    fog,
    env,
    trans_lut,
    sky_irr_lut,
    lut_sampler
  );
  return fog_apply_max_opacity(raw, fog);
}

fn fog_sample_froxel(
  screen_uv: vec2f,
  linear_depth: f32,
  fog: FogParameters,
  integrated_tex: texture_3d<f32>,
  fog_sampler: sampler
) -> FogOpticalResult {
  if (!fog_is_froxel_enabled(fog)) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  let near_m = fog.camera_world_and_near.w;
  let far_m = fog.grid_dims_and_far.w;
  if (linear_depth <= near_m * 0.5) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  let slice_norm = fog_froxel_depth_to_slice(linear_depth, near_m, far_m);
  let dims = fog.grid_dims_and_far.xyz;
  // Texel k stores the cumulative integral up to slice boundary (k + 1) / N and sits at center (k + 0.5) / N.
  let uvw = vec3f(
    clamp(screen_uv.x, 0.5 / dims.x, 1.0 - 0.5 / dims.x),
    clamp(screen_uv.y, 0.5 / dims.y, 1.0 - 0.5 / dims.y),
    clamp(slice_norm - 0.5 / dims.z, 0.5 / dims.z, 1.0 - 0.5 / dims.z)
  );
  let raw = textureSampleLevel(integrated_tex, fog_sampler, uvw, 0.0);
  // Smooth near-plane fade over [0, near_m] to prevent hard slice pop at z = near_m.
  let near_fade = smoothstep(0.0, near_m, linear_depth);
  let inscattering = max(raw.rgb, vec3f(0.0)) * near_fade;
  let t_scalar = mix(1.0, clamp(raw.a, 0.0, 1.0), near_fade);
  return FogOpticalResult(inscattering, vec3f(t_scalar));
}

// Unified three-segment fog composition with optional far cloud BSM shadow modulation
// and directional SkyView horizon radiance fusion (pass horizon_sky_radiance.x < 0.0 to disable).
fn fog_evaluate_unified_horizon_lit(
  screen_uv: vec2f,
  origin_world: vec3f,
  dir_world: vec3f,
  linear_depth: f32,
  ray_distance: f32,
  is_sky: bool,
  sun_cloud_vis: f32,
  horizon_sky_radiance: vec3f,
  fog: FogParameters,
  env: PhysicalEnvironmentParameters,
  integrated_tex: texture_3d<f32>,
  trans_lut: texture_2d<f32>,
  sky_irr_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> FogOpticalResult {
  if (!fog_is_enabled(fog)) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  let froxel_on = fog_is_froxel_enabled(fog);
  let froxel_far = fog.grid_dims_and_far.w;

  var near_opt = FogOpticalResult(vec3f(0.0), vec3f(1.0));
  if (froxel_on) {
    let query_depth = select(min(linear_depth, froxel_far), froxel_far, is_sky);
    near_opt = fog_sample_froxel(screen_uv, query_depth, fog, integrated_tex, lut_sampler);
  }

  return fog_compose_camera_segments(near_opt,origin_world,dir_world,ray_distance,is_sky,sun_cloud_vis,horizon_sky_radiance,fog,env,trans_lut,sky_irr_lut,lut_sampler);
}

fn fog_compose_camera_segments(near_opt:FogOpticalResult,origin_world:vec3f,dir_world:vec3f,
    ray_distance:f32,is_sky:bool,sun_cloud_vis:f32,horizon_sky_radiance:vec3f,
    fog:FogParameters,env:PhysicalEnvironmentParameters,trans_lut:texture_2d<f32>,
    sky_irr_lut:texture_2d<f32>,lut_sampler:sampler)->FogOpticalResult {
  let raw_max_dist=fog.height_range_and_flags.y;
  let max_dist=select(raw_max_dist,100000.0,raw_max_dist<=0.0);
  let froxel_on=fog_is_froxel_enabled(fog);
  // Far analytic height fog starts strictly at exact Euclidean ray distance where Froxel ends
  // (froxel_far / cos_view), guaranteeing zero gap and zero overlap even at 60-90 deg FOV corners.
  let far_start = select(0.0, fog_froxel_far_ray_distance(dir_world, fog), froxel_on);
  let sky_req = select(max_dist, min(ray_distance, max_dist), ray_distance > 0.0);
  let sky_limit = min(sky_req, 100000.0);
  let opaque_limit = select(min(ray_distance, max_dist), ray_distance, raw_max_dist <= 0.0);
  let far_end = select(opaque_limit, sky_limit, is_sky);
  var far_opt = FogOpticalResult(vec3f(0.0), vec3f(1.0));
  if (far_end > far_start + 1e-3) {
    far_opt = fog_eval_analytic_height_raw(
      origin_world,
      dir_world,
      far_start,
      far_end,
      sun_cloud_vis,
      horizon_sky_radiance,
      fog,
      env,
      trans_lut,
      sky_irr_lut,
      lut_sampler
    );
  }

  // Compose near (front) over far (back): L = L_near + T_near * L_far, T = T_near * T_far.
  let composed = FogOpticalResult(
    near_opt.inscattering + near_opt.transmittance * far_opt.inscattering,
    near_opt.transmittance * far_opt.transmittance
  );
  return fog_apply_max_opacity(composed, fog);
}

fn fog_evaluate_unified_lit(
  screen_uv: vec2f,
  origin_world: vec3f,
  dir_world: vec3f,
  linear_depth: f32,
  ray_distance: f32,
  is_sky: bool,
  sun_cloud_vis: f32,
  fog: FogParameters,
  env: PhysicalEnvironmentParameters,
  integrated_tex: texture_3d<f32>,
  trans_lut: texture_2d<f32>,
  sky_irr_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> FogOpticalResult {
  return fog_evaluate_unified_horizon_lit(
    screen_uv,
    origin_world,
    dir_world,
    linear_depth,
    ray_distance,
    is_sky,
    sun_cloud_vis,
    vec3f(-1.0),
    fog,
    env,
    integrated_tex,
    trans_lut,
    sky_irr_lut,
    lut_sampler
  );
}

fn fog_evaluate_unified(
  screen_uv: vec2f,
  origin_world: vec3f,
  dir_world: vec3f,
  linear_depth: f32,
  ray_distance: f32,
  is_sky: bool,
  fog: FogParameters,
  env: PhysicalEnvironmentParameters,
  integrated_tex: texture_3d<f32>,
  trans_lut: texture_2d<f32>,
  sky_irr_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> FogOpticalResult {
  return fog_evaluate_unified_lit(
    screen_uv,
    origin_world,
    dir_world,
    linear_depth,
    ray_distance,
    is_sky,
    1.0,
    fog,
    env,
    integrated_tex,
    trans_lut,
    sky_irr_lut,
    lut_sampler
  );
}

/**
 * Card I/M6 Off-Axis Media Segment \`(T_RH, S_RH)\` for secondary reflection / refraction rays \`R -> H\`.
 * NEVER fakes camera-prefix UV from hit point \`H\`; integrates world-space \`R -> H\` directly:
 * - For sub-steps whose world midpoint lies inside the active 3D Froxel scatter volume, samples the
 *   world-space \`(in_scattering, extinction)\` 3D volume directly along the off-axis segment.
 * - For sub-steps outside the frustum (or when Froxel is off), seamlessly evaluates closed-form
 *   dual-layer analytic height fog over the exact world interval \`[t0, t1]\`.
 * Strictly satisfies segment composition \`T_AC = T_AB * T_BC\`, \`S_AC = S_AB + T_AB * S_BC\` and
 * remains invariant under pure camera translation for fixed world points \`R, H\`.
 */
fn fog_evaluate_off_axis_segment(
  origin_r: vec3f,
  hit_h: vec3f,
  view_proj: mat4x4f,
  fog: FogParameters,
  env: PhysicalEnvironmentParameters,
  scatter_tex: texture_3d<f32>,
  trans_lut: texture_2d<f32>,
  sky_irr_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> FogOpticalResult {
  if (!fog_is_enabled(fog)) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  let delta = hit_h - origin_r;
  let dist = length(delta);
  if (dist <= 1e-4) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  let dir = delta / dist;
  let froxel_on = fog_is_froxel_enabled(fog);
  let near_m = max(fog.camera_world_and_near.w, 0.05);
  let far_m = max(fog.grid_dims_and_far.w, near_m + 1.0);
  let cam_pos = fog.camera_world_and_near.xyz;
  let cam_fwd = fog.camera_forward_and_start.xyz;
  // R1.05: Line 663 already returns early for dist <= 1e-4, so steps is identically 4u whenever
  // reached (bit-exact integration), while a runtime-dependent bound stops DXC from 4x-unrolling
  // Froxel + dual-layer analytic height fog at every caller (-1.5 s glass, -0.6 s HybridRefl).
  let steps = select(4u, 0u, dist <= 1e-4);
  let step_len = dist / f32(steps);
  var total_s = vec3f(0.0);
  var total_t = vec3f(1.0);
  for (var i = 0u; i < steps; i++) {
    let t0 = f32(i) * step_len;
    let t1 = t0 + step_len;
    let p_mid = origin_r + dir * (t0 + 0.5 * step_len);
    var seg_s = vec3f(0.0);
    var seg_t = vec3f(1.0);
    var used_froxel = false;
    if (froxel_on) {
      let clip = view_proj * vec4f(p_mid, 1.0);
      if (clip.w > 1e-4) {
        let ndc = clip.xy / clip.w;
        let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
        let lin_z = dot(p_mid - cam_pos, cam_fwd);
        if (all(uv >= vec2f(0.02)) && all(uv <= vec2f(0.98)) && lin_z >= near_m && lin_z <= far_m) {
          let w_slice = fog_froxel_depth_to_slice(lin_z, near_m, far_m);
          let sc_dims_f = vec3f(textureDimensions(scatter_tex));
          let sc_half = vec3f(0.5) / max(sc_dims_f, vec3f(1.0));
          let sc_uvw = clamp(vec3f(uv, w_slice), sc_half, vec3f(1.0) - sc_half);
          var sc = textureSampleLevel(scatter_tex, lut_sampler, sc_uvw, 0.0);
          if (sc.a < 0.0) {
            let sc_dims = vec3i(textureDimensions(scatter_tex));
            let sc_coord = clamp(vec3i(vec3f(uv, w_slice) * vec3f(sc_dims)), vec3i(0), sc_dims - vec3i(1));
            sc = textureLoad(scatter_tex, sc_coord, 0);
          }
          if (sc.a >= 0.0) {
            let j = max(sc.rgb, vec3f(0.0));
            let sigma_t = max(sc.a, 0.0);
            let tau = sigma_t * step_len;
            let tr = exp(-min(tau, 40.0));
            seg_t = vec3f(tr);
            // Exact sigma_t -> 0 limit: j * (1 - exp(-sigma_t * d)) / sigma_t -> j * d.
            let integ = select(step_len * (1.0 - 0.5 * tau), (1.0 - tr) / sigma_t, tau > 1e-4);
            seg_s = j * integ;
            used_froxel = true;
          }
        }
      }
    }
    if (!used_froxel) {
      let an = fog_eval_analytic_height_raw(
        origin_r,
        dir,
        t0,
        t1,
        1.0,
        vec3f(-1.0),
        fog,
        env,
        trans_lut,
        sky_irr_lut,
        lut_sampler
      );
      seg_s = an.inscattering;
      seg_t = an.transmittance;
    }
    total_s += total_t * seg_s;
    total_t *= seg_t;
  }
  return fog_apply_max_opacity(FogOpticalResult(total_s, total_t), fog);
}
`;

/** Actual chromatic camera transport; same near/far composition and sample
 * coordinates, distinct RGB cumulative transmittance texture. */
export const FOG_RGB_CAMERA_WGSL=/* wgsl */ `
fn fog_rgb_froxel_uvw(screen_uv:vec2f,linear_depth:f32,fog:FogParameters)->vec3f {
  let dims=fog.grid_dims_and_far.xyz;
  let slice_norm=fog_froxel_depth_to_slice(linear_depth,fog.camera_world_and_near.w,fog.grid_dims_and_far.w);
  return clamp(vec3f(screen_uv,slice_norm-0.5/dims.z),vec3f(0.5)/dims,vec3f(1.0)-vec3f(0.5)/dims);
}
fn fog_sample_froxel_rgb(screen_uv:vec2f,linear_depth:f32,fog:FogParameters,
    integrated_tex:texture_3d<f32>,integrated_trans_tex:texture_3d<f32>,fog_sampler:sampler)->FogOpticalResult {
  if !fog_is_froxel_enabled(fog)||linear_depth<=fog.camera_world_and_near.w*0.5 {
    return FogOpticalResult(vec3f(0.0),vec3f(1.0));
  }
  let uvw=fog_rgb_froxel_uvw(screen_uv,linear_depth,fog);
  let raw=textureSampleLevel(integrated_tex,fog_sampler,uvw,0.0);
  let actual_t=textureSampleLevel(integrated_trans_tex,fog_sampler,uvw,0.0).rgb;
  let fade=smoothstep(0.0,fog.camera_world_and_near.w,linear_depth);
  return FogOpticalResult(max(raw.rgb,vec3f(0.0))*fade,mix(vec3f(1.0),clamp(actual_t,vec3f(0.0),vec3f(1.0)),fade));
}
fn fog_evaluate_unified_horizon_lit_rgb(screen_uv:vec2f,origin_world:vec3f,dir_world:vec3f,
    linear_depth:f32,ray_distance:f32,is_sky:bool,sun_cloud_vis:f32,horizon_sky_radiance:vec3f,
    fog:FogParameters,env:PhysicalEnvironmentParameters,integrated_tex:texture_3d<f32>,integrated_trans_tex:texture_3d<f32>,
    trans_lut:texture_2d<f32>,sky_irr_lut:texture_2d<f32>,lut_sampler:sampler)->FogOpticalResult {
  if !fog_is_enabled(fog){return FogOpticalResult(vec3f(0.0),vec3f(1.0));}
  var near_opt=FogOpticalResult(vec3f(0.0),vec3f(1.0));
  if fog_is_froxel_enabled(fog){let far=fog.grid_dims_and_far.w;
    near_opt=fog_sample_froxel_rgb(screen_uv,select(min(linear_depth,far),far,is_sky),fog,integrated_tex,integrated_trans_tex,lut_sampler);}
  return fog_compose_camera_segments(near_opt,origin_world,dir_world,ray_distance,is_sky,sun_cloud_vis,horizon_sky_radiance,fog,env,trans_lut,sky_irr_lut,lut_sampler);
}
fn fog_evaluate_unified_lit_rgb(screen_uv:vec2f,origin_world:vec3f,dir_world:vec3f,
    linear_depth:f32,ray_distance:f32,is_sky:bool,sun_cloud_vis:f32,
    fog:FogParameters,env:PhysicalEnvironmentParameters,integrated_tex:texture_3d<f32>,integrated_trans_tex:texture_3d<f32>,
    trans_lut:texture_2d<f32>,sky_irr_lut:texture_2d<f32>,lut_sampler:sampler)->FogOpticalResult {
  return fog_evaluate_unified_horizon_lit_rgb(screen_uv,origin_world,dir_world,linear_depth,ray_distance,is_sky,sun_cloud_vis,vec3f(-1.0),fog,env,integrated_tex,integrated_trans_tex,trans_lut,sky_irr_lut,lut_sampler);
}
`;

/** Direction qualification for actual secondary world segments. Current
 * camera-conditioned scattering is never reused for another phase direction.
 * Isotropic froxel support is a sampled-field quadrature, not a full scene
 * radiative-transfer proof. Missing taps/segments remain explicit. */
export function fogOffAxisQualifiedWgsl(rgbExtinction=false,directionalIncident=false):string {return /* wgsl */ `
${directionalIncident?FOG_INCIDENT_READ_WGSL:""}
struct FogQualifiedSegment {optical:FogOpticalResult,valid:bool}
// Authored exponential density integrated to true infinity. A ray that
// does not rise into exponentially thinning medium has infinite path for any
// strictly positive layer. No arbitrary environment distance is introduced.
fn fog_primary_escape_layer(y:f32,dy:f32,base:f32,k:f32)->f32 {
  if !(dy>0.0&&k>0.0){return 1.0e30;}
  let below=max(base-y,0.0)/dy;
  return below+exp(-min(k*max(y-base,0.0),80.0))/(k*dy);
}
fn fog_evaluate_escape_qualified(origin:vec3f,dir:vec3f,fog:FogParameters,env:PhysicalEnvironmentParameters,
    trans_lut:texture_2d<f32>,sky_irr_lut:texture_2d<f32>,lut_sampler:sampler)->FogQualifiedSegment {
  let clear=FogOpticalResult(vec3f(0.0),vec3f(1.0));
  if !fog_is_enabled(fog){return FogQualifiedSegment(clear,true);}
  if fog.second_layer_and_noise.y>1e-4{return FogQualifiedSegment(clear,false);}
  let p1=fog_primary_escape_layer(origin.y,dir.y,fog.height_range_and_flags.x,fog.primary_extinction_falloff.w);
  var path=p1;
  if fog.second_layer_and_noise.x>1e-6 {path+=fog.second_layer_and_noise.x*fog_primary_escape_layer(origin.y,dir.y,fog.height_range_and_flags.z,fog.height_range_and_flags.w);}
  let tau=fog.primary_extinction_falloff.rgb*path;
  let t=exp(-min(tau,vec3f(60.0)));
  let known=FogOpticalResult(fog_emissive_color(fog)*(vec3f(1.0)-t),t);
  if fog.control_and_counts.y==0u&&all(fog.primary_scattering_g.rgb==vec3f(0.0)){return FogQualifiedSegment(known,true);}
  // Only the existing explicitly analytic unshadowed primary model can
  // evaluate an infinite scattering segment without actual world incident.
  if !fog_is_froxel_enabled(fog)&&fog.control_and_counts.y==0u&&
      (fog.control_and_counts.x&(FOG_FLAG_LOCAL_LIGHTS_BIT|FOG_FLAG_SHADOWS_BIT|FOG_FLAG_CLOUDS_BSM_BIT))==0u {
    var world_fog=fog;world_fog.camera_forward_and_start.w=0.0;
    return FogQualifiedSegment(fog_eval_analytic_height_raw(origin,dir,0.0,1.0e20,1.0,vec3f(-1.0),world_fog,env,trans_lut,sky_irr_lut,lut_sampler),true);
  }
  return FogQualifiedSegment(known,false);
}

struct FogOffAxisGridPoint {grid:vec3f,w:f32,valid:bool}
struct FogOffAxisField {j:vec3f,sigma:vec3f,valid:bool}
fn fog_offaxis_grid_point(p:vec3f,vp:mat4x4f,fog:FogParameters)->FogOffAxisGridPoint {
  let clip=vp*vec4f(p,1.0);let near=max(fog.camera_world_and_near.w,0.05);let far=max(fog.grid_dims_and_far.w,near+1.0);
  let z=dot(p-fog.camera_world_and_near.xyz,fog.camera_forward_and_start.xyz);
  if !(clip.w>1e-4&&z>=near&&z<=far){return FogOffAxisGridPoint(vec3f(0.0),0.0,false);}
  let uv=(clip.xy/clip.w)*vec2f(0.5,-0.5)+vec2f(0.5);
  let u=vec3f(uv,fog_froxel_depth_to_slice(z,near,far));
  return FogOffAxisGridPoint(u*fog.grid_dims_and_far.xyz,clip.w,all(u>=vec3f(0.0))&&all(u<=vec3f(1.0)));
}
fn fog_offaxis_field(grid:vec3f,direction:vec3f,${directionalIncident?"fog:FogParameters,env:PhysicalEnvironmentParameters,trans_lut:texture_2d<f32>,sky_view_lut:texture_2d<f32>,lut_sampler:sampler,":""}scatter_tex:texture_3d<f32>${rgbExtinction?",extinction_tex:texture_3d<f32>":""})->FogOffAxisField {
  let dims=vec3i(textureDimensions(scatter_tex));let p=clamp(grid-vec3f(0.5),vec3f(0.0),vec3f(dims-vec3i(1)));
  let base=vec3i(floor(p));let frac=fract(p);var j=vec3f(0.0);var sigma=vec3f(0.0);
  for(var i=0u;i<8u;i++){
    let c=vec3u(i&1u,(i>>1u)&1u,(i>>2u)&1u);let w=select(vec3f(1.0)-frac,frac,c!=vec3u(0u));let weight=w.x*w.y*w.z;
    if weight>0.0 {
      let xyz=clamp(base+vec3i(c),vec3i(0),dims-vec3i(1));let sc=textureLoad(scatter_tex,xyz,0);
${directionalIncident?`
      let ev=fog_inc_eval(vec3u(xyz),vec3u(dims),direction,fog,env,trans_lut,sky_view_lut,lut_sampler);
      if ev.a<=0.5{return FogOffAxisField(vec3f(0.0),vec3f(0.0),false);}
      let o=fog_incident[2]+fog_inc_cell_id(vec3u(xyz),vec3u(dims))*16u;
      sigma+=weight*fog_inc_read3(o+12u);j+=weight*ev.rgb;
      `:`
      // Includes negative-zero pending and camera-occluded sentinel.
      if (bitcast<u32>(sc.a)&0x80000000u)!=0u||!all(sc>=vec4f(0.0))||!all(sc<=vec4f(65504.0)){return FogOffAxisField(vec3f(0.0),vec3f(0.0),false);}
      ${rgbExtinction?`let ext=textureLoad(extinction_tex,xyz,0);if !(ext.a>0.5)||!all(ext.rgb>=vec3f(0.0))||!all(ext.rgb<=vec3f(65504.0)){return FogOffAxisField(vec3f(0.0),vec3f(0.0),false);}sigma+=weight*ext.rgb;`:"sigma+=weight*vec3f(sc.a);"}
      j+=weight*sc.rgb;
      `}
    }
  }
  return FogOffAxisField(j,sigma,true);
}
// Same authored finite source contract for the actual complete analytic
// medium profile and the primary-only part of the general off-axis field.
fn fog_evaluate_primary_finite_qualified(origin_r:vec3f,direction:vec3f,dist:f32,fog:FogParameters,env:PhysicalEnvironmentParameters,trans_lut:texture_2d<f32>,sky_irr_lut:texture_2d<f32>,lut_sampler:sampler)->FogQualifiedSegment {
  var known=FogOpticalResult(vec3f(0.0),vec3f(1.0));
  if !fog_is_enabled(fog)||!(dist>1e-4){return FogQualifiedSegment(known,true);}
  var path=fog_exponential_layer_integral(origin_r.y,direction.y,0.0,dist,fog.height_range_and_flags.x,fog.primary_extinction_falloff.w);
  if fog.second_layer_and_noise.x>1e-6 {path+=fog.second_layer_and_noise.x*fog_exponential_layer_integral(origin_r.y,direction.y,0.0,dist,fog.height_range_and_flags.z,fog.height_range_and_flags.w);}
  known.transmittance=exp(-min(fog.primary_extinction_falloff.rgb*path,vec3f(60.0)));
  known.inscattering=fog_emissive_color(fog)*(vec3f(1.0)-known.transmittance);
  if all(fog.primary_scattering_g.rgb==vec3f(0.0)){return FogQualifiedSegment(known,true);}
  if !fog_is_froxel_enabled(fog)&&(fog.control_and_counts.x&(FOG_FLAG_LOCAL_LIGHTS_BIT|FOG_FLAG_SHADOWS_BIT))==0u {
    var world_fog=fog;world_fog.camera_forward_and_start.w=0.0;
    return FogQualifiedSegment(fog_eval_analytic_height_raw(origin_r,direction,0.0,dist,1.0,vec3f(-1.0),world_fog,env,trans_lut,sky_irr_lut,lut_sampler),true);
  }
  return FogQualifiedSegment(known,false);
}
fn fog_evaluate_off_axis_qualified(origin_r:vec3f,hit_h:vec3f,view_proj:mat4x4f,
    fog:FogParameters,env:PhysicalEnvironmentParameters,scatter_tex:texture_3d<f32>${rgbExtinction?",extinction_tex:texture_3d<f32>":""},
    trans_lut:texture_2d<f32>,sky_irr_lut:texture_2d<f32>,${directionalIncident?"sky_view_lut:texture_2d<f32>,":""}lut_sampler:sampler)->FogQualifiedSegment {
  let clear=FogOpticalResult(vec3f(0.0),vec3f(1.0));
  if !fog_is_enabled(fog){return FogQualifiedSegment(clear,true);}
  let delta=hit_h-origin_r;let dist=length(delta);
  if !(dist>1e-4){return FogQualifiedSegment(clear,true);}
  let direction=delta/dist;
  let primaryOnly=fog.control_and_counts.y==0u&&fog.second_layer_and_noise.y<=1e-4;
  var known=clear;
  if primaryOnly {
    let q=fog_evaluate_primary_finite_qualified(origin_r,direction,dist,fog,env,trans_lut,sky_irr_lut,lut_sampler);
    if q.valid{return q;}known=q.optical;
  }
  if !fog_is_froxel_enabled(fog)||(!${directionalIncident}&&(fog.control_and_counts.x&FOG_FLAG_OFFAXIS_ISOTROPIC_BIT)==0u) {return FogQualifiedSegment(known,false);}
  let a=fog_offaxis_grid_point(origin_r,view_proj,fog);let b=fog_offaxis_grid_point(hit_h,view_proj,fog);
  if !a.valid||!b.valid{return FogQualifiedSegment(known,false);}
  let span=abs(b.grid-a.grid);let maxSpan=max(max(span.x,span.y),span.z);
  // Fractional-linear projection can accelerate toward the camera; endpoint
  // w ratio bounds the uniform-world step support. Never truncate at capacity.
  let required=ceil(max(4.0,2.0*maxSpan*max(a.w,b.w)/min(a.w,b.w)));
  if !(required<=64.0){return FogQualifiedSegment(known,false);}
  let steps=u32(required);let ds=dist/f32(steps);var s=vec3f(0.0);var t=vec3f(1.0);
  for(var i=0u;i<steps;i++){
    let q=fog_offaxis_grid_point(origin_r+direction*((f32(i)+0.5)*ds),view_proj,fog);
    if !q.valid{return FogQualifiedSegment(known,false);}
    let field=fog_offaxis_field(q.grid,direction,${directionalIncident?"fog,env,trans_lut,sky_view_lut,lut_sampler,":""}scatter_tex${rgbExtinction?",extinction_tex":""});
    if !field.valid{return FogQualifiedSegment(known,false);}
    let tr=exp(-min(field.sigma*ds,vec3f(60.0)));
    let integ=select(vec3f(ds),(vec3f(1.0)-tr)/max(field.sigma,vec3f(1e-20)),field.sigma>vec3f(1e-5));
    s+=t*field.j*integ;t*=tr;
  }
  return FogQualifiedSegment(FogOpticalResult(s,t),true);
}
`;}

export const FOG_ANALYTIC_HOISTED_WGSL = /* wgsl */ `
struct FogHoistedLighting {
  sun_irr: vec3f,
  moon_irr: vec3f,
  sky_amb: vec3f,
}

fn fog_hoist_workgroup_irradiance(
  origin_world: vec3f,
  fog: FogParameters,
  env: PhysicalEnvironmentParameters,
  trans_lut: texture_2d<f32>,
  sky_irr_lut: texture_2d<f32>,
  lut_sampler: sampler
) -> FogHoistedLighting {
  var s_irr = vec3f(0.0);
  var m_irr = vec3f(0.0);
  var sky_amb = vec3f(0.0);
  if (fog_is_enabled(fog)) {
    if ((fog.control_and_counts.x & FOG_FLAG_SOLAR_BIT) != 0u && env.solar_disabled == 0u) {
      s_irr = atmosphere_sun_direct_irradiance(origin_world, env, trans_lut, lut_sampler);
      if (env.moon_intensity > 0.0) {
        m_irr = atmosphere_moon_direct_irradiance(origin_world, env, trans_lut, lut_sampler);
      }
    }
    if (fog.lightning_flash_and_sky.w > 0.0) {
      let sun_dir = normalize(env.sun_direction_world);
      let planet = atmosphere_world_to_planet_radius(origin_world, env.world_to_unit, env.bottom_radius);
      let r = atmosphere_clamp_radius(length(planet), env.bottom_radius, env.top_radius);
      let up = planet / max(length(planet), 1e-6);
      let sun_cos = clamp(dot(up, sun_dir), -1.0, 1.0);
      let irr_uv = vec2f(
        atmosphere_unit_coord(sun_cos * 0.5 + 0.5, 64.0),
        atmosphere_unit_coord((r - env.bottom_radius) / max(env.top_radius - env.bottom_radius, 1.0), 16.0)
      );
      let sky_irr = textureSampleLevel(sky_irr_lut, lut_sampler, irr_uv, 0.0).rgb *
        ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
      sky_amb = (sky_irr * FOG_INV_2PI + env.night_airglow) * env.sky_luminance_scale;
    }
  }
  return FogHoistedLighting(s_irr, m_irr, sky_amb);
}

fn fog_eval_analytic_hoisted(
  origin_world: vec3f,
  dir_world: vec3f,
  eff_start: f32,
  t_end: f32,
  apply_max_op: bool,
  fog: FogParameters,
  env: PhysicalEnvironmentParameters,
  lit: FogHoistedLighting
) -> FogOpticalResult {
  if (!fog_is_enabled(fog) || t_end <= eff_start + 1e-4) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  let sigma_t = fog.primary_extinction_falloff.rgb;
  if (all(sigma_t <= vec3f(1e-8))) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  var total_path = fog_exponential_layer_integral(
    origin_world.y,
    dir_world.y,
    eff_start,
    t_end,
    fog.height_range_and_flags.x,
    fog.primary_extinction_falloff.w
  );
  let density2 = fog.second_layer_and_noise.x;
  if (density2 > 1e-6) {
    total_path += density2 * fog_exponential_layer_integral(
      origin_world.y,
      dir_world.y,
      eff_start,
      t_end,
      fog.height_range_and_flags.z,
      fog.height_range_and_flags.w
    );
  }
  if (total_path <= 1e-6) {
    return FogOpticalResult(vec3f(0.0), vec3f(1.0));
  }
  let trans = exp(-min(sigma_t * total_path, vec3f(60.0)));
  let albedo = fog.primary_scattering_g.rgb / max(sigma_t, vec3f(1e-7));
  var direct_light = vec3f(0.0);
  if (any(lit.sun_irr > vec3f(1e-7))) {
    let cos_theta = dot(dir_world, normalize(env.sun_direction_world));
    let phase = fog_solar_phase(cos_theta, fog.primary_scattering_g.w, fog.inscatter_exp_and_filter.x, true);
    direct_light = lit.sun_irr * fog.inscatter_color_and_max_opacity.rgb * phase;
  }
  if (any(lit.moon_irr > vec3f(1e-7))) {
    let moon_phase = fog_hg_phase(min(fog.primary_scattering_g.w, 0.45), dot(dir_world, normalize(env.moon_direction_world)));
    direct_light += lit.moon_irr * moon_phase;
  }
  let in_light = direct_light + lit.sky_amb * fog.lightning_flash_and_sky.w + fog.lightning_flash_and_sky.rgb * FOG_INV_4PI;
  let insc = max((in_light * albedo + fog_emissive_color(fog)) * (vec3f(1.0) - trans), vec3f(0.0));
  let raw = FogOpticalResult(insc, clamp(trans, vec3f(0.0), vec3f(1.0)));
  if (apply_max_op) {
    return fog_apply_max_opacity(raw, fog);
  }
  return raw;
}
`;

export interface OffAxisMediaSegmentResult {
  readonly transmittance: readonly [number, number, number];
  readonly inscattering: readonly [number, number, number];
}

/**
 * Pure CPU exact mirror of Card I/M6 off-axis media segment composition:
 * \`T_AC = T_AB * T_BC\`, \`S_AC = S_AB + T_AB * S_BC\`, uniform-segment \`S = j * (1 - T) / sigma_t\`
 * (with smooth \`j * d\` limit as \`sigma_t -> 0\`). Used by unit tests to prove segment identity
 * and camera-translation invariance.
 */
export function evaluateOffAxisMediaSegmentCpu(
  segments: readonly {
    readonly lengthM: number;
    readonly sigmaT: readonly [number, number, number];
    readonly inscatter: readonly [number, number, number];
  }[]
): OffAxisMediaSegmentResult {
  const totalT: [number, number, number] = [1, 1, 1];
  const totalS: [number, number, number] = [0, 0, 0];
  for (const seg of segments) {
    const d = Math.max(seg.lengthM, 0);
    for (let c = 0; c < 3; c++) {
      const st = Math.max(seg.sigmaT[c]!, 0);
      const j = Math.max(seg.inscatter[c]!, 0);
      const tau = st * d;
      const tr = Math.exp(-Math.min(tau, 40));
      const integ = tau > 1e-4 ? (1 - tr) / st : d * (1 - 0.5 * tau + (tau * tau) / 6);
      totalS[c]! += totalT[c]! * j * integ;
      totalT[c]! *= tr;
    }
  }
  return { transmittance: totalT, inscattering: totalS };
}
