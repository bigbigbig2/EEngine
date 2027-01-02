/**
 * Layer-2 Unified SurfaceInteraction, Canonical Oct16 Normal Codec & Single
 * Energy-Conserving OpenPBR 1.1 Evaluation (Stage 2 / S2).
 *
 * Single source of truth directly imported and executed by production shaders:
 *   - `deferred_surface_read.ts` -> `SURFACE_OCT16_CODEC_WGSL` (Pass 1 MRT, Pass 2A/2B, UnifiedTransport)
 *   - `lighting_brdf.ts` / `opaque_deferred_lighting.ts` / `native_surface.ts` / `native_transparency.ts`
 *     -> `OPENPBR_GGX_PRIMITIVES_WGSL` + `OPENPBR_CLOSURE_PRIMITIVES_WGSL`
 *   - `SpatialQueryPrimitives.ts` -> `OPENPBR_FRESNEL_PRIMITIVES_WGSL` (`F_Dielectric_Exact`)
 *
 * Zero duplicate BRDF/Fresnel/oct16 math across production shaders.
 */

import { CORE8_WORLD_ABI_WGSL } from "../world/Core8WorldAbi.js";

/**
 * Canonical octahedral unit-normal encoding/decoding (both signed `[-1, 1]^2` for `pack2x16snorm`
 * and unsigned `[0, 1]^2` for standard `rg16unorm`, plus 16-bit `oct8` for geometric normals).
 */
export const SURFACE_OCT16_CODEC_WGSL = /* wgsl */ `
fn oct16_sign_not_zero(v: vec2f) -> vec2f {
  return select(vec2f(-1.0), vec2f(1.0), v >= vec2f(0.0));
}

// Encode unit world normal into signed [-1, 1]^2 octahedral coordinates (< 0.01 deg @ 16-bit).
fn encode_oct16_snorm(n: vec3f) -> vec2f {
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-20);
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * oct16_sign_not_zero(p);
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

// Decode signed [-1, 1]^2 octahedral coordinates back to a unit world normal.
fn decode_oct16_snorm(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    n = vec3f((vec2f(1.0) - abs(n.yx)) * oct16_sign_not_zero(n.xy), n.z);
  }
  let len2 = dot(n, n);
  return select(vec3f(0.0, 0.0, 1.0), n * inverseSqrt(max(len2, 1.0e-20)), len2 > 1.0e-20);
}

// Encode unit world normal into [0, 1]^2 suitable for standard 2-channel rg16unorm (< 0.01 deg error).
fn encode_oct16_normal(n_in: vec3f) -> vec2f {
  return encode_oct16_snorm(normalize(n_in)) * 0.5 + vec2f(0.5);
}

// Decode [0, 1]^2 rg16unorm octahedral normal back to unit world vector.
fn decode_oct16_normal(enc: vec2f) -> vec3f {
  return decode_oct16_snorm(enc * 2.0 - vec2f(1.0));
}

// Signed 8-bit x 2 octahedral packing for geometry_normal & distinct coat normals (~0.4 deg step).
fn pack_oct8_normal(n: vec3f) -> u32 {
  let e = encode_oct16_snorm(n);
  let q = vec2u(vec2i(round(e * 127.0)) + vec2i(127));
  return (q.x & 255u) | ((q.y & 255u) << 8u);
}

fn unpack_oct8_normal(packed16: u32) -> vec3f {
  let e = (vec2f(f32(packed16 & 255u), f32((packed16 >> 8u) & 255u)) - vec2f(127.0)) * (1.0 / 127.0);
  return decode_oct16_snorm(e);
}
`;

/**
 * Self-contained exact Maxwell dielectric Fresnel & IOR-to-F0 helpers.
 * Directly shared by direct lighting, transparent glass interfaces, and Core-8 CWBVH-8 ray transmittance.
 */
