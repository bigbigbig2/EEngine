import { GI_WORLD_STORE_WGSL } from "../../render/gi/GiWorldAbi.js";

/** Binding declarations for a world store consumer. Names are fixed because the
 * trace/sample library below addresses them directly. */
export interface GiWorldBindingLayout {
  readonly group: number;
  /** Uniform GiWorldParams. */
  readonly params: number;
  /** Composed distance field (f32 per voxel). */
  readonly field: number;
  /** Ring row keys (vec4u). */
  readonly rows: number;
  /** Brick radiance cache, required by GI_WORLD_CACHE_WGSL (read_write layout entry). */
  readonly cache?: number;
  /** Atomic cache accumulator, required by GI_WORLD_CACHE_ACCUMULATE_WGSL. */
  readonly cacheAccumulate?: number;
}

export function giWorldBindingsWgsl(layout: GiWorldBindingLayout): string {
  const cache =
    layout.cache === undefined
      ? ""
      : `@group(${layout.group}) @binding(${layout.cache})
var<storage, read_write> gi_world_cache: array<u32>;`;
  const accumulate =
    layout.cacheAccumulate === undefined
      ? ""
      : `@group(${layout.group}) @binding(${layout.cacheAccumulate})
var<storage, read_write> gi_world_cache_accumulate: array<atomic<u32>>;`;
  return /* wgsl */ `
// World store
@group(${layout.group}) @binding(${layout.params})
var<uniform> gi_world: GiWorldParams;

@group(${layout.group}) @binding(${layout.field})
var<storage, read> gi_world_field: array<f32>;

@group(${layout.group}) @binding(${layout.rows})
var<storage, read> gi_world_rows: array<vec4u>;
${cache}
${accumulate}
`;
}

/**
 * World trace and world sample library (GI P2-3, mesh SDF world).
 *
 * The world is a clipmap of dense distance fields composed from the mesh SDF
 * (gi_sdf_compose): every voxel holds a lower bound of the distance to the nearest
 * surface. One lane per ray, fixed step limit, sphere tracing:
 *   - start on the finest level whose window holds the point (and every voxel of its
 *     trilinear footprint is composed), never returning to a finer level;
 *   - read the trilinear distance d. At a surface the trilinear interpolation of an
 *     unsigned field overshoots by up to half a voxel (a sheet between two samples),
 *     so the step is e = d - half a voxel; e below half a voxel of the level is a Hit,
 *     otherwise advance by e. A step above one brick of the level climbs one
 *     level (larger steps, coarser surfaces); a point outside the window or in a
 *     brick not composed yet is answered one level coarser (`fallback` = 1);
 *   - Miss: the ray left the coarsest window or reached t_max (sky);
 *   - Exhausted: the step limit ran out (callers read the brick radiance cache).
 * A not yet composed brick on the coarsest level is crossed in half-brick steps.
 *
 * Positions are voxel accurate. Callers offset the origin along the surface
 * normal (half a voxel plus one) so an unsigned field does not hit its own surface.
 * Requires giWorldBindingsWgsl(...) declarations in the same module.
 */
