import { GI_V3_WORLD_ABI as ABI } from "../render/gi/v3/GiV3Abi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_DOMAIN_WGSL } from "../gpu/GeometryQueryDomain.js";

/** Local: GPU certificate + cluster assignment. Reuses GeometryQueryDomain's
 * conservative inverse/bounds math and VSM's barrier-separated scan pattern.
 * No current-frame readback, global spin barrier or subgroup assumption. */
export const GI_WORLD_COVERAGE_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_DOMAIN_WGSL}
struct Params {
  counts: vec4u, // bricks, instances, clusters, asset coverage rows
  capacity: vec4u, // source refs, physical slots, scan blocks, previous instances
  revision: vec4u, // transaction generation, source version, material version, previous bricks
}
struct Brick {
  key: vec4i,
  low: vec4f,
  high: vec4f,
  previous: vec4u, // previous directory index, reserved
}
struct Row {
  flags: u32,
  count: u32,
  offset: u32,
  state: u32,
  slot: u32,
  generation: u32,
  dirty: u32,
  reserved: u32,
}
struct CatalogRow {
  identity: vec4u,
  source: vec4u,
  low: vec4f,
  high: vec4f,
}
// Packed directory: 16-word header, clusters (64B), coverage (48B).
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> materials: array<vec4u>;
@group(0) @binding(3) var<storage, read> bricks: array<Brick>;
@group(0) @binding(4) var<storage, read> catalog: array<u32>;
@group(0) @binding(5) var<storage, read_write> rows: array<Row>;
@group(0) @binding(6) var<storage, read_write> control: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> references: array<vec4u>;
@group(0) @binding(8) var<storage, read> previous_instances: array<EEngineInstanceRecord>;

