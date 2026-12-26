import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE} from "../../gpu/GpuInstanceAbi.js";
import {giCwbvh8RefractTraceCore8InlineWgsl} from "./gi_cwbvh8.js";
import {giMissingLeafFeedbackWgsl} from "./gi_missing_leaf_feedback.js";
import {GI_SECONDARY_MATERIAL_WGSL} from "./gi_scene_material.js";
import {GI_SCENE_RAY_WGSL} from "./gi_scene_query.js";
import {giForwardPathWgsl} from "./gi_forward_incident.js";

/** Sparse-by-lane exterior witness. Only an actual exact boundary-free path
 * from outside all certified solid bounds can rescue an ambiguous origin.
 * A closed interior or a point on even an open interface remains unknown. */
export function giSecondaryExteriorVacuumWgsl(medium:boolean,withWpo:boolean):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(true,medium)}
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(32,1,undefined,false,withWpo),false)}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
@group(0) @binding(0) var<storage,read_write> paths:array<FgiPath>;
@group(0) @binding(1) var<storage,read> origins:array<vec4f>;
@group(0) @binding(2) var<storage,read> bounds:array<vec4f>;
@group(0) @binding(3) var<uniform> actual:vec4u;
@group(0) @binding(4) var<uniform> wave:vec4u;
fn exterior_status(start:vec3f,d:vec3f,t:f32,lid:u32)->u32{
 // Transparent is a conservative superset of every solid boundary. No
 // requireRefractive (>0.01 filter), castsShadow or camera-ray substitution.
 if !(t>0.0001&&t<1.0e20){return RFR_QUERY_UNRESOLVED;}
 return rfr_trace_with_alpha_candidate(start,d,0.0,t,4u,0xffffffffu,false,true,false,lid,vec3u(0)).status;
}
// Actual f32 world geometry (same affine expression as the query's
// WPO base transform). Numerical guard bounds arithmetic on these represented
// points, not a fitted geometric tolerance.
fn solid_affine(ord:u32,word:u32)->vec4f{
 let base=shi_core_cfg.offsets0.z+ord*${GPU_INSTANCE_RECORD_STRIDE/4}u+word;
 return bitcast<vec4f>(vec4u(shi_core_meta[base],shi_core_meta[base+1u],shi_core_meta[base+2u],shi_core_meta[base+3u]));
}
fn solid_world(ord:u32,v:vec3f)->vec3f{
 let a=solid_affine(ord,${O.current_affine/4}u);let b=solid_affine(ord,${O.current_affine/4+4}u);
 let c=solid_affine(ord,${O.current_affine/4+8}u);
 return a.xyz*v.x+b.xyz*v.y+c.xyz*v.z+vec3f(a.w,b.w,c.w);
}
fn abs_cross(a:vec3f,b:vec3f)->vec3f{return a.yzx*b.zxy+a.zxy*b.yzx;}
fn solid_point_behind(ord:u32,tri:GiCwbvh8Tri,p:vec3f,mirror:bool)->bool{
 let a=solid_world(ord,vec3f(tri.v0x,tri.v0y,tri.v0z));
 let b=solid_world(ord,vec3f(tri.v1x,tri.v1y,tri.v1z));
 let c=solid_world(ord,vec3f(tri.v2x,tri.v2y,tri.v2z));
 let e=b-a;let f=c-a;let q=p-a;
 let n=select(cross(e,f),-cross(e,f),mirror);
 // Conservative gamma bound for one subtract, cross and dot on represented
 // coordinates; tiny covers subnormal underflow. Do not classify on a plane.
 let gamma=0.00000095367431640625;let tiny=1.0e-36;
 let ae=abs(e);let af=abs(f);let aq=abs(q);
 let de=ae*gamma+vec3f(tiny);let df=af*gamma+vec3f(tiny);let dq=aq*gamma+vec3f(tiny);
 let dn=abs_cross(ae,df)+abs_cross(de,af)+abs_cross(de,df)+gamma*abs_cross(ae,af)+vec3f(tiny);
 let bound=dot(abs(n),dq)+dot(dn,aq+dq)+gamma*dot(abs(n),aq)+tiny;
 let signed=dot(n,q);
 return all(abs(n)<vec3f(1.0e20))&&bound>=0.0&&signed < -bound;
}
fn solid_inside(p:vec3f,boxIndex:u32,h:vec4u,lid:u32)->GiPathMedium{
 var unknown:GiPathMedium;
 var at=1u+h.x*2u;
 for(var j=0u;j<h.w;j++){
  if at+3u>arrayLength(&bounds){return unknown;}
  let id=bitcast<vec4u>(bounds[at]);let desc=bitcast<vec4u>(bounds[at+1u]);let optics=bounds[at+2u];
  if desc.y==0u||desc.y>arrayLength(&bounds)-at-3u{return unknown;}
  let base=at+3u;at=base+desc.y;
  if desc.w!=boxIndex{continue;}
  let ord=id.x;if ord>=shi_core_cfg.counts.x||desc.z<4u||desc.z>256u{return unknown;}
  let flags=shi_inst_flags(ord);
  if (flags&${F.Active|F.Transparent|F.VirtualGeometry}u)!=${F.Active|F.Transparent|F.VirtualGeometry}u||
     (flags&${F.AlphaTested|F.WindAnimated|F.GeometryPending|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor}u)!=0u||
     shi_inst_mat_slot(ord)!=id.y||id.y>=shi_optics_count(){return unknown;}
  let row=shi_core_cfg.offsets0.z+ord*${GPU_INSTANCE_RECORD_STRIDE/4}u;
  if shi_core_meta[row+${O.product_table_slot/4}u]!=id.z||shi_core_meta[row+${O.geometry_generation/4}u]!=id.w||
     shi_core_meta[row+${O.geometry_record_index/4}u]!=desc.x{return unknown;}
  let source=shi_load_optics(id.y);
  if any(bitcast<vec4u>(source.sigmaAIor)!=bitcast<vec4u>(optics))||
    !fgi_rgb_valid(optics.rgb)||!(optics.w>=1.0&&optics.w<100.0){return unknown;}
  let mirror=(flags&${F.MirrorHandedness}u)!=0u;
  var count=0u;
  for(var k=0u;k<desc.y;k++){
   let range=bitcast<vec4u>(bounds[base+k]);
   if range.x>=arrayLength(&shi_cwbvh8_tris)||range.y==0u||range.y>arrayLength(&shi_cwbvh8_tris)-range.x||range.y>desc.z-count{return unknown;}
   count+=range.y;
   for(var t=0u;t<range.y;t++){if !solid_point_behind(ord,shi_cwbvh8_tris[range.x+t],p,mirror){return unknown;}}
  }
  if count!=desc.z{return unknown;}
  // Every retained face is behind the strict point witness. Check an actual
  // non-grazing exit on this one physical source, then no second crossing.
  // This avoids inferring volume from a lone back face or from a name/AABB.
  let lo=bounds[1u+2u*boxIndex].xyz;let hi=bounds[2u+2u*boxIndex].xyz;
  var tried=0u;
  for(var attempt=0u;attempt<6u;attempt++){
   var face=6u;var best=-1.0;
   for(var f=0u;f<6u;f++){if (tried&(1u<<f))==0u{let axis=f>>1u;
    let span=select(p[axis]-lo[axis],hi[axis]-p[axis],(f&1u)!=0u);
    if span>best{best=span;face=f;}}}
   if face>=6u||best<=0.0001{return unknown;}tried|=1u<<face;
   var d=vec3f(0);d[face>>1u]=select(-1.0,1.0,(face&1u)!=0u);
   let tmax=best+max(0.001,abs(best)*0.000001);
   let exit=rfr_trace_with_alpha_candidate(p,d,0.0,tmax,4u,ord,false,false,false,lid,vec3u(0));
   if exit.status==RFR_QUERY_UNRESOLVED||exit.status==RFR_QUERY_ALPHA{return unknown;}
   if exit.status!=RFR_QUERY_HIT{continue;}
   let hit=rfr_decode_compact_hit(rfr_pack_compact(exit,tmax),d);
   if !hit.hit||!(dot(hit.worldGeomNormal,d)>0.000001){continue;}
   let after=rfr_trace_with_alpha_candidate(p,d,0.0,tmax,4u,ord,false,false,false,lid,exit.key);
   if after.status==RFR_QUERY_UNRESOLVED||after.status==RFR_QUERY_ALPHA{return unknown;}
   if after.status!=RFR_QUERY_MISS{continue;}
   var state = gi_medium_vacuum(wave.z);
   state.header.x = 1u;
   state.boundaries[0] = GiMediumBoundary(
     gi_medium_volume_identity(id.x, GI_MEDIUM_DEFAULT_VOLUME_ID, id.z, id.w),
     optics
   );
   return state;
  }
  return unknown;
 }
 return unknown;
}
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 let i=id.x;if i>=actual.w||i>=wave.y||i>=arrayLength(&paths)||i>=arrayLength(&origins){return;}
 if gi_medium_valid(paths[i].medium,wave.z)||(wave.w&768u)!=0u||origins[i].w!=1.0||arrayLength(&bounds)==0u{return;}
 let p=origins[i].xyz;let h=bitcast<vec4u>(bounds[0]);
 if h.y!=1u||h.z!=wave.z||h.x==0u||h.x>(arrayLength(&bounds)-1u)/2u||!all(abs(p)<vec3f(1.0e18)){return;}
 var lo=vec3f(1.0e20);var hi=vec3f(-1.0e20);var ambiguous=false;var ambiguousCount=0u;var boxIndex=0u;
 for(var j=0u;j<h.x;j++){
   let a=bounds[1u+2u*j].xyz;let b=bounds[2u+2u*j].xyz;
   if !all(a<=b)||!all(abs(a)<vec3f(1.0e18))||!all(abs(b)<vec3f(1.0e18)){return;}
   if (all(p>=a)&&all(p<=b)){ambiguous=true;ambiguousCount+=1u;boxIndex=j;}lo=min(lo,a);hi=max(hi,b);
 }
 if !ambiguous{return;}
 if ambiguousCount==1u&&h.w>0u{
   let inside=solid_inside(p,boxIndex,h,lid);
   if gi_medium_valid(inside,wave.z){paths[i].medium=inside;return;}
 }
 // Multiple overlapping ambiguous sources require an ordered actual stack;
 // no per-source AABB or guessed relative-medium order is accepted here.
 // Scale-relative roundoff guard plus minimal clearance over rfr_trace's 5e-5
 // near clamp so near-glass opaque points (> 30 um clear) are not falsely cut.
 let magnitude = max(max(abs(p), abs(lo)), abs(hi));
 let scaleGuard = magnitude * vec3f(0.00000095367431640625);
 let startPad = max(vec3f(0.0001), scaleGuard * 2.0);
 let witnessPost = max(vec3f(0.00002), scaleGuard);
 let orthoHalf = max(vec3f(0.00008), scaleGuard * 2.0 + vec3f(0.00005));
 let orthoPost = max(vec3f(0.00003), scaleGuard);
 var tried = 0u;
 var witnessAxis = 3u;
 for (var k = 0u; k < 6u; k++) {
   var face = 6u;
   var best = 1.0e20;
   for (var j = 0u; j < 6u; j++) {
     if ((tried & (1u << j)) != 0u) {
       continue;
     }
     let axis = j >> 1u;
     let cost = select(p[axis] - lo[axis], hi[axis] - p[axis], (j & 1u) != 0u);
     if (cost < best) {
       best = cost;
       face = j;
     }
   }
   if (face >= 6u) {
     return;
   }
   tried |= 1u << face;
   let axis = face >> 1u;
   let high = (face & 1u) != 0u;
   var d = vec3f(0.0);
   d[axis] = select(1.0, -1.0, high);
   var start = p;
   start[axis] = select(lo[axis] - startPad[axis], hi[axis] + startPad[axis], high);
   if (!select(start[axis] < lo[axis], start[axis] > hi[axis], high)) {
     return;
   }
   let dist = abs(p[axis] - start[axis]) + witnessPost[axis];
   let status = exterior_status(start, d, dist, lid);
   if (status == RFR_QUERY_MISS) {
     witnessAxis = axis;
     break;
   }
   if (status != RFR_QUERY_HIT) {
     return;
   }
 }
 if (witnessAxis >= 3u) {
   return;
 }
 // A ray tangent to an open or closed boundary is not a point-membership
 // witness. The exterior ray certifies its axis; the two orthogonal micro-spans
 // straddle p across [p - (orthoHalf - 5e-5), p + orthoPost] to guard any
 // nondegenerate triangle containing p without probing into adjacent panels.
 for (var axis = 0u; axis < 3u; axis++) {
   if (axis == witnessAxis) {
     continue;
   }
   var d = vec3f(0.0);
   d[axis] = 1.0;
   var start = p;
   start[axis] -= orthoHalf[axis];
   let end = p[axis] + orthoPost[axis];
   if (!(start[axis] < p[axis] && end > p[axis])) {
     return;
   }
   if (exterior_status(start, d, end - start[axis], lid) != RFR_QUERY_MISS) {
     return;
   }
 }
 paths[i].medium = gi_medium_vacuum(wave.z);
}
`;}
