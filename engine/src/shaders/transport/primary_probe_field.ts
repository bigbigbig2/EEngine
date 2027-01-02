import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { WORLD_INCIDENT_FIELD_WGSL,worldProbeBindingsWgsl } from "./incident_directional_field.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../deferred_surface_read.js";
import { PROBE_INCIDENT_PROPOSAL_WGSL } from "./probe_incident_proposal.js";
import { PRIMARY_PROBE_RECORD_WGSL, PRIMARY_PROBE_MAP_WGSL } from "./primary_incident_gather.js";
import { HDDA_SPARSE_GEOMETRY_WGSL,hddaSparseGeometryBindingsWgsl } from "./hdda_sparse_geometry.js";
import { hddaSourceReadBindingsWgsl } from "./hdda_source_field.js";

/** The current View's actual placed receiver probes own the independent
 * angular integral only where actual world directional support is absent.
 * A world-derived value never becomes an independent local observation. */
export const PRIMARY_PROBE_FIELD_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
${WORLD_INCIDENT_FIELD_WGSL}
${PRIMARY_PROBE_RECORD_WGSL}
${PRIMARY_PROBE_MAP_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${PROBE_INCIDENT_PROPOSAL_WGSL}
alias Probe=PrimaryProbeRecord;
struct ViewProbeParams { previousVP:mat4x4f, control:vec4u, history:vec4u, cameraPosition:vec4f }
@group(0) @binding(0) var<uniform> p:ViewProbeParams;
@group(0) @binding(1) var<storage,read> probes:array<Probe>;
@group(0) @binding(2) var<storage,read> previousProbes:array<Probe>;
@group(0) @binding(3) var<storage,read> previousSubcells:array<vec4u>;
@group(0) @binding(5) var<storage,read> previousField:array<ViewIncidentField>;
@group(0) @binding(6) var<storage,read_write> field:array<ViewIncidentField>;
@group(0) @binding(7) var<storage,read> header:array<u32>;
@group(0) @binding(8) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(9) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(10) var<storage,read_write> proposalInverse:array<f32>;
@group(0) @binding(11) var rt1:texture_2d<f32>;
@group(0) @binding(12) var rt2:texture_2d<u32>;
@group(0) @binding(13) var<storage,read_write> priority:array<u32>;
${worldProbeBindingsWgsl(0,14)}
${HDDA_SPARSE_GEOMETRY_WGSL}
${hddaSparseGeometryBindingsWgsl(0,18,27)}
${hddaSourceReadBindingsWgsl(0,21,true)}
@group(0) @binding(17) var<uniform> nearDomain:HddaDomain;
@group(0) @binding(26) var<uniform> nearEpoch:vec4u;
fn pg_hash(x:u32)->u32{var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn pg_rand(x:u32)->f32{return(f32(pg_hash(x)>>8u)+0.5)*(1.0/16777216.0);}
fn pg_octa(n:vec3f)->vec2f{let q=n/(abs(n.x)+abs(n.y)+abs(n.z));return select((vec2f(1.0)-abs(q.yx))*sign(q.xy+vec2f(1e-20)),q.xy,q.z>=0.0);}
fn pg_finite(v:vec3f)->bool{return all(abs(v)<vec3f(3.402823466e38));}
fn pg_compatible(cur:Probe,old:Probe)->f32{
 if old.identity.w==0u||old.identity.w!=cur.identity.w||old.identity.x!=cur.identity.x||dot(old.geometric.xyz,cur.geometric.xyz)<0.98{return -1.0;}
 let same=(old.identity.y&0x7fffffffu)==(cur.identity.y&0x7fffffffu);
 if !same&&p.history.y!=0u{return -1.0;}
 let delta=old.positionRadius.xyz-cur.positionRadius.xyz;
 if !pg_finite(delta){return -1.0;}
 let scale=max(1e-5,max(cur.geometric.w,old.geometric.w));
 // True surface identity, plane and finite measured sample support. A
 // moving camera alone cannot reuse another occluder or hidden layer.
 if abs(dot(delta,cur.geometric.xyz))>scale*0.5{return -1.0;}
 let r=max(scale,min(cur.positionRadius.w,old.positionRadius.w));
 let d2=dot(delta,delta);if d2>r*r{return -1.0;}
 if !same {
  // Static, adjacent co-oriented triangles may cross a raster primitive
  // boundary under jitter; only an actual one-pixel world chord with
  // matching tangent support is allowed, never a different hidden layer.
  if d2>scale*scale||d2>cur.positionRadius.w*cur.positionRadius.w||d2>old.positionRadius.w*old.positionRadius.w{return -1.0;}
  let span=sqrt(d2);let nd=dot(cur.geometric.xyz,old.geometric.xyz);
  let numerical=max(1e-5,2e-6*max(length(cur.positionRadius.xyz),length(old.positionRadius.xyz)));
  let width=numerical+(0.015+0.5*sqrt(max(0.0,1.0-nd*nd)))*span;
  if max(abs(dot(delta,cur.geometric.xyz)),abs(dot(delta,old.geometric.xyz)))>width{return -1.0;}
 }
 return d2;
}
struct PgChoice {index:u32,distanceSq:f32,hasSample:bool}
fn pg_previous_tile(cur:Probe,t:vec2i,grid:vec2u,best:ptr<function,PgChoice>)->bool{
 if any(t<vec2i(0))||any(t>=vec2i(grid)){return false;}
 let b=u32(t.y)*grid.x+u32(t.x);
 let numeric=max(1e-5,2e-6*max(1.0,length(cur.positionRadius.xyz)));
 if b>=arrayLength(&previousSubcells){return false;}
 let packed=previousSubcells[b];
 for(var j=0u;j<6u;j++){
  let encoded=primary_probe_map_index(packed,j);if encoded==0u{continue;}let k=encoded-1u;
  if k>=arrayLength(&previousProbes)||k>=arrayLength(&previousField){continue;}
  // Geometry first; never fetch a full field only to reject its owner.
  let old=previousProbes[k];let d=pg_compatible(cur,old);
  if d<0.0{continue;}
  if previousField[k].field.coeff[8].w<0.0{continue;}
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
// A real local directional source replaces the far field on the SAME
// sampled direction. This is a finite near-field correction at the physical
// representative, not a second GI solver or a screen RGB/AO substitute.
// Only actual outward directions and known free-side anchors are admitted.
fn pg_near_source(r:Probe,far:ViewIncidentField)->ViewIncidentField{
 var f=far;
 if !world_field_available(f.field)||!(nearDomain.originCell.w>0.0){return f;}
 let ng=r.geometric.xyz;let point=r.positionRadius.xyz;
 // The sparse probe's 8-cell spacing supplies far transport; a quarter
 // of that span is the local material/visibility replacement neighbourhood.
 let support=nearDomain.originCell.w*2.0;
 for(var j=0u;j<4u;j++){
  let a=f.samples[j];let d=a.directionState.xyz;let mass=a.weightedLi.w;
  if !(mass>0.0)||dot(ng,d)<=0.0||abs(dot(d,d)-1.0)>0.002||!pg_finite(d){continue;}
  let anchor=hdda_free_origin(nearDomain,point,ng,d);
  var local=vec4f(0.0);var replace=true;
  if anchor.w==1.0{
   let travel=length(anchor.xyz-point);
   if travel<support{
    let hit=hdda_trace(nearDomain,anchor.xyz,d,1e-5,support-travel);
    if hit.cell.x==HDDA_OCCUPIED{local=hdda_source_value(hit,-d,nearEpoch.x);}
    else if hit.cell.x!=HDDA_UNKNOWN{replace=false;}
   }else{replace=false;}
  }
  if !replace{continue;}
  // A real local source replaces the distant directional estimate; unknown
  // first-segment or unproduced real source removes the previously assumed
  // distant contribution from KNOWN energy and leaves probability debt.
  // It is never interpreted as a completed black direction or visible sky.
  let wi=world_sh(d);let v=select(vec3f(0.0),local.rgb*12.566370614359172,local.w>0.0);
  let delta=(v-a.weightedLi.xyz)*mass;
  for(var q=0u;q<9u;q++){f.field.coeff[q]=vec4f(f.field.coeff[q].rgb+delta*wi[q],f.field.coeff[q].w);}
  f.samples[j]=IncidentAngularSample(vec4f(d,select(0.0,2.0,local.w>0.0)),vec4f(v,mass));
  f.field.coeff[1].w=2.0;
  f.field.coeff[7].w=clamp(f.field.coeff[7].w+mass,0.0,1.0);
  if local.w==0.0{
   f.field.coeff[6].w=clamp(f.field.coeff[6].w+mass,0.0,1.0);
   f.field.coeff[0].w=max(0.0,f.field.coeff[0].w*(1.0-mass));
  }
 }
 return f;
}
@compute @workgroup_size(64)
fn gather_world(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=header[7]||i>=p.control.z{return;}
 let r=probes[i];var current:ViewIncidentField;
 if r.identity.w!=0u&&r.identity.x!=0u&&abs(dot(r.geometric.xyz,r.geometric.xyz)-1.0)<=0.002{
  current=pg_near_source(r,worldProbeSample(r.positionRadius.xyz,r.geometric.xyz));
  if world_field_available(current.field){current.field.coeff[8].w=-1.0;}
 }
 field[i]=current;
}
@compute @workgroup_size(64)
fn initialize(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=header[7]||i>=p.control.z{return;}
 let r=probes[i];var local:ViewIncidentField;
 if r.identity.w==0u||r.identity.x==0u||abs(dot(r.geometric.xyz,r.geometric.xyz)-1.0)>0.002{field[i]=local;return;}
 if world_field_available(field[i].field)&&field[i].field.coeff[8].w<0.0{return;}
 let previous=pg_previous(r);
 if previous!=0xffffffffu{
  local=previousField[previous];
  let old=previousProbes[previous];
  if (old.identity.y&0x7fffffffu)!=(r.identity.y&0x7fffffffu){local.field.coeff[1].w=2.0;}
  let displacement=r.positionRadius.xyz-old.positionRadius.xyz;
  let footprint=max(1e-5,max(r.geometric.w,old.geometric.w));
  if dot(displacement,displacement)>footprint*footprint {
   // Compatible support is an approximation at a different true anchor.
   // Keep actual observations and attempt count, but decorrelate future
   // direction sequences of children that inherited the same coarse probe.
   let xyz=bitcast<vec3u>(r.positionRadius.xyz);
   let seed=pg_hash(u32(local.field.coeff[8].w)^pg_hash(r.identity.x)^pg_hash(r.identity.y)^pg_hash(xyz.x)^pg_hash(xyz.y+0x9e3779b9u)^pg_hash(xyz.z+0x85ebca6bu));
   local.field.coeff[8].w=f32(seed&0xffffffu);
   local.field.coeff[1].w=2.0;
  }
  // Geometry has been independently checked at the true projected anchor.
  // Lighting/moving geometry still invalidates physical completion; old
  // actual sampled information remains temporally provisional, never a new
  // draw or a world substitute. The same estimator receives fresh draws.
  if p.history.y!=0u{local.field.coeff[1].w=2.0;local.field.coeff[2].w=0.0;local.field.coeff[7].w=1.0;}
 }
 // A raw-bank 24-bit stable seed, exactly representable in f32.
 // Reprojected anchors inherit it; frame number never rerandomizes R2.
 if previous==0xffffffffu {
  local.field.coeff[8].w=f32(pg_hash(r.identity.x^pg_hash(r.identity.y)^pg_hash(r.identity.z)^pg_hash(p.control.w))&0xffffffu);
 }
 field[i]=local;
 // Exactly one index per real receiver: prefix and suffix cannot overlap.
 let cap=min(p.control.z,arrayLength(&priority));
 if i>=cap{return;}
 if previous==0xffffffffu||p.history.y!=0u||local.field.coeff[0].w<=0.0||(p.history.w!=0u&&local.field.coeff[6].w>0.0) {
  let at=atomicAdd(&work[2],1u);if at<cap{priority[at]=i;}
 }else{
  let at=atomicAdd(&work[3],1u);if at<cap{priority[cap-1u-at]=i;}
 }
}
// Rotated stratified selection without replacement. The uniform circular
// starting index gives every member positive support independent of its
// index. Use f32 for the fractional quotient to avoid overflow at high res.
fn pg_choose_member(j:u32,n:u32,q:u32,seed:u32)->u32{
 let k=j*(n/q)+u32(floor(f32(j)*f32(n%q)/f32(q)));
 let offset=min(n-1u,u32(pg_rand(seed)*f32(n)));
 return (offset+k)%n;
}
@compute @workgroup_size(64)
fn request(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;let cap=min(p.control.z,arrayLength(&priority));let budget=p.history.z;
 let fresh=min(cap,atomicLoad(&work[2]));let stable=min(cap-fresh,atomicLoad(&work[3]));
 let total=min(budget,fresh+stable);
 // 2:1 fresh/invalid-to-stable. Guarantee one per class when possible,
 // and redistribute quota that an undersubscribed class cannot use.
 var qFresh=min(fresh,(2u*total+2u)/3u);
 if stable>0u&&fresh>0u&&total>=2u{qFresh=min(total-1u,max(1u,qFresh));}
 // If total=1 and both exist, rotate so stable still has positive support.
 if total==1u&&fresh>0u&&stable>0u{qFresh=select(1u,0u,p.control.w%3u==2u);}
 let qStable=min(stable,total-qFresh);qFresh=min(fresh,total-qStable);
 if lane==0u{atomicStore(&work[0],qFresh+qStable);}
 if lane>=qFresh+qStable||lane>=budget{return;}
 var i:u32;
 if lane<qFresh{
  let at=pg_choose_member(lane,fresh,qFresh,pg_hash(p.control.w^0x4f1bbcdcu));i=priority[at];
 }else{
  let at=pg_choose_member(lane-qFresh,stable,qStable,pg_hash(p.control.w^0x9e3779b9u));i=priority[cap-1u-at];
 }
 if i>=header[7]||i>=p.control.z{return;}
 let r=probes[i];let previous=field[i].field;
 atomicStore(&work[8u+lane],i);atomicStore(&work[8u+2u*budget+lane],0u);
 let n=r.geometric.xyz;let seq=u32(min(previous.coeff[5].w,16777214.0));
 let seed=u32(previous.coeff[8].w);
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
