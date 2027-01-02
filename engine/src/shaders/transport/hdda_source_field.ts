import {GI_SCENE_RAY_WGSL} from "../gi/gi_scene_query.js";
import {NATIVE_ENVIRONMENT_SAMPLE_WGSL} from "../native/native_environment_sample.js";
import {HDDA_SPARSE_GEOMETRY_WGSL,hddaSparseGeometryBindingsWgsl} from "./hdda_sparse_geometry.js";

export const HDDA_SOURCE_FACE_BYTES=16;
export const HDDA_SOURCE_RAY_CAPACITY=8192;
export const HDDA_SOURCE_DEMAND_CAPACITY=262144;
export const HDDA_SOURCE_DEMAND_HEADER_WORDS=4;
// Positive HDR RGB: mantissas in f16, a common full-f32 binary exponent,
// actual source candidate and physical publication epoch. No camera RGB.
// w=2 always denotes an approximate directional physical observation.
const SOURCE=/* wgsl */`
fn hdda_pack_source(v:vec3f,candidate:u32,epoch:u32,age:u32)->vec4u{
 if !all(v>=vec3f(0.0))||!all(v<=vec3f(3.402823466e38)){return vec4u(0u);}
 let maximum=max(v.x,max(v.y,v.z));let exponent=frexp(maximum).exp;
 let components=frexp(v);let scaled=ldexp(components.fract,min(components.exp-vec3i(exponent),vec3i(0)));
 let packedState=(min(age,15u)<<12u)|(u32(exponent+160)<<2u)|2u;
 return vec4u(pack2x16float(scaled.xy),(pack2x16float(vec2f(scaled.z,0.0))&65535u)|(packedState<<16u),candidate,epoch);
}
fn hdda_unpack_source(record:vec4u,candidate:u32,epoch:u32)->vec4f{
 if ((record.y>>16u)&3u)!=2u||record.z!=candidate||candidate==0xffffffffu{return vec4f(0.0);}
 let exponent=i32((record.y>>18u)&1023u)-160;
 let m=vec3f(unpack2x16float(record.x),unpack2x16float(record.y&65535u).x);
 let rgb=min(ldexp(m,vec3i(exponent)),vec3f(3.402823466e38));
 if !all(rgb>=vec3f(0.0))||!all(rgb<=vec3f(3.402823466e38)){return vec4f(0.0);}
 return vec4f(rgb,select(3.0,2.0,record.w==epoch));
}
`;

/** Actual removed coarse hash slots, emitted once by the geometry owner.
 * No dense high-water scan. A list overflow is explicit and invalidates all
 * radiance/marks rather than letting stale identities survive unseen. */
export const HDDA_SOURCE_DIRTY_DISPATCH_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read> dirtySlots:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32,4>;
@group(0) @binding(2) var<uniform> p:vec4u; // physical coarse hash capacity
@compute @workgroup_size(1)
fn main(){
 let overflow=dirtySlots[1]!=0u||dirtySlots[0]>arrayLength(&dirtySlots)-4u||dirtySlots[0]>p.x;
 let n=select(dirtySlots[0],p.x,overflow);let groups=(n+63u)/64u;
 args[0]=min(groups,65535u);args[1]=max(1u,(groups+65534u)/65535u);args[2]=1u;args[3]=n;
}
`;
export const HDDA_SOURCE_INVALIDATE_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read> dirtySlots:array<u32>;
@group(0) @binding(1) var<storage,read_write> sources:array<vec4u>;
@group(0) @binding(2) var<storage,read_write> marks:array<atomic<u32>>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x+id.y*4194240u;let capacity=min(arrayLength(&sources)/6u,arrayLength(&marks)/6u);
 let overflow=dirtySlots[1]!=0u||dirtySlots[0]>arrayLength(&dirtySlots)-4u||dirtySlots[0]>capacity;
 let n=select(dirtySlots[0],capacity,overflow);if i>=n{return;}
 var slot=i;if !overflow{slot=dirtySlots[4u+i];}
 if slot>=capacity{return;}
 for(var face=0u;face<6u;face++){
  let address=slot*6u+face;sources[address]=vec4u(0u);atomicStore(&marks[address],0u);
 }
}
`;