fn old_rows_base() -> u32 { return 16u + params.capacity.z * 2u; }
fn used_base() -> u32 { return old_rows_base() + params.revision.w * 8u; }
fn free_base() -> u32 { return used_base() + params.capacity.y; }
fn current_identity_base() -> u32 { return free_base() + params.capacity.y; }
fn build_queue_base() -> u32 { return previous_identity_base() + params.capacity.w * 4u; }
fn previous_identity_base() -> u32 { return current_identity_base() + params.counts.y * 4u; }
fn identity_changed(slot: u32) -> bool {
  if (slot >= params.counts.y || slot >= params.capacity.w) { return true; }
  for (var lane = 0u; lane < 4u; lane++) {
    if (atomicLoad(&control[current_identity_base() + slot * 4u + lane]) !=
        atomicLoad(&control[previous_identity_base() + slot * 4u + lane])) { return true; }
  }
  return false;
}
fn first_cluster(instance: EEngineInstanceRecord) -> u32 {
  var begin = 0u;
  var end = params.counts.z;
  let wanted = vec3u(instance.product_table_slot, eengine_instance_geometry_generation(instance), instance.geometry_record_index);
  loop {
    if (begin >= end) { break; }
    let middle = begin + (end - begin) / 2u;
    let at = 16u + middle * 16u;
    let key = vec3u(catalog[at], catalog[at + 1u], catalog[at + 2u]);
    let before = key.x < wanted.x || (key.x == wanted.x &&
      (key.y < wanted.y || (key.y == wanted.y && key.z < wanted.z)));
    if (before) { begin = middle + 1u; } else { end = middle; }
  }
  return begin;
}
fn cluster_record(index: u32) -> CatalogRow {
  let at = 16u + index * 16u;
  return CatalogRow(vec4u(catalog[at], catalog[at + 1u], catalog[at + 2u], catalog[at + 3u]),
    vec4u(catalog[at + 4u], catalog[at + 5u], catalog[at + 6u], catalog[at + 7u]),
    bitcast<vec4f>(vec4u(catalog[at + 8u], catalog[at + 9u], catalog[at + 10u], catalog[at + 11u])),
    bitcast<vec4f>(vec4u(catalog[at + 12u], catalog[at + 13u], catalog[at + 14u], catalog[at + 15u])));
}
fn product_flags(instance: EEngineInstanceRecord, brick: Brick) -> u32 {
  var flags = 0u;
  var found = false;
  let generation = eengine_instance_geometry_generation(instance);
  let required = query_instance_local_domain(instance, brick.low, brick.high);
  var begin = 0u;
  var end = params.counts.w;
  let base = 16u + params.counts.z * 16u;
  loop {
    if (begin >= end) { break; }
    let middle = begin + (end - begin) / 2u;
    let at = base + middle * 12u;
    let key = vec3u(catalog[at], catalog[at + 1u], catalog[at + 2u]);
    let before = key.x < instance.product_table_slot ||
      (key.x == instance.product_table_slot && (key.y < generation ||
      (key.y == generation && key.z < instance.geometry_record_index)));
    if (before) { begin = middle + 1u; } else { end = middle; }
  }
  if (begin < params.counts.w) {
    let at = base + begin * 12u;
    if (catalog[at] == instance.product_table_slot && catalog[at + 1u] == generation &&
        catalog[at + 2u] == instance.geometry_record_index) {
      found = true;
      let kind = catalog[at + 3u];
      let low = bitcast<vec3f>(vec3u(catalog[at + 4u], catalog[at + 5u], catalog[at + 6u]));
      let high = bitcast<vec3f>(vec3u(catalog[at + 8u], catalog[at + 9u], catalog[at + 10u]));
      if (kind == 0u || (kind == 1u &&
          (required.full || any(required.low < low) || any(required.high > high)))) { flags |= 16u; }
    }
  }
  let missing_base = base + params.counts.w * 12u;
  for (var region = 0u; region < catalog[2]; region++) {
    let at = missing_base + region * 12u;
    if (catalog[at] != instance.product_table_slot || catalog[at + 1u] != generation ||
        catalog[at + 2u] != instance.geometry_record_index) { continue; }
    let low = bitcast<vec3f>(vec3u(catalog[at + 4u], catalog[at + 5u], catalog[at + 6u]));
    let high = bitcast<vec3f>(vec3u(catalog[at + 8u], catalog[at + 9u], catalog[at + 10u]));
    if (required.full || (all(high >= required.low) && all(low <= required.high))) { flags |= 16u; }
  }
  if (!found || !eengine_instance_virtual_geometry(instance) ||
      (instance.flags & ${GPU_INSTANCE_FLAGS.GeometryPending}u) != 0u) { flags |= 1u; }
  if (instance.dynamic_revision != 0u) { flags |= 2u; }
  let affine = eengine_instance_current_object_to_world(instance);
  let determinant = dot(affine[0].xyz, cross(affine[1].xyz, affine[2].xyz));
  if (!query_finite3(vec3f(determinant)) || !(abs(determinant) > 1e-20)) { flags |= 64u; }
  if (instance.material_handle >= arrayLength(&materials)) { flags |= 4u; }
  else if (materials[instance.material_handle].w == 0u) { flags |= 4u; }
  if ((instance.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) { flags |= 8u; }
  return flags;
}
fn instance_relevant(instance: EEngineInstanceRecord, brick: Brick) -> bool {
  // GeometryPending is authored active geometry, never known empty.
  if ((instance.flags & ${GPU_INSTANCE_FLAGS.Active}u) == 0u) { return false; }
  let model = eengine_instance_current_object_to_world(instance);
  var low = vec3f(3.402823466e38);
  var high = vec3f(-3.402823466e38);
  var scale = vec3f(1.0);
  for (var corner = 0u; corner < 8u; corner++) {
    let p = vec3f(select(instance.bounds_min.x, instance.bounds_max.x, (corner & 1u) != 0u),
      select(instance.bounds_min.y, instance.bounds_max.y, (corner & 2u) != 0u),
      select(instance.bounds_min.z, instance.bounds_max.z, (corner & 4u) != 0u));
    let world = (model * vec4f(p, 1.0)).xyz;
    if (!query_finite3(world)) { return true; }
    low = min(low, world);
    high = max(high, world);
    scale = max(scale, abs(model[0].xyz) * abs(p.x) + abs(model[1].xyz) * abs(p.y) +
      abs(model[2].xyz) * abs(p.z) + abs(model[3].xyz));
  }
  let error = scale * 0.00001;
  return all(high + error >= brick.low.xyz) && all(low - error <= brick.high.xyz);
}
fn cluster_relevant(cluster: CatalogRow, instance: EEngineInstanceRecord, brick: Brick) -> bool {
  if (any(cluster.identity.xyz != vec3u(instance.product_table_slot,
      eengine_instance_geometry_generation(instance), instance.geometry_record_index))) { return false; }
  let required = query_instance_local_domain(instance, brick.low, brick.high);
  return required.full || (all(cluster.high.xyz >= required.low) && all(cluster.low.xyz <= required.high));
}
fn changed(a: EEngineInstanceRecord, b: EEngineInstanceRecord) -> bool {
  return a.material_handle != b.material_handle || a.flags != b.flags ||
    a.geometry_record_index != b.geometry_record_index || a.product_table_slot != b.product_table_slot ||
    a.dynamic_revision != b.dynamic_revision || any(a.bounds_min != b.bounds_min) ||
    any(a.bounds_max != b.bounds_max) || any(a.current_affine_0 != b.current_affine_0) ||
    any(a.current_affine_1 != b.current_affine_1) || any(a.current_affine_2 != b.current_affine_2);
}
@compute @workgroup_size(128)
fn count(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.counts.x) { return; }
  let brick = bricks[id.x];
  var flags = 0u;
  var total = 0u;
  var dirty = select(0u, 1u, brick.previous.x == 0xffffffffu);
  for (var slot = 0u; slot < max(params.counts.y, params.capacity.w); slot++) {
    var current: EEngineInstanceRecord;
    var old: EEngineInstanceRecord;
    if (slot < params.counts.y) { current = instances[slot]; }
    if (slot < params.capacity.w) { old = previous_instances[slot]; }
    let relevant = instance_relevant(current, brick);
    let was_relevant = instance_relevant(old, brick);
    if ((relevant || was_relevant) && (catalog[0] != 0u || identity_changed(slot) || changed(current, old))) { dirty = 1u; }
    if (!relevant) { continue; }
    flags |= product_flags(current, brick);
    for (var cluster = first_cluster(current); cluster < params.counts.z; cluster++) {
      let record = cluster_record(cluster);
      if (any(record.identity.xyz != vec3u(current.product_table_slot,
          eengine_instance_geometry_generation(current), current.geometry_record_index))) { break; }
      if (cluster_relevant(record, current, brick)) {
        if (total == 0xffffffffu) { flags |= 32u; }
        else { total++; }
      }
    }
  }
  var slot_index = 0xffffffffu;
  var generation = params.revision.x;
  var retained = 0u;
  if (brick.previous.x != 0xffffffffu && dirty == 0u && flags == 0u && total > 0u) {
    let old_at = old_rows_base() + brick.previous.x * 8u;
    let old_state = atomicLoad(&control[old_at + 3u]);
    let old_slot = atomicLoad(&control[old_at + 4u]);
    if (old_state == 2u && old_slot < params.capacity.y) {
      slot_index = old_slot;
      generation = atomicLoad(&control[old_at + 5u]);
      retained = 1u;
      // M2 explicitly clears a completed build. A directory refresh cannot
      // silently discard an unconsumed dirty backlog.
      dirty = atomicLoad(&control[old_at + 6u]);
      atomicStore(&control[used_base() + old_slot], 1u);
    }
  }
  // Geometry bit1 and attribute/radiance bit2 are separate invalidation causes.
  // A material-only revision preserves the geometry slot/generation.
  if (catalog[3] != 0u && total > 0u) { dirty |= 2u; }
  rows[id.x] = Row(flags, total, 0u, 0u, slot_index, generation, dirty, retained);
}
// Parallel inclusive scan of vec2(count, nonempty); saturate only to reject the
// entire candidate, never to scatter a truncated prefix.
// All scan lanes reach every barrier; producer/consumer stages are separate passes.
var<workgroup> prefix: array<vec2u, 128>;
fn checked_add(a: vec2u, b: vec2u) -> vec2u {
  let sum = a + b;
  return select(sum, vec2u(0xffffffffu), sum < a);
}
@compute @workgroup_size(128)
fn scan_blocks(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let at = group.x * 128u + lane;
  var value = vec2u(0u);
  if (at < params.counts.x) {
    value = vec2u(select(0u, rows[at].count, rows[at].flags == 0u),
      select(0u, 1u, rows[at].count > 0u && rows[at].flags == 0u && rows[at].reserved == 0u));
  }
  prefix[lane] = value;
  workgroupBarrier();
  for (var stride = 1u; stride < 128u; stride *= 2u) {
    var prior = vec2u(0u);
    if (lane >= stride) { prior = prefix[lane - stride]; }
    workgroupBarrier();
    prefix[lane] = checked_add(prefix[lane], prior);
    workgroupBarrier();
  }
  if (at < params.counts.x) {
    rows[at].offset = prefix[lane].x - value.x;
    rows[at].reserved = select(prefix[lane].y - value.y, 0xffffffffu, rows[at].reserved != 0u);
  }
  if (lane == 127u) {
    atomicStore(&control[16u + group.x * 2u], prefix[lane].x);
    atomicStore(&control[17u + group.x * 2u], prefix[lane].y);
  }
}
@compute @workgroup_size(128)
fn scan_totals(@builtin(local_invocation_index) lane: u32) {
  let span = (params.capacity.z + 127u) / 128u;
  let first = lane * span;
  var value = vec2u(0u);
  for (var block = first; block < min(first + span, params.capacity.z); block++) {
    value = checked_add(value, vec2u(atomicLoad(&control[16u + block * 2u]), atomicLoad(&control[17u + block * 2u])));
  }
  prefix[lane] = value;
  workgroupBarrier();
  for (var stride = 1u; stride < 128u; stride *= 2u) {
    var prior = vec2u(0u);
    if (lane >= stride) { prior = prefix[lane - stride]; }
    workgroupBarrier();
    prefix[lane] = checked_add(prefix[lane], prior);
    workgroupBarrier();
  }
  var base = prefix[lane] - value;
  for (var block = first; block < min(first + span, params.capacity.z); block++) {
    let prior = vec2u(atomicLoad(&control[16u + block * 2u]), atomicLoad(&control[17u + block * 2u]));
    atomicStore(&control[16u + block * 2u], base.x);
    atomicStore(&control[17u + block * 2u], base.y);
    base = checked_add(base, prior);
  }
  if (lane == 127u) {
    let total = prefix[127];
    atomicStore(&control[1], total.x);
    atomicStore(&control[2], total.y);
    let overflow = total.x > params.capacity.x || total.y > params.capacity.y || total.x == 0xffffffffu;
    atomicStore(&control[0], select(0u, 1u, overflow));
    atomicStore(&control[3], params.revision.x);
  }
}
@compute @workgroup_size(128)
fn allocate_slots(@builtin(local_invocation_index) lane: u32) {
  let span = (params.capacity.y + 127u) / 128u;
  let first = lane * span;
  var count = 0u;
  for (var slot = first; slot < min(first + span, params.capacity.y); slot++) {
    count += select(0u, 1u, atomicLoad(&control[used_base() + slot]) == 0u);
  }
  prefix[lane] = vec2u(count, 0u);
  workgroupBarrier();
  for (var stride = 1u; stride < 128u; stride *= 2u) {
    var prior = vec2u(0u);
    if (lane >= stride) { prior = prefix[lane - stride]; }
    workgroupBarrier();
    prefix[lane] = checked_add(prefix[lane], prior);
    workgroupBarrier();
  }
  var cursor = prefix[lane].x - count;
  for (var slot = first; slot < min(first + span, params.capacity.y); slot++) {
    if (atomicLoad(&control[used_base() + slot]) == 0u) {
      atomicStore(&control[free_base() + cursor], slot);
      cursor++;
    }
  }
  if (lane == 127u && atomicLoad(&control[2]) > prefix[lane].x) {
    atomicOr(&control[0], 8u);
  }
}
@compute @workgroup_size(128)
fn merge(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.counts.x) { return; }
  rows[id.x].offset += atomicLoad(&control[16u + (id.x / 128u) * 2u]);
  if (rows[id.x].reserved != 0xffffffffu) {
    let rank = rows[id.x].reserved + atomicLoad(&control[17u + (id.x / 128u) * 2u]);
    if (rank < params.capacity.y) { rows[id.x].slot = atomicLoad(&control[free_base() + rank]); }

  }
  if (atomicLoad(&control[${ABI.control.fault / 4}]) != 0u) {
    rows[id.x].state = ${ABI.state.capacityRejected}u; // capacity rejected
    rows[id.x].slot = 0xffffffffu;
  } else if (rows[id.x].flags != 0u) {
    rows[id.x].state = ${ABI.state.unknown}u; // unknown
    rows[id.x].slot = 0xffffffffu;
  } else if (rows[id.x].count == 0u) {
    rows[id.x].state = ${ABI.state.knownEmpty}u; // known empty, no physical slot
    rows[id.x].slot = 0xffffffffu;
  } else {
    rows[id.x].state = ${ABI.state.sourcesReady}u; // sources ready, not geometry valid
    if (rows[id.x].dirty != 0u) {
      // Queue only this bounded batch. Every unscheduled row retains dirty=1
      // in the complete directory; M2 consumes and advances the backlog.
      let build = atomicAdd(&control[5], 1u);
      if (build < catalog[1]) {
        let at = build_queue_base() + build * 4u;
        atomicStore(&control[at], id.x);
        atomicStore(&control[at + 1u], rows[id.x].slot);
        atomicStore(&control[at + 2u], rows[id.x].generation);
        atomicStore(&control[at + 3u], 0u);
      }
    }
  }
  // Candidate rows remain inspectable on rejection. Publication is atomic at
  // control[4]: no downstream build is allowed to consume any rejected row.
}
@compute @workgroup_size(1)
fn publish() {
  let admitted = atomicLoad(&control[${ABI.control.fault / 4}]) == 0u;
  atomicStore(&control[${ABI.control.publishedGeneration / 4}], select(0u, params.revision.x, admitted));
  let builds = select(0u, min(atomicLoad(&control[5]), catalog[1]), admitted);
  atomicStore(&control[6], builds);
  atomicStore(&control[8], (builds + 127u) / 128u);
  atomicStore(&control[9], 1u);
  atomicStore(&control[10], 1u);
}
// Refill the finite pending queue after a geometry window completes. The full
// dirty directory is authoritative; consumed entries cannot starve its tail.
@compute @workgroup_size(1)
fn reschedule() {
  var count = 0u;
  var queued = 0u;
  for (var brick = 0u; brick < params.counts.x; brick++) {
    if (rows[brick].state != 2u || rows[brick].dirty == 0u) { continue; }
    count++;
    if (queued < catalog[1]) {
      let at = build_queue_base() + queued * 4u;
      atomicStore(&control[at], brick);
      atomicStore(&control[at + 1u], rows[brick].slot);
      atomicStore(&control[at + 2u], rows[brick].generation);
      atomicStore(&control[at + 3u], rows[brick].dirty);
      queued++;
    }
  }
  atomicStore(&control[5], count);
  atomicStore(&control[6], queued);
  atomicStore(&control[8], (queued + 127u) / 128u);
  atomicStore(&control[9], 1u);
  atomicStore(&control[10], 1u);
}
// This stage is encoded only after the host compared complete immutable
// source/material/key domains. The retained geometry still certifies GPU pub.
@compute @workgroup_size(128)
fn reuse_geometry(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=params.revision.w||references[1].x!=params.revision.y) {return;}
  let brick=params.revision.z+id.x;
  if(brick<params.counts.x&&rows[brick].state==2u) {rows[brick].dirty=0u;}
}
@compute @workgroup_size(128)
fn scatter(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.counts.x || atomicLoad(&control[${ABI.control.fault / 4}]) != 0u || rows[id.x].state != 2u) { return; }
  let brick = bricks[id.x];
  var cursor = rows[id.x].offset;
  for (var slot = 0u; slot < params.counts.y; slot++) {
    let instance = instances[slot];
    if (!instance_relevant(instance, brick)) { continue; }
    for (var cluster = first_cluster(instance); cluster < params.counts.z; cluster++) {
      let record = cluster_record(cluster);
      if (any(record.identity.xyz != vec3u(instance.product_table_slot,
          eengine_instance_geometry_generation(instance), instance.geometry_record_index))) { break; }
      if (cluster_relevant(record, instance, brick)) {
        if (cursor >= params.capacity.x) { atomicOr(&control[0], 2u); return; }
        references[cursor] = vec4u(slot, cluster, params.revision.x, 0u);
        cursor++;
      }
    }
  }
  if (cursor != rows[id.x].offset + rows[id.x].count) { atomicOr(&control[0], 4u); }
}
`;
