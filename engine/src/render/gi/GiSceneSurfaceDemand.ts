import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import type {ResourceAccounting} from "../../gpu/ResourceAccounting.js";
import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
import {PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import {GiGpuOwner} from "./GiGpuOwner.js";
import type {GiSceneQuery} from "./GiSceneQuery.js";
import {
 GI_SCENE_SURFACE_DEMAND_ARGS_WGSL,GI_SCENE_SURFACE_SAMPLE_BYTES,
 GI_SCENE_SURFACE_STATIC_REJECT_FLAGS,GI_SCENE_SURFACE_DYNAMIC_REJECT_FLAGS,GI_SCENE_SURFACE_REPROJECT_WGSL,GI_SCENE_SURFACE_TASK_WORDS,
 giSceneSurfaceDemandWgsl
} from "../../shaders/gi/gi_scene_surface_demand.js";

export interface GiSceneSurfaceDemandResources {
 readonly samples:GPUBuffer;
 /** Dispatch x/y/z and actual compact valid count at word 3. */
 readonly args:GPUBuffer;
 readonly capacity:number;
 /** Actual regenerated static sample stratum, not a frame or a lighting tick. */
 readonly staticRevision?:number;
 /** Actual output, valid tasks, summed admitted cell weight, selected cells,
  * undersampled tasks, capped weight tasks, unexpected overflow,
  * static triangles with bounded traversal or unrepresentable cell coverage. */
 readonly receipt:GPUBuffer;
 readonly dynamicSamples?:GPUBuffer;
 readonly dynamicArgs?:GPUBuffer;
 readonly dynamicCapacity?:number;
}
const key=(product:number,generation:number,asset:number)=>product+":"+generation+":"+asset;
/** Cold join from immutable query rows and actual compact current instance
 * membership. All eligible instances of each asset retain their own source
 * ordinal. No camera visibility prefix and no instances x all-clusters scan. */
export function giSceneSurfaceTaskRows(rows:Uint32Array,geometryKeys:Uint32Array,flags:Uint32Array,count:number,dynamicMask?:Uint32Array,attached=false):Uint32Array {
 if(rows.length%8!==0||geometryKeys.length<count*3||flags.length<count)throw new RangeError("Invalid GI scene surface source membership");
 const byAsset=new Map<string,number[]>();
 for(let i=0;i<rows.length;i+=8){
  if(rows[i+6]!<1||rows[i+6]!>128||rows[i+4]===0xffffffff||rows[i+7]===0xffffffff)continue;
  const k=key(rows[i]!,rows[i+1]!,rows[i+3]!);let r=byAsset.get(k);
  if(!r){r=[];byAsset.set(k,r);}r.push(i);
 }
 const tasks:number[]=[];
 for(let o=0;o<count;o++){
  const flag=flags[o]!;
  const moving=(flag&(GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster))!==0||
    (dynamicMask!==undefined&&((dynamicMask[o>>>5]??0)&(1<<(o&31)))!==0);
  if((flag&GPU_INSTANCE_FLAGS.Active)===0||(flag&(attached?GI_SCENE_SURFACE_DYNAMIC_REJECT_FLAGS:GI_SCENE_SURFACE_STATIC_REJECT_FLAGS))!==0||moving!==attached)continue;
  const found=byAsset.get(key(geometryKeys[o*3]!,geometryKeys[o*3+1]!,geometryKeys[o*3+2]!));
  if(!found)continue;
  for(const i of found)tasks.push(o,rows[i+4]!,rows[i+5]!,rows[i+6]!,rows[i]!,rows[i+1]!,rows[i+2]!,rows[i+3]!,rows[i+7]!,attached?flag&GPU_INSTANCE_FLAGS.DoubleSided:0,0,0);
 }
 return Uint32Array.from(tasks);
}
/** Source-side membership can change notifications without changing actual retained
 * task rows. Compare exact words, never a hash or source count. */
export function sameSceneSurfaceTasks(a:Uint32Array|null,b:Uint32Array):boolean{
 return a!==null&&a.length===b.length&&a.every((v,i)=>v===b[i]);
}
export function giDynamicSurfaceMembership(geometryKeys:Uint32Array,flags:Uint32Array,count:number,mask?:Uint32Array):Uint32Array{
 const active:number[]=[];
 for(let o=0;o<count;o++){
  const f=flags[o]!;
  if((f&GPU_INSTANCE_FLAGS.Active)===0||(f&GI_SCENE_SURFACE_DYNAMIC_REJECT_FLAGS)!==0||
    ((f&(GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster))===0&&((mask?.[o>>>5]??0)&(1<<(o&31)))===0))continue;
  active.push(o,geometryKeys[o*3]!,geometryKeys[o*3+1]!,geometryKeys[o*3+2]!,f&GPU_INSTANCE_FLAGS.DoubleSided);
 }
 return Uint32Array.from(active);
}
const MAX_SURFACE_CAPACITY=65536;
const anchor=(v:readonly[number,number,number])=>v.map(x=>Math.floor(x/4)).join("/");
/** Current exact retained geometry -> persistent broad surface footprint demand.
 * Owns no second radiance cache or material solver. Source revision supplied
 * by GiRenderer derives from true static changed ordinals and lease epoch.
 * Stable source/LOD reuses the actual previously produced GPU sample buffer;
 * deterministic chart cells are not replaced by random periodic births. Actual count,
 * not capacity, drives the existing Surface Cache demand admission. */
export class GiSceneSurfaceDemand extends GiGpuOwner {
 readonly samples:GPUBuffer;
 readonly args:GPUBuffer;
 readonly receipt:GPUBuffer;
 private readonly tasks:GPUBuffer;
 private readonly weights:GPUBuffer;
 private readonly params:GPUBuffer;
 private readonly publication:GiSceneSurfaceDemandResources;
 private plan:Uint32Array|null=null;
 private planQuery:GiSceneQuery|null=null;
 private planRevision=-1;
 private geometryRevision=-1;
 private uploadedPlan:Uint32Array|null=null;
 private uploadedBatch=-1;
 private generatedKey:string|null=null;
 private generatedCardBuffer:GPUBuffer|null=null;
 private generatedPlan:Uint32Array|null=null;
 private generatedFrame=-1;
 private staticPublicationSerial=0;
 private phase=0;
 private dynamicPlan:Uint32Array|null=null;
 private dynamicMembership:Uint32Array|null=null;
 private dynamicQuery:GiSceneQuery|null=null;
 private attachedPlan:Uint32Array|null=null;
 private attachedBatch=-1;
 private readonly dynamicCapacity:number;
 private dynamicResources:{attachedSamples:GPUBuffer;dynamicSamples:GPUBuffer;dynamicTasks:GPUBuffer;dynamicWeights:GPUBuffer;dynamicReceipt:GPUBuffer;dynamicArgs:GPUBuffer;dynamicParams:GPUBuffer}|null=null;
 private dynamicPipelines:{weighAttached:GPUComputePipeline;emitAttached:GPUComputePipeline;reproject:GPUComputePipeline}|null=null;
 private dynamicPrepare:Promise<void>|null=null;
 private dynamicPrepareFailed=false;
 private dynamicFrame=-1;
 private dynamicPhase=0;
 static allocationBytes(capacity=32768):number{return capacity*(GI_SCENE_SURFACE_SAMPLE_BYTES+GI_SCENE_SURFACE_TASK_WORDS*4+4)+128;}
 static dynamicAllocationBytes(capacity=32768):number{return Math.min(capacity,8192)*(GI_SCENE_SURFACE_SAMPLE_BYTES*2+GI_SCENE_SURFACE_TASK_WORDS*4+4)+128;}
 private constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly bankCount:number,readonly capacity:number,
   private readonly weigh:GPUComputePipeline|null,private readonly emit:GPUComputePipeline|null,private readonly finalize:GPUComputePipeline) {
  super(device,"GI/scene surface footprint demand",GiSceneSurfaceDemand.allocationBytes(capacity)+GiSceneSurfaceDemand.dynamicAllocationBytes(capacity),accounting);
  const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
  this.samples=this.allocate("actual source footprint samples",capacity*GI_SCENE_SURFACE_SAMPLE_BYTES,storage);
  this.tasks=this.allocate("actual static instance-cluster tasks",capacity*GI_SCENE_SURFACE_TASK_WORDS*4,storage);
  this.weights=this.allocate("current source cell weights",capacity*4,storage);
  this.receipt=this.allocate("actual source cell admission receipt",32,storage|GPUBufferUsage.COPY_SRC);
  this.args=this.allocate("actual footprint dispatch",16,storage|GPUBufferUsage.INDIRECT);
  this.params=this.allocate("current source/camera stratum",32,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
  this.dynamicCapacity=Math.min(capacity,8192);
  this.publication=Object.freeze({samples:this.samples,args:this.args,receipt:this.receipt,capacity});
 }
 static async create(device:GPUDevice,accounting:ResourceAccounting|undefined,bankCount:number,capacity=32768):Promise<GiSceneSurfaceDemand|null>{
  if(!Number.isSafeInteger(capacity)||capacity<1||capacity>MAX_SURFACE_CAPACITY||capacity>device.limits.maxComputeWorkgroupsPerDimension||
    !Number.isInteger(bankCount)||bankCount<1||bankCount>4||device.limits.maxStorageBuffersPerShaderStage<bankCount+6||
    capacity*GI_SCENE_SURFACE_SAMPLE_BYTES>Math.min(device.limits.maxBufferSize,device.limits.maxStorageBufferBindingSize))return null;
  const queue=PipelineCompilationQueue.forDevice(device);
  const pipe=(label:string,code:string)=>queue.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label);
  const canStatic=device.limits.maxStorageBuffersPerShaderStage>=bankCount+7;
  const [weigh,emit,finish]=await Promise.all([canStatic?pipe("GI actual source card cell demand",giSceneSurfaceDemandWgsl(bankCount,false)):null,canStatic?pipe("GI actual source card coverage",giSceneSurfaceDemandWgsl(bankCount,true)):null,pipe("GI actual surface demand args",GI_SCENE_SURFACE_DEMAND_ARGS_WGSL)]);
  return new GiSceneSurfaceDemand(device,accounting,bankCount,capacity,weigh,emit,finish);
 }
 encode(command:GPUCommandContext,query:GiSceneQuery,camera:readonly[number,number,number],sourceRevision:number,frameIndex:number,packedDynamicMask?:Uint32Array,geometryRevision=sourceRevision,allowDynamicAllocation=false,cards?:{buffer:GPUBuffer;offset:number;size:number;revision:number}):GiSceneSurfaceDemandResources|null {
  if(!this.valid||command.closed||!query.valid||!query.leasesValid||query.residentBankCount!==this.bankCount||
    !Number.isSafeInteger(sourceRevision)||!Number.isSafeInteger(geometryRevision)||!Number.isSafeInteger(frameIndex)||!camera.every(Number.isFinite))return null;
  const source=query.instanceSource,geometry=query.geometryAttributeResources;
  if(!geometry||!source.geometryKeys||!source.instanceFlags)return null;
  if(this.planQuery!==query||this.planRevision!==sourceRevision||this.plan===null){
    const rows=query.sceneSurfaceRows;if(!rows)return null;
    const next=giSceneSurfaceTaskRows(rows,source.geometryKeys,source.instanceFlags,source.count,packedDynamicMask);
    if(this.planQuery!==query||!sameSceneSurfaceTasks(this.plan,next)){
      this.plan=next;this.phase=0;this.generatedKey=null;
    }
    this.planQuery=query;this.planRevision=sourceRevision;
    // A failed transaction cannot leave its candidate task membership cached.
    const invalidatePlan=()=>{if(this.planRevision===sourceRevision){this.planRevision=-1;this.geometryRevision=-1;this.generatedPlan=null;this.generatedKey=null;this.uploadedPlan=null;this.attachedPlan=null;}};
    command.observeSubmission({submitted:f=>{void f.catch(invalidatePlan);},aborted:invalidatePlan,failed:invalidatePlan});
  }
  const membership=giDynamicSurfaceMembership(source.geometryKeys,source.instanceFlags,source.count,packedDynamicMask);
  if(this.dynamicQuery!==query||!sameSceneSurfaceTasks(this.dynamicMembership,membership)){
    const rows=query.sceneSurfaceRows;if(!rows)return null;
    this.dynamicPlan=giSceneSurfaceTaskRows(rows,source.geometryKeys,source.instanceFlags,source.count,packedDynamicMask,true);
    this.dynamicMembership=membership;this.dynamicQuery=query;this.attachedPlan=null;this.dynamicPhase=0;
    const invalidate=()=>{if(this.dynamicMembership===membership){this.dynamicMembership=null;this.attachedPlan=null;}};
    command.observeSubmission({submitted:f=>{void f.catch(invalidate);},aborted:invalidate,failed:invalidate});
  }
  if(this.geometryRevision!==geometryRevision){this.geometryRevision=geometryRevision;this.generatedKey=null;}
  const publication=this.encodeDynamic(command,query,frameIndex,geometry,allowDynamicAllocation);
  const plan=this.plan!;
  const usable=this.weigh!==null&&this.emit!==null&&cards!==undefined&&Number.isSafeInteger(cards.revision)&&cards.offset%this.device.limits.minStorageBufferOffsetAlignment===0&&cards.size>=64&&cards.size%64===0&&cards.size<=this.device.limits.maxStorageBufferBindingSize&&cards.offset>=0&&cards.offset+cards.size<=cards.buffer.size;
  if(!usable){
   const key="no-current-descriptors";
   if(this.generatedKey!==key){
    command.clearBuffer(this.receipt);command.clearBuffer(this.args);this.generatedKey=key;this.generatedCardBuffer=null;this.generatedPlan=null;this.staticPublicationSerial++;
    const invalidate=()=>{if(this.generatedKey===key)this.generatedKey=null;};
    command.observeSubmission({submitted:f=>{void f.catch(invalidate);},aborted:invalidate,failed:invalidate});
   }
   this.observe(command);query.observe(command);return {...publication,staticRevision:this.staticPublicationSerial};
  }
  const currentKey=anchor(camera)+":"+cards.revision+":"+cards.offset+":"+cards.size;
  const batches=Math.max(1,Math.ceil(plan.length/(GI_SCENE_SURFACE_TASK_WORDS*this.capacity)));
  // A larger-than-capacity task domain progresses one actual task window per
  // frame; a stable ordinary chart never rotates random strata. Undersampled
  // cells remain explicit demand for the current-frame source owner.
  const rotate=batches>1&&this.generatedFrame!==frameIndex;
  if(this.generatedPlan===plan&&this.generatedKey===currentKey&&!rotate&&this.generatedCardBuffer===cards.buffer){this.observe(command);query.observe(command);return {...publication,staticRevision:this.staticPublicationSerial};}
  if(this.generatedPlan===plan&&rotate)this.phase++;
  const phase=this.phase;
  const batch=phase%batches,first=batch*this.capacity*GI_SCENE_SURFACE_TASK_WORDS;
  const current=plan.subarray(first,Math.min(plan.length,first+this.capacity*GI_SCENE_SURFACE_TASK_WORDS));
  const taskCount=current.length/GI_SCENE_SURFACE_TASK_WORDS;
  if(taskCount>0&&(this.uploadedPlan!==plan||this.uploadedBatch!==batch)){
    // GPUCommandContext staging copy is ordered against all prior readers;
    // never write reused GPU data asynchronously from queue.writeBuffer.
    const staged=command.allocateStagingSlice(current,4,65536);
    command.copyBufferToBuffer(staged.buffer,staged.offset,this.tasks,0,current.byteLength);
    this.uploadedPlan=plan;this.uploadedBatch=batch;
    const invalidateUpload=()=>{if(this.uploadedPlan===plan&&this.uploadedBatch===batch){this.uploadedPlan=null;this.uploadedBatch=-1;}};
    command.observeSubmission({submitted:f=>{void f.catch(invalidateUpload);},aborted:invalidateUpload,failed:invalidateUpload});
  }
  const params=new ArrayBuffer(32),f=new Float32Array(params),u=new Uint32Array(params);
  f.set([camera[0],camera[1],camera[2],0]);u.set([taskCount,this.capacity,0,query.addressEpoch],4);
  const staging=command.allocateStagingSlice(u,4,65536);
  command.copyBufferToBuffer(staging.buffer,staging.offset,this.params,0,32);
  command.clearBuffer(this.receipt);command.clearBuffer(this.weights);
  const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const group=(pipe:GPUComputePipeline,emit:boolean)=>this.device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[
   ...geometry.banks.map((buf,i)=>b(i,buf)),b(4,geometry.directories),b(5,geometry.sourceSnapshot),b(6,this.tasks),b(7,this.receipt),b(8,this.weights),b(9,this.params),...(emit?[b(10,this.samples)]:[]),{binding:11,resource:{buffer:cards.buffer,offset:cards.offset,size:cards.size}}]});
  const pass=command.beginComputePass({label:"GI current scene static surface footprint"},326);
  if(taskCount>0){
   pass.setPipeline(this.weigh!);pass.setBindGroup(0,group(this.weigh!,false));pass.dispatchWorkgroups(taskCount);
   pass.setPipeline(this.emit!);pass.setBindGroup(0,group(this.emit!,true));pass.dispatchWorkgroups(taskCount);
  }
  pass.setPipeline(this.finalize);pass.setBindGroup(0,this.device.createBindGroup({layout:this.finalize.getBindGroupLayout(0),entries:[b(0,this.receipt),b(1,this.args),{binding:2,resource:{buffer:this.params,offset:0,size:32}}]}));
  pass.dispatchWorkgroups(1);pass.end();
  this.generatedPlan=plan;this.generatedKey=currentKey;this.generatedCardBuffer=cards.buffer;this.generatedFrame=frameIndex;this.staticPublicationSerial++;
  const invalidate=()=>{if(this.generatedPlan===plan&&this.generatedFrame===frameIndex){this.generatedKey=null;this.generatedPlan=null;}};
  command.observeSubmission({submitted:fence=>{void fence.catch(invalidate);},aborted:invalidate,failed:invalidate});
  this.observe(command);query.observe(command);
  return {...publication,staticRevision:this.staticPublicationSerial};
 }
 private prepareDynamic():void{
  if(this.dynamicPipelines||this.dynamicPrepare||this.dynamicPrepareFailed||!this.valid)return;
  const queue=PipelineCompilationQueue.forDevice(this.device);
  const pipe=(label:string,code:string)=>queue.run(()=>this.device.createComputePipelineAsync({label,layout:"auto",compute:{module:this.device.createShaderModule({label,code}),entryPoint:"main"}}),label);
  const pending=Promise.all([pipe("GI local attachment area",giSceneSurfaceDemandWgsl(this.bankCount,false,true)),pipe("GI local attachment strata",giSceneSurfaceDemandWgsl(this.bankCount,true,true)),pipe("GI current attachment reprojection",GI_SCENE_SURFACE_REPROJECT_WGSL)])
   .then(([weighAttached,emitAttached,reproject])=>{if(this.valid)this.dynamicPipelines={weighAttached,emitAttached,reproject};})
   .catch(()=>{this.dynamicPrepareFailed=true;}).finally(()=>{if(this.dynamicPrepare===pending)this.dynamicPrepare=null;});
  this.dynamicPrepare=pending;
 }
 private allocateDynamic():boolean{
  if(this.dynamicResources)return true;
  const cap=this.dynamicCapacity,storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
  const created:GPUBuffer[]=[];
  const alloc=(label:string,bytes:number,usage:number)=>{const b=this.allocate(label,bytes,usage);created.push(b);return b;};
  try{
   this.dynamicResources={
    attachedSamples:alloc("local retained dynamic attachments",cap*GI_SCENE_SURFACE_SAMPLE_BYTES,storage),
    dynamicSamples:alloc("current reprojected dynamic footprints",cap*GI_SCENE_SURFACE_SAMPLE_BYTES,storage),
    dynamicTasks:alloc("actual dynamic instance-cluster tasks",cap*GI_SCENE_SURFACE_TASK_WORDS*4,storage),
    dynamicWeights:alloc("local attachment area weights",cap*4,storage),
    dynamicReceipt:alloc("dynamic attachment receipt",32,storage),
    dynamicArgs:alloc("actual dynamic footprint dispatch",16,storage|GPUBufferUsage.INDIRECT),
    dynamicParams:alloc("dynamic attachment stratum",32,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST)};
   return true;
  }catch{this.releaseUnsubmitted(created);return false;}
 }
 private encodeDynamic(command:GPUCommandContext,query:GiSceneQuery,frameIndex:number,geometry:NonNullable<GiSceneQuery["geometryAttributeResources"]>,allowAllocation:boolean):GiSceneSurfaceDemandResources{
  const plan=this.dynamicPlan;if(!plan||plan.length===0)return this.publication;
  if(!this.dynamicPipelines){if(allowAllocation)this.prepareDynamic();return this.publication;}
  if(!this.dynamicResources&&(!allowAllocation||!this.allocateDynamic()))return this.publication;
  const resources=this.dynamicResources!,pipelines=this.dynamicPipelines;
  const cap=this.dynamicCapacity,batches=Math.ceil(plan.length/(GI_SCENE_SURFACE_TASK_WORDS*cap));
  if(batches>1&&this.attachedPlan===plan&&this.dynamicFrame!==frameIndex)this.dynamicPhase++;
  const batch=this.dynamicPhase%batches;
  const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  if(this.attachedPlan!==plan||this.attachedBatch!==batch){
   const first=batch*cap*GI_SCENE_SURFACE_TASK_WORDS,current=plan.subarray(first,Math.min(plan.length,first+cap*GI_SCENE_SURFACE_TASK_WORDS)),count=current.length/GI_SCENE_SURFACE_TASK_WORDS;
   const tasks=command.allocateStagingSlice(current,4,65536);command.copyBufferToBuffer(tasks.buffer,tasks.offset,resources.dynamicTasks,0,current.byteLength);
   const p=new Uint32Array(8);p.set([count,cap,0,query.addressEpoch],4);
   const params=command.allocateStagingSlice(p,4,65536);command.copyBufferToBuffer(params.buffer,params.offset,resources.dynamicParams,0,32);
   command.clearBuffer(resources.dynamicReceipt);command.clearBuffer(resources.dynamicWeights);
   const group=(pipe:GPUComputePipeline,emit:boolean)=>this.device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[
    ...geometry.banks.map((buf,i)=>b(i,buf)),b(4,geometry.directories),b(5,geometry.sourceSnapshot),b(6,resources.dynamicTasks),b(7,resources.dynamicReceipt),b(8,resources.dynamicWeights),b(9,resources.dynamicParams),...(emit?[b(10,resources.attachedSamples)]:[])]});
   const pass=command.beginComputePass({label:"GI actual local dynamic attachments"},326);
   pass.setPipeline(pipelines.weighAttached);pass.setBindGroup(0,group(pipelines.weighAttached,false));pass.dispatchWorkgroups(count);
   pass.setPipeline(pipelines.emitAttached);pass.setBindGroup(0,group(pipelines.emitAttached,true));pass.dispatchWorkgroups(count);
   pass.setPipeline(this.finalize);pass.setBindGroup(0,this.device.createBindGroup({layout:this.finalize.getBindGroupLayout(0),entries:[b(0,resources.dynamicReceipt),b(1,resources.dynamicArgs),b(2,resources.dynamicParams)]}));pass.dispatchWorkgroups(1);pass.end();
   this.attachedPlan=plan;this.attachedBatch=batch;
   const invalidate=()=>{if(this.attachedPlan===plan&&this.attachedBatch===batch)this.attachedPlan=null;};
   command.observeSubmission({submitted:f=>{void f.catch(invalidate);},aborted:invalidate,failed:invalidate});
  }
  // actual current snapshot is read each command: stable local attachments do
  // not reuse old world positions or normals. No source trace or material claim.
  const repro=command.beginComputePass({label:"GI current dynamic attachment world reprojection"},326);
  repro.setPipeline(pipelines.reproject);repro.setBindGroup(0,this.device.createBindGroup({layout:pipelines.reproject.getBindGroupLayout(0),entries:[b(0,resources.attachedSamples),b(1,geometry.sourceSnapshot),b(2,resources.dynamicArgs),b(3,resources.dynamicSamples)]}));
  repro.dispatchWorkgroupsIndirect(resources.dynamicArgs,0);repro.end();this.dynamicFrame=frameIndex;
  return {...this.publication,dynamicSamples:resources.dynamicSamples,dynamicArgs:resources.dynamicArgs,dynamicCapacity:cap};
 }
}
