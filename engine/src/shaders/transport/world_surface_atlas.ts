import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_WGSL } from "../gi/gi_scene_material.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";

export const WORLD_SURFACE_RECORD_BYTES=48;
export const WORLD_SURFACE_CARD_WORDS=12;
export const WORLD_SURFACE_HEADER_WORDS=12;
export const WORLD_SURFACE_FACT_BYTES=96;
export const WORLD_SURFACE_TRIANGLE_WORDS=9;
export const WORLD_SURFACE_TRANSFORM_WORDS=24;
export const WORLD_SURFACE_WORKGROUP=64;
export const WORLD_SURFACE_TASK_WORKGROUP=128;
export const WORLD_SURFACE_DISPATCH_BYTES=48;

/** Geometry capture is independent from receiver rays. Its position is an actual
 * retained triangle sample, not a voxel centre or an invented world surface. */
export const WORLD_SURFACE_RECORD_WGSL=`
struct WorldSurfaceRecord {
 positionSupport:vec4f, // xyz actual sample, w footprint radius in world metres
 geometric:vec4f, // xyz actual oriented source geometric normal, w real geometry validity
 identity:vec4u, // compact scene ordinal, actual original primitive, Native material, actual instance flags
}
struct WorldSurfaceLookup {index:u32,status:u32}
fn ws_finite(v:vec3f)->bool{return all(abs(v)<=vec3f(3.402823466e38));}
// Only overlapping measured support of the identical physical primitive and
// side can share the low-frequency angular representative. Native closure,
// direct lighting and exact geometry remain owned by each original record.
fn ws_incident_compatible(a:WorldSurfaceRecord,b:WorldSurfaceRecord)->bool{
 if a.geometric.w!=1.0||b.geometric.w!=1.0||any(a.identity.xyz!=b.identity.xyz)||
    !ws_finite(a.positionSupport.xyz)||!ws_finite(b.positionSupport.xyz)||
    !ws_finite(a.geometric.xyz)||!ws_finite(b.geometric.xyz)||dot(a.geometric.xyz,b.geometric.xyz)<0.99999{return false;}
 let r=min(a.positionSupport.w,b.positionSupport.w);if !(r>0.0&&r<3.402823466e38){return false;}
 let d=a.positionSupport.xyz-b.positionSupport.xyz;return dot(d,d)<=r*r;
}
fn ws_card_offset(card:u32)->u32{return ${WORLD_SURFACE_HEADER_WORDS}u+card*${WORLD_SURFACE_CARD_WORDS}u;}
fn ws_axis(card:u32)->u32{return (card%6u)>>1u;}
fn ws_u(axis:u32)->u32{return (axis+1u)%3u;}
fn ws_v(axis:u32)->u32{return (axis+2u)%3u;}
fn ws_sign(card:u32)->f32{return select(1.0,-1.0,(card&1u)!=0u);}
fn ws_cross2(a:vec2f,b:vec2f)->f32{return a.x*b.y-a.y*b.x;}
`;

/** Read-only scene atlas. A result is a supported local representation, never
 * a certificate of empty space or visibility. Two competing depth layers
 * cannot be collapsed to whichever projected card happened to be queried first. */
