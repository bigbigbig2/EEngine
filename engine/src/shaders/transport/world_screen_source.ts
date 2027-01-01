import { PRIMARY_PROBE_MAP_WGSL } from "./primary_incident_gather.js";
import { LIGHT_DATABASE_READ_WGSL,DIRECTIONAL_LIGHT_DESCRIPTOR,POINT_LIGHT_DESCRIPTOR,SPOT_LIGHT_DESCRIPTOR,RECT_AREA_LIGHT_DESCRIPTOR,LIGHT_FLAG_SOURCE_SHADOW } from "../../gpu/LightDatabase.js";
import { CLOSURE_PIXEL_FLAG_SLAB2 } from "../../gpu/SparseTileClosurePoolAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL,OPENPBR_CLOSURE_MATH_WGSL } from "../lighting_brdf.js";
import { DEFERRED_LOCAL_UNPACK_WGSL,OPAQUE_DEFERRED_EXT_MASK,OPAQUE_DEFERRED_FLAG_EMISSIVE,OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW } from "../deferred_surface_read.js";
import { INCIDENT_BRDF_CONSTANTS_WGSL,INCIDENT_SOURCE_CHOOSE_WGSL } from "./incident_source_math.js";
import { PRIMARY_VISIBILITY_INCIDENT_WGSL } from "./primary_visibility.js";
import { atmosphereUniformSunWgsl } from "../atmosphere/runtime.js";
import { INCIDENT_HEMISPHERE_TRANSFER_WGSL } from "./incident_hemisphere_transfer.js";
import { WORLD_DISTANCE_HIT_WGSL } from "./world_distance_field.js";
import { WORLD_INCIDENT_FIELD_WGSL } from "./world_source_lighting.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";

