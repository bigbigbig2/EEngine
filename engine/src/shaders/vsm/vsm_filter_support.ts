export const VSM_FILTER_SUPPORT_WGSL = /* wgsl */ `
fn vsm_minimum_filter_world(texel: f32) -> f32 {
  let spacing = 0.015 + (texel - 0.00390625) * (0.035 - 0.015) / (0.022949219 - 0.00390625);
  return max(spacing * 0.5, texel * 3.0) + texel * 2.0;
}

fn vsm_pcss_receiver_distance(light_z: f32, projection: vec4f) -> f32 {
  return max(projection.x - light_z, projection.y);
}

fn vsm_pcss_blur(gap_world: f32, light_z: f32, light_size: f32, projection: vec4f) -> f32 {
  return max(max(gap_world, 0.0) * light_size / vsm_pcss_receiver_distance(light_z, projection), 0.5);
}
`;
