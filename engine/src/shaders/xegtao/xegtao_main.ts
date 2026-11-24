/**
 * Fixed-profile XeGTAO V3 Main core port from GameTechDev/XeGTAO
 * a5b1686c7ea37788eeb3576b5be47f7c03db532c, MIT.
 * Source: XeGTAO.hlsli::XeGTAO_MainPass and vaGTAO.hlsl::SpatioTemporalNoise.
 * 8x8 compute, full-source point-clamped FP32 weighted depth mip sampling and rate geometry.
 * Scalar sampling uses PBRT FastOwenScrambler, b0bdf461ba5dd6504b70ebf0932acc0fe7aa744f,
 * Copyright 1998-2020 Matt Pharr, Wenzel Jakob, Greg Humphreys, Apache-2.0.
 * License: render/ao/LICENSE-PBRT.txt. Scalar reconstruction is local integration.
 * No atomics or barriers; logical mip footprints exclude padded reduction tiles.
 */
import { XE_GTAO_PREP_UNIFORM_WGSL } from "../../render/ao/XeGtaoPreparationAbi.js";
import { XE_GTAO_NORMAL_MATH_WGSL } from "./xegtao_preparation.js";
import { XE_GTAO_DIRECTIONAL_WGSL } from "../../render/ao/XeGtaoDirectionalAbi.js";
import { AO_PROFILES, type AmbientOcclusionMode } from "../../render/ao/AmbientOcclusionSettings.js";

