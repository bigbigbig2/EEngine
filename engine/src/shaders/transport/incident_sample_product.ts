import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_WGSL } from "../gi/gi_scene_material.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";

// The ordinary transport product itself persists. Its source facts are not a
// second cache behind a still-running full-domain query. Each dirty direction
// is compacted once; an unchanged physical sample needs no geometry, Native
// or light evaluation. An illumination-only change can reuse the true hit and
// evaluated Native source. Optical high-frequency events remain separate.
export const INCIDENT_PATH_FACT_BYTES=144;
export const INCIDENT_PRODUCT_PARAMS_BYTES=80;
export const INCIDENT_WORK_PARAMS_BYTES=32;
export const INCIDENT_DELTA_HEADER_BYTES=16;
const TYPE_WGSL=`
struct Receiver {pointPdf:vec4f,geometricSupport:vec4f,shadingValid:vec4f,identityPixel:vec4u}
struct PathFact {
 identity:vec4u,geometry:vec4u,surface:vec4f,uvUnknown:vec4f,work:vec4u,geometric:vec4f,
 shadowNear:vec4f,shadowFar:vec4f,
 qualification:vec4u, // next refresh time, actual source visibility demand, live true source fact, reserved
}
struct ProductParams {
 domain:vec4u, // directions, previous valid, now (monotonic ms), sample refresh interval
 flags:vec4u, // previous geometry usable, actual same illumination, same Native closure, moving box valid
 dirtyMin:vec4f,dirtyMax:vec4f,
 counts:vec4u, // actual reserved base receiver count

}
struct WorkParams{range:vec4u, // span base, span bound, whole directional product capacity, relight flag
 control:vec4u, // actual current scene span, extended source records, refresh actual count slot, unused
}
fn finite3(p:vec3f)->bool{return all(abs(p)<=vec3f(3.402823466e38));}
fn hash32(x:u32)->u32{var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn cell_scale(r:Receiver)->i32{return i32(clamp(floor(log2(max(r.geometricSupport.w/4.0,1e-6))),-20.0,20.0));}
fn cell_at(r:Receiver,scale:i32)->vec3i{return vec3i(floor(r.pointPdf.xyz/exp2(f32(scale))));}
fn cell_hash(key:vec2u,scale:i32,cell:vec3i)->u32{
 let c=bitcast<vec3u>(cell);
 return hash32(key.x ^ hash32(key.y) ^ hash32(bitcast<u32>(scale)) ^ hash32(c.x) ^ hash32(c.y+0x85ebca6bu) ^ hash32(c.z+0xc2b2ae35u));
}
fn actual_anchor_match(a:Receiver,b:Receiver)->bool{
 if b.shadingValid.w!=1.0||any(a.identityPixel.xy!=b.identityPixel.xy){return false;}
 if dot(a.geometricSupport.xyz,b.geometricSupport.xyz)<0.9995{return false;}
 // One actual projected source footprint, rather than merging unrelated
 // receivers merely on an instance ID or a hash match. Native's existing
 // spatial reconstruction already consumes this same geometric support.
 let footprint=min(a.geometricSupport.w,b.geometricSupport.w)/16.0;
 let delta=a.pointPdf.xyz-b.pointPdf.xyz;
 return footprint>0.0&&length(delta)<=footprint&&abs(dot(delta,a.geometricSupport.xyz))<=footprint*.125;
}
fn ray_overlaps_dirty(originNear:vec4f,directionFar:vec4f,p:ProductParams)->bool{
 if p.flags.w==0u{return false;}
 let d=directionFar.xyz;let o=originNear.xyz;
 if !finite3(d)||!finite3(o)||directionFar.w<originNear.w{return true;}
 var lo=originNear.w;var hi=directionFar.w;
 let pad=(max(max(abs(p.dirtyMin.xyz),abs(p.dirtyMax.xyz)),abs(o))+vec3f(1.0))*1.0e-6;
 let bmin=p.dirtyMin.xyz-pad;let bmax=p.dirtyMax.xyz+pad;
 for(var k=0u;k<3u;k++){
  if abs(d[k])<1e-12{if o[k]<bmin[k]||o[k]>bmax[k]{return false;}}
  else{let a=(bmin[k]-o[k])/d[k];let b=(bmax[k]-o[k])/d[k];lo=max(lo,min(a,b));hi=min(hi,max(a,b));if lo>hi{return false;}}
 }
 return true;
}
`;

