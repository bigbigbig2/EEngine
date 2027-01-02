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
import { WORLD_PROBE_LIMIT,WORLD_PROBE_FINE_CELLS } from "../../shaders/transport/world_probe_spatial.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { WORLD_PROBE_RAY_CAPACITY,WORLD_PROBE_RECORD_BYTES,WORLD_PROBE_SELECT_WGSL,WORLD_PROBE_REQUEST_WGSL,WORLD_PROBE_DISPATCH_WGSL,WORLD_PROBE_PUBLISH_WGSL,WORLD_PROBE_VIEW_PUBLISH_WGSL } from "../../shaders/transport/incident_directional_field.js";

import { SDFGI_VOXEL_SOURCE_COMPACT_WGSL,SDFGI_VOXEL_SOURCE_REMAP_WGSL,SDFGI_VOXEL_SOURCE_REMAP_PARAMS_BYTES,SDFGI_VOXEL_SOURCE_BYTES,SDFGI_VOXEL_SOLID_RECORD_BYTES } from "../../shaders/transport/sdfgi_voxel_sources.js";
import { SDFGI_SOURCE_REQUEST_CAPACITY,SDFGI_SOURCE_REQUEST_WGSL,SDFGI_SOURCE_RELIGHT_REQUEST_WGSL,SDFGI_SOURCE_PUBLISH_WGSL,SDFGI_SOURCE_NATIVE_FACE_BYTES,SDFGI_SOURCE_NATIVE_EXT_BYTES } from "../../shaders/transport/sdfgi_source_requests.js";
import { SDFGI_DIRECTION_TRACE_WGSL,SDFGI_RESIDUAL_COMPACT_WGSL,SDFGI_RESIDUAL_MERGE_WGSL } from "../../shaders/transport/sdfgi_direction_trace.js";
export interface WorldProbeLightingInput{
 readonly command:GPUCommandContext;readonly snapshot:WorldSceneQuerySnapshot;
 readonly lights:GPULightCollection;readonly environment:PhysicalEnvironmentView|null;
 readonly physical:boolean;readonly solarEnabled:boolean;readonly sunDirection:readonly number[];
 readonly sunCosHalfAngle:number;readonly sunTanAngularRadius:number;
 readonly viewProjection:ArrayLike<number>;readonly inverseViewProjection:ArrayLike<number>;readonly cameraPosition:readonly number[];
 readonly physicalEpoch:Readonly<{casterRevision:number;materialIdentity:number;materialRevision:number;environmentRevision:number;sunRevision:number;movingBounds:Readonly<{min:readonly number[];max:readonly number[]}>|null;hasMovingInstances:boolean}>;
 readonly textureMappingGeneration:number;
 readonly frameIndex:number;readonly width:number;readonly height:number;
 readonly depth:GPUTextureView;readonly visibility:GPUTextureView;readonly rt0:GPUTextureView;readonly rt1:GPUTextureView;readonly rt2:GPUTextureView;
 readonly closurePool:GPUBuffer;readonly sunMask?:GPUTextureView;readonly hzb?:GPUTextureView;
 readonly sunShadow?:Readonly<{constants:GPUBuffer;atlas:GPUTextureView}>;
}
export interface WorldProbeWork{
 readonly rays:GPUBuffer;readonly work:GPUBuffer;readonly args:GPUBuffer;readonly count:number;
 readonly field:GPUBuffer;readonly params:GPUBuffer;readonly viewField?:boolean;readonly viewResidual?:boolean;readonly proposalInverse?:GPUBuffer;
 readonly source?:Readonly<{facts:GPUBuffer;nativeFaces:GPUBuffer;nativeExtensions?:GPUBuffer;faceMap:GPUBuffer;allocation:GPUBuffer;freeList:GPUBuffer;relight:boolean}>;
}
type Programs=Readonly<{select:GPUComputePipeline;request:GPUComputePipeline;dispatch:GPUComputePipeline;publish:GPUComputePipeline;publishView:GPUComputePipeline;compact:GPUComputePipeline;compactArgs:GPUComputePipeline;clearSource:GPUComputePipeline;remapSources:GPUComputePipeline;remapNative:GPUComputePipeline;freeNative:GPUComputePipeline;sourceRequest:GPUComputePipeline;relightRequest:GPUComputePipeline;sourcePublish:GPUComputePipeline;sdfTrace:GPUComputePipeline;tailCompact:GPUComputePipeline;tailMerge:GPUComputePipeline}>;
const programsByDevice=new WeakMap<GPUDevice,Promise<Programs>>();
function programs(device:GPUDevice):Promise<Programs>{
 const prior=programsByDevice.get(device);if(prior)return prior;const queue=PipelineCompilationQueue.forDevice(device);
 const compile=(label:string,code:string)=>queue.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label,PipelineCompilationPriority.Normal);
 const entry=(label:string,code:string,entryPoint:string)=>queue.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint}}),label,PipelineCompilationPriority.Normal);
 const task=Promise.all([
  compile("World probes/actual dirty and angular variance",WORLD_PROBE_SELECT_WGSL),
  compile("World probes/actual four-ray buckets",WORLD_PROBE_REQUEST_WGSL),
  compile("World probes/actual compact count",WORLD_PROBE_DISPATCH_WGSL),
  compile("World probes/actual radiance and direction integration",WORLD_PROBE_PUBLISH_WGSL),
  compile("SDFGI/actual view directional integration",WORLD_PROBE_VIEW_PUBLISH_WGSL),
  entry("SDFGI/compact actual source cells",SDFGI_VOXEL_SOURCE_COMPACT_WGSL,"compact"),
  entry("SDFGI/actual source extent",SDFGI_VOXEL_SOURCE_COMPACT_WGSL,"prepare_dispatch"),
  entry("SDFGI/invalidate actual source data",SDFGI_VOXEL_SOURCE_COMPACT_WGSL,"clear_source"),
  entry("SDFGI/retain unchanged directional source",SDFGI_VOXEL_SOURCE_REMAP_WGSL,"remap_sources"),
  entry("SDFGI/retain unchanged actual Native source",SDFGI_VOXEL_SOURCE_REMAP_WGSL,"remap_native"),
  entry("SDFGI/reclaim unreferenced source samples",SDFGI_VOXEL_SOURCE_REMAP_WGSL,"free_native"),
  compile("SDFGI/actual new directional source",SDFGI_SOURCE_REQUEST_WGSL),
  compile("SDFGI/retained physical source relight",SDFGI_SOURCE_RELIGHT_REQUEST_WGSL),
  compile("SDFGI/publish physical directional source",SDFGI_SOURCE_PUBLISH_WGSL),
  compile("SDFGI/ordinary directional transport",SDFGI_DIRECTION_TRACE_WGSL),
  compile("SDFGI/compact necessary precise geometry",SDFGI_RESIDUAL_COMPACT_WGSL),
  compile("SDFGI/merge necessary exact results",SDFGI_RESIDUAL_MERGE_WGSL)
 ]).then(([select,request,dispatch,publish,publishView,compact,compactArgs,clearSource,remapSources,remapNative,freeNative,sourceRequest,relightRequest,sourcePublish,sdfTrace,tailCompact,tailMerge])=>({select,request,dispatch,publish,publishView,compact,compactArgs,clearSource,remapSources,remapNative,freeNative,sourceRequest,relightRequest,sourcePublish,sdfTrace,tailCompact,tailMerge}));
 programsByDevice.set(device,task);void task.catch(()=>programsByDevice.delete(device));return task;
}
const CAP=WORLD_PROBE_LIMIT,RAYS=WORLD_PROBE_RAY_CAPACITY,EXACT=SDFGI_SOURCE_REQUEST_CAPACITY;
const SOLID_CAP=262144;
function bytes(slots:number,solid:number,native:number,extended:boolean):number{
 return CAP*(WORLD_PROBE_RECORD_BYTES+12+16)+RAYS*GI_SCENE_RAY_BYTES+(8+7*RAYS)*4+32+Math.max(16,slots*4)+
  2*(WORLD_PROBE_FINE_CELLS*4+solid*(SDFGI_VOXEL_SOLID_RECORD_BYTES+SDFGI_VOXEL_SOURCE_BYTES+6*4))+
  64+native*(SDFGI_SOURCE_NATIVE_FACE_BYTES+(extended?SDFGI_SOURCE_NATIVE_EXT_BYTES:0)+8)+16+
  EXACT*(GI_SCENE_RAY_BYTES+7*4)*2+128+EXACT*16;
}
interface SdfgiSourceBank{map:GPUBuffer;records:GPUBuffer;radiance:GPUBuffer;faceMap:GPUBuffer}
class WorldProbeAllocation extends GiGpuOwner{
 readonly field:GPUBuffer;readonly rays:GPUBuffer;readonly work:GPUBuffer;readonly args:GPUBuffer;
 readonly priority:GPUBuffer;readonly ranges:GPUBuffer;readonly slotToOrdinal:GPUBuffer;
 readonly banks:readonly [SdfgiSourceBank,SdfgiSourceBank];readonly compactCounters:GPUBuffer;readonly compactArgs:GPUBuffer;
 readonly nativeFaces:GPUBuffer;readonly nativeExtensions?:GPUBuffer;readonly nativeAllocation:GPUBuffer;readonly freeList:GPUBuffer;readonly usedNative:GPUBuffer;
 readonly sourceRays:GPUBuffer;readonly sourceWork:GPUBuffer;readonly sourceArgs:GPUBuffer;readonly sourceFacts:GPUBuffer;
 readonly tailRays:GPUBuffer;readonly tailWork:GPUBuffer;readonly tailArgs:GPUBuffer;
 constructor(device:GPUDevice,readonly slotCapacity:number,readonly solidCapacity:number,readonly nativeCapacity:number,readonly extended:boolean,accounting?:ResourceAccounting){
  super(device,"Transport/SDFGI directional world source and probe field",bytes(slotCapacity,solidCapacity,nativeCapacity,extended),accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   this.field=this.allocate("actual world direction moments and stratified observations",CAP*WORLD_PROBE_RECORD_BYTES,S);
   this.rays=this.allocate("cheap SDFGI angular directions",RAYS*GI_SCENE_RAY_BYTES,S);
   this.work=this.allocate("SDFGI actual directional results",(8+7*RAYS)*4,S);
   this.args=this.allocate("actual directional count",32,S|GPUBufferUsage.INDIRECT);
   this.priority=this.allocate("actual fresh and stable probe classes",CAP*12,S);
   this.ranges=this.allocate("actual contiguous angular bucket per probe",CAP*16,S);
   this.slotToOrdinal=this.allocate("actual primary surface slot identity",slotCapacity*4,S);
   const sourceBank=(name:string):SdfgiSourceBank=>({map:this.allocate(name+" actual cell to source",WORLD_PROBE_FINE_CELLS*4,S),records:this.allocate(name+" compact geometry cells",solidCapacity*SDFGI_VOXEL_SOLID_RECORD_BYTES,S),radiance:this.allocate(name+" six real source directions",solidCapacity*SDFGI_VOXEL_SOURCE_BYTES,S),faceMap:this.allocate(name+" compact physical Native face addresses",solidCapacity*6*4,S)});
   this.banks=[sourceBank("A"),sourceBank("B")];
   this.compactCounters=this.allocate("actual solid cell census",32,S);this.compactArgs=this.allocate("actual solid cell dispatch",32,S|GPUBufferUsage.INDIRECT);
   this.nativeFaces=this.allocate("retained actual source Native closures",nativeCapacity*SDFGI_SOURCE_NATIVE_FACE_BYTES,S);
   if(extended)this.nativeExtensions=this.allocate("retained actual source extended closures",nativeCapacity*SDFGI_SOURCE_NATIVE_EXT_BYTES,S);
   this.nativeAllocation=this.allocate("compact actual Native allocator",16,S);
   this.freeList=this.allocate("released actual Native slots",(nativeCapacity+1)*4,S);
   this.usedNative=this.allocate("retained actual Native occupancy",Math.ceil(nativeCapacity/32)*4,S);
   this.sourceRays=this.allocate("bounded actual source face queries",EXACT*GI_SCENE_RAY_BYTES,S);
   this.sourceWork=this.allocate("bounded source face work",(8+7*EXACT)*4,S);
   this.sourceArgs=this.allocate("source face dispatch",32,S|GPUBufferUsage.INDIRECT);
   this.sourceFacts=this.allocate("actual current source provenance",EXACT*16,S);
   this.tailRays=this.allocate("necessary unknown geometry queries",EXACT*GI_SCENE_RAY_BYTES,S);
   this.tailWork=this.allocate("actual necessary geometry tail",(8+7*EXACT)*4,S);
   this.tailArgs=this.allocate("actual necessary geometry dispatch",32,S|GPUBufferUsage.INDIRECT);
  }catch(e){void this.retire();throw e;}
 }
}
type Publication=Readonly<{allocation:WorldProbeAllocation;frame:number;physical:string;lighting:string;geometryRevision:number;casterRevision:number;mappingGeneration:number;sequence:number;slots:Uint32Array;sourceIndex:0|1;sourceGeneration:number;sourceCursor:number}>;
type PendingPublication=Publication&{readonly command:GPUCommandContext};
const sameSlots=(a:Uint32Array|undefined,b:Uint32Array)=>a!==undefined&&a.length===b.length&&a.every((v,i)=>v===b[i]);
// Authored material/geometry content is immutable across a physical VT slot
// remap. Actual Native exact routes reject missing required pages; a valid
// historical observation remains valid when its atlas address is evicted.
function physicalIdentity(input:WorldProbeLightingInput,_layout:number):string{
 const s=input.snapshot,e=input.physicalEpoch,m=s.fullMaterials;
 return [e.materialIdentity,e.materialRevision,m?.identity??0,m?.revision??0,m?.contentRevision??0].join("/");
}
function lightingIdentity(input:WorldProbeLightingInput):string{
 const e=input.physicalEpoch;
 return [input.lights.publicationRevision,input.physical?0:input.lights.authoredIbl.publicationRevision,e.environmentRevision,e.sunRevision,Number(input.physical),Number(input.solarEnabled),...input.sunDirection,input.sunCosHalfAngle,input.sunTanAngularRadius].join("/");
}