const COMMON=/* wgsl */`
${GI_SCENE_RAY_WGSL}
${INCIDENT_BRDF_CONSTANTS_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}
struct SourceLightingParams{control:vec4u,sun:vec4f,radius:vec4f}
struct ScreenNative { g:SurfaceGeometry,m:StandardMaterial,emission:vec3f,ordinal:u32,descriptor:u32,slot:u32,flags:u32,footprint:f32,valid:bool }
@group(0) @binding(0) var<uniform> p:SourceLightingParams;
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read> deferred_closure_pool:array<vec4u>;
@group(0) @binding(8) var depth:texture_depth_2d;
@group(0) @binding(9) var deferred_rt0:texture_2d<f32>;
@group(0) @binding(10) var deferred_rt1:texture_2d<f32>;
@group(0) @binding(11) var deferred_rt2:texture_2d<u32>;
@group(0) @binding(12) var visibility:texture_2d<u32>;
@group(0) @binding(13) var<storage,read> slotToOrdinal:array<u32>;
const SCREEN_GEOMETRY_ACCEPTED:u32=0x40000000u;
// This private work-bit is assigned only after current Native and the actual
// bounded geometry route qualify. The next pass may not consume arbitrary
// screen candidates merely because an unrelated world result was available.
const SCREEN_SOURCE_QUALIFIED:u32=0x80000000u;
fn ss_finite(v:vec3f)->bool{return all(abs(v)<=vec3f(3.402823466e38));}
fn ss_rgb(v:vec3f)->bool{return ss_finite(v)&&all(v>=vec3f(0.0));}
fn ss_cap()->u32{return u32(p.radius.w);}
fn ss_screen_word(lane:u32)->u32{return 8u+2u*ss_cap()+lane;}
fn ss_update_word(lane:u32)->u32{return 8u+3u*ss_cap()+lane*4u;}
fn ss_load(lane:u32)->vec4f{let a=ss_update_word(lane);return bitcast<vec4f>(vec4u(work[a],work[a+1u],work[a+2u],work[a+3u]));}
fn ss_store(lane:u32,val:vec4f){let a=ss_update_word(lane);let v=bitcast<vec4u>(val);work[a]=v.x;work[a+1u]=v.y;work[a+2u]=v.z;work[a+3u]=v.w;}
fn ss_native(pixel:vec2u,dims:vec4u,inv:mat4x4f,d:vec3f)->ScreenNative{
 var out:ScreenNative;
 if any(pixel>=dims.xy)||abs(dot(d,d)-1.0)>0.002{return out;}
 let pos2=vec2i(pixel);let z=textureLoad(depth,pos2,0);let rt2=textureLoad(deferred_rt2,pos2,0).xy;let flags=rt2.y;
 let key=textureLoad(visibility,pos2,0).xy;let descriptor=key.y&0xffffffu;
 if !(z>0.0&&z<=1.0)||!deferred_is_valid_pixel(flags,dims.z)||key.x>=arrayLength(&slotToOrdinal)||descriptor==0u||descriptor==0xffffffu{return out;}
 let ordinal=slotToOrdinal[key.x];if ordinal==0u{return out;}
 var s1=ClosureSlab1Load(false,vec4u(0u),0u,0u,0u);
 if closure_pool_active(){s1=closure_pool_load_slab1(pixel);}
 let needsSlab=(flags&${OPAQUE_DEFERRED_EXT_MASK}u)!=0u&&!deferred_is_water_coat(flags);
 if needsSlab&&!s1.valid{return out;}
 if s1.valid&&(s1.pixel_flags&${CLOSURE_PIXEL_FLAG_SLAB2}u)!=0u&&!closure_pool_load_slab2(s1).valid{return out;}
 let n=deferred_surface_unpack_local_with_s1(pixel,rt2,s1);
 if abs(dot(n.geometry_normal,n.geometry_normal)-1.0)>0.002||abs(dot(n.mapped_normal,n.mapped_normal)-1.0)>0.002||dot(n.geometry_normal,-d)<=0.0{return out;}
 let uv=(vec2f(pixel)+0.5)/vec2f(dims.xy);
 let h=inv*vec4f(uv.x*2.0-1.0,1.0-uv.y*2.0,z,1.0);let hx=h+inv[0]*(2.0/f32(dims.x));let hy=h-inv[1]*(2.0/f32(dims.y));
 let point=h.xyz/h.w;let footprint=max(length(hx.xyz/hx.w-point),length(hy.xyz/hy.w-point));
 if !ss_finite(point)||!(footprint>0.0&&footprint<3.402823466e38){return out;}
 var emission=vec3f(0.0);
 if (flags&${OPAQUE_DEFERRED_FLAG_EMISSIVE}u)!=0u{if !s1.valid{return out;}emission=closure_slab1_emissive(s1);}
 if !ss_rgb(emission){return out;}
 out.g=SurfaceGeometry(n.mapped_normal,n.geometry_normal,point,-d);out.m=n.material;out.emission=emission;
 out.ordinal=ordinal;out.descriptor=key.y;out.slot=key.x+1u;out.flags=flags;out.footprint=footprint;out.valid=true;
 return out;
}
`;

/** Actual current-screen Native surface evaluation along the queried outgoing
 * direction. This is not previous-camera RGB. Physical Sun uses the already
 * produced primary visibility product. Unavailable shadow facts remain a
 * genuine necessary exact residual. Higher angular transport is independent
 * and explicitly still partial, even when all current direct terms resolve. */
