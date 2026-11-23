import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_DOMAIN_WGSL } from "../gpu/GeometryQueryDomain.js";
import { GI_ROW_DIRTY, GI_ROW_STATE } from "../render/gi/v3/GiWorldResidencyPlan.js";

/**
 * Residency control words (atomic u32, `GiWorldResidency.control`). Words 0, 4
 * and 6 plus the build queue keep the layout the cold voxel build consumes:
 * fault, published source generation, scheduled build count.
 */
export const GI_RESIDENCY_CONTROL = Object.freeze({
  fault: 0,
  batchCount: 1,
  starved: 2,
  freeSlots: 3,
  publishedGeneration: 4,
  pendingTotal: 5,
  scheduledBuilds: 6,
  blocked: 7,
  scrolledTotal: 8,
  demotedTotal: 9,
  selectedTotal: 10,
  /** This frame's batch (diagnostics): references admitted, most references of one
   * admitted brick and that brick's level. */
  batchReferences: 11,
  batchMaxReferences: 12,
  batchMaxLevel: 13,
  /** Set by the world store while a batch is built over several frames (GI world V4):
   * no new batch is selected until it finishes. */
  buildBusy: 14,
  /** Pending rows per level (written by select), then used physical slots per level (mark_used). */
  levelPending: 16,
  levelUsed: 32,
  headerWords: 48
});

/** Per-batch regions after the header, each `batch` words: rows, counts, offsets, flags, queued. */
export const GI_RESIDENCY_BATCH_REGIONS = 5;

export function giResidencyControlLayout(batch: number, physicalSlots: number): {
  readonly buildQueueWordOffset: number;
  readonly usedWordOffset: number;
  readonly freeWordOffset: number;
  readonly words: number;
} {
  const buildQueueWordOffset = GI_RESIDENCY_CONTROL.headerWords + GI_RESIDENCY_BATCH_REGIONS * batch;
  const usedWordOffset = buildQueueWordOffset + 4 * batch;
  const freeWordOffset = usedWordOffset + physicalSlots;
  return Object.freeze({ buildQueueWordOffset, usedWordOffset, freeWordOffset, words: freeWordOffset + physicalSlots });
}

export const GI_RESIDENCY_STAGES = Object.freeze([
  "residency_scroll",
  "residency_select",
  "residency_count",
  "residency_scan",
  "residency_mark_used",
  "residency_collect_free",
  "residency_assign",
  "residency_scatter",
  "residency_publish"
] as const);

export type GiResidencyStage = (typeof GI_RESIDENCY_STAGES)[number];

const C = GI_RESIDENCY_CONTROL;

/** GI world V4 stage 1: persistent clipmap residency (replaces the M1 directory).
 * Rows are addressed by ring index and live as long as the world store. Only the
 * scroll pass touches every row; count / allocation / scatter run on one bounded
 * batch of pending rows per frame. No readback and no host decision per frame. */
