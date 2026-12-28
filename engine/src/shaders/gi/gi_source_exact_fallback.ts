import {NATIVE_F90_SOURCE_POINT,NATIVE_F90_SOURCE_FOOTPRINT,NATIVE_F90_SOURCE_TEXTURE_POINT,NATIVE_INDEPENDENT_SOURCE_POINT,NATIVE_INDEPENDENT_SOURCE_FOOTPRINT,NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT} from "../../gpu/GpuNativeMaterialPublication.js";
import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl,GI_COMPACT_FACT_ARENA_MAGIC} from "./gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl} from "./gi_scene_material.js";
import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
export const GI_F90_PENDING_TAG=0x46533931;
export const GI_F90_OUTGOING_TAG=0x46533930;
export const GI_GLASS_BOUNDARY_TAG=0x474c4153;
import {GI_CURRENT_FIELD_ENDPOINT_TAG,GI_CURRENT_FIELD_OUTGOING_TAG,GI_F90_DEFERRED_TAG,GI_SOURCE_EXACT_TAG_WGSL,NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT,NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT} from "./gi_source_exact_tags.js";
import {GI_SURFACE_CACHE_U_CELLS_RESPONSE,GI_SURFACE_CACHE_SOURCE_WORDS,GI_SURFACE_CACHE_DIRECT_BIT,GI_SURFACE_CACHE_WAS_DIRECT_BIT,GI_SURFACE_CACHE_CHART_DEMAND_BIT,GI_SURFACE_CACHE_WAS_CHART_DEMAND_BIT,GI_SURFACE_CACHE_CAPACITY,GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS,GI_SURFACE_CACHE_PHYSICAL_CHART_WORDS} from "./gi_surface_cache.js";
import {giSurfaceDirectRecordWgsl} from "./gi_surface_direct_abi.js";
const RECORDS=/* wgsl */`
struct OriginalRay {origin:vec3f,owner:u32,direction:vec3f,last:f32}
struct OriginalHit {info:vec4u,surf:vec4u}
`;
export function giF90CompactWgsl(prefill=false,observer=false):string{return /* wgsl */`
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
 ${observer?`
${giSurfaceDirectRecordWgsl("ChartCellDirect","irr","rays","flags")}
@group(0) @binding(12) var<storage,read> chartCells:array<ChartCellDirect>;
@group(0) @binding(13) var<storage,read> chartGeometry:array<u32>;
@group(0) @binding(14) var<storage,read> chartLife:array<u32>;
@group(0) @binding(15) var<storage,read_write> chartStaging:array<vec4f>;
fn chart_hash(v:u32)->u32 {var x=v;x=(x^(x>>16u))*0x7feb352du;x=(x^(x>>15u))*0x846ca68bu;return x^(x>>16u);}
fn chart_oct(d:vec3f)->u32{
 var n=d/(abs(d.x)+abs(d.y)+abs(d.z));
 if n.z<0.0{n=vec3f((1.0-abs(n.yx))*select(vec2f(-1.0),vec2f(1.0),n.xy>=vec2f(0.0)),n.z);}
 return pack2x16snorm(n.xy);
}
fn chart_selected(i:u32,ray:OriginalRay)->bool{
 let lane=ray.owner>>8u;
 if cfg[0].z!=0u||lane>=arrayLength(&chartCells){return false;}
 let cell=chartCells[lane];let slot=cell.flags.w&0x3fffffffu;
 if slot>=arrayLength(&chartLife)||cell.rays.y==0u{return false;}
 // Independent physical observations use the actual cached integration
 // point and the real birth source. They are not the older STRICT point-
 // incident witness, so texture-normal displacement need not be 1e-6.
 // The actual consumer separately checks same source and local geometry.
 let source=${GI_SURFACE_CACHE_CAPACITY}u*9u+slot*${GI_SURFACE_CACHE_SOURCE_WORDS}u;
 if source+6u>=arrayLength(&chartGeometry)||chartGeometry[source]==0u{return false;}
 // Only actual direct receiver support or current/prior secondary chart
 // demand; no separate full-cache observation campaign.
 if (chartLife[slot]&(${GI_SURFACE_CACHE_DIRECT_BIT}u|${GI_SURFACE_CACHE_WAS_DIRECT_BIT}u|${GI_SURFACE_CACHE_CHART_DEMAND_BIT}u|${GI_SURFACE_CACHE_WAS_CHART_DEMAND_BIT}u))==0u{return false;}
 let publication=${GI_SURFACE_CACHE_CAPACITY}u*(${GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS}u+${GI_SURFACE_CACHE_PHYSICAL_CHART_WORDS}u);
 if publication+3u>=arrayLength(&chartGeometry)||chartGeometry[publication+2u]!=1u{return false;}
 let frame=chartGeometry[publication+1u];let epoch=chartGeometry[publication];
 let selected=cell.rays.x+chart_hash(slot^chart_hash(frame+0x91b7c3d5u))%cell.rays.y;
 if i!=selected{return false;}
 let at=3u*${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u+2u*lane;
 if at+1u>=arrayLength(&chartStaging){return false;}
 chartStaging[at]=bitcast<vec4f>(vec4u(epoch,frame,chart_oct(ray.direction),1u));
 atomicAdd(&receipt[73u],1u);
 return true;
}
fn chart_origin(ray:OriginalRay)->vec3f{
 let slot=chartCells[ray.owner>>8u].flags.w&0x3fffffffu;let b=slot*4u;
 return bitcast<vec3f>(vec3u(chartGeometry[b],chartGeometry[b+1u],chartGeometry[b+2u]));
}
`:""}
${prefill?`@group(0) @binding(9) var<storage,read> sourceFacts:array<u32>;
@group(0) @binding(10) var<storage,read_write> compactFacts:array<u32>;
@group(0) @binding(11) var<storage,read> sourceRays:array<GiSceneRay>;
fn source_arena_cap(n:u32,footer:vec4u)->u32{
 if n<28u||footer.z!=${GI_COMPACT_FACT_ARENA_MAGIC}u||footer.x==0u||footer.x>(n-4u)/24u||footer.y<20u*footer.x||footer.y!=n-4u-4u*footer.x{return 0u;}return footer.x;
}
fn source_prefill(lane:u32,i:u32,material:u32,ordinal:u32,boundary:bool,deferred:bool,ray:OriginalRay,far:f32,observationOnly:bool){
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
 if observationOnly{if sourceFacts[src]>1u{return;}}else{if sourceFacts[src]!=1u||sourceFacts[src+2u]!=material||sourceFacts[src+8u]!=hits[i].info.z||!(t>=originalRay.originNear.w&&t<=originalRay.directionFar.w){return;}}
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
 // Original hit already has kind=0. Keep true ordinal/material/primitive
 // and boundary tag intact for diagnosis; never manufacture a solved hit.
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=cfg[1].x+id.x;if id.x>=cfg[1].y||i>=min(cfg[0].x,counts[0])||i>=arrayLength(&original)||i>=arrayLength(&hits){return;}
 let ray=original[i];
 if cfg[0].z==0u&&(ray.owner&3u)!=0u{return;} // world sun/local visibility must never become a shading ray
 // Current ordinary broad field is an approximate transport product, not an exact request.
 if hits[i].surf.w==${GI_CURRENT_FIELD_OUTGOING_TAG}u||hits[i].surf.w==${GI_CURRENT_FIELD_ENDPOINT_TAG}u{return;}
 let boundary=hits[i].surf.w==${GI_GLASS_BOUNDARY_TAG}u;
 let deferred=hits[i].surf.w==${GI_F90_DEFERRED_TAG}u;
 let kind=hits[i].info.x&3u;let observing=${observer?"chart_selected(i,ray)":"false"};if !observing&&!boundary&&!deferred&&kind!=1u&&kind!=2u{return;}
 let material=select(hits[i].info.x>>2u,hits[i].info.y,boundary||deferred);if (material>=arrayLength(&optics)/12u||material>=0x40000000u)&&(boundary||deferred||!observing){if boundary||deferred{source_unsupported_boundary();}return;}
 let ordinal=hits[i].surf.x;let authored=boundary&&hits[i].surf.y==1u;
 // Nonrefractive OIT/Separate has no supported exact solid closure. It
 // stays Unknown even if the common adapter/profile is unavailable.
 if boundary&&(!authored&&!(bitcast<f32>(optics[material*12u+7u])>0.0)){source_unsupported_boundary();return;}
 if boundary&&ordinal>=0x0fffffffu{source_unsupported_boundary();return;}
 var tag=0u;if material<arrayLength(&optics)/12u{tag=optics[material*12u+5u];}
 let required=boundary||((kind==1u||kind==2u||deferred)&&gi_source_requires_exact_tag(tag));let observationOnly=observing&&!required;
 if !required&&!observing{if deferred{source_unsupported_boundary();}return;}
 if required&&((cfg[0].w&15u)!=0u){atomicAdd(&receipt[source_receipt_word(0u)],1u);}
 // Before any allocation/admission, deny use of the old cache summary.
 // Screen and world already propagate hKind==0 as actual Unknown.
 if required{hits[i].info.x=0u;hits[i].surf=vec4u(select(0u,ordinal,deferred),select(0u,${GI_F90_DEFERRED_TAG}u,deferred),0u,${GI_F90_PENDING_TAG}u);}
 if required&&!boundary&&(tag==${NATIVE_F90_SOURCE_FOOTPRINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_FOOTPRINT}u){if (cfg[0].w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(2u)],1u);}return;}
 var lane=0u;
 if required{lane=atomicAdd(&receipt[source_receipt_word(1u)],1u);}
 if (cfg[0].w&12u)!=0u{lane=atomicAdd(&receipt[72u],1u);}
 if lane>=cfg[0].y||lane>=arrayLength(&sourceMap)||lane>=arrayLength(&rays)||lane>=arrayLength(&origins){if required&&(cfg[0].w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(3u)],1u);}return;}
 if observationOnly{atomicAdd(&receipt[75u],1u);}
 sourceMap[lane]=vec4u(i|select(0u,0x80000000u,(cfg[0].w&4u)!=0u&&cfg[0].z!=0u),(material&0x3fffffffu)|select(0u,0x40000000u,observing),hits[i].info.z,select(select(tag,0x80000000u|ordinal|select(0u,0x40000000u,authored),boundary),0x20000000u,observationOnly));
 origins[lane]=vec4f(ray.origin,1.0);
 ${observer?"if observing{origins[lane]=vec4f(chart_origin(ray),1.0);}":""}
 let far=select(ray.last,512.0,cfg[0].z!=0u);
 // Original actual GI integration ray, same near/far domain. Negative cone
 // marks *no certified derivative*: exact point closure only, on every hop.
 rays[lane]=GiSceneRay(vec4f(ray.origin,0.004),vec4f(ray.direction,far),vec4u(4u,11u,bitcast<u32>(-1.0),0u));
 ${prefill?"source_prefill(lane,i,material,ordinal,boundary,deferred,ray,far,observationOnly);":""}
}
`;}
export const GI_F90_COMPACT_WGSL=giF90CompactWgsl();
/** GPU-only actual source count for a disjoint admitted fallback range. */
export const GI_F90_RANGE_ARGS_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read> counts:array<u32>;
@group(0) @binding(1) var<uniform> cfg:array<vec4u,2>;
@group(0) @binding(2) var<storage,read_write> groups:array<u32>;
@compute @workgroup_size(1) fn main(){
 let upper=min(cfg[0].x,counts[0]);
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
 // 72: actual unified compact lanes, 73: selected observer attempts,
 // 74: completed observers, 75: optional-only actual allocated lanes.
 var demand=receipt[1u];if (cfg.w&12u)!=0u{demand=receipt[72u];}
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
 let originalIndex=map.x&0x7fffffffu;let observationOnly=map.w==0x20000000u;if originalIndex>=arrayLength(&originalHits)||(!observationOnly&&originalHits[originalIndex].surf.w!=${GI_F90_PENDING_TAG}u){return;}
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
 let opaqueClosure=m.energy.w==1.0&&(h.identity.w&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)==0u&&
   ((independent&&(kind==1u||kind==2u))||(fractional&&(kind==0u||kind==5u)));
 let closureOK=select(opaqueClosure,actualRefractive||actualAuthored,boundary);
 let actualHit=h.identity.x==1u;
 let materialOK=h.identity.z==(map.y&0x3fffffffu);let ordinalOK=h.identity.y==(map.w&0x0fffffffu);let primitiveOK=h.geometry.z==originalHits[originalIndex].info.w;
 let distanceOK=actualHit&&h.surface.x>0.0&&h.surface.x<=3.402823466e38&&
   abs(h.surface.x-bitcast<f32>(map.z))<=max(1.0e-6,abs(h.surface.x)*2.0e-6);
 let deferred=originalHits[originalIndex].surf.y==${GI_F90_DEFERRED_TAG}u;
 let deferredIdentity=!deferred||(h.identity.y==originalHits[originalIndex].surf.x&&primitiveOK);
 let qualified=actualHit&&materialOK&&distanceOK&&closureOK&&deferredIdentity&&(!boundary||(ordinalOK&&primitiveOK));
 if qualified||(observationOnly&&(h.identity.x==0u||(actualHit&&(m.energy.w==1.0||m.energy.w==2.0)))){sourceMap[i].y=map.y|0x80000000u;sourceMap[i].z=bitcast<u32>(h.surface.x);}
 if (cfg.w&1u)==0u||observationOnly{return;} // Formal required proof excludes optional physical observations.
 atomicAdd(&receipt[33],1u);
 if qualified{atomicAdd(&receipt[34],1u);}else{atomicAdd(&receipt[35],1u);}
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
export function giF90ApplyWgsl(observer=false):string{return /* wgsl */`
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
${observer?`@group(0) @binding(8) var<storage,read> chartOriginal:array<OriginalRay>;
@group(0) @binding(9) var<storage,read_write> chartStaging:array<vec4f>;`:""}
fn source_receipt_word(i:u32)->u32 {return i+select(0u,36u,(cfg.w&4u)!=0u&&cfg.z!=0u);}
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=arrayLength(&sourceMap)||i>=arrayLength(&outgoing){return;}
 let map=sourceMap[i];if (cfg.w&4u)!=0u&&((map.x>>31u)!=cfg.z){return;}
 let originalIndex=map.x&0x7fffffffu;let observationOnly=map.w==0x20000000u;if originalIndex>=arrayLength(&hits)||(!observationOnly&&hits[originalIndex].surf.w!=${GI_F90_PENDING_TAG}u){return;}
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
 let estimated=value.w==3.0&&(cfg.w&16u)!=0u&&!observationOnly;
 if (map.y&0x80000000u)==0u||(value.w!=2.0&&!estimated)||
    !all(value.rgb>=vec3f(0.0))||!all(value.rgb<=vec3f(3.402823466e38)){
   if !observationOnly&&(cfg.w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(5u)],1u);}return;
 }
 ${observer?`if !estimated&&(map.y&0x40000000u)!=0u&&originalIndex<arrayLength(&chartOriginal){
   let cellLane=chartOriginal[originalIndex].owner>>8u;let at=3u*${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u+2u*cellLane;
   if at+1u<arrayLength(&chartStaging){
     let h=bitcast<vec4u>(chartStaging[at]);chartStaging[at+1u]=vec4f(value.rgb,0.0);chartStaging[at]=bitcast<vec4f>(vec4u(h.xyz,2u));atomicAdd(&receipt[74u],1u);
   }
 }`:""}
 if observationOnly{return;}
 hits[originalIndex].info=vec4u(1u|((map.y&0x3fffffffu)<<2u),0u,map.z,0u);
 hits[originalIndex].surf=vec4u(bitcast<vec3u>(value.rgb),select(${GI_F90_OUTGOING_TAG}u,${GI_CURRENT_FIELD_OUTGOING_TAG}u,estimated));
 if (cfg.w&15u)!=0u{atomicAdd(&receipt[source_receipt_word(4u)],1u);}
 if((cfg.w&1u)!=0u){if boundary{atomicAdd(&receipt[21],1u);if any(value.rgb>vec3f(0.0)){atomicAdd(&receipt[22],1u);}}atomicMax(&receipt[source_receipt_word(6u)],bitcast<u32>(max(value.r,max(value.g,value.b))));if(map.w==${NATIVE_F90_SOURCE_TEXTURE_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT}u){atomicAdd(&receipt[source_receipt_word(7u)],1u);}}
}
`;}
export const GI_F90_APPLY_WGSL=giF90ApplyWgsl();
