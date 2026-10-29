import { SSSR_COMMON_WGSL } from "./sssr_common.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "./native_environment_sample.js";

// AMD MIT, classify_tiles.h. Both compaction executions preserve the same
// explicit screen-quad qualification; subgroup lane IDs never encode a quad.
export function sssrClassifyWgsl(subgroups: boolean): string {
  const compaction = subgroups ? /* wgsl */ `
  let count = subgroupAdd(select(0u, 1u, needs_ray));
  let offset = subgroupExclusiveAdd(select(0u, 1u, needs_ray));
  let leader = subgroupElect();
  var range = 0u;
  if (leader && count > 0u) {
    range = atomicAdd(&counts[0], count);
  }
  let base = subgroupBroadcastFirst(range);
  if (lane == 0u && atomicLoad(&tile_count) > 0u) {
    let slot = atomicAdd(&counts[1], 1u);
    tiles[slot] = group.y * frame.capacity.x + group.x;
  }
  if (needs_ray) {
    rays[base + offset] = vec2u(sssr_index(pixel), flags);
  }
` : /* wgsl */ `
  for (var offset = 1u; offset < 64u; offset *= 2u) {
    var neighbor = 0u;
    if (lane >= offset) {
      neighbor = prefix[lane - offset];
    }
    workgroupBarrier();
    prefix[lane] += neighbor;
    workgroupBarrier();
  }
  if (lane == 0u) {
    ray_base = 0u;
    if (prefix[63] > 0u) {
      ray_base = atomicAdd(&counts[0], prefix[63]);
    }
    if (atomicLoad(&tile_count) > 0u) {
      let slot = atomicAdd(&counts[1], 1u);
      tiles[slot] = group.y * frame.capacity.x + group.x;
    }
  }
  workgroupBarrier();
  if (needs_ray) {
    rays[ray_base + prefix[lane] - 1u] = vec2u(sssr_index(pixel), flags);
  }
`;
  return /* wgsl */ `
${subgroups ? "enable subgroups;" : ""}
${SSSR_COMMON_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
@group(1) @binding(0) var previous_statistics: texture_2d<f32>;
@group(1) @binding(1) var<storage, read_write> rays: array<vec2u>;
@group(1) @binding(2) var<storage, read_write> tiles: array<u32>;
@group(1) @binding(3) var<storage, read_write> counts: array<atomic<u32>>;
@group(1) @binding(4) var raw: texture_storage_2d<rgba16float, write>;
@group(1) @binding(5) var next_statistics: texture_storage_2d<rg16float, write>;
@group(1) @binding(6) var average: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var ray_length: texture_storage_2d<r32float, write>;
@group(1) @binding(8) var environment: texture_2d<f32>;
@group(1) @binding(9) var<storage, read_write> debug_values: array<f32>;
var<workgroup> eligible_lanes: array<u32, 64>;
var<workgroup> copies: array<u32, 64>;
${subgroups ? "" : "var<workgroup> prefix: array<u32, 64>;\nvar<workgroup> ray_base: u32;"}
var<workgroup> tile_count: atomic<u32>;

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let local = sssr_remap(lane);
  let pixel = group.xy * 8u + local;
  let valid = sssr_valid_pixel(pixel);
  var eligible = false;
  var alpha = 1.0;
  if (valid) {
    let index = sssr_index(pixel);
    let flags = sssr_receiver_flags(index);
    let guide = sssr_receiver_guide(index, frame.dimensions.w);
    alpha = guide.w;
    eligible = (flags & 1u) != 0u && (flags & (2u << frame.dimensions.w)) != 0u &&
      alpha < frame.settings.x && sssr_depth(vec2i(pixel)) > 0.0;
    var fallback = vec3f(0.0);
    if (!eligible && (flags & 1u) != 0u && sssr_depth(vec2i(pixel)) > 0.0) {
      let uv = sssr_uv(vec2i(pixel));
      let view_ray = sssr_unproject(vec3f(uv, sssr_depth(vec2i(pixel))), frame.inv_projection);
      var normal = guide.xyz;
      if (dot(normal, normal) < 1e-20) {
        normal = sssr_receiver_guide(index, 0u).xyz;
      }
      let view_normal = sssr_normalize((frame.view * vec4f(normal, 0.0)).xyz);
      let reflected = reflect(normalize(view_ray), view_normal);
      let world_direction = sssr_normalize((frame.inv_view * vec4f(reflected, 0.0)).xyz);
      // This is a real denoiser halo input even when its final response is zero.
      fallback = sample_native_environment(environment, world_direction, sqrt(alpha)) * current_exposure[0];
    }
    textureStore(raw, vec2i(pixel), vec4f(sssr_to2020(fallback), 0.0));
    textureStore(next_statistics, vec2i(pixel), vec4f(0.0));
    // Negative means there is no finite endpoint. A valid zero length is
    // distinct and remains eligible for the donor's virtual reprojection.
    textureStore(ray_length, vec2i(pixel), vec4f(-1.0));
    if (frame.state.w == 5u && frame.capacity.w == frame.dimensions.w) {
      debug_values[index] = -2.0;
    }
  }
  eligible_lanes[lane] = select(0u, 1u, eligible);
  if (lane == 0u) {
    atomicStore(&tile_count, 0u);
    textureStore(average, vec2i(group.xy), vec4f(0.0));
  }
  workgroupBarrier();
  let samples = frame.state.y;
  let base_ray = samples == 4u || (samples == 1u && (local.x & 1u) == 0u && (local.y & 1u) == 0u) ||
    (samples == 2u && (local.x & 1u) == (local.y & 1u));
  var needs_ray = eligible && (base_ray || alpha < 0.0001);
  var sampling_reason = select(0u, 1u, needs_ray);
  if (eligible && alpha < 0.0001) {
    sampling_reason = 5u;
  }
  if (eligible && !needs_ray && frame.state.z != 0u) {
    needs_ray = textureLoad(previous_statistics, vec2i(pixel), 0).x > frame.physical.y;
    sampling_reason = select(0u, 2u, needs_ray);
  }
  // A quad's designated base can be background/rough/unlit. Promote unserved
  // receivers rather than leaving a zero-valued hole at reflective boundaries.
  var designated = local & vec2u(0xfffffffeu);
  if (samples == 2u) {
    designated = local ^ vec2u(1u, 0u);
  }
  if (eligible && !needs_ray && eligible_lanes[sssr_lane(designated)] == 0u) {
    needs_ray = true;
    sampling_reason = 3u;
  }
  if (valid && frame.state.w == 3u && frame.capacity.w == frame.dimensions.w) {
    debug_values[sssr_index(pixel)] = f32(select(sampling_reason, 4u, eligible && !needs_ray));
  }
  copies[lane] = select(0u, 1u, eligible && !needs_ray);
  ${subgroups ? "" : "prefix[lane] = select(0u, 1u, needs_ray);"}
  if (eligible) {
    atomicAdd(&tile_count, 1u);
  }
  workgroupBarrier();
  var flags = 0u;
  if (base_ray && needs_ray && samples != 4u) {
    flags |= copies[sssr_lane(local ^ vec2u(1u, 0u))];
    if (samples == 1u) {
      flags |= copies[sssr_lane(local ^ vec2u(0u, 1u))] << 1u;
      flags |= copies[sssr_lane(local ^ vec2u(1u, 1u))] << 2u;
    }
  }
${compaction}
}
`;
}
