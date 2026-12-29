import {GI_WORLD_CARD_RESIDUAL_WORDS} from "./gi_world_card_radiance.js";
import {NATIVE_F90_SOURCE_POINT,NATIVE_F90_SOURCE_FOOTPRINT,NATIVE_F90_SOURCE_TEXTURE_POINT,NATIVE_INDEPENDENT_SOURCE_POINT,NATIVE_INDEPENDENT_SOURCE_FOOTPRINT,NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT,NATIVE_DIRECTIONAL_SOURCE_POINT,NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT,NATIVE_DIRECTIONAL_SOURCE_FOOTPRINT} from "../../gpu/GpuNativeMaterialPublication.js";
import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl,GI_COMPACT_FACT_ARENA_MAGIC} from "./gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl} from "./gi_scene_material.js";
import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
export const GI_F90_PENDING_TAG=0x46533931;
export const GI_F90_OUTGOING_TAG=0x46533930;
export const GI_GLASS_BOUNDARY_TAG=0x474c4153;
import {GI_CURRENT_FIELD_ENDPOINT_TAG,GI_CURRENT_FIELD_OUTGOING_TAG,GI_CURRENT_SOURCE_DEMAND_TAG,GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG,GI_F90_DEFERRED_TAG,GI_SOURCE_EXACT_TAG_WGSL,NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT,NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT} from "./gi_source_exact_tags.js";
const RECORDS=/* wgsl */`
struct OriginalRay {origin:vec3f,owner:u32,direction:vec3f,last:f32}
struct OriginalHit {info:vec4u,surf:vec4u}
`;
export function giF90CompactWgsl(prefill=false):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${RECORDS}
${GI_SOURCE_EXACT_TAG_WGSL}
@group(0) @binding(0) var<storage,read> original:array<OriginalRay>;
@group(0) @binding(1) var<storage,read_write> hits:array<OriginalHit>;
@group(0) @binding(2) var<storage,read> counts:array<u32>;
@group(0) @binding(3) var<storage,read> optics:array<u32>;
@group(0) @binding(4) var<storage,read_write> receipt:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> sourceMap:array<vec4u>;
@group(0) @binding(6) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(7) var<uniform> cfg:array<vec4u,2>;
@group(0) @binding(8) var<storage,read_write> origins:array<vec4f>;
${prefill?`@group(0) @binding(9) var<storage,read> sourceFacts:array<u32>;
@group(0) @binding(10) var<storage,read_write> compactFacts:array<u32>;
@group(0) @binding(11) var<storage,read> sourceRays:array<GiSceneRay>;
fn source_arena_cap(n:u32,footer:vec4u)->u32{
 if n<28u||footer.z!=${GI_COMPACT_FACT_ARENA_MAGIC}u||footer.x==0u||footer.x>(n-4u)/24u||footer.y<20u*footer.x||footer.y!=n-4u-4u*footer.x{return 0u;}return footer.x;
}
fn source_prefill(lane:u32,i:u32,material:u32,ordinal:u32,boundary:bool,deferred:bool,ray:OriginalRay,far:f32){
 let n=arrayLength(&compactFacts);if n<28u{return;}
 let dstCap=source_arena_cap(n,vec4u(compactFacts[n-4u],compactFacts[n-3u],compactFacts[n-2u],compactFacts[n-1u]));if lane>=dstCap{return;}
 let dst=lane*20u;compactFacts[dst+19u]=0u; // every real new lane invalidates stale prefills
 if cfg[1].z==0u||i>=arrayLength(&sourceRays){return;}
 let originalRay=sourceRays[i];
 if !all(originalRay.originNear.xyz==ray.origin)||!all(originalRay.directionFar.xyz==ray.direction)||originalRay.directionFar.w!=far||!(originalRay.originNear.w>=0.0)||originalRay.originNear.w>originalRay.directionFar.w||originalRay.rules.y!=11u{return;}
 // Exact same currently published geometry ray, material derivative stays the original point contract.
 rays[lane]=GiSceneRay(originalRay.originNear,originalRay.directionFar,vec4u(4u,11u,bitcast<u32>(-1.0),0u));
 let m=arrayLength(&sourceFacts);if m<28u{return;}
 let srcCap=source_arena_cap(m,vec4u(sourceFacts[m-4u],sourceFacts[m-3u],sourceFacts[m-2u],sourceFacts[m-1u]));if srcCap!=cfg[0].x||i>=srcCap{return;}
 let src=i*20u;let t=bitcast<f32>(sourceFacts[src+8u]);
 if sourceFacts[src]!=1u||sourceFacts[src+2u]!=material||sourceFacts[src+8u]!=hits[i].info.z||!(t>=originalRay.originNear.w&&t<=originalRay.directionFar.w){return;}
 if (boundary||deferred)&&(sourceFacts[src+1u]!=ordinal||sourceFacts[src+6u]!=hits[i].info.w){return;}
 for(var j=0u;j<20u;j++){compactFacts[dst+j]=sourceFacts[src+j];}
 compactFacts[dst+19u]|=0x40000000u;
}`:""} // original admitted slots, compact cap, screen, receipt mode
fn source_receipt_word(i:u32)->u32 {return i+select(0u,36u,(cfg[0].w&4u)!=0u&&cfg[0].z!=0u);}
// A hit with a real optical boundary but no supported exact source/identity
// is physical pending work. It cannot be reported as known-zero just because
// there was no runnable compact ray. Actual unknown is preserved in output.
fn source_unsupported_boundary(){
 if (cfg[0].w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(0u)],1u);atomicAdd(&receipt[source_receipt_word(5u)],1u);}
 if (cfg[0].w&32u)!=0u{atomicAdd(&receipt[source_receipt_word(8u)],1u);}
 // Original hit already has kind=0. Keep true ordinal/material/primitive
 // and boundary tag intact for diagnosis; never manufacture a solved hit.
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let k=cfg[1].x+id.x;if id.x>=cfg[1].y{return;}
 var i=k;
 if (cfg[0].w&256u)!=0u{
   let at=4u+${GI_WORLD_CARD_RESIDUAL_WORDS}u*k;
   if k>=counts[3]||at+4u>=arrayLength(&counts){return;}i=counts[at];
 }else if i>=counts[0]{return;}
 if i>=cfg[0].x||i>=arrayLength(&original)||i>=arrayLength(&hits){return;}
 let ray=original[i];
 if cfg[0].z==0u&&(ray.owner&3u)!=0u{return;} // world sun/local visibility must never become a shading ray
 // Current ordinary broad field is an approximate transport product, not an exact request.
 if hits[i].surf.w==${GI_CURRENT_FIELD_OUTGOING_TAG}u||hits[i].surf.w==${GI_CURRENT_FIELD_ENDPOINT_TAG}u||hits[i].surf.w==${GI_CURRENT_SOURCE_DEMAND_TAG}u{return;}
 let boundary=hits[i].surf.w==${GI_GLASS_BOUNDARY_TAG}u;
 let mediumResidual=hits[i].surf.w==${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u;
 let deferred=hits[i].surf.w==${GI_F90_DEFERRED_TAG}u||mediumResidual;
 let kind=hits[i].info.x&3u;if !boundary&&!deferred&&kind!=1u&&kind!=2u{return;}
 let material=select(hits[i].info.x>>2u,hits[i].info.y,boundary||deferred);if (material>=arrayLength(&optics)/12u||material>=0x40000000u){if boundary||deferred{source_unsupported_boundary();}return;}
 let ordinal=hits[i].surf.x;let authored=boundary&&hits[i].surf.y==1u;
 // Nonrefractive OIT/Separate has no supported exact solid closure. It
 // stays Unknown even if the common adapter/profile is unavailable.
 if boundary&&(!authored&&!(bitcast<f32>(optics[material*12u+7u])>0.0)){source_unsupported_boundary();return;}
 if boundary&&ordinal>=0x0fffffffu{source_unsupported_boundary();return;}
 var tag=0u;if material<arrayLength(&optics)/12u{tag=optics[material*12u+5u];}
 let required=boundary||mediumResidual||((kind==1u||kind==2u||deferred)&&gi_source_requires_exact_tag(tag));
 if !required{if deferred{source_unsupported_boundary();}return;}
 if required&&((cfg[0].w&15u)!=0u){atomicAdd(&receipt[source_receipt_word(0u)],1u);}
 // Before any allocation/admission, deny use of the old cache summary.
 // Screen and world already propagate hKind==0 as actual Unknown.
 if required{hits[i].info.x=0u;hits[i].surf=vec4u(select(0u,ordinal,deferred),select(0u,${GI_F90_DEFERRED_TAG}u,deferred),0u,${GI_F90_PENDING_TAG}u);}
 if required&&!boundary&&(tag==${NATIVE_F90_SOURCE_FOOTPRINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_FOOTPRINT}u||tag==${NATIVE_DIRECTIONAL_SOURCE_FOOTPRINT}u){if (cfg[0].w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(2u)],1u);}return;}
 var lane=0u;
 if required{lane=atomicAdd(&receipt[source_receipt_word(1u)],1u);}
 if (cfg[0].w&4u)!=0u{lane=atomicAdd(&receipt[72u],1u);}
 if lane>=cfg[0].y||lane>=arrayLength(&sourceMap)||lane>=arrayLength(&rays)||lane>=arrayLength(&origins){if required&&(cfg[0].w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(3u)],1u);}return;}
 sourceMap[lane]=vec4u(i|select(0u,0x80000000u,(cfg[0].w&4u)!=0u&&cfg[0].z!=0u),material&0x3fffffffu,hits[i].info.z,select(select(tag,${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u,mediumResidual),0x80000000u|ordinal|select(0u,0x40000000u,authored),boundary));
 origins[lane]=vec4f(ray.origin,1.0);
 let far=select(ray.last,512.0,cfg[0].z!=0u);
 // Original actual GI integration ray, same near/far domain. Negative cone
 // marks *no certified derivative*: exact point closure only, on every hop.
 rays[lane]=GiSceneRay(vec4f(ray.origin,0.004),vec4f(ray.direction,far),vec4u(4u,11u,bitcast<u32>(-1.0),0u));
 ${prefill?"source_prefill(lane,i,material,ordinal,boundary,deferred,ray,far);":""}
}
`;}
export const GI_F90_COMPACT_WGSL=giF90CompactWgsl();
/** GPU-only actual source count for a disjoint admitted fallback range. */
export const GI_F90_RANGE_ARGS_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read> counts:array<u32>;
@group(0) @binding(1) var<uniform> cfg:array<vec4u,2>;
@group(0) @binding(2) var<storage,read_write> groups:array<u32>;
@compute @workgroup_size(1) fn main(){
 var actualCount=counts[0];if (cfg[0].w&256u)!=0u{actualCount=counts[3];}
 let upper=min(cfg[0].x,actualCount);
 let count=min(cfg[1].y,upper-min(upper,cfg[1].x));
 groups[0]=(count+63u)/64u;groups[1]=1u;groups[2]=1u;groups[3]=count;
}
`;
export const GI_F90_ARGS_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read> receipt:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@group(0) @binding(2) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(3) var<uniform> cfg:vec4u;
@compute @workgroup_size(1)
fn main(){
 // 72: actual unified compact lanes.
 var demand=receipt[1u];if (cfg.w&4u)!=0u{demand=receipt[72u];}
 let n=min(demand,cfg.y);
 args[0]=(n+31u)/32u;args[1]=1u;args[2]=1u;args[3]=n;
 args[4]=(n+63u)/64u;args[5]=1u;args[6]=1u;args[7]=n;
 args[8]=u32(n>0u);args[9]=1u;args[10]=1u;args[11]=0u;
 var empty:GiSceneRay;
 for(var k=n;k<min(arrayLength(&rays),((n+63u)/64u)*64u);k++){rays[k]=empty;}
}
`;
/** Immutable actual first-source identity/closure proof before the solver
 * reuses shared hit and material scratch on subsequent continuation waves.
 * Material is a 30-bit actual source slot; bit31 is reserved only here for
 * complete first-hit qualification. Original GI opaque hit records provide
 * material/t, boundary records additionally provide ordinal/primitive. */
export function giF90PrimaryProofWgsl(compact=false):string{return /* wgsl */`
${GI_SOURCE_EXACT_TAG_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${RECORDS}
@group(0) @binding(0) var<storage,read_write> sourceMap:array<vec4u>;
@group(0) @binding(1) var<storage,read> originalHits:array<OriginalHit>;
@group(0) @binding(2) var<storage,read> exactHits:array<${compact?"u32":"GiSceneHit"}>;
@group(0) @binding(3) var<storage,read> exactMaterial:array<${compact?"u32":"GiSecondaryMaterial"}>;
${compact?giCompactFactArenaWgsl("exactHits")+giCompactMaterialArenaWgsl("exactMaterial"):""}
@group(0) @binding(4) var<uniform> args:vec4u;
@group(0) @binding(5) var<uniform> cfg:vec4u;
@group(0) @binding(6) var<storage,read_write> receipt:array<atomic<u32>>;
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=arrayLength(&sourceMap)||i>=${compact?"gi_compact_hit_capacity()":"arrayLength(&exactHits)"}||i>=${compact?"gi_compact_material_capacity()":"arrayLength(&exactMaterial)"}{return;}
 let map=sourceMap[i];if (cfg.w&4u)!=0u&&((map.x>>31u)!=cfg.z){return;}
 let originalIndex=map.x&0x7fffffffu;if originalIndex>=arrayLength(&originalHits)||originalHits[originalIndex].surf.w!=${GI_F90_PENDING_TAG}u{return;}
 // The compact producer overwrites the entire map for every admitted lane.
 // Clear proof explicitly before evaluating this actual first-hit identity.
 sourceMap[i].y=map.y&0x7fffffffu;
 let boundary=(map.w&0x80000000u)!=0u;
 let h=${compact?"gi_compact_fact_load(i,gi_compact_hit_capacity())":"exactHits[i]"};let m=${compact?"gi_compact_material_load(i)":"exactMaterial[i]"};let kind=bitcast<u32>(m.glossy.w);let authored=(map.w&0x40000000u)!=0u;
 let actualRefractive=m.energy.w==1.0&&(kind==6u||kind==7u);
 let actualAuthored=authored&&(h.identity.w&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u&&m.energy.w==2.0&&(kind==3u||kind==4u);
 let independent=map.w==${NATIVE_INDEPENDENT_SOURCE_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT}u||
   map.w==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT}u;
 let fractional=map.w==${NATIVE_F90_SOURCE_POINT}u||map.w==${NATIVE_F90_SOURCE_TEXTURE_POINT}u;
 let directional=gi_source_eon_field_tag(map.w)||map.w==${NATIVE_DIRECTIONAL_SOURCE_POINT}u||map.w==${NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT}u;
 let opaqueClosure=m.energy.w==1.0&&(h.identity.w&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)==0u&&
   ((independent&&(kind==1u||kind==2u))||((fractional||directional)&&(kind==0u||kind==5u)));
 let mediaOrdinary=map.w==${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u&&(h.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)==0u&&
   ((m.energy.w==1.0&&(kind<=2u||kind==5u))||(m.energy.w==2.0&&(kind==3u||kind==4u)));
 let closureOK=select(opaqueClosure||mediaOrdinary,actualRefractive||actualAuthored,boundary);
 let actualHit=h.identity.x==1u;
 let materialOK=h.identity.z==(map.y&0x3fffffffu);let ordinalOK=h.identity.y==(map.w&0x0fffffffu);let primitiveOK=h.geometry.z==originalHits[originalIndex].info.w;
 let distanceOK=actualHit&&h.surface.x>0.0&&h.surface.x<=3.402823466e38&&
   abs(h.surface.x-bitcast<f32>(map.z))<=max(1.0e-6,abs(h.surface.x)*2.0e-6);
 let deferred=originalHits[originalIndex].surf.y==${GI_F90_DEFERRED_TAG}u;
 let deferredIdentity=!deferred||(h.identity.y==originalHits[originalIndex].surf.x&&primitiveOK);
 let qualified=actualHit&&materialOK&&distanceOK&&closureOK&&deferredIdentity&&(!boundary||(ordinalOK&&primitiveOK));
 if qualified{sourceMap[i].y=map.y|0x80000000u;sourceMap[i].z=bitcast<u32>(h.surface.x);}
 if (cfg.w&33u)==0u{return;}
 let detailBase=select(0u,36u,(cfg.w&4u)!=0u&&cfg.z!=0u);
 atomicAdd(&receipt[detailBase+33u],1u);
 if qualified{atomicAdd(&receipt[detailBase+34u],1u);}else{atomicAdd(&receipt[detailBase+35u],1u);}
 if (cfg.w&32u)!=0u{
   if !qualified{
     if !actualHit{atomicAdd(&receipt[detailBase+26u],1u);}
     if !materialOK{atomicAdd(&receipt[detailBase+27u],1u);}
     if !distanceOK{atomicAdd(&receipt[detailBase+28u],1u);}
     if !closureOK{atomicAdd(&receipt[detailBase+29u],1u);}
     if !deferredIdentity{atomicAdd(&receipt[detailBase+30u],1u);}
     if boundary&&(!ordinalOK||!primitiveOK){atomicAdd(&receipt[detailBase+31u],1u);}
   }
   return;
 }
 if !boundary{return;}
 atomicAdd(&receipt[8],1u);
 if actualHit{atomicAdd(&receipt[9],1u);}
 if actualHit&&materialOK&&ordinalOK&&primitiveOK{atomicAdd(&receipt[10],1u);}
 if closureOK{atomicAdd(&receipt[11],1u);}
 if distanceOK{atomicAdd(&receipt[12],1u);}
 if h.surface.w!=0.0{atomicAdd(&receipt[14],1u);}
 if actualHit&&materialOK{atomicAdd(&receipt[23],1u);}
 if actualHit&&ordinalOK{atomicAdd(&receipt[24],1u);}
 if actualHit&&primitiveOK{atomicAdd(&receipt[25],1u);}
 if !actualHit||!materialOK||!ordinalOK||!primitiveOK{
   let mismatch=atomicAdd(&receipt[32],1u);
   if mismatch==0u{
     atomicStore(&receipt[26],map.y);atomicStore(&receipt[27],h.identity.z);
     atomicStore(&receipt[28],map.w&0x0fffffffu);atomicStore(&receipt[29],h.identity.y);
     atomicStore(&receipt[30],originalHits[originalIndex].info.w);atomicStore(&receipt[31],h.geometry.z);
   }
 }
}
`;}
export const GI_F90_PRIMARY_PROOF_WGSL=giF90PrimaryProofWgsl();
export function giF90ApplyWgsl():string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${RECORDS}
@group(0) @binding(0) var<storage,read_write> hits:array<OriginalHit>;
@group(0) @binding(1) var<storage,read> sourceMap:array<vec4u>;
@group(0) @binding(2) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(4) var<uniform> args:vec4u;
@group(0) @binding(5) var<storage,read_write> receipt:array<atomic<u32>>;
@group(0) @binding(6) var<uniform> cfg:vec4u;
@group(0) @binding(7) var<storage,read> pathWords:array<u32>;
fn source_receipt_word(i:u32)->u32 {return i+select(0u,36u,(cfg.w&4u)!=0u&&cfg.z!=0u);}
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=arrayLength(&sourceMap)||i>=arrayLength(&outgoing){return;}
 let map=sourceMap[i];if (cfg.w&4u)!=0u&&((map.x>>31u)!=cfg.z){return;}
 let originalIndex=map.x&0x7fffffffu;if originalIndex>=arrayLength(&hits)||hits[originalIndex].surf.w!=${GI_F90_PENDING_TAG}u{return;}
 let value=outgoing[i];let boundary=(map.w&0x80000000u)!=0u;
 if boundary{
   if (cfg.w&1u)!=0u{
     if value.w==2.0{atomicAdd(&receipt[13],1u);}
     let capacity=pathWords[0];let b=4u+i*16u;
     if i<capacity&&b+16u<=arrayLength(&pathWords){
       let state=pathWords[b];if state<=2u{atomicAdd(&receipt[15u+state],1u);}
       if (pathWords[1]&2u)!=0u{let mediumAt=4u+capacity*16u+i*4u;if pathWords[mediumAt+2u]==1u{atomicAdd(&receipt[18],1u);}if pathWords[mediumAt]>0u{atomicAdd(&receipt[19],1u);}}
       if pathWords[b+2u]>=2u{atomicAdd(&receipt[20],1u);}
     }
   }
 }
 // Only the immutable first-hit receipt may qualify this actual source.
 // The common hit and sidecar scratch now hold arbitrary continuation hits.
 let estimated=value.w==3.0&&(cfg.w&16u)!=0u;
 if (map.y&0x80000000u)==0u||(value.w!=2.0&&!estimated)||
    !all(value.rgb>=vec3f(0.0))||!all(value.rgb<=vec3f(3.402823466e38)){
   if (cfg.w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(5u)],1u);}
   if (cfg.w&32u)!=0u{
     if (map.y&0x80000000u)==0u{atomicAdd(&receipt[source_receipt_word(9u)],1u);}
     else if value.w!=2.0&&!estimated{atomicAdd(&receipt[source_receipt_word(10u)],1u);}
     else{atomicAdd(&receipt[source_receipt_word(11u)],1u);}
     let start=4u+i*16u;
     if start<arrayLength(&pathWords){
       let state=pathWords[start];
       if state<=3u{atomicAdd(&receipt[source_receipt_word(12u+state)],1u);}
       if state==3u&&start+2u<arrayLength(&pathWords){
         let marker=pathWords[start+1u];
         let reason=select(0xffffffffu,marker&0xffffffu,(marker&0xff000000u)==0xfd000000u&&(marker&0xffffffu)!=0u);
         if atomicCompareExchangeWeak(&receipt[source_receipt_word(16u)],0u,reason).exchanged{
           atomicStore(&receipt[source_receipt_word(24u)],map.w);
           atomicStore(&receipt[source_receipt_word(25u)],map.y&0x3fffffffu);
           atomicStore(&receipt[source_receipt_word(32u)],pathWords[start+2u]);
         }
       }
     }
     if boundary{atomicAdd(&receipt[source_receipt_word(17u)],1u);}
     else if map.w==${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u{atomicAdd(&receipt[source_receipt_word(18u)],1u);}
     else{atomicAdd(&receipt[source_receipt_word(19u)],1u);}
   }
   return;
 }
 if (cfg.w&32u)!=0u{atomicAdd(&receipt[source_receipt_word(select(20u,21u,estimated))],1u);}
 var depth=0u;
 if estimated&&cfg.z==0u&&4u+i*16u+1u<arrayLength(&pathWords){
   let marker=pathWords[4u+i*16u+1u];
   if (marker&0xff000000u)==0xfe000000u{depth=min(8u,1u+(marker&255u));}
 }
 hits[originalIndex].info=vec4u(1u|((map.y&0x3fffffffu)<<2u),0u,map.z,depth);
 hits[originalIndex].surf=vec4u(bitcast<vec3u>(value.rgb),select(${GI_F90_OUTGOING_TAG}u,${GI_CURRENT_FIELD_OUTGOING_TAG}u,estimated));
 if (cfg.w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(4u)],1u);}
 if((cfg.w&1u)!=0u){if boundary{atomicAdd(&receipt[21],1u);if any(value.rgb>vec3f(0.0)){atomicAdd(&receipt[22],1u);}}atomicMax(&receipt[source_receipt_word(6u)],bitcast<u32>(max(value.r,max(value.g,value.b))));if(map.w==${NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT}u||map.w==${NATIVE_F90_SOURCE_TEXTURE_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT}u){atomicAdd(&receipt[source_receipt_word(7u)],1u);}}
}
`;}
export const GI_F90_APPLY_WGSL=giF90ApplyWgsl();
