import type {GraphicsContext} from "../../gpu/GraphicsContext.js";
import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import {PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import {GiGpuOwner} from "./GiGpuOwner.js";
import type {GiSceneQuery} from "./GiSceneQuery.js";
import type {GiBroadUncertainRiskResources} from "./GiBroadUncertainRisk.js";
import {GI_CURRENT_RISK_PROJECTION_WGSL} from "../../shaders/gi/gi_current_risk_projection.js";

export function giCurrentRiskProjectionPlan(sourceCount:number,topBytes:number):{leafLimit:number;nodeCount:number;bytes:number;maskWords:number;maskBytes:number;allocationBytes:number}|null{
 if(!Number.isSafeInteger(sourceCount)||sourceCount<0||!Number.isSafeInteger(topBytes)||topBytes<64||topBytes%64!==0)return null;
 const leafLimit=topBytes/64,nodeCount=leafLimit*2,maskWords=Math.max(1,Math.ceil(sourceCount/32));
 if(sourceCount>leafLimit||(leafLimit&(leafLimit-1))!==0||leafLimit>262144)return null;
 const bytes=16+nodeCount*32,maskBytes=Math.max(16,maskWords*8);
 return {leafLimit,nodeCount,bytes,maskWords,maskBytes,allocationBytes:bytes+maskBytes+16};
}
/** Metadata uses real immutable query asset keys, not camera visibility.
 * A missing identity certifies no ordinary geometry: it is represented as
 * an actual risk leaf and resolved only by the exact path if intersected. */
export function giCurrentRiskSourceMasks(count:number,keys:Uint32Array|undefined,missing:ReadonlySet<string>|null,hasMissing:boolean,dynamic?:Uint32Array):Uint32Array{
 const words=Math.max(1,Math.ceil(count/32)),result=new Uint32Array(words*2);
 if(hasMissing)for(let i=0;i<count;i++){
  if(!missing||!keys||keys.length<(i+1)*3||missing.has(keys[i*3]+":"+keys[i*3+1]+":"+keys[i*3+2]))result[i>>>5]!|=1<<(i&31);
 }
 if(dynamic)result.set(dynamic.subarray(0,words),words);
 return result;
}
/** The exact query already owns and updates the real GPU TLAS. Ordinary
 * broad visibility and local optical competitors share one compact readonly
 * projection of that tree. No duplicate CPU spatial index. */
export class GiCurrentRiskProjection extends GiGpuOwner{
 private readonly packet:GPUBuffer;private readonly masks:GPUBuffer;private readonly params:GPUBuffer;
 private readonly groupCache=new WeakMap<GiSceneQuery,{project:GPUBindGroup;mark:GPUBindGroup}>();
 private lastCommand:GPUCommandContext|null=null;private lastLease=0;
 private projectedSource:{query:GiSceneQuery;lease:number;revision:number;mask:Uint32Array}|null=null;
 get reusedCurrentPacket(){return this.reused;}
 private reused=false;
 private constructor(graphics:GraphicsContext,readonly topBytes:number,readonly capacity:number,
   readonly project:GPUComputePipeline,readonly mark:GPUComputePipeline){
  const plan=giCurrentRiskProjectionPlan(capacity,topBytes)!;
  super(graphics.device,"GI current TLAS interval support",plan.allocationBytes,graphics.resource_accounting);
  this.packet=this.allocate("current shared risk/competitor tree",plan.bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
  this.masks=this.allocate("actual missing/dynamic mask",plan.maskBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
  this.params=this.allocate("current lease and top heap",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 }
 static async create(graphics:GraphicsContext,topBytes:number,capacity:number):Promise<GiCurrentRiskProjection|null>{
  const d=graphics.device,plan=giCurrentRiskProjectionPlan(capacity,topBytes);
  if(!plan||plan.bytes>Math.min(d.limits.maxBufferSize,d.limits.maxStorageBufferBindingSize)||
    d.limits.maxStorageBuffersPerShaderStage<5)return null;
  if(graphics.vram_governor.transportAvailableBytes<plan.allocationBytes){
   graphics.vram_governor.reclaimForAdmission(plan.allocationBytes);
  }
  if(graphics.vram_governor.transportAvailableBytes<plan.allocationBytes)return null;
  const module=d.createShaderModule({label:"GI actual current TLAS interval support",code:GI_CURRENT_RISK_PROJECTION_WGSL});
  const q=PipelineCompilationQueue.forDevice(d);
  const [project,mark]=await Promise.all([
   q.run(()=>d.createComputePipelineAsync({label:"GI current TLAS risk projection",layout:"auto",compute:{module,entryPoint:"project"}}),"GI current TLAS risk projection"),
   q.run(()=>d.createComputePipelineAsync({label:"GI current TLAS risk ancestry",layout:"auto",compute:{module,entryPoint:"mark"}}),"GI current TLAS risk ancestry")
  ]);
  // The same pressure-aware growth window is authoritative here. A tiny
  // reuse/competitor projection is not excluded by a scene-wide boolean
  // when its whole real byte cost fits; recheck after lazy compilation.
  if(graphics.vram_governor.transportAvailableBytes<plan.allocationBytes){
   graphics.vram_governor.reclaimForAdmission(plan.allocationBytes);
  }
  if(graphics.vram_governor.transportAvailableBytes<plan.allocationBytes)return null;
  return new GiCurrentRiskProjection(graphics,topBytes,capacity,project,mark);
 }
 encode(command:GPUCommandContext,query:GiSceneQuery,lease:number,dynamic:Uint32Array,sourceRevision:number):GiBroadUncertainRiskResources|null{
  const source=query.instanceSource,resources=query.topLevelCandidates;
  const plan=giCurrentRiskProjectionPlan(source.count,resources.top.size);
  if(!this.valid||command.closed||!query.valid||!query.leasesValid||!plan||
   resources.top.size!==this.topBytes||source.count>this.capacity||lease<=0||lease>0xffffffff)return null;
  const publication={buffer:this.packet,size:plan.bytes,lease,commandId:command.id};
  if(this.lastCommand===command&&this.lastLease===lease)return publication;
  const mask=giCurrentRiskSourceMasks(source.count,source.geometryKeys,query.sceneSurfaceMissingAssets,query.hasMissingSubtrees,dynamic);
  const prior=this.projectedSource;
  if(prior&&prior.query===query&&prior.lease===lease&&prior.revision===sourceRevision&&
    prior.mask.length===mask.length&&prior.mask.every((w,i)=>w===mask[i])){
    this.lastCommand=command;this.lastLease=lease;this.reused=true;
    this.observe(command);query.observe(command);return publication;
  }
  this.reused=false;
  // Actual query transform/refit commands are already ordered before our
  // immutable projection; the query itself is still the only geometry owner.
  query.ensureTopLevelBuilt(command);
  const p=Uint32Array.of(plan.leafLimit,source.count,lease,plan.maskWords);
  for(const [data,target] of [[mask,this.masks],[p,this.params]] as const){
   const staged=command.allocateStagingSlice(data,4,65536);
   command.copyBufferToBuffer(staged.buffer,staged.offset,target,0,data.byteLength);
  }
  let groups=this.groupCache.get(query);
  if(!groups){
   const entry=(binding:number,buffer:GPUBuffer)=>({binding,resource:{buffer}});
   groups={project:this.device.createBindGroup({layout:this.project.getBindGroupLayout(0),entries:[
     entry(0,resources.top),entry(1,source.sourceSnapshot),entry(2,resources.transforms),
     entry(3,this.masks),entry(4,this.params),entry(5,this.packet)
   ]}),mark:this.device.createBindGroup({layout:this.mark.getBindGroupLayout(0),entries:[entry(1,source.sourceSnapshot),entry(4,this.params),entry(5,this.packet)]})};
   this.groupCache.set(query,groups);
  }
  const pass=command.beginComputePass({label:"GI actual TLAS interval projection",},326);
  pass.setPipeline(this.project);pass.setBindGroup(0,groups.project);pass.dispatchWorkgroups(Math.ceil(plan.nodeCount/64));
  pass.setPipeline(this.mark);pass.setBindGroup(0,groups.mark);pass.dispatchWorkgroups(Math.ceil(plan.leafLimit/64));pass.end();
  this.lastCommand=command;this.lastLease=lease;
  const version={query,lease,revision:sourceRevision,mask};this.projectedSource=version;
  const revoke=()=>{if(this.projectedSource===version)this.projectedSource=null;};
  command.observeSubmission({submitted:fence=>{void fence.catch(revoke);},aborted:revoke,failed:revoke});
  this.observe(command);query.observe(command);
  return publication;
 }
}
