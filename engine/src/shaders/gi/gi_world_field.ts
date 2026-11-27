import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { GI_SCENE_MATERIAL_WGSL } from "./gi_scene_material.js";
import { GI_PROBE_TRANSPORT_WGSL } from "./gi_probe_transport.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";

/**
 * Camera-centred probe clipmap: GI_WORLD_LEVELS nested GI_WORLD_GRID³ lattices sharing one
 * centre, spacing doubling per level. `lattice.xyz` is the level-0 origin, `lattice.w` its
 * spacing. Probe index = level * GRID³ + (z * GRID + y) * GRID + x.
 */
export const GI_WORLD_GRID = 8;
export const GI_WORLD_LEVELS = 4;
export const GI_WORLD_LEVEL_PROBES = GI_WORLD_GRID ** 3;
export const GI_WORLD_PROBES = GI_WORLD_LEVELS * GI_WORLD_LEVEL_PROBES;
/** Level-0 origin keeping all levels centred on `center`. */
export function giWorldLattice(center: readonly [number, number, number], spacing: number): [number, number, number, number] {
  const half = (GI_WORLD_GRID - 1) * 0.5 * spacing;
  return [center[0] - half, center[1] - half, center[2] - half, spacing];
}
export const GI_WORLD_RAYS_PER_PROBE = 128;
/** Coarsest level World multi-bounce reads at a probe-ray hit (B1 first-bounce scope). Coarser
 * levels (2 m cells and up) cannot resolve wall-thick occluders in their 6x6 distance moments and
 * inject outside light into closed rooms, so a hit covered only by level >= 2 is lit by a traced
 * sky ray instead, like a hit outside the clipmap. */
export const GI_WORLD_BOUNCE_MAX_LEVEL = 1;
/** Design lighting queue Q: sun + sky rays per World update. One sun and at most one sky ray per
 * primary ray, so admitting the primary batch admits its lighting rays. */
export const GI_WORLD_LIGHTING_QUEUE = 16384;
/** Long-run accumulation cap (design §World update model): an epoch stops tracing after this
 * many lattice cycles; the same value caps each bin's accumulated weight. */
export const GI_WORLD_HISTORY_CYCLES = 4;
export const GI_WORLD_DIRECTION_SIDE = 6;
export const GI_WORLD_DIRECTIONS = GI_WORLD_DIRECTION_SIDE ** 2;
export const GI_WORLD_FIELD_BYTES = GI_WORLD_PROBES * GI_WORLD_DIRECTIONS * 16;
/** Distance moments: (mean, mean square, accumulated cycles, 0) per probe and octahedral bin. */
export const GI_WORLD_MOMENT_BYTES = GI_WORLD_PROBES * GI_WORLD_DIRECTIONS * 16;
export const GI_WORLD_PLACEMENT_BYTES = GI_WORLD_PROBES * 16;
export const GI_WORLD_FIELD_WORKGROUP = 32;
export const GI_WORLD_MAX_LIGHTING_RAYS = GI_WORLD_PROBES * GI_WORLD_RAYS_PER_PROBE * 2;
/** Emitter list N_E: opaque static emissive instances of one World epoch, sampled from each probe
 * by bounding cone (GI B1 emitter sampling). Instances past it keep the uniform estimate only. */
export const GI_WORLD_EMITTERS = 64;
/** Cone rays per probe (K) toward the emitter list, balance-MIS combined with the uniform rays
 * on the emitted (Le) term only. Sun, sky and field terms stay uniform-only. */
export const GI_WORLD_EMITTER_RAYS_PER_PROBE = 16;
/** Design emitter queue E (gi.md budget, user-approved 2026-11-27): cone rays per World update,
 * independent of Q. Budgeted 32 x 16 = 512, candidate 64 x 16 = 1,024. */
export const GI_WORLD_EMITTER_QUEUE = 1024;
/** Emitter list: header vec4f (count, overflow, candidates, capacity), then per emitter
 * vec4f (sphere centre, radius) and vec4f (emission bound, ordinal, 0, 0). */
export const GI_WORLD_EMITTER_LIST_BYTES = (1 + 2 * GI_WORLD_EMITTERS) * 16;
/** Per cone lane: vec4f (MIS-weighted Le, status) and vec4f (direction, selected index + 1). */
export const GI_WORLD_EMITTER_LANE_BYTES = 32;
/** Emitter flags in GiFieldSettings.update.y. */
export const GI_WORLD_EMITTER_ENABLED = 1;
/** Validation only: every cone lane reports Unknown (probes fall back to the uniform weight). */
export const GI_WORLD_EMITTER_FORCE_UNKNOWN = 2;

export const GI_MASK_CONTINUATION_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
@group(0) @binding(0) var<storage, read> inputs: array<GiSceneRay>;
@group(0) @binding(1) var<storage, read_write> hits: array<GiSceneHit>;
@group(0) @binding(2) var<storage, read> coverage: array<GiSceneMaterial>;
@group(0) @binding(3) var<storage, read_write> nextRays: array<GiSceneRay>;
@group(0) @binding(4) var<storage, read> nextHits: array<GiSceneHit>;
fn gi_needs_coverage(hit: GiSceneHit) -> bool {
  return hit.identity.x == 1u && (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
}

@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_continue_mask(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&hits) { return; }
  let hit = hits[id.x];
  var ray: GiSceneRay;
  if gi_needs_coverage(hit) && coverage[id.x].emission.w == 1.0 {
    ray = inputs[id.x];
    ray.originNear.w = hit.surface.x;
    ray.rules.x = (ray.rules.x & 15u) | ((hit.identity.y + 1u) << 4u);
    ray.rules.w = hit.geometry.z;
  } else if gi_needs_coverage(hit) && coverage[id.x].emission.w != 2.0 {
    hits[id.x].identity.x = 2u;
  }
  nextRays[id.x] = ray;
}

