import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { LIGHT_DATABASE_READ_WGSL, DIRECTIONAL_LIGHT_DESCRIPTOR,POINT_LIGHT_DESCRIPTOR,SPOT_LIGHT_DESCRIPTOR,RECT_AREA_LIGHT_DESCRIPTOR,LIGHT_FLAG_SOURCE_SHADOW } from "../../gpu/LightDatabase.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { INCIDENT_HEMISPHERE_TRANSFER_WGSL } from "./incident_hemisphere_transfer.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { atmosphereUniformSunWgsl } from "../atmosphere/runtime.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { SHARED_WORLD_SUN_VISIBILITY_WGSL } from "../lighting/world_sun_visibility.js";
import { PRIMARY_VISIBILITY_INCIDENT_WGSL } from "./primary_visibility.js";
import { INCIDENT_BRDF_CONSTANTS_WGSL,INCIDENT_SOURCE_CHOOSE_WGSL,INCIDENT_SOURCE_MATERIAL_WGSL } from "./incident_source_math.js";
import { WORLD_SURFACE_RECORD_WGSL,worldSurfaceLookupWgsl } from "./world_surface_atlas.js";
import { WORLD_DISTANCE_HIT_WGSL,WORLD_DISTANCE_DEPARTURE_BIT,WORLD_DISTANCE_SHADOW_BIT } from "./world_distance_field.js";

export const WORLD_INCIDENT_FIELD_BYTES=144;
export const VIEW_INCIDENT_FIELD_BYTES=272;
export const WORLD_SOURCE_DIRECT_BYTES=32;
export const WORLD_SOURCE_SETTINGS_BYTES=48;

/** The actual incident angular moment estimate is owned by a physical world
 * source patch. It is not the previous camera color, a scalar used for
 * arbitrary outgoing directions, or an arena born for each receiver ray.
 * Based on Brixelizer GI's order-2 SH projection, SDK v1.1.4 (MIT), and the
 * source/probe directional integration in Godot SDFGI (MIT). The lookup
 * reproduces the low-frequency projection, not unrepresented delta signals. */
export const WORLD_INCIDENT_FIELD_WGSL=/* wgsl */`
struct WorldIncidentField{coeff:array<vec4f,9>}
// Four disjoint angular strata of the SAME actual positive-weight EMA
// estimator (one actual draw updates one stratum; no duplicated rays).
// Raw sample.weightedLi.w is its stratum's probability mass; a represented
// unknown still owns mass and zero known Li. Display picks with that mass
// and publishes its selected draw with w=1. Raw field is SH; display's RGB
// positions own representative integral/kernel response only.
struct IncidentAngularSample{directionState:vec4f,weightedLi:vec4f}
struct ViewIncidentField{field:WorldIncidentField,samples:array<IncidentAngularSample,4>}
fn incident_sample_hash(x:u32)->u32{var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn incident_sample_rand(x:u32)->f32{return(f32(incident_sample_hash(x)>>8u)+0.5)*(1.0/16777216.0);}

fn world_sh(w:vec3f)->array<f32,9>{
 return array<f32,9>(0.2820947918,0.4886025119*w.y,0.4886025119*w.z,0.4886025119*w.x,
  1.0925484306*w.x*w.y,1.0925484306*w.y*w.z,0.3153915653*(3.0*w.z*w.z-1.0),
  1.0925484306*w.x*w.z,0.5462742153*(w.x*w.x-w.y*w.y));
}
fn world_field_available(f:WorldIncidentField)->bool{return f.coeff[0].w>0.0;}
fn world_field_known(f:WorldIncidentField)->bool{return world_field_available(f)&&f.coeff[1].w==1.0;}
fn world_field_irradiance_signed(f:WorldIncidentField,n:vec3f)->vec3f{
 let y=world_sh(n);var e=f.coeff[0].rgb*y[0]*3.141592653589793;
 for(var i=1u;i<4u;i++){e+=f.coeff[i].rgb*y[i]*2.094395102393195;}
 for(var i=4u;i<9u;i++){e+=f.coeff[i].rgb*y[i]*0.7853981633974483;}
 return e;
}
fn world_field_irradiance(f:WorldIncidentField,n:vec3f)->vec3f{
 // Source recursion consumes only the represented low-bandwidth term.
 return max(world_field_irradiance_signed(f,n),vec3f(0.0));
}
fn world_irradiance_kernel_projected(n:vec3f,wi:vec3f)->f32{
 // SH addition theorem, exactly the three cosine-band factors above.
 let c=dot(n,wi);return 0.25+0.5*c+0.15625*(3.0*c*c-1.0);
}

`;
const COMMON=/* wgsl */`
struct SourceLightingParams{control:vec4u,sun:vec4f,radius:vec4f}
struct SourceDirect{wi:vec4f,incident:vec4f} // actual light direction; discrete-PDF weighted incoming RGB/status
fn sf_hash(x:u32)->u32{var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn sf_rand(x:u32)->f32{return(f32(sf_hash(x)>>8u)+0.5)*(1.0/16777216.0);}
fn sf_octa(n:vec3f)->vec2f{
 let p=n/(abs(n.x)+abs(n.y)+abs(n.z));return select((vec2f(1.0)-abs(p.yx))*sign(p.xy+vec2f(1e-20)),p.xy,p.z>=0.0);
}
fn sf_finite(v:vec3f)->bool{return all(abs(v)<=vec3f(3.402823466e38));}
fn sf_source_ray(r:WorldSurfaceRecord,d:vec3f,t:f32,shadow:bool)->GiSceneRay{
 return GiSceneRay(vec4f(r.positionSupport.xyz,1e-5),vec4f(d,t),vec4u(pack2x16snorm(sf_octa(r.geometric.xyz)),select(9u,11u,t>=1e19)|select(0u,${WORLD_DISTANCE_SHADOW_BIT}u,shadow),bitcast<u32>(r.positionSupport.w),r.identity.x+1u));
}
`;
/** Actual current source consumption drives a single angular owner per
 * canonical physical support. Direct source/material identity remains at
 * the precise record. Budget uses the previous card demand count/16,
 * not the number of merged representatives, so valid sharing yields more
 * independent directions per actual angular owner, not lower sampling.
 */
