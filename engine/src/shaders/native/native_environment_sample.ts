import { OCTAHEDRAL_MAPPING_WGSL } from "../environment_ibl.js";

/** Filtered publications use folded-gutter hardware bilinear atlases. Square
 * raw radiance consumers retain exact f32 four-load interpolation. */
export const NATIVE_ENVIRONMENT_SAMPLE_WGSL = /* wgsl */ `
${OCTAHEDRAL_MAPPING_WGSL}
fn native_environment_max_mip(source: texture_2d<f32>) -> u32 {
  if (textureDimensions(source).x == textureDimensions(source).y) {
    return textureNumLevels(source) - 1u;
  }
  return u32(floor(log2(f32(textureDimensions(source).x - 2u))));
}
fn sample_native_environment_atlas_mip(source: texture_2d<f32>, filtering: sampler,
  direction: vec3f, level: u32) -> vec3f {
  let extent = textureDimensions(source);
  if (extent.x == extent.y) {
    return sample_native_environment_mip(source, direction, level);
  }
  let base_size = extent.x - 2u;
  var origin = 0u;
  for (var mip = 0u; mip < level; mip++) {
    origin += max(1u, base_size >> mip) + 2u;
  }
  let size = max(1u, base_size >> level);
  let coordinate = (oct_encode(direction) * f32(size) + vec2f(1.0, f32(origin + 1u))) / vec2f(extent);
  return textureSampleLevel(source, filtering, coordinate, 0.0).rgb;
}
fn sample_native_environment_atlas(source: texture_2d<f32>, filtering: sampler,
  direction: vec3f, roughness: f32) -> vec3f {
  let extent = textureDimensions(source);
  if (extent.x == extent.y) {
    return sample_native_environment(source, direction, roughness);
  }
  let base_size = extent.x - 2u;
  let maximum = u32(floor(log2(f32(base_size))));
  let perceptual = clamp(roughness, 0.0, 1.0);
  let lod = perceptual * (2.0 - perceptual) * f32(maximum);
  let lower = u32(floor(lod));
  let frac = lod - f32(lower);
  let oct = oct_encode(direction);
  var origin = 0u;
  for (var mip = 0u; mip < lower; mip++) {
    origin += max(1u, base_size >> mip) + 2u;
  }
  let size0 = max(1u, base_size >> lower);
  let inv_extent = vec2f(1.0) / vec2f(extent);
  let coord0 = (oct * f32(size0) + vec2f(1.0, f32(origin + 1u))) * inv_extent;
  let sample0 = textureSampleLevel(source, filtering, coord0, 0.0).rgb;
  if (lower >= maximum || frac <= 1.0e-4) {
    return sample0;
  }
  let origin1 = origin + size0 + 2u;
  let size1 = max(1u, base_size >> (lower + 1u));
  let coord1 = (oct * f32(size1) + vec2f(1.0, f32(origin1 + 1u))) * inv_extent;
  let sample1 = textureSampleLevel(source, filtering, coord1, 0.0).rgb;
  return mix(sample0, sample1, frac);
}
fn native_oct_neighbor(position: vec2i, size: i32) -> vec2i {
  let negative = position < vec2i(0);
  let positive = position >= vec2i(size);
  let outside = position != clamp(position, vec2i(0), vec2i(size - 1));
  let wrapped = position + select(vec2i(0), vec2i(size), negative) -
    select(vec2i(0), vec2i(size), positive);
  // At size==1 all addresses map to zero even though the original integer
  // division counts the negative boundary twice. No identity is truncated.
  return select(wrapped, vec2i(size - 1) - wrapped, outside.x != outside.y);
}

fn sample_native_environment_mip(
  source: texture_2d<f32>,
  direction: vec3f,
  level: u32
) -> vec3f {
  let size = textureDimensions(source, i32(level)).x;
  let uv = oct_encode(direction);
  let texel = fma(uv, vec2f(f32(size)), vec2f(-0.5));
  let lower = vec2i(floor(texel));
  let weights = bilinear_weights(fract(texel));
  let a = native_oct_neighbor(lower, i32(size));
  let b = native_oct_neighbor(lower + vec2i(1, 0), i32(size));
  let c = native_oct_neighbor(lower + vec2i(0, 1), i32(size));
  let d = native_oct_neighbor(lower + vec2i(1, 1), i32(size));
  return (textureLoad(source, a, i32(level)) * weights.x +
    textureLoad(source, b, i32(level)) * weights.y +
    textureLoad(source, c, i32(level)) * weights.z +
    textureLoad(source, d, i32(level)) * weights.w).rgb;
}

fn sample_native_environment(
  source: texture_2d<f32>,
  direction: vec3f,
  roughness: f32
) -> vec3f {
  let max_mip = textureNumLevels(source) - 1u;
  let perceptual = clamp(roughness, 0.0, 1.0);
  let lod = perceptual * (2.0 - perceptual) * f32(max_mip);
  let lower = u32(floor(lod));
  let upper = min(lower + 1u, max_mip);
  let a = sample_native_environment_mip(source, direction, lower);
  let b = sample_native_environment_mip(source, direction, upper);
  return mix(a, b, fract(lod));
}
`;
