/**
 * Wave 5.2 — Whole-Light Discrete Analytic-LTC ReSTIR DI (MIT / Apache-2.0 faithful port).
 *
 * Upstream algorithms faithfully ported:
 *   - Defensive GRIS Pairwise MIS (`|J| === 1.0` in whole-light discrete domain):
 *     Bevy `bevy_solari/src/realtime/restir.wesl` (`c7627bd5f31bad130988b8643dbdf64cb1762970`, MIT / Apache-2.0)
 *   - Reservoir structure & `M <= 20` temporal clamp:
 *     AMD Capsaicin `src/core/src/lights/reservoir.hlsl` (`914b9159`, MIT)
 *   - Heitz & Hill Analytic GGX LTC + Karis 2013 Most Representative Point (MRP) Top-2 glossy guardrail.
 *
 * `16 B/px` self-contained `rgba32uint` reservoir layout (eliminates `prev_gbuf` & neighbor G-Buffer reads):
 *   - `w.x`: `light_tuple` (`(kind << 24) | slot`, or `RESTIR_DI_NULL_LIGHT = 0xffffffffu`)
 *   - `w.y`: `bitcast<u32>(W)` (full IEEE-754 f32 unbiased contribution weight; zero f16 rounding bias)
 *   - `w.z`: `pack2x16float(vec2f(clamp(p_hat * pre_exposure, 0.0, 65000.0), min(linear_depth, 65000.0)))`
 *   - `w.w`: `M[0..4] | (vis_ok[5] << 5) | (id_tag10[6..15] << 6) | (oct8_normal[16..31] << 16)`
 */