export function worldSurfaceLookupWgsl(group:number,firstBinding:number):string{return `
${WORLD_SURFACE_RECORD_WGSL}
@group(${group}) @binding(${firstBinding}) var<storage,read> world_surfaces:array<WorldSurfaceRecord>;
@group(${group}) @binding(${firstBinding+1}) var<storage,read> world_surface_index:array<u32>;
fn ws_incident_capacity()->u32{if arrayLength(&world_surface_index)<12u{return 0u;}return world_surface_index[0];}
fn ws_incident_anchor(index:u32)->u32{
 let cap=ws_incident_capacity();if cap==0u||index>=cap||index>=arrayLength(&world_surfaces){return index;}
 let count=min(min(world_surface_index[2],cap),arrayLength(&world_surfaces));if index>=count{return index;}
 let base=world_surface_index[6]+cap*${WORLD_SURFACE_TRIANGLE_WORDS}u;
 if base>=arrayLength(&world_surface_index)||cap>arrayLength(&world_surface_index)-base{return index;}
 let encoded=world_surface_index[base+index];if encoded==0u||encoded>count{return index;}
 let anchor=encoded-1u;if anchor==index{return index;}
 // The target has to be a physically current self-anchor, never a second
 // indirection. Recheck actual current geometry after rigid motion.
 if world_surface_index[base+anchor]!=encoded||!ws_incident_compatible(world_surfaces[index],world_surfaces[anchor]){return index;}
 return anchor;
}
fn ws_read3(at:u32)->vec3f{return bitcast<vec3f>(vec3u(world_surface_index[at],world_surface_index[at+1u],world_surface_index[at+2u]));}
fn ws_linear(at:u32)->mat3x3f{return mat3x3f(ws_read3(at),ws_read3(at+4u),ws_read3(at+8u));}
struct WsCoordinates {inverse:mat3x3f,local:vec3f,ray:vec3f}
fn ws_coordinates(ordinal:u32,p:vec3f,d:vec3f)->WsCoordinates{
 let at=world_surface_index[7]+ordinal*${WORLD_SURFACE_TRANSFORM_WORDS}u+12u;
 let inv=ws_linear(at);
 let translation=bitcast<vec3f>(vec3u(world_surface_index[at+3u],world_surface_index[at+7u],world_surface_index[at+11u]));
 return WsCoordinates(inv,inv*p+translation,inv*d);
}
fn ws_inside_triangle(p:vec3f,a:vec3f,b:vec3f,c:vec3f,blocker:bool)->bool{
 let ab=b-a;let ac=c-a;let x=p-a;let aa=dot(ab,ab);let bb=dot(ab,ac);let cc=dot(ac,ac);
 let d=aa*cc-bb*bb;if !(d>0.0){return false;}
 let u=(cc*dot(ab,x)-bb*dot(ac,x))/d;let v=(aa*dot(ac,x)-bb*dot(ab,x))/d;
 // A geometric blocker needs positive interior support, never permissive numerical edge extension.
 let edge=select(-1e-5,1e-6,blocker);return u>=edge&&v>=edge&&u+v<=1.0-edge;
}
fn ws_usable(ordinal:u32,pos:vec3f,direction:vec3f)->bool{
 if arrayLength(&world_surface_index)<8u||ordinal>=world_surface_index[4]||!ws_finite(pos)||!ws_finite(direction)||abs(dot(direction,direction)-1.0)>0.002{return false;}
 let at=world_surface_index[7]+ordinal*${WORLD_SURFACE_TRANSFORM_WORDS}u;
 return at+23u<arrayLength(&world_surface_index);
}
struct WsMemo{primitive:u32,material:u32,normal:vec3f,t:f32,point:vec3f,tested:bool,valid:bool}
struct WsChoice{index:u32,primitive:u32,material:u32,normal:vec3f,t:f32,point:vec3f,score:f32,ambiguous:bool}
fn ws_empty_choice()->WsChoice{
 return WsChoice(0xffffffffu,0xffffffffu,0xffffffffu,vec3f(0.0),0.0,vec3f(0.0),3.402823466e38,false);
}
// Current card samples of the same actual primitive and physical side share
// one true plane and triangle. Do not reload nine geometry words or repeat
// barycentric validation for every neighboring sample of that triangle.
fn ws_candidate_geometry(ix:u32,r:WorldSurfaceRecord,coord:WsCoordinates,worldPos:vec3f,direction:vec3f,exactPoint:bool,
 interval:vec2f,epsilon:f32,blocker:bool,memo:ptr<function,WsMemo>,best:WsChoice)->WsMemo{
 let ng=r.geometric.xyz;
 if best.index!=0xffffffffu&&r.identity.y==best.primitive&&r.identity.z==best.material&&dot(ng,best.normal)>0.99999{
  return WsMemo(best.primitive,best.material,best.normal,best.t,best.point,true,true);
 }
 let old=*memo;
 if old.tested&&r.identity.y==old.primitive&&r.identity.z==old.material&&dot(ng,old.normal)>0.99999{return old;}
 var result=WsMemo(r.identity.y,r.identity.z,ng,0.0,vec3f(0.0),true,false);
 let denom=dot(ng,direction);
 if !(denom < -1e-5){
  *memo=result;return result;
 }
 let plane=dot(ng,r.positionSupport.xyz-worldPos);
 var localHit:vec3f;
 if exactPoint{
  if abs(plane)>epsilon{*memo=result;return result;}
  result.t=plane;result.point=worldPos+ng*plane;localHit=coord.local+(coord.inverse*ng)*plane;
 }else{
  let t=plane/denom;
  if !(t>=interval.x&&t<=interval.y){*memo=result;return result;}
  result.t=t;result.point=worldPos+direction*t;localHit=coord.local+coord.ray*t;
 }
 let ti=world_surface_index[6]+ix*${WORLD_SURFACE_TRIANGLE_WORDS}u;
 if ti+8u<arrayLength(&world_surface_index){
  result.valid=ws_inside_triangle(localHit,ws_read3(ti),ws_read3(ti+3u),ws_read3(ti+6u),blocker);
 }
 *memo=result;return result;
}
fn ws_consider(ix:u32,r:WorldSurfaceRecord,coord:WsCoordinates,worldPos:vec3f,direction:vec3f,exactPoint:bool,
 interval:vec2f,epsilon:f32,blocker:bool,memo:ptr<function,WsMemo>,best:ptr<function,WsChoice>)->bool{
 let previous=*best;
 let geom=ws_candidate_geometry(ix,r,coord,worldPos,direction,exactPoint,interval,epsilon,blocker,memo,previous);
 if !geom.valid{return false;}
 // A blocker is a real opaque triangle intersection, not a radiance sample.
 // Signal footprint does not limit a known geometric visibility fact.
 if blocker{*best=WsChoice(ix,r.identity.y,r.identity.z,r.geometric.xyz,geom.t,geom.point,0.0,false);return true;}
 let delta=geom.point-r.positionSupport.xyz;let distanceSq=dot(delta,delta);
 if distanceSq>r.positionSupport.w*r.positionSupport.w*1.0201{return false;}
 var ambiguous=previous.ambiguous;
 if previous.index!=0xffffffffu&&r.identity.y!=previous.primitive{
  // Distinct physical layers within the uncertainty interval must not merge.
  // The tolerance is numerical world precision, independent of card radius.
  if abs(geom.t-previous.t)>epsilon||dot(r.geometric.xyz,previous.normal)<0.9995||r.identity.z!=previous.material{ambiguous=true;}
 }
 if distanceSq<previous.score{
  *best=WsChoice(ix,r.identity.y,r.identity.z,r.geometric.xyz,geom.t,geom.point,distanceSq,ambiguous);
 }else{(*best).ambiguous=ambiguous;}
 return false;
}
fn ws_result(best:WsChoice)->WorldSurfaceLookup{
 if best.ambiguous||best.index==0xffffffffu{return WorldSurfaceLookup(0xffffffffu,0u);}
 return WorldSurfaceLookup(best.index,1u);
}
fn ws_record_index(mapBase:u32,texel:u32,ordinal:u32,count:u32)->u32{
 if texel>=world_surface_index[0]||mapBase+texel>=arrayLength(&world_surface_index){return 0xffffffffu;}
 let encoded=world_surface_index[mapBase+texel];if encoded==0u{return 0xffffffffu;}
 let ix=encoded-1u;if ix>=count{return 0xffffffffu;}
 return ix;
}
fn ws_node_intersects(node:u32,lo:vec3f,hi:vec3f)->bool{
 let at=world_surface_index[10]+node*8u;
 return all(ws_read3(at)<=hi)&&all(ws_read3(at+4u)>=lo);
}
fn ws_ordinal_range(ordinal:u32)->vec4u{
 let at=world_surface_index[8]+ordinal*4u;
 return vec4u(world_surface_index[at],world_surface_index[at+1u],world_surface_index[at+2u],world_surface_index[at+3u]);
}
fn ws_find_cluster(range:vec4u,cluster:u32)->u32{
 var lo=range.x;var hi=range.x+range.y;
 let base=world_surface_index[9];
 while lo<hi{
  let mid=lo+(hi-lo)/2u;let key=world_surface_index[base+mid];
  if key<cluster{lo=mid+1u;}else{hi=mid;}
 }
 if lo<range.x+range.y&&world_surface_index[base+lo]==cluster{return lo;}
 return 0xffffffffu;
}
fn ws_exact_task(task:u32,ordinal:u32,worldPos:vec3f,direction:vec3f,coord:WsCoordinates,normal:vec3f,
 facingUncertain:bool,localNormal:vec3f,upperError:vec3f,facingLower:f32,epsilon:f32,
 memo:ptr<function,WsMemo>,best:ptr<function,WsChoice>){
 let mapBase=world_surface_index[5];let count=min(world_surface_index[2],arrayLength(&world_surfaces));
 if task>=world_surface_index[11]{return;}
 for(var face=0u;face<6u;face++){
  let card=task*6u+face;let axis=ws_axis(card);
  let facing=select(localNormal[axis]*ws_sign(card),abs(localNormal[axis]),facingUncertain);
  if facing+upperError[axis]<facingLower{continue;}
  let at=ws_card_offset(card);
  if at+11u>=arrayLength(&world_surface_index)||world_surface_index[at+3u]!=1u{continue;}
  let dims=vec2u(world_surface_index[at+1u],world_surface_index[at+2u]);if any(dims==vec2u(0u)){continue;}
  let lo=ws_read3(at+4u);let hi=ws_read3(at+8u);let u=ws_u(axis);let v=ws_v(axis);
  let span=vec2f(hi[u]-lo[u],hi[v]-lo[v]);if any(span<=vec2f(0.0)){continue;}
  let uv=vec2f(coord.local[u]-lo[u],coord.local[v]-lo[v])/span;
  let uvEpsilon=epsilon*vec2f(length(transpose(coord.inverse)[u]),length(transpose(coord.inverse)[v]))*1.732051/span;
  if any(uv < -uvEpsilon)||any(uv>vec2f(1.0)+uvEpsilon){continue;}
  let xy=clamp(uv*vec2f(dims)-0.5,vec2f(0.0),vec2f(dims)-1.0);
  let base=vec2i(floor(xy));let texelBase=world_surface_index[at];
  for(var oy=0;oy<2;oy++){for(var ox=0;ox<2;ox++){
   let q=base+vec2i(ox,oy);if any(q<vec2i(0))||any(q>=vec2i(dims)){continue;}
   let ix=ws_record_index(mapBase,texelBase+u32(q.y)*dims.x+u32(q.x),ordinal,count);if ix==0xffffffffu{continue;}
   let r=world_surfaces[ix];
   if r.identity.x!=ordinal||r.geometric.w!=1.0||!(r.positionSupport.w>0.0){continue;}
   let ng=r.geometric.xyz;
   if select(dot(ng,normal),abs(dot(ng,normal)),facingUncertain)<0.998{continue;}
   // Even the known exact cluster must contain an actual triangle at the
   // physical endpoint. A matching normal alone cannot establish coverage.
   ws_consider(ix,r,coord,worldPos,direction,true,vec2f(0.0),epsilon,false,memo,best);
  }}
 }
}
// Actual Core8 hit owner supplies original geometry.w cluster identity, not
// a transient raster descriptor. Known-cluster support avoids scene-local
// hierarchy traversal; only absent card coverage enters that old fallback.
fn worldSurfaceExactLookup(ordinal:u32,worldPos:vec3f,direction:vec3f,worldGeomNormal:vec3f,clusterId:u32)->WorldSurfaceLookup{
 var best=ws_empty_choice();var memo:WsMemo;
 if !ws_usable(ordinal,worldPos,direction)||!ws_finite(worldGeomNormal)||abs(dot(worldGeomNormal,worldGeomNormal)-1.0)>=0.02{return ws_result(best);}
 let coord=ws_coordinates(ordinal,worldPos,direction);if !ws_finite(coord.local){return ws_result(best);}
 let epsilon=max(1e-5,2e-5*max(1.0,max(max(abs(worldPos.x),abs(worldPos.y)),abs(worldPos.z))));
 let normal=select(worldGeomNormal,-worldGeomNormal,dot(worldGeomNormal,direction)>0.0);
 let facingUncertain=abs(dot(normal,direction))<0.035;
 let model=ws_linear(world_surface_index[7]+ordinal*24u);
 let localNormal=transpose(model)*normal;
 let upperError=0.035*vec3f(length(model[0]),length(model[1]),length(model[2]));
 let facingLower=0.25*max(0.0,length(localNormal)-length(upperError));
 let range=ws_ordinal_range(ordinal);
 let task=ws_find_cluster(range,clusterId);
 if task!=0xffffffffu{
  ws_exact_task(task,ordinal,worldPos,direction,coord,normal,facingUncertain,localNormal,upperError,facingLower,epsilon,&memo,&best);
  // A genuine ambiguous support never becomes a positive unrelated card.
  if best.index!=0xffffffffu||best.ambiguous{return ws_result(best);}
 }
 let margin=vec3f(length(transpose(coord.inverse)[0]),length(transpose(coord.inverse)[1]),length(transpose(coord.inverse)[2]))*epsilon*1.732051;
 var node=range.z;
 while node<range.w{
  let at=world_surface_index[10]+node*8u;
  if !ws_node_intersects(node,coord.local-margin,coord.local+margin){node=world_surface_index[at+3u];continue;}
  let leaf=world_surface_index[at+7u];node++;
  if leaf!=0u&&leaf-1u!=task{
   ws_exact_task(leaf-1u,ordinal,worldPos,direction,coord,normal,facingUncertain,localNormal,upperError,facingLower,epsilon,&memo,&best);
  }
 }
 return ws_result(best);
}
// Distance-locator uncertainty is a geometric interval, not the bandwidth
// of the low-frequency source representation. Trace the entire projected
// interval through card texels, with neighboring sample support. The exact
// actual source triangle still competes within the supplied world interval.
fn ws_sdf(ordinal:u32,worldPos:vec3f,footprint:f32,direction:vec3f,range:vec2f,blocker:bool,geometryOnly:bool)->WorldSurfaceLookup{
 var best=ws_empty_choice();var memo:WsMemo;
 if !ws_usable(ordinal,worldPos,direction)||!(footprint>0.0&&footprint<=3.402823466e38){return ws_result(best);}
 // Support radius is not the ray segment. Never accept a real triangle
 // behind the originating surface or beyond a known finite endpoint.
 let epsilon=max(1e-5,2e-5*max(1.0,max(max(abs(worldPos.x),abs(worldPos.y)),abs(worldPos.z))));
 let interval=vec2f(max(-footprint,range.x+epsilon),min(footprint,range.y-epsilon));
 if interval.x>interval.y{return ws_result(best);}
 let coord=ws_coordinates(ordinal,worldPos,direction);if !ws_finite(coord.local)||!ws_finite(coord.ray){return ws_result(best);}
 let count=min(world_surface_index[2],arrayLength(&world_surfaces));
 let mapBase=world_surface_index[5]+select(0u,world_surface_index[0],blocker&&geometryOnly);
 let domain=ws_ordinal_range(ordinal);
 let pa=coord.local+coord.ray*interval.x;let pb=coord.local+coord.ray*interval.y;
 let margin=vec3f(length(transpose(coord.inverse)[0]),length(transpose(coord.inverse)[1]),length(transpose(coord.inverse)[2]))*epsilon*1.732051;
 var node=domain.z;
 while node<domain.w{
  let na=world_surface_index[10]+node*8u;
  if !ws_node_intersects(node,min(pa,pb)-margin,max(pa,pb)+margin){node=world_surface_index[na+3u];continue;}
  let leaf=world_surface_index[na+7u];node++;
  if leaf==0u{continue;}let task=leaf-1u;
 for(var face=0u;face<6u;face++){
  let card=task*6u+face;let axis=ws_axis(card);let at=ws_card_offset(card);
  if at+11u>=arrayLength(&world_surface_index)||world_surface_index[at+3u]!=1u{continue;}
  let dims=vec2u(world_surface_index[at+1u],world_surface_index[at+2u]);if any(dims==vec2u(0u)){continue;}
  let lo=ws_read3(at+4u);let hi=ws_read3(at+8u);let u=ws_u(axis);let v=ws_v(axis);
  let span=vec2f(hi[u]-lo[u],hi[v]-lo[v]);if any(span<=vec2f(0.0)){continue;}
  let scale=vec2f(dims)/span;
  let origin=(vec2f(coord.local[u]-lo[u],coord.local[v]-lo[v]))*scale-0.5;
  let travel=vec2f(coord.ray[u],coord.ray[v])*scale;
  let start=origin+travel*interval.x;let line=travel*(interval.y-interval.x);
  var clip=vec2f(0.0,1.0);var outside=false;
  for(var k=0u;k<2u;k++){
   if abs(line[k])<=1e-10{if start[k]<-1.0||start[k]>f32(dims[k]){outside=true;}}
   else{
    let a=(-1.0-start[k])/line[k];let b=(f32(dims[k])-start[k])/line[k];
    clip.x=max(clip.x,min(a,b));clip.y=min(clip.y,max(a,b));
   }
  }
  if outside||clip.x>clip.y{continue;}
  let a=clamp(start+line*clip.x,vec2f(-1.0),vec2f(dims));
  let b=clamp(start+line*clip.y,vec2f(-1.0),vec2f(dims));
  let d=b-a;var base=vec2i(floor(a));let finish=vec2i(floor(b));
  let step=select(vec2i(-1),vec2i(1),d>vec2f(0.0));
  var next=vec2f(3.402823466e38);var stride=next;
  for(var k=0u;k<2u;k++){
   if abs(d[k])>1e-10 {
    let edge=f32(base[k])+select(0.0,1.0,step[k]>0);
    next[k]=(edge-a[k])/d[k];stride[k]=abs(1.0/d[k]);
   }
  }
  let texelBase=world_surface_index[at];var prior=vec2i(-100000);var visited=0u;
  // Physical projected segment is inside the finite card rectangle. DDA
  // count is bounded by the actual width+height, not an arbitrary sample cap.
  loop{
   if visited>dims.x+dims.y+4u{break;}visited++;
   for(var oy=0;oy<2;oy++){for(var ox=0;ox<2;ox++){
    let q=base+vec2i(ox,oy);if any(q<vec2i(0))||any(q>=vec2i(dims)){continue;}
    if all(q>=prior)&&all(q<=prior+1){continue;}
    let ix=ws_record_index(mapBase,texelBase+u32(q.y)*dims.x+u32(q.x),ordinal,count);if ix==0xffffffffu{continue;}
    let r=world_surfaces[ix];if r.identity.x!=ordinal||r.geometric.w!=1.0||!(r.positionSupport.w>0.0){continue;}
    if blocker&&(r.identity.w&${GPU_INSTANCE_FLAGS.CastsShadow}u)==0u{continue;}
    if ws_consider(ix,r,coord,worldPos,direction,false,interval,epsilon,blocker,&memo,&best){
      // A finite actual triangle intersection must additionally lie in the
      // actual caller's segment; an uncertain bound cannot shadow beyond light.
      if best.t>range.x+epsilon&&best.t<range.y-epsilon{return ws_result(best);}
      best=ws_empty_choice();
    }
   }}
   if all(base==finish){break;}prior=base;
   let crossX=next.x<=next.y;let crossY=next.y<=next.x;
   if crossX{base.x+=step.x;next.x+=stride.x;}
   if crossY{base.y+=step.y;next.y+=stride.y;}
   if any(base<vec2i(-1))||any(base>vec2i(dims)){break;}
  }
 }
 }
 return ws_result(best);
}
fn worldSurfaceLookup(ordinal:u32,worldPos:vec3f,footprint:f32,direction:vec3f,nearDelta:f32,farDelta:f32)->WorldSurfaceLookup{
 return ws_sdf(ordinal,worldPos,footprint,direction,vec2f(nearDelta,farDelta),false,false);
}
// geometryOnly is permitted only with an independently proven opaque caster
// domain. Otherwise the ordinary Native-qualified map remains authoritative.
fn worldSurfaceBlockerLookup(ordinal:u32,worldPos:vec3f,footprint:f32,direction:vec3f,nearDelta:f32,farDelta:f32,geometryOnly:bool)->WorldSurfaceLookup{
 return ws_sdf(ordinal,worldPos,footprint,direction,vec2f(nearDelta,farDelta),true,geometryOnly);
}
`;}

