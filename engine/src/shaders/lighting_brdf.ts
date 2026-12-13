/** Pure shared BRDF mathematics. No cluster, Surface owner or GPU work protocol. */
export const LIGHTING_BRDF_TYPES_WGSL = /* wgsl */ `
struct StandardMaterial {
  diffuse: vec3f,
  roughness: f32,
  occlusion: f32,
  specularF0: vec3f,
  specularF90: f32,
  energyCompensation: vec3f,
  emissive: vec3f,
  translucency: vec3f,
  translucencyWeight: f32,
  subsurfacePower: f32,
  subsurfaceThickness: f32,
  opacity: f32,
  coatFactor: f32,
  coatRoughness: f32,
  coatNormal: vec3f,
}

struct SurfaceGeometry {
  shading_normal: vec3f,
  geometric_normal: vec3f,
  position: vec3f,
  view_direction: vec3f,
}

struct ReflectedLight {
  diffuse: vec3f,
  specular: vec3f,
}

// Invocation-private BRDF response, never a buffer or cross-pass product.
// Retain separate factors so visibility scales irradiance before the original
// radiance arithmetic and combined finite guard, including overflow cases.
struct DirectPhysicalResponse {
  diffuse: vec3f,
  specular: vec3f,
  no_l: f32,
  base_attenuation: f32,
  coat_no_l: f32,
  coat_brdf: f32,
  translucency: vec3f,
  subsurface: f32,
  subsurface_thickness: f32,
  has_subsurface: bool,
  has_coat: bool,
}

`;

