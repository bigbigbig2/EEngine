import {GI_DELTA_SOURCE_ENABLED,GI_DELTA_SOURCE_GRID,GI_DELTA_SOURCE_CELESTIAL,GI_DELTA_SOURCE_CLEAR_SKY} from "../../shaders/gi/gi_forward_delta_source.js";
import {GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES} from "../../shaders/gi/gi_field_diffuse_residual.js";
import {GlassLocalInterface} from "../lighting/GlassLocalInterface.js";
import type {GiWorldSdf} from "./GiWorldSdf.js";
import type {GiBroadUncertainRiskResources} from "./GiBroadUncertainRisk.js";
import {giSecondaryBroadTraceWgsl,GI_SECONDARY_BROAD_RESET_WGSL,GI_SECONDARY_BROAD_ARGS_WGSL,GI_SECONDARY_LOCAL_BROAD_RESET_WGSL,GI_SECONDARY_LOCAL_BROAD_ARGS_WGSL} from "../../shaders/gi/gi_secondary_broad_trace.js";
import {giSourceHeightHitBytes} from "../../shaders/gi/gi_source_height_context.js";
import { captureAmortizationOff, captureSceneFieldCandidate } from "../../devtools/CaptureOverrides.js";
import {GiSourceExactFallback,type GiSourceExactDomain,type GiSourceExactContext} from "./GiSourceExactFallback.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GpuVramGroupReservation, GpuVramSliceLease } from "../../gpu/GpuVramGovernor.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { FogFrame } from "../environment/FogView.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import { giMaterialsEncodeInterposed,giCompactMaterialPacketLayout,type GiCompactMaterialRouteScratch,type GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSurfaceCache,GiCurrentLightingFieldResources } from "./GiSurfaceCache.js";
import type {CurrentVisibleLightingResources} from "../lighting/OpaqueDeferredLightingPass.js";
import { GiExactTrace } from "./GiExactTrace.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { GiDynamicLocalShadow,giDynamicLocalProfile,giDynamicLocalProfileKey } from "./GiDynamicLocalShadow.js";
import { GiLightGrid,type GiLightGridResources } from "./GiLightGrid.js";
import { GI_SCENE_RAY_BYTES,GI_SCENE_HIT_BYTES,giCompactFactArenaLayout,giCompactFactArenaFooter } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES,GI_SECONDARY_MATERIAL_BYTES,giCompactMaterialArenaLayout,giCompactMaterialArenaFooter } from "../../shaders/gi/gi_scene_material.js";
import {encodeSecondaryExteriorVacuum} from "./SecondaryMediumExterior.js";
import { SecondaryMediumSegment,SECONDARY_MEDIUM_OWNER_BYTES } from "./SecondaryMediumSegment.js";
import {
  GI_MEDIUM_CERT_FLAG_ALL_CONVEX,
  GI_MEDIUM_CERT_FLAG_HAS_COMPONENT_TABLE,
  GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY,
  GI_MEDIUM_CERT_FLAG_PENDING_TOPOLOGY,
  GI_MEDIUM_CERT_HEADER_VEC4S,
  GI_MEDIUM_NEST_TABLE_MAGIC,
  GI_SECONDARY_MEDIUM_BYTES
} from "../../shaders/gi/gi_secondary_medium.js";
import {
  computeCertifiedNestedVolumePairs,
  type CertifiedSolidNestInput
} from "./SecondaryPackedSolidCertificate.js";
import { giForwardPathBytes,giForwardPathArenaBytes,GI_FORWARD_MATERIAL_CLEAR_WGSL,giForwardShadeWgsl } from "../../shaders/gi/gi_forward_incident.js";
import { GI_OPTICAL_SAMPLE_BYTES,GI_OPTICAL_SAMPLE_WAVE_BIT,GI_OPTICAL_CONNECTION_BYTES,GI_OPTICAL_CONNECTION_WAVE_BIT,GI_OPTICAL_ADAPTIVE_BYTES,GI_OPTICAL_ADAPTIVE_WAVE_BIT,GI_GLASS_HISTORY_RECORD_BYTES } from "../../shaders/gi/gi_optical_sample.js";
import { giForwardSecondaryDirectWgsl,giForwardSecondarySeedWgsl,GI_FORWARD_SECONDARY_TAIL_WGSL,giSecondaryMediumInitWgsl } from "../../shaders/gi/gi_forward_secondary.js";
import {giForwardPhysicalChartWgsl} from "../../shaders/gi/gi_forward_physical_chart.js";
import { canPartitionSecondaryEvents,giSecondaryEventPartitionWgsl,GI_SECONDARY_EVENT_RESET_WGSL,GI_SECONDARY_EVENT_TAIL_WGSL,GI_SECONDARY_EVENT_ARGS_BYTES,GI_SECONDARY_EVENT_LANE_BYTES,GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL,GI_SECONDARY_EVENT_GATE_COUNT,secondaryEventGateBytes,secondaryEventScratchBytes,giSecondaryEventResetWgsl,giSecondaryEventTailWgsl,type SecondaryEventClass } from "../../shaders/gi/gi_secondary_events.js";
import {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  acquireResourceQuoteGroup,
  admissionStatusToTaskState,
  evaluateResourceQuoteGroup,
  isTerminalSampleQualification,
  mergeSecondaryRequestClosures,
  qualificationForSecondaryTaskState,
  validateSecondaryTaskSamplePair,
  verifySecondaryRequestClosure,
  type ResourceQuoteAcquisition,
  type ResourceQuoteEvaluation,
  type ResourceQuoteGroupInput,
  type ResourceQuoteItem,
  type SecondaryAdmissionDecision,
  type SecondaryAdmissionStatus,
  type SecondaryBudgetRecoveryTrigger,
  type SecondaryDomainTaskReceipt,
  type SecondaryGpuWorkState,
  type SecondaryRequestClosureCheck,
  type SecondaryRequestClosureCounts,
  type SecondarySampleQualification,
  type SecondaryTaskState,
  type SecondaryTransportDomain
} from "./SecondaryTransportContract.js";

export {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  acquireResourceQuoteGroup,
  admissionStatusToTaskState,
  evaluateResourceQuoteGroup,
  isTerminalSampleQualification,
  mergeSecondaryRequestClosures,
  qualificationForSecondaryTaskState,
  validateSecondaryTaskSamplePair,
  verifySecondaryRequestClosure,
  type ResourceQuoteAcquisition,
  type ResourceQuoteEvaluation,
  type ResourceQuoteGroupInput,
  type ResourceQuoteItem,
  type SecondaryAdmissionDecision,
  type SecondaryAdmissionStatus,
  type SecondaryBudgetRecoveryTrigger,
  type SecondaryDomainTaskReceipt,
  type SecondaryGpuWorkState,
  type SecondaryRequestClosureCheck,
  type SecondaryRequestClosureCounts,
  type SecondarySampleQualification,
  type SecondaryTaskState,
  type SecondaryTransportDomain
};

/** One private physical outgoing-radiance product shared by actual Forward
 * receivers and current Reflection world hits. Caller consumes output before
 * the next encode using this owner (same command, no private submit). */
import type {SecondaryMediumBounds} from "./SecondaryMediumBounds.js";
export type {SecondaryMediumBounds} from "./SecondaryMediumBounds.js";
/** Actual environment source profile is independent of the parameter/LUT
 * runtime retained for authored Sun or an active gas medium. */
export type SecondaryEnvironmentSource="physical"|"authored"|"none";
export function secondaryDirectEnvironmentDemand(source:SecondaryEnvironmentSource,solarEnabled:boolean,irradiance:ArrayLike<number>):boolean{
 return source==="physical"||(source==="authored"&&solarEnabled&&[irradiance[0],irradiance[1],irradiance[2]].some(x=>Number.isFinite(x)&&x!>0));
}
export interface SecondaryVisibleLightingInput {
  readonly lighting:CurrentVisibleLightingResources;
  readonly visibilityKey:GPUTexture;
  readonly depth:GPUTexture;
  readonly gbufRt2:GPUTexture;
  readonly viewProjection:ArrayLike<number>;
  readonly inverseViewProjection:ArrayLike<number>;
  readonly sourceFrameIndex:number;
}
export interface SecondaryTransportInput {
 readonly domain?:SecondaryTransportDomain;
 readonly mediumBounds?:SecondaryMediumBounds; readonly primaryVacuumQualified?:boolean; readonly primaryMedium?:GPUBuffer;
  readonly primaryRays:GPUBuffer;
  readonly primaryHits:GPUBuffer;
  readonly primaryExactMaterials:GPUBuffer;
  readonly allowProvisionalIncident?:boolean;
  readonly primaryLegacyStatus:{readonly buffer:GPUBuffer;readonly offset?:number;readonly size?:number};
  /** True physical pre-offset source position; w=1 qualified. */
  readonly primaryOrigins?:GPUBuffer;
  /** Canonical groups32/count then groups64/count, same command actual demand. */
  readonly primaryArgs:GPUBuffer;
  readonly count:number;
  readonly query:GiSceneQuery;
  readonly materials:GiSceneMaterials;
  readonly worldQuery:WorldSceneQuerySnapshot;
  readonly lights:GPULightCollection;
  readonly lightGrid:GiLightGridResources|null;
  readonly physical:PhysicalEnvironmentView|null;
  readonly authoredEnvironment:GPUTextureView|null;
  readonly environmentSource?:SecondaryEnvironmentSource;
  readonly directEnvironment?:boolean;
  readonly cache:GiSurfaceCache["lookupResources"]|null;
  /** Current scene-owned low-frequency radiance product. Independent reference does not bind it. */
  readonly lightingField?:GiCurrentLightingFieldResources|null;
  readonly visibleLighting?:SecondaryVisibleLightingInput|null;
  readonly broadWorld?:GiWorldSdf|null;
  readonly broadUncertainRisk?:GiBroadUncertainRiskResources;
  readonly allSceneBounds?:GiBroadUncertainRiskResources;
  /** Same-command incoming directional publication, independent of legacy SDF cache. */
  readonly physicalChartCache?:GiSurfaceCache["lookupResources"]|null;
  readonly physicalChartConsumer?:"reflection"|"glass";
  readonly visibilityEnabled:boolean;
  readonly feedback?:GPUBuffer;
  readonly frameIndex:number;
  readonly referenceCamera:readonly [number,number,number];
  readonly fog?:FogFrame|null;
  /** Actual other participating medium requirement, not inferred from sky. */
  readonly mediumEnabled?:boolean;
  readonly applyPrimaryMedium?:boolean;
  readonly primaryCameraPresentation?:boolean;
  /** Optional admitted current-command optical signal banks; the ordinary
   * radiance product remains first, and missing guides never block physics. */
  readonly requestOpticalSamples?:boolean;
  readonly requestOpticalConnection?:boolean;
  readonly requestOpticalAdaptiveGuide?:boolean;
  /** Current service envelope; surviving actual paths remain pending. */
  readonly serviceWaves?:number;
  /** Private frozen A/B: false retains real old admitted-capacity clears. */
  readonly gateActualCountClear?:boolean;
  /** Capture-only census immediately after each actual seed, before borrowed scratch reuse. */
  readonly diagnosticCensus?:(command:GPUCommandContext,resources:{depth:number;count:number;pathWords:number;pathArenaVersion:2;compactFacts:boolean;compactMaterials:boolean;uniformStack:boolean;dielectric:boolean;medium:boolean;directDemand:boolean;args:GPUBuffer;hits:GPUBuffer;legacy:GPUBuffer;exact:GPUBuffer;local:GPUBuffer;paths:GPUBuffer;outgoing:GPUBuffer;map:GPUBuffer|null;nextArgs:GPUBuffer;rays:GPUBuffer;origins:GPUBuffer;bounds:GPUBuffer|null;localRequests:GPUBuffer|null;localArgs:GPUBuffer|null;broadRoute?:GPUBuffer})=>void;
  readonly diagnosticFirst?:(command:GPUCommandContext,resources:{paths:GPUBuffer;primaryRays:GPUBuffer;secondaryRays:GPUBuffer;secondaryArgs:GPUBuffer})=>void;
}
/** Current physical profile inputs, not a guessed prior-frame specialization. */
export type SecondaryTransportProfileInput=Pick<SecondaryTransportInput,
 "worldQuery"|"query"|"materials"|"lights"|"lightGrid"|"physical"|"environmentSource"|"directEnvironment"|"cache"|"lightingField"|"visibleLighting"|"broadWorld"|"broadUncertainRisk"|"allSceneBounds"|"referenceCamera"|"fog"|"mediumEnabled"|"requestOpticalConnection"|"allowProvisionalIncident"|"physicalChartCache">;
