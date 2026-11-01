import type { ScgiAllocationPlan } from "../render/gi/ScgiCapacity.js";

/** Queue-ordered current topology, not history. One lane fully writes one
 * 16-bin cell. Only live, generation-matched entries contribute bits. */
export function scgiSupportOccupancyWgsl(plan: ScgiAllocationPlan): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read> world: array<u32>;
@group(0) @binding(1) var<storage, read_write> occupancy: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${plan.cells / 16}u) { return; }
  var bits = 0u;
  for (var bin = 0u; bin < 16u; bin++) {
    let entry = ${plan.world.ranges.map!.offset / 4}u + (id.x * 16u + bin) * 2u;
    let slot = world[entry];
    if (slot < ${plan.profile.patches}u &&
        world[${plan.world.ranges.cacheState!.offset / 4}u + slot * 4u + 3u] != 0u &&
        world[${plan.world.ranges.patches!.offset / 4}u + slot * 76u + 23u] == world[entry + 1u]) {
      bits |= 1u << bin;
    }
  }
  occupancy[id.x] = bits;
}
`;
}

/** Exact original octahedral candidate order. Occupancy may reject only a
 * proven-empty cell; it never changes ordering or representative qualification. */
export const SCGI_SUPPORT_CANDIDATE_WGSL = /* wgsl */ `
fn scgi_support_bin(primary: vec2i, direction: u32) -> u32 {
  let step = (direction + 4u) % 9u;
  var bin = primary + vec2i(i32(step % 3u) - 1, i32(step / 3u) - 1);
  if (bin.x < 0 || bin.x > 3) {
    bin.x = select(-1 - bin.x, 7 - bin.x, bin.x > 3);
    bin.y = 3 - bin.y;
  }
  if (bin.y < 0 || bin.y > 3) {
    bin.y = select(-1 - bin.y, 7 - bin.y, bin.y > 3);
    bin.x = 3 - bin.x;
  }
  return u32(bin.y * 4 + bin.x);
}
`;
