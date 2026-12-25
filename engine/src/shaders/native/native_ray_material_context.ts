/** Private per-ray material inputs; not an application camera or public material ABI.
 * A direction always points from the actual surface toward the origin of that ray.
 * The geometric normal is the authored instance triangle winding (not face-forwarded
 * shading normal); front is 1 when that normal faces the ray, otherwise 0. */
export const RAY_MATERIAL_INPUT = Object.freeze({
  outgoing: "_eeRayOutgoing",
  geometricNormal: "_eeRayGeometricNormal",
  front: "_eeRayFront",
  /** Actual primary camera visibility, not the location/direction of a world ray. */
  primary: "_eeRayPrimary",
} as const);
export const RAY_MATERIAL_INPUT_NAMES: readonly string[] = Object.freeze(Object.values(RAY_MATERIAL_INPUT));

export const NATIVE_PRIMARY_RAY_CONTEXT_WGSL = /* wgsl */ `
fn native_primary_ray_outgoing(camera: vec3f, position: vec3f, clip_from_world: mat4x4f, view: mat4x4f) -> vec3f {
  // clip.w varies with world position for perspective, but not orthographic.
  // The orthographic ray direction is the view's +Z axis, not camera - point.
  let gradient = vec3f(clip_from_world[0].w, clip_from_world[1].w, clip_from_world[2].w);
  let same_ray = select(vec3f(view[0].z, view[1].z, view[2].z), camera - position, dot(gradient, gradient) > 1.0e-20);
  return normalize(same_ray);
}
`;
