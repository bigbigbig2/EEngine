import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_OFFSETS, GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "../gi/gi_cwbvh8.js";

/** One compact view-independent glass accelerator publication over the actual
 * same-command quantized Core8 scene. No additional geometry representation.
 * Arena header, conservative swept motion bounds, compact ordinal map/list,
 * then 6 vec4u per real glass instance. All capacity misses use Core8. */
export const GLASS_ACCEL_MOTION_CAP = 16;
export const GLASS_ACCEL_OVERLAP_CAP = 8;
export const GLASS_ACCEL_HEADER_VEC4S = 2 + GLASS_ACCEL_MOTION_CAP * 2;
export const GLASS_ACCEL_RECORD_VEC4S = 6;
export function glassAccelLayout(instanceCount:number,glassCount:number){
 const mapWords=Math.ceil(instanceCount/4)*4,listWords=Math.ceil(glassCount/4)*4;
 return {mapByteOffset:GLASS_ACCEL_HEADER_VEC4S*16,listByteOffset:GLASS_ACCEL_HEADER_VEC4S*16+mapWords*4,
   recordsByteOffset:GLASS_ACCEL_HEADER_VEC4S*16+(mapWords+listWords)*4,
   bytes:GLASS_ACCEL_HEADER_VEC4S*16+(mapWords+listWords)*4+glassCount*GLASS_ACCEL_RECORD_VEC4S*16};
}
const GLASS_LAYOUT_WGSL=/* wgsl */`
const GLASS_ACCEL_NONE:u32=0xffffffffu;
const GLASS_ACCEL_MOTION_CAP:u32=${GLASS_ACCEL_MOTION_CAP}u;
const GLASS_ACCEL_OVERLAP_CAP:u32=${GLASS_ACCEL_OVERLAP_CAP}u;
const GLASS_ACCEL_HEADER:u32=${GLASS_ACCEL_HEADER_VEC4S}u;
const GLASS_ACCEL_STRIDE:u32=${GLASS_ACCEL_RECORD_VEC4S}u;
fn glass_accel_record_base()->u32{return GLASS_ACCEL_HEADER+(glass_accel[0].x+3u)/4u+(glass_accel[0].y+3u)/4u;}
fn glass_accel_record(ord:u32)->u32{
 if ord>=glass_accel[0].x{return GLASS_ACCEL_NONE;}
 let at=GLASS_ACCEL_HEADER+(ord>>2u);if at>=arrayLength(&glass_accel){return GLASS_ACCEL_NONE;}
 let i=glass_accel[at][ord&3u];if i>=glass_accel[0].y{return GLASS_ACCEL_NONE;}
 let base=glass_accel_record_base()+i*GLASS_ACCEL_STRIDE;
 if base+5u>=arrayLength(&glass_accel)||glass_accel[base].w!=ord{return GLASS_ACCEL_NONE;}
 return base;
}
fn glass_accel_leaf(ord:u32)->u32{
 if ord>=shi_core_cfg.counts.x{return GLASS_ACCEL_NONE;}
 let leaf=shi_core_meta[shi_core_cfg.offsets0.y+ord*4u+1u];
 if leaf<shi_core_cfg.limits.w||leaf>=2u*shi_core_cfg.limits.w{return GLASS_ACCEL_NONE;}
 let l=shi_load_top(leaf);if l.instance!=ord||(l.occupied&7u)==0u{return GLASS_ACCEL_NONE;}return leaf;
}
fn glass_accel_overlap(aLo:vec3f,aHi:vec3f,bLo:vec3f,bHi:vec3f)->bool{
 let pad=max(vec3f(1e-6),max(max(abs(aLo),abs(aHi)),max(abs(bLo),abs(bHi)))*2e-6);
 return all(aLo<=bHi+pad)&&all(aHi>=bLo-pad);
}
fn glass_accel_box(ro:vec3f,rd:vec3f,lo:vec3f,hi:vec3f,far:f32)->bool{
 let pad=max(vec3f(1e-6),(max(abs(lo),abs(hi))+abs(ro))*2e-6);
 let z=abs(rd)<vec3f(1e-18);if any(z&((ro<lo-pad)|(ro>hi+pad))){return false;}
 let inv=1.0/select(rd,vec3f(1.0),z);let a=(lo-pad-ro)*inv;let b=(hi+pad-ro)*inv;
 let nearv=select(min(a,b),vec3f(-3e38),z);let farv=select(max(a,b),vec3f(3e38),z);
 return max(0.0,max(nearv.x,max(nearv.y,nearv.z)))<=min(far,min(farv.x,min(farv.y,farv.z)));
}
// MotionNonIdentity lives in the hot record; Core8 reads the frozen
// 176B source record. Derive the current actual affine correspondence.
fn glass_accel_previous_moved(ord:u32)->bool{
 let base=shi_core_cfg.offsets0.z+ord*${GPU_INSTANCE_RECORD_STRIDE/4}u+${GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine/4}u;
 let a=bitcast<vec4f>(vec4u(shi_core_meta[base],shi_core_meta[base+1u],shi_core_meta[base+2u],shi_core_meta[base+3u]));
 let b=bitcast<vec4f>(vec4u(shi_core_meta[base+4u],shi_core_meta[base+5u],shi_core_meta[base+6u],shi_core_meta[base+7u]));
 let c=bitcast<vec4f>(vec4u(shi_core_meta[base+8u],shi_core_meta[base+9u],shi_core_meta[base+10u],shi_core_meta[base+11u]));
 return any(a!=vec4f(1.0,0.0,0.0,0.0))||any(b!=vec4f(0.0,1.0,0.0,0.0))||any(c!=vec4f(0.0,0.0,1.0,0.0));
}
fn glass_accel_prev_point(p:vec3f,ord:u32)->vec3f{
 let b=shi_core_cfg.offsets0.z+ord*${GPU_INSTANCE_RECORD_STRIDE/4}u+${GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine/4}u;
 let a=bitcast<vec4f>(vec4u(shi_core_meta[b],shi_core_meta[b+1u],shi_core_meta[b+2u],shi_core_meta[b+3u]));
 let c=bitcast<vec4f>(vec4u(shi_core_meta[b+4u],shi_core_meta[b+5u],shi_core_meta[b+6u],shi_core_meta[b+7u]));
 let d=bitcast<vec4f>(vec4u(shi_core_meta[b+8u],shi_core_meta[b+9u],shi_core_meta[b+10u],shi_core_meta[b+11u]));
 return a.xyz*p.x+c.xyz*p.y+d.xyz*p.z+vec3f(a.w,c.w,d.w);
}
fn glass_accel_finite3(a:vec3f)->bool{return all(abs(a)<vec3f(3.402823e38));}
`;
/** Compiles no actual ray walk. Per-instance cap producer enumerates real
 * outer leaves, directly decodes all retained quantized triangles, proves
 * the paired actual rectangle faces and a non-cap-excluding interior. */
