/** XeGTAO a5b1686c (MIT), Encode/DecodeVisibilityBentNormal.
 * One r32uint texel: view-space bent normal in RGB8, visibility in A8.
 * V3 visibility is normalized in Main; Resolve applies strength exactly once.
 */
export const XE_GTAO_DIRECTIONAL_FORMAT = "r32uint" as const;
export const XE_GTAO_NEUTRAL_DIRECTIONAL = 0xffffffff;

export const XE_GTAO_DIRECTIONAL_WGSL = /* wgsl */ `
fn xe_encode_directional(visibility: f32, bent_normal: vec3f) -> u32 {
  let q = vec4u(clamp(vec4f(bent_normal * 0.5 + 0.5, visibility),
    vec4f(0.0), vec4f(1.0)) * 255.0 + 0.5);
  return q.x | (q.y << 8u) | (q.z << 16u) | (q.w << 24u);
}
fn xe_decode_directional(bits: u32) -> vec4f {
  let q = vec4f(f32(bits & 255u), f32((bits >> 8u) & 255u),
    f32((bits >> 16u) & 255u), f32(bits >> 24u)) / 255.0;
  // Preserve the unnormalized decoded direction through the joint filter.
  return vec4f(q.xyz * 2.0 - 1.0, q.w);
}
`;

/** RGBA32Uint work guide: source linear pixel, view-depth f32 bits, RGB11/11/10 normal, packed four edges plus bit8 valid. */
export const XE_GTAO_WORK_GUIDE_FORMAT = "rgba32uint" as const;
export const XE_GTAO_WORK_GUIDE_BYTES = 16;
