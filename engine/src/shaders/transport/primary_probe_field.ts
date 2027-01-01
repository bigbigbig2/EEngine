import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { WORLD_INCIDENT_FIELD_WGSL } from "./world_source_lighting.js";

/** View probes do not own a second world solver. They consume weighted
 * current source SH or keep actual compatible projected history, and compact
 * only their uncovered directions into the shared world connection solver. */
export const PRIMARY_PROBE_FIELD_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
${WORLD_INCIDENT_FIELD_WGSL}
struct Probe { positionRadius:vec4f, geometric:vec4f, identity:vec4u, worldGather:vec4u }
struct ViewProbeParams { previousVP:mat4x4f, control:vec4u, history:vec4u }
@group(0) @binding(0) var<uniform> p:ViewProbeParams;
@group(0) @binding(1) var<storage,read> probes:array<Probe>;
@group(0) @binding(2) var<storage,read> previousProbes:array<Probe>;
@group(0) @binding(3) var<storage,read> previousSubcells:array<u32>;
@group(0) @binding(4) var<storage,read> worldField:array<WorldIncidentField>;
@group(0) @binding(5) var<storage,read> previousField:array<WorldIncidentField>;
@group(0) @binding(6) var<storage,read_write> field:array<WorldIncidentField>;
@group(0) @binding(7) var<storage,read> header:array<u32>;
@group(0) @binding(8) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(9) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(10) var<storage,read_write> worldUsage:array<atomic<u32>>;
fn pg_hash(x:u32)->u32{var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn pg_rand(x:u32)->f32{return(f32(pg_hash(x)>>8u)+0.5)*(1.0/16777216.0);}
fn pg_octa(n:vec3f)->vec2f{let q=n/(abs(n.x)+abs(n.y)+abs(n.z));return select((vec2f(1.0)-abs(q.yx))*sign(q.xy+vec2f(1e-20)),q.xy,q.z>=0.0);}
fn pg_finite(v:vec3f)->bool{return all(abs(v)<vec3f(3.402823466e38));}
fn pg_compatible(cur:Probe,old:Probe)->f32{
 if old.identity.w==0u||old.identity.x!=cur.identity.x||old.identity.y!=cur.identity.y||dot(old.geometric.xyz,cur.geometric.xyz)<0.98{return -1.0;}
 let delta=old.positionRadius.xyz-cur.positionRadius.xyz;
 if !pg_finite(delta){return -1.0;}
 let scale=max(1e-5,max(cur.geometric.w,old.geometric.w));
 // True surface identity, plane and finite measured sample support. A
 // moving camera alone cannot reuse another occluder or hidden layer.
 if abs(dot(delta,cur.geometric.xyz))>scale*0.5{return -1.0;}
 let r=max(scale,min(cur.positionRadius.w,old.positionRadius.w));
 let d2=dot(delta,delta);if d2>r*r{return -1.0;}return d2;
}
fn pg_previous(cur:Probe)->u32{
 if p.history.x==0u{return 0xffffffffu;}
 let q=p.previousVP*vec4f(cur.positionRadius.xyz,1.0);
 if !(q.w>0.0){return 0xffffffffu;}let z=q.xyz/q.w;
 if !pg_finite(z)||any(abs(z.xy)>vec2f(1.0))||z.z<0.0||z.z>1.0{return 0xffffffffu;}
 let pix=vec2f((z.x*0.5+0.5)*f32(p.control.x),(0.5-z.y*0.5)*f32(p.control.y));
 let grid=(p.control.xy+7u)/8u;let tile=vec2i(floor(pix/8.0));
 var best=0xffffffffu;var score=3.402823466e38;var bestIndependent=false;
 for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
  let t=tile+vec2i(x,y);if any(t<vec2i(0))||any(t>=vec2i(grid)){continue;}
  let b=u32(t.y)*grid.x+u32(t.x);
  for(var j=0u;j<5u;j++){
   var k=b;if j>0u{let v=previousSubcells[b*4u+j-1u];if v==0u{continue;}k=v-1u;}
   if k>=arrayLength(&previousProbes)||k>=arrayLength(&previousField){continue;}
   let old=previousProbes[k];let oldField=previousField[k];
   if oldField.coeff[8].w==1.0||!(world_field_available(oldField)||oldField.coeff[5].w>0.0){continue;}
   let d=pg_compatible(cur,old);let independent=oldField.coeff[8].w==0.0&&world_field_available(oldField);if d>=0.0&&(best==0xffffffffu||(independent&&!bestIndependent)||(independent==bestIndependent&&d<score)){score=d;best=k;bestIndependent=independent;}
  }
 }}
 return best;
}
fn pg_world(r:Probe)->WorldIncidentField{
 var out:WorldIncidentField;
 var total=0.0;var known=0.0;var count=0.0;var debt=0.0;var partial=false;
 for(var k=0u;k<4u;k++){
  let packed=r.worldGather[k];let ix=packed&0x3ffffu;let w=f32(packed>>18u);if ix==0u||!(w>0.0){continue;}
  total+=w;if ix-1u>=arrayLength(&worldField){continue;}let f=worldField[ix-1u];if !world_field_available(f){continue;}
  known+=w;count+=w*f.coeff[0].w;debt+=w*clamp(f.coeff[7].w,0.0,1.0);partial=partial||!world_field_known(f);
  for(var j=0u;j<9u;j++){out.coeff[j]=vec4f(out.coeff[j].rgb+w*f.coeff[j].rgb,out.coeff[j].w);}
 }
 if known<=0.0{return out;}
 // ws_gather stores unnormalized original bilinear weights (sum=16383
 // apart from <=2 integer rounding units). A rejected texel has no
 // packed word. Never divide the accepted chart by its conditional sum.
 let denominator=max(16383.0,total);
 for(var j=0u;j<9u;j++){out.coeff[j]=vec4f(out.coeff[j].rgb/denominator,out.coeff[j].w);}
 out.coeff[0].w=max(1.0,count/known);
 let covered=total>=16381.0&&known==total;
 out.coeff[7].w=clamp((denominator-known+debt)/denominator,0.0,1.0);
 out.coeff[1].w=select(1.0,2.0,!covered||partial||out.coeff[7].w>2.0/16383.0);
 // 1: full geometric spatial support, regardless of genuine angular debt.
 // 2: partial world interpolation, only a provisional display estimate.
 // 0: independent local angular estimate; no world samples enter it.
 out.coeff[8].w=select(2.0,1.0,covered);
 return out;
}
fn pg_local_attempts(f:WorldIncidentField)->WorldIncidentField{
 var local:WorldIncidentField;
 // A provisional partial-world image contains no admitted local RGB.
 // Preserve only its separate local failed-attempt counters.
 local.coeff[5].w=f.coeff[5].w;
 local.coeff[6].w=f.coeff[6].w;
 local.coeff[7].w=select(0.0,1.0,f.coeff[5].w>0.0);
 local.coeff[1].w=2.0;
 return local;
}
fn pg_provisional_world(world:WorldIncidentField,local:WorldIncidentField)->WorldIncidentField{
 var display=world;display.coeff[5].w=local.coeff[5].w;display.coeff[6].w=local.coeff[6].w;
 return display;
}
@compute @workgroup_size(64)
fn initialize(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=header[7]||i>=p.control.z{return;}
 let r=probes[i];var local:WorldIncidentField;
 if r.identity.w==0u{field[i]=local;return;}
 // Real geometric consumers request the fixed actual source domain even
 // before a usable incident field exists. Unseen/unconsumed charts are not
 // re-solved on a perpetual full-world phase; actual use resumes production.
 for(var k=0u;k<4u;k++){let packed=r.worldGather[k];let ix=packed&0x3ffffu;if ix>0u&&ix-1u<arrayLength(&worldUsage)&&(packed>>18u)>0u{atomicMax(&worldUsage[ix-1u],p.history.w);}}
 let world=pg_world(r);
 if world.coeff[8].w==1.0{field[i]=world;return;}
 let previous=pg_previous(r);
 if previous!=0xffffffffu{
  local=previousField[previous];
  if local.coeff[8].w==2.0{local=pg_local_attempts(local);}
  // The previous independent estimate is still the same physical surface,
  // but lighting/moving occluders require genuine new angular samples.
  local.coeff[1].w=2.0;
  if p.history.y!=0u{local.coeff[7].w=1.0;}
 }
 // Never blend the current world interpolation into the local estimator.
 // Once there is an actual independent local sample, keep updating it until
 // full geometric world support takes over. Until then partial world RGB is
 // display-only and its missing weight is explicit.
 if world_field_available(local)||world.coeff[8].w!=2.0{field[i]=local;return;}
 field[i]=pg_provisional_world(world,local);
}
@compute @workgroup_size(64)
fn request(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=header[7]||i>=p.control.z||i%16u!=p.control.w%16u{return;}
 let r=probes[i];var previous=field[i];
 if r.identity.w==0u||r.identity.x==0u||previous.coeff[8].w==1.0||abs(dot(r.geometric.xyz,r.geometric.xyz)-1.0)>0.002{return;}
 let lane=atomicAdd(&work[0],1u);if lane>=p.history.z{return;}
 if previous.coeff[8].w==2.0{previous=pg_local_attempts(previous);field[i]=previous;}
 atomicStore(&work[8u+lane],i);atomicStore(&work[8u+2u*p.history.z+lane],0u);
 let n=r.geometric.xyz;let seq=u32(min(previous.coeff[5].w,16777214.0));
 let seed=pg_hash(r.identity.x^pg_hash(r.identity.y)^r.identity.z^pg_hash(p.control.w));
 let u=fract(pg_rand(seed)+f32(seq)*0.7548776662466927);let v=fract(pg_rand(seed^0x9e3779b9u)+f32(seq)*0.5698402909980532);
 let z=select(2.0*u,sqrt(max(0.0,2.0*u-1.0)),u>=0.5);let radius=sqrt(max(0.0,1.0-z*z));let phi=6.28318530718*v;
 let x=normalize(cross(select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(n.z)>0.9),n));let y=cross(n,x);
 let d=normalize(x*(radius*cos(phi))+y*(radius*sin(phi))+n*z);
 let support=max(1e-5,r.positionRadius.w);
 rays[lane]=GiSceneRay(vec4f(r.positionRadius.xyz,1e-5),vec4f(d,1e20),vec4u(pack2x16snorm(pg_octa(n)),0x2000000bu,bitcast<u32>(support),r.identity.x));
}
@compute @workgroup_size(64)
fn provisional(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=header[7]||i>=p.control.z||i%16u!=p.control.w%16u{return;}
 let local=field[i];if local.coeff[8].w!=0.0||world_field_available(local)||local.coeff[5].w<=0.0{return;}
 let world=pg_world(probes[i]);
 // A failed independent draw cannot erase actual already known world RGB.
 // This does not seed the next estimator: tag2 only carries counters.
 if world.coeff[8].w==2.0{field[i]=pg_provisional_world(world,local);}
}
`;
