import { SCGI_ABI } from "../render/gi/ScgiAbi.js";
import { SCGI_SPATIAL_WGSL } from "../render/gi/ScgiSpatial.js";
import type { ScgiAllocationPlan } from "../render/gi/ScgiCapacity.js";
import { SCGI_CACHE_WORKGROUP_SIZE as W, SCGI_CACHE_COUNTER } from "../render/gi/ScgiCacheLayout.js";

/** Stable slots, one winner per owner layer and queue-ordered topology. No source code
 * from Unity is included. Each cross-workgroup dependency is a new dispatch. */
export function scgiCacheWgsl(plan: ScgiAllocationPlan): string {
  const w = (name: string) => `${plan.world.ranges[name]!.offset / 4}u`;
  const s = (name: string) => `${plan.scratch.ranges[name]!.offset / 4}u`;
  const p = plan.profile;
  return /* wgsl */ `
${SCGI_SPATIAL_WGSL}
@group(0) @binding(0) var<storage, read_write> world: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> scratch: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> indirect: array<atomic<u32>>;
const EMPTY: u32 = 0xffffffffu;
const K: u32 = ${p.patches}u;
const R: i32 = ${p.resolution};
const C: u32 = ${p.cascades}u;
const LAYERS: u32 = ${plan.mapLayers}u;
const CELLS: u32 = ${plan.cells}u;
const Q: u32 = ${p.requests}u;
const B: u32 = ${p.bounceRequests}u;
const T: u32 = ${p.requests + p.bounceRequests}u;
const MAP: u32 = ${w("map")};
const PATCH: u32 = ${w("patches")};
const CACHE: u32 = ${w("cacheState")};
const FREE: u32 = ${w("freeSlots")};
const CLAIM: u32 = ${w("claims")};
const TOUCHED: u32 = ${w("touchedCells")};
const SETTINGS: u32 = ${s("cacheSettings")};
const CONTROL: u32 = ${s("cacheControl")};
const REQUEST_CELL: u32 = ${s("cacheRequestCells")};
const REQUEST: u32 = ${s("requests")};
const BOUNCE: u32 = ${s("bounceRequests")};
const ACTIVE: u32 = ${s("cacheActive")};
const PRIORITIES: u32 = ${s("cachePriorityLists")};
const UPDATES: u32 = ${s("updateList")};
const DIRTY: u32 = ${s("cacheDirtyRegions")};
const SLOT_FLAGS: u32 = ${s("cacheSlotsFlags0")};
const SLOT_PREFIX: u32 = ${s("cacheSlotsPrefix0")};
const WIN_FLAGS: u32 = ${s("cacheWinnerFlags0")};
const WIN_PREFIX: u32 = ${s("cacheWinnerPrefix0")};
const ARGS: u32 = ${plan.batch.ranges.cacheIndirect!.offset / 4}u;
fn setting(i: u32) -> u32 {
  return atomicLoad(&scratch[SETTINGS + i]);
}
fn sf(i: u32) -> f32 {
  return bitcast<f32>(setting(i));
}
fn counter(i: u32) -> u32 {
  return atomicLoad(&scratch[CONTROL + i]);
}
fn put(i: u32, value: u32) {
  atomicStore(&scratch[CONTROL + i], value);
}
fn patch_address(slot: u32) -> u32 {
  return PATCH + slot * ${SCGI_ABI.patch.stride / 4}u;
}
fn cache_state(slot: u32) -> u32 {
  return CACHE + slot * 4u;
}
fn wf(at: u32) -> f32 {
  return bitcast<f32>(atomicLoad(&world[at]));
}
fn position(at: u32) -> vec3f {
  return vec3f(wf(at), wf(at + 1u), wf(at + 2u));
}
fn origin(c: u32) -> vec3i {
  let at = 16u + c * 4u;
  return bitcast<vec3i>(vec3u(setting(at), setting(at + 1u), setting(at + 2u)));
}
fn scale(c: u32) -> f32 {
  return sf(4u) * f32(1u << c);
}
fn stored_cell(pos: vec3f, c: u32, direction: u32, layer: u32) -> u32 {
  if (c >= C || direction >= 16u || !scgi_inside_cascade(pos, vec3f(sf(32u), sf(33u), sf(34u)), scale(c), u32(R))) {
    return EMPTY;
  }
  let coordinate = floor(pos / scale(c));
  let relative = coordinate - vec3f(origin(c));
  if (any(relative < vec3f(0.0)) || any(relative >= vec3f(f32(R)))) {
    return EMPTY;
  }
  let xyz = ((vec3i(coordinate) % vec3i(R)) + vec3i(R)) % vec3i(R);
  return ((c * u32(R * R * R) + u32((xyz.x * R + xyz.y) * R + xyz.z)) * 16u + direction) * LAYERS + layer;
}
fn cell_for(id: u32, pos: vec3f, normal: vec3f) -> vec3u {
  let bin = vec2u(scgi_bin_coordinate(normal));
  let direction = bin.y * 4u + bin.x;
  for (var c = 0u; c < C; c++) {
    let base = stored_cell(pos, c, direction, 0u);
    if (base != EMPTY) {
      var empty = EMPTY;
      var replacement = base;
      var oldest = 0xffffffffu;
      var dirty_owner = EMPTY;
      for (var layer = 0u; layer < LAYERS; layer++) {
        let cell = base + layer;
        let slot = atomicLoad(&world[MAP + cell * 2u]);
        if (slot == EMPTY) {
          empty = min(empty, cell);
          continue;
        }
        if (slot >= K) { return vec3u(cell, c, direction); }
        let at = patch_address(slot);
        if (same_surface(id, at, c)) { return vec3u(cell, c, direction); }
        var same_owner = true;
        for (var lane = 0u; lane < 10u; lane++) {
          if (lane != 8u) {
            same_owner = same_owner && req_word(id, 8u + lane) == atomicLoad(&world[at + 8u + lane]);
          }
        }
        if (same_owner && !identity_compatible(id, at)) { dirty_owner = cell; }
        let access = atomicLoad(&world[at + 28u]);
        if (access < oldest) { oldest = access; replacement = cell; }
      }
      // Exact owner revisions replace their dirty state instead of leaving
      // stale versions alive in a different layer. Unrelated surfaces coexist.
      if (dirty_owner != EMPTY) { return vec3u(dirty_owner, c, direction); }
      return vec3u(select(replacement, empty, empty != EMPTY), c, direction);
    }
  }
  return vec3u(EMPTY);
}
fn req_word(id: u32, lane: u32) -> u32 {
  if (counter(13u) == 0u) {
    return atomicLoad(&scratch[REQUEST + id * 28u + lane]);
  }
  return atomicLoad(&scratch[BOUNCE + id * 28u + lane]);
}
fn req_pos(id: u32) -> vec3f {
  return bitcast<vec3f>(vec3u(req_word(id, 0u), req_word(id, 1u), req_word(id, 2u)));
}
fn req_normal(id: u32) -> vec3f {
  return bitcast<vec3f>(vec3u(req_word(id, 4u), req_word(id, 5u), req_word(id, 6u)));
}
fn req_key(id: u32) -> u32 {
  return (id + T - setting(0u) % T) % T;
}
fn identity_compatible(id: u32, at: u32) -> bool {
  for (var lane = 0u; lane < 12u; lane++) {
    if (scgi_support_identity_lane(lane) && req_word(id, 8u + lane) != atomicLoad(&world[at + 8u + lane])) {
      return false;
    }
  }
  return true;
}
fn same_surface(id: u32, at: u32, c: u32) -> bool {
  if (!identity_compatible(id, at)) {
    return false;
  }
  let n = req_normal(id);
  let old = position(at + 4u);
  let delta = req_pos(id) - position(at);
  return dot(n, old) >= sf(5u) && abs(dot(delta, old)) <= scale(c) * sf(6u) &&
  abs(dot(delta, n)) <= scale(c) * sf(6u);
}
fn compatible(id: u32, at: u32, c: u32) -> bool {
  let delta = req_pos(id) - position(at);
  return same_surface(id, at, c) && dot(delta, delta) <= scale(c) * scale(c);
}
fn remove(slot: u32, cell: u32) {
  if (atomicLoad(&world[MAP + cell * 2u]) == slot) {
    atomicStore(&world[MAP + cell * 2u], EMPTY);
    atomicStore(&world[MAP + cell * 2u + 1u], 0u);
  }
  atomicStore(&world[cache_state(slot) + 3u], 0u);
}
fn reset_numeric(at: u32) {
  let version = atomicLoad(&world[at + 31u]);
  if (version >= 0xfffffffeu) {
    atomicAdd(&scratch[CONTROL + 9u], 1u);
    return;
  }
  // Transport changes restart statistics, not the attempted-sample sequence.
  // Only a new slot lifetime resets serial low/high during allocation.
  atomicStore(&world[at + 24u], 0u);
  for (var lane = 32u; lane < 68u; lane++) {
    atomicStore(&world[at + lane], 0u);
  }
  atomicStore(&world[at + 69u], 0u);
  atomicStore(&world[at + 31u], version + 1u);
  let slot = (at - PATCH) / 76u;
  for (var bin = 0u; bin < 16u; bin++) {
    let visibility = ${plan.world.ranges.visibility!.offset / 4}u + (slot * 16u + bin) * 2u;
    atomicStore(&world[visibility], bitcast<u32>(1.0));
    atomicStore(&world[visibility + 1u], bitcast<u32>(1.0));
  }
  atomicStore(&world[${plan.world.ranges.visibilityVersion!.offset / 4}u + slot * 2u], 0u);
}
fn refresh(id: u32, slot: u32, reset: bool) {
  let at = patch_address(slot);
  if (reset) {
    reset_numeric(at);
    atomicStore(&world[cache_state(slot) + 1u], 1u);
    atomicStore(&world[at + 30u], setting(0u));
    atomicStore(&scratch[${s("seedSources")} + slot], req_word(id, 22u) + 1u);
    if (counter(13u) == 0u) {
      let ticket = atomicAdd(&scratch[CONTROL + 35u], 1u);
      if (ticket < K) { atomicStore(&scratch[${s("seedList")} + ticket], slot); }
      else { atomicAdd(&scratch[CONTROL + 9u], 1u); }
    }
  }
  else {
    atomicAdd(&scratch[CONTROL + ${SCGI_CACHE_COUNTER.refreshed}u], 1u);
  }
  if (reset) {
    // Numeric history belongs to this exact spatial representative, not the
    // latest compatible screen winner somewhere else in the same coarse cell.
    for (var lane = 0u; lane < 7u; lane++) {
      atomicStore(&world[at + lane], req_word(id, lane));
    }
    for (var lane = 0u; lane < 12u; lane++) {
      atomicStore(&world[at + 8u + lane], req_word(id, 8u + lane));
    }
    for (var lane = 0u; lane < 4u; lane++) {
      atomicStore(&world[at + 72u + lane], req_word(id, 24u + lane));
    }
    atomicStore(&world[at + 27u], req_word(id, 7u));
    atomicStore(&world[at + 7u], req_word(id, 3u));
  }
  atomicStore(&world[at + 28u], setting(0u));
  atomicStore(&world[at + 68u], 0u);
  atomicStore(&world[cache_state(slot)], setting(0u));
}
@compute @workgroup_size(${W})
fn clear_claims(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < atomicLoad(&world[23u])) {
    let cell = atomicLoad(&world[TOUCHED + id.x]);
    if (cell < CELLS) {
      atomicStore(&world[CLAIM + cell], EMPTY);
    }
  }
}
@compute @workgroup_size(1)
fn begin() {
  put(0u, min(counter(0u), Q));
  put(1u, counter(0u));
  put(13u, 0u);
  put(40u, K);
  put(9u, atomicLoad(&world[15u]));
  put(34u, atomicLoad(&world[23u]));
  atomicStore(&world[20u], 0u);
  atomicStore(&world[21u], 0u);
  atomicStore(&world[23u], 0u);
}
@compute @workgroup_size(${W})
fn maintain(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= K || atomicLoad(&world[cache_state(slot) + 3u]) == 0u) {
    return;
  }
  let at = patch_address(slot);
  let cell = atomicLoad(&world[at + 20u]);
  let c = atomicLoad(&world[at + 21u]);
  let direction = atomicLoad(&world[at + 22u]);
  if (cell >= CELLS || c >= C) {
    atomicAdd(&scratch[CONTROL + 9u], 1u);
    return;
  }
  let expired = atomicLoad(&world[at + 31u]) == EMPTY || atomicLoad(&world[43u + c * 4u]) != setting(1u) || wf(27u + c * 4u) != scale(c) || stored_cell(position(at), c, direction, cell % LAYERS) != cell;
  let claim = atomicLoad(&world[CLAIM + cell]);
  if (!expired && claim != EMPTY) {
    let request = (claim + setting(0u) % T) % T;
    if (request < counter(1u) && compatible(request, at, c)) {
      atomicStore(&world[at + 28u], setting(0u));
    }
  }
  let access = max(atomicLoad(&world[at + 28u]), atomicLoad(&world[cache_state(slot)]));
  let stale = setting(0u) > access && setting(0u) - access > setting(3u);
  if (expired || (stale && (setting(2u) == 0u || atomicLoad(&world[at + 68u]) != 0u))) {
    remove(slot, cell);
    return;
  }
  if (stale) {
    atomicStore(&world[at + 68u], 1u);
    atomicStore(&world[cache_state(slot)], setting(0u));
  }
  var dirty = setting(10u) != 0u;
  let pos = position(at);
  for (var region = 0u; region < min(setting(9u), 32u); region++) {
    let base = DIRTY + region * 8u;
    let lo = bitcast<vec3f>(vec3u(atomicLoad(&scratch[base]), atomicLoad(&scratch[base + 1u]), atomicLoad(&scratch[base + 2u])));
    let hi = bitcast<vec3f>(vec3u(atomicLoad(&scratch[base + 4u]), atomicLoad(&scratch[base + 5u]), atomicLoad(&scratch[base + 6u])));
    dirty = dirty || (all(pos >= lo) && all(pos <= hi));
  }
  if (dirty) {
    // Bounds change invalidates transport, not otherwise compatible geometry.
    // Affine/owner validation separately retires stale representatives.
    reset_numeric(at);
    atomicStore(&world[cache_state(slot) + 1u], 1u);
  }
}
@compute @workgroup_size(${W})
fn claim_requests(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= counter(1u)) {
    return;
  }
  if (req_word(id.x, 23u) == 0u) {
    atomicStore(&scratch[REQUEST_CELL + id.x], EMPTY);
    return;
  }
  let normal = req_normal(id.x);
  let pos = req_pos(id.x);
  var address = vec3u(EMPTY);
  if (all(abs(pos) <= vec3f(3.402823466e38)) && dot(normal, normal) > 0.99 && dot(normal, normal) < 1.01) {
    address = cell_for(id.x, pos, normal);
  }
  atomicStore(&scratch[REQUEST_CELL + id.x], address.x);
  if (address.x == EMPTY) {
    atomicAdd(&scratch[CONTROL + 10u], 1u);
    return;
  }
  let old = atomicMin(&world[CLAIM + address.x], req_key(id.x));
  if (old == EMPTY) {
    let ticket = atomicAdd(&world[23u], 1u);
    if (ticket < ${plan.world.ranges.touchedCells!.count}u) {
      atomicStore(&world[TOUCHED + ticket], address.x);
    }
    else {
      atomicAdd(&scratch[CONTROL + 9u], 1u);
    }
  }
}
@compute @workgroup_size(${W})
fn resolve_requests(@builtin(global_invocation_id) tid: vec3u) {
  let index = tid.x;
  if (index >= T) {
    return;
  }
  atomicStore(&scratch[WIN_FLAGS + index], 0u);
  let id = (index + setting(0u) % T) % T;
  if (id >= counter(1u)) {
    return;
  }
  let cell = atomicLoad(&scratch[REQUEST_CELL + id]);
  if (cell == EMPTY || atomicLoad(&world[CLAIM + cell]) != req_key(id)) {
    return;
  }
  let slot = atomicLoad(&world[MAP + cell * 2u]);
  if (slot == EMPTY) {
    atomicStore(&scratch[WIN_FLAGS + index], 1u);
    return;
  }
  if (slot >= K) {
    atomicAdd(&scratch[CONTROL + 9u], 1u);
    return;
  }
  let at = patch_address(slot);
  let c = atomicLoad(&world[at + 21u]);
  if (counter(13u) != 0u) {
    if (compatible(id, at, c)) {
      atomicStore(&world[at + 28u], setting(0u));
      atomicAdd(&scratch[CONTROL + ${SCGI_CACHE_COUNTER.rank1Touch}u], 1u);
    }
    else {
      atomicAdd(&scratch[CONTROL + 6u], 1u);
    }
    return;
  }
  // Ownership is not the reconstruction footprint. A distant same-cell
  // receiver must not evict a healthy same-surface numerical representative.
  // Consumers still enforce the original finite support radius.
  let support = same_surface(id, at, c);
  let size = scale(c);
  let movement = req_pos(id) - position(at);
  let moved = dot(movement, movement) > size * size * 1e-10;
  let failed = atomicLoad(&world[at + 39u]) == 0u && atomicLoad(&world[at + 70u]) != 0u &&
    setting(0u) - min(setting(0u), atomicLoad(&world[at + 30u])) >= 8u;
  // A healthy representative is already valid world support. Moving it for
  // a better cell-center score destroys converged transport under camera motion.
  let relocate = support && moved && failed;
  if (relocate) {
    atomicAdd(&scratch[CONTROL + ${SCGI_CACHE_COUNTER.relocatedRepresentatives}u], 1u);
  }
  // A different material revision of this representative must replace it.
  // Unrelated spatial domains cannot borrow its numeric state; the rotating
  // visible winner can take ownership, while other receivers remain invalid.
  if (!support) {
    atomicAdd(&scratch[CONTROL + 6u], 1u);
  }
  if (!support) {
    atomicAdd(&scratch[CONTROL + ${SCGI_CACHE_COUNTER.replaced}u], 1u);
  }
  refresh(id, slot, !support || relocate);
}
@compute @workgroup_size(${W})
fn classify_slots(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= K) {
    return;
  }
  let at = patch_address(slot);
  var category = EMPTY;
  if (atomicLoad(&world[cache_state(slot) + 3u]) != 0u) {
    atomicMax(&scratch[CONTROL + ${SCGI_CACHE_COUNTER.oldestUpdateAge}u], setting(0u) - min(setting(0u), atomicLoad(&world[at + 29u])));
    category = 2u;
    if (atomicLoad(&world[at + 68u]) == 1u) {
      category = 3u;
    }
    else if (atomicLoad(&world[at + 30u]) == setting(0u)) {
      category = 0u;
    }
    else if (atomicLoad(&world[cache_state(slot) + 1u]) != 0u || setting(0u) - min(setting(0u), atomicLoad(&world[at + 29u])) >= setting(12u) || max(wf(at + 36u), max(wf(at + 37u), wf(at + 38u))) > sf(13u)) {
      category = 1u;
    }
  }
  for (var c = 0u; c < 4u; c++) {
    atomicStore(&scratch[SLOT_FLAGS + slot * 4u + c], u32(c == category));
  }
}
@compute @workgroup_size(${W})
fn scatter_slots(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= K) {
    return;
  }
  var livePrefix = 0u;
  var live = false;
  for (var c = 0u; c < 4u; c++) {
    let prefix = atomicLoad(&scratch[SLOT_PREFIX + slot * 4u + c]);
    livePrefix += prefix;
    if (atomicLoad(&scratch[SLOT_FLAGS + slot * 4u + c]) != 0u) {
      live = true;
      atomicStore(&scratch[PRIORITIES + c * K + prefix], slot);
    }
  }
  if (live) {
    atomicStore(&scratch[ACTIVE + livePrefix], slot);
  }
  else {
    atomicStore(&world[FREE + slot - livePrefix], slot);
  }
}
@compute @workgroup_size(${W})
fn allocate(@builtin(global_invocation_id) tid: vec3u) {
  let index = tid.x;
  if (index >= T || atomicLoad(&scratch[WIN_FLAGS + index]) == 0u) {
    return;
  }
  let prefix = atomicLoad(&scratch[WIN_PREFIX + index]);
  let used = select(0u, counter(11u), counter(13u) != 0u);
  let ticket = used + prefix;
  if (ticket >= counter(3u)) {
    atomicAdd(&scratch[CONTROL + 5u], 1u);
    return;
  }
  let slot = atomicLoad(&world[FREE + ticket]);
  let at = patch_address(slot);
  let generation = atomicLoad(&world[at + 23u]);
  if (generation >= 0xfffffffeu) {
    atomicAdd(&scratch[CONTROL + 9u], 1u);
    return;
  }
  let id = (index + setting(0u) % T) % T;
  for (var lane = 0u; lane < 76u; lane++) {
    atomicStore(&world[at + lane], 0u);
  }
  atomicStore(&world[at + 23u], generation + 1u);
  // Consume the immutable claim address. Re-running the layer search while
  // sibling allocations publish map entries would introduce a writer race.
  let claimed = atomicLoad(&scratch[REQUEST_CELL + id]);
  let address = vec3u(claimed, claimed / (u32(R * R * R) * 16u * LAYERS), (claimed / LAYERS) % 16u);
  atomicStore(&world[at + 20u], address.x);
  atomicStore(&world[at + 21u], address.y);
  atomicStore(&world[at + 22u], address.z);
  refresh(id, slot, true);
  let rank = counter(13u);
  atomicStore(&world[at + 68u], rank);
  if (rank != 0u) {
    atomicStore(&scratch[${s("seedSources")} + slot], 0u);
  }
  atomicStore(&world[cache_state(slot) + 3u], 1u);
  atomicStore(&world[MAP + address.x * 2u], slot);
  atomicStore(&world[MAP + address.x * 2u + 1u], generation + 1u);
  // Append to the already classified lists. The free prefix is shared by both
  // rank stages; post-estimator allocation never reuses a selected slot.
  let liveIndex = counter(2u) + prefix;
  atomicStore(&scratch[ACTIVE + liveIndex], slot);
  let category = select(0u, 3u, rank != 0u);
  atomicStore(&scratch[PRIORITIES + category * K + counter(16u + category) + prefix], slot);
  atomicAdd(&scratch[CONTROL + select(11u, 32u, rank != 0u)], 1u);
}
@compute @workgroup_size(1)
fn quotas() {
  let added = counter(11u);
  put(16u, counter(16u) + added);
  put(2u, counter(2u) + added);
  var remaining = select(${p.updates}u, 0u, counter(9u) != 0u);
  var grants = array<u32, 4>(0u, 0u, 0u, 0u);
  for (var round = 0u; round < 2u; round++) {
    for (var i = 0u; i < 4u; i++) {
      let c = (setting(0u) + i) % 4u;
      let available = counter(16u + c) - grants[c];
      var grant = min(remaining, available);
      if (round == 0u) {
        grant = min(grant, max(1u, ${p.updates}u / 4u));
      }
      grants[c] += grant;
      remaining -= grant;
    }
  }
  var offset = 0u;
  for (var c = 0u; c < 4u; c++) {
    put(20u + c, grants[c]);
    put(24u + c, offset);
    offset += grants[c];
  }
  put(28u, offset);
  atomicStore(&indirect[ARGS + 8u], (offset + ${W - 1}u) / ${W}u);
  atomicStore(&indirect[ARGS + 9u], 1u);
  atomicStore(&indirect[ARGS + 10u], 1u);
  atomicStore(&indirect[ARGS + 12u], (counter(35u) + 63u) / 64u);
  atomicStore(&indirect[ARGS + 13u], 1u);
  atomicStore(&indirect[ARGS + 14u], 1u);
}
@compute @workgroup_size(${W})
fn select_updates(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= counter(28u)) {
    return;
  }
  for (var c = 0u; c < 4u; c++) {
    let start = counter(24u + c);
    let count = counter(20u + c);
    if (id.x >= start && id.x - start < count) {
      let total = counter(16u + c);
      let cursor = atomicLoad(&world[60u + c]) % max(1u, total);
      let slot = atomicLoad(&scratch[PRIORITIES + c * K + (cursor + id.x - start) % total]);
      atomicStore(&scratch[UPDATES + id.x], slot);
      atomicStore(&world[cache_state(slot) + 2u], setting(0u));
    }
  }
}
@compute @workgroup_size(1)
fn finish() {
  for (var c = 0u; c < C; c++) {
    for (var axis = 0u; axis < 3u; axis++) {
      atomicStore(&world[40u + c * 4u + axis], setting(16u + c * 4u + axis));
    }
    atomicStore(&world[43u + c * 4u], setting(1u));
    let o = vec3f(origin(c)) * scale(c);
    for (var axis = 0u; axis < 3u; axis++) {
      atomicStore(&world[24u + c * 4u + axis], bitcast<u32>(o[axis]));
    }
    atomicStore(&world[27u + c * 4u], bitcast<u32>(scale(c)));
  }
  for (var axis = 0u; axis < 3u; axis++) {
    atomicStore(&world[8u + axis], setting(32u + axis));
  }
  atomicStore(&world[16u], 0u);
  atomicStore(&world[17u], counter(2u) % K);
  atomicStore(&world[18u], counter(2u));
  atomicStore(&world[19u], setting(0u));
  atomicStore(&world[15u], counter(9u));
  for (var c = 0u; c < 4u; c++) {
    let total = max(1u, counter(16u + c));
    atomicStore(&world[60u + c], (atomicLoad(&world[60u + c]) % total + counter(20u + c)) % total);
  }
}
@compute @workgroup_size(1)
fn begin_bounce() {
  atomicAdd(&scratch[CONTROL + ${SCGI_CACHE_COUNTER.touchedClearCells}u], atomicLoad(&world[23u]));
  put(13u, 1u);
  put(1u, select(0u, min(atomicLoad(&world[20u]), B), setting(2u) != 0u));
  atomicStore(&world[23u], 0u);
}
@compute @workgroup_size(1)
fn finish_bounce() {
  put(2u, counter(2u) + counter(32u));
  atomicStore(&world[18u], counter(2u));
  atomicStore(&world[15u], atomicLoad(&world[15u]) | counter(9u));
}
`;
}