export const GI_WORLD_TRACE_WGSL = /* wgsl */ `
${GI_WORLD_STORE_WGSL}

struct GiTraceResult {
  status: u32,
  t: f32,
  steps: u32,
  level: u32,
  // 1 when the ray was answered by a coarser level because a brick was pending.
  fallback: u32,
  // Diagnostics (GI trace stats): field samples taken (gi_world_sample calls of the
  // step loop, climbs and descents included) and trace restarts (continued level,
  // surface skip). Free to compute; only written out when trace stats are enabled.
  samples: u32,
  restarts: u32,
}

const GI_SAMPLE_OK: u32 = 0u;
const GI_SAMPLE_OUTSIDE: u32 = 1u;
const GI_SAMPLE_PENDING: u32 = 2u;

struct GiFieldSample {
  status: u32,
  d: f32,
}

fn gi_world_voxel_size(level: u32) -> f32 {
  return gi_world.scale.x * exp2(f32(level));
}

fn gi_world_wrap(coord: vec3i, dimension: i32) -> vec3u {
  return vec3u(((coord % vec3i(dimension)) + vec3i(dimension)) % vec3i(dimension));
}

// Ring row of a brick coordinate; also the brick radiance cache index.
fn gi_world_row(level: u32, coord: vec3i) -> u32 {
  let dimension = gi_world.grid.y;
  let wrapped = gi_world_wrap(coord, i32(dimension));
  return level * dimension * dimension * dimension + wrapped.x + dimension * (wrapped.y + dimension * wrapped.z);
}

fn gi_world_in_window(level: u32, coord: vec3i) -> bool {
  let origin = gi_world.origins[level].xyz;
  return all(coord >= origin) && all(coord < origin + vec3i(i32(gi_world.grid.y)));
}

// The row of a brick holds exactly that brick's composed voxels.
fn gi_world_row_ready(level: u32, coord: vec3i) -> bool {
  let row = gi_world_rows[gi_world_row(level, coord)];
  return row.w == GI_ROW_COMPOSED && all(bitcast<vec3i>(row.xyz) == coord);
}

// Brick of a level that owns world point p.
fn gi_world_brick(level: u32, p: vec3f) -> vec3i {
  return vec3i(floor(p / (gi_world_voxel_size(level) * 8.0)));
}

fn gi_world_field_index(level: u32, voxel: vec3i) -> u32 {
  let dimension = gi_world.grid.y * 8u;
  let w = gi_world_wrap(voxel, i32(dimension));
  return level * gi_world.counts.y + w.x + dimension * (w.y + dimension * w.z);
}

// Trilinear distance at p on one level; every corner's brick must be composed.
fn gi_world_sample(level: u32, p: vec3f) -> GiFieldSample {
  let v = gi_world_voxel_size(level);
  let g = p / v - vec3f(0.5);
  let base = vec3i(floor(g));
  let f = g - floor(g);
  var checked = vec3i(2147483647);
  var sum = 0.0;
  for (var corner = 0u; corner < 8u; corner++) {
    let offset = vec3i(i32(corner & 1u), i32((corner >> 1u) & 1u), i32(corner >> 2u));
    let voxel = base + offset;
    let brick = vec3i(floor(vec3f(voxel) / 8.0));
    if (any(brick != checked)) {
      if (!gi_world_in_window(level, brick)) {
        return GiFieldSample(GI_SAMPLE_OUTSIDE, 0.0);
      }
      if (!gi_world_row_ready(level, brick)) {
        return GiFieldSample(GI_SAMPLE_PENDING, 0.0);
      }
      checked = brick;
    }
    let w = mix(1.0 - f, f, vec3f(offset));
    sum += gi_world_field[gi_world_field_index(level, voxel)] * w.x * w.y * w.z;
  }
  return GiFieldSample(GI_SAMPLE_OK, sum);
}

// Unit gradient of the field at p (central differences); zero where not sampled.
fn gi_world_normal(level: u32, p: vec3f) -> vec3f {
  let e = gi_world_voxel_size(level);
  var gradient = vec3f(0.0);
  for (var axis = 0u; axis < 3u; axis++) {
    var delta = vec3f(0.0);
    delta[axis] = e;
    let a = gi_world_sample(level, p + delta);
    let b = gi_world_sample(level, p - delta);
    if (a.status != GI_SAMPLE_OK || b.status != GI_SAMPLE_OK) {
      return vec3f(0.0);
    }
    gradient[axis] = a.d - b.d;
  }
  let magnitude = sqrt(dot(gradient, gradient));
  return select(vec3f(0.0), gradient / max(magnitude, 1e-8), magnitude > 1e-8);
}

// direction must be unit length; t is distance along it.
fn gi_world_trace(origin: vec3f, direction: vec3f, t_max: f32, seed: u32) -> GiTraceResult {
  return gi_world_trace_level(origin, direction, t_max, seed, 0u);
}

// A ray that exhausts its step budget among dense geometry continues from its end
// point one clipmap level coarser (larger steps; one level keeps the W1 error at 2x, not 4x), so it still reaches a hit or the
// sky; a ray still exhausted there reads the brick radiance cache.
fn gi_world_trace_continued(origin: vec3f, direction: vec3f, t_max: f32, seed: u32) -> GiTraceResult {
  var hit = gi_world_trace_level(origin, direction, t_max, seed, 0u);
  if (hit.status == GI_TRACE_EXHAUSTED && hit.t < t_max) {
    let start = hit.t;
    let coarse = min(hit.level + 1u, gi_world.grid.x - 1u);
    var next = gi_world_trace_level(origin + direction * start, direction, max(t_max - start, 0.0), seed, coarse);
    next.t += start;
    next.steps += hit.steps;
    next.samples += hit.samples;
    next.restarts = hit.restarts + 1u;
    next.fallback = max(next.fallback, hit.fallback);
    hit = next;
  }
  return hit;
}

fn gi_world_trace_level(origin: vec3f, direction: vec3f, t_max: f32, seed: u32, first_level: u32) -> GiTraceResult {
  var result = GiTraceResult(GI_TRACE_EXHAUSTED, 0.0, 0u, first_level, 0u, 0u, 0u);
  var samples = 0u;
  let max_steps = gi_world.grid.z;
  let levels = gi_world.grid.x;
  var t = 0.0;
  var level = first_level;
  var steps = 0u;
  var fallback = 0u;
  loop {
    if (t >= t_max) {
      result.status = GI_TRACE_MISS;
      t = t_max;
      break;
    }
    if (steps >= max_steps) {
      result.status = GI_TRACE_EXHAUSTED;
      break;
    }
    steps++;
    let p = origin + direction * t;
    var s = gi_world_sample(level, p);
    samples++;
    while (s.status != GI_SAMPLE_OK && level + 1u < levels) {
      if (s.status == GI_SAMPLE_PENDING) {
        fallback = 1u;
      }
      level++;
      s = gi_world_sample(level, p);
      samples++;
    }
    var v = gi_world_voxel_size(level);
    // Near a surface on a climbed level: descend while the finer level holds p, so a hit
    // is only confirmed on the finest composed level (a coarse d < v seals gaps < v).
    // The floor is level 0, not first_level: a continued trace (first_level > 0) must also
    // confirm hits on the finest composed level, or its coarse d < v seals slits.
    while (s.status == GI_SAMPLE_OK && level > 0u && s.d < 2.0 * v) {
      let finer = gi_world_sample(level - 1u, p);
      samples++;
      if (finer.status != GI_SAMPLE_OK) {
        break;
      }
      level--;
      s = finer;
      v = gi_world_voxel_size(level);
    }
    if (s.status == GI_SAMPLE_OUTSIDE) {
      // Left the coarsest window: the caller reads its environment.
      result.status = GI_TRACE_MISS;
      break;
    }
    if (s.status == GI_SAMPLE_PENDING) {
      // Coarsest brick not composed yet: stop here instead of stepping blind (that
      // crossed walls); the caller reads the brick cache or last frame's radiance.
      fallback = 1u;
      result.status = GI_TRACE_EXHAUSTED;
      break;
    }
    // Trilinear interpolation of the corner distances over-estimates the true distance
    // by up to half the voxel diagonal, (sqrt(3) / 2) v, so the safe step subtracts it.
    let e = s.d - 0.8660254 * v;
    // Hit within one voxel of the field (unchanged from the 0.5 v form: d < v).
    if (s.d < v) {
      result.status = GI_TRACE_HIT;
      break;
    }
    if (e > 8.0 * v && level + 1u < levels) {
      // Far from every surface of this level: climb (descent happens near surfaces above).
      level++;
    }
    t += e;
  }
  result.t = t;
  result.steps = steps;
  result.level = level;
  result.fallback = fallback;
  result.samples = samples;
  return result;
}
`;

