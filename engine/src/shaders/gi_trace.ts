import { GI_WORLD_STORE_WGSL } from "../render/gi/v3/GiV3Abi.js";

/** Binding declarations for a world store consumer. Names are fixed because the
 * trace/sample library below addresses them directly. */
export interface GiWorldBindingLayout {
  readonly group: number;
  /** Uniform GiWorldParams. */
  readonly params: number;
  readonly bricks: number;
  readonly voxels: number;
  readonly writableVoxels?: boolean;
  /** Atomic store control, required only for gi_world_mark_visible / lighting. */
  readonly control?: number;
}

export function giWorldBindingsWgsl(layout: GiWorldBindingLayout): string {
  const voxelAccess = layout.writableVoxels ? "read_write" : "read";
  const control =
    layout.control === undefined
      ? ""
      : `@group(${layout.group}) @binding(${layout.control})
var<storage, read_write> gi_world_control: array<atomic<u32>>;`;
  return /* wgsl */ `
// World store
@group(${layout.group}) @binding(${layout.params})
var<uniform> gi_world: GiWorldParams;

@group(${layout.group}) @binding(${layout.bricks})
var<storage, read> gi_world_bricks: array<u32>;

@group(${layout.group}) @binding(${layout.voxels})
var<storage, ${voxelAccess}> gi_world_voxels: array<u32>;
${control}
`;
}

/**
 * World trace and world sample library (scheme S, W4a).
 *
 * One lane per ray, fixed step limit: clipmap level selection (finest window that
 * contains the origin, never returning to a finer window), toroidal brick lookup,
 * known-empty brick skips, r8 conservative distance jumps inside a brick and an
 * occupancy DDA single step otherwise. A ray that leaves the coarsest window is a
 * Miss (caller reads its environment). Unknown/rejected/colliding bricks and step
 * exhaustion are Unknown; the caller decides the environment fallback.
 *
 * Positions are voxel accurate. Callers offset the origin along the surface
 * normal (performance profile: one voxel) to avoid self-occlusion.
 * Requires giWorldBindingsWgsl(...) declarations in the same module.
 */
