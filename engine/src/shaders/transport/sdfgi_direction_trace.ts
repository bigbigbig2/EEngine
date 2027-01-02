import {GI_SCENE_RAY_WGSL} from "../gi/gi_scene_query.js";
import {NATIVE_ENVIRONMENT_SAMPLE_WGSL} from "../native/native_environment_sample.js";
import {SDFGI_DISTANCE_WGSL,sdfgiDistanceBindingsWgsl} from "./sdfgi_distance.js";
import {sdfgiVoxelSourceLookupWgsl} from "./sdfgi_voxel_sources.js";

/** Godot-style cheap ordinary transport: trace the actual local distance
 * representation and consume the directional source directly. Only true
 * geometry uncertainty (not unpaid source lighting) enters the precise tail. */
export const SDFGI_DIRECTION_TRACE_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${SDFGI_DISTANCE_WGSL}${sdfgiDistanceBindingsWgsl(0,4)}${sdfgiVoxelSourceLookupWgsl(0,6)}${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // capacity, true surface origin, reserved
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read_write> work:array<u32>;
@group(0) @binding(3) var<uniform> cascadeLayout:array<SdfgiCascade,4>;
@group(0) @binding(9) var<storage,read> spatial:array<u32>;
@group(0) @binding(10) var sky:texture_2d<f32>;
@group(0) @binding(11) var skySampler:sampler;
fn sdfgi_unorder(v:u32)->f32{return bitcast<f32>(v^select(0xffffffffu,0x80000000u,(v&0x80000000u)!=0u));}
fn sdfgi_world_escape(o:vec3f,d:vec3f,t:f32)->bool{
 if arrayLength(&spatial)<32u||spatial[20]!=0u||spatial[21]==0u{return false;}
 let lo=vec3f(sdfgi_unorder(spatial[14]),sdfgi_unorder(spatial[15]),sdfgi_unorder(spatial[16]));
 let hi=vec3f(sdfgi_unorder(spatial[17]),sdfgi_unorder(spatial[18]),sdfgi_unorder(spatial[19]));
 if any(hi<lo)||!all(abs(lo)<vec3f(1e25))||!all(abs(hi)<vec3f(1e25)){return false;}
 let hit=sdfgiBoxInterval(o,d,lo,hi);return hit.y<t||hit.x>hit.y;
}
fn sdfgi_same_oriented_cell(bits:u32,ng:vec3f)->bool{
 if bits==0u||(bits&SDFGI_UNKNOWN_BIT)!=0u{return false;}
 // A surface-origin low-bandwidth observation may leave its own voxel only
 // where all represented faces agree with the actual raster geometry side.
 // Opposing faces are a genuine unresolved near contact, not an offset hack.
 for(var face=0u;face<6u;face++){
  if (bits&(1u<<face))!=0u&&dot(ng,sdfgi_voxel_source_face_normal(face))<=0.0{return false;}
 }
 return true;
}
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;let cap=p.x;if lane>=min(work[0],cap)||lane>=arrayLength(&rays){return;}
 let at=8u+3u*cap+lane*4u;let residual=8u+2u*cap+lane;
 work[residual]=0u;var value=vec4f(0.0);
 let r=rays[lane];let d=r.directionFar.xyz;let o=r.originNear.xyz;
 var cascades=cascadeLayout;
 for(var k=0u;k<4u;k++){let off=k*2097184u;if spatial[off+8u]!=1u{cascades[k].originCell.w=0.0;}}
 let tmax=min(r.directionFar.w,1.0e25);var hit=sdfgiTrace(cascades,o,d,r.originNear.w,tmax);var coarseNear=false;
 if p.y!=0u&&hit.cell.x==SDFGI_TRACE_OCCUPIED&&hit.positionT.w<=r.originNear.w+1.0e-5{
  let e=unpack2x16snorm(r.rules.x);var ng=vec3f(e,1.0-abs(e.x)-abs(e.y));if ng.z<0.0{ng=vec3f((vec2f(1.0)-abs(ng.yx))*select(vec2f(-1.0),vec2f(1.0),ng.xy>=vec2f(0.0)),ng.z);}ng=normalize(ng);
  if sdfgi_same_oriented_cell(hit.cell.w,ng)&&dot(ng,d)>0.0{
   let c=cascades[hit.cell.y];let ci=sdfgiDirectedCell(sdfgiGridPoint(c,hit.positionT.xyz),c,o,d,hit.positionT.w);
   let end=sdfgiCellExit(o,d,c,ci);
   if end>hit.positionT.w&&end<tmax{hit=sdfgiTrace(cascades,o,d,end,tmax);coarseNear=true;}
   else{hit.cell.x=SDFGI_TRACE_UNKNOWN;}
  }else{hit.cell.x=SDFGI_TRACE_UNKNOWN;}
 }
 if hit.cell.x==SDFGI_TRACE_OCCUPIED{
  value=sdfgi_voxel_source_lookup(hit.cell.z,d);
  // A coarse source is a directional volume reconstruction, not proof of
  // complete original-surface/higher-order optical transport.
  if value.w>0.0{value.w=2.0;}
 }else if hit.cell.x==SDFGI_TRACE_OUTSIDE||hit.cell.x==SDFGI_TRACE_CLEAR{
  if (r.rules.y&15u)==11u&&sdfgi_world_escape(o,d,hit.positionT.w){
   let rgb=sample_native_environment_atlas_mip(sky,skySampler,d,0u);
   if all(rgb>=vec3f(0.0))&&all(rgb<=vec3f(3.402823466e38)){value=vec4f(rgb,select(1.0,2.0,coarseNear));}
  }else{work[residual]=1u;}
 }else{work[residual]=1u;}
 let raw=bitcast<vec4u>(value);work[at]=raw.x;work[at+1u]=raw.y;work[at+2u]=raw.z;work[at+3u]=raw.w;
}
`;

/** Actual unknown geometry is compacted into the existing exact query service.
 * Unavailable directional source radiance is not expanded to the old ordinary
 * per-hit Native chain. Overflow remains explicitly unknown in original work. */
export const SDFGI_RESIDUAL_COMPACT_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // input capacity, actual tail capacity
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> tail:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> tailRays:array<GiSceneRay>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let total=min(work[0],p.x);if id.x>=total{return;}let lane=(id.x+(p.z*p.y)%total)%total;if work[8u+2u*p.x+lane]!=1u{return;}
 let at=atomicAdd(&tail[0],1u);
 if at>=p.y{atomicAdd(&tail[1],1u);return;}
 atomicStore(&tail[8u+at],lane);tailRays[at]=rays[lane];
}
`;
export const SDFGI_RESIDUAL_MERGE_WGSL=/* wgsl */`
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read> tail:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=min(tail[0],p.y){return;}
 let lane=tail[8u+i];if lane>=p.x{return;}
 let a=8u+3u*p.y+i*4u;let b=8u+3u*p.x+lane*4u;
 for(var k=0u;k<4u;k++){work[b+k]=tail[a+k];}
}
`;
