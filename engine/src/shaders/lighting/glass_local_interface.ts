import {GI_SECONDARY_NUMERIC_WGSL,GI_SECONDARY_BRDF_WGSL} from "../gi/gi_forward_secondary.js";
import {GI_DIELECTRIC_TRANSPORT_WGSL} from "../gi/gi_dielectric_transport.js";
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
 * current single closed source. A proven scalar Native source owns the
 * finite multi-interface prefix and actual lighting debts directly; all
 * other cases preserve the real exact geometry / Native / general route. */
export function glassLocalOpticalInterfaceWgsl(banks=0,medium=false):string{
 const optical=banks>0;
 if(!Number.isInteger(banks)||banks<0||banks>4)throw new RangeError("Local optical source requires available actual geometry banks");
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
@group(0) @binding(2) var<storage,${optical?"read_write":"read"}> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,${optical?"read_write":"read"}> pathMap:array<u32>;
@group(0) @binding(4) var<storage,${optical?"read_write":"read"}> paths:array<vec4u>;
@group(0) @binding(5) var<storage,read_write> facts:array<u32>;
${giCompactFactArenaWgsl("facts",true)}
@group(0) @binding(6) var<storage,read_write> worldSelected:array<atomic<u32>>;
${optical?"":"@group(0) @binding(7) var<storage,read_write> materialSelected:array<atomic<u32>>;"}
@group(1) @binding(0) var<storage,read> localSource:array<u32>;
@group(1) @binding(1) var<storage,read> allSceneBounds:array<u32>;
${giBroadUncertainRiskWgsl("allSceneBounds")}
@group(1) @binding(2) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(1) @binding(3) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(1) @binding(4) var<storage,read> directory:array<u32>;
${optical?`${GI_SECONDARY_MATERIAL_WGSL}
@group(0) @binding(8) var<storage,read_write> materialArena:array<u32>;
${giCompactMaterialArenaWgsl("materialArena",true)}
${GI_SECONDARY_NUMERIC_WGSL}
${giForwardPathWgsl(true,medium)}
${GI_SECONDARY_BRDF_WGSL}
${GI_DIELECTRIC_TRANSPORT_WGSL}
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
fn try_local(lane:u32,index:u32${optical?",previousDebt:ptr<function,u32>":""})->u32{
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
 ${optical?"":"gi_compact_fact_store(lane,cap,h);"}
 ${optical?`// Canonical local solid interface event, not an additional material route.
 // Previous delta segments still owe their actual finite directional source
 // overlap; unsupported/uncertain physical inputs retain the precise path.
 if localSource[entry+8u]!=1u||fgi_throughput(index).w!=1.0||!gi_medium_valid(fgi_load_medium(index),wave.z)||
    !fgi_rgb_valid(fgi_local(index).rgb)||!fgi_rgb_valid(fgi_throughput(index).rgb)||
    (fgi_local(index).w!=1.0&&fgi_local(index).w!=2.0){return 0u;}
 let r=gi_compact_resolve_hit(gi_hit_to_fact(h),ray);let hit=r.hit;
 if !gi_hit_ray_context_valid(hit)||!all(abs(hit.attributes.tangent)<=vec4f(3.402823466e38))||hit.surface.w!=0.0||any(hit.identity!=h.identity)||any(hit.geometry!=h.geometry){return 0u;}
 let colorMode=bitcast<f32>(localSource[entry+15u]);if colorMode!=0.0&&colorMode!=1.0&&colorMode!=2.0{return 0u;}
 if colorMode==1.0&&any(hit.attributes.color!=vec4f(1.0)){return 0u;}
 let literal=v3(entry+9u);let color=max(select(literal,literal*hit.attributes.color.rgb,colorMode==2.0),vec3f(0.0));if !fgi_rgb_valid(color){return 0u;}let rough=bitcast<f32>(localSource[entry+12u]);let transmission=bitcast<f32>(localSource[entry+13u]);let thickness=bitcast<f32>(localSource[entry+14u]);
 let sigma=v3(entry+16u);let ior=bitcast<f32>(localSource[entry+19u]);
 // Exactly the neutral normal-map code path from Native. The actual packed
 // vertex basis, including handedness and genuine interpolation, is preserved.
 let baseN=hit.attributes.normal.xyz;let tangent=hit.attributes.tangent;
 let basis=mat3x3f(tangent.xyz,cross(baseN,tangent.xyz)*tangent.w,baseN);
 let raw=basis*vec3f(0,0,1);let l2=dot(raw,raw);let n=select(baseN,raw*inverseSqrt(max(l2,1.0e-30)),l2>1.0e-20&&l2<1.0e20);
 if !all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999||rough<.002||rough>1.0||transmission<=0.0||transmission>1.0||thickness<=0.0||ior<1.0||ior>=100.0{return 0u;}
 let d=(ior-1.0)/(ior+1.0);let f0=min(vec3f(d*d),vec3f(1.0));
 var tail:GiSecondaryMaterial;tail.diffuse=vec4f(color,transmission);tail.specular=vec4f(sigma,ior);tail.normal=vec4f(thickness,0,0,0);
 let material=GiSecondaryMaterial(vec4f(color*(1.0-transmission),0.0),vec4f(f0,1.0),vec4f(n,rough),vec4f(n,bitcast<f32>(6u)),vec4f(0,0,0,1),vec4f(1.0));
 if !sec_supported(hit,material,ray,false,true){return 0u;}
 let prior=fgi_state(index);let priorL=fgi_local(index);let priorB=fgi_throughput(index);
 let origin=fgi_position(index);
 // Exact existing closed-source spawn: a rejected debt can replay this
 // original ray and full pre-prefix physical state without reconstruction error.
 if ray.originNear.w!=0.0||ray.directionFar.w!=512.0||origin.w!=0.0||any(bitcast<vec3u>(origin.xyz)!=bitcast<vec3u>(ray.originNear.xyz)){return 0u;}
 ${medium?"if fgi_sky_source(index).z!=0.0{return 0u;}":""}
 let oldMedium=fgi_load_medium(index);
 // Actual previous boundary optics must equal the frozen scalar interface.
 // The paired debt stores these exact optics, not a new material/IOR.
 if any(oldMedium.boundaries[0].identity!=owner)||any(bitcast<vec4u>(tail.specular)!=bitcast<vec4u>(oldMedium.boundaries[0].optics)){return 0u;}
 var nextMedium=oldMedium;
 let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
 let geom=SurfaceGeometry(material.normal.xyz,hit.attributes.geometric.xyz,point,-ray.directionFar.xyz);
 let seed=fgi_hash(hit.identity.y^fgi_hash(hit.geometry.z)^fgi_hash(bitcast<u32>(point.x))^fgi_hash(bitcast<u32>(point.y))^fgi_hash(bitcast<u32>(point.z))^fgi_hash(wave.x)^0x8b37fb95u^fgi_hash(prior.w+prior.z*0x9e3779b9u));
 let event=gi_medium_interface(oldMedium,hit,tail,wave.z,false,owner);
 if !event.valid{return 0u;}
 let q=dielectric_base_sample(material,tail,geom,event.etaI,event.etaT,seed,event.entering,false);
 if !q.valid{return 0u;}
 if q.changesMedium&&!gi_medium_transition(&nextMedium,hit,tail,event,true,wave.z,owner){return 0u;}
 if !fgi_medium_representable(nextMedium){return 0u;}
 let beer=gi_medium_beer(oldMedium,length(point-fgi_position(index).xyz),wave.z);
 if beer.w!=1.0{return 0u;}
 let interval=beer.rgb;var throughput=priorB.rgb*(interval*q.weight);var survival=1.0;var rouletteTerminated=false;
 let estimated=priorL.w==2.0;
 if any(throughput>vec3f(0.0)){
   let etaImportance=bitcast<f32>(nextMedium.header.w)/bitcast<f32>(oldMedium.header.w);
   let rrCap=select(.85,select(.35,.10,prior.z>=11u||(nextMedium.header.x==0u&&prior.z>=12u)),(nextMedium.header.x>0u&&prior.z>=7u)||prior.z>=10u);
   let localWeight=max(q.weight.r,max(q.weight.g,q.weight.b));
   let cumulative=(estimated||prior.z>=1u)&&(!q.delta||prior.z>=3u)&&prior.z>=3u;
   let rrMetric=select(localWeight,min(localWeight,max(throughput.r,max(throughput.g,throughput.b))),cumulative);
   survival=clamp(rrMetric*etaImportance,select(.1,.05,cumulative),rrCap);
   if fgi_rand(seed^0xf34789bdu)>=survival{throughput=vec3f(0.0);rouletteTerminated=true;}else{throughput/=survival;}
 }
 if !fgi_rgb_valid(throughput){return 0u;}
 let terminal=!any(throughput>vec3f(0.0));
 let packed=bitcast<u32>(hit.uvUnknown.w);let row=packed>>7u;
 let at=hit.work.z+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 if !terminal&&(hit.identity.y>=0x0fffffffu||at>=0x08000000u||at<hit.work.z){return 0u;}
 // All current finite NEE remains owed, including a real transmitted lobe
 // towards an exterior source. Reuse the present compact fact/material
 // scratch as a disjoint actual event arena BEFORE the residual world trace.
 // No positive direct contribution or delta-source visibility is discarded.
 if (wave.w&18u)!=0u{
   let dims=gi_compact_material_dims();let debtCap=min(wave.y,min(cap,min(dims.x,dims.y)));
   let debt=atomicAdd(&worldSelected[11],1u);if debt>=debtCap{return 0u;}
   var mt=tail;
   mt.glossy=vec4f(ray.originNear.xyz,interval.x);mt.emission=vec4f(ray.directionFar.xyz,interval.y);mt.energy=vec4f(priorB.rgb,interval.z);
   gi_compact_fact_store(debt,cap,hit);gi_compact_material_store(debt,material);
   if !gi_compact_material_extension_store(debt,debt,mt){return 0u;}
   // Integer PathID, seed, bounce and list link never pass through an f32
   // NaN payload; temporary debt slots remain raw u32 storage at this boundary.
   let b=debt*24u;let t=(dims.x+debt)*24u;
   materialArena[b+12u]=ray.rules.x;materialArena[b+13u]=ray.rules.y;materialArena[b+14u]=ray.rules.z;materialArena[b+15u]=ray.rules.w;
   materialArena[b+16u]=index;materialArena[b+17u]=oldMedium.header.w;materialArena[b+18u]=owner.y;materialArena[b+19u]=prior.y;
   materialArena[t+9u]=prior.w;materialArena[t+10u]=prior.z;materialArena[t+11u]=*previousDebt;
   *previousDebt=debt;atomicMax(&worldSelected[3],debt+1u);atomicMax(&worldSelected[0],(debt+32u)/32u);atomicMax(&worldSelected[4],(debt+64u)/64u);atomicMax(&worldSelected[7],debt+1u);
 }
 if terminal{
   fgi_store_common(index,vec4u(2u,select(0xffffffffu,0xfffffffeu,rouletteTerminated),prior.z+1u,seed),priorL,vec4f(0,0,0,1),vec4f(point,survival));
 }else{
   let interior=(wave.w&4096u)!=0u&&nextMedium.header.x==1u&&all(nextMedium.boundaries[0].identity==owner);
   let hint=select(0u,GI_RAY_OWNED_INTERIOR_BIT,interior);
   rays[lane]=GiSceneRay(vec4f(point,0.0),vec4f(q.direction,512.0),vec4u(4u|hint|((hit.identity.y+1u)<<4u),11u|GI_RAY_SURFACE_SPAWN_BIT|(at<<5u),ray.rules.z,packed));
   fgi_store_common(index,vec4u(1u,lane,prior.z+1u,seed),priorL,vec4f(throughput,select(1.0,2.0,q.delta)),vec4f(point,0.0));
 }
 fgi_store_medium(index,nextMedium);
 ${medium?"fgi_set_segment_tag(index,0.0);":""}
 return 2u;`:"return 1u;"}}
${optical?`// Local work slice: a genuinely continuing path remains active after
// the work-unit limit and enters the exact world frontier, never clipped.
// Delta segments retain actual finite source-overlap debt on that frontier.
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=args.w||lane>=arrayLength(&pathMap)||lane>=arrayLength(&rays)||lane+${GI_SELECTED_EVENT_HEADER_WORDS}u>=arrayLength(&worldSelected){return;}
 let index=pathMap[lane];var last=0xffffffffu;var solved=0u;
 if index<fgi_path_capacity()&&fgi_state(index).x==1u{
   for(var j=0u;j<4u;j++){
     if fgi_state(index).x!=1u||try_local(lane,index,&last)!=2u{break;}solved++;
   }
 }
 atomicStore(&worldSelected[${GI_SELECTED_EVENT_HEADER_WORDS}u+lane],last);
 if solved>0u{atomicAdd(&worldSelected[12],solved);atomicAdd(&worldSelected[13],1u);}
}`:`
// The actual exact fact producer owns queue selection and actual indirect
// counts. No second pass over all paths and no separate finalize dispatch.
var<workgroup> worldN:atomic<u32>;var<workgroup> materialN:atomic<u32>;
var<workgroup> worldBase:u32;var<workgroup> materialBase:u32;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) local:u32){
 if local==0u{atomicStore(&worldN,0u);atomicStore(&materialN,0u);worldBase=0u;materialBase=0u;}
 workgroupBarrier();
 let lane=id.x;var owesMaterial=lane<args.w&&lane<arrayLength(&pathMap)&&lane<arrayLength(&rays);
 var solved=0u;var wslot=0u;var mslot=0u;
 if owesMaterial{
  let index=pathMap[lane];
  owesMaterial=index<paths[0].x&&paths[1u+4u*index].x==1u;if owesMaterial{solved=try_local(lane,index);}
  if owesMaterial{mslot=atomicAdd(&materialN,1u);if solved==0u{wslot=atomicAdd(&worldN,1u);}}
 }
 workgroupBarrier();
 if local==0u{
  let w=atomicLoad(&worldN);let m=atomicLoad(&materialN);
  if w>0u{worldBase=atomicAdd(&worldSelected[3],w);let end=worldBase+w;atomicMax(&worldSelected[0],(end+31u)/32u);atomicMax(&worldSelected[4],(end+63u)/64u);atomicMax(&worldSelected[7],end);}
  if m>0u{materialBase=atomicAdd(&materialSelected[3],m);let end=materialBase+m;atomicMax(&materialSelected[0],(end+31u)/32u);atomicMax(&materialSelected[4],(end+63u)/64u);atomicMax(&materialSelected[7],end);}
  // Diagnostic-only counts occupy reserved words, never indirect XYZ.
  if m>w{atomicAdd(&worldSelected[13],m-w);}
 }
 workgroupBarrier();
 if owesMaterial&&solved!=2u{
  let mat=materialBase+mslot+${GI_SELECTED_EVENT_HEADER_WORDS}u;if mat<arrayLength(&materialSelected){atomicStore(&materialSelected[mat],lane);}
  if solved==0u{let world=worldBase+wslot+${GI_SELECTED_EVENT_HEADER_WORDS}u;if world<arrayLength(&worldSelected){atomicStore(&worldSelected[world],lane);}}
 }
}
`}
`;}
export const GLASS_LOCAL_INTERFACE_WGSL=glassLocalOpticalInterfaceWgsl();


