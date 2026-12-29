import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import type {ResourceAccounting} from "../../gpu/ResourceAccounting.js";
import {GpuBindGroupCache} from "../../gpu/GpuBindGroupResourceCache.js";
import {PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import {GI_DYN_LOCAL_REQ_BYTES,GI_DYN_LOCAL_RESULT_BYTES,GI_DYNAMIC_LOCAL_RESET_WGSL,giDynamicLocalAlphaEnqueueWgsl,giDynamicLocalAlphaResolveWgsl,giDynamicLocalGenerateWgsl,giDynamicLocalTraceWgsl} from "../../shaders/gi/gi_dynamic_local_shadow.js";
import {giInlineShadowAlphaPartitionWgsl} from "../../shaders/gi/gi_inline_shadow_alpha.js";
import type {GiLightGridResources} from "./GiLightGrid.js";
import type {GiSceneQuery} from "./GiSceneQuery.js";
import {GiGpuOwner} from "./GiGpuOwner.js";

type Profile={transmissive:boolean;alphaOmm:boolean;withWpo:boolean;partial:boolean;alpha:boolean};
type Pipelines={reset:GPUComputePipeline;world:GPUComputePipeline;screen:GPUComputePipeline;trace:GPUComputePipeline;alphaEnqueue:GPUComputePipeline|null;alphaResolve:GPUComputePipeline|null;partition:GPUComputePipeline|null};
const cache=new WeakMap<GPUDevice,Map<string,Promise<Pipelines>>>();
export function giDynamicLocalProfile(query:GiSceneQuery):Profile{
 return {transmissive:query.hasTransparentShadowCasters,alphaOmm:query.hasAlphaOmmShadowCasters,withWpo:query.hasWindGeometry,partial:query.hasMissingSubtrees,alpha:query.hasAlphaTestedGeometry};
}
export function giDynamicLocalProfileKey(p:Profile):string{return [p.transmissive,p.alphaOmm,p.withWpo,p.partial,p.alpha].join("/");}
/** Canonical legacy exact-query group: auto layouts drop unused optional
 * resources, but the query publisher always binds the complete profile. */
export function giDynamicLocalQueryLayout(device:GPUDevice,withWpo=false,partial=false):GPUBindGroupLayout{
 const C=GPUShaderStage.COMPUTE;
 return device.createBindGroupLayout({label:"GI exact local query profile",entries:[
  ...Array.from({length:11},(_,binding):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:binding===9?"uniform":binding===1&&partial?"storage":"read-only-storage"}})),
  ...(withWpo?[
   {binding:11,visibility:C,buffer:{type:"uniform"}},
   {binding:12,visibility:C,buffer:{type:"uniform"}},
   {binding:13,visibility:C,texture:{sampleType:"float"}},
   {binding:14,visibility:C,sampler:{type:"filtering"}}
  ] as GPUBindGroupLayoutEntry[]:[])
 ]});
}
function compile(device:GPUDevice,profile:Profile,forwardAperture:boolean,strictStraight:boolean):Promise<Pipelines>{
 let map=cache.get(device);if(!map){map=new Map();cache.set(device,map);}
 const key=giDynamicLocalProfileKey(profile)+`/${forwardAperture}/${strictStraight}`;let task=map.get(key);
 if(!task){
  const traceGroup=device.createBindGroupLayout({label:"GI dynamic local trace requests",entries:[
   {binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}},
   {binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}},
   {binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:"uniform"}}
  ]});
  const traceLayout=device.createPipelineLayout({bindGroupLayouts:[traceGroup,giDynamicLocalQueryLayout(device,profile.withWpo,profile.partial)]});
  const run=(label:string,code:string,layout:GPUAutoLayoutMode|GPUPipelineLayout="auto")=>PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout,compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label);
  task=Promise.all([
   run("GI dynamic local reset",GI_DYNAMIC_LOCAL_RESET_WGSL),
   run("GI dynamic local world generate",giDynamicLocalGenerateWgsl("world")),
   run("GI dynamic local screen generate",giDynamicLocalGenerateWgsl("screen")),
   run("GI dynamic local current exact visibility",giDynamicLocalTraceWgsl(profile.transmissive,profile.alphaOmm,profile.withWpo,profile.partial,forwardAperture,strictStraight),traceLayout),
   profile.alpha?run("GI dynamic local native alpha enqueue",giDynamicLocalAlphaEnqueueWgsl(strictStraight)):Promise.resolve(null),
   profile.alpha?run("GI dynamic local native alpha resolve",giDynamicLocalAlphaResolveWgsl(forwardAperture,strictStraight)):Promise.resolve(null),
   profile.alpha?run("GI dynamic local partition",giInlineShadowAlphaPartitionWgsl(Math.max(16,device.limits.minUniformBufferOffsetAlignment)/4)):Promise.resolve(null)
  ]).then(([reset,world,screen,trace,alphaEnqueue,alphaResolve,partition])=>({reset,world,screen,trace,alphaEnqueue,alphaResolve,partition}));
  map.set(key,task);const tasks=map;void task.catch(()=>tasks.delete(key));
 }
 return task;
}
export interface GiDynamicLocalPlan {readonly results:GPUBuffer;encode(pass:GPUComputePassEncoder,forceReset?:boolean):void}
/** One scene-owned scratch is reused by world and screen consumers, only on
 * actual dynamic receivers with an active shadow-casting local source. Every
 * generated request is traced before its owning shade, no additional submit. */
