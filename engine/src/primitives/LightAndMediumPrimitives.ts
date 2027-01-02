/**
 * Layer-2 Unified Light Attenuation, Light Sampling & Participating Medium Primitives (Stage 2 / S2).
 *
 * Single source of truth directly imported and executed by production shaders:
 *   - `light_attenuation.ts` / `LightDatabase.ts` / `native_local_lighting.ts` -> `LIGHT_ATTENUATION_PRIMITIVES_WGSL`
 *   - `atmosphere/height_fog.ts` / `opaque_deferred_lighting.ts` / `EnvironmentResolvePass.ts` / `native_transparency.ts`
 *     -> `MEDIUM_PHASE_PRIMITIVES_WGSL` + `MEDIUM_INTEGRAL_PRIMITIVES_WGSL`
 *   - Standalone / Layer-2 compute consumers -> `LIGHT_AND_MEDIUM_PRIMITIVES_WGSL`
 */

import { FULL_SURFACE_INTERACTION_WGSL } from "./SurfaceInteraction.js";

/**
 * Canonical smooth distance attenuation & cone falloff primitives shared by
 * production `LightDatabase` / `light_attenuation.ts` and `sample_world_light`.
 */
export const LIGHT_ATTENUATION_PRIMITIVES_WGSL = /* wgsl */ `
fn light_quadratic_smooth_factor(sample_distance_squared: f32, smooth_m2: f32) -> f32 {
  if (smooth_m2 <= 0.0) {
    return 1.0;
  }
  return sample_distance_squared / (sample_distance_squared + smooth_m2);
}

fn light_finite_sphere_surface_window(
  center_distance: f32,
  radius: f32,
  cutoff: f32
) -> f32 {
  if (cutoff <= 0.0 || cutoff >= 1.0e18) {
    return 1.0;
  }
  let surface_distance = max(0.0, center_distance - max(radius, 0.0));
  let ratio = surface_distance / cutoff;
  let ratio2 = ratio * ratio;
  let w = max(0.0, 1.0 - ratio2 * ratio2);
  return w * w;
}

fn light_sample_distance_window(
  sample_distance_sq: f32,
  cutoff: f32
) -> f32 {
  if (cutoff <= 0.0 || cutoff >= 1.0e18) {
    return 1.0;
  }
  let ratio2 = sample_distance_sq / (cutoff * cutoff);
  let w = max(0.0, 1.0 - ratio2 * ratio2);
  return w * w;
}

fn light_spot_cone_attenuation(cos_theta: f32, cos_outer: f32, cos_inner: f32) -> f32 {
  let eff_inner = max(cos_inner, cos_outer + 1.0e-4);
  let cone = clamp((cos_theta - cos_outer) / (eff_inner - cos_outer), 0.0, 1.0);
  return cone * cone;
}
`;

/**
 * Canonical Henyey-Greenstein scattering phase function (disjoint from integral helpers
 * so clouds/fog/medium shaders never duplicate symbols).
 */
export const MEDIUM_PHASE_PRIMITIVES_WGSL = /* wgsl */ `
const MEDIUM_INV_4PI: f32 = 0.07957747154594767;

fn medium_hg_phase(cos_theta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cos_theta, 1.0e-5);
  let inv_s = inverseSqrt(denom);
  return MEDIUM_INV_4PI * (1.0 - g2) * (inv_s * inv_s * inv_s);
}
`;

/**
 * Canonical participating-medium optical-depth integration, max-opacity clamping, and
 * front-over-back radiative segment composition shared by `height_fog.ts`,
 * `opaque_deferred_lighting.ts`, `EnvironmentResolvePass.ts`, and `native_transparency.ts`.
 */
