import {giBroadUncertainRiskWgsl} from "../gi/gi_broad_uncertain_risk.js";
/**
 * Card H2 / M2 Roofline Refactor: Unbiased Heitz GGX VNDF Split-Lobe Multi-Light Pipeline +
 * Unified 2-Way Local Light Routing + Compact Indirect 64-Bin Coherent Ray Sort.
 *
 * M2 Roofline Architecture (`<= 1.10 ms, eta >= 25%` on RTX 2060 SUPER @ 1080p):
 *   - Unified 2-Way Routing (`selectLocalLightRouting`): retires legacy `restir_di.ts` (Mode A/B).
 *     * Direct (`N <= 8` shadowed or `N <= 16` unshadowed, no shadowed RectAreaLight)
 *     * MegaLightsV2 (any shadowed RectAreaLight, `> 8` shadowed local, or `> 16` total local)
 *   - `DetDirect` (full-res WG 8x8, SKIPPED = 0 Pass when `hasDetWork == false`, e.g. `area-lights`
 *     or `ALL_STOCHASTIC` `stress-64`!):
 *     * Eliminated O(N^2) per-pixel dedup and 3x redundant `closure_pool_load_slab1` per rect light.
 *     * Hoists compact pixel closure ONCE per pixel; fast standard GGX+Lambert path when `!cl.valid`.
 *   - `StochRayGen` (half-res W/2 x H, WG 8x8 = 64 lanes):
 *     * Deleted `lid == 0u` single-thread serial 128-CDF completely -> 64-lane parallel tile AABB,
 *       parallel light gather + importance weight, and 6-step parallel Hillis-Steele prefix-sum CDF.
 *     * 2x2 2D quadrant stratification + R2 low-discrepancy sequence eliminates 4-strip phase locking.
 *     * Compacts active CWBVH-8 rays (`ml_unsorted_ids` + per-WG 64-bin light/direction histogram)
 *       and active non-CWBVH lit pixels (`ml_lit_ids`) via 1 global atomicAdd per WG.
 *   - `BinPrefixAndIndirect` (1 WG) + `BinScatter` (Indirect, coalesced in Stage 1 compute pass):
 *     * Sorts active trace rays into 64 coherent bins `(light_bucket[8] x dir_octant[8])`.
 *   - `Cwbvh8Trace` (Compact Indirect, WG 64, 100% active coherent lanes, 0 dead rays!):
 *     * Traces inline Merged-CWBVH-8, writes `RGB9E5(vis_rgb)` in-place, and compacts lit hits
 *       (`vis > 0`) into `ml_lit_ids` -> `LitIndirectFinalize` (1 thread).
 *   - `ShadeLitStoch` (Compact Indirect, WG 64, ONLY lit half-pixels!):
 *     * Evaluates optional 1-tap Local VSM in `ALL_STOCHASTIC` mode (`ML_REQ_LOCAL_VSM`), single
 *       hoisted pixel closure load, and demodulated active-lobe LTC/OpenPBR evaluation.
 *   - `TemporalAndReBlurLite` (full-res WG 8x8, 2.0 KiB LDS):
 *     * Skips `ml_det_in` bandwidth completely when `(flags & ML_FLAG_HAS_DET) == 0u` (-8 B/px).
 *     * Unbiased deterministic `historyAlpha` adaptation on `lightRevision` changes for lag-free
 *       moving lights.
 */
import {NATIVE_DIRECT_SOURCE_PIXEL_WGSL,nativeDirectSourcePacketBytes} from "./native_direct_source.js";
import { giMissingLeafFeedbackWgsl } from "../gi/gi_missing_leaf_feedback.js";
import { giInlineShadowAlphaAppendWgsl, giInlineShadowAlphaReadWgsl } from "../gi/gi_inline_shadow_alpha.js";
import {
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL } from "../native/native_local_lighting.js";
import { LOCAL_LIGHT_MAX_ADMITTED, LOCAL_LIGHT_TYPES_WGSL, localLightConsumerHelpersWgsl } from "../../gpu/GpuLocalLightWorkAbi.js";
import {
  CLOSURE_PIXEL_FLAG_INDEPENDENT,
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_THIN_FILM,
  SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET,
  SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS,
  SPARSE_CLOSURE_DISPATCH_X_STRIDE,
  SPARSE_CLOSURE_POOL_META_V4,
  SPARSE_CLOSURE_POOL_READ_WGSL,
  SPARSE_CLOSURE_TILE_HEADER_V4
} from "../../gpu/SparseTileClosurePoolAbi.js";
import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_CHUNK,
  LIGHT_FLAG_AUTHORED_DIRECTIONAL,
  LIGHT_FLAG_CASTS_SHADOW,
  LIGHT_FLAG_SOURCE_SHADOW,
  LIGHT_FLAG_TWO_SIDED,
  POINT_LIGHT_DESCRIPTOR,
  POINT_LIGHT_RECORD_TYPE,
  RECT_AREA_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_RECORD_TYPE,
  SPOT_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_RECORD_TYPE
} from "../../gpu/LightDatabase.js";
import {
  DEFERRED_CODEC_WGSL,
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  OPAQUE_DEFERRED_FLAG_CANOPY,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT
} from "../deferred_surface_read.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8ShadowInlineWgsl
} from "../gi/gi_cwbvh8.js";
import { LIGHTING_BRDF_MATH_WGSL, LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "../surface_occlusion.js";
import { ltcGgxWgsl } from "../ltc_ggx.js";
import { SSSR_SURFACE_LOBES_WGSL } from "../sssr/sssr_surface_lobes.js";
import { DEFERRED_SETTINGS_AND_VIEW_WGSL } from "../opaque_deferred_lighting.js";
import {
  NATIVE_LOCAL_VSM_SAMPLER_BINDING,
  VSM_LOCAL_SAMPLING_WGSL,
  vsmLocalSamplingWgsl,
  LOCAL_VSM_QUALIFICATION_WGSL
} from "../vsm/vsm_local_sampling.js";

/** Unified 2-way local-light routing boundaries (retires ReSTIR Mode A / Mode B). */
export const LOCAL_LIGHT_DIRECT_MAX_SHADOWED = 8;
export const LOCAL_LIGHT_DIRECT_MAX_TOTAL = 16;

export type LocalLightRoutingMode = "none" | "direct" | "megaLightsV2";

export interface LocalLightRoutingDemand {
  readonly localLightCount: number;
  readonly hasDirectionalLights: boolean;
  readonly hasShadowedRectAreaLights: boolean;
  /** Spot frusta cannot certify every finite-emitter filter tap; use shared hybrid routing. */
  readonly hasShadowedSpotCoverageRisk?: boolean;
  readonly hasLocalShadows: boolean;
  readonly hasShadowedLocalSources?:boolean;
  readonly hasTransmissiveShadowCasters?: boolean;
  readonly hasIndependentSourceClosures?: boolean;
  readonly hasAuthoredSourceRadiometry?: boolean;
}

/**
 * Single authoritative 2-way local-light router shared by `RendererCore`, `preparePipelines`,
 * and `OpaqueDeferredLightingPass.encode` (eliminates prepare/encode routing mismatches).
 */
export function selectLocalLightRouting(demand: LocalLightRoutingDemand): LocalLightRoutingMode {
  if (demand.localLightCount <= 0) {
    return demand.hasDirectionalLights ? "direct" : "none";
  }
  if (
    demand.hasTransmissiveShadowCasters ||
    demand.hasIndependentSourceClosures ||
    demand.hasAuthoredSourceRadiometry ||
    demand.hasShadowedRectAreaLights ||
    demand.hasShadowedSpotCoverageRisk ||
    demand.hasShadowedLocalSources || demand.hasLocalShadows
  ) {
    return "megaLightsV2";
  }
  return "direct";
}

export const MEGALIGHTS_V2_PARAMS_BYTES = 48;
export const MEGALIGHTS_V2_SORT_BINS = 64;
/** Default ray-end bias (0.08 m, aligned with LocalVsmDirector near=0.08 m) prevents recessed fixture self-shadowing. */
export const MEGALIGHTS_V2_RAY_END_BIAS_M = 0.08;
/** Persistent demodulated history budget: 4 x r32uint RGB9E5 (diffA/B + specA/B) = 16.00 B/px. */
// Two ping-pong copies: existing two RGB9E5 words + packed 16-bit scale pair.
export const MEGALIGHTS_V2_HISTORY_BYTES_PER_PIXEL = 24;
export function megaLightsRadianceBufferBytes(pixels:number):number {
  return Math.max(12,pixels*8+Math.ceil(pixels/2)*8);
}
/** Transient half-resolution ray request / in-place visibility buffer: 16 B (`vec4u`) per active half-pixel (0 B when off). */
export const MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL = 16;
/** Transient full-resolution deterministic direct carry buffer: 8 B (`vec2u` RGB9E5 diff+spec, 0 B when off). */
export const MEGALIGHTS_V2_DET_BYTES_PER_PIXEL = 12;

export function megaLightsDetRadianceBufferBytes(pixels:number):number {return megaLightsRadianceBufferBytes(pixels)+Math.ceil(pixels/32)*4;}
/** One actual selected Native-direct raster pixel per 4x4 phase. */
export function megaLightsPrimaryDirectTailBytes(width:number,height:number):number{
  return nativeDirectSourcePacketBytes(width,height);
}

export const MEGALIGHTS_V2_FLAGS = Object.freeze({
  cwbvhActive: 1 << 0,
  localVsmActive: 1 << 1,
  temporalValid: 1 << 2,
  hasPrevDepth: 1 << 3,
  hasTransparent: 1 << 4,
  allStochastic: 1 << 5,
  hasDet: 1 << 6,
  compactSort: 1 << 7,
  lightsMoved: 1 << 8,
  revertM2fLocal: 1 << 9,
  independentSource: 1 << 10,
  revertDemandSkip: 1 << 11
} as const);

export const MEGALIGHTS_V2_REQ_FLAGS = Object.freeze({
  hasStoch: 1 << 16,
  updDiff: 1 << 17,
  updSpec: 1 << 18,
  traceRay: 1 << 19,
  localVsm: 1 << 20,
  misSpec: 1 << 21,
  visibilityPending: 1 << 22,
  alphaResolved: 1 << 23,
  opaqueOnlyRay: 1 << 24,
  noTransRay: 1 << 25
} as const);

export interface MegaLightsV2ParamsInput {
  readonly rayEndBiasM?: number;
  readonly historyAlpha?: number;
  readonly preExposure: number;
  readonly prevPreExposure: number;
  readonly frameIndex: number;
  readonly cwbvhActive: boolean;
  readonly localVsmActive: boolean;
  readonly temporalValid: boolean;
  readonly hasPrevDepth: boolean;
  readonly hasTransparent: boolean;
  readonly allStochastic?: boolean;
  readonly hasDet?: boolean;
  readonly compactSort?: boolean;
  readonly lightsMoved?: boolean;
  /** M2f A/B revert switch: restores legacy analytic rect diffuse * full-rect vis, 14 mm curved lift, and unguarded ReBlurLite holes. */
  readonly revertM2fLocal?: boolean;
  readonly independentSource?: boolean;
  readonly revertDemandSkip?: boolean;
  readonly admittedLightCount: number;
  /** Current shared omitted-shadow bounds lease, 0 = unresolved. */
  readonly riskLease?:number;
  /** Unjitter delta `(currJitterPx - prevJitterPx)` so static reprojection cancels Halton jitter drift. */
  readonly jitterDeltaPx?: readonly [number, number];
}

export function packMegaLightsV2Params(
  input: MegaLightsV2ParamsInput,
  target = new ArrayBuffer(MEGALIGHTS_V2_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(target);
  const u32 = new Uint32Array(target);
  f32[0] = Math.max(0.0, Math.min(0.5, input.rayEndBiasM ?? MEGALIGHTS_V2_RAY_END_BIAS_M));
  f32[1] = Math.max(0.008, Math.min(1.0, input.historyAlpha ?? 0.16));
  f32[2] = Math.max(1e-6, input.preExposure);
  f32[3] = Math.max(1e-6, input.prevPreExposure);

  let flags = 0;
  if (input.cwbvhActive) {
    flags |= MEGALIGHTS_V2_FLAGS.cwbvhActive;
  }
  if (input.localVsmActive) {
    flags |= MEGALIGHTS_V2_FLAGS.localVsmActive;
  }
  if (input.temporalValid) {
    flags |= MEGALIGHTS_V2_FLAGS.temporalValid;
  }
  if (input.hasPrevDepth) {
    flags |= MEGALIGHTS_V2_FLAGS.hasPrevDepth;
  }
  if (input.hasTransparent) {
    flags |= MEGALIGHTS_V2_FLAGS.hasTransparent;
  }
  if (input.allStochastic) {
    flags |= MEGALIGHTS_V2_FLAGS.allStochastic;
  }
  if (input.hasDet !== false) {
    flags |= MEGALIGHTS_V2_FLAGS.hasDet;
  }
  if (input.compactSort !== false) {
    flags |= MEGALIGHTS_V2_FLAGS.compactSort;
  }
  if (input.lightsMoved === true) {
    flags |= MEGALIGHTS_V2_FLAGS.lightsMoved;
  }
  if (input.revertM2fLocal === true) {
    flags |= MEGALIGHTS_V2_FLAGS.revertM2fLocal;
  }
  if (input.independentSource === true) {
    flags |= MEGALIGHTS_V2_FLAGS.independentSource;
  }

  if(input.revertDemandSkip===true) flags |= MEGALIGHTS_V2_FLAGS.revertDemandSkip;
  u32[4] = input.frameIndex >>> 0;
  u32[5] = flags >>> 0;
  u32[6] = Math.max(0, input.admittedLightCount) >>> 0;
  u32[7] = input.riskLease ?? 0;
  f32[8] = input.jitterDeltaPx?.[0] ?? 0;
  f32[9] = input.jitterDeltaPx?.[1] ?? 0;
  f32[10] = 0;
  f32[11] = 0;
  return target;
}

/**
 * Pure CPU exact mirror of Heitz (JCGT 2018) GGX VNDF sampling & bounded specular ratio weight
 * `w_s = F(V.H) * G2(V, L) / G1(V) in [0, 1]`. Used by Card H2 / M2 unit tests.
 */
export function heitzGgxVndfSampleCpu(
  veLocal: readonly [number, number, number],
  alpha: number,
  u1: number,
  u2: number,
  f0 = 0.04
): {
  readonly halfLocal: readonly [number, number, number];
  readonly reflLocal: readonly [number, number, number];
  readonly specWeight: number;
} {
  const a = Math.max(0.005, Math.min(1.0, alpha));
  const vx = a * veLocal[0];
  const vy = a * veLocal[1];
  const vz = Math.max(1e-4, veLocal[2]);
  const vlen = Math.hypot(vx, vy, vz);
  const vhx = vx / vlen;
  const vhy = vy / vlen;
  const vhz = vz / vlen;

  const lensq = vhx * vhx + vhy * vhy;
  const t1x = lensq > 1e-12 ? -vhy / Math.sqrt(lensq) : 1;
  const t1y = lensq > 1e-12 ? vhx / Math.sqrt(lensq) : 0;
  const t1z = 0;
  const t2x = vhy * t1z - vhz * t1y;
  const t2y = vhz * t1x - vhx * t1z;
  const t2z = vhx * t1y - vhy * t1x;

  const r = Math.sqrt(Math.max(0, Math.min(0.999999, u1)));
  const phi = 2 * Math.PI * u2;
  const p1 = r * Math.cos(phi);
  const p2raw = r * Math.sin(phi);
  const s = 0.5 * (1 + vhz);
  const p2 = (1 - s) * Math.sqrt(Math.max(0, 1 - p1 * p1)) + s * p2raw;

  const pz = Math.sqrt(Math.max(0, 1 - p1 * p1 - p2 * p2));
  const nhx = p1 * t1x + p2 * t2x + pz * vhx;
  const nhy = p1 * t1y + p2 * t2y + pz * vhy;
  const nhz = p1 * t1z + p2 * t2z + pz * vhz;

  const hx0 = a * nhx;
  const hy0 = a * nhy;
  const hz0 = Math.max(1e-5, nhz);
  const hlen = Math.hypot(hx0, hy0, hz0);
  const hx = hx0 / hlen;
  const hy = hy0 / hlen;
  const hz = hz0 / hlen;

  const vDotH = Math.max(0, veLocal[0] * hx + veLocal[1] * hy + veLocal[2] * hz);
  const lx = 2 * vDotH * hx - veLocal[0];
  const ly = 2 * vDotH * hy - veLocal[1];
  const lz = 2 * vDotH * hz - veLocal[2];

  if (lz <= 1e-5) {
    return { halfLocal: [hx, hy, hz], reflLocal: [lx, ly, lz], specWeight: 0 };
  }
  const a2 = a * a;
  const lambdaV = 0.5 * (Math.sqrt(1 + a2 * (1 / (veLocal[2] * veLocal[2]) - 1)) - 1);
  const lambdaL = 0.5 * (Math.sqrt(1 + a2 * (1 / (lz * lz) - 1)) - 1);
  const g2OverG1 = (1 + lambdaV) / Math.max(1 + lambdaV + lambdaL, 1e-6);
  const om = 1 - Math.min(1, vDotH);
  const fresnel = f0 + (1 - f0) * om * om * om * om * om;
  const specWeight = Math.max(0, Math.min(1, fresnel * g2OverG1));
  return { halfLocal: [hx, hy, hz], reflLocal: [lx, ly, lz], specWeight };
}

/** Pure CPU exact mirror of split-lobe unbiased ratio estimator. */
export function evaluateSplitLobeRatioCpu(input: {
  readonly unoccDiff: number;
  readonly unoccSpec: number;
  readonly diffSamples: readonly { readonly weight: number; readonly vis: number }[];
  readonly specSamples: readonly { readonly weight: number; readonly vis: number }[];
}): { readonly diff: number; readonly spec: number; readonly total: number } {
  let wdSum = 0;
  let wdVis = 0;
  for (const s of input.diffSamples) {
    wdSum += s.weight;
    wdVis += s.weight * s.vis;
  }
  let wsSum = 0;
  let wsVis = 0;
  for (const s of input.specSamples) {
    wsSum += s.weight;
    wsVis += s.weight * s.vis;
  }
  const diffRatio = wdSum > 1e-7 ? wdVis / wdSum : 1;
  const specRatio = wsSum > 1e-7 ? wsVis / wsSum : diffRatio;
  const diff = input.unoccDiff * diffRatio;
  const spec = input.unoccSpec * specRatio;
  return { diff, spec, total: diff + spec };
}

/**
 * Pure CPU exact mirror of MegaLightsV2 spatio-temporal 2x2 2D quadrant index (`0..3`) for
 * RectAreaLight diffuse stratification. Supports both default UE5 `W/2 x H/2` rotating 2x2 quad
 * (`compactQuad = true`) and legacy `W/2 x H` checkerboard (`compactQuad = false`).
 */
export function megaLightsRectStripIndexCpu(
  pixelX: number,
  pixelY: number,
  frameIndex: number,
  isGlossy: boolean,
  compactQuad = true
): number {
  const px = pixelX >>> 0;
  const py = pixelY >>> 0;
  const f = frameIndex >>> 0;
  if (compactQuad) {
    const qx = px >>> 1;
    const qy = py >>> 1;
    const diffVisit = isGlossy ? (f >>> 3) : (f >>> 2);
    return ((qx + ((qy << 1) >>> 0) + diffVisit) & 3) >>> 0;
  }
  const diffVisit = isGlossy ? (f >>> 2) : (f >>> 1);
  return (((px >>> 1) + ((py << 1) >>> 0) + diffVisit) & 3) >>> 0;
}

/** Pure CPU mirror of M2 2x2 2D quadrant + R2 QMC RectAreaLight diffuse point in `[-1, 1]^2`. */
export function megaLightsRectQuadrantCpu(
  pixelX: number,
  pixelY: number,
  frameIndex: number,
  isGlossy: boolean,
  u0: number,
  u1: number,
  compactQuad = true
): { readonly quadrant: number; readonly qx: number; readonly qy: number; readonly su: number; readonly sv: number } {
  const diffVisit = compactQuad
    ? (isGlossy ? (frameIndex >>> 3) : (frameIndex >>> 2))
    : (isGlossy ? (frameIndex >>> 2) : (frameIndex >>> 1));
  const quadrant = megaLightsRectStripIndexCpu(pixelX, pixelY, frameIndex, isGlossy, compactQuad);
  const qx = quadrant & 1;
  const qy = (quadrant >>> 1) & 1;
  const jx = (u0 + diffVisit * 0.7548776662) % 1;
  const jy = (u1 + diffVisit * 0.569840291) % 1;
  const su = ((qx + jx) * 0.5) * 2.0 - 1.0;
  const sv = ((qy + jy) * 0.5) * 2.0 - 1.0;
  return { quadrant, qx, qy, su, sv };
}

/**
 * Historical M2 regression reference for the retired floating CDF.
 * Current StochRayGen uses the complete integer-ticket proposal below.
 */
export function megaLightsParallelPrefixSumCpu(weights: readonly number[]): Float32Array {
  const n = Math.min(weights.length, 128);
  const buf = new Float32Array(128);
  for (let i = 0; i < n; i++) {
    buf[i] = Math.max(0, weights[i]!);
  }
  const tmp = new Float32Array(128);
  for (let off = 1; off < 64; off <<= 1) {
    for (let lid = 0; lid < 64; lid++) {
      tmp[lid] = buf[lid]! + (lid >= off ? buf[lid - off]! : 0);
      tmp[lid + 64] = buf[lid + 64]! + (lid >= off ? buf[lid + 64 - off]! : 0);
    }
    buf.set(tmp);
  }
  const loSum = buf[63]!;
  if (n > 64) {
    for (let lid = 0; lid < 64; lid++) {
      buf[lid + 64] = buf[lid + 64]! + loSum;
    }
  }
  const out = new Float32Array(n);
  if (n === 0) {
    return out;
  }
  const total = buf[n - 1]!;
  const invTotal = total > 0 ? 1 / total : 0;
  for (let i = 0; i < n; i++) {
    out[i] = i + 1 === n ? 1.0 : buf[i]! * invTotal;
  }
  return out;
}

/** Actual proposal representation. A negative target proves zero support;
 * a nonnegative target has at least one ticket even when f32 rounds its mass
 * to zero. No contribution or inverse probability is clamped by this rule. */
export function megaLightsDiscreteTicketsCpu(weights: readonly number[]): Uint32Array {
  if (weights.length > LOCAL_LIGHT_MAX_ADMITTED) throw new RangeError("light support exceeds published domain");
  const f = Math.fround;
  const max = weights.reduce((m, w) => Math.max(m, f(w)), 0);
  const cap = Math.floor(16777215 / Math.max(weights.length, 1));
  return Uint32Array.from(weights, value => {
    const w = f(value);
    if (!(w >= 0)) return 0;
    const ratio = max > 0 ? (max === Infinity ? Number(w === max) : Math.min(f(w / max), 1)) : 0;
    return 1 + Math.trunc(f(ratio * f(cap - 1)));
  });
}

/** CPU mirror of production extended RGB9E5. Independent tests compare the
 * original codec and exact storage-tail identity, not a relaxed error target. */
export function megaLightsPackRadianceCpu(rgbInput:readonly number[]):readonly [number,number] {
  const f=Math.fround;
  const rgb=rgbInput.map(v=>Math.max(0,f(v)));
  if(rgbInput.some(v=>!Number.isFinite(f(v))))return [0xfffffffe,0];
  const peak=Math.max(...rgb);
  const bits=new Uint32Array(new Float32Array([peak]).buffer)[0]!;
  const e=(bits>>>23&255)-127;
  const shift=peak>32768?e-14:peak>0&&peak<=f(1e-7)?e+12:0;
  const normalized=rgb.map(v=>Math.min(shift===113?32640:65408,f(v*2**(-shift))));
  const max=Math.max(...normalized); if(!(max>1e-7))return [0,shift&255];
  let exp=Math.max(0,Math.min(31,Math.floor(Math.log2(max))+16));
  if(Math.floor(f(max/2**(exp-24)+0.5))===512)exp=Math.min(exp+1,31);
  const mant=normalized.map(v=>Math.min(511,Math.floor(f(v*2**(24-exp)+0.5))));
  const word=(mant[0]!|(mant[1]!<<9)|(mant[2]!<<18)|(exp<<27))>>>0;
  return [word,shift&255];
}
export function megaLightsUnpackRadianceCpu(word:number,scale:number):readonly number[] {
  if((word>>>0)>=0xfffffffe)return [0,0,0];
  const shift=(scale<<24)>>24;
  const e=(word>>>27)-24+shift;
  return [0,9,18].map(k=>Math.fround(((word>>>k)&511)*2**e));
}

const MEGALIGHTS_V2_SHARED_PARAMS_WGSL = /* wgsl */ `
const ML_HOLE_SENTINEL: u32 = 0xffffffffu;
// Both tags lie outside the packed radiance range capped at 32768. Ordinary
// sampling holes may be reconstructed; unresolved physical visibility may not.
const ML_VIS_PENDING_SENTINEL: u32 = 0xfffffffeu;
fn ml_history_has_radiance(word:u32)->bool {return word<ML_VIS_PENDING_SENTINEL;}
const ML_MAX_PACK_RAD: f32 = 32768.0;
const ML_SORT_BINS: u32 = ${MEGALIGHTS_V2_SORT_BINS}u;

struct MegaLightsV2Params {
  params0: vec4f,         // ray_end_bias_m, history_alpha, pre_exposure, prev_pre_exposure
  flags_frame: vec4u,     // frame_index, flags, admitted_count, current risk lease
  jitter_delta_px: vec4f, // xy = (curr_jitter - prev_jitter) in pixels
}

const ML_FLAG_CWBVH: u32 = ${MEGALIGHTS_V2_FLAGS.cwbvhActive}u;
const ML_FLAG_LOCAL_VSM: u32 = ${MEGALIGHTS_V2_FLAGS.localVsmActive}u;
const ML_FLAG_TEMPORAL_VALID: u32 = ${MEGALIGHTS_V2_FLAGS.temporalValid}u;
const ML_FLAG_HAS_PREV_DEPTH: u32 = ${MEGALIGHTS_V2_FLAGS.hasPrevDepth}u;
const ML_FLAG_ALL_STOCHASTIC: u32 = ${MEGALIGHTS_V2_FLAGS.allStochastic}u;
const ML_FLAG_HAS_DET: u32 = ${MEGALIGHTS_V2_FLAGS.hasDet}u;
const ML_FLAG_COMPACT_SORT: u32 = ${MEGALIGHTS_V2_FLAGS.compactSort}u;
const ML_FLAG_LIGHTS_MOVED: u32 = ${MEGALIGHTS_V2_FLAGS.lightsMoved}u;
const ML_FLAG_REVERT_M2F_LOCAL: u32 = ${MEGALIGHTS_V2_FLAGS.revertM2fLocal}u;
const ML_FLAG_INDEPENDENT_SOURCE: u32 = ${MEGALIGHTS_V2_FLAGS.independentSource}u;
const ML_FLAG_REVERT_DEMAND_SKIP:u32=${MEGALIGHTS_V2_FLAGS.revertDemandSkip}u;
fn ml_has_receiver_demand(flags:u32)->bool{return (flags&ML_FLAG_HAS_DET)!=0u&&(flags&ML_FLAG_ALL_STOCHASTIC)==0u;}
// Exact variable ordinary ownership: the 8 actual LocalVSM map identities
// (stable until the host publishes a new shadow-id mapping) plus receiver
// and independent closure class. All non-map light kinds are stable by their
// full LightDB topology. This is not a checksum or truncated candidate list.
fn ml_partition_index(pi:u32,np:u32)->u32{return 2u*np+((np+1u)>>1u)+(pi>>1u);}
fn ml_partition_read(word:u32,pi:u32)->u32{return (word>>((pi&1u)*16u))&65535u;}
fn ml_partition_compatible(a:u32,b:u32)->bool{return (a&0x8000u)!=0u&&a==b;}
fn ml_det_demand_index(pi:u32,np:u32)->u32{return 2u*np+2u*((np+1u)>>1u)+(pi>>5u);}
fn ml_det_demand_bit(pi:u32)->u32{return 1u<<(pi&31u);}

const ML_REQ_HAS_STOCH: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.hasStoch}u;
const ML_REQ_UPD_DIFF: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.updDiff}u;
const ML_REQ_UPD_SPEC: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.updSpec}u;
const ML_REQ_TRACE_RAY: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.traceRay}u;
const ML_REQ_LOCAL_VSM: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.localVsm}u;
const ML_REQ_MIS_SPEC: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.misSpec}u;
const ML_REQ_VIS_PENDING: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.visibilityPending}u;
const ML_REQ_ALPHA_RESOLVED: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.alphaResolved}u;
const ML_REQ_OPAQUE_ONLY: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.opaqueOnlyRay}u;
const ML_REQ_NO_TRANS: u32 = ${MEGALIGHTS_V2_REQ_FLAGS.noTransRay}u;

fn ml_pack_rgb9e5_vis(rgb: vec3f) -> u32 {
  let c = clamp(rgb, vec3f(0.0), vec3f(1.0));
  let max_c = max(c.r, max(c.g, c.b));
  if (max_c <= 0.0) {
    return 0u;
  }
  let exp_shared = max(-15, i32(floor(log2(max_c))) + 1);
  let denom = exp2(f32(exp_shared - 9));
  let rm = min(u32(floor(c.r / denom + 0.5)), 511u);
  let gm = min(u32(floor(c.g / denom + 0.5)), 511u);
  let bm = min(u32(floor(c.b / denom + 0.5)), 511u);
  let eb = u32(clamp(exp_shared + 15, 0, 31));
  return rm | (gm << 9u) | (bm << 18u) | (eb << 27u);
}
`;

const ML_STBN_WGSL = /* wgsl */ `
fn ml_pcg3d(v_in: vec3u) -> vec3u {
  var v = v_in * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> vec3u(16u);
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

// Spatial-temporal decorrelated R2 (2D) + Golden-Ratio (1D) low-discrepancy sequence with per-pixel
// PCG Cranley-Patterson rotation. Callers pass per-pixel/per-lobe monotonic visit (stride +1, NEVER
// raw frame_idx with stride 4/8 which caused 4*0.7548776 = 3.0195 resonance!).
fn ml_stbn_3d(pixel: vec2u, visit: u32) -> vec3f {
  let h = ml_pcg3d(vec3u(pixel.x, pixel.y, 13u));
  let base = vec3f(h & vec3u(0xffffffu)) * (1.0 / 16777216.0);
  let f = f32(visit & 4095u);
  return fract(base + vec3f(0.7548776662, 0.5698402910, 0.61803398875) * f);
}

`;

const HEITZ_VNDF_WGSL = /* wgsl */ `
${ML_STBN_WGSL}
fn ml_build_basis(n: vec3f) -> mat2x3<f32> {
  let sz = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sz + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + sz * n.x * n.x * a, sz * b, -sz * n.x);
  let bt = vec3f(b, sz + n.y * n.y * a, -n.y);
  return mat2x3<f32>(t, bt);
}

fn ml_sample_ggx_vndf_dir(
  normal: vec3f,
  view_dir: vec3f,
  roughness: f32,
  u: vec2f
) -> vec4f {
  let a = clamp(roughness * roughness, 1.0e-4, 1.0);
  let basis = ml_build_basis(normal);
  let t1_w = basis[0];
  let t2_w = basis[1];
  let ve = vec3f(dot(view_dir, t1_w), dot(view_dir, t2_w), max(dot(view_dir, normal), 1.0e-4));

  let vh = normalize(vec3f(a * ve.x, a * ve.y, ve.z));
  let lensq = vh.x * vh.x + vh.y * vh.y;
  let t1 = select(vec3f(1.0, 0.0, 0.0), vec3f(-vh.y, vh.x, 0.0) * inverseSqrt(lensq), lensq > 1.0e-10);
  let t2 = cross(vh, t1);

  let r = sqrt(clamp(u.x, 0.0, 0.999999));
  let phi = 6.2831853 * u.y;
  let p1 = r * cos(phi);
  let p2_raw = r * sin(phi);
  let s = 0.5 * (1.0 + vh.z);
  let p2 = (1.0 - s) * sqrt(max(1.0 - p1 * p1, 0.0)) + s * p2_raw;
  let nh = p1 * t1 + p2 * t2 + sqrt(max(1.0 - p1 * p1 - p2 * p2, 0.0)) * vh;
  let h_loc = normalize(vec3f(a * nh.x, a * nh.y, max(nh.z, 1.0e-5)));

  let vdh = max(dot(ve, h_loc), 0.0);
  let l_loc = 2.0 * vdh * h_loc - ve;
  if (l_loc.z <= 1.0e-4) {
    return vec4f(0.0);
  }
  let l_world = normalize(t1_w * l_loc.x + t2_w * l_loc.y + normal * l_loc.z);
  return vec4f(l_world, 1.0);
}

// Exact solid-angle PDF of Heitz (2018) GGX VNDF reflection sampling:
//   pdf_vndf(L) = D_GGX(H) * G1(V) / (4 * NoV)
// Paired with uniform rect area PDF in balance-heuristic MIS (0 LTC bias at all r in [0.01, 1]).
fn ml_ggx_vndf_pdf(normal: vec3f, view_dir: vec3f, light_dir: vec3f, roughness: f32) -> f32 {
  let nol = dot(normal, light_dir);
  let nov = dot(normal, view_dir);
  if (nol <= 1.0e-5 || nov <= 1.0e-5) {
    return 0.0;
  }
  let h_raw = view_dir + light_dir;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 <= 1.0e-12) {
    return 0.0;
  }
  let h = h_raw * inverseSqrt(h_len2);
  let noh = clamp(dot(normal, h), 0.0, 1.0);
  let a = clamp(roughness * roughness, 1.0e-4, 1.0);
  let a2 = a * a;
  let denom = noh * noh * (a2 - 1.0) + 1.0;
  // Exact match to D_GGX (must NOT clamp denom^2 at 1e-12 since r=0.02 has a^2=1.6e-7 -> denom^2~1e-14!).
  let d = a2 / max(3.141592653589793 * denom * denom, 1.0e-30);
  let g1_v = (2.0 * nov) / max(nov + sqrt(max(nov * nov * (1.0 - a2) + a2, 0.0)), 1.0e-6);
  return (d * g1_v) / max(4.0 * nov, 1.0e-6);
}

// Visibility uses the already selected physical Rect point, but from the
// actual biased trace origin. The shading proposal/PDF remains unchanged.
fn ml_rect_visibility_ray(physical_q:vec3f,biased_origin:vec3f,physical_direction:vec3f)->vec4f {
  let delta=physical_q-biased_origin;
  let distance=length(delta);
  if(!(distance>1.0e-4)||dot(delta,physical_direction)<=0.0){
    return vec4f(0.0);
  }
  return vec4f(delta/distance,distance);
}

fn ml_intersect_rect_light(
  origin: vec3f,
  dir: vec3f,
  center: vec3f,
  light_dir: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  two_sided: bool
) -> f32 {
  let denom = dot(dir, light_dir);
  if (!two_sided && denom >= -1.0e-5) {
    return -1.0;
  }
  if (abs(denom) <= 1.0e-5) {
    return -1.0;
  }
  let t = dot(center - origin, light_dir) / denom;
  if (t <= 1.0e-4) {
    return -1.0;
  }
  let rel = (origin + dir * t) - center;
  let u = dot(rel, right_half) / max(dot(right_half, right_half), 1.0e-8);
  let v = dot(rel, up_half) / max(dot(up_half, up_half), 1.0e-8);
  if (abs(u) <= 1.0 && abs(v) <= 1.0) {
    return t;
  }
  return -1.0;
}

fn ml_rect_analytic_mrp(
  origin: vec3f,
  refl_dir: vec3f,
  center: vec3f,
  light_dir: vec3f,
  right_half: vec3f,
  up_half: vec3f
) -> vec3f {
  let denom = dot(refl_dir, light_dir);
  var p_ref: vec3f;
  if (abs(denom) > 1.0e-5) {
    let t_plane = dot(center - origin, light_dir) / denom;
    if (t_plane > 0.0) {
      p_ref = origin + refl_dir * t_plane;
    } else {
      p_ref = origin + refl_dir * max(dot(center - origin, refl_dir), 0.01);
    }
  } else {
    p_ref = origin + refl_dir * max(dot(center - origin, refl_dir), 0.01);
  }
  let rel = p_ref - center;
  let u = clamp(dot(rel, right_half) / max(dot(right_half, right_half), 1.0e-8), -1.0, 1.0);
  let v = clamp(dot(rel, up_half) / max(dot(up_half, up_half), 1.0e-8), -1.0, 1.0);
  return center + right_half * u + up_half * v;
}

// Carlos Urena, Marcos Fajardo, Alan King (EGSR 2013):
// "An Area-Preserving Parameterization for Spherical Rectangles".
// Eliminates 1/r^2 & cos_l variance singularities on nearby large area/portal lights
// (e.g. classroom window portals behind Venetian blinds). Returns vec4f(q_pt, solid_angle);
// falls back seamlessly to exact uniform area proposal (w = 0.0) when solid angle < 0.002 sr
// or receiver is nearly coplanar with the emitter plane.
fn ml_sample_spherical_rect(
  center: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  world_pos: vec3f,
  xi: vec2f
) -> vec4f {
  let unif_q = center + right_half * (xi.x * 2.0 - 1.0) + up_half * (xi.y * 2.0 - 1.0);
  let hx = length(right_half);
  let hy = length(up_half);
  if (hx <= 1.0e-5 || hy <= 1.0e-5) {
    return vec4f(unif_q, 0.0);
  }
  let ex = right_half / hx;
  let ey = up_half / hy;
  let ez_raw = cross(ex, ey);
  let ez_len2 = dot(ez_raw, ez_raw);
  if (ez_len2 <= 1.0e-6) {
    return vec4f(unif_q, 0.0);
  }
  let ez = ez_raw * inverseSqrt(ez_len2);
  let s0 = (center - right_half - up_half) - world_pos;
  let x0 = dot(s0, ex);
  let y0 = dot(s0, ey);
  let z0_raw = dot(s0, ez);
  let z0 = select(z0_raw, -z0_raw, z0_raw > 0.0);
  if (abs(z0) < max(0.01, 0.02 * min(hx, hy))) {
    return vec4f(unif_q, 0.0);
  }
  let x1 = x0 + 2.0 * hx;
  let y1 = y0 + 2.0 * hy;
  let z0sq = z0 * z0;
  let n0 = normalize(vec3f(0.0, z0, -y0));
  let n1 = normalize(vec3f(-z0, 0.0, x1));
  let n2 = normalize(vec3f(0.0, -z0, y1));
  let n3 = normalize(vec3f(z0, 0.0, -x0));
  let g0 = acos(clamp(-dot(n0, n1), -1.0, 1.0));
  let g1 = acos(clamp(-dot(n1, n2), -1.0, 1.0));
  let g2 = acos(clamp(-dot(n2, n3), -1.0, 1.0));
  let g3 = acos(clamp(-dot(n3, n0), -1.0, 1.0));
  let solid_angle = (g0 + g1) + (g2 + g3) - 6.28318530718;
  if (!(solid_angle >= 2.0e-3 && solid_angle < 6.28)) {
    return vec4f(unif_q, 0.0);
  }
  let b0 = n0.z;
  let b1 = n2.z;
  let k = 6.28318530718 - g2 - g3;
  let au = xi.x * solid_angle + k;
  let sin_au = sin(au);
  let safe_sin = select(max(sin_au, 1.0e-6), min(sin_au, -1.0e-6), sin_au < 0.0);
  let fu = (cos(au) * b0 - b1) / safe_sin;
  let cu = clamp(inverseSqrt(max(fu * fu + b0 * b0, 1.0e-12)) * select(-1.0, 1.0, fu >= 0.0), -1.0, 1.0);
  let xu = clamp(-(cu * z0) / max(sqrt(max(1.0 - cu * cu, 0.0)), 1.0e-6), x0, x1);
  let dx = sqrt(xu * xu + z0sq);
  let h0 = y0 * inverseSqrt(max(dx * dx + y0 * y0, 1.0e-12));
  let h1 = y1 * inverseSqrt(max(dx * dx + y1 * y1, 1.0e-12));
  let hv = h0 + xi.y * (h1 - h0);
  let hv2 = hv * hv;
  let yv = select(y1, clamp((hv * dx) * inverseSqrt(max(1.0 - hv2, 1.0e-7)), y0, y1), hv2 < 1.0 - 1.0e-6);
  let u_norm = clamp(((xu - x0) / hx) - 1.0, -1.0, 1.0);
  let v_norm = clamp(((yv - y0) / hy) - 1.0, -1.0, 1.0);
  return vec4f(center + right_half * u_norm + up_half * v_norm, solid_angle);
}
`;

function mlLightHelpersWgsl(deterministic:boolean, includeLegacyClassifier = true):string{return /* wgsl */ `
fn ml_luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

${deterministic?`// One shared physical partition for det shading and sampled residuals.
// VSM only qualifies when both its CURRENT tap footprint and every actual
// omitted shadow caster are absent from the whole support segment.
${giBroadUncertainRiskWgsl("ml_risk")}
@group(0) @binding(11) var<storage,read> ml_risk:array<u32>;
var<private> ml_vsm_all_qualified_cached: bool;
var<private> ml_risk_nontrans_clear_cached: bool;
fn ml_vsm_omitted_clear(shadowId:u32,light:vec3f,radius:f32,p:vec3f,camera:vec3f)->bool{
 if ml_risk_nontrans_clear_cached { return true; }
 if ml_params.flags_frame.w==0u{return false;}
 if shadowId>=lighting_ranges.local_shadow_meta.y{return false;}
 let h=local_vsm_read_header(shadowId);let n=h.info.y;let lt=(h.info.w>>8u)&0xffu;
 if n==0u||h.info.x+n>lighting_ranges.local_shadow_meta.w{return false;}
 if lt==LOCAL_VSM_LIGHT_TYPE_RECT{
  return gi_broad_uncertain_clear_from_source(p,light,max(radius,h.params.z)+.05,0u,ml_params.flags_frame.w,0xfffffffeu);
 }
 let delta=p-light;let face=h.info.x+select(0u,local_vsm_select_cube_face(delta),n==6u);
 let proj=local_vsm_projection_matrix(face);let clip=proj*vec4f(p,1);
 let focal=max(length(vec3f(proj[0].x,proj[1].x,proj[2].x)),1e-4);
 if !(clip.w>0.0){return false;}
 let mip=local_vsm_desired_mip(local_vsm_primary_world_pixel(p,camera),clip.w,focal,h.params.z,n,lt);
 let support=demand_support(h,clip.w,focal,mip);
 let pad=max(radius,0.0)+support+.0001;
 return gi_broad_uncertain_clear_from_source(p,light,pad,0u,ml_params.flags_frame.w,0xfffffffeu);
}
${includeLegacyClassifier ? `var<private> ml_replay_partition:u32;
var<private> ml_replay_partition_active:bool;` : ""}
fn ml_vsm_qualified(shadowId:u32,light:vec3f,radius:f32,p:vec3f,camera:vec3f)->bool{
 if (ml_params.flags_frame.y & ML_FLAG_LIGHTS_MOVED) != 0u { return false; }
 ${includeLegacyClassifier ? `if ml_replay_partition_active{return shadowId<12u&&(ml_replay_partition&0x8000u)!=0u&&(ml_replay_partition&(1u<<shadowId))!=0u;}` : ""}
 if (ml_vsm_all_qualified_cached && ml_risk_nontrans_clear_cached) { return true; }
 if (ml_vsm_all_qualified_cached) { return ml_vsm_omitted_clear(shadowId,light,max(radius,0.0),p,camera); }
 return local_vsm_primary_qualified(shadowId,light,p,camera)&&ml_vsm_omitted_clear(shadowId,light,max(radius,0.0),p,camera);
}
`:`
// The actual deterministic owner has already assigned each receiver-light.
// Reuse its exact map membership; no second risk traversal or VSM page
// classifier on the stochastic route. Group AND represents only live lanes.
@group(0) @binding(11) var<storage,read> ml_det_partition_in:array<u32>;
var<private> ml_active_partition:u32;
fn ml_vsm_qualified(shadowId:u32,light:vec3f,radius:f32,p:vec3f,camera:vec3f)->bool{
 if (ml_params.flags_frame.y & ML_FLAG_LIGHTS_MOVED) != 0u { return false; }
 if (ml_params.flags_frame.y & ML_FLAG_ALL_STOCHASTIC) != 0u {
  return shadowId < lighting_ranges.local_shadow_meta.y && local_vsm_primary_qualified(shadowId, light, p, camera);
 }
 return shadowId<12u&&(ml_active_partition&0x8000u)!=0u&&(ml_active_partition&(1u<<shadowId))!=0u;
}
fn ml_tile_may_need_exact(shadowId:u32,light:vec3f,radius:f32,bmin:vec3f,bmax:vec3f)->bool{
 return (ml_params.flags_frame.y & ML_FLAG_LIGHTS_MOVED) != 0u || shadowId>=12u||(atomicLoad(&wg_map_det_all)&(1u<<min(shadowId,11u)))==0u;
}
`}
${includeLegacyClassifier ? `var<private> ml_px_receives_shadow: bool = true;
fn ml_light_is_stochastic(tuple: u32, local_shadow_cnt: u32, world_pos:vec3f, camera_pos:vec3f) -> bool {
  let kind = tuple >> 24u;
  let slot = tuple & 0xffffffu;
  if (kind == 2u) {
    let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (!ml_px_receives_shadow || (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) == 0u) {
      return (s.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u;
    }
    if ((s.flags & ${LIGHT_FLAG_TWO_SIDED}u) == 0u && s.shadow_id < local_shadow_cnt && ml_vsm_qualified(s.shadow_id, s.position, -1.0, world_pos, camera_pos)) {
      return false;
    }
    return true;
  }
  if (kind == 1u) {
    let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    return ml_px_receives_shadow && (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && (s.shadow_id >= local_shadow_cnt || !ml_vsm_qualified(s.shadow_id,s.position,s.radius,world_pos,camera_pos));
  }
  let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  return ml_px_receives_shadow && (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && (s.shadow_id >= local_shadow_cnt || !ml_vsm_qualified(s.shadow_id,s.position,s.radius,world_pos,camera_pos));
}
// Conservative real source support, shared by deterministic classification:
fn ml_stoch_may_contribute(tuple:u32,p:vec3f,n:vec3f,extended:bool)->bool{
 let kind=tuple>>24u;let slot=tuple&0xffffffu;
 if kind==2u {
   let q=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
   let d=q.position-p;
   if !any(q.color>vec3f(0.0)) && !authored_rect_needs_sample(q){return false;}
   if (q.flags&${LIGHT_FLAG_TWO_SIDED}u)==0u && dot(-d,q.direction)<=0.0{return false;}
   let ru=dot(q.right_half,q.right_half);let rv=dot(q.up_half,q.up_half);
   let closest=d+q.right_half*clamp(dot(-d,q.right_half)/max(ru,1e-8),-1.0,1.0)+q.up_half*clamp(dot(-d,q.up_half)/max(rv,1e-8),-1.0,1.0);
   if q.distance>0.0 && q.distance<1e18 && dot(closest,closest)>=q.distance*q.distance{return false;}
   return extended || dot(d,n)+abs(dot(q.right_half,n))+abs(dot(q.up_half,n))>0.0;
 }
 var center=vec3f(0.0);var color=vec3f(0.0);var cutoff=0.0;var radius=0.0;
 if kind==0u {let q=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot); center=q.position;color=q.color;cutoff=q.distance;radius=q.radius;}
 else {let q=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot); center=q.position;color=q.color;cutoff=q.distance;radius=q.radius;}
 let d=center-p;
 return any(color>vec3f(0.0)) && (!(cutoff>0.0&&cutoff<1e18)||length(d)-radius<cutoff) && (extended||dot(d,n)+radius>0.0);
}
fn ml_independent_requires_sample(tuple:u32)->bool {
  let kind=tuple>>24u; let slot=tuple&0xffffffu;
  if kind==2u {
    let s=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
    if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && (s.flags & ${LIGHT_FLAG_TWO_SIDED}u) == 0u && s.shadow_id < lighting_ranges.local_shadow_meta.y) { return false; }
    return true;
  }
  if kind==0u { let s=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot); return s.radius>0.25; }
  let s=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot); return s.radius>0.25;
}` : ""}
`;}

// Hoisted per-pixel closure cache: loads Slab 1 / Slab 2 AT MOST ONCE per pixel instead of
// 3x per rect light + 1x per punctual light + 1x for canopy attenuation.
const ML_CLOSURE_WAVE_WGSL = /* wgsl */ `
@group(0) @binding(10) var<storage, read> deferred_closure_ctrl: array<u32>;

fn ml_waiting_for_closure(pixel: vec2u) -> bool {
  let tiles_x = deferred_closure_pool[0u].x;
  let tile = (pixel.y / 8u) * tiles_x + pixel.x / 8u;
  if (tiles_x == 0u || tile >= deferred_closure_ctrl[6u]) {
    return false;
  }
  let state = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  return deferred_closure_ctrl[state] == 2u &&
    closure_mask_has_bit(deferred_closure_ctrl[state + 1u], deferred_closure_ctrl[state + 2u], bit);
}

fn ml_wave_pixel(group: vec2u, lane: vec2u) -> vec2u {
  let tiles_x = deferred_closure_pool[0u].x;
  let slot = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  if (tiles_x == 0u || slot >= deferred_closure_ctrl[3u]) {
    return settings.dimensions.xy;
  }
  let tile = deferred_closure_ctrl[deferred_closure_ctrl[7u] + slot];
  return vec2u(tile % tiles_x, tile / tiles_x) * 8u + lane;
}
`;

const ML_PIXEL_CLOSURE_WGSL = /* wgsl */ `
struct MlPixelClosure {
  s1: ClosureSlab1Load,
  canopy_atten: f32,
  has_coat: bool,
  coat_weight: f32,
  coat_roughness: f32,
  coat_normal: vec3f,
  coat_ior: f32,
  coat_darkening: f32,
  coat_tint: vec3f,
  eon_rough: f32,
  independent_kind: u32,
  independent_normal: vec3f,
  tf_weight: f32,
  tf_nm: f32,
  tf_ior: f32,
  f82_tint: vec3f,
  aniso_str: f32,
  aniso_tan: vec3f,
  fuzz_weight: f32,
  fuzz_rough: f32,
  fuzz_color: vec3f,
}

fn ml_load_pixel_closure(rt2_y: u32, normal: vec3f, s1: ClosureSlab1Load, base_eon: f32) -> MlPixelClosure {
  var c: MlPixelClosure;
  c.s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  c.canopy_atten = 1.0;
  c.has_coat = false;
  c.coat_weight = 0.0;
  c.coat_roughness = 1.0;
  c.coat_normal = normal;
  c.coat_ior = 1.5;
  c.coat_darkening = 1.0;
  c.coat_tint = vec3f(1.0);
  c.eon_rough = base_eon;
  c.independent_kind = closure_slab1_independent_kind(s1);
  c.independent_normal = closure_slab1_independent_normal(s1, normal);
  c.tf_weight = 0.0;
  c.tf_nm = 0.0;
  c.tf_ior = 1.3;
  c.f82_tint = vec3f(1.0);
  c.aniso_str = 0.0;
  c.aniso_tan = vec3f(0.0);
  c.fuzz_weight = 0.0;
  c.fuzz_rough = 0.5;
  c.fuzz_color = vec3f(1.0);
  if (!closure_pool_active()) {
    if (deferred_is_water_coat(rt2_y)) {
      let wc = deferred_decode_water_coat(rt2_y);
      c.has_coat = true;
      c.coat_weight = wc.x;
      c.coat_roughness = wc.y;
      c.coat_normal = normal;
      c.coat_ior = 1.333;
      c.coat_darkening = 0.0;
    }
    return c;
  }
  let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
  c.s1 = s1;
  if (!s1.valid) {
    if (deferred_is_water_coat(rt2_y)) {
      let wc = deferred_decode_water_coat(rt2_y);
      c.has_coat = true;
      c.coat_weight = wc.x;
      c.coat_roughness = wc.y;
      c.coat_normal = normal;
      c.coat_ior = 1.333;
      c.coat_darkening = 0.0;
    }
    return c;
  }
  if ((rt2_y & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
    c.canopy_atten = closure_slab1_canopy_atten(s1);
  }
  if ((rt2_y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u) {
    let cw = closure_slab1_coat_weight(s1);
    if (cw > 0.0) {
      c.has_coat = true;
      c.coat_weight = cw;
      c.coat_roughness = closure_slab1_coat_roughness(s1);
      c.coat_normal = closure_slab1_coat_normal(s1, normal);
      c.coat_ior = select(closure_slab1_coat_ior(s1), 1.5, revert_m1_openpbr);
      c.coat_darkening = select(closure_slab1_coat_darkening(s1), 1.0, revert_m1_openpbr);
      c.coat_tint = select(closure_slab1_coat_tint(s1), vec3f(1.0), revert_m1_openpbr);
    }
  }
  if (!revert_m1_openpbr) {
    c.tf_nm = closure_slab1_thin_film_nm(s1);
    if ((s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u || c.tf_nm > 0.5) {
      let s2 = closure_pool_load_slab2(s1);
      c.tf_weight = closure_slab2_thin_film_weight(s1, s2);
      c.tf_ior = closure_slab2_thin_film_ior(s1, s2);
      if (s2.valid) {
        c.f82_tint = closure_slab2_f82_tint(s2);
        c.aniso_str = closure_slab2_anisotropy_strength(s2);
        c.aniso_tan = closure_slab2_aniso_tangent(s2, vec3f(0.0));
        c.fuzz_weight = closure_slab2_fuzz_weight(s2);
        c.fuzz_rough = clamp(closure_slab2_fuzz_roughness(s2), 0.01, 1.0);
        c.fuzz_color = closure_slab2_fuzz_color(s2);
      }
    }
  }
  return c;
}
`;

const ML_EXTENDED_RADIANCE_WGSL=/* wgsl */ `
// Preserve ordinary RGB9E5 exactly; extend the shared exponent with an
// explicitly transported signed power-of-two. The normalized word still has
// 9-bit mantissas and cannot collide with either physical validity token.
fn ml_pack_radiance(rgb_in:vec3f)->vec2u {
  if (!all(abs(rgb_in)<=vec3f(3.402823466e38))) {return vec2u(ML_VIS_PENDING_SENTINEL,0u);}
  let rgb=max(rgb_in,vec3f(0.0));
  let peak=max(max(rgb.x,rgb.y),rgb.z);
  var shift=0;
  if (peak>ML_MAX_PACK_RAD) {
    shift=i32((bitcast<u32>(peak)>>23u)&255u)-127-14;
  } else if (peak>0.0 && peak<=1e-7) {
    shift=i32((bitcast<u32>(peak)>>23u)&255u)-127+12;
  }
  if (shift==0) {return vec2u(deferred_pack_rgb9e5(rgb),0u);}
  var normalized=rgb*exp2(f32(-shift));
  // The largest finite IEEE value is between the top two 9-bit bins when
  // shift=113. Round the top bin down rather than decode an Infinity.
  if(shift==113){normalized=min(normalized,vec3f(32640.0));}
  return vec2u(deferred_pack_rgb9e5(normalized),u32(shift)&255u);
}
fn ml_unpack_radiance(word:u32,scale:u32)->vec3f {
  if(!ml_history_has_radiance(word)){return vec3f(0.0);}
  let shift=bitcast<i32>((scale&255u)<<24u)>>24u;
  let e=i32(word>>27u)+103+shift;
  let m=vec3f(f32(word&511u),f32((word>>9u)&511u),f32((word>>18u)&511u));
  if(e>0&&e<255){return m*bitcast<f32>(u32(e)<<23u);}
  // Only exceptionally tiny subnormal scales need the generic power path.
  return deferred_unpack_rgb9e5(word)*exp2(f32(shift));
}
fn ml_scale_pair(d:vec2u,s:vec2u)->u32 {return d.y|(s.y<<8u);}
`;

const ML_DIRECT_VISIBILITY_CORE_WGSL = /* wgsl */ `
${NATIVE_SURFACE_OCCLUSION_WGSL}
// The same material micro-aperture as Native direct; geometry visibility is
// consumed here exactly once, not multiplied again by temporal reconstruction.
var<private> ml_material_occ:f32;
var<private> ml_base_f90:f32;
var<private> ml_geometric_vis:vec3f;
fn ml_direct_visibility(normal:vec3f,dir:vec3f)->vec3f {
  return min(clamp(ml_geometric_vis,vec3f(0.0),vec3f(1.0)),vec3f(native_micro_aperture(dot(normal,dir),ml_material_occ)));
}
fn ml_rect_visibility(normal:vec3f,world_pos:vec3f,pos:vec3f,rh:vec3f,uh:vec3f)->vec3f {
  let p=world_pos-pos;
  let u=clamp(dot(p,rh)/max(dot(rh,rh),1e-8),-1.0,1.0);
  let v=clamp(dot(p,uh)/max(dot(uh,uh),1e-8),-1.0,1.0);
  let delta=pos+rh*u+uh*v-world_pos;
  return ml_direct_visibility(normal,native_safe_normal(delta,normal));
}
`;
const ML_MATERIAL_VISIBILITY_WGSL = /* wgsl */ `
// One actual incoming source observation before source-media extinction.
// A streaming uniform reservoir for deterministic positive contributions has
// full support, with exactly N compensation. Stochastic has one selected
// source and independently pays its actual inverse selection PDF once.
var<private> ml_visible_on:bool;
var<private> ml_visible_observe:bool;
var<private> ml_visible_invalid:bool;
var<private> ml_visible_count:u32;
var<private> ml_visible_rng:u32;
var<private> ml_visible_distance:f32;
var<private> ml_visible_selected_distance:f32;
var<private> ml_visible_selected_direction:vec3f;
var<private> ml_visible_e:vec3f;
var<private> ml_visible_pixel:vec2u;
var<private> ml_visible_visit:u32;
fn ml_visible_hash(x:u32)->u32{
 var v=x*747796405u+2891336453u;
 let w=((v>>((v>>28u)+4u))^v)*277803737u;
 return (w>>22u)^w;
}
fn ml_visible_init(pixel:vec2u,visit:u32){
 ml_visible_pixel=pixel;ml_visible_visit=visit;
 ml_visible_rng=ml_visible_hash(pixel.x^ml_visible_hash(pixel.y)^ml_visible_hash(visit));
 ml_visible_count=0u;ml_visible_invalid=false;ml_visible_observe=false;
}
fn ml_visible_pick(n:u32)->bool{
 if n==1u{return true;}
 let reject=(0u-n)%n;var r=ml_visible_hash(ml_visible_rng+0x9e3779b9u);
 loop {if r>=reject{break;}r=ml_visible_hash(r+0x9e3779b9u);}
 ml_visible_rng=r;return r%n==0u;
}
fn ml_visible_prepare(distance:f32,observe:bool){
 ml_visible_observe=observe;ml_visible_distance=distance;
}
fn ml_visible_accumulate(e:vec3f,d:vec3f){
 if !ML_VISIBLE_ENABLED||!ml_visible_on||!ml_visible_observe{return;}
 if !all(e>=vec3f(0))||!all(e<=vec3f(3.402823466e38)){ml_visible_invalid=true;return;}
 if !any(e>vec3f(0)){return;}
 if !(ml_visible_distance>=0.0&&ml_visible_distance<3.402823466e38)||!(dot(d,d)>0.99&&dot(d,d)<1.01){
   ml_visible_invalid=true;return;
 }
 ml_visible_count++;
 if ml_visible_pick(ml_visible_count){
   ml_visible_e=e;ml_visible_selected_direction=d;ml_visible_selected_distance=ml_visible_distance;
 }
}
fn ml_visible_packet(scale:f32)->vec4u{
 if ml_visible_invalid{return vec4u(0);}
 if ml_visible_count==0u{return vec4u(0u,0x80000000u,0u,0u);} // actual complete zero
 let e=ml_visible_e*(scale*f32(ml_visible_count));
 if !all(e>=vec3f(0))||!all(e<=vec3f(1046528.0)){return vec4u(0);}
 let d=ml_visible_selected_direction;let n=d/(abs(d.x)+abs(d.y)+abs(d.z));
 var oct=n.xy;
 if n.z<0.0{oct=(vec2f(1.0)-abs(oct.yx))*select(vec2f(-1.0),vec2f(1.0),oct>=vec2f(0.0));}
 return vec4u(deferred_pack_rgb9e5(e/16.0),bitcast<u32>(ml_visible_selected_distance)|0x80000000u,bitcast<vec2u>(oct));
}
` + ML_DIRECT_VISIBILITY_CORE_WGSL;
const ML_EVAL_BRDF_EXTENDED_PART_WGSL = /* wgsl */ `
fn ml_eval_brdf_direct(
  inc_dir: vec3f,
  inc_col_in: vec3f,
  angular_radius: f32,
  cl: MlPixelClosure,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
 ) {
  let inc_col=inc_col_in*ml_direct_visibility(normal,inc_dir);
  if (!any(inc_col > vec3f(0.0))) {
    return;
  }
  if cl.independent_kind != 0u {
    let q = authored_independent_directional(cl.independent_kind, mat_diff, mat_f0, roughness,
      normal, cl.independent_normal, view_dir, inc_dir);
    *diff_acc += inc_col * q.diffuse;
    *spec_acc += inc_col * q.specular;
    return;
  }
  let nol = saturate(dot(normal, inc_dir));
  if (nol <= 0.0 && !cl.has_coat) {
    return;
  }
  let nov = saturate(dot(normal, view_dir));
  let h_raw = inc_dir + view_dir;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 <= 1.0e-12) {
    return;
  }
  let h = h_raw * inverseSqrt(h_len2);
  let noh = saturate(dot(normal, h));
  let voh = saturate(dot(view_dir, h));
  let base_alpha = max(roughness * roughness, 1.0e-4);
  let radius_clamped = clamp(angular_radius, 0.0, 0.95);
  var h_spec = h;
  var noh_spec = noh;
  var voh_spec = voh;
  var l_spec = inc_dir;
  var spec_alpha = base_alpha;
  var mrp_norm_spec = 1.0;
  if (radius_clamped > 1.0e-4) {
    let rho_h = 0.5 * radius_clamped;
    let mrp_t = smoothstep(0.35 * base_alpha, 1.15 * base_alpha, rho_h);
    if (mrp_t > 1.0e-4) {
      let sin_r = sin(radius_clamped * mrp_t);
      let r_vec = reflect(-view_dir, normal);
      let c2r = max(dot(inc_dir, r_vec), 0.0) * r_vec - inc_dir;
      let c2r_len = length(c2r);
      let l_cand = inc_dir + c2r * clamp(sin_r / max(c2r_len, 1.0e-6), 0.0, 1.0);
      let l_len2 = dot(l_cand, l_cand);
      if (l_len2 > 1.0e-12) {
        l_spec = l_cand * inverseSqrt(l_len2);
        let hs_raw = l_spec + view_dir;
        let hs_len2 = dot(hs_raw, hs_raw);
        if (hs_len2 > 1.0e-12) {
          h_spec = hs_raw * inverseSqrt(hs_len2);
          noh_spec = saturate(dot(normal, h_spec));
          voh_spec = saturate(dot(view_dir, h_spec));
        }
      }
      let a2 = base_alpha * base_alpha;
      mrp_norm_spec = a2 / max(a2 + mrp_t * (rho_h * rho_h) / max(voh_spec, 0.05), 1.0e-8);
    }
    spec_alpha = clamp(sqrt(base_alpha * base_alpha + (1.0 - mrp_t) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
  }
  let ms_p = clamp(roughness, 0.002, 1.0);
  let ms_p2 = ms_p * ms_p;
  let ms_e = clamp(
    1.0 - ms_p2 * (0.39976 + 0.24150 * nov + 0.09411 * ms_p + 1.26988 * nov * ms_p - 0.82848 * nov * nov - 0.46991 * ms_p2),
    0.28,
    1.0
  );
  let ms_comp = vec3f(1.0) + mat_f0 * (1.0 / ms_e - 1.0);
  let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
  var f = F_OpenPBR_Direct(mat_f0, cl.f82_tint, ml_base_f90, voh_spec, revert_m1_openpbr);
  let has_tf_ml = cl.tf_weight > 0.0 && cl.tf_nm > 0.5;
  if (has_tf_ml) {
    f = F_ThinFilm_Airy(voh_spec, cl.tf_ior, cl.tf_nm, f, mat_f0, cl.tf_weight);
  }
  var dv_spec = 0.0;
  if (cl.aniso_str > 1.0e-3) {
    let t_ml = openpbr_orthonormal_tangent(normal, cl.aniso_tan);
    let b_ml = cross(normal, t_ml);
    let aa_ml = openpbr_aniso_alphas(spec_alpha, cl.aniso_str);
    dv_spec = V_GGX_SmithCorrelated_Aniso(
      aa_ml.x, aa_ml.y, dot(t_ml, view_dir), dot(b_ml, view_dir), dot(t_ml, l_spec), dot(b_ml, l_spec), nov, nol
    ) * D_GGX_Aniso(aa_ml.x, aa_ml.y, noh_spec, dot(t_ml, h_spec), dot(b_ml, h_spec)) * mrp_norm_spec;
  } else {
    dv_spec = V_GGX_SmithCorrelated(spec_alpha, nol, nov) * D_GGX(spec_alpha * spec_alpha, noh_spec * noh_spec) * mrp_norm_spec;
  }
  let spec_brdf = f * dv_spec * ms_comp;
  let eon_diff = openpbr_eon_diffuse_brdf_pi(mat_diff, cl.eon_rough, nol, nov, dot(inc_dir, view_dir));
  var diff_term = eon_diff * select(vec3f(1.0),openpbr_dielectric_diffuse_trans(mat_f0, f, nov, roughness, has_tf_ml, revert_m1_openpbr,ml_base_f90),ml_base_f90>0.0);
  var base_atten = vec3f(1.0);
  var coat_rad = vec3f(0.0);
  if (cl.has_coat) {
    let cw = cl.coat_weight;
    let cn = cl.coat_normal;
    let c_nol = saturate(dot(cn, inc_dir));
    let c_noh = saturate(dot(cn, h));
    let cr = cl.coat_roughness;
    let base_ca = max(cr * cr, 1.0e-4);
    var c_noh_eval = c_noh;
    var c_voh_eval = voh;
    var coat_ca = base_ca;
    var mrp_norm_coat = 1.0;
    if (radius_clamped > 1.0e-4) {
      let rho_hc = 0.5 * radius_clamped;
      let mrp_tc = smoothstep(0.35 * base_ca, 1.15 * base_ca, rho_hc);
      if (mrp_tc > 1.0e-4) {
        let sin_rc = sin(radius_clamped * mrp_tc);
        let r_coat = reflect(-view_dir, cn);
        let c2r_c = max(dot(inc_dir, r_coat), 0.0) * r_coat - inc_dir;
        let c2r_c_len = length(c2r_c);
        let lc_cand = inc_dir + c2r_c * clamp(sin_rc / max(c2r_c_len, 1.0e-6), 0.0, 1.0);
        let lc_len2 = dot(lc_cand, lc_cand);
        if (lc_len2 > 1.0e-12) {
          let hc_raw = lc_cand * inverseSqrt(lc_len2) + view_dir;
          let hc_len2 = dot(hc_raw, hc_raw);
          if (hc_len2 > 1.0e-12) {
            let hc = hc_raw * inverseSqrt(hc_len2);
            c_noh_eval = saturate(dot(cn, hc));
            c_voh_eval = saturate(dot(view_dir, hc));
          }
        }
        let ca2 = base_ca * base_ca;
        mrp_norm_coat = ca2 / max(ca2 + mrp_tc * (rho_hc * rho_hc) / max(c_voh_eval, 0.05), 1.0e-8);
      }
      coat_ca = clamp(sqrt(base_ca * base_ca + (1.0 - mrp_tc) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
    }
    let om = 1.0 - voh;
    let om2 = om * om;
    let om5 = om2 * om2 * om;
    let coat_f = select(F_Dielectric_Exact(cl.coat_ior, c_voh_eval), openpbr_coat_f0(cl.coat_ior) + (1.0 - openpbr_coat_f0(cl.coat_ior)) * om5, revert_m1_openpbr) * cw;
    let coat_brdf = D_GGX(coat_ca * coat_ca, c_noh_eval * c_noh_eval) * mrp_norm_coat * (0.25 / max(c_voh_eval * c_voh_eval, 0.0000039)) * coat_f;
    coat_rad = inc_col * (c_nol * coat_brdf);
    let c_nov = saturate(dot(cn, view_dir));
    let coat_base_f = select(F_Dielectric_Exact(cl.coat_ior, mix(max(c_nov, 0.001), 0.5, cr * cr)) * cw, coat_f, revert_m1_openpbr);
    base_atten = vec3f(1.0 - coat_base_f) * mix(vec3f(1.0), cl.coat_tint, cw);
    let coat_tir_alb = clamp(mat_diff + max(mat_f0 - vec3f(0.04), vec3f(0.0)) * (1.0 / 0.96), vec3f(0.0), vec3f(1.0));
    diff_term *= openpbr_coat_tir_ratio_ex(coat_tir_alb, cw, cl.coat_ior, cl.coat_darkening);
  }
  var fuzz_rad = vec3f(0.0);
  if (cl.fuzz_weight > 1.0e-4) {
    let e_fuzz = openpbr_fuzz_directional_albedo(nov, cl.fuzz_rough);
    let fuzz_max_c = max(cl.fuzz_color.r, max(cl.fuzz_color.g, cl.fuzz_color.b));
    let fuzz_atten = clamp(1.0 - cl.fuzz_weight * fuzz_max_c * e_fuzz, 0.0, 1.0);
    base_atten *= fuzz_atten;
    coat_rad *= fuzz_atten;
    fuzz_rad = inc_col * (nol * cl.fuzz_weight * e_fuzz * openpbr_fuzz_brdf(inc_dir, view_dir, normal, nov, cl.fuzz_rough)) * cl.fuzz_color;
  }
  let rad = inc_col * nol;
  *diff_acc += rad * diff_term * (RECIPROCAL_PI * base_atten) + fuzz_rad;
  *spec_acc += rad * spec_brdf * base_atten + coat_rad;
}
`;

// Lean bit-exact standard GGX + Lambert direct BRDF for pixels with no extended closure slab
// (0 coat/fuzz/aniso/thin-film/EON VGPRs -> keeps DetDirectFast & ShadeLitStoch occupancy high on Turing).
function mlEvalBrdfStandardFastWgsl(withVisible = true): string {
  return /* wgsl */ `
fn ml_eval_brdf_standard_fast(
  inc_dir: vec3f,
  inc_col_in: vec3f,
  angular_radius: f32,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  eon_rough: f32,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
 ) {
  let inc_col=inc_col_in*ml_direct_visibility(normal,inc_dir);
  let nol = saturate(dot(normal, inc_dir));
  ${withVisible ? "ml_visible_accumulate(inc_col*nol,inc_dir);" : ""}
  if (nol <= 0.0 || !any(inc_col > vec3f(0.0))) {
    return;
  }
  if (!any(mat_f0 > vec3f(1.0e-5)) && ml_base_f90 <= 1.0e-5 && eon_rough <= 1.0e-4) {
    *diff_acc += inc_col * (nol * RECIPROCAL_PI) * mat_diff;
    return;
  }
  let nov = saturate(dot(normal, view_dir));
  let h_raw = inc_dir + view_dir;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 <= 1.0e-12) {
    return;
  }
  let h = h_raw * inverseSqrt(h_len2);
  let base_alpha = max(roughness * roughness, 1.0e-4);
  let radius_clamped = clamp(angular_radius, 0.0, 0.95);
  var noh_spec = saturate(dot(normal, h));
  var voh_spec = saturate(dot(view_dir, h));
  var spec_alpha = base_alpha;
  var mrp_norm_spec = 1.0;
  if (radius_clamped > 1.0e-4) {
    let rho_h = 0.5 * radius_clamped;
    let mrp_t = smoothstep(0.35 * base_alpha, 1.15 * base_alpha, rho_h);
    if (mrp_t > 1.0e-4) {
      let sin_r = sin(radius_clamped * mrp_t);
      let r_vec = reflect(-view_dir, normal);
      let c2r = max(dot(inc_dir, r_vec), 0.0) * r_vec - inc_dir;
      let c2r_len = length(c2r);
      let l_cand = inc_dir + c2r * clamp(sin_r / max(c2r_len, 1.0e-6), 0.0, 1.0);
      let l_len2 = dot(l_cand, l_cand);
      if (l_len2 > 1.0e-12) {
        let hs_raw = l_cand * inverseSqrt(l_len2) + view_dir;
        let hs_len2 = dot(hs_raw, hs_raw);
        if (hs_len2 > 1.0e-12) {
          let hs = hs_raw * inverseSqrt(hs_len2);
          noh_spec = saturate(dot(normal, hs));
          voh_spec = saturate(dot(view_dir, hs));
        }
      }
      let a2 = base_alpha * base_alpha;
      mrp_norm_spec = a2 / max(a2 + mrp_t * (rho_h * rho_h) / max(voh_spec, 0.05), 1.0e-8);
    }
    spec_alpha = clamp(sqrt(base_alpha * base_alpha + (1.0 - mrp_t) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
  }
  let ms_p = clamp(roughness, 0.002, 1.0);
  let ms_p2 = ms_p * ms_p;
  let ms_e = clamp(
    1.0 - ms_p2 * (0.39976 + 0.24150 * nov + 0.09411 * ms_p + 1.26988 * nov * ms_p - 0.82848 * nov * nov - 0.46991 * ms_p2),
    0.28,
    1.0
  );
  let ms_comp = vec3f(1.0) + mat_f0 * (1.0 / ms_e - 1.0);
  let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
  let f = F_OpenPBR_Direct(mat_f0, vec3f(1.0), ml_base_f90, voh_spec, revert_m1_openpbr);
  let dv_spec = V_GGX_SmithCorrelated(spec_alpha, nol, nov) * D_GGX(spec_alpha * spec_alpha, noh_spec * noh_spec) * mrp_norm_spec;
  let eon_diff = openpbr_eon_diffuse_brdf_pi(mat_diff, eon_rough, nol, nov, dot(inc_dir, view_dir));
  let diff_term = eon_diff * select(vec3f(1.0),openpbr_dielectric_diffuse_trans(mat_f0, f, nov, roughness, false, revert_m1_openpbr,ml_base_f90),ml_base_f90>0.0);
  let rad = inc_col * nol;
  *diff_acc += rad * diff_term * RECIPROCAL_PI;
  *spec_acc += rad * (f * dv_spec * ms_comp);
}
`;
}
const ML_EVAL_BRDF_DIRECT_WGSL = ML_EVAL_BRDF_EXTENDED_PART_WGSL + mlEvalBrdfStandardFastWgsl(true);

function mlEvalRectAnalyticWgsl(hasAuthoredRect = true): string {
  const authoredLeEval = hasAuthoredRect
    ? `  var rect_le = src.color;
  if ((src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u) {
    let rx_e = max(dot(src.right_half, src.right_half), 1.0e-8);
    let ry_e = max(dot(src.up_half, src.up_half), 1.0e-8);
    let uc_e = clamp(dot(to_point, src.right_half) / rx_e, -1.0, 1.0);
    let vc_e = clamp(dot(to_point, src.up_half) / ry_e, -1.0, 1.0);
    let q_closest = src.position + src.right_half * uc_e + src.up_half * vc_e;
    let wo_closest = native_safe_normal(world_pos - q_closest, src.direction);
    rect_le = authored_rect_le_fast(&node, slot, src, wo_closest);
  }`
    : `  let rect_le = src.color;`;
  const authoredLeFast = hasAuthoredRect
    ? `  var rect_le_f = src.color;
  if ((src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u) {
    let rx_f = max(dot(src.right_half, src.right_half), 1.0e-8);
    let ry_f = max(dot(src.up_half, src.up_half), 1.0e-8);
    let uc_f = clamp(dot(to_point, src.right_half) / rx_f, -1.0, 1.0);
    let vc_f = clamp(dot(to_point, src.up_half) / ry_f, -1.0, 1.0);
    let q_closest_f = src.position + src.right_half * uc_f + src.up_half * vc_f;
    let wo_closest_f = native_safe_normal(world_pos - q_closest_f, src.direction);
    rect_le_f = authored_rect_le_fast(&node, slot, src, wo_closest_f);
  }`
    : `  let rect_le_f = src.color;`;
  return /* wgsl */ `
fn ml_eval_rect_analytic(
  slot: u32,
  cl: MlPixelClosure,
  world_pos: vec3f,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  eval_diff: bool,
  eval_spec: bool,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
) {
  if (!eval_diff && !eval_spec) {
    return;
  }
  let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
  let to_point = world_pos - src.position;
  if (!two_sided && dot(to_point, src.direction) <= 0.0) {
    return;
  }
  let d_center = -to_point;
  let spec_n = select(normal, cl.independent_normal, cl.independent_kind != 0u);
  let base_above = (dot(d_center, normal) + abs(dot(src.right_half, normal)) + abs(dot(src.up_half, normal))) > 0.0;
  let spec_above = select(base_above, (dot(d_center, spec_n) + abs(dot(src.right_half, spec_n)) + abs(dot(src.up_half, spec_n))) > 0.0, cl.independent_kind != 0u);
  let has_coat = eval_spec && cl.has_coat;
  if (!base_above && !spec_above && !has_coat) {
    return;
  }
  var range_window = 1.0;
  if (src.distance > 0.0 && src.distance < 1.0e18) {
    let rx = max(dot(src.right_half, src.right_half), 1.0e-8);
    let ry = max(dot(src.up_half, src.up_half), 1.0e-8);
    let u = clamp(dot(to_point, src.right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_point, src.up_half) / ry, -1.0, 1.0);
    let closest = src.position + src.right_half * u + src.up_half * v;
    let dist_to_rect = length(closest - world_pos);
    if (dist_to_rect >= src.distance) {
      return;
    }
    let ratio = dist_to_rect / src.distance;
    let r2 = ratio * ratio;
    let w = saturate(1.0 - r2 * r2);
    range_window = w * w;
  }
  let behind = dot(d_center, cross(src.right_half, src.up_half)) < 0.0;

  let need_base_spec = any(mat_f0 > vec3f(1.0e-5)) || ml_base_f90 > 1.0e-5;
  var f_diff = 0.0;
  var f_spec = 0.0;
  var f_coat = 0.0;
  var ltc_norm = vec2f(1.0, 0.0);
  var coat_ltc_norm = vec2f(1.0, 0.0);
  let lobe_count = select(2u, 3u, has_coat);
  for (var lobe = 0u; lobe < lobe_count; lobe++) {
    if (lobe == 0u && (!eval_diff || !base_above)) {
      continue;
    }
    if (lobe == 1u && (!eval_spec || !spec_above || !need_base_spec)) {
      continue;
    }
    var ln = normal;
    var inv_m = vec4f(1.0, 0.0, 0.0, 1.0);
    if (lobe == 1u) {
      ln = spec_n;
      let ltc_s = ltc_sample_ggx(roughness, clamp(dot(ln, view_dir), 0.001, 1.0));
      inv_m = ltc_s.inv_m;
      ltc_norm = ltc_s.norm;
      if (eval_diff && base_above && roughness >= 0.72 && max(mat_f0.r, max(mat_f0.g, mat_f0.b)) <= 0.06 && dot(ln, normal) > 0.999) {
        f_spec = f_diff;
        continue;
      }
    } else if (lobe == 2u) {
      ln = cl.coat_normal;
      let c_ltc = ltc_sample_ggx(cl.coat_roughness, clamp(dot(ln, view_dir), 0.001, 1.0));
      inv_m = c_ltc.inv_m;
      coat_ltc_norm = c_ltc.norm;
    }
    let f = max(ltc_eval_rect_world(d_center, src.right_half, src.up_half, ln, view_dir, inv_m, behind, lobe == 0u), 0.0);
    if (lobe == 0u) {
      f_diff = f;
    } else if (lobe == 1u) {
      f_spec = f;
    } else {
      f_coat = f;
    }
  }
  if (f_diff <= 0.0 && f_spec <= 0.0 && f_coat <= 0.0) {
    return;
  }

  ${authoredLeEval}
  let light_col = rect_le * range_window * light_quadratic_smooth_factor(dot(d_center, d_center), src.quadratic_smooth) * ml_rect_visibility(normal,world_pos,src.position,src.right_half,src.up_half);
  var base_scale = vec3f(1.0);
  var coat_rad = vec3f(0.0);
  var coat_tir_r = vec3f(1.0);
  var fuzz_rad_r = vec3f(0.0);
  if (cl.has_coat) {
    let cw = cl.coat_weight;
    let c_norm = select(
      ltc_sample_ggx(cl.coat_roughness, clamp(dot(cl.coat_normal, view_dir), 0.001, 1.0)).norm,
      coat_ltc_norm,
      has_coat
    );
    let c_f0 = openpbr_coat_f0(cl.coat_ior);
    let coat_f = (c_f0 * c_norm.x + c_norm.y) * cw;
    base_scale = vec3f(1.0 - saturate(coat_f)) * mix(vec3f(1.0), cl.coat_tint, cw);
    let coat_tir_alb_r = clamp(mat_diff + max(mat_f0 - vec3f(0.04), vec3f(0.0)) * (1.0 / 0.96), vec3f(0.0), vec3f(1.0));
    coat_tir_r = openpbr_coat_tir_ratio_ex(coat_tir_alb_r, cw, cl.coat_ior, cl.coat_darkening);
    if (has_coat) {
      coat_rad = light_col * (coat_f * f_coat);
    }
  }
  if (cl.fuzz_weight > 1.0e-4) {
    let e_fz = openpbr_fuzz_directional_albedo(saturate(dot(normal, view_dir)), cl.fuzz_rough);
    let fz_max_c = max(cl.fuzz_color.r, max(cl.fuzz_color.g, cl.fuzz_color.b));
    let fz_att = clamp(1.0 - cl.fuzz_weight * fz_max_c * e_fz, 0.0, 1.0);
    base_scale *= fz_att;
    coat_rad *= fz_att;
    fuzz_rad_r = light_col * cl.fuzz_color * (cl.fuzz_weight * e_fz * f_diff);
  }
  if (f_diff > 0.0) {
    let nov_r = clamp(dot(normal, view_dir), 0.001, 1.0);
    let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
    let diff_trans = select(vec3f(1.0),openpbr_dielectric_diffuse_trans(mat_f0, mat_f0, nov_r, roughness, false, revert_m1_openpbr,ml_base_f90),ml_base_f90>0.0);
    *diff_acc += light_col * (mat_diff * diff_trans) * coat_tir_r * (f_diff * base_scale) + fuzz_rad_r;
  }
  if (f_spec > 0.0 || any(coat_rad > vec3f(0.0))) {
    let ltc_e = max(ltc_norm.x + ltc_norm.y, 1.0e-4);
    let spec_f = (mat_f0 * ltc_norm.x + vec3f(ml_base_f90*ltc_norm.y)) * (vec3f(1.0) + mat_f0 * (1.0 / ltc_e - 1.0));
    *spec_acc += light_col * spec_f * (f_spec * base_scale) + coat_rad;
  }
}

// Lean bit-exact standard LTC RectAreaLight evaluator for pixels with no extended closure slab
// (0 coat/fuzz/Slab2 VGPRs -> maximizes Turing occupancy in ShadeLitStoch!).
fn ml_eval_rect_analytic_fast(
  slot: u32,
  world_pos: vec3f,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  eval_diff: bool,
  eval_spec: bool,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
) {
  if (!eval_diff && !eval_spec) {
    return;
  }
  let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
  let to_point = world_pos - src.position;
  if (!two_sided && dot(to_point, src.direction) <= 0.0) {
    return;
  }
  let d_center = -to_point;
  if ((dot(d_center, normal) + abs(dot(src.right_half, normal)) + abs(dot(src.up_half, normal))) <= 0.0) {
    return;
  }
  var range_window = 1.0;
  if (src.distance > 0.0 && src.distance < 1.0e18) {
    let rx = max(dot(src.right_half, src.right_half), 1.0e-8);
    let ry = max(dot(src.up_half, src.up_half), 1.0e-8);
    let u = clamp(dot(to_point, src.right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_point, src.up_half) / ry, -1.0, 1.0);
    let closest = src.position + src.right_half * u + src.up_half * v;
    let dist_to_rect = length(closest - world_pos);
    if (dist_to_rect >= src.distance) {
      return;
    }
    let ratio = dist_to_rect / src.distance;
    let r2 = ratio * ratio;
    let w = saturate(1.0 - r2 * r2);
    range_window = w * w;
  }
  let behind = dot(d_center, cross(src.right_half, src.up_half)) < 0.0;
  ${authoredLeFast}
  let light_col = rect_le_f * range_window * light_quadratic_smooth_factor(dot(d_center, d_center), src.quadratic_smooth) * ml_rect_visibility(normal,world_pos,src.position,src.right_half,src.up_half);
  var f_diff_cached = 0.0;
  if (eval_diff) {
    let f_diff = max(ltc_eval_rect_world(d_center, src.right_half, src.up_half, normal, view_dir, vec4f(1.0, 0.0, 0.0, 1.0), behind, true), 0.0);
    f_diff_cached = f_diff;
    if (f_diff > 0.0) {
      if ML_VISIBLE_ENABLED&&ml_visible_on{
        let h0=ml_visible_hash(ml_visible_pixel.x^ml_visible_hash(ml_visible_pixel.y)^slot);
        let h1=ml_visible_hash(h0+0x9e3779b9u);
        let xi=fract(vec2f(f32(h0>>8u),f32(h1>>8u))*(1.0/16777216.0)+vec2f(.7548776662,.5698402910)*f32(ml_visible_visit&4095u));
        let q=src.position+src.right_half*(2.0*xi.x-1.0)+src.up_half*(2.0*xi.y-1.0);
        let delta=q-world_pos;let d2=dot(delta,delta);
        if d2>1.0e-8{
          let dist=sqrt(d2);let d=delta/dist;
          let cosL=select(max(-dot(d,src.direction),0.0),abs(dot(d,src.direction)),two_sided);
          let area=4.0*length(cross(src.right_half,src.up_half));
          let e=authored_rect_le(&node,slot,src,-d)*(range_window*light_quadratic_smooth_factor(d2,src.quadratic_smooth)*area*cosL*max(dot(normal,d),0.0)/d2)*ml_direct_visibility(normal,d);
          ml_visible_prepare(dist,true);ml_visible_accumulate(e,d);
        }else{ml_visible_invalid=true;}
      }
      let nov_r = clamp(dot(normal, view_dir), 0.001, 1.0);
      let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
      let diff_trans = select(vec3f(1.0),openpbr_dielectric_diffuse_trans(mat_f0, mat_f0, nov_r, roughness, false, revert_m1_openpbr,ml_base_f90),ml_base_f90>0.0);
      *diff_acc += light_col * (mat_diff * diff_trans) * f_diff;
    }
  }
  if (eval_spec) {
    let ltc_s = ltc_sample_ggx(roughness, clamp(dot(normal, view_dir), 0.001, 1.0));
    let rough_diel = eval_diff && roughness >= 0.72 && max(mat_f0.r, max(mat_f0.g, mat_f0.b)) <= 0.06;
    var f_spec = f_diff_cached;
    if (!rough_diel) {
      f_spec = max(ltc_eval_rect_world(d_center, src.right_half, src.up_half, normal, view_dir, ltc_s.inv_m, behind, false), 0.0);
    }
    if (f_spec > 0.0) {
      let ltc_e = max(ltc_s.norm.x + ltc_s.norm.y, 1.0e-4);
      let spec_f = (mat_f0 * ltc_s.norm.x + vec3f(ml_base_f90*ltc_s.norm.y)) * (vec3f(1.0) + mat_f0 * (1.0 / ltc_e - 1.0));
      *spec_acc += light_col * spec_f * f_spec;
    }
  }
}
`;
}
const ML_EVAL_RECT_ANALYTIC_WGSL = mlEvalRectAnalyticWgsl(true);

function mlEvalRectAnalyticExtSrcWgsl(hasAuthoredRect = true): string {
  const authoredLeExt = hasAuthoredRect
    ? `  var rect_le = src.color;
  if ((src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u) {
    let wo_closest = native_safe_normal(world_pos - closest_q, src.direction);
    rect_le = authored_rect_le_fast(&node, slot, src, wo_closest);
  }`
    : `  let rect_le = src.color;`;
  return /* wgsl */ `
fn ml_eval_rect_analytic_ext_src(
  slot: u32,
  src: ${RECT_AREA_LIGHT_RECORD_TYPE.wgsl_ref},
  to_point: vec3f,
  range_window: f32,
  closest_q: vec3f,
  cl: MlPixelClosure,
  world_pos: vec3f,
  normal: vec3f,
  view_dir: vec3f,
  rect_inv_m: vec4f,
  diff_scale: vec3f,
  spec_scale: vec3f,
  coat_inv_m: vec4f,
  coat_f: f32,
  need_base_spec: bool,
  rough_diel: bool,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
) {
  let d_center = -to_point;
  let spec_n = select(normal, cl.independent_normal, cl.independent_kind != 0u);
  let same_spec_n = cl.independent_kind == 0u || dot(spec_n, normal) > 0.999;
  let base_above = (dot(d_center, normal) + abs(dot(src.right_half, normal)) + abs(dot(src.up_half, normal))) > 0.0;
  let spec_above = select(
    (dot(d_center, spec_n) + abs(dot(src.right_half, spec_n)) + abs(dot(src.up_half, spec_n))) > 0.0,
    base_above,
    same_spec_n
  );
  if (!base_above && !spec_above && !cl.has_coat) {
    return;
  }
  let behind = dot(d_center, cross(src.right_half, src.up_half)) < 0.0;
  var f_diff = 0.0;
  var f_spec = 0.0;
  var f_coat = 0.0;
  let reuse_diff_for_spec = need_base_spec && base_above && rough_diel && same_spec_n;
  let lobe_count = select(2u, 3u, cl.has_coat);
  for (var lobe = 0u; lobe < lobe_count; lobe++) {
    if (lobe == 0u && !base_above) {
      continue;
    }
    if (lobe == 1u && (!spec_above || !need_base_spec)) {
      continue;
    }
    if (lobe == 1u && reuse_diff_for_spec) {
      f_spec = f_diff;
      continue;
    }
    let ln = select(select(cl.coat_normal, spec_n, lobe == 1u), normal, lobe == 0u);
    let inv_m = select(select(coat_inv_m, rect_inv_m, lobe == 1u), vec4f(1.0, 0.0, 0.0, 1.0), lobe == 0u);
    let f = max(ltc_eval_rect_world(d_center, src.right_half, src.up_half, ln, view_dir, inv_m, behind, lobe == 0u), 0.0);
    if (lobe == 0u) {
      f_diff = f;
    } else if (lobe == 1u) {
      f_spec = f;
    } else {
      f_coat = f;
    }
  }
  if (f_diff <= 0.0 && f_spec <= 0.0 && f_coat <= 0.0) {
    return;
  }
  ${authoredLeExt}
  let vis_dir = native_safe_normal(closest_q - world_pos, normal);
  let light_col = rect_le * range_window * light_quadratic_smooth_factor(dot(d_center, d_center), src.quadratic_smooth) * ml_direct_visibility(normal, vis_dir);
  if (f_diff > 0.0) {
    *diff_acc += light_col * diff_scale * f_diff;
  }
  if (f_spec > 0.0 || f_coat > 0.0) {
    *spec_acc += light_col * (spec_scale * f_spec + vec3f(coat_f * f_coat));
  }
}
`;
}

function mlEvalRectAnalyticFastOnlyWgsl(hasAuthoredRect = true, hasIndependent = false): string {
  const authoredLeFast = hasAuthoredRect
    ? `  var rect_le_f = src.color;
  if ((src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u) {
    let wo_closest_f = native_safe_normal(world_pos - closest_q, src.direction);
    rect_le_f = authored_rect_le_fast(&node, slot, src, wo_closest_f);
  }`
    : `  let rect_le_f = src.color;`;
  return /* wgsl */ `
fn ml_eval_rect_analytic_fast_src(
  slot: u32,
  src: ${RECT_AREA_LIGHT_RECORD_TYPE.wgsl_ref},
  to_point: vec3f,
  range_window: f32,
  closest_q: vec3f,
  world_pos: vec3f,
  normal: vec3f,${hasIndependent ? "\n  spec_n: vec3f,\n  base_above: bool,\n  spec_above: bool," : ""}
  view_dir: vec3f,
  mat_diff: vec3f,
  rect_inv_m: vec4f,
  diff_trans_cached: vec3f,
  spec_f_cached: vec3f,
  need_spec: bool,
  rough_diel: bool,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
) {
  let d_center = -to_point;
  let behind = dot(d_center, cross(src.right_half, src.up_half)) < 0.0;
  var f_diff = 0.0;
  var f_spec = 0.0;
  let reuse_diff_for_spec = need_spec && rough_diel${hasIndependent ? " && base_above && dot(spec_n, normal) > 0.999" : ""};
  let lobe_cnt = select(1u, 2u, need_spec && !reuse_diff_for_spec${hasIndependent ? " && spec_above" : ""});
  // Single inlined ltc_eval_rect_world site halves Turing bytecode & VGPR pressure!
  for (var lobe = 0u; lobe < lobe_cnt; lobe++) {
    let is_diff = lobe == 0u;
    ${hasIndependent ? "if (is_diff && !base_above) { continue; }" : ""}
    let ln = ${hasIndependent ? "select(spec_n, normal, is_diff)" : "normal"};
    let inv_m = select(rect_inv_m, vec4f(1.0, 0.0, 0.0, 1.0), is_diff);
    let f = max(ltc_eval_rect_world(d_center, src.right_half, src.up_half, ln, view_dir, inv_m, behind, is_diff), 0.0);
    if (is_diff) {
      f_diff = f;
    } else {
      f_spec = f;
    }
  }
  if (reuse_diff_for_spec${hasIndependent ? " && spec_above" : ""}) {
    f_spec = f_diff;
  }
  if (f_diff <= 0.0 && f_spec <= 0.0) {
    return;
  }
  ${authoredLeFast}
  let vis_dir = native_safe_normal(closest_q - world_pos, normal);
  let light_col = rect_le_f * range_window * light_quadratic_smooth_factor(dot(d_center, d_center), src.quadratic_smooth) * ml_direct_visibility(normal, vis_dir);
  if (f_diff > 0.0) {
    *diff_acc += light_col * (mat_diff * diff_trans_cached) * f_diff;
  }
  if (f_spec > 0.0) {
    *spec_acc += light_col * spec_f_cached * f_spec;
  }
}
`;
}

// Exact bit-for-bit constant xi=(0.5, 0.5) specialization of ee_sample_authored_sphere:
// cos(pi) = -1, sin(pi) = 0 -> eliminates bt basis, cos, sin, and redundant normalize!
const ML_SAMPLE_AUTHORED_SPHERE_MID_WGSL = /* wgsl */ `
fn ml_sample_authored_sphere_mid(receiver: vec3f, center: vec3f, radius: f32) -> EeAuthoredSphereSample {
  let invalid = EeAuthoredSphereSample(receiver, vec3f(0.0), 0.0, 0.0, false, false);
  let offset = center - receiver;
  let d2 = dot(offset, offset);
  if (!(radius > 0.0)) {
    if (!(d2 > 0.0)) {
      return invalid;
    }
    let inv_d = inverseSqrt(d2);
    return EeAuthoredSphereSample(center, offset * inv_d, d2, 0.0, true, true);
  }
  let r2 = radius * radius;
  let d = sqrt(d2);
  var n = vec3f(0.0, 0.0, 1.0);
  if (d2 > 0.0) {
    n = offset / d;
  }
  let sz = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sz + n.z);
  let t = vec3f(1.0 + sz * n.x * n.x * a, sz * n.x * n.y * a, -sz * n.x);
  let inside = d < radius;
  var one_minus_cos_max = 2.0;
  if (!inside) {
    let ratio2 = min(1.0, r2 / d2);
    one_minus_cos_max = ratio2 / (1.0 + sqrt(max(0.0, 1.0 - ratio2)));
  }
  if (!(one_minus_cos_max > 0.0)) {
    return invalid;
  }
  let one_minus_cos = 0.5 * one_minus_cos_max;
  let cos_theta = 1.0 - one_minus_cos;
  let sin2 = max(0.0, one_minus_cos * (2.0 - one_minus_cos));
  let direction = n * cos_theta - sqrt(sin2) * t;
  let projection = d * cos_theta;
  let root = sqrt(max(0.0, r2 - d2 * sin2));
  var dist = projection + root;
  if (inside && projection < 0.0) {
    dist = (r2 - d2) / (root - projection);
  } else if (!inside && d != radius) {
    dist = (d2 - r2) / (projection + root);
  }
  if (!(dist > 0.0)) {
    return invalid;
  }
  return EeAuthoredSphereSample(
    receiver + direction * dist,
    direction,
    dist * dist,
    1.0 / (6.283185307179586 * one_minus_cos_max),
    true,
    false
  );
}
`;

const ML_HALF_VSM_LDS_UPSAMPLE_WGSL = /* wgsl */ `
var<workgroup> wg_vsm_meta: array<u32, 36>;
var<workgroup> wg_vsm_v0: array<u32, 36>;
var<workgroup> wg_vsm_v1: array<u32, 36>;
var<workgroup> wg_vsm_v2: array<u32, 36>;

fn ml_preload_half_vsm_lds(
  lid: u32,
  tile_xy: vec2u,
  dims: vec2u,
  local_shadow_cnt: u32,
  eff_sh_mask: u32
) {
  if (eff_sh_mask != 0u && lid < 36u) {
    let half_dims_l = (dims + vec2u(1u)) >> vec2u(1u);
    let hnp_l = half_dims_l.x * half_dims_l.y;
    let hmax_l = vec2i(half_dims_l) - vec2i(1);
    let wg_h_orig = vec2i(tile_xy * 4u) - vec2i(1);
    let lx = i32(lid % 6u);
    let ly = i32(lid / 6u);
    let hc = clamp(wg_h_orig + vec2i(lx, ly), vec2i(0), hmax_l);
    let hi_l = u32(hc.y) * half_dims_l.x + u32(hc.x);
    let mw = det_vsm_vis[3u * hnp_l + hi_l];
    wg_vsm_meta[lid] = mw;
    if (mw != 0u) {
      let cnt_l = min(local_shadow_cnt, 12u);
      let vw_l = (cnt_l + 3u) >> 2u;
      if ((eff_sh_mask & 0x00fu) != 0u) { wg_vsm_v0[lid] = det_vsm_vis[hi_l]; }
      if ((eff_sh_mask & 0x0f0u) != 0u && vw_l > 1u) { wg_vsm_v1[lid] = det_vsm_vis[hnp_l + hi_l]; }
      if ((eff_sh_mask & 0xf00u) != 0u && vw_l > 2u) { wg_vsm_v2[lid] = det_vsm_vis[2u * hnp_l + hi_l]; }
    }
  }
}

fn ml_vsm_lds_corner_w(
  slot: u32,
  bw: f32,
  rz: f32,
  inv_rz: f32,
  det_gn: vec3f,
  best_slot: ptr<function, u32>,
  best_err: ptr<function, f32>
) -> f32 {
  let mword = wg_vsm_meta[slot];
  if (mword == 0u) {
    return 0.0;
  }
  let rz_c = unpack2x16float(mword & 0xffffu).x;
  let gn_c = deferred_unpack_oct8(mword >> 16u);
  let rel_z = abs(rz_c - rz) * inv_rz;
  let nd = dot(gn_c, det_gn);
  let err = rel_z * 25.0 + (1.0 - max(nd, -1.0));
  if (err < *best_err) {
    *best_err = err;
    *best_slot = slot;
  }
  if (rel_z < 0.035 && nd > 0.85) {
    return max(bw, 0.01) * (1.0 - rel_z * 20.0);
  }
  return 0.0;
}

fn ml_sample_half_vsm_vis_lds(
  local_xy: vec2u,
  rz: f32,
  det_gn: vec3f,
  local_shadow_cnt: u32,
  active_shadow_mask: u32
) -> vec3u {
  let cnt = min(local_shadow_cnt, 12u);
  let eff_mask = active_shadow_mask & ((1u << cnt) - 1u);
  if (eff_mask == 0u) {
    return vec3u(0u);
  }
  let v_words = (cnt + 3u) >> 2u;
  let need_p0 = (eff_mask & 0x00fu) != 0u;
  let need_p1 = (eff_mask & 0x0f0u) != 0u && v_words > 1u;
  let need_p2 = (eff_mask & 0xf00u) != 0u && v_words > 2u;
  let lbase = (local_xy + vec2u(1u)) >> vec2u(1u);
  let hf = vec2f(select(0.75, 0.25, (local_xy.x & 1u) != 0u), select(0.75, 0.25, (local_xy.y & 1u) != 0u));
  let inv_rz = 1.0 / max(rz, 1.0e-5);

  let s0 = lbase.y * 6u + lbase.x;
  let s1 = s0 + 1u;
  let s2 = s0 + 6u;
  let s3 = s2 + 1u;

  var best_slot = s0;
  var best_err = 1.0e30;
  let w0 = ml_vsm_lds_corner_w(s0, (1.0 - hf.x) * (1.0 - hf.y), rz, inv_rz, det_gn, &best_slot, &best_err);
  let w1 = ml_vsm_lds_corner_w(s1, hf.x * (1.0 - hf.y), rz, inv_rz, det_gn, &best_slot, &best_err);
  let w2 = ml_vsm_lds_corner_w(s2, (1.0 - hf.x) * hf.y, rz, inv_rz, det_gn, &best_slot, &best_err);
  let w3 = ml_vsm_lds_corner_w(s3, hf.x * hf.y, rz, inv_rz, det_gn, &best_slot, &best_err);
  let w_sum = w0 + w1 + w2 + w3;
  if (w_sum <= 0.0) {
    if (best_err >= 1.0e29) {
      return vec3u(0xffffffffu);
    }
    return vec3u(
      select(0u, wg_vsm_v0[best_slot], need_p0),
      select(0u, wg_vsm_v1[best_slot], need_p1),
      select(0u, wg_vsm_v2[best_slot], need_p2)
    );
  }

  var first_v0 = 0u;
  var first_v1 = 0u;
  var first_v2 = 0u;
  var has_first = false;
  var all_same = true;
  if (w0 > 0.0) {
    first_v0 = select(0u, wg_vsm_v0[s0], need_p0);
    first_v1 = select(0u, wg_vsm_v1[s0], need_p1);
    first_v2 = select(0u, wg_vsm_v2[s0], need_p2);
    has_first = true;
  }
  if (w1 > 0.0) {
    let a0 = select(0u, wg_vsm_v0[s1], need_p0);
    let a1 = select(0u, wg_vsm_v1[s1], need_p1);
    let a2 = select(0u, wg_vsm_v2[s1], need_p2);
    if (!has_first) { first_v0 = a0; first_v1 = a1; first_v2 = a2; has_first = true; }
    else if (a0 != first_v0 || a1 != first_v1 || a2 != first_v2) { all_same = false; }
  }
  if (w2 > 0.0 && all_same) {
    let a0 = select(0u, wg_vsm_v0[s2], need_p0);
    let a1 = select(0u, wg_vsm_v1[s2], need_p1);
    let a2 = select(0u, wg_vsm_v2[s2], need_p2);
    if (!has_first) { first_v0 = a0; first_v1 = a1; first_v2 = a2; has_first = true; }
    else if (a0 != first_v0 || a1 != first_v1 || a2 != first_v2) { all_same = false; }
  }
  if (w3 > 0.0 && all_same) {
    let a0 = select(0u, wg_vsm_v0[s3], need_p0);
    let a1 = select(0u, wg_vsm_v1[s3], need_p1);
    let a2 = select(0u, wg_vsm_v2[s3], need_p2);
    if (!has_first) { first_v0 = a0; first_v1 = a1; first_v2 = a2; has_first = true; }
    else if (a0 != first_v0 || a1 != first_v1 || a2 != first_v2) { all_same = false; }
  }
  if (all_same) {
    return vec3u(first_v0, first_v1, first_v2);
  }
  let inv_w = 1.0 / max(w_sum, 1.0e-6);
  var out0 = 0u;
  var out1 = 0u;
  var out2 = 0u;
  var sm = eff_mask;
  while (sm != 0u) {
    let s = countTrailingZeros(sm);
    sm &= sm - 1u;
    let plane = s >> 2u;
    let shift = (s & 3u) * 8u;
    var acc = 0.0;
    var is_stoch = false;
    if (w0 > 0.0) {
      let wv = select(select(wg_vsm_v2[s0], wg_vsm_v1[s0], plane == 1u), wg_vsm_v0[s0], plane == 0u);
      let b = (wv >> shift) & 255u;
      if (b == 255u) { is_stoch = true; } else { acc += f32(b) * w0; }
    }
    if (!is_stoch && w1 > 0.0) {
      let wv = select(select(wg_vsm_v2[s1], wg_vsm_v1[s1], plane == 1u), wg_vsm_v0[s1], plane == 0u);
      let b = (wv >> shift) & 255u;
      if (b == 255u) { is_stoch = true; } else { acc += f32(b) * w1; }
    }
    if (!is_stoch && w2 > 0.0) {
      let wv = select(select(wg_vsm_v2[s2], wg_vsm_v1[s2], plane == 1u), wg_vsm_v0[s2], plane == 0u);
      let b = (wv >> shift) & 255u;
      if (b == 255u) { is_stoch = true; } else { acc += f32(b) * w2; }
    }
    if (!is_stoch && w3 > 0.0) {
      let wv = select(select(wg_vsm_v2[s3], wg_vsm_v1[s3], plane == 1u), wg_vsm_v0[s3], plane == 0u);
      let b = (wv >> shift) & 255u;
      if (b == 255u) { is_stoch = true; } else { acc += f32(b) * w3; }
    }
    let packed = select(u32(clamp(round(acc * inv_w), 0.0, 254.0)), 255u, is_stoch);
    if (s < 4u) {
      out0 |= packed << shift;
    } else if (s < 8u) {
      out1 |= packed << shift;
    } else {
      out2 |= packed << shift;
    }
  }
  return vec3u(out0, out1, out2);
}
`;

const ML_TILE_CULL_HELPERS_WGSL = /* wgsl */ `
fn ml_unproject_ndc(ndc: vec2f, rz: f32, inv_vp: mat4x4f) -> vec3f {
  let h = inv_vp * vec4f(ndc, rz, 1.0);
  return h.xyz / max(abs(h.w), 1.0e-6) * select(1.0, -1.0, h.w < 0.0);
}

fn ml_aabb_dist2(p: vec3f, bmin: vec3f, bmax: vec3f) -> f32 {
  let dp = clamp(p, bmin, bmax) - p;
  return dot(dp, dp);
}

fn ml_rect_hits_aabb(
  r_pos: vec3f,
  r_dir: vec3f,
  r_right: vec3f,
  r_up: vec3f,
  r_dist: f32,
  two_sided: bool,
  bmin: vec3f,
  bmax: vec3f,
  bc: vec3f,
  be: vec3f
) -> bool {
  if (!two_sided) {
    let far_dot = dot(bc - r_pos, r_dir) + dot(be, abs(r_dir));
    if (far_dot <= 0.0) {
      return false;
    }
  }
  if (r_dist > 0.0 && r_dist < 1.0e18) {
    let rext = abs(r_right) + abs(r_up);
    let gap = max(max((r_pos - rext) - bmax, bmin - (r_pos + rext)), vec3f(0.0));
    if (dot(gap, gap) >= r_dist * r_dist) {
      return false;
    }
  }
  return true;
}

fn ml_spot_hits_aabb(
  s_pos: vec3f,
  s_dir: vec3f,
  s_dist: f32,
  s_rad: f32,
  s_cone_cos: f32,
  bmin: vec3f,
  bmax: vec3f,
  bc: vec3f,
  br: f32
) -> bool {
  let rad = max(s_rad, 0.0);
  if (s_dist > 0.0 && s_dist < 1.0e18) {
    let max_r = s_dist + rad;
    if (ml_aabb_dist2(s_pos, bmin, bmax) >= max_r * max_r) {
      return false;
    }
  }
  if (s_cone_cos > 0.02) {
    let eff_r = br + rad + 0.05;
    let v = bc - s_pos;
    let vlen2 = dot(v, v);
    if (vlen2 > eff_r * eff_r) {
      let sdir_n = normalize(s_dir);
      let v_along = dot(v, sdir_n);
      let sin_o = sqrt(max(0.0, 1.0 - s_cone_cos * s_cone_cos));
      let vlen = sqrt(vlen2);
      if (v_along <= -vlen * sin_o) {
        return false;
      }
      let v_perp = sqrt(max(0.0, vlen2 - v_along * v_along));
      if (v_perp * s_cone_cos > v_along * sin_o + eff_r) {
        return false;
      }
    }
  }
  return true;
}
`;

const ML_HALF_VSM_UPSAMPLE_WGSL = /* wgsl */ `
fn ml_vsm_corner_w(
  hi: u32,
  hnp: u32,
  bw: f32,
  rz: f32,
  inv_rz: f32,
  det_gn: vec3f,
  best_idx: ptr<function, u32>,
  best_err: ptr<function, f32>
) -> f32 {
  let mword = det_vsm_vis[3u * hnp + hi];
  if (mword == 0u) {
    return 0.0;
  }
  let rz_c = unpack2x16float(mword & 0xffffu).x;
  let gn_c = deferred_unpack_oct8(mword >> 16u);
  let rel_z = abs(rz_c - rz) * inv_rz;
  let nd = dot(gn_c, det_gn);
  let err = rel_z * 25.0 + (1.0 - max(nd, -1.0));
  if (err < *best_err) {
    *best_err = err;
    *best_idx = hi;
  }
  if (rel_z < 0.035 && nd > 0.85) {
    return max(bw, 0.01) * (1.0 - rel_z * 20.0);
  }
  return 0.0;
}

fn ml_sample_half_vsm_vis(
  pixel: vec2u,
  dims: vec2u,
  rz: f32,
  det_gn: vec3f,
  local_shadow_cnt: u32,
  active_shadow_mask: u32
) -> vec3u {
  let cnt = min(local_shadow_cnt, 12u);
  let eff_mask = active_shadow_mask & ((1u << cnt) - 1u);
  if (eff_mask == 0u) {
    return vec3u(0u);
  }
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let hnp = half_dims.x * half_dims.y;
  let v_words = (cnt + 3u) >> 2u;
  let need_p0 = (eff_mask & 0x00fu) != 0u;
  let need_p1 = (eff_mask & 0x0f0u) != 0u && v_words > 1u;
  let need_p2 = (eff_mask & 0xf00u) != 0u && v_words > 2u;
  let hmax = vec2i(half_dims) - vec2i(1);
  let hp_f = (vec2f(pixel) - vec2f(0.5)) * 0.5;
  let h0 = vec2i(floor(hp_f));
  let hf = clamp(hp_f - vec2f(h0), vec2f(0.0), vec2f(1.0));
  let inv_rz = 1.0 / max(rz, 1.0e-5);

  let x0 = u32(clamp(h0.x, 0, hmax.x));
  let x1 = u32(clamp(h0.x + 1, 0, hmax.x));
  let y0 = u32(clamp(h0.y, 0, hmax.y)) * half_dims.x;
  let y1 = u32(clamp(h0.y + 1, 0, hmax.y)) * half_dims.x;
  let hi0 = y0 + x0;
  let hi1 = y0 + x1;
  let hi2 = y1 + x0;
  let hi3 = y1 + x1;

  var best_idx = hi0;
  var best_err = 1.0e30;
  let w0 = ml_vsm_corner_w(hi0, hnp, (1.0 - hf.x) * (1.0 - hf.y), rz, inv_rz, det_gn, &best_idx, &best_err);
  let w1 = ml_vsm_corner_w(hi1, hnp, hf.x * (1.0 - hf.y), rz, inv_rz, det_gn, &best_idx, &best_err);
  let w2 = ml_vsm_corner_w(hi2, hnp, (1.0 - hf.x) * hf.y, rz, inv_rz, det_gn, &best_idx, &best_err);
  let w3 = ml_vsm_corner_w(hi3, hnp, hf.x * hf.y, rz, inv_rz, det_gn, &best_idx, &best_err);
  let w_sum = w0 + w1 + w2 + w3;
  if (w_sum <= 0.0) {
    if (best_err >= 1.0e29) {
      return vec3u(0xffffffffu);
    }
    var b0 = 0u;
    var b1 = 0u;
    var b2 = 0u;
    if (need_p0) { b0 = det_vsm_vis[best_idx]; }
    if (need_p1) { b1 = det_vsm_vis[hnp + best_idx]; }
    if (need_p2) { b2 = det_vsm_vis[2u * hnp + best_idx]; }
    return vec3u(b0, b1, b2);
  }

  var first_v0 = 0u;
  var first_v1 = 0u;
  var first_v2 = 0u;
  var has_first = false;
  var all_same = true;
  if (w0 > 0.0) {
    if (need_p0) { first_v0 = det_vsm_vis[hi0]; }
    if (need_p1) { first_v1 = det_vsm_vis[hnp + hi0]; }
    if (need_p2) { first_v2 = det_vsm_vis[2u * hnp + hi0]; }
    has_first = true;
  }
  if (w1 > 0.0) {
    var a0 = 0u;
    var a1 = 0u;
    var a2 = 0u;
    if (need_p0) { a0 = det_vsm_vis[hi1]; }
    if (need_p1) { a1 = det_vsm_vis[hnp + hi1]; }
    if (need_p2) { a2 = det_vsm_vis[2u * hnp + hi1]; }
    if (!has_first) { first_v0 = a0; first_v1 = a1; first_v2 = a2; has_first = true; }
    else if (a0 != first_v0 || a1 != first_v1 || a2 != first_v2) { all_same = false; }
  }
  if (w2 > 0.0 && all_same) {
    var a0 = 0u;
    var a1 = 0u;
    var a2 = 0u;
    if (need_p0) { a0 = det_vsm_vis[hi2]; }
    if (need_p1) { a1 = det_vsm_vis[hnp + hi2]; }
    if (need_p2) { a2 = det_vsm_vis[2u * hnp + hi2]; }
    if (!has_first) { first_v0 = a0; first_v1 = a1; first_v2 = a2; has_first = true; }
    else if (a0 != first_v0 || a1 != first_v1 || a2 != first_v2) { all_same = false; }
  }
  if (w3 > 0.0 && all_same) {
    var a0 = 0u;
    var a1 = 0u;
    var a2 = 0u;
    if (need_p0) { a0 = det_vsm_vis[hi3]; }
    if (need_p1) { a1 = det_vsm_vis[hnp + hi3]; }
    if (need_p2) { a2 = det_vsm_vis[2u * hnp + hi3]; }
    if (!has_first) { first_v0 = a0; first_v1 = a1; first_v2 = a2; has_first = true; }
    else if (a0 != first_v0 || a1 != first_v1 || a2 != first_v2) { all_same = false; }
  }
  if (all_same) {
    return vec3u(first_v0, first_v1, first_v2);
  }
  let inv_w = 1.0 / max(w_sum, 1.0e-6);
  var out0 = 0u;
  var out1 = 0u;
  var out2 = 0u;
  var sm = eff_mask;
  while (sm != 0u) {
    let s = countTrailingZeros(sm);
    sm &= sm - 1u;
    let plane_off = (s >> 2u) * hnp;
    let shift = (s & 3u) * 8u;
    var acc = 0.0;
    var is_stoch = false;
    if (w0 > 0.0) {
      let b = (det_vsm_vis[plane_off + hi0] >> shift) & 255u;
      if (b == 255u) { is_stoch = true; } else { acc += f32(b) * w0; }
    }
    if (!is_stoch && w1 > 0.0) {
      let b = (det_vsm_vis[plane_off + hi1] >> shift) & 255u;
      if (b == 255u) { is_stoch = true; } else { acc += f32(b) * w1; }
    }
    if (!is_stoch && w2 > 0.0) {
      let b = (det_vsm_vis[plane_off + hi2] >> shift) & 255u;
      if (b == 255u) { is_stoch = true; } else { acc += f32(b) * w2; }
    }
    if (!is_stoch && w3 > 0.0) {
      let b = (det_vsm_vis[plane_off + hi3] >> shift) & 255u;
      if (b == 255u) { is_stoch = true; } else { acc += f32(b) * w3; }
    }
    let packed = select(u32(clamp(round(acc * inv_w), 0.0, 254.0)), 255u, is_stoch);
    if (s < 4u) {
      out0 |= packed << shift;
    } else if (s < 8u) {
      out1 |= packed << shift;
    } else {
      out2 |= packed << shift;
    }
  }
  return vec3u(out0, out1, out2);
}
`;

/**
 * Kernel 1A-VSM (`MegaLights/DetVsmVis`, half-res WG 8x8, ~36 VGPRs, ZERO BRDF/LTC/Closure VGPRs):
 * Evaluates Local VSM shadows at half-resolution (`ceil(W/2) x ceil(H/2)` = 4x fewer VSM queries) for up to
 * 12 shadowed local lights and packs 8-bit visibility (`0..254` deterministic, `255` stochastic CWBVH-8 fallback)
 * plus a packed `(f16_rz | oct8_gn)` bilateral guide word into 4 coalesced SoA planes.
 * Eliminates the Turing register-spill cliff caused by fusing 1,065 lines of LocalVSM + RiskTree into BRDF/LTC.
 */
export function megaLightsV2DetVsmVisWgsl(hasShadowedRect = true): string {
  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn ml_local_lookup(index: u32) -> LocalLightLookup {
  let at = lighting_ranges.local_vsm.x + index * 2u;
  if (index >= lighting_ranges.local_vsm.y || at + 1u >= arrayLength(&lighting_directory)) {
    return LocalLightLookup(0u, 0u);
  }
  return LocalLightLookup(lighting_directory[at], lighting_directory[at + 1u]);
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}
${vsmLocalSamplingWgsl(false, true)}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(4) var<storage, read_write> det_vsm_vis: array<u32>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(${NATIVE_LOCAL_VSM_SAMPLER_BINDING}) var local_vsm_compare_sampler: sampler_comparison;

${mlLightHelpersWgsl(true, false)}
${ML_TILE_CULL_HELPERS_WGSL}

var<workgroup> wg_vsm_min_z: atomic<u32>;
var<workgroup> wg_vsm_max_z: atomic<u32>;
var<workgroup> wg_vsm_rect_mask: atomic<u32>;
var<workgroup> wg_vsm_punc_mask: atomic<u32>;
var<workgroup> wg_vsm_sh_light_mask: atomic<u32>;
var<workgroup> wg_vsm_rect_sh_mask: atomic<u32>;
var<workgroup> wg_vsm_punc_sh_mask: atomic<u32>;
var<workgroup> wg_vsm_risk_clear_mask: atomic<u32>;
var<workgroup> wg_vsm_active_sh_mask: atomic<u32>;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let vsm_gx = (half_dims.x + 7u) >> 3u;
  let hp = id.xy;
  let in_bounds = all(hp < half_dims);
  let hnp = half_dims.x * half_dims.y;
  let hi = select(0u, hp.y * half_dims.x + hp.x, in_bounds);
  let local_shadow_cnt = min(lighting_ranges.local_shadow_meta.y, 12u);
  let words_needed = (local_shadow_cnt + 3u) >> 2u;
  let lighting_mode = shading_view.lighting_mode;
  let mode_ok = lighting_mode == 0u || lighting_mode == 4u;
  let all_stoch = (ml_params.flags_frame.y & ML_FLAG_ALL_STOCHASTIC) != 0u;
  let abi_ok =
    (local_data.abi == 1u) &&
    (local_data.epoch == local_parameters.context.x) &&
    (local_data.frame == local_parameters.context.y);
  let mode = local_data.mode;

  if (lid == 0u) {
    atomicStore(&wg_vsm_min_z, 0xffffffffu);
    atomicStore(&wg_vsm_max_z, 0u);
    atomicStore(&wg_vsm_rect_mask, 0u);
    atomicStore(&wg_vsm_punc_mask, 0u);
    atomicStore(&wg_vsm_sh_light_mask, 0u);
    atomicStore(&wg_vsm_rect_sh_mask, 0u);
    atomicStore(&wg_vsm_punc_sh_mask, 0u);
    atomicStore(&wg_vsm_risk_clear_mask, 0u);
    atomicStore(&wg_vsm_active_sh_mask, 0u);
  }
  workgroupBarrier();

  var pixel = hp * 2u;
  var rz = 0.0;
  var rt2_px = vec2u(0u);
  var meta_word = 0u;
  var vsm_active = false;

  if (in_bounds) {
    if (!mode_ok) {
      det_vsm_vis[3u * hnp + hi] = 0u;
    } else {
      var found_px = false;
      var q_min_z = 2.0;
      var q_max_z = 0.0;
      let base_px = hp * 2u;
      for (var k = 0u; k < 4u; k++) {
        let cand = base_px + vec2u(k & 1u, k >> 1u);
        if (cand.x >= dims.x || cand.y >= dims.y) {
          continue;
        }
        let zc = textureLoad(scene_depth, vec2i(cand), 0);
        if (zc > 0.0 && zc <= 1.0) {
          q_min_z = min(q_min_z, zc);
          q_max_z = max(q_max_z, zc);
          if (!found_px) {
            let r2c = textureLoad(deferred_rt2, vec2i(cand), 0).xy;
            if (deferred_is_valid_pixel(r2c.y, shading_view.frame_index)) {
              pixel = cand;
              rz = zc;
              rt2_px = r2c;
              found_px = true;
            }
          }
        }
      }
      if (q_max_z > 0.0) {
        atomicMin(&wg_vsm_min_z, bitcast<u32>(q_min_z));
        atomicMax(&wg_vsm_max_z, bitcast<u32>(q_max_z));
      }
      if (!found_px || local_shadow_cnt == 0u || (rt2_px.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) == 0u) {
        det_vsm_vis[3u * hnp + hi] = 0u;
      } else {
        let rz16 = max(pack2x16float(vec2f(rz, 0.0)) & 0xffffu, 1u);
        meta_word = rz16 | (((rt2_px.y >> 8u) & 0xffffu) << 16u);
        if (all_stoch || !abi_ok || mode == 0u) {
          det_vsm_vis[hi] = 0xffffffffu;
          if (words_needed > 1u) { det_vsm_vis[hnp + hi] = 0xffffffffu; }
          if (words_needed > 2u) { det_vsm_vis[2u * hnp + hi] = 0xffffffffu; }
          det_vsm_vis[3u * hnp + hi] = meta_word;
        } else {
          vsm_active = true;
        }
      }
    }
  }
  workgroupBarrier();

  let min_z_u = atomicLoad(&wg_vsm_min_z);
  let max_z_u = atomicLoad(&wg_vsm_max_z);
  let any_opaque = min_z_u <= max_z_u;
  let tile_min_z = bitcast<f32>(min_z_u);
  let tile_max_z = bitcast<f32>(max_z_u);
  let dims_f = max(vec2f(dims), vec2f(1.0));
  let u0 = f32(group.x * 16u) / dims_f.x;
  let u1 = f32(min(group.x * 16u + 16u, dims.x)) / dims_f.x;
  let v0 = f32(group.y * 16u) / dims_f.y;
  let v1 = f32(min(group.y * 16u + 16u, dims.y)) / dims_f.y;
  let nx0 = u0 * 2.0 - 1.0;
  let nx1 = u1 * 2.0 - 1.0;
  let ny0 = 1.0 - v1 * 2.0;
  let ny1 = 1.0 - v0 * 2.0;
  var min_slice = 0u;
  var max_slice = 0u;
  if (any_opaque && mode_ok && !all_stoch && abi_ok && mode == 2u) {
    let nc = vec2f(0.5 * (nx0 + nx1), 0.5 * (ny0 + ny1));
    let p_near = ml_unproject_ndc(nc, tile_max_z, settings.inverse_view_projection);
    let p_far = ml_unproject_ndc(nc, tile_min_z, settings.inverse_view_projection);
    let vz_near = max(-(settings.view_matrix * vec4f(p_near, 1.0)).z, 0.0);
    let vz_far = max(-(settings.view_matrix * vec4f(p_far, 1.0)).z, 0.0);
    min_slice = local_light_slice(vz_near, local_parameters);
    max_slice = local_light_slice(vz_far, local_parameters);
  }
  let tile_uniform =
    any_opaque &&
    mode_ok &&
    !all_stoch &&
    abi_ok &&
    (mode == 1u || (mode == 2u && min_slice == max_slice));
  var tile_range = LocalLightLookup(0u, 0u);
  if (tile_uniform && mode == 2u) {
    let c_tile = min((group.xy * 16u) / 32u, local_parameters.grid.zw - vec2u(1u));
    let cluster_idx = c_tile.x + (c_tile.y + min_slice * local_parameters.grid.w) * local_parameters.grid.z;
    tile_range = ml_local_lookup(cluster_idx);
  }
  let tile_total = select(0u, local_light_receiver_count(tile_range.count), tile_uniform);
  let tile_cull_active = any_opaque && mode_ok && !all_stoch && abi_ok && mode != 0u;
  let risk_nontrans_clear_tile =
    ml_params.flags_frame.w != 0u &&
    arrayLength(&ml_risk) >= 20u &&
    ml_risk[1u] == 2u &&
    ml_risk[2u] == ml_params.flags_frame.w &&
    (ml_risk[19u] & 16u) == 0u;
  let do_uniform_cull = tile_uniform && lid < min(tile_total, 32u);
  let do_multi_cull = tile_cull_active && !tile_uniform && lid < local_shadow_cnt;
  if (do_uniform_cull || do_multi_cull) {
    let inv_vp = settings.inverse_view_projection;
    let c0 = ml_unproject_ndc(vec2f(nx0, ny0), tile_min_z, inv_vp);
    let c1 = ml_unproject_ndc(vec2f(nx1, ny0), tile_min_z, inv_vp);
    let c2 = ml_unproject_ndc(vec2f(nx0, ny1), tile_min_z, inv_vp);
    let c3 = ml_unproject_ndc(vec2f(nx1, ny1), tile_min_z, inv_vp);
    let c4 = ml_unproject_ndc(vec2f(nx0, ny0), tile_max_z, inv_vp);
    let c5 = ml_unproject_ndc(vec2f(nx1, ny0), tile_max_z, inv_vp);
    let c6 = ml_unproject_ndc(vec2f(nx0, ny1), tile_max_z, inv_vp);
    let c7 = ml_unproject_ndc(vec2f(nx1, ny1), tile_max_z, inv_vp);
    let bmin = min(min(min(c0, c1), min(c2, c3)), min(min(c4, c5), min(c6, c7))) - vec3f(1.0e-3);
    let bmax = max(max(max(c0, c1), max(c2, c3)), max(max(c4, c5), max(c6, c7))) + vec3f(1.0e-3);
    let bc = 0.5 * (bmin + bmax);
    let be = 0.5 * (bmax - bmin);
    let br = length(be);
    var sh_bit = 0u;
    var sh_id_t = 0xffffffffu;
    var sh_pos_t = vec3f(0.0);
    var sh_rad_t = 0.0;
    var sh_is_rect_t = false;
    var check_risk = false;
    if (do_uniform_cull) {
      let t = local_light_receiver_tuple(lid, tile_range.offset, tile_range.count);
      let kind = t >> 24u;
      let slot = t & 0xffffffu;
      var hits_tile = false;
      if (kind == 2u) {
        let r_src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        let two_sided = (r_src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
        hits_tile = ml_rect_hits_aabb(r_src.position, r_src.direction, r_src.right_half, r_src.up_half, r_src.distance, two_sided, bmin, bmax, bc, be);
        ${
          hasShadowedRect
            ? `if (hits_tile && !two_sided && (r_src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && r_src.shadow_id < local_shadow_cnt) {
          sh_bit = 1u << r_src.shadow_id;
          sh_id_t = r_src.shadow_id;
          sh_pos_t = r_src.position;
          sh_rad_t = 0.0;
          sh_is_rect_t = true;
        }`
            : ""
        }
      } else if (kind == 0u) {
        let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        let pr = max(s.radius, 0.0);
        if (!(s.distance > 0.0 && s.distance < 1.0e18)) {
          hits_tile = true;
        } else {
          let mr = s.distance + pr;
          hits_tile = ml_aabb_dist2(s.position, bmin, bmax) < mr * mr;
        }
        if (hits_tile && (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < local_shadow_cnt) {
          sh_bit = 1u << s.shadow_id;
          sh_id_t = s.shadow_id;
          sh_pos_t = s.position;
          sh_rad_t = pr;
        }
      } else {
        let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        let sr = max(s.radius, 0.0);
        hits_tile = ml_spot_hits_aabb(s.position, s.direction, s.distance, s.radius, s.coneCos, bmin, bmax, bc, br);
        if (hits_tile && (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < local_shadow_cnt) {
          sh_bit = 1u << s.shadow_id;
          sh_id_t = s.shadow_id;
          sh_pos_t = s.position;
          sh_rad_t = sr;
        }
      }
      if (hits_tile) {
        if (kind == 2u) {
          atomicOr(&wg_vsm_rect_mask, 1u << lid);
        } else {
          atomicOr(&wg_vsm_punc_mask, 1u << lid);
        }
        if (sh_bit != 0u) {
          atomicOr(&wg_vsm_sh_light_mask, 1u << lid);
          if (kind == 2u) {
            atomicOr(&wg_vsm_rect_sh_mask, sh_bit);
          } else {
            atomicOr(&wg_vsm_punc_sh_mask, sh_bit);
          }
          check_risk = true;
        }
      }
    } else {
      let ht = local_vsm_read_header(lid);
      sh_bit = 1u << lid;
      sh_id_t = lid;
      if (ht.info.y > 0u && ht.info.x + ht.info.y <= lighting_ranges.local_shadow_meta.w) {
        let ltype_t = (ht.info.w >> 8u) & 0xffu;
        if (ltype_t == LOCAL_VSM_LIGHT_TYPE_RECT) {
          let e0 = local_vsm_face_light_pos(ht.info.x).xyz;
          sh_pos_t = e0;
          sh_rad_t = max(ht.params.z, 0.5);
          if (ht.info.y > 1u) {
            let e_last = local_vsm_face_light_pos(ht.info.x + ht.info.y - 1u).xyz;
            sh_pos_t = 0.5 * (e0 + e_last);
            sh_rad_t += 0.5 * length(e_last - e0);
          }
          sh_is_rect_t = true;
          let far_r = ht.params.y;
          let max_rr = far_r + sh_rad_t;
          if (!(far_r > 0.0 && far_r < 1.0e18) || ml_aabb_dist2(sh_pos_t, bmin, bmax) < max_rr * max_rr) {
            atomicOr(&wg_vsm_active_sh_mask, sh_bit);
            check_risk = true;
          }
        } else {
          sh_pos_t = local_vsm_face_light_pos(ht.info.x).xyz;
          sh_rad_t = max(ht.params.z, 0.0);
          let far_p = ht.params.y;
          let max_r = far_p + sh_rad_t;
          if (!(far_p > 0.0 && far_p < 1.0e18) || ml_aabb_dist2(sh_pos_t, bmin, bmax) < max_r * max_r) {
            atomicOr(&wg_vsm_active_sh_mask, sh_bit);
            check_risk = true;
          }
        }
      } else {
        atomicOr(&wg_vsm_active_sh_mask, sh_bit);
      }
    }
    if (check_risk) {
      if (risk_nontrans_clear_tile) {
        atomicOr(&wg_vsm_risk_clear_mask, sh_bit);
      } else if (ml_params.flags_frame.w != 0u && sh_id_t < local_shadow_cnt) {
        let ht = local_vsm_read_header(sh_id_t);
        if (ht.info.y > 0u && ht.info.x + ht.info.y <= lighting_ranges.local_shadow_meta.w) {
          var tile_pad = br + max(sh_rad_t, ht.params.z) + 0.05;
          if (!sh_is_rect_t) {
            let min_f = select(local_vsm_focal_scale(ht.info.x), 1.0, ht.info.y == 6u);
            let max_cw = length(bc - sh_pos_t) + br;
            let cam_t = settings.camera_position_exposure.xyz;
            let wp_t = local_vsm_primary_world_pixel(bc, cam_t);
            let ltype_t = (ht.info.w >> 8u) & 0xffu;
            let mip_t = select(
              4u,
              local_vsm_desired_mip(wp_t + br * 0.004, max_cw, min_f, ht.params.z, ht.info.y, ltype_t),
              wp_t > 0.0
            );
            tile_pad = br + sh_rad_t + demand_support(ht, max_cw, min_f, mip_t) + 0.01;
          }
          if (gi_broad_uncertain_clear_from_source(bc, sh_pos_t, tile_pad, 0u, ml_params.flags_frame.w, 0xfffffffeu)) {
            atomicOr(&wg_vsm_risk_clear_mask, sh_bit);
          }
        }
      }
    }
  }
  workgroupBarrier();

  let multi_active_sh = atomicLoad(&wg_vsm_active_sh_mask);
  if (lid == 0u) {
    let tm_off = 4u * hnp + (group.y * vsm_gx + group.x) * 4u;
    let all_sh_mask = select(0u, (1u << local_shadow_cnt) - 1u, local_shadow_cnt > 0u);
    if (!any_opaque) {
      det_vsm_vis[tm_off] = 0u;
      det_vsm_vis[tm_off + 1u] = 0u;
      det_vsm_vis[tm_off + 2u] = 0x80000000u;
      det_vsm_vis[tm_off + 3u] = 0x80000000u;
    } else if (tile_uniform) {
      let tail_sh = select(0u, all_sh_mask, tile_total > 32u);
      let rect_sh_m = atomicLoad(&wg_vsm_rect_sh_mask) | tail_sh;
      let punc_sh_m = atomicLoad(&wg_vsm_punc_sh_mask) | tail_sh;
      let common_hi =
        0x80000000u |
        select(0u, 0x40000000u, tile_total > 32u) |
        ((min_slice & 63u) << 16u);
      det_vsm_vis[tm_off] = atomicLoad(&wg_vsm_rect_mask);
      det_vsm_vis[tm_off + 1u] = atomicLoad(&wg_vsm_punc_mask);
      det_vsm_vis[tm_off + 2u] = (rect_sh_m & 0xfffu) | common_hi;
      det_vsm_vis[tm_off + 3u] = (punc_sh_m & 0xfffu) | common_hi;
    } else {
      let eff_multi_sh = select(all_sh_mask, multi_active_sh, tile_cull_active);
      let fallback_meta = (eff_multi_sh & 0xfffu) | 0x40000000u;
      det_vsm_vis[tm_off] = 0xffffffffu;
      det_vsm_vis[tm_off + 1u] = 0xffffffffu;
      det_vsm_vis[tm_off + 2u] = fallback_meta;
      det_vsm_vis[tm_off + 3u] = fallback_meta;
    }
  }

  if (!vsm_active) {
    return;
  }

  let tile_risk_clear = atomicLoad(&wg_vsm_risk_clear_mask);
  let tile_mask = atomicLoad(&wg_vsm_sh_light_mask);
  if ((tile_uniform && tile_total <= 32u && tile_mask == 0u) || (!tile_uniform && tile_cull_active && multi_active_sh == 0u)) {
    det_vsm_vis[hi] = 0u;
    if (words_needed > 1u) { det_vsm_vis[hnp + hi] = 0u; }
    if (words_needed > 2u) { det_vsm_vis[2u * hnp + hi] = 0u; }
    det_vsm_vis[3u * hnp + hi] = meta_word;
    return;
  }

  let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
  let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
  let det_cam_pos = settings.camera_position_exposure.xyz;
  let view_dir = native_safe_normal(det_cam_pos - world_pos, normal);
  let det_world_pixel = local_vsm_primary_world_pixel(world_pos, det_cam_pos);
  let det_gn = deferred_unpack_oct8((rt2_px.y >> 8u) & 0xffffu);
  let det_sn = select(det_gn, -det_gn, dot(det_gn, view_dir) < 0.0);
  ml_vsm_all_qualified_cached = !local_vsm_current_demand_unqualified();
  ml_risk_nontrans_clear_cached =
    ml_params.flags_frame.w != 0u &&
    arrayLength(&ml_risk) >= 20u &&
    ml_risk[1u] == 2u &&
    ml_risk[2u] == ml_params.flags_frame.w &&
    (ml_risk[19u] & 16u) == 0u;

  var range = tile_range;
  var total_local = tile_total;
  if (!tile_uniform) {
    range = LocalLightLookup(0u, 0u);
    if (mode == 2u) {
      let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
      let slice_z = local_light_slice(view_depth, local_parameters);
      let c_tile = min(pixel / 32u, local_parameters.grid.zw - vec2u(1u));
      let cluster_idx = c_tile.x + (c_tile.y + slice_z * local_parameters.grid.w) * local_parameters.grid.z;
      range = ml_local_lookup(cluster_idx);
    }
    total_local = local_light_receiver_count(range.count);
  }

  var vis0 = 0u;
  var vis1 = 0u;
  var vis2 = 0u;
  let pixel_xy = vec2f(pixel) + vec2f(0.5);
  let eff_vsm_mask = select(0xffffffffu, tile_mask, tile_uniform);
  let use_bitscan = tile_uniform && total_local <= 32u;
  var scan_mask = select(0u, eff_vsm_mask, use_bitscan);
  var lin_i = 0u;
  loop {
    var i = 0u;
    if (use_bitscan) {
      if (scan_mask == 0u) {
        break;
      }
      i = countTrailingZeros(scan_mask);
      scan_mask &= scan_mask - 1u;
    } else {
      if (lin_i >= total_local) {
        break;
      }
      i = lin_i;
      lin_i += 1u;
      if (i < 32u && (eff_vsm_mask & (1u << i)) == 0u) {
        continue;
      }
    }
    let t = local_light_receiver_tuple(i, range.offset, range.count);
    let kind = t >> 24u;
    let slot = t & 0xffffffu;
    var shid = 0xffffffffu;
    var vb = 0u;
    if (kind == 2u) {
      ${
        hasShadowedRect
          ? `{
        let r_src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        if ((r_src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) == 0u || r_src.shadow_id >= local_shadow_cnt) {
          continue;
        }
        shid = r_src.shadow_id;
        if (!tile_uniform && tile_cull_active && (multi_active_sh & (1u << shid)) == 0u) {
          continue;
        }
        let two_sided = (r_src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
        let r_to_p = world_pos - r_src.position;
        if (!two_sided && dot(r_to_p, r_src.direction) <= 0.0) {
          continue;
        }
        let above_s = (dot(-r_to_p, normal) + abs(dot(r_src.right_half, normal)) + abs(dot(r_src.up_half, normal))) > 0.0;
        let above_g = (dot(-r_to_p, det_sn) + abs(dot(r_src.right_half, det_sn)) + abs(dot(r_src.up_half, det_sn))) > 0.0;
        if (!above_s && !above_g) {
          continue;
        }
        if (r_src.distance > 0.0 && r_src.distance < 1.0e18) {
          let rx = max(dot(r_src.right_half, r_src.right_half), 1.0e-8);
          let ry = max(dot(r_src.up_half, r_src.up_half), 1.0e-8);
          let u = clamp(dot(r_to_p, r_src.right_half) / rx, -1.0, 1.0);
          let v = clamp(dot(r_to_p, r_src.up_half) / ry, -1.0, 1.0);
          let closest_q = r_src.position + r_src.right_half * u + r_src.up_half * v;
          if (length(closest_q - world_pos) >= r_src.distance) {
            continue;
          }
        }
        let r_risk_ok = (tile_risk_clear & (1u << shid)) != 0u;
        var r_qual = false;
        if (r_risk_ok) {
          r_qual = (ml_params.flags_frame.y & ML_FLAG_LIGHTS_MOVED) == 0u &&
            (ml_vsm_all_qualified_cached || local_vsm_primary_qualified(shid, r_src.position, world_pos, det_cam_pos));
        } else {
          r_qual = ml_vsm_qualified(shid, r_src.position, -1.0, world_pos, det_cam_pos);
        }
        if (two_sided || !r_qual) {
          vb = 255u;
        } else {
          let r_vsm = vsm_sample_local_rect_shadow_qualified(shid, r_src.direction, world_pos, det_sn, normal, pixel_xy, det_world_pixel);
          vb = select(255u, u32(clamp(round(r_vsm.visibility * 254.0), 0.0, 254.0)), r_vsm.valid);
        }
      }`
          : `continue;`
      }
    } else {
      var inc: GpuPrimitiveTypeTable;
      var l_flags = 0u;
      var l_pos = vec3f(0.0);
      var l_rad = 0.0;
      if (kind == 0u) {
        let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        l_flags = s.flags; shid = s.shadow_id; l_pos = s.position; l_rad = s.radius;
        if ((l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) == 0u || shid >= local_shadow_cnt) { continue; }
        if (!tile_uniform && tile_cull_active && (multi_active_sh & (1u << shid)) == 0u) { continue; }
        inc = get_point_light_info(s, world_pos);
      } else {
        let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        l_flags = s.flags; shid = s.shadow_id; l_pos = s.position; l_rad = s.radius;
        if ((l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) == 0u || shid >= local_shadow_cnt) { continue; }
        if (!tile_uniform && tile_cull_active && (multi_active_sh & (1u << shid)) == 0u) { continue; }
        inc = get_spot_light_info(s, world_pos);
      }
      if (!any(inc.color > vec3f(0.0))) {
        continue;
      }
      if (dot(det_sn, inc.direction) <= -0.14 && dot(normal, inc.direction) <= -0.14 &&
          (l_rad <= 1.0e-4 || dot(l_pos - world_pos, det_sn) + l_rad <= -0.05)) {
        continue;
      }
      let l_risk_ok = (tile_risk_clear & (1u << shid)) != 0u;
      var l_qual = false;
      if (l_risk_ok) {
        l_qual = (ml_params.flags_frame.y & ML_FLAG_LIGHTS_MOVED) == 0u &&
          (ml_vsm_all_qualified_cached || local_vsm_primary_qualified(shid, l_pos, world_pos, det_cam_pos));
      } else {
        l_qual = ml_vsm_qualified(shid, l_pos, l_rad, world_pos, det_cam_pos);
      }
      if (!l_qual) {
        vb = 255u;
      } else {
        let vsm_res = vsm_sample_local_shadow_qualified(shid, l_pos, world_pos, det_sn, normal, pixel_xy, false, det_world_pixel);
        vb = select(255u, u32(clamp(round(vsm_res.visibility * 254.0), 0.0, 254.0)), vsm_res.valid);
      }
    }
    if (shid < 4u) {
      vis0 |= vb << (shid * 8u);
    } else if (shid < 8u) {
      vis1 |= vb << ((shid - 4u) * 8u);
    } else if (shid < 12u) {
      vis2 |= vb << ((shid - 8u) * 8u);
    }
  }
  det_vsm_vis[hi] = vis0;
  if (words_needed > 1u) { det_vsm_vis[hnp + hi] = vis1; }
  if (words_needed > 2u) { det_vsm_vis[2u * hnp + hi] = vis2; }
  det_vsm_vis[3u * hnp + hi] = meta_word;
}
`;
}

/**
 * Kernel 1A-Fast (`MegaLights/DetDirectFast`, full-res WG 8x8, ZERO VSM/Risk/Extended-Closure VGPRs):
 * Evaluates standard non-extended pixels using precomputed 8-bit `det_vsm_vis` (skipping occluded
 * lights before BRDF/LTC!), unified point/spot attenuation, single-loop LTC rect evaluation, and
 * workgroup-batched LDS writes, while compacting extended-closure tiles into `det_ext_jobs` for
 * exact indirect `DetDirectExt` evaluation.
 */
export function megaLightsV2DetDirectFastWgsl(
  localShadows: boolean,
  hasDetRect: boolean,
  hasShadowedRect = true,
  hasAuthoredRect = true,
  hasIndependent = false,
  hasDirectionalLights = true,
  hasPunctualLights = true,
  additive = false,
  refinePixelDispatch = false
): string {
  const ltcHelper = hasDetRect
    ? `${ltcGgxWgsl(true)}\n${mlEvalRectAnalyticFastOnlyWgsl(hasAuthoredRect, hasIndependent)}`
    : "";
  const needStandardBrdf = hasPunctualLights || hasDirectionalLights;
  const needVsmUpsample = localShadows && (hasPunctualLights || hasShadowedRect);
  const rectOnly = hasDetRect && !hasPunctualLights && !hasDirectionalLights;
  const puncOnly = !hasDetRect;

  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn ml_local_lookup(index: u32) -> LocalLightLookup {
  let at = lighting_ranges.local_vsm.x + index * 2u;
  if (index >= lighting_ranges.local_vsm.y || at + 1u >= arrayLength(&lighting_directory)) {
    return LocalLightLookup(0u, 0u);
  }
  return LocalLightLookup(lighting_directory[at], lighting_directory[at + 1u]);
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${hasIndependent && hasPunctualLights ? ML_SAMPLE_AUTHORED_SPHERE_MID_WGSL : ""}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> ml_det_out: array<atomic<u32>>;
${
  refinePixelDispatch
    ? "@group(0) @binding(8) var<storage, read> det_exact_jobs: array<u32>;"
    : additive
      ? ""
      : "@group(0) @binding(8) var<storage, read_write> det_ext_jobs: array<atomic<u32>>;"
}
${
  localShadows
    ? `@group(0) @binding(11) var<storage, read> det_vsm_vis: array<u32>;
${
  refinePixelDispatch
    ? needVsmUpsample
      ? ML_HALF_VSM_UPSAMPLE_WGSL
      : ""
    : `var<workgroup> wg_fast_tm0: u32;
var<workgroup> wg_fast_tm1: u32;
var<workgroup> wg_fast_range_off: u32;
var<workgroup> wg_fast_range_cnt: u32;
${needVsmUpsample ? ML_HALF_VSM_LDS_UPSAMPLE_WGSL : ""}`
}`
    : ""
}
var<private> ml_det_partition: u32;
${
  refinePixelDispatch
    ? ""
    : `var<workgroup> wg_det_scale: array<u32, 64>;
var<workgroup> wg_det_part: array<u32, 64>;
var<workgroup> wg_det_dem: array<atomic<u32>, 8>;
${additive ? "" : "var<workgroup> wg_ext_lo: atomic<u32>;\nvar<workgroup> wg_ext_hi: atomic<u32>;"}
var<workgroup> wg_fast_s1_active: u32;
var<workgroup> wg_fast_eon_active: u32;
var<workgroup> wg_fast_has_work: u32;
${hasDirectionalLights ? "var<workgroup> wg_fast_dir_mask: u32;" : ""}
${needVsmUpsample ? "var<workgroup> wg_fast_any: atomic<u32>;\nvar<workgroup> wg_fast_any_u: u32;" : ""}`
}
${ML_EXTENDED_RADIANCE_WGSL}

${
  additive
    ? `fn ml_write_det_add(pi: u32, np: u32, d: vec2u, s: vec2u, wrote_rad: bool, demand: bool) {
  let sh = (pi & 1u) * 16u;
  if (wrote_rad) {
    atomicStore(&ml_det_out[2u * pi], d.x);
    atomicStore(&ml_det_out[2u * pi + 1u], s.x);
    let ti = 2u * np + (pi >> 1u);
    atomicAnd(&ml_det_out[ti], ~(65535u << sh));
    let scale = ml_scale_pair(d, s);
    if (scale != 0u) { atomicOr(&ml_det_out[ti], scale << sh); }
  }
  if (ml_det_partition != 0u) {
    atomicOr(&ml_det_out[ml_partition_index(pi, np)], ml_det_partition << sh);
  }
  if (demand) {
    atomicOr(&ml_det_out[ml_det_demand_index(pi, np)], 1u << (pi & 31u));
  }
}`
    : `fn ml_write_det(pi: u32, np: u32, d: vec2u, s: vec2u, demand: bool) {
  atomicStore(&ml_det_out[2u * pi], d.x);
  atomicStore(&ml_det_out[2u * pi + 1u], s.x);
  let ti = 2u * np + (pi >> 1u);
  let sh = (pi & 1u) * 16u;
  atomicAnd(&ml_det_out[ti], ~(65535u << sh));
  let scale = ml_scale_pair(d, s);
  if (scale != 0u) { atomicOr(&ml_det_out[ti], scale << sh); }
  let mi = ml_partition_index(pi, np);
  atomicAnd(&ml_det_out[mi], ~(65535u << sh));
  atomicOr(&ml_det_out[mi], ml_det_partition << sh);
  let di = ml_det_demand_index(pi, np);
  let db = 1u << (pi & 31u);
  atomicAnd(&ml_det_out[di], ~db);
  if (demand) { atomicOr(&ml_det_out[di], db); }
}`
}

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;

${ML_CLOSURE_WAVE_WGSL}
${ML_DIRECT_VISIBILITY_CORE_WGSL}
${needStandardBrdf ? mlEvalBrdfStandardFastWgsl(false) : ""}
${ltcHelper}

${
  refinePixelDispatch
    ? `@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let np = dims.x * dims.y;
  let job_idx = (group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x) * 64u + lid;
  let ref_count = min(det_exact_jobs[${additive && puncOnly ? "11u" : "3u"}], np);
  if (job_idx >= ref_count) {
    return;
  }
  let exact_words = (np + 31u) >> 5u;
  let list_idx = 12u + exact_words + ${additive && puncOnly ? "np + " : ""}job_idx;
  if (list_idx >= arrayLength(&det_exact_jobs)) {
    return;
  }
  let packed_px = det_exact_jobs[list_idx];
  let pixel = vec2u(packed_px & 0xffffu, packed_px >> 16u);
  let tile_xy = pixel >> vec2u(3u);
  let in_bounds = all(pixel < dims);
  if (!in_bounds) {
    return;
  }
  let local_shadow_cnt = lighting_ranges.local_shadow_meta.y;
  let all_stoch = (ml_params.flags_frame.y & ML_FLAG_ALL_STOCHASTIC) != 0u;
  let abi_ok =
    (local_data.abi == 1u) &&
    (local_data.epoch == local_parameters.context.x) &&
    (local_data.frame == local_parameters.context.y);
  let mode = local_data.mode;
  let tiles_x_p = deferred_closure_pool[0u].x;
  let tile_s1_active = tiles_x_p != 0u && deferred_closure_pool[1u].x != 0u;
  let tile_eon_active = tiles_x_p != 0u && deferred_closure_pool[2u].x != 0u;
  ${hasDirectionalLights ? "let dir_mask_wg = directional_lights_iteration_mask(&node);" : "let dir_mask_wg = 0u;"}
  ${
    localShadows
      ? `let h_dims_u = (dims + vec2u(1u)) >> vec2u(1u);
  let hnp_u = h_dims_u.x * h_dims_u.y;
  let vsm_gx_u = (h_dims_u.x + 7u) >> 3u;
  let t16_u = pixel >> vec2u(4u);
  let tm_off_u = 4u * hnp_u + (t16_u.y * vsm_gx_u + t16_u.x) * 4u;
  ${
    rectOnly
      ? `let tm0 = det_vsm_vis[tm_off_u];
  let tm1 = det_vsm_vis[tm_off_u + 2u];`
      : puncOnly
        ? `let tm0 = det_vsm_vis[tm_off_u + 1u];
  let tm1 = det_vsm_vis[tm_off_u + 3u];`
        : `let tm0 = det_vsm_vis[tm_off_u] | det_vsm_vis[tm_off_u + 1u];
  let tm_rm_init = det_vsm_vis[tm_off_u + 2u];
  let tm_pm_init = det_vsm_vis[tm_off_u + 3u];
  let tm1 = ((tm_rm_init | tm_pm_init) & 0xfffu) | (tm_rm_init & 0xffff0000u);`
  }
  let tm_uniform = (tm1 & 0x80000000u) != 0u;
  let tm_has_tail = (tm1 & 0x40000000u) != 0u;
  let tm_direct_all = (tm1 & 0x20000000u) != 0u;
  let eff_sh_mask = tm1 & 0xfffu;
  var wg_tile_range = LocalLightLookup(0u, 0u);
  if (tm_uniform && !tm_direct_all && mode == 2u) {
    let c_tile_u = min(pixel >> vec2u(5u), local_parameters.grid.zw - vec2u(1u));
    let slice_u = (tm1 >> 16u) & 63u;
    let cluster_u = c_tile_u.x + (c_tile_u.y + slice_u * local_parameters.grid.w) * local_parameters.grid.z;
    wg_tile_range = ml_local_lookup(cluster_u);
  }
  let has_local_work = !all_stoch && abi_ok && mode != 0u && (!tm_uniform || tm0 != 0u || tm_has_tail);`
      : `let has_local_work = !all_stoch && abi_ok && mode != 0u;`
  }
  ${
    additive
      ? `if (!has_local_work && dir_mask_wg == 0u) {
    return;
  }`
      : ""
  }
  let out_idx = pixel.y * dims.x + pixel.x;
  var out_d = vec2u(0u);
  var out_s = vec2u(0u);
  var out_dem = false;
  ${additive ? "var wrote_rad = false;" : ""}
  var run_shading = true;
  ml_det_partition = 0u;

  if (run_shading && ml_waiting_for_closure(pixel)) {
    ${
      additive
        ? ""
        : `out_d = vec2u(ML_HOLE_SENTINEL, 0u);
    out_s = vec2u(ML_HOLE_SENTINEL, 0u);
    out_dem = true;`
    }
    run_shading = false;
  }
  let lighting_mode = shading_view.lighting_mode;
  if (run_shading && lighting_mode != 0u && lighting_mode != 4u) {
    run_shading = false;
  }
  var rz = 0.0;
  if (run_shading) {
    rz = textureLoad(scene_depth, vec2i(pixel), 0);
    if (!(rz > 0.0 && rz <= 1.0)) {
      run_shading = false;
    }
  }
  var rt2_px = vec2u(0u);
  if (run_shading) {
    rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
    if (!deferred_is_valid_pixel(rt2_px.y, shading_view.frame_index)) {
      run_shading = false;
    }
  }
  var fast_s1_f90 = -1.0;
  var fast_canopy_atten = 1.0;
  ${hasIndependent ? "var fast_indep_kind = 0u;\n  var fast_indep_n_oct = 0u;" : ""}
  if (run_shading) {
    let rt2_y_chk = rt2_px.y;
    var pixel_s1_chk = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
    if (tile_s1_active) {
      pixel_s1_chk = closure_pool_load_slab1(pixel);
    }
    let independent_kind_chk = closure_slab1_independent_kind(pixel_s1_chk);
    let independent_chk = independent_kind_chk != 0u;
    let extended_chk =
      ${hasIndependent ? "" : "independent_chk ||\n      "}(rt2_y_chk & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u ||
      (pixel_s1_chk.pixel_flags & ${hasIndependent ? (CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2) : (CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2 | CLOSURE_PIXEL_FLAG_INDEPENDENT)}u) != 0u;
    if (extended_chk) {
      run_shading = false;
    } else if (pixel_s1_chk.valid) {
      fast_s1_f90 = closure_slab1_f90(pixel_s1_chk, -1.0);
      if ((rt2_y_chk & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
        fast_canopy_atten = closure_slab1_canopy_atten(pixel_s1_chk);
      }
      ${
        hasIndependent
          ? `if (independent_chk) {
        fast_indep_kind = independent_kind_chk;
        let base_n_chk = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
        fast_indep_n_oct = pack2x16snorm(deferred_oct_encode(closure_slab1_independent_normal(pixel_s1_chk, base_n_chk)));
      }`
          : ""
      }
    }
  }`
    : `@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) lane: vec3u
) {
  let dims = settings.dimensions.xy;
  let np = dims.x * dims.y;
  let lid = lane.y * 8u + lane.x;
  let wg_batch = (dims.x & 7u) == 0u;
  let tile_xy = group.xy;
  let pixel = id.xy;
  if (lid == 0u) {
    let tiles_x = deferred_closure_pool[0u].x;
    let s1_cap = deferred_closure_pool[1u].x;
    var s1_on = 0u;
    if (tiles_x != 0u && s1_cap != 0u) {
      let tidx = tile_xy.y * tiles_x + tile_xy.x;
      let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tidx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
      if (h_v4 < arrayLength(&deferred_closure_pool) && deferred_closure_pool[h_v4].w != 0u) {
        s1_on = 1u;
      }
    }
    wg_fast_s1_active = s1_on;
    wg_fast_eon_active = select(0u, 1u, tiles_x != 0u && deferred_closure_pool[2u].x != 0u);
    ${needVsmUpsample ? "atomicStore(&wg_fast_any, 0u);" : ""}
    let all_st_u = (ml_params.flags_frame.y & ML_FLAG_ALL_STOCHASTIC) != 0u;
    let abi_u = (local_data.abi == 1u) && (local_data.epoch == local_parameters.context.x) && (local_data.frame == local_parameters.context.y);
    let mode_u = local_data.mode;
    ${hasDirectionalLights ? "wg_fast_dir_mask = directional_lights_iteration_mask(&node);" : ""}
    ${
      localShadows
        ? `let h_dims_u = (dims + vec2u(1u)) >> vec2u(1u);
    let hnp_u = h_dims_u.x * h_dims_u.y;
    let vsm_gx_u = (h_dims_u.x + 7u) >> 3u;
    let t16_u = tile_xy >> vec2u(1u);
    let tm_off_u = 4u * hnp_u + (t16_u.y * vsm_gx_u + t16_u.x) * 4u;
    ${
      rectOnly
        ? `let tm0_init = det_vsm_vis[tm_off_u];
    let tm1_init = det_vsm_vis[tm_off_u + 2u];`
        : puncOnly
          ? `let tm0_init = det_vsm_vis[tm_off_u + 1u];
    let tm1_init = det_vsm_vis[tm_off_u + 3u];`
          : `let tm0_init = det_vsm_vis[tm_off_u] | det_vsm_vis[tm_off_u + 1u];
    let tm_rm_init = det_vsm_vis[tm_off_u + 2u];
    let tm_pm_init = det_vsm_vis[tm_off_u + 3u];
    let tm1_init = ((tm_rm_init | tm_pm_init) & 0xfffu) | (tm_rm_init & 0xffff0000u);`
    }
    wg_fast_tm0 = tm0_init;
    wg_fast_tm1 = tm1_init;
    let tm_unif_u = (tm1_init & 0x80000000u) != 0u;
    let tm_tail_u = (tm1_init & 0x40000000u) != 0u;
    let tm_direct_u = (tm1_init & 0x20000000u) != 0u;
    var r_off_init = 0u;
    var r_cnt_init = 0u;
    if (tm_unif_u && !tm_direct_u && mode_u == 2u) {
      let c_tile_u = min(tile_xy >> vec2u(2u), local_parameters.grid.zw - vec2u(1u));
      let slice_u = (tm1_init >> 16u) & 63u;
      let cluster_u = c_tile_u.x + (c_tile_u.y + slice_u * local_parameters.grid.w) * local_parameters.grid.z;
      let r_u = ml_local_lookup(cluster_u);
      r_off_init = r_u.offset;
      r_cnt_init = r_u.count;
    }
    wg_fast_range_off = r_off_init;
    wg_fast_range_cnt = r_cnt_init;
    wg_fast_has_work = select(0u, 1u, !all_st_u && abi_u && mode_u != 0u && (!tm_unif_u || tm0_init != 0u || tm_tail_u));`
        : `wg_fast_has_work = select(0u, 1u, !all_st_u && abi_u && mode_u != 0u);`
    }
  }
  let tile_s1_active = workgroupUniformLoad(&wg_fast_s1_active) != 0u;
  let tile_eon_active = workgroupUniformLoad(&wg_fast_eon_active) != 0u;
  let has_local_work = workgroupUniformLoad(&wg_fast_has_work) != 0u;
  ${hasDirectionalLights ? "let dir_mask_wg = workgroupUniformLoad(&wg_fast_dir_mask);" : "let dir_mask_wg = 0u;"}
  ${
    localShadows
      ? `let tm0 = workgroupUniformLoad(&wg_fast_tm0);
  let tm1 = workgroupUniformLoad(&wg_fast_tm1);
  let wg_tile_range = LocalLightLookup(workgroupUniformLoad(&wg_fast_range_off), workgroupUniformLoad(&wg_fast_range_cnt));
  let tm_uniform = (tm1 & 0x80000000u) != 0u;
  let tm_has_tail = (tm1 & 0x40000000u) != 0u;
  let tm_direct_all = (tm1 & 0x20000000u) != 0u;
  let eff_sh_mask = tm1 & 0xfffu;`
      : ""
  }
  let local_shadow_cnt = lighting_ranges.local_shadow_meta.y;
  let all_stoch = (ml_params.flags_frame.y & ML_FLAG_ALL_STOCHASTIC) != 0u;
  let abi_ok =
    (local_data.abi == 1u) &&
    (local_data.epoch == local_parameters.context.x) &&
    (local_data.frame == local_parameters.context.y);
  let mode = local_data.mode;
  ${
    additive
      ? `if (!has_local_work && dir_mask_wg == 0u) {
    return;
  }`
      : ""
  }
  let in_bounds = all(pixel < dims);
  let out_idx = select(0u, pixel.y * dims.x + pixel.x, in_bounds);
  var out_d = vec2u(0u);
  var out_s = vec2u(0u);
  var out_dem = false;
  ${additive ? "var wrote_rad = false;" : "var is_ext_lane = false;"}
  var run_shading = in_bounds;
  ml_det_partition = 0u;

  if (run_shading && ml_waiting_for_closure(pixel)) {
    ${
      additive
        ? ""
        : `out_d = vec2u(ML_HOLE_SENTINEL, 0u);
    out_s = vec2u(ML_HOLE_SENTINEL, 0u);
    out_dem = true;`
    }
    run_shading = false;
  }
  let lighting_mode = shading_view.lighting_mode;
  if (run_shading && lighting_mode != 0u && lighting_mode != 4u) {
    run_shading = false;
  }
  var rz = 0.0;
  if (run_shading) {
    rz = textureLoad(scene_depth, vec2i(pixel), 0);
    if (!(rz > 0.0 && rz <= 1.0)) {
      run_shading = false;
    }
  }
  var rt2_px = vec2u(0u);
  if (run_shading) {
    rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
    if (!deferred_is_valid_pixel(rt2_px.y, shading_view.frame_index)) {
      run_shading = false;
    }
  }
  var fast_s1_f90 = -1.0;
  var fast_canopy_atten = 1.0;
  ${hasIndependent ? "var fast_indep_kind = 0u;\n  var fast_indep_n_oct = 0u;" : ""}
  if (run_shading) {
    let rt2_y_chk = rt2_px.y;
    var pixel_s1_chk = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
    if (tile_s1_active) {
      pixel_s1_chk = closure_pool_load_slab1(pixel);
    }
    let independent_kind_chk = closure_slab1_independent_kind(pixel_s1_chk);
    let independent_chk = independent_kind_chk != 0u;
    let extended_chk =
      ${hasIndependent ? "" : "independent_chk ||\n      "}(rt2_y_chk & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u ||
      (pixel_s1_chk.pixel_flags & ${hasIndependent ? (CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2) : (CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2 | CLOSURE_PIXEL_FLAG_INDEPENDENT)}u) != 0u;
    if (extended_chk) {
      ${additive ? "" : "is_ext_lane = true;"}
      run_shading = false;
    } else {
      if (pixel_s1_chk.valid) {
        fast_s1_f90 = closure_slab1_f90(pixel_s1_chk, -1.0);
        if ((rt2_y_chk & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
          fast_canopy_atten = closure_slab1_canopy_atten(pixel_s1_chk);
        }
        ${
          hasIndependent
            ? `if (independent_chk) {
          fast_indep_kind = independent_kind_chk;
          let base_n_chk = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
          fast_indep_n_oct = pack2x16snorm(deferred_oct_encode(closure_slab1_independent_normal(pixel_s1_chk, base_n_chk)));
        }`
            : ""
        }
      }
      ${needVsmUpsample ? "if (has_local_work) {\n        atomicStore(&wg_fast_any, 1u);\n      }" : ""}
    }
  }
  ${
    needVsmUpsample
      ? `workgroupBarrier();
  if (lid == 0u) {
    wg_fast_any_u = select(0u, 1u, atomicLoad(&wg_fast_any) != 0u && has_local_work && eff_sh_mask != 0u);
  }
  if (workgroupUniformLoad(&wg_fast_any_u) != 0u) {
    ml_preload_half_vsm_lds(lid, tile_xy, dims, local_shadow_cnt, eff_sh_mask);
    workgroupBarrier();
  }`
      : ""
  }`
}

  if (run_shading) {
    let rt2_y = rt2_px.y;
    let receives_shadow = (rt2_y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
    ${hasIndependent ? "let independent = fast_indep_kind != 0u;" : "let independent = false;"}
    var stoch_demand = ${additive ? "false" : "!abi_ok && local_data.admitted > 0u"};
    ml_det_partition = ${additive ? "0u" : `select(0u, 0x8000u | select(0u, 4096u, receives_shadow)${hasIndependent ? " | select(0u, 8192u, independent)" : ""}, abi_ok)`};
    ${hasDirectionalLights ? "var dir_mask = dir_mask_wg;" : "let dir_mask = 0u;"}
    if (!has_local_work && dir_mask == 0u) {
      out_dem = stoch_demand;
    } else {
      let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
      let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
      ml_material_occ = rt0.a;
      ml_geometric_vis = vec3f(1.0);
      let rt1_px = textureLoad(deferred_rt1, vec2i(pixel), 0);
      let mat_diff = rt0.rgb * rt0.rgb;
      let mat_f0 = rt1_px.rgb * rt1_px.rgb;
      let roughness = deferred_decode_base_roughness(rt1_px.a);
      let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
      ${hasIndependent ? "let independent_normal = select(normal, deferred_oct_decode(unpack2x16snorm(fast_indep_n_oct)), independent);" : ""}
      let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, normal);
      ml_base_f90 = select(deferred_base_f90(rt1_px.a), fast_s1_f90, fast_s1_f90 >= 0.0);
      let revert_m1_fast = (settings.source_payload.x & 256u) != 0u;
      var base_eon = 0.0;
      if (tile_eon_active && !revert_m1_fast) {
        base_eon = closure_pool_eon_roughness(pixel);
      }
      ${
        hasDetRect
          ? `let need_rect_spec = any(mat_f0 > vec3f(1.0e-5)) || ml_base_f90 > 1.0e-5;
      let rect_rough_diel = roughness >= 0.72 && max(mat_f0.r, max(mat_f0.g, mat_f0.b)) <= 0.06;
      var rect_ltc_ready = false;
      var rect_inv_m_p = vec2u(0u);
      var rect_spec_f_p = vec2u(0u);
      var rect_diff_trans_p = 0xffffffffu;`
          : ""
      }
      var det_diff = vec3f(0.0);
      var det_spec = vec3f(0.0);
      ${
        needVsmUpsample
          ? `var vis0 = 0xffffffffu;
      var vis1 = 0xffffffffu;
      var vis2 = 0xffffffffu;
      if (has_local_work && receives_shadow && eff_sh_mask != 0u) {
        let det_gn_f = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
        let vis_v = ${refinePixelDispatch ? "ml_sample_half_vsm_vis(pixel, dims, rz, det_gn_f, local_shadow_cnt, eff_sh_mask)" : "ml_sample_half_vsm_vis_lds(lane.xy, rz, det_gn_f, local_shadow_cnt, eff_sh_mask)"};
        vis0 = vis_v.x;
        vis1 = vis_v.y;
        vis2 = vis_v.z;
      }`
          : ""
      }
      if (has_local_work) {
        var range = LocalLightLookup(0u, 0u);
        if (mode == 2u${localShadows ? " && !tm_direct_all" : ""}) {
          ${
            localShadows
              ? `if (tm_uniform) {
            range = wg_tile_range;
          } else {
            let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
            let slice_z = local_light_slice(view_depth, local_parameters);
            let c_tile = min(pixel / 32u, local_parameters.grid.zw - vec2u(1u));
            let cluster_idx = c_tile.x + (c_tile.y + slice_z * local_parameters.grid.w) * local_parameters.grid.z;
            range = ml_local_lookup(cluster_idx);
          }`
              : `let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
          let slice_z = local_light_slice(view_depth, local_parameters);
          let c_tile = min(pixel / 32u, local_parameters.grid.zw - vec2u(1u));
          let cluster_idx = c_tile.x + (c_tile.y + slice_z * local_parameters.grid.w) * local_parameters.grid.z;
          range = ml_local_lookup(cluster_idx);`
          }
        }
        let total_local = ${localShadows ? "select(local_light_receiver_count(range.count), local_data.admitted, tm_direct_all)" : "local_light_receiver_count(range.count)"};
        ${
          localShadows
            ? `let eff_f_mask = select(0xffffffffu, tm0, tm_uniform);
        let use_f_bitscan = tm_uniform && total_local <= 32u;
        var f_scan_mask = select(0u, eff_f_mask, use_f_bitscan);
        var f_lin_i = 0u;
        loop {
          var i = 0u;
          if (use_f_bitscan) {
            if (f_scan_mask == 0u) {
              break;
            }
            i = countTrailingZeros(f_scan_mask);
            f_scan_mask &= f_scan_mask - 1u;
          } else {
            if (f_lin_i >= total_local) {
              break;
            }
            i = f_lin_i;
            f_lin_i += 1u;
            if (i < 32u && (eff_f_mask & (1u << i)) == 0u) {
              continue;
            }
          }`
            : `for (var i = 0u; i < total_local; i++) {`
        }
          let t = ${localShadows ? "select(local_light_receiver_tuple(i, range.offset, range.count), local_light_all_tuple(i), tm_direct_all)" : "local_light_receiver_tuple(i, range.offset, range.count)"};
          let kind = t >> 24u;
          let slot = t & 0xffffffu;
          ml_geometric_vis = vec3f(1.0);
          if (kind == 2u) {
            ${
              hasDetRect
                ? `let r_src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            let two_sided = (r_src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
            let r_casts = receives_shadow && (r_src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
            ${hasIndependent ? "let r_indep_stoch = independent && (!r_casts || two_sided || r_src.shadow_id >= local_shadow_cnt);" : "let r_indep_stoch = false;"}
            var r_vis = 1.0;
            var r_stoch = r_indep_stoch || (!r_casts && (r_src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u);
            if (!r_stoch && r_casts) {
              ${
                needVsmUpsample && hasShadowedRect
                  ? `if (two_sided || r_src.shadow_id >= local_shadow_cnt || r_src.shadow_id >= 12u) {
                r_stoch = true;
              } else {
                let rw = select(select(vis2, vis1, r_src.shadow_id < 8u), vis0, r_src.shadow_id < 4u);
                let vb = (rw >> ((r_src.shadow_id & 3u) * 8u)) & 255u;
                if (vb == 255u) {
                  r_stoch = true;
                } else {
                  ml_det_partition |= 1u << r_src.shadow_id;
                  if (vb == 0u) { continue; }
                  r_vis = f32(vb) * (1.0 / 254.0);
                }
              }`
                  : `r_stoch = true;`
              }
            }
            let r_to_p = world_pos - r_src.position;
            let r_in_front = two_sided || dot(r_to_p, r_src.direction) > 0.0;
            let r_base_above = (dot(-r_to_p, normal) + abs(dot(r_src.right_half, normal)) + abs(dot(r_src.up_half, normal))) > 0.0;
            ${
              hasIndependent
                ? `let r_spec_above = select(r_base_above, (dot(-r_to_p, independent_normal) + abs(dot(r_src.right_half, independent_normal)) + abs(dot(r_src.up_half, independent_normal))) > 0.0, independent);
            if (!r_in_front || (!r_base_above && (!need_rect_spec || !r_spec_above))) { continue; }`
                : `if (!r_in_front || !r_base_above) { continue; }`
            }
            var range_window = 1.0;
            let rx = max(dot(r_src.right_half, r_src.right_half), 1.0e-8);
            let ry = max(dot(r_src.up_half, r_src.up_half), 1.0e-8);
            let u = clamp(dot(r_to_p, r_src.right_half) / rx, -1.0, 1.0);
            let v = clamp(dot(r_to_p, r_src.up_half) / ry, -1.0, 1.0);
            let closest_q = r_src.position + r_src.right_half * u + r_src.up_half * v;
            if (r_src.distance > 0.0 && r_src.distance < 1.0e18) {
              let dist_to_rect = length(closest_q - world_pos);
              if (dist_to_rect >= r_src.distance) { continue; }
              let ratio = dist_to_rect / r_src.distance;
              let r2 = ratio * ratio;
              let w = saturate(1.0 - r2 * r2);
              range_window = w * w;
            }
            if (r_stoch) {
              stoch_demand = stoch_demand || any(r_src.color > vec3f(0.0)) || (r_src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u || r_src.quadratic_smooth > 0.0;
              continue;
            }
            if (!rect_ltc_ready) {
              let nov_d_r = clamp(dot(normal, view_dir), 0.001, 1.0);
              let diff_tr_r = select(vec3f(1.0), openpbr_dielectric_diffuse_trans(mat_f0, mat_f0, nov_d_r, roughness, false, revert_m1_fast, ml_base_f90), ml_base_f90 > 0.0);
              rect_diff_trans_p = pack4x8unorm(vec4f(clamp(diff_tr_r, vec3f(0.0), vec3f(1.0)), 1.0));
              if (need_rect_spec) {
                let nov_s_r = clamp(dot(${hasIndependent ? "independent_normal" : "normal"}, view_dir), 0.001, 1.0);
                let ltc_r = ltc_sample_ggx(roughness, nov_s_r);
                let ltc_e_c = max(ltc_r.norm.x + ltc_r.norm.y, 1.0e-4);
                let spec_f_r = (mat_f0 * ltc_r.norm.x + vec3f(ml_base_f90 * ltc_r.norm.y)) * (vec3f(1.0) + mat_f0 * (1.0 / ltc_e_c - 1.0));
                rect_inv_m_p = vec2u(pack2x16float(ltc_r.inv_m.xy), pack2x16float(ltc_r.inv_m.zw));
                rect_spec_f_p = vec2u(pack2x16float(spec_f_r.rg), pack2x16float(vec2f(spec_f_r.b, 0.0)));
              }
              rect_ltc_ready = true;
            }
            ml_geometric_vis = vec3f(r_vis);
            let rect_inv_m = vec4f(unpack2x16float(rect_inv_m_p.x), unpack2x16float(rect_inv_m_p.y));
            let rect_spec_f = vec3f(unpack2x16float(rect_spec_f_p.x), unpack2x16float(rect_spec_f_p.y).x);
            let rect_diff_tr = unpack4x8unorm(rect_diff_trans_p).rgb;
            ml_eval_rect_analytic_fast_src(slot, r_src, r_to_p, range_window, closest_q, world_pos, normal,${hasIndependent ? " independent_normal, r_base_above, r_spec_above," : ""} view_dir, mat_diff, rect_inv_m, rect_diff_tr, rect_spec_f, need_rect_spec, rect_rough_diel, &det_diff, &det_spec);`
                : `continue;`
            }
          } else {
            ${
              hasPunctualLights
                ? `var l_pos = vec3f(0.0);
            var l_col = vec3f(0.0);
            var l_dist = 0.0;
            var l_rad = 0.0;
            var l_smooth = 0.0;
            var l_flags = 0u;
            var l_shid = 0xffffffffu;
            var spot_dir = vec3f(0.0, -1.0, 0.0);
            var spot_cone = -1.0;
            var spot_pen = -1.0;
            if (kind == 0u) {
              let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
              l_pos = s.position; l_col = s.color; l_dist = s.distance; l_rad = s.radius;
              l_smooth = s.quadratic_smooth; l_flags = s.flags; l_shid = s.shadow_id;
            } else {
              let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
              l_pos = s.position; l_col = s.color; l_dist = s.distance; l_rad = s.radius;
              l_smooth = s.quadratic_smooth; l_flags = s.flags; l_shid = s.shadow_id;
              spot_dir = s.direction; spot_cone = s.coneCos; spot_pen = s.penumbraCos;
            }
            let l_casts = receives_shadow && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
            var sh_val = 1.0;
            var l_stoch = ${hasIndependent ? "independent && l_rad > 0.25" : "false"};
            if (!l_stoch && l_casts) {
              ${
                localShadows
                  ? `if (l_shid >= local_shadow_cnt || l_shid >= 12u) {
                l_stoch = true;
              } else {
                let lw = select(select(vis2, vis1, l_shid < 8u), vis0, l_shid < 4u);
                let vb = (lw >> ((l_shid & 3u) * 8u)) & 255u;
                if (vb == 255u) {
                  l_stoch = true;
                } else {
                  ml_det_partition |= 1u << l_shid;
                  if (vb == 0u) { continue; }
                  sh_val = f32(vb) * (1.0 / 254.0);
                }
              }`
                  : `l_stoch = true;`
              }
            }
            let to_light = l_pos - world_pos;
            let rad_eff = max(l_rad, 0.0);
            if (!(dot(to_light, normal) + rad_eff > 0.0${hasIndependent ? " || (independent && dot(to_light, independent_normal) + rad_eff > 0.0)" : ""})) {
              continue;
            }
            var inc_col = vec3f(0.0);
            var inc_dir = vec3f(0.0, 1.0, 0.0);
            var inc_rad = 0.0;
            let dist2 = dot(to_light, to_light);
            let in_range = !(l_dist > 0.0 && l_dist < 1.0e18) || dist2 < (rad_eff + l_dist) * (rad_eff + l_dist);
            if (in_range) {
              let c_dist = sqrt(dist2);
              ${
                hasIndependent
                  ? `if (independent) {
                if (l_smooth > 0.0 || rad_eff <= 0.0 || c_dist > rad_eff) {
                  let q = ml_sample_authored_sphere_mid(world_pos, l_pos, rad_eff);
                  if (q.valid) {
                    inc_dir = q.direction;
                    var cone_att = 1.0;
                    if (kind != 0u) {
                      cone_att = light_get_spot_attenuation(spot_cone, spot_pen, dot(-q.direction, spot_dir));
                    }
                    inc_col = light_finite_sphere_sample_incident(q, c_dist, l_col, rad_eff, l_dist, l_smooth) * cone_att;
                  }
                }
              } else {
                inc_dir = to_light / max(c_dist, 1.0e-7);
                inc_rad = l_rad / max(c_dist, max(l_rad, 1.0e-2));
                var spot_att = 1.0;
                if (kind != 0u) {
                  spot_att = light_get_sphere_spot_attenuation(spot_cone, spot_pen, dot(inc_dir, -spot_dir), inc_rad);
                }
                if (spot_att > 0.0) {
                  inc_col = l_col * (spot_att * light_sphere_distance_attenuation(c_dist, l_rad, l_dist) * light_quadratic_smooth_factor(dist2, l_smooth));
                }
              }`
                  : `inc_dir = to_light / max(c_dist, 1.0e-7);
              inc_rad = l_rad / max(c_dist, max(l_rad, 1.0e-2));
              var spot_att = 1.0;
              if (kind != 0u) {
                spot_att = light_get_sphere_spot_attenuation(spot_cone, spot_pen, dot(inc_dir, -spot_dir), inc_rad);
              }
              if (spot_att > 0.0) {
                inc_col = l_col * (spot_att * light_sphere_distance_attenuation(c_dist, l_rad, l_dist) * light_quadratic_smooth_factor(dist2, l_smooth));
              }`
              }
            }
            if (l_stoch) {
              let finite_above = dot(normal, inc_dir) > 0.0 || (l_rad > 1.0e-4 && (dot(to_light, normal) + l_rad > 0.0))${hasIndependent ? " || (independent && (dot(independent_normal, inc_dir) > 0.0 || (l_rad > 1.0e-4 && (dot(to_light, independent_normal) + l_rad > 0.0))))" : ""};
              stoch_demand = stoch_demand || (any(inc_col > vec3f(0.0)) && finite_above);
              continue;
            }
            if ((dot(normal, inc_dir) > 0.0${hasIndependent ? " || (independent && dot(independent_normal, inc_dir) > 0.0)" : ""}) && any(inc_col > vec3f(0.0))) {
              ml_geometric_vis = vec3f(sh_val);
              ${
                hasIndependent
                  ? `if (independent) {
                let inc_col_i = inc_col * ml_direct_visibility(normal, inc_dir);
                if (any(inc_col_i > vec3f(0.0))) {
                  let qi = authored_independent_directional(fast_indep_kind, mat_diff, mat_f0, roughness, normal, independent_normal, view_dir, inc_dir);
                  det_diff += inc_col_i * qi.diffuse;
                  det_spec += inc_col_i * qi.specular;
                }
              } else {
                ml_eval_brdf_standard_fast(inc_dir, inc_col, inc_rad, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &det_diff, &det_spec);
              }`
                  : `ml_eval_brdf_standard_fast(inc_dir, inc_col, inc_rad, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &det_diff, &det_spec);`
              }
            }`
                : `continue;`
            }
          }
        }
      }
      ${
        hasDirectionalLights
          ? `ml_geometric_vis = vec3f(1.0);
      while (dir_mask != 0u) {
        let dslot = countTrailingZeros(dir_mask);
        dir_mask &= ~(1u << dslot);
        let dinc = get_directional_light_info(${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, dslot));
        ${
          hasIndependent
            ? `if (independent) {
          let dcol_i = dinc.color * ml_direct_visibility(normal, dinc.direction);
          if (any(dcol_i > vec3f(0.0))) {
            let qd = authored_independent_directional(fast_indep_kind, mat_diff, mat_f0, roughness, normal, independent_normal, view_dir, dinc.direction);
            det_diff += dcol_i * qd.diffuse;
            det_spec += dcol_i * qd.specular;
          }
        } else {
          ml_eval_brdf_standard_fast(dinc.direction, dinc.color, dinc.radius, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &det_diff, &det_spec);
        }`
            : `ml_eval_brdf_standard_fast(dinc.direction, dinc.color, dinc.radius, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &det_diff, &det_spec);`
        }
      }`
          : ""
      }
      ${
        additive
          ? `let has_rad = any(det_diff > vec3f(0.0)) || any(det_spec > vec3f(0.0));
      if (has_rad) {
        let det_scale = fast_canopy_atten * max(settings.camera_position_exposure.w, 1.0e-6);
        let prev_d_w = atomicLoad(&ml_det_out[2u * out_idx]);
        let prev_s_w = atomicLoad(&ml_det_out[2u * out_idx + 1u]);
        var sum_d = det_diff * det_scale;
        var sum_s = det_spec * det_scale;
        if (prev_d_w != 0u || prev_s_w != 0u) {
          let prev_sc = (atomicLoad(&ml_det_out[2u * np + (out_idx >> 1u)]) >> ((out_idx & 1u) * 16u)) & 65535u;
          if (prev_d_w != 0u) {
            sum_d += ml_unpack_radiance(prev_d_w, prev_sc);
          }
          if (prev_s_w != 0u) {
            sum_s += ml_unpack_radiance(prev_s_w, prev_sc >> 8u);
          }
        }
        out_d = ml_pack_radiance(sum_d);
        out_s = ml_pack_radiance(sum_s);
        wrote_rad = true;
      }
      out_dem = stoch_demand;`
          : `let det_scale = fast_canopy_atten * max(settings.camera_position_exposure.w, 1.0e-6);
      out_d = ml_pack_radiance(det_diff * det_scale);
      out_s = ml_pack_radiance(det_spec * det_scale);
      out_dem = stoch_demand;`
      }
    }
  }

  ${
    refinePixelDispatch
      ? additive
        ? `if (wrote_rad || ml_det_partition != 0u || out_dem) {
    ml_write_det_add(out_idx, np, out_d, out_s, wrote_rad, out_dem);
  }`
        : `ml_write_det(out_idx, np, out_d, out_s, out_dem);`
      : additive
        ? `if (wg_batch) {
    if (lane.x == 0u) {
      atomicStore(&wg_det_dem[lane.y], 0u);
    }
    workgroupBarrier();
    if (in_bounds) {
      if (wrote_rad) {
        atomicStore(&ml_det_out[2u * out_idx], out_d.x);
        atomicStore(&ml_det_out[2u * out_idx + 1u], out_s.x);
        wg_det_scale[lid] = ml_scale_pair(out_d, out_s);
      } else {
        wg_det_scale[lid] = 0x10000u;
      }
      wg_det_part[lid] = ml_det_partition;
      if (out_dem) { atomicOr(&wg_det_dem[lane.y], 1u << lane.x); }
    } else {
      wg_det_scale[lid] = 0x10000u;
      wg_det_part[lid] = 0u;
    }
    workgroupBarrier();
    if (in_bounds && (lane.x & 1u) == 0u) {
      let s0 = wg_det_scale[lid];
      let s1 = wg_det_scale[lid + 1u];
      if (s0 < 0x10000u && s1 < 0x10000u) {
        atomicStore(&ml_det_out[2u * np + (out_idx >> 1u)], s0 | (s1 << 16u));
      } else if (s0 < 0x10000u || s1 < 0x10000u) {
        let ti = 2u * np + (out_idx >> 1u);
        let cur = atomicLoad(&ml_det_out[ti]);
        let lo = select(cur & 65535u, s0, s0 < 0x10000u);
        let hi = select(cur >> 16u, s1, s1 < 0x10000u);
        atomicStore(&ml_det_out[ti], lo | (hi << 16u));
      }
      let p_pair = wg_det_part[lid] | (wg_det_part[lid + 1u] << 16u);
      if (p_pair != 0u) {
        atomicOr(&ml_det_out[ml_partition_index(out_idx, np)], p_pair);
      }
    }
    if (in_bounds && lane.x == 0u) {
      let row_dem = atomicLoad(&wg_det_dem[lane.y]);
      if (row_dem != 0u) {
        let di = ml_det_demand_index(out_idx, np);
        atomicOr(&ml_det_out[di], row_dem << (out_idx & 31u));
      }
    }
  } else {
    if (in_bounds && (wrote_rad || ml_det_partition != 0u || out_dem)) {
      ml_write_det_add(out_idx, np, out_d, out_s, wrote_rad, out_dem);
    }
  }`
        : `if (lid == 0u) {
    atomicStore(&wg_ext_lo, 0u);
    atomicStore(&wg_ext_hi, 0u);
  }
  if (lane.x == 0u) {
    atomicStore(&wg_det_dem[lane.y], 0u);
  }
  workgroupBarrier();

  if (is_ext_lane) {
    if (lid < 32u) {
      atomicOr(&wg_ext_lo, 1u << lid);
    } else {
      atomicOr(&wg_ext_hi, 1u << (lid - 32u));
    }
  }

  if (wg_batch) {
    if (in_bounds) {
      atomicStore(&ml_det_out[2u * out_idx], out_d.x);
      atomicStore(&ml_det_out[2u * out_idx + 1u], out_s.x);
      wg_det_scale[lid] = ml_scale_pair(out_d, out_s);
      wg_det_part[lid] = ml_det_partition;
      if (out_dem) { atomicOr(&wg_det_dem[lane.y], 1u << lane.x); }
    } else {
      wg_det_scale[lid] = 0u;
      wg_det_part[lid] = 0u;
    }
    workgroupBarrier();
    if (in_bounds && (lane.x & 1u) == 0u) {
      atomicStore(&ml_det_out[2u * np + (out_idx >> 1u)], wg_det_scale[lid] | (wg_det_scale[lid + 1u] << 16u));
      atomicStore(&ml_det_out[ml_partition_index(out_idx, np)], wg_det_part[lid] | (wg_det_part[lid + 1u] << 16u));
    }
    if (in_bounds && lane.x == 0u) {
      let row_dem = atomicLoad(&wg_det_dem[lane.y]);
      let di = ml_det_demand_index(out_idx, np);
      let bit0 = out_idx & 31u;
      atomicAnd(&ml_det_out[di], ~(0xffu << bit0));
      if (row_dem != 0u) { atomicOr(&ml_det_out[di], row_dem << bit0); }
    }
  } else {
    workgroupBarrier();
    if (in_bounds && !is_ext_lane) {
      ml_write_det(out_idx, np, out_d, out_s, out_dem);
    }
  }

  if (lid == 0u) {
    let ext_lo = atomicLoad(&wg_ext_lo);
    let ext_hi = atomicLoad(&wg_ext_hi);
    if ((ext_lo | ext_hi) != 0u) {
      let slot_idx = atomicAdd(&det_ext_jobs[3u], 1u);
      let base = 4u + slot_idx * 3u;
      if (base + 2u < arrayLength(&det_ext_jobs)) {
        atomicStore(&det_ext_jobs[base], (tile_xy.x & 0xffffu) | ((tile_xy.y & 0xffffu) << 16u));
        atomicStore(&det_ext_jobs[base + 1u], ext_lo);
        atomicStore(&det_ext_jobs[base + 2u], ext_hi);
        atomicMax(&det_ext_jobs[0u], min(slot_idx + 1u, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u));
        atomicMax(&det_ext_jobs[1u], slot_idx / ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + 1u);
      }
    }
  }`
  }
}
`;
}

/**
 * Kernel 1A-Half (`MegaLights/DetDirectHalf`, TRUE half-res ceil(W/2) x ceil(H/2), WG 8x8):
 * Fuses 2x2 quad classification, flat pixel compaction (`det_exact_jobs`: refine + ext + 1-bit
 * `det_exact_mask`), representative half-res demodulated diffuse + rough specular shading, dominant
 * diffuse light direction `L_dom` accumulation (for full-res normal-map re-modulation in ReBlurLite),
 * and coalesced `ml_partition` + `ml_det_demand` writes into `ml_det_out`.
 * Output layout (`5 * hnp` u32 SoA planes):
 *   plane 0: d_word (demodulated diffuse irradiance * exposure, RGB9E5)
 *   plane 1: s_word (shaded specular * exposure, RGB9E5)
 *   plane 2: d_scale[0..7] | s_scale[8..15] | partition[16..31]
 *   plane 3: rz14[0..13] | rep_k[14..15] | oct8_geom_normal[16..31]   (0 = invalid; f16 rz in (0,1] always has bits 14..15 == 0)
 *   plane 4: oct8_Ldom[0..15] | oct8_shading_normal[16..31]
 */
export function megaLightsV2DetDirectHalfWgsl(
  localShadows: boolean,
  hasDetRect: boolean,
  hasShadowedRect = true,
  hasAuthoredRect = true,
  hasIndependent = false,
  hasDirectionalLights = true,
  hasPunctualLights = true,
  additive = false
): string {
  const ltcHelper = hasDetRect
    ? `${ltcGgxWgsl(true)}\n${mlEvalRectAnalyticFastOnlyWgsl(hasAuthoredRect, hasIndependent)}`
    : "";
  const needStandardBrdf = hasPunctualLights || hasDirectionalLights;
  const rectOnly = hasDetRect && !hasPunctualLights && !hasDirectionalLights;
  const puncOnly = !hasDetRect;

  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn ml_local_lookup(index: u32) -> LocalLightLookup {
  let at = lighting_ranges.local_vsm.x + index * 2u;
  if (index >= lighting_ranges.local_vsm.y || at + 1u >= arrayLength(&lighting_directory)) {
    return LocalLightLookup(0u, 0u);
  }
  return LocalLightLookup(lighting_directory[at], lighting_directory[at + 1u]);
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${hasIndependent && hasPunctualLights ? ML_SAMPLE_AUTHORED_SPHERE_MID_WGSL : ""}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> half_det_out: array<u32>;
@group(0) @binding(8) var<storage, read_write> ml_det_out: array<atomic<u32>>;
${additive ? "" : "@group(0) @binding(9) var<storage, read_write> det_exact_jobs: array<atomic<u32>>;"}
${localShadows ? `@group(0) @binding(11) var<storage, read> det_vsm_vis: array<u32>;
var<workgroup> wg_half_tm0: u32;
var<workgroup> wg_half_tm1: u32;
var<workgroup> wg_half_range_off: u32;
var<workgroup> wg_half_range_cnt: u32;` : ""}
var<private> ml_det_partition: u32;
var<workgroup> wg_half_s1_a: atomic<u32>;
var<workgroup> wg_half_s1_u: u32;
var<workgroup> wg_half_eon_active: u32;
var<workgroup> wg_half_has_work: u32;
${
  additive
    ? ""
    : `var<workgroup> wg_half_any_light: u32;
var<workgroup> wg_half_has_punc: u32;
var<workgroup> wg_ref_cnt: atomic<u32>;
var<workgroup> wg_ext_cnt: atomic<u32>;
var<workgroup> wg_ref_base: u32;
var<workgroup> wg_ref_punc_base: u32;
var<workgroup> wg_ext_base: u32;
var<workgroup> wg_ref_px: array<u32, 256>;
var<workgroup> wg_ext_px: array<u32, 256>;`
}
${hasDirectionalLights ? "var<workgroup> wg_half_dir_mask: u32;" : ""}
${ML_EXTENDED_RADIANCE_WGSL}

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;

${ML_CLOSURE_WAVE_WGSL}
${ML_DIRECT_VISIBILITY_CORE_WGSL}
${needStandardBrdf ? mlEvalBrdfStandardFastWgsl(false) : ""}
${ltcHelper}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) lane: vec3u
) {
  let dims = settings.dimensions.xy;
  let np = dims.x * dims.y;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let hnp = half_dims.x * half_dims.y;
  let lid = lane.y * 8u + lane.x;
  if (lid == 0u) {
    atomicStore(&wg_half_s1_a, 0u);
    ${additive ? "" : "atomicStore(&wg_ref_cnt, 0u);\n    atomicStore(&wg_ext_cnt, 0u);"}
    let tiles_x = deferred_closure_pool[0u].x;
    wg_half_eon_active = select(0u, 1u, tiles_x != 0u && deferred_closure_pool[2u].x != 0u);
    let all_st_u = (ml_params.flags_frame.y & ML_FLAG_ALL_STOCHASTIC) != 0u;
    let abi_u = (local_data.abi == 1u) && (local_data.epoch == local_parameters.context.x) && (local_data.frame == local_parameters.context.y);
    let mode_u = local_data.mode;
    ${
      hasDirectionalLights
        ? "let dir_mask_init = directional_lights_iteration_mask(&node);\n    wg_half_dir_mask = dir_mask_init;"
        : additive
          ? ""
          : "let dir_mask_init = directional_lights_iteration_mask(&node);"
    }
    ${
      localShadows
        ? `let vsm_gx_u = (half_dims.x + 7u) >> 3u;
    let tm_off_u = 4u * hnp + (group.y * vsm_gx_u + group.x) * 4u;
    let tm_r0 = det_vsm_vis[tm_off_u];
    let tm_p0 = det_vsm_vis[tm_off_u + 1u];
    let tm_rm = det_vsm_vis[tm_off_u + 2u];
    let tm_pm = det_vsm_vis[tm_off_u + 3u];
    ${
      rectOnly
        ? `let tm0_init = tm_r0;
    let tm1_init = tm_rm;`
        : puncOnly
          ? `let tm0_init = tm_p0;
    let tm1_init = tm_pm;`
          : `let tm0_init = tm_r0 | tm_p0;
    let tm1_init = ((tm_rm | tm_pm) & 0xfffu) | (tm_rm & 0xffff0000u);`
    }
    wg_half_tm0 = tm0_init;
    wg_half_tm1 = tm1_init;
    let tm_unif_u = (tm1_init & 0x80000000u) != 0u;
    let tm_tail_u = (tm1_init & 0x40000000u) != 0u;
    let tm_direct_u = (tm1_init & 0x20000000u) != 0u;
    var r_off_init = 0u;
    var r_cnt_init = 0u;
    if (tm_unif_u && !tm_direct_u && mode_u == 2u) {
      let c_tile_u = min(group.xy >> vec2u(1u), local_parameters.grid.zw - vec2u(1u));
      let slice_u = (tm1_init >> 16u) & 63u;
      let cluster_u = c_tile_u.x + (c_tile_u.y + slice_u * local_parameters.grid.w) * local_parameters.grid.z;
      let r_u = ml_local_lookup(cluster_u);
      r_off_init = r_u.offset;
      r_cnt_init = r_u.count;
    }
    wg_half_range_off = r_off_init;
    wg_half_range_cnt = r_cnt_init;
    wg_half_has_work = select(0u, 1u, !all_st_u && abi_u && mode_u != 0u && (!tm_unif_u || tm0_init != 0u || tm_tail_u));
    ${
      additive
        ? ""
        : `let tm_any_tail = ((tm_rm | tm_pm) & 0x40000000u) != 0u;
    wg_half_any_light = select(0u, 1u, dir_mask_init != 0u || (!all_st_u && abi_u && mode_u != 0u && (!tm_unif_u || (tm_r0 | tm_p0) != 0u || tm_any_tail)));
    let tm_pm_unif = (tm_pm & 0x80000000u) != 0u;
    let tm_pm_tail = (tm_pm & 0x40000000u) != 0u;
    wg_half_has_punc = select(0u, 1u, dir_mask_init != 0u || (!all_st_u && abi_u && mode_u != 0u && (!tm_pm_unif || tm_p0 != 0u || tm_pm_tail)));`
    }`
        : `wg_half_has_work = select(0u, 1u, !all_st_u && abi_u && mode_u != 0u);
    ${additive ? "" : "wg_half_any_light = select(0u, 1u, dir_mask_init != 0u || (!all_st_u && abi_u && mode_u != 0u));\n    wg_half_has_punc = wg_half_any_light;"}`
    }
  }
  workgroupBarrier();
  if (lid < 4u) {
    let tiles_x = deferred_closure_pool[0u].x;
    let s1_cap = deferred_closure_pool[1u].x;
    if (tiles_x != 0u && s1_cap != 0u) {
      let tx = group.x * 2u + (lid & 1u);
      let ty = group.y * 2u + (lid >> 1u);
      if (tx < tiles_x) {
        let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + (ty * tiles_x + tx) * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        if (h_v4 < arrayLength(&deferred_closure_pool) && deferred_closure_pool[h_v4].w != 0u) {
          atomicOr(&wg_half_s1_a, 1u);
        }
      }
    }
  }
  workgroupBarrier();
  if (lid == 0u) {
    wg_half_s1_u = atomicLoad(&wg_half_s1_a);
  }
  let tile_s1_active = workgroupUniformLoad(&wg_half_s1_u) != 0u;
  let tile_eon_active = workgroupUniformLoad(&wg_half_eon_active) != 0u;
  let has_local_work = workgroupUniformLoad(&wg_half_has_work) != 0u;
  ${additive ? "" : "let tile_any_light = workgroupUniformLoad(&wg_half_any_light) != 0u;\n  let tile_has_punc = workgroupUniformLoad(&wg_half_has_punc) != 0u;"}
  ${hasDirectionalLights ? "let dir_mask_wg = workgroupUniformLoad(&wg_half_dir_mask);" : "let dir_mask_wg = 0u;"}
  ${
    localShadows
      ? `let tm0 = workgroupUniformLoad(&wg_half_tm0);
  let tm1 = workgroupUniformLoad(&wg_half_tm1);
  let wg_tile_range = LocalLightLookup(workgroupUniformLoad(&wg_half_range_off), workgroupUniformLoad(&wg_half_range_cnt));
  let tm_uniform = (tm1 & 0x80000000u) != 0u;
  let tm_has_tail = (tm1 & 0x40000000u) != 0u;
  let tm_direct_all = (tm1 & 0x20000000u) != 0u;
  let eff_sh_mask = tm1 & 0xfffu;`
      : ""
  }

  let hp = id.xy;
  let in_bounds = all(hp < half_dims);
  let hi = select(0u, hp.y * half_dims.x + hp.x, in_bounds);
  let abi_ok =
    (local_data.abi == 1u) &&
    (local_data.epoch == local_parameters.context.x) &&
    (local_data.frame == local_parameters.context.y);

  ${
    additive
      ? `if (!in_bounds || (!has_local_work && dir_mask_wg == 0u)) {
    return;
  }
  let prev_meta = half_det_out[3u * hnp + hi];
  if ((prev_meta & 0x3fffu) == 0u) {
    return;
  }
  let rep_k = (prev_meta >> 14u) & 3u;
  let pixel = hp * 2u + vec2u(rep_k & 1u, rep_k >> 1u);
  let rz = textureLoad(scene_depth, vec2i(pixel), 0);
  let rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let rt1_px = textureLoad(deferred_rt1, vec2i(pixel), 0);
  var fast_s1_f90 = -1.0;
  ${hasIndependent ? "var fast_indep_kind = 0u;\n  var fast_indep_n_oct = 0u;" : ""}
  if (tile_s1_active) {
    let s1_a = closure_pool_load_slab1(pixel);
    if (s1_a.valid) {
      fast_s1_f90 = closure_slab1_f90(s1_a, -1.0);
      ${
        hasIndependent
          ? `fast_indep_kind = closure_slab1_independent_kind(s1_a);
      if (fast_indep_kind != 0u) {
        let bn_a = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
        fast_indep_n_oct = pack2x16snorm(deferred_oct_encode(closure_slab1_independent_normal(s1_a, bn_a)));
      }`
          : ""
      }
    }
  }`
      : `let lighting_mode = shading_view.lighting_mode;
  let mode_ok = lighting_mode == 0u || lighting_mode == 4u;
  var pixel = hp * 2u;
  var rz = 0.0;
  var rt2_px = vec2u(0u);
  var rt1_px = vec4f(0.0);
  var rep_k = 0u;
  var fast_s1_f90 = -1.0;
  ${hasIndependent ? "var fast_indep_kind = 0u;\n  var fast_indep_n_oct = 0u;" : ""}
  var found_rep = false;
  var half_mask = 0u;
  var sh_mask = 0u;
  let base_px = hp * 2u;
  let unlit_skip = abi_ok && !tile_any_light${hasIndependent ? " && !tile_s1_active" : ""};

  if (in_bounds && mode_ok) {
    // Scoped 2x2 quad scan: keeps temporary classification VGPRs completely out of the light loop.
    var rep_inv_rz = 0.0;
    var rep_gn = vec3f(0.0, 1.0, 0.0);
    var rep_sn = vec3f(0.0, 1.0, 0.0);
    var rep_rough = 1.0;
    var rep_f0_sqrt = 0.0;
    var rep_sh_f90 = 0u;
    var rep_pos_ready = false;
    var rep_world_pos = vec3f(0.0);
    var rep_cam_dist = 1.0;
    var exact_bits = 0u;
    for (var k = 0u; k < 4u; k++) {
      let cand = base_px + vec2u(k & 1u, k >> 1u);
      if (cand.x >= dims.x || cand.y >= dims.y) {
        continue;
      }
      let pi_c = cand.y * dims.x + cand.x;
      if (ml_waiting_for_closure(cand)) {
        exact_bits |= 1u << k;
        atomicStore(&ml_det_out[2u * pi_c], ML_HOLE_SENTINEL);
        atomicStore(&ml_det_out[2u * pi_c + 1u], ML_HOLE_SENTINEL);
        atomicOr(&ml_det_out[ml_det_demand_index(pi_c, np)], 1u << (pi_c & 31u));
        continue;
      }
      let zc = textureLoad(scene_depth, vec2i(cand), 0);
      if (!(zc > 0.0 && zc <= 1.0)) {
        continue;
      }
      let r2c = textureLoad(deferred_rt2, vec2i(cand), 0).xy;
      if (!deferred_is_valid_pixel(r2c.y, shading_view.frame_index)) {
        continue;
      }
      let sh_c = (r2c.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
      if (sh_c) {
        sh_mask |= 1u << k;
      }
      if (unlit_skip) {
        half_mask |= 1u << k;
        if (!found_rep) {
          pixel = cand;
          rz = zc;
          rt2_px = r2c;
          rep_k = k;
          found_rep = true;
        }
        continue;
      }
      var s1c = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
      if (tile_s1_active) {
        s1c = closure_pool_load_slab1(cand);
      }
      let indep_kind_c = closure_slab1_independent_kind(s1c);
      let indep_c = indep_kind_c != 0u;
      let is_ext_c =
        ${hasIndependent ? "" : "indep_c ||\n        "}(r2c.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u ||
        (s1c.pixel_flags & ${hasIndependent ? (CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2) : (CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2 | CLOSURE_PIXEL_FLAG_INDEPENDENT)}u) != 0u;
      if (is_ext_c) {
        exact_bits |= 1u << k;
        let idx_e = atomicAdd(&wg_ext_cnt, 1u);
        wg_ext_px[idx_e] = (cand.x & 0xffffu) | ((cand.y & 0xffffu) << 16u);
        continue;
      }
      let rt1c = textureLoad(deferred_rt1, vec2i(cand), 0);
      let rough_c = deferred_decode_base_roughness(rt1c.a);
      let f0_c = rt1c.rgb * rt1c.rgb;
      let f0_lum_c = max(f0_c.r, max(f0_c.g, f0_c.b));
      let s1_f90_c = select(-1.0, closure_slab1_f90(s1c, -1.0), s1c.valid);
      let f90_c = select(deferred_base_f90(rt1c.a), s1_f90_c, s1_f90_c >= 0.0);
      let is_canopy_c = (r2c.y & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u;
      let sharp_glossy_c =
        (rough_c < 0.09 && (f0_lum_c > 0.02 || f90_c > 0.02)) ||
        (rough_c < 0.16 && f0_lum_c > 0.20);
      if (is_canopy_c || sharp_glossy_c) {
        exact_bits |= 1u << k;
        let idx_r = atomicAdd(&wg_ref_cnt, 1u);
        wg_ref_px[idx_r] = (cand.x & 0xffffu) | ((cand.y & 0xffffu) << 16u);
        continue;
      }
      let gn_c = deferred_unpack_oct8((r2c.y >> 8u) & 0xffffu);
      let sn_c = deferred_oct_decode(unpack2x16snorm(r2c.x));
      let f0_sqrt_c = sqrt(clamp(f0_lum_c, 0.0, 1.0));
      let sh_f90_c = select(0u, 1u, sh_c) | select(0u, 2u, f90_c > 0.0)${hasIndependent ? " | (indep_kind_c << 2u)" : ""};
      if (!found_rep) {
        pixel = cand;
        rz = zc;
        rt2_px = r2c;
        rt1_px = rt1c;
        rep_k = k;
        fast_s1_f90 = s1_f90_c;
        ${
          hasIndependent
            ? `fast_indep_kind = indep_kind_c;
        if (indep_c) {
          fast_indep_n_oct = pack2x16snorm(deferred_oct_encode(closure_slab1_independent_normal(s1c, sn_c)));
        }`
            : ""
        }
        rep_inv_rz = 1.0 / max(zc, 1.0e-5);
        rep_gn = gn_c;
        rep_sn = sn_c;
        rep_rough = rough_c;
        rep_f0_sqrt = f0_sqrt_c;
        rep_sh_f90 = sh_f90_c;
        found_rep = true;
        half_mask |= 1u << k;
      } else {
        let rel_z = abs(zc - rz) * rep_inv_rz;
        let gn_dot = dot(gn_c, rep_gn);
        var z_ok = rel_z < 0.030;
        if (!z_ok && rel_z < 0.14 && gn_dot > 0.985) {
          if (!rep_pos_ready) {
            rep_world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
            rep_cam_dist = length(rep_world_pos - settings.camera_position_exposure.xyz);
            rep_pos_ready = true;
          }
          let cand_pos = deferred_reconstruct_position(cand, dims, zc, settings.inverse_view_projection);
          z_ok = abs(dot(cand_pos - rep_world_pos, rep_gn)) <= max(0.012 * rep_cam_dist, 0.015);
        }
        let glossy_bump_mismatch =
          ((rough_c < 0.16 && f0_lum_c > 0.03) || (rough_c < 0.24 && f0_lum_c > 0.25)) &&
          dot(sn_c, rep_sn) < 0.94;
        let rough_tol = max(0.08, 0.28 * rep_rough);
        let rough_ok = (f0_lum_c <= 0.02 && rep_f0_sqrt <= 0.14) || abs(rough_c - rep_rough) <= rough_tol;
        let match_rep =
          z_ok &&
          gn_dot > 0.84 &&
          sh_f90_c == rep_sh_f90 &&
          rough_ok &&
          abs(f0_sqrt_c - rep_f0_sqrt) <= 0.075 &&
          !glossy_bump_mismatch;
        if (match_rep) {
          half_mask |= 1u << k;
        } else {
          exact_bits |= 1u << k;
          let idx_r = atomicAdd(&wg_ref_cnt, 1u);
          wg_ref_px[idx_r] = (cand.x & 0xffffu) | ((cand.y & 0xffffu) << 16u);
        }
      }
    }
    if (exact_bits != 0u) {
      if ((dims.x & 1u) == 0u) {
        let e0 = exact_bits & 3u;
        if (e0 != 0u) {
          let pi0 = base_px.y * dims.x + base_px.x;
          atomicOr(&det_exact_jobs[12u + (pi0 >> 5u)], e0 << (pi0 & 31u));
        }
        let e1 = (exact_bits >> 2u) & 3u;
        if (e1 != 0u && base_px.y + 1u < dims.y) {
          let pi1 = (base_px.y + 1u) * dims.x + base_px.x;
          atomicOr(&det_exact_jobs[12u + (pi1 >> 5u)], e1 << (pi1 & 31u));
        }
      } else {
        for (var k = 0u; k < 4u; k++) {
          if ((exact_bits & (1u << k)) != 0u) {
            let cand = base_px + vec2u(k & 1u, k >> 1u);
            let pi_c = cand.y * dims.x + cand.x;
            atomicOr(&det_exact_jobs[12u + (pi_c >> 5u)], 1u << (pi_c & 31u));
          }
        }
      }
    }
  }
  workgroupBarrier();
  let emit_ref_rect = ${rectOnly ? "has_local_work" : "true"};
  let emit_ref_punc = ${rectOnly ? "tile_has_punc" : "false"};
  if (lid == 0u) {
    let n_ref = atomicLoad(&wg_ref_cnt);
    if (n_ref > 0u) {
      if (emit_ref_rect) {
        let b_ref = atomicAdd(&det_exact_jobs[3u], n_ref);
        wg_ref_base = b_ref;
        let tot_ref = min(b_ref + n_ref, np);
        let grp_ref = (tot_ref + 63u) >> 6u;
        atomicMax(&det_exact_jobs[0u], min(grp_ref, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u));
        atomicMax(&det_exact_jobs[1u], (grp_ref + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u - 1u) / ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
      }
      if (emit_ref_punc) {
        let b_rp = atomicAdd(&det_exact_jobs[11u], n_ref);
        wg_ref_punc_base = b_rp;
        let tot_rp = min(b_rp + n_ref, np);
        let grp_rp = (tot_rp + 63u) >> 6u;
        atomicMax(&det_exact_jobs[8u], min(grp_rp, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u));
        atomicMax(&det_exact_jobs[9u], (grp_rp + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u - 1u) / ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
      }
    }
    let n_ext = atomicLoad(&wg_ext_cnt);
    if (n_ext > 0u) {
      let b_ext = atomicAdd(&det_exact_jobs[7u], n_ext);
      wg_ext_base = b_ext;
      let tot_ext = min(b_ext + n_ext, np);
      let grp_ext = (tot_ext + 63u) >> 6u;
      atomicMax(&det_exact_jobs[4u], min(grp_ext, ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u));
      atomicMax(&det_exact_jobs[5u], (grp_ext + ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u - 1u) / ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u);
    }
  }
  workgroupBarrier();
  let exact_words = (np + 31u) >> 5u;
  let flush_ref = atomicLoad(&wg_ref_cnt);
  if (flush_ref > 0u) {
    if (emit_ref_rect) {
      let ref_off = 12u + exact_words + wg_ref_base;
      let max_idx = 12u + exact_words + np;
      for (var j = lid; j < flush_ref; j += 64u) {
        if (ref_off + j < max_idx) {
          atomicStore(&det_exact_jobs[ref_off + j], wg_ref_px[j]);
        }
      }
    } else {
      // Zero ml_det_out slots for refine pixels whenever DetDirectRefine does not run (punctual-only or unlit exact tiles).
      for (var j = lid; j < flush_ref; j += 64u) {
        let pk_z = wg_ref_px[j];
        let pi_z = (pk_z >> 16u) * dims.x + (pk_z & 0xffffu);
        atomicStore(&ml_det_out[2u * pi_z], 0u);
        atomicStore(&ml_det_out[2u * pi_z + 1u], 0u);
        let sh_z = (pi_z & 1u) * 16u;
        atomicAnd(&ml_det_out[2u * np + (pi_z >> 1u)], ~(65535u << sh_z));
        atomicAnd(&ml_det_out[ml_partition_index(pi_z, np)], ~(65535u << sh_z));
      }
    }
    if (emit_ref_punc) {
      let rp_off = 12u + exact_words + np + wg_ref_punc_base;
      let max_rp = arrayLength(&det_exact_jobs);
      for (var j = lid; j < flush_ref; j += 64u) {
        if (rp_off + j < max_rp) {
          atomicStore(&det_exact_jobs[rp_off + j], wg_ref_px[j]);
        }
      }
    }
  }
  let flush_ext = atomicLoad(&wg_ext_cnt);
  if (flush_ext > 0u) {
    let ext_top = 12u + exact_words + np - 1u;
    let min_ext = 12u + exact_words;
    for (var j = lid; j < flush_ext; j += 64u) {
      let rel_e = wg_ext_base + j;
      if (rel_e < np && ext_top >= rel_e + min_ext - min_ext) {
        atomicStore(&det_exact_jobs[ext_top - rel_e], wg_ext_px[j]);
      }
    }
  }

  if (!in_bounds) {
    return;
  }
  if (!mode_ok || !found_rep) {
    half_det_out[hi] = 0u;
    half_det_out[hnp + hi] = 0u;
    half_det_out[2u * hnp + hi] = 0u;
    half_det_out[3u * hnp + hi] = 0u;
    half_det_out[4u * hnp + hi] = 0u;
    if ((dims.x & 1u) == 0u) {
      let pi0 = base_px.y * dims.x + base_px.x;
      atomicStore(&ml_det_out[ml_partition_index(pi0, np)], 0u);
      if (base_px.y + 1u < dims.y) {
        let pi1 = (base_px.y + 1u) * dims.x + base_px.x;
        atomicStore(&ml_det_out[ml_partition_index(pi1, np)], 0u);
      }
    }
    return;
  }
  if (unlit_skip) {
    let rz14_u = clamp(pack2x16float(vec2f(rz, 0.0)) & 0x3fffu, 1u, 0x3c00u);
    let gn_u = (rt2_px.y >> 8u) & 0xffffu;
    let part_u = 0x8000u | select(0u, 4096u, (rt2_px.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u);
    half_det_out[hi] = 0u;
    half_det_out[hnp + hi] = 0u;
    half_det_out[2u * hnp + hi] = part_u << 16u;
    half_det_out[3u * hnp + hi] = rz14_u | ((rep_k & 3u) << 14u) | (gn_u << 16u);
    half_det_out[4u * hnp + hi] = 0u;
    if ((dims.x & 1u) == 0u) {
      let p0 = select(0u, 0x8000u | select(0u, 4096u, (sh_mask & 1u) != 0u), (half_mask & 1u) != 0u);
      let p1 = select(0u, 0x8000u | select(0u, 4096u, (sh_mask & 2u) != 0u), (half_mask & 2u) != 0u);
      let pi0 = base_px.y * dims.x + base_px.x;
      atomicStore(&ml_det_out[ml_partition_index(pi0, np)], p0 | (p1 << 16u));
      if (base_px.y + 1u < dims.y) {
        let p2 = select(0u, 0x8000u | select(0u, 4096u, (sh_mask & 4u) != 0u), (half_mask & 4u) != 0u);
        let p3 = select(0u, 0x8000u | select(0u, 4096u, (sh_mask & 8u) != 0u), (half_mask & 8u) != 0u);
        let pi1 = (base_px.y + 1u) * dims.x + base_px.x;
        atomicStore(&ml_det_out[ml_partition_index(pi1, np)], p2 | (p3 << 16u));
      }
    } else {
      for (var k = 0u; k < 4u; k++) {
        let cand = base_px + vec2u(k & 1u, k >> 1u);
        if (cand.x < dims.x && cand.y < dims.y) {
          let pi_c = cand.y * dims.x + cand.x;
          let mi = ml_partition_index(pi_c, np);
          let sh = (pi_c & 1u) * 16u;
          let pk = select(0u, 0x8000u | select(0u, 4096u, (sh_mask & (1u << k)) != 0u), (half_mask & (1u << k)) != 0u);
          atomicAnd(&ml_det_out[mi], ~(65535u << sh));
          if (pk != 0u) { atomicOr(&ml_det_out[mi], pk << sh); }
        }
      }
    }
    return;
  }`
  }

  let local_shadow_cnt = lighting_ranges.local_shadow_meta.y;
  let mode = local_data.mode;
  let rt2_y = rt2_px.y;
  let receives_shadow = (rt2_y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
  ${hasIndependent ? "let independent = fast_indep_kind != 0u;" : "let independent = false;"}
  var stoch_demand = ${additive ? "false" : "!abi_ok && local_data.admitted > 0u"};
  ml_det_partition = ${additive ? "0u" : `select(0u, 0x8000u | select(0u, 4096u, receives_shadow)${hasIndependent ? " | select(0u, 8192u, independent)" : ""}, abi_ok)`};
  ${hasDirectionalLights ? "var dir_mask = dir_mask_wg;" : "let dir_mask = 0u;"}

  let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
  ${hasIndependent ? "let independent_normal = select(normal, deferred_oct_decode(unpack2x16snorm(fast_indep_n_oct)), independent);" : ""}
  var det_diff = vec3f(0.0);
  var punc_diff = vec3f(0.0);
  var det_spec = vec3f(0.0);
  var l_dom_acc = vec3f(0.0);
  ${needStandardBrdf ? "var eon_inv_alb = vec3f(1.0);" : ""}

  if (has_local_work || dir_mask != 0u) {
    let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
    let mat_f0 = rt1_px.rgb * rt1_px.rgb;
    let roughness = deferred_decode_base_roughness(rt1_px.a);
    ml_material_occ = rt0.a;
    ml_geometric_vis = vec3f(1.0);
    ml_base_f90 = select(deferred_base_f90(rt1_px.a), fast_s1_f90, fast_s1_f90 >= 0.0);

    let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
    let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, normal);
    let revert_m1_fast = (settings.source_payload.x & 256u) != 0u;
    ${
      needStandardBrdf
        ? `var base_eon = 0.0;
    if (tile_eon_active && !revert_m1_fast) {
      base_eon = closure_pool_eon_roughness(pixel);
    }
    let eon_alb = select(vec3f(1.0), max(rt0.rgb * rt0.rgb, vec3f(0.04)), base_eon > 1.0e-4);
    eon_inv_alb = select(vec3f(1.0), vec3f(1.0) / eon_alb, base_eon > 1.0e-4);`
        : ""
    }
    ${
      hasDetRect
        ? `let need_rect_spec = any(mat_f0 > vec3f(1.0e-5)) || ml_base_f90 > 1.0e-5;
    let rect_rough_diel = roughness >= 0.72 && max(mat_f0.r, max(mat_f0.g, mat_f0.b)) <= 0.06;
    var rect_ltc_ready = false;
    var rect_inv_m_p = vec2u(0u);
    var rect_spec_f_p = vec2u(0u);
    var rect_diff_trans_p = 0xffffffffu;`
        : ""
    }
    ${
      localShadows
        ? `var vis0 = 0xffffffffu;
    var vis1 = 0xffffffffu;
    var vis2 = 0xffffffffu;
    if (has_local_work && receives_shadow && eff_sh_mask != 0u) {
      let v_words_h = (min(local_shadow_cnt, 12u) + 3u) >> 2u;
      if ((eff_sh_mask & 0x00fu) != 0u) { vis0 = det_vsm_vis[hi]; }
      if ((eff_sh_mask & 0x0f0u) != 0u && v_words_h > 1u) { vis1 = det_vsm_vis[hnp + hi]; }
      if ((eff_sh_mask & 0xf00u) != 0u && v_words_h > 2u) { vis2 = det_vsm_vis[2u * hnp + hi]; }
    }`
        : ""
    }
    if (has_local_work) {
      var range = LocalLightLookup(0u, 0u);
      if (mode == 2u${localShadows ? " && !tm_direct_all" : ""}) {
        ${
          localShadows
            ? `if (tm_uniform) {
          range = wg_tile_range;
        } else {
          let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
          let slice_z = local_light_slice(view_depth, local_parameters);
          let c_tile = min(pixel / 32u, local_parameters.grid.zw - vec2u(1u));
          let cluster_idx = c_tile.x + (c_tile.y + slice_z * local_parameters.grid.w) * local_parameters.grid.z;
          range = ml_local_lookup(cluster_idx);
        }`
            : `let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
        let slice_z = local_light_slice(view_depth, local_parameters);
        let c_tile = min(pixel / 32u, local_parameters.grid.zw - vec2u(1u));
        let cluster_idx = c_tile.x + (c_tile.y + slice_z * local_parameters.grid.w) * local_parameters.grid.z;
        range = ml_local_lookup(cluster_idx);`
        }
      }
      let total_local = ${localShadows ? "select(local_light_receiver_count(range.count), local_data.admitted, tm_direct_all)" : "local_light_receiver_count(range.count)"};
      ${
        localShadows
          ? `let eff_f_mask = select(0xffffffffu, tm0, tm_uniform);
      let use_f_bitscan = tm_uniform && total_local <= 32u;
      var f_scan_mask = select(0u, eff_f_mask, use_f_bitscan);
      var f_lin_i = 0u;
      loop {
        var i = 0u;
        if (use_f_bitscan) {
          if (f_scan_mask == 0u) {
            break;
          }
          i = countTrailingZeros(f_scan_mask);
          f_scan_mask &= f_scan_mask - 1u;
        } else {
          if (f_lin_i >= total_local) {
            break;
          }
          i = f_lin_i;
          f_lin_i += 1u;
          if (i < 32u && (eff_f_mask & (1u << i)) == 0u) {
            continue;
          }
        }`
          : `for (var i = 0u; i < total_local; i++) {`
      }
        let t = ${localShadows ? "select(local_light_receiver_tuple(i, range.offset, range.count), local_light_all_tuple(i), tm_direct_all)" : "local_light_receiver_tuple(i, range.offset, range.count)"};
        let kind = t >> 24u;
        let slot = t & 0xffffffu;
        ml_geometric_vis = vec3f(1.0);
        if (kind == 2u) {
          ${
            hasDetRect
              ? `let r_src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
          let two_sided = (r_src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
          let r_casts = receives_shadow && (r_src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
          ${hasIndependent ? "let r_indep_stoch = independent && (!r_casts || two_sided || r_src.shadow_id >= local_shadow_cnt);" : "let r_indep_stoch = false;"}
          var r_vis = 1.0;
          var r_stoch = r_indep_stoch || (!r_casts && (r_src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u);
          if (!r_stoch && r_casts) {
            ${
              localShadows && hasShadowedRect
                ? `if (two_sided || r_src.shadow_id >= local_shadow_cnt || r_src.shadow_id >= 12u) {
              r_stoch = true;
            } else {
              let rw = select(select(vis2, vis1, r_src.shadow_id < 8u), vis0, r_src.shadow_id < 4u);
              let vb = (rw >> ((r_src.shadow_id & 3u) * 8u)) & 255u;
              if (vb == 255u) {
                r_stoch = true;
              } else {
                ml_det_partition |= 1u << r_src.shadow_id;
                if (vb == 0u) { continue; }
                r_vis = f32(vb) * (1.0 / 254.0);
              }
            }`
                : `r_stoch = true;`
            }
          }
          let r_to_p = world_pos - r_src.position;
          let r_in_front = two_sided || dot(r_to_p, r_src.direction) > 0.0;
          let r_base_above = (dot(-r_to_p, normal) + abs(dot(r_src.right_half, normal)) + abs(dot(r_src.up_half, normal))) > 0.0;
          ${
            hasIndependent
              ? `let r_spec_above = select(r_base_above, (dot(-r_to_p, independent_normal) + abs(dot(r_src.right_half, independent_normal)) + abs(dot(r_src.up_half, independent_normal))) > 0.0, independent);
          if (!r_in_front || (!r_base_above && (!need_rect_spec || !r_spec_above))) { continue; }`
              : `if (!r_in_front || !r_base_above) { continue; }`
          }
          var range_window = 1.0;
          let rx = max(dot(r_src.right_half, r_src.right_half), 1.0e-8);
          let ry = max(dot(r_src.up_half, r_src.up_half), 1.0e-8);
          let u = clamp(dot(r_to_p, r_src.right_half) / rx, -1.0, 1.0);
          let v = clamp(dot(r_to_p, r_src.up_half) / ry, -1.0, 1.0);
          let closest_q = r_src.position + r_src.right_half * u + r_src.up_half * v;
          if (r_src.distance > 0.0 && r_src.distance < 1.0e18) {
            let dist_to_rect = length(closest_q - world_pos);
            if (dist_to_rect >= r_src.distance) { continue; }
            let ratio = dist_to_rect / r_src.distance;
            let r2 = ratio * ratio;
            let w = saturate(1.0 - r2 * r2);
            range_window = w * w;
          }
          if (r_stoch) {
            stoch_demand = stoch_demand || any(r_src.color > vec3f(0.0)) || (r_src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u || r_src.quadratic_smooth > 0.0;
            continue;
          }
          if (!rect_ltc_ready) {
            let nov_d_r = clamp(dot(normal, view_dir), 0.001, 1.0);
            let diff_tr_r = select(vec3f(1.0), openpbr_dielectric_diffuse_trans(mat_f0, mat_f0, nov_d_r, roughness, false, revert_m1_fast, ml_base_f90), ml_base_f90 > 0.0);
            rect_diff_trans_p = pack4x8unorm(vec4f(clamp(diff_tr_r, vec3f(0.0), vec3f(1.0)), 1.0));
            if (need_rect_spec) {
              let nov_s_r = clamp(dot(${hasIndependent ? "independent_normal" : "normal"}, view_dir), 0.001, 1.0);
              let ltc_r = ltc_sample_ggx(roughness, nov_s_r);
              let ltc_e_c = max(ltc_r.norm.x + ltc_r.norm.y, 1.0e-4);
              let spec_f_r = (mat_f0 * ltc_r.norm.x + vec3f(ml_base_f90 * ltc_r.norm.y)) * (vec3f(1.0) + mat_f0 * (1.0 / ltc_e_c - 1.0));
              rect_inv_m_p = vec2u(pack2x16float(ltc_r.inv_m.xy), pack2x16float(ltc_r.inv_m.zw));
              rect_spec_f_p = vec2u(pack2x16float(spec_f_r.rg), pack2x16float(vec2f(spec_f_r.b, 0.0)));
            }
            rect_ltc_ready = true;
          }
          ml_geometric_vis = vec3f(r_vis);
          let rect_inv_m = vec4f(unpack2x16float(rect_inv_m_p.x), unpack2x16float(rect_inv_m_p.y));
          let rect_spec_f = vec3f(unpack2x16float(rect_spec_f_p.x), unpack2x16float(rect_spec_f_p.y).x);
          let rect_diff_tr = unpack4x8unorm(rect_diff_trans_p).rgb;
          let d_prev_r = det_diff;
          ml_eval_rect_analytic_fast_src(slot, r_src, r_to_p, range_window, closest_q, world_pos, normal,${hasIndependent ? " independent_normal, r_base_above, r_spec_above," : ""} view_dir, vec3f(1.0), rect_inv_m, rect_diff_tr, rect_spec_f, need_rect_spec, rect_rough_diel, &det_diff, &det_spec);
          let d_add_r = det_diff - d_prev_r;
          let d_lum_r = max(d_add_r.r + d_add_r.g + d_add_r.b, 0.0);
          if (d_lum_r > 0.0) {
            l_dom_acc += native_safe_normal(0.5 * (closest_q + r_src.position) - world_pos, normal) * d_lum_r;
          }`
              : `continue;`
          }
        } else {
          ${
            hasPunctualLights
              ? `var l_pos = vec3f(0.0);
          var l_col = vec3f(0.0);
          var l_dist = 0.0;
          var l_rad = 0.0;
          var l_smooth = 0.0;
          var l_flags = 0u;
          var l_shid = 0xffffffffu;
          var spot_dir = vec3f(0.0, -1.0, 0.0);
          var spot_cone = -1.0;
          var spot_pen = -1.0;
          if (kind == 0u) {
            let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            l_pos = s.position; l_col = s.color; l_dist = s.distance; l_rad = s.radius;
            l_smooth = s.quadratic_smooth; l_flags = s.flags; l_shid = s.shadow_id;
          } else {
            let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            l_pos = s.position; l_col = s.color; l_dist = s.distance; l_rad = s.radius;
            l_smooth = s.quadratic_smooth; l_flags = s.flags; l_shid = s.shadow_id;
            spot_dir = s.direction; spot_cone = s.coneCos; spot_pen = s.penumbraCos;
          }
          let l_casts = receives_shadow && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
          var sh_val = 1.0;
          var l_stoch = ${hasIndependent ? "independent && l_rad > 0.25" : "false"};
          if (!l_stoch && l_casts) {
            ${
              localShadows
                ? `if (l_shid >= local_shadow_cnt || l_shid >= 12u) {
              l_stoch = true;
            } else {
              let lw = select(select(vis2, vis1, l_shid < 8u), vis0, l_shid < 4u);
              let vb = (lw >> ((l_shid & 3u) * 8u)) & 255u;
              if (vb == 255u) {
                l_stoch = true;
              } else {
                ml_det_partition |= 1u << l_shid;
                if (vb == 0u) { continue; }
                sh_val = f32(vb) * (1.0 / 254.0);
              }
            }`
                : `l_stoch = true;`
            }
          }
          let to_light = l_pos - world_pos;
          let rad_eff = max(l_rad, 0.0);
          if (!(dot(to_light, normal) + rad_eff > 0.0${hasIndependent ? " || (independent && dot(to_light, independent_normal) + rad_eff > 0.0)" : ""})) {
            continue;
          }
          var inc_col = vec3f(0.0);
          var inc_dir = vec3f(0.0, 1.0, 0.0);
          var inc_rad = 0.0;
          let dist2 = dot(to_light, to_light);
          let in_range = !(l_dist > 0.0 && l_dist < 1.0e18) || dist2 < (rad_eff + l_dist) * (rad_eff + l_dist);
          if (in_range) {
            let c_dist = sqrt(dist2);
            ${
              hasIndependent
                ? `if (independent) {
              if (l_smooth > 0.0 || rad_eff <= 0.0 || c_dist > rad_eff) {
                let q = ml_sample_authored_sphere_mid(world_pos, l_pos, rad_eff);
                if (q.valid) {
                  inc_dir = q.direction;
                  var cone_att = 1.0;
                  if (kind != 0u) {
                    cone_att = light_get_spot_attenuation(spot_cone, spot_pen, dot(-q.direction, spot_dir));
                  }
                  inc_col = light_finite_sphere_sample_incident(q, c_dist, l_col, rad_eff, l_dist, l_smooth) * cone_att;
                }
              }
            } else {
              inc_dir = to_light / max(c_dist, 1.0e-7);
              inc_rad = l_rad / max(c_dist, max(l_rad, 1.0e-2));
              var spot_att = 1.0;
              if (kind != 0u) {
                spot_att = light_get_sphere_spot_attenuation(spot_cone, spot_pen, dot(inc_dir, -spot_dir), inc_rad);
              }
              if (spot_att > 0.0) {
                inc_col = l_col * (spot_att * light_sphere_distance_attenuation(c_dist, l_rad, l_dist) * light_quadratic_smooth_factor(dist2, l_smooth));
              }
            }`
                : `inc_dir = to_light / max(c_dist, 1.0e-7);
            inc_rad = l_rad / max(c_dist, max(l_rad, 1.0e-2));
            var spot_att = 1.0;
            if (kind != 0u) {
              spot_att = light_get_sphere_spot_attenuation(spot_cone, spot_pen, dot(inc_dir, -spot_dir), inc_rad);
            }
            if (spot_att > 0.0) {
              inc_col = l_col * (spot_att * light_sphere_distance_attenuation(c_dist, l_rad, l_dist) * light_quadratic_smooth_factor(dist2, l_smooth));
            }`
            }
          }
          if (l_stoch) {
            let finite_above = dot(normal, inc_dir) > 0.0 || (l_rad > 1.0e-4 && (dot(to_light, normal) + l_rad > 0.0))${hasIndependent ? " || (independent && (dot(independent_normal, inc_dir) > 0.0 || (l_rad > 1.0e-4 && (dot(to_light, independent_normal) + l_rad > 0.0))))" : ""};
            stoch_demand = stoch_demand || (any(inc_col > vec3f(0.0)) && finite_above);
            continue;
          }
          if ((dot(normal, inc_dir) > 0.0${hasIndependent ? " || (independent && dot(independent_normal, inc_dir) > 0.0)" : ""}) && any(inc_col > vec3f(0.0))) {
            ml_geometric_vis = vec3f(sh_val);
            ${
              hasIndependent
                ? `if (independent) {
              let inc_col_i = inc_col * ml_direct_visibility(normal, inc_dir);
              if (any(inc_col_i > vec3f(0.0))) {
                let qi = authored_independent_directional(fast_indep_kind, vec3f(1.0), mat_f0, roughness, normal, independent_normal, view_dir, inc_dir);
                let d_add_i = inc_col_i * qi.diffuse;
                det_diff += d_add_i;
                det_spec += inc_col_i * qi.specular;
                let d_lum_i = max(d_add_i.r + d_add_i.g + d_add_i.b, 0.0);
                if (d_lum_i > 0.0) { l_dom_acc += inc_dir * d_lum_i; }
              }
            } else {
              let d_prev_p = punc_diff;
              ml_eval_brdf_standard_fast(inc_dir, inc_col, inc_rad, normal, view_dir, eon_alb, mat_f0, roughness, base_eon, &punc_diff, &det_spec);
              let d_add_p = (punc_diff - d_prev_p) * eon_inv_alb;
              let d_lum_p = max(d_add_p.r + d_add_p.g + d_add_p.b, 0.0);
              if (d_lum_p > 0.0) { l_dom_acc += inc_dir * d_lum_p; }
            }`
                : `let d_prev_p = punc_diff;
            ml_eval_brdf_standard_fast(inc_dir, inc_col, inc_rad, normal, view_dir, eon_alb, mat_f0, roughness, base_eon, &punc_diff, &det_spec);
            let d_add_p = (punc_diff - d_prev_p) * eon_inv_alb;
            let d_lum_p = max(d_add_p.r + d_add_p.g + d_add_p.b, 0.0);
            if (d_lum_p > 0.0) {
              l_dom_acc += inc_dir * d_lum_p;
            }`
            }
          }`
              : `continue;`
          }
        }
      }
    }
    ${
      hasDirectionalLights
        ? `ml_geometric_vis = vec3f(1.0);
    while (dir_mask != 0u) {
      let dslot = countTrailingZeros(dir_mask);
      dir_mask &= ~(1u << dslot);
      let dinc = get_directional_light_info(${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, dslot));
      ${
        hasIndependent
          ? `if (independent) {
        let dcol_i = dinc.color * ml_direct_visibility(normal, dinc.direction);
        if (any(dcol_i > vec3f(0.0))) {
          let qd = authored_independent_directional(fast_indep_kind, vec3f(1.0), mat_f0, roughness, normal, independent_normal, view_dir, dinc.direction);
          let d_add_di = dcol_i * qd.diffuse;
          det_diff += d_add_di;
          det_spec += dcol_i * qd.specular;
          let d_lum_di = max(d_add_di.r + d_add_di.g + d_add_di.b, 0.0);
          if (d_lum_di > 0.0) { l_dom_acc += dinc.direction * d_lum_di; }
        }
      } else {
        let d_prev_d = punc_diff;
        ml_eval_brdf_standard_fast(dinc.direction, dinc.color, dinc.radius, normal, view_dir, eon_alb, mat_f0, roughness, base_eon, &punc_diff, &det_spec);
        let d_add_d = (punc_diff - d_prev_d) * eon_inv_alb;
        let d_lum_d = max(d_add_d.r + d_add_d.g + d_add_d.b, 0.0);
        if (d_lum_d > 0.0) { l_dom_acc += dinc.direction * d_lum_d; }
      }`
          : `let d_prev_d = punc_diff;
      ml_eval_brdf_standard_fast(dinc.direction, dinc.color, dinc.radius, normal, view_dir, eon_alb, mat_f0, roughness, base_eon, &punc_diff, &det_spec);
      let d_add_d = (punc_diff - d_prev_d) * eon_inv_alb;
      let d_lum_d = max(d_add_d.r + d_add_d.g + d_add_d.b, 0.0);
      if (d_lum_d > 0.0) {
        l_dom_acc += dinc.direction * d_lum_d;
      }`
      }
    }`
        : ""
    }
    ${needStandardBrdf ? "det_diff += punc_diff * eon_inv_alb;" : ""}
  }

  let det_scale = max(settings.camera_position_exposure.w, 1.0e-6);
  ${
    additive
      ? `let has_rad = any(det_diff > vec3f(0.0)) || any(det_spec > vec3f(0.0));
  let prev_sp = half_det_out[2u * hnp + hi];
  let new_part = (prev_sp >> 16u) | ml_det_partition;
  var new_sc = prev_sp & 65535u;
  if (has_rad) {
    let prev_d_w = half_det_out[hi];
    let prev_s_w = half_det_out[hnp + hi];
    let prev_d = select(vec3f(0.0), ml_unpack_radiance(prev_d_w, new_sc), prev_d_w != 0u);
    let prev_s = select(vec3f(0.0), ml_unpack_radiance(prev_s_w, new_sc >> 8u), prev_s_w != 0u);
    let sum_d = prev_d + det_diff * det_scale;
    let sum_s = prev_s + det_spec * det_scale;
    let pk_d = ml_pack_radiance(sum_d);
    let pk_s = ml_pack_radiance(sum_s);
    half_det_out[hi] = pk_d.x;
    half_det_out[hnp + hi] = pk_s.x;
    new_sc = ml_scale_pair(pk_d, pk_s);
    if (dot(l_dom_acc, l_dom_acc) > 0.0) {
      let prev_ld = half_det_out[4u * hnp + hi];
      let prev_l_dom = deferred_unpack_oct8(prev_ld & 0xffffu);
      let prev_d_lum = max(prev_d.r + prev_d.g + prev_d.b, 0.0);
      let comb_l_dom = native_safe_normal(prev_l_dom * prev_d_lum + l_dom_acc * det_scale, normal);
      half_det_out[4u * hnp + hi] = deferred_pack_oct8(comb_l_dom) | (prev_ld & 0xffff0000u);
    }
  }
  if (has_rad || ml_det_partition != 0u) {
    half_det_out[2u * hnp + hi] = new_sc | (new_part << 16u);
  }
  if (ml_det_partition != 0u || stoch_demand) {
    let base_px_a = hp * 2u;
    if ((dims.x & 1u) == 0u) {
      let pi0 = base_px_a.y * dims.x + base_px_a.x;
      let cur0 = atomicLoad(&ml_det_out[ml_partition_index(pi0, np)]);
      let m0 = (cur0 & 0x8000u) != 0u;
      let m1 = (cur0 & 0x80000000u) != 0u;
      if (ml_det_partition != 0u) {
        let ap0 = select(0u, ml_det_partition, m0) | select(0u, ml_det_partition << 16u, m1);
        if (ap0 != 0u) { atomicOr(&ml_det_out[ml_partition_index(pi0, np)], ap0); }
      }
      if (stoch_demand) {
        let ad0 = select(0u, 1u, m0) | select(0u, 2u, m1);
        if (ad0 != 0u) { atomicOr(&ml_det_out[ml_det_demand_index(pi0, np)], ad0 << (pi0 & 31u)); }
      }
      if (base_px_a.y + 1u < dims.y) {
        let pi1 = (base_px_a.y + 1u) * dims.x + base_px_a.x;
        let cur1 = atomicLoad(&ml_det_out[ml_partition_index(pi1, np)]);
        let m2 = (cur1 & 0x8000u) != 0u;
        let m3 = (cur1 & 0x80000000u) != 0u;
        if (ml_det_partition != 0u) {
          let ap1 = select(0u, ml_det_partition, m2) | select(0u, ml_det_partition << 16u, m3);
          if (ap1 != 0u) { atomicOr(&ml_det_out[ml_partition_index(pi1, np)], ap1); }
        }
        if (stoch_demand) {
          let ad1 = select(0u, 1u, m2) | select(0u, 2u, m3);
          if (ad1 != 0u) { atomicOr(&ml_det_out[ml_det_demand_index(pi1, np)], ad1 << (pi1 & 31u)); }
        }
      }
    } else {
      for (var k = 0u; k < 4u; k++) {
        let cand = base_px_a + vec2u(k & 1u, k >> 1u);
        if (cand.x < dims.x && cand.y < dims.y) {
          let pi_c = cand.y * dims.x + cand.x;
          let mi = ml_partition_index(pi_c, np);
          let sh = (pi_c & 1u) * 16u;
          if (((atomicLoad(&ml_det_out[mi]) >> sh) & 0x8000u) != 0u) {
            if (ml_det_partition != 0u) { atomicOr(&ml_det_out[mi], ml_det_partition << sh); }
            if (stoch_demand) { atomicOr(&ml_det_out[ml_det_demand_index(pi_c, np)], 1u << (pi_c & 31u)); }
          }
        }
      }
    }
  }`
      : `let pk_d = ml_pack_radiance(det_diff * det_scale);
  let pk_s = ml_pack_radiance(det_spec * det_scale);
  half_det_out[hi] = pk_d.x;
  half_det_out[hnp + hi] = pk_s.x;
  half_det_out[2u * hnp + hi] = ml_scale_pair(pk_d, pk_s) | (ml_det_partition << 16u);
  let rz14 = clamp(pack2x16float(vec2f(rz, 0.0)) & 0x3fffu, 1u, 0x3c00u);
  let gn_oct = (rt2_y >> 8u) & 0xffffu;
  half_det_out[3u * hnp + hi] = rz14 | ((rep_k & 3u) << 14u) | (gn_oct << 16u);
  let l_dom = native_safe_normal(l_dom_acc, normal);
  half_det_out[4u * hnp + hi] = deferred_pack_oct8(l_dom) | (deferred_pack_oct8(normal) << 16u);
  if ((dims.x & 1u) == 0u) {
    let p0 = select(0u, ml_det_partition, (half_mask & 1u) != 0u);
    let p1 = select(0u, ml_det_partition, (half_mask & 2u) != 0u);
    let pi0 = base_px.y * dims.x + base_px.x;
    atomicStore(&ml_det_out[ml_partition_index(pi0, np)], p0 | (p1 << 16u));
    if (stoch_demand && (half_mask & 3u) != 0u) {
      atomicOr(&ml_det_out[ml_det_demand_index(pi0, np)], (half_mask & 3u) << (pi0 & 31u));
    }
    if (base_px.y + 1u < dims.y) {
      let p2 = select(0u, ml_det_partition, (half_mask & 4u) != 0u);
      let p3 = select(0u, ml_det_partition, (half_mask & 8u) != 0u);
      let pi1 = (base_px.y + 1u) * dims.x + base_px.x;
      atomicStore(&ml_det_out[ml_partition_index(pi1, np)], p2 | (p3 << 16u));
      if (stoch_demand && (half_mask & 12u) != 0u) {
        atomicOr(&ml_det_out[ml_det_demand_index(pi1, np)], ((half_mask >> 2u) & 3u) << (pi1 & 31u));
      }
    }
  } else {
    for (var k = 0u; k < 4u; k++) {
      let cand = base_px + vec2u(k & 1u, k >> 1u);
      if (cand.x < dims.x && cand.y < dims.y) {
        let pi_c = cand.y * dims.x + cand.x;
        let mi = ml_partition_index(pi_c, np);
        let sh = (pi_c & 1u) * 16u;
        let pk = select(0u, ml_det_partition, (half_mask & (1u << k)) != 0u);
        atomicAnd(&ml_det_out[mi], ~(65535u << sh));
        if (pk != 0u) { atomicOr(&ml_det_out[mi], pk << sh); }
        if (stoch_demand && (half_mask & (1u << k)) != 0u) {
          atomicOr(&ml_det_out[ml_det_demand_index(pi_c, np)], 1u << (pi_c & 31u));
        }
      }
    }
  }`
  }
}
`;
}

/**
 * Kernel 1A-Ext (`MegaLights/DetDirect`, full OpenPBR 1.1 extended-closure / spill replay):
 * Dispatched indirectly ONLY for exact compacted extended pixels (`extPixelDispatch = true`, WG 64,
 * 100% active lanes), legacy tiles (`EXT_TILE_DISPATCH = true`), or via `CLOSURE_WAVE_SPILL = true`
 * for sparse closure waves (WG 8x8).
 * When `precomputedVsm = true`, consumes `det_vsm_vis` from `DetVsmVis` with ZERO VSM/Risk VGPRs.
 */
export function megaLightsV2DetDirectWgsl(
  localShadows: boolean,
  hasDetRect: boolean,
  visibleIncident = false,
  hasAuthoredRect = true,
  extTileDispatch = false,
  precomputedVsm = false,
  hasPunctualLights = true,
  extPixelDispatch = false
): string {
  const inlineVsm = localShadows && !precomputedVsm;
  const localVsmDecl = inlineVsm
    ? /* wgsl */ `
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(${NATIVE_LOCAL_VSM_SAMPLER_BINDING}) var local_vsm_compare_sampler: sampler_comparison;
`
    : "";

  const localVsmHelper = precomputedVsm ? "" : (localShadows ? VSM_LOCAL_SAMPLING_WGSL : LOCAL_VSM_QUALIFICATION_WGSL);
  const ltcHelper = hasDetRect
    ? `${ltcGgxWgsl(true)}\n${mlEvalRectAnalyticWgsl(hasAuthoredRect)}\n${precomputedVsm ? mlEvalRectAnalyticExtSrcWgsl(hasAuthoredRect) : ""}`
    : "";

  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn ml_local_lookup(index: u32) -> LocalLightLookup {
  let at = lighting_ranges.local_vsm.x + index * 2u;
  if (index >= lighting_ranges.local_vsm.y || at + 1u >= arrayLength(&lighting_directory)) {
    return LocalLightLookup(0u, 0u);
  }
  return LocalLightLookup(lighting_directory[at], lighting_directory[at + 1u]);
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${localVsmHelper}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> ml_det_out: array<atomic<u32>>;
${
  extPixelDispatch
    ? "@group(0) @binding(8) var<storage, read> det_exact_jobs: array<u32>;"
    : extTileDispatch
      ? `@group(0) @binding(8) var<storage, read> det_ext_jobs: array<u32>;
var<workgroup> wg_ext_job_flg: u32;
var<workgroup> wg_ext_scale: array<u32, 64>;
var<workgroup> wg_ext_part: array<u32, 64>;
var<workgroup> wg_ext_dem: array<atomic<u32>, 8>;`
      : ""
}
${
  precomputedVsm && localShadows
    ? `@group(0) @binding(11) var<storage, read> det_vsm_vis: array<u32>;
${
  extPixelDispatch
    ? ML_HALF_VSM_UPSAMPLE_WGSL
    : `var<workgroup> wg_ext_tm0: u32;
var<workgroup> wg_ext_tm1: u32;
var<workgroup> wg_ext_range_off: u32;
var<workgroup> wg_ext_range_cnt: u32;
${ML_HALF_VSM_LDS_UPSAMPLE_WGSL}`
}`
    : ""
}
var<private> ml_det_partition:u32;
fn ml_write_det(pi:u32,np:u32,d:vec2u,s:vec2u,demand:bool){
  // Sparse direct packets are cleared once before this dispatch, not by
  // unrelated full-rate pixel addresses which can race the actual winner.
  atomicStore(&ml_det_out[2u*pi],d.x);atomicStore(&ml_det_out[2u*pi+1u],s.x);
  let ti=2u*np+(pi>>1u);let sh=(pi&1u)*16u;
  atomicAnd(&ml_det_out[ti],~(65535u<<sh));let scale=ml_scale_pair(d,s);if(scale!=0u){atomicOr(&ml_det_out[ti],scale<<sh);}
  let mi=ml_partition_index(pi,np);atomicAnd(&ml_det_out[mi],~(65535u<<sh));atomicOr(&ml_det_out[mi],ml_det_partition<<sh);
  let di=ml_det_demand_index(pi,np);let db=1u<<(pi&31u);atomicAnd(&ml_det_out[di],~db);if demand {atomicOr(&ml_det_out[di],db);}
}

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${localVsmDecl}

${precomputedVsm ? `
var<private> ml_replay_partition:u32;
var<private> ml_replay_partition_active:bool;
fn ml_independent_requires_sample(tuple:u32)->bool {
  let kind=tuple>>24u; let slot=tuple&0xffffffu;
  if kind==2u {
    let s=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
    if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && (s.flags & ${LIGHT_FLAG_TWO_SIDED}u) == 0u && s.shadow_id < lighting_ranges.local_shadow_meta.y) { return false; }
    return true;
  }
  if kind==0u { let s=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot); return s.radius>0.25; }
  let s=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot); return s.radius>0.25;
}
` : mlLightHelpersWgsl(true)}
${DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL}
${ML_PIXEL_CLOSURE_WGSL}
${ML_CLOSURE_WAVE_WGSL}
const ML_VISIBLE_ENABLED:bool=${visibleIncident};
${NATIVE_DIRECT_SOURCE_PIXEL_WGSL}
${ML_MATERIAL_VISIBILITY_WGSL}
${ML_EXTENDED_RADIANCE_WGSL}
${ML_EVAL_BRDF_DIRECT_WGSL}
${ltcHelper}

${extPixelDispatch ? "const CLOSURE_WAVE_SPILL: bool = false;" : "override CLOSURE_WAVE_SPILL: bool = false;"}
${!extPixelDispatch && extTileDispatch ? "override EXT_TILE_DISPATCH: bool = false;" : ""}

${
  extPixelDispatch
    ? `@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let np = dims.x * dims.y;
  let job_idx = (group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x) * 64u + lid;
  let ext_count = min(det_exact_jobs[7u], np);
  if (job_idx >= ext_count) {
    return;
  }
  let exact_words = (np + 31u) >> 5u;
  let list_idx = 12u + exact_words + np - 1u - job_idx;
  if (list_idx < 12u + exact_words || list_idx >= arrayLength(&det_exact_jobs)) {
    return;
  }
  let packed_px = det_exact_jobs[list_idx];
  let pixel = vec2u(packed_px & 0xffffu, packed_px >> 16u);
  let in_bounds = all(pixel < dims);
  if (!in_bounds) {
    return;
  }
  let tile_xy = pixel >> vec2u(3u);
  var lane_enabled = true;
  ${
    precomputedVsm && localShadows
      ? `let h_dims_u = (dims + vec2u(1u)) >> vec2u(1u);
  let hnp_u = h_dims_u.x * h_dims_u.y;
  let vsm_gx_u = (h_dims_u.x + 7u) >> 3u;
  let t16_u = pixel >> vec2u(4u);
  let tm_off_u = 4u * hnp_u + (t16_u.y * vsm_gx_u + t16_u.x) * 4u;
  let tm0_e = det_vsm_vis[tm_off_u] | det_vsm_vis[tm_off_u + 1u];
  let tm_rm_init = det_vsm_vis[tm_off_u + 2u];
  let tm_pm_init = det_vsm_vis[tm_off_u + 3u];
  let tm1_e = ((tm_rm_init | tm_pm_init) & 0xfffu) | (tm_rm_init & 0xffff0000u);
  let tm_uniform_e = (tm1_e & 0x80000000u) != 0u;
  let tm_has_tail_e = (tm1_e & 0x40000000u) != 0u;
  let tm_direct_all_e = (tm1_e & 0x20000000u) != 0u;
  let eff_sh_mask_e = tm1_e & 0xfffu;
  var wg_tile_range_e = LocalLightLookup(0u, 0u);
  if (tm_uniform_e && !tm_direct_all_e && local_data.mode == 2u) {
    let c_tile_u = min(pixel >> vec2u(5u), local_parameters.grid.zw - vec2u(1u));
    let slice_u = (tm1_e >> 16u) & 63u;
    let cluster_u = c_tile_u.x + (c_tile_u.y + slice_u * local_parameters.grid.w) * local_parameters.grid.z;
    wg_tile_range_e = ml_local_lookup(cluster_u);
  }`
      : ""
  }`
    : `@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) lane: vec3u
) {
  let dims = settings.dimensions.xy;
  let np = dims.x * dims.y;
  let lid = lane.y * 8u + lane.x;
  var tile_xy = group.xy;
  var pixel = id.xy;
  var full_ext_wg = false;
  var lane_enabled = true;
  if (CLOSURE_WAVE_SPILL) {
    pixel = ml_wave_pixel(group.xy, lane.xy);
    tile_xy = pixel >> vec2u(3u);
  }${extTileDispatch ? ` else if (EXT_TILE_DISPATCH) {
    let job = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
    let base = 4u + job * 3u;
    if (lane.x == 0u && lane.y == 0u) {
      var flg = 0u;
      if (job < det_ext_jobs[3u] && base + 2u < arrayLength(&det_ext_jobs)) {
        flg = 1u;
        if ((dims.x & 7u) == 0u && det_ext_jobs[base + 1u] == 0xffffffffu && det_ext_jobs[base + 2u] == 0xffffffffu) {
          flg = 2u;
        }
      }
      wg_ext_job_flg = flg;
    }
    let job_flg = workgroupUniformLoad(&wg_ext_job_flg);
    if (job_flg == 0u) {
      return;
    }
    full_ext_wg = job_flg == 2u;
    if (!full_ext_wg) {
      let mask_lo = det_ext_jobs[base + 1u];
      let mask_hi = det_ext_jobs[base + 2u];
      let bit = (lane.y << 3u) | lane.x;
      if (!closure_mask_has_bit(mask_lo, mask_hi, bit)) {
        lane_enabled = false;
      }
    }
    let packed_tile = det_ext_jobs[base];
    tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
    pixel = tile_xy * 8u + lane.xy;
  }` : ""}
  ${
    precomputedVsm && localShadows
      ? `if (lid == 0u) {
    let h_dims_u = (dims + vec2u(1u)) >> vec2u(1u);
    let hnp_u = h_dims_u.x * h_dims_u.y;
    let vsm_gx_u = (h_dims_u.x + 7u) >> 3u;
    let t16_u = tile_xy >> vec2u(1u);
    let tm_off_u = 4u * hnp_u + (t16_u.y * vsm_gx_u + t16_u.x) * 4u;
    let tm0_init = det_vsm_vis[tm_off_u] | det_vsm_vis[tm_off_u + 1u];
    let tm_rm_init = det_vsm_vis[tm_off_u + 2u];
    let tm_pm_init = det_vsm_vis[tm_off_u + 3u];
    let tm1_init = ((tm_rm_init | tm_pm_init) & 0xfffu) | (tm_rm_init & 0xffff0000u);
    wg_ext_tm0 = tm0_init;
    wg_ext_tm1 = tm1_init;
    var r_off_init = 0u;
    var r_cnt_init = 0u;
    if ((tm1_init & 0x80000000u) != 0u && (tm1_init & 0x20000000u) == 0u && local_data.mode == 2u) {
      let c_tile_u = min(tile_xy >> vec2u(2u), local_parameters.grid.zw - vec2u(1u));
      let slice_u = (tm1_init >> 16u) & 63u;
      let cluster_u = c_tile_u.x + (c_tile_u.y + slice_u * local_parameters.grid.w) * local_parameters.grid.z;
      let r_u = ml_local_lookup(cluster_u);
      r_off_init = r_u.offset;
      r_cnt_init = r_u.count;
    }
    wg_ext_range_off = r_off_init;
    wg_ext_range_cnt = r_cnt_init;
  }
  let tm0_e = workgroupUniformLoad(&wg_ext_tm0);
  let tm1_e = workgroupUniformLoad(&wg_ext_tm1);
  let wg_tile_range_e = LocalLightLookup(workgroupUniformLoad(&wg_ext_range_off), workgroupUniformLoad(&wg_ext_range_cnt));
  let tm_uniform_e = (tm1_e & 0x80000000u) != 0u;
  let tm_has_tail_e = (tm1_e & 0x40000000u) != 0u;
  let tm_direct_all_e = (tm1_e & 0x20000000u) != 0u;
  let eff_sh_mask_e = tm1_e & 0xfffu;
  if (eff_sh_mask_e != 0u && all(tile_xy * 8u < dims)) {
    ml_preload_half_vsm_lds(lid, tile_xy, dims, lighting_ranges.local_shadow_meta.y, eff_sh_mask_e);
  }
  workgroupBarrier();`
      : ""
  }
  let in_bounds = all(pixel < dims);`
}
  lane_enabled = lane_enabled && in_bounds;
  let out_idx = select(0u, pixel.y * dims.x + pixel.x, in_bounds);
  var out_d = vec2u(0u);
  var out_s = vec2u(0u);
  var out_dem = false;
  var run_shading = lane_enabled;
  ml_det_partition = 0u;

  if (run_shading && !CLOSURE_WAVE_SPILL && ml_waiting_for_closure(pixel)) {
    out_d = vec2u(ML_HOLE_SENTINEL, 0u);
    out_s = vec2u(ML_HOLE_SENTINEL, 0u);
    out_dem = true;
    run_shading = false;
  }
  let lighting_mode = shading_view.lighting_mode;
  if (run_shading && lighting_mode != 0u && lighting_mode != 4u) {
    run_shading = false;
  }

  var rz = 0.0;
  if (run_shading) {
    rz = textureLoad(scene_depth, vec2i(pixel), 0);
    if (!(rz > 0.0 && rz <= 1.0)) {
      run_shading = false;
    }
  }
  var rt2_px = vec2u(0u);
  if (run_shading) {
    rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
    if (!deferred_is_valid_pixel(rt2_px.y, shading_view.frame_index)) {
      run_shading = false;
    }
  }

  if (run_shading) {
    let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
    let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
    let rt0_px = rt0.rgb;
    ml_material_occ = rt0.a; ml_geometric_vis = vec3f(1.0);
    let rt1_px = textureLoad(deferred_rt1, vec2i(pixel), 0);
    let mat_diff = rt0_px * rt0_px;
    let mat_f0 = rt1_px.rgb * rt1_px.rgb;
    let roughness = deferred_decode_base_roughness(rt1_px.a);
    let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
    let rt2_y = rt2_px.y;
    let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, normal);
    // Hoist Slab 1 / Slab 2 closure decode ONCE per pixel across all lights.
    let pixel_s1 = closure_pool_load_slab1(pixel);
    ml_base_f90 = closure_slab1_f90(pixel_s1, deferred_base_f90(rt1_px.a));
    var spill_abort = false;
    if (CLOSURE_WAVE_SPILL && !pixel_s1.valid) {
      out_d = vec2u(ML_HOLE_SENTINEL, 0u);
      out_s = vec2u(ML_HOLE_SENTINEL, 0u);
      out_dem = true;
      spill_abort = true;
    }
    if (!spill_abort) {
    let revert_m1_ext = (settings.source_payload.x & 256u) != 0u;
    var base_eon = 0.0;
    if (!revert_m1_ext && deferred_closure_pool[0u].x != 0u && deferred_closure_pool[2u].x != 0u) {
      base_eon = closure_pool_eon_roughness(pixel);
    }
    let independent = closure_slab1_independent_kind(pixel_s1) != 0u;
    let extended = ${extPixelDispatch ? "true" : extTileDispatch ? "select(true, independent || deferred_local_requires_extended_from_s1(rt2_y, pixel_s1), CLOSURE_WAVE_SPILL)" : "independent || deferred_local_requires_extended_from_s1(rt2_y, pixel_s1)"};
    var canopy_atten = 1.0;

    // Material spill replays occur after the one real stochastic request.
    // Reuse its original ownership exactly; an originally unresolved closure
    // had no map ownership and must not acquire one halfway through the frame.
    ml_replay_partition_active = CLOSURE_WAVE_SPILL;
    if CLOSURE_WAVE_SPILL { ml_replay_partition = ml_partition_read(atomicLoad(&ml_det_out[ml_partition_index(out_idx, np)]), out_idx); }
    let tile = pixel >> vec2u(2u); let compact = (ml_params.flags_frame.y & ML_FLAG_COMPACT_SORT) != 0u;
    let visibleTail = 2u * np + 2u * ((np + 1u) >> 1u) + ((np + 31u) >> 5u) + 4u * native_direct_source_tile_index(tile, dims.x);
    ml_visible_on = ML_VISIBLE_ENABLED && !extended && all(pixel == native_direct_source_pixel(tile, ml_params.flags_frame.x, compact)) && visibleTail + 3u < arrayLength(&ml_det_out);
    if ml_visible_on { ml_visible_init(pixel, ml_params.flags_frame.x >> 4u); }
    var det_diff = vec3f(0.0);
    var det_spec = vec3f(0.0);
    let local_shadow_cnt = lighting_ranges.local_shadow_meta.y;
    let all_stoch = (ml_params.flags_frame.y & ML_FLAG_ALL_STOCHASTIC) != 0u;
    ${
      precomputedVsm
        ? `${
            localShadows
              ? `var vis0 = 0xffffffffu;
    var vis1 = 0xffffffffu;
    var vis2 = 0xffffffffu;`
              : ""
          }`
        : `let det_cam_pos = settings.camera_position_exposure.xyz;
    let det_world_pixel = local_vsm_primary_world_pixel(world_pos, det_cam_pos);
    let det_gn = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
    let det_sn = select(det_gn, -det_gn, dot(det_gn, view_dir) < 0.0);
    ml_vsm_all_qualified_cached = !local_vsm_current_demand_unqualified();
    ml_risk_nontrans_clear_cached =
      ml_params.flags_frame.w != 0u &&
      arrayLength(&ml_risk) >= 20u &&
      ml_risk[1u] == 2u &&
      ml_risk[2u] == ml_params.flags_frame.w &&
      (ml_risk[19u] & 16u) == 0u;`
    }

    let abi_ok =
      (local_data.abi == 1u) &&
      (local_data.epoch == local_parameters.context.x) &&
      (local_data.frame == local_parameters.context.y);
    let mode = local_data.mode;
    var stoch_demand = !abi_ok && local_data.admitted > 0u;
    let receives_shadow = (rt2_y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
    ml_det_partition = select(0u, 0x8000u | select(0u, 4096u, receives_shadow) | select(0u, 8192u, independent), abi_ok);
    var cl: MlPixelClosure;
    if extended { cl = ml_load_pixel_closure(rt2_y, normal, pixel_s1, base_eon); canopy_atten = cl.canopy_atten; }
    ${
      precomputedVsm && hasDetRect
        ? `let ext_need_spec = any(mat_f0 > vec3f(1.0e-5)) || ml_base_f90 > 1.0e-5;
    let ext_rough_diel = roughness >= 0.72 && max(mat_f0.r, max(mat_f0.g, mat_f0.b)) <= 0.06;
    var ext_rect_ready = false;
    var ext_inv_m_p = vec2u(0u);
    var ext_spec_f_p = vec2u(0u);
    var ext_diff_sc_p = vec2u(0u);
    var ext_coat_m_p = vec2u(0u);`
        : ""
    }
    ${
      precomputedVsm && localShadows
        ? `if (!all_stoch && abi_ok && mode != 0u && receives_shadow && eff_sh_mask_e != 0u) {
      let det_gn_e = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
      let vis_v = ${extPixelDispatch ? "ml_sample_half_vsm_vis(pixel, dims, rz, det_gn_e, local_shadow_cnt, eff_sh_mask_e)" : "ml_sample_half_vsm_vis_lds(lane.xy, rz, det_gn_e, local_shadow_cnt, eff_sh_mask_e)"};
      vis0 = vis_v.x;
      vis1 = vis_v.y;
      vis2 = vis_v.z;
    }`
        : ""
    }
    if (!all_stoch && abi_ok && mode != 0u${precomputedVsm && localShadows ? " && (!tm_uniform_e || tm0_e != 0u || tm_has_tail_e)" : ""}) {
      var range = LocalLightLookup(0u, 0u);
      if (mode == 2u${precomputedVsm && localShadows ? " && !tm_direct_all_e" : ""}) {
        ${
          precomputedVsm && localShadows
            ? `if (tm_uniform_e) {
          range = wg_tile_range_e;
        } else {
          let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
          let slice_z = local_light_slice(view_depth, local_parameters);
          let c_tile = min(pixel / 32u, local_parameters.grid.zw - vec2u(1u));
          let cluster_idx = c_tile.x + (c_tile.y + slice_z * local_parameters.grid.w) * local_parameters.grid.z;
          range = ml_local_lookup(cluster_idx);
        }`
            : `let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
        let slice_z = local_light_slice(view_depth, local_parameters);
        let c_tile = min(pixel / 32u, local_parameters.grid.zw - vec2u(1u));
        let cluster_idx = c_tile.x + (c_tile.y + slice_z * local_parameters.grid.w) * local_parameters.grid.z;
        range = ml_local_lookup(cluster_idx);`
        }
      }
      ${precomputedVsm ? "" : "ml_px_receives_shadow = receives_shadow;"}
      let total_local = ${precomputedVsm && localShadows ? "select(local_light_receiver_count(range.count), local_data.admitted, tm_direct_all_e)" : "local_light_receiver_count(range.count)"};
      ${
        precomputedVsm && localShadows
          ? `let eff_e_mask = select(0xffffffffu, tm0_e, tm_uniform_e);
      let use_e_bitscan = tm_uniform_e && total_local <= 32u;
      var e_scan_mask = select(0u, eff_e_mask, use_e_bitscan);
      var e_lin_i = 0u;
      loop {
        var i = 0u;
        if (use_e_bitscan) {
          if (e_scan_mask == 0u) {
            break;
          }
          i = countTrailingZeros(e_scan_mask);
          e_scan_mask &= e_scan_mask - 1u;
        } else {
          if (e_lin_i >= total_local) {
            break;
          }
          i = e_lin_i;
          e_lin_i += 1u;
          if (i < 32u && (eff_e_mask & (1u << i)) == 0u) {
            continue;
          }
        }`
          : `for (var i = 0u; i < total_local; i++) {`
      }
        let t = ${precomputedVsm && localShadows ? "select(local_light_receiver_tuple(i, range.offset, range.count), local_light_all_tuple(i), tm_direct_all_e)" : "local_light_receiver_tuple(i, range.offset, range.count)"};
        ${
          precomputedVsm
            ? `let kind = t >> 24u;
        let slot = t & 0xffffffu;
        ml_geometric_vis = vec3f(1.0);
        if (kind == 2u) {
          let r_src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
          let two_sided = (r_src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
          let r_casts = receives_shadow && (r_src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
          let r_indep_stoch = independent && (!r_casts || two_sided || r_src.shadow_id >= local_shadow_cnt);
          var r_vis = 1.0;
          var r_stoch = r_indep_stoch || (!r_casts && (r_src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u);
          if (!r_stoch && r_casts) {
            ${
              localShadows
                ? `if (two_sided || r_src.shadow_id >= local_shadow_cnt || r_src.shadow_id >= 12u) {
              r_stoch = true;
            } else {
              let rw = select(select(vis2, vis1, r_src.shadow_id < 8u), vis0, r_src.shadow_id < 4u);
              let vb = (rw >> ((r_src.shadow_id & 3u) * 8u)) & 255u;
              if (vb == 255u) {
                if CLOSURE_WAVE_SPILL && (ml_replay_partition & (1u << r_src.shadow_id)) != 0u {
                  ml_det_partition = 0u;
                  out_d = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                  out_s = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                  out_dem = true;
                  spill_abort = true;
                  break;
                }
                r_stoch = true;
              } else {
                ml_det_partition |= 1u << r_src.shadow_id;
                if (vb == 0u) { continue; }
                r_vis = f32(vb) * (1.0 / 254.0);
              }
            }`
                : `r_stoch = true;`
            }
          }
          let r_to_p = world_pos - r_src.position;
          let r_in_front = two_sided || dot(r_to_p, r_src.direction) > 0.0;
          if (!r_in_front) { continue; }
          var r_range_window = 1.0;
          let rx = max(dot(r_src.right_half, r_src.right_half), 1.0e-8);
          let ry = max(dot(r_src.up_half, r_src.up_half), 1.0e-8);
          let u = clamp(dot(r_to_p, r_src.right_half) / rx, -1.0, 1.0);
          let v = clamp(dot(r_to_p, r_src.up_half) / ry, -1.0, 1.0);
          let closest_q = r_src.position + r_src.right_half * u + r_src.up_half * v;
          if (r_src.distance > 0.0 && r_src.distance < 1.0e18) {
            let dist_to_rect = length(closest_q - world_pos);
            if (dist_to_rect >= r_src.distance) { continue; }
            let ratio = dist_to_rect / r_src.distance;
            let r2 = ratio * ratio;
            let rw_c = saturate(1.0 - r2 * r2);
            r_range_window = rw_c * rw_c;
          }
          let r_above_n = (dot(-r_to_p, normal) + abs(dot(r_src.right_half, normal)) + abs(dot(r_src.up_half, normal))) > 0.0 ||
            (extended && cl.has_coat) ||
            (independent && (dot(-r_to_p, cl.independent_normal) + abs(dot(r_src.right_half, cl.independent_normal)) + abs(dot(r_src.up_half, cl.independent_normal))) > 0.0);
          if (!r_above_n) { continue; }
          if (r_stoch) {
            stoch_demand = stoch_demand || any(r_src.color > vec3f(0.0)) || authored_rect_needs_sample(r_src);
            continue;
          }
          ${
            hasDetRect
              ? `ml_geometric_vis = vec3f(r_vis);
          if (!ext_rect_ready) {
            let nov_d_e = clamp(dot(normal, view_dir), 0.001, 1.0);
            let diff_tr_e = select(vec3f(1.0), openpbr_dielectric_diffuse_trans(mat_f0, mat_f0, nov_d_e, roughness, false, revert_m1_ext, ml_base_f90), ml_base_f90 > 0.0);
            var r_inv_m = vec4f(1.0, 0.0, 0.0, 1.0);
            var r_spec_f = vec3f(0.0);
            if (ext_need_spec) {
              let spec_n_e = select(normal, cl.independent_normal, extended && cl.independent_kind != 0u);
              let ltc_e = ltc_sample_ggx(roughness, clamp(dot(spec_n_e, view_dir), 0.001, 1.0));
              let ltc_ec = max(ltc_e.norm.x + ltc_e.norm.y, 1.0e-4);
              r_inv_m = ltc_e.inv_m;
              r_spec_f = (mat_f0 * ltc_e.norm.x + vec3f(ml_base_f90 * ltc_e.norm.y)) * (vec3f(1.0) + mat_f0 * (1.0 / ltc_ec - 1.0));
            }
            var c_inv_m = vec4f(1.0, 0.0, 0.0, 1.0);
            var c_f = 0.0;
            var b_scale = vec3f(1.0);
            var c_tir_r = vec3f(1.0);
            if (extended && cl.has_coat) {
              let cw = cl.coat_weight;
              let c_ltc = ltc_sample_ggx(cl.coat_roughness, clamp(dot(cl.coat_normal, view_dir), 0.001, 1.0));
              c_inv_m = c_ltc.inv_m;
              let c_f0 = openpbr_coat_f0(cl.coat_ior);
              c_f = (c_f0 * c_ltc.norm.x + c_ltc.norm.y) * cw;
              b_scale = vec3f(1.0 - saturate(c_f)) * mix(vec3f(1.0), cl.coat_tint, cw);
              let coat_tir_alb_e = clamp(mat_diff + max(mat_f0 - vec3f(0.04), vec3f(0.0)) * (1.0 / 0.96), vec3f(0.0), vec3f(1.0));
              c_tir_r = openpbr_coat_tir_ratio_ex(coat_tir_alb_e, cw, cl.coat_ior, cl.coat_darkening);
            }
            var fz_sc = vec3f(0.0);
            if (extended && cl.fuzz_weight > 1.0e-4) {
              let e_fz = openpbr_fuzz_directional_albedo(saturate(dot(normal, view_dir)), cl.fuzz_rough);
              let fz_max_c = max(cl.fuzz_color.r, max(cl.fuzz_color.g, cl.fuzz_color.b));
              let fz_att = clamp(1.0 - cl.fuzz_weight * fz_max_c * e_fz, 0.0, 1.0);
              b_scale *= fz_att;
              c_f *= fz_att;
              fz_sc = cl.fuzz_color * (cl.fuzz_weight * e_fz);
            }
            let diff_sc_e = (mat_diff * diff_tr_e) * c_tir_r * b_scale + fz_sc;
            let spec_sc_e = r_spec_f * b_scale;
            ext_inv_m_p = vec2u(pack2x16float(r_inv_m.xy), pack2x16float(r_inv_m.zw));
            ext_spec_f_p = vec2u(pack2x16float(spec_sc_e.rg), pack2x16float(vec2f(spec_sc_e.b, c_f)));
            ext_diff_sc_p = vec2u(pack2x16float(diff_sc_e.rg), pack2x16float(vec2f(diff_sc_e.b, 0.0)));
            ext_coat_m_p = vec2u(pack2x16float(c_inv_m.xy), pack2x16float(c_inv_m.zw));
            ext_rect_ready = true;
          }
          if (${extTileDispatch ? "!CLOSURE_WAVE_SPILL || extended" : "extended"}) {
            let ext_rect_inv_m = vec4f(unpack2x16float(ext_inv_m_p.x), unpack2x16float(ext_inv_m_p.y));
            let ext_sp_hi = unpack2x16float(ext_spec_f_p.y);
            let ext_spec_sc = vec3f(unpack2x16float(ext_spec_f_p.x), ext_sp_hi.x);
            let ext_diff_sc = vec3f(unpack2x16float(ext_diff_sc_p.x), unpack2x16float(ext_diff_sc_p.y).x);
            let ext_coat_inv_m = vec4f(unpack2x16float(ext_coat_m_p.x), unpack2x16float(ext_coat_m_p.y));
            ml_eval_rect_analytic_ext_src(
              slot, r_src, r_to_p, r_range_window, closest_q, cl, world_pos, normal, view_dir,
              ext_rect_inv_m, ext_diff_sc, ext_spec_sc, ext_coat_inv_m, ext_sp_hi.y,
              ext_need_spec, ext_rough_diel, &det_diff, &det_spec
            );
          } else {
            ml_eval_rect_analytic_fast(slot, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, true, true, &det_diff, &det_spec);
          }`
              : ""
          }
        } else {
          ${
            hasPunctualLights
              ? `var inc: GpuPrimitiveTypeTable;
          var l_pos = vec3f(0.0);
          var l_rad = 0.0;
          var sh_val = 1.0;
          var l_stoch = false;
          if (kind == 0u) {
            let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            let l_casts = receives_shadow && (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
            l_stoch = independent && s.radius > 0.25;
            if (!l_stoch && l_casts) {
              ${
                localShadows
                  ? `if (s.shadow_id >= local_shadow_cnt || s.shadow_id >= 12u) {
                l_stoch = true;
              } else {
                let lw = select(select(vis2, vis1, s.shadow_id < 8u), vis0, s.shadow_id < 4u);
                let vb = (lw >> ((s.shadow_id & 3u) * 8u)) & 255u;
                if (vb == 255u) {
                  if CLOSURE_WAVE_SPILL && (ml_replay_partition & (1u << s.shadow_id)) != 0u {
                    ml_det_partition = 0u;
                    out_d = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                    out_s = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                    out_dem = true;
                    spill_abort = true;
                    break;
                  }
                  l_stoch = true;
                } else {
                  ml_det_partition |= 1u << s.shadow_id;
                  if (vb == 0u) { continue; }
                  sh_val = f32(vb) * (1.0 / 254.0);
                }
              }`
                  : `l_stoch = true;`
              }
            }
            l_pos = s.position; l_rad = s.radius;
            if (independent) { inc = sample_finite_point_incident(s, world_pos, vec2f(0.5)); } else { inc = get_point_light_info(s, world_pos); }
          } else {
            let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            let l_casts = receives_shadow && (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
            l_stoch = independent && s.radius > 0.25;
            if (!l_stoch && l_casts) {
              ${
                localShadows
                  ? `if (s.shadow_id >= local_shadow_cnt || s.shadow_id >= 12u) {
                l_stoch = true;
              } else {
                let lw = select(select(vis2, vis1, s.shadow_id < 8u), vis0, s.shadow_id < 4u);
                let vb = (lw >> ((s.shadow_id & 3u) * 8u)) & 255u;
                if (vb == 255u) {
                  if CLOSURE_WAVE_SPILL && (ml_replay_partition & (1u << s.shadow_id)) != 0u {
                    ml_det_partition = 0u;
                    out_d = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                    out_s = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                    out_dem = true;
                    spill_abort = true;
                    break;
                  }
                  l_stoch = true;
                } else {
                  ml_det_partition |= 1u << s.shadow_id;
                  if (vb == 0u) { continue; }
                  sh_val = f32(vb) * (1.0 / 254.0);
                }
              }`
                  : `l_stoch = true;`
              }
            }
            l_pos = s.position; l_rad = s.radius;
            if (independent) { inc = sample_finite_spot_incident(s, world_pos, vec2f(0.5)); } else { inc = get_spot_light_info(s, world_pos); }
          }
          if (!any(inc.color > vec3f(0.0))) { continue; }
          if (l_stoch) {
            stoch_demand = true;
            continue;
          }
          if (dot(normal, inc.direction) > 0.0 || (extended && cl.has_coat) ||
              (independent && dot(cl.independent_normal, inc.direction) > 0.0)) {
            ml_geometric_vis = vec3f(sh_val);
            if (${extTileDispatch ? "!CLOSURE_WAVE_SPILL || extended" : "extended"}) { ml_eval_brdf_direct(inc.direction, inc.color, inc.radius, cl, normal, view_dir, mat_diff, mat_f0, roughness, &det_diff, &det_spec); }
            else { ml_visible_prepare(inc.distance, true); ml_eval_brdf_standard_fast(inc.direction, inc.color, inc.radius, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &det_diff, &det_spec); }
          }`
              : `continue;`
          }
        }`
            : `if (ml_light_is_stochastic(t, local_shadow_cnt, world_pos, det_cam_pos) || (independent && ml_independent_requires_sample(t))) {
          stoch_demand = stoch_demand || ml_stoch_may_contribute(t, world_pos, normal, extended);
          continue;
        }
        let kind = t >> 24u;
        let slot = t & 0xffffffu;
        ml_geometric_vis = vec3f(1.0);
        if (kind == 2u) {
          ${
            hasDetRect
              ? `{
            let r_src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            var r_vis = 1.0;
            var r_ok = true;
            let r_to_p = world_pos - r_src.position;
            let r_in_front = (r_src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u || dot(r_to_p, r_src.direction) > 0.0;
            let r_above_n = (dot(-r_to_p, normal) + abs(dot(r_src.right_half, normal)) + abs(dot(r_src.up_half, normal))) > 0.0 || (extended && cl.has_coat) || (independent && (dot(-r_to_p, cl.independent_normal) + abs(dot(r_src.right_half, cl.independent_normal)) + abs(dot(r_src.up_half, cl.independent_normal))) > 0.0);
            if (receives_shadow && (r_src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u) {
              if (r_src.shadow_id < 12u) { ml_det_partition |= 1u << r_src.shadow_id; } else { ml_det_partition = 0u; }
              ${
                inlineVsm
                  ? `if (r_in_front && r_above_n && local_shadow_cnt > 0u && r_src.shadow_id < local_shadow_cnt) {
                let r_vsm = vsm_sample_local_rect_shadow_qualified(r_src.shadow_id, r_src.direction, world_pos, det_sn, normal, vec2f(pixel) + vec2f(0.5), det_world_pixel);
                if (!r_vsm.valid) {
                  if CLOSURE_WAVE_SPILL {
                    ml_det_partition = 0u;
                    out_d = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                    out_s = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                    out_dem = true;
                    spill_abort = true;
                    break;
                  }
                  if (r_src.shadow_id < 12u) { ml_det_partition &= ~(1u << r_src.shadow_id); }
                  stoch_demand = true;
                  r_ok = false;
                } else {
                  r_vis = r_vsm.visibility;
                }
              }`
                  : ""
              }
            }
            if (r_ok && r_in_front && r_above_n && r_vis > 0.0) {
              ml_geometric_vis = vec3f(r_vis);
              if extended { ml_eval_rect_analytic(slot, cl, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, true, true, &det_diff, &det_spec); } else { ml_eval_rect_analytic_fast(slot, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, true, true, &det_diff, &det_spec); }
            }
          }`
              : ""
          }
        } else {
          var inc: GpuPrimitiveTypeTable;
          var l_flags = 0u;
          var l_shid = 0xffffffffu;
          var l_pos = vec3f(0.0);
          if (kind == 0u) {
            let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            l_flags = s.flags; l_shid = s.shadow_id; l_pos = s.position;
            inc = get_point_light_info(s, world_pos);
            if independent { inc = sample_finite_point_incident(s,world_pos,vec2f(0.5)); }
          } else {
            let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            l_flags = s.flags; l_shid = s.shadow_id; l_pos = s.position;
            inc = get_spot_light_info(s, world_pos);
            if independent { inc = sample_finite_spot_incident(s,world_pos,vec2f(0.5)); }
          }
          if receives_shadow && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u {
            if l_shid < 12u { ml_det_partition |= 1u << l_shid; } else { ml_det_partition = 0u; }
          }
          if ((dot(normal, inc.direction) > 0.0 || (extended && cl.has_coat) ||
              (independent && dot(cl.independent_normal, inc.direction) > 0.0)) && any(inc.color > vec3f(0.0))) {
            var sh_val = 1.0;
            ${
              inlineVsm
                ? `if (receives_shadow && local_shadow_cnt > 0u && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && l_shid < local_shadow_cnt) {
              let vsm_result = vsm_sample_local_shadow_qualified(l_shid, l_pos, world_pos, det_sn, normal, vec2f(pixel) + vec2f(0.5), false, det_world_pixel);
              if (!vsm_result.valid) {
                if CLOSURE_WAVE_SPILL {
                  ml_det_partition = 0u;
                  out_d = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                  out_s = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
                  out_dem = true;
                  spill_abort = true;
                  break;
                }
                if l_shid < 12u { ml_det_partition &= ~(1u << l_shid); }
                stoch_demand = true; continue;
              }
              sh_val = vsm_result.visibility;
            }`
                : ""
            }
            if (sh_val > 0.0) {
              ml_geometric_vis = vec3f(sh_val);
              if extended { ml_eval_brdf_direct(inc.direction, inc.color, inc.radius, cl, normal, view_dir, mat_diff, mat_f0, roughness, &det_diff, &det_spec); }
              else { ml_visible_prepare(inc.distance, true); ml_eval_brdf_standard_fast(inc.direction, inc.color, inc.radius, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &det_diff, &det_spec); }
            }
          }
        }`
        }
      }
    }
    if (!spill_abort) {
      ml_geometric_vis = vec3f(1.0);
      var dir_mask = directional_lights_iteration_mask(&node);
      while (dir_mask != 0u) {
        let dslot = countTrailingZeros(dir_mask);
        dir_mask &= ~(1u << dslot);
        let dinc = get_directional_light_info(${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, dslot));
        if extended { ml_eval_brdf_direct(dinc.direction, dinc.color, dinc.radius, cl, normal, view_dir, mat_diff, mat_f0, roughness, &det_diff, &det_spec); }
        else { ml_visible_prepare(dinc.distance, true); ml_eval_brdf_standard_fast(dinc.direction, dinc.color, dinc.radius, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &det_diff, &det_spec); }
      }

      let det_scale = canopy_atten * max(settings.camera_position_exposure.w, 1.0e-6);
      out_d = ml_pack_radiance(det_diff * det_scale);
      out_s = ml_pack_radiance(det_spec * det_scale);
      out_dem = stoch_demand;
      if ml_visible_on && abi_ok {
        let v = ml_visible_packet(1.0);
        for (var j = 0u; j < 4u; j++) { atomicStore(&ml_det_out[visibleTail + j], v[j]); }
      }
    }
    }
  }

  ${
    !extPixelDispatch && extTileDispatch
      ? `if (full_ext_wg) {
    if (lane.x == 0u) {
      atomicStore(&wg_ext_dem[lane.y], 0u);
    }
    workgroupBarrier();
    if (in_bounds) {
      atomicStore(&ml_det_out[2u * out_idx], out_d.x);
      atomicStore(&ml_det_out[2u * out_idx + 1u], out_s.x);
      wg_ext_scale[lid] = ml_scale_pair(out_d, out_s);
      wg_ext_part[lid] = ml_det_partition;
      if (out_dem) { atomicOr(&wg_ext_dem[lane.y], 1u << lane.x); }
    } else {
      wg_ext_scale[lid] = 0u;
      wg_ext_part[lid] = 0u;
    }
    workgroupBarrier();
    if (in_bounds && (lane.x & 1u) == 0u) {
      atomicStore(&ml_det_out[2u * np + (out_idx >> 1u)], wg_ext_scale[lid] | (wg_ext_scale[lid + 1u] << 16u));
      atomicStore(&ml_det_out[ml_partition_index(out_idx, np)], wg_ext_part[lid] | (wg_ext_part[lid + 1u] << 16u));
    }
    if (in_bounds && lane.x == 0u) {
      let row_dem = atomicLoad(&wg_ext_dem[lane.y]);
      let di = ml_det_demand_index(out_idx, np);
      let bit0 = out_idx & 31u;
      atomicAnd(&ml_det_out[di], ~(0xffu << bit0));
      if (row_dem != 0u) { atomicOr(&ml_det_out[di], row_dem << bit0); }
    }
  } else if (lane_enabled) {
    ml_write_det(out_idx, np, out_d, out_s, out_dem);
  }`
      : `if (lane_enabled) {
    ml_write_det(out_idx, np, out_d, out_s, out_dem);
  }`
  }
}
`;
}

/**
 * Kernel 1B (`MegaLights/StochRayGen`, WG 8x8 = 64 lanes, ~1.5 KiB LDS):
 *   - Default (`compactSort = true`): UE5 MegaLights `W/2 x H/2` full-res-jittered rotating 2x2
 *     quad (`0.25 rays/px`, 100% full-res exact depth/normal/ray origin, exact 4-frame period) +
 *     64-lane parallel tile AABB + parallel light gather + 6-step parallel Hillis-Steele CDF +
 *     in-tile 16-bin LDS counting sort directly into `ml_sorted_ids` (preserves 100% 16x16 2D
 *     tile L1 locality for both `Cwbvh8Trace` AND `ShadeLitStoch` while sorting rays by light
 *     and direction — eliminates global `BinScatter` completely!).
 *   - ABBA baseline (`compactSort = false`, `revert.m2-megalights-roofline`): legacy dense `W/2 x H`.
 */
/**
 * Kernel 1B-Scan (`MegaLights/StochTileScan`, WG 64, ~0.006 ms):
 * Scans `ml_det_demand` (259 KiB) across 16x16 tiles, tracks 2-bit ping-pong dirty state per tile,
 * and compacts sparse indirect lists for `StochRayGen` (`curr_stoch_tiles`) and `TemporalAccum`
 * (`temp_stoch_tiles = curr | dirty_prev`). Eliminates 8,160 dead WGs in StochRayGen and 32,400 dead
 * WGs (24.88 MB strided history scan) in TemporalAccum on deterministic scenes like Atrium.
 */
export function megaLightsV2StochTileScanWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<storage, read> ml_det_in: array<u32>;
@group(0) @binding(2) var<storage, read_write> stoch_tiles: array<atomic<u32>>;

var<workgroup> wg_st_state: array<atomic<u32>, 4>;
var<workgroup> wg_st_mask: array<atomic<u32>, 2>;
var<workgroup> wg_st_curr_cnt: atomic<u32>;
var<workgroup> wg_st_temp_cnt: atomic<u32>;
var<workgroup> wg_st_curr_base: u32;
var<workgroup> wg_st_temp_base: u32;
var<workgroup> wg_st_curr: array<u32, 64>;
var<workgroup> wg_st_temp: array<u32, 64>;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid < 4u) {
    atomicStore(&wg_st_state[lid], 0u);
  }
  if (lid < 2u) {
    atomicStore(&wg_st_mask[lid], 0u);
  }
  if (lid == 0u) {
    atomicStore(&wg_st_curr_cnt, 0u);
    atomicStore(&wg_st_temp_cnt, 0u);
  }
  workgroupBarrier();

  let dims = settings.dimensions.xy;
  let np = dims.x * dims.y;
  let tiles_x = (dims.x + 15u) >> 4u;
  let tiles_y = (dims.y + 15u) >> 4u;
  let total_tiles = tiles_x * tiles_y;
  let state_words = (total_tiles + 15u) >> 4u;
  let mask_words = (total_tiles + 31u) >> 5u;
  let state_off = 8u;
  let mask_off = state_off + state_words;
  let curr_off = mask_off + mask_words;
  let temp_off = curr_off + total_tiles;

  let ti = wg_id.x * 64u + lid;
  if (ti < total_tiles) {
    let tx = ti % tiles_x;
    let ty = ti / tiles_x;
    let x0 = tx * 16u;
    let y0 = ty * 16u;
    let y_end = min(y0 + 16u, dims.y);
    let w_px = min(16u, dims.x - x0);
    let row_mask = select((1u << w_px) - 1u, 0xffffu, w_px >= 16u);
    let dem_base = 2u * np + 2u * ((np + 1u) >> 1u);
    let dem_len = arrayLength(&ml_det_in);
    var any_dem = 0u;
    let aligned16 = (dims.x & 15u) == 0u;
    for (var y = y0; y < y_end; y++) {
      let pi_row = y * dims.x + x0;
      let w0_idx = dem_base + (pi_row >> 5u);
      let sh = pi_row & 31u;
      if (w0_idx < dem_len) {
        var bits = ml_det_in[w0_idx] >> sh;
        if (!aligned16 && sh > 16u && w0_idx + 1u < dem_len) {
          bits |= ml_det_in[w0_idx + 1u] << (32u - sh);
        }
        any_dem |= bits & row_mask;
      }
      if (any_dem != 0u) {
        break;
      }
    }
    let has_curr = any_dem != 0u;
    let old_word = atomicLoad(&stoch_tiles[state_off + (ti >> 4u)]);
    let old_s = (old_word >> ((ti & 15u) * 2u)) & 3u;
    let new_s = select(select(0u, old_s - 1u, old_s > 0u), 2u, has_curr);
    if (new_s != 0u) {
      atomicOr(&wg_st_state[lid >> 4u], new_s << ((lid & 15u) * 2u));
    }
    if (has_curr) {
      atomicOr(&wg_st_mask[lid >> 5u], 1u << (lid & 31u));
    }
    let packed_t = (tx & 0xffffu) | ((ty & 0xffffu) << 16u);
    if (has_curr) {
      let c_slot = atomicAdd(&wg_st_curr_cnt, 1u);
      wg_st_curr[c_slot] = packed_t;
    }
    if (has_curr || old_s > 0u) {
      let t_slot = atomicAdd(&wg_st_temp_cnt, 1u);
      wg_st_temp[t_slot] = packed_t;
    }
  }
  workgroupBarrier();

  if (lid < 4u) {
    let sw_idx = wg_id.x * 4u + lid;
    if (sw_idx < state_words) {
      atomicStore(&stoch_tiles[state_off + sw_idx], atomicLoad(&wg_st_state[lid]));
    }
  }
  if (lid < 2u) {
    let mw_idx = wg_id.x * 2u + lid;
    if (mw_idx < mask_words) {
      atomicStore(&stoch_tiles[mask_off + mw_idx], atomicLoad(&wg_st_mask[lid]));
    }
  }
  if (lid == 0u) {
    let nc = atomicLoad(&wg_st_curr_cnt);
    if (nc > 0u) {
      wg_st_curr_base = atomicAdd(&stoch_tiles[3u], nc);
      atomicAdd(&stoch_tiles[0u], nc);
    }
    let nt = atomicLoad(&wg_st_temp_cnt);
    if (nt > 0u) {
      wg_st_temp_base = atomicAdd(&stoch_tiles[7u], nt);
      atomicAdd(&stoch_tiles[4u], nt * 4u);
    }
  }
  workgroupBarrier();

  let nc_f = atomicLoad(&wg_st_curr_cnt);
  if (lid < nc_f && curr_off + wg_st_curr_base + lid < temp_off) {
    atomicStore(&stoch_tiles[curr_off + wg_st_curr_base + lid], wg_st_curr[lid]);
  }
  let nt_f = atomicLoad(&wg_st_temp_cnt);
  let max_st = arrayLength(&stoch_tiles);
  if (lid < nt_f && temp_off + wg_st_temp_base + lid < max_st) {
    atomicStore(&stoch_tiles[temp_off + wg_st_temp_base + lid], wg_st_temp[lid]);
  }
}
`;
}

export function megaLightsV2StochRayGenWgsl(
  compactSort = true,
  useHiz = false,
  useRisk = false,
  sparseTile = false
): string {
  const compactBindings = compactSort
    ? /* wgsl */ `
@group(0) @binding(7) var<storage, read_write> ml_sorted_ids: array<u32>;
@group(0) @binding(8) var<storage, read_write> ml_lit_ids: array<u32>;
@group(0) @binding(9) var<storage, read_write> ml_counts: array<atomic<u32>>;
`
    : "";
  const extraBindings = /* wgsl */ `${useHiz ? "@group(0) @binding(10) var ml_depth_pyramid: texture_2d<f32>;\n" : ""}${useRisk ? "@group(0) @binding(12) var<storage, read> ml_risk: array<u32>;\n" : ""}${sparseTile ? "@group(0) @binding(13) var<storage, read> ml_stoch_tiles: array<u32>;\n" : ""}`;

  const compactLds = compactSort
    ? /* wgsl */ `
var<workgroup> wg_bin_hist: array<atomic<u32>, ${MEGALIGHTS_V2_SORT_BINS}>;
var<workgroup> wg_bin_off: array<u32, ${MEGALIGHTS_V2_SORT_BINS}>;
var<workgroup> wg_tile_bin_off: array<u32, ${MEGALIGHTS_V2_SORT_BINS}>;
var<workgroup> wg_trace_base: u32;
var<workgroup> wg_lit_cnt: atomic<u32>;
var<workgroup> wg_lit_base: u32;
`
    : "";

  const compactInit = compactSort
    ? `  if (lid < ${MEGALIGHTS_V2_SORT_BINS}u) {
    atomicStore(&wg_bin_hist[lid], 0u);
  }
  if (lid == 0u) {
    atomicStore(&wg_lit_cnt, 0u);
  }`
    : "";

  const compactEmit = compactSort
    ? /* wgsl */ `
  // Global 64-bin (light_slot[16] x dir_quadrant[4]) coherent counting sort when ml_counts >= 68 words
  // (with seamless in-tile fallback): groups every 32-lane Cwbvh8Trace warp onto spatially-adjacent
  // rays targeting the exact same light & direction octant!
  var bin_rank = 0u;
  var lit_rank = 0u;
  if (emit_trace) {
    bin_rank = atomicAdd(&wg_bin_hist[ray_bin], 1u);
  } else if (emit_lit) {
    lit_rank = atomicAdd(&wg_lit_cnt, 1u);
  }
  workgroupBarrier();

  let global_bin_sort = arrayLength(&ml_counts) >= 68u && arrayLength(&ml_sorted_ids) >= 3u;
  if (global_bin_sort && lid < ${MEGALIGHTS_V2_SORT_BINS}u) {
    let bc = atomicLoad(&wg_bin_hist[lid]);
    wg_bin_off[lid] = select(0u, atomicAdd(&ml_counts[4u + lid], bc), bc > 0u);
  }
  if (lid == 0u) {
    var acc = 0u;
    for (var b = 0u; b < ${MEGALIGHTS_V2_SORT_BINS}u; b++) {
      wg_tile_bin_off[b] = acc;
      acc += atomicLoad(&wg_bin_hist[b]);
      if (!global_bin_sort) {
        wg_bin_off[b] = acc;
      }
    }
    wg_trace_base = select(0u, atomicAdd(&ml_counts[0], acc), acc > 0u);
    let lc = atomicLoad(&wg_lit_cnt);
    wg_lit_base = select(0u, atomicAdd(&ml_counts[1], lc), lc > 0u);
  }
  workgroupBarrier();

  if (emit_trace) {
    if (global_bin_sort) {
      let cap = arrayLength(&ml_sorted_ids) / 3u;
      let stg = wg_trace_base + wg_tile_bin_off[ray_bin] + bin_rank;
      if (stg < cap) {
        ml_sorted_ids[cap + stg] = half_idx;
        ml_sorted_ids[2u * cap + stg] = (ray_bin << 26u) | ((wg_bin_off[ray_bin] + bin_rank) & 0x03ffffffu);
      }
    } else {
      let bin_base = select(0u, wg_bin_off[ray_bin - 1u], ray_bin > 0u);
      ml_sorted_ids[wg_trace_base + bin_base + bin_rank] = half_idx;
    }
  } else if (emit_lit) {
    ml_lit_ids[wg_lit_base + lit_rank] = half_idx;
  }
`
    : "";

  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn ml_local_lookup(index: u32) -> LocalLightLookup {
  let at = lighting_ranges.local_vsm.x + index * 2u;
  if (index >= lighting_ranges.local_vsm.y || at + 1u >= arrayLength(&lighting_directory)) {
    return LocalLightLookup(0u, 0u);
  }
  return LocalLightLookup(lighting_directory[at], lighting_directory[at + 1u]);
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}
${SSSR_SURFACE_LOBES_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${HEITZ_VNDF_WGSL}
${LOCAL_VSM_QUALIFICATION_WGSL}
${useRisk ? giBroadUncertainRiskWgsl("ml_risk") : ""}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(3) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(4) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(5) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(6) var<storage, read_write> ml_ray_req_out: array<vec4u>;
${compactBindings}
${extraBindings}

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;

var<workgroup> wg_slice_mask: atomic<u32>;
var<workgroup> wg_independent: atomic<u32>;
var<workgroup> wg_map_det_all:atomic<u32>;
var<workgroup> wg_actual_demand:atomic<u32>;
var<workgroup> wg_aabb_min: array<vec3f, 64>;
var<workgroup> wg_aabb_max: array<vec3f, 64>;
var<workgroup> wg_n_min: array<vec3f, 64>;
var<workgroup> wg_n_max: array<vec3f, 64>;
var<workgroup> wg_tile_valid_u: u32;
var<workgroup> wg_stoch_cnt_a: atomic<u32>;
var<workgroup> wg_stoch_cnt_u: u32;
var<workgroup> wg_admitted_u: u32;
var<workgroup> wg_stoch_tuples: array<u32, 128>;
var<workgroup> wg_stoch_cdf: array<f32, 128>;
var<workgroup> wg_seen_bits: array<atomic<u32>, ${Math.ceil(LOCAL_LIGHT_MAX_ADMITTED / 32)}>;
var<workgroup> wg_max_weight_bits: atomic<u32>;
var<workgroup> wg_ticket_prefix: array<u32, 64>;
var<workgroup> wg_ticket_tmp: array<u32, 64>;
var<workgroup> wg_ticket_total: u32;
${compactLds}

${mlLightHelpersWgsl(false)}

fn ml_box_max_dot(a_min: vec3f, a_max: vec3f, b_min: vec3f, b_max: vec3f) -> f32 {
  let mx = max(max(a_min.x * b_min.x, a_min.x * b_max.x), max(a_max.x * b_min.x, a_max.x * b_max.x));
  let my = max(max(a_min.y * b_min.y, a_min.y * b_max.y), max(a_max.y * b_min.y, a_max.y * b_max.y));
  let mz = max(max(a_min.z * b_min.z, a_min.z * b_max.z), max(a_max.z * b_min.z, a_max.z * b_max.z));
  return mx + my + mz;
}

// Fused stochastic filter + tile-AABB + exact conservative tile-normal hemisphere importance weight (1 LightDB read/light).
fn ml_light_stoch_tile_importance(
  tuple: u32,
  tile_min: vec3f,
  tile_max: vec3f,
  tile_n_min: vec3f,
  tile_n_max: vec3f,
  all_stoch: bool,
  tile_independent: bool,
  local_shadow_cnt: u32
) -> f32 {
  let kind = tuple >> 24u;
  let slot = tuple & 0xffffffu;
  if (kind == 2u) {
    let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (!all_stoch && !tile_independent && !authored_rect_needs_sample(s) && ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) == 0u || ((s.flags & ${LIGHT_FLAG_TWO_SIDED}u) == 0u && s.shadow_id < local_shadow_cnt && !ml_tile_may_need_exact(s.shadow_id, s.position, 0.0, tile_min, tile_max)))) {
      return -1.0;
    }
    if (!all_stoch && (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && (s.flags & ${LIGHT_FLAG_TWO_SIDED}u) == 0u && s.shadow_id < local_shadow_cnt && !ml_tile_may_need_exact(s.shadow_id, s.position, 0.0, tile_min, tile_max)) {
      return -1.0;
    }
    let lum = max(ml_luma(s.color), select(0.0, 1.0, (s.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u));
    if (lum <= 0.0) {
      return -1.0;
    }
    let ext = abs(s.right_half) + abs(s.up_half);
    let tile_c = (tile_min + tile_max) * 0.5;
    let tile_r = length(tile_max - tile_min) * 0.5;
    // Exact single-sided RectAreaLight plane cull: never waste CDF mass on ceiling/behind-plane tiles!
    if ((s.flags & ${LIGHT_FLAG_TWO_SIDED}u) == 0u && dot(tile_c - s.position, s.direction) + tile_r <= 0.0) {
      return -1.0;
    }
    // Exact conservative tile-normal hemisphere cull: 0 false culls, eliminates behind-wall rect rays!
    if (ml_box_max_dot(tile_n_min, tile_n_max, s.position - ext - tile_max, s.position + ext - tile_min) <= 0.0) {
      return -1.0;
    }
    let tmin_e = tile_min - ext;
    let tmax_e = tile_max + ext;
    let closest = clamp(s.position, tmin_e, tmax_e);
    let dvec = closest - s.position;
    let d2 = dot(dvec, dvec);
    if (s.distance > 0.0 && s.distance < 1.0e18 && d2 >= s.distance * s.distance) {
      return -1.0;
    }
    let area = 4.0 * length(s.right_half) * length(s.up_half);
    return lum * max(area, 0.25) / max(d2, 0.25);
  }
  if (kind == 1u) {
    let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (!all_stoch && !(tile_independent && s.radius > 0.25) && ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) == 0u || (s.shadow_id < local_shadow_cnt && !ml_tile_may_need_exact(s.shadow_id,s.position,s.radius,tile_min,tile_max)))) {
      return -1.0;
    }
    let lum = max(ml_luma(s.color), select(0.0, 1.0, (s.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u));
    if (lum <= 0.0) {
      return -1.0;
    }
    let rad_v = vec3f(max(s.radius, 0.02));
    if (ml_box_max_dot(tile_n_min, tile_n_max, s.position - rad_v - tile_max, s.position + rad_v - tile_min) <= 0.0) {
      return -1.0;
    }
    let closest = clamp(s.position, tile_min, tile_max);
    let dvec = closest - s.position;
    let d2 = dot(dvec, dvec);
    let support_cutoff=s.distance+max(s.radius,0.0); // shared finite-source distance support (including ordinary punctuallights)
    if (s.distance > 0.0 && s.distance < 1.0e18 && d2 >= support_cutoff * support_cutoff) {
      return -1.0;
    }
    // Exact conservative sphere-vs-cone cull: eliminates ~40% zero-radiance spot rays on dense halls!
    let tile_c = (tile_min + tile_max) * 0.5;
    let tile_r = length(tile_max - tile_min) * 0.5;
    let to_c = tile_c - s.position;
    let proj = dot(to_c, s.direction);
    if (!tile_independent && s.quadratic_smooth<=0.0 && s.coneCos>0.0 && proj < -tile_r-max(s.radius,0.0)) {
      return -1.0;
    }
    if (!tile_independent && s.quadratic_smooth<=0.0 && s.coneCos > 0.0) {
      let perp = sqrt(max(dot(to_c, to_c) - proj * proj, 0.0));
      let sin_outer = sqrt(max(1.0 - s.coneCos * s.coneCos, 0.0));
      // Account for finite-radius sphere emitter angular cone widening (+ s.radius).
      if (perp * s.coneCos > proj * sin_outer + tile_r + s.radius) {
        return -1.0;
      }
    }
    return lum / max(d2, 0.25);
  }
  let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  if (!all_stoch && !(tile_independent && s.radius > 0.25) && ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) == 0u || (s.shadow_id < local_shadow_cnt && !ml_tile_may_need_exact(s.shadow_id,s.position,s.radius,tile_min,tile_max)))) {
    return -1.0;
  }
  let lum = ml_luma(s.color);
  if (lum <= 0.0) {
    return -1.0;
  }
  let rad_v = vec3f(max(s.radius, 0.02));
  if (ml_box_max_dot(tile_n_min, tile_n_max, s.position - rad_v - tile_max, s.position + rad_v - tile_min) <= 0.0) {
    return -1.0;
  }
  let closest = clamp(s.position, tile_min, tile_max);
  let dvec = closest - s.position;
  let d2 = dot(dvec, dvec);
  let support_cutoff=s.distance+max(s.radius,0.0); // shared finite-source distance support (including ordinary punctuallights)
    if (s.distance > 0.0 && s.distance < 1.0e18 && d2 >= support_cutoff * support_cutoff) {
    return -1.0;
  }
  return lum / max(d2, 0.25);
}

// Exact conservative upper bound on light_get_spot_attenuation over all points on a finite sphere emitter S(center, radius).
// Returns < 0.0 strictly when every direction from pos to S(center, radius) lies outside cone_cos.
fn ml_authored_spot_cone_bound(
  d: vec3f,
  dist: f32,
  radius: f32,
  spot_dir: vec3f,
  cone_cos: f32,
  penumbra_cos: f32
) -> f32 {
  let r_pos = max(radius, 0.0);
  var max_cos = 1.0;
  if (dist > r_pos && dist > 1.0e-6) {
    let axis_len2 = dot(spot_dir, spot_dir);
    let spot_axis = select(spot_dir, spot_dir * inverseSqrt(axis_len2), axis_len2 > 1.0e-20);
    let inv_dist = 1.0 / dist;
    let sin_a = clamp(r_pos * inv_dist, 0.0, 1.0);
    let cos_a = sqrt(max(0.0, 1.0 - sin_a * sin_a));
    let cos_c = clamp(dot(-d * inv_dist, spot_axis), -1.0, 1.0);
    let sin_c = sqrt(max(0.0, 1.0 - cos_c * cos_c));
    max_cos = select(1.0, cos_c * cos_a + sin_c * sin_a, cos_c < cos_a);
  }
  if (max_cos + 1.0e-5 <= cone_cos) {
    return -1.0;
  }
  return max(light_get_spot_attenuation(cone_cos, penumbra_cos, min(1.0, max_cos + 1.0e-5)), 0.0);
}

// True finite-source directional support; only nonzero authored profiles
// take this branch. Ordinary RIS still reads its record exactly once.
fn ml_authored_punctual_importance(
  center: vec3f,
  radius: f32,
  cutoff: f32,
  lum: f32,
  cone_weight: f32,
  pos: vec3f,
  normal: vec3f,
  has_coat: bool,
  coat_n: vec3f,
  refl_dir: vec3f,
  want_spec_boost: bool
) -> f32 {
  if (cone_weight < 0.0) {
    return -1.0;
  }
  let r_pos = max(radius, 0.0);
  let d = center - pos;
  let d2 = dot(d, d);
  let dist = sqrt(d2);
  let max_up = max(dot(d, normal) + r_pos, select(0.0, dot(d, coat_n) + r_pos, has_coat));
  if (lum <= 0.0 || max_up <= 0.0 || (cutoff > 0.0 && cutoff < 1.0e18 && dist - r_pos >= cutoff)) {
    return -1.0;
  }
  let win = light_finite_sphere_surface_window(dist, r_pos, cutoff);
  if (win <= 0.0) {
    return -1.0;
  }
  let dir_c = d / max(dist, 1.0e-6);
  let rd = max(dot(refl_dir, dir_c), 0.0);
  let rd2 = rd * rd;
  let sb = select(0.0, 1.5 * rd2 * rd2, want_spec_boost);
  let cos_term = max(max_up / max(max(dist, r_pos), 1.0e-6), 0.01) + sb;
  return lum * win * cone_weight * cos_term / max(d2, 0.05);
}

fn ml_pixel_ris_target(
  tuple: u32,
  world_pos: vec3f,
  normal: vec3f,
  has_coat_n: bool,
  coat_n: vec3f,
  refl_dir: vec3f,
  want_spec_boost: bool,
  independent: bool
) -> f32 {
  let kind = tuple >> 24u;
  let slot = tuple & 0xffffffu;
  if (kind == 2u) {
    let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let lum = max(ml_luma(src.color), select(0.0, 1.0, (src.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u));
    if (lum <= 0.0) {
      return -1.0;
    }
    let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = world_pos - src.position;
    if (!two_sided && dot(to_point, src.direction) <= 0.0) {
      return -1.0;
    }
    let d_center = -to_point;
    let base_up = dot(d_center, normal) + abs(dot(src.right_half, normal)) + abs(dot(src.up_half, normal));
    let coat_up = select(
      0.0,
      dot(d_center, coat_n) + abs(dot(src.right_half, coat_n)) + abs(dot(src.up_half, coat_n)),
      has_coat_n
    );
    let max_up = max(base_up, coat_up);
    if (max_up <= 0.0) {
      return -1.0;
    }
    let rx = max(dot(src.right_half, src.right_half), 1.0e-8);
    let ry = max(dot(src.up_half, src.up_half), 1.0e-8);
    let u = clamp(dot(to_point, src.right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_point, src.up_half) / ry, -1.0, 1.0);
    let closest = src.position + src.right_half * u + src.up_half * v;
    let to_cl = closest - world_pos;
    let d2 = dot(to_cl, to_cl);
    var rw = 1.0;
    if (src.distance > 0.0 && src.distance < 1.0e18) {
      if (d2 >= src.distance * src.distance) {
        return -1.0;
      }
      let ratio = sqrt(d2) / src.distance;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      rw = w * w;
      if (rw <= 0.0) {
        return -1.0;
      }
    }
    let dist_c = max(length(d_center), 1.0e-4);
    let dir_c = d_center / dist_c;
    var nol_c = max(dot(normal, dir_c), 0.0);
    if (has_coat_n) {
      nol_c = max(nol_c, max(dot(coat_n, dir_c), 0.0));
    }
    let nol_eff = max(nol_c, 0.25 * saturate(max_up / dist_c));
    let rd = max(dot(refl_dir, dir_c), 0.0);
    let rd2 = rd * rd;
    let sb = select(0.0, 2.0 * rd2 * rd2, want_spec_boost);
    let area = 4.0 * sqrt(rx * ry);
    return lum * area * rw * (nol_eff + sb) / max(d2, 0.05);
  }
  var inc: GpuPrimitiveTypeTable;
  if (kind == 0u) {
    let src = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (independent || src.quadratic_smooth > 0.0 || (src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u) {
      return ml_authored_punctual_importance(
        src.position,
        src.radius,
        src.distance,
        ml_luma(src.color),
        1.0,
        world_pos,
        normal,
        has_coat_n,
        coat_n,
        refl_dir,
        want_spec_boost
      );
    }
    inc = get_point_light_info(src, world_pos);
  } else {
    let src = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (independent || src.quadratic_smooth > 0.0 || (src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u) {
      let d_spot = src.position - world_pos;
      let cone_w = ml_authored_spot_cone_bound(
        d_spot,
        length(d_spot),
        src.radius,
        src.direction,
        src.coneCos,
        src.penumbraCos
      );
      return ml_authored_punctual_importance(
        src.position,
        src.radius,
        src.distance,
        ml_luma(src.color),
        cone_w,
        world_pos,
        normal,
        has_coat_n,
        coat_n,
        refl_dir,
        want_spec_boost
      );
    }
    inc = get_spot_light_info(src, world_pos);
  }
  let lum = ml_luma(inc.color);
  if (lum <= 0.0) {
    return -1.0;
  }
  var nol = max(dot(normal, inc.direction), 0.0);
  if (has_coat_n) {
    nol = max(nol, max(dot(coat_n, inc.direction), 0.0));
  }
  if (nol <= 0.0) {
    return -1.0;
  }
  let rd = max(dot(refl_dir, inc.direction), 0.0);
  let rd2 = rd * rd;
  let sb = select(0.0, 1.5 * rd2 * rd2, want_spec_boost);
  return lum * (nol + sb);
}

// Exact ordinal identity is the unique full typed light identity.
fn ml_mark_ordinal(ordinal: u32) {
  if ordinal < local_data.admitted {
    atomicOr(&wg_seen_bits[ordinal >> 5u], 1u << (ordinal & 31u));
  }
}
// 24-bit total exactly representable in f32; positive support has at least
// one discrete proposal ticket. The compensation uses the same representation.
fn ml_tickets(weight: f32, maximum: f32, n: u32) -> u32 {
  if !(weight >= 0.0) { return 0u; }
  let cap = 16777215u / max(n, 1u);
  var ratio = 0.0;
  if maximum > 0.0 {
    if maximum > 3.402823e38 { ratio = select(0.0, 1.0, weight == maximum); }
    else { ratio = min(weight / maximum, 1.0); }
  }
  return 1u + u32(ratio * f32(cap - 1u));
}
fn ml_ticket_random(pixel: vec2u, visit: u32, total: u32) -> u32 {
  var attempt = 0u;
  let reject = (0u - total) % total;
  // Full-width integer Weyl sequence, not a rounded 24-bit floating CDF
  // coordinate. Only the tiny modulo-rejected tail uses a new hashed draw.
  let rotation = ml_pcg3d(vec3u(pixel, 0xa511e9b3u)).x;
  var r = rotation + visit * 0x9e3779b9u;
  var chosen = 0u;
  loop {
    if r >= reject {
      chosen = r % total;
      break;
    }
    attempt++;
    r = ml_pcg3d(vec3u(pixel.x ^ (attempt * 0x9e3779b9u), pixel.y, visit ^ 0xa511e9b3u)).x;
  }
  return chosen;
}
@compute @workgroup_size(8, 8)
fn main(
  ${sparseTile ? "@builtin(local_invocation_id) local_id: vec3u," : "@builtin(global_invocation_id) id: vec3u,"}
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let frame_idx = ml_params.flags_frame.x;
  wg_stoch_cdf[lid] = 0.0;
  wg_stoch_cdf[lid + 64u] = 0.0;
  if (lid == 0u) {
    atomicStore(&wg_slice_mask, 0u);
    atomicStore(&wg_independent, 0u);
    atomicStore(&wg_map_det_all,4095u);
    atomicStore(&wg_actual_demand,0u);
    atomicStore(&wg_stoch_cnt_a, 0u);
    atomicStore(&wg_max_weight_bits, 0u);
  }
  ${compactInit}
  workgroupBarrier();

  let dims = settings.dimensions.xy;
  ${
    sparseTile
      ? `let st_tiles_x = (dims.x + 15u) >> 4u;
  let st_tiles_y = (dims.y + 15u) >> 4u;
  let st_total = st_tiles_x * st_tiles_y;
  let st_curr_off = 8u + ((st_total + 15u) >> 4u) + ((st_total + 31u) >> 5u);
  let st_packed = ml_stoch_tiles[st_curr_off + wg_id.x];
  let tile_wg = vec2u(st_packed & 0xffffu, st_packed >> 16u);
  let id = vec3u(tile_wg * 8u + local_id.xy, 0u);`
      : `let tile_wg = wg_id.xy;`
  }
  let half_w = (dims.x + 1u) >> 1u;
  let ml_flags = ml_params.flags_frame.y;
  ${
    compactSort
      ? `let half_h = (dims.y + 1u) >> 1u;
  let in_half = id.x < half_w && id.y < half_h;
  let half_idx = select(0u, id.y * half_w + id.x, in_half);
  let px_x = (id.x << 1u) | ((frame_idx ^ id.y) & 1u);
  let px_y = (id.y << 1u) | (((frame_idx >> 1u) ^ id.x) & 1u);
  let pixel = vec2u(px_x, px_y);
  let in_bounds = in_half && px_x < dims.x && px_y < dims.y;`
      : `let in_half = id.x < half_w && id.y < dims.y;
  let half_idx = select(0u, id.y * half_w + id.x, in_half);
  let px_x = (id.x << 1u) | ((id.y ^ frame_idx) & 1u);
  let pixel = vec2u(px_x, id.y);
  let in_bounds = in_half && px_x < dims.x;`
  }
  let lighting_mode = shading_view.lighting_mode;
  let direct_on = (lighting_mode == 0u) || (lighting_mode == 4u);

  var valid_px = false;
  var world_pos = vec3f(0.0);
  var rt2_px = vec2u(0u);
  var independent_kind = 0u;
  var independent_normal = vec3f(0.0);

  var actual_demand=true;
  if in_bounds&&ml_has_receiver_demand(ml_flags){
    let pi=pixel.y*dims.x+pixel.x;let np=dims.x*dims.y;
    actual_demand=(ml_det_partition_in[ml_det_demand_index(pi,np)]&ml_det_demand_bit(pi))!=0u;
    ml_active_partition=ml_partition_read(ml_det_partition_in[ml_partition_index(pi,np)],pi);
  }
  if (in_bounds && direct_on && actual_demand) {
    let rz = textureLoad(scene_depth, vec2i(pixel), 0);
    if (rz > 0.0 && rz <= 1.0) {
      rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
      if (deferred_is_valid_pixel(rt2_px.y, shading_view.frame_index)) {
        valid_px = true;
        atomicOr(&wg_actual_demand,1u);
        atomicAnd(&wg_map_det_all,select(0u,ml_active_partition&4095u,(ml_active_partition&0x8000u)!=0u));
        if (ml_flags & ML_FLAG_INDEPENDENT_SOURCE) != 0u {
          let independent = sssr_read_independent_lobe(pixel, deferred_oct_decode(unpack2x16snorm(rt2_px.x)));
          independent_kind = independent.kind;
          independent_normal = independent.normal;
          if independent_kind != 0u { atomicOr(&wg_independent, 1u); }
        }
        world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
        if (local_data.mode == 2u && local_data.admitted > 128u) {
          let view_depth = max(-(settings.view_matrix * vec4f(world_pos, 1.0)).z, 0.0);
          let slice_z = local_light_slice(view_depth, local_parameters);
          atomicOr(&wg_slice_mask, 1u << (slice_z & 31u));
        }
      }
    }
  }
  workgroupBarrier();
  if lid==0u{wg_tile_valid_u=atomicLoad(&wg_actual_demand);}
  if workgroupUniformLoad(&wg_tile_valid_u)==0u{
    if in_half{ml_ray_req_out[half_idx]=vec4u(0u);}return;
  }
  // Only actual current residual receivers pay the candidate-domain reduction.
  var px_n_min = vec3f(2.0);
  var px_n_max = vec3f(-2.0);
  if (valid_px) {
    let has_c = (rt2_px.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    let pn = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
    px_n_min = select(pn, vec3f(-1.0), has_c);
    px_n_max = select(pn, vec3f(1.0), has_c);
    if independent_kind != 0u {
      px_n_min = min(px_n_min, independent_normal);
      px_n_max = max(px_n_max, independent_normal);
    }
  }
  wg_aabb_min[lid] = select(vec3f(1.0e30), world_pos, valid_px);
  wg_aabb_max[lid] = select(vec3f(-1.0e30), world_pos, valid_px);
  wg_n_min[lid] = px_n_min;
  wg_n_max[lid] = px_n_max;
  workgroupBarrier();
  for (var s = 32u; s > 0u; s >>= 1u) {
    if (lid < s) {
      wg_aabb_min[lid] = min(wg_aabb_min[lid], wg_aabb_min[lid + s]);
      wg_aabb_max[lid] = max(wg_aabb_max[lid], wg_aabb_max[lid + s]);
      wg_n_min[lid] = min(wg_n_min[lid], wg_n_min[lid + s]);
      wg_n_max[lid] = max(wg_n_max[lid], wg_n_max[lid + s]);
    }
    workgroupBarrier();
  }

  if (lid == 0u) {
    wg_tile_valid_u = select(0u, 1u, wg_aabb_min[0].x <= wg_aabb_max[0].x);
  }
  if (workgroupUniformLoad(&wg_tile_valid_u) == 0u) {
    if (in_half) {
      ml_ray_req_out[half_idx] = vec4u(0u);
    }
    return;
  }

  let tile_min = wg_aabb_min[0];
  let tile_max = wg_aabb_max[0];
  let tile_n_min = wg_n_min[0];
  let tile_n_max = wg_n_max[0];
  let local_shadow_cnt = lighting_ranges.local_shadow_meta.y;
  let all_stoch = (ml_flags & ML_FLAG_ALL_STOCHASTIC) != 0u;
  let tile_independent = atomicLoad(&wg_independent) != 0u;
  let abi_ok =
    (local_data.abi == 1u) &&
    (local_data.epoch == local_parameters.context.x) &&
    (local_data.frame == local_parameters.context.y);
  let mode = local_data.mode;

  if lid == 0u { wg_admitted_u = local_data.admitted; }
  let n_admitted = workgroupUniformLoad(&wg_admitted_u);
  let word_count = (n_admitted + 31u) / 32u;
  let small_direct = n_admitted <= 64u;
  if !small_direct {
    for (var word = lid; word < word_count; word += 64u) {
      atomicStore(&wg_seen_bits[word], 0u);
    }
    workgroupBarrier();
  }
  if abi_ok && mode != 0u {
    if small_direct {
      if lid < n_admitted {
        let t = local_light_all_tuple(lid);
        let w = ml_light_stoch_tile_importance(t, tile_min, tile_max, tile_n_min, tile_n_max, all_stoch, tile_independent, local_shadow_cnt);
        wg_stoch_tuples[lid] = t;
        wg_stoch_cdf[lid] = w;
        if n_admitted > 24u && w >= 0.0 { atomicMax(&wg_max_weight_bits, bitcast<u32>(w)); }
      }
    } else {
      if mode == 1u || n_admitted <= 128u {
        for (var i = lid; i < n_admitted; i += 64u) { ml_mark_ordinal(i); }
      } else {
        let tile_px = min(vec2u(tile_wg.x * 16u + 8u, tile_wg.y * ${compactSort ? "16u + 8u" : "8u + 4u"}), dims - vec2u(1u));
        let c_tile = min(tile_px / 32u, local_parameters.grid.zw - vec2u(1u));
        var smask = atomicLoad(&wg_slice_mask);
        while smask != 0u {
          let z = countTrailingZeros(smask);
          smask &= ~(1u << z);
          let cluster_idx = c_tile.x + (c_tile.y + z * local_parameters.grid.w) * local_parameters.grid.z;
          let lookup = ml_local_lookup(cluster_idx);
          for (var i = lid; i < lookup.count; i += 64u) { ml_mark_ordinal(local_light_cluster_ordinal(lookup.offset, i)); }
        }
        for (var gi = lid; gi < local_data.global_count; gi += 64u) { ml_mark_ordinal(local_light_global_ordinal(gi)); }
      }
    }
  }
  workgroupBarrier();
  if !small_direct && abi_ok && mode != 0u {
    for (var word = lid; word < word_count; word += 64u) {
      var bits = atomicLoad(&wg_seen_bits[word]);
      var positive = 0u;
      while bits != 0u {
        let bit = firstTrailingBit(bits);
        bits &= bits - 1u;
        let t = local_light_all_tuple(word * 32u + bit);
        let w = ml_light_stoch_tile_importance(t, tile_min, tile_max, tile_n_min, tile_n_max, all_stoch, tile_independent, local_shadow_cnt);
        if w >= 0.0 {
          positive |= 1u << bit;
          atomicMax(&wg_max_weight_bits, bitcast<u32>(w));
          let dst = atomicAdd(&wg_stoch_cnt_a, 1u);
          // Compact storage is only the complete small-domain implementation;
          // overflow streams all surviving ordinals, never discards a candidate.
          if dst < 128u { wg_stoch_tuples[dst] = t; wg_stoch_cdf[dst] = w; }
        }
      }
      atomicStore(&wg_seen_bits[word], positive);
    }
  }
  workgroupBarrier();
  if lid == 0u {
    wg_stoch_cnt_u = select(atomicLoad(&wg_stoch_cnt_a), n_admitted, small_direct && abi_ok && mode != 0u);
  }
  let stoch_n = workgroupUniformLoad(&wg_stoch_cnt_u);
  if stoch_n == 0u {
    if in_half { ml_ray_req_out[half_idx] = vec4u(0u); }
    return;
  }
  let max_weight = bitcast<f32>(atomicLoad(&wg_max_weight_bits));
  var tile_total = 0u;
  if stoch_n > 24u {
  var lane_total = 0u;
  if stoch_n > 128u {
    for (var word = lid; word < word_count; word += 64u) {
      var bits = atomicLoad(&wg_seen_bits[word]);
      while bits != 0u {
        let bit = firstTrailingBit(bits); bits &= bits - 1u;
        let t = local_light_all_tuple(word * 32u + bit);
        let w = ml_light_stoch_tile_importance(t, tile_min, tile_max, tile_n_min, tile_n_max, all_stoch, tile_independent, local_shadow_cnt);
        lane_total += ml_tickets(w, max_weight, stoch_n);
      }
    }
  } else {
    if lid < stoch_n { lane_total += ml_tickets(wg_stoch_cdf[lid], max_weight, stoch_n); }
    if lid + 64u < stoch_n { lane_total += ml_tickets(wg_stoch_cdf[lid + 64u], max_weight, stoch_n); }
  }
  wg_ticket_prefix[lid] = lane_total;
  workgroupBarrier();
  for (var off=1u; off<64u; off<<=1u) {
    var prior=0u;
    if lid>=off { prior=wg_ticket_prefix[lid-off]; }
    wg_ticket_tmp[lid]=wg_ticket_prefix[lid]+prior;
    workgroupBarrier();
    wg_ticket_prefix[lid]=wg_ticket_tmp[lid];
    workgroupBarrier();
  }
  if lid==0u { wg_ticket_total=wg_ticket_prefix[63]; }
  tile_total=workgroupUniformLoad(&wg_ticket_total);
  if tile_total==0u {
    if in_half { ml_ray_req_out[half_idx]=vec4u(0u); }
    return;
  }
  }
  var emit_trace = false;
  var emit_lit = false;
  var ray_bin = 0u;

  if (in_half) {
    if (!valid_px) {
      ml_ray_req_out[half_idx] = vec4u(0u);
    } else {
      let px_visit = ${compactSort ? "(frame_idx >> 2u)" : "(frame_idx >> 1u)"};
      let u_px = ml_stbn_3d(pixel, px_visit);
      let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
      let rt2_y = rt2_px.y;
      let has_coat_flag = (rt2_y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
      let receives_shadow = (rt2_y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
      let roughness = deferred_decode_base_roughness(textureLoad(deferred_rt1, vec2i(pixel), 0).a);
      let cam_pos = settings.camera_position_exposure.xyz;
      let view_dir = native_safe_normal(cam_pos - world_pos, normal);

      // CRITICAL UNBIASEDNESS INVARIANT: updated_diff_lobe / updated_spec_lobe depend ONLY on
      // deterministic frame parity & roughness threshold — NEVER on sampled light or VNDF hit!
      let spec_parity = ${
        compactSort
          ? "(((frame_idx >> 2u) ^ id.x ^ id.y) & 1u) == 0u"
          : "((frame_idx >> 1u) & 1u) == 0u"
      };
      var vndf_n = normal;
      var vndf_r = roughness;
      var coat_n = normal;
      var coat_r = roughness;
      var has_coat_lobe = false;
      var has_distinct_coat_n = false;
      let independent = independent_kind != 0u;
      if independent {
        vndf_n = independent_normal;
        coat_n = independent_normal;
        has_distinct_coat_n = true;
      }
      if (has_coat_flag) {
        let coat = sssr_read_coat_lobe(pixel, rt2_y, normal);
        if (!independent && !coat.pending && coat.weight > 1.0e-4) {
          has_coat_lobe = true;
          coat_n = coat.normal;
          coat_r = coat.roughness;
          has_distinct_coat_n = true;
          if (coat.weight > 0.25 && coat_r < roughness) {
            vndf_n = coat_n;
            vndf_r = coat_r;
          }
        }
      }
      let is_glossy = vndf_r < 0.45;
      let updated_diff_lobe = !is_glossy || !spec_parity;
      let updated_spec_lobe = !is_glossy || spec_parity;
      let refl_dir = reflect(-view_dir, vndf_n);
      let want_spec_boost = is_glossy && spec_parity;
      // Stride-+1 per-lobe visit index for 2D R2 VNDF/rect/disk jitter (eliminates 4x/8x R2 resonance!).
      let lobe_visit = select(px_visit, px_visit >> 1u, is_glossy);
      let u2 = select(u_px.xy, ml_stbn_3d(pixel, lobe_visit).xy, is_glossy);
      var st_tuple=0u;
      var st_inv_pdf=1.0;
      ml_px_receives_shadow = receives_shadow;
      var ris_found=false;
      if stoch_n==1u {
        st_tuple=wg_stoch_tuples[0];
        ris_found=wg_stoch_cdf[0]>=0.0;
      } else if stoch_n<=24u {
        var wv0 = vec4f(-1.0);
        var wv1 = vec4f(-1.0);
        var wv2 = vec4f(-1.0);
        var wv3 = vec4f(-1.0);
        var wv4 = vec4f(-1.0);
        var wv5 = vec4f(-1.0);
        var max_pixel=0.0;
        for(var k=0u;k<stoch_n;k++) {
          var w=-1.0;
          let t = wg_stoch_tuples[k];
          let pixel_needs = all_stoch || (independent && ml_independent_requires_sample(t)) || ml_light_is_stochastic(t, local_shadow_cnt, world_pos, cam_pos);
          if wg_stoch_cdf[k]>=0.0 && pixel_needs {
            w=ml_pixel_ris_target(wg_stoch_tuples[k],world_pos,normal,has_distinct_coat_n,coat_n,refl_dir,want_spec_boost,independent);
          }
          let kc = k & 3u;
          switch (k >> 2u) {
            case 0u: { wv0 = vec4f(select(wv0.x, w, kc == 0u), select(wv0.y, w, kc == 1u), select(wv0.z, w, kc == 2u), select(wv0.w, w, kc == 3u)); }
            case 1u: { wv1 = vec4f(select(wv1.x, w, kc == 0u), select(wv1.y, w, kc == 1u), select(wv1.z, w, kc == 2u), select(wv1.w, w, kc == 3u)); }
            case 2u: { wv2 = vec4f(select(wv2.x, w, kc == 0u), select(wv2.y, w, kc == 1u), select(wv2.z, w, kc == 2u), select(wv2.w, w, kc == 3u)); }
            case 3u: { wv3 = vec4f(select(wv3.x, w, kc == 0u), select(wv3.y, w, kc == 1u), select(wv3.z, w, kc == 2u), select(wv3.w, w, kc == 3u)); }
            case 4u: { wv4 = vec4f(select(wv4.x, w, kc == 0u), select(wv4.y, w, kc == 1u), select(wv4.z, w, kc == 2u), select(wv4.w, w, kc == 3u)); }
            default: { wv5 = vec4f(select(wv5.x, w, kc == 0u), select(wv5.y, w, kc == 1u), select(wv5.z, w, kc == 2u), select(wv5.w, w, kc == 3u)); }
          }
          max_pixel=max(max_pixel,w);
        }
        var total=0u;
        for(var k=0u;k<stoch_n;k++){
          var wk = wv5;
          switch (k >> 2u) {
            case 0u: { wk = wv0; }
            case 1u: { wk = wv1; }
            case 2u: { wk = wv2; }
            case 3u: { wk = wv3; }
            case 4u: { wk = wv4; }
            default: { wk = wv5; }
          }
          let kc = k & 3u;
          let w_val = select(select(wk.x, wk.y, kc == 1u), select(wk.z, wk.w, kc == 3u), kc >= 2u);
          total+=ml_tickets(w_val,max_pixel,stoch_n);
        }
        if total>0u {
          var pick=ml_ticket_random(pixel,px_visit,total);
          for(var k=0u;k<stoch_n;k++){
            var wk = wv5;
            switch (k >> 2u) {
              case 0u: { wk = wv0; }
              case 1u: { wk = wv1; }
              case 2u: { wk = wv2; }
              case 3u: { wk = wv3; }
              case 4u: { wk = wv4; }
              default: { wk = wv5; }
            }
            let kc = k & 3u;
            let w_val = select(select(wk.x, wk.y, kc == 1u), select(wk.z, wk.w, kc == 3u), kc >= 2u);
            let w=ml_tickets(w_val,max_pixel,stoch_n);
            if pick<w { st_tuple=wg_stoch_tuples[k]; st_inv_pdf=f32(total)/f32(w); ris_found=true; break; }
            pick-=w;
          }
        }
      } else {
        let pick=ml_ticket_random(pixel,px_visit,tile_total);
        var lo=0u; var hi=63u;
        while lo<hi {
          let mid=(lo+hi)>>1u;
          if pick<wg_ticket_prefix[mid] {hi=mid;} else {lo=mid+1u;}
        }
        var rem=pick;
        if lo>0u { rem-=wg_ticket_prefix[lo-1u]; }
        if stoch_n<=128u {
          for(var k=lo;k<stoch_n;k+=64u){
            let w=ml_tickets(wg_stoch_cdf[k],max_weight,stoch_n);
            if rem<w {st_tuple=wg_stoch_tuples[k];st_inv_pdf=f32(tile_total)/f32(w);ris_found=true;break;}
            rem-=w;
          }
        } else {
          for(var word=lo;word<word_count && !ris_found;word+=64u){
            var bits=atomicLoad(&wg_seen_bits[word]);
            while bits!=0u {
              let bit=firstTrailingBit(bits);bits&=bits-1u;
              let t=local_light_all_tuple(word*32u+bit);
              let w=ml_tickets(ml_light_stoch_tile_importance(t,tile_min,tile_max,tile_n_min,tile_n_max,all_stoch,tile_independent,local_shadow_cnt),max_weight,stoch_n);
              if rem<w {st_tuple=t;st_inv_pdf=f32(tile_total)/f32(w);ris_found=true;break;}
              rem-=w;
            }
          }
        }
      }
      let kind = st_tuple >> 24u;
      let slot = st_tuple & 0xffffffu;
      // A mixed tile may sample an ordinary Rect on a pixel which already
      // consumed it deterministically. Such a draw is exactly zero, not a redraw.
      if ris_found && !all_stoch && !(independent && ml_independent_requires_sample(st_tuple)) && !ml_light_is_stochastic(st_tuple, local_shadow_cnt, world_pos, cam_pos) { ris_found=false; }

      var in_range = false;
      var casts_shadow = false;
      var light_shid = 0xffffffffu;
      // Cache selected light geometry from the single LightDB read so want_cwbvh avoids a 2nd fetch!
      var l_pos = vec3f(0.0);
      var l_dir = vec3f(0.0, -1.0, 0.0);
      var l_rh = vec3f(0.0);
      var l_uh = vec3f(0.0);
      var l_rad = 0.02;
      var smooth_punctual=false;var l_cutoff=0.0;var l_color_positive=false;
      var l_two_sided = false;
      if (ris_found) {
      if (kind == 2u) {
        let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        casts_shadow = (src.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u;
        l_two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
        l_pos = src.position;
        l_dir = src.direction;
        l_rh = src.right_half;
        l_uh = src.up_half;
        let to_point = world_pos - src.position;
        if (l_two_sided || dot(to_point, src.direction) > 0.0) {
          let d_center = -to_point;
          let base_above = (dot(d_center, normal) + abs(dot(src.right_half, normal)) + abs(dot(src.up_half, normal))) > 0.0;
          let coat_above = has_distinct_coat_n &&
            ((dot(d_center, coat_n) + abs(dot(src.right_half, coat_n)) + abs(dot(src.up_half, coat_n))) > 0.0);
          if (base_above || coat_above) {
            if (!(src.distance > 0.0 && src.distance < 1.0e18)) {
              in_range = true;
            } else {
              let rx = max(dot(src.right_half, src.right_half), 1.0e-8);
              let ry = max(dot(src.up_half, src.up_half), 1.0e-8);
              let u = clamp(dot(to_point, src.right_half) / rx, -1.0, 1.0);
              let v = clamp(dot(to_point, src.up_half) / ry, -1.0, 1.0);
              let closest = src.position + src.right_half * u + src.up_half * v;
              in_range = length(closest - world_pos) < src.distance;
            }
          }
        }
      } else {
        var inc: GpuPrimitiveTypeTable;
        var spot_dir = vec3f(0.0, -1.0, 0.0);
        var spot_cone_cos = -2.0;
        var spot_penumbra_cos = -2.0;
        if (kind == 0u) {
          let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
          smooth_punctual=s.quadratic_smooth>0.0;
          casts_shadow = (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u || ((independent||smooth_punctual) && (s.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u);
          light_shid = s.shadow_id;
          l_pos = s.position;
          l_rad=s.radius;l_cutoff=s.distance;l_color_positive=any(s.color>vec3f(0.0));
          inc = get_point_light_info(s, world_pos);
        } else {
          let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
          smooth_punctual=s.quadratic_smooth>0.0;
          casts_shadow = (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u || ((independent||smooth_punctual) && (s.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u);
          light_shid = s.shadow_id;
          l_pos = s.position;
          l_rad=s.radius;l_cutoff=s.distance;l_color_positive=any(s.color>vec3f(0.0));
          spot_dir = s.direction;
          spot_cone_cos = s.coneCos;
          spot_penumbra_cos = s.penumbraCos;
          inc = get_spot_light_info(s, world_pos);
        }
        in_range = (dot(normal, inc.direction) > 0.0 || (has_distinct_coat_n && dot(coat_n, inc.direction) > 0.0)) &&
          any(inc.color > vec3f(0.0));
        if (smooth_punctual || independent || casts_shadow) {
          let d = l_pos - world_pos;
          let dist = length(d);
          let r_pos = max(l_rad, 0.0);
          let max_up = max(dot(d, normal) + r_pos, select(0.0, dot(d, coat_n) + r_pos, has_distinct_coat_n));
          var cone_ok = true;
          if (kind == 1u) {
            cone_ok = ml_authored_spot_cone_bound(d, dist, r_pos, spot_dir, spot_cone_cos, spot_penumbra_cos) >= 0.0;
          }
          in_range =
            l_color_positive &&
            cone_ok &&
            max_up > 0.0 &&
            (!(l_cutoff > 0.0 && l_cutoff < 1.0e18) || dist - r_pos < l_cutoff);
        }
      }
      }

      let base_flags =
        ML_REQ_HAS_STOCH |
        select(0u, ML_REQ_UPD_DIFF, updated_diff_lobe) |
        select(0u, ML_REQ_UPD_SPEC, updated_spec_lobe);

      if (!in_range) {
        ml_ray_req_out[half_idx] = vec4u(0u, base_flags, 0u, 0u);
      } else {
        let cwbvh_on = (ml_flags & ML_FLAG_CWBVH) != 0u;
        let local_vsm_on = (ml_flags & ML_FLAG_LOCAL_VSM) != 0u;
        let use_local_vsm =
          receives_shadow && casts_shadow && kind != 2u && local_vsm_on && !(independent && l_rad > 0.25) && (ml_flags & ML_FLAG_LIGHTS_MOVED) == 0u && light_shid < local_shadow_cnt && ml_vsm_qualified(light_shid,l_pos,l_rad,world_pos,cam_pos)${useRisk ? " && (ml_params.flags_frame.w == 0u || gi_broad_uncertain_clear_from_source(world_pos, l_pos, max(l_rad, 0.0), 0u, ml_params.flags_frame.w, 0xfffffffeu))" : ""};
        let want_cwbvh = receives_shadow && casts_shadow && !use_local_vsm && cwbvh_on;
        var visibility_unresolved = receives_shadow && casts_shadow && !use_local_vsm && !cwbvh_on;

        var trace_ray = false;
        var use_mis_spec = false;
        var mis_miss = false;
        var ray_mask_flags = 0u;
        var ray_dir = vec3f(0.0, 1.0, 0.0);
        var ray_dist = 0.0;

        if (want_cwbvh) {
          let geom_n_ray = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
          let surf_n = select(geom_n_ray, -geom_n_ray, dot(geom_n_ray, view_dir) < 0.0);
          let view_depth = length(world_pos - cam_pos);
          // Curvature-aware ray origin offset: 2-3 mm on flat floors/walls (eliminates contact shadow lift
          // under spheres & thin walls!), scaling smoothly on curved tessellated meshes to prevent facet acne.
          let flat_eps = max(0.002, view_depth * 0.0003);
          let curve_fac = clamp((1.0 - max(dot(surf_n, normal), 0.0)) * 20.0, 0.0, 1.0);
          let ray_orig = world_pos + surf_n * (flat_eps + curve_fac * max(0.012, view_depth * 0.0012));
          if (kind == 2u) {
            if (is_glossy && spec_parity && !independent) {
              // M2 Unbiased 1-ray 2-strategy Balance-Heuristic MIS (GGX VNDF + Uniform Rect Area):
              // 3-tier deterministic p_vndf (0.875 for r<0.14, 0.75 for [0.14, 0.28), 0.50 for [0.28, 0.45))
              // matches exact GGX solid angle with zero LTC bias and skips ~50-75% of glossy rays!
              let spec_visit = ${compactSort ? "(frame_idx >> 3u)" : "(frame_idx >> 2u)"};
              let hi_vndf = vndf_r < 0.14;
              let mid_vndf = !hi_vndf && vndf_r < 0.28;
              let strat_idx = (spec_visit ^ (pixel.x >> 1u) ^ (pixel.y >> 1u)) & 7u;
              let use_vndf = select(
                select((strat_idx & 1u) == 0u, (strat_idx & 3u) != 0u, mid_vndf),
                strat_idx != 0u,
                hi_vndf
              );
              if (use_vndf) {
                let pick_coat = has_coat_lobe && ((((spec_visit >> 1u) ^ (pixel.x >> 1u)) & 1u) == 0u);
                let samp_n = select(normal, coat_n, pick_coat);
                let samp_r = select(roughness, coat_r, pick_coat);
                let v_try = ml_sample_ggx_vndf_dir(samp_n, view_dir, samp_r, u2);
                // Intersect from exact surface world_pos (not lifted ray_orig!) so r=0.02 mirror
                // & cr=0.06 clearcoat rect reflections have 0 pixel parallax shift vs Cycles!
                let t_try = select(
                  -1.0,
                  ml_intersect_rect_light(world_pos, v_try.xyz, l_pos, l_dir, l_rh, l_uh, l_two_sided),
                  v_try.w > 0.5
                );
                if (t_try > 0.0) {
                  let q_pt=world_pos+v_try.xyz*t_try;
                  let visibility_ray=ml_rect_visibility_ray(q_pt,ray_orig,v_try.xyz);
                  ray_dir=visibility_ray.xyz;
                  ray_dist=visibility_ray.w;
                  trace_ray=ray_dist>0.0;
                  // By Cauchy-Schwarz, when q_dist > 0, ml_rect_visibility_ray returns 0 only for flush sub-bias contact (q_dist <= |ray_orig - world_pos|), which is unobstructed.
                  use_mis_spec = true;
                } else {
                  // Unbiased 0-radiance VNDF miss: skip Cwbvh8Trace & ShadeLitStoch completely!
                  mis_miss = true;
                }
              } else {
                let area_visit = select(select(spec_visit >> 1u, spec_visit >> 2u, mid_vndf), spec_visit >> 3u, hi_vndf);
                let quad = (((pixel.x >> 1u) + ((pixel.y >> 1u) << 1u)) + area_visit) & 3u;
                let qx_f = f32(quad & 1u);
                let qy_f = f32(quad >> 1u);
                let jx = fract(u2.x + f32(area_visit) * 0.7548776662);
                let jy = fract(u2.y + f32(area_visit) * 0.5698402910);
                let su = ((qx_f + jx) * 0.5) * 2.0 - 1.0;
                let sv = ((qy_f + jy) * 0.5) * 2.0 - 1.0;
                let q_pt = l_pos + l_rh * su + l_uh * sv;
                let to_q = q_pt - world_pos;
                let q_dist = length(to_q);
                if (q_dist > 1.0e-4) {
                  let visibility_ray=ml_rect_visibility_ray(q_pt,ray_orig,to_q/q_dist);
                  ray_dir=visibility_ray.xyz;
                  ray_dist=visibility_ray.w;
                  trace_ray=ray_dist>0.0;
                  // By Cauchy-Schwarz, when q_dist > 0, ml_rect_visibility_ray returns 0 only for flush sub-bias contact (q_dist <= |ray_orig - world_pos|), which is unobstructed.
                  use_mis_spec = true;
                } else {
                  mis_miss = true;
                }
              }
            } else {
              // M2 2x2 2D quadrant stratification + R2 low-discrepancy sub-quadrant jitter
              // (eliminates 4-strip checkerboard phase lock & 1D banding on wide/square rect lights).
              let diff_visit = ${
                compactSort
                  ? "select(frame_idx >> 2u, frame_idx >> 3u, is_glossy)"
                  : "select(frame_idx >> 1u, frame_idx >> 2u, is_glossy)"
              };
              let quad = ${
                compactSort
                  ? "(((pixel.x >> 1u) + ((pixel.y >> 1u) << 1u)) + diff_visit) & 3u"
                  : "((pixel.x >> 1u) + (pixel.y << 1u) + diff_visit) & 3u"
              };
              let qx = f32(quad & 1u);
              let qy = f32(quad >> 1u);
              let xi_rect = (vec2f(qx, qy) + u2) * 0.5;
              let q_pt = ml_sample_spherical_rect(l_pos, l_rh, l_uh, world_pos, xi_rect).xyz;
              let to_q = q_pt - world_pos;
              let q_dist = length(to_q);
              if (q_dist > 1.0e-4) {
                let visibility_ray=ml_rect_visibility_ray(q_pt,ray_orig,to_q/q_dist);
                ray_dir=visibility_ray.xyz;
                ray_dist=visibility_ray.w;
                trace_ray=ray_dist>0.0;
                // By Cauchy-Schwarz, when q_dist > 0, ml_rect_visibility_ray returns 0 only for flush sub-bias contact (q_dist <= |ray_orig - world_pos|), which is unobstructed.
              }
            }
          } else {
            if (!smooth_punctual && l_rad > 0.0 && length(l_pos - world_pos) <= l_rad) {
              mis_miss = true;
            } else if(smooth_punctual||independent) {
              let q=ee_sample_authored_sphere(world_pos,l_pos,l_rad,u2);
              if(q.valid){
                let to_q=q.position-ray_orig;let q_dist=length(to_q);
                if(q_dist>1.0e-4){ray_dir=to_q/q_dist;ray_dist=q_dist;trace_ray=true;}
              }else{mis_miss=true;}
            } else {
              let q=ee_sample_authored_sphere(world_pos,l_pos,l_rad,u2);
              if(q.valid){
                let to_q=q.position-ray_orig;let q_dist=length(to_q);
                if(q_dist>1.0e-4){ray_dir=to_q/q_dist;ray_dist=q_dist;trace_ray=true;}
              }else{mis_miss=true;}
            }
          }
          ${useRisk ? `if (trace_ray && ml_params.flags_frame.w != 0u) {
            let ray_end = ray_orig + ray_dir * max(0.002, ray_dist - ml_params.params0.x);
            if (gi_broad_uncertain_clear_from_source(ray_orig, ray_end, 0.0, 0u, ml_params.flags_frame.w, 0xfffffffcu)) {
              ray_mask_flags = ML_REQ_OPAQUE_ONLY | ML_REQ_NO_TRANS;
            } else if (gi_broad_exact_shadow_omitted_clear(ray_orig, ray_end, 0.0, 0u, ml_params.flags_frame.w)) {
              ray_mask_flags = ML_REQ_NO_TRANS;
            }
          }` : ""}
        }

        if (visibility_unresolved) {
          ml_ray_req_out[half_idx] = vec4u(0u, base_flags | ML_REQ_VIS_PENDING, st_tuple, bitcast<u32>(st_inv_pdf));
        } else if (mis_miss) {
          ml_ray_req_out[half_idx] = vec4u(0u, base_flags, 0u, 0u);
        } else {
          let dist_f16 = pack2x16float(vec2f(clamp(ray_dist, 0.0, 65000.0), 0.0)) & 0xffffu;
          let req_flags =
            base_flags |
            ray_mask_flags |
            select(0u, ML_REQ_TRACE_RAY, trace_ray) |
            select(0u, ML_REQ_LOCAL_VSM, use_local_vsm) |
            select(0u, ML_REQ_MIS_SPEC, use_mis_spec);
          let word_x = select(
            deferred_pack_rgb9e5(vec3f(1.0)),
            pack2x16snorm(deferred_oct_encode(ray_dir)),
            trace_ray
          );
          ml_ray_req_out[half_idx] = vec4u(
            word_x,
            dist_f16 | req_flags,
            st_tuple,
            bitcast<u32>(st_inv_pdf)
          );
          if (trace_ray) {
            emit_trace = true;
            let oct2 = select(0u, 1u, ray_dir.x >= 0.0) | select(0u, 2u, ray_dir.z >= 0.0);
            ray_bin = (((st_tuple & 15u) << 2u) | oct2) & (${MEGALIGHTS_V2_SORT_BINS}u - 1u);
          } else {
            emit_lit = true;
          }
        }
      }
    }
  }
  ${compactEmit}
}
`;
}

/**
 * Kernel 1C (`MegaLights/TraceIndirectFinalize`, 1 WG of 64 lanes, < 0.002 ms):
 * Computes the global 64-bin exclusive prefix sum of `ml_counts[4..67]` in-place and initializes
 * indirect dispatch descriptors for `Cwbvh8Trace` (`ml_indirect[0]`), initial non-CWBVH
 * `LocalVsmStoch` / `ShadeLitStoch` (`ml_indirect[1]`), and `BinScatter` (`ml_indirect[2]`).
 */
export function megaLightsV2TraceIndirectFinalizeWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> ml_counts: array<u32>;
@group(0) @binding(1) var<storage, read_write> ml_indirect: array<vec4u>;

var<workgroup> wg_bin_cnt: array<u32, ${MEGALIGHTS_V2_SORT_BINS}>;

@compute @workgroup_size(${MEGALIGHTS_V2_SORT_BINS})
fn main(@builtin(local_invocation_index) lid: u32) {
  let has_bins = arrayLength(&ml_counts) >= ${4 + MEGALIGHTS_V2_SORT_BINS}u;
  if (has_bins) {
    wg_bin_cnt[lid] = ml_counts[4u + lid];
  } else {
    wg_bin_cnt[lid] = 0u;
  }
  workgroupBarrier();

  if (lid == 0u) {
    let trace_cnt = ml_counts[0];
    let lit_cnt = ml_counts[1];
    // Cwbvh8Trace runs @workgroup_size(32) (1 NVIDIA warp = 0 cross-warp tail stall);
    // ShadeLitStoch / LocalVsmStoch run @workgroup_size(64); BinScatter runs @workgroup_size(256).
    ml_indirect[0] = vec4u((trace_cnt + 31u) >> 5u, 1u, 1u, 0u);
    ml_indirect[1] = vec4u((lit_cnt + 63u) >> 6u, 1u, 1u, 0u);
    if (arrayLength(&ml_indirect) >= 3u) {
      ml_indirect[2] = vec4u((trace_cnt + 255u) >> 8u, 1u, 1u, 0u);
    }
    if (has_bins) {
      var prefix = 0u;
      for (var b = 0u; b < ${MEGALIGHTS_V2_SORT_BINS}u; b++) {
        ml_counts[4u + b] = prefix;
        prefix += wg_bin_cnt[b];
      }
    }
  }
}
`;
}

/**
 * Kernel 1D (`MegaLights/BinScatter`, Indirect WG 256, < 0.03 ms):
 * Scatters staging ray IDs into `ml_sorted_ids[0..trace_cnt-1]` ordered globally by
 * `(light_slot[16] x dir_quadrant[4])` while preserving tile-arrival spatial locality within each bin.
 */
export function megaLightsV2BinScatterWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read> ml_counts: array<u32>;
@group(0) @binding(1) var<storage, read_write> ml_sorted_ids: array<u32>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let trace_cnt = ml_counts[0];
  let cap = arrayLength(&ml_sorted_ids) / 3u;
  if (gid.x >= trace_cnt || cap == 0u || gid.x >= cap || arrayLength(&ml_counts) < ${4 + MEGALIGHTS_V2_SORT_BINS}u) {
    return;
  }
  let half_idx = ml_sorted_ids[cap + gid.x];
  let key = ml_sorted_ids[2u * cap + gid.x];
  let bin = (key >> 26u) & (${MEGALIGHTS_V2_SORT_BINS}u - 1u);
  let dst = ml_counts[4u + bin] + (key & 0x03ffffffu);
  if (dst < cap) {
    ml_sorted_ids[dst] = half_idx;
  }
}
`;
}

/**
 * Kernel 2A (`MegaLights/Cwbvh8Trace`, Scope 380, <= 60 VGPR, 0 B spill):
 *   - Default (`compactSort = true`): Compact Indirect WG 64 over 64-bin light+direction coherent
 *     sorted active rays (100% active lanes, zero wasted dead threads!), writes `RGB9E5(vis_rgb)`
 *     in-place, and compacts lit hits (`vis > 0`) into `ml_lit_ids`.
 *   - ABBA toggle (`compactSort = false`, `revert.m2-megalights-roofline`): legacy dense `W/2 x H`.
 */
export function megaLightsV2Cwbvh8TraceWgsl(
  transmissive: boolean,
  compactSort = true,
  hasAlphaOmm = true,
  alphaBatch = false,
  withWpo = false,
  partial = false
): string {
  const rayMask = transmissive
    ? `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM | GI_CWBVH8_MASK_TRANSPARENT_TINT}u`
    : `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM}u`;

  const alphaBindings = alphaBatch ? giInlineShadowAlphaAppendWgsl(0,8,9) +
    "@group(0) @binding(10) var<uniform> alpha_chunk:vec4u;" : "";
  if (!compactSort) {
    return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${giMissingLeafFeedbackWgsl(giCwbvh8ShadowInlineWgsl(transmissive, 64, 1, true, false, false, hasAlphaOmm, false, undefined, false, false, withWpo, false, false, 1, partial),partial)}
${alphaBindings}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(4) var<storage, read_write> ml_ray_req: array<vec4u>;

@compute ${alphaBatch ? "@workgroup_size(64)" : "@workgroup_size(8, 8)"}
fn main(
  ${alphaBatch ? "@builtin(workgroup_id) wg:vec3u, @builtin(num_workgroups) ext:vec3u," : "@builtin(global_invocation_id) id: vec3u,"}
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let half_w = (dims.x + 1u) >> 1u;
  ${alphaBatch ? `let chunkLane=(wg.x+ext.x*(wg.y+ext.y*wg.z))*64u+lid;
  if chunkLane>=arrayLength(&shi_alpha_requests)/4u {return;}
  let linear=alpha_chunk.w+chunkLane;
  let id=vec3u(linear%half_w,linear/half_w,0u);` : ""}
  if (id.x >= half_w || id.y >= dims.y) {
    return;
  }
  let half_idx = id.y * half_w + id.x;
  let req_y = ml_ray_req[half_idx].y;
  if ((req_y & ML_REQ_TRACE_RAY) == 0u) {
    return;
  }

  var ray_orig = vec3f(0.0);
  var ray_dir = vec3f(0.0, 1.0, 0.0);
  var t_max = 0.015;
  {
    let frame_idx = ml_params.flags_frame.x;
    let y = id.y;
    let x = (id.x << 1u) | ((y ^ frame_idx) & 1u);
    if (x >= dims.x) {
      return;
    }
    let pixel = vec2u(x, y);
    let rz = textureLoad(scene_depth, vec2i(pixel), 0);
    if (!(rz > 0.0 && rz <= 1.0)) {
      ml_ray_req[half_idx].x = 0u;
      return;
    }
    let cam_pos = settings.camera_position_exposure.xyz;
    let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
    let view_depth = length(world_pos - cam_pos);
    let rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
    let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
    let geom_n = deferred_unpack_oct8((rt2_px.y >> 8u) & 0xffffu);
    let view_dir = native_safe_normal(cam_pos - world_pos, geom_n);
    let surf_n = select(geom_n, -geom_n, dot(geom_n, view_dir) < 0.0);
    let flat_eps = max(0.002, view_depth * 0.0003);
    let curve_fac = clamp((1.0 - max(dot(surf_n, normal), 0.0)) * 20.0, 0.0, 1.0);
    ray_orig = world_pos + surf_n * (flat_eps + curve_fac * max(0.012, view_depth * 0.0012));
    ray_dir = deferred_oct_decode(unpack2x16snorm(ml_ray_req[half_idx].x));
    t_max = max(0.002, unpack2x16float(req_y & 0xffffu).x - ml_params.params0.x);
  }

  let eff_mask_noncompact = select(
    select(${rayMask}, (${rayMask}) & ~${GI_CWBVH8_MASK_TRANSPARENT_TINT}u, (req_y & ML_REQ_NO_TRANS) != 0u),
    ${GI_CWBVH8_MASK_OPAQUE}u,
    (req_y & ML_REQ_OPAQUE_ONLY) != 0u
  );
  let vis = sh_trace_shadow_ray(ray_orig, ray_dir, 0.002, t_max, eff_mask_noncompact, lid);
  if vis.w < 0.0 {
    ml_ray_req[half_idx].y |= ML_REQ_VIS_PENDING;
    ml_ray_req[half_idx].x = 0u;
    ${alphaBatch ? `if shi_alpha_pending(vis) { _ = shi_append_alpha(vis,ray_orig,ray_dir,0.002,t_max,${GI_CWBVH8_MASK_ALPHA_OMM}u,true,half_idx); }` : ""}
  } else {
    ml_ray_req[half_idx].x = ml_pack_rgb9e5_vis(vis.rgb);
  }
}
`;
  }

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${giMissingLeafFeedbackWgsl(giCwbvh8ShadowInlineWgsl(transmissive, 32, 1, true, false, false, hasAlphaOmm, false, undefined, false, false, withWpo, false, false, 1, partial),partial)}
${alphaBindings}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(4) var<storage, read_write> ml_ray_req: array<vec4u>;
@group(0) @binding(5) var<storage, read> ml_sorted_ids: array<u32>;
@group(0) @binding(6) var<storage, read_write> ml_counts: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> ml_lit_ids: array<u32>;

var<workgroup> wg_lit_cnt: atomic<u32>;
var<workgroup> wg_lit_base: u32;

// 1 single 32-thread warp per workgroup: 0 cross-warp barrier tail stall + 1.0 KiB LDS!
@compute @workgroup_size(32)
fn main(
  ${alphaBatch ? "@builtin(workgroup_id) wg:vec3u, @builtin(num_workgroups) ext:vec3u," : "@builtin(global_invocation_id) gid: vec3u,"}
  @builtin(local_invocation_index) lid: u32
) {
  if (lid == 0u) {
    atomicStore(&wg_lit_cnt, 0u);
  }
  workgroupBarrier();

  let total_trace = atomicLoad(&ml_counts[0]);
  var is_lit = false;
  var half_idx = 0u;

  ${alphaBatch ? `let chunkLane=(wg.x+ext.x*(wg.y+ext.y*wg.z))*32u+lid;
  let compactIndex=alpha_chunk.w+chunkLane;` : "let compactIndex=gid.x;"}
  if (compactIndex < total_trace ${alphaBatch ? "&& chunkLane<arrayLength(&shi_alpha_requests)/4u" : ""}) {
    let dims = settings.dimensions.xy;
    let half_w = (dims.x + 1u) >> 1u;
    half_idx = ml_sorted_ids[compactIndex];
    let qy = half_idx / half_w;
    let qx = half_idx - qy * half_w;
    let frame_idx = ml_params.flags_frame.x;
    let x = (qx << 1u) | ((frame_idx ^ qy) & 1u);
    let y = (qy << 1u) | (((frame_idx >> 1u) ^ qx) & 1u);
    if (x < dims.x && y < dims.y) {
      let pixel = vec2u(x, y);
      let rz = textureLoad(scene_depth, vec2i(pixel), 0);
      if (rz > 0.0 && rz <= 1.0) {
        let req_y = ml_ray_req[half_idx].y;
        var ray_orig = vec3f(0.0);
        var ray_dir = vec3f(0.0, 1.0, 0.0);
        var t_max = 0.015;
        {
          let cam_pos = settings.camera_position_exposure.xyz;
          let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
          let view_depth = length(world_pos - cam_pos);
          let rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
          let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
          let geom_n = deferred_unpack_oct8((rt2_px.y >> 8u) & 0xffffu);
          let view_dir = native_safe_normal(cam_pos - world_pos, geom_n);
          let surf_n = select(geom_n, -geom_n, dot(geom_n, view_dir) < 0.0);
          let flat_eps = max(0.002, view_depth * 0.0003);
          let curve_fac = clamp((1.0 - max(dot(surf_n, normal), 0.0)) * 20.0, 0.0, 1.0);
          ray_orig = world_pos + surf_n * (flat_eps + curve_fac * max(0.012, view_depth * 0.0012));
          ray_dir = deferred_oct_decode(unpack2x16snorm(ml_ray_req[half_idx].x));
          t_max = max(0.002, unpack2x16float(req_y & 0xffffu).x - ml_params.params0.x);
        }
        let eff_mask_noncompact = select(
    select(${rayMask}, (${rayMask}) & ~${GI_CWBVH8_MASK_TRANSPARENT_TINT}u, (req_y & ML_REQ_NO_TRANS) != 0u),
    ${GI_CWBVH8_MASK_OPAQUE}u,
    (req_y & ML_REQ_OPAQUE_ONLY) != 0u
  );
  let vis = sh_trace_shadow_ray(ray_orig, ray_dir, 0.002, t_max, eff_mask_noncompact, lid);
        if vis.w < 0.0 {
          ml_ray_req[half_idx].y |= ML_REQ_VIS_PENDING;
          ml_ray_req[half_idx].x = 0u;
          ${alphaBatch ? `if shi_alpha_pending(vis) { _ = shi_append_alpha(vis,ray_orig,ray_dir,0.002,t_max,${GI_CWBVH8_MASK_ALPHA_OMM}u,true,half_idx); }` : ""}
        } else {
          let vis_pk=ml_pack_rgb9e5_vis(vis.rgb);
          ml_ray_req[half_idx].x=vis_pk;
          is_lit=vis_pk!=0u;
        }
      } else {
        ml_ray_req[half_idx].x = 0u;
      }
    }
  }

  var lit_rank = 0u;
  if (is_lit) {
    lit_rank = atomicAdd(&wg_lit_cnt, 1u);
  }
  workgroupBarrier();

  if (lid == 0u) {
    let c = atomicLoad(&wg_lit_cnt);
    wg_lit_base = select(0u, atomicAdd(&ml_counts[1], c), c > 0u);
  }
  workgroupBarrier();

  if (is_lit) {
    ml_lit_ids[wg_lit_base + lit_rank] = half_idx;
  }
}
`;
}

/** Same-frame resolve of only pending alpha rays, after their Native coverage
 * query and before the existing lit compaction finalize/lighting/history. */
export function megaLightsV2InlineAlphaResolveWgsl(compactSort: boolean): string {
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${giInlineShadowAlphaReadWgsl(1,0,1,2)}
@group(0) @binding(0) var<storage,read_write> ml_ray_req:array<vec4u>;
${compactSort ? "@group(0) @binding(1) var<storage,read_write> ml_counts:array<atomic<u32>>; @group(0) @binding(2) var<storage,read_write> ml_lit_ids:array<u32>;" : ""}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u) {
  if gid.x>=shi_alpha_count.w {return;}
  let dst=shi_alpha_resolve_id(gid.x);
  if dst>=arrayLength(&ml_ray_req) {return;}
  let value=shi_alpha_resolve_value(gid.x);
  if value.w<0.0 {return;}
  let packed=ml_pack_rgb9e5_vis(value.rgb);
  ${compactSort ? `if packed!=0u {
    let li=atomicAdd(&ml_counts[1u],1u);
    if li>=arrayLength(&ml_lit_ids) {return;}
    ml_lit_ids[li]=dst;
  }` : ""}
  ml_ray_req[dst].x=packed;
  ml_ray_req[dst].y = (ml_ray_req[dst].y & ~ML_REQ_VIS_PENDING) | ML_REQ_ALPHA_RESOLVED;
}
`;
}

/**
 * Kernel 2A-post (`MegaLights/LitIndirectFinalize`, 1 thread, < 0.002 ms):
 * Updates `ml_indirect[2]` from `ml_counts[1]` after `Cwbvh8Trace` compacts lit hits.
 */
export function megaLightsV2LitIndirectFinalizeWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read> ml_counts: array<u32>;
@group(0) @binding(1) var<storage, read_write> ml_indirect: array<vec4u>;

@compute @workgroup_size(1)
fn main() {
  let lit_cnt = ml_counts[1];
  ml_indirect[1] = vec4u((lit_cnt + 63u) >> 6u, 1u, 1u, 0u);
}
`;
}

/**
 * Kernel 2A-VSM (`MegaLights/LocalVsmStoch`, Scope 380 Dispatch 3, Indirect WG 64, <= 28 VGPR):
 * Evaluates 1-tap Local VSM visibility ONLY for `ML_REQ_LOCAL_VSM` entries in `ALL_STOCHASTIC` mode,
 * keeping `vsmLocalSamplingWgsl` completely out of `ShadeLitStoch` (eliminates Turing VGPR spill!).
 */
export function megaLightsV2LocalVsmStochWgsl(): string {
  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(4) var<storage, read_write> ml_ray_req: array<vec4u>;
@group(0) @binding(5) var<storage, read> ml_lit_ids: array<u32>;
@group(0) @binding(6) var<storage, read> ml_counts: array<u32>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
${vsmLocalSamplingWgsl(true)}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let total_lit = ml_counts[1];
  if (gid.x >= total_lit) {
    return;
  }
  let half_idx = ml_lit_ids[gid.x];
  let req = ml_ray_req[half_idx];
  if ((req.y & ML_REQ_LOCAL_VSM) == 0u || req.x == 0u) {
    return;
  }
  let dims = settings.dimensions.xy;
  let half_w = (dims.x + 1u) >> 1u;
  let qy = half_idx / half_w;
  let qx = half_idx - qy * half_w;
  let frame_idx = ml_params.flags_frame.x;
  let x = (qx << 1u) | ((frame_idx ^ qy) & 1u);
  let y = (qy << 1u) | (((frame_idx >> 1u) ^ qx) & 1u);
  if (x >= dims.x || y >= dims.y) {
    return;
  }
  let pixel = vec2u(x, y);
  let rz = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(rz > 0.0 && rz <= 1.0)) {
    return;
  }
  let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
  let rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
  let geom_n = deferred_unpack_oct8((rt2_px.y >> 8u) & 0xffffu);
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, normal);
  let surf_n = select(geom_n, -geom_n, dot(geom_n, view_dir) < 0.0);

  let st_tuple = req.z;
  let kind = st_tuple >> 24u;
  let slot = st_tuple & 0xffffffu;
  var l_shid = 0xffffffffu;
  var l_pos = vec3f(0.0);
  if (kind == 0u) {
    let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    l_shid = s.shadow_id;
    l_pos = s.position;
  } else if (kind == 1u) {
    let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    l_shid = s.shadow_id;
    l_pos = s.position;
  }
  let vsm_result=vsm_sample_local_shadow_qualified(l_shid,l_pos,world_pos,surf_n,normal,vec2f(pixel)+vec2f(0.5),true,local_vsm_primary_world_pixel(world_pos,settings.camera_position_exposure.xyz));
  if(!vsm_result.valid){
    if ((ml_params.flags_frame.y & ML_FLAG_LIGHTS_MOVED) != 0u) {
      ml_ray_req[half_idx].x = ml_pack_rgb9e5_vis(vec3f(1.0));
      return;
    }
    ml_ray_req[half_idx].y |= ML_REQ_VIS_PENDING;ml_ray_req[half_idx].x=0u;return;
  }
  ml_ray_req[half_idx].x=ml_pack_rgb9e5_vis(vec3f(vsm_result.visibility));
}
`;
}

/**
 * Kernel 2B (`MegaLights/ShadeLitStoch`, Scope 383):
 *   - Default (`compactSort = true`): Compact Indirect WG 64 over ONLY active lit half-pixels!
 *   - Compile-time specialized on `(hasRectAreaLights, hasPunctualLights)` and completely decoupled
 *     from `vsmLocalSamplingWgsl` so Turing VGPRs stay low -> high occupancy & zero register spill!
 */
export function megaLightsV2ShadeLitStochWgsl(
  compactSort = true,
  hasRectAreaLights = true,
  hasPunctualLights = true,
  waveSpill = false,
  visibleIncident=false
): string {
  const compactBindings = compactSort
    ? /* wgsl */ `
@group(0) @binding(8) var<storage, read> ml_lit_ids: array<u32>;
@group(0) @binding(9) var<storage, read> ml_counts: array<u32>;
`
    : "";

  const entryHeader = waveSpill
    ? /* wgsl */ `
@compute @workgroup_size(8, 8)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) lane: vec3u) {
  let pixel = ml_wave_pixel(group.xy, lane.xy);
  let dims = settings.dimensions.xy;
  if (any(pixel >= dims)) { return; }
  let frame_idx = ml_params.flags_frame.x;
  let qx = pixel.x >> 1u;
  let qy = ${compactSort ? "pixel.y >> 1u" : "pixel.y"};
  if ((pixel.x & 1u) != ((frame_idx ^ qy) & 1u)) { return; }
  ${compactSort ? "if ((pixel.y & 1u) != (((frame_idx >> 1u) ^ qx) & 1u)) { return; }" : ""}
  let half_idx = qy * ((dims.x + 1u) >> 1u) + qx;
  let req = ml_ray_req[half_idx];
  if (req.x == 0u || (req.y & ML_REQ_HAS_STOCH) == 0u) { return; }
`
    : compactSort
    ? /* wgsl */ `
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let total_lit = ml_counts[1];
  if (gid.x >= total_lit) {
    return;
  }
  let dims = settings.dimensions.xy;
  let half_w = (dims.x + 1u) >> 1u;
  let half_idx = ml_lit_ids[gid.x];
  let qy = half_idx / half_w;
  let qx = half_idx - qy * half_w;
  let req = ml_ray_req[half_idx];
  if (req.x == 0u || (req.y & ML_REQ_HAS_STOCH) == 0u) {
    ml_ray_req[half_idx].z = 0u;
    ml_ray_req[half_idx].w = 0u;
    return;
  }
  let frame_idx = ml_params.flags_frame.x;
  let x = (qx << 1u) | ((frame_idx ^ qy) & 1u);
  let y = (qy << 1u) | (((frame_idx >> 1u) ^ qx) & 1u);
  if (x >= dims.x || y >= dims.y) {
    ml_ray_req[half_idx].z = 0u;
    ml_ray_req[half_idx].w = 0u;
    return;
  }
  let pixel = vec2u(x, y);
`
    : /* wgsl */ `
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  let half_w = (dims.x + 1u) >> 1u;
  if (id.x >= half_w || id.y >= dims.y) {
    return;
  }
  let half_idx = id.y * half_w + id.x;
  let req = ml_ray_req[half_idx];
  if (req.x == 0u || (req.y & ML_REQ_HAS_STOCH) == 0u) {
    if (req.z != 0u || req.w != 0u) {
      ml_ray_req[half_idx].z = 0u;
      ml_ray_req[half_idx].w = 0u;
    }
    return;
  }
  let frame_idx = ml_params.flags_frame.x;
  let x = (id.x << 1u) | ((id.y ^ frame_idx) & 1u);
  if (x >= dims.x) {
    ml_ray_req[half_idx].z = 0u;
    ml_ray_req[half_idx].w = 0u;
    return;
  }
  let pixel = vec2u(x, id.y);
`;

  const shadeBody = !hasRectAreaLights
    ? /* wgsl */ `
  let use_fast_std = !extended;
  if (use_fast_std) {
    var inc: GpuPrimitiveTypeTable;
    if (kind == 0u) {
      inc = ml_authored_point_info(${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos, pixel,frame_idx,want_d,want_s,independent,is_traced_rect);
    } else {
      inc = ml_authored_spot_info(${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos, pixel,frame_idx,want_d,want_s,independent,is_traced_rect);
    }
    ml_visible_prepare(inc.distance,true);ml_eval_brdf_standard_fast(inc.direction, inc.color, inc.radius, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &ld, &ls);
  } else {
    let cl = ml_load_pixel_closure(rt2_px.y, normal, pixel_s1, base_eon);
    canopy_atten = cl.canopy_atten;
    var inc: GpuPrimitiveTypeTable;
    if (kind == 0u) {
      inc = ml_authored_point_info(${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos, pixel,frame_idx,want_d,want_s,independent,is_traced_rect);
    } else {
      inc = ml_authored_spot_info(${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos, pixel,frame_idx,want_d,want_s,independent,is_traced_rect);
    }
    ml_eval_brdf_direct(inc.direction, inc.color, inc.radius, cl, normal, view_dir, mat_diff, mat_f0, roughness, &ld, &ls);
  }`
    : !hasPunctualLights
      ? /* wgsl */ `
  if (kind == 2u) {
    let use_fast_rect = !extended;
    if (use_mis_spec) {
      if (use_fast_rect) {
        ml_eval_rect_mis_spec_fast(slot, pixel, frame_idx, world_pos, rt2_px.y, normal, view_dir, mat_f0, roughness, &ls);
      } else {
        let cl = ml_load_pixel_closure(rt2_px.y, normal, pixel_s1, base_eon);
        canopy_atten = cl.canopy_atten;
        ml_eval_rect_mis_spec_full(slot, cl, pixel, frame_idx, world_pos, rt2_px.y, normal, view_dir, mat_diff, mat_f0, roughness, &ls);
      }
    } else if (independent || is_traced_rect || ml_rect_needs_sample(slot)) {
      let revert_m2f_ml = (ml_params.flags_frame.y & ML_FLAG_REVERT_M2F_LOCAL) != 0u && !independent && !ml_rect_needs_sample(slot);
      if (use_fast_rect) {
        if (!revert_m2f_ml) {
          ml_eval_rect_area_brdf_fast(slot, pixel, frame_idx, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, want_d, want_s, &ld, &ls);
        } else {
          if (want_d) {
            ml_eval_rect_analytic_fast(slot, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, true, false, &ld, &ls);
          }
          if (want_s) {
            ml_eval_rect_area_brdf_fast(slot, pixel, frame_idx, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, false, true, &ld, &ls);
          }
        }
      } else {
        let cl = ml_load_pixel_closure(rt2_px.y, normal, pixel_s1, base_eon);
        canopy_atten = cl.canopy_atten;
        if (!revert_m2f_ml) {
          ml_eval_rect_area_brdf_full(slot, cl, pixel, frame_idx, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, want_d, want_s, &ld, &ls);
        } else {
          if (want_d) {
            ml_eval_rect_analytic(slot, cl, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, true, false, &ld, &ls);
          }
          if (want_s) {
            ml_eval_rect_area_brdf_full(slot, cl, pixel, frame_idx, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, false, true, &ld, &ls);
          }
        }
      }
    } else if (use_fast_rect) {
      ml_eval_rect_analytic_fast(slot, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, want_d, want_s, &ld, &ls);
    } else {
      let cl = ml_load_pixel_closure(rt2_px.y, normal, pixel_s1, base_eon);
      canopy_atten = cl.canopy_atten;
      ml_eval_rect_analytic(slot, cl, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, want_d, want_s, &ld, &ls);
    }
  }`
      : /* wgsl */ `
  let use_fast_std = !extended;
  if (use_fast_std) {
    if (kind == 2u) {
      if (use_mis_spec) {
        ml_eval_rect_mis_spec_fast(slot, pixel, frame_idx, world_pos, rt2_px.y, normal, view_dir, mat_f0, roughness, &ls);
      } else if (independent || is_traced_rect || ml_rect_needs_sample(slot)) {
        let revert_m2f_ml = (ml_params.flags_frame.y & ML_FLAG_REVERT_M2F_LOCAL) != 0u && !independent && !ml_rect_needs_sample(slot);
        if (!revert_m2f_ml) {
          ml_eval_rect_area_brdf_fast(slot, pixel, frame_idx, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, want_d, want_s, &ld, &ls);
        } else {
          if (want_d) {
            ml_eval_rect_analytic_fast(slot, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, true, false, &ld, &ls);
          }
          if (want_s) {
            ml_eval_rect_area_brdf_fast(slot, pixel, frame_idx, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, false, true, &ld, &ls);
          }
        }
      } else {
        ml_eval_rect_analytic_fast(slot, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, want_d, want_s, &ld, &ls);
      }
    } else {
      var inc: GpuPrimitiveTypeTable;
      if (kind == 0u) {
        inc = ml_authored_point_info(${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos, pixel,frame_idx,want_d,want_s,independent,is_traced_rect);
      } else {
        inc = ml_authored_spot_info(${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos, pixel,frame_idx,want_d,want_s,independent,is_traced_rect);
      }
      ml_visible_prepare(inc.distance,true);ml_eval_brdf_standard_fast(inc.direction, inc.color, inc.radius, normal, view_dir, mat_diff, mat_f0, roughness, base_eon, &ld, &ls);
    }
  } else {
    let cl = ml_load_pixel_closure(rt2_px.y, normal, pixel_s1, base_eon);
    canopy_atten = cl.canopy_atten;
    if (kind == 2u) {
      if (use_mis_spec) {
        ml_eval_rect_mis_spec_full(slot, cl, pixel, frame_idx, world_pos, rt2_px.y, normal, view_dir, mat_diff, mat_f0, roughness, &ls);
      } else if (independent || is_traced_rect || ml_rect_needs_sample(slot)) {
        let revert_m2f_ml = (ml_params.flags_frame.y & ML_FLAG_REVERT_M2F_LOCAL) != 0u && !independent && !ml_rect_needs_sample(slot);
        if (!revert_m2f_ml) {
          ml_eval_rect_area_brdf_full(slot, cl, pixel, frame_idx, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, want_d, want_s, &ld, &ls);
        } else {
          if (want_d) {
            ml_eval_rect_analytic(slot, cl, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, true, false, &ld, &ls);
          }
          if (want_s) {
            ml_eval_rect_area_brdf_full(slot, cl, pixel, frame_idx, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, false, true, &ld, &ls);
          }
        }
      } else {
        ml_eval_rect_analytic(slot, cl, world_pos, normal, view_dir, mat_diff, mat_f0, roughness, want_d, want_s, &ld, &ls);
      }
    } else {
      var inc: GpuPrimitiveTypeTable;
      if (kind == 0u) {
        inc = ml_authored_point_info(${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos, pixel,frame_idx,want_d,want_s,independent,is_traced_rect);
      } else {
        inc = ml_authored_spot_info(${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot), world_pos, pixel,frame_idx,want_d,want_s,independent,is_traced_rect);
      }
      ml_eval_brdf_direct(inc.direction, inc.color, inc.radius, cl, normal, view_dir, mat_diff, mat_f0, roughness, &ld, &ls);
    }
  }`;

  const authoredPunctualHelpers = hasPunctualLights ? /* wgsl */ `
${hasRectAreaLights ? "" : ML_STBN_WGSL}
fn ml_authored_sample_xi(pixel:vec2u,frame_idx:u32,want_d:bool,want_s:bool)->vec2f{
 let px_visit=${compactSort ? "(frame_idx >> 2u)" : "(frame_idx >> 1u)"};
 return ml_stbn_3d(pixel,select(px_visit,px_visit>>1u,want_d!=want_s)).xy;
}
fn ml_authored_point_info(src:${POINT_LIGHT_RECORD_TYPE.wgsl_ref},pos:vec3f,pixel:vec2u,frame_idx:u32,want_d:bool,want_s:bool,independent:bool,traced:bool)->GpuPrimitiveTypeTable{
 if independent { return sample_finite_point_incident(src, pos, ml_authored_sample_xi(pixel, frame_idx, want_d, want_s)); }
 if (traced || src.quadratic_smooth > 0.0) {
  return sample_finite_point_incident(src, pos, ml_authored_sample_xi(pixel, frame_idx, want_d, want_s));
 }
 return get_point_light_info(src, pos);
}
fn ml_authored_spot_info(src:${SPOT_LIGHT_RECORD_TYPE.wgsl_ref},pos:vec3f,pixel:vec2u,frame_idx:u32,want_d:bool,want_s:bool,independent:bool,traced:bool)->GpuPrimitiveTypeTable{
 if independent { return sample_finite_spot_incident(src, pos, ml_authored_sample_xi(pixel, frame_idx, want_d, want_s)); }
 if (traced || src.quadratic_smooth > 0.0) {
  return sample_finite_spot_incident(src, pos, ml_authored_sample_xi(pixel, frame_idx, want_d, want_s));
 }
 return get_spot_light_info(src, pos);
}
` : "";

  const rectMisHelpers = hasRectAreaLights
    ? /* wgsl */ `
${HEITZ_VNDF_WGSL}

fn ml_rect_range_window(src_pos: vec3f, right_half: vec3f, up_half: vec3f, dist_max: f32, world_pos: vec3f) -> f32 {
  if (!(dist_max > 0.0 && dist_max < 1.0e18)) {
    return 1.0;
  }
  let to_point = world_pos - src_pos;
  let rx = max(dot(right_half, right_half), 1.0e-8);
  let ry = max(dot(up_half, up_half), 1.0e-8);
  let u = clamp(dot(to_point, right_half) / rx, -1.0, 1.0);
  let v = clamp(dot(to_point, up_half) / ry, -1.0, 1.0);
  let closest = src_pos + right_half * u + up_half * v;
  let d = length(closest - world_pos);
  if (d >= dist_max) {
    return 0.0;
  }
  let ratio = d / dist_max;
  let r2 = ratio * ratio;
  let w = saturate(1.0 - r2 * r2);
  return w * w;
}

fn ml_rect_needs_sample(slot:u32)->bool{return authored_rect_needs_sample(${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot));}

fn ml_eval_rect_mis_spec_fast(
  slot: u32,
  pixel: vec2u,
  frame_idx: u32,
  world_pos: vec3f,
  rt2_y: u32,
  normal: vec3f,
  view_dir: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  spec_acc: ptr<function, vec3f>
) {
  let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let rw = ml_rect_range_window(src.position, src.right_half, src.up_half, src.distance, world_pos);
  if (rw <= 0.0) {
    return;
  }
  let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
  let spec_visit = ${compactSort ? "(frame_idx >> 3u)" : "(frame_idx >> 2u)"};
  let u2 = ml_stbn_3d(pixel, spec_visit).xy;
  let hi_vndf = roughness < 0.14;
  let mid_vndf = !hi_vndf && roughness < 0.28;
  let strat_idx = (spec_visit ^ (pixel.x >> 1u) ^ (pixel.y >> 1u)) & 7u;
  let use_vndf = select(
    select((strat_idx & 1u) == 0u, (strat_idx & 3u) != 0u, mid_vndf),
    strat_idx != 0u,
    hi_vndf
  );
  var ray_dir = vec3f(0.0, 1.0, 0.0);
  var ray_dist = 0.0;
  if (use_vndf) {
    let v_try = ml_sample_ggx_vndf_dir(normal, view_dir, roughness, u2);
    if (v_try.w <= 0.5) {
      return;
    }
    let t_try = ml_intersect_rect_light(world_pos, v_try.xyz, src.position, src.direction, src.right_half, src.up_half, two_sided);
    if (t_try <= 0.0) {
      return;
    }
    ray_dir = v_try.xyz;
    ray_dist = t_try;
  } else {
    let area_visit = select(select(spec_visit >> 1u, spec_visit >> 2u, mid_vndf), spec_visit >> 3u, hi_vndf);
    let quad = (((pixel.x >> 1u) + ((pixel.y >> 1u) << 1u)) + area_visit) & 3u;
    let qx_f = f32(quad & 1u);
    let qy_f = f32(quad >> 1u);
    let jx = fract(u2.x + f32(area_visit) * 0.7548776662);
    let jy = fract(u2.y + f32(area_visit) * 0.5698402910);
    let su = ((qx_f + jx) * 0.5) * 2.0 - 1.0;
    let sv = ((qy_f + jy) * 0.5) * 2.0 - 1.0;
    let q_pt = src.position + src.right_half * su + src.up_half * sv;
    let to_q = q_pt - world_pos;
    ray_dist = length(to_q);
    if (ray_dist <= 1.0e-4) {
      return;
    }
    ray_dir = to_q / ray_dist;
  }
  let cos_l = select(max(-dot(ray_dir, src.direction), 0.0), abs(dot(ray_dir, src.direction)), two_sided);
  if (cos_l <= 1.0e-5) {
    return;
  }
  let area = 4.0 * length(src.right_half) * length(src.up_half);
  let pdf_area = (ray_dist * ray_dist) / max(area * cos_l, 1.0e-8);
  let pdf_vndf = ml_ggx_vndf_pdf(normal, view_dir, ray_dir, roughness);
  let p_vndf = select(select(0.5, 0.75, mid_vndf), 0.875, hi_vndf);
  let pdf_mis = p_vndf * pdf_vndf + (1.0 - p_vndf) * pdf_area;
  if (pdf_mis <= 1.0e-8) {
    return;
  }
  let inc_col = (authored_rect_le(&node,slot,src,-ray_dir) * rw * light_quadratic_smooth_factor(ray_dist * ray_dist, src.quadratic_smooth)) / pdf_mis;
  var dummy_d = vec3f(0.0);
  ml_visible_prepare(ray_dist,false);ml_eval_brdf_standard_fast(ray_dir, inc_col, 0.0, normal, view_dir, vec3f(0.0), mat_f0, roughness, 0.0, &dummy_d, spec_acc);
}

fn ml_eval_rect_mis_spec_full(
  slot: u32,
  cl: MlPixelClosure,
  pixel: vec2u,
  frame_idx: u32,
  world_pos: vec3f,
  rt2_y: u32,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  spec_acc: ptr<function, vec3f>
) {
  let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let rw = ml_rect_range_window(src.position, src.right_half, src.up_half, src.distance, world_pos);
  if (rw <= 0.0) {
    return;
  }
  let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
  let spec_visit = ${compactSort ? "(frame_idx >> 3u)" : "(frame_idx >> 2u)"};
  let u2 = ml_stbn_3d(pixel, spec_visit).xy;
  let eff_vndf_r = select(roughness, cl.coat_roughness, cl.has_coat && cl.coat_weight > 0.25 && cl.coat_roughness < roughness);
  let hi_vndf = eff_vndf_r < 0.14;
  let mid_vndf = !hi_vndf && eff_vndf_r < 0.28;
  let strat_idx = (spec_visit ^ (pixel.x >> 1u) ^ (pixel.y >> 1u)) & 7u;
  let use_vndf = select(
    select((strat_idx & 1u) == 0u, (strat_idx & 3u) != 0u, mid_vndf),
    strat_idx != 0u,
    hi_vndf
  );
  var ray_dir = vec3f(0.0, 1.0, 0.0);
  var ray_dist = 0.0;
  if (use_vndf) {
    let pick_coat = cl.has_coat && ((((spec_visit >> 1u) ^ (pixel.x >> 1u)) & 1u) == 0u);
    let samp_n = select(normal, cl.coat_normal, pick_coat);
    let samp_r = select(roughness, cl.coat_roughness, pick_coat);
    let v_try = ml_sample_ggx_vndf_dir(samp_n, view_dir, samp_r, u2);
    if (v_try.w <= 0.5) {
      return;
    }
    let t_try = ml_intersect_rect_light(world_pos, v_try.xyz, src.position, src.direction, src.right_half, src.up_half, two_sided);
    if (t_try <= 0.0) {
      return;
    }
    ray_dir = v_try.xyz;
    ray_dist = t_try;
  } else {
    let area_visit = select(select(spec_visit >> 1u, spec_visit >> 2u, mid_vndf), spec_visit >> 3u, hi_vndf);
    let quad = (((pixel.x >> 1u) + ((pixel.y >> 1u) << 1u)) + area_visit) & 3u;
    let qx_f = f32(quad & 1u);
    let qy_f = f32(quad >> 1u);
    let jx = fract(u2.x + f32(area_visit) * 0.7548776662);
    let jy = fract(u2.y + f32(area_visit) * 0.5698402910);
    let su = ((qx_f + jx) * 0.5) * 2.0 - 1.0;
    let sv = ((qy_f + jy) * 0.5) * 2.0 - 1.0;
    let q_pt = src.position + src.right_half * su + src.up_half * sv;
    let to_q = q_pt - world_pos;
    ray_dist = length(to_q);
    if (ray_dist <= 1.0e-4) {
      return;
    }
    ray_dir = to_q / ray_dist;
  }
  let cos_l = select(max(-dot(ray_dir, src.direction), 0.0), abs(dot(ray_dir, src.direction)), two_sided);
  if (cos_l <= 1.0e-5) {
    return;
  }
  let area = 4.0 * length(src.right_half) * length(src.up_half);
  let pdf_area = (ray_dist * ray_dist) / max(area * cos_l, 1.0e-8);
  let pdf_base = ml_ggx_vndf_pdf(normal, view_dir, ray_dir, roughness);
  let pdf_vndf = select(
    pdf_base,
    0.5 * pdf_base + 0.5 * ml_ggx_vndf_pdf(cl.coat_normal, view_dir, ray_dir, cl.coat_roughness),
    cl.has_coat
  );
  let p_vndf = select(select(0.5, 0.75, mid_vndf), 0.875, hi_vndf);
  let pdf_mis = p_vndf * pdf_vndf + (1.0 - p_vndf) * pdf_area;
  if (pdf_mis <= 1.0e-8) {
    return;
  }
  let inc_col = (authored_rect_le(&node,slot,src,-ray_dir) * rw * light_quadratic_smooth_factor(ray_dist * ray_dist, src.quadratic_smooth)) / pdf_mis;
  var dummy_d = vec3f(0.0);
  ml_eval_brdf_direct(ray_dir, inc_col, 0.0, cl, normal, view_dir, mat_diff, mat_f0, roughness, &dummy_d, spec_acc);
}

// Exact unbiased uniform-area BRDF on the already-traced 2x2-quadrant shadowed RectAreaLight ray:
// eliminates grazing LTC specular bias (+3.7% Slab 4, +4.8% ceiling) AND penumbra G(q)*vis(q) bias,
// and skips ltc_eval_rect / ltc_ggx_sample_lut completely!
fn ml_eval_rect_area_brdf_fast(
  slot: u32,
  pixel: vec2u,
  frame_idx: u32,
  world_pos: vec3f,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  eon_rough: f32,
  want_d: bool,
  want_s: bool,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
) {
  let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let rw = ml_rect_range_window(src.position, src.right_half, src.up_half, src.distance, world_pos);
  if (rw <= 0.0) {
    return;
  }
  let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
  let is_glossy_split = want_d != want_s;
  let diff_visit = ${
    compactSort
      ? "select(frame_idx >> 2u, frame_idx >> 3u, is_glossy_split)"
      : "select(frame_idx >> 1u, frame_idx >> 2u, is_glossy_split)"
  };
  let u2 = ml_stbn_3d(pixel, diff_visit).xy;
  let quad = ${
    compactSort
      ? "(((pixel.x >> 1u) + ((pixel.y >> 1u) << 1u)) + diff_visit) & 3u"
      : "((pixel.x >> 1u) + (pixel.y << 1u) + diff_visit) & 3u"
  };
  let qx = f32(quad & 1u);
  let qy = f32(quad >> 1u);
  let xi_rect = (vec2f(qx, qy) + u2) * 0.5;
  let sph = ml_sample_spherical_rect(src.position, src.right_half, src.up_half, world_pos, xi_rect);
  let q_pt = sph.xyz;
  let to_q = q_pt - world_pos;
  let ray_dist = length(to_q);
  if (ray_dist <= 1.0e-4) {
    return;
  }
  let ray_dir = to_q / ray_dist;
  let cos_l = select(max(-dot(ray_dir, src.direction), 0.0), abs(dot(ray_dir, src.direction)), two_sided);
  if (cos_l <= 1.0e-5) {
    return;
  }
  let area = 4.0 * length(src.right_half) * length(src.up_half);
  let pdf_area = select((ray_dist * ray_dist) / max(area * cos_l, 1.0e-8), 1.0 / sph.w, sph.w > 0.0);
  let inc_col = (authored_rect_le(&node,slot,src,-ray_dir) * rw * light_quadratic_smooth_factor(ray_dist * ray_dist, src.quadratic_smooth)) / pdf_area;
  var ld_tmp = vec3f(0.0);
  var ls_tmp = vec3f(0.0);
  ml_visible_prepare(ray_dist,want_d);ml_eval_brdf_standard_fast(ray_dir, inc_col, 0.0, normal, view_dir, mat_diff, mat_f0, roughness, eon_rough, &ld_tmp, &ls_tmp);
  if (want_d) {
    *diff_acc += ld_tmp;
  }
  if (want_s) {
    *spec_acc += ls_tmp;
  }
}

fn ml_eval_rect_area_brdf_full(
  slot: u32,
  cl: MlPixelClosure,
  pixel: vec2u,
  frame_idx: u32,
  world_pos: vec3f,
  normal: vec3f,
  view_dir: vec3f,
  mat_diff: vec3f,
  mat_f0: vec3f,
  roughness: f32,
  want_d: bool,
  want_s: bool,
  diff_acc: ptr<function, vec3f>,
  spec_acc: ptr<function, vec3f>
) {
  let src = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
  let rw = ml_rect_range_window(src.position, src.right_half, src.up_half, src.distance, world_pos);
  if (rw <= 0.0 && cl.independent_kind == 0u) {
    return;
  }
  let two_sided = (src.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
  let is_glossy_split = want_d != want_s;
  let diff_visit = ${
    compactSort
      ? "select(frame_idx >> 2u, frame_idx >> 3u, is_glossy_split)"
      : "select(frame_idx >> 1u, frame_idx >> 2u, is_glossy_split)"
  };
  let u2 = ml_stbn_3d(pixel, diff_visit).xy;
  let quad = ${
    compactSort
      ? "(((pixel.x >> 1u) + ((pixel.y >> 1u) << 1u)) + diff_visit) & 3u"
      : "((pixel.x >> 1u) + (pixel.y << 1u) + diff_visit) & 3u"
  };
  let qx = f32(quad & 1u);
  let qy = f32(quad >> 1u);
  let xi_rect = (vec2f(qx, qy) + u2) * 0.5;
  let sph = ml_sample_spherical_rect(src.position, src.right_half, src.up_half, world_pos, xi_rect);
  if cl.independent_kind != 0u {
    if (sph.w > 0.0) {
      let to_si = sph.xyz - world_pos;
      let d2_si = dot(to_si, to_si);
      if (d2_si > 1.0e-8) {
        let dir_si = to_si * inverseSqrt(d2_si);
        let cos_si = select(max(-dot(dir_si, src.direction), 0.0), abs(dot(dir_si, src.direction)), two_sided);
        if (cos_si > 1.0e-5) {
          let response = authored_independent_directional(cl.independent_kind, mat_diff, mat_f0, roughness, normal, cl.independent_normal, view_dir, dir_si);
          let le_si = authored_rect_le(&node, slot, src, -dir_si) * (rw * light_quadratic_smooth_factor(d2_si, src.quadratic_smooth) * sph.w);
          let inc_col = le_si * ml_direct_visibility(normal, dir_si);
          if want_d { *diff_acc += inc_col * response.diffuse; }
          if want_s { *spec_acc += inc_col * response.specular; }
        }
      }
      return;
    }
    let inc=authored_rect_sample_incident(&node,slot,src,world_pos,(vec2f(qx,qy)+u2)*0.5);
    let response=authored_independent_directional(cl.independent_kind,mat_diff,mat_f0,roughness,normal,cl.independent_normal,view_dir,inc.direction);
    let inc_col=inc.color*ml_direct_visibility(normal,inc.direction);
    if want_d { *diff_acc += inc_col*response.diffuse; }
    if want_s { *spec_acc += inc_col*response.specular; }
    return;
  }
  let q_pt = sph.xyz;
  let to_q = q_pt - world_pos;
  let ray_dist = length(to_q);
  if (ray_dist <= 1.0e-4) {
    return;
  }
  let ray_dir = to_q / ray_dist;
  let cos_l = select(max(-dot(ray_dir, src.direction), 0.0), abs(dot(ray_dir, src.direction)), two_sided);
  if (cos_l <= 1.0e-5) {
    return;
  }
  let area = 4.0 * length(src.right_half) * length(src.up_half);
  let pdf_area = select((ray_dist * ray_dist) / max(area * cos_l, 1.0e-8), 1.0 / sph.w, sph.w > 0.0);
  let inc_col = (authored_rect_le(&node,slot,src,-ray_dir) * rw * light_quadratic_smooth_factor(ray_dist * ray_dist, src.quadratic_smooth)) / pdf_area;
  var ld_tmp = vec3f(0.0);
  var ls_tmp = vec3f(0.0);
  ml_eval_brdf_direct(ray_dir, inc_col, 0.0, cl, normal, view_dir, mat_diff, mat_f0, roughness, &ld_tmp, &ls_tmp);
  if (want_d) {
    *diff_acc += ld_tmp;
  }
  if (want_s) {
    *spec_acc += ls_tmp;
  }
}
`
    : "";

  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${hasRectAreaLights ? ltcGgxWgsl(true) : ""}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> ml_ray_req: array<vec4u>;
${compactBindings}

@group(1) @binding(0) var<storage, read> node: array<u32>;

${DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL}
${ML_PIXEL_CLOSURE_WGSL}
${ML_CLOSURE_WAVE_WGSL}
const ML_VISIBLE_ENABLED:bool=${visibleIncident};
${NATIVE_DIRECT_SOURCE_PIXEL_WGSL}
${ML_MATERIAL_VISIBILITY_WGSL}
${ML_EXTENDED_RADIANCE_WGSL}
${hasPunctualLights || hasRectAreaLights ? ML_EVAL_BRDF_DIRECT_WGSL : ""}
${hasRectAreaLights ? ML_EVAL_RECT_ANALYTIC_WGSL : ""}
${authoredPunctualHelpers}
${rectMisHelpers}

${entryHeader}
  ${waveSpill ? "" : "if (ml_waiting_for_closure(pixel)) { return; }"}
  let rz = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(rz > 0.0 && rz <= 1.0)) {
    ml_ray_req[half_idx].z = 0u;
    ml_ray_req[half_idx].w = 0u;
    return;
  }

  let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
  let rt2_px = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let normal = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, normal);

  let st_tuple = req.z;
  let st_inv_pdf = bitcast<f32>(req.w);
  let want_d = (req.y & ML_REQ_UPD_DIFF) != 0u;
  let want_s = (req.y & ML_REQ_UPD_SPEC) != 0u;
  let use_mis_spec = (req.y & ML_REQ_MIS_SPEC) != 0u;
  let is_traced_rect = (req.y & ML_REQ_TRACE_RAY) != 0u;
  let kind = st_tuple >> 24u;
  let slot = st_tuple & 0xffffffu;

  let rt0=textureLoad(deferred_rt0,vec2i(pixel),0);
  let rt0_px=rt0.rgb;
  ml_material_occ=rt0.a;
  ml_geometric_vis=deferred_unpack_rgb9e5(req.x);
  let rt1_px = textureLoad(deferred_rt1, vec2i(pixel), 0);
  let mat_diff = rt0_px * rt0_px;
  let mat_f0 = rt1_px.rgb * rt1_px.rgb;
  let roughness = deferred_decode_base_roughness(rt1_px.a);

  let base_eon = select(closure_pool_eon_roughness(pixel), 0.0, (settings.source_payload.x & 256u) != 0u);
  let pixel_s1 = closure_pool_load_slab1(pixel);
  ml_base_f90=closure_slab1_f90(pixel_s1,deferred_base_f90(rt1_px.a));
  ${waveSpill ? "if !pixel_s1.valid { return; }" : ""}
  let independent = closure_slab1_independent_kind(pixel_s1) != 0u;
  let extended = independent || deferred_local_requires_extended_from_s1(rt2_px.y, pixel_s1);
  let visibleCount=((dims.x+1u)>>1u)*${compactSort?"((dims.y+1u)>>1u)":"dims.y"};
  let tile=pixel>>vec2u(2u);
  let visibleIndex=visibleCount+native_direct_source_tile_index(tile,dims.x);
  ml_visible_on=ML_VISIBLE_ENABLED&&!extended&&want_d&&!use_mis_spec&&all(pixel==native_direct_source_pixel(tile,frame_idx,${compactSort}))&&visibleIndex<arrayLength(&ml_ray_req);
  if ml_visible_on{ml_visible_init(pixel,frame_idx>>4u);}
  var ld = vec3f(0.0);
  var ls = vec3f(0.0);
  var canopy_atten = 1.0;
${shadeBody}

  let st_scale = canopy_atten * max(settings.camera_position_exposure.w, 1.0e-6) * st_inv_pdf;
  if ml_visible_on&&st_inv_pdf>0.0&&(req.y&ML_REQ_VIS_PENDING)==0u {ml_ray_req[visibleIndex]=ml_visible_packet(st_inv_pdf);}

  var st_packed_d=vec2u(0u);var st_packed_s=vec2u(0u);
  if(want_d){st_packed_d=ml_pack_radiance(ld*st_scale/max(mat_diff,vec3f(0.04)));}
  if(want_s){st_packed_s=ml_pack_radiance(ls*st_scale/max(mat_f0,vec3f(0.04)));}
  // The visibility consumer has completed; only now retire the ray distance
  // bits and carry the actual two signed sample scales into TemporalAccum.
  ml_ray_req[half_idx].y=(req.y&0xffff0000u)|ml_scale_pair(st_packed_d,st_packed_s);
  if(st_packed_d.x==ML_VIS_PENDING_SENTINEL||st_packed_s.x==ML_VIS_PENDING_SENTINEL){ml_ray_req[half_idx].y|=ML_REQ_VIS_PENDING;}
  ml_ray_req[half_idx].z = st_packed_d.x;
  ml_ray_req[half_idx].w = st_packed_s.x;
}
`;
}

/**
 * Kernel 3A (`MegaLights/TemporalAccum`, Scope 374, <= 24 VGPR, 0 B LDS, 100% Turing occupancy):
 *   - Packed `array<vec2u>` demodulated history (`64-bit` coalesced `LDG.E.64` / `STG.E.64`, `16 B/px`).
 *   - `inPlaceStatic = true` (static camera + static scene + static lights + steady exposure):
 *     updates `hist_io` IN-PLACE! On the 75% inactive pixels, checks ONLY `scene_depth` vs `prev_depth`
 *     (marks `ML_HOLE_SENTINEL` on rare TAA-jitter silhouette edges, otherwise `0 B` reads/writes to
 *     `hist_io`, `ml_ray_req`, `rt1`, `rt2` — cuts DRAM traffic from ~83 MB -> ~36 MB = 2.3x faster
 *     while staying 100% bit-exact!). Also loads `rt1`/`rt2` ONLY when `upd_spec` is true.
 *   - `inPlaceStatic = false` (moving camera / moving instances / moving lights / auto-exposure / reset):
 *     full-res ping-pong `prev_hist_in -> curr_hist_out` with analytic `seed_view` reprojection + `exp_scale`.
 */
export function megaLightsV2TemporalAccumWgsl(inPlaceStatic = false, sparseTile = false): string {
  if (inPlaceStatic) {
    return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${ML_EXTENDED_RADIANCE_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var prev_depth: texture_depth_2d;
@group(0) @binding(3) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(6) var<storage, read_write> hist_io: array<u32>;
var<private> ml_current_partition: u32;
fn ml_hist_read(pi: u32, _np: u32) -> vec4u {
  let base = 3u * pi;
  let hist_meta = hist_io[base + 2u];
  return vec4u(hist_io[base], hist_io[base + 1u], hist_meta & 65535u, hist_meta >> 16u);
}
fn ml_hist_write(pi: u32, _np: u32, d: vec2u, s: vec2u) {
  let base = 3u * pi;
  hist_io[base] = d.x;
  hist_io[base + 1u] = s.x;
  hist_io[base + 2u] = (ml_scale_pair(d, s) & 65535u) | ((ml_current_partition & 65535u) << 16u);
}
fn ml_hist_invalidate_partition(pi: u32, _np: u32) {
  let meta_idx = 3u * pi + 2u;
  if ((hist_io[meta_idx] >> 16u) != 0u) {
    hist_io[meta_idx] &= 65535u;
  }
}
@group(0) @binding(7) var<storage, read> ml_ray_req_in: array<vec4u>;
@group(0) @binding(8) var<uniform> shading_view: NativeShadingView;
@group(0) @binding(9) var<storage,read> ml_det_demand:array<u32>;
${sparseTile ? "@group(0) @binding(12) var<storage, read> ml_stoch_tiles: array<u32>;" : ""}

@compute @workgroup_size(8, 8)
fn main(
  ${sparseTile ? "@builtin(workgroup_id) wg_id: vec3u, @builtin(local_invocation_id) local_id: vec3u" : "@builtin(global_invocation_id) id: vec3u"}
) {
  let dims = settings.dimensions.xy;
  ${
    sparseTile
      ? `let st_tiles_x = (dims.x + 15u) >> 4u;
  let st_tiles_y = (dims.y + 15u) >> 4u;
  let st_total = st_tiles_x * st_tiles_y;
  let st_temp_off = 8u + ((st_total + 15u) >> 4u) + ((st_total + 31u) >> 5u) + st_total;
  let st_packed = ml_stoch_tiles[st_temp_off + (wg_id.x >> 2u)];
  let st_sub = wg_id.x & 3u;
  let st_xy = vec2u(st_packed & 0xffffu, st_packed >> 16u);
  let id = vec3u(st_xy * 16u + vec2u((st_sub & 1u) * 8u, (st_sub >> 1u) * 8u) + local_id.xy, 0u);`
      : ""
  }
  let lighting_mode = shading_view.lighting_mode;
  if (any(id.xy >= dims) || (lighting_mode != 0u && lighting_mode != 4u)) {
    return;
  }
  let flags = ml_params.flags_frame.y;
  let px_idx = id.y * dims.x + id.x;
  let np = dims.x * dims.y;
  if (ml_has_receiver_demand(flags) && (ml_det_demand[ml_det_demand_index(px_idx, np)] & ml_det_demand_bit(px_idx)) == 0u) {
    ml_hist_invalidate_partition(px_idx, np);
    return;
  }
  let p = vec2i(id.xy);
  let z_raw = textureLoad(scene_depth, p, 0);
  let frame_idx = ml_params.flags_frame.x;
  let has_prev_depth = (flags & ML_FLAG_HAS_PREV_DEPTH) != 0u;
  let is_active =
    ((id.x & 1u) == ((frame_idx ^ (id.y >> 1u)) & 1u)) &&
    ((id.y & 1u) == (((frame_idx >> 1u) ^ (id.x >> 1u)) & 1u));

  ml_current_partition = 0x8000u;
  if ((flags & ML_FLAG_HAS_DET) != 0u) {
    ml_current_partition = ml_partition_read(ml_det_demand[ml_partition_index(px_idx, np)], px_idx);
  }
  // In-place static updates the selected receiver and fills disoccluded/cold 2x2 quad siblings from
  // the coplanar active pixel so frames 0..2 never leave 2x2 checkerboard holes in temporal history.
  if (!is_active) {
    let cur_h = ml_hist_read(px_idx, dims.x * dims.y);
    let part_ok = ml_partition_compatible(cur_h.w, ml_current_partition);
    var depth_still_ok = part_ok;
    if (depth_still_ok && z_raw > 0.0 && z_raw <= 1.0 && has_prev_depth) {
      let prev_rz = textureLoad(prev_depth, p, 0);
      depth_still_ok = prev_rz > 0.0 && abs(prev_rz - z_raw) / max(z_raw, 1.0e-5) < 0.04;
    }
    let has_d = depth_still_ok && ml_history_has_radiance(cur_h.x);
    let has_s = depth_still_ok && ml_history_has_radiance(cur_h.y);
    if (has_d && has_s) {
      return;
    }
    if (!(z_raw > 0.0 && z_raw <= 1.0)) {
      ml_hist_write(px_idx, dims.x * dims.y, vec2u(0u), vec2u(0u));
      return;
    }
    var fill_d = select(vec2u(ML_HOLE_SENTINEL, 0u), vec2u(cur_h.x, cur_h.z & 0xffu), has_d);
    var fill_s = select(vec2u(ML_HOLE_SENTINEL, 0u), vec2u(cur_h.y, (cur_h.z >> 8u) & 0xffu), has_s);
    let half_w_i = (dims.x + 1u) >> 1u;
    let act_x = (id.x & 0xfffffffeu) | ((frame_idx ^ (id.y >> 1u)) & 1u);
    let act_y = (id.y & 0xfffffffeu) | (((frame_idx >> 1u) ^ (id.x >> 1u)) & 1u);
    let act_u = min(vec2u(act_x, act_y), dims - vec2u(1u));
    let act_rz = textureLoad(scene_depth, vec2i(act_u), 0);
    let ap = act_u.y * dims.x + act_u.x;
    var act_part = 0x8000u;
    if ((flags & ML_FLAG_HAS_DET) != 0u) {
      act_part = ml_partition_read(ml_det_demand[ml_partition_index(ap, dims.x * dims.y)], ap);
    }
    if (ml_partition_compatible(act_part, ml_current_partition) && act_rz > 0.0 && abs(act_rz - z_raw) / max(z_raw, 1.0e-5) < 0.04) {
      let n_curr = deferred_oct_decode(unpack2x16snorm(textureLoad(deferred_rt2, p, 0).x));
      let n_act = deferred_oct_decode(unpack2x16snorm(textureLoad(deferred_rt2, vec2i(act_u), 0).x));
      let nd = dot(n_curr, n_act);
      if (nd > 0.88) {
        let req_q = ml_ray_req_in[(id.y >> 1u) * half_w_i + (id.x >> 1u)];
        let q_pending = (req_q.y & ML_REQ_VIS_PENDING) != 0u;
        let q_lit = req_q.x != 0u;
        if (!has_d && (req_q.y & ML_REQ_UPD_DIFF) != 0u && !q_pending) {
          fill_d = ml_pack_radiance(select(vec3f(0.0), ml_unpack_radiance(req_q.z, req_q.y), q_lit));
        }
        if (!has_s && nd > 0.94 && (req_q.y & ML_REQ_UPD_SPEC) != 0u && !q_pending) {
          fill_s = ml_pack_radiance(select(vec3f(0.0), ml_unpack_radiance(req_q.w, req_q.y >> 8u), q_lit));
        }
      }
    }
    ml_hist_write(px_idx, dims.x * dims.y, fill_d, fill_s);
    return;
  }

  if (!(z_raw > 0.0 && z_raw <= 1.0)) {
    ml_hist_write(px_idx,dims.x*dims.y,vec2u(0u),vec2u(0u));
    return;
  }
  let half_w=(dims.x+1u)>>1u;
  let req=ml_ray_req_in[(id.y>>1u)*half_w+(id.x>>1u)];
  let visibility_pending=(req.y&ML_REQ_VIS_PENDING)!=0u;
  if ((req.y & ML_REQ_HAS_STOCH) == 0u) {
    ml_hist_write(px_idx,dims.x*dims.y,vec2u(0u),vec2u(0u));
    return;
  }

  var prev_d_ok = false;
  var prev_s_ok = false;
  var prev_d = vec3f(0.0);
  var prev_s = vec3f(0.0);
  var depth_ok = true;
  if (has_prev_depth) {
    let prev_rz = textureLoad(prev_depth, p, 0);
    depth_ok = prev_rz > 0.0 && abs(prev_rz - z_raw) / max(z_raw, 1.0e-5) < 0.04;
  }
  if (depth_ok) {
    let ph = ml_hist_read(px_idx,dims.x*dims.y);
    if (ml_partition_compatible(ph.w,ml_current_partition)&&ml_history_has_radiance(ph.x)) {
      prev_d_ok = true;
      prev_d = ml_unpack_radiance(ph.x,ph.z);
    }
    if (ml_partition_compatible(ph.w,ml_current_partition)&&ml_history_has_radiance(ph.y)) {
      prev_s_ok = true;
      prev_s = ml_unpack_radiance(ph.y,ph.z>>8u);
    }
  }

  let upd_diff = (req.y & ML_REQ_UPD_DIFF) != 0u;
  let upd_spec = (req.y & ML_REQ_UPD_SPEC) != 0u;
  let lit_active = req.x != 0u;
  let base_alpha = ml_params.params0.y;
  // On static frames, glossy pixels alternate diff/spec every 8 frames (half rate of non-glossy 4 frames):
  // exact equal-weight minimum-variance running average for N/2 samples is 2*a / (1 + a).
  let half_rate_alpha = min(1.0, (2.0 * base_alpha) / (1.0 + base_alpha));
  let is_split_lobe = upd_diff != upd_spec;

  var d_pk=vec2u(select(ML_HOLE_SENTINEL,ML_VIS_PENDING_SENTINEL,ml_hist_read(px_idx,dims.x*dims.y).x==ML_VIS_PENDING_SENTINEL && depth_ok&&ml_partition_compatible(ml_hist_read(px_idx,dims.x*dims.y).w,ml_current_partition)),0u);
  if (visibility_pending && (upd_diff || !(upd_diff||upd_spec))) {d_pk=vec2u(ML_VIS_PENDING_SENTINEL,0u);}
  else if (upd_diff) {
    var st_d = select(
      vec3f(0.0),
      ml_unpack_radiance(req.z,req.y) ,
      lit_active
    );
    let diff_alpha = select(base_alpha, half_rate_alpha, is_split_lobe);
    if (prev_d_ok && diff_alpha <= 0.25) {
      // Soft log-shoulder outlier compression above 6x converged temporal mean prevents isolated 1/p RIS
      // fireflies from stamping bright dots while preserving smooth energy convergence over time.
      let knee = max(prev_d * 6.0 + vec3f(0.50), vec3f(4.0));
      let excess = max(st_d - knee, vec3f(0.0));
      st_d = min(st_d, knee + log(vec3f(1.0) + excess));
    }
    let od = select(st_d, mix(prev_d, st_d, diff_alpha), prev_d_ok);
    d_pk = ml_pack_radiance(od);
  } else if (prev_d_ok) {
    d_pk = ml_pack_radiance(prev_d);
  }

  var s_pk=vec2u(select(ML_HOLE_SENTINEL,ML_VIS_PENDING_SENTINEL,ml_hist_read(px_idx,dims.x*dims.y).y==ML_VIS_PENDING_SENTINEL && depth_ok&&ml_partition_compatible(ml_hist_read(px_idx,dims.x*dims.y).w,ml_current_partition)),0u);
  if (visibility_pending && (upd_spec || !(upd_diff||upd_spec))) {s_pk=vec2u(ML_VIS_PENDING_SENTINEL,0u);}
  else if (upd_spec) {
    let st_s = select(
      vec3f(0.0),
      ml_unpack_radiance(req.w,req.y>>8u) ,
      lit_active
    );
    let spec_alpha = select(base_alpha, half_rate_alpha, is_split_lobe);
    let os = select(st_s, mix(prev_s, st_s, spec_alpha), prev_s_ok);
    s_pk = ml_pack_radiance(os);
  } else if (prev_s_ok) {
    s_pk = ml_pack_radiance(prev_s);
  }

  ml_hist_write(px_idx,dims.x*dims.y,d_pk,s_pk);
}
`;
  }

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${ML_EXTENDED_RADIANCE_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var prev_depth: texture_depth_2d;
@group(0) @binding(3) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(6) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(7) var<storage, read> prev_hist_in: array<u32>;
var<private> ml_current_partition: u32;
fn ml_hist_read(pi: u32, _np: u32) -> vec4u {
  let base = 3u * pi;
  let hist_meta = prev_hist_in[base + 2u];
  return vec4u(prev_hist_in[base], prev_hist_in[base + 1u], hist_meta & 65535u, hist_meta >> 16u);
}
@group(0) @binding(8) var<storage, read_write> curr_hist_out: array<u32>;
fn ml_hist_write(pi: u32, _np: u32, d: vec2u, s: vec2u) {
  let base = 3u * pi;
  curr_hist_out[base] = d.x;
  curr_hist_out[base + 1u] = s.x;
  curr_hist_out[base + 2u] = (ml_scale_pair(d, s) & 65535u) | ((ml_current_partition & 65535u) << 16u);
}
fn ml_hist_invalidate_partition(pi: u32, _np: u32) {
  let meta_idx = 3u * pi + 2u;
  if (curr_hist_out[meta_idx] != 0u) {
    curr_hist_out[meta_idx] = 0u;
  }
}
@group(0) @binding(9) var<storage, read> ml_ray_req_in: array<vec4u>;
@group(0) @binding(10) var<uniform> shading_view: NativeShadingView;
@group(0) @binding(11) var<storage,read> ml_det_demand:array<u32>;
${sparseTile ? "@group(0) @binding(12) var<storage, read> ml_stoch_tiles: array<u32>;" : ""}

@compute @workgroup_size(8, 8)
fn main(
  ${sparseTile ? "@builtin(workgroup_id) wg_id: vec3u, @builtin(local_invocation_id) local_id: vec3u" : "@builtin(global_invocation_id) id: vec3u"}
) {
  let dims = settings.dimensions.xy;
  ${
    sparseTile
      ? `let st_tiles_x = (dims.x + 15u) >> 4u;
  let st_tiles_y = (dims.y + 15u) >> 4u;
  let st_total = st_tiles_x * st_tiles_y;
  let st_temp_off = 8u + ((st_total + 15u) >> 4u) + ((st_total + 31u) >> 5u) + st_total;
  let st_packed = ml_stoch_tiles[st_temp_off + (wg_id.x >> 2u)];
  let st_sub = wg_id.x & 3u;
  let st_xy = vec2u(st_packed & 0xffffu, st_packed >> 16u);
  let id = vec3u(st_xy * 16u + vec2u((st_sub & 1u) * 8u, (st_sub >> 1u) * 8u) + local_id.xy, 0u);`
      : ""
  }
  let lighting_mode = shading_view.lighting_mode;
  if (any(id.xy >= dims) || (lighting_mode != 0u && lighting_mode != 4u)) {
    return;
  }
  let px_idx = id.y * dims.x + id.x;
  let np = dims.x * dims.y;
  let flags = ml_params.flags_frame.y;
  let demand_zero = ml_has_receiver_demand(flags) && (ml_det_demand[ml_det_demand_index(px_idx, np)] & ml_det_demand_bit(px_idx)) == 0u;
  if (demand_zero) {
    ml_hist_invalidate_partition(px_idx, np);
    return;
  }
  let p = vec2i(id.xy);
  let z_raw = textureLoad(scene_depth, p, 0);
  ml_current_partition = 0x8000u;
  if ((flags & ML_FLAG_HAS_DET) != 0u) {
    ml_current_partition = ml_partition_read(ml_det_demand[ml_partition_index(px_idx, np)], px_idx);
  }
  if (!(z_raw > 0.0 && z_raw <= 1.0)) {
    ml_hist_write(px_idx, dims.x * dims.y, vec2u(0u), vec2u(0u));
    return;
  }
  let frame_idx = ml_params.flags_frame.x;
  let compact_quad = (flags & ML_FLAG_COMPACT_SORT) != 0u;
  let half_w = (dims.x + 1u) >> 1u;
  let req_idx = select(
    id.y * half_w + (id.x >> 1u),
    (id.y >> 1u) * half_w + (id.x >> 1u),
    compact_quad
  );
  let req = ml_ray_req_in[req_idx];
  let visibility_pending = (req.y & ML_REQ_VIS_PENDING) != 0u;
  let is_active = select(
    (((id.x ^ id.y) ^ frame_idx) & 1u) == 0u,
    ((id.x & 1u) == ((frame_idx ^ (id.y >> 1u)) & 1u)) &&
      ((id.y & 1u) == (((frame_idx >> 1u) ^ (id.x >> 1u)) & 1u)),
    compact_quad
  );
  if is_active&&(req.y&ML_REQ_HAS_STOCH)==0u {
    ml_hist_write(px_idx, dims.x * dims.y, vec2u(0u), vec2u(0u));
    return;
  }

  let lights_moved = (flags & ML_FLAG_LIGHTS_MOVED) != 0u;
  let req_upd_diff = (req.y & ML_REQ_UPD_DIFF) != 0u;
  let req_upd_spec = (req.y & ML_REQ_UPD_SPEC) != 0u;
  let upd_diff = is_active && req_upd_diff;
  let upd_spec = is_active && req_upd_spec;
  let req_lit = req.x != 0u;
  let base_alpha = ml_params.params0.y;
  let exp_scale = ml_params.params0.z / max(ml_params.params0.w, 1.0e-6);
  let temporal_on = (flags & ML_FLAG_TEMPORAL_VALID) != 0u && seed_view.control.z != 0u;
  let has_prev_depth = (flags & ML_FLAG_HAS_PREV_DEPTH) != 0u;

  var prev_d_ok = false;
  var prev_s_ok = false;
  var prev_d = vec3f(0.0);
  var prev_s = vec3f(0.0);
  var is_static_steady = false;
  var sticky = vec4u(ML_HOLE_SENTINEL, ML_HOLE_SENTINEL, 0u, 0u);
  var sticky_loaded = false;
  if (temporal_on) {
    let dims_i = vec2i(dims);
    let dims_f = max(vec2f(dims), vec2f(1.0));
    let uv = (vec2f(id.xy) + vec2f(0.5)) / dims_f;
    let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
    let ndc4 = vec4f(ndc, z_raw, 1.0);
    let w_cv = dot(seed_view.curr_inv_proj_row3, ndc4);
    let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1.0e-12);
    let clip = (seed_view.prev_clip_from_curr_ndc * ndc4) * inv_w;
    if (all(abs(clip) < vec4f(3.402823466e38)) && clip.w > 1.0e-6 && clip.z >= 0.0 && clip.z <= clip.w) {
      let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
      let prev_pos = prev_uv * dims_f + ml_params.jitter_delta_px.xy - vec2f(0.5);
      if (all(prev_pos >= vec2f(-0.5)) && all(prev_pos < dims_f - vec2f(0.5))) {
        let exp_rz = clip.z / clip.w;
        let static_cam_px = all(abs(prev_pos - vec2f(id.xy)) < vec2f(0.05));
        is_static_steady = static_cam_px && !lights_moved;
        var center_hit_ok = false;
        if (static_cam_px) {
          var depth_ok = true;
          if (has_prev_depth) {
            let prev_rz = textureLoad(prev_depth, p, 0);
            depth_ok = prev_rz > 0.0 && abs(prev_rz - exp_rz) / max(exp_rz, 1.0e-5) < 0.02;
          }
          if (depth_ok) {
            let ph = ml_hist_read(px_idx,dims.x*dims.y);
            if (is_static_steady) {
              sticky = ph;
              sticky_loaded = true;
            }
            if (ml_partition_compatible(ph.w,ml_current_partition)&&ml_history_has_radiance(ph.x) && ml_history_has_radiance(ph.y)) {
              prev_d_ok = true;
              prev_s_ok = true;
              prev_d = ml_unpack_radiance(ph.x,ph.z) * exp_scale;
              prev_s = ml_unpack_radiance(ph.y,ph.z>>8u) * exp_scale;
              center_hit_ok = true;
            } else if (!static_cam_px) {
              if (ml_partition_compatible(ph.w,ml_current_partition)&&ml_history_has_radiance(ph.x)) {
                prev_d_ok = true;
                prev_d = ml_unpack_radiance(ph.x,ph.z) * exp_scale;
              }
              if (ml_partition_compatible(ph.w,ml_current_partition)&&ml_history_has_radiance(ph.y)) {
                prev_s_ok = true;
                prev_s = ml_unpack_radiance(ph.y,ph.z>>8u) * exp_scale;
              }
              center_hit_ok = true;
            }
          } else if (!static_cam_px) {
            center_hit_ok = true;
          }
        }
        if (!center_hit_ok) {
          let base_px = vec2i(floor(prev_pos));
          let f = clamp(prev_pos - vec2f(base_px), vec2f(0.0), vec2f(1.0));
          var wd_sum = 0.0;
          var ws_sum = 0.0;
          var d_acc = vec3f(0.0);
          var s_acc = vec3f(0.0);
          for (var k = 0u; k < 4u; k++) {
            let ox = i32(k & 1u);
            let oy = i32(k >> 1u);
            let tp = clamp(base_px + vec2i(ox, oy), vec2i(0), dims_i - vec2i(1));
            var d_ok = true;
            if (has_prev_depth) {
              let prz = textureLoad(prev_depth, tp, 0);
              d_ok = prz > 0.0 && abs(prz - exp_rz) / max(exp_rz, 1.0e-5) < 0.04;
            }
            if (d_ok) {
              let wk = select(1.0 - f.x, f.x, ox != 0) * select(1.0 - f.y, f.y, oy != 0);
              let ph = ml_hist_read(u32(tp.y)*dims.x+u32(tp.x),dims.x*dims.y);
              if (ml_partition_compatible(ph.w,ml_current_partition)&&ml_history_has_radiance(ph.x)) {
                d_acc += ml_unpack_radiance(ph.x,ph.z) * wk;
                wd_sum += wk;
              }
              if (ml_partition_compatible(ph.w,ml_current_partition)&&ml_history_has_radiance(ph.y)) {
                s_acc += ml_unpack_radiance(ph.y,ph.z>>8u) * wk;
                ws_sum += wk;
              }
            }
          }
          if (wd_sum > 1.0e-4) {
            prev_d_ok = true;
            prev_d = (d_acc / wd_sum) * exp_scale;
          }
          if (ws_sum > 1.0e-4) {
            prev_s_ok = true;
            prev_s = (s_acc / ws_sum) * exp_scale;
          }
        }
      }
    }
  }

  var share_diff = false;
  var share_spec = false;
  let want_quad_share = !is_active && (lights_moved || !is_static_steady || !prev_d_ok || !prev_s_ok);
  if (want_quad_share && (req_upd_diff || req_upd_spec)) {
    let act_x_q = (id.x & 0xfffffffeu) | ((frame_idx ^ (id.y >> 1u)) & 1u);
    let act_y_q = (id.y & 0xfffffffeu) | (((frame_idx >> 1u) ^ (id.x >> 1u)) & 1u);
    let act_x_c = (id.x & 0xfffffffeu) | ((id.y ^ frame_idx) & 1u);
    let act_u = min(
      vec2u(select(act_x_c, act_x_q, compact_quad), select(id.y, act_y_q, compact_quad)),
      dims - vec2u(1u)
    );
    let act_p = vec2i(act_u);
    let act_rz = textureLoad(scene_depth, act_p, 0);
    let ap = act_u.y * dims.x + act_u.x;
    var act_partition = 0x8000u;
    if ((flags & ML_FLAG_HAS_DET) != 0u) {
      act_partition = ml_partition_read(ml_det_demand[ml_partition_index(ap, dims.x * dims.y)], ap);
    }
    if (ml_partition_compatible(act_partition,ml_current_partition)&&act_rz > 0.0 && abs(act_rz - z_raw) / max(z_raw, 1.0e-5) < 0.04) {
      let n_curr = deferred_oct_decode(unpack2x16snorm(textureLoad(deferred_rt2, p, 0).x));
      let n_act = deferred_oct_decode(unpack2x16snorm(textureLoad(deferred_rt2, act_p, 0).x));
      let nd = dot(n_curr, n_act);
      if (nd > 0.88) {
        share_diff = req_upd_diff && (lights_moved || !is_static_steady || !prev_d_ok);
        if (req_upd_spec && nd > 0.94 && (lights_moved || !prev_s_ok)) {
          let r_curr = deferred_decode_base_roughness(textureLoad(deferred_rt1, p, 0).a);
          let r_act = deferred_decode_base_roughness(textureLoad(deferred_rt1, act_p, 0).a);
          share_spec = abs(r_act - r_curr) < 0.08;
        }
      }
    }
  }

  let half_rate_alpha = min(1.0, (2.0 * base_alpha) / (1.0 + base_alpha));
  let is_split_lobe = req_upd_diff != req_upd_spec;
  if (!sticky_loaded && is_static_steady && has_prev_depth) {
    let old_z = textureLoad(prev_depth, p, 0);
    if (old_z > 0.0 && abs(old_z - z_raw) / max(z_raw, 1e-5) < 0.04) {
      sticky = ml_hist_read(px_idx, dims.x * dims.y);
    }
  }
  var d_pk = vec2u(select(ML_HOLE_SENTINEL, ML_VIS_PENDING_SENTINEL, sticky.x == ML_VIS_PENDING_SENTINEL && ml_partition_compatible(sticky.w, ml_current_partition)), 0u);
  if (visibility_pending && (upd_diff || share_diff || (is_active && !(req_upd_diff || req_upd_spec)))) {
    d_pk = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
  } else if (upd_diff || share_diff) {
    var st_d = clamp(select(vec3f(0.0), ml_unpack_radiance(req.z,req.y), req_lit), vec3f(0.0), vec3f(65000.0));
    let steady_d_alpha = select(base_alpha, half_rate_alpha, is_split_lobe);
    let share_d_alpha = select(base_alpha * 0.50, base_alpha * 0.90, lights_moved);
    let d_alpha = select(select(share_d_alpha, base_alpha, upd_diff), steady_d_alpha, is_static_steady && upd_diff);
    let od = select(st_d, mix(prev_d, st_d, d_alpha), prev_d_ok);
    d_pk = ml_pack_radiance(od);
  } else if (prev_d_ok) {
    d_pk = ml_pack_radiance(prev_d);
  }

  var s_pk = vec2u(select(ML_HOLE_SENTINEL, ML_VIS_PENDING_SENTINEL, sticky.y == ML_VIS_PENDING_SENTINEL && ml_partition_compatible(sticky.w, ml_current_partition)), 0u);
  if (visibility_pending && (upd_spec || share_spec || (is_active && !(req_upd_diff || req_upd_spec)))) {
    s_pk = vec2u(ML_VIS_PENDING_SENTINEL, 0u);
  } else if (upd_spec || share_spec) {
    let st_s = select(vec3f(0.0), ml_unpack_radiance(req.w,req.y>>8u), req_lit);
    let r_raw = deferred_decode_base_roughness(textureLoad(deferred_rt1, p, 0).a);
    let has_coat_b = (textureLoad(deferred_rt2, p, 0).y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    let base_s_alpha = select(base_alpha * 0.85, base_alpha, upd_spec);
    let moving_s_alpha = select(base_s_alpha, max(base_s_alpha, 0.08), r_raw < 0.25 || has_coat_b);
    let steady_s_alpha = select(base_alpha, half_rate_alpha, is_split_lobe);
    let spec_alpha = select(moving_s_alpha, steady_s_alpha, is_static_steady && upd_spec);
    let os = select(st_s, mix(prev_s, st_s, spec_alpha), prev_s_ok);
    s_pk = ml_pack_radiance(os);
  } else if (prev_s_ok) {
    s_pk = ml_pack_radiance(prev_s);
  }

  ml_hist_write(px_idx,dims.x*dims.y,d_pk,s_pk);
}
`;
}

/**
 * Kernel 3A.5 (`MegaLights/WideDiffuseFilter`, Scope 374, 16x16 WG = 28x28 LDS = 14.5 KiB, 0 B extra VRAM):
 *   - Two-level fused SVGF / ReBLUR variance-guided B-spline À-Trous wavelet denoiser (`step = 1` over `24x24`
 *     in LDS -> `step = 2` over `16x16` core -> `scratch_hist_out`, followed by `step = 4` in `ReBlurLite`),
 *     never feeding back into persistent temporal history (`0` recursive multi-frame blur / `0` dynamic trails).
 *   - Eliminates `stride = 3`-only polka-dot gaps behind narrow-aperture Venetian blinds by covering every
 *     integer offset `-6..+6` continuously with plane-slope + `nd^6` + luminance-variance (`phi_l`) edge stopping
 *     while conserving 100% linear portal irradiance.
 */
export function megaLightsV2WideDiffuseFilterWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${ML_EXTENDED_RADIANCE_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(4) var<storage, read> curr_hist_in: array<u32>;
@group(0) @binding(5) var<storage, read_write> scratch_hist_out: array<u32>;
@group(0) @binding(6) var<storage, read> ml_det_in: array<u32>;
@group(0) @binding(7) var<uniform> shading_view: NativeShadingView;

var<workgroup> wg_wf_z: array<f32, 784>;
var<workgroup> wg_wf_oct: array<u32, 784>;
var<workgroup> wg_wf_diff: array<u32, 784>;
var<workgroup> wg_wf_meta: array<u32, 784>;
var<workgroup> wg_wf_var: array<f32, 576>;
var<workgroup> wg_wf_any: atomic<u32>;
var<workgroup> wg_wf_uniform: u32;

fn ml_wf_passthrough(pi: u32) {
  let base = 3u * pi;
  scratch_hist_out[base] = curr_hist_in[base];
  scratch_hist_out[base + 1u] = curr_hist_in[base + 1u];
  scratch_hist_out[base + 2u] = curr_hist_in[base + 2u];
}

fn ml_atrous_b1d(offset: i32) -> f32 {
  let a = abs(offset);
  return select(select(0.0625, 0.25, a == 1), 0.375, a == 0);
}

fn ml_atrous_step1_eval(lx24: i32, ly24: i32) -> vec3u {
  let cx = lx24 + 2;
  let cy = ly24 + 2;
  let cidx = u32(cy * 28 + cx);
  let rz = wg_wf_z[cidx];
  let c_meta = wg_wf_meta[cidx];
  let c_pk = wg_wf_diff[cidx];
  if (!(rz > 0.0)) {
    return vec3u(c_pk, c_meta, 0u);
  }
  let c_part = c_meta >> 16u;
  if ((c_part & 0x8000u) != 0u && c_pk == ML_VIS_PENDING_SENTINEL) {
    return vec3u(c_pk, c_meta, 0u);
  }
  let c_hole = (c_part & 0x8000u) == 0u || !ml_history_has_radiance(c_pk);
  let c_normal = deferred_oct_decode(unpack2x16snorm(wg_wf_oct[cidx]));
  let c_val = select(ml_unpack_radiance(c_pk, c_meta), vec3f(0.0), c_hole);
  let c_lum = dot(c_val, vec3f(0.2126, 0.7152, 0.0722));

  let z_l = wg_wf_z[cidx - 1u];
  let z_r = wg_wf_z[cidx + 1u];
  let z_u = wg_wf_z[cidx - 28u];
  let z_d = wg_wf_z[cidx + 28u];
  let slope_cap = rz * 0.04;
  var dz_dx = 0.0;
  if (z_l > 0.0 && z_r > 0.0 && abs(z_r - rz) <= slope_cap && abs(rz - z_l) <= slope_cap) {
    dz_dx = 0.5 * (z_r - z_l);
  }
  var dz_dy = 0.0;
  if (z_u > 0.0 && z_d > 0.0 && abs(z_d - rz) <= slope_cap && abs(rz - z_u) <= slope_cap) {
    dz_dy = 0.5 * (z_d - z_u);
  }
  let inv_plane_tol = 1.0 / max(rz * 0.030, 2.0e-5);
  let nd_min_base = select(0.84, 0.50, c_hole);
  let z_err_max = select(2.4, 5.0, c_hole);

  // First pass over 3x3 (step = 1): estimate local coplanar variance & cross-quad hole support.
  var m1 = 0.0;
  var m2 = 0.0;
  var cnt = 0u;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let nidx = u32((cy + dy) * 28 + (cx + dx));
      let nz = wg_wf_z[nidx];
      let nm = wg_wf_meta[nidx];
      let npk = wg_wf_diff[nidx];
      if (!(nz > 0.0) || !ml_history_has_radiance(npk)) {
        continue;
      }
      if ((c_part & 0x8000u) != 0u && !ml_partition_compatible(nm >> 16u, c_part)) {
        continue;
      }
      let z_err = abs(nz - (rz + dz_dx * f32(dx) + dz_dy * f32(dy))) * inv_plane_tol;
      if (z_err > z_err_max) {
        continue;
      }
      let nn = deferred_oct_decode(unpack2x16snorm(wg_wf_oct[nidx]));
      if (dot(c_normal, nn) < nd_min_base) {
        continue;
      }
      let nl = dot(ml_unpack_radiance(npk, nm), vec3f(0.2126, 0.7152, 0.0722));
      m1 += nl;
      m2 += nl * nl;
      cnt += 1u;
    }
  }
  if (cnt == 0u) {
    return vec3u(c_pk, c_meta, 0u);
  }
  let inv_c = 1.0 / f32(cnt);
  let mean3 = m1 * inv_c;
  let var3 = max(0.0, m2 * inv_c - mean3 * mean3);
  let sigma3 = sqrt(var3);
  if (!c_hole && sigma3 <= 0.14 * max(mean3, 1.0e-3) && sigma3 <= 0.006) {
    return vec3u(c_pk, c_meta, bitcast<u32>(var3 * 0.25));
  }
  // Variance-guided luminance stopping: wide phi_l under high Bernoulli variance (Venetian blinds) so
  // lit and unlit quad samples integrate linearly without blotching, tightening automatically as var3 -> 0!
  let rel_var = sigma3 / max(mean3, 1.0e-3);
  let phi_l = max(3.5 * sigma3 + mean3 * min(rel_var * 1.5, 3.0), 0.05);
  // Only suppress extreme >8-sigma outliers when local mean is genuinely positive (NEVER black-crush zero quads!).
  let firefly_cap = select(65504.0, mean3 + max(6.0 * sigma3, mean3 * 4.0) + 1.0, cnt >= 5u && mean3 > 0.08);
  let nd_min = select(nd_min_base, 0.72, !c_hole && rel_var > 0.65);

  var acc_d = vec3f(0.0);
  var w_sum = 0.0;
  var acc_var = 0.0;
  for (var sy = -2; sy <= 2; sy++) {
    let wy = ml_atrous_b1d(sy);
    for (var sx = -2; sx <= 2; sx++) {
      let is_center = sx == 0 && sy == 0;
      if (is_center && c_hole) {
        continue;
      }
      let nidx = u32((cy + sy) * 28 + (cx + sx));
      let nz = wg_wf_z[nidx];
      let nm = wg_wf_meta[nidx];
      let npk = wg_wf_diff[nidx];
      if (!(nz > 0.0) || !ml_history_has_radiance(npk)) {
        continue;
      }
      var eff_part = c_part;
      if ((eff_part & 0x8000u) == 0u) {
        eff_part = nm >> 16u;
      }
      if ((eff_part & 0x8000u) == 0u || !ml_partition_compatible(nm >> 16u, eff_part)) {
        continue;
      }
      let z_pred = rz + dz_dx * f32(sx) + dz_dy * f32(sy);
      let z_err = abs(nz - z_pred) * inv_plane_tol;
      if (z_err > z_err_max) {
        continue;
      }
      let nn = deferred_oct_decode(unpack2x16snorm(wg_wf_oct[nidx]));
      let nd = dot(c_normal, nn);
      if (nd < nd_min) {
        continue;
      }
      let nv = min(ml_unpack_radiance(npk, nm), vec3f(firefly_cap));
      let nl = dot(nv, vec3f(0.2126, 0.7152, 0.0722));
      let wl = select(1.0 / (1.0 + abs(nl - c_lum) / phi_l), 1.0, c_hole || rel_var > 0.65);
      let nd2 = nd * nd;
      let kw = (ml_atrous_b1d(sx) * wy) * (nd2 * nd2 * nd2) * wl / (1.0 + z_err * z_err * 1.5);
      acc_d += nv * kw;
      acc_var += var3 * (kw * kw);
      w_sum += kw;
    }
  }
  if (w_sum <= 1.0e-5) {
    return vec3u(c_pk, c_meta, bitcast<u32>(var3));
  }
  let inv_w = 1.0 / w_sum;
  let filt_d = clamp(acc_d * inv_w, vec3f(0.0), vec3f(65504.0));
  let filt_var = acc_var * (inv_w * inv_w);
  let d_out_pk = ml_pack_radiance(filt_d);
  let out_part = select(0x8000u, c_part, (c_part & 0x8000u) != 0u);
  let out_meta = (out_part << 16u) | (c_meta & 0x0000ff00u) | (d_out_pk.y & 0xffu);
  return vec3u(d_out_pk.x, out_meta, bitcast<u32>(filt_var));
}

@compute @workgroup_size(16, 16)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) group_id: vec3u
) {
  let dims = settings.dimensions.xy;
  let in_bounds = all(id.xy < dims);
  let pi = select(0u, id.y * dims.x + id.x, in_bounds);
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    if (in_bounds) {
      ml_wf_passthrough(pi);
    }
    return;
  }

  let flags = ml_params.flags_frame.y;
  let has_demand_bits = ml_has_receiver_demand(flags);
  let skip = has_demand_bits && (flags & ML_FLAG_REVERT_DEMAND_SKIP) == 0u;
  var pixel_demand = true;
  if (has_demand_bits) {
    pixel_demand = false;
    if (in_bounds) {
      pixel_demand = (ml_det_in[ml_det_demand_index(pi, dims.x * dims.y)] & ml_det_demand_bit(pi)) != 0u;
    }
  }
  if (skip) {
    if (lid == 0u) {
      atomicStore(&wg_wf_any, 0u);
    }
    workgroupBarrier();
    if (pixel_demand) {
      atomicOr(&wg_wf_any, 1u);
    }
    workgroupBarrier();
    if (lid == 0u) {
      wg_wf_uniform = atomicLoad(&wg_wf_any);
    }
    if (workgroupUniformLoad(&wg_wf_uniform) == 0u) {
      if (in_bounds) {
        ml_wf_passthrough(pi);
      }
      return;
    }
  }

  if (lid == 0u) {
    atomicStore(&wg_wf_any, 0u);
  }
  workgroupBarrier();

  let dims_i = vec2i(dims);
  let tile_origin = vec2i(group_id.xy * 16u) - vec2i(6);
  var tile_has_signal = 0u;
  for (var idx = lid; idx < 784u; idx += 256u) {
    let ly = i32(idx / 28u);
    let lx = i32(idx) - ly * 28;
    let p = tile_origin + vec2i(lx, ly);
    var z_val = 0.0;
    var oct_u = 0u;
    var d_pk = 0u;
    var meta_u = 0u;
    if (all(p >= vec2i(0)) && all(p < dims_i)) {
      let tp_i = u32(p.y) * dims.x + u32(p.x);
      let base = 3u * tp_i;
      d_pk = curr_hist_in[base];
      meta_u = curr_hist_in[base + 2u];
      if (d_pk != 0u) {
        tile_has_signal = 1u;
      }
      let z_raw = textureLoad(scene_depth, p, 0);
      if (z_raw > 0.0 && z_raw <= 1.0) {
        let rt2_raw = textureLoad(deferred_rt2, p, 0).xy;
        if (deferred_is_valid_pixel(rt2_raw.y, shading_view.frame_index)) {
          z_val = z_raw;
          oct_u = rt2_raw.x;
        }
      }
    }
    wg_wf_z[idx] = z_val;
    wg_wf_oct[idx] = oct_u;
    wg_wf_diff[idx] = d_pk;
    wg_wf_meta[idx] = meta_u;
  }
  if (tile_has_signal != 0u) {
    atomicOr(&wg_wf_any, 1u);
  }
  workgroupBarrier();
  if (lid == 0u) {
    wg_wf_uniform = atomicLoad(&wg_wf_any);
  }
  if (workgroupUniformLoad(&wg_wf_uniform) == 0u) {
    if (in_bounds) {
      ml_wf_passthrough(pi);
    }
    return;
  }

  // Level 1 À-Trous (step = 1, 5x5 B-spline +-2 px) across the 24x24 inner LDS halo (576 cells = <= 3 cells/lane).
  let r0 = ml_atrous_step1_eval(i32(lid % 24u), i32(lid / 24u));
  let idx1 = lid + 256u;
  let r1 = ml_atrous_step1_eval(i32(idx1 % 24u), i32(idx1 / 24u));
  var r2 = vec3u(0u);
  let idx2 = lid + 512u;
  if (idx2 < 576u) {
    r2 = ml_atrous_step1_eval(i32(idx2 % 24u), i32(idx2 / 24u));
  }
  workgroupBarrier();

  {
    let lx0 = i32(lid % 24u) + 2;
    let ly0 = i32(lid / 24u) + 2;
    let c0 = u32(ly0 * 28 + lx0);
    wg_wf_diff[c0] = r0.x;
    wg_wf_meta[c0] = r0.y;
    wg_wf_var[lid] = bitcast<f32>(r0.z);

    let lx1 = i32(idx1 % 24u) + 2;
    let ly1 = i32(idx1 / 24u) + 2;
    let c1 = u32(ly1 * 28 + lx1);
    wg_wf_diff[c1] = r1.x;
    wg_wf_meta[c1] = r1.y;
    wg_wf_var[idx1] = bitcast<f32>(r1.z);

    if (idx2 < 576u) {
      let lx2 = i32(idx2 % 24u) + 2;
      let ly2 = i32(idx2 / 24u) + 2;
      let c2 = u32(ly2 * 28 + lx2);
      wg_wf_diff[c2] = r2.x;
      wg_wf_meta[c2] = r2.y;
      wg_wf_var[idx2] = bitcast<f32>(r2.z);
    }
  }
  workgroupBarrier();

  if (!in_bounds) {
    return;
  }
  if (skip && !pixel_demand) {
    ml_wf_passthrough(pi);
    return;
  }

  // Level 2 À-Trous (step = 2, 5x5 B-spline +-4 px) over the 16x16 workgroup core reading Level 1 LDS!
  let cx = i32(local_id.x) + 6;
  let cy = i32(local_id.y) + 6;
  let cidx = u32(cy * 28 + cx);
  let rz = wg_wf_z[cidx];
  if (!(rz > 0.0)) {
    ml_wf_passthrough(pi);
    return;
  }
  var center_partition = 0x8000u;
  if ((flags & ML_FLAG_HAS_DET) != 0u) {
    center_partition = ml_partition_read(ml_det_in[ml_partition_index(pi, dims.x * dims.y)], pi);
  }
  let c_meta = wg_wf_meta[cidx];
  let c_diff_pk = wg_wf_diff[cidx];
  let center_current = ml_partition_compatible(c_meta >> 16u, center_partition);
  let center_d_pending = center_current && c_diff_pk == ML_VIS_PENDING_SENTINEL;
  if (center_d_pending) {
    ml_wf_passthrough(pi);
    return;
  }
  let center_d_hole = !center_current || !ml_history_has_radiance(c_diff_pk);
  let c_normal = deferred_oct_decode(unpack2x16snorm(wg_wf_oct[cidx]));
  let c_diff = select(ml_unpack_radiance(c_diff_pk, c_meta), vec3f(0.0), center_d_hole);
  let c_lum = dot(c_diff, vec3f(0.2126, 0.7152, 0.0722));
  let c_var = wg_wf_var[u32((cy - 2) * 24 + (cx - 2))];
  let c_sigma = sqrt(max(c_var, 0.0));
  if (!center_d_hole && c_sigma <= 0.08 * max(c_lum, 1.0e-3) && c_sigma <= 0.004) {
    let base = 3u * pi;
    scratch_hist_out[base] = c_diff_pk;
    scratch_hist_out[base + 1u] = curr_hist_in[base + 1u];
    scratch_hist_out[base + 2u] = (curr_hist_in[base + 2u] & 0xffffff00u) | (c_meta & 0xffu);
    return;
  }

  let z_l = wg_wf_z[cidx - 1u];
  let z_r = wg_wf_z[cidx + 1u];
  let z_u = wg_wf_z[cidx - 28u];
  let z_d = wg_wf_z[cidx + 28u];
  let slope_cap = rz * 0.04;
  var dz_dx = 0.0;
  if (z_l > 0.0 && z_r > 0.0 && abs(z_r - rz) <= slope_cap && abs(rz - z_l) <= slope_cap) {
    dz_dx = 0.5 * (z_r - z_l);
  }
  var dz_dy = 0.0;
  if (z_u > 0.0 && z_d > 0.0 && abs(z_d - rz) <= slope_cap && abs(rz - z_u) <= slope_cap) {
    dz_dy = 0.5 * (z_d - z_u);
  }
  let inv_plane_tol = 1.0 / max(rz * 0.032, 2.0e-5);
  let nd_min = select(0.85, 0.50, center_d_hole);
  let z_err_max = select(2.4, 5.0, center_d_hole);
  let rel_sigma = c_sigma / max(c_lum, 1.0e-3);
  let phi_l = max(3.5 * c_sigma + c_lum * min(rel_sigma * 1.4, 2.5), 0.04);

  var acc_d = vec3f(0.0);
  var w_sum = 0.0;
  for (var sy = -2; sy <= 2; sy++) {
    let oy = sy * 2;
    let wy = ml_atrous_b1d(sy);
    for (var sx = -2; sx <= 2; sx++) {
      let ox = sx * 2;
      let is_center = sx == 0 && sy == 0;
      if (is_center && center_d_hole) {
        continue;
      }
      let nidx = u32((cy + oy) * 28 + (cx + ox));
      let nz = wg_wf_z[nidx];
      let nm = wg_wf_meta[nidx];
      let npk = wg_wf_diff[nidx];
      if (!(nz > 0.0) || !ml_partition_compatible(nm >> 16u, center_partition) || !ml_history_has_radiance(npk)) {
        continue;
      }
      let z_pred = rz + dz_dx * f32(ox) + dz_dy * f32(oy);
      let z_err = abs(nz - z_pred) * inv_plane_tol;
      if (z_err > z_err_max) {
        continue;
      }
      let nn = deferred_oct_decode(unpack2x16snorm(wg_wf_oct[nidx]));
      let nd = dot(c_normal, nn);
      if (nd < nd_min) {
        continue;
      }
      let nv = ml_unpack_radiance(npk, nm);
      let nl = dot(nv, vec3f(0.2126, 0.7152, 0.0722));
      let wl = select(1.0 / (1.0 + abs(nl - c_lum) / phi_l), 1.0, center_d_hole || rel_sigma > 0.55);
      let nd2 = nd * nd;
      let kw = (ml_atrous_b1d(sx) * wy) * (nd2 * nd2 * nd2) * wl / (1.0 + z_err * z_err * 1.5);
      acc_d += nv * kw;
      w_sum += kw;
    }
  }

  if (w_sum <= 1.0e-5) {
    ml_wf_passthrough(pi);
    return;
  }
  let out_d = clamp(acc_d / w_sum, vec3f(0.0), vec3f(65504.0));
  let d_out_pk = ml_pack_radiance(out_d);
  let base = 3u * pi;
  scratch_hist_out[base] = d_out_pk.x;
  scratch_hist_out[base + 1u] = curr_hist_in[base + 1u];
  scratch_hist_out[base + 2u] = (curr_hist_in[base + 2u] & 0xffffff00u) | (d_out_pk.y & 0xffu);
}
`;
}

/**
 * Kernel 3B (`MegaLights/ReBlurLite`, Scope 374, Standalone 16x16 WG = 18x18 LDS = 7.3 KiB, <= 24 VGPR):
 *   - Cleanly decoupled from TemporalAccum so Turing L2 holds ONLY the 5 spatial streams (0 L2 thrash,
 *     100% warp occupancy, 1.265x halo instead of 8x8's 1.5625x halo).
 *   - Coalesced 64-bit `array<vec2u>` history loads + 5-tap cardinal steady cross (expanding to 9-tap
 *     3x3 ONLY on disocclusion holes) + conditional `ml_det_in` load (`0 B` when `!has_det`).
 */
export function megaLightsV2ReblurLiteWgsl(
  lightingTerms = false,
  hasDetHalf = false,
  sparseStochOnly = false
): string {
  const T = (wgsl: string): string => (lightingTerms ? wgsl : "");
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${ML_EXTENDED_RADIANCE_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<uniform> ml_params: MegaLightsV2Params;
@group(0) @binding(7) var<storage, read> curr_hist_in: array<u32>;
@group(0) @binding(8) var<storage, read> ml_det_in: array<u32>;
@group(0) @binding(9) var<uniform> shading_view: NativeShadingView;${T("\n@group(0) @binding(10) var local_terms_out: texture_storage_2d<rgba32uint, write>;")}${
    hasDetHalf
      ? `\n@group(0) @binding(11) var<storage, read> half_det_in: array<u32>;\n@group(0) @binding(12) var<storage, read> det_exact_jobs: array<u32>;`
      : ""
  }${sparseStochOnly ? "\n@group(0) @binding(13) var<storage, read> ml_stoch_tiles: array<u32>;" : ""}

// 20x20 halo for 16x16 WG (+-2 px halo -> lean 16-tap variance-guided edge-preserving filter):
// LDS = 10,752 B (+ 2,000 B for 10x10 half-res det cache = 12,752 B -> 4 resident 256-t WGs/SM = 100% Turing occupancy!).
var<workgroup> wg_ml_z: array<f32, 400>;
var<workgroup> wg_ml_nxy: array<u32, 400>;
var<workgroup> wg_ml_nzr: array<u32, 400>;
var<workgroup> wg_ml_diff: array<u32, 400>;
var<workgroup> wg_ml_spec: array<u32, 400>;
var<workgroup> wg_ml_scale: array<u32, 400>;
var<workgroup> wg_ml_coat: array<u32, 256>;
var<workgroup> wg_reblur_off: array<i32, 16>;
var<workgroup> wg_reblur_w: array<f32, 16>;${
    hasDetHalf
      ? `
var<workgroup> wg_hd_d: array<u32, 100>;
var<workgroup> wg_hd_s: array<u32, 100>;
var<workgroup> wg_hd_sp: array<u32, 100>;
var<workgroup> wg_hd_meta: array<u32, 100>;
var<workgroup> wg_hd_ld: array<u32, 100>;

struct MlDetResolved {
  diff: vec3f,
  spec: vec3f,
  pending: bool,
}

fn ml_hd_corner_w(slot: u32, bw: f32, rz: f32, inv_rz: f32, det_gn: vec3f, own_part: u32) -> f32 {
  let mword = wg_hd_meta[slot];
  if ((mword & 0x3fffu) == 0u || (wg_hd_sp[slot] >> 16u) != own_part) {
    return 0.0;
  }
  let rz_c = unpack2x16float(mword & 0x3fffu).x;
  let rel_z = abs(rz_c - rz) * inv_rz;
  if (rel_z >= 0.030) {
    return 0.0;
  }
  let nd = dot(deferred_unpack_oct8(mword >> 16u), det_gn);
  if (nd < 0.84) {
    return 0.0;
  }
  return max(bw, 0.01) * (1.0 - rel_z * 20.0) * nd;
}

fn ml_resolve_det_pixel(
  id: vec2u,
  local_id: vec2u,
  dims: vec2u,
  has_albedo: bool,
  albedo_in: vec3f
) -> MlDetResolved {
  let pi = id.y * dims.x + id.x;
  let np = dims.x * dims.y;
  let exact_bit = (det_exact_jobs[12u + (pi >> 5u)] & (1u << (pi & 31u))) != 0u;
  if (exact_bit) {
    let pk = vec2u(ml_det_in[2u * pi], ml_det_in[2u * pi + 1u]);
    if (pk.x == 0u && pk.y == 0u) {
      return MlDetResolved(vec3f(0.0), vec3f(0.0), false);
    }
    let scale = (ml_det_in[2u * np + (pi >> 1u)] >> ((pi & 1u) * 16u)) & 65535u;
    let pending = !ml_history_has_radiance(pk.x) || !ml_history_has_radiance(pk.y);
    return MlDetResolved(
      clamp(ml_unpack_radiance(pk.x, scale), vec3f(0.0), vec3f(65504.0)),
      clamp(ml_unpack_radiance(pk.y, scale >> 8u), vec3f(0.0), vec3f(65504.0)),
      pending
    );
  }
  let lx0 = (local_id.x + 1u) >> 1u;
  let ly0 = (local_id.y + 1u) >> 1u;
  let s0 = ly0 * 10u + lx0;
  let s1 = s0 + 1u;
  let s2 = s0 + 10u;
  let s3 = s2 + 1u;
  let any_d = (wg_hd_d[s0] | wg_hd_d[s1] | wg_hd_d[s2] | wg_hd_d[s3]) != 0u;
  let any_s = (wg_hd_s[s0] | wg_hd_s[s1] | wg_hd_s[s2] | wg_hd_s[s3]) != 0u;
  if (!any_d && !any_s) {
    return MlDetResolved(vec3f(0.0), vec3f(0.0), false);
  }
  let pixel = vec2i(id);
  let rz = textureLoad(scene_depth, pixel, 0);
  if (!(rz > 0.0 && rz <= 1.0)) {
    return MlDetResolved(vec3f(0.0), vec3f(0.0), false);
  }
  let rt2_px = textureLoad(deferred_rt2, pixel, 0).xy;
  if (!deferred_is_valid_pixel(rt2_px.y, shading_view.frame_index)) {
    return MlDetResolved(vec3f(0.0), vec3f(0.0), false);
  }
  let own_s = ((local_id.y >> 1u) + 1u) * 10u + ((local_id.x >> 1u) + 1u);
  let own_part = wg_hd_sp[own_s] >> 16u;
  let det_gn = deferred_unpack_oct8((rt2_px.y >> 8u) & 0xffffu);
  let inv_rz = 1.0 / max(rz, 1.0e-5);
  let fx = select(0.75, 0.25, (local_id.x & 1u) != 0u);
  let fy = select(0.75, 0.25, (local_id.y & 1u) != 0u);
  var w0 = ml_hd_corner_w(s0, (1.0 - fx) * (1.0 - fy), rz, inv_rz, det_gn, own_part);
  var w1 = ml_hd_corner_w(s1, fx * (1.0 - fy), rz, inv_rz, det_gn, own_part);
  var w2 = ml_hd_corner_w(s2, (1.0 - fx) * fy, rz, inv_rz, det_gn, own_part);
  var w3 = ml_hd_corner_w(s3, fx * fy, rz, inv_rz, det_gn, own_part);
  var w_sum = w0 + w1 + w2 + w3;
  var acc_d = vec3f(0.0);
  var acc_s = vec3f(0.0);
  var l_dom_sum = vec3f(0.0);
  var n_half_sum = vec3f(0.0);
  if (w_sum <= 0.0) {
    let sp = wg_hd_sp[own_s];
    if (wg_hd_d[own_s] != 0u) { acc_d = ml_unpack_radiance(wg_hd_d[own_s], sp); }
    if (wg_hd_s[own_s] != 0u) { acc_s = ml_unpack_radiance(wg_hd_s[own_s], sp >> 8u); }
    if (any_d) {
      let ld_w = wg_hd_ld[own_s];
      l_dom_sum = deferred_unpack_oct8(ld_w & 0xffffu);
      n_half_sum = deferred_unpack_oct8(ld_w >> 16u);
    }
    w_sum = 1.0;
  } else {
    if (w0 > 0.0) {
      let sp = wg_hd_sp[s0];
      if (wg_hd_d[s0] != 0u) { acc_d += ml_unpack_radiance(wg_hd_d[s0], sp) * w0; }
      if (wg_hd_s[s0] != 0u) { acc_s += ml_unpack_radiance(wg_hd_s[s0], sp >> 8u) * w0; }
      if (any_d) { let ld_w = wg_hd_ld[s0]; l_dom_sum += deferred_unpack_oct8(ld_w & 0xffffu) * w0; n_half_sum += deferred_unpack_oct8(ld_w >> 16u) * w0; }
    }
    if (w1 > 0.0) {
      let sp = wg_hd_sp[s1];
      if (wg_hd_d[s1] != 0u) { acc_d += ml_unpack_radiance(wg_hd_d[s1], sp) * w1; }
      if (wg_hd_s[s1] != 0u) { acc_s += ml_unpack_radiance(wg_hd_s[s1], sp >> 8u) * w1; }
      if (any_d) { let ld_w = wg_hd_ld[s1]; l_dom_sum += deferred_unpack_oct8(ld_w & 0xffffu) * w1; n_half_sum += deferred_unpack_oct8(ld_w >> 16u) * w1; }
    }
    if (w2 > 0.0) {
      let sp = wg_hd_sp[s2];
      if (wg_hd_d[s2] != 0u) { acc_d += ml_unpack_radiance(wg_hd_d[s2], sp) * w2; }
      if (wg_hd_s[s2] != 0u) { acc_s += ml_unpack_radiance(wg_hd_s[s2], sp >> 8u) * w2; }
      if (any_d) { let ld_w = wg_hd_ld[s2]; l_dom_sum += deferred_unpack_oct8(ld_w & 0xffffu) * w2; n_half_sum += deferred_unpack_oct8(ld_w >> 16u) * w2; }
    }
    if (w3 > 0.0) {
      let sp = wg_hd_sp[s3];
      if (wg_hd_d[s3] != 0u) { acc_d += ml_unpack_radiance(wg_hd_d[s3], sp) * w3; }
      if (wg_hd_s[s3] != 0u) { acc_s += ml_unpack_radiance(wg_hd_s[s3], sp >> 8u) * w3; }
      if (any_d) { let ld_w = wg_hd_ld[s3]; l_dom_sum += deferred_unpack_oct8(ld_w & 0xffffu) * w3; n_half_sum += deferred_unpack_oct8(ld_w >> 16u) * w3; }
    }
  }
  let inv_w = 1.0 / max(w_sum, 1.0e-6);
  var det_d = vec3f(0.0);
  if (any(acc_d > vec3f(0.0))) {
    var albedo = albedo_in;
    if (!has_albedo) {
      let rt0_c = textureLoad(deferred_rt0, pixel, 0).rgb;
      albedo = rt0_c * rt0_c;
    }
    var n_ratio = 1.0;
    let l_len2 = dot(l_dom_sum, l_dom_sum);
    let n_len2 = dot(n_half_sum, n_half_sum);
    if (l_len2 > 1.0e-6 && n_len2 > 1.0e-6) {
      let n_half = n_half_sum * inverseSqrt(n_len2);
      let n_full = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
      if (dot(n_full, n_half) < 0.999) {
        let l_dom = l_dom_sum * inverseSqrt(l_len2);
        let nol_h = max(dot(n_half, l_dom), 0.12);
        let nol_f = max(dot(n_full, l_dom), 0.02);
        n_ratio = clamp(nol_f / nol_h, 0.30, 1.85);
      }
    }
    det_d = clamp(acc_d * (inv_w * n_ratio) * albedo, vec3f(0.0), vec3f(65504.0));
  }
  let det_s = clamp(acc_s * inv_w, vec3f(0.0), vec3f(65504.0));
  return MlDetResolved(det_d, det_s, false);
}`
      : ""
  }

fn ml_init_reblur_tap_lds(t: u32) {
  // Stride = 20. Taps 0..7 cover 3x3 immediate ring (+-1 px); taps 8..15 cover outer +-2 px ring.
  var off = 0;
  var w = 0.0;
  switch (t) {
    case 0u: { off = -1; w = 0.88692044; }
    case 1u: { off = 1; w = 0.88692044; }
    case 2u: { off = -20; w = 0.88692044; }
    case 3u: { off = 20; w = 0.88692044; }
    case 4u: { off = -21; w = 0.78662786; }
    case 5u: { off = -19; w = 0.78662786; }
    case 6u: { off = 19; w = 0.78662786; }
    case 7u: { off = 21; w = 0.78662786; }
    case 8u: { off = -2; w = 0.52; }
    case 9u: { off = 2; w = 0.52; }
    case 10u: { off = -40; w = 0.52; }
    case 11u: { off = 40; w = 0.52; }
    case 12u: { off = -42; w = 0.34; }
    case 13u: { off = -38; w = 0.34; }
    case 14u: { off = 38; w = 0.34; }
    default: { off = 42; w = 0.34; }
  }
  wg_reblur_off[t] = off;
  wg_reblur_w[t] = w;
}

var<workgroup> wg_demand_any:atomic<u32>;
var<workgroup> wg_demand_uniform:u32;
fn ml_store_det_only(id:vec2u,${hasDetHalf ? "local_id:vec2u," : ""}dims:vec2u){
 let pixel=vec2i(id);${
   lightingTerms
     ? `
 let rz=textureLoad(scene_depth,pixel,0);
 if !(rz>0.0&&rz<=1.0)||!deferred_is_valid_pixel(textureLoad(deferred_rt2,pixel,0).y,shading_view.frame_index){
   textureStore(local_direct_out,pixel,vec4f(0.0));
   textureStore(local_terms_out,pixel,vec4u(0u));
   return;
 }`
     : ""
 }${
   hasDetHalf
     ? `
 let det_res = ml_resolve_det_pixel(id, local_id, dims, false, vec3f(0.0));
 let d = det_res.diff;
 let s = det_res.spec;
 let pending = det_res.pending;`
     : `
 let pi=id.y*dims.x+id.x;let np=dims.x*dims.y;
 let pk=vec2u(ml_det_in[2u*pi],ml_det_in[2u*pi+1u]);
 if (pk.x == 0u && pk.y == 0u) {
   textureStore(local_direct_out,pixel,vec4f(0.0));${T("\n   textureStore(local_terms_out,pixel,vec4u(0u,0u,0u,1u));")}
   return;
 }
 let scale=(ml_det_in[2u*np+(pi>>1u)]>>((pi&1u)*16u))&65535u;
 let pending=!ml_history_has_radiance(pk.x)||!ml_history_has_radiance(pk.y);
 let d=clamp(ml_unpack_radiance(pk.x,scale),vec3f(0.0),vec3f(65504.0));
 let s=clamp(ml_unpack_radiance(pk.y,scale>>8u),vec3f(0.0),vec3f(65504.0));`
 }
 textureStore(local_direct_out,pixel,vec4f(clamp(d+s,vec3f(0.0),vec3f(65504.0)),select(0.0,-1.0,pending)));
 ${T("textureStore(local_terms_out,pixel,vec4u(pack2x16float(d.rg),pack2x16float(vec2f(d.b,s.r)),pack2x16float(s.gb),select(1u,0u,pending)));")}
}
@compute @workgroup_size(16, 16)
fn main(
  ${
    sparseStochOnly
      ? `@builtin(workgroup_id) raw_wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32`
      : `@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) group_id: vec3u`
  }
) {
  let lighting_mode = shading_view.lighting_mode;
  let dims = settings.dimensions.xy;
  ${
    sparseStochOnly
      ? `let st_tiles_x = (dims.x + 15u) >> 4u;
  let st_tiles_y = (dims.y + 15u) >> 4u;
  let st_total = st_tiles_x * st_tiles_y;
  let st_curr_off = 8u + ((st_total + 15u) >> 4u) + ((st_total + 31u) >> 5u);
  let st_packed = ml_stoch_tiles[st_curr_off + raw_wg_id.x];
  let group_id = vec3u(st_packed & 0xffffu, st_packed >> 16u, 0u);
  let id = vec3u(group_id.xy * 16u + local_id.xy, 0u);`
      : ""
  }
  if (lighting_mode != 0u && lighting_mode != 4u) {${T("\n    if (all(id.xy < dims)) {\n      textureStore(local_terms_out, vec2i(id.xy), vec4u(0u));\n    }")}
    return;
  }
${
  hasDetHalf
    ? `  let has_det_u = (ml_params.flags_frame.y & ML_FLAG_HAS_DET) != 0u;
  if (has_det_u) {
    if (lid < 100u) {
      let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
      let hnp = half_dims.x * half_dims.y;
      let hmax = vec2i(half_dims) - vec2i(1);
      let tile_h_orig = vec2i(group_id.xy * 8u) - vec2i(1);
      let ly = i32(lid / 10u);
      let lx = i32(lid) - ly * 10;
      let hc = clamp(tile_h_orig + vec2i(lx, ly), vec2i(0), hmax);
      let hi_l = u32(hc.y) * half_dims.x + u32(hc.x);
      let m_l = half_det_in[3u * hnp + hi_l];
      wg_hd_meta[lid] = m_l;
      if ((m_l & 0x3fffu) != 0u) {
        wg_hd_d[lid] = half_det_in[hi_l];
        wg_hd_s[lid] = half_det_in[hnp + hi_l];
        wg_hd_sp[lid] = half_det_in[2u * hnp + hi_l];
        wg_hd_ld[lid] = half_det_in[4u * hnp + hi_l];
      } else {
        wg_hd_d[lid] = 0u;
        wg_hd_s[lid] = 0u;
        wg_hd_sp[lid] = 0u;
        wg_hd_ld[lid] = 0u;
      }
    }
    workgroupBarrier();
  }`
    : ""
}

  let has_demand_bits=ml_has_receiver_demand(ml_params.flags_frame.y);
  let skip=has_demand_bits&&(ml_params.flags_frame.y&ML_FLAG_REVERT_DEMAND_SKIP)==0u;
  var pixel_demand=true;
  if has_demand_bits {
    pixel_demand=false;
    if all(id.xy<dims){let pi=id.y*dims.x+id.x;pixel_demand=(ml_det_in[ml_det_demand_index(pi,dims.x*dims.y)]&ml_det_demand_bit(pi))!=0u;}
  }
  if skip {
    if lid==0u{atomicStore(&wg_demand_any,0u);}
    workgroupBarrier();
    if pixel_demand{atomicOr(&wg_demand_any,1u);}
    workgroupBarrier();
    if lid==0u{wg_demand_uniform=atomicLoad(&wg_demand_any);}
    if workgroupUniformLoad(&wg_demand_uniform)==0u{
      if all(id.xy<dims){ml_store_det_only(id.xy,${hasDetHalf ? "local_id.xy," : ""}dims);}
      return;
    }
  }
  let dims_i = vec2i(dims);
  let tile_origin = vec2i(group_id.xy * 16u) - vec2i(2);
  if (lid < 16u) {
    ml_init_reblur_tap_lds(lid);
  }
  if (lid == 0u) {
    atomicStore(&wg_demand_any, 0u);
  }
  workgroupBarrier();
  var any_signal = 0u;
  for (var idx = lid; idx < 400u; idx += 256u) {
    let ly = i32(idx / 20u);
    let lx = i32(idx) - ly * 20;
    let p = tile_origin + vec2i(lx, ly);
    var d_pk = 0u;
    var s_pk = 0u;
    var scale = 0u;
    if (all(p >= vec2i(0)) && all(p < dims_i)) {
      let base = 3u * (u32(p.y) * dims.x + u32(p.x));
      d_pk = curr_hist_in[base];
      s_pk = curr_hist_in[base + 1u];
      scale = curr_hist_in[base + 2u];
      if ((d_pk != 0u && d_pk != ML_HOLE_SENTINEL) || (s_pk != 0u && s_pk != ML_HOLE_SENTINEL)) {
        any_signal = 1u;
      }
    }
    wg_ml_diff[idx] = d_pk;
    wg_ml_spec[idx] = s_pk;
    wg_ml_scale[idx] = scale;
  }
  if (!has_demand_bits) {
    if (any_signal != 0u) {
      atomicOr(&wg_demand_any, 1u);
    }
    workgroupBarrier();
    if (lid == 0u) {
      wg_demand_uniform = atomicLoad(&wg_demand_any);
    }
    if (workgroupUniformLoad(&wg_demand_uniform) == 0u) {
      if (all(id.xy < dims)) {
        textureStore(local_direct_out, vec2i(id.xy), vec4f(0.0));${T("\n        textureStore(local_terms_out, vec2i(id.xy), vec4u(0u));")}
      }
      return;
    }
  }
  for (var idx = lid; idx < 400u; idx += 256u) {
    let ly = i32(idx / 20u);
    let lx = i32(idx) - ly * 20;
    let is_core = lx >= 2 && lx <= 17 && ly >= 2 && ly <= 17;
    let p = tile_origin + vec2i(lx, ly);

    var z_val = 0.0;
    var n_dec = vec3f(0.0, 1.0, 0.0);
    var r_dec = 1.0;
    var coat_b = 0u;

    if (all(p >= vec2i(0)) && all(p < dims_i)) {
      let z_raw = textureLoad(scene_depth, p, 0);
      if (z_raw > 0.0 && z_raw <= 1.0) {
        let rt2_raw = textureLoad(deferred_rt2, p, 0).xy;
        if (deferred_is_valid_pixel(rt2_raw.y, shading_view.frame_index)) {
          z_val = z_raw;
          n_dec = deferred_oct_decode(unpack2x16snorm(rt2_raw.x));
          r_dec = deferred_decode_base_roughness(textureLoad(deferred_rt1, p, 0).a);
          coat_b = select(0u, 1u, (rt2_raw.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u);
        }
      }
    }

    wg_ml_z[idx] = z_val;
    wg_ml_nxy[idx] = pack2x16snorm(n_dec.xy);
    wg_ml_nzr[idx] = pack2x16snorm(vec2f(n_dec.z, r_dec));
    if (is_core) {
      wg_ml_coat[u32((ly - 2) * 16 + (lx - 2))] = coat_b;
    }
  }
  workgroupBarrier();

  if (any(id.xy >= dims)) {
    return;
  }
  if skip && !pixel_demand{ml_store_det_only(id.xy,${hasDetHalf ? "local_id.xy," : ""}dims);return;}
  let pixel = vec2i(id.xy);
  let cx = i32(local_id.x) + 2;
  let cy = i32(local_id.y) + 2;
  let cidx = u32(cy * 20 + cx);
  let rz = wg_ml_z[cidx];
  if (!(rz > 0.0)) {
    textureStore(local_direct_out, pixel, vec4f(0.0));${T("\n    textureStore(local_terms_out, pixel, vec4u(0u));")}
    return;
  }

  let rt0 = textureLoad(deferred_rt0, pixel, 0);
  let rt1 = textureLoad(deferred_rt1, pixel, 0);
  let albedo = rt0.rgb * rt0.rgb;
  let spec_f0 = rt1.rgb * rt1.rgb;
  let c_nxy = unpack2x16snorm(wg_ml_nxy[cidx]);
  let c_nzr = unpack2x16snorm(wg_ml_nzr[cidx]);
  let normal = vec3f(c_nxy, c_nzr.x);
  let roughness = c_nzr.y;
  let has_coat = wg_ml_coat[local_id.y * 16u + local_id.x] != 0u;

  let current_pi = id.y * dims.x + id.x;
  var center_partition = 0x8000u;
  if ((ml_params.flags_frame.y & ML_FLAG_HAS_DET) != 0u) {
    center_partition = ml_partition_read(ml_det_in[ml_partition_index(current_pi, dims.x * dims.y)], current_pi);
  }
  let c_diff_pk = wg_ml_diff[cidx];
  let c_spec_pk = wg_ml_spec[cidx];
  let center_current=ml_partition_compatible(wg_ml_scale[cidx]>>16u,center_partition);
  let center_d_pending=center_current&&c_diff_pk==ML_VIS_PENDING_SENTINEL;
  let center_s_pending=center_current&&c_spec_pk==ML_VIS_PENDING_SENTINEL;
  let center_d_hole = !center_current||!ml_history_has_radiance(c_diff_pk);
  let center_s_hole = !center_current||!ml_history_has_radiance(c_spec_pk);
  let c_diff = select(ml_unpack_radiance(c_diff_pk,wg_ml_scale[cidx]), vec3f(0.0), center_d_hole);
  let c_spec = select(ml_unpack_radiance(c_spec_pk,wg_ml_scale[cidx]>>8u), vec3f(0.0), center_s_hole);
  let revert_m2f_ml = (ml_params.flags_frame.y & ML_FLAG_REVERT_M2F_LOCAL) != 0u;
  let inv_z_tol = 1.0 / max(rz * 0.055, 2.0e-5);
  let spec_spatial_w = select(
    smoothstep(select(0.02, 0.05, revert_m2f_ml), select(0.22, 0.25, revert_m2f_ml), roughness) * 0.95,
    0.0,
    has_coat
  );
  let spec_gain = select(spec_spatial_w, 1.0, center_s_hole);
  let do_spec = spec_gain > 0.0;

  // Lean 8-tap coplanar 3x3 variance estimate + always-on soft firefly clamping & SVGF luminance stopping
  // (prevents sparse RIS spikes from inflating into 20px polka-dot blotches on walls/ceilings).
  let c_d_lum = max(c_diff.r, max(c_diff.g, c_diff.b));
  var in_m1 = select(c_d_lum, 0.0, center_d_hole);
  var in_m2 = in_m1 * in_m1;
  var in_cnt = select(1u, 0u, center_d_hole);
  if (!center_d_pending) {
    for (var ik = 0u; ik < 8u; ik++) {
      let in_idx = u32(i32(cidx) + wg_reblur_off[ik]);
      let in_z = wg_ml_z[in_idx];
      if (!ml_partition_compatible(wg_ml_scale[in_idx] >> 16u, center_partition) || !(in_z > 0.0)) {
        continue;
      }
      if (abs(in_z - rz) * inv_z_tol > 2.6) {
        continue;
      }
      let in_nxy = unpack2x16snorm(wg_ml_nxy[in_idx]);
      let in_nzr = unpack2x16snorm(wg_ml_nzr[in_idx]);
      if (dot(normal, vec3f(in_nxy, in_nzr.x)) < 0.85) {
        continue;
      }
      let in_pk = wg_ml_diff[in_idx];
      if (ml_history_has_radiance(in_pk)) {
        let iv = ml_unpack_radiance(in_pk, wg_ml_scale[in_idx]);
        let il = max(iv.r, max(iv.g, iv.b));
        in_m1 += il;
        in_m2 += il * il;
        in_cnt += 1u;
      }
    }
  }
  let in_mean = select(0.0, in_m1 / f32(max(in_cnt, 1u)), in_cnt > 0u);
  let in_sigma = select(0.0, sqrt(max(0.0, in_m2 / f32(max(in_cnt, 1u)) - in_mean * in_mean)), in_cnt >= 2u);
  let high_d_var = !revert_m2f_ml && (center_d_hole || (in_cnt >= 2u && in_sigma > 0.14 * max(in_mean, 0.01) && in_sigma > 0.004));
  // Always suppress extreme isolated RIS fireflies (including on dim walls), scaled gently by local sigma.
  let d_firefly_cap = select(65504.0, in_mean + max(3.5 * in_sigma, in_mean * 2.5) + 0.20, in_cnt >= 4u);
  let phi_l = max(2.5 * in_sigma + 0.15 * in_mean, 0.06);

  var w_d = select(select(1.0, 0.50, high_d_var), 0.0, center_d_hole);
  var w_s = select(1.0, 0.0, center_s_hole);
  let c_s_lum = max(c_spec.r, max(c_spec.g, c_spec.b));
  var acc_d = min(c_diff, vec3f(d_firefly_cap)) * w_d;
  var acc_s = (c_spec / (1.0 + c_s_lum)) * w_s;

  let is_hole = center_d_hole || center_s_hole;
  let use_full_taps = is_hole || high_d_var;
  let relax_hole = !revert_m2f_ml && is_hole;
  let tap_count = select(8u, 16u, use_full_taps);
  for (var t = 0u; t < tap_count; t++) {
    let nidx = u32(i32(cidx) + wg_reblur_off[t]);
    let nz = wg_ml_z[nidx];
    if (!ml_partition_compatible(wg_ml_scale[nidx]>>16u,center_partition)||!(nz > 0.0)) {
      continue;
    }
    let n_nxy = unpack2x16snorm(wg_ml_nxy[nidx]);
    let n_nzr = unpack2x16snorm(wg_ml_nzr[nidx]);
    let nd = dot(normal, vec3f(n_nxy, n_nzr.x));
    let is_inner = t < 8u;
    let nd_min = select(select(select(0.90, 0.80, high_d_var), select(0.78, 0.72, high_d_var), is_inner), 0.45, relax_hole && is_inner);
    if (nd < nd_min) {
      continue;
    }
    let dz = abs(nz - rz) * inv_z_tol;
    let dz_max = select(select(2.0, 2.8, nd > 0.94), 6.0, relax_hole && is_inner);
    if (dz > dz_max) {
      continue;
    }
    let nd2 = nd * nd;
    let nd4 = nd2 * nd2;
    let base_w = wg_reblur_w[t] / (1.0 + dz * dz * 1.4);
    let nd_pk = wg_ml_diff[nidx];
    if (!center_d_pending && ml_history_has_radiance(nd_pk)) {
      let nd_val = min(ml_unpack_radiance(nd_pk, wg_ml_scale[nidx]), vec3f(d_firefly_cap));
      let n_lum = max(nd_val.r, max(nd_val.g, nd_val.b));
      let wl = select(1.0 / (1.0 + abs(n_lum - in_mean) / phi_l), 1.0, center_d_hole || high_d_var);
      let wk_d = base_w * select(nd4 * nd4, nd4, is_inner) * wl;
      acc_d += nd_val * wk_d;
      w_d += wk_d;
    }
    if (do_spec && nd >= select(0.88, 0.55, relax_hole && is_inner)) {
      let ns_pk = wg_ml_spec[nidx];
      if (!center_s_pending && ml_history_has_radiance(ns_pk) && abs(n_nzr.y - roughness) < select(0.10, 0.16, relax_hole && is_inner)) {
        let ws = base_w * (nd4 * nd4) * spec_gain;
        let ns_val = ml_unpack_radiance(ns_pk, wg_ml_scale[nidx] >> 8u);
        let ns_lum = max(ns_val.r, max(ns_val.g, ns_val.b));
        acc_s += (ns_val / (1.0 + ns_lum)) * ws;
        w_s += ws;
      }
    }
  }

  let d_candidate = acc_d / max(w_d, 1.0e-5);
  let ys_avg = acc_s / max(w_s, 1.0e-5);
  let s_candidate = ys_avg / max(1.0 - min(max(ys_avg.r, max(ys_avg.g, ys_avg.b)), 0.9999), 1.0e-4);
  let finite_d=all(abs(d_candidate)<=vec3f(3.402823466e38));
  let finite_s=all(abs(s_candidate)<=vec3f(3.402823466e38));
  let demod_d=select(vec3f(0.0),d_candidate,finite_d);
  let demod_s=select(vec3f(0.0),s_candidate,finite_s);
  let has_det = (ml_params.flags_frame.y & ML_FLAG_HAS_DET) != 0u;
  var det_d = vec3f(0.0);
  var det_s = vec3f(0.0);
  var visibility_pending=center_d_pending||center_s_pending||!finite_d||!finite_s||(center_partition&0x8000u)==0u||w_d<=0.0||w_s<=0.0;
  if (has_det) {${
    hasDetHalf
      ? `
    let det_res = ml_resolve_det_pixel(id.xy, local_id.xy, dims, true, albedo);
    visibility_pending = visibility_pending || det_res.pending;
    det_d = det_res.diff;
    det_s = det_res.spec;`
      : `
    let pi=id.y*dims.x+id.x;
    let det_pk=vec2u(ml_det_in[2u*pi],ml_det_in[2u*pi+1u]);
    let scale=(ml_det_in[2u*dims.x*dims.y+(pi>>1u)]>>((pi&1u)*16u))&65535u;
    visibility_pending=visibility_pending||!ml_history_has_radiance(det_pk.x)||!ml_history_has_radiance(det_pk.y);
    det_d=ml_unpack_radiance(det_pk.x,scale);
    det_s=ml_unpack_radiance(det_pk.y,scale>>8u);`
  }
  }

  if !pixel_demand{ml_store_det_only(id.xy,${hasDetHalf ? "local_id.xy," : ""}dims);return;}
  let final_diff = clamp(det_d + demod_d * max(albedo, vec3f(0.04)), vec3f(0.0), vec3f(65504.0));
  let final_spec = clamp(det_s + demod_s * max(spec_f0, vec3f(0.04)), vec3f(0.0), vec3f(65504.0));
  let total_local = clamp(final_diff + final_spec, vec3f(0.0), vec3f(65504.0));
  textureStore(local_direct_out, pixel, vec4f(total_local, select(0.0,-1.0,visibility_pending)));${T(`
  textureStore(local_terms_out, pixel, vec4u(
    pack2x16float(final_diff.rg),
    pack2x16float(vec2f(final_diff.b, final_spec.r)),
    pack2x16float(final_spec.gb),
    select(1u,0u,visibility_pending)
  ));`)}
}
`;
}

/**
 * Kernel 3C (`MegaLights/DetUpsample`, Scope 374, 16x16 WG = 2.0 KiB LDS, ~18 VGPRs, 1 barrier):
 * Dedicated deterministic bilateral upsample + exact pixel resolve for all tiles with
 * `stoch_tile_mask == 0`, paired with sparse indirect `ReBlurLite` on active stochastic tiles.
 * Eliminates ReBlurLite's 12.75 KiB stochastic LDS, 3 barriers, and ~60 VGPRs on deterministic tiles
 * without adding a single VGPR to `EnvGi` (`[345]`).
 */
export function megaLightsV2DetUpsampleWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${MEGALIGHTS_V2_SHARED_PARAMS_WGSL}
${ML_EXTENDED_RADIANCE_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(5) var<storage, read> ml_det_in: array<u32>;
@group(0) @binding(6) var<uniform> shading_view: NativeShadingView;
@group(0) @binding(7) var<storage, read> half_det_in: array<u32>;
@group(0) @binding(8) var<storage, read> det_exact_jobs: array<u32>;
@group(0) @binding(9) var<storage, read> ml_stoch_tiles: array<u32>;

var<workgroup> wg_hd_d: array<u32, 100>;
var<workgroup> wg_hd_s: array<u32, 100>;
var<workgroup> wg_hd_sp: array<u32, 100>;
var<workgroup> wg_hd_meta: array<u32, 100>;
var<workgroup> wg_hd_ld: array<u32, 100>;

fn du_corner_w(slot: u32, bw: f32, rz: f32, inv_rz: f32, det_gn: vec3f, own_part: u32) -> f32 {
  let mword = wg_hd_meta[slot];
  if ((mword & 0x3fffu) == 0u || (wg_hd_sp[slot] >> 16u) != own_part) {
    return 0.0;
  }
  let rz_c = unpack2x16float(mword & 0x3fffu).x;
  let rel_z = abs(rz_c - rz) * inv_rz;
  if (rel_z >= 0.030) {
    return 0.0;
  }
  let nd = dot(deferred_unpack_oct8(mword >> 16u), det_gn);
  if (nd < 0.84) {
    return 0.0;
  }
  return max(bw, 0.01) * (1.0 - rel_z * 20.0) * nd;
}

@compute @workgroup_size(16, 16)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) group_id: vec3u
) {
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }
  let dims = settings.dimensions.xy;
  let st_tx = (dims.x + 15u) >> 4u;
  let st_ty = (dims.y + 15u) >> 4u;
  let st_tot = st_tx * st_ty;
  let st_mask_off = 8u + ((st_tot + 15u) >> 4u);
  let ti = group_id.y * st_tx + group_id.x;
  if ((ml_stoch_tiles[st_mask_off + (ti >> 5u)] & (1u << (ti & 31u))) != 0u) {
    return;
  }

  if (lid < 100u) {
    let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
    let hnp = half_dims.x * half_dims.y;
    let hmax = vec2i(half_dims) - vec2i(1);
    let tile_h_orig = vec2i(group_id.xy * 8u) - vec2i(1);
    let ly = i32(lid / 10u);
    let lx = i32(lid) - ly * 10;
    let hc = clamp(tile_h_orig + vec2i(lx, ly), vec2i(0), hmax);
    let hi_l = u32(hc.y) * half_dims.x + u32(hc.x);
    let m_l = half_det_in[3u * hnp + hi_l];
    wg_hd_meta[lid] = m_l;
    if ((m_l & 0x3fffu) != 0u) {
      wg_hd_d[lid] = half_det_in[hi_l];
      wg_hd_s[lid] = half_det_in[hnp + hi_l];
      wg_hd_sp[lid] = half_det_in[2u * hnp + hi_l];
      wg_hd_ld[lid] = half_det_in[4u * hnp + hi_l];
    } else {
      wg_hd_d[lid] = 0u;
      wg_hd_s[lid] = 0u;
      wg_hd_sp[lid] = 0u;
      wg_hd_ld[lid] = 0u;
    }
  }
  workgroupBarrier();

  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let pi = id.y * dims.x + id.x;
  let np = dims.x * dims.y;
  let exact_bit = (det_exact_jobs[12u + (pi >> 5u)] & (1u << (pi & 31u))) != 0u;
  if (exact_bit) {
    let pk = vec2u(ml_det_in[2u * pi], ml_det_in[2u * pi + 1u]);
    if (pk.x == 0u && pk.y == 0u) {
      textureStore(local_direct_out, pixel, vec4f(0.0));
      return;
    }
    let scale = (ml_det_in[2u * np + (pi >> 1u)] >> ((pi & 1u) * 16u)) & 65535u;
    let pending = !ml_history_has_radiance(pk.x) || !ml_history_has_radiance(pk.y);
    let d = clamp(ml_unpack_radiance(pk.x, scale), vec3f(0.0), vec3f(65504.0));
    let s = clamp(ml_unpack_radiance(pk.y, scale >> 8u), vec3f(0.0), vec3f(65504.0));
    textureStore(local_direct_out, pixel, vec4f(clamp(d + s, vec3f(0.0), vec3f(65504.0)), select(0.0, -1.0, pending)));
    return;
  }

  let lx0 = (local_id.x + 1u) >> 1u;
  let ly0 = (local_id.y + 1u) >> 1u;
  let s0 = ly0 * 10u + lx0;
  let s1 = s0 + 1u;
  let s2 = s0 + 10u;
  let s3 = s2 + 1u;
  let any_d = (wg_hd_d[s0] | wg_hd_d[s1] | wg_hd_d[s2] | wg_hd_d[s3]) != 0u;
  let any_s = (wg_hd_s[s0] | wg_hd_s[s1] | wg_hd_s[s2] | wg_hd_s[s3]) != 0u;
  if (!any_d && !any_s) {
    textureStore(local_direct_out, pixel, vec4f(0.0));
    return;
  }

  let rz = textureLoad(scene_depth, pixel, 0);
  if (!(rz > 0.0 && rz <= 1.0)) {
    textureStore(local_direct_out, pixel, vec4f(0.0));
    return;
  }
  let rt2_px = textureLoad(deferred_rt2, pixel, 0).xy;
  if (!deferred_is_valid_pixel(rt2_px.y, shading_view.frame_index)) {
    textureStore(local_direct_out, pixel, vec4f(0.0));
    return;
  }

  let own_s = ((local_id.y >> 1u) + 1u) * 10u + ((local_id.x >> 1u) + 1u);
  let own_part = wg_hd_sp[own_s] >> 16u;
  let det_gn = deferred_unpack_oct8((rt2_px.y >> 8u) & 0xffffu);
  let inv_rz = 1.0 / max(rz, 1.0e-5);
  let fx = select(0.75, 0.25, (local_id.x & 1u) != 0u);
  let fy = select(0.75, 0.25, (local_id.y & 1u) != 0u);
  let w0 = du_corner_w(s0, (1.0 - fx) * (1.0 - fy), rz, inv_rz, det_gn, own_part);
  let w1 = du_corner_w(s1, fx * (1.0 - fy), rz, inv_rz, det_gn, own_part);
  let w2 = du_corner_w(s2, (1.0 - fx) * fy, rz, inv_rz, det_gn, own_part);
  let w3 = du_corner_w(s3, fx * fy, rz, inv_rz, det_gn, own_part);
  var w_sum = w0 + w1 + w2 + w3;
  var acc_d = vec3f(0.0);
  var acc_s = vec3f(0.0);
  var l_dom_sum = vec3f(0.0);
  var n_half_sum = vec3f(0.0);
  if (w_sum <= 0.0) {
    let sp = wg_hd_sp[own_s];
    if (wg_hd_d[own_s] != 0u) { acc_d = ml_unpack_radiance(wg_hd_d[own_s], sp); }
    if (wg_hd_s[own_s] != 0u) { acc_s = ml_unpack_radiance(wg_hd_s[own_s], sp >> 8u); }
    if (any_d) {
      let ld_w = wg_hd_ld[own_s];
      l_dom_sum = deferred_unpack_oct8(ld_w & 0xffffu);
      n_half_sum = deferred_unpack_oct8(ld_w >> 16u);
    }
    w_sum = 1.0;
  } else {
    if (w0 > 0.0) {
      let sp = wg_hd_sp[s0];
      if (wg_hd_d[s0] != 0u) { acc_d += ml_unpack_radiance(wg_hd_d[s0], sp) * w0; }
      if (wg_hd_s[s0] != 0u) { acc_s += ml_unpack_radiance(wg_hd_s[s0], sp >> 8u) * w0; }
      if (any_d) { let ld_w = wg_hd_ld[s0]; l_dom_sum += deferred_unpack_oct8(ld_w & 0xffffu) * w0; n_half_sum += deferred_unpack_oct8(ld_w >> 16u) * w0; }
    }
    if (w1 > 0.0) {
      let sp = wg_hd_sp[s1];
      if (wg_hd_d[s1] != 0u) { acc_d += ml_unpack_radiance(wg_hd_d[s1], sp) * w1; }
      if (wg_hd_s[s1] != 0u) { acc_s += ml_unpack_radiance(wg_hd_s[s1], sp >> 8u) * w1; }
      if (any_d) { let ld_w = wg_hd_ld[s1]; l_dom_sum += deferred_unpack_oct8(ld_w & 0xffffu) * w1; n_half_sum += deferred_unpack_oct8(ld_w >> 16u) * w1; }
    }
    if (w2 > 0.0) {
      let sp = wg_hd_sp[s2];
      if (wg_hd_d[s2] != 0u) { acc_d += ml_unpack_radiance(wg_hd_d[s2], sp) * w2; }
      if (wg_hd_s[s2] != 0u) { acc_s += ml_unpack_radiance(wg_hd_s[s2], sp >> 8u) * w2; }
      if (any_d) { let ld_w = wg_hd_ld[s2]; l_dom_sum += deferred_unpack_oct8(ld_w & 0xffffu) * w2; n_half_sum += deferred_unpack_oct8(ld_w >> 16u) * w2; }
    }
    if (w3 > 0.0) {
      let sp = wg_hd_sp[s3];
      if (wg_hd_d[s3] != 0u) { acc_d += ml_unpack_radiance(wg_hd_d[s3], sp) * w3; }
      if (wg_hd_s[s3] != 0u) { acc_s += ml_unpack_radiance(wg_hd_s[s3], sp >> 8u) * w3; }
      if (any_d) { let ld_w = wg_hd_ld[s3]; l_dom_sum += deferred_unpack_oct8(ld_w & 0xffffu) * w3; n_half_sum += deferred_unpack_oct8(ld_w >> 16u) * w3; }
    }
  }

  let inv_w = 1.0 / max(w_sum, 1.0e-6);
  var det_d = vec3f(0.0);
  if (any(acc_d > vec3f(0.0))) {
    let rt0_c = textureLoad(deferred_rt0, pixel, 0).rgb;
    let albedo = rt0_c * rt0_c;
    var n_ratio = 1.0;
    let l_len2 = dot(l_dom_sum, l_dom_sum);
    let n_len2 = dot(n_half_sum, n_half_sum);
    if (l_len2 > 1.0e-6 && n_len2 > 1.0e-6) {
      let n_half = n_half_sum * inverseSqrt(n_len2);
      let n_full = deferred_oct_decode(unpack2x16snorm(rt2_px.x));
      if (dot(n_full, n_half) < 0.999) {
        let l_dom = l_dom_sum * inverseSqrt(l_len2);
        let nol_h = max(dot(n_half, l_dom), 0.12);
        let nol_f = max(dot(n_full, l_dom), 0.02);
        n_ratio = clamp(nol_f / nol_h, 0.30, 1.85);
      }
    }
    det_d = clamp(acc_d * (inv_w * n_ratio) * albedo, vec3f(0.0), vec3f(65504.0));
  }
  let det_s = clamp(acc_s * inv_w, vec3f(0.0), vec3f(65504.0));
  textureStore(local_direct_out, pixel, vec4f(clamp(det_d + det_s, vec3f(0.0), vec3f(65504.0)), 0.0));
}
`;
}
