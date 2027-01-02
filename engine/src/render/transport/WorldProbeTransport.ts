import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { PipelineCompilationQueue, PipelineCompilationPriority } from "../../gpu/PipelineCompilationQueue.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { acquireIncidentTransfer } from "./IncidentTransferResource.js";
import { WorldProbeSpatial } from "./WorldProbeSpatial.js";
import { HddaSourceField, type HddaSourceWork } from "./HddaSourceField.js";
import { WORLD_PROBE_LIMIT } from "../../shaders/transport/world_probe_spatial.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { WORLD_PROBE_RAY_CAPACITY,WORLD_PROBE_RECORD_BYTES,WORLD_PROBE_SELECT_WGSL,WORLD_PROBE_REQUEST_WGSL,WORLD_PROBE_DISPATCH_WGSL,WORLD_PROBE_PUBLISH_WGSL,WORLD_PROBE_VIEW_PUBLISH_WGSL } from "../../shaders/transport/incident_directional_field.js";

export interface WorldProbeLightingInput{
 readonly command:GPUCommandContext;readonly snapshot:WorldSceneQuerySnapshot;
 readonly lights:GPULightCollection;readonly environment:PhysicalEnvironmentView|null;
 readonly physical:boolean;readonly solarEnabled:boolean;readonly sunDirection:readonly number[];
 readonly sunCosHalfAngle:number;readonly sunTanAngularRadius:number;
 readonly viewProjection:ArrayLike<number>;readonly inverseViewProjection:ArrayLike<number>;
 readonly physicalEpoch:Readonly<{casterRevision:number;materialIdentity:number;materialRevision:number;environmentRevision:number;sunRevision:number;movingBounds:Readonly<{min:readonly number[];max:readonly number[]}>|null;hasMovingInstances:boolean}>;
 readonly textureMappingGeneration:number;
 readonly frameIndex:number;readonly width:number;readonly height:number;
 readonly depth:GPUTextureView;readonly visibility:GPUTextureView;readonly rt0:GPUTextureView;readonly rt1:GPUTextureView;readonly rt2:GPUTextureView;
 readonly closurePool:GPUBuffer;readonly sunMask?:GPUTextureView;readonly hzb?:GPUTextureView;
 readonly sunShadow?:Readonly<{constants:GPUBuffer;atlas:GPUTextureView}>;
}
export interface WorldProbeWork{
 readonly rays:GPUBuffer;readonly work:GPUBuffer;readonly args:GPUBuffer;readonly count:number;
 readonly field:GPUBuffer;readonly params:GPUBuffer;readonly viewField?:boolean;readonly proposalInverse?:GPUBuffer;
 readonly source?:HddaSourceWork;readonly sourceWork?:boolean;readonly viewResidual?:boolean;
}
type Programs=Readonly<{select:GPUComputePipeline;request:GPUComputePipeline;dispatch:GPUComputePipeline;publish:GPUComputePipeline;publishView:GPUComputePipeline}>;
const programsByDevice=new WeakMap<GPUDevice,Promise<Programs>>();
function programs(device:GPUDevice):Promise<Programs>{
 const prior=programsByDevice.get(device);if(prior)return prior;const queue=PipelineCompilationQueue.forDevice(device);
 const compile=(label:string,code:string)=>queue.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label,PipelineCompilationPriority.Normal);
 const task=Promise.all([
  compile("World probes/actual dirty and angular variance",WORLD_PROBE_SELECT_WGSL),
  compile("World probes/actual four-ray buckets",WORLD_PROBE_REQUEST_WGSL),
  compile("World probes/actual compact count",WORLD_PROBE_DISPATCH_WGSL),
  compile("World probes/actual radiance and direction integration",WORLD_PROBE_PUBLISH_WGSL),
  compile("World probes/actual uncovered local integration",WORLD_PROBE_VIEW_PUBLISH_WGSL)
 ]).then(([select,request,dispatch,publish,publishView])=>({select,request,dispatch,publish,publishView}));
 programsByDevice.set(device,task);void task.catch(()=>programsByDevice.delete(device));return task;
}
const CAP=WORLD_PROBE_LIMIT,RAYS=WORLD_PROBE_RAY_CAPACITY;
function bytes(slots:number):number{return CAP*(WORLD_PROBE_RECORD_BYTES+12+16)+RAYS*GI_SCENE_RAY_BYTES+(8+7*RAYS)*4+32+Math.max(16,slots*4);}
class WorldProbeAllocation extends GiGpuOwner{
 readonly field:GPUBuffer;readonly rays:GPUBuffer;readonly work:GPUBuffer;readonly args:GPUBuffer;
 readonly priority:GPUBuffer;readonly ranges:GPUBuffer;readonly slotToOrdinal:GPUBuffer;
 constructor(device:GPUDevice,readonly slotCapacity:number,accounting?:ResourceAccounting){
  super(device,"Transport/one bounded world directional probe field",bytes(slotCapacity),accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   this.field=this.allocate("actual world direction moments and stratified observations",CAP*WORLD_PROBE_RECORD_BYTES,S);
   this.rays=this.allocate("actual bounded probe angular queries",RAYS*GI_SCENE_RAY_BYTES,S);
   this.work=this.allocate("actual angular work indices and results",(8+7*RAYS)*4,S);
   this.args=this.allocate("actual compact angular count",32,S|GPUBufferUsage.INDIRECT);
   this.priority=this.allocate("actual fresh, noisy and stable compact probe classes",CAP*12,S);
   this.ranges=this.allocate("actual contiguous angular bucket per probe",CAP*16,S);
   this.slotToOrdinal=this.allocate("actual primary surface slot identity",slotCapacity*4,S);
  }catch(e){void this.retire();throw e;}
 }
}
type Publication=Readonly<{allocation:WorldProbeAllocation;frame:number;physical:string;lighting:string;geometryRevision:number;casterRevision:number;mappingGeneration:number;sequence:number;slots:Uint32Array}>;
type PendingPublication=Publication&{readonly command:GPUCommandContext};
const sameSlots=(a:Uint32Array|undefined,b:Uint32Array)=>a!==undefined&&a.length===b.length&&a.every((v,i)=>v===b[i]);
// Authored material/geometry content is immutable across a physical VT slot
// remap. Actual Native exact routes reject missing required pages; a valid
// historical observation remains valid when its atlas address is evicted.
function physicalIdentity(input:WorldProbeLightingInput,layout:number):string{
 const s=input.snapshot,e=input.physicalEpoch,m=s.fullMaterials;
 return [layout,e.materialIdentity,e.materialRevision,m?.identity??0,m?.revision??0,m?.contentRevision??0].join("/");
}
function lightingIdentity(input:WorldProbeLightingInput):string{
 const e=input.physicalEpoch;
 return [input.lights.publicationRevision,input.physical?0:input.lights.authoredIbl.publicationRevision,e.environmentRevision,e.sunRevision,Number(input.physical),Number(input.solarEnabled),...input.sunDirection,input.sunCosHalfAngle,input.sunTanAngularRadius].join("/");
}

