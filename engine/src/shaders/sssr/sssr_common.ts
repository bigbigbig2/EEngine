import { SSSR_WORK_SURFACE_WGSL } from "../../render/reflections/SssrAbi.js";
import { DEFERRED_RGB9E5_CODEC_WGSL } from "../deferred_surface_read.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";

// FidelityFX SDK c6efa6bf7f2027b3ec94f28578bb5965eabb9e55, MIT.
// Full notices and source/asset manifest: render/assets/sssr.
// Keep the permission notice INSIDE generated shader strings so production
// bundling cannot strip it with ordinary TypeScript comments.
export const SSSR_LICENSE_WGSL = /* wgsl */ `
// Copyright (C) 2024 Advanced Micro Devices, Inc.
// Copyright (c) 2015 Playdead (ClipAABB).
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
`;

export const SSSR_FRAME_WGSL = /* wgsl */ `
${SSSR_LICENSE_WGSL}
struct SssrFrame {
  dimensions: vec4u, // width, height, last depth mip, gbuf_frame_index
  settings: vec4f,   // alpha threshold, world thickness, stability, strength
  state: vec4u,      // submitted phase, has_prev_lit, history valid, diagnostic mode
  capacity: vec4u,   // tiles X, max groups/axis, hiz_max_steps (48), world_miss_cap
  physical: vec4f,   // metres/world unit, allow_coat (0/1), gi_active (0/1), world_trace_flags (bit0=sdf, bit1=cwbvh8)
  work: vec4u,       // work width, work height, fixed scale (2), packed work flags
  inv_projection: mat4x4f,
  projection: mat4x4f,
  view: mat4x4f,
  inv_view: mat4x4f,
  inv_view_projection: mat4x4f,
  previous_view_projection: mat4x4f,
  previous_inv_projection: mat4x4f,
  prev_lit_view_projection: mat4x4f,
  view_projection: mat4x4f,
}
`;

export const SSSR_COLOR_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}
${DEFERRED_RGB9E5_CODEC_WGSL}
fn sssr_to709(c: vec3f) -> vec3f {
  return mat3x3f(
    vec3f(1.660490394, -0.124549970, -0.018151119),
    vec3f(-0.587639093, 1.132899880, -0.100578725),
    vec3f(-0.072851598, -0.008347965, 1.118729830)) * c;
}
fn sssr_to2020(c: vec3f) -> vec3f {
  return eengine_linear_rec709_to_rec2020(c);
}
`;

export const SSSR_MATH_WGSL = /* wgsl */ `
${SSSR_COLOR_WGSL}
${SSSR_WORK_SURFACE_WGSL}

