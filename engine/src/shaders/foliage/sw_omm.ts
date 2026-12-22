/**
 * Card G.5: Shared WGSL Sparse-Indexed N=3 (64-Subtriangle) 2-Bit Software Opacity Micromap (SW-OMM).
 *
 * Consumed by `Merged-CWBVH-8` (`H/M5`), `VSM 2.0` (`H2`), and foliage validation oracles.
 * - Branchless 7-ALU barycentric-to-subtriangle bijection (`0..63`).
 * - Single-`countOneBits` O(1) sparse block lookup (`12 B / 32 tris` chunk header + `16 B` only on
 *   `Mixed` alpha-edge triangles; `0 B` for pure opaque meshes).
 */
import {
  SW_OMM_BLOCK_WORDS,
  SW_OMM_CHUNK_HEADER_WORDS,
  SW_OMM_HEADER_WORDS,
  SW_OMM_SUB_STATE,
  SW_OMM_TRI_STATE
} from "../../geometry/SparseOpacityMicromap.js";

export const SW_OMM_N3_WGSL = /* wgsl */ `
const SW_OMM_TRI_TRANSPARENT: u32 = ${SW_OMM_TRI_STATE.Transparent}u;
const SW_OMM_TRI_OPAQUE: u32 = ${SW_OMM_TRI_STATE.Opaque}u;
const SW_OMM_TRI_MIXED: u32 = ${SW_OMM_TRI_STATE.Mixed}u;
const SW_OMM_TRI_UNKNOWN: u32 = ${SW_OMM_TRI_STATE.Unknown}u;

const SW_OMM_STATE_TRANSPARENT: u32 = ${SW_OMM_SUB_STATE.Transparent}u;
const SW_OMM_STATE_OPAQUE: u32 = ${SW_OMM_SUB_STATE.Opaque}u;
const SW_OMM_STATE_UNKNOWN_TRANSPARENT: u32 = ${SW_OMM_SUB_STATE.UnknownTransparent}u;
const SW_OMM_STATE_UNKNOWN_OPAQUE: u32 = ${SW_OMM_SUB_STATE.UnknownOpaque}u;

// Exact 7-ALU branchless bijection mapping barycentric (u, v) -> equal-area N=3 sub-triangle index [0..63].
fn sw_omm_bary_to_subtri_n3(bary_u: f32, bary_v: f32) -> u32 {
  let su = clamp(bary_u * 8.0, 0.0, 7.9999);
  let sv = clamp(bary_v * 8.0, 0.0, 7.9999);
  let r = u32(su);
  let c = min(u32(sv), 7u - r);
  let upper = select(0u, 1u, (fract(su) + fract(sv)) > 1.0 && (r + c) < 7u);
  return r * (16u - r) + (c << 1u) + upper;
}

// Evaluates sparse-indexed N=3 SW-OMM for (tri_idx, bary_u, bary_v) inside a storage buffer starting at base_word.
// Returns SW_OMM_STATE_TRANSPARENT (0 = skip VT, miss), SW_OMM_STATE_OPAQUE (1 = skip VT, hit),
// or SW_OMM_STATE_UNKNOWN_* (2/3 = fallback to exact VT alpha test).
fn sw_omm_eval_tri_n3(
  omm_buf: ptr<storage, array<u32>, read>,
  base_word: u32,
  tri_idx: u32,
  bary_u: f32,
  bary_v: f32
) -> u32 {
  let tri_count = (*omm_buf)[base_word];
  if (tri_idx >= tri_count) {
    return SW_OMM_STATE_UNKNOWN_OPAQUE;
  }
  let mixed_offset = (*omm_buf)[base_word + 3u];
  let chunk_base = base_word + ${SW_OMM_HEADER_WORDS}u + (tri_idx >> 5u) * ${SW_OMM_CHUNK_HEADER_WORDS}u;
  let bit = tri_idx & 31u;
  let mixed_base = (*omm_buf)[chunk_base];
  let lo_mask = (*omm_buf)[chunk_base + 1u];
  let hi_mask = (*omm_buf)[chunk_base + 2u];
  let tri_state = ((lo_mask >> bit) & 1u) | (((hi_mask >> bit) & 1u) << 1u);
  if (tri_state == SW_OMM_TRI_TRANSPARENT) {
    return SW_OMM_STATE_TRANSPARENT;
  }
  if (tri_state == SW_OMM_TRI_OPAQUE) {
    return SW_OMM_STATE_OPAQUE;
  }
  if (tri_state != SW_OMM_TRI_MIXED) {
    return SW_OMM_STATE_UNKNOWN_OPAQUE;
  }
  let prefix_mask = select((1u << bit) - 1u, 0u, bit == 0u);
  let rank = countOneBits((hi_mask & ~lo_mask) & prefix_mask);
  let block_word = base_word + mixed_offset + (mixed_base + rank) * ${SW_OMM_BLOCK_WORDS}u;
  let sub_idx = sw_omm_bary_to_subtri_n3(bary_u, bary_v);
  let packed = (*omm_buf)[block_word + (sub_idx >> 4u)];
  return (packed >> ((sub_idx & 15u) << 1u)) & 3u;
}

// Helper for general optical Beer-Lambert + double-interface Schlick Fresnel transmission (Card G.5 -> H/M5 & H2).
// Consumes per-material general (ior, sigma_a) with zero primitive-radius hardcoding.
fn optical_medium_transmittance_rgb(
  ior: f32,
  sigma_a: vec3f,
  cos_theta: f32,
  path_length_m: f32
) -> vec3f {
  let eta = max(ior, 1.0);
  let r0_s = (eta - 1.0) / (eta + 1.0);
  let r0 = r0_s * r0_s;
  let one_minus_c = 1.0 - clamp(abs(cos_theta), 0.0, 1.0);
  let om2 = one_minus_c * one_minus_c;
  let fresnel = r0 + (1.0 - r0) * (om2 * om2 * one_minus_c);
  // Two-interface Fresnel transmission: (1 - F)^2, multiplied by Beer-Lambert exp(-sigma_a * d).
  let t_iface = max(1.0 - fresnel, 0.0);
  let beer = exp(-max(sigma_a, vec3f(0.0)) * max(path_length_m, 0.0));
  return beer * (t_iface * t_iface);
}
`;

