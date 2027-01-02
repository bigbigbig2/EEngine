import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { CLOSURE_PIXEL_FLAG_INDEPENDENT } from "../../gpu/SparseTileClosurePoolAbi.js";
import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";

/** Current-view sparse authored delta continuation. There is no roughness
 * threshold: the source must explicitly publish its exact delta bit. The
 * primary material/normal precision is that of the current Native GBuffer,
 * while later events can consume unquantized actual Native hit material.
 * This does not claim complete indirect radiance or solid-medium support. */
export const EXACT_OPTICAL_SETTINGS_BYTES = 96;
export const EXACT_OPTICAL_HEADER_BYTES = 16;
export const EXACT_OPTICAL_WEIGHT_BYTES = 16;
export const EXACT_OPTICAL_RESULT_BYTES = 16;
export const EXACT_OPTICAL_SPAN_DISPATCH_BYTES = 48;
export const EXACT_OPTICAL_NONE = 0xffffffff;
export const EXACT_OPTICAL_UNKNOWN = 0xfffffffe;
export const EXACT_OPTICAL_SCAN_SIZE = 8;

export function exactOpticalStorageBytes(width:number,height:number,capacity:number,span:number):number {
  if(!Number.isSafeInteger(width)||width<1||!Number.isSafeInteger(height)||height<1||
    !Number.isSafeInteger(capacity)||capacity<1||capacity>=EXACT_OPTICAL_UNKNOWN||
    !Number.isSafeInteger(span)||span<1||span>capacity||width*height>=EXACT_OPTICAL_UNKNOWN)
    throw new RangeError("Invalid exact optical demand dimensions");
  // Shared exact-query/material/light scratch is NOT included here.
  return width*height*4+capacity*(48+EXACT_OPTICAL_WEIGHT_BYTES+EXACT_OPTICAL_RESULT_BYTES)+
    EXACT_OPTICAL_SETTINGS_BYTES+EXACT_OPTICAL_HEADER_BYTES+
    Math.ceil(capacity/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES;
}

const EVENT_MATH_WGSL=/* wgsl */`
const EO_NONE:u32=0xffffffffu;
const EO_UNKNOWN:u32=0xfffffffeu;
fn eo_rgb(x:vec3f)->bool {
  return all(x>=vec3f(0.0))&&all(x<=vec3f(3.402823466e38));
}
fn eo_unit(x:vec3f)->bool {
  let len=dot(x,x);return len>0.999&&len<1.001;
}
fn eo_finite_position(x:vec3f)->bool {
  return all(abs(x)<vec3f(1e20));
}
fn eo_no_ray()->GiSceneRay {
  return GiSceneRay(vec4f(0.0,0.0,0.0,1.0),vec4f(0.0,1.0,0.0,-1.0),vec4u(0u));
}
struct ExactOpticalEvent {
  ray:GiSceneRay,
  weight:vec4f,  // a=0 unknown; a=1 valid terminal zero; a=2 actual continuation
}
fn eo_delta_event(position:vec3f,geom:vec3f,glossy:vec3f,wo:vec3f,color:vec3f,far:f32)->ExactOpticalEvent{
  var e=ExactOpticalEvent(eo_no_ray(),vec4f(0.0));
  if !eo_rgb(color){return e;}
  if !any(color>vec3f(0.0)){e.weight.w=1.0;return e;}
  if !eo_finite_position(position)||!eo_unit(geom)||!eo_unit(glossy)||!eo_unit(wo)||!(far>0.0&&far<=3.402823466e38){return e;}
  var gn=geom;
  if dot(gn,wo)<0.0{gn=-gn;}
  let wi=reflect(-wo,glossy);
  // Native producers already orient/repair authored specular normals. An
  // invalid/tangent/quantization-ambiguous spawn is Unknown, not black or sky.
  if !(dot(gn,wo)>0.0&&dot(glossy,wo)>0.0&&dot(gn,wi)>0.0)||!eo_unit(wi){return e;}
  let mag=max(max(abs(position.x),abs(position.y)),abs(position.z));
  let bias=max(1e-5,mag*4.76837158203125e-7);
  let origin=position+gn*bias;
  if !eo_finite_position(origin){return e;}
  e.ray=GiSceneRay(vec4f(origin,0.0),vec4f(wi,far),vec4u(0u,11u,bitcast<u32>(GI_RAY_DELTA_SKY),0u));
  // Authored independent glossy uses a constant spectral weight, not a
  // dielectric Fresnel law or a continuous PDF at an arbitrary roughness.
  e.weight=vec4f(color,2.0);
  return e;
}
`;

/** Optional exact secondary delta event operator for later path owners.
 * Includes the actual Core8 and Native schemas, so consumers should not
 * concatenate them twice. This is the independent specular lobe only; any
 * positive diffuse component retains its separate incident integral.
 * Unknown materials, volume events, rough closures stay explicitly unknown. */
export const EXACT_OPTICAL_SECONDARY_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${EVENT_MATH_WGSL}
fn eo_secondary_delta(ray:GiSceneRay,hit:GiSceneHit,mat:GiSecondaryMaterial,far:f32)->ExactOpticalEvent{
  let unknown=ExactOpticalEvent(eo_no_ray(),vec4f(0.0));
  let kind=bitcast<u32>(mat.glossy.w);
  if hit.identity.x!=1u||(hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u||!gi_hit_ray_context_valid(hit)||mat.energy.w!=1.0||
    (kind!=1u&&kind!=2u)||mat.normal.w!=0.0||
    !(hit.surface.x>=ray.originNear.w&&hit.surface.x<=ray.directionFar.w)||
    !eo_unit(ray.directionFar.xyz){return unknown;}
  return eo_delta_event(ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x,
    hit.attributes.geometric.xyz,mat.glossy.xyz,-ray.directionFar.xyz,mat.specular.xyz,far);
}
`;

const SETTINGS_WGSL=/* wgsl */`
struct ExactOpticalSettings {
  inverseVP:mat4x4f,
  dimensions:vec4u, // width,height,current Native frame index,ray capacity
  rayMax:f32,       // authoritative conservative full-domain physical far
  span:u32,         // reusable exact scratch span capacity
  pad0:u32,
  pad1:u32,
}
@group(0) @binding(0) var<uniform> settings:ExactOpticalSettings;
`;

/** GPU scan and append, one allocation only for genuine active events.
 * b0 settings; b1 RT2 current; b2 depth; b3 actual visibility;
 * b4 RT1; b5 reflectionLobes; b6 r32uint map (full view; every pixel written);
 * b7 compact rays; b8 compact weights; b9 16-byte atomic counts.
 * Optional b10 depth32float 8x8 conservative glass mask. Weight.w=3 is
 * unresolved camera closest (weight.xyz = exact pixel x/y and opaque z),
 * NOT a glass hit or reflective throughput. It has priority over opaque
 * mirror demand since it may actually occlude that surface.
 * Clear header before dispatch(ceil(width/8),ceil(height/8),1). Both map and
 * source lobe product must have full current view extent. No fallback texture.
 * Header words: valid active demand (includes overflow), overflow, unresolved
 * source contexts, reserved. Map NONE is no positive represented delta lobe,
 * UNKNOWN is a demanded lobe with no valid material/geometry/capacity, or
 * unavailable source product. Only valid map indices address active results.
 */
export function exactOpticalDemandWgsl(glassCandidate=false,mirrorEnabled=true,rasterPrimary=false):string{
  if(rasterPrimary&&!glassCandidate)throw new Error("Primary optical raster needs the current Glass domain");
  return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${EVENT_MATH_WGSL}
${SETTINGS_WGSL}
@group(0) @binding(1) var rt2: texture_2d<u32>;
@group(0) @binding(2) var depth: texture_depth_2d;
@group(0) @binding(3) var visibility: texture_2d<u32>;
@group(0) @binding(4) var rt1: texture_2d<f32>;
@group(0) @binding(5) var reflectionLobes: texture_2d<u32>;
@group(0) @binding(6) var demandMap: texture_storage_2d<r32uint,write>;
@group(0) @binding(7) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(8) var<storage,read_write> weights:array<vec4f>;
@group(0) @binding(9) var<storage,read_write> header:array<atomic<u32>,4>;
${glassCandidate?"@group(0) @binding(10) var glassMask:texture_depth_2d;":""}
${rasterPrimary?"@group(0) @binding(11) var glassWinner:texture_2d<u32>;":""}
fn eo_map(p:vec2u,v:u32){textureStore(demandMap,vec2i(p),vec4u(v,0u,0u,0u));}
fn eo_reject(p:vec2u){eo_map(p,EO_UNKNOWN);atomicAdd(&header[2],1u);}
fn eo_append(p:vec2u,e:ExactOpticalEvent){
  let lane=atomicAdd(&header[0],1u);
  let cap=min(settings.dimensions.w,min(arrayLength(&rays),arrayLength(&weights)));
  if lane>=cap{eo_map(p,EO_UNKNOWN);atomicAdd(&header[1],1u);return;}
  rays[lane]=e.ray;
  weights[lane]=e.weight;
  eo_map(p,lane);
}
@compute @workgroup_size(${EXACT_OPTICAL_SCAN_SIZE},${EXACT_OPTICAL_SCAN_SIZE})
fn main(@builtin(global_invocation_id) id:vec3u){
  let p=id.xy;
  let dims=settings.dimensions.xy;
  if any(p>=dims)||any(p>=textureDimensions(demandMap)){return;}
  eo_map(p,EO_NONE);
  if any(textureDimensions(depth)!=dims){eo_reject(p);return;}
  ${glassCandidate?`
  ${rasterPrimary?`
  // Actual retained original-triangle visibility. The regular reverse-Z
  // opaque raster depth decides the current primary competition, including
  // the same strict greater test at a representable tie. No box is a hit.
  if any(textureDimensions(glassMask)!=dims)||any(textureDimensions(glassWinner)!=dims){eo_reject(p);return;}
  let candidateZ=textureLoad(glassMask,vec2i(p),0);
  let task=textureLoad(glassWinner,vec2i(p),0).x;
  if task==0xffffffffu{eo_reject(p);return;}
  `:`
  // Unrepresented/cut-varying source fallback is a conservative demand only.
  if any(textureDimensions(glassMask)!=(dims+vec2u(7u))/8u){eo_reject(p);return;}
  let candidateZ=textureLoad(glassMask,vec2i(p/8u),0);
  `}
  let opaqueZ=textureLoad(depth,vec2i(p),0);
  if !(candidateZ>=0.0&&candidateZ<=1.0&&opaqueZ>=0.0&&opaqueZ<=1.0){eo_reject(p);return;}
  if ${rasterPrimary?"task!=0u&&candidateZ>opaqueZ":"candidateZ>0.0&&candidateZ>=opaqueZ"}{
    let near=deferred_reconstruct_position(p,dims,1.0,settings.inverseVP);
    let farther=deferred_reconstruct_position(p,dims,0.5,settings.inverseVP);
    let v=farther-near;let v2=dot(v,v);
    if !eo_finite_position(near)||!eo_finite_position(farther)||!(v2>1e-20&&v2<3.402823466e38)||
       !(settings.rayMax>0.0&&settings.rayMax<=3.402823466e38){eo_reject(p);return;}
    let direction=v*inverseSqrt(v2);
    var far=settings.rayMax;var domain=11u;
    if opaqueZ>0.0{
      // The current visible raster surface is the camera compositor's
      // physical stopping depth. Query only the actual competing interval;
      // a supported finite miss is not sky, it simply leaves that surface.
      let opaque=deferred_reconstruct_position(p,dims,opaqueZ,settings.inverseVP);
      if !eo_finite_position(opaque){eo_reject(p);return;}
      let t=dot(opaque-near,direction);
      let spatial=max(max(abs(opaque.x),abs(opaque.y)),abs(opaque.z));
      let eps=max(1e-5,1.9073486328125e-6*max(max(spatial,abs(t)),1.0));
      if !(t>=0.0&&t+eps>0.0&&t+eps<=settings.rayMax){eo_reject(p);return;}
      far=t+eps;domain=9u;
    }
    ${rasterPrimary?`
    // This primary pixel is already a real hardware winner. Its true source
    // task and pixel travel only until the direct canonical hit decode. The
    // invalid interval prevents a redundant BVH walk if mixed with mirror
    // requests; the direct hit producer restores the physical interval.
    let ray=GiSceneRay(vec4f(near,-1.0),vec4f(direction,far),vec4u(1u+p.y*dims.x+p.x,domain,bitcast<u32>(-1.0),task));
    `:`let ray=GiSceneRay(vec4f(near,0.0),vec4f(direction,far),vec4u(0u,domain,bitcast<u32>(-1.0),0u));`}
    // Store integer-valued f32 coordinates, not subnormal bitcasts which an
    // implementation may flush. The continuation owner must verify actual
    // closest hit and Native closure; a false-positive candidate is not a hit.
    eo_append(p,ExactOpticalEvent(ray,vec4f(vec2f(p),opaqueZ,3.0)));
    return;
  }
  `:""}
  ${mirrorEnabled?`
  if any(textureDimensions(rt2)!=dims)||any(textureDimensions(visibility)!=dims)||any(textureDimensions(rt1)!=dims)||
    any(textureDimensions(reflectionLobes)!=dims){eo_reject(p);return;}
  let packed=textureLoad(rt2,vec2i(p),0).xy;
  if !deferred_is_valid_pixel(packed.y,settings.dimensions.z){return;}
  let rec=textureLoad(reflectionLobes,vec2i(p),0).xy;
  if ((rec.y>>24u)&${CLOSURE_PIXEL_FLAG_INDEPENDENT}u)==0u||(rec.y&128u)==0u{return;}
  let kind=rec.y&127u;
  if kind!=1u&&kind!=2u{eo_reject(p);return;}
  let enc=textureLoad(rt1,vec2i(p),0).rgb;
  if !eo_rgb(enc){eo_reject(p);return;}
  let color=enc*enc;
  if !any(color>vec3f(0.0)){return;}
  let key=textureLoad(visibility,vec2i(p),0).xy;
  let descriptor=key.y&0x00ffffffu;
  if key.x==0xffffffffu||all(key==vec2u(0xfffffffeu))||descriptor==0u||descriptor==0x00ffffffu{eo_reject(p);return;}
  let z=textureLoad(depth,vec2i(p),0);
  if !(z>0.0&&z<=1.0){eo_reject(p);return;}
  let point=deferred_reconstruct_position(p,dims,z,settings.inverseVP);
  let farther=deferred_reconstruct_position(p,dims,z*0.5,settings.inverseVP);
  let v=point-farther;
  let v2=dot(v,v);
  if !(v2>1e-20&&v2<3.402823466e38){eo_reject(p);return;}
  let geom=deferred_unpack_oct8((packed.y>>8u)&0xffffu);
  let glossy=deferred_oct_decode(unpack2x16snorm(rec.x));
  let e=eo_delta_event(point,geom,glossy,v*inverseSqrt(v2),color,settings.rayMax);
  if e.weight.w!=2.0{eo_reject(p);return;}
  eo_append(p,e);
  `:""}
}
`;
}
/** Output standard 32/64/gate indirect triplets per reusable physical span.
 * Dispatch one invocation per allocated span, in a separate compute pass
 * after the scan. For a span base i*span, its actual resident count is n.
 * The fourth word in every triplet is n (not reserved capacity).
 */
export const EXACT_OPTICAL_DISPATCH_WGSL=/* wgsl */`
${SETTINGS_WGSL}
${GI_SCENE_RAY_WGSL}
@group(0) @binding(1) var<storage,read> header:array<u32,4>;
@group(0) @binding(2) var<storage,read_write> dispatchArgs:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> rays:array<GiSceneRay>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;
  if settings.span==0u||i>=arrayLength(&dispatchArgs)/3u{return;}
  let resident=min(header[0],settings.dimensions.w);
  let start=i*settings.span;
  let n=min(settings.span,resident-min(start,resident));
  // Rounded final GPU workgroups may include up to 63 unused requests.
  // Explicit invalid intervals prevent stale rays from requesting geometry.
  for(var lane=n;lane<min(((n+63u)/64u)*64u,min(settings.span,arrayLength(&rays)-min(start,arrayLength(&rays))));lane++){
    rays[start+lane]=GiSceneRay(vec4f(0.0,0.0,0.0,1.0),vec4f(0.0,0.0,0.0,-1.0),vec4u(0u));
  }
  dispatchArgs[i*3u]=vec4u((n+31u)/32u,1u,1u,n);
  dispatchArgs[i*3u+1u]=vec4u((n+63u)/64u,1u,1u,n);
  dispatchArgs[i*3u+2u]=vec4u(select(0u,1u,n>0u),1u,1u,n);
}
`;

/** Reuse actual endpoint visibility producer (received = actual endpoint
 * scene-linear outgoing Li with a=1 if its represented support resolved).
 * The owning consumer calls this only at the matching source frame and
 * replaces the authored delta environmental lobe, never ordinary diffuse,
 * rough specular, or an already counted analytic source contribution.
 * A=1 means the represented one-hop delta term is known, not that all future
 * bounces are solved. A=0 is unknown. Map NONE is explicitly no requirement;
 * UNKNOWN never reads stale storage.
 */
export const EXACT_OPTICAL_CONSUME_WGSL=/* wgsl */`
struct ExactOpticalContribution {
  radiance:vec3f,
  status:u32, // 0 unknown; 1 no demand; 2 represented one-hop valid
}
fn exact_optical_consume(lane:u32,weights:ptr<storage,array<vec4f>,read>,
    received:ptr<storage,array<vec4f>,read>)->ExactOpticalContribution{
  if lane==0xffffffffu{return ExactOpticalContribution(vec3f(0.0),1u);}
  if lane==0xfffffffeu||lane>=arrayLength(weights)||lane>=arrayLength(received){
    return ExactOpticalContribution(vec3f(0.0),0u);
  }
  let w=(*weights)[lane];
  let li=(*received)[lane];
  let rgb=w.rgb*li.rgb;
  if w.w!=2.0||li.w!=1.0||!all(rgb>=vec3f(0.0))||!all(rgb<=vec3f(3.402823466e38)){
    return ExactOpticalContribution(vec3f(0.0),0u);
  }
  return ExactOpticalContribution(rgb,2u);
}
`;


// Pure authored delta Glass, using the existing exact dielectric and medium
// libraries rather than inventing a new optical formula. This optional
// link-time fragment requires EXACT_OPTICAL_SECONDARY_WGSL,
// GI_SECONDARY_MEDIUM_WGSL, GI_DIELECTRIC_TRANSPORT_WGSL and its real shared
// Native BRDF dependencies. It performs no storage allocation or scheduling.
// The caller must own the current medium stack and certified actual volume
// identity; the current engine does not yet publish these for every hit.
export const EXACT_OPTICAL_SURFACE_SPAWN_WGSL=/* wgsl */`
fn eo_glass_zero()->ExactOpticalEvent{
  return ExactOpticalEvent(eo_no_ray(),vec4f(0.0,0.0,0.0,1.0));
}
fn eo_glass_unknown()->ExactOpticalEvent{
  return ExactOpticalEvent(eo_no_ray(),vec4f(0.0));
}
fn eo_glass_spawn(point:vec3f,gn:vec3f,direction:vec3f,far:f32,color:vec3f,transmitted:bool,delta:bool)->ExactOpticalEvent{
  if !eo_rgb(color){return eo_glass_unknown();}
  if !any(color>vec3f(0.0)){return eo_glass_zero();}
  if !eo_finite_position(point)||!eo_unit(gn)||!eo_unit(direction)||
    !(far>0.0&&far<=3.402823466e38){return eo_glass_unknown();}
  let side=select(1.0,-1.0,transmitted);
  if !(side*dot(gn,direction)>0.0){return eo_glass_unknown();}
  let bias=max(1e-5,max(max(abs(point.x),abs(point.y)),abs(point.z))*4.76837158203125e-7);
  let origin=point+gn*(side*bias);
  if !eo_finite_position(origin){return eo_glass_unknown();}
  let cone=select(select(-1.0,GI_RAY_THIN_TRANSMISSION,transmitted),GI_RAY_DELTA_SKY,delta);
  return ExactOpticalEvent(GiSceneRay(vec4f(origin,0.0),vec4f(direction,far),vec4u(0u,11u,bitcast<u32>(cone),0u)),vec4f(color,2.0));
}
`;

export const EXACT_OPTICAL_GLASS_EVENTS_WGSL=/* wgsl */`
struct ExactGlassPair {
  reflected:ExactOpticalEvent,
  transmitted:ExactOpticalEvent,
}
${EXACT_OPTICAL_SURFACE_SPAWN_WGSL}
fn eo_glass_delta_pair(ray:GiSceneRay,hit:GiSceneHit,base:GiSecondaryMaterial,tail:GiSecondaryMaterial,
    medium:GiPathMedium,volume:vec4u,lease:u32,far:f32)->ExactGlassPair{
  let unknown=ExactGlassPair(eo_glass_unknown(),eo_glass_unknown());
  // Kind7 identifies a source-authenticated pure authored Glass. It is a
  // physical solid interface even when the authored thickness intent is zero.
  if hit.identity.x!=1u||(hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)==0u||
    !gi_hit_ray_context_valid(hit)||!eo_unit(ray.directionFar.xyz)||base.energy.w!=1.0||
    bitcast<u32>(base.glossy.w)!=7u||base.normal.w!=0.0||tail.diffuse.w!=1.0||
    any(base.diffuse.rgb!=vec3f(0.0))||tail.glossy.w!=0.0||tail.normal.y!=0.0||tail.normal.z!=0.0||
    !eo_rgb(tail.diffuse.rgb)||!eo_rgb(tail.specular.rgb)||
    !(hit.surface.x>=ray.originNear.w&&hit.surface.x<=ray.directionFar.w)||
    volume.x!=hit.identity.y||volume.z!=hit.geometry.x||volume.w!=hit.geometry.y||
    volume.y==0u||gi_medium_is_uncertified_tag(volume.y){return unknown;}
  let i=gi_medium_interface(medium,hit,tail,lease,false,volume);
  if !i.valid{return unknown;}
  let tr=gi_medium_beer(medium,hit.surface.x,lease);
  if tr.w!=1.0||!eo_rgb(tr.rgb){return unknown;}
  let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
  let wo=-ray.directionFar.xyz;
  var gn=hit.attributes.geometric.xyz;
  if dot(gn,wo)<0.0{gn=-gn;}
  if !eo_unit(gn)||!eo_unit(base.normal.xyz)||!(dot(gn,wo)>0.0){return unknown;}
  let n=dielectric_align_normal(base.normal.xyz,gn,wo);
  if !eo_unit(n)||!(dot(n,wo)>0.0){return unknown;}
  // IEEE-equal media have no interface Fresnel, including exact grazing.
  let f=select(dielectric_fresnel_exact(dot(wo,n),i.etaI,i.etaT),0.0,i.etaI==i.etaT);
  var pair=ExactGlassPair(eo_glass_zero(),eo_glass_zero());
  if f>0.0{
    pair.reflected=eo_glass_spawn(point,gn,reflect(-wo,n),far,tr.rgb*f,false,true);
  }
  if f<1.0{
    let eta=i.etaI/i.etaT;
    let d=select(refract(-wo,n,eta),-wo,i.etaI==i.etaT);
    // Radiance transmission convention includes (eta_i/eta_t)^2;
    // Beer integrates true incoming segment, tint applies on entry once.
    let weight=tr.rgb*dielectric_tint(tail,i.entering,false)*((1.0-f)*eta*eta);
    pair.transmitted=eo_glass_spawn(point,gn,d,far,weight,true,true);
  }
  return pair;
}
// The transmitted branch alone changes its own stack. The reflected sibling
// retains the original stack. A miss while any solid medium remains active
// is Unknown (missing exit); the caller must not use the ordinary sky miss
// endpoint for it. No stack is created from the mask or material ID alone.
fn eo_glass_transition(state:ptr<function,GiPathMedium>,hit:GiSceneHit,tail:GiSecondaryMaterial,
    volume:vec4u,lease:u32,transmitted:ExactOpticalEvent)->bool {
  if transmitted.weight.w==1.0{return true;}
  if transmitted.weight.w!=2.0||volume.x!=hit.identity.y||volume.z!=hit.geometry.x||volume.w!=hit.geometry.y||
    volume.y==0u||gi_medium_is_uncertified_tag(volume.y){return false;}
  let i=gi_medium_interface(*state,hit,tail,lease,false,volume);
  return gi_medium_transition(state,hit,tail,i,true,lease,volume);
}
`;

