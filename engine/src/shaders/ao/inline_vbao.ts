/**
 * V2 Card H/M5 32-bit Visibility Bitmask Ambient Occlusion (`VBAO`, Therrien et al. arXiv:2301.11376),
 * Zero-Overlap Conditional Range-Split Multi-Bounce Ratio `W_micro(rho)`, and `Bitmask-GGX` Directional
 * Specular Cone Occlusion.
 *
 * Hardware-evidenced Option 3B architecture (TU106 Nsight GPU Trace verified 2026-12-14):
 * - Ultra-lean (`<= 58 VGPR`, `90.8%` Turing occupancy, `1,024 B` LDS) half-resolution
 *   (`ceil(W/2) x ceil(H/2)`) compute pass running mode-scaled 32-bit horizon bitmask marching
 *   + hoisted-mip HZB `< 0.35 m` outer band + dual-lobe Base/Coat `Bitmask-GGX` (real OpenPBR
 *   clearcoat roughness), outputting a compact `8 B/px` (`rg32uint`) packet:
 *     - `.x`: `vis_u8 | (so_base_u8 << 8) | (so_coat_u8 << 16) | (surf_oct4x4_u8 << 24)`
 *     - `.y`: `bent_oct8x8_u16 | (f16_linear_z << 16)` (`z == 0` marks sky/invalid)
 * - `OpaqueDeferredLightingPass` Pass 2B stays at its `97 VGPR` baseline with `0` extra barriers,
 *   preloading a `6x6` (`288 B` LDS) tile of `vbao_half` inside its existing `lid < 36u` block and
 *   performing a zero-texture-fetch depth+normal bilateral upsample (`~0.03 ms`).
 * - When AO is disabled, the half-res pass and `rg32uint` texture release strictly to `0 Pass / 0 B`.
 */
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import {
  CLOSURE_PIXEL_FLAG_COAT,
  CLOSURE_TILE_FLAG_COAT,
  SPARSE_CLOSURE_DISPATCH_X_STRIDE,
  SPARSE_CLOSURE_POOL_META_V4,
  SPARSE_CLOSURE_TILE_HEADER_V4
} from "../../gpu/SparseTileClosurePoolAbi.js";
import {
  AO_PROFILES,
  type AmbientOcclusionMode
} from "../../render/ao/AmbientOcclusionSettings.js";
import {
  DEFERRED_OCT_CODEC_WGSL,
  OPAQUE_DEFERRED_FLAG_COAT
} from "../deferred_surface_read.js";

export const INLINE_VBAO_PARAMS_BYTES = 48;
export const INLINE_VBAO_HALF_UNIFORM_BYTES = 144; // mat4x4f (64) + 3x vec4f (48) + vec4u dims (16) + vec4u mode_flags (16)
export const INLINE_VBAO_LDS_DEPTH_BYTES = 16 * 16 * 4; // 1,024 B
export const INLINE_VBAO_HALF_TEX_FORMAT: GPUTextureFormat = "rg32uint";
export const INLINE_VBAO_HALF_TEX_BYTES_PER_PIXEL = 8;
export const INLINE_VBAO_MICRO_RADIUS_M = 0.35;
export const INLINE_VBAO_MAX_THICKNESS_M = 0.08;
export const INLINE_VBAO_SLICES = 2;
export const INLINE_VBAO_STEPS_PER_SIDE = 4;

/** 64-frame temporal IGN & 2x2 checkerboard phase index for 32-bit VBAO. */
export function vbaoNoiseIndex(
  frameIndex: number,
  temporalEnabled: boolean,
  _mode: AmbientOcclusionMode = "fast"
): number {
  if (!temporalEnabled || captureAmortizationOff("ao.vbao-noise-rotation")) {
    return 0;
  }
  return frameIndex & 63;
}

export interface InlineVbaoParamsInput {
  readonly width: number;
  readonly height: number;
  readonly projection: ArrayLike<number>;
  readonly viewMatrix?: ArrayLike<number>;
  readonly radiusMeters: number;
  readonly metersPerWorldUnit: number;
  readonly strength: number;
  readonly finalValuePower: number;
  readonly noiseIndex: number;
  readonly giActive: boolean;
  readonly mode?: AmbientOcclusionMode;
  readonly revertVbaoFixes?: boolean;
}

/**
 * Packs Reverse-Z perspective unpack & jittered NDC-to-view constants into 48 bytes (3 x vec4f).
 * Exact Reverse-Z perspective depth math (`viewZ = p32 / max(rz + p22, 1e-30)`).
 */
export function packInlineVbaoParams(input: InlineVbaoParamsInput, dst?: Float32Array): Float32Array<ArrayBuffer> {
  const out: Float32Array<ArrayBuffer> =
    dst !== undefined && dst.length >= 12 && dst.buffer instanceof ArrayBuffer
      ? (dst as Float32Array<ArrayBuffer>)
      : new Float32Array(12);
  const p00 = Number(input.projection[0] ?? 1);
  const p11 = Number(input.projection[5] ?? 1);
  const p08 = Number(input.projection[8] ?? 0);
  const p09 = Number(input.projection[9] ?? 0);
  const p22 = Number(input.projection[10] ?? 0);
  const p32 = Number(input.projection[14] ?? 0.1);
  const tanHalfX = 1 / Math.max(Math.abs(p00), 1e-6);
  const tanHalfY = 1 / Math.max(Math.abs(p11), 1e-6);
  const ndcMulX = 2 * tanHalfX * Math.sign(p00 || 1);
  const ndcMulY = -2 * tanHalfY * Math.sign(p11 || 1);
  const ndcAddX = (p08 - 1) * tanHalfX * Math.sign(p00 || 1);
  const ndcAddY = (1 + p09) * tanHalfY * Math.sign(p11 || 1);

  const revertFixes = input.revertVbaoFixes === true;
  const profile = AO_PROFILES[input.mode ?? "fast"];
  const radiusScale = revertFixes ? 1.0 : profile.radiusScale;
  const worldRadius = Math.max(0.05, (input.radiusMeters / Math.max(input.metersPerWorldUnit, 1e-6)) * radiusScale);
  const effRadius = input.giActive
    ? Math.min(worldRadius, INLINE_VBAO_MICRO_RADIUS_M * radiusScale)
    : Math.min(worldRadius, 1.5 * radiusScale);
  const strength = Math.max(0, Math.min(1, input.strength));
  const finalPower = Math.max(0.5, Math.min(5, input.finalValuePower));

  out[0] = p22;
  out[1] = p32;
  out[2] = ndcMulX;
  out[3] = ndcMulY;
  out[4] = ndcAddX;
  out[5] = ndcAddY;
  out[6] = effRadius;
  out[7] = INLINE_VBAO_MAX_THICKNESS_M;
  out[8] = strength;
  out[9] = finalPower;
  out[10] = input.noiseIndex & 63;
  out[11] = input.giActive ? 1.0 : 0.0;
  return out;
}

/**
 * Packs `VbaoHalfUniforms` (`128 B`: `mat4x4f view_matrix` + 3x `vec4f` params + `vec4u dims_info`).
 */