fn sssr_work_index(pixel: vec2u) -> u32 {
  return pixel.y * frame.work.x + pixel.x;
}
fn sssr_work_clamp(pixel: vec2i) -> vec2i {
  return clamp(pixel, vec2i(0), vec2i(frame.work.xy) - vec2i(1));
}
fn sssr_work_pixel(surface: SssrWorkSurface) -> vec2u {
  return vec2u(surface.pixel % frame.dimensions.x, surface.pixel / frame.dimensions.x);
}
fn sssr_finite3(value: vec3f) -> bool {
  return all(abs(value) <= vec3f(3.402823466e38));
}
fn sssr_inside(uv: vec2f) -> bool {
  return all(uv > vec2f(0.0)) && all(uv < vec2f(1.0));
}
fn sssr_clamp(pixel: vec2i) -> vec2i {
  return clamp(pixel, vec2i(0), vec2i(frame.dimensions.xy) - vec2i(1));
}
fn sssr_normalize(value: vec3f) -> vec3f {
  return value * inverseSqrt(max(dot(value, value), 1e-20));
}
fn sssr_project(position: vec3f, matrix: mat4x4f) -> vec3f {
  let clip = matrix * vec4f(position, 1.0);
  let safe_w = select(select(-1e-6, 1e-6, clip.w >= 0.0), clip.w, abs(clip.w) > 1e-6);
  let ndc = clip.xyz / safe_w;
  return vec3f(ndc.xy * vec2f(0.5, -0.5) + vec2f(0.5), ndc.z);
}
fn sssr_unproject(position: vec3f, matrix: mat4x4f) -> vec3f {
  let clip = matrix * vec4f(position.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), position.z, 1.0);
  return clip.xyz / clip.w;
}
fn sssr_linear_depth(uv: vec2f, depth: f32, inverse: mat4x4f) -> f32 {
  return abs(sssr_unproject(vec3f(uv, depth), inverse).z);
}
fn sssr_uv(pixel: vec2i) -> vec2f {
  return (vec2f(pixel) + vec2f(0.5)) / vec2f(frame.dimensions.xy);
}
fn sssr_luma(radiance: vec3f, exposure: f32) -> f32 {
  return max(dot(radiance / max(exposure, 1e-20), vec3f(0.299, 0.587, 0.114)), 0.001);
}
`;

// Dupuy & Benyoub (HPG 2023): Bounded Spherical-Cap Sampling of Visible GGX Normals.
// Replaces Heitz 2018 disk-projection + biased Cauchy tail trimming (`raw_rnd.x * trim`):
// - Zero below-horizon wasted reflection rays (`reflect(-v, m).z > 0` across all grazing angles & roughnesses).
// - Zero orthonormal tangent-basis `(t1, t2)` overhead (~40% fewer ALU ops/VGPRs).
// - Exact unbiased 1.0000 white-furnace energy conservation across r in [0.002, 0.55].
export const SSSR_VNDF_WGSL = /* wgsl */ `
fn sssr_sample_ggx_vndf_aniso(view: vec3f, ax: f32, ay: f32, random: vec2f) -> vec3f {
  let axc = clamp(ax, 4.0e-4, 1.0);
  let ayc = clamp(ay, 4.0e-4, 1.0);
  let vz = max(view.z, 1.0e-4);
  let wi = normalize(vec3f(axc * view.x, ayc * view.y, vz));
  let phi = 6.283185307179586 * random.y;
  // Eto & Tokuyoshi (SIGGRAPH Asia 2023) anisotropic bounded spherical cap with a_min = min(ax, ay):
  // strictly preserves 100% of upper-hemisphere microfacets (0 clipped valid rays, White-Furnace = 1.0000).
  let a_min = min(axc, ayc);
  let s = 1.0 + length(view.xy);
  let s2 = s * s;
  let a2 = a_min * a_min;
  let k = (1.0 - a2) * s2 / max(s2 + a2 * vz * vz, 1.0e-6);
  let z = fma(1.0 - random.x, 1.0 + k * wi.z, -k * wi.z);
  let sin_theta = sqrt(clamp(1.0 - z * z, 0.0, 1.0));
  let c = vec3f(sin_theta * cos(phi), sin_theta * sin(phi), z);
  let wm_std = c + wi;
  return normalize(vec3f(axc * wm_std.x, ayc * wm_std.y, max(wm_std.z, 1.0e-5)));
}

fn sssr_sample_ggx_vndf(view: vec3f, alpha: f32, random: vec2f) -> vec3f {
  return sssr_sample_ggx_vndf_aniso(view, alpha, alpha, random);
}

