/** Filament 41f996de8fcc2d6b60b73159aa1bc44a05a40700, Apache-2.0:
 * surface_light_indirect.fs::specularDFG / evaluateClearCoatIBL & Fdez-Agüera (JCGT 2019)
 * multi-scattering GGX energy compensation.
 * The production LUT stores (Fc, total visibility E(NoV, r)), not split-sum (A, B).
 * Linear/clamp DFG sampling uses the owner's stable IBL sampler.
 */
export const ENVIRONMENT_BRDF_WGSL = /* wgsl */ `
fn sample_environment_dfg(lut: texture_2d<f32>, linear_clamp: sampler, no_v: f32, roughness: f32) -> vec2f {
  let uv = clamp(vec2f(no_v, roughness), vec2f(0.0), vec2f(1.0));
  return textureSampleLevel(lut, linear_clamp, uv, 0.0).xy;
}

fn environment_dfg_single_scatter(dfg: vec2f, f0: vec3f) -> vec3f {
  return mix(vec3f(dfg.x), vec3f(dfg.y), f0);
}

fn environment_dfg_energy_compensation(dfg: vec2f, f0: vec3f) -> vec3f {
  let inv_e = 1.0 / max(dfg.y, 1.0e-4);
  return vec3f(1.0) + f0 * (inv_e - 1.0);
}

fn environment_dfg_multi_scatter(dfg: vec2f, f0: vec3f) -> vec3f {
  return environment_dfg_single_scatter(dfg, f0) * environment_dfg_energy_compensation(dfg, f0);
}

fn environment_dfg_multi_scatter_f90(dfg:vec2f,f0:vec3f,f90:f32)->vec3f{
  if f90==1.0{return environment_dfg_multi_scatter(dfg,f0);}
  let single=f0*(dfg.y-dfg.x)+vec3f(f90*dfg.x);
  return single*environment_dfg_energy_compensation(dfg,f0);
}
fn environment_ibl_diffuse_energy(directional_albedo: vec3f) -> vec3f {
  return clamp(vec3f(1.0) - directional_albedo, vec3f(0.0), vec3f(1.0));
}

fn environment_approx_ggx_energy_compensation(no_v: f32, roughness: f32, f0: vec3f) -> vec3f {
  let nv = clamp(no_v, 0.0, 1.0);
  let p = clamp(roughness, 0.002, 1.0);
  let p2 = p * p;
  let e_approx = clamp(
    1.0 - p2 * (0.39976 + 0.24150 * nv + 0.09411 * p + 1.26988 * nv * p - 0.82848 * nv * nv - 0.46991 * p2),
    0.28,
    1.0
  );
  return vec3f(1.0) + f0 * (1.0 / e_approx - 1.0);
}

fn environment_clearcoat_fresnel(no_v: f32, weight: f32) -> f32 {
  return (0.04 + 0.96 * pow(1.0 - clamp(no_v, 0.0, 1.0), 5.0)) * weight;
}

// Roughness-integrated clearcoat directional albedo via DFG LUT with dynamic coat IOR.
// Eliminates rough-clearcoat grazing energy creation in White Furnace & oblique car-paint/varnish views.
fn environment_clearcoat_dfg_fresnel_ior(
  lut: texture_2d<f32>,
  linear_clamp: sampler,
  no_v: f32,
  roughness: f32,
  weight: f32,
  coat_ior: f32
) -> f32 {
  let eta = select(1.5, clamp(coat_ior, 1.0, 3.0), coat_ior >= 1.0);
  if (eta <= 1.0001 || weight <= 0.0) {
    return 0.0;
  }
  let r0 = (eta - 1.0) / (eta + 1.0);
  let coat_f0 = r0 * r0;
  let coat_dfg = sample_environment_dfg(lut, linear_clamp, clamp(no_v, 0.0, 1.0), clamp(roughness, 0.002, 1.0));
  let coat_e = environment_dfg_multi_scatter(coat_dfg, vec3f(coat_f0)).x;
  return clamp(coat_e * weight, 0.0, 1.0);
}

fn environment_clearcoat_dfg_fresnel(
  lut: texture_2d<f32>,
  linear_clamp: sampler,
  no_v: f32,
  roughness: f32,
  weight: f32
) -> f32 {
  return environment_clearcoat_dfg_fresnel_ior(lut, linear_clamp, no_v, roughness, weight, 1.5);
}

// OpenPBR 1.1 / Cycles Principled v2 clearcoat TIR diffuse darkening ratio with dynamic coat_ior & coat_darkening.
// Exact 1.0 at albedo = 1.0 (White Furnace), strictly energy-conserving for all coat_ior in [1.0, 3.0].
fn environment_coat_tir_ratio_ex(
  albedo: vec3f,
  weight: f32,
  coat_ior: f32,
  coat_darkening: f32
) -> vec3f {
  let eff = clamp(weight * clamp(coat_darkening, 0.0, 1.0), 0.0, 1.0);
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

fn environment_coat_tir_ratio(albedo: vec3f, weight: f32) -> vec3f {
  return environment_coat_tir_ratio_ex(albedo, weight, 1.5, 1.0);
}

// OpenPBR 1.1 EON diffuse IBL hemispherical directional albedo ratio E_EON(NoV, rho, r) / rho.
// Exact 1.0000 at rho = 1.0 (White Furnace) and exact 1.0000 at r = 0.0 (Lambertian).
fn environment_eon_diffuse_ratio(albedo: vec3f, no_v: f32, diffuse_roughness: f32) -> vec3f {
  let r = clamp(diffuse_roughness, 0.0, 1.0);
  if (r <= 1.0e-4) {
    return vec3f(1.0);
  }
  let c1 = 0.2877934092;
  let c2 = 0.0725007729;
  let af = 1.0 / (1.0 + c1 * r);
  let bf = r * af;
  let x = 1.0 - clamp(no_v, 0.0, 1.0);
  let g_v = x * (0.0571085289 + x * (0.491881867 + x * (-0.332181442 + x * 0.0714429953)));
  let e_v = af + bf * g_v;
  let e_avg = af + bf * c2;
  let rho = clamp(albedo, vec3f(0.0), vec3f(1.0));
  // e_avg >= 0.8328 for all r in [0, 1] -> u = rho*(1 - e_avg) <= 0.1672 everywhere.
  // Degree-5 geometric series (1 + u + u^2)*(1 + u^3) matches 1/(1 - u) within u^6 <= 2.2e-5 (cuts 3 vector SFU divs!).
  let u_eon = rho * (1.0 - e_avg);
  let u2 = u_eon * u_eon;
  let ms_ratio = (rho * e_avg) * ((vec3f(1.0) + u_eon + u2) * (vec3f(1.0) + u2 * u_eon));
  return clamp(vec3f(e_v) + ms_ratio * (1.0 - e_v), vec3f(0.0), vec3f(1.0));
}

// OpenPBR 1.1 F82-Tint grazing conductor multi-scatter directional albedo for IBL.
// Reduces identically to environment_dfg_multi_scatter when f82_tint == vec3f(1.0).
fn environment_dfg_f82_multi_scatter(
  dfg: vec2f,
  f0: vec3f,
  f82_tint: vec3f,
  no_v: f32,
  roughness: f32
) -> vec3f {
  let base_ms = environment_dfg_multi_scatter(dfg, f0);
  if (all(f82_tint >= vec3f(0.999))) {
    return base_ms;
  }
  let k5 = 0.462664366;
  let denom = 0.056652779;
  let f_bar = f0 + (vec3f(1.0) - f0) * k5;
  let b = (vec3f(1.0) - clamp(f82_tint, vec3f(0.0), vec3f(1.0))) * f_bar * (1.0 / denom);
  let avg_mu = mix(clamp(no_v, 0.0, 1.0), 0.25, clamp(roughness * roughness, 0.0, 1.0));
  // Exact Hoffman (2019) / OpenPBR 1.1 F82-Tint grazing dip: b * mu * (1 - mu)^6 (matches F_Schlick_F82).
  let om = 1.0 - avg_mu;
  let om2 = om * om;
  let om6 = om2 * om2 * om2;
  let f82_delta = b * (avg_mu * om6 * dfg.x);
  return clamp(base_ms - f82_delta, vec3f(0.0), vec3f(1.0));
}

fn environment_dfg_f82_multi_scatter_f90(dfg:vec2f,f0:vec3f,f82_tint:vec3f,no_v:f32,roughness:f32,f90:f32)->vec3f{
  if f90==1.0{return environment_dfg_f82_multi_scatter(dfg,f0,f82_tint,no_v,roughness);}
  let base=environment_dfg_multi_scatter_f90(dfg,f0,f90);
  if all(f82_tint>=vec3f(.999)){return base;}
  let f_bar=f0+(vec3f(f90)-f0)*0.462664366;
  let b=(vec3f(1.0)-clamp(f82_tint,vec3f(0.0),vec3f(1.0)))*f_bar*(1.0/0.056652779);
  let mu=mix(clamp(no_v,0.0,1.0),0.25,clamp(roughness*roughness,0.0,1.0));
  let om=1.0-mu;let om2=om*om;let om6=om2*om2*om2;
  return clamp(base-b*(mu*om6*dfg.x),vec3f(0.0),vec3f(1.0));
}

// Lagarde & de Rousiers (SIGGRAPH 2014) / Filament anisotropic reflection direction bending for IBL.
// Preserves exact 1.000 White Furnace in uniform environments.
fn environment_aniso_reflection(
  n: vec3f,
  v: vec3f,
  aniso_tangent: vec3f,
  roughness: f32,
  anisotropy: f32
) -> vec3f {
  let a = clamp(anisotropy, 0.0, 1.0);
  if (a <= 1.0e-3) {
    return reflect(-v, n);
  }
  let ortho = aniso_tangent - n * dot(n, aniso_tangent);
  let len2 = dot(ortho, ortho);
  let t = select(normalize(cross(select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.99), n)), ortho * inverseSqrt(max(len2, 1.0e-12)), len2 > 1.0e-8);
  let b = cross(n, t);
  let aniso_t = cross(b, v);
  let bent = cross(aniso_t, b);
  let bent_len2 = dot(bent, bent);
  let bent_n = select(n, normalize(mix(n, bent * inverseSqrt(max(bent_len2, 1.0e-12)), clamp(a * clamp(5.0 * roughness, 0.0, 1.0), 0.0, 0.9))), bent_len2 > 1.0e-8);
  return reflect(-v, bent_n);
}
`;
