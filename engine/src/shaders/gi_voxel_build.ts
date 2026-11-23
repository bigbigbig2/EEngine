import { worldRaySourceWgsl } from "./world_ray_geometry.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { VIRTUAL_TEXTURE_FEEDBACK_WGSL } from "./virtual_texture.js";
import { GI_WORLD_STORE_ABI as STORE, GI_WORLD_STORE_WGSL } from "../render/gi/v3/GiV3Abi.js";
import { GI_RESIDENCY_CONTROL } from "./gi_world_residency.js";

/** PORT: Solstice 7f12a9e7, MIT. voxelize_triangle/clip_span projection,
 * widened row edges, plane spread and bounded column scan retained.
 * See gi_voxel-LICENSE.txt. Coverage is deterministic, not stochastic MASK. */
export const GI_VOXEL_SCAN_WGSL = /* wgsl */ `
fn clip_span(span: vec2f, slope: f32, offset: f32) -> vec2f {
  if (slope > 0.0) {
    return vec2f(max(span.x, -offset / slope), span.y);
  }
  if (slope < 0.0) {
    return vec2f(span.x, min(span.y, -offset / slope));
  }
  return select(vec2f(1.0, 0.0), span, offset >= 0.0);
}

struct Fragment {
  valid: bool,
  bary: vec2f,
  area: f32,
  // Bounds of the clipped polygon (same units as the inputs; GI world V4 unit B).
  low: vec3f,
  high: vec3f,
}

// Clip in barycentric coordinates. The centroid is inside the actual fragment,
// including narrow slivers whose voxel centre is outside the triangle.
fn voxel_fragment(a: vec3f, b: vec3f, c: vec3f, cell: vec3f) -> Fragment {
  var first: array<vec3f, 12>;
  var second: array<vec3f, 12>;
  first[0] = vec3f(1.0, 0.0, 0.0);
  first[1] = vec3f(0.0, 1.0, 0.0);
  first[2] = vec3f(0.0, 0.0, 1.0);
  var count = 3u;
  for (var plane = 0u; plane < 6u; plane++) {
    if (count == 0u) {
      break;
    }
    let axis = plane / 2u;
    let upper = (plane & 1u) != 0u;
    let boundary = cell[axis] + select(-0.00001, 1.00001, upper);
    var written = 0u;
    var prior = first[count - 1u];
    var prior_value = dot(prior, vec3f(a[axis], b[axis], c[axis])) - boundary;
    var prior_inside = select(prior_value >= 0.0, prior_value <= 0.0, upper);
    for (var i = 0u; i < count; i++) {
      let current = first[i];
      let value = dot(current, vec3f(a[axis], b[axis], c[axis])) - boundary;
      let inside = select(value >= 0.0, value <= 0.0, upper);
      if (inside != prior_inside) {
        if (written >= 12u) {
          return Fragment(false, vec2f(0.0), 0.0, vec3f(0.0), vec3f(0.0));
        }
        second[written] = mix(prior, current, prior_value / (prior_value - value));
        written++;
      }
      if (inside) {
        if (written >= 12u) {
          return Fragment(false, vec2f(0.0), 0.0, vec3f(0.0), vec3f(0.0));
        }
        second[written] = current;
        written++;
      }
      prior = current;
      prior_value = value;
      prior_inside = inside;
    }
    count = written;
    first = second;
  }
  if (count < 3u) {
    return Fragment(false, vec2f(0.0), 0.0, vec3f(0.0), vec3f(0.0));
  }
  var bary = vec3f(0.0);
  var area = 0.0;
  for (var i = 0u; i < count; i++) {
    bary += first[i];
  }
  bary /= f32(count);
  let origin = a * first[0].x + b * first[0].y + c * first[0].z;
  var low = origin;
  var high = origin;
  for (var i = 1u; i < count; i++) {
    let p = a * first[i].x + b * first[i].y + c * first[i].z;
    low = min(low, p);
    high = max(high, p);
    if (i + 1u < count) {
      let q = a * first[i + 1u].x + b * first[i + 1u].y + c * first[i + 1u].z;
      area += length(cross(p - origin, q - origin)) * 0.5;
    }
  }
  return Fragment(true, bary.yz, area, low, high);
}
`;

/** Triangle/brick coverage in brick-local voxel units [0, 8). The caller supplies
 * gi_cover_cell(cell, candidate, flags, area) (area: the triangle's area inside the
 * cell, voxel units squared). The independent CPU reference composes this
 * exact text with its own cover hook (engine/tests/oracle/reference/gi-v3-coverage.mjs).
 *
 * Coverage rule (W6 S5): a cell is covered when the triangle overlaps it with positive
 * area. Two tie-breaks keep surfaces on voxel boundaries from thickening the world
 * (closed-box coverage put a boundary-aligned plane into both neighbouring layers and
 * let every edge on a boundary reach one cell further, which over-occluded the sky by
 * a voxel on each side):
 *   - a plane lying on a cell boundary along its normal axis covers only the cell
 *     behind it (inside the solid, opposite its geometric normal from the winding).
 *     Covering the cell in front put surface voxels into the air, where grazing rays
 *     from the same surface hit them (sunlit floor read as its own bounce). The two
 *     faces of a slab one voxel thick then share a cell; the resolve keeps both sides
 *     as a two-sided voxel (W6 S5b);
 *   - cells the triangle only touches along an edge or vertex are not covered (the
 *     fragment is a sliver of the clip tolerance). Small triangles keep touching cells:
 *     the sliver test is relative to the triangle area. */