@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_resolve_mask(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&hits) { return; }
  if !gi_needs_coverage(hits[id.x]) || nextRays[id.x].directionFar.w == 0.0 { return; }
  hits[id.x] = nextHits[id.x];
  if gi_needs_coverage(hits[id.x]) && coverage[id.x].emission.w != 2.0 {
    hits[id.x].identity.x = 2u;
  }
}
`;

export const GI_WORLD_FIELD_SETTINGS_WGSL = /* wgsl */ `
struct GiFieldSettings {
  lattice: vec4f,
  sun: vec4f,
  energy: vec4f,
  sequence: vec4u,
  update: vec4u,
}
const GI_FIELD_RAYS: u32 = ${GI_WORLD_RAYS_PER_PROBE}u;
const GI_FIELD_GRID: u32 = ${GI_WORLD_GRID}u;
const GI_FIELD_LEVELS: u32 = ${GI_WORLD_LEVELS}u;
// Coarsest level a World probe-ray hit reads its multi-bounce irradiance from.
const GI_FIELD_BOUNCE_MAX_LEVEL: u32 = ${GI_WORLD_BOUNCE_MAX_LEVEL}u;
const GI_FIELD_LEVEL_PROBES: u32 = ${GI_WORLD_LEVEL_PROBES}u;
const GI_FIELD_SIDE: u32 = ${GI_WORLD_DIRECTION_SIDE}u;
const GI_FIELD_BINS: u32 = ${GI_WORLD_DIRECTIONS}u;
const GI_FIELD_HISTORY: f32 = ${GI_WORLD_HISTORY_CYCLES}.0;
// Minimum accumulated valid weight for a direction bin to contribute to a View.
const GI_FIELD_MIN_SUPPORT: f32 = 0.5;
fn gi_probe_level(probe: u32) -> u32 {
  return probe / GI_FIELD_LEVEL_PROBES;
}
fn gi_level_spacing(level: u32, lattice: vec4f) -> f32 {
  return lattice.w * f32(1u << level);
}
// Level 0 is lattice.xyz. Coarser levels snap to their own spacing around the level-0 centre
// (world-stable keys): a recentred epoch moves every level by whole cells, so the previous
// field seeds the probes both lattices share. Level L spans [floor(c / s) - 3, + 4] cells, which
// keeps each finer level nested. The centre is a multiple of the level-0 spacing (exact floor).
fn gi_level_origin(level: u32, lattice: vec4f) -> vec3f {
  if level == 0u {
    return lattice.xyz;
  }
  let spacing = gi_level_spacing(level, lattice);
  let center = lattice.xyz + vec3f(f32(GI_FIELD_GRID - 1u) * 0.5 * lattice.w);
  return (floor(center / spacing) - vec3f(f32(GI_FIELD_GRID / 2u - 1u))) * spacing;
}
fn gi_probe_coord(probe: u32) -> vec3u {
  let index = probe % GI_FIELD_LEVEL_PROBES;
  return vec3u(index % GI_FIELD_GRID, (index / GI_FIELD_GRID) % GI_FIELD_GRID, index / (GI_FIELD_GRID * GI_FIELD_GRID));
}
fn gi_probe_index(level: u32, coord: vec3u) -> u32 {
  return level * GI_FIELD_LEVEL_PROBES + (coord.z * GI_FIELD_GRID + coord.y) * GI_FIELD_GRID + coord.x;
}
fn gi_probe_position(probe: u32, lattice: vec4f) -> vec3f {
  let level = gi_probe_level(probe);
  return gi_level_origin(level, lattice) + vec3f(gi_probe_coord(probe)) * gi_level_spacing(level, lattice);
}
// Lattice coordinates of a point in one level.
fn gi_level_grid(point: vec3f, level: u32, lattice: vec4f) -> vec3f {
  return (point - gi_level_origin(level, lattice)) / gi_level_spacing(level, lattice);
}
// Finest level whose interpolation cells contain the point, GI_FIELD_LEVELS when none.
fn gi_field_level(point: vec3f, lattice: vec4f) -> u32 {
  for (var level = 0u; level < GI_FIELD_LEVELS; level++) {
    let grid = gi_level_grid(point, level, lattice);
    if all(grid >= vec3f(0.0)) && all(grid <= vec3f(f32(GI_FIELD_GRID - 1u))) {
      return level;
    }
  }
  return GI_FIELD_LEVELS;
}
fn gi_probe_origin(probe: u32, lattice: vec4f, placement: vec4f) -> vec3f {
  return select(gi_probe_position(probe, lattice), placement.xyz, placement.w == 1.0);
}
`;

/** Emitter sampling helpers, composed into giWorldFieldWgsl after its bindings. */
const GI_WORLD_EMITTER_WGSL = /* wgsl */ `
// Emitter sampling (GI B1, plan option 2). Probe-origin bounding-cone sampling of the bounded
// emitter list, balance-MIS combined with the uniform probe rays on the emitted (Le) term only.
// Selection weight of emitter e is bound_e * cone_e, cone_e the solid angle of its bounding sphere;
// the direction is uniform in that cone, so the cone strategy density of e is
// sel_e / cone_e = bound_e / total, constant over directions. A lane only counts when it hits its
// selected instance's front face; any other outcome is a known zero for the Le term, whose
// remaining directions the uniform rays estimate. Unknown lanes void the strategy for the probe's
// update: uniform hits keep weight 1 (the unweighted estimate), never a written zero.
const GI_EMITTER_CAPACITY: u32 = ${GI_WORLD_EMITTERS}u;
const GI_EMITTER_RAYS: u32 = ${GI_WORLD_EMITTER_RAYS_PER_PROBE}u;
const GI_EMITTER_ENABLED: u32 = ${GI_WORLD_EMITTER_ENABLED}u;
const GI_EMITTER_FORCE_UNKNOWN: u32 = ${GI_WORLD_EMITTER_FORCE_UNKNOWN}u;