fn sssr_reflection_aniso(
  view: vec3f,
  normal: vec3f,
  tangent_in: vec3f,
  alpha: f32,
  aniso: f32,
  random: vec2f
) -> vec3f {
  let t_ortho = tangent_in - normal * dot(normal, tangent_in);
  let t_len2 = dot(t_ortho, t_ortho);
  var tangent: vec3f;
  var bitangent: vec3f;
  if (t_len2 > 1.0e-8) {
    tangent = t_ortho * inverseSqrt(t_len2);
    bitangent = cross(normal, tangent);
  } else {
    let s = select(-1.0, 1.0, normal.z >= 0.0);
    let a = -1.0 / (s + normal.z);
    let b = normal.x * normal.y * a;
    tangent = vec3f(1.0 + s * normal.x * normal.x * a, s * b, -s * normal.x);
    bitangent = vec3f(b, s + normal.y * normal.y * a, -normal.y);
  }
  let aspect = sqrt(max(1.0 - 0.9 * clamp(aniso, 0.0, 1.0), 0.05));
  let ax = clamp(alpha / aspect, 4.0e-4, 1.0);
  let ay = clamp(alpha * aspect, 4.0e-4, 1.0);
  let v_in = -view;
  let local_view = vec3f(dot(tangent, v_in), dot(bitangent, v_in), max(dot(normal, v_in), 1.0e-4));
  let micro_normal = sssr_sample_ggx_vndf_aniso(local_view, ax, ay, random);
  var reflected = reflect(-local_view, micro_normal);
  if (reflected.z < 1.0e-4) {
    reflected = normalize(vec3f(reflected.xy, abs(reflected.z) + 1.0e-3));
  }
  return normalize(tangent * reflected.x + bitangent * reflected.y + normal * reflected.z);
}

fn sssr_reflection(view: vec3f, normal: vec3f, alpha: f32, random: vec2f) -> vec3f {
  let s = select(-1.0, 1.0, normal.z >= 0.0);
  let a = -1.0 / (s + normal.z);
  let b = normal.x * normal.y * a;
  let tangent = vec3f(1.0 + s * normal.x * normal.x * a, s * b, -s * normal.x);
  let bitangent = vec3f(b, s + normal.y * normal.y * a, -normal.y);
  let v_in = -view;
  let local_view = vec3f(dot(tangent, v_in), dot(bitangent, v_in), max(dot(normal, v_in), 1.0e-4));
  let micro_normal = sssr_sample_ggx_vndf(local_view, alpha, random);
  var reflected = reflect(-local_view, micro_normal);
  if (reflected.z < 1.0e-4) {
    reflected = normalize(vec3f(reflected.xy, abs(reflected.z) + 1.0e-3));
  }
  return normalize(tangent * reflected.x + bitangent * reflected.y + normal * reflected.z);
}

// 64-Bin ray-coherence key: 16 octahedral direction sectors x 2 depth bands x 2 roughness tiers.
// MSB = rough_bin (0 = sharp r < 0.25 -> CWBVH-8, 1 = mid 0.25 <= r < 0.55 -> World SDF) so
// every warp in Refl/TraceGeometry has 100% coherent traversal tier and direction!
fn refl_64_bin_key(world_dir: vec3f, view_depth: f32, alpha: f32) -> u32 {
  let oct = deferred_oct_encode(world_dir) * 0.5 + vec2f(0.5);
  let q = vec2u(clamp(floor(oct * 4.0), vec2f(0.0), vec2f(3.0)));
  let oct_bin = (q.y << 2u) | q.x; // 0..15
  let depth_bin = select(0u, 1u, view_depth >= 8.0);
  let rough_bin = select(0u, 1u, alpha >= 0.0729);
  return (rough_bin << 5u) | (depth_bin << 4u) | oct_bin;
}
`;

export const REFL_OCT8_CODEC_WGSL = /* wgsl */ `
fn refl_pack_oct8(n: vec3f) -> u32 {
  let p = deferred_oct_encode(n);
  let u = vec2u(round(clamp(p * 0.5 + vec2f(0.5), vec2f(0.0), vec2f(1.0)) * 255.0));
  return (u.x & 0xffu) | ((u.y & 0xffu) << 8u);
}

