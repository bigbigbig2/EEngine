import {giFieldDiffuseResidualWgsl} from "./gi_field_diffuse_residual.js";
import {FOG_SPARSE_AIR_TRACKING_WGSL} from "../atmosphere/fog_sparse_air_tracking.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES } from "../../gpu/GeometryQueryDirectory.js";
import { secondaryMediumTransmittanceWgsl } from "./gi_secondary_medium_transmittance.js";
import { GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl } from "./gi_scene_query.js";
import { GI_OPTICAL_SAMPLE_WGSL } from "./gi_optical_sample.js";
import { GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl } from "./gi_scene_material.js";
import { GI_DYNAMIC_LOCAL_REQUEST_WGSL,giDynamicLocalSamplerWgsl } from "./gi_dynamic_local_shadow.js";
import { GI_FORWARD_ARENA_WGSL,GI_FORWARD_PATH_WGSL,giForwardPathWgsl,FGI_SAMPLING_WGSL,FGI_RECEIVER_RESPONSE_WGSL } from "./gi_forward_incident.js";
import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "../surface_occlusion.js";
import { GI_SECONDARY_EXTENDED_BRDF_WGSL } from "./gi_secondary_extended.js";
import { GI_DIELECTRIC_TRANSPORT_WGSL } from "./gi_dielectric_transport.js";
import { GI_SECONDARY_MEDIUM_WGSL } from "./gi_secondary_medium.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { cloudBindingsWgsl } from "../clouds.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import type { SecondaryEventClass } from "./gi_secondary_events.js";

/** Pure common path RNG/basis, independent of any receiver arena. */
export const GI_SECONDARY_NUMERIC_WGSL=/* wgsl */ `
fn fgi_hash(x:u32)->u32{var h=x;h=(h^(h>>16u))*0x7feb352du;h=(h^(h>>15u))*0x846ca68bu;return h^(h>>16u);}
fn fgi_rand(x:u32)->f32{return (f32(fgi_hash(x)>>9u)+0.5)*(1.0/8388608.0);}
fn fgi_basis(n:vec3f)->mat3x3f{let axis=select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(n.z)>0.999);let t=normalize(cross(axis,n));return mat3x3f(t,cross(n,t),n);}
fn fgi_finite_normal(n:vec3f)->bool{let d=dot(n,n);return d>0.999&&d<1.001;}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
`;
/** Common unquantized actual secondary hit material response. It accepts only
 * physical closure families the real Native evaluator has qualified. */
export const GI_SECONDARY_BRDF_WGSL=/* wgsl */ `
const PI:f32=3.14159265358979323846;
const RECIPROCAL_PI:f32=1.0/PI;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
fn sec_supported(hit:GiSceneHit,s:GiSecondaryMaterial,ray:GiSceneRay,extended:bool,dielectric:bool)->bool{
 let kind=bitcast<u32>(s.glossy.w);let glass=dielectric&&(kind==6u||kind==7u);
 return hit.identity.x==1u&&hit.attributes.geometric.w!=0.0&&s.energy.w==1.0&&
   (hit.identity.w&${GPU_INSTANCE_FLAGS.Unlit}u)==0u&&((hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)==0u||glass)&&
   fgi_finite_normal(hit.attributes.geometric.xyz)&&fgi_finite_normal(s.normal.xyz)&&
   fgi_finite_normal(s.glossy.xyz)&&fgi_finite_normal(ray.directionFar.xyz)&&
   dot(-ray.directionFar.xyz,hit.attributes.geometric.xyz)>0.0&&fgi_rgb_valid(s.diffuse.rgb)&&
   fgi_rgb_valid(s.specular.rgb)&&fgi_rgb_valid(s.energy.rgb)&&fgi_rgb_valid(s.emission.rgb)&&
   s.normal.w>=0.0&&s.normal.w<=1.0&&s.emission.w>=0.0&&s.emission.w<=1.0&&(kind<=2u||(extended&&kind==5u)||glass);
}
fn sec_mat(s:GiSecondaryMaterial)->StandardMaterial{
 var m:StandardMaterial;
 m.diffuse=s.diffuse.rgb;m.diffuseRoughness=s.diffuse.w;m.roughness=s.normal.w;
 m.specularF0=s.specular.rgb;m.specularF90=s.specular.w;m.energyCompensation=s.energy.rgb;
 m.f82Tint=vec3f(1.0);m.independentKind=select(0u,bitcast<u32>(s.glossy.w),bitcast<u32>(s.glossy.w)<=2u);m.independentGlossyNormal=s.glossy.xyz;
 return m;
}
fn sec_weight(m:StandardMaterial,g:SurfaceGeometry,l:vec3f)->vec3f{
 if dot(g.geometric_normal,l)<=0.0{return vec3f(0.0);}
 let response=prepare_direct_physical(l,g,m);
 return (response.diffuse*RECIPROCAL_PI+response.specular)*response.no_l;
}
struct SecDirection{direction:vec3f,weight:vec3f,valid:bool,delta:bool,cone:f32}
fn sec_direction(s:GiSecondaryMaterial,g:SurfaceGeometry,seed:u32)->SecDirection{
 let kind=bitcast<u32>(s.glossy.w);let wo=g.view_direction;
 let dn=s.normal.xyz;let sn=s.glossy.xyz;
 let diffuse=any(s.diffuse.rgb>vec3f(0.0))&&dot(dn,wo)>0.0;
 let glossy=any(s.specular>vec4f(0.0))&&dot(sn,wo)>0.0;
 if !diffuse&&!glossy{return SecDirection(vec3f(0.0),vec3f(0.0),true,false,0.0);}
 let pd=select(select(0.0,1.0,diffuse),0.5,diffuse&&glossy);
 let chooseDiffuse=fgi_rand(seed)<pd;
 let u=fgi_rand(seed^0x91f63a17u);let phi=6.283185307179586*fgi_rand(seed^0xac759e83u);
 let rawAlpha=s.normal.w*s.normal.w;
 let delta=kind!=0u&&rawAlpha*rawAlpha<=2.0e-10;
 let alpha=select(max(rawAlpha,1.0e-4),rawAlpha,kind!=0u);
 var l=vec3f(0.0);
 if chooseDiffuse{
   let r=sqrt(u);l=normalize(fgi_basis(dn)*vec3f(r*cos(phi),r*sin(phi),sqrt(1.0-u)));
 }else if delta{
   l=normalize(reflect(-wo,sn));
   if dot(l,g.geometric_normal)<=0.0{return SecDirection(l,vec3f(0.0),true,false,0.0);}
   return SecDirection(l,s.specular.rgb/(1.0-pd),true,true,0.0);
 }else{
   var tan2=alpha*alpha*u/(1.0-u);
   if kind==2u{tan2=-alpha*alpha*log(1.0-u);}
   let z=inverseSqrt(1.0+tan2);let r=sqrt(max(1.0-z*z,0.0));
   let h=normalize(fgi_basis(sn)*vec3f(r*cos(phi),r*sin(phi),z));
   l=normalize(reflect(-wo,h));
 }
 if dot(l,g.geometric_normal)<=0.0{return SecDirection(l,vec3f(0.0),true,false,0.0);}
 let pdfD=max(dot(dn,l),0.0)*RECIPROCAL_PI;var pdfS=0.0;
 if !delta&&glossy{
   let hv=wo+l;let h2=dot(hv,hv);
   if h2>1.0e-20{
     let h=hv*inverseSqrt(h2);let nh=dot(sn,h);let vh=dot(wo,h);
     if nh>0.0&&vh>0.0{
       let a2=alpha*alpha;let tangent=h-sn*nh;let t2=dot(tangent,tangent);
       let denom=t2+a2*nh*nh;
       var d=a2/(PI*denom*denom);
       if kind==2u{let nh2=nh*nh;d=exp(-t2/(nh2*a2))/(PI*a2*nh2*nh2);}
       pdfS=d*nh/(4.0*vh);
     }
   }
 }
 let pdf=pd*pdfD+(1.0-pd)*pdfS;
 if !(pdf>0.0&&pdf<=3.402823466e38){return SecDirection(l,vec3f(0.0),false,false,0.0);}
 // Independent delta lobe is handled in its actual discrete measure above;
 // continuous sampled direction cannot contribute that lobe.
 let weighted=sec_weight(sec_mat(s),g,l)/pdf;
 // Continuous proposal from a known broad source lobe. When another
 // sharp continuous lobe can contribute to the same mixed-direction weight,
 // retain that narrower angular support. No broad claim for a delta.
 let cone=select(select(rawAlpha,0.0,delta),1.0,chooseDiffuse&&!glossy);
 return SecDirection(l,weighted,fgi_rgb_valid(weighted),false,cone);
}
`;