export const GI_WORLD_RESIDENCY_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_DOMAIN_WGSL}
struct Params {
  counts: vec4u,   // rows (ring count), instances, clusters, asset coverage rows
  capacity: vec4u, // source references, physical slots, batch capacity, levels
  revision: vec4u, // source generation, dirty mask applied by scroll, bricks per axis, evictable levels
  reserve: vec4u,  // reserved slots of the coarsest level, of the next level, demotion quota, frame reference budget
  grid: vec4f,     // base voxel size, reserved
  origins: array<vec4i, 16>, // window origin per level, w = 1 when valid
}
struct Brick {
  key: vec4i,
  low: vec4f,
  high: vec4f,
  previous: vec4u, // reserved, initialised flag, reserved, reserved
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
// Source catalog: 16-word header (word 2: missing coverage regions), clusters (64B), coverage (48B).
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> materials: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> directory: array<Brick>;
@group(0) @binding(4) var<storage, read> catalog: array<u32>;
@group(0) @binding(5) var<storage, read_write> rows: array<Row>;
@group(0) @binding(6) var<storage, read_write> control: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> references: array<vec4u>;

const ROW_PENDING: u32 = ${GI_ROW_STATE.pending}u;
const ROW_EMPTY: u32 = ${GI_ROW_STATE.empty}u;
const ROW_READY: u32 = ${GI_ROW_STATE.ready}u;
const DIRTY_BUILD: u32 = ${GI_ROW_DIRTY.build}u;
const DIRTY_SOFT: u32 = ${GI_ROW_DIRTY.soft}u;
const DIRTY_STARVED: u32 = ${GI_ROW_DIRTY.starved}u;
const DIRTY_BLOCKED: u32 = ${GI_ROW_DIRTY.blocked}u;
const SLOT_NONE: u32 = 0xffffffffu;
const C_FAULT: u32 = ${C.fault}u;
const C_BATCH: u32 = ${C.batchCount}u;
const C_STARVED: u32 = ${C.starved}u;
const C_FREE: u32 = ${C.freeSlots}u;
const C_PUBLISHED: u32 = ${C.publishedGeneration}u;
const C_PENDING: u32 = ${C.pendingTotal}u;
const C_SCHEDULED: u32 = ${C.scheduledBuilds}u;
const C_BLOCKED: u32 = ${C.blocked}u;
const C_SCROLLED: u32 = ${C.scrolledTotal}u;
const C_DEMOTED: u32 = ${C.demotedTotal}u;
const C_SELECTED: u32 = ${C.selectedTotal}u;
const C_BATCH_REFERENCES: u32 = ${C.batchReferences}u;
const C_BATCH_MAX: u32 = ${C.batchMaxReferences}u;
const C_BATCH_MAX_LEVEL: u32 = ${C.batchMaxLevel}u;
const C_BUILD_BUSY: u32 = ${C.buildBusy}u;
const C_LEVEL_PENDING: u32 = ${C.levelPending}u;
const C_LEVEL_USED: u32 = ${C.levelUsed}u;
const C_HEADER: u32 = ${C.headerWords}u;

// Batch flags value of a brick over the frame reference budget (not a source flag).
const BATCH_DEFERRED: u32 = 0x80000000u;
fn batch_word(region: u32, entry: u32) -> u32 { return C_HEADER + region * params.capacity.z + entry; }
fn queue_base() -> u32 { return C_HEADER + ${GI_RESIDENCY_BATCH_REGIONS}u * params.capacity.z; }
fn used_base() -> u32 { return queue_base() + 4u * params.capacity.z; }
fn free_base() -> u32 { return used_base() + params.capacity.y; }
fn cube() -> u32 { let n = params.revision.z; return n * n * n; }
fn saturating_sub(a: u32, b: u32) -> u32 { return select(0u, a - b, a > b); }

// Position of a ring row inside its level window, 0..n-1 per axis.
fn window_offset(level: u32, local: u32) -> vec3i {
  let n = params.revision.z;
  let dimension = i32(n);
  let wrapped = vec3i(i32(local % n), i32((local / n) % n), i32(local / (n * n)));
  let origin = params.origins[level].xyz;
  let base = ((origin % vec3i(dimension)) + vec3i(dimension)) % vec3i(dimension);
  return (wrapped - base + vec3i(dimension)) % vec3i(dimension);
}

// Chebyshev distance from the window centre (giWindowDistance).
fn window_distance(level: u32, local: u32) -> u32 {
  let half = i32(params.revision.z / 2u);
  let offset = window_offset(level, local);
  let d = max(offset - vec3i(half), vec3i(half - 1) - offset);
  return u32(max(max(d.x, d.y), d.z));
}

// GI world V4 unit A: the catalog holds one row per (level, cluster) of each level's
// cut, sorted by (product slot, generation, asset reference, level); a brick walks only
// its own level's clusters (source.w).
fn first_cluster(instance: EEngineInstanceRecord, level: u32) -> u32 {
  var begin = 0u;
  var end = params.counts.z;
  let wanted = vec4u(instance.product_table_slot, eengine_instance_geometry_generation(instance),
    instance.geometry_record_index, level);
  loop {
    if (begin >= end) { break; }
    let middle = begin + (end - begin) / 2u;
    let at = 16u + middle * 16u;
    let key = vec4u(catalog[at], catalog[at + 1u], catalog[at + 2u], catalog[at + 7u]);
    let before = key.x < wanted.x || (key.x == wanted.x &&
      (key.y < wanted.y || (key.y == wanted.y && (key.z < wanted.z || (key.z == wanted.z && key.w < wanted.w)))));
    if (before) { begin = middle + 1u; } else { end = middle; }
  }
  return begin;
}

fn catalog_matches(record: CatalogRow, instance: EEngineInstanceRecord, level: u32) -> bool {
  return all(record.identity.xyz == vec3u(instance.product_table_slot,
    eengine_instance_geometry_generation(instance), instance.geometry_record_index)) && record.source.w == level;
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

// Every row: a key that changed (the brick entered its window) becomes pending
// with a new generation and no slot; the slot's content is released by the world
// store. A source change mask marks live rows for a recount.
@compute @workgroup_size(128)
fn residency_scroll(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.counts.x) { return; }
  let level = id.x / cube();
  let local = id.x % cube();
  let origin = params.origins[level];
  if (origin.w == 0) { return; }
  let coord = origin.xyz + window_offset(level, local);
  var brick = directory[id.x];
  let row = rows[id.x];
  let initialised = brick.previous.y != 0u;
  if (!initialised || any(brick.key.xyz != coord) || brick.key.w != i32(level)) {
    let edge = params.grid.x * exp2(f32(level)) * 8.0;
    brick.key = vec4i(coord, i32(level));
    brick.low = vec4f(vec3f(coord) * edge, 1.0);
    brick.high = vec4f(vec3f(coord + vec3i(1)) * edge, 0.0);
    brick.previous = vec4u(SLOT_NONE, 1u, 0u, 0u);
    directory[id.x] = brick;
    var generation = row.generation + 1u;
    if (generation == 0u) { generation = 1u; }
    rows[id.x] = Row(0u, 0u, 0u, ROW_PENDING, SLOT_NONE, generation, DIRTY_BUILD, 0u);
    if (initialised) { atomicAdd(&control[C_SCROLLED], 1u); }
    return;
  }
  let mask = params.revision.y;
  if (mask != 0u) {
    var dirty = row.dirty;
    if ((dirty & DIRTY_BLOCKED) != 0u) { dirty = (dirty & ~DIRTY_BLOCKED) | DIRTY_BUILD; }
    if (row.state == ROW_READY) { dirty |= mask; }
    else if (row.state == ROW_EMPTY) { dirty |= mask & (DIRTY_BUILD | DIRTY_SOFT); }
    rows[id.x].dirty = dirty;
  }
}

var<workgroup> picked: atomic<u32>;
var<workgroup> demoted: atomic<u32>;
var<workgroup> prior_starved: u32;
var<workgroup> prior_free: u32;

// One workgroup: picks this frame's batch, coarsest level first (the coarse
// fallback of every trace is built before finer detail). When the previous frame
// could not grant slots, demotes the farthest bricks of the finest levels first
// (giEvictionOrder); reserved coarse levels are never demoted.
var<workgroup> build_busy: u32;

@compute @workgroup_size(128)
fn residency_select(@builtin(local_invocation_index) lane: u32) {
  // A batch is still being built (store, cross-frame): select nothing and keep the
  // counters of the frame that selected it (its rows are still pending).
  if (lane == 0u) {
    build_busy = atomicLoad(&control[C_BUILD_BUSY]);
  }
  if (workgroupUniformLoad(&build_busy) != 0u) {
    if (lane == 0u) {
      atomicStore(&control[C_BATCH], 0u);
    }
    return;
  }
  if (lane == 0u) {
    atomicStore(&picked, 0u);
    atomicStore(&demoted, 0u);
    prior_starved = atomicLoad(&control[C_STARVED]);
    prior_free = atomicLoad(&control[C_FREE]);
    atomicStore(&control[C_FAULT], 0u);
    atomicStore(&control[C_STARVED], 0u);
    atomicStore(&control[C_BLOCKED], 0u);
    atomicStore(&control[C_PENDING], 0u);
    atomicStore(&control[C_SCHEDULED], 0u);
  }
  if (lane < params.capacity.w) {
    atomicStore(&control[C_LEVEL_PENDING + lane], 0u);
  }
  storageBarrier();
  let starved = workgroupUniformLoad(&prior_starved);
  let free = workgroupUniformLoad(&prior_free);
  let size = cube();
  if (starved > 0u && free == 0u) {
    let half = params.revision.z / 2u;
    for (var level = 0u; level < params.revision.w; level++) {
      for (var d = half - 1u; d > 0u; d--) {
        for (var local = lane; local < size; local += 128u) {
          let ring = level * size + local;
          let row = rows[ring];
          if (row.state != ROW_READY || row.slot == SLOT_NONE || row.dirty != 0u) { continue; }
          if (window_distance(level, local) != d) { continue; }
          if (atomicAdd(&demoted, 1u) < params.reserve.z) {
            rows[ring].state = ROW_PENDING;
            rows[ring].slot = SLOT_NONE;
            rows[ring].dirty = DIRTY_STARVED;
            atomicAdd(&control[C_DEMOTED], 1u);
          }
        }
        workgroupBarrier();
      }
    }
  }
  storageBarrier();
  for (var above = params.capacity.w; above > 0u; above--) {
    let level = above - 1u;
    for (var local = lane; local < size; local += 128u) {
      let ring = level * size + local;
      if (directory[ring].previous.y == 0u) { continue; }
      let row = rows[ring];
      if (row.dirty == 0u && row.state != ROW_PENDING) { continue; }
      // Blocked rows wait for a source change; they are not buildable work and
      // never hold back readiness (they trace as Unknown).
      if (row.dirty == 0u || (row.dirty & DIRTY_BLOCKED) != 0u) {
        atomicAdd(&control[C_BLOCKED], 1u);
        continue;
      }
      atomicAdd(&control[C_LEVEL_PENDING + level], 1u);
      atomicAdd(&control[C_PENDING], 1u);
      if ((row.dirty & DIRTY_STARVED) != 0u && free == 0u) { continue; }
      let at = atomicAdd(&picked, 1u);
      if (at < params.capacity.z) {
        atomicStore(&control[batch_word(0u, at)], ring);
      }
    }
    workgroupBarrier();
  }
  if (lane == 0u) {
    let count = min(atomicLoad(&picked), params.capacity.z);
    atomicStore(&control[C_BATCH], count);
    atomicAdd(&control[C_SELECTED], count);
  }
}

// Source flags and cluster count of each batch brick.
@compute @workgroup_size(64)
fn residency_count(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&control[C_BATCH])) { return; }
  let ring = atomicLoad(&control[batch_word(0u, id.x)]);
  let brick = directory[ring];
  var flags = 0u;
  var total = 0u;
  for (var slot = 0u; slot < params.counts.y; slot++) {
    let current = instances[slot];
    if (!instance_relevant(current, brick)) { continue; }
    flags |= product_flags(current, brick);
    let level = u32(brick.key.w);
    for (var cluster = first_cluster(current, level); cluster < params.counts.z; cluster++) {
      let record = cluster_record(cluster);
      if (!catalog_matches(record, current, level)) { break; }
      if (cluster_relevant(record, current, brick)) {
        if (total == 0xffffffffu) { flags |= 32u; }
        else { total++; }
      }
    }
  }
  atomicStore(&control[batch_word(1u, id.x)], total);
  atomicStore(&control[batch_word(3u, id.x)], flags);
}