export const GI_VOXEL_TRIANGLE_SCAN_WGSL = /* wgsl */ `
fn scan_triangle(a: vec3f, b: vec3f, c: vec3f, candidate: u32, flags: u32) {
  let face = cross(b - a, c - a);
  let absolute = abs(face);
  var u = 0u;
  var v = 1u;
  var w = 2u;
  if (absolute.x >= absolute.y && absolute.x >= absolute.z) {
    u = 1u;
    v = 2u;
    w = 0u;
  } else if (absolute.y >= absolute.z) {
    u = 0u;
    v = 2u;
    w = 1u;
  }
  // Exact zero area has no surface measure. Near-degenerate nonzero faces are
  // not discarded by the donor's fixed 1e-8 threshold.
  if (absolute[w] == 0.0 || !all(abs(face) < vec3f(3.402823e38))) {
    return;
  }
  let aa = vec2f(a[u], a[v]);
  let bb = vec2f(b[u], b[v]);
  let cc = vec2f(c[u], c[v]);
  let low = clamp(floor(min(min(aa, bb), cc) - 0.00001), vec2f(0.0), vec2f(7.0));
  let high = clamp(floor(max(max(aa, bb), cc) + 0.00001), vec2f(0.0), vec2f(7.0));
  let orientation = select(-1.0, 1.0, (bb.x - aa.x) * (cc.y - aa.y) - (bb.y - aa.y) * (cc.x - aa.x) >= 0.0);
  let e0 = vec2f(aa.y - bb.y, bb.x - aa.x) * orientation;
  let e1 = vec2f(bb.y - cc.y, cc.x - bb.x) * orientation;
  let e2 = vec2f(cc.y - aa.y, aa.x - cc.x) * orientation;
  let bias0 = -dot(e0, aa) + (abs(e0.x) + abs(e0.y)) * 0.50001;
  let bias1 = -dot(e1, bb) + (abs(e1.x) + abs(e1.y)) * 0.50001;
  let bias2 = -dot(e2, cc) + (abs(e2.x) + abs(e2.y)) * 0.50001;
  let du = -face[u] / face[w];
  let dv = -face[v] / face[w];
  let base = a[w] - du * aa.x - dv * aa.y;
  let spread = 0.5 * (abs(du) + abs(dv));
  // A plane perpendicular to w (float noise aside) may lie on a cell boundary.
  let flat = spread < 0.00001;
  // Facing record (W6 S5b): bit 2 + 2 w + (0 positive, 1 negative) of the dominant
  // axis, so the resolve sees cells shared by opposite faces (thin closed geometry).
  let facing_flags = flags | (4u << (w * 2u + select(1u, 0u, face[w] > 0.0)));
  // Edge-only contacts are slivers of the clip tolerance (area ~1e-5 x edge length).
  let sliver = 0.0001 * min(0.5 * length(face), 1.0);
  for (var y = low.y; y <= high.y; y += 1.0) {
    let py = y + 0.5;
    var span = vec2f(low.x + 0.5, high.x + 0.5);
    span = clip_span(span, e0.x, e0.y * py + bias0);
    span = clip_span(span, e1.x, e1.y * py + bias1);
    span = clip_span(span, e2.x, e2.y * py + bias2);
    if (span.x > span.y) {
      continue;
    }
    for (var x = ceil(span.x - 0.5); x <= floor(span.y - 0.5); x += 1.0) {
      let depth = base + du * (x + 0.5) + dv * py;
      var first = max(0, i32(floor(depth - spread - 0.00001)));
      var last = min(7, i32(floor(depth + spread + 0.00001)));
      if (flat && abs(depth - round(depth)) < 0.001) {
        // On a cell boundary (within the snap tolerance): only the cell behind it.
        let behind = i32(round(depth)) - select(0, 1, face[w] > 0.0);
        first = max(first, behind);
        last = min(last, behind);
      }
      for (var z = first; z <= last; z++) {
        var coord = vec3u(0u);
        coord[u] = u32(x);
        coord[v] = u32(y);
        coord[w] = u32(z);
        // The polygon clip rejects cells the projected row spread admitted
        // without a real triangle/box intersection.
        let fragment = voxel_fragment(a, b, c, vec3f(coord));
        if (!fragment.valid || fragment.area < sliver) {
          continue;
        }
        // GI world V4 unit B: 2x2x2 sub-cells the fragment's bounds reach (bits 8-15,
        // bit x + 2y + 4z). Conservative: every point of the fragment lies in one.
        let middle = vec3f(coord) + vec3f(0.5);
        let lower = fragment.low <= middle;
        let upper = fragment.high >= middle;
        var subcells = 0u;
        for (var octant = 0u; octant < 8u; octant++) {
          let side = vec3<bool>((octant & 1u) != 0u, (octant & 2u) != 0u, (octant & 4u) != 0u);
          if (all(select(lower, upper, side))) {
            subcells |= 1u << octant;
          }
        }
        gi_cover_cell(coord.x + 8u * coord.y + 64u * coord.z, candidate, facing_flags | (subcells << 8u), fragment.area);
      }
    }
  }
}
`;

const S = STORE;

/**
 * A missing VT page must keep the brick dirty (built later, pending meanwhile),
 * never publish it with zero albedo. The native VT physical sample returns zero
 * for a miss; the cold build marks that return. WorldRay material planning
 * namespaces every declared identifier of a material program, struct fields
 * included (`hit.world_ray_gi_0_generation` once any `var generation` exists),
 * so the match accepts any prefix. A VT material without a single hooked miss
 * is rejected: a silent no-op would publish black bricks again.
 */
export function giVtMissHook(materialSource: string, virtualTextures: boolean): string {
  let hooked = 0;
  const material = materialSource.replace(
    /if hit\.(\w*generation) == 0u \{ return vec4f\(0\.0\); \}/g,
    (_text, field: string) => {
      hooked++;
      return `if hit.${field} == 0u { gi_vt_invalid = true; return vec4f(0.0); }`;
    }
  );
  if (virtualTextures && hooked === 0) {
    throw new Error("GI voxel build found no VT miss return to hook in a virtual-texture material");
  }
  return material;
}

/** Shared declarations of every cold build stage (all stages compile one module
 * per native material bin; each stage's layout lists only its used bindings). */
