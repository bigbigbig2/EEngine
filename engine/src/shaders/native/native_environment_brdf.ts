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

// Roughness-integrated clearcoat directional albedo via DFG LUT (IOR 1.5 -> F0 = 0.04).
// Eliminates rough-clearcoat grazing energy creation in White Furnace & oblique car-paint/varnish views.
fn environment_clearcoat_dfg_fresnel(
  lut: texture_2d<f32>,
  linear_clamp: sampler,
  no_v: f32,
  roughness: f32,
  weight: f32
) -> f32 {
  let coat_dfg = sample_environment_dfg(lut, linear_clamp, clamp(no_v, 0.0, 1.0), clamp(roughness, 0.002, 1.0));
  let coat_e = environment_dfg_multi_scatter(coat_dfg, vec3f(0.04)).x;
  return clamp(coat_e * weight, 0.0, 1.0);
}

// OpenPBR 1.1 / Cycles Principled v2 clearcoat TIR diffuse darkening ratio (coat IOR = 1.5 -> K0 = 0.59635).
// Exact 1.0 at albedo = 1.0 (White Furnace), -42.5% saturation deepening at albedo = 0.5 with coat = 1.0.
fn environment_coat_tir_ratio(albedo: vec3f, weight: f32) -> vec3f {
  if (weight <= 0.0) {
    return vec3f(1.0);
  }
  let k0 = 0.59635;
  let full_tir = vec3f(1.0 - k0) / max(vec3f(1.0) - clamp(albedo, vec3f(0.0), vec3f(1.0)) * k0, vec3f(1.0e-4));
  return mix(vec3f(1.0), full_tir, clamp(weight, 0.0, 1.0));
}
`;
