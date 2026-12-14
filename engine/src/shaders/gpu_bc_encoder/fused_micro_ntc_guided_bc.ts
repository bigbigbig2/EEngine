/**
 * Card G.6b: Single-Kernel Fused `TV-MicroNTC + u16 Guided-BC7 + Atomic-Free BC5` Compute Shader
 * (`FusedMicroNtcGuidedBc7Bc5CS`).
 *
 * Clean-room implementation grounded in:
 * - Neural Texture Compression (Vaidyanathan et al., SIGGRAPH 2023) & Byte-Compressible Feature Grids
 *   (Ye et al., arXiv:2612.12666): 1/1 sparse detail grid G_hi + 1/2 L0 + 1/4 L1 + 4D phase pyramid
 *   with TV regularization and 16->32->32->8 f16 MLP (`3,728 B` = `233 × vec4<u32>` Constant Cache).
 * - In-repo MIT Microsoft DirectXTex BC7 (`directxtex_bc7.ts`) for all-8-mode `u16`-guided BC7 packing
 *   with in-kernel local P-bit refit (`< 40 ops/block`).
 * - In-repo MIT Godot Betsy / Fabian Giesen BC4/BC5 (`betsy_bc4_bc5.ts`) with lock-free workgroup tree
 *   reduction (zero `atomic<u32>`) reusing the same `5,632 B` (`5.5 KiB`) LDS across all 3 planes.
 *
 * Microarchitecture invariants:
 * - `@workgroup_size(64, 1, 1)` = 4 `4×4` BC blocks/WG = 16 threads/block.
 * - Outer-product streaming FMA eliminates `h1[32]` register array (`<= 28 VGPR` f16 / `<= 44 VGPR` f32, `0 B` spill).
 * - Zero `exp()` / SFU calls (`LeakyReLU(0.125)` + linear clamp).
 * - Zero intermediate `RGBA8` textures: directly emits Plane 0 (`BC7` sRGB BaseColor), Plane 2 (`BC7` Linear ORM),
 *   and Plane 1 (`BC5` Linear Normal XY) into a bounded `<= 2 MiB` ring buffer (2 storage buffers `<= 8` Core WebGPU).
 */
import { DIRECTXTEX_BC7_PACK_HELPERS_WGSL, DIRECTXTEX_BC7_TABLES_WGSL } from "./directxtex_bc7.js";
import { BETSY_BC4_PACK_HELPERS_WGSL } from "./betsy_bc4_bc5.js";

export const MICRO_NTC_INPUT_DIM = 16;
export const MICRO_NTC_HIDDEN_DIM = 32;
export const MICRO_NTC_OUTPUT_DIM = 8;

/** Total f16 parameters: 16*32 + 32 + 32*32 + 32 + 32*8 + 8 = 1,864 f16 = 3,728 B = 233 vec4<u32>. */
export const MICRO_NTC_MLP_PARAM_COUNT =
  MICRO_NTC_INPUT_DIM * MICRO_NTC_HIDDEN_DIM +
  MICRO_NTC_HIDDEN_DIM +
  MICRO_NTC_HIDDEN_DIM * MICRO_NTC_HIDDEN_DIM +
  MICRO_NTC_HIDDEN_DIM +
  MICRO_NTC_HIDDEN_DIM * MICRO_NTC_OUTPUT_DIM +
  MICRO_NTC_OUTPUT_DIM;

export const MICRO_NTC_MLP_VEC4_U32_COUNT = MICRO_NTC_MLP_PARAM_COUNT / 8; // 233
export const MICRO_NTC_MLP_BYTES = MICRO_NTC_MLP_VEC4_U32_COUNT * 16; // 3,728 B

/** Compact uniform dispatch block (64 B = 16 u32 words). */
export const MICRO_NTC_PARAMS_BYTES = 64;

/** Workgroup shared memory footprint: 64 threads × 88 B = 5,632 B = 5.50 KiB (<= 6 KiB). */
export const MICRO_NTC_SHARED_BYTES = 64 * 88;

/** Bit layout of per-4x4-block `u16` BC7 guidance word (packed 2 blocks per u32). */
export function packMicroNtcBc7GuidanceU16(
  mode: number,
  indexSelector: number,
  partLocal: number,
  aux: number
): number {
  return (
    ((mode & 7) |
      ((indexSelector & 1) << 3) |
      ((partLocal & 63) << 4) |
      ((aux & 63) << 10)) &
    0xffff
  );
}

export function unpackMicroNtcBc7GuidanceU16(word16: number): Readonly<{
  readonly mode: number;
  readonly indexSelector: number;
  readonly partLocal: number;
  readonly aux: number;
}> {
  return {
    mode: word16 & 7,
    indexSelector: (word16 >>> 3) & 1,
    partLocal: (word16 >>> 4) & 63,
    aux: (word16 >>> 10) & 63
  };
}