export const WORLD_SOURCE_SELECT_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_SURFACE_RECORD_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${COMMON}
@group(0) @binding(0) var<uniform> p:SourceLightingParams;
@group(0) @binding(1) var<storage,read> surfaces:array<WorldSurfaceRecord>;
@group(0) @binding(3) var<storage,read> sourceArgs:array<u32>;
@group(0) @binding(4) var<storage,read_write> field:array<WorldIncidentField>;
@group(0) @binding(5) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(6) var<storage,read_write> priority:array<u32>;
@group(0) @binding(7) var<storage,read> lastUse:array<u32>;
fn sf_recent(useEpoch:u32,epoch:u32)->bool{return useEpoch!=0u&&useEpoch<=epoch&&epoch-useEpoch<=32u;}
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let capacity=p.control.x;
 if i>=sourceArgs[3]||i>=capacity||arrayLength(&lastUse)<capacity*2u{return;}
 if (p.control.w&2u)!=0u{
  var prior=field[i];if prior.coeff[5].w>0.0{prior.coeff[1].w=2.0;prior.coeff[2].w=0.0;prior.coeff[7].w=1.0;field[i]=prior;}
 }
 let epoch=p.control.y+1u;
 if sf_recent(lastUse[i],epoch){atomicAdd(&work[4],1u);}
 if !sf_recent(lastUse[capacity+i],epoch){return;}
 let r=surfaces[i];if r.geometric.w!=1.0||abs(dot(r.geometric.xyz,r.geometric.xyz)-1.0)>0.002{return;}
 let old=field[i];
 // Incoming information belongs to geometry, not the anchor's particular
 // outgoing base material. Consumers retain their actual Native closure.
 if old.coeff[0].w<=0.0||(p.control.w&2u)!=0u{
  let at=atomicAdd(&work[2],1u);if at<capacity{priority[at]=i;}
 }else{
  let at=atomicAdd(&work[3],1u);if at<capacity{priority[capacity-1u-at]=i;}
 }
}
`;
/** Same compact budgeted stratification as actual View demand, on real
 * angular anchors. Every physically used owner has positive support.
 */
export const WORLD_SOURCE_REQUEST_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_SURFACE_RECORD_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${COMMON}
@group(0) @binding(0) var<uniform> p:SourceLightingParams;
@group(0) @binding(1) var<storage,read> surfaces:array<WorldSurfaceRecord>;
@group(0) @binding(3) var<storage,read> field:array<WorldIncidentField>;
@group(0) @binding(4) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read> priority:array<u32>;
fn sf_choose_member(j:u32,n:u32,q:u32,seed:u32)->u32{
 let k=j*(n/q)+u32(floor(f32(j)*f32(n%q)/f32(q)));
 let offset=min(n-1u,u32(sf_rand(seed)*f32(n)));return (offset+k)%n;
}
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;let capacity=p.control.x;
 let fresh=min(capacity,atomicLoad(&work[2]));let stable=min(capacity-fresh,atomicLoad(&work[3]));
 let budget=(atomicLoad(&work[4])+15u)/16u;let count=min(min(u32(p.radius.w),budget),fresh+stable);
 var qFresh=min(fresh,(2u*count+2u)/3u);
 if stable>0u&&fresh>0u&&count>=2u{qFresh=min(count-1u,max(1u,qFresh));}
 if count==1u&&fresh>0u&&stable>0u{qFresh=select(1u,0u,p.control.y%3u==2u);}
 let qStable=min(stable,count-qFresh);qFresh=min(fresh,count-qStable);
 if lane==0u{atomicStore(&work[0],qFresh+qStable);}
 if lane>=qFresh+qStable||lane>=u32(p.radius.w){return;}
 var i:u32;
 if lane<qFresh{i=priority[sf_choose_member(lane,fresh,qFresh,sf_hash(p.control.y^0x61c88647u))];}
 else{i=priority[capacity-1u-sf_choose_member(lane-qFresh,stable,qStable,sf_hash(p.control.y^0x9e3779b9u))];}
 if i>=capacity{return;}let r=surfaces[i];let old=field[i];
 atomicStore(&work[8u+lane],i);atomicStore(&work[8u+2u*u32(p.radius.w)+lane],0u);
 let seq=u32(min(old.coeff[5].w,16777214.0));let seed=sf_hash(i^sf_hash(r.identity.x)^r.identity.y);
 let u=fract(sf_rand(seed)+f32(seq)*0.7548776662466927);let v=fract(sf_rand(seed^0x9e3779b9u)+f32(seq)*0.5698402909980532);
 let z=select(2.0*u,sqrt(max(0.0,2.0*u-1.0)),u>=0.5);let radius=sqrt(max(0.0,1.0-z*z));let phi=6.28318530718*v;let n=r.geometric.xyz;
 let x=normalize(cross(select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(n.z)>0.9),n));let y=cross(n,x);
 let d=normalize(x*(radius*cos(phi))+y*(radius*sin(phi))+n*z);
 rays[lane]=sf_source_ray(r,d,1e20,false);
}
`;
export const WORLD_SOURCE_DISPATCH_WGSL=`
@group(0) @binding(0) var<storage,read> work:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<vec4u>;
@compute @workgroup_size(1)fn main(){
 let capacity=(arrayLength(&work)-8u)/7u;
 let n=min(capacity,work[0]);let shadow=min(capacity,work[1]);
 args[0]=vec4u((n+63u)/64u,1u,1u,n);args[1]=vec4u((shadow+63u)/64u,1u,1u,shadow);
}
`;
/** Actual direct source production is driven by consumers, not by the
 * slower angular-bounce partition. A newly demanded source gets its current
 * direct fact before later incident consumers, without repeat geometry.
 * Stable source light samples refresh on their existing phase. A finite
 * unresolved selected shadow keeps the SAME physical sample until resolved.
 * A single pass owns the shared current source-light fact. A finite Sun uses the same integrated-PCSS approximation as primary
 * lighting where its actual atlas covers the source; every other case asks the
 * world geometry product, with explicit unknown, not a fake lit result. */
