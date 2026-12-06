import { SSSR_COMMON_WGSL } from "./sssr_common.js";
import { SSSR_INDIRECT_LAYOUT_WGSL } from "../../render/reflections/SssrAbi.js";

// Fixed nine taps, one 10x10 shared color halo per active 8x8 work tile, dispatched sparsely.
export const SSSR_SPATIAL_WGSL = /* wgsl */ `
${SSSR_COMMON_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
@group(1) @binding(0) var temporal: texture_2d<f32>;
@group(1) @binding(1) var statistics: texture_2d<f32>;
@group(1) @binding(2) var filtered: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var<storage, read> active_tiles: array<u32>;
@group(1) @binding(4) var<storage, read> work_args: SssrIndirectWork;
var<workgroup> halo: array<vec4f, 100>;
@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile_idx = group.y * groups.x + group.x;
  if (tile_idx >= work_args.active_tile_count) {
    return;
  }
  let packed_tile = active_tiles[tile_idx];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let work_xy = tile_xy * 8u + local_id.xy;
  let valid = all(work_xy < frame.work.xy);
  let pixel = vec2i(work_xy);
  var center: SssrWorkSurface;
  var guide = vec4f(0.0, 0.0, 0.0, -1.0);
  if (valid) {
    center = work_surface[sssr_work_index(work_xy)];
    guide = sssr_work_guide(center);
  }
  let origin = vec2i(tile_xy * 8u) - vec2i(1);
  for (var index = lane; index < 100u; index += 64u) {
    halo[index] = textureLoad(temporal, sssr_work_clamp(origin + vec2i(i32(index % 10u), i32(index / 10u))), 0);
  }
  workgroupBarrier();
  if (!valid) {
    return;
  }
  let value = halo[(local_id.y + 1u) * 10u + local_id.x + 1u];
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
        if (all(offset == vec2i(0))) {
          continue;
        }
        let other_pixel = sssr_work_clamp(pixel + offset);
        let other = work_surface[sssr_work_index(vec2u(other_pixel))];
        let other_guide = sssr_work_guide(other);
        if (other_guide.w >= 0.0 && all(sssr_work_identity(center) == sssr_work_identity(other))) {
          let sample_value = halo[(local_id.y + y) * 10u + local_id.x + x];
          let other_position = sssr_unproject(vec3f(sssr_uv(vec2i(sssr_work_pixel(other))), other.z), frame.inv_projection);
          let plane_error = abs(dot(other_position - position, world_normal));
          let depth_weight = exp(-plane_error / max(abs(position.z) * 0.01, frame.settings.y));
          let normal_weight = pow(max(dot(normal, sssr_normalize(other_guide.xyz)), 0.0), 32.0);
          let roughness_weight = exp(-abs(guide.w - other_guide.w) * 20.0);
          let radiance_weight = 1.0 / (1.0 + abs(sssr_luma(sample_value.rgb) - sssr_luma(value.rgb)) /
            max(0.5, sssr_luma(value.rgb) * (0.25 + sqrt(stats.x))));
          let weight = exp(-0.5 * f32(dot(offset, offset))) * depth_weight * normal_weight * roughness_weight * radiance_weight *
            (0.25 + 0.75 * (1.0 - abs(value.a - sample_value.a)));
          sum += sample_value * weight;
          weight_sum += weight;
        }
      }
    }
  }
  textureStore(filtered, pixel, sum / weight_sum);
}
`;