export class GiDynamicLocalShadow extends GiGpuOwner{
 readonly results:GPUBuffer;
 private readonly requests:GPUBuffer;
 private readonly args:GPUBuffer;
 get diagnosticResources(){return {requests:this.requests,results:this.results,args:this.args};}
 /** Opt-in capture hook; never read or allocate any diagnostic in ordinary execution.
  * Called after actual same-pass resolve and before shared batch reuse. */
 diagnosticAlphaReplay?: (command:GPUCommandContext,pass:GPUComputePassEncoder,evidence:{
  readonly admitted:boolean;readonly reason:string;readonly partition:number;
  readonly localArgs:GPUBuffer;readonly localRequests:GPUBuffer;readonly localResults:GPUBuffer;
  readonly alphaArgs?:GPUBuffer;readonly alphaRequests?:GPUBuffer;readonly alphaState?:GPUBuffer;readonly frontierReceipt?:GPUBuffer;
 })=>void;
 private readonly resetGroup:GPUBindGroup;
 private readonly traceGroup:GPUBindGroup;
 private readonly queryLayout:GPUBindGroupLayout;
 // Actual command resource groups: same layouts and exact binding/ranges.
 private readonly groups:GpuBindGroupCache;
 private readonly layouts=new WeakMap<GPUComputePipeline,Map<number,GPUBindGroupLayout>>();
 private bindingCommand:GPUCommandContext|null=null;
 private readonly partitionConfigs:GPUBuffer[]=[];
 private readonly commandConfigs=new Map<string,GPUBuffer>();
 private commandEvidence:{commandId:number;bindingRequests:number;partitionConfigUploads:number}|null=null;
 get lastCommandEvidence(){return this.commandEvidence;}
 private bindingGroup(pipe:GPUComputePipeline,index:number,entries:GPUBindGroupEntry[]):GPUBindGroup{
   let layouts=this.layouts.get(pipe);if(!layouts){layouts=new Map();this.layouts.set(pipe,layouts);}
   let layout=layouts.get(index);if(!layout){layout=pipe.getBindGroupLayout(index);layouts.set(index,layout);}
   if(this.commandEvidence)this.commandEvidence.bindingRequests++;
   return this.groups.create(this.device,{layout,entries});
 }
 private beginBindings(command:GPUCommandContext):void{
   if(this.bindingCommand===command)return;
   this.bindingCommand=command;this.groups.clear();this.commandConfigs.clear();
   this.commandEvidence={commandId:command.id,bindingRequests:0,partitionConfigUploads:0};
   const release=()=>{if(this.bindingCommand===command){this.groups.clear();this.commandConfigs.clear();this.bindingCommand=null;}};
   command.onFinished.addOne(release);command.onAborted.addOne(()=>{release();if(this.commandEvidence?.commandId===command.id)this.commandEvidence=null;});
 }
 /** Distinct actual configs in one command own immutable storage ranges.
  * Repeated same shape across waves reuses both storage and staged upload. */
 private preparePartitionConfig(command:GPUCommandContext,capacity:number,cap:number,chunks:number,stride:number):GPUBuffer|null{
   const key=capacity+"/"+cap+"/"+chunks+"/"+stride;
   const previous=this.commandConfigs.get(key);if(previous)return previous;
   const index=this.commandConfigs.size;let target=this.partitionConfigs[index];
   if(!target){
     if(this.byteLength+2*stride>this.maximumBytes)return null;
     target=this.allocate("actual dynamic source partition config",2*stride,GPUBufferUsage.COPY_DST|GPUBufferUsage.UNIFORM);this.partitionConfigs.push(target);
   }
   const data=new Uint32Array(2*stride/4);data.set([capacity,cap,64,3]);data.set([this.device.limits.maxComputeWorkgroupsPerDimension,chunks,0,0],stride/4);
   const stage=command.allocateStagingSlice(data,4,65536);command.copyBufferToBuffer(stage.buffer,stage.offset,target,0,data.byteLength);
   this.commandConfigs.set(key,target);if(this.commandEvidence)this.commandEvidence.partitionConfigUploads++;
   return target;
 }
 static allocationBytes(device: GPUDevice, capacity: number): number {
   // One request + result per lane, actual count, and two aligned argument
   // banks with space for the two partition configuration records.
   const stride = Math.max(16, device.limits.minUniformBufferOffsetAlignment);
   return capacity * (GI_DYN_LOCAL_REQ_BYTES + GI_DYN_LOCAL_RESULT_BYTES) +
     16 + 2 * (Math.ceil(capacity / 64) + 2) * stride;
 }
 private partitionArgs:GPUBuffer|null=null;
 private constructor(device:GPUDevice,readonly capacity:number,readonly profileKey:string,private readonly p:Pipelines,accounting?:ResourceAccounting){
  super(device,"GI/dynamic local exact visibility",GiDynamicLocalShadow.allocationBytes(device, capacity),accounting);
  this.groups=new GpuBindGroupCache(Math.max(16,Math.ceil(capacity/64)+8));
  try{
   this.requests=this.allocate("compact actual source sample segments",capacity*GI_DYN_LOCAL_REQ_BYTES,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
   this.results=this.allocate("primary current receiver incident",capacity*GI_DYN_LOCAL_RESULT_BYTES,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
   this.args=this.allocate("actual positive samples",16,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_SRC);
   this.resetGroup=device.createBindGroup({layout:p.reset.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.args}}]});
   this.traceGroup=device.createBindGroup({layout:p.trace.getBindGroupLayout(0),entries:[this.requests,this.results,this.args].map((buffer,binding)=>({binding,resource:{buffer}}))});
   this.queryLayout=p.trace.getBindGroupLayout(1);
  }catch(e){this.destroy();throw e;}
 }
 static async create(device:GPUDevice,capacity:number,query:GiSceneQuery,accounting?:ResourceAccounting,forwardAperture=false,strictStraight=false){
  if(!Number.isSafeInteger(capacity)||capacity<1||capacity*GI_DYN_LOCAL_REQ_BYTES>device.limits.maxStorageBufferBindingSize||
    capacity*GI_DYN_LOCAL_REQ_BYTES>device.limits.maxBufferSize)throw new RangeError("GI dynamic local actual ray domain exceeds device");
  const profile=giDynamicLocalProfile(query);
  return new GiDynamicLocalShadow(device,capacity,giDynamicLocalProfileKey(profile),await compile(device,profile,forwardAperture,strictStraight),accounting);
 }
 /** Scratch extent changes preserve the exact current immutable visibility PSOs.
  * The owner must charge both allocations until the old physical fence. */
 cloneCapacity(capacity:number,accounting?:ResourceAccounting):GiDynamicLocalShadow {
  if(!this.valid||!Number.isSafeInteger(capacity)||capacity<1||capacity*GI_DYN_LOCAL_REQ_BYTES>Math.min(this.device.limits.maxBufferSize,this.device.limits.maxStorageBufferBindingSize))throw new RangeError("invalid current local visibility resize");
  return new GiDynamicLocalShadow(this.device,capacity,this.profileKey,this.p,accounting);
 }
 prepare(command:GPUCommandContext,input:{domain:"world"|"screen";query:GiSceneQuery;primary:GPUBuffer;hits:GPUBuffer;counts:GPUBuffer;
  lightGrid:GiLightGridResources;dispatch:GPUBuffer;dispatchOffset:number;capacity:number}):GiDynamicLocalPlan|null{
  const {primary,hits,counts,lightGrid}=input;
  return this.prepareCustom(command,{...input,
   generate:input.domain==="world"?this.p.world:this.p.screen,
   entries:(requests,results,args)=>[primary,hits,counts,requests,results,args,lightGrid.uniform,lightGrid.records,lightGrid.gridData].map((buffer,binding)=>({binding,resource:{buffer}}))
  });
 }
 /** Independent receiver generator, same compact exact visibility and MASK
  * continuation. Each request owns one destination; generator must initialize
  * all actually consumed destinations and compensate its true source PDF. */
 prepareCustom(command:GPUCommandContext,input:{query:GiSceneQuery;capacity:number;dispatch:GPUBuffer;dispatchOffset:number;generate:GPUComputePipeline;entries:(requests:GPUBuffer,results:GPUBuffer,args:GPUBuffer)=>GPUBindGroupEntry[];extraGroups?:(pipeline:GPUComputePipeline)=>readonly GPUBindGroup[];
  /** Mutually exclusive actual receiver classes write the same destination
   * domain and append to ONE visibility request stream. No per-class clear,
   * query or resolve. Existing one-generator consumers are unchanged. */
  /** Joint frontier reset may already have initialized the one shared count. */
  countResetByFrontier?:boolean;
  additionalGenerators?:readonly {dispatch:GPUBuffer;dispatchOffset:number;generate:GPUComputePipeline;entries:(requests:GPUBuffer,results:GPUBuffer,args:GPUBuffer)=>GPUBindGroupEntry[];extraGroups?:(pipeline:GPUComputePipeline)=>readonly GPUBindGroup[]}[]
 }):GiDynamicLocalPlan|null{
  const {query}=input;
  if(!this.valid||input.capacity>this.capacity||input.capacity<1||this.profileKey!==giDynamicLocalProfileKey(giDynamicLocalProfile(query)))return null;
  const world=query.encodeInlineShadowGroup(command,this.queryLayout);
  if(world===null)return null;
  this.observe(command);this.beginBindings(command);
  const generators=[input,...(input.additionalGenerators??[])].map(g=>({
   pipeline:g.generate,dispatch:g.dispatch,offset:g.dispatchOffset,
   group:this.bindingGroup(g.generate,0,g.entries(this.requests,this.results,this.args)),
   extraGroups:g.extraGroups?.(g.generate)??[]
  }));
  const alpha=query.hasAlphaTestedGeometry?query.resolveInlineShadowAlpha(command,input.capacity):null;
  if(alpha!==null)alpha.coverage.materials.resetGatedDispatchArgs(command);
  const anyHitFrontier=alpha?.batch.prepareAnyHitFrontier(command,query)??false;
  // Own tiny partition args/config: primary replay and this secondary
  // continuation may be prepared before either executes. Reusing the
  // primary batch's mutable partition config would overwrite its domain.
  let part:{args:GPUBuffer;stride:number;chunks:number;encode(pass:GPUComputePassEncoder,forceReset?:boolean):void}|null=null;
  if(alpha&&this.p.partition&&this.p.alphaEnqueue&&this.p.alphaResolve){
   const stride=Math.max(16,this.device.limits.minUniformBufferOffsetAlignment);
   const cap=Math.floor(alpha.batch.capacity/64)*64;
   if(cap<64)return null;
   const chunks=Math.ceil(input.capacity/cap),bytes=chunks*stride;
   const config=this.preparePartitionConfig(command,input.capacity,cap,chunks,stride);if(!config)return null;
   if(this.partitionArgs===null||this.partitionArgs.size<bytes){
    if(this.byteLength+bytes>this.maximumBytes)return null;
    if(this.partitionArgs!==null)this.deferRelease([this.partitionArgs]);
    this.partitionArgs=this.allocate("dynamic local partition args",bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_SRC);
   }
   const args=this.partitionArgs;
   const pipe=this.p.partition;
   const group=this.bindingGroup(pipe,0,[
    {binding:0,resource:{buffer:this.args}},{binding:1,resource:{buffer:args,size:bytes}},
    {binding:2,resource:{buffer:config,size:16}},{binding:3,resource:{buffer:config,offset:stride,size:16}}
   ]);
   part={args,stride,chunks,encode:pass=>{pass.setPipeline(pipe);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(chunks/64));}};
  }
  const enqueues:GPUBindGroup[]=[];
  let resolve:GPUBindGroup|null=null;
  if(part&&alpha&&this.p.alphaEnqueue&&this.p.alphaResolve){
   for(let i=0;i<part.chunks;i++)enqueues.push(this.bindingGroup(this.p.alphaEnqueue,0,[
    {binding:0,resource:{buffer:this.requests}},{binding:1,resource:{buffer:alpha.batch.requests}},
    {binding:2,resource:{buffer:alpha.batch.args}},{binding:3,resource:{buffer:part.args,offset:i*part.stride,size:16}},
    {binding:4,resource:{buffer:this.args,size:16}}
   ]));
   resolve=this.bindingGroup(this.p.alphaResolve,0,[
    {binding:0,resource:{buffer:this.requests}},{binding:1,resource:{buffer:this.results}},
    {binding:2,resource:{buffer:alpha.batch.requests}},{binding:3,resource:{buffer:alpha.batch.state}},
    {binding:4,resource:{buffer:alpha.batch.args,size:16}}
   ]);
  }
  return {results:this.results,encode:(pass,forceReset=false)=>{
   if(forceReset||!input.countResetByFrontier){pass.setPipeline(this.p.reset);pass.setBindGroup(0,this.resetGroup);pass.dispatchWorkgroups(1);}
   for(const g of generators){pass.setPipeline(g.pipeline);pass.setBindGroup(0,g.group);for(let i=0;i<g.extraGroups.length;i++)pass.setBindGroup(i+1,g.extraGroups[i]!);pass.dispatchWorkgroupsIndirect(g.dispatch,g.offset);}
   pass.setPipeline(this.p.trace);pass.setBindGroup(0,this.traceGroup);pass.setBindGroup(1,world);pass.dispatchWorkgroupsIndirect(this.args,0);
   if(part&&alpha&&resolve&&this.p.alphaEnqueue&&this.p.alphaResolve){
    part.encode(pass);
    for(let i=0;i<part.chunks;i++){
     alpha.batch.reset(command,pass);
     pass.setPipeline(this.p.alphaEnqueue);pass.setBindGroup(0,enqueues[i]!);pass.dispatchWorkgroupsIndirect(part.args,i*part.stride);
     if(!alpha.batch.encode(command,pass,query,alpha.coverage.materials,alpha.feedback,undefined,anyHitFrontier))throw new Error("Prepared exact dynamic local alpha batch unavailable");
     pass.setPipeline(this.p.alphaResolve);pass.setBindGroup(0,resolve);pass.dispatchWorkgroupsIndirect(alpha.batch.args,0);
     this.diagnosticAlphaReplay?.(command,pass,{admitted:true,reason:"actual replay encoded",partition:i,
       localArgs:this.args,localRequests:this.requests,localResults:this.results,
       alphaArgs:alpha.batch.args,alphaRequests:alpha.batch.requests,alphaState:alpha.batch.state,frontierReceipt:anyHitFrontier?(alpha.batch.diagnosticFrontierReceipt??undefined):undefined});
    }
   }else if(this.diagnosticAlphaReplay){
    this.diagnosticAlphaReplay(command,pass,{admitted:false,
     reason:!query.hasAlphaTestedGeometry?"no geometry alpha flag":alpha===null?"same-command alpha coverage/batch unavailable":"alpha partition/pipeline unavailable",
     partition:-1,localArgs:this.args,localRequests:this.requests,localResults:this.results});
   }
  }};
 }
}