export function worldSourceDirectWgsl(physical:boolean,csm:boolean):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${WORLD_SURFACE_RECORD_WGSL}${COMMON}
${INCIDENT_BRDF_CONSTANTS_WGSL}${LIGHT_DATABASE_READ_WGSL}${PRIMARY_VISIBILITY_INCIDENT_WGSL}${INCIDENT_SOURCE_CHOOSE_WGSL}
${physical?atmosphereUniformSunWgsl():""}
${csm?VSM_SAMPLING_TYPES_WGSL+SHARED_WORLD_SUN_VISIBILITY_WGSL:""}
@group(0) @binding(0) var<uniform> p:SourceLightingParams;
@group(0) @binding(1) var<storage,read> surfaces:array<WorldSurfaceRecord>;
@group(0) @binding(2) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> direct:array<SourceDirect>;
@group(0) @binding(4) var<storage,read> node:array<u32>;
@group(0) @binding(5) var<storage,read> active_local:array<u32>;
@group(0) @binding(6) var<storage,read_write> shadowRays:array<GiSceneRay>;
${physical?"@group(0) @binding(7) var<uniform> physical_environment:PhysicalEnvironmentParameters;":""}
 ${csm?"@group(0) @binding(8) var<uniform> vsm_constants:VsmSamplingConstants; @group(0) @binding(9) var shadow_atlas:texture_depth_2d; @group(0) @binding(10) var shadow_compare_sampler:sampler_comparison;":""}