export const GI_WORLD_TRACE_WGSL = /* wgsl */ `
${GI_WORLD_STORE_WGSL}

const GI_FAR: f32 = 3.402823466e38;

struct GiWorldBrick {
  status: u32,
  level: u32,
  slot: u32,
  coord: vec3i,
}

struct GiTraceResult {
  status: u32,
  voxel: u32,
  t: f32,
  steps: u32,
  level: u32,
}

fn gi_world_voxel_size(level: u32) -> f32 {
  return gi_world.scale.x * exp2(f32(level));
}

fn gi_world_wrap(coord: vec3i, dimension: i32) -> vec3u {
  return vec3u(((coord % vec3i(dimension)) + vec3i(dimension)) % vec3i(dimension));
}

fn gi_world_lookup(level: u32, coord: vec3i) -> GiWorldBrick {
  let dimension = gi_world.grid.y;
  let wrapped = gi_world_wrap(coord, i32(dimension));
  let ring = level * dimension * dimension * dimension + wrapped.x + dimension * (wrapped.y + dimension * wrapped.z);
  let at = gi_world.offsets.x + ring * 4u;
  let state = gi_world_bricks[at + 3u];
  var brick = GiWorldBrick(GI_LOOKUP_OUTSIDE, level, GI_INVALID, coord);
  // A ring slot shared by two View windows cannot certify either key.
  if ((state & GI_LOOKUP_COLLISION) != 0u) {
    brick.status = GI_LOOKUP_UNKNOWN;
    return brick;
  }
  let key = bitcast<vec3i>(vec3u(gi_world_bricks[at], gi_world_bricks[at + 1u], gi_world_bricks[at + 2u]));
  if (all(key == coord)) {
    brick.status = state & 0x7fu;
    brick.slot = state >> 8u;
  }
  return brick;
}

// First level at or above first_level whose captured window owns p.
fn gi_world_locate(p: vec3f, first_level: u32) -> GiWorldBrick {
  for (var level = first_level; level < gi_world.grid.x; level++) {
    let edge = gi_world_voxel_size(level) * 8.0;
    let brick = gi_world_lookup(level, vec3i(floor(p / edge)));
    if (brick.status != GI_LOOKUP_OUTSIDE) {
      return brick;
    }
  }
  return GiWorldBrick(GI_LOOKUP_OUTSIDE, gi_world.grid.x, GI_INVALID, vec3i(0));
}

fn gi_world_slot_base(slot: u32) -> u32 {
  return gi_world.offsets.z + slot * GI_SLOT_WORDS;
}

fn gi_world_occupied(slot: u32, cell: u32) -> bool {
  let word = gi_world_bricks[gi_world_slot_base(slot) + GI_SLOT_OCCUPANCY + cell / 32u];
  return (word & (1u << (cell & 31u))) != 0u;
}

fn gi_world_distance(slot: u32, cell: u32) -> u32 {
  let word = gi_world_bricks[gi_world_slot_base(slot) + GI_SLOT_DISTANCE + cell / 4u];
  return (word >> ((cell & 3u) * 8u)) & 255u;
}

// Occupancy prefix count addresses the compact record through the chunk list.
fn gi_world_voxel_index(slot: u32, cell: u32) -> u32 {
  let base = gi_world_slot_base(slot);
  let word = cell / 32u;
  var rank = countOneBits(gi_world_bricks[base + GI_SLOT_OCCUPANCY + word] & ((1u << (cell & 31u)) - 1u));
  for (var i = 0u; i < word; i++) {
    rank += countOneBits(gi_world_bricks[base + GI_SLOT_OCCUPANCY + i]);
  }
  let chunk = gi_world_bricks[base + GI_SLOT_CHUNKS + rank / GI_CHUNK_VOXELS];
  return chunk * GI_CHUNK_VOXELS + rank % GI_CHUNK_VOXELS;
}

fn gi_world_voxel_word(voxel: u32, word: u32) -> u32 {
  return gi_world_voxels[voxel * gi_world.capacity.z + word];
}

// Probabilistic MASK transmission: coverage is the alpha-tested fraction.
fn gi_world_voxel_blocks(voxel: u32, seed: u32) -> bool {
  let coverage = gi_albedo_unpack(gi_world_voxel_word(voxel, GI_VOXEL_MATERIAL)).a;
  if (coverage >= 0.999) {
    return true;
  }
  return gi_unit_random(seed ^ (voxel * 2654435769u)) < coverage;
}

// Dominant and second axis of a normal (ties to the lower axis).
fn gi_world_major_axes(n: vec3f) -> vec2u {
  let a = abs(n);
  var first = 0u;
  if (a.y > a[first]) {
    first = 1u;
  }
  if (a.z > a[first]) {
    first = 2u;
  }
  var second = select(0u, 1u, first == 0u);
  for (var axis = 0u; axis < 3u; axis++) {
    if (axis != first && a[axis] > a[second]) {
      second = axis;
    }
  }
  return vec2u(first, second);
}

// Stored face slot for an axis/side, or invalid for an unstored performance face.
// Quality stores all six faces. Performance stores three: single-sided voxels keep
// the octant of their normal; two-sided voxels (W6 S5b) keep both sides of the
// dominant axis (slots 0 front, 1 back) and the second axis on the normal's side
// (slot 2), so the back of a sheet keeps its own light instead of the front's.
fn gi_world_face_slot(normal_word: u32, axis: u32, positive: bool) -> u32 {
  if (gi_world.capacity.w == 6u) {
    return axis * 2u + select(1u, 0u, positive);
  }
  let normal = gi_normal_unpack(normal_word);
  if (gi_normal_two_sided(normal_word)) {
    let major = gi_world_major_axes(normal);
    if (axis == major.x) {
      return select(1u, 0u, positive == (normal[axis] >= 0.0));
    }
    if (axis == major.y && positive == (normal[axis] >= 0.0)) {
      return 2u;
    }
    return GI_INVALID;
  }
  if ((normal[axis] >= 0.0) == positive) {
    return axis;
  }
  return GI_INVALID;
}

// Unit axis normal of a stored face slot (inverse of gi_world_face_slot).
fn gi_world_face_normal(normal_word: u32, slot: u32) -> vec3f {
  let normal = gi_normal_unpack(normal_word);
  var axis = slot;
  var positive = normal[slot % 3u] >= 0.0;
  if (gi_world.capacity.w == 6u) {
    axis = slot / 2u;
    positive = (slot & 1u) == 0u;
  } else if (gi_normal_two_sided(normal_word)) {
    let major = gi_world_major_axes(normal);
    axis = select(major.x, major.y, slot == 2u);
    positive = (normal[axis] >= 0.0) == (slot != 1u);
  }
  var result = vec3f(0.0);
  result[axis] = select(-1.0, 1.0, positive);
  return result;
}

// Face slots on the back side of the voxel surface (they integrate the -n hemisphere).
fn gi_world_face_is_back(normal_word: u32, slot: u32) -> bool {
  return gi_normal_two_sided(normal_word) &&
    dot(gi_world_face_normal(normal_word, slot), gi_normal_unpack(normal_word)) < 0.0;
}

// A voxel is the same surface as a receiver with normal n: facing like it, or a
// two-sided voxel seen from its other side.
fn gi_world_same_surface(voxel: u32, n: vec3f) -> bool {
  let word = gi_world_voxel_word(voxel, GI_VOXEL_NORMAL);
  let facing = dot(gi_normal_unpack(word), n);
  return facing > 0.5 || (gi_normal_two_sided(word) && facing < -0.5);
}

// Ambient-cube incident irradiance / pi along query normal n; w = available weight.
fn gi_world_voxel_irradiance(voxel: u32, n: vec3f) -> vec4f {
  let normal_word = gi_world_voxel_word(voxel, GI_VOXEL_NORMAL);
  var sum = vec3f(0.0);
  var weight = 0.0;
  for (var axis = 0u; axis < 3u; axis++) {
    let w = n[axis] * n[axis];
    let slot = gi_world_face_slot(normal_word, axis, n[axis] >= 0.0);
    if (slot != GI_INVALID && w > 0.0) {
      sum += gi_rgb9e5_unpack(gi_world_voxel_word(voxel, GI_VOXEL_FACES + slot)) * w;
      weight += w;
    }
  }
  return vec4f(sum * gi_world.scale.y / max(weight, 1e-6), weight);
}

// Lambertian exitance radiance toward -direction (direction is the incoming ray).
fn gi_world_voxel_outgoing(voxel: u32, direction: vec3f) -> vec3f {
  let normal_word = gi_world_voxel_word(voxel, GI_VOXEL_NORMAL);
  let normal = gi_normal_unpack(normal_word);
  // W6 R1 tried treating grazing hits (cos < 0.2) as front: the floor beside a
  // wall then lit itself (energy 1.43x, colour bleeding lost). Kept strict.
  let front = dot(normal, direction) < 0.0;
  let emissive = gi_rgb9e5_unpack(gi_world_voxel_word(voxel, GI_VOXEL_EMISSIVE));
  let two_sided = gi_normal_two_sided(normal_word);
  if (!front && gi_world.capacity.w == 3u && !two_sided) {
    // Performance profile keeps the front octant only; single-sided backs are dark.
    return vec3f(0.0);
  }
  // The back of a two-sided voxel (and every back in quality) reads its own faces (W6 S5b).
  var evaluated = normal;
  if (!front && (gi_world.capacity.w == 6u || two_sided)) {
    evaluated = -normal;
  }
  let albedo = gi_albedo_unpack(gi_world_voxel_word(voxel, GI_VOXEL_MATERIAL)).rgb;
  let incident = gi_world_voxel_irradiance(voxel, evaluated);
  return select(vec3f(0.0), emissive, front) + albedo * incident.rgb;
}

fn gi_world_axis_time(origin: f32, direction: f32, boundary: f32) -> f32 {
  if (direction == 0.0) {
    return GI_FAR;
  }
  return (boundary - origin) / direction;
}

// direction must be unit length; t is distance along it.
fn gi_world_trace(origin: vec3f, direction: vec3f, t_max: f32, seed: u32) -> GiTraceResult {
  return gi_world_trace_level(origin, direction, t_max, seed, 0u);
}

// W6: a ray that exhausts its step budget among dense geometry continues from
// its end point two clipmap levels coarser (larger steps), so it still reaches
// a hit or the sky. Exhausted rays read the sky before (Sponza arcade sky term
// 12x the path-traced reference) or black (open analytic scenes -20..-38%).
fn gi_world_trace_continued(origin: vec3f, direction: vec3f, t_max: f32, seed: u32) -> GiTraceResult {
  var hit = gi_world_trace_level(origin, direction, t_max, seed, 0u);
  if (hit.status == GI_TRACE_UNKNOWN && hit.steps >= gi_world.grid.z && hit.t < t_max) {
    let start = hit.t;
    let coarse = min(hit.level + 2u, gi_world.grid.x - 1u);
    var next = gi_world_trace_level(origin + direction * start, direction, max(t_max - start, 0.0), seed, coarse);
    next.t += start;
    next.steps += hit.steps;
    hit = next;
  }
  return hit;
}

fn gi_world_trace_level(origin: vec3f, direction: vec3f, t_max: f32, seed: u32, first_level: u32) -> GiTraceResult {
  var result = GiTraceResult(GI_TRACE_UNKNOWN, GI_INVALID, 0.0, 0u, first_level);
  let max_steps = gi_world.grid.z;
  let step_axis = vec3i(sign(direction));
  let positive = direction > vec3f(0.0);
  var t = 0.0;
  var level = first_level;
  var steps = 0u;
  var found = false;
  loop {
    if (t >= t_max) {
      result.status = GI_TRACE_MISS;
      t = t_max;
      break;
    }
    if (steps >= max_steps) {
      result.status = GI_TRACE_UNKNOWN;
      break;
    }
    steps++;
    let nudge = gi_world_voxel_size(level) * 0.001;
    let p = origin + direction * (t + nudge);
    let brick = gi_world_locate(p, level);
    if (brick.status == GI_LOOKUP_OUTSIDE) {
      // Left the coarsest captured window: the caller reads its environment.
      result.status = GI_TRACE_MISS;
      break;
    }
    level = brick.level;
    if (brick.status == GI_LOOKUP_UNKNOWN) {
      result.status = GI_TRACE_UNKNOWN;
      break;
    }
    let h = gi_world_voxel_size(level);
    let low = vec3f(brick.coord) * (8.0 * h);
    let high = low + vec3f(8.0 * h);
    let exit = min(
      min(gi_world_axis_time(origin.x, direction.x, select(low.x, high.x, positive.x)),
        gi_world_axis_time(origin.y, direction.y, select(low.y, high.y, positive.y))),
      gi_world_axis_time(origin.z, direction.z, select(low.z, high.z, positive.z)));
    if (brick.status == GI_LOOKUP_EMPTY) {
      t = max(exit, t + nudge);
      continue;
    }
    var cell = clamp(vec3i(floor((p - low) / h)), vec3i(0), vec3i(7));
    loop {
      let index = u32(cell.x + 8 * cell.y + 64 * cell.z);
      if (gi_world_occupied(brick.slot, index)) {
        let voxel = gi_world_voxel_index(brick.slot, index);
        if (gi_world_voxel_blocks(voxel, seed)) {
          result = GiTraceResult(GI_TRACE_HIT, voxel, t, steps, level);
          found = true;
          break;
        }
      } else {
        let distance = gi_world_distance(brick.slot, index);
        if (distance >= 1u) {
          // Conservative in-brick bound from any point of this cell; clamp at the brick.
          let jump = t + f32(distance) * h;
          if (jump >= exit) {
            t = max(exit, t + nudge);
            break;
          }
          t = jump;
          steps++;
          if (steps >= max_steps || t >= t_max) {
            break;
          }
          cell = clamp(vec3i(floor((origin + direction * t - low) / h)), vec3i(0), vec3i(7));
          continue;
        }
      }
      let boundary = low + (vec3f(cell) + select(vec3f(0.0), vec3f(1.0), positive)) * h;
      let crossing = vec3f(
        gi_world_axis_time(origin.x, direction.x, boundary.x),
        gi_world_axis_time(origin.y, direction.y, boundary.y),
        gi_world_axis_time(origin.z, direction.z, boundary.z));
      var axis = 0u;
      var next = crossing.x;
      if (crossing.y < next) {
        axis = 1u;
        next = crossing.y;
      }
      if (crossing.z < next) {
        axis = 2u;
        next = crossing.z;
      }
      t = max(t, next);
      cell[axis] += step_axis[axis];
      steps++;
      if (any(cell < vec3i(0)) || any(cell > vec3i(7))) {
        break;
      }
      if (steps >= max_steps || t >= t_max) {
        break;
      }
    }
    if (found) {
      break;
    }
  }
  if (!found) {
    result.t = t;
    result.steps = steps;
    result.level = level;
  }
  return result;
}

// Cheap world fallback for a screen pixel without probe support: trilinear over
// the occupied voxels around p on the finest owning level, normal-compatible only.
// rgb = incident irradiance / pi along n (indirect-diffuse D), a = total weight.
fn gi_world_sample_irradiance(position: vec3f, normal: vec3f) -> vec4f {
  let start = gi_world_locate(position, 0u);
  if (start.status != GI_LOOKUP_SURFACE && start.status != GI_LOOKUP_EMPTY) {
    return vec4f(0.0);
  }
  let level = start.level;
  let h = gi_world_voxel_size(level);
  let grid = position / h - vec3f(0.5);
  let base = vec3i(floor(grid));
  let fraction = grid - floor(grid);
  var sum = vec3f(0.0);
  var total = 0.0;
  for (var corner = 0u; corner < 8u; corner++) {
    let offset = vec3i(i32(corner & 1u), i32((corner >> 1u) & 1u), i32(corner >> 2u));
    let cell = base + offset;
    let brick_coord = vec3i(floor(vec3f(cell) / 8.0));
    let brick = gi_world_lookup(level, brick_coord);
    if (brick.status != GI_LOOKUP_SURFACE) {
      continue;
    }
    let local = cell - brick_coord * 8;
    let index = u32(local.x + 8 * local.y + 64 * local.z);
    if (!gi_world_occupied(brick.slot, index)) {
      continue;
    }
    let voxel = gi_world_voxel_index(brick.slot, index);
    let normal_word = gi_world_voxel_word(voxel, GI_VOXEL_NORMAL);
    let facing = dot(gi_normal_unpack(normal_word), normal);
    if (facing <= 0.0 && !gi_normal_two_sided(normal_word)) {
      continue;
    }
    let corner_weight = mix(1.0 - fraction, fraction, vec3f(offset));
    let irradiance = gi_world_voxel_irradiance(voxel, normal);
    let weight = corner_weight.x * corner_weight.y * corner_weight.z * max(abs(facing), 0.1) * irradiance.a;
    sum += irradiance.rgb * weight;
    total += weight;
  }
  return vec4f(sum / max(total, 1e-6), total);
}

// Exitance (albedo x incident / pi along n) of the normal-compatible occupied
// voxels around p, trilinear; a = total weight. Screen-hit fallback (W6 R1).
fn gi_world_sample_outgoing(position: vec3f, normal: vec3f) -> vec4f {
  let start = gi_world_locate(position, 0u);
  if (start.status != GI_LOOKUP_SURFACE && start.status != GI_LOOKUP_EMPTY) {
    return vec4f(0.0);
  }
  let level = start.level;
  let h = gi_world_voxel_size(level);
  let grid = position / h - vec3f(0.5);
  let base = vec3i(floor(grid));
  let fraction = grid - floor(grid);
  var sum = vec3f(0.0);
  var total = 0.0;
  for (var corner = 0u; corner < 8u; corner++) {
    let offset = vec3i(i32(corner & 1u), i32((corner >> 1u) & 1u), i32(corner >> 2u));
    let cell = base + offset;
    let brick_coord = vec3i(floor(vec3f(cell) / 8.0));
    let brick = gi_world_lookup(level, brick_coord);
    if (brick.status != GI_LOOKUP_SURFACE) {
      continue;
    }
    let local = cell - brick_coord * 8;
    let index = u32(local.x + 8 * local.y + 64 * local.z);
    if (!gi_world_occupied(brick.slot, index)) {
      continue;
    }
    let voxel = gi_world_voxel_index(brick.slot, index);
    let normal_word = gi_world_voxel_word(voxel, GI_VOXEL_NORMAL);
    // Two-sided voxels serve either side; the query normal picks the side's faces.
    var facing = dot(gi_normal_unpack(normal_word), normal);
    if (gi_normal_two_sided(normal_word)) {
      facing = abs(facing);
    }
    if (facing <= 0.3) {
      continue;
    }
    let corner_weight = mix(1.0 - fraction, fraction, vec3f(offset));
    let irradiance = gi_world_voxel_irradiance(voxel, normal);
    let albedo = gi_albedo_unpack(gi_world_voxel_word(voxel, GI_VOXEL_MATERIAL)).rgb;
    let weight = corner_weight.x * corner_weight.y * corner_weight.z * facing * irradiance.a;
    sum += albedo * irradiance.rgb * weight;
    total += weight;
  }
  return vec4f(sum / max(total, 1e-6), total);
}
`;

