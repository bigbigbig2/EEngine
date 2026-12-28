import {planTransportDomain} from "./TransportDomainPlan.js";
import {captureAmortizationOff} from "../../devtools/CaptureOverrides.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { GiRendererFrame } from "./GiRenderer.js";
import {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  SecondaryTransport,
  acquireResourceQuoteGroup,
  qualificationForSecondaryTaskState,
  verifySecondaryRequestClosure,
  type SecondaryDomainTaskReceipt,
  type SecondarySampleQualification,
  type SecondaryTaskState
} from "./SecondaryTransport.js";
import type { FogFrame } from "../environment/FogView.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import type { GiLightGridResources } from "./GiLightGrid.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { GI_SCENE_RAY_BYTES, GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES,GI_SECONDARY_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import {
  GI_FORWARD_MAGIC, GI_FORWARD_RECORD_BYTES, GI_FORWARD_RESULT_TEXELS,
  GI_FORWARD_PUBLISH_WGSL, GI_FORWARD_PREPARE_WGSL, GI_FORWARD_GENERATE_WGSL,
  giForwardRecordBase, giForwardShadeWgsl,giForwardDirectGenerateWgsl,GI_FORWARD_DIRECT_MERGE_WGSL,GI_FORWARD_COMPLETE_WGSL,GI_FORWARD_PATH_BYTES,GI_FORWARD_MATERIAL_CLEAR_WGSL,GI_FORWARD_APPLY_OUTGOING_WGSL
} from "../../shaders/gi/gi_forward_incident.js";

// One bounded service envelope, not a physical bounce truncation. Surviving
// paths that exceed this current command work bound remain explicitly pending.
const MAX_MATERIAL_BATCH=98304; // actual WorldSceneQuery Native material owner capacity, not a receiver-prefix limit
const STORAGE=()=>GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
type PipelineSet={publish:GPUComputePipeline;prepare:GPUComputePipeline;generate:GPUComputePipeline;complete:GPUComputePipeline;clearMaterial:GPUComputePipeline;applyOutgoing:GPUComputePipeline};
type Compiled<T>={ready:T|null;failure:unknown;promise:Promise<T>};
const sets=new WeakMap<GPUDevice,Compiled<PipelineSet>>();
type DirectPipelines={generate:GPUComputePipeline;merge:GPUComputePipeline};
const directSets=new WeakMap<GPUDevice,Compiled<DirectPipelines>>();
const shadeSets=new WeakMap<GPUDevice,Map<string,Compiled<GPUComputePipeline>>>();
function compile<T>(promise:Promise<T>):Compiled<T>{
  const task:Compiled<T>={ready:null,failure:null,promise};
  void promise.then(v=>{task.ready=v;},e=>{task.failure=e;});
  return task;
}
function pipeline(device:GPUDevice,label:string,code:string,layout:GPUPipelineLayout|"auto"="auto"):Promise<GPUComputePipeline>{
  return PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({
    label,layout,compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}
  }),label);
}
function preparePipelines(device:GPUDevice):Compiled<PipelineSet>{
 let task=sets.get(device);
 if(!task){
   task=compile(Promise.all([
     pipeline(device,"Forward incident publication",GI_FORWARD_PUBLISH_WGSL),
     pipeline(device,"Forward incident current wave args",GI_FORWARD_PREPARE_WGSL),
     pipeline(device,"Forward incident actual sampled rays",GI_FORWARD_GENERATE_WGSL),
     pipeline(device,"Forward incident startup receiver identity qualification",GI_FORWARD_COMPLETE_WGSL,device.createPipelineLayout({bindGroupLayouts:[device.createBindGroupLayout({entries:[
       {binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}},
       {binding:1,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:"unfilterable-float",viewDimension:"2d"}}
     ]})]})),pipeline(device,"Forward actual material output clear",GI_FORWARD_MATERIAL_CLEAR_WGSL),pipeline(device,"Forward apply shared actual outgoing",GI_FORWARD_APPLY_OUTGOING_WGSL)
   ]).then(([publish,prepare,generate,complete,clearMaterial,applyOutgoing])=>({publish,prepare,generate,complete,clearMaterial,applyOutgoing})));
   sets.set(device,task);
 }
 return task;
}
function prepareDirectPipelines(device:GPUDevice):Compiled<DirectPipelines>{
 let task=directSets.get(device);if(!task){
   task=compile(Promise.all([pipeline(device,"Forward direct actual source sample",giForwardDirectGenerateWgsl()),
     pipeline(device,"Forward direct actual outgoing merge",GI_FORWARD_DIRECT_MERGE_WGSL)]).then(([generate,merge])=>({generate,merge})));
   directSets.set(device,task);
 }return task;
}
function forwardShadeLayout(device:GPUDevice,physical:boolean,cache:boolean,sourceGrid:boolean,phase:"plain"|"primary"|"secondary"):GPUPipelineLayout{
 const visibility=GPUShaderStage.COMPUTE;
 const uniform=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"uniform"}});
 const storage=(binding:number,readOnly=false):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:readOnly?"read-only-storage":"storage"}});
 const sampled=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,texture:{sampleType:"float",viewDimension:"2d"}});
 const g0:GPUBindGroupLayoutEntry[]=[storage(0),storage(1,true),storage(2,true),storage(3,true),uniform(4),
   {binding:5,visibility,storageTexture:{access:"write-only",format:"rgba32float",viewDimension:"2d"}}];
 if(phase!=="plain")g0.push(storage(6),storage(7,true));
 if(phase==="secondary")g0.push(uniform(8),storage(9,true));
 const g1:GPUBindGroupLayoutEntry[]=cache?[storage(0),storage(1),storage(2),storage(3),storage(4),storage(5),uniform(6),storage(7)]:[];
 const g2:GPUBindGroupLayoutEntry[]=physical?[sampled(2),uniform(3),sampled(4),sampled(5),{binding:7,visibility,sampler:{type:"filtering"}}]:[sampled(2)];
 const layout=device.createPipelineLayout({bindGroupLayouts:[g0,g1,g2,...(sourceGrid?[[uniform(0),storage(1,true),storage(2,true)]]:[])].map(entries=>device.createBindGroupLayout({entries}))});
 return layout;
}
function prepareShade(device:GPUDevice,physical:boolean,cache:boolean,sourceGrid:boolean,phase:"plain"|"primary"|"secondary"="plain"):Compiled<GPUComputePipeline>{
 let map=shadeSets.get(device);if(!map){map=new Map();shadeSets.set(device,map);}
 const key=physical+"/"+cache+"/"+sourceGrid+"/"+phase;
 let entry=map.get(key);if(!entry){entry=compile(pipeline(device,"Forward incident actual lobe response "+key,giForwardShadeWgsl(physical,cache,sourceGrid,phase),forwardShadeLayout(device,physical,cache,sourceGrid,phase)));map.set(key,entry);}
 return entry;
}
function linearSize(device:GPUDevice,n:number):[number,number]{
 const w=Math.min(n,device.limits.maxTextureDimension2D);
 const h=Math.ceil(n/w);
 if(h>device.limits.maxTextureDimension2D)throw new RangeError("Forward incident texture publication exceeds negotiated dimensions");
 return [w,h];
}
interface Admission {capacity:number;batch:number;arenaBytes:number;totalBytes:number}
type AdmissionOutcome =
  | { readonly plan: Admission; readonly failure: null }
  | { readonly plan: null; readonly failure: "invalid" | "unsupported-capability" | "pending-budget" };
