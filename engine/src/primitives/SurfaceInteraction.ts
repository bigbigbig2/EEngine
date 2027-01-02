/**
 * Layer-2 Unified SurfaceInteraction & Single Energy-Conserving OpenPBR 1.1 Evaluation (Stage 2 / S2).
 *
 * Reconstructs geometric normal, shading normal, tangent frame, UV, and explicit
 * OpenPBR 1.1 material parameters identically from EITHER a primary VisBuffer hit
 * OR a spatial ray intersection using S1's Core-8 World ABI (zero F0 heuristics,
 * zero duplicate BRDF loops, and 16-bit oct16 normal precision for `rg16unorm`).
 */

import { CORE8_WORLD_ABI_WGSL } from "../world/Core8WorldAbi.js";

/**
 * Shared WGSL module: `SurfaceInteraction` reconstruction + oct16 normal coding
 * (standard 2-channel `rg16unorm`, < 0.01 deg error) + energy-conserving OpenPBR 1.1 BSDF.
 */
export const SURFACE_INTERACTION_WGSL = /* wgsl */ `
const PI_F: f32 = 3.14159265359;
const INV_PI_F: f32 = 0.31830988618;

struct SurfaceInteraction {
  world_pos: vec3f,
  opacity: f32,
  geo_normal: vec3f,
  metallic: f32,
  shading_normal: vec3f,
  roughness: f32,
  tangent: vec3f,
  ior: f32,
  uv0: vec2f,
  uv1: vec2f,
  base_color: vec3f,
  specular_weight: f32,
  specular_color: vec3f,
  coat_weight: f32,
  coat_tint: vec3f,
  coat_roughness: f32,
  coat_ior: f32,
  transmission_weight: f32,
  transmission_depth: f32,
  subsurface_weight: f32,
  transmission_color: vec3f,
  thin_film_weight: f32,
  sheen_color: vec3f,
  sheen_weight: f32,
  emissive: vec3f,
  sheen_roughness: f32,
  material_flags: u32,
  instance_id: u32,
  tri_id: u32,
  front_facing: u32,
}

fn oct16_sign_not_zero(v: vec2f) -> vec2f {
  return select(vec2f(-1.0), vec2f(1.0), v >= vec2f(0.0));
}

// Encode unit world normal into [0, 1]^2 suitable for standard 2-channel rg16unorm (< 0.01 deg error).
fn encode_oct16_normal(n_in: vec3f) -> vec2f {
  let n = normalize(n_in);
  let inv_l1 = 1.0 / max(abs(n.x) + abs(n.y) + abs(n.z), 1e-6);
  var p = n.xy * inv_l1;
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * oct16_sign_not_zero(p);
  }
  return p * 0.5 + vec2f(0.5);
}

// Decode [0, 1]^2 rg16unorm octahedral normal back to unit world vector.
fn decode_oct16_normal(enc: vec2f) -> vec3f {
  let f = enc * 2.0 - vec2f(1.0);
  var n = vec3f(f.x, f.y, 1.0 - abs(f.x) - abs(f.y));
  if (n.z < 0.0) {
    let t = max(-n.z, 0.0);
    n.x = n.x + select(t, -t, n.x >= 0.0);
    n.y = n.y + select(t, -t, n.y >= 0.0);
  }
  return normalize(n);
}

fn build_orthonormal_tangent(n: vec3f) -> vec3f {
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(n.y) < 0.99);
  return normalize(cross(up, n));
}

// Reconstruct a complete SurfaceInteraction consistently from triangle vertex data + barycentrics,
// shared by both VisBuffer primary surface resolution and ray-hit shading.
fn reconstruct_surface_interaction(
  world_pos: vec3f,
  geo_normal_in: vec3f,
  shading_normal_in: vec3f,
  uv0: vec2f,
  uv1: vec2f,
  view_dir: vec3f,
  mat: WorldMaterialRecord,
  instance_id: u32,
  tri_id: u32
) -> SurfaceInteraction {
  let flags = world_material_flags(mat);
  let double_sided = (flags & WORLD_MATERIAL_FLAG_DOUBLE_SIDED) != 0u;
  var gn = normalize(geo_normal_in);
  var sn = normalize(shading_normal_in);
  var front = 1u;
  if (dot(gn, view_dir) < 0.0) {
    front = 0u;
    if (double_sided) {
      gn = -gn;
      sn = -sn;
    }
  }
  // Ensure shading normal remains in the same hemisphere as geometric normal to prevent dark rings.
  if (dot(sn, gn) < 0.0) {
    sn = normalize(sn - gn * (dot(sn, gn) - 1e-4));
  }
  let tangent = build_orthonormal_tangent(sn);

  var si: SurfaceInteraction;
  si.world_pos = world_pos;
  si.opacity = mat.base_color_opacity.w;
  si.geo_normal = gn;
  si.metallic = clamp(mat.metal_rough_ior_spec.x, 0.0, 1.0);
  si.shading_normal = sn;
  si.roughness = clamp(mat.metal_rough_ior_spec.y, 0.002, 1.0);
  si.tangent = tangent;
  si.ior = max(mat.metal_rough_ior_spec.z, 1.0);
  si.uv0 = uv0;
  si.uv1 = uv1;
  si.base_color = max(mat.base_color_opacity.rgb, vec3f(0.0));
  si.specular_weight = clamp(mat.metal_rough_ior_spec.w, 0.0, 1.0);
  si.specular_color = max(mat.spec_color_cutoff.rgb, vec3f(0.0));
  si.coat_weight = clamp(mat.coat_tint_weight.w, 0.0, 1.0);
  si.coat_tint = max(mat.coat_tint_weight.rgb, vec3f(0.0));
  si.coat_roughness = clamp(mat.coat_rough_ior_trans.x, 0.002, 1.0);
  si.coat_ior = max(mat.coat_rough_ior_trans.y, 1.0);
  si.transmission_weight = clamp(mat.coat_rough_ior_trans.z, 0.0, 1.0);
  si.transmission_depth = max(mat.coat_rough_ior_trans.w, 0.0);
  si.transmission_color = max(mat.trans_color_sss_weight.rgb, vec3f(0.0));
  si.subsurface_weight = clamp(mat.trans_color_sss_weight.w, 0.0, 1.0);
  si.thin_film_weight = world_material_thin_film_weight(mat);
  si.sheen_color = max(mat.sheen_color_weight.rgb, vec3f(0.0));
  si.sheen_weight = clamp(mat.sheen_color_weight.w, 0.0, 1.0);
  si.sheen_roughness = max(world_material_sheen_roughness(mat), 0.05);
  si.emissive = max(mat.emissive_packed.rgb, vec3f(0.0));
  si.material_flags = flags;
  si.instance_id = instance_id;
  si.tri_id = tri_id;
  si.front_facing = front;
  return si;
}

/** Explicit dielectric F0 derived directly from IOR + specular_weight (never reversed from F0!). */
fn openpbr_dielectric_f0(ior: f32, spec_weight: f32, spec_color: vec3f) -> vec3f {
  let r = (ior - 1.0) / max(ior + 1.0, 1e-4);
  let f0_scalar = clamp(r * r * spec_weight, 0.0, 1.0);
  return min(spec_color * f0_scalar, vec3f(1.0));
}

fn openpbr_fresnel_schlick(f0: vec3f, f90: vec3f, cos_theta: f32) -> vec3f {
  let x = clamp(1.0 - cos_theta, 0.0, 1.0);
  let x2 = x * x;
  return f0 + (f90 - f0) * (x2 * x2 * x);
}

fn openpbr_d_ggx(ndoth: f32, alpha: f32) -> f32 {
  let a2 = alpha * alpha;
  let d = ndoth * ndoth * (a2 - 1.0) + 1.0;
  return a2 / max(PI_F * d * d, 1e-7);
}

fn openpbr_v_smith_ggx(ndotv: f32, ndotl: f32, alpha: f32) -> f32 {
  let a2 = alpha * alpha;
  let ggx_v = ndotl * sqrt(ndotv * ndotv * (1.0 - a2) + a2);
  let ggx_l = ndotv * sqrt(ndotl * ndotl * (1.0 - a2) + a2);
  return 0.5 / max(ggx_v + ggx_l, 1e-6);
}

/** Analytic GGX directional albedo fit for energy-conserving Kulla-Conty multiscatter compensation. */
fn openpbr_ggx_directional_albedo(ndotv: f32, roughness: f32) -> f32 {
  let r = clamp(roughness, 0.002, 1.0);
  let mu = clamp(ndotv, 0.0, 1.0);
  let c0 = 1.0 - 0.145 * r - 0.255 * r * r;
  let c1 = (0.18 + 0.42 * r) * pow(1.0 - mu, 3.2);
  return clamp(c0 - c1, 0.05, 0.999);
}

struct OpenPbrEvalResult {
  diffuse: vec3f,
  specular: vec3f,
  total: vec3f,
}

/**
 * Single canonical energy-conserving OpenPBR 1.1 direct BSDF evaluation (f_r * max(N.L, 0)).
 * Eliminates all 5 duplicate BRDF implementations and all F0-based metallic heuristics.
 */
fn evaluate_openpbr_bsdf(si: SurfaceInteraction, wo: vec3f, wi: vec3f) -> OpenPbrEvalResult {
  let n = si.shading_normal;
  let ndotl = dot(n, wi);
  let ndotv = max(dot(n, wo), 1e-4);
  if (ndotl <= 0.0) {
    return OpenPbrEvalResult(vec3f(0.0), vec3f(0.0), vec3f(0.0));
  }
  let h_raw = wo + wi;
  let h_len = length(h_raw);
  if (h_len < 1e-6) {
    return OpenPbrEvalResult(vec3f(0.0), vec3f(0.0), vec3f(0.0));
  }
  let h = h_raw / h_len;
  let ndoth = max(dot(n, h), 0.0);
  let vdoth = max(dot(wo, h), 0.0);

  let alpha = max(si.roughness * si.roughness, 0.0004);
  let f0_dielectric = openpbr_dielectric_f0(si.ior, si.specular_weight, si.specular_color);
  let f0 = mix(f0_dielectric, si.base_color, si.metallic);
  let f90 = mix(vec3f(si.specular_weight), vec3f(1.0), si.metallic);
  let F = openpbr_fresnel_schlick(f0, f90, vdoth);
  let D = openpbr_d_ggx(ndoth, alpha);
  let V = openpbr_v_smith_ggx(ndotv, ndotl, alpha);

  // Kulla-Conty multiscatter energy compensation so rough metals & dielectrics conserve energy.
  let e_v = openpbr_ggx_directional_albedo(ndotv, si.roughness);
  let e_l = openpbr_ggx_directional_albedo(ndotl, si.roughness);
  let ms_factor = vec3f(1.0) + f0 * ((1.0 - e_v) / max(e_v, 0.05));
  var spec = (D * V) * F * ms_factor * ndotl;

  // Diffuse substrate strictly attenuated by (1 - metallic) * (1 - transmission) * (1 - Fresnel).
  let kd = (vec3f(1.0) - F) * (1.0 - si.metallic) * (1.0 - si.transmission_weight);
  var diff = kd * si.base_color * (INV_PI_F * ndotl) * clamp(0.5 * (e_v + e_l) + (1.0 - e_v), 0.0, 1.0);

  // Optional sheen microfiber overlay.
  if (si.sheen_weight > 1e-4) {
    let inv_sr = 1.0 / max(si.sheen_roughness, 0.05);
    let sin2h = max(1.0 - ndoth * ndoth, 0.0);
    let d_sheen = (2.0 + inv_sr) * pow(sin2h, 0.5 * inv_sr) * (0.5 * INV_PI_F);
    let sheen_term = si.sheen_color * (si.sheen_weight * d_sheen * 0.25 * ndotl);
    let sheen_atten = clamp(1.0 - si.sheen_weight * 0.35 * max(max(si.sheen_color.r, si.sheen_color.g), si.sheen_color.b), 0.0, 1.0);
    diff = diff * sheen_atten + sheen_term;
    spec = spec * sheen_atten;
  }

  // Optional clearcoat dielectric top layer with substrate Fresnel attenuation.
  if (si.coat_weight > 1e-4) {
    let coat_alpha = max(si.coat_roughness * si.coat_roughness, 0.0004);
    let coat_r = (si.coat_ior - 1.0) / max(si.coat_ior + 1.0, 1e-4);
    let coat_f0 = vec3f(coat_r * coat_r);
    let Fc = openpbr_fresnel_schlick(coat_f0, vec3f(1.0), vdoth) * si.coat_weight;
    let Dc = openpbr_d_ggx(ndoth, coat_alpha);
    let Vc = openpbr_v_smith_ggx(ndotv, ndotl, coat_alpha);
    let coat_spec = (Dc * Vc) * Fc * ndotl;
    let substrate_trans = mix(vec3f(1.0), si.coat_tint, si.coat_weight) * (vec3f(1.0) - Fc);
    diff = diff * substrate_trans;
    spec = spec * substrate_trans + coat_spec;
  }

  return OpenPbrEvalResult(diff, spec, diff + spec);
}

/** Multi-fidelity projection helper: diffuse reflectance seen by low-frequency transport caches. */
fn project_diffuse_albedo(si: SurfaceInteraction) -> vec3f {
  return si.base_color * (1.0 - si.metallic) * (1.0 - si.transmission_weight);
}

/** Multi-fidelity projection helper: Beer-Lambert spectral transmittance through a dielectric segment. */
fn evaluate_transmission_attenuation(si: SurfaceInteraction, segment_meters: f32) -> vec3f {
  if (si.transmission_depth <= 1e-4) {
    return clamp(si.transmission_color, vec3f(0.0), vec3f(1.0));
  }
  let safe_col = clamp(si.transmission_color, vec3f(1e-4), vec3f(1.0));
  let sigma = -log(safe_col) / si.transmission_depth;
  return exp(-sigma * max(segment_meters, 0.0));
}

/**
 * Reconstruct a full SurfaceInteraction from real VG Meshlet attributes + decoded VT / resident
 * texture samples (base_color_rgba, tangent-space normal_ts, metallic, roughness, emissive),
 * so primary VisBuffer shading and CWBVH-8 ray-hit shading evaluate the exact same OpenPBR 1.1 closure.
 */
fn reconstruct_surface_interaction_from_vt_sample(
  world_pos: vec3f,
  geo_normal_in: vec3f,
  interp_normal_in: vec3f,
  tangent_in: vec4f,
  uv0: vec2f,
  uv1: vec2f,
  view_dir: vec3f,
  vt_base_color_alpha: vec4f,
  vt_normal_ts: vec3f,
  vt_metallic: f32,
  vt_roughness: f32,
  vt_emissive: vec3f,
  mat: WorldMaterialRecord,
  instance_id: u32,
  tri_id: u32
) -> SurfaceInteraction {
  let base_n = normalize(interp_normal_in);
  let t_ortho = tangent_in.xyz - base_n * dot(tangent_in.xyz, base_n);
  let t_len = length(t_ortho);
  let t_vec = select(build_orthonormal_tangent(base_n), t_ortho / t_len, t_len > 1e-5);
  let b_vec = cross(base_n, t_vec) * select(1.0, -1.0, tangent_in.w < 0.0);
  let n_ts = normalize(vt_normal_ts);
  let world_sn = normalize(t_vec * n_ts.x + b_vec * n_ts.y + base_n * n_ts.z);

  var modulated = mat;
  modulated.base_color_opacity = vec4f(
    mat.base_color_opacity.rgb * max(vt_base_color_alpha.rgb, vec3f(0.0)),
    clamp(mat.base_color_opacity.w * vt_base_color_alpha.a, 0.0, 1.0)
  );
  modulated.metal_rough_ior_spec.x = clamp(vt_metallic, 0.0, 1.0);
  modulated.metal_rough_ior_spec.y = clamp(vt_roughness, 0.002, 1.0);
  modulated.emissive_packed = vec4f(max(vt_emissive, vec3f(0.0)), mat.emissive_packed.w);

  return reconstruct_surface_interaction(
    world_pos,
    geo_normal_in,
    world_sn,
    uv0,
    uv1,
    view_dir,
    modulated,
    instance_id,
    tri_id
  );
}
`;

export const FULL_SURFACE_INTERACTION_WGSL = `${CORE8_WORLD_ABI_WGSL}\n${SURFACE_INTERACTION_WGSL}`;
