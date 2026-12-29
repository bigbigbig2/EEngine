/** Compact actual secondary local-light visibility. No grid copy: the same
 * published GiLightGrid records are sampled here and exact query consumers
 * use the resulting physical source segment. */
import {LIGHT_ATTENUATION_WGSL} from "../light_attenuation.js";
import {giCwbvh8ShadowInlineWgsl} from "./gi_cwbvh8.js";
import {giMissingLeafFeedbackWgsl} from "./gi_missing_leaf_feedback.js";
import {giInlineShadowAlphaAppendWgsl,giInlineShadowAlphaReadWgsl} from "./gi_inline_shadow_alpha.js";

export const GI_DYN_LOCAL_REQ_BYTES=64;
export const GI_DYN_LOCAL_RESULT_BYTES=16;

export const GI_DYNAMIC_LOCAL_REQUEST_WGSL=/* wgsl */`
struct DynLocalRequest {ro:vec4f,rd:vec4f,weightedDest:vec4u,visibility:vec4f}
`;
export function giDynamicLocalSamplerWgsl(receiverCosine=false):string{return /* wgsl */`
${LIGHT_ATTENUATION_WGSL}
struct GridUniform{origin:vec4i,counts:vec4u}
struct GridLight{posOrDirType:vec4f,colorRange:vec4f,spotDirCone:vec4f,penumbraRadius:vec4f}
@group(0) @binding(6) var<uniform> grid:GridUniform;
@group(0) @binding(7) var<storage,read> lights:array<GridLight>;
@group(0) @binding(8) var<storage,read> gridData:array<u32>;
fn mix32(input:u32)->u32{var v=input;v^=v>>16u;v*=0x7feb352du;v^=v>>15u;v*=0x846ca68bu;v^=v>>16u;return v;}
fn random01(v:u32)->f32{return f32(v>>8u)*(1.0/16777216.0);}
struct DiscretePick{index:u32,valid:bool}
// Rejection makes every discrete outcome exactly equiprobable for uniform
// 32-bit input; finite refusal is explicit Unknown, never silent zero.
fn pick_uniform(seed:u32,n:u32)->DiscretePick{
 if n==0u{return DiscretePick(0u,false);}
 let threshold=(0u-n)%n;var v=seed;
 for(var attempt=0u;attempt<4u;attempt++){
  v=mix32(v+0x9e3779b9u+attempt);
  if v>=threshold{return DiscretePick(v%n,true);}
 }
 return DiscretePick(0u,false);
}
// The CPU grid publishes complete physical support, with disjoint exact
// page/global top and lossless tail entries. Outside the indexed window the
// complete source table remains the proposal, never a clamped cell.
struct GridProposal{count:u32,page:u32,pageCount:u32,globalCount:u32,pageTailOffset:u32,pageTail:u32,globalTail:u32,slots:u32,k:u32,tailBase:u32,indexed:bool,valid:bool}
fn grid_proposal_domain(p:vec3f)->GridProposal{
 let total=grid.counts.x;var q=GridProposal(total,0u,0u,0u,0u,0u,0u,0u,0u,0u,false,total<=arrayLength(&lights));
 if !q.valid||total==0u{return q;}
 if !all(abs(p)<vec3f(7.0e9)){return q;}
 let dim=max(grid.counts.w,1u);let k=grid.counts.z;let globalCount=grid.counts.y;
 if dim>512u||k==0u||globalCount>64u{q.valid=false;return q;}
 let slots=dim*dim*dim;
 if slots>(0xffffffffu-64u)/(k+3u){q.valid=false;return q;}
 let c=vec3i(floor(p/3.5));let delta=c-grid.origin.xyz;let halfDim=i32(dim/2u);
 if any(delta<vec3i(-halfDim))||any(delta>vec3i(i32(dim)-1-halfDim)){return q;}
 let wc=((c%vec3i(i32(dim)))+vec3i(i32(dim)))%vec3i(i32(dim));
 let page=(u32(wc.z)*dim+u32(wc.y))*dim+u32(wc.x);let tailMeta=64u+slots*(1u+k);let tailBase=tailMeta+slots*2u;
 if 64u+page>=arrayLength(&gridData)||tailMeta+page*2u+1u>=arrayLength(&gridData){q.valid=false;return q;}
 let pageCount=gridData[64u+page];let pageTailOffset=gridData[tailMeta+page*2u];let pageTail=gridData[tailMeta+page*2u+1u];
 let globalTail=light_grid_global_tail_count(grid.origin.w);
 if pageCount>k||pageCount>total||globalCount>total-pageCount||pageTail>total-pageCount-globalCount||globalTail>total-pageCount-globalCount-pageTail{q.valid=false;return q;}
 return GridProposal(pageCount+globalCount+pageTail+globalTail,page,pageCount,globalCount,pageTailOffset,pageTail,globalTail,slots,k,tailBase,true,true);
}
fn grid_proposal_index(q:GridProposal,rank:u32)->u32{
 if !q.valid||rank>=q.count{return 0xffffffffu;}
 if !q.indexed{return rank;}
 var r=rank;var address=0u;
 if r<q.pageCount{address=64u+q.slots+q.page*q.k+r;}
 else{r-=q.pageCount;if r<q.globalCount{address=r;}
  else{r-=q.globalCount;if r<q.pageTail{
   if q.pageTailOffset>arrayLength(&gridData)||r>arrayLength(&gridData)-q.pageTailOffset{return 0xffffffffu;}
   let local=q.pageTailOffset+r;if q.tailBase>arrayLength(&gridData)||local>=arrayLength(&gridData)-q.tailBase{return 0xffffffffu;}address=q.tailBase+local;
  }else{r-=q.pageTail;if q.tailBase>arrayLength(&gridData)||r>=arrayLength(&gridData)-q.tailBase{return 0xffffffffu;}address=q.tailBase+r;}
 }}
 if address>=arrayLength(&gridData){return 0xffffffffu;}let i=gridData[address];
 return select(0xffffffffu,i,i<grid.counts.x&&i<arrayLength(&lights));
}
fn oct_decode(e:vec2f)->vec3f{
 var v=vec3f(e,1.0-abs(e.x)-abs(e.y));
 if v.z<0.0{v=vec3f((1.0-abs(v.yx))*select(vec2f(-1.0),vec2f(1.0),v.xy>=vec2f(0.0)),v.z);}
 return normalize(v);
}
struct Incident{rgb:vec3f,direction:vec3f,distance:f32,valid:bool}
fn sample_incident(l:GridLight,p:vec3f,n:vec3f,xi:vec2f)->Incident{
 var q=Incident(vec3f(0.0),vec3f(0.0,1.0,0.0),0.0,true);
 let t=light_grid_decode_tag(l.posOrDirType.w)&3u;
 let quadraticSmooth=light_grid_quadratic_smooth(&gridData,l.posOrDirType.w);
 if t<2u{
  let radius=max(l.penumbraRadius.y,0.0);let centerDistance=length(l.posOrDirType.xyz-p);
  if quadraticSmooth<=0.0 && radius>0.0 && centerDistance<=radius{return q;}
  let s=ee_sample_authored_sphere(p,l.posOrDirType.xyz,radius,xi);
  if !s.valid{q.valid=false;return q;}
  q.direction=s.direction;q.distance=sqrt(s.distance_sq);
  q.rgb=light_finite_sphere_sample_incident(s,centerDistance,l.colorRange.xyz,radius,l.colorRange.w,quadraticSmooth);
  if t==1u{q.rgb*=light_get_spot_attenuation(l.spotDirCone.w,l.penumbraRadius.x,dot(-q.direction,l.spotDirCone.xyz));}
 }else if t==2u{
  q.direction=normalize(l.posOrDirType.xyz);q.distance=3.402823e38;q.rgb=l.colorRange.xyz;
 }else{
  let dir=l.spotDirCone.xyz;let two=l.spotDirCone.w<0.0;
  let halfW=abs(l.spotDirCone.w);let halfH=l.penumbraRadius.w;
  let right=l.penumbraRadius.xyz;let up=cross(dir,right);
  let rel=p-l.posOrDirType.xyz;
  if !two&&dot(rel,dir)<=0.0{return q;}
  let sampleP=l.posOrDirType.xyz+right*((xi.x*2.0-1.0)*halfW)+up*((xi.y*2.0-1.0)*halfH);
  let dp=sampleP-p;let d2=dot(dp,dp);
  if d2<=1e-12{q.valid=false;return q;}
  q.distance=sqrt(d2);q.direction=dp/q.distance;
  let c=dot(-q.direction,dir);let cosL=select(max(0.0,c),abs(c),two);
  if cosL<=0.0{return q;}
  var window=1.0;
  if l.colorRange.w>0.0&&l.colorRange.w<1e18{
   let nearest=l.posOrDirType.xyz+right*clamp(dot(rel,right),-halfW,halfW)+up*clamp(dot(rel,up),-halfH,halfH);
   let ratio=dot(nearest-p,nearest-p)/(l.colorRange.w*l.colorRange.w);
   let w=max(0.0,1.0-ratio*ratio);window=w*w;
  }
  let base=cosL*window*light_quadratic_smooth_factor(d2,quadraticSmooth)/d2;
  q.rgb=l.colorRange.xyz*(base/(3.14159265359*select(1.0,2.0,two)));
  if light_grid_has_authored_sky(l.posOrDirType.w){
   q.rgb=light_grid_authored_sky_le(&gridData,l.posOrDirType.w,-q.direction,dir)*(4.0*halfW*halfH*base);
  }
 }
 ${receiverCosine?'q.rgb*=max(dot(n,q.direction),0.0);':''}return q;
}
struct SelectedLocal{unshadowed:vec3f,shadowed:Incident,valid:bool,needShadow:bool}
fn select_local(p:vec3f,n:vec3f,seed:u32)->SelectedLocal{
 var selected=SelectedLocal(vec3f(0.0),Incident(vec3f(0.0),vec3f(0.0,1.0,0.0),0.0,true),true,false);
 let proposal=grid_proposal_domain(p);
 if !proposal.valid{selected.valid=false;return selected;}
 let total=grid.counts.x;if proposal.count==0u{return selected;}let indexed=proposal.indexed;
 let topTotal=select(light_grid_full_slots(total),proposal.pageCount+proposal.globalCount,indexed);
 let tailTotal=select(0u,proposal.pageTail+proposal.globalTail,indexed);
 let topDraws=min(topTotal,8u);let tailDraws=select(0u,1u,tailTotal>0u);
 var positives=0u;var rng=seed;
 // Preserve all sampled unshadowed incident terms. A uniform reservoir over
 // the positive shadowed proposal terms gives every such source positive
 // support; selection compensation is the actual positive count.
 for(var m=0u;m<topDraws+tailDraws;m++){
  rng=mix32(rng+m*1013u+0x517cc1b7u);
  var pick=0u;var scale=1.0;
  if !indexed {
   pick=light_grid_full_pick(m,topTotal,topDraws,rng);
   if pick>=total{continue;}
   scale=f32(topTotal/topDraws);
  }else if m<topDraws{
   if topTotal<=topDraws{pick=m;}
   else{let d=pick_uniform(rng,topTotal);if !d.valid{selected.valid=false;return selected;}pick=d.index;}
   scale=f32(topTotal)/f32(topDraws);
  }else{
   let d=pick_uniform(rng,tailTotal);if !d.valid{selected.valid=false;return selected;}
   pick=topTotal+d.index;scale=f32(tailTotal);
  }
  let idx=grid_proposal_index(proposal,pick);
  if idx>=total||idx>=arrayLength(&lights){selected.valid=false;return selected;}
  let l=lights[idx];
  let xi=vec2f(random01(mix32(rng^0x68bc21ebu)),random01(mix32(rng^0x02e5be93u)));
  var q=sample_incident(l,p,n,xi);q.rgb*=scale;
  if !q.valid||!all(abs(q.rgb)<=vec3f(3.402823e38)){selected.valid=false;return selected;}
  if !any(q.rgb>vec3f(0.0)){continue;}
  if !light_grid_casts_shadow(l.posOrDirType.w){selected.unshadowed+=q.rgb;continue;}
  positives++;
  let d=pick_uniform(mix32(rng^0x2c1b3c6du),positives);
  if !d.valid{selected.valid=false;return selected;}
  if d.index==0u{selected.shadowed=q;}
 }
 if positives>0u{selected.shadowed.rgb*=f32(positives);selected.needShadow=true;}
 return selected;
}
`;}