export const OPENPBR_FRESNEL_PRIMITIVES_WGSL = /* wgsl */ `
const OPENPBR_PI: f32 = 3.1415926535897932384626433832795;
const OPENPBR_INV_PI: f32 = 0.318309886183790671537767526745028724;
const OPENPBR_EPSILON: f32 = 1.0e-6;

/** Explicit dielectric F0 derived directly from IOR + specular_weight. */
fn openpbr_dielectric_f0(ior: f32, spec_weight: f32, spec_color: vec3f) -> vec3f {
  let r = (ior - 1.0) / max(ior + 1.0, 1.0e-4);
  let f0_scalar = clamp(r * r * spec_weight, 0.0, 1.0);
  return min(spec_color * f0_scalar, vec3f(1.0));
}

fn openpbr_coat_f0(coat_ior: f32) -> f32 {
  let eta = select(1.5, clamp(coat_ior, 1.0, 3.0), coat_ior >= 1.0);
  let r = (eta - 1.0) / (eta + 1.0);
  return r * r;
}

// Exact Maxwell unpolarized dielectric Fresnel reflectance for real index of refraction eta >= 1.
// Eliminates Schlick's 25-30% underestimate at mid-grazing angles on rough dielectrics & glass.
fn F_Dielectric_Exact(ior: f32, cos_theta_in: f32) -> f32 {
  let c = clamp(cos_theta_in, 0.0, 1.0);
  let eta = max(ior, 1.0);
  let sin2_t = max(1.0 - c * c, 0.0) / (eta * eta);
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let cos_t = sqrt(max(1.0 - sin2_t, 0.0));
  let d_s = max(c + eta * cos_t, 1.0e-6);
  let d_p = max(eta * c + cos_t, 1.0e-6);
  let inv_sp = 1.0 / (d_s * d_p);
  let rs = (c - eta * cos_t) * (d_p * inv_sp);
  let rp = (eta * c - cos_t) * (d_s * inv_sp);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}
`;

/**
 * Canonical isotropic Smith-GGX microfacet NDF & height-correlated masking-shadowing primitives.
 * Directly imported by `lighting_brdf.ts`, `opaque_deferred_lighting.ts`, and `evaluate_openpbr_bsdf`.
 */
export const OPENPBR_GGX_PRIMITIVES_WGSL = /* wgsl */ `
fn openpbr_d_ggx(alpha_squared: f32, no_h_squared: f32) -> f32 {
  let no_h2 = clamp(no_h_squared, 0.0, 1.0);
  let denominator = (1.0 - no_h2) + alpha_squared * no_h2;
  return alpha_squared / max(3.1415926535897932384626433832795 * denominator * denominator, 1.0e-30);
}

fn openpbr_d_ggx_projected(alpha_squared: f32, n: vec3f, h: vec3f, no_h: f32) -> f32 {
  let tangent = h - n * no_h;
  let denominator = dot(tangent, tangent) + alpha_squared * no_h * no_h;
  let root = sqrt(alpha_squared) / max(denominator, 1.0e-20);
  return (root * root) * 0.318309886183790671537767526745028724;
}

fn openpbr_v_smith_ggx_correlated(alpha: f32, no_l: f32, no_v: f32) -> f32 {
  let alpha_squared = alpha * alpha;
  let lambda_v = no_l * sqrt(fma(no_v * no_v, 1.0 - alpha_squared, alpha_squared));
  let lambda_l = no_v * sqrt(fma(no_l * no_l, 1.0 - alpha_squared, alpha_squared));
  return 0.5 / max(lambda_v + lambda_l, 1.0e-6);
}
`;

/**
 * Single canonical OpenPBR 1.1 closure math module (EON diffuse, Hoffman F82-Tint, Belcour Airy thin film,
 * Zeltner LTC microfiber sheen, dynamic Coat TIR darkening, Kulla-Conty multiscatter compensation,
 * anisotropic GGX, and hoisted per-pixel direct lighting precomputation).
 *
 * Directly imported by `lighting_brdf.ts` (which feeds `native_local_lighting.ts`, `native_surface.ts`,
 * `native_transparency.ts`, and `opaque_deferred_lighting.ts`).
 */
