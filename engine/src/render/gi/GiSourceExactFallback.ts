import type {GraphicsContext} from "../../gpu/GraphicsContext.js";
import type {GpuVramSliceLease} from "../../gpu/GpuVramGovernor.js";
import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import {PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import {GiGpuOwner} from "./GiGpuOwner.js";
import {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  admissionStatusToTaskState,
  qualificationForSecondaryTaskState,
  verifySecondaryRequestClosure,
  type SecondaryDomainTaskReceipt,
  type SecondaryRequestClosureCheck,
  type SecondaryTransport,
  type SecondaryTransportInput
} from "./SecondaryTransport.js";
import {GI_SCENE_RAY_BYTES} from "../../shaders/gi/gi_scene_query.js";
import {GI_SCENE_MATERIAL_BYTES} from "../../shaders/gi/gi_scene_material.js";
import {giForwardPathBytes,GI_FORWARD_MATERIAL_CLEAR_WGSL} from "../../shaders/gi/gi_forward_incident.js";
import {GI_F90_COMPACT_WGSL,GI_F90_ARGS_WGSL,GI_F90_PRIMARY_PROOF_WGSL,GI_F90_APPLY_WGSL} from "../../shaders/gi/gi_source_exact_fallback.js";
export interface GiSourceExactDomain {
 readonly domain:"world"|"screen";
 readonly hasOpticalBoundary?:boolean;
 readonly rays:GPUBuffer;readonly hits:GPUBuffer;readonly counts:GPUBuffer;readonly dispatch:GPUBuffer;readonly capacity:number;
}
export type GiSourceExactContext=Omit<SecondaryTransportInput,"primaryRays"|"primaryHits"|"primaryExactMaterials"|"primaryLegacyStatus"|"primaryOrigins"|"primaryArgs"|"count"|"cache">;
export interface GiSourceExactReceipt {
 readonly domain:"world"|"screen";readonly commandId:number;readonly requested:number;readonly pointRequests:number;
 readonly primaryProof:Readonly<{checked:number;qualified:number;rejected:number;sharedHitBytes:number;duplicateHitBytes:number;adapterBytes:number}>;
 readonly footprintPending:number;readonly overflow:number;readonly solved:number;readonly unresolved:number;readonly capacity:number;readonly maxSolvedRadiance:number;readonly textureSolved:number;
 readonly closure?: SecondaryRequestClosureCheck;
 readonly glassProof:Readonly<{boundary:number;primaryHit:number;exactIdentity:number;exactClosure:number;exactDistance:number;outgoingReady:number;frontFace:number;pathUnstarted:number;pathActive:number;pathDone:number;mediumValid:number;mediumNonempty:number;twoOrMoreBounces:number;applied:number;positive:number;boundsComplete:boolean;boundsCount:number;materialMatch:number;ordinalMatch:number;primitiveMatch:number;mismatchCount:number;firstMismatch:readonly number[]}>;
}
let captureSourceReceipts=false;
/** Private oracle-only; never allocate MAP_READ in ordinary rendering. */
export function setGiSourceExactReceiptCapture(enabled:boolean):void{captureSourceReceipts=enabled;}
const primaryBytes=(n:number)=>n*(16+GI_SCENE_RAY_BYTES)+256;
class ReceiptOwner extends GiGpuOwner{
 readonly read:readonly GPUBuffer[];
 constructor(graphics:GraphicsContext){super(graphics.device,"GI fractional diagnostic",288,graphics.resource_accounting);this.read=[0,1].map(i=>this.allocate("reusable readback "+i,144,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ));}
}
type Pipes={compact:GPUComputePipeline;args:GPUComputePipeline;clear:GPUComputePipeline;proof:GPUComputePipeline;apply:GPUComputePipeline};
const once=new WeakMap<GPUDevice,{ready:Pipes|null;promise:Promise<Pipes>}>();
function pipelines(device:GPUDevice){
 let p=once.get(device);if(p)return p;
 const queue=PipelineCompilationQueue.forDevice(device);
 const task=(label:string,code:string)=>queue.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label);
 p={ready:null,promise:Promise.all([task("GI fractional exact compact",GI_F90_COMPACT_WGSL),task("GI fractional exact args",GI_F90_ARGS_WGSL),task("GI fractional actual clear",GI_FORWARD_MATERIAL_CLEAR_WGSL),task("GI exact first optical boundary proof",GI_F90_PRIMARY_PROOF_WGSL),task("GI fractional exact apply",GI_F90_APPLY_WGSL)]).then(([compact,args,clear,proof,apply])=>({compact,args,clear,proof,apply}))};
 const state=p;void p.promise.then(v=>{state.ready=v;},()=>{once.delete(device);});
 once.set(device,p);return p;
}
class Workset extends GiGpuOwner {
 readonly map:GPUBuffer;readonly counters:GPUBuffer;readonly args:GPUBuffer;readonly cfg:GPUBuffer;readonly rays:GPUBuffer;readonly originsDummy:GPUBuffer;
 constructor(graphics:GraphicsContext,readonly capacity:number){
   super(graphics.device,"GI/fractional source compact",primaryBytes(capacity),graphics.resource_accounting);
   const u=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
   this.map=this.allocate("actual source IDs",capacity*16,u);
   this.counters=this.allocate("source demand receipt",captureSourceReceipts?144:32,u|GPUBufferUsage.COPY_SRC);
   this.args=this.allocate("actual source groups",48,u|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT);
   this.cfg=this.allocate("domain and exact cap",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
   this.rays=this.allocate("actual independent primary rays",capacity*GI_SCENE_RAY_BYTES,u);
   this.originsDummy=this.allocate("cold actual origin dummy",16,u);
 }
}
/** Only constructed for a real frozen fractional source publication. It
 * borrows the View's same existing SecondaryTransport evaluation scratch,
 * never creates a second world solver or reads its own cache recursively. */
export class GiSourceExactFallback {
 private owner:Workset|null=null;private stopped=false;
 private diagnostics:ReceiptOwner|null=null;private readBusy=[false,false];
 readonly lastByDomain=new Map<"world"|"screen",GiSourceExactReceipt>();
 readonly lastPrimaryReadiness=new Map<"world"|"screen",Readonly<{commandId:number;capacity:number;profileReady:boolean;skippedColdPrimary:boolean}>>();
 readonly lastTaskReceiptByDomain = new Map<"world" | "screen", SecondaryDomainTaskReceipt>();
 private receiptIssued=new Map<"world"|"screen",number>();
 lastReceipt:GiSourceExactReceipt|null=null;
 constructor(private readonly graphics:GraphicsContext){}
 encode(command:GPUCommandContext,domain:GiSourceExactDomain,context:GiSourceExactContext,transport:SecondaryTransport):boolean{
   if(this.stopped||domain.capacity<1||!context.worldQuery.epochsConsistent||context.worldQuery.command!==command||!context.worldQuery.shadowOpticsBuffer)return false;
   const p=pipelines(this.graphics.device).ready;if(!p)return false;
   const medium=context.mediumEnabled===true||context.fog?.enabled===true;
   const requiresLocal=(context.directEnvironment??(context.physical!==null))||(context.lights.source?.elements.length??0)>0;
   const adapterBytes=(n:number)=>{
     if(this.owner?.valid&&this.owner.capacity>=Math.max(1,n))return 0;
     const g=this.graphics.vram_governor,bytes=primaryBytes(Math.max(1,n));
     return this.owner !== null && bytes > g.normalTransientOverlapBytes ? Infinity : bytes;
   };
   // Full physical current request upper bound; no previous-frame cap heuristic.
   // All actual owner bytes are reserved together, including local/alpha.
   if(!context.query.standaloneTraceReady)void context.query.ensureStandaloneTrace().catch(()=>undefined);
   if(context.materials.secondaryDielectric&&!context.query.solidSpawnTraceReady)void context.query.ensureSolidSpawnTrace().catch(()=>undefined);
   if(context.materials.hasSourceHeight&&!context.query.sourceHeightContextReady)void context.query.prepareSourceHeightContext().catch(()=>undefined);
   let wanted=transport.affordableGiSourceCapacity(context.worldQuery,context.materials,medium,requiresLocal,domain.capacity,adapterBytes);
   if (wanted === 0) {
     this.graphics.vram_governor.reclaimForAdmission(primaryBytes(1));
     wanted = transport.affordableGiSourceCapacity(
       context.worldQuery,
       context.materials,
       medium,
       requiresLocal,
       domain.capacity,
       adapterBytes
     );
   }
   let viewLease = null as GpuVramSliceLease | null;
   let capacity = 0;
   let scratch: ReturnType<SecondaryTransport["preparePrimary"]> = null;
   let admitted: ReturnType<SecondaryTransport["reserveReflectionChunk"]> = "unsupported-capability";
   try {
     const probeWanted = wanted > 0 ? wanted : 1;
     const neededViewBytes = adapterBytes(probeWanted);
     admitted =
       Number.isFinite(neededViewBytes)
         ? transport.reserveReflectionChunk(
             context.worldQuery,
             context.materials,
             medium,
             requiresLocal,
             probeWanted,
             neededViewBytes,
             context.mediumBounds,
             wanted > 0
               ? {
                   onHoldViewLease: (lease) => {
                     viewLease = lease;
                   }
                 }
               : undefined
           )
         : "unsupported-capability";
     if (wanted === 0 && admitted === "ready") {
       wanted = 1;
     }
     scratch =
       admitted === "ready" &&
       (!context.materials.hasSourceHeight || context.query.sourceHeightContextReady)
         ? transport.preparePrimary(
             command,
             wanted,
             false,
             context.materials.secondaryRecordBytes,
             context.materials.secondaryDielectric,
             medium
           )
         : null;
     capacity = Math.min(wanted, scratch?.capacity ?? 0);
     if (
       !this.owner?.valid ||
       this.owner.capacity < Math.max(1, capacity) ||
       (captureSourceReceipts && this.owner.counters.size < 144)
     ) {
       const heldBytes = viewLease?.remainingBytes ?? 0;
       const targetCap = Math.max(1, capacity);
       const requiredBytes = adapterBytes(targetCap);
       if (
         !Number.isFinite(requiredBytes) ||
         !transport.canAdmitReflectionViewBytes(requiredBytes, this.owner !== null, heldBytes)
       ) {
         capacity = 0;
         if (!this.owner?.valid) {
           return false;
         }
       } else {
         const old = this.owner;
         this.owner = new Workset(this.graphics, targetCap);
         viewLease?.commit(this.owner.byteLength);
         if (old) {
           transport.trackExternalRetirement(old.retire());
         }
       }
     }
   } finally {
     viewLease?.cancel();
   }
   const own=this.owner!;own.observe(command);const capture=captureSourceReceipts&&own.counters.size>=144;
   const device=this.graphics.device,rays=own.rays;
   const cfg=command.allocateStagingSlice(new Uint32Array([domain.capacity,capacity,Number(domain.domain==="screen"),Number(capture)]),4,65536);
   command.copyBufferToBuffer(cfg.buffer,cfg.offset,own.cfg,0,16);command.clearBuffer(own.counters);
   const group=(pipe:GPUComputePipeline,entries:GPUBindGroupEntry[])=>device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries});
   const b=(binding:number,buffer:GPUBuffer,size?:number)=>({binding,resource:{buffer,...(size!==undefined?{size}:{})}});
   const mark=command.beginComputePass({label:"GI exact fractional actual source demand"},400);mark.setPipeline(p.compact);
   mark.setBindGroup(0,group(p.compact,[b(0,domain.rays),b(1,domain.hits),b(2,domain.counts),b(3,context.worldQuery.shadowOpticsBuffer),b(4,own.counters),b(5,own.map),b(6,rays),b(7,own.cfg),b(8,scratch?.primaryOrigins??own.originsDummy)]));
   mark.dispatchWorkgroupsIndirect(domain.dispatch,0);mark.end();
   // Mark actual fractional demand even while its full physical profile is
   // cold. The mark already leaves those hits Unknown; do not encode a
   // primary query/material product which no ready common solver can consume.
   const canTrace=Boolean(scratch&&capacity>0&&context.query.standaloneTraceReady);
   const profile=canTrace?transport.prepareCurrentProfile(command,{...context,cache:null}):null;
   if(profile?.failure!==null&&profile?.failure!==undefined)throw profile.failure;
   const readiness=Object.freeze({commandId:command.id,capacity,profileReady:profile?.ready===true,skippedColdPrimary:canTrace&&profile!==null&&!profile.ready});
   this.lastPrimaryReadiness.set(domain.domain,readiness);
   const clearReadiness=()=>{if(this.lastPrimaryReadiness.get(domain.domain)===readiness)this.lastPrimaryReadiness.delete(domain.domain);};command.observeSubmission({submitted:fence=>{void fence.catch(clearReadiness);},aborted:clearReadiness,failed:clearReadiness});
   let encodedWaves = 0;
   let taskState: SecondaryDomainTaskReceipt["taskState"] = admissionStatusToTaskState(admitted);
   let sampleQualification: SecondaryDomainTaskReceipt["sampleQualification"] = SECONDARY_SAMPLE_QUALIFICATION.PARTIAL;
   let taskReason: string | null = null;
   if(scratch&&capacity>0&&context.query.standaloneTraceReady&&profile?.ready){
     const height=context.materials.hasSourceHeight;
     const canFusePrimary = context.query.prepareSharedIndirect(command, capacity, false);
     const prePass = command.beginComputePass({label:"GI fractional actual primary source"},400);
     prePass.setPipeline(p.args);
     prePass.setBindGroup(0,group(p.args,[b(0,own.counters),b(1,own.args),b(2,rays),b(3,own.cfg)]));
     prePass.dispatchWorkgroups(1);
     if (canFusePrimary) {
       scratch.exact.trace(command,context.query,context.materials,rays,scratch.hits,capacity,undefined,"GI fractional actual source",own.args,0,16,height,context.feedback,true,{buffer:own.args,offset:32},false,prePass);
       prePass.setPipeline(p.clear);
       prePass.setBindGroup(0,group(p.clear,[b(0,scratch.legacy,capacity*GI_SCENE_MATERIAL_BYTES),b(1,own.args,16)]));
       prePass.dispatchWorkgroupsIndirect(own.args,0);
       context.materials.encode(command,scratch.hits,scratch.legacy,false,context.feedback,capacity,undefined,own.args,0,400,"GI fractional exact material",prePass,0,0,own.args,32,height,scratch.exactMaterials);
       prePass.setPipeline(p.proof);
       prePass.setBindGroup(0,group(p.proof,[b(0,own.map),b(1,domain.hits),b(2,scratch.hits),b(3,scratch.exactMaterials),b(4,own.args,16),b(5,own.cfg),b(6,own.counters)]));
       prePass.dispatchWorkgroupsIndirect(own.args,0);
       prePass.end();
     } else {
       prePass.end();
       scratch.exact.trace(command,context.query,context.materials,rays,scratch.hits,capacity,undefined,"GI fractional actual source",own.args,0,16,height,context.feedback,true,{buffer:own.args,offset:32});
       const matPass=command.beginComputePass({label:"GI fractional exact material & proof"},400);
       matPass.setPipeline(p.clear);
       matPass.setBindGroup(0,group(p.clear,[b(0,scratch.legacy,capacity*GI_SCENE_MATERIAL_BYTES),b(1,own.args,16)]));
       matPass.dispatchWorkgroupsIndirect(own.args,0);
       context.materials.encode(command,scratch.hits,scratch.legacy,false,context.feedback,capacity,undefined,own.args,0,400,"GI fractional exact material",matPass,0,0,own.args,32,height,scratch.exactMaterials);
       matPass.setPipeline(p.proof);
       matPass.setBindGroup(0,group(p.proof,[b(0,own.map),b(1,domain.hits),b(2,scratch.hits),b(3,scratch.exactMaterials),b(4,own.args,16),b(5,own.cfg),b(6,own.counters)]));
       matPass.dispatchWorkgroupsIndirect(own.args,0);
       matPass.end();
     }
     // No fabricated initial physical origin/medium certificate. Existing
     // common solver explicitly pend when initial medium needs one. No cache
     // recurrence: actual outgoing is solved by the shared RR.
     const out=transport.encode(command,{...context,domain:undefined,primaryRays:rays,primaryHits:scratch.hits,primaryExactMaterials:scratch.exactMaterials,
       primaryLegacyStatus:{buffer:scratch.legacy,offset:0,size:capacity*GI_SCENE_MATERIAL_BYTES},
       primaryOrigins:scratch.primaryOrigins,primaryArgs:own.args,count:capacity,cache:null,gateActualCountClear:true,applyPrimaryMedium:true},scratch);
     encodedWaves = out.serviceWaves ?? 0;
     if (out.encoded && out.reason === null && out.outgoing && out.paths) {
       const apply=command.beginComputePass({label:"GI actual fractional outgoing publication"},400);apply.setPipeline(p.apply);
       apply.setBindGroup(0,group(p.apply,[b(0,domain.hits),b(1,own.map),b(2,out.outgoing),b(4,own.args,16),b(5,own.counters),b(6,own.cfg),b(7,out.paths,capacity*giForwardPathBytes(scratch.dielectric,scratch.medium))]));
       apply.dispatchWorkgroupsIndirect(own.args,0);apply.end();
       taskState = SECONDARY_TASK_STATE.CPU_ENCODED;
       sampleQualification = qualificationForSecondaryTaskState(taskState);
       taskReason = null;
     } else {
       taskState = out.encoded && out.reason === null ? SECONDARY_TASK_STATE.WAIT_DEPENDENCY : out.taskState;
       sampleQualification = qualificationForSecondaryTaskState(taskState);
       taskReason = out.reason ?? "gi source-exact outgoing publication unavailable";
     }
   } else {
     if (admitted === "pending-budget") {
       taskState = SECONDARY_TASK_STATE.WAIT_BUDGET;
       sampleQualification = qualificationForSecondaryTaskState(taskState);
       taskReason = "gi source-exact transport awaiting budget recovery";
     } else if (admitted === "unsupported-capability") {
       taskState = SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY;
       sampleQualification = SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED;
       taskReason = "gi source-exact transport exceeds permanent capacity";
     } else {
       taskState = SECONDARY_TASK_STATE.WAIT_DEPENDENCY;
       sampleQualification = qualificationForSecondaryTaskState(taskState);
       taskReason = readiness.skippedColdPrimary
         ? "gi source-exact transport profile cold"
         : "gi source-exact scratch or query compiling";
     }
   }
   const cpuEncodedCount =
     taskState === SECONDARY_TASK_STATE.CPU_ENCODED ||
     taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION
       ? capacity
       : 0;
   const domainTaskReceipt: SecondaryDomainTaskReceipt = Object.freeze({
     domain: "gi-source-exact",
     commandId: command.id,
     taskState,
     sampleQualification,
     requestedCount: domain.capacity,
     cpuEncodedCount,
     admittedCount: capacity,
     gpuWorkState: cpuEncodedCount > 0 ? "gpu-indirect-unread" : "not-encoded",
     gpuActualWorkCount: null,
     gpuCompletedCount: null,
     gpuPendingCount: null,
     gpuContinuationCount: null,
     encodedWaves,
     reason: taskReason,
     closure: verifySecondaryRequestClosure({
       requested: domain.capacity,
       exactComplete: 0,
       knownZero: 0,
       rrTerminated: 0,
       qualifiedApprox: 0,
       partial: taskState === SECONDARY_TASK_STATE.WAIT_DEPENDENCY && capacity > 0 ? capacity : 0,
       cpuEncodedUnverified:
         taskState === SECONDARY_TASK_STATE.CPU_ENCODED ? capacity : 0,
       waitDependency:
         taskState === SECONDARY_TASK_STATE.WAIT_DEPENDENCY
           ? (capacity > 0 ? domain.capacity - capacity : domain.capacity)
           : 0,
       waitBudget:
         taskState === SECONDARY_TASK_STATE.WAIT_BUDGET
           ? domain.capacity
           : taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ||
               taskState === SECONDARY_TASK_STATE.CPU_ENCODED ||
               taskState === SECONDARY_TASK_STATE.COMPLETE
             ? Math.max(0, domain.capacity - capacity)
             : 0,
       inCommandContinuation:
         taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ? capacity : 0,
       queuedReplay: 0,
       unsupported: taskState === SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY ? domain.capacity : 0,
       invalid: taskState === SECONDARY_TASK_STATE.INVALID_INPUT ? domain.capacity : 0,
       cancelledStale: taskState === SECONDARY_TASK_STATE.CANCELLED_STALE ? domain.capacity : 0
     })
   });
   this.lastTaskReceiptByDomain.set(domain.domain, domainTaskReceipt);
   transport.recordDomainTaskReceipt(command, domainTaskReceipt, domain.domain);
   if (
     !capture &&
     transport.gpuQualificationCommandId === command.id &&
     domainTaskReceipt.taskState === SECONDARY_TASK_STATE.CPU_ENCODED &&
     own.counters.size >= 24
   ) {
     const staging = device.createBuffer({
       label: `GI fractional source qualification (${domain.domain})`,
       size: 24,
       usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
     });
     command.copyBufferToBuffer(own.counters, 0, staging, 0, 24);
     const promise = new Promise<boolean>((resolve) => {
       const cleanup = (): void => {
         staging.destroy();
       };
       command.observeSubmission({
         submitted: (fence) => {
           void fence.then(
             async () => {
               try {
                 await staging.mapAsync(GPUMapMode.READ);
                 const x = new Uint32Array(staging.getMappedRange());
                 const requestedCount = x[0]!;
                 const footprintPending = x[2]!;
                 const overflow = x[3]!;
                 const solved = x[4]!;
                 const unresolved = x[5]!;
                 staging.unmap();
                 const gpuPending = footprintPending + overflow + unresolved;
                 const ok = gpuPending === 0 && requestedCount === solved;
                 const updatedTask = transport.resolveDomainGpuQualification(
                   command,
                   "gi-source-exact",
                   ok,
                   {
                     batchKey: domain.domain,
                     gpuActualWorkCount: requestedCount,
                     gpuCompletedCount: solved,
                     gpuPendingCount: gpuPending,
                     gpuContinuationCount: 0,
                     terminalQualification:
                       requestedCount === 0
                         ? SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO
                         : SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE
                   }
                 );
                 if (updatedTask && !this.stopped) {
                   this.lastTaskReceiptByDomain.set(domain.domain, updatedTask);
                 }
                 resolve(ok);
               } catch {
                 resolve(false);
               } finally {
                 cleanup();
               }
             },
             () => {
               cleanup();
               resolve(false);
             }
           );
         },
         aborted: () => {
           cleanup();
           resolve(false);
         },
         failed: () => {
           cleanup();
           resolve(false);
         }
       });
     });
     transport.recordPendingSourceExactQualification(command, promise);
   }
   // Only actual diagnostic capture asks for readback. Reuse two accounted
   // buffers across commands and never map before its real submit fence.
   const free=this.readBusy.indexOf(false);
   if(capture&&free>=0&&this.receiptIssued.get(domain.domain)!==command.id){
     if(!this.diagnostics&&transport.canAdmitReflectionViewBytes(288,false))this.diagnostics=new ReceiptOwner(this.graphics);
     const diag=this.diagnostics;
     if(diag?.valid){
       diag.observe(command);this.receiptIssued.set(domain.domain,command.id);
       const sharedHitBytes=scratch?.hits.size??0,adapterBytesNow=own.byteLength;
       const read=diag.read[free]!;this.readBusy[free]=true;
       command.copyBufferToBuffer(own.counters,0,read,0,144);
       let finished=false;const finish=()=>{if(!finished){finished=true;this.readBusy[free]=false;if(this.stopped&&!this.readBusy.some(Boolean)){transport.trackExternalRetirement(diag.retire());this.diagnostics=null;}}};
       const result=()=>{void read.mapAsync(GPUMapMode.READ).then(()=>{
         const x=new Uint32Array(read.getMappedRange().slice(0));read.unmap();
         const gpuPending = x[2]! + x[3]! + x[5]!;
         const updatedTask = transport.resolveDomainGpuQualification(
           command,
           "gi-source-exact",
           gpuPending === 0 && x[0]! === x[4]!,
           {
             batchKey: domain.domain,
             gpuActualWorkCount: x[0]!,
             gpuCompletedCount: x[4]!,
             gpuPendingCount: gpuPending,
             gpuContinuationCount: 0,
             terminalQualification:
               x[0]! === 0
                 ? SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO
                 : SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE
           }
         );
         if (updatedTask && !this.stopped) {
           this.lastTaskReceiptByDomain.set(domain.domain, updatedTask);
         }
         const closure = verifySecondaryRequestClosure({
           requested: x[0]!,
           exactComplete: x[4]!,
           knownZero: 0,
           rrTerminated: 0,
           qualifiedApprox: 0,
           partial: x[5]!,
           waitDependency: x[2]!,
           waitBudget: x[3]!,
           inCommandContinuation: 0,
           queuedReplay: 0,
           unsupported: 0,
           invalid: 0,
           cancelledStale: 0
         });
         const r={domain:domain.domain,commandId:command.id,primaryProof:Object.freeze({checked:x[33]!,qualified:x[34]!,rejected:x[35]!,sharedHitBytes,duplicateHitBytes:0,adapterBytes:adapterBytesNow}),requested:x[0]!,pointRequests:x[1]!,footprintPending:x[2]!,overflow:x[3]!,solved:x[4]!,unresolved:x[5]!,capacity,maxSolvedRadiance:new Float32Array(x.buffer)[6]!,textureSolved:x[7]!,closure,glassProof:Object.freeze({boundary:x[8]!,primaryHit:x[9]!,exactIdentity:x[10]!,exactClosure:x[11]!,exactDistance:x[12]!,outgoingReady:x[13]!,frontFace:x[14]!,pathUnstarted:x[15]!,pathActive:x[16]!,pathDone:x[17]!,mediumValid:x[18]!,mediumNonempty:x[19]!,twoOrMoreBounces:x[20]!,applied:x[21]!,positive:x[22]!,boundsComplete:context.mediumBounds?.complete===true,boundsCount:context.mediumBounds?.boxes.length??0,materialMatch:x[23]!,ordinalMatch:x[24]!,primitiveMatch:x[25]!,mismatchCount:x[32]!,firstMismatch:Object.freeze(Array.from(x.slice(26,32)))})};
         if(!this.stopped&&(this.lastByDomain.get(domain.domain)?.commandId??-1)<=r.commandId){this.lastByDomain.set(domain.domain,r);this.lastReceipt=r;}
       }).catch(()=>undefined).finally(finish);};
       command.observeSubmission({submitted:fence=>{void fence.then(result,finish);},aborted:finish,failed:finish});
     }
   }
   return true; // mark pass is encoded; all unresolved source hits stay Unknown
 }
 retire(transport?: SecondaryTransport):void{if(this.stopped)return;this.stopped=true;const track=(p:Promise<void>|undefined)=>{if(transport)transport.trackExternalRetirement(p);else void p;};track(this.owner?.retire());this.owner=null;if(!this.readBusy.some(Boolean)){track(this.diagnostics?.retire());this.diagnostics=null;}this.lastByDomain.clear();this.lastPrimaryReadiness.clear();this.lastTaskReceiptByDomain.clear();this.receiptIssued.clear();}
}
