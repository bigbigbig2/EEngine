/**
 * Layer-2 Unified Light Sampling, Visibility & Participating Medium Primitives (Stage 2 / S2).
 *
 * Consumes S1's `world_lights` + S2's `SurfaceInteraction` + `SpatialQueryPrimitives`
 * to expose ONE algorithm-agnostic direct light sampling contract and ONE single
 * participating-medium segment evaluation kernel (eliminating 5 duplicated aerial/fog
 * paths and establishing bidirectional media <-> transport coupling).
 */

import { FULL_SURFACE_INTERACTION_WGSL } from "./SurfaceInteraction.js";

/**
 * Shared WGSL: unified Light Sampling (Directional/Sun, Point, Spot, RectArea) +
 * direct OpenPBR evaluation + unified three-state participating medium segment transport.
 */
export const LIGHT_AND_MEDIUM_PRIMITIVES_WGSL = /* wgsl */ `
${FULL_SURFACE_INTERACTION_WGSL}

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

// Sample any unified WorldLightRecord at si.world_pos using 2D uniform sample u in [0,1)^2.
// Supports Directional, Point, Spot, and RectAreaLight with physical inverse-square / solid-angle weights.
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
    let ratio = dist / range;
    let ratio2 = ratio * ratio;
    let smooth_win = clamp(1.0 - ratio2 * ratio2, 0.0, 1.0);
    var atten = (smooth_win * smooth_win) / max(dist2, 1e-4);

    if (ltype == WORLD_LIGHT_TYPE_SPOT) {
      let spot_dir = normalize(light.dir_or_axis_u_aux.xyz);
      let cos_theta = dot(-wi, spot_dir);
      let cos_outer = light.radiance_aux.w;
      let cos_inner = max(light.dir_or_axis_u_aux.w, cos_outer + 1e-4);
      let cone = clamp((cos_theta - cos_outer) / (cos_inner - cos_outer), 0.0, 1.0);
      atten = atten * (cone * cone);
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

// Combine a LightSample + spectral visibility with the single OpenPBR 1.1 direct BSDF.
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

// ── Single Unified Participating Medium Segment Kernel (replaces 5 duplicated paths) ──

struct MediumSegmentParams {
  extinction_rgb_density: vec4f, // xyz = base sigma_t (1/m), w = global density multiplier
  albedo_rgb_g: vec4f,           // xyz = single-scattering albedo, w = Henyey-Greenstein g
  height_base_falloff_max: vec4f,// x = base height (m), y = height falloff (1/m), z = max_dist (m), w = enabled
  sun_dir_intensity: vec4f,      // xyz = toward sun, w = sun illuminance scale
  sun_color_ambient: vec4f,      // xyz = sun color, w = ambient sky scatter weight
  ambient_radiance_pad: vec4f,   // xyz = world ambient/GI radiance feeding medium multi-scatter
}

struct MediumTransportResult {
  transmittance: vec3f,
  status: u32,
  inscatter: vec3f,
  optical_depth_avg: f32,
}

fn medium_hg_phase(cos_theta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cos_theta, 1e-4);
  return (1.0 - g2) / (4.0 * PI_F * denom * sqrt(denom));
}

// Single closed-form exponential-height participating medium transport kernel.
// Returns three-state MediumTransportResult usable identically by primary opaque surfaces,
// transparent layers, and world light transport rays (eliminating media-blind GI & reflections).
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

  let seg_len = eff_end - t_min;
  let falloff = max(p.height_base_falloff_max.y, 0.0);
  let h0 = (origin.y + dir.y * t_min) - p.height_base_falloff_max.x;
  let base_sigma = max(p.extinction_rgb_density.rgb * p.extinction_rgb_density.w, vec3f(0.0));

  var optical_depth = base_sigma * seg_len;
  if (falloff > 1e-5) {
    let exp_h0 = exp(-clamp(falloff * h0, -40.0, 40.0));
    let k = falloff * dir.y * seg_len;
    let height_integral = select(
      exp_h0 * seg_len * (1.0 - 0.5 * k),
      exp_h0 * (1.0 - exp(-clamp(k, -40.0, 40.0))) / (falloff * dir.y),
      abs(k) > 1e-3
    );
    optical_depth = base_sigma * max(height_integral, 0.0);
  }

  let trans = exp(-optical_depth);
  let cos_theta = dot(dir, normalize(p.sun_dir_intensity.xyz));
  let phase = medium_hg_phase(cos_theta, clamp(p.albedo_rgb_g.w, -0.95, 0.95));
  let sun_in = p.sun_color_ambient.rgb * (p.sun_dir_intensity.w * phase * clamp(cloud_sun_visibility, 0.0, 1.0));
  let amb_in = p.ambient_radiance_pad.rgb * (p.sun_color_ambient.w * 0.25 * INV_PI_F);
  let inscatter = max(p.albedo_rgb_g.rgb, vec3f(0.0)) * (sun_in + amb_in) * (vec3f(1.0) - trans);
  let avg_tau = (optical_depth.r + optical_depth.g + optical_depth.b) * 0.33333334;
  let status = select(TRANSPORT_STATUS_RESOLVED, TRANSPORT_STATUS_TRANSPARENT, avg_tau > 1e-5);
  return MediumTransportResult(trans, status, inscatter, avg_tau);
}
`;