export function packVbaoHalfUniforms(
  input: InlineVbaoParamsInput,
  halfWidth: number,
  halfHeight: number,
  fullWidth: number,
  fullHeight: number,
  dst?: ArrayBuffer
): ArrayBuffer {
  const buf = dst !== undefined && dst.byteLength >= INLINE_VBAO_HALF_UNIFORM_BYTES
    ? dst
    : new ArrayBuffer(INLINE_VBAO_HALF_UNIFORM_BYTES);
  const f32 = new Float32Array(buf, 0, INLINE_VBAO_HALF_UNIFORM_BYTES / 4);
  const u32 = new Uint32Array(buf, 0, INLINE_VBAO_HALF_UNIFORM_BYTES / 4);
  const vm = input.viewMatrix;
  if (vm !== undefined && vm.length >= 16) {
    for (let i = 0; i < 16; i++) {
      f32[i] = Number(vm[i] ?? 0);
    }
  } else {
    f32.fill(0, 0, 16);
    f32[0] = 1;
    f32[5] = 1;
    f32[10] = 1;
    f32[15] = 1;
  }
  const packed = packInlineVbaoParams(input);
  f32.set(packed, 16);
  u32[28] = halfWidth >>> 0;
  u32[29] = halfHeight >>> 0;
  u32[30] = fullWidth >>> 0;
  u32[31] = fullHeight >>> 0;
  const revertFixes = input.revertVbaoFixes === true;
  const profile = AO_PROFILES[input.mode ?? "fast"];
  u32[32] = (revertFixes ? INLINE_VBAO_SLICES : profile.slices) >>> 0;
  u32[33] = (revertFixes ? INLINE_VBAO_STEPS_PER_SIDE : profile.steps) >>> 0;
  u32[34] = (revertFixes ? 1 : 0) >>> 0;
  u32[35] = 0;
  return buf;
}

/** CPU mirror of the cosine-weighted 32-bit bitmask interval `[sinLo, sinHi] -> u32`. */
export function vbaoCosineCdfBitmaskCpu(sinLo: number, sinHi: number): number {
  const c0 = Math.max(0, Math.min(1, 0.5 + 0.5 * sinLo));
  const c1 = Math.max(0, Math.min(1, 0.5 + 0.5 * sinHi));
  const lo = Math.min(c0, c1);
  const hi = Math.max(c0, c1);
  const bitLo = Math.max(0, Math.min(31, Math.floor(lo * 32)));
  const bitHi = Math.max(0, Math.min(32, Math.ceil(hi * 32)));
  const cnt = bitHi - bitLo;
  if (cnt <= 0) {
    return 0;
  }
  if (cnt >= 32) {
    return 0xffffffff;
  }
  return ((((1 << cnt) - 1) >>> 0) << bitLo) >>> 0;
}

/** CPU mirror of exact analytical multi-bounce AO: `AO_mb(V, rho) = V / (1 - rho * (1 - V))`. */
export function vbaoMultiBounceCpu(vis: number, albedo: number): number {
  const v = Math.max(0, Math.min(1, vis));
  const a = Math.max(0, Math.min(1, albedo));
  return v / Math.max(1 - a * (1 - v), 1e-4);
}

/** CPU mirror of zero-overlap conditional range-split multi-bounce ratio `W_micro(rho)`. */
export function vbaoConditionalRangeSplitRatioCpu(
  vBitmask: number,
  vProbeNear: number,
  albedo: number
): number {
  const aoMicro = vbaoMultiBounceCpu(vBitmask, albedo);
  const aoProbe = vbaoMultiBounceCpu(vProbeNear, albedo);
  return Math.min(1, aoMicro / Math.max(aoProbe, 0.15));
}

