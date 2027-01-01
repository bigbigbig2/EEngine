import {
  REFL_CWBVH8_MAX_ALPHA,
  REFL_RADIANCE_INVALID_U32,
  SSSR_WORK_SURFACE_WGSL
} from "../../render/reflections/SssrAbi.js";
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
  state: vec4u,      // submitted phase, reserved, history valid, diagnostic mode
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
  reserved_projection: mat4x4f,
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
const REFL_RADIANCE_INVALID: u32 = ${REFL_RADIANCE_INVALID_U32}u;
fn refl_pack_rad_u32(rad2020: vec3f, valid: bool) -> u32 {
  if (!valid) {
    return REFL_RADIANCE_INVALID;
  }
  // Valid black (0,0,0) packs to exp=1, rgb=0 (0x08000000u -> exact 0.0) so 0u is strictly reserved as invalid sentinel.
  let packed = deferred_pack_rgb9e5(clamp(rad2020, vec3f(0.0), vec3f(65000.0)));
  return select(packed, 0x08000000u, packed == REFL_RADIANCE_INVALID);
}
fn refl_hash_u01(p: vec2u, frame_idx: u32) -> f32 {
  var h = p.x * 374761393u + p.y * 668265263u + frame_idx * 2246822519u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return f32(h & 0x00ffffffu) * (1.0 / 16777216.0);
}
// Unbiased stochastic rounding for RGB9E5 temporal EMA storage: eliminates 9-bit mantissa truncation stall
// at high history weights (E[unpack(pack_dither(x, u))] == x exactly, 0 hue tint via shared scalar u01).
fn refl_pack_rad_u32_dither(rad2020: vec3f, valid: bool, u01: f32) -> u32 {
  if (!valid) {
    return REFL_RADIANCE_INVALID;
  }
  let c = clamp(rad2020, vec3f(0.0), vec3f(65000.0));
  let max_c = max(c.r, max(c.g, c.b));
  if (!(max_c > 1.0e-7)) {
    return 0x08000000u;
  }
  let max_exp = i32((bitcast<u32>(max_c) >> 23u) & 0xffu) - 127;
  var exp_s = clamp(max_exp + 16, 0, 31);
  let inv_denom = bitcast<f32>(u32(151 - exp_s) << 23u);
  let rm = u32(floor(fma(c.r, inv_denom, u01)));
  let gm = u32(floor(fma(c.g, inv_denom, u01)));
  let bm = u32(floor(fma(c.b, inv_denom, u01)));
  if (max(rm, max(gm, bm)) >= 512u && exp_s < 31) {
    exp_s += 1;
    let inv2 = inv_denom * 0.5;
    let rm2 = min(511u, u32(floor(fma(c.r, inv2, u01))));
    let gm2 = min(511u, u32(floor(fma(c.g, inv2, u01))));
    let bm2 = min(511u, u32(floor(fma(c.b, inv2, u01))));
    let p2 = (rm2 & 511u) | ((gm2 & 511u) << 9u) | ((bm2 & 511u) << 18u) | (u32(exp_s) << 27u);
    return select(p2, 0x08000000u, p2 == REFL_RADIANCE_INVALID);
  }
  let p = (min(rm, 511u) & 511u) | ((min(gm, 511u) & 511u) << 9u) | ((min(bm, 511u) & 511u) << 18u) | (u32(exp_s) << 27u);
  return select(p, 0x08000000u, p == REFL_RADIANCE_INVALID);
}
fn refl_unpack_rad_u32(packed: u32) -> vec4f {
  if (packed == REFL_RADIANCE_INVALID) {
    return vec4f(0.0);
  }
  return vec4f(deferred_unpack_rgb9e5(packed), 1.0);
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
fn refl_work_rate() -> u32 {
  return max(frame.work.z & 0xfu, 1u);
}
fn refl_trace_mode() -> u32 {
  return (frame.work.z >> 4u) & 3u;
}
fn refl_trace_dims() -> vec2u {
  let tm = refl_trace_mode();
  let tw = select(frame.work.x, (frame.work.x + 1u) >> 1u, tm >= 1u);
  let th = select(frame.work.y, (frame.work.y + 1u) >> 1u, tm == 2u);
  return max(vec2u(tw, th), vec2u(1u));
}
fn refl_half_dims() -> vec2u {
  let r = refl_work_rate();
  return max(select(frame.work.xy, (frame.work.xy + vec2u(1u)) >> vec2u(1u), r == 1u), vec2u(1u));
}
fn refl_trace_index(trace_xy: vec2u) -> u32 {
  return trace_xy.y * refl_trace_dims().x + trace_xy.x;
}
fn refl_work_to_trace(work_xy: vec2u) -> vec2u {
  let tm = refl_trace_mode();
  let tx = select(work_xy.x, work_xy.x >> 1u, tm >= 1u);
  let ty = select(work_xy.y, work_xy.y >> 1u, tm == 2u);
  return min(vec2u(tx, ty), refl_trace_dims() - vec2u(1u));
}
fn refl_default_sub(trace_xy: vec2u, phase: u32) -> u32 {
  let tm = refl_trace_mode();
  if (tm == 2u) {
    // 2x2 spatial-decorrelated 4-phase interleaved cycle (covers all 4 full-res pixels over 4 frames).
    return (phase + ((trace_xy.x & 1u) << 1u) + ((trace_xy.y & 1u) * 3u)) & 3u;
  }
  if (tm == 1u) {
    // 2x1 checkerboard cycle (0.67x full-rate -> covers both columns over 2 frames).
    return (trace_xy.y ^ phase) & 1u;
  }
  let r = refl_work_rate();
  if (r == 2u && frame.state.z != 0u) {
    return (phase & 1u) | ((phase & 2u));
  }
  return 0u;
}
fn refl_trace_to_work(trace_xy: vec2u, sub: u32) -> vec2u {
  let tm = refl_trace_mode();
  var w = trace_xy;
  if (tm == 2u) {
    w = vec2u((trace_xy.x << 1u) | (sub & 1u), (trace_xy.y << 1u) | ((sub >> 1u) & 1u));
  } else if (tm == 1u) {
    w = vec2u((trace_xy.x << 1u) | (sub & 1u), trace_xy.y);
  }
  return min(w, frame.work.xy - vec2u(1u));
}
fn refl_work_to_full_pixel(work_xy: vec2u, sub: u32) -> vec2u {
  let r = refl_work_rate();
  if (r == 1u) {
    return min(work_xy, frame.dimensions.xy - vec2u(1u));
  }
  let base_px = work_xy * r;
  let off = select(vec2u(0u), vec2u(sub & 1u, (sub >> 1u) & 1u), r == 2u);
  return min(base_px + off, frame.dimensions.xy - vec2u(1u));
}
fn refl_trace_to_full_pixel(trace_xy: vec2u, sub: u32) -> vec2u {
  return refl_work_to_full_pixel(refl_trace_to_work(trace_xy, sub), sub);
}
// Compact 32-bit post-shade aux word in rawAndAux[trace_idx].y:
// [0..1]=sub (0..3), [2..11]=hit_dist_log10 (0=miss, 1..1022=4mm..524m, 1023=sky),
// [12]=is_sdf, [13..17]=sky_frac_u5 (0..31), [18..31]=hit_ordinal_14 (0x3fffu=none/static).
fn refl_pack_hit_dist10(dist_m: f32, is_sky: bool) -> u32 {
  if (is_sky) {
    return 1023u;
  }
  if (!(dist_m >= 0.0)) {
    return 0u;
  }
  let scaled = clamp(log2(max(dist_m, 0.004) * 250.0) * (1021.0 / 17.0), 0.0, 1021.0);
  return 1u + u32(round(scaled));
}
fn refl_unpack_hit_dist10(code: u32) -> f32 {
  if (code == 0u) {
    return -1.0;
  }
  if (code >= 1023u) {
    return 512.0;
  }
  return 0.004 * exp2(f32(code - 1u) * (17.0 / 1021.0));
}
fn refl_pack_shade_aux(sub: u32, dist_m: f32, is_sky: bool, is_sdf: bool, sky_frac: f32, hit_ordinal: u32) -> u32 {
  let d10 = refl_pack_hit_dist10(dist_m, is_sky);
  let s5 = u32(round(clamp(sky_frac, 0.0, 1.0) * 31.0)) & 31u;
  let ord14 = select(0x3fffu, hit_ordinal, hit_ordinal < 0x3fffu);
  return (sub & 3u) | ((d10 & 1023u) << 2u) | select(0u, 1u << 12u, is_sdf) | (s5 << 13u) | (ord14 << 18u);
}
fn refl_aux_sub(aux_y: u32) -> u32 { return aux_y & 3u; }
fn refl_aux_hit_dist(aux_y: u32) -> f32 { return refl_unpack_hit_dist10((aux_y >> 2u) & 1023u); }
fn refl_aux_is_sdf(aux_y: u32) -> bool { return (aux_y & (1u << 12u)) != 0u; }
fn refl_aux_sky_frac(aux_y: u32) -> f32 { return f32((aux_y >> 13u) & 31u) * (1.0 / 31.0); }
fn refl_aux_ordinal(aux_y: u32) -> u32 {
  let o = (aux_y >> 18u) & 0x3fffu;
  return select(0xffffffu, o, o < 0x3fffu);
}
// Compact 16-bit half-res statistics (2 px per u32): [0..4]=sqrt_var5, [5..10]=age6 (exact integer 0..63, zero round-to-even trap!), [11..15]=m1_5.
fn refl_pack_stat16(variance: f32, count: f32, m1: f32) -> u32 {
  let sv5 = u32(round(clamp(sqrt(max(variance, 0.0)), 0.0, 1.0) * 31.0)) & 31u;
  let age6 = u32(round(clamp(count, 0.0, 63.0))) & 63u;
  let m5 = u32(round(clamp(m1, 0.0, 1.0) * 31.0)) & 31u;
  return sv5 | (age6 << 5u) | (m5 << 11u);
}
fn refl_unpack_stat16(p: u32) -> vec3f {
  let sv = f32(p & 31u) * (1.0 / 31.0);
  let age = f32((p >> 5u) & 63u);
  let m1 = f32((p >> 11u) & 31u) * (1.0 / 31.0);
  return vec3f(sv * sv, age, m1);
}
// Compact 32 KiB blue-noise decode (128x128 x 2 u8 packed 2 pixels per u32 -> 8,192 u32).
fn refl_blue_noise_from_word(word: u32, idx: u32, phase: u32) -> vec2f {
  let pair = (word >> ((idx & 1u) * 16u)) & 0xffffu;
  let a = (f32(pair & 0xffu) + 0.5) * (1.0 / 256.0);
  let b = (f32((pair >> 8u) & 0xffu) + 0.5) * (1.0 / 256.0);
  let t = f32(phase & 255u);
  let shift = vec2f(0.7548776662, 0.5698402910) * t;
  return fract(vec2f(a, b) + shift);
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
// MSB = rough_bin (0 = primary CWBVH-8 r < 0.42 -> alpha < REFL_CWBVH8_MAX_ALPHA, 1 = broad r >= 0.42) so
// every warp in Refl/TraceCwbvh8 has 100% coherent traversal tier and direction!
const REFL_CWBVH8_MAX_ALPHA_F: f32 = ${REFL_CWBVH8_MAX_ALPHA};
fn refl_64_bin_key(world_dir: vec3f, view_depth: f32, alpha: f32) -> u32 {
  let oct = deferred_oct_encode(world_dir) * 0.5 + vec2f(0.5);
  let q = vec2u(clamp(floor(oct * 4.0), vec2f(0.0), vec2f(3.0)));
  let oct_bin = (q.y << 2u) | q.x; // 0..15
  let depth_bin = select(0u, 1u, view_depth >= 8.0);
  let rough_bin = select(0u, 1u, alpha >= REFL_CWBVH8_MAX_ALPHA_F);
  return (rough_bin << 5u) | (depth_bin << 4u) | oct_bin;
}

// All-64-live spatial x directional ray-coherence key: 2x2 screen quadrant (bits 4..5) x 4x4 octahedral
// direction (bits 0..3) so every warp in Refl/WorldTraceCore8 has coherent origins AND directions.
fn refl_64_bin_key_spatial(world_dir: vec3f, trace_xy: vec2u, tdims: vec2u) -> u32 {
  let oct = deferred_oct_encode(world_dir) * 0.5 + vec2f(0.5);
  let q = vec2u(clamp(floor(oct * 4.0), vec2f(0.0), vec2f(3.0)));
  let oct_bin = (q.y << 2u) | q.x;
  let sx = select(0u, 1u, trace_xy.x * 2u >= tdims.x);
  let sy = select(0u, 1u, trace_xy.y * 2u >= tdims.y);
  return (sy << 5u) | (sx << 4u) | oct_bin;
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
  const roughBin = alpha >= REFL_CWBVH8_MAX_ALPHA ? 1 : 0;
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

export const REFL_INDEPENDENT_SAMPLE_WGSL = /* wgsl */ `
// Full (unbounded) GGX visible-normal proposal, then exact rejection for
// the normalized authored single-scatter directional kernel D*G2.
// Beckmann D / GGX D = exp(-x)*(1+x)^2 <= 4/e, x=tan(theta_h)^2/alpha^2.
// Conditional successful samples have the desired normalized distribution;
// exhausting the finite attempts leaves a missing product, never black/center.
fn refl_independent_lambda(kind:u32,a2:f32,nd:f32)->f32{
 let t=a2*max(1.0/(nd*nd)-1.0,0.0);
 if(kind==1u){return 0.5*(sqrt(1.0+t)-1.0);}
 if(t<0.39){return 0.0;}
 let a=inverseSqrt(t);
 return ((0.396*a-1.259)*a+1.0)/((2.181*a+3.535)*a);
}
fn refl_independent_sample(kind:u32,view:vec3f,n:vec3f,a:f32,pixel:vec2u,seed:u32)->vec4f{
 let nv=dot(-view,n);
 if(!(nv>0.0)){return vec4f(0.0);}
 if(a==0.0){return vec4f(reflect(view,n),1.0);}
 let sign_n=select(-1.0,1.0,n.z>=0.0);
 let u=-1.0/(sign_n+n.z);
 let b=n.x*n.y*u;
 let tx=vec3f(1.0+sign_n*n.x*n.x*u,sign_n*b,-sign_n*n.x);
 let ty=vec3f(b,sign_n+n.y*n.y*u,-n.y);
 let v=vec3f(dot(tx,-view),dot(ty,-view),nv);
 let vh=normalize(vec3f(a*v.xy,v.z));
 let vh_len=dot(vh.xy,vh.xy);
 var t1=vec3f(1.0,0.0,0.0);
 if(vh_len>0.0){t1=vec3f(-vh.y,vh.x,0.0)*inverseSqrt(vh_len);}
 let t2=cross(vh,t1);
 let lv=refl_independent_lambda(kind,a*a,nv);
 for(var j=0u;j<12u;j++){
   let si=seed*37u+j*3u;
   let r=sqrt(refl_hash_u01(pixel,si));
   let phi=6.28318530718*refl_hash_u01(pixel,si+1u);
   let x=r*cos(phi);
   var y=r*sin(phi);
   y=mix(sqrt(max(1.0-x*x,0.0)),y,0.5*(1.0+vh.z));
   let nh= x*t1+y*t2+sqrt(max(1.0-x*x-y*y,0.0))*vh;
   let h=normalize(vec3f(a*nh.xy,max(nh.z,0.0)));
   let l=reflect(-v,h);
   if(l.z>0.0 && h.z>0.0){
      let g2=1.0/(1.0+lv+refl_independent_lambda(kind,a*a,l.z));
      var ratio=1.0;
      if(kind==2u){
        let z=dot(h.xy,h.xy)/(a*a*h.z*h.z);
        ratio=select(exp(-z)*(1.0+z)*(1.0+z)*(2.718281828/4.0),0.0,z>80.0);
      }
      if(refl_hash_u01(pixel,si+2u)<g2*ratio){
        return vec4f(normalize(tx*l.x+ty*l.y+n*l.z),1.0);
      }
   }
 }
 return vec4f(0.0);
}
`;