export function incidentProductSelectionWgsl(extended:boolean):string{return `
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${TYPE_WGSL}
@group(0) @binding(0) var<uniform> p:ProductParams;
@group(0) @binding(1) var<storage,read_write> receivers:array<Receiver>;
@group(0) @binding(2) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> li:array<vec4f>;
@group(0) @binding(4) var<storage,read_write> pdf:array<f32>;
@group(0) @binding(5) var<storage,read_write> facts:array<PathFact>;
@group(0) @binding(6) var<storage,read_write> material:array<GiSecondaryMaterial>;
@group(0) @binding(7) var<storage,read> prevReceivers:array<Receiver>;
@group(0) @binding(8) var<storage,read> prevRays:array<GiSceneRay>;
@group(0) @binding(9) var<storage,read> prevLi:array<vec4f>;
@group(0) @binding(10) var<storage,read> prevPdf:array<f32>;
@group(0) @binding(11) var<storage,read> prevFacts:array<PathFact>;
@group(0) @binding(12) var<storage,read> prevMaterial:array<GiSecondaryMaterial>;
@group(0) @binding(13) var<storage,read> prevHash:array<u32>;
@group(0) @binding(14) var<storage,read_write> requests:array<u32>;
@group(0) @binding(15) var<storage,read_write> work:array<atomic<u32>,4>;
@group(0) @binding(16) var<storage,read> actualReceiverHeader:array<u32>;
fn find_anchor(r:Receiver)->u32{
 if p.domain.y==0u||p.flags.x==0u||arrayLength(&prevHash)==0u{return 0xffffffffu;}
 let scale=cell_scale(r);let cell=cell_at(r,scale);let mask=arrayLength(&prevHash)-1u;
 var best=0xffffffffu;var nearest=3.402823466e38;
 for(var z=-1;z<=1;z++){for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
  let key=cell_hash(r.identityPixel.xy,scale,cell+vec3i(x,y,z));var slot=key&mask;
  for(var i=0u;i<arrayLength(&prevHash);i++){
   let v=prevHash[slot];if v==0u{break;}
   let j=v-1u;
   if j<arrayLength(&prevReceivers){let old=prevReceivers[j];let movingAnchor=p.flags.w!=0u&&all(old.pointPdf.xyz>=p.dirtyMin.xyz)&&all(old.pointPdf.xyz<=p.dirtyMax.xyz);if !movingAnchor&&actual_anchor_match(r,old){let ds=distance(r.pointPdf.xyz,old.pointPdf.xyz);if ds<nearest{best=j;nearest=ds;}}}
   slot=(slot+1u)&mask;
  }
 }}}
 return best;
}
fn copy_old(dst:u32,src:u32){
 rays[dst]=prevRays[src];pdf[dst]=prevPdf[src];li[dst]=prevLi[src];facts[dst]=prevFacts[src];material[dst]=prevMaterial[src];
 ${extended?'material[p.domain.x+dst]=prevMaterial[p.domain.x+src];':''}
}
fn valid_direction(d:f32)->bool{return d>0.0&&d<=3.402823466e38;}
fn append_actual(dst:u32,relight:bool){
 if !valid_direction(pdf[dst]){return;}
 let k=select(0u,1u,relight);let i=atomicAdd(&work[k],1u);
 // The two queues share no slots. The sum cannot exceed the actual number
 // of directions; this check is only an impossible-address protection.
 if i<p.domain.x {requests[k*p.domain.x+i]=dst;}
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let rep=id.x;let base=rep*4u;if base+3u>=p.domain.x||rep>=arrayLength(&receivers)||rep>=p.counts.x+actualReceiverHeader[0]{return;}
 let r=receivers[rep];if r.shadingValid.w!=1.0{return;}
 let oldRep=find_anchor(r);let matched=oldRep!=0xffffffffu;let prior=oldRep*4u;
 var geometryCurrent=matched;var lightCurrent=matched&&p.flags.y!=0u;var oldComplete=matched;
 if matched{
  for(var i=0u;i<4u;i++){
   let j=prior+i;let q=prevPdf[j];let f=prevFacts[j];let rr=prevRays[j];
   if q>0.0 {
    if f.qualification.z!=1u {geometryCurrent=false;}
    else if ray_overlaps_dirty(rr.originNear,vec4f(rr.directionFar.xyz,f.surface.x),p){geometryCurrent=false;}
    if f.qualification.y!=0u&&ray_overlaps_dirty(f.shadowNear,f.shadowFar,p){lightCurrent=false;}
    if prevLi[j].w!=1.0{oldComplete=false;}
   }else if !(q<0.0){oldComplete=false;}
  }
 }
 // Keep the four stratified members of the same actual mixture together:
 // never mix old cosine/GGX strata with different view-generated proposals.
 // Work is driven by physical change and wall-clock refresh, not each frame.
 var refresh=true;var relight=false;
 if matched&&geometryCurrent&&p.flags.z!=0u{
  let oldDue=prevFacts[prior].qualification.x;
  let due=(p.domain.z-oldDue)<0x80000000u;
  refresh=due;
  relight=!due&&!lightCurrent;
 }
 let nextTime=p.domain.z+p.domain.w+select(hash32(r.identityPixel.x^r.identityPixel.y^rep)%max(p.domain.w,1u),0u,matched);
 // Encode only a physically current anchor for the temporal integral. If a
 // material/light/occluder changed, its previous integral cannot propagate.
 let previousIntegral=select(0u,oldRep+1u,matched&&geometryCurrent&&lightCurrent&&p.flags.z!=0u&&oldComplete);
 var anchor=r.pointPdf.xyz;if matched{anchor=prevReceivers[oldRep].pointPdf.xyz;}
 let anchorDelta=anchor-r.pointPdf.xyz;
 receivers[rep].pointPdf=vec4f(anchor,bitcast<f32>(previousIntegral));
 var reused=0u;var positive=0u;
 for(var i=0u;i<4u;i++){
  let dst=base+i;
  if !refresh {
   copy_old(dst,prior+i);facts[dst].qualification.w=select(0u,2u,relight);
   if relight{li[dst]=vec4f(0.0);append_actual(dst,true);}
   else if valid_direction(pdf[dst]){reused++;}
  }else{
   var ray=rays[dst];ray.originNear=vec4f(ray.originNear.xyz+anchorDelta,ray.originNear.w);rays[dst]=ray;
   li[dst]=vec4f(0.0);var zero:PathFact;zero.qualification=vec4u(nextTime,0u,0u,1u);facts[dst]=zero;
   append_actual(dst,false);
  }
  if valid_direction(pdf[dst]){positive++;}
 }
 if reused>0u{atomicAdd(&work[2],reused);}
 if positive>0u{atomicAdd(&work[3],positive);}
}
`;}