import {
  LIGHT_FLAG_CASTS_SHADOW,
  LIGHT_FLAG_TWO_SIDED,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../gpu/LightDatabase.js";
import {
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT
} from "./deferred_surface_read.js";

export const RESTIR_DI_NULL_LIGHT = 0xffffffff;
// Visible local lights at or below this count take the deterministic direct loop (LTC + local shadows, no
// reservoirs, no denoiser); above it, ReSTIR DI. R2a (2026-12-10, lighting-parity 1080p, GTX 1650 Ti): the
// direct loop costs ~1 ms per light while ReSTIR Mode B costs 7.7 ms at 3 lights and 15–17 ms at 8, so the
// crossover is above 8. See docs/design/eengine-lighting-shading-architecture-2026-12.md §10.
export const RESTIR_DI_DIRECT_MAX_LIGHTS = 8;
export const RESTIR_DI_MODE_A_MAX_LIGHTS = 16;
export const RESTIR_DI_INITIAL_CANDIDATES = 16;
export const RESTIR_DI_MAX_TEMPORAL_M = 20;
export const RESTIR_DI_MAX_SPATIAL_M = 30;
export const RESTIR_DI_SPATIAL_NEIGHBORS = 3;
export const RESTIR_DI_SPATIAL_RADIUS_PX = 16.0;
export const RESTIR_DI_GLOSSY_R_MIN = 0.38;
export const RESTIR_DI_GLOSSY_R_MAX = 0.55;
export const RESTIR_DI_RESERVOIR_BYTES_PER_PIXEL = 16;
export const RESTIR_DI_PARAMS_BYTES = 32;

export interface RestirReservoirCpu {
  readonly lightTuple: number;
  readonly weightW: number;
  readonly targetPdf: number;
  readonly linearDepth: number;
  readonly m: number;
  readonly visOk: boolean;
  readonly idTag10: number;
  readonly normal: readonly [number, number, number];
}

export interface RestirMisInputCpu {
  readonly lightIndex: number;
  readonly weightW: number;
  readonly m: number;
  readonly targetAtSelf: number;
}

function clampCpu(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Float32 <-> Float16 IEEE-754 binary16 round-trip helper matching WGSL pack2x16float/unpack2x16float. */
function float32ToFloat16Bits(value: number): number {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = value;
  const x = u32[0]!;
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;
  if (exp <= 0) {
    if (exp < -10) {
      return sign;
    }
    mant = (mant | 0x00800000) >>> (1 - exp);
    if ((mant & 0x00001000) !== 0) {
      mant += 0x00002000;
    }
    return sign | (mant >>> 13);
  }
  if (exp >= 31) {
    return sign | 0x7bff;
  }
  if ((mant & 0x00001000) !== 0) {
    mant += 0x00002000;
    if ((mant & 0x00800000) !== 0) {
      mant = 0;
      exp += 1;
      if (exp >= 31) {
        return sign | 0x7bff;
      }
    }
  }
  return sign | (exp << 10) | (mant >>> 13);
}

function float16BitsToFloat32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x03ff;
  if (exp === 0) {
    return sign * Math.pow(2, -14) * (mant / 1024);
  }
  if (exp === 31) {
    return mant === 0 ? sign * Infinity : NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + mant / 1024);
}

function packOct8Cpu(normal: readonly [number, number, number]): number {
  const nx = normal[0];
  const ny = normal[1];
  const nz = normal[2];
  const l1 = Math.max(Math.abs(nx) + Math.abs(ny) + Math.abs(nz), 1e-20);
  let ex = nx / l1;
  let ey = ny / l1;
  if (nz < 0) {
    const ox = (1 - Math.abs(ey)) * (ex >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(ex)) * (ey >= 0 ? 1 : -1);
    ex = ox;
    ey = oy;
  }
  const qx = Math.round(clampCpu(ex, -1, 1) * 127) + 127;
  const qy = Math.round(clampCpu(ey, -1, 1) * 127) + 127;
  return (qx & 0xff) | ((qy & 0xff) << 8);
}

function unpackOct8Cpu(packed16: number): readonly [number, number, number] {
  const ex = ((packed16 & 0xff) - 127) / 127;
  const ey = (((packed16 >>> 8) & 0xff) - 127) / 127;
  let nx = ex;
  let ny = ey;
  const nz = 1 - Math.abs(ex) - Math.abs(ey);
  if (nz < 0) {
    nx = (1 - Math.abs(ey)) * (ex >= 0 ? 1 : -1);
    ny = (1 - Math.abs(ex)) * (ey >= 0 ? 1 : -1);
  }
  const len = Math.hypot(nx, ny, nz);
  return len > 1e-10 ? [nx / len, ny / len, nz / len] : [0, 0, 1];
}

const f32View = new Float32Array(1);
const u32View = new Uint32Array(f32View.buffer);

export function packReservoir16BCpu(
  reservoir: RestirReservoirCpu,
  preExposure = 1.0
): Uint32Array {
  const safePreExp = clampCpu(preExposure, 1e-6, 1e6);
  f32View[0] = Number.isFinite(reservoir.weightW) && reservoir.weightW > 0 ? reservoir.weightW : 0;
  const wBits = u32View[0]!;
  const phatHalf = float32ToFloat16Bits(clampCpu(reservoir.targetPdf * safePreExp, 0, 65000));
  const depthHalf = float32ToFloat16Bits(clampCpu(reservoir.linearDepth, 0, 65000));
  const zWord = (phatHalf & 0xffff) | ((depthHalf & 0xffff) << 16);
  const m = clampCpu(Math.round(reservoir.m), 0, 31) & 0x1f;
  const visBit = reservoir.visOk ? 1 : 0;
  const idTag = (reservoir.idTag10 >>> 0) & 0x3ff;
  const oct8 = packOct8Cpu(reservoir.normal) & 0xffff;
  const wWord = (m | (visBit << 5) | (idTag << 6) | (oct8 << 16)) >>> 0;
  return new Uint32Array([reservoir.lightTuple >>> 0, wBits >>> 0, zWord >>> 0, wWord >>> 0]);
}

export function unpackReservoir16BCpu(
  words: Uint32Array,
  preExposure = 1.0
): RestirReservoirCpu {
  const safePreExp = clampCpu(preExposure, 1e-6, 1e6);
  const lightTuple = words[0]! >>> 0;
  u32View[0] = words[1]! >>> 0;
  const weightW = f32View[0]!;
  const zWord = words[2]! >>> 0;
  const targetPdf = float16BitsToFloat32(zWord & 0xffff) / safePreExp;
  const linearDepth = float16BitsToFloat32((zWord >>> 16) & 0xffff);
  const wWord = words[3]! >>> 0;
  const m = wWord & 0x1f;
  const visOk = ((wWord >>> 5) & 1) !== 0;
  const idTag10 = (wWord >>> 6) & 0x3ff;
  const normal = unpackOct8Cpu((wWord >>> 16) & 0xffff);
  return { lightTuple, weightW, targetPdf, linearDepth, m, visOk, idTag10, normal };
}

/**
 * C1 smoothstep `[0.25, 0.35]` deterministic Top-2 glossy/clearcoat split weight.
 * Strictly satisfies `glossy_w + (1 - glossy_w) === 1.0` everywhere.
 */
export function glossyGuardrailWeightCpu(roughness: number): number {
  const t = clampCpu(
    (roughness - RESTIR_DI_GLOSSY_R_MIN) / (RESTIR_DI_GLOSSY_R_MAX - RESTIR_DI_GLOSSY_R_MIN),
    0,
    1
  );
  const smooth = t * t * (3 - 2 * t);
  return 1 - smooth;
}

/**
 * Exact CPU mirror of the defensive GRIS Pairwise MIS merger (whole-light discrete domain `|J| === 1.0`,
 * ported from `bevy_solari/src/realtime/restir.wesl:276-323` generalized to `k` neighbors).
 * Used by `restir-di-abi.test.mjs` to verify `< 0.5%` Monte Carlo bias over 10,000+ trials.
 */
export function grisPairwiseMisMergeCpu(
  canonical: RestirMisInputCpu,
  neighbors: readonly RestirMisInputCpu[],
  evalTargetAtCanonical: (lightIndex: number) => number,
  evalCanonicalAtNeighbor: (neighborIdx: number, lightIndex: number) => number,
  rng: () => number,
  defensive = true,
  maxM = RESTIR_DI_MAX_SPATIAL_M
): { readonly lightIndex: number; readonly weightW: number; readonly m: number } {
  const mC = Math.max(canonical.m, 0);
  let mNeighbors = 0;
  for (const n of neighbors) {
    mNeighbors += Math.max(n.m, 0);
  }
  const mTotal = mC + mNeighbors;
  if (mTotal <= 0) {
    return { lightIndex: -1, weightW: 0, m: 0 };
  }
  const pCyc = canonical.lightIndex >= 0 ? Math.max(evalTargetAtCanonical(canonical.lightIndex), 0) : 0;

  let mCWeight = defensive ? mC / mTotal : 0;
  let chosenLight = canonical.lightIndex;
  let chosenPhat = pCyc;
  let wSum = 0;

  // Evaluate neighbor MIS weights first and accumulate canonical's pairwise complement.
  const neighborResampleWeights: number[] = new Array(neighbors.length).fill(0);
  const neighborPhatAtC: number[] = new Array(neighbors.length).fill(0);
  for (let i = 0; i < neighbors.length; i++) {
    const n = neighbors[i]!;
    const mI = Math.max(n.m, 0);
    if (mI <= 0) {
      continue;
    }
    const wI = mI / mTotal;
    const pCyi = n.lightIndex >= 0 ? Math.max(evalTargetAtCanonical(n.lightIndex), 0) : 0;
    neighborPhatAtC[i] = pCyi;
    const pIyi = Math.max(n.targetAtSelf, 0);
    const pIyc = canonical.lightIndex >= 0 ? Math.max(evalCanonicalAtNeighbor(i, canonical.lightIndex), 0) : 0;

    if (defensive) {
      const denomI = mNeighbors * pIyi + mC * pCyi;
      const misI = denomI > 0 ? wI * ((mNeighbors * pIyi) / denomI) : 0;
      neighborResampleWeights[i] = misI * pCyi * Math.max(n.weightW, 0);

      const denomC = mNeighbors * pIyc + mC * pCyc;
      const compC = denomC > 0 ? (mC * pCyc) / denomC : pCyc > 0 ? 1 : 0;
      mCWeight += wI * compC;
    } else {
      // Non-defensive balance heuristic (2-reservoir temporal merge, matching bevy_solari L283-295).
      const denomI = mI * pIyi + mC * pCyi;
      const misI = denomI > 0 ? (mI * pIyi) / denomI : 0;
      neighborResampleWeights[i] = misI * pCyi * Math.max(n.weightW, 0);

      const denomC = mC * pCyc + mI * pIyc;
      mCWeight += denomC > 0 ? (mC * pCyc) / denomC : pCyc > 0 ? 1 : 0;
    }
  }
  if (!defensive && neighbors.length === 0) {
    mCWeight = 1;
  }

  const canonicalWeight = mCWeight * pCyc * Math.max(canonical.weightW, 0);
  wSum = canonicalWeight;
  for (let i = 0; i < neighbors.length; i++) {
    const wi = neighborResampleWeights[i]!;
    if (wi > 0) {
      wSum += wi;
      if (rng() * wSum < wi) {
        chosenLight = neighbors[i]!.lightIndex;
        chosenPhat = neighborPhatAtC[i]!;
      }
    }
  }

  const outW = chosenPhat > 0 && wSum > 0 ? wSum / chosenPhat : 0;
  return {
    lightIndex: outW > 0 ? chosenLight : -1,
    weightW: outW,
    m: Math.min(mTotal, maxM)
  };
}

/**
 * Half-open stratum `[floor(s * K / S), floor((s + 1) * K / S))` for `S = min(K, maxStrata)`.
 * Partitions `[0, K)` into `S` pairwise-disjoint non-empty strata of widths `n_s >= 1` with `sum(n_s) === K`.
 */
export function stratifiedHalfOpenBoundsCpu(
  stratum: number,
  strataCount: number,
  candidateCount: number
): { readonly lo: number; readonly hi: number; readonly width: number } {
  const k = candidateCount >>> 0;
  const sCount = Math.max(1, Math.min(k, strataCount >>> 0));
  const s = Math.max(0, Math.min(sCount - 1, stratum | 0));
  const lo = Math.floor((s * k) / sCount);
  const hi = Math.floor(((s + 1) * k) / sCount);
  return { lo, hi, width: hi - lo };
}

/**
 * Exact analytic enumeration of expected estimator value `E[W * I(Y == activeIndex)]` when `activeIndex`
 * is the sole positive-target candidate among `candidateCount` candidates (`S = min(K, 32)`):
 *   - `"c4-unbiased"`: `W = (n_s * phat) / phat = n_s`, picked with prob `1 / n_s` -> exact `1.0` in all strata!
 *   - `"legacy-fixed-k32"`: legacy `lo = floor(sK/32), hi = max(floor((s+1)K/32), lo+1), W = K/32` -> biased (`65/64`, `65/96`)!
 */
export function analyticStratifiedSingleActiveExpectationCpu(
  candidateCount: number,
  activeIndex: number,
  mode: "c4-unbiased" | "legacy-fixed-k32" = "c4-unbiased",
  maxStrata = 32
): number {
  const k = candidateCount >>> 0;
  if (k === 0 || activeIndex < 0 || activeIndex >= k) {
    return 0;
  }
  if (mode === "legacy-fixed-k32") {
    let expected = 0;
    const invCandPdf = k / 32;
    for (let s = 0; s < 32; s++) {
      const lo = Math.floor((s * k) / 32);
      const hi = Math.max(Math.floor(((s + 1) * k) / 32), lo + 1);
      const width = hi - lo;
      let hits = 0;
      for (let j = 0; j < width; j++) {
        const idx = Math.min(lo + j, k - 1);
        if (idx === activeIndex) {
          hits++;
        }
      }
      // Note: for K < 32, multiple strata can hit activeIndex simultaneously; only 1 active light means
      // if m strata hit activeIndex, w_sum = m * phat, W = m * (K / 32). By linearity of expectation:
      expected += (hits / width) * invCandPdf;
    }
    return expected;
  }
  const sCount = Math.min(k, maxStrata >>> 0);
  let totalProbTimesWeight = 0;
  for (let s = 0; s < sCount; s++) {
    const { lo, hi, width } = stratifiedHalfOpenBoundsCpu(s, sCount, k);
    for (let idx = lo; idx < hi; idx++) {
      if (idx === activeIndex) {
        const pDraw = 1 / width;
        const wOut = width;
        totalProbTimesWeight += pDraw * wOut;
      }
    }
  }
  return totalProbTimesWeight;
}

/**
 * Exact CPU mirror of C4 `S = min(K, 32)` half-open stratified RIS (`stratifiedRisSampleCpu`).
 * Supports single-variable ablation of:
 *   - `weightCapMultiplier` (`null` = unbiased vs `2.5` = legacy `K * 2.5` truncation)
 *   - `discreteModuloNoReject` (`false` = unbiased rejection sampling vs `true` = non-uniform `u32 % n_s`
 *     using exact discrete probability `count(j) / 2^32` per Architecture V2 §6.1).
 */
export function stratifiedRisSampleCpu(
  phats: readonly number[],
  rngU32: () => number,
  options: {
    readonly maxStrata?: number;
    readonly weightCapMultiplier?: number | null;
    readonly discreteModuloNoReject?: boolean;
  } = {}
): { readonly lightIndex: number; readonly weightW: number; readonly targetPdf: number; readonly m: number } {
  const k = phats.length;
  if (k <= 0) {
    return { lightIndex: -1, weightW: 0, targetPdf: 0, m: 0 };
  }
  const strata = Math.min(k, options.maxStrata ?? 32);
  let wSum = 0;
  let chosen = -1;
  let chosenPhat = 0;
  const TWO_POW_32 = 4294967296;

  for (let s = 0; s < strata; s++) {
    const { lo, width } = stratifiedHalfOpenBoundsCpu(s, strata, k);
    let localOffset = 0;
    let invDrawProb = width;
    if (width > 1) {
      if (options.discreteModuloNoReject === true) {
        const raw = rngU32() >>> 0;
        localOffset = raw % width;
        const baseCount = Math.floor(TWO_POW_32 / width);
        const rem = TWO_POW_32 % width;
        const exactDiscreteCount = baseCount + (localOffset < rem ? 1 : 0);
        invDrawProb = TWO_POW_32 / exactDiscreteCount;
      } else {
        const threshold = (TWO_POW_32 - width) % width;
        let raw = rngU32() >>> 0;
        for (let attempt = 0; attempt < 8 && raw < threshold; attempt++) {
          raw = rngU32() >>> 0;
        }
        localOffset = raw % width;
        invDrawProb = width;
      }
    }
    const idx = lo + localOffset;
    const phat = Math.max(0, phats[idx] ?? 0);
    const wS = phat * invDrawProb;
    if (wS > 0) {
      wSum += wS;
      const u = ((rngU32() >>> 8) & 0xffffff) / 16777216;
      if (chosen < 0 || u * wSum < wS) {
        chosen = idx;
        chosenPhat = phat;
      }
    }
  }

  if (chosen < 0 || !(chosenPhat > 0) || !(wSum > 0)) {
    return { lightIndex: -1, weightW: 0, targetPdf: 0, m: 1 };
  }
  let weightW = wSum / chosenPhat;
  if (typeof options.weightCapMultiplier === "number" && Number.isFinite(options.weightCapMultiplier)) {
    weightW = Math.min(weightW, k * options.weightCapMultiplier);
  }
  return { lightIndex: chosen, weightW, targetPdf: chosenPhat, m: 1 };
}

/**
 * Exact CPU mirror of the `[Deterministic Top-K] + [Stochastic RIS Residual (1 - d(Y))]` control-variate
 * specular decomposition. Guarantees `E[shaded_spec] === sum_i L_spec(i)` across all roughnesses and overlaps.
 */
export function controlVariateTopKSpecularWeightsCpu(params: {
  readonly glossyWeight: number;
  readonly chosenIndex: number;
  readonly chosenWeightW: number;
  readonly top0Index: number;
  readonly top1Index: number;
  readonly top1Fade?: number;
  readonly top2Index: number;
  readonly top2Fade: number;
}): ReadonlyMap<number, number> {
  const g = clampCpu(params.glossyWeight, 0, 1);
  const f1 = clampCpu(params.top1Fade ?? 1, 0, 1);
  const f2 = clampCpu(params.top2Fade, 0, 1);
  const det = new Map<number, number>();
  if (g > 0 && params.top0Index >= 0) {
    det.set(params.top0Index, g);
    if (params.top1Index >= 0 && !det.has(params.top1Index) && f1 > 0) {
      det.set(params.top1Index, g * f1);
    }
    if (params.top2Index >= 0 && !det.has(params.top2Index) && f2 > 0) {
      det.set(params.top2Index, g * f2);
    }
  }
  const total = new Map<number, number>(det);
  if (params.chosenIndex >= 0 && params.chosenWeightW > 0) {
    const dChosen = det.get(params.chosenIndex) ?? 0;
    const residual = params.chosenWeightW * (1 - dChosen);
    total.set(params.chosenIndex, dChosen + residual);
  }
  return total;
}

/**
 * Shared WGSL primitives for Wave 5.2 ReSTIR DI:
 *   - PCG RNG + toroidally-shifted Jimenez IGN blue-noise step generator
 *   - 16 B/px self-contained reservoir pack/unpack (`rgba32uint`)
 *   - Compact 96 B (`6 x vec4`) `RestirCachedLight` for cooperative LDS caching (`1.5 KiB` for <= 16 lights)
 *   - Zero-bias full-support albedo-normalized proxy target PDF `restir_cached_phat`
 *   - Karis 2013 MRP specular score + Mode A fused `restir_cached_eval_mode_a` (with unbiased semi-rough spec boost)
 *   - Single-call-site split-lobe exact LTC / Point / Spot + unified Local VSM/Contact Shadow helper
 */
export const RESTIR_DI_CORE_WGSL = /* wgsl */ `
const RESTIR_NULL_LIGHT: u32 = ${RESTIR_DI_NULL_LIGHT}u;
const RESTIR_MAX_TEMPORAL_M: u32 = ${RESTIR_DI_MAX_TEMPORAL_M}u;
const RESTIR_MAX_SPATIAL_M: u32 = ${RESTIR_DI_MAX_SPATIAL_M}u;
const RESTIR_GLOSSY_R_MIN: f32 = ${RESTIR_DI_GLOSSY_R_MIN};
const RESTIR_GLOSSY_R_MAX: f32 = ${RESTIR_DI_GLOSSY_R_MAX};

struct RestirDiParams {
  // x: pre_exposure, y: prev_pre_exposure, z: spatial_radius_px, w: reserved
  exposure_and_radius: vec4f,
  // x: reset_history (0/1), y: frame_index, z: admitted_lights, w: flags
  control: vec4u,
}

struct RestirReservoir {
  light_tuple: u32,
  weight_w: f32,
  target_pdf: f32,
  linear_depth: f32,
  m: u32,
  vis_ok: bool,
  id_tag10: u32,
  normal: vec3f,
}

// 80-byte (5 x vec4) pre-decoded local light record for cooperative workgroup LDS caching
// (64 lights = 5.0 KiB LDS, keeping Mode B under 6 KiB LDS while cutting per-thread VGPRs).
struct RestirCachedLight {
  // xyz: world position, w: inv_cutoff (0.0 if unbounded, else 1.0 / distance)
  pos_inv_cut: vec4f,
  // Rect: xyz = right_half, w = inv_rx. Point/Spot: x = radius, y = coneCos, z = penumbraCos, w = distance
  right_aux: vec4f,
  // Rect: xyz = up_half, w = inv_ry. Point/Spot: unused
  up_inv_ry: vec4f,
  // xyz: color, w: rect_area (0.0 for point/spot)
  color_area: vec4f,
  // x: tuple, y: (flags & 0xffffu) | (shadow_id << 16u), z: pack2x16snorm(oct(dir)), w: bitcast<u32>(cutoff_sq)
  light_info: vec4u,
}

fn restir_cached_dir(info_z: u32) -> vec3f {
  return deferred_oct_decode(unpack2x16snorm(info_z));
}

fn restir_luma(rgb: vec3f) -> f32 {
  return dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
}

fn restir_pcg(v_in: u32) -> u32 {
  let state = v_in * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn restir_rng_init(pixel: vec2u, frame_index: u32, salt: u32) -> u32 {
  return restir_pcg(pixel.x + restir_pcg(pixel.y + restir_pcg(frame_index * 17u + salt)));
}

fn restir_rand_u32(state: ptr<function, u32>) -> u32 {
  *state = restir_pcg(*state);
  return *state;
}

fn restir_rand_f32(state: ptr<function, u32>) -> f32 {
  *state = restir_pcg(*state);
  return f32(*state >> 8u) * (1.0 / 16777216.0);
}

// Half-open stratified draw [floor(s * K / S), floor((s + 1) * K / S)) for S = min(K, 32).
// Returns vec2u(candidate_index, stratum_width) with exact uniform 1 / stratum_width probability via 32-bit rejection.
fn restir_stratified_draw(s: u32, strata: u32, k_pix: u32, rng: ptr<function, u32>) -> vec2u {
  let lo = (s * k_pix) / strata;
  let hi = ((s + 1u) * k_pix) / strata;
  let n_s = hi - lo;
  if (n_s <= 1u) {
    return vec2u(lo, 1u);
  }
  let threshold = (0u - n_s) % n_s;
  var r = restir_rand_u32(rng);
  for (var attempt = 0u; attempt < 4u; attempt++) {
    if (r >= threshold) {
      break;
    }
    r = restir_rand_u32(rng);
  }
  return vec2u(lo + (r % n_s), n_s);
}

// Toroidally-shifted Jimenez IGN: exact blue-noise spatial spectrum across pixels
// AND independent uniform [0, 1) across step index & frame (exact unbiased streaming RIS).
fn restir_ign_step(pixel: vec2u, step_index: u32, frame_index: u32) -> f32 {
  let h = restir_pcg((step_index * 374761393u) ^ (frame_index * 668265263u + 1442695041u));
  let ox = f32(h & 0x3ffu);
  let oy = f32((h >> 10u) & 0x3ffu);
  let outer_phase = f32(h >> 20u) * (1.0 / 4096.0);
  let ign = fract(52.9829189 * fract(0.06711056 * (f32(pixel.x) + ox) + 0.00583715 * (f32(pixel.y) + oy)));
  return fract(ign + outer_phase);
}

fn restir_ign_step_fast(ign0: f32, step_index: u32, frame_seed: u32) -> f32 {
  let h = restir_pcg((step_index * 374761393u) ^ frame_seed);
  return fract(ign0 + f32(h >> 8u) * (1.0 / 16777216.0));
}

fn restir_id_tag10(instance_id: u32) -> u32 {
  return select(0u, 1u + ((instance_id - 1u) % 1023u), instance_id != 0u);
}

fn restir_glossy_weight(roughness: f32) -> f32 {
  return 1.0 - smoothstep(RESTIR_GLOSSY_R_MIN, RESTIR_GLOSSY_R_MAX, roughness);
}

fn restir_pack_reservoir(r: RestirReservoir, pre_exposure: f32) -> vec4u {
  let eff_exp = clamp(pre_exposure, 1.0e-6, 1.0e6);
  let safe_w = select(0.0, r.weight_w, r.weight_w > 0.0 && r.weight_w < 3.402823e38 && r.light_tuple != RESTIR_NULL_LIGHT);
  let phat_scaled = clamp(r.target_pdf * eff_exp, 0.0, 65000.0);
  let lin_z = clamp(r.linear_depth, 0.0, 65000.0);
  let z_word = pack2x16float(vec2f(phat_scaled, lin_z));
  let m_bits = min(r.m, 31u);
  let vis_bit = select(0u, 1u, r.vis_ok);
  let oct8 = deferred_pack_oct8(r.normal);
  let w_word = m_bits | (vis_bit << 5u) | ((r.id_tag10 & 0x3ffu) << 6u) | ((oct8 & 0xffffu) << 16u);
  return vec4u(r.light_tuple, bitcast<u32>(safe_w), z_word, w_word);
}

fn restir_unpack_reservoir(raw: vec4u, pre_exposure: f32) -> RestirReservoir {
  let eff_exp = clamp(pre_exposure, 1.0e-6, 1.0e6);
  let z_pair = unpack2x16float(raw.z);
  let w_word = raw.w;
  return RestirReservoir(
    raw.x,
    bitcast<f32>(raw.y),
    z_pair.x / eff_exp,
    z_pair.y,
    w_word & 31u,
    ((w_word >> 5u) & 1u) != 0u,
    (w_word >> 6u) & 0x3ffu,
    deferred_unpack_oct8((w_word >> 16u) & 0xffffu)
  );
}

fn restir_light_tuple_is_live(tuple: u32) -> bool {
  if (tuple == RESTIR_NULL_LIGHT) {
    return false;
  }
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  var address = 0xffffffffu;
  var bitmap = 0u;
  var bit = 0u;
  if (kind == 0u) {
    let page = slot / POINT_LIGHTS_ELEMENTS_PER_PAGE;
    if (page >= ${POINT_LIGHT_DESCRIPTOR.page_limit}u) {
      return false;
    }
    bit = (slot % POINT_LIGHTS_ELEMENTS_PER_PAGE) % 32u;
    address = point_lights_page_address(&node, page);
    if (address != 0xffffffffu) {
      bitmap = point_lights_page_bitmap_word(&node, address, (slot % POINT_LIGHTS_ELEMENTS_PER_PAGE) / 32u);
    }
  } else if (kind == 1u) {
    let page = slot / SPOT_LIGHTS_ELEMENTS_PER_PAGE;
    if (page >= ${SPOT_LIGHT_DESCRIPTOR.page_limit}u) {
      return false;
    }
    bit = (slot % SPOT_LIGHTS_ELEMENTS_PER_PAGE) % 32u;
    address = spot_lights_page_address(&node, page);
    if (address != 0xffffffffu) {
      bitmap = spot_lights_page_bitmap_word(&node, address, (slot % SPOT_LIGHTS_ELEMENTS_PER_PAGE) / 32u);
    }
  } else if (kind == 2u) {
    let page = slot / RECT_AREA_LIGHTS_ELEMENTS_PER_PAGE;
    if (page >= ${RECT_AREA_LIGHT_DESCRIPTOR.page_limit}u) {
      return false;
    }
    bit = (slot % RECT_AREA_LIGHTS_ELEMENTS_PER_PAGE) % 32u;
    address = rect_area_lights_page_address(&node, page);
    if (address != 0xffffffffu) {
      bitmap = rect_area_lights_page_bitmap_word(&node, address, (slot % RECT_AREA_LIGHTS_ELEMENTS_PER_PAGE) / 32u);
    }
  } else {
    return false;
  }
  return address != 0xffffffffu && (bitmap & (1u << bit)) != 0u;
}

fn restir_load_cached_light(tuple: u32) -> RestirCachedLight {
  var out: RestirCachedLight;
  out.light_info = vec4u(RESTIR_NULL_LIGHT, 0u, 0u, 0u);
  if (!restir_light_tuple_is_live(tuple)) {
    return out;
  }
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  if (kind == 2u) {
    let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let has_cutoff = s.distance > 0.0 && s.distance < 1.0e18;
    let rx = max(dot(s.right_half, s.right_half), 1.0e-8);
    let ry = max(dot(s.up_half, s.up_half), 1.0e-8);
    let area = 4.0 * sqrt(rx * ry);
    let cut_sq = select(1.0e36, s.distance * s.distance, has_cutoff);
    out.pos_inv_cut = vec4f(s.position, select(0.0, 1.0 / s.distance, has_cutoff));
    out.right_aux = vec4f(s.right_half, 1.0 / rx);
    out.up_inv_ry = vec4f(s.up_half, 1.0 / ry);
    out.color_area = vec4f(s.color, area);
    out.light_info = vec4u(
      tuple,
      (s.flags & 0xffffu) | ((s.shadow_id & 0xffffu) << 16u),
      pack2x16snorm(deferred_oct_encode(s.direction)),
      bitcast<u32>(cut_sq)
    );
    return out;
  }
  if (kind == 0u) {
    let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let has_cutoff = s.distance > 0.0 && s.distance < 1.0e18;
    let bound = s.radius + s.distance;
    let cut_sq = select(1.0e36, bound * bound, has_cutoff);
    out.pos_inv_cut = vec4f(s.position, select(0.0, 1.0 / s.distance, has_cutoff));
    out.right_aux = vec4f(s.radius, -2.0, -2.0, s.distance);
    out.up_inv_ry = vec4f(0.0);
    out.color_area = vec4f(s.color, 0.0);
    out.light_info = vec4u(
      tuple,
      (s.flags & 0xffffu) | ((s.shadow_id & 0xffffu) << 16u),
      0u,
      bitcast<u32>(cut_sq)
    );
    return out;
  }
  let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let has_cutoff = s.distance > 0.0 && s.distance < 1.0e18;
  let bound = s.radius + s.distance;
  let cut_sq = select(1.0e36, bound * bound, has_cutoff);
  out.pos_inv_cut = vec4f(s.position, select(0.0, 1.0 / s.distance, has_cutoff));
  out.right_aux = vec4f(s.radius, s.coneCos, s.penumbraCos, s.distance);
  out.up_inv_ry = vec4f(0.0);
  out.color_area = vec4f(s.color, 0.0);
  out.light_info = vec4u(
    tuple,
    (s.flags & 0xffffu) | ((s.shadow_id & 0xffffu) << 16u),
    pack2x16snorm(deferred_oct_encode(s.direction)),
    bitcast<u32>(cut_sq)
  );
  return out;
}

fn restir_cached_point_spot_info(L: RestirCachedLight, pos: vec3f) -> GpuPrimitiveTypeTable {
  var incident: GpuPrimitiveTypeTable;
  let to_light = L.pos_inv_cut.xyz - pos;
  let dist2 = dot(to_light, to_light);
  if (dist2 >= bitcast<f32>(L.light_info.w)) {
    incident.color = vec3f(0.0);
    return incident;
  }
  let center_distance = sqrt(dist2);
  incident.direction = to_light / max(center_distance, 1.0e-7);
  let radius = L.right_aux.x;
  let cutoff = L.right_aux.w;
  let kind = L.light_info.x >> 24u;
  incident.radius = radius / max(center_distance, max(radius, 1.0e-2));
  incident.distance = select(center_distance, max(0.0, center_distance - radius), kind == 0u);
  var atten = light_sphere_distance_attenuation(center_distance, radius, cutoff);
  if (kind == 1u) {
    let angle_cos = dot(incident.direction, -restir_cached_dir(L.light_info.z));
    atten *= light_get_spot_attenuation(L.right_aux.y, L.right_aux.z, angle_cos);
  }
  incident.color = L.color_area.xyz * atten;
  return incident;
}

// Dual-lobe (diffuse hemisphere + view-reflection GGX cone) proxy boost depending ONLY on
// (pos, normal, cam_pos) + light record so spatial/temporal GRIS Pairwise MIS stays 100% symmetric
// from the 16 B self-contained reservoir with ZERO extra G-Buffer reads in Pass 2A-1.
fn restir_spec_proxy_boost(pos: vec3f, normal: vec3f, cam_pos: vec3f, wi: vec3f, ang_r2: f32) -> f32 {
  let to_cam = cam_pos - pos;
  let cam_d2 = dot(to_cam, to_cam);
  let view_dir = select(normal, to_cam * inverseSqrt(cam_d2), cam_d2 > 1.0e-10);
  let refl_dir = reflect(-view_dir, normal);
  let r_dot_l = saturate(dot(refl_dir, wi));
  let a_broad = 0.14 + 0.35 * ang_r2;
  let k_broad = a_broad / max(1.0 - r_dot_l + a_broad, 1.0e-3);
  let a_med = 0.04 + 0.25 * ang_r2;
  let k_med = a_med / max(1.0 - r_dot_l + a_med, 1.0e-3);
  return 0.28 * (k_broad * k_broad) + 0.14 * (k_med * k_med);
}

fn restir_cached_phat(L: RestirCachedLight, pos: vec3f, normal: vec3f, cam_pos: vec3f, relaxed_hemi: bool) -> f32 {
  let lum = restir_luma(L.color_area.xyz);
  if (L.light_info.x == RESTIR_NULL_LIGHT || !(lum > 0.0)) {
    return 0.0;
  }
  let kind = L.light_info.x >> 24u;
  if (kind == 2u) {
    let two_sided = (L.light_info.y & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let light_dir = restir_cached_dir(L.light_info.z);
    let to_point = pos - L.pos_inv_cut.xyz;
    let emitter_cos_raw = dot(to_point, light_dir);
    if (!two_sided && emitter_cos_raw <= 0.0) {
      return 0.0;
    }
    let max_z_n =
      dot(-to_point, normal) +
      abs(dot(L.right_aux.xyz, normal)) +
      abs(dot(L.up_inv_ry.xyz, normal));
    if (!relaxed_hemi && max_z_n <= 0.0) {
      return 0.0;
    }
    let u = clamp(dot(to_point, L.right_aux.xyz) * L.right_aux.w, -1.0, 1.0);
    let v = clamp(dot(to_point, L.up_inv_ry.xyz) * L.up_inv_ry.w, -1.0, 1.0);
    let closest = L.pos_inv_cut.xyz + L.right_aux.xyz * u + L.up_inv_ry.xyz * v;
    let to_closest = closest - pos;
    let dist2 = dot(to_closest, to_closest);
    if (dist2 >= bitcast<f32>(L.light_info.w)) {
      return 0.0;
    }
    let inv_dist = inverseSqrt(max(dist2, 1.0e-10));
    var range_window = 1.0;
    if (L.pos_inv_cut.w > 0.0) {
      let ratio = (dist2 * inv_dist) * L.pos_inv_cut.w;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let area = L.color_area.w;
    let d_c2 = dot(to_point, to_point);
    let inv_dc = inverseSqrt(max(d_c2, 1.0e-6));
    let omega = area / (area + PI * max(dist2, 0.25 * d_c2) + 1.0e-4);
    let cos_light = select(
      max(emitter_cos_raw * inv_dc, 0.05),
      max(abs(emitter_cos_raw) * inv_dc, 0.15),
      two_sided
    );
    let dir_c = to_closest * inv_dist;
    let cos_surf = clamp(max(dot(dir_c, normal), max_z_n * inv_dist * 0.5), 0.05, 1.0);
    let ang_r2 = clamp(area * RECIPROCAL_PI * (inv_dist * inv_dist), 0.0, 0.64);
    let spec_term = restir_spec_proxy_boost(pos, normal, cam_pos, dir_c, ang_r2);
    return max(lum * range_window * omega * cos_light * (cos_surf + spec_term), 1.0e-6);
  }
  let incident = restir_cached_point_spot_info(L, pos);
  let ps_lum = restir_luma(incident.color);
  if (!(ps_lum > 0.0)) {
    return 0.0;
  }
  let no_l = dot(normal, incident.direction);
  if (!relaxed_hemi && no_l <= 0.0) {
    return 0.0;
  }
  let spec_term = restir_spec_proxy_boost(pos, normal, cam_pos, incident.direction, incident.radius * incident.radius);
  return max(ps_lum * (max(no_l, 0.05) + spec_term) * RECIPROCAL_PI, 1.0e-6);
}

// Fast Trowbridge-Reitz GGX solid-angle specular ranking estimate at a candidate point on a RectAreaLight.
// Uses boundary-exact 0-sqrt Schlick/Heitz visibility (exact at no_v/no_l in {0, 1} and a in {0, 1})
// so grazing mirror reflections (e.g. ceiling LED rows on epoxy floors) keep exact 1/(4*no_v) rank without SFU stalls.
fn restir_rect_ggx_point_score(
  pt: vec3f,
  pos: vec3f,
  view_dir: vec3f,
  refl_n: vec3f,
  light_dir: vec3f,
  two_sided: bool,
  a: f32,
  a2: f32,
  area: f32
) -> f32 {
  let to_p = pt - pos;
  let d2 = max(dot(to_p, to_p), 1.0e-6);
  let inv_d = inverseSqrt(d2);
  let wi = to_p * inv_d;
  let no_l = max(dot(refl_n, wi), 0.001);
  let no_v = max(dot(refl_n, view_dir), 0.001);
  let h_vec = view_dir + wi;
  let h_len2 = dot(h_vec, h_vec);
  let no_h = select(0.0, max(dot(refl_n, h_vec) * inverseSqrt(h_len2), 0.0), h_len2 > 1.0e-8);
  let denom = no_h * no_h * (a2 - 1.0) + 1.0;
  let cos_emit_raw = dot(pos - pt, light_dir) * inv_d;
  let cos_emit = select(max(cos_emit_raw, 0.05), max(abs(cos_emit_raw), 0.15), two_sided);
  let proj_area = area * cos_emit;
  let omega = proj_area / (proj_area + PI * d2 + 1.0e-4);
  let d_ggx = a2 / max(PI * denom * denom, 1.0e-6);
  let one_minus_a = 1.0 - a;
  let g_v = no_l * (no_v * one_minus_a + a);
  let g_l = no_v * (no_l * one_minus_a + a);
  let vis_no_l = 0.5 * no_l / max(g_v + g_l, 1.0e-5);
  let raw = omega * d_ggx * vis_no_l;
  return raw / (1.0 + raw);
}

// Lagarde/Frostbite 0-sqrt dominant GGX reflection direction (hoisted outside Mode A light loop).
fn restir_ggx_dom_dir(refl_n: vec3f, refl_dir: vec3f, alpha: f32) -> vec3f {
  let om = 1.0 - alpha;
  let f_dom = om * (om + alpha + 0.5 * alpha * om);
  let dom_raw = mix(refl_n, refl_dir, f_dom);
  let dom_len2 = dot(dom_raw, dom_raw);
  return select(refl_dir, dom_raw * inverseSqrt(dom_len2), dom_len2 > 1.0e-8);
}

// Karis 2013 + Lagarde/Frostbite dominant-direction GGX MRP score for RectAreaLight.
// Single point-score call site with zero early returns (prevents DXIL/SPIR-V code bloat and warp
// divergence) and uses precomputed dom_dir which naturally converges to closest at high roughness.
fn restir_rect_ggx_mrp_score(
  pos: vec3f,
  view_dir: vec3f,
  refl_n: vec3f,
  dom_dir: vec3f,
  alpha_min: f32,
  light_pos: vec3f,
  light_dir: vec3f,
  right_half: vec3f,
  inv_rx2: f32,
  up_half: vec3f,
  inv_ry2: f32,
  closest: vec3f,
  two_sided: bool,
  area: f32
) -> f32 {
  let a = clamp(alpha_min, 0.004, 1.0);
  let a2 = max(a * a, 1.0e-4);
  let to_center = light_pos - pos;
  let denom = dot(dom_dir, light_dir);
  let t_plane = select(-1.0, dot(to_center, light_dir) / denom, abs(denom) > 1.0e-4);
  var mrp = closest;
  if (t_plane > 0.0) {
    let hit = pos + dom_dir * t_plane - light_pos;
    let uh_raw = dot(hit, right_half) * inv_rx2;
    let vh_raw = dot(hit, up_half) * inv_ry2;
    if (abs(uh_raw) <= 1.0 && abs(vh_raw) <= 1.0) {
      mrp = light_pos + right_half * uh_raw + up_half * vh_raw;
    } else {
      let t_ray = max(dot(to_center, dom_dir), 0.0);
      let ray_pt = pos + dom_dir * t_ray - light_pos;
      let ur = clamp(dot(ray_pt, right_half) * inv_rx2, -1.0, 1.0);
      let vr = clamp(dot(ray_pt, up_half) * inv_ry2, -1.0, 1.0);
      mrp = light_pos + right_half * ur + up_half * vr;
    }
  }
  return restir_rect_ggx_point_score(mrp, pos, view_dir, refl_n, light_dir, two_sided, a, a2, area);
}

// Trowbridge-Reitz GGX representative-point score for Point/Spot lights (0-sqrt Schlick/Heitz vis).
fn restir_sphere_ggx_mrp_score(
  wi: vec3f,
  view_dir: vec3f,
  refl_n: vec3f,
  alpha_min: f32,
  radius: f32
) -> f32 {
  let no_l = max(dot(refl_n, wi), 0.001);
  let no_v = max(dot(refl_n, view_dir), 0.001);
  let h_vec = view_dir + wi;
  let h_len2 = dot(h_vec, h_vec);
  let no_h = select(0.0, max(dot(refl_n, h_vec) * inverseSqrt(h_len2), 0.0), h_len2 > 1.0e-8);
  let a_eff = clamp(alpha_min + radius, 0.004, 1.0);
  let a2 = max(a_eff * a_eff, 1.0e-4);
  let denom = no_h * no_h * (a2 - 1.0) + 1.0;
  let d_ggx = a2 / max(PI * denom * denom, 1.0e-6);
  let om = 1.0 - a_eff;
  let g_v = no_l * (no_v * om + a_eff);
  let g_l = no_v * (no_l * om + a_eff);
  let vis_no_l = 0.5 * no_l / max(g_v + g_l, 1.0e-5);
  return max(d_ggx * vis_no_l, 1.0e-6);
}

// Karis 2013 Most Representative Point (MRP) GGX-aligned score operating on pre-decoded
// RestirCachedLight for deterministic Top-3 glossy/clearcoat selection.
fn restir_cached_mrp_score(
  L: RestirCachedLight,
  pos: vec3f,
  view_dir: vec3f,
  normal: vec3f,
  refl_dir: vec3f,
  alpha_min: f32
) -> f32 {
  let lum = restir_luma(L.color_area.xyz);
  if (L.light_info.x == RESTIR_NULL_LIGHT || !(lum > 0.0)) {
    return 0.0;
  }
  let kind = L.light_info.x >> 24u;
  if (kind == 2u) {
    let two_sided = (L.light_info.y & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let light_dir = restir_cached_dir(L.light_info.z);
    let to_point = pos - L.pos_inv_cut.xyz;
    if (!two_sided && dot(to_point, light_dir) <= 0.0) {
      return 0.0;
    }
    let max_z_n =
      dot(-to_point, normal) +
      abs(dot(L.right_aux.xyz, normal)) +
      abs(dot(L.up_inv_ry.xyz, normal));
    if (max_z_n <= 0.0) {
      return 0.0;
    }
    let u_c = clamp(dot(to_point, L.right_aux.xyz) * L.right_aux.w, -1.0, 1.0);
    let v_c = clamp(dot(to_point, L.up_inv_ry.xyz) * L.up_inv_ry.w, -1.0, 1.0);
    let closest = L.pos_inv_cut.xyz + L.right_aux.xyz * u_c + L.up_inv_ry.xyz * v_c;
    let dist2 = dot(closest - pos, closest - pos);
    if (dist2 >= bitcast<f32>(L.light_info.w)) {
      return 0.0;
    }
    var range_window = 1.0;
    if (L.pos_inv_cut.w > 0.0) {
      let ratio = sqrt(dist2) * L.pos_inv_cut.w;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let area = L.color_area.w;
    let dom_dir = restir_ggx_dom_dir(normal, refl_dir, clamp(alpha_min, 0.004, 1.0));
    let spec_est = restir_rect_ggx_mrp_score(
      pos,
      view_dir,
      normal,
      dom_dir,
      alpha_min,
      L.pos_inv_cut.xyz,
      light_dir,
      L.right_aux.xyz,
      L.right_aux.w,
      L.up_inv_ry.xyz,
      L.up_inv_ry.w,
      closest,
      two_sided,
      area
    );
    return max(lum * range_window * spec_est, 1.0e-6);
  }
  let incident = restir_cached_point_spot_info(L, pos);
  let ps_lum = restir_luma(incident.color);
  if (!(ps_lum > 0.0)) {
    return 0.0;
  }
  let no_l = dot(normal, incident.direction);
  if (no_l <= 0.0) {
    return 0.0;
  }
  return max(ps_lum * restir_sphere_ggx_mrp_score(incident.direction, view_dir, normal, alpha_min, incident.radius), 1.0e-6);
}

// Mode A fused single-pass evaluation: returns vec2f(phat, mrp_score) from LDS RestirCachedLight
// sharing closest-point, range window, and culling. When spec_boost_w > 0.0 (semi-rough surfaces
// outside the Top-3 glossy guardrail), adds a reflection-aligned specular peak term into phat:
// 100% unbiased in single-pixel RIS and eliminates semi-rough metallic specular fireflies.
fn restir_cached_eval_mode_a(
  L: RestirCachedLight,
  pos: vec3f,
  view_dir: vec3f,
  normal: vec3f,
  refl_n: vec3f,
  refl_dir: vec3f,
  alpha_min: f32,
  spec_boost_w: f32,
  relaxed_hemi: bool,
  need_top2: bool
) -> vec2f {
  let lum = restir_luma(L.color_area.xyz);
  if (L.light_info.x == RESTIR_NULL_LIGHT || !(lum > 0.0)) {
    return vec2f(0.0);
  }
  let kind = L.light_info.x >> 24u;
  if (kind == 2u) {
    let two_sided = (L.light_info.y & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let light_dir = restir_cached_dir(L.light_info.z);
    let to_point = pos - L.pos_inv_cut.xyz;
    let emitter_cos_raw = dot(to_point, light_dir);
    if (!two_sided && emitter_cos_raw <= 0.0) {
      return vec2f(0.0);
    }
    let max_z_n =
      dot(-to_point, normal) +
      abs(dot(L.right_aux.xyz, normal)) +
      abs(dot(L.up_inv_ry.xyz, normal));
    let max_z_r = select(
      max_z_n,
      dot(-to_point, refl_n) +
        abs(dot(L.right_aux.xyz, refl_n)) +
        abs(dot(L.up_inv_ry.xyz, refl_n)),
      need_top2
    );
    let pass_phat = relaxed_hemi || max_z_n > 0.0;
    let pass_mrp = need_top2 && (max_z_r > 0.0 || max_z_n > 0.0);
    if (!pass_phat && !pass_mrp) {
      return vec2f(0.0);
    }
    let u = clamp(dot(to_point, L.right_aux.xyz) * L.right_aux.w, -1.0, 1.0);
    let v = clamp(dot(to_point, L.up_inv_ry.xyz) * L.up_inv_ry.w, -1.0, 1.0);
    let closest = L.pos_inv_cut.xyz + L.right_aux.xyz * u + L.up_inv_ry.xyz * v;
    let to_closest = closest - pos;
    let dist2 = dot(to_closest, to_closest);
    if (dist2 >= bitcast<f32>(L.light_info.w)) {
      return vec2f(0.0);
    }
    let inv_dist = inverseSqrt(max(dist2, 1.0e-10));
    var range_window = 1.0;
    if (L.pos_inv_cut.w > 0.0) {
      let ratio = (dist2 * inv_dist) * L.pos_inv_cut.w;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let area = L.color_area.w;
    let lum_win = lum * range_window;
    var phat = 0.0;
    if (pass_phat) {
      let d_c2 = dot(to_point, to_point);
      let inv_dc = inverseSqrt(max(d_c2, 1.0e-6));
      let omega = area / (area + PI * max(dist2, 0.25 * d_c2) + 1.0e-4);
      let cos_light = select(
        max(emitter_cos_raw * inv_dc, 0.05),
        max(abs(emitter_cos_raw) * inv_dc, 0.15),
        two_sided
      );
      let dir_c = to_closest * inv_dist;
      let cos_surf = clamp(max(dot(dir_c, normal), max_z_n * inv_dist * 0.5), 0.05, 1.0);
      var spec_term = 0.0;
      if (spec_boost_w > 0.0) {
        let r_dot_l = saturate(dot(refl_dir, dir_c));
        let ang_r2 = clamp(area * RECIPROCAL_PI * (inv_dist * inv_dist), 0.0, 0.64);
        let a_eff = max(alpha_min, 0.06) + 0.35 * ang_r2;
        let k = a_eff / max(1.0 - r_dot_l + a_eff, 1.0e-3);
        spec_term = spec_boost_w * (k * k);
      }
      phat = max(lum_win * omega * cos_light * (cos_surf + spec_term), 1.0e-6);
    }
    var mrp_score = 0.0;
    if (pass_mrp) {
      let dom_dir = restir_ggx_dom_dir(refl_n, refl_dir, clamp(alpha_min, 0.004, 1.0));
      let spec_est = restir_rect_ggx_mrp_score(
        pos,
        view_dir,
        refl_n,
        dom_dir,
        alpha_min,
        L.pos_inv_cut.xyz,
        light_dir,
        L.right_aux.xyz,
        L.right_aux.w,
        L.up_inv_ry.xyz,
        L.up_inv_ry.w,
        closest,
        two_sided,
        area
      );
      mrp_score = max(lum_win * spec_est, 1.0e-6);
    }
    return vec2f(phat, mrp_score);
  }
  let incident = restir_cached_point_spot_info(L, pos);
  let ps_lum = restir_luma(incident.color);
  if (!(ps_lum > 0.0)) {
    return vec2f(0.0);
  }
  let no_l = dot(normal, incident.direction);
  var phat = 0.0;
  if (relaxed_hemi || no_l > 0.0) {
    var spec_term = 0.0;
    if (spec_boost_w > 0.0) {
      let r_dot_l = saturate(dot(refl_dir, incident.direction));
      let a_eff = max(alpha_min, 0.06) + incident.radius * incident.radius;
      let k = a_eff / max(1.0 - r_dot_l + a_eff, 1.0e-3);
      spec_term = spec_boost_w * (k * k);
    }
    phat = max(ps_lum * (max(no_l, 0.05) + spec_term) * RECIPROCAL_PI, 1.0e-6);
  }
  var mrp_score = 0.0;
  if (need_top2) {
    let no_lr = dot(refl_n, incident.direction);
    if (no_lr > 0.0) {
      mrp_score = max(ps_lum * restir_sphere_ggx_mrp_score(incident.direction, view_dir, refl_n, alpha_min, incident.radius), 1.0e-6);
    }
  }
  return vec2f(phat, mrp_score);
}

fn restir_reconstruct_view_pos(pixel: vec2u, dims: vec2u, linear_depth: f32, inv_vp: mat4x4f, view_mat: mat4x4f, cam_pos: vec3f) -> vec3f {
  // Ray through pixel at reverse_z = 0.5 normalized to match linear_depth along camera -Z.
  let p_mid = deferred_reconstruct_position(pixel, dims, 0.5, inv_vp);
  let ray = p_mid - cam_pos;
  let ray_z = max(-(view_mat * vec4f(ray, 0.0)).z, 1.0e-4);
  return cam_pos + ray * (linear_depth / ray_z);
}
`;

/**
 * Cooperative 1.5 KiB LDS light cache helpers shared across Mode A, Mode B Pass 2A-1, and Mode B Pass 2A-2.
 * Populated ONCE per 8x8 workgroup in uniform control flow whenever `admitted <= 16`.
 * Direct-LDS readers (`restir_wg_*`) read only the needed fields straight from `wg_lights[idx]`
 * without copying the 24-VGPR `RestirCachedLight` struct by value into thread registers.
 */
export function restirWgCacheHelpersWgsl(wgCap: 16 | 32 | 64 = 16): string {
  return /* wgsl */ `
var<workgroup> wg_lights: array<RestirCachedLight, ${wgCap}>;

fn restir_find_wg_index(tuple: u32, wg_admitted: u32) -> u32 {
  if (tuple == RESTIR_NULL_LIGHT) {
    return 0xffu;
  }
  for (var i = 0u; i < wg_admitted; i++) {
    if (wg_lights[i].light_info.x == tuple) {
      return i;
    }
  }
  return 0xffu;
}

fn restir_wg_phat(idx: u32, pos: vec3f, normal: vec3f, cam_pos: vec3f, relaxed_hemi: bool) -> f32 {
  let info = wg_lights[idx].light_info;
  let ca = wg_lights[idx].color_area;
  let lum = restir_luma(ca.xyz);
  if (info.x == RESTIR_NULL_LIGHT || !(lum > 0.0)) {
    return 0.0;
  }
  let kind = info.x >> 24u;
  if (kind == 2u) {
    let pos_inv_cut = wg_lights[idx].pos_inv_cut;
    let light_dir = restir_cached_dir(info.z);
    let cut_sq = bitcast<f32>(info.w);
    let two_sided = (info.y & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = pos - pos_inv_cut.xyz;
    let emitter_cos_raw = dot(to_point, light_dir);
    if (!two_sided && emitter_cos_raw <= 0.0) {
      return 0.0;
    }
    let right_aux = wg_lights[idx].right_aux;
    let up_inv_ry = wg_lights[idx].up_inv_ry;
    let max_z_n =
      dot(-to_point, normal) +
      abs(dot(right_aux.xyz, normal)) +
      abs(dot(up_inv_ry.xyz, normal));
    if (!relaxed_hemi && max_z_n <= 0.0) {
      return 0.0;
    }
    let u = clamp(dot(to_point, right_aux.xyz) * right_aux.w, -1.0, 1.0);
    let v = clamp(dot(to_point, up_inv_ry.xyz) * up_inv_ry.w, -1.0, 1.0);
    let closest = pos_inv_cut.xyz + right_aux.xyz * u + up_inv_ry.xyz * v;
    let to_closest = closest - pos;
    let dist2 = dot(to_closest, to_closest);
    if (dist2 >= cut_sq) {
      return 0.0;
    }
    let inv_dist = inverseSqrt(max(dist2, 1.0e-10));
    var range_window = 1.0;
    if (pos_inv_cut.w > 0.0) {
      let ratio = (dist2 * inv_dist) * pos_inv_cut.w;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let area = ca.w;
    let d_c2 = dot(to_point, to_point);
    let inv_dc = inverseSqrt(max(d_c2, 1.0e-6));
    let omega = area / (area + PI * max(dist2, 0.25 * d_c2) + 1.0e-4);
    let cos_light = select(
      max(emitter_cos_raw * inv_dc, 0.05),
      max(abs(emitter_cos_raw) * inv_dc, 0.15),
      two_sided
    );
    let dir_c = to_closest * inv_dist;
    let cos_surf = clamp(max(dot(dir_c, normal), max_z_n * inv_dist * 0.5), 0.05, 1.0);
    let ang_r2 = clamp(area * RECIPROCAL_PI * (inv_dist * inv_dist), 0.0, 0.64);
    let spec_term = restir_spec_proxy_boost(pos, normal, cam_pos, dir_c, ang_r2);
    return max(lum * range_window * omega * cos_light * (cos_surf + spec_term), 1.0e-6);
  }
  return restir_cached_phat(wg_lights[idx], pos, normal, cam_pos, relaxed_hemi);
}

fn restir_wg_mrp_score(
  idx: u32,
  pos: vec3f,
  view_dir: vec3f,
  normal: vec3f,
  refl_dir: vec3f,
  alpha_min: f32
) -> f32 {
  let info = wg_lights[idx].light_info;
  let ca = wg_lights[idx].color_area;
  let lum = restir_luma(ca.xyz);
  if (info.x == RESTIR_NULL_LIGHT || !(lum > 0.0)) {
    return 0.0;
  }
  let kind = info.x >> 24u;
  if (kind == 2u) {
    let pos_inv_cut = wg_lights[idx].pos_inv_cut;
    let light_dir = restir_cached_dir(info.z);
    let cut_sq = bitcast<f32>(info.w);
    let two_sided = (info.y & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = pos - pos_inv_cut.xyz;
    if (!two_sided && dot(to_point, light_dir) <= 0.0) {
      return 0.0;
    }
    let right_aux = wg_lights[idx].right_aux;
    let up_inv_ry = wg_lights[idx].up_inv_ry;
    let max_z_n =
      dot(-to_point, normal) +
      abs(dot(right_aux.xyz, normal)) +
      abs(dot(up_inv_ry.xyz, normal));
    if (max_z_n <= 0.0) {
      return 0.0;
    }
    let u_c = clamp(dot(to_point, right_aux.xyz) * right_aux.w, -1.0, 1.0);
    let v_c = clamp(dot(to_point, up_inv_ry.xyz) * up_inv_ry.w, -1.0, 1.0);
    let closest = pos_inv_cut.xyz + right_aux.xyz * u_c + up_inv_ry.xyz * v_c;
    let dist2 = dot(closest - pos, closest - pos);
    if (dist2 >= cut_sq) {
      return 0.0;
    }
    var range_window = 1.0;
    if (pos_inv_cut.w > 0.0) {
      let ratio = sqrt(dist2) * pos_inv_cut.w;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let area = ca.w;
    let dom_dir = restir_ggx_dom_dir(normal, refl_dir, clamp(alpha_min, 0.004, 1.0));
    let spec_est = restir_rect_ggx_mrp_score(
      pos,
      view_dir,
      normal,
      dom_dir,
      alpha_min,
      pos_inv_cut.xyz,
      light_dir,
      right_aux.xyz,
      right_aux.w,
      up_inv_ry.xyz,
      up_inv_ry.w,
      closest,
      two_sided,
      area
    );
    return max(lum * range_window * spec_est, 1.0e-6);
  }
  return restir_cached_mrp_score(wg_lights[idx], pos, view_dir, normal, refl_dir, alpha_min);
}

fn restir_wg_eval_mode_a(
  idx: u32,
  pos: vec3f,
  view_dir: vec3f,
  normal: vec3f,
  refl_n: vec3f,
  refl_dir: vec3f,
  alpha_min: f32,
  spec_boost_w: f32,
  relaxed_hemi: bool,
  need_top2: bool,
  distinct_refl_n: bool,
  min_mrp_cut: f32
) -> vec2f {
  let info = wg_lights[idx].light_info;
  let ca = wg_lights[idx].color_area;
  let lum = restir_luma(ca.xyz);
  if (info.x == RESTIR_NULL_LIGHT || !(lum > 0.0)) {
    return vec2f(0.0);
  }
  let kind = info.x >> 24u;
  if (kind == 2u) {
    let pos_inv_cut = wg_lights[idx].pos_inv_cut;
    let light_dir = restir_cached_dir(info.z);
    let cut_sq = bitcast<f32>(info.w);
    let two_sided = (info.y & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = pos - pos_inv_cut.xyz;
    let emitter_cos_raw = dot(to_point, light_dir);
    if (!two_sided && emitter_cos_raw <= 0.0) {
      return vec2f(0.0);
    }
    let right_aux = wg_lights[idx].right_aux;
    let up_inv_ry = wg_lights[idx].up_inv_ry;
    let max_z_n =
      dot(-to_point, normal) +
      abs(dot(right_aux.xyz, normal)) +
      abs(dot(up_inv_ry.xyz, normal));
    var max_z_r = max_z_n;
    if (need_top2 && distinct_refl_n) {
      max_z_r =
        dot(-to_point, refl_n) +
        abs(dot(right_aux.xyz, refl_n)) +
        abs(dot(up_inv_ry.xyz, refl_n));
    }
    let pass_phat = relaxed_hemi || max_z_n > 0.0;
    let pass_mrp = need_top2 && (max_z_r > 0.0 || max_z_n > 0.0);
    if (!pass_phat && !pass_mrp) {
      return vec2f(0.0);
    }
    let u = clamp(dot(to_point, right_aux.xyz) * right_aux.w, -1.0, 1.0);
    let v = clamp(dot(to_point, up_inv_ry.xyz) * up_inv_ry.w, -1.0, 1.0);
    let closest = pos_inv_cut.xyz + right_aux.xyz * u + up_inv_ry.xyz * v;
    let to_closest = closest - pos;
    let dist2 = dot(to_closest, to_closest);
    if (dist2 >= cut_sq) {
      return vec2f(0.0);
    }
    let inv_dist = inverseSqrt(max(dist2, 1.0e-10));
    var range_window = 1.0;
    if (pos_inv_cut.w > 0.0) {
      let ratio = (dist2 * inv_dist) * pos_inv_cut.w;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let area = ca.w;
    let lum_win = lum * range_window;
    var phat = 0.0;
    if (pass_phat) {
      let d_c2 = dot(to_point, to_point);
      let inv_dc = inverseSqrt(max(d_c2, 1.0e-6));
      let omega = area / (area + PI * max(dist2, 0.25 * d_c2) + 1.0e-4);
      let cos_light = select(
        max(emitter_cos_raw * inv_dc, 0.05),
        max(abs(emitter_cos_raw) * inv_dc, 0.15),
        two_sided
      );
      let dir_c = to_closest * inv_dist;
      let cos_surf = clamp(max(dot(dir_c, normal), max_z_n * inv_dist * 0.5), 0.05, 1.0);
      var spec_term = 0.0;
      if (spec_boost_w > 0.0) {
        let r_dot_l = saturate(dot(refl_dir, dir_c));
        let ang_r2 = clamp(area * RECIPROCAL_PI * (inv_dist * inv_dist), 0.0, 0.64);
        let a_eff = max(alpha_min, 0.06) + 0.35 * ang_r2;
        let k = a_eff / max(1.0 - r_dot_l + a_eff, 1.0e-3);
        spec_term = spec_boost_w * (k * k);
      }
      phat = max(lum_win * omega * cos_light * (cos_surf + spec_term), 1.0e-6);
    }
    var mrp_score = 0.0;
    // Exact upper-bound prune (spec_est < 1.0) + glossy reflection-hemisphere reject (skips lights behind ray).
    let behind_refl = alpha_min < 0.16 && dot(refl_dir, to_closest) < 0.0 && dot(refl_dir, -to_point) < 0.0;
    if (pass_mrp && !behind_refl && lum_win > min_mrp_cut) {
      let spec_est = restir_rect_ggx_mrp_score(
        pos,
        view_dir,
        refl_n,
        refl_dir,
        alpha_min,
        pos_inv_cut.xyz,
        light_dir,
        right_aux.xyz,
        right_aux.w,
        up_inv_ry.xyz,
        up_inv_ry.w,
        closest,
        two_sided,
        area
      );
      mrp_score = max(lum_win * spec_est, 1.0e-6);
    }
    return vec2f(phat, mrp_score);
  }
  let incident = restir_cached_point_spot_info(wg_lights[idx], pos);
  let ps_lum = restir_luma(incident.color);
  if (!(ps_lum > 0.0)) {
    return vec2f(0.0);
  }
  let no_l = dot(normal, incident.direction);
  var ps_phat = 0.0;
  if (relaxed_hemi || no_l > 0.0) {
    var spec_term = 0.0;
    if (spec_boost_w > 0.0) {
      let r_dot_l = saturate(dot(refl_dir, incident.direction));
      let a_eff = max(alpha_min, 0.06) + incident.radius * incident.radius;
      let k = a_eff / max(1.0 - r_dot_l + a_eff, 1.0e-3);
      spec_term = spec_boost_w * (k * k);
    }
    ps_phat = max(ps_lum * (max(no_l, 0.05) + spec_term) * RECIPROCAL_PI, 1.0e-6);
  }
  var ps_mrp = 0.0;
  if (need_top2) {
    let no_lr = dot(refl_n, incident.direction);
    if (relaxed_hemi || no_lr > 0.0 || no_l > 0.0 || (incident.radius > 0.0 && no_lr > -0.5)) {
      ps_mrp = max(
        ps_lum * restir_sphere_ggx_mrp_score(incident.direction, view_dir, refl_n, alpha_min, incident.radius),
        1.0e-6
      );
    }
  }
  return vec2f(ps_phat, ps_mrp);
}

fn restir_eval_phat(tuple: u32, pos: vec3f, normal: vec3f, cam_pos: vec3f, relaxed_hemi: bool, wg_admitted: u32) -> f32 {
  if (tuple == RESTIR_NULL_LIGHT) {
    return 0.0;
  }
  if (wg_admitted > 0u) {
    let idx = restir_find_wg_index(tuple, wg_admitted);
    if (idx < ${wgCap}u) {
      return restir_wg_phat(idx, pos, normal, cam_pos, relaxed_hemi);
    }${wgCap === 16 ? "\n    return 0.0;" : ""}
  }
  ${wgCap === 16 ? "return 0.0;" : "return restir_cached_phat(restir_load_cached_light(tuple), pos, normal, cam_pos, relaxed_hemi);"}
}
`;
}

export const RESTIR_WG_CACHE_HELPERS_WGSL = restirWgCacheHelpersWgsl(64);

/**
 * 2-Phase Disjoint-VGPR Split-Lobe Shading Helpers:
 *   - Phase 1 (`restir_eval_local_shadow_for_tuple`): evaluates Local Contact Shadow + Local VSM PCSS
 *     BEFORE `StandardMaterial`, `NativeSurfaceOcclusion`, or `LtcPixelContext` exist (cuts Turing VGPR
 *     high-water mark from ~160 down to ~50 so VSM and LTC never share registers!).
 *   - Phase 2 (`restir_shade_preshadowed_split`): pure pre-shadowed Heitz LTC / Sphere BRDF evaluation
 *     with ZERO VSM code inside, reading directly from LDS `wg_lights[wg_idx]` when `wg_idx < 16u`.
 */
export function restirShadeHelpersWgsl(
  localShadows: boolean,
  localContactShadows: boolean,
  wgOnly = false,
  wgCap: 16 | 32 | 64 = wgOnly ? 16 : 64,
  leanCoarse = false
): string {
  const localShadowEval = localShadows
    ? `if (shadow > 0.0 && (light_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && lighting_ranges.local_shadow_meta.w > 0u) {
    shadow = min(shadow, vsm_sample_local_shadow_mode(light_shadow_id, light_pos, world_pos, geom_normal, shading_normal, pixel, single_tap));
  }`
    : "";
  const localContactEval = localContactShadows
    ? `if (shadow > 0.0) {
    let cs_channel = select(
      select(
        select(
          select(-1, 3, tuple == lighting_ranges.local_contact_tuples.w),
          2,
          tuple == lighting_ranges.local_contact_tuples.z
        ),
        1,
        tuple == lighting_ranges.local_contact_tuples.y
      ),
      0,
      tuple == lighting_ranges.local_contact_tuples.x
    );
    if (cs_channel >= 0 && cs_channel < i32(textureNumLayers(local_contact_shadow_mask))) {
      let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
      let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
      shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_channel, 0).r);
    }
  }`
    : "";

  const shadowFnBody =
    !localShadows && !localContactShadows
      ? `  return 1.0;`
      : /* wgsl */ `
  if (tuple == RESTIR_NULL_LIGHT) {
    return 1.0;
  }
  var light_pos = vec3f(0.0);
  var light_dir = vec3f(0.0);
  var cutoff_sq = 1.0e36;
  var light_flags = 0u;
  var light_shadow_id = 0u;
  var luma = 0.0;
  let kind = tuple >> 24u;
  if (wg_idx < ${wgCap}u) {
    let info = wg_lights[wg_idx].light_info;
    light_flags = info.y & 0xffffu;
    light_shadow_id = info.y >> 16u;
    luma = restir_luma(wg_lights[wg_idx].color_area.xyz);
    light_pos = wg_lights[wg_idx].pos_inv_cut.xyz;
    light_dir = restir_cached_dir(info.z);
    cutoff_sq = bitcast<f32>(info.w);
  }${
    wgOnly
      ? ` else { return 1.0; }`
      : ` else {
    if (!restir_light_tuple_is_live(tuple)) {
      return 1.0;
    }
    let slot = tuple & 0xffffffu;
    if (kind == 2u) {
      let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      light_flags = s.flags;
      light_shadow_id = s.shadow_id;
      luma = restir_luma(s.color);
      light_pos = s.position;
      light_dir = s.direction;
      let has_cut = s.distance > 0.0 && s.distance < 1.0e18;
      cutoff_sq = select(1.0e36, s.distance * s.distance, has_cut);
    } else if (kind == 0u) {
      let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      light_flags = s.flags;
      light_shadow_id = s.shadow_id;
      luma = restir_luma(s.color);
      light_pos = s.position;
      let has_cut = s.distance > 0.0 && s.distance < 1.0e18;
      let bound = s.radius + s.distance;
      cutoff_sq = select(1.0e36, bound * bound, has_cut);
    } else {
      let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      light_flags = s.flags;
      light_shadow_id = s.shadow_id;
      luma = restir_luma(s.color);
      light_pos = s.position;
      let has_cut = s.distance > 0.0 && s.distance < 1.0e18;
      let bound = s.radius + s.distance;
      cutoff_sq = select(1.0e36, bound * bound, has_cut);
    }
  }`
  }
  if (!(luma > 0.0)) {
    return 1.0;
  }
  if (kind == 2u) {
    let two_sided = (light_flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    if (!two_sided && dot(world_pos - light_pos, light_dir) <= 0.0) {
      return 1.0;
    }
  } else {
    let d = light_pos - world_pos;
    if (dot(d, d) >= cutoff_sq) {
      return 1.0;
    }
  }
  var shadow = 1.0;
  ${localContactEval}
  ${localShadowEval}
  return shadow;`;

  const loadForShade = wgOnly
    ? /* wgsl */ `
  if (wg_idx >= ${wgCap}u) {
    return out;
  }
  let info = wg_lights[wg_idx].light_info;
  let tuple = info.x;
  let color = wg_lights[wg_idx].color_area.xyz;
  if (tuple == RESTIR_NULL_LIGHT || !any(color != vec3f(0.0))) {
    return out;
  }
  let kind = tuple >> 24u;`
    : /* wgsl */ `
  let tuple = select(tuple_in, wg_lights[wg_idx].light_info.x, wg_idx < ${wgCap}u);
  if (tuple == RESTIR_NULL_LIGHT || (wg_idx >= ${wgCap}u && !restir_light_tuple_is_live(tuple))) {
    return out;
  }
  let kind = tuple >> 24u;`;

  const rectFields = wgOnly
    ? /* wgsl */ `
    let pos_inv_cut = wg_lights[wg_idx].pos_inv_cut;
    let light_dir = restir_cached_dir(info.z);
    let cut_sq = bitcast<f32>(info.w);
    let right_aux = wg_lights[wg_idx].right_aux;
    let up_inv_ry = wg_lights[wg_idx].up_inv_ry;`
    : /* wgsl */ `
    var info = vec4u(0u);
    var color = vec3f(0.0);
    var pos_inv_cut = vec4f(0.0);
    var right_aux = vec4f(0.0);
    var up_inv_ry = vec4f(0.0);
    var light_dir = vec3f(0.0, 0.0, -1.0);
    var cut_sq = 1.0e36;
    if (wg_idx < ${wgCap}u) {
      info = wg_lights[wg_idx].light_info;
      color = wg_lights[wg_idx].color_area.xyz;
      pos_inv_cut = wg_lights[wg_idx].pos_inv_cut;
      right_aux = wg_lights[wg_idx].right_aux;
      up_inv_ry = wg_lights[wg_idx].up_inv_ry;
      light_dir = restir_cached_dir(info.z);
      cut_sq = bitcast<f32>(info.w);
    } else {
      let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, tuple & 0xffffffu);
      let has_cut = s.distance > 0.0 && s.distance < 1.0e18;
      let rx = max(dot(s.right_half, s.right_half), 1.0e-8);
      let ry = max(dot(s.up_half, s.up_half), 1.0e-8);
      info.y = s.flags;
      color = s.color;
      pos_inv_cut = vec4f(s.position, select(0.0, 1.0 / s.distance, has_cut));
      right_aux = vec4f(s.right_half, 1.0 / rx);
      up_inv_ry = vec4f(s.up_half, 1.0 / ry);
      light_dir = s.direction;
      cut_sq = select(1.0e36, s.distance * s.distance, has_cut);
    }
    if (!any(color != vec3f(0.0))) {
      return out;
    }`;

  const pointSpotStmt = wgOnly
    ? `let incident = restir_cached_point_spot_info(wg_lights[wg_idx], world_pos);`
    : `var incident: GpuPrimitiveTypeTable;
    if (wg_idx < ${wgCap}u) {
      incident = restir_cached_point_spot_info(wg_lights[wg_idx], world_pos);
    } else if (kind == 0u) {
      incident = get_point_light_info(${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, tuple & 0xffffffu), world_pos);
    } else {
      incident = get_spot_light_info(${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, tuple & 0xffffffu), world_pos);
    }`;

  return /* wgsl */ `
struct RestirSplitRadiance {
  diffuse: vec3f,
  base_spec: vec3f,
  coat_spec: vec3f,
}

fn restir_eval_local_shadow_for_light(
  tuple: u32,
  wg_idx: u32,
  world_pos: vec3f,
  geom_normal: vec3f,
  shading_normal: vec3f,
  pixel: vec2f,
  single_tap: bool
) -> f32 {
${shadowFnBody}
}

fn restir_shade_preshadowed_split(
  tuple_in: u32,
  wg_idx: u32,
  shadow: f32,
  pixel: vec2u,
  rt2: vec2u,
  world_pos: vec3f,
  mapped_normal: vec3f,
  view_dir: vec3f,
  occ_packed: vec2u,
  ltc_ctx: ptr<function, LtcPixelContext>,
  dw: f32,
  bcw_u: u32,
  allow_coat: bool,
  acc_diff: ptr<function, vec3f>,
  acc_spec: ptr<function, vec3f>
) {
  if (shadow <= 0.0) {
    return;
  }
  ${loadForShade.replaceAll("return out;", "return;")}

  if (kind == 2u) {
    // Prepare compact 7-VGPR LtcPixelContext BEFORE loading 19-VGPR rect fields so
    // StandardMaterial (27 VGPRs) and RectAreaLight payloads have strictly disjoint live ranges!
    if (!ltc_ctx_ready(*ltc_ctx)) {
      let mat_ltc = ${
        leanCoarse
          ? "deferred_unpack_local_fast(pixel, mapped_normal)"
          : "deferred_surface_unpack_local(pixel, rt2).material"
      };
      *ltc_ctx = ltc_prepare_pixel(SurfaceGeometry(mapped_normal, mapped_normal, world_pos, view_dir), mat_ltc);
    }
    ${rectFields.replaceAll("return out;", "return;")}
    let two_sided = (info.y & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = world_pos - pos_inv_cut.xyz;
    if (!two_sided && dot(to_point, light_dir) <= 0.0) {
      return;
    }
    let n = mapped_normal;
    let max_z_n =
      dot(-to_point, n) +
      abs(dot(right_aux.xyz, n)) +
      abs(dot(up_inv_ry.xyz, n));
    if (max_z_n <= 0.0) {
      ${
        leanCoarse
          ? "return;"
          : `if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) == 0u) {
        return;
      }
      let cn_chk = deferred_read_coat_normal(pixel, rt2.y, n);
      let max_z_coat =
        dot(-to_point, cn_chk) +
        abs(dot(right_aux.xyz, cn_chk)) +
        abs(dot(up_inv_ry.xyz, cn_chk));
      if (max_z_coat <= 0.0) {
        return;
      }`
      }
    }
    let u = clamp(dot(to_point, right_aux.xyz) * right_aux.w, -1.0, 1.0);
    let v = clamp(dot(to_point, up_inv_ry.xyz) * up_inv_ry.w, -1.0, 1.0);
    let closest = pos_inv_cut.xyz + right_aux.xyz * u + up_inv_ry.xyz * v;
    let to_closest_vec = closest - world_pos;
    let dist2 = dot(to_closest_vec, to_closest_vec);
    if (dist2 >= cut_sq) {
      return;
    }
    let inv_dist = inverseSqrt(max(dist2, 1.0e-10));
    var range_window = 1.0;
    if (pos_inv_cut.w > 0.0) {
      let ratio = (dist2 * inv_dist) * pos_inv_cut.w;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let to_closest_dir = select(-light_dir, to_closest_vec * inv_dist, dist2 > 1.0e-10);
    let visibility = native_light_visibility(shadow, deferred_micro_visibility_packed(to_closest_dir, occ_packed, n));
    let vis_rw = visibility * range_window;
    let ctx = *ltc_ctx;

    let d_center = pos_inv_cut.xyz - world_pos;
    let behind = dot(d_center, cross(right_aux.xyz, up_inv_ry.xyz)) < 0.0;
    let base_above = max_z_n > 0.0;
    let has_coat_ctx = ltc_ctx_has_coat(ctx);
    let eval_diffuse = dw > 0.0;
    let eval_base_spec = (bcw_u & 0x7fffu) != 0u;
    let eval_coat_spec = allow_coat && ((bcw_u >> 16u) & 0x7fffu) != 0u;
    let need_spec = base_above && eval_base_spec && (ltc_ctx_need_spec_fast(ctx) || !eval_diffuse);
    var f_diff = 0.0;
    var f_spec = 0.0;
    var coat_f = 0.0;

    let lobe_count = ${leanCoarse ? "2u" : "select(2u, 3u, eval_coat_spec && has_coat_ctx)"};
    for (var lobe = 0u; lobe < lobe_count; lobe++) {
      if (lobe == 0u && !(base_above && eval_diffuse)) {
        continue;
      }
      if (lobe == 1u && !need_spec) {
        f_spec = f_diff;
        continue;
      }
      var ln = n;
      ${
        leanCoarse
          ? ""
          : `if (lobe == 2u && !ltc_ctx_same_coat_normal(ctx)) {
        ln = deferred_read_coat_normal(pixel, rt2.y, n);
      }`
      }
      let inv_m = ${
        leanCoarse
          ? "select(ltc_ctx_inv_m(ctx), vec4f(1.0, 0.0, 0.0, 1.0), lobe == 0u)"
          : "select(select(ltc_ctx_coat_inv_m(ctx), ltc_ctx_inv_m(ctx), lobe == 1u), vec4f(1.0, 0.0, 0.0, 1.0), lobe == 0u)"
      };
      let val = ltc_eval_rect_world(d_center, right_aux.xyz, up_inv_ry.xyz, ln, view_dir, inv_m, behind, lobe == 0u);
      if (lobe == 0u) {
        f_diff = val;
      } else if (lobe == 1u) {
        f_spec = val;
      } else {
        coat_f = val;
      }
    }
    ${
      wgOnly
        ? `let eff_radiance = wg_lights[wg_idx].color_area.xyz * vis_rw;`
        : `var col_post = vec3f(0.0);
    if (wg_idx < ${wgCap}u) {
      col_post = wg_lights[wg_idx].color_area.xyz;
    } else {
      col_post = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, tuple & 0xffffffu).color;
    }
    let eff_radiance = col_post * vis_rw;`
    }
    let spec_fresnel = ltc_ctx_spec_fresnel(ctx);
    let base_atten = ltc_ctx_base_attenuation(ctx);
    let bcw = unpack2x16float(bcw_u);
    var add_diff = vec3f(0.0);
    var add_spec = vec3f(0.0);
    if (base_above) {
      if (eval_diffuse) {
        let ltc_diff_energy = clamp(vec3f(1.0) - spec_fresnel, vec3f(0.0), vec3f(1.0));
        add_diff = eff_radiance * ltc_diff_energy * (f_diff * base_atten * dw);
        ${
          leanCoarse
            ? ""
            : `if (has_coat_ctx && all(pixel < textureDimensions(deferred_rt3))) {
          let rt0_c = textureLoad(deferred_rt0, vec2i(pixel), 0).rgb;
          let rt3_cw = unpack4x8unorm(textureLoad(deferred_rt3, vec2i(pixel), 0).w).x;
          add_diff *= openpbr_coat_tir_ratio(rt0_c * rt0_c, rt3_cw);
        }`
        }
      }
      if (eval_base_spec) {
        add_spec = eff_radiance * spec_fresnel * (f_spec * base_atten * bcw.x);
      }
    }
    ${
      leanCoarse
        ? ""
        : `if (eval_coat_spec && has_coat_ctx && coat_f > 0.0) {
      add_spec += eff_radiance * (ltc_ctx_coat_fresnel(ctx) * coat_f * bcw.y);
    }`
    }
    let total = add_diff + add_spec;
    if (all(vec3<bool>(finite_f32(total.x), finite_f32(total.y), finite_f32(total.z)))) {
      *acc_diff += add_diff;
      *acc_spec += add_spec;
    }
  } else {
    ${pointSpotStmt}
    if (!any(incident.color != vec3f(0.0))) {
      return;
    }
    var can_light = dot(mapped_normal, incident.direction) > 0.0;
    ${
      leanCoarse
        ? ""
        : `if (!can_light) {
      let has_trans = (rt2.y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
      let has_coat = (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
      can_light = has_trans || (has_coat && dot(deferred_read_coat_normal(pixel, rt2.y, mapped_normal), incident.direction) > 0.0);
    }`
    }
    if (!can_light) {
      return;
    }
    let vis = native_light_visibility(shadow, deferred_micro_visibility_packed(incident.direction, occ_packed, mapped_normal));
    let eff_irrad = incident.color * vis;
    ${
      leanCoarse
        ? `let mat_ps = deferred_unpack_local_fast(pixel, mapped_normal);
    let coat_tir_ps = vec3f(1.0);
    let geom_ps = SurfaceGeometry(mapped_normal, deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu), world_pos, view_dir);`
        : `var surf_ps = deferred_surface_unpack_local(pixel, rt2);
    let coat_tir_ps = openpbr_coat_tir_ratio(surf_ps.material.diffuse, surf_ps.material.coatFactor);
    surf_ps.material.diffuse = vec3f(1.0);
    let mat_ps = surf_ps.material;
    let geom_ps = SurfaceGeometry(mapped_normal, surf_ps.geometry_normal, world_pos, view_dir);`
    }
    let response = prepare_direct_physical_sphere(incident.direction, incident.radius, geom_ps, mat_ps);
    let base_att = response.base_attenuation;
    let bcw = unpack2x16float(bcw_u);
    var add_diff = vec3f(0.0);
    var add_spec = vec3f(0.0);
    if (dw > 0.0) {
      let direct_diff_brdf = response.diffuse * coat_tir_ps * RECIPROCAL_PI;
      ${
        leanCoarse
          ? `add_diff = eff_irrad * (direct_diff_brdf * response.no_l * base_att * dw);`
          : `var transmitted = vec3f(0.0);
      if (response.has_subsurface) {
        let scattered = response.translucency * (response.subsurface * RECIPROCAL_PI);
        transmitted = eff_irrad * scattered * base_att;
      }
      add_diff = (eff_irrad * (direct_diff_brdf * response.no_l * base_att) + transmitted) * dw;`
      }
    }
    if (bcw.x > 0.0) {
      add_spec = eff_irrad * (response.no_l * base_att * bcw.x) * response.specular;
    }
    ${
      leanCoarse
        ? ""
        : `if (allow_coat && bcw.y > 0.0 && response.has_coat) {
      add_spec += eff_irrad * (response.coat_no_l * bcw.y) * response.coat_brdf;
    }`
    }
    let total = add_diff + add_spec;
    if (all(vec3<bool>(finite_f32(total.x), finite_f32(total.y), finite_f32(total.z)))) {
      *acc_diff += add_diff;
      *acc_spec += add_spec;
    }
  }
}
`;
}
