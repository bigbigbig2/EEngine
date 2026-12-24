/** XeGTAO a5b1686c (MIT), ambient_occlusion.va.fs::computeMicroShadowing
 * and vaPointLight.hlsli::EvaluateShadowMap. The bent-normal profile uses
 * the donor +0.1 bias and min composition, not Filament's squared variant.
 * Local integration applies this to every light, independent of shadow mode.
 */
export const NATIVE_SURFACE_OCCLUSION_WGSL = /* wgsl */ `
struct NativeSurfaceOcclusion {
  screen_visibility: f32,
  material_visibility: f32,
  effective_visibility: f32,
  bent_normal: vec3f,
  material_normal: vec3f,
}
fn native_micro_aperture(no_l: f32, input_visibility: f32) -> f32 {
  let visibility = clamp(input_visibility, 0.0, 1.0);
  // Exact neutrality avoids a residual attenuation at grazing incidence.
  if (visibility == 1.0) {
    return 1.0;
  }
  let aperture = inverseSqrt(1.0000001 - visibility);
  return clamp((clamp(no_l, 0.0, 1.0) + 0.1) * aperture, 0.0, 1.0);
}
fn native_micro_visibility(light_direction: vec3f, occlusion: NativeSurfaceOcclusion) -> f32 {
  // Material AO has no authored bent direction. Keep its shading-normal cone
  // independent: adding screen AO must not rotate away existing occlusion.
  let material_micro = native_micro_aperture(
    dot(occlusion.material_normal, light_direction), occlusion.material_visibility);
  let screen_micro = native_micro_aperture(
    dot(occlusion.bent_normal, light_direction), occlusion.screen_visibility);
  return min(material_micro, screen_micro);
}
fn native_light_visibility(geometric_visibility: f32, micro_visibility: f32) -> f32 {
  // Both estimate occlusion of the same incident light. Do not multiply the
  // same contact blocker twice; a fully shadowed light always remains zero.
  if !(geometric_visibility>=0.0) {return -1.0;}
  return min(clamp(geometric_visibility, 0.0, 1.0), micro_visibility);
}
`;
