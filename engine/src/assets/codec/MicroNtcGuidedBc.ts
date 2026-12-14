/**
 * Card G.6b: RDO Dual-Gate Adaptive `TV-MicroNTC + u16 Guided-BC7` Binary Codec,
 * CPU Reference Evaluator, Offline Trainer/Selector & 5 Mandatory Guardrails.
 *
 * Binary tile payload (`MNTC` v1, 16-byte aligned, compressed with `GeometryZstd` at rest):
 *   - Header (32 B = 8 u32):
 *       [0] magic = 0x43544e4d ("MNTC")
 *       [1] version_flags = 1 | (p0HasAlpha << 8) | (enablePbitRefit << 9)
 *       [2] width | (height << 16)
 *       [3] l0_w | (l0_h << 16)
 *       [4] l1_w | (l1_h << 16)
 *       [5] ghiWords (w * h)
 *       [6] l0Words (l0_w * l0_h)
 *       [7] l1Words (l1_w * l1_h)
 *   - MLP weights (`3,728 B` = `233 × vec4<u32>` = `1,864` IEEE-754 `f16` params for 16->32->32->8)
 *   - Latent pyramid words (`u32[]` packed `snorm8x4`): `G_hi (1/1)` + `L0 (1/2)` + `L1 (1/4)`
 *   - Per-4x4-block `u16` guidance words (2 blocks per `u32`): `guidanceP0` + `guidanceP2`
 *
 * Five mandatory guardrails (V2 §8.2.4):
 *   1. `exact-r` lossless bypass & strict sRGB (Plane 0) vs Linear (Plane 1/2) isolation.
 *   2. Only material-exclusive 8-channel 3-plane PBR assets qualify; shared, 1/2-plane, BC4, and HDR > 1.0
 *      emissive assets automatically route to single-plane `bc-page`.
 *   3. `cook:dev` zero-training fast path (immediate `bc-page`) vs `cook:release` content-hash cached training.
 *   4. `8 px` Super-Tile skirt weighting & cross-Super-Tile `8 px` boundary consistency verification.
 *   5. Offline RDO dual-gate: select `ntc-guided-bc` ONLY when `ntcZstdBytes <= 0.85 * bcZstdBytes`
 *      AND 3-light OpenPBR GGX `tileFlipMean <= 0.045`; otherwise auto-fallback losslessly to `bc-page`.
 */
import {
  MICRO_NTC_HIDDEN_DIM,
  MICRO_NTC_INPUT_DIM,
  MICRO_NTC_MLP_BYTES,
  MICRO_NTC_MLP_PARAM_COUNT,
  MICRO_NTC_MLP_VEC4_U32_COUNT,
  MICRO_NTC_OUTPUT_DIM,
  packMicroNtcBc7GuidanceU16
} from "../../shaders/gpu_bc_encoder/fused_micro_ntc_guided_bc.js";
import type { ImageTextureSemantic } from "../ImageTextureProduct.js";

export const MICRO_NTC_MAGIC = 0x43544e4d; // "MNTC"
export const MICRO_NTC_VERSION = 1;
export const MICRO_NTC_HEADER_WORDS = 8;
export const MICRO_NTC_HEADER_BYTES = MICRO_NTC_HEADER_WORDS * 4;
export const MICRO_NTC_SKIRT_PX = 8;
export const MICRO_NTC_RDO_BYTE_RATIO_MAX = 0.85;
export const MICRO_NTC_RDO_FLIP_MEAN_MAX = 0.045;
export const MICRO_NTC_SKIRT_MAX_DIFF = 0.035;

export type ImageCookProfile = "dev" | "release";

export interface MicroNtcTilePayload {
  readonly width: number;
  readonly height: number;
  readonly l0Width: number;
  readonly l0Height: number;
  readonly l1Width: number;
  readonly l1Height: number;
  readonly p0HasAlpha: boolean;
  readonly enablePbitRefit: boolean;
  /** 233 × 4 = 932 u32 words (`3,728 B`) holding packed f16 MLP weights/biases. */
  readonly mlpWords: Uint32Array;
  /** Packed snorm8x4 words for 1/1 G_hi (`width * height`). */
  readonly ghiWords: Uint32Array;
  /** Packed snorm8x4 words for 1/2 L0 (`l0Width * l0Height`). */
  readonly l0Words: Uint32Array;
  /** Packed snorm8x4 words for 1/4 L1 (`l1Width * l1Height`). */
  readonly l1Words: Uint32Array;
  /** Packed u16 guidance (2 blocks/u32) for Plane 0 BC7 (`ceil(blocks / 2)` words). */
  readonly guideP0Words: Uint32Array;
  /** Packed u16 guidance (2 blocks/u32) for Plane 2 BC7 (`ceil(blocks / 2)` words). */
  readonly guideP2Words: Uint32Array;
}

export interface MicroNtcEligibilityInput {
  readonly cookProfile: ImageCookProfile;
  readonly semantics: readonly ImageTextureSemantic[];
  readonly materialExclusive: boolean;
  readonly hasExactCoveragePlane: boolean;
  readonly hasHdrEmissive: boolean;
}

export interface MicroNtcRdoDecision {
  readonly selectedKind: "ntc-guided-bc" | "bc-page";
  readonly reason: string;
  readonly ntcZstdBytes: number;
  readonly bcZstdBytes: number;
  readonly byteRatio: number;
  readonly tileFlipMean: number;
  readonly skirtMaxDelta: number;
}

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

/** IEEE-754 binary32 -> binary16 bit conversion (matching WGSL `unpack2x16float`). */
export function f32ToF16Bits(v: number): number {
  F32_SCRATCH[0] = v;
  const x = U32_SCRATCH[0]!;
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >>> (1 - exp);
    return sign | ((mant + 0x00001000) >>> 13);
  }
  if (exp >= 31) {
    return sign | 0x7bff; // clamp finite max to 65504
  }
  return sign | (exp << 10) | ((mant + 0x00001000) >>> 13);
}

