/** MIT adaptation: WickedEngine df44c3db4c4927492bc9c791eac715d98d7ed091,
 * globals.hlsli hemi-oct/tangent basis, ShaderInterop_SurfelGI.h moment test,
 * surfel_integrateCS.hlsl directional depth accumulation and open birth.
 * Copyright (c) 2026 Turanszki Janos. MIT notice: docs/porting/renderer.md.
 * Distances are normalized by the support diameter before squaring (Local HDR
 * adaptation). Missing bins are explicitly open approximations, not evidence. */
export const SCGI_VISIBILITY_WGSL = /* wgsl */ `
fn scgi_visibility_basis(normal: vec3f) -> mat3x3f {
  let helper = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(normal.x) > 0.99);
  let tangent = normalize(cross(normal, helper));
  return mat3x3f(tangent, normalize(cross(normal, tangent)), normal);
}
fn scgi_visibility_direction(normal: vec3f, bin: u32) -> vec3f {
  let encoded = (vec2f(f32(bin % 4u), f32(bin / 4u)) + vec2f(0.5)) * 0.5 - vec2f(1.0);
  let p = vec2f(encoded.x + encoded.y, encoded.x - encoded.y) * 0.5;
  return scgi_visibility_basis(normal) * normalize(vec3f(p, 1.0 - abs(p.x) - abs(p.y)));
}
fn scgi_visibility_uv(normal: vec3f, direction: vec3f) -> vec2f {
  var local = transpose(scgi_visibility_basis(normal)) * direction;
  local.z = max(local.z, 0.0);
  let p = local.xy / max(abs(local.x) + abs(local.y) + local.z, 1e-20);
  let encoded = vec2f(p.x + p.y, p.x - p.y);
  return clamp((encoded * 0.5 + vec2f(0.5)) * 4.0 - vec2f(0.5), vec2f(0.0), vec2f(3.0));
}
fn scgi_moment_weight(moments: vec2f, distance: f32) -> f32 {
  if (distance <= moments.x) {
    return 1.0;
  }
  let variance = abs(moments.y - moments.x * moments.x);
  let delta = max(0.0, distance - moments.x);
  let weight = variance / max(variance + delta * delta, 1e-30);
  return weight * weight * weight;
}
`;
