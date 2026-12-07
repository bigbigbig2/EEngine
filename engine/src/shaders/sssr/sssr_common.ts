import { SSSR_RECEIVER_WGSL, SSSR_WORK_SURFACE_WGSL } from "../../render/reflections/SssrAbi.js";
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
  dimensions: vec4u, // width, height, last depth mip, lobe
  settings: vec4f, // alpha threshold, world thickness, stability, strength
  state: vec4u, // submitted phase, fixed SPP, history valid, diagnostic mode
  capacity: vec4u, // tiles X, max groups/axis, traversal limit, diagnostic lobe
  physical: vec4f, // metres/world unit, reserved, lobe count, reserved
  work: vec4u, // work width, work height, fixed scale, reserved
  inv_projection: mat4x4f,
  projection: mat4x4f,
  view: mat4x4f,
  inv_view: mat4x4f,
  inv_view_projection: mat4x4f,
  previous_view_projection: mat4x4f,
  previous_inv_projection: mat4x4f,
}
`;

export const SSSR_COLOR_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}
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

export const SSSR_COMMON_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> receivers: array<u32>;
@group(0) @binding(2) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(3) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(4) var<storage, read> previous_exposure: array<f32>;
${SSSR_WORK_SURFACE_WGSL}
@group(0) @binding(5) var<storage, read> work_surface: array<SssrWorkSurface>;
@group(0) @binding(6) var work_identity: texture_2d<u32>;
@group(0) @binding(7) var final_depth: texture_depth_2d;
fn sssr_work_index(pixel: vec2u) -> u32 {
  return pixel.y * frame.work.x + pixel.x;
}
fn sssr_work_clamp(pixel: vec2i) -> vec2i {
  return clamp(pixel, vec2i(0), vec2i(frame.work.xy) - vec2i(1));
}
fn sssr_work_guide(surface: SssrWorkSurface) -> vec4f {
  let packed = select(surface.base, surface.coat, frame.dimensions.w == 1u);
  return vec4f(unpack2x16float(packed.x), unpack2x16float(packed.y));
}
fn sssr_work_pixel(surface: SssrWorkSurface) -> vec2u {
  return vec2u(surface.pixel % frame.dimensions.x, surface.pixel / frame.dimensions.x);
}
fn sssr_work_identity(surface: SssrWorkSurface) -> u32 {
  return textureLoad(work_identity, vec2i(sssr_work_pixel(surface)), 0).x;
}
${SSSR_RECEIVER_WGSL}
${SSSR_COLOR_WGSL}

fn sssr_finite3(value: vec3f) -> bool {
  return all(abs(value) <= vec3f(3.402823466e38));
}
fn sssr_inside(uv: vec2f) -> bool {
  return all(uv > vec2f(0.0)) && all(uv < vec2f(1.0));
}
fn sssr_valid_pixel(pixel: vec2u) -> bool {
  return all(pixel < frame.dimensions.xy);
}
fn sssr_clamp(pixel: vec2i) -> vec2i {
  return clamp(pixel, vec2i(0), vec2i(frame.dimensions.xy) - vec2i(1));
}
fn sssr_index(pixel: vec2u) -> u32 {
  return pixel.y * frame.dimensions.x + pixel.x;
}
fn sssr_normalize(value: vec3f) -> vec3f {
  return value * inverseSqrt(max(dot(value, value), 1e-20));
}
fn sssr_lobe(receiver: SssrReceiver) -> vec4f {
  return select(receiver.base, receiver.coat, frame.dimensions.w == 1u);
}
fn sssr_eligible(receiver: SssrReceiver) -> bool {
  let flags = u32(receiver.baseline.w);
  return (flags & 1u) != 0u && (flags & (2u << frame.dimensions.w)) != 0u &&
    sssr_lobe(receiver).w < frame.settings.x;
}
fn sssr_project(position: vec3f, matrix: mat4x4f) -> vec3f {
  let clip = matrix * vec4f(position, 1.0);
  let ndc = clip.xyz / clip.w;
  return vec3f(ndc.xy * vec2f(0.5, -0.5) + vec2f(0.5), ndc.z);
}
fn sssr_unproject(position: vec3f, matrix: mat4x4f) -> vec3f {
  let clip = matrix * vec4f(position.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), position.z, 1.0);
  return clip.xyz / clip.w;
}
fn sssr_linear_depth(uv: vec2f, depth: f32, inverse: mat4x4f) -> f32 {
  return abs(sssr_unproject(vec3f(uv, depth), inverse).z);
}
fn sssr_depth(pixel: vec2i) -> f32 {
  return textureLoad(final_depth, sssr_clamp(pixel), 0);
}
fn sssr_depth_extent(mip: i32) -> vec2u {
  return max(vec2u(1u), frame.dimensions.xy >> vec2u(u32(mip)));
}
fn sssr_depth_at_mip(pixel: vec2i, mip: i32) -> f32 {
  if (mip == 0) {
    return textureLoad(final_depth, pixel, 0);
  }
  return textureLoad(depth_hierarchy, pixel, mip - 1).y;
}
fn sssr_uv(pixel: vec2i) -> vec2f {
  return (vec2f(pixel) + vec2f(0.5)) / vec2f(frame.dimensions.xy);
}
fn sssr_luma(radiance: vec3f) -> f32 {
  return max(dot(radiance / current_exposure[0], vec3f(0.299, 0.587, 0.114)), 0.001);
}
fn sssr_bilinear_weights(fraction: vec2f) -> vec4f {
  return vec4f((1.0 - fraction.x) * (1.0 - fraction.y),
    fraction.x * (1.0 - fraction.y), (1.0 - fraction.x) * fraction.y,
    fraction.x * fraction.y);
}
`;

