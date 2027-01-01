import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_MATERIAL_WGSL } from "./gi_scene_material.js";
import { GI_SCENE_RAY_WGSL,GI_SELECTED_EVENT_HEADER_WORDS } from "./gi_scene_query.js";

export const GI_MASK_CONTINUATION_WORKGROUP=32;
export const GI_MAX_MASK_CONTINUATION_STEPS=6;

/** One original-lane exact result. Only an actual alpha candidate gets a
 * compact Native coverage record. Its original lane is the queue payload;
 * neither the regular ray nor its original fact is repacked or scattered.
 * 0..3: groups64/count, 4..7: groups32/count, 8..11: nonempty gate. */
function maskQueueWgsl(name:string):string{return /* wgsl */`
fn mask_append_count(slot:u32,lane:u32){
 atomicStore(&${name}[${GI_SELECTED_EVENT_HEADER_WORDS}u+slot],lane);
 atomicMax(&${name}[0],slot/64u+1u);
 atomicMax(&${name}[4],slot/32u+1u);
 atomicMax(&${name}[7],slot+1u);
 atomicStore(&${name}[8],1u);
}
`;}

export const GI_MASK_SELECT_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SCENE_MATERIAL_WGSL}${maskQueueWgsl("alphaQueue")}
@group(0) @binding(0) var<uniform> p:vec4u; // selected input, actual dense count word, logical capacity, reserved
@group(0) @binding(1) var<storage,read_write> originalHits:array<GiSceneHit>;
@group(0) @binding(2) var<storage,read_write> alphaHits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read_write> coverage:array<GiSceneMaterial>;
@group(0) @binding(4) var<storage,read> incoming:array<u32>;
@group(0) @binding(5) var<storage,read_write> alphaQueue:array<atomic<u32>>;
@compute @workgroup_size(${GI_MASK_CONTINUATION_WORKGROUP}) fn main(@builtin(global_invocation_id) id:vec3u){
 var n=p.z;
 if p.x!=0u{n=min(n,incoming[3]);}
 else if p.y!=0xffffffffu{n=min(n,incoming[p.y]);}
 if id.x>=n{return;}
 var lane=id.x;
 if p.x!=0u{lane=incoming[${GI_SELECTED_EVENT_HEADER_WORDS}u+id.x];}
 if lane>=p.z||lane>=arrayLength(&originalHits){return;}
 let h=originalHits[lane];
 if h.identity.x!=1u||(h.identity.w&${GPU_INSTANCE_FLAGS.AlphaTested}u)==0u{return;}
 let slot=atomicAdd(&alphaQueue[3],1u);
 if slot>=p.z||slot>=arrayLength(&alphaHits)||slot>=arrayLength(&coverage)||slot+${GI_SELECTED_EVENT_HEADER_WORDS}u>=arrayLength(&alphaQueue){originalHits[lane].identity.x=2u;return;}
 alphaHits[slot]=h;
 coverage[slot].emission.w=0.0;
 mask_append_count(slot,lane);
}
`;

export const GI_MASK_ADVANCE_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SCENE_MATERIAL_WGSL}${maskQueueWgsl("nextQueue")}
@group(0) @binding(0) var<uniform> p:vec4u; // final wave, logical capacity
@group(0) @binding(1) var<storage,read_write> originalHits:array<GiSceneHit>;
@group(0) @binding(2) var<storage,read> coverage:array<GiSceneMaterial>;
@group(0) @binding(3) var<storage,read> alphaQueue:array<u32>;
@group(0) @binding(4) var<storage,read> originalRays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> continuation:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read_write> nextQueue:array<atomic<u32>>;
@compute @workgroup_size(${GI_MASK_CONTINUATION_WORKGROUP}) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=min(p.y,alphaQueue[3])||id.x>=arrayLength(&coverage){return;}
 let lane=alphaQueue[${GI_SELECTED_EVENT_HEADER_WORDS}u+id.x];
 if lane>=p.y||lane>=arrayLength(&originalHits)||lane>=arrayLength(&originalRays)||lane>=arrayLength(&continuation){return;}
 let h=originalHits[lane];
 if h.identity.x!=1u||(h.identity.w&${GPU_INSTANCE_FLAGS.AlphaTested}u)==0u{return;}
 let outcome=coverage[id.x].emission.w;
 // A physically accepted MASK keeps the actual original raw selected hit.
 if outcome==2.0{return;}
 if outcome!=1.0||p.x!=0u{originalHits[lane].identity.x=2u;return;}
 // Same existing ordered canonical query cursor (t, original ordinal,
 // original primitive), and original cone/source rules. A rejected MASK
 // resumes the original geometric ray, never the solid-spawn hint.
 var ray=originalRays[lane];
 ray.originNear.w=h.surface.x;
 let steps=select(ray.rules.x&15u,ray.rules.x&7u,(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u);
 ray.rules.x=steps|((h.identity.y+1u)<<4u);
 ray.rules.w=h.geometry.z;ray.rules.y&=15u;
 let slot=atomicAdd(&nextQueue[3],1u);
 if slot>=p.y||slot+${GI_SELECTED_EVENT_HEADER_WORDS}u>=arrayLength(&nextQueue){originalHits[lane].identity.x=2u;return;}
 continuation[lane]=ray;
 mask_append_count(slot,lane);
}
`;

export const GI_MASK_RESET_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read_write> queue:array<u32>;
@compute @workgroup_size(1) fn main(){
 for(var i=0u;i<${GI_SELECTED_EVENT_HEADER_WORDS}u;i++){
  queue[i]=select(0u,1u,i<12u&&((i&3u)==1u||(i&3u)==2u));
 }
}
`;