export const OPENPBR_CLOSURE_PRIMITIVES_WGSL = /* wgsl */ `
${OPENPBR_FRESNEL_PRIMITIVES_WGSL}

// OpenPBR 1.1 / Cycles Principled v2 internal total reflection (TIR) clearcoat diffuse darkening.
fn openpbr_coat_tir_ratio_ex(
  albedo: vec3f,
  coat_weight: f32,
  coat_ior: f32,
  coat_darkening: f32
) -> vec3f {
  let eff = clamp(coat_weight * clamp(coat_darkening, 0.0, 1.0), 0.0, 1.0);
  if (eff <= 0.0) {
    return vec3f(1.0);
  }
  let eta = select(1.5, clamp(coat_ior, 1.0, 3.0), coat_ior >= 1.0);
  if (eta <= 1.0001) {
    return vec3f(1.0);
  }
  let e_avg = (eta - 1.0) / (4.08567 + 1.00071 * eta);
  let k0 = clamp(1.0 - (1.0 - e_avg) / (eta * eta), 0.0, 0.99);
  let full_tir = vec3f(1.0 - k0) / max(vec3f(1.0) - clamp(albedo, vec3f(0.0), vec3f(1.0)) * k0, vec3f(1.0e-4));
  return mix(vec3f(1.0), full_tir, eff);
}

fn openpbr_coat_tir_ratio(albedo: vec3f, coat_weight: f32) -> vec3f {
  return openpbr_coat_tir_ratio_ex(albedo, coat_weight, 1.5, 1.0);
}

// Portsmouth / Kulla / Hill (2024) EON: Energy-Preserving Oren-Nayar rough diffuse BRDF.
fn openpbr_eon_g(mu: f32) -> f32 {
  let x = 1.0 - clamp(mu, 0.0, 1.0);
  return x * (0.0571085289 + x * (0.491881867 + x * (-0.332181442 + x * 0.0714429953)));
}

fn openpbr_eon_diffuse_brdf_pi(
  albedo: vec3f,
  diffuse_roughness: f32,
  no_l: f32,
  no_v: f32,
  lo_v: f32
) -> vec3f {
  let r = clamp(diffuse_roughness, 0.0, 1.0);
  if (r <= 1.0e-4) {
    return albedo;
  }
  let c1 = 0.2877934092;
  let c2 = 0.0725007729;
  let af = 1.0 / (1.0 + c1 * r);
  let bf = r * af;
  let s = lo_v - no_l * no_v;
  let t = select(1.0, max(max(no_l, no_v), 1.0e-5), s > 0.0);
  let ss = af + bf * (s / t);
  let e_l = af + bf * openpbr_eon_g(no_l);
  let e_v = af + bf * openpbr_eon_g(no_v);
  let e_avg = af + bf * c2;
  let rho = clamp(albedo, vec3f(0.0), vec3f(1.0));
  let rho_ms = (rho * rho * e_avg) / max(vec3f(1.0) - rho * (1.0 - e_avg), vec3f(1.0e-4));
  let ms_factor = ((1.0 - e_l) * (1.0 - e_v)) / max(1.0 - e_avg, 1.0e-5);
  return max(albedo * ss + rho_ms * ms_factor, vec3f(0.0));
}

// Hoffman (2019) / OpenPBR 1.1 / Cycles Principled F82-Tint grazing conductor Fresnel.
fn F_Schlick_F82(f0: vec3f, f82_tint: vec3f, f90: f32, cosine: f32) -> vec3f {
  let mu = clamp(cosine, 0.0, 1.0);
  let om = 1.0 - mu;
  let om2 = om * om;
  let om5 = om2 * om2 * om;
  let schlick = f0 + (vec3f(f90) - f0) * om5;
  if (all(f82_tint >= vec3f(0.999))) {
    return schlick;
  }
  let k5 = 0.462664366;
  let denom = 0.056652779;
  let f_bar = f0 + (vec3f(f90) - f0) * k5;
  let b = (vec3f(1.0) - clamp(f82_tint, vec3f(0.0), vec3f(1.0))) * f_bar * (1.0 / denom);
  return clamp(schlick - b * (mu * om5 * om), vec3f(0.0), vec3f(1.0));
}

// Belcour & Barla (SIGGRAPH 2017) spectral Airy thin-film iridescence Fresnel.
fn thin_film_eval_sensitivity_rgb(opd_m: f32, shift: f32) -> vec3f {
  let phase = 2.0 * OPENPBR_PI * opd_m;
  let val = vec3f(5.4856e-13, 4.4201e-13, 5.2481e-13);
  let pos = vec3f(1.6810e6, 1.7953e6, 2.2084e6);
  let var_s = vec3f(4.3278e9, 9.3046e9, 6.6121e9);
  var xyz = val * sqrt(2.0 * OPENPBR_PI * var_s) * cos(pos * phase + vec3f(shift)) * exp(-var_s * phase * phase);
  xyz.x += 9.7470e-14 * sqrt(2.0 * OPENPBR_PI * 4.5282e9) * cos(2.2399e6 * phase + shift) * exp(-4.5282e9 * phase * phase);
  let xyz_d65 = xyz * vec3f(8.895367e6, 9.358914e6, 1.0190267e7);
  return vec3f(
    3.2404542 * xyz_d65.x - 1.5371385 * xyz_d65.y - 0.4985314 * xyz_d65.z,
    -0.9692660 * xyz_d65.x + 1.8760108 * xyz_d65.y + 0.0415560 * xyz_d65.z,
    0.0556434 * xyz_d65.x - 0.2040259 * xyz_d65.y + 1.0572252 * xyz_d65.z
  );
}

fn F_ThinFilm_Airy(
  cos_theta1: f32,
  film_ior: f32,
  thickness_nm: f32,
  base_fresnel: vec3f,
  base_f0: vec3f,
  weight: f32
) -> vec3f {
  let w = clamp(weight, 0.0, 1.0);
  if (w <= 1.0e-4 || thickness_nm <= 0.5) {
    return base_fresnel;
  }
  let eta2 = select(1.3, clamp(film_ior, 1.0, 2.5), film_ior >= 1.0);
  if (eta2 <= 1.001) {
    return base_fresnel;
  }
  let c1 = clamp(cos_theta1, 0.0, 1.0);
  let sin2_t2 = (1.0 / (eta2 * eta2)) * max(1.0 - c1 * c1, 0.0);
  let c2 = sqrt(max(1.0 - sin2_t2, 0.0));
  let rs12 = (c1 - eta2 * c2) / max(c1 + eta2 * c2, 1.0e-5);
  let rp12 = (eta2 * c1 - c2) / max(eta2 * c1 + c2, 1.0e-5);
  let r12 = clamp(0.5 * (rs12 * rs12 + rp12 * rp12), 0.0, 0.9999);
  let t121 = 1.0 - r12;
  let om2 = 1.0 - c2;
  let om2_2 = om2 * om2;
  let om2_5 = om2_2 * om2_2 * om2;
  let sqrt_f0 = sqrt(clamp(base_f0, vec3f(0.0), vec3f(0.9999)));
  let eta3 = (vec3f(1.0) + sqrt_f0) / max(vec3f(1.0) - sqrt_f0, vec3f(1.0e-4));
  let f0_23_root = (eta3 - vec3f(eta2)) / max(eta3 + vec3f(eta2), vec3f(1.0e-4));
  let f0_23 = clamp(f0_23_root * f0_23_root, vec3f(0.0), vec3f(1.0));
  let r23 = clamp(f0_23 + (vec3f(1.0) - f0_23) * om2_5, vec3f(0.0), vec3f(0.9999));
  let r123 = sqrt(max(vec3f(r12) * r23, vec3f(0.0)));
  let r0 = clamp(vec3f(r12) + (t121 * t121) * r23 / max(vec3f(1.0) - vec3f(r12) * r23, vec3f(1.0e-5)), vec3f(0.0), vec3f(1.0));
  let one_minus_r0 = max(vec3f(1.0) - r0, vec3f(0.0));
  let opd_m = 2.0 * eta2 * thickness_nm * c2 * 1.0e-9;
  let sign_s = select(vec3f(-1.0), vec3f(1.0), eta3 > vec3f(eta2));
  let s1_rgb = thin_film_eval_sensitivity_rgb(opd_m, 0.0);
  let s2_rgb = thin_film_eval_sensitivity_rgb(2.0 * opd_m, 0.0);
  let c1_amp = one_minus_r0 * (sign_s * r123);
  let c2_amp = one_minus_r0 * (r123 * r123);
  let rgb_i = 2.0 * (c1_amp * s1_rgb - c2_amp * s2_rgb);
  let film_fresnel = clamp(r0 + rgb_i, vec3f(0.0), vec3f(1.0));
  return mix(base_fresnel, film_fresnel, w);
}

// Zeltner, Burley & Chiang (SIGGRAPH 2022) OpenPBR 1.1 Microfiber Sheen LTC.
fn openpbr_fuzz_directional_albedo(no_v: f32, fuzz_roughness: f32) -> f32 {
  let x = clamp(no_v, 0.0, 1.0);
  let y = clamp(fuzz_roughness, 0.01, 1.0);
  let s = y * (0.0206607 + 1.58491 * y) / (0.0379424 + y * (1.32227 + y));
  let m = y * (-0.193854 + y * (-1.14885 + y * (1.7932 - 0.95943 * y * y))) / (0.046391 + y);
  let o = y * (0.000654023 + (-0.0207818 + 0.119681 * y) * y) / (1.26264 + y * (-1.92021 + y));
  let u = (x - m) / max(s, 1.0e-5);
  return clamp(exp(-0.5 * u * u) / (max(s, 1.0e-5) * 2.50662827463) + o, 0.0, 1.0);
}

fn openpbr_fuzz_ltc_a_inv(no_v: f32, fuzz_roughness: f32) -> f32 {
  let x = clamp(no_v, 0.0, 1.0);
  let y = clamp(fuzz_roughness, 0.01, 1.0);
  return (2.58126 * x + 0.813703 * y) * y / (1.0 + 0.310327 * x * x + 2.60994 * x * y);
}

fn openpbr_fuzz_ltc_b_inv(no_v: f32, fuzz_roughness: f32) -> f32 {
  let x = clamp(no_v, 0.0, 1.0);
  let y = clamp(fuzz_roughness, 0.01, 1.0);
  return sqrt(max(1.0 - x, 0.0)) * (y - 1.0) * y * y * y /
    max(0.0000254053 + 1.71228 * x - 1.71506 * x * y + 1.34174 * y * y, 1.0e-6);
}

fn openpbr_fuzz_brdf(l: vec3f, v: vec3f, n: vec3f, no_v: f32, fuzz_roughness: f32) -> f32 {
  let nv = clamp(no_v, 0.0, 1.0);
  let r = clamp(fuzz_roughness, 0.01, 1.0);
  let x_raw = v - n * nv;
  let x_len2 = dot(x_raw, x_raw);
  let x_axis = select(
    normalize(cross(select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.99), n)),
    x_raw * inverseSqrt(max(x_len2, 1.0e-12)),
    x_len2 > 1.0e-8
  );
  let y_axis = cross(n, x_axis);
  let w = vec3f(dot(l, x_axis), dot(l, y_axis), dot(l, n));
  if (w.z <= 0.0) {
    return 0.0;
  }
  let a_inv = openpbr_fuzz_ltc_a_inv(nv, r);
  let b_inv = openpbr_fuzz_ltc_b_inv(nv, r);
  let wo = vec3f(a_inv * w.x + b_inv * w.z, a_inv * w.y, w.z);
  let len2 = max(dot(wo, wo), 1.0e-8);
  let ratio = a_inv / len2;
  return OPENPBR_INV_PI * ratio * ratio;
}

// OpenPBR 1.1 direct Fresnel: exact Maxwell dielectric Fresnel blended into F82-Tint Schlick for conductors.
fn F_OpenPBR_Direct(f0: vec3f, f82_tint: vec3f, f90: f32, vo_h: f32, revert_openpbr: bool) -> vec3f {
  let f_cond = F_Schlick_F82(f0, f82_tint, f90, vo_h);
  if (revert_openpbr || (f90 > 0.0 && all(f0 == vec3f(0.0)))) {
    return f_cond;
  }
  let source_peak = max(f0.r, max(f0.g, f0.b));
  let f0_max = select(source_peak, min(source_peak / max(f90, 1e-38), 1.0), f90 > 0.0 && f90 < 1.0);
  let diel_w = 1.0 - smoothstep(0.08, 0.18, f0_max);
  if (diel_w <= 1.0e-4) {
    return f_cond;
  }
  let f0_s = clamp(f0_max, 1.0e-5, 0.99);
  var ior_eff = 1.5;
  var inv_1m_f0 = 1.0416667;
  if (abs(f0_s - 0.04) >= 1.0e-3) {
    let s = sqrt(f0_s);
    let inv_1ms = 1.0 / max(1.0 - s, 1.0e-4);
    ior_eff = (1.0 + s) * inv_1ms;
    inv_1m_f0 = inv_1ms / (1.0 + s);
  }
  let f_exact = F_Dielectric_Exact(ior_eff, vo_h);
  let curve = clamp((f_exact - f0_s) * inv_1m_f0, 0.0, 1.0);
  let f_diel = f0 + (vec3f(f90) - f0) * curve;
  return mix(f_cond, f_diel, diel_w);
}

// Rough-dielectric diffuse transmittance through overlying Smith-GGX multiscatter interface.
fn openpbr_dielectric_diffuse_trans(
  f0: vec3f,
  direct_fresnel: vec3f,
  no_v: f32,
  roughness: f32,
  has_thin_film: bool,
  revert_openpbr: bool,
  f90: f32
) -> vec3f {
  if (revert_openpbr) {
    return clamp(vec3f(1.0) - direct_fresnel, vec3f(0.0), vec3f(1.0));
  }
  let f0_max = max(f0.r, max(f0.g, f0.b));
  let metal_blend = smoothstep(0.08, 0.12, f0_max);
  let diff_f0 = mix(f0, min(f0, vec3f(0.04)), metal_blend);
  let r = clamp(roughness, 0.002, 1.0);
  let r2 = r * r;
  let v = clamp(no_v, 0.0, 1.0);
  let omv = 1.0 - v;
  let omv5 = (omv * omv) * (omv * omv) * omv;
  let e_num = max(3.8718 - 4.53598 * v - 8.20863 * r + 16.22648 * v * r - 3.50057 * v * v + 4.36717 * r2, 0.0);
  let e_den = max(1.0 + 1.03728 * v + 2.49429 * r, 0.1);
  let e_ggx = clamp(1.0 / (1.0 + r2 * (e_num / e_den)), 0.25, 1.0);
  if (has_thin_film && metal_blend <= 1.0e-4) {
    let ms_scale = vec3f(e_ggx) + diff_f0 * (1.0 - e_ggx);
    return clamp(vec3f(1.0) - direct_fresnel * ms_scale, vec3f(0.0), vec3f(1.0));
  }
  let fc_den = max(
    1.0 + r * (-0.51682 + 4.28871 * r + 16.67636 * r2 - 2.2332 * v - 16.02292 * v * r) +
      0.328 * (r * sqrt(r)) / (v + 0.05735),
    1.0
  );
  let fc = clamp(omv5 / fc_den, 0.0, e_ggx);
  let e_ss = select(diff_f0 * (e_ggx - fc) + vec3f(f90 * fc), mix(vec3f(fc), vec3f(e_ggx), diff_f0), f90 == 1.0);
  let e_ms = e_ss * (vec3f(1.0) + diff_f0 * (1.0 / e_ggx - 1.0));
  return clamp(vec3f(1.0) - e_ms, vec3f(0.0), vec3f(1.0));
}

struct OpenPbrDirectPrecomp {
  diff_trans_pi: vec3f,
  diel_w: f32,
  f0_s: f32,
  ior_eff: f32,
  inv_one_minus_f0s: f32,
  eon_af: f32,
  eon_bf: f32,
  eon_ms_coeff: vec3f,
  has_eon: u32,
}

fn openpbr_direct_precompute(
  diffuse: vec3f,
  f0: vec3f,
  f90: f32,
  roughness: f32,
  no_v: f32,
  eon: f32
) -> OpenPbrDirectPrecomp {
  let dt = select(
    vec3f(1.0),
    openpbr_dielectric_diffuse_trans(f0, vec3f(0.0), no_v, roughness, false, false, f90),
    f90 > 0.0
  ) * OPENPBR_INV_PI;
  var diel_w = 0.0;
  var f0_s = 0.04;
  var ior_eff = 1.5;
  var inv_om = 1.0 / 0.96;
  if (!(f90 > 0.0 && all(f0 == vec3f(0.0)))) {
    let source_peak = max(f0.r, max(f0.g, f0.b));
    let f0_max = select(source_peak, min(source_peak / max(f90, 1e-38), 1.0), f90 > 0.0 && f90 < 1.0);
    diel_w = 1.0 - smoothstep(0.08, 0.18, f0_max);
    if (diel_w > 1.0e-4) {
      f0_s = clamp(f0_max, 1.0e-5, 0.99);
      let s = sqrt(f0_s);
      ior_eff = (1.0 + s) / max(1.0 - s, 1.0e-4);
      inv_om = 1.0 / max(1.0 - f0_s, 1.0e-4);
    }
  }
  let r = clamp(eon, 0.0, 1.0);
  var eon_af = 1.0;
  var eon_bf = 0.0;
  var eon_ms_coeff = vec3f(0.0);
  var has_eon = 0u;
  if (r > 1.0e-4) {
    has_eon = 1u;
    let c1 = 0.2877934092;
    let c2 = 0.0725007729;
    eon_af = 1.0 / (1.0 + c1 * r);
    eon_bf = r * eon_af;
    let e_v = eon_af + eon_bf * openpbr_eon_g(no_v);
    let e_avg = eon_af + eon_bf * c2;
    let rho = clamp(diffuse, vec3f(0.0), vec3f(1.0));
    let rho_ms = (rho * rho * e_avg) / max(vec3f(1.0) - rho * (1.0 - e_avg), vec3f(1.0e-4));
    eon_ms_coeff = rho_ms * ((1.0 - e_v) / max(1.0 - e_avg, 1.0e-5));
  }
  return OpenPbrDirectPrecomp(dt, diel_w, f0_s, ior_eff, inv_om, eon_af, eon_bf, eon_ms_coeff, has_eon);
}

fn F_OpenPBR_Direct_Precomp(f0: vec3f, f90: f32, vo_h: f32, pre: OpenPbrDirectPrecomp) -> vec3f {
  let om = 1.0 - clamp(vo_h, 0.0, 1.0);
  let om2 = om * om;
  let f_cond = f0 + (vec3f(f90) - f0) * (om2 * om2 * om);
  if (pre.diel_w <= 1.0e-4) {
    return f_cond;
  }
  let f_exact = F_Dielectric_Exact(pre.ior_eff, vo_h);
  let curve = clamp((f_exact - pre.f0_s) * pre.inv_one_minus_f0s, 0.0, 1.0);
  let f_diel = f0 + (vec3f(f90) - f0) * curve;
  return mix(f_cond, f_diel, pre.diel_w);
}

fn openpbr_eon_diffuse_brdf_pi_precomp(
  albedo: vec3f,
  no_l: f32,
  no_v: f32,
  lo_v: f32,
  pre: OpenPbrDirectPrecomp
) -> vec3f {
  if (pre.has_eon == 0u) {
    return albedo;
  }
  let s = lo_v - no_l * no_v;
  let t = select(1.0, max(max(no_l, no_v), 1.0e-5), s > 0.0);
  let ss = pre.eon_af + pre.eon_bf * (s / t);
  let e_l = pre.eon_af + pre.eon_bf * openpbr_eon_g(no_l);
  return max(albedo * ss + pre.eon_ms_coeff * (1.0 - e_l), vec3f(0.0));
}

// Kulla-Conty / Fdez-Aguera directional GGX multiscatter energy compensation.
fn openpbr_directional_ms_comp(roughness: f32, no_v: f32, f0: vec3f) -> vec3f {
  let r = clamp(roughness, 0.002, 1.0);
  let r2 = r * r;
  let e = clamp(
    1.0 - r2 * (0.39976 + 0.24150 * no_v + 0.09411 * r + 1.26988 * no_v * r - 0.82848 * no_v * no_v - 0.46991 * r2),
    0.28,
    1.0
  );
  return vec3f(1.0) + f0 * (1.0 / e - 1.0);
}

// Heitz (2014) / Burley Anisotropic GGX helpers.
fn openpbr_aniso_alphas(base_alpha: f32, anisotropy: f32) -> vec2f {
  let aspect = sqrt(max(1.0 - 0.9 * clamp(anisotropy, 0.0, 1.0), 0.05));
  return vec2f(max(base_alpha / aspect, 1.0e-4), max(base_alpha * aspect, 1.0e-4));
}

fn openpbr_orthonormal_tangent(n: vec3f, t_in: vec3f) -> vec3f {
  let ortho = t_in - n * dot(n, t_in);
  let len2 = dot(ortho, ortho);
  if (len2 > 1.0e-8) {
    return ortho * inverseSqrt(len2);
  }
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.99);
  return normalize(cross(up, n));
}

fn D_GGX_Aniso(ax: f32, ay: f32, no_h: f32, to_h: f32, bo_h: f32) -> f32 {
  let d = (to_h * to_h) / (ax * ax) + (bo_h * bo_h) / (ay * ay) + no_h * no_h;
  return 1.0 / max(OPENPBR_PI * ax * ay * d * d, 1.0e-8);
}

fn V_GGX_SmithCorrelated_Aniso(
  ax: f32,
  ay: f32,
  to_v: f32,
  bo_v: f32,
  to_l: f32,
  bo_l: f32,
  no_v: f32,
  no_l: f32
) -> f32 {
  let lambda_v = no_l * length(vec3f(ax * to_v, ay * bo_v, no_v));
  let lambda_l = no_v * length(vec3f(ax * to_l, ay * bo_l, no_l));
  return 0.5 / max(lambda_v + lambda_l, OPENPBR_EPSILON);
}
`;

