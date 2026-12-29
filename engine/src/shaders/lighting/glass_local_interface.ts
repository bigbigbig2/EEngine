import {GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl} from "../gi/gi_secondary_material.js";
import {giCwbvh8LocalMaterialAttributesWgsl} from "../gi/gi_cwbvh8.js";
import {giForwardPathWgsl} from "../gi/gi_forward_incident.js";
import {GI_SCENE_RAY_WGSL,GI_SELECTED_EVENT_HEADER_WORDS,giCompactFactArenaWgsl} from "../gi/gi_scene_query.js";
import {GI_SPAWN_PLANE_WGSL} from "../gi/gi_spawn_plane.js";
import {GI_WATERTIGHT_WGSL} from "../gi/gi_watertight.js";
import {GPU_INSTANCE_RECORD_WGSL,GPU_INSTANCE_FLAGS as F} from "../../gpu/GpuInstanceAbi.js";
import {GEOMETRY_QUERY_INSTANCE_WGSL} from "../../gpu/GeometryQueryInstanceAbi.js";
import {GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES} from "../../gpu/GeometryQueryDirectory.js";
import {giBroadUncertainRiskWgsl} from "../gi/gi_broad_uncertain_risk.js";

/** Local exact geometry producer, not a lighting approximation. It touches
 * only an actual stable PathID whose ordered medium stack identifies the
 * current single closed source. A proven scalar Native source reaches the
 * dedicated solid physical event directly; all other cases preserve the
 * real exact geometry / Native / general event route. */