export function glassGeometryAccelWgsl(withWpo=false):string{return /* wgsl */`
${giCwbvh8RefractTraceCore8InlineWgsl(64,1,8,false,withWpo)}
@group(0) @binding(0) var<storage,read_write> glass_accel:array<vec4u>;
${GLASS_LAYOUT_WGSL}
const GLASS_MAX_TRI:u32=128u;
var<workgroup> grefs:array<u32,128>;
var<workgroup> gpos0:array<vec4f,128>;
var<workgroup> gpos1:array<vec4f,128>;
var<workgroup> gpos2:array<vec4f,128>;
var<workgroup> gn:u32;var<workgroup> gvalid:atomic<u32>;var<workgroup> gneed:u32;var<workgroup> gbase:u32;
var<workgroup> motionCount:atomic<u32>;var<workgroup> motionUnknown:atomic<u32>;
fn glass_accel_collect(root:u32)->u32{
 var stack:array<u32,32>;var sp=1u;stack[0]=root;var result=0u;var visited=0u;
 while sp>0u{
   sp--;let node=stack[sp];visited++;
   if node>=arrayLength(&shi_cwbvh8_nodes)||visited>128u{return 0u;}
   let n=shi_cwbvh8_nodes[node];
   for(var k=0u;k<8u;k++){
     let sm=rfr_node_slot_meta(node,k);if sm==0u{continue;}
     let off=sm&31u;
     if (sm&32u)!=0u{
       if sp>=32u{return 0u;}stack[sp]=(n.base_meta.x&0xffffffu)+off;sp++;
     }else if (sm&128u)!=0u{
       // Outer leaf -> actual quantized cluster, even when hot microtrees
       // refine that same cluster. Enumerating decoded original cluster lanes
       // once avoids duplicating the leaf's internal microtree triangles.
       let cluster=(n.base_meta.y&0xffffffu)+off;
       if cluster>=shi_core_cfg.offsets1.w||cluster>=arrayLength(&shi_cwbvh8_leaves){return 0u;}
       let leaf=shi_cwbvh8_leaves[cluster];if leaf.directoryBase>=0x7ffffffdu{return 0u;}
       let a=shi_core_meta_base()+cluster*8u;
       if a+7u>=arrayLength(&shi_core_meta)||(shi_core_meta[a+1u]&0x80000000u)==0u{return 0u;}
       let count=(shi_core_meta[a+2u]>>8u)&255u;
       if count==0u||count>128u||result+count>GLASS_MAX_TRI{return 0u;}
       for(var j=0u;j<count;j++){grefs[result]=(cluster<<7u)|j;result++;}
     }else{return 0u;}
   }
 }
 return result;
}
fn glass_accel_proj(p:vec3f,axis:u32)->vec2f{return vec2f(p[(axis+1u)%3u],p[(axis+2u)%3u]);}
fn glass_accel_tri_face(i:u32,axis:u32,value:f32,epsilon:f32)->bool{
 return max(abs(gpos0[i][axis]-value),max(abs(gpos1[i][axis]-value),abs(gpos2[i][axis]-value)))<=epsilon;
}
fn glass_accel_make_cap(base:u32){
 var low=vec3f(3e38);var high=vec3f(-3e38);
 for(var i=0u;i<gn;i++){low=min(low,min(gpos0[i].xyz,min(gpos1[i].xyz,gpos2[i].xyz)));high=max(high,max(gpos0[i].xyz,max(gpos1[i].xyz,gpos2[i].xyz)));}
 var bestArea=0.0;var bestRefs=vec4u(0u);var bestRect=vec4f(0.0);var bestPlanes=vec2f(0.0);var bestAxis=0u;
 for(var axis=0u;axis<3u;axis++){
   if high[axis]<=low[axis]{continue;}
   var counts=vec2u(0u);var faces=vec4u(0u);var l0=vec2f(3e38);var h0=vec2f(-3e38);var l1=l0;var h1=h0;var insideLow=low[axis];var insideHigh=high[axis];let capTolerance=max(1e-6,max(abs(low[axis]),abs(high[axis]))*4e-6);
   for(var i=0u;i<gn;i++){
     let lo=min(glass_accel_proj(gpos0[i].xyz,axis),min(glass_accel_proj(gpos1[i].xyz,axis),glass_accel_proj(gpos2[i].xyz,axis)));
     let hi=max(glass_accel_proj(gpos0[i].xyz,axis),max(glass_accel_proj(gpos1[i].xyz,axis),glass_accel_proj(gpos2[i].xyz,axis)));
     if glass_accel_tri_face(i,axis,low[axis],capTolerance){if counts.x<2u{faces[counts.x]=i;}counts.x++;l0=min(l0,lo);h0=max(h0,hi);insideLow=max(insideLow,max(gpos0[i][axis],max(gpos1[i][axis],gpos2[i][axis])));}
     if glass_accel_tri_face(i,axis,high[axis],capTolerance){if counts.y<2u{faces[2u+counts.y]=i;}counts.y++;l1=min(l1,lo);h1=max(h1,hi);insideHigh=min(insideHigh,min(gpos0[i][axis],min(gpos1[i][axis],gpos2[i][axis])));}
   }
   // The actual two candidates at each side can be slightly noncoplanar
   // after quantization. Their rectangles are ONLY conservative support
   // domains: actual triangle intersections always establish the hit.
   if any(counts!=vec2u(2u))||insideLow>=insideHigh||faces.x==faces.z||faces.x==faces.w||faces.y==faces.z||faces.y==faces.w{continue;}
   let lo=max(l0,l1);let hi=min(h0,h1);let mid=(lo+hi)*.5;let extent=(hi-lo)*.5;
   let mag=max(max(abs(lo),abs(hi)),vec2f(1.0));let pad=mag*4e-6;
   if any(extent<=pad){continue;}var scale=1.0;
   // Every non-cap projected source triangle box is excluded from this
   // center rectangle. The limiting ratio is a direct 2D AABB separation,
   // so the complete interior is certified in one pass without assuming convexity.
   for(var i=0u;i<gn;i++){
     if any(faces==vec4u(i)){continue;}
     let a=glass_accel_proj(gpos0[i].xyz,axis);let b=glass_accel_proj(gpos1[i].xyz,axis);let c=glass_accel_proj(gpos2[i].xyz,axis);
     let tl=min(a,min(b,c));let th=max(a,max(b,c));
     let distance=max(max(tl-mid,mid-th)-pad,vec2f(0.0))/extent;
     scale=min(scale,max(distance.x,distance.y));
   }
   let inset=extent*scale-pad;let area=4.0*inset.x*inset.y;
   if any(inset<=vec2f(0.0))||area<=bestArea{continue;}
   bestArea=area;bestRefs=vec4u(grefs[faces.x],grefs[faces.y],grefs[faces.z],grefs[faces.w]);
   bestRect=vec4f(mid-inset,mid+inset);bestPlanes=vec2f(insideLow,insideHigh);bestAxis=axis;
 }
 if bestArea>0.0{
   glass_accel[base+1u]=bestRefs;glass_accel[base+2u]=bitcast<vec4u>(bestRect);
   glass_accel[base+3u]=vec4u(bitcast<vec2u>(bestPlanes),bestAxis,1u);
 }
}
fn glass_accel_overlap_list(base:u32,ord:u32)->u32{
 let own=glass_accel_leaf(ord);if own==GLASS_ACCEL_NONE{return GLASS_ACCEL_NONE;}
 let b=shi_load_top(own);if !glass_accel_finite3(b.low)||!glass_accel_finite3(b.high)||any(b.low>b.high){return GLASS_ACCEL_NONE;}
 let leaves=shi_core_cfg.limits.w;var node=1u;var n=0u;var visited=0u;var a=vec4u(0u);var c=vec4u(0u);
 loop{
   if node==0u||node>=leaves*2u||visited>=4096u{return GLASS_ACCEL_NONE;}visited++;
   let other=shi_load_top(node);
   if (other.occupied&7u)!=0u&&glass_accel_overlap(b.low,b.high,other.low,other.high){
     if node<leaves{node*=2u;continue;}
     if other.instance!=ord{
       if n>=GLASS_ACCEL_OVERLAP_CAP{return GLASS_ACCEL_NONE;}
       if n<4u{a[n]=node;}else{c[n-4u]=node;}n++;
     }
   }
   while node>1u&&(node&1u)!=0u{node>>=1u;}
   if node==1u{break;}node++;
 }
 glass_accel[base+4u]=a;glass_accel[base+5u]=c;return n;
}
fn glass_accel_motion(lid:u32){
 if lid==0u{atomicStore(&motionCount,0u);atomicStore(&motionUnknown,0u);}
 workgroupBarrier();
 for(var o=lid;o<shi_core_cfg.limits.x;o+=64u){
   let flags=shi_inst_flags(o);if (flags&${GPU_INSTANCE_FLAGS.Active}u)==0u{continue;}
   if (flags&${GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u{atomicStore(&motionUnknown,1u);continue;}
   let m=shi_core_cfg.offsets0.z+o*${GPU_INSTANCE_RECORD_STRIDE/4}u+${GPU_INSTANCE_RECORD_OFFSETS.motion_flags/4}u;
   if (shi_core_meta[m]&${GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u{atomicStore(&motionUnknown,1u);continue;}
   if !glass_accel_previous_moved(o){continue;}
   let leaf=glass_accel_leaf(o);if leaf==GLASS_ACCEL_NONE{atomicStore(&motionUnknown,1u);continue;}
   let b=shi_load_top(leaf);var lo=b.low;var hi=b.high;
   for(var k=0u;k<8u;k++){
      let c=select(b.low,b.high,vec3u(k&1u,k&2u,k&4u)!=vec3u(0u));let p=glass_accel_prev_point(c,o);lo=min(lo,p);hi=max(hi,p);
   }
   if !glass_accel_finite3(lo)||!glass_accel_finite3(hi){atomicStore(&motionUnknown,1u);continue;}
   let count=atomicAdd(&motionCount,1u);if count>=GLASS_ACCEL_MOTION_CAP{atomicStore(&motionUnknown,1u);continue;}
   glass_accel[2u+count*2u]=vec4u(bitcast<vec3u>(lo),0u);glass_accel[3u+count*2u]=vec4u(bitcast<vec3u>(hi),0u);
 }
 workgroupBarrier();if lid==0u{glass_accel[1]=vec4u(min(atomicLoad(&motionCount),GLASS_ACCEL_MOTION_CAP),atomicLoad(&motionUnknown),0u,0u);}
}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wid:vec3u,@builtin(local_invocation_index) lid:u32){
 let item=wid.x+wid.y*65535u;
 if item==0u{glass_accel_motion(lid);return;}
 if lid==0u{
   gneed=0u;gn=0u;gbase=0u;atomicStore(&gvalid,1u);
   let i=item-1u;
   if i<glass_accel[0].y{
   let list=GLASS_ACCEL_HEADER+(glass_accel[0].x+3u)/4u;let ord=glass_accel[list+(i>>2u)][i&3u];
   let base=glass_accel_record_base()+i*GLASS_ACCEL_STRIDE;
   if base+5u<arrayLength(&glass_accel)&&ord<shi_core_cfg.counts.x{
   gbase=base;let root=shi_inst_root_node(ord);let old=glass_accel[base];
   let flags=shi_inst_flags(ord);let eligible=shi_tr_valid(ord)&&(flags&${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.Transparent}u)==${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.Transparent}u&&
      (flags&${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated}u)==0u&&root<arrayLength(&shi_cwbvh8_nodes);
   gneed=u32(eligible&&(old.x!=root||old.y==0u||old.w!=ord));
   let overlap=glass_accel_overlap_list(base,ord);
   glass_accel[base]=vec4u(root,select(old.y,1u,gneed!=0u||!eligible),overlap,ord);
   if !eligible||gneed!=0u{glass_accel[base+3u]=vec4u(0u);}
   if gneed!=0u{gn=glass_accel_collect(root);}
   }}
 }
 let need=workgroupUniformLoad(&gneed);let count=workgroupUniformLoad(&gn);let base=workgroupUniformLoad(&gbase);
 if need==0u||count==0u{return;}
 for(var k=lid;k<count;k+=64u){
   let packedRef=grefs[k];let t=shi_core_load_cluster_tri(packedRef>>7u,packedRef&127u);
   if !t.valid||!glass_accel_finite3(t.v0)||!glass_accel_finite3(t.v1)||!glass_accel_finite3(t.v2){atomicStore(&gvalid,0u);}
   gpos0[k]=vec4f(t.v0,0.0);gpos1[k]=vec4f(t.v1,0.0);gpos2[k]=vec4f(t.v2,0.0);
 }
 workgroupBarrier();
 if lid==0u&&atomicLoad(&gvalid)!=0u{glass_accel_make_cap(base);}
}
`;}
/** Inline cap/overlap queries. No cap result is generated when the actual
 * addressed geometry or support region is unavailable. */