/** One persistent scene-owned physical world direction product. Geometry
 * support is camera-centered and scrolls in world space. Directional
 * source producers reuse actual Native materials and visibility, while
 * receiver-local ordinary trace consumes their radiance. The remaining
 * exact optical service has no ordinary per-hit source duplicate. */
export class WorldProbeTransport{
 private readonly geometry:WorldProbeSpatial;
 private allocation:WorldProbeAllocation|null=null;
 private psos:Programs|null=null;private compile:Promise<void>|null=null;
 private pending:Promise<void>|null=null;private retiring:Promise<void>=Promise.resolve();
 private transferLease:ReturnType<typeof acquireIncidentTransfer>|null=null;
 private transfer:Awaited<ReturnType<typeof acquireIncidentTransfer>["promise"]>|null=null;
 private transferPending:Promise<void>|null=null;
 private published:Publication|null=null;private encoding:PendingPublication|null=null;
 private stopped=false;private failure:unknown=null;
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){
  this.geometry=new WorldProbeSpatial(device,accounting,governor,wakeup);void device.lost.then(()=>this.destroy());
 }
 private require():WorldProbeAllocation{if(!this.allocation?.valid)throw new Error("World directional probe product unavailable");return this.allocation;}
 get capacity():number{return CAP;}
 get rayCapacity():number{return EXACT;}
 get spatial():GPUBuffer{return this.geometry.spatial;}
 get states():GPUBuffer{return this.geometry.states;}
 get field():GPUBuffer{return this.require().field;}
 get slotToOrdinal():GPUBuffer{return this.require().slotToOrdinal;}
 get transferView():GPUTextureView{if(!this.transfer?.valid)throw new Error("Native angular transfer unavailable");return this.transfer.view;}
 get physicalIdentity():string{return(this.encoding??this.published)?.physical??"";}
 get lightingIdentity():string{return(this.encoding??this.published)?.lighting??"";}
 get geometryRevision():number{return(this.encoding??this.published)?.geometryRevision??-1;}
 get mappingGeneration():number{return(this.encoding??this.published)?.mappingGeneration??0;}
 get usageEpoch():number{return((this.encoding??this.published)?.sequence??0)+1;}
 get byteLength():number{return(this.allocation?.byteLength??0)+this.geometry.byteLength;}
 get pendingWork():Promise<void>|null{return this.pending??this.compile??this.transferPending??this.geometry.pendingWork;}
 private release(a:WorldProbeAllocation):void{this.retiring=Promise.all([this.retiring,a.retire()]).then(()=>undefined);void this.retiring.then(()=>this.wakeup?.());}
 prepare(snapshot:WorldSceneQuerySnapshot):boolean{
  if(this.stopped||!snapshot.generation||!snapshot.query||!snapshot.epochsConsistent)return false;
  if(this.geometry.error)throw this.geometry.error;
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
  let maxSlot=1;for(const slot of snapshot.generation.source.physicalSlots)maxSlot=Math.max(maxSlot,slot+1);
  const old=this.allocation;
  const extended=snapshot.fullMaterials?.materials.secondaryExtended??false;
  if(!old?.valid||old.slotCapacity<maxSlot||old.extended!==extended){
   if(this.pending||this.encoding)return false;
   const count=Math.max(maxSlot,old?.slotCapacity??0);
   const limit=Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize);
   const native=Math.min(SOLID_CAP*2,Math.floor(limit/SDFGI_SOURCE_NATIVE_FACE_BYTES));
   const solid=Math.min(SOLID_CAP,Math.floor(limit/SDFGI_VOXEL_SOURCE_BYTES));
   const requested=bytes(count,solid,native,extended);
   if(count*4>this.device.limits.maxStorageBufferBindingSize)return false;
   if(this.governor&&requested>this.governor.transportAvailableBytes){
    if(old){this.release(old);this.allocation=null;this.published=null;}return false;
   }
   const create=async()=>{await this.retiring;return new WorldProbeAllocation(this.device,count,solid,native,extended,this.accounting);};
   const task=this.governor?this.governor.createTransportOwner(requested,create):create();
   this.pending=task.then(next=>{if(this.stopped){this.release(next);return;}const prev=this.allocation;this.allocation=next;this.published=null;if(prev)this.release(prev);});
   void this.pending.then(()=>{this.pending=null;this.wakeup?.();},e=>{this.pending=null;this.failure=e;this.wakeup?.();});
   return false;
  }
  return geometryReady&&!!this.psos&&!!this.transfer?.valid;
 }
 observe(command:GPUCommandContext):void{this.require().observe(command);this.geometry.observe(command);this.transfer?.observe(command);}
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
  if(!this.geometry.encode(command,snapshot,input.physicalEpoch,input.frameIndex,input.cameraPosition))return undefined;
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
  const sourceGeneration=this.geometry.geometryGeneration;
  const rebuild=reset||!previous||previous.sourceGeneration!==sourceGeneration;
  const sourceIndex:0|1=rebuild?(previous?.sourceIndex===0?1:0):previous!.sourceIndex;
  const bank=a.banks[sourceIndex];
  if(rebuild){
   command.clearBuffer(a.compactCounters);
   for(let level=0;level<4;level++){
    const cp=command.allocateTransientBufferAndLoad(Uint32Array.of(level,a.solidCapacity,0,0).buffer,GPUBufferUsage.UNIFORM);
    dispatch("actual compact directional sources",p.compact,[b(0,this.geometry.occupancy),b(1,bank.map),b(2,bank.records),b(3,a.compactCounters),b(4,cp)],8192);
   }
   const cp=command.allocateTransientBufferAndLoad(Uint32Array.of(0,a.solidCapacity,0,0).buffer,GPUBufferUsage.UNIFORM);
   dispatch("actual source extent",p.compactArgs,[b(2,bank.records),b(3,a.compactCounters),b(4,cp),b(5,a.compactArgs)],1);
   const replaceAll=reset||!previous||this.geometry.sourceReset;
   if(replaceAll){command.clearBuffer(a.nativeAllocation);command.clearBuffer(a.freeList);command.clearBuffer(bank.faceMap);}
   else{
    const former=a.banks[previous!.sourceIndex];const rp=new ArrayBuffer(SDFGI_VOXEL_SOURCE_REMAP_PARAMS_BYTES),ru=new Uint32Array(rp),ri=new Int32Array(rp),rf=new Float32Array(rp);
    const dirty=input.physicalEpoch.movingBounds;const dirtyValid=changedGeometry&&!!dirty&&dirty.min.length>=3&&dirty.max.length>=3&&[...dirty.min,...dirty.max].every(Number.isFinite);
    ru.set([0,Number(dirtyValid),a.nativeCapacity,0]);ri.set(this.geometry.cascadeShift,4);rf.set(this.geometry.cascadeOriginCells,20);
    const db=new Float32Array(dirtyValid?8:4);if(dirtyValid){db.set(dirty!.min.slice(0,3));db.set(dirty!.max.slice(0,3),4);}
    const remap=command.allocateTransientBufferAndLoad(rp,GPUBufferUsage.UNIFORM),dirtyBuf=command.allocateTransientBufferAndLoad(db.buffer,GPUBufferUsage.STORAGE);
    command.clearBuffer(a.usedNative);command.clearBuffer(a.freeList,0,4);
    const common=[b(0,remap),b(1,bank.records),b(2,a.compactCounters),b(3,former.map),b(4,former.records),b(5,dirtyBuf)];
    const run=(label:string,pipe:GPUComputePipeline,entries:GPUBindGroupEntry[])=>{const pass=command.beginComputePass({label},417);pass.setPipeline(pipe);pass.setBindGroup(0,this.device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries}));pass.dispatchWorkgroupsIndirect(a.compactArgs,0);pass.end();};
    run("SDFGI/retain actual world-space directional sources",p.remapSources,[...common,b(6,former.radiance),b(7,bank.radiance)]);
    run("SDFGI/retain actual Native source faces",p.remapNative,[...common,b(8,former.faceMap),b(9,bank.faceMap),b(10,a.usedNative)]);
    dispatch("actual released source faces",p.freeNative,[b(0,remap),b(10,a.usedNative),b(11,a.freeList),b(12,a.nativeAllocation)],Math.ceil(a.nativeCapacity/64));
   }
  }
  if(reset||!previous||(rebuild&&this.geometry.sourceReset)||changedLighting){const pass=command.beginComputePass({label:"SDFGI/invalidate changed physical source radiance"},417);pass.setPipeline(p.clearSource);pass.setBindGroup(0,this.device.createBindGroup({layout:p.clearSource.getBindGroupLayout(0),entries:[b(3,a.compactCounters),b(6,bank.radiance)]}));pass.dispatchWorkgroupsIndirect(a.compactArgs,0);pass.end();}
  const sourceCursor=previous?(previous.sourceCursor+EXACT)>>>0:0;
  const sr=new ArrayBuffer(80),su=new Uint32Array(sr),sf=new Float32Array(sr);
  su.set([sourceCursor,sequence,EXACT,0]);sf.set(this.geometry.cascadeOriginCells,4);
  const sp=command.allocateTransientBufferAndLoad(sr,GPUBufferUsage.UNIFORM);
  const sourceMeta=(relight:boolean)=>({facts:a.sourceFacts,nativeFaces:a.nativeFaces,nativeExtensions:a.nativeExtensions,faceMap:bank.faceMap,allocation:a.nativeAllocation,freeList:a.freeList,relight});
  for(const relight of [true,false]){
   command.clearBuffer(a.sourceWork,0,32);
   const request=relight?p.relightRequest:p.sourceRequest;
   dispatch(relight?"retained actual source relight":"actual new directional sources",request,[b(0,sp),b(1,bank.records),b(2,a.compactCounters),b(3,a.sourceWork),b(4,a.sourceRays),b(5,a.nativeFaces),b(6,bank.faceMap)],Math.ceil(EXACT/64));
   dispatch("actual source face counts",p.dispatch,[b(0,a.sourceWork),b(1,a.sourceArgs)],1);
   resolve({rays:a.sourceRays,work:a.sourceWork,args:a.sourceArgs,count:EXACT,field:a.field,params,source:sourceMeta(relight)});
   const pass=command.beginComputePass({label:"SDFGI/publish actual directional source"},417);pass.setPipeline(p.sourcePublish);pass.setBindGroup(0,this.device.createBindGroup({layout:p.sourcePublish.getBindGroupLayout(0),entries:[b(0,a.sourceWork),b(1,bank.records),b(2,a.sourceFacts),b(3,bank.radiance)]}));pass.dispatchWorkgroupsIndirect(a.sourceArgs,0);pass.end();
  }
  command.clearBuffer(a.work,0,32);
  dispatch("actual fresh and variance classification",p.select,[b(0,params),b(1,this.states),b(2,a.field),b(3,a.work),b(4,a.priority),b(5,a.ranges)],Math.ceil(CAP/64));
  dispatch("actual bounded angular work",p.request,[b(0,params),b(1,this.states),b(2,a.field),b(3,a.work),b(4,a.priority),b(5,a.ranges),b(6,a.rays)],Math.ceil(CAP/64));
  dispatch("actual compact dispatch",p.dispatch,[b(0,a.work),b(1,a.args)],1);
  this.resolveSdf(input,{rays:a.rays,work:a.work,args:a.args,count:RAYS,field:a.field,params},bank,resolve);
  dispatch("actual directional radiance publication",p.publish,[b(0,params),b(1,a.ranges),b(2,a.field),b(3,a.work),b(4,a.rays)],Math.ceil(CAP/64));
  const receipt:PendingPublication={allocation:a,frame,physical,lighting,geometryRevision,casterRevision:input.physicalEpoch.casterRevision,mappingGeneration:input.textureMappingGeneration,sequence,slots:slots.slice(),sourceIndex,sourceGeneration,sourceCursor,command};
  this.encoding=receipt;command.observeSubmission({
   submitted:()=>{if(this.encoding===receipt){this.published=receipt;this.encoding=null;}},
   aborted:()=>{if(this.encoding===receipt)this.encoding=null;},
   failed:()=>{if(this.encoding===receipt){this.published=null;this.encoding=null;}}
  });
  command.diagnostics?.hostFact("transport.worldProbeCapacity",CAP);command.diagnostics?.hostFact("transport.worldProbeRayCapacity",RAYS);
  command.diagnostics?.hostFact("transport.worldProbeSpatialBytes",this.geometry.byteLength);command.diagnostics?.hostFact("transport.worldProbeLightingBytes",a.byteLength);
  return{field:a.field};
 }
 /** Real ordinary geometry/lighting product. No Native evaluation at a
  * represented distance-field hit; only actual unresolved geometry receives
  * the bounded independent exact optical service. */
 private resolveSdf(input:WorldProbeLightingInput,work:WorldProbeWork,bank:SdfgiSourceBank,resolve:(work:WorldProbeWork)=>void):void{
  const a=this.require(),p=this.psos!,command=input.command;
  const sky=input.physical?input.environment?.ibl:input.lights.authoredIbl;
  if(!sky)throw new Error("SDFGI requires actual scene radiance source");
  const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const params=command.allocateTransientBufferAndLoad(Uint32Array.of(work.count,Number(!!work.viewField),0,0).buffer,GPUBufferUsage.UNIFORM);
  let pass=command.beginComputePass({label:"SDFGI/actual ordinary directional transport"},417);pass.setPipeline(p.sdfTrace);pass.setBindGroup(0,this.device.createBindGroup({layout:p.sdfTrace.getBindGroupLayout(0),entries:[b(0,params),b(1,work.rays),b(2,work.work),b(3,this.geometry.cascades),b(4,this.geometry.occupancy),b(5,this.geometry.distance),b(6,bank.map),b(7,bank.records),b(8,bank.radiance),b(9,this.geometry.spatial),{binding:10,resource:sky.views.specular},{binding:11,resource:sky.sampler}]}));pass.dispatchWorkgroupsIndirect(work.args,0);pass.end();
  const tp=command.allocateTransientBufferAndLoad(Uint32Array.of(work.count,EXACT,input.frameIndex>>>0,0).buffer,GPUBufferUsage.UNIFORM);
  command.clearBuffer(a.tailWork,0,32);
  pass=command.beginComputePass({label:"SDFGI/actual necessary precise geometry"},417);pass.setPipeline(p.tailCompact);pass.setBindGroup(0,this.device.createBindGroup({layout:p.tailCompact.getBindGroupLayout(0),entries:[b(0,tp),b(1,work.work),b(2,work.rays),b(3,a.tailWork),b(4,a.tailRays)]}));pass.dispatchWorkgroupsIndirect(work.args,0);pass.end();
  pass=command.beginComputePass({label:"SDFGI/actual residual extent"},417);pass.setPipeline(p.dispatch);pass.setBindGroup(0,this.device.createBindGroup({layout:p.dispatch.getBindGroupLayout(0),entries:[b(0,a.tailWork),b(1,a.tailArgs)]}));pass.dispatchWorkgroups(1);pass.end();
  resolve({rays:a.tailRays,work:a.tailWork,args:a.tailArgs,count:EXACT,field:work.field,params:work.params,viewResidual:!!work.viewField});
  pass=command.beginComputePass({label:"SDFGI/merge actual necessary precise geometry"},417);pass.setPipeline(p.tailMerge);pass.setBindGroup(0,this.device.createBindGroup({layout:p.tailMerge.getBindGroupLayout(0),entries:[b(0,tp),b(1,work.work),b(2,a.tailWork)]}));pass.dispatchWorkgroupsIndirect(a.tailArgs,0);pass.end();
 }
 resolveView(input:WorldProbeLightingInput,work:WorldProbeWork,resolve:(work:WorldProbeWork)=>void):void{
  const current=this.encoding??this.published;if(!current||!work.viewField)throw new Error("SDFGI current physical source unavailable");
  this.resolveSdf(input,work,current.allocation.banks[current.sourceIndex],resolve);this.publishLocal(input.command,work);
 }
 publishLocal(command:GPUCommandContext,work:WorldProbeWork):void{
  if(!work.viewField||!work.proposalInverse||!this.psos)throw new Error("Actual local angular result unavailable");
  const p=this.psos.publishView,b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const params=command.allocateTransientBufferAndLoad(Uint32Array.of(this.usageEpoch,0,0,0).buffer,GPUBufferUsage.UNIFORM);
  const pass=command.beginComputePass({label:"SDFGI/publish actual receiver-local directional observations"},414);
  pass.setPipeline(p);pass.setBindGroup(0,this.device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[b(0,work.work),b(1,work.rays),b(3,work.field),b(5,params),b(6,work.proposalInverse)]}));
  pass.dispatchWorkgroupsIndirect(work.args,0);pass.end();
 }
 destroy():void{
  if(this.stopped)return;this.stopped=true;this.transferLease?.release();this.transferLease=null;this.transfer=null;
  this.geometry.destroy();const a=this.allocation;this.allocation=null;this.encoding=null;this.published=null;if(a)this.release(a);
 }
 async retire():Promise<void>{const pending=this.pending;this.destroy();await pending?.catch(()=>undefined);await Promise.all([this.retiring,this.geometry.retire()]);}
}