/** V3 fixed rate/slices/steps; scalar source emits no Algorithm 2 code. */
export function xeGtaoMainWgsl(mode: AmbientOcclusionMode): string {
  const { rate, slices, steps, directional, rawFormat: format } = AO_PROFILES[mode];
  return /* wgsl */ `
${XE_GTAO_PREP_UNIFORM_WGSL}
${XE_GTAO_NORMAL_MATH_WGSL}
${XE_GTAO_DIRECTIONAL_WGSL}
const XE_PI: f32 = 3.141592653589793;
const XE_HALF_PI: f32 = 1.5707963267948966;
const XE_SLICES: u32 = ${slices}u;
const XE_STEPS: u32 = ${steps}u;
@group(0) @binding(1) var raw_depth: texture_depth_2d;

@group(0) @binding(3) var depth_mips: texture_2d<f32>;
@group(0) @binding(4) var hilbert_lut: texture_2d<u32>;
@group(0) @binding(5) var out_raw_ao: texture_storage_2d<${format}, write>;
@group(0) @binding(6) var work_guide: texture_storage_2d<rgba32uint, write>;

fn xe_pack_edges(edges: vec4f) -> u32 {
  let q = vec4u(round(clamp(edges, vec4f(0.0), vec4f(1.0)) * 2.9));
  return (q.x << 6u) | (q.y << 4u) | (q.z << 2u) | q.w;
}
fn xe_fast_sqrt(value: f32) -> f32 {
  return bitcast<f32>(0x1fbd1df5u + (bitcast<u32>(value) >> 1u));
}
fn xe_fast_acos(value: f32) -> f32 {
  let x = abs(clamp(value, -1.0, 1.0));
  let estimate = (-0.156583 * x + 1.570796) * xe_fast_sqrt(1.0 - x);
  return select(3.141593 - estimate, estimate, value >= 0.0);
}
fn xe_noise(pixel: vec2u) -> vec2f {
  let index = textureLoad(hilbert_lut, vec2i(pixel & vec2u(63u)), 0).x +
    288u * (u32(xe.effect.w) % 64u);
  return fract(vec2f(0.5) + f32(index) *
    vec2f(0.7548776662466928, 0.5698402909980533));
}
fn xe_logical_size(mip: u32) -> vec2u {
  let divisor = 1u << mip;
  // D3D's source mip chain uses floor(extent / 2^mip), clamped to one.
  // The padded WebGPU scratch contains extra tile values for reductions,
  // but point sampling must address only the donor's real mip footprint.
  return max(vec2u(1u), vec2u(xe.viewport.xy) / divisor);
}
fn xe_depth_sample(uv: vec2f, mip: u32) -> f32 {
  // Exact point-clamp address in the donor logical mip footprint. Physical
  // padded reduction gutters remain allocated but never extend the sample grid.
  let size = xe_logical_size(mip);
  let pixel = clamp(vec2i(floor(uv * vec2f(size))), vec2i(0), vec2i(size) - vec2i(1));
  return textureLoad(depth_mips, pixel, i32(mip)).x;
}
fn xe_raw_depth(pixel: vec2i) -> f32 {
  return textureLoad(raw_depth, clamp(pixel, vec2i(0), vec2i(xe.viewport.xy) - vec2i(1)), 0);
}
fn xe_source_depth(pixel: vec2i) -> f32 {
  return xe_view_depth(xe_raw_depth(pixel));
}
${
  directional
    ? /* wgsl */ `
fn xe_rotate_bent(local: vec3f, view: vec3f) -> vec3f {
  // XeGTAO_RotFromToMatrix, from=(0,0,-1). Keep its near-parallel branch.
  let e = -view.z;
  if (abs(e) > 1.0 - 0.0003) {
    return local;
  }
  let v = cross(vec3f(0.0, 0.0, -1.0), view);
  let h = 1.0 / (1.0 + e);
  // Row-major HLSL mul(M, local), expressed without a transposed WGSL matrix.
  return e * local + h * v * dot(v, local) + cross(v, local);
}

`
    : ""
}

// PBRT-v4 FastOwenScrambler (Apache-2.0), with two Sobol dimensions.
// No Latin tile or per-frame white noise. Each work pixel has independent
// scrambled low-discrepancy prefixes over the fixed 64-frame sequence.
fn xe_scramble(input: u32, seed: u32) -> u32 {
  var v = reverseBits(input);
  v ^= v * 0x3d20adeau;
  v += seed;
  v *= (seed >> 16u) | 1u;
  v ^= v * 0x05526c56u;
  v ^= v * 0x53a22864u;
  return reverseBits(v);
}
fn xe_sample_sequence(pixel: vec2u, frame: u32) -> vec2f {
  let seed = (pixel.x * 1597334677u) ^ (pixel.y * 3812015801u) ^ 0x68bc21ebu;
  var sobol = 0u;
  var direction = 0x80000000u;
  for (var bit = 0u; bit < 6u; bit++) {
    if ((frame & (1u << bit)) != 0u) { sobol ^= direction; }
    direction ^= direction >> 1u;
  }
  return (vec2f(vec2u(xe_scramble(reverseBits(frame), seed),
    xe_scramble(sobol, seed ^ 0x02e5be93u)) >> vec2u(8u)) + 0.5) / 16777216.0;
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let work_size = (vec2u(xe.viewport.xy) + vec2u(${rate - 1}u)) / ${rate}u;
  if (any(id.xy >= work_size)) {
    return;
  }
  let first = id.xy * ${rate}u;
  // Fixed four-frame subpixel coverage. Selection never adds work; background
  // falls through to a valid candidate in the same bounded cell.
  let phase = u32(xe.effect.w) & 3u;
  let preferred = min(first + ${directional ? "vec2u(0u)" : "vec2u(phase & 1u, phase >> 1u)"}, vec2u(xe.viewport.xy) - vec2u(1u));
  var pixel = preferred;
  var selected_depth = xe_raw_depth(vec2i(preferred));
  // Fixed preferred sample; background picks the nearest valid alternative.
  // Valid preferred geometry is never averaged or replaced by another layer.
  for (var y = 0u; y < ${rate}u; y++) {
    for (var x = 0u; x < ${rate}u; x++) {
      let candidate = first + vec2u(x, y);
      if (any(candidate >= vec2u(xe.viewport.xy))) {
        continue;
      }
      let depth = xe_raw_depth(vec2i(candidate));
      if (selected_depth <= 0.0 && depth > 0.0) {
        pixel = candidate;
        selected_depth = depth;
      }
    }
  }
  let at = vec2i(pixel);
  let output_at = vec2i(id.xy);
  if (selected_depth <= 0.0) {
    textureStore(out_raw_ao, output_at, ${directional ? "vec4u(xe_encode_directional(1.0, vec3f(0.0, 0.0, -1.0)))" : "vec4f(1.0)"});
    textureStore(work_guide, output_at, vec4u(0u));
    return;
  }
  let center_depth = xe_source_depth(at);
  let left_depth = xe_source_depth(at + vec2i(-1, 0));
  let right_depth = xe_source_depth(at + vec2i(1, 0));
  let top_depth = xe_source_depth(at + vec2i(0, -1));
  let bottom_depth = xe_source_depth(at + vec2i(0, 1));
  let edges = xe_edges(center_depth, left_depth, right_depth, top_depth, bottom_depth);
  let uv_center = (vec2f(pixel) + vec2f(0.5)) * xe.viewport.zw;
  let normal = xe_normal(
    xe_view_position(uv_center, center_depth),
    xe_view_position(uv_center - vec2f(xe.viewport.z, 0.0), left_depth),
    xe_view_position(uv_center + vec2f(xe.viewport.z, 0.0), right_depth),
    xe_view_position(uv_center - vec2f(0.0, xe.viewport.w), top_depth),
    xe_view_position(uv_center + vec2f(0.0, xe.viewport.w), bottom_depth), edges);
  // Guide edges connect work-domain representatives, not one full pixel.
  let work_edges = xe_edges(center_depth, xe_source_depth(at + vec2i(-${rate}, 0)),
    xe_source_depth(at + vec2i(${rate}, 0)), xe_source_depth(at + vec2i(0, -${rate})),
    xe_source_depth(at + vec2i(0, ${rate})));
  textureStore(work_guide, output_at, vec4u(pixel.y * u32(xe.viewport.x) + pixel.x,
    bitcast<u32>(center_depth), xe_pack_normal(normal), xe_pack_edges(work_edges) | 256u));
  // XeGTAO_FP32_DEPTHS: the selected working depth format is r32float.
  let view_z = center_depth * 0.99999;
  let uv = (vec2f(pixel) + vec2f(0.5)) * xe.viewport.zw;
  let center = xe_view_position(uv, view_z);
  let view_vec = normalize(-center);
  let radius = xe.effect.x * xe.effect.z;
  let falloff_range = xe.effect.y * radius;
  let falloff_from = radius * (1.0 - xe.effect.y);
  let falloff_mul = -1.0 / falloff_range;
  let falloff_add = falloff_from / falloff_range + 1.0;
  let pixel_size_at_z = view_z * xe.ndc_to_view.x * xe.viewport.z;
  let screen_radius = radius / pixel_size_at_z;
  let min_s = 1.3 / screen_radius;
  let noise = ${directional ? "xe_noise(pixel)" : "xe_sample_sequence(id.xy, u32(xe.effect.w))"};
  var visibility = clamp((10.0 - screen_radius) / 100.0, 0.0, 1.0) * 0.5;
  ${directional ? "var bent_normal = vec3f(0.0);" : ""}

  for (var slice = 0u; slice < XE_SLICES; slice++) {
    let phi = (f32(slice) + noise.x) / f32(XE_SLICES) * XE_PI;
    let direction = vec3f(cos(phi), sin(phi), 0.0);
    let omega = vec2f(direction.x, -direction.y) * screen_radius;
    let ortho = direction - dot(direction, view_vec) * view_vec;
    let axis = normalize(cross(ortho, view_vec));
    let projected = normal - axis * dot(normal, axis);
    let sign_norm = sign(dot(ortho, projected));
    var projected_length = length(projected);
    let cos_norm = clamp(dot(projected, view_vec) / max(projected_length, 1.0e-20), 0.0, 1.0);
    let n = sign_norm * xe_fast_acos(cos_norm);
    let low0 = cos(n + XE_HALF_PI);
    let low1 = cos(n - XE_HALF_PI);
    var horizon0 = low0;
    var horizon1 = low1;

    for (var step = 0u; step < XE_STEPS; step++) {
      let step_base = f32(slice + step * XE_STEPS) * 0.6180339887498948;
      let step_noise = fract(noise.y + step_base);
      let distribution = (f32(step) + step_noise) / f32(XE_STEPS);
      let s = distribution * distribution + min_s;
      let offset_px = s * omega;
      let mip_level = clamp(log2(max(length(offset_px), 1.0e-20)) - xe.main.w, 0.0, 5.0);
      let mip = min(4u, u32(floor(mip_level + 0.5)));
      let offset_uv = round(offset_px) * xe.viewport.zw;
      let uv0 = uv + offset_uv;
      let uv1 = uv - offset_uv;
      let sample0 = xe_view_position(uv0, xe_depth_sample(uv0, mip));
      let sample1 = xe_view_position(uv1, xe_depth_sample(uv1, mip));
      let delta0 = sample0 - center;
      let delta1 = sample1 - center;
      let distance0 = max(length(delta0), 1.0e-20);
      let distance1 = max(length(delta1), 1.0e-20);
      let horizon_vec0 = delta0 / distance0;
      let horizon_vec1 = delta1 / distance1;
      let weight0 = clamp(distance0 * falloff_mul + falloff_add, 0.0, 1.0);
      let weight1 = clamp(distance1 * falloff_mul + falloff_add, 0.0, 1.0);
      let sample_cos0 = mix(low0, dot(horizon_vec0, view_vec), weight0);
      let sample_cos1 = mix(low1, dot(horizon_vec1, view_vec), weight1);
      horizon0 = max(horizon0, sample_cos0);
      horizon1 = max(horizon1, sample_cos1);
    }
    projected_length = mix(projected_length, 1.0, 0.05);
    let h0 = -xe_fast_acos(horizon1);
    let h1 = xe_fast_acos(horizon0);
    let arc0 = (cos_norm + 2.0 * h0 * sin(n) - cos(2.0 * h0 - n)) * 0.25;
    let arc1 = (cos_norm + 2.0 * h1 * sin(n) - cos(2.0 * h1 - n)) * 0.25;
    visibility += projected_length * (arc0 + arc1);
    ${
      directional
        ? /* wgsl */ `
    // Donor Algorithm 2: the same accepted horizons drive the bent integral.
    let t0 = (6.0 * sin(h0 - n) - sin(3.0 * h0 - n) +
      6.0 * sin(h1 - n) - sin(3.0 * h1 - n) + 16.0 * sin(n) -
      3.0 * (sin(h0 + n) + sin(h1 + n))) / 12.0;
    let t1 = (-cos(3.0 * h0 - n) - cos(3.0 * h1 - n) + 8.0 * cos(n) -
      3.0 * (cos(h0 + n) + cos(h1 + n))) / 12.0;
    bent_normal += xe_rotate_bent(vec3f(direction.xy * t0, -t1), view_vec) * projected_length;
`
        : ""
    }
  }
  visibility /= f32(XE_SLICES);
  ${directional ? "visibility = max(0.03, pow(max(visibility, 0.0), xe.main.z));" : "// Scalar remains linear FP16 until full-rate Resolve applies the curve once."}
  textureStore(out_raw_ao, output_at, ${directional ? "vec4u(xe_encode_directional(clamp(visibility, 0.0, 1.0), normalize(bent_normal)))" : "vec4f(clamp(visibility, 0.0, 1.0))"});
}
`;
}