/** One persistent scene-owned physical world direction product. Geometry
 * support is independent of the camera. Actual ray endpoints use the same
 * Native material/light/visibility service as the necessary optical tail.
 * All views consume the same already-published field, with independent
 * local queries solely where the current geometry product has no support. */
export class WorldProbeTransport{
 private readonly geometry:WorldProbeSpatial;
 private readonly sources:HddaSourceField;
 private allocation:WorldProbeAllocation|null=null;
 private psos:Programs|null=null;private compile:Promise<void>|null=null;
 private pending:Promise<void>|null=null;private retiring:Promise<void>=Promise.resolve();
 private transferLease:ReturnType<typeof acquireIncidentTransfer>|null=null;
 private transfer:Awaited<ReturnType<typeof acquireIncidentTransfer>["promise"]>|null=null;
 private transferPending:Promise<void>|null=null;
 private published:Publication|null=null;private encoding:PendingPublication|null=null;
 private stopped=false;private failure:unknown=null;
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){
  this.geometry=new WorldProbeSpatial(device,accounting,governor,wakeup);this.sources=new HddaSourceField(device,accounting,governor,wakeup);void device.lost.then(()=>this.destroy());
 }
 private require():WorldProbeAllocation{if(!this.allocation?.valid)throw new Error("World directional probe product unavailable");return this.allocation;}
 get capacity():number{return CAP;}
 get rayCapacity():number{return RAYS;}
 get spatial():GPUBuffer{return this.geometry.spatial;}
 get states():GPUBuffer{return this.geometry.states;}
 get hddaGeometry(){return this.geometry.hdda;}
 get hddaSourceRecords():GPUBuffer{return this.sources.sourceRecords;}
 get hddaSourceEpoch():number{return this.sources.sourceEpoch;}
 get hddaDemandMarks():GPUBuffer{return this.sources.demandMarks;}
 get hddaDemandQueue():GPUBuffer{return this.sources.demandQueue;}
 get field():GPUBuffer{return this.require().field;}
 get slotToOrdinal():GPUBuffer{return this.require().slotToOrdinal;}
 get transferView():GPUTextureView{if(!this.transfer?.valid)throw new Error("Native angular transfer unavailable");return this.transfer.view;}
 get physicalIdentity():string{return(this.encoding??this.published)?.physical??"";}
 get lightingIdentity():string{return(this.encoding??this.published)?.lighting??"";}
 get geometryRevision():number{return(this.encoding??this.published)?.geometryRevision??-1;}
 get mappingGeneration():number{return(this.encoding??this.published)?.mappingGeneration??0;}
 get usageEpoch():number{return((this.encoding??this.published)?.sequence??0)+1;}
 get byteLength():number{return(this.allocation?.byteLength??0)+this.geometry.byteLength+this.sources.byteLength;}
 get pendingWork():Promise<void>|null{return this.pending??this.compile??this.transferPending??this.geometry.pendingWork??this.sources.pendingWork;}
 private release(a:WorldProbeAllocation):void{this.retiring=Promise.all([this.retiring,a.retire()]).then(()=>undefined);void this.retiring.then(()=>this.wakeup?.());}
 prepare(snapshot:WorldSceneQuerySnapshot):boolean{
  if(this.stopped||!snapshot.generation||!snapshot.query||!snapshot.epochsConsistent)return false;
  if(this.geometry.error)throw this.geometry.error;
  if(this.sources.error)throw this.sources.error;
  if(this.failure)throw this.failure;
  if(!this.psos&&!this.compile){
   this.compile=programs(this.device).then(p=>{if(!this.stopped)this.psos=p;}).finally(()=>{this.compile=null;});
   void this.compile.then(()=>this.wakeup?.(),e=>{this.failure=e;this.wakeup?.();});
  }
  if(!this.transferLease){
   const lease=acquireIncidentTransfer(this.device,this.accounting);this.transferLease=lease;
   this.transferPending=lease.promise.then(owner=>{if(!this.stopped)this.transfer=owner;},e=>{this.failure=e;}).finally(()=>{this.transferPending=null;this.wakeup?.();});
  }
  const geometryReady=this.geometry.prepare(snapshot);
  const sourceReady=geometryReady&&this.sources.prepare(this.geometry.hdda);
  let maxSlot=1;for(const slot of snapshot.generation.source.physicalSlots)maxSlot=Math.max(maxSlot,slot+1);
  const old=this.allocation;
  if(!old?.valid||old.slotCapacity<maxSlot){
   if(this.pending||this.encoding)return false;
   const count=Math.max(maxSlot,old?.slotCapacity??0);
   const requested=bytes(count);
   if(count*4>this.device.limits.maxStorageBufferBindingSize)return false;
   if(this.governor&&requested>this.governor.transportAvailableBytes){
    if(old){this.release(old);this.allocation=null;this.published=null;}return false;
   }
   const create=async()=>{await this.retiring;return new WorldProbeAllocation(this.device,count,this.accounting);};
   const task=this.governor?this.governor.createTransportOwner(requested,create):create();
   this.pending=task.then(next=>{if(this.stopped){this.release(next);return;}const prev=this.allocation;this.allocation=next;this.published=null;if(prev)this.release(prev);});
   void this.pending.then(()=>{this.pending=null;this.wakeup?.();},e=>{this.pending=null;this.failure=e;this.wakeup?.();});
   return false;
  }
  return geometryReady&&sourceReady&&!!this.psos&&!!this.transfer?.valid;
 }
 observe(command:GPUCommandContext):void{this.require().observe(command);this.geometry.observe(command);this.sources.observe(command);this.transfer?.observe(command);}
 encode(input:WorldProbeLightingInput,resolve:(work:WorldProbeWork)=>void):{field:GPUBuffer}|undefined{
  const {command,snapshot}=input;
  if(command.closed||snapshot.command!==command||!this.prepare(snapshot)||!snapshot.generation||!this.psos)return undefined;
  if(this.encoding&&this.encoding.command!==command)return undefined;
  const a=this.require(),p=this.psos,frame=snapshot.frameSerial,lighting=lightingIdentity(input),geometryRevision=snapshot.epochs.geometryRevision;
  const slots=snapshot.generation.source.physicalSlots;
  const previous=this.encoding??this.published;
  this.observe(command);
  if(previous?.frame===frame&&previous.allocation===a){
   if(previous.physical!==physicalIdentity(input,this.geometry.layoutGeneration)||previous.lighting!==lighting||previous.geometryRevision!==geometryRevision||previous.casterRevision!==input.physicalEpoch.casterRevision||previous.mappingGeneration!==input.textureMappingGeneration||!sameSlots(previous.slots,slots))return undefined;
   return{field:a.field};
  }
  if(this.encoding)return undefined;
  if(!this.geometry.encode(command,snapshot,input.physicalEpoch,input.frameIndex))return undefined;
  const physical=physicalIdentity(input,this.geometry.layoutGeneration);
  const reset=!previous||previous.allocation!==a||previous.physical!==physical;
  const changedLighting=!!previous&&previous.lighting!==lighting;
  const changedGeometry=!!previous&&(previous.geometryRevision!==geometryRevision||previous.casterRevision!==input.physicalEpoch.casterRevision);
  const streamingChanged=!!previous&&previous.mappingGeneration!==input.textureMappingGeneration;
  if(!sameSlots(previous?.slots,slots)||previous?.allocation!==a){
   const table=new Uint32Array(a.slotCapacity);slots.forEach((slot,ordinal)=>{table[slot]=ordinal+1;});
   command.writeBuffer(a.slotToOrdinal,0,table.buffer,0,table.byteLength);
  }
  const sequence=reset?0:((previous!.sequence+1)>>>0);
  const flags=Number(reset)|(Number(changedLighting)<<1)|(Number(changedGeometry)<<2)|(Number(streamingChanged)<<3);
  const params=command.allocateTransientBufferAndLoad(Uint32Array.of(sequence,flags,0,0).buffer,GPUBufferUsage.UNIFORM);
  const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const dispatch=(name:string,pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[],x:number)=>{
   const pass=command.beginComputePass({label:"World probes/"+name},417);
   pass.setPipeline(pipeline);pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));pass.dispatchWorkgroups(x);pass.end();
  };
  command.clearBuffer(a.work,0,32);
  dispatch("actual fresh and variance classification",p.select,[b(0,params),b(1,this.states),b(2,a.field),b(3,a.work),b(4,a.priority),b(5,a.ranges)],Math.ceil(CAP/64));
  dispatch("actual bounded angular work",p.request,[b(0,params),b(1,this.states),b(2,a.field),b(3,a.work),b(4,a.priority),b(5,a.ranges),b(6,a.rays)],Math.ceil(CAP/64));
  dispatch("actual compact dispatch",p.dispatch,[b(0,a.work),b(1,a.args)],1);
  // Native material and sampled direct-light/previous-world terminal are
  // evaluated on actual source faces once per admitted source update, not
  // on every ordinary directional hit. Then the same sparse geometry and
  // face product supplies the bounded angular estimate. Only true uncertain
  // geometry submits to the shared exact endpoint owner.
  if(!this.sources.encode(input,this.geometry.hdda,a.field,params,resolve))return undefined;
  this.resolveAngular(input,{rays:a.rays,work:a.work,args:a.args,count:RAYS,field:a.field,params},resolve);
  dispatch("actual directional radiance publication",p.publish,[b(0,params),b(1,a.ranges),b(2,a.field),b(3,a.work),b(4,a.rays)],Math.ceil(CAP/64));
  const receipt:PendingPublication={allocation:a,frame,physical,lighting,geometryRevision,casterRevision:input.physicalEpoch.casterRevision,mappingGeneration:input.textureMappingGeneration,sequence,slots:slots.slice(),command};
  this.encoding=receipt;command.observeSubmission({
   submitted:()=>{if(this.encoding===receipt){this.published=receipt;this.encoding=null;}},
   aborted:()=>{if(this.encoding===receipt)this.encoding=null;},
   failed:()=>{if(this.encoding===receipt){this.published=null;this.encoding=null;}}
  });
  command.diagnostics?.hostFact("transport.worldProbeCapacity",CAP);command.diagnostics?.hostFact("transport.worldProbeRayCapacity",RAYS);
  command.diagnostics?.hostFact("transport.worldProbeSpatialBytes",this.geometry.byteLength);command.diagnostics?.hostFact("transport.worldProbeLightingBytes",a.byteLength);
  return{field:a.field};
 }
 resolveAngular(input:WorldProbeLightingInput,work:WorldProbeWork,resolve:(work:WorldProbeWork)=>void):void{
  this.sources.resolve(input,this.geometry.hdda,work,resolve);
 }
 publishLocal(command:GPUCommandContext,work:WorldProbeWork):void{
  if(!work.viewField||!work.proposalInverse||!this.psos)throw new Error("Actual local angular result unavailable");
  const p=this.psos.publishView,b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const params=command.allocateTransientBufferAndLoad(Uint32Array.of(this.usageEpoch,0,0,0).buffer,GPUBufferUsage.UNIFORM);
  const pass=command.beginComputePass({label:"World probes/publish only actual uncovered local observations"},414);
  pass.setPipeline(p);pass.setBindGroup(0,this.device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[b(0,work.work),b(1,work.rays),b(3,work.field),b(5,params),b(6,work.proposalInverse)]}));
  pass.dispatchWorkgroupsIndirect(work.args,0);pass.end();
 }
 destroy():void{
  if(this.stopped)return;this.stopped=true;this.transferLease?.release();this.transferLease=null;this.transfer=null;
  this.geometry.destroy();this.sources.destroy();const a=this.allocation;this.allocation=null;this.encoding=null;this.published=null;if(a)this.release(a);
 }
 async retire():Promise<void>{const pending=this.pending;this.destroy();await pending?.catch(()=>undefined);await Promise.all([this.retiring,this.geometry.retire(),this.sources.retire()]);}
}