export const INCIDENT_PRODUCT_HASH_WGSL=`${TYPE_WGSL}
@group(0) @binding(0) var<storage,read> receivers:array<Receiver>;
@group(0) @binding(1) var<storage,read_write> table:array<atomic<u32>>;
@group(0) @binding(2) var<uniform> p:ProductParams;
@group(0) @binding(3) var<storage,read> header:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&receivers)||i>=p.counts.x+header[0]||receivers[i].shadingValid.w!=1.0{return;}
 let r=receivers[i];let scale=cell_scale(r);let key=cell_hash(r.identityPixel.xy,scale,cell_at(r,scale));
 let mask=arrayLength(&table)-1u;var slot=key&mask;
 for(var n=0u;n<arrayLength(&table);n++){
  let x=atomicCompareExchangeWeak(&table[slot],0u,i+1u);if x.exchanged{return;}
  if x.old_value!=0u{slot=(slot+1u)&mask;}
 }
}
`;

// Actual queues are bounded by one destination per sampled direction. Both
// dispatch records use the same 32/64-wide and exact count ABI as the retained
// high-frequency physical trace; no workgroup is issued for an empty span.
export const INCIDENT_PRODUCT_DISPATCH_WGSL=`
@group(0) @binding(0) var<uniform> p:vec4u; // capacity, span, spans, unused
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read_write> geometry:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> relight:array<vec4u>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id)id:vec3u){
 let i=id.x;if i>=p.z{return;}
 let base=i*p.y;let ng=min(p.y,work[0]-min(work[0],base));let nl=min(p.y,work[1]-min(work[1],base));
 geometry[i*3u]=vec4u((ng+31u)/32u,1u,1u,ng);geometry[i*3u+1u]=vec4u((ng+63u)/64u,1u,1u,ng);geometry[i*3u+2u]=vec4u(select(0u,1u,ng>0u),1u,1u,ng);
 relight[i*3u]=vec4u((nl+31u)/32u,1u,1u,nl);relight[i*3u+1u]=vec4u((nl+63u)/64u,1u,1u,nl);relight[i*3u+2u]=vec4u(select(0u,1u,nl>0u),1u,1u,nl);
}
`;

