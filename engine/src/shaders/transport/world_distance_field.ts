import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { MESH_SDF_ASSET_FLAGS } from "../../assets/MeshSdfFormatV1.js";
export const WORLD_DISTANCE_HIT_BYTES=48;
export const WORLD_DISTANCE_WORKGROUP=64;
export const WORLD_DISTANCE_DEPARTURE_BIT=0x40000000;
/** Private rules.y flag, only WD visibility routes. Honors authored caster flags. */
export const WORLD_DISTANCE_SHADOW_BIT=0x80000000;
/** Candidate geometry only. Source support must subsequently be validated. */
export const WORLD_DISTANCE_HIT_WGSL=/* wgsl */ `
struct WorldDistanceHit{pointT:vec4f,normalScale:vec4f,identity:vec4u}
`;
/** Inspired by AMD FidelityFX Brixelizer SDK v1.1.4, MIT, Copyright AMD 2024:
 * https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/v1.1.4/sdk/include/FidelityFX/gpu/brixelizer/ffx_brixelizer_trace_ops.h
 * Uses our authenticated unsigned asset SDF and shared scene TLAS. No BLAS
 * traversal; per-brick field reconstruction is a low-frequency approximation.
 * rules.x = packed snorm16x2 octahedral source Ng; rules.w = acknowledged
 * source ordinal+1, rules.z = world source radius (ordinary route only).
 */