function buildDeclarations(materialSource: string, virtualTextures: boolean): string {
  // Reuse the authoritative VG decoder; this staged geometry path uses the real
  // GpuScene source, not the WorldRay instance wrapper at binding 4.
  const decode = worldRaySourceWgsl().replace(
    "@group(0) @binding(4) var<storage, read> instances: array<WorldRayInstance>;",
    ""
  );
  const feedback = virtualTextures ? VIRTUAL_TEXTURE_FEEDBACK_WGSL : "";
  const material = giVtMissHook(materialSource, virtualTextures);
  return /* wgsl */ `
${decode}
${GPU_INSTANCE_RECORD_WGSL}
${GI_WORLD_STORE_WGSL}
${GI_VOXEL_SCAN_WGSL}

struct GiBuildParams {
  geometry: GeometrySettings,
  counts: vec4u,     // pending capacity, segment index, residency build queue word, source generation
  offsets: vec4u,     // lookup word base, chunk owner word base, slot word base, ring count
  capacity: vec4u,   // brick capacity, chunk capacity, voxel stride words, stored faces
  scratch: vec4u,    // build list word base, cell word base, live slot word base, logical bricks per axis
  material: vec4u,   // route word base, constant word base, cold queue word base, cold capacity
  grid: vec4f,       // base voxel size, radiance scale, reserved, reserved
}

struct GiSourceBrick {
  key: vec4i,
  low: vec4f,
  high: vec4f,
  previous: vec4u,
}

struct GiRow {
  flags: u32,
  count: u32,
  offset: u32,
  state: u32,
  slot: u32,
  generation: u32,
  dirty: u32,
  reserved: u32,
}

// Build input: residency directory, rows and queue of the current source generation
@group(0) @binding(0)
var<uniform> params: GiBuildParams;

@group(0) @binding(1)
var<storage, read> source_instances: array<EEngineInstanceRecord>;

@group(0) @binding(2)
var<storage, read> directory: array<GiSourceBrick>;

@group(0) @binding(3)
var<storage, read_write> rows: array<GiRow>;

@group(0) @binding(4)
var<storage, read> assignments: array<vec4u>;

@group(0) @binding(5)
var<storage, read> source_catalog: array<vec4u>;

@group(0) @binding(6)
var<storage, read_write> m1_control: array<u32>;

@group(0) @binding(7)
var<storage, read_write> build_arguments: array<u32>;


// World store
@group(1) @binding(0)
var<storage, read_write> scratch: array<atomic<u32>>;

@group(1) @binding(1)
var<storage, read_write> store_bricks: array<u32>;

@group(1) @binding(2)
var<storage, read_write> store_voxels: array<u32>;

@group(1) @binding(3)
var<storage, read_write> control: array<atomic<u32>>;

@group(1) @binding(4)
var<storage, read> identities: array<vec4u>;

@group(1) @binding(5)
var<storage, read> material_data: array<u32>;

${feedback}

fn native_material_constant(base: u32, slot: u32) -> f32 {
  return bitcast<f32>(material_data[params.material.y + base + slot]);
}

var<private> gi_vt_invalid: bool = false;

${material}

fn route(slot: u32) -> vec4u {
  let at = params.material.x + slot * 4u;
  if (at + 3u >= params.material.y) {
    return vec4u(0u);
  }
  return vec4u(material_data[at], material_data[at + 1u], material_data[at + 2u], material_data[at + 3u]);
}

const BUILD_FAULT: u32 = 1u;
const BUILD_REJECTED: u32 = 2u;
const BUILD_TEXTURE_MISSING: u32 = 4u;
// Signature-only dirty row whose assignment digest still matches the built slot.
const BUILD_REUSE: u32 = 8u;
// GI world V4: the row left the batch while it was being built (window scroll); nothing
// of it is written.
const BUILD_STALE: u32 = 16u;
// Cross-frame build state, store scratch header (GI_WORLD_STORE_ABI.buildHeader).
const BUILD_PHASE: u32 = ${S.buildHeader.phase}u;
const BUILD_COUNT: u32 = ${S.buildHeader.count}u;
const BUILD_NEXT_ROUND: u32 = ${S.buildHeader.nextRound}u;
const BUILD_ROUNDS: u32 = ${S.buildHeader.rounds}u;
const BUILD_ROUND: u32 = ${S.buildHeader.round}u;
// Residency control word the store sets while a batch is in flight.
const RESIDENCY_BUILD_BUSY: u32 = ${GI_RESIDENCY_CONTROL.buildBusy}u;

// Reused (identical content) or stale entries write nothing.
fn entry_reused(brick: u32) -> bool {
  return (atomicLoad(&scratch[entry_word(brick, 3u)]) & (BUILD_REUSE | BUILD_STALE)) != 0u;
}

fn gi_digest(hash: u32, value: u32) -> u32 {
  return (hash ^ value) * 16777619u;
}

fn entry_word(brick: u32, word: u32) -> u32 {
  return params.scratch.x + brick * ${S.buildEntryWords}u + word;
}

fn cell_word(brick: u32, cell: u32) -> u32 {
  return params.scratch.y + (brick * 512u + cell) * ${S.buildCellWords}u;
}

fn slot_word(slot: u32, word: u32) -> u32 {
  return params.offsets.z + slot * GI_SLOT_WORDS + word;
}

fn entry_slot(brick: u32) -> u32 {
  return atomicLoad(&scratch[entry_word(brick, 1u)]);
}

fn entry_key(brick: u32) -> vec4i {
  return vec4i(
    bitcast<i32>(atomicLoad(&scratch[entry_word(brick, 4u)])),
    bitcast<i32>(atomicLoad(&scratch[entry_word(brick, 5u)])),
    bitcast<i32>(atomicLoad(&scratch[entry_word(brick, 6u)])),
    bitcast<i32>(atomicLoad(&scratch[entry_word(brick, 7u)])));
}

fn brick_voxel_size(key: vec4i) -> f32 {
  return params.grid.x * exp2(f32(key.w));
}

fn finite3(v: vec3f) -> bool {
  return gi_finite3(v);
}

fn decode_triangle(assignment: vec4u, triangle: u32) -> QueryTriangle {
  var result: QueryTriangle;
  let catalog_at = 4u + assignment.y * 4u;
  if (source_catalog[catalog_at + 1u].x != params.counts.y) {
    return result;
  }
  let local = source_catalog[catalog_at + 1u].y;
  let at = 8u + local * 28u;
  geometry = params.geometry;
  geometry.asset = product_heap[at + 7u];
  geometry.asset_reference = source_instances[assignment.x].geometry_record_index;
  geometry.cut_begin = local;
  geometry.cut_count = 1u;
  geometry.primitive_begin = product_heap[geometry.prefix_word + local];
  geometry.primitive_count = product_heap[at + 3u];
  return query_triangle(triangle);
}
`;
}

