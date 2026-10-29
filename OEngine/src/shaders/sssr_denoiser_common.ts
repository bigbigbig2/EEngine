import { SSSR_COMMON_WGSL } from "./sssr_common.js";

export const SSSR_DENOISER_COMMON_WGSL = /* wgsl */ `
${SSSR_COMMON_WGSL}
@group(1) @binding(0) var<storage, read> tiles: array<u32>;
@group(1) @binding(1) var<storage, read> counts: array<u32>;
@group(1) @binding(2) var signal: texture_2d<f32>;
@group(1) @binding(3) var statistics: texture_2d<f32>;
@group(1) @binding(4) var history_signal: texture_2d<f32>;
@group(1) @binding(5) var history_statistics: texture_2d<f32>;
@group(1) @binding(6) var history_normal: texture_2d_array<f32>;
@group(1) @binding(7) var history_depth: texture_2d<f32>;
@group(1) @binding(8) var average_signal: texture_2d<f32>;
@group(1) @binding(9) var ray_length: texture_2d<f32>;
@group(1) @binding(10) var temporal_seed: texture_2d<f32>;
@group(1) @binding(11) var temporal_response: texture_2d<f32>;
@group(1) @binding(12) var identity: texture_2d<u32>;
@group(1) @binding(13) var previous_identity: texture_2d<u32>;
@group(1) @binding(14) var reprojected_signal: texture_2d<f32>;
@group(1) @binding(15) var<storage, read_write> debug_values: array<f32>;
@group(1) @binding(16) var linear_sampler: sampler;
@group(1) @binding(17) var output_signal: texture_storage_2d<rgba16float, write>;
@group(1) @binding(18) var output_statistics: texture_storage_2d<rg16float, write>;
@group(1) @binding(19) var output_average: texture_storage_2d<rgba16float, write>;
@group(1) @binding(20) var output_variance: texture_storage_2d<r16float, write>;

// Source 16x16 halo, four 8x8 loads. F32 shared deliberately avoids the
// source's half-packed HDR reduction overflow; storage remains RGBA16F Rec2020.
var<workgroup> shared_radiance: array<vec4f, 256>;
// One vote per invocation. Slot zero becomes the uniform demand count after
// all 64 votes have been read; no atomics or additional full-frame product.
var<workgroup> shared_moment_demand: array<u32, 64>;
const SSSR_LOCAL_NEIGHBORHOOD_KERNEL = array<f32, 5>(
  1.0,
  0.8869204521179199,
  0.6187834143638611,
  0.3395955264568329,
  0.14660696685314178,
);
fn sssr_shared_index(pixel: vec2i) -> u32 {
  return u32(pixel.y * 16 + pixel.x);
}
fn sssr_load_signal(pixel: vec2i) -> vec3f {
  return sssr_to709(textureLoad(signal, sssr_clamp(pixel), 0).rgb);
}
fn sssr_load_halo(tile: vec2u, local: vec2u) {
  for (var part = 0u; part < 4u; part++) {
    let position = vec2i(local + vec2u((part & 1u) * 8u, (part >> 1u) * 8u));
    shared_radiance[sssr_shared_index(position)] = vec4f(
      sssr_load_signal(vec2i(tile) + position - vec2i(4)), 0.0);
  }
}
struct SssrMoments {
  mean: vec3f,
  variance: vec3f,
}
fn sssr_scalar_moments(center: vec2i) -> SssrMoments {
  var mean = vec3f(0.0);
  var variance = vec3f(0.0);
  var total_weight = 0.0;
  for (var y = -4; y <= 4; y++) {
    let weight_y = SSSR_LOCAL_NEIGHBORHOOD_KERNEL[u32(abs(y))];
    for (var x = -4; x <= 4; x++) {
      let weight = SSSR_LOCAL_NEIGHBORHOOD_KERNEL[u32(abs(x))] * weight_y;
      let radiance = shared_radiance[sssr_shared_index(center + vec2i(x, y))].xyz;
      total_weight += weight;
      mean += radiance * weight;
      variance += radiance * radiance * weight;
    }
  }
  mean /= total_weight;
  variance = abs(variance / total_weight - mean * mean);
  return SssrMoments(mean, variance);
}

// Call once, in uniform flow, after the complete 16x16 halo is available.
// Dense tiles reuse its 4 KiB for 128 horizontal first/second moment pairs.
// Sparse tiles retain the identical 81 weights only for requested outputs.
fn sssr_compute_moments(local: vec2u, lane: u32, needed: bool) -> SssrMoments {
  shared_moment_demand[lane] = select(0u, 1u, needed);
  workgroupBarrier();
  if (lane == 0u) {
    var count = 0u;
    for (var index = 0u; index < 64u; index++) {
      count += shared_moment_demand[index];
    }
    shared_moment_demand[0] = count;
  }
  let count = workgroupUniformLoad(&shared_moment_demand[0]);
  var result: SssrMoments;
  if (count >= 32u) {
    var mean0 = vec3f(0.0);
    var mean1 = vec3f(0.0);
    var second0 = vec3f(0.0);
    var second1 = vec3f(0.0);
    var axis_weight = 0.0;
    for (var offset = -4; offset <= 4; offset++) {
      axis_weight += SSSR_LOCAL_NEIGHBORHOOD_KERNEL[u32(abs(offset))];
    }
    let center = vec2i(i32(lane % 8u) + 4, i32(lane / 8u));
    for (var offset = -4; offset <= 4; offset++) {
      let weight = SSSR_LOCAL_NEIGHBORHOOD_KERNEL[u32(abs(offset))];
      let radiance0 = shared_radiance[sssr_shared_index(center + vec2i(offset, 0))].xyz;
      let radiance1 = shared_radiance[sssr_shared_index(center + vec2i(offset, 8))].xyz;
      mean0 += radiance0 * weight;
      second0 += radiance0 * radiance0 * weight;
      mean1 += radiance1 * weight;
      second1 += radiance1 * radiance1 * weight;
    }
    // All original halo readers must finish before its storage is repurposed.
    workgroupBarrier();
    shared_radiance[lane] = vec4f(mean0, 0.0);
    shared_radiance[lane + 64u] = vec4f(mean1, 0.0);
    shared_radiance[lane + 128u] = vec4f(second0, 0.0);
    shared_radiance[lane + 192u] = vec4f(second1, 0.0);
    workgroupBarrier();
    if (needed) {
      var second = vec3f(0.0);
      for (var offset = -4; offset <= 4; offset++) {
        let index = u32(i32(local.y) + 4 + offset) * 8u + local.x;
        let weight = SSSR_LOCAL_NEIGHBORHOOD_KERNEL[u32(abs(offset))];
        result.mean += shared_radiance[index].xyz * weight;
        second += shared_radiance[index + 128u].xyz * weight;
      }
      let total_weight = axis_weight * axis_weight;
      result.mean /= total_weight;
      result.variance = abs(second / total_weight - result.mean * result.mean);
    }
  } else if (needed) {
    result = sssr_scalar_moments(vec2i(local) + vec2i(4));
  }
  // Resolve never rewrites this storage. Reproject keeps its existing uniform
  // barrier before tile reduction, after all per-pixel reprojection work.
  return result;
}
fn sssr_average(pixel: vec2i) -> vec3f {
  let padded = vec2f((frame.dimensions.xy + 7u) / 8u * 8u);
  let uv = (vec2f(pixel) + vec2f(0.5)) / padded;
  return sssr_to709(textureSampleLevel(average_signal, linear_sampler, uv, 0.0).rgb);
}
// Playdead, Copyright (c) 2015, MIT. Full notice alongside AMD notice.
// ffx_denoiser_reflections_common.h::FFX_DNSR_Reflections_ClipAABB.
fn sssr_clip_aabb(minimum: vec3f, maximum: vec3f, value: vec3f) -> vec3f {
  let center = 0.5 * (maximum + minimum);
  let extent = 0.5 * (maximum - minimum) + vec3f(0.001 * current_exposure[0]);
  let vector = value - center;
  let unit = abs(vector / extent);
  let largest = max(max(unit.x, unit.y), unit.z);
  if (largest > 1.0) {
    return center + vector / largest;
  }
  return value;
}
`;
