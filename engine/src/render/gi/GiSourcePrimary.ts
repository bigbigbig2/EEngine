import { GI_SCENE_RAY_WGSL } from "../../shaders/gi/gi_scene_query.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import { giCurrentLightingFieldWgsl } from "../../shaders/gi/gi_current_lighting_field.js";
import { giScreenProbeWorldTraceCwbvh8Wgsl } from "../../shaders/gi/gi_screen_probe.js";
import { giSurfaceCacheSplitCwbvh8TraceWgsl } from "../../shaders/gi/gi_surface_cache_cwbvh8.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

/** Current primary query owner for GI. Existing native closest-hit facts are
 * written once in original-lane order; only follow-up visibility may requery. */
export type GiSourcePrimaryDomain="screen"|"world";
export interface GiSourcePrimaryPipelines {readonly rays:GPUComputePipeline;readonly follow:GPUComputePipeline;readonly g0:GPUBindGroupLayout;readonly core:GPUBindGroupLayout;readonly currentField:boolean}
type Task={ready:GiSourcePrimaryPipelines|null;failed:boolean};
const tasks=new WeakMap<GPUDevice,Map<string,Task>>();
function rayConversion(domain:GiSourcePrimaryDomain):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}
struct OriginalRay {origin:vec3f,owner:u32,direction:vec3f,last:f32}
@group(0) @binding(0) var<storage,read> src:array<OriginalRay>;
@group(0) @binding(1) var<storage,read> count:array<u32>;
@group(0) @binding(2) var<storage,read_write> rays:array<GiSceneRay>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&rays){return;}
 var r:GiSceneRay;
 if i<count[0]&&i<arrayLength(&src){
  let s=src[i];
  if ${domain==="world"?"(s.owner&3u)==0u":"true"}{
   r=GiSceneRay(vec4f(s.origin,0.004),vec4f(s.direction,${domain==="world"?"s.last":"512.0"}),vec4u(4u,11u,bitcast<u32>(-1.0),0u));
  }
 }
 rays[i]=r;
}
`;}
export function prepareGiSourcePrimaryPipelines(device:GPUDevice,domain:GiSourcePrimaryDomain,currentField=false):GiSourcePrimaryPipelines|null{
 const key=domain+(currentField?"/field":"");
 let map=tasks.get(device);if(!map){map=new Map();tasks.set(device,map);}
 let task=map.get(key);if(task)return task.ready;
 task={ready:null,failed:false};map.set(key,task);
 const queue=PipelineCompilationQueue.forDevice(device);
 const C=GPUShaderStage.COMPUTE;
 const ro=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:"read-only-storage"}});
 const rw=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:"storage"}});
 const uniform=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:"uniform"}});
 const g0=device.createBindGroupLayout({label:"GI current primary follow-up "+domain,entries:domain==="screen"?[ro(0),ro(1),rw(2),ro(3),uniform(4),ro(5),...(currentField?[ro(6)]:[])] :[ro(0),ro(1),ro(2),rw(3),ro(4),uniform(5),ro(6),...(currentField?[ro(7)]:[])]});
 const core=device.createBindGroupLayout({label:"GI current primary Core8 follow-up",entries:[ro(0),ro(1),ro(2),ro(3),uniform(4)]});
 const code=domain==="screen"?giScreenProbeWorldTraceCwbvh8Wgsl(null,false,false,true,currentField?"@group(0) @binding(6) var<storage,read> gi_screen_current_field:array<u32>;\n"+giCurrentLightingFieldWgsl("gi_screen_current_field"):""):giSurfaceCacheSplitCwbvh8TraceWgsl(null,false,true,currentField?"@group(0) @binding(7) var<storage,read> gi_world_current_field:array<u32>;\n"+giCurrentLightingFieldWgsl("gi_world_current_field"):"");
 const entry=domain==="screen"?"gi_screen_probe_world_trace_cwbvh8":"gi_sc_split_cwbvh8_trace";
 const followLayout=device.createPipelineLayout({bindGroupLayouts:[g0,core]});
 const owned=task;
 void Promise.all([
   queue.run(()=>device.createComputePipelineAsync({label:"GI canonical original rays "+domain,layout:"auto",compute:{module:device.createShaderModule({code:rayConversion(domain)}),entryPoint:"main"}}),"GI canonical original rays "+domain),
   queue.run(()=>device.createComputePipelineAsync({label:"GI cached canonical first query follow-up "+domain,layout:followLayout,compute:{module:device.createShaderModule({code:giMissingLeafFeedbackWgsl(code,false)}),entryPoint:entry}}),"GI cached canonical first query follow-up "+domain)
 ]).then(([rays,follow])=>{owned.ready={rays,follow,g0,core,currentField};},()=>{owned.failed=true;});
 return null;
}
export function giSourcePrimaryReady(device:GPUDevice,command:GPUCommandContext,query:GiSceneQuery,domain:GiSourcePrimaryDomain,currentField=false):GiSourcePrimaryPipelines|null{
 if(!query.hasTriangleCache||query.hasWindGeometry||query.hasMissingSubtrees||query.hasAlphaTestedGeometry||!query.hasQualifiedZeroAlphaGeometry(command))return null;
 const firstReady=query.compactFactTraceReady(false,false);
 const prefillReady=query.compactFactTraceReady(false,false,true);
 if(!firstReady)void query.prepareCompactFactTrace(false,false);
 if(!prefillReady)void query.prepareCompactFactTrace(false,false,true);
 if(!firstReady||!prefillReady||!query.compactSourceFactReady(false))return null;
 return prepareGiSourcePrimaryPipelines(device,domain,currentField);
}
export function encodeGiSourcePrimary(command:GPUCommandContext,query:GiSceneQuery,p:GiSourcePrimaryPipelines,src:GPUBuffer,count:GPUBuffer,rays:GPUBuffer,facts:GPUBuffer,capacity:number,dispatch:GPUBuffer):void{
 const pass=command.beginComputePass({label:"GI canonical primary ray conversion"},326);
 const device=query.device;
 pass.setPipeline(p.rays);
 pass.setBindGroup(0,device.createBindGroup({layout:p.rays.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:src}},{binding:1,resource:{buffer:count}},{binding:2,resource:{buffer:rays}}]}));
 pass.dispatchWorkgroupsIndirect(dispatch,0);pass.end();
 // Same production canonical query used by actual Native common transport;
 // do not resolve attributes yet. No second original closest traversal.
 query.encode(command,rays,facts,capacity,0,0,undefined,dispatch,0,0,undefined,false,undefined,false,false,false,undefined,undefined,true);
}
