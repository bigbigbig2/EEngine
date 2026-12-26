import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import { FOG_TYPES_AND_SAMPLING_WGSL,FOG_RGB_CAMERA_WGSL,fogOffAxisQualifiedWgsl } from "../atmosphere/height_fog.js";
import {FOG_LOCAL_VOLUME_WGSL} from "../atmosphere/volumetric_fog.js";
import {GLOBAL_WIND_TYPES_WGSL} from "../atmosphere/wind.js";
import {FOG_WORLD_DENSITY_WGSL} from "../atmosphere/fog_world_density.js";
import {FOG_SPARSE_AIR_TRACKING_WGSL} from "../atmosphere/fog_sparse_air_tracking.js";
import {FOG_SPARSE_WORLD_EVENT_WGSL} from "../atmosphere/fog_sparse_world_event.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "./gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { giForwardPathWgsl } from "./gi_forward_incident.js";

/** Shared world-ray optical interval. It publishes source-independent
 * radiance S and RGB transmittance T for the actual ordered segment. The
 * path consumer applies its own throughput once. No camera proxy for
 * arbitrary directions; missing directional field/escape stays unresolved. */
export function secondaryMediumSegmentWgsl(rgb:boolean,directional:boolean,dielectric:boolean,primary:boolean,cameraPresentation=false):string{return /* wgsl */`
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${fogOffAxisQualifiedWgsl(rgb,directional)}
${cameraPresentation&&rgb?FOG_RGB_CAMERA_WGSL:""}
${FOG_LOCAL_VOLUME_WGSL}
${GLOBAL_WIND_TYPES_WGSL}
${FOG_WORLD_DENSITY_WGSL}
${FOG_SPARSE_WORLD_EVENT_WGSL}
${FOG_SPARSE_AIR_TRACKING_WGSL}
${GI_SCENE_RAY_WGSL}
${dielectric?GI_SECONDARY_MATERIAL_WGSL:""}
${giForwardPathWgsl(dielectric,true)}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
struct SecondaryFogFrame{vp:mat4x4f,flags:vec4u}
@group(0) @binding(0) var<uniform> args:vec4u;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read_write> paths:array<FgiPath>;
${primary?"@group(0) @binding(4) var<storage,read> origins:array<vec4f>;":"@group(0) @binding(4) var<storage,read> path_map:array<u32>;"}
@group(0) @binding(5) var<uniform> cfg:SecondaryFogFrame;
@group(1) @binding(0) var<uniform> fog:FogParameters;
@group(1) @binding(1) var<uniform> env:PhysicalEnvironmentParameters;
@group(1) @binding(2) var scatter:texture_3d<f32>;
@group(1) @binding(3) var trans:texture_2d<f32>;
@group(1) @binding(4) var irradiance:texture_2d<f32>;
@group(1) @binding(5) var lut_sampler:sampler;
${rgb?"@group(1) @binding(6) var extinction:texture_3d<f32>;":""}
${directional?"@group(1) @binding(7) var<storage,read> fog_incident:array<u32>; @group(1) @binding(8) var sky_view:texture_2d<f32>;":""}
@group(1) @binding(9) var<storage,read> sparse_volumes:array<FogLocalVolume>;
@group(1) @binding(10) var<uniform> sparse_wind:GlobalWindParameters;
@group(1) @binding(11) var sparse_gust:texture_2d<f32>;
@group(1) @binding(12) var sparse_sampler:sampler;
@group(1) @binding(13) var air_multi:texture_2d<f32>;
${cameraPresentation?`@group(1) @binding(14) var camera_fog_integrated:texture_3d<f32>;
${rgb?"@group(1) @binding(15) var camera_fog_trans:texture_3d<f32>;":""}
@group(1) @binding(16) var camera_sky:texture_2d<f32>;
@group(1) @binding(17) var camera_aerial:texture_3d<f32>;`:""}
fn secondary_clear()->FogQualifiedSegment{return FogQualifiedSegment(FogOpticalResult(vec3f(0.0),vec3f(1.0)),true);}
fn secondary_unknown()->FogQualifiedSegment{return FogQualifiedSegment(FogOpticalResult(vec3f(0.0),vec3f(1.0)),false);}
// Explicit authored camera segment only (Glass primary ray). World receivers
// at the same coordinate never select this presentation branch.
${cameraPresentation?/* wgsl */`
fn secondary_camera_presentation(origin:vec3f,point:vec3f)->FogQualifiedSegment{
 let delta=point-origin;let dist=length(delta);if !(dist>1e-5){return secondary_clear();}
 let dir=delta/dist;let clip=cfg.vp*vec4f(point,1);
 let depth=dot(point-fog.camera_world_and_near.xyz,fog.camera_forward_and_start.xyz);
 if !(clip.w>0.0&&depth>=0.0){return secondary_unknown();}
 let uv=clip.xy/clip.w*vec2f(0.5,-0.5)+0.5;
 if any(uv<vec2f(0))||any(uv>vec2f(1)){return secondary_unknown();}
 ${rgb?`if fog_is_froxel_enabled(fog)&&depth>fog.camera_world_and_near.w*0.5{
   let uvw=fog_rgb_froxel_uvw(uv,min(depth,fog.grid_dims_and_far.w),fog);
   if textureSampleLevel(camera_fog_trans,lut_sampler,uvw,0).a<0.999999{return secondary_unknown();}
 }`:""}
 let rawMax=fog.height_range_and_flags.y;
 let farStart=select(0.0,fog_froxel_far_ray_distance(dir,fog),fog_is_froxel_enabled(fog));
 let farEnd=select(min(dist,rawMax),dist,rawMax<=0.0);
 var horizon=vec3f(-1.0);
 if farEnd>farStart+1e-3{
   // A cloud-shadowed far camera source requires the real cloud BSM;
   // this private profile does not fabricate its visibility.
   if (fog.control_and_counts.x&FOG_FLAG_CLOUDS_BSM_BIT)!=0u{return secondary_unknown();}
   let cameraPos=atmosphere_world_to_planet_radius(origin,env.world_to_unit,env.bottom_radius);
   let horizonDir=normalize(vec3f(dir.x,max(dir.y,0.004),dir.z));
   horizon=atmosphere_sky_radiance_lut(cameraPos,horizonDir,env,trans,camera_sky,lut_sampler)*env.sky_luminance_scale;
 }
 // The existing compositor owns startDistance/maxDistance/maxOpacity once.
 let gas=${rgb?"fog_evaluate_unified_horizon_lit_rgb":"fog_evaluate_unified_horizon_lit"}(uv,origin,dir,depth,dist,false,1.0,horizon,fog,env,
    camera_fog_integrated,${rgb?"camera_fog_trans,":""}trans,irradiance,lut_sampler);
 var l=gas.inscattering;var t=gas.transmittance;
 // As in EnvironmentResolve, the camera aerial prefix has independent
 // physical transport. Do not cap its transmittance/source with maxOpacity.
 if env.aerial_disabled==0u{
   let cosView=max(depth/max(dist,1e-4),0.1);
   let air=atmosphere_aerial_lookup_offset(uv,
     atmosphere_world_to_planet_radius(origin,env.world_to_unit,env.bottom_radius),
     atmosphere_world_to_planet_radius(point,env.world_to_unit,env.bottom_radius),
     env.aerial_start_distance_km/cosView,env,trans,camera_aerial,lut_sampler);
   l+=t*air.inscattering*env.sky_luminance_scale;t*=air.transmittance;
 }
 return FogQualifiedSegment(FogOpticalResult(l,t),true);
}`:""}
fn secondary_joint_interval(origin:vec3f,point:vec3f)->FogQualifiedSegment{
 let delta=point-origin;let dist=length(delta);if !(dist>1e-5){return secondary_clear();}
 let dir=delta/dist;
 if !fog_is_froxel_enabled(fog)||(!${directional}&&(fog.control_and_counts.x&FOG_FLAG_OFFAXIS_ISOTROPIC_BIT)==0u){return secondary_unknown();}
 let a=fog_offaxis_grid_point(origin,cfg.vp,fog);let b=fog_offaxis_grid_point(point,cfg.vp,fog);
 if !a.valid||!b.valid{return secondary_unknown();}
 let span=abs(b.grid-a.grid);let maxSpan=max(max(span.x,span.y),span.z);
 // Actual gas field sample support and existing finite Air quadrature
 // both set the step count. No arbitrary truncation of either field.
 let req=ceil(max(max(4.0,2.0*maxSpan*max(a.w,b.w)/min(a.w,b.w)),2.0*dist*env.world_to_unit));
 if !(req<=64.0){return secondary_unknown();}
 let steps=u32(req);let ds=dist/f32(steps);var s=vec3f(0.0);var t=vec3f(1.0);
 for(var i=0u;i<steps;i++){
  let p=origin+dir*((f32(i)+0.5)*ds);let q=fog_offaxis_grid_point(p,cfg.vp,fog);if !q.valid{return secondary_unknown();}
  let gas=fog_offaxis_field(q.grid,dir,${directional?"fog,env,trans,sky_view,lut_sampler,":""}scatter${rgb?",extinction":""});
  let air=atmosphere_world_segment_field(p,dir,env,trans,air_multi,lut_sampler);
  if !gas.valid||!air.valid{return secondary_unknown();}
  let sigma=gas.sigma+air.extinction;let j=gas.j+air.source;
  if !fgi_rgb_valid(sigma)||!fgi_rgb_valid(j){return secondary_unknown();}
  let tr=exp(-min(sigma*ds,vec3f(60.0)));
  let integ=select(vec3f(ds),(vec3f(1.0)-tr)/max(sigma,vec3f(1e-20)),sigma>vec3f(1e-5));
  s+=t*j*integ;t*=tr;
 }
 return FogQualifiedSegment(FogOpticalResult(s,t),true);
}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=args.w||lane>=arrayLength(&rays)||lane>=arrayLength(&hits){return;}
 let index=${primary?"lane":"path_map[lane]"};if index>=arrayLength(&paths){return;}
 ${primary?"":"if paths[index].state.x!=1u{return;}"}
 paths[index].segmentS=vec4f(0.0);paths[index].segmentT=vec4f(0.0);paths[index].eventPosition=vec4f(0.0);paths[index].eventCoeff=vec4f(0.0);paths[index].eventDirection=vec4f(0.0);
 ${primary?"paths[index].skySource.w=0.0;":""}
 ${primary?"if cfg.flags.x==0u{paths[index].segmentS=vec4f(0,0,0,1);paths[index].segmentT=vec4f(1);return;}":""}
 let ray=rays[lane];let hit=hits[lane];
 if !all(abs(ray.directionFar.xyz)<=vec3f(1.0001))||dot(ray.directionFar.xyz,ray.directionFar.xyz)<0.99{return;}
 ${primary?"if origins[lane].w!=1.0{return;}let origin=origins[lane].xyz;":"let origin=paths[index].position.xyz;"}
 ${dielectric?`let m=paths[index].medium;if !gi_medium_valid(m,cfg.flags.z){return;}
 if m.header.x>0u{
   if hit.identity.x!=1u{return;} // solid escape needs a real exit
   paths[index].segmentS=vec4f(0,0,0,1);paths[index].segmentT=vec4f(1);return;
 }`:""}
 ${cameraPresentation?`if hit.identity.x!=1u{return;}
 let presented=secondary_camera_presentation(origin,ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x);
 if !presented.valid||!fgi_rgb_valid(presented.optical.inscattering)||!fgi_rgb_valid(presented.optical.transmittance)||any(presented.optical.transmittance>vec3f(1)){return;}
 paths[index].segmentS=vec4f(presented.optical.inscattering,1);paths[index].segmentT=vec4f(presented.optical.transmittance,1);return;`:""}
 // Mixed constituent source skips the old averaged-g field and uses the exact world event measure.
 var result=secondary_unknown();
 if cfg.flags.y!=0u{
 if hit.identity.x==0u{
   if env.aerial_disabled!=0u{result=fog_evaluate_escape_qualified(origin,normalize(ray.directionFar.xyz),fog,env,trans,irradiance,lut_sampler);}
 }else if hit.identity.x==1u{
   let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let d=point-origin;if length(d)<=1e-5{result=secondary_clear();}
   else{
     if env.aerial_disabled==0u{result=secondary_joint_interval(origin,point);}else{result=fog_evaluate_off_axis_qualified(origin,point,cfg.vp,fog,env,scatter,${rgb?"extinction,":""}trans,irradiance,${directional?"sky_view,":""}lut_sampler);}
   }
 }
  }
 if !result.valid||!fgi_rgb_valid(result.optical.inscattering)||!fgi_rgb_valid(result.optical.transmittance)||any(result.optical.transmittance>vec3f(1.0)){
   // World-ray density is physical and uncapped. maxOpacity is a camera
   // presentation parameter, not a restriction on analog world flights.
   if hit.identity.x!=0u&&hit.identity.x!=1u{return;}
   if hit.identity.x==0u&&(ray.rules.y&2u)==0u{return;}
   let endpoint=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let d=endpoint-origin;let distance=select(length(d),FOG_EVENT_INFINITY,hit.identity.x==0u);
   let dir=select(normalize(d),normalize(ray.directionFar.xyz),hit.identity.x==0u);
   var seed=fog_sparse_hash(index^fog_sparse_hash(cfg.flags.w)^fog_sparse_hash(bitcast<u32>(origin.x))^fog_sparse_hash(bitcast<u32>(origin.y))^fog_sparse_hash(bitcast<u32>(origin.z))${primary?"":"^fog_sparse_hash(paths[index].state.w+paths[index].state.z*0x9e3779b9u)"});
   // Select once at the first actual unsupported chromatic world segment.
   // The existing path key persists through later surfaces/segments. Prior
   // accumulated RGB never receives this new inverse-probability factor.
   let selection=fog_sparse_hero_step(paths[index].skySource.w,paths[index].skySource.w==0.0&&!fog_sparse_profile_gray(fog,&sparse_volumes),&seed);
   if !selection.valid{return;}paths[index].skySource.w=selection.key;let channelScale=selection.scale;
   let event=fog_sparse_world_event_channel(origin,dir,distance,hit.identity.x==0u,fog,&sparse_volumes,sparse_wind,sparse_gust,sparse_sampler,&seed,selection.channel);
   if event.kind==2u{return;}
   // The analog gas first-event probability already supplies gas T along
   // this conditional flight. Only integrate actual Air over the sampled
   // finite flight. True no-event escape's actual sky lookup owns Air.
   if event.kind==0u&&hit.identity.x==0u{paths[index].segmentS=vec4f(0,0,0,2);paths[index].segmentT=vec4f(channelScale,2);return;}
   let flightDistance=select(distance,event.t,event.kind==1u);
   var airSeed=seed^0x7a29d153u;let air=sparse_air_flight(origin,dir,flightDistance,env,trans,air_multi,lut_sampler,&airSeed);
   if !air.valid{return;}
   let tag=select(2.0,3.0,event.kind==1u);
   paths[index].segmentS=vec4f(air.source*channelScale,tag);paths[index].segmentT=vec4f(air.transmittance*channelScale,tag);
   if event.kind==1u{paths[index].eventPosition=vec4f(event.position,1.0);paths[index].eventCoeff=vec4f(event.scattering,event.sigmaT);paths[index].eventDirection=vec4f(dir,1.0);}
   return;
 }
 paths[index].segmentS=vec4f(result.optical.inscattering,1);
 paths[index].segmentT=vec4f(result.optical.transmittance,1);
}
`;}