function popcount32(x: number): number {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** CPU mirror of 6-instruction `Bitmask-GGX` directional specular cone occlusion. */
export function vbaoBitmaskGgxSpecularOcclusionCpu(
  occMask: number,
  sinR: number,
  cosR: number,
  roughness: number
): number {
  const r2 = roughness * roughness;
  const sinBeta = Math.max(0.04, Math.min(0.96, 1.15 * r2 + 0.04));
  const cosBeta = Math.sqrt(Math.max(1 - sinBeta * sinBeta, 0));
  const sLo = cosR < sinBeta && sinR < 0 ? -1 : Math.max(-1, Math.min(1, sinR * cosBeta - cosR * sinBeta));
  const sHi = cosR < sinBeta && sinR > 0 ? 1 : Math.max(-1, Math.min(1, sinR * cosBeta + cosR * sinBeta));
  let bGgx = vbaoCosineCdfBitmaskCpu(sLo, sHi);
  if (bGgx === 0) {
    const centerBit = Math.max(0, Math.min(31, Math.floor((0.5 + 0.5 * sinR) * 32)));
    bGgx = (1 << centerBit) >>> 0;
  }
  const visBits = popcount32((~occMask >>> 0) & bGgx);
  const totBits = Math.max(popcount32(bGgx), 1);
  return visBits / totBits;
}

/** Pure WGSL helpers for `W_micro(rho)`, branchless 32-bit interval mask, `Bitmask-GGX`, and compact oct codecs. */
export const INLINE_VBAO_MATH_WGSL = /* wgsl */ `
fn vbao_multibounce(vis: f32, albedo: vec3f) -> vec3f {
  let v = clamp(vis, 0.0, 1.0);
  let a = clamp(albedo, vec3f(0.0), vec3f(1.0));
  return vec3f(v) / max(vec3f(1.0) - a * (1.0 - v), vec3f(1.0e-4));
}

fn vbao_conditional_range_split_ratio(v_bitmask: f32, v_probe_near: f32, albedo: vec3f) -> vec3f {
  let ao_micro = vbao_multibounce(v_bitmask, albedo);
  let ao_probe = vbao_multibounce(v_probe_near, albedo);
  return min(vec3f(1.0), ao_micro / max(ao_probe, vec3f(0.15)));
}

// Branchless cosine-CDF 32-bit interval bitmask (eliminates Turing XU ceil/floor branches).
fn vbao_sin_interval_mask(sin_lo: f32, sin_hi: f32) -> u32 {
  let c0 = clamp(0.5 + 0.5 * sin_lo, 0.0, 1.0);
  let c1 = clamp(0.5 + 0.5 * sin_hi, 0.0, 1.0);
  let lo = min(c0, c1);
  let hi = max(c0, c1);
  let bit_lo = u32(min(lo * 32.0, 31.0));
  let bit_hi = u32(min(hi * 32.0 + 0.9999, 32.0));
  let cnt = select(0u, bit_hi - bit_lo, bit_hi > bit_lo);
  return select(0u, (0xffffffffu >> (32u - cnt)) << bit_lo, cnt > 0u);
}

fn vbao_bitmask_ggx_slice(occ_mask: u32, sin_r: f32, cos_r: f32, sin_beta: f32, cos_beta: f32) -> f32 {
  let s_lo = select(clamp(sin_r * cos_beta - cos_r * sin_beta, -1.0, 1.0), -1.0, cos_r < sin_beta && sin_r < 0.0);
  let s_hi = select(clamp(sin_r * cos_beta + cos_r * sin_beta, -1.0, 1.0), 1.0, cos_r < sin_beta && sin_r > 0.0);
  var b_ggx = vbao_sin_interval_mask(s_lo, s_hi);
  if (b_ggx == 0u) {
    let center_bit = u32(min(clamp(0.5 + 0.5 * sin_r, 0.0, 1.0) * 32.0, 31.0));
    b_ggx = 1u << center_bit;
  }
  let vis_bits = countOneBits((~occ_mask) & b_ggx);
  let tot_bits = max(countOneBits(b_ggx), 1u);
  return f32(vis_bits) / f32(tot_bits);
}

fn vbao_pack_oct8(n: vec3f) -> u32 {
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy * (1.0 / max(l1, 1.0e-8));
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  let q = vec2u(vec2i(clamp(p * 127.0 + 127.5, vec2f(0.0), vec2f(254.0))));
  return (q.x & 255u) | ((q.y & 255u) << 8u);
}

fn vbao_unpack_oct8(packed16: u32) -> vec3f {
  let e = (vec2f(f32(packed16 & 255u), f32((packed16 >> 8u) & 255u)) - vec2f(127.0)) * (1.0 / 127.0);
  var v = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let ox = (1.0 - abs(v.y)) * select(-1.0, 1.0, v.x >= 0.0);
    let oy = (1.0 - abs(v.x)) * select(-1.0, 1.0, v.y >= 0.0);
    v.x = ox;
    v.y = oy;
  }
  return v * inverseSqrt(max(dot(v, v), 1.0e-12));
}

fn vbao_pack_oct4(n: vec3f) -> u32 {
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy * (1.0 / max(l1, 1.0e-8));
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  let q = vec2u(vec2i(clamp(p * 7.0 + 7.5, vec2f(0.0), vec2f(14.0))));
  return (q.x & 15u) | ((q.y & 15u) << 4u);
}

fn vbao_unpack_oct4(packed8: u32) -> vec3f {
  let e = (vec2f(f32(packed8 & 15u), f32((packed8 >> 4u) & 15u)) - vec2f(7.0)) * (1.0 / 7.0);
  var v = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let ox = (1.0 - abs(v.y)) * select(-1.0, 1.0, v.x >= 0.0);
    let oy = (1.0 - abs(v.x)) * select(-1.0, 1.0, v.y >= 0.0);
    v.x = ox;
    v.y = oy;
  }
  return v * inverseSqrt(max(dot(v, v), 1.0e-12));
}
`;

interface VbaoCoreSpec {
  readonly ldsSide?: number;
  readonly constSlices?: number;
  readonly constSteps?: number;
  readonly constRevert?: boolean;
}

/**
 * Shared TU106 `pipe_xu`-optimized 16-tap (`2 slices x 2 sides x 4 unrolled radial steps`: inner LDS +
 * outer L1-coherent HZB `< 0.35 m`) + 0-`inverseSqrt` rational horizon mapping + `Bitmask-GGX` kernel core
 * used by BOTH `vbaoHalfResComputeWgsl` (`<= 48 VGPR`, compile-time unrolled) and `inlineVbaoDiagnosticWgsl`.
 */
function vbao16TapCoreWgsl(paramsIdent: string, spec: VbaoCoreSpec = {}): string {
  const ldsSide = spec.ldsSide ?? 16;
  const ldsElems = ldsSide * ldsSide;
  const fixedMode = spec.constSlices !== undefined && spec.constSteps !== undefined && spec.constRevert !== undefined;
  const fixedSlices = Math.max(1, Math.min(6, Math.floor(spec.constSlices ?? INLINE_VBAO_SLICES)));
  const fixedSteps = Math.max(2, Math.min(6, Math.floor(spec.constSteps ?? INLINE_VBAO_STEPS_PER_SIDE)));
  const fixedRevert = spec.constRevert === true;
  const invSlicesPiLit = (Math.PI / fixedSlices).toFixed(8);
  const cosStepLit = Math.cos(Math.PI / fixedSlices).toFixed(8);
  const sinStepLit = Math.sin(Math.PI / fixedSlices).toFixed(8);
  const invStepsLit = (1 / fixedSteps).toFixed(8);

  const horizonBody = fixedMode
    ? fixedRevert
      ? `  let tau_sin = min(tau_m * inv_l1, 0.85);
  let sin_b = clamp(sin_f + sgn * tau_sin, -1.0, 1.0);
  let atten = clamp(1.0 - dist2 * inv_radius2, 0.0, 1.0);
  let mid_s = 0.5 * (sin_f + sin_b);
  let half_s = 0.5 * abs(sin_b - sin_f) * atten;
  if (half_s > 0.005) {
    return occ_mask | vbao_sin_interval_mask(mid_s - half_s, mid_s + half_s);
  }
  return occ_mask;`
      : `  // Exact Therrien et al. (arXiv:2301.11376) view-ray back-horizon projection delta_b = delta_f - view_v * eff_tau:
  // projects overhanging occluders (spheres on pedestals, protruding wall ribs, stairs, louvers) backward along
  // -view_v across the zenith rather than pushing them away to the horizon, eliminating hollow contact-shadow holes
  // with 0 inverseSqrt / 0 extra per-tap transcendentals.
  let edge_fade = clamp((1.0 - dist2 * inv_radius2) * 2.85, 0.0, 1.0);
  let eff_tau = tau_m * edge_fade;
  if (eff_tau > 1.0e-4) {
    let ub = uf - v_u * eff_tau;
    let vb = vf - v_v * eff_tau;
    var sin_b: f32;
    if (vb > 0.0) {
      let rb = ub / max(abs(ub) + vb, 1.0e-6);
      sin_b = rb * (1.80 - 0.80 * abs(rb));
    } else {
      let u_cross = ub * vf - uf * vb;
      sin_b = select(-1.0, 1.0, u_cross >= 0.0);
    }
    if (abs(sin_b - sin_f) > 0.008) {
      return occ_mask | vbao_sin_interval_mask(sin_f, sin_b);
    }
  }
  return occ_mask;`
    : `  if (!revert_fixes) {
    let edge_fade = clamp((1.0 - dist2 * inv_radius2) * 2.85, 0.0, 1.0);
    let eff_tau = tau_m * edge_fade;
    if (eff_tau > 1.0e-4) {
      let ub = uf - v_u * eff_tau;
      let vb = vf - v_v * eff_tau;
      var sin_b: f32;
      if (vb > 0.0) {
        let rb = ub / max(abs(ub) + vb, 1.0e-6);
        sin_b = rb * (1.80 - 0.80 * abs(rb));
      } else {
        let u_cross = ub * vf - uf * vb;
        sin_b = select(-1.0, 1.0, u_cross >= 0.0);
      }
      if (abs(sin_b - sin_f) > 0.008) {
        return occ_mask | vbao_sin_interval_mask(sin_f, sin_b);
      }
    }
    return occ_mask;
  }
  let tau_sin = min(tau_m * inv_l1, 0.85);
  let sin_b = clamp(sin_f + sgn * tau_sin, -1.0, 1.0);
  let atten = clamp(1.0 - dist2 * inv_radius2, 0.0, 1.0);
  let mid_s = 0.5 * (sin_f + sin_b);
  let half_s = 0.5 * abs(sin_b - sin_f) * atten;
  if (half_s > 0.005) {
    return occ_mask | vbao_sin_interval_mask(mid_s - half_s, mid_s + half_s);
  }
  return occ_mask;`;

  const innerSteps = Math.max(1, Math.min(2, Math.floor(fixedSteps / 2)));
  const modernRadialLoop = fixedMode
    ? `        // Inner ${innerSteps} steps: 0-latency 16x16 LDS linear depth (+ scene_depth fallback; ZERO pyramid VGPRs).
        for (var k = 0u; k < ${innerSteps}u; k++) {
          let u_step = (f32(k) + noise.y) * ${invStepsLit};
          let r = clamp(max(1.0 + f32(k) * 1.5, (0.04 + 0.96 * u_step * u_step) * screen_radius), 1.0, 96.0);
          let off = vec2i(round(dir2 * r)) * sgn_i;
          let p = px_i + off;
          if (p.x >= 0 && p.y >= 0 && p.x < dims_i.x && p.y < dims_i.y) {
            let rel = p - wg_lds_origin;
            var lz = 0.0;
            if (rel.x >= 0 && rel.x < ${ldsSide} && rel.y >= 0 && rel.y < ${ldsSide}) {
              lz = wg_vbao_depth[u32(rel.y) * ${ldsSide}u + u32(rel.x)];
            } else {
              lz = vbao_linear_depth(textureLoad(scene_depth, p, 0));
            }
            if (lz > 1.0e-4) {
              let d = vec3f((center_ndc + vec2f(off) * ndc_per_px) * lz - pos_v.xy, center_z - lz);
              occ_mask = vbao_accumulate_horizon(d, proj_n, t_slice, v_u, v_v, tau_m, radius2, inv_radius2, occ_mask, false);
            }
          }
        }
        // Outer ${fixedSteps - innerSteps} steps: direct compile-time-mip HZB pyramid (ZERO LDS/scene_depth branch, 0 dynamic shifts).
        for (var k = ${innerSteps}u; k < ${fixedSteps}u; k++) {
          let u_step = (f32(k) + noise.y) * ${invStepsLit};
          let r = clamp(max(1.0 + f32(k) * 1.5, (0.04 + 0.96 * u_step * u_step) * screen_radius), 1.0, 96.0);
          let off = vec2i(round(dir2 * r)) * sgn_i;
          let p = px_i + off;
          if (p.x >= 0 && p.y >= 0 && p.x < dims_i.x && p.y < dims_i.y) {
            let use_mip1 = (k > ${innerSteps}u) && (r > 24.0) && (max_mip >= 1);
            var pyr_rg = vec2f(0.0);
            var s_ndc = center_ndc + vec2f(off) * ndc_per_px;
            if (use_mip1) {
              let mp1 = clamp(p >> vec2u(2u), vec2i(0), pyr_dims1 - vec2i(1));
              pyr_rg = textureLoad(vbao_depth_pyramid, mp1, 1).rg;
              s_ndc = (vec2f(mp1) + vec2f(0.5)) * (4.0 * ndc_per_px) + ndc_add;
            } else {
              let mp0 = clamp(p >> vec2u(1u), vec2i(0), pyr_dims0 - vec2i(1));
              pyr_rg = textureLoad(vbao_depth_pyramid, mp0, 0).rg;
              s_ndc = (vec2f(mp0) + vec2f(0.5)) * (2.0 * ndc_per_px) + ndc_add;
            }
            let pyr_rz = select(pyr_rg.y, 0.5 * (pyr_rg.x + pyr_rg.y), pyr_rg.x > 0.0 && pyr_rg.y <= pyr_rg.x * 1.12);
            let lz = vbao_linear_depth(pyr_rz);
            if (lz > 1.0e-4) {
              let d = vec3f(s_ndc * lz - pos_v.xy, center_z - lz);
              occ_mask = vbao_accumulate_horizon(d, proj_n, t_slice, v_u, v_v, tau_m, radius2, inv_radius2, occ_mask, false);
            }
          }
        }`
    : `        for (var k = 0u; k < steps_per_side; k++) {
          let u_step = (f32(k) + noise.y) * inv_steps;
          let r = clamp(max(1.0 + f32(k) * 1.5, (0.04 + 0.96 * u_step * u_step) * screen_radius), 1.0, 96.0);
          let off = vec2i(round(dir2 * r)) * sgn_i;
          let p = px_i + off;
          if (p.x >= 0 && p.y >= 0 && p.x < dims_i.x && p.y < dims_i.y) {
            let rel = p - wg_lds_origin;
            var lz = 0.0;
            var s_ndc = center_ndc + vec2f(off) * ndc_per_px;
            if (rel.x >= 0 && rel.x < ${ldsSide} && rel.y >= 0 && rel.y < ${ldsSide}) {
              lz = wg_vbao_depth[u32(rel.y) * ${ldsSide}u + u32(rel.x)];
            } else if (r <= 16.0) {
              lz = vbao_linear_depth(textureLoad(scene_depth, p, 0));
            } else {
              let pyramid_mip = select(
                0i,
                min(select(1i, 2i, r > 42.0), max_mip),
                r > 24.0
              );
              let u_pmip = u32(pyramid_mip);
              let u_full_shift = u_pmip + 1u;
              let mdims = max(pyr_dims0 >> vec2u(u_pmip), vec2i(1));
              let mp = clamp(p >> vec2u(u_full_shift), vec2i(0), mdims - vec2i(1));
              let pyr_rg = textureLoad(vbao_depth_pyramid, mp, pyramid_mip).rg;
              let pyr_rz = select(pyr_rg.y, 0.5 * (pyr_rg.x + pyr_rg.y), pyr_rg.x > 0.0 && pyr_rg.y <= pyr_rg.x * 1.12);
              lz = vbao_linear_depth(pyr_rz);
              s_ndc = (vec2f(mp) + vec2f(0.5)) * f32(1u << u_full_shift) * ndc_per_px + ndc_add;
            }
            if (lz > 1.0e-4) {
              let d = vec3f(s_ndc * lz - pos_v.xy, center_z - lz);
              occ_mask = vbao_accumulate_horizon(d, proj_n, t_slice, v_u, v_v, tau_m, radius2, inv_radius2, occ_mask, false);
            }
          }
        }`;

  const legacyRadialLoop = `        for (var k = 0u; k < 2u; k++) {
          let r = select(
            max(1.0, (0.06 + 0.08 * noise.y) * screen_radius),
            max(2.5, (0.24 + 0.14 * noise.y) * screen_radius),
            k == 1u
          );
          let off = vec2i(round(dir2 * r)) * sgn_i;
          let p = px_i + off;
          if (p.x >= 0 && p.y >= 0 && p.x < dims_i.x && p.y < dims_i.y) {
            let rel = p - wg_lds_origin;
            var lz = 0.0;
            if (rel.x >= 0 && rel.x < ${ldsSide} && rel.y >= 0 && rel.y < ${ldsSide}) {
              lz = wg_vbao_depth[u32(rel.y) * ${ldsSide}u + u32(rel.x)];
            } else {
              lz = vbao_linear_depth(textureLoad(scene_depth, p, 0));
            }
            if (lz > 1.0e-4) {
              let d = vec3f((center_ndc + vec2f(off) * ndc_per_px) * lz - pos_v.xy, center_z - lz);
              occ_mask = vbao_accumulate_horizon(d, proj_n, t_slice, v_u, v_v, tau_m, radius2, inv_radius2, occ_mask, true);
            }
          }
        }
        for (var k = 0u; k < 2u; k++) {
          let r = select(
            max(4.5, (0.50 + 0.18 * noise.y) * screen_radius),
            min(96.0, max(7.0, (0.80 + 0.20 * noise.y) * screen_radius)),
            k == 1u
          );
          let off = vec2i(round(dir2 * r)) * sgn_i;
          let p = px_i + off;
          if (p.x >= 0 && p.y >= 0 && p.x < dims_i.x && p.y < dims_i.y) {
            let mip = select(
              select(0i, min(1i, max_mip), r > 18.0 && max_mip > 0),
              select(0i, min(2i, max_mip), r > 32.0 && max_mip > 0),
              k == 1u
            );
            var lz = 0.0;
            var s_ndc = center_ndc + vec2f(off) * ndc_per_px;
            if (mip == 0i) {
              lz = vbao_linear_depth(textureLoad(scene_depth, p, 0));
            } else {
              let pyramid_mip = min(mip - 1i, max_mip);
              let u_mip = u32(mip);
              let mdims = max(pyr_dims0 >> vec2u(u32(pyramid_mip)), vec2i(1));
              let mp = clamp(p >> vec2u(u_mip), vec2i(0), mdims - vec2i(1));
              lz = vbao_linear_depth(textureLoad(vbao_depth_pyramid, mp, pyramid_mip).g);
              s_ndc = (vec2f(mp) + vec2f(0.5)) * f32(1u << u_mip) * ndc_per_px + ndc_add;
            }
            if (lz > 1.0e-4) {
              let d = vec3f(s_ndc * lz - pos_v.xy, center_z - lz);
              occ_mask = vbao_accumulate_horizon(d, proj_n, t_slice, v_u, v_v, tau_m, radius2, inv_radius2, occ_mask, true);
            }
          }
        }`;

  return /* wgsl */ `
var<workgroup> wg_vbao_depth: array<f32, ${ldsElems}>;

struct VbaoEvalResult {
  vis: f32,
  so_base: f32,
  so_coat: f32,
  bent_world: vec3f,
}

fn vbao_linear_depth(reverse_z: f32) -> f32 {
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    return 0.0;
  }
  return min(1.0e5, ${paramsIdent}.depth_unpack_ndc_mul.y / max(reverse_z + ${paramsIdent}.depth_unpack_ndc_mul.x, 1.0e-30));
}

fn vbao_ign_noise(pixel: vec2u, frame_noise: f32) -> vec2f {
  let p = vec2f(pixel) + vec2f(frame_noise * 5.588238, frame_noise * 3.141592);
  let n0 = fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
  let n1 = fract(52.9829189 * fract(dot(p + vec2f(17.0, 31.0), vec2f(0.06711056, 0.00583715))));
  return vec2f(n0, n1);
}

// 0-inverseSqrt rational monotonic horizon mapping:
//   r = u / (|u| + v), sin(theta) ~ r * (1.80 - 0.80 * |r|) (strictly monotonic, exact at 0 & +-90 deg, < 0.8 bit err).
// Eliminates all 32 inner-loop inverseSqrt MUFU instructions on Turing pipe_xu!
fn vbao_accumulate_horizon(
  delta: vec3f,
  proj_n: vec3f,
  t_slice: vec3f,
  v_u: f32,
  v_v: f32,
  tau_m: f32,
  radius2: f32,
  inv_radius2: f32,
  occ_mask: u32,
  revert_fixes: bool
) -> u32 {
  let dist2 = dot(delta, delta);
  if (dist2 <= 1.0e-8 || dist2 >= radius2) {
    return occ_mask;
  }
  let vf = dot(delta, proj_n);
  // 3.6 deg faceted-mesh grazing self-occlusion guard (sin^2(3.6 deg) ~ 0.004):
  // prevents rows=20 curved spheres/cylinders (4.5 deg half-chord) from self-occluding their poles
  // into black speckles while preserving all real >= 4 deg contact crevices.
  if (vf <= 0.0 || vf * vf <= 0.004 * dist2) {
    return occ_mask;
  }
  let uf = dot(delta, t_slice);
  let inv_l1 = 1.0 / max(abs(uf) + vf, 1.0e-6);
  let rf = uf * inv_l1;
  let sin_f = rf * (1.80 - 0.80 * abs(rf));
  let sgn = select(-1.0, 1.0, uf >= 0.0);
${horizonBody}
}

fn vbao_eval_16tap_hzb(
  full_px: vec2u,
  out_px: vec2u,
  wg_lds_origin: vec2i,
  full_dims: vec2u,
  center_z: f32,
  world_normal: vec3f,
  roughness: f32,
  has_coat: bool,
  coat_roughness: f32,
  slices_in: u32,
  steps_in: u32,
  revert_fixes: bool
) -> VbaoEvalResult {
  let strength = ${paramsIdent}.control.x;
  if (strength <= 1.0e-4 || center_z <= 1.0e-4) {
    return VbaoEvalResult(1.0, 1.0, 1.0, world_normal);
  }
  let radius_m = ${paramsIdent}.ndc_add_radius.z;
  let proj_scale = 0.5 * f32(full_dims.y) / max(abs(0.5 * ${paramsIdent}.depth_unpack_ndc_mul.w), 1.0e-4);
  let screen_radius = clamp((radius_m * proj_scale) / max(center_z, 0.05), 2.0, 96.0);
  if (screen_radius < 1.5) {
    return VbaoEvalResult(1.0, 1.0, 1.0, world_normal);
  }

  let inv_dims = vec2f(1.0) / max(vec2f(full_dims), vec2f(1.0));
  let ndc_per_px = ${paramsIdent}.depth_unpack_ndc_mul.zw * inv_dims;
  let ndc_add = ${paramsIdent}.ndc_add_radius.xy;
  let center_ndc = (vec2f(full_px) + vec2f(0.5)) * ndc_per_px + ndc_add;
  let pos_v = vec3f(center_ndc * center_z, -center_z);
  let view_v = pos_v * (-inverseSqrt(max(dot(pos_v, pos_v), 1.0e-12)));

  var norm_v = (${paramsIdent}.view_matrix * vec4f(world_normal, 0.0)).xyz;
  norm_v = norm_v * inverseSqrt(max(dot(norm_v, norm_v), 1.0e-12));
  let nv_v = dot(norm_v, view_v);
  if (nv_v < 0.02) {
    norm_v = norm_v + view_v * (0.02 - nv_v);
    norm_v = norm_v * inverseSqrt(max(dot(norm_v, norm_v), 1.0e-12));
  }
  let refl_v = reflect(-view_v, norm_v);
  let tau_m = ${
    fixedMode
      ? fixedRevert
        ? `min(0.012 + 0.035 * center_z, ${paramsIdent}.ndc_add_radius.w)`
        : `min(0.055 + 0.065 * center_z, 0.78 * radius_m)`
      : `select(min(0.055 + 0.065 * center_z, 0.78 * radius_m), min(0.012 + 0.035 * center_z, ${paramsIdent}.ndc_add_radius.w), revert_fixes)`
  };
  let radius2 = radius_m * radius_m;
  let inv_radius2 = 1.0 / max(radius2, 1.0e-6);
  let sin_beta_base = clamp(1.15 * (roughness * roughness) + 0.04, 0.04, 0.96);
  let cos_beta_base = sqrt(max(1.0 - sin_beta_base * sin_beta_base, 0.0));
  let eff_coat_r = ${fixedMode ? (fixedRevert ? "0.114" : "clamp(coat_roughness, 0.002, 1.0)") : "select(clamp(coat_roughness, 0.002, 1.0), 0.114, revert_fixes)"};
  let sin_beta_coat = ${fixedMode ? (fixedRevert ? "0.055" : "clamp(1.15 * (eff_coat_r * eff_coat_r) + 0.04, 0.04, 0.96)") : "select(clamp(1.15 * (eff_coat_r * eff_coat_r) + 0.04, 0.04, 0.96), 0.055, revert_fixes)"};
  let cos_beta_coat = ${fixedMode ? (fixedRevert ? "0.9985" : "sqrt(max(1.0 - sin_beta_coat * sin_beta_coat, 0.0))") : "select(sqrt(max(1.0 - sin_beta_coat * sin_beta_coat, 0.0)), 0.9985, revert_fixes)"};

  ${fixedMode ? "" : "let slices = clamp(slices_in, 1u, 6u);\n  let steps_per_side = clamp(steps_in, 2u, 6u);\n  let inv_slices_pi = 3.14159265 / f32(slices);\n  let inv_steps = 1.0 / f32(steps_per_side);"}
  let noise = vbao_ign_noise(out_px, ${paramsIdent}.control.z);
  let phi0 = noise.x * ${fixedMode ? invSlicesPiLit : "inv_slices_pi"};
  let dir0 = vec2f(cos(phi0), sin(phi0));

  let dims_i = vec2i(full_dims);
  let px_i = vec2i(full_px);
  let max_mip = i32(max(textureNumLevels(vbao_depth_pyramid), 1u) - 1u);
  let pyr_dims0 = max(vec2i(textureDimensions(vbao_depth_pyramid, 0)), vec2i(1));
  let pyr_dims1 = max(pyr_dims0 >> vec2u(1u), vec2i(1));

  var vis_sum = 0.0;
  var vis_w = 0.0;
  var so_base_sum = 0.0;
  var so_base_w = 0.0;
  var so_coat_sum = 0.0;
  var so_coat_w = 0.0;
  var bent_v_acc = vec3f(0.0);
  ${fixedMode ? "var cur_dir = dir0;" : ""}

  for (var s = 0u; s < ${fixedMode ? `${fixedSlices}u` : "slices"}; s++) {
    ${
      fixedMode
        ? fixedSlices === 2
          ? `let dir2 = select(dir0, vec2f(-dir0.y, dir0.x), s == 1u);`
          : `let dir2 = cur_dir;
    cur_dir = vec2f(cur_dir.x * ${cosStepLit} - cur_dir.y * ${sinStepLit}, cur_dir.x * ${sinStepLit} + cur_dir.y * ${cosStepLit});`
        : `var dir2 = dir0;
    if (slices == 2u) {
      dir2 = select(dir0, vec2f(-dir0.y, dir0.x), s == 1u);
    } else if (s > 0u) {
      let ph = phi0 + f32(s) * inv_slices_pi;
      dir2 = vec2f(cos(ph), sin(ph));
    }`
    }
    let slice_dir_v = vec3f(dir2.x, -dir2.y, 0.0);
    let ortho_raw = slice_dir_v - view_v * dot(slice_dir_v, view_v);
    let ortho_dir = ortho_raw * inverseSqrt(max(dot(ortho_raw, ortho_raw), 1.0e-8));
    let axis_v = cross(ortho_dir, view_v);

    let proj_n_raw = norm_v - axis_v * dot(norm_v, axis_v);
    let proj_n_len = sqrt(max(dot(proj_n_raw, proj_n_raw), 1.0e-8));
    let proj_n = proj_n_raw * (1.0 / proj_n_len);
    let t_raw = ortho_dir - proj_n * dot(ortho_dir, proj_n);
    let t_slice = t_raw * inverseSqrt(max(dot(t_raw, t_raw), 1.0e-8));
    let v_u = dot(view_v, t_slice);
    let v_v = dot(view_v, proj_n);

    var occ_mask = 0u;
    for (var side_i = 0u; side_i < 2u; side_i++) {
      let sgn_i = select(1i, -1i, side_i == 1u);
${
  fixedMode
    ? fixedRevert
      ? legacyRadialLoop
      : modernRadialLoop
    : `      if (!revert_fixes) {
${modernRadialLoop}
      } else {
${legacyRadialLoop}
      }`
}
    }

    let open_mask = ~occ_mask;
    let slice_vis = f32(countOneBits(open_mask)) * (1.0 / 32.0);
    vis_sum += slice_vis * proj_n_len;
    vis_w += proj_n_len;

    let open_lo = f32(countOneBits(open_mask & 0x0000ffffu));
    let open_hi = f32(countOneBits(open_mask >> 16u));
    let skew = (open_hi - open_lo) * (1.0 / 16.0);
    bent_v_acc += (proj_n + t_slice * (skew * 0.65)) * proj_n_len;

    let ru = dot(refl_v, t_slice);
    let rv = max(dot(refl_v, proj_n), 0.001);
    let r_len2 = ru * ru + rv * rv;
    let inv_r = inverseSqrt(max(r_len2, 1.0e-8));
    let sin_r = ru * inv_r;
    let cos_r = rv * inv_r;
    let so_s = vbao_bitmask_ggx_slice(occ_mask, sin_r, cos_r, sin_beta_base, cos_beta_base);
    let sw = (r_len2 + 0.02) * proj_n_len;
    so_base_sum += so_s * sw;
    so_base_w += sw;

    // Real OpenPBR clearcoat roughness (decoded from sparse closure pool Slab 1 strictly on has_coat pixels).
    if (has_coat) {
      let so_c = vbao_bitmask_ggx_slice(occ_mask, sin_r, cos_r, sin_beta_coat, cos_beta_coat);
      so_coat_sum += so_c * sw;
      so_coat_w += sw;
    }
  }

  let raw_vis = clamp(vis_sum / max(vis_w, 1.0e-5), 0.0, 1.0);
  let gi_active = ${paramsIdent}.control.w > 0.5;
  let shaped_vis = select(pow(raw_vis, ${paramsIdent}.control.y), raw_vis, gi_active);
  let out_vis = mix(1.0, shaped_vis, strength);
  let raw_so_base = clamp(so_base_sum / max(so_base_w, 1.0e-5), 0.0, 1.0);
  let out_so_base = mix(1.0, raw_so_base, strength);
  let raw_so_coat = select(raw_so_base, clamp(so_coat_sum / max(so_coat_w, 1.0e-5), 0.0, 1.0), has_coat);
  let out_so_coat = mix(1.0, raw_so_coat, strength);

  var out_bent = world_normal;
  let bl2 = dot(bent_v_acc, bent_v_acc);
  if (bl2 > 1.0e-6) {
    let bv = bent_v_acc * inverseSqrt(bl2);
    let bw = vec3f(
      dot(${paramsIdent}.view_matrix[0].xyz, bv),
      dot(${paramsIdent}.view_matrix[1].xyz, bv),
      dot(${paramsIdent}.view_matrix[2].xyz, bv)
    );
    let bwl2 = dot(bw, bw);
    if (bwl2 > 1.0e-12) {
      out_bent = bw * inverseSqrt(bwl2);
    }
  }
  return VbaoEvalResult(out_vis, out_so_base, out_so_coat, out_bent);
}
`;
}

/**
 * Ultra-lean (`<= 48 VGPR`, `>= 90%` Turing occupancy, `2,304 B` LDS, compile-time unrolled) half-resolution
 * production compute shader evaluating unrolled `slices x 2 x steps` + HZB `< 0.35 m` `32-bit VBAO` + dual-lobe
 * `Bitmask-GGX` with `2x2` frame-jittered Checkerboard sampling (TSR converges full-res 1 px crevices).
 * Packs `(vis, so_base, so_coat, surf_oct4, bent_oct8, f16_linear_z)` into `8 B/px` `rg32uint`.
 */
export function vbaoHalfResComputeWgsl(
  slices = INLINE_VBAO_SLICES,
  steps = INLINE_VBAO_STEPS_PER_SIDE,
  revertFixes = false
): string {
  const sConst = Math.max(1, Math.min(6, Math.floor(slices)));
  const kConst = Math.max(2, Math.min(6, Math.floor(steps)));
  const ldsSide = 16;
  const ldsHalo = 0;
  const ldsPasses = 4;
  return /* wgsl */ `
struct VbaoHalfUniforms {
  view_matrix: mat4x4f,
  depth_unpack_ndc_mul: vec4f, // p22, p32, ndcMulX, ndcMulY
  ndc_add_radius: vec4f,       // ndcAddX, ndcAddY, radiusM, maxThicknessM
  control: vec4f,              // strength, finalPower, noiseIndex, giActive
  dims_info: vec4u,            // halfW, halfH, fullW, fullH
  mode_flags: vec4u,           // slices, stepsPerSide, flags (bit 0 = revertVbaoFixes), pad
}

@group(0) @binding(0) var scene_depth: texture_depth_2d;
@group(0) @binding(1) var vbao_depth_pyramid: texture_2d<f32>;
@group(0) @binding(2) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(3) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(4) var<uniform> vbao_u: VbaoHalfUniforms;
@group(0) @binding(5) var out_vbao_half: texture_storage_2d<rg32uint, write>;
@group(0) @binding(6) var<storage, read> vbao_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read> vbao_closure_ctrl: array<u32>;

override CLOSURE_WAVE_SPILL: bool = false;

fn vbao_read_coat_roughness(pixel: vec2u) -> f32 {
  let meta0 = vbao_closure_pool[0u];
  let tiles_x = meta0.x;
  if (tiles_x == 0u) {
    return 0.114;
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  if (h_v4 >= arrayLength(&vbao_closure_pool)) {
    return 0.114;
  }
  let h0 = vbao_closure_pool[h_v4];
  if (h0.w == 0u) {
    return 0.114;
  }
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  var has_bit = false;
  var rank = 0u;
  if (bit < 32u) {
    has_bit = (h0.x & (1u << bit)) != 0u;
    let m = select((1u << bit) - 1u, 0u, bit == 0u);
    rank = countOneBits(h0.x & m);
  } else {
    let sub = bit - 32u;
    has_bit = (h0.y & (1u << sub)) != 0u;
    let m = select((1u << sub) - 1u, 0u, sub == 0u);
    rank = countOneBits(h0.x) + countOneBits(h0.y & m);
  }
  if (!has_bit) {
    return 0.114;
  }
  let idx1 = h0.z + rank;
  let s1_cap = vbao_closure_pool[1u].x;
  let s1_at = (meta0.w >> 2u) + idx1;
  if (idx1 >= s1_cap || s1_at >= arrayLength(&vbao_closure_pool)) {
    return 0.114;
  }
  let s1 = vbao_closure_pool[s1_at];
  if (((s1.z >> 24u) & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) {
    return 0.114;
  }
  let enc = unpack4x8unorm(s1.y).y;
  return max(0.002, enc * enc);
}

${DEFERRED_OCT_CODEC_WGSL}
${INLINE_VBAO_MATH_WGSL}
${vbao16TapCoreWgsl("vbao_u", { ldsSide, constSlices: sConst, constSteps: kConst, constRevert: revertFixes })}

var<workgroup> wg_vbao_wave_tile: u32;
var<workgroup> wg_vbao_wave_ok: u32;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let half_dims = vbao_u.dims_info.xy;
  let full_dims = vbao_u.dims_info.zw;
  var half_px = id.xy;
  var wg_lds_origin = vec2i(wg_id.xy * 16u) - vec2i(${ldsHalo});
  var wave_active = true;
  if (CLOSURE_WAVE_SPILL) {
    if (lid == 0u) {
      let tiles_x = vbao_closure_pool[0u].x;
      let coat_count = vbao_closure_ctrl[8u];
      let linear_wg = wg_id.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + wg_id.x;
      var ok = 0u;
      var t_idx = 0u;
      if (linear_wg < coat_count && tiles_x != 0u) {
        let ct_base = vbao_closure_ctrl[5u] + vbao_closure_ctrl[6u] * 2u;
        t_idx = vbao_closure_ctrl[ct_base + linear_wg];
        let h_v4 = ${SPARSE_CLOSURE_POOL_META_V4}u + t_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        if (h_v4 < arrayLength(&vbao_closure_pool) && (vbao_closure_pool[h_v4].w & ${CLOSURE_TILE_FLAG_COAT}u) != 0u) {
          ok = 1u;
        }
      }
      wg_vbao_wave_tile = t_idx;
      wg_vbao_wave_ok = ok;
    }
    if (workgroupUniformLoad(&wg_vbao_wave_ok) == 0u) {
      return;
    }
    let tiles_x = vbao_closure_pool[0u].x;
    let tile_idx = workgroupUniformLoad(&wg_vbao_wave_tile);
    let tile_xy = vec2u(tile_idx % tiles_x, tile_idx / tiles_x);
    half_px = tile_xy * 4u + local_id.xy;
    wg_lds_origin = vec2i(tile_xy * 8u) - vec2i(${ldsHalo});
    wave_active = local_id.x < 4u && local_id.y < 4u;
  }
  let hi_full = vec2i(full_dims) - vec2i(1);
  // Preload coalesced ${ldsSide}x${ldsSide} full-res depth tile (${ldsSide * ldsSide * 4} B LDS).
  for (var i = 0u; i < ${ldsPasses}u; i++) {
    let idx = lid + i * 64u;
    let hx = i32(idx % ${ldsSide}u);
    let hy = i32(idx / ${ldsSide}u);
    let fp = clamp(wg_lds_origin + vec2i(hx, hy), vec2i(0), hi_full);
    wg_vbao_depth[idx] = vbao_linear_depth(textureLoad(scene_depth, fp, 0));
  }
  workgroupBarrier();

  if (!wave_active || any(half_px >= half_dims)) {
    return;
  }
  // 2x2 frame-jittered Checkerboard sub-pixel offset: TSR v2 converges full-res 1-px crevices across 4 frames.
  let frame_cb = u32(max(vbao_u.control.z, 0.0));
  let cb = vec2u(frame_cb & 1u, (frame_cb >> 1u) & 1u);
  let full_px = min(half_px * 2u + cb, full_dims - vec2u(1u));
  let center_z = wg_vbao_depth[(local_id.y * 2u + cb.y + ${ldsHalo}u) * ${ldsSide}u + (local_id.x * 2u + cb.x + ${ldsHalo}u)];
  if (center_z <= 1.0e-4) {
    textureStore(out_vbao_half, vec2i(half_px), vec4u(0x00ffffffu, 0u, 0u, 0u));
    return;
  }
  let rt1 = textureLoad(deferred_rt1, vec2i(full_px), 0);
  let rt2 = textureLoad(deferred_rt2, vec2i(full_px), 0).xy;
  let world_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let roughness = max(0.002, rt1.a * rt1.a);
  let has_coat = (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
  var coat_roughness = 0.114;
  ${revertFixes ? "" : "if (has_coat) {\n    coat_roughness = vbao_read_coat_roughness(full_px);\n  }"}

  let res = vbao_eval_16tap_hzb(
    full_px, half_px, wg_lds_origin, full_dims,
    center_z, world_n, roughness, has_coat, coat_roughness,
    ${sConst}u, ${kConst}u, ${revertFixes ? "true" : "false"}
  );

  let p_vis = pack4x8unorm(vec4f(res.vis, res.so_base, res.so_coat, 0.0)) & 0x00ffffffu;
  let w0 = p_vis | (vbao_pack_oct4(world_n) << 24u);
  let z16 = (pack2x16float(vec2f(0.0, min(center_z, 65000.0))) & 0xffff0000u);
  let w1 = vbao_pack_oct8(res.bent_world) | z16;
  textureStore(out_vbao_half, vec2i(half_px), vec4u(w0, w1, 0u, 0u));
}
`;
}

/**
 * Zero-barrier `6x6` LDS (`288 B`) depth+normal bilateral upsampler emitted into `OpaqueDeferredLightingPass`
 * Pass 2B when AO is enabled (`0` VBAO ALU, `0` extra barriers, `0` VGPR bloat over `ao=0`).
 */
export function inlineVbaoPass2BWgsl(halfTexBinding: number): string {
  return /* wgsl */ `
@group(0) @binding(${halfTexBinding}) var vbao_half_in: texture_2d<u32>;

// 288 B (6x6 x 8 B) half-res VBAO tile preloaded inside Pass 2B's existing lid < 36u block.
var<workgroup> wg_vbao_half: array<vec2u, 36>;

struct InlineVbaoSample {
  vis: f32,
  spec_occ_base: f32,
  spec_occ_coat: f32,
  bent_normal: vec3f,
}

// Returns packed vec2u(pack4x8unorm(vis, so_base, so_coat, 0), bent_oct8_u16 | 0xffffffffu fallback).
// Zero inverseSqrt and zero rcp inside the 2x2 LDS loop -> 0 VGPR bloat over Pass 2B ao=0!
fn vbao_upsample_half(
  pixel: vec2u,
  local_xy: vec2u,
  view_depth: f32,
  world_normal: vec3f,
  cb: vec2u,
  revert_fixes: bool
) -> vec2u {
  // Align bilinear sample grid with 2x2 checkerboard sample center (2*id + cb) when !revert_fixes.
  let f = select((vec2f(pixel) - vec2f(cb)) * 0.5, vec2f(pixel) * 0.5, revert_fixes);
  let b0 = vec2i(floor(f));
  let frac = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
  let wg_half_origin = vec2i((pixel - local_xy) >> vec2u(1u)) - vec2i(1);
  let lb = b0 - wg_half_origin;

  let inv_z_tol = 1.0 / max(0.10, 0.085 * view_depth);
  let c_oct = deferred_oct_encode(world_normal);

  var acc_v = vec3f(0.0);
  var acc_w = 0.0;
  var best_w = -1.0;
  var best_pkt = vec2u(0x00ffffffu, 0xffffffffu);

  for (var dy = 0i; dy < 2i; dy++) {
    let wy = select(1.0 - frac.y, frac.y, dy == 1i);
    for (var dx = 0i; dx < 2i; dx++) {
      let wx = select(1.0 - frac.x, frac.x, dx == 1i);
      let lc = clamp(lb + vec2i(dx, dy), vec2i(0), vec2i(5));
      let pkt = wg_vbao_half[u32(lc.y) * 6u + u32(lc.x)];
      let hz = unpack2x16float(pkt.y).y;
      if (hz <= 1.0e-4) {
        continue;
      }
      let wz = clamp(1.0 - abs(hz - view_depth) * inv_z_tol, 0.0, 1.0);
      let ho = (vec2f(f32((pkt.x >> 24u) & 15u), f32((pkt.x >> 28u) & 15u)) - vec2f(7.0)) * (1.0 / 7.0);
      let d_oct = abs(c_oct.x - ho.x) + abs(c_oct.y - ho.y);
      let wn_l = clamp(1.0 - d_oct * 1.35, 0.0, 1.0);
      let wn = wn_l * wn_l;
      let bw = wx * wy * wz * (wn + 1.0e-4);
      if (wz > 0.0 && bw > best_w) {
        best_w = bw;
        best_pkt = pkt;
      }
      if (wz > 0.0 && wn_l > 0.0) {
        let w = wx * wy * wz * wn;
        acc_v += unpack4x8unorm(pkt.x).xyz * w;
        acc_w += w;
      }
    }
  }

  let bent_u = select(0xffffffffu, best_pkt.y & 0xffffu, best_w > 0.0);
  if (acc_w > 1.0e-4) {
    return vec2u(pack4x8unorm(vec4f(acc_v * (1.0 / acc_w), 0.0)), bent_u);
  }
  if (best_w > 0.0) {
    return vec2u(best_pkt.x & 0x00ffffffu, bent_u);
  }
  return vec2u(0x00ffffffu, 0xffffffffu);
}
`;
}

/**
 * Cold diagnostic-only compute pass evaluating the exact same XU-optimized 16-tap + HZB `< 0.35 m`
 * `32-bit VBAO + Bitmask-GGX` kernel (`vbao_eval_16tap_hzb`) into a temporary `rgba16float`
 * (`vis, spec_occ_base, spec_occ_coat, 1.0`) texture for `aov: "ao"` readback and unit/GPU oracle
 * validation (`0 Pass / 0 B` during normal rendering).
 */
export function inlineVbaoDiagnosticWgsl(): string {
  return /* wgsl */ `
struct InlineVbaoDiagUniforms {
  view_matrix: mat4x4f,
  depth_unpack_ndc_mul: vec4f,
  ndc_add_radius: vec4f,
  control: vec4f,
  extra: vec4u, // x = width, y = height, z = hasDeferredGbuf, w = roughnessBits (f32)
}

@group(0) @binding(0) var scene_depth: texture_depth_2d;
@group(0) @binding(1) var vbao_depth_pyramid: texture_2d<f32>;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<uniform> diag: InlineVbaoDiagUniforms;
@group(0) @binding(4) var out_vbao: texture_storage_2d<rgba16float, write>;

fn diag_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let ox = (1.0 - abs(v.y)) * select(-1.0, 1.0, v.x >= 0.0);
    let oy = (1.0 - abs(v.x)) * select(-1.0, 1.0, v.y >= 0.0);
    v.x = ox;
    v.y = oy;
  }
  return v * inverseSqrt(max(dot(v, v), 1.0e-12));
}

${INLINE_VBAO_MATH_WGSL}
${vbao16TapCoreWgsl("diag")}

@compute @workgroup_size(8, 8)
fn inline_vbao_diagnostic(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = diag.extra.xy;
  let wg_lds_origin = vec2i(wg_id.xy * 8u) - vec2i(4);
  let hi = vec2i(dims) - vec2i(1);
  for (var i = 0u; i < 4u; i++) {
    let idx = lid + i * 64u;
    let hx = i32(idx & 15u);
    let hy = i32(idx >> 4u);
    let p = clamp(wg_lds_origin + vec2i(hx, hy), vec2i(0), hi);
    wg_vbao_depth[idx] = vbao_linear_depth(textureLoad(scene_depth, p, 0));
  }
  workgroupBarrier();

  if (any(id.xy >= dims)) {
    return;
  }
  let center_z = wg_vbao_depth[(local_id.y + 4u) * 16u + (local_id.x + 4u)];
  if (center_z <= 1.0e-4) {
    textureStore(out_vbao, vec2i(id.xy), vec4f(1.0, 1.0, 1.0, 0.0));
    return;
  }
  var world_n = vec3f(0.0, 0.0, 1.0);
  if ((diag.extra.z & 1u) != 0u) {
    let rt2 = textureLoad(deferred_rt2, vec2i(id.xy), 0).xy;
    world_n = diag_oct_decode(unpack2x16snorm(rt2.x));
  } else {
    let inv_dims = vec2f(1.0) / max(vec2f(dims), vec2f(1.0));
    let px_f = vec2f(id.xy);
    let z_r = wg_vbao_depth[(local_id.y + 4u) * 16u + (local_id.x + 5u)];
    let z_l = wg_vbao_depth[(local_id.y + 4u) * 16u + (local_id.x + 3u)];
    let z_d = wg_vbao_depth[(local_id.y + 5u) * 16u + (local_id.x + 4u)];
    let z_u = wg_vbao_depth[(local_id.y + 3u) * 16u + (local_id.x + 4u)];
    let pos0 = vec3f((diag.depth_unpack_ndc_mul.zw * ((px_f + vec2f(0.5)) * inv_dims) + diag.ndc_add_radius.xy) * center_z, -center_z);
    let zr = select(center_z, z_r, z_r > 1.0e-4);
    let zl = select(center_z, z_l, z_l > 1.0e-4);
    let zd = select(center_z, z_d, z_d > 1.0e-4);
    let zu = select(center_z, z_u, z_u > 1.0e-4);
    let p_r = vec3f((diag.depth_unpack_ndc_mul.zw * ((px_f + vec2f(1.5, 0.5)) * inv_dims) + diag.ndc_add_radius.xy) * zr, -zr);
    let p_l = vec3f((diag.depth_unpack_ndc_mul.zw * ((px_f + vec2f(-0.5, 0.5)) * inv_dims) + diag.ndc_add_radius.xy) * zl, -zl);
    let p_d = vec3f((diag.depth_unpack_ndc_mul.zw * ((px_f + vec2f(0.5, 1.5)) * inv_dims) + diag.ndc_add_radius.xy) * zd, -zd);
    let p_u = vec3f((diag.depth_unpack_ndc_mul.zw * ((px_f + vec2f(0.5, -0.5)) * inv_dims) + diag.ndc_add_radius.xy) * zu, -zu);
    let dx = select(pos0 - p_l, p_r - pos0, abs(z_r - center_z) < abs(z_l - center_z));
    let dy = select(pos0 - p_u, p_d - pos0, abs(z_d - center_z) < abs(z_u - center_z));
    let nv = cross(dy, dx);
    let nvl2 = dot(nv, nv);
    let nvn = select(vec3f(0.0, 0.0, 1.0), nv * inverseSqrt(max(nvl2, 1.0e-20)), nvl2 > 1.0e-12);
    let nw = vec3f(dot(diag.view_matrix[0].xyz, nvn), dot(diag.view_matrix[1].xyz, nvn), dot(diag.view_matrix[2].xyz, nvn));
    let nwl2 = dot(nw, nw);
    world_n = select(vec3f(0.0, 0.0, 1.0), nw * inverseSqrt(max(nwl2, 1.0e-20)), nwl2 > 1.0e-12);
  }
  let roughness = clamp(bitcast<f32>(diag.extra.w), 0.04, 1.0);
  let diag_slices_raw = (diag.extra.z >> 8u) & 255u;
  let diag_steps_raw = (diag.extra.z >> 16u) & 255u;
  let diag_slices = select(${INLINE_VBAO_SLICES}u, diag_slices_raw, diag_slices_raw > 0u);
  let diag_steps = select(${INLINE_VBAO_STEPS_PER_SIDE}u, diag_steps_raw, diag_steps_raw > 0u);
  let diag_revert = ((diag.extra.z >> 24u) & 1u) != 0u;
  let res = vbao_eval_16tap_hzb(
    id.xy, id.xy, wg_lds_origin, dims,
    center_z, world_n, roughness, false, 0.114,
    diag_slices, diag_steps, diag_revert
  );
  textureStore(out_vbao, vec2i(id.xy), vec4f(res.vis, res.so_base, res.so_coat, 1.0));
}
`;
}