export const LIGHTING_BRDF_MATH_WGSL = /* wgsl */ `
fn D_GGX(alpha_squared: f32, no_h_squared: f32) -> f32 {
  let denominator = no_h_squared * (alpha_squared - 1.0) + 1.0;
  return alpha_squared / (PI * denominator * denominator);
}

fn V_GGX_SmithCorrelated(alpha: f32, no_l: f32, no_v: f32) -> f32 {
  let alpha_squared = alpha * alpha;
  let lambda_v = no_l * sqrt(fma(no_v * no_v, 1.0 - alpha_squared, alpha_squared));
  let lambda_l = no_v * sqrt(fma(no_l * no_l, 1.0 - alpha_squared, alpha_squared));
  return 0.5 / max(lambda_v + lambda_l, EPSILON);
}

fn F_Schlick(f0: vec3f, f90: f32, cosine: f32) -> vec3f {
  // Filament surface BRDF invariant: Schlick's fifth-power Fresnel, with
  // scene-linear F0/F90 endpoints. The old implementation interpolated to
  // (F90 - cosine) with a fourth power, which darkened grazing highlights.
  let one_minus = 1.0 - saturate(cosine);
  let fifth = one_minus * one_minus * one_minus * one_minus * one_minus;
  return f0 + (vec3f(f90) - f0) * fifth;
}

fn BRDF_GGX(
  no_l: f32,
  no_v: f32,
  no_h_squared: f32,
  vo_h: f32,
  f0: vec3f,
  f90: f32,
  alpha: f32
) -> vec3f {
  return F_Schlick(f0, f90, vo_h) *
    V_GGX_SmithCorrelated(alpha, no_l, no_v) *
    D_GGX(alpha * alpha, no_h_squared);
}

fn finite_f32(value: f32) -> bool {
  return value == value && abs(value) <= 3.402823e38;
}

// OpenPBR 1.1 / Cycles Principled v2 internal total reflection (TIR) clearcoat diffuse darkening.
// For coat IOR = 1.5, K0 = 1 - (1 - E_avg(1.5)) / 1.5^2 = 0.59635.
// Exact identity at albedo = 1.0 (White Furnace): (1 - K0) / (1 - K0) == 1.0 for every coat_weight.
fn openpbr_coat_tir_ratio(albedo: vec3f, coat_weight: f32) -> vec3f {
  if (coat_weight <= 0.0) {
    return vec3f(1.0);
  }
  let k0 = 0.59635;
  let full_tir = vec3f(1.0 - k0) / max(vec3f(1.0) - clamp(albedo, vec3f(0.0), vec3f(1.0)) * k0, vec3f(1.0e-4));
  return mix(vec3f(1.0), full_tir, clamp(coat_weight, 0.0, 1.0));
}

fn prepare_direct_physical_sphere(
  light_direction: vec3f,
  angular_radius: f32,
  geometry: SurfaceGeometry,
  material: StandardMaterial
) -> DirectPhysicalResponse {
  let n = geometry.shading_normal;
  let l = light_direction;
  let v = geometry.view_direction;
  let h = normalize(l + v);
  let no_l = saturate(dot(n, l));
  let no_v = saturate(dot(n, v));
  let vo_h = saturate(dot(v, h));
  let no_h = saturate(dot(n, h));
  let base_alpha = max(material.roughness * material.roughness, 1.0e-4);
  let radius_clamped = clamp(angular_radius, 0.0, 0.95);
  // Karis (SIGGRAPH 2013) sphere/disk light specular roughness broadening + energy normalization.
  // Bit-for-bit identical to point evaluation when angular_radius <= 0.
  let spec_alpha = select(base_alpha, clamp(base_alpha + 0.5 * radius_clamped, 1.0e-4, 1.0), radius_clamped > 0.0);
  let alpha_ratio = select(1.0, base_alpha / spec_alpha, radius_clamped > 0.0);
  let spec_norm = alpha_ratio * alpha_ratio;
  let ms_p = clamp(material.roughness, 0.002, 1.0);
  let ms_p2 = ms_p * ms_p;
  let ms_e = clamp(
    1.0 - ms_p2 * (0.39976 + 0.24150 * no_v + 0.09411 * ms_p + 1.26988 * no_v * ms_p - 0.82848 * no_v * no_v - 0.46991 * ms_p2),
    0.28,
    1.0
  );
  let ms_comp = vec3f(1.0) + material.specularF0 * (1.0 / ms_e - 1.0);
  let direct_fresnel = F_Schlick(material.specularF0, material.specularF90, vo_h);
  let specular = direct_fresnel *
    V_GGX_SmithCorrelated(spec_alpha, no_l, no_v) *
    D_GGX(spec_alpha * spec_alpha, no_h * no_h) *
    material.energyCompensation * ms_comp * spec_norm;
  // Energy-conserving dielectric diffuse: attenuate transmitted radiance by (1 - F(V.H)),
  // plus OpenPBR TIR darkening ratio when coated (exact 1.0 when diffuse == 1.0 or coat == 0.0).
  var diffuse = material.diffuse * clamp(vec3f(1.0) - direct_fresnel, vec3f(0.0), vec3f(1.0));
  let translucency = material.translucency * material.translucencyWeight;
  let thickness = saturate(material.subsurfaceThickness);
  let has_subsurface = material.translucencyWeight > 0.0 && any(translucency > vec3f(0.0));
  var subsurface = 0.0;
  if (has_subsurface) {
    // Filament surface_shading_model_subsurface.fs (commit 41f996de8f, Apache-2.0):
    // spherical-gaussian forward scattering + thickness-modulated back scattering.
    let power = max(material.subsurfacePower, 0.5);
    let scatter_vo_h = saturate(dot(v, -l));
    let forward_scatter = exp2(scatter_vo_h * power - power);
    let back_scatter = saturate(dot(n, l) * thickness + (1.0 - thickness)) * 0.5;
    subsurface = mix(back_scatter, 1.0, forward_scatter) * (1.0 - thickness);
  }
  var base_attenuation = 1.0;
  var coat_no_l = 0.0;
  var coat_brdf = 0.0;
  if (material.coatFactor > 0.0) {
    // Filament clearCoatLobe + OpenPBR TIR diffuse darkening: GGX D, Kelemen V and fixed 1.5-IOR F0.
    let coat_no_h = saturate(dot(material.coatNormal, h));
    coat_no_l = saturate(dot(material.coatNormal, l));
    let base_coat_alpha = max(material.coatRoughness * material.coatRoughness, 1.0e-4);
    let coat_alpha = select(base_coat_alpha, clamp(base_coat_alpha + 0.5 * radius_clamped, 1.0e-4, 1.0), radius_clamped > 0.0);
    let coat_ratio = select(1.0, base_coat_alpha / coat_alpha, radius_clamped > 0.0);
    let coat_fresnel = (0.04 + 0.96 * pow(1.0 - vo_h, 5.0)) * material.coatFactor;
    coat_brdf = D_GGX(coat_alpha * coat_alpha, coat_no_h * coat_no_h) *
      (0.25 / max(vo_h * vo_h, 0.0000039)) * coat_fresnel * (coat_ratio * coat_ratio);
    base_attenuation = 1.0 - coat_fresnel;
    diffuse *= openpbr_coat_tir_ratio(material.diffuse, material.coatFactor);
  }
  return DirectPhysicalResponse(diffuse, specular, no_l, base_attenuation,
    coat_no_l, coat_brdf, translucency, subsurface, thickness, has_subsurface, material.coatFactor > 0.0);
}

fn prepare_direct_physical(
  light_direction: vec3f,
  geometry: SurfaceGeometry,
  material: StandardMaterial
) -> DirectPhysicalResponse {
  return prepare_direct_physical_sphere(light_direction, 0.0, geometry, material);
}

fn direct_physical_can_contribute(response: DirectPhysicalResponse) -> bool {
  // Use the prepared shading/coat response, never geometric-normal NdotL.
  // NaN compares unequal to zero, so uncertain arithmetic is not culled.
  return response.no_l != 0.0 || (response.has_subsurface && response.subsurface != 0.0) ||
    (response.has_coat && response.coat_no_l != 0.0 && response.coat_brdf != 0.0);
}

fn apply_direct_physical_visible(
  incident_irradiance: vec3f,
  visibility: f32,
  response: DirectPhysicalResponse,
  reflected: ptr<function, ReflectedLight>
) {
  let vis = saturate(visibility);
  let base_attenuation = response.base_attenuation;
  let direct_diffuse_brdf = response.diffuse * RECIPROCAL_PI;
  var diffuse_term = direct_diffuse_brdf * (response.no_l * vis);
  var transmitted = vec3f(0.0);
  if (response.has_subsurface && vis > 0.0) {
    let scattered = response.translucency * (response.subsurface * RECIPROCAL_PI);
    // Filament colored penumbra: shift shadow transition diffuse toward subsurface color.
    let vis2 = vis * vis;
    let vis4 = vis2 * vis2;
    let penumbra_fd = mix(scattered, direct_diffuse_brdf, vis4);
    diffuse_term = penumbra_fd * (response.no_l * vis);
    // Soften penumbra slightly for thin transmission while keeping vis == 0 strictly zero.
    let trans_vis = mix(vis, 1.0, 0.15 * (1.0 - response.subsurface_thickness));
    transmitted = incident_irradiance * scattered * trans_vis * base_attenuation;
  }
  var coat_radiance = vec3f(0.0);
  if (response.has_coat) {
    coat_radiance = incident_irradiance * (response.coat_no_l * vis) * response.coat_brdf;
  }
  let spec_radiance = incident_irradiance * (response.no_l * vis) * response.specular * base_attenuation;
  let diff_radiance = incident_irradiance * diffuse_term * base_attenuation + transmitted;
  let contribution = diff_radiance + spec_radiance + coat_radiance;
  if (!all(vec3<bool>(
    finite_f32(contribution.x), finite_f32(contribution.y), finite_f32(contribution.z)
  ))) {
    return;
  }
  (*reflected).specular += spec_radiance + coat_radiance;
  (*reflected).diffuse += diff_radiance;
}

fn apply_direct_physical(
  incident_color: vec3f,
  response: DirectPhysicalResponse,
  reflected: ptr<function, ReflectedLight>
) {
  apply_direct_physical_visible(incident_color, 1.0, response, reflected);
}

fn re_direct_physical(
  incident: GpuPrimitiveTypeTable,
  geometry: SurfaceGeometry,
  material: StandardMaterial,
  reflected: ptr<function, ReflectedLight>
) {
  let response = prepare_direct_physical_sphere(incident.direction, incident.radius, geometry, material);
  apply_direct_physical(incident.color, response, reflected);
}

`;