/** Three real source raster passes: closest depth, deterministic original
 * primitive-owner tie, then actual winner publication. No atomic RGB summing
 * across opposite sides or texture/material capture at the wrong point. */
export function worldSurfaceCaptureWgsl(bankCount:number):string{return `
${WORLD_SURFACE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GI_SCENE_RAY_WGSL}
${residentGeometryBanks(0,0,bankCount)}
@group(0) @binding(4) var<storage,read> dirs:array<u32>;
@group(0) @binding(5) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> tasks:array<vec4u>;
@group(0) @binding(8) var<storage,read_write> atlas:array<atomic<u32>>;
@group(0) @binding(9) var<storage,read_write> depthOwner:array<atomic<u32>>;
@group(0) @binding(10) var<storage,read_write> surfaces:array<WorldSurfaceRecord>;
struct WorldSurfaceFact {hit:GiSceneHitFact,texel:vec4u}
@group(0) @binding(11) var<storage,read_write> facts:array<WorldSurfaceFact>;
@group(0) @binding(12) var<uniform> params:vec4u; // capacity, ordinals, tasks, map base

const FORMAT_ADDRESS:u32=0x80000000u;
var<private> gBank:u32;var<private> gFormat:u32;
fn geometry_v5_word(word:u32)->u32{
 if word>=FORMAT_ADDRESS>>2u{return dirs[gFormat+word-(FORMAT_ADDRESS>>2u)];}
 return resident_bank_word(gBank,word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
fn ws_affine(m:array<f32,12>,p:vec3f)->vec3f{
 return vec3f(m[0],m[1],m[2])*p.x+vec3f(m[4],m[5],m[6])*p.y+vec3f(m[8],m[9],m[10])*p.z+vec3f(m[3],m[7],m[11]);
}
fn ws_write3(at:u32,value:vec3f){let w=bitcast<vec3u>(value);atomicStore(&atlas[at],w.x);atomicStore(&atlas[at+1u],w.y);atomicStore(&atlas[at+2u],w.z);}
fn ws_atomic_read3(at:u32)->vec3f{return bitcast<vec3f>(vec3u(atomicLoad(&atlas[at]),atomicLoad(&atlas[at+1u]),atomicLoad(&atlas[at+2u])));}
@compute @workgroup_size(64)fn init(@builtin(global_invocation_id) id:vec3u){
 if id.x>=params.x{return;}atomicStore(&depthOwner[id.x*2u],0xffffffffu);atomicStore(&depthOwner[id.x*2u+1u],0xffffffffu);
}
@compute @workgroup_size(64)fn cards(@builtin(global_invocation_id) id:vec3u){
 let card=id.x;let taskIndex=card/6u;
 if taskIndex>=params.z{return;}let task=tasks[taskIndex];let ordinal=task.x;
 let transform=transforms[ordinal];
 if (transform.shardGenerationMaskFlags[3]&0x80000000u)!=0u{return;}
 let row=task.y+8u+task.z*28u;
 let lo=bitcast<vec3f>(vec3u(dirs[row+8u],dirs[row+9u],dirs[row+10u]));
 let hi=bitcast<vec3f>(vec3u(dirs[row+11u],dirs[row+12u],dirs[row+13u]));
 let range=atomicLoad(&atlas[8])+ordinal*4u;
 if card%6u==0u&&taskIndex==atomicLoad(&atlas[range]){
  let tbase=atomicLoad(&atlas[7])+ordinal*${WORLD_SURFACE_TRANSFORM_WORDS}u;
  for(var k=0u;k<12u;k++){atomicStore(&atlas[tbase+k],bitcast<u32>(transform.objectToWorld[k]));atomicStore(&atlas[tbase+12u+k],bitcast<u32>(transform.worldToObject[k]));}
 }
 if !ws_finite(lo)||!ws_finite(hi)||!ws_finite(hi-lo)||any(hi<lo){return;}
 let axis=ws_axis(card);let u=ws_u(axis);let v=ws_v(axis);
 let extent=vec2f(hi[u]-lo[u],hi[v]-lo[v]);
 if any(extent<=vec2f(0.0)){return;}
 // Resolution describes actual support; a coarse or unallocated large face
 // never masquerades as a fine lookup. All six sides are independent.
 let m=transform.objectToWorld;
 let wu=length(vec3f(m[u*4u],m[u*4u+1u],m[u*4u+2u]));
 let wv=length(vec3f(m[v*4u],m[v*4u+1u],m[v*4u+2u]));
 let dim=vec2u(clamp(ceil(extent*vec2f(wu,wv)/0.125),vec2f(1),vec2f(128)));
 let at=ws_card_offset(card);
 atomicStore(&atlas[at+1u],dim.x);atomicStore(&atlas[at+2u],dim.y);
 ws_write3(at+4u,lo);ws_write3(at+8u,hi);atomicStore(&atlas[at+3u],2u);
}
fn ws_scaled_card(at:u32,scale:f32)->vec2u{
 return vec2u(max(vec2f(1.0),floor(vec2f(f32(atomicLoad(&atlas[at+1u])),f32(atomicLoad(&atlas[at+2u])))*scale)));
}
fn ws_layout_count(scale:f32)->u32{
 var total=0u;
 for(var card=0u;card<params.z*6u;card++){
  let at=ws_card_offset(card);if atomicLoad(&atlas[at+3u])!=1u{continue;}
  let size=ws_scaled_card(at,scale);let n=size.x*size.y;
  if n>params.x-total{return params.x+1u;}total+=n;
 }
 return total;
}
// A deterministic common footprint scale, computed from real desired face
// areas before allocating any physical texels. No race for atlas space can
// silently prefer a random object's lighting. Larger represented footprints
// stay visible to all consumers as larger (and possibly unsupported) domains.
@compute @workgroup_size(1)fn allocate_cards(){
 var low=0.0;var high=1.0;var scale=1.0;
 if ws_layout_count(1.0)>params.x{
  for(var iter=0u;iter<16u;iter++){let mid=0.5*(low+high);
   if ws_layout_count(mid)<=params.x{low=mid;}else{high=mid;}}
  scale=low;
 }
 var total=0u;var shortfall=0u;
 for(var card=0u;card<params.z*6u;card++){
  let at=ws_card_offset(card);if atomicLoad(&atlas[at+3u])!=1u{continue;}
  let desired=atomicLoad(&atlas[at+1u])*atomicLoad(&atlas[at+2u]);
  let size=ws_scaled_card(at,scale);let n=size.x*size.y;
  if n>params.x-total{
   atomicStore(&atlas[at+3u],0u);shortfall+=min(0xffffffffu-shortfall,desired);continue;
  }
  atomicStore(&atlas[at],total);atomicStore(&atlas[at+1u],size.x);atomicStore(&atlas[at+2u],size.y);
  total+=n;shortfall+=min(0xffffffffu-shortfall,desired-n);
 }
 atomicStore(&atlas[1],total);atomicStore(&atlas[3],shortfall);
}
fn ws_triangle_indices(bank:u32,triBase:u32,primitive:u32)->vec3u{
 let w=resident_bank_word(bank,triBase+primitive);
 let a=w&255u;let b=(w>>8u)&255u;let c=(w>>16u)&255u;let rot=(w>>24u)&3u;
 if rot==1u{return vec3u(c,a,b);}if rot==2u{return vec3u(b,c,a);}return vec3u(a,b,c);
}
// Clip actual triangle to cell; subpixel geometry still has a real sample.
fn ws_cell_sample(a:vec2f,b:vec2f,c:vec2f,cell:vec2f,den:f32)->vec3f{
 let q=cell+0.5;let center=vec2f(ws_cross2(q-a,c-a),ws_cross2(b-a,q-a))/den;
 if all(center>=vec2f(0.0))&&center.x+center.y<=1.0{return vec3f(center,1.0);}
 var points:array<vec2f,8>;points[0]=a;points[1]=b;points[2]=c;var count=3u;
 for(var edge=0u;edge<4u;edge++){
  var next:array<vec2f,8>;var n=0u;let axis=edge>>1u;let sign=select(1.0,-1.0,(edge&1u)!=0u);
  let bound=cell[axis]+f32(edge&1u);
  if count==0u{return vec3f(0.0);}
  var prev=points[count-1u];var pd=sign*(prev[axis]-bound);
  for(var i=0u;i<count;i++){
   let now=points[i];let nd=sign*(now[axis]-bound);
   if (pd>0.0&&nd<0.0)||(pd<0.0&&nd>0.0){next[n]=mix(prev,now,pd/(pd-nd));n++;}
   if nd>=0.0{next[n]=now;n++;}
   prev=now;pd=nd;
  }
  points=next;count=n;
 }
 if count<3u{return vec3f(0.0);}
 var avg=vec2f(0.0);var area=0.0;
 for(var i=0u;i<count;i++){avg+=points[i];area+=ws_cross2(points[i]-points[0],points[(i+1u)%count]-points[0]);}
 if abs(area)<=1e-12{return vec3f(0.0);}
 avg/=f32(count);let bary=vec2f(ws_cross2(avg-a,c-a),ws_cross2(b-a,avg-a))/den;
 if any(bary<vec2f(-1e-5))||bary.x+bary.y>1.00001{return vec3f(0.0);}
 let positive=max(bary,vec2f(0.0));
 return vec3f(positive/max(1.0,positive.x+positive.y),1.0);
}
fn raster(taskIndex:u32,local:u32,phase:u32){
 if taskIndex>=params.z{return;}let task=tasks[taskIndex];if local>=task.w{return;}
 let ordinal=task.x;let dir=task.y;let row=task.z;
 let at=dir+8u+row*28u;if at+27u>=arrayLength(&dirs){return;}
 let instance=instances[ordinal];let transform=transforms[ordinal];
 gBank=dirs[at+20u];gFormat=at+24u;
 if gBank>=${bankCount}u{return;}
 let base=dirs[at+21u];let payload=dirs[at+22u];let mo=${OEGPACK_V4_GROUP_HEADER_BYTES}u+dirs[at+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if mo+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>payload{return;}
 let meshlet=geometry_v5_meshlet_header(base+mo);let format=geometry_v5_format(FORMAT_ADDRESS);
 if local>=meshlet.triangle_count||local>=128u{return;}
 let c=ws_triangle_indices(gBank,(base+meshlet.triangle_byte_offset)>>2u,local);
 if any(c>=vec3u(meshlet.vertex_count)){return;}
 let vertex=base+meshlet.vertex_byte_offset;
 let p0=frame_vertex_position_v5(vertex,meshlet,format,c.x);
 let p1=frame_vertex_position_v5(vertex,meshlet,format,c.y);
 let p2=frame_vertex_position_v5(vertex,meshlet,format,c.z);
 let w0=ws_affine(transform.objectToWorld,p0);let w1=ws_affine(transform.objectToWorld,p1);let w2=ws_affine(transform.objectToWorld,p2);
 if !ws_finite(p0)||!ws_finite(p1)||!ws_finite(p2)||!ws_finite(w0)||!ws_finite(w1)||!ws_finite(w2){return;}
 let cr=cross(p1-p0,p2-p0);let area2=length(cr);if !(area2>1e-12){return;}let authored=cr/area2;
 let wc=cross(w1-w0,w2-w0);let wa=length(wc);if !(wa>1e-12){return;}let worldAuthored=wc/wa;
 let orientation=select(1.0,-1.0,(instance.flags&${GPU_INSTANCE_FLAGS.MirrorHandedness}u)!=0u);
 let doubleSided=(instance.flags&${GPU_INSTANCE_FLAGS.DoubleSided}u)!=0u;
 let ticket=taskIndex*128u+local;
 let remap=dir+dirs[at+18u]+local;if remap>=arrayLength(&dirs){return;}
 for(var face=0u;face<6u;face++){
  let card=taskIndex*6u+face;let ca=ws_card_offset(card);
  if phase==3u{if atomicLoad(&atlas[ca+3u])==0u{continue;}}
  else if atomicLoad(&atlas[ca+3u])!=1u{continue;}
  let ax=ws_axis(card);let u=ws_u(ax);let v=ws_v(ax);let sign=ws_sign(card);
  let localFacing=authored[ax]*sign;let facing=localFacing*orientation;if abs(localFacing)<0.25||(!doubleSided&&facing<=0.0){continue;}
  if phase==3u{atomicStore(&atlas[ca+3u],1u);continue;}
  let ng=select(-worldAuthored,worldAuthored,facing>0.0);
  let dim=vec2u(atomicLoad(&atlas[ca+1u]),atomicLoad(&atlas[ca+2u]));
  let lo=ws_atomic_read3(ca+4u);let hi=ws_atomic_read3(ca+8u);
  let span=vec2f(hi[u]-lo[u],hi[v]-lo[v]);let scale=vec2f(dim)/span;
  let a=(vec2f(p0[u],p0[v])-vec2f(lo[u],lo[v]))*scale;
  let b=(vec2f(p1[u],p1[v])-vec2f(lo[u],lo[v]))*scale;
  let c2=(vec2f(p2[u],p2[v])-vec2f(lo[u],lo[v]))*scale;
  let den=ws_cross2(b-a,c2-a);if abs(den)<1e-12{continue;}
  let fmin=max(vec2f(0),floor(min(a,min(b,c2))));let fmax=min(vec2f(dim)-1.0,floor(max(a,max(b,c2))));
  if any(fmax<fmin){continue;}
  let mn=vec2u(fmin);let mx=vec2u(fmax);
  let localDu1=p1[u]-p0[u];let localDv1=p1[v]-p0[v];let localDu2=p2[u]-p0[u];let localDv2=p2[v]-p0[v];
  let localDen=localDu1*localDv2-localDv1*localDu2;
  if abs(localDen)<1e-12{continue;}
  let du=((w1-w0)*localDv2-(w2-w0)*localDv1)/localDen;
  let dv=((w2-w0)*localDu1-(w1-w0)*localDu2)/localDen;
  let cellU=length(du)*span.x/f32(dim.x);let cellV=length(dv)*span.y/f32(dim.y);
  let depthSpan=max(hi[ax]-lo[ax],1e-6);
  for(var y=mn.y;y<=mx.y;y++){for(var x=mn.x;x<=mx.x;x++){
   let cell=vec2f(f32(x),f32(y));let sample=ws_cell_sample(a,b,c2,cell,den);if sample.z==0.0{continue;}
   let bary=sample.xy;let sampleUV=a+(b-a)*bary.x+(c2-a)*bary.y-cell;
   let distanceToEdge=max(sampleUV,1.0-sampleUV);
   let radius=cellU*distanceToEdge.x+cellV*distanceToEdge.y;
   if !(radius>0.0&&radius<4.0){continue;}
   let p=p0+(p1-p0)*bary.x+(p2-p0)*bary.y;
   let depth=clamp(select(p[ax]-lo[ax],hi[ax]-p[ax],sign>0.0)/depthSpan,0.0,1.0);
   let key=bitcast<u32>(depth);let texel=atomicLoad(&atlas[ca])+y*dim.x+x;
   if phase==0u{atomicMin(&depthOwner[texel*2u],key);continue;}
   if atomicLoad(&depthOwner[texel*2u])!=key{continue;}
   if phase==1u{atomicMin(&depthOwner[texel*2u+1u],ticket);continue;}
   if atomicLoad(&depthOwner[texel*2u+1u])!=ticket{continue;}
   let index=atomicAdd(&atlas[2],1u);if index>=params.x{atomicAdd(&atlas[3],1u);continue;}
   let wp=w0+(w1-w0)*bary.x+(w2-w0)*bary.y;
   surfaces[index]=WorldSurfaceRecord(vec4f(wp,radius),vec4f(ng,1.0),vec4u(ordinal,dirs[remap],instance.material_handle,instance.flags));
   var fact:WorldSurfaceFact;
   fact.hit.identity=vec4u(1u,ordinal,instance.material_handle,instance.flags);
   fact.hit.geometry=vec4u(instance.product_table_slot,bitcast<u32>(instance.bounds_min.w),dirs[remap],dirs[at+15u]);
   fact.hit.surface=vec4f(1.0,bary,f32(facing>0.0));
   fact.hit.uvUnknown.w=bitcast<f32>((row<<7u)|local);fact.hit.work.z=dir;fact.texel.x=texel;facts[index]=fact;
   atomicStore(&atlas[atomicLoad(&atlas[5])+params.x+texel],index+1u);
   let ti=atomicLoad(&atlas[6])+index*${WORLD_SURFACE_TRIANGLE_WORDS}u;
   ws_write3(ti,p0);ws_write3(ti+3u,p1);ws_write3(ti+6u,p2);
  }}
 }
}
@compute @workgroup_size(128)fn mark(@builtin(workgroup_id) gid:vec3u,@builtin(num_workgroups) wg:vec3u,@builtin(local_invocation_index) lid:u32){raster(gid.y*wg.x+gid.x,lid,3u);}
@compute @workgroup_size(128)fn depth(@builtin(workgroup_id) gid:vec3u,@builtin(num_workgroups) wg:vec3u,@builtin(local_invocation_index) lid:u32){raster(gid.y*wg.x+gid.x,lid,0u);}
@compute @workgroup_size(128)fn winner(@builtin(workgroup_id) gid:vec3u,@builtin(num_workgroups) wg:vec3u,@builtin(local_invocation_index) lid:u32){raster(gid.y*wg.x+gid.x,lid,1u);}
@compute @workgroup_size(128)fn capture(@builtin(workgroup_id) gid:vec3u,@builtin(num_workgroups) wg:vec3u,@builtin(local_invocation_index) lid:u32){raster(gid.y*wg.x+gid.x,lid,2u);}
`;}

