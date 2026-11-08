/** glTF material, direct-light and atmosphere RGB is linear Rec.709 at source. */
export const LINEAR_REC709_TO_REC2020_WGSL = /* wgsl */ `
fn eengine_linear_rec709_to_rec2020(c:vec3f)->vec3f {
  return mat3x3f(
    vec3f(0.6274040,0.0690970,0.0163916),
    vec3f(0.3292820,0.9195400,0.0880132),
    vec3f(0.0433136,0.0113612,0.8955950))*c;
}
`;

/** Inverse of the renderer's fixed source-to-working transform. */
export const LINEAR_REC2020_TO_REC709_WGSL = /* wgsl */ `
fn eengine_linear_rec2020_to_rec709(c: vec3f) -> vec3f {
  return mat3x3f(
    vec3f(1.660490394, -0.124549970, -0.018151119),
    vec3f(-0.587639093, 1.132899880, -0.100578725),
    vec3f(-0.072851598, -0.008347965, 1.118729830)) * c;
}
`;

/** RGB transmission belongs to the atmosphere's Rec.709 optical basis.
 * Source radiance and in-scattering must have the same exposure convention. */
export const OPTICAL_TRANSPORT_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}
${LINEAR_REC2020_TO_REC709_WGSL}
fn eengine_apply_optical_transport(color: vec3f, light: vec3f, transmission: vec3f) -> vec3f {
  return eengine_linear_rec709_to_rec2020(
    light + transmission * eengine_linear_rec2020_to_rec709(color));
}
`;