// Queue header: [0] true unique admitted/overflow attempts, [1] overflow,
// [2] nonzero demand stamp, [3] previous-frame overflow. Entries are original
// stable face addresses, never new source objects. Existing unprocessed entries
// carry in FIFO order before any actual current consumer requests append.
export const HDDA_SOURCE_CARRY_ARGS_WGSL=/* wgsl */`
@group(0) @binding(0) var<uniform> p:vec4u; // update budget, current stamp, actual dirty-identity change
@group(0) @binding(1) var<storage,read> previous:array<u32>;
@group(0) @binding(2) var<storage,read_write> current:array<u32>;
@group(0) @binding(3) var<storage,read_write> args:array<u32,4>;
@compute @workgroup_size(1)
fn main(){
 let total=min(previous[0],arrayLength(&previous)-4u);let consumed=min(total,p.x);
 let carry=min(total-consumed,arrayLength(&current)-4u);
 current[0]=select(carry,0u,p.z!=0u);current[1]=0u;current[2]=p.y;current[3]=previous[1];
 args[0]=(carry+63u)/64u;args[1]=1u;args[2]=1u;args[3]=carry;
}
`;
export const HDDA_SOURCE_CARRY_WGSL=/* wgsl */`
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read> previous:array<u32>;
@group(0) @binding(2) var<storage,read_write> current:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> marks:array<atomic<u32>>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let total=min(previous[0],arrayLength(&previous)-4u);let consumed=min(total,p.x);
 if i>=min(total-consumed,arrayLength(&current)-4u){return;}
 let address=previous[4u+consumed+i];
 // Geometry has already cleared marks of every removed/reused hash slot.
 // Never carry an old identity's request to an unrelated current surface.
 if address>=arrayLength(&marks)||previous[2]==0u||atomicLoad(&marks[address])!=previous[2]{return;}
 var at=i;if p.z!=0u{at=atomicAdd(&current[0],1u);}
 atomicStore(&current[4u+at],address);atomicStore(&marks[address],p.y);
}
`;