@group(0) @binding(11) var<storage,read> lastUse:array<u32>;
@group(0) @binding(12) var<storage,read> sourceArgs:array<u32>;
fn sf_queue_shadow(i:u32,r:WorldSurfaceRecord,wi:vec3f,far:f32,rgb:vec3f){
 // Keep the exact selected light and its finite segment even if the
 // current compact visibility scratch is occupied. No resampling after a
 // capacity failure, no fabricated visibility; actual debt remains unpaid.
 direct[i]=SourceDirect(vec4f(wi,far),vec4f(rgb,0.0));
 let dst=atomicAdd(&work[1],1u);if dst>=u32(p.radius.w){return;}
 atomicStore(&work[8u+u32(p.radius.w)+dst],i);shadowRays[dst]=sf_source_ray(r,wi,far,true);
 direct[i].incident.w=2.0;
}
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=sourceArgs[3]||i>=p.control.x||i>=arrayLength(&lastUse){return;}
 let useEpoch=lastUse[i];let epoch=p.control.y+1u;
 if useEpoch==0u||useEpoch>epoch||epoch-useEpoch>32u{return;}
 let r=surfaces[i];if r.geometric.w!=1.0||abs(dot(r.geometric.xyz,r.geometric.xyz)-1.0)>0.002{return;}
 let old=direct[i];
 if old.incident.w==1.0&&i%16u!=p.control.y%16u{return;}
 if old.incident.w==0.0&&old.wi.w>1e-5&&old.wi.w<=1e20&&sf_finite(old.incident.rgb)&&
    abs(dot(old.wi.xyz,old.wi.xyz)-1.0)<0.002{
  sf_queue_shadow(i,r,old.wi.xyz,old.wi.w,old.incident.rgb);return;
 }
 var zero:SourceDirect;direct[i]=zero;let pos=r.positionSupport.xyz;
 let dirMask=directional_lights_iteration_mask(&node);let nd=countOneBits(dirMask);let nl=p.control.z;
 if nl>arrayLength(&active_local){return;}
 ${physical?`let hasSun=(p.control.w&1u)!=0u&&physical_environment.solar_disabled==0u;let hasMoon=physical_environment.moon_intensity>0.0;`:"let hasSun=false;let hasMoon=false;"}
 let cel=select(0u,1u,hasSun)+select(0u,1u,hasMoon);let count=nd+nl+cel;
 if count==0u{direct[i]=SourceDirect(vec4f(0.0),vec4f(0.0,0.0,0.0,1.0));return;}
 let seed=authored_light_hash(i^authored_light_hash(p.control.y)^0x69ab7f31u);var pick=ep_choose(count,seed);if pick>=count{return;}
 let xi=authored_light_sample_xi(vec2u(i,r.identity.y),p.control.y,pick);
 var inc:GpuPrimitiveTypeTable;var infinite=false;var shadow=false;var sun=false;
 ${physical?`if pick<cel{
  sun=hasSun&&pick==0u;var e=physical_environment;var axis=normalize(e.sun_direction_world);var cr=p.sun.w;
  if sun{e.moon_intensity=0.0;}else{e.solar_disabled=1u;axis=normalize(e.moon_direction_world);cr=cos(0.00455);if e.ground_sun_transmittance.w>0.5{return;}}
  inc=transport_directional_disc(axis,cr,atmosphere_sun_irradiance_uniform(pos,e),xi);infinite=true;shadow=true;
 }else{pick-=cel;`:""}
 if pick<nd{
  var remain=dirMask;for(var j=0u;j<pick;j++){remain=remain&(remain-1u);}let slot=countTrailingZeros(remain);
  let src=${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);inc=transport_sample_light(&node,(3u<<24u)|slot,pos,xi);infinite=true;shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
 }else{
  let tuple=active_local[pick-nd];let slot=tuple&0xffffffu;let kind=tuple>>24u;inc=transport_sample_light(&node,tuple,pos,xi);
  if kind==0u{let src=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;}
  else if kind==1u{let src=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;}
  else if kind==2u{let src=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;}
  else{return;}
 }
 ${physical?"}":""}
 let rgb=inc.color*f32(count);let wi=inc.direction;
 if !sf_finite(rgb)||any(rgb<vec3f(0.0)){return;}
 if all(rgb==vec3f(0.0)){direct[i]=SourceDirect(vec4f(0.0),vec4f(0.0,0.0,0.0,1.0));return;}
 if abs(dot(wi,wi)-1.0)>0.002{return;}
 if dot(r.geometric.xyz,wi)<=0.0{direct[i]=SourceDirect(vec4f(wi,0.0),vec4f(0.0,0.0,0.0,1.0));return;}
 if !shadow||(r.identity.w&${GPU_INSTANCE_FLAGS.ReceivesShadow}u)==0u{direct[i]=SourceDirect(vec4f(wi,0.0),vec4f(rgb,1.0));return;}
 ${csm&&physical?`if sun {
  let vis=world_sun_visibility(pos,r.geometric.xyz,normalize(p.sun.xyz),p.radius.x,vec2f(f32(i&65535u),f32(i>>16u)),f32(p.control.y));
  if vis.y==1.0{direct[i]=SourceDirect(vec4f(wi,1.0),vec4f(rgb*vis.x,1.0));return;}
 }`:""}
 let far=select(inc.distance-1e-5,1e20,infinite);if !(far>1e-5){return;}
 sf_queue_shadow(i,r,wi,far,rgb);
}
`;}
export const WORLD_SOURCE_SHADOW_RESOLVE_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_DISTANCE_HIT_WGSL}${worldSurfaceLookupWgsl(0,6)}${COMMON}
@group(0) @binding(0) var<uniform> p:SourceLightingParams;
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> hits:array<WorldDistanceHit>;
@group(0) @binding(4) var<storage,read_write> direct:array<SourceDirect>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=min(work[1],u32(p.radius.w)){return;}let i=work[8u+u32(p.radius.w)+lane];let old=direct[i];if old.incident.w!=2.0{return;}
 let h=hits[lane];if h.identity.x==0u&&(h.identity.w&${WORLD_DISTANCE_DEPARTURE_BIT}u)==0u{direct[i].incident.w=1.0;return;}
 if h.identity.x==1u{
  let ray=rays[lane];let actual=worldSurfaceBlockerLookup(h.identity.y,h.pointT.xyz,h.normalScale.w,ray.directionFar.xyz,ray.originNear.w-h.pointT.w,ray.directionFar.w-h.pointT.w,false);
  if actual.status==1u{direct[i].incident=vec4f(0.0,0.0,0.0,1.0);return;}
 }
 direct[i].incident.w=0.0;
}
`;