// Reference offsets of the batch; a brick that does not fit the reference capacity is
// blocked, never truncated. GI world V4: the batch also stops at the frame reference
// budget (reserve.w); the bricks after it stay pending, unchanged, for the next frame
// (the first non-empty brick is always admitted, so a dense coarse brick still builds).
@compute @workgroup_size(1)
fn residency_scan() {
  let count = atomicLoad(&control[C_BATCH]);
  var cursor = 0u;
  var densest = 0u;
  var densest_level = 0u;
  for (var entry = 0u; entry < count; entry++) {
    atomicStore(&control[batch_word(2u, entry)], cursor);
    if (atomicLoad(&control[batch_word(3u, entry)]) != 0u) { continue; }
    let total = atomicLoad(&control[batch_word(1u, entry)]);
    if (cursor > 0u && total > 0u && cursor + total > params.reserve.w) {
      atomicStore(&control[batch_word(3u, entry)], BATCH_DEFERRED);
    } else if (total > params.capacity.x - cursor) {
      atomicStore(&control[batch_word(3u, entry)], 32u);
    } else {
      cursor += total;
      if (total > densest) {
        densest = total;
        densest_level = atomicLoad(&control[batch_word(0u, entry)]) / cube();
      }
    }
  }
  atomicStore(&control[C_BATCH_REFERENCES], cursor);
  atomicStore(&control[C_BATCH_MAX], densest);
  atomicStore(&control[C_BATCH_MAX_LEVEL], densest_level);
}