export const MEDIUM_INTEGRAL_PRIMITIVES_WGSL = /* wgsl */ `
struct MediumSegmentComposeResult {
  inscattering: vec3f,
  transmittance: vec3f,
}

// Exact closed-form integral of exp(-falloff * max(y0 + t * dy - base_h, 0)) over t in [t0, t1].
// Clamps altitude below base_h to density = 1.0 and uses 2nd-order Taylor expansion near horizontal rays.
fn medium_exponential_layer_integral(
  y0: f32,
  dy: f32,
  t0: f32,
  t1: f32,
  base_h: f32,
  falloff: f32
) -> f32 {
  let seg_len = max(t1 - t0, 0.0);
  if (seg_len <= 1.0e-5) {
    return 0.0;
  }
  if (falloff <= 1.0e-6) {
    return seg_len;
  }
  let h0 = y0 + dy * t0 - base_h;
  let h1 = y0 + dy * t1 - base_h;
  if (h0 <= 0.0 && h1 <= 0.0) {
    return seg_len;
  }

  var a = t0;
  var b = t1;
  var clamped_part = 0.0;
  if (h0 < 0.0 && h1 > 0.0) {
    let t_cross = (base_h - y0) / max(dy, 1.0e-6);
    clamped_part = clamp(t_cross - t0, 0.0, seg_len);
    a = clamp(t_cross, t0, t1);
  } else if (h0 > 0.0 && h1 < 0.0) {
    let t_cross = (base_h - y0) / min(dy, -1.0e-6);
    clamped_part = clamp(t1 - t_cross, 0.0, seg_len);
    b = clamp(t_cross, t0, t1);
  }

  let exp_len = max(b - a, 0.0);
  if (exp_len <= 1.0e-5) {
    return clamped_part;
  }
  let ha = max(y0 + dy * a - base_h, 0.0);
  let k = falloff * dy;
  let base_exp = exp(-min(falloff * ha, 80.0));
  var exp_part = 0.0;
  if (abs(k * exp_len) < 1.0e-3) {
    let x = k * exp_len;
    exp_part = base_exp * exp_len * (1.0 - 0.5 * x + (x * x) / 6.0);
  } else {
    let decay = exp(-clamp(k * exp_len, -80.0, 80.0));
    exp_part = base_exp * (1.0 - decay) / k;
  }
  return clamped_part + max(exp_part, 0.0);
}

// Energy-preserving max-opacity clamp preserving the physical inscattering-to-opacity chromaticity ratio.
fn medium_apply_max_opacity(
  inscattering: vec3f,
  transmittance: vec3f,
  max_opacity: f32
) -> MediumSegmentComposeResult {
  let max_op = clamp(max_opacity, 0.0, 1.0);
  let safe_t = clamp(transmittance, vec3f(0.0), vec3f(1.0));
  if (max_op >= 0.9999) {
    return MediumSegmentComposeResult(max(inscattering, vec3f(0.0)), safe_t);
  }
  let raw_op = clamp(vec3f(1.0) - safe_t, vec3f(0.0), vec3f(1.0));
  let clamped_op = min(raw_op, vec3f(max_op));
  let scale = select(vec3f(1.0), clamped_op / max(raw_op, vec3f(1.0e-6)), raw_op > vec3f(1.0e-6));
  return MediumSegmentComposeResult(
    max(inscattering * scale, vec3f(0.0)),
    clamp(vec3f(1.0) - clamped_op, vec3f(0.0), vec3f(1.0))
  );
}

// Exact associative radiative segment composition: L_AC = L_AB + T_AB * L_BC, T_AC = T_AB * T_BC.
fn compose_medium_segments(
  near_inscatter: vec3f,
  near_trans: vec3f,
  far_inscatter: vec3f,
  far_trans: vec3f
) -> MediumSegmentComposeResult {
  return MediumSegmentComposeResult(
    max(near_inscatter + near_trans * far_inscatter, vec3f(0.0)),
    clamp(near_trans * far_trans, vec3f(0.0), vec3f(1.0))
  );
}
`;

/**
 * Complete Layer-2 Light Sampling + Direct OpenPBR Evaluation + Three-State Participating Medium
 * Segment Kernel built directly on top of the canonical production primitives above.
 */
