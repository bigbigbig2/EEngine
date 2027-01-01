/* Reprojection principles adapted from FidelityFX SDK v1.1.4
 * ffx_denoiser_reflections_reproject.h (surface reprojection and
 * normal/depth disocclusion), Copyright (C) 2024 Advanced Micro Devices, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 * THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR
 * OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
 * ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
 * OTHER DEALINGS IN THE SOFTWARE.
 */
import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { DEFERRED_LOCAL_UNPACK_WGSL, OPAQUE_DEFERRED_FLAG_COAT, OPAQUE_DEFERRED_FLAG_CANOPY, OPAQUE_DEFERRED_FLAG_TRANSLUCENT } from "../deferred_surface_read.js";
import { CLOSURE_PIXEL_FLAG_SLAB2, SPARSE_CLOSURE_POOL_META_V4, SPARSE_CLOSURE_TILE_HEADER_V4 } from "../../gpu/SparseTileClosurePoolAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { FINITE_SPECULAR_SAMPLING_WGSL } from "./finite_specular_sampling.js";
import { WORLD_DISTANCE_HIT_WGSL } from "./world_distance_field.js";
import { INCIDENT_BRDF_CONSTANTS_WGSL } from "./incident_source_math.js";

export const FINITE_SPECULAR_RECONSTRUCT_SETTINGS_BYTES=192;
// One compact history bank: 8 B RGB/status, 16 B real identity/material/Ng/depth,
// 4 B effective attempt count and unresolved fraction; also the final RGB.
// No second full resolution reflection product and no per-pixel ray history.
export const FINITE_SPECULAR_RECONSTRUCT_HISTORY_BYTES_PER_PIXEL=28;

/** Finite closure incident estimator. Shared representative directions are
 * reconstructed only on their prequalified actual receiver surface and only
 * when the actual source endpoint supports the required parallax footprint.
 * Neither an unresolved sample nor a shared approximate connection becomes
 * a complete visibility certificate. */