/**
 * Full Layer-2 `SurfaceInteraction` reconstruction + canonical OpenPBR 1.1 evaluation built directly
 * on top of `SURFACE_OCT16_CODEC_WGSL`, `OPENPBR_GGX_PRIMITIVES_WGSL`, and `OPENPBR_CLOSURE_PRIMITIVES_WGSL`.
 */
export const SURFACE_INTERACTION_WGSL = /* wgsl */ `
${SURFACE_OCT16_CODEC_WGSL}
${OPENPBR_GGX_PRIMITIVES_WGSL}
${OPENPBR_CLOSURE_PRIMITIVES_WGSL}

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

fn build_orthonormal_tangent(n: vec3f) -> vec3f {
  return openpbr_orthonormal_tangent(n, vec3f(0.0));
}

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

struct OpenPbrEvalResult {
  diffuse: vec3f,
  specular: vec3f,
  total: vec3f,
}

/**
 * Single canonical energy-conserving OpenPBR 1.1 direct BSDF evaluation (f_r * max(N.L, 0)).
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
  let f90 = mix(si.specular_weight, 1.0, si.metallic);
  let f_diel = vec3f(F_Dielectric_Exact(si.ior, vdoth)) * si.specular_weight * si.specular_color;
  let f_cond = F_Schlick_F82(si.base_color, vec3f(1.0), 1.0, vdoth);
  let F = mix(f_diel, f_cond, si.metallic);
  let D = openpbr_d_ggx_projected(alpha * alpha, n, h, ndoth);
  let V = openpbr_v_smith_ggx_correlated(alpha, ndotl, ndotv);
  let ms_factor = openpbr_directional_ms_comp(si.roughness, ndotv, f0);
  var spec = (D * V) * F * ms_factor * ndotl;

  let diff_trans = openpbr_dielectric_diffuse_trans(f0_dielectric, f_diel, ndotv, si.roughness, false, false, f90);
  let kd = diff_trans * (1.0 - si.metallic) * (1.0 - si.transmission_weight);
  var diff = kd * si.base_color * (OPENPBR_INV_PI * ndotl);

  if (si.sheen_weight > 1e-4) {
    let e_fuzz = openpbr_fuzz_directional_albedo(ndotv, si.sheen_roughness);
    let sheen_term = si.sheen_color * (si.sheen_weight * e_fuzz * openpbr_fuzz_brdf(wi, wo, n, ndotv, si.sheen_roughness) * ndotl);
    let sheen_max = max(si.sheen_color.r, max(si.sheen_color.g, si.sheen_color.b));
    let sheen_atten = clamp(1.0 - si.sheen_weight * sheen_max * e_fuzz, 0.0, 1.0);
    diff = diff * sheen_atten + sheen_term;
    spec = spec * sheen_atten;
  }

  if (si.coat_weight > 1e-4) {
    let coat_alpha = max(si.coat_roughness * si.coat_roughness, 0.0004);
    let Fc = vec3f(F_Dielectric_Exact(si.coat_ior, vdoth) * si.coat_weight);
    let Dc = openpbr_d_ggx_projected(coat_alpha * coat_alpha, n, h, ndoth);
    let Vc = 0.25 / max(vdoth * vdoth, 0.0000039);
    let coat_spec = (Dc * Vc) * Fc * ndotl;
    let coat_tir = openpbr_coat_tir_ratio_ex(si.base_color, si.coat_weight, si.coat_ior, 1.0);
    let substrate_trans = mix(vec3f(1.0), si.coat_tint, si.coat_weight) * (vec3f(1.0) - Fc);
    diff = diff * coat_tir * substrate_trans;
    spec = spec * substrate_trans + coat_spec;
  }

  return OpenPbrEvalResult(diff, spec, diff + spec);
}

fn project_diffuse_albedo(si: SurfaceInteraction) -> vec3f {
  return si.base_color * (1.0 - si.metallic) * (1.0 - si.transmission_weight);
}

fn evaluate_transmission_attenuation(si: SurfaceInteraction, segment_meters: f32) -> vec3f {
  if (si.transmission_depth <= 1e-4) {
    return clamp(si.transmission_color, vec3f(0.0), vec3f(1.0));
  }
  let safe_col = clamp(si.transmission_color, vec3f(1e-4), vec3f(1.0));
  let sigma = -log(safe_col) / si.transmission_depth;
  return exp(-sigma * max(segment_meters, 0.0));
}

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
  let t_vec = openpbr_orthonormal_tangent(base_n, tangent_in.xyz);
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
