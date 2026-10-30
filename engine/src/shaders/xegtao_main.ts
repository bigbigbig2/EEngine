/**
 * Directional XeGTAO MainPass port from GameTechDev/XeGTAO
 * a5b1686c7ea37788eeb3576b5be47f7c03db532c, MIT.
 * Source: XeGTAO.hlsli::XeGTAO_MainPass and vaGTAO.hlsl::SpatioTemporalNoise.
 * 8x8 compute, source point-clamped FP32 depth mip sampling and edge gathers.
 * No atomics or barriers; logical mip footprints exclude padded reduction tiles.
 */
import {
  XE_GTAO_OCCLUSION_TERM_SCALE,
  XE_GTAO_PREP_UNIFORM_WGSL
} from "../render/ao/XeGtaoPreparationAbi.js";
import { XE_GTAO_EDGES_WGSL } from "./xegtao_preparation.js";
import { XE_GTAO_DIRECTIONAL_WGSL } from "../render/ao/XeGtaoDirectionalAbi.js";

export type XeGtaoQuality = "medium" | "high" | "ultra";

/** Fixed source profiles: Medium 2x2, High 3x3, Ultra 9x3 per side. */
export function xeGtaoMainWgsl(quality: XeGtaoQuality): string {
  const slices = quality === "ultra" ? 9 : quality === "high" ? 3 : 2;
  const steps = quality === "medium" ? 2 : 3;
  return /* wgsl */ `
${XE_GTAO_PREP_UNIFORM_WGSL}
${XE_GTAO_EDGES_WGSL}
${XE_GTAO_DIRECTIONAL_WGSL}
const XE_PI: f32 = 3.141592653589793;
const XE_HALF_PI: f32 = 1.5707963267948966;
const XE_SLICES: u32 = ${slices}u;
const XE_STEPS: u32 = ${steps}u;
@group(0) @binding(1) var raw_depth: texture_depth_2d;
@group(0) @binding(2) var view_normals: texture_2d<u32>;
@group(0) @binding(3) var depth_mips: texture_2d<f32>;
@group(0) @binding(4) var hilbert_lut: texture_2d<u32>;
@group(0) @binding(5) var out_raw_ao: texture_storage_2d<r32uint, write>;
@group(0) @binding(6) var out_edges: texture_storage_2d<r8unorm, write>;
@group(0) @binding(7) var depth_point_clamp: sampler;

fn xe_normal_unpack(packed: u32) -> vec3f {
  let decoded = vec3f(f32(packed & 2047u) / 2047.0,
    f32((packed >> 11u) & 2047u) / 2047.0,
    f32((packed >> 22u) & 1023u) / 1023.0);
  return normalize(decoded * 2.0 - vec3f(1.0));
}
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
  // With a complete 16x16 domain, every physical mip is the donor footprint.
  // Otherwise map its logical footprint into the clamped reduction gutter.
  // Keep the original UV for sample position reconstruction in the caller.
  if (all((vec2u(xe.viewport.xy) & vec2u(15u)) == vec2u(0u))) {
    return textureSampleLevel(depth_mips, depth_point_clamp, uv, f32(mip)).x;
  }
  let logical = vec2f(xe_logical_size(mip));
  let inverse_physical = vec2f(f32(1u << mip)) /
    vec2f((vec2u(xe.viewport.xy) + vec2u(15u)) & ~vec2u(15u));
  let sample_uv = min(uv * (logical * inverse_physical), (logical - 0.5) * inverse_physical);
  return textureSampleLevel(depth_mips, depth_point_clamp, sample_uv, f32(mip)).x;
}
fn xe_raw_output(visibility: f32, bent_normal: vec3f) -> vec4u {
  return vec4u(xe_encode_directional(visibility / ${XE_GTAO_OCCLUSION_TERM_SCALE}, bent_normal), 0u, 0u, 0u);
}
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

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let pixel = id.xy;
  if (any(pixel >= vec2u(xe.viewport.xy))) { return; }
  let at = vec2i(pixel);
  if (textureLoad(raw_depth, at, 0) <= 0.0) {
    textureStore(out_raw_ao, at, xe_raw_output(1.0, vec3f(0.0, 0.0, -1.0)));
    textureStore(out_edges, at, vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }
  // XeGTAO_MainPass valuesUL/valuesBR. Mip0 gutter replicates the logical edge.
  let edge_uv = vec2f(pixel) / vec2f(textureDimensions(depth_mips, 0));
  let edge_ul = textureGather(0, depth_mips, depth_point_clamp, edge_uv);
  let edge_br = textureGather(0, depth_mips, depth_point_clamp, edge_uv, vec2i(1, 1));
  let center_depth = edge_ul.y;
  let left_depth = edge_ul.x;
  let right_depth = edge_br.z;
  let top_depth = edge_ul.z;
  let bottom_depth = edge_br.x;
  let edges = xe_edges(center_depth, left_depth, right_depth, top_depth, bottom_depth);
  textureStore(out_edges, at, vec4f(f32(xe_pack_edges(edges)) / 255.0, 0.0, 0.0, 0.0));

  // XeGTAO_FP32_DEPTHS: the selected working depth format is r32float.
  let view_z = center_depth * 0.99999;
  let uv = (vec2f(pixel) + vec2f(0.5)) * xe.viewport.zw;
  let center = xe_view_position(uv, view_z);
  let view_vec = normalize(-center);
  let normal = xe_normal_unpack(textureLoad(view_normals, at, 0).x);
  let radius = xe.effect.x * xe.effect.z;
  let falloff_range = xe.effect.y * radius;
  let falloff_from = radius * (1.0 - xe.effect.y);
  let falloff_mul = -1.0 / falloff_range;
  let falloff_add = falloff_from / falloff_range + 1.0;
  let pixel_size_at_z = view_z * xe.ndc_to_view.x * xe.viewport.z;
  let screen_radius = radius / pixel_size_at_z;
  let min_s = 1.3 / screen_radius;
  let noise = xe_noise(pixel);
  var visibility = clamp((10.0 - screen_radius) / 100.0, 0.0, 1.0) * 0.5;
  var bent_normal = vec3f(0.0);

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
      let s = pow((f32(step) + step_noise) / f32(XE_STEPS), xe.main.x) + min_s;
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
      // Preserve dynamic thin compensation, without eagerly evaluating both
      // lengths when its frame-uniform value is zero (the donor default).
      var falloff_dist0 = distance0;
      var falloff_dist1 = distance1;
      if (xe.main.y > 0.0) {
        falloff_dist0 = length(vec3f(delta0.xy, delta0.z * (1.0 + xe.main.y)));
        falloff_dist1 = length(vec3f(delta1.xy, delta1.z * (1.0 + xe.main.y)));
      }
      let weight0 = clamp(falloff_dist0 * falloff_mul + falloff_add, 0.0, 1.0);
      let weight1 = clamp(falloff_dist1 * falloff_mul + falloff_add, 0.0, 1.0);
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
    // Donor Algorithm 2: the same accepted horizons drive the bent integral.
    let t0 = (6.0 * sin(h0 - n) - sin(3.0 * h0 - n) +
      6.0 * sin(h1 - n) - sin(3.0 * h1 - n) + 16.0 * sin(n) -
      3.0 * (sin(h0 + n) + sin(h1 + n))) / 12.0;
    let t1 = (-cos(3.0 * h0 - n) - cos(3.0 * h1 - n) + 8.0 * cos(n) -
      3.0 * (cos(h0 + n) + cos(h1 + n))) / 12.0;
    bent_normal += xe_rotate_bent(vec3f(direction.xy * t0, -t1), view_vec) * projected_length;
  }
  visibility /= f32(XE_SLICES);
  visibility = pow(max(visibility, 0.0), xe.main.z);
  visibility = max(0.03, visibility);
  textureStore(out_raw_ao, at, xe_raw_output(visibility, normalize(bent_normal)));
}
`;
}
