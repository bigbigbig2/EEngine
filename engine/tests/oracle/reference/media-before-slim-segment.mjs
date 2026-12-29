// Frozen independent pre-specialization reference; test-only, no runtime import.
import { ATMOSPHERE_RUNTIME_WGSL } from "../../../.test-dist/shaders/atmosphere/runtime.js";
import { FOG_TYPES_AND_SAMPLING_WGSL, FOG_RGB_CAMERA_WGSL, fogOffAxisQualifiedWgsl } from "./media-before-slim-height-fog.mjs";
import { FOG_LOCAL_VOLUME_WGSL } from "../../../.test-dist/shaders/atmosphere/volumetric_fog.js";
import { GLOBAL_WIND_TYPES_WGSL } from "../../../.test-dist/shaders/atmosphere/wind.js";
import { FOG_WORLD_DENSITY_WGSL } from "../../../.test-dist/shaders/atmosphere/fog_world_density.js";
import { FOG_SPARSE_AIR_TRACKING_WGSL } from "../../../.test-dist/shaders/atmosphere/fog_sparse_air_tracking.js";
import { FOG_SPARSE_WORLD_EVENT_WGSL } from "../../../.test-dist/shaders/atmosphere/fog_sparse_world_event.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../../../.test-dist/shaders/gi/gi_scene_material.js";
import { GI_SCENE_RAY_WGSL, giCompactFactArenaWgsl } from "../../../.test-dist/shaders/gi/gi_scene_query.js";
import { FOG_ANALYTIC_EXTINCTION_WGSL } from "../../../.test-dist/shaders/atmosphere/fog_analytic_extinction.js";
import { giForwardDeltaSourceWgsl, GI_DELTA_SOURCE_ENABLED } from "../../../.test-dist/shaders/gi/gi_forward_delta_source.js";
import { giForwardPathWgsl } from "../../../.test-dist/shaders/gi/gi_forward_incident.js";
/** Shared world-ray optical interval. It publishes source-independent
 * radiance S and RGB transmittance T for the actual ordered segment. The
 * path consumer applies its own throughput once. No camera proxy for
 * arbitrary directions; missing directional field/escape stays unresolved. */
