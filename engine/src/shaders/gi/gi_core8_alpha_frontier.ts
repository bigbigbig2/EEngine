import {giCwbvh8RefractTraceCore8InlineWgsl,GI_CWBVH8_WORKGROUP} from "./gi_cwbvh8.js";
import {giMissingLeafFeedbackWgsl} from "./gi_missing_leaf_feedback.js";
import {GI_SCENE_RAY_WGSL} from "./gi_scene_query.js";
import {GI_SCENE_MATERIAL_WGSL,GI_SCENE_MATERIAL_WORKGROUP} from "./gi_scene_material.js";
import {GI_CORE8_ALPHA_FLAGS} from "./gi_core8_alpha.js";

const STATE=`struct FrontierState{cursor:vec4u,compact:vec4u}
const DONE:u32=2u;const DEBT:u32=3u;const FRONTIER:u32=4u;`;
// Only local any-hit owns this continuation. Generic closest/retained-geometry
// consumers keep their original ordered replay. No geometry or coverage guess.
export const GI_CORE8_FRONTIER_FINALIZE_WGSL=`
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${STATE}
@group(0) @binding(0) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(1) var<storage,read> coverage:array<GiSceneMaterial>;
@group(0) @binding(2) var<storage,read_write> state:array<FrontierState>;
@group(0) @binding(3) var<uniform> limit:vec4u;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> debt:array<atomic<u32>>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=limit.w||i>=arrayLength(&state)||state[i].cursor.w!=1u{return;}
 let sampled=coverage[i].emission.w;let rule=rays[i].rules.x;
 if sampled==2.0{state[i].compact=vec4u(state[i].cursor.xyz,pack2x16unorm(hits[i].surface.yz));state[i].cursor.w=DONE;}
 else if sampled==1.0&&(rule&${GI_CORE8_ALPHA_FLAGS.anyHit}u)!=0u&&(rule&${GI_CORE8_ALPHA_FLAGS.retainGeometry}u)==0u{
  state[i].cursor.w=DEBT;atomicMax(&debt[0],i/64u+1u);atomicMax(&debt[3],i+1u);atomicAdd(&debt[4],1u);
 }else if sampled==1.0{state[i].cursor=vec4u(3u,hits[i].identity.z,hits[i].identity.y,DONE);}
 else{state[i].cursor=vec4u(2u,hits[i].identity.z,bitcast<u32>(sampled),DONE);}
}`;
export const GI_CORE8_FRONTIER_RESET_WGSL=`
@group(0) @binding(0) var<storage,read_write> debt:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){
 debt[0]=0u;debt[1]=1u;debt[2]=1u;debt[3]=0u;
 args[0]=0u;args[1]=1u;args[2]=1u;args[3]=0u;args[4]=0u;args[5]=1u;args[6]=1u;args[7]=0u;args[8]=0u;args[9]=1u;args[10]=1u;args[11]=0u;
}`;
export function giCore8FrontierTraceWgsl(withWpo:boolean,partial:boolean):string{
return `
${GI_SCENE_RAY_WGSL}
${STATE}
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(GI_CWBVH8_WORKGROUP,1,undefined,true,withWpo,true),partial)}
@group(0) @binding(0) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(1) var<storage,read_write> state:array<FrontierState>;
@group(0) @binding(2) var<storage,read_write> candidateRays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> candidateHits:array<GiSceneHit>;
@group(0) @binding(4) var<storage,read_write> args:array<atomic<u32>>;
@group(0) @binding(5) var<uniform> debt:vec4u;
var<private> frontierRay:GiSceneRay;
var<private> frontierOwner:u32;
var<private> frontierOverflow:bool;
fn rfr_frontier_append(candidate:RfrQueryResult){
 let cap=min(arrayLength(&candidateRays),arrayLength(&candidateHits));
 var slot=atomicLoad(&args[3]);
 loop{
  if slot>=cap{frontierOverflow=true;atomicStore(&args[11],1u);return;}
  let reservation=atomicCompareExchangeWeak(&args[3],slot,slot+1u);if reservation.exchanged{break;}slot=reservation.old_value;
 }
 var ray=frontierRay;
 // Actual ray direction/point/interval retained. These private scratch lanes
 // only feed Alpha attribute reconstruction and coverage; no closest tracing.
 ray.rules.y=candidate.key.z;ray.rules.w=frontierOwner;
 candidateRays[slot]=ray;candidateHits[slot]=rfr_alpha_candidate_hit(candidate);
 atomicMax(&args[0],slot/${GI_CWBVH8_WORKGROUP}u+1u);
 atomicMax(&args[4],slot/${GI_SCENE_MATERIAL_WORKGROUP}u+1u);
 atomicStore(&args[8],1u);
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 let i=id.x;if i>=debt.w||i>=arrayLength(&state)||state[i].cursor.w!=DEBT{return;}
 frontierRay=rays[i];frontierOwner=i;frontierOverflow=false;let rule=frontierRay.rules.x;let key=state[i].cursor.xyz;
 let q=rfr_trace_with_alpha_candidate(frontierRay.originNear.xyz,frontierRay.directionFar.xyz,frontierRay.originNear.w,frontierRay.directionFar.w,
  rule&7u,frontierRay.rules.y,(rule&${GI_CORE8_ALPHA_FLAGS.requireRefractive}u)!=0u,true,(rule&${GI_CORE8_ALPHA_FLAGS.requireCastsShadow}u)!=0u,lid,key);
 if q.status==RFR_QUERY_HIT{state[i].compact=rfr_pack_compact(q,frontierRay.directionFar.w);state[i].cursor.w=DONE;return;}
 // Even a geometric failure or scratch overflow may be conclusively blocked
 // by one actually covered candidate from the admitted subset.
 state[i].cursor=vec4u(select(0u,1u,q.status!=RFR_QUERY_MISS)|select(0u,2u,frontierOverflow),0xffffffffu,0xffffffffu,FRONTIER);
}`;
}
export const GI_CORE8_FRONTIER_CLEAR_WGSL=`
${GI_SCENE_MATERIAL_WGSL}
@group(0) @binding(0) var<storage,read_write> coverage:array<GiSceneMaterial>;
@group(0) @binding(1) var<uniform> args:vec4u;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){if id.x<args.w&&id.x<arrayLength(&coverage){coverage[id.x].emission.w=0.0;}}`;
export const GI_CORE8_FRONTIER_REDUCE_WGSL=`
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${STATE}
@group(0) @binding(0) var<storage,read> candidateRays:array<GiSceneRay>;
@group(0) @binding(1) var<storage,read> coverage:array<GiSceneMaterial>;
@group(0) @binding(2) var<storage,read_write> state:array<atomic<u32>>;
@group(0) @binding(3) var<uniform> args:vec4u;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=arrayLength(&candidateRays){return;}
 let base=candidateRays[i].rules.w*8u;if base+7u>=arrayLength(&state)||atomicLoad(&state[base+3u])!=FRONTIER{return;}
 let c=coverage[i].emission.w;
 if c==2.0{atomicMin(&state[base+1u],i);}
 else if c!=1.0{atomicOr(&state[base],4u);atomicMin(&state[base+2u],i);}
}`;
export const GI_CORE8_FRONTIER_FINISH_WGSL=`
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${STATE}
@group(0) @binding(0) var<storage,read_write> state:array<FrontierState>;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> candidateRays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> candidateHits:array<GiSceneHit>;
@group(0) @binding(4) var<storage,read> coverage:array<GiSceneMaterial>;
@group(0) @binding(5) var<uniform> debt:vec4u;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=debt.w||i>=arrayLength(&state)||state[i].cursor.w!=FRONTIER{return;}
 let c=state[i].cursor;
 if c.y<arrayLength(&candidateHits){
  let h=candidateHits[c.y];state[i].compact=vec4u(bitcast<u32>(h.surface.x),h.identity.y,candidateRays[c.y].rules.y,pack2x16unorm(h.surface.yz));
  state[i].cursor.w=DONE;return;
 }
 if c.x==0u{state[i].compact=vec4u(bitcast<u32>(rays[i].directionFar.w),0xffffffffu,0u,0u);state[i].cursor.w=DONE;return;}
 if (c.x&4u)!=0u&&c.z<arrayLength(&candidateHits){state[i].cursor=vec4u(2u,candidateHits[c.z].identity.z,bitcast<u32>(coverage[c.z].emission.w),DONE);}
 else if(c.x&1u)!=0u{state[i].cursor=vec4u(1u,0u,0u,DONE);}
 else{state[i].cursor=vec4u(4u,0u,0u,DONE);}
}`;
