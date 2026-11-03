import type { SurfelGiPoolLayout } from "../render/gi/surfel/SurfelGiPool.js";
import { surfelGiPoolWgsl } from "../render/gi/surfel/SurfelGiPool.js";
import { SURFEL_GRID_MATH_WGSL } from "./surfel_grid.js";

/** PORT: WebGIYA 0cd7f968 pool age/allocation. ADAPT: explicit active lists,
 * unique free-stack writer phases, frozen candidate parent seeds and u32 age. */
export function surfelLifecycleWgsl(layout: SurfelGiPoolLayout, cascades: number): string {
  return /* wgsl */ `
${surfelGiPoolWgsl(layout)}
${SURFEL_GRID_MATH_WGSL}
struct SurfelLifecycleFrame {
  camera: vec4f,
  previous_origin: vec4f,
  previous_count: u32,
  previous_parity: u32,
  parity: u32,
  frame: u32,
  candidate_count: u32,
  instance_count: u32,
  reserved: vec2u,
}
@group(1) @binding(1) var<storage, read> old_grid: array<u32>;
@group(1) @binding(3) var<uniform> lifecycle_frame: SurfelLifecycleFrame;
// Each candidate: flag/parent/generation/reserved, spatial8, identity12,
// seedGI/count4, guiding72: 100 words. Producer freezes parent before age.
@group(1) @binding(4) var<storage, read> candidates: array<u32>;
// Current scene identity projection: 12 words per captured instance. Cold input,
// never a per-pixel resolve dependency. instance ordinal in lifecycle.flags.
@group(1) @binding(5) var<storage, read> current_identity: array<u32>;
@compute @workgroup_size(64)
fn surfel_initialize(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= SURFEL_CAPACITY) {
    return;
  }
  surfel_store(SURFEL_FREE + id.x, id.x);
  surfel_store(SURFEL_SPATIAL + id.x * 8u + 7u, 0x08000001u);
  surfel_store(SURFEL_VALID + id.x, 0u);
  if (id.x == 0u) {
    for (var i = 0u; i < 64u; i++) {
      atomicStore(&surfel_control[i], 0u);
    }
    atomicStore(&surfel_control[0], SURFEL_CAPACITY);
  }
}
@compute @workgroup_size(64)
fn surfel_prepare(@builtin(global_invocation_id) id: vec3u) {
  if (id.x == 0u) {
    // Find consumes the previous grid before this frame rebuilds its storage.
    atomicStore(&surfel_control[10], atomicLoad(&surfel_control[8]));
    atomicStore(&surfel_control[1], 0u);
    atomicStore(&surfel_control[2], 0u);
    atomicStore(&surfel_control[3], 0u);
    atomicStore(&surfel_control[4], 0u);
  }
  if (id.x >= atomicLoad(&surfel_control[19])) {
    return;
  }
  let slot = surfel_word(SURFEL_ACTIVE[lifecycle_frame.previous_parity] + id.x);
  let at = SURFEL_LIFECYCLE + slot * 12u;
  let instance = surfel_word(at + 11u);
  var valid = instance < lifecycle_frame.instance_count;
  if (valid) {
    valid = current_identity[instance * 12u + 1u] != 0u;
    for (var i = 0u; i < 10u; i++) {
      if (surfel_word(at + i) != current_identity[instance * 12u + i]) {
        valid = false;
      }
    }
  }
  surfel_store(SURFEL_VALID + slot, u32(valid));
  if (!valid) {
    surfel_touch(slot, 255u);
  }
}
@compute @workgroup_size(64)
fn surfel_age(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&surfel_control[19])) {
    return;
  }
  let slot = surfel_word(SURFEL_ACTIVE[lifecycle_frame.previous_parity] + id.x);
  let age_at = SURFEL_SPATIAL + slot * 8u + 7u;
  var age = surfel_word(age_at);
  let income = atomicExchange(&surfel_pool.touched[slot], 0u);
  if (income == 255u) {
    age = 500u;
  } else {
    let cell = surfel_cell_at(surfel_position(slot), lifecycle_frame.previous_origin.xyz, ${cascades}u);
    let occupancy = old_grid[cell + 1u] - old_grid[cell];
    let excess = max(32u, occupancy) - 32u;
    var delta = 1u;
    if (occupancy > 32u) {
      delta += excess / 10u;
    }
    if (occupancy > 64u) {
      // Above this bound donor rent already exceeds TTL: saturate before the
      // square, not after a wrapping u32 multiplication.
      delta += min(excess, 4096u) * min(excess, 4096u) / 32u;
    }
    age += max(delta, income) - income;
  }
  if (age >= 500u) {
    surfel_store(age_at, 0x08000001u);
    surfel_store(SURFEL_VALID + slot, 0u);
    let free = atomicAdd(&surfel_control[0], 1u);
    if (free < SURFEL_CAPACITY) {
      surfel_store(SURFEL_FREE + free, slot);
    } else {
      atomicOr(&surfel_control[8], 2u);
    }
    atomicAdd(&surfel_control[3], 1u);
  } else {
    surfel_store(age_at, age);
    let active_index = atomicAdd(&surfel_control[1], 1u);
    if (active_index < SURFEL_CAPACITY) {
      surfel_store(SURFEL_ACTIVE[lifecycle_frame.parity] + active_index, slot);
    } else {
      atomicOr(&surfel_control[8], 4u);
    }
  }
}
fn surfel_take_free() -> u32 {
  loop {
    let count = atomicLoad(&surfel_control[0]);
    if (count == 0u) {
      return 0xffffffffu;
    }
    let exchanged = atomicCompareExchangeWeak(&surfel_control[0], count, count - 1u);
    if (exchanged.exchanged) {
      return surfel_word(SURFEL_FREE + count - 1u);
    }
  }
}
@compute @workgroup_size(64)
fn surfel_allocate(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= lifecycle_frame.candidate_count) {
    return;
  }
  let candidate = id.x * 100u;
  if (candidates[candidate] == 0u) {
    return;
  }
  let slot = surfel_take_free();
  if (slot == 0xffffffffu) {
    atomicAdd(&surfel_control[4], 1u);
    return;
  }
  let spatial = SURFEL_SPATIAL + slot * 8u;
  for (var i = 0u; i < 8u; i++) {
    surfel_store(spatial + i, candidates[candidate + 4u + i]);
  }
  surfel_store(spatial + 3u, lifecycle_frame.frame);
  surfel_store(spatial + 7u, 0u);
  let identity = SURFEL_LIFECYCLE + slot * 12u;
  // No persistent slot-generation reference crosses allocation: Find freezes
  // parent numeric state before Age. A complete slot overwrite can therefore
  // restart this diagnostic generation without an ABA consumer.
  let generation = max(1u, surfel_word(identity + 10u) + 1u);
  for (var i = 0u; i < 12u; i++) {
    surfel_store(identity + i, candidates[candidate + 12u + i]);
  }
  surfel_store(identity + 10u, generation);
  surfel_store(SURFEL_VALID + slot, 1u);
  atomicStore(&surfel_pool.touched[slot], 0u);
  for (var i = 0u; i < 72u; i++) {
    surfel_store(SURFEL_GUIDING + slot * 72u + i, candidates[candidate + 28u + i]);
  }
  let seed = bitcast<vec3f>(
      vec3u(candidates[candidate + 24u], candidates[candidate + 25u], candidates[candidate + 26u]));
  let seed_count = bitcast<f32>(candidates[candidate + 27u]);
  for (var parity = 0u; parity < 2u; parity++) {
    let moments = SURFEL_MOMENTS[parity] + slot * 12u;
    surfel_store_vec4(moments, vec4f(seed, seed_count));
    surfel_store_vec4(moments + 4u, vec4f(seed, 1.0));
    surfel_store_vec4(moments + 8u, vec4f(1.0));
    for (var i = 0u; i < 64u; i++) {
      surfel_store(SURFEL_RADIAL[parity] + slot * 64u + i, 0u);
    }
  }
  let active_index = atomicAdd(&surfel_control[1], 1u);
  if (active_index < SURFEL_CAPACITY) {
    surfel_store(SURFEL_ACTIVE[lifecycle_frame.parity] + active_index, slot);
  } else {
    atomicOr(&surfel_control[8], 4u);
  }
  atomicAdd(&surfel_control[2], 1u);
}
@compute @workgroup_size(1)
fn surfel_args() {
  let count = atomicLoad(&surfel_control[1]);
  atomicStore(&surfel_control[16], max(1u, (count + 63u) / 64u));
  atomicStore(&surfel_control[17], 1u);
  atomicStore(&surfel_control[18], 1u);
  atomicStore(&surfel_control[19], count);
  atomicStore(&surfel_control[12], max(1u, (count + 31u) / 32u));
  atomicStore(&surfel_control[13], 1u);
  atomicStore(&surfel_control[14], 1u);
}
`;
}
