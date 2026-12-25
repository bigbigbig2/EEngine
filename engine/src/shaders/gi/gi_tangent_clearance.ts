import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";

/** R5.05 narrow, exact-domain clearance certificate for a current source lease.
 * The proof is re-evaluated from immutable same-command BLAS/TLAS records;
 * neither a sampled depth plane nor previous-frame certificate is accepted.
 * A root disjoint from the whole biased tangent segment proves every instance
 * is clear. A capped stackless TLAS heap walk skips only conservatively
 * disjoint subtrees; every potentially intersecting other leaf falls back.
 * Only a single triangle or connected convex two-triangle source patch may
 * use this fast path. All uncertainty returns false, retaining the exact ray.
 */
export function giTangentClearanceWgsl(core:boolean):string {
 const disallow=GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.DoubleSided|GPU_INSTANCE_FLAGS.Transparent|
  GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.HasImpostor|
  GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.MirrorHandedness|GPU_INSTANCE_FLAGS.MotionInvalid|
  GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.NonUniformScale;
 return /* wgsl */ `
fn gi_cert_top(index:u32)->GiTopNode { return ${core?'shi_load_top(index)':'shi_top[index]'}; }
fn gi_cert_disjoint(node:GiTopNode,lo:vec3f,hi:vec3f)->bool {
 if node.occupied==0u {return true;}
 if !all(node.low <= node.high) || !all(abs(node.low)<vec3f(1e25)) || !all(abs(node.high)<vec3f(1e25)) {return false;}
 // More conservative than the ordinary exact ray-box expansion. Include
 // error on both the query segment and the published world bounds.
 let pad=(max(max(abs(node.low),abs(node.high)),max(max(abs(lo),abs(hi)),vec3f(1.0)))*2.0e-5)+vec3f(2.0e-4);
 return any(hi+pad < node.low) || any(lo-pad > node.high);
}
fn gi_cert_triangle(index:u32)->mat3x3f {
 let t=shi_cwbvh8_tris[index];return mat3x3f(vec3f(t.v0x,t.v0y,t.v0z),vec3f(t.v1x,t.v1y,t.v1z),vec3f(t.v2x,t.v2y,t.v2z));
}
fn gi_cert_orient(a:vec3f,b:vec3f,c:vec3f,axis:u32)->f32{return cross(b-a,c-a)[axis];}
fn gi_cert_opposite(a:f32,b:f32,eps:f32)->bool {return (a>eps && b < -eps) || (b>eps && a < -eps);}
fn gi_cert_patch(root:u32,orig:u32,plane:ptr<function,vec3f>)->bool {
 if root>=arrayLength(&shi_cwbvh8_nodes){return false;}
 let r=shi_cwbvh8_nodes[root];
 var triangles=array<u32,2>(0u,0u);var count=0u;
 for(var slot=0u;slot<8u;slot++){
   let word=select(r.base_meta.z,r.base_meta.w,slot>=4u);
   let m=(word>>((slot&3u)*8u))&255u;
   if m==0u {continue;}
   if (m&0xe0u)!=0x80u {return false;} // only actual terminal leaf slots
   let li=(r.base_meta.y&0x00ffffffu)+(m&31u);
   if li>=arrayLength(&shi_cwbvh8_leaves){return false;}
   let leaf=shi_cwbvh8_leaves[li];
   if leaf.triCount==0u || leaf.triCount>2u || count+leaf.triCount>2u ||
       leaf.firstTri>=arrayLength(&shi_cwbvh8_tris) || leaf.triCount>arrayLength(&shi_cwbvh8_tris)-leaf.firstTri {return false;}
   for(var k=0u;k<leaf.triCount;k++){triangles[count]=leaf.firstTri+k;count++;}
 }
 if count==0u{return false;}
 let a=gi_cert_triangle(triangles[0]);
 if !all(abs(a[0])<vec3f(1e6))||!all(abs(a[1])<vec3f(1e6))||!all(abs(a[2])<vec3f(1e6)){return false;}
 var axis=3u;
 for(var k=0u;k<3u;k++){if a[0][k]==a[1][k] && a[1][k]==a[2][k]{if axis!=3u{return false;}axis=k;}}
 if axis==3u{return false;}
 let aArea=gi_cert_orient(a[0],a[1],a[2],axis);
 let aScale=max(length(a[1]-a[0]),max(length(a[2]-a[0]),length(a[2]-a[1])));
 if !(abs(aArea)>aScale*aScale*1e-5 && aScale>1e-6){return false;}
 var found=(${core?'shi_core_meta[shi_core_cfg.offsets1.z+triangles[0]]':'shi_cwbvh8_tri_orig[triangles[0]]'}>>7u)==orig;
 if count==1u{if found{*plane=vec3f(f32(axis),a[0][axis],sign(aArea));}return found;}
 if triangles[0]==triangles[1]{return false;}
 let b=gi_cert_triangle(triangles[1]);
 if !all(abs(b[0])<vec3f(1e6))||!all(abs(b[1])<vec3f(1e6))||!all(abs(b[2])<vec3f(1e6)){return false;}
 if b[0][axis]!=a[0][axis]||b[1][axis]!=a[0][axis]||b[2][axis]!=a[0][axis]{return false;}
 found=found||(${core?'shi_core_meta[shi_core_cfg.offsets1.z+triangles[1]]':'shi_cwbvh8_tri_orig[triangles[1]]'}>>7u)==orig;
 if !found{return false;}
 let bArea=gi_cert_orient(b[0],b[1],b[2],axis);
 let bScale=max(length(b[1]-b[0]),max(length(b[2]-b[0]),length(b[2]-b[1])));
 let eps=max(aScale*aScale,bScale*bScale)*1e-5;
 if !(abs(aArea)>eps && abs(bArea)>eps && sign(aArea)==sign(bArea)){return false;}
 var sharedVerts=array<vec3f,2>(vec3f(0.0),vec3f(0.0));var n=0u;
 var outerA=vec3f(0.0);var outerB=vec3f(0.0);var outA=0u;var outB=0u;
 for(var i=0u;i<3u;i++){
   var matched=false;for(var j=0u;j<3u;j++){if all(a[i]==b[j]){matched=true;}}
   if matched {if n>=2u{return false;}sharedVerts[n]=a[i];n++;}else{outerA=a[i];outA++;}
 }
 for(var i=0u;i<3u;i++){
   var matched=false;for(var j=0u;j<3u;j++){if all(b[i]==a[j]){matched=true;}}
   if !matched {outerB=b[i];outB++;}
 }
 if n!=2u||outA!=1u||outB!=1u{return false;}
 // Strictly crossing diagonals plus shared edge and consistent winding
 // establish a convex, connected, same-side two-triangle planar face.
 let convex=gi_cert_opposite(gi_cert_orient(sharedVerts[0],sharedVerts[1],outerA,axis),gi_cert_orient(sharedVerts[0],sharedVerts[1],outerB,axis),eps)&&
   gi_cert_opposite(gi_cert_orient(outerA,outerB,sharedVerts[0],axis),gi_cert_orient(outerA,outerB,sharedVerts[1],axis),eps);
 if convex{*plane=vec3f(f32(axis),a[0][axis],sign(aArea));}return convex;
}
// The same actual affine used by rfr_trace_ray. Only a certified whole
// instance plane can ignore its AABB, and only when the complete biased
// ray interval is strictly separated on its actual authored front side.
fn gi_cert_self_separated(ord:u32,plane:vec3f,origin:vec3f,direction:vec3f,far:f32)->bool {
 let axis=u32(plane.x);
 if axis>=3u{return false;}
 let row=vec4f(${core?'shi_w2o_elem(ord,axis),shi_w2o_elem(ord,axis+4u),shi_w2o_elem(ord,axis+8u),shi_w2o_elem(ord,axis*4u+3u)':'shi_transforms[ord].worldToObject[axis],shi_transforms[ord].worldToObject[axis+4u],shi_transforms[ord].worldToObject[axis+8u],shi_transforms[ord].worldToObject[axis*4u+3u]'});
 if !all(abs(row)<vec4f(1e20)){return false;}
 let localStart=dot(row.xyz,origin)+row.w;
 let localSlope=dot(row.xyz,direction);
 let localEnd=localStart+localSlope*far;
 let absTerms=dot(abs(row.xyz),abs(origin))+abs(row.w)+abs(plane.y)+far*dot(abs(row.xyz),abs(direction));
 // Outward error enlargement of the full affine+ray endpoint calculation;
 // never use an unscaled world epsilon or assume the segment is tangent.
 let pad=max(absTerms,1.0)*2.0e-5+2.0e-4;
 if !(absTerms<1e25){return false;}
 return (localStart-plane.y)*plane.z>pad && (localEnd-plane.y)*plane.z>pad;
}
// Next node after a complete binary heap subtree. Removing trailing right
// edges climbs to the first unvisited right sibling, or zero (entire tree).
fn gi_cert_next_subtree(index:u32)->u32 {
 let ancestor=index>>countTrailingZeros(~index);
 return select(ancestor+1u,0u,ancestor==0u);
}
fn gi_tangent_clear_certificate(hit:GiCwbvh8RefractHit,origin:vec3f,direction:vec3f,far:f32)->bool {
 let limits=${core?'shi_core_cfg.limits':'shi_limits'};
 if !hit.hit||!hit.frontFacing||hit.ordinal>=limits.x||!(far>0.0)||!(far<1e4){return false;}
 let flags=${core?'shi_inst_flags(hit.ordinal)':'shi_instances[hit.ordinal].flags'};
 if (flags&${disallow}u)!=0u || (flags&${GPU_INSTANCE_FLAGS.Active}u)==0u{return false;}
 ${core?'if !shi_tr_valid(hit.ordinal){return false;}':'let tr=shi_transforms[hit.ordinal].shardGenerationMaskFlags;if tr[2]==0u||(tr[3]&0x80000000u)!=0u{return false;}'}
 let end=origin+direction*far;
 if !all(abs(origin)<vec3f(1e20))||!all(abs(end)<vec3f(1e20)){return false;}
 let lo=min(origin,end);let hi=max(origin,end);
 // Cheap source eligibility first: most complex BLAS roots fail before
 // even one TLAS visit. Whole original patch, not a local normal guess.
 let root=${core?'shi_inst_root_node(hit.ordinal)':'shi_instance_cwbvh[hit.ordinal].x'};
 var plane=vec3f(0.0);
 if !gi_cert_patch(root,hit.origTriIdx,&plane){return false;}
 // Includes the whole original [0,tMax] segment, which is larger than
 // the exact query's [.0005,tMax] interval, and all geometry classes.
 let leafCount=limits.w;
 if leafCount==0u || leafCount>=0x40000000u || (leafCount&(leafCount-1u))!=0u{return false;}
 var nodeIndex=1u;
 for(var visit=0u;visit<64u;visit++){
   if nodeIndex==0u{return true;}
   if nodeIndex>=leafCount*2u{return false;}
   let node=gi_cert_top(nodeIndex);
   if gi_cert_disjoint(node,lo,hi){nodeIndex=gi_cert_next_subtree(nodeIndex);continue;}
   if nodeIndex<leafCount{nodeIndex*=2u;continue;}
   // A potentially intersecting other instance, invalid/missing bounds,
   // or non-separated self interval requires the original exact ray.
   if node.instance!=hit.ordinal || !all(node.low<=node.high) ||
      !all(abs(node.low)<vec3f(1e25)) || !all(abs(node.high)<vec3f(1e25)) ||
      !gi_cert_self_separated(hit.ordinal,plane,origin,direction,far){return false;}
   nodeIndex=gi_cert_next_subtree(nodeIndex);
 }
 return nodeIndex==0u; // only complete proof; budget exhaustion falls back
}
`;
}