export function glassLocalOpticalInterfaceWgsl(banks=0,medium=false):string{
 const optical=banks>0;
 if(!Number.isInteger(banks)||banks<0||banks>3)throw new RangeError("Local optical source requires available actual geometry banks");
 const decoder=optical?giCwbvh8LocalMaterialAttributesWgsl(banks,false,false,3)
    .replace(GEOMETRY_QUERY_INSTANCE_WGSL,"")
    .replace("@group(3) @binding(4) var<storage, read> gi_leaf_directory: array<u32>;","")
    .replace("@group(3) @binding(5) var<storage, read> gi_transforms: array<GeometryQueryInstance>;","")
    .replace(/\bgi_leaf_directory\b/g,"directory").replace(/\bgi_transforms\b/g,"transforms").replace(/@group\(3\)/g,"@group(2)"):"";
 return /*wgsl*/`
${GI_SCENE_RAY_WGSL}
fn gi_leaf_finite(x:f32)->bool{return (bitcast<u32>(x)&0x7f800000u)!=0x7f800000u;}
${GI_WATERTIGHT_WGSL}
${GI_SPAWN_PLANE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
@group(0) @binding(0) var<uniform> args:vec4u;
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,${optical?"read_write":"read"}> pathMap:array<u32>;
@group(0) @binding(4) var<storage,${optical?"read_write":"read"}> paths:array<vec4u>;
@group(0) @binding(5) var<storage,read_write> facts:array<u32>;
${giCompactFactArenaWgsl("facts",true)}
@group(0) @binding(6) var<storage,read_write> worldSelected:array<atomic<u32>>;
@group(0) @binding(7) var<storage,read_write> materialSelected:array<atomic<u32>>;
@group(1) @binding(0) var<storage,read> localSource:array<u32>;
@group(1) @binding(1) var<storage,read> allSceneBounds:array<u32>;
${giBroadUncertainRiskWgsl("allSceneBounds")}
@group(1) @binding(2) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(1) @binding(3) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(1) @binding(4) var<storage,read> directory:array<u32>;
${optical?`${GI_SECONDARY_MATERIAL_WGSL}
@group(0) @binding(8) var<storage,read_write> materialArena:array<u32>;
@group(0) @binding(9) var<storage,read_write> extensionCounter:array<atomic<u32>>;
${giCompactMaterialArenaWgsl("materialArena",true)}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
${giForwardPathWgsl(true,medium)}
${decoder}`:""}
const EPS=0.0000152587890625;
const MAXF=3.402823466e38;
fn v3(at:u32)->vec3f{return bitcast<vec3f>(vec3u(localSource[at],localSource[at+1u],localSource[at+2u]));}
fn finite(v:f32)->bool{return abs(v)<=MAXF;}
fn medium_owner(i:u32)->vec4u{
 let cap=paths[0].x;let header=paths[1u+4u*cap+i];let compact=(paths[0].y&1u)!=0u;let mixed=(paths[0].y&8u)!=0u;
 if header.x!=1u||header.y!=wave.z||header.z!=1u||!(bitcast<f32>(header.w)>0.0){return vec4u(0xffffffffu);}
 let base=1u+5u*cap+select(select(i*8u,i*5u,mixed),i,compact);
 if base>=arrayLength(&paths){return vec4u(0xffffffffu);}
 if (!compact&&!mixed)||(mixed&&(paths[base].y&0x80000000u)!=0u){return paths[base];}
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
fn try_local(lane:u32,index:u32)->u32{
 if wave.z==0u||localSource[1]!=wave.z{return 0u;}
 let owner=medium_owner(index);let ordinal=owner.x;if (owner.y&0x80000000u)!=0u{return 0u;}
 if ordinal>=localSource[0]||ordinal>=arrayLength(&instances)||ordinal>=arrayLength(&transforms){return 0u;}
 let entry=localSource[4u+ordinal];if entry==0u{return 0u;}
 let ray=rays[lane];
 if (ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)==0u||(ray.rules.x>>4u)!=ordinal+1u{return 0u;}
 let inst=instances[ordinal];let gen=bitcast<u32>(inst.bounds_min.w);
 if (inst.flags&${F.Active|F.Transparent|F.VirtualGeometry}u)!=${F.Active|F.Transparent|F.VirtualGeometry}u||
    (inst.flags&${F.GeometryPending|F.AlphaTested|F.WindAnimated|F.MirrorHandedness}u)!=0u||
    inst.product_table_slot!=owner.z||gen!=owner.w||inst.material_handle!=localSource[entry+4u]||
    inst.product_table_slot!=localSource[entry+5u]||gen!=localSource[entry+6u]||inst.geometry_record_index!=localSource[entry+7u]{return 0u;}
 let transform=transforms[ordinal];let ro=geom_affine(transform.worldToObject,ray.originNear.xyz,1.0);let rd=geom_affine(transform.worldToObject,ray.directionFar.xyz,0.0);
 if !all(abs(ro)<vec3f(1e25))||!all(abs(rd)<vec3f(1e25))||all(rd==vec3f(0)){return 0u;}
 let nodeStart=localSource[entry];let nodeCount=localSource[entry+1u];let rowStart=localSource[entry+2u];let rowCount=localSource[entry+3u];
 let priorAt=ray.rules.y>>5u;let priorLocal=ray.rules.w&127u;
 var previous=0u;
 for(var r=0u;r<rowCount;r++){let w=rowStart+r*4u;if localSource[w]==priorAt&&priorLocal<localSource[w+1u]{previous=localSource[localSource[w+2u]+priorLocal];break;}}
 if previous==0u{return 0u;}
 let previousPoints=array<vec3f,3>(v3(previous),v3(previous+4u),v3(previous+8u));
 let setup=gi_watertight_setup(ro,rd);var selected=0xffffffffu;var primitive=0xffffffffu;var t=ray.directionFar.w;
 var bary=vec2f(0.0);var node=0u;var front=false;
 // Compact actual source-local geometry, not an added global owner trace.
 // Unknown canonical spawn operations remain actual global fallback.
 loop{
  if node>=nodeCount{break;}
  let at=nodeStart+node*12u;let escape=localSource[at+3u];if escape<=node||escape>nodeCount{return 0u;}
  let span=local_box(ro,rd,v3(at),v3(at+4u),vec2f(ray.originNear.w,t));
  if span.x>span.y{node=escape;continue;}
  let count=localSource[at+7u];if count==0u{node++;continue;}
  let start=localSource[at+8u];
  for(var k=0u;k<count;k++){
   let q=start+k*16u;if q==previous{continue;}
   let actual=array<vec3f,3>(v3(q),v3(q+4u),v3(q+8u));
   let h=gi_watertight_intersect(actual[0],actual[1],actual[2],setup,ray.originNear.w,t);
   if h.unknown{return 0u;}if !h.accepted{continue;}
   let relation=gi_spawn_plane_relation(previousPoints,actual);
   if relation==2u{return 0u;}
   if relation==1u||gi_spawn_shared_boundary_same_parity(previousPoints,actual,ro,rd,h.front,h.t){continue;}
   let prim=original_primitive(localSource[q+3u],localSource[q+7u],localSource[q+12u]);
   if prim==0xffffffffu{return 0u;}
   if selected==0xffffffffu||h.t<t||(h.t==t&&prim<primitive){selected=q;primitive=prim;t=h.t;bary=h.barycentrics;front=h.front;}
  }
  node=escape;
 }
 if selected==0xffffffffu||front||!(t>=ray.originNear.w&&t<=ray.directionFar.w){return 0u;}
 let bestHi=t+max(1e-6,abs(t)*EPS);
 // Only the fully solved current single physical owner is omitted. Every
 // other actual source, thin/Alpha/opaque/optical or dynamic, is included.
 // Extending to the conservative exit interval protects positive/tie order.
 if !gi_broad_uncertain_clear_except_solved_source(ray.originNear.xyz,ray.originNear.xyz+ray.directionFar.xyz*bestHi,0u,wave.z,ordinal){return 0u;}
 let cap=gi_compact_hit_capacity();if lane>=cap{return 0u;}
 var h:GiSceneHit;
 h.identity=vec4u(1u,ordinal,inst.material_handle,inst.flags);h.geometry=vec4u(inst.product_table_slot,gen,primitive,localSource[selected+12u]);
 h.surface=vec4f(t,bary,0.0);h.uvUnknown=vec4f(0,0,MAXF,bitcast<f32>(localSource[selected+7u]));
 h.work=vec4u(inst.geometry_record_index,0x80000000u|localSource[selected+11u],localSource[selected+13u],0u);
 gi_compact_fact_store(lane,cap,h);
 ${optical?`// Canonical local solid interface event, not an additional material route.
 // Previous delta segments still owe their actual finite directional source
 // overlap; unsupported/uncertain physical inputs retain the precise path.
 if localSource[entry+8u]!=1u||fgi_throughput(index).w!=1.0||!gi_medium_valid(fgi_load_medium(index),wave.z)||
    !fgi_rgb_valid(fgi_local(index).rgb)||!fgi_rgb_valid(fgi_throughput(index).rgb)||
    (fgi_local(index).w!=1.0&&fgi_local(index).w!=2.0){return 1u;}
 let r=gi_compact_resolve_hit(gi_hit_to_fact(h),ray);let hit=r.hit;
 if !gi_hit_ray_context_valid(hit)||!all(abs(hit.attributes.tangent)<=vec4f(3.402823466e38))||hit.surface.w!=0.0||any(hit.identity!=h.identity)||any(hit.geometry!=h.geometry){return 1u;}
 let colorMode=bitcast<f32>(localSource[entry+15u]);if colorMode!=0.0&&colorMode!=1.0&&colorMode!=2.0{return 1u;}
 if colorMode==1.0&&any(hit.attributes.color!=vec4f(1.0)){return 1u;}
 let literal=v3(entry+9u);let color=max(select(literal,literal*hit.attributes.color.rgb,colorMode==2.0),vec3f(0.0));if !fgi_rgb_valid(color){return 1u;}let rough=bitcast<f32>(localSource[entry+12u]);let transmission=bitcast<f32>(localSource[entry+13u]);let thickness=bitcast<f32>(localSource[entry+14u]);
 let sigma=v3(entry+16u);let ior=bitcast<f32>(localSource[entry+19u]);
 // Exactly the neutral normal-map code path from Native. The actual packed
 // vertex basis, including handedness and genuine interpolation, is preserved.
 let baseN=hit.attributes.normal.xyz;let tangent=hit.attributes.tangent;
 let basis=mat3x3f(tangent.xyz,cross(baseN,tangent.xyz)*tangent.w,baseN);
 let raw=basis*vec3f(0,0,1);let l2=dot(raw,raw);let n=select(baseN,raw*inverseSqrt(max(l2,1.0e-30)),l2>1.0e-20&&l2<1.0e20);
 if !all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999||rough<.002||rough>1.0||transmission<=0.0||transmission>1.0||thickness<=0.0||ior<1.0||ior>=100.0{return 1u;}
 let d=(ior-1.0)/(ior+1.0);let f0=min(vec3f(d*d),vec3f(1.0));
 var tail:GiSecondaryMaterial;tail.diffuse=vec4f(color,transmission);tail.specular=vec4f(sigma,ior);tail.normal=vec4f(thickness,0,0,0);
 let ext=atomicAdd(&extensionCounter[0],1u);
 if !gi_compact_material_extension_store(lane,ext,tail){return 1u;}
 let material=GiSecondaryMaterial(vec4f(color*(1.0-transmission),0.0),vec4f(f0,1.0),vec4f(n,rough),vec4f(n,bitcast<f32>(6u)),vec4f(0,0,0,1),vec4f(1.0));
 gi_compact_fact_store(lane,cap,hit);gi_compact_material_store(lane,material);
 // Exact local closure's preceding segment is inside the certified solid.
 // No gas scattering/absorption here; real Beer attenuation remains in the
 // dedicated solid event, not an approximate skipped volume path.
 ${medium?"fgi_apply_segment(index,vec3f(0),vec3f(1),1.0,false);":""}
 // High bit is a private current-lane route, never a physical path ID. The
 // actual shared event partition consumes it exactly once and strips it.
 // Generic medium/field readers reject the out-of-range tagged map entry.
 pathMap[lane]=index|0x80000000u;return 2u;`:"return 1u;"}
}
// The actual exact fact producer owns queue selection and actual indirect
// counts. No second pass over all paths and no separate finalize dispatch.
var<workgroup> worldN:atomic<u32>;var<workgroup> materialN:atomic<u32>;var<workgroup> fastN:atomic<u32>;
var<workgroup> worldBase:u32;var<workgroup> materialBase:u32;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) local:u32){
 if local==0u{atomicStore(&worldN,0u);atomicStore(&materialN,0u);atomicStore(&fastN,0u);worldBase=0u;materialBase=0u;}
 workgroupBarrier();
 let lane=id.x;var owesMaterial=lane<args.w&&lane<arrayLength(&pathMap)&&lane<arrayLength(&rays);
 var solved=0u;var wslot=0u;var mslot=0u;
 if owesMaterial{
  let index=pathMap[lane];
  owesMaterial=index<paths[0].x&&paths[1u+4u*index].x==1u;if owesMaterial{solved=try_local(lane,index);}
  if owesMaterial{if solved==2u{atomicAdd(&fastN,1u);}else{mslot=atomicAdd(&materialN,1u);if solved==0u{wslot=atomicAdd(&worldN,1u);}}}
 }
 workgroupBarrier();
 if local==0u{
  let w=atomicLoad(&worldN);let m=atomicLoad(&materialN);
  if w>0u{worldBase=atomicAdd(&worldSelected[3],w);let end=worldBase+w;atomicMax(&worldSelected[0],(end+31u)/32u);atomicMax(&worldSelected[4],(end+63u)/64u);atomicMax(&worldSelected[7],end);}
  if m>0u{materialBase=atomicAdd(&materialSelected[3],m);let end=materialBase+m;atomicMax(&materialSelected[0],(end+31u)/32u);atomicMax(&materialSelected[4],(end+63u)/64u);atomicMax(&materialSelected[7],end);}
  // Diagnostic-only counts occupy reserved words, never indirect XYZ.
  let fast=atomicLoad(&fastN);if fast>0u{atomicAdd(&worldSelected[12],fast);}
  if m+fast>w{atomicAdd(&worldSelected[13],m+fast-w);}
 }
 workgroupBarrier();
 if owesMaterial&&solved!=2u{
  let mat=materialBase+mslot+${GI_SELECTED_EVENT_HEADER_WORDS}u;if mat<arrayLength(&materialSelected){atomicStore(&materialSelected[mat],lane);}
  if solved==0u{let world=worldBase+wslot+${GI_SELECTED_EVENT_HEADER_WORDS}u;if world<arrayLength(&worldSelected){atomicStore(&worldSelected[world],lane);}}
 }
}

`;}
export const GLASS_LOCAL_INTERFACE_WGSL=glassLocalOpticalInterfaceWgsl();