function coverageStages(): string {
  return /* wgsl */ `
fn gi_cover_cell(cell: u32, candidate: u32, flags: u32, area: f32) {
  let at = cell_word(gi_cover_brick, cell);
  atomicMin(&scratch[at], candidate);
  if (flags != 0u) {
    atomicOr(&scratch[at + 1u], flags);
  }
  // Total triangle area in the cell (geometric coverage, V4 stage 2).
  atomicAdd(&scratch[at + 2u], u32(round(min(area, 16.0) * ${S.buildAreaScale}.0)));
}

var<private> gi_cover_brick: u32;

${GI_VOXEL_TRIANGLE_SCAN_WGSL}

var<workgroup> begin_rounds: atomic<u32>;
var<workgroup> begin_state: vec4u;

// GI world V4: a batch is built over several frames. Each frame its coverage covers the
// next window of (params.grid.z) references of every brick; the frame of the last window
// also releases, allocates, resolves and publishes. A 64-brick batch in one frame cost
// 17-20 ms GPU on Sponza (the densest L0 brick has ~300 cluster references, walked in
// order by one workgroup), so walking frames stalled. While a batch is in flight the
// residency picks no new one (RESIDENCY_BUILD_BUSY) and the batch's bricks trace one
// level coarser. Indirect arguments: [0] clear (first frame), [4] coverage, [8] finish.
@compute @workgroup_size(64)
fn build_begin(@builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) {
    atomicStore(&begin_rounds, 1u);
    begin_state = vec4u(atomicLoad(&scratch[BUILD_PHASE]), atomicLoad(&scratch[BUILD_COUNT]),
      atomicLoad(&scratch[BUILD_NEXT_ROUND]), atomicLoad(&scratch[BUILD_ROUNDS]));
  }
  let state = workgroupUniformLoad(&begin_state);
  let window = max(bitcast<u32>(params.grid.z), 1u);
  let starting = state.x == 0u;
  let published = m1_control[4] == params.counts.w && m1_control[0] == 0u;
  let count = select(state.y, select(0u, min(m1_control[6], params.counts.x), published), starting);
  if (starting && lane < count) {
    let at = params.counts.z + lane * 4u;
    let row = m1_control[at];
    let key = directory[row].key;
    let slot = m1_control[at + 1u];
    let generation = m1_control[at + 2u];
    let dirty = m1_control[at + 3u];
    // Content digest of the complete ordered assignment: instance slot and the
    // full cluster identity (Product slot, generation, asset reference, cluster).
    let source_row = rows[row];
    var digest = 2166136261u;
    for (var reference = source_row.offset; reference < source_row.offset + source_row.count; reference++) {
      let assignment = assignments[reference];
      let identity = source_catalog[4u + assignment.y * 4u];
      digest = gi_digest(gi_digest(gi_digest(gi_digest(gi_digest(digest, assignment.x), identity.x), identity.y),
        identity.z), identity.w);
    }
    var reuse = false;
    if (dirty == 4u && slot < params.capacity.x) {
      reuse = store_bricks[slot_word(slot, GI_SLOT_STATE)] == GI_SLOT_BUILT &&
        store_bricks[slot_word(slot, GI_SLOT_GENERATION)] == generation &&
        store_bricks[slot_word(slot, GI_SLOT_FLAGS)] == digest &&
        store_bricks[slot_word(slot, GI_SLOT_KEY)] == bitcast<u32>(key.x) &&
        store_bricks[slot_word(slot, GI_SLOT_KEY + 1u)] == bitcast<u32>(key.y) &&
        store_bricks[slot_word(slot, GI_SLOT_KEY + 2u)] == bitcast<u32>(key.z) &&
        store_bricks[slot_word(slot, GI_SLOT_KEY + 3u)] == bitcast<u32>(key.w);
    }
    atomicStore(&scratch[entry_word(lane, 0u)], row);
    atomicStore(&scratch[entry_word(lane, 1u)], slot);
    atomicStore(&scratch[entry_word(lane, 2u)], generation);
    atomicStore(&scratch[entry_word(lane, 3u)], select(0u, BUILD_REUSE, reuse));
    atomicStore(&scratch[entry_word(lane, 8u)], dirty);
    atomicStore(&scratch[entry_word(lane, 9u)], digest);
    atomicStore(&scratch[entry_word(lane, 4u)], bitcast<u32>(key.x));
    atomicStore(&scratch[entry_word(lane, 5u)], bitcast<u32>(key.y));
    atomicStore(&scratch[entry_word(lane, 6u)], bitcast<u32>(key.z));
    atomicStore(&scratch[entry_word(lane, 7u)], bitcast<u32>(key.w));
    if (!reuse) {
      atomicMax(&begin_rounds, (source_row.count + window - 1u) / window);
    }
  }
  workgroupBarrier();
  let rounds = select(state.w, max(atomicLoad(&begin_rounds), 1u), starting);
  let round = select(state.z, 0u, starting);
  let last = round + 1u >= rounds;
  // Last frame: an entry whose row was scrolled out (new generation or slot) is stale.
  if (last && lane < count) {
    let row = rows[atomicLoad(&scratch[entry_word(lane, 0u)])];
    if (row.state != 2u || row.slot != atomicLoad(&scratch[entry_word(lane, 1u)]) ||
        row.generation != atomicLoad(&scratch[entry_word(lane, 2u)])) {
      atomicOr(&scratch[entry_word(lane, 3u)], BUILD_STALE);
    }
  }
  if (lane == 0u) {
    let building = count > 0u;
    let first = starting && building;
    build_arguments[0] = select(0u, count, first);
    build_arguments[1] = 1u;
    build_arguments[2] = 1u;
    build_arguments[3] = 0u;
    build_arguments[4] = select(0u, count, building);
    build_arguments[5] = 1u;
    build_arguments[6] = 1u;
    build_arguments[7] = 0u;
    build_arguments[8] = select(0u, count, building && last);
    build_arguments[9] = 1u;
    build_arguments[10] = 1u;
    build_arguments[11] = 0u;
    let in_flight = building && !last;
    atomicStore(&scratch[BUILD_ROUND], round);
    atomicStore(&scratch[BUILD_PHASE], select(0u, 1u, in_flight));
    atomicStore(&scratch[BUILD_COUNT], select(0u, count, in_flight));
    atomicStore(&scratch[BUILD_NEXT_ROUND], round + 1u);
    atomicStore(&scratch[BUILD_ROUNDS], rounds);
    m1_control[RESIDENCY_BUILD_BUSY] = select(0u, 1u, in_flight);
  }
}

@compute @workgroup_size(128)
fn build_clear(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (entry_reused(group.x)) {
    return;
  }
  for (var cell = lane; cell < 512u; cell += 128u) {
    let at = cell_word(group.x, cell);
    atomicStore(&scratch[at], GI_INVALID);
    atomicStore(&scratch[at + 1u], 0u);
    atomicStore(&scratch[at + 2u], 0u);
  }
}

// One immutable source segment per dispatch; lanes stride the cluster triangles.
@compute @workgroup_size(128)
fn build_coverage(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let brick = group.x;
  let row = rows[atomicLoad(&scratch[entry_word(brick, 0u)])];
  if (row.state != 2u || entry_reused(brick)) {
    return;
  }
  gi_cover_brick = brick;
  let key = entry_key(brick);
  let h = brick_voxel_size(key);
  let low = vec3f(key.xyz) * (8.0 * h);
  // This frame's window of the brick's references (GI world V4 cross-frame build).
  let window = max(bitcast<u32>(params.grid.z), 1u);
  let first = row.offset + min(atomicLoad(&scratch[BUILD_ROUND]) * window, row.count);
  let end = min(first + window, row.offset + row.count);
  for (var reference = first; reference < end; reference++) {
    let assignment = assignments[reference];
    if (assignment.z != params.counts.w) {
      atomicOr(&scratch[entry_word(brick, 3u)], BUILD_FAULT);
      continue;
    }
    let catalog_at = 4u + assignment.y * 4u;
    if (source_catalog[catalog_at + 1u].x != params.counts.y) {
      continue;
    }
    if (reference > 0x01ffffffu) {
      atomicOr(&scratch[entry_word(brick, 3u)], BUILD_FAULT);
      return;
    }
    let local = source_catalog[catalog_at + 1u].y;
    let at = 8u + local * 28u;
    let instance = source_instances[assignment.x];
    let model = eengine_instance_current_object_to_world(instance);
    geometry = params.geometry;
    geometry.asset = product_heap[at + 7u];
    geometry.asset_reference = instance.geometry_record_index;
    geometry.cut_begin = local;
    geometry.cut_count = 1u;
    geometry.primitive_begin = product_heap[geometry.prefix_word + local];
    geometry.primitive_count = product_heap[at + 3u];
    if (geometry.primitive_count > 128u) {
      atomicOr(&scratch[entry_word(brick, 3u)], BUILD_FAULT);
      continue;
    }
    let material = route(instance.material_handle);
    // bit0: an opaque fragment covers the cell; bit1: two-sided instance.
    let flags = select(0u, 1u, material.w == 1u) | select(0u, 2u, (instance.flags & 16u) != 0u);
    for (var triangle_index = lane; triangle_index < geometry.primitive_count; triangle_index += 128u) {
      let triangle = query_triangle(triangle_index);
      if (!triangle.valid) {
        atomicOr(&scratch[entry_word(brick, 3u)], BUILD_FAULT);
        continue;
      }
      let a = ((model * vec4f(triangle.p0, 1.0)).xyz - low) / h;
      let b = ((model * vec4f(triangle.p1, 1.0)).xyz - low) / h;
      let c = ((model * vec4f(triangle.p2, 1.0)).xyz - low) / h;
      scan_triangle(a, b, c, reference * 128u + triangle_index, flags);
    }
  }
}
`;
}

