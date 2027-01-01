import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_MATERIAL_WGSL } from "./gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";

export const GI_MASK_CONTINUATION_WORKGROUP = 32;
export const GI_MAX_MASK_CONTINUATION_STEPS = 6;

/**
 * Multi-layer MASK continuation kernels for an exact scene query batch (`GiExactTrace`, Card C C4):
 * - `gi_continue_mask`: inspects initial `hits` + `coverage`; rejected MASK cutouts (`emission.w == 1`)
 *   emit a continuation ray advancing past `(t, instance, primitive)` in lexicographic order and populate
 *   GPU-driven indirect dispatch counts; unresolved coverage (`emission.w != 2`) marks `GI_LEAF_UNKNOWN` (`2u`).
 * - `gi_step_mask`: adopts `nextHits` for active continuation lanes and, if the new hit is ALSO a rejected
 *   MASK cutout (`emission.w == 1`), emits the next layer's continuation ray into `nextRays` + `continuationDispatch`.
 * - `gi_resolve_mask`: adopts the final continuation step's hit and converts any remaining unaccepted MASK hit
 *   (including layers exceeding `GI_MAX_MASK_CONTINUATION_STEPS`) into `GI_LEAF_UNKNOWN` (`2u`), never false miss.
 */
export const GI_MASK_CONTINUATION_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
@group(0) @binding(0) var<storage, read> inputs: array<GiSceneRay>;
@group(0) @binding(1) var<storage, read_write> hits: array<GiSceneHit>;
@group(0) @binding(2) var<storage, read> coverage: array<GiSceneMaterial>;
@group(0) @binding(3) var<storage, read_write> nextRays: array<GiSceneRay>;
@group(0) @binding(4) var<storage, read> nextHits: array<GiSceneHit>;
// [0..2] = indirect dispatch args (groups32, 1, 1) for wg=32 continuation passes (offset 0 B);
// [4..6] = indirect dispatch args (groups64, 1, 1) for wg=64 Merged-CWBVH-8 continuation query (offset 16 B).
@group(0) @binding(5) var<storage, read_write> continuationDispatch: array<atomic<u32>>;
fn gi_needs_coverage(hit: GiSceneHit) -> bool {
  return hit.identity.x == 1u && (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
}

@compute @workgroup_size(${GI_MASK_CONTINUATION_WORKGROUP})
fn gi_continue_mask(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&hits) { return; }
  let hit = hits[id.x];
  var ray: GiSceneRay;
  if gi_needs_coverage(hit) && coverage[id.x].emission.w == 1.0 {
    ray = inputs[id.x];
    ray.originNear.w = hit.surface.x;
    let steps=select(ray.rules.x&15u,ray.rules.x&7u,(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u);
    ray.rules.x = steps | ((hit.identity.y + 1u) << 4u);
    ray.rules.w = hit.geometry.z;
    ray.rules.y &= 15u; // rejected MASK resumes original ordered ray, never solid-spawn payload
    atomicMax(&continuationDispatch[0], (id.x / ${GI_MASK_CONTINUATION_WORKGROUP}u) + 1u);
    atomicMax(&continuationDispatch[4], (id.x / 64u) + 1u);
    if arrayLength(&continuationDispatch)>8u{atomicMax(&continuationDispatch[8],1u);}
  } else if gi_needs_coverage(hit) && coverage[id.x].emission.w != 2.0 {
    hits[id.x].identity.x = 2u;
  }
  nextRays[id.x] = ray;
}

@compute @workgroup_size(${GI_MASK_CONTINUATION_WORKGROUP})
fn gi_step_mask(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&hits) { return; }
  let prevRay = nextRays[id.x];
  if !gi_needs_coverage(hits[id.x]) || all(prevRay.directionFar.xyz == vec3f(0.0)) { return; }
  let hit = nextHits[id.x];
  hits[id.x] = hit;
  var ray: GiSceneRay;
  if gi_needs_coverage(hit) && coverage[id.x].emission.w == 1.0 {
    ray = inputs[id.x];
    ray.originNear.w = hit.surface.x;
    let steps=select(ray.rules.x&15u,ray.rules.x&7u,(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u);
    ray.rules.x = steps | ((hit.identity.y + 1u) << 4u);
    ray.rules.w = hit.geometry.z;
    ray.rules.y &= 15u; // rejected MASK resumes original ordered ray, never solid-spawn payload
    atomicMax(&continuationDispatch[0], (id.x / ${GI_MASK_CONTINUATION_WORKGROUP}u) + 1u);
    atomicMax(&continuationDispatch[4], (id.x / 64u) + 1u);
    if arrayLength(&continuationDispatch)>8u{atomicMax(&continuationDispatch[8],1u);}
  } else if gi_needs_coverage(hit) && coverage[id.x].emission.w != 2.0 {
    hits[id.x].identity.x = 2u;
  }
  nextRays[id.x] = ray;
}

@compute @workgroup_size(${GI_MASK_CONTINUATION_WORKGROUP})
fn gi_resolve_mask(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&hits) { return; }
  let prevRay = nextRays[id.x];
  if !gi_needs_coverage(hits[id.x]) || all(prevRay.directionFar.xyz == vec3f(0.0)) { return; }
  hits[id.x] = nextHits[id.x];
  if gi_needs_coverage(hits[id.x]) && coverage[id.x].emission.w != 2.0 {
    hits[id.x].identity.x = 2u;
  }
  var emptyRay: GiSceneRay;
  nextRays[id.x] = emptyRay;
}
`;
