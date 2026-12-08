/** glTF material, direct-light and atmosphere RGB is linear Rec.709 at source. */
export const LINEAR_REC709_TO_REC2020_WGSL = /* wgsl */ `
fn eengine_linear_rec709_to_rec2020(c:vec3f)->vec3f {
  return mat3x3f(
    vec3f(0.6274040,0.0690970,0.0163916),
    vec3f(0.3292820,0.9195400,0.0880132),
    vec3f(0.0433136,0.0113612,0.8955950))*c;
}

// Guards knife-edge pure Rec.709 primaries (min_c == 0) by 0.12% of peak so FP16 mantissa
// rounding in Rec.2020 storage never produces spurious negative Rec.709 channels on readback.
fn eengine_linear_rec709_to_rec2020_fp16_safe(c: vec3f) -> vec3f {
  let pos = max(c, vec3f(0.0));
  let max_c = max(pos.r, max(pos.g, pos.b));
  let guard = max_c * 0.0012;
  return eengine_linear_rec709_to_rec2020(max(pos, vec3f(guard)));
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

/** Luminance- and hue-preserving Rec.2020 -> Rec.709 convex-cone gamut projection (FP16-safe). */
export const REC2020_GAMUT_PROJECT_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}
${LINEAR_REC2020_TO_REC709_WGSL}
fn eengine_rec2020_project_rec709_gamut(c2020: vec3f) -> vec3f {
  let clean2020 = clamp(c2020, vec3f(0.0), vec3f(65504.0));
  let c709 = eengine_linear_rec2020_to_rec709(clean2020);
  let min_c = min(c709.r, min(c709.g, c709.b));
  let max_c = max(c709.r, max(c709.g, c709.b));
  let guard = max_c * 0.0012;
  if (min_c >= guard) {
    return clean2020;
  }
  let luma = max(dot(c709, vec3f(0.2126, 0.7152, 0.0722)), 0.0);
  if (luma <= 1.0e-7) {
    return vec3f(0.0);
  }
  let t = clamp((luma - guard) / max(luma - min_c, 1.0e-6), 0.0, 1.0);
  let proj709 = max(mix(vec3f(luma), c709, t), vec3f(guard));
  return clamp(eengine_linear_rec709_to_rec2020(proj709), vec3f(0.0), vec3f(65504.0));
}
`;

/** RGB transmission belongs to the atmosphere's Rec.709 optical basis.
 * Source radiance and in-scattering must have the same exposure convention. */
export const OPTICAL_TRANSPORT_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}
${LINEAR_REC2020_TO_REC709_WGSL}
fn eengine_apply_optical_transport(color: vec3f, light: vec3f, transmission: vec3f) -> vec3f {
  return eengine_linear_rec709_to_rec2020_fp16_safe(
    light + transmission * max(eengine_linear_rec2020_to_rec709(color), vec3f(0.0)));
}
`;
