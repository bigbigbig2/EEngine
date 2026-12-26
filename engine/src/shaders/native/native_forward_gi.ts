/** Private forward receiver optical publication, not opaque screen GI.
 * Existing fragment texture slots are retained (no new storage binding).
 *
 * heads RGBA32Uint linear texels: 0 [magic, mode, width, height],
 * 1 [frameIndex, capacity, indirectEnabled, visibilityPolicy], then one per actual output
 * pixel [firstRecord, count, pendingOverflow, reserved].
 * records RGBA32Uint one texel per receiver:
 * [nextRecord, instanceSlot, exact ABI5 descriptor/primitive, reverseZBits].
 * results RGBA32Float six texels per receiver: [all outgoing RGB, state],
 * [diffuse inclusive fuzz RGB, 0], [base glossy RGB, 0], [coat RGB, 0],
 * [direct RGB, directState], [actual alpha, 0, 0, 0].
 * All terms already include their actual BRDF/visibility/incident estimate,
 * not a borrowed background probe or a radiance to multiply by DFG again.
 */
export const NATIVE_FORWARD_GI_BINDINGS = Object.freeze([40,41,42] as const);
export const NATIVE_FORWARD_GI_MAGIC=0x45464731;
export const NATIVE_FORWARD_GI_MODE=Object.freeze({Pending:0,Disabled:1,Active:2});
export const NATIVE_FORWARD_GI_READY=2;
export const NATIVE_FORWARD_GI_RESULT_TEXELS=6;
export const NATIVE_FORWARD_GI_RECORD_BYTES=144;
export const NATIVE_FORWARD_GI_NULL=0xffffffff;

export const NATIVE_FORWARD_GI_WGSL=/* wgsl */ `
@group(1) @binding(${NATIVE_FORWARD_GI_BINDINGS[0]}) var forward_gi_heads:texture_2d<u32>;
@group(1) @binding(${NATIVE_FORWARD_GI_BINDINGS[1]}) var forward_gi_records:texture_2d<u32>;
@group(1) @binding(${NATIVE_FORWARD_GI_BINDINGS[2]}) var forward_gi_results:texture_2d<f32>;
// Native fragment owns this exact frozen identity and depth, not the opaque
// depth/normal behind it. Unset identity fails closed when GI is active.
var<private> native_forward_receiver_identity:vec2u;
var<private> native_forward_receiver_depth:u32;
var<private> native_forward_receiver_valid:bool;
var<private> native_forward_analytic_environment:bool;
struct NativeForwardGiResult { state:u32, found:bool, outgoing:vec3f, diffuse:vec3f, glossy:vec3f, coat:vec3f, direct:vec3f, alpha:f32, directReady:bool, indirectEnabled:bool, visibilityEnabled:bool };
fn native_forward_coord(index:u32, size:vec2u)->vec2i {
  return vec2i(i32(index%size.x),i32(index/size.x));
}
fn native_forward_gi_lookup(pixel:vec2u,viewport:vec2u,frameIndex:u32)->NativeForwardGiResult{
  var pending:NativeForwardGiResult;
  pending.indirectEnabled=true;
  pending.visibilityEnabled=true;
  let hs=textureDimensions(forward_gi_heads);
  if(hs.x==0u||hs.y==0u||hs.x*hs.y<2u){return pending;}
  let h=textureLoad(forward_gi_heads,vec2i(0),0);
  if(h.x!=${NATIVE_FORWARD_GI_MAGIC}u){return pending;}
  let generation=textureLoad(forward_gi_heads,native_forward_coord(1u,hs),0);
  if(generation.x!=frameIndex){return pending;}
  if(h.y==${NATIVE_FORWARD_GI_MODE.Disabled}u){pending.state=${NATIVE_FORWARD_GI_MODE.Disabled}u;pending.indirectEnabled=false;return pending;}
  if(h.y!=${NATIVE_FORWARD_GI_MODE.Active}u||any(h.zw!=viewport)||any(pixel>=viewport)){return pending;}
  if(generation.z>1u||generation.w>1u){return pending;}
  pending.indirectEnabled=generation.z!=0u;
  pending.visibilityEnabled=generation.w!=0u;
  let headIndex=2u+pixel.y*viewport.x+pixel.x;
  if(headIndex>=hs.x*hs.y){return pending;}
  let head=textureLoad(forward_gi_heads,native_forward_coord(headIndex,hs),0);
  let rs=textureDimensions(forward_gi_records);
  let vs=textureDimensions(forward_gi_results);
  let capacity=min(generation.y,min(rs.x*rs.y,(vs.x*vs.y)/${NATIVE_FORWARD_GI_RESULT_TEXELS}u));
  if(head.z!=0u||head.y>capacity){return pending;}
  if(!native_forward_receiver_valid){return pending;}
  var record=head.x;
  var found=${NATIVE_FORWARD_GI_NULL}u;
  for(var visited=0u;visited<head.y;visited++){
    if(record>=capacity){return pending;}
    let r=textureLoad(forward_gi_records,native_forward_coord(record,rs),0);
    if(all(r.yz==native_forward_receiver_identity)&&r.w==native_forward_receiver_depth){
      if(found!=${NATIVE_FORWARD_GI_NULL}u){return pending;}
      found=record;
    }
    record=r.x;
  }
  if(record!=${NATIVE_FORWARD_GI_NULL}u||found==${NATIVE_FORWARD_GI_NULL}u){return pending;}
  let index=found*${NATIVE_FORWARD_GI_RESULT_TEXELS}u;
  let capturedDirect=textureLoad(forward_gi_results,native_forward_coord(index+4u,vs),0);
  let alpha=textureLoad(forward_gi_results,native_forward_coord(index+5u,vs),0).x;
  if(!(alpha>0.0&&alpha<=1.0)){return pending;}
  pending.found=true;
  pending.alpha=alpha;
  let directFinite=all(abs(capturedDirect.rgb)<=vec3f(3.402823466e38))&&all(capturedDirect.rgb>=vec3f(0.0));
  pending.directReady=capturedDirect.w==f32(${NATIVE_FORWARD_GI_READY}u)&&directFinite;
  // Direct may be only a known physical subset; its readiness is separate
  // from that known RGB. Never replace missing light by unshadowed energy.
  pending.direct=select(vec3f(0.0),capturedDirect.rgb,directFinite);
  let allResult=textureLoad(forward_gi_results,native_forward_coord(index,vs),0);
  if(allResult.w!=f32(${NATIVE_FORWARD_GI_READY}u)||!all(abs(allResult.rgb)<=vec3f(3.402823466e38))||any(allResult.rgb<vec3f(0.0))){return pending;}
  let d=textureLoad(forward_gi_results,native_forward_coord(index+1u,vs),0).rgb;
  let s=textureLoad(forward_gi_results,native_forward_coord(index+2u,vs),0).rgb;
  let c=textureLoad(forward_gi_results,native_forward_coord(index+3u,vs),0).rgb;
  if(!all(abs(d)<=vec3f(3.402823466e38))||!all(abs(s)<=vec3f(3.402823466e38))||!all(abs(c)<=vec3f(3.402823466e38))||
    any(d<vec3f(0.0))||any(s<vec3f(0.0))||any(c<vec3f(0.0))){return pending;}
  return NativeForwardGiResult(${NATIVE_FORWARD_GI_READY}u,true,allResult.rgb,d,s,c,pending.direct,pending.alpha,pending.directReady,pending.indirectEnabled,pending.visibilityEnabled);
}
`;

