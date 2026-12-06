import { SSSR_COMMON_WGSL } from "./sssr_common.js";

// Fixed nine taps, one 10x10 shared color halo per 8x8 work tile. No adaptive radius.
export const SSSR_SPATIAL_WGSL = /* wgsl */ `
${SSSR_COMMON_WGSL}
@group(1) @binding(0) var temporal: texture_2d<f32>;
@group(1) @binding(1) var statistics: texture_2d<f32>;
@group(1) @binding(2) var filtered: texture_storage_2d<rgba16float, write>;
var<workgroup> halo: array<vec4f, 100>;
var<workgroup> tile_active: atomic<u32>;
var<workgroup> tile_active_flag: u32;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) group: vec3u,
        @builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) {
    atomicStore(&tile_active, 0u);
  }
  workgroupBarrier();
  let valid = all(id.xy < frame.work.xy);
  let pixel = vec2i(id.xy);
  var center: SssrWorkSurface;
  var guide = vec4f(0.0, 0.0, 0.0, -1.0);
  if (valid) {
    center = work_surface[sssr_work_index(id.xy)];
    guide = sssr_work_guide(center);
    if (guide.w >= 0.0) {
      atomicStore(&tile_active, 1u);
    }
  }
  workgroupBarrier();
  if (lane == 0u) {
    tile_active_flag = atomicLoad(&tile_active);
  }
  if (workgroupUniformLoad(&tile_active_flag) == 0u) {
    if (valid) {
      textureStore(filtered, pixel, vec4f(0.0));
    }
    return;
  }
  let origin = vec2i(group.xy * 8u) - vec2i(1);
  for (var index = lane; index < 100u; index += 64u) {
    halo[index] = textureLoad(temporal, sssr_work_clamp(origin + vec2i(i32(index % 10u), i32(index / 10u))), 0);
  }
  workgroupBarrier();
  if (!valid) {
    return;
  }
  let value = halo[(id.y % 8u + 1u) * 10u + id.x % 8u + 1u];
  var sum = value;
  var weight_sum = 1.0;
  if (guide.w >= 0.0) {
    let normal = sssr_normalize(guide.xyz);
    let position = sssr_unproject(vec3f(sssr_uv(vec2i(sssr_work_pixel(center))), center.z), frame.inv_projection);
    let world_normal = sssr_normalize((frame.view * vec4f(normal, 0.0)).xyz);
    let stats = textureLoad(statistics, pixel, 0);
    for (var y = 0u; y < 3u; y++) {
      for (var x = 0u; x < 3u; x++) {
        let offset = vec2i(i32(x), i32(y)) - vec2i(1);
        let other_pixel = sssr_work_clamp(pixel + offset);
        let other = work_surface[sssr_work_index(vec2u(other_pixel))];
        let other_guide = sssr_work_guide(other);
        let sample_value = halo[(id.y % 8u + y) * 10u + id.x % 8u + x];
        var weight = 0.0;
        if (any(offset != vec2i(0)) && other_guide.w >= 0.0 &&
            all(sssr_work_identity(center) == sssr_work_identity(other))) {
          let other_position = sssr_unproject(vec3f(sssr_uv(vec2i(sssr_work_pixel(other))), other.z), frame.inv_projection);
          let plane_error = abs(dot(other_position - position, world_normal));
          let depth_weight = exp(-plane_error / max(abs(position.z) * 0.01, frame.settings.y));
          let normal_weight = pow(max(dot(normal, sssr_normalize(other_guide.xyz)), 0.0), 32.0);
          let roughness_weight = exp(-abs(guide.w - other_guide.w) * 20.0);
          let radiance_weight = 1.0 / (1.0 + abs(sssr_luma(sample_value.rgb) - sssr_luma(value.rgb)) /
            max(0.5, sssr_luma(value.rgb) * (0.25 + sqrt(stats.x))));
          weight = exp(-0.5 * f32(dot(offset, offset))) * depth_weight * normal_weight * roughness_weight * radiance_weight *
            (0.25 + 0.75 * (1.0 - abs(value.a - sample_value.a)));
        }
        sum += sample_value * weight;
        weight_sum += weight;
      }
    }
  }
  textureStore(filtered, pixel, sum / weight_sum);
}
`;