/** Portable hierarchical vector prefix. A single four-lane classification
 * yields category, live and free prefixes without repeated capacity scans. */
export function scgiCacheScanWgsl(
  input: number,
  output: number,
  count: number,
  sums: number | null,
  parent: number | null,
  totalControl: number | null,
  lanes = 1
): string {
  const type = lanes === 4 ? "vec4u" : "u32";
  const load = (base: number, index: string) =>
    lanes === 4
      ? `vec4u(scratch[${base}u + (${index}) * 4u], scratch[${base + 1}u + (${index}) * 4u], scratch[${base + 2}u + (${index}) * 4u], scratch[${base + 3}u + (${index}) * 4u])`
      : `scratch[${base}u + ${index}]`;
  const store = (base: number, index: string, value: string) =>
    lanes === 4
      ? `for (var component = 0u; component < 4u; component++) { scratch[${base}u + (${index}) * 4u + component] = ${value}[component]; }`
      : `scratch[${base}u + ${index}] = ${value};`;
  const totals =
    totalControl === null
      ? ""
      : lanes === 4
        ? `for (var c = 0u; c < 4u; c++) { scratch[${totalControl}u + c] = values[lane][c]; }
       let live = values[lane].x + values[lane].y + values[lane].z + values[lane].w;
       scratch[${totalControl - 14}u] = live;
       scratch[${totalControl - 13}u] = scratch[${totalControl + 24}u] - live;`
        : `scratch[${totalControl}u] = values[lane];`;
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> scratch: array<u32>;
var<workgroup> values: array<${type}, ${W}>;
@compute @workgroup_size(${W})
fn scan(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  var value = ${type}(0u);
  if (id.x < ${count}u) { value = ${load(input, "id.x")}; }
  values[lane] = value;
  workgroupBarrier();
  for (var distance = 1u; distance < ${W}u; distance *= 2u) {
    var left = ${type}(0u);
    if (lane >= distance) {
      left = values[lane - distance];
    }
    workgroupBarrier();
    values[lane] += left;
    workgroupBarrier();
  }
  if (id.x < ${count}u) {
    let prefix = values[lane] - value;
    ${store(output, "id.x", "prefix")}
  }
  ${sums === null ? "" : `if (lane == ${W - 1}u) { let sum = values[lane]; ${store(sums, "group.x", "sum")} }`}
  ${totalControl === null ? "" : `if (id.x == ${count - 1}u) { ${totals} }`}
}
@compute @workgroup_size(${W})
fn add(@builtin(global_invocation_id) id: vec3u) {
  ${parent === null ? "" : `if (id.x < ${count}u) { let result = ${load(output, "id.x")} + ${load(parent, `id.x / ${W}u`)}; ${store(output, "id.x", "result")} }`}
}
`;
}

/** Receivers already have a proven unique cyclic index. Sparse invalid entries
 * remain zero; no global ticket reservation or retry loop is required. */
export function scgiCacheRequestWgsl(plan: ScgiAllocationPlan, receiverOnly = false): string {
  const requests = plan.scratch.ranges.requests!.offset / 4;
  const bounce = plan.scratch.ranges.bounceRequests!.offset / 4;
  const control = plan.scratch.ranges.cacheControl!.offset / 4;
  return /* wgsl */ `
fn scgi_store_receiver_request(record: array<u32, 28>, ticket: u32) {
  if (ticket >= ${plan.profile.requests}u) { return; }
  for (var lane = 0u; lane < 28u; lane++) {
    atomicStore(&scratch[${requests}u + ticket * 28u + lane], record[lane]);
  }
  atomicStore(&scratch[${requests}u + ticket * 28u + 23u], 1u);
}
${
  receiverOnly
    ? ""
    : /* wgsl */ `
fn scgi_append_bounce_request(record: array<u32, 28>, sourcePatch: u32) -> bool {
  if (sourcePatch >= ${plan.profile.patches}u) { return false; }
  let source = ${plan.world.ranges.patches!.offset / 4}u + sourcePatch * 76u;
  let state = ${plan.world.ranges.cacheState!.offset / 4}u + sourcePatch * 4u;
  if (atomicLoad(&world[state + 3u]) == 0u || atomicLoad(&world[source + 68u]) != 0u ||
      atomicLoad(&world[state + 2u]) != atomicLoad(&world[19u])) { return false; }
  // Attempts are bounded by the admitted estimator work (u32 checked on CPU).
  // Overflow does not revoke any already stored request or radiance.
  let ticket = atomicAdd(&world[20u], 1u);
  if (ticket >= ${plan.profile.bounceRequests}u) {
    atomicAdd(&world[21u], 1u);
    return false;
  }
  for (var lane = 0u; lane < 28u; lane++) {
    atomicStore(&scratch[${bounce}u + ticket * 28u + lane], record[lane]);
  }
  atomicStore(&scratch[${bounce}u + ticket * 28u + 23u], 1u);
  return true;
}
fn scgi_resolve_request_patch(requestIndex: u32) -> vec2u {
  if (atomicLoad(&world[15u]) != 0u || requestIndex >= atomicLoad(&scratch[${control + 1}u])) { return vec2u(0xffffffffu); }
  let cell = atomicLoad(&scratch[${plan.scratch.ranges.cacheRequestCells!.offset / 4}u + requestIndex]);
  if (cell >= ${plan.cells}u) { return vec2u(0xffffffffu); }
  let at = ${plan.world.ranges.map!.offset / 4}u + cell * 2u;
  return vec2u(atomicLoad(&world[at]), atomicLoad(&world[at + 1u]));
}`
}
`;
}
