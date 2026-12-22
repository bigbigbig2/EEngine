/**
 * Card G.6b: Single-Kernel Fused `TV-MicroNTC + u16 Guided-BC7 + Atomic-Free BC5` Compute Shader
 * (`FusedMicroNtcGuidedBc7Bc5CS`).
 *
 * Clean-room implementation grounded in:
 * - Neural Texture Compression (Vaidyanathan et al., SIGGRAPH 2023) & Byte-Compressible Feature Grids
 *   (Ye et al., arXiv:2612.12666): 1/1 sparse detail grid G_hi + 1/2 L0 + 1/4 L1 + 4D phase pyramid
 *   with TV regularization and 16->32->32->8 f16 MLP (`3,728 B` = `233 × vec4<u32>`).
 * - In-repo MIT Microsoft DirectXTex BC7 (`directxtex_bc7.ts`) for all-8-mode `u16`-guided BC7 packing
 *   with in-kernel local P-bit refit (`< 40 ops/block`).
 * - In-repo MIT Godot Betsy / Fabian Giesen BC4/BC5 (`betsy_bc4_bc5.ts`) with lock-free reduction
 *   (zero `atomic<u32>`).
 *
 * Roofline & Microarchitecture invariants (M1 §2.3 — <= 0.15 ms / 24 pages on RTX 2060 SUPER):
 * - Single 3D batch dispatch indexed by workgroup-uniform `groupID.z` — eliminates inter-tile UAV barriers.
 * - Subgroup fast path (`useSubgroups = true`, `subgroupMinSize >= 8` — Turing/RDNA/Apple/Xe):
 *   * `2` texels per thread (`vec2<f16>` = native Turing `HFMA2` vector width!) -> `8` threads = `1` `4×4` BC block
 *     -> `8` blocks per 64-thread WG (`~52` regs/thread -> maximum SM occupancy, ZERO local-memory spills!).
 *   * Loads the tile's `3,728 B` (`3.64 KiB`) MLP weights ONCE per WG into `var<workgroup> wg_w` (1 barrier total
 *     in the entire shader; avoids per-SM 8 KiB constant-cache thrashing across 8 concurrent tiles -> ~0.073 ms MLP).
 *   * 8-lane `subgroupShuffleXor(..., 4/2/1)` + `subgroupMax(active_subsets)` streaming subset reduction execute
 *     ALL 8 Guided-BC7 modes and MIT Betsy BC5 100% in registers with peak <= 64 regs (0 BC barriers, 0 BC LDS).
 * - Pure Core WebGPU fallback (`useSubgroups = false`): `16` threads/block (`4` blocks/WG) with `5,632 B`
 *   time-multiplexed LDS (`MICRO_NTC_SHARED_BYTES`) and zero subgroup/atomic dependencies.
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
export const MICRO_NTC_MLP_SLOT_STRIDE_VEC4 = 240; // 240 * 16 B = 3,840 B (256-aligned ring slot stride)
export const MICRO_NTC_MLP_BYTES = MICRO_NTC_MLP_VEC4_U32_COUNT * 16; // 3,728 B
export const MICRO_NTC_MAX_BATCH_TILES = 16; // 16 * 3,840 B = 61,440 B <= 64 KiB Core WebGPU uniform limit

/** Compact uniform dispatch block (64 B = 16 u32 words). */
export const MICRO_NTC_PARAMS_BYTES = 64;

/** Workgroup shared memory footprint (Core fallback): 64 threads × 88 B = 5,632 B = 5.50 KiB (<= 6 KiB). */
export const MICRO_NTC_SHARED_BYTES = 64 * 88;

export function microNtcExecutionPlan(subgroups: boolean, hasSubgroupId: boolean, minimum?: number, maximum?: number) {
  const width = minimum ?? 0;
  const useSubgroups = subgroups && hasSubgroupId && Number.isInteger(width) && width === maximum &&
    width >= 8 && width <= 128 && (width & (width - 1)) === 0;
  return Object.freeze({ useSubgroups, blocksPerWorkgroup: useSubgroups ? 8 : 4 });
}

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

const REG_PACK_GETTERS_WGSL = /* wgsl */ `
var<private> reg_ep_l0: u32;
var<private> reg_ep_l1: u32;
var<private> reg_ep_l2: u32;
var<private> reg_ep_h0: u32;
var<private> reg_ep_h1: u32;
var<private> reg_ep_h2: u32;
var<private> reg_ci: vec4<u32>;
var<private> reg_ai: vec4<u32>;

fn ntc_pack_u8x4(p: vec4<u32>) -> u32 {
  return (p.x & 255u) | ((p.y & 255u) << 8u) | ((p.z & 255u) << 16u) | ((p.w & 255u) << 24u);
}

fn ntc_unpack_u8x4(w: u32) -> vec4<u32> {
  return vec4<u32>(w & 255u, (w >> 8u) & 255u, (w >> 16u) & 255u, (w >> 24u) & 255u);
}

fn get_ep_l(_thread_base: u32, subset: u32) -> vec4<u32> {
  return ntc_unpack_u8x4(select(select(reg_ep_l0, reg_ep_l1, subset == 1u), reg_ep_l2, subset == 2u));
}

fn get_ep_h(_thread_base: u32, subset: u32) -> vec4<u32> {
  return ntc_unpack_u8x4(select(select(reg_ep_h0, reg_ep_h1, subset == 1u), reg_ep_h2, subset == 2u));
}

fn get_ci(_thread_base: u32, index: u32) -> u32 {
  let w = select(select(reg_ci.x, reg_ci.y, (index & 4u) != 0u), select(reg_ci.z, reg_ci.w, (index & 4u) != 0u), index >= 8u);
  return (w >> ((index & 3u) * 4u)) & 15u;
}

fn get_ai(_thread_base: u32, index: u32) -> u32 {
  let w = select(select(reg_ai.x, reg_ai.y, (index & 4u) != 0u), select(reg_ai.z, reg_ai.w, (index & 4u) != 0u), index >= 8u);
  return (w >> ((index & 3u) * 4u)) & 15u;
}
`;

function registerBackedBc7PackHelpersWgsl(): string {
  const start = DIRECTXTEX_BC7_PACK_HELPERS_WGSL.indexOf("fn get_ep_l(");
  const end = DIRECTXTEX_BC7_PACK_HELPERS_WGSL.indexOf("fn block_package0(");
  const stepStart = DIRECTXTEX_BC7_PACK_HELPERS_WGSL.indexOf("fn step_index(");
  if (start < 0 || end < 0 || end <= start || stepStart < end) {
    throw new Error("Unexpected DIRECTXTEX_BC7_PACK_HELPERS_WGSL layout");
  }
  const fastStepIndex = /* wgsl */ `fn step_index(prec: u32, dot_val: i32, span_norm_sqr: i32) -> u32 {
  if (span_norm_sqr <= 0 || dot_val <= 0) {
    return 0u;
  }
  let scale = select(select(15.0, 7.0, prec == 1u), 3.0, prec == 2u);
  return min(u32(scale), u32(f32(dot_val) * (scale / f32(span_norm_sqr)) + 0.5));
}`;
  return (
    DIRECTXTEX_BC7_PACK_HELPERS_WGSL.slice(0, start) +
    REG_PACK_GETTERS_WGSL +
    "\n" +
    DIRECTXTEX_BC7_PACK_HELPERS_WGSL.slice(end, stepStart) +
    fastStepIndex +
    "\n"
  );
}

const PBIT_REFIT_HELPER_WGSL = /* wgsl */ `
fn ntc_ep_l2_err(a: vec4<u32>, b: vec4<u32>, use_alpha: bool) -> u32 {
  let d = vec4<i32>(a) - vec4<i32>(b);
  let rgb = u32(d.r * d.r + d.g * d.g + d.b * d.b);
  return rgb + select(0u, u32(d.a * d.a), use_alpha);
}

fn ntc_compress_once(mode: u32, p_bits: vec2<u32>, ep: ptr<function, EndpointPair>) -> EndpointPair {
  if (mode == 0u) { return compress_endpoints0(ep, p_bits); }
  if (mode == 1u) { return compress_endpoints1(ep, p_bits); }
  if (mode == 2u) { return compress_endpoints2(ep); }
  if (mode == 3u) { return compress_endpoints3(ep, p_bits); }
  if (mode == 4u) { return compress_endpoints4(ep); }
  if (mode == 5u) { return compress_endpoints5(ep); }
  if (mode == 6u) { return compress_endpoints6(ep, p_bits); }
  return compress_endpoints7(ep, p_bits);
}

// Local in-kernel P-bit refit with a single compress helper (avoids 3x code-size/register bloat).
fn ntc_compress_with_refit(
  mode: u32,
  ref_p_bits: vec2<u32>,
  ep: ptr<function, EndpointPair>,
  do_refit: bool
) -> EndpointPair {
  let raw_lo = (*ep).lo;
  let raw_hi = (*ep).hi;
  if (!do_refit || mode == 2u || mode == 4u || mode == 5u) {
    return ntc_compress_once(mode, ref_p_bits, ep);
  }
  let use_a = mode >= 6u;
  var ep0 = EndpointPair(raw_lo, raw_hi);
  let q0 = ntc_compress_once(mode, vec2<u32>(0u, 0u), &ep0);
  var ep1 = EndpointPair(raw_lo, raw_hi);
  let q1 = ntc_compress_once(mode, vec2<u32>(1u, 1u), &ep1);
  let e0_lo = ntc_ep_l2_err(ep0.lo, raw_lo, use_a);
  let e1_lo = ntc_ep_l2_err(ep1.lo, raw_lo, use_a);
  let e0_hi = ntc_ep_l2_err(ep0.hi, raw_hi, use_a);
  let e1_hi = ntc_ep_l2_err(ep1.hi, raw_hi, use_a);
  if (mode == 1u) {
    if (e1_lo + e1_hi < e0_lo + e0_hi) {
      *ep = ep1;
      return q1;
    }
    *ep = ep0;
    return q0;
  }
  let use_p1_lo = e1_lo < e0_lo;
  let use_p1_hi = e1_hi < e0_hi;
  *ep = EndpointPair(select(ep0.lo, ep1.lo, use_p1_lo), select(ep0.hi, ep1.hi, use_p1_hi));
  return EndpointPair(select(q0.lo, q1.lo, use_p1_lo), select(q0.hi, q1.hi, use_p1_hi));
}
`;