/**
 * Brick radiance cache (GI world V4 stage 2, kept by P2). One entry per ring row:
 * incident radiance at the brick as RGB L1 SH (c00, c1 along x/y/z; the value
 * looking along d is 0.282095 c00 + 0.488603 dot(c1, d)) and the sky visibility of
 * the samples, f32. Written by screen probes; a query in a brick without samples is
 * answered by the next coarser level. Requires the `cache` binding. An entry belongs
 * to a brick only while its key hash matches.
 */
export const GI_WORLD_CACHE_WGSL = /* wgsl */ `
struct GiCacheSample {
  valid: bool,
  radiance: vec3f,
  sky: f32,
}

fn gi_world_cache_key(level: u32, coord: vec3i) -> u32 {
  let c = bitcast<vec3u>(coord);
  return gi_pcg(gi_pcg(gi_pcg(c.x ^ (level * 0x9e3779b9u)) ^ c.y) ^ c.z) | 1u;
}

// c00, c1 x, c1 y, c1 z of an entry.
fn gi_world_cache_coefficients(entry: u32) -> array<vec3f, 4> {
  var sh: array<vec3f, 4>;
  for (var i = 0u; i < 4u; i++) {
    sh[i] = bitcast<vec3f>(vec3u(gi_world_cache[entry + i * 3u], gi_world_cache[entry + i * 3u + 1u],
      gi_world_cache[entry + i * 3u + 2u]));
  }
  return sh;
}

// First entry with a resolved frame of the finest composed brick containing p.
fn gi_world_cache_entry(p: vec3f) -> u32 {
  for (var level = 0u; level < gi_world.grid.x; level++) {
    let coord = gi_world_brick(level, p);
    if (!gi_world_in_window(level, coord) || !gi_world_row_ready(level, coord)) {
      continue;
    }
    let entry = gi_world_row(level, coord) * GI_CACHE_WORDS;
    if (gi_world_cache[entry + 14u] != gi_world_cache_key(level, coord) || gi_world_cache[entry + 13u] == 0u) {
      continue;
    }
    return entry;
  }
  return GI_INVALID;
}

// Radiance arriving at p from the direction looked along.
fn gi_world_cache_sample(p: vec3f, direction: vec3f) -> GiCacheSample {
  let entry = gi_world_cache_entry(p);
  if (entry == GI_INVALID) {
    return GiCacheSample(false, vec3f(0.0), 0.0);
  }
  let sh = gi_world_cache_coefficients(entry);
  let value = 0.282095 * sh[0] + 0.488603 * (sh[1] * direction.x + sh[2] * direction.y + sh[3] * direction.z);
  return GiCacheSample(true, max(value, vec3f(0.0)), clamp(bitcast<f32>(gi_world_cache[entry + 12u]), 0.0, 1.0));
}

// Incident irradiance / pi along n (cosine-convolved L1: A0 = pi, A1 = 2 pi / 3);
// a = 1 where an entry exists. Screen pixel fallback without probe support.
fn gi_world_cache_irradiance(p: vec3f, n: vec3f) -> vec4f {
  let entry = gi_world_cache_entry(p);
  if (entry == GI_INVALID) {
    return vec4f(0.0);
  }
  let sh = gi_world_cache_coefficients(entry);
  let value = 0.282095 * sh[0] + (2.0 / 3.0) * 0.488603 * (sh[1] * n.x + sh[2] * n.y + sh[3] * n.z);
  return vec4f(max(value, vec3f(0.0)), 1.0);
}
`;