function allocationStages(): string {
  return /* wgsl */ `
fn push_free_chunk(chunk: u32) {
  let top = atomicAdd(&control[GI_CONTROL_FREE_CHUNKS], 1u);
  atomicStore(&control[GI_CONTROL_HEADER_WORDS + top], chunk);
  store_bricks[params.offsets.y + chunk] = GI_INVALID;
}

fn release_slot(slot: u32) {
  let count = store_bricks[slot_word(slot, GI_SLOT_COUNT)];
  let state = store_bricks[slot_word(slot, GI_SLOT_STATE)];
  if (state != GI_SLOT_REJECTED) {
    for (var chunk = 0u; chunk < (count + GI_CHUNK_VOXELS - 1u) / GI_CHUNK_VOXELS; chunk++) {
      push_free_chunk(store_bricks[slot_word(slot, GI_SLOT_CHUNKS + chunk)]);
    }
    if (count > 0u) {
      atomicSub(&control[GI_CONTROL_LIVE_VOXELS], count);
    }
  }
  if (state == GI_SLOT_BUILT) {
    atomicSub(&control[GI_CONTROL_BUILT_BRICKS], 1u);
  }
  store_bricks[slot_word(slot, GI_SLOT_STATE)] = GI_SLOT_INVALID;
  store_bricks[slot_word(slot, GI_SLOT_COUNT)] = 0u;
}

// Physical slots no ready residency row still references (every update frame).
@compute @workgroup_size(128)
fn mark_live(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&rows)) {
    return;
  }
  let row = rows[id.x];
  if (row.state == 2u && row.slot < params.capacity.x) {
    atomicStore(&scratch[params.scratch.z + row.slot], 1u);
  }
}

@compute @workgroup_size(128)
fn release_slots(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.capacity.x) {
    return;
  }
  if (atomicLoad(&scratch[params.scratch.z + id.x]) == 0u &&
      (store_bricks[slot_word(id.x, GI_SLOT_STATE)] != GI_SLOT_INVALID ||
       store_bricks[slot_word(id.x, GI_SLOT_COUNT)] != 0u)) {
    release_slot(id.x);
  }
}

// The queued slot's previous content is released before any new chunk is popped.
@compute @workgroup_size(64)
fn build_release(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (lane != 0u) {
    return;
  }
  let slot = entry_slot(group.x);
  if (slot >= params.capacity.x) {
    atomicOr(&scratch[entry_word(group.x, 3u)], BUILD_FAULT);
    return;
  }
  if (entry_reused(group.x)) {
    return;
  }
  release_slot(slot);
  store_bricks[slot_word(slot, GI_SLOT_STATE)] = GI_SLOT_BUILDING;
}

var<workgroup> occupied_words: array<atomic<u32>, 16>;
var<workgroup> distance_squared: array<u32, 512>;
var<workgroup> brick_voxels: u32;
var<workgroup> brick_chunks: array<u32, ${S.maximumChunksPerBrick}>;
var<workgroup> brick_rejected: u32;
var<workgroup> brick_slot: u32;

// Exact squared box-to-box distance along one 8-cell line (separable min-plus
// transform; the L1 forward/backward sweep of M3 is its city-block special case).
fn sweep_line(base: u32, stride: u32) {
  var line: array<u32, 8>;
  for (var i = 0u; i < 8u; i++) {
    line[i] = distance_squared[base + i * stride];
  }
  for (var i = 0u; i < 8u; i++) {
    var best = line[i];
    for (var j = 0u; j < 8u; j++) {
      let gap = max(i32(abs(i32(i) - i32(j))) - 1, 0);
      best = min(best, line[j] + u32(gap * gap));
    }
    distance_squared[base + i * stride] = best;
  }
}

@compute @workgroup_size(128)
fn build_allocate(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let brick = group.x;
  if (lane < 16u) {
    atomicStore(&occupied_words[lane], 0u);
  }
  if (lane == 0u) {
    brick_slot = select(entry_slot(brick), GI_INVALID - 1u, entry_reused(brick));
  }
  workgroupBarrier();
  let slot = workgroupUniformLoad(&brick_slot);
  if (slot == GI_INVALID - 1u) {
    return;
  }
  for (var cell = lane; cell < 512u; cell += 128u) {
    let occupied = atomicLoad(&scratch[cell_word(brick, cell)]) != GI_INVALID;
    if (occupied) {
      atomicOr(&occupied_words[cell / 32u], 1u << (cell & 31u));
    }
    distance_squared[cell] = select(1000000u, 0u, occupied);
  }
  workgroupBarrier();
  if (lane == 0u) {
    var total = 0u;
    for (var word = 0u; word < 16u; word++) {
      total += countOneBits(atomicLoad(&occupied_words[word]));
    }
    var rejected = select(0u, 1u, slot >= params.capacity.x ||
      (atomicLoad(&scratch[entry_word(brick, 3u)]) & BUILD_FAULT) != 0u);
    let chunks = (total + GI_CHUNK_VOXELS - 1u) / GI_CHUNK_VOXELS;
    if (rejected == 0u && chunks > 0u) {
      let available = atomicSub(&control[GI_CONTROL_FREE_CHUNKS], chunks);
      if (available < chunks || available > params.capacity.y) {
        atomicAdd(&control[GI_CONTROL_FREE_CHUNKS], chunks);
        rejected = 1u;
        atomicOr(&scratch[entry_word(brick, 3u)], BUILD_REJECTED);
      } else {
        for (var chunk = 0u; chunk < chunks; chunk++) {
          brick_chunks[chunk] = atomicLoad(&control[GI_CONTROL_HEADER_WORDS + available - chunks + chunk]);
        }
      }
    }
    brick_voxels = select(total, 0u, rejected != 0u);
    brick_rejected = rejected;
  }
  workgroupBarrier();
  let voxels = workgroupUniformLoad(&brick_voxels);
  let rejected = workgroupUniformLoad(&brick_rejected);
  if (slot >= params.capacity.x) {
    return;
  }
  let key = entry_key(brick);
  if (lane < 4u) {
    store_bricks[slot_word(slot, GI_SLOT_KEY + lane)] = bitcast<u32>(key[lane]);
  }
  if (lane == 0u) {
    store_bricks[slot_word(slot, GI_SLOT_GENERATION)] = atomicLoad(&scratch[entry_word(brick, 2u)]);
    store_bricks[slot_word(slot, GI_SLOT_STATE)] = select(GI_SLOT_BUILDING, GI_SLOT_REJECTED, rejected != 0u);
    store_bricks[slot_word(slot, GI_SLOT_COUNT)] = voxels;
    store_bricks[slot_word(slot, GI_SLOT_FLAGS)] = atomicLoad(&scratch[entry_word(brick, 9u)]);
    if (voxels > 0u) {
      atomicAdd(&control[GI_CONTROL_LIVE_VOXELS], voxels);
    }
  }
  if (lane < ${S.maximumChunksPerBrick}u) {
    let used = lane < (voxels + GI_CHUNK_VOXELS - 1u) / GI_CHUNK_VOXELS;
    let chunk = select(GI_INVALID, brick_chunks[lane], used);
    store_bricks[slot_word(slot, GI_SLOT_CHUNKS + lane)] = chunk;
    if (used) {
      store_bricks[params.offsets.y + chunk] = slot | (lane << 16u);
    }
  }
  if (lane < 16u) {
    store_bricks[slot_word(slot, GI_SLOT_OCCUPANCY + lane)] =
      select(atomicLoad(&occupied_words[lane]), 0u, rejected != 0u);
  }
  // Separable exact box distance: x lines, y lines, z lines (64 lines each).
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
  // r8: floor of the in-brick Euclidean box distance in voxels; 255 = no surface.
  var packed = 0u;
  for (var i = 0u; i < 4u; i++) {
    let squared = distance_squared[lane * 4u + i];
    var value = GI_DISTANCE_FAR;
    if (voxels > 0u || rejected != 0u) {
      value = min(254u, u32(floor(sqrt(f32(squared)))));
    }
    if (rejected != 0u) {
      value = 0u;
    }
    packed |= value << (i * 8u);
  }
  store_bricks[slot_word(slot, GI_SLOT_DISTANCE + lane)] = packed;
  // Fresh records: zero material, history and faces until resolve/publish.
  for (var rank = lane; rank < voxels; rank += 128u) {
    let voxel = brick_chunks[rank / GI_CHUNK_VOXELS] * GI_CHUNK_VOXELS + rank % GI_CHUNK_VOXELS;
    for (var word = 0u; word < params.capacity.z; word++) {
      store_voxels[voxel * params.capacity.z + word] = 0u;
    }
  }
}
`;
}

