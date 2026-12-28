import {GI_WORLD_TRACE_WGSL,GI_WORLD_TRACE_KIND} from "./gi_world_trace.js";
import {GI_SCENE_RAY_WGSL} from "./gi_scene_query.js";
import {giCurrentLightingFieldWgsl} from "./gi_current_lighting_field.js";
import {giBroadUncertainRiskWgsl} from "./gi_broad_uncertain_risk.js";
import {giBroadMediumWgsl} from "./gi_broad_medium.js";
import {ATMOSPHERE_RUNTIME_WGSL} from "../atmosphere/runtime.js";
import {FOG_TYPES_AND_SAMPLING_WGSL} from "../atmosphere/height_fog.js";

/** Real gas-only source with current physical incident, but no Air segment.
 * Authored world background does not imply absent solar/lunar/sky gas lighting.
 * Use precisely the original analytic finite gas branch; fail closed if the
 * actual environment publication disagrees with the CPU source discriminator. */
function physicalGasOnlyWgsl(group:number):string{return /*wgsl*/`
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
struct GiBroadMedium {valid:bool,inscattering:vec3f,transmittance:vec3f}
@group(${group}) @binding(0) var<uniform> broadFog:FogParameters;
@group(${group}) @binding(1) var<uniform> broadEnv:PhysicalEnvironmentParameters;
@group(${group}) @binding(2) var broadTrans:texture_2d<f32>;
@group(${group}) @binding(3) var broadIrr:texture_2d<f32>;
@group(${group}) @binding(5) var broadSampler:sampler;
fn gi_broad_medium(o:vec3f,p:vec3f)->GiBroadMedium {
 var bad:GiBroadMedium;
 if broadEnv.aerial_disabled==0u{return bad;}
 let delta=p-o;let distance=length(delta);
 if !(distance>=0.0&&distance<1e24){return bad;}
 if distance<=1e-5||!fog_is_enabled(broadFog){return GiBroadMedium(true,vec3f(0),vec3f(1));}
 if broadFog.control_and_counts.y!=0u||broadFog.second_layer_and_noise.y>1e-4||
    fog_is_froxel_enabled(broadFog)||(broadFog.control_and_counts.x&(FOG_FLAG_LOCAL_LIGHTS_BIT|FOG_FLAG_SHADOWS_BIT|FOG_FLAG_CLOUDS_BSM_BIT))!=0u{return bad;}
 var worldFog=broadFog;worldFog.camera_forward_and_start.w=0.0;
 let q=fog_eval_analytic_height_raw(o,delta/distance,0.0,distance,1.0,vec3f(-1.0),worldFog,broadEnv,broadTrans,broadIrr,broadSampler);
 let valid=all(q.inscattering>=vec3f(0.0))&&all(q.inscattering<=vec3f(3.402823466e38))&&all(q.transmittance>=vec3f(0.0))&&all(q.transmittance<=vec3f(1.0));
 return GiBroadMedium(valid,q.inscattering,q.transmittance);
}
`;}

/** True current broad continuation before exact geometry or Native material.
 * Stable PathID and actual physical BSDF sampled direction stay unchanged.
 * Only sufficiently broad, vacuum events may consume the scene field. The
 * exact interface/unknown queue uses selected original lane indices. */
