import { SCGI_RECEIVER_SNAPSHOT_WGSL } from "../render/gi/ScgiReceiverSnapshot.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";

/** GPU old/new bounds union. One lane per source slot; exact identity and
 * world bounds, no CPU object scan. Output overflow upgrades to full dirty. */
export const SCGI_INVALIDATION_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
struct Settings {
  count: u32,
  capacity: u32,
  previous_valid: u32,
  material_epoch: u32,
  guard: f32,
  reserved: vec3f,
}
@group(0) @binding(0) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(1) var<storage, read> lineage: array<vec4u>;
@group(0) @binding(2) var<storage, read> previous: array<u32>;
@group(0) @binding(3) var<storage, read_write> next: array<u32>;
@group(0) @binding(4) var<storage, read_write> dirty: array<atomic<u32>>;
@group(0) @binding(5) var<uniform> settings: Settings;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= settings.capacity) {
    return;
  }
  let at = slot*32u;
  var record: array<u32, 32>;
  var low = vec3f(3.402823466e38);
  var high = vec3f(-3.402823466e38);
  if (slot<settings.count && (source[slot].flags&1u) != 0u) {
    let item = source[slot];
    let transform = eengine_instance_current_object_to_world(item);
    for (var corner = 0u; corner<8u; corner++) {
      let p = select(item.bounds_min.xyz, item.bounds_max.xyz, vec3u(corner&1u, corner&2u, corner&4u) != vec3u(0u));
      let world = (transform*vec4f(p, 1.0)).xyz;
      low = min(low, world);
      high = max(high, world);
    }
    record[0] = 1u;
    record[1] = item.geometry_record_index;
    record[2] = item.material_handle;
    record[3] = item.flags;
    let identity = lineage[slot];
    for (var i = 0u; i<4u; i++) {
      record[4u+i] = identity[i];
    }
    record[8] = item.dynamic_revision;
    record[9] = item.product_table_slot;
    record[10] = bitcast<u32>(item.bounds_min.w);
    record[11] = settings.material_epoch;
    for (var i = 0u; i<3u; i++) {
      record[12u+i] = bitcast<u32>(low[i]);
      record[16u+i] = bitcast<u32>(high[i]);
    }
    // Rotating/moving inside an unchanged AABB must still invalidate.
    let a = bitcast<vec4u>(item.current_affine_0);
    let b = bitcast<vec4u>(item.current_affine_1);
    let c = bitcast<vec4u>(item.current_affine_2);
    for (var i = 0u; i<4u; i++) {
      record[20u+i] = a[i];
      record[24u+i] = b[i];
      record[28u+i] = c[i];
    }
  }
  var changed = settings.previous_valid == 0u;
  for (var i = 0u; i<32u; i++) {
    changed = changed || record[i] != previous[at+i];
    next[at+i] = record[i];
  }
  let old_active = settings.previous_valid != 0u && previous[at] != 0u;
  if (!changed || (record[0] == 0u && !old_active)) {
    return;
  }
  atomicStore(&dirty[2], 1u);
  if (old_active) {
    let old_low = bitcast<vec3f>(vec3u(previous[at+12u], previous[at+13u], previous[at+14u]));
    let old_high = bitcast<vec3f>(vec3u(previous[at+16u], previous[at+17u], previous[at+18u]));
    low = min(low, old_low);
    high = max(high, old_high);
  }
  low -= vec3f(settings.guard);
  high += vec3f(settings.guard);
  let ticket = atomicAdd(&dirty[0], 1u);
  let invalid_low = any((bitcast<vec3u>(low)&vec3u(0x7f800000u)) == vec3u(0x7f800000u));
  let invalid_high = any((bitcast<vec3u>(high)&vec3u(0x7f800000u)) == vec3u(0x7f800000u));
  if (ticket >= 32u || invalid_low || invalid_high) {
    atomicStore(&dirty[1], 1u);
    return;
  }
  for (var i = 0u; i<3u; i++) {
    atomicStore(&dirty[4u+ticket*8u+i], bitcast<u32>(low[i]));
    atomicStore(&dirty[8u+ticket*8u+i], bitcast<u32>(high[i]));
  }
}
`;

/** Exact representative validation against the current immutable scene and
 * material publication. A stored source slot is only an acceleration index;
 * full lineage is checked before it can certify a live representative. */
export function scgiRepresentativeValidationWgsl(
  patches: number,
  patchBase: number,
  stateBase: number
): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${SCGI_RECEIVER_SNAPSHOT_WGSL}
@group(0) @binding(0) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(1) var<storage, read> lineage: array<vec4u>;
@group(0) @binding(2) var<storage, read> native: array<u32>;
@group(0) @binding(3) var<storage, read_write> world: array<u32>;
@group(0) @binding(4) var<storage, read> old_facts: array<u32>;
@group(0) @binding(5) var<storage, read> receivers: ScgiReceiverPublication;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${patches}u) {
    return;
  }
  let at = ${patchBase}u + id.x * 76u;
  let state = ${stateBase}u + id.x * 4u;
  if (world[state + 3u] == 0u) {
    return;
  }
  let slot = scgi_receiver_index(&receivers, 0u, world[at + 27u]);
  var valid = slot < arrayLength(&source) && slot < arrayLength(&lineage);
  if (valid) {
    let item = source[slot];
    let exact = lineage[slot];
    valid = (item.flags & 1u) != 0u;
    for (var lane = 0u; lane < 4u; lane++) {
      valid = valid && world[at + 8u + lane] == exact[lane];
    }
    let product = eengine_instance_virtual_geometry(item);
    valid = valid && world[at + 12u] == select(0u, item.product_table_slot, product) &&
    world[at + 13u] == select(0u, eengine_instance_geometry_generation(item), product) &&
    world[at + 15u] == eengine_instance_geometry_generation(item) &&
    world[at + 17u] == item.material_handle && world[at + 19u] == item.dynamic_revision;
    if (!product) {
      valid = valid && world[at + 14u] == item.geometry_record_index;
    }
    let old = slot * 32u;
    // Replaced/grown invalidation storage cannot certify an old transform.
    // Rediscovery is bounded and safer than retaining geometry without facts.
    valid = valid && old + 31u < arrayLength(&old_facts) && old_facts[old] != 0u &&
      old_facts[old + 1u] == item.geometry_record_index;
    if (old_facts[old] != 0u) {
      // Compact ordinals can move when a world removes/reorders instances.
      // An affine from a different old ordinal must never certify this owner.
      for (var lane = 0u; lane < 4u; lane++) {
        valid = valid && old_facts[old + 4u + lane] == exact[lane];
      }
      let a = bitcast<vec4u>(item.current_affine_0);
      let b = bitcast<vec4u>(item.current_affine_1);
      let c = bitcast<vec4u>(item.current_affine_2);
      for (var lane = 0u; lane < 4u; lane++) {
        valid = valid && a[lane] == old_facts[old + 20u + lane] &&
        b[lane] == old_facts[old + 24u + lane] && c[lane] == old_facts[old + 28u + lane];
      }
    }
    if (item.material_handle >= native[1u]) {
      valid = false;
    }
    else {
      valid = valid && world[at + 18u] == native[native[0u] + item.material_handle * 8u + 5u];
    }
  }
  if (!valid) {
    // Cache maintain removes the mapping and liveness before claims run.
    // Do not let a stale owner pass spatial lookup and extend its lifetime.
    world[state + 1u] = 1u;
    world[at + 24u] = 0u;
    world[at + 35u] = 0u;
    world[at + 39u] = 0u;
    world[at + 69u] = 0u;
    world[at + 31u] = 0xffffffffu;
  }
}
`;
}