export function giDynamicLocalGenerateWgsl(domain:"world"|"screen"):string{
 const world=domain==="world";
 return /* wgsl */`
${GI_DYNAMIC_LOCAL_REQUEST_WGSL}
${giDynamicLocalSamplerWgsl(true)}
struct PrimaryHit{info:vec4u,surf:vec4u}
${world?"struct PrimaryRay{origin:vec3f,info:u32,direction:vec3f,tMax:f32}":"struct PrimaryRay{origin:vec3f,rayIndex:u32,direction:vec3f,flags:u32}"}
@group(0) @binding(0) var<storage,read> primary:array<PrimaryRay>;
@group(0) @binding(1) var<storage,read> hits:array<PrimaryHit>;
@group(0) @binding(2) var<storage,read> counts:array<u32>;
@group(0) @binding(3) var<storage,read_write> requests:array<DynLocalRequest>;
@group(0) @binding(4) var<storage,read_write> results:array<vec4f>;
@group(0) @binding(5) var<storage,read_write> args:array<atomic<u32>>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=counts[0]||i>=arrayLength(&primary)||i>=arrayLength(&hits)||i>=arrayLength(&results){return;}
 let h=hits[i];if (h.info.x&3u)!=2u{return;}
 if ((h.surf.w>>3u)&3u)==3u{return;}
 if (h.surf.x&0x00ffffffu)==0u&&(h.surf.z&0x00ffffffu)==0u&&((h.surf.w>>3u)&3u)==0u{results[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 results[i]=vec4f(0.0,0.0,0.0,-1.0);
 let ray=primary[i];let n=oct_decode(unpack2x16snorm(h.info.y));
 let p=ray.origin+ray.direction*bitcast<f32>(h.info.z);
 let seed=(${world?"i":"ray.rayIndex"}*747796405u)^bitcast<u32>(ray.direction.x)^(bitcast<u32>(ray.direction.y)*2654435761u)^(bitcast<u32>(ray.direction.z)*2246822519u);
 // Evaluate source irradiance at the true physical hit. Numerical ray origin
 // offset must preserve exactly the selected emitter endpoint, not reselect
 // a center or evaluate a different source point.
 let ro=p+n*0.015;let selection=select_local(p,n,seed);
 if !selection.valid{return;}
 if !selection.needShadow{results[i]=vec4f(selection.unshadowed,1.0);return;}
 let q=selection.shadowed;
 let delta=p+q.direction*q.distance-ro;let t=length(delta);
 let far=bitcast<f32>(bitcast<u32>(t)-1u);
 if !(far>0.002){return;}
 let slot=atomicAdd(&args[3],1u);
 if slot>=arrayLength(&requests){return;}
 results[i]=vec4f(selection.unshadowed,-1.0);
 requests[slot]=DynLocalRequest(vec4f(ro,0.002),vec4f(delta/t,far),vec4u(bitcast<vec3u>(q.rgb),i),vec4f(0.0,0.0,0.0,-1.0));
 atomicMax(&args[0],(slot+64u)/64u);
}
`;
}
export const GI_DYNAMIC_LOCAL_RESET_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){args[0]=0u;args[1]=1u;args[2]=1u;args[3]=0u;}
`;

/** A ray starting inside a qualified medium may not infer a clear infinite
 * source from a straight-line branch. Only an actual strict blocker resolves
 * that branch to zero. Keep other positive path support explicitly pending. */
function giDynamicLocalResolveBodyWgsl(forwardAperture:boolean,strictStraight:boolean):string{
 return `
 if v.w>=0.0{
  ${forwardAperture&&strictStraight?`if results[dst].w<-1.0 {
   if all(v.rgb==vec3f(0.0)){results[dst]=vec4f(results[dst].rgb,1.0);}
   return;
  }`:''}
  results[dst]=vec4f(results[dst].rgb+bitcast<vec3f>(req.weightedDest.xyz)*${forwardAperture?'min(v.rgb,vec3f(-results[dst].w))':'v.rgb'},1.0);
 }
 `;
}
export function giDynamicLocalTraceWgsl(transmissive:boolean,alphaOmm:boolean,withWpo:boolean,partial:boolean,forwardAperture=false,strictStraight=false):string{
 return giMissingLeafFeedbackWgsl(giCwbvh8ShadowInlineWgsl(transmissive,64,1,true,false,false,alphaOmm,false,undefined,false,false,withWpo,false,strictStraight)+/* wgsl */`