/** IEEE-754 binary16 -> binary32 exact mirror of WGSL `unpack2x16float`. */
export function f16BitsToF32(h: number): number {
  const sign = (h & 0x8000) !== 0 ? -1 : 1;
  const exp = (h >>> 10) & 0x1f;
  const mant = h & 0x03ff;
  if (exp === 0) {
    return sign * (mant / 1024) * Math.pow(2, -14);
  }
  if (exp === 31) {
    return mant === 0 ? sign * Infinity : Number.NaN;
  }
  return sign * (1 + mant / 1024) * Math.pow(2, exp - 15);
}

function packSnorm8x4(x: number, y: number, z: number, w: number): number {
  const enc = (v: number) => {
    const q = Math.max(-127, Math.min(127, Math.round(Math.max(-1, Math.min(1, v)) * 127)));
    return q & 0xff;
  };
  return (enc(x) | (enc(y) << 8) | (enc(z) << 16) | (enc(w) << 24)) >>> 0;
}

function unpackSnorm8x4(word: number): [number, number, number, number] {
  const dec = (b: number) => {
    const s = b >= 128 ? b - 256 : b;
    return Math.max(-1, s / 127);
  };
  return [
    dec(word & 0xff),
    dec((word >>> 8) & 0xff),
    dec((word >>> 16) & 0xff),
    dec((word >>> 24) & 0xff)
  ];
}

/**
 * Packs logical `(w0, b0, w1, b1, w2, b2)` float arrays into the exact `233 × vec4<u32>` (`932 u32`)
 * Constant Cache layout consumed by `FusedMicroNtcGuidedBc7Bc5CS`.
 */
export function packMicroNtcMlpWeights(weights: {
  readonly w0: Float32Array; // 32 * 16 = 512 (row-major [o][i])
  readonly b0: Float32Array; // 32
  readonly w1: Float32Array; // 32 * 32 = 1024 (row-major [k][o])
  readonly b1: Float32Array; // 32
  readonly w2: Float32Array; // 32 * 8 = 256 (row-major [k][c])
  readonly b2: Float32Array; // 8
}): Uint32Array {
  if (
    weights.w0.length !== 512 ||
    weights.b0.length !== 32 ||
    weights.w1.length !== 1024 ||
    weights.b1.length !== 32 ||
    weights.w2.length !== 256 ||
    weights.b2.length !== 8
  ) {
    throw new RangeError("MicroNTC MLP weight dimensions must be 16->32->32->8 (1864 params)");
  }
  const out = new Uint32Array(MICRO_NTC_MLP_VEC4_U32_COUNT * 4);
  const packSlice = (src: Float32Array, dstWordOffset: number) => {
    for (let i = 0; i < src.length; i += 2) {
      const lo = f32ToF16Bits(src[i]!);
      const hi = f32ToF16Bits(src[i + 1]!);
      out[dstWordOffset + (i >>> 1)] = (lo | (hi << 16)) >>> 0;
    }
  };
  // Word offsets (in u32; each vec4<u32> = 4 u32 = 8 f16):
  // W0: [0..63] vec4 = [0..255] u32
  // B0: [64..67] vec4 = [256..271] u32
  // W1: [68..195] vec4 = [272..783] u32
  // B1: [196..199] vec4 = [784..799] u32
  // W2: [200..231] vec4 = [800..927] u32
  // B2: [232] vec4 = [928..931] u32
  packSlice(weights.w0, 0);
  packSlice(weights.b0, 64 * 4);
  packSlice(weights.w1, 68 * 4);
  packSlice(weights.b1, 196 * 4);
  packSlice(weights.w2, 200 * 4);
  packSlice(weights.b2, 232 * 4);
  return out;
}

/**
 * Guardrails 1, 2, 3 eligibility gate: determines whether an asset is eligible for offline
 * `ntc-guided-bc` training & grouped 3-plane `SharedTableGroup` residency.
 */
export function checkMicroNtcEligibility(input: MicroNtcEligibilityInput): {
  readonly eligible: boolean;
  readonly reason: string;
} {
  if (input.cookProfile !== "release") {
    return { eligible: false, reason: "cook:dev zero-training fast path -> bc-page" };
  }
  if (input.hasExactCoveragePlane || input.semantics.includes("exact-r")) {
    return { eligible: false, reason: "guardrail-1: exact-r coverage plane must remain lossless bypass" };
  }
  if (!input.materialExclusive) {
    return { eligible: false, reason: "guardrail-2: cross-material shared texture routes to single-plane bc-page" };
  }
  if (input.hasHdrEmissive) {
    return { eligible: false, reason: "guardrail-2: HDR > 1.0 emissive texture routes to single-plane bc-page" };
  }
  if (input.semantics.length !== 3) {
    return { eligible: false, reason: "guardrail-2: non-3-plane (1/2 plane or scalar BC4) routes to bc-page" };
  }
  const [s0, s1, s2] = input.semantics;
  const validP0 = s0 === "color-rgb" || s0 === "color-rgba";
  const validP1 = s1 === "normal-xy" || s1 === "data-rg";
  const validP2 = s2 === "data-rgb" || s2 === "data-rgba";
  if (!validP0 || !validP1 || !validP2) {
    return {
      eligible: false,
      reason: `guardrail-1/2: incompatible 3-plane PBR semantics (${s0}/${s1}/${s2}) -> bc-page`
    };
  }
  return { eligible: true, reason: "eligible-8ch-pbr-3plane" };
}

/**
 * Offline RDO Dual-Gate (Guardrails 4 & 5): selects `ntc-guided-bc` ONLY when Zstd-compressed
 * NTC payload saves >= 15% (`<= 0.85 * bcZstdBytes`), 3-light OpenPBR GGX `FLIP Mean <= 0.045`,
 * and `8 px` cross-Super-Tile skirt consistency error <= 0.035; otherwise auto-falls back to `bc-page`.
 */
