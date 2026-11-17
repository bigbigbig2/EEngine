import { GI_QUERY_ABI as ABI, GI_QUERY_ABI_WGSL } from "../render/gi/v3/GiQueryAbi.js";
import { GI_V3_DISTANCE_BOUND_WGSL } from "../render/gi/v3/GiV3Math.js";
import { GI_V3_VOXEL_ABI as VOXEL } from "../render/gi/v3/GiV3Abi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";

export const GI_QUERY_GRID = /* wgsl */ `
const GI_FAR = 3.402823466e38;
const GI_EMPTY = 0u;
const GI_SURFACE = 1u;
const GI_RISK = 2u;
const GI_UNKNOWN = 3u;
const GI_BAD = 4u;
const GI_OLD = 5u;
const GI_NOT_BUILT = 6u;
const GI_MASK_WORDS = ${ABI.cellMaskWords}u;

struct GiQueryNode {
  low: vec4f,                 // ownership AABB; voxel envelope is separate
  high: vec4f,
  link: vec4u,                // left, right, escape, brick (invalid for internal)
  coverage: vec4u,                // complete rectangular coverage, class, reserved
  voxel_low: vec4f,           // immutable M2 envelope (leaf only)
  voxel_high: vec4f,
  key: vec4i,
}
struct GiQueryBrick {
  address: vec4u,             // window, local brick, geometry generation, level
  product: vec4u,             // class, field brick, row generation, leaf node
}
struct GiGridParams {
  counts: vec4u,              // node count, brick count, levels, M1 generation
  flags: vec4u,               // field on, diagnostics, instance count, reserved
  roots: array<vec4u, 4>,     // per-level threaded spatial hierarchies
}
struct GiWindowParams {
  range: vec4u,               // window id, logical begin, count, geometry generation
  source: vec4u,              // M2 begin, field base, flags, reserved
}
fn gi_cell_coord(cell: u32) -> vec3u {
  return vec3u(cell & 7u, (cell >> 3u) & 7u, cell >> 6u);
}
fn gi_cell_index(coord: vec3u) -> u32 {
  return coord.x + 8u * coord.y + 64u * coord.z;
}
fn gi_edge(low: f32, high: f32, cell: u32) -> f32 {
  if (cell == 0u) {
    return low;
  }
  if (cell == 8u) {
    return high;
  }
  return low + (high - low) * (f32(cell) * 0.125);
}
fn gi_edge3(low: vec3f, high: vec3f, cell: vec3u) -> vec3f {
  return vec3f(gi_edge(low.x, high.x, cell.x), gi_edge(low.y, high.y, cell.y), gi_edge(low.z, high.z, cell.z));
}
fn gi_point_bound(centre_bound: f32, p: vec3f, low: vec3f, high: vec3f, coord: vec3u, error: f32) -> f32 {
  let centre = (gi_edge3(low, high, coord) + gi_edge3(low, high, coord + vec3u(1u))) * 0.5;
  let edge = min(p - low, high - p);
  let boundary = min(edge.x, min(edge.y, edge.z));
  return max(0.0, min(centre_bound - length(p - centre), boundary) - error);
}
`;