export function giSecondaryBroadTraceWgsl(dielectric:boolean,mode:"none"|"air"|"fog"|"gas",local=false,broad=true):string{return /*wgsl*/`
${broad?GI_WORLD_TRACE_WGSL:""}
${GI_SCENE_RAY_WGSL}
${broad?`@group(1) @binding(0) var<storage,read> sceneField:array<u32>;
${giCurrentLightingFieldWgsl("sceneField")}
@group(1) @binding(1) var<storage,read> riskTree:array<u32>;
${giBroadUncertainRiskWgsl("riskTree")}`:""}
@group(2) @binding(0) var<uniform> args:vec4u;
@group(2) @binding(1) var<uniform> wave:vec4u;
@group(2) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(2) @binding(3) var<storage,read_write> paths:array<vec4u>;
@group(2) @binding(4) var<storage,read> mapping:array<u32>;
@group(2) @binding(5) var<storage,read_write> outgoing:array<vec4f>;
@group(2) @binding(6) var<storage,read_write> selected:array<atomic<u32>>;
${local?`@group(2) @binding(7) var<storage,read> localFlags:array<u32>;
@group(2) @binding(8) var<storage,read_write> materialSelected:array<atomic<u32>>;
fn material_owed(lane:u32){let at=atomicAdd(&materialSelected[0],1u);if at+4u<arrayLength(&materialSelected){atomicStore(&materialSelected[at+4u],lane);}}`:""}
${broad&&mode!=="none"?(mode==="gas"?physicalGasOnlyWgsl(3):giBroadMediumWgsl(3,mode==="fog")):""}
fn owe(lane:u32){let at=atomicAdd(&selected[0],1u);if at+4u<arrayLength(&selected){atomicStore(&selected[at+4u],lane);}${local?"material_owed(lane);":""}}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=args.w||lane>=arrayLength(&mapping)||lane>=arrayLength(&rays){return;}
 let i=mapping[lane];let cap=paths[0].x;
 if i>=cap||i>=arrayLength(&outgoing){owe(lane);return;}
 let base=1u+4u*i;let state=paths[base];
 if state.x!=1u{return;} // already completed by another actual event
 if wave.z==0u{owe(lane);return;}
 ${local?`if lane>=arrayLength(&localFlags){owe(lane);return;}
 let route=localFlags[lane];if route==1u{atomicAdd(&selected[3],1u);material_owed(lane);return;}if route==2u{atomicAdd(&selected[3],1u);return;}`:""}
 ${broad?`
 let local=bitcast<vec4f>(paths[base+1u]);let beta=bitcast<vec4f>(paths[base+2u]);let p=bitcast<vec4f>(paths[base+3u]);
 if !(p.w>=.25&&beta.w==1.0&&(local.w==1.0||local.w==2.0)){owe(lane);return;}
 ${dielectric?`let header=paths[1u+4u*cap+i];
 if header.x!=0u||header.z!=1u||!(bitcast<f32>(header.w)>0.0){owe(lane);return;}`:""}
 atomicAdd(&selected[2],1u);
 let ray=rays[lane];
 let hit=gi_world_trace_coarse_qualified(ray.originNear.xyz,ray.directionFar.xyz,ray.directionFar.w,GI_WORLD_TRACE_FINE_RADIUS);
 if hit.kind!=${GI_WORLD_TRACE_KIND.hit}u||!(hit.t>0.004){owe(lane);return;}
 let footprint=select(.5,.1,hit.fine_level==1u);
 if hit.t*p.w<footprint*.5{owe(lane);return;}
 let point=ray.originNear.xyz+ray.directionFar.xyz*hit.t;
 let originOrdinal=select(0xffffffffu,(ray.rules.x>>4u)-1u,(ray.rules.x>>4u)>0u&&(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u);
 if !gi_broad_uncertain_clear_from_source(ray.originNear.xyz,point,footprint,0u,wave.z,originOrdinal){owe(lane);return;}
 let source=gi_scene_surface_lookup(gi_world_hit_cache_point(hit,ray.directionFar.xyz).xyz,gi_world_hit_facing_normal(hit,ray.directionFar.xyz),footprint,wave.z);
 if !source.valid{owe(lane);return;}
 var L=source.Lo;
 ${mode!=="none"?`if !source.indirectMediumQualified{owe(lane);return;}
 let m=gi_broad_medium(p.xyz,point);if !m.valid{owe(lane);return;}L=m.inscattering+m.transmittance*L;`:""}
 let color=local.rgb+beta.rgb*L;
 if !all(color>=vec3f(0.0))||!all(color<=vec3f(3.402823466e38)){owe(lane);return;}
 outgoing[i]=vec4f(color,3.0);
 paths[base].x=2u;
 if (wave.w&0x80000000u)!=0u{paths[base].y=0xfffffff3u;}// actual broad, never a canonical fact
 atomicAdd(&selected[1],1u);
 `:`owe(lane);`}
}
`;}

export const GI_SECONDARY_BROAD_RESET_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read_write> selected:array<u32>;
@compute @workgroup_size(1) fn main(){selected[0]=0u;selected[1]=0u;selected[2]=0u;selected[3]=0u;}
`;
export const GI_SECONDARY_BROAD_ARGS_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read> selected:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){
 let n=selected[0];args[0]=(n+31u)/32u;args[1]=1u;args[2]=1u;args[3]=n;
 args[4]=(n+63u)/64u;args[5]=1u;args[6]=1u;args[7]=n;
}
`;

export const GI_SECONDARY_LOCAL_BROAD_RESET_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read_write> world:array<u32>;
@group(0) @binding(1) var<storage,read_write> materials:array<u32>;
@compute @workgroup_size(1) fn main(){for(var i=0u;i<4u;i++){world[i]=0u;materials[i]=0u;}}
`;
export const GI_SECONDARY_LOCAL_BROAD_ARGS_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read> world:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@group(0) @binding(2) var<storage,read> materials:array<u32>;
@group(0) @binding(3) var<storage,read_write> materialArgs:array<u32>;
@compute @workgroup_size(1) fn main(){
 let n=world[0];let m=materials[0];args[0]=(n+31u)/32u;args[1]=1u;args[2]=1u;args[3]=n;
 args[4]=(n+63u)/64u;args[5]=1u;args[6]=1u;args[7]=n;
 materialArgs[0]=(m+31u)/32u;materialArgs[1]=1u;materialArgs[2]=1u;materialArgs[3]=m;
 materialArgs[4]=(m+63u)/64u;materialArgs[5]=1u;materialArgs[6]=1u;materialArgs[7]=m;
}
`;