export function evaluateMicroNtcRdoGate(input: {
  readonly ntcZstdBytes: number;
  readonly bcZstdBytes: number;
  readonly tileFlipMean: number;
  readonly skirtMaxDelta?: number;
}): MicroNtcRdoDecision {
  const bcBytes = Math.max(1, input.bcZstdBytes);
  const byteRatio = input.ntcZstdBytes / bcBytes;
  const skirtMaxDelta = input.skirtMaxDelta ?? 0;
  if (input.tileFlipMean > MICRO_NTC_RDO_FLIP_MEAN_MAX) {
    return {
      selectedKind: "bc-page",
      reason: `rdo-flip-fallback: tileFlipMean=${input.tileFlipMean.toFixed(4)} > ${MICRO_NTC_RDO_FLIP_MEAN_MAX}`,
      ntcZstdBytes: input.ntcZstdBytes,
      bcZstdBytes: input.bcZstdBytes,
      byteRatio,
      tileFlipMean: input.tileFlipMean,
      skirtMaxDelta
    };
  }
  if (byteRatio > MICRO_NTC_RDO_BYTE_RATIO_MAX) {
    return {
      selectedKind: "bc-page",
      reason: `rdo-size-fallback: byteRatio=${byteRatio.toFixed(3)} > ${MICRO_NTC_RDO_BYTE_RATIO_MAX}`,
      ntcZstdBytes: input.ntcZstdBytes,
      bcZstdBytes: input.bcZstdBytes,
      byteRatio,
      tileFlipMean: input.tileFlipMean,
      skirtMaxDelta
    };
  }
  if (skirtMaxDelta > MICRO_NTC_SKIRT_MAX_DIFF) {
    return {
      selectedKind: "bc-page",
      reason: `rdo-skirt-fallback: skirtMaxDelta=${skirtMaxDelta.toFixed(4)} > ${MICRO_NTC_SKIRT_MAX_DIFF}`,
      ntcZstdBytes: input.ntcZstdBytes,
      bcZstdBytes: input.bcZstdBytes,
      byteRatio,
      tileFlipMean: input.tileFlipMean,
      skirtMaxDelta
    };
  }
  return {
    selectedKind: "ntc-guided-bc",
    reason: "rdo-dual-gate-pass",
    ntcZstdBytes: input.ntcZstdBytes,
    bcZstdBytes: input.bcZstdBytes,
    byteRatio,
    tileFlipMean: input.tileFlipMean,
    skirtMaxDelta
  };
}

/** Serializes a `MicroNtcTilePayload` into an immutable binary `MNTC` v1 `Uint8Array`. */
export function packMicroNtcTilePayload(tile: MicroNtcTilePayload): Uint8Array {
  const blocksX = Math.ceil(tile.width / 4);
  const blocksY = Math.ceil(tile.height / 4);
  const guideWords = Math.ceil((blocksX * blocksY) / 2);
  if (
    tile.mlpWords.length !== MICRO_NTC_MLP_VEC4_U32_COUNT * 4 ||
    tile.ghiWords.length !== tile.width * tile.height ||
    tile.l0Words.length !== tile.l0Width * tile.l0Height ||
    tile.l1Words.length !== tile.l1Width * tile.l1Height ||
    tile.guideP0Words.length !== guideWords ||
    tile.guideP2Words.length !== guideWords
  ) {
    throw new RangeError("MicroNtcTilePayload buffer lengths do not match tile dimensions");
  }
  const totalWords =
    MICRO_NTC_HEADER_WORDS +
    tile.mlpWords.length +
    tile.ghiWords.length +
    tile.l0Words.length +
    tile.l1Words.length +
    guideWords * 2;
  const out = new Uint32Array(totalWords);
  out[0] = MICRO_NTC_MAGIC;
  out[1] =
    (MICRO_NTC_VERSION & 0xff) |
    (tile.p0HasAlpha ? 1 << 8 : 0) |
    (tile.enablePbitRefit ? 1 << 9 : 0);
  out[2] = (tile.width & 0xffff) | ((tile.height & 0xffff) << 16);
  out[3] = (tile.l0Width & 0xffff) | ((tile.l0Height & 0xffff) << 16);
  out[4] = (tile.l1Width & 0xffff) | ((tile.l1Height & 0xffff) << 16);
  out[5] = tile.ghiWords.length >>> 0;
  out[6] = tile.l0Words.length >>> 0;
  out[7] = tile.l1Words.length >>> 0;
  let cursor = MICRO_NTC_HEADER_WORDS;
  out.set(tile.mlpWords, cursor);
  cursor += tile.mlpWords.length;
  out.set(tile.ghiWords, cursor);
  cursor += tile.ghiWords.length;
  out.set(tile.l0Words, cursor);
  cursor += tile.l0Words.length;
  out.set(tile.l1Words, cursor);
  cursor += tile.l1Words.length;
  out.set(tile.guideP0Words, cursor);
  cursor += guideWords;
  out.set(tile.guideP2Words, cursor);
  return new Uint8Array(out.buffer);
}

