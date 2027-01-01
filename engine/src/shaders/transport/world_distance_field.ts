import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_WATERTIGHT_WGSL } from "../gi/gi_watertight.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";

export const WORLD_DISTANCE_HIT_BYTES=48;
export const WORLD_DISTANCE_WORKGROUP=64;
export const WORLD_DISTANCE_SHADOW_BIT=0x80000000;
/** The candidate is a genuine locally competed triangle, not a distance-field surface. */
export const WORLD_DISTANCE_GEOMETRIC_BIT=0x20000000;
export const WORLD_DISTANCE_UNKNOWN_REASON=Object.freeze({asset:1,unresolved:2,dynamic:3,flat:4,invalid:5,exhaustion:6,competition:7,mask:8,capacity:9});
export const WORLD_DISTANCE_HIT_WGSL=`
struct WorldDistanceHit{pointT:vec4f,normalScale:vec4f,identity:vec4u}
`;
export const WORLD_UNION_HEADER_WORDS=32;
export const WORLD_UNION_TRIANGLE_BYTES=64;
export const WORLD_UNION_BRICK_WIDTH=4;

/** Scene-level conservative sparse bricks, adapted from AMD FidelityFX SDK
 * Brixelizer v1.1.4 (MIT, Copyright AMD 2024): cascade_ops.h reference
 * generation/brick allocation and trace_ops.h empty-space hierarchy.
 * Unlike its approximate R8 surface locator, EEngine's lower distance is
 * the exact separable squared Euclidean distance to occupied coarse brick
 * centres, minus their enclosing radius. Occupied fine cells refer to the
 * actual retained world triangles; no per-instance SDF query or artificial
 * surface is needed. Grid resolution changes cost, not geometry support.
 */
const UNION_COMMON=`
const BAD:u32=0xffffffffu;
const FAR:f32=3.0e30;
const GRID_HEAD:u32=32u;
const BRICK_WIDTH:u32=4u;
const BRICK_CELLS:u32=64u;
const DIST_INF:u32=0x3fffffffu;
struct UnionTriangle { a:vec4f,b:vec4f,c:vec4f,identity:vec4u } // ordinal, source cluster, original primitive, flags
fn union_finite(v:vec3f)->bool{return all(abs(v)<vec3f(FAR));}
fn gi_leaf_finite(v:f32)->bool{return (bitcast<u32>(v)&0x7f800000u)!=0x7f800000u;}
fn union_order(v:f32)->u32{let x=bitcast<u32>(v);return x^select(0x80000000u,0xffffffffu,(x&0x80000000u)!=0u);}
fn union_unorder(v:u32)->f32{return bitcast<f32>(v^select(0xffffffffu,0x80000000u,(v&0x80000000u)!=0u));}
fn union_index(v:vec3u,n:u32)->u32{return v.x+n*(v.y+n*v.z);}
fn union_coord(i:u32,n:u32)->vec3u{return vec3u(i%n,(i/n)%n,i/(n*n));}
fn union_box(o:vec3f,d:vec3f,lo:vec3f,hi:vec3f,span:vec2f)->vec2f{
 let pad=max(vec3f(1e-6),max(abs(lo),abs(hi))*2e-6+abs(o)*2e-6);
 let a0=lo-pad;let a1=hi+pad;let zero=d==vec3f(0.);
 if any(zero&((o<a0)|(o>a1))){return vec2f(1.,0.);}
 let inv=1./select(d,vec3f(1.),zero);let a=(a0-o)*inv;let b=(a1-o)*inv;
 let n=select(min(a,b),vec3f(-FAR),zero);let f=select(max(a,b),vec3f(FAR),zero);
 return vec2f(max(span.x,max(n.x,max(n.y,n.z))),min(span.y,min(f.x,min(f.y,f.z))));
}
fn union_triangle_bounds(t:UnionTriangle)->mat2x3f{
 return mat2x3f(min(t.a.xyz,min(t.b.xyz,t.c.xyz)),max(t.a.xyz,max(t.b.xyz,t.c.xyz)));
}
`;
/** One decode of each true retained triangle when this static/dynamic shard
 * changes. The source directory and all quantized vertices are authoritative. */
