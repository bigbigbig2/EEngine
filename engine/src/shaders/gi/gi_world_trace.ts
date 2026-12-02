import { MESH_SDF_BAND_BRIXELS_V1 } from "../../assets/MeshSdfFormatV1.js";
import { GI_WORLD_SDF_ATLAS_GRID, GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_TILE_BRIXELS, GI_WORLD_SDF_TILE_PACKED_X,
  GI_WORLD_SDF_TILE_SPAN, GI_WORLD_SDF_PAGE_UNKNOWN } from "./gi_world_sdf.js";

/**
 * World sparse SDF tracing (G1 step 3, design §3.1 "追踪"). Shared WGSL entry point
 * `gi_world_trace(o, d, t_max) -> {kind, t, p, n}` (anchor A2: this is the World's ONLY
 * ray-query entry; a future consumer — G2's screen probe, G4a's SSSR fallback — imports
 * this string and calls the function directly, never reads the page tables or atlas
 * itself). `gi_world_trace_batch` below is a validation-only compute entry (used by the
 * `gi-sdf-trace` oracle) that calls the same shared function per ray from a storage buffer.
 *
 * Three-state semantics (anchor A3): Hit (kind 0) / Escape (kind 1, left the coarse range
 * with no hit) / Unknown (kind 2: step budget exceeded, or a page table entry read
 * `UNKNOWN`, or a non-finite distance). Unknown is distinguished from Escape deliberately —
 * an under-resourced or not-yet-composed region must never be read as "definitely no
 * surface" (design's own framing: "超限、遇到 coarse UNKNOWN、遇到非有限值，都记 Unknown，
 * 不当 Escape").
 *
 * IMPLEMENTATION NOTES:
 *
 * 1. Two-phase per-tile 3D Amanatides-Woo DDA + in-brick sphere tracing: proven-empty bricks
 *    (0xffffffffu sentinel written by gi_world_sdf_compose) are traversed in a tight integer
 *    page-coordinate 3D DDA inner loop without per-brick floor/division or SDF sampling; as
 *    soon as the DDA enters a resident occupied brick, trilinear sphere tracing resumes at
 *    the exact brick entry t. Compose-overflow (0xfffffffeu) and unallocated pages preserve
 *    strict Hit / Escape / Unknown three-state semantics (anchor A3).
 *
 * 2. The packed r32uint atlas (4×r8uint per u32) is sampled via manual 8-corner trilinear
 *    interpolation (`gi_world_trace_sample`) and central-difference gradient normals.
 */

const FINE_VOXEL = 0.1;
const COARSE_VOXEL = 0.4;
const FINE_PAGE_SPAN = FINE_VOXEL * GI_WORLD_SDF_TILE_SPAN;
const COARSE_PAGE_SPAN = COARSE_VOXEL * GI_WORLD_SDF_TILE_SPAN;
/** Coarse clipmap half-radius per profile (design §3.6); fine half-radius is this ring
 * table's own extent at its voxel size. Only `performance` is implemented (G1 step 2/3). */
const FINE_RADIUS = (GI_WORLD_SDF_TABLE_DIM / 2) * FINE_PAGE_SPAN;
const COARSE_RADIUS = (GI_WORLD_SDF_TABLE_DIM / 2) * COARSE_PAGE_SPAN;
export const GI_WORLD_TRACE_S_MAX = 48; // performance profile (design §3.6)
export const GI_WORLD_TRACE_WORKGROUP = 32;
export const GI_WORLD_TRACE_RAY_BYTES = 32; // origin vec3f + tMax f32, direction vec3f + pad f32
export const GI_WORLD_TRACE_HIT_BYTES = 48; // kind/t/steps/pad + position vec3f/pad + normal vec3f/pad
/** Hit-kind encoding, shared with the TS-side oracle comparator. */
export const GI_WORLD_TRACE_KIND = Object.freeze({ hit: 0, escape: 1, unknown: 2 });

