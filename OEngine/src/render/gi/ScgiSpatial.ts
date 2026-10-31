/** Spatial addressing is shared by allocation, continuation and reconstruction.
 * Octahedral coordinates use a fixed rotation to move cardinal planes away
 * from bin boundaries. The matrix is a numeric algorithm parameter. */
export const SCGI_SPATIAL_WGSL = /* wgsl */ `
fn scgi_bin_coordinate(normal: vec3f) -> vec2f {
  let rotated = vec3f(
    dot(vec3f(0.34034, -0.30925, 0.888), normal),
    dot(vec3f(-0.30925, 0.85502, 0.41629), normal),
    dot(vec3f(-0.888, -0.41629, 0.19536), normal)
  );
  let n = rotated / max(dot(abs(rotated), vec3f(1.0)), 0.000001);
  var uv = n.xy;
  if (n.z < 0.0) {
    uv = (vec2f(1.0) - abs(uv.yx)) * select(vec2f(-1.0), vec2f(1.0), uv >= vec2f(0.0));
  }
  return clamp((uv * 0.5 + 0.5) * 4.0, vec2f(0.0), vec2f(3.99999));
}
fn scgi_support_identity_lane(lane: u32) -> bool {
  // Exact representative identity still retains meshlet and primitive. Spatial
  // transport may cross them, but never lineage/geometry/material/deformation.
  return lane < 12u && lane != 8u;
}
fn scgi_inside_cascade(position: vec3f, focus: vec3f, scale: f32, resolution: u32) -> bool {
  let radius = scale * (f32(resolution) * 0.5 - 0.5);
  let delta = position - focus;
  return dot(delta, delta) < radius * radius;
}
`;
