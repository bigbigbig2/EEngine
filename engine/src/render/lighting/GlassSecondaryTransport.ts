import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { FogFrame } from "../environment/FogView.js";
import type { GiSurfaceCache } from "../gi/GiSurfaceCache.js";
import { giMaterialsEncodeInterposed } from "../gi/GiSceneMaterials.js";
import type { GiLightGridResources } from "../gi/GiLightGrid.js";
import {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  qualificationForSecondaryTaskState,
  verifySecondaryRequestClosure,
  type SecondaryDomainTaskReceipt,
  type SecondaryMediumBounds,
  type SecondaryTransport
} from "../gi/SecondaryTransport.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { GI_FORWARD_MATERIAL_CLEAR_WGSL } from "../../shaders/gi/gi_forward_incident.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GLASS_SECONDARY_CLASSIFY,GLASS_SECONDARY_ARGS,GLASS_SECONDARY_SEED,GLASS_SECONDARY_QUALIFY,GLASS_SECONDARY_APPLY,GLASS_SECONDARY_SEAM_MARK } from "../../shaders/lighting/glass_secondary_transport.js";
import type { SolidGlassRefractionEncodeInput } from "./SolidGlassRefractionPass.js";

export interface GlassSharedTransportInput {
 readonly owner:SecondaryTransport; readonly worldQuery:WorldSceneQuerySnapshot;readonly lights:GPULightCollection;
 readonly lightGrid:GiLightGridResources|null;readonly physical:PhysicalEnvironmentView|null;readonly authoredEnvironment:GPUTextureView|null;
 readonly environmentSource?:import("../gi/SecondaryTransport.js").SecondaryEnvironmentSource;readonly directEnvironment?:boolean;
 readonly cache:GiSurfaceCache["lookupResources"]|null;readonly visibilityEnabled:boolean;readonly frameIndex:number;readonly referenceCamera:readonly[number,number,number];
 readonly fog?:FogFrame|null;readonly mediumEnabled?:boolean;readonly descriptorHeap:GPUBuffer;readonly sourceInstances:GPUBuffer;readonly orthographic:boolean;readonly primaryVacuumQualified:boolean;readonly mediumBounds?:SecondaryMediumBounds;
}
type Pipelines=readonly GPUComputePipeline[];
const pipelineCache=new WeakMap<GPUDevice,{ready:Pipelines|null;promise:Promise<Pipelines>}>();
function prepare(device:GPUDevice){
 let task=pipelineCache.get(device);
 if(!task){const t={ready:null as Pipelines|null,promise:Promise.all([GLASS_SECONDARY_CLASSIFY,GLASS_SECONDARY_ARGS,GLASS_SECONDARY_SEED,GLASS_SECONDARY_QUALIFY,GLASS_SECONDARY_APPLY,GI_FORWARD_MATERIAL_CLEAR_WGSL,GLASS_SECONDARY_SEAM_MARK].map((code,i)=>PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Glass actual secondary adapter "+i,layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}}),"Glass actual secondary adapter "+i)))};
 t.promise.then(p=>{t.ready=p;},()=>{pipelineCache.delete(device);});pipelineCache.set(device,t);task=t;}
 return task;
}
export class GlassSecondaryTransport extends GiGpuOwner{
 static prepare(device:GPUDevice):Promise<void>{return prepare(device).promise.then(()=>undefined);}
 readonly opticalPending:GPUBuffer;readonly count:GPUBuffer;private readonly params:GPUBuffer;private readonly tiles:GPUBuffer;private readonly args:GPUBuffer;private readonly zero:GPUBuffer;
 lastTaskReceipt: SecondaryDomainTaskReceipt | null = null;
 constructor(device:GPUDevice,readonly tileCapacity:number,accounting?:ResourceAccounting){
 super(device,"Actual Glass primary adapter",tileCapacity*4+512,accounting);
 const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 this.opticalPending=this.allocate("actual unresolved optical pixels",16,storage);
 this.params=this.allocate("actual primary frame",176,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 this.tiles=this.allocate("active raster tiles",tileCapacity*4,storage);
 this.count=this.allocate("actual tile count",16,storage);
 this.args=this.allocate("actual chunk count",48,storage|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM);
 this.zero=this.allocate("unavailable outgoing",16,storage);
 }
 encode(input:SolidGlassRefractionEncodeInput,context:GlassSharedTransportInput,dummyMotion:GPUTextureView,dummyMotionOut:GPUTextureView):boolean{
 const command=input.command,world=context.worldQuery,query=world.query,active=world.fullMaterials,materials=active?.materials;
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
   this.lastTaskReceipt = receipt;
   context.owner.recordDomainTaskReceipt(command, receipt, "glass-primary");
 };
 const desiredTiles = Math.min(this.tileCapacity, Math.max(4, input.maxActiveTilesHint ?? this.tileCapacity));
 const requestedUpper = desiredTiles * 64;
 if(!this.valid||world.command!==command||!world.epochsConsistent||!world.ready||!query||!materials?.secondaryExact||!materials.secondaryDielectric){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass exact world or dielectric material unavailable");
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
 const seamState=query.rasterOwnerReplayState(materials.hasSourceHeight);
 if(seamState==="pending"){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass raster-owner seam replay compiling");
   return false;
 }
 const desired=desiredTiles;
 const wanted=Math.min(materials.capacity,16384,Math.max(256,desired*64));
 const scratch=context.owner.preparePrimary(command,wanted,true,materials.secondaryRecordBytes,materials.secondaryDielectric,context.mediumEnabled===true||context.fog?.enabled===true);
 if(!scratch){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_BUDGET, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass primary secondary transport scratch unavailable");
   return false;
 }
 const batch=Math.floor(Math.min(scratch.capacity,materials.capacity)/64);
 if(batch<1){
   recordGlassReceipt(SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY, SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED, requestedUpper, 0, 0, "glass material/scratch capacity below one 8x8 tile");
   return false;
 }
 const lanes=batch*64;
 const feedback=materials.virtual||materials.secondaryVirtual?active!.acquireVtQueryFeedback(command):undefined;
 if((materials.virtual||materials.secondaryVirtual)&&feedback===undefined){
   recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, 0, 0, "glass virtual texture feedback unavailable");
   return false;
 }
 this.observe(command);
 const data=new ArrayBuffer(176),f=new Float32Array(data),u=new Uint32Array(data);
 f.set(input.inverseViewProjection,0);f.set(input.viewProjection,16);f.set([...input.cameraPosition,input.preExposure],32);
 u.set([input.width,input.height,Number(context.orthographic),Number(input.reflectionVirtualMotion!=null)],36);
 const write=(start:number)=>{u.set([start,batch,desired,0],40);command.writeBuffer(this.params,0,data,0,176);};
 const buf=(binding:number,buffer:GPUBuffer,size?:number):GPUBindGroupEntry=>({binding,resource:{buffer,size}});
 const tex=(binding:number,resource:GPUTextureView):GPUBindGroupEntry=>({binding,resource});
 const group=(pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[])=>this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries});
 const dispatch=(pipeline:GPUComputePipeline,label:string,entries:GPUBindGroupEntry[],offset?:number,x=1,y=1)=>{const pass=command.beginComputePass({label},386);pass.setPipeline(pipeline);pass.setBindGroup(0,group(pipeline,entries));if(offset===undefined)pass.dispatchWorkgroups(x,y);else pass.dispatchWorkgroupsIndirect(this.args,offset);pass.end();};
 const depth=input.glassDepth.createView({aspect:"depth-only"}),out=input.outputHdr.createView();
 command.clearBuffer(this.opticalPending);command.clearBuffer(this.count);command.clearBuffer(this.zero);
 command.gpu_encoder.copyTextureToTexture({texture:input.opaqueHdr},{texture:input.outputHdr},[input.width,input.height,1]);
 write(0);dispatch(p[0]!,"Glass classify actual raster demand",[buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.count),tex(4,input.reflectionVirtualMotion?.createView()??dummyMotion),tex(5,input.opticalVirtualMotionOut?.createView()??dummyMotionOut)],undefined,Math.ceil(input.width/8),Math.ceil(input.height/8));
 const lightGrid=context.owner.resolveGrid(command,context.lights,context.referenceCamera,context.lightGrid,materials,true);
 let encodedLanes = 0;
 let totalWaves = 0;
 let blockedReason: string | null = null;
 let lastState: SecondaryDomainTaskReceipt["taskState"] = SECONDARY_TASK_STATE.COMPLETE;
 for(let start=0;start<desired;start+=batch){
 write(start);
 const height=materials.hasSourceHeight;
 const canFuseFront = query.prepareSharedIndirect(command, lanes, false);
 const frontPass = command.beginComputePass({label:"Glass actual front rays & exact query"},386);
 frontPass.setPipeline(p[1]!);
 frontPass.setBindGroup(0,group(p[1]!,[buf(0,this.params),buf(1,this.count),buf(2,this.args),buf(3,this.opticalPending)]));
 frontPass.dispatchWorkgroups(1,1);
 frontPass.setPipeline(p[2]!);
 frontPass.setBindGroup(0,group(p[2]!,[buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.args,16),buf(4,scratch.rays[0]),buf(5,scratch.primaryOrigins)]));
 frontPass.dispatchWorkgroupsIndirect(this.args,16);
 if (canFuseFront) {
   scratch.exact.trace(command,query,materials,scratch.rays[0],scratch.hits,lanes,undefined,"Glass actual front",this.args,0,16,height,feedback,true,{buffer:this.args,offset:32},false,frontPass);
   frontPass.end();
 } else {
   frontPass.end();
   scratch.exact.trace(command,query,materials,scratch.rays[0],scratch.hits,lanes,undefined,"Glass actual front",this.args,0,16,height,feedback,true,{buffer:this.args,offset:32});
 }
 if(seamState==="ready"){
   // Borrow existing compact continuation scratch before the common
   // transport starts; GPU dispatch is zero for a scene with no seam.
   const seamArgs=scratch.args[0],seamMap=scratch.maps[0],seamPixels=scratch.rays[1];
   const reset=command.allocateStagingSlice(new Uint32Array([0,1,1,0,0,1,1,0]));command.copyBufferToBuffer(reset.buffer,reset.offset,seamArgs,0,32);
   dispatch(p[6]!,"Glass actual raster-owned seam candidates",[buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.args,16),buf(4,scratch.rays[0]),buf(5,scratch.hits),tex(6,input.glassGbuf.createView()),buf(7,context.descriptorHeap),buf(8,query.physicalOrdinalBuffer),buf(9,context.sourceInstances),buf(10,seamMap),buf(11,seamArgs),buf(12,seamPixels,lanes*32)],0);
   if(!query.encodeRasterOwnerReplayAttributes(command,scratch.rays[0],scratch.hits,lanes,seamMap,seamArgs,height,seamPixels,this.params,depth)){
     recordGlassReceipt(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, requestedUpper, encodedLanes, totalWaves, "glass seam replay encoding failed");
     return false;
   }
 }
 const canCoalesceFrontMaterial =
   !Object.prototype.hasOwnProperty.call(command, "beginComputePass") &&
   !giMaterialsEncodeInterposed();
 if (canCoalesceFrontMaterial) {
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
 let solved=context.owner.encode(command,{primaryRays:scratch.rays[0],primaryHits:scratch.hits,primaryExactMaterials:scratch.exactMaterials,primaryLegacyStatus:{buffer:scratch.legacy,size:lanes*GI_SCENE_MATERIAL_BYTES},primaryOrigins:scratch.primaryOrigins,primaryArgs:this.args,count:lanes,query,materials,worldQuery:world,lights:context.lights,lightGrid,physical:context.physical,authoredEnvironment:context.authoredEnvironment,environmentSource:context.environmentSource,directEnvironment:context.directEnvironment,cache:context.cache,visibilityEnabled:context.visibilityEnabled,feedback,frameIndex:context.frameIndex,referenceCamera:context.referenceCamera,fog:context.fog,mediumEnabled:context.mediumEnabled,applyPrimaryMedium:true,primaryCameraPresentation:true,primaryVacuumQualified:context.primaryVacuumQualified,mediumBounds:context.mediumBounds},scratch);
 const batchLanes = Math.min(lanes, Math.max(0, requestedUpper - start * 64));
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
 dispatch(p[4]!,"Glass consume actual outgoing",[buf(0,this.params),tex(1,depth),buf(2,this.tiles),buf(3,this.args,16),buf(4,solved.encoded&&solved.outgoing?solved.outgoing:this.zero),tex(5,out),tex(6,input.opaqueHdr.createView()),buf(7,this.opticalPending),buf(8,tailArgs,16)],0);
 }
 const resolvedGlassState: SecondaryDomainTaskReceipt["taskState"] =
   blockedReason === null
     ? SECONDARY_TASK_STATE.CPU_ENCODED
     : lastState === SECONDARY_TASK_STATE.CPU_ENCODED ||
         lastState === SECONDARY_TASK_STATE.COMPLETE ||
         lastState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ||
         lastState === SECONDARY_TASK_STATE.RUNNABLE
       ? SECONDARY_TASK_STATE.WAIT_DEPENDENCY
       : lastState;
 recordGlassReceipt(
   resolvedGlassState,
   qualificationForSecondaryTaskState(resolvedGlassState),
   requestedUpper,
   encodedLanes,
   totalWaves,
   blockedReason
 );
 return true;
 }
}
