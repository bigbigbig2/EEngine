import {planTransportDomain} from "../gi/TransportDomainPlan.js";
import {captureAmortizationOff,captureSceneFieldCandidate} from "../../devtools/CaptureOverrides.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { FogFrame } from "../environment/FogView.js";
import type { GiSurfaceCache,GiCurrentLightingFieldResources } from "../gi/GiSurfaceCache.js";
import { giMaterialsEncodeInterposed } from "../gi/GiSceneMaterials.js";
import type { GiLightGridResources } from "../gi/GiLightGrid.js";
import {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  qualificationForSecondaryTaskState,
  verifySecondaryRequestClosure,
  type SecondaryDomainTaskReceipt,
  type SecondaryMediumBounds,
  type SecondaryTransport,
  type SecondaryTransportInput,
  type SecondaryTransportEncoding,
  type GlassOpticalHistoryOwner
} from "../gi/SecondaryTransport.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { GLASS_RASTER_FALLBACK_ARGS_WGSL,glassRasterOpticalSourceWgsl } from "../../shaders/lighting/glass_raster_optical_source.js";
import { staticOpticalDistributionKey,sameStaticOpticalDistribution,type StaticOpticalDistributionKey } from "../gi/StaticOpticalDistribution.js";
import {opticalGeometryPublication,opticalGeometryDelta,type OpticalGeometryPublication,type OpticalGeometryDelta} from "../gi/OpticalReplayProof.js";
import { GI_FORWARD_MATERIAL_CLEAR_WGSL } from "../../shaders/gi/gi_forward_incident.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_OPTICAL_SAMPLE_BYTES,GI_OPTICAL_CONNECTION_BYTES,GI_OPTICAL_ADAPTIVE_BYTES } from "../../shaders/gi/gi_optical_sample.js";
import { GLASS_SECONDARY_CLASSIFY,GLASS_SECONDARY_ARGS,GLASS_SECONDARY_SEED,GLASS_SECONDARY_SEED_CANDIDATE,GLASS_SECONDARY_QUALIFY,GLASS_SECONDARY_APPLY,GLASS_SECONDARY_SEAM_MARK,GLASS_SECONDARY_CLASSIFY_HISTORY,GLASS_SECONDARY_APPLY_HISTORY,GLASS_SECONDARY_QUALIFY_COMPACT,GLASS_SECONDARY_SEAM_MARK_COMPACT,GLASS_SECONDARY_CLASSIFY_PILOTS,GLASS_ADAPTIVE_PILOT_PUBLISH,GLASS_ADAPTIVE_REPAIR,GLASS_ADAPTIVE_MERGE_COUNTS } from "../../shaders/lighting/glass_secondary_transport.js";
import {GLASS_CONNECTION_GENERATE,GLASS_CONNECTION_RESOLVE,GLASS_CONNECTION_BALANCE,GLASS_CONNECTION_TAIL} from "../../shaders/lighting/glass_optical_connection.js";
import type { SolidGlassRefractionEncodeInput } from "./SolidGlassRefractionPass.js";

import {GlassReceiverBatchLease,type GlassReceiverBatch,type GlassReceiverBatchService,type GlassReceiverBatchOutput} from "./GlassReceiverBatch.js";
export type {GlassReceiverBatch,GlassReceiverBatchService} from "./GlassReceiverBatch.js";