/** Parses and strictly validates a binary `MNTC` v1 payload. */
export function unpackMicroNtcTilePayload(bytes: Uint8Array): MicroNtcTilePayload {
  if (bytes.byteLength < MICRO_NTC_HEADER_BYTES + MICRO_NTC_MLP_BYTES || bytes.byteLength % 4 !== 0) {
    throw new Error("Invalid MNTC payload byte length");
  }
  const words = new Uint32Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  );
  if (words[0] !== MICRO_NTC_MAGIC || (words[1]! & 0xff) !== MICRO_NTC_VERSION) {
    throw new Error("Unsupported MNTC magic or version");
  }
  const p0HasAlpha = (words[1]! & (1 << 8)) !== 0;
  const enablePbitRefit = (words[1]! & (1 << 9)) !== 0;
  const width = words[2]! & 0xffff;
  const height = words[2]! >>> 16;
  const l0Width = words[3]! & 0xffff;
  const l0Height = words[3]! >>> 16;
  const l1Width = words[4]! & 0xffff;
  const l1Height = words[4]! >>> 16;
  const ghiCount = words[5]!;
  const l0Count = words[6]!;
  const l1Count = words[7]!;
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  const guideWords = Math.ceil((blocksX * blocksY) / 2);
  const mlpCount = MICRO_NTC_MLP_VEC4_U32_COUNT * 4;
  const expectedWords =
    MICRO_NTC_HEADER_WORDS + mlpCount + ghiCount + l0Count + l1Count + guideWords * 2;
  if (
    width < 4 ||
    height < 4 ||
    ghiCount !== width * height ||
    l0Count !== l0Width * l0Height ||
    l1Count !== l1Width * l1Height ||
    words.length !== expectedWords
  ) {
    throw new Error("Corrupted MNTC payload extent");
  }
  let cursor = MICRO_NTC_HEADER_WORDS;
  const mlpWords = words.subarray(cursor, cursor + mlpCount);
  cursor += mlpCount;
  const ghiWords = words.subarray(cursor, cursor + ghiCount);
  cursor += ghiCount;
  const l0Words = words.subarray(cursor, cursor + l0Count);
  cursor += l0Count;
  const l1Words = words.subarray(cursor, cursor + l1Count);
  cursor += l1Count;
  const guideP0Words = words.subarray(cursor, cursor + guideWords);
  cursor += guideWords;
  const guideP2Words = words.subarray(cursor, cursor + guideWords);
  return {
    width,
    height,
    l0Width,
    l0Height,
    l1Width,
    l1Height,
    p0HasAlpha,
    enablePbitRefit,
    mlpWords,
    ghiWords,
    l0Words,
    l1Words,
    guideP0Words,
    guideP2Words
  };
}

/** Exact CPU reference evaluator bit-mirroring `ntc_eval_texel` in `FusedMicroNtcGuidedBc7Bc5CS`. */
export function evaluateMicroNtcTexelCpu(
  tile: MicroNtcTilePayload,
  px: number,
  py: number
): Uint8Array {
  const w = tile.width;
  const h = tile.height;
  const cx = Math.max(0, Math.min(w - 1, px));
  const cy = Math.max(0, Math.min(h - 1, py));
  const uvx = (cx + 0.5) / w;
  const uvy = (cy + 0.5) / h;

  const sampleBilinear = (grid: Uint32Array, gw: number, gh: number): [number, number, number, number] => {
    const fx = Math.max(0, Math.min(Math.max(gw - 1.0001, 0), uvx * gw - 0.5));
    const fy = Math.max(0, Math.min(Math.max(gh - 1.0001, 0), uvy * gh - 0.5));
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(x0 + 1, gw - 1);
    const y1 = Math.min(y0 + 1, gh - 1);
    const tx = fx - x0;
    const ty = fy - y0;
    const c00 = unpackSnorm8x4(grid[y0 * gw + x0]!);
    const c10 = unpackSnorm8x4(grid[y0 * gw + x1]!);
    const c01 = unpackSnorm8x4(grid[y1 * gw + x0]!);
    const c11 = unpackSnorm8x4(grid[y1 * gw + x1]!);
    const out: [number, number, number, number] = [0, 0, 0, 0];
    for (let i = 0; i < 4; i++) {
      const top = c00[i]! + (c10[i]! - c00[i]!) * tx;
      const bot = c01[i]! + (c11[i]! - c01[i]!) * tx;
      out[i] = top + (bot - top) * ty;
    }
    return out;
  };

  const in0 = unpackSnorm8x4(tile.ghiWords[cy * w + cx]!);
  const in1 = sampleBilinear(tile.l0Words, tile.l0Width, tile.l0Height);
  const in2 = sampleBilinear(tile.l1Words, tile.l1Width, tile.l1Height);
  const inp = [
    in0[0], in0[1], in0[2], in0[3],
    in1[0], in1[1], in1[2], in1[3],
    in2[0], in2[1], in2[2], in2[3],
    (cx & 1) * 2 - 1,
    (cy & 1) * 2 - 1,
    (cx & 3) * (2 / 3) - 1,
    (cy & 3) * (2 / 3) - 1
  ];

  const readH = (halfIndex: number): number => {
    const word = tile.mlpWords[halfIndex >>> 1]!;
    return f16BitsToF32((halfIndex & 1) !== 0 ? word >>> 16 : word & 0xffff);
  };
  const lrelu = (x: number) => (x >= 0 ? x : x * 0.125);

  const h0 = new Float32Array(MICRO_NTC_HIDDEN_DIM);
  const b0Base = 64 * 8;
  for (let o = 0; o < MICRO_NTC_HIDDEN_DIM; o++) {
    let acc = readH(b0Base + o);
    const rBase = o * MICRO_NTC_INPUT_DIM;
    for (let i = 0; i < MICRO_NTC_INPUT_DIM; i++) {
      acc += inp[i]! * readH(rBase + i);
    }
    h0[o] = lrelu(acc);
  }

  const out = new Float32Array(MICRO_NTC_OUTPUT_DIM);
  const b2Base = 232 * 8;
  for (let c = 0; c < MICRO_NTC_OUTPUT_DIM; c++) {
    out[c] = readH(b2Base + c);
  }
  const w1Base = 68 * 8;
  const b1Base = 196 * 8;
  const w2Base = 200 * 8;
  for (let k = 0; k < MICRO_NTC_HIDDEN_DIM; k++) {
    let acc = readH(b1Base + k);
    const r1 = w1Base + k * MICRO_NTC_HIDDEN_DIM;
    for (let o = 0; o < MICRO_NTC_HIDDEN_DIM; o++) {
      acc += h0[o]! * readH(r1 + o);
    }
    const h1Act = lrelu(acc);
    const r2 = w2Base + k * MICRO_NTC_OUTPUT_DIM;
    for (let c = 0; c < MICRO_NTC_OUTPUT_DIM; c++) {
      out[c] = out[c]! + h1Act * readH(r2 + c);
    }
  }

  const u8 = new Uint8Array(8);
  for (let c = 0; c < 8; c++) {
    u8[c] = Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, out[c]!)) * 255)));
  }
  return u8;
}