export function worldUnionDecodeWgsl(bankCount:number):string{return `
${UNION_COMMON}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${residentGeometryBanks(0,0,bankCount)}
@group(0) @binding(4) var<storage,read> dirs:array<u32>;
@group(0) @binding(5) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> tasks:array<u32>;
@group(0) @binding(8) var<storage,read_write> triangles:array<UnionTriangle>;
@group(0) @binding(9) var<storage,read_write> arena:array<atomic<u32>>;
const FORMAT_ADDRESS:u32=0x80000000u;
var<private> gBank:u32;var<private> gFormat:u32;
fn geometry_v5_word(word:u32)->u32{
 if word>=FORMAT_ADDRESS>>2u{return dirs[gFormat+word-(FORMAT_ADDRESS>>2u)];}
 return resident_bank_word(gBank,word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
fn union_affine(m:array<f32,12>,p:vec3f)->vec3f{
 return vec3f(m[0],m[1],m[2])*p.x+vec3f(m[4],m[5],m[6])*p.y+vec3f(m[8],m[9],m[10])*p.z+vec3f(m[3],m[7],m[11]);
}
fn union_indices(bank:u32,triBase:u32,primitive:u32)->vec3u{
 let w=resident_bank_word(bank,triBase+primitive);let a=w&255u;let b=(w>>8u)&255u;let c=(w>>16u)&255u;let rot=(w>>24u)&3u;
 if rot==1u{return vec3u(c,a,b);}if rot==2u{return vec3u(b,c,a);}return vec3u(a,b,c);
}
@compute @workgroup_size(128)fn decode(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let j=group.x+group.y*groups.x;let at=j*6u;
 if j>=atomicLoad(&arena[19u])||at+5u>=arrayLength(&tasks){return;}
 let ordinal=tasks[at];let dir=tasks[at+1u];let row=tasks[at+2u];let count=tasks[at+3u];let first=tasks[at+4u];let cluster=tasks[at+5u];
 if lane>=count{return;}let dst=first+lane;let r=dir+8u+row*28u;
 if dst>=arrayLength(&triangles)||r+27u>=arrayLength(&dirs)||ordinal>=arrayLength(&instances)||ordinal>=arrayLength(&transforms){atomicOr(&arena[4u],1u);return;}
 let inst=instances[ordinal];let transform=transforms[ordinal];
 if (transform.shardGenerationMaskFlags[3]&0x80000000u)!=0u{atomicOr(&arena[4u],1u);return;}
 gBank=dirs[r+20u];gFormat=r+24u;if gBank>=${bankCount}u{atomicOr(&arena[4u],1u);return;}
 let base=dirs[r+21u];let payload=dirs[r+22u];let mo=${OEGPACK_V4_GROUP_HEADER_BYTES}u+dirs[r+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if mo+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>payload{atomicOr(&arena[4u],1u);return;}
 let meshlet=geometry_v5_meshlet_header(base+mo);let format=geometry_v5_format(FORMAT_ADDRESS);
 if lane>=meshlet.triangle_count{atomicOr(&arena[4u],1u);return;}
 let c=union_indices(gBank,(base+meshlet.triangle_byte_offset)>>2u,lane);
 if any(c>=vec3u(meshlet.vertex_count)){atomicOr(&arena[4u],1u);return;}
 let vertex=base+meshlet.vertex_byte_offset;
 let a=union_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,c.x));
 let b=union_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,c.y));
 let c2=union_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,c.z));
 let remap=dir+dirs[r+18u]+lane;
 if remap>=arrayLength(&dirs)||!union_finite(a)||!union_finite(b)||!union_finite(c2){atomicOr(&arena[4u],1u);return;}
 let t=UnionTriangle(vec4f(a,1.0),vec4f(b,0.0),vec4f(c2,0.0),vec4u(ordinal,cluster,dirs[remap],inst.flags));
 triangles[dst]=t;let box=union_triangle_bounds(t);
 for(var k=0u;k<3u;k++){atomicMin(&arena[8u+k],union_order(box[0][k]));atomicMax(&arena[11u+k],union_order(box[1][k]));}
}
`;}
/** Allocation, conservative voxel reference emission, and exact coarse EDT.
 * The complete reference list is stored; no fixed per-voxel candidate cap.
 * A resource overflow invalidates this shard instead of silently dropping geometry.
 * Header: grid fine N, allocated brick cap, ref cap, triangle count,
 * error, actual bricks, actual refs, valid, ordered scene bounds [8..13],
 * grid min [14..16], h[17], coarse cells[18], tasks[19],
 * offsets head[20], refs[21], EDT A[22], EDT B[23].
 */
