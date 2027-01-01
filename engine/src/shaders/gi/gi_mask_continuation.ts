import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_MATERIAL_WGSL } from "./gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";

export const GI_MASK_CONTINUATION_WORKGROUP = 32;
export const GI_MAX_MASK_CONTINUATION_STEPS = 6;

/** The rejected MASK frontier is a compact queue of original batch lanes.
 * Two distinct ray/index banks retain the exact ordered cursor and GPU count.
 * Offset 0 dispatches 32-lane coverage/scatter, offset 16 dispatches 64-lane
 * closest trace, offset 32 is a non-empty 1-group gate. Words 3/7 are count. */
export const GI_MASK_CONTINUATION_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
@group(0) @binding(0) var<storage, read> inputs: array<GiSceneRay>;
@group(0) @binding(1) var<storage, read_write> hits: array<GiSceneHit>;
@group(0) @binding(2) var<storage, read> coverage: array<GiSceneMaterial>;
@group(0) @binding(3) var<storage, read_write> nextRays: array<GiSceneRay>;
@group(0) @binding(4) var<storage, read> nextHits: array<GiSceneHit>;
@group(0) @binding(5) var<storage, read_write> continuationDispatch: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read> activeDispatch:array<u32>;
@group(0) @binding(9) var<uniform> initial:vec4u;
fn gi_needs_coverage(hit:GiSceneHit)->bool{
 return hit.identity.x==1u&&(hit.identity.w&${GPU_INSTANCE_FLAGS.AlphaTested}u)!=0u;
}
fn mask_initial_count()->u32{
 if initial.x==0xffffffffu{return initial.y;}
 return min(initial.y,activeDispatch[initial.x]);
}
fn mask_enqueue(lane:u32,hit:GiSceneHit){
 var ray=inputs[lane];ray.originNear.w=hit.surface.x;
 let steps=select(ray.rules.x&15u,ray.rules.x&7u,(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u);
 ray.rules.x=steps|((hit.identity.y+1u)<<4u);ray.rules.w=hit.geometry.z;
 ray.rules.y&=15u; // resume ordered original ray, not solid-spawn payload
 let slot=atomicAdd(&continuationDispatch[3],1u);
 if slot>=arrayLength(&nextRays)||slot+12u>=arrayLength(&continuationDispatch){hits[lane].identity.x=2u;return;}
 nextRays[slot]=ray;atomicStore(&continuationDispatch[12u+slot],lane);
 atomicMax(&continuationDispatch[0],slot/32u+1u);
 atomicMax(&continuationDispatch[4],slot/64u+1u);
 atomicMax(&continuationDispatch[7],slot+1u);
 atomicMax(&continuationDispatch[8],1u);
}
@compute @workgroup_size(32)fn gi_continue_mask(@builtin(global_invocation_id) id:vec3u){
 if id.x>=mask_initial_count()||id.x>=arrayLength(&hits){return;}
 let hit=hits[id.x];if !gi_needs_coverage(hit){return;}
 let c=coverage[id.x].emission.w;
 if c==1.0{mask_enqueue(id.x,hit);}else if c!=2.0{hits[id.x].identity.x=2u;}
}
@compute @workgroup_size(32)fn gi_step_mask(@builtin(global_invocation_id) id:vec3u){
 if id.x>=activeDispatch[7]||id.x+12u>=arrayLength(&activeDispatch)||id.x>=arrayLength(&nextHits){return;}
 let lane=activeDispatch[12u+id.x];if lane>=arrayLength(&hits){return;}
 let hit=nextHits[id.x];hits[lane]=hit;if !gi_needs_coverage(hit){return;}
 let c=coverage[id.x].emission.w;
 if c==1.0{mask_enqueue(lane,hit);}else if c!=2.0{hits[lane].identity.x=2u;}
}
@compute @workgroup_size(32)fn gi_resolve_mask(@builtin(global_invocation_id) id:vec3u){
 if id.x>=activeDispatch[7]||id.x+12u>=arrayLength(&activeDispatch)||id.x>=arrayLength(&nextHits){return;}
 let lane=activeDispatch[12u+id.x];if lane>=arrayLength(&hits){return;}
 hits[lane]=nextHits[id.x];if gi_needs_coverage(hits[lane])&&coverage[id.x].emission.w!=2.0{hits[lane].identity.x=2u;}
}
// Core8 dispatches whole 64-lane groups; no stale rays may survive beyond
// the actual compact count. Exactly one group runs only for a nonempty queue.
@compute @workgroup_size(64)fn gi_mask_padding(@builtin(local_invocation_index) lane:u32){
 let n=activeDispatch[7];let i=n+lane;if i>=((n+63u)/64u)*64u||i>=arrayLength(&nextRays){return;}
 var empty:GiSceneRay;nextRays[i]=empty;
}
@compute @workgroup_size(32)fn gi_unavailable_mask(@builtin(global_invocation_id) id:vec3u){
 if id.x>=mask_initial_count()||id.x>=arrayLength(&hits){return;}
 if gi_needs_coverage(hits[id.x]){hits[id.x].identity.x=2u;}
}
`;