/** Capacity derives from actual current device limits, accounted global budget
 * and actual requested receiver domain. A smaller scratch batch only adds
 * waves, never truncates the actual receiver record domain. */
function admission(graphics:GraphicsContext,w:number,h:number,requested:number,indirectEnabled:boolean):AdmissionOutcome{
 const device=graphics.device,limit=Math.min(device.limits.maxBufferSize,device.limits.maxStorageBufferBindingSize);
 if(!Number.isSafeInteger(w)||w<=0||!Number.isSafeInteger(h)||h<=0||!Number.isSafeInteger(requested)||requested<=0){
   return {plan:null,failure:"invalid"};
 }
 const pixels=w*h,base=giForwardRecordBase(w,h)*4;
 if(!Number.isSafeInteger(base)||base>=limit||pixels+2>device.limits.maxTextureDimension2D**2){
   return {plan:null,failure:"unsupported-capability"};
 }
 const remaining = graphics.vram_governor.transportAvailableBytes;
 const fixed=base+16*linearSize(device,pixels+2).reduce((a,b)=>a*b,1)+2048;
 // arena + records texture + six results, 16-byte rgba texels.
 const perReceiver=GI_FORWARD_RECORD_BYTES+16*(1+GI_FORWARD_RESULT_TEXELS);
 const scratchBytes=indirectEnabled?2*(GI_SCENE_HIT_BYTES+GI_SCENE_RAY_BYTES+GI_SCENE_MATERIAL_BYTES)+GI_SCENE_HIT_BYTES+GI_SCENE_RAY_BYTES+GI_SECONDARY_MATERIAL_BYTES+GI_FORWARD_PATH_BYTES+8+96:96;
 let cap=Math.min(requested,Math.floor((limit-base)/GI_FORWARD_RECORD_BYTES),Math.floor(device.limits.maxTextureDimension2D**2/GI_FORWARD_RESULT_TEXELS));
 // Derive batch and cap jointly: reserve at least one real batch even at
 // budget pressure. Batch can grow up to the existing material owner bound.
 const maxBatch=Math.min(MAX_MATERIAL_BATCH,Math.floor(limit/(GI_SCENE_HIT_BYTES*(indirectEnabled?2:1))),device.limits.maxComputeWorkgroupsPerDimension*32);
 if(cap<1||maxBatch<1){
   return {plan:null,failure:"unsupported-capability"};
 }
 let batch=Math.min(cap,maxBatch);
 if (fixed + cap * perReceiver + batch * scratchBytes > remaining) {
   // Preserve actual receiver capacity preferentially, bounded scratch.
   cap=Math.min(cap,Math.max(0,Math.floor((remaining-fixed-scratchBytes)/perReceiver)));
   if(cap<1)return {plan:null,failure:"pending-budget"};
   batch=Math.min(cap,maxBatch,Math.floor((remaining-fixed-cap*perReceiver)/scratchBytes));
   // Avoid allocating pathological 1-record waves when the admitted arena itself
   // cannot be serviced efficiently: rebalance actual memory budget.
   const minBatch=Math.min(cap,maxBatch,Math.max(64,Math.min(4096,Math.ceil(cap/32))));
   if(batch<minBatch){
     cap=Math.min(cap,Math.max(0,Math.floor((remaining-fixed-minBatch*scratchBytes)/perReceiver)));
     batch=Math.min(cap,maxBatch,Math.floor((remaining-fixed-cap*perReceiver)/scratchBytes));
   }
 }
 if(cap<1||batch<1)return {plan:null,failure:"pending-budget"};
 const arenaBytes=base+cap*GI_FORWARD_RECORD_BYTES;
 // Texture storage rounds the last row up to a complete linearSize width.
 const texels = (count: number) => {
   const [width, height] = linearSize(device, count);
   return width * height;
 };
 const totalBytes = arenaBytes + fixed - base + 16 * (texels(cap) + texels(cap * GI_FORWARD_RESULT_TEXELS)) +
   batch * scratchBytes;
 if (totalBytes > remaining) return {plan:null,failure:"pending-budget"};
 return {plan:{capacity:cap,batch,arenaBytes,totalBytes},failure:null};
}
class ForwardIncidentStorage extends GiGpuOwner{
 readonly arena:GPUBuffer;
 readonly args:GPUBuffer;
 readonly wave:GPUBuffer;
 /** Diagnostic reference only; shared owner owns actual path scratch. */
 paths:GPUBuffer|null=null;
 readonly headsTexture:GPUTexture;
 readonly recordsTexture:GPUTexture;
 readonly resultsTexture:GPUTexture;
 readonly lightingEntries:readonly GPUBindGroupEntry[];
 private readonly textures:ResourceHandle[]=[];
 private retirementStarted=false;
 constructor(readonly graphics:GraphicsContext,readonly width:number,readonly height:number,readonly layout:Admission,readonly requested:number,readonly indirectEnabled:boolean){
   super(graphics.device,"Forward incident actual receiver",layout.totalBytes,graphics.resource_accounting);
   const device=graphics.device;
   try{
     this.arena=this.allocate("producer exact records and heads",layout.arenaBytes,STORAGE());
     this.args=this.allocate("actual nonempty wave dispatch",48,GPUBufferUsage.STORAGE|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST);
     this.wave=this.allocate("current wave",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
     this.headsTexture=this.texture("heads",width*height+2,"rgba32uint");
     this.recordsTexture=this.texture("source keys",layout.capacity,"rgba32uint");
     this.resultsTexture=this.texture("current outgoing lobe terms",layout.capacity*GI_FORWARD_RESULT_TEXELS,"rgba32float");
     this.lightingEntries=[
       {binding:40,resource:this.headsTexture.createView()},
       {binding:41,resource:this.recordsTexture.createView()},
       {binding:42,resource:this.resultsTexture.createView()}
     ];
   }catch(error){this.destroy();throw error;}
 }
 private texture(label:string,count:number,format:"rgba32uint"|"rgba32float"):GPUTexture{
   const size=linearSize(this.device,count);
   const t=this.device.createTexture({label:"Forward incident/"+label,size,format,
     usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC});
   const handle=this.graphics.resource_accounting.created({kind:"texture",category:"resident",owner:"Forward incident actual receiver",label:t.label,bytes:size[0]*size[1]*16},t);
   this.textures.push(handle);this.releases.push(()=>{t.destroy();this.graphics.resource_accounting.destroyed(handle);});
   return t;
 }
 override retire():Promise<void>{
   if(!this.retirementStarted){this.retirementStarted=true;for(const handle of this.textures)this.graphics.resource_accounting.setRetired(handle,true);}
   return super.retire();
 }
}
export interface ForwardIncidentFrame {
 readonly arena:GPUBuffer;readonly capacity:number;readonly width:number;readonly height:number;readonly frameIndex:number;
 readonly headsTexture:GPUTexture;readonly recordsTexture:GPUTexture;readonly resultsTexture:GPUTexture;
 readonly lightingEntries:readonly GPUBindGroupEntry[];
 readonly internal:ForwardIncidentStorage;readonly command:GPUCommandContext;readonly demandUpper:number;
 readonly indirectEnabled:boolean;readonly visibilityEnabled:boolean;
}
export interface ForwardIncidentInput {
 readonly mediumBounds?:import("./SecondaryTransport.js").SecondaryMediumBounds;
 readonly sourceEnvironment?:Pick<import("./SecondaryTransport.js").SecondaryTransportInput,"physical"|"authoredEnvironment"|"environmentSource"|"directEnvironment">;
 readonly worldQuery:WorldSceneQuerySnapshot|null;
 readonly gi:GiRendererFrame|null;
 readonly lights:GPULightCollection;
 readonly indirectEnabled:boolean;
 readonly referenceCamera:readonly [number,number,number];
 readonly visibilityEnabled?:boolean;
 readonly fog?:FogFrame|null;readonly mediumEnabled?:boolean;readonly gateActualCountClear?:boolean;
 /** Diagnostic only: same real first compact continuation, before reuse. */
 readonly diagnosticCompleted?:(command:GPUCommandContext,resources:{paths:GPUBuffer;recordStart:number;recordCount:number;pathBytes:number;pathOffset:number;arenaCapacity:number;dielectric:boolean;medium:boolean;uniformStack:boolean})=>void;
 readonly diagnosticSecondary?:(command:GPUCommandContext,resources:{paths:GPUBuffer;primaryRays:GPUBuffer;secondaryRays:GPUBuffer;secondaryArgs:GPUBuffer})=>void;
}
export interface ForwardIncidentEncoding {
 readonly published:boolean;
 /** Actual trace submitted, NOT qualification of every receiver. */
 readonly incidentEncoded:boolean;
 readonly reason:string|null;
 readonly taskState: SecondaryTaskState;
 readonly sampleQualification: SecondarySampleQualification;
}
class PendingPublication extends GiGpuOwner{
 readonly heads:GPUTexture;readonly records:GPUTexture;readonly results:GPUTexture;readonly black:GPUTexture;
 readonly lightingEntries:readonly GPUBindGroupEntry[];
 constructor(graphics:GraphicsContext){
   super(graphics.device,"Forward incident header",16,graphics.resource_accounting);
   const texture=(label:string,size:[number,number],format:GPUTextureFormat,bpp:number)=>{
     const t=this.device.createTexture({label,size,format,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
     const h=graphics.resource_accounting.created({kind:"texture",category:"resident",owner:"Forward incident header",label,bytes:size[0]*size[1]*bpp},t);
     this.releases.push(()=>{t.destroy();graphics.resource_accounting.destroyed(h);});return t;
   };
   this.heads=texture("Forward incident explicit pending header",[2,1],"rgba32uint",16);
   this.records=texture("Forward incident absent records",[1,1],"rgba32uint",16);
   this.results=texture("Forward incident absent results",[6,1],"rgba32float",16);
   this.black=texture("Forward incident black authored environment",[1,1],"rgba16float",8);
   this.lightingEntries=[{binding:40,resource:this.heads.createView()},{binding:41,resource:this.records.createView()},{binding:42,resource:this.results.createView()}];
 }
}
/** View-owned private actual forward receiver route. No private submit,
 * readback, opaque-history borrowing, or fixed receiver prefix. */
export class ForwardIncident {
 private static nextBatchId = 1;
 private readonly batchKey = `forward:${ForwardIncident.nextBatchId++}`;
 private state:ForwardIncidentStorage|null=null;
 private pending:PendingPublication|null=null;
 private closed=false;
 private observedTarget=0;private observedCount=0;private observedSize="";private pendingDemand=0;
 private lastAdmission:{key:string;remaining:number}|null=null;
 private readonly transport:SecondaryTransport;private readonly ownsTransport:boolean;
 constructor(private readonly graphics:GraphicsContext,transport?:SecondaryTransport){this.transport=transport??new SecondaryTransport(graphics);this.ownsTransport=transport===undefined;}
 get failure():unknown{return this.transport.failure??sets.get(this.graphics.device)?.failure??directSets.get(this.graphics.device)?.failure??Array.from(shadeSets.get(this.graphics.device)?.values()??[]).find(v=>v.failure!==null)?.failure??null;}
 /** Explicit current-frame pending/disabled publication. Never binds a stale
  * result texture or the unrelated opaque GI probe. */
 pendingLightingEntries(command:GPUCommandContext,width:number,height:number,frameIndex:number,disabled=false,indirectEnabled=!disabled,visibilityEnabled=true):readonly GPUBindGroupEntry[]{
   if(this.closed)throw new Error("Forward incident owner retired");
   const owner=this.pending??(this.pending=new PendingPublication(this.graphics));
   owner.observe(command);
   const data=new Uint32Array([GI_FORWARD_MAGIC,disabled?1:0,width,height,frameIndex,0,Number(indirectEnabled),Number(visibilityEnabled)]);
   const slice=command.allocateStagingSlice(data,16,65536);
   command.copyBufferToTexture({buffer:slice.buffer,offset:slice.offset},{texture:owner.heads},[2,1]);
   return owner.lightingEntries;
 }
 /** Begin actual capture. Only heads and control reset; unallocated records
  * are never read. Producer stores counter/heads/records in this one arena. */
 beginFrame(command:GPUCommandContext,width:number,height:number,frameIndex:number,recordCapacity:number,directQualified=false,indirectEnabled=true,visibilityEnabled=true):ForwardIncidentFrame|null{
   if(this.closed||command.closed||command.device!==this.graphics.device)return null;
   const requestedUpper = Math.max(1, Math.min(MAX_MATERIAL_BATCH, width * height));
   const recordBeginFailure = (taskState: SecondaryTaskState, reason: string): null => {
     const sampleQualification = qualificationForSecondaryTaskState(taskState);
     this.transport.recordDomainTaskReceipt(command, {
       domain: "forward-incident",
       commandId: command.id,
       taskState,
       sampleQualification,
       requestedCount: requestedUpper,
       cpuEncodedCount: 0,
       admittedCount: 0,
       gpuWorkState: "not-encoded",
       gpuActualWorkCount: null,
       gpuCompletedCount: null,
       gpuPendingCount: null,
       gpuContinuationCount: null,
       encodedWaves: 0,
       reason,
       closure: verifySecondaryRequestClosure({
         requested: requestedUpper,
         exactComplete: 0,
         knownZero: 0,
         rrTerminated: 0,
         qualifiedApprox: 0,
         partial: 0,
         cpuEncodedUnverified: 0,
         waitDependency: taskState === SECONDARY_TASK_STATE.WAIT_DEPENDENCY ? requestedUpper : 0,
         waitBudget: taskState === SECONDARY_TASK_STATE.WAIT_BUDGET ? requestedUpper : 0,
         inCommandContinuation: 0,
         queuedReplay: 0,
         unsupported: taskState === SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY ? requestedUpper : 0,
         invalid: taskState === SECONDARY_TASK_STATE.INVALID_INPUT ? requestedUpper : 0,
         cancelledStale: taskState === SECONDARY_TASK_STATE.CANCELLED_STALE ? requestedUpper : 0
       })
     }, this.batchKey);
     return null;
   };
   const prepared=preparePipelines(this.graphics.device);
   if(prepared.ready===null){
     return recordBeginFailure(SECONDARY_TASK_STATE.WAIT_DEPENDENCY, "forward incident compute pipelines compiling");
   }
   let state=this.state;
   const sizeKey=width+"/"+height;
   if(this.observedSize!==sizeKey){this.observedSize=sizeKey;this.observedTarget=0;this.observedCount=0;this.lastAdmission=null;}
   const target=Math.min(recordCapacity,Math.max(Math.min(MAX_MATERIAL_BATCH,width*height),this.observedTarget));
   const compatible=!!state&&state.valid&&state.width===width&&state.height===height&&state.indirectEnabled===indirectEnabled;
   if(!compatible){if(state){this.transport.trackExternalRetirement(state.retire());this.state=null;state=null;}this.lastAdmission=null;}
   let beginFailureKind: "invalid" | "unsupported-capability" | "pending-budget" = "pending-budget";
   if(!state||state.layout.capacity<target){
     this.graphics.vram_governor.reclaimForAdmission(0);
     const remaining = this.graphics.vram_governor.transportAvailableBytes;
     const key=sizeKey+"/"+indirectEnabled+"/"+target;
     if(!this.lastAdmission||this.lastAdmission.key!==key||remaining>this.lastAdmission.remaining){
       this.lastAdmission={key,remaining};
       const outcome=admission(this.graphics,width,height,target,indirectEnabled);
       if (outcome.failure !== null) {
         beginFailureKind = outcome.failure;
       }
       const plan = outcome.plan;
       if(plan&&(!state||plan.capacity>state.layout.capacity)){
         const { evaluation, reservation } = acquireResourceQuoteGroup(this.graphics.vram_governor, {
           items: [
             {
               ownerKey: "forward-incident",
               bytes: plan.totalBytes,
               overlappingIncumbentBytes: state?.valid ? state.byteLength : 0
             }
           ]
         });
         if (evaluation.status === "ready" && reservation !== null) {
           try {
             const replacement = new ForwardIncidentStorage(this.graphics, width, height, plan, target, indirectEnabled);
             reservation.commitSync("forward-incident", plan.totalBytes);
             this.state = replacement;
             if (state) {
               this.transport.trackExternalRetirement(state.retire());
             }
             state = replacement;
           } finally {
             reservation.releaseAll();
           }
         } else if (evaluation.status === "unsupported-capability") {
           beginFailureKind = "unsupported-capability";
         }
       }
     }
   }
   if(!state){
     const failureTaskState =
       beginFailureKind === "invalid"
         ? SECONDARY_TASK_STATE.INVALID_INPUT
         : beginFailureKind === "unsupported-capability"
           ? SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY
           : SECONDARY_TASK_STATE.WAIT_BUDGET;
     const failureReason =
       beginFailureKind === "invalid"
         ? "forward incident storage dimensions or requested capacity invalid"
         : beginFailureKind === "unsupported-capability"
           ? "forward incident storage exceeds device capability limits"
           : "forward incident storage waiting on VRAM budget";
     return recordBeginFailure(failureTaskState, failureReason);
   }
   state.observe(command);
   const headerBytes=giForwardRecordBase(width,height)*4;
   command.clearBuffer(state.arena,0,headerBytes);
   const header=command.allocateStagingSlice(new Uint32Array([0,0,width,height,state.layout.capacity,directQualified?2:0,frameIndex,0,Number(indirectEnabled),Number(visibilityEnabled)]),4,65536);
   command.copyBufferToBuffer(header.buffer,header.offset,state.arena,0,40);
   return {arena:state.arena,width,height,frameIndex,capacity:state.layout.capacity,
     headsTexture:state.headsTexture,recordsTexture:state.recordsTexture,resultsTexture:state.resultsTexture,
     lightingEntries:state.lightingEntries,internal:state,command,indirectEnabled,visibilityEnabled,demandUpper:recordCapacity};
 }
 encode(command:GPUCommandContext,frame:ForwardIncidentFrame,input:ForwardIncidentInput):ForwardIncidentEncoding{
   const state=frame.internal,device=this.graphics.device;
   const p=sets.get(device)?.ready;
   const recordForwardReceipt = (
     published: boolean,
     incidentEncoded: boolean,
     taskState: SecondaryTaskState,
     sampleQualification: SecondarySampleQualification,
     reason: string | null,
     admittedCount = 0,
     encodedWaves = 0
   ): ForwardIncidentEncoding => {
     const isKnownZero =
       taskState === SECONDARY_TASK_STATE.COMPLETE &&
       sampleQualification === SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO;
     const requestedCount = isKnownZero ? 0 : Math.max(frame.capacity, this.observedCount);
     const clampedAdmitted = Math.min(requestedCount, Math.max(0, admittedCount));
     const cpuEncodedCount = isKnownZero ? 0 : clampedAdmitted;
     const unAdmitted = Math.max(0, requestedCount - clampedAdmitted);
     const closure = verifySecondaryRequestClosure({
       requested: requestedCount,
       exactComplete:
         taskState === SECONDARY_TASK_STATE.COMPLETE &&
         sampleQualification === SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE
           ? clampedAdmitted
           : 0,
       knownZero: 0,
       rrTerminated: 0,
       qualifiedApprox: 0,
       partial: 0,
       cpuEncodedUnverified:
         !isKnownZero &&
         taskState !== SECONDARY_TASK_STATE.COMPLETE &&
         taskState !== SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION
           ? cpuEncodedCount
           : 0,
       waitDependency:
         taskState === SECONDARY_TASK_STATE.WAIT_DEPENDENCY ? unAdmitted : 0,
       waitBudget:
         taskState === SECONDARY_TASK_STATE.WAIT_BUDGET ||
         ((taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ||
           taskState === SECONDARY_TASK_STATE.CPU_ENCODED ||
           taskState === SECONDARY_TASK_STATE.COMPLETE ||
           taskState === SECONDARY_TASK_STATE.RUNNABLE) &&
           !isKnownZero)
           ? unAdmitted
           : 0,
       inCommandContinuation:
         taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ? cpuEncodedCount : 0,
       queuedReplay:
         taskState === SECONDARY_TASK_STATE.QUEUED_REPLAY ? unAdmitted : 0,
       unsupported:
         taskState === SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY ? unAdmitted : 0,
       invalid:
         taskState === SECONDARY_TASK_STATE.INVALID_INPUT ? unAdmitted : 0,
       cancelledStale:
         taskState === SECONDARY_TASK_STATE.CANCELLED_STALE ? unAdmitted : 0
     });
     const receipt: SecondaryDomainTaskReceipt = Object.freeze({
       domain: "forward-incident",
       commandId: command.id,
       taskState,
       sampleQualification,
       requestedCount,
       cpuEncodedCount,
       admittedCount: clampedAdmitted,
       gpuWorkState: isKnownZero
         ? "known-zero"
         : cpuEncodedCount > 0
           ? "gpu-indirect-unread"
           : "not-encoded",
       gpuActualWorkCount: isKnownZero ? 0 : null,
       gpuCompletedCount: isKnownZero ? 0 : null,
       gpuPendingCount: isKnownZero ? 0 : null,
       gpuContinuationCount: isKnownZero ? 0 : null,
       encodedWaves,
       reason,
       closure
     });
     this.transport.recordDomainTaskReceipt(command, receipt, this.batchKey);
     return { published, incidentEncoded, reason, taskState, sampleQualification };
   };
   if(!p||frame.command!==command||!state.valid||command.closed||frame.indirectEnabled!==input.indirectEnabled||(input.visibilityEnabled!==undefined&&frame.visibilityEnabled!==input.visibilityEnabled)){
     return recordForwardReceipt(
       false,
       false,
       command.closed ? SECONDARY_TASK_STATE.CANCELLED_STALE : SECONDARY_TASK_STATE.WAIT_DEPENDENCY,
       command.closed ? SECONDARY_SAMPLE_QUALIFICATION.INVALID : SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,
       "actual forward command unavailable"
     );
   }
   state.observe(command);
   const pub=command.beginComputePass({label:"Forward incident current fragment publication"},326);
   pub.setPipeline(p.publish);
   pub.setBindGroup(0,device.createBindGroup({layout:p.publish.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:state.arena}},{binding:1,resource:state.headsTexture.createView()},
     {binding:2,resource:state.recordsTexture.createView()},{binding:3,resource:state.resultsTexture.createView()}
   ]}));
   const publicationGroups=Math.ceil(Math.max(frame.width*frame.height,frame.capacity)/64),x=Math.min(publicationGroups,device.limits.maxComputeWorkgroupsPerDimension);
   pub.dispatchWorkgroups(x,Math.ceil(publicationGroups/x));pub.end();
   this.observeActualDemand(command,frame);
   const world=input.worldQuery,gi=input.gi,query=world?.query??null,materialOwner=world?.fullMaterials??null;
   const materials=materialOwner?.materials??null;
   const borrowedGrid=gi?.owner.currentLocalLightGrid??gi?.owner.reflectionWorldFallback?.lightGrid??null;
   const lightGrid=this.transport.resolveGrid(command,input.lights,input.referenceCamera,borrowedGrid,materials??undefined,
     (frame.visibilityEnabled&&input.lights.hasShadowedLocalSources)||(frame.indirectEnabled&&((input.lights.source?.elements.length??0)>0||(gi!==null&&gi.input.physical!==null))));
   const directQuery=world?.inlineQuery??query;
   if(frame.visibilityEnabled&&world&&world.command===command&&world.epochsConsistent&&directQuery&&lightGrid?.hasShadowedSources){
     this.encodeDirect(command,frame,directQuery,lightGrid,p.prepare);
   }
   if(!frame.indirectEnabled){
     return recordForwardReceipt(true, false, SECONDARY_TASK_STATE.COMPLETE, SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO, null, 0, 0);
   }
   if(query&&!query.standaloneTraceSupported){
     return recordForwardReceipt(true, false, SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY, SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED, "current standalone exact trace profile unsupported");
   }
   if(query&&!query.standaloneTraceReady)void query.ensureStandaloneTrace().catch(()=>undefined);
   if(!gi||!world||world.command!==command||!world.ready||!world.epochsConsistent||!query||!materials||
     !query.standaloneTraceReady){
     return recordForwardReceipt(true, false, SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, "current exact query/full materials not ready");
   }
   const zeroAlpha=query.hasQualifiedZeroAlphaGeometry(command)&&!captureAmortizationOff("revert.transport-exact-zero-alpha");
   const materialSpan=zeroAlpha?materials.secondaryDirectSpanCapacity:materials.hitCapacity;
   const wantedBatch=Math.min(state.layout.batch,materialSpan,Math.max(this.transport.capacity||Math.min(state.layout.batch,12288),this.observedCount));
   this.transport.prepareCurrentPhysicalSource(world,input.mediumBounds);
   const scratch=this.transport.preparePrimary(command,wantedBatch,true,materials.secondaryRecordBytes,materials.secondaryDielectric,input.mediumEnabled===true||input.fog?.enabled===true,materials.hasSourceHeight,zeroAlpha);
   if(!scratch){
     return recordForwardReceipt(true, false, SECONDARY_TASK_STATE.WAIT_BUDGET, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, "actual shared primary transport scratch pending");
   }
   const actualSourceDemand=lightGrid!==null&&(lightGrid.lightCount??0)>0||(input.sourceEnvironment?.directEnvironment??(gi.input.physical!==null));
   const localScratch=actualSourceDemand&&directQuery?this.transport.prepareLocal(directQuery,scratch.capacity,materials.secondaryDielectric):null;
   const batch=Math.min(state.layout.batch,materialSpan,scratch.capacity,localScratch?.capacity??Infinity);
   const physical=gi.input.physical,fallback=gi.owner.reflectionWorldFallback,cache=fallback?.surfaceCache.lookupResources??null;
   const useExact=materials.secondaryExact;
   const medium=input.mediumEnabled===true||input.fog?.enabled===true;
   const plain=useExact?null:prepareShade(device,physical!==null,cache!==null,lightGrid!==null).ready;
   if(!useExact&&(!plain||medium)){
     return recordForwardReceipt(true, false, SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, "actual current secondary material/medium profile pending");
   }
   const sourceCount=lightGrid?.lightCount??fallback?.lightCount??(input.lights.source?.elements.length??0);
   const baseFlags=Number(input.lights.hasPublishedAuthoredRectSources)|(Number(sourceCount>0)<<1)|(Number(physical!==null)<<4)|(Number(frame.visibilityEnabled)<<5);
   const prepare=device.createBindGroup({layout:p.prepare.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:state.arena}},{binding:1,resource:{buffer:state.args}},{binding:2,resource:{buffer:state.wave}}
   ]});
   const generate=device.createBindGroup({layout:p.generate.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:state.arena}},{binding:1,resource:{buffer:scratch.rays[0]}},{binding:2,resource:{buffer:state.wave}},{binding:3,resource:{buffer:scratch.primaryOrigins}}
   ]});
   const pending=this.pending??(this.pending=new PendingPublication(this.graphics));pending.observe(command);
   const sky=physical?.ibl?.hasDynamicSkyContent?physical.ibl.views.skyCloudField:(physical?pending.black.createView():gi.input.authoredEnvironment??pending.black.createView());
   const envEntries:GPUBindGroupEntry[]=physical?[{binding:2,resource:sky},{binding:3,resource:{buffer:physical.parameters}},
     {binding:4,resource:physical.luts.views.transmittance},{binding:5,resource:physical.atmosphereView?.skyView??physical.luts.views.worldSkyView},{binding:7,resource:physical.luts.sampler}]:[{binding:2,resource:sky}];
   const cacheEntries:GPUBindGroupEntry[]=cache?[cache.keys,cache.life,cache.geometry,cache.material,cache.indirect,cache.sun,cache.worldUniform,cache.local].map((buffer,binding)=>({binding,resource:{buffer}})):[];
   const sourceEntries:GPUBindGroupEntry[]=lightGrid?[{binding:0,resource:{buffer:lightGrid.uniform}},{binding:1,resource:{buffer:lightGrid.records}},{binding:2,resource:{buffer:lightGrid.gridData}}]:[];
   const plainGroups=plain?{material:device.createBindGroup({layout:plain.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:state.arena}},{binding:1,resource:{buffer:scratch.rays[0]}},{binding:2,resource:{buffer:scratch.hits}},
     {binding:3,resource:{buffer:scratch.legacy}},{binding:4,resource:{buffer:state.wave}},{binding:5,resource:state.resultsTexture.createView()}]}),
     cache:device.createBindGroup({layout:plain.getBindGroupLayout(1),entries:cacheEntries}),
     env:device.createBindGroup({layout:plain.getBindGroupLayout(2),entries:envEntries}),
     source:lightGrid?device.createBindGroup({layout:plain.getBindGroupLayout(3),entries:sourceEntries}):null}:null;
   const needsFeedback=materials.virtual||(useExact&&materials.secondaryVirtual);
   const feedback=needsFeedback?materialOwner!.acquireVtQueryFeedback(command):undefined;
   if(needsFeedback&&feedback===undefined){
     return recordForwardReceipt(true, false, SECONDARY_TASK_STATE.WAIT_DEPENDENCY, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL, "actual Native VT feedback unavailable");
   }
   let admittedTotal = 0;
   let encodedWavesTotal = 0;
   let blockedReason: string | null = null;
   let finalState: SecondaryTaskState = SECONDARY_TASK_STATE.COMPLETE;
   const domainPlan=planTransportDomain(frame.capacity,batch);
   for(const range of domainPlan.ranges){
     const start=range.base,count=range.count;
     const wave=command.allocateStagingSlice(new Uint32Array([start,count,world.epochs?.leaseSerial??0,baseFlags]),4,65536);command.copyBufferToBuffer(wave.buffer,wave.offset,state.wave,0,16);
     const prep=command.beginComputePass({label:"Forward actual demand wave"},326);prep.setPipeline(p.prepare);prep.setBindGroup(0,prepare);prep.dispatchWorkgroups(1);prep.end();
     const gen=command.beginComputePass({label:"Forward actual receiver direction"},326);gen.setPipeline(p.generate);gen.setBindGroup(0,generate);gen.dispatchWorkgroupsIndirect(state.args,16);gen.end();
     const height=useExact&&materials.hasSourceHeight,actualClear=input.gateActualCountClear??this.transport.gateActualCountClear;
     const compact=scratch.compactFacts&&scratch.compactMaterials;
     if(compact){
       if(!useExact){blockedReason="compact forward product requires exact source";finalState=SECONDARY_TASK_STATE.WAIT_DEPENDENCY;break;}
       scratch.exact.traceCompact(command,query,scratch.rays[0],scratch.hits,count,state.args,16);
       if(!materials.encodeCompactExact(command,query,scratch.rays[0],scratch.hits,scratch.exactMaterials,scratch.extensionCounter,count,state.args,0,feedback,undefined,this.transport.prepareMaterialPackets(command,query,materials,count,state.args))){blockedReason="current compact forward material unavailable";finalState=SECONDARY_TASK_STATE.WAIT_DEPENDENCY;break;}
     }else{
     scratch.exact.trace(command,query,materials,scratch.rays[0],scratch.hits,count,undefined,"Forward actual initial world query",state.args,0,16,height,feedback,actualClear,{buffer:state.args,offset:32});
     if(!actualClear)command.clearBuffer(scratch.legacy,0,count*GI_SCENE_MATERIAL_BYTES);else{const clear=command.beginComputePass({label:"Forward actual material lane clear"},326);clear.setPipeline(p.clearMaterial);
       clear.setBindGroup(0,device.createBindGroup({layout:p.clearMaterial.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:scratch.legacy}},{binding:1,resource:{buffer:state.args,size:16}}]}));clear.dispatchWorkgroupsIndirect(state.args,0);clear.end();}
     materials.encode(command,scratch.hits,scratch.legacy,false,feedback,count,undefined,state.args,0,326,"Forward actual initial hit",undefined,0,0,state.args,32,height,useExact?scratch.exactMaterials:undefined);
     }
     if(useExact){
       const solved=this.transport.encode(command,{primaryRays:scratch.rays[0],primaryHits:scratch.hits,primaryExactMaterials:scratch.exactMaterials,
         primaryLegacyStatus:{buffer:scratch.legacy,offset:0,size:compact?GI_SCENE_MATERIAL_BYTES:count*GI_SCENE_MATERIAL_BYTES},primaryOrigins:scratch.primaryOrigins,primaryArgs:state.args,count,query,materials,worldQuery:world,lights:input.lights,lightGrid,...(input.sourceEnvironment??{physical,authoredEnvironment:gi.input.authoredEnvironment}),
         cache,visibilityEnabled:frame.visibilityEnabled,feedback,frameIndex:frame.frameIndex,referenceCamera:input.referenceCamera,fog:input.fog,mediumEnabled:input.mediumEnabled,
         applyPrimaryMedium:true,mediumBounds:input.mediumBounds,gateActualCountClear:actualClear,diagnosticFirst:input.diagnosticSecondary},scratch);
       state.paths=solved.paths;
       if (solved.encoded && solved.reason === null) {
         admittedTotal += count;
         encodedWavesTotal += solved.serviceWaves ?? 0;
         if (finalState === SECONDARY_TASK_STATE.COMPLETE) {
           finalState = solved.taskState;
         }
       } else {
         blockedReason ??= solved.reason ?? "forward secondary transport incomplete";
         finalState = solved.taskState;
       }
       if(solved.encoded&&solved.paths)input.diagnosticCompleted?.(command,{paths:solved.paths,recordStart:start,recordCount:count,pathBytes:GI_FORWARD_PATH_BYTES,pathOffset:16,arenaCapacity:scratch.capacity,dielectric:scratch.dielectric,medium:scratch.medium,uniformStack:scratch.uniformStack});
       if(solved.encoded&&solved.outgoing){
         const apply=command.beginComputePass({label:"Forward consume shared actual outgoing"},326);
         apply.setPipeline(p.applyOutgoing);apply.setBindGroup(0,device.createBindGroup({layout:p.applyOutgoing.getBindGroupLayout(0),entries:[
           {binding:0,resource:{buffer:state.arena}},{binding:1,resource:{buffer:state.wave}},{binding:2,resource:{buffer:solved.outgoing}},{binding:3,resource:state.resultsTexture.createView()}
         ]}));apply.dispatchWorkgroupsIndirect(state.args,0);apply.end();
       }
     }else if(plain&&plainGroups){
       admittedTotal += count;
       const out=command.beginComputePass({label:"Forward retained exact terminal source path"},326);out.setPipeline(plain);out.setBindGroup(0,plainGroups.material);out.setBindGroup(1,plainGroups.cache);out.setBindGroup(2,plainGroups.env);if(plainGroups.source)out.setBindGroup(3,plainGroups.source);out.dispatchWorkgroupsIndirect(state.args,0);out.end();
     }
   }
   const resolvedState: SecondaryTaskState =
     blockedReason === null
       ? SECONDARY_TASK_STATE.CPU_ENCODED
       : finalState === SECONDARY_TASK_STATE.CPU_ENCODED ||
           finalState === SECONDARY_TASK_STATE.COMPLETE ||
           finalState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ||
           finalState === SECONDARY_TASK_STATE.RUNNABLE
         ? SECONDARY_TASK_STATE.WAIT_DEPENDENCY
         : finalState;
   return recordForwardReceipt(
     true,
     true,
     resolvedState,
     qualificationForSecondaryTaskState(resolvedState),
     blockedReason,
     admittedTotal,
     encodedWavesTotal
   );
 }
 /** Actual admitted+dropped demand from the same command fence, not a
  * same-frame CPU dependency. Keep at most two captures in flight so OIT
  * and Separate can report the maximum without unbounded readback work. */
 private observeActualDemand(command:GPUCommandContext,frame:ForwardIncidentFrame):void{
   if(frame.capacity>=frame.demandUpper||this.pendingDemand>=2)return;
   this.pendingDemand++;const key=frame.width+"/"+frame.height;
   const staging=this.graphics.device.createBuffer({label:"Forward actual receiver demand feedback",size:16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
   command.copyBufferToBuffer(frame.arena,0,staging,0,16);
   let done=false;const finish=()=>{if(done)return;done=true;this.pendingDemand--;staging.destroy();};
   command.observeSubmission({submitted:fence=>{void fence.then(async()=>{
     try{await staging.mapAsync(GPUMapMode.READ);const data=new Uint32Array(staging.getMappedRange());
       const count=data[0]!,dropped=data[1]!;const valid=data[2]===frame.width&&data[3]===frame.height;
       if(valid&&this.observedSize===key){this.observedCount=Math.max(this.observedCount,count);}
       if(valid&&this.observedSize===key&&(dropped>0||count>frame.capacity)){
         this.observedTarget=Math.max(this.observedTarget,Math.min(frame.demandUpper,Math.ceil(Math.max(count,frame.capacity+1)*1.25/1024)*1024));
       }staging.unmap();
     }finally{finish();}
   },finish).catch(()=>finish());},aborted:finish,failed:finish});
 }
 /** Complete only real omitted shadowed contributions before the independent
  * sampled bounce. Every encoded wave uses actual count + exact alpha replay. */
 private encodeDirect(command:GPUCommandContext,frame:ForwardIncidentFrame,query:GiSceneQuery,lightGrid:GiLightGridResources,preparePipe:GPUComputePipeline):void{
   const state=frame.internal,device=this.graphics.device;
   const pipelines=prepareDirectPipelines(device).ready;
   const local=this.transport.prepareLocal(query,state.layout.batch);if(!pipelines||!local)return;
   const prepare=device.createBindGroup({layout:preparePipe.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:state.arena}},{binding:1,resource:{buffer:state.args}},{binding:2,resource:{buffer:state.wave}}
   ]});
   const merge=device.createBindGroup({layout:pipelines.merge.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:state.arena}},{binding:1,resource:{buffer:state.wave}},
     {binding:2,resource:{buffer:local.results}},{binding:3,resource:state.resultsTexture.createView()}
   ]});
   for(let start=0;start<frame.capacity;start+=local.capacity){
     const count=Math.min(local.capacity,frame.capacity-start);
     const wave=command.allocateStagingSlice(new Uint32Array([start,count,0,0]),4,65536);
     command.copyBufferToBuffer(wave.buffer,wave.offset,state.wave,0,16);
     const prep=command.beginComputePass({label:"Forward actual local demand wave"},326);
     prep.setPipeline(preparePipe);prep.setBindGroup(0,prepare);prep.dispatchWorkgroups(1);prep.end();
     const plan=local.prepareCustom(command,{query,capacity:count,dispatch:state.args,dispatchOffset:16,generate:pipelines.generate,entries:(requests,results,args)=>[
       {binding:0,resource:{buffer:state.arena}},{binding:1,resource:{buffer:state.wave}},
       {binding:3,resource:{buffer:requests}},{binding:4,resource:{buffer:results}},{binding:5,resource:{buffer:args}},
       {binding:6,resource:{buffer:lightGrid.uniform}},{binding:7,resource:{buffer:lightGrid.records}},{binding:8,resource:{buffer:lightGrid.gridData}}
     ]});
     if(!plan)return;
     const pass=command.beginComputePass({label:"Forward exact sampled local visibility and outgoing response"},326);
     plan.encode(pass);
     pass.setPipeline(pipelines.merge);pass.setBindGroup(0,merge);pass.dispatchWorkgroupsIndirect(state.args,16);pass.end();
   }
 }
 /** Startup/diagnostic only. Actual producer count, dropped records and
  * completed physical receiver responses are compared after the same fence.
  * No GPU-to-CPU-to-GPU dependency or ordinary readback. */
 qualify(command:GPUCommandContext,frame:ForwardIncidentFrame):Promise<boolean>{
   if(command!==frame.command||command.closed)return Promise.resolve(false);
   const p=sets.get(this.graphics.device)?.ready;if(!p)return Promise.resolve(false);
   const pass=command.beginComputePass({label:"Forward actual complete receiver-chain receipt"},326);
   pass.setPipeline(p.complete);pass.setBindGroup(0,this.graphics.device.createBindGroup({layout:p.complete.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:frame.arena}},{binding:1,resource:frame.resultsTexture.createView()}
   ]}));
   const groups=Math.ceil(frame.width*frame.height/64),x=Math.min(groups,this.graphics.device.limits.maxComputeWorkgroupsPerDimension);
   pass.dispatchWorkgroups(x,Math.ceil(groups/x));pass.end();
   const staging=this.graphics.device.createBuffer({label:"Forward incident startup actual qualification",size:32,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
   command.copyBufferToBuffer(frame.arena,0,staging,0,32);
   return new Promise<boolean>(resolve=>{
     command.observeSubmission({
       submitted:fence=>{void fence.then(async()=>{
         try{
           await staging.mapAsync(GPUMapMode.READ);
           const w=new Uint32Array(staging.getMappedRange());
           const count = w[0]!;
           const dropped = w[1]!;
           const completed = w[7]!;
           const ok=dropped===0&&count<=frame.capacity&&w[2]===frame.width&&w[3]===frame.height&&w[4]===frame.capacity&&w[6]===frame.frameIndex&&completed===count;
           staging.unmap();
           this.transport.resolveDomainGpuQualification(command, "forward-incident", ok, {
             batchKey: this.batchKey,
             gpuActualWorkCount: count + dropped,
             gpuCompletedCount: completed,
             gpuPendingCount: dropped + Math.max(0, count - completed),
             gpuContinuationCount: 0,
             terminalQualification:
               count + dropped === 0
                 ? SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO
                 : SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE,
             reason: ok ? null : "forward incident GPU receiver chain incomplete or overflowed"
           });
           resolve(ok);
         }catch{resolve(false);}finally{staging.destroy();}
       },()=>{staging.destroy();resolve(false);});},
       aborted:()=>{staging.destroy();resolve(false);},
       failed:()=>{staging.destroy();resolve(false);}
     });
   });
 }
 retire():void{
   if(this.closed)return;this.closed=true;
   this.transport.trackExternalRetirement(this.state?.retire());this.state=null;
   this.transport.trackExternalRetirement(this.pending?.retire());this.pending=null;
   if(this.ownsTransport)this.transport.retire();
 }
}

