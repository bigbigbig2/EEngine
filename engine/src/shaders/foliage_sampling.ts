/** EA FastNoise 2cf53e4b BSD-3-Clause asset, used with its documented tiled
 * screen/time addressing. Layer offsets are local integration: overlapping
 * primitives must not share one threshold. No filtered lookup or extra CDF. */
export const FOLIAGE_FAST_SAMPLING_WGSL = /* wgsl */ `
fn foliage_fast_threshold(pixel: vec2u, seed: u32, cluster: u32, primitive: u32, frame: u32) -> f32 {
  let layer_seed = alpha_hash_instance_seed(seed ^ cluster, primitive);
  let offset = vec2u(layer_seed & 127u, (layer_seed >> 7u) & 127u);
  let noise_pixel = (pixel + offset) & vec2u(127u);
  let phase = (frame + (layer_seed >> 14u)) & 31u;
  // Decode the donor's 8-bit scalar at bin centers, with no interpolation.
  return (textureLoad(foliage_noise, vec2i(noise_pixel), i32(phase), 0).r * 255.0 + 0.5) / 256.0;
}
`;