// Solid angle of the cone bounding a sphere (xyz centre, w radius); the whole sphere of
// directions when the origin is inside it.
fn gi_emitter_solid_angle(origin: vec3f, sphere: vec4f) -> f32 {
  let offset = sphere.xyz - origin;
  let distanceSquared = dot(offset, offset);
  let radiusSquared = sphere.w * sphere.w;
  if distanceSquared <= radiusSquared {
    return 12.56637061;
  }
  let cosMax = sqrt(max(0.0, 1.0 - radiusSquared / distanceSquared));
  return 6.283185307 * (1.0 - cosMax);
}

// N * p_u: uniform rays per probe times the uniform sphere density 1 / 4pi.
fn gi_emitter_uniform_density() -> f32 {
  return f32(GI_FIELD_RAYS) / 12.56637061;
}

// Balance-heuristic weight of a uniform ray that hit an emitter with cone density coneDensity.
fn gi_emitter_uniform_weight(coneDensity: f32) -> f32 {
  let uniformDensity = gi_emitter_uniform_density();
  return uniformDensity / (uniformDensity + f32(GI_EMITTER_RAYS) * coneDensity);
}

// Cone lane outcome is known: absent, miss, back face, another instance, or the selected
// instance with an evaluated material. Unresolved hits and unevaluated materials are Unknown.
fn gi_emitter_lane_known(lane: u32) -> bool {
  if (field.update.y & GI_EMITTER_FORCE_UNKNOWN) != 0u {
    return false;
  }
  if emitterLanes[lane * 2u].w == 0.0 {
    return true;
  }
  let hit = emitterHits[lane];
  if hit.identity.x == 0u {
    return true;
  }
  if hit.identity.x != 1u {
    return false;
  }
  if hit.surface.w == 0.0 || f32(hit.identity.y) != emitterLanes[lane * 2u + 1u].y {
    return true;
  }
  return emitterMaterial[lane].diffuse.w == 1.0;
}

// Lane layout (GI_WORLD_EMITTER_LANE_BYTES): [2l] = (weighted Le estimate, traced),
// [2l + 1] = (probe selection total, selected ordinal, selected bound, selected cone solid angle).
// gi_resolve_emitters zeroes every [2l + 1] of a probe whose strategy is void, so after it the
// first lane's total alone says whether the probe's cone strategy holds.
fn gi_emitter_probe_active(localProbe: u32) -> bool {
  return emitterLanes[localProbe * GI_EMITTER_RAYS * 2u + 1u].x > 0.0;
}

