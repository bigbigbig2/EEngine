import { DIRECTXTEX_BC7_TABLES_WGSL } from "./directxtex_bc7.js";

/** BC4/5 UNORM and all eight BC7 modes. DirectXTex BC4BC5.cpp and BC6HBC7.cpp,
 * MIT, revision 368b2d89c2278fd59bec49b04abb1159183ce1ab. The BC7 tables are shared with the encoder. */
export const PORTABLE_BC_DECODE_WGSL = /* wgsl */ `
${DIRECTXTEX_BC7_TABLES_WGSL}

fn bc_take(block: vec4u, cursor: ptr<function, u32>, width: u32) -> u32 {
  if (width == 0u) {
    return 0u;
  }
  let start = *cursor;
  *cursor = start + width;
  let word = start >> 5u;
  let shift = start & 31u;
  var bits = block[word] >> shift;
  if (shift + width > 32u) {
    bits |= block[word + 1u] << (32u - shift);
  }
  return bits & ((1u << width) - 1u);
}

fn bc4_decode(block: vec2u, texel: u32) -> f32 {
  let a = block.x & 255u;
  let b = (block.x >> 8u) & 255u;
  var cursor = 16u + texel * 3u;
  let index = bc_take(vec4u(block, 0u, 0u), &cursor, 3u);
  if (index < 2u) {
    return f32(select(a, b, index == 1u)) / 255.0;
  }
  let k = index - 1u;
  if (a > b) {
    return f32(a * (7u - k) + b * k) / (7.0 * 255.0);
  }
  if (index >= 6u) {
    return f32(index - 6u);
  }
  return f32(a * (5u - k) + b * k) / (5.0 * 255.0);
}

fn bc7_decode(block: vec4u, texel: u32) -> vec4f {
  let mode = min(firstTrailingBit((block.x & 255u) | 256u), 8u);
  if (mode >= 8u) {
    return vec4f(0.0);
  }
  let subsets = array<u32, 8>(3u, 2u, 3u, 2u, 1u, 1u, 1u, 2u)[mode];
  let shape_bits = array<u32, 8>(4u, 6u, 6u, 6u, 0u, 0u, 0u, 6u)[mode];
  let p_bits = array<u32, 8>(6u, 2u, 0u, 4u, 0u, 0u, 2u, 4u)[mode];
  let rgb_bits = array<u32, 8>(4u, 6u, 5u, 7u, 5u, 7u, 7u, 5u)[mode];
  let alpha_bits = array<u32, 8>(0u, 0u, 0u, 0u, 6u, 8u, 7u, 5u)[mode];
  let index_bits = array<u32, 8>(3u, 3u, 2u, 2u, 2u, 2u, 4u, 2u)[mode];
  let alpha_index_bits = array<u32, 8>(0u, 0u, 0u, 0u, 3u, 2u, 0u, 0u)[mode];
  var cursor = mode + 1u;
  let rotation = bc_take(block, &cursor, select(0u, 2u, mode == 4u || mode == 5u));
  let swap_indices = bc_take(block, &cursor, select(0u, 1u, mode == 4u)) != 0u;
  let shape = bc_take(block, &cursor, shape_bits);
  var subset = 0u;
  var anchors = vec2u(0u);
  if (subsets == 2u) {
    subset = (candidateSectionBit[shape] >> texel) & 1u;
    anchors = candidateFixUpIndex1D[shape];
  } else if (subsets == 3u) {
    subset = (candidateSectionBit2[shape] >> (texel * 2u)) & 3u;
    anchors = candidateFixUpIndex1D[64u + shape];
  }
  let endpoint_count = subsets * 2u;
  var endpoint_a = vec4u(255u);
  var endpoint_b = vec4u(255u);
  for (var channel = 0u; channel < 4u; channel++) {
    let bits = select(rgb_bits, alpha_bits, channel == 3u);
    if (bits == 0u) {
      continue;
    }
    var endpoint_pos = cursor + subset * 2u * bits;
    var a = bc_take(block, &endpoint_pos, bits);
    var b = bc_take(block, &endpoint_pos, bits);
    if (p_bits != 0u) {
      let p_start = mode + 1u + shape_bits + endpoint_count * (3u * rgb_bits + alpha_bits);
      var p_a = p_start + subset * 2u * p_bits / endpoint_count;
      var p_b = p_start + (subset * 2u + 1u) * p_bits / endpoint_count;
      a = a * 2u + bc_take(block, &p_a, 1u);
      b = b * 2u + bc_take(block, &p_b, 1u);
    }
    let expanded = bits + select(0u, 1u, p_bits != 0u);
    a <<= 8u - expanded;
    b <<= 8u - expanded;
    endpoint_a[channel] = a | (a >> expanded);
    endpoint_b[channel] = b | (b >> expanded);
    cursor += endpoint_count * bits;
  }
  let omit = u32(texel > 0u) + u32(anchors.x > 0u && texel > anchors.x) + u32(anchors.y > 0u && texel > anchors.y);
  let anchor = texel == 0u || texel == anchors.x || texel == anchors.y;
  var index_pos = cursor + p_bits + texel * index_bits - omit;
  let index = bc_take(block, &index_pos, index_bits - u32(anchor));
  let first_weight = aWeight[4u - index_bits][index];
  var color_weight = first_weight;
  var alpha_weight = first_weight;
  if (alpha_index_bits != 0u) {
    var alpha_pos = cursor + p_bits + 16u * index_bits - subsets + texel * alpha_index_bits - u32(texel > 0u);
    let alpha_index = bc_take(block, &alpha_pos, alpha_index_bits - u32(texel == 0u));
    let second_weight = aWeight[4u - alpha_index_bits][alpha_index];
    color_weight = select(first_weight, second_weight, swap_indices);
    alpha_weight = select(second_weight, first_weight, swap_indices);
  }
  let weights = vec4u(vec3u(color_weight), alpha_weight);
  var result = (endpoint_a * (vec4u(64u) - weights) + endpoint_b * weights + vec4u(32u)) >> vec4u(6u);
  if (rotation > 0u) {
    let previous_alpha = result.a;
    result.a = result[rotation - 1u];
    result[rotation - 1u] = previous_alpha;
  }
  return vec4f(result) / 255.0;
}
`;
