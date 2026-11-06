/** FrameGraph transient guide: 16 B resolve data + 16 B spatial data per cell.
 * Spatial: selector-relative plane offset bits (unnormalized decoded oct normal),
 * oct snorm16 normal, instance slot, representative xy16.
 * Resolve: world xyz + padding. No material attributes or history. */
export const VSM_RECEIVER_GUIDE_BYTES = 32;
export const VSM_RECEIVER_GUIDE_WGSL = /* wgsl */ `
fn vsm_pack_normal(normal: vec3f) -> u32 {
  var oct = normal.xy / (abs(normal.x) + abs(normal.y) + abs(normal.z));
  if (normal.z < 0.0) {
    oct = (vec2f(1.0) - abs(oct.yx)) * select(vec2f(-1.0), vec2f(1.0), oct >= vec2f(0.0));
  }
  return pack2x16snorm(oct);
}
fn vsm_unpack_plane_normal(packed: u32) -> vec3f {
  let oct = unpack2x16snorm(packed);
  var normal = vec3f(oct, 1.0 - abs(oct.x) - abs(oct.y));
  let fold = max(-normal.z, 0.0);
  normal.x += select(fold, -fold, normal.x >= 0.0);
  normal.y += select(fold, -fold, normal.y >= 0.0);
  return normal;
}
fn vsm_unpack_normal(packed: u32) -> vec3f {
  return normalize(vsm_unpack_plane_normal(packed));
}
`;