export interface SecondaryTransportProfileReadiness {
 readonly ready:boolean;readonly promise:Promise<unknown>;readonly failure:unknown;
}
export interface SecondaryTransportScratch {
  readonly capacity:number;readonly recordBytes:number;readonly dielectric:boolean;readonly medium:boolean;readonly sourceHeight:boolean;readonly zeroAlphaOnly:boolean;readonly uniformStack:boolean;readonly stackTableCapacity:number;readonly compactFacts:boolean;readonly compactMaterials:boolean;readonly extensionCounter:GPUBuffer;readonly cachedIndirect:GPUBuffer;readonly screenCandidates:GPUBuffer;readonly zeroMedium:GPUBuffer;
  readonly exact:GiExactTrace;
  readonly hits:GPUBuffer;
  readonly legacy:GPUBuffer;
  readonly exactMaterials:GPUBuffer;
  readonly paths:GPUBuffer;
  readonly outgoing:GPUBuffer;
  readonly rays:readonly [GPUBuffer,GPUBuffer];
  readonly maps:readonly [GPUBuffer,GPUBuffer];
  readonly args:readonly [GPUBuffer,GPUBuffer];readonly resetArgs:GPUBuffer;
  readonly zeroDirect:GPUBuffer;
  readonly zeroOrigins:GPUBuffer;
  readonly primaryOrigins:GPUBuffer;
  readonly events:SecondaryEventScratch|null;
}
interface SecondaryEventScratch {readonly lanes:GPUBuffer;readonly ordinaryArgs:GPUBuffer;readonly complexArgs:GPUBuffer;readonly localDummy:GPUBuffer;readonly gates:GPUBuffer;readonly gateStride:number;readonly terminal:Readonly<{lanes:GPUBuffer;ordinaryArgs:GPUBuffer;complexArgs:GPUBuffer}>|null;}
export interface SecondaryTransportEncoding {
  readonly outgoing:GPUBuffer|null;
  readonly opticalSamples?:boolean;
  readonly opticalConnection?:boolean;
  readonly opticalAdaptiveGuide?:boolean;
  readonly paths:GPUBuffer|null;
  readonly encoded:boolean;
  readonly reason:string|null;
  readonly taskState:SecondaryTaskState;
  readonly sampleQualification:SecondarySampleQualification;
  readonly clearMode?:"actual-count"|"admitted-capacity";
  readonly admittedCount?:number;
  readonly serviceWaves?:number;
  /** True GPU continuation surviving the final service envelope, borrowed until next encode. */
  readonly survivorQueue?:{readonly rays:GPUBuffer;readonly map:GPUBuffer;readonly args:GPUBuffer};
  /** Resume only at this actual consumer edge, before any borrowed primary or continuation scratch reuse.
   * No initial producer, material, source selection, path coin or receiver mapping is repeated. */
  readonly resumeCurrent?:(additionalWaves:number)=>SecondaryTransportEncoding;
}
type Task<T>={ready:T|null;failure:unknown;promise:Promise<T>};
function readyTask<T>(value:T):Task<T>{return {ready:value,failure:null,promise:Promise.resolve(value)};}
function compile<T>(promise:Promise<T>):Task<T>{const task:Task<T>={ready:null,failure:null,promise};void promise.then(v=>{task.ready=v;},e=>{task.failure=e;});return task;}
function pipe(device:GPUDevice,label:string,code:string,layout:GPUPipelineLayout|"auto"="auto"){
 return PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout,compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label);
}
type BroadSecondaryPipelines={trace:GPUComputePipeline;reset:GPUComputePipeline;args:GPUComputePipeline};
const broadSecondaryProfiles=new WeakMap<GPUDevice,Map<string,Task<BroadSecondaryPipelines>>>();
const broadSecondaryControls=new WeakMap<GPUDevice,Map<boolean,Promise<{reset:GPUComputePipeline;args:GPUComputePipeline}>>>();
function broadControls(device:GPUDevice,local:boolean){
 let map=broadSecondaryControls.get(device);if(!map){map=new Map();broadSecondaryControls.set(device,map);}
 let task=map.get(local);
 if(!task){
   task=Promise.all([pipe(device,"Secondary broad current reset",local?GI_SECONDARY_LOCAL_BROAD_RESET_WGSL:GI_SECONDARY_BROAD_RESET_WGSL),
     pipe(device,"Secondary broad actual selected fallback",local?GI_SECONDARY_LOCAL_BROAD_ARGS_WGSL:GI_SECONDARY_BROAD_ARGS_WGSL)]).then(([reset,args])=>({reset,args}));
   map.set(local,task);void task.catch(()=>{if(map!.get(local)===task)map!.delete(local);});
 }
 return task;
}
function broadSecondaryProfile(device:GPUDevice,dielectric:boolean,mode:"none"|"air"|"fog"|"gas",local=false,broad=true){
 let map=broadSecondaryProfiles.get(device);if(!map){map=new Map();broadSecondaryProfiles.set(device,map);}
 const key=String(dielectric)+"/"+mode+"/"+Number(local)+"/"+Number(broad);
 let task=map.get(key);if(!task){
   task=compile(Promise.all([pipe(device,"Secondary broad current scene "+key,giSecondaryBroadTraceWgsl(dielectric,mode,local,broad)),
     broadControls(device,local)]).then(([trace,controls])=>({trace,...controls})));
   map.set(key,task);void task.promise.catch(()=>{if(map!.get(key)===task)map!.delete(key);});
 }
 return task;
}
function shadeLayout(device:GPUDevice,physical:boolean,cache:boolean,grid:boolean,continued:boolean,cacheBank=true,terminalFrontier=false,lightingField=false,visibleLighting=false):GPUPipelineLayout{
 const visibility=GPUShaderStage.COMPUTE;
 const u=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"uniform"}});
 const s=(binding:number,readOnly=false):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:readOnly?"read-only-storage":"storage"}});
 const tex=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,texture:{sampleType:"float",viewDimension:"2d"}});
 const g0=[u(0),s(1,true),s(2,true),...(cacheBank||lightingField?[s(3)]:[]),u(4),s(5),s(6),s(7,true),continued?u(8):s(8,true),...(continued?[s(9,true)]:[]),...(terminalFrontier?[s(10),s(11)]:[])];
 const sample=(binding:number,sampleType:GPUTextureSampleType):GPUBindGroupLayoutEntry=>({binding,visibility,texture:{sampleType,viewDimension:"2d"}});
 const g1=lightingField?[s(0,true),...(visibleLighting?[u(1),sample(2,"uint"),sample(3,"uint"),sample(4,"uint"),sample(5,"depth"),sample(6,"uint"),s(7,true)]:[])]:cache?[s(0),s(1),s(2),s(3),s(4),s(5),u(6),s(7)]:[];
 const g2:GPUBindGroupLayoutEntry[]=physical?[tex(2),u(3),tex(4),tex(5),{binding:7,visibility,sampler:{type:"filtering"}}]:[tex(2)];
 return device.createPipelineLayout({bindGroupLayouts:[g0,g1,g2,...(grid?[[u(0),s(1,true),s(2,true)]]:[])].map(entries=>device.createBindGroupLayout({entries}))});
}
const GI_COMPACT_EXTENSION_RESET_WGSL=/* wgsl */`@group(0) @binding(0) var<storage,read_write> counter:vec4u; @compute @workgroup_size(1) fn main(){counter=vec4u(0u);}`;
const GI_SECONDARY_RESET_ARGS_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> args: array<u32>;
@compute @workgroup_size(1)
fn main() {
  for (var i = 0u; i < 12u; i++) {
    args[i] = select(0u, 1u, (i & 3u) == 1u || (i & 3u) == 2u);
  }
}
`;

type PhysicalChartPipelines={evaluate:GPUComputePipeline;firstSeed:GPUComputePipeline;continuedSeed:GPUComputePipeline};
const physicalChartPipelines=new WeakMap<GPUDevice,Map<string,Task<PhysicalChartPipelines>>>();
function preparePhysicalChart(device:GPUDevice,dielectric:boolean,medium:boolean):Task<PhysicalChartPipelines>{
 let map=physicalChartPipelines.get(device);if(!map){map=new Map();physicalChartPipelines.set(device,map);}
 const key=`${dielectric}/${medium}`;let task=map.get(key);if(!task){
   const visibility=GPUShaderStage.COMPUTE;
   const u=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"uniform"}});
   const st=(binding:number,readOnly=false):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:readOnly?"read-only-storage":"storage"}});
   const layout=device.createPipelineLayout({bindGroupLayouts:[
     device.createBindGroupLayout({entries:[u(0),u(1),st(2,true),st(3,true),st(4,true),st(5,true),st(6,true),st(7)]}),
     device.createBindGroupLayout({entries:[st(0),st(1),st(2),st(3),st(4),st(5),u(6),st(7)]})
   ]});
   task=compile(Promise.all([
     pipe(device,"Secondary current complete directional chart response",giForwardPhysicalChartWgsl(dielectric,medium),layout),
     pipe(device,"Secondary current chart initial physical lobe response",giForwardSecondarySeedWgsl(false,true,false,dielectric,medium,false,"ordinary",true,true,false,false,true)),
     pipe(device,"Secondary current chart continuing physical lobe response",giForwardSecondarySeedWgsl(true,true,false,dielectric,medium,false,"ordinary",true,true,false,false,true))
   ]).then(([evaluate,firstSeed,continuedSeed])=>({evaluate,firstSeed,continuedSeed})));map.set(key,task);
 }return task;
}
/** Internal shared production admission, used by isolated real-device controls too.
 * Optional compilation is not a gate for required exact paths. */
export function resolveCurrentPhysicalChartProfile(device:GPUDevice,input:Pick<SecondaryTransportProfileInput,"physicalChartCache"|"allowProvisionalIncident">,compact:boolean,dielectric:boolean,medium:boolean){
 const current=captureAmortizationOff("candidate.transport-physical-chart")&&input.physicalChartCache?.physicalChartEnabled===true&&device.limits.maxStorageBuffersPerShaderStage>=16&&!captureAmortizationOff("revert.transport-chart-reconstruction")?input.physicalChartCache:null;
 const chartTask=current?preparePhysicalChart(device,dielectric,medium):null;
 return {chartCache:compact&&input.allowProvisionalIncident===true?current:null,chartTask};
}
type EventPipelines={terminal:GPUComputePipeline;direct:GPUComputePipeline;continuedDirect:GPUComputePipeline;seed:GPUComputePipeline;continuedSeed:GPUComputePipeline};
type PartitionPipelines={terminalFrontier:boolean;reset:GPUComputePipeline;activeReset:GPUComputePipeline;tail:GPUComputePipeline;primary:GPUComputePipeline;continued:GPUComputePipeline;activePrimary:GPUComputePipeline;activeContinued:GPUComputePipeline;ordinary:EventPipelines};
type Pipelines=EventPipelines&{first:GPUComputePipeline;tail:GPUComputePipeline;clear:GPUComputePipeline;extensionReset:GPUComputePipeline;resetArgs:GPUComputePipeline;init:GPUComputePipeline|null;events:PartitionPipelines|null};
const cachePipelines=new WeakMap<GPUDevice,Map<string,Task<Pipelines>>>();
// A complete physical profile is not a stage specialization. Many actual
// consumers differ only in cache/grid readiness or clouds, while using exactly
// the same WGSL and binding layout for compact directions, visibility, and reset.
// Share pending/completed identical immutable PSOs by their actual dependencies.
const stagePipelines=new WeakMap<GPUDevice,Map<string,Promise<GPUComputePipeline>>>();
export function secondaryTransportStageKeys(physical:boolean,cache:boolean,grid:boolean,clouds:boolean,extended:boolean,dielectric:boolean,medium:boolean,connection=false,partitioned=false,compactHits=false,compactMaterials=false,lightingField=false,visibleLighting=false){
 const key=(kind:string,...parts:boolean[])=>[kind,...parts,compactHits,compactMaterials].join("/");
 const event=partitioned?"/complex-event":"";const field=lightingField?"/scene-lighting"+(visibleLighting?"/visible":""):"";
 return {
  first:key("first",physical,cache,grid,dielectric,medium)+(connection?"/connection":"")+field,
  terminal:key("terminal",physical,cache,grid,dielectric,medium)+(connection?"/connection":"")+event+field,
  direct:key("direct",physical,clouds,extended,dielectric,medium)+event,
  continuedDirect:key("continuedDirect",physical,clouds,extended,dielectric,medium)+event,
  seed:key("seed",extended,dielectric,medium,cache)+(connection?"/connection":"")+event+field,
  continuedSeed:key("continuedSeed",extended,dielectric,medium,cache)+event+field,
  tail:"tail",clear:"clear",resetArgs:"resetArgs",init:dielectric?key("init",medium):null
 };
}
function prepare(device:GPUDevice,physical:boolean,cache:boolean,grid:boolean,clouds:boolean,extended:boolean,dielectric:boolean,medium:boolean,connection=false,compactHits=false,compactMaterials=false,lightingField=false,visibleLighting=false){
 let map=cachePipelines.get(device);if(!map){map=new Map();cachePipelines.set(device,map);}
 const partitioned=!connection&&canPartitionSecondaryEvents(device.limits.maxStorageBuffersPerShaderStage,extended,dielectric,medium);
 const terminalFrontier=partitioned&&(medium||lightingField)&&compactHits&&compactMaterials&&!cache;
 const event:SecondaryEventClass=partitioned?"complex":"all";
 const key=[physical,cache,grid,clouds,extended,dielectric,medium,compactHits,compactMaterials,lightingField,visibleLighting].join("/")+(connection?"/connection":"")+(partitioned?"/typed":"");let task=map.get(key);
 if(!task){
   let stages=stagePipelines.get(device);if(!stages){stages=new Map();stagePipelines.set(device,stages);}
   const stageMap=stages,keys=secondaryTransportStageKeys(physical,cache,grid,clouds,extended,dielectric,medium,connection,partitioned,compactHits,compactMaterials,lightingField,visibleLighting);
   const obtain=(id:string,create:()=>Promise<GPUComputePipeline>)=>{
     let pending=stageMap.get(id);
     if(!pending){pending=create();stageMap.set(id,pending);
       const owned=pending;void owned.catch(()=>{if(stageMap.get(id)===owned)stageMap.delete(id);});}
     return pending;
   };
   const partitionTask:Promise<PartitionPipelines|null>=partitioned?Promise.all([
     obtain(`event-reset/${terminalFrontier}`,()=>pipe(device,"Secondary event and frontier args reset",giSecondaryEventResetWgsl(terminalFrontier,false))),
     obtain(`event-active-reset/${terminalFrontier}`,()=>pipe(device,"Secondary current-command activity and both frontier reset",giSecondaryEventResetWgsl(terminalFrontier,true))),
     obtain(`event-tail/${terminalFrontier}`,()=>pipe(device,"Secondary actual padding and next frontier reset",giSecondaryEventTailWgsl(terminalFrontier))),
     obtain(`event-primary/${dielectric}/${medium}/${compactMaterials}`,()=>pipe(device,"Secondary actual initial event partition",giSecondaryEventPartitionWgsl(false,dielectric,medium,false,compactMaterials))),
     obtain(`event-continued/${dielectric}/${medium}/${compactMaterials}/${terminalFrontier}/${lightingField}`,()=>pipe(device,"Secondary actual continuation event partition",giSecondaryEventPartitionWgsl(true,dielectric,medium,false,compactMaterials,terminalFrontier,lightingField))),
     obtain(`event-active-primary/${dielectric}/${medium}/${compactMaterials}`,()=>pipe(device,"Secondary actual initial activity and event partition",giSecondaryEventPartitionWgsl(false,dielectric,medium,true,compactMaterials))),
     obtain(`event-active-continued/${dielectric}/${medium}/${compactMaterials}/${terminalFrontier}/${lightingField}`,()=>pipe(device,"Secondary actual continuing activity and event partition",giSecondaryEventPartitionWgsl(true,dielectric,medium,true,compactMaterials,terminalFrontier,lightingField))),
     obtain(`ordinary-terminal/${physical}/${cache}/${grid}/${dielectric}/${medium}/${compactHits}/${compactMaterials}/${terminalFrontier}/${lightingField}/${visibleLighting}`,()=>pipe(device,"Secondary ordinary compact outgoing",giForwardShadeWgsl(physical,cache,grid,"generic-secondary",dielectric,medium,false,"ordinary",compactHits,compactMaterials,cache,terminalFrontier,lightingField,visibleLighting),shadeLayout(device,physical,cache,grid,true,cache,terminalFrontier,lightingField,visibleLighting))),
     obtain(`ordinary-direct/${physical}/${clouds}/${dielectric}/${medium}/${compactHits}/${compactMaterials}`,()=>pipe(device,"Secondary ordinary initial sources",giForwardSecondaryDirectWgsl(physical,clouds,false,true,false,dielectric,medium,"ordinary",compactHits,compactMaterials))),
     obtain(`ordinary-continued-direct/${physical}/${clouds}/${dielectric}/${medium}/${compactHits}/${compactMaterials}`,()=>pipe(device,"Secondary ordinary continuing sources",giForwardSecondaryDirectWgsl(physical,clouds,true,true,false,dielectric,medium,"ordinary",compactHits,compactMaterials))),
     obtain(`ordinary-seed/${dielectric}/${medium}/${compactHits}/${compactMaterials}/${cache}/${lightingField}`,()=>pipe(device,"Secondary ordinary initial direction",giForwardSecondarySeedWgsl(false,true,false,dielectric,medium,false,"ordinary",compactHits,compactMaterials,cache,false,false,lightingField))),
     obtain(`ordinary-continued-seed/${dielectric}/${medium}/${compactHits}/${compactMaterials}/${cache}/${lightingField}`,()=>pipe(device,"Secondary ordinary continuing direction",giForwardSecondarySeedWgsl(true,true,false,dielectric,medium,false,"ordinary",compactHits,compactMaterials,cache,false,false,lightingField)))
   ]).then(([reset,activeReset,tail,primary,continued,activePrimary,activeContinued,terminal,direct,continuedDirect,seed,continuedSeed])=>({terminalFrontier,reset,activeReset,tail,primary,continued,activePrimary,activeContinued,ordinary:{terminal,direct,continuedDirect,seed,continuedSeed}})):Promise.resolve(null);
   task=compile(Promise.all([
     obtain(keys.first,()=>pipe(device,"Secondary actual initial outgoing "+keys.first,giForwardShadeWgsl(physical,cache,grid,"generic-primary",dielectric,medium,connection,"all",compactHits,compactMaterials,cache,false,lightingField,visibleLighting),shadeLayout(device,physical,cache,grid,false,cache,false,lightingField,visibleLighting))),
     obtain(keys.terminal,()=>pipe(device,"Secondary actual compact outgoing "+keys.terminal,giForwardShadeWgsl(physical,cache,grid,"generic-secondary",dielectric,medium,connection,event,compactHits,compactMaterials,cache,terminalFrontier,lightingField,visibleLighting),shadeLayout(device,physical,cache,grid,true,cache,terminalFrontier,lightingField,visibleLighting))),
     obtain(keys.direct,()=>pipe(device,"Secondary actual current sources "+keys.direct,giForwardSecondaryDirectWgsl(physical,clouds,false,true,extended,dielectric,medium,event,compactHits,compactMaterials))),
     obtain(keys.continuedDirect,()=>pipe(device,"Secondary surviving current sources "+keys.continuedDirect,giForwardSecondaryDirectWgsl(physical,clouds,true,true,extended,dielectric,medium,event,compactHits,compactMaterials))),
     obtain(keys.seed,()=>pipe(device,"Secondary compact physical direction "+keys.seed,giForwardSecondarySeedWgsl(false,true,extended,dielectric,medium,connection,event,compactHits,compactMaterials,cache,false,false,lightingField))),
     obtain(keys.continuedSeed,()=>pipe(device,"Secondary actual roulette survival "+keys.continuedSeed,giForwardSecondarySeedWgsl(true,true,extended,dielectric,medium,false,event,compactHits,compactMaterials,cache,false,false,lightingField))),
     obtain(keys.tail,()=>pipe(device,"Secondary actual ray padding",GI_FORWARD_SECONDARY_TAIL_WGSL)),
     obtain(keys.clear,()=>pipe(device,"Secondary actual material lanes clear",GI_FORWARD_MATERIAL_CLEAR_WGSL)),
     obtain("compact-extension-reset",()=>pipe(device,"Secondary actual complex closure slot reset",GI_COMPACT_EXTENSION_RESET_WGSL)),
     obtain(keys.resetArgs,()=>pipe(device,"Secondary actual compact args reset",GI_SECONDARY_RESET_ARGS_WGSL)),
     keys.init?obtain(keys.init,()=>pipe(device,"Secondary actual initial medium "+keys.init,giSecondaryMediumInitWgsl(medium))):Promise.resolve(null),
     partitionTask
   ]).then(([first,terminal,direct,continuedDirect,seed,continuedSeed,tail,clear,extensionReset,resetArgs,init,events])=>({first,terminal,direct,continuedDirect,seed,continuedSeed,tail,clear,extensionReset,resetArgs,init,events})));
   // Preserve existing per-profile failure receipt and do not loop retry an
   // unavailable physical profile every frame. Its failed stage entry is evicted
   // so another genuine profile request is not bound to a rejected promise.
   map.set(key,task);
 }return task;
}
const STORAGE=()=>GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
const ARGS=()=>STORAGE()|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM;
// Cold allocation only. Height contexts are shared by pairs of hits and local
// visibility banks round up independently, so division by a mean stride can
// over-admit the last odd lane. Preserve the largest complete legal batch.
function admittedBatch(wanted: number, fits: (count: number) => boolean): number {
  if (!Number.isSafeInteger(wanted) || wanted < 1) return 0;
  if (fits(wanted)) return wanted;
  let low = 0;
  let high = wanted - 1;
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    if (fits(count)) low = count;
    else high = count - 1;
  }
  return low;
}

function primaryBytes(device:GPUDevice,count: number, recordBytes: number, dielectric: boolean, medium: boolean,sourceHeight=true,uniformTableCount:number|null=null,compact=false): number {
  // One legacy status, exact source, path, outgoing and two ray/map/origin
  // sets. Each map has a 16-byte allocation floor. Args A/B + reset are 48 B each.
  const row = (medium?32:48) + 2 * (GI_SCENE_RAY_BYTES + 16);
  const hitBytes=compact?giCompactFactArenaLayout(count,device.limits.minStorageBufferOffsetAlignment??256).bytes:giSourceHeightHitBytes(count,sourceHeight);
  const materialBytes=compact?GI_SCENE_MATERIAL_BYTES+giCompactMaterialArenaLayout(count,recordBytes>GI_SECONDARY_MATERIAL_BYTES?count:0).bytes+16:count*(recordBytes+GI_SCENE_MATERIAL_BYTES); // outgoing, actual optional incident, primary screen winner hint, two ray/origin sets
  return hitBytes + materialBytes + count * row + giForwardPathArenaBytes(count,dielectric,medium,uniformTableCount!==null,uniformTableCount??0) + 2 * Math.max(16, count * 4) +
    3 * 48 + GI_SECONDARY_MEDIUM_BYTES + 16+GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES+(medium?16:0)+
    (canPartitionSecondaryEvents(device.limits.maxStorageBuffersPerShaderStage,recordBytes>GI_SECONDARY_MATERIAL_BYTES,dielectric,medium)?secondaryEventScratchBytes(count,compact)+secondaryEventGateBytes(device.limits.minStorageBufferOffsetAlignment??256):0);
}

function sharedBytes(device:GPUDevice,count: number, recordBytes: number, dielectric: boolean, medium: boolean,sourceHeight=true,zeroAlpha=false,uniformTableCount:number|null=null,compact=false): number {
  return primaryBytes(device,count, recordBytes, dielectric, medium,sourceHeight,uniformTableCount,compact) + GiExactTrace.allocationBytes(count,zeroAlpha);
}
/** Internal source planning receipt. Identical formulas are used by the real
 * reservation, never an estimate inferred from device maximum buffer size. */
export function secondaryTransportStorageQuote(device:GPUDevice,count:number,recordBytes:number,dielectric:boolean,medium:boolean,sourceHeight:boolean,zeroAlpha:boolean,uniformTableCount:number|null,compact:boolean,requiresLocal:boolean){
 const primary=sharedBytes(device,count,recordBytes,dielectric,medium,sourceHeight,zeroAlpha,uniformTableCount,compact);
 const local=requiresLocal?GiDynamicLocalShadow.allocationBytes(device,count):0;
 return Object.freeze({primary,local,total:primary+local,hit:compact?giCompactFactArenaLayout(count,device.limits.minStorageBufferOffsetAlignment??256).bytes:giSourceHeightHitBytes(count,sourceHeight),material:compact?giCompactMaterialArenaLayout(count,recordBytes>GI_SECONDARY_MATERIAL_BYTES?count:0).bytes:count*recordBytes,path:giForwardPathArenaBytes(count,dielectric,medium,uniformTableCount!==null,uniformTableCount??0)});
}
/** One frozen, complete physical source table per actual command and lease.
 * It is not a history estimate. Every stack entry must reconstruct exactly. */
interface UniformStackPublication {
  readonly command:GPUCommandContext;
  readonly lease:number;
  readonly query:GiSceneQuery;
  readonly source:SecondaryMediumBounds;
  readonly entries:Uint32Array;
  readonly count:number;
}

class ScratchOwner extends GiGpuOwner {
  readonly hits: GPUBuffer;
  readonly legacy: GPUBuffer;
  readonly exactMaterials: GPUBuffer;
  readonly extensionCounter:GPUBuffer;
  readonly paths: GPUBuffer;
  readonly outgoing: GPUBuffer;
  readonly cachedIndirect: GPUBuffer;
  readonly screenCandidates: GPUBuffer;
  readonly rays: readonly [GPUBuffer, GPUBuffer];
  readonly maps: readonly [GPUBuffer, GPUBuffer];
  readonly args: readonly [GPUBuffer, GPUBuffer];
  readonly resetArgs: GPUBuffer;
  readonly zeroMedium: GPUBuffer;
  readonly zeroDirect: GPUBuffer;
  readonly zeroOrigins: GPUBuffer;
  readonly primaryOrigins: GPUBuffer;
  readonly events:SecondaryEventScratch|null;
  readonly exact: Task<GiExactTrace>;
  private cancelled = false;
  private exactRetirePromise: Promise<void> | null = null;

  constructor(
    readonly graphics: GraphicsContext,
    readonly capacity: number,
    readonly recordBytes: number,
    readonly dielectric: boolean,
    readonly medium: boolean,
    readonly sourceHeight:boolean,
    readonly zeroAlphaOnly:boolean,
    readonly uniformTableCount:number|null,
    readonly compact:boolean,
    reservation?: GpuVramGroupReservation,
    exactPrototype?:GiExactTrace
  ) {
    // Own actual compact scratch. Exact trace/local owner bytes are reserved in
    // admission separately and transfer cleanly via reservation.commitSync/claim.
    const syncBytes = primaryBytes(graphics.device,capacity, recordBytes, dielectric, medium,sourceHeight,uniformTableCount,compact);
    super(graphics.device, "Secondary shared actual path", syncBytes, graphics.resource_accounting);
    try {
      const hitLayout=compact?giCompactFactArenaLayout(capacity,this.device.limits.minStorageBufferOffsetAlignment??256):null;
      const materialLayout=compact?giCompactMaterialArenaLayout(capacity,recordBytes>GI_SECONDARY_MATERIAL_BYTES?capacity:0):null;
      this.hits=this.allocate(compact?"compact exact facts and actual geometric context":"actual continuation hits and source context",hitLayout?.bytes??giSourceHeightHitBytes(capacity,sourceHeight),STORAGE());
      this.legacy=this.allocate(compact?"unused legacy compatibility binding":"actual route status",compact?GI_SCENE_MATERIAL_BYTES:capacity*GI_SCENE_MATERIAL_BYTES,STORAGE());
      this.exactMaterials=this.allocate(compact?"actual base closure and typed extended arena":"actual unquantized source",materialLayout?.bytes??capacity*recordBytes,STORAGE());
      this.extensionCounter=compact?this.allocate("actual extension event slot counter",16,STORAGE()):this.legacy;
      if(hitLayout)this.device.queue.writeBuffer(this.hits,hitLayout.footerOffset,new Uint32Array(giCompactFactArenaFooter(hitLayout)));
      if(materialLayout)this.device.queue.writeBuffer(this.exactMaterials,materialLayout.footerOffset,new Uint32Array(giCompactMaterialArenaFooter(materialLayout)));
      this.paths = this.allocate("stable PathID common and actual profile sidecars", giForwardPathArenaBytes(capacity,dielectric,medium,uniformTableCount!==null,uniformTableCount??0), STORAGE());
      this.outgoing = this.allocate("actual outgoing radiance status", capacity * 16, STORAGE());
      this.cachedIndirect=this.allocate("actual current source chart diffuse incident",medium?16:capacity*16,STORAGE());
      this.screenCandidates=this.allocate("actual broad route prefix / independent diffuse residual tail",capacity*16+GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES,STORAGE());
      this.rays = [0, 1].map((i) => this.allocate("actual compact rays " + i, capacity * GI_SCENE_RAY_BYTES, STORAGE())) as [GPUBuffer, GPUBuffer];
      this.maps = [0, 1].map((i) => this.allocate("actual compact source map " + i, capacity * 4, STORAGE())) as [GPUBuffer, GPUBuffer];
      this.args = [0, 1].map((i) => this.allocate("actual compact count " + i, 48, ARGS())) as [GPUBuffer, GPUBuffer];
      this.resetArgs = this.allocate("immutable empty compact dispatch", 48, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST | GPUBufferUsage.UNIFORM);
      this.device.queue.writeBuffer(this.resetArgs, 0, new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0]));
      this.zeroMedium = this.allocate("No supplied medium stack", GI_SECONDARY_MEDIUM_BYTES, STORAGE());
      this.zeroDirect = this.allocate("no actual direct source", 16, STORAGE());
      this.zeroOrigins = this.allocate("unavailable original physical origins", capacity * 16, STORAGE());
      this.primaryOrigins = this.allocate("actual pre-offset primary physical origins", capacity * 16, STORAGE());
      this.events=canPartitionSecondaryEvents(graphics.device.limits.maxStorageBuffersPerShaderStage,recordBytes>GI_SECONDARY_MATERIAL_BYTES,dielectric,medium)?{
        lanes:this.allocate("actual ordinary/complex event lanes, opposing ranges",capacity*GI_SECONDARY_EVENT_LANE_BYTES,STORAGE()),
        ordinaryArgs:this.allocate("actual ordinary event indirect",GI_SECONDARY_EVENT_ARGS_BYTES,ARGS()),
        complexArgs:this.allocate("actual complex event indirect",GI_SECONDARY_EVENT_ARGS_BYTES,ARGS()),
        localDummy:this.allocate("no-source frontier reset dummy",16,STORAGE()),
        gates:this.allocate("actual current-wave tail indirect activities",secondaryEventGateBytes(graphics.device.limits.minStorageBufferOffsetAlignment??256),ARGS()),
        gateStride:Math.max(16,graphics.device.limits.minStorageBufferOffsetAlignment??256),
        terminal:compact?{lanes:this.allocate("actual terminal-required event lanes",capacity*GI_SECONDARY_EVENT_LANE_BYTES,STORAGE()),ordinaryArgs:this.allocate("terminal ordinary actual args",GI_SECONDARY_EVENT_ARGS_BYTES,ARGS()),complexArgs:this.allocate("terminal complex actual args",GI_SECONDARY_EVENT_ARGS_BYTES,ARGS())}:null
      }:null;
      reservation?.commitSync("secondary-primary", syncBytes);
      const exactBytes = GiExactTrace.allocationBytes(capacity,zeroAlphaOnly);
      const createExact = async (): Promise<GiExactTrace> => {
        const created = await GiExactTrace.create(this.device, capacity, graphics.resource_accounting,zeroAlphaOnly);
        if (this.cancelled || !this.valid) {
          this.exactRetirePromise ??= created.retire();
        }
        return created;
      };
      // A warm resize must not pretend its byte-only work is a new async PSO
      // dependency: the existing physical profile already owns the immutable
      // exact query pipelines. The prospective group paid both allocations.
      const immediate=exactPrototype?.cloneCapacity(capacity,graphics.resource_accounting,zeroAlphaOnly)??null;
      if(immediate){
        if(exactBytes>0)reservation?.commitSync("secondary-primary",exactBytes);
        this.exact=readyTask(immediate);
      }else this.exact = compile(
        exactBytes===0?createExact():reservation && reservation.remainingFor("secondary-primary") >= exactBytes
          ? reservation.claim("secondary-primary", exactBytes, createExact)
          : graphics.vram_governor.createTransportOwner(exactBytes, createExact)
      );
      this.releases.push(() => {
        this.cancelled = true;
        this.exactRetirePromise ??= this.exact.promise.then(
          (v) => v.retire(),
          () => undefined
        );
      });
    } catch (error) {
      this.cancelled = true;
      this.destroy();
      throw error;
    }
  }

  override retire(): Promise<void> {
    this.cancelled = true;
    const base = super.retire();
    this.exactRetirePromise ??= this.exact.promise.then(
      (v) => v.retire(),
      () => undefined
    );
    return Promise.all([base, this.exactRetirePromise]).then(() => undefined);
  }

  private pathPublicationCommand:GPUCommandContext|null=null;
  private pathPublicationTable:UniformStackPublication|null=null;
  get uniformStack():boolean{return this.uniformTableCount!==null;}
  get stackTableCapacity():number{return this.uniformTableCount??0;}
  publishPathArena(command:GPUCommandContext,table:UniformStackPublication|null):boolean{
    if(this.uniformStack!==Boolean(table)||table&&table.count>this.stackTableCapacity)return false;
    if(this.pathPublicationCommand===command)return this.pathPublicationTable===table;
    const tableBase=1+this.capacity*giForwardPathBytes(this.dielectric,this.medium,this.uniformStack)/16;
    const header=new Uint32Array([this.capacity,Number(this.uniformStack)|(Number(this.dielectric)<<1)|(Number(this.medium)<<2),table?.count??0,tableBase]);
    const stage=command.allocateStagingSlice(header,4,65536);command.copyBufferToBuffer(stage.buffer,stage.offset,this.paths,0,16);
    if(table&&table.entries.byteLength>0){
      const t=command.allocateStagingSlice(table.entries,4,65536);command.copyBufferToBuffer(t.buffer,t.offset,this.paths,tableBase*16,table.entries.byteLength);
    }
    this.pathPublicationCommand=command;this.pathPublicationTable=table;
    const clear=()=>{if(this.pathPublicationCommand===command){this.pathPublicationCommand=null;this.pathPublicationTable=null;}};
    command.onFinished.addOne(clear);command.onAborted.addOne(clear);return true;
  }

  get scratch(): SecondaryTransportScratch | null {
    return !this.cancelled && this.valid && this.exact.ready && this.exact.ready.valid
      ? {
          capacity: this.capacity,
          recordBytes: this.recordBytes,
          dielectric: this.dielectric,
          medium: this.medium,
          sourceHeight:this.sourceHeight,zeroAlphaOnly:this.zeroAlphaOnly,uniformStack:this.uniformStack,stackTableCapacity:this.stackTableCapacity,compactFacts:this.compact,compactMaterials:this.compact,extensionCounter:this.extensionCounter,cachedIndirect:this.cachedIndirect,screenCandidates:this.screenCandidates,
          zeroMedium: this.zeroMedium,
          exact: this.exact.ready,
          hits: this.hits,
          legacy: this.legacy,
          exactMaterials: this.exactMaterials,
          paths: this.paths,
          outgoing: this.outgoing,
          rays: this.rays,
          maps: this.maps,
          args: this.args,
          resetArgs: this.resetArgs,
          zeroDirect: this.zeroDirect,
          zeroOrigins: this.zeroOrigins,
          primaryOrigins: this.primaryOrigins,
          events:this.events
        }
      : null;
  }
}
class MaterialPacketOwner extends GiGpuOwner implements GiCompactMaterialRouteScratch{
 readonly payload:GPUBuffer;readonly args:GPUBuffer;readonly classifyArgs:GPUBuffer;readonly capacity:number;
 constructor(graphics:GraphicsContext,count:number,readonly routeCount:number){
   const l=giCompactMaterialPacketLayout(count,routeCount);super(graphics.device,"Secondary current Native event packets",l.payloadBytes+l.argsBytes+l.classifyArgsBytes,graphics.resource_accounting);
   this.capacity=l.capacity;this.payload=this.allocate("actual partitioned lane and route packets",l.payloadBytes,STORAGE());
   this.args=this.allocate("per actual Native member work",l.argsBytes,ARGS());
   this.classifyArgs=this.allocate("separate actual classifier dispatch",l.classifyArgsBytes,ARGS());
 }
}
class PhysicalChartEvaluationOwner extends GiGpuOwner {
 readonly buffer:GPUBuffer;
 constructor(graphics:GraphicsContext,readonly capacity:number){
   super(graphics.device,"Current physical chart response",capacity*16,graphics.resource_accounting);
   this.buffer=this.allocate("actual ordinary reconstructed response",capacity*16,STORAGE());
 }
}
class OpticalSampleOutputOwner extends GiGpuOwner {
  readonly buffer:GPUBuffer;
  constructor(graphics:GraphicsContext,readonly capacity:number,readonly connection:boolean,readonly adaptive:boolean){
    super(graphics.device,"Current optical sample guidance",capacity*(connection?GI_OPTICAL_CONNECTION_BYTES:adaptive?GI_OPTICAL_ADAPTIVE_BYTES:GI_OPTICAL_SAMPLE_BYTES),graphics.resource_accounting);
    this.buffer=this.allocate("actual radiance and source guidance",capacity*(connection?GI_OPTICAL_CONNECTION_BYTES:adaptive?GI_OPTICAL_ADAPTIVE_BYTES:GI_OPTICAL_SAMPLE_BYTES),STORAGE());
  }
}
/** Optional, explicitly approximate static receiver reconstruction. Sparse physical
 * history slots are allocated only for actual positive 8x8 raster receivers. */
export class GlassOpticalHistoryOwner extends GiGpuOwner {
  readonly directory:GPUBuffer;readonly records:GPUBuffer;
  constructor(graphics:GraphicsContext,readonly viewportTiles:number,readonly capacity:number){
    super(graphics.device,"Sparse static glass history",Math.max(16,(viewportTiles+1)*4)+capacity*64*GI_GLASS_HISTORY_RECORD_BYTES,graphics.resource_accounting);
    this.directory=this.allocate("tile ownership and allocation counter",(viewportTiles+1)*4,STORAGE());
    this.records=this.allocate("scene linear sample statistics, raster identity and physical depth",capacity*64*GI_GLASS_HISTORY_RECORD_BYTES,STORAGE());
  }
}
const SECONDARY_AUX_BUFFER_BYTES = 16 + 144 + 2 * GI_SECONDARY_EVENT_ARGS_BYTES;
const SECONDARY_AUX_OWNER_BYTES = SECONDARY_AUX_BUFFER_BYTES + 8;

class AuxiliaryOwner extends GiGpuOwner {
  readonly wave: GPUBuffer;
  readonly visibleProjection: GPUBuffer;
  readonly broadArgs: GPUBuffer;
  readonly broadMaterialArgs: GPUBuffer;
  visibleLightingPublication: CurrentVisibleLightingResources | null = null;
  visibleLightingViews: {
    readonly publication: CurrentVisibleLightingResources;
    readonly visibilityKeyTexture: GPUTexture;
    readonly depthTexture: GPUTexture;
    readonly gbufRt2Texture: GPUTexture;
    readonly incident: GPUTextureView;
    readonly solar: GPUTextureView;
    readonly visibilityKey: GPUTextureView;
    readonly depth: GPUTextureView;
    readonly gbufRt2: GPUTextureView;
  } | null = null;
  readonly black: GPUTexture;
  readonly blackView: GPUTextureView;
  grid: GiLightGrid | null = null;
  gridPublication: {
    command: GPUCommandContext;
    revision: number;
    materials: GiSceneMaterials | undefined;
    resources: GiLightGridResources;
  } | null = null;
  private readonly blackHandle;
  private blackRetired = false;

  constructor(private readonly graphics: GraphicsContext) {
    super(
      graphics.device,
      "Secondary shared source binding",
      SECONDARY_AUX_BUFFER_BYTES,
      graphics.resource_accounting
    );
    this.wave = this.allocate(
      "actual source wave uniform",
      16,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this.visibleProjection = this.allocate(
      "current visible incident projection",
      144,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this.broadArgs = this.allocate(
      "secondary broad exact debt indirect args",
      GI_SECONDARY_EVENT_ARGS_BYTES,
      ARGS()
    );
    this.broadMaterialArgs = this.allocate(
      "secondary broad material debt indirect args",
      GI_SECONDARY_EVENT_ARGS_BYTES,
      ARGS()
    );
    this.black = this.device.createTexture({
      label: "Secondary actual black environment",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.blackView = this.black.createView();
    const h = graphics.resource_accounting.created(
      {
        kind: "texture",
        category: "resident",
        owner: "Secondary shared source binding",
        label: this.black.label,
        bytes: 8
      },
      this.black
    );
    this.blackHandle = h;
    this.releases.push(() => {
      this.black.destroy();
      graphics.resource_accounting.destroyed(h);
      this.grid?.destroy();
    });
  }

  override retire(): Promise<void> {
    if (!this.blackRetired) {
      this.blackRetired = true;
      this.graphics.resource_accounting.setRetired(this.blackHandle, true);
    }
    return super.retire();
  }
}
/** Actual immutable per-View source containment publication. The same
 * current frame/lease object is shared by Reflection, Glass and Forward.
 * A different source within the same command receives an ordered staged copy
 * before its own consumers; previous passes have already read the old copy. */
class MediumBoundsOwner extends GiGpuOwner {
 readonly buffer:GPUBuffer;
 constructor(graphics:GraphicsContext,readonly capacityBytes:number){super(graphics.device,"Secondary actual containment bounds",capacityBytes,graphics.resource_accounting);this.buffer=this.allocate("actual current source AABBs",capacityBytes,STORAGE());}
}
type BoundsPublication={command:GPUCommandContext;lease:number;source:SecondaryMediumBounds|undefined;withCerts:boolean;buffer:GPUBuffer;size:number;allocated:boolean;uploaded:boolean};
/** Shared implementation; Forward can borrow its already admitted wave
 * scratch, Reflection uses the same class with an independently fenced owner. */
export class SecondaryTransport {
 private sourceExactFallback:GiSourceExactFallback|null=null;
 encodeGiSourceExact(command:GPUCommandContext,domain:GiSourceExactDomain,context:GiSourceExactContext):boolean{
   return (this.sourceExactFallback??=new GiSourceExactFallback(this.graphics)).encode(command,domain,context,this);
 }
 encodeGiSourceExactBatch(command:GPUCommandContext,domains:readonly GiSourceExactDomain[],context:GiSourceExactContext):readonly boolean[]{
   return (this.sourceExactFallback??=new GiSourceExactFallback(this.graphics)).encodeBatch(command,domains,context,this);
 }
 get sourceExactReceipt(){return this.sourceExactFallback?.lastReceipt??null;}
 get sourceExactReceipts(){return this.sourceExactFallback?.lastByDomain??null;}
 get sourceExactDemandFeedback(){return this.sourceExactFallback?.lastDemandByDomain??null;}
 get sourceExactPrimaryReadiness(){return this.sourceExactFallback?.lastPrimaryReadiness??null;}
 releaseGiSourceExact():void{this.sourceExactFallback?.retire(this);this.sourceExactFallback=null;}
 private localGlassInterface:GlassLocalInterface|null=null;
 private owner:ScratchOwner|null=null;private aux:AuxiliaryOwner|null=null;private closed=false;
 private localStates=new Map<boolean,{key:string;capacity:number;task:Task<GiDynamicLocalShadow>;cancelled:boolean}>();
 private mediumOwner:SecondaryMediumSegment|null=null;
 private readonly bindGroups=new GpuBindGroupCache(16);
 private readonly pipelineLayouts=new WeakMap<GPUComputePipeline,Map<number,GPUBindGroupLayout>>();
 private bindingCommand:GPUCommandContext|null=null;
 private readonly requestedStandalone=new WeakSet<GiSceneQuery>();
 private bindingGroup(pipe:GPUComputePipeline,index:number,descriptor:{entries:GPUBindGroupEntry[]}):GPUBindGroup{
   let byIndex=this.pipelineLayouts.get(pipe);if(!byIndex){byIndex=new Map();this.pipelineLayouts.set(pipe,byIndex);}
   let layout=byIndex.get(index);if(!layout){layout=pipe.getBindGroupLayout(index);byIndex.set(index,layout);}
   return this.bindGroups.create(this.graphics.device,{layout,entries:descriptor.entries});
 }
 private boundsOwner:MediumBoundsOwner|null=null;private boundsPublication:BoundsPublication|null=null;
 private pendingBoundsReceipt:{commandId:number;allocations:number;uploads:number}|null=null;
 private readonly retiringTasks = new Set<Promise<void>>();
 private readonly domainReceiptListeners = new Set<(receipt: SecondaryDomainTaskReceipt) => void>();
 private readonly commandDomainBatches = new Map<
   number,
   Map<SecondaryTransportDomain, Map<string, SecondaryDomainTaskReceipt>>
 >();
 private domainBatchSerial = 0;
 gpuQualificationCommandId: number | null = null;
 explicitQualificationReadbackCommandId: number | null = null;
 private pendingSourceExactQualifications = new Map<number, Promise<boolean>[]>();
 recordPendingSourceExactQualification(command: GPUCommandContext, promise: Promise<boolean>): void {
   let list = this.pendingSourceExactQualifications.get(command.id);
   if (!list) {
     list = [];
     this.pendingSourceExactQualifications.set(command.id, list);
     const clear = (): void => {
       this.pendingSourceExactQualifications.delete(command.id);
     };
     command.onFinished.addOne(clear);
     command.onAborted.addOne(clear);
   }
   list.push(promise);
 }
 consumeSourceExactQualification(command: GPUCommandContext): Promise<boolean> | null {
   const list = this.pendingSourceExactQualifications.get(command.id);
   if (!list || list.length === 0) {
     return null;
   }
   const copy = [...list];
   return Promise.all(copy).then((results) => results.every(Boolean));
 }
 gateActualCountClear=true;
 private opticalSampleOwner:OpticalSampleOutputOwner|null=null;
 private physicalChartEvaluationOwner:PhysicalChartEvaluationOwner|null=null;
 private materialPacketOwner:MaterialPacketOwner|null=null;
 private continuationSerial=0;
 lastAdmissionDecision:SecondaryAdmissionDecision|null=null;
 readonly lastDomainReceipts = new Map<SecondaryTransportDomain, SecondaryDomainTaskReceipt>();
 lastCommandReceipt:{commandId:number;mode:"actual-count"|"admitted-capacity";chunks:number;admittedCount:number;serviceWaves:number;encodedServiceWaves:number;resumedWaves?:number;actualCompactWork:"gpu-indirect-unread";typedEventExecution?:boolean;terminalFrontier?:boolean;cachedIndirectBank?:boolean;sceneLightingField?:boolean;visibleLightingField?:boolean;physicalChart?:boolean;physicalChartReadiness?:Partial<Record<"reflection"|"glass",string>>;broadReadiness?:Partial<Record<"reflection"|"glass"|"source",Readonly<Record<string,boolean|string|number>>>>;materialPackets?:boolean;actualTailGated?:boolean;zeroAlphaOwnerOnly?:boolean;sourceHeightOwner?:boolean;maxPrimaryCapacity?:number;boundsAllocations:number;boundsUploads:number;boundsSource?:Readonly<{complete:boolean;boxes:number;boundaryComplete:boolean|null;boundaryBoxes:number;source:SecondaryMediumBounds["source"]}>}|null=null;
 constructor(private readonly graphics:GraphicsContext){}
 get capacity():number{return this.owner?.capacity??0;}

 onDomainReceiptUpdated(listener: (receipt: SecondaryDomainTaskReceipt) => void): () => void {
   this.domainReceiptListeners.add(listener);
   return () => {
     this.domainReceiptListeners.delete(listener);
   };
 }

 trackExternalRetirement(task: Promise<void> | undefined): void {
   this.trackRetire(task);
 }

 private trackRetire(task: Promise<void> | undefined): void {
   if (!task) {
     return;
   }
   this.retiringTasks.add(task);
   void task.finally(() => {
     this.retiringTasks.delete(task);
     this.graphics.vram_governor.notifyBudgetRecovery();
   });
 }

 /** Concrete asynchronous budget-recovery tasks currently owned or observed by
  * SecondaryTransport (retiring GPU owners + in-flight async reservations). */
 budgetRecoveryTasks(): readonly Promise<unknown>[] {
   const tasks: Promise<unknown>[] = [...this.retiringTasks];
   if (this.owner?.valid && !this.owner.exact.ready && this.owner.exact.failure === null) {
     tasks.push(this.owner.exact.promise);
   }
   for (const local of this.localStates.values()) {
     if (!local.task.ready && local.task.failure === null) {
       tasks.push(local.task.promise);
     }
   }
   const governorWait = this.graphics.vram_governor.waitForBudgetRecovery();
   if (governorWait) {
     tasks.push(governorWait);
   }
   return tasks;
 }

 /** Prospective byte footprint for dynamic MediumBoundsOwner in the current
  * quote group (reuses existing capacity when it already fits). */
 prospectiveMediumBoundsQuote(
   source: SecondaryMediumBounds | undefined
 ): Readonly<{
   requiredBytes: number;
   totalBytes: number;
   incumbentBytes: number;
   limitViolation: string | null;
 }> {
   if (!source) {
     return Object.freeze({
       requiredBytes: 0,
       totalBytes: 0,
       incumbentBytes: 0,
       limitViolation: null
     });
   }
   const boxes = source.boxes;
   const solids = source.complete ? (source.uniformSolids ?? []) : [];
   // 16B header + 32B/box + per-solid record (64B header + up to 4 range vec4s
   // + up to 64B compact component lookup when multi-component) + lease-level
   // pre-certified 3D nesting table ("NEST"). publishBounds re-verifies exact
   // finalized bytes against the same governor before growth.
   const maxNestPairs = solids.length >= 2 ? Math.min(256, solids.length * solids.length) : 0;
   const rawBytes = 16 + boxes.length * 32 + solids.length * 192 + 16 + maxNestPairs * 8;
   const totalBytes = Math.max(16, Math.ceil(rawBytes / 16) * 16);
   const maxBinding = this.graphics.device.limits.maxStorageBufferBindingSize;
   if (!Number.isSafeInteger(totalBytes) || totalBytes > maxBinding) {
     return Object.freeze({
       requiredBytes: 0,
       totalBytes,
       incumbentBytes: this.boundsOwner?.valid ? this.boundsOwner.capacityBytes : 0,
       limitViolation: "medium bounds publication exceeds maxStorageBufferBindingSize"
     });
   }
   const incumbent = this.boundsOwner?.valid ? this.boundsOwner : null;
   if (incumbent && incumbent.capacityBytes >= totalBytes) {
     return Object.freeze({
       requiredBytes: 0,
       totalBytes,
       incumbentBytes: 0,
       limitViolation: null
     });
   }
   return Object.freeze({
     requiredBytes: totalBytes,
     totalBytes,
     incumbentBytes: incumbent ? incumbent.capacityBytes : 0,
     limitViolation: null
   });
 }
 private uniformStackPublication:UniformStackPublication|null=null;
 private lastUniformStackQuote:UniformStackPublication|null=null;
 private uniformStackRejectedCommand:GPUCommandContext|null=null;
 private stackSourceKey(source:SecondaryMediumBounds):string{
   return JSON.stringify([source.boxes.length,source.uniformSolids?.map(s=>[s.boxIndex,s.ordinal,s.material,s.product,s.generation,s.reference,...Array.from(new Uint32Array(new Float32Array(s.optics).buffer))])]);
 }
 private compactPreparation=new WeakMap<GiSceneQuery,WeakMap<GiSceneMaterials,{state:"pending"|"ready"|"unsupported";promise:Promise<void>}>>();
 private compactProfile(world:WorldSceneQuerySnapshot,materials:GiSceneMaterials,zeroAlpha:boolean):boolean{
   const q=world.query;if(!q||!zeroAlpha||!materials.secondaryExact||captureAmortizationOff("candidate.transport-optical-reconnect"))return false;
   let byMaterial=this.compactPreparation.get(q);if(!byMaterial){byMaterial=new WeakMap();this.compactPreparation.set(q,byMaterial);}
   let entry=byMaterial.get(materials);
   if(!entry){
     const work=[q.prepareCompactFactTrace(false,false),materials.prepareCompactExact(q,materials.hasSourceHeight)];
     if(materials.secondaryDielectric){work.push(q.prepareCompactFactTrace(true,false),q.prepareRasterOwnerReplayCompact(materials.hasSourceHeight));void q.prepareCompactFactTrace(true,true).catch(()=>undefined);}
     const status:{state:"pending"|"ready"|"unsupported";promise:Promise<void>}={state:"pending",promise:Promise.resolve()};
     status.promise=Promise.all(work).then(results=>{status.state=results.every(Boolean)?"ready":"unsupported";},()=>{status.state="unsupported";});
     byMaterial.set(materials,status);entry=status;
   }
   return entry.state==="ready"&&q.compactFactTraceReady(false,false)&&(!materials.secondaryDielectric||q.compactFactTraceReady(true,false)&&q.rasterOwnerReplayCompactState(materials.hasSourceHeight)==="ready")&&materials.compactExactReady(q);
 }
 private sourceZeroAlphaForQuote(world:WorldSceneQuerySnapshot):boolean{
   const q=world.query;return !!q&&!captureAmortizationOff("revert.transport-exact-zero-alpha")&&(q.hasQualifiedZeroAlphaGeometry(world.command)||world.command.closed&&world.ready&&world.epochsConsistent&&!q.hasAlphaTestedGeometry);
 }
 private uniformStackForQuote(world:WorldSceneQuerySnapshot,source:SecondaryMediumBounds|undefined,query:GiSceneQuery):UniformStackPublication|null{
   if(!world.command.closed)return this.currentUniformStackTable(world.command,source,query,world.epochs.leaseSerial);
   const p=this.lastUniformStackQuote;
   // Closed commands are only capacity planning. Actual current source later
   // reconstructs and validates the entire immutable table before rendering.
   return p&&p.query===query&&p.lease===world.epochs.leaseSerial&&source?.complete===true&&source.boundary?.complete===true&&this.stackSourceKey(p.source)===this.stackSourceKey(source)?p:null;
 }

 /** Exact recoverable immutable stack identities, in precisely the same
  * certified component order used by publishBounds (volume IDs start at 1).
  * Missing/mutable/nonuniform source or topology stays in full stack profile. */
 private currentUniformStackTable(command:GPUCommandContext,source:SecondaryMediumBounds|undefined,query:GiSceneQuery,lease:number):UniformStackPublication|null {
   const previous=this.uniformStackPublication;
   if(this.uniformStackRejectedCommand===command)return null;
   const reject=()=>{if(previous?.command===command&&source!==undefined){this.uniformStackPublication=null;this.uniformStackRejectedCommand=command;const clear=()=>{if(this.uniformStackRejectedCommand===command)this.uniformStackRejectedCommand=null;};command.onFinished.addOne(clear);command.onAborted.addOne(clear);}return null;};
   if(previous?.command===command&&previous.source===source&&previous.query===query&&previous.lease===lease)return previous;
   if(command.closed||source?.complete!==true||source.boundary?.complete!==true||!source.uniformSolids||source.uniformSolids.length!==source.boxes.length)return reject();
   const seen=new Set<number>(),words:number[]=[];let volumeTag=1;
   for(const solid of source.uniformSolids){
     if(seen.has(solid.boxIndex)||solid.boxIndex<0||solid.boxIndex>=source.boxes.length)return reject();
     seen.add(solid.boxIndex);
     const proof=query.packedSolidCertificateStatus(command,solid);
     if(proof.status!=="certified")return reject();
     const count=proof.certificate.componentCount??1;
     if(!Number.isSafeInteger(count)||count<1||volumeTag+count>0x80000000||!solid.optics.every(Number.isFinite))return reject();
     const optics=new Uint32Array(new Float32Array(solid.optics).buffer);
     for(let component=0;component<count;component++)words.push(solid.ordinal,volumeTag+component,solid.product,solid.generation,...optics);
     volumeTag+=count;
   }
   const entries=Uint32Array.from(words),value=Object.freeze({command,lease,query,source,entries,count:volumeTag-1});
   // A single frozen table is allowed for a current physical view command.
   if(previous?.command===command){if(previous.query===query&&previous.lease===lease&&previous.entries.length===entries.length&&entries.every((v,i)=>v===previous.entries[i]))return previous;return reject();}
   this.uniformStackPublication=value;this.lastUniformStackQuote=value;
   const clear=()=>{if(this.uniformStackPublication===value)this.uniformStackPublication=null;};command.onFinished.addOne(clear);command.onAborted.addOne(clear);
   return value;
 }
 /** Prepare the current actual lease table before any independently ordered
  * consumer borrows the common arena; pre-frame sizing never qualifies it. */
 prepareCurrentPhysicalSource(world:WorldSceneQuerySnapshot,source:SecondaryMediumBounds|undefined):void{
   const q=world.query;if(q&&source&&world.ready&&world.epochsConsistent&&!world.command.closed)this.currentUniformStackTable(world.command,source,q,world.epochs.leaseSerial);
 }
 private uniformStackForCommand(command:GPUCommandContext):UniformStackPublication|null{return this.uniformStackRejectedCommand!==command&&this.uniformStackPublication?.command===command?this.uniformStackPublication:null;}
 private reservationQuery:GiSceneQuery|null=null;
 private reservationQueryTask:Promise<void>|null=null;
 private reservationQueryFailure:unknown=null;
 reflectionReservationTasks(world:WorldSceneQuerySnapshot,medium:boolean,requiresLocal:boolean):readonly Promise<unknown>[]{
   const result:Promise<unknown>[]=[];
   const q=world.query,m=world.fullMaterials?.materials;
   if(!q?.valid||!m?.valid||!m.secondaryExact||!world.ready||!world.epochsConsistent)return result;
   if(this.reservationQuery===q&&this.reservationQueryTask)result.push(this.reservationQueryTask);
   const compact=this.compactPreparation.get(q)?.get(m);if(compact?.state==="pending")result.push(compact.promise);
   const own=this.owner;
   if(own?.valid&&own.recordBytes===m.secondaryRecordBytes&&own.dielectric===m.secondaryDielectric&&own.medium===medium&&!own.exact.ready&&own.exact.failure===null)result.push(own.exact.promise);
   const local=requiresLocal?this.localStates.get(m.secondaryDielectric):null;
   if(local&&local.key===giDynamicLocalProfileKey(giDynamicLocalProfile(q))&&!local.task.ready&&local.task.failure===null)result.push(local.task.promise);
   if(requiresLocal&&q.hasAlphaTestedGeometry&&world.owner.reflectionAlphaReservationBytes(world,1)!==Infinity&&world.owner.reflectionAlphaPreparation)result.push(world.owner.reflectionAlphaPreparation);
   return result;
 }
 /** Bound all prospective actual owners before any one allocation; old
  * incompatible owners remain charged until their real fence. Permanent device
  * capability/limit violations are separated from temporary VRAM budget waits. */
 reserveReflectionChunk(
   world: WorldSceneQuerySnapshot,
   materials: GiSceneMaterials,
   medium: boolean,
   requiresLocal: boolean,
   wanted: number,
   viewBytes: number,
   mediumBounds?: SecondaryMediumBounds,
   options?: Readonly<{
     callerHeldViewBytes?: number;
     callerHeldViewLease?: GpuVramSliceLease | null;
     onHoldViewLease?: (lease: GpuVramSliceLease) => void;
   }>
 ): SecondaryAdmissionStatus {
   const recordDecision = (
     status: SecondaryAdmissionStatus,
     reason: string | null,
     quote: ResourceQuoteEvaluation | null = null
   ): SecondaryAdmissionStatus => {
     this.lastAdmissionDecision = Object.freeze({
       status,
       taskState: admissionStatusToTaskState(status),
       reason,
       quote
     });
     return status;
   };
   const q = world.query;
   if (
     this.closed ||
     !q ||
     !q.valid ||
     !world.ready ||
     !world.epochsConsistent ||
     !materials.valid ||
     world.fullMaterials?.materials !== materials ||
     !materials.secondaryExact
   ) {
     return recordDecision("pending-dependency", "current exact secondary world/material publication unavailable");
   }
   if (this.reservationQuery !== q) {
     this.reservationQuery = q;
     this.reservationQueryTask = null;
     this.reservationQueryFailure = null;
   }
   if (this.reservationQueryFailure !== null) {
     throw this.reservationQueryFailure;
   }
   if (!q.standaloneTraceReady || (materials.secondaryDielectric && !q.solidSpawnTraceReady)) {
     if (!q.standaloneTraceSupported) {
       return recordDecision("unsupported-capability", "standalone exact trace profile unsupported on current query");
     }
     if (!this.reservationQueryTask) {
       const task = Promise.all([
         q.ensureStandaloneTrace(),
         ...(materials.secondaryDielectric ? [q.ensureSolidSpawnTrace()] : [])
       ]).then(() => undefined);
       this.reservationQueryTask = task;
       void task.then(
         () => {
           if (this.reservationQueryTask === task) {
             this.reservationQueryTask = null;
             if (!q.standaloneTraceReady || (materials.secondaryDielectric && !q.solidSpawnTraceReady)) {
               this.reservationQueryFailure = new Error("actual shared standalone query preparation unavailable");
             }
           }
         },
         error => {
           if (this.reservationQueryTask === task) {
             this.reservationQueryTask = null;
             this.reservationQueryFailure = error;
           }
         }
       );
     }
     return recordDecision("pending-dependency", "standalone or solid-spawn trace pipelines compiling");
   }
   if (!Number.isSafeInteger(wanted) || wanted < 1 || !Number.isSafeInteger(viewBytes) || viewBytes < 0) {
     return recordDecision("invalid", "invalid reflection chunk count or view byte quote");
   }
   const limits = this.graphics.device.limits;
   const record = materials.secondaryRecordBytes;
   const dielectric = materials.secondaryDielectric;
   const sourceHeight=materials.hasSourceHeight,zeroAlpha=this.sourceZeroAlphaForQuote(world);
   const compact=this.compactProfile(world,materials,zeroAlpha);
   // Before a new View command is begun, do not allocate a full-domain legacy
   // arena only to replace it as soon as the chosen compact shader compiles.
   // This is a genuine pre-frame compilation dependency, not delayed service
   // of already published current requests. Live commands retain exact fallback.
   if(world.command.closed&&zeroAlpha&&!compact&&this.compactPreparation.get(q)?.get(materials)?.state==="pending")return recordDecision("pending-dependency","compact complete source evaluator compiling");
   const materialSpan=zeroAlpha?materials.secondaryDirectSpanCapacity:materials.hitCapacity;
   const stackTable=dielectric?this.uniformStackForQuote(world,mediumBounds,q):null;
   const uniformCount=stackTable?.count??null;
   const maxBinding = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
   const largest = Math.max((sourceHeight?1.5:1) * GI_SCENE_HIT_BYTES, record, giForwardPathBytes(dielectric, medium,uniformCount!==null), 64);
   let deviceLimitViolation: string | null = null;
   if (
     wanted > materialSpan ||
     wanted * largest > maxBinding ||(compact&&(giCompactFactArenaLayout(wanted,limits.minStorageBufferOffsetAlignment??256).bytes>maxBinding||giCompactMaterialArenaLayout(wanted,record>GI_SECONDARY_MATERIAL_BYTES?wanted:0).bytes>maxBinding))||giForwardPathArenaBytes(wanted,dielectric,medium,uniformCount!==null,uniformCount??0)>maxBinding ||
     giSourceHeightHitBytes(wanted,sourceHeight) > maxBinding ||
     wanted > limits.maxComputeWorkgroupsPerDimension * 32
   ) {
     deviceLimitViolation = "requested reflection chunk exceeds negotiated device or material capacity limits";
   }
   const own = this.owner;
   const primaryFits =
     own?.valid &&
     own.capacity >= wanted &&
     own.recordBytes === record &&
     own.dielectric === dielectric &&
     own.medium === medium && (!sourceHeight||own.sourceHeight)&&(!own.zeroAlphaOnly||zeroAlpha)&&own.uniformStack===Boolean(stackTable)&&own.stackTableCapacity>=(uniformCount??0)&&own.compact===compact;
   const local = this.localStates.get(dielectric);
   const localFits =
     local?.capacity !== undefined &&
     local.capacity >= wanted &&
     local.key === giDynamicLocalProfileKey(giDynamicLocalProfile(q));
   const primaryRequired = primaryFits ? 0 : sharedBytes(this.graphics.device,wanted, record, dielectric, medium,sourceHeight,zeroAlpha,uniformCount,compact);
   const localRequired = !requiresLocal || localFits ? 0 : GiDynamicLocalShadow.allocationBytes(this.graphics.device, wanted);
   const alphaQuote = requiresLocal && q.hasAlphaTestedGeometry
     ? world.owner.reflectionAlphaReservationQuote(world, wanted)
     : 0;
   if (alphaQuote === "pending-dependency") {
     return recordDecision("pending-dependency", "inline alpha coverage snapshot or profile pending");
   }
   const alphaBytes = typeof alphaQuote === "number" ? alphaQuote : Infinity;
   if (alphaBytes === Infinity) {
     deviceLimitViolation ??= "inline alpha reservation exceeds permanent capacity limits";
   }
   const boundsQuote = dielectric
     ? this.prospectiveMediumBoundsQuote(mediumBounds)
     : { requiredBytes: 0, totalBytes: 0, incumbentBytes: 0, limitViolation: null };
   if (boundsQuote.limitViolation) {
     deviceLimitViolation ??= boundsQuote.limitViolation;
   }
   const auxRequired = this.auxiliaryBytes(medium);
   const { evaluation: quote, reservation } = acquireResourceQuoteGroup(this.graphics.vram_governor, {
     items: [
       {
         ownerKey: "secondary-primary",
         bytes: primaryRequired,
         overlappingIncumbentBytes: !primaryFits && own?.valid ? own.byteLength : 0
       },
       {
         ownerKey: "secondary-local",
         bytes: localRequired,
         overlappingIncumbentBytes: requiresLocal && !localFits && local?.task.ready ? local.task.ready.byteLength : 0
       },
       {
         ownerKey: "secondary-alpha",
         bytes: Number.isFinite(alphaBytes) ? alphaBytes : 0
       },
       {
         ownerKey: "secondary-bounds",
         bytes: boundsQuote.requiredBytes,
         overlappingIncumbentBytes: boundsQuote.incumbentBytes
       },
       {
         ownerKey: "reflection-view",
         bytes: viewBytes
       },
       {
         ownerKey: "secondary-aux",
         bytes: auxRequired
       }
     ],
     deviceLimitViolation,
     callerHeldBytes: options?.callerHeldViewBytes,
     callerHeldLease: options?.callerHeldViewLease ?? null,
     callerHeldOwnerKey: "reflection-view"
   });
   if (quote.status !== "ready" || reservation === null) {
     return recordDecision(quote.status, quote.reason, quote);
   }
   let primary: SecondaryTransportScratch | null = null;
   let direct: GiDynamicLocalShadow | null = null;
   let alphaReady = false;
   let viewLease: GpuVramSliceLease | null = null;
   try {
     if (auxRequired > 0) {
       let committedAux = 0;
       if (!this.aux) {
         this.aux = new AuxiliaryOwner(this.graphics);
         committedAux += SECONDARY_AUX_OWNER_BYTES;
       }
       if (medium && !this.mediumOwner) {
         this.mediumOwner = new SecondaryMediumSegment(this.graphics);
         committedAux += SECONDARY_MEDIUM_OWNER_BYTES;
       }
       if (committedAux > 0) {
         reservation.commitSync("secondary-aux", committedAux);
       }
     }
     if (boundsQuote.requiredBytes > 0) {
       const priorBounds = this.boundsOwner;
       this.boundsOwner = new MediumBoundsOwner(this.graphics, boundsQuote.totalBytes);
       reservation.commitSync("secondary-bounds", boundsQuote.totalBytes);
       if (priorBounds) {
         this.trackRetire(priorBounds.retire());
       }
     }
     primary = this.reservePrimary(wanted, false, record, dielectric, medium,sourceHeight,zeroAlpha,uniformCount,compact,reservation);
     direct = requiresLocal ? this.prepareLocal(q, wanted, dielectric, reservation) : null;
     alphaReady =
       !requiresLocal ||
       !q.hasAlphaTestedGeometry ||
       world.owner.reserveReflectionAlpha(world, wanted, reservation);
     if (viewBytes > 0 && options?.onHoldViewLease) {
       viewLease = reservation.holdSlice("reflection-view", viewBytes);
     }
   } catch (error) {
     viewLease?.cancel();
     throw error;
   } finally {
     // Refund any unused slices immediately; async claims and detached view
     // leases survive releaseAll until committed or cancelled.
     reservation.releaseAll();
   }
   if (!primary || (requiresLocal && !direct) || !alphaReady) {
     viewLease?.cancel();
     if (this.failure !== null) {
       throw this.failure;
     }
     if (
       !this.owner?.valid ||
       this.owner.capacity < wanted ||
       (requiresLocal && (this.localStates.get(dielectric)?.capacity ?? 0) < wanted) ||
       (!alphaReady && !world.owner.reflectionAlphaPreparation)
     ) {
       const recheck = evaluateResourceQuoteGroup(this.graphics.vram_governor.transportHeadroomSnapshot(), {
         items: [
           { ownerKey: "secondary-primary", bytes: primaryRequired },
           { ownerKey: "secondary-local", bytes: localRequired },
           { ownerKey: "secondary-alpha", bytes: Number.isFinite(alphaBytes) ? alphaBytes : 0 }
         ]
       });
       if (recheck.status === "pending-budget") {
         return recordDecision(
           "pending-budget",
           "owner allocation deferred while overlapping transport headroom settles",
           recheck
         );
       }
       return recordDecision(
         "unsupported-capability",
         recheck.reason ?? "owner allocation could not be satisfied without active budget recovery",
         recheck
       );
     }
     return recordDecision("pending-dependency", "asynchronous secondary transport owners compiling", quote);
   }
   if (viewLease) {
     options!.onHoldViewLease!(viewLease);
   }
   return recordDecision("ready", null, quote);
 }
 /** Exact source GI uses the same admitted full current demand envelope as
  * optical chunks. The private independent primary bytes are charged together
  * with all shared query/local/alpha owners before any replacement. */
 affordableGiSourceCapacity(world:WorldSceneQuerySnapshot,materials:GiSceneMaterials,medium:boolean,requiresLocal:boolean,wanted:number,adapterBytes:(n:number)=>number,mediumBounds?:SecondaryMediumBounds):number {
   const q=world.query;if(this.closed||!q||!q.valid||!world.ready||!world.epochsConsistent||!materials.valid||
     world.fullMaterials?.materials!==materials||!materials.secondaryExact)return 0;
   const limits=this.graphics.device.limits,record=materials.secondaryRecordBytes,dielectric=materials.secondaryDielectric;
   const sourceHeight=materials.hasSourceHeight,zeroAlpha=this.sourceZeroAlphaForQuote(world);
   const compact=this.compactProfile(world,materials,zeroAlpha);
   const materialSpan=zeroAlpha?materials.secondaryDirectSpanCapacity:materials.hitCapacity;
   const stackTable=dielectric?(mediumBounds?this.uniformStackForQuote(world,mediumBounds,q):this.uniformStackForCommand(world.command)):null;
   const uniformCount=stackTable?.count??null;
   const largest=Math.max((sourceHeight?1.5:1)*GI_SCENE_HIT_BYTES,record,giForwardPathBytes(dielectric,medium,uniformCount!==null),64);
   const upper=Math.min(wanted,materialSpan,Math.floor(Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize)/largest),limits.maxComputeWorkgroupsPerDimension*32);
   const g=this.graphics.vram_governor;
   if (g.underPressure) {
     g.reclaimForAdmission(0);
   }
   const boundsQuote=dielectric?this.prospectiveMediumBoundsQuote(mediumBounds):{requiredBytes:0,limitViolation:null};
   if(boundsQuote.limitViolation)return 0;
   const available = g.transportAvailableBytes - this.auxiliaryBytes(medium) - boundsQuote.requiredBytes;
   const own=this.owner,local=this.localStates.get(dielectric);
   const fits=(n:number)=>{
     if(Math.max(compact?giCompactFactArenaLayout(n,limits.minStorageBufferOffsetAlignment??256).bytes:giSourceHeightHitBytes(n,sourceHeight),compact?giCompactMaterialArenaLayout(n,record>GI_SECONDARY_MATERIAL_BYTES?n:0).bytes:n*record,giForwardPathArenaBytes(n,dielectric,medium,uniformCount!==null,uniformCount??0))>Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize))return false;
     const primaryFits=own?.valid&&own.capacity>=n&&own.recordBytes===record&&own.dielectric===dielectric&&own.medium===medium&&(!sourceHeight||own.sourceHeight)&&(!own.zeroAlphaOnly||zeroAlpha)&&own.uniformStack===Boolean(stackTable)&&own.stackTableCapacity>=(uniformCount??0)&&own.compact===compact;
     const localFits=local?.capacity!==undefined&&local.capacity>=n&&local.key===giDynamicLocalProfileKey(giDynamicLocalProfile(q));
     const primaryBytes = primaryFits ? 0 : sharedBytes(this.graphics.device,n, record, dielectric, medium,sourceHeight,zeroAlpha,uniformCount,compact);
     const localBytes = !requiresLocal || localFits ? 0 : GiDynamicLocalShadow.allocationBytes(this.graphics.device, n);
     const alphaQuote = requiresLocal && q.hasAlphaTestedGeometry
       ? world.owner.reflectionAlphaReservationQuote(world, n)
       : 0;
     return typeof alphaQuote === "number" && primaryBytes+localBytes+alphaQuote+adapterBytes(n)<=available;
   };
   return admittedBatch(upper, fits);
 }
  private auxiliaryBytes(medium: boolean): number {
    // Wave + projection uniforms, broad indirect args, black rgba16float texel, and optional gas parameters.
    return (
      (this.aux ? 0 : SECONDARY_AUX_OWNER_BYTES) +
      (medium && !this.mediumOwner ? SECONDARY_MEDIUM_OWNER_BYTES : 0)
    );
  }
 /** Only already-accounted ready scratch; do not grow/retire an async owner
  * to speculate on a reflection chunk. All local/alpha consumers must fit. */
 lastReflectionAdmissionEvidence:Readonly<Record<string,unknown>>|null=null;
 admittedReflectionChunkCapacity(world:WorldSceneQuerySnapshot,materials:GiSceneMaterials,medium:boolean,requiresLocal:boolean,mediumBounds?:SecondaryMediumBounds):number {
   const owner=this.owner,query=world.query;
   const finish=(capacity:number,reason:string):number=>{
     this.lastReflectionAdmissionEvidence=Object.freeze({commandId:world.command.id,lease:world.epochs.leaseSerial,capacity,reason,medium,requiresLocal,materialRecordBytes:materials.secondaryRecordBytes,dielectric:materials.secondaryDielectric,materialHitCapacity:materials.hitCapacity,ownerCapacity:owner?.capacity??0,ownerMedium:owner?.medium??null,ownerRecordBytes:owner?.recordBytes??0,ownerDielectric:owner?.dielectric??null,ownerCompact:owner?.compact??null,ownerUniformStack:owner?.uniformStack??null,ownerPathBytes:owner?.paths.size??0,ownerHitBytes:owner?.hits.size??0,ownerMaterialBytes:owner?.exactMaterials.size??0,ownerStackTableCapacity:owner?.stackTableCapacity??null});
     return capacity;
   };
   if(this.closed)return finish(0,"secondary-retired");
   if(world.command.closed)return finish(0,"current-command-closed");
   if(!world.ready||!world.epochsConsistent||!query)return finish(0,"current-query-publication");
   if(world.fullMaterials?.materials!==materials||!materials.secondaryExact)return finish(0,"current-material-publication");
   if(!query.standaloneTraceReady||(materials.secondaryDielectric&&!query.solidSpawnTraceReady))return finish(0,"current-query-pipeline");
   if(!owner?.valid||!owner.scratch)return finish(0,"primary-owner-not-ready");
   const sourceHeight=materials.hasSourceHeight,zeroAlpha=query.hasQualifiedZeroAlphaGeometry(world.command)&&!captureAmortizationOff("revert.transport-exact-zero-alpha");
   const stackTable=materials.secondaryDielectric?(mediumBounds?this.currentUniformStackTable(world.command,mediumBounds,query,world.epochs.leaseSerial):this.uniformStackForCommand(world.command)):null;
   if(owner.recordBytes!==materials.secondaryRecordBytes||owner.dielectric!==materials.secondaryDielectric||owner.medium!==medium||(sourceHeight&&!owner.sourceHeight)||(owner.zeroAlphaOnly&&!zeroAlpha)||owner.uniformStack&&(!stackTable||stackTable.count>owner.stackTableCapacity))return finish(0,"primary-owner-profile");
   if(owner.compact&&!this.compactProfile(world,materials,zeroAlpha))return finish(0,"compact-current-profile");
   let cap=Math.min(owner.capacity,zeroAlpha?materials.secondaryDirectSpanCapacity:materials.hitCapacity,this.graphics.device.limits.maxComputeWorkgroupsPerDimension*32);
   if(requiresLocal){
     const local=this.localStates.get(materials.secondaryDielectric);
     if(!local?.task.ready?.valid)return finish(0,"local-owner-not-ready");
     if(local.key!==giDynamicLocalProfileKey(giDynamicLocalProfile(query)))return finish(0,"local-owner-profile");
     cap=Math.min(cap,local.capacity);
     if(query.hasAlphaTestedGeometry)cap=Math.min(cap,world.owner.admittedInlineAlphaCapacity(world));
   }
   return finish(cap,cap>0?"ready":"actual-alpha-or-capacity-zero");
 }
 /** Only a current admitted compact consumer authorizes the GI producer to
  * replace its first query with a shareable canonical fact. Cold/legacy
  * consumers retain their existing exact path, not two simultaneous owners. */
 canBorrowCompactSourceFacts(world:WorldSceneQuerySnapshot):boolean{
   const q=world.query,m=world.fullMaterials?.materials,own=this.owner;
   return !this.closed&&world.ready&&world.epochsConsistent&&!world.command.closed&&!!q&&!!m&&!!own?.valid&&own.compact&&own.exact.ready!==null&&q.hasQualifiedZeroAlphaGeometry(world.command)&&(!own.zeroAlphaOnly||!q.hasAlphaTestedGeometry)&&m.secondaryExact&&m.compactExactReady(q);
 }
 /** Entire prospective reflection replacement is evaluated against real
  * governor headroom and recovery events; replacing overlap exceeding the
  * permanent transient overlap policy is classified as unsupported-capability. */
 evaluateReflectionViewAdmission(
   bytes: number,
   replacing: boolean,
   callerHeldBytes = 0
 ): ResourceQuoteEvaluation {
   const g = this.graphics.vram_governor;
   const deviceLimitViolation =
     replacing && Number.isSafeInteger(bytes) && bytes > g.normalTransientOverlapBytes
       ? "reflection view replacement exceeds permanent normal transient overlap window"
       : null;
   if (!deviceLimitViolation && Number.isSafeInteger(bytes) && bytes > 0) {
     g.reclaimForAdmission(Math.max(0, bytes - callerHeldBytes));
   }
   return evaluateResourceQuoteGroup(g.transportHeadroomSnapshot(), {
     items: [{ ownerKey: "reflection-view", bytes }],
     deviceLimitViolation,
     callerHeldBytes
   });
 }

 canAdmitReflectionViewBytes(
   bytes: number,
   replacing: boolean,
   callerHeldBytes = 0
 ): boolean {
   if (!Number.isSafeInteger(bytes) || bytes < 0) {
     return false;
   }
   if (bytes === 0 && !replacing) {
     return true;
   }
   return this.evaluateReflectionViewAdmission(bytes, replacing, callerHeldBytes).status === "ready";
 }
 get failure():unknown{return this.owner?.exact.failure??Array.from(this.localStates.values()).find(v=>v.task.failure!==null)?.task.failure??Array.from(cachePipelines.get(this.graphics.device)?.values()??[]).find(v=>v.failure!==null)?.failure??null;}
 /** Actual reusable primary/query scratch for Forward; Reflection uses its
  * real existing hit material workset and consumes this same continuation. */
 /** Actual optical receiver only. Charge complete replacement overlap,
  * retain ordinary exact output on optional reconstruction budget failure. */
 /** Per-view guidance exists only while the actual glass receiver needs it.
  * Fence retirement is independent of the ordinary shared ray owner. */
 releaseOpticalSamples():void{
   const old=this.opticalSampleOwner;this.opticalSampleOwner=null;
   if(old)this.trackRetire(old.retire());
 }
 /** Shared current-command packets: actual expanded material members only,
  * one scratch across all reflection/Glass/Forward/GI and all depth waves.
  * Insufficient optional bytes cannot block any original exact material. */
  prepareMaterialPackets(
    command: GPUCommandContext,
    query: GiSceneQuery,
    materials: GiSceneMaterials,
    count: number,
    indirect: GPUBuffer,
    allowSingleRoute = false
  ): GiCompactMaterialRouteScratch | undefined {
    if (
      this.closed ||
      command.closed ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      (indirect.usage & GPUBufferUsage.STORAGE) === 0
    ) {
      return undefined;
    }
    const routes = materials.compactRoutePacketCount(query);
    if (routes < (allowSingleRoute ? 1 : 2)) {
      return undefined;
    }
   const old=this.materialPacketOwner;if(old?.valid&&old.capacity>=count&&old.routeCount===routes){old.observe(command);return old;}
   const layout=giCompactMaterialPacketLayout(count,routes),limits=this.graphics.device.limits;
   const bytes=layout.payloadBytes+layout.argsBytes+layout.classifyArgsBytes;
   if(!Number.isSafeInteger(bytes)||Math.max(layout.payloadBytes,layout.argsBytes,layout.classifyArgsBytes)>Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize)||layout.packetCapacity>limits.maxComputeWorkgroupsPerDimension)return undefined;
   const {evaluation,reservation}=acquireResourceQuoteGroup(this.graphics.vram_governor,{items:[{ownerKey:"secondary-native-packets",bytes,overlappingIncumbentBytes:old?.valid?old.byteLength:0}]});
   if(evaluation.status!=="ready"||!reservation)return undefined;
   try{const owner=new MaterialPacketOwner(this.graphics,count,routes);reservation.commitSync("secondary-native-packets",bytes);this.materialPacketOwner=owner;owner.observe(command);if(old)this.trackRetire(old.retire());return owner;}
   finally{reservation.releaseAll();}
 }
 private preparePhysicalChartEvaluation(command:GPUCommandContext,count:number):GPUBuffer|null{
   if(this.closed||command.closed||!Number.isSafeInteger(count)||count<1)return null;
   const old=this.physicalChartEvaluationOwner;if(old?.valid&&old.capacity>=count){old.observe(command);return old.buffer;}
   const bytes=count*16,limits=this.graphics.device.limits;
   if(!Number.isSafeInteger(bytes)||bytes>Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize))return null;
   const {evaluation,reservation}=acquireResourceQuoteGroup(this.graphics.vram_governor,{items:[
     {ownerKey:"secondary-physical-chart-response",bytes,overlappingIncumbentBytes:old?.valid?old.byteLength:0}
   ]});if(evaluation.status!=="ready"||!reservation)return null;
   try{const owner=new PhysicalChartEvaluationOwner(this.graphics,count);
     reservation.commitSync("secondary-physical-chart-response",bytes);this.physicalChartEvaluationOwner=owner;owner.observe(command);
     if(old)this.trackRetire(old.retire());return owner.buffer;
   }finally{reservation.releaseAll();}
 }
 private prepareOpticalSamples(command:GPUCommandContext,count:number,connection:boolean,adaptive=false):GPUBuffer|null{
   if(this.closed||command.closed||!Number.isSafeInteger(count)||count<1)return null;
   const bytes=count*(connection?GI_OPTICAL_CONNECTION_BYTES:adaptive?GI_OPTICAL_ADAPTIVE_BYTES:GI_OPTICAL_SAMPLE_BYTES);
   const old=this.opticalSampleOwner;
   if(old?.valid&&old.capacity>=count&&old.connection===connection&&old.adaptive===adaptive){old.observe(command);return old.buffer;}
   const limits=this.graphics.device.limits;
   if(!Number.isSafeInteger(bytes)||bytes>Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize))return null;
   const {evaluation,reservation}=acquireResourceQuoteGroup(this.graphics.vram_governor,{items:[
     {ownerKey:"secondary-optical-guide",bytes,overlappingIncumbentBytes:old?.valid?old.byteLength:0}
   ]});
   if(evaluation.status!=="ready"||!reservation)return null;
   try{
     const owner=new OpticalSampleOutputOwner(this.graphics,count,connection,adaptive);
     reservation.commitSync("secondary-optical-guide",bytes);this.opticalSampleOwner=owner;owner.observe(command);
     if(old)this.trackRetire(old.retire());return owner.buffer;
   }finally{reservation.releaseAll();}
 }
 /** Quote the complete optional private product, never steal a required
  * current path owner or infer an available budget from a successful allocation. */
 createGlassOpticalHistory(viewportTiles:number,capacity:number,overlappingIncumbentBytes=0):GlassOpticalHistoryOwner|null{
   if(this.closed||!Number.isSafeInteger(viewportTiles)||!Number.isSafeInteger(capacity)||capacity<1||viewportTiles<capacity)return null;
   const directory=Math.max(16,(viewportTiles+1)*4),records=capacity*64*GI_GLASS_HISTORY_RECORD_BYTES,bytes=directory+records;
   const limits=this.graphics.device.limits,maxBinding=Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize);
   if(!Number.isSafeInteger(bytes)||Math.max(directory,records)>maxBinding||limits.maxStorageBuffersPerShaderStage<7)return null;
   const {evaluation,reservation}=acquireResourceQuoteGroup(this.graphics.vram_governor,{items:[
     {ownerKey:"glass-static-optical-history",bytes,overlappingIncumbentBytes}
   ]});
   if(evaluation.status!=="ready"||!reservation)return null;
   try{const owner=new GlassOpticalHistoryOwner(this.graphics,viewportTiles,capacity);
     reservation.commitSync("glass-static-optical-history",bytes);return owner;
   }finally{reservation.releaseAll();}
 }
 /** Glass front-end actual-demand list is a separately fenced owner. Quote
  * replacement and incumbent together before any allocation; the incumbent
  * remains accounted until its own last consumer fence completes. */
 reserveGlassReceiverAdapter<T extends GiGpuOwner>(bytes:number,overlappingIncumbentBytes:number,create:()=>T):T|null{
   if(this.closed||!Number.isSafeInteger(bytes)||bytes<16||!Number.isSafeInteger(overlappingIncumbentBytes)||overlappingIncumbentBytes<0)return null;
   const {evaluation,reservation}=acquireResourceQuoteGroup(this.graphics.vram_governor,{items:[
     {ownerKey:"glass-receiver-adapter",bytes,overlappingIncumbentBytes}
   ]});
   if(evaluation.status!=="ready"||!reservation)return null;
   let owner:T|undefined;
   try{
     owner=create();
     if(owner.byteLength!==bytes){this.trackRetire(owner.retire());throw new Error("glass receiver adapter allocation != admitted bytes");}
     reservation.commitSync("glass-receiver-adapter",bytes);return owner;
   }catch(error){if(owner?.valid)this.trackRetire(owner.retire());throw error;}
   finally{reservation.releaseAll();}
 }
 preparePrimary(command:GPUCommandContext,wanted:number,allowSmaller=true,recordBytes=GI_SECONDARY_MATERIAL_BYTES,dielectric=false,medium=false,sourceHeight=true,zeroAlpha=false):SecondaryTransportScratch|null{
   if(command.closed)return null;
   const stackTable=dielectric?this.uniformStackForCommand(command):null;
   // Reuse a previously admitted full owner until the common resource quote
   // admits the compact replacement, instead of speculative allocation here.
   const useTable=this.owner?.valid&&this.owner.dielectric===dielectric&&this.owner.recordBytes===recordBytes&&this.owner.medium===medium&&!this.owner.uniformStack&&this.owner.capacity>=wanted?null:stackTable;
   const scratch=this.reservePrimary(wanted,allowSmaller,recordBytes,dielectric,medium,sourceHeight,zeroAlpha,useTable?.count??null,Boolean(this.owner?.compact&&zeroAlpha));
   if(!scratch||!this.owner!.publishPathArena(command,useTable))return null;
   this.owner!.observe(command);return scratch;
 }
 private reservePrimary(
   wanted: number,
   allowSmaller: boolean,
   recordBytes: number,
   dielectric: boolean,
   medium: boolean,
   sourceHeight:boolean,zeroAlpha:boolean,
   uniformTableCount:number|null,
   compact:boolean,
   reservation?: GpuVramGroupReservation
 ): SecondaryTransportScratch | null {
   if (this.closed || wanted < 1) {
     return null;
   }
   const compatible =
     this.owner?.recordBytes === recordBytes &&
     this.owner.dielectric === dielectric &&
     this.owner.medium === medium&&(!sourceHeight||this.owner.sourceHeight)&&(!this.owner.zeroAlphaOnly||zeroAlpha)&&this.owner.uniformStack===(uniformTableCount!==null)&&this.owner.stackTableCapacity>=(uniformTableCount??0)&&this.owner.compact===compact;
   if (!compatible || !this.owner || !this.owner.valid || this.owner.capacity < wanted) {
     // Do not cancel an in-flight same-profile creation for a moving demand upper bound.
     if(compatible&&this.owner?.valid&&!this.owner.exact.ready&&this.owner.exact.failure===null)return null;
     const heldSlice = reservation?.remainingFor("secondary-primary") ?? 0;
     const remaining =
       heldSlice +
       this.graphics.vram_governor.transportAvailableBytes -
       (reservation ? 0 : this.auxiliaryBytes(medium));
     const limits = this.graphics.device.limits;
     const maxBinding = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
     const largestRow = Math.max(recordBytes, giForwardPathBytes(dielectric, medium,uniformTableCount!==null));
     const capacity = admittedBatch(
       wanted,
       (count) =>
         count * largestRow <= maxBinding &&
         giForwardPathArenaBytes(count,dielectric,medium,uniformTableCount!==null,uniformTableCount??0)<=maxBinding &&
         (compact?giCompactFactArenaLayout(count,limits.minStorageBufferOffsetAlignment??256).bytes:giSourceHeightHitBytes(count,sourceHeight)) <= maxBinding &&
         (compact?giCompactMaterialArenaLayout(count,recordBytes>GI_SECONDARY_MATERIAL_BYTES?count:0).bytes:count*recordBytes)<=maxBinding &&
         count <= limits.maxComputeWorkgroupsPerDimension * 32 &&
         sharedBytes(this.graphics.device,count, recordBytes, dielectric, medium,sourceHeight,zeroAlpha,uniformTableCount,compact) <= remaining
     );
     if (
       capacity >= (allowSmaller ? 1 : wanted) &&
       (!compatible || !this.owner || !this.owner.valid || capacity > this.owner.capacity)
     ) {
       const old = this.owner;
       this.owner = new ScratchOwner(
         this.graphics,
         capacity,
         recordBytes,
         dielectric,
         medium,
         sourceHeight,zeroAlpha,uniformTableCount,compact,
         reservation,old?.exact.ready??undefined
       );
       if (old) {
         this.trackRetire(old.retire());
       }
     }
   }
   if (
     !this.owner?.valid ||
     this.owner.recordBytes !== recordBytes ||
     this.owner.dielectric !== dielectric ||
     this.owner.medium !== medium || (sourceHeight&&!this.owner.sourceHeight)||(this.owner.zeroAlphaOnly&&!zeroAlpha)||this.owner.uniformStack!==(uniformTableCount!==null)||this.owner.stackTableCapacity<(uniformTableCount??0)||this.owner.compact!==compact||
     (!allowSmaller && this.owner.capacity < wanted)
   ) {
     return null;
   }
   return this.owner.scratch;
 }
 /** Source visibility scratch is separately lazy: direct-only receivers do
  * not allocate material or continuation buffers. One owner per View. */
 prepareLocal(
   query: GiSceneQuery,
   desired: number,
   strictStraight = false,
   reservation?: GpuVramGroupReservation
 ): GiDynamicLocalShadow | null {
   if (this.closed || desired < 1) {
     return null;
   }
   const key = giDynamicLocalProfileKey(giDynamicLocalProfile(query));
   const prior = this.localStates.get(strictStraight);
   const compatible = prior !== undefined && !prior.cancelled && prior.key === key;
   if (compatible && prior.capacity >= desired) {
     return prior.task.ready;
   }
   if(compatible&&!prior.task.ready&&prior.task.failure===null)return null;
   const governor = this.graphics.vram_governor;
   const heldSlice = reservation?.remainingFor("secondary-local") ?? 0;
   const remaining = heldSlice + governor.transportAvailableBytes;
   const device = this.graphics.device;
   const capacity = admittedBatch(
     desired,
     (count) => GiDynamicLocalShadow.allocationBytes(device, count) <= remaining
   );
   if (capacity < 1 || (compatible && capacity <= prior.capacity)) {
     return compatible ? prior.task.ready : null;
   }
   const localBytes = GiDynamicLocalShadow.allocationBytes(device, capacity);
   const entry: {
     key: string;
     capacity: number;
     task: Task<GiDynamicLocalShadow>;
     cancelled: boolean;
   } = {
     key,
     capacity,
     task: null as unknown as Task<GiDynamicLocalShadow>,
     cancelled: false
   };
   const createLocal = async (): Promise<GiDynamicLocalShadow> => {
     const created = await GiDynamicLocalShadow.create(
       device,
       capacity,
       query,
       this.graphics.resource_accounting,
       true,
       strictStraight
     );
     if (entry.cancelled || this.closed) {
       this.trackRetire(created.retire());
     }
     return created;
   };
   const warm=compatible&&prior.task.ready?.valid?prior.task.ready.cloneCapacity(capacity,this.graphics.resource_accounting):null;
   if(warm){reservation?.commitSync("secondary-local",localBytes);entry.task=readyTask(warm);}
   else entry.task = compile(
     reservation && heldSlice > 0
       ? reservation.claim("secondary-local", localBytes, createLocal)
       : governor.createTransportOwner(localBytes, createLocal)
   );
   this.localStates.set(strictStraight, entry);
   // Retire only after the replacement has been created from the current
   // profile (or a different genuinely incompatible profile is required).
   if(prior){prior.cancelled=true;this.trackRetire(prior.task.promise.then(v=>v.retire(),()=>undefined));}
   return entry.cancelled || !entry.task.ready?.valid ? null : entry.task.ready;
 }
 resolveGrid(command:GPUCommandContext,lights:GPULightCollection,referenceCamera:readonly [number,number,number],borrowed:GiLightGridResources|null,materials?:GiSceneMaterials,required=true):GiLightGridResources|null{
   if(borrowed?.publicationRevision===lights.publicationRevision)return borrowed;
   if (!required || this.auxiliaryBytes(false) > this.graphics.vram_governor.transportAvailableBytes) return null;
   const aux=this.aux??(this.aux=new AuxiliaryOwner(this.graphics));aux.observe(command);
   const same=aux.gridPublication;
   if(same?.command===command){
     // Never mutate a source table referenced by already encoded work in this
     // same command. A later missing->complete source coverage transition
     // waits for the next publication, rather than aliasing GPU queue writes.
     if(same.revision!==lights.publicationRevision||(materials!==undefined&&same.materials!==materials))return null;
     return same.resources;
   }
   aux.grid??=new GiLightGrid(this.graphics.device,this.graphics.resource_accounting);aux.grid.sync(lights,referenceCamera,materials?.lease.sources);
   const resources=aux.grid.resources;aux.gridPublication={command,revision:lights.publicationRevision,materials,resources};
   const release=()=>{if(aux.gridPublication?.command===command)aux.gridPublication=null;};command.onFinished.addOne(release);command.onAborted.addOne(release);return resources;
 }
 /** Resolve exactly the same current source/grid/cache profile that encode
  * uses, before its callers issue expensive primary world/material work. */
 private currentProfile(command:GPUCommandContext,input:SecondaryTransportProfileInput,compact=this.owner?.compact===true){
   const device=this.graphics.device;
   const grid=this.resolveGrid(command,input.lights,input.referenceCamera,input.lightGrid,input.materials,(input.directEnvironment??(input.physical!==null))||(input.lights.source?.elements.length??0)>0);
   const physical=input.physical,medium=input.mediumEnabled===true||input.fog?.enabled===true;
   // The current chart has no qualified participating-medium continuation.
   // Its inactive bank must not be written/read for every actual gas path.
   const lightingField=input.lightingField&&input.lightingField.commandId===command.id&&input.lightingField.lease===input.worldQuery.epochs.leaseSerial&&captureSceneFieldCandidate()&&device.limits.maxStorageBuffersPerShaderStage>=(grid?10:8)?input.lightingField:null;
   const visibleLighting=input.visibleLighting&&input.visibleLighting.lighting.commandId===command.id&&
     captureSceneFieldCandidate()&&device.limits.maxStorageBuffersPerShaderStage>=(grid?11:9)&&
     input.visibleLighting.viewProjection.length===16&&input.visibleLighting.inverseViewProjection.length===16?input.visibleLighting:null;
   const sceneField=lightingField!==null||visibleLighting!==null;
   // The current scene field replaces the complete wide ordinary response;
   // the old strict chart/cache is retained solely for independent controls.
   const cache=!sceneField&&!compact&&!medium&&device.limits.maxStorageBuffersPerShaderStage>=(grid?16:14)?input.cache:null;
   const stageArgs=[physical!==null,cache!==null,grid!==null,physical?.clouds!=null,input.materials.secondaryExtended,input.materials.secondaryDielectric,medium] as const;
   const baseTask=prepare(device,...stageArgs,false,compact,compact,sceneField,visibleLighting!==null);
   const candidate=!sceneField&&input.requestOpticalConnection===true&&input.materials.secondaryDielectric&&!medium?prepare(device,...stageArgs,true,false,false):null;
   const connectionReady=candidate?.ready!=null;
   // Separate capture-only PSOs; normal rendering never waits on or pays
   // their extra register/control flow. Even an unavailable candidate
   // falls back to the original valid physical solver.
   // Only the new independent *complete physical* source observations may
   // reconstruct a compact ordinary outgoing. The observer/strict source
   // consumers explicitly disable it; the former mixed-cache RR predictor
   // has no production dispatch or persistent owner.
   // Compile asynchronously during the exact startup, but never admit a provisional
   // response to startup or required consumers. This removes a warmup-only gate.
   const {chartCache,chartTask}=resolveCurrentPhysicalChartProfile(device,input,compact&&!sceneField,input.materials.secondaryDielectric,medium);
   return {grid,cache,lightingField,visibleLighting,sceneField,task:connectionReady?candidate!:baseTask,connectionReady,chartCache,chartTask};
 }
 prepareCurrentProfile(command:GPUCommandContext,input:SecondaryTransportProfileInput):SecondaryTransportProfileReadiness|null{
   if(this.closed||command.closed||input.worldQuery.command!==command||!input.worldQuery.ready||!input.worldQuery.epochsConsistent||
     input.worldQuery.query!==input.query||input.worldQuery.fullMaterials?.materials!==input.materials||!input.materials.valid||!input.materials.secondaryExact)return null;
   const {task}=this.currentProfile(command,input);
   return {ready:task.ready!==null,promise:task.promise,failure:task.failure};
 }
 /** Ensure the shared per-command solid medium bounds buffer is published so
  * certified reflection spawn and secondary medium init share one upload. */
 ensureMediumBounds(
   command: GPUCommandContext,
   source: SecondaryMediumBounds | undefined,
   lease: number,
   query?: GiSceneQuery
 ): Readonly<{ buffer: GPUBuffer; size: number }> | null {
   if (this.closed || command.closed) {
     return null;
   }
   const published = this.publishBounds(command, source, lease, query);
   if (!published) {
     return null;
   }
   if (published.allocated || published.uploaded) {
     if (this.pendingBoundsReceipt?.commandId === command.id) {
       this.pendingBoundsReceipt.allocations += Number(published.allocated);
       this.pendingBoundsReceipt.uploads += Number(published.uploaded);
     } else {
       this.pendingBoundsReceipt = {
         commandId: command.id,
         allocations: Number(published.allocated),
         uploads: Number(published.uploaded)
       };
       command.onAborted.addOne(() => {
         if (this.pendingBoundsReceipt?.commandId === command.id) {
           this.pendingBoundsReceipt = null;
         }
       });
     }
   }
   return Object.freeze({ buffer: published.buffer, size: published.size });
 }

 private publishBounds(command:GPUCommandContext,source:SecondaryMediumBounds|undefined,lease:number,query?:GiSceneQuery):BoundsPublication|null{
   const previous=this.boundsPublication;
   const wantCerts = source?.complete === true && query !== undefined;
   if(previous?.command===command&&previous.lease===lease&&previous.source===source&&(!wantCerts||previous.withCerts)&&this.boundsOwner?.valid){
     return {...previous,allocated:false,uploaded:false};
   }
   const boxes=source?.boxes??[];
   type BoundsCertEntry =
     | {
         readonly s: NonNullable<SecondaryMediumBounds["uniformSolids"]>[number];
         readonly kind: "certified";
         readonly proof: import("./SecondaryPackedSolidCertificate.js").PackedSolidCertificate;
       }
     | {
         readonly s: NonNullable<SecondaryMediumBounds["uniformSolids"]>[number];
         readonly kind: "invalid-topology" | "pending-topology";
         readonly proof: null;
       };
   let hasInFlightTopologyReadback = false;
   const certs: BoundsCertEntry[] =
     source?.complete && query
       ? (source.uniformSolids ?? []).flatMap<BoundsCertEntry>((s) => {
           const status = query.packedSolidCertificateStatus(command, s);
           if (status.status === "certified") {
             return [{ s, kind: "certified", proof: status.certificate }];
           }
           if (status.status === "invalid-topology") {
             return [{ s, kind: "invalid-topology", proof: null }];
           }
           if (status.status === "pending") {
             if (status.reason === "asynchronous solid shell topology readback in flight") {
               hasInFlightTopologyReadback = true;
             }
             return [{ s, kind: "pending-topology", proof: null }];
           }
           return [];
         })
       : [];
   if (hasInFlightTopologyReadback) {
     return null;
   }
   const compVec4Count = (proof: { readonly triangles: number; readonly componentCount?: number; readonly sourcePrimComponentIds?: Uint8Array } | null): number => {
     if (!proof) {
       return 0;
     }
     const count = proof.componentCount ?? 1;
     return count > 1 && proof.sourcePrimComponentIds !== undefined ? Math.ceil(proof.triangles / 16) : 0;
   };
   let nextVolIdForNest = 1;
   const nestInputs: CertifiedSolidNestInput[] = [];
   for (const entry of certs) {
     if (entry.kind === "certified") {
       const compCount = entry.proof.componentCount ?? 1;
       nestInputs.push({
         volumeBaseId: nextVolIdForNest,
         componentCount: compCount,
         allConvex: entry.proof.allConvex === true,
         components: entry.proof.components,
         localTriangles: entry.proof.localTriangles,
         triangleComponentIds: entry.proof.triangleComponentIds,
         affine: entry.s.affine,
         mirror: entry.s.mirror,
         worldBox: boxes[entry.s.boxIndex]
       });
       nextVolIdForNest += compCount;
     }
   }
   const nestedPairs = wantCerts ? computeCertifiedNestedVolumePairs(nestInputs) : [];
   const nestTableVec4s = wantCerts ? 1 + Math.ceil(nestedPairs.length / 2) : 0;
   const size =
     16 +
     boxes.length * 32 +
     certs.reduce(
       (bytes, x) =>
         bytes +
         (GI_MEDIUM_CERT_HEADER_VEC4S + (x.proof ? (x.proof.clusters ?? x.proof.ranges).length : 0) + compVec4Count(x.proof)) * 16,
       0
     ) +
     nestTableVec4s * 16;
   if(!Number.isSafeInteger(size)||size>this.graphics.device.limits.maxStorageBufferBindingSize)return null;
   let allocated = false;
   if (!this.boundsOwner?.valid || this.boundsOwner.capacityBytes < size) {
     const prior = this.boundsOwner;
     const { evaluation, reservation } = acquireResourceQuoteGroup(this.graphics.vram_governor, {
       items: [
         {
           ownerKey: "secondary-bounds",
           bytes: size,
           overlappingIncumbentBytes: prior?.valid ? prior.capacityBytes : 0
         },
         {
           ownerKey: "secondary-aux",
           bytes: this.auxiliaryBytes(this.owner?.medium === true)
         }
       ]
     });
     if (evaluation.status !== "ready" || reservation === null) {
       return null;
     }
     try {
       this.boundsOwner = new MediumBoundsOwner(this.graphics, size);
       reservation.commitSync("secondary-bounds", size);
       allocated = true;
       if (prior) {
         this.trackRetire(prior.retire());
       }
     } finally {
       reservation.releaseAll();
     }
   }
   const owner=this.boundsOwner;owner.observe(command);
   const data=new Float32Array(size/4),ints=new Uint32Array(data.buffer),bytesView=new Uint8Array(data.buffer);
   const finite=boxes.every(b=>b.min.every((v,j)=>Number.isFinite(v)&&Number.isFinite(b.max[j])&&v<=b.max[j]!&&Math.abs(v)<=3.402823466e38&&Math.abs(b.max[j]!)<=3.402823466e38));
   ints[0]=boxes.length;ints[1]=Number(source?.complete===true&&finite);ints[2]=lease;ints[3]=certs.length;
   if(finite)for(let j=0;j<boxes.length;j++){const b=boxes[j]!;data.set(b.min,4+j*8);data.set(b.max,8+j*8);}
   let at=4+boxes.length*8;
   // Strictly non-zero certified volume IDs (>= 1); disjoint components within
   // one instance receive consecutive distinct IDs [volumeBaseId .. +count-1].
   let nextVolumeId = 1;
   for (const entry of certs) {
     const { s, kind, proof } = entry;
     if (kind !== "certified" || !proof) {
       const flag =
         kind === "pending-topology"
           ? GI_MEDIUM_CERT_FLAG_PENDING_TOPOLOGY
           : GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY;
       ints.set([s.ordinal, s.material, s.product, s.generation, s.reference, 0, 0, s.boxIndex], at);
       data.set(s.optics, at + 8);
       ints.set([0, 0, flag, 0], at + 12);
       at += GI_MEDIUM_CERT_HEADER_VEC4S * 4;
       continue;
     }
     const componentCount = proof.componentCount ?? 1;
     const compVec4s = compVec4Count(proof);
     const certFlags =
       (proof.allConvex === true ? GI_MEDIUM_CERT_FLAG_ALL_CONVEX : 0) |
       (compVec4s > 0 ? GI_MEDIUM_CERT_FLAG_HAS_COMPONENT_TABLE : 0);
     const volumeBaseId = nextVolumeId;
     nextVolumeId += componentCount;
     const clusterRanges = proof.clusters !== undefined
       ? proof.clusters.map((c) => [c.cluster, c.count] as const)
       : proof.ranges.map((r) => [r.first, r.count] as const);
     ints.set([s.ordinal, s.material, s.product, s.generation, s.reference, clusterRanges.length, proof.triangles, s.boxIndex], at);
     data.set(s.optics, at + 8);
     ints.set([volumeBaseId, componentCount, certFlags, compVec4s], at + 12);
     at += GI_MEDIUM_CERT_HEADER_VEC4S * 4;
     for (const [cluster, count] of clusterRanges) {
       ints.set([cluster, count, 0, 0], at);
       at += 4;
     }
     if (compVec4s > 0 && proof.sourcePrimComponentIds) {
       bytesView.set(proof.sourcePrimComponentIds, at * 4);
       at += compVec4s * 4;
     }
   }
   if (nestTableVec4s > 0) {
     ints.set([GI_MEDIUM_NEST_TABLE_MAGIC, nestedPairs.length, 0, 0], at);
     at += 4;
     for (let p = 0; p < nestedPairs.length; p++) {
       const pair = nestedPairs[p]!;
       const wordBase = at + (p >> 1) * 4 + (p & 1) * 2;
       ints[wordBase] = pair[0];
       ints[wordBase + 1] = pair[1];
     }
   }
   const stage=command.allocateStagingSlice(data,4,65536);command.copyBufferToBuffer(stage.buffer,stage.offset,owner.buffer,0,size);
   const publication={command,lease,source,withCerts:wantCerts,buffer:owner.buffer,size,allocated,uploaded:true};this.boundsPublication=publication;
   if(previous?.command!==command){const release=()=>{if(this.boundsPublication?.command===command)this.boundsPublication=null;};command.onFinished.addOne(release);command.onAborted.addOne(release);}
   return publication;
 }
 private static taskStateRank(state: SecondaryTaskState): number {
   switch (state) {
     case SECONDARY_TASK_STATE.INVALID_INPUT:
       return 8;
     case SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY:
       return 7;
     case SECONDARY_TASK_STATE.CANCELLED_STALE:
       return 6;
     case SECONDARY_TASK_STATE.WAIT_BUDGET:
       return 5;
     case SECONDARY_TASK_STATE.WAIT_DEPENDENCY:
       return 4;
     case SECONDARY_TASK_STATE.QUEUED_REPLAY:
     case SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION:
       return 3;
     case SECONDARY_TASK_STATE.RUNNABLE:
       return 2;
     case SECONDARY_TASK_STATE.CPU_ENCODED:
       return 1;
     case SECONDARY_TASK_STATE.COMPLETE:
       return 0;
   }
 }

 private static terminalQualificationRank(qual: SecondarySampleQualification): number {
   switch (qual) {
     case SECONDARY_SAMPLE_QUALIFICATION.QUALIFIED_APPROX:
       return 3;
     case SECONDARY_SAMPLE_QUALIFICATION.RR_TERMINATED:
       return 2;
     case SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE:
       return 1;
     case SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO:
       return 0;
     default:
       return 0;
   }
 }

 private static zeroRequestClosure(): SecondaryRequestClosureCheck {
   return verifySecondaryRequestClosure({
     requested: 0,
     exactComplete: 0,
     knownZero: 0,
     rrTerminated: 0,
     qualifiedApprox: 0,
     partial: 0,
     cpuEncodedUnverified: 0,
     waitDependency: 0,
     waitBudget: 0,
     inCommandContinuation: 0,
     queuedReplay: 0,
     unsupported: 0,
     invalid: 0,
     cancelledStale: 0
   });
 }

 private aggregateDomainBatches(
   domain: SecondaryTransportDomain,
   commandId: number,
   batches: ReadonlyMap<string, SecondaryDomainTaskReceipt>
 ): SecondaryDomainTaskReceipt {
   const entries = [...batches.values()];
   if (entries.length === 1) {
     return entries[0]!;
   }
   let resolvedState: SecondaryTaskState = SECONDARY_TASK_STATE.COMPLETE;
   let bestTerminalQual: SecondarySampleQualification = SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO;
   let reason: string | null = null;
   let requestedSum = 0;
   let cpuEncodedSum = 0;
   let admittedSum = 0;
   let wavesSum = 0;
   let hasIndirectUnread = false;
   let hasNotEncoded = false;
   let hasGpuVerified = false;
   let allGpuCountsAvailable = true;
   let gpuActualSum = 0;
   let gpuCompletedSum = 0;
   let gpuPendingSum = 0;
   let gpuContinuationSum = 0;
   let mergedClosure: SecondaryRequestClosureCheck | null = null;

   for (let i = 0; i < entries.length; i++) {
     const item = entries[i]!;
     const itemRank = SecondaryTransport.taskStateRank(item.taskState);
     const curRank = SecondaryTransport.taskStateRank(resolvedState);
     if (i === 0 || itemRank > curRank) {
       resolvedState = item.taskState;
       if (item.reason !== null) {
         reason = item.reason;
       }
     } else if (reason === null && itemRank === curRank && item.reason !== null) {
       reason = item.reason;
     }
     if (
       item.taskState === SECONDARY_TASK_STATE.COMPLETE &&
       SecondaryTransport.terminalQualificationRank(item.sampleQualification) >
         SecondaryTransport.terminalQualificationRank(bestTerminalQual)
     ) {
       bestTerminalQual = item.sampleQualification;
     }
     requestedSum += item.requestedCount;
     cpuEncodedSum += item.cpuEncodedCount;
     admittedSum += item.admittedCount;
     wavesSum += item.encodedWaves;
     if (item.gpuWorkState === "gpu-indirect-unread") {
       hasIndirectUnread = true;
     } else if (item.gpuWorkState === "not-encoded") {
       hasNotEncoded = true;
     } else if (item.gpuWorkState === "gpu-verified") {
       hasGpuVerified = true;
     }
     const isZeroWorkBatch =
       item.gpuWorkState === "known-zero" && (item.requestedCount ?? 0) === 0;
     if (
       item.gpuWorkState === "gpu-verified" &&
       Number.isSafeInteger(item.gpuActualWorkCount) &&
       Number.isSafeInteger(item.gpuCompletedCount) &&
       Number.isSafeInteger(item.gpuPendingCount) &&
       Number.isSafeInteger(item.gpuContinuationCount)
     ) {
       gpuActualSum += item.gpuActualWorkCount!;
       gpuCompletedSum += item.gpuCompletedCount!;
       gpuPendingSum += item.gpuPendingCount!;
       gpuContinuationSum += item.gpuContinuationCount!;
     } else if (
       item.gpuWorkState === "known-zero" &&
       (isZeroWorkBatch ||
         (Number.isSafeInteger(item.gpuActualWorkCount) &&
           Number.isSafeInteger(item.gpuCompletedCount) &&
           Number.isSafeInteger(item.gpuPendingCount) &&
           Number.isSafeInteger(item.gpuContinuationCount)))
     ) {
       gpuActualSum += item.gpuActualWorkCount ?? 0;
       gpuCompletedSum += item.gpuCompletedCount ?? 0;
       gpuPendingSum += item.gpuPendingCount ?? 0;
       gpuContinuationSum += item.gpuContinuationCount ?? 0;
     } else {
       allGpuCountsAvailable = false;
     }
     const itemClosure =
       item.closure ??
       (item.requestedCount === 0 ? SecondaryTransport.zeroRequestClosure() : null);
     mergedClosure =
       i === 0 ? itemClosure : mergeSecondaryRequestClosures(mergedClosure, itemClosure);
   }

   const resolvedQual =
     resolvedState === SECONDARY_TASK_STATE.COMPLETE
       ? qualificationForSecondaryTaskState(resolvedState, bestTerminalQual)
       : qualificationForSecondaryTaskState(resolvedState);
   const gpuWorkState: SecondaryGpuWorkState = hasIndirectUnread
     ? "gpu-indirect-unread"
     : hasNotEncoded
       ? "not-encoded"
       : hasGpuVerified
         ? "gpu-verified"
         : "known-zero";

   return Object.freeze({
     domain,
     commandId,
     taskState: resolvedState,
     sampleQualification: resolvedQual,
     requestedCount: requestedSum,
     cpuEncodedCount: cpuEncodedSum,
     admittedCount: admittedSum,
     gpuWorkState,
     gpuActualWorkCount: allGpuCountsAvailable ? gpuActualSum : null,
     gpuCompletedCount: allGpuCountsAvailable ? gpuCompletedSum : null,
     gpuPendingCount: allGpuCountsAvailable ? gpuPendingSum : null,
     gpuContinuationCount: allGpuCountsAvailable ? gpuContinuationSum : null,
     encodedWaves: wavesSum,
     reason: resolvedState === SECONDARY_TASK_STATE.COMPLETE ? null : reason,
     closure: mergedClosure
   });
 }

 private ensureCommandDomainBatches(
   command: GPUCommandContext,
   domain: SecondaryTransportDomain
 ): Map<string, SecondaryDomainTaskReceipt> {
   let byDomain = this.commandDomainBatches.get(command.id);
   if (!byDomain) {
     if (this.commandDomainBatches.size >= 8) {
       const oldestKey = this.commandDomainBatches.keys().next().value;
       if (oldestKey !== undefined) {
         this.commandDomainBatches.delete(oldestKey);
       }
     }
     byDomain = new Map();
     this.commandDomainBatches.set(command.id, byDomain);
     command.onAborted.addOne(() => {
       this.commandDomainBatches.delete(command.id);
     });
   }
   let batches = byDomain.get(domain);
   if (!batches) {
     batches = new Map();
     byDomain.set(domain, batches);
   }
   return batches;
 }

 recordDomainTaskReceipt(
   command: GPUCommandContext,
   receipt: SecondaryDomainTaskReceipt,
   batchKey?: string
 ): void {
   const check = validateSecondaryTaskSamplePair(receipt.taskState, receipt.sampleQualification);
   if (!check.valid) {
     throw new RangeError(check.reason ?? "Invalid secondary transport task/sample qualification pair");
   }
   const batches = this.ensureCommandDomainBatches(command, receipt.domain);
   const resolvedKey = batchKey ?? `batch:${++this.domainBatchSerial}`;
   batches.set(resolvedKey, Object.freeze({ ...receipt }));
   const frozen = this.aggregateDomainBatches(receipt.domain, command.id, batches);
   this.lastDomainReceipts.set(frozen.domain, frozen);
   for (const listener of this.domainReceiptListeners) {
     listener(frozen);
   }
   command.onAborted.addOne(() => {
     if (this.lastDomainReceipts.get(frozen.domain)?.commandId === command.id) {
       this.lastDomainReceipts.delete(frozen.domain);
     }
   });
 }

 /** Upgrades a CPU-encoded or in-command continuation domain receipt using an
  * actual post-fence GPU qualification result (reusing existing GPU counters,
  * zero extra steady-state readback). Never substitutes CPU requested capacity
  * when real GPU work/completion counts are missing. */
 resolveDomainGpuQualification(
   command: GPUCommandContext,
   domain: SecondaryTransportDomain,
   qualified: boolean,
   details?: Readonly<{
     batchKey?: string;
     gpuActualWorkCount?: number;
     gpuCompletedCount?: number;
     gpuPendingCount?: number;
     gpuContinuationCount?: number;
     terminalQualification?: SecondarySampleQualification;
     reason?: string | null;
   }>
 ): SecondaryDomainTaskReceipt | null {
   const current = this.lastDomainReceipts.get(domain);
   if (!current || current.commandId !== command.id) {
     return null;
   }
   const batches = this.ensureCommandDomainBatches(command, domain);
   if (batches.size === 0) {
     batches.set("batch:0", current);
   }
   let targetKey: string | undefined =
     details?.batchKey !== undefined && batches.has(details.batchKey)
       ? details.batchKey
       : undefined;
   if (targetKey === undefined) {
     for (const [key, item] of batches.entries()) {
       if (item.gpuWorkState !== "gpu-verified") {
         targetKey = key;
         break;
       }
     }
     targetKey ??= [...batches.keys()].at(-1);
   }
   if (targetKey === undefined) {
     return current;
   }
   const target = batches.get(targetKey)!;
   if (
     target.taskState === SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY ||
     target.taskState === SECONDARY_TASK_STATE.INVALID_INPUT ||
     target.taskState === SECONDARY_TASK_STATE.CANCELLED_STALE
   ) {
     return this.lastDomainReceipts.get(domain) ?? current;
   }

   const hasVerifiedGpuCounts =
     details !== undefined &&
     Number.isSafeInteger(details.gpuActualWorkCount) &&
     details.gpuActualWorkCount! >= 0 &&
     Number.isSafeInteger(details.gpuCompletedCount) &&
     details.gpuCompletedCount! >= 0;

   let updatedBatch: SecondaryDomainTaskReceipt;
   if (!hasVerifiedGpuCounts) {
     const fallbackRequested = Math.max(0, target.requestedCount);
     const fallbackEncoded = Math.max(0, Math.min(fallbackRequested, target.cpuEncodedCount));
     const fallbackUnencoded = Math.max(0, fallbackRequested - fallbackEncoded);
     updatedBatch = Object.freeze({
       ...target,
       taskState: SECONDARY_TASK_STATE.WAIT_DEPENDENCY,
       sampleQualification: SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,
       gpuWorkState: target.cpuEncodedCount > 0 ? "gpu-indirect-unread" : "not-encoded",
       gpuActualWorkCount: null,
       gpuCompletedCount: null,
       gpuPendingCount: null,
       gpuContinuationCount: null,
       reason:
         details?.reason ??
         target.reason ??
         "missing verified GPU actual work and completion counts",
       closure: verifySecondaryRequestClosure({
         requested: fallbackRequested,
         exactComplete: 0,
         knownZero: 0,
         rrTerminated: 0,
         qualifiedApprox: 0,
         partial: 0,
         cpuEncodedUnverified: fallbackEncoded,
         waitDependency: fallbackUnencoded,
         waitBudget: 0,
         inCommandContinuation: 0,
         queuedReplay: 0,
         unsupported: 0,
         invalid: 0,
         cancelledStale: 0
       })
     });
   } else {
     const rawActual = details!.gpuActualWorkCount!;
     const rawCompleted = details!.gpuCompletedCount!;
     const rawContinuation =
       details!.gpuContinuationCount !== undefined &&
       Number.isSafeInteger(details!.gpuContinuationCount) &&
       details!.gpuContinuationCount >= 0
         ? details!.gpuContinuationCount
         : 0;
     const clampedCompleted = Math.min(rawActual, Math.max(0, rawCompleted));
     const clampedContinuation = Math.min(
       Math.max(0, rawActual - clampedCompleted),
       rawContinuation
     );
     const inferredPending = Math.max(0, rawActual - clampedCompleted - clampedContinuation);
     const remainingPending =
       details!.gpuPendingCount !== undefined &&
       Number.isSafeInteger(details!.gpuPendingCount) &&
       details!.gpuPendingCount >= 0
         ? Math.max(inferredPending, details!.gpuPendingCount)
         : inferredPending;
     const effectiveRequested = Math.max(
       rawActual,
       clampedCompleted + clampedContinuation + remainingPending
     );
     const effectiveQualified =
       qualified &&
       remainingPending === 0 &&
       clampedContinuation === 0 &&
       clampedCompleted === effectiveRequested;
     const nextState: SecondaryTaskState = effectiveQualified
       ? SECONDARY_TASK_STATE.COMPLETE
       : remainingPending === 0 && clampedContinuation > 0
         ? SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION
         : SECONDARY_TASK_STATE.WAIT_DEPENDENCY;
     const terminalQual =
       details?.terminalQualification ??
       (effectiveRequested === 0
         ? SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO
         : SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE);
     const nextQualification = qualificationForSecondaryTaskState(nextState, terminalQual);
     const closure = verifySecondaryRequestClosure({
       requested: effectiveRequested,
       exactComplete:
         effectiveQualified && nextQualification === SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE
           ? effectiveRequested
           : 0,
       knownZero:
         effectiveQualified && nextQualification === SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO
           ? effectiveRequested
           : 0,
       rrTerminated:
         effectiveQualified && nextQualification === SECONDARY_SAMPLE_QUALIFICATION.RR_TERMINATED
           ? effectiveRequested
           : 0,
       qualifiedApprox:
         effectiveQualified && nextQualification === SECONDARY_SAMPLE_QUALIFICATION.QUALIFIED_APPROX
           ? effectiveRequested
           : 0,
       partial: effectiveQualified ? 0 : clampedCompleted,
       cpuEncodedUnverified: 0,
       waitDependency: effectiveQualified ? 0 : remainingPending,
       waitBudget: 0,
       inCommandContinuation: effectiveQualified ? 0 : clampedContinuation,
       queuedReplay: 0,
       unsupported: 0,
       invalid: 0,
       cancelledStale: 0
     });
     updatedBatch = Object.freeze({
       ...target,
       taskState: nextState,
       sampleQualification: nextQualification,
       requestedCount: effectiveRequested,
       gpuWorkState: "gpu-verified",
       gpuActualWorkCount: effectiveRequested,
       gpuCompletedCount: clampedCompleted,
       gpuPendingCount: remainingPending,
       gpuContinuationCount: clampedContinuation,
       reason: effectiveQualified
         ? null
         : (details?.reason ??
            target.reason ??
            (clampedContinuation > 0 && remainingPending === 0
              ? "gpu continuation rays survived current service wave envelope"
              : "gpu pending count non-zero")),
       closure
     });
   }

   batches.set(targetKey, updatedBatch);
   const aggregated = this.aggregateDomainBatches(domain, command.id, batches);
   this.lastDomainReceipts.set(domain, aggregated);
   for (const listener of this.domainReceiptListeners) {
     listener(aggregated);
   }
   return aggregated;
 }

 encode(command:GPUCommandContext,input:SecondaryTransportInput,borrowed?:SecondaryTransportScratch):SecondaryTransportEncoding{
   const serial=++this.continuationSerial;
   const qualificationForState = (state: SecondaryTaskState): SecondarySampleQualification =>
     qualificationForSecondaryTaskState(state);
   const emitDomainReceipt = (
     taskState: SecondaryTaskState,
     sampleQualification: SecondarySampleQualification,
     cpuEncodedCount: number,
     encodedWaves: number,
     reason: string | null
   ): void => {
     if (!input.domain) {
       return;
     }
     const requestedCount = Math.max(0, Number.isSafeInteger(input.count) ? input.count : 0);
     const unAdmitted = Math.max(0, requestedCount - cpuEncodedCount);
     const closure =
       requestedCount > 0
         ? verifySecondaryRequestClosure({
             requested: requestedCount,
             exactComplete:
               taskState === SECONDARY_TASK_STATE.COMPLETE ? cpuEncodedCount : 0,
             knownZero: 0,
             rrTerminated: 0,
             qualifiedApprox: 0,
             partial: 0,
             cpuEncodedUnverified:
               taskState === SECONDARY_TASK_STATE.CPU_ENCODED ? cpuEncodedCount : 0,
             waitDependency:
               taskState === SECONDARY_TASK_STATE.WAIT_DEPENDENCY
                 ? requestedCount
                 : 0,
             waitBudget:
               taskState === SECONDARY_TASK_STATE.WAIT_BUDGET
                 ? requestedCount
                 : (taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ||
                     taskState === SECONDARY_TASK_STATE.CPU_ENCODED ||
                     taskState === SECONDARY_TASK_STATE.COMPLETE)
                   ? unAdmitted
                   : 0,
             inCommandContinuation:
               taskState === SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION ? cpuEncodedCount : 0,
             queuedReplay:
               taskState === SECONDARY_TASK_STATE.QUEUED_REPLAY ? requestedCount : 0,
             unsupported:
               taskState === SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY ? requestedCount : 0,
             invalid:
               taskState === SECONDARY_TASK_STATE.INVALID_INPUT ? requestedCount : 0,
             cancelledStale:
               taskState === SECONDARY_TASK_STATE.CANCELLED_STALE ? requestedCount : 0
           })
         : null;
     this.recordDomainTaskReceipt(
       command,
       {
         domain: input.domain,
         commandId: command.id,
         taskState,
         sampleQualification,
         requestedCount,
         cpuEncodedCount,
         admittedCount: cpuEncodedCount,
         gpuWorkState: cpuEncodedCount > 0 ? "gpu-indirect-unread" : "not-encoded",
         gpuActualWorkCount: null,
         gpuCompletedCount: null,
         gpuPendingCount: null,
         gpuContinuationCount: null,
         encodedWaves,
         reason,
         closure
       },
       `encode:${serial}`
     );
   };
   const pending = (
     reason: string,
     outgoing: GPUBuffer | null = null,
     taskState: SecondaryTaskState = SECONDARY_TASK_STATE.WAIT_DEPENDENCY
   ): SecondaryTransportEncoding => {
     const sampleQualification = qualificationForState(taskState);
     emitDomainReceipt(taskState, sampleQualification, 0, 0, reason);
     return { outgoing, paths: null, encoded: false, reason, taskState, sampleQualification };
   };
   if (this.closed || command.closed || input.worldQuery.command !== command || !input.worldQuery.ready ||
       !input.worldQuery.epochsConsistent || input.worldQuery.query !== input.query || !input.query.valid ||
       input.worldQuery.fullMaterials?.materials !== input.materials || !input.materials.valid ||
       !input.materials.secondaryExact || input.count < 1) {
     const state = this.closed || command.closed
       ? SECONDARY_TASK_STATE.CANCELLED_STALE
       : input.count < 1
         ? SECONDARY_TASK_STATE.INVALID_INPUT
         : SECONDARY_TASK_STATE.WAIT_DEPENDENCY;
     return pending("current exact secondary source unavailable", null, state);
   }
   if(!input.query.standaloneTraceSupported){
     return pending("standalone exact trace profile unsupported on current query", null, SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY);
   }
   if(!input.query.standaloneTraceReady){
     // Inline-only world publication is not enough for actual multi-hit
     // continuation. Request once for this exact lease; do not convert the
     // uncompiled/incompatible path into a miss or repeatedly compile it.
     if(!this.requestedStandalone.has(input.query)){this.requestedStandalone.add(input.query);void input.query.ensureStandaloneTrace().catch(()=>undefined);}
     return pending("current standalone exact query pending", null, SECONDARY_TASK_STATE.WAIT_DEPENDENCY);
   }
   if(this.bindingCommand!==command){this.bindGroups.clear();this.bindingCommand=command;
     const release=()=>{if(this.bindingCommand===command){this.bindingCommand=null;this.bindGroups.clear();}};command.onFinished.addOne(release);command.onAborted.addOne(release);}
   const medium=input.mediumEnabled===true||input.fog?.enabled===true;const dielectric=input.materials.secondaryDielectric;const recordBytes=input.materials.secondaryRecordBytes;
   if(dielectric&&!input.query.solidSpawnTraceReady){void input.query.ensureSolidSpawnTrace().catch(()=>undefined);return pending("current exact solid boundary spawn query pending", null, SECONDARY_TASK_STATE.WAIT_DEPENDENCY);}
   const sourceHeight=input.materials.hasSourceHeight,zeroAlpha=input.query.hasQualifiedZeroAlphaGeometry(command)&&!captureAmortizationOff("revert.transport-exact-zero-alpha");
   if(dielectric&&input.mediumBounds)this.currentUniformStackTable(command,input.mediumBounds,input.query,input.worldQuery.epochs.leaseSerial);
   borrowed??=this.preparePrimary(command,input.count,false,recordBytes,dielectric,medium,sourceHeight,zeroAlpha)??undefined;
   if(!borrowed||borrowed.capacity<input.count||borrowed.recordBytes!==recordBytes||borrowed.dielectric!==dielectric||borrowed.medium!==medium||(sourceHeight&&!borrowed.sourceHeight)||(borrowed.zeroAlphaOnly&&!zeroAlpha))return pending("current secondary exact scratch pipeline pending", null, SECONDARY_TASK_STATE.WAIT_DEPENDENCY);
   if(borrowed.compactFacts&&(input.primaryHits!==borrowed.hits||input.primaryExactMaterials!==borrowed.exactMaterials))return pending("current compact primary facts/material ownership mismatch",null,SECONDARY_TASK_STATE.WAIT_DEPENDENCY);
   const s=borrowed;
   const exactBinding=(buffer:GPUBuffer):GPUBufferBinding=>s.compactMaterials?{buffer}:{buffer,size:input.count*recordBytes};
   let actualOutput=s.outgoing;
   let opticalSamples=false;let opticalConnection=false;let opticalAdaptiveGuide=false;
   if (this.auxiliaryBytes(medium) > this.graphics.vram_governor.transportAvailableBytes) {
     return pending("secondary binding and medium parameters exceed admission", null, SECONDARY_TASK_STATE.WAIT_BUDGET);
   }
   const aux=this.aux??(this.aux=new AuxiliaryOwner(this.graphics));aux.observe(command);
   const {grid,cache,lightingField,visibleLighting,sceneField,task,connectionReady,chartCache,chartTask}=this.currentProfile(command,input,s.compactFacts&&s.compactMaterials);
   const sourceCount=grid?.lightCount??(input.lights.source?.elements.length??0);
   const physical=input.physical;
   const environmentDirect=input.directEnvironment??(physical!==null);
   if(environmentDirect&&!physical)return pending("actual directional environment source unavailable",actualOutput);
   const directDemand=sourceCount>0||environmentDirect;
   const local=directDemand&&grid?this.prepareLocal(input.query,input.count,dielectric):null;
   const p=task.ready;
   if(!p)return pending("current common outgoing pipeline pending",actualOutput);
   if(p.events&&!s.events)return pending("typed event scratch unavailable",actualOutput);
   const events=p.events&&s.events?{pipelines:p.events,scratch:s.events}:null;
   const terminalEvents=events?.pipelines.terminalFrontier?events.scratch.terminal:null;
   if(events?.pipelines.terminalFrontier&&!terminalEvents)return pending("current actual terminal frontier arena unavailable",actualOutput);
   // Capture consumers read the prior frontier after seed; preserve those
   // actual diagnostic counters until the next partition instead.
   const fusedEventTail=events!==null&&input.diagnosticCensus===undefined&&input.diagnosticFirst===undefined&&!s.args.includes(input.primaryArgs);
   let activeGateIndex=0;
   const flags=Number(input.lights.hasPublishedAuthoredRectSources)|(Number(sourceCount>0)<<1)|(Number(environmentDirect)<<4)|(Number(input.visibilityEnabled)<<5)|(Number(medium)<<6)|(Number(medium&&input.applyPrimaryMedium===true)<<7)|(Number(input.primaryVacuumQualified===true)<<8)|(Number(input.primaryMedium!==undefined)<<9)|(Number(input.applyPrimaryMedium===true)<<10)|(Number(input.environmentSource==="none"||input.environmentSource==="authored")<<11)|(Number(dielectric&&!captureAmortizationOff("revert.transport-owner-first"))<<12)|(Number(input.allowProvisionalIncident===true)<<15)|(Number(input.diagnosticCensus!==undefined)<<31);
   const leaseSerial = input.worldQuery.epochs?.leaseSerial ?? 0;
   const writeWave=(value:number)=>{const u=command.allocateStagingSlice(new Uint32Array([input.frameIndex,input.count,leaseSerial,value]),4,65536);command.copyBufferToBuffer(u.buffer,u.offset,aux.wave,0,16);};
   let boundsReceipt:BoundsPublication|null=null;
   if(p.init){
     boundsReceipt=this.publishBounds(command,input.mediumBounds,leaseSerial,input.query);
     if(!boundsReceipt){command.clearBuffer(actualOutput,0,input.count*16);return pending("actual medium containment publication unavailable",actualOutput);}
   }
   const mediumOwner = medium ? (this.mediumOwner ?? (this.mediumOwner = new SecondaryMediumSegment(this.graphics))) : null;
   const buildMediumInput = (rays: GPUBuffer, hits: GPUBuffer, args: GPUBuffer, map: GPUBuffer | null) => ({
     rays,
     hits,
     paths: s.paths,
     deltaGrid:grid,
     deltaProfile:map===null?0:GI_DELTA_SOURCE_ENABLED|((sourceCount>0||grid)?GI_DELTA_SOURCE_GRID:0)|(environmentDirect?GI_DELTA_SOURCE_CELESTIAL:0)|
        (input.environmentSource!=="authored"&&input.environmentSource!=="none"&&!input.authoredEnvironment&&!physical?.clouds&&!physical?.ibl?.hasDynamicSkyContent?GI_DELTA_SOURCE_CLEAR_SKY:0),
     // Current event lane scratch has no live consumer before the partition.
     // Authored sky's real environment ABI proves Air disabled; shader rechecks.
     analyticDebt:input.environmentSource==="authored"?events?.scratch.lanes:undefined,
     map,compactHits:s.compactFacts,
     args,
     count: input.count,
     dielectric,
     primaryOrigins: input.primaryOrigins ?? s.zeroOrigins,
     primary: map === null,
     applyPrimaryMedium: input.applyPrimaryMedium === true,
     primaryCameraPresentation: input.primaryCameraPresentation === true,
     fog: input.fog!,
     physical: input.physical!,
     leaseSerial,
     frameIndex: input.frameIndex
   });
   if (medium) {
     if (!input.fog || !input.physical || !mediumOwner!.canEncode(command, buildMediumInput(input.primaryRays, input.primaryHits, input.primaryArgs, null))) {
       command.clearBuffer(actualOutput, 0, input.count * 16);
       return pending("actual medium segment pending", actualOutput);
     }
     mediumOwner!.prepareParams(command, input.fog, input.applyPrimaryMedium === true, leaseSerial, input.frameIndex);
   }
   const contMediumReady =
     !medium ||
     Boolean(
       input.fog &&
         input.physical &&
         mediumOwner!.canEncode(command, buildMediumInput(s.rays[0]!, s.hits, s.args[0]!, s.maps[0]!))
     );
   // Graph construction must not create a gas bind group on the ordinary
   // seed entry point: it consumes the already-qualified segment S/T, not
   // volume scattering resources. Complex/all seeds keep the real bindings.
   const seedMediumGroups=new Map<GPUComputePipeline,GPUBindGroup>();
   if(medium){
     for(const pipeline of [p.seed,p.continuedSeed]){
       const g=input.fog&&physical?mediumOwner?.directGroup(command,pipeline,input.fog,physical,1):null;
       if(!g){command.clearBuffer(actualOutput,0,input.count*16);return pending("actual secondary gas direction binding pending",actualOutput);}
       seedMediumGroups.set(pipeline,g);
     }
   }
   const mediumSegment = (
     rays: GPUBuffer,
     hits: GPUBuffer,
     args: GPUBuffer,
     map: GPUBuffer | null,
     sharedPass?: GPUComputePassEncoder
   ): boolean => {
     if (!medium) return true;
     if (!input.fog || !input.physical) return false;
     return mediumOwner!.encode(command, buildMediumInput(rays, hits, args, map), sharedPass, true);
   };
   const sourceGroups=(pipeline:GPUComputePipeline)=>{const dirs:GPUBindGroup[]=[];if(physical||medium)dirs.push(this.bindingGroup(pipeline,1,{entries:physical?[
     {binding:0,resource:{buffer:physical.parameters}},{binding:1,resource:physical.luts.views.transmittance},{binding:2,resource:physical.luts.sampler},
     ...(physical.clouds?[{binding:3,resource:{buffer:physical.clouds.parameters}},{binding:4,resource:physical.clouds.bsm}]:[])
   ]:[]}));if(medium){const group=input.fog&&physical?this.mediumOwner?.directGroup(command,pipeline,input.fog,physical):null;if(!group)return null;dirs.push(group);}return dirs;};
   type PreparedSourcePlan = {
     readonly result: GPUBuffer;
     readonly ready: boolean;
     readonly encode: ((pass: GPUComputePassEncoder) => void) | null;
   };
   const prepareSourcePlan = (
     rays: GPUBuffer,
     hits: GPUBuffer,
     exact: GPUBuffer,
     args: GPUBuffer,
     map: GPUBuffer | null
   ): PreparedSourcePlan => {
     if (!directDemand) {
       return { result: s.zeroDirect, ready: true, encode: null };
     }
     if (!local || local.capacity < input.count || !grid) {
       return { result: s.zeroDirect, ready: false, encode: null };
     }
     // A single physical NEE request stream is shared by mutually exclusive
     // classified event kernels. The exact visibility queue is resolved once.
     const buildGenerator=(pipeline:GPUComputePipeline,typedArgs:GPUBuffer|null,ordinary:boolean)=>{
       const extra=sourceGroups(pipeline);if(!extra)return null;
       return {
         dispatch:typedArgs??args,dispatchOffset:16,generate:pipeline,
         entries:(requests:GPUBuffer,results:GPUBuffer,localArgs:GPUBuffer):GPUBindGroupEntry[]=>[
           ...(!map&&!typedArgs?[{binding:0,resource:{buffer:args,size:16}}]:[]),
           {binding:1,resource:{buffer:aux.wave}},
           {binding:2,resource:{buffer:rays}},
           {binding:3,resource:{buffer:requests}},
           {binding:4,resource:{buffer:results}},
           {binding:5,resource:{buffer:localArgs}},
           {binding:6,resource:{buffer:grid!.uniform}},
           {binding:7,resource:{buffer:grid!.records}},
           {binding:8,resource:{buffer:grid!.gridData}},
           {binding:9,resource:{buffer:hits}},
           {binding:10,resource:exactBinding(exact)},
           {binding:11,resource:{buffer:s.paths}},
           ...(typedArgs&&events?[{binding:12,resource:{buffer:events.scratch.lanes}},{binding:13,resource:{buffer:typedArgs,size:16}}]:map?[{binding:12,resource:{buffer:map}},{binding:13,resource:{buffer:args,size:16}}]:[]),
           ...(dielectric&&!ordinary&&boundsReceipt?[{binding:14,resource:{buffer:boundsReceipt.buffer,size:boundsReceipt.size}}]:[])
         ],
         ...(extra.length?{extraGroups:()=>extra}:{})
       };
     };
     const generator=map?p.continuedDirect:p.direct;
     const complex=buildGenerator(generator,events?.scratch.complexArgs??null,false);
     const ordinary=events?buildGenerator(map?events.pipelines.ordinary.continuedDirect:events.pipelines.ordinary.direct,events.scratch.ordinaryArgs,true):null;
     if(!complex||(events&&!ordinary))return {result:s.zeroDirect,ready:false,encode:null};
     const plan=local.prepareCustom(command,{query:input.query,capacity:input.count,countResetByFrontier:events!==null,...(ordinary??complex),...(ordinary?{additionalGenerators:[complex]}:{})});
     if (!plan) {
       return { result: s.zeroDirect, ready: false, encode: null };
     }
     return { result: plan.results, ready: true, encode: plan.encode };
   };
   const initialPlan = prepareSourcePlan(
     input.primaryRays,
     input.primaryHits,
     input.primaryExactMaterials,
     input.primaryArgs,
     null
   );
   // Reconstruction is subordinate to real current transport admission.
   // All required primary/medium/local resources have been prepared BEFORE
   // the optional optical output is charged. No guide allocation may
   // turn an otherwise feasible physical path into a capacity wait.
   if(input.primaryCameraPresentation===true&&dielectric&&input.requestOpticalSamples===true&&initialPlan.ready&&contMediumReady){
     const wantAdaptive=input.requestOpticalAdaptiveGuide===true;
     const wantConnection=!wantAdaptive&&input.requestOpticalConnection===true&&!medium&&connectionReady;
     let guide=this.prepareOpticalSamples(command,input.count,wantConnection,wantAdaptive);
     opticalConnection=wantConnection&&guide!==null;opticalAdaptiveGuide=wantAdaptive&&guide!==null;
     if((wantConnection||wantAdaptive)&&!guide)guide=this.prepareOpticalSamples(command,input.count,false);
     if(guide){actualOutput=guide;opticalSamples=true;}
   }
   // Bit 2 (directReady) is only inspected by seed/continuedSeed; p.init, p.first,
   // and p.direct/p.continuedDirect do not read bit 2, so one staging upload before
   // the coalesced compute pass serves the entire chunk without mid-pass copies.
   writeWave((initialPlan.ready ? flags | (Number(directDemand) << 2) : flags)|(opticalSamples?GI_OPTICAL_SAMPLE_WAVE_BIT:0)|(opticalConnection?GI_OPTICAL_CONNECTION_WAVE_BIT:0)|(opticalAdaptiveGuide?GI_OPTICAL_ADAPTIVE_WAVE_BIT:0));
   if (p.init && boundsReceipt) {
     const pass = command.beginComputePass({ label: "Shared actual initial medium identity" }, 400);
     pass.setPipeline(p.init);
     pass.setBindGroup(
       0,
       this.bindingGroup(p.init, 0, {
         entries: [
           { binding: 0, resource: { buffer: s.paths } },
           { binding: 1, resource: { buffer: input.primaryMedium ?? s.zeroMedium } },
           { binding: 2, resource: { buffer: input.primaryOrigins ?? s.zeroOrigins } },
           { binding: 3, resource: { buffer: boundsReceipt.buffer, size: boundsReceipt.size } },
           { binding: 4, resource: { buffer: input.primaryArgs, size: 16 } },
           { binding: 5, resource: { buffer: aux.wave } }
         ]
       })
     );
     pass.dispatchWorkgroupsIndirect(input.primaryArgs, 0);
     pass.end();
     if (
       input.primaryOrigins &&
       input.mediumBounds?.complete === true &&
       input.mediumBounds.boxes.length > 0 &&
       !input.primaryMedium &&
       !input.primaryVacuumQualified &&
       input.worldQuery.inlineQuery === input.query
     ) {
       encodeSecondaryExteriorVacuum(
         command,
         input.query,
         medium,
         s.paths,
         input.primaryOrigins,
         boundsReceipt.buffer,
         boundsReceipt.size,
         input.primaryArgs,
         aux.wave
       );
     }
   }
   const sky=input.environmentSource==="none"?aux.blackView:
     input.authoredEnvironment??(physical?.ibl?.hasDynamicSkyContent?physical.ibl.views.skyCloudField:aux.blackView);
   const envEntries:GPUBindGroupEntry[]=physical?[{binding:2,resource:sky},{binding:3,resource:{buffer:physical.parameters}},
     {binding:4,resource:physical.luts.views.transmittance},{binding:5,resource:physical.atmosphereView?.skyView??physical.luts.views.worldSkyView},{binding:7,resource:physical.luts.sampler}]:[{binding:2,resource:sky}];
   if(visibleLighting&&aux.visibleLightingPublication!==visibleLighting.lighting){
     const words=new Uint32Array(36),f=new Float32Array(words.buffer);
     f.set(Array.from(visibleLighting.viewProjection),0);f.set(Array.from(visibleLighting.inverseViewProjection),16);
     words[32]=visibleLighting.sourceFrameIndex;
     const upload=command.allocateStagingSlice(words,4,65536);command.copyBufferToBuffer(upload.buffer,upload.offset,aux.visibleProjection,0,144);
     aux.visibleLightingPublication=visibleLighting.lighting;
     command.onAborted.addOne(()=>{if(aux.visibleLightingPublication===visibleLighting.lighting){aux.visibleLightingPublication=null;aux.visibleLightingViews=null;}});
   }
   if(visibleLighting&&(aux.visibleLightingViews?.publication!==visibleLighting.lighting||
     aux.visibleLightingViews.visibilityKeyTexture!==visibleLighting.visibilityKey||
     aux.visibleLightingViews.depthTexture!==visibleLighting.depth||
     aux.visibleLightingViews.gbufRt2Texture!==visibleLighting.gbufRt2)){
     aux.visibleLightingViews={
       publication:visibleLighting.lighting,
       visibilityKeyTexture:visibleLighting.visibilityKey,
       depthTexture:visibleLighting.depth,
       gbufRt2Texture:visibleLighting.gbufRt2,
       incident:visibleLighting.lighting.incident.createView(),
       solar:visibleLighting.lighting.solar.createView(),
       visibilityKey:visibleLighting.visibilityKey.createView(),
       depth:visibleLighting.depth.createView(),
       gbufRt2:visibleLighting.gbufRt2.createView()
     };
   }
   const visibleEntries:GPUBindGroupEntry[]=visibleLighting&&aux.visibleLightingViews?[
     {binding:1,resource:{buffer:aux.visibleProjection}},
     {binding:2,resource:aux.visibleLightingViews.incident},
     {binding:3,resource:aux.visibleLightingViews.solar},
     {binding:4,resource:aux.visibleLightingViews.visibilityKey},
     {binding:5,resource:aux.visibleLightingViews.depth},
     {binding:6,resource:aux.visibleLightingViews.gbufRt2},
     {binding:7,resource:{buffer:input.query.physicalOrdinalBuffer}}
   ]:[];
   const cacheEntries:GPUBindGroupEntry[]=sceneField?[{binding:0,resource:{buffer:lightingField?.geometry??s.zeroDirect}},...visibleEntries]:cache?[cache.keys,cache.life,cache.geometry,cache.material,cache.indirect,cache.sun,cache.worldUniform,cache.local].map((buffer,binding)=>({binding,resource:{buffer}})):[];
   const chartP=events&&chartCache?chartTask?.ready??null:null;
   const chartBuffer=chartP?this.preparePhysicalChartEvaluation(command,input.count):null;
   const chartGate=input.allowProvisionalIncident!==true?"strict":!input.physicalChartCache?.physicalChartEnabled?"no-current-publication":!chartCache?"profile-unavailable":!events?"no-event-frontier":!chartP?(chartTask?.failure!=null?"pipeline-failed: "+String(chartTask.failure):"pipeline-pending"):!chartBuffer?"scratch-unavailable":"active";
   const chartGroup=chartBuffer&&chartP&&chartCache?this.bindingGroup(chartP.evaluate,1,{entries:[chartCache.keys,chartCache.life,chartCache.geometry,chartCache.material,chartCache.indirect,chartCache.sun,chartCache.worldUniform,chartCache.local].map((buffer,binding)=>({binding,resource:{buffer}}))}):null;
   const runPhysicalChart=(rays:GPUBuffer,hits:GPUBuffer,exact:GPUBuffer,sharedPass?:GPUComputePassEncoder)=>{
     if(!chartBuffer||!chartP||!chartGroup||!events)return;
     const pipeline=chartP.evaluate,args=events.scratch.ordinaryArgs;
     const pass=sharedPass??command.beginComputePass({label:"Shared current complete physical chart response"},400);
     pass.setPipeline(pipeline);pass.setBindGroup(0,this.bindingGroup(pipeline,0,{entries:[
       {binding:0,resource:{buffer:args,size:16}},{binding:1,resource:{buffer:aux.wave}},
       {binding:2,resource:{buffer:rays}},{binding:3,resource:{buffer:hits}},
       {binding:4,resource:exactBinding(exact)},{binding:5,resource:{buffer:s.paths}},
       {binding:6,resource:{buffer:events.scratch.lanes}},{binding:7,resource:{buffer:chartBuffer}}
     ]}));pass.setBindGroup(1,chartGroup);pass.dispatchWorkgroupsIndirect(args,0);
     if(!sharedPass)pass.end();
   };
   const gridEntries:GPUBindGroupEntry[]=grid?[{binding:0,resource:{buffer:grid.uniform}},{binding:1,resource:{buffer:grid.records}},{binding:2,resource:{buffer:grid.gridData}}]:[];
   const groups=(pipe:GPUComputePipeline)=>({cache:this.bindingGroup(pipe,1,{entries:cacheEntries}),env:this.bindingGroup(pipe,2,{entries:envEntries}),
     source:grid?this.bindingGroup(pipe,3,{entries:gridEntries}):null});
   const firstGroups=groups(p.first),termGroups=groups(p.terminal);
   const ordinaryTermGroups=events?groups(events.pipelines.ordinary.terminal):null;
   const groupsForTerminal=(pipeline:GPUComputePipeline)=>pipeline===p.terminal?termGroups:ordinaryTermGroups!;
   const bindTerminal=(pipe:GPUComputePipeline,args:GPUBuffer,rays:GPUBuffer,hits:GPUBuffer,legacy:GPUBufferBinding,exact:GPUBuffer,map:GPUBuffer|null,scatterArgs?:GPUBuffer)=>this.bindingGroup(pipe,0,{entries:[
     {binding:0,resource:{buffer:args,size:16}},{binding:1,resource:{buffer:rays}},{binding:2,resource:{buffer:hits}},
     ...(cache?[{binding:3,resource:{buffer:s.cachedIndirect,size:input.count*16}}]:sceneField?[{binding:3,resource:{buffer:s.screenCandidates,size:input.count*16+GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES}}]:[]),{binding:4,resource:{buffer:aux.wave}},{binding:5,resource:{buffer:actualOutput}},{binding:6,resource:{buffer:s.paths}},
     ...(map?[{binding:7,resource:{buffer:map}},{binding:8,resource:{buffer:args,size:16}},{binding:9,resource:exactBinding(exact)}]:
       [{binding:7,resource:exactBinding(exact)},{binding:8,resource:{buffer:input.primaryOrigins??s.zeroOrigins}}]),
     ...(scatterArgs&&events?[{binding:10,resource:{buffer:events.scratch.lanes}},{binding:11,resource:{buffer:scatterArgs}}]:[])
   ]});
   const runSourcePlan = (plan: PreparedSourcePlan, sharedPass?: GPUComputePassEncoder): boolean => {
     if (!plan.ready) {
       return false;
     }
     if (plan.encode !== null) {
       const pass =
         sharedPass ??
         command.beginComputePass({ label: "Shared secondary actual current source visibility" }, 400);
       plan.encode(pass);
       if (!sharedPass) {
         pass.end();
       }
     }
     return true;
   };
   const partition=(exact:GPUBuffer,args:GPUBuffer,map:GPUBuffer|null,parity:number,sharedPass?:GPUComputePassEncoder)=>{
     if(!events)return;
     const pass=sharedPass??command.beginComputePass({label:"Secondary actual physical event partition"},400);
     const pset=events.pipelines,ev=events.scratch;
     // Tail of the previous actual frontier initialized the two class
     // counters and alternate frontier. Only the initial partition needs
     // a separate reset; no repeated reset dispatch in the wave loop.
     if(!map||!fusedEventTail){
       const reset=fusedEventTail?pset.activeReset:pset.reset;
       pass.setPipeline(reset);
       pass.setBindGroup(0,this.bindingGroup(reset,0,{entries:[{binding:0,resource:{buffer:s.args[parity]!}},{binding:1,resource:{buffer:ev.ordinaryArgs}},{binding:2,resource:{buffer:ev.complexArgs}},{binding:3,resource:{buffer:local?.diagnosticResources.args??ev.localDummy}},
         ...(fusedEventTail?[{binding:4,resource:{buffer:s.args[1-parity]!}},{binding:5,resource:{buffer:ev.gates}}]:[]),
         ...(terminalEvents?[{binding:fusedEventTail?6:4,resource:{buffer:terminalEvents.ordinaryArgs}},{binding:fusedEventTail?7:5,resource:{buffer:terminalEvents.complexArgs}}]:[])]}));
       pass.dispatchWorkgroups(1);
     }
     const pipeline=fusedEventTail?(map?pset.activeContinued:pset.activePrimary):(map?pset.continued:pset.primary);
     pass.setPipeline(pipeline);
     pass.setBindGroup(0,this.bindingGroup(pipeline,0,{entries:[
       {binding:0,resource:{buffer:args,size:16}},{binding:1,resource:{buffer:aux.wave}},
       {binding:2,resource:{buffer:s.paths}},{binding:3,resource:exactBinding(exact)},
       {binding:4,resource:{buffer:ev.lanes}},{binding:5,resource:{buffer:ev.ordinaryArgs}},{binding:6,resource:{buffer:ev.complexArgs}},
       ...(map?[{binding:7,resource:{buffer:map}}]:[]),
       ...(fusedEventTail?[{binding:8,resource:{buffer:ev.gates,offset:(activeGateIndex%GI_SECONDARY_EVENT_GATE_COUNT)*ev.gateStride,size:16}}]:[]),
       ...(map&&terminalEvents?[{binding:9,resource:{buffer:s.hits}},{binding:10,resource:{buffer:terminalEvents.lanes}},{binding:11,resource:{buffer:terminalEvents.ordinaryArgs}},{binding:12,resource:{buffer:terminalEvents.complexArgs}}]:[])
     ]}));
     pass.dispatchWorkgroupsIndirect(args,16);
     if(!sharedPass)pass.end();
   };
   const seed = (
     rays: GPUBuffer,hits: GPUBuffer,exact: GPUBuffer,args: GPUBuffer,map: GPUBuffer|null,
     parity:number,localResult:GPUBuffer,sharedPass?:GPUComputePassEncoder
   )=>{
     const dstArgs=s.args[parity]!,dstRays=s.rays[parity]!,dstMap=s.maps[parity]!;
     // The actual event partition initialized the next shared frontier once.
     // Unpartitioned capability/reference source uses the original reset.
     if(!events){
       if(sharedPass){sharedPass.setPipeline(p.resetArgs);sharedPass.setBindGroup(0,this.bindingGroup(p.resetArgs,0,{entries:[{binding:0,resource:{buffer:dstArgs}}]}));sharedPass.dispatchWorkgroups(1);}
       else command.copyBufferToBuffer(s.resetArgs,0,dstArgs,0,48);
     }
     const pass=sharedPass??command.beginComputePass({label:"Shared secondary compact physical continuation"},400);
     const dispatchSeed=(pipeline:GPUComputePipeline,typedArgs:GPUBuffer|null,ordinary:boolean)=>{
       const mediumGroup=medium&&!ordinary?seedMediumGroups.get(pipeline):null;
       if(medium&&!ordinary&&!mediumGroup)throw new Error("Prepared current secondary gas direction binding unavailable");
       pass.setPipeline(pipeline);
       pass.setBindGroup(0,this.bindingGroup(pipeline,0,{entries:[
         ...(!map&&!typedArgs?[{binding:0,resource:{buffer:args,size:16}}]:[]),
         {binding:1,resource:{buffer:aux.wave}},{binding:2,resource:{buffer:rays}},{binding:3,resource:{buffer:hits}},
         {binding:4,resource:exactBinding(exact)},{binding:5,resource:{buffer:localResult}},
         {binding:6,resource:{buffer:s.paths}},{binding:7,resource:{buffer:dstRays}},{binding:8,resource:{buffer:dstMap}},{binding:9,resource:{buffer:dstArgs}},
         {binding:10,resource:{buffer:actualOutput}},
         ...(typedArgs&&events?[{binding:11,resource:{buffer:events.scratch.lanes}},{binding:12,resource:{buffer:typedArgs,size:16}}]:map?[{binding:11,resource:{buffer:map}},{binding:12,resource:{buffer:args,size:16}}]:[]),
         ...(!map&&dielectric&&!ordinary?[{binding:13,resource:{buffer:input.primaryOrigins??s.zeroOrigins}}]:[]),
         ...(dielectric&&!ordinary&&boundsReceipt?[{binding:14,resource:{buffer:boundsReceipt.buffer,size:boundsReceipt.size}}]:[]),
         ...(cache?[{binding:15,resource:{buffer:s.cachedIndirect,size:input.count*16}}]:sceneField?[{binding:15,resource:{buffer:s.screenCandidates,size:input.count*16+GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES}}]:chartBuffer&&chartP&&(pipeline===chartP.firstSeed||pipeline===chartP.continuedSeed)?[{binding:15,resource:{buffer:chartBuffer,size:input.count*16}}]:[])
       ]}));
       if(mediumGroup)pass.setBindGroup(1,mediumGroup);
       pass.dispatchWorkgroupsIndirect(typedArgs??args,16);return true;
     };
     if(events)dispatchSeed(chartBuffer&&chartP&&chartGroup?(map?chartP.continuedSeed:chartP.firstSeed):(map?events.pipelines.ordinary.continuedSeed:events.pipelines.ordinary.seed),events.scratch.ordinaryArgs,true);
     dispatchSeed(map?p.continuedSeed:p.seed,events?.scratch.complexArgs??null,false);
     if(!sharedPass)pass.end();
     const tail=sharedPass??command.beginComputePass({label:"Shared secondary actual compact padding"},400);
     const tailPipeline=fusedEventTail?events!.pipelines.tail:p.tail;
     tail.setPipeline(tailPipeline);tail.setBindGroup(0,this.bindingGroup(tailPipeline,0,{entries:[{binding:0,resource:{buffer:dstRays}},{binding:1,resource:{buffer:dstArgs,size:16}},
       ...(fusedEventTail?[{binding:2,resource:{buffer:s.args[1-parity]!}},{binding:3,resource:{buffer:events!.scratch.ordinaryArgs}},{binding:4,resource:{buffer:events!.scratch.complexArgs}},{binding:5,resource:{buffer:local?.diagnosticResources.args??events!.scratch.localDummy}}]:[]),
       ...(fusedEventTail&&terminalEvents?[{binding:6,resource:{buffer:terminalEvents.ordinaryArgs}},{binding:7,resource:{buffer:terminalEvents.complexArgs}}]:[])]}));
     // A nonempty actual input (even if all paths terminate) owns one reset.
     // A zero input follows an already reset frontier and must NOT execute a
     // maintenance workgroup per encoded empty wave. If resumed >64 waves,
     // a stale 1 may conservatively execute a reset; it cannot lose work.
     if(fusedEventTail){const ev=events!.scratch;tail.dispatchWorkgroupsIndirect(ev.gates,(activeGateIndex%GI_SECONDARY_EVENT_GATE_COUNT)*ev.gateStride);activeGateIndex++;}
     else tail.dispatchWorkgroups(1);
     if(!sharedPass)tail.end();
   };
   const materialPackets =
     s.compactFacts && s.compactMaterials
       ? this.prepareMaterialPackets(
           command,
           input.query,
           input.materials,
           input.count,
           s.args[0],
           captureSceneFieldCandidate()
         )
       : undefined;
   const receiptMode=(input.gateActualCountClear??this.gateActualCountClear)?"actual-count":"admitted-capacity";
   let broadReadiness:Readonly<Record<string,boolean|string|number>>|undefined;
   const record=(waves:number)=>{
     const pendingBounds = this.pendingBoundsReceipt?.commandId === command.id ? this.pendingBoundsReceipt : null;
     const allocDelta = Number(boundsReceipt?.allocated===true) + (pendingBounds?.allocations ?? 0);
     const uploadDelta = Number(boundsReceipt?.uploaded===true) + (pendingBounds?.uploads ?? 0);
     if (pendingBounds) {
       this.pendingBoundsReceipt = null;
     }
     const r=this.lastCommandReceipt;
     if(r?.commandId===command.id&&r.mode===receiptMode){r.chunks++;r.admittedCount+=input.count;r.serviceWaves+=waves;r.encodedServiceWaves+=waves;r.typedEventExecution=r.typedEventExecution===true&&events!==null;r.terminalFrontier=r.terminalFrontier===true&&terminalEvents!==null;r.cachedIndirectBank=r.cachedIndirectBank===true||cache!==null;r.sceneLightingField=r.sceneLightingField===true||sceneField;r.visibleLightingField=r.visibleLightingField===true||visibleLighting!==null;r.physicalChart=r.physicalChart===true||chartBuffer!==null;r.materialPackets=r.materialPackets===true||materialPackets!==undefined;r.actualTailGated=r.actualTailGated===true&&fusedEventTail;r.zeroAlphaOwnerOnly=r.zeroAlphaOwnerOnly===true&&s.zeroAlphaOnly;r.sourceHeightOwner=r.sourceHeightOwner===true||s.sourceHeight;r.maxPrimaryCapacity=Math.max(r.maxPrimaryCapacity??0,s.capacity);r.boundsAllocations+=allocDelta;r.boundsUploads+=uploadDelta;}
     else{this.lastCommandReceipt={commandId:command.id,mode:receiptMode,chunks:1,admittedCount:input.count,serviceWaves:waves,encodedServiceWaves:waves,actualCompactWork:"gpu-indirect-unread",typedEventExecution:events!==null,terminalFrontier:terminalEvents!==null,cachedIndirectBank:cache!==null,sceneLightingField:sceneField,visibleLightingField:visibleLighting!==null,physicalChart:chartBuffer!==null,materialPackets:materialPackets!==undefined,actualTailGated:fusedEventTail,zeroAlphaOwnerOnly:s.zeroAlphaOnly,sourceHeightOwner:s.sourceHeight,maxPrimaryCapacity:s.capacity,boundsAllocations:allocDelta,boundsUploads:uploadDelta,...(input.mediumBounds?{boundsSource:{complete:input.mediumBounds.complete,boxes:input.mediumBounds.boxes.length,boundaryComplete:input.mediumBounds.boundary?.complete??null,boundaryBoxes:input.mediumBounds.boundary?.boxes.length??0,source:input.mediumBounds.source}}:{})};command.onAborted.addOne(()=>{if(this.lastCommandReceipt?.commandId===command.id)this.lastCommandReceipt=null;});}
     if(input.physicalChartConsumer&&this.lastCommandReceipt){const gates=this.lastCommandReceipt.physicalChartReadiness??={};gates[input.physicalChartConsumer]=chartGate;}
     if(broadReadiness&&this.lastCommandReceipt){const routes=this.lastCommandReceipt.broadReadiness??={};routes[input.physicalChartConsumer??"source"]=broadReadiness;}
   };
   if (!initialPlan.ready) {
     if (!mediumSegment(input.primaryRays, input.primaryHits, input.primaryArgs, null)) {
       command.clearBuffer(actualOutput, 0, input.count * 16);
       return pending("actual medium segment pending", actualOutput);
     }
     const first = command.beginComputePass({ label: "Shared secondary actual initial outgoing" }, 400);
     first.setPipeline(p.first);
     first.setBindGroup(
       0,
       bindTerminal(
         p.first,
         input.primaryArgs,
         input.primaryRays,
         input.primaryHits,
         input.primaryLegacyStatus,
         input.primaryExactMaterials,
         null
       )
     );
     first.setBindGroup(1, firstGroups.cache);
     first.setBindGroup(2, firstGroups.env);
     if (firstGroups.source) {
       first.setBindGroup(3, firstGroups.source);
     }
     first.dispatchWorkgroupsIndirect(input.primaryArgs, 0);
     first.end();
     record(0);
     emitDomainReceipt(
       SECONDARY_TASK_STATE.WAIT_DEPENDENCY,
       SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,
       input.count,
       0,
       "actual secondary source/medium pending"
     );
     return {
       outgoing: actualOutput,
       paths: s.paths,
       encoded: true,
       reason: "actual secondary source/medium pending",
       taskState: SECONDARY_TASK_STATE.WAIT_DEPENDENCY,
       sampleQualification: SECONDARY_SAMPLE_QUALIFICATION.PARTIAL
     };
   }
   const wavePlans: readonly [PreparedSourcePlan, PreparedSourcePlan] = [
     prepareSourcePlan(s.rays[0]!, s.hits, s.exactMaterials, s.args[0]!, s.maps[0]!),
     prepareSourcePlan(s.rays[1]!, s.hits, s.exactMaterials, s.args[1]!, s.maps[1]!)
   ];
   const height = input.materials.hasSourceHeight;
   const actualClear = input.gateActualCountClear ?? this.gateActualCountClear;
   const baseCanCoalesce =
     actualClear &&
     contMediumReady &&
     wavePlans[0].ready &&
     wavePlans[1].ready &&
     input.diagnosticCensus === undefined &&
     input.diagnosticFirst === undefined &&
     !Object.prototype.hasOwnProperty.call(command, "beginComputePass") &&
     !giMaterialsEncodeInterposed() &&
     !captureAmortizationOff("revert.transport-shared-exact-pass");

   // Read-only shared scene product before expensive exact query/material.
   // Selected fallback reuses the dead primary candidate arena and dedicated
   // broad indirect args so fused-tail terminal event counters stay untouched.
   // The actual authored environment publication disables Air by contract
   // while retaining the real incident resources needed by physical gas.
   // A missing physical view is not proof of a valid zero-Air gas source.
   const broadMode: ("none" | "air" | "fog" | "gas") | null = input.physical
     ? input.fog?.enabled
       ? input.environmentSource === "authored"
         ? "gas"
         : "fog"
       : "air"
     : input.fog?.enabled
       ? null
       : "none";
   const risk = input.broadUncertainRisk;
   const selectedRouteBytes = (input.count + 4) * 4;
   const canSelect =
     s.compactFacts &&
     s.compactMaterials &&
     materialPackets !== undefined &&
     terminalEvents !== null &&
     terminalEvents.lanes.size >= selectedRouteBytes &&
     s.screenCandidates.size >= selectedRouteBytes &&
     captureSceneFieldCandidate();
   const sourceFieldReady=sceneField&&lightingField!==null;
   const worldBroadReady=input.broadWorld?.qualifiedTraceReady(command,leaseSerial)===true;
   const riskReady=risk?.commandId===command.id&&risk.lease===leaseSerial;
   const localRiskReady=dielectric&&input.allSceneBounds?.commandId===command.id&&input.allSceneBounds.lease===leaseSerial;
   const broadSdfCandidate=captureAmortizationOff("candidate.transport-secondary-broad-sdf");
   const broadWanted=broadSdfCandidate&&canSelect&&sourceFieldReady&&worldBroadReady&&riskReady&&broadMode!==null;
   const localWanted=canSelect&&localRiskReady&&input.physicalChartConsumer!=="reflection"&&!!input.mediumBounds?.uniformSolids?.length;
   let localPrepared:ReturnType<GlassLocalInterface["prepare"]>=null;
   if(localWanted){
     this.localGlassInterface??=new GlassLocalInterface(this.graphics);
     localPrepared=this.localGlassInterface.prepare(command,input.query,input.mediumBounds,input.allSceneBounds,leaseSerial);
   }
   // Prepare selected *exact* debt service independently of optional producer
   // publication. An unrelated warm local interface must not postpone normal
   // broad scene service, nor vice versa.
   const expectBroad=broadSdfCandidate&&canSelect&&sourceFieldReady&&broadMode!==null;
   if(expectBroad||localWanted){
     if(!input.query.compactFactTraceReady(dielectric,false,false,true))void input.query.prepareCompactFactTrace(dielectric,false,false,true).catch(()=>{});
     if(!input.materials.compactSelectedReady(input.query))void input.materials.prepareCompactSelected(input.query).catch(()=>{});
   }
   const selectedGeometry=input.query.compactFactTraceReady(dielectric,false,false,true);
   const selectedMaterial=input.materials.compactSelectedReady(input.query);
   let broad:BroadSecondaryPipelines|null=null,routeLocal=false,routeBroad=false,profileError="";
   const mode=broadMode??"none";
   // Request only actual feature profiles. Prefer the combined kernel. If a
   // different producer is still preparing, an independently ready complete
   // variant remains usable without weakening either physical fallback.
   const combined=expectBroad&&localWanted?broadSecondaryProfile(this.graphics.device,dielectric,mode,true,true):null;
   const fieldOnly=expectBroad&&(!localPrepared||!combined?.ready)?broadSecondaryProfile(this.graphics.device,dielectric,mode,false,true):null;
   const localOnly=localPrepared&&(!broadWanted||!combined?.ready)?broadSecondaryProfile(this.graphics.device,dielectric,"none",true,false):null;
   if(selectedGeometry&&selectedMaterial){
     if(broadWanted&&localPrepared&&combined?.ready){broad=combined.ready;routeLocal=true;routeBroad=true;}
     else if(broadWanted&&fieldOnly?.ready){broad=fieldOnly.ready;routeBroad=true;}
     else if(localPrepared&&localOnly?.ready){broad=localOnly.ready;routeLocal=true;}
   }
   for(const candidate of [combined,fieldOnly,localOnly])if(candidate?.failure)profileError=String(candidate.failure);
   broadReadiness=Object.freeze({canSelect,sourceFieldReady,worldBroadReady,riskReady,localRiskReady:!!localRiskReady,
     localWanted,localPrepared:!!localPrepared,localSources:localPrepared?.sourceCount??0,selectedGeometry,selectedMaterial,broadWanted,routeBroad,routeLocal,
     profileReady:!!broad,mediumMode:broadMode??"unavailable-gas-incident",profileError});
   const broadRoute = s.screenCandidates;
   const broadArgs = aux.broadArgs;
   const materialRoute = routeLocal ? terminalEvents?.lanes : broadRoute;
   const materialArgs = routeLocal ? aux.broadMaterialArgs : broadArgs;
   const localFlags=events?.scratch.lanes;
   const broadTraceResources=broad&&routeBroad?input.broadWorld!.tracingResources:null;
   const broadG0=broad?this.bindingGroup(broad.trace,0,{entries:broadTraceResources?[
     {binding:0,resource:{buffer:broadTraceResources.fineTable}},{binding:1,resource:{buffer:broadTraceResources.coarseTable}},
     {binding:2,resource:broadTraceResources.fineAtlasView},{binding:3,resource:broadTraceResources.coarseAtlasView},
     {binding:4,resource:{buffer:broadTraceResources.window}},{binding:7,resource:broadTraceResources.linearSampler},{binding:8,resource:{buffer:broadTraceResources.sdfBlob}}
   ]:[]}):null;
   const broadG1=broad?this.bindingGroup(broad.trace,1,{entries:routeBroad?[{binding:0,resource:{buffer:lightingField!.geometry}},
     {binding:1,resource:{buffer:risk!.buffer,size:risk!.size}}]:[]}):null;
   const broadG3=broad&&routeBroad&&broadMode!=="none"&&input.physical?this.bindingGroup(broad.trace,3,{entries:[
     ...((broadMode==="fog"||broadMode==="gas")?[{binding:0,resource:{buffer:input.fog!.parametersBuffer}}]:[]),
     {binding:1,resource:{buffer:input.physical.parameters}},{binding:2,resource:input.physical.luts.views.transmittance},
     {binding:3,resource:input.physical.luts.views.irradiance},...(broadMode!=="gas"?[{binding:4,resource:input.physical.luts.views.multiScattering}]:[]),
     {binding:5,resource:input.physical.luts.sampler}
   ]}):null;
   const broadReset=broad?this.bindingGroup(broad.reset,0,{entries:[{binding:0,resource:{buffer:broadRoute}},
     ...(routeLocal?[{binding:1,resource:{buffer:materialRoute!}}]:[])]}):null;
   const broadFinalize=broad&&broadArgs?this.bindingGroup(broad.args,0,{entries:[{binding:0,resource:{buffer:broadRoute}},{binding:1,resource:{buffer:broadArgs}},
     ...(routeLocal?[{binding:2,resource:{buffer:materialRoute!}},{binding:3,resource:{buffer:materialArgs!}}]:[])]}):null;
   const runBroad=(rays:GPUBuffer,args:GPUBuffer,map:GPUBuffer,sharedPass?:GPUComputePassEncoder):boolean=>{
     if(!broad||!broadG0||!broadG1||!broadReset||!broadFinalize||!broadArgs||!materialArgs||!materialRoute)return false;
     const pass=sharedPass??command.beginComputePass({label:"Secondary typed actual local interface and broad current incident"},400);
     // Selected Native decoding preserves genuine prefills by contract. No
     // stale prior-wave extension allocation may cross the current prepass.
     pass.setPipeline(p.extensionReset);pass.setBindGroup(0,this.bindingGroup(p.extensionReset,0,{entries:[{binding:0,resource:{buffer:s.extensionCounter}}]}));pass.dispatchWorkgroups(1);
     if(routeLocal)localPrepared!.encode(command,{rays,args,map,paths:s.paths,hits:s.hits,flags:localFlags!,wave:aux.wave},pass);
     pass.setPipeline(broad.reset);pass.setBindGroup(0,broadReset);pass.dispatchWorkgroups(1);
     pass.setPipeline(broad.trace);pass.setBindGroup(0,broadG0);pass.setBindGroup(1,broadG1);
     pass.setBindGroup(2,this.bindingGroup(broad.trace,2,{entries:[{binding:0,resource:{buffer:args,size:16}},{binding:1,resource:{buffer:aux.wave}},
       {binding:2,resource:{buffer:rays}},{binding:3,resource:{buffer:s.paths}},{binding:4,resource:{buffer:map}},
       {binding:5,resource:{buffer:actualOutput}},{binding:6,resource:{buffer:broadRoute,size:(input.count+4)*4}},
       ...(routeLocal?[{binding:7,resource:{buffer:localFlags!}},{binding:8,resource:{buffer:materialRoute,size:(input.count+4)*4}}]:[])]}));
     if(broadG3)pass.setBindGroup(3,broadG3);pass.dispatchWorkgroupsIndirect(args,0);
     pass.setPipeline(broad.args);pass.setBindGroup(0,broadFinalize);pass.dispatchWorkgroups(1);
     if(!sharedPass)pass.end();
     return true;
   };

   const canCoalesce=baseCanCoalesce&&input.query.prepareSharedIndirect(command,input.count,dielectric,undefined,s.compactFacts,false,broad!==null);
   let activePass: GPUComputePassEncoder | undefined = canCoalesce
     ? command.beginComputePass({ label: "Shared secondary transport" }, 400)
     : undefined;

   if (!mediumSegment(input.primaryRays, input.primaryHits, input.primaryArgs, null, activePass)) {
     activePass?.end();
     command.clearBuffer(actualOutput, 0, input.count * 16);
     return pending("actual medium segment pending", actualOutput);
   }
   const first =
     activePass ?? command.beginComputePass({ label: "Shared secondary actual initial outgoing" }, 400);
   first.setPipeline(p.first);
   first.setBindGroup(
     0,
     bindTerminal(
       p.first,
       input.primaryArgs,
       input.primaryRays,
       input.primaryHits,
       input.primaryLegacyStatus,
       input.primaryExactMaterials,
       null
     )
   );
   first.setBindGroup(1, firstGroups.cache);
   first.setBindGroup(2, firstGroups.env);
   if (firstGroups.source) {
     first.setBindGroup(3, firstGroups.source);
   }
   first.dispatchWorkgroupsIndirect(input.primaryArgs, 0);
   if (!activePass) {
     first.end();
   }
   const firstParity = input.primaryRays === s.rays[0] ? 1 : 0;
   partition(input.primaryExactMaterials,input.primaryArgs,null,firstParity,activePass);
   runPhysicalChart(input.primaryRays,input.primaryHits,input.primaryExactMaterials,activePass);
   runSourcePlan(initialPlan, activePass);
   seed(
     input.primaryRays,
     input.primaryHits,
     input.primaryExactMaterials,
     input.primaryArgs,
     null,
     firstParity,
     initialPlan.result,
     activePass
   );
   input.diagnosticCensus?.(command,{depth:0,count:input.count,pathWords:giForwardPathBytes(dielectric,medium,s.uniformStack)/4,pathArenaVersion:2,compactFacts:s.compactFacts,compactMaterials:s.compactMaterials,uniformStack:s.uniformStack,dielectric,medium,directDemand,args:input.primaryArgs,hits:input.primaryHits,legacy:input.primaryLegacyStatus.buffer,exact:input.primaryExactMaterials,local:initialPlan.result,paths:s.paths,outgoing:actualOutput,map:null,nextArgs:s.args[firstParity]!,rays:input.primaryRays,origins:input.primaryOrigins??s.zeroOrigins,bounds:boundsReceipt?.buffer??null,localRequests:local?.diagnosticResources.requests??null,localArgs:local?.diagnosticResources.args??null});
   input.diagnosticFirst?.(command,{paths:s.paths,primaryRays:input.primaryRays,secondaryRays:s.rays[firstParity]!,secondaryArgs:s.args[firstParity]!});
   const waves = Math.max(1, Math.min(16, input.serviceWaves ?? 16));
   let encodedWaves = 0;
   let attemptedWaves = 0;
   let frontierParity = firstParity;
   let blockedReason: string | null = null;
   const service = (rounds: number, sharedPass?: GPUComputePassEncoder) => {
     for (let wave = 0; wave < rounds; wave++) {
       attemptedWaves++;
       const parity = frontierParity;
       const rays = s.rays[parity]!;
       const args = s.args[parity]!;
       const map = s.maps[parity]!;
       let broadRouteReceipt:GPUBuffer|undefined;
       if(s.compactFacts&&s.compactMaterials){
         const usedBroad=runBroad(rays,args,map,sharedPass);
         if(usedBroad)broadRouteReceipt=broadRoute;
         const exactArgs=usedBroad?broadArgs!:args,selected=usedBroad?broadRoute:undefined;
         const waveResetGate=fusedEventTail&&!usedBroad&&attemptedWaves>1&&activeGateIndex>0
           ?{buffer:events!.scratch.gates,offset:((activeGateIndex-1)%GI_SECONDARY_EVENT_GATE_COUNT)*events!.scratch.gateStride}
           :undefined;
         s.exact.nextResetGate=waveResetGate;
         s.exact.traceCompact(command,input.query,rays,s.hits,input.count,exactArgs,16,dielectric,undefined,sharedPass,false,selected);
         if(!usedBroad&&sharedPass&&!materialPackets){
           sharedPass.setPipeline(p.extensionReset);
           sharedPass.setBindGroup(0,this.bindingGroup(p.extensionReset,0,{entries:[{binding:0,resource:{buffer:s.extensionCounter}}]}));
           sharedPass.dispatchWorkgroupsIndirect(args,32);
         }
         if(!input.materials.encodeCompactExact(command,input.query,rays,s.hits,s.exactMaterials,s.extensionCounter,input.count,usedBroad?materialArgs!:args,0,input.feedback,sharedPass,materialPackets,usedBroad?materialRoute:undefined,waveResetGate)){
           blockedReason="actual compact exact material event unavailable";break;
         }
       }else{
       s.exact.trace(
         command,
         input.query,
         input.materials,
         rays,
         s.hits,
         input.count,
         undefined,
         "Shared secondary actual exact",
         args,
         0,
         16,
         height,
         input.feedback,
         actualClear,
         { buffer: args, offset: 32 },
         dielectric,
         sharedPass
       );
       if (!actualClear) {
         command.clearBuffer(s.legacy, 0, input.count * GI_SCENE_MATERIAL_BYTES);
       } else {
         const clear =
           sharedPass ??
           command.beginComputePass({ label: "Shared secondary actual material lane clear" }, 400);
         clear.setPipeline(p.clear);
         clear.setBindGroup(
           0,
           this.bindingGroup(p.clear, 0, {
             entries: [
               { binding: 0, resource: { buffer: s.legacy } },
               { binding: 1, resource: { buffer: args, size: 16 } }
             ]
           })
         );
         clear.dispatchWorkgroupsIndirect(args, 0);
         if (!sharedPass) {
           clear.end();
         }
       }
       input.materials.encode(
         command,
         s.hits,
         s.legacy,
         false,
         input.feedback,
         input.count,
         undefined,
         args,
         0,
         400,
         "Shared secondary",
         sharedPass,
         0,
         0,
         args,
         32,
         height,
         s.exactMaterials
       );
       }
       if (!mediumSegment(rays, s.hits, args, map, sharedPass)) {
         blockedReason = "current secondary continuation medium unavailable";
         break;
       }
       partition(s.exactMaterials,args,map,1-parity,sharedPass);
       const term=sharedPass??command.beginComputePass({label:"Shared secondary actual outgoing response"},400);
       const terminal=(pipeline:GPUComputePipeline,typedArgs:GPUBuffer|null,scatterArgs?:GPUBuffer)=>{
         const groups=groupsForTerminal(pipeline);
         term.setPipeline(pipeline);
         term.setBindGroup(0,bindTerminal(pipeline,typedArgs??args,rays,s.hits,{buffer:s.legacy},s.exactMaterials,typedArgs&&events?(terminalEvents?.lanes??events.scratch.lanes):map,scatterArgs));
         term.setBindGroup(1,groups.cache);term.setBindGroup(2,groups.env);
         if(groups.source)term.setBindGroup(3,groups.source);
         term.dispatchWorkgroupsIndirect(typedArgs??args,0);
       };
       if(events)terminal(events.pipelines.ordinary.terminal,terminalEvents?.ordinaryArgs??events.scratch.ordinaryArgs,terminalEvents?events.scratch.ordinaryArgs:undefined);
       terminal(p.terminal,terminalEvents?.complexArgs??events?.scratch.complexArgs??null,terminalEvents?events!.scratch.complexArgs:undefined);
       runPhysicalChart(rays,s.hits,s.exactMaterials,term);
       if(!sharedPass)term.end();
       // Evaluate the current actual hit and its independent roulette even at
       // the service boundary. Only paths with genuinely positive sampled
       // continuation become survivor debt; no contribution is dropped.
       const wavePlan = wavePlans[parity]!;
       if (!runSourcePlan(wavePlan, sharedPass)) {
         blockedReason = "current secondary continuation source unavailable";
         break;
       }
       seed(rays, s.hits, s.exactMaterials, args, map, 1 - parity, wavePlan.result, sharedPass);
       frontierParity = 1 - parity;
       encodedWaves++;
       input.diagnosticCensus?.(command,{depth:encodedWaves,count:input.count,pathWords:giForwardPathBytes(dielectric,medium,s.uniformStack)/4,pathArenaVersion:2,compactFacts:s.compactFacts,compactMaterials:s.compactMaterials,uniformStack:s.uniformStack,dielectric,medium,directDemand,args,hits:s.hits,legacy:s.legacy,exact:s.exactMaterials,local:wavePlan.result,paths:s.paths,outgoing:actualOutput,map,nextArgs:s.args[1-parity]!,rays,origins:input.primaryOrigins??s.zeroOrigins,bounds:boundsReceipt?.buffer??null,localRequests:local?.diagnosticResources.requests??null,localArgs:local?.diagnosticResources.args??null,broadRoute:broadRouteReceipt});
     }
   };
   // The same path buffer, compact map, actual queued rays, current source
   // lease, RGB throughput/local, RNG/depth and medium state stay live here.
   // Borrowed storage is valid solely until the current consumer shades it.
   const snapshot = (): SecondaryTransportEncoding => {
     const taskState =
       blockedReason === null
         ? SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION
         : SECONDARY_TASK_STATE.WAIT_DEPENDENCY;
     const sampleQualification = qualificationForState(taskState);
     emitDomainReceipt(taskState, sampleQualification, input.count, encodedWaves, blockedReason);
     return {
       outgoing: actualOutput,
       opticalSamples,
       opticalConnection,
       opticalAdaptiveGuide,
       paths: s.paths,
       encoded: true,
       reason: blockedReason,
       taskState,
       sampleQualification,
       clearMode: actualClear ? "actual-count" : "admitted-capacity",
       admittedCount: input.count,
       serviceWaves: encodedWaves,
       ...(blockedReason === null
         ? {
             survivorQueue: {
               rays: s.rays[frontierParity]!,
               map: s.maps[frontierParity]!,
               args: s.args[frontierParity]!
             },
             resumeCurrent
           }
         : {})
     };
   };
   const resumeCurrent = (additionalWaves: number): SecondaryTransportEncoding => {
     if (
       this.closed ||
       command.closed ||
       this.continuationSerial !== serial ||
       input.worldQuery.command !== command ||
       blockedReason !== null
     ) {
       throw new Error("Shared current secondary frontier is no longer owned by this consumer");
     }
     if (!Number.isSafeInteger(additionalWaves) || additionalWaves < 1 || additionalWaves > 16) {
       throw new RangeError("Invalid shared continuation service quantum");
     }
     const resumePass =
       canCoalesce && input.query.prepareSharedIndirect(command,input.count,dielectric,undefined,s.compactFacts,false,broad!==null)
         ? command.beginComputePass({ label: "Shared secondary transport resume" }, 400)
         : undefined;
     const before = attemptedWaves;
     service(additionalWaves, resumePass);
     resumePass?.end();
     const added = attemptedWaves - before;
     const receipt = this.lastCommandReceipt;
     if (receipt?.commandId === command.id) {
       receipt.serviceWaves += added;
       receipt.encodedServiceWaves += added;
       receipt.resumedWaves = (receipt.resumedWaves ?? 0) + added;
     }
     return snapshot();
   };
   service(waves, activePass);
   activePass?.end();
   activePass = undefined;
   record(attemptedWaves);
   return snapshot();
 }
  retire(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.trackRetire(this.localGlassInterface?.retire());
    this.localGlassInterface = null;
    this.sourceExactFallback?.retire(this);
    this.sourceExactFallback = null;
    this.trackRetire(this.owner?.retire());
    this.owner = null;
    this.trackRetire(this.opticalSampleOwner?.retire());
    this.opticalSampleOwner = null;
    this.trackRetire(this.physicalChartEvaluationOwner?.retire());
    this.physicalChartEvaluationOwner = null;
    this.trackRetire(this.materialPacketOwner?.retire());
    this.materialPacketOwner = null;
    this.trackRetire(this.aux?.retire());
    this.aux = null;
    for (const local of this.localStates.values()) {
      local.cancelled = true;
      this.trackRetire(local.task.promise.then((v) => v.retire(), () => undefined));
    }
    this.localStates.clear();
    this.trackRetire(this.mediumOwner?.retire());
    this.mediumOwner = null;
    this.trackRetire(this.boundsOwner?.retire());
    this.boundsOwner = null;
    this.boundsPublication = null;
    this.pendingBoundsReceipt = null;
    this.bindGroups.clear();
    this.bindingCommand = null;
    this.lastCommandReceipt = null;
    this.lastAdmissionDecision = null;
    this.lastDomainReceipts.clear();
    this.commandDomainBatches.clear();
    this.domainReceiptListeners.clear();
  }
}