export const WORLD_UNION_BUILD_WGSL=`
${UNION_COMMON}
@group(0) @binding(0) var<storage,read_write> arena:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read> triangles:array<UnionTriangle>;
fn load(i:u32)->u32{return atomicLoad(&arena[i]);}
fn ulo()->vec3f{return bitcast<vec3f>(vec3u(load(14u),load(15u),load(16u)));}
fn uh()->f32{return bitcast<f32>(load(17u));}
fn range(t:UnionTriangle,span:f32,n:u32)->array<vec3u,2>{
 let b=union_triangle_bounds(t);let low=ulo();let eps=vec3f(1e-5*span)+max(abs(b[0]),abs(b[1]))*4e-6;
 let lo=vec3u(clamp(floor((b[0]-eps-low)/span),vec3f(0.),vec3f(f32(n-1u))));
 let hi=vec3u(clamp(floor((b[1]+eps-low)/span),vec3f(0.),vec3f(f32(n-1u))));
 return array<vec3u,2>(lo,hi);
}
@compute @workgroup_size(1)fn domain(){
 if load(3u)==0u{atomicStore(&arena[7u],1u);return;}
 let lo=vec3f(union_unorder(load(8u)),union_unorder(load(9u)),union_unorder(load(10u)));
 let hi=vec3f(union_unorder(load(11u)),union_unorder(load(12u)),union_unorder(load(13u)));
 if load(4u)!=0u||!union_finite(lo)||!union_finite(hi)||any(hi<lo){atomicOr(&arena[4u],1u);return;}
 let extent=hi-lo;let h=max(max(extent.x,max(extent.y,extent.z))/f32(load(0u)-4u),1e-5);
 let origin=lo-vec3f(2.0*h);let u=bitcast<vec3u>(origin);
 for(var k=0u;k<3u;k++){atomicStore(&arena[14u+k],u[k]);}
 atomicStore(&arena[17u],bitcast<u32>(h));atomicStore(&arena[7u],1u);
}
@compute @workgroup_size(64)fn mark(@builtin(global_invocation_id) id:vec3u,@builtin(num_workgroups) groups:vec3u){
 let i=id.x+id.y*groups.x*64u;if i>=load(3u)||load(7u)==0u||load(4u)!=0u{return;}
 let t=triangles[i];if t.a.w!=1.0{atomicOr(&arena[4u],1u);return;}
 let n=load(0u)/BRICK_WIDTH;let r=range(t,uh()*f32(BRICK_WIDTH),n);
 for(var z=r[0].z;z<=r[1].z;z++){for(var y=r[0].y;y<=r[1].y;y++){for(var x=r[0].x;x<=r[1].x;x++){
  atomicStore(&arena[GRID_HEAD+union_index(vec3u(x,y,z),n)],1u);
 }}}
}
@compute @workgroup_size(64)fn allocate(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=load(18u)||load(4u)!=0u{return;}
 if load(GRID_HEAD+i)==0u{atomicStore(&arena[load(22u)+i],DIST_INF);return;}
 let brick=atomicAdd(&arena[5u],1u);if brick>=load(1u){atomicOr(&arena[4u],2u);return;}
 atomicStore(&arena[GRID_HEAD+i],brick+1u);atomicStore(&arena[load(22u)+i],0u);
}
@compute @workgroup_size(64)fn fill(@builtin(global_invocation_id) id:vec3u,@builtin(num_workgroups) groups:vec3u){
 let i=id.x+id.y*groups.x*64u;if i>=load(3u)||load(7u)==0u||load(4u)!=0u{return;}
 let t=triangles[i];let n=load(0u);let r=range(t,uh(),n);let coarse=n/BRICK_WIDTH;
 for(var z=r[0].z;z<=r[1].z;z++){for(var y=r[0].y;y<=r[1].y;y++){for(var x=r[0].x;x<=r[1].x;x++){
  let cell=vec3u(x,y,z);let brick=load(GRID_HEAD+union_index(cell/BRICK_WIDTH,coarse));
  if brick==0u||brick>load(1u){atomicOr(&arena[4u],4u);continue;}
  let idx=atomicAdd(&arena[6u],1u);if idx>=load(2u){atomicOr(&arena[4u],8u);return;}
  let h=load(20u)+(brick-1u)*BRICK_CELLS+union_index(cell%BRICK_WIDTH,BRICK_WIDTH);
  let prev=atomicExchange(&arena[h],idx+1u);let at=load(21u)+2u*idx;
  atomicStore(&arena[at],i);atomicStore(&arena[at+1u],prev);
 }}}
}
fn edt(i:u32,axis:u32,srcAt:u32,dstAt:u32){
 let n=load(0u)/BRICK_WIDTH;let p=union_coord(i,n);var best=DIST_INF;
 var q=p;
 for(var j=0u;j<n;j++){q[axis]=j;let d=i32(j)-i32(p[axis]);best=min(best,load(srcAt+union_index(q,n))+u32(d*d));}
 atomicStore(&arena[dstAt+i],best);
}
@compute @workgroup_size(64)fn edt_x(@builtin(global_invocation_id) id:vec3u){if id.x<load(18u)&&load(4u)==0u{edt(id.x,0u,load(22u),load(23u));}}
@compute @workgroup_size(64)fn edt_y(@builtin(global_invocation_id) id:vec3u){if id.x<load(18u)&&load(4u)==0u{edt(id.x,1u,load(23u),load(22u));}}
@compute @workgroup_size(64)fn edt_z(@builtin(global_invocation_id) id:vec3u){if id.x<load(18u)&&load(4u)==0u{edt(id.x,2u,load(22u),load(23u));}}
`;