export const GI_QUERY_FIELD_WGSL = /* wgsl */ `
${GI_QUERY_ABI_WGSL}
${GI_QUERY_GRID}
${GI_V3_DISTANCE_BOUND_WGSL}
${GPU_INSTANCE_RECORD_WGSL}

struct Row {
  first: vec4u,
  second: vec4u,
}
@group(0) @binding(0) var<uniform> grid: GiGridParams;
@group(0) @binding(1) var<storage, read> rows: array<Row>;
@group(0) @binding(2) var<storage, read> source_control: array<u32>;
@group(0) @binding(3) var<storage, read_write> bricks: array<GiQueryBrick>;
@group(0) @binding(4) var<storage, read_write> nodes: array<GiQueryNode>;
@group(0) @binding(5) var<storage, read_write> masks: array<u32>;
@group(0) @binding(6) var<storage, read_write> field: array<f32>;
@group(0) @binding(7) var<storage, read_write> diagnostics: array<atomic<u32>>;
@group(1) @binding(0) var<uniform> window: GiWindowParams;
@group(1) @binding(1) var<storage, read> geometry: array<u32>;
struct GiSourceBrick {
  key: vec4i,
  low: vec4f,
  high: vec4f,
  previous: vec4u,
}
@group(1) @binding(2) var<storage, read> geometry_keys: array<GiSourceBrick>;

@compute @workgroup_size(128)
fn classify(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= grid.counts.y) {
    return;
  }
  let row = rows[id.x];
  var kind = GI_UNKNOWN;
  if (source_control[4] != grid.counts.w) {
    kind = select(GI_OLD, GI_BAD, source_control[0] != 0u);
  } else {
    switch row.first.w {
      case 1u: {
        kind = GI_EMPTY;
      }
      case 2u: {
        kind = GI_NOT_BUILT;
      }
      case 4u: {
        kind = GI_BAD;
      }
      default: {}
    }
  }
  bricks[id.x].product.x = kind;
  bricks[id.x].product.z = row.second.y;
}

var<workgroup> manhattan: array<u32, 512>;
var<workgroup> brick_kind: u32;
var<workgroup> occupied: array<u32, 16>;
var<workgroup> risky: array<u32, 16>;

// Each lane owns a disjoint 8-cell line. A forward and backward scan gives
// the exact one-axis min-plus transform. Three axes give the grid L1 metric.
fn sweep_line(base: u32, stride: u32) {
  for (var i = 1u; i < 8u; i++) {
    let at = base + i * stride;
    manhattan[at] = min(manhattan[at], manhattan[at - stride] + 1u);
  }
  for (var i = 7u; i > 0u; i--) {
    let at = base + (i - 1u) * stride;
    manhattan[at] = min(manhattan[at], manhattan[at + stride] + 1u);
  }
}

@compute @workgroup_size(128)
fn build_window(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let local = group.x;
  let index = window.range.y + local;
  let field_brick = window.source.y + local;
  let mask = field_brick * GI_MASK_WORDS;
  let leaf = bricks[index].product.w;
  let owned = nodes[leaf];
  // CPU also checks complete keys. The GPU checks the captured generation and
  // the level/xyz lanes before reading any M2 cell or declaring an empty brick.
  if (lane == 0u) {
    brick_kind = bricks[index].product.x;
    if (brick_kind == GI_NOT_BUILT) {
      if (geometry[4] != window.range.w) {
        brick_kind = select(GI_OLD, GI_BAD, geometry[0] != 0u);
      } else if (any(geometry_keys[window.source.x + local].key != owned.key)) {
        brick_kind = GI_OLD;
      }
    }
  }
  workgroupBarrier();
  let kind = workgroupUniformLoad(&brick_kind);
  let live = kind == GI_NOT_BUILT;
  let voxel_size = owned.voxel_low.w;
  if (lane < 16u) {
    var mask_bits = 0u;
    var exact_bits = 0u;
    for (var bit = 0u; bit < 32u; bit++) {
      let cell = lane * 32u + bit;
      let at = ${VOXEL.headerWords}u + (local * 512u + cell) * ${VOXEL.cellWords}u;
      var count = 0u;
      var cell_kind = 0u;
      if (live) {
        count = geometry[at];
        cell_kind = geometry[at + ${VOXEL.cell.kind / 4}u];
      }
      if (count != 0u) {
        mask_bits |= 1u << bit;
        if (cell_kind == 2u) {
          exact_bits |= 1u << bit;
        }
      }
      manhattan[cell] = select(64u, 0u, count != 0u || (!live && kind != GI_EMPTY));
    }
    occupied[lane] = mask_bits;
    risky[lane] = exact_bits;
    masks[mask + lane] = mask_bits;
    masks[mask + 16u + lane] = exact_bits;
  }
  workgroupBarrier();
  if (lane == 0u) {
    var any_occupied = 0u;
    var any_risk = 0u;
    for (var i = 0u; i < 16u; i++) {
      any_occupied |= occupied[i];
      any_risk |= risky[i];
    }
    var final_kind = kind;
    if (live) {
      final_kind = select(GI_EMPTY, select(GI_SURFACE, GI_RISK, any_risk != 0u), any_occupied != 0u);
    }
    bricks[index].product.x = final_kind;
    bricks[index].product.y = field_brick;
    var octants = 0u;
    for (var z = 0u; z < 8u; z++) {
      for (var y = 0u; y < 8u; y++) {
        let row = (occupied[z * 2u + y / 4u] >> ((y & 3u) * 8u)) & 255u;
        let octant = (y / 4u) * 2u + (z / 4u) * 4u;
        if ((row & 15u) != 0u) {
          octants |= 1u << octant;
        }
        if ((row & 240u) != 0u) {
          octants |= 2u << octant;
        }
      }
    }
    masks[mask + 32u] = octants;
    if (grid.flags.y != 0u && grid.flags.x != 0u) {
      atomicAdd(&diagnostics[1], 512u * 4u);
      atomicAdd(&diagnostics[8], 1u);
    }
  }
  if (grid.flags.x == 0u) {
    return;
  }
  if (lane < 64u) {
    sweep_line((lane & 7u) * 8u + (lane >> 3u) * 64u, 1u);
  }
  workgroupBarrier();
  if (lane < 64u) {
    sweep_line((lane & 7u) + (lane >> 3u) * 64u, 8u);
  }
  workgroupBarrier();
  if (lane < 64u) {
    sweep_line(lane, 64u);
  }
  workgroupBarrier();
  for (var cell = lane; cell < 512u; cell += 128u) {
    let m = manhattan[cell];
    // At the centre the boundary is intentionally not clamped: doing so here
    // and again after the point correction makes an unnecessarily loose bound.
    let radius_adjustment = max(0.0, length((owned.voxel_high.xyz - owned.voxel_low.xyz) * 0.0625) - voxel_size * 0.8660255);
    let bound = max(0.0, gi_local_distance_lower_bound(m, voxel_size, 0.0, GI_FAR) - radius_adjustment);
    field[field_brick * 512u + cell] = select(bound, GI_FAR, m == 64u);
  }
}

struct GiNodeRange {
  start: u32,
  count: u32,
  reserved: vec2u,
}
@group(1) @binding(3) var<uniform> node_range: GiNodeRange;
@group(1) @binding(4) var<storage, read> node_order: array<u32>;
@compute @workgroup_size(128)
fn reduce_nodes(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= node_range.count) {
    return;
  }
  let index = node_order[node_range.start + id.x];
  let node = nodes[index];
  if (node.link.w != GI_INVALID) {
    nodes[index].coverage.y = bricks[node.link.w].product.x;
  } else {
    let left = nodes[node.link.x].coverage.y;
    let right = nodes[node.link.y].coverage.y;
    var kind = max(left, right);
    if (left == GI_EMPTY && right == GI_EMPTY && node.coverage.x == 0u) {
      kind = GI_UNKNOWN;
    }
    nodes[index].coverage.y = kind;
  }
}

@group(1) @binding(5) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(1) @binding(6) var<storage, read_write> scene_bounds: array<vec4f>;
var<workgroup> scene_low: array<vec3f, 128>;
var<workgroup> scene_high: array<vec3f, 128>;
var<workgroup> scene_bad: array<u32, 128>;
@compute @workgroup_size(128)
fn build_scene_bounds(@builtin(local_invocation_index) lane: u32) {
  var low = vec3f(GI_FAR);
  var high = vec3f(-GI_FAR);
  var bad = 0u;
  for (var i = lane; i < grid.flags.z; i += 128u) {
    let instance = instances[i];
    if ((instance.flags & ${GPU_INSTANCE_FLAGS.Active}u) == 0u) {
      continue;
    }
    // M1 cannot certify deformed/pending source bounds as an exterior proof.
    if (instance.dynamic_revision != 0u || (instance.flags & ${GPU_INSTANCE_FLAGS.GeometryPending}u) != 0u) {
      bad = 1u;
    }
    let model = eengine_instance_current_object_to_world(instance);
    for (var c = 0u; c < 8u; c++) {
      let p = vec3f(select(instance.bounds_min.x, instance.bounds_max.x, (c & 1u) != 0u),
        select(instance.bounds_min.y, instance.bounds_max.y, (c & 2u) != 0u),
        select(instance.bounds_min.z, instance.bounds_max.z, (c & 4u) != 0u));
      let world = (model * vec4f(p, 1.0)).xyz;
      let scale = abs(model[0].xyz * p.x) + abs(model[1].xyz * p.y) + abs(model[2].xyz * p.z) + abs(model[3].xyz);
      let error = max(vec3f(1.0), scale) * 0.00001;
      if (!gi_query_finite(world) || !gi_query_finite(error)) {
        bad = 1u;
      }
      low = min(low, world - error);
      high = max(high, world + error);
    }
  }
  scene_low[lane] = low;
  scene_high[lane] = high;
  scene_bad[lane] = bad;
  workgroupBarrier();
  for (var stride = 64u; stride != 0u; stride >>= 1u) {
    if (lane < stride) {
      scene_low[lane] = min(scene_low[lane], scene_low[lane + stride]);
      scene_high[lane] = max(scene_high[lane], scene_high[lane + stride]);
      scene_bad[lane] |= scene_bad[lane + stride];
    }
    workgroupBarrier();
  }
  if (lane == 0u) {
    scene_bounds[0] = vec4f(scene_low[0], select(0.0, 1.0, scene_bad[0] == 0u));
    scene_bounds[1] = vec4f(scene_high[0], 0.0);
  }
}
`;