/** A true screen hit is a finite upper bound only after resolving its actual
 * source support. The subsequent world traversal still competes for any nearer
 * geometry; a finite interval miss is not world escape. */
export const WORLD_SOURCE_SCREEN_BOUND_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_DISTANCE_HIT_WGSL}${WORLD_SURFACE_RECORD_WGSL}${COMMON}
@group(0) @binding(0) var<uniform> p:SourceLightingParams;
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> screen:array<WorldDistanceHit>;
@group(0) @binding(4) var<storage,read> slotToOrdinal:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=work[0]{return;}let h=screen[lane];let r=rays[lane];
 if h.identity.x==3u&&(r.rules.y&0x20000000u)!=0u&&h.pointT.w>r.originNear.w&&h.pointT.w<r.directionFar.w{
  rays[lane].originNear.w=h.pointT.w;rays[lane].rules.y|=0x10000000u;return;
 }
 // Current screen Native is itself a real source product. Do not require a
 // duplicate world-chart texel just to consume its geometry/material/light.
 if h.identity.x!=1u||h.identity.y>=arrayLength(&slotToOrdinal)||!(h.pointT.w>r.originNear.w&&h.pointT.w<r.directionFar.w){return;}
 let ordinal=slotToOrdinal[h.identity.y];if ordinal==0u{return;}
 work[8u+2u*u32(p.radius.w)+lane]=h.identity.w+1u;
 rays[lane].directionFar.w=h.pointT.w;rays[lane].rules.y&=~2u;
 // Mature screen-first *approximate* low-frequency visibility only for a
 // currently raster-visible originating probe. Offscreen/world sources
 // still require actual finite-domain geometry competition.
 if (r.rules.y&0x20000000u)!=0u{rays[lane].rules.y|=0x40000000u;}
}
`;
export const WORLD_SOURCE_BOUNCE_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${WORLD_DISTANCE_HIT_WGSL}${worldSurfaceLookupWgsl(0,8)}${WORLD_INCIDENT_FIELD_WGSL}${COMMON}
struct GpuPrimitiveTypeTable { direction:vec3f,color:vec3f,radius:f32,distance:f32 }
${INCIDENT_BRDF_CONSTANTS_WGSL}${LIGHTING_BRDF_TYPES_WGSL}${LIGHTING_BRDF_MATH_WGSL}${INCIDENT_SOURCE_MATERIAL_WGSL}${ENVIRONMENT_BRDF_WGSL}${NATIVE_ENVIRONMENT_SAMPLE_WGSL}${INCIDENT_HEMISPHERE_TRANSFER_WGSL}
@group(0) @binding(0) var<uniform> p:SourceLightingParams;
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> hits:array<WorldDistanceHit>;
@group(0) @binding(4) var<storage,read> materials:array<GiSecondaryMaterial>;
@group(0) @binding(5) var<storage,read> direct:array<SourceDirect>;
@group(0) @binding(6) var<storage,read> field:array<WorldIncidentField>;

@group(0) @binding(10) var sky:texture_2d<f32>;
@group(0) @binding(11) var skySampler:sampler;
@group(0) @binding(12) var dfg:texture_2d<f32>;
@group(0) @binding(13) var transfer:texture_2d_array<f32>;
fn sf_store(lane:u32,v:vec4f){let at=8u+3u*u32(p.radius.w)+lane*4u;let raw=bitcast<vec4u>(v);work[at]=raw.x;work[at+1u]=raw.y;work[at+2u]=raw.z;work[at+3u]=raw.w;}
fn source_outgoing(index:u32,d:vec3f)->vec4f{
 if index>=p.control.x{return vec4f(0.0);}let r=world_surfaces[index];let m=materials[index];let sourceLight=direct[index];
 if m.energy.w!=1.0||bitcast<u32>(m.glossy.w)!=0u{return vec4f(0.0);}
 let wo=-d;let ng=r.geometric.xyz;let n=m.normal.xyz;if dot(ng,wo)<=0.0{return vec4f(0.0);}
 var result=m.emission.xyz;let g=SurfaceGeometry(n,ng,r.positionSupport.xyz,wo);let mat=ep_material(m,0u);
 if sourceLight.incident.w==1.0&&any(sourceLight.incident.rgb>vec3f(0.0)){
  let response=prepare_direct_physical(sourceLight.wi.xyz,g,mat);var reflected:ReflectedLight;apply_direct_physical(sourceLight.incident.rgb,response,&reflected);result+=reflected.diffuse+reflected.specular;
 }
 let anchor=ws_incident_anchor(index);let previous=field[anchor];var angularSpecularComplete=false;
 // Explicit Jacobi zero *initial condition*, not a failed query or a final
 // black result. A real pending estimate cannot become a complete bounce.
 if previous.coeff[0].w>0.0{
  // Previously accumulated lower-order samples are still a partial estimator.
  // Unknown samples remain a separate debt; do not propagate deadlock through all sources.
  let nv=max(dot(n,wo),0.0);let envDfg=sample_environment_dfg(dfg,skySampler,nv,m.normal.w);
  let e=environment_dfg_multi_scatter_f90(envDfg,m.specular.xyz,m.specular.w);
  let diffuse=world_field_irradiance(previous,n)*m.diffuse.xyz*RECIPROCAL_PI*environment_eon_diffuse_ratio(m.diffuse.xyz,nv,m.diffuse.w)*environment_ibl_diffuse_energy(e);
  let reflected=incident_hemisphere_transfer(previous,mat,g,transfer,skySampler);
  // World endpoints propagate represented low-frequency radiance only.
  // A finite high-order source remainder is still explicitly provisional;
  // another identical closest query cannot recover unresolved angular data.
  result+=diffuse+max(reflected.radiance,vec3f(0.0));
  angularSpecularComplete=reflected.supported&&all(reflected.residualL2==vec3f(0.0));
 }
 // Distinguish a genuinely resolved source connection from an angular
 // estimate still acquiring higher orders. A second exact geometry/material
 // query cannot repair angular-history debt; only a missing current direct
 // term needs that residual. Preserve actual known radiance in both cases.
 let hasScattering=any(m.diffuse.xyz>vec3f(0.0))||any(m.specular.xyz>vec3f(0.0))||m.specular.w>0.0;
 let complete=sourceLight.incident.w==1.0&&(!hasScattering||(anchor==index&&world_field_known(previous)&&(!any(m.specular.xyz>vec3f(0.0))||angularSpecularComplete)));
 let status=select(select(3.0,2.0,sourceLight.incident.w==1.0),1.0,complete);
 return select(vec4f(0.0),vec4f(result,status),sf_finite(result)&&all(result>=vec3f(0.0)));
}
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=work[0]{return;}sf_store(lane,vec4f(0.0));
 // The preceding direct-shadow consumer is complete. Reuse its now-dead
 // compact index lane for the actual geographical source demand.
 work[8u+u32(p.radius.w)+lane]=0u;let h=hits[lane];let r=rays[lane];let direction=r.directionFar.xyz;
 let screenIndex=work[8u+2u*u32(p.radius.w)+lane];
 // Accepted current raster endpoint has its own actual Native source
 // evaluation. World misses before a finite screen bound are not sky.
 if (r.rules.y&0x40000000u)!=0u{return;}
 if h.identity.x==0u{
  // An approximate source-departure or screen prefix may have skipped
  // a nearer surface. A miss in that suffix is not physical escape.
  if screenIndex!=0u||(r.rules.y&0x10000000u)!=0u||(h.identity.w&${WORLD_DISTANCE_DEPARTURE_BIT}u)!=0u{return;}
  let l=sample_native_environment_atlas_mip(sky,skySampler,direction,0u);if sf_finite(l)&&all(l>=vec3f(0.0)){sf_store(lane,vec4f(l,1.0));}return;
 }
 if h.identity.x!=1u{return;}
 let src=worldSurfaceLookup(h.identity.y,h.pointT.xyz,h.normalScale.w,direction,r.originNear.w-h.pointT.w,r.directionFar.w-h.pointT.w);
 if src.status==1u&&(dot(h.normalScale.xyz,h.normalScale.xyz)==0.0||dot(world_surfaces[src.index].geometric.xyz,h.normalScale.xyz)>0.5){work[8u+u32(p.radius.w)+lane]=src.index+1u;var v=source_outgoing(src.index,direction);if v.w==1.0&&((r.rules.y&0x10000000u)!=0u||(h.identity.w&${WORLD_DISTANCE_DEPARTURE_BIT}u)!=0u){v.w=2.0;}sf_store(lane,v);}
}
`;
/** Actual selected direction contributes its equal-area hemisphere integral.
 * Multi-scale temporal response follows the independent sample's observed
 * signal, not a display-history clamp or a fixed per-frame whole-scene reset. */
