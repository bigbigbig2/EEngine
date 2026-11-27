export const GI_PROBE_CLEARANCE_OCTANTS = 8;
export const GI_PROBE_CLEARANCE_BYTES = GI_PROBE_CLEARANCE_OCTANTS * 16;

export const GI_CLEARANCE_LOOKUP_WGSL = /* wgsl */ `
fn gi_clearance_octant(delta: vec3f) -> u32 {
  let side = vec3u(delta < vec3f(0.0));
  return side.x | (side.y << 1u) | (side.z << 2u);
}

fn gi_clearance_contains(extent: vec4f, delta: vec3f) -> bool {
  return extent.w > 0.0 && all(abs(delta) < extent.xyz);
}
`;
