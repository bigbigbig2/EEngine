import type { SurfelGiPoolLayout } from "../render/gi/surfel/SurfelGiPool.js";
import { surfelGiPoolWgsl } from "../render/gi/surfel/SurfelGiPool.js";
import { SURFEL_GRID_MATH_WGSL } from "./surfel_grid.js";
import { surfelVisibilityWgsl } from "./surfel_visibility.js";

/** PORT: WebGIYA 0cd7f968 FindMissing + immutable parent seed adaptation.
 * Exactly one winner per 8x8 tile. Only winners copy lifecycle/parent state. */
export function surfelFindMissingWgsl(
  layout: SurfelGiPoolLayout,
  cascades: number,
  product: boolean
): string {
  const cells = 32768 * cascades;
  return /* wgsl */ `
${surfelVisibilityWgsl(product)}
${surfelGiPoolWgsl(layout)}
${SURFEL_GRID_MATH_WGSL}
@group(1) @binding(1) var<storage, read> previous_grid: array<u32>;
@group(1) @binding(3) var<storage, read_write> spawn_candidates: array<u32>;
var<workgroup> spawn_minimum: atomic<u32>;
var<workgroup> spawn_maximum: atomic<u32>;
fn surfel_hash1(value: u32) -> u32 {
  var x = value;
  x += x << 10u;
  x ^= x >> 6u;
  x += x << 3u;
  x ^= x >> 11u;
  x += x << 15u;
  return x;
}
fn surfel_hash_combine(x: u32, y: u32) -> u32 {
  var seed = (x * 1664525u + y + 1013904223u) * 1664525u;
  seed ^= seed >> 11u;
  seed ^= (seed << 7u) & 0x9d2c5680u;
  seed ^= (seed << 15u) & 0xefc60000u;
  seed ^= seed >> 18u;
  return seed;
}
fn spawn_weight(position: vec3f, normal: vec3f, slot: u32, overscale: f32) -> f32 {
  let delta = position - surfel_position(slot);
  let distance = length(delta) * (1.0 + abs(dot(delta, surfel_normal(slot))) * 2.0);
  let radius = surfel_radius(surfel_position(slot), settings.camera_position_exposure.xyz);
  return smoothstep(radius * overscale, 0.0, distance) * max(0.0, dot(surfel_normal(slot), normal));
}
fn spawn_store_float(at: u32, value: f32) {
  spawn_candidates[at] = bitcast<u32>(value);
}
fn spawn_packed_normal(normal: vec3f) -> vec3f {
  let unit = clamp(normal * 0.5 + 0.5, vec3f(0.0), vec3f(1.0));
  let packed = vec3u(unit * vec3f(2047.0, 1023.0, 2047.0));
  return normalize(vec3f(packed) * 2.0 / vec3f(2047.0, 1023.0, 2047.0) - 1.0);
}
@compute @workgroup_size(8, 8)
fn surfel_find_missing(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) local: vec3u) {
  let lane = local.y * 8u + local.x;
  let tile = group.y * ((settings.dimensions.x + 7u) / 8u) + group.x;
  let candidate = tile * 100u;
  if (lane == 0u) {
    spawn_candidates[candidate] = 0u;
    atomicStore(&spawn_minimum, 0xffffffffu);
    atomicStore(&spawn_maximum, 0u);
  }
  workgroupBarrier();
  let pixel = group.xy * 8u + local.xy;
  let receiver = surfel_receiver(pixel);
  var cell = 0u;
  var count = 0u;
  var total = 0.0;
  var score = 0.0;
  var highest = 0.0;
  var second = 0.0;
  var parent = 0xffffffffu;
  var parent_weight = 0.0;
  var irradiance = vec3f(0.0);
  let identity_valid = receiver.instance_slot < settings.instance_count &&
                       visibility_identity[receiver.instance_slot * 12u + 1u] != 0u;
  if (receiver.valid && identity_valid && atomicLoad(&surfel_control[10]) == 0u) {
    cell = surfel_cell_at(receiver.position, settings.previous_grid_origin.xyz, ${cascades}u);
    let begin = previous_grid[cell];
    count = previous_grid[cell + 1u] - begin;
    for (var i = 0u; i < min(count, 128u); i++) {
      let slot = previous_grid[${cells + 1}u + begin + i];
      if (slot >= SURFEL_CAPACITY || surfel_word(SURFEL_VALID + slot) == 0u) {
        continue;
      }
      let weight = spawn_weight(receiver.position, receiver.normal, slot, 1.25);
      score += spawn_weight(receiver.position, receiver.normal, slot, 1.0);
      total += weight;
      let alignment = max(0.0, dot(surfel_normal(slot), receiver.normal));
      if (settings.frame - surfel_word(SURFEL_SPATIAL + slot * 8u + 3u) >= 8u && alignment > 0.9 &&
          weight > parent_weight) {
        parent = slot;
        parent_weight = weight;
      }
      if (weight > highest) {
        second = highest;
        highest = weight;
      } else if (weight > second) {
        second = weight;
      }
      irradiance += surfel_vec3(SURFEL_MOMENTS[settings.previous_parity] + slot * 12u) * weight;
      let same_cell =
          surfel_cell_at(surfel_position(slot), settings.previous_grid_origin.xyz, ${cascades}u) == cell;
      if (count <= 32u && alignment > 0.8 && same_cell) {
        surfel_touch(slot, 5u);
      }
    }
    let fullness = smoothstep(24.0, 32.0, f32(count));
    if (score > mix(3.5, 3.0, fullness) && second > mix(0.9, 0.8, fullness)) {
      atomicMax(&spawn_maximum, (bitcast<u32>(score) & 0xffffffc0u) | lane);
    }
    let seed = surfel_hash_combine(surfel_hash_combine(pixel.x, surfel_hash1(pixel.y)), settings.frame);
    let random = bitcast<f32>((seed & 0x007fffffu) | 0x3f800000u) - 1.0;
    let probability =
        5000.0 * (receiver.view_depth / 64.0) / f32(settings.dimensions.x * settings.dimensions.y);
    if (second < 0.4 && score < 0.1 && count < 32u && random < probability) {
      atomicMin(&spawn_minimum, (bitcast<u32>(total) & 0xffffffc0u) | lane);
    }
  }
  workgroupBarrier();
  let maximum = atomicLoad(&spawn_maximum);
  if (maximum != 0u && (maximum & 63u) == lane) {
    var victim = 0xffffffffu;
    var victim_weight = -1.0;
    let begin = previous_grid[cell];
    for (var i = 0u; i < min(count, 128u); i++) {
      let slot = previous_grid[${cells + 1}u + begin + i];
      if (slot >= SURFEL_CAPACITY || surfel_word(SURFEL_VALID + slot) == 0u) {
        continue;
      }
      let weight = spawn_weight(receiver.position, receiver.normal, slot, 1.25);
      if (weight >= victim_weight) {
        victim_weight = weight;
        victim = slot;
      }
    }
    if (victim != 0xffffffffu) {
      surfel_touch(victim, 255u);
    }
  }
  let minimum = atomicLoad(&spawn_minimum);
  if (minimum == 0xffffffffu || (minimum & 63u) != lane) {
    return;
  }
  spawn_candidates[candidate] = 1u;
  spawn_candidates[candidate + 1u] = parent;
  let allocated_normal = spawn_packed_normal(receiver.normal);
  for (var axis = 0u; axis < 3u; axis++) {
    spawn_store_float(candidate + 4u + axis, receiver.position[axis]);
    spawn_store_float(candidate + 8u + axis, allocated_normal[axis]);
  }
  for (var i = 0u; i < 12u; i++) {
    spawn_candidates[candidate + 12u + i] = visibility_identity[receiver.instance_slot * 12u + i];
  }
  let seed = irradiance / max(1e-5, total);
  for (var axis = 0u; axis < 3u; axis++) {
    spawn_store_float(candidate + 24u + axis, seed[axis]);
  }
  var inherit = false;
  if (parent != 0xffffffffu) {
    inherit = dot(surfel_normal(parent), allocated_normal) > 0.95;
  }
  var seed_count = 1.0;
  if (inherit) {
    seed_count = min(4.0, surfel_float(SURFEL_MOMENTS[settings.previous_parity] + parent * 12u + 3u));
  }
  spawn_store_float(candidate + 27u, seed_count);
  for (var i = 0u; i < 72u; i++) {
    var value = 0u;
    if (inherit) {
      value = surfel_word(SURFEL_GUIDING + parent * 72u + i);
    }
    spawn_candidates[candidate + 28u + i] = value;
  }
}
`;
}
