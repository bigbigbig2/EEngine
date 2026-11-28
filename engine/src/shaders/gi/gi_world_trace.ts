import { MESH_SDF_BAND_BRIXELS_V1 } from "../../assets/MeshSdfFormatV1.js";
import { GI_WORLD_SDF_ATLAS_GRID, GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_TILE_BRIXELS, GI_WORLD_SDF_TILE_SPAN,
  GI_WORLD_SDF_PAGE_UNKNOWN } from "./gi_world_sdf.js";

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
 * DELIBERATE SIMPLIFICATIONS (flagged, consistent with gi_world_sdf.ts's own three):
 *
 * 1. No separate per-tile DDA skip phase. The design calls for "fine 级沿砖格做 DDA，EMPTY
 *    砖整砖跳过；有槎的砖在砖内 sphere tracing" — a two-phase walk where empty tiles are
 *    skipped as whole units before sphere tracing begins inside occupied ones. This
 *    implementation does NOT distinguish EMPTY from resident tiles in the page table (G1
 *    step 2 never writes an EMPTY sentinel back from the compose kernel — see that file's
 *    own gap note) and instead runs one uniform sphere trace everywhere: a tile with no
 *    real geometry simply reports its maximum band distance at every texel, so the sphere
 *    trace advances by the full band width through it, which is CORRECT (produces the same
 *    Hit/Escape/Unknown classification and intersection point) but less *step-efficient*
 *    than a true per-tile DDA skip. This is a performance simplification only, deferred to
 *    calibration once G1 step 5 has real ns/ray numbers to judge whether it matters.
 *
 * 2. Nearest-voxel (not trilinear) atlas sampling, for the same reason flagged in
 *    gi_world_sdf.ts's own second simplification: consistent, conservative, cheaper.
 *
 * 3. The atlas is `r8uint`: sampling uses `textureLoad` (integer, unfiltered) with a
 *    manual central-difference gradient for the hit normal, not a filtered texture
 *    sampler.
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
const GI_WORLD_TRACE_TILE_SPAN: f32 = ${GI_WORLD_SDF_TILE_SPAN}.0;
const GI_WORLD_TRACE_BAND_VOXELS: f32 = ${MESH_SDF_BAND_BRIXELS_V1}.0;
const GI_WORLD_TRACE_FINE_VOXEL: f32 = ${FINE_VOXEL};
const GI_WORLD_TRACE_COARSE_VOXEL: f32 = ${COARSE_VOXEL};
const GI_WORLD_TRACE_FINE_SPAN: f32 = ${FINE_PAGE_SPAN};
const GI_WORLD_TRACE_COARSE_SPAN: f32 = ${COARSE_PAGE_SPAN};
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
  return vec3u((local % GI_WORLD_TRACE_ATLAS_GRID) * GI_WORLD_TRACE_TILE_BRIXELS,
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
  let slotIndex = gi_world_trace_ring_slot(page, GI_WORLD_TRACE_TABLE_DIM);
  let entry = select(gi_world_coarse_table[slotIndex], gi_world_fine_table[slotIndex], fine);
  if entry == GI_WORLD_TRACE_PAGE_UNKNOWN { return -1.0; }
  let pageOrigin = vec3f(page) * span;
  let nearest = clamp(round((worldPos - pageOrigin) / voxel), vec3f(0.0), vec3f(f32(GI_WORLD_TRACE_TILE_BRIXELS) - 1.0));
  let texel = vec3i(gi_world_trace_atlas_origin(entry)) + vec3i(nearest);
  let quantized = select(
    textureLoad(gi_world_coarse_atlas, texel, 0).x,
    textureLoad(gi_world_fine_atlas, texel, 0).x, fine);
  let samplePosition = pageOrigin + nearest * voxel;
  let numericMargin = 1.0e-6 * (length(worldPos) + length(pageOrigin) + length(samplePosition) + voxel);
  let distance = f32(quantized) * (GI_WORLD_TRACE_BAND_VOXELS / 255.0) * voxel;
  return max(0.0, distance - length(worldPos - samplePosition) - numericMargin);
}

/** Central-difference gradient of the sampled field at 'worldPos', as the hit normal.
 * Always re-oriented to face the ray's origin side (unsigned SDF: the only side a sphere
 * trace can approach from), per design §3.1 "命中法线取命中点向射线起点方向偏移后的
 * 距离梯度，所以法线总是朝向射线一侧". */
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
    if distance < 0.5 * voxel {
      hit.kind = ${GI_WORLD_TRACE_KIND.hit}u;
      hit.t = t;
      hit.steps = steps;
      hit.position = worldPos;
      hit.normal = gi_world_trace_normal(worldPos, direction, fine);
      return hit;
    }
    t += 0.99 * distance / speed;
  }
  hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
  return hit;
}

// --- Validation-only batch entry (gi-sdf-trace oracle). Never used in production: a real
// consumer (G2 screen probe, G4a SSSR fallback) calls gi_world_trace directly inline. ---
struct GiWorldTraceRay {
  origin: vec3f,
  tMax: f32,
  direction: vec3f,
  reserved: f32,
}
@group(0) @binding(4) var<storage, read> gi_world_trace_rays: array<GiWorldTraceRay>;
@group(0) @binding(5) var<storage, read_write> gi_world_trace_hits: array<GiWorldHit>;

@compute @workgroup_size(${GI_WORLD_TRACE_WORKGROUP})
fn gi_world_trace_batch(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&gi_world_trace_hits) { return; }
  let ray = gi_world_trace_rays[id.x];
  gi_world_trace_hits[id.x] = gi_world_trace(ray.origin, ray.direction, ray.tMax);
}
`;