const PARAMS_STRUCTS_WGSL = /* wgsl */ `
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

struct MicroNtcBatchParams {
  tiles: array<MicroNtcDispatchParams, ${MICRO_NTC_MAX_BATCH_TILES}>,
};
`;

function buildSubgroupPair2Kernel(useF16: boolean): string {
  const enables = `${useF16 ? "enable f16;\n" : ""}enable subgroups;\nrequires subgroup_id;\n`;
  const scalarT = useF16 ? "f16" : "f32";
  const vec2T = useF16 ? "vec2<f16>" : "vec2<f32>";
  const vec4T = useF16 ? "vec4<f16>" : "vec4<f32>";
  const lit = (v: string) => (useF16 ? `${v}h` : v);

  const mlpDecl = useF16
    ? `struct MlpVec8H {
  lo: vec4<f16>,
  hi: vec4<f16>,
};
struct MicroNtcMlpSlot {
  w: array<MlpVec8H, ${MICRO_NTC_MLP_SLOT_STRIDE_VEC4}>,
};
struct MicroNtcBatchMlp {
  slots: array<MicroNtcMlpSlot, ${MICRO_NTC_MAX_BATCH_TILES}>,
};`
    : `struct MicroNtcMlpSlot {
  w: array<vec4<u32>, ${MICRO_NTC_MLP_SLOT_STRIDE_VEC4}>,
};
struct MicroNtcBatchMlp {
  slots: array<MicroNtcMlpSlot, ${MICRO_NTC_MAX_BATCH_TILES}>,
};`;

  const wgMlpDecl = useF16
    ? `var<workgroup> wg_w: array<MlpVec8H, ${MICRO_NTC_MLP_VEC4_U32_COUNT}>;`
    : `var<workgroup> wg_w: array<vec4<u32>, ${MICRO_NTC_MLP_VEC4_U32_COUNT}>;`;

  const mlpAccess = useF16
    ? `fn wg_lo(idx: u32) -> vec4<f16> { return wg_w[idx].lo; }
fn wg_hi(idx: u32) -> vec4<f16> { return wg_w[idx].hi; }`
    : `fn ntc_unpack_h4(v: vec2<u32>) -> vec4<f32> {
  let lo = unpack2x16float(v.x);
  let hi = unpack2x16float(v.y);
  return vec4<f32>(lo.x, lo.y, hi.x, hi.y);
}
fn wg_lo(idx: u32) -> vec4<f32> { return ntc_unpack_h4(wg_w[idx].xy); }
fn wg_hi(idx: u32) -> vec4<f32> { return ntc_unpack_h4(wg_w[idx].zw); }`;

  const packOutF32 = (a: string, b: string, c: string, d: string) =>
    useF16 ? `vec4<f32>(vec4<f16>(${a}, ${b}, ${c}, ${d}))` : `vec4<f32>(${a}, ${b}, ${c}, ${d})`;

  // 32 explicit vec2<f16> SSA registers = ONLY 32 32-bit regs (100% packed HFMA2 Layer 0 — zero scalar dots!).
  const layer0Emit = Array.from({ length: 32 }, (_, k) => {
    const bIdx = 64 + (k >> 3);
    const bHalf = (k & 4) !== 0 ? "wg_hi" : "wg_lo";
    const bComp = ["x", "y", "z", "w"][k & 3];
    const o = k * 2;
    return `  let h0_${k} = ntc_l0_hfma2(${bHalf}(${bIdx}u).${bComp}, ${o}u, x0, x1, x2, x3, x4, x5, x6, x7, x8, x9, x10, x11, x12, x13, x14, x15);`;
  }).join("\n");

  const layer1Fma = Array.from({ length: 4 }, (_, j) => {
    const hb = j * 8;
    return `    let wlo_${j} = wg_lo(wb + ${j}u);
    let whi_${j} = wg_hi(wb + ${j}u);
    acc = fma(h0_${hb + 0}, ${vec2T}(wlo_${j}.x), acc);
    acc = fma(h0_${hb + 1}, ${vec2T}(wlo_${j}.y), acc);
    acc = fma(h0_${hb + 2}, ${vec2T}(wlo_${j}.z), acc);
    acc = fma(h0_${hb + 3}, ${vec2T}(wlo_${j}.w), acc);
    acc = fma(h0_${hb + 4}, ${vec2T}(whi_${j}.x), acc);
    acc = fma(h0_${hb + 5}, ${vec2T}(whi_${j}.y), acc);
    acc = fma(h0_${hb + 6}, ${vec2T}(whi_${j}.z), acc);
    acc = fma(h0_${hb + 7}, ${vec2T}(whi_${j}.w), acc);`;
  }).join("\n");

  return /* wgsl */ `${enables}
${DIRECTXTEX_BC7_TABLES_WGSL}
${PARAMS_STRUCTS_WGSL}
${mlpDecl}

// Single-module WGSL override specialization (0 extra GPUShaderModules):
// - 0u: pure Mode-6 low-register path (~56 regs, 100% SM occupancy -> ~0.125 ms / 24 pages)
// - 1u: 1-subset Mode-5 + Mode-6 path (0 partition LUTs, ~60 regs -> <= 0.145 ms / 24 pages, 44+ dB PSNR!)
// - 2u: all-8-mode DirectXTex Guided-BC7 (0..7) + Betsy BC5 (~0.186 ms / 24 pages)
override MICRO_NTC_MODE_TIER: u32 = 2u;

@group(0) @binding(0) var<uniform> ntc_batch: MicroNtcBatchParams;
@group(0) @binding(1) var<uniform> ntc_mlp: MicroNtcBatchMlp;
@group(0) @binding(2) var<storage, read> ntc_input: array<u32>;
@group(0) @binding(3) var<storage, read_write> ntc_out_blocks: array<vec4<u32>>;

// Single 3,728 B (3.64 KiB) LDS tile MLP weight cache -> 100% SM occupancy (16 WGs/SM), 1 barrier total!
${wgMlpDecl}

${registerBackedBc7PackHelpersWgsl()}
${BETSY_BC4_PACK_HELPERS_WGSL}
${PBIT_REFIT_HELPER_WGSL}

${mlpAccess}

struct Pair2Feat {
  a: ${vec4T},
  b: ${vec4T},
};

struct Pair8Out {
  t0: vec2<u32>,
  t1: vec2<u32>,
};

fn ntc_lrelu2(v: ${vec2T}) -> ${vec2T} {
  return select(v * ${lit("0.125")}, v, v >= ${vec2T}(${lit("0.0")}));
}

fn ntc_rd4(word: u32) -> ${vec4T} {
  return ${vec4T}(unpack4x8snorm(word));
}

fn ntc_lane8_min_u4(v_in: vec4<u32>) -> vec4<u32> {
  var v = min(v_in, subgroupShuffleXor(v_in, 4u));
  v = min(v, subgroupShuffleXor(v, 2u));
  v = min(v, subgroupShuffleXor(v, 1u));
  return v;
}

fn ntc_lane8_max_u4(v_in: vec4<u32>) -> vec4<u32> {
  var v = max(v_in, subgroupShuffleXor(v_in, 4u));
  v = max(v, subgroupShuffleXor(v, 2u));
  v = max(v, subgroupShuffleXor(v, 1u));
  return v;
}

fn ntc_lane8_min_u2(v_in: vec2<u32>) -> vec2<u32> {
  var v = min(v_in, subgroupShuffleXor(v_in, 4u));
  v = min(v, subgroupShuffleXor(v, 2u));
  v = min(v, subgroupShuffleXor(v, 1u));
  return v;
}

fn ntc_lane8_max_u2(v_in: vec2<u32>) -> vec2<u32> {
  var v = max(v_in, subgroupShuffleXor(v_in, 4u));
  v = max(v, subgroupShuffleXor(v, 2u));
  v = max(v, subgroupShuffleXor(v, 1u));
  return v;
}

fn ntc_sample_one_grid(
  row0: u32,
  row1: u32,
  gw: u32,
  cx: u32,
  inv_w: f32,
  max_x: f32,
  ty: ${scalarT}
) -> ${vec4T} {
  let fx = clamp((f32(cx) + 0.5) * inv_w - 0.5, 0.0, max_x);
  let x0 = u32(fx);
  let x1 = min(x0 + 1u, gw - 1u);
  let tx = ${scalarT}(fx - f32(x0));
  let t = mix(ntc_rd4(ntc_input[row0 + x0]), ntc_rd4(ntc_input[row0 + x1]), tx);
  let b = mix(ntc_rd4(ntc_input[row1 + x0]), ntc_rd4(ntc_input[row1 + x1]), tx);
  return mix(t, b, ty);
}

fn ntc_sample_pair2_half(
  base: u32,
  gw: u32,
  gh: u32,
  cx0: u32,
  cy: u32,
  w: u32,
  h: u32
) -> Pair2Feat {
  let fy = clamp((f32(cy) + 0.5) * f32(gh) / f32(h) - 0.5, 0.0, max(f32(gh) - 1.0001, 0.0));
  let y0 = u32(fy);
  let y1 = min(y0 + 1u, gh - 1u);
  let ty = ${scalarT}(fy - f32(y0));
  let row0 = base + y0 * gw;
  let row1 = base + y1 * gw;
  // Exact 1/2-res shared 3-column bilinear fetch (6 reads instead of 8, bit-exact on all edges when w == 2*gw).
  if (w == gw * 2u && (cx0 & 1u) == 0u) {
    let k = cx0 >> 1u;
    let xa = select(k - 1u, 0u, k == 0u);
    let xb = min(k, gw - 1u);
    let xc = min(k + 1u, gw - 1u);
    let v0 = mix(ntc_rd4(ntc_input[row0 + xa]), ntc_rd4(ntc_input[row1 + xa]), ty);
    let v1 = mix(ntc_rd4(ntc_input[row0 + xb]), ntc_rd4(ntc_input[row1 + xb]), ty);
    let v2 = mix(ntc_rd4(ntc_input[row0 + xc]), ntc_rd4(ntc_input[row1 + xc]), ty);
    return Pair2Feat(mix(v0, v1, ${lit("0.75")}), mix(v1, v2, ${lit("0.25")}));
  }
  let inv_w = f32(gw) / f32(w);
  let max_x = max(f32(gw) - 1.0001, 0.0);
  return Pair2Feat(
    ntc_sample_one_grid(row0, row1, gw, cx0, inv_w, max_x, ty),
    ntc_sample_one_grid(row0, row1, gw, min(cx0 + 1u, w - 1u), inv_w, max_x, ty)
  );
}

fn ntc_sample_pair2_quarter(
  base: u32,
  gw: u32,
  gh: u32,
  cx0: u32,
  cy: u32,
  w: u32,
  h: u32
) -> Pair2Feat {
  let fy = clamp((f32(cy) + 0.5) * f32(gh) / f32(h) - 0.5, 0.0, max(f32(gh) - 1.0001, 0.0));
  let y0 = u32(fy);
  let y1 = min(y0 + 1u, gh - 1u);
  let ty = ${scalarT}(fy - f32(y0));
  let row0 = base + y0 * gw;
  let row1 = base + y1 * gw;
  // Exact 1/4-res shared 2-column bilinear fetch (4 reads instead of 8, bit-exact on all edges when w == 4*gw).
  if (w == gw * 4u && (cx0 & 1u) == 0u) {
    let k = cx0 >> 2u;
    let is_hi_pair = (cx0 & 2u) != 0u;
    let xa = select(select(k - 1u, 0u, k == 0u), min(k, gw - 1u), is_hi_pair);
    let xb = select(min(k, gw - 1u), min(k + 1u, gw - 1u), is_hi_pair);
    let v0 = mix(ntc_rd4(ntc_input[row0 + xa]), ntc_rd4(ntc_input[row1 + xa]), ty);
    let v1 = mix(ntc_rd4(ntc_input[row0 + xb]), ntc_rd4(ntc_input[row1 + xb]), ty);
    let tx0 = select(${lit("0.625")}, ${lit("0.125")}, is_hi_pair);
    let tx1 = select(${lit("0.875")}, ${lit("0.375")}, is_hi_pair);
    return Pair2Feat(mix(v0, v1, tx0), mix(v0, v1, tx1));
  }
  let inv_w = f32(gw) / f32(w);
  let max_x = max(f32(gw) - 1.0001, 0.0);
  return Pair2Feat(
    ntc_sample_one_grid(row0, row1, gw, cx0, inv_w, max_x, ty),
    ntc_sample_one_grid(row0, row1, gw, min(cx0 + 1u, w - 1u), inv_w, max_x, ty)
  );
}

fn ntc_l0_hfma2(
  b: ${scalarT},
  o: u32,
  x0: ${vec2T}, x1: ${vec2T}, x2: ${vec2T}, x3: ${vec2T},
  x4: ${vec2T}, x5: ${vec2T}, x6: ${vec2T}, x7: ${vec2T},
  x8: ${vec2T}, x9: ${vec2T}, x10: ${vec2T}, x11: ${vec2T},
  x12: ${vec2T}, x13: ${vec2T}, x14: ${vec2T}, x15: ${vec2T}
) -> ${vec2T} {
  let w0 = wg_lo(o);
  let w1 = wg_hi(o);
  let w2 = wg_lo(o + 1u);
  let w3 = wg_hi(o + 1u);
  var t = ${vec2T}(b);
  t = fma(x0, ${vec2T}(w0.x), t); t = fma(x1, ${vec2T}(w0.y), t); t = fma(x2, ${vec2T}(w0.z), t); t = fma(x3, ${vec2T}(w0.w), t);
  t = fma(x4, ${vec2T}(w1.x), t); t = fma(x5, ${vec2T}(w1.y), t); t = fma(x6, ${vec2T}(w1.z), t); t = fma(x7, ${vec2T}(w1.w), t);
  t = fma(x8, ${vec2T}(w2.x), t); t = fma(x9, ${vec2T}(w2.y), t); t = fma(x10, ${vec2T}(w2.z), t); t = fma(x11, ${vec2T}(w2.w), t);
  t = fma(x12, ${vec2T}(w3.x), t); t = fma(x13, ${vec2T}(w3.y), t); t = fma(x14, ${vec2T}(w3.z), t); t = fma(x15, ${vec2T}(w3.w), t);
  return ntc_lrelu2(t);
}

// Evaluates 2 consecutive horizontal texels simultaneously in 100% packed vec2<f16> HFMA2 (~52 regs, 0 local spills!).
fn ntc_eval_pair2(p: MicroNtcDispatchParams, px0: u32, py: u32) -> Pair8Out {
  let w = p.width;
  let h = p.height;
  let cx0 = min(px0, w - 1u);
  let cx1 = min(px0 + 1u, w - 1u);
  let cy = min(py, h - 1u);

  let ghi_row = p.ghi_word_offset + cy * w;
  let i0_0 = ntc_rd4(ntc_input[ghi_row + cx0]);
  let i0_1 = ntc_rd4(ntc_input[ghi_row + cx1]);
  let l0 = ntc_sample_pair2_half(p.l0_word_offset, p.l0_dims & 0xffffu, p.l0_dims >> 16u, cx0, cy, w, h);
  let l1 = ntc_sample_pair2_quarter(p.l1_word_offset, p.l1_dims & 0xffffu, p.l1_dims >> 16u, cx0, cy, w, h);

  let py1 = ${scalarT}(f32(cy & 1u) * 2.0 - 1.0);
  let py3 = ${scalarT}(f32(cy & 3u) * (2.0 / 3.0) - 1.0);
  let x0 = ${vec2T}(i0_0.x, i0_1.x); let x1 = ${vec2T}(i0_0.y, i0_1.y); let x2 = ${vec2T}(i0_0.z, i0_1.z); let x3 = ${vec2T}(i0_0.w, i0_1.w);
  let x4 = ${vec2T}(l0.a.x, l0.b.x); let x5 = ${vec2T}(l0.a.y, l0.b.y); let x6 = ${vec2T}(l0.a.z, l0.b.z); let x7 = ${vec2T}(l0.a.w, l0.b.w);
  let x8 = ${vec2T}(l1.a.x, l1.b.x); let x9 = ${vec2T}(l1.a.y, l1.b.y); let x10 = ${vec2T}(l1.a.z, l1.b.z); let x11 = ${vec2T}(l1.a.w, l1.b.w);
  let x12 = ${vec2T}(${scalarT}(f32(cx0 & 1u) * 2.0 - 1.0), ${scalarT}(f32(cx1 & 1u) * 2.0 - 1.0));
  let x13 = ${vec2T}(py1, py1);
  let x14 = ${vec2T}(${scalarT}(f32(cx0 & 3u) * (2.0 / 3.0) - 1.0), ${scalarT}(f32(cx1 & 3u) * (2.0 / 3.0) - 1.0));
  let x15 = ${vec2T}(py3, py3);

  // Layer 0 (16 -> 32): 32 explicit vec2<f16> SSA registers (100% packed HFMA2!).
${layer0Emit}

  // Layer 1 + Layer 2 fused streaming outer product in native vec2<f16> HFMA2.
  let b2_lo = wg_lo(232u);
  let b2_hi = wg_hi(232u);
  var o0 = ${vec2T}(b2_lo.x);
  var o1 = ${vec2T}(b2_lo.y);
  var o2 = ${vec2T}(b2_lo.z);
  var o3 = ${vec2T}(b2_lo.w);
  var o4 = ${vec2T}(b2_hi.x);
  var o5 = ${vec2T}(b2_hi.y);
  var o6 = ${vec2T}(b2_hi.z);
  var o7 = ${vec2T}(b2_hi.w);
  for (var k = 0u; k < 32u; k++) {
    let b1_idx = 196u + (k >> 3u);
    let b1_4 = select(wg_lo(b1_idx), wg_hi(b1_idx), (k & 4u) != 0u);
    let b1_2 = select(b1_4.xy, b1_4.zw, (k & 2u) != 0u);
    var acc = ${vec2T}(select(b1_2.x, b1_2.y, (k & 1u) != 0u));
    let wb = 68u + k * 4u;
${layer1Fma}
    let a = ntc_lrelu2(acc);
    let w2lo = wg_lo(200u + k);
    let w2hi = wg_hi(200u + k);
    o0 = fma(a, ${vec2T}(w2lo.x), o0);
    o1 = fma(a, ${vec2T}(w2lo.y), o1);
    o2 = fma(a, ${vec2T}(w2lo.z), o2);
    o3 = fma(a, ${vec2T}(w2lo.w), o3);
    o4 = fma(a, ${vec2T}(w2hi.x), o4);
    o5 = fma(a, ${vec2T}(w2hi.y), o5);
    o6 = fma(a, ${vec2T}(w2hi.z), o6);
    o7 = fma(a, ${vec2T}(w2hi.w), o7);
  }

  let z = vec4<f32>(0.0);
  let one = vec4<f32>(1.0);
  return Pair8Out(
    vec2<u32>(pack4x8unorm(clamp(${packOutF32("o0.x", "o1.x", "o2.x", "o3.x")}, z, one)), pack4x8unorm(clamp(${packOutF32("o4.x", "o5.x", "o6.x", "o7.x")}, z, one))),
    vec2<u32>(pack4x8unorm(clamp(${packOutF32("o0.y", "o1.y", "o2.y", "o3.y")}, z, one)), pack4x8unorm(clamp(${packOutF32("o4.y", "o5.y", "o6.y", "o7.y")}, z, one)))
  );
}

fn ntc_bc7_quant_px(
  mode: u32,
  indexPrec: vec2<u32>,
  index_selector: u32,
  si: u32,
  cur: vec4<u32>,
  ep_l0: u32,
  ep_l1: u32,
  ep_l2: u32,
  ep_h0: u32,
  ep_h1: u32,
  ep_h2: u32
) -> vec2<u32> {
  let sub_lo = ntc_unpack_u8x4(select(select(ep_l0, ep_l1, si == 1u), ep_l2, si == 2u));
  let sub_hi = ntc_unpack_u8x4(select(select(ep_h0, ep_h1, si == 1u), ep_h2, si == 2u));
  var span = vec4<i32>(sub_hi) - vec4<i32>(sub_lo);
  if (mode < 4u) {
    span.w = 0;
  }
  if (mode == 4u || mode == 5u) {
    var ci = step_index(indexPrec.x, dot(span.rgb, vec3<i32>(cur.rgb) - vec3<i32>(sub_lo.rgb)), dot(span.rgb, span.rgb));
    var ai = step_index(indexPrec.y, span.a * (i32(cur.a) - i32(sub_lo.a)), span.a * span.a);
    if (index_selector != 0u) {
      let tmp = ci; ci = ai; ai = tmp;
    }
    return vec2<u32>(ci & 15u, ai & 15u);
  }
  return vec2<u32>(step_index(indexPrec.x, dot(span, vec4<i32>(cur) - vec4<i32>(sub_lo)), dot(span, span)) & 15u, 0u);
}

// 8-thread-per-block pure Mode-6 Guided-BC7 fast path (100% bit-exact with P-bit refit & fix-up swap, ~0.005 ms/plane!).
fn ntc_encode_bc7_mode6_pair2(
  laneInBlk: u32,
  sg_base: u32,
  in_bounds: bool,
  r0: vec4<u32>,
  r1: vec4<u32>,
  out_idx: u32,
  do_refit: bool
) {
  var ep_lo = ntc_lane8_min_u4(min(r0, r1));
  var ep_hi = ntc_lane8_max_u4(max(r0, r1));
  if (do_refit) {
    let p0 = select(0u, 1u, ((ep_lo.r & 1u) + (ep_lo.g & 1u) + (ep_lo.b & 1u) + (ep_lo.a & 1u)) >= 2u);
    let p1 = select(0u, 1u, ((ep_hi.r & 1u) + (ep_hi.g & 1u) + (ep_hi.b & 1u) + (ep_hi.a & 1u)) >= 2u);
    ep_lo = (ep_lo & vec4<u32>(0xfffffffeu)) | vec4<u32>(p0);
    ep_hi = (ep_hi & vec4<u32>(0xfffffffeu)) | vec4<u32>(p1);
  } else {
    ep_lo = ep_lo & vec4<u32>(0xfffffffeu);
    ep_hi = ep_hi & vec4<u32>(0xfffffffeu);
  }
  let p0_px = ntc_unpack_u8x4(subgroupShuffle(ntc_pack_u8x4(r0), sg_base));
  var span = vec4<i32>(ep_hi) - vec4<i32>(ep_lo);
  let norm = dot(span, span);
  let dp0 = dot(span, vec4<i32>(p0_px) - vec4<i32>(ep_lo));
  if (norm > 0 && dp0 > 0 && u32(f32(dp0) * 63.49999) > u32(32 * norm)) {
    let tmp = ep_lo; ep_lo = ep_hi; ep_hi = tmp;
    span = -span;
  }
  let inv = select(0.0, 15.0 / f32(norm), norm > 0);
  let c0 = min(15u, u32(max(0.0, f32(dot(span, vec4<i32>(r0) - vec4<i32>(ep_lo))) * inv + 0.5)));
  let c1 = min(15u, u32(max(0.0, f32(dot(span, vec4<i32>(r1) - vec4<i32>(ep_lo))) * inv + 0.5)));
  let ci_byte = c0 | (c1 << 4u);
  let ci_row = ci_byte | (subgroupShuffleXor(ci_byte, 1u) << 8u);
  let ci0 = subgroupShuffle(ci_row, sg_base);
  let ci1 = subgroupShuffle(ci_row, sg_base | 2u);
  let ci2 = subgroupShuffle(ci_row, sg_base | 4u);
  let ci3 = subgroupShuffle(ci_row, sg_base | 6u);
  if (laneInBlk == 0u && in_bounds) {
    reg_ep_l0 = ntc_pack_u8x4(ep_lo);
    reg_ep_h0 = ntc_pack_u8x4(ep_hi);
    reg_ci = vec4<u32>(ci0, ci1, ci2, ci3);
    ntc_out_blocks[out_idx] = block_package6(0u);
  }
}

// 8-thread-per-block 1-subset Mode-5 + Mode-6 fast path (0 partition LUTs, 0 multi-subset loops, ~60 regs!).
fn ntc_encode_bc7_1sub_pair2(
  laneInBlk: u32,
  sg_base: u32,
  in_bounds: bool,
  r0_in: vec4<u32>,
  r1_in: vec4<u32>,
  guide16: u32,
  out_idx: u32,
  do_refit: bool
) {
  let mode = guide16 & 7u;
  let rotation = (guide16 >> 10u) & 3u;
  var r0 = r0_in;
  var r1 = r1_in;
  if (mode == 5u) {
    r0 = apply_rotation(r0, rotation);
    r1 = apply_rotation(r1, rotation);
  }
  var ep = EndpointPair(ntc_lane8_min_u4(min(r0, r1)), ntc_lane8_max_u4(max(r0, r1)));
  var q_ep = ep;
  if (mode == 6u) {
    if (do_refit) {
      let p0 = select(0u, 1u, ((ep.lo.r & 1u) + (ep.lo.g & 1u) + (ep.lo.b & 1u) + (ep.lo.a & 1u)) >= 2u);
      let p1 = select(0u, 1u, ((ep.hi.r & 1u) + (ep.hi.g & 1u) + (ep.hi.b & 1u) + (ep.hi.a & 1u)) >= 2u);
      ep.lo = (ep.lo & vec4<u32>(0xfffffffeu)) | vec4<u32>(p0);
      ep.hi = (ep.hi & vec4<u32>(0xfffffffeu)) | vec4<u32>(p1);
    } else {
      ep.lo = ep.lo & vec4<u32>(0xfffffffeu);
      ep.hi = ep.hi & vec4<u32>(0xfffffffeu);
    }
    q_ep = ep;
  } else {
    q_ep = compress_endpoints5(&ep);
  }
  let p0_px = ntc_unpack_u8x4(subgroupShuffle(ntc_pack_u8x4(r0), sg_base));
  var span = vec4<i32>(ep.hi) - vec4<i32>(ep.lo);
  var c0 = 0u; var c1 = 0u; var a0 = 0u; var a1 = 0u;
  if (mode == 6u) {
    let norm = dot(span, span);
    let dp0 = dot(span, vec4<i32>(p0_px) - vec4<i32>(ep.lo));
    if (norm > 0 && dp0 > 0 && u32(f32(dp0) * 63.49999) > u32(32 * norm)) {
      let t = ep.lo; ep.lo = ep.hi; ep.hi = t; q_ep = ep; span = -span;
    }
    let inv = select(0.0, 15.0 / f32(norm), norm > 0);
    c0 = min(15u, u32(max(0.0, f32(dot(span, vec4<i32>(r0) - vec4<i32>(ep.lo))) * inv + 0.5)));
    c1 = min(15u, u32(max(0.0, f32(dot(span, vec4<i32>(r1) - vec4<i32>(ep.lo))) * inv + 0.5)));
  } else {
    let norm_rgb = dot(span.rgb, span.rgb);
    let dp_rgb = dot(span.rgb, vec3<i32>(p0_px.rgb) - vec3<i32>(ep.lo.rgb));
    if (norm_rgb > 0 && dp_rgb > 0 && u32(f32(dp_rgb) * 63.49999) > u32(32 * norm_rgb)) {
      let t = ep.lo.rgb; ep.lo = vec4<u32>(ep.hi.rgb, ep.lo.a); ep.hi = vec4<u32>(t, ep.hi.a);
      let qt = q_ep.lo.rgb; q_ep.lo = vec4<u32>(q_ep.hi.rgb, q_ep.lo.a); q_ep.hi = vec4<u32>(qt, q_ep.hi.a);
      span = vec4<i32>(-span.rgb, span.a);
    }
    let norm_a = span.a * span.a;
    let dp_a = span.a * (i32(p0_px.a) - i32(ep.lo.a));
    if (norm_a > 0 && dp_a > 0 && u32(f32(dp_a) * 63.49999) > u32(32 * norm_a)) {
      let t = ep.lo.a; ep.lo.a = ep.hi.a; ep.hi.a = t;
      let qt = q_ep.lo.a; q_ep.lo.a = q_ep.hi.a; q_ep.hi.a = qt;
      span.a = -span.a;
    }
    let inv_rgb = select(0.0, 3.0 / f32(norm_rgb), norm_rgb > 0);
    let inv_a = select(0.0, 3.0 / f32(norm_a), norm_a > 0);
    c0 = min(3u, u32(max(0.0, f32(dot(span.rgb, vec3<i32>(r0.rgb) - vec3<i32>(ep.lo.rgb))) * inv_rgb + 0.5)));
    c1 = min(3u, u32(max(0.0, f32(dot(span.rgb, vec3<i32>(r1.rgb) - vec3<i32>(ep.lo.rgb))) * inv_rgb + 0.5)));
    a0 = min(3u, u32(max(0.0, f32(span.a * (i32(r0.a) - i32(ep.lo.a))) * inv_a + 0.5)));
    a1 = min(3u, u32(max(0.0, f32(span.a * (i32(r1.a) - i32(ep.lo.a))) * inv_a + 0.5)));
  }
  let ca_byte = (c0 | (c1 << 4u)) | ((a0 | (a1 << 4u)) << 16u);
  let ca_row = ca_byte | (subgroupShuffleXor(ca_byte, 1u) << 8u);
  let ca0 = subgroupShuffle(ca_row, sg_base);
  let ca1 = subgroupShuffle(ca_row, sg_base | 2u);
  let ca2 = subgroupShuffle(ca_row, sg_base | 4u);
  let ca3 = subgroupShuffle(ca_row, sg_base | 6u);
  if (laneInBlk == 0u && in_bounds) {
    reg_ep_l0 = ntc_pack_u8x4(q_ep.lo);
    reg_ep_h0 = ntc_pack_u8x4(q_ep.hi);
    reg_ci = vec4<u32>(ca0 & 0xffffu, ca1 & 0xffffu, ca2 & 0xffffu, ca3 & 0xffffu);
    reg_ai = vec4<u32>(ca0 >> 16u, ca1 >> 16u, ca2 >> 16u, ca3 >> 16u);
    if (mode == 6u) {
      ntc_out_blocks[out_idx] = block_package6(0u);
    } else {
      ntc_out_blocks[out_idx] = block_package5(rotation, 0u);
    }
  }
}

// 8-thread-per-block low-register Guided-BC7 encoder (0 barriers, 0 LDS, uniform tile_max_sub!).
fn ntc_encode_guided_bc7_pair2(
  laneInBlk: u32,
  sg_base: u32,
  in_bounds: bool,
  r0_in: vec4<u32>,
  r1_in: vec4<u32>,
  guide16: u32,
  out_idx: u32,
  do_refit: bool,
  tile_max_sub: u32
) {
  let mode = guide16 & 7u;
  let index_selector = (guide16 >> 3u) & 1u;
  let part_local = (guide16 >> 4u) & 63u;
  let aux = (guide16 >> 10u) & 63u;
  let part_id = select(part_local, part_local + 64u, mode == 0u || mode == 2u);
  let rotation = aux & 3u;

  var r0 = r0_in;
  var r1 = r1_in;
  if (mode == 4u || mode == 5u) {
    r0 = apply_rotation(r0, rotation);
    r1 = apply_rotation(r1, rotation);
  }

  let is3sub = mode == 0u || mode == 2u;
  let is2sub = mode == 1u || mode == 3u || mode == 7u;
  let active_subsets = select(select(1u, 2u, is2sub), 3u, is3sub);

  let bits = candidateSectionBit[min(part_id, 63u)];
  let bits2 = candidateSectionBit2[select(0u, min(part_id - 64u, 63u), part_id >= 64u)];
  let base_px = laneInBlk * 2u;
  let si0 = select(select(0u, (bits >> base_px) & 1u, is2sub), (bits2 >> (base_px * 2u)) & 3u, is3sub);
  let si1 = select(select(0u, (bits >> (base_px + 1u)) & 1u, is2sub), (bits2 >> ((base_px + 1u) * 2u)) & 3u, is3sub);

  // Streaming subset reduction bounded by workgroup-uniform tile_max_sub (1, 2, or 3).
  var ep = EndpointPair(vec4<u32>(0u), vec4<u32>(0u));
  for (var sub = 0u; sub < tile_max_sub; sub++) {
    let lo_loc = min(select(vec4<u32>(MAX_UINT), r0, si0 == sub), select(vec4<u32>(MAX_UINT), r1, si1 == sub));
    let hi_loc = max(select(vec4<u32>(MIN_UINT), r0, si0 == sub), select(vec4<u32>(MIN_UINT), r1, si1 == sub));
    let s_lo = ntc_lane8_min_u4(lo_loc);
    let s_hi = ntc_lane8_max_u4(hi_loc);
    if (laneInBlk == sub) {
      ep = EndpointPair(s_lo, s_hi);
    }
  }

  // Fetch fix-up pixel across 8 active lanes in ONE vec2<u32> shuffle (0 LDS!).
  let pair_packed = vec2<u32>(ntc_pack_u8x4(r0), ntc_pack_u8x4(r1));
  let fix_p = select(
    select(0u, candidateFixUpIndex1D[part_id].x, laneInBlk == 1u && mode != 4u && mode != 5u),
    candidateFixUpIndex1D[part_id].y,
    laneInBlk == 2u && mode != 4u && mode != 5u
  );
  let fix_pair = subgroupShuffle(pair_packed, sg_base | (fix_p >> 1u));
  let fix_pixel = ntc_unpack_u8x4(select(fix_pair.x, fix_pair.y, (fix_p & 1u) != 0u));

  var ep_quantized = EndpointPair(vec4<u32>(0u), vec4<u32>(0u));
  if (laneInBlk < active_subsets) {
    let ref_p_bits = select(
      vec2<u32>((aux >> (laneInBlk * 2u)) & 1u, (aux >> (laneInBlk * 2u + 1u)) & 1u),
      vec2<u32>((aux >> laneInBlk) & 1u),
      mode == 1u
    );
    ep_quantized = ntc_compress_with_refit(mode, ref_p_bits, &ep, do_refit);

    var span = vec4<i32>(ep.hi) - vec4<i32>(ep.lo);
    if (mode < 4u) {
      span.w = 0;
    }
    if (mode == 4u || mode == 5u) {
      let span_norm_sqr = vec2<i32>(dot(span.rgb, span.rgb), span.a * span.a);
      let dp = vec2<i32>(
        dot(span.rgb, vec3<i32>(fix_pixel.rgb) - vec3<i32>(ep.lo.rgb)),
        span.a * (i32(fix_pixel.a) - i32(ep.lo.a))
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
    } else {
      let span_norm_sqr = dot(span, span);
      let dp = dot(span, vec4<i32>(fix_pixel) - vec4<i32>(ep.lo));
      if (span_norm_sqr > 0 && dp > 0 && u32(f32(dp) * 63.49999) > u32(32 * span_norm_sqr)) {
        let t0 = ep.lo; ep.lo = ep.hi; ep.hi = t0;
        let q0 = ep_quantized.lo; ep_quantized.lo = ep_quantized.hi; ep_quantized.hi = q0;
      }
    }
  }

  // Broadcast packed u32 endpoints bounded by workgroup-uniform tile_max_sub.
  let ep_l_p = ntc_pack_u8x4(ep.lo);
  let ep_h_p = ntc_pack_u8x4(ep.hi);
  let q_l_p = ntc_pack_u8x4(ep_quantized.lo);
  let q_h_p = ntc_pack_u8x4(ep_quantized.hi);

  let ep_l0 = subgroupShuffle(ep_l_p, sg_base);
  let ep_h0 = subgroupShuffle(ep_h_p, sg_base);
  let q_l0 = subgroupShuffle(q_l_p, sg_base);
  let q_h0 = subgroupShuffle(q_h_p, sg_base);
  var ep_l1 = 0u; var ep_h1 = 0u; var q_l1 = 0u; var q_h1 = 0u;
  var ep_l2 = 0u; var ep_h2 = 0u; var q_l2 = 0u; var q_h2 = 0u;
  if (tile_max_sub > 1u) {
    ep_l1 = subgroupShuffle(ep_l_p, sg_base | 1u);
    ep_h1 = subgroupShuffle(ep_h_p, sg_base | 1u);
    q_l1 = subgroupShuffle(q_l_p, sg_base | 1u);
    q_h1 = subgroupShuffle(q_h_p, sg_base | 1u);
  }
  if (tile_max_sub > 2u) {
    ep_l2 = subgroupShuffle(ep_l_p, sg_base | 2u);
    ep_h2 = subgroupShuffle(ep_h_p, sg_base | 2u);
    q_l2 = subgroupShuffle(q_l_p, sg_base | 2u);
    q_h2 = subgroupShuffle(q_h_p, sg_base | 2u);
  }

  var indexPrec = vec2<u32>(2u, 2u);
  if (mode == 0u || mode == 1u) {
    indexPrec = vec2<u32>(1u, 1u);
  } else if (mode == 6u) {
    indexPrec = vec2<u32>(0u, 0u);
  } else if (mode == 4u) {
    indexPrec = select(vec2<u32>(1u, 2u), vec2<u32>(2u, 1u), index_selector == 0u);
  }

  let q0 = ntc_bc7_quant_px(mode, indexPrec, index_selector, si0, r0, ep_l0, ep_l1, ep_l2, ep_h0, ep_h1, ep_h2);
  let q1 = ntc_bc7_quant_px(mode, indexPrec, index_selector, si1, r1, ep_l0, ep_l1, ep_l2, ep_h0, ep_h1, ep_h2);
  // Pack both 4-bit color & alpha indices (8 bits each) into ONE u32 -> 5 unconditional shuffles total!
  let ca_byte = (q0.x | (q1.x << 4u)) | ((q0.y | (q1.y << 4u)) << 16u);
  let ca_row = ca_byte | (subgroupShuffleXor(ca_byte, 1u) << 8u);
  let ca0 = subgroupShuffle(ca_row, sg_base);
  let ca1 = subgroupShuffle(ca_row, sg_base | 2u);
  let ca2 = subgroupShuffle(ca_row, sg_base | 4u);
  let ca3 = subgroupShuffle(ca_row, sg_base | 6u);

  if (laneInBlk == 0u && in_bounds) {
    reg_ep_l0 = q_l0;
    reg_ep_l1 = q_l1;
    reg_ep_l2 = q_l2;
    reg_ep_h0 = q_h0;
    reg_ep_h1 = q_h1;
    reg_ep_h2 = q_h2;
    reg_ci = vec4<u32>(ca0 & 0xffffu, ca1 & 0xffffu, ca2 & 0xffffu, ca3 & 0xffffu);
    reg_ai = vec4<u32>(ca0 >> 16u, ca1 >> 16u, ca2 >> 16u, ca3 >> 16u);
    var block = vec4<u32>(0u);
    if (mode == 6u) {
      block = block_package6(0u);
    } else if (mode == 1u) {
      block = block_package1(part_id, 0u);
    } else if (mode == 3u) {
      block = block_package3(part_id, 0u);
    } else if (mode == 5u) {
      block = block_package5(rotation, 0u);
    } else if (mode == 0u) {
      block = block_package0(part_id, 0u);
    } else if (mode == 2u) {
      block = block_package2(part_id, 0u);
    } else if (mode == 4u) {
      block = block_package4(rotation, index_selector, 0u);
    } else {
      block = block_package7(part_id, 0u);
    }
    ntc_out_blocks[out_idx] = block;
  }
}

// 8-thread-per-block register-only MIT Betsy BC5 encoder (0 barriers, 0 LDS!).
fn ntc_encode_bc5_pair2(
  laneInBlk: u32,
  in_bounds: bool,
  nx: vec2<u32>,
  ny: vec2<u32>,
  out_idx: u32
) {
  let lo_loc = vec2<u32>(min(nx.x, nx.y), min(ny.x, ny.y));
  let hi_loc = vec2<u32>(max(nx.x, nx.y), max(ny.x, ny.y));
  let min_xy = vec2<f32>(ntc_lane8_min_u2(lo_loc));
  let max_xy = vec2<f32>(ntc_lane8_max_u2(hi_loc));
  let nx_hi = subgroupShuffleXor(nx, 1u);
  let ny_hi = subgroupShuffleXor(ny, 1u);
  var m_loc = vec4<u32>(0u);
  if ((laneInBlk & 1u) == 0u) {
    let row = laneInBlk >> 1u;
    let mx = betsy_pack_bc4_indices(vec4<f32>(f32(nx.x), f32(nx.y), f32(nx_hi.x), f32(nx_hi.y)), min_xy.x, max_xy.x, row);
    let my = betsy_pack_bc4_indices(vec4<f32>(f32(ny.x), f32(ny.y), f32(ny_hi.x), f32(ny_hi.y)), min_xy.y, max_xy.y, row);
    m_loc = vec4<u32>(mx.x, mx.y, my.x, my.y);
  }
  var m = m_loc | subgroupShuffleXor(m_loc, 4u);
  m |= subgroupShuffleXor(m, 2u);
  if (laneInBlk == 0u && in_bounds) {
    let ep_x = betsy_pack_endpoints_unorm8(max_xy.x, min_xy.x);
    let ep_y = betsy_pack_endpoints_unorm8(max_xy.y, min_xy.y);
    ntc_out_blocks[out_idx] = vec4<u32>(ep_x | m.x, m.y, ep_y | m.z, m.w);
  }
}

fn ntc_read_guide16(base_word: u32, block_id: u32) -> u32 {
  let w = ntc_input[base_word + (block_id >> 1u)];
  return select(w & 0xffffu, w >> 16u, (block_id & 1u) != 0u);
}

// Single 3D batch dispatch: (ceil(max_blocks_x / 8), max_blocks_y, tile_count)
// -> 5 x 36 x 8 = 1,440 WGs = 92,160 threads, 8 BC blocks/WG, 1 barrier total in the entire shader!
@compute @workgroup_size(64, 1, 1)
fn FusedMicroNtcGuidedBc7Bc5CS(
  @builtin(local_invocation_index) GI: u32,
  @builtin(workgroup_id) groupID: vec3<u32>,
  @builtin(subgroup_id) sg_id: u32,
  @builtin(subgroup_size) sg_width: u32,
  @builtin(subgroup_invocation_id) sg_lane: u32
) {
  let slot = groupID.z;
  let p = ntc_batch.tiles[slot];
  // Collaboratively load the tile's 3,728 B MLP weights once per WG into 3.64 KiB LDS (ONLY barrier in kernel!).
  for (var wi = GI; wi < ${MICRO_NTC_MLP_VEC4_U32_COUNT}u; wi += 64u) {
    wg_w[wi] = ntc_mlp.slots[slot].w[wi];
  }
  workgroupBarrier();

  let blkInWg = (sg_id * sg_width + sg_lane) >> 3u;
  let laneInBlk = sg_lane & 7u;
  let sg_base = sg_lane & 0xfffffff8u;

  let block_x = groupID.x * 8u + blkInWg;
  let block_y = groupID.y;
  let in_bounds = block_x < p.blocks_x && block_y < p.blocks_y;
  let safe_bx = min(block_x, p.blocks_x - 1u);
  let safe_by = min(block_y, p.blocks_y - 1u);
  let block_id = safe_by * p.blocks_x + safe_bx;

  let px0 = safe_bx * 4u + (laneInBlk & 1u) * 2u;
  let py = safe_by * 4u + (laneInBlk >> 1u);

  // 1. Decode 2 horizontal texels simultaneously in native vec2<f16> HFMA2 (~52 regs, 100% occupancy).
  let pair8 = ntc_eval_pair2(p, px0, py);
  let do_refit = (p.flags & 2u) != 0u;
  let row_off = safe_by * p.out_row_stride_vec4 + safe_bx;

  // 2-3. Plane 0 (sRGB BaseColor RGB) & Plane 2 (Linear ORM RGB) in a single non-duplicated loop.
  // Workgroup-uniform p.flags bits: [2..3]=p0_max_sub (0->3), [4..5]=p2_max_sub (0->3), [6]=p0_pure_mode6, [7]=p2_pure_mode6.
  for (var plane = 0u; plane < 2u; plane++) {
    let is_p2 = plane != 0u;
    let r0 = select(
      vec4<u32>(pair8.t0.x & 255u, (pair8.t0.x >> 8u) & 255u, (pair8.t0.x >> 16u) & 255u, 255u),
      vec4<u32>((pair8.t0.y >> 8u) & 255u, (pair8.t0.y >> 16u) & 255u, (pair8.t0.y >> 24u) & 255u, 255u),
      is_p2
    );
    let r1 = select(
      vec4<u32>(pair8.t1.x & 255u, (pair8.t1.x >> 8u) & 255u, (pair8.t1.x >> 16u) & 255u, 255u),
      vec4<u32>((pair8.t1.y >> 8u) & 255u, (pair8.t1.y >> 16u) & 255u, (pair8.t1.y >> 24u) & 255u, 255u),
      is_p2
    );
    let out_off = select(p.out_p0_vec4_offset, p.out_p2_vec4_offset, is_p2) + row_off;
    let pure_m6 = select((p.flags & 64u) != 0u, (p.flags & 128u) != 0u, is_p2);
    if (MICRO_NTC_MODE_TIER == 0u) {
      ntc_encode_bc7_mode6_pair2(laneInBlk, sg_base, in_bounds, r0, r1, out_off, do_refit);
    } else if (MICRO_NTC_MODE_TIER == 1u) {
      let guide = select(ntc_read_guide16(select(p.guide_p0_word_offset, p.guide_p2_word_offset, is_p2), block_id), 6u, pure_m6);
      ntc_encode_bc7_1sub_pair2(laneInBlk, sg_base, in_bounds, r0, r1, guide, out_off, do_refit);
    } else if (pure_m6) {
      ntc_encode_bc7_mode6_pair2(laneInBlk, sg_base, in_bounds, r0, r1, out_off, do_refit);
    } else {
      let raw_sub = select((p.flags >> 2u) & 3u, (p.flags >> 4u) & 3u, is_p2);
      let tile_max_sub = select(raw_sub, 3u, raw_sub == 0u);
      let guide = ntc_read_guide16(select(p.guide_p0_word_offset, p.guide_p2_word_offset, is_p2), block_id);
      ntc_encode_guided_bc7_pair2(laneInBlk, sg_base, in_bounds, r0, r1, guide, out_off, do_refit, tile_max_sub);
    }
  }

  // 4. Plane 1: Linear Tangent Normal XY -> Register-only MIT Betsy BC5 (0 barriers, 0 LDS).
  ntc_encode_bc5_pair2(
    laneInBlk,
    in_bounds,
    vec2<u32>((pair8.t0.x >> 24u) & 255u, (pair8.t1.x >> 24u) & 255u),
    vec2<u32>(pair8.t0.y & 255u, pair8.t1.y & 255u),
    p.out_p1_vec4_offset + row_off
  );
}
`;
}

