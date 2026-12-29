/** Actual changed Transport shader factories only; compilation, not C or P. */
import * as m from "../../.test-dist/shaders/lighting/megalights_v2.js";
import * as d from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import * as g from "../../.test-dist/shaders/gi/gi_dynamic_local_shadow.js";
import * as f from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import * as fs from "../../.test-dist/shaders/gi/gi_forward_secondary.js";
import * as ev from "../../.test-dist/shaders/gi/gi_secondary_events.js";
import * as gi from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import * as gc from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";
import * as c from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import * as r from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import * as rHistorical from "./reference/reflection-legacy-hit-light.mjs";
import * as ri from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import * as riHistorical from "./reference/reflection-legacy-world.mjs";
import * as glass from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import * as gs from "../../.test-dist/shaders/lighting/glass_secondary_transport.js";
import * as sm from "../../.test-dist/shaders/gi/gi_secondary_medium_segment.js";
import { giSecondaryExteriorVacuumWgsl } from "../../.test-dist/shaders/gi/gi_secondary_medium_exterior.js";
import * as fog from "../../.test-dist/shaders/atmosphere/volumetric_fog.js";
import {nativeTransparencyDescriptor,NATIVE_OIT_SORT_WGSL} from "../../.test-dist/shaders/native/native_transparency.js";
import {nativeSurfaceMaterialGraph} from "../../.test-dist/shaders/native/native_surface.js";
import {AppearanceGraphBuilder} from "../../.test-dist/material/AppearanceGraph.js";
import {compileAppearanceGraph} from "../../.test-dist/material/AppearanceGraphCompiler.js";
import {lowerNativeMaterial} from "../../.test-dist/shaders/native/native_material.js";
import {environmentResolveWgsl} from "../../.test-dist/render/passes/EnvironmentResolvePass.js";
export async function runCoreTransportShadersGpu(device){
 const cases=[];const add=(name,fn)=>cases.push({name,fn});
 for (const medium of [false, true]) {
   for (const wpo of [false, true]) {
     add("Secondary/exterior/" + medium + "/" + wpo, () => giSecondaryExteriorVacuumWgsl(medium, wpo));
   }
 }
 add("Mega/det",()=>m.megaLightsV2DetDirectWgsl(true,true));add("Mega/raygen",()=>m.megaLightsV2StochRayGenWgsl(true));
 add("Mega/shade",()=>m.megaLightsV2ShadeLitStochWgsl(true,true,true));
 for(const flag of [false,true]){add("Mega/temporal/"+flag,()=>m.megaLightsV2TemporalAccumWgsl(flag));add("Mega/reblur/"+flag,()=>m.megaLightsV2ReblurLiteWgsl(flag));}
 const profile={physicalSun:true,sunShadows:true,globalIllumination:true,localLights:true,localShadows:true,hasRectAreaLights:true,ambientOcclusion:"vbao",reflections:"base"};
 add("Direct/full",()=>d.opaqueDeferredLocalLightWgsl(profile));add("Direct/env/GI",()=>d.opaqueDeferredEnvGiWgsl(profile));add("Direct/env/terms",()=>d.opaqueDeferredEnvGiWgsl({...profile,lightingTerms:true}));
 for(const domain of ["world","screen"])add("GI/dynamic/generate/"+domain,()=>g.giDynamicLocalGenerateWgsl(domain));
 add("GI/dynamic/trace",()=>g.giDynamicLocalTraceWgsl(true,true,true,false));
 add("GI/dynamic/alpha-enqueue",()=>g.GI_DYNAMIC_LOCAL_ALPHA_ENQUEUE_WGSL);add("GI/dynamic/alpha-resolve",()=>g.GI_DYNAMIC_LOCAL_ALPHA_RESOLVE_WGSL);add("GI/dynamic/reset",()=>g.GI_DYNAMIC_LOCAL_RESET_WGSL);
 add("GI/dynamic/cache-shade",()=>gc.giSurfaceCacheSplitShadeWgsl(true,true));add("GI/dynamic/screen-shade",()=>gi.giScreenProbeWorldShadeCwbvh8Wgsl(true,true));
 add("GI/source-height/attrs",()=>c.giCwbvh8ResolveAttributesWgsl(4,undefined,true,true));
 for(const height of [false,true]) for(const wpo of [false,true])add("Glass/exact raster seam attr/"+height+"/"+wpo,()=>c.giCwbvh8ResolveAttributesWgsl(4,undefined,wpo,height,true));
 for(const shadow of [false,true]) for(const contact of [false,true])add("Direct/fast/"+shadow+"/"+contact,()=>d.opaqueDeferredLocalLightFastWgsl(shadow,contact));
 add("Forward/publish",()=>f.GI_FORWARD_PUBLISH_WGSL);add("Forward/prepare",()=>f.GI_FORWARD_PREPARE_WGSL);add("Forward/generate",()=>f.GI_FORWARD_GENERATE_WGSL);
 add("Forward/direct/generate",()=>f.giForwardDirectGenerateWgsl());add("Forward/direct/merge",()=>f.GI_FORWARD_DIRECT_MERGE_WGSL);
 add("Forward/complete",()=>f.GI_FORWARD_COMPLETE_WGSL);
 add("Forward/current material clear",()=>f.GI_FORWARD_MATERIAL_CLEAR_WGSL);
 add("Forward/secondary seed",()=>fs.GI_FORWARD_SECONDARY_SEED_WGSL);add("Forward/secondary tail",()=>fs.GI_FORWARD_SECONDARY_TAIL_WGSL);
 for(const [physical,clouds] of [[false,false],[true,false],[true,true]])add("Forward/secondary direct/"+physical+"/"+clouds,()=>fs.giForwardSecondaryDirectWgsl(physical,clouds));
 for(const physical of [false,true])for(const sourceGrid of [false,true]){
   add("Forward/shade/"+physical+"/"+sourceGrid,()=>f.giForwardShadeWgsl(physical,sourceGrid));
   if(sourceGrid)for(const phase of ["primary","secondary"])add("Forward/shade/"+physical+"/"+phase,()=>f.giForwardShadeWgsl(physical,true,phase));
 }
 for(const [physical,clouds,grid,extended,dielectric,medium] of [[false,false,true,false,false,false],[true,false,true,true,false,false],[false,false,true,true,true,false],[true,true,true,true,true,true],[true,true,true,false,false,true]]){
   const key=[physical,clouds,grid,extended,dielectric,medium].map(Number).join("/");
   for(const continuation of [false,true]){add("Secondary/direct/"+key+"/"+continuation,()=>fs.giForwardSecondaryDirectWgsl(physical,clouds,continuation,true,extended,dielectric,medium));add("Secondary/seed/"+key+"/"+continuation,()=>fs.giForwardSecondarySeedWgsl(continuation,true,extended,dielectric,medium));add("Secondary/outgoing/"+key+"/"+continuation,()=>f.giForwardShadeWgsl(physical,grid,continuation?"generic-secondary":"generic-primary",dielectric,medium));}
   if(dielectric)add("Secondary/initial medium/"+key,()=>fs.giSecondaryMediumInitWgsl(medium));
 }
 add("Secondary/typed/reset",()=>ev.GI_SECONDARY_EVENT_RESET_WGSL);
 add("Secondary/typed/tail",()=>ev.GI_SECONDARY_EVENT_TAIL_WGSL);add("Secondary/typed/active-reset",()=>ev.GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL);for(const continuation of [false,true])add(`Secondary/typed/active-partition/${continuation}`,()=>ev.giSecondaryEventPartitionWgsl(continuation,true,true,true));
 // Representative real heterogeneous domains: ordinary+extension,
 // solid dielectric, and joint gas+solid. Not an expanded scene matrix.
 for(const [extended,dielectric,medium] of [[true,false,false],[true,true,false],[true,true,true]]){
   const key=[extended,dielectric,medium].map(Number).join("/");
   for(const continuation of [false,true]){
     add("Secondary/typed/partition/"+key+"/"+continuation,()=>ev.giSecondaryEventPartitionWgsl(continuation,dielectric,medium));
     for(const cls of ["ordinary","complex"]){
       add("Secondary/typed/direct/"+key+"/"+continuation+"/"+cls,()=>fs.giForwardSecondaryDirectWgsl(true,medium,continuation,true,extended,dielectric,medium,cls));
       add("Secondary/typed/seed/"+key+"/"+continuation+"/"+cls,()=>fs.giForwardSecondarySeedWgsl(continuation,true,extended,dielectric,medium,false,cls));
       if(continuation)add("Secondary/typed/outgoing/"+key+"/"+cls,()=>f.giForwardShadeWgsl(true,true,"generic-secondary",dielectric,medium,false,cls));
     }
   }
 }
 for(const [rgb,directional,dielectric] of [[false,false,false],[true,true,false],[true,true,true]])for(const primary of [false,true]){add("Secondary/medium/"+[rgb,directional,dielectric,primary].join("/"),()=>sm.secondaryMediumSegmentWgsl(rgb,directional,dielectric,primary));if(primary)add("Secondary/camera-medium/"+[rgb,directional,dielectric].join("/"),()=>sm.secondaryMediumSegmentWgsl(rgb,directional,dielectric,true,true));}
 add("Secondary/strict visibility",()=>g.giDynamicLocalTraceWgsl(true,true,true,false,true,true));add("Secondary/strict alpha enqueue",()=>g.giDynamicLocalAlphaEnqueueWgsl(true));add("Secondary/strict alpha resolve",()=>g.giDynamicLocalAlphaResolveWgsl(true,true));
 for(const [name,code] of Object.entries(gs))if(name.startsWith("GLASS_SECONDARY_")&&typeof code==="string")add("Glass/current/"+name,()=>code);
 add("Refl/current actual rays",()=>r.reflExactTransportSeedWgsl());
 add("Refl/certified current solid-sensitive primary spawn",()=>r.reflExactTransportSeedWgsl(true));
 for(const [air,medium,rgb,directional] of [[false,false,false,false],[true,false,false,false],[true,true,true,true]])add("Refl/current actual outgoing/"+[air,medium,rgb,directional].join("/"),()=>ri.reflShadeExactTransportWgsl(air,medium,rgb,directional));
 add("Refl/height-attrs",()=>rHistorical.reflCwbvhResolveAttrsWgsl(4,true,true));add("Refl/direct",()=>rHistorical.reflCwbvhDirectEvalWgsl());add("Refl/direct/exact",()=>rHistorical.reflCwbvhDirectEvalWgsl(true));add("Refl/mirror",()=>rHistorical.reflCwbvhMirrorBounceWgsl(null,"legacy",true));
 for(const rgb of [false,true]){
   add("Fog/inject/"+rgb,()=>fog.volumetricFogInjectScatterWgsl(true,true,false,false,true,true,true,false,rgb));
   add("Fog/integrate/"+rgb,()=>fog.volumetricFogIntegrateWgsl(rgb));
   add("Environment/fog/"+rgb,()=>environmentResolveWgsl(true,true,true,false,true,false,true,rgb));
   add("Glass/resolve/"+rgb,()=>glass.solidGlassRefractionWgsl(true,true,false,true,true,rgb));
   add("Refl/shade/"+rgb,()=>riHistorical.reflShadeWorldCwbvhWgsl(true,true,true,rgb));
   add("Fog/directional/local/"+rgb,()=>fog.volumetricFogInjectScatterWgsl(true,true,false,false,true,true,true,false,rgb,true));
   add("Fog/directional/GI/"+rgb,()=>fog.volumetricFogInjectScatterWgsl(true,true,false,true,false,false,false,false,rgb,true));
   add("Glass/directional/"+rgb,()=>glass.solidGlassRefractionWgsl(true,true,false,true,true,rgb,true));
   add("Refl/directional/trace/"+rgb,()=>ri.reflTraceHizGeomWgsl(true,true,rgb,true));
   add("Refl/directional/world/"+rgb,()=>riHistorical.reflShadeWorldCwbvhWgsl(true,true,true,rgb,true));
   add("Refl/directional/world/exact/"+rgb,()=>riHistorical.reflShadeWorldCwbvhWgsl(true,true,true,rgb,true,true));
   add("Refl/world/exact/"+rgb,()=>riHistorical.reflShadeWorldCwbvhWgsl(true,true,true,rgb,false,true));
   add("Refl/directional/SDF/"+rgb,()=>riHistorical.reflShadeWorldSdfWgsl(true,true,true,rgb,true));
 }
 add("Fog/directional/alpha",()=>fog.volumetricFogResolveAlphaWgsl(true));
 add("OIT/actual list sort",()=>NATIVE_OIT_SORT_WGSL);
 const builder=new AppearanceGraphBuilder();builder.output("alpha",builder.parameter("alpha",.5));builder.output("baseColor",builder.constant([.5,.2,.1]));builder.output("roughness",builder.constant(.38));
 const compiled=compileAppearanceGraph(builder.build());
 for(const unlit of [true,false]){
   const program=lowerNativeMaterial(nativeSurfaceMaterialGraph(compiled,unlit,true));
   add("NativeGlass/current actual identity/"+unlit,()=>nativeTransparencyDescriptor(program,[],{unlit,physical:true,fog:true,fogRgbExtinction:true,vsmFilter:"point",layers:"refractive",bankCount:4}).source);
   for(const layers of ["shade","separate"]){
     for(const mode of unlit?[undefined]:[undefined,"capture","compose"]){
       add("NativeTransparent/"+unlit+"/"+layers+"/"+(mode??"ordinary"),()=>nativeTransparencyDescriptor(program,[],{unlit,physical:true,fog:true,fogRgbExtinction:true,vsmFilter:"point",layers,receiverMode:mode,bankCount:4}).source);
     }
   }
 }
 const results=[];
 for(const {name,fn} of cases){try{
   const source=fn(),mod=device.createShaderModule({label:"Transport/"+name,code:source}),info=await mod.getCompilationInfo();
   results.push({name,bytes:source.length,errors:info.messages.filter(m=>m.type==="error").map(m=>({line:m.lineNum,column:m.linePos,message:m.message}))});
 }catch(e){results.push({name,errors:[{message:String(e)}]});}}
 const failures=results.filter(r=>r.errors.length),report={passed:results.length-failures.length,total:results.length,results,failures};
 console.log("CORE_TRANSPORT_SHADERS "+JSON.stringify(report));if(failures.length)throw Error("CORE_TRANSPORT_SHADER_FAILURES "+JSON.stringify(failures));return report;
}