export const LIGHT_AND_MEDIUM_PRIMITIVES_WGSL = /* wgsl */ `
${FULL_SURFACE_INTERACTION_WGSL}
${LIGHT_ATTENUATION_PRIMITIVES_WGSL}
${MEDIUM_PHASE_PRIMITIVES_WGSL}
${MEDIUM_INTEGRAL_PRIMITIVES_WGSL}

struct LightSample {
  wi: vec3f,
  distance: f32,
  radiance: vec3f,
  pdf: f32,
  casts_shadow: u32,
  shadow_tile: u32,
  valid: u32,
  pad0: u32,
}

fn sample_world_light(si: SurfaceInteraction, light: WorldLightRecord, u: vec2f) -> LightSample {
  var s: LightSample;
  s.wi = vec3f(0.0, 1.0, 0.0);
  s.distance = 0.0;
  s.radiance = vec3f(0.0);
  s.pdf = 0.0;
  s.casts_shadow = select(0u, 1u, (light.type_flags_shadow.y & WORLD_LIGHT_FLAG_CASTS_SHADOW) != 0u);
  s.shadow_tile = light.type_flags_shadow.z;
  s.valid = 0u;
  s.pad0 = 0u;

  if ((light.type_flags_shadow.y & WORLD_LIGHT_FLAG_ENABLED) == 0u) {
    return s;
  }

  let ltype = light.type_flags_shadow.x;
  let base_rad = max(light.radiance_aux.rgb, vec3f(0.0));

  if (ltype == WORLD_LIGHT_TYPE_DIRECTIONAL) {
    s.wi = normalize(-light.dir_or_axis_u_aux.xyz);
    s.distance = 1e6;
    s.radiance = base_rad;
    s.pdf = 1.0;
    s.valid = select(0u, 1u, dot(si.shading_normal, s.wi) > 0.0);
    return s;
  }

  if (ltype == WORLD_LIGHT_TYPE_POINT || ltype == WORLD_LIGHT_TYPE_SPOT) {
    let to_light = light.pos_or_dir_range.xyz - si.world_pos;
    let dist2 = dot(to_light, to_light);
    let range = max(light.pos_or_dir_range.w, 1e-3);
    if (dist2 < 1e-8 || dist2 > range * range) {
      return s;
    }
    let dist = sqrt(dist2);
    let wi = to_light / dist;
    let window = light_sample_distance_window(dist2, range);
    var atten = window / max(dist2, 1e-4);

    if (ltype == WORLD_LIGHT_TYPE_SPOT) {
      let spot_dir = normalize(light.dir_or_axis_u_aux.xyz);
      atten = atten * light_spot_cone_attenuation(dot(-wi, spot_dir), light.radiance_aux.w, light.dir_or_axis_u_aux.w);
    }

    s.wi = wi;
    s.distance = dist;
    s.radiance = base_rad * atten;
    s.pdf = 1.0;
    s.valid = select(0u, 1u, atten > 1e-7 && dot(si.shading_normal, wi) > 0.0);
    return s;
  }

  if (ltype == WORLD_LIGHT_TYPE_RECT_AREA) {
    let half_w = max(light.dir_or_axis_u_aux.w, 1e-4);
    let half_h = max(light.axis_v_half_height.w, 1e-4);
    let axis_u = light.dir_or_axis_u_aux.xyz;
    let axis_v = light.axis_v_half_height.xyz;
    let su = (u.x * 2.0 - 1.0) * half_w;
    let sv = (u.y * 2.0 - 1.0) * half_h;
    let sample_pos = light.pos_or_dir_range.xyz + axis_u * su + axis_v * sv;
    let to_light = sample_pos - si.world_pos;
    let dist2 = dot(to_light, to_light);
    if (dist2 < 1e-8) {
      return s;
    }
    let dist = sqrt(dist2);
    let wi = to_light / dist;
    let area_normal = normalize(cross(axis_u, axis_v));
    let cos_light = dot(area_normal, -wi);
    let two_sided = (light.type_flags_shadow.y & 4u) != 0u;
    let eff_cos = select(cos_light, abs(cos_light), two_sided);
    if (eff_cos <= 1e-5) {
      return s;
    }
    let area = 4.0 * half_w * half_h;
    let pdf_solid_angle = dist2 / max(area * eff_cos, 1e-6);
    s.wi = wi;
    s.distance = dist;
    s.radiance = base_rad;
    s.pdf = pdf_solid_angle;
    s.valid = select(0u, 1u, dot(si.shading_normal, wi) > 0.0);
    return s;
  }

  return s;
}

fn evaluate_direct_light(
  si: SurfaceInteraction,
  wo: vec3f,
  sample: LightSample,
  visibility_rgb: vec3f
) -> OpenPbrEvalResult {
  if (sample.valid == 0u || sample.pdf <= 1e-8) {
    return OpenPbrEvalResult(vec3f(0.0), vec3f(0.0), vec3f(0.0));
  }
  let bsdf = evaluate_openpbr_bsdf(si, wo, sample.wi);
  let weight = (sample.radiance * visibility_rgb) / sample.pdf;
  let d = bsdf.diffuse * weight;
  let sp = bsdf.specular * weight;
  return OpenPbrEvalResult(d, sp, d + sp);
}

struct MediumSegmentParams {
  extinction_rgb_density: vec4f,
  albedo_rgb_g: vec4f,
  height_base_falloff_max: vec4f,
  sun_dir_intensity: vec4f,
  sun_color_ambient: vec4f,
  ambient_radiance_pad: vec4f,
}

struct MediumTransportResult {
  transmittance: vec3f,
  status: u32,
  inscatter: vec3f,
  optical_depth_avg: f32,
}

fn evaluate_medium_segment(
  p: MediumSegmentParams,
  origin: vec3f,
  dir: vec3f,
  t_min: f32,
  t_max: f32,
  cloud_sun_visibility: f32
) -> MediumTransportResult {
  if (p.height_base_falloff_max.w < 0.5 || t_max <= t_min) {
    return MediumTransportResult(vec3f(1.0), TRANSPORT_STATUS_RESOLVED, vec3f(0.0), 0.0);
  }
  let max_dist = max(p.height_base_falloff_max.z, 0.0);
  let eff_end = select(t_max, min(t_max, max_dist), max_dist > 0.0);
  if (eff_end <= t_min) {
    return MediumTransportResult(vec3f(1.0), TRANSPORT_STATUS_RESOLVED, vec3f(0.0), 0.0);
  }

  let base_sigma = max(p.extinction_rgb_density.rgb * p.extinction_rgb_density.w, vec3f(0.0));
  let path_len = medium_exponential_layer_integral(
    origin.y,
    dir.y,
    t_min,
    eff_end,
    p.height_base_falloff_max.x,
    max(p.height_base_falloff_max.y, 0.0)
  );
  let optical_depth = base_sigma * path_len;
  let trans = exp(-min(optical_depth, vec3f(60.0)));
  let cos_theta = dot(dir, normalize(p.sun_dir_intensity.xyz));
  let phase = medium_hg_phase(cos_theta, clamp(p.albedo_rgb_g.w, -0.95, 0.95));
  let sun_in = p.sun_color_ambient.rgb * (p.sun_dir_intensity.w * phase * clamp(cloud_sun_visibility, 0.0, 1.0));
  let amb_in = p.ambient_radiance_pad.rgb * (p.sun_color_ambient.w * 0.25 * OPENPBR_INV_PI);
  let inscatter = max(p.albedo_rgb_g.rgb, vec3f(0.0)) * (sun_in + amb_in) * (vec3f(1.0) - trans);
  let avg_tau = (optical_depth.r + optical_depth.g + optical_depth.b) * 0.33333334;
  let status = select(TRANSPORT_STATUS_RESOLVED, TRANSPORT_STATUS_TRANSPARENT, avg_tau > 1e-5);
  return MediumTransportResult(trans, status, inscatter, avg_tau);
}
`;