/** Native material source capture only for actual newly created or still
 * unresolved records. True current source facts survive physical VT remaps. */
export const WORLD_SURFACE_MATERIAL_WGSL=`
${WORLD_SURFACE_RECORD_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
struct WorldSurfaceFact {hit:GiSceneHitFact,texel:vec4u}
@group(0) @binding(0) var<storage,read_write> atlas:array<u32>;
@group(0) @binding(1) var<storage,read> surfaces:array<WorldSurfaceRecord>;
@group(0) @binding(2) var<storage,read> facts:array<WorldSurfaceFact>;
@group(0) @binding(3) var<storage,read_write> materials:array<GiSecondaryMaterial>;
@group(0) @binding(4) var<storage,read_write> dirty:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> sourceArgs:array<vec4u>;
@group(0) @binding(6) var<storage,read_write> batchArgs:array<vec4u>;
@group(0) @binding(7) var<uniform> config:vec4u; // span first, span bound, batch count, extended
@group(0) @binding(8) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(9) var<storage,read_write> hits:array<GiSceneHit>;
@group(0) @binding(10) var<storage,read_write> compatibility:array<GiSceneMaterial>;
@group(0) @binding(11) var<storage,read_write> localMat:array<GiSecondaryMaterial>;
@group(0) @binding(12) var<storage,read> eligibility:array<u32>;
// Construct only after all actual card geometry and active counts are
// published. Each lane writes its own mapping, never reads another mapping.
// Same primitive alone is insufficient: the physical footprint must overlap.
fn ws_canonical_read3(at:u32)->vec3f{return bitcast<vec3f>(vec3u(atlas[at],atlas[at+1u],atlas[at+2u]));}
fn ws_canonical_linear(at:u32)->mat3x3f{return mat3x3f(ws_canonical_read3(at),ws_canonical_read3(at+4u),ws_canonical_read3(at+8u));}
@compute @workgroup_size(64)fn canonical_incident(@builtin(global_invocation_id) id:vec3u){
 let cap=atlas[0];let count=min(min(atlas[2],cap),arrayLength(&surfaces));let index=id.x;
 if index>=count||index>=arrayLength(&facts){return;}
 let base=atlas[6]+cap*${WORLD_SURFACE_TRIANGLE_WORDS}u;
 if base>=arrayLength(&atlas)||cap>arrayLength(&atlas)-base{return;}
 atlas[base+index]=index+1u;
 let r=surfaces[index];let ordinal=r.identity.x;if r.geometric.w!=1.0||ordinal>=atlas[4]||!ws_incident_compatible(r,r){return;}
 let f=facts[index];let cluster=f.hit.geometry.w;
 let range=atlas[8]+ordinal*4u;if range+3u>=arrayLength(&atlas){return;}
 let first=atlas[range];let end=first+atlas[range+1u];
 if first>=end||end>atlas[11]{return;}
 var lo=first;var hi=end;let clusters=atlas[9];
 while lo<hi{let mid=lo+(hi-lo)/2u;if clusters+mid>=arrayLength(&atlas){return;}if atlas[clusters+mid]<cluster{lo=mid+1u;}else{hi=mid;}}
 if lo>=end||clusters+lo>=arrayLength(&atlas)||atlas[clusters+lo]!=cluster{return;}
 let task=lo;let transform=atlas[7]+ordinal*${WORLD_SURFACE_TRANSFORM_WORDS}u;
 if transform+23u>=arrayLength(&atlas){return;}
 // The actual world-oriented Ng transformed by A^T has the card-face
 // sign used during capture, also for mirrored object transforms.
 let localNormal=transpose(ws_canonical_linear(transform))*r.geometric.xyz;
 if !ws_finite(localNormal)||!(dot(localNormal,localNormal)>0.0){return;}
 let a=abs(localNormal);var axis=0u;if a.y>a.x{axis=1u;}if a.z>a[axis]{axis=2u;}
 let face=2u*axis+u32(localNormal[axis]<0.0);let card=task*6u+face;let at=ws_card_offset(card);
 if at+11u>=arrayLength(&atlas)||atlas[at+3u]!=1u{return;}
 let dims=vec2u(atlas[at+1u],atlas[at+2u]);if any(dims==vec2u(0u)){return;}
 let texelBase=atlas[at];let texelCount=dims.x*dims.y;
 if texelBase>=cap||texelCount>cap-texelBase{return;}
 // A record already on its canonical face is an independent source.
 if f.texel.x>=texelBase&&f.texel.x<texelBase+texelCount{return;}
 let invAt=transform+12u;let inv=ws_canonical_linear(invAt);
 let translation=bitcast<vec3f>(vec3u(atlas[invAt+3u],atlas[invAt+7u],atlas[invAt+11u]));
 let local=inv*r.positionSupport.xyz+translation;let low=ws_canonical_read3(at+4u);let high=ws_canonical_read3(at+8u);
 let u=ws_u(axis);let v=ws_v(axis);let span=vec2f(high[u]-low[u],high[v]-low[v]);if any(span<=vec2f(0.0))||!ws_finite(local){return;}
 let uv=vec2f(local[u]-low[u],local[v]-low[v])/span;
 if any(uv<vec2f(-0.00001))||any(uv>vec2f(1.00001)){return;}
 let cell=vec2i(clamp(floor(uv*vec2f(dims)),vec2f(0.0),vec2f(dims)-1.0));
 let mapBase=atlas[5]+cap;var best=index;var bestDistance=3.402823466e38;
 for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
  let q=cell+vec2i(x,y);if any(q<vec2i(0))||any(q>=vec2i(dims)){continue;}
  let texel=texelBase+u32(q.y)*dims.x+u32(q.x);if mapBase+texel>=arrayLength(&atlas){continue;}
  let encoded=atlas[mapBase+texel];if encoded==0u||encoded>count{continue;}
  let candidate=encoded-1u;let other=surfaces[candidate];
  if candidate>=arrayLength(&facts)||facts[candidate].texel.x!=texel||facts[candidate].hit.geometry.w!=cluster||!ws_incident_compatible(r,other){continue;}
  let delta=other.positionSupport.xyz-r.positionSupport.xyz;let distance2=dot(delta,delta);
  if distance2<bestDistance||(distance2==bestDistance&&candidate<best){best=candidate;bestDistance=distance2;}
 }}
 atlas[base+index]=best+1u;
}
@compute @workgroup_size(64)fn compact(@builtin(global_invocation_id) id:vec3u){
 let n=min(atlas[2],atlas[0]);if id.x>=n{return;}
 let r=surfaces[id.x];
 if r.geometric.w!=1.0||r.identity.z>=arrayLength(&eligibility)||eligibility[r.identity.z]!=1u{return;}
 if materials[id.x].energy.w!=0.0{return;}
 let count=atomicAdd(&dirty[0],1u);if count<atlas[0]{atomicStore(&dirty[count+4u],id.x);}
}
@compute @workgroup_size(1)fn active_args(){
 let n=min(atlas[2],atlas[0]);sourceArgs[0]=vec4u((n+63u)/64u,1u,1u,n);
}
@compute @workgroup_size(64)fn prepare(@builtin(global_invocation_id) id:vec3u){
 if id.x>=config.z{return;}let first=id.x*config.y;let dirtyN=min(atomicLoad(&dirty[0]),atlas[0]);
 let count=min(config.y,dirtyN-min(first,dirtyN));
 batchArgs[id.x*3u]=vec4u((count+31u)/32u,1u,1u,count);
 batchArgs[id.x*3u+1u]=vec4u((count+63u)/64u,1u,1u,count);
 batchArgs[id.x*3u+2u]=vec4u(select(0u,1u,count>0u),1u,1u,count);
}
@compute @workgroup_size(64)fn gather(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;let job=config.x+lane;
 if lane>=config.y{return;}
 var ray:GiSceneRay;var hit:GiSceneHit;var zero:GiSecondaryMaterial;var old:GiSceneMaterial;
 if job<atomicLoad(&dirty[0]){let src=atomicLoad(&dirty[job+4u]);let r=surfaces[src];let f=facts[src];
  ray=GiSceneRay(vec4f(r.positionSupport.xyz+r.geometric.xyz,0.0),vec4f(-r.geometric.xyz,2.0),vec4u(0u,0x80000001u,bitcast<u32>(r.positionSupport.w),0u));
  hit=gi_hit_fact_full(f.hit);
 }
 rays[lane]=ray;hits[lane]=hit;compatibility[lane]=old;localMat[lane]=zero;
 if config.w!=0u{localMat[config.y+lane]=zero;}
}
@compute @workgroup_size(64)fn publish(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;let job=config.x+lane;if lane>=config.y||job>=atomicLoad(&dirty[0]){return;}
 let index=atomicLoad(&dirty[job+4u]);let m=localMat[lane];materials[index]=m;
 let r=surfaces[index];let kind=bitcast<u32>(m.glossy.w);
 // Direction-independent Native source only. Expanded, delta, authored
 // direction-dependent and transmitting closures are not a coarse source.
 if r.geometric.w==1.0&&m.energy.w==1.0&&kind==0u&&all(m.diffuse.xyz>=vec3f(0.0))&&ws_finite(m.diffuse.xyz)&&ws_finite(m.normal.xyz){
  let texel=facts[index].texel.x;if texel<atlas[0]{atlas[atlas[5]+texel]=index+1u;}
 }
}
`;