/** Screen consumers publish read voxels for the next frame's visibility bucket.
 * Requires the control binding. Recently refreshed voxels are not re-queued. */
export const GI_WORLD_MARK_VISIBLE_WGSL = /* wgsl */ `
fn gi_world_mark_visible(voxel: u32) {
  let age = gi_world.grid.w - gi_world_voxel_word(voxel, GI_VOXEL_UPDATED);
  if (age < 2u) {
    return;
  }
  let at = atomicAdd(&gi_world_control[GI_CONTROL_VISIBLE_TAIL], 1u);
  atomicStore(&gi_world_control[gi_world.queues.z + at % gi_world.queues.w], voxel);
}
`;

/** Standalone batch kernel: one lane per ray, single pass. Used by isolation
 * oracles and throughput measurement; screen probes compose the library above. */
export function giWorldTraceBatchWgsl(): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${giWorldBindingsWgsl({ group: 0, params: 0, bricks: 1, voxels: 2 })}

struct GiTraceRay {
  origin: vec4f,     // xyz, t_max
  direction: vec4f,  // xyz (unit), bitcast seed
}

// Batch I/O
@group(1) @binding(0)
var<storage, read> gi_trace_rays: array<GiTraceRay>;

@group(1) @binding(1)
var<storage, read_write> gi_trace_results: array<vec4u>;

@compute @workgroup_size(64)
fn gi_trace_batch(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&gi_trace_rays)) {
    return;
  }
  let ray = gi_trace_rays[id.x];
  let hit = gi_world_trace(ray.origin.xyz, ray.direction.xyz, ray.origin.w, bitcast<u32>(ray.direction.w));
  gi_trace_results[id.x] = vec4u(hit.status | (hit.level << 8u), hit.voxel, bitcast<u32>(hit.t), hit.steps);
}
`;
}