/** Cache writers: one sample of incident radiance SH and sky visibility, added to the
 * frame's accumulator of a ring row (relative fixed point, see GI_WORLD_STORE_ABI).
 * Requires the `cacheAccumulate` binding; the next frame's cache_resolve folds it. */
export const GI_WORLD_CACHE_ACCUMULATE_WGSL = /* wgsl */ `
fn gi_world_cache_row(p: vec3f) -> u32 {
  for (var level = 0u; level < gi_world.grid.x; level++) {
    let coord = gi_world_brick(level, p);
    if (gi_world_in_window(level, coord) && gi_world_row_ready(level, coord)) {
      return gi_world_row(level, coord);
    }
  }
  return GI_INVALID;
}

// sh: c00, c1 x, c1 y, c1 z of the incident radiance; sky in [0, 1]. The first
// sampled frame of a row only records its peak (no scale yet).
fn gi_world_cache_add_row(row: u32, sh: array<vec3f, 4>, sky: f32) {
  if (row == GI_INVALID || !gi_finite3(sh[0]) || !gi_finite3(sh[1]) || !gi_finite3(sh[2]) ||
      !gi_finite3(sh[3]) || !(sky >= 0.0)) {
    return;
  }
  let base = row * GI_CACHE_ACCUMULATE_WORDS;
  var peak = 1e-30;
  for (var i = 0u; i < 4u; i++) {
    peak = max(peak, max(max(abs(sh[i].x), abs(sh[i].y)), abs(sh[i].z)));
  }
  // Positive f32 bit patterns order like their values.
  atomicMax(&gi_world_cache_accumulate[base + 14u], bitcast<u32>(peak));
  let scale = bitcast<f32>(atomicLoad(&gi_world_cache_accumulate[base + 15u]));
  if (!(scale > 0.0)) {
    return;
  }
  if (atomicAdd(&gi_world_cache_accumulate[base + 13u], 1u) >= GI_CACHE_MAX_SAMPLES) {
    return;
  }
  for (var i = 0u; i < 4u; i++) {
    for (var c = 0u; c < 3u; c++) {
      let fixed = i32(round(clamp(sh[i][c] / scale, -4.0, 4.0) * GI_CACHE_FIXED));
      atomicAdd(&gi_world_cache_accumulate[base + i * 3u + c], bitcast<u32>(fixed));
    }
  }
  atomicAdd(&gi_world_cache_accumulate[base + 12u], u32(round(min(sky, 1.0) * GI_CACHE_FIXED)));
}

// Sample at a point: the finest composed brick containing it.
fn gi_world_cache_add(p: vec3f, sh: array<vec3f, 4>, sky: f32) {
  gi_world_cache_add_row(gi_world_cache_row(p), sh, sky);
}
`;

/** Standalone batch kernel: one lane per ray, single pass. Used by isolation
 * oracles and throughput measurement; screen probes compose the library above.
 * Result per ray: status | level << 8 | fallback << 16, steps, t (f32 bits),
 * and the hit normal packed as unorm 10:10:10 (0 for a non-hit). */
export function giWorldTraceBatchWgsl(): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${giWorldBindingsWgsl({ group: 0, params: 0, field: 1, rows: 2 })}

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
  var normal = 0u;
  if (hit.status == GI_TRACE_HIT) {
    let n = gi_world_normal(hit.level, ray.origin.xyz + ray.direction.xyz * hit.t) * 0.5 + vec3f(0.5);
    let q = vec3u(clamp(n, vec3f(0.0), vec3f(1.0)) * 1023.0 + vec3f(0.5));
    normal = q.x | (q.y << 10u) | (q.z << 20u) | (1u << 30u);
  }
  gi_trace_results[id.x] = vec4u(hit.status | (hit.level << 8u) | (hit.fallback << 16u), hit.steps, bitcast<u32>(hit.t), normal);
}
`;
}