/** No recapture for true rigid transforms. Geometry, card UVs, original source
 * triangle and sampled Native scalar closure remain in the identical source
 * record. Only the observed moving owner's world position and actual normals
 * change. A changed metric/shear/handedness invalidates that side until a
 * full content recapture; it cannot produce old material derivatives. */
export const WORLD_SURFACE_MOTION_WGSL=`
${WORLD_SURFACE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
struct WorldSurfaceFact {hit:GiSceneHitFact,texel:vec4u}
@group(0) @binding(0) var<storage,read_write> atlas:array<u32>;
@group(0) @binding(1) var<storage,read_write> surfaces:array<WorldSurfaceRecord>;
@group(0) @binding(2) var<storage,read_write> facts:array<WorldSurfaceFact>;
@group(0) @binding(3) var<storage,read_write> materials:array<GiSecondaryMaterial>;
@group(0) @binding(4) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(5) var<storage,read> moved:array<u32>;
@group(0) @binding(6) var<uniform> p:vec4u;
@group(0) @binding(7) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(8) var<storage,read> tasks:array<vec4u>;
fn ws_words(at:u32)->vec3f{return bitcast<vec3f>(vec3u(atlas[at],atlas[at+1u],atlas[at+2u]));}
fn ws_mlinear(m:array<f32,12>)->mat3x3f{return mat3x3f(vec3f(m[0],m[1],m[2]),vec3f(m[4],m[5],m[6]),vec3f(m[8],m[9],m[10]));}
fn ws_linear(at:u32)->mat3x3f{return mat3x3f(ws_words(at),ws_words(at+4u),ws_words(at+8u));}
fn ws_move_valid(ordinal:u32)->bool{
 let at=atlas[7]+ordinal*${WORLD_SURFACE_TRANSFORM_WORDS}u;
 let old=ws_linear(at);let now=ws_mlinear(transforms[ordinal].objectToWorld);
 if (transforms[ordinal].shardGenerationMaskFlags[3]&0x80000000u)!=0u{return false;}
 let delta=now*ws_linear(at+12u);
 let gram=transpose(delta)*delta;
 let error=max(max(length(gram[0]-vec3f(1,0,0)),length(gram[1]-vec3f(0,1,0))),length(gram[2]-vec3f(0,0,1)));
 return abs(determinant(old))>0.0&&error<=0.0002&&abs(determinant(delta)-1.0)<=0.0002;
}
@compute @workgroup_size(64)fn move_cards(@builtin(workgroup_id) g:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let ci=g.y*groups.x+g.x;let i=ci/6u;if i>=p.x{return;}let task=moved[i];let ordinal=tasks[task].x;let card=task*6u+ci%6u;let ca=ws_card_offset(card);
 if atlas[ca+3u]!=1u{return;}
 // This card's own mapped texels, not every other scene source. Each captured
 // source belongs to precisely one card so these writes do not overlap.
 let valid=ws_move_valid(ordinal);
 let count=atlas[ca+1u]*atlas[ca+2u];let texelBase=atlas[ca];let cap=atlas[0];let anyBase=atlas[5]+cap;
 let tr=transforms[ordinal];let at=atlas[7]+ordinal*${WORLD_SURFACE_TRANSFORM_WORDS}u;
 let now=ws_mlinear(tr.objectToWorld);
 let delta=now*ws_linear(at+12u);
 let translation=vec3f(tr.objectToWorld[3],tr.objectToWorld[7],tr.objectToWorld[11]);
 for(var j=lane;j<count;j+=64u){
  let texel=texelBase+j;let item=atlas[anyBase+texel];if item==0u{continue;}
  let ix=item-1u;if ix>=cap{continue;}
  let flags=instances[ordinal].flags;facts[ix].hit.identity.w=flags;
  if !valid{atlas[atlas[5]+texel]=0u;var r=surfaces[ix];r.geometric.w=0.0;r.identity.w=flags;surfaces[ix]=r;continue;}
  let ti=atlas[6]+ix*${WORLD_SURFACE_TRIANGLE_WORDS}u;
  let a=ws_words(ti);let b=ws_words(ti+3u);let c=ws_words(ti+6u);let bary=facts[ix].hit.surface.yz;
  let local=a+(b-a)*bary.x+(c-a)*bary.y;
  var r=surfaces[ix];r.identity.w=flags;r.positionSupport=vec4f(now*local+translation,r.positionSupport.w);
  let geometric=normalize(cross(now*(b-a),now*(c-a)));
  r.geometric=vec4f(select(-geometric,geometric,facts[ix].hit.surface.w>0.5),r.geometric.w);surfaces[ix]=r;
  var m=materials[ix];if m.energy.w>0.0{
   m.normal=vec4f(normalize(delta*m.normal.xyz),m.normal.w);m.glossy=vec4f(normalize(delta*m.glossy.xyz),m.glossy.w);materials[ix]=m;
  }
 }
}
@compute @workgroup_size(64)fn move_transforms(@builtin(global_invocation_id) id:vec3u){
 if id.x>=p.x{return;}let ordinal=moved[id.x];if !ws_move_valid(ordinal){let range=atlas[8]+ordinal*4u;let begin=atlas[range];let count=atlas[range+1u];
  for(var task=begin;task<begin+count;task++){for(var face=0u;face<6u;face++){atlas[ws_card_offset(task*6u+face)+3u]=0u;}}return;}
 let tr=transforms[ordinal];let at=atlas[7]+ordinal*${WORLD_SURFACE_TRANSFORM_WORDS}u;
 for(var k=0u;k<12u;k++){atlas[at+k]=bitcast<u32>(tr.objectToWorld[k]);atlas[at+12u+k]=bitcast<u32>(tr.worldToObject[k]);}
}
`;