/** Shared existing Core8/MASK continuation consumes these requests, not a
 * second visibility tracer. Every source, including unshadowed, has real
 * estimator support at the actual secondary hit. */
export function giForwardSecondaryDirectWgsl(physical=false,clouds=false,continuation=false,generic=false,extended=false,dielectric=false,medium=false,eventClass:SecondaryEventClass="all",compactHits=false,compactMaterials=false):string{
 const ordinary=eventClass==="ordinary",typed=eventClass!=="all",complexDielectric=dielectric&&!ordinary,complexExtended=extended&&!ordinary,volumePossible=medium&&!ordinary;
 if(typed&&!generic)throw new Error("Typed secondary source requires the actual shared executor");
 return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(dielectric,medium,false)}
${GI_DYNAMIC_LOCAL_REQUEST_WGSL}
${giDynamicLocalSamplerWgsl(false)}
${generic?`@group(0) @binding(0) var<uniform> genericCount:vec4u;`:`@group(0) @binding(0) var<storage,read> fgi_arena:array<u32>;
fn fgi_word(i:u32)->u32{return fgi_arena[i];}`}
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> primaryRays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> requests:array<DynLocalRequest>;
@group(0) @binding(4) var<storage,read_write> localResults:array<vec4f>;
@group(0) @binding(5) var<storage,read_write> args:array<atomic<u32>>;
@group(0) @binding(9) var<storage,read> primaryHits:array<${compactHits?"u32":"GiSceneHit"}>;
${compactHits?giCompactFactArenaWgsl("primaryHits"):""}
@group(0) @binding(10) var<storage,read> exactMaterials:array<${compactMaterials?"u32":"GiSecondaryMaterial"}>;
${compactMaterials?giCompactMaterialArenaWgsl("exactMaterials",false):""}
@group(0) @binding(11) var<storage,read> paths:array<vec4u>;
${typed?`@group(0) @binding(12) var<storage,read> eventLanes:array<vec2u>;
@group(0) @binding(13) var<uniform> activeCount:vec4u;`:continuation?`@group(0) @binding(12) var<storage,read> activeMap:array<u32>;
@group(0) @binding(13) var<uniform> activeCount:vec4u;`:""}
${complexDielectric?`@group(0) @binding(14) var<storage,read> medium_bounds:array<vec4f>;`:""}
${generic?GI_SECONDARY_NUMERIC_WGSL:GI_FORWARD_ARENA_WGSL+FGI_SAMPLING_WGSL}
${GI_SECONDARY_BRDF_WGSL}
${complexExtended?GI_SECONDARY_EXTENDED_BRDF_WGSL:""}
${complexDielectric?GI_DIELECTRIC_TRANSPORT_WGSL:""}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${medium?secondaryMediumTransmittanceWgsl():""}
${physical?`
${atmosphereRuntimeWgsl()}
${medium?FOG_SPARSE_AIR_TRACKING_WGSL:""}
@group(1) @binding(0) var<uniform> physicalSource:PhysicalEnvironmentParameters;
@group(1) @binding(1) var airTransmittance:texture_2d<f32>;
@group(1) @binding(2) var airSampler:sampler;
${clouds?cloudBindingsWgsl(1,3,true):""}
fn sec_celestial_sample(center:vec3f,irr:vec3f,radius:f32,xi:vec2f)->Incident{
 // E is actual perpendicular disk irradiance at the hit. Uniform solid-angle
 // proposal has exact Omega/(pi*sin(radius)^2)=2/(1+cos(radius)).
 let halfSin=sin(radius*0.5);let dmMax=2.0*halfSin*halfSin;let dm=xi.x*dmMax;
 let z=1.0-dm;let r=sqrt(dm*(2.0-dm));let phi=6.283185307179586*xi.y;
 let direction=normalize(fgi_basis(normalize(center))*vec3f(r*cos(phi),r*sin(phi),z));
 return Incident(irr*(2.0/(2.0-dmMax)),direction,3.0e30,true);
}
`:""}
// Capture-only reason; normal rendering retains the existing pending
// payload and no additional storage. w stays unknown; never publish RGB.
fn sec_direct_pending(i:u32,why:u32){
 if (wave.w&0x80000000u)!=0u{localResults[i]=vec4f(f32(why),0.0,0.0,-1.0);}
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 ${typed?`let job=id.x;if job>=activeCount.w||job>=wave.y||wave.y>arrayLength(&eventLanes){return;}
 let entry=eventLanes[${ordinary?"job":"wave.y-1u-job"}];let i=entry.x;let index=entry.y;if i>=wave.y||i>=arrayLength(&localResults){return;}`:`let i=id.x;if i>=arrayLength(&localResults){return;}
 ${continuation?`if i>=activeCount.w||i>=arrayLength(&activeMap){return;}let index=activeMap[i];`:`${generic?"if i>=genericCount.w{return;}":""}let index=i;`}`}
 if index>=wave.y${generic?"":"||wave.x+index>=fgi_count()"}||index>=fgi_path_capacity(){return;}
 ${generic&&!medium?"if (wave.w&64u)!=0u{return;}":""}
 localResults[i]=vec4f(0.0,0.0,0.0,-1.0);
 if fgi_state(index).x==2u${continuation?"||fgi_state(index).x!=1u":""}{return;}
 let ray=primaryRays[i];let hit=${compactHits?"gi_compact_hit_load(i,gi_compact_hit_capacity(),ray)":"primaryHits[i]"};let volume=${volumePossible?"fgi_sky_source(index).z==3.0":"false"};
 var s:GiSecondaryMaterial;if !volume{s=${compactMaterials?"gi_compact_material_load(i)":"exactMaterials[i]"};}
 ${complexDielectric?`var sourceMedium=fgi_load_medium(index);if !gi_medium_valid(sourceMedium,wave.z){sec_direct_pending(i,3u);return;}`:""}
 ${medium?"if !volume&&((fgi_sky_source(index).z!=1.0&&fgi_sky_source(index).z!=2.0)){sec_direct_pending(i,1u);return;}":""}
 if !volume&&!sec_supported(hit,s,ray,${complexExtended?"true":"false"},${complexDielectric?"true":"false"}){sec_direct_pending(i,2u);return;}
 let kind=bitcast<u32>(s.glossy.w);
 let localCount=${medium?"select(grid.counts.x,0u,volume&&(nee_fog.control_and_counts.x&FOG_FLAG_LOCAL_LIGHTS_BIT)==0u)":"grid.counts.x"};if localCount>arrayLength(&lights){sec_direct_pending(i,4u);return;}
 let p=${volumePossible?"select(ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x,fgi_event_position(i).xyz,volume)":"ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x"};
 let g=SurfaceGeometry(s.normal.xyz,hit.attributes.geometric.xyz,p,-ray.directionFar.xyz);
 var total=localCount;
 ${physical?`
 let authoredSun=physicalSource.ground_sun_transmittance.w>0.5;
 var sunIrr=vec3f(0.0);var moonIrr=vec3f(0.0);
 if (wave.w&16u)!=0u{
   sunIrr=atmosphere_sun_direct_irradiance(p,physicalSource,airTransmittance,airSampler);
   if !authoredSun{
     ${clouds?"sunIrr*=cloud_solar_world(p);":""}
     moonIrr=atmosphere_moon_direct_irradiance(p,physicalSource,airTransmittance,airSampler);
   }
 }
 if !fgi_rgb_valid(sunIrr)||!fgi_rgb_valid(moonIrr){sec_direct_pending(i,5u);return;}
 // The current cloud BSM is authored for the Sun's direction. A genuinely
 // positive lunar source behind enabled clouds lacks that physical product;
 // no camera- or Sun-direction substitution is permitted.
 let celestialEnabled=${medium?"!volume||(nee_fog.control_and_counts.x&FOG_FLAG_SOLAR_BIT)!=0u":"true"};let sunActive=celestialEnabled&&any(sunIrr>vec3f(0.0));let moonActive=celestialEnabled&&any(moonIrr>vec3f(0.0));
 ${clouds?"if cloud_parameters.control.x>0.0&&moonActive{sec_direct_pending(i,6u);return;}":""}
 total+=u32(sunActive)+u32(moonActive);
 `:""}
 if total==0u{localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 let seed=mix32(hit.identity.y^mix32(hit.geometry.z)^fgi_hash(bitcast<u32>(p.x))^fgi_hash(bitcast<u32>(p.y))^fgi_hash(bitcast<u32>(p.z))^mix32(${generic?"wave.x":"fgi_word(6u)"})^0xa973cb63u${continuation?"^mix32(fgi_state(index).w+fgi_state(index).z*0x9e3779b9u)":""});
 let pick=pick_uniform(seed,total);if !pick.valid{sec_direct_pending(i,7u);return;}
 let xi=vec2f(random01(mix32(seed^0xdb7bf94au)),random01(mix32(seed^0x6721967du)));
 var q:Incident;var shadowed=true;var celestial=false;
 if pick.index<localCount{let src=lights[pick.index];q=sample_incident(src,p,s.normal.xyz,xi);shadowed=light_grid_casts_shadow(src.posOrDirType.w);
   // Typed directional lights have an infinite endpoint just as celestial
   // disks do. Their actual sampled direction is not a finite source leg.
   celestial=(light_grid_decode_tag(src.posOrDirType.w)&3u)==2u;
 }
 ${physical?`else{
   celestial=true;
   if sunActive&&pick.index==localCount{
     if authoredSun{q=Incident(sunIrr,normalize(physicalSource.sun_direction_world),3.0e30,true);}
     else{q=sec_celestial_sample(physicalSource.sun_direction_world,sunIrr,0.004675,xi);}
   }
   else{q=sec_celestial_sample(physicalSource.moon_direction_world,moonIrr,0.00455,xi);}
 }`:""}
 if !q.valid||!fgi_rgb_valid(q.rgb){sec_direct_pending(i,8u);return;}
 if !any(q.rgb>vec3f(0.0)){localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 if !fgi_finite_normal(q.direction){sec_direct_pending(i,9u);return;}
 var response=vec3f(0);
 if !volume&&kind<=2u{response=sec_weight(sec_mat(s),g,q.direction);}
 ${volumePossible?`if volume{
   let event=secondary_gas_event(fgi_load_path(index,i));let actualCos=dot(fgi_event_direction(i).xyz,q.direction);
   var phase=fog_sparse_phase_weight(event,actualCos,nee_fog,&nee_volumes,nee_wind,nee_gust,nee_gust_sampler);
   ${physical?`if sunActive&&pick.index==localCount{phase=fog_sparse_solar_weight(event,actualCos,nee_fog,&nee_volumes,nee_wind,nee_gust,nee_gust_sampler);}`:""}
   if phase.w!=1.0{sec_direct_pending(i,10u);return;}response=phase.rgb;
 }`:""}
 ${complexExtended?`if !volume&&kind==5u{
   if ${compactMaterials?"!gi_compact_material_extension_valid(i)":"wave.y+i>=arrayLength(&exactMaterials)"}{sec_direct_pending(i,23u);return;}
   var full=sec_mat(s);gi_secondary_apply_extended(&full,${compactMaterials?"gi_compact_material_extension_load(i)":"exactMaterials[wave.y+i]"});
   response=gi_secondary_extended_weight(full,g,q.direction);
 }`:""}
 ${complexDielectric?`if !volume&&(kind==6u||kind==7u){
   if ${compactMaterials?"!gi_compact_material_extension_valid(i)":"wave.y+i>=arrayLength(&exactMaterials)"}{sec_direct_pending(i,23u);return;}
   let tail=${compactMaterials?"gi_compact_material_extension_load(i)":"exactMaterials[wave.y+i]"};let thin=tail.normal.z==1.0;
   let volumeId=gi_medium_resolve_identity(hit,&medium_bounds,wave.z);
   let event=gi_medium_interface(sourceMedium,hit,tail,wave.z,thin,volumeId);if !event.valid{sec_direct_pending(i,11u);return;}
   let eval=dielectric_eval(s,tail,g,q.direction,event.etaI,event.etaT,event.entering,thin);if !eval.valid{sec_direct_pending(i,12u);return;}
   response=eval.value;
   if dot(g.geometric_normal,q.direction)<0.0&&!thin{if s.emission.w!=1.0||!gi_medium_transition(&sourceMedium,hit,tail,event,true,wave.z,volumeId){sec_direct_pending(i,13u);return;}}
 }`:""}
 var weighted=q.rgb*f32(total)*response;var mustBlock=false;
 ${complexDielectric?`if sourceMedium.header.x>0u{
   if celestial{mustBlock=true;}else{let beer=gi_medium_beer(sourceMedium,q.distance,wave.z);if beer.w!=1.0{sec_direct_pending(i,14u);return;}weighted*=beer.rgb;}
 }`:""}
 ${medium?`if ${complexDielectric?"sourceMedium.header.x==0u":"true"}{let gas=secondary_nee_transmittance(p,q.direction,q.distance,celestial,seed,fgi_sky_source(index).w);if gas.w!=1.0{sec_direct_pending(i,15u);return;}weighted*=gas.rgb;
   ${physical?`if physicalSource.aerial_disabled==0u&&pick.index<localCount{
     if celestial{sec_direct_pending(i,16u);return;} // typed infinite scene emitter has no actual Air endpoint
     var airSeed=seed^0x5f321a77u;let air=sparse_air_ratio(p,q.direction,q.distance,0.0,physicalSource,&airSeed);if !air.valid{sec_direct_pending(i,17u);return;}weighted*=air.total;
   }`:""}
 }`:""}
 if !fgi_rgb_valid(weighted){sec_direct_pending(i,18u);return;}
 if !any(weighted>vec3f(0.0)){localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 let aperture=select(native_micro_aperture(dot(s.normal.xyz,q.direction),s.emission.w),1.0,volume);
 if aperture==0.0{localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 let receives=${medium?"select((hit.identity.w&"+GPU_INSTANCE_FLAGS.ReceivesShadow+"u)!=0u, (nee_fog.control_and_counts.x&FOG_FLAG_SHADOWS_BIT)!=0u,volume)":"(hit.identity.w&"+GPU_INSTANCE_FLAGS.ReceivesShadow+"u)!=0u"}&&(wave.w&32u)!=0u;
 if !shadowed||!receives{
   if mustBlock{sec_direct_pending(i,19u);return;}localResults[i]=vec4f(weighted*aperture,1.0);return;
 }
 let signedG=select(-g.geometric_normal,g.geometric_normal,dot(g.geometric_normal,q.direction)>=0.0);let ro=select(p+signedG*0.0005,p,volume);
 var direction=q.direction;var far=3.0e30;
 if !celestial{
   if !(q.distance>0.0&&q.distance<1.0e20){sec_direct_pending(i,20u);return;}
   let delta=p+q.direction*q.distance-ro;let t=length(delta);
   if !(t>0.0005){
     if mustBlock{sec_direct_pending(i,21u);return;}
     localResults[i]=vec4f(weighted*aperture,1.0);return;
   }
   far=bitcast<f32>(bitcast<u32>(t)-1u);
   if !(far>0.0005){
     // q.distance > 0 is already proved; far <= 0.0005 means the normal-offset
     // ray interval [0.0005, far] to a flush emitter surface is empty.
     if mustBlock{sec_direct_pending(i,21u);return;}
     localResults[i]=vec4f(weighted*aperture,1.0);return;
   }
   direction=delta/t;
 }
 let slot=atomicAdd(&args[3],1u);
 if slot>=arrayLength(&requests){sec_direct_pending(i,22u);return;}
 localResults[i]=vec4f(0.0,0.0,0.0,select(-aperture,-2.0,mustBlock));
 requests[slot]=DynLocalRequest(vec4f(ro,0.0005),vec4f(direction,far),vec4u(bitcast<vec3u>(weighted),i),vec4f(0.0,0.0,0.0,-1.0));
 atomicMax(&args[0],(slot+64u)/64u);
}
`;}

/** Compact only actual supported first hits whose sampled outgoing direction
 * has physical support. A zero returned lobe is a true result, not a ray. */
export function giForwardSecondarySeedWgsl(continuation=false,generic=false,extended=false,dielectric=false,medium=false,connection=false,eventClass:SecondaryEventClass="all",compactHits=false,compactMaterials=false,activeCacheBank=true,residualPredictor=false,physicalChart=false,fieldDiffuseResidual=false):string{
 const ordinary=eventClass==="ordinary",typed=eventClass!=="all",complexDielectric=dielectric&&!ordinary,complexExtended=extended&&!ordinary,volumePossible=medium&&!ordinary;
 if(typed&&(!generic||connection))throw new Error("Typed secondary seed requires ordinary shared transport");
 if(residualPredictor&&(!continuation||!ordinary||!generic||activeCacheBank||physicalChart))throw new Error("Residual predictor is only an ordinary continuation guide");
 if(physicalChart&&(!ordinary||!generic||activeCacheBank||residualPredictor))throw new Error("Physical chart is the only ordinary reconstructed outgoing product");
 if(fieldDiffuseResidual&&(!generic||activeCacheBank||residualPredictor||physicalChart))throw new Error("Current independent diffuse owns the same private residual slot");
 const storePath=(state:string,local:string,throughput:string,position:string)=>`fgi_store_common(index,${state},${local},${throughput},${position});${complexDielectric?"fgi_store_medium(index,nextMedium);":""}${medium?"fgi_set_sky_source(index,skySource);":""}`;
 return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(dielectric,medium)}
${generic?`@group(0) @binding(0) var<uniform> genericCount:vec4u;`:`@group(0) @binding(0) var<storage,read> fgi_arena:array<u32>;
fn fgi_word(i:u32)->u32{return fgi_arena[i];}`}
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> primaryRays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> primaryHits:array<${compactHits?"u32":"GiSceneHit"}>;
${compactHits?giCompactFactArenaWgsl("primaryHits"):""}
@group(0) @binding(4) var<storage,read> exactMaterials:array<${compactMaterials?"u32":"GiSecondaryMaterial"}>;
${compactMaterials?giCompactMaterialArenaWgsl("exactMaterials",false):""}
@group(0) @binding(5) var<storage,read> localResults:array<vec4f>;
@group(0) @binding(6) var<storage,read_write> paths:array<vec4u>;
@group(0) @binding(7) var<storage,read_write> nextRays:array<GiSceneRay>;
@group(0) @binding(8) var<storage,read_write> pathMap:array<u32>;
@group(0) @binding(9) var<storage,read_write> nextArgs:array<atomic<u32>>;
${generic?`@group(0) @binding(10) var<storage,read_write> outgoing:array<vec4f>;`:`@group(0) @binding(10) var results:texture_storage_2d<rgba32float,write>;`}
${typed?`@group(0) @binding(11) var<storage,read> eventLanes:array<vec2u>;
@group(0) @binding(12) var<uniform> activeCount:vec4u;`:continuation?`@group(0) @binding(11) var<storage,read> activeMap:array<u32>;
@group(0) @binding(12) var<uniform> activeCount:vec4u;`:""}
${complexDielectric&&!continuation?`@group(0) @binding(13) var<storage,read> primaryOrigins:array<vec4f>;`:""}
${complexDielectric?`@group(0) @binding(14) var<storage,read> medium_bounds:array<vec4f>;`:""}
${generic&&activeCacheBank?"@group(0) @binding(15) var<storage,read> cacheContribution:array<vec4f>;":""}
${residualPredictor?"@group(0) @binding(15) var<storage,read> residualPrediction:array<vec4f>;":""}
${physicalChart?"@group(0) @binding(15) var<storage,read> chartContribution:array<vec4f>;":""}
${fieldDiffuseResidual?`@group(0) @binding(15) var<storage,read> fieldDiffuseResidualArena:array<u32>;
${giFieldDiffuseResidualWgsl("fieldDiffuseResidualArena",false)}`:""}
${generic?GI_SECONDARY_NUMERIC_WGSL+GI_OPTICAL_SAMPLE_WGSL:GI_FORWARD_ARENA_WGSL+FGI_SAMPLING_WGSL}
${GI_SECONDARY_BRDF_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${complexExtended?GI_SECONDARY_EXTENDED_BRDF_WGSL:""}
${complexDielectric?GI_DIELECTRIC_TRANSPORT_WGSL:""}
${generic?"":FGI_RECEIVER_RESPONSE_WGSL}
${volumePossible?secondaryMediumTransmittanceWgsl(1):""}
${ordinary?`struct FgiOrdinaryPath {state:vec4u,local:vec4f,throughput:vec4f,position:vec4f${medium?",skySource:vec4f":""}}`:""}
// Capture-only actual seed rejection. Real consumers accept status2
// exclusively; do not alter any physical output or ordinary pending RGB.
${generic?`fn sec_seed_pending(index:u32,why:u32){
 if (wave.w&0x80000000u)!=0u&&index<arrayLength(&outgoing)&&outgoing[index].w!=2.0&&outgoing[index].w!=3.0{
   outgoing[index]=vec4f(f32(why),0.0,0.0,0.0);
 }
}`:`fn sec_seed_pending(index:u32,why:u32){}`}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 ${typed?`let job=id.x;if job>=activeCount.w||job>=wave.y||wave.y>arrayLength(&eventLanes){return;}
 let entry=eventLanes[${ordinary?"job":"wave.y-1u-job"}];let i=entry.x;let index=entry.y;if i>=wave.y{return;}`:`let i=id.x;
 ${continuation?`if i>=activeCount.w||i>=arrayLength(&activeMap){return;}let index=activeMap[i];`:`${generic?"if i>=genericCount.w{return;}":""}let index=i;`}`}
 ${generic?"":"let recordIndex=wave.x+index;"}
 if index>=wave.y${generic?"":"||recordIndex>=fgi_count()"}||index>=fgi_path_capacity(){return;}
 ${generic&&!medium?"if (wave.w&64u)!=0u{sec_seed_pending(index,1u);return;}":""}
 ${ordinary?`let prior=FgiOrdinaryPath(fgi_state(index),fgi_local(index),fgi_throughput(index),fgi_position(index)${medium?",fgi_sky_source(index)":""});`:"let prior=fgi_load_path(index,i);"}
 if prior.state.x==2u{return;}
 ${continuation?"if prior.state.x!=1u{sec_seed_pending(index,3u);return;}":""}
 ${complexDielectric?`var nextMedium=prior.medium;if !gi_medium_valid(nextMedium,wave.z){sec_seed_pending(index,8u);return;}`:""}
 let volume=${volumePossible?"prior.skySource.z==3.0":"false"};
 ${medium?"if !volume&&((prior.skySource.z!=1.0&&prior.skySource.z!=2.0)){sec_seed_pending(index,2u);return;}":""}
 let ray=primaryRays[i];let hit=${compactHits?"gi_compact_hit_load(i,gi_compact_hit_capacity(),ray)":"primaryHits[i]"};var s:GiSecondaryMaterial;if !volume{s=${compactMaterials?"gi_compact_material_load(i)":"exactMaterials[i]"};}
 if !volume&&!sec_supported(hit,s,ray,${complexExtended?"true":"false"},${complexDielectric?"true":"false"}){sec_seed_pending(index,4u);return;}
 let kind=bitcast<u32>(s.glossy.w);
 // Actual delta branch follows its real sampled direction; analytic emitter overlap is separately qualified at the next segment.
 var direct=vec3f(0.0);
 if (wave.w&18u)!=0u{
   if (wave.w&4u)==0u||i>=arrayLength(&localResults){sec_seed_pending(index,6u);return;}
   let q=localResults[i];if q.w!=1.0||!fgi_rgb_valid(q.rgb){sec_seed_pending(index,7u);return;}direct=q.rgb;
 }
 let point=${volumePossible?"select(ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x,prior.eventPosition.xyz,volume)":"ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x"};
 let geom=SurfaceGeometry(s.normal.xyz,hit.attributes.geometric.xyz,point,-ray.directionFar.xyz);
 let seed=fgi_hash(hit.identity.y^fgi_hash(hit.geometry.z)^fgi_hash(bitcast<u32>(point.x))^fgi_hash(bitcast<u32>(point.y))^fgi_hash(bitcast<u32>(point.z))^fgi_hash(${generic?"wave.x":"fgi_word(6u)"})^0x8b37fb95u${continuation?"^fgi_hash(prior.state.w+prior.state.z*0x9e3779b9u)":""});
 var next=SecDirection(vec3f(0,0,1),vec3f(0),true,false,0.0);
 var estimated=${generic&&continuation?"prior.local.w==2.0":"false"};
 ${generic?`var knownIndirect=vec3f(0.0);var sampled=s;
 ${fieldDiffuseResidual?`if !volume&&kind<=2u{
   let residual=gi_diffuse_residual_read(i);
   if residual.w==3.0{sec_seed_pending(index,20u);return;}
   if (residual.w==1.0||residual.w==2.0)&&fgi_rgb_valid(residual.xyz){
     // Forward-only singular contribution is independent of backwards
     // support. Remove ordinary diffuse only when its real field was paid.
     knownIndirect=residual.xyz;estimated=true;
     if residual.w==1.0{sampled.diffuse=vec4f(0.0,0.0,0.0,s.diffuse.w);}
   }
 }`:""}
 ${physicalChart?`if !volume&&i<arrayLength(&chartContribution){
   let c=chartContribution[i];
   if (c.w==1.0||c.w==2.0)&&kind<=2u&&fgi_rgb_valid(c.rgb){
     // Current true incident chart evaluates the actual receiver's diffuse
     // (and only qualified broad glossy) integral. This typed reconstruction
     // replaces precisely those lobes, not direct light or missing physics.
     knownIndirect=c.rgb;estimated=true;
     sampled.diffuse=vec4f(0.0,0.0,0.0,s.diffuse.w);
     if c.w==2.0{sampled.specular=vec4f(0.0);}
   }
 }`:""}
 ${activeCacheBank?`if !volume&&i<arrayLength(&cacheContribution){
   let c=cacheContribution[i];
   if (c.w==1.0||c.w==2.0)&&kind<=2u&&(kind!=0u||(s.diffuse.w>=0.0&&s.diffuse.w<=1.0e-4))&&s.emission.w==1.0&&all(s.normal.xyz==hit.attributes.geometric.xyz)&&dot(s.normal.xyz,-ray.directionFar.xyz)>0.0&&fgi_rgb_valid(c.rgb){
     knownIndirect=c.rgb;estimated=estimated||c.w==2.0;
     // The paid current indirect Lambert integral replaces just that lobe.
     // The actual NEE response above remains all lobes; only independent
     // remaining glossy scattering is sampled with its own true PDF.
     sampled.diffuse=vec4f(0.0,0.0,0.0,s.diffuse.w);
   }
 }`:""}`:""}
 ${generic&&!continuation&&complexDielectric?"var guideType=0u;var guidePdf=0.0;var guideN=vec3f(0.0);var guidePlane=false;":""}
 if !volume&&kind<=2u{next=sec_direction(${generic?"sampled":"s"},geom,seed);}
 ${volumePossible?`if volume{var eventSeed=seed^0x71b53f2du;let phase=fog_sparse_phase(secondary_gas_event(prior),prior.eventDirection.xyz,nee_fog,&nee_volumes,nee_wind,nee_gust,nee_gust_sampler,&eventSeed);next=SecDirection(phase.direction,phase.weight,phase.valid,false,0.0);}`:""}
 var interval=vec3f(1.0);
 ${dielectric?`// Even the isolated ordinary event retains exact surface spawn when the
 // current scene contains solid boundaries. No bias or epsilon substitution.
 var exactSolidSpawn = !volume;`:""}
 ${complexDielectric?`if nextMedium.header.x>0u${continuation?"":"&&(wave.w&1024u)!=0u"}{
   let origin=${continuation?"prior.position.xyz":"primaryOrigins[i].xyz"};
   ${continuation?"":"if primaryOrigins[i].w!=1.0{sec_seed_pending(index,9u);return;}"}
   let beer=gi_medium_beer(nextMedium,length(point-origin),wave.z);if beer.w!=1.0{sec_seed_pending(index,10u);return;}interval=beer.rgb;
 }
 `:""}
 ${complexExtended?`if !volume&&kind==5u{
   if ${compactMaterials?"!gi_compact_material_extension_valid(i)":"wave.y+i>=arrayLength(&exactMaterials)"}{sec_seed_pending(index,11u);return;}
   var full=sec_mat(s);gi_secondary_apply_extended(&full,${compactMaterials?"gi_compact_material_extension_load(i)":"exactMaterials[wave.y+i]"});
   let q=gi_secondary_extended_sample(full,geom,fgi_rand(seed),fgi_rand(seed^0x91f63a17u),fgi_rand(seed^0xac759e83u));
   next=SecDirection(q.direction,q.weight,q.valid,false,0.0);
 }`:""}
 ${complexDielectric?`if !volume&&(kind==6u||kind==7u){
   if ${compactMaterials?"!gi_compact_material_extension_valid(i)":"wave.y+i>=arrayLength(&exactMaterials)"}{sec_seed_pending(index,11u);return;}let tail=${compactMaterials?"gi_compact_material_extension_load(i)":"exactMaterials[wave.y+i]"};
   let thin=tail.normal.z==1.0;if !thin&&s.emission.w!=1.0{sec_seed_pending(index,5u);return;}exactSolidSpawn=exactSolidSpawn||!thin;
   let volumeId=gi_medium_resolve_identity(hit,&medium_bounds,wave.z);
   let event=gi_medium_interface(nextMedium,hit,tail,wave.z,thin,volumeId);if !event.valid{sec_seed_pending(index,12u);return;}
   ${connection&&generic&&!continuation&&!medium?`if (wave.w&GI_OPTICAL_CONNECTION_WAVE_BIT)!=0u&&arrayLength(&outgoing)>=GI_OPTICAL_CONNECTION_BANKS*wave.y&&nextMedium.header.x==0u&&kind==6u&&s.normal.w>0.0&&s.emission.w==1.0{
     let packed=bitcast<u32>(hit.uvUnknown.w);let at=hit.work.z+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+(packed>>7u)*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
     if hit.identity.y<0x0fffffffu&&at<0x08000000u&&at>=hit.work.z{
       let flags=GI_CONNECTION_PRIMARY_VALID|select(0u,GI_CONNECTION_THIN,thin)|select(0u,GI_CONNECTION_ENTERING,event.entering);
       outgoing[gi_optical_sample_index(6u,wave.y,index)]=vec4f(geom.view_direction,event.etaI);
       outgoing[gi_optical_sample_index(7u,wave.y,index)]=vec4f(geom.geometric_normal,event.etaT);
       outgoing[gi_optical_sample_index(8u,wave.y,index)]=bitcast<vec4f>(vec4u(hit.identity.y,at,packed,flags));
       outgoing[gi_optical_sample_index(9u,wave.y,index)]=s.diffuse;
       outgoing[gi_optical_sample_index(10u,wave.y,index)]=s.specular;
       outgoing[gi_optical_sample_index(11u,wave.y,index)]=s.normal;
       outgoing[gi_optical_sample_index(12u,wave.y,index)]=s.glossy;
       outgoing[gi_optical_sample_index(13u,wave.y,index)]=s.emission;
       outgoing[gi_optical_sample_index(14u,wave.y,index)]=s.energy;
       outgoing[gi_optical_sample_index(15u,wave.y,index)]=tail.diffuse;
       outgoing[gi_optical_sample_index(16u,wave.y,index)]=tail.specular;
       outgoing[gi_optical_sample_index(17u,wave.y,index)]=tail.normal;
       outgoing[gi_optical_sample_index(18u,wave.y,index)]=tail.glossy;
       outgoing[gi_optical_sample_index(19u,wave.y,index)]=tail.emission;
       outgoing[gi_optical_sample_index(20u,wave.y,index)]=tail.energy;
       outgoing[gi_optical_sample_index(21u,wave.y,index)]=vec4f(point,bitcast<f32>(ray.rules.z));
     }
   }`:""}
   let q=dielectric_sample(s,tail,geom,event.etaI,event.etaT,seed,event.entering,thin);
   if !q.valid{sec_seed_pending(index,13u);return;}
   if q.changesMedium&&!gi_medium_transition(&nextMedium,hit,tail,event,true,wave.z,volumeId){sec_seed_pending(index,14u);return;}
   ${generic&&continuation?`if (wave.w&GI_OPTICAL_ADAPTIVE_WAVE_BIT)!=0u&&arrayLength(&outgoing)>=GI_OPTICAL_ADAPTIVE_BANKS*wave.y&&prior.state.z==1u&&q.transmitted&&!q.delta&&q.changesMedium&&prior.medium.header.x==1u&&nextMedium.header.x==0u&&outgoing[gi_optical_sample_index(1u,wave.y,index)].w==f32(GI_OPTICAL_TRANSMIT_CONTINUOUS){
     // One actual closed solid crossing, no intervening surface or gas event.
     // A later genuine finite exterior surface converts this private marker.
     outgoing[gi_optical_sample_index(8u,wave.y,index)]=vec4f(0.0,0.0,0.0,-1.0);
   }`:""}
   next=SecDirection(q.direction,q.weight,q.valid,q.delta,select(0.5*s.normal.w*s.normal.w,0.0,q.delta));
   ${generic&&!continuation?`guideType=select(select(GI_OPTICAL_REFLECT_CONTINUOUS,GI_OPTICAL_TRANSMIT_CONTINUOUS,q.transmitted),select(GI_OPTICAL_REFLECT_DELTA,GI_OPTICAL_TRANSMIT_DELTA,q.transmitted),q.delta);
   guidePdf=q.pdf;guideN=dielectric_align_normal(geom.shading_normal,geom.geometric_normal,geom.view_direction);
   guidePlane=all(guideN==geom.geometric_normal);`:""}
 }`:""}
 // The actual authored material micro-aperture is a directional source
 // response, not a missing path. Ordinary and thin closures apply the
 // same law as NEE once. Solid medium AO remains explicitly unsupported.
 ${complexDielectric?"if !fgi_medium_representable(nextMedium){sec_seed_pending(index,22u);return;}":""}
 if !volume&&s.emission.w!=1.0&&next.valid{
   next.weight*=native_micro_aperture(dot(s.normal.xyz,next.direction),s.emission.w);
 }
 var local=interval*(s.emission.rgb+direct${generic?"+knownIndirect":""});var throughput=interval*next.weight;var survival=1.0;var rouletteTerminated=false;
 ${medium?`var skySource=prior.skySource;skySource.z=0.0;`:""}
 ${volumePossible?`if volume{
   let event=secondary_gas_event(prior);if !(event.sigmaT>0.0){sec_seed_pending(index,15u);return;}
   local=(fog_emissive_color(nee_fog)*fog_sparse_event_emissive_scale(event,nee_fog)+nee_fog.lightning_flash_and_sky.rgb*FOG_INV_4PI*event.scattering/event.sigmaT+direct);
   throughput=next.weight;skySource.x=nee_fog.lightning_flash_and_sky.w;skySource.y=1.0;skySource.z=0.0;
 }`:""}
 if !next.valid{sec_seed_pending(index,16u);return;}if !fgi_rgb_valid(local){sec_seed_pending(index,21u);return;}
 ${generic&&continuation?`if (wave.w&GI_OPTICAL_ADAPTIVE_WAVE_BIT)!=0u&&arrayLength(&outgoing)>=GI_OPTICAL_ADAPTIVE_BANKS*wave.y&&prior.state.z==2u&&!volume&&kind<=2u&&outgoing[gi_optical_sample_index(8u,wave.y,index)].w== -1.0{
   // Genuine current diffuse/ordinary exterior surface, even if its later
   // indirect estimator uses roulette. This is not a fabricated terminal.
   outgoing[gi_optical_sample_index(6u,wave.y,index)]=vec4f(point,1.0);
   outgoing[gi_optical_sample_index(7u,wave.y,index)]=bitcast<vec4f>(vec4u(hit.identity.y,hit.geometry.xyz));
   outgoing[gi_optical_sample_index(8u,wave.y,index)]=vec4f(hit.attributes.geometric.xyz,1.0);
 }`:""}
 ${medium&&!continuation?"local=prior.local.rgb+prior.throughput.rgb*local;throughput=prior.throughput.rgb*throughput;if !fgi_rgb_valid(local)||!fgi_rgb_valid(throughput){sec_seed_pending(index,17u);return;}":""}
 ${generic&&!continuation&&complexDielectric?`if (wave.w&GI_OPTICAL_SAMPLE_WAVE_BIT)!=0u&&guideType!=0u&&guidePdf>0.0&&arrayLength(&outgoing)>=GI_OPTICAL_SAMPLE_BANKS*wave.y{
   outgoing[gi_optical_sample_index(1u,wave.y,index)]=vec4f(point,f32(guideType));
   outgoing[gi_optical_sample_index(2u,wave.y,index)]=vec4f(guideN,guidePdf);
   outgoing[gi_optical_sample_index(3u,wave.y,index)]=vec4f(local,f32(guidePlane));
 }`:""}
 ${continuation?`
 // True Russian roulette operates only after the current hit's actual
 // emission and direct source terms have completed. The conditional path
 // estimator is unchanged: terminated samples legitimately keep accumulated
 // radiance, surviving samples carry the inverse real survival probability.
 local=prior.local.rgb+prior.throughput.rgb*local;
 throughput=prior.throughput.rgb*throughput;
 if !fgi_rgb_valid(local)||!fgi_rgb_valid(throughput){sec_seed_pending(index,17u);return;}
 if any(throughput>vec3f(0.0)){
   let etaImportance=${complexDielectric?"bitcast<f32>(nextMedium.header.w)/bitcast<f32>(prior.medium.header.w)":"1.0"};
   let rrCap=${complexDielectric?"select(0.85,select(0.35,0.10,prior.state.z>=11u||(nextMedium.header.x==0u&&prior.state.z>=12u)),(nextMedium.header.x>0u&&prior.state.z>=7u)||prior.state.z>=10u)":dielectric?"select(0.85,select(0.35,0.10,prior.state.z>=11u),prior.state.z>=10u)":"0.85"};
   let localWeight=max(next.weight.r,max(next.weight.g,next.weight.b));
   ${
     generic
       ? `let pathThroughputMax=max(throughput.r,max(throughput.g,throughput.b));
   let useCumulativeWeight=(estimated||prior.state.z>=1u)&&(!next.delta||prior.state.z>=3u)&&!any(s.emission.rgb>vec3f(0.0))${complexDielectric ? "&&(prior.state.z>=3u||(nextMedium.header.x==0u&&kind!=6u&&kind!=7u))" : ""};
   let rrFloor=select(0.1,0.05,useCumulativeWeight);
   let rrMetric=select(localWeight,min(localWeight,pathThroughputMax),useCumulativeWeight);
   survival=clamp(rrMetric*etaImportance,rrFloor,rrCap);`
       : `survival=clamp(localWeight*etaImportance,0.1,rrCap);`
   }
   let roulette=fgi_rand(seed^0xf34789bdu);
   ${residualPredictor?`
   // Independent source-chart guide C estimates the complete remaining
   // indirect mean, never replaces a real source or physical continuation.
   // E[C+B(Y-C)/q]=E[Y] for any C independent of the roulette coin.
   // The published residual ratio is empirical, not a physical bound.
   // Keep the signed survivor correction inside actual accrued RGB (no
   // energy clipping), and keep original probabilities on invalid guides.
   if !next.delta&&i<arrayLength(&residualPrediction){
     let guide=residualPrediction[i];let c=prior.throughput.rgb*interval*guide.rgb;
     if guide.w>0.0&&guide.w<1.0&&fgi_rgb_valid(c)&&any(c>vec3f(0.0)){
       let r=guide.w*guide.w;
       let qTarget=survival*r/(1.0-survival+survival*r);
       let positiveMin=c/max(c+local,vec3f(1.0e-20));
       let q=max(qTarget,max(positiveMin.r,max(positiveMin.g,positiveMin.b)));
       if q>0.0&&q<survival{
         let correction=c*((1.0-q)/q);
         if all(correction<=local)&&fgi_rgb_valid(local-correction)&&fgi_rgb_valid(local+c)&&fgi_rgb_valid(throughput/q){
           local=select(local-correction,local+c,roulette>=q);survival=q;
         }
       }
     }
   }
   `:""}
   // Actual emitting diffuse source provides only a control variate for the
   // independent RR coin, not a substituted incoming radiance/cache.
   // E[(1-B)A - B*(1-q)/q*A] = 0 for B~q. Therefore heterogeneous
   // future light remains sampled with its complete physical T/q weight.
   // Bound the signed survivor correction by actual accumulated known RGB;
   // this preserves nonnegative final radiance without clipping an estimator.
   ${generic?`if !volume&&kind<=2u&&s.diffuse.w<=1.0e-4&&all(s.specular==vec4f(0.0))&&any(s.emission.rgb>vec3f(0.0)){
     let denominator=vec3f(1.0)-s.diffuse.rgb;
     let predictor=select(vec3f(0.0),s.emission.rgb/max(denominator,vec3f(1.0e-20)),denominator>vec3f(0.0));
     let weighted=throughput*predictor;
     if fgi_rgb_valid(weighted){
       let scale=(1.0-survival)/survival;
       let candidate=min(weighted,vec3f(3.402823466e38)-local);
       let correction=min(local,candidate*scale);
       let control=correction/scale;
       if fgi_rgb_valid(local+control)&&fgi_rgb_valid(local-correction){
         local=select(local-correction,local+control,roulette>=survival);
       }
     }
   }`:""}
   if roulette>=survival{throughput=vec3f(0.0);rouletteTerminated=true;}else{throughput/=survival;}
 }
 if !fgi_rgb_valid(throughput){sec_seed_pending(index,18u);return;}
 `:`${generic?`
 // Unbiased Russian roulette on the residual indirect sheen when the current
 // lighting field already paid the diffuse indirect lobe and exact NEE paid
 // all direct lobes. Mirrors, metals and unestimated reference paths keep full survival.
 if estimated&&!next.delta&&any(throughput>vec3f(0.0)){
   let q0=clamp(max(throughput.r,max(throughput.g,throughput.b)),0.05,0.85);
   survival=q0;
   if fgi_rand(seed^0xf34789bdu)>=q0{throughput=vec3f(0.0);rouletteTerminated=true;}
   else{throughput/=q0;}
   if !fgi_rgb_valid(throughput){sec_seed_pending(index,18u);return;}
 }
 `:""}`}
 if !any(throughput>vec3f(0.0)){
   ${generic?`if index<arrayLength(&outgoing){outgoing[index]=vec4f(local,select(2.0,3.0,estimated));
     ${storePath(`vec4u(2u,select(0xffffffffu,0xfffffffeu,rouletteTerminated),${continuation?"prior.state.z+1u":"1u"},seed)`,"vec4f(local,select(1.0,2.0,estimated))","vec4f(0.0,0.0,0.0,1.0)","vec4f(point,survival)")}
   }`:`
   let p=fgi_record_word(recordIndex);let q=fgi_receiver_response(p,fgi_sample(p),local);
   if q.valid{
     let b=recordIndex*6u;let size=textureDimensions(results);
     textureStore(results,fgi_coord(b+1u,size),vec4f(q.d,0.0));
     textureStore(results,fgi_coord(b+2u,size),vec4f(q.s,0.0));
     textureStore(results,fgi_coord(b,size),vec4f(q.d+q.s,2.0));
     ${storePath(`vec4u(2u,select(0xffffffffu,0xfffffffeu,rouletteTerminated),${continuation?"prior.state.z+1u":"1u"},seed)`,"vec4f(local,select(1.0,2.0,estimated))","vec4f(0.0,0.0,0.0,1.0)","vec4f(point,survival)")}
   }
   `}return;
 }
 let signedG=select(-geom.geometric_normal,geom.geometric_normal,dot(next.direction,geom.geometric_normal)>=0.0);let ro=select(point+signedG*0.0005,point,volume);
 var spawn=GiSceneRay(vec4f(ro,select(0.0005,0.0,volume)),vec4f(next.direction,512.0),vec4u(4u,11u,ray.rules.z,0u));
 ${dielectric?`if exactSolidSpawn&&!volume{
   let packed=bitcast<u32>(hit.uvUnknown.w);let row=packed>>7u;
   let at=hit.work.z+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
   if hit.identity.y>=0x0fffffffu||at>=0x08000000u||at<hit.work.z{sec_seed_pending(index,19u);return;}
   // New physical direction starts at its actual boundary, excludes only
   // that source primitive and proven coplanar adjacent interface. A real
   // different adjacent exit may occur at t=0 and must still be consumed.
   // True interior continuation can enter its current source leaf first.
   // This changes traversal order, not the domain or the physical estimator.
   var ownedInterior=false;
   ${complexDielectric?`if (wave.w&4096u)!=0u&&nextMedium.header.x>0u&&nextMedium.header.x<=GI_MEDIUM_MAX_DEPTH{
     let owner=nextMedium.boundaries[nextMedium.header.x-1u].identity;
     ownedInterior=owner.x==hit.identity.y&&owner.z==hit.geometry.x&&owner.w==hit.geometry.y;
   }`:""}
   let hint=select(0u,GI_RAY_OWNED_INTERIOR_BIT,ownedInterior);
   spawn=GiSceneRay(vec4f(point,0.0),vec4f(next.direction,512.0),vec4u(4u|hint|((hit.identity.y+1u)<<4u),11u|GI_RAY_SURFACE_SPAWN_BIT|(at<<5u),ray.rules.z,packed));
 }`:""}
 let slot=atomicAdd(&nextArgs[3],1u);if slot>=arrayLength(&nextRays)||slot>=arrayLength(&pathMap){sec_seed_pending(index,20u);return;}
 nextRays[slot]=spawn;
 pathMap[slot]=index;
 ${storePath(`vec4u(1u,slot,${continuation?"prior.state.z+1u":"1u"},seed)`,"vec4f(local,select(1.0,2.0,estimated))","vec4f(throughput,select(1.0,2.0,next.delta))","vec4f(point,next.cone)")}
 atomicMax(&nextArgs[0],(slot+32u)/32u);atomicMax(&nextArgs[4],(slot+64u)/64u);atomicMax(&nextArgs[7],slot+1u);if arrayLength(&nextArgs)>8u{atomicMax(&nextArgs[8],1u);}
}
`;}
export const GI_FORWARD_SECONDARY_SEED_WGSL=giForwardSecondarySeedWgsl(false);

/** Existing shared query dispatch rounds to WG64. Clear only the actual compact
 * stream padding (at most 63 lanes) so old wave rays cannot issue VT/query work. */
export const GI_FORWARD_SECONDARY_TAIL_WGSL=/* wgsl */ `
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(1) var<uniform> actual:vec4u;
@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane:u32){
 let i=actual.w+lane;let end=((actual.w+63u)/64u)*64u;
 if i>=end||i>=arrayLength(&rays){return;}
 var empty:GiSceneRay;rays[i]=empty;
}
`;

/** Actual per-lane initial medium proof. A conservative AABB outside every
 * current source proves vacuum; inside any box does not prove containment. */
export function giSecondaryMediumInitWgsl(medium=false):string{return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(true,medium)}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
@group(0) @binding(0) var<storage,read_write> paths:array<vec4u>;
@group(0) @binding(1) var<storage,read> initialMedium:array<GiPathMedium>;
@group(0) @binding(2) var<storage,read> origins:array<vec4f>;
@group(0) @binding(3) var<storage,read> bounds:array<vec4f>;
@group(0) @binding(4) var<uniform> actual:vec4u;
@group(0) @binding(5) var<uniform> wave:vec4u;
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=actual.w||i>=wave.y||i>=fgi_path_capacity(){return;}
 var state:GiPathMedium;
 if (wave.w&512u)!=0u&&i<arrayLength(&initialMedium){
   let supplied=initialMedium[i];if gi_medium_valid(supplied,wave.z){state=supplied;}
 }else if (wave.w&256u)!=0u{state=gi_medium_vacuum(wave.z);}
 else if i<arrayLength(&origins)&&origins[i].w==1.0&&arrayLength(&bounds)>0u{
   let h=bitcast<vec4u>(bounds[0]);
   if h.y==1u&&h.z==wave.z&&h.x<=(arrayLength(&bounds)-1u)/2u{
     let p=origins[i].xyz;var outside=all(abs(p)<=vec3f(3.402823466e38));
     for(var j=0u;j<h.x;j++){let lo=bounds[1u+2u*j].xyz;let hi=bounds[2u+2u*j].xyz;
       if all(p>=lo)&&all(p<=hi){outside=false;break;}
     }
     if outside{state=gi_medium_vacuum(wave.z);}
   }
 }
 fgi_store_medium(i,state);
}
`;}