// Physical slots referenced by any row (the host clears the marks first).
@compute @workgroup_size(128)
fn residency_mark_used(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.counts.x || directory[id.x].previous.y == 0u) { return; }
  let slot = rows[id.x].slot;
  if (slot < params.capacity.y) {
    atomicStore(&control[used_base() + slot], 1u);
    atomicAdd(&control[C_LEVEL_USED + id.x / cube()], 1u);
  }
}

var<workgroup> prefix: array<u32, 128>;

// Free physical slots in ascending order.
@compute @workgroup_size(128)
fn residency_collect_free(@builtin(local_invocation_index) lane: u32) {
  let span = (params.capacity.y + 127u) / 128u;
  let first = lane * span;
  var count = 0u;
  for (var slot = first; slot < min(first + span, params.capacity.y); slot++) {
    count += select(0u, 1u, atomicLoad(&control[used_base() + slot]) == 0u);
  }
  prefix[lane] = count;
  workgroupBarrier();
  for (var stride = 1u; stride < 128u; stride *= 2u) {
    var prior = 0u;
    if (lane >= stride) { prior = prefix[lane - stride]; }
    workgroupBarrier();
    prefix[lane] += prior;
    workgroupBarrier();
  }
  var cursor = prefix[lane] - count;
  for (var slot = first; slot < min(first + span, params.capacity.y); slot++) {
    if (atomicLoad(&control[used_base() + slot]) == 0u) {
      atomicStore(&control[free_base() + cursor], slot);
      cursor++;
    }
  }
  if (lane == 127u) {
    atomicStore(&control[C_FREE], prefix[127]);
  }
}