// Existing source update work: actual previous-frame requested faces only.
// Skip invalid retired/remapped candidates but never silently drop source work.
export const HDDA_SOURCE_UPDATE_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // budget,capacity,reserved
@group(0) @binding(1) var<storage,read> queue:array<u32>;
@group(0) @binding(2) var<storage,read> faceMask:array<u32>;
@group(0) @binding(3) var<storage,read> candidates:array<u32>;
@group(0) @binding(4) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read_write> marks:array<atomic<u32>>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let total=min(queue[0],arrayLength(&queue)-4u);let n=min(total,min(p.x,min(p.y,arrayLength(&rays))));
 if id.x==0u{atomicStore(&work[1],total-n);atomicStore(&work[2],queue[0]);atomicStore(&work[3],n);atomicStore(&work[4],queue[1]);}
 if id.x>=n{return;}
 let address=queue[4u+id.x];
 if address>=arrayLength(&marks)||queue[2]==0u||atomicLoad(&marks[address])!=queue[2]{return;}
 let slot=address/6u;let face=address%6u;
 if slot>=arrayLength(&faceMask)||address>=arrayLength(&candidates)||(faceMask[slot]&(1u<<face))==0u{return;}
 let candidate=candidates[address];if candidate==0xffffffffu{return;}
 let lane=atomicAdd(&work[0],1u);atomicStore(&work[8u+lane],address);
 rays[lane]=GiSceneRay(vec4f(0.0,0.0,0.0,1.0),vec4f(0.0,0.0,0.0,-1.0),vec4u(0u,0u,0u,candidate));
}
`;

export const HDDA_SOURCE_PUBLISH_WGSL=/* wgsl */`
${SOURCE}
@group(0) @binding(0) var<uniform> p:vec4u; // work capacity,current epoch,reserved
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read> candidates:array<u32>;
@group(0) @binding(3) var<storage,read_write> sources:array<vec4u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=min(work[0],p.x){return;}
 let address=work[8u+i];if address>=arrayLength(&candidates)||address>=arrayLength(&sources){return;}
 let at=8u+3u*p.x+i*4u;
 let v=bitcast<vec4f>(vec4u(work[at],work[at+1u],work[at+2u],work[at+3u]));
 var result=vec4u(0u);
 if (v.w==1.0||v.w==2.0||v.w==3.0)&&candidates[address]!=0xffffffffu{
  let prior=sources[address];let old=hdda_unpack_source(prior,candidates[address],p.y);
  let age=select(1u,min((prior.y>>28u)+1u,15u),old.w==2.0);
  let rgb=select(v.rgb,mix(old.rgb,v.rgb,1.0/f32(age)),old.w==2.0);
  result=hdda_pack_source(rgb,candidates[address],p.y,age);
 }
 // An unresolved real refresh cannot retain an old answer as current.
 sources[address]=result;
}
`;

/** Source lookup shared by the ordinary world direction and current primary
 * near angular replacement. The caller supplies the actual outgoing direction
 * and current illumination epoch; w=3 is provisional/incomplete, not complete. */
export function hddaSourceReadBindingsWgsl(group:number,start:number,demand=false):string{return /* wgsl */`
${SOURCE}
@group(${group}) @binding(${start}) var<storage,read> hdda_source_candidates:array<u32>;
@group(${group}) @binding(${start+1}) var<storage,read> hdda_source_records:array<vec4u>;
@group(${group}) @binding(${start+2}) var<storage,read> hdda_source_face_mask:array<u32>;
${demand?`
@group(${group}) @binding(${start+3}) var<storage,read_write> hdda_source_demand_marks:array<atomic<u32>>;
@group(${group}) @binding(${start+4}) var<storage,read_write> hdda_source_demand_queue:array<atomic<u32>>;
fn hdda_source_request(address:u32,currentState:f32){
 if address>=arrayLength(&hdda_source_demand_marks)||arrayLength(&hdda_source_demand_queue)<4u{return;}
 let stamp=atomicLoad(&hdda_source_demand_queue[2]);if stamp==0u{return;}
 // All missing/stale used faces have immediate demand; known regularly-used
 // faces have a deterministic positive staggered refresh every eight frames.
 if currentState==2.0&&(hdda_hash(address)&7u)!=(stamp&7u){return;}
 if atomicExchange(&hdda_source_demand_marks[address],stamp)==stamp{return;}
 let lane=atomicAdd(&hdda_source_demand_queue[0],1u);
 if lane>=arrayLength(&hdda_source_demand_queue)-4u{atomicAdd(&hdda_source_demand_queue[1],1u);return;}
 atomicStore(&hdda_source_demand_queue[4u+lane],address);
}`:""}
// Actual low-frequency raster origin support. An empty first microcell
// needs no displacement. A conservative occupied first microcell may exit
// only into an entirely proved-clear immediately adjacent ray microcell.
// No whole-coarse-cell skip, no unknown/overflow treated as air.
fn hdda_free_origin(domain:HddaDomain,actualPoint:vec3f,ng:vec3f,d:vec3f)->vec4f{
 if !hdda_finite(actualPoint)||!hdda_finite(ng)||!hdda_finite(d)||!(dot(ng,d)>0.0)||!(domain.originCell.w>0.0){return vec4f(0.0);}
 let width=domain.originCell.w*0.25;
 let origin=domain.originCell.xyz;
 let firstCell=hdda_directed_cell(actualPoint,origin,width,actualPoint,d,0.0);
 let firstExit=hdda_exit(firstCell,1,origin,width,actualPoint,d);
 if !(firstExit>0.0&&firstExit<1e20){return vec4f(0.0);}
 let first=hdda_trace(domain,actualPoint,d,0.0,firstExit);
 if first.cell.x==HDDA_CLEAR{return vec4f(actualPoint,1.0);}
 if first.cell.x!=HDDA_OCCUPIED||first.positionT.w!=0.0{return vec4f(0.0);}
 let boundary=actualPoint+d*firstExit;
 let nextCell=hdda_directed_cell(boundary,origin,width,actualPoint,d,firstExit);
 if all(nextCell==firstCell){return vec4f(0.0);}
 let nextExit=hdda_exit(nextCell,1,origin,width,actualPoint,d);
 if !(nextExit>firstExit&&nextExit<1e20){return vec4f(0.0);}
 let next=hdda_trace(domain,actualPoint,d,firstExit,nextExit);
 if next.cell.x!=HDDA_CLEAR{return vec4f(0.0);}
 return vec4f(actualPoint+d*(firstExit+(nextExit-firstExit)*0.5),1.0);
}
fn hdda_source_value(hit:HddaTraceResult,outgoing:vec3f,epoch:u32)->vec4f{
 if hit.cell.x!=HDDA_OCCUPIED{return vec4f(0.0);}
 let slot=hit.cell.y;
 if slot>=arrayLength(&hdda_source_face_mask){return vec4f(0.0);}
 let mask=hdda_source_face_mask[slot];var sum=vec3f(0.0);var available=0.0;var total=0.0;var stale=false;
 for(var face=0u;face<6u;face++){
  if (mask&(1u<<face))==0u{continue;}
  let weight=max(dot(outgoing,hdda_face_normal(face)),0.0);if weight<=0.0{continue;}
  total+=weight;let address=slot*6u+face;
  if address>=arrayLength(&hdda_source_records)||address>=arrayLength(&hdda_source_candidates){continue;}
  let candidate=hdda_source_candidates[address];
  if candidate==0xffffffffu{continue;}
  let value=hdda_unpack_source(hdda_source_records[address],candidate,epoch);
  ${demand?"hdda_source_request(address,value.w);":""}
  if value.w==0.0{continue;}if value.w==3.0{stale=true;}sum+=value.rgb*weight;available+=weight;
 }
 // Do not present missing source energy as known black, or renormalize it
 // upward. Partial support remains explicitly unknown until its real sweep.
 if !(total>0.0&&available>0.0){return vec4f(0.0);}
 return vec4f(sum/total,select(2.0,3.0,stale||available<total));
}
`; }

/** Geometry-unknown only is eligible for exact tail; represented opaque
 * cells with an unpaid source are explicit unknown, not paid a second time. */
export const HDDA_SOURCE_TRACE_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${HDDA_SPARSE_GEOMETRY_WGSL}${hddaSparseGeometryBindingsWgsl(0,4,14)}${NATIVE_ENVIRONMENT_SAMPLE_WGSL}${hddaSourceReadBindingsWgsl(0,7,true)}
@group(0) @binding(0) var<uniform> p:vec4u; // work capacity,actual source epoch,unused
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read_write> work:array<u32>;
@group(0) @binding(3) var<uniform> domain:HddaDomain;
@group(0) @binding(12) var sky:texture_2d<f32>;
@group(0) @binding(13) var skySampler:sampler;
fn hdda_domain_interval(o:vec3f,d:vec3f,far:f32)->vec2f{
 let lo=domain.originCell.xyz;let hi=lo+vec3f(domain.regionDimensions.xyz)*(domain.originCell.w*8.0);
 var enter=0.0;var leave=far;
 for(var a=0u;a<3u;a++){
  if d[a]==0.0{if o[a]<lo[a]||o[a]>hi[a]{return vec2f(1.0,0.0);}}
  else{let q=(lo[a]-o[a])/d[a];let r=(hi[a]-o[a])/d[a];enter=max(enter,min(q,r));leave=min(leave,max(q,r));}
 }
 return vec2f(enter,leave);
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;let cap=p.x;if lane>=min(work[0],cap)||lane>=arrayLength(&rays){return;}
 let at=8u+3u*cap+lane*4u;let debt=8u+2u*cap+lane;
 work[debt]=0u;var value=vec4f(0.0);
 let r=rays[lane];let o=r.originNear.xyz;let d=r.directionFar.xyz;
 let far=min(r.directionFar.w,1.0e25);let near=r.originNear.w;
 var escape=false;var coarseNear=false;
 if !hdda_finite(o)||!hdda_finite(d)||!(dot(d,d)>0.0)||!(near>=0.0&&far>=near)||!(domain.originCell.w>0.0)||any(domain.regionDimensions.xyz==vec3u(0u)){work[debt]=1u;}
 else{
  var traceO=o;var traceNear=near;var traceFar=far;
  if p.z!=0u{
   let e=unpack2x16snorm(r.rules.x);var ng=vec3f(e,1.0-abs(e.x)-abs(e.y));
   if ng.z<0.0{ng=vec3f((vec2f(1.0)-abs(ng.yx))*select(vec2f(-1.0),vec2f(1.0),ng.xy>=vec2f(0.0)),ng.z);}ng=normalize(ng);
   let anchor=hdda_free_origin(domain,o+d*near,ng,d);
   if anchor.w==0.0{work[debt]=1u;}
   else{let advance=dot(anchor.xyz-o,d)/dot(d,d);coarseNear=advance>near;traceO=anchor.xyz;traceNear=0.0;traceFar=far-advance;}
  }
  let interval=hdda_domain_interval(traceO,d,traceFar);let start=max(traceNear,interval.x);let end=min(traceFar,interval.y);
  if work[debt]==1u{}
  else if start>end{escape=domain.control.x==0u;}
  else{
   let hit=hdda_trace(domain,traceO,d,start,end);
   if hit.cell.x==HDDA_OCCUPIED{
    value=hdda_source_value(hit,-d,p.y);if value.w==0.0{work[debt]=2u;}else if value.w==3.0{value.w=2.0;work[debt]=3u;}
   }else if hit.cell.x==HDDA_CLEAR||(hit.cell.x==HDDA_OUTSIDE&&hit.positionT.w>=end){escape=domain.control.x==0u&&end<traceFar;}
   else{work[debt]=1u;}
  }
  if escape&&(r.rules.y&15u)==11u{
   let rgb=sample_native_environment_atlas_mip(sky,skySampler,d,0u);
   if all(rgb>=vec3f(0.0))&&all(rgb<=vec3f(3.402823466e38)){value=vec4f(rgb,select(1.0,2.0,coarseNear));}
  }else if value.w==0.0&&work[debt]==0u{work[debt]=1u;}
 }
 let raw=bitcast<vec4u>(value);work[at]=raw.x;work[at+1u]=raw.y;work[at+2u]=raw.z;work[at+3u]=raw.w;
}
`;

export const HDDA_SOURCE_TAIL_COMPACT_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // input capacity,tail capacity
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> tail:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> tailRays:array<GiSceneRay>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=min(work[0],p.x)||work[8u+2u*p.x+lane]!=1u{return;}
 let at=atomicAdd(&tail[0],1u);if at>=p.y{atomicAdd(&tail[1],1u);return;}
 atomicStore(&tail[8u+at],lane);tailRays[at]=rays[lane];
}
`;
export const HDDA_SOURCE_TAIL_MERGE_WGSL=/* wgsl */`
@group(0) @binding(0) var<uniform> p:vec4u; // input capacity,tail capacity
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read> tail:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=min(tail[0],p.y){return;}
 let lane=tail[8u+i];if lane>=p.x{return;}
 let a=8u+3u*p.y+i*4u;let b=8u+3u*p.x+lane*4u;
 for(var k=0u;k<4u;k++){work[b+k]=tail[a+k];}
}
`;