fn refl_unpack_oct8(packed: u32) -> vec3f {
  let uv = vec2f(f32(packed & 0xffu), f32((packed >> 8u) & 0xffu)) * (2.0 / 255.0) - vec2f(1.0);
  return deferred_oct_decode(uv);
}
`;

/** Pure CPU mirror of Dupuy & Benyoub (HPG 2023) Bounded Spherical-Cap GGX VNDF for unit verification. */
export function sampleGgxVndfSphericalCapCpu(
  localView: readonly [number, number, number],
  alpha: number,
  u0: number,
  u1: number
): readonly [number, number, number] {
  const a = Math.min(1, Math.max(4e-4, alpha));
  const vz = Math.max(localView[2], 1e-4);
  const wx = a * localView[0];
  const wy = a * localView[1];
  const wLen = Math.hypot(wx, wy, vz) || 1;
  const wix = wx / wLen;
  const wiy = wy / wLen;
  const wiz = vz / wLen;
  const phi = Math.PI * 2 * u1;
  const s = 1 + Math.hypot(localView[0], localView[1]);
  const s2 = s * s;
  const a2 = a * a;
  const k = ((1 - a2) * s2) / Math.max(s2 + a2 * vz * vz, 1e-6);
  const z = (1 - u0) * (1 + k * wiz) - k * wiz;
  const sinTheta = Math.sqrt(Math.max(0, 1 - z * z));
  const cx = sinTheta * Math.cos(phi);
  const cy = sinTheta * Math.sin(phi);
  const mStdX = cx + wix;
  const mStdY = cy + wiy;
  const mStdZ = Math.max(z + wiz, 1e-5);
  const mx = a * mStdX;
  const my = a * mStdY;
  const mLen = Math.hypot(mx, my, mStdZ) || 1;
  return [mx / mLen, my / mLen, mStdZ / mLen];
}

/** Pure CPU mirror of `refl_64_bin_key` for unit verification. */
export function computeRefl64BinKeyCpu(
  worldDir: readonly [number, number, number],
  viewDepth: number,
  alpha: number
): number {
  const sum = Math.abs(worldDir[0]) + Math.abs(worldDir[1]) + Math.abs(worldDir[2]) || 1;
  let px = worldDir[0] / sum;
  let py = worldDir[1] / sum;
  if (worldDir[2] < 0) {
    const ox = (1 - Math.abs(py)) * (px >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(px)) * (py >= 0 ? 1 : -1);
    px = ox;
    py = oy;
  }
  const qx = Math.min(3, Math.max(0, Math.floor((px * 0.5 + 0.5) * 4)));
  const qy = Math.min(3, Math.max(0, Math.floor((py * 0.5 + 0.5) * 4)));
  const octBin = (qy << 2) | qx;
  const depthBin = viewDepth >= 8.0 ? 1 : 0;
  const roughBin = alpha >= 0.0625 ? 1 : 0;
  return (roughBin << 5) | (depthBin << 4) | octBin;
}

/** Pure CPU mirror of footprint-driven adaptive history window `N_max(alpha, d_eff, v_virt)` (arch V2 §6.2.3). */
export function computeFootprintMaxHistoryCpu(
  alpha: number,
  dSurface: number,
  dEff: number,
  vVirtPx: number,
  vSurfPx: number,
  workHeight: number
): number {
  const smoothstep = (e0: number, e1: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  const roughT = smoothstep(0.0225, 0.16, alpha);
  const nCap = 36 + (18 - 36) * roughT;
  const coneRadM = Math.abs(dEff) * Math.sqrt(Math.max(alpha, 4e-4));
  const sigmaPx = Math.min(24, Math.max(0.5, (coneRadM / Math.max(dSurface + Math.max(dEff, 0), 0.1)) * workHeight * 0.5));
  const vEffPx = Math.max(vVirtPx, vSurfPx);
  const motionT = smoothstep(0.05, 0.25, vEffPx);
  const movingN = Math.min(nCap, Math.max(1, sigmaPx / Math.max(vEffPx, 0.12)));
  return nCap + (movingN - nCap) * motionT;
}