// Serial over the batch: empty, blocked, starved or ready-and-queued. Finer levels
// leave the outstanding reserve of the two coarsest levels untouched.
@compute @workgroup_size(1)
fn residency_assign() {
  let count = atomicLoad(&control[C_BATCH]);
  let levels = params.capacity.w;
  let size = cube();
  let free = atomicLoad(&control[C_FREE]);
  var outstanding_top = saturating_sub(params.reserve.x, atomicLoad(&control[C_LEVEL_USED + levels - 1u]));
  var outstanding_next = 0u;
  if (levels >= 2u) {
    outstanding_next = saturating_sub(params.reserve.y, atomicLoad(&control[C_LEVEL_USED + levels - 2u]));
  }
  var cursor = 0u;
  var scheduled = 0u;
  for (var entry = 0u; entry < count; entry++) {
    let ring = atomicLoad(&control[batch_word(0u, entry)]);
    let level = ring / size;
    var row = rows[ring];
    let flags = atomicLoad(&control[batch_word(3u, entry)]);
    let total = atomicLoad(&control[batch_word(1u, entry)]);
    atomicStore(&control[batch_word(4u, entry)], 0u);
    if (flags == BATCH_DEFERRED) {
      continue;
    }
    if (flags != 0u) {
      row.state = ROW_PENDING;
      row.flags = flags;
      row.dirty = DIRTY_BLOCKED;
      rows[ring] = row;
      continue;
    }
    if (total == 0u) {
      rows[ring] = Row(0u, 0u, 0u, ROW_EMPTY, SLOT_NONE, row.generation, 0u, 0u);
      continue;
    }
    if (row.slot >= params.capacity.y) {
      var keep = outstanding_top + outstanding_next;
      if (level == levels - 1u) {
        keep = outstanding_next;
      } else if (levels >= 2u && level == levels - 2u) {
        keep = outstanding_top;
      }
      if (free - cursor <= keep) {
        row.state = ROW_PENDING;
        row.dirty = row.dirty | DIRTY_STARVED;
        rows[ring] = row;
        atomicAdd(&control[C_STARVED], 1u);
        continue;
      }
      row.slot = atomicLoad(&control[free_base() + cursor]);
      cursor++;
      if (level == levels - 1u) {
        outstanding_top = saturating_sub(outstanding_top, 1u);
      } else if (levels >= 2u && level == levels - 2u) {
        outstanding_next = saturating_sub(outstanding_next, 1u);
      }
    }
    row.state = ROW_READY;
    row.count = total;
    row.offset = atomicLoad(&control[batch_word(2u, entry)]);
    row.flags = 0u;
    row.dirty = row.dirty & ~DIRTY_STARVED;
    if (row.dirty == 0u) { row.dirty = DIRTY_BUILD; }
    rows[ring] = row;
    let at = queue_base() + scheduled * 4u;
    atomicStore(&control[at], ring);
    atomicStore(&control[at + 1u], row.slot);
    atomicStore(&control[at + 2u], row.generation);
    atomicStore(&control[at + 3u], row.dirty);
    atomicStore(&control[batch_word(4u, entry)], 1u);
    scheduled++;
  }
  atomicStore(&control[C_SCHEDULED], scheduled);
}

