import {NATIVE_F90_SOURCE_POINT,NATIVE_F90_SOURCE_FOOTPRINT,NATIVE_F90_SOURCE_TEXTURE_POINT,NATIVE_INDEPENDENT_SOURCE_POINT,NATIVE_INDEPENDENT_SOURCE_FOOTPRINT,NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT} from "../../gpu/GpuNativeMaterialPublication.js";
import {GI_SCENE_RAY_WGSL} from "./gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL} from "./gi_scene_material.js";
import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
export const GI_F90_PENDING_TAG=0x46533931;
export const GI_F90_OUTGOING_TAG=0x46533930;
export const GI_GLASS_BOUNDARY_TAG=0x474c4153;
const NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT=0x494e4434,NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT=0x494e4435;
const RECORDS=/* wgsl */`
struct OriginalRay {origin:vec3f,owner:u32,direction:vec3f,last:f32}
struct OriginalHit {info:vec4u,surf:vec4u}
`;
export const GI_F90_COMPACT_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
${RECORDS}
@group(0) @binding(0) var<storage,read> original:array<OriginalRay>;
@group(0) @binding(1) var<storage,read_write> hits:array<OriginalHit>;
@group(0) @binding(2) var<storage,read> counts:array<u32>;
@group(0) @binding(3) var<storage,read> optics:array<u32>;
@group(0) @binding(4) var<storage,read_write> receipt:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> sourceMap:array<vec4u>;
@group(0) @binding(6) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(7) var<uniform> cfg:vec4u;
@group(0) @binding(8) var<storage,read_write> origins:array<vec4f>; // original admitted slots, compact cap, screen, spare
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=min(cfg.x,counts[0])||i>=arrayLength(&original)||i>=arrayLength(&hits){return;}
 let ray=original[i];
 if cfg.z==0u&&(ray.owner&3u)!=0u{return;} // world sun/local visibility must never become a shading ray
 let boundary=hits[i].surf.w==${GI_GLASS_BOUNDARY_TAG}u;
 let kind=hits[i].info.x&3u;if !boundary&&kind!=1u&&kind!=2u{return;}
 let material=select(hits[i].info.x>>2u,hits[i].info.y,boundary);if material>=arrayLength(&optics)/12u||material>=0x40000000u{return;}
 let ordinal=hits[i].surf.x;let authored=boundary&&hits[i].surf.y==1u;
 // Nonrefractive OIT/Separate has no supported exact solid closure. It
 // stays Unknown even if the common adapter/profile is unavailable.
 if boundary&&(!authored&&!(bitcast<f32>(optics[material*12u+7u])>0.0)){return;}
 if boundary&&ordinal>=0x0fffffffu{return;}
 let tag=optics[material*12u+5u];
 if !boundary&&tag!=${NATIVE_F90_SOURCE_POINT}u&&tag!=${NATIVE_F90_SOURCE_TEXTURE_POINT}u&&tag!=${NATIVE_F90_SOURCE_FOOTPRINT}u&&
    tag!=${NATIVE_INDEPENDENT_SOURCE_POINT}u&&tag!=${NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT}u&&tag!=${NATIVE_INDEPENDENT_SOURCE_FOOTPRINT}u&&tag!=${NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT}u&&tag!=${NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT}u{return;}
 if(cfg.w!=0u){atomicAdd(&receipt[0u],1u);}
 // Before any allocation/admission, deny use of the old cache summary.
 // Screen and world already propagate hKind==0 as actual Unknown.
 hits[i].info.x=0u;hits[i].surf=vec4u(0u,0u,0u,${GI_F90_PENDING_TAG}u);
 if !boundary&&(tag==${NATIVE_F90_SOURCE_FOOTPRINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_FOOTPRINT}u){if(cfg.w!=0u){atomicAdd(&receipt[2u],1u);}return;}
 let lane=atomicAdd(&receipt[1u],1u);
 if lane>=cfg.y||lane>=arrayLength(&sourceMap)||lane>=arrayLength(&rays)||lane>=arrayLength(&origins){if(cfg.w!=0u){atomicAdd(&receipt[3u],1u);}return;}
 sourceMap[lane]=vec4u(i,material,hits[i].info.z,select(tag,0x80000000u|ordinal|select(0u,0x40000000u,authored),boundary));
 origins[lane]=vec4f(ray.origin,1.0);
 let far=select(ray.last,512.0,cfg.z!=0u);
 // Original actual GI integration ray, same near/far domain. Negative cone
 // marks *no certified derivative*: exact point closure only, on every hop.
 rays[lane]=GiSceneRay(vec4f(ray.origin,0.004),vec4f(ray.direction,far),vec4u(4u,11u,bitcast<u32>(-1.0),0u));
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
 let n=min(receipt[1u],cfg.y);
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
export const GI_F90_PRIMARY_PROOF_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${RECORDS}
@group(0) @binding(0) var<storage,read_write> sourceMap:array<vec4u>;
@group(0) @binding(1) var<storage,read> originalHits:array<OriginalHit>;
@group(0) @binding(2) var<storage,read> exactHits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> exactMaterial:array<GiSecondaryMaterial>;
@group(0) @binding(4) var<uniform> args:vec4u;
@group(0) @binding(5) var<uniform> cfg:vec4u;
@group(0) @binding(6) var<storage,read_write> receipt:array<atomic<u32>>;
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=arrayLength(&sourceMap)||i>=arrayLength(&exactHits)||i>=arrayLength(&exactMaterial){return;}
 let map=sourceMap[i];if map.x>=arrayLength(&originalHits)||originalHits[map.x].surf.w!=${GI_F90_PENDING_TAG}u{return;}
 // The compact producer overwrites the entire map for every admitted lane.
 // Clear proof explicitly before evaluating this actual first-hit identity.
 sourceMap[i].y=map.y&0x3fffffffu;
 let boundary=(map.w&0x80000000u)!=0u;
 let h=exactHits[i];let m=exactMaterial[i];let kind=bitcast<u32>(m.glossy.w);let authored=(map.w&0x40000000u)!=0u;
 let actualRefractive=m.energy.w==1.0&&(kind==6u||kind==7u);
 let actualAuthored=authored&&(h.identity.w&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u&&m.energy.w==2.0&&(kind==3u||kind==4u);
 let independent=map.w==${NATIVE_INDEPENDENT_SOURCE_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT}u||
   map.w==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT}u;
 let fractional=map.w==${NATIVE_F90_SOURCE_POINT}u||map.w==${NATIVE_F90_SOURCE_TEXTURE_POINT}u;
 let opaqueClosure=m.energy.w==1.0&&(h.identity.w&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)==0u&&
   ((independent&&(kind==1u||kind==2u))||(fractional&&(kind==0u||kind==5u)));
 let closureOK=select(opaqueClosure,actualRefractive||actualAuthored,boundary);
 let actualHit=h.identity.x==1u;
 let materialOK=h.identity.z==map.y;let ordinalOK=h.identity.y==(map.w&0x0fffffffu);let primitiveOK=h.geometry.z==originalHits[map.x].info.w;
 let distanceOK=actualHit&&h.surface.x>0.0&&h.surface.x<=3.402823466e38&&
   abs(h.surface.x-bitcast<f32>(map.z))<=max(1.0e-6,abs(h.surface.x)*2.0e-6);
 let qualified=actualHit&&materialOK&&distanceOK&&closureOK&&(!boundary||(ordinalOK&&primitiveOK));
 if qualified{sourceMap[i].y=map.y|0x80000000u;sourceMap[i].z=bitcast<u32>(h.surface.x);}
 if cfg.w==0u{return;}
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
     atomicStore(&receipt[30],originalHits[map.x].info.w);atomicStore(&receipt[31],h.geometry.z);
   }
 }
}
`;
export const GI_F90_APPLY_WGSL=/* wgsl */`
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
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=arrayLength(&sourceMap)||i>=arrayLength(&outgoing){return;}
 let map=sourceMap[i];if map.x>=arrayLength(&hits)||hits[map.x].surf.w!=${GI_F90_PENDING_TAG}u{return;}
 let value=outgoing[i];let boundary=(map.w&0x80000000u)!=0u;
 if boundary{
   if cfg.w!=0u{
     if value.w==2.0{atomicAdd(&receipt[13],1u);}
     let stride=arrayLength(&pathWords)/max(cfg.y,1u);let b=i*stride;
     if stride>=16u&&b+stride<=arrayLength(&pathWords){
       let state=pathWords[b];if state<=2u{atomicAdd(&receipt[15u+state],1u);}
       if stride>=52u{if pathWords[b+18u]==1u{atomicAdd(&receipt[18],1u);}if pathWords[b+16u]>0u{atomicAdd(&receipt[19],1u);}}
       if pathWords[b+2u]>=2u{atomicAdd(&receipt[20],1u);}
     }
   }
 }
 // Only the immutable first-hit receipt may qualify this actual source.
 // The common hit and sidecar scratch now hold arbitrary continuation hits.
 if (map.y&0x80000000u)==0u||value.w!=2.0||
    !all(value.rgb>=vec3f(0.0))||!all(value.rgb<=vec3f(3.402823466e38)){
   if(cfg.w!=0u){atomicAdd(&receipt[5u],1u);}return;
 }
 hits[map.x].info=vec4u(1u|((map.y&0x3fffffffu)<<2u),0u,map.z,0u);
 hits[map.x].surf=vec4u(bitcast<vec3u>(value.rgb),${GI_F90_OUTGOING_TAG}u);
 if(cfg.w!=0u){if boundary{atomicAdd(&receipt[21],1u);if any(value.rgb>vec3f(0.0)){atomicAdd(&receipt[22],1u);}}atomicAdd(&receipt[4u],1u);atomicMax(&receipt[6u],bitcast<u32>(max(value.r,max(value.g,value.b))));if(map.w==${NATIVE_F90_SOURCE_TEXTURE_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT}u||map.w==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT}u){atomicAdd(&receipt[7u],1u);}}
}
`;