function resolveStages(): string {
  return /* wgsl */ `
struct GiFootprint {
  inputs: WorldRayMaterialInputs,
  bx: vec2f,
  by: vec2f,
}

fn fragment_inputs(triangle: QueryTriangle, instance: EEngineInstanceRecord, bary: vec2f, h: f32) -> GiFootprint {
  var hit: WorldRayMaterialInputs;
  let weights = vec3f(1.0 - bary.x - bary.y, bary);
  let v0 = frame_triangle_corner(triangle.primitive, 0u);
  let v1 = frame_triangle_corner(triangle.primitive, 1u);
  let v2 = frame_triangle_corner(triangle.primitive, 2u);
  let model = eengine_instance_current_object_to_world(instance);
  let a = (model * vec4f(triangle.p0, 1.0)).xyz;
  let b = (model * vec4f(triangle.p1, 1.0)).xyz;
  let c = (model * vec4f(triangle.p2, 1.0)).xyz;
  let edge1 = b - a;
  let edge2 = c - a;
  let face = cross(edge1, edge2);
  let normal = normalize(face);
  let tangent = normalize(select(edge2, edge1, dot(edge1, edge1) > dot(edge2, edge2)));
  let dx = tangent * h;
  let dy = cross(normal, tangent) * h;
  let magnitude = max(max(length(edge1), length(edge2)), 1e-20);
  let e1 = edge1 / magnitude;
  let e2 = edge2 / magnitude;
  let f = cross(e1, e2);
  let determinant = dot(f, f);
  let bx = vec2f(dot(cross(dx / magnitude, e2), f), dot(cross(e1, dx / magnitude), f)) / determinant;
  let by = vec2f(dot(cross(dy / magnitude, e2), f), dot(cross(e1, dy / magnitude), f)) / determinant;
  let uv0 = frame_vertex_uv(v0, 0u);
  let uv1 = frame_vertex_uv(v1, 0u);
  let uv2 = frame_vertex_uv(v2, 0u);
  let vv0 = frame_vertex_uv(v0, 1u);
  let vv1 = frame_vertex_uv(v1, 1u);
  let vv2 = frame_vertex_uv(v2, 1u);
  let col0 = frame_vertex_color(v0);
  let col1 = frame_vertex_color(v1);
  let col2 = frame_vertex_color(v2);
  hit.object_position = triangle.p0 * weights.x + triangle.p1 * weights.y + triangle.p2 * weights.z;
  hit.position = a * weights.x + b * weights.y + c * weights.z;
  hit.object_normal = normalize(frame_vertex_normal(v0).xyz * weights.x +
    frame_vertex_normal(v1).xyz * weights.y + frame_vertex_normal(v2).xyz * weights.z);
  let cofactor = mat3x3f(cross(model[1].xyz, model[2].xyz), cross(model[2].xyz, model[0].xyz),
    cross(model[0].xyz, model[1].xyz));
  hit.normal = normalize(cofactor * hit.object_normal / dot(model[0].xyz, cross(model[1].xyz, model[2].xyz)));
  hit.color = col0 * weights.x + col1 * weights.y + col2 * weights.z;
  hit.uv0 = uv0 * weights.x + uv1 * weights.y + uv2 * weights.z;
  hit.uv1 = vv0 * weights.x + vv1 * weights.y + vv2 * weights.z;
  hit.uv0_dx = (uv1 - uv0) * bx.x + (uv2 - uv0) * bx.y;
  hit.uv0_dy = (uv1 - uv0) * by.x + (uv2 - uv0) * by.y;
  hit.uv1_dx = (vv1 - vv0) * bx.x + (vv2 - vv0) * bx.y;
  hit.uv1_dy = (vv1 - vv0) * by.x + (vv2 - vv0) * by.y;
  hit.object_dx = (triangle.p1 - triangle.p0) * bx.x + (triangle.p2 - triangle.p0) * bx.y;
  hit.object_dy = (triangle.p1 - triangle.p0) * by.x + (triangle.p2 - triangle.p0) * by.y;
  hit.world_dx = dx;
  hit.world_dy = dy;
  hit.color_dx = (col1 - col0) * bx.x + (col2 - col0) * bx.y;
  hit.color_dy = (col1 - col0) * by.x + (col2 - col0) * by.y;
  hit.hash_seed = 0u;
  return GiFootprint(hit, bx, by);
}

fn clamp_bary(bary: vec2f) -> vec2f {
  let positive = max(bary, vec2f(0.0));
  let sum = positive.x + positive.y;
  return select(positive, positive / sum, sum > 1.0);
}

// One native execution bin per dispatch: only cells whose winner routes to this
// bin are written. Every occupied cell has exactly one writer across the bins.
@compute @workgroup_size(128)
fn build_resolve(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let brick = group.x;
  if ((atomicLoad(&scratch[entry_word(brick, 3u)]) & (BUILD_FAULT | BUILD_REJECTED | BUILD_REUSE | BUILD_STALE)) != 0u) {
    return;
  }
  let slot = entry_slot(brick);
  let key = entry_key(brick);
  let h = brick_voxel_size(key);
  let low = vec3f(key.xyz) * (8.0 * h);
  for (var cell = lane; cell < 512u; cell += 128u) {
    let winner = atomicLoad(&scratch[cell_word(brick, cell)]);
    if (winner == GI_INVALID) {
      continue;
    }
    let reference = winner / 128u;
    let assignment = assignments[reference];
    let catalog_at = 4u + assignment.y * 4u;
    if (source_catalog[catalog_at + 1u].x != params.counts.y) {
      continue;
    }
    let instance = source_instances[assignment.x];
    let material_route = route(instance.material_handle);
    if (material_route.w == 0u) {
      continue;
    }
    let triangle = decode_triangle(assignment, winner % 128u);
    if (!triangle.valid) {
      atomicOr(&scratch[entry_word(brick, 3u)], BUILD_FAULT);
      continue;
    }
    let model = eengine_instance_current_object_to_world(instance);
    let a = (model * vec4f(triangle.p0, 1.0)).xyz;
    let b = (model * vec4f(triangle.p1, 1.0)).xyz;
    let c = (model * vec4f(triangle.p2, 1.0)).xyz;
    let coord = vec3f(f32(cell & 7u), f32((cell >> 3u) & 7u), f32(cell >> 6u));
    let fragment = voxel_fragment((a - low) / h, (b - low) / h, (c - low) / h, coord);
    let bary = select(vec2f(1.0 / 3.0), fragment.bary, fragment.valid);
    var footprint = fragment_inputs(triangle, instance, bary, h);
    footprint.inputs.hash_seed = alpha_hash_instance_seed(identities[assignment.x].x, identities[assignment.x].y);
    if (!finite3(footprint.inputs.world_dx) || !finite3(footprint.inputs.object_dx) ||
        !finite3(footprint.inputs.normal) || !finite3(vec3f(footprint.inputs.uv0_dx, 0.0))) {
      atomicOr(&scratch[entry_word(brick, 3u)], BUILD_FAULT);
      continue;
    }
    gi_vt_invalid = false;
    let rho = world_ray_material(material_route, footprint.inputs);
    let emissive = world_ray_material_emissive(material_route, footprint.inputs);
    let flags = atomicLoad(&scratch[cell_word(brick, cell) + 1u]);
    var coverage = 1.0;
    let masked = (material_route.w & 2u) != 0u && (flags & 1u) == 0u;
    if (masked) {
      // Alpha-tested fraction of the winner's footprint inside this voxel.
      var accepted = 0.0;
      for (var sample = 0u; sample < 5u; sample++) {
        var offset = vec2f(0.0);
        if (sample == 1u) {
          offset = footprint.bx * 0.35;
        } else if (sample == 2u) {
          offset = -footprint.bx * 0.35;
        } else if (sample == 3u) {
          offset = footprint.by * 0.35;
        } else if (sample == 4u) {
          offset = -footprint.by * 0.35;
        }
        var probe = fragment_inputs(triangle, instance, clamp_bary(bary + offset), h).inputs;
        probe.hash_seed = footprint.inputs.hash_seed;
        if (world_ray_material_coverage(material_route, probe)) {
          accepted += 1.0;
        }
      }
      coverage = accepted / 5.0;
    }
    if (gi_vt_invalid) {
      atomicOr(&scratch[entry_word(brick, 3u)], BUILD_TEXTURE_MISSING);
      continue;
    }
    let normal = normalize(cross(b - a, c - a));
    if (!finite3(rho) || !finite3(emissive) || !finite3(normal)) {
      atomicOr(&scratch[entry_word(brick, 3u)], BUILD_FAULT);
      continue;
    }
    // Two-sided: the instance is double-sided, or the cell also holds a face opposite
    // to the winner along its dominant axis (a sheet or slab thinner than one voxel,
    // whose back would otherwise be invisible or read the front's light; W6 S5b).
    let major = select(select(2u, 1u, abs(normal.y) >= abs(normal.z)), 0u,
      abs(normal.x) >= abs(normal.y) && abs(normal.x) >= abs(normal.z));
    let opposite = 4u << (major * 2u + select(0u, 1u, normal[major] > 0.0));
    let two_sided = (flags & 2u) != 0u || (flags & opposite) != 0u;
    // V4 stage 2, geometric coverage and shape. A cell whose triangles all face one
    // way along one dominant axis is planar: it blocks only where a ray crosses the
    // winner's plane, and its coverage is the triangle area in the cell against that
    // plane's section of the cell (a surface ending inside the cell blocks part of
    // it). Other cells (edges, corners, curved, layered or thin closed geometry) stay
    // boxes with coverage 2 x area: a wire or a pole in a coarse voxel no longer
    // blocks the whole voxel, and two faces of a closed solid still block it fully.
    // GI world V4 unit B: a box blocks only inside the 2x2x2 sub-cells its triangles
    // reach (shape keeps the empty ones; 0 = all occupied), with the same coverage.
    let area = f32(atomicLoad(&scratch[cell_word(brick, cell) + 2u])) / ${S.buildAreaScale}.0;
    let centre = coord + vec3f(0.5);
    let plane_point = ((a - low) / h) * (1.0 - bary.x - bary.y) + ((b - low) / h) * bary.x + ((c - low) / h) * bary.y;
    let offset = dot(normal, plane_point - centre);
    var geometric = min(1.0, 2.0 * area);
    let subcells = (flags >> 8u) & 255u;
    var shape = select((~subcells) & GI_SHAPE_SUBCELL_EMPTY, 0u, subcells == 0u);
    if (countOneBits((flags >> 2u) & 63u) == 1u && abs(offset) < 0.999) {
      let tangent = normalize(cross(normal, select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(normal.x) > 0.7)));
      let bitangent = cross(normal, tangent);
      let anchor = centre + normal * offset;
      // Plane section of the cell: a triangle of inradius 2 voxels around it, clipped.
      let section = voxel_fragment(anchor + 4.0 * tangent, anchor + 4.0 * (0.8660254 * bitangent - 0.5 * tangent),
        anchor - 4.0 * (0.8660254 * bitangent + 0.5 * tangent), coord).area;
      if (section > 0.0001 && area <= 1.5 * section) {
        geometric = min(1.0, area / section);
        shape = GI_SHAPE_PLANAR | u32(round((clamp(offset, -1.0, 1.0) + 1.0) * 127.5));
      }
    }
    coverage *= geometric;
    // Occupancy prefix rank -> chunk list -> compact record.
    let word = cell / 32u;
    var rank = countOneBits(store_bricks[slot_word(slot, GI_SLOT_OCCUPANCY + word)] & ((1u << (cell & 31u)) - 1u));
    for (var i = 0u; i < word; i++) {
      rank += countOneBits(store_bricks[slot_word(slot, GI_SLOT_OCCUPANCY + i)]);
    }
    let chunk = store_bricks[slot_word(slot, GI_SLOT_CHUNKS + rank / GI_CHUNK_VOXELS)];
    let voxel = chunk * GI_CHUNK_VOXELS + rank % GI_CHUNK_VOXELS;
    let base = voxel * params.capacity.z;
    let material = gi_albedo_pack(rho, coverage);
    store_voxels[base + GI_VOXEL_MATERIAL] = material;
    store_voxels[base + GI_VOXEL_EMISSIVE] = gi_rgb9e5_pack(emissive / params.grid.y);
    // Partial bit: the stored 8-bit coverage is below 1 (the trace's blocking test).
    store_voxels[base + GI_VOXEL_NORMAL] = gi_normal_pack(normal, two_sided, (material >> 24u) < 255u);
    store_voxels[base + GI_VOXEL_SHAPE] = shape;
  }
}
`;
}

