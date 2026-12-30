import { core8WindLayout } from "../lighting/Core8GeometryProfile.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import {PipelineCompilationQueue,type PipelineCompilationPriority} from "../../gpu/PipelineCompilationQueue.js";
import type {GiSceneQuery} from "./GiSceneQuery.js";
import type {GiInlineShadowAlphaPartition} from "./GiInlineShadowAlphaBatch.js";

export interface GiInlineAlphaReplayPipelines {
  readonly initial:GPUComputePipeline;
  readonly resume:GPUComputePipeline;
  readonly core:GPUBindGroupLayout;
  readonly initialReplay:GPUBindGroupLayout;
  readonly resumeReplay:GPUBindGroupLayout;
  readonly steps:number;
  readonly partitioned:boolean;
  readonly withWpo:boolean;
  readonly partial:boolean;
}

/** Compact Core8 metadata leaves room for the shared Native request journal, even
 * when the original producer occupies every storage binding in its lean path. */
export async function compileGiInlineAlphaReplay(device:GPUDevice,label:string,g0:GPUBindGroupLayout,
  entryPoint:string,code:(resume:boolean,withWpo?:boolean)=>string,steps:number,partitioned=true,
  priority?:PipelineCompilationPriority,withWpo=false,partial=false):Promise<GiInlineAlphaReplayPipelines> {
  const C=GPUShaderStage.COMPUTE;
  const ro=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:"read-only-storage"}});
  const rw=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:"storage"}});
  const core=device.createBindGroupLayout({label:label+" Core8 geometry",entries:[
    ro(0),partial?rw(1):ro(1),ro(2),ro(3),{binding:4,visibility:C,buffer:{type:"uniform"}},...core8WindLayout(withWpo)
  ]});
  const initialReplay=device.createBindGroupLayout({label:label+" sparse initial",entries:[
    rw(0),rw(1),rw(3),...(partitioned?[{binding:4,visibility:C,buffer:{type:"uniform" as const,hasDynamicOffset:true,minBindingSize:16}}]:[])
  ]});
  const resumeReplay=device.createBindGroupLayout({label:label+" sparse resume",entries:[
    rw(0),{binding:1,visibility:C,buffer:{type:"uniform"}},ro(2),rw(3),rw(5)
  ]});
  const queue=PipelineCompilationQueue.forDevice(device);
  const make=(resume:boolean)=>{
    const stage=label+(resume?" exact resume":" initial");
    const module=device.createShaderModule({label:stage,code:giMissingLeafFeedbackWgsl(code(resume,withWpo),partial)});
    const layout=device.createPipelineLayout({label:stage,bindGroupLayouts:[g0,core,resume?resumeReplay:initialReplay]});
    return queue.run(()=>device.createComputePipelineAsync({label:stage,layout,compute:{module,entryPoint}}),stage,priority);
  };
  const [initial,resume]=await Promise.all([make(false),make(true)]);
  return {initial,resume,core,initialReplay,resumeReplay,steps,partitioned,withWpo,partial};
}

type Source=NonNullable<ReturnType<GiSceneQuery["resolveInlineShadowAlpha"]>>;
export interface GiInlineAlphaReplayPlan {
  encode(pass:GPUComputePassEncoder,g0:GPUBindGroup,g0Offsets?:readonly number[],direct?:{buffer:GPUBuffer;offset:number;gate?:{buffer:GPUBuffer;offset:number}}):void;
}

/** All iterations run before the consuming Shade dispatch. A sparse path can
 * encounter at most one new unknown per path query phase; that finite path
 * length (not an arbitrary count of retries) defines the replay count. */
export function prepareGiInlineAlphaReplay(device:GPUDevice,command:GPUCommandContext,query:GiSceneQuery,
  source:Source,p:GiInlineAlphaReplayPipelines,domain?:{capacity:number;counts:GPUBuffer;word:number}):GiInlineAlphaReplayPlan|null {
  const b=source.batch;
  if(query.hasWindGeometry!==p.withWpo||query.hasMissingSubtrees!==p.partial)return null;
  if(p.partitioned!==(domain!==undefined))throw new Error("Invalid exact alpha replay domain");
  const core=query.encodeInlineCore8ShadowGroup(command,p.core,{smoothNormals:false});
  if(core===null)return null;
  let part:GiInlineShadowAlphaPartition|undefined;
  if(domain!==undefined)part=b.partition(command,domain.capacity,64,1,domain.counts,domain.word);
  const journal=b.prepareReplayJournal(command,p.steps);
  const anyHitFrontier=b.prepareAnyHitFrontier(command,query);
  const initial=device.createBindGroup({layout:p.initialReplay,entries:[
    {binding:0,resource:{buffer:b.requests}},{binding:1,resource:{buffer:b.args}},{binding:3,resource:{buffer:journal}},
    ...(part!==undefined?[{binding:4,resource:{buffer:part.args,size:16}}]:[])
  ]});
  const resume=device.createBindGroup({layout:p.resumeReplay,entries:[
    {binding:0,resource:{buffer:b.requests}},{binding:1,resource:{buffer:b.args,size:16}},
    {binding:2,resource:{buffer:b.state}},{binding:3,resource:{buffer:journal}},{binding:5,resource:{buffer:b.replayNextCount}}
  ]});
  const encodeChunk=(pass:GPUComputePassEncoder,g0:GPUBindGroup,offsets:readonly number[],buffer:GPUBuffer,offset:number,gate?:{buffer:GPUBuffer;offset:number})=>{
    b.reset(command,pass,gate);
    pass.setPipeline(p.initial);pass.setBindGroup(0,g0,offsets);pass.setBindGroup(1,core);
    pass.setBindGroup(2,initial,part!==undefined?[offset]:[]);
    pass.dispatchWorkgroupsIndirect(buffer,offset);
    for(let phase=0;phase<p.steps;phase++) {
      if(!b.encode(command,pass,query,source.coverage.materials,source.feedback,gate,anyHitFrontier))throw new Error("Prepared Native alpha replay admission was lost");
      pass.setPipeline(p.resume);pass.setBindGroup(0,g0,offsets);pass.setBindGroup(1,core);pass.setBindGroup(2,resume);
      pass.dispatchWorkgroupsIndirect(b.args,0);
      b.advanceReplay(pass,gate);
    }
  };
  return {encode:(pass,g0,offsets=[],direct)=>{
    if(part!==undefined){
      part.encode(pass);
      for(let i=0;i<part.chunks;i++)encodeChunk(pass,g0,offsets,part.args,i*part.stride);
    }else{
      if(direct===undefined)throw new Error("Missing exact alpha direct domain");
      encodeChunk(pass,g0,offsets,direct.buffer,direct.offset,direct.gate);
    }
  }};
}