${GI_DYNAMIC_LOCAL_REQUEST_WGSL}
@group(0) @binding(0) var<storage,read_write> requests:array<DynLocalRequest>;
@group(0) @binding(1) var<storage,read_write> results:array<vec4f>;
@group(0) @binding(2) var<uniform> args:vec4u;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 let i=id.x;if i>=args.w||i>=arrayLength(&requests){return;}
 let req=requests[i];let v=sh_trace_shadow_ray(req.ro.xyz,req.rd.xyz,req.ro.w,req.rd.w,7u,lid);
 requests[i].visibility=v;
 let dst=req.weightedDest.w;if dst>=arrayLength(&results){return;}
${giDynamicLocalResolveBodyWgsl(forwardAperture,strictStraight)}
}
`,partial);
}
export function giDynamicLocalAlphaEnqueueWgsl(strictStraight=false):string{return /* wgsl */`
${GI_DYNAMIC_LOCAL_REQUEST_WGSL}
${giInlineShadowAlphaAppendWgsl(0,1,2,strictStraight)}
@group(0) @binding(0) var<storage,read> requests:array<DynLocalRequest>;
@group(0) @binding(3) var<uniform> chunk:vec4u;
@group(0) @binding(4) var<uniform> args:vec4u;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg:vec3u,@builtin(num_workgroups) ext:vec3u,@builtin(local_invocation_index) lane:u32){
 let local=(wg.x+ext.x*(wg.y+ext.y*wg.z))*64u+lane;
 if local>=arrayLength(&shi_alpha_requests)/4u{return;}
 let i=chunk.w+local;if i>=args.w||i>=arrayLength(&requests){return;}
 let req=requests[i];if shi_alpha_pending(req.visibility){_=shi_append_alpha(req.visibility,req.ro.xyz,req.rd.xyz,req.ro.w,req.rd.w,7u,true,i);}
}
`;}
export const GI_DYNAMIC_LOCAL_ALPHA_ENQUEUE_WGSL=giDynamicLocalAlphaEnqueueWgsl();
export function giDynamicLocalAlphaResolveWgsl(forwardAperture=false,strictStraight=false):string{return /* wgsl */`
${GI_DYNAMIC_LOCAL_REQUEST_WGSL}
${giInlineShadowAlphaReadWgsl(0,2,3,4)}
@group(0) @binding(0) var<storage,read> requests:array<DynLocalRequest>;
@group(0) @binding(1) var<storage,read_write> results:array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=shi_alpha_count.w||id.x>=arrayLength(&shi_alpha_state)/2u{return;}
 let i=shi_alpha_resolve_id(id.x);if i>=arrayLength(&requests){return;}
 let req=requests[i];let dst=req.weightedDest.w;if dst>=arrayLength(&results){return;}
 let v=shi_alpha_resolve_value(id.x);
${giDynamicLocalResolveBodyWgsl(forwardAperture,strictStraight)}
}
`;}
export const GI_DYNAMIC_LOCAL_ALPHA_RESOLVE_WGSL=giDynamicLocalAlphaResolveWgsl();