/**
 * Extension-free WGSL `N=3 SW-OMM` evaluator bound directly to a named `var<storage, read>`
 * buffer (avoids `unrestricted_pointer_parameters` so production WebGPU pipelines remain 100% portable).
 */
export function swOmmEvalTriN3ForBufferWgsl(
  bufferIdent: string,
  fnName = "sw_omm_eval_tri_n3_buf"
): string {
  return swOmmEvalTriN3ForWordsWgsl(fnName, `
fn sw_omm_word_at(index: u32) -> u32 { return ${bufferIdent}[index]; }
fn sw_omm_word_count() -> u32 { return arrayLength(&${bufferIdent}); }
`);
}

export function swOmmEvalTriN3ForWordsWgsl(fnName: string, wordAccessor = ""): string {
  return /* wgsl */ `
${wordAccessor}
const SW_OMM_TRI_TRANSPARENT: u32 = ${SW_OMM_TRI_STATE.Transparent}u;
const SW_OMM_TRI_OPAQUE: u32 = ${SW_OMM_TRI_STATE.Opaque}u;
const SW_OMM_TRI_MIXED: u32 = ${SW_OMM_TRI_STATE.Mixed}u;
const SW_OMM_TRI_UNKNOWN: u32 = ${SW_OMM_TRI_STATE.Unknown}u;

const SW_OMM_STATE_TRANSPARENT: u32 = ${SW_OMM_SUB_STATE.Transparent}u;
const SW_OMM_STATE_OPAQUE: u32 = ${SW_OMM_SUB_STATE.Opaque}u;
const SW_OMM_STATE_UNKNOWN_TRANSPARENT: u32 = ${SW_OMM_SUB_STATE.UnknownTransparent}u;
const SW_OMM_STATE_UNKNOWN_OPAQUE: u32 = ${SW_OMM_SUB_STATE.UnknownOpaque}u;

fn sw_omm_bary_to_subtri_n3(bary_u: f32, bary_v: f32) -> u32 {
  let su = clamp(bary_u * 8.0, 0.0, 7.9999);
  let sv = clamp(bary_v * 8.0, 0.0, 7.9999);
  let r = u32(su);
  let c = min(u32(sv), 7u - r);
  let upper = select(0u, 1u, (fract(su) + fract(sv)) > 1.0 && (r + c) < 7u);
  return r * (16u - r) + (c << 1u) + upper;
}

fn ${fnName}(base_word: u32, tri_idx: u32, bary_u: f32, bary_v: f32) -> u32 {
  let word_count = sw_omm_word_count();
  if (word_count < 4u || base_word > word_count - 4u) {
    return SW_OMM_STATE_UNKNOWN_OPAQUE;
  }
  let tri_count = sw_omm_word_at(base_word);
  if (tri_idx >= tri_count) {
    return SW_OMM_STATE_UNKNOWN_OPAQUE;
  }
  let mixed_offset = sw_omm_word_at(base_word + 3u);
  let chunk_offset = ${SW_OMM_HEADER_WORDS}u + (tri_idx >> 5u) * ${SW_OMM_CHUNK_HEADER_WORDS}u;
  if (chunk_offset > word_count - base_word - 3u) {
    return SW_OMM_STATE_UNKNOWN_OPAQUE;
  }
  let chunk_base = base_word + chunk_offset;
  let bit = tri_idx & 31u;
  let mixed_base = sw_omm_word_at(chunk_base);
  let lo_mask = sw_omm_word_at(chunk_base + 1u);
  let hi_mask = sw_omm_word_at(chunk_base + 2u);
  let tri_state = ((lo_mask >> bit) & 1u) | (((hi_mask >> bit) & 1u) << 1u);
  if (tri_state == SW_OMM_TRI_TRANSPARENT) {
    return SW_OMM_STATE_TRANSPARENT;
  }
  if (tri_state == SW_OMM_TRI_OPAQUE) {
    return SW_OMM_STATE_OPAQUE;
  }
  if (tri_state != SW_OMM_TRI_MIXED) {
    return SW_OMM_STATE_UNKNOWN_OPAQUE;
  }
  let prefix_mask = select((1u << bit) - 1u, 0u, bit == 0u);
  let rank = countOneBits((hi_mask & ~lo_mask) & prefix_mask);
  let block = mixed_base + rank;
  if (mixed_offset > word_count - base_word || block < mixed_base ||
      block >= (word_count - base_word - mixed_offset) / ${SW_OMM_BLOCK_WORDS}u) {
    return SW_OMM_STATE_UNKNOWN_OPAQUE;
  }
  let block_word = base_word + mixed_offset + block * ${SW_OMM_BLOCK_WORDS}u;
  let sub_idx = sw_omm_bary_to_subtri_n3(bary_u, bary_v);
  let packed = sw_omm_word_at(block_word + (sub_idx >> 4u));
  return (packed >> ((sub_idx & 15u) << 1u)) & 3u;
}
`;
}