export interface GlassSharedTransportInput {
 readonly owner:SecondaryTransport; readonly worldQuery:WorldSceneQuerySnapshot;readonly lights:GPULightCollection;
 readonly lightGrid:GiLightGridResources|null;readonly physical:PhysicalEnvironmentView|null;readonly authoredEnvironment:GPUTextureView|null;
 readonly environmentSource?:import("../gi/SecondaryTransport.js").SecondaryEnvironmentSource;readonly directEnvironment?:boolean;
 readonly cache:GiSurfaceCache["lookupResources"]|null;readonly physicalChartCache?:GiSurfaceCache["lookupResources"]|null;readonly visibilityEnabled:boolean;readonly frameIndex:number;readonly referenceCamera:readonly[number,number,number];
 readonly serviceReceiverBatch?:GlassReceiverBatchService;
 /** Actual same-depth Native optical receiver publication. */
 readonly opticalClosure?:GPUTexture;readonly rasterOpticalSourceBuffer?:GPUBuffer;readonly lightingField?:GiCurrentLightingFieldResources|null;readonly visibleLighting?:import("../gi/SecondaryTransport.js").SecondaryVisibleLightingInput|null;readonly broadWorld?:import("../gi/GiWorldSdf.js").GiWorldSdf|null;readonly broadUncertainRisk?:import("../gi/GiBroadUncertainRisk.js").GiBroadUncertainRiskResources;readonly allSceneBounds?:import("../gi/GiBroadUncertainRisk.js").GiBroadUncertainRiskResources;readonly broadUncertainBounds?:import("../gi/GiBroadUncertainBounds.js").GiBroadUncertainBounds;
 /** Frozen current Native source slots with fully uniform actual optical closure. */
 readonly uniformOpticalSurfaceSlots?:ReadonlySet<number>|null;readonly allowPhysicalChart?:boolean;
 readonly fog?:FogFrame|null;readonly mediumEnabled?:boolean;readonly descriptorHeap:GPUBuffer;readonly sourceInstances:GPUBuffer;readonly orthographic:boolean;readonly primaryVacuumQualified:boolean;readonly currentAuthoredOpticalContent?:boolean;readonly mediumBounds?:SecondaryMediumBounds;
}
export interface GlassRasterActivationEvidence {
 readonly commandId:number;
 readonly lightingFieldPresent:boolean;
 /** CPU resource/profile readiness, not per-pixel source qualification. */
 readonly rasterReady:boolean;
 readonly rasterActive:boolean;
 readonly blockedReasons:readonly string[];
 readonly materialRouteCount?:number;
 readonly geometryBankCount?:number;
 readonly requiredStorageBindings?:number;
 readonly availableStorageBindings:number;
}
type Pipelines=readonly GPUComputePipeline[];
const pipelineCache=new WeakMap<GPUDevice,{ready:Pipelines|null;promise:Promise<Pipelines>}>();
function prepare(device:GPUDevice){
 let task=pipelineCache.get(device);
 if(!task){const t={ready:null as Pipelines|null,promise:Promise.all([GLASS_SECONDARY_CLASSIFY,GLASS_SECONDARY_ARGS,GLASS_SECONDARY_SEED,GLASS_SECONDARY_QUALIFY,GLASS_SECONDARY_APPLY,GI_FORWARD_MATERIAL_CLEAR_WGSL,GLASS_SECONDARY_SEAM_MARK].map((code,i)=>PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Glass actual secondary adapter "+i,layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}}),"Glass actual secondary adapter "+i)))};
 t.promise.then(p=>{t.ready=p;},()=>{pipelineCache.delete(device);});pipelineCache.set(device,t);task=t;}
 return task;
}
const compactPipelineCache=new WeakMap<GPUDevice,{ready:Pipelines|null;promise:Promise<Pipelines>}>();
function prepareCompact(device:GPUDevice){
 let task=compactPipelineCache.get(device);
 if(!task){
   const t={ready:null as Pipelines|null,promise:Promise.all([GLASS_SECONDARY_QUALIFY_COMPACT,GLASS_SECONDARY_SEAM_MARK_COMPACT].map((code,i)=>PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Glass compact actual receiver adapter "+i,layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}}),"Glass compact actual receiver adapter "+i)))};
   t.promise.then(p=>{t.ready=p;},()=>{compactPipelineCache.delete(device);});compactPipelineCache.set(device,t);task=t;
 }
 return task;
}
const candidateSeedCache=new WeakMap<GPUDevice,{ready:GPUComputePipeline|null;promise:Promise<GPUComputePipeline>}>();
function prepareCandidateSeed(device:GPUDevice){
 let task=candidateSeedCache.get(device);
 if(!task){
   const t={ready:null as GPUComputePipeline|null,promise:PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Glass current raster candidate seed",layout:"auto",compute:{module:device.createShaderModule({code:GLASS_SECONDARY_SEED_CANDIDATE}),entryPoint:"main"}}),"Glass current raster candidate seed")};
   t.promise.then(p=>{t.ready=p;},()=>{candidateSeedCache.delete(device);});candidateSeedCache.set(device,t);task=t;
 }
 return task;
}
const adaptivePipelineCache=new WeakMap<GPUDevice,{ready:Pipelines|null;promise:Promise<Pipelines>}>();
function prepareAdaptive(device:GPUDevice){
 let task=adaptivePipelineCache.get(device);
 if(!task){
   const t={ready:null as Pipelines|null,promise:Promise.all([GLASS_SECONDARY_CLASSIFY_PILOTS,GLASS_ADAPTIVE_PILOT_PUBLISH,GLASS_ADAPTIVE_REPAIR,GLASS_ADAPTIVE_MERGE_COUNTS].map((code,i)=>PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Glass current independent pilot/repair "+i,layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}}),"Glass current independent pilot/repair "+i)))};
   t.promise.then(v=>{t.ready=v;},()=>{adaptivePipelineCache.delete(device);});adaptivePipelineCache.set(device,t);task=t;
 }
 return task;
}
class GlassCurrentPilotOwner extends GiGpuOwner{
 static bytes(width:number,height:number,slotCapacity:number):number{
   return Math.max(16,Math.ceil(width/2)*Math.ceil(height/2)*96)+16+Math.max(16,(slotCapacity+1)*4);
 }
 readonly records:GPUBuffer;readonly receipt:GPUBuffer;readonly slots:GPUBuffer;
 private stampEpoch=-1;
 constructor(device:GPUDevice,readonly width:number,readonly height:number,readonly slotCapacity:number,accounting?:ResourceAccounting){
   super(device,"Glass current independent pilot/repair",GlassCurrentPilotOwner.bytes(width,height,slotCapacity),accounting);
   const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
   try{
     this.records=this.allocate("current pilot signal/geometry/independent production radiance",Math.ceil(width/2)*Math.ceil(height/2)*96,storage);
     this.receipt=this.allocate("exact first phase actual count",16,storage);
     this.slots=this.allocate("current frozen uniform optical source proof",(slotCapacity+1)*4,storage);
   }catch(error){this.destroy();throw error;}
 }
 begin(command:GPUCommandContext,slots:readonly number[]):void{
   this.observe(command);
   // Per-current-command stamp avoids clearing the dense half-grid every
   // frame. Clear once per 16-bit stamp generation, even after skipped
   // frames/aborted commands; the stamped records never authorize old RGB.
   const epoch=Math.floor(command.id/65536);
   if(epoch!==this.stampEpoch){command.clearBuffer(this.records);this.stampEpoch=epoch;}
   command.observeSubmission({submitted:()=>{},aborted:()=>{this.stampEpoch=-1;},failed:()=>{this.stampEpoch=-1;}});
   const words=new Uint32Array(Math.max(4,slots.length+1));words[0]=slots.length;words.set(slots,1);command.writeBuffer(this.slots,0,words.buffer,0,words.byteLength);
 }
}
const historyPipelineCache=new WeakMap<GPUDevice,{ready:Pipelines|null;promise:Promise<Pipelines>}>();
function prepareHistory(device:GPUDevice){
 let task=historyPipelineCache.get(device);
 if(!task){const t={ready:null as Pipelines|null,promise:Promise.all([GLASS_SECONDARY_CLASSIFY_HISTORY,GLASS_SECONDARY_APPLY_HISTORY].map((code,i)=>PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Static sparse glass history "+i,layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}}),"Static sparse glass history "+i)))};
 t.promise.then(p=>{t.ready=p;},()=>{historyPipelineCache.delete(device);});historyPipelineCache.set(device,t);task=t;}
 return task;
}
const connectionPipelineCache=new WeakMap<GPUDevice,{ready:Pipelines|null;promise:Promise<Pipelines>}>();
function prepareConnection(device:GPUDevice){
 let task=connectionPipelineCache.get(device);
 if(!task){
   const t={ready:null as Pipelines|null,promise:Promise.all([GLASS_CONNECTION_GENERATE,GLASS_CONNECTION_TAIL,GLASS_CONNECTION_RESOLVE,GLASS_CONNECTION_BALANCE].map((code,i)=>
     PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Actual reciprocal Glass connection "+i,layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}}),"Actual reciprocal Glass connection "+i)))};
   t.promise.then(p=>{t.ready=p;},()=>{connectionPipelineCache.delete(device);});connectionPipelineCache.set(device,t);task=t;
 }
 return task;
}
const rasterFrontPipelines=new WeakMap<GPUDevice,Map<number,{ready:Pipelines|null;promise:Promise<Pipelines>}>>();
function prepareRasterFront(device:GPUDevice,banks:number){
 let map=rasterFrontPipelines.get(device);if(!map){map=new Map();rasterFrontPipelines.set(device,map);}
 let task=map.get(banks);
 if(!task){
   const t={ready:null as Pipelines|null,promise:Promise.all([glassRasterOpticalSourceWgsl(banks),GLASS_RASTER_FALLBACK_ARGS_WGSL].map((code,i)=>PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Glass actual raster source and world fallback "+i,layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}}),"Glass actual raster source and world fallback "+i)))};
   t.promise.then(p=>{t.ready=p;},()=>map!.delete(banks));map.set(banks,t);task=t;
 }return task;
}
class GlassRasterFrontOwner extends GiGpuOwner{
 static bytes(lanes:number):number{return (lanes+4)*4+32+16;}
 readonly route:GPUBuffer;readonly args:GPUBuffer;readonly frameRoute:GPUBuffer;
 constructor(device:GPUDevice,readonly lanes:number,accounting?:ResourceAccounting){
   super(device,"Glass current raster entry",GlassRasterFrontOwner.bytes(lanes),accounting);
   const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
   try{
     this.route=this.allocate("actual selected world fallback lanes",(lanes+4)*4,storage);
     this.args=this.allocate("actual selected world fallback args",32,storage|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM);
     this.frameRoute=this.allocate("actual raster/world entry counts",16,storage);
   }catch(error){this.destroy();throw error;}
 }
}
export class GlassSecondaryTransport extends GiGpuOwner{
 private history:GlassOpticalHistoryOwner|null=null;
 private rasterFront:GlassRasterFrontOwner|null=null;
 lastRasterRouting:GPUBuffer|undefined;
 lastRasterActivation:GlassRasterActivationEvidence|null=null;
 private adaptive:GlassCurrentPilotOwner|null=null;
 private historyKey:StaticOpticalDistributionKey|null=null;
 private previousOpticalGeometry:OpticalGeometryPublication|null=null;
 /** Same-command geometric-change receipt. No radiance or path qualification. */
 lastOpticalGeometryDelta:OpticalGeometryDelta|null=null;
 lastHistoryCandidate=false;
 /** Candidate scheduled, not actual reconstructed output. */
 lastAdaptiveCandidate=false;
 /** Capture-only actual same-command output; not an E/T product signature. */
 lastOpticalConnectionReceipt:{commandId:number;guide:GPUBuffer;logicalCount:number;args:GPUBuffer;originalArgs:GPUBuffer;frontier:GPUBuffer}|null=null;
 override retire():Promise<void>{const history=this.history,adaptive=this.adaptive,raster=this.rasterFront;this.rasterFront=null;this.history=null;this.adaptive=null;this.historyKey=null;return Promise.all([super.retire(),history?.retire(),adaptive?.retire(),raster?.retire()]).then(()=>undefined);}
 private releaseHistory():void{const old=this.history;this.history=null;this.historyKey=null;if(old)void old.retire();}

 static prepare(device:GPUDevice):Promise<void>{void prepareCompact(device).promise.catch(()=>undefined);if(device.limits.maxStorageBuffersPerShaderStage>=8)void prepareCandidateSeed(device).promise.catch(()=>undefined);return prepare(device).promise.then(()=>undefined);}
 readonly opticalPending:GPUBuffer;readonly count:GPUBuffer;private readonly params:GPUBuffer;private readonly tiles:GPUBuffer;private readonly args:GPUBuffer;private readonly zero:GPUBuffer;
 lastTaskReceipt: SecondaryDomainTaskReceipt | null = null;
 /** Conservative allocation bound, not the actual GPU fresh-request count. */
 static receiverCapacityFor(width:number,height:number,activeTilesHint?:number,certifiedReceiverPixels?:number):number{
   if(Number.isSafeInteger(certifiedReceiverPixels)&&certifiedReceiverPixels!>0)return Math.min(width*height,certifiedReceiverPixels!);
   const viewportTiles=Math.ceil(width/8)*Math.ceil(height/8);
   const hint=Number.isSafeInteger(activeTilesHint)&&activeTilesHint!>0?activeTilesHint!:viewportTiles;
   return Math.min(width*height,Math.min(viewportTiles,Math.max(4,hint))*64);
 }
 static allocationBytes(receiverCapacity:number):number{return Math.max(16,receiverCapacity*4)+352;}
 constructor(device:GPUDevice,readonly tileCapacity:number,readonly receiverCapacity:number,accounting?:ResourceAccounting){
 super(device,"Actual Glass primary adapter",GlassSecondaryTransport.allocationBytes(receiverCapacity),accounting);
 try{
 const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 this.opticalPending=this.allocate("actual unresolved and provisional optical pixels",32,storage);
 this.params=this.allocate("actual primary frame and previous projection",240,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 this.tiles=this.allocate("compact actual fresh raster receivers",receiverCapacity*4,storage);
 this.count=this.allocate("actual tile count",16,storage);
 this.args=this.allocate("actual chunk count",48,storage|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM);
 this.zero=this.allocate("unavailable outgoing",16,storage);
 }catch(error){this.destroy();throw error;}
 }
 encode(input:SolidGlassRefractionEncodeInput,context:GlassSharedTransportInput,dummyMotion:GPUTextureView,dummyMotionOut:GPUTextureView):boolean{
 const command=input.command,world=context.worldQuery,query=world.query,active=world.fullMaterials,materials=active?.materials;
 const currentOpticalGeometry=opticalGeometryPublication(world);
 const geometryDelta=opticalGeometryDelta(this.previousOpticalGeometry,currentOpticalGeometry,command);
 this.lastOpticalGeometryDelta=geometryDelta;
 const rasterBase={commandId:command.id,lightingFieldPresent:!!context.lightingField,availableStorageBindings:this.device.limits.maxStorageBuffersPerShaderStage};
 const rasterEvidence=(rasterReady:boolean,rasterActive:boolean,blockedReasons:readonly string[],details:Partial<GlassRasterActivationEvidence>={})=>{
   this.lastRasterActivation=Object.freeze({...rasterBase,...details,rasterReady,rasterActive,blockedReasons:Object.freeze([...blockedReasons])});
 };
 rasterEvidence(false,false,["glass adapter not yet admitted"]);
 const previousHistoryKey=this.historyKey;this.historyKey=null;this.lastHistoryCandidate=false;this.lastAdaptiveCandidate=false;this.lastRasterRouting=undefined;this.lastOpticalConnectionReceipt=null;
 if(!input.enableStaticOpticalHistory)this.releaseHistory();

 const recordGlassReceipt = (
   taskState: SecondaryDomainTaskReceipt["taskState"],
   sampleQualification: SecondaryDomainTaskReceipt["sampleQualification"],
   requestedCount: number,
   admittedCount: number,
   encodedWaves: number,
   reason: string | null
 ): void => {
   const clampedAdmitted = Math.min(requestedCount, Math.max(0, admittedCount));
   const cpuEncodedCount = clampedAdmitted;
   const pendingLanes = Math.max(0, requestedCount - clampedAdmitted);
   const closure =
     requestedCount > 0
       ? verifySecondaryRequestClosure({
           requested: requestedCount,
           exactComplete: taskState === SECONDARY_TASK_STATE.COMPLETE ? clampedAdmitted : 0,
           knownZero: 0,
           rrTerminated: 0,
           qualifiedApprox: 0,
           partial: 0,
           cpuEncodedUnverified:
             taskState !== SECONDARY_TASK_STATE.COMPLETE &&
             taskState !== SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION
               ? cpuEncodedCount
               : 0,
           waitDependency:
             taskState === SECONDARY_TASK_STATE.WAIT_DEPENDENCY ? pendingLanes : 0,
           waitBudget:
             taskState === SECONDARY_TASK_STATE.WAIT_BUDGET ||
             taskState === SECONDARY_TASK_STATE.CPU_ENCODED ||
             taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ||
             taskState === SECONDARY_TASK_STATE.COMPLETE ||
             taskState === SECONDARY_TASK_STATE.RUNNABLE
               ? pendingLanes
               : 0,
           inCommandContinuation:
             taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ? clampedAdmitted : 0,
           queuedReplay:
             taskState === SECONDARY_TASK_STATE.QUEUED_REPLAY ? pendingLanes : 0,
           unsupported:
             taskState === SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY ? pendingLanes : 0,
           invalid:
             taskState === SECONDARY_TASK_STATE.INVALID_INPUT ? pendingLanes : 0,
           cancelledStale:
             taskState === SECONDARY_TASK_STATE.CANCELLED_STALE ? pendingLanes : 0
         })
       : null;
   const receipt: SecondaryDomainTaskReceipt = Object.freeze({
     domain: "glass",
     commandId: command.id,
     taskState,
     sampleQualification,
     requestedCount,
     cpuEncodedCount,
     admittedCount: clampedAdmitted,
     gpuWorkState: cpuEncodedCount > 0 ? "gpu-indirect-unread" : "not-encoded",
     gpuActualWorkCount: null,
     gpuCompletedCount: null,
     gpuPendingCount: null,
     gpuContinuationCount: null,
     encodedWaves,
     reason,
     closure
   });
   if(reason&&this.lastRasterActivation?.blockedReasons[0]==="glass adapter not yet admitted")rasterEvidence(false,false,[reason]);
   this.lastTaskReceipt = receipt;
   context.owner.recordDomainTaskReceipt(command, receipt, "glass-primary");
 };
 const viewportTiles=Math.ceil(input.width/8)*Math.ceil(input.height/8);
 const desiredHint=Number.isSafeInteger(input.maxActiveTilesHint)&&input.maxActiveTilesHint!>0?input.maxActiveTilesHint!:viewportTiles;
 const desiredTiles=Math.min(viewportTiles,this.tileCapacity,Math.max(4,desiredHint));
 const requestedUpper=GlassSecondaryTransport.receiverCapacityFor(input.width,input.height,input.maxActiveTilesHint,input.maxReceiverPixelsHint);
 if(!this.valid||world.command!==command||!world.epochsConsistent||!world.ready||!query||!materials?.secondaryExact||!materials.secondaryDielectric){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass exact world or dielectric material unavailable");
   return false;
 }
 if(!query.standaloneTraceSupported){
   recordGlassReceipt(SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY, SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED, requestedUpper, 0, 0, "glass standalone exact trace profile unsupported");
   return false;
 }
 if(!query.standaloneTraceReady){
   void query.ensureStandaloneTrace().catch(()=>undefined);
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass standalone exact trace compiling");
   return false;
 }
 const p=prepare(this.device).ready;
 if(!p){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass secondary adapter pipelines compiling");
   return false;
 }
 if(requestedUpper>this.receiverCapacity){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_BUDGET,SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,requestedUpper,0,0,"glass compact receiver capacity unavailable");return false;
 }
 const desired=requestedUpper;
 // The actual certified receiver envelope, one coherent primary frontier
 // where real resource admission permits. Never limit a direct exact
 // material span to the old 16K/98K material ticket queue.
 const zeroAlpha=query.hasQualifiedZeroAlphaGeometry(command)&&!captureAmortizationOff("revert.transport-exact-zero-alpha");
 const materialSpan=zeroAlpha?materials.secondaryDirectSpanCapacity:materials.hitCapacity;
 const wants=Math.min(materialSpan,Math.max(64,Math.ceil(desired/64)*64));
 const medium=context.mediumEnabled===true||context.fog?.enabled===true;
 const requiresLocal=(context.lights.source?.elements.length??0)>0||(context.directEnvironment??context.physical!==null);
 // Choose one largest complete real storage span. Group admission includes
 // current query/material, local visibility, bounds and fenced replacements.
 // During current command execution, borrow the active complete shared span
 // first. A changing conservative glass hull must not replace live reflection
 // or GI scratch mid-command, strand the consumers, or demand a new PSO.
 // The complete hull is serviced in current batches when the ready span is
 // smaller. Only a genuinely absent compatible product needs cold admission.
 let ready=context.owner.admittedReflectionChunkCapacity(world,materials,medium,requiresLocal,context.mediumBounds);
 if(ready<64){
   const affordable=context.owner.affordableGiSourceCapacity(world,materials,medium,requiresLocal,wants,()=>0,context.mediumBounds);
   const span=Math.floor(affordable/64)*64;
   if(span>0)context.owner.reserveReflectionChunk(world,materials,medium,requiresLocal,span,0,context.mediumBounds);
   ready=context.owner.admittedReflectionChunkCapacity(world,materials,medium,requiresLocal,context.mediumBounds);
 }
 const target=Math.min(wants,Math.floor(ready/64)*64);
 const scratch=target>0?context.owner.preparePrimary(command,target,false,materials.secondaryRecordBytes,materials.secondaryDielectric,medium,materials.hasSourceHeight,zeroAlpha):null;
 if(!scratch){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_BUDGET, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass primary secondary transport scratch unavailable");
   return false;
 }
 // The actual common admission owns raw fact/material capacity. Never bind
 // footer-bearing compact records to the old 192B/parallel extension path.
 if(scratch.compactFacts!==scratch.compactMaterials){
   recordGlassReceipt(SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY,SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED,requestedUpper,0,0,"glass compact fact/material profile mismatch");return false;
 }
 const compact=scratch.compactFacts&&scratch.compactMaterials;
 const compactP=compact?prepareCompact(this.device).ready:null;
 const captureConnection=captureAmortizationOff("candidate.transport-optical-reconnect");
 if(compact&&captureConnection){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY,SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,requestedUpper,0,0,"glass reciprocal diagnostic requires full material/query owner");return false;
 }
 const seamState=compact?query.rasterOwnerReplayCompactState(false):query.rasterOwnerReplayState(materials.hasSourceHeight);
 if(seamState==="pending"||(compact&&!compactP)){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY,SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,requestedUpper,0,0,"glass actual raster-owner seam/compact adapter compiling");return false;
 }
 if(compact&&seamState!=="ready"){
   recordGlassReceipt(SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY,SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED,requestedUpper,0,0,"glass compact profile lacks actual raster-owner seam capability");return false;
 }
 const batch=Math.floor(Math.min(scratch.capacity,materialSpan,wants)/64)*64;
 if(batch<64){
   recordGlassReceipt(SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY, SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED, requestedUpper, 0, 0, "glass material/scratch capacity below one 8x8 tile");
   return false;
 }
 const lanes=batch;
 const feedback=materials.virtual||materials.secondaryVirtual?active!.acquireVtQueryFeedback(command):undefined;
 if((materials.virtual||materials.secondaryVirtual)&&feedback===undefined){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass virtual texture feedback unavailable");
   return false;
 }
 const rasterGeometry = query.geometryAttributeResources;
 const spawn = query.rasterSpawnRows;
 const bankCount = rasterGeometry?.bankCount ?? 0;
 const materialRouteCount = materials.compactRoutePacketCount(query);
 const rasterDetails = {
   geometryBankCount: bankCount,
   materialRouteCount,
   requiredStorageBindings: 12 + bankCount
 };
 const rasterBlocked: string[] = [];
 if (!context.opticalClosure) {
   rasterBlocked.push("same-command Native optical closure attachment absent");
 }
 if (!context.rasterOpticalSourceBuffer) {
   rasterBlocked.push("current Native authored optics buffer absent");
 }
 if (!compact) {
   rasterBlocked.push("compact fact/material profile absent");
 }
 if (!zeroAlpha) {
   rasterBlocked.push("current certified zero-Alpha world unavailable");
 }
 if (!context.primaryVacuumQualified) {
   rasterBlocked.push("camera initial solid-medium exclusion not certified");
 }
 if (context.orthographic) {
   rasterBlocked.push("orthographic camera not supported by this raster source profile");
 }
 if (!rasterGeometry) {
   rasterBlocked.push("current geometry attribute resources absent");
 }
 if (!spawn) {
   rasterBlocked.push("current raster spawn rows absent");
 }
 if (bankCount < 1 || bankCount > 4) {
   rasterBlocked.push("geometry bank count outside supported profile");
 }
 if (this.device.limits.maxStorageBuffersPerShaderStage < 12 + bankCount) {
   rasterBlocked.push("raster source storage binding limit");
 }
 let rasterP: Pipelines | null = null;
 let raster: GlassRasterFrontOwner | null = null;
 if (rasterBlocked.length === 0) {
   rasterP = prepareRasterFront(this.device, bankCount).ready;
   const traceReady = query.compactFactTraceReady(false, false, false, true);
   const materialReady = materials.compactSelectedReady(query);
   if (!traceReady) {
     void query.prepareCompactFactTrace(false, false, false, true).catch(() => undefined);
   }
   if (!materialReady) {
     void materials.prepareCompactSelected(query).catch(() => undefined);
   }
   if (!rasterP) {
     rasterBlocked.push("Native raster source compute profile compiling or unavailable");
   }
   if (!traceReady) {
     rasterBlocked.push("selected exact world query profile compiling or unsupported");
   }
   if (!materialReady) {
     rasterBlocked.push("selected Native material packet profile compiling or unsupported");
   }
   if (materialRouteCount < 1) {
     rasterBlocked.push("selected material packet membership requires at least one current route");
   }
   const packets =
     materialRouteCount >= 1
       ? context.owner.prepareMaterialPackets(command, query, materials, lanes, this.args, true)
       : undefined;
   if (materialRouteCount >= 1 && !packets) {
     rasterBlocked.push("selected material packet workspace unavailable");
   }
   if(rasterBlocked.length===0){
     const old=this.rasterFront;
     if(!old?.valid||old.lanes<lanes){
       const next=context.owner.reserveGlassReceiverAdapter(GlassRasterFrontOwner.bytes(lanes),old?.byteLength??0,()=>new GlassRasterFrontOwner(this.device,lanes,this.accounting));
       if(next){this.rasterFront=next;if(old)void old.retire();}
     }
     if(this.rasterFront?.valid&&this.rasterFront.lanes>=lanes){
       raster=this.rasterFront;raster.observe(command);command.clearBuffer(raster.frameRoute);
       this.lastRasterRouting=raster.frameRoute;
     }else rasterBlocked.push("actual raster source route workspace unavailable");
   }
 }
 rasterEvidence(rasterBlocked.length===0,false,rasterBlocked,rasterDetails);
 if(!raster&&this.rasterFront){const old=this.rasterFront;this.rasterFront=null;void old.retire();}
 // This initial reconstruction candidate has an intentionally narrow support
 // contract: no provisional cache, streaming/VT, WPO, authored directional
 // atmosphere or participating medium. All actual scene and light publications
 // must match, not just a camera-still heuristic. Changes sample densely.
 // Retaining an unjittered camera alone does not prove the same physical pixel ray: independent pilot phases may alias deterministic TAA jitter.
 const vp=input.viewProjection;
 let historyP:Pipelines|null=null,history:GlassOpticalHistoryOwner|null=null;
 const diagnosticConnection=captureConnection;
 const historyKey=!raster&&input.enableStaticOpticalHistory===true&&!diagnosticConnection?staticOpticalDistributionKey({
   world,lights:context.lights,sourceCurrent:context.currentAuthoredOpticalContent===true,
   environmentSource:context.environmentSource,authoredEnvironment:context.authoredEnvironment,
   directEnvironment:context.directEnvironment,physical:context.physical,hasCache:!!context.cache,
   hasMedium:context.mediumEnabled===true||context.fog?.enabled===true,width:input.width,height:input.height,
   projection:vp,camera:input.cameraPosition,visibilityEnabled:context.visibilityEnabled,
   extra:[Number(context.orthographic),Number(context.primaryVacuumQualified)]
 }):null;
 if(historyKey!==null){
   historyP=prepareHistory(this.device).ready;
   if(historyP){
     const tiles=Math.ceil(input.width/8)*Math.ceil(input.height/8);
     const old=this.history;
     if(!old?.valid||old.viewportTiles!==tiles||old.capacity<desiredTiles){
       const next=context.owner.createGlassOpticalHistory(tiles,desiredTiles,old?.valid?old.byteLength:0);
       if(next){this.history=next;if(old)void old.retire();}else this.releaseHistory();
     }
     const h=this.history;
     if(h?.valid){
       history=h;history.observe(command);
       if(h!==old||!geometryDelta||geometryDelta.boxes.length!==0||!sameStaticOpticalDistribution(historyKey,previousHistoryKey)){
         command.clearBuffer(h.directory);command.clearBuffer(h.records);
       }
       this.historyKey=historyKey;this.lastHistoryCandidate=true;
       command.onAborted.addOne(()=>{this.historyKey=null;});
     }
   }
 }else this.releaseHistory();
 this.observe(command);
 const data=new ArrayBuffer(240),f=new Float32Array(data),u=new Uint32Array(data);
 // Current reciprocal subdomain only: no approximate cache, incomplete
 // source/geometry, material VT/height/alpha or other media. It is not a
 // production-default replacement for the shared current path. This internal
 // sample consumer is independent of whether the display requests optical
 // virtual motion (e.g. native non-temporal views).
 const connectionP=!raster&&!history&&diagnosticConnection&&
   context.currentAuthoredOpticalContent===true&&!context.cache&&!context.physical&&!context.directEnvironment&&
   (context.environmentSource==="authored"||context.environmentSource==="none")&&context.mediumEnabled!==true&&context.fog?.enabled!==true&&
   !query.hasWindGeometry&&!query.hasMissingSubtrees&&!query.hasAlphaTestedGeometry&&!materials.virtual&&!materials.secondaryVirtual&&!materials.hasSourceHeight
   ?prepareConnection(this.device).ready:null;
 const uniformSlots=[...(context.uniformOpticalSurfaceSlots??[])].filter(v=>Number.isSafeInteger(v)&&v>=0&&v<=0xffffffff).sort((a,b)=>a-b);
 const candidateAdaptiveP=!raster&&captureAmortizationOff("candidate.transport-current-glass-pilots")&&!history&&!diagnosticConnection&&!captureAmortizationOff("revert.transport-chart-reconstruction")&&compact&&batch>=desired&&uniformSlots.length>0&&
   this.device.limits.maxStorageBuffersPerShaderStage>=6&&input.width>3&&input.height>3?prepareAdaptive(this.device).ready:null;
 let adaptive:GlassCurrentPilotOwner|null=null;
 if(candidateAdaptiveP){
   const bytes=GlassCurrentPilotOwner.bytes(input.width,input.height,uniformSlots.length),old=this.adaptive;
   if(bytes<=this.device.limits.maxBufferSize&&Math.ceil(input.width/2)*Math.ceil(input.height/2)*96<=this.device.limits.maxStorageBufferBindingSize){
     if(!old?.valid||old.width!==input.width||old.height!==input.height||old.slotCapacity<uniformSlots.length){
       const next=context.owner.reserveGlassReceiverAdapter(bytes,old?.byteLength??0,()=>new GlassCurrentPilotOwner(this.device,input.width,input.height,uniformSlots.length,this.accounting));
       if(next){this.adaptive=next;if(old)void old.retire();}
     }
     const a=this.adaptive;if(a?.valid&&a.width===input.width&&a.height===input.height&&a.slotCapacity>=uniformSlots.length){adaptive=a;a.begin(command,uniformSlots);}
   }
 }
 if(!adaptive&&this.adaptive){const old=this.adaptive;this.adaptive=null;void old.retire();}
 const adaptiveP=adaptive?candidateAdaptiveP:null;
 this.lastAdaptiveCandidate=adaptive!==null;
 let pilotPhase=adaptive!==null;
 const requestDisplaySamples=(input.opticalVirtualMotionOut!=null&&!input.revertOpticalVmotion)||connectionP!==null;
 let requestOpticalSamples=requestDisplaySamples||pilotPhase;
 context.owner.prepareCurrentProfile(command,{
   worldQuery:world,query,materials,lights:context.lights,lightGrid:context.lightGrid,physical:context.physical,
   environmentSource:context.environmentSource,directEnvironment:context.directEnvironment,cache:context.cache,
   referenceCamera:context.referenceCamera,fog:context.fog,mediumEnabled:context.mediumEnabled,
   requestOpticalConnection:connectionP!==null,allowProvisionalIncident:context.allowPhysicalChart===true,
   physicalChartCache:context.physicalChartCache,lightingField:context.lightingField,visibleLighting:context.visibleLighting,broadWorld:context.broadWorld,broadUncertainRisk:context.broadUncertainRisk,allSceneBounds:context.allSceneBounds
 });
 if(!requestOpticalSamples)context.owner.releaseOpticalSamples();
 const previous=input.prevViewProjection;
 const prevValid=previous?.length===16&&previous.every(Number.isFinite);
 if(prevValid)f.set(previous,44);
 f.set(input.inverseViewProjection,0);f.set(input.viewProjection,16);f.set([...input.cameraPosition,input.preExposure],32);
 u.set([input.width,input.height,Number(context.orthographic),Number(input.reflectionVirtualMotion!=null)],36);
 const write=(start:number)=>{u.set([start,batch,desired,Number(requestOpticalSamples)|(Number(prevValid)<<1)|(Number(connectionP!==null)<<2)|((context.frameIndex&7)<<8)|((command.id&65535)<<16)],40);command.writeBuffer(this.params,0,data,0,240);};
 const buf=(binding:number,buffer:GPUBuffer,size?:number):GPUBindGroupEntry=>({binding,resource:{buffer,size}});
 const tex=(binding:number,resource:GPUTextureView):GPUBindGroupEntry=>({binding,resource});
 const group=(pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[])=>this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries});
 const dispatch=(pipeline:GPUComputePipeline,label:string,entries:GPUBindGroupEntry[],offset?:number,x=1,y=1)=>{const pass=command.beginComputePass({label},386);pass.setPipeline(pipeline);pass.setBindGroup(0,group(pipeline,entries));if(offset===undefined)pass.dispatchWorkgroups(x,y);else pass.dispatchWorkgroupsIndirect(this.args,offset);pass.end();};
 const depth=input.glassDepth.createView({aspect:"depth-only"}),out=input.outputHdr.createView();
 command.clearBuffer(this.opticalPending);command.clearBuffer(this.count);command.clearBuffer(this.zero);
 command.gpu_encoder.copyTextureToTexture({texture:input.opaqueHdr},{texture:input.outputHdr},[input.width,input.height,1]);
 write(0);
 const classifyEntries=[buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.count),tex(4,input.reflectionVirtualMotion?.createView()??dummyMotion),tex(5,input.opticalVirtualMotionOut?.createView()??dummyMotionOut)];
 if(history)classifyEntries.push(buf(6,history.directory),buf(7,history.records),tex(8,input.glassGbuf.createView()),tex(9,out),tex(10,input.opaqueHdr.createView()));
 if(adaptive)classifyEntries.push(tex(6,input.glassGbuf.createView()),buf(7,context.sourceInstances),buf(8,adaptive.slots),buf(9,context.descriptorHeap));
 dispatch(adaptive?adaptiveP![0]!:history?historyP![0]!:p[0]!,adaptive?"Glass current fixed independent pilot demand":history?"Glass compact actual fresh receivers & qualified estimates":"Glass compact actual raster demand",classifyEntries,undefined,Math.ceil(input.width/8),Math.ceil(input.height/8));
 const lightGrid=context.owner.resolveGrid(command,context.lights,context.referenceCamera,context.lightGrid,materials,true);
 let encodedLanes = 0;
 let totalWaves = 0;
 let blockedReason: string | null = null;
 let lastState: SecondaryDomainTaskReceipt["taskState"] = SECONDARY_TASK_STATE.COMPLETE;
 // The producer, service and consumer are separate, explicit same-command
 // ownership edges. The current service still consumes borrowed shared
 // scratch at each batch. A future StablePathID service can schedule the
 // current batch through the private serviceReceiverBatch seam without
 // repeating raster classification, exact front query or source material.
 const receiverLease=new GlassReceiverBatchLease(command);
 const produceReceiverBatch=(start:number):GlassReceiverBatch|null=>{
 receiverLease.requireIdle();
 write(start);
 const height=materials.hasSourceHeight;
 const candidateAllowed=!raster&&compact&&this.device.limits.maxStorageBuffersPerShaderStage>=8&&!captureAmortizationOff("revert.transport-screen-candidate");
 const candidatePipeline=candidateAllowed?prepareCandidateSeed(this.device).ready:null;
 const spawnRows=candidateAllowed?query.rasterSpawnRows:null;
 if(candidateAllowed&&spawnRows&&!query.compactFactTraceReady(false,true))void query.prepareCompactFactTrace(false,true).catch(()=>undefined);
 const candidateReady=!!candidatePipeline&&!!spawnRows&&query.compactFactTraceReady(false,true);
 const candidates=candidateReady?scratch.screenCandidates:undefined;
 const canFuseFront = !raster&&query.prepareSharedIndirect(command, lanes, false,candidates,compact);
 const frontPass = command.beginComputePass({label:"Glass actual front rays & exact query"},386);
 frontPass.setPipeline(p[1]!);
 frontPass.setBindGroup(0,group(p[1]!,[buf(0,this.params),buf(1,this.count),buf(2,this.args),buf(3,this.opticalPending)]));
 frontPass.dispatchWorkgroups(1,1);
 const seedPipeline=candidateReady?candidatePipeline!:p[2]!;
 const seedEntries=[buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.args,16),buf(4,scratch.rays[0]),buf(5,scratch.primaryOrigins)];
 if(candidateReady)seedEntries.push(tex(6,input.glassGbuf.createView()),buf(7,context.descriptorHeap),buf(8,query.physicalOrdinalBuffer),buf(9,context.sourceInstances),buf(10,spawnRows!),buf(11,candidates!,lanes*16));
 frontPass.setPipeline(seedPipeline);
 frontPass.setBindGroup(0,group(seedPipeline,seedEntries));
 frontPass.dispatchWorkgroupsIndirect(this.args,16);
 if(raster){
   frontPass.end();
   command.clearBuffer(scratch.extensionCounter,0,16);command.clearBuffer(raster.route);
   const geometry=rasterGeometry!,p0=rasterP![0]!,p1=rasterP![1]!;
   const pass=command.beginComputePass({label:"Current Native Glass raster entry and selected world fallback"},386);
   pass.setPipeline(p0);pass.setBindGroup(0,group(p0,[
     ...geometry.banks.map((buffer,binding)=>buf(binding,buffer)),buf(4,geometry.directories),
     buf(5,context.sourceInstances),buf(6,query.physicalOrdinalBuffer),buf(7,context.descriptorHeap),buf(8,spawn!),buf(9,context.rasterOpticalSourceBuffer!),
     buf(10,scratch.rays[0],lanes*48),buf(11,scratch.hits),buf(12,scratch.exactMaterials),buf(13,scratch.extensionCounter),
     buf(14,raster.route,(lanes+4)*4),buf(15,this.tiles),buf(16,this.params),buf(17,this.args,16),
     tex(18,input.glassGbuf.createView()),tex(19,depth),tex(20,context.opticalClosure!.createView())
   ]));pass.dispatchWorkgroupsIndirect(this.args,16);
   pass.setPipeline(p1);pass.setBindGroup(0,group(p1,[buf(0,raster.route,(lanes+4)*4),buf(1,raster.args),buf(2,raster.frameRoute)]));pass.dispatchWorkgroups(1);pass.end();
   scratch.exact.traceCompact(command,query,scratch.rays[0],scratch.hits,lanes,raster.args,16,false,undefined,undefined,false,raster.route);
   rasterEvidence(true,true,[],rasterDetails);
 }else if (canFuseFront) {
   if(compact)scratch.exact.traceCompact(command,query,scratch.rays[0],scratch.hits,lanes,this.args,16,false,candidates,frontPass);
   else scratch.exact.trace(command,query,materials,scratch.rays[0],scratch.hits,lanes,undefined,"Glass actual front",this.args,0,16,height,feedback,true,{buffer:this.args,offset:32},false,frontPass);
   frontPass.end();
 } else {
   frontPass.end();
   if(compact)scratch.exact.traceCompact(command,query,scratch.rays[0],scratch.hits,lanes,this.args,16,false,candidates);
   else scratch.exact.trace(command,query,materials,scratch.rays[0],scratch.hits,lanes,undefined,"Glass actual front",this.args,0,16,height,feedback,true,{buffer:this.args,offset:32});
 }
 if(seamState==="ready"){
   // Borrow existing compact continuation scratch before the common
   // transport starts; GPU dispatch is zero for a scene with no seam.
   const seamArgs=scratch.args[0],seamMap=scratch.maps[0],seamPixels=scratch.rays[1];
   const reset=command.allocateStagingSlice(new Uint32Array([0,1,1,0,0,1,1,0]));command.copyBufferToBuffer(reset.buffer,reset.offset,seamArgs,0,32);
   dispatch(compact?compactP![1]!:p[6]!,"Glass actual raster-owned seam candidates",[buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.args,16),buf(4,scratch.rays[0]),buf(5,scratch.hits),tex(6,input.glassGbuf.createView()),buf(7,context.descriptorHeap),buf(8,query.physicalOrdinalBuffer),buf(9,context.sourceInstances),buf(10,seamMap),buf(11,seamArgs),buf(12,seamPixels,lanes*32)],0);
   const seamEncoded=compact?query.encodeRasterOwnerReplayCompact(command,scratch.rays[0],scratch.hits,lanes,seamMap,seamArgs,seamPixels,this.params,depth):
     query.encodeRasterOwnerReplayAttributes(command,scratch.rays[0],scratch.hits,lanes,seamMap,seamArgs,height,seamPixels,this.params,depth);
   if(!seamEncoded){
     recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, encodedLanes, totalWaves, "glass seam replay encoding failed");
     return null;
   }
 }
 const canCoalesceFrontMaterial =
   !Object.prototype.hasOwnProperty.call(command, "beginComputePass") &&
   !giMaterialsEncodeInterposed();
 if(compact){
   // Compact Native material producer resolves exact local attributes from the
   // corrected current fact. Only the allocation counter is cleared, never
   // the arena or its immutable footer; no per-lane legacy surrogate exists.
   const qualifier=compactP![0]!;
   const qualifyEntries=[buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.args,16),buf(4,scratch.rays[0]),buf(5,scratch.hits),buf(6,scratch.exactMaterials),tex(7,input.glassGbuf.createView()),buf(8,context.descriptorHeap),buf(9,query.physicalOrdinalBuffer),buf(10,context.sourceInstances)];
   const packets = context.owner.prepareMaterialPackets(
     command,
     query,
     materials,
     lanes,
     this.args,
     raster !== null
   );
   if(raster){
     if(!packets||!materials.encodeCompactExact(command,query,scratch.rays[0],scratch.hits,scratch.exactMaterials,scratch.extensionCounter,lanes,raster.args,0,feedback,undefined,packets,raster.route)){
       recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY,SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,requestedUpper,encodedLanes,totalWaves,"glass selected Native material fallback unavailable");return null;
     }
     dispatch(qualifier,"Glass actual raster/world source identity",qualifyEntries,0);
   }else if(canCoalesceFrontMaterial){
     if(!packets)command.clearBuffer(scratch.extensionCounter,0,16);
     const frontMatPass=command.beginComputePass({label:"Glass compact exact front material & source identity"},386);
     const encoded=materials.encodeCompactExact(command,query,scratch.rays[0],scratch.hits,scratch.exactMaterials,scratch.extensionCounter,lanes,this.args,0,feedback,frontMatPass,packets);
     if(!encoded){frontMatPass.end();recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY,SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,requestedUpper,encodedLanes,totalWaves,"glass compact exact material unavailable");return null;}
     frontMatPass.setPipeline(qualifier);frontMatPass.setBindGroup(0,group(qualifier,qualifyEntries));frontMatPass.dispatchWorkgroupsIndirect(this.args,0);frontMatPass.end();
   }else{
     if(!materials.encodeCompactExact(command,query,scratch.rays[0],scratch.hits,scratch.exactMaterials,scratch.extensionCounter,lanes,this.args,0,feedback,undefined,packets)){
       recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY,SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,requestedUpper,encodedLanes,totalWaves,"glass compact exact material unavailable");return null;
     }
     dispatch(qualifier,"Glass compact actual source identity",qualifyEntries,0);
   }
 }else if (canCoalesceFrontMaterial) {
   const frontMatPass = command.beginComputePass({ label: "Glass exact front material & source identity" }, 386);
   frontMatPass.setPipeline(p[5]!);
   frontMatPass.setBindGroup(0, group(p[5]!, [buf(0, scratch.legacy), buf(1, this.args, 16)]));
   frontMatPass.dispatchWorkgroupsIndirect(this.args, 0);
   materials.encode(command, scratch.hits, scratch.legacy, false, feedback, lanes, undefined, this.args, 0, 386, "Glass exact front", frontMatPass, 0, 0, this.args, 32, height, scratch.exactMaterials);
   frontMatPass.setPipeline(p[3]!);
   frontMatPass.setBindGroup(0, group(p[3]!, [buf(0, this.params), tex(1, depth), buf(2, this.tiles), buf(3, this.args, 16), buf(4, scratch.rays[0]), buf(5, scratch.hits), buf(6, scratch.exactMaterials), tex(7, input.glassGbuf.createView()), buf(8, context.descriptorHeap), buf(9, query.physicalOrdinalBuffer), buf(10, context.sourceInstances)]));
   frontMatPass.dispatchWorkgroupsIndirect(this.args, 0);
   frontMatPass.end();
 } else {
   dispatch(p[5]!, "Glass clear front material lanes", [buf(0, scratch.legacy), buf(1, this.args, 16)], 0);
   materials.encode(command, scratch.hits, scratch.legacy, false, feedback, lanes, undefined, this.args, 0, 386, "Glass exact front", undefined, 0, 0, undefined, 0, height, scratch.exactMaterials);
   dispatch(p[3]!, "Glass actual source identity", [buf(0, this.params), tex(1, depth), buf(2, this.tiles), buf(3, this.args, 16), buf(4, scratch.rays[0]), buf(5, scratch.hits), buf(6, scratch.exactMaterials), tex(7, input.glassGbuf.createView()), buf(8, context.descriptorHeap), buf(9, query.physicalOrdinalBuffer), buf(10, context.sourceInstances)], 0);
 }
 const produced:GlassReceiverBatch=Object.freeze({domain:"glass",command,commandId:command.id,receiverPixelKeys:this.tiles,
   receiverBase:start,laneCapacity:lanes,conservativeReceiverCount:Math.min(lanes,Math.max(0,requestedUpper-start)),
   actualArgs:this.args,frameParams:this.params,primaryRays:scratch.rays[0],primaryHits:scratch.hits,
   primaryExactMaterials:scratch.exactMaterials,primaryLegacyStatus:Object.freeze({buffer:scratch.legacy,size:compact?scratch.legacy.size:lanes*GI_SCENE_MATERIAL_BYTES}),
   compactFacts:compact,compactMaterials:compact,extensionCounter:compact?scratch.extensionCounter:null,
   primaryOrigins:scratch.primaryOrigins});
 return receiverLease.publish(produced);
 };
 const serviceReceiverBatch=(produced:GlassReceiverBatch):SecondaryTransportEncoding=>{
 receiverLease.beginService(produced);
 const glassBoundedWaves =
   context.lightingField != null &&
   captureSceneFieldCandidate() &&
   context.owner.explicitQualificationReadbackCommandId !== command.id;
 const primary:SecondaryTransportInput={primaryRays:produced.primaryRays,primaryHits:produced.primaryHits,primaryExactMaterials:produced.primaryExactMaterials,
   primaryLegacyStatus:produced.primaryLegacyStatus,primaryOrigins:produced.primaryOrigins,primaryArgs:produced.actualArgs,count:produced.laneCapacity,
   query,materials,worldQuery:world,lights:context.lights,lightGrid,physical:context.physical,authoredEnvironment:context.authoredEnvironment,environmentSource:context.environmentSource,directEnvironment:context.directEnvironment,cache:context.cache,lightingField:context.lightingField,visibleLighting:context.visibleLighting,broadWorld:context.broadWorld,broadUncertainRisk:context.broadUncertainRisk,allSceneBounds:context.allSceneBounds,physicalChartCache:context.physicalChartCache,physicalChartConsumer:"glass",visibilityEnabled:context.visibilityEnabled,feedback,frameIndex:context.frameIndex,referenceCamera:context.referenceCamera,fog:context.fog,mediumEnabled:context.mediumEnabled,applyPrimaryMedium:true,primaryCameraPresentation:true,allowProvisionalIncident:context.allowPhysicalChart===true&&!captureAmortizationOff("revert.transport-chart-reconstruction"),requestOpticalSamples,requestOpticalAdaptiveGuide:pilotPhase,requestOpticalConnection:connectionP!==null,primaryVacuumQualified:context.primaryVacuumQualified,mediumBounds:context.mediumBounds,...(glassBoundedWaves?{serviceWaves:8}:{})};
 return context.serviceReceiverBatch?context.serviceReceiverBatch(produced,primary,scratch):context.owner.encode(command,primary,scratch);
 };
 const consumeReceiverBatch=(produced:GlassReceiverBatch,solved:SecondaryTransportEncoding):void=>{
 receiverLease.beginConsume(produced);
 const batchLanes=produced.conservativeReceiverCount;
 if (solved.encoded && solved.reason === null) {
   encodedLanes += batchLanes;
   totalWaves += solved.serviceWaves ?? 0;
   if (lastState === SECONDARY_TASK_STATE.COMPLETE) {
     lastState = solved.taskState;
   }
 } else {
   blockedReason ??= solved.reason ?? "glass secondary transport incomplete";
   lastState = solved.taskState;
 }
 const tailArgs=solved.encoded&&solved.survivorQueue?solved.survivorQueue.args:scratch.resetArgs;
 const outgoing=solved.encoded&&solved.outgoing?solved.outgoing:this.zero;
 // Same current shared scratch, strictly gated by the real surviving
 // frontier. The alternate count is not the actual pending-path owner.
 // No additional dense ray / material allocation and no lost complex path.
 if(connectionP&&solved.opticalConnection===true&&solved.outgoing&&solved.reason===null&&solved.survivorQueue){
   const args=tailArgs===scratch.args[0]?scratch.args[1]:scratch.args[0];
   const guide=solved.outgoing,size=lanes*GI_OPTICAL_CONNECTION_BYTES;
   command.copyBufferToBuffer(scratch.resetArgs,0,args,0,48);
   dispatch(connectionP[0]!, "Glass actual reciprocal connection proposal", [
     buf(0,this.params),buf(1,this.args,16),buf(2,guide,size),buf(3,tailArgs,16),
     buf(4,scratch.rays[0]),buf(5,scratch.maps[0]),buf(6,args)
   ],16);
   // This helper must dispatch from its own compact counter, not the
   // original Glass indirect. Only the proved positive reciprocal rays.
   const compact=(pipeline:GPUComputePipeline,label:string,entries:GPUBindGroupEntry[],offset:number)=>{
     const pass=command.beginComputePass({label},386);pass.setPipeline(pipeline);pass.setBindGroup(0,group(pipeline,entries));pass.dispatchWorkgroupsIndirect(args,offset);pass.end();
   };
   compact(connectionP[1]!,"Glass reciprocal query padding",[buf(0,scratch.rays[0]),buf(1,args,16)],32);
   scratch.exact.trace(command,query,materials,scratch.rays[0],scratch.hits,lanes,undefined,"Glass actual reciprocal connection",args,0,16,false,undefined,true,{buffer:args,offset:32},true);
   compact(p[5]!,"Glass reciprocal exact material clear",[buf(0,scratch.legacy),buf(1,args,16)],0);
   materials.encode(command,scratch.hits,scratch.legacy,false,undefined,lanes,undefined,args,0,386,"Glass actual reciprocal endpoint",undefined,0,0,args,32,false,scratch.exactMaterials);
   compact(connectionP[2]!,"Glass reciprocal actual endpoint and physical area PDF",[
     buf(0,this.params),buf(2,guide,size),buf(3,args,16),buf(4,scratch.rays[0]),buf(5,scratch.maps[0]),buf(6,scratch.hits),buf(7,scratch.exactMaterials)
   ],16);
   dispatch(connectionP[3]!,"Glass reciprocal conditional balance",[
     buf(0,this.params),buf(1,this.args,16),buf(2,guide,size),buf(3,tailArgs,16)
   ],16);
   this.lastOpticalConnectionReceipt={commandId:command.id,guide,logicalCount:lanes,args,originalArgs:this.args,frontier:tailArgs};
 }
 const product:GlassReceiverBatchOutput={batch:produced,encoding:solved,outgoing,tailArgs,
   outgoingSize:Math.min(outgoing.size,produced.laneCapacity*(solved.opticalSamples===true?GI_OPTICAL_SAMPLE_BYTES:16))};
 // Sink accepts only the actual owned output product, not the solver's
 // temporary hit/material arrays. Its lane maps back to immutable raster
 // receiver key + batch base; pending/qualified w2/w3 remain distinct.
 const applyEntries=[buf(0,product.batch.frameParams),tex(1,depth),buf(2,product.batch.receiverPixelKeys),buf(3,product.batch.actualArgs,16),buf(4,product.outgoing,product.outgoingSize),tex(5,out),tex(6,input.opaqueHdr.createView()),buf(7,this.opticalPending),buf(8,product.tailArgs,16),tex(9,input.opticalVirtualMotionOut?.createView()??dummyMotionOut),tex(10,input.glassGbuf.createView()),buf(11,context.sourceInstances),buf(12,query.instanceSource.sourceSnapshot)];
 if(history)applyEntries.push(buf(13,history.directory),buf(14,history.records));
 dispatch(history?historyP![1]!:p[4]!,history?"Glass consume actual outgoing and update static estimate":"Glass consume actual outgoing",applyEntries,0);
 if(pilotPhase&&adaptive&&solved.opticalAdaptiveGuide===true&&solved.outgoing&&solved.reason===null&&solved.outgoing.size>=produced.laneCapacity*GI_OPTICAL_ADAPTIVE_BYTES){
   dispatch(adaptiveP![1]!,"Glass actual current independent pilot guidance",[
     buf(0,product.batch.frameParams),buf(2,product.batch.receiverPixelKeys),buf(3,product.batch.actualArgs,16),buf(4,solved.outgoing,produced.laneCapacity*GI_OPTICAL_ADAPTIVE_BYTES),buf(5,adaptive.records)
   ],0);
 }
 receiverLease.finishConsume(produced);
 };
 const domainPlan=planTransportDomain(desired,batch,64);
 for(const range of domainPlan.ranges){
   const produced=produceReceiverBatch(range.base);if(!produced)return false;
   const solved=serviceReceiverBatch(produced);consumeReceiverBatch(produced,solved);
 }
 if(adaptive){
   // All pilot batches have consumed their actual output before this bounded
   // second compaction. Every rejected follower uses its original actual
   // source/geometry/material/medium path in this SAME command.
   command.copyBufferToBuffer(this.count,0,adaptive.receipt,0,16);
   command.clearBuffer(this.count);
   pilotPhase=false;requestOpticalSamples=requestDisplaySamples;
   if(!requestOpticalSamples)context.owner.releaseOpticalSamples();
   write(0);
   dispatch(adaptiveP![2]!,"Glass reconstruct supported current optical followers / compact all repairs",[
     buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.count),tex(4,input.glassGbuf.createView()),
     buf(5,context.sourceInstances),buf(6,adaptive.slots),buf(7,adaptive.records),
     tex(8,input.opaqueDepth.createView({aspect:"depth-only"})),tex(9,input.opaqueHdr.createView()),tex(10,out),
     tex(11,input.opticalVirtualMotionOut?.createView()??dummyMotionOut),buf(12,context.descriptorHeap)
   ],undefined,Math.ceil(input.width/8),Math.ceil(input.height/8));
   // This list contains only actual rejected followers. Its zero count still
   // executes the args receipt, never the expensive world work.
   for(const range of domainPlan.ranges){
     const produced=produceReceiverBatch(range.base);if(!produced)return false;
     const solved=serviceReceiverBatch(produced);consumeReceiverBatch(produced,solved);
   }
   dispatch(adaptiveP![3]!,"Glass merge actual pilot/fallback/reconstructed receiver receipts",[buf(0,adaptive.receipt),buf(1,this.count)]);
   encodedLanes=Math.min(encodedLanes,requestedUpper);
 }
 const resolvedGlassState: SecondaryDomainTaskReceipt["taskState"] =
   blockedReason === null
     ? SECONDARY_TASK_STATE.CPU_ENCODED
     : ([SECONDARY_TASK_STATE.CPU_ENCODED,SECONDARY_TASK_STATE.COMPLETE,SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION,SECONDARY_TASK_STATE.RUNNABLE] as readonly SecondaryDomainTaskReceipt["taskState"][]).includes(lastState)
       ? SECONDARY_TASK_STATE.WAIT_DEPENDENCY
       : lastState;
 recordGlassReceipt(
   resolvedGlassState,
   qualificationForSecondaryTaskState(resolvedGlassState),
   requestedUpper,
   encodedLanes,
   totalWaves,
   blockedReason??(adaptive?"current independent optical pilot/repair candidate: actual reconstructed count readback required":history?"provisional static optical history, not an exact sample receipt":null)
 );
 if(blockedReason)this.historyKey=null;
 command.observeSubmission({submitted:()=>{this.previousOpticalGeometry=blockedReason?null:currentOpticalGeometry;},aborted:()=>{this.previousOpticalGeometry=null;this.lastOpticalGeometryDelta=null;},failed:()=>{this.previousOpticalGeometry=null;this.lastOpticalGeometryDelta=null;}});
 return true;
 }
}
