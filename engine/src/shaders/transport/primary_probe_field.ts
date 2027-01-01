import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { WORLD_INCIDENT_FIELD_WGSL } from "./world_source_lighting.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../deferred_surface_read.js";
import { PROBE_INCIDENT_PROPOSAL_WGSL } from "./probe_incident_proposal.js";
import { PRIMARY_PROBE_RECORD_WGSL } from "./primary_incident_gather.js";

/** The current View's actual placed receiver probes own the independent
 * angular integral. Actual world/source lighting is queried only at their
 * path endpoints by the single shared connection solver. No receiver-side
 * world atlas lookup/second estimate or provisional substitute is present. */
export const PRIMARY_PROBE_FIELD_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
${WORLD_INCIDENT_FIELD_WGSL}
${PRIMARY_PROBE_RECORD_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${PROBE_INCIDENT_PROPOSAL_WGSL}
alias Probe=PrimaryProbeRecord;
struct ViewProbeParams { previousVP:mat4x4f, control:vec4u, history:vec4u, cameraPosition:vec4f }
@group(0) @binding(0) var<uniform> p:ViewProbeParams;
@group(0) @binding(1) var<storage,read> probes:array<Probe>;
@group(0) @binding(2) var<storage,read> previousProbes:array<Probe>;
@group(0) @binding(3) var<storage,read> previousSubcells:array<u32>;
@group(0) @binding(5) var<storage,read> previousField:array<ViewIncidentField>;
@group(0) @binding(6) var<storage,read_write> field:array<ViewIncidentField>;
@group(0) @binding(7) var<storage,read> header:array<u32>;
@group(0) @binding(8) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(9) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(10) var<storage,read_write> proposalInverse:array<f32>;
@group(0) @binding(11) var rt1:texture_2d<f32>;
@group(0) @binding(12) var rt2:texture_2d<u32>;
fn pg_hash(x:u32)->u32{var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn pg_rand(x:u32)->f32{return(f32(pg_hash(x)>>8u)+0.5)*(1.0/16777216.0);}
fn pg_octa(n:vec3f)->vec2f{let q=n/(abs(n.x)+abs(n.y)+abs(n.z));return select((vec2f(1.0)-abs(q.yx))*sign(q.xy+vec2f(1e-20)),q.xy,q.z>=0.0);}
fn pg_finite(v:vec3f)->bool{return all(abs(v)<vec3f(3.402823466e38));}
fn pg_compatible(cur:Probe,old:Probe)->f32{
 if old.identity.w==0u||old.identity.w!=cur.identity.w||(old.identity.y&0x7fffffffu)!=(cur.identity.y&0x7fffffffu)||dot(old.geometric.xyz,cur.geometric.xyz)<0.98{return -1.0;}
 let delta=old.positionRadius.xyz-cur.positionRadius.xyz;
 if !pg_finite(delta){return -1.0;}
 let scale=max(1e-5,max(cur.geometric.w,old.geometric.w));
 // True surface identity, plane and finite measured sample support. A
 // moving camera alone cannot reuse another occluder or hidden layer.
 if abs(dot(delta,cur.geometric.xyz))>scale*0.5{return -1.0;}
 let r=max(scale,min(cur.positionRadius.w,old.positionRadius.w));
 let d2=dot(delta,delta);if d2>r*r{return -1.0;}return d2;
}
struct PgChoice {index:u32,distanceSq:f32,hasSample:bool}
fn pg_previous_tile(cur:Probe,t:vec2i,grid:vec2u,best:ptr<function,PgChoice>)->bool{
 if any(t<vec2i(0))||any(t>=vec2i(grid)){return false;}
 let b=u32(t.y)*grid.x+u32(t.x);
 let numeric=max(1e-5,2e-6*max(1.0,length(cur.positionRadius.xyz)));
 for(var j=0u;j<5u;j++){
  var k=b;if j>0u{let at=b*4u+j-1u;if at>=arrayLength(&previousSubcells){continue;}let v=previousSubcells[at];if v==0u{continue;}k=v-1u;}
  if k>=arrayLength(&previousProbes)||k>=arrayLength(&previousField){continue;}
  // Geometry first; never fetch a full field only to reject its owner.
  let old=previousProbes[k];let d=pg_compatible(cur,old);
  if d<0.0{continue;}
  let count=previousField[k].field.coeff[0].w;let attempts=previousField[k].field.coeff[5].w;
  let observed=count>0.0;
  if !(observed||attempts>0.0){continue;}
  if observed&&d<=numeric*numeric{
   // The same actual anchor cannot have a meaningfully closer history.
   *best=PgChoice(k,d,true);return true;
  }
  if (*best).index==0xffffffffu||(observed&&!(*best).hasSample)||(observed==(*best).hasSample&&d<(*best).distanceSq){
   *best=PgChoice(k,d,observed);
  }
 }
 return false;
}
fn pg_previous(cur:Probe)->u32{
 if p.history.x==0u{return 0xffffffffu;}
 let q=p.previousVP*vec4f(cur.positionRadius.xyz,1.0);
 if !(q.w>0.0){return 0xffffffffu;}let z=q.xyz/q.w;
 if !pg_finite(z)||any(abs(z.xy)>vec2f(1.0))||z.z<0.0||z.z>1.0{return 0xffffffffu;}
 let pix=vec2f((z.x*0.5+0.5)*f32(p.control.x),(0.5-z.y*0.5)*f32(p.control.y));
 let grid=(p.control.xy+7u)/8u;let tile=vec2i(floor(pix/8.0));
 var best=PgChoice(0xffffffffu,3.402823466e38,false);
 if pg_previous_tile(cur,tile,grid,&best){return best.index;}
 // Same-tile is a fast exact anchor search, not a limit on support.
 // For a non-identical projected anchor retain the entire former local
 // neighbourhood and its true closest compatible observed estimate.
 for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
  if x==0&&y==0{continue;}
  if pg_previous_tile(cur,tile+vec2i(x,y),grid,&best){return best.index;}
 }}
 return best.index;
}
@compute @workgroup_size(64)
fn initialize(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=header[7]||i>=p.control.z{return;}
 let r=probes[i];var local:ViewIncidentField;
 if r.identity.w==0u{field[i]=local;return;}
 let previous=pg_previous(r);
 if previous!=0xffffffffu{
  local=previousField[previous];
  // Geometry has been independently checked at the true projected anchor.
  // Lighting/moving geometry still invalidates physical completion; old
  // actual sampled information remains temporally provisional, never a new
  // draw or a world substitute. The same estimator receives fresh draws.
  if p.history.y!=0u{local.field.coeff[1].w=2.0;local.field.coeff[7].w=1.0;}
 }
 field[i]=local;
}
@compute @workgroup_size(64)
fn request(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=header[7]||i>=p.control.z||i%16u!=p.control.w%16u{return;}
 let r=probes[i];let previous=field[i].field;
 if r.identity.w==0u||r.identity.x==0u||abs(dot(r.geometric.xyz,r.geometric.xyz)-1.0)>0.002{return;}
 let lane=atomicAdd(&work[0],1u);if lane>=p.history.z{return;}
 atomicStore(&work[8u+lane],i);atomicStore(&work[8u+2u*p.history.z+lane],0u);
 let n=r.geometric.xyz;let seq=u32(min(previous.coeff[5].w,16777214.0));
 let seed=pg_hash(r.identity.x^pg_hash(r.identity.y)^r.identity.z^pg_hash(p.control.w));
 let u=fract(pg_rand(seed)+f32(seq)*0.7548776662466927);let v=fract(pg_rand(seed^0x9e3779b9u)+f32(seq)*0.5698402909980532);
 let pix=vec2i(i32(r.identity.z%p.control.x),i32(r.identity.z/p.control.x));
 let mapped=deferred_oct_decode(unpack2x16snorm(textureLoad(rt2,pix,0).x));
 let roughness=deferred_decode_base_roughness(textureLoad(rt1,pix,0).a);
 let view=normalize(p.cameraPosition.xyz-r.positionRadius.xyz);
 let proposal=probe_incident_proposal(n,mapped,view,roughness,u,v);
 let d=proposal.direction;
 proposalInverse[lane]=proposal.inversePdf;
 let support=max(1e-5,r.positionRadius.w);
 rays[lane]=GiSceneRay(vec4f(r.positionRadius.xyz,1e-5),vec4f(d,1e20),vec4u(pack2x16snorm(pg_octa(n)),0x2000000bu,bitcast<u32>(support),r.identity.x));
}
`;