export const WORLD_DISTANCE_FIELD_WGSL=/* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_SCENE_RAY_WGSL}
${WORLD_DISTANCE_HIT_WGSL}
struct TopNode{low:vec3f,instance:u32,high:vec3f,occupied:u32}
@group(0) @binding(0) var<storage,read> top:array<TopNode>;
@group(0) @binding(1) var<uniform> limits:vec4u;
@group(0) @binding(2) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(3) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(4) var<storage,read> atlas:array<u32>;
@group(0) @binding(5) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read_write> hits:array<WorldDistanceHit>;
@group(0) @binding(7) var<storage,read> dispatch:array<u32>;
@group(0) @binding(8) var<uniform> control:vec4u;
const BAD:u32=0xffffffffu;
const FAR:f32=3.0e30;
const DEPART:u32=${WORLD_DISTANCE_DEPARTURE_BIT}u;
const SHADOW:u32=${WORLD_DISTANCE_SHADOW_BIT}u;
const UNSUPPORTED:u32=${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending}u;
const OMITTED:u32=${MESH_SDF_ASSET_FLAGS.maskExcluded|MESH_SDF_ASSET_FLAGS.blendExcluded|MESH_SDF_ASSET_FLAGS.maskCoverage}u;
fn unknown(t:f32)->WorldDistanceHit{return WorldDistanceHit(vec4f(0.,0.,0.,t),vec4f(0.),vec4u(2u,0u,0u,0u));}
fn miss(t:f32,dep:u32)->WorldDistanceHit{return WorldDistanceHit(vec4f(0.,0.,0.,t),vec4f(0.),vec4u(0u,0u,0u,dep));}
fn finite(v:f32)->bool{return (bitcast<u32>(v)&0x7f800000u)!=0x7f800000u;}
fn finite3(v:vec3f)->bool{return all(abs(v)<vec3f(FAR));}
fn hash(k:u32)->u32{var v=k;v=(v^(v>>16u))*0x7feb352du;v=(v^(v>>15u))*0x846ca68bu;return v^(v>>16u);}
fn box(o:vec3f,d:vec3f,lo:vec3f,hi:vec3f,span:vec2f)->vec2f{
 let pad=max(vec3f(1e-6),max(abs(lo),abs(hi))*2e-6+abs(o)*2e-6);
 let low=lo-pad;let high=hi+pad;let zero=d==vec3f(0.);
 if any(zero&((o<low)|(o>high))){return vec2f(1.,0.);}
 let inv=1./select(d,vec3f(1.),zero);let a=(low-o)*inv;let b=(high-o)*inv;
 let n=select(min(a,b),vec3f(-FAR),zero);let f=select(max(a,b),vec3f(FAR),zero);
 return vec2f(max(span.x,max(n.x,max(n.y,n.z))),min(span.y,min(f.x,min(f.y,f.z))));
}
fn next_node(node:u32)->u32{var n=node;while n>1u&&(n&1u)!=0u{n>>=1u;}if n<=1u{return 0u;}return n+1u;}
fn oct_normal(packed:u32)->vec3f{
 let xy=unpack2x16snorm(packed);var n=vec3f(xy,1.-abs(xy.x)-abs(xy.y));
 let t=clamp(-n.z,0.,1.);n.x+=select(t,-t,n.x>=0.);n.y+=select(t,-t,n.y>=0.);return normalize(n);
}
fn affine(m:array<f32,12>,p:vec3f,w:f32)->vec3f{
 return vec3f(m[0],m[1],m[2])*p.x+vec3f(m[4],m[5],m[6])*p.y+vec3f(m[8],m[9],m[10])*p.z+vec3f(m[3],m[7],m[11])*w;
}
// Per ordinal: asset offset, product slot, product generation, true asset ref.
// Asset: origin/h, dimensions/flags, table offset/mask. Table: key, word offset.
fn asset_for(ord:u32,inst:EEngineInstanceRecord)->u32{
 let i=ord*4u;if i+3u>=arrayLength(&atlas){return BAD;}
 if atlas[i+1u]!=inst.product_table_slot||atlas[i+2u]!=eengine_instance_geometry_generation(inst)||atlas[i+3u]!=inst.geometry_record_index{return BAD;}
 let a=atlas[i];if a==BAD||a>arrayLength(&atlas)-12u{return BAD;}return a;
}
fn brick_for(a:u32,k:u32)->u32{
 let begin=atlas[a+8u];let mask=atlas[a+9u];var idx=hash(k)&mask;
 for(var probe=0u;probe<=mask;probe++){let at=begin+idx*2u;let key=atlas[at];if key==BAD{return BAD;}if key==k{return atlas[at+1u];}idx=(idx+1u)&mask;}
 return BAD;
}
fn texel(brick:u32,p:vec3u)->f32{
 if brick==BAD{return 4.;}
 let b=p.x+8u*(p.y+8u*p.z);return f32((atlas[brick+(b>>2u)]>>((b&3u)*8u))&255u)*(4./255.);
}
struct Field{lower:f32,dist:f32,grad:vec3f,support:f32,valid:bool}
fn field(a:u32,p:vec3f)->Field{
 if !finite3(p){return Field(0.,0.,vec3f(0.),0.,false);}
 let o=bitcast<vec3f>(vec3u(atlas[a],atlas[a+1u],atlas[a+2u]));
 let h=bitcast<f32>(atlas[a+3u]);let dims=vec3u(atlas[a+4u],atlas[a+5u],atlas[a+6u]);
 let c=(p-o)/h;let grid=floor(c/7.);
 if any(grid<vec3f(0.))||any(grid>=vec3f(dims)){return Field(0.,0.,vec3f(0.),0.,false);}
 let g=vec3u(grid);let k=(g.z*dims.y+g.y)*dims.x+g.x;let b=brick_for(a,k);
 let uv=clamp(c-grid*7.,vec3f(0.),vec3f(7.));let n=clamp(round(uv),vec3f(0.),vec3f(7.));
 // Out-of-band bricks of a complete authenticated section are omitted.
 let d=texel(b,vec3u(n));let r=length(uv-n);let numeric=1e-6*(length(p)+length(o)+h);
 let lower=max(0.,(d-r)*h-numeric);let support=(d+r+4./255.)*h+numeric;
 if lower>0.25*h||b==BAD{return Field(lower,d*h,vec3f(0.),support,true);}
 let i=vec3u(min(floor(uv),vec3f(6.)));let f=uv-vec3f(i);
 let a0=texel(b,i);let a1=texel(b,i+vec3u(1,0,0));
 let b0=texel(b,i+vec3u(0,1,0));let b1=texel(b,i+vec3u(1,1,0));
 let c0=texel(b,i+vec3u(0,0,1));let c1=texel(b,i+vec3u(1,0,1));
 let d0=texel(b,i+vec3u(0,1,1));let d1=texel(b,i+vec3u(1,1,1));
 let x0=mix(a0,a1,f.x);let x1=mix(b0,b1,f.x);let x2=mix(c0,c1,f.x);let x3=mix(d0,d1,f.x);
 let y0=mix(x0,x1,f.y);let y1=mix(x2,x3,f.y);
 let grad=vec3f(mix(mix(a1-a0,b1-b0,f.y),mix(c1-c0,d1-d0,f.y),f.z),mix(x1-x0,x3-x2,f.z),y1-y0);
 return Field(lower,mix(y0,y1,f.z)*h,grad,support,true);
}
// Affine inverse retains world ray t. Step by lower bound / local direction
// speed; gradient transformed by inverse transpose, support by upper stretch.
fn trace_asset(ord:u32,inst:EEngineInstanceRecord,tr:GeometryQueryInstance,ray:GiSceneRay,span:vec2f)->WorldDistanceHit{
 let a=asset_for(ord,inst);
 if a==BAD||(inst.flags&UNSUPPORTED)!=0u||inst.dynamic_revision!=0u||
   tr.shardGenerationMaskFlags[2]==0u||(tr.shardGenerationMaskFlags[3]&0x80000000u)!=0u{return unknown(span.x);}
 if (atlas[a+7u]&OMITTED)!=0u{return unknown(span.x);}
 let o=affine(tr.worldToObject,ray.originNear.xyz,1.);let d=affine(tr.worldToObject,ray.directionFar.xyz,0.);
 let speed=length(d);if !finite3(o)||!finite3(d)||!finite(speed)||speed<1e-15{return unknown(span.x);}
 let local=box(o,d,inst.bounds_min.xyz,inst.bounds_max.xyz,span);
 if local.x>local.y{return miss(span.y,0u);}
 let h=bitcast<f32>(atlas[a+3u]);if !(h>0.)||!finite(h){return unknown(local.x);}
 let model0=inst.current_affine_0.xyz;let model1=inst.current_affine_1.xyz;let model2=inst.current_affine_2.xyz;
 let scale=sqrt(dot(model0,model0)+dot(model1,model1)+dot(model2,model2));if !finite(scale)||!(scale>0.){return unknown(local.x);}
 let m=mat3x3f(vec3f(tr.worldToObject[0],tr.worldToObject[1],tr.worldToObject[2]),vec3f(tr.worldToObject[4],tr.worldToObject[5],tr.worldToObject[6]),vec3f(tr.worldToObject[8],tr.worldToObject[9],tr.worldToObject[10]));
 let spawn=ray.rules.w==ord+1u&&dot(oct_normal(ray.rules.x),ray.directionFar.xyz)>0.;
 let worldSpeed=length(ray.directionFar.xyz);
 let spawnR=bitcast<f32>(ray.rules.z);
 let departLimit=select(0.,min(spawnR,h*scale),spawn&&finite(spawnR)&&spawnR>0.);
 var t=local.x;var departed=0u;var lastDepartureDistance=-1.;
 for(var step=0u;step<128u;step++){
  if t>local.y{return miss(span.y,departed);}
  let s=field(a,o+d*t);if !s.valid{return unknown(t);}
  if s.lower<=0.25*h{
   let g2=dot(s.grad,s.grad);
   // An acknowledged source may leave its own unsigned near-field band.
   // Never apply this approximation to another ordinal, toward a surface,
   // or beyond the actual footprint. Expose the approximate departure bit.
   let worldDistance=(t-ray.originNear.w)*worldSpeed;
   // Actual outgoing normal authorizes only this source's near band. The
   // unsigned reconstruction can be flat at the source; do not require a
   // noisy gradient there, but reject a decreasing distance or subsequent
   // approaching gradient (another nearby surface may be present).
   let departingDirection=g2<=1e-8||dot(s.grad,d)>=-0.05*sqrt(max(g2,0.))*speed||
      (departed==0u&&worldDistance<=min(1e-4,departLimit));
   let monotone=lastDepartureDistance<0.||s.dist+4.*h/255.>=lastDepartureDistance;
   if departLimit>0.&&departingDirection&&monotone&&worldDistance<departLimit{
     let jump=min(0.125*h/speed,ray.originNear.w+departLimit/worldSpeed-t);
     let nt=t+jump;if nt>t&&finite(nt){lastDepartureDistance=s.dist;t=nt;departed=DEPART;continue;}
   }
   if s.dist<=1.25*h&&g2>1e-8&&finite(g2){
    let wn=transpose(m)*(s.grad*inverseSqrt(g2));let wlen=length(wn);
    if !(wlen>0.)||!finite(wlen){return unknown(t);}
    let n=wn/wlen;let radius=s.support*scale;
    if !finite(radius)||!(radius>0.){return unknown(t);}
    if (t-ray.originNear.w)*worldSpeed<=radius&&dot(n,ray.directionFar.xyz)>=0.{return unknown(t);}
    return WorldDistanceHit(vec4f(ray.originNear.xyz+ray.directionFar.xyz*t,t),vec4f(select(n,-n,dot(n,ray.directionFar.xyz)>0.),radius),vec4u(1u,ord,inst.material_handle,inst.flags|departed));
   }
   if !(s.lower>0.){return unknown(t);}
  }
  let nt=t+0.99*s.lower/speed;if !finite(nt)||!(nt>t){return unknown(t);}t=nt;
 }
 return unknown(t); // exhaustion is not a miss
}
@compute @workgroup_size(${WORLD_DISTANCE_WORKGROUP})
fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x+id.y*control.w;var count=control.x;
 if control.y!=BAD{count=min(count,dispatch[control.y]);}
 if lane>=count||lane>=arrayLength(&rays)||lane>=arrayLength(&hits){return;}
 let ray=rays[lane];
 // The visible-origin low-frequency screen route already holds the actual
 // qualified raster hit in this buffer. No repeated TLAS/SDF query for it.
 // This flag is never issued for true high-frequency or shadow segments.
 if (ray.rules.y&0x40000000u)!=0u{return;}
 let o=ray.originNear.xyz;let d=ray.directionFar.xyz;let dlen=length(d);
 let begin=ray.originNear.w;let far=ray.directionFar.w;hits[lane]=unknown(begin);
 if !finite3(o)||!finite3(d)||!finite(begin)||!finite(far)||!(dlen>0.)||far<begin{return;}
 let n=limits.w;let instanceCount=limits.x;
 if n==0u||(n&(n-1u))!=0u||n>arrayLength(&top)/2u||instanceCount>n{return;}
 var best=miss(far,0u);var unres=FAR;var node=1u;var steps=0u;var departed=0u;
 while node!=0u&&steps<n*2u{
  steps++;if node>=n*2u||node>=arrayLength(&top){return;}
  let t=top[node];let bound=best.pointT.w+best.normalScale.w/dlen;
  if t.occupied==0u{node=next_node(node);continue;}
  let interval=box(o,d,t.low,t.high,vec2f(begin,min(far,bound)));
  if interval.x>interval.y{node=next_node(node);continue;}
  if node<n{node*=2u;continue;}
  let ord=t.instance;
  if ord>=instanceCount||ord>=arrayLength(&instances)||ord>=arrayLength(&transforms){unres=min(unres,interval.x);node=next_node(node);continue;}
  let inst=instances[ord];
  if (inst.flags&${GPU_INSTANCE_FLAGS.Active}u)!=0u&&((ray.rules.y&SHADOW)==0u||(inst.flags&${GPU_INSTANCE_FLAGS.CastsShadow}u)!=0u){
   var cand=unknown(interval.x);
   if (inst.flags&${GPU_INSTANCE_FLAGS.VirtualGeometry}u)!=0u{cand=trace_asset(ord,inst,transforms[ord],ray,interval);}
   departed|=cand.identity.w&DEPART;
   if cand.identity.x==2u{unres=min(unres,cand.pointT.w);}
   if cand.identity.x==1u{
    let cr=cand.normalScale.w/dlen;let br=best.normalScale.w/dlen;
    if best.identity.x==1u&&abs(best.pointT.w-cand.pointT.w)<=cr+br&&best.identity.y!=cand.identity.y{unres=min(unres,min(best.pointT.w-br,cand.pointT.w-cr));}
    if best.identity.x==0u||cand.pointT.w<best.pointT.w{best=cand;}
   }
  }
  node=next_node(node);
 }
 if node!=0u{return;}
 if best.identity.x==0u&&(ray.rules.y&2u)!=0u&&far<FAR{
  let root=top[1u];let beyond=box(o,d,root.low,root.high,vec2f(far,FAR));
  if root.occupied!=0u&&beyond.x<=beyond.y&&beyond.y>far{unres=min(unres,far);}
 }
 if unres<=best.pointT.w+best.normalScale.w/dlen{hits[lane]=unknown(unres);}
 else{best.identity.w|=departed;hits[lane]=best;}
}
`;
