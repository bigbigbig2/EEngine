import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import {PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import type {GiSceneQuery} from "./GiSceneQuery.js";
import {giSecondaryExteriorVacuumWgsl} from "../../shaders/gi/gi_secondary_medium_exterior.js";

type Task={pipeline:GPUComputePipeline|null;promise:Promise<GPUComputePipeline>};
const profiles=new WeakMap<GPUDevice,Map<string,Task>>();
export function prepareSecondaryExteriorVacuum(device:GPUDevice,medium:boolean,withWpo:boolean):Task{
 let byKey=profiles.get(device);if(!byKey){byKey=new Map();profiles.set(device,byKey);}
 const key=`${medium}/${withWpo}`;let task=byKey.get(key);
 if(!task){const label="Secondary exact exterior vacuum";const pending:Task={pipeline:null,promise:PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code:giSecondaryExteriorVacuumWgsl(medium,withWpo)}),entryPoint:"main"}}),label)};
 pending.promise.then(p=>pending.pipeline=p,()=>{if(byKey!.get(key)===pending)byKey!.delete(key);});byKey.set(key,pending);task=pending;}
 return task;
}
/** Actual source identity is checked by caller's frozen WorldSceneQuery
 * receipt. No replacement geometry/query or scratch copy; only paths that
 * were unknown after the existing bounds initializer are touched. */
export function encodeSecondaryExteriorVacuum(command:GPUCommandContext,query:GiSceneQuery,medium:boolean,
 paths:GPUBuffer,origins:GPUBuffer,bounds:GPUBuffer,boundsSize:number,args:GPUBuffer,wave:GPUBuffer):boolean{
 if(command.closed||!query.valid||!query.leasesValid||query.hasMissingSubtrees||
   !query.shadowInlineReady||(query.hasWindGeometry&&(!query.wpoAuxiliaryReady||query.windBindings(command)===undefined)))return false;
 const pipe=prepareSecondaryExteriorVacuum(command.device,medium,query.hasWindGeometry).pipeline;if(!pipe)return false;
 const core=query.encodeInlineCore8ShadowGroup(command,pipe.getBindGroupLayout(1),{smoothNormals:false});if(!core)return false;
 const group=command.device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[
  {binding:0,resource:{buffer:paths}},{binding:1,resource:{buffer:origins}},{binding:2,resource:{buffer:bounds,size:boundsSize}},
  {binding:3,resource:{buffer:args,size:16}},{binding:4,resource:{buffer:wave}}
 ]});
 const pass=command.beginComputePass({label:"Secondary exact exterior vacuum witness"},400);pass.setPipeline(pipe);pass.setBindGroup(0,group);pass.setBindGroup(1,core);pass.dispatchWorkgroupsIndirect(args,0);pass.end();return true;
}