export function worldScreenSourceWgsl(physical:boolean,sunMask:boolean):string{return /* wgsl */`
${COMMON}
${WORLD_DISTANCE_HIT_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${PRIMARY_VISIBILITY_INCIDENT_WGSL}
${INCIDENT_SOURCE_CHOOSE_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${physical?atmosphereUniformSunWgsl():""}
struct ScreenViewParams{inverseVP:mat4x4f,dimensions:vec4u}
@group(0) @binding(3) var<storage,read> hits:array<WorldDistanceHit>;
@group(0) @binding(4) var<storage,read> node:array<u32>;
@group(0) @binding(5) var<storage,read> active_local:array<u32>;
@group(0) @binding(7) var<uniform> view:ScreenViewParams;
${physical&&sunMask?"@group(0) @binding(14) var currentSunMask:texture_2d<f32>;":""}
${physical?"@group(0) @binding(15) var<uniform> physical_environment:PhysicalEnvironmentParameters;":""}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=work[0]||lane>=ss_cap(){return;}
 let encoded=work[ss_screen_word(lane)];if encoded==0u{return;}
 let ray=rays[lane];let h=hits[lane];
 // An actual accepted screen primary route is explicitly approximate.
 // On the other routes only a physical finite interval miss certifies no
 // nearer world competition. Never trust an unresolved SDF or an unrelated
 // coarse same-ordinal hit merely because a pixel also exists.
 if (ray.rules.y&SCREEN_GEOMETRY_ACCEPTED)==0u&&!(h.identity.x==0u&&(ray.rules.y&2u)==0u){return;}
 let index=(encoded&~SCREEN_SOURCE_QUALIFIED)-1u;
 let pixel=vec2u(index%view.dimensions.x,index/view.dimensions.x);
 let s=ss_native(pixel,view.dimensions,view.inverseVP,ray.directionFar.xyz);if !s.valid{return;}
 // Even finite-screen endpoints retain their actual current geometric point.
 // A tolerance of their real pixel footprint is an explicit screen estimate,
 // not permission to use a different neighboring layer.
 let delta=s.g.position-(ray.originNear.xyz+ray.directionFar.xyz*ray.directionFar.w);
 if !ss_finite(delta)||length(delta)>max(1e-5,s.footprint*2.0){return;}
 work[ss_screen_word(lane)]=encoded|SCREEN_SOURCE_QUALIFIED;
 let emission=s.emission;
 // Continuous source estimators cannot replace a delta lobe.
 if s.m.independentKind!=0u&&s.m.roughness<=0.0{ss_store(lane,vec4f(emission,3.0));return;}
 let dirMask=directional_lights_iteration_mask(&node);let nd=countOneBits(dirMask);let nl=p.control.z;
 if nl>arrayLength(&active_local){ss_store(lane,vec4f(emission,3.0));return;}
 ${physical?`let hasSun=(p.control.w&1u)!=0u&&physical_environment.solar_disabled==0u;let hasMoon=physical_environment.moon_intensity>0.0;`:"let hasSun=false;let hasMoon=false;"}
 let cel=select(0u,1u,hasSun)+select(0u,1u,hasMoon);let count=nd+nl+cel;
 if count==0u{ss_store(lane,vec4f(emission,2.0));return;}
 let seed=authored_light_hash(index^authored_light_hash(p.control.y)^authored_light_hash(lane)^0x69ab7f31u);
 var pick=ep_choose(count,seed);if pick>=count{ss_store(lane,vec4f(emission,3.0));return;}
 let xi=authored_light_sample_xi(pixel,p.control.y,pick);
 var inc:GpuPrimitiveTypeTable;var shadow=false;var sun=false;
 ${physical?`if pick<cel {
  sun=hasSun&&pick==0u;var e=physical_environment;var axis=normalize(e.sun_direction_world);var cr=p.sun.w;
  if sun{e.moon_intensity=0.0;}else{e.solar_disabled=1u;axis=normalize(e.moon_direction_world);cr=cos(0.00455);if e.ground_sun_transmittance.w>0.5{ss_store(lane,vec4f(emission,3.0));return;}}
  inc=transport_directional_disc(axis,cr,atmosphere_sun_irradiance_uniform(s.g.position,e),xi);shadow=true;
 }else{pick-=cel;`:""}
 if pick<nd{
  var remain=dirMask;for(var j=0u;j<pick;j++){remain=remain&(remain-1u);}let slot=countTrailingZeros(remain);
  let src=${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);inc=transport_sample_light(&node,(3u<<24u)|slot,s.g.position,xi);shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
 }else{
  let tuple=active_local[pick-nd];let slot=tuple&0xffffffu;let kind=tuple>>24u;
  inc=transport_sample_light(&node,tuple,s.g.position,xi);
  if kind==0u{let src=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;}
  else if kind==1u{let src=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;}
  else if kind==2u{let src=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;}
  else{ss_store(lane,vec4f(emission,3.0));return;}
 }
 ${physical?"}":""}
 if !ss_rgb(inc.color){ss_store(lane,vec4f(emission,3.0));return;}
 if all(inc.color==vec3f(0.0)){ss_store(lane,vec4f(emission,2.0));return;}
 let wi=inc.direction;if abs(dot(wi,wi)-1.0)>0.002{ss_store(lane,vec4f(emission,3.0));return;}
 if dot(s.g.geometric_normal,wi)<=0.0{ss_store(lane,vec4f(emission,2.0));return;}
 let response=prepare_direct_physical(wi,s.g,s.m);var reflected:ReflectedLight;
 apply_direct_physical(inc.color*f32(count),response,&reflected);let radiance=reflected.diffuse+reflected.specular;
 if !ss_rgb(radiance){ss_store(lane,vec4f(emission,3.0));return;}
 if all(radiance==vec3f(0.0))||!shadow||(s.flags&${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u)==0u{ss_store(lane,vec4f(emission+radiance,2.0));return;}
 ${physical&&sunMask?`if sun{
  let v=textureLoad(currentSunMask,vec2i(pixel),0).r;
  if v>=0.0&&v<=1.0{ss_store(lane,vec4f(emission+radiance*v,2.0));return;}
 }`:""}
 ss_store(lane,vec4f(emission,3.0));
}
`;}

/** Previous View's actual incident angular product may serve current outgoing
 * surfaces under matching physical identity. Never read camera RGB and never
 * feed an unrelated surface, newly exposed layer, or unresolved direct trace
 * into the ordinary radiance estimate. */
export const WORLD_SCREEN_SOURCE_PRIOR_WGSL=/* wgsl */`
${COMMON}
${WORLD_INCIDENT_FIELD_WGSL}${PRIMARY_PROBE_MAP_WGSL}${OPENPBR_CLOSURE_MATH_WGSL}${INCIDENT_HEMISPHERE_TRANSFER_WGSL}
${ENVIRONMENT_BRDF_WGSL}
struct ScreenPriorParams{inverseVP:mat4x4f,previousVP:mat4x4f,dimensions:vec4u}
struct ScreenProbe{positionRadius:vec4f,geometric:vec4f,identity:vec4u}
@group(0) @binding(3) var<storage,read> previousProbes:array<ScreenProbe>;
@group(0) @binding(4) var<storage,read> previousSubcells:array<vec4u>;
@group(0) @binding(5) var<storage,read> previousField:array<ViewIncidentField>;
@group(0) @binding(7) var<uniform> view:ScreenPriorParams;
@group(0) @binding(14) var dfg:texture_2d<f32>;
@group(0) @binding(15) var dfgSampler:sampler;
@group(0) @binding(16) var transfer:texture_2d_array<f32>;
fn ss_compatible(s:ScreenNative,r:ScreenProbe)->f32{
 if r.identity.w==0u||r.identity.w!=s.slot||r.identity.x!=s.ordinal||dot(r.geometric.xyz,s.g.geometric_normal)<0.98{return -1.0;}
 let same=(r.identity.y&0x7fffffffu)==(s.descriptor&0x7fffffffu);
 if !same&&view.dimensions.w!=0u{return -1.0;}
 let delta=r.positionRadius.xyz-s.g.position;if !ss_finite(delta){return -1.0;}
 let scale=max(1e-5,max(s.footprint,r.geometric.w));
 if abs(dot(delta,s.g.geometric_normal))>scale*0.5{return -1.0;}
 let d2=dot(delta,delta);let radius=max(scale,r.positionRadius.w);
 if d2>radius*radius{return -1.0;}
 if !same {
  if d2>scale*scale||d2>r.positionRadius.w*r.positionRadius.w{return -1.0;}
  let span=sqrt(d2);let nd=dot(r.geometric.xyz,s.g.geometric_normal);
  let numerical=max(1e-5,2e-6*max(length(r.positionRadius.xyz),length(s.g.position)));
  let width=numerical+(0.015+0.5*sqrt(max(0.0,1.0-nd*nd)))*span;
  if max(abs(dot(delta,s.g.geometric_normal)),abs(dot(delta,r.geometric.xyz)))>width{return -1.0;}
 }
 return d2;
}
fn ss_previous(s:ScreenNative)->u32{
 let q=view.previousVP*vec4f(s.g.position,1.0);if !(q.w>0.0){return 0xffffffffu;}
 let z=q.xyz/q.w;if !ss_finite(z)||any(abs(z.xy)>vec2f(1.0))||z.z<0.0||z.z>1.0{return 0xffffffffu;}
 let pix=vec2f((z.x*0.5+0.5)*f32(view.dimensions.x),(0.5-z.y*0.5)*f32(view.dimensions.y));
 let grid=(view.dimensions.xy+7u)/8u;let tile=vec2i(floor(pix/8.0));
 var best=0xffffffffu;var score=3.402823466e38;
 for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
  let t=tile+vec2i(x,y);if any(t<vec2i(0))||any(t>=vec2i(grid)){continue;}
  let b=u32(t.y)*grid.x+u32(t.x);if b>=arrayLength(&previousSubcells){continue;}
  let packed=previousSubcells[b];
  for(var j=0u;j<6u;j++){
   let idx=primary_probe_map_index(packed,j);if idx==0u{continue;}let k=idx-1u;
   if k>=arrayLength(&previousProbes)||k>=arrayLength(&previousField){continue;}
   if !world_field_available(previousField[k].field){continue;}
   let d=ss_compatible(s,previousProbes[k]);if d>=0.0&&d<score{score=d;best=k;}
  }
 }}
 return best;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if view.dimensions.w!=0u||lane>=work[0]||lane>=ss_cap(){return;}let encoded=work[ss_screen_word(lane)];
 if (encoded&SCREEN_SOURCE_QUALIFIED)==0u{return;}
 let old=ss_load(lane);if old.w!=2.0{return;}
 let index=(encoded&~SCREEN_SOURCE_QUALIFIED)-1u;
 let pixel=vec2u(index%view.dimensions.x,index/view.dimensions.x);
 let ray=rays[lane];let s=ss_native(pixel,view.dimensions,view.inverseVP,ray.directionFar.xyz);if !s.valid{return;}
 let m=s.m;
 // The current SH2 terminal integration is an ordinary low-frequency base
 // BRDF product. Additional independent/film/coat/fuzz/transmission lobes
 // remain explicitly outstanding, not silently treated as ordinary.
 if m.independentKind!=0u||m.coatFactor>0.0||m.thinFilmWeight>0.0||m.fuzzWeight>0.0||m.anisotropyStrength>0.0||m.translucencyWeight>0.0{return;}
 let k=ss_previous(s);if k==0xffffffffu{return;}let f=previousField[k].field;
 let n=s.g.shading_normal;let wo=s.g.view_direction;let nv=max(dot(n,wo),0.0);
 let e=environment_dfg_multi_scatter_f90(sample_environment_dfg(dfg,dfgSampler,nv,m.roughness),m.specularF0,m.specularF90);
 let diff=world_field_irradiance(f,n)*m.diffuse*RECIPROCAL_PI*environment_eon_diffuse_ratio(m.diffuse,nv,m.diffuseRoughness)*environment_ibl_diffuse_energy(e);
 let reflected=incident_hemisphere_transfer(f,m,s.g,transfer,dfgSampler);let glossy=max(reflected.radiance,vec3f(0.0));
 let rgb=old.rgb+diff+glossy;if ss_rgb(rgb){ss_store(lane,vec4f(rgb,2.0));}
}
`;