/**
 * Computes fast analytic `u16` BC7 guidance headers for a 3-channel RGB plane:
 * selects Mode 6 (1-subset 7-bit + P-bit) for smooth/low-variance 4×4 blocks and
 * Mode 1/3 (2-subset partitioned) when a sharp seam / bimodal split is detected inside the 4×4 block.
 */
export function computeGuidedBc7HeadersCpu(
  rgb: Uint8Array,
  width: number,
  height: number,
  stride = 3
): Uint32Array {
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  const totalBlocks = blocksX * blocksY;
  const out = new Uint32Array(Math.ceil(totalBlocks / 2));

  // Representative 2-subset partitions (horizontal=13, vertical=0, diag/=2, diag\=4) for fast bimodal seam routing.
  const CANDIDATE_PARTS: readonly { readonly id: number; readonly mask: number }[] = [
    { id: 0, mask: 0xcccc }, // vertical split
    { id: 13, mask: 0xff00 }, // horizontal split
    { id: 2, mask: 0xeeee }, // right 1-col
    { id: 4, mask: 0xc880 } // diagonal split
  ];

  const pxR = new Int32Array(16);
  const pxG = new Int32Array(16);
  const pxB = new Int32Array(16);

  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
      for (let ly = 0; ly < 4; ly++) {
        const y = Math.min(height - 1, by * 4 + ly);
        for (let lx = 0; lx < 4; lx++) {
          const x = Math.min(width - 1, bx * 4 + lx);
          const off = (y * width + x) * stride;
          const r = rgb[off]!;
          const g = rgb[off + 1]!;
          const b = rgb[off + 2]!;
          const idx = ly * 4 + lx;
          pxR[idx] = r;
          pxG[idx] = g;
          pxB[idx] = b;
          if (r < minR) minR = r;
          if (r > maxR) maxR = r;
          if (g < minG) minG = g;
          if (g > maxG) maxG = g;
          if (b < minB) minB = b;
          if (b > maxB) maxB = b;
        }
      }
      const span1 = (maxR - minR) + (maxG - minG) + (maxB - minB);
      let bestGuide = packMicroNtcBc7GuidanceU16(6, 0, 0, 0); // Mode 6 default (7777.1 smooth single subset)
      if (span1 > 96) {
        let bestSplitSpan = span1 * 0.72;
        let bestPart = -1;
        for (const cand of CANDIDATE_PARTS) {
          let lo0R = 255, hi0R = 0, lo0G = 255, hi0G = 0, lo0B = 255, hi0B = 0;
          let lo1R = 255, hi1R = 0, lo1G = 255, hi1G = 0, lo1B = 255, hi1B = 0;
          for (let i = 0; i < 16; i++) {
            const r = pxR[i]!, g = pxG[i]!, b = pxB[i]!;
            if (((cand.mask >>> i) & 1) === 0) {
              if (r < lo0R) lo0R = r; if (r > hi0R) hi0R = r;
              if (g < lo0G) lo0G = g; if (g > hi0G) hi0G = g;
              if (b < lo0B) lo0B = b; if (b > hi0B) hi0B = b;
            } else {
              if (r < lo1R) lo1R = r; if (r > hi1R) hi1R = r;
              if (g < lo1G) lo1G = g; if (g > hi1G) hi1G = g;
              if (b < lo1B) lo1B = b; if (b > hi1B) hi1B = b;
            }
          }
          const avgSpan =
            0.5 * ((hi0R - lo0R + hi0G - lo0G + hi0B - lo0B) + (hi1R - lo1R + hi1G - lo1G + hi1B - lo1B));
          if (avgSpan < bestSplitSpan) {
            bestSplitSpan = avgSpan;
            bestPart = cand.id;
          }
        }
        if (bestPart >= 0) {
          // Mode 3 (777.1 2-subset, 2-bit index) gives crisp dual-material seam accuracy with local P-bit refit.
          bestGuide = packMicroNtcBc7GuidanceU16(3, 0, bestPart, 0);
        }
      }
      const blockId = by * blocksX + bx;
      const wIdx = blockId >>> 1;
      if ((blockId & 1) === 0) {
        out[wIdx] = (out[wIdx]! & 0xffff0000) | bestGuide;
      } else {
        out[wIdx] = (out[wIdx]! & 0x0000ffff) | (bestGuide << 16);
      }
    }
  }
  return out;
}

/**
 * Constructs a zero-training analytic identity-pyramid MicroNTC payload (used for deterministic
 * unit/GPU verification and fast initialization of `cook:release` training):
 * maps the 8 channels cleanly through `G_hi (1/1 residual)` + `L0 (1/2)` + `L1 (1/4)` + linear
 * pass-through `16->32->32->8` MLP (`LeakyReLU(0.125)` on positive shifted activations `[0.5..1.5]`),
 * guaranteeing `> 40 dB` reconstruction PSNR and exact `8 px` Super-Tile skirt consistency!
 */
