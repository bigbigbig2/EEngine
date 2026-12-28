import {FOG_CORE_TYPES_WGSL,HG_DRAINE_PHASE_WGSL,FOG_SOLAR_PHASE_WGSL} from "../atmosphere/height_fog.js";
import {FOG_LOCAL_VOLUME_WGSL} from "../atmosphere/volumetric_fog.js";
import {GLOBAL_WIND_TYPES_WGSL} from "../atmosphere/wind.js";
import {FOG_WORLD_DENSITY_WGSL} from "../atmosphere/fog_world_density.js";

import {FOG_SPARSE_WORLD_EVENT_WGSL} from "../atmosphere/fog_sparse_world_event.js";

/** Same selected physical source estimator used by the production NEE leg.
 * Camera maxOpacity is intentionally not a world-density input. */
export const SECONDARY_NEE_WORLD_FALLBACK_WGSL=/* wgsl */`
fn secondary_nee_world_fallback(origin:vec3f,direction:vec3f,distance:f32,celestial:bool,
  f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>,wind:GlobalWindParameters,
  gust:texture_2d<f32>,gustSampler:sampler,seedIn:u32,heroKey:f32)->vec4f{
 var seed=seedIn^0x9f439e01u;
 let selection=fog_sparse_hero_step(heroKey,heroKey==0.0&&!fog_sparse_profile_gray(f,volumes),&seed);
 if !selection.valid{return vec4f(0);}
 let q=fog_sparse_world_event_channel(origin,direction,distance,celestial,f,volumes,wind,gust,gustSampler,&seed,selection.channel);
 if q.kind==2u{return vec4f(0);}return vec4f(selection.scale*f32(q.kind==0u),1.0);
}
`;

/** Actual selected source leg. T only; never camera phase/angular scatter.
 * One physical density is shared with current camera source injection. */
export function secondaryMediumTransmittanceWgsl(group=2):string{return /* wgsl */`
${FOG_CORE_TYPES_WGSL}
${HG_DRAINE_PHASE_WGSL}
${FOG_LOCAL_VOLUME_WGSL}
${GLOBAL_WIND_TYPES_WGSL}
${FOG_WORLD_DENSITY_WGSL}
${FOG_SOLAR_PHASE_WGSL}
${FOG_SPARSE_WORLD_EVENT_WGSL}
${SECONDARY_NEE_WORLD_FALLBACK_WGSL}
@group(${group}) @binding(0) var<uniform> nee_fog:FogParameters;
@group(${group}) @binding(1) var<storage,read> nee_volumes:array<FogLocalVolume>;
@group(${group}) @binding(2) var<uniform> nee_wind:GlobalWindParameters;
@group(${group}) @binding(3) var nee_gust:texture_2d<f32>;
@group(${group}) @binding(4) var nee_gust_sampler:sampler;
fn nee_escape_layer(y:f32,dy:f32,base:f32,k:f32)->f32{
 return max(base-y,0.0)/dy+exp(-k*max(y-base,0.0))/(k*dy);
}
fn secondary_nee_transmittance_exact(origin:vec3f,direction:vec3f,distance:f32,celestial:bool)->vec4f{
 if !fog_is_enabled(nee_fog){return vec4f(1);}
 if !all(abs(direction)<=vec3f(1.0001))||dot(direction,direction)<0.99{return vec4f(0);}
 if !celestial{
   let q=fog_world_transmittance_finite(origin,direction,distance,nee_fog,&nee_volumes,nee_wind,nee_gust,nee_gust_sampler);
   return vec4f(q.value,f32(q.valid));
 }
 let sigma=nee_fog.primary_extinction_falloff.rgb;let second=max(nee_fog.second_layer_and_noise.x,0.0);
 let noise=max(nee_fog.second_layer_and_noise.y,0.0);
 let primaryInfinite=!(direction.y>0.0&&nee_fog.primary_extinction_falloff.w>0.0)||(second>0.0&&nee_fog.height_range_and_flags.w<=0.0);
 // True non-thinning positive primary density with positive lower bound
 // extinguishes those channels at infinity, even with heterogeneous noise.
 if primaryInfinite&&1.0-1.2*noise>0.0{
   if all(sigma>vec3f(0)){return vec4f(0,0,0,1);}
   if nee_fog.control_and_counts.y==0u{return vec4f(select(vec3f(1),vec3f(0),sigma>vec3f(0)),1);}
 }
 if nee_fog.control_and_counts.y!=0u{return vec4f(0);}
 if all(sigma==vec3f(0)){return vec4f(1);}
 if noise>0.0{return vec4f(0);} // actual bounded upward noisy escape still owed
 if primaryInfinite{return vec4f(select(vec3f(1),vec3f(0),sigma>vec3f(0)),1);}
 var path=nee_escape_layer(origin.y,direction.y,nee_fog.height_range_and_flags.x,nee_fog.primary_extinction_falloff.w);
 if second>0.0{path+=second*nee_escape_layer(origin.y,direction.y,nee_fog.height_range_and_flags.z,nee_fog.height_range_and_flags.w);}
 return vec4f(select(exp(-sigma*path),vec3f(1),sigma==vec3f(0)),1);
}
fn secondary_nee_transmittance(origin:vec3f,direction:vec3f,distance:f32,celestial:bool,seedIn:u32,heroKey:f32)->vec4f{
 // A mixture path already paid its own free-flight proposal. Independent
 // NEE is a true RGB shadow transmittance, not another hero draw or inverse
 // probability. The actual analytic height profile is the same source.
 if heroKey==4.0{return fog_sparse_analytic_transmittance(origin,direction,distance,celestial,nee_fog);}
 let exact=secondary_nee_transmittance_exact(origin,direction,distance,celestial);if exact.w==1.0{return exact;}
 return secondary_nee_world_fallback(origin,direction,distance,celestial,nee_fog,&nee_volumes,nee_wind,nee_gust,nee_gust_sampler,seedIn,heroKey);
}
fn secondary_gas_event(path:FgiPath)->FogSparseEvent{return FogSparseEvent(path.eventPosition.xyz,0.0,path.eventCoeff.xyz,path.eventCoeff.w,1u,0u,fog_sparse_hero_channel(path.skySource.w));}

`;}
