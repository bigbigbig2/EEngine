import {GI_SCENE_RAY_BYTES,giCompactFactArenaLayout} from "../../shaders/gi/gi_scene_query.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import { giScreenProbeWorldTraceCwbvh8Wgsl } from "../../shaders/gi/gi_screen_probe.js";
import { giSurfaceCacheSplitCwbvh8TraceWgsl } from "../../shaders/gi/gi_surface_cache_cwbvh8.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

/** Same physical admission for both real GI source producers. A missing
 * optional policy is not a zero-byte policy. Explicit headroom and the
 * actual device binding limit remain authoritative. */
export interface GiSourcePrimaryScratchBudget {readonly ceiling:number;readonly currentBytes:number;readonly underPressure:boolean}
export function giSourcePrimaryScratchLayout(capacity:number,limits:Pick<GPUSupportedLimits,"minStorageBufferOffsetAlignment"|"maxBufferSize"|"maxStorageBufferBindingSize">,budget?:GiSourcePrimaryScratchBudget|null){
 const layout=giCompactFactArenaLayout(capacity,limits.minStorageBufferOffsetAlignment);
 const rayBytes=capacity*GI_SCENE_RAY_BYTES,bytes=rayBytes+layout.bytes;
 if(Math.max(rayBytes,layout.bytes)>Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize))return null;
 if(budget&&(budget.underPressure||budget.currentBytes+bytes>budget.ceiling))return null;
 return {layout,rayBytes,bytes};
}

/** Current primary query owner for GI. Existing native closest-hit facts are
 * written once in original-lane order; only follow-up visibility may requery. */
export type GiSourcePrimaryDomain="screen"|"world";
export interface GiSourcePrimaryPipelines {readonly follow:GPUComputePipeline;readonly g0:GPUBindGroupLayout;readonly core:GPUBindGroupLayout;readonly currentField:boolean;readonly deferredScreenMedium:boolean;readonly emptyResidual?:GPUBuffer}
type Task={ready:GiSourcePrimaryPipelines|null;failed:boolean};
const tasks=new WeakMap<GPUDevice,Map<string,Task>>();
const emptyRoutes=new WeakMap<GPUDevice,GPUBuffer>();
export function giPrimaryResidualDummy(device:GPUDevice):GPUBuffer{
 let buffer=emptyRoutes.get(device);
 if(!buffer){buffer=device.createBuffer({label:"GI original un-compacted domain",size:16,usage:GPUBufferUsage.STORAGE});emptyRoutes.set(device,buffer);}
 return buffer;
}
export function prepareGiSourcePrimaryPipelines(device:GPUDevice,domain:GiSourcePrimaryDomain,currentField=false,screenMedium=false):GiSourcePrimaryPipelines|null{
 const key=domain+(currentField?"/field":screenMedium?"/medium":"");
 let map=tasks.get(device);if(!map){map=new Map();tasks.set(device,map);}
 let task=map.get(key);if(task)return task.ready;
 task={ready:null,failed:false};map.set(key,task);
 const queue=PipelineCompilationQueue.forDevice(device);
 const C=GPUShaderStage.COMPUTE;
 const ro=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:"read-only-storage"}});
 const rw=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:"storage"}});
 const uniform=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:"uniform"}});
 const g0=device.createBindGroupLayout({label:"GI current primary follow-up "+domain,entries:[...(domain==="screen"?[ro(0),ro(1),rw(2),ro(3),uniform(4),rw(5),rw(7)] :[ro(0),ro(1),ro(2),rw(3),ro(4),uniform(5),rw(6),rw(8)]),...(currentField?[ro(9)]:[])]});
 const core=device.createBindGroupLayout({label:"GI current primary Core8 follow-up",entries:[ro(0),ro(1),ro(2),ro(3),uniform(4)]});
 const code=domain==="screen"?giScreenProbeWorldTraceCwbvh8Wgsl(null,false,false,true,"",false,currentField):giSurfaceCacheSplitCwbvh8TraceWgsl(null,false,true,"",currentField);
 const entry=domain==="screen"?"gi_screen_probe_world_trace_cwbvh8":"gi_sc_split_cwbvh8_trace";
 const followLayout=device.createPipelineLayout({bindGroupLayouts:[g0,core]});
 const owned=task;
 // One actual canonical closest traversal/query fact and its actual
 // follow-up visibility, with no intermediate ray conversion/standalone
 // primary PSO or second read/decode of our own raw fact.
 void queue.run(()=>device.createComputePipelineAsync({label:"GI canonical actual inline raw source "+domain,layout:followLayout,compute:{module:device.createShaderModule({code:giMissingLeafFeedbackWgsl(code,false)}),entryPoint:entry}}),"GI canonical actual inline raw source "+domain)
   .then(follow=>{const emptyResidual=currentField?giPrimaryResidualDummy(device):undefined;owned.ready={follow,g0,core,currentField,deferredScreenMedium:false,emptyResidual};},error=>{owned.failed=true;console.error("GI canonical primary compile failed "+key,error);});
 return null;
}
export function giSourcePrimaryReady(device:GPUDevice,command:GPUCommandContext,query:GiSceneQuery,domain:GiSourcePrimaryDomain,currentField=false,screenMedium=false):GiSourcePrimaryPipelines|null{
 if(!query.hasTriangleCache||query.hasWindGeometry||query.hasMissingSubtrees||query.hasAlphaTestedGeometry||!query.hasQualifiedZeroAlphaGeometry(command))return null;
 // Exact residual's own prefilled/standalone pipeline is independent of
 // ordinary current geometry admission. Keep it warm if needed, never
 // require it just to publish the actual current source facts.
 if(!query.compactFactTraceReady(false,false,true))void query.prepareCompactFactTrace(false,false,true).catch(()=>undefined);
 return prepareGiSourcePrimaryPipelines(device,domain,currentField,screenMedium);
}
