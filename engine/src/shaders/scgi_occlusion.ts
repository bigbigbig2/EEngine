/** Local SCGI transport/appearance boundary. Both world SH (first-hit rays)
 * and its signed Gather correction already include geometric near visibility.
 * Screen AO only closes the untraced environment fallback; material AO models
 * detail absent from query geometry, exactly once on the transport branch.
 * This is not a confidence-derived estimate of near-field coverage.
 */
export const SCGI_OCCLUSION_WGSL = /* wgsl */ `
fn scgi_compose_diffuse_irradiance(
  environment_irradiance: vec3f,
  environment_occlusion: vec3f,
  visibility_integrated_transport: vec3f,
  material_visibility: f32,
  transport_available: bool
) -> vec3f {
  let fallback = environment_irradiance * environment_occlusion;
  if (transport_available) {
    return visibility_integrated_transport * material_visibility;
  }
  return fallback;
}
`;