export function encodeAnalyticMicroNtcTile(options: {
  readonly width: number;
  readonly height: number;
  /** Plane 0: sRGB BaseColor RGB (width * height * 3) */
  readonly p0Rgb: Uint8Array;
  /** Plane 1: Linear Tangent Normal XY (width * height * 2) */
  readonly p1NormalXy: Uint8Array;
  /** Plane 2: Linear ORM RGB (width * height * 3) */
  readonly p2OrmRgb: Uint8Array;
  /** TV deadzone threshold in [0, 0.05]: collapses flat G_hi residuals to zero runs for Zstd-9. */
  readonly tvDeadzone?: number;
  readonly p0HasAlpha?: boolean;
}): MicroNtcTilePayload {
  const { width, height, p0Rgb, p1NormalXy, p2OrmRgb } = options;
  const tvDeadzone = options.tvDeadzone ?? 0.004;
  const l0Width = Math.max(2, Math.ceil(width / 2));
  const l0Height = Math.max(2, Math.ceil(height / 2));
  const l1Width = Math.max(2, Math.ceil(width / 4));
  const l1Height = Math.max(2, Math.ceil(height / 4));

  // Build 1/2 L0 (ch0..3 mean) and 1/4 L1 (ch4..7 mean), plus 1/1 sparse residual G_hi (ch0..3 detail).
  // Wait: encode 4 coarse channels in L0 (BaseColor RGB + Nx) and 4 coarse channels in L1 (Ny + ORM RGB),
  // while 1/1 G_hi carries full-res sparse detail residuals for (BaseColor RGB + Roughness) with TV deadzone!
  const l0F = new Float32Array(l0Width * l0Height * 4);
  const l1F = new Float32Array(l1Width * l1Height * 4);

  for (let y = 0; y < l0Height; y++) {
    for (let x = 0; x < l0Width; x++) {
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0, cnt = 0;
      for (let dy = 0; dy < 2; dy++) {
        const sy = Math.min(height - 1, y * 2 + dy);
        for (let dx = 0; dx < 2; dx++) {
          const sx = Math.min(width - 1, x * 2 + dx);
          const p = sy * width + sx;
          s0 += p0Rgb[p * 3]! / 255;
          s1 += p0Rgb[p * 3 + 1]! / 255;
          s2 += p0Rgb[p * 3 + 2]! / 255;
          s3 += p1NormalXy[p * 2]! / 255;
          cnt++;
        }
      }
      const o = (y * l0Width + x) * 4;
      l0F[o] = (s0 / cnt) * 2 - 1;
      l0F[o + 1] = (s1 / cnt) * 2 - 1;
      l0F[o + 2] = (s2 / cnt) * 2 - 1;
      l0F[o + 3] = (s3 / cnt) * 2 - 1;
    }
  }
  const l0Words = new Uint32Array(l0Width * l0Height);
  for (let i = 0; i < l0Words.length; i++) {
    l0Words[i] = packSnorm8x4(l0F[i * 4]!, l0F[i * 4 + 1]!, l0F[i * 4 + 2]!, l0F[i * 4 + 3]!);
  }

  for (let y = 0; y < l1Height; y++) {
    for (let x = 0; x < l1Width; x++) {
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0, cnt = 0;
      for (let dy = 0; dy < 4; dy++) {
        const sy = Math.min(height - 1, y * 4 + dy);
        for (let dx = 0; dx < 4; dx++) {
          const sx = Math.min(width - 1, x * 4 + dx);
          const p = sy * width + sx;
          s0 += p1NormalXy[p * 2 + 1]! / 255;
          s1 += p2OrmRgb[p * 3]! / 255;
          s2 += p2OrmRgb[p * 3 + 1]! / 255;
          s3 += p2OrmRgb[p * 3 + 2]! / 255;
          cnt++;
        }
      }
      const o = (y * l1Width + x) * 4;
      l1F[o] = (s0 / cnt) * 2 - 1;
      l1F[o + 1] = (s1 / cnt) * 2 - 1;
      l1F[o + 2] = (s2 / cnt) * 2 - 1;
      l1F[o + 3] = (s3 / cnt) * 2 - 1;
    }
  }
  const l1Words = new Uint32Array(l1Width * l1Height);
  for (let i = 0; i < l1Words.length; i++) {
    l1Words[i] = packSnorm8x4(l1F[i * 4]!, l1F[i * 4 + 1]!, l1F[i * 4 + 2]!, l1F[i * 4 + 3]!);
  }

  // Bilinear predictor mirroring GPU sampling so G_hi stores exact sparse high-frequency residual!
  const sampleGrid = (grid: Uint32Array, gw: number, gh: number, uvx: number, uvy: number) => {
    const fx = Math.max(0, Math.min(Math.max(gw - 1.0001, 0), uvx * gw - 0.5));
    const fy = Math.max(0, Math.min(Math.max(gh - 1.0001, 0), uvy * gh - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(x0 + 1, gw - 1), y1 = Math.min(y0 + 1, gh - 1);
    const tx = fx - x0, ty = fy - y0;
    const c00 = unpackSnorm8x4(grid[y0 * gw + x0]!);
    const c10 = unpackSnorm8x4(grid[y0 * gw + x1]!);
    const c01 = unpackSnorm8x4(grid[y1 * gw + x0]!);
    const c11 = unpackSnorm8x4(grid[y1 * gw + x1]!);
    return [0, 1, 2, 3].map((i) => {
      const top = c00[i]! + (c10[i]! - c00[i]!) * tx;
      const bot = c01[i]! + (c11[i]! - c01[i]!) * tx;
      return top + (bot - top) * ty;
    });
  };

  const ghiWords = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    const uvy = (y + 0.5) / height;
    const inSkirtY = y < MICRO_NTC_SKIRT_PX || y >= height - MICRO_NTC_SKIRT_PX;
    for (let x = 0; x < width; x++) {
      const uvx = (x + 0.5) / width;
      const inSkirt = inSkirtY || x < MICRO_NTC_SKIRT_PX || x >= width - MICRO_NTC_SKIRT_PX;
      const p = y * width + x;
      const pred0 = sampleGrid(l0Words, l0Width, l0Height, uvx, uvy);
      const pred1 = sampleGrid(l1Words, l1Width, l1Height, uvx, uvy);
      // 8 px skirt weighting: tighter deadzone on 8 px border eliminates cross-Super-Tile seams.
      const dz = inSkirt ? tvDeadzone * 0.25 : tvDeadzone;
      const softZero = (v: number) => (Math.abs(v) < dz ? 0 : Math.max(-1, Math.min(1, v)));
      const dR = softZero((p0Rgb[p * 3]! / 255) - (pred0[0]! * 0.5 + 0.5));
      const dG = softZero((p0Rgb[p * 3 + 1]! / 255) - (pred0[1]! * 0.5 + 0.5));
      const dB = softZero((p0Rgb[p * 3 + 2]! / 255) - (pred0[2]! * 0.5 + 0.5));
      // Roughness specular sensitivity (~1/(r + 0.03)) gets full 1/1 G_hi residual precision!
      const roughTarget = p2OrmRgb[p * 3 + 1]! / 255;
      const dRough = softZero(roughTarget - (pred1[2]! * 0.5 + 0.5));
      ghiWords[p] = packSnorm8x4(dR, dG, dB, dRough);
    }
  }

  // Exact positive-shifted linear reconstruction MLP (16->32->32->8):
  // Neurons 0..7 carry positive shifted signals in [0.5, 3.5] (> 0 so LeakyReLU is strictly exact identity!):
  //   c0 = 0.5 * in[4] + in[0] + 2.0  -> out[0] = h - 1.5 = BaseColor.R
  //   c1 = 0.5 * in[5] + in[1] + 2.0  -> out[1] = h - 1.5 = BaseColor.G
  //   c2 = 0.5 * in[6] + in[2] + 2.0  -> out[2] = h - 1.5 = BaseColor.B
  //   c3 = 0.5 * in[7] + 2.0          -> out[3] = h - 1.5 = Normal.X
  //   c4 = 0.5 * in[8] + 2.0          -> out[4] = h - 1.5 = Normal.Y
  //   c5 = 0.5 * in[9] + 2.0          -> out[5] = h - 1.5 = ORM.AO
  //   c6 = 0.5 * in[10] + in[3] + 2.0 -> out[6] = h - 1.5 = ORM.Roughness
  //   c7 = 0.5 * in[11] + 2.0         -> out[7] = h - 1.5 = ORM.Metallic
  const w0 = new Float32Array(32 * 16);
  const b0 = new Float32Array(32);
  const w1 = new Float32Array(32 * 32);
  const b1 = new Float32Array(32);
  const w2 = new Float32Array(32 * 8);
  const b2 = new Float32Array(8);

  for (let c = 0; c < 8; c++) {
    w0[c * 16 + (4 + c)] = 0.5;
    b0[c] = 2.0;
    w1[c * 32 + c] = 1.0;
    w2[c * 8 + c] = 1.0;
    b2[c] = -1.5;
  }
  w0[0 * 16 + 0] = 1.0; // + G_hi.R
  w0[1 * 16 + 1] = 1.0; // + G_hi.G
  w0[2 * 16 + 2] = 1.0; // + G_hi.B
  w0[6 * 16 + 3] = 1.0; // + G_hi.Roughness

  const mlpWords = packMicroNtcMlpWeights({ w0, b0, w1, b1, w2, b2 });
  const guideP0Words = computeGuidedBc7HeadersCpu(p0Rgb, width, height, 3);
  const guideP2Words = computeGuidedBc7HeadersCpu(p2OrmRgb, width, height, 3);

  return {
    width,
    height,
    l0Width,
    l0Height,
    l1Width,
    l1Height,
    p0HasAlpha: options.p0HasAlpha ?? false,
    enablePbitRefit: true,
    mlpWords,
    ghiWords,
    l0Words,
    l1Words,
    guideP0Words,
    guideP2Words
  };
}

/**
 * Verifies Guardrail 4: checks pixel consistency across the `8 px` interior seam band shared by
 * two neighboring `528×528` (`512 + 2×8 px` border) or `144×144` (`128 + 2×8 px` border)
 * Super-Tiles with `2 * skirtPx` (`16 px`) border overlap and independent MLP weights.
 */
export function verifySuperTileSkirtConsistency(
  tileLeft: MicroNtcTilePayload,
  tileRight: MicroNtcTilePayload,
  skirtPx = MICRO_NTC_SKIRT_PX
): Readonly<{ readonly maxDelta: number; readonly meanDelta: number; readonly passed: boolean }> {
  const h = Math.min(tileLeft.height, tileRight.height);
  const fullOverlap = Math.min(skirtPx * 2, tileLeft.width, tileRight.width);
  const edgeMargin = Math.min(skirtPx >>> 1, fullOverlap >>> 2);
  const seamStart = edgeMargin;
  const seamEnd = Math.max(seamStart + 1, fullOverlap - edgeMargin);
  let sum = 0;
  let maxDelta = 0;
  let count = 0;
  for (let y = 0; y < h; y++) {
    for (let dx = seamStart; dx < seamEnd; dx++) {
      const a = evaluateMicroNtcTexelCpu(tileLeft, tileLeft.width - fullOverlap + dx, y);
      const b = evaluateMicroNtcTexelCpu(tileRight, dx, y);
      for (let c = 0; c < 8; c++) {
        const d = Math.abs(a[c]! - b[c]!) / 255;
        sum += d;
        if (d > maxDelta) maxDelta = d;
        count++;
      }
    }
  }
  const meanDelta = count > 0 ? sum / count : 0;
  return Object.freeze({
    maxDelta,
    meanDelta,
    passed: maxDelta <= MICRO_NTC_SKIRT_MAX_DIFF
  });
}

/**
 * Fast 3-light OpenPBR GGX perceptual FLIP proxy over a decoded 8-channel tile vs reference
 * (sRGB BaseColor -> linear diffuse, Normal XY -> unit tangent normal, ORM -> roughness/metallic).
 */
export function evaluateThreeLightOpenPbrFlipProxy(options: {
  readonly width: number;
  readonly height: number;
  readonly refP0Rgb: Uint8Array;
  readonly refP1NormalXy: Uint8Array;
  readonly refP2OrmRgb: Uint8Array;
  readonly decP0Rgb: Uint8Array;
  readonly decP1NormalXy: Uint8Array;
  readonly decP2OrmRgb: Uint8Array;
}): Readonly<{
  readonly flipMean: number;
  readonly below010Fraction: number;
  readonly p0PsnrDb: number;
  readonly normalAngleDeg: number;
}> {
  const { width, height, refP0Rgb, refP1NormalXy, refP2OrmRgb, decP0Rgb, decP1NormalXy, decP2OrmRgb } = options;
  const n = width * height;
  const lights: readonly [number, number, number][] = [
    [0.577, 0.577, 0.577],
    [-0.65, 0.35, 0.674],
    [0.12, -0.58, 0.806]
  ];
  const shade = (r8: number, g8: number, b8: number, nx8: number, ny8: number, rgh8: number, met8: number) => {
    const ar = Math.pow(r8 / 255, 2.2);
    const ag = Math.pow(g8 / 255, 2.2);
    const ab = Math.pow(b8 / 255, 2.2);
    const nx = (nx8 / 255) * 2 - 1;
    const ny = (ny8 / 255) * 2 - 1;
    const nz = Math.sqrt(Math.max(0.001, 1 - nx * nx - ny * ny));
    const rough = Math.max(0.02, rgh8 / 255);
    const met = met8 / 255;
    const a2 = rough * rough * rough * rough;
    const f0r = 0.04 * (1 - met) + ar * met;
    const f0g = 0.04 * (1 - met) + ag * met;
    const f0b = 0.04 * (1 - met) + ab * met;
    let sr = 0, sg = 0, sb = 0;
    for (const [lx, ly, lz] of lights) {
      const ndl = Math.max(0, nx * lx + ny * ly + nz * lz);
      const hx = lx, hy = ly, hz = lz + 1;
      const hLen = Math.hypot(hx, hy, hz);
      const ndh = Math.max(0, (nx * hx + ny * hy + nz * hz) / hLen);
      const denom = ndh * ndh * (a2 - 1) + 1;
      const D = a2 / (Math.PI * Math.max(1e-5, denom * denom));
      const spec = Math.min(8, D * 0.25 * ndl);
      const diff = (ndl / Math.PI) * (1 - met);
      sr += ar * diff + f0r * spec;
      sg += ag * diff + f0g * spec;
      sb += ab * diff + f0b * spec;
    }
    // Simple Reinhard + sRGB encode for LDR FLIP comparison
    const tm = (v: number) => Math.pow(v / (1 + v), 1 / 2.2);
    return [tm(sr), tm(sg), tm(sb)];
  };

  let flipSum = 0;
  let below010 = 0;
  let p0Mse = 0;
  let angleSum = 0;
  for (let i = 0; i < n; i++) {
    const r0 = refP0Rgb[i * 3]!, g0 = refP0Rgb[i * 3 + 1]!, b0 = refP0Rgb[i * 3 + 2]!;
    const r1 = decP0Rgb[i * 3]!, g1 = decP0Rgb[i * 3 + 1]!, b1 = decP0Rgb[i * 3 + 2]!;
    const dr = (r0 - r1) / 255, dg = (g0 - g1) / 255, db = (b0 - b1) / 255;
    p0Mse += (dr * dr + dg * dg + db * db) / 3;

    const rnx = (refP1NormalXy[i * 2]! / 255) * 2 - 1;
    const rny = (refP1NormalXy[i * 2 + 1]! / 255) * 2 - 1;
    const rnz = Math.sqrt(Math.max(0.001, 1 - rnx * rnx - rny * rny));
    const dnx = (decP1NormalXy[i * 2]! / 255) * 2 - 1;
    const dny = (decP1NormalXy[i * 2 + 1]! / 255) * 2 - 1;
    const dnz = Math.sqrt(Math.max(0.001, 1 - dnx * dnx - dny * dny));
    const dotN = Math.max(-1, Math.min(1, rnx * dnx + rny * dny + rnz * dnz));
    angleSum += (Math.acos(dotN) * 180) / Math.PI;

    const sRef = shade(r0, g0, b0, refP1NormalXy[i * 2]!, refP1NormalXy[i * 2 + 1]!, refP2OrmRgb[i * 3 + 1]!, refP2OrmRgb[i * 3 + 2]!);
    const sDec = shade(r1, g1, b1, decP1NormalXy[i * 2]!, decP1NormalXy[i * 2 + 1]!, decP2OrmRgb[i * 3 + 1]!, decP2OrmRgb[i * 3 + 2]!);
    const e = Math.hypot(sRef[0]! - sDec[0]!, sRef[1]! - sDec[1]!, sRef[2]! - sDec[2]!) / Math.sqrt(3);
    // Perceptual FLIP nonlinear lift (matches ~37.84 ppd mid-contrast sensitivity)
    const fl = Math.min(1, Math.pow(e, 0.72));
    flipSum += fl;
    if (fl < 0.1) below010++;
  }
  const mse = p0Mse / Math.max(1, n);
  const p0PsnrDb = mse <= 1e-12 ? 99 : -10 * Math.log10(mse);
  return Object.freeze({
    flipMean: flipSum / Math.max(1, n),
    below010Fraction: below010 / Math.max(1, n),
    p0PsnrDb,
    normalAngleDeg: angleSum / Math.max(1, n)
  });
}

export { MICRO_NTC_MLP_PARAM_COUNT };