function publicationStages(): string {
  return /* wgsl */ `
var<workgroup> publish_state: u32;
var<workgroup> publish_cold: u32;

@compute @workgroup_size(128)
fn build_publish(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let brick = group.x;
  let slot = entry_slot(brick);
  let row_index = atomicLoad(&scratch[entry_word(brick, 0u)]);
  if (lane == 0u) {
    let flags = atomicLoad(&scratch[entry_word(brick, 3u)]);
    var state = GI_SLOT_BUILT;
    var fresh = true;
    if ((flags & BUILD_STALE) != 0u) {
      // The row was scrolled out during the build: its slot and row belong to nobody here.
      fresh = false;
    } else if (slot >= params.capacity.x) {
      state = GI_SLOT_INVALID;
    } else if ((flags & BUILD_REUSE) != 0u) {
      // Identical content: keep voxels, faces and lighting history.
      rows[row_index].dirty = 0u;
      fresh = false;
    } else if ((flags & BUILD_REJECTED) != 0u) {
      // Whole-brick capacity refusal: Unknown until the row is invalidated again, never truncated.
      state = GI_SLOT_REJECTED;
      rows[row_index].dirty = 0u;
      atomicAdd(&control[GI_CONTROL_REJECTED], 1u);
    } else if ((flags & (BUILD_FAULT | BUILD_TEXTURE_MISSING)) != 0u) {
      // Missing VT/decode stays dirty for a later complete retry.
      state = GI_SLOT_INVALID;
      if ((flags & BUILD_FAULT) != 0u) {
        atomicOr(&control[GI_CONTROL_FAULT], ${S.fault.triangleDecode}u);
      }
    } else if (fresh) {
      rows[row_index].dirty = 0u;
      atomicAdd(&control[GI_CONTROL_BUILT_BRICKS], 1u);
    }
    if (slot < params.capacity.x && (flags & BUILD_STALE) == 0u) {
      store_bricks[slot_word(slot, GI_SLOT_STATE)] = state;
    }
    publish_state = state;
    var cold = 0u;
    if (!fresh) {
      state = GI_SLOT_INVALID - 1u;
    } else if (state == GI_SLOT_BUILT) {
      let count = store_bricks[slot_word(slot, GI_SLOT_COUNT)];
      cold = atomicAdd(&control[GI_CONTROL_COLD_TAIL], count);
    }
    publish_cold = cold;
    publish_state = state;
  }
  workgroupBarrier();
  let state = workgroupUniformLoad(&publish_state);
  let cold = workgroupUniformLoad(&publish_cold);
  if (state != GI_SLOT_BUILT) {
    return;
  }
  let count = store_bricks[slot_word(slot, GI_SLOT_COUNT)];
  for (var rank = lane; rank < count; rank += 128u) {
    let chunk = store_bricks[slot_word(slot, GI_SLOT_CHUNKS + rank / GI_CHUNK_VOXELS)];
    let voxel = chunk * GI_CHUNK_VOXELS + rank % GI_CHUNK_VOXELS;
    atomicStore(&control[params.material.z + (cold + rank) % params.material.w], voxel);
  }
}

// Toroidal lookup consumed by every trace/sample, one entry per residency row
// (row index = ring index). A pending row or an unbuilt / mismatched slot is
// Pending; a row outside every window (never initialised) is Outside.
@compute @workgroup_size(128)
fn build_lookup(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.offsets.w) {
    return;
  }
  let at = params.offsets.x + id.x * 4u;
  var key = vec3u(0x80000000u);
  var state = GI_LOOKUP_OUTSIDE;
  let brick = directory[id.x];
  if (brick.previous.y != 0u) {
    key = bitcast<vec3u>(brick.key.xyz);
    let row = rows[id.x];
    state = GI_LOOKUP_PENDING;
    if (row.state == 1u) {
      state = GI_LOOKUP_EMPTY;
    } else if (row.state == 2u && row.slot < params.capacity.x) {
      let header = row.slot;
      let level = u32(brick.key.w);
      let matches = store_bricks[slot_word(header, GI_SLOT_STATE)] == GI_SLOT_BUILT &&
        store_bricks[slot_word(header, GI_SLOT_GENERATION)] == row.generation &&
        store_bricks[slot_word(header, GI_SLOT_KEY)] == key.x &&
        store_bricks[slot_word(header, GI_SLOT_KEY + 1u)] == key.y &&
        store_bricks[slot_word(header, GI_SLOT_KEY + 2u)] == key.z &&
        store_bricks[slot_word(header, GI_SLOT_KEY + 3u)] == level;
      if (matches) {
        let count = store_bricks[slot_word(header, GI_SLOT_COUNT)];
        state = select(GI_LOOKUP_SURFACE | (header << 8u), GI_LOOKUP_EMPTY, count == 0u);
      }
    }
  }
  store_bricks[at] = key.x;
  store_bricks[at + 1u] = key.y;
  store_bricks[at + 2u] = key.z;
  store_bricks[at + 3u] = state;
}

// One-time free list over the complete chunk pool and an empty lookup.
@compute @workgroup_size(128)
fn store_initialize(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < params.capacity.y) {
    atomicStore(&control[GI_CONTROL_HEADER_WORDS + id.x], id.x);
    store_bricks[params.offsets.y + id.x] = GI_INVALID;
  }
  if (id.x < params.capacity.x) {
    store_bricks[slot_word(id.x, GI_SLOT_STATE)] = GI_SLOT_INVALID;
    store_bricks[slot_word(id.x, GI_SLOT_COUNT)] = 0u;
  }
  if (id.x < params.offsets.w) {
    let at = params.offsets.x + id.x * 4u;
    store_bricks[at] = 0x80000000u;
    store_bricks[at + 1u] = 0x80000000u;
    store_bricks[at + 2u] = 0x80000000u;
    store_bricks[at + 3u] = GI_LOOKUP_OUTSIDE;
  }
  if (id.x == 0u) {
    atomicStore(&control[GI_CONTROL_FREE_CHUNKS], params.capacity.y);
  }
}
`;
}

/** Complete cold build module for one native material bin. */
export function giVoxelBuildWgsl(materialSource: string, virtualTextures: boolean): string {
  return /* wgsl */ `
${buildDeclarations(materialSource, virtualTextures)}
${coverageStages()}
${allocationStages()}
${resolveStages()}
${publicationStages()}
`;
}

export const GI_VOXEL_BUILD_STAGES = Object.freeze([
  "store_initialize",
  "build_begin",
  "build_clear",
  "build_coverage",
  "mark_live",
  "release_slots",
  "build_release",
  "build_allocate",
  "build_resolve",
  "build_publish",
  "build_lookup"
] as const);
export type GiVoxelBuildStage = (typeof GI_VOXEL_BUILD_STAGES)[number];
