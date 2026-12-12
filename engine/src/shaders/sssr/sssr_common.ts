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
  capacity: vec4u,   // tiles X, max groups/axis, hiz_max_steps (48), mirror_queue_cap
  physical: vec4f,   // metres/world unit, allow_coat (0/1), gi_active (0/1), has_mirror_fallback (0/1)
  work: vec4u,       // work width, work height, fixed scale (2), has_fog (0/1)
  inv_projection: mat4x4f,
  projection: mat4x4f,
  view: mat4x4f,
  inv_view: mat4x4f,
  inv_view_projection: mat4x4f,
  previous_view_projection: mat4x4f,
  previous_inv_projection: mat4x4f,
  prev_lit_view_projection: mat4x4f,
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

// AMD MIT: ffx_sssr_intersect.h::SampleGGXVNDF (Heitz 2018).
export const SSSR_VNDF_WGSL = /* wgsl */ `
fn sssr_sample_ggx_vndf(view: vec3f, alpha: f32, random: vec2f) -> vec3f {
  let vh = normalize(vec3f(alpha * view.xy, view.z));
  let lensq = dot(vh.xy, vh.xy);
  var t1 = vec3f(1.0, 0.0, 0.0);
  if (lensq > 0.0) {
    t1 = vec3f(-vh.y, vh.x, 0.0) * inverseSqrt(lensq);
  }
  let t2 = cross(vh, t1);
  let radius = sqrt(random.x);
  let phi = 6.283185307179586 * random.y;
  let a = radius * cos(phi);
  var b = radius * sin(phi);
  let blend = 0.5 * (1.0 + vh.z);
  b = (1.0 - blend) * sqrt(max(0.0, 1.0 - a * a)) + blend * b;
  let nh = a * t1 + b * t2 + sqrt(max(0.0, 1.0 - a * a - b * b)) * vh;
  return normalize(vec3f(alpha * nh.xy, max(0.0, nh.z)));
}
fn sssr_reflection(view: vec3f, normal: vec3f, alpha: f32, random: vec2f) -> vec3f {
  var tangent: vec3f;
  if (abs(normal.z) > 0.0) {
    let k = sqrt(normal.y * normal.y + normal.z * normal.z);
    tangent = vec3f(0.0, -normal.z / k, normal.y / k);
  } else {
    let k = sqrt(normal.x * normal.x + normal.y * normal.y);
    tangent = vec3f(normal.y / k, -normal.x / k, 0.0);
  }
  let bitangent = cross(normal, tangent);
  let local_view = vec3f(dot(tangent, -view), dot(bitangent, -view), dot(normal, -view));
  let micro_normal = sssr_sample_ggx_vndf(local_view, alpha, random);
  let reflected = reflect(-local_view, micro_normal);
  return tangent * reflected.x + bitangent * reflected.y + normal * reflected.z;
}
`;
