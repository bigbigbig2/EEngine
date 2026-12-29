import {giForwardPathWgsl} from "./gi_forward_incident.js";
import {GI_SCENE_RAY_WGSL,GI_SELECTED_EVENT_HEADER_WORDS} from "./gi_scene_query.js";
import {GI_OPTICAL_SAMPLE_WGSL} from "./gi_optical_sample.js";
import {giWorldCardGridWgsl,giWorldCardGridRiskWgsl} from "./gi_world_card_grid.js";
import {giBroadUncertainRiskWgsl} from "./gi_broad_uncertain_risk.js";
import {giCurrentLightingFieldWgsl} from "./gi_current_lighting_field.js";
import {giAddressedWorldCardFunctionsWgsl} from "./gi_world_card_radiance.js";
import {GI_CURRENT_LIGHTING_RESPONSE_WGSL} from "./gi_current_lighting_response.js";
import {LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL} from "../lighting_brdf.js";
import {ATMOSPHERE_RUNTIME_WGSL} from "../atmosphere/runtime.js";

// Actual outgoing endpoint before Core8 and Native. Existing local-solid
// owner can select its remaining lanes, otherwise select directly into the
// existing exact-material queue. Never lose an unsupported original lane.
export function giSecondaryWorldCardWgsl(physical:boolean,dielectric:boolean,localPrefix:boolean,primary=false):string{return /*wgsl*/ `
${GI_SCENE_RAY_WGSL}
${GI_OPTICAL_SAMPLE_WGSL}
@group(0) @binding(0) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(1) var<uniform> actual:vec4u;
${primary?"@group(0) @binding(2) var<storage,read> origins:array<vec4f>;":"@group(0) @binding(2) var<storage,read_write> pathMap:array<u32>;"}
@group(0) @binding(3) var<storage,read_write> paths:array<vec4u>;
@group(0) @binding(4) var<storage,read_write> outgoing:array<vec4f>;
@group(0) @binding(5) var<uniform> wave:vec4u;
@group(0) @binding(6) var<storage,read> gridRows:array<u32>;
@group(0) @binding(7) var<storage,read> fieldRows:array<u32>;
@group(0) @binding(8) var<storage,read> riskRows:array<u32>;
@group(0) @binding(9) var<storage,read_write> lifeRows:array<atomic<u32>>;
${localPrefix?"":"@group(0) @binding(10) var<storage,read_write> residual:array<atomic<u32>>;"}
${primary?"@group(0) @binding(11) var<storage,read_write> receipt:array<vec4u>;":""}
${giForwardPathWgsl(false,false)}
${giWorldCardGridWgsl("gridRows")}
${giWorldCardGridRiskWgsl("gridRows","riskRows")}
${giBroadUncertainRiskWgsl("riskRows")}
${giCurrentLightingFieldWgsl("fieldRows")}
const PI:f32=3.141592653589793;
const RECIPROCAL_PI:f32=1.0/PI;
const EPSILON:f32=1e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${GI_CURRENT_LIGHTING_RESPONSE_WGSL}
${physical?`${ATMOSPHERE_RUNTIME_WGSL}
@group(1) @binding(0) var<uniform> mediumEnv:PhysicalEnvironmentParameters;
@group(1) @binding(1) var mediumTrans:texture_2d<f32>;
@group(1) @binding(2) var mediumSampler:sampler;`:""}
struct Ray {origin:vec3f,owner:u32,direction:vec3f,last:f32}
fn source_footprint(ray:Ray,t:f32)->f32{
 // Conservative support of actual continuous proposal: cap by cone's
 // sine and by projected distance, not the camera's unrelated ray cone.
 return max(0.0,t)*min(.25,${primary?"bitcast<f32>(receipt[2u*ray.owner].z)":"fgi_position(ray.owner).w"}*.25);
}
${giAddressedWorldCardFunctionsWgsl(physical,false,"wave.z","(wave.w&2u)!=0u","(wave.w&16u)!=0u")}
fn solve(lane:u32,index:u32)->bool{
 if index>=fgi_path_capacity()||index>=wave.y||index>=arrayLength(&outgoing)${primary?"":"||fgi_state(index).x!=1u"}{return false;}
 ${primary?`fgi_store_common(index,vec4u(0),vec4f(0),vec4f(0),vec4f(0));outgoing[index]=vec4f(0);
 if index>=arrayLength(&origins)||origins[index].w!=1.0||2u*index+1u>=arrayLength(&receipt){return false;}
 if receipt[2u*index].w!=0xfc000001u{return false;}let beta=vec4f(1);let local=vec4f(0,0,0,1);let cone=bitcast<f32>(receipt[2u*index].z);`:"let beta=fgi_throughput(index);let local=fgi_local(index);let cone=fgi_position(index).w;"}
 if beta.w!=1.0||(local.w!=1.0&&local.w!=2.0)||!(cone>=${primary?".125":".25"}&&cone<=1.0)||!gi_wcg_valid(wave.z){return false;}
 ${dielectric?"let medium=paths[1u+4u*fgi_path_capacity()+index];let eta=bitcast<f32>(medium.w);if medium.x!=0u||medium.z!=1u||!(eta>0.0&&eta<=3.402823466e38){return false;}":""}
 let original=rays[lane];let near=original.originNear.w;let limit=original.directionFar.w;
 // Exact solid surface-spawn exclusions are part of geometry, not a card approximation.
 if !(near>=0.0&&limit>near)||!gi_field_unit(original.directionFar.xyz){return false;}
 let spawn=(original.rules.y&16u)!=0u;let source=original.rules.x>>4u;
 let floorSpawn=spawn&&(original.rules.y>>5u)==0x07ffffffu;
 let exactSpawn=spawn&&!floorSpawn;let sourceAt=original.rules.y>>5u;
 if exactSpawn&&(sourceAt>=0x07ffffffu||(sourceAt&3u)!=0u){return false;}
 let sourceKey=(sourceAt<<5u)|(original.rules.w&127u);let floorT=select(-1.0,bitcast<f32>(original.rules.w),floorSpawn);
 if spawn&&(source==0u||(floorSpawn&&!(floorT>=0.0&&floorT<=limit))){return false;}
 let ray=Ray(original.originNear.xyz,index,original.directionFar.xyz,limit);
 let ex=gi_broad_scene_exit(ray.origin,ray.direction,limit,0u,wave.z);
 let end=select(limit,ex.t,ex.valid&&ex.t>near);
 let q=gi_world_card_grid_query_spawn(ray.origin,ray.direction,near,end,wave.z,select(0u,source,spawn),sourceKey,floorT,exactSpawn);
 if q.kind!=1u{return false;}
 // Possible adjacent or overlapping triangles of the prior source retain
 // the original exact parity/adjacency test. Only the unique original
 // triangle was already skipped by the shared grid proof.
 if exactSpawn&&q.owner==source{return false;}
 let h=find_address(ray,q);
 if floorSpawn&&q.owner==source&&h.t<=floorT{return false;}
 if !h.valid||!(h.t>0.0)||!gi_world_card_grid_unrepresented_clear(ray.origin,ray.direction,near,h.t,wave.z)||h.slot>=arrayLength(&lifeRows){return false;}
 atomicOr(&lifeRows[h.slot],1u<<18u);
 let p=ray.origin+ray.direction*h.t;let value=card_outgoing(h.slot,p,h.n,-ray.direction);
 if !(value.w>0.0){return false;}
 let result=local.rgb+beta.rgb*value.rgb;
 if !gi_field_rgb_valid(result){return false;}
 // Retain accumulated local separate from the terminal estimate. The
 // explicit lane sentinel makes all later event consumers ignore old facts.
 fgi_set_local(index,vec4f(local.rgb,2.0));outgoing[index]=vec4f(result,3.0);fgi_set_state_x(index,2u);
 if (wave.w&GI_OPTICAL_SAMPLE_WAVE_BIT)!=0u&&arrayLength(&outgoing)>=GI_OPTICAL_SAMPLE_BANKS*wave.y{
   outgoing[gi_optical_sample_index(4u,wave.y,index)]=vec4f(0);
   // Addressed cards do not provide the exact original hit primitive. Leave
   // the identity guide absent rather than invent one from the representative.
   outgoing[gi_optical_sample_index(5u,wave.y,index)]=vec4f(0);
 }
 ${primary?`paths[fgi_common_base(index)].y=0xfc000001u;
 receipt[2u*index]=vec4u(4u,q.owner-1u,bitcast<u32>(h.t),0u);
 receipt[2u*index+1u]=bitcast<vec4u>(vec4f(p,limit));`:"pathMap[lane]=0xffffffffu;"}return true;
}
${localPrefix?`
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x<actual.w&&id.x<arrayLength(&rays)&&id.x<arrayLength(&pathMap){_=solve(id.x,pathMap[id.x]);}
}`:`
var<workgroup> count:atomic<u32>;var<workgroup> base:u32;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&count,0u);}workgroupBarrier();
 let lane=id.x;var pending=false;var offset=0u;
 if lane<actual.w&&lane<arrayLength(&rays)${primary?"":"&&lane<arrayLength(&pathMap)"}{
   ${primary?"pending=!solve(lane,lane);":"let index=pathMap[lane];pending=index<fgi_path_capacity()&&fgi_state(index).x==1u&&!solve(lane,index);"}
   if pending{offset=atomicAdd(&count,1u);}
 }
 workgroupBarrier();if lid==0u{let n=atomicLoad(&count);base=atomicAdd(&residual[3],n);
   if n>0u{let end=base+n;atomicMax(&residual[0],(end+31u)/32u);atomicMax(&residual[4],(end+63u)/64u);atomicMax(&residual[7],end);}}
 workgroupBarrier();if pending&&base+offset+${GI_SELECTED_EVENT_HEADER_WORDS}u<arrayLength(&residual){
 atomicStore(&residual[base+offset+${GI_SELECTED_EVENT_HEADER_WORDS}u],lane);}
}`}
`;}