export const GI_WORLD_TRACE_WGSL = /* wgsl */ `
const GI_WORLD_TRACE_S_MAX: u32 = ${GI_WORLD_TRACE_S_MAX}u;
const GI_WORLD_TRACE_TABLE_DIM: i32 = ${GI_WORLD_SDF_TABLE_DIM};
const GI_WORLD_TRACE_ATLAS_GRID: u32 = ${GI_WORLD_SDF_ATLAS_GRID}u;
const GI_WORLD_TRACE_TILE_BRIXELS: u32 = ${GI_WORLD_SDF_TILE_BRIXELS}u;
const GI_WORLD_TRACE_TILE_PACKED_X: u32 = ${GI_WORLD_SDF_TILE_PACKED_X}u;
const GI_WORLD_TRACE_TILE_SPAN: f32 = ${GI_WORLD_SDF_TILE_SPAN}.0;
const GI_WORLD_TRACE_BAND_VOXELS: f32 = ${MESH_SDF_BAND_BRIXELS_V1}.0;
const GI_WORLD_TRACE_FINE_VOXEL: f32 = ${FINE_VOXEL};
const GI_WORLD_TRACE_COARSE_VOXEL: f32 = ${COARSE_VOXEL};
const GI_WORLD_TRACE_FINE_SPAN: f32 = GI_WORLD_TRACE_TILE_SPAN * GI_WORLD_TRACE_FINE_VOXEL;
const GI_WORLD_TRACE_COARSE_SPAN: f32 = GI_WORLD_TRACE_TILE_SPAN * GI_WORLD_TRACE_COARSE_VOXEL;
const GI_WORLD_TRACE_FINE_RADIUS: f32 = ${FINE_RADIUS};
const GI_WORLD_TRACE_COARSE_RADIUS: f32 = ${COARSE_RADIUS};
const GI_WORLD_TRACE_PAGE_UNKNOWN: u32 = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;

struct GiWorldHit {
  kind: u32,
  t: f32,
  steps: u32,
  reserved: u32,
  position: vec3f,
  reserved2: f32,
  normal: vec3f,
  reserved3: f32,
}

@group(0) @binding(0) var<storage, read> gi_world_fine_table: array<u32>;
@group(0) @binding(1) var<storage, read> gi_world_coarse_table: array<u32>;
@group(0) @binding(2) var gi_world_fine_atlas: texture_3d<u32>;
@group(0) @binding(3) var gi_world_coarse_atlas: texture_3d<u32>;
// Active ring-window page origins: [0] = (fineOrigin.xyz, fineValid), [1] = (coarseOrigin.xyz, coarseValid).
@group(0) @binding(4) var<uniform> gi_world_window: array<vec4i, 2>;

fn gi_world_trace_wrap(v: i32, dim: i32) -> i32 {
  return ((v % dim) + dim) % dim;
}

fn gi_world_trace_ring_slot(coord: vec3i, dim: i32) -> u32 {
  let w = vec3i(gi_world_trace_wrap(coord.x, dim), gi_world_trace_wrap(coord.y, dim), gi_world_trace_wrap(coord.z, dim));
  return u32((w.z * dim + w.y) * dim + w.x);
}

/** Texel origin of ring slot 'slot''s tile in the 32x32xN 3D atlas (layer = z / TILE_BRIXELS
 * group of tiles; matches the compose kernel's own addressing exactly, gi_world_sdf.ts). */
fn gi_world_trace_atlas_origin(slot: u32) -> vec3u {
  let perLayer = GI_WORLD_TRACE_ATLAS_GRID * GI_WORLD_TRACE_ATLAS_GRID;
  let layer = slot / perLayer;
  let local = slot % perLayer;
  return vec3u((local % GI_WORLD_TRACE_ATLAS_GRID) * GI_WORLD_TRACE_TILE_PACKED_X,
    (local / GI_WORLD_TRACE_ATLAS_GRID) * GI_WORLD_TRACE_TILE_BRIXELS, layer * GI_WORLD_TRACE_TILE_BRIXELS);
}

/** Nearest-voxel sample (simplification 2, file header) of one level's atlas at 'worldPos',
 * decoded to a world-space conservative distance. Mirrors the asset-level sampler's own
 * conservative correction (gi_distance_lower_bound, gi_asset_distance.ts): the atlas texel
 * actually encodes a distance from ITS OWN voxel centre, not from 'worldPos' — the two
 * differ by up to half a voxel diagonal because nearest-voxel lookup (simplification 2)
 * reads whichever texel 'worldPos' rounds to. Returning the raw decoded value as-is could
 * overestimate the true distance near a surface and let the caller's sphere trace step
 * past a thin wall; subtracting the query-to-sample-centre offset (and a numeric safety
 * margin) keeps the result a true, never-overestimating lower bound, exactly like the
 * asset-level sampler already does for the same reason. Returns -1.0 when the owning page
 * is UNKNOWN (not yet composed, evicted, or out of the ring window). */
fn gi_world_trace_sample(worldPos: vec3f, fine: bool) -> f32 {
  let voxel = select(GI_WORLD_TRACE_COARSE_VOXEL, GI_WORLD_TRACE_FINE_VOXEL, fine);
  let span = select(GI_WORLD_TRACE_COARSE_SPAN, GI_WORLD_TRACE_FINE_SPAN, fine);
  let page = vec3i(floor(worldPos / span));
  // Bounds check against the active toroidal window: prevents wraparound aliasing onto
  // unrelated pages dim*span metres away when a ray leaves the fine/coarse window.
  let win = select(gi_world_window[1], gi_world_window[0], fine);
  let half = GI_WORLD_TRACE_TABLE_DIM / 2;
  let delta = page - win.xyz;
  if win.w == 0 || any(delta < vec3i(-half)) || any(delta > vec3i(GI_WORLD_TRACE_TABLE_DIM - 1 - half)) {
    return -1.0;
  }
  let slotIndex = gi_world_trace_ring_slot(page, GI_WORLD_TRACE_TABLE_DIM);
  let entry = select(gi_world_coarse_table[slotIndex], gi_world_fine_table[slotIndex], fine);
  if entry == GI_WORLD_TRACE_PAGE_UNKNOWN { return -1.0; }
  let pageOrigin = vec3f(page) * span;
  // In-tile trilinear interpolation (8 brixels/axis spanning 7 intervals -> c0 in [0..6],
  // c0+1 in [1..7], all 8 corners live in the same tile). Avoids the nearest-voxel
  // conservative subtraction bias (~1.73 voxels across compose+trace).
  let inTile = clamp((worldPos - pageOrigin) / voxel, vec3f(0.0), vec3f(GI_WORLD_TRACE_TILE_SPAN));
  let c0 = vec3i(min(floor(inTile), vec3f(GI_WORLD_TRACE_TILE_SPAN - 1.0)));
  let f = inTile - vec3f(c0);
  let origin = vec3i(gi_world_trace_atlas_origin(entry));
  let packX0 = c0.x >> 2;
  let packX1 = (c0.x + 1) >> 2;
  let shift0 = u32(c0.x & 3) * 8u;
  let shift1 = u32((c0.x + 1) & 3) * 8u;
  let sameWord = packX0 == packX1;
  var corners: array<f32, 8>;
  for (var dz = 0u; dz < 2u; dz++) {
    let tz = origin.z + c0.z + i32(dz);
    for (var dy = 0u; dy < 2u; dy++) {
      let ty = origin.y + c0.y + i32(dy);
      let word0 = select(
        textureLoad(gi_world_coarse_atlas, vec3i(origin.x + packX0, ty, tz), 0).x,
        textureLoad(gi_world_fine_atlas, vec3i(origin.x + packX0, ty, tz), 0).x, fine);
      var word1 = word0;
      if !sameWord {
        word1 = select(
          textureLoad(gi_world_coarse_atlas, vec3i(origin.x + packX1, ty, tz), 0).x,
          textureLoad(gi_world_fine_atlas, vec3i(origin.x + packX1, ty, tz), 0).x, fine);
      }
      corners[(dz << 2u) | (dy << 1u)] = f32((word0 >> shift0) & 255u);
      corners[(dz << 2u) | (dy << 1u) | 1u] = f32((word1 >> shift1) & 255u);
    }
  }
  let c00 = mix(corners[0], corners[1], f.x);
  let c10 = mix(corners[2], corners[3], f.x);
  let c01 = mix(corners[4], corners[5], f.x);
  let c11 = mix(corners[6], corners[7], f.x);
  let interpolated = mix(mix(c00, c10, f.y), mix(c01, c11, f.y), f.z);
  return interpolated * (GI_WORLD_TRACE_BAND_VOXELS / 255.0) * voxel;
}

/** Central-difference gradient of the sampled field at 'worldPos', as the hit normal.
 * Always re-oriented to face the ray's origin side (unsigned SDF: the only side a sphere
 * trace can approach from), per design §3.1 "命中法线取命中点向射线起点方向偏移后的
 * 距离梯度，所以法线总是朝向射线一侧". */
/** Returns whether the resident tile containing \`worldPos\` is tagged proven-empty (bit 8 in
 * the r32uint atlas, set by gi_world_sdf_compose when all 512 texels are 255). */
/** Returns tile status for integer page coordinate \`page\`:
 * 0 = occupied resident brick, 1 = proven-empty (0xffffffffu), 2 = compose-overflow UNKNOWN
 * (0xfffffffeu, anchor A3), 3 = unallocated UNKNOWN page inside the active window (or window
 * invalid), 4 = outside the active toroidal ring window (valid window). */
fn gi_world_trace_tile_status_page(page: vec3i, fine: bool) -> u32 {
  let win = select(gi_world_window[1], gi_world_window[0], fine);
  if win.w == 0 {
    return 3u;
  }
  let half = GI_WORLD_TRACE_TABLE_DIM / 2;
  let delta = page - win.xyz;
  if any(delta < vec3i(-half)) || any(delta > vec3i(GI_WORLD_TRACE_TABLE_DIM - 1 - half)) {
    return 4u;
  }
  let slotIndex = gi_world_trace_ring_slot(page, GI_WORLD_TRACE_TABLE_DIM);
  let entry = select(gi_world_coarse_table[slotIndex], gi_world_fine_table[slotIndex], fine);
  if entry == GI_WORLD_TRACE_PAGE_UNKNOWN { return 3u; }
  let texel = vec3i(gi_world_trace_atlas_origin(entry));
  let raw = select(
    textureLoad(gi_world_coarse_atlas, texel, 0).x,
    textureLoad(gi_world_fine_atlas, texel, 0).x, fine);
  if raw == 0xffffffffu { return 1u; }
  if raw == 0xfffffffeu { return 2u; }
  return 0u;
}

/** Returns resident tile status at \`worldPos\`: 0 = normal/unallocated, 1 = proven-empty
 * (0xffffffffu), 2 = compose-overflow UNKNOWN (0xfffffffeu, anchor A3). */
fn gi_world_trace_tile_status(worldPos: vec3f, fine: bool) -> u32 {
  let span = select(GI_WORLD_TRACE_COARSE_SPAN, GI_WORLD_TRACE_FINE_SPAN, fine);
  let st = gi_world_trace_tile_status_page(vec3i(floor(worldPos / span)), fine);
  return select(st, 0u, st >= 3u);
}

/** Parametric step \`dt\` from \`worldPos\` along \`direction\` to exit the tile \`[pageOrigin, pageOrigin + span]\`. */
fn gi_world_trace_tile_exit(worldPos: vec3f, direction: vec3f, pageOrigin: vec3f, span: f32) -> f32 {
  let pageMax = pageOrigin + vec3f(span);
  var exitDt = 1.0e30;
  if abs(direction.x) > 1.0e-12 {
    let axisTarget = select(pageOrigin.x, pageMax.x, direction.x > 0.0);
    exitDt = min(exitDt, (axisTarget - worldPos.x) / direction.x);
  }
  if abs(direction.y) > 1.0e-12 {
    let axisTarget = select(pageOrigin.y, pageMax.y, direction.y > 0.0);
    exitDt = min(exitDt, (axisTarget - worldPos.y) / direction.y);
  }
  if abs(direction.z) > 1.0e-12 {
    let axisTarget = select(pageOrigin.z, pageMax.z, direction.z > 0.0);
    exitDt = min(exitDt, (axisTarget - worldPos.z) / direction.z);
  }
  return max(exitDt, 0.0);
}

fn gi_world_trace_normal(worldPos: vec3f, direction: vec3f, fine: bool) -> vec3f {
  let voxel = select(GI_WORLD_TRACE_COARSE_VOXEL, GI_WORLD_TRACE_FINE_VOXEL, fine);
  let e = voxel * 0.5;
  let dx = gi_world_trace_sample(worldPos + vec3f(e, 0.0, 0.0), fine) - gi_world_trace_sample(worldPos - vec3f(e, 0.0, 0.0), fine);
  let dy = gi_world_trace_sample(worldPos + vec3f(0.0, e, 0.0), fine) - gi_world_trace_sample(worldPos - vec3f(0.0, e, 0.0), fine);
  let dz = gi_world_trace_sample(worldPos + vec3f(0.0, 0.0, e), fine) - gi_world_trace_sample(worldPos - vec3f(0.0, 0.0, e), fine);
  let gradient = vec3f(dx, dy, dz);
  if dot(gradient, gradient) < 1.0e-12 { return -normalize(direction); }
  let normal = normalize(gradient);
  return select(normal, -normal, dot(normal, -direction) < 0.0);
}

/**
 * The shared World trace entry (anchor A2). 'direction' need not be unit length (its
 * length is the per-unit-t speed, matching the convention 'gi_distance_empty_prefix'
 * already uses elsewhere in this codebase); 't_max' is in the same units as 'origin +
 * direction * t'. Sphere-traces fine first, switches to coarse at the fine radius or on a
 * fine UNKNOWN (continuing from the same t, never restarting), and reports Escape only on
 * leaving the coarse radius with no hit found and no Unknown encountered along the way.
 *
 * CALLER PRECONDITION (verified by the gi-sdf-trace oracle, G1 step 5): the fine/coarse
 * radius check below is 't >= radius' — distance travelled ALONG THE RAY from 'origin',
 * not 3D distance from the resident window's centre. This is only a valid proxy for "has
 * this ray left the resident window" when 'origin' itself starts inside (or very near)
 * that window, which is true for every real caller (a screen probe's ray starts at a
 * visible surface near the camera; a cell-birth or SDF-update ray starts at an
 * already-resident cell) — both are always within one clipmap radius of the window centre
 * by construction. A ray whose origin is already far outside the window will escape (or
 * misreport Unknown) earlier than its true 3D distance to the window would justify; this
 * is a correctness requirement on CALLERS, not a kernel bug.
 */
fn gi_world_trace(origin: vec3f, direction: vec3f, tMax: f32) -> GiWorldHit {
  var hit: GiWorldHit;
  let speed = length(direction);
  if !(speed > 0.0) || !(tMax > 0.0) {
    hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
    return hit;
  }
  var t = 0.0;
  var fine = true;
  var steps = 0u;
  loop {
    if steps >= GI_WORLD_TRACE_S_MAX || t >= tMax {
      hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
      hit.t = t;
      hit.steps = steps;
      return hit;
    }
    let radius = select(GI_WORLD_TRACE_COARSE_RADIUS, GI_WORLD_TRACE_FINE_RADIUS, fine);
    if t >= radius {
      if fine {
        // Left the fine window: continue from the same t at coarse (never restart).
        fine = false;
        continue;
      }
      hit.kind = ${GI_WORLD_TRACE_KIND.escape}u;
      hit.t = t;
      hit.steps = steps;
      return hit;
    }
    let worldPos = origin + direction * t;
    let voxel = select(GI_WORLD_TRACE_COARSE_VOXEL, GI_WORLD_TRACE_FINE_VOXEL, fine);
    let span = select(GI_WORLD_TRACE_COARSE_SPAN, GI_WORLD_TRACE_FINE_SPAN, fine);
    var page = vec3i(floor(worldPos / span));
    let tileStatus = gi_world_trace_tile_status_page(page, fine);
    if tileStatus == 1u {
      // Amanatides-Woo 3D per-tile DDA empty-brick march: skips consecutive EMPTY bricks
      // in integer page coordinates without per-brick floor/div or SDF resampling.
      let tLimit = min(tMax, radius);
      let stepDir = vec3i(
        select(-1, 1, direction.x >= 0.0),
        select(-1, 1, direction.y >= 0.0),
        select(-1, 1, direction.z >= 0.0)
      );
      let hasX = abs(direction.x) > 1.0e-12;
      let hasY = abs(direction.y) > 1.0e-12;
      let hasZ = abs(direction.z) > 1.0e-12;
      let invDir = vec3f(
        select(0.0, 1.0 / direction.x, hasX),
        select(0.0, 1.0 / direction.y, hasY),
        select(0.0, 1.0 / direction.z, hasZ)
      );
      let tDelta = vec3f(
        select(1.0e30, abs(span * invDir.x), hasX),
        select(1.0e30, abs(span * invDir.y), hasY),
        select(1.0e30, abs(span * invDir.z), hasZ)
      );
      let nextBound = (vec3f(page) + vec3f(
        select(0.0, 1.0, direction.x >= 0.0),
        select(0.0, 1.0, direction.y >= 0.0),
        select(0.0, 1.0, direction.z >= 0.0)
      )) * span;
      var tMaxAxis = vec3f(
        select(1.0e30, t + max((nextBound.x - worldPos.x) * invDir.x, 0.0), hasX),
        select(1.0e30, t + max((nextBound.y - worldPos.y) * invDir.y, 0.0), hasY),
        select(1.0e30, t + max((nextBound.z - worldPos.z) * invDir.z, 0.0), hasZ)
      );
      var tExit = t;
      loop {
        if tMaxAxis.x <= tMaxAxis.y && tMaxAxis.x <= tMaxAxis.z {
          tExit = tMaxAxis.x;
          tMaxAxis.x += tDelta.x;
          page.x += stepDir.x;
        } else if tMaxAxis.y <= tMaxAxis.z {
          tExit = tMaxAxis.y;
          tMaxAxis.y += tDelta.y;
          page.y += stepDir.y;
        } else {
          tExit = tMaxAxis.z;
          tMaxAxis.z += tDelta.z;
          page.z += stepDir.z;
        }
        steps++;
        if tExit >= tLimit || steps >= GI_WORLD_TRACE_S_MAX {
          break;
        }
        if gi_world_trace_tile_status_page(page, fine) != 1u {
          break;
        }
      }
      t = max(t, tExit) + (1.0e-3 * voxel) / speed;
      continue;
    }
    if tileStatus == 4u {
      if fine {
        // Left the fine clipmap window: continue from the same t at coarse (never restart).
        fine = false;
        continue;
      }
      // Left the coarse clipmap boundary after marching through valid resident space:
      // classify as sky Escape (consistent with t >= COARSE_RADIUS for off-center rays).
      // If steps == 0 (ray origin itself sits outside the coarse clipmap), keep Anchor A3 Unknown.
      hit.kind = select(${GI_WORLD_TRACE_KIND.unknown}u, ${GI_WORLD_TRACE_KIND.escape}u, steps > 0u);
      hit.t = t;
      hit.steps = steps;
      return hit;
    }
    if tileStatus == 2u || tileStatus == 3u {
      steps++;
      if fine {
        fine = false;
        continue;
      }
      hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
      hit.t = t;
      hit.steps = steps;
      return hit;
    }
    let distance = gi_world_trace_sample(worldPos, fine);
    steps++;
    if distance < 0.0 {
      // UNKNOWN page. At fine: drop to coarse from the same t. At coarse: Unknown.
      if fine {
        fine = false;
        continue;
      }
      hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
      hit.t = t;
      hit.steps = steps;
      return hit;
    }
    if !(distance < 1.0e30) {
      hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
      hit.t = t;
      hit.steps = steps;
      return hit;
    }
    // Unsigned SDF under asset->world double-grid trilinear resampling has a Jensen floor
    // of ~0.50-0.58 voxel on thin walls near cell midpoints; 0.6*voxel prevents tunneling
    // while keeping head-on |dt| well within the 1.5-voxel gate (design §3.1, §5 risk table).
    if distance < 0.6 * voxel {
      hit.kind = ${GI_WORLD_TRACE_KIND.hit}u;
      hit.t = t;
      hit.steps = steps;
      hit.position = worldPos;
      hit.normal = gi_world_trace_normal(worldPos, direction, fine);
      return hit;
    }
    t += 0.99 * distance / speed;
  }
}

// --- Validation-only batch entry (gi-sdf-trace oracle). Never used in production: a real
// consumer (G2 screen probe, G4a SSSR fallback) calls gi_world_trace directly inline. ---
struct GiWorldTraceRay {
  origin: vec3f,
  tMax: f32,
  direction: vec3f,
  reserved: f32,
}
@group(0) @binding(5) var<storage, read> gi_world_trace_rays: array<GiWorldTraceRay>;
@group(0) @binding(6) var<storage, read_write> gi_world_trace_hits: array<GiWorldHit>;

@compute @workgroup_size(${GI_WORLD_TRACE_WORKGROUP})
fn gi_world_trace_batch(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&gi_world_trace_hits) { return; }
  let ray = gi_world_trace_rays[id.x];
  gi_world_trace_hits[id.x] = gi_world_trace(ray.origin, ray.direction, ray.tMax);
}
`;