export const FINITE_SPECULAR_RECONSTRUCT_WGSL=/* wgsl */`
${INCIDENT_BRDF_CONSTANTS_WGSL}
struct GpuPrimitiveTypeTable{direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}${LIGHTING_BRDF_MATH_WGSL}${DEFERRED_LOCAL_UNPACK_WGSL}
${GI_SCENE_RAY_WGSL}${FINITE_SPECULAR_SAMPLING_WGSL}${WORLD_DISTANCE_HIT_WGSL}
const FR_NONE=0xffffffffu;
const FR_UNKNOWN=0xfffffffeu;
const FR_DELTA=0xfffffffdu;
const FR_ZERO=0xfffffffcu;
const FR_PENDING=0xfffffffbu;
const FR_FINITE_BIT=0x800u;
const FR_SCREEN_ORIGIN_BIT=0x20000000u;
const FR_SCREEN_ACCEPTED_BIT=0x40000000u;
const FR_PREFIX_UNKNOWN_BIT=0x10000000u;
const FR_SKY_BIT=2u;
const FR_SHARED=0x80000000u;
struct FiniteReconstructParams {
 inverseVP:mat4x4f, previousVP:mat4x4f,
 dims:vec4u, camera:vec4f, previousCamera:vec4f,
 control:vec4u, // previous valid, current physical epoch, previous epoch, flags
}
struct FiniteDemandMeta {throughputPdf:vec4f,info:vec4u}
struct FrReceiver {
 material:StandardMaterial, geometry:SurfaceGeometry,
 identity:vec4u, footprint:f32, angularWidth:f32, valid:bool,
}
@group(0) @binding(0) var<uniform> p:FiniteReconstructParams;
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var visibility:texture_2d<u32>;
@group(0) @binding(3) var deferred_rt0:texture_2d<f32>;
@group(0) @binding(4) var deferred_rt1:texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2:texture_2d<u32>;
@group(0) @binding(6) var<storage,read> deferred_closure_pool:array<vec4u>;
@group(0) @binding(7) var demandMap:texture_2d<u32>;
@group(0) @binding(8) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(9) var<storage,read> metadata:array<FiniteDemandMeta>;
@group(0) @binding(10) var<storage,read> outgoingWork:array<u32>;
@group(0) @binding(11) var<storage,read> hits:array<WorldDistanceHit>;
@group(0) @binding(12) var oldRadiance:texture_2d<f32>;
@group(0) @binding(13) var oldIdentity:texture_2d<u32>;
@group(0) @binding(14) var oldStats:texture_2d<u32>;
@group(0) @binding(15) var radianceOut:texture_storage_2d<rgba16float,write>;
@group(0) @binding(16) var identityOut:texture_storage_2d<rgba32uint,write>;
@group(0) @binding(17) var statsOut:texture_storage_2d<r32uint,write>;

fn fr_finite(v:vec3f)->bool{return all(abs(v)<=vec3f(3.402823466e38));}
fn fr_hash(h0:u32,x:u32)->u32{
 var h=h0^x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);
}
fn fr_hash_vec(h:u32,v:vec3f)->u32{
 let raw=bitcast<vec3u>(v);return fr_hash(fr_hash(fr_hash(h,raw.x),raw.y),raw.z);
}
fn fr_material_signature(m:StandardMaterial,g:SurfaceGeometry)->u32{
 // Material/lobe hash is a rejection filter in addition to true instance,
 // descriptor/primitive, physical epoch, projected depth and actual Ng.
 var h=fr_hash(0x9e3779b9u,bitcast<u32>(m.roughness));
 h=fr_hash(h,m.independentKind);h=fr_hash(h,bitcast<u32>(m.specularF90));
 h=fr_hash_vec(h,m.specularF0);h=fr_hash_vec(h,m.energyCompensation);
 h=fr_hash_vec(h,m.f82Tint);h=fr_hash(h,bitcast<u32>(m.anisotropyStrength));
 h=fr_hash_vec(h,m.anisoTangent);h=fr_hash_vec(h,m.independentGlossyNormal);
 h=fr_hash_vec(h,g.shading_normal);return h;
}
fn fr_read(pixel:vec2u)->FrReceiver{
 var r:FrReceiver;
 let xy=vec2i(pixel);let rt2=textureLoad(deferred_rt2,xy,0).xy;
 if !deferred_is_valid_pixel(rt2.y,p.dims.z){return r;}
 let key=textureLoad(visibility,xy,0).xy;let descriptor=key.y&0xffffffu;
 if key.x==0xffffffffu||descriptor==0u||descriptor==0xffffffu{return r;}
 var s=ClosureSlab1Load(false,vec4u(0u),0u,0u,0u);
 if closure_pool_active(){
  s=closure_pool_load_slab1(pixel);
  let tiles=deferred_closure_pool[0u].x;
  let hidx=${SPARSE_CLOSURE_POOL_META_V4}u+((pixel.y>>3u)*tiles+(pixel.x>>3u))*${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  if hidx>=arrayLength(&deferred_closure_pool){return r;}
  let hdr=deferred_closure_pool[hidx];let bit=((pixel.y&7u)<<3u)|(pixel.x&7u);
  if closure_mask_has_bit(hdr.x,hdr.y,bit)&&!s.valid{return r;}
  if s.valid&&(s.pixel_flags&${CLOSURE_PIXEL_FLAG_SLAB2}u)!=0u&&!closure_pool_load_slab2(s).valid{return r;}
 }
 if closure_slab1_independent_delta(s)||(rt2.y&${OPAQUE_DEFERRED_FLAG_COAT|OPAQUE_DEFERRED_FLAG_CANOPY|OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)!=0u{return r;}
 let native=deferred_surface_unpack_local_with_s1(pixel,rt2,s);
 var m=native.material;m.opacity=1.0;
 let z=textureLoad(depth,xy,0);if !(z>0.0&&z<=1.0){return r;}
 let uv=(vec2f(pixel)+0.5)/vec2f(p.dims.xy);let h=p.inverseVP*vec4f(uv.x*2.0-1.0,1.0-uv.y*2.0,z,1.0);
 let hx=h+p.inverseVP[0]*(2.0/f32(p.dims.x));let hy=h-p.inverseVP[1]*(2.0/f32(p.dims.y));
 let w=h.xyz/h.w;let v=p.camera.xyz-w;
 let chord=max(length(hx.xyz/hx.w-w),length(hy.xyz/hy.w-w));
 if !fr_finite(w)||!(chord>0.0&&chord<3.402823466e38)||!(dot(v,v)>0.0){return r;}
 let g=SurfaceGeometry(native.mapped_normal,native.geometry_normal,w,normalize(v));
 let f=fs_frame(m,g);if !f.valid{return r;}
 r.material=m;r.geometry=g;r.footprint=chord;r.angularWidth=2.0*atan(min(f.a.x,f.a.y))*max(f.v.z,0.0);
 let signature=fr_material_signature(m,g);
 // Exact raster lineage and actual current geometric normal; reversed depth
 // stored as half and compared conservatively in previous projection space.
 let normalBits=deferred_pack_oct8(g.geometric_normal);
 let zBits=pack2x16float(vec2f(z,0.0))&0xffffu;
 r.identity=vec4u(key.x,key.y&0x7fffffffu,(normalBits<<16u)|zBits,signature);
 r.valid=true;return r;
}
fn fr_li(lane:u32)->vec4f{
 if arrayLength(&outgoingWork)<8u||lane>=outgoingWork[0]{return vec4f(0.0);}
 let cap=(arrayLength(&outgoingWork)-8u)/7u;
 let at=8u+3u*cap+lane*4u;if at+3u>=arrayLength(&outgoingWork){return vec4f(0.0);}
 return bitcast<vec4f>(vec4u(outgoingWork[at],outgoingWork[at+1u],outgoingWork[at+2u],outgoingWork[at+3u]));
}
fn fr_sample(pixel:vec2u,r:FrReceiver,map:u32)->vec4f{
 if map==FR_ZERO{return vec4f(vec3f(0.0),1.0);}
 if map>=FR_PENDING||!r.valid{return vec4f(0.0);}
 let spatialReuse=(map&FR_SHARED)!=0u;let lane=map&0x7fffffffu;
 if lane>=min(min(arrayLength(&rays),arrayLength(&metadata)),arrayLength(&hits)){return vec4f(0.0);}
 let ray=rays[lane];let record=metadata[lane];let hit=hits[lane];
 if (ray.rules.y&FR_FINITE_BIT)==0u||record.info.y!=2u||!(record.throughputPdf.w>0.0&&record.throughputPdf.w<=3.402823466e38){return vec4f(0.0);}
 let generatingPixel=vec2u(record.info.x%p.dims.x,record.info.x/p.dims.x);
 if !spatialReuse&&any(generatingPixel!=pixel){return vec4f(0.0);}
 var direction=ray.directionFar.xyz;var pdf=record.throughputPdf.w;
 let li=fr_li(lane);if !(li.w>=1.0&&li.w<=3.0)||!fs_nonnegative(li.rgb){return vec4f(0.0);}
 let acceptedScreen=(ray.rules.y&FR_SCREEN_ACCEPTED_BIT)!=0u;
 if acceptedScreen&&(ray.rules.y&FR_SCREEN_ORIGIN_BIT)==0u{return vec4f(0.0);}
 let cap=(arrayLength(&outgoingWork)-8u)/7u;let screenAt=8u+2u*cap+lane;
 var screenBound=false;var qualifiedScreen=false;
 if screenAt<arrayLength(&outgoingWork){let encoded=outgoingWork[screenAt];screenBound=encoded!=0u;qualifiedScreen=(encoded&0x80000000u)!=0u;}
 let fullEscape=hit.identity.x==0u&&li.w==1.0&&(ray.rules.y&FR_SKY_BIT)!=0u&&
   (ray.rules.y&(FR_SCREEN_ACCEPTED_BIT|FR_PREFIX_UNKNOWN_BIT))==0u&&!screenBound&&
   hit.pointT.w>=ray.directionFar.w*0.999999;
 let exactEndpoint=hit.identity.x==1u&&hit.normalScale.w==0.0&&!acceptedScreen;
 // A miss over a shortened/unresolved interval cannot supply sky Li. Only
 // the separately qualified real screen endpoint or a complete escape
 // supplies a physically attributable incoming term.
 if hit.identity.x==0u&&!fullEscape&&!qualifiedScreen{return vec4f(0.0);}
 if spatialReuse{
  // This spatial neighbor is a prequalified *candidate*, not a ray from
  // the target. A true finite endpoint must pass the minimum support bound.
  let minimum=bitcast<f32>(record.info.w);
  if !(minimum>=0.0&&minimum<=3.402823466e38){return vec4f(0.0);}
  if hit.identity.x==1u{
   let lower=hit.pointT.w-max(0.0,hit.normalScale.w);
   if !(lower>=minimum&&lower>0.0){return vec4f(0.0);}
   // A zero uncertainty endpoint is an exact physical hit. Its area density
   // can be transferred to a new receiver using the solid-angle Jacobian;
   // outgoing Li itself remains a spatial/angular approximation at that
   // endpoint. For the SDF interval, use the original parallel direction
   // (no fabricated exact hit normal or Jacobian).
   if exactEndpoint&&fs_unit(hit.normalScale.xyz){
    let offset=hit.pointT.xyz-r.geometry.position;let dist=length(offset);
    if !(dist>0.0&&dist>=minimum){return vec4f(0.0);}
    let wi=offset/dist;let ng=hit.normalScale.xyz;
    let cg=abs(dot(ng,-direction));let ct=abs(dot(ng,-wi));
    if !(cg>1e-5&&ct>1e-5){return vec4f(0.0);}
    pdf*=cg/ct*(dist*dist)/(hit.pointT.w*hit.pointT.w);direction=wi;
   }
  }else if hit.identity.x==0u{
   // A finite screen-bound miss is not a true escape. Without the actual
   // endpoint radius (which remains on accepted screen or exact hit records)
   // it cannot establish the spatial reconnect support for a second origin.
   if !fullEscape||!(hit.pointT.w>=minimum){return vec4f(0.0);}
  }else{return vec4f(0.0);}
 }
 let response=finite_specular_evaluate(r.material,r.geometry,direction);
 if response.status==0u||!(pdf>0.0&&pdf<=3.402823466e38){return vec4f(0.0);}
 if response.status==1u{return vec4f(vec3f(0.0),1.0);}
 let rgb=li.rgb*response.weight*(response.pdf/pdf);
 if !fs_nonnegative(rgb){return vec4f(0.0);}
 return vec4f(rgb,select(2.0,1.0,!spatialReuse&&li.w==1.0&&(exactEndpoint||fullEscape)&&(ray.rules.y&FR_PREFIX_UNKNOWN_BIT)==0u));
}
struct FrHistory{rgb:vec3f,count:f32,debt:f32,confidence:f32,valid:bool,known:bool}
fn fr_history(r:FrReceiver)->FrHistory{
 var history:FrHistory;
 if !r.valid||p.control.x==0u||p.control.y!=p.control.z{return history;}
 let clip=p.previousVP*vec4f(r.geometry.position,1.0);
 if !(clip.w>0.0){return history;}
 let ndc=clip.xyz/clip.w;let uv=vec2f(ndc.x*0.5+0.5,0.5-ndc.y*0.5);
 if any(uv<vec2f(0.0))||any(uv>=vec2f(1.0))||!(ndc.z>0.0&&ndc.z<=1.0){return history;}
 let prevView=normalize(p.previousCamera.xyz-r.geometry.position);
 let width=r.angularWidth;
 if !fs_unit(prevView)||!(width>0.0)||length(prevView-r.geometry.view_direction)>width*0.25{return history;}
 let dimensions=textureDimensions(oldRadiance);let q=uv*vec2f(dimensions)-0.5;let base=vec2i(floor(q));let frac=fract(q);
 var accum=0.0;var rgb=vec3f(0.0);var count=0.0;var debt=0.0;var known=false;
 for(var oy=0;oy<2;oy++){for(var ox=0;ox<2;ox++){
  let spatial=select(1.0-frac.x,frac.x,ox==1)*select(1.0-frac.y,frac.y,oy==1);
  if spatial<=1e-5{continue;}
  let at=base+vec2i(ox,oy);
  if any(at<vec2i(0))||any(at>=vec2i(dimensions)){continue;}
  let key=textureLoad(oldIdentity,at,0);
  if key.x!=r.identity.x||key.y!=r.identity.y||key.w!=r.identity.w{continue;}
  let normal=deferred_unpack_oct8(key.z>>16u);
  let similarity=dot(normal,r.geometry.geometric_normal);if similarity<0.999{continue;}
  let oldZ=unpack2x16float(key.z&0xffffu).x;
  let relative=abs(oldZ-ndc.z)/max(ndc.z,1e-6);
  if !(oldZ>0.0&&relative<=0.002){continue;}
  let hist=textureLoad(oldRadiance,at,0);let stats=unpack2x16float(textureLoad(oldStats,at,0).x);
  if !(stats.x>0.0&&stats.x<=32.0)||!(stats.y>=0.0&&stats.y<=1.0)||!fs_nonnegative(hist.rgb){continue;}
  // AMD normal/depth disocclusion weighting after hard true-lineage guard.
  let disocclusion=exp(-abs(1.0-max(0.0,similarity))*64.0)*exp(-relative*100.0);
  let w=spatial*disocclusion;
  known=known||((hist.w==1.0||hist.w==2.0)&&w>0.0);
  accum+=w;rgb+=hist.rgb*w;count+=stats.x*w;debt+=stats.y*w;
 }}
 if !(accum>=0.25){return history;}
 history.rgb=rgb/accum;history.count=count/accum;history.debt=debt/accum;
 history.confidence=min(1.0,accum);history.valid=true;history.known=known;return history;
}
fn fr_write(xy:vec2i,color:vec3f,status:f32,identity:vec4u,count:f32,debt:f32){
 textureStore(radianceOut,xy,vec4f(color,status));textureStore(identityOut,xy,identity);
 textureStore(statsOut,xy,vec4u(pack2x16float(vec2f(count,debt)),0u,0u,0u));
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
 let pixel=id.xy;if any(pixel>=p.dims.xy){return;}let xy=vec2i(pixel);
 let map=textureLoad(demandMap,xy,0).x;
 if map==FR_NONE||map==FR_DELTA{fr_write(xy,vec3f(0.0),0.0,vec4u(0u),0.0,0.0);return;}
 if map==FR_PENDING&&(p.control.x==0u||p.control.y!=p.control.z){
  fr_write(xy,vec3f(0.0),0.0,vec4u(0u),0.0,1.0);return;
 }
 let r=fr_read(pixel);
 if !r.valid{
  fr_write(xy,vec3f(0.0),select(0.0,1.0,map==FR_ZERO),vec4u(0u),0.0,select(1.0,0.0,map==FR_ZERO));return;
 }
 let previous=fr_history(r);
 // No stochastic draw occurred for this receiver this phase. A history
 // already supported by actual geometry/optics retains its real count and
 // debt; absence of history is not a zero-radiance observation.
 if map==FR_PENDING{
  if !previous.valid{fr_write(xy,vec3f(0.0),0.0,r.identity,0.0,1.0);return;}
  let status=select(select(0.0,2.0,previous.known),1.0,previous.known&&previous.debt==0.0);
  fr_write(xy,previous.rgb,status,r.identity,previous.count,previous.debt);return;
 }
 let sample=fr_sample(pixel,r,map);
 // A missing sample participates in the estimator's attempt denominator.
 // Only its known physical terms enter RGB; no renormalization by success.
 // Reprojection confidence controls the effective retained sample count;
 // no brightness-dependent clipping or concealed unresolved history.
 let retained=select(0.0,min(previous.count*previous.confidence,31.0),previous.valid);
 let count=retained+1.0;let alpha=1.0/count;
 let rgb=mix(previous.rgb,sample.rgb,alpha);
 var debt=mix(previous.debt,select(1.0,0.0,sample.w==1.0),alpha);
 if retained>0.0&&previous.debt>0.0{debt=max(debt,0.00006103515625);}
 let known=sample.w>0.0||(retained>0.0&&previous.known);
 let status=select(select(0.0,2.0,known),1.0,known&&debt==0.0&&sample.w==1.0);
 // RGBA16F cannot encode an arbitrarily large physical sample. Preserve
 // explicit unknown rather than saturating/highlight clipping the estimator.
 if !fs_nonnegative(rgb)||any(rgb>vec3f(65504.0)){fr_write(xy,vec3f(0.0),0.0,r.identity,1.0,1.0);return;}
 fr_write(xy,rgb,status,r.identity,count,debt);
}
`;