// Ordered cluster assignment of every queued brick into the batch reference scratch.
@compute @workgroup_size(64)
fn residency_scatter(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&control[C_BATCH]) || atomicLoad(&control[batch_word(4u, id.x)]) == 0u) { return; }
  let ring = atomicLoad(&control[batch_word(0u, id.x)]);
  let brick = directory[ring];
  let row = rows[ring];
  var cursor = row.offset;
  for (var slot = 0u; slot < params.counts.y; slot++) {
    let instance = instances[slot];
    if (!instance_relevant(instance, brick)) { continue; }
    let level = u32(brick.key.w);
    for (var cluster = first_cluster(instance, level); cluster < params.counts.z; cluster++) {
      let record = cluster_record(cluster);
      if (!catalog_matches(record, instance, level)) { break; }
      if (cluster_relevant(record, instance, brick)) {
        if (cursor >= params.capacity.x) { atomicOr(&control[C_FAULT], 2u); return; }
        references[cursor] = vec4u(slot, cluster, params.revision.x, 0u);
        cursor++;
      }
    }
  }
  if (cursor != row.offset + row.count) { atomicOr(&control[C_FAULT], 4u); }
}

// The cold build consumes the queue only for this source generation without a fault.
@compute @workgroup_size(1)
fn residency_publish() {
  let admitted = atomicLoad(&control[C_FAULT]) == 0u;
  atomicStore(&control[C_PUBLISHED], select(0u, params.revision.x, admitted));
}
`;
