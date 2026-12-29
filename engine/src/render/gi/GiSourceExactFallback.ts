import {captureAmortizationOff} from "../../devtools/CaptureOverrides.js";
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
import {GI_FORWARD_MATERIAL_CLEAR_WGSL} from "../../shaders/gi/gi_forward_incident.js";
import {giCardEndpointWgsl} from "../../shaders/gi/gi_card_endpoint.js";
import {FOG_UNIFORM_BYTES} from "../../shaders/atmosphere/height_fog.js";
import {planTransportDomain,type TransportDomainRange} from "./TransportDomainPlan.js";
import {GI_F90_COMPACT_WGSL,giF90CompactWgsl,GI_F90_RANGE_ARGS_WGSL,GI_F90_ARGS_WGSL,GI_F90_PRIMARY_PROOF_WGSL,giF90PrimaryProofWgsl,GI_F90_APPLY_WGSL} from "../../shaders/gi/gi_source_exact_fallback.js";
export interface GiSourceExactDomain {
 readonly domain:"world"|"screen";
 readonly hasOpticalBoundary?:boolean;
 readonly cardScreen?:Readonly<{dirs:GPUBuffer;probes:GPUBuffer;spp:number;octSize:number}>;
 readonly cardWorld?:Readonly<{receiverSlots:GPUBuffer}>;
 /** Existing compact precision frontier; the original lane remains canonical. */
 readonly precision?:GPUBuffer;
 readonly rays:GPUBuffer;readonly hits:GPUBuffer;readonly primaryFacts?:GPUBuffer;readonly primaryRays?:GPUBuffer;readonly counts:GPUBuffer;readonly dispatch:GPUBuffer;readonly capacity:number;
}
export type GiSourceExactContext=Omit<SecondaryTransportInput,"primaryRays"|"primaryHits"|"primaryExactMaterials"|"primaryLegacyStatus"|"primaryOrigins"|"primaryArgs"|"count"> & {
  /** Same-command output dependency, invoked once before screen shading (and
   * before screen solve when full combined admission is unavailable). */
  readonly completeWorld?:(admitted:boolean)=>void;
};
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
export function giSourceExactReceiptCaptureEnabled():boolean{return captureSourceReceipts;}
const primaryBytes=(n:number)=>n*(16+GI_SCENE_RAY_BYTES)+512+FOG_UNIFORM_BYTES;
class ReceiptOwner extends GiGpuOwner{
 readonly read:readonly GPUBuffer[];
 constructor(graphics:GraphicsContext){super(graphics.device,"GI fractional diagnostic",288,graphics.resource_accounting);this.read=[0,1].map(i=>this.allocate("reusable readback "+i,144,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ));}
}
export interface GiSourceExactDemandFeedback {
 readonly domain:"world"|"screen";readonly commandId:number;readonly combined:boolean;
 readonly pointRequests:number;readonly actualRequested:number|null;readonly completed:number|null;readonly pending:number|null;
 readonly sharedSurvivors:number|null;readonly admittedCapacity:number;readonly encodedWaves:number;
}
class DemandOwner extends GiGpuOwner {
 readonly read:readonly GPUBuffer[];
 constructor(graphics:GraphicsContext){super(graphics.device,"GI exact active demand feedback",192,graphics.resource_accounting);this.read=[0,1,2,3].map(i=>this.allocate("actual demand "+i,48,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ));}
}
type Pipes={compact:GPUComputePipeline;prefill:GPUComputePipeline;rangeArgs:GPUComputePipeline;args:GPUComputePipeline;clear:GPUComputePipeline;proof:GPUComputePipeline;compactProof:GPUComputePipeline;apply:GPUComputePipeline};
const cardPrograms=new WeakMap<GPUDevice,Map<string,{pipe:GPUComputePipeline|null;failed:boolean}>>();
function cardProgram(device:GPUDevice,screen:boolean,physical:boolean){
 let profiles=cardPrograms.get(device);if(!profiles){profiles=new Map();cardPrograms.set(device,profiles);}
 const key=String(screen)+String(physical);let current=profiles.get(key);if(!current){
  const state={pipe:null as GPUComputePipeline|null,failed:false};current=state;profiles.set(key,state);
  const label='Actual ordinary source card '+(screen?'screen':'world')+(physical?' Air':'');
  void PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout:'auto',compute:{module:device.createShaderModule({label,code:giCardEndpointWgsl(screen,physical)}),entryPoint:'main'}}),label).then(p=>state.pipe=p,()=>state.failed=true);
 }return current;
}
const once=new WeakMap<GPUDevice,{ready:Pipes|null;promise:Promise<Pipes>}>();
function pipelines(device:GPUDevice){
 let p=once.get(device);if(p)return p;
 const queue=PipelineCompilationQueue.forDevice(device);
 const task=(label:string,code:string)=>queue.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label);
 p={ready:null,promise:Promise.all([task("GI fractional exact compact",GI_F90_COMPACT_WGSL),task("GI source current canonical fact prefill",giF90CompactWgsl(true)),task("GI fractional current range args",GI_F90_RANGE_ARGS_WGSL),task("GI fractional exact args",GI_F90_ARGS_WGSL),task("GI fractional actual clear",GI_FORWARD_MATERIAL_CLEAR_WGSL),task("GI exact first optical boundary proof",GI_F90_PRIMARY_PROOF_WGSL),task("GI compact exact first optical boundary proof",giF90PrimaryProofWgsl(true)),task("GI fractional exact apply",GI_F90_APPLY_WGSL)]).then(([compact,prefill,rangeArgs,args,clear,proof,compactProof,apply])=>({compact,prefill,rangeArgs,args,clear,proof,compactProof,apply}))};
 const state=p;void p.promise.then(v=>{state.ready=v;},()=>{once.delete(device);});
 once.set(device,p);return p;
}
class Workset extends GiGpuOwner {
 readonly map:GPUBuffer;readonly counters:GPUBuffer;readonly args:GPUBuffer;readonly cfg:GPUBuffer;readonly cfgScreen:GPUBuffer;readonly rangeArgs:GPUBuffer;readonly rays:GPUBuffer;readonly originsDummy:GPUBuffer;readonly sourceRayDummy:GPUBuffer;readonly clearFog:GPUBuffer;
 constructor(graphics:GraphicsContext,readonly capacity:number){
   super(graphics.device,"GI/fractional source compact",primaryBytes(capacity),graphics.resource_accounting);
   const u=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
   this.map=this.allocate("actual source IDs",capacity*16,u);
   this.counters=this.allocate("source demand receipt",304,u|GPUBufferUsage.COPY_SRC);
   this.args=this.allocate("actual source groups",48,u|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT);
   this.cfg=this.allocate("domain and exact cap",32,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
   this.cfgScreen=this.allocate("screen domain exact cap",32,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
   this.rangeArgs=this.allocate("actual current range dispatch",16,u|GPUBufferUsage.INDIRECT);
   this.rays=this.allocate("actual independent primary rays",capacity*GI_SCENE_RAY_BYTES,u);
   this.originsDummy=this.allocate("cold actual origin dummy",16,u);this.sourceRayDummy=this.allocate("unpublished source ray dummy",48,u);this.clearFog=this.allocate("clear actual card medium uniform",FOG_UNIFORM_BYTES,GPUBufferUsage.UNIFORM);
 }
}
/** Only constructed for a real frozen fractional source publication. It
 * borrows the View's same existing SecondaryTransport evaluation scratch,
 * never creates a second world solver or reads its own cache recursively. */
export class GiSourceExactFallback {
 private owner:Workset|null=null;private stopped=false;
 private diagnostics:ReceiptOwner|null=null;private readBusy=[false,false];
 private demandOwner:DemandOwner|null=null;private demandBusy=[false,false,false,false];
 readonly lastDemandByDomain=new Map<"world"|"screen",GiSourceExactDemandFeedback>();
 readonly lastByDomain=new Map<"world"|"screen",GiSourceExactReceipt>();
 readonly lastPrimaryReadiness=new Map<"world"|"screen",Readonly<{commandId:number;capacity:number;profileReady:boolean;skippedColdPrimary:boolean;qualificationRequested:boolean;cardOwnerReady?:boolean;cardOwnerFailed?:boolean}>>();
 readonly lastTaskReceiptByDomain = new Map<"world" | "screen", SecondaryDomainTaskReceipt>();
 readonly lastQualificationByDomain=new Map<"world"|"screen",Readonly<{commandId:number;requested:number;pointRequests:number;footprintPending:number;overflow:number;solved:number;unresolved:number;detail:readonly number[]|null}>>();
 private receiptIssued=new Map<"world"|"screen",number>();
 lastReceipt:GiSourceExactReceipt|null=null;
 constructor(private readonly graphics:GraphicsContext){}
 encodeBatch(command:GPUCommandContext,domains:readonly GiSourceExactDomain[],context:GiSourceExactContext,transport:SecondaryTransport):readonly boolean[]{
   // Formal source diagnostic retains the two immutable domain receipts.
   // Production merges only when the full combined current upper envelope
   // fits. No previous-frame demand estimate can remove an actual request.
   if(domains.length===2&&domains[0]!.domain==="world"&&domains[1]!.domain==="screen"&&
      !captureSourceReceipts&&context.lightingField?.coarseAtlas!==true&&transport.explicitQualificationReadbackCommandId!==command.id){
     const capacity=domains[0]!.capacity+domains[1]!.capacity;
     if(capacity<0x80000000&&this.encode(command,{...domains[0]!,capacity},context,transport,domains)){context.completeWorld?.(true);return [true,true];}
   }
   return domains.map(domain=>{const admitted=this.encode(command,domain,context,transport);if(domain.domain==="world")context.completeWorld?.(admitted);return admitted;});
 }
 encode(command:GPUCommandContext,domain:GiSourceExactDomain,context:GiSourceExactContext,transport:SecondaryTransport,batch?:readonly GiSourceExactDomain[],range?:TransportDomainRange):boolean{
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
   const sourceUpper=range?.count??domain.capacity;
   const batchKey=(d:GiSourceExactDomain)=>range?`${d.domain}/range/${range.base}`:d.domain;
   const solveRanges=(admittedCapacity:number):boolean=>{
     // Disjoint current GPU source slots, not a demand estimate or next-frame debt.
     this.lastDemandByDomain.delete(domain.domain);this.lastByDomain.delete(domain.domain);this.lastTaskReceiptByDomain.delete(domain.domain);if(!range)this.lastQualificationByDomain.delete(domain.domain);
     let complete=true,profileReady=true;
     for(const part of planTransportDomain(sourceUpper,admittedCapacity).ranges){
       const processed=this.encode(command,domain,context,transport,undefined,{base:(range?.base??0)+part.base,count:part.count});
       complete=processed&&complete;
       const p=this.lastPrimaryReadiness.get(domain.domain);
       profileReady=profileReady&&processed&&p?.commandId===command.id&&p.profileReady;
     }
     if(!range){
       const r=transport.sourceExactRangeReceipt(command,domain.domain);
       const p=this.lastPrimaryReadiness.get(domain.domain);
       if(r&&r.requestedCount===sourceUpper)this.lastTaskReceiptByDomain.set(domain.domain,r);
       if(p?.commandId===command.id){const aggregate=Object.freeze({...p,profileReady:profileReady&&r?.requestedCount===sourceUpper&&r.cpuEncodedCount===sourceUpper});this.lastPrimaryReadiness.set(domain.domain,aggregate);
         const revoke=()=>{if(this.lastPrimaryReadiness.get(domain.domain)===aggregate)this.lastPrimaryReadiness.delete(domain.domain);};command.observeSubmission({submitted:f=>{void f.catch(revoke);},aborted:revoke,failed:revoke});}
     }
     return complete;
   };
   let wanted=transport.affordableGiSourceCapacity(context.worldQuery,context.materials,medium,requiresLocal,sourceUpper,adapterBytes,context.mediumBounds);
   if (wanted === 0) {
     this.graphics.vram_governor.reclaimForAdmission(primaryBytes(1));
     wanted = transport.affordableGiSourceCapacity(
       context.worldQuery,
       context.materials,
       medium,
       requiresLocal,
       sourceUpper,
       adapterBytes,context.mediumBounds
     );
   }
   const strictFullEnvelope =
     captureSourceReceipts ||
     transport.explicitQualificationReadbackCommandId === command.id ||
     false ||
     context.lightingField == null;
   if (batch && (wanted <= 0 || (strictFullEnvelope && wanted < sourceUpper))) {
     return false;
   }
   if (!batch && strictFullEnvelope && wanted > 0 && wanted < sourceUpper) {
     return solveRanges(wanted);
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
             medium,context.materials.hasSourceHeight,context.query.hasQualifiedZeroAlphaGeometry(command)&&!captureAmortizationOff("revert.transport-exact-zero-alpha")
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
   if (batch && (capacity <= 0 || (strictFullEnvelope && capacity !== sourceUpper))) {
     return false;
   }
   if (!batch && strictFullEnvelope && capacity > 0 && capacity < sourceUpper) {
     return solveRanges(capacity);
   }
   const own=this.owner!;own.observe(command);const capture=!range&&captureSourceReceipts&&own.counters.size>=144;
   // Ordinary frames need no accounting atomics except the actual compact
   // count. Formal same-command qualification, however, needs the real six
   // counters even without full 144-byte diagnostic capture. Bit0 buys full
   // diagnostics; bit1 buys only the real compact request closure.
   const detail=!capture&&transport.sourceExactQualificationDetailsEnabled;
   const qualification=detail||transport.gpuQualificationCommandId===command.id||(range!==undefined&&captureSourceReceipts);

   const device=this.graphics.device,rays=own.rays;
   const domains=batch??[domain];
   const hasCurrentFacts=domains.some(d=>d.primaryFacts!==undefined&&d.primaryRays!==undefined);
   if(hasCurrentFacts&&!context.query.compactFactTraceReady(false,false,true))void context.query.prepareCompactFactTrace(false,false,true).catch(()=>undefined);
   const prefilled=!!scratch?.compactFacts&&hasCurrentFacts&&context.query.compactFactTraceReady(false,false,true);
   // The independent exact evidence path must not inherit a production
   // approximation. Only normal candidate queries may end at the real
   // shared ordinary surface; mark that completion as FIELD, never F90.
   const usesSceneField=!captureSourceReceipts&&transport.explicitQualificationReadbackCommandId!==command.id&&context.lightingField!=null;
   const currentProfileContext=usesSceneField?context:{...context,lightingField:null};
   const receiptFlags=Number(capture)|(Number(qualification)<<1)|(batch?4:0)|(usesSceneField?16:0)|(detail?32:0)|Number((context.lights.source?.elements.length??0)>0)*64|Number(context.directEnvironment??(context.physical!==null))*128;
   const cfgFor=(d:GiSourceExactDomain)=>batch&&d.domain==="screen"?own.cfgScreen:own.cfg;
   for(const d of domains){const cfg=command.allocateStagingSlice(new Uint32Array([d.capacity,capacity,Number(d.domain==="screen"),receiptFlags|(d.precision?256:0),range?.base??0,range?.count??d.capacity,Number(prefilled&&d.primaryFacts!==undefined&&d.primaryRays!==undefined),d.cardScreen?d.cardScreen.spp|(d.cardScreen.octSize<<8):0]),4,65536);command.copyBufferToBuffer(cfg.buffer,cfg.offset,cfgFor(d),0,32);}
   command.clearBuffer(own.counters);
   // Same current medium bounds publication as the exact remainder. The
   // current card may not certify its own hidden dielectric origin.
   const cardField=usesSceneField&&context.lightingField?.coarseAtlas===true&&context.lightingField.commandId===command.id?context.lightingField:null;
   const cardBounds=cardField&&context.mediumBounds?.complete===true&&(!medium||context.physical)?transport.ensureMediumBounds(command,context.mediumBounds,cardField.lease,context.query):null;
   const cardRoutes=domains.map(d=>cardField&&d.primaryFacts&&d.primaryRays&&(d.cardScreen||d.cardWorld)?cardProgram(device,d.domain==="screen",context.physical!==null):null);
   const group=(pipe:GPUComputePipeline,entries:GPUBindGroupEntry[])=>device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries});
   const b=(binding:number,buffer:GPUBuffer,size?:number)=>({binding,resource:{buffer,...(size!==undefined?{size}:{})}});
   const mark=command.beginComputePass({label:"GI exact fractional actual source demand"},400);
   for(const [domainIndex,d] of domains.entries()){
     const frontier=d.precision??d.counts;const dispatch=d.precision??d.dispatch;
     if(range){mark.setPipeline(p.rangeArgs);mark.setBindGroup(0,group(p.rangeArgs,[b(0,frontier),b(1,cfgFor(d)),b(2,own.rangeArgs)]));mark.dispatchWorkgroups(1);}
     const card=cardRoutes[domainIndex]?.pipe;
     if(card&&cardField&&cardBounds&&d.primaryFacts&&d.primaryRays){
       mark.setPipeline(card);
       mark.setBindGroup(0,group(card,[b(0,d.rays),b(1,d.hits),b(2,frontier),b(3,d.primaryFacts),b(4,d.primaryRays),b(5,cardField.geometry),b(6,cardBounds.buffer,cardBounds.size),b(7,own.counters),b(8,cfgFor(d)),...(d.cardScreen?[b(9,d.cardScreen.dirs),b(10,d.cardScreen.probes)]:[b(9,d.cardWorld!.receiverSlots)])]));
       if(context.physical){const v=context.physical;mark.setBindGroup(1,device.createBindGroup({layout:card.getBindGroupLayout(1),entries:[
        {binding:0,resource:{buffer:v.parameters}},{binding:1,resource:v.luts.views.transmittance},{binding:2,resource:v.luts.views.irradiance},{binding:3,resource:v.luts.views.multiScattering},{binding:4,resource:v.luts.sampler},{binding:5,resource:{buffer:context.fog?.parametersBuffer??own.clearFog}}
       ]}));}
       mark.dispatchWorkgroupsIndirect(range?own.rangeArgs:dispatch,0);
     }
     const markPipe=prefilled?p.prefill:p.compact;mark.setPipeline(markPipe);
     mark.setBindGroup(0,group(markPipe,[b(0,d.rays),b(1,d.hits),b(2,frontier),b(3,context.worldQuery.shadowOpticsBuffer),b(4,own.counters),b(5,own.map),b(6,rays),b(7,cfgFor(d)),b(8,scratch?.primaryOrigins??own.originsDummy),...(prefilled?[b(9,d.primaryFacts??own.originsDummy),b(10,scratch!.hits),b(11,d.primaryRays??own.sourceRayDummy)]:[])]));
     mark.dispatchWorkgroupsIndirect(range?own.rangeArgs:dispatch,0);
   }
   mark.end();
   // Mark actual fractional demand even while its full physical profile is
   // cold. The mark already leaves those hits Unknown; do not encode a
   // primary query/material product which no ready common solver can consume.
   const canTrace=Boolean(scratch&&capacity>0&&context.query.standaloneTraceReady);
   const profile=canTrace?transport.prepareCurrentProfile(command,{...currentProfileContext}):null;
   if(profile?.failure!==null&&profile?.failure!==undefined)throw profile.failure;
   const readiness=Object.freeze({commandId:command.id,capacity,profileReady:profile?.ready===true,skippedColdPrimary:canTrace&&profile!==null&&!profile.ready,qualificationRequested:qualification,cardOwnerReady:!!cardBounds&&cardRoutes.every(r=>r?.pipe!==null&&r!==null),cardOwnerFailed:cardRoutes.some(r=>r?.failed===true)});
   for(const d of domains)this.lastPrimaryReadiness.set(d.domain,readiness);
   const clearReadiness=()=>{for(const d of domains)if(this.lastPrimaryReadiness.get(d.domain)===readiness)this.lastPrimaryReadiness.delete(d.domain);};command.observeSubmission({submitted:fence=>{void fence.catch(clearReadiness);},aborted:clearReadiness,failed:clearReadiness});
   let encodedWaves = 0;
   let survivors:GPUBuffer|null=null;
   let taskState: SecondaryDomainTaskReceipt["taskState"] = admissionStatusToTaskState(admitted);
   let sampleQualification: SecondaryDomainTaskReceipt["sampleQualification"] = SECONDARY_SAMPLE_QUALIFICATION.PARTIAL;
   let taskReason: string | null = null;
   if(scratch&&capacity>0&&context.query.standaloneTraceReady&&profile?.ready){
     const height=context.materials.hasSourceHeight;
     const compact=scratch.compactFacts&&scratch.compactMaterials;
     const proofPipe=compact?p.compactProof:p.proof;
     const canFusePrimary=context.query.prepareSharedIndirect(command,capacity,false,undefined,compact,prefilled);
     const packets=compact?transport.prepareMaterialPackets(command,context.query,context.materials,capacity,own.args):undefined;
     if(compact&&!packets)command.clearBuffer(scratch.extensionCounter,0,16);
     const prePass=command.beginComputePass({label:"GI fractional actual primary source"},400);
     prePass.setPipeline(p.args);
     prePass.setBindGroup(0,group(p.args,[b(0,own.counters),b(1,own.args),b(2,rays),b(3,own.cfg)]));
     prePass.dispatchWorkgroups(1);
     if(!canFusePrimary)prePass.end();
     if(compact)scratch.exact.traceCompact(command,context.query,rays,scratch.hits,capacity,own.args,16,false,undefined,canFusePrimary?prePass:undefined,prefilled);
     else scratch.exact.trace(command,context.query,context.materials,rays,scratch.hits,capacity,undefined,"GI fractional actual source",own.args,0,16,height,context.feedback,true,{buffer:own.args,offset:32},false,canFusePrimary?prePass:undefined);
     const matPass=canFusePrimary?prePass:command.beginComputePass({label:"GI fractional exact material & proof"},400);
     if(compact){
       if(!context.materials.encodeCompactExact(command,context.query,rays,scratch.hits,scratch.exactMaterials,scratch.extensionCounter,capacity,own.args,0,context.feedback,matPass,packets)){matPass.end();return false;}
     }else{
       matPass.setPipeline(p.clear);
       matPass.setBindGroup(0,group(p.clear,[b(0,scratch.legacy,capacity*GI_SCENE_MATERIAL_BYTES),b(1,own.args,16)]));
       matPass.dispatchWorkgroupsIndirect(own.args,0);
       context.materials.encode(command,scratch.hits,scratch.legacy,false,context.feedback,capacity,undefined,own.args,0,400,"GI fractional exact material",matPass,0,0,own.args,32,height,scratch.exactMaterials);
     }
     matPass.setPipeline(proofPipe);
     for(const d of domains){matPass.setBindGroup(0,group(proofPipe,[b(0,own.map),b(1,d.hits),b(2,scratch.hits),b(3,scratch.exactMaterials),b(4,own.args,16),b(5,cfgFor(d)),b(6,own.counters)]));matPass.dispatchWorkgroupsIndirect(own.args,0);}
     matPass.end();
     // No fabricated initial physical origin/medium certificate. Existing
     // common solver explicitly pends when initial medium needs one.
     let out=transport.encode(command,{...currentProfileContext,domain:undefined,primaryRays:rays,primaryHits:scratch.hits,primaryExactMaterials:scratch.exactMaterials,
       primaryLegacyStatus:{buffer:scratch.legacy,offset:0,size:compact?GI_SCENE_MATERIAL_BYTES:capacity*GI_SCENE_MATERIAL_BYTES},
       primaryOrigins:scratch.primaryOrigins,primaryArgs:own.args,count:capacity,gateActualCountClear:true,applyPrimaryMedium:true,worldDiffuseRecurrence:usesSceneField&&context.lightingField?.coarseAtlas===true&&domain.domain==="world"&&!batch,...(usesSceneField&&!capture?{serviceWaves:4}:{})},scratch);
     // The ordinary field can finish its owned response in the first
     // four rounds. Only the true, already sampled surviving physical
     // path IDs receive the rest of the original sixteen-round exact
     // service envelope. No primary query, material, sampled coin, NEE
     // or receiver mapping is restarted. A real survivor is still
     // explicitly unresolved if that finite envelope cannot close it.
     if(usesSceneField&&!capture&&out.encoded&&out.reason===null&&out.resumeCurrent){
       const tail=out.survivorQueue?.args;
       if(detail&&tail)command.copyBufferToBuffer(tail,12,own.counters,22*4,4);
       const remaining=16-(out.serviceWaves??0);
       if(remaining>0)out=out.resumeCurrent(remaining);
       if(detail&&out.survivorQueue)command.copyBufferToBuffer(out.survivorQueue.args,12,own.counters,23*4,4);
     }
     encodedWaves = out.serviceWaves ?? 0;
     survivors=out.survivorQueue?.args??null;
     if (out.encoded && out.reason === null && out.outgoing && out.paths) {
       const apply=command.beginComputePass({label:"GI actual fractional outgoing publication"},400);
       for(const d of domains){const pipe=p.apply;apply.setPipeline(pipe);apply.setBindGroup(0,group(pipe,[b(0,d.hits),b(1,own.map),b(2,out.outgoing),b(4,own.args,16),b(5,own.counters),b(6,cfgFor(d)),b(7,out.paths)]));
       apply.dispatchWorkgroupsIndirect(own.args,0);}apply.end();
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
   const taskReceipt=(d:GiSourceExactDomain):SecondaryDomainTaskReceipt=>{
    const requested=range?.count??d.capacity;const cap=Math.min(capacity,requested),encoded=Math.min(cpuEncodedCount,requested);
    return Object.freeze({
     domain: "gi-source-exact",
     commandId: command.id,
     taskState,
     sampleQualification,
     requestedCount: requested,
     cpuEncodedCount:encoded,
     admittedCount: cap,
     gpuWorkState: encoded > 0 ? "gpu-indirect-unread" : "not-encoded",
     gpuActualWorkCount: null,
     gpuCompletedCount: null,
     gpuPendingCount: null,
     gpuContinuationCount: null,
     encodedWaves:batch&&d.domain==="screen"?0:encodedWaves,
     reason: taskReason,
     closure: verifySecondaryRequestClosure({
       requested: requested,
       exactComplete: 0,
       knownZero: 0,
       rrTerminated: 0,
       qualifiedApprox: 0,
       partial: taskState === SECONDARY_TASK_STATE.WAIT_DEPENDENCY && cap > 0 ? cap : 0,
       cpuEncodedUnverified:
         taskState === SECONDARY_TASK_STATE.CPU_ENCODED ? cap : 0,
       waitDependency:
         taskState === SECONDARY_TASK_STATE.WAIT_DEPENDENCY
           ? (cap > 0 ? requested - cap : requested)
           : 0,
       waitBudget:
         taskState === SECONDARY_TASK_STATE.WAIT_BUDGET
           ? requested
           : taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ||
               taskState === SECONDARY_TASK_STATE.CPU_ENCODED ||
               taskState === SECONDARY_TASK_STATE.COMPLETE
             ? Math.max(0, requested - cap)
             : 0,
       inCommandContinuation:
         taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ? cap : 0,
       queuedReplay: 0,
       unsupported: taskState === SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY ? requested : 0,
       invalid: taskState === SECONDARY_TASK_STATE.INVALID_INPUT ? requested : 0,
       cancelledStale: taskState === SECONDARY_TASK_STATE.CANCELLED_STALE ? requested : 0
     })
   });};
   const domainTaskReceipt=taskReceipt(domains[0]!);
   for(const d of domains){const receipt=taskReceipt(d);if(!range)this.lastTaskReceiptByDomain.set(d.domain,receipt);transport.recordDomainTaskReceipt(command,receipt,batchKey(d));}
   if(!range&&!capture&&!qualification)this.captureActualDemand(command,domains,own,capacity,encodedWaves,survivors,batch!==undefined ,transport,(receiptFlags&15)!==0);
   if (
     !capture &&
     qualification &&
     domainTaskReceipt.taskState === SECONDARY_TASK_STATE.CPU_ENCODED &&
     own.counters.size >= (batch ? 168 : 24)
   ) {
     const stride=detail?144:24;
     const sliceBytes = stride * domains.length+(detail?4:0);
     const staging = device.createBuffer({
       label: `GI fractional source qualification (${batch ? "combined" : domain.domain})`,
       size: sliceBytes,
       usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
     });
     for (let idx = 0; idx < domains.length; idx++) {
       const srcOffset = batch && domains[idx]!.domain === "screen" ? 144 : 0;
       command.copyBufferToBuffer(own.counters, srcOffset, staging, idx * stride, stride);
     }
     if(detail)command.copyBufferToBuffer(own.counters,73*4,staging,stride*domains.length,4);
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
                 const x = new Uint32Array(staging.getMappedRange()).slice();
                 staging.unmap();
                 let allOk = true;
                 for (let idx = 0; idx < domains.length; idx++) {
                   const d = domains[idx]!;
                   const base = idx * (stride/4);
                   const requestedCount = x[base]!;
                   const footprintPending = x[base + 2]!;
                   const overflow = x[base + 3]!;
                   const solved = x[base + 4]!;
                   const unresolved = x[base + 5]!;
                   const gpuPending = footprintPending + overflow + unresolved;
                   const ok = gpuPending === 0 && requestedCount === solved;
                   allOk = allOk && ok;
                   const evidence=Object.freeze({commandId:command.id,requested:requestedCount,pointRequests:x[base+1]!,footprintPending,overflow,solved,unresolved,detail:detail?Array.from(x.slice(base+8,base+36)):null,...(detail&&!batch?{cardSolved:x[stride*domains.length/4]}:{})});
                   if(!range&&!this.stopped&&(this.lastQualificationByDomain.get(d.domain)?.commandId??-1)<=command.id)this.lastQualificationByDomain.set(d.domain,evidence);
                   const updatedTask = transport.resolveDomainGpuQualification(
                     command,
                     "gi-source-exact",
                     ok,
                     {
                       batchKey: batchKey(d),
                       gpuActualWorkCount: requestedCount,
                       gpuCompletedCount: solved,
                       gpuPendingCount: gpuPending,
                       gpuContinuationCount: 0,
                       terminalQualification:
                         requestedCount === 0
                           ? SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO
                           : usesSceneField?SECONDARY_SAMPLE_QUALIFICATION.QUALIFIED_APPROX:SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE
                     }
                   );
                   if (updatedTask && !this.stopped) {
                     const ownTask=range?transport.sourceExactRangeReceipt(command,d.domain):transport.domainTaskBatchReceipt(command,"gi-source-exact",batchKey(d));
                     if(ownTask&&(!range||ownTask.gpuWorkState!=="gpu-indirect-unread")&&(this.lastTaskReceiptByDomain.get(d.domain)?.commandId??-1)<=command.id)this.lastTaskReceiptByDomain.set(d.domain,ownTask);
                   }
                 }
                 resolve(allOk);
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
             batchKey: batchKey(domain),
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
           const ownTask=transport.domainTaskBatchReceipt(command,"gi-source-exact",batchKey(domain));if(ownTask)this.lastTaskReceiptByDomain.set(domain.domain,ownTask);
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
 private captureActualDemand(command:GPUCommandContext,domains:readonly GiSourceExactDomain[],own:Workset,capacity:number,waves:number,survivors:GPUBuffer|null,combined:boolean,transport:SecondaryTransport,requiredReceipt:boolean):void{
   if(!this.demandOwner&&transport.canAdmitReflectionViewBytes(192,false))this.demandOwner=new DemandOwner(this.graphics);
   const owner=this.demandOwner;if(!owner?.valid)return;owner.observe(command);
   for(const d of domains){
     const free=this.demandBusy.indexOf(false);if(free<0)break;
     this.demandBusy[free]=true;const read=owner.read[free]!;
     const offset=combined&&d.domain==="screen"?144:0;
     // Individual ordinary work already maintains actual runnable count; no
     // per-ray diagnostic atomics are added. Combined has exact domain closure.
     if(requiredReceipt)command.copyBufferToBuffer(own.counters,offset,read,0,24);
     else command.copyBufferToBuffer(own.counters,4,read,4,4);
     if(survivors)command.copyBufferToBuffer(survivors,12,read,24,4);
     let finished=false;const finish=()=>{if(finished)return;finished=true;this.demandBusy[free]=false;if(this.stopped&&!this.demandBusy.some(Boolean)){transport.trackExternalRetirement(owner.retire());this.demandOwner=null;}};
     const result=()=>{void read.mapAsync(GPUMapMode.READ).then(()=>{
       const x=new Uint32Array(read.getMappedRange());const demand=Object.freeze({domain:d.domain,commandId:command.id,combined,
         pointRequests:x[1]!,actualRequested:requiredReceipt?x[0]!:null,completed:requiredReceipt?x[4]!:null,
         pending:requiredReceipt?Math.max(0,x[0]!-x[4]!):null,sharedSurvivors:survivors?x[6]!:null,
         admittedCapacity:Math.min(capacity,d.capacity),encodedWaves:waves});read.unmap();
       if(!this.stopped&&(this.lastDemandByDomain.get(d.domain)?.commandId??-1)<=command.id)this.lastDemandByDomain.set(d.domain,demand);
     }).catch(()=>undefined).finally(finish);};
     command.observeSubmission({submitted:fence=>{void fence.then(result,finish);},aborted:finish,failed:finish});
   }
 }
 retire(transport?: SecondaryTransport):void{if(this.stopped)return;this.stopped=true;const track=(p:Promise<void>|undefined)=>{if(transport)transport.trackExternalRetirement(p);else void p;};track(this.owner?.retire());this.owner=null;if(!this.readBusy.some(Boolean)){track(this.diagnostics?.retire());this.diagnostics=null;}if(!this.demandBusy.some(Boolean)){track(this.demandOwner?.retire());this.demandOwner=null;}this.lastDemandByDomain.clear();this.lastByDomain.clear();this.lastPrimaryReadiness.clear();this.lastTaskReceiptByDomain.clear();this.lastQualificationByDomain.clear();this.receiptIssued.clear();}
}
