import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import type {ResourceAccounting} from "../../gpu/ResourceAccounting.js";
import type {GpuVramGovernor} from "../../gpu/GpuVramGovernor.js";
import {PipelineCompilationPriority,PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import {GiGpuOwner} from "../gi/GiGpuOwner.js";
import type {HddaWorldGeometry} from "./HddaWorldGeometry.js";
import type {WorldProbeLightingInput,WorldProbeWork} from "./WorldProbeTransport.js";
import {GI_SCENE_RAY_BYTES} from "../../shaders/gi/gi_scene_query.js";
import {WORLD_PROBE_DISPATCH_WGSL} from "../../shaders/transport/incident_directional_field.js";
import {HDDA_SOURCE_FACE_BYTES,HDDA_SOURCE_RAY_CAPACITY,HDDA_SOURCE_DEMAND_CAPACITY,HDDA_SOURCE_INVALIDATE_WGSL,HDDA_SOURCE_DIRTY_DISPATCH_WGSL,HDDA_SOURCE_CARRY_ARGS_WGSL,HDDA_SOURCE_CARRY_WGSL,HDDA_SOURCE_UPDATE_WGSL,HDDA_SOURCE_PUBLISH_WGSL,HDDA_SOURCE_TRACE_WGSL,HDDA_SOURCE_TAIL_COMPACT_WGSL,HDDA_SOURCE_TAIL_MERGE_WGSL} from "../../shaders/transport/hdda_source_field.js";

/** Actual source capture uses original triangle candidates and the existing
 * Native hit-attribute/closure owner. The callback must skip geometry traversal
 * for this source event; no ordinary per-hit Native source fallback. */
export interface HddaSourceWork {
 readonly geometry:HddaWorldGeometry;
 readonly coarseCells:GPUBuffer;readonly tasks:GPUBuffer;readonly domain:GPUBuffer;readonly candidateFaces:GPUBuffer;
}
export type HddaAngularWork=WorldProbeWork&Readonly<{source?:HddaSourceWork;sourceWork?:boolean;viewResidual?:boolean}>;
type Resolve=(work:HddaAngularWork)=>void;
const CAP=HDDA_SOURCE_RAY_CAPACITY;
const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
type Programs=Readonly<{invalidate:GPUComputePipeline;dirtyDispatch:GPUComputePipeline;carryArgs:GPUComputePipeline;carry:GPUComputePipeline;request:GPUComputePipeline;dispatch:GPUComputePipeline;publish:GPUComputePipeline;trace:GPUComputePipeline;tail:GPUComputePipeline;merge:GPUComputePipeline}>;
const programs=new WeakMap<GPUDevice,Promise<Programs>>();
function compile(device:GPUDevice):Promise<Programs>{
 const old=programs.get(device);if(old)return old;
 const queue=PipelineCompilationQueue.forDevice(device);
 const c=(label:string,code:string)=>queue.run(()=>device.createComputePipelineAsync({label:"HDDAGI/"+label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),"HDDAGI/"+label,PipelineCompilationPriority.Normal);
 const pending=Promise.all([c("actual dirty source invalidation",HDDA_SOURCE_INVALIDATE_WGSL),c("actual removed source slot extent",HDDA_SOURCE_DIRTY_DISPATCH_WGSL),c("actual carried demand extent",HDDA_SOURCE_CARRY_ARGS_WGSL),c("carry actual pending source demand",HDDA_SOURCE_CARRY_WGSL),c("bounded actual source requests",HDDA_SOURCE_UPDATE_WGSL),c("actual compact count",WORLD_PROBE_DISPATCH_WGSL),c("publish actual source endpoint",HDDA_SOURCE_PUBLISH_WGSL),c("ordinary physical source lookup",HDDA_SOURCE_TRACE_WGSL),c("actual unknown geometric tail",HDDA_SOURCE_TAIL_COMPACT_WGSL),c("merge actual geometric result",HDDA_SOURCE_TAIL_MERGE_WGSL)]).then(([invalidate,dirtyDispatch,carryArgs,carry,request,dispatch,publish,trace,tail,merge])=>({invalidate,dirtyDispatch,carryArgs,carry,request,dispatch,publish,trace,tail,merge}));
 programs.set(device,pending);void pending.catch(()=>programs.delete(device));return pending;
}
const workBytes=(8+7*CAP)*4;
const demandBytes=(coarse:number)=>(4+Math.min(coarse*6,HDDA_SOURCE_DEMAND_CAPACITY))*4;
const sizes=(coarse:number)=>[coarse*6*HDDA_SOURCE_FACE_BYTES,coarse*6*4,demandBytes(coarse),demandBytes(coarse),16,16,CAP*GI_SCENE_RAY_BYTES,workBytes,32,CAP*GI_SCENE_RAY_BYTES,workBytes,32];
class Allocation extends GiGpuOwner{
 readonly sources:GPUBuffer;readonly marks:GPUBuffer;readonly demand:readonly [GPUBuffer,GPUBuffer];readonly dirtyArgs:GPUBuffer;readonly carryArgs:GPUBuffer;
 readonly sourceRays:GPUBuffer;readonly sourceWork:GPUBuffer;readonly sourceArgs:GPUBuffer;
 readonly tailRays:GPUBuffer;readonly tailWork:GPUBuffer;readonly tailArgs:GPUBuffer;
 constructor(device:GPUDevice,readonly coarseCapacity:number,accounting?:ResourceAccounting){
  super(device,"Transport/HDDAGI actual directional source field",sizes(coarseCapacity).reduce((a,b)=>a+b,0),accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   this.sources=this.allocate("physical HDR source faces and provenance",coarseCapacity*6*HDDA_SOURCE_FACE_BYTES,S);
   this.marks=this.allocate("actual per-face demand stamp",coarseCapacity*6*4,S);
   this.demand=[this.allocate("actual source demand A",demandBytes(coarseCapacity),S),this.allocate("actual source demand B",demandBytes(coarseCapacity),S)];
   this.dirtyArgs=this.allocate("actual dirty coarse slot extent",16,S|GPUBufferUsage.INDIRECT);
   this.carryArgs=this.allocate("actual unserved demand extent",16,S|GPUBufferUsage.INDIRECT);
   this.sourceRays=this.allocate("bounded original source markers",CAP*GI_SCENE_RAY_BYTES,S);
   this.sourceWork=this.allocate("actual source material/light results",workBytes,S);
   this.sourceArgs=this.allocate("actual source result extent",32,S|GPUBufferUsage.INDIRECT);
   this.tailRays=this.allocate("actual unresolved geometry rays",CAP*GI_SCENE_RAY_BYTES,S);
   this.tailWork=this.allocate("actual unresolved geometric endpoints",workBytes,S);
   this.tailArgs=this.allocate("actual unresolved geometry extent",32,S|GPUBufferUsage.INDIRECT);
  }catch(e){void this.retire();throw e;}
 }
}
function materialIdentity(input:WorldProbeLightingInput):string{
 const e=input.physicalEpoch,m=input.snapshot.fullMaterials;
 return [e.materialIdentity,e.materialRevision,m?.identity??0,m?.revision??0,m?.contentRevision??0].join("/");
}
function lightingIdentity(input:WorldProbeLightingInput):string{
 const e=input.physicalEpoch;
 return [input.lights.publicationRevision,input.physical?0:input.lights.authoredIbl.publicationRevision,e.environmentRevision,e.sunRevision,e.casterRevision,Number(input.physical),Number(input.solarEnabled),...input.sunDirection,input.sunCosHalfAngle,input.sunTanAngularRadius].join("/");
}
type Publication=Readonly<{allocation:Allocation;geometryAllocation:number;geometryGeneration:number;material:string;lighting:string;epoch:number;stamp:number;demandIndex:0|1;serial:number}>;
export class HddaSourceField{
 private allocation:Allocation|null=null;private psos:Programs|null=null;private compiling:Promise<void>|null=null;
 private pending:Promise<void>|null=null;private failure:unknown=null;private stopped=false;private retired:Promise<void>=Promise.resolve();
 private published:Publication|null=null;private encoding:{command:GPUCommandContext;publication:Publication}|null=null;
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){void device.lost.then(()=>this.destroy());}
 get error(){return this.failure;}
 get pendingWork(){return this.pending??this.compiling;}
 get byteLength(){return this.allocation?.byteLength??0;}
 get rayCapacity(){return CAP;}
 get sourceRecords(){return this.require().sources;}
 get sourceEpoch(){return(this.encoding?.publication??this.published)?.epoch??0;}
 get demandMarks(){return this.require().marks;}
 get demandQueue(){const current=this.encoding?.publication??this.published;if(!current)throw new Error("HDDAGI current source demand unavailable");return current.allocation.demand[current.demandIndex];}
 private require():Allocation{if(!this.allocation?.valid)throw new Error("HDDAGI source field unavailable");return this.allocation;}
 private release(a:Allocation):void{this.retired=Promise.all([this.retired,a.retire()]).then(()=>undefined);}
 prepare(geometry:HddaWorldGeometry):boolean{
  if(this.stopped||this.failure)return false;
  if(!this.psos&&!this.compiling){this.compiling=compile(this.device).then(p=>{if(!this.stopped)this.psos=p;},e=>{this.failure=e;}).finally(()=>{this.compiling=null;this.wakeup?.();});}
  if(geometry.pendingWork||geometry.error)return false;
  let capacity:number;try{capacity=geometry.coarseCapacity;}catch{return false;}
  if(!this.allocation?.valid||this.allocation.coarseCapacity!==capacity){
   if(this.pending||this.encoding)return false;
   const old=this.allocation,all=sizes(capacity),bytes=all.reduce((a,b)=>a+b,0),limit=Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize);
   if(all.some(n=>!Number.isSafeInteger(n)||n>limit)){this.failure=new RangeError("HDDAGI actual source faces exceed storage binding limits");return false;}
   if(this.governor&&bytes>this.governor.transportAvailableBytes+(old?.byteLength??0)){this.failure=new RangeError("HDDAGI actual source field exceeds transport capacity");return false;}
   if(old){this.allocation=null;this.published=null;this.release(old);}
   const create=async()=>new Allocation(this.device,capacity,this.accounting);
   this.pending=this.retired.then(()=>this.governor?this.governor.createTransportOwner(bytes,create):create()).then(a=>{if(this.stopped){this.release(a);return;}this.allocation=a;this.published=null;},e=>{if(!this.stopped)this.failure=e;}).finally(()=>{this.pending=null;this.wakeup?.();});
   return false;
  }
  return !!this.psos;
 }
 observe(command:GPUCommandContext):void{this.require().observe(command);}
 private dispatch(command:GPUCommandContext,name:string,p:GPUComputePipeline,entries:GPUBindGroupEntry[],groups:number|GPUBuffer):void{
  const pass=command.beginComputePass({label:"HDDAGI/"+name},417);pass.setPipeline(p);pass.setBindGroup(0,this.device.createBindGroup({layout:p.getBindGroupLayout(0),entries}));
  if(typeof groups==="number")pass.dispatchWorkgroups(groups);else pass.dispatchWorkgroupsIndirect(groups,0);pass.end();
 }
 encode(input:WorldProbeLightingInput,geometry:HddaWorldGeometry,field:GPUBuffer,params:GPUBuffer,resolve:Resolve):boolean{
  const command=input.command;if(command.closed||!this.prepare(geometry)||!this.psos)return false;
  const serial=input.snapshot.frameSerial;
  if(this.encoding)return this.encoding.command===command&&this.encoding.publication.serial===serial;
  const a=this.require(),p=this.psos,previous=this.published;
  const material=materialIdentity(input),lighting=lightingIdentity(input);
  const full=!previous||previous.allocation!==a||previous.geometryAllocation!==geometry.allocationVersion||geometry.fullRebuild;
  const changed=full||previous!.geometryGeneration!==geometry.geometryGeneration;
  const materialChanged=full||previous!.material!==material;
  const lightChanged=materialChanged||previous!.lighting!==lighting;
  const epoch=lightChanged?(((previous?.epoch??0)+1)>>>0)||1:previous!.epoch;
  this.observe(command);geometry.observe(command);
  const stamp=(((previous?.stamp??0)+1)>>>0)||1;
  const demandIndex:0|1=previous?.demandIndex===0?1:0;
  const oldQueue=a.demand[demandIndex===0?1:0],newQueue=a.demand[demandIndex];
  if(materialChanged||lightChanged&&epoch===1)command.clearBuffer(a.sources);
  if(full||stamp===1){command.clearBuffer(a.marks);command.clearBuffer(a.demand[0],0,16);command.clearBuffer(a.demand[1],0,16);}
  if(changed&&!full){
   const extent=command.allocateTransientBufferAndLoad(Uint32Array.of(a.coarseCapacity,0,0,0).buffer,GPUBufferUsage.UNIFORM);
   this.dispatch(command,"actual removed hash slot extent",p.dirtyDispatch,[b(0,geometry.dirtySlots),b(1,a.dirtyArgs),b(2,extent)],1);
   this.dispatch(command,"invalidate actual removed source faces",p.invalidate,[b(0,geometry.dirtySlots),b(1,a.sources),b(2,a.marks)],a.dirtyArgs);
  }
  const carryParams=command.allocateTransientBufferAndLoad(Uint32Array.of(CAP,stamp,Number(changed&&!full),0).buffer,GPUBufferUsage.UNIFORM);
  this.dispatch(command,"actual carried demand extent",p.carryArgs,[b(0,carryParams),b(1,oldQueue),b(2,newQueue),b(3,a.carryArgs)],1);
  this.dispatch(command,"carry actual unserved face demand",p.carry,[b(0,carryParams),b(1,oldQueue),b(2,newQueue),b(3,a.marks)],a.carryArgs);
  const wp=command.allocateTransientBufferAndLoad(Uint32Array.of(CAP,CAP,0,0).buffer,GPUBufferUsage.UNIFORM);
  command.clearBuffer(a.sourceWork,0,32);
  this.dispatch(command,"actual bounded used-face update",p.request,[b(0,wp),b(1,oldQueue),b(2,geometry.coarseFaces),b(3,geometry.candidateFaces),b(4,a.sourceWork),b(5,a.sourceRays),b(6,a.marks)],Math.ceil(CAP/64));
  this.dispatch(command,"actual source count",p.dispatch,[b(0,a.sourceWork),b(1,a.sourceArgs)],1);
  const source:HddaSourceWork={geometry,coarseCells:geometry.coarseCells,tasks:geometry.tasks,domain:geometry.domain,candidateFaces:geometry.candidateFaces};
  resolve({rays:a.sourceRays,work:a.sourceWork,args:a.sourceArgs,count:CAP,field,params,source,sourceWork:true});
  const publicationParams=command.allocateTransientBufferAndLoad(Uint32Array.of(CAP,epoch,0,0).buffer,GPUBufferUsage.UNIFORM);
  this.dispatch(command,"publish actual source radiance",p.publish,[b(0,publicationParams),b(1,a.sourceWork),b(2,geometry.candidateFaces),b(3,a.sources)],a.sourceArgs);
  const publication:Publication={allocation:a,geometryAllocation:geometry.allocationVersion,geometryGeneration:geometry.geometryGeneration,material,lighting,epoch,stamp,demandIndex,serial};
  const pending={command,publication};this.encoding=pending;
  command.observeSubmission({submitted:()=>{if(this.encoding===pending){this.published=publication;this.encoding=null;}},aborted:()=>{if(this.encoding===pending)this.encoding=null;},failed:()=>{if(this.encoding===pending){this.published=null;this.encoding=null;}}});
  command.diagnostics?.hostFact("transport.hddaSourceFaceCapacity",a.coarseCapacity*6);command.diagnostics?.hostFact("transport.hddaSourceRayCapacity",CAP);command.diagnostics?.hostFact("transport.hddaSourceDemandCapacity",a.demand[0].size/4-4);command.diagnostics?.hostFact("transport.hddaSourceBytes",a.byteLength);
  return true;
 }
 /** Existing directional work remains the only consumer product. Real unknown
  * geometry uses the shared necessary exact service; unpaid source faces do
  * not launch exact material/lighting for every consumer. */
 resolve(input:WorldProbeLightingInput,geometry:HddaWorldGeometry,work:HddaAngularWork,resolveExact:Resolve):void{
  const current=this.encoding?.publication??this.published;if(!current||!this.psos)throw new Error("HDDAGI current physical source field unavailable");
  const a=this.require(),p=this.psos,command=input.command;
  if(current.allocation!==a||current.geometryGeneration!==geometry.geometryGeneration)throw new Error("HDDAGI source/geometry publication mismatch");
  const sky=input.physical?input.environment?.ibl:input.lights.authoredIbl;if(!sky)throw new Error("HDDAGI actual world environment unavailable");
  const tp=command.allocateTransientBufferAndLoad(Uint32Array.of(work.count,current.epoch,Number(!!work.viewField),0).buffer,GPUBufferUsage.UNIFORM);
  this.observe(command);geometry.observe(command);
  this.dispatch(command,"ordinary actual geometry and source radiance",p.trace,[b(0,tp),b(1,work.rays),b(2,work.work),b(3,geometry.domain),b(4,geometry.keys),b(5,geometry.regionData),b(6,geometry.microRecords),b(7,geometry.candidateFaces),b(8,a.sources),b(9,geometry.coarseFaces),b(10,a.marks),b(11,a.demand[current.demandIndex]),{binding:12,resource:sky.views.specular},{binding:13,resource:sky.sampler},b(14,geometry.unresolvedBounds)],work.args);
  const tailParams=command.allocateTransientBufferAndLoad(Uint32Array.of(work.count,CAP,0,0).buffer,GPUBufferUsage.UNIFORM);
  command.clearBuffer(a.tailWork,0,32);
  this.dispatch(command,"compact actual unresolved geometry",p.tail,[b(0,tailParams),b(1,work.work),b(2,work.rays),b(3,a.tailWork),b(4,a.tailRays)],work.args);
  this.dispatch(command,"actual unresolved extent",p.dispatch,[b(0,a.tailWork),b(1,a.tailArgs)],1);
  resolveExact({rays:a.tailRays,work:a.tailWork,args:a.tailArgs,count:CAP,field:work.field,params:work.params,viewResidual:!!work.viewField});
  this.dispatch(command,"merge actual unresolved results",p.merge,[b(0,tailParams),b(1,work.work),b(2,a.tailWork)],a.tailArgs);
 }
 trace(input:WorldProbeLightingInput,geometry:HddaWorldGeometry,work:HddaAngularWork,resolveExact:Resolve):void{this.resolve(input,geometry,work,resolveExact);}
 destroy():void{if(this.stopped)return;this.stopped=true;const a=this.allocation;this.allocation=null;this.encoding=null;this.published=null;if(a)this.release(a);}
 async retire():Promise<void>{const pending=this.pending;this.destroy();await pending?.catch(()=>undefined);await this.retired;}
}