export const GI_HYBRID_QUERY_WGSL = /* wgsl */ `
${GI_QUERY_ABI_WGSL}
${GI_QUERY_GRID}

struct GiBatchParams {
  work: vec4u,                // rays, queue capacity, steps per pass, reserved
  epoch: vec4u,               // device, origin, lighting, environment
  capture: vec4u,             // geometry, material, screen camera, batch revision
}
@group(0) @binding(0) var<uniform> grid: GiGridParams;
@group(0) @binding(1) var<storage, read> nodes: array<GiQueryNode>;
@group(0) @binding(2) var<storage, read> bricks: array<GiQueryBrick>;
@group(0) @binding(3) var<storage, read> masks: array<u32>;
@group(0) @binding(4) var<storage, read> field: array<f32>;
@group(0) @binding(5) var<storage, read> scene_bounds: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> diagnostics: array<atomic<u32>>;
@group(1) @binding(0) var<uniform> batch: GiBatchParams;
@group(1) @binding(1) var<storage, read_write> states: array<GiQueryState>;
@group(1) @binding(2) var<storage, read> inputs: array<GiQueryInput>;
@group(1) @binding(3) var<storage, read> queue_in: array<u32>;
@group(1) @binding(4) var<storage, read_write> queue_out: array<atomic<u32>>;

fn gi_span(origin: vec3f, direction: vec3f, low: vec3f, high: vec3f) -> vec2f {
  var span = vec2f(-GI_FAR, GI_FAR);
  for (var axis = 0u; axis < 3u; axis++) {
    let d = direction[axis];
    if (d == 0.0) {
      // Half-open ownership at a shared world/grid boundary. Both meshes' closed
      // surface envelopes include the face, but just one slab owns traversal.
      if (origin[axis] < low[axis] || origin[axis] >= high[axis]) {
        return vec2f(GI_FAR, -GI_FAR);
      }
    } else {
      let a = (low[axis] - origin[axis]) / d;
      let b = (high[axis] - origin[axis]) / d;
      span.x = max(span.x, min(a, b));
      span.y = min(span.y, max(a, b));
    }
  }
  return span;
}

struct GiSpatialInterval {
  brick: u32,
  level: u32,
  end: f32,
  empty: bool,
  visits: u32,
}
// Traverse the bounded threaded brick hierarchy. Finest covered slab owns the
// interval, even if Unknown. A later finer slab cuts the coarse interval so
// rays arriving from outside can return to a fine layer without skipping it.
fn gi_spatial_interval(ray: GiQueryInput, t: f32, end: f32) -> GiSpatialInterval {
  var answer = GiSpatialInterval(GI_INVALID, GI_INVALID, end, false, 0u);
  var earlier_entry = end;
  for (var level = 0u; level < grid.counts.z; level++) {
    var index = grid.roots[level / 4u][level & 3u];
    var next_entry = end;
    loop {
      if (index == GI_INVALID) {
        break;
      }
      let node = nodes[index];
      answer.visits++;
      let span = gi_span(ray.origin.xyz, ray.direction.xyz, node.low.xyz, node.high.xyz);
      if (span.y <= t || span.x > earlier_entry || span.x >= span.y) {
        index = node.link.z;
        continue;
      }
      if (node.link.w != GI_INVALID || (node.coverage.x != 0u && node.coverage.y == GI_EMPTY)) {
        if (span.x <= t) {
          answer.brick = node.link.w;
          answer.level = level;
          answer.end = min(earlier_entry, min(end, span.y));
          answer.empty = node.coverage.y == GI_EMPTY;
          return answer;
        }
        next_entry = min(next_entry, span.x);
        index = node.link.z;
      } else {
        index = node.link.x;
      }
    }
    earlier_entry = min(earlier_entry, next_entry);
  }
  answer.end = earlier_entry;
  return answer;
}

fn gi_crossing(origin: f32, d: f32, low: f32, high: f32, edge: u32) -> f32 {
  return (gi_edge(low, high, edge) - origin) / d;
}
// Amanatides/Woo per-axis crossing times, re-anchored in each brick. Use the
// same t expression to choose the entered voxel and to end its interval.
// This advances all exact ties and does not add an epsilon to skip a sliver.
fn gi_entered_axis(origin: f32, d: f32, t: f32, low: f32, high: f32) -> u32 {
  if (d == 0.0) {
    return u32(clamp(floor((origin - low) / (high - low) * 8.0), 0.0, 7.0));
  }
  var begin = 0u;
  var end = 8u;
  while (end - begin > 1u) {
    let middle = (begin + end) / 2u;
    let crossing = gi_crossing(origin, d, low, high, middle);
    if (select((t < crossing), (t >= crossing), d > 0.0)) {
      begin = middle;
    }
    else {
      end = middle;
    }
  }
  return begin;
}
fn gi_entered_cell(ray: GiQueryInput, t: f32, low: vec3f, high: vec3f) -> vec3u {
  return vec3u(gi_entered_axis(ray.origin.x, ray.direction.x, t, low.x, high.x),
    gi_entered_axis(ray.origin.y, ray.direction.y, t, low.y, high.y),
    gi_entered_axis(ray.origin.z, ray.direction.z, t, low.z, high.z));
}
fn gi_cell_exit(ray: GiQueryInput, low: vec3f, high: vec3f, coord: vec3u, end: f32) -> f32 {
  var result = end;
  for (var axis = 0u; axis < 3u; axis++) {
    let d = ray.direction[axis];
    if (d != 0.0) {
      let edge = coord[axis] + select(0u, 1u, d > 0.0);
      result = min(result, gi_crossing(ray.origin[axis], d, low[axis], high[axis], edge));
    }
  }
  return result;
}
fn gi_queue(index: u32) {
  let at = atomicAdd(&queue_out[0], 1u);
  if (at >= batch.work.y) {
    atomicStore(&queue_out[1], 1u);
  }
  else {
    atomicStore(&queue_out[at + ${ABI.queueHeaderWords}u], index);
  }
}
fn gi_queue_exact(index: u32) {
  let at = atomicAdd(&queue_out[2], 1u);
  if (at >= batch.work.y) {
    atomicStore(&queue_out[1], 1u);
  }
  else {
    atomicStore(&queue_out[${ABI.queueHeaderWords}u + batch.work.y + at], index);
  }
}
fn gi_set_status(state: ptr<function, GiQueryState>, status: u32, t: f32) {
  (*state).result = vec4u(status, GI_INVALID, GI_INVALID, 0u);
  (*state).hit = vec4u(bitcast<u32>(t), 0u, 0u, 0u);
}

@compute @workgroup_size(64)
fn start(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= batch.work.x) {
    return;
  }
  var state: GiQueryState;
  state.ray = inputs[id.x];
  state.cursor = vec4u(bitcast<u32>(state.ray.origin.w), GI_INVALID, GI_INVALID, 0u);
  let ray = state.ray;
  let checked_direction = length(ray.direction.xyz);
  if (!gi_query_finite(ray.origin.xyz) || !gi_query_finite(ray.direction.xyz) ||
      !gi_query_finite(vec3f(ray.origin.w, ray.direction.w, checked_direction)) ||
      checked_direction <= 0.0 || ray.origin.w < 0.0 || ray.direction.w < ray.origin.w ||
      (ray.self_hit.z != 0u && (!gi_query_finite(vec3f(bitcast<f32>(ray.self_hit.y))) || ray.self_hit.x > 1u ||
        bitcast<f32>(ray.self_hit.y) < 0.0))) {
    gi_set_status(&state, GI_FAULT, 0.0);
  } else if (ray.self_hit.w == 1u && ray.direction.w == ray.origin.w) {
    gi_set_status(&state, GI_PENDING, ray.origin.w);
  } else {
    gi_set_status(&state, GI_BUDGET, ray.origin.w);
    gi_queue(id.x);
  }
  states[id.x] = state;
}

@compute @workgroup_size(64)
fn resume(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= batch.work.x) {
    return;
  }
  let state = states[id.x];
  if (state.result.x == GI_BUDGET) {
    gi_queue(id.x);
  }
}

@compute @workgroup_size(64)
fn walk(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= queue_in[0] || queue_in[1] != 0u) {
    return;
  }
  let index = queue_in[id.x + ${ABI.queueHeaderWords}u];
  var state = states[index];
  let ray = state.ray;
  let end = ray.direction.w;
  var t = bitcast<f32>(state.cursor.x);
  var walks = 0u;
  var visits = 0u;
  var reads = 0u;
  var skipped = 0u;
  var interval = GiSpatialInterval(GI_INVALID, GI_INVALID, t, false, 0u);
  for (var step = 0u; step < batch.work.z; step++) {
    if (t >= end) {
      gi_set_status(&state, GI_MISS, end);
      break;
    }
    if (t >= interval.end) {
      interval = gi_spatial_interval(ray, t, end);
      visits += interval.visits;
    }
    if (interval.level == GI_INVALID) {
      // Complete transformed bounds of every active instance can certify a
      // finite uncovered segment. Without that proof it is outside/Unknown.
      let low = scene_bounds[0];
      let high = scene_bounds[1];
      let error = max(vec3f(1.0), abs(ray.origin.xyz) + abs(ray.direction.xyz * end)) * 0.00001;
      // See gi_exterior_segment: no closed-boundary point is certified empty.
      if (low.w != 0.0 && (any(low.xyz > high.xyz) ||
          gi_exterior_segment(ray, t, interval.end, low.xyz - error, high.xyz + error))) {
        t = interval.end;
        continue;
      } else {
        gi_set_status(&state, GI_OUTSIDE, t);
      }
      break;
    }
    if (interval.empty) {
      t = interval.end;
      continue;
    }
    let brick = bricks[interval.brick];
    switch brick.product.x {
      case GI_UNKNOWN, GI_NOT_BUILT: {
        gi_set_status(&state, GI_MISSING, t);
      }
      case GI_OLD: {
        gi_set_status(&state, GI_STALE, t);
      }
      case GI_BAD: {
        gi_set_status(&state, GI_FAULT, t);
      }
      default: {}
    }
    if (state.result.x != GI_BUDGET) {
      break;
    }
    let node = nodes[brick.product.w];
    let low = node.voxel_low.xyz;
    let high = node.voxel_high.xyz;
    let coord = gi_entered_cell(ray, t, low, high);
    let cell = gi_cell_index(coord);
    let mask = brick.product.y * GI_MASK_WORDS;
    let quadrant = coord / vec3u(4u);
    let octant = quadrant.x + 2u * quadrant.y + 4u * quadrant.z;
    if ((masks[mask + 32u] & (1u << octant)) == 0u) {
      let next = gi_cell_exit(ray, low, high, quadrant * 4u + select(vec3u(0u), vec3u(3u), ray.direction.xyz > vec3f(0.0)), interval.end);
      if (!(next > t)) {
        gi_set_status(&state, GI_FAULT, t);
        break;
      }
      t = next;
      continue;
    }
    let exit = gi_cell_exit(ray, low, high, coord, interval.end);
    if (!(exit > t)) {
      gi_set_status(&state, GI_FAULT, t);
      break;
    }
    walks++;
    let cell_bit = 1u << (cell & 31u);
    if ((masks[mask + cell / 32u] & cell_bit) != 0u) {
      state.cursor = vec4u(bitcast<u32>(t), brick.address.x, brick.address.y * 512u + cell, bitcast<u32>(exit));
      let exception = (masks[mask + 16u + cell / 32u] & cell_bit) != 0u;
      state.result = vec4u(select(GI_CELL, GI_EXACT_CELL, exception), GI_INVALID, GI_INVALID, 0u);
      state.hit = vec4u(bitcast<u32>(exit), 0u, 0u, bitcast<u32>(GI_FAR));
      state.ray.self_hit.w = 0u;
      gi_queue(index);
      if (exception) {
        gi_queue_exact(index);
      }
      break;
    }

    var advance = exit;
    if (grid.flags.x != 0u) {
      reads++;
      let point = ray.origin.xyz + ray.direction.xyz * t;
      let scale = max(vec3f(1.0), abs(ray.origin.xyz) + abs(ray.direction.xyz * t) + abs(low) + abs(high));
      let roundoff = length(scale) * 0.000003814697265625;
      let safe = gi_point_bound(field[brick.product.y * 512u + cell], point, low, high, coord, roundoff);
      let speed = length(ray.direction.xyz) * 1.000001;
      let jump = min(interval.end, t + safe / speed);
      if (jump > exit) {
        // Count actually bypassed intervals with the original DDA crossing
        // times, including tied edges and corners. Only diagnostic lanes pay it.
        advance = jump;
        if (grid.flags.y != 0u) {
          var crossing = exit;
          while (crossing < jump) {
            let passed = gi_entered_cell(ray, crossing, low, high);
            let next = gi_cell_exit(ray, low, high, passed, interval.end);
            if (next <= crossing || next > jump) {
              break;
            }
            skipped++;
            crossing = next;
          }
        }
      }
    }
    t = advance;
  }
  if (state.result.x == GI_BUDGET) {
    state.cursor.x = bitcast<u32>(t);
    if (t >= end) {
      gi_set_status(&state, GI_MISS, end);
    }
    else {
      gi_set_status(&state, GI_BUDGET, t);
      gi_queue(index);
    }
  }
  states[index] = state;
  if (grid.flags.y != 0u) {
    atomicAdd(&diagnostics[2], reads);
    atomicAdd(&diagnostics[3], walks);
    atomicAdd(&diagnostics[4], skipped);
    atomicAdd(&diagnostics[5], visits);
  }
}

fn gi_exterior_segment(ray: GiQueryInput, t: f32, end: f32, low: vec3f, high: vec3f) -> bool {
  var near = t;
  var far = end;
  for (var axis = 0u; axis < 3u; axis++) {
    let d = ray.direction[axis];
    if (d == 0.0) {
      if (ray.origin[axis] < low[axis] || ray.origin[axis] > high[axis]) {
        return true;
      }
    } else {
      let a = (low[axis] - ray.origin[axis]) / d;
      let b = (high[axis] - ray.origin[axis]) / d;
      near = max(near, min(a, b));
      far = min(far, max(a, b));
      if (near > far) {
        return true;
      }
    }
  }
  return false;
}

@group(2) @binding(0) var<uniform> window: GiWindowParams;
@group(2) @binding(1) var<storage, read> geometry: array<u32>;
@group(2) @binding(2) var<storage, read> attributes: array<vec4u>;
@group(2) @binding(3) var<storage, read> fragments: array<vec4u>;
@group(2) @binding(4) var<storage, read> identities: array<vec4u>;
@group(2) @binding(5) var<storage, read> assignments: array<vec4u>;
@group(2) @binding(6) var<storage, read> catalog: array<vec4u>;
@compute @workgroup_size(64)
fn resolve_cell(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= queue_in[0] || queue_in[1] != 0u) {
    return;
  }
  let index = queue_in[id.x + ${ABI.queueHeaderWords}u];
  var state = states[index];
  if ((state.result.x != GI_CELL && state.result.x != GI_EXACT_CELL) || state.cursor.y != window.range.x) {
    return;
  }
  let cell = state.cursor.z;
  let at = ${VOXEL.headerWords}u + cell * ${VOXEL.cellWords}u;
  let count = geometry[at];
  let enter = bitcast<f32>(state.cursor.x);
  let exit = bitcast<f32>(state.cursor.w);
  if (geometry[4] != window.range.w) {
    gi_set_status(&state, GI_STALE, enter);
  }
  else if (count == 0u) {
    gi_set_status(&state, GI_FAULT, enter);
  }
  else if (geometry[at + ${VOXEL.cell.kind / 4}u] == 2u) {
    let accepted = state.result.y != GI_INVALID;
    if (grid.flags.y != 0u) {
      atomicAdd(&diagnostics[6], 1u);
      atomicAdd(&diagnostics[7], state.ray.self_hit.w);
    }
    if (state.ray.self_hit.w != count) {
      gi_set_status(&state, GI_FAULT, enter);
    }
    else if (bitcast<f32>(state.hit.w) <= bitcast<f32>(state.hit.x)) {
      gi_set_status(&state, GI_MISSING, enter);
    }
    else if (accepted) {
      state.result.x = GI_EXACT_HIT;
    }
    else {
      gi_set_status(&state, GI_BUDGET, exit);
    }
  } else if (count == 1u) {
    let plane = bitcast<vec4f>(attributes[cell * 4u + 3u]);
    let denom = dot(plane.xyz, state.ray.direction.xyz);
    let fragment = geometry[at + ${VOXEL.cell.fragmentOffset / 4}u];
    let locator = fragments[fragment * 2u];
    let assignment = assignments[locator.x / 128u];
    let geometry_id = vec4u(catalog[4u + assignment.y * 4u].xyz, locator.y);
    if (denom < 0.0) {
      let t = -(dot(plane.xyz, state.ray.origin.xyz) + plane.w) / denom;
      if (t >= enter && t <= exit && !gi_query_self(state.ray, identities[assignment.x], geometry_id, 0u, t)) {
        state.result = vec4u(GI_VOXEL_HIT, fragment, GI_INVALID, 0u);
        state.hit = vec4u(bitcast<u32>(t), fragments[fragment * 2u + 1u].xy, 0u);
      }
    }
    if (state.result.x == GI_CELL) {
      gi_set_status(&state, GI_BUDGET, exit);
    }
  } else {
    gi_set_status(&state, GI_FAULT, enter);
  }
  if (state.result.x == GI_BUDGET) {
    state.cursor.x = bitcast<u32>(exit);
    if (exit >= state.ray.direction.w) {
      gi_set_status(&state, GI_MISS, exit);
    }
  }
  state.ray.self_hit.w = 0u;
  states[index] = state;
}

@compute @workgroup_size(64)
fn continue_rays(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= queue_in[0] || queue_in[1] != 0u) {
    return;
  }
  let index = queue_in[id.x + ${ABI.queueHeaderWords}u];
  if (states[index].result.x == GI_BUDGET) {
    gi_queue(index);
  }
}

@compute @workgroup_size(64)
fn finish(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= batch.work.x) {
    return;
  }
  if (atomicLoad(&diagnostics[0]) != 0u) {
    var state = states[id.x];
    gi_set_status(&state, GI_OVERFLOW, bitcast<f32>(state.cursor.x));
    states[id.x] = state;
  } else if (states[id.x].result.x == GI_CELL || states[id.x].result.x == GI_EXACT_CELL) {
    var state = states[id.x];
    gi_set_status(&state, GI_FAULT, bitcast<f32>(state.cursor.x));
    states[id.x] = state;
  }
}
`;

export const GI_QUERY_INDIRECT_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> queue: array<u32>;
@group(0) @binding(1) var<storage, read_write> args: array<u32>;
@group(0) @binding(2) var<storage, read_write> cohort: array<atomic<u32>>;
@compute @workgroup_size(1)
fn indirect() {
  if (queue[1] != 0u) {
    atomicOr(&cohort[0], 1u);
  }
  args[0] = select((queue[0] + 63u) / 64u, 0u, queue[1] != 0u);
  args[1] = 1u;
  args[2] = 1u;
  args[3] = select((queue[2] + 63u) / 64u, 0u, queue[1] != 0u);
  args[4] = 1u;
  args[5] = 1u;
}
`;