export function incidentProductGatherWgsl(extended:boolean):string{return `
${GI_SCENE_RAY_WGSL}${GI_SCENE_MATERIAL_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${TYPE_WGSL}
@group(0) @binding(0) var<uniform> p:WorkParams;
@group(0) @binding(1) var<storage,read> requests:array<u32>;
@group(0) @binding(2) var<storage,read> work:array<u32>;
@group(0) @binding(3) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(4) var<storage,read> facts:array<PathFact>;
@group(0) @binding(5) var<storage,read> material:array<GiSecondaryMaterial>;
@group(0) @binding(6) var<storage,read_write> localRays:array<GiSceneRay>;
@group(0) @binding(7) var<storage,read_write> localHits:array<GiSceneHit>;
@group(0) @binding(8) var<storage,read_write> localMaterial:array<GiSecondaryMaterial>;
@group(0) @binding(9) var<storage,read_write> localCompatibility:array<GiSceneMaterial>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;let i=p.range.x+lane;let mode=p.range.w;if lane>=p.range.y{return;}
 if i>=work[mode]{var empty:GiSceneRay;localRays[lane]=empty;return;}
 let dst=requests[mode*p.range.z+i];localRays[lane]=rays[dst];
 if mode==1u{
  let f=facts[dst];var h:GiSceneHit;h.identity=f.identity;h.geometry=f.geometry;h.surface=f.surface;h.uvUnknown=f.uvUnknown;h.work=f.work;h.attributes.geometric=f.geometric;localHits[lane]=h;
  localMaterial[lane]=material[dst];${extended?'localMaterial[p.range.y+lane]=material[p.range.z+dst];':''}
 }else{
  var zero:GiSecondaryMaterial;var compat:GiSceneMaterial;localMaterial[lane]=zero;localCompatibility[lane]=compat;
  ${extended?'localMaterial[p.range.y+lane]=zero;':''}
 }
}
`;}
export function incidentProductScatterWgsl(extended:boolean):string{return `
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${TYPE_WGSL}
struct EndpointState{base:vec4f,direct:vec4f}
@group(0) @binding(0) var<uniform> p:WorkParams;
@group(0) @binding(1) var<storage,read> requests:array<u32>;
@group(0) @binding(2) var<storage,read> work:array<u32>;
@group(0) @binding(3) var<storage,read> localHits:array<GiSceneHit>;
@group(0) @binding(4) var<storage,read> localMaterial:array<GiSecondaryMaterial>;
@group(0) @binding(5) var<storage,read> localRadiance:array<vec4f>;
@group(0) @binding(6) var<storage,read> shadowRays:array<GiSceneRay>;
@group(0) @binding(7) var<storage,read> states:array<EndpointState>;
@group(0) @binding(8) var<storage,read_write> li:array<vec4f>;
@group(0) @binding(9) var<storage,read_write> facts:array<PathFact>;
@group(0) @binding(10) var<storage,read_write> material:array<GiSecondaryMaterial>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;let i=p.range.x+lane;let mode=p.range.w;if lane>=p.range.y||i>=work[mode]{return;}
 let dst=requests[mode*p.range.z+i];let hit=localHits[lane];let shadow=shadowRays[lane];let old=facts[dst];
 let valid=hit.identity.x<=1u;
 facts[dst]=PathFact(hit.identity,hit.geometry,hit.surface,hit.uvUnknown,hit.work,hit.attributes.geometric,shadow.originNear,shadow.directionFar,vec4u(old.qualification.x,select(0u,1u,states[lane].base.w==2.0),select(0u,1u,valid),select(1u,2u,mode==1u)));
 material[dst]=localMaterial[lane];${extended?'material[p.range.z+dst]=localMaterial[p.range.y+lane];':''}
 li[dst]=localRadiance[lane];
}
`;}

// This accumulates a physically unchanged angular integral, not the display
// RGB or a stale result when any actual path/light has changed.
export const INCIDENT_PRODUCT_ACCUMULATE_WGSL=`${TYPE_WGSL}
@group(0) @binding(0) var<uniform> p:ProductParams;
@group(0) @binding(1) var<storage,read> receivers:array<Receiver>;
@group(0) @binding(2) var<storage,read> facts:array<PathFact>;
@group(0) @binding(3) var<storage,read_write> current:array<vec4f>;
@group(0) @binding(4) var<storage,read_write> currentCount:array<u32>;
@group(0) @binding(5) var<storage,read> previous:array<vec4f>;
@group(0) @binding(6) var<storage,read> previousCount:array<u32>;
@group(0) @binding(7) var<storage,read> header:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&current)||i>=p.counts.x+header[0]{return;}
 let c=current[i];currentCount[i]=0u;
 if c.w!=4.0||!finite3(c.xyz){return;}
 let key=bitcast<u32>(receivers[i].pointPdf.w);let old=key-1u;
 if key==0u||old>=arrayLength(&previous)||previous[old].w!=4.0||previousCount[old]==0u{currentCount[i]=1u;return;}
 let n=previousCount[old];let prev=previous[old];
 if facts[i*4u].qualification.w==0u {current[i]=prev;currentCount[i]=n;return;}
 // Actual independent completed refresh: average at the same physical anchor.
 let next=n+1u;current[i]=vec4f(prev.xyz+(c.xyz-prev.xyz)/f32(next),4.0);currentCount[i]=next;
}
`;