export const GLASS_ACCEL_READ_WGSL=/* wgsl */`
${GLASS_LAYOUT_WGSL}
fn glass_accel_motion_intersects(ro:vec3f,rd:vec3f,far:f32)->bool{
 if (params.dims_flags.z&64u)==0u||glass_accel[1].y!=0u||glass_accel[1].x>GLASS_ACCEL_MOTION_CAP{return true;}
 for(var i=0u;i<glass_accel[1].x;i++){
   let lo=bitcast<vec3f>(glass_accel[2u+i*2u].xyz);let hi=bitcast<vec3f>(glass_accel[3u+i*2u].xyz);
   if glass_accel_box(ro,rd,lo,hi,far){return true;}
 }
 return false;
}
fn glass_accel_foreign_before(ro:vec3f,rd:vec3f,far:f32,ord:u32)->u32{
 if (params.dims_flags.z&64u)==0u{return GLASS_ACCEL_NONE;}
 let base=glass_accel_record(ord);if base==GLASS_ACCEL_NONE{return GLASS_ACCEL_NONE;}
 let count=glass_accel[base].z;if count>GLASS_ACCEL_OVERLAP_CAP{return GLASS_ACCEL_NONE;}
 let own=glass_accel_leaf(ord);if own==GLASS_ACCEL_NONE{return GLASS_ACCEL_NONE;}
 let b=shi_load_top(own);let end=ro+rd*far;
 // Whole finite segment is in the same actual object AABB, so foreign
 // instances whose AABBs do not overlap it cannot intersect any part.
 if any(min(ro,end)<b.low)||any(max(ro,end)>b.high){return GLASS_ACCEL_NONE;}
 for(var i=0u;i<count;i++){
   let at=select(glass_accel[base+4u][i&3u],glass_accel[base+5u][i&3u],i>=4u);
   if at<shi_core_cfg.limits.w||at>=shi_core_cfg.limits.w*2u{return GLASS_ACCEL_NONE;}
   let q=shi_load_top(at);if (q.occupied&7u)!=0u&&glass_accel_box(ro,rd,q.low,q.high,far){return 1u;}
 }
 return 0u;
}
fn glass_accel_cap_hit(ro:vec3f,rd:vec3f,ord:u32,far:f32)->RfrQueryResult{
 let unknown=rfr_query_without_hit(far,RFR_QUERY_UNRESOLVED);
 if (params.dims_flags.z&64u)==0u{return unknown;}
 let base=glass_accel_record(ord);if base==GLASS_ACCEL_NONE||glass_accel[base+3u].w==0u||glass_accel[base].x!=shi_inst_root_node(ord){return unknown;}
 let r0=vec4f(shi_w2o_elem(ord,0u),shi_w2o_elem(ord,4u),shi_w2o_elem(ord,8u),shi_w2o_elem(ord,3u));
 let r1=vec4f(shi_w2o_elem(ord,1u),shi_w2o_elem(ord,5u),shi_w2o_elem(ord,9u),shi_w2o_elem(ord,7u));
 let r2=vec4f(shi_w2o_elem(ord,2u),shi_w2o_elem(ord,6u),shi_w2o_elem(ord,10u),shi_w2o_elem(ord,11u));
 let o=vec3f(dot(r0.xyz,ro)+r0.w,dot(r1.xyz,ro)+r1.w,dot(r2.xyz,ro)+r2.w);
 let d=vec3f(dot(r0.xyz,rd),dot(r1.xyz,rd),dot(r2.xyz,rd));let data=glass_accel[base+3u];let axis=data.z;
 if axis>=3u||abs(d[axis])<1e-12{return unknown;}
 let lo=bitcast<f32>(data.x);let hi=bitcast<f32>(data.y);
 let rect=bitcast<vec4f>(glass_accel[base+2u]);let a=(axis+1u)%3u;let b=(axis+2u)%3u;
 let p0=vec2f(o[a],o[b]);if any(p0<=rect.xy)||any(p0>=rect.zw){return unknown;}
 let forward=d[axis]>0.0;
 // Strictly between all vertices of both cap sets: the origin-side set
 // cannot be reached by this direction. Otherwise test all four retained
 // actual triangles; no approximation of quantized coplanarity is needed.
 let interior=o[axis]>lo&&o[axis]<hi;let first=select(0u,select(0u,2u,forward),interior);let count=select(4u,2u,interior);
 // Both endpoints are inside the same certified rectangular projection.
 // Use the actual Core8 intersection routine on the two retained triangles,
 // preserving actual barycentrics, normal decode and finite t. No plane hit
 // is published without the real addressed triangle.
 let refs=glass_accel[base+1u];var best=unknown;var bestT=far;
 for(var i=0u;i<count;i++){
   let key=refs[i+first];let cluster=key>>7u;let lane=key&127u;
   let tri=shi_core_load_cluster_tri(cluster,lane);if !tri.valid{return unknown;}
   let h=rfr_intersect_tri(tri.v0,tri.v1-tri.v0,tri.v2-tri.v0,o,d,5e-5,bestT);
   if h.x>0.0&&h.x<bestT{
      let lf=shi_cwbvh8_leaves[cluster];bestT=h.x;best=RfrQueryResult(vec3u(bitcast<u32>(h.x),ord,key),RFR_QUERY_HIT,h.yz,lf.directoryBase,lf.row,lane);
   }
 }
 if best.status!=RFR_QUERY_HIT{return unknown;}
 let end=p0+vec2f(d[a],d[b])*bestT;if any(end<=rect.xy)||any(end>=rect.zw){return unknown;}
 return best;
}
`;
