import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl} from "../gi/gi_scene_query.js";
import {GI_SPAWN_PLANE_WGSL} from "../gi/gi_spawn_plane.js";
import {GI_WATERTIGHT_WGSL} from "../gi/gi_watertight.js";
import {GPU_INSTANCE_RECORD_WGSL,GPU_INSTANCE_FLAGS as F} from "../../gpu/GpuInstanceAbi.js";
import {GEOMETRY_QUERY_INSTANCE_WGSL} from "../../gpu/GeometryQueryInstanceAbi.js";
import {GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES} from "../../gpu/GeometryQueryDirectory.js";
import {giBroadUncertainRiskWgsl} from "../gi/gi_broad_uncertain_risk.js";

/** Local exact geometry producer, not a lighting approximation. It touches
 * only an actual stable PathID whose ordered medium stack identifies the
 * current single closed source. Native and physical source evaluation
 * remain the same downstream owners. */
export const GLASS_LOCAL_INTERFACE_WGSL=/*wgsl*/`
${GI_SCENE_RAY_WGSL}
fn gi_leaf_finite(x:f32)->bool{return (bitcast<u32>(x)&0x7f800000u)!=0x7f800000u;}
${GI_WATERTIGHT_WGSL}
${GI_SPAWN_PLANE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
@group(0) @binding(0) var<uniform> args:vec4u;
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> pathMap:array<u32>;
@group(0) @binding(4) var<storage,read> paths:array<vec4u>;
@group(0) @binding(5) var<storage,read_write> facts:array<u32>;
${giCompactFactArenaWgsl("facts",true)}
@group(0) @binding(6) var<storage,read_write> localFlags:array<u32>;
@group(1) @binding(0) var<storage,read> localSource:array<u32>;
@group(1) @binding(1) var<storage,read> allSceneBounds:array<u32>;
${giBroadUncertainRiskWgsl("allSceneBounds")}
@group(1) @binding(2) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(1) @binding(3) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(1) @binding(4) var<storage,read> directory:array<u32>;
const EPS=0.0000152587890625;
const MAXF=3.402823466e38;
fn v3(at:u32)->vec3f{return bitcast<vec3f>(vec3u(localSource[at],localSource[at+1u],localSource[at+2u]));}
fn finite(v:f32)->bool{return abs(v)<=MAXF;}
fn medium_owner(i:u32)->vec4u{
 let cap=paths[0].x;let header=paths[1u+4u*cap+i];let compact=(paths[0].y&1u)!=0u;
 if header.x!=1u||header.y!=wave.z||header.z!=1u||!(bitcast<f32>(header.w)>0.0){return vec4u(0xffffffffu);}
 let base=1u+5u*cap+select(i*8u,i,compact);
 if base>=arrayLength(&paths){return vec4u(0xffffffffu);}
 if !compact{return paths[base];}
 let id=paths[base].x;let t=paths[0].w+2u*(id-1u);
 if id==0u||id>paths[0].z||t>=arrayLength(&paths){return vec4u(0xffffffffu);}
 let owner=paths[t];return select(vec4u(0xffffffffu),owner,owner.y==id);
}
fn geom_affine(m:array<f32,12>,p:vec3f,w:f32)->vec3f{
 return vec3f(m[0],m[1],m[2])*p.x+vec3f(m[4],m[5],m[6])*p.y+vec3f(m[8],m[9],m[10])*p.z+vec3f(m[3],m[7],m[11])*w;
}
fn local_box(ro:vec3f,rd:vec3f,lo0:vec3f,hi0:vec3f,span:vec2f)->vec2f{
 // Same actual conservative local interval arithmetic as canonical CWBVH.
 let pad=max(vec3f(1e-6),(max(abs(lo0),abs(hi0))+abs(ro))*.000002);
 let low=lo0-pad;let high=hi0+pad;let zero=rd==vec3f(0);
 if any(zero&((ro<low)|(ro>high))){return vec2f(1,0);}
 let inv=vec3f(1)/select(rd,vec3f(1),zero);let a=(low-ro)*inv;let b=(high-ro)*inv;
 let lo=select(min(a,b),vec3f(-3.0e38),zero);let hi=select(max(a,b),vec3f(3.0e38),zero);
 return vec2f(max(span.x,max(lo.x,max(lo.y,lo.z))),min(span.y,min(hi.x,min(hi.y,hi.z))));
}
fn original_primitive(at:u32,packed:u32,cluster:u32)->u32{
 let row=packed>>7u;let prim=packed&127u;let skip=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 if at<skip||at+18u>=arrayLength(&directory)||directory[at+15u]!=cluster||prim>=directory[at+3u]{return 0xffffffffu;}
 let segment=at-skip;let off=segment+directory[at+18u]+prim;
 if off>=arrayLength(&directory){return 0xffffffffu;}return directory[off];
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=args.w||lane>=arrayLength(&localFlags){return;}localFlags[lane]=0u;
 if lane>=arrayLength(&rays)||lane>=arrayLength(&pathMap)||wave.z==0u||localSource[1]!=wave.z{return;}
 let index=pathMap[lane];if index>=paths[0].x||paths[1u+4u*index].x!=1u{return;}
 let owner=medium_owner(index);let ordinal=owner.x;
 if ordinal>=localSource[0]||ordinal>=arrayLength(&instances)||ordinal>=arrayLength(&transforms){return;}
 let entry=localSource[4u+ordinal];if entry==0u{return;}
 let ray=rays[lane];
 if (ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)==0u||(ray.rules.x>>4u)!=ordinal+1u{return;}
 let inst=instances[ordinal];let gen=bitcast<u32>(inst.bounds_min.w);
 if (inst.flags&${F.Active|F.Transparent|F.VirtualGeometry}u)!=${F.Active|F.Transparent|F.VirtualGeometry}u||
    (inst.flags&${F.GeometryPending|F.AlphaTested|F.WindAnimated|F.MirrorHandedness}u)!=0u||
    inst.product_table_slot!=owner.z||gen!=owner.w||inst.material_handle!=localSource[entry+4u]||
    inst.product_table_slot!=localSource[entry+5u]||gen!=localSource[entry+6u]||inst.geometry_record_index!=localSource[entry+7u]{return;}
 let transform=transforms[ordinal];let ro=geom_affine(transform.worldToObject,ray.originNear.xyz,1.0);let rd=geom_affine(transform.worldToObject,ray.directionFar.xyz,0.0);
 if !all(abs(ro)<vec3f(1e25))||!all(abs(rd)<vec3f(1e25))||all(rd==vec3f(0)){return;}
 let nodeStart=localSource[entry];let nodeCount=localSource[entry+1u];let rowStart=localSource[entry+2u];let rowCount=localSource[entry+3u];
 let priorAt=ray.rules.y>>5u;let priorLocal=ray.rules.w&127u;
 var previous=0u;
 for(var r=0u;r<rowCount;r++){let w=rowStart+r*4u;if localSource[w]==priorAt&&priorLocal<localSource[w+1u]{previous=localSource[localSource[w+2u]+priorLocal];break;}}
 if previous==0u{return;}
 let previousPoints=array<vec3f,3>(v3(previous),v3(previous+4u),v3(previous+8u));
 let setup=gi_watertight_setup(ro,rd);var selected=0xffffffffu;var primitive=0xffffffffu;var t=ray.directionFar.w;
 var bary=vec2f(0.0);var node=0u;var front=false;
 // Compact actual source-local geometry, not an added global owner trace.
 // Unknown canonical spawn operations remain actual global fallback.
 loop{
  if node>=nodeCount{break;}
  let at=nodeStart+node*12u;let escape=localSource[at+3u];if escape<=node||escape>nodeCount{return;}
  let span=local_box(ro,rd,v3(at),v3(at+4u),vec2f(ray.originNear.w,t));
  if span.x>span.y{node=escape;continue;}
  let count=localSource[at+7u];if count==0u{node++;continue;}
  let start=localSource[at+8u];
  for(var k=0u;k<count;k++){
   let q=start+k*16u;if q==previous{continue;}
   let actual=array<vec3f,3>(v3(q),v3(q+4u),v3(q+8u));
   let h=gi_watertight_intersect(actual[0],actual[1],actual[2],setup,ray.originNear.w,t);
   if h.unknown{return;}if !h.accepted{continue;}
   let relation=gi_spawn_plane_relation(previousPoints,actual);
   if relation==2u{return;}
   if relation==1u||gi_spawn_shared_boundary_same_parity(previousPoints,actual,ro,rd,h.front,h.t){continue;}
   let prim=original_primitive(localSource[q+3u],localSource[q+7u],localSource[q+12u]);
   if prim==0xffffffffu{return;}
   if selected==0xffffffffu||h.t<t||(h.t==t&&prim<primitive){selected=q;primitive=prim;t=h.t;bary=h.barycentrics;front=h.front;}
  }
  node=escape;
 }
 if selected==0xffffffffu||front||!(t>=ray.originNear.w&&t<=ray.directionFar.w){return;}
 let bestHi=t+max(1e-6,abs(t)*EPS);
 // Only the fully solved current single physical owner is omitted. Every
 // other actual source, thin/Alpha/opaque/optical or dynamic, is included.
 // Extending to the conservative exit interval protects positive/tie order.
 if !gi_broad_uncertain_clear_except_solved_source(ray.originNear.xyz,ray.originNear.xyz+ray.directionFar.xyz*bestHi,0u,wave.z,ordinal){return;}
 let cap=gi_compact_hit_capacity();if lane>=cap{return;}
 var h:GiSceneHit;
 h.identity=vec4u(1u,ordinal,inst.material_handle,inst.flags);h.geometry=vec4u(inst.product_table_slot,gen,primitive,localSource[selected+12u]);
 h.surface=vec4f(t,bary,0.0);h.uvUnknown=vec4f(0,0,MAXF,bitcast<f32>(localSource[selected+7u]));
 h.work=vec4u(inst.geometry_record_index,0x80000000u|localSource[selected+11u],localSource[selected+13u],0u);
 gi_compact_fact_store(lane,cap,h);localFlags[lane]=1u;
}
`;