export function glassLocalOpticalResolveWgsl(medium:boolean):string{return /*wgsl*/`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${GI_SECONDARY_NUMERIC_WGSL}
${giForwardPathWgsl(true,medium)}
@group(0) @binding(0) var<uniform> actual:vec4u;
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read_write> pathMap:array<u32>;
@group(0) @binding(3) var<storage,read_write> paths:array<vec4u>;
@group(0) @binding(4) var<storage,read> materialArena:array<u32>;
${giCompactMaterialArenaWgsl("materialArena",false)}
@group(0) @binding(5) var<storage,read> eventQueue:array<u32>;
@group(0) @binding(6) var<storage,read_write> worldRoute:array<atomic<u32>>;
@group(0) @binding(7) var<storage,read> localResults:array<vec4f>;
@group(0) @binding(8) var<storage,read_write> outgoing:array<vec4f>;
@group(0) @binding(9) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(10) var<storage,read> facts:array<u32>;
${giCompactFactArenaWgsl("facts",false)}
fn local_prefix_restore(index:u32,lane:u32,e:u32,local:vec4f)->bool{
 if lane>=arrayLength(&rays)||e>=gi_compact_hit_capacity()||!gi_compact_material_extension_valid(e){return false;}
 let b=e*24u;let at=(gi_compact_material_dims().x+gi_compact_material_extension_slot(e))*24u;
 let h=gi_compact_fact_load(e,gi_compact_hit_capacity());let mt=gi_compact_material_extension_load(e);
 var prior:GiPathMedium;prior.header=vec4u(1u,wave.z,1u,materialArena[b+17u]);
 prior.boundaries[0]=GiMediumBoundary(vec4u(h.identity.y,materialArena[b+18u],h.geometry.xy),mt.specular);
 if !gi_medium_valid(prior,wave.z)||!fgi_medium_representable(prior){return false;}
 let rules=vec4u(materialArena[b+12u],materialArena[b+13u],materialArena[b+14u],materialArena[b+15u]);
 rays[lane]=GiSceneRay(vec4f(mt.glossy.xyz,0.0),vec4f(mt.emission.xyz,512.0),rules);
 fgi_store_common(index,vec4u(1u,materialArena[b+19u],materialArena[at+10u],materialArena[at+9u]),local,vec4f(mt.energy.rgb,1.0),vec4f(mt.glossy.xyz,0.0));
 fgi_store_medium(index,prior);${medium?"fgi_set_segment_tag(index,0.0);":""}
 return true;
}
var<workgroup> count:atomic<u32>;var<workgroup> base:u32;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&count,0u);base=0u;}workgroupBarrier();
 let lane=gid.x;var activePath=false;var offset=0u;
 if lane<actual.w&&lane<arrayLength(&pathMap)&&lane+${GI_SELECTED_EVENT_HEADER_WORDS}u<arrayLength(&eventQueue){
   let index=pathMap[lane];
   if index<fgi_path_capacity()&&index<wave.y{
     var last=eventQueue[${GI_SELECTED_EVENT_HEADER_WORDS}u+lane];let local=fgi_local(index);var L=local.rgb;var ok=true;
     var chain:array<u32,4>;var n=0u;
     loop{
       if last==0xffffffffu{break;}
       if n>=4u||last>=eventQueue[7]||last>=arrayLength(&localResults)||!gi_compact_material_extension_valid(last){ok=false;break;}
       if materialArena[last*24u+16u]!=index{ok=false;break;}
       let at=(gi_compact_material_dims().x+gi_compact_material_extension_slot(last))*24u;
       chain[n]=last;n++;last=materialArena[at+11u];
     }
     let chainValid=ok;
     // Original per-path ordering and multiplication order, including the
     // exact Beer factor paid before that event's true direct contribution.
     for(var j=n;j>0u;j--){
       let e=chain[j-1u];let mt=gi_compact_material_extension_load(e);let D=localResults[e];
       if D.w!=1.0||!fgi_rgb_valid(D.rgb){ok=false;break;}
       L+=mt.energy.rgb*(vec3f(mt.glossy.w,mt.emission.w,mt.energy.w)*D.rgb);
     }
     if ok&&fgi_rgb_valid(L){
       fgi_set_local(index,vec4f(L,local.w));
       let state=fgi_state(index).x;
       if state==2u&&index<arrayLength(&outgoing){outgoing[index]=vec4f(L,select(2.0,3.0,local.w==2.0));}
       activePath=state==1u;
     }else if chainValid&&n>0u&&local_prefix_restore(index,lane,chain[n-1u],local){
       // Unpaid source contribution remains within the original exact
       // current world path. Do not consume any part of a rejected prefix.
       activePath=true;
     }else{fgi_set_pending(index,7u);}
     if activePath{offset=atomicAdd(&count,1u);}else{pathMap[lane]=0xffffffffu;}
   }
 }
 workgroupBarrier();if lid==0u{let n=atomicLoad(&count);if n>0u{base=atomicAdd(&worldRoute[3],n);let end=base+n;atomicMax(&worldRoute[0],(end+31u)/32u);atomicMax(&worldRoute[4],(end+63u)/64u);atomicMax(&worldRoute[7],end);}}
 workgroupBarrier();if activePath&&base+offset+${GI_SELECTED_EVENT_HEADER_WORDS}u<arrayLength(&worldRoute){atomicStore(&worldRoute[base+offset+${GI_SELECTED_EVENT_HEADER_WORDS}u],lane);}
}`;}