/** Compact Group 0 common layout for SSSR/temporal (omits unused receivers & depth_hierarchy to stay <= 8 Core SBs). */
export const SSSR_TEMPORAL_COMMON_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(3) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(4) var<storage, read> previous_exposure: array<f32>;
${SSSR_WORK_SURFACE_WGSL}
@group(0) @binding(5) var<storage, read> work_surface: array<SssrWorkSurface>;
@group(0) @binding(6) var work_identity: texture_2d<u32>;
@group(0) @binding(7) var final_depth: texture_depth_2d;
fn sssr_work_index(pixel: vec2u) -> u32 {
  return pixel.y * frame.work.x + pixel.x;
}
fn sssr_work_clamp(pixel: vec2i) -> vec2i {
  return clamp(pixel, vec2i(0), vec2i(frame.work.xy) - vec2i(1));
}
fn sssr_work_guide(surface: SssrWorkSurface) -> vec4f {
  let packed = select(surface.base, surface.coat, frame.dimensions.w == 1u);
  return vec4f(unpack2x16float(packed.x), unpack2x16float(packed.y));
}
fn sssr_work_pixel(surface: SssrWorkSurface) -> vec2u {
  return vec2u(surface.pixel % frame.dimensions.x, surface.pixel / frame.dimensions.x);
}
fn sssr_work_identity(surface: SssrWorkSurface) -> u32 {
  return textureLoad(work_identity, vec2i(sssr_work_pixel(surface)), 0).x;
}
${SSSR_COLOR_WGSL}
fn sssr_finite3(value: vec3f) -> bool {
  return all(abs(value) <= vec3f(3.402823466e38));
}
fn sssr_inside(uv: vec2f) -> bool {
  return all(uv > vec2f(0.0)) && all(uv < vec2f(1.0));
}
fn sssr_normalize(value: vec3f) -> vec3f {
  return value * inverseSqrt(max(dot(value, value), 1e-20));
}
fn sssr_project(position: vec3f, matrix: mat4x4f) -> vec3f {
  let clip = matrix * vec4f(position, 1.0);
  let ndc = clip.xyz / clip.w;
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
fn sssr_luma(radiance: vec3f) -> f32 {
  return max(dot(radiance / current_exposure[0], vec3f(0.299, 0.587, 0.114)), 0.001);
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
