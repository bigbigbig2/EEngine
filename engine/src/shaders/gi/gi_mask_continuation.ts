import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_MATERIAL_WGSL } from "./gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";

export const GI_MASK_CONTINUATION_WORKGROUP = 32;

/**
 * One MASK continuation step of an exact scene query batch (GiExactTrace): a MASK hit whose
 * coverage evaluation rejected it (coverage.emission.w == 1) continues past that primitive; a
 * MASK hit whose coverage is unresolved (neither accepted 2 nor rejected 1) becomes Unknown.
 * `gi_resolve_mask` adopts the continued hit, applying the same rule to it.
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
// [4..6] = indirect dispatch args (maxRayId, 1, 1) for wg=1 uncached continuation query (offset 16 B).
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
    ray.rules.x = (ray.rules.x & 15u) | ((hit.identity.y + 1u) << 4u);
    ray.rules.w = hit.geometry.z;
    atomicMax(&continuationDispatch[0], (id.x / ${GI_MASK_CONTINUATION_WORKGROUP}u) + 1u);
    atomicMax(&continuationDispatch[4], id.x + 1u);
  } else if gi_needs_coverage(hit) && coverage[id.x].emission.w != 2.0 {
    hits[id.x].identity.x = 2u;
  }
  nextRays[id.x] = ray;
}

@compute @workgroup_size(${GI_MASK_CONTINUATION_WORKGROUP})
fn gi_resolve_mask(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&hits) { return; }
  if !gi_needs_coverage(hits[id.x]) || nextRays[id.x].directionFar.w == 0.0 { return; }
  hits[id.x] = nextHits[id.x];
  if gi_needs_coverage(hits[id.x]) && coverage[id.x].emission.w != 2.0 {
    hits[id.x].identity.x = 2u;
  }
}
`;
