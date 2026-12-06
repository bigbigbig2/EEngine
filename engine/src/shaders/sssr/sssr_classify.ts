import { SSSR_COMMON_WGSL } from "./sssr_common.js";

// Fixed one ray per eligible work pixel. No history/variance/roughness sampling tiers.
export function sssrClassifyWgsl(subgroups: boolean): string {
  const reserve = subgroups
    ? /* wgsl */ `
  let count = subgroupAdd(select(0u, 1u, eligible));
  let offset = subgroupExclusiveAdd(select(0u, 1u, eligible));
  var reservation = 0u;
  if (subgroupElect() && count > 0u) {
    reservation = atomicAdd(&counts[0], count);
  }
  let base = subgroupBroadcastFirst(reservation);
  if (eligible) {
    rays[base + offset] = vec2u(index, 0u);
  }
`
    : /* wgsl */ `
  prefix[lane] = select(0u, 1u, eligible);
  workgroupBarrier();
  for (var offset = 1u; offset < 64u; offset *= 2u) {
    var previous = 0u;
    if (lane >= offset) {
      previous = prefix[lane - offset];
    }
    workgroupBarrier();
    prefix[lane] += previous;
    workgroupBarrier();
  }
  if (lane == 0u) {
    if (prefix[63] > 0u) {
      ray_base = atomicAdd(&counts[0], prefix[63]);
    }
  }
  workgroupBarrier();
  if (eligible) {
    rays[ray_base + prefix[lane] - 1u] = vec2u(index, 0u);
  }
`;
  return /* wgsl */ `
${subgroups ? "enable subgroups;" : ""}
${SSSR_COMMON_WGSL}
@group(1) @binding(0) var<storage, read_write> rays: array<vec2u>;
@group(1) @binding(1) var<storage, read_write> counts: array<atomic<u32>>;
@group(1) @binding(2) var raw: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var ray_length: texture_storage_2d<r32float, write>;
@group(1) @binding(4) var<storage, read_write> debug_values: array<f32>;
@group(1) @binding(5) var history_signal: texture_storage_2d<rgba16float, write>;
@group(1) @binding(6) var history_statistics: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var<storage, read_write> active_tiles: array<u32>;
${subgroups ? "" : "var<workgroup> prefix: array<u32, 64>;\nvar<workgroup> ray_base: u32;"}
var<workgroup> tile_count: atomic<u32>;
@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    atomicStore(&tile_count, 0u);
  }
  workgroupBarrier();
  let valid = all(id.xy < frame.work.xy);
  let index = sssr_work_index(id.xy);
  var eligible = false;
  if (valid) {
    eligible = sssr_work_guide(work_surface[index]).w >= 0.0;
    if (!eligible) {
      textureStore(raw, vec2i(id.xy), vec4f(0.0));
      textureStore(ray_length, vec2i(id.xy), vec4f(-1.0));
      textureStore(history_signal, vec2i(id.xy), vec4f(0.0));
      textureStore(history_statistics, vec2i(id.xy), vec4f(0.0));
    }
    if (frame.state.w == 5u && frame.capacity.w == frame.dimensions.w) {
      debug_values[index] = -2.0;
    }
    if (frame.state.w == 3u && frame.capacity.w == frame.dimensions.w) {
      debug_values[index] = select(0.0, 1.0, eligible);
    }
    if (frame.state.w == 4u && frame.capacity.w == frame.dimensions.w && !eligible) {
      debug_values[index] = 1.0;
    }
  }
  if (eligible) {
    atomicAdd(&tile_count, 1u);
  }
  workgroupBarrier();
  if (lane == 0u && atomicLoad(&tile_count) > 0u) {
    let tile_slot = atomicAdd(&counts[1], 1u);
    active_tiles[tile_slot] = (group.x & 0xffffu) | (group.y << 16u);
  }
${reserve}
}
`;
}