/** One actual fragment storage binding, 256-byte-aligned internal ranges for
 * the compute incident/texture publisher. Both producer and consumer retain
 * actual layer identity; bounded overflow remains pending. */
export const NATIVE_FORWARD_GI_ARENA_BINDING=15;
export const NATIVE_FORWARD_GI_HEADER_WORDS=64;
export const NATIVE_FORWARD_GI_RECORD_WORDS=36;
export const NATIVE_FORWARD_GI_CAPTURE_WGSL=/* wgsl */ `
@group(0) @binding(${NATIVE_FORWARD_GI_ARENA_BINDING}) var<storage,read_write> forward_receiver_arena:array<atomic<u32>>;
fn native_forward_capture_indirect_enabled(viewport:vec2u,frameIndex:u32)->bool{
  // Only the explicitly disabled current product permits analytic IBL.
  // A stale/invalid header cannot authorize a guessed sky contribution.
  if(arrayLength(&forward_receiver_arena)<${NATIVE_FORWARD_GI_HEADER_WORDS}u){return true;}
  let dims=vec2u(atomicLoad(&forward_receiver_arena[2]),atomicLoad(&forward_receiver_arena[3]));
  if(any(dims!=viewport)||atomicLoad(&forward_receiver_arena[6])!=frameIndex){return true;}
  return atomicLoad(&forward_receiver_arena[8])!=0u;
}
fn native_forward_capture_visibility_enabled(viewport:vec2u,frameIndex:u32)->bool{
  // The explicit user visibility policy is different from unavailable
  // shadow allocation. Unknown header always retains authored shadow demand.
  if(arrayLength(&forward_receiver_arena)<${NATIVE_FORWARD_GI_HEADER_WORDS}u){return true;}
  let dims=vec2u(atomicLoad(&forward_receiver_arena[2]),atomicLoad(&forward_receiver_arena[3]));
  if(any(dims!=viewport)||atomicLoad(&forward_receiver_arena[6])!=frameIndex){return true;}
  return atomicLoad(&forward_receiver_arena[9])!=0u;
}
fn native_forward_record_vec(base:u32,offset:u32,v:vec4f){
  let words=bitcast<vec4u>(v);
  for(var c=0u;c<4u;c++){atomicStore(&forward_receiver_arena[base+offset+c],words[c]);}
}
fn native_forward_receiver_append(pixel:vec2u,viewport:vec2u,frameIndex:u32,key:vec2u,depth:u32,position:vec3f,alpha:f32,
    geom:vec3f,footprint:f32,normal:vec3f,wo:vec3f,material:StandardMaterial,direct:vec3f,receivesShadow:bool,localPending:bool,otherPending:bool){
  let dims=vec2u(atomicLoad(&forward_receiver_arena[2]),atomicLoad(&forward_receiver_arena[3]));
  if(any(dims!=viewport)||atomicLoad(&forward_receiver_arena[6])!=frameIndex||any(pixel>=dims)){atomicAdd(&forward_receiver_arena[1],1u);return;}
  let pixelCount=dims.x*dims.y;
  let head=${NATIVE_FORWARD_GI_HEADER_WORDS}u+4u*(pixel.y*dims.x+pixel.x);
  let recordBase=(${NATIVE_FORWARD_GI_HEADER_WORDS}u+4u*pixelCount+63u)&~63u;
  let cap=min(atomicLoad(&forward_receiver_arena[4]),(arrayLength(&forward_receiver_arena)-min(recordBase,arrayLength(&forward_receiver_arena)))/${NATIVE_FORWARD_GI_RECORD_WORDS}u);
  var entry=atomicLoad(&forward_receiver_arena[0]);
  loop{
    if(entry>=cap){
      atomicAdd(&forward_receiver_arena[1],1u);
      atomicStore(&forward_receiver_arena[head+2u],1u);return;
    }
    let r=atomicCompareExchangeWeak(&forward_receiver_arena[0],entry,entry+1u);
    if(r.exchanged){break;}
    entry=r.old_value;
  }
  let prevPlus=atomicExchange(&forward_receiver_arena[head],entry+1u);
  atomicAdd(&forward_receiver_arena[head+1u],1u);
  let base=recordBase+entry*${NATIVE_FORWARD_GI_RECORD_WORDS}u;
  atomicStore(&forward_receiver_arena[base],select(prevPlus-1u,${NATIVE_FORWARD_GI_NULL}u,prevPlus==0u));
  atomicStore(&forward_receiver_arena[base+1u],key.x);
  atomicStore(&forward_receiver_arena[base+2u],key.y);
  atomicStore(&forward_receiver_arena[base+3u],depth);
  native_forward_record_vec(base,4u,vec4f(position,alpha));
  native_forward_record_vec(base,8u,vec4f(geom,footprint));
  native_forward_record_vec(base,12u,vec4f(normal,material.roughness));
  // The existing exact ordinary direct evaluator accepts these fields.
  // Additional closures and authored occlusion are not silently discarded.
  let baseOnly=material.coatFactor==0.0 && material.fuzzWeight==0.0 &&
    material.anisotropyStrength==0.0 && material.thinFilmWeight==0.0 &&
    material.translucencyWeight==0.0 && material.independentKind==0u &&
    all(material.f82Tint==vec3f(1.0));
  let zero=baseOnly && all(material.diffuse==vec3f(0.0)) &&
    all(material.specularF0==vec3f(0.0)) && material.specularF90==0.0;
  let finite=all(abs(position)<vec3f(1.0e20)) && footprint>0.0 && footprint<1.0e20 &&
    all(abs(normal)<=vec3f(1.0001)) && all(abs(geom)<=vec3f(1.0001)) && all(abs(wo)<=vec3f(1.0001));
  let closure=select(0u,select(1u,2u,zero),baseOnly&&finite);
  native_forward_record_vec(base,16u,vec4f(wo,bitcast<f32>(closure|select(0u,256u,receivesShadow))));
  native_forward_record_vec(base,20u,vec4f(material.diffuse,material.diffuseRoughness));
  native_forward_record_vec(base,24u,vec4f(material.specularF0,material.specularF90));
  native_forward_record_vec(base,28u,vec4f(material.energyCompensation,material.occlusion));
  let directFinite=all(abs(direct)<=vec3f(3.402823466e38)) && all(direct>=vec3f(0.0));
  // Status 1 owes only local shadow samples. Other defects cannot be
  // promoted by solving local visibility; known partial direct RGB stays.
  let other=atomicLoad(&forward_receiver_arena[5])==0u || otherPending || !directFinite;
  let directState=select(select(f32(${NATIVE_FORWARD_GI_READY}u),1.0,localPending),0.0,other);
  native_forward_record_vec(base,32u,vec4f(select(vec3f(0.0),direct,directFinite),directState));
}
`;