// Cone density of the listed instance ordinal for a batch probe; 0 when the instance is not
// listed or the probe's strategy is void (the uniform weight is then 1).
fn gi_emitter_cone_density(localProbe: u32, ordinal: u32) -> f32 {
  let total = emitterLanes[localProbe * GI_EMITTER_RAYS * 2u + 1u].x;
  if !(total > 0.0) {
    return 0.0;
  }
  let count = min(u32(emitters[0].x), GI_EMITTER_CAPACITY);
  for (var entry = 0u; entry < count; entry++) {
    let record = emitters[2u + entry * 2u];
    if u32(record.y) == ordinal {
      return record.x / total;
    }
  }
  return 0.0;
}
`;

export function giWorldFieldWgsl(physical: boolean): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${GI_PROBE_TRANSPORT_WGSL}
${GI_WORLD_FIELD_SETTINGS_WGSL}
${giWorldEnvironmentWgsl(physical)}
@group(0) @binding(0) var<uniform> field: GiFieldSettings;
@group(0) @binding(1) var<storage, read_write> rays: array<GiSceneRay>;
@group(0) @binding(2) var<storage, read> hits: array<GiSceneHit>;
@group(0) @binding(3) var<storage, read> material: array<GiSceneMaterial>;
@group(0) @binding(4) var<storage, read_write> secondary: array<GiSceneRay>;
@group(0) @binding(5) var<storage, read> shadow: array<GiSceneHit>;
@group(0) @binding(6) var<storage, read_write> outgoing: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> probes: array<vec4f>;
@group(0) @binding(8) var<storage, read_write> placement: array<vec4f>;
@group(0) @binding(9) var<storage, read_write> moments: array<vec4f>;
// Previous lease generation's snapshot (gi_seed_world only).
@group(0) @binding(10) var<uniform> previousField: GiFieldSettings;
@group(0) @binding(11) var<storage, read> previousProbes: array<vec4f>;
@group(0) @binding(12) var<storage, read> previousMoments: array<vec4f>;
@group(0) @binding(13) var<storage, read> previousPlacement: array<vec4f>;
// Emitter sampling (GI B1): bounded emitter list, cone lanes and their resolved samples.
@group(0) @binding(14) var<storage, read_write> emitters: array<vec4f>;
@group(0) @binding(15) var<storage, read_write> emitterRays: array<GiSceneRay>;
@group(0) @binding(16) var<storage, read> emitterHits: array<GiSceneHit>;
@group(0) @binding(17) var<storage, read> emitterMaterial: array<GiSceneMaterial>;
@group(0) @binding(18) var<storage, read_write> emitterLanes: array<vec4f>;
// Emitter list build input: the query generation's instances (gi_build_emitters only).
@group(0) @binding(19) var<storage, read> instanceBounds: array<vec4f>;
@group(0) @binding(20) var<storage, read> instanceSource: array<EEngineInstanceRecord>;
@group(0) @binding(21) var<storage, read> instanceTransforms: array<GeometryQueryInstance>;
@group(0) @binding(22) var<storage, read> emissionBounds: array<f32>;

${GI_WORLD_EMITTER_WGSL}

// Cross-generation seed (design §B1 production): a new lease generation recentres the clipmap
// but keeps the field. Each probe whose world-stable key also exists in the previous lattice
// inherits its D, distance moments and placement. Inherited bins carry moments.w = 1, so this
// epoch's first trace of the probe replaces them instead of blending (gi_integrate_world):
// an inherited value survives at most one lattice cycle. Edge probes new to the lattice start empty.
@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_seed_world(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= GI_FIELD_LEVELS * GI_FIELD_LEVEL_PROBES * GI_FIELD_BINS {
    return;
  }
  let probe = id.x / GI_FIELD_BINS;
  let bin = id.x % GI_FIELD_BINS;
  let level = gi_probe_level(probe);
  let spacing = gi_level_spacing(level, field.lattice);
  let shift = round((gi_level_origin(level, field.lattice) - gi_level_origin(level, previousField.lattice)) / spacing);
  // Named sourceCoord because shared is a WGSL reserved word.
  let sourceCoord = vec3f(gi_probe_coord(probe)) + shift;
  let inherited = all(sourceCoord >= vec3f(0.0)) && all(sourceCoord <= vec3f(f32(GI_FIELD_GRID - 1u))) &&
    previousField.lattice.w == field.lattice.w;
  var value = vec4f(0.0);
  var moment = vec4f(0.0);
  var placed = vec4f(0.0);
  if inherited {
    let origin = gi_probe_index(level, vec3u(sourceCoord));
    value = previousProbes[origin * GI_FIELD_BINS + bin];
    moment = previousMoments[origin * GI_FIELD_BINS + bin];
    placed = previousPlacement[origin];
  }
  let seeded = value.w > 0.0 || moment.z > 0.0;
  probes[id.x] = select(vec4f(0.0), value, seeded);
  moments[id.x] = select(vec4f(0.0), vec4f(moment.xyz, 1.0), seeded);
  if bin == 0u {
    placement[probe] = placed;
  }
}

// DDGI-style relocation (Majercik et al. 2021): a probe seeing > 25% back faces is inside
// geometry and moves past its nearest back face; a probe too close to a front face backs off.
// The offset stays within 0.45 spacing of its lattice point so interpolation cells stay ordered.
@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_relocate_probes(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= field.update.x { return; }
  let probe = field.sequence.w + id.x;
  let spacing = gi_level_spacing(gi_probe_level(probe), field.lattice);
  let origin = gi_probe_origin(probe, field.lattice, placement[probe]);
  var backfaces = 0u;
  var closestBack = 1.0e30;
  var backDirection = vec3f(0.0);
  var closestFront = 1.0e30;
  var frontDirection = vec3f(0.0);
  // Proven misses and front-face hits: directions in which the origin is outside geometry.
  var outsideRays = 0u;
  var outsideSum = vec3f(0.0);
  for (var lane = 0u; lane < GI_FIELD_RAYS; lane++) {
    let index = id.x * GI_FIELD_RAYS + lane;
    let hit = hits[index];
    let direction = rays[index].directionFar.xyz;
    if hit.identity.x == 0u {
      outsideRays++;
      outsideSum += direction;
      continue;
    }
    if hit.identity.x != 1u {
      continue;
    }
    if hit.surface.w == 0.0 {
      backfaces++;
      if hit.surface.x < closestBack {
        closestBack = hit.surface.x;
        backDirection = direction;
      }
    } else {
      outsideRays++;
      outsideSum += direction;
      if hit.surface.x < closestFront {
        closestFront = hit.surface.x;
        frontDirection = direction;
      }
    }
  }
  var moved = origin;
  if f32(backfaces) > 0.25 * f32(GI_FIELD_RAYS) {
    if outsideRays > 0u && dot(outsideSum, outsideSum) > 0.0 {
      // A lattice point on the face of a solid (floor slab, wall box) starts its rays on that
      // face: the ray minimum skips the face itself, so rays into the solid report its far
      // back faces and the probe reads as inside. An enclosed probe has no outside rays; this
      // one leaves through the free side it already sees (front-face backoff distance)
      // instead of crossing the solid to its far side. A wrong guess in open geometry still
      // reads as inside on the next relocating cycle and then publishes no support.
      moved = origin + normalize(outsideSum) * (0.2 * spacing);
    } else {
      moved = origin + backDirection * (closestBack + 0.1 * spacing);
    }
  } else if closestFront < 0.2 * spacing {
    moved = origin - frontDirection * (0.2 * spacing - closestFront);
  }
  let lattice = gi_probe_position(probe, field.lattice);
  let limit = vec3f(0.45 * spacing);
  placement[probe] = vec4f(lattice + clamp(moved - lattice, -limit, limit), 1.0);
}

fn gi_sphere(sampleIndex: u32, phase: f32) -> vec3f {
  let z = 1.0 - (2.0 * (f32(sampleIndex) + 0.5)) / f32(GI_FIELD_RAYS);
  let angle = 6.283185307 * fract(f32(sampleIndex) * 0.61803398875 + phase);
  let radius = sqrt(max(0.0, 1.0 - z * z));
  return vec3f(cos(angle) * radius, sin(angle) * radius, z);
}

fn gi_field_ray(origin: vec3f, direction: vec3f, attributes: bool) -> GiSceneRay {
  return GiSceneRay(vec4f(origin, 0.00003), vec4f(direction, field.sun.w),
    vec4u(field.sequence.z, select(6u, 3u, attributes), bitcast<u32>(0.003125), 1u));
}

@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_generate_primary(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&rays) {
    return;
  }
  let probe = field.sequence.w + id.x / GI_FIELD_RAYS;
  let phase = fract(f32(probe) * 0.754877666 + f32(field.sequence.x & 1023u) * 0.569840296);
  rays[id.x] = gi_field_ray(gi_probe_origin(probe, field.lattice, placement[probe]), gi_sphere(id.x % GI_FIELD_RAYS, phase), true);
}

// Bounded emitter list of this update's query generation, in ordinal order (deterministic).
// Listed: active, opaque, static instances with a finite world box and a positive material
// emission bound. Past GI_EMITTER_CAPACITY an instance is counted as overflow and keeps the
// uniform estimate only. One invocation: at most GI_SCENE_INSTANCE_LIMIT records.
@compute @workgroup_size(1)
fn gi_build_emitters(@builtin(global_invocation_id) id: vec3u) {
  if id.x != 0u {
    return;
  }
  var count = 0u;
  var overflow = 0u;
  var candidates = 0u;
  let instances = min(field.update.z, arrayLength(&instanceSource));
  for (var ordinal = 0u; ordinal < instances; ordinal++) {
    let source = instanceSource[ordinal];
    if !eengine_instance_active(source) || source.dynamic_revision != 0u ||
      (source.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u {
      continue;
    }
    let transform = instanceTransforms[ordinal];
    if (transform.shardGenerationMaskFlags[3] & 0x80000000u) != 0u || transform.shardGenerationMaskFlags[2] == 0u {
      continue;
    }
    if source.material_handle >= arrayLength(&emissionBounds) {
      continue;
    }
    let bound = emissionBounds[source.material_handle];
    if !(bound > 0.0) {
      continue;
    }
    candidates++;
    if count >= GI_EMITTER_CAPACITY {
      overflow++;
      continue;
    }
    let low = instanceBounds[ordinal * 2u].xyz;
    let high = instanceBounds[ordinal * 2u + 1u].xyz;
    emitters[1u + count * 2u] = vec4f((low + high) * 0.5, length(high - low) * 0.5);
    emitters[2u + count * 2u] = vec4f(bound, f32(ordinal), 0.0, 0.0);
    count++;
  }
  emitters[0] = vec4f(f32(count), f32(overflow), f32(candidates), f32(GI_EMITTER_CAPACITY));
}

// K cone lanes per batch probe: emitter chosen by stratified inversion of bound x cone solid
// angle, direction uniform in its bounding cone. A probe with no listed emitter, or with the
// strategy disabled, writes absent lanes and a zero total (uniform weight 1).
@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_generate_emitters(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= field.update.x {
    return;
  }
  let probe = field.sequence.w + id.x;
  let origin = gi_probe_origin(probe, field.lattice, placement[probe]);
  let count = min(u32(emitters[0].x), GI_EMITTER_CAPACITY);
  var total = 0.0;
  if (field.update.y & GI_EMITTER_ENABLED) != 0u {
    for (var entry = 0u; entry < count; entry++) {
      total += emitters[2u + entry * 2u].x * gi_emitter_solid_angle(origin, emitters[1u + entry * 2u]);
    }
  }
  let first = id.x * GI_EMITTER_RAYS;
  var absent: GiSceneRay;
  if !(total > 0.0) {
    for (var lane = 0u; lane < GI_EMITTER_RAYS; lane++) {
      emitterRays[first + lane] = absent;
      emitterLanes[(first + lane) * 2u] = vec4f(0.0);
      emitterLanes[(first + lane) * 2u + 1u] = vec4f(0.0);
    }
    return;
  }
  let phase = fract(f32(probe) * 0.754877666 + f32(field.sequence.x & 1023u) * 0.569840296);
  for (var lane = 0u; lane < GI_EMITTER_RAYS; lane++) {
    let threshold = (f32(lane) + phase) / f32(GI_EMITTER_RAYS) * total;
    var selected = 0u;
    var running = 0.0;
    var weight = 0.0;
    for (var entry = 0u; entry < count; entry++) {
      let candidate = emitters[2u + entry * 2u].x * gi_emitter_solid_angle(origin, emitters[1u + entry * 2u]);
      if candidate <= 0.0 {
        continue;
      }
      selected = entry;
      weight = candidate;
      running += candidate;
      if running >= threshold {
        break;
      }
    }
    let sphere = emitters[1u + selected * 2u];
    let record = emitters[2u + selected * 2u];
    let solidAngle = weight / record.x;
    // Cone axis toward the sphere centre; cosMax from the solid angle (inside: whole sphere).
    let cosMax = 1.0 - solidAngle / 6.283185307;
    let axis = normalize(select(sphere.xyz - origin, vec3f(0.0, 0.0, 1.0), all(sphere.xyz == origin)));
    let u = fract(f32(lane) * 0.7548776662 + phase * 0.5);
    let v = fract(f32(lane) * 0.5698402910 + phase * 0.25);
    let cosine = 1.0 - u * (1.0 - cosMax);
    let sine = sqrt(max(0.0, 1.0 - cosine * cosine));
    let angle = 6.283185307 * v;
    let helper = select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(axis.z) > 0.9);
    let tangent = normalize(cross(helper, axis));
    let bitangent = cross(axis, tangent);
    let direction = tangent * (sine * cos(angle)) + bitangent * (sine * sin(angle)) + axis * cosine;
    emitterRays[first + lane] = gi_field_ray(origin, direction, true);
    emitterLanes[(first + lane) * 2u] = vec4f(0.0, 0.0, 0.0, 1.0);
    emitterLanes[(first + lane) * 2u + 1u] = vec4f(total, record.y, record.x, solidAngle);
  }
}

// After the cone lanes are traced and their materials evaluated: a probe with any Unknown lane
// voids its strategy (all lane records zeroed), else each lane keeps the Le of its selected
// instance's front face and a known zero otherwise.
@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_resolve_emitters(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= field.update.x {
    return;
  }
  let first = id.x * GI_EMITTER_RAYS;
  var strategyValid = emitterLanes[first * 2u + 1u].x > 0.0;
  for (var lane = 0u; lane < GI_EMITTER_RAYS; lane++) {
    if !gi_emitter_lane_known(first + lane) {
      strategyValid = false;
    }
  }
  for (var lane = 0u; lane < GI_EMITTER_RAYS; lane++) {
    let index = first + lane;
    if !strategyValid {
      emitterLanes[index * 2u] = vec4f(0.0);
      emitterLanes[index * 2u + 1u] = vec4f(0.0);
      continue;
    }
    let hit = emitterHits[index];
    let selected = emitterLanes[index * 2u + 1u];
    var emitted = vec3f(0.0);
    if hit.identity.x == 1u && hit.surface.w != 0.0 && hit.identity.y == u32(selected.y) {
      emitted = emitterMaterial[index].emission.rgb;
    }
    emitterLanes[index * 2u] = vec4f(emitted, 1.0);
  }
}

fn gi_cosine_sample(normal: vec3f, index: u32) -> vec3f {
  let azimuth = 6.283185307 * fract(f32(index & 65535u) * 0.618033989);
  let radius = sqrt(fract(f32(index & 65535u) * 0.414213562 + 0.5));
  let axis = select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(normal.z) > 0.9);
  let tangent = normalize(cross(axis, normal));
  return tangent * (radius * cos(azimuth)) + cross(normal, tangent) * (radius * sin(azimuth)) +
    normal * sqrt(max(0.0, 1.0 - radius * radius));
}

@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_generate_lighting(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&rays) {
    return;
  }
  let hit = hits[id.x];
  var absent: GiSceneRay;
  if hit.identity.x != 1u || material[id.x].diffuse.w == 0.0 || !any(material[id.x].diffuse.xyz > vec3f(0.0)) {
    secondary[id.x * 2u] = absent;
    secondary[id.x * 2u + 1u] = absent;
    return;
  }
  let ray = rays[id.x];
  let geometric = hit.attributes.geometric.xyz;
  let normal = material[id.x].normal.xyz;
  let position = ray.originNear.xyz + ray.directionFar.xyz * hit.surface.x;
  let origin = position + geometric * max(0.00004, length(position) * 0.0000004);
  let needsSun = dot(geometric, field.sun.xyz) > 0.0 && dot(normal, field.sun.xyz) > 0.0 && any(field.energy.rgb > vec3f(0.0));
  var sunRay = absent;
  if needsSun {
    sunRay = gi_field_ray(origin, field.sun.xyz, false);
  }
  secondary[id.x * 2u] = sunRay;
  let sky = gi_cosine_sample(normal, id.x + field.sequence.x * 13u);
  var skyRay = absent;
  // gi_resolve_lighting uses the field's own irradiance whenever it is supported and drops the
  // sky ray then; reading the same field here skips tracing a ray that would be discarded.
  let fieldSupported = gi_field_irradiance(position, normal).w > 0.0;
  if !fieldSupported && dot(geometric, sky) > 0.0 {
    skyRay = gi_field_ray(origin, sky, false);
  }
  secondary[id.x * 2u + 1u] = skyRay;
}

fn gi_field_bin(direction: vec3f) -> u32 {
  let cell = vec2u(clamp((gi_probe_encode(direction) * 0.5 + 0.5) * f32(GI_FIELD_SIDE), vec2f(0.0), vec2f(f32(GI_FIELD_SIDE) - 0.001)));
  return cell.y * GI_FIELD_SIDE + cell.x;
}

// Multi-bounce (DDGI, Majercik et al. 2019): irradiance at a world hit from the field's own
// previous accumulation, Chebyshev-weighted. Reads only World state; w = 0 when unsupported.
// Only levels 0..GI_FIELD_BOUNCE_MAX_LEVEL are read: a hit outside them (outside the clipmap,
// or covered only by levels too coarse to resolve wall-thick occluders) is unsupported, and
// its sky ray (gi_generate_lighting) lights it instead.
fn gi_field_irradiance(point: vec3f, normal: vec3f) -> vec4f {
  let level = gi_field_level(point, field.lattice);
  if level > GI_FIELD_BOUNCE_MAX_LEVEL {
    return vec4f(0.0);
  }
  let grid = gi_level_grid(point, level, field.lattice);
  let cell = min(vec3u(floor(grid)), vec3u(GI_FIELD_GRID - 2u));
  let fraction = clamp(grid - vec3f(cell), vec3f(0.0), vec3f(1.0));
  let spacing = gi_level_spacing(level, field.lattice);
  let bin = gi_field_bin(normal);
  var radiance = vec3f(0.0);
  var weightSum = 0.0;
  for (var corner = 0u; corner < 8u; corner++) {
    let offset = vec3u(corner, corner >> 1u, corner >> 2u) & vec3u(1u);
    let probe = gi_probe_index(level, cell + offset);
    let value = gi_field_probe_value(probe, normal);
    if value.w < GI_FIELD_MIN_SUPPORT { continue; }
    let biased = point + normal * (0.25 * spacing) - gi_probe_origin(probe, field.lattice, placement[probe]);
    let toPoint = length(biased);
    if toPoint <= 0.0001 { continue; }
    // Same-side rule as the View: a probe behind the surface plane sees the other side.
    if dot(point - gi_probe_origin(probe, field.lattice, placement[probe]), normal) >= 0.0 { continue; }
    var visible = 1.0;
    let moment = moments[probe * GI_FIELD_BINS + gi_field_bin(biased / toPoint)];
    if moment.z > 0.0 {
      let variance = max(moment.y - moment.x * moment.x, 0.0001 * spacing);
      let excess = toPoint - moment.x;
      visible = select(1.0, pow(saturate(variance / (variance + excess * excess)), 3.0), excess > 0.0);
    }
    let axes = select(vec3f(1.0) - fraction, fraction, offset == vec3u(1u));
    let facing = (dot(-biased / toPoint, normal) + 1.0) * 0.5;
    let w = max(axes.x * axes.y * axes.z, 0.0001) * visible * (facing * facing + 0.2) * min(value.w, 1.0);
    radiance += value.rgb * w;
    weightSum += w;
  }
  if weightSum <= 0.000001 { return vec4f(0.0); }
  return vec4f(radiance / weightSum, 1.0);
}

// Bilinear direction-bin read (clamped at the map edge). Axis-aligned normals fall on the
// octahedral map's edges, where the nearest bin centre is tilted ~11° toward one side;
// the two straddling bins are symmetric about the axis, so their blend is not.
fn gi_field_probe_value(probe: u32, direction: vec3f) -> vec4f {
  let p = clamp((gi_probe_encode(direction) * 0.5 + 0.5) * f32(GI_FIELD_SIDE) - 0.5, vec2f(0.0), vec2f(f32(GI_FIELD_SIDE - 1u)));
  let a = min(vec2u(floor(p)), vec2u(GI_FIELD_SIDE - 2u));
  let f = p - vec2f(a);
  let base = probe * GI_FIELD_BINS;
  let v00 = probes[base + a.y * GI_FIELD_SIDE + a.x];
  let v10 = probes[base + a.y * GI_FIELD_SIDE + a.x + 1u];
  let v01 = probes[base + (a.y + 1u) * GI_FIELD_SIDE + a.x];
  let v11 = probes[base + (a.y + 1u) * GI_FIELD_SIDE + a.x + 1u];
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}

fn gi_shadow_status(hit: GiSceneHit) -> u32 {
  return select(select(GI_TRANSPORT_UNKNOWN, GI_TRANSPORT_BLOCKED, hit.identity.x == 1u),
    GI_TRANSPORT_CLEAR, hit.identity.x == 0u);
}

@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_resolve_lighting(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&rays) {
    return;
  }
  let ray = rays[id.x];
  let hit = hits[id.x];
  if hit.identity.x == 0u {
    outgoing[id.x] = vec4f(gi_environment(ray.originNear.xyz, ray.directionFar.xyz), 1.0);
    return;
  }
  if hit.identity.x == 1u && hit.surface.w == 0.0 {
    // Back face: the ray left the probe through geometry. It sees no light, which is known:
    // dropping it would renormalise the remaining (brighter) samples upward.
    outgoing[id.x] = vec4f(0.0, 0.0, 0.0, 1.0);
    return;
  }
  if hit.identity.x != 1u || material[id.x].diffuse.w != 1.0 {
    outgoing[id.x] = vec4f(0.0);
    return;
  }
  let sky = secondary[id.x * 2u + 1u];
  let skyUsed = any(sky.directionFar.xyz != vec3f(0.0));
  let skyStatus = gi_shadow_status(shadow[id.x * 2u + 1u]);
  let materialValue = material[id.x];
  // Indirect at the hit: the field's own previous irradiance (sky + earlier bounces, E/π per
  // bin) when supported, else this update's one-sample sky ray. Never both: the field already
  // contains the sky, so adding the ray would count it twice.
  let point = ray.originNear.xyz + ray.directionFar.xyz * hit.surface.x;
  // Balance MIS on Le: a uniform ray that hit a listed emitter of an active cone strategy keeps
  // w_u of its emission; unlisted instances and void strategies keep weight 1.
  let coneDensity = gi_emitter_cone_density(id.x / GI_FIELD_RAYS, hit.identity.y);
  let emissionWeight = select(1.0, gi_emitter_uniform_weight(coneDensity), coneDensity > 0.0);
  let emission = materialValue.emission.rgb * emissionWeight;
  let bounce = gi_field_irradiance(point, materialValue.normal.xyz);
  var irradiance = vec3f(0.0);
  var skyValid = !skyUsed || skyStatus != GI_TRANSPORT_UNKNOWN;
  if bounce.w > 0.0 {
    irradiance = bounce.rgb * 3.141592654;
    skyValid = true;
  } else if skyUsed && skyStatus == GI_TRANSPORT_CLEAR {
    irradiance = gi_environment(sky.originNear.xyz, sky.directionFar.xyz) * 3.141592654;
  }
  let sample = gi_hit_radiance(materialValue.diffuse.rgb, emission, materialValue.normal.xyz,
    hit.attributes.geometric.xyz, field.sun.xyz, field.energy.rgb,
    gi_shadow_status(shadow[id.x * 2u]), irradiance, skyValid);
  outgoing[id.x] = vec4f(sample.radiance, f32(sample.valid));
}

@compute @workgroup_size(${GI_WORLD_FIELD_WORKGROUP})
fn gi_integrate_world(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= (arrayLength(&rays) / GI_FIELD_RAYS) * GI_FIELD_BINS {
    return;
  }
  let probe = id.x / GI_FIELD_BINS;
  let bin = id.x % GI_FIELD_BINS;
  let point = (vec2f(f32(bin % GI_FIELD_SIDE), f32(bin / GI_FIELD_SIDE)) + 0.5) * (2.0 / f32(GI_FIELD_SIDE)) - 1.0;
  let normal = gi_probe_decode(point);
  var integral: GiProbeIntegral;
  var backfaces = 0u;
  for (var lane = 0u; lane < GI_FIELD_RAYS; lane++) {
    let index = probe * GI_FIELD_RAYS + lane;
    let value = outgoing[index];
    backfaces += u32(hits[index].identity.x == 1u && hits[index].surface.w == 0.0);
    integral = gi_probe_add(integral, GiTransportSample(value.xyz, value.w == 1.0), rays[index].directionFar.xyz, normal, 12.56637061);
  }
  // Cone lanes (balance MIS, Le only): each adds Le cos w_c / (pi K p_c) = Le cos / (pi (N p_u + K p_c))
  // to the bin mean; the sum is kept on the same "/ N" scale as the uniform radiance. Lanes of a
  // void strategy carry zero records and add nothing (their uniform hits kept weight 1).
  if gi_emitter_probe_active(probe) {
    for (var lane = 0u; lane < GI_EMITTER_RAYS; lane++) {
      let laneIndex = probe * GI_EMITTER_RAYS + lane;
      let emitted = emitterLanes[laneIndex * 2u];
      let selected = emitterLanes[laneIndex * 2u + 1u];
      let coneDensity = selected.z / selected.x;
      let cosine = max(dot(emitterRays[laneIndex].directionFar.xyz, normal), 0.0);
      let denominator = 3.141592654 * (gi_emitter_uniform_density() + f32(GI_EMITTER_RAYS) * coneDensity);
      integral.radiance += emitted.rgb * cosine * (f32(GI_FIELD_RAYS) / denominator);
    }
  }
  // A probe still inside geometry after relocation publishes no support.
  let inside = f32(backfaces) > 0.25 * f32(GI_FIELD_RAYS);
  // Cross-update accumulation: rgb is the support-normalised D estimate, w the accumulated
  // valid weight (capped at GI_FIELD_HISTORY cycles). View reads min(w, 1) as confidence.
  let fresh = gi_probe_diffuse(integral, GI_FIELD_RAYS);
  let slot = field.sequence.w * GI_FIELD_BINS + id.x;
  // A bin seeded from the previous lease generation (moments.w = 1, gi_seed_world) is replaced,
  // not blended, by this epoch's first trace: inherited values live at most one lattice cycle.
  let before = moments[slot];
  let seeded = before.w == 1.0;
  let previous = probes[slot];
  let previousWeight = select(previous.w, 0.0, seeded);
  let weight = select(fresh.w, 0.0, inside);
  let estimate = select(vec3f(0.0), fresh.rgb / max(weight, 0.0001), weight > 0.0);
  let total = previousWeight + weight;
  probes[slot] = select(vec4f(0.0), vec4f((previous.rgb * previousWeight + estimate * weight) / total, min(total, GI_FIELD_HISTORY)), total > 0.0);
  // DDGI distance moments (Majercik et al. 2019; pmndrs/gi 14d1655 trace.ts): per octahedral bin,
  // cosine^50-weighted mean and mean square of the probe→hit distance, escapes at the
  // clamp range. Unknown samples do not enter. Accumulated like D (xy moments, z cycles).
  let range = gi_level_spacing(gi_probe_level(probe), field.lattice) * 8.0;
  var sum = vec2f(0.0);
  var sumWeight = 0.0;
  for (var lane = 0u; lane < GI_FIELD_RAYS; lane++) {
    let index = probe * GI_FIELD_RAYS + lane;
    let status = hits[index].identity.x;
    if status > 1u { continue; }
    let w = pow(max(dot(rays[index].directionFar.xyz, normal), 0.0), 50.0);
    let t = select(range, min(hits[index].surface.x, range), status == 1u);
    sum += vec2f(t, t * t) * w;
    sumWeight += w;
  }
  if sumWeight > 0.0 && !inside {
    let carried = select(before.z, 0.0, seeded);
    let cycles = carried + 1.0;
    moments[slot] = vec4f((before.xy * carried + sum / sumWeight) / cycles, min(cycles, GI_FIELD_HISTORY), 0.0);
  } else if seeded {
    // Inherited distances this trace could not confirm are dropped, never kept as history.
    moments[slot] = vec4f(0.0);
  }
}
`;
}