const TRACE_COMMON=`
const SHADOW:u32=${WORLD_DISTANCE_SHADOW_BIT}u;
const GEOMETRIC:u32=${WORLD_DISTANCE_GEOMETRIC_BIT}u;
const THIN:u32=${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.Transparent}u;
fn union_unknown(t:f32,ord:u32,reason:u32)->WorldDistanceHit{return WorldDistanceHit(vec4f(0.,0.,0.,t),vec4f(0.),vec4u(2u,ord,reason,0u));}
fn union_miss(t:f32)->WorldDistanceHit{return WorldDistanceHit(vec4f(0.,0.,0.,t),vec4f(0.),vec4u(0u));}
fn union_next_node(node:u32)->u32{var n=node;while n>1u&&(n&1u)!=0u{n>>=1u;}if n<=1u{return 0u;}return n+1u;}
fn union_exit(o:vec3f,d:vec3f,lo:vec3f,size:f32)->f32{
 let edge=lo+select(vec3f(0.),vec3f(size),d>vec3f(0.));
 let t=select((edge-o)/select(d,vec3f(1.),d==vec3f(0.)),vec3f(FAR),d==vec3f(0.));
 return min(t.x,min(t.y,t.z));
}
fn union_choose(a:WorldDistanceHit,b:WorldDistanceHit)->WorldDistanceHit{
 // Unknown competing at or before a represented hit must survive.
 if a.identity.x==0u{return b;}if b.identity.x==0u{return a;}
 if b.pointT.w<a.pointT.w{return b;}
 if b.pointT.w==a.pointT.w{
  if b.identity.x==2u{return b;}if a.identity.x==2u{return a;}
  if b.identity.y<a.identity.y||(b.identity.y==a.identity.y&&bitcast<u32>(b.normalScale.w)<bitcast<u32>(a.normalScale.w)){return b;}
 }return a;
}
`;
function gridTrace(name:string,arena:string,tris:string):string{return `
fn ${name}(ray:GiSceneRay,far:f32)->WorldDistanceHit{
 let a=ray.originNear.xyz;let d=ray.directionFar.xyz;let near=ray.originNear.w;
 if arrayLength(&${arena})<32u{return union_unknown(near,BAD,9u);}
 let count=${arena}[3u];if count==0u{return union_miss(far);}
 if ${arena}[4u]!=0u||${arena}[7u]==0u{return union_unknown(near,BAD,9u);}
 let n=${arena}[0u];let coarse=n/BRICK_WIDTH;
 let lo=bitcast<vec3f>(vec3u(${arena}[14u],${arena}[15u],${arena}[16u]));let h=bitcast<f32>(${arena}[17u]);
 let end=lo+vec3f(f32(n)*h);let bound=union_box(a,d,lo,end,vec2f(near,far));
 if bound.x>bound.y{return union_miss(far);}
 let speed=length(d);let eps=h*1e-5/max(speed,1e-12);
 let setup=gi_watertight_setup(a,d);var cursor=bound.x;var nearest=union_miss(far);
 for(var step=0u;step<3u*n+16u;step++){
  if cursor>bound.y||cursor>nearest.pointT.w{return nearest;}
  let p=a+d*(cursor+eps);
  let cell=vec3u(clamp(floor((p-lo)/h),vec3f(0.),vec3f(f32(n-1u))));
  let bc=cell/BRICK_WIDTH;let ci=union_index(bc,coarse);let brick=${arena}[GRID_HEAD+ci];
  var next:f32;
  if brick==0u{
   let bh=h*f32(BRICK_WIDTH);let base=lo+vec3f(bc)*bh;
   let boundary=union_exit(a,d,base,bh);let squared=${arena}[${arena}[23u]+ci];
   // A true lower distance: distance of closest occupied brick centre minus
   // its enclosing sphere and current sample offset. This cannot skip any
   // triangle represented by the conservative brick reference raster.
   let lower=max(0.,sqrt(f32(squared))*bh-0.866025404*bh-length(p-(base+vec3f(0.5*bh))));
   next=max(boundary,cursor+max(0.,lower-eps*speed)/speed);
  }else{
   if brick>${arena}[1u]{return union_unknown(cursor,BAD,9u);}
   let base=lo+vec3f(cell)*h;next=union_exit(a,d,base,h);
   let at=${arena}[20u]+(brick-1u)*BRICK_CELLS+union_index(cell%BRICK_WIDTH,BRICK_WIDTH);
   var link=${arena}[at];var examined=0u;
   while link!=0u{
    if link>${arena}[2u]||examined>=${arena}[2u]{return union_unknown(cursor,BAD,9u);}examined++;
    let address=${arena}[21u]+(link-1u)*2u;let index=${arena}[address];link=${arena}[address+1u];
    if index>=count||index>=arrayLength(&${tris}){return union_unknown(cursor,BAD,9u);}
    let t=${tris}[index];let flags=t.identity.w;
    if (ray.rules.y&SHADOW)!=0u&&(flags&${GPU_INSTANCE_FLAGS.CastsShadow}u)==0u{continue;}
    let h0=gi_watertight_intersect(t.a.xyz,t.b.xyz,t.c.xyz,setup,max(near,cursor-eps),min(min(bound.y,next+eps),nearest.pointT.w));
    if h0.unknown{return union_unknown(cursor,t.identity.x,5u);}
    if !h0.accepted{continue;}
    let cross0=cross(t.b.xyz-t.a.xyz,t.c.xyz-t.a.xyz);let l=length(cross0);if !(l>0.){continue;}
    let n0=cross0/l;let front=dot(n0,d)<0.;
    // Alpha/transparent endpoints are real geometry candidates but must be
    // evaluated by the exact material/optical continuation, not an opaque hit.
    if (flags&THIN)!=0u{nearest=union_choose(nearest,union_unknown(h0.t,t.identity.x,8u));continue;}
    let hit=WorldDistanceHit(vec4f(a+d*h0.t,h0.t),vec4f(select(-n0,n0,front),bitcast<f32>(t.identity.z)),vec4u(1u,t.identity.x,t.identity.y,flags|GEOMETRIC));
    nearest=union_choose(nearest,hit);
   }
   if nearest.identity.x!=0u&&nearest.pointT.w<next-eps{return nearest;}
  }
  if next>=bound.y{return nearest;}
  if !gi_leaf_finite(next){return union_unknown(cursor,BAD,5u);}
  if next<=cursor{next=cursor+eps;}
  cursor=next;
 }
 return union_unknown(cursor,BAD,6u);
}
`;}
export const WORLD_DISTANCE_FIELD_WGSL=`
${UNION_COMMON}
${GPU_INSTANCE_RECORD_WGSL}
${GI_SCENE_RAY_WGSL}
${WORLD_DISTANCE_HIT_WGSL}
${GI_WATERTIGHT_WGSL}
${TRACE_COMMON}
struct TopNode{low:vec3f,instance:u32,high:vec3f,occupied:u32}
@group(0) @binding(0) var<storage,read> top:array<TopNode>;
@group(0) @binding(1) var<uniform> limits:vec4u;
@group(0) @binding(2) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(3) var<storage,read> coverage:array<u32>;
@group(0) @binding(4) var<storage,read> staticGrid:array<u32>;
@group(0) @binding(5) var<storage,read> staticTriangles:array<UnionTriangle>;
@group(0) @binding(6) var<storage,read> dynamicGrid:array<u32>;
@group(0) @binding(7) var<storage,read> dynamicTriangles:array<UnionTriangle>;
@group(0) @binding(8) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(9) var<storage,read_write> hits:array<WorldDistanceHit>;
@group(0) @binding(10) var<storage,read> dispatch:array<u32>;
@group(0) @binding(11) var<uniform> control:vec4u;
${gridTrace("static_trace","staticGrid","staticTriangles")}
${gridTrace("dynamic_trace","dynamicGrid","dynamicTriangles")}
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x+id.y*control.w;var count=control.x;if control.y!=BAD{count=min(count,dispatch[control.y]);}
 if lane>=count||lane>=arrayLength(&rays)||lane>=arrayLength(&hits){return;}
 let ray=rays[lane];
 let o=ray.originNear.xyz;let d=ray.directionFar.xyz;let near=ray.originNear.w;let far=ray.directionFar.w;
 hits[lane]=union_unknown(near,BAD,5u);
 if !union_finite(o)||!union_finite(d)||!gi_leaf_finite(near)||!gi_leaf_finite(far)||!(length(d)>0.)||far<near{return;}
 var hit=static_trace(ray,far);if hit.identity.x==2u&&hit.pointT.w==near{hits[lane]=hit;return;}
 hit=union_choose(hit,dynamic_trace(ray,hit.pointT.w));
 // Physical ray truth still includes every unsupported/unresident ordinal.
 // Test only this genuine residual against the existing scene hierarchy.
 let n=limits.w;let instanceCount=limits.x;
 if n==0u||(n&(n-1u))!=0u||n>arrayLength(&top)/2u||instanceCount>n{return;}
 if control.z!=0u{
  var node=1u;var iteration=0u;
  while node!=0u&&iteration<n*2u{
   iteration++;if node>=n*2u||node>=arrayLength(&top){return;}
   let b=top[node];if b.occupied==0u{node=union_next_node(node);continue;}
   let span=union_box(o,d,b.low,b.high,vec2f(near,hit.pointT.w));if span.x>span.y{node=union_next_node(node);continue;}
   if node<n{node*=2u;continue;}
   let ord=b.instance;if ord>=instanceCount||ord>=arrayLength(&instances)||ord>=arrayLength(&coverage){hit=union_choose(hit,union_unknown(span.x,ord,2u));}
   else if coverage[ord]==0u{
    let flags=instances[ord].flags;
    if (flags&${GPU_INSTANCE_FLAGS.Active}u)!=0u&&((ray.rules.y&SHADOW)==0u||(flags&${GPU_INSTANCE_FLAGS.CastsShadow}u)!=0u){hit=union_choose(hit,union_unknown(span.x,ord,2u));}
   }
   node=union_next_node(node);
  }
  if node!=0u{return;}
 }
 if hit.identity.x==0u&&(ray.rules.y&2u)!=0u&&far<FAR{
  let root=top[1u];let beyond=union_box(o,d,root.low,root.high,vec2f(far,FAR));
  if root.occupied!=0u&&beyond.x<=beyond.y&&beyond.y>far{hit=union_unknown(far,BAD,2u);}
 }
 hits[lane]=hit;
}
`;
