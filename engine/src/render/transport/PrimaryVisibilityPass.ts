import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import {
  PRIMARY_VISIBILITY_ALPHA_RESOLVE_WGSL,
  ENDPOINT_VISIBILITY_ALPHA_RESOLVE_WGSL,
  endpointVisibilityTraceWgsl,
  PRIMARY_VISIBILITY_WORKGROUP,
  primaryVisibilityTraceWgsl
} from "../../shaders/transport/primary_visibility_resolve.js";

interface Entry {
  readonly layouts:readonly GPUBindGroupLayout[];
  readonly ready:Promise<void>;
  pipeline?:GPUComputePipeline;
  failure?:unknown;
}
const programs=new WeakMap<GPUDevice,Map<string,Entry>>();
const COMPUTE=4;
const ALPHA_WANTED=65536;

function buffer(binding:number,type:GPUBufferBindingType,hasDynamicOffset=false,minBindingSize=16):GPUBindGroupLayoutEntry{
  return {binding,visibility:COMPUTE,buffer:{type,hasDynamicOffset,...(hasDynamicOffset?{minBindingSize}:{})}};
}
function layoutEntry(device:GPUDevice,key:string,entries:readonly GPUBindGroupLayoutEntry[][],source:()=>string):Entry{
  let variants=programs.get(device);
  if(!variants){variants=new Map();programs.set(device,variants);}
  const previous=variants.get(key);if(previous)return previous;
  const label="Transport/primary visibility/"+key;
  const code=source();
  const layouts=entries.map((group,i)=>device.createBindGroupLayout({label:label+"/g"+i,entries:group}));
  const entry:Entry={layouts,ready:Promise.resolve()};
  const ready=PipelineCompilationQueue.forDevice(device).run(
    ()=>device.createComputePipelineAsync({label,layout:device.createPipelineLayout({bindGroupLayouts:layouts}),
      compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),
    label,PipelineCompilationPriority.Material).then(p=>{entry.pipeline=p;},error=>{entry.failure=error;});
  Object.assign(entry,{ready});
  variants.set(key,entry);
  return entry;
}
function traceEntry(device:GPUDevice,alpha:boolean,withWpo:boolean,partial:boolean,endpoint=false,bankCount=1,directionChangingCasters=false):Entry{
  const group0:GPUBindGroupLayoutEntry[]=endpoint?[
    buffer(0,"storage"),buffer(1,"read-only-storage"),buffer(2,"read-only-storage")
  ]:[
    buffer(0,"storage"),buffer(1,"uniform"),buffer(2,"uniform"),
    {binding:3,visibility:COMPUTE,texture:{sampleType:"depth"}},
    {binding:4,visibility:COMPUTE,texture:{sampleType:"uint"}},
    buffer(5,"read-only-storage")
  ];
  if(alpha)group0.push(buffer(6,"storage"),buffer(7,"storage"),buffer(8,"uniform",true,32));
  const read=(binding:number)=>buffer(binding,"read-only-storage");
  const group1:GPUBindGroupLayoutEntry[]=[
    read(0),buffer(1,partial?"storage":"read-only-storage"),read(2),read(3),buffer(4,"uniform"),
    ...Array.from({length:bankCount-1},(_,i)=>read(14+i))
  ];
  if(withWpo)group1.push(buffer(11,"uniform"),
    {binding:12,visibility:COMPUTE,texture:{sampleType:"float"}},
    {binding:13,visibility:COMPUTE,sampler:{type:"filtering"}});
  return layoutEntry(device,`${endpoint?"endpoint":"primary"}/trace/${Number(alpha)}/${Number(withWpo)}/${Number(partial)}/${bankCount}/${Number(directionChangingCasters)}`,
    [group0,group1],()=>endpoint?endpointVisibilityTraceWgsl(alpha,withWpo,partial,bankCount,directionChangingCasters):primaryVisibilityTraceWgsl(alpha,withWpo,partial,bankCount,directionChangingCasters));
}
function resolveEntry(device:GPUDevice,endpoint=false):Entry{
  return layoutEntry(device,endpoint?"endpoint/alpha resolve":"primary/alpha resolve",[[buffer(0,"storage"),buffer(1,"read-only-storage"),
    buffer(2,"read-only-storage"),buffer(3,"uniform"),...(endpoint?[buffer(4,"read-only-storage")]:[])]],
    ()=>endpoint?ENDPOINT_VISIBILITY_ALPHA_RESOLVE_WGSL:PRIMARY_VISIBILITY_ALPHA_RESOLVE_WGSL);
}

/** Primary receiver visibility owner contains no persistent GPU resources:
 * the caller's compact output stays in place, world query owns exact geometry
 * and bounded Native alpha scratch, and only shared device PSOs are retained. */
export class PrimaryVisibilityPass {
  private stopped=false;
  constructor(private readonly device:GPUDevice){}

  prepare(snapshot:WorldSceneQuerySnapshot):boolean{return this.prepareDomain(snapshot,false);}
  prepareEndpoint(snapshot:WorldSceneQuerySnapshot):boolean{return this.prepareDomain(snapshot,true);}

  private prepareDomain(snapshot:WorldSceneQuerySnapshot,endpoint:boolean):boolean{
    const directionChangingCasters=snapshot.directionChangingTransparentCasters;
    const query=snapshot.transportVisibilityQuery;
    if(this.stopped||!query||!snapshot.epochsConsistent)return false;
    const hasTransparent=snapshot.hasTransparentCasters||query.hasTransparentShadowCasters;
    // Only the current source owner can establish that every actual caster
    // has no straight transmission atom. Never infer this from roughness
    // thresholds, approximate shadow optics summaries, or missing data.
    if(hasTransparent&&!directionChangingCasters)return false;
    const alpha=query.hasAlphaTestedShadowCasters;
    if(this.device.limits.maxStorageBuffersPerShaderStage<5+query.residentBankCount+2*Number(alpha)+Number(endpoint))return false;
    if(query.hasWindGeometry&&(!query.wpoAuxiliaryReady||query.windBindings(snapshot.command)===undefined))return false;
    const trace=traceEntry(this.device,alpha,query.hasWindGeometry,query.hasMissingSubtrees,endpoint,query.residentBankCount,hasTransparent&&directionChangingCasters);
    if(trace.failure!==undefined)throw trace.failure;
    const resolve=alpha?resolveEntry(this.device,endpoint):null;
    if(resolve?.failure!==undefined)throw resolve.failure;
    // Ask the scene owner to prepare bounded current material/coverage scratch
    // during readiness polling; never allocate a second owner or enlarge it to
    // the full image. If unavailable the receiver remains not renderable.
    const source=alpha?query.resolveInlineShadowAlpha(snapshot.command,ALPHA_WANTED):null;
    return trace.pipeline!==undefined&&(!alpha||(resolve?.pipeline!==undefined&&source!==null));
  }

  encode(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,
    demands:GPUBuffer,settings:GPUBuffer,shadingView:GPUBuffer,depthView:GPUTextureView,rt2View:GPUTextureView,
    lightsBuffer:GPUBuffer,width:number,height:number):boolean{
    const domain=width*height;
    if(!this.validDomain(domain,[[demands,16]]))return false;
    const base:GPUBindGroupEntry[]=[
      {binding:0,resource:{buffer:demands,size:domain*16}},
      {binding:1,resource:{buffer:settings}},{binding:2,resource:{buffer:shadingView}},
      {binding:3,resource:depthView},{binding:4,resource:rt2View},{binding:5,resource:{buffer:lightsBuffer}}
    ];
    return this.encodeDomain(command,snapshot,domain,base,demands);
  }

  encodeEndpoint(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,
    rays:GPUBuffer,states:GPUBuffer,result:GPUBuffer,count:number,actualDispatch?:Readonly<{buffer:GPUBuffer;offset:number}>):boolean {
    if(!this.validDomain(count,[[rays,48],[states,32],[result,16]]))return false;
    const base:GPUBindGroupEntry[]=[
      {binding:0,resource:{buffer:result,size:count*16}},
      {binding:1,resource:{buffer:states,size:count*32}},
      {binding:2,resource:{buffer:rays,size:count*48}}
    ];
    return this.encodeDomain(command,snapshot,count,base,result,states,actualDispatch);
  }

  private validDomain(count:number,buffers:readonly (readonly [GPUBuffer,number])[]):boolean{
    return Number.isSafeInteger(count)&&count>0&&buffers.every(([resource,stride])=>
      count*stride<=resource.size&&count*stride<=this.device.limits.maxStorageBufferBindingSize);
  }

  private encodeDomain(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,domain:number,
    base:GPUBindGroupEntry[],result:GPUBuffer,states?:GPUBuffer,actualDispatch?:Readonly<{buffer:GPUBuffer;offset:number}>):boolean{
    const directionChangingCasters=snapshot.directionChangingTransparentCasters;
    const endpoint=states!==undefined;
    if(snapshot.command!==command||command.closed||!this.prepareDomain(snapshot,endpoint))return false;
    const query=snapshot.transportVisibilityQuery!;
    const hasTransparent=snapshot.hasTransparentCasters||query.hasTransparentShadowCasters;
    const alpha=query.hasAlphaTestedShadowCasters;
    const trace=traceEntry(this.device,alpha,query.hasWindGeometry,query.hasMissingSubtrees,endpoint,query.residentBankCount,hasTransparent&&directionChangingCasters);
    const world=query.encodeInlineCore8ShadowGroup(command,trace.layouts[1]!,{smoothNormals:false,bankCount:query.residentBankCount});
    if(world===null)return false;
    const label=endpoint?"Transport/incident endpoint visibility":"Transport/primary selected visibility";
    if(!alpha){
      const local=this.device.createBindGroup({layout:trace.layouts[0]!,entries:base});
      const groups=Math.ceil(domain/PRIMARY_VISIBILITY_WORKGROUP),limit=this.device.limits.maxComputeWorkgroupsPerDimension;
      const x=Math.min(groups,limit),rows=Math.ceil(groups/x),y=Math.min(rows,limit),z=Math.ceil(rows/y);
      if(z>limit)return false;
      const pass=command.beginComputePass({label},411);
      pass.setPipeline(trace.pipeline!);pass.setBindGroup(0,local);pass.setBindGroup(1,world);
      if(actualDispatch){pass.dispatchWorkgroupsIndirect(actualDispatch.buffer,actualDispatch.offset);}else{pass.dispatchWorkgroups(x,y,z);}pass.end();
      return true;
    }
    const source=query.resolveInlineShadowAlpha(command,Math.min(domain,ALPHA_WANTED));
    if(source===null)return false;
    const batch=source.batch,resolve=resolveEntry(this.device,endpoint);
    const partition=batch.partition(command,domain,PRIMARY_VISIBILITY_WORKGROUP,1,actualDispatch?.buffer,actualDispatch?(actualDispatch.offset/4+3):0);
    source.coverage.materials.resetGatedDispatchArgs(command);
    const local=this.device.createBindGroup({layout:trace.layouts[0]!,entries:[...base,
      {binding:6,resource:{buffer:batch.requests}},{binding:7,resource:{buffer:batch.args}},
      {binding:8,resource:{buffer:partition.args,size:32}}]});
    const finish=this.device.createBindGroup({layout:resolve.layouts[0]!,entries:[
      {binding:0,resource:{buffer:result,size:domain*16}},{binding:1,resource:{buffer:batch.requests}},
      {binding:2,resource:{buffer:batch.state}},{binding:3,resource:{buffer:batch.args,size:16}},
      ...(states!==undefined?[{binding:4,resource:{buffer:states,size:domain*32}}]:[])]});
    const pass=command.beginComputePass({label:label+" + Native alpha"},411);
    partition.encode(pass);
    for(let chunk=0;chunk<partition.chunks;chunk++){
      const offset=chunk*partition.stride;
      batch.reset(command,pass);
      pass.setPipeline(trace.pipeline!);pass.setBindGroup(0,local,[offset]);pass.setBindGroup(1,world);
      pass.dispatchWorkgroupsIndirect(partition.args,offset);
      if(!batch.encode(command,pass,query,source.coverage.materials,source.feedback)){
        pass.end();throw new Error("EEngine transport unavailable: "+label+" Native alpha");
      }
      pass.setPipeline(resolve.pipeline!);pass.setBindGroup(0,finish);
      pass.dispatchWorkgroupsIndirect(batch.args,0);
    }
    pass.end();
    return true;
  }

  destroy():void{this.stopped=true;}
}
