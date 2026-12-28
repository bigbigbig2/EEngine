import {ATMOSPHERE_RUNTIME_WGSL} from "../atmosphere/runtime.js";
import {FOG_TYPES_AND_SAMPLING_WGSL} from "../atmosphere/height_fog.js";

/** Shared finite broad-ray medium integral. The ordinary scene field owns
 * surface radiance; the actual current ray owns medium transport. Analytic
 * authored unshadowed dual-layer fog (with spectral extinction and phase)
 * and atmospheric in-scattering are composed by finite-world quadrature.
 * Unsupported local/noisy/dynamic incident is explicitly unresolved. */
export const GI_BROAD_MEDIUM_MATH_WGSL=/*wgsl*/`
struct GiBroadMedium {valid:bool,inscattering:vec3f,transmittance:vec3f}
fn gi_broad_medium_segment(origin:vec3f,point:vec3f,fog:FogParameters,env:PhysicalEnvironmentParameters,
 trans:texture_2d<f32>,irr:texture_2d<f32>,multi:texture_2d<f32>,samp:sampler)->GiBroadMedium {
 let clear=GiBroadMedium(true,vec3f(0.0),vec3f(1.0));
 var bad:GiBroadMedium;
 let delta=point-origin;let distance=length(delta);
 if !(distance>=0.0&&distance<1e24){return bad;}
 if distance<=1e-5{return clear;}
 let d=delta/distance;
 let gas=fog_is_enabled(fog);
 if gas&&(fog.control_and_counts.y!=0u||fog.second_layer_and_noise.y>1e-4||
       fog_is_froxel_enabled(fog)||(fog.control_and_counts.x&(FOG_FLAG_LOCAL_LIGHTS_BIT|FOG_FLAG_SHADOWS_BIT|FOG_FLAG_CLOUDS_BSM_BIT))!=0u){return bad;}
 if !gas&&env.aerial_disabled!=0u{return clear;}
 var worldFog=fog;worldFog.camera_forward_and_start.w=0.0; // physical, not camera presentation
 if env.aerial_disabled!=0u{
   let q=fog_eval_analytic_height_raw(origin,d,0.0,distance,1.0,vec3f(-1.0),worldFog,env,trans,irr,samp);
   let valid=all(q.inscattering>=vec3f(0.0))&&all(q.inscattering<=vec3f(3.402823466e38))&&all(q.transmittance>=vec3f(0.0))&&all(q.transmittance<=vec3f(1.0));
   return GiBroadMedium(valid,q.inscattering,q.transmittance);
 }
 // The exact integrated height column on each segment, and current
 // atmosphere-field midpoint. Refine on actual vertical density variation
 // and atmosphere world-length; never truncate a harsh domain to fit.
 let variation=select(0.0,abs(delta.y)*max(fog.primary_extinction_falloff.w,fog.height_range_and_flags.w),gas);
 let required=ceil(max(1.0,max(variation*2.0,distance*env.world_to_unit*2.0)));
 if !(required<=64.0){return bad;}
 let steps=u32(required);let ds=distance/f32(steps);
 var S=vec3f(0.0);var T=vec3f(1.0);
 for(var i=0u;i<steps;i++){
   let a=f32(i)*ds;let mid=origin+d*(a+0.5*ds);
   let air=atmosphere_world_segment_field(mid,d,env,trans,multi,samp);
   if !air.valid{return bad;}
   var sigma=air.extinction;var j=air.source;
   if gas{
     let q=fog_eval_analytic_height_raw(origin,d,a,a+ds,1.0,vec3f(-1.0),worldFog,env,trans,irr,samp);
     if !all(q.transmittance>vec3f(0.0))||!all(q.transmittance<=vec3f(1.0))||!all(q.inscattering>=vec3f(0.0)){return bad;}
     let gasSigma=-log(q.transmittance)/ds;
     let gasIntegral=select(vec3f(ds),(vec3f(1.0)-q.transmittance)/max(gasSigma,vec3f(1e-20)),gasSigma*ds>vec3f(1e-5));
     sigma+=gasSigma;j+=q.inscattering/max(gasIntegral,vec3f(1e-20));
   }
   if !all(sigma>=vec3f(0.0))||!all(sigma<=vec3f(3.402823466e38))||!all(j>=vec3f(0.0))||!all(j<=vec3f(3.402823466e38)){return bad;}
   let tr=exp(-min(sigma*ds,vec3f(60.0)));
   let integral=select(vec3f(ds),(vec3f(1.0)-tr)/max(sigma,vec3f(1e-20)),sigma*ds>vec3f(1e-5));
   S+=T*j*integral;T*=tr;
 }
 return GiBroadMedium(true,S,T);
}
`;
export function giBroadMediumWgsl(group:number,withFog=true):string{return /*wgsl*/`
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${GI_BROAD_MEDIUM_MATH_WGSL}
${withFog?`@group(${group}) @binding(0) var<uniform> broadFog:FogParameters;`:""}
@group(${group}) @binding(1) var<uniform> broadEnv:PhysicalEnvironmentParameters;
@group(${group}) @binding(2) var broadTrans:texture_2d<f32>;
@group(${group}) @binding(3) var broadIrr:texture_2d<f32>;
@group(${group}) @binding(4) var broadMulti:texture_2d<f32>;
@group(${group}) @binding(5) var broadSampler:sampler;
fn gi_broad_medium(o:vec3f,p:vec3f)->GiBroadMedium{
 ${withFog?"":"var broadFog:FogParameters;"}
 return gi_broad_medium_segment(o,p,broadFog,broadEnv,broadTrans,broadIrr,broadMulti,broadSampler);
}
`;}