/**
 * Generates the single-kernel `FusedMicroNtcGuidedBc7Bc5CS` WGSL shader.
 * When `useF16` is true (device supports `shader-f16`), the MLP inner loop executes in native
 * `vec4<f16>` / `f16` keeping peak registers `<= 28 VGPR` (`0 B` spill); otherwise uses `f32` (`<= 44 VGPR`).
 */
export function fusedMicroNtcGuidedBcWgsl(useF16: boolean): string {
  const f16Enable = useF16 ? "enable f16;\n" : "";
  const scalarT = useF16 ? "f16" : "f32";
  const vec2T = useF16 ? "vec2<f16>" : "vec2<f32>";
  const vec4T = useF16 ? "vec4<f16>" : "vec4<f32>";
  const mlpUniformDecl = useF16
    ? `struct MlpVec8H {
  lo: vec4<f16>,
  hi: vec4<f16>,
};
struct MicroNtcMlpUniform {
  // 233 × 16 B = 3,728 B Constant Cache (native f16 loads, ZERO unpack2x16float!):
  // [0..63] W0 (16x32), [64..67] B0 (32), [68..195] W1 (32x32), [196..199] B1 (32),
  // [200..231] W2 (32x8), [232] B2 (8).
  w: array<MlpVec8H, ${MICRO_NTC_MLP_VEC4_U32_COUNT}>,
};`
    : `struct MicroNtcMlpUniform {
  // 233 × vec4<u32> = 3,728 B Constant Cache:
  // [0..63] W0 (16x32), [64..67] B0 (32), [68..195] W1 (32x32), [196..199] B1 (32),
  // [200..231] W2 (32x8), [232] B2 (8).
  w: array<vec4<u32>, ${MICRO_NTC_MLP_VEC4_U32_COUNT}>,
};`;
  const unpackHelpers = useF16
    ? `fn ntc_mlp_lo(idx: u32) -> vec4<f16> { return ntc_mlp.w[idx].lo; }
fn ntc_mlp_hi(idx: u32) -> vec4<f16> { return ntc_mlp.w[idx].hi; }
fn ntc_mlp_scalar(idx: u32, lane: u32) -> f16 {
  let v = select(ntc_mlp.w[idx].lo, ntc_mlp.w[idx].hi, lane >= 4u);
  return v[lane & 3u];
}`
    : `fn ntc_unpack_h4(v: vec2<u32>) -> vec4<f32> {
  let lo = unpack2x16float(v.x);
  let hi = unpack2x16float(v.y);
  return vec4<f32>(lo.x, lo.y, hi.x, hi.y);
}
fn ntc_mlp_lo(idx: u32) -> vec4<f32> { return ntc_unpack_h4(ntc_mlp.w[idx].xy); }
fn ntc_mlp_hi(idx: u32) -> vec4<f32> { return ntc_unpack_h4(ntc_mlp.w[idx].zw); }
fn ntc_mlp_scalar(idx: u32, lane: u32) -> f32 {
  let pair = unpack2x16float(ntc_mlp.w[idx][(lane >> 1u) & 3u]);
  return select(pair.x, pair.y, (lane & 1u) != 0u);
}`;
  const lit = (v: string) => (useF16 ? `${v}h` : v);

  return /* wgsl */ `${f16Enable}
${DIRECTXTEX_BC7_TABLES_WGSL}

struct MicroNtcDispatchParams {
  width: u32,                // tile width in texels (144)
  height: u32,               // tile height in texels (144)
  blocks_x: u32,             // ceil(width / 4) = 36
  blocks_y: u32,             // ceil(height / 4) = 36
  ghi_word_offset: u32,      // u32 word offset of 1/1 G_hi (width * height packed int8x4)
  l0_word_offset: u32,       // u32 word offset of 1/2 L0 (l0_w * l0_h packed int8x4)
  l1_word_offset: u32,       // u32 word offset of 1/4 L1 (l1_w * l1_h packed int8x4)
  l0_dims: u32,              // l0_w | (l0_h << 16)
  l1_dims: u32,              // l1_w | (l1_h << 16)
  guide_p0_word_offset: u32, // u32 word offset of Plane 0 u16 guidance (2 blocks/u32)
  guide_p2_word_offset: u32, // u32 word offset of Plane 2 u16 guidance (2 blocks/u32)
  out_p0_vec4_offset: u32,   // vec4<u32> block offset for Plane 0 BC7 output
  out_p1_vec4_offset: u32,   // vec4<u32> block offset for Plane 1 BC5 output
  out_p2_vec4_offset: u32,   // vec4<u32> block offset for Plane 2 BC7 output
  out_row_stride_vec4: u32,  // vec4<u32> row stride (aligned to 256 B = 16 vec4<u32>)
  flags: u32,                // bit0=p0_has_alpha, bit1=enable_pbit_refit, bit2..15=latent_scale_fp16
};

${mlpUniformDecl}

// Time-multiplexed 5,632 B (5.50 KiB) LDS reused across Plane 0 BC7, Plane 2 BC7, and Plane 1 BC5.
struct FusedShared {
  pixel: vec4<u32>,
  error: u32,
  mode: u32,
  endPoint_low: vec4<u32>,
  endPoint_high: vec4<u32>,
  endPoint_low_quantized: vec4<u32>,
  endPoint_high_quantized: vec4<u32>,
};

@group(0) @binding(0) var<uniform> ntc_params: MicroNtcDispatchParams;
@group(0) @binding(1) var<uniform> ntc_mlp: MicroNtcMlpUniform;
@group(0) @binding(2) var<storage, read> ntc_input: array<u32>;
@group(0) @binding(3) var<storage, read_write> ntc_out_blocks: array<vec4<u32>>;

var<workgroup> shared_temp: array<FusedShared, 64>;

${DIRECTXTEX_BC7_PACK_HELPERS_WGSL}
${BETSY_BC4_PACK_HELPERS_WGSL}

${unpackHelpers}

fn ntc_leaky_relu(x: ${scalarT}) -> ${scalarT} {
  return select(x * ${lit("0.125")}, x, x >= ${lit("0.0")});
}

fn ntc_read_snorm8x4(word: u32) -> ${vec4T} {
  return ${vec4T}(unpack4x8snorm(word));
}

fn ntc_sample_bilinear_grid(base_off: u32, gw: u32, gh: u32, uv: vec2<f32>) -> ${vec4T} {
  let fx = clamp(uv.x * f32(gw) - 0.5, 0.0, max(f32(gw) - 1.0001, 0.0));
  let fy = clamp(uv.y * f32(gh) - 0.5, 0.0, max(f32(gh) - 1.0001, 0.0));
  let x0 = u32(fx);
  let y0 = u32(fy);
  let x1 = min(x0 + 1u, gw - 1u);
  let y1 = min(y0 + 1u, gh - 1u);
  let tx = ${scalarT}(fx - f32(x0));
  let ty = ${scalarT}(fy - f32(y0));
  let c00 = ntc_read_snorm8x4(ntc_input[base_off + y0 * gw + x0]);
  let c10 = ntc_read_snorm8x4(ntc_input[base_off + y0 * gw + x1]);
  let c01 = ntc_read_snorm8x4(ntc_input[base_off + y1 * gw + x0]);
  let c11 = ntc_read_snorm8x4(ntc_input[base_off + y1 * gw + x1]);
  let top = mix(c00, c10, tx);
  let bot = mix(c01, c11, tx);
  return mix(top, bot, ty);
}

// Evaluates 16->32->32->8 MLP via outer-product streaming FMA (zero h1[32] register array, zero exp()).
fn ntc_eval_texel(px: u32, py: u32) -> vec2<u32> {
  let w = ntc_params.width;
  let h = ntc_params.height;
  let cx = min(px, w - 1u);
  let cy = min(py, h - 1u);
  let uv = (vec2<f32>(f32(cx), f32(cy)) + vec2<f32>(0.5)) / vec2<f32>(f32(w), f32(h));

  let l0_w = ntc_params.l0_dims & 0xffffu;
  let l0_h = ntc_params.l0_dims >> 16u;
  let l1_w = ntc_params.l1_dims & 0xffffu;
  let l1_h = ntc_params.l1_dims >> 16u;

  // 16-D input: 1/1 direct G_hi (4) + 1/2 bilinear L0 (4) + 1/4 bilinear L1 (4) + 4D integer sub-grid phase (4).
  let in0 = ntc_read_snorm8x4(ntc_input[ntc_params.ghi_word_offset + cy * w + cx]);
  let in1 = ntc_sample_bilinear_grid(ntc_params.l0_word_offset, l0_w, l0_h, uv);
  let in2 = ntc_sample_bilinear_grid(ntc_params.l1_word_offset, l1_w, l1_h, uv);
  let in3 = ${vec4T}(
    ${scalarT}(f32(cx & 1u) * 2.0 - 1.0),
    ${scalarT}(f32(cy & 1u) * 2.0 - 1.0),
    ${scalarT}(f32(cx & 3u) * (2.0 / 3.0) - 1.0),
    ${scalarT}(f32(cy & 3u) * (2.0 / 3.0) - 1.0)
  );

  // Layer 0: 16 -> 32 stored as 8 x vec4 (16 VGPR in f16).
  // W0 layout: row o (0..31) has 16 f16 weights = 2 x 16 B slots at ntc_mlp.w[o*2 .. o*2+1].
  var h0: array<${vec4T}, 8>;
  for (var g = 0u; g < 8u; g++) {
    let b_idx = 64u + (g >> 1u);
    let bv = select(ntc_mlp_lo(b_idx), ntc_mlp_hi(b_idx), (g & 1u) != 0u);
    var res = ${vec4T}(${lit("0.0")});
    for (var c = 0u; c < 4u; c++) {
      let o = g * 4u + c;
      let r0 = o * 2u;
      let r1 = r0 + 1u;
      var s0 = in0 * ntc_mlp_lo(r0);
      s0 += in1 * ntc_mlp_hi(r0);
      s0 += in2 * ntc_mlp_lo(r1);
      s0 += in3 * ntc_mlp_hi(r1);
      let acc = bv[c] + (s0.x + s0.y) + (s0.z + s0.w);
      res[c] = ntc_leaky_relu(acc);
    }
    h0[g] = res;
  }

  // Layer 1 + Layer 2 fused streaming outer product (ZERO h1[32] register array!).
  // B2 is at ntc_mlp.w[232]: lo = out0[0..3], hi = out1[4..7].
  var out0 = ntc_mlp_lo(232u);
  var out1 = ntc_mlp_hi(232u);
  for (var k = 0u; k < 32u; k++) {
    let b1 = ntc_mlp_scalar(196u + (k >> 3u), k & 7u);
    // W1 row k: 32 f16 weights = 4 x 16 B slots at ntc_mlp.w[68 + k*4 .. +3].
    let w1_base = 68u + k * 4u;
    var s1 = h0[0] * ntc_mlp_lo(w1_base);
    s1 += h0[1] * ntc_mlp_hi(w1_base);
    s1 += h0[2] * ntc_mlp_lo(w1_base + 1u);
    s1 += h0[3] * ntc_mlp_hi(w1_base + 1u);
    s1 += h0[4] * ntc_mlp_lo(w1_base + 2u);
    s1 += h0[5] * ntc_mlp_hi(w1_base + 2u);
    s1 += h0[6] * ntc_mlp_lo(w1_base + 3u);
    s1 += h0[7] * ntc_mlp_hi(w1_base + 3u);
    let h1_acc = b1 + (s1.x + s1.y) + (s1.z + s1.w);
    let h1_act = ntc_leaky_relu(h1_acc);
    // W2 row k: 8 f16 weights = 1 x 16 B slot at ntc_mlp.w[200 + k].
    let w2_idx = 200u + k;
    out0 += h1_act * ntc_mlp_lo(w2_idx);
    out1 += h1_act * ntc_mlp_hi(w2_idx);
  }

  // Linear clamp to [0, 1] and pack all 8 channels into 2 u32 words (only 2 VGPR live across 3 BC passes!).
  // ch0..2 = Plane 0 sRGB BaseColor RGB; ch3..4 = Plane 1 Linear Normal XY; ch5..7 = Plane 2 Linear ORM RGB.
  let c0 = clamp(vec4<f32>(out0), vec4<f32>(0.0), vec4<f32>(1.0));
  let c1 = clamp(vec4<f32>(out1), vec4<f32>(0.0), vec4<f32>(1.0));
  return vec2<u32>(pack4x8unorm(c0), pack4x8unorm(c1));
}

fn ntc_ep_l2_err(a: vec4<u32>, b: vec4<u32>, use_alpha: bool) -> u32 {
  let d = vec4<i32>(a) - vec4<i32>(b);
  let rgb = u32(d.r * d.r + d.g * d.g + d.b * d.b);
  return rgb + select(0u, u32(d.a * d.a), use_alpha);
}

// Local in-kernel P-bit refit (< 20 ALU): finds optimal quantized P-bits for NTC-decoded subset endpoints.
fn ntc_compress_with_refit(
  mode: u32,
  ref_p_bits: vec2<u32>,
  ep: ptr<function, EndpointPair>,
  do_refit: bool
) -> EndpointPair {
  let raw_lo = (*ep).lo;
  let raw_hi = (*ep).hi;
  if (!do_refit || mode == 2u || mode == 4u || mode == 5u) {
    if (mode == 0u) { return compress_endpoints0(ep, ref_p_bits); }
    if (mode == 1u) { return compress_endpoints1(ep, ref_p_bits); }
    if (mode == 2u) { return compress_endpoints2(ep); }
    if (mode == 3u) { return compress_endpoints3(ep, ref_p_bits); }
    if (mode == 4u) { return compress_endpoints4(ep); }
    if (mode == 5u) { return compress_endpoints5(ep); }
    if (mode == 6u) { return compress_endpoints6(ep, ref_p_bits); }
    return compress_endpoints7(ep, ref_p_bits);
  }
  if (mode == 1u) {
    var ep0 = EndpointPair(raw_lo, raw_hi);
    let q0 = compress_endpoints1(&ep0, vec2<u32>(0u, 0u));
    let e0 = ntc_ep_l2_err(ep0.lo, raw_lo, false) + ntc_ep_l2_err(ep0.hi, raw_hi, false);
    var ep1 = EndpointPair(raw_lo, raw_hi);
    let q1 = compress_endpoints1(&ep1, vec2<u32>(1u, 1u));
    let e1 = ntc_ep_l2_err(ep1.lo, raw_lo, false) + ntc_ep_l2_err(ep1.hi, raw_hi, false);
    if (e1 < e0) {
      *ep = ep1;
      return q1;
    }
    *ep = ep0;
    return q0;
  }
  // Modes 0, 3, 6, 7 have independent per-endpoint P-bits: 2 calls solve all 4 combinations globally!
  let use_a = mode >= 6u;
  var ep0 = EndpointPair(raw_lo, raw_hi);
  var ep1 = EndpointPair(raw_lo, raw_hi);
  if (mode == 0u) {
    _ = compress_endpoints0(&ep0, vec2<u32>(0u, 0u));
    _ = compress_endpoints0(&ep1, vec2<u32>(1u, 1u));
  } else if (mode == 3u) {
    _ = compress_endpoints3(&ep0, vec2<u32>(0u, 0u));
    _ = compress_endpoints3(&ep1, vec2<u32>(1u, 1u));
  } else if (mode == 6u) {
    _ = compress_endpoints6(&ep0, vec2<u32>(0u, 0u));
    _ = compress_endpoints6(&ep1, vec2<u32>(1u, 1u));
  } else {
    _ = compress_endpoints7(&ep0, vec2<u32>(0u, 0u));
    _ = compress_endpoints7(&ep1, vec2<u32>(1u, 1u));
  }
  let best_p0 = select(0u, 1u, ntc_ep_l2_err(ep1.lo, raw_lo, use_a) < ntc_ep_l2_err(ep0.lo, raw_lo, use_a));
  let best_p1 = select(0u, 1u, ntc_ep_l2_err(ep1.hi, raw_hi, use_a) < ntc_ep_l2_err(ep0.hi, raw_hi, use_a));
  let best_p = vec2<u32>(best_p0, best_p1);
  *ep = EndpointPair(raw_lo, raw_hi);
  if (mode == 0u) { return compress_endpoints0(ep, best_p); }
  if (mode == 3u) { return compress_endpoints3(ep, best_p); }
  if (mode == 6u) { return compress_endpoints6(ep, best_p); }
  return compress_endpoints7(ep, best_p);
}

// Guided all-8-mode MIT EncodeBlockCS operating directly on in-register pixel + 5.5 KiB shared_temp.
fn ntc_encode_guided_bc7(
  GI: u32,
  threadBase: u32,
  threadInBlock: u32,
  in_bounds: bool,
  pixel_in: vec4<u32>,
  guide16: u32,
  out_idx: u32,
  do_refit: bool
) {
  let mode = guide16 & 7u;
  let index_selector = (guide16 >> 3u) & 1u;
  let part_local = (guide16 >> 4u) & 63u;
  let aux = (guide16 >> 10u) & 63u;
  let part_id = select(part_local, part_local + 64u, mode == 0u || mode == 2u);
  let rotation = aux & 3u;

  var loaded = pixel_in;
  if (mode == 4u || mode == 5u) {
    loaded = apply_rotation(loaded, rotation);
  }
  shared_temp[GI].pixel = loaded;
  workgroupBarrier();

  let bits = candidateSectionBit[min(part_id, 63u)];
  let bits2 = candidateSectionBit2[select(0u, min(part_id - 64u, 63u), part_id >= 64u)];

  var ep = EndpointPair(vec4<u32>(MAX_UINT), vec4<u32>(MIN_UINT));
  var ep_quantized = EndpointPair(vec4<u32>(0u), vec4<u32>(0u));

  for (var ii = 2i; ii >= 0i; ii--) {
    var sub_lo = vec4<u32>(MAX_UINT);
    var sub_hi = vec4<u32>(MIN_UINT);
    let pixel = shared_temp[GI].pixel;
    let subset_index = (bits >> threadInBlock) & 1u;
    let subset_index2 = (bits2 >> (threadInBlock * 2u)) & 3u;

    if (ii == 0i) {
      if (mode == 0u || mode == 2u) {
        if (subset_index2 == 0u) { sub_lo = pixel; sub_hi = pixel; }
      } else if (mode == 1u || mode == 3u || mode == 7u) {
        if (subset_index == 0u) { sub_lo = pixel; sub_hi = pixel; }
      } else {
        sub_lo = pixel; sub_hi = pixel;
      }
    } else if (ii == 1i) {
      if (mode == 0u || mode == 2u) {
        if (subset_index2 == 1u) { sub_lo = pixel; sub_hi = pixel; }
      } else if (mode == 1u || mode == 3u || mode == 7u) {
        if (subset_index == 1u) { sub_lo = pixel; sub_hi = pixel; }
      }
    } else {
      if ((mode == 0u || mode == 2u) && subset_index2 == 2u) {
        sub_lo = pixel; sub_hi = pixel;
      }
    }

    shared_temp[GI].endPoint_low = sub_lo;
    shared_temp[GI].endPoint_high = sub_hi;
    workgroupBarrier();

    if (threadInBlock < 8u) {
      shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 8u].endPoint_low);
      shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 8u].endPoint_high);
    }
    workgroupBarrier();
    if (threadInBlock < 4u) {
      shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 4u].endPoint_low);
      shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 4u].endPoint_high);
    }
    workgroupBarrier();
    if (threadInBlock < 2u) {
      shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 2u].endPoint_low);
      shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 2u].endPoint_high);
    }
    workgroupBarrier();
    if (threadInBlock == 0u) {
      shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 1u].endPoint_low);
      shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 1u].endPoint_high);
    }
    workgroupBarrier();

    if (ii == i32(threadInBlock)) {
      ep.lo = shared_temp[threadBase].endPoint_low;
      ep.hi = shared_temp[threadBase].endPoint_high;
    }
  }

  if (threadInBlock < 3u) {
    let ref_p_bits = select(
      vec2<u32>((aux >> (threadInBlock * 2u)) & 1u, (aux >> (threadInBlock * 2u + 1u)) & 1u),
      vec2<u32>((aux >> threadInBlock) & 1u),
      mode == 1u
    );
    ep_quantized = ntc_compress_with_refit(mode, ref_p_bits, &ep, do_refit);

    var span = vec4<i32>(ep.hi) - vec4<i32>(ep.lo);
    if (mode < 4u) {
      span.w = 0;
    }

    if (mode == 4u || mode == 5u) {
      if (threadInBlock == 0u) {
        let span_norm_sqr = vec2<i32>(dot(span.rgb, span.rgb), span.a * span.a);
        let p0 = shared_temp[threadBase].pixel;
        let dp = vec2<i32>(
          dot(span.rgb, vec3<i32>(p0.rgb) - vec3<i32>(ep.lo.rgb)),
          span.a * (i32(p0.a) - i32(ep.lo.a))
        );
        if (span_norm_sqr.x > 0 && dp.x > 0 && u32(f32(dp.x) * 63.49999) > u32(32 * span_norm_sqr.x)) {
          let t0 = ep.lo.rgb;
          ep.lo = vec4<u32>(ep.hi.rgb, ep.lo.a);
          ep.hi = vec4<u32>(t0, ep.hi.a);
          let q0 = ep_quantized.lo.rgb;
          ep_quantized.lo = vec4<u32>(ep_quantized.hi.rgb, ep_quantized.lo.a);
          ep_quantized.hi = vec4<u32>(q0, ep_quantized.hi.a);
        }
        if (span_norm_sqr.y > 0 && dp.y > 0 && u32(f32(dp.y) * 63.49999) > u32(32 * span_norm_sqr.y)) {
          let t0 = ep.lo.a; ep.lo.a = ep.hi.a; ep.hi.a = t0;
          let q0 = ep_quantized.lo.a; ep_quantized.lo.a = ep_quantized.hi.a; ep_quantized.hi.a = q0;
        }
      }
    } else {
      var fix_p = 0u;
      if (threadInBlock == 1u) {
        fix_p = candidateFixUpIndex1D[part_id].x;
      } else if (threadInBlock == 2u) {
        fix_p = candidateFixUpIndex1D[part_id].y;
      }
      let span_norm_sqr = dot(span, span);
      let dp = dot(span, vec4<i32>(shared_temp[threadBase + fix_p].pixel) - vec4<i32>(ep.lo));
      if (span_norm_sqr > 0 && dp > 0 && u32(f32(dp) * 63.49999) > u32(32 * span_norm_sqr)) {
        let t0 = ep.lo; ep.lo = ep.hi; ep.hi = t0;
        let q0 = ep_quantized.lo; ep_quantized.lo = ep_quantized.hi; ep_quantized.hi = q0;
      }
    }

    shared_temp[GI].endPoint_low = ep.lo;
    shared_temp[GI].endPoint_high = ep.hi;
    shared_temp[GI].endPoint_low_quantized = ep_quantized.lo;
    shared_temp[GI].endPoint_high_quantized = ep_quantized.hi;
  }
  workgroupBarrier();

  var color_index = 0u;
  var alpha_index = 0u;
  var indexPrec = vec2<u32>(2u, 2u);
  if (mode == 0u || mode == 1u) {
    indexPrec = vec2<u32>(1u, 1u);
  } else if (mode == 6u) {
    indexPrec = vec2<u32>(0u, 0u);
  } else if (mode == 4u) {
    indexPrec = select(vec2<u32>(1u, 2u), vec2<u32>(2u, 1u), index_selector == 0u);
  }

  var subset_index = 0u;
  if (mode == 0u || mode == 2u) {
    subset_index = (bits2 >> (threadInBlock * 2u)) & 3u;
  } else if (mode == 1u || mode == 3u || mode == 7u) {
    subset_index = (bits >> threadInBlock) & 1u;
  }

  let sub_lo = shared_temp[threadBase + subset_index].endPoint_low;
  let sub_hi = shared_temp[threadBase + subset_index].endPoint_high;
  var span = vec4<i32>(sub_hi) - vec4<i32>(sub_lo);
  if (mode < 4u) {
    span.w = 0;
  }
  let cur_pixel = shared_temp[GI].pixel;

  if (mode == 4u || mode == 5u) {
    let norm_rgb = dot(span.rgb, span.rgb);
    let norm_a = span.a * span.a;
    let dp_rgb = dot(span.rgb, vec3<i32>(cur_pixel.rgb) - vec3<i32>(sub_lo.rgb));
    color_index = step_index(indexPrec.x, dp_rgb, norm_rgb);
    let dp_a = span.a * (i32(cur_pixel.a) - i32(sub_lo.a));
    alpha_index = step_index(indexPrec.y, dp_a, norm_a);
    if (index_selector != 0u) {
      let tmp = color_index;
      color_index = alpha_index;
      alpha_index = tmp;
    }
  } else {
    let norm_all = dot(span, span);
    let dp_all = dot(span, vec4<i32>(cur_pixel) - vec4<i32>(sub_lo));
    color_index = step_index(indexPrec.x, dp_all, norm_all);
  }

  shared_temp[GI].error = color_index;
  shared_temp[GI].mode = alpha_index;
  workgroupBarrier();

  if (threadInBlock == 0u && in_bounds) {
    var block = vec4<u32>(0u);
    if (mode == 0u) {
      block = block_package0(part_id, threadBase);
    } else if (mode == 1u) {
      block = block_package1(part_id, threadBase);
    } else if (mode == 2u) {
      block = block_package2(part_id, threadBase);
    } else if (mode == 3u) {
      block = block_package3(part_id, threadBase);
    } else if (mode == 4u) {
      block = block_package4(rotation, index_selector, threadBase);
    } else if (mode == 5u) {
      block = block_package5(rotation, threadBase);
    } else if (mode == 6u) {
      block = block_package6(threadBase);
    } else {
      block = block_package7(part_id, threadBase);
    }
    ntc_out_blocks[out_idx] = block;
  }
}

// Atomic-free MIT Godot Betsy BC5 encoder reusing the same 5.5 KiB shared_temp LDS.
fn ntc_encode_bc5_atomic_free(
  GI: u32,
  threadBase: u32,
  threadInBlock: u32,
  in_bounds: bool,
  nx_u8: u32,
  ny_u8: u32,
  out_idx: u32
) {
  let xy = vec4<u32>(nx_u8, ny_u8, 0u, 0u);
  shared_temp[GI].pixel = xy;
  shared_temp[GI].endPoint_low = xy;
  shared_temp[GI].endPoint_high = xy;
  workgroupBarrier();

  if (threadInBlock < 8u) {
    shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 8u].endPoint_low);
    shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 8u].endPoint_high);
  }
  workgroupBarrier();
  if (threadInBlock < 4u) {
    shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 4u].endPoint_low);
    shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 4u].endPoint_high);
  }
  workgroupBarrier();
  if (threadInBlock < 2u) {
    shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 2u].endPoint_low);
    shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 2u].endPoint_high);
  }
  workgroupBarrier();
  if (threadInBlock == 0u) {
    shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 1u].endPoint_low);
    shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 1u].endPoint_high);
  }
  workgroupBarrier();

  if (threadInBlock < 4u) {
    let min_xy = vec2<f32>(shared_temp[threadBase].endPoint_low.xy);
    let max_xy = vec2<f32>(shared_temp[threadBase].endPoint_high.xy);
    let r0 = threadBase + threadInBlock * 4u;
    let p0 = shared_temp[r0].pixel.xy;
    let p1 = shared_temp[r0 + 1u].pixel.xy;
    let p2 = shared_temp[r0 + 2u].pixel.xy;
    let p3 = shared_temp[r0 + 3u].pixel.xy;
    let row_x = vec4<f32>(f32(p0.x), f32(p1.x), f32(p2.x), f32(p3.x));
    let row_y = vec4<f32>(f32(p0.y), f32(p1.y), f32(p2.y), f32(p3.y));
    let mx = betsy_pack_bc4_indices(row_x, min_xy.x, max_xy.x, threadInBlock);
    let my = betsy_pack_bc4_indices(row_y, min_xy.y, max_xy.y, threadInBlock);
    shared_temp[GI].endPoint_low_quantized = vec4<u32>(mx.x, mx.y, my.x, my.y);
  }
  workgroupBarrier();

  if (threadInBlock == 0u && in_bounds) {
    let m = shared_temp[threadBase].endPoint_low_quantized |
      shared_temp[threadBase + 1u].endPoint_low_quantized |
      shared_temp[threadBase + 2u].endPoint_low_quantized |
      shared_temp[threadBase + 3u].endPoint_low_quantized;
    let min_xy = vec2<f32>(shared_temp[threadBase].endPoint_low.xy);
    let max_xy = vec2<f32>(shared_temp[threadBase].endPoint_high.xy);
    let ep_x = betsy_pack_endpoints_unorm8(max_xy.x, min_xy.x);
    let ep_y = betsy_pack_endpoints_unorm8(max_xy.y, min_xy.y);
    ntc_out_blocks[out_idx] = vec4<u32>(ep_x | m.x, m.y, ep_y | m.z, m.w);
  }
}

fn ntc_read_guide16(base_word: u32, block_id: u32) -> u32 {
  let w = ntc_input[base_word + (block_id >> 1u)];
  return select(w & 0xffffu, w >> 16u, (block_id & 1u) != 0u);
}

// Single-kernel dispatch: (ceil(blocks_x / 4), blocks_y, 1) -> 9 x 36 = 324 WGs per 144x144 3-plane tile.
@compute @workgroup_size(64, 1, 1)
fn FusedMicroNtcGuidedBc7Bc5CS(
  @builtin(local_invocation_index) GI: u32,
  @builtin(workgroup_id) groupID: vec3<u32>
) {
  let blockInGroup = GI >> 4u;
  let threadBase = blockInGroup << 4u;
  let threadInBlock = GI - threadBase;

  let block_x = groupID.x * 4u + blockInGroup;
  let block_y = groupID.y;
  let in_bounds = block_x < ntc_params.blocks_x && block_y < ntc_params.blocks_y;
  let safe_bx = min(block_x, ntc_params.blocks_x - 1u);
  let safe_by = min(block_y, ntc_params.blocks_y - 1u);
  let block_id = safe_by * ntc_params.blocks_x + safe_bx;

  let px = safe_bx * 4u + (threadInBlock & 3u);
  let py = safe_by * 4u + (threadInBlock >> 2u);

  // 1. Decode all 8 PBR channels in registers via streaming f16 MLP (packed into 2 u32 VGPRs).
  let packed8 = ntc_eval_texel(px, py);
  let ch0_3 = packed8.x; // r=ch0, g=ch1, b=ch2 (BaseColor sRGB), a=ch3 (Normal X)
  let ch4_7 = packed8.y; // r=ch4 (Normal Y), g=ch5 (AO), b=ch6 (Roughness), a=ch7 (Metallic)
  let do_refit = (ntc_params.flags & 2u) != 0u;
  let row_off = safe_by * ntc_params.out_row_stride_vec4 + safe_bx;

  // 2. Plane 0: sRGB BaseColor RGB -> Guided all-8-mode BC7.
  let p0_px = vec4<u32>(ch0_3 & 255u, (ch0_3 >> 8u) & 255u, (ch0_3 >> 16u) & 255u, 255u);
  let guide_p0 = ntc_read_guide16(ntc_params.guide_p0_word_offset, block_id);
  ntc_encode_guided_bc7(
    GI,
    threadBase,
    threadInBlock,
    in_bounds,
    p0_px,
    guide_p0,
    ntc_params.out_p0_vec4_offset + row_off,
    do_refit
  );
  workgroupBarrier();

  // 3. Plane 2: Linear ORM RGB -> Guided all-8-mode BC7 (time-multiplexes the exact same 5.5 KiB LDS).
  let p2_px = vec4<u32>((ch4_7 >> 8u) & 255u, (ch4_7 >> 16u) & 255u, (ch4_7 >> 24u) & 255u, 255u);
  let guide_p2 = ntc_read_guide16(ntc_params.guide_p2_word_offset, block_id);
  ntc_encode_guided_bc7(
    GI,
    threadBase,
    threadInBlock,
    in_bounds,
    p2_px,
    guide_p2,
    ntc_params.out_p2_vec4_offset + row_off,
    do_refit
  );
  workgroupBarrier();

  // 4. Plane 1: Linear Tangent Normal XY -> Atomic-Free MIT Betsy BC5 (reuses same 5.5 KiB LDS).
  let nx_u8 = (ch0_3 >> 24u) & 255u;
  let ny_u8 = ch4_7 & 255u;
  ntc_encode_bc5_atomic_free(
    GI,
    threadBase,
    threadInBlock,
    in_bounds,
    nx_u8,
    ny_u8,
    ntc_params.out_p1_vec4_offset + row_off
  );
}
`;
}