export function worldSourceFieldPublishWgsl(view=false):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${worldSurfaceLookupWgsl(0,7)}
@group(0) @binding(0) var<storage,read> work:array<u32>;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> field:array<${view?"ViewIncidentField":"WorldIncidentField"}>;
@group(0) @binding(4) var<storage,read_write> lastUse:array<atomic<u32>>;
@group(0) @binding(5) var<uniform> usageParams:vec4u;
${view?"@group(0) @binding(6) var<storage,read> proposalInverse:array<f32>;":""}
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=work[0]{return;}let index=work[8u+lane];let cap=(arrayLength(&work)-8u)/7u;
 // Demand belongs to the real source endpoint, not to whether its
 // current direct/incident sample was complete. First-use therefore
 // wakes the fixed chart even when exact residual is still needed.
 let used=work[8u+cap+lane];let sourceCapacity=ws_incident_capacity();
 if used>0u&&used-1u<sourceCapacity&&arrayLength(&lastUse)>=2u*sourceCapacity{
  let source=used-1u;let anchor=ws_incident_anchor(source);
  atomicMax(&lastUse[source],usageParams.x);atomicMax(&lastUse[sourceCapacity+anchor],usageParams.x);
 }
 let at=8u+3u*cap+lane*4u;let sampleValue=bitcast<vec4f>(vec4u(work[at],work[at+1u],work[at+2u],work[at+3u]));var old=field[index]${view?".field":""};
 let attempts=min(old.coeff[5].w+1.0,16777214.0);
 // Total physical attempts drive the progressive direction sequence;
 // current geometry/light epoch age drives the estimator. Weight never
 // depends on the sampled radiance (that would bias rare bright events).
 let age=min(old.coeff[2].w+1.0,16777214.0);
 let alpha=1.0/min(age,32.0);
 // Unknown directions belong to the real distribution with zero KNOWN
 // radiance, not completed black and not accepted-only renormalization.
 let e=unpack2x16snorm(rays[lane].rules.x);var ng=vec3f(e,1.0-abs(e.x)-abs(e.y));
 if ng.z<0.0{ng=vec3f((vec2f(1.0)-abs(ng.yx))*select(vec2f(-1.0),vec2f(1.0),ng.xy>=vec2f(0.0)),ng.z);}
 ng=normalize(ng);
 let inversePdf=${view?"proposalInverse[lane]":"6.28318530718/(0.5+clamp(dot(ng,rays[lane].directionFar.xyz),0.0,1.0))"};
 let pdfValid=inversePdf>0.0&&inversePdf<=25.13275;
 let inverseDensity=select(0.0,inversePdf*(1.0/6.28318530718),pdfValid);
 let valid=pdfValid&&(sampleValue.w==1.0||sampleValue.w==2.0||sampleValue.w==3.0);
 let unresolved=sampleValue.w!=1.0||!pdfValid;
 let c=select(0.0,dot(sampleValue.rgb,vec3f(0.2126,0.7152,0.0722))*inverseDensity,valid);
 let previousMean=select(old.coeff[3].w,0.0,age==1.0);
 let mean=mix(previousMean,c,alpha);
 let variance=max(0.0,mix(select(old.coeff[4].w,0.0,age==1.0),(c-previousMean)*(c-mean),alpha));
 let basis=world_sh(rays[lane].directionFar.xyz);
 for(var j=0u;j<9u;j++){
  let known=select(vec3f(0.0),sampleValue.rgb*(basis[j]*inversePdf),valid);
  old.coeff[j]=vec4f(mix(old.coeff[j].rgb,known,alpha),old.coeff[j].w);
 }
 old.coeff[0].w=min(select(old.coeff[0].w,0.0,age==1.0)+select(0.0,1.0,valid),16777214.0);
 old.coeff[2].w=age;old.coeff[3].w=mean;old.coeff[4].w=variance;old.coeff[5].w=attempts;
 old.coeff[6].w=min(old.coeff[6].w+select(0.0,1.0,unresolved),16777214.0);
 old.coeff[7].w=mix(old.coeff[7].w,select(0.0,1.0,unresolved),alpha);
 old.coeff[1].w=select(1.0,2.0,old.coeff[7].w>0.0);field[index]${view?".field":""}=old;
 ${view?`// Stratified directional reuse: four disjoint hemisphere quadrants.
 // Every actual observation belongs to one stratum. Maintain its exact
 // EMA probability mass and a conditional weighted reservoir; the sum is
 // the same distribution as the raw SH (including actual unknown draws).
 let axis=normalize(cross(select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(ng.z)>0.9),ng));
 let other=cross(ng,axis);let wi=rays[lane].directionFar.xyz;
 let sector=select(0u,1u,dot(axis,wi)>=0.0)+select(0u,2u,dot(other,wi)>=0.0);
 let weighted=select(vec3f(0.0),sampleValue.rgb*inversePdf,valid);
 for(var j=0u;j<4u;j++){
  let old=field[index].samples[j];let retained=(1.0-alpha)*clamp(old.weightedLi.w,0.0,1.0);
  var mass=retained;
  if j==sector{
   mass+=alpha;
   let random=incident_sample_rand(index^incident_sample_hash(usageParams.x)^incident_sample_hash(u32(attempts))^incident_sample_hash(j+0x7939b989u));
   if retained==0.0||random*mass<alpha{
    field[index].samples[j]=IncidentAngularSample(vec4f(wi,select(0.0,sampleValue.w,pdfValid)),vec4f(weighted,mass));
   }
  }
  field[index].samples[j].weightedLi.w=mass;
 }`:""}
}
`;}
export const WORLD_SOURCE_FIELD_PUBLISH_WGSL=worldSourceFieldPublishWgsl(false);
