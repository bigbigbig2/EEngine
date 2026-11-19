/** Shared CPU/WGSL directional projection layout. Mips are semantic, not planes. */
export const VSM_MAX_CLIP_LEVELS = 16;
export const VSM_PAGE_SIZE = 64;
export const VSM_BORDER = 4;
export const VSM_DIMENSIONS_WORD = 16 + VSM_MAX_CLIP_LEVELS * 4;
export const VSM_CONTROL_WORD = VSM_DIMENSIONS_WORD + 4;
export const VSM_PARAMETERS_WORD = VSM_CONTROL_WORD + 4;
export const VSM_DEPTH_RANGE_BYTE_OFFSET = (VSM_PARAMETERS_WORD + 4) * 4;
export const VSM_IDENTITY_BYTE_OFFSET = VSM_DEPTH_RANGE_BYTE_OFFSET + 16;
export const VSM_SELECTOR_WORD = VSM_IDENTITY_BYTE_OFFSET / 4 + 4;
export const VSM_FOOTPRINT_WORD = VSM_SELECTOR_WORD + 4;
export const VSM_CASTER_BOUNDS_BYTE_OFFSET = (VSM_FOOTPRINT_WORD + 4) * 4;
export const VSM_PCSS_PROJECTION_WORD = VSM_CASTER_BOUNDS_BYTE_OFFSET / 4 + 4;
export const VSM_CASTER_DEPTH_BYTE_OFFSET = (VSM_PCSS_PROJECTION_WORD + 4) * 4;
export const VSM_PROJECTION_CONSTANT_BYTES = VSM_CASTER_DEPTH_BYTE_OFFSET + 16;
export const VSM_SPATIAL_HEADER_WORDS = 4;
export const VSM_SPATIAL_VALID = 4;
export const VSM_SPATIAL_EMPTY_DEPTH = 1;
export const VSM_SPATIAL_EMPTY_FILTER = 2;
export const VSM_RESIDENCY_CONSTANT_BYTES = 48 + VSM_MAX_CLIP_LEVELS * 16;
export const VSM_SHADOW_DOMAIN_HEADER_BYTES = 512;
export const VSM_SHADOW_DOMAIN_CONSTANT_BYTES = (VSM_DIMENSIONS_WORD + 4) * 4;
export const VSM_RECEIVER_DESCRIPTOR_REFERENCES = VSM_MAX_CLIP_LEVELS * 2;
export const VSM_DEPTH_DEFERRAL_WGSL = /* wgsl */ `
fn vsm_ordered_depth(depth: f32) -> u32 {
  let bits = bitcast<u32>(depth);
  return bits ^ select(0x80000000u, 0xffffffffu, (bits & 0x80000000u) != 0u);
}
fn vsm_decode_ordered_depth(ordered: u32) -> f32 {
  return bitcast<f32>(ordered ^ select(0xffffffffu, 0x80000000u, (ordered & 0x80000000u) != 0u));
}
`;