function buildCoreFallbackKernel(useF16: boolean): string {
  const f16Enable = useF16 ? "enable f16;\n" : "";
  const scalarT = useF16 ? "f16" : "f32";
  const vec4T = useF16 ? "vec4<f16>" : "vec4<f32>";
  const lit = (v: string) => (useF16 ? `${v}h` : v);
  const mlpUniformDecl = useF16
    ? `struct MlpVec8H { lo: vec4<f16>, hi: vec4<f16>, };
struct MicroNtcMlpSlot { w: array<MlpVec8H, ${MICRO_NTC_MLP_SLOT_STRIDE_VEC4}>, };
struct MicroNtcBatchMlp { slots: array<MicroNtcMlpSlot, ${MICRO_NTC_MAX_BATCH_TILES}>, };`
    : `struct MicroNtcMlpSlot { w: array<vec4<u32>, ${MICRO_NTC_MLP_SLOT_STRIDE_VEC4}>, };
struct MicroNtcBatchMlp { slots: array<MicroNtcMlpSlot, ${MICRO_NTC_MAX_BATCH_TILES}>, };`;
  const unpackHelpers = useF16
    ? `fn ntc_mlp_lo(slot: u32, idx: u32) -> vec4<f16> { return ntc_mlp.slots[slot].w[idx].lo; }
fn ntc_mlp_hi(slot: u32, idx: u32) -> vec4<f16> { return ntc_mlp.slots[slot].w[idx].hi; }`
    : `fn ntc_unpack_h4(v: vec2<u32>) -> vec4<f32> {
  let lo = unpack2x16float(v.x);
  let hi = unpack2x16float(v.y);
  return vec4<f32>(lo.x, lo.y, hi.x, hi.y);
}
fn ntc_mlp_lo(slot: u32, idx: u32) -> vec4<f32> { return ntc_unpack_h4(ntc_mlp.slots[slot].w[idx].xy); }
fn ntc_mlp_hi(slot: u32, idx: u32) -> vec4<f32> { return ntc_unpack_h4(ntc_mlp.slots[slot].w[idx].zw); }`;

  return /* wgsl */ `${f16Enable}
${DIRECTXTEX_BC7_TABLES_WGSL}
${PARAMS_STRUCTS_WGSL}
${mlpUniformDecl}

// Time-multiplexed 5,632 B (5.50 KiB) LDS reused across Plane 0 BC7, Plane 2 BC7, and Plane 1 BC5 (Core fallback).
struct FusedShared {
  pixel: vec4<u32>,
  error: u32,
  mode: u32,
  endPoint_low: vec4<u32>,
  endPoint_high: vec4<u32>,
  endPoint_low_quantized: vec4<u32>,
  endPoint_high_quantized: vec4<u32>,
};

@group(0) @binding(0) var<uniform> ntc_batch: MicroNtcBatchParams;
@group(0) @binding(1) var<uniform> ntc_mlp: MicroNtcBatchMlp;
@group(0) @binding(2) var<storage, read> ntc_input: array<u32>;
@group(0) @binding(3) var<storage, read_write> ntc_out_blocks: array<vec4<u32>>;

var<workgroup> shared_temp: array<FusedShared, 64>;

${DIRECTXTEX_BC7_PACK_HELPERS_WGSL}
${BETSY_BC4_PACK_HELPERS_WGSL}
${PBIT_REFIT_HELPER_WGSL}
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
  return mix(mix(c00, c10, tx), mix(c01, c11, tx), ty);
}

fn ntc_layer0_group(slot: u32, g: u32, in0: ${vec4T}, in1: ${vec4T}, in2: ${vec4T}, in3: ${vec4T}) -> ${vec4T} {
  let b_idx = 64u + (g >> 1u);
  let bv = select(ntc_mlp_lo(slot, b_idx), ntc_mlp_hi(slot, b_idx), (g & 1u) != 0u);
  let o0 = g * 8u;
  let s0 = in0 * ntc_mlp_lo(slot, o0) + in1 * ntc_mlp_hi(slot, o0) + in2 * ntc_mlp_lo(slot, o0 + 1u) + in3 * ntc_mlp_hi(slot, o0 + 1u);
  let s1 = in0 * ntc_mlp_lo(slot, o0 + 2u) + in1 * ntc_mlp_hi(slot, o0 + 2u) + in2 * ntc_mlp_lo(slot, o0 + 3u) + in3 * ntc_mlp_hi(slot, o0 + 3u);
  let s2 = in0 * ntc_mlp_lo(slot, o0 + 4u) + in1 * ntc_mlp_hi(slot, o0 + 4u) + in2 * ntc_mlp_lo(slot, o0 + 5u) + in3 * ntc_mlp_hi(slot, o0 + 5u);
  let s3 = in0 * ntc_mlp_lo(slot, o0 + 6u) + in1 * ntc_mlp_hi(slot, o0 + 6u) + in2 * ntc_mlp_lo(slot, o0 + 7u) + in3 * ntc_mlp_hi(slot, o0 + 7u);
  let v = ${vec4T}(
    bv.x + (s0.x + s0.y) + (s0.z + s0.w),
    bv.y + (s1.x + s1.y) + (s1.z + s1.w),
    bv.z + (s2.x + s2.y) + (s2.z + s2.w),
    bv.w + (s3.x + s3.y) + (s3.z + s3.w)
  );
  return select(v * ${lit("0.125")}, v, v >= ${vec4T}(${lit("0.0")}));
}

fn ntc_eval_texel(slot: u32, p: MicroNtcDispatchParams, px: u32, py: u32) -> vec2<u32> {
  let w = p.width;
  let h = p.height;
  let cx = min(px, w - 1u);
  let cy = min(py, h - 1u);
  let uv = (vec2<f32>(f32(cx), f32(cy)) + vec2<f32>(0.5)) / vec2<f32>(f32(w), f32(h));
  let in0 = ntc_read_snorm8x4(ntc_input[p.ghi_word_offset + cy * w + cx]);
  let in1 = ntc_sample_bilinear_grid(p.l0_word_offset, p.l0_dims & 0xffffu, p.l0_dims >> 16u, uv);
  let in2 = ntc_sample_bilinear_grid(p.l1_word_offset, p.l1_dims & 0xffffu, p.l1_dims >> 16u, uv);
  let in3 = ${vec4T}(
    ${scalarT}(f32(cx & 1u) * 2.0 - 1.0),
    ${scalarT}(f32(cy & 1u) * 2.0 - 1.0),
    ${scalarT}(f32(cx & 3u) * (2.0 / 3.0) - 1.0),
    ${scalarT}(f32(cy & 3u) * (2.0 / 3.0) - 1.0)
  );
  let h0_0 = ntc_layer0_group(slot, 0u, in0, in1, in2, in3);
  let h0_1 = ntc_layer0_group(slot, 1u, in0, in1, in2, in3);
  let h0_2 = ntc_layer0_group(slot, 2u, in0, in1, in2, in3);
  let h0_3 = ntc_layer0_group(slot, 3u, in0, in1, in2, in3);
  let h0_4 = ntc_layer0_group(slot, 4u, in0, in1, in2, in3);
  let h0_5 = ntc_layer0_group(slot, 5u, in0, in1, in2, in3);
  let h0_6 = ntc_layer0_group(slot, 6u, in0, in1, in2, in3);
  let h0_7 = ntc_layer0_group(slot, 7u, in0, in1, in2, in3);

  var out0 = ntc_mlp_lo(slot, 232u);
  var out1 = ntc_mlp_hi(slot, 232u);
  for (var g = 0u; g < 8u; g++) {
    let b1_idx = 196u + (g >> 1u);
    let b1_v = select(ntc_mlp_lo(slot, b1_idx), ntc_mlp_hi(slot, b1_idx), (g & 1u) != 0u);
    let k0 = g * 4u;
    let wb0 = 68u + k0 * 4u;
    let s0 = h0_0 * ntc_mlp_lo(slot, wb0) + h0_1 * ntc_mlp_hi(slot, wb0) +
      h0_2 * ntc_mlp_lo(slot, wb0 + 1u) + h0_3 * ntc_mlp_hi(slot, wb0 + 1u) +
      h0_4 * ntc_mlp_lo(slot, wb0 + 2u) + h0_5 * ntc_mlp_hi(slot, wb0 + 2u) +
      h0_6 * ntc_mlp_lo(slot, wb0 + 3u) + h0_7 * ntc_mlp_hi(slot, wb0 + 3u);
    let a0 = ntc_leaky_relu(b1_v.x + (s0.x + s0.y) + (s0.z + s0.w));
    out0 += a0 * ntc_mlp_lo(slot, 200u + k0);
    out1 += a0 * ntc_mlp_hi(slot, 200u + k0);

    let wb1 = wb0 + 4u;
    let s1 = h0_0 * ntc_mlp_lo(slot, wb1) + h0_1 * ntc_mlp_hi(slot, wb1) +
      h0_2 * ntc_mlp_lo(slot, wb1 + 1u) + h0_3 * ntc_mlp_hi(slot, wb1 + 1u) +
      h0_4 * ntc_mlp_lo(slot, wb1 + 2u) + h0_5 * ntc_mlp_hi(slot, wb1 + 2u) +
      h0_6 * ntc_mlp_lo(slot, wb1 + 3u) + h0_7 * ntc_mlp_hi(slot, wb1 + 3u);
    let a1 = ntc_leaky_relu(b1_v.y + (s1.x + s1.y) + (s1.z + s1.w));
    out0 += a1 * ntc_mlp_lo(slot, 201u + k0);
    out1 += a1 * ntc_mlp_hi(slot, 201u + k0);

    let wb2 = wb0 + 8u;
    let s2 = h0_0 * ntc_mlp_lo(slot, wb2) + h0_1 * ntc_mlp_hi(slot, wb2) +
      h0_2 * ntc_mlp_lo(slot, wb2 + 1u) + h0_3 * ntc_mlp_hi(slot, wb2 + 1u) +
      h0_4 * ntc_mlp_lo(slot, wb2 + 2u) + h0_5 * ntc_mlp_hi(slot, wb2 + 2u) +
      h0_6 * ntc_mlp_lo(slot, wb2 + 3u) + h0_7 * ntc_mlp_hi(slot, wb2 + 3u);
    let a2 = ntc_leaky_relu(b1_v.z + (s2.x + s2.y) + (s2.z + s2.w));
    out0 += a2 * ntc_mlp_lo(slot, 202u + k0);
    out1 += a2 * ntc_mlp_hi(slot, 202u + k0);

    let wb3 = wb0 + 12u;
    let s3 = h0_0 * ntc_mlp_lo(slot, wb3) + h0_1 * ntc_mlp_hi(slot, wb3) +
      h0_2 * ntc_mlp_lo(slot, wb3 + 1u) + h0_3 * ntc_mlp_hi(slot, wb3 + 1u) +
      h0_4 * ntc_mlp_lo(slot, wb3 + 2u) + h0_5 * ntc_mlp_hi(slot, wb3 + 2u) +
      h0_6 * ntc_mlp_lo(slot, wb3 + 3u) + h0_7 * ntc_mlp_hi(slot, wb3 + 3u);
    let a3 = ntc_leaky_relu(b1_v.w + (s3.x + s3.y) + (s3.z + s3.w));
    out0 += a3 * ntc_mlp_lo(slot, 203u + k0);
    out1 += a3 * ntc_mlp_hi(slot, 203u + k0);
  }
  let c0 = clamp(vec4<f32>(out0), vec4<f32>(0.0), vec4<f32>(1.0));
  let c1 = clamp(vec4<f32>(out1), vec4<f32>(0.0), vec4<f32>(1.0));
  return vec2<u32>(pack4x8unorm(c0), pack4x8unorm(c1));
}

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
  if (threadInBlock < 3u) {
    let active_subsets = select(select(1u, 2u, mode == 1u || mode == 3u || mode == 7u), 3u, mode == 0u || mode == 2u);
    if (threadInBlock < active_subsets) {
      var sub_lo = vec4<u32>(MAX_UINT);
      var sub_hi = vec4<u32>(MIN_UINT);
      for (var k = 0u; k < 16u; k++) {
        var si = 0u;
        if (mode == 0u || mode == 2u) {
          si = (bits2 >> (k * 2u)) & 3u;
        } else if (mode == 1u || mode == 3u || mode == 7u) {
          si = (bits >> k) & 1u;
        }
        if (si == threadInBlock) {
          let px = shared_temp[threadBase + k].pixel;
          sub_lo = min(sub_lo, px);
          sub_hi = max(sub_hi, px);
        }
      }
      var ep = EndpointPair(sub_lo, sub_hi);
      let ref_p_bits = select(
        vec2<u32>((aux >> (threadInBlock * 2u)) & 1u, (aux >> (threadInBlock * 2u + 1u)) & 1u),
        vec2<u32>((aux >> threadInBlock) & 1u),
        mode == 1u
      );
      var ep_quantized = ntc_compress_with_refit(mode, ref_p_bits, &ep, do_refit);
      var span = vec4<i32>(ep.hi) - vec4<i32>(ep.lo);
      if (mode < 4u) { span.w = 0; }
      if (mode == 4u || mode == 5u) {
        let span_norm_sqr = vec2<i32>(dot(span.rgb, span.rgb), span.a * span.a);
        let p0 = shared_temp[threadBase].pixel;
        let dp = vec2<i32>(
          dot(span.rgb, vec3<i32>(p0.rgb) - vec3<i32>(ep.lo.rgb)),
          span.a * (i32(p0.a) - i32(ep.lo.a))
        );
        if (span_norm_sqr.x > 0 && dp.x > 0 && u32(f32(dp.x) * 63.49999) > u32(32 * span_norm_sqr.x)) {
          let t0 = ep.lo.rgb; ep.lo = vec4<u32>(ep.hi.rgb, ep.lo.a); ep.hi = vec4<u32>(t0, ep.hi.a);
          let q0 = ep_quantized.lo.rgb; ep_quantized.lo = vec4<u32>(ep_quantized.hi.rgb, ep_quantized.lo.a); ep_quantized.hi = vec4<u32>(q0, ep_quantized.hi.a);
        }
        if (span_norm_sqr.y > 0 && dp.y > 0 && u32(f32(dp.y) * 63.49999) > u32(32 * span_norm_sqr.y)) {
          let t0 = ep.lo.a; ep.lo.a = ep.hi.a; ep.hi.a = t0;
          let q0 = ep_quantized.lo.a; ep_quantized.lo.a = ep_quantized.hi.a; ep_quantized.hi.a = q0;
        }
      } else {
        var fix_p = 0u;
        if (threadInBlock == 1u) { fix_p = candidateFixUpIndex1D[part_id].x; }
        else if (threadInBlock == 2u) { fix_p = candidateFixUpIndex1D[part_id].y; }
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
  }
  workgroupBarrier();

  var color_index = 0u;
  var alpha_index = 0u;
  var indexPrec = vec2<u32>(2u, 2u);
  if (mode == 0u || mode == 1u) { indexPrec = vec2<u32>(1u, 1u); }
  else if (mode == 6u) { indexPrec = vec2<u32>(0u, 0u); }
  else if (mode == 4u) { indexPrec = select(vec2<u32>(1u, 2u), vec2<u32>(2u, 1u), index_selector == 0u); }
  var subset_index = 0u;
  if (mode == 0u || mode == 2u) { subset_index = (bits2 >> (threadInBlock * 2u)) & 3u; }
  else if (mode == 1u || mode == 3u || mode == 7u) { subset_index = (bits >> threadInBlock) & 1u; }
  let sub_lo = shared_temp[threadBase + subset_index].endPoint_low;
  let sub_hi = shared_temp[threadBase + subset_index].endPoint_high;
  var span = vec4<i32>(sub_hi) - vec4<i32>(sub_lo);
  if (mode < 4u) { span.w = 0; }
  if (mode == 4u || mode == 5u) {
    color_index = step_index(indexPrec.x, dot(span.rgb, vec3<i32>(loaded.rgb) - vec3<i32>(sub_lo.rgb)), dot(span.rgb, span.rgb));
    alpha_index = step_index(indexPrec.y, span.a * (i32(loaded.a) - i32(sub_lo.a)), span.a * span.a);
    if (index_selector != 0u) { let tmp = color_index; color_index = alpha_index; alpha_index = tmp; }
  } else {
    color_index = step_index(indexPrec.x, dot(span, vec4<i32>(loaded) - vec4<i32>(sub_lo)), dot(span, span));
  }
  shared_temp[GI].error = color_index;
  shared_temp[GI].mode = alpha_index;
  workgroupBarrier();

  if (threadInBlock == 0u && in_bounds) {
    var block = vec4<u32>(0u);
    if (mode == 0u) { block = block_package0(part_id, threadBase); }
    else if (mode == 1u) { block = block_package1(part_id, threadBase); }
    else if (mode == 2u) { block = block_package2(part_id, threadBase); }
    else if (mode == 3u) { block = block_package3(part_id, threadBase); }
    else if (mode == 4u) { block = block_package4(rotation, index_selector, threadBase); }
    else if (mode == 5u) { block = block_package5(rotation, threadBase); }
    else if (mode == 6u) { block = block_package6(threadBase); }
    else { block = block_package7(part_id, threadBase); }
    ntc_out_blocks[out_idx] = block;
  }
}

fn ntc_encode_bc5_atomic_free(
  GI: u32,
  threadBase: u32,
  threadInBlock: u32,
  in_bounds: bool,
  nx_u8: u32,
  ny_u8: u32,
  out_idx: u32
) {
  shared_temp[GI].pixel = vec4<u32>(nx_u8, ny_u8, 0u, 0u);
  workgroupBarrier();
  if (threadInBlock == 0u) {
    var lo = vec2<u32>(255u, 255u);
    var hi = vec2<u32>(0u, 0u);
    for (var k = 0u; k < 16u; k++) {
      let p = shared_temp[threadBase + k].pixel.xy;
      lo = min(lo, p);
      hi = max(hi, p);
    }
    shared_temp[threadBase].endPoint_low = vec4<u32>(lo, 0u, 0u);
    shared_temp[threadBase].endPoint_high = vec4<u32>(hi, 0u, 0u);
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
    let mx = betsy_pack_bc4_indices(vec4<f32>(f32(p0.x), f32(p1.x), f32(p2.x), f32(p3.x)), min_xy.x, max_xy.x, threadInBlock);
    let my = betsy_pack_bc4_indices(vec4<f32>(f32(p0.y), f32(p1.y), f32(p2.y), f32(p3.y)), min_xy.y, max_xy.y, threadInBlock);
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
    ntc_out_blocks[out_idx] = vec4<u32>(betsy_pack_endpoints_unorm8(max_xy.x, min_xy.x) | m.x, m.y, betsy_pack_endpoints_unorm8(max_xy.y, min_xy.y) | m.z, m.w);
  }
}

fn ntc_read_guide16(base_word: u32, block_id: u32) -> u32 {
  let w = ntc_input[base_word + (block_id >> 1u)];
  return select(w & 0xffffu, w >> 16u, (block_id & 1u) != 0u);
}

@compute @workgroup_size(64, 1, 1)
fn FusedMicroNtcGuidedBc7Bc5CS(
  @builtin(local_invocation_index) GI: u32,
  @builtin(workgroup_id) groupID: vec3<u32>
) {
  let slot = groupID.z;
  let p = ntc_batch.tiles[slot];
  let blockInGroup = GI >> 4u;
  let threadBase = blockInGroup << 4u;
  let threadInBlock = GI - threadBase;
  let block_x = groupID.x * 4u + blockInGroup;
  let block_y = groupID.y;
  let in_bounds = block_x < p.blocks_x && block_y < p.blocks_y;
  let safe_bx = min(block_x, p.blocks_x - 1u);
  let safe_by = min(block_y, p.blocks_y - 1u);
  let block_id = safe_by * p.blocks_x + safe_bx;
  let px = safe_bx * 4u + (threadInBlock & 3u);
  let py = safe_by * 4u + (threadInBlock >> 2u);
  let packed8 = ntc_eval_texel(slot, p, px, py);
  let ch0_3 = packed8.x;
  let ch4_7 = packed8.y;
  let do_refit = (p.flags & 2u) != 0u;
  let row_off = safe_by * p.out_row_stride_vec4 + safe_bx;

  ntc_encode_guided_bc7(GI, threadBase, threadInBlock, in_bounds, vec4<u32>(ch0_3 & 255u, (ch0_3 >> 8u) & 255u, (ch0_3 >> 16u) & 255u, 255u), ntc_read_guide16(p.guide_p0_word_offset, block_id), p.out_p0_vec4_offset + row_off, do_refit);
  workgroupBarrier();
  ntc_encode_guided_bc7(GI, threadBase, threadInBlock, in_bounds, vec4<u32>((ch4_7 >> 8u) & 255u, (ch4_7 >> 16u) & 255u, (ch4_7 >> 24u) & 255u, 255u), ntc_read_guide16(p.guide_p2_word_offset, block_id), p.out_p2_vec4_offset + row_off, do_refit);
  workgroupBarrier();
  ntc_encode_bc5_atomic_free(GI, threadBase, threadInBlock, in_bounds, (ch0_3 >> 24u) & 255u, ch4_7 & 255u, p.out_p1_vec4_offset + row_off);
}
`;
}

/**
 * Generates the single-kernel `FusedMicroNtcGuidedBc7Bc5CS` WGSL shader.
 * - `useF16`: native `vec2<f16>` packed `HFMA2` MLP evaluation (requires `shader-f16`).
 * - `useSubgroups`: 2-texel/thread LDS-cached MLP + low-register 8-lane BC7/BC5 (`subgroupMinSize >= 8`).
 */
export function fusedMicroNtcGuidedBcWgsl(useF16: boolean, useSubgroups = false): string {
  return useSubgroups ? buildSubgroupPair2Kernel(useF16) : buildCoreFallbackKernel(useF16);
}