export function secondaryMediumSegmentWgsl(rgb, directional, dielectric, primary, cameraPresentation = false, compactHits = false, selected = false, deltaProfile = 0) {
    const delta = !primary && (deltaProfile & GI_DELTA_SOURCE_ENABLED) !== 0;
    const apply = delta ? "fgi_apply_delta_segment(index,origin,ray,hit," : "fgi_apply_segment(index,";
    return /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${fogOffAxisQualifiedWgsl(rgb, directional)}
${cameraPresentation && rgb ? FOG_RGB_CAMERA_WGSL : ""}
${FOG_LOCAL_VOLUME_WGSL}
${GLOBAL_WIND_TYPES_WGSL}
${FOG_WORLD_DENSITY_WGSL}
${FOG_SPARSE_WORLD_EVENT_WGSL}
${FOG_SPARSE_AIR_TRACKING_WGSL}
${GI_SCENE_RAY_WGSL}
${dielectric ? GI_SECONDARY_MATERIAL_WGSL : ""}
${giForwardPathWgsl(dielectric, true)}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
struct SecondaryFogFrame{vp:mat4x4f,flags:vec4u}
@group(0) @binding(0) var<uniform> args:vec4u;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<${compactHits ? "u32" : "GiSceneHit"}>;
${compactHits ? giCompactFactArenaWgsl("hits") : ""}
@group(0) @binding(3) var<storage,read_write> paths:array<vec4u>;
${primary ? "@group(0) @binding(4) var<storage,read> origins:array<vec4f>;" : "@group(0) @binding(4) var<storage,read> path_map:array<u32>;"}
@group(0) @binding(5) var<uniform> cfg:SecondaryFogFrame;
${selected ? `@group(0) @binding(6) var<storage,read> debt:array<u32>;
@group(0) @binding(7) var<uniform> debtArgs:vec4u;` : ""}
@group(1) @binding(0) var<uniform> fog:FogParameters;
@group(1) @binding(1) var<uniform> env:PhysicalEnvironmentParameters;
@group(1) @binding(2) var scatter:texture_3d<f32>;
@group(1) @binding(3) var trans:texture_2d<f32>;
@group(1) @binding(4) var irradiance:texture_2d<f32>;
@group(1) @binding(5) var lut_sampler:sampler;
${rgb ? "@group(1) @binding(6) var extinction:texture_3d<f32>;" : ""}
${directional ? "@group(1) @binding(7) var<storage,read> fog_incident:array<u32>; @group(1) @binding(8) var sky_view:texture_2d<f32>;" : ""}
@group(1) @binding(9) var<storage,read> sparse_volumes:array<FogLocalVolume>;
@group(1) @binding(10) var<uniform> sparse_wind:GlobalWindParameters;
@group(1) @binding(11) var sparse_gust:texture_2d<f32>;
@group(1) @binding(12) var sparse_sampler:sampler;
@group(1) @binding(13) var air_multi:texture_2d<f32>;
${cameraPresentation ? `@group(1) @binding(14) var camera_fog_integrated:texture_3d<f32>;
${rgb ? "@group(1) @binding(15) var camera_fog_trans:texture_3d<f32>;" : ""}
@group(1) @binding(16) var camera_sky:texture_2d<f32>;
@group(1) @binding(17) var camera_aerial:texture_3d<f32>;` : ""}
${delta ? giForwardDeltaSourceWgsl(deltaProfile, dielectric) : ""}
fn secondary_clear()->FogQualifiedSegment{return FogQualifiedSegment(FogOpticalResult(vec3f(0.0),vec3f(1.0)),true);}
fn secondary_unknown()->FogQualifiedSegment{return FogQualifiedSegment(FogOpticalResult(vec3f(0.0),vec3f(1.0)),false);}
// Explicit authored camera segment only (Glass primary ray). World receivers
// at the same coordinate never select this presentation branch.
${cameraPresentation ? /* wgsl */ `
fn secondary_camera_presentation(origin:vec3f,point:vec3f)->FogQualifiedSegment{
 let delta=point-origin;let dist=length(delta);if !(dist>1e-5){return secondary_clear();}
 let dir=delta/dist;let clip=cfg.vp*vec4f(point,1);
 let depth=dot(point-fog.camera_world_and_near.xyz,fog.camera_forward_and_start.xyz);
 if !(clip.w>0.0&&depth>=0.0){return secondary_unknown();}
 let uv=clip.xy/clip.w*vec2f(0.5,-0.5)+0.5;
 if any(uv<vec2f(0))||any(uv>vec2f(1)){return secondary_unknown();}
 ${rgb ? `if fog_is_froxel_enabled(fog)&&depth>fog.camera_world_and_near.w*0.5{
   let uvw=fog_rgb_froxel_uvw(uv,min(depth,fog.grid_dims_and_far.w),fog);
   if textureSampleLevel(camera_fog_trans,lut_sampler,uvw,0).a<0.999999{return secondary_unknown();}
 }` : ""}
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
 let gas=${rgb ? "fog_evaluate_unified_horizon_lit_rgb" : "fog_evaluate_unified_horizon_lit"}(uv,origin,dir,depth,dist,false,1.0,horizon,fog,env,
    camera_fog_integrated,${rgb ? "camera_fog_trans," : ""}trans,irradiance,lut_sampler);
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
}` : ""}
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
  let gas=fog_offaxis_field(q.grid,dir,${directional ? "fog,env,trans,sky_view,lut_sampler," : ""}scatter${rgb ? ",extinction" : ""});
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
 ${selected ? "if id.x>=debtArgs.w||id.x>=arrayLength(&debt){return;}let lane=debt[id.x];" : "let lane=id.x;"}if lane>=args.w||lane>=arrayLength(&rays)||lane>=${compactHits ? "gi_compact_hit_capacity()" : "arrayLength(&hits)"}{return;}
 let index=${primary ? "lane" : "path_map[lane]"};if index>=fgi_path_capacity(){return;}
 ${primary ? "" : "if fgi_state(index).x!=1u{return;}"}
 fgi_set_segment_tag(index,0.0);
 ${primary ? "fgi_set_sky_key(index,0.0);" : ""}
 ${primary ? "if cfg.flags.x==0u{fgi_apply_segment(index,vec3f(0),vec3f(1),1.0,true);return;}" : ""}
 let ray=rays[lane];let hit=${compactHits ? "gi_compact_hit_load(lane,gi_compact_hit_capacity(),ray)" : "hits[lane]"};
 if !all(abs(ray.directionFar.xyz)<=vec3f(1.0001))||dot(ray.directionFar.xyz,ray.directionFar.xyz)<0.99{return;}
 ${primary ? "if origins[lane].w!=1.0{return;}let origin=origins[lane].xyz;" : "let origin=fgi_position(index).xyz;"}
 ${dielectric ? `let m=fgi_load_medium(index);if !gi_medium_valid(m,cfg.flags.z){return;}
 if m.header.x>0u{
   if hit.identity.x!=1u{return;} // solid escape needs a real exit
   ${apply}vec3f(0),vec3f(1),1.0,${primary});return;
 }` : ""}
 ${cameraPresentation ? `if hit.identity.x!=1u{return;}
 let presented=secondary_camera_presentation(origin,ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x);
 if !presented.valid||!fgi_rgb_valid(presented.optical.inscattering)||!fgi_rgb_valid(presented.optical.transmittance)||any(presented.optical.transmittance>vec3f(1)){return;}
 fgi_apply_segment(index,presented.optical.inscattering,presented.optical.transmittance,1.0,${primary});return;` : ""}
 // Mixed constituent source skips the old averaged-g field and uses the exact world event measure.
 var result=secondary_unknown();
 if cfg.flags.y!=0u{
 if hit.identity.x==0u{
   if env.aerial_disabled!=0u{result=fog_evaluate_escape_qualified(origin,normalize(ray.directionFar.xyz),fog,env,trans,irradiance,lut_sampler);}
 }else if hit.identity.x==1u{
   let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let d=point-origin;if length(d)<=1e-5{result=secondary_clear();}
   else{
     if env.aerial_disabled==0u{result=secondary_joint_interval(origin,point);}else{result=fog_evaluate_off_axis_qualified(origin,point,cfg.vp,fog,env,scatter,${rgb ? "extinction," : ""}trans,irradiance,${directional ? "sky_view," : ""}lut_sampler);}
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
   var seed=fog_sparse_hash(index^fog_sparse_hash(cfg.flags.w)^fog_sparse_hash(bitcast<u32>(origin.x))^fog_sparse_hash(bitcast<u32>(origin.y))^fog_sparse_hash(bitcast<u32>(origin.z))${primary ? "" : "^fog_sparse_hash(fgi_state(index).w+fgi_state(index).z*0x9e3779b9u)"});
   let previousKey=fgi_sky_source(index).w;
   let escape=hit.identity.x==0u;
   let useMix=(previousKey==0.0||previousKey==4.0)&&fog_sparse_rgb_mix_eligible(fog);
   var event:FogSparseEvent;var endpointScale=vec3f(1);var sourceScale=vec3f(1);
   var mixAirPrefix=false;
   if useMix{
     let mixed=fog_sparse_rgb_mix_event(origin,dir,distance,escape,fog,&seed);
     event=mixed.event;if event.kind==2u{return;}
     fgi_set_sky_key(index,4.0); // actual full-RGB mixture, not a persistent hero mask
     let flightDistance=select(distance,event.t,event.kind==1u);
     // For a true thinning escape with Air, sky lookup owns the entire
     // atmospheric source on no-event paths. Its Air source cannot be
     // multiplied by an endpoint survival ratio. Use the SAME sampled
     // proposal channel's 3-delta mask for Air prefix (event) and full sky
     // (no event); E[1(T_J>=u)*3 delta_iJ]=T_i(u). Event continuation still
     // uses the marginal RGB density, so it retains every physical channel.
     let skyOwnsAir=escape&&env.aerial_disabled==0u&&env.diagnostic_mode==0u&&fog_sparse_escape_finite(dir,fog);
     if skyOwnsAir{
       sourceScale=3.0*fog_sparse_mask(mixed.proposal);
     }else{mixAirPrefix=true;}
     if event.kind==0u&&escape&&skyOwnsAir{
       ${apply}vec3f(0),sourceScale,2.0,${primary});return;
     }
     let endpoint=fog_sparse_rgb_mix_ratio(origin,dir,flightDistance,escape&&event.kind==0u,event.kind==1u,fog);
     if endpoint.w!=1.0{return;}endpointScale=endpoint.rgb;
   }else{
     // Existing hero paths are immutable once sampled. A previous full-RGB
     // mixture may select a new genuine hero only if this later profile no
     // longer admits mixture; the inverse probability is for this new leg,
     // never retrospectively for the previously accumulated RGB.
     let key=select(previousKey,0.0,previousKey==4.0);
     let selection=fog_sparse_hero_step(key,key==0.0&&fog_is_enabled(fog)&&!fog_sparse_profile_gray(fog,&sparse_volumes),&seed);
     if !selection.valid{return;}fgi_set_sky_key(index,selection.key);
     endpointScale=selection.scale;sourceScale=selection.scale;
     event=fog_sparse_world_event_channel(origin,dir,distance,escape,fog,&sparse_volumes,sparse_wind,sparse_gust,sparse_sampler,&seed,selection.channel);
     if event.kind==2u{return;}
   }
   if event.kind==0u&&escape{${apply}vec3f(0),endpointScale,2.0,${primary});return;}
   let flightDistance=select(distance,event.t,event.kind==1u);
   var airSeed=seed^0x7a29d153u;var air:SparseAirFlight;
   if mixAirPrefix{air=sparse_air_flight_rgb_mix(origin,dir,flightDistance,fog,env,trans,air_multi,lut_sampler,&airSeed);}
   else{air=sparse_air_flight(origin,dir,flightDistance,env,trans,air_multi,lut_sampler,&airSeed);}
   if !air.valid{return;}
   let source=air.source*sourceScale;let transmittance=air.transmittance*endpointScale;
   if !fgi_rgb_valid(source)||!fgi_rgb_valid(transmittance){return;}
   let tag=select(2.0,3.0,event.kind==1u);
   ${apply}source,transmittance,tag,${primary});
   if event.kind==1u{fgi_set_event_position(lane,vec4f(event.position,1.0));fgi_set_event_coeff(lane,vec4f(event.scattering,event.sigmaT));fgi_set_event_direction(lane,vec4f(dir,1.0));}
   return;
 }
 ${apply}result.optical.inscattering,result.optical.transmittance,1.0,${primary});
}
`;
}
export const SECONDARY_MEDIUM_DEBT_RESET_WGSL = /*wgsl*/ `
@group(0) @binding(0) var<storage,read_write> debtArgs:vec4u;
@compute @workgroup_size(1) fn main(){debtArgs=vec4u(0,1,1,0);}
`;
/** Finite, physically qualified ordinary gas only. Same authored source
 * equation as the old analytic exact branch, not a new estimator. Each
 * unsupported current lane is retained once for the original heavy solver. */
export function secondaryMediumAnalyticRouteWgsl(dielectric, primary, compactHits, deltaProfile = 0) {
    const delta = !primary && (deltaProfile & GI_DELTA_SOURCE_ENABLED) !== 0;
    const apply = delta ? "fgi_apply_delta_segment(index,origin,ray,hit," : "fgi_apply_segment(index,";
    return /*wgsl*/ `
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${GI_SCENE_RAY_WGSL}
${dielectric ? GI_SECONDARY_MATERIAL_WGSL : ""}
${giForwardPathWgsl(dielectric, true)}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
struct SecondaryFogFrame{vp:mat4x4f,flags:vec4u}
@group(0) @binding(0) var<uniform> args:vec4u;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<${compactHits ? "u32" : "GiSceneHit"}>;
${compactHits ? giCompactFactArenaWgsl("hits") : ""}
@group(0) @binding(3) var<storage,read_write> paths:array<vec4u>;
${primary ? "@group(0) @binding(4) var<storage,read> origins:array<vec4f>;" : "@group(0) @binding(4) var<storage,read> path_map:array<u32>;"}
@group(0) @binding(5) var<uniform> cfg:SecondaryFogFrame;
@group(0) @binding(6) var<storage,read_write> debt:array<u32>;
@group(0) @binding(7) var<storage,read_write> debtArgs:array<atomic<u32>>;
@group(1) @binding(0) var<uniform> fog:FogParameters;
@group(1) @binding(1) var<uniform> env:PhysicalEnvironmentParameters;
@group(1) @binding(3) var trans:texture_2d<f32>;
@group(1) @binding(4) var irradiance:texture_2d<f32>;
@group(1) @binding(5) var lut_sampler:sampler;
${delta ? FOG_ANALYTIC_EXTINCTION_WGSL + giForwardDeltaSourceWgsl(deltaProfile, dielectric) : ""}
fn owe(lane:u32){let at=atomicAdd(&debtArgs[3],1u);debt[at]=lane;atomicMax(&debtArgs[0],(at+32u)/32u);}
fn finite_analytic(origin:vec3f,point:vec3f)->FogOpticalResult{
 let clear=FogOpticalResult(vec3f(0),vec3f(1));
 let delta=point-origin;let dist=length(delta);
 if !fog_is_enabled(fog)||!(dist>1e-4){return clear;}
 let direction=delta/dist;
 if all(fog.primary_scattering_g.rgb==vec3f(0)){
   var path=fog_exponential_layer_integral(origin.y,direction.y,0.0,dist,fog.height_range_and_flags.x,fog.primary_extinction_falloff.w);
   if fog.second_layer_and_noise.x>1e-6{path+=fog.second_layer_and_noise.x*fog_exponential_layer_integral(origin.y,direction.y,0.0,dist,fog.height_range_and_flags.z,fog.height_range_and_flags.w);}
   let T=exp(-min(fog.primary_extinction_falloff.rgb*path,vec3f(60)));
   return FogOpticalResult(fog_emissive_color(fog)*(vec3f(1)-T),T);
 }
 var world_fog=fog;world_fog.camera_forward_and_start.w=0.0;
 return fog_eval_analytic_height_raw(origin,direction,0.0,dist,1.0,vec3f(-1.0),world_fog,env,trans,irradiance,lut_sampler);
}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=args.w||lane>=arrayLength(&rays)||lane>=${compactHits ? "gi_compact_hit_capacity()" : "arrayLength(&hits)"}{return;}
 let index=${primary ? "lane" : "path_map[lane]"};if index>=fgi_path_capacity(){return;}
 ${primary ? "" : "if fgi_state(index).x!=1u{return;}"}
 ${primary ? `if cfg.flags.x==0u{fgi_set_sky_key(index,0.0);fgi_set_segment_tag(index,0.0);fgi_apply_segment(index,vec3f(0),vec3f(1),1.0,true);if fgi_sky_source(index).z!=1.0{owe(lane);}return;}` : ""}
 if cfg.flags.y==0u||env.aerial_disabled==0u||fog.control_and_counts.y!=0u||fog.second_layer_and_noise.y>1e-4||
   fog_is_froxel_enabled(fog)||(fog.control_and_counts.x&(FOG_FLAG_LOCAL_LIGHTS_BIT|FOG_FLAG_SHADOWS_BIT|FOG_FLAG_CLOUDS_BSM_BIT))!=0u{owe(lane);return;}
 ${dielectric ? `let h=fgi_medium_header(index);let eta=bitcast<f32>(h.w);if h.x!=0u||h.z!=1u||!(eta>0.0&&eta<=3.402823466e38){owe(lane);return;}` : ""}
 let ray=rays[lane];let hit=${compactHits ? "gi_compact_hit_load(lane,gi_compact_hit_capacity(),ray)" : "hits[lane]"};
 if hit.identity.x!=1u||!all(abs(ray.directionFar.xyz)<=vec3f(1.0001))||dot(ray.directionFar.xyz,ray.directionFar.xyz)<0.99{owe(lane);return;}
 ${primary ? `if origins[lane].w!=1.0{owe(lane);return;}let origin=origins[lane].xyz;` : "let origin=fgi_position(index).xyz;"}
 let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
 let dist=length(point-origin);if !(dist>=0.0&&dist<1e24){owe(lane);return;}
 let optical=finite_analytic(origin,point);
 if !fgi_rgb_valid(optical.inscattering)||!fgi_rgb_valid(optical.transmittance)||any(optical.transmittance>vec3f(1)){owe(lane);return;}
 ${primary ? "fgi_set_sky_key(index,0.0);" : ""}
 fgi_set_segment_tag(index,0.0);
 ${apply}optical.inscattering,optical.transmittance,1.0,${primary});
 if fgi_sky_source(index).z!=1.0${delta ? "&&fgi_state(index).x==1u" : ""}{owe(lane);}
}
`;
}
