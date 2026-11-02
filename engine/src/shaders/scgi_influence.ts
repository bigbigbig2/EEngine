import type { ScgiInfluencePlan } from "../render/gi/ScgiSupport.js";

/** Adaptation of WickedEngine MIT count/offset/scatter organization.
 * Copyright (c) 2026 Turanszki Janos. Fixed source
 * df44c3db4c4927492bc9c791eac715d98d7ed091; local exact bounds,
 * portable atomics and two support radii. No shader-side capacity truncation. */
export function scgiInfluenceWgsl(plan: ScgiInfluencePlan): string {
  const source = plan.source;
  const word = (name: string) => `${plan.arena.ranges[name]!.offset / 4}u`;
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read> world: array<u32>;
@group(0) @binding(1) var<storage, read_write> influence: array<atomic<u32>>;
const PATCH: u32 = ${source.world.ranges.patches!.offset / 4}u;
const STATE: u32 = ${source.world.ranges.cacheState!.offset / 4}u;
const CELLS: u32 = ${plan.cells}u;
const COUNTS: u32 = ${word("counts")};
const OFFSETS: u32 = ${word("offsets")};
const CURSORS: u32 = ${word("cursors")};
fn wf(at: u32) -> f32 {
  return bitcast<f32>(world[at]);
}
fn wv(at: u32) -> vec3f {
  return bitcast<vec3f>(vec3u(world[at], world[at + 1u], world[at + 2u]));
}
fn visit(slot: u32, writing: bool) {
  if (slot >= ${source.profile.patches}u || world[STATE + slot * 4u + 3u] == 0u) {
    return;
  }
  let at = PATCH + slot * 76u;
  let cascade = world[at + 21u];
  if (cascade >= ${source.profile.cascades}u) {
    atomicOr(&influence[2u], 1u);
    return;
  }
  let scale = wf(27u + cascade * 4u);
  let position = wv(at);
  let center = vec3i(floor(position / scale));
  let origin = bitcast<vec3i>(vec3u(world[40u + cascade * 4u], world[41u + cascade * 4u], world[42u + cascade * 4u]));
  for (var tier = 0u; tier < ${plan.tiers}u; tier++) {
    let width = select(3u, 5u, tier == 1u);
    let radius = scale * f32(tier + 1u);
    let first = center - vec3i(i32(tier + 1u));
    for (var i = 0u; i < width * width * width; i++) {
      let coordinate = first + vec3i(i32(i % width), i32((i / width) % width), i32(i / (width * width)));
      let relative = coordinate - origin;
      if (any(relative < vec3i(-2)) || any(relative >= vec3i(${source.profile.resolution + 2}))) {
        continue;
      }
      let low = vec3f(coordinate) * scale;
      let nearest = clamp(position, low, low + vec3f(scale));
      let delta = position - nearest;
      if (dot(delta, delta) > radius * radius) {
        continue;
      }
      let r = ${plan.resolution};
      let xyz = relative + vec3i(2);
      let cell = tier * CELLS + cascade * ${plan.resolution ** 3}u + u32((xyz.x * r + xyz.y) * r + xyz.z);
      if (!writing) {
        atomicAdd(&influence[COUNTS + cell], 1u);
      } else {
        let ticket = atomicAdd(&influence[CURSORS + cell], 1u);
        let index = atomicLoad(&influence[OFFSETS + cell]) + ticket;
        let capacity = select(${plan.narrowCapacity}u, ${plan.wideCapacity}u, tier == 1u);
        if (ticket >= atomicLoad(&influence[COUNTS + cell]) || index >= capacity) {
          atomicOr(&influence[2u], 2u);
          return;
        }
        let base = select(${word("narrow")}, ${word("wide")}, tier == 1u);
        atomicStore(&influence[base + index], slot);
      }
    }
  }
}
@compute @workgroup_size(64)
fn count(@builtin(global_invocation_id) id: vec3u) {
  visit(id.x, false);
}
@compute @workgroup_size(64)
fn offsets(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= CELLS * ${plan.tiers}u) {
    return;
  }
  let count = atomicLoad(&influence[COUNTS + id.x]);
  let tier = id.x / CELLS;
  let offset = atomicAdd(&influence[tier], count);
  atomicStore(&influence[OFFSETS + id.x], offset);
  let capacity = select(${plan.narrowCapacity}u, ${plan.wideCapacity}u, tier == 1u);
  if (offset > capacity || count > capacity - min(offset, capacity)) {
    atomicOr(&influence[2u], 4u);
  }
}
@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) id: vec3u) {
  visit(id.x, true);
}
`;
}
