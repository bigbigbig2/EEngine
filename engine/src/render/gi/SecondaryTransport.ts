import {giSourceHeightHitBytes} from "../../shaders/gi/gi_source_height_context.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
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
import { giMaterialsEncodeInterposed, type GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSurfaceCache } from "./GiSurfaceCache.js";
import { GiExactTrace } from "./GiExactTrace.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { GiDynamicLocalShadow,giDynamicLocalProfile,giDynamicLocalProfileKey } from "./GiDynamicLocalShadow.js";
import { GiLightGrid,type GiLightGridResources } from "./GiLightGrid.js";
import { GI_SCENE_RAY_BYTES,GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES,GI_SECONDARY_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import {encodeSecondaryExteriorVacuum} from "./SecondaryMediumExterior.js";
import { SecondaryMediumSegment } from "./SecondaryMediumSegment.js";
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
import { giForwardPathBytes,GI_FORWARD_MATERIAL_CLEAR_WGSL,giForwardShadeWgsl } from "../../shaders/gi/gi_forward_incident.js";
import { giForwardSecondaryDirectWgsl,giForwardSecondarySeedWgsl,GI_FORWARD_SECONDARY_TAIL_WGSL,giSecondaryMediumInitWgsl } from "../../shaders/gi/gi_forward_secondary.js";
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
export interface SecondaryTransportInput {
 readonly domain?:SecondaryTransportDomain;
 readonly mediumBounds?:SecondaryMediumBounds; readonly primaryVacuumQualified?:boolean; readonly primaryMedium?:GPUBuffer;
  readonly primaryRays:GPUBuffer;
  readonly primaryHits:GPUBuffer;
  readonly primaryExactMaterials:GPUBuffer;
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
  readonly visibilityEnabled:boolean;
  readonly feedback?:GPUBuffer;
  readonly frameIndex:number;
  readonly referenceCamera:readonly [number,number,number];
  readonly fog?:FogFrame|null;
  /** Actual other participating medium requirement, not inferred from sky. */
  readonly mediumEnabled?:boolean;
  readonly applyPrimaryMedium?:boolean;
  readonly primaryCameraPresentation?:boolean;
  /** Current service envelope; surviving actual paths remain pending. */
  readonly serviceWaves?:number;
  /** Private frozen A/B: false retains real old admitted-capacity clears. */
  readonly gateActualCountClear?:boolean;
  /** Capture-only census immediately after each actual seed, before borrowed scratch reuse. */
  readonly diagnosticCensus?:(command:GPUCommandContext,resources:{depth:number;count:number;pathWords:number;dielectric:boolean;medium:boolean;directDemand:boolean;args:GPUBuffer;hits:GPUBuffer;legacy:GPUBuffer;exact:GPUBuffer;local:GPUBuffer;paths:GPUBuffer;outgoing:GPUBuffer;map:GPUBuffer|null;nextArgs:GPUBuffer;rays:GPUBuffer;origins:GPUBuffer;bounds:GPUBuffer|null;localRequests:GPUBuffer|null;localArgs:GPUBuffer|null})=>void;
  readonly diagnosticFirst?:(command:GPUCommandContext,resources:{paths:GPUBuffer;primaryRays:GPUBuffer;secondaryRays:GPUBuffer;secondaryArgs:GPUBuffer})=>void;
}
/** Current physical profile inputs, not a guessed prior-frame specialization. */
export type SecondaryTransportProfileInput=Pick<SecondaryTransportInput,
 "worldQuery"|"query"|"materials"|"lights"|"lightGrid"|"physical"|"environmentSource"|"directEnvironment"|"cache"|"referenceCamera"|"fog"|"mediumEnabled">;
export interface SecondaryTransportProfileReadiness {
 readonly ready:boolean;readonly promise:Promise<unknown>;readonly failure:unknown;
}
export interface SecondaryTransportScratch {
  readonly capacity:number;readonly recordBytes:number;readonly dielectric:boolean;readonly medium:boolean;readonly zeroMedium:GPUBuffer;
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
}
export interface SecondaryTransportEncoding {
  readonly outgoing:GPUBuffer|null;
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
function compile<T>(promise:Promise<T>):Task<T>{const task:Task<T>={ready:null,failure:null,promise};void promise.then(v=>{task.ready=v;},e=>{task.failure=e;});return task;}
function pipe(device:GPUDevice,label:string,code:string,layout:GPUPipelineLayout|"auto"="auto"){
 return PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout,compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label);
}
function shadeLayout(device:GPUDevice,physical:boolean,cache:boolean,grid:boolean,continued:boolean):GPUPipelineLayout{
 const visibility=GPUShaderStage.COMPUTE;
 const u=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"uniform"}});
 const s=(binding:number,readOnly=false):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:readOnly?"read-only-storage":"storage"}});
 const tex=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,texture:{sampleType:"float",viewDimension:"2d"}});
 const g0=[u(0),s(1,true),s(2,true),s(3,true),u(4),s(5),s(6),s(7,true),continued?u(8):s(8,true),...(continued?[s(9,true)]:[])];
 const g1=cache?[s(0),s(1),s(2),s(3),s(4),s(5),u(6),s(7)]:[];
 const g2:GPUBindGroupLayoutEntry[]=physical?[tex(2),u(3),tex(4),tex(5),{binding:7,visibility,sampler:{type:"filtering"}}]:[tex(2)];
 return device.createPipelineLayout({bindGroupLayouts:[g0,g1,g2,...(grid?[[u(0),s(1,true),s(2,true)]]:[])].map(entries=>device.createBindGroupLayout({entries}))});
}
const GI_SECONDARY_RESET_ARGS_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> args: array<u32>;
@compute @workgroup_size(1)
fn main() {
  for (var i = 0u; i < 12u; i++) {
    args[i] = select(0u, 1u, (i & 3u) == 1u || (i & 3u) == 2u);
  }
}
`;

type Pipelines={first:GPUComputePipeline;terminal:GPUComputePipeline;direct:GPUComputePipeline;continuedDirect:GPUComputePipeline;seed:GPUComputePipeline;continuedSeed:GPUComputePipeline;tail:GPUComputePipeline;clear:GPUComputePipeline;resetArgs:GPUComputePipeline;init:GPUComputePipeline|null};
const cachePipelines=new WeakMap<GPUDevice,Map<string,Task<Pipelines>>>();
// A complete physical profile is not a stage specialization. Many actual
// consumers differ only in cache/grid readiness or clouds, while using exactly
// the same WGSL and binding layout for compact directions, visibility, and reset.
// Share pending/completed identical immutable PSOs by their actual dependencies.
const stagePipelines=new WeakMap<GPUDevice,Map<string,Promise<GPUComputePipeline>>>();
export function secondaryTransportStageKeys(physical:boolean,cache:boolean,grid:boolean,clouds:boolean,extended:boolean,dielectric:boolean,medium:boolean){
 const key=(kind:string,...parts:boolean[])=>[kind,...parts].join("/");
 return {
  first:key("first",physical,cache,grid,dielectric,medium),
  terminal:key("terminal",physical,cache,grid,dielectric,medium),
  direct:key("direct",physical,clouds,extended,dielectric,medium),
  continuedDirect:key("continuedDirect",physical,clouds,extended,dielectric,medium),
  seed:key("seed",extended,dielectric,medium),
  continuedSeed:key("continuedSeed",extended,dielectric,medium),
  tail:"tail",clear:"clear",resetArgs:"resetArgs",init:dielectric?key("init",medium):null
 };
}
function prepare(device:GPUDevice,physical:boolean,cache:boolean,grid:boolean,clouds:boolean,extended:boolean,dielectric:boolean,medium:boolean){
 let map=cachePipelines.get(device);if(!map){map=new Map();cachePipelines.set(device,map);}
 const key=[physical,cache,grid,clouds,extended,dielectric,medium].join("/");let task=map.get(key);
 if(!task){
   let stages=stagePipelines.get(device);if(!stages){stages=new Map();stagePipelines.set(device,stages);}
   const stageMap=stages,keys=secondaryTransportStageKeys(physical,cache,grid,clouds,extended,dielectric,medium);
   const obtain=(id:string,create:()=>Promise<GPUComputePipeline>)=>{
     let pending=stageMap.get(id);
     if(!pending){pending=create();stageMap.set(id,pending);
       const owned=pending;void owned.catch(()=>{if(stageMap.get(id)===owned)stageMap.delete(id);});}
     return pending;
   };
   task=compile(Promise.all([
     obtain(keys.first,()=>pipe(device,"Secondary actual initial outgoing "+keys.first,giForwardShadeWgsl(physical,cache,grid,"generic-primary",dielectric,medium),shadeLayout(device,physical,cache,grid,false))),
     obtain(keys.terminal,()=>pipe(device,"Secondary actual compact outgoing "+keys.terminal,giForwardShadeWgsl(physical,cache,grid,"generic-secondary",dielectric,medium),shadeLayout(device,physical,cache,grid,true))),
     obtain(keys.direct,()=>pipe(device,"Secondary actual current sources "+keys.direct,giForwardSecondaryDirectWgsl(physical,clouds,false,true,extended,dielectric,medium))),
     obtain(keys.continuedDirect,()=>pipe(device,"Secondary surviving current sources "+keys.continuedDirect,giForwardSecondaryDirectWgsl(physical,clouds,true,true,extended,dielectric,medium))),
     obtain(keys.seed,()=>pipe(device,"Secondary compact physical direction "+keys.seed,giForwardSecondarySeedWgsl(false,true,extended,dielectric,medium))),
     obtain(keys.continuedSeed,()=>pipe(device,"Secondary actual roulette survival "+keys.continuedSeed,giForwardSecondarySeedWgsl(true,true,extended,dielectric,medium))),
     obtain(keys.tail,()=>pipe(device,"Secondary actual ray padding",GI_FORWARD_SECONDARY_TAIL_WGSL)),
     obtain(keys.clear,()=>pipe(device,"Secondary actual material lanes clear",GI_FORWARD_MATERIAL_CLEAR_WGSL)),
     obtain(keys.resetArgs,()=>pipe(device,"Secondary actual compact args reset",GI_SECONDARY_RESET_ARGS_WGSL)),
     keys.init?obtain(keys.init,()=>pipe(device,"Secondary actual initial medium "+keys.init,giSecondaryMediumInitWgsl(medium))):Promise.resolve(null)
   ]).then(([first,terminal,direct,continuedDirect,seed,continuedSeed,tail,clear,resetArgs,init])=>({first,terminal,direct,continuedDirect,seed,continuedSeed,tail,clear,resetArgs,init})));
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

function primaryBytes(count: number, recordBytes: number, dielectric: boolean, medium: boolean): number {
  // One legacy status, exact source, path, outgoing and two ray/map/origin
  // sets. Each map has a 16-byte allocation floor. Args A/B + reset are 48 B each.
  const row = GI_SCENE_MATERIAL_BYTES + recordBytes + giForwardPathBytes(dielectric, medium) +
    16 + 2 * (GI_SCENE_RAY_BYTES + 16);
  return giSourceHeightHitBytes(count) + count * row + 2 * Math.max(16, count * 4) +
    3 * 48 + GI_SECONDARY_MEDIUM_BYTES + 16;
}

function sharedBytes(count: number, recordBytes: number, dielectric: boolean, medium: boolean): number {
  return primaryBytes(count, recordBytes, dielectric, medium) + GiExactTrace.allocationBytes(count);
}

class ScratchOwner extends GiGpuOwner {
  readonly hits: GPUBuffer;
  readonly legacy: GPUBuffer;
  readonly exactMaterials: GPUBuffer;
  readonly paths: GPUBuffer;
  readonly outgoing: GPUBuffer;
  readonly rays: readonly [GPUBuffer, GPUBuffer];
  readonly maps: readonly [GPUBuffer, GPUBuffer];
  readonly args: readonly [GPUBuffer, GPUBuffer];
  readonly resetArgs: GPUBuffer;
  readonly zeroMedium: GPUBuffer;
  readonly zeroDirect: GPUBuffer;
  readonly zeroOrigins: GPUBuffer;
  readonly primaryOrigins: GPUBuffer;
  readonly exact: Task<GiExactTrace>;
  private cancelled = false;
  private exactRetirePromise: Promise<void> | null = null;

  constructor(
    readonly graphics: GraphicsContext,
    readonly capacity: number,
    readonly recordBytes: number,
    readonly dielectric: boolean,
    readonly medium: boolean,
    reservation?: GpuVramGroupReservation
  ) {
    // Own actual compact scratch. Exact trace/local owner bytes are reserved in
    // admission separately and transfer cleanly via reservation.commitSync/claim.
    const syncBytes = primaryBytes(capacity, recordBytes, dielectric, medium);
    super(graphics.device, "Secondary shared actual path", syncBytes, graphics.resource_accounting);
    try {
      this.hits = this.allocate("actual continuation hits and source context", giSourceHeightHitBytes(capacity), STORAGE());
      this.legacy = this.allocate("actual route status", capacity * GI_SCENE_MATERIAL_BYTES, STORAGE());
      this.exactMaterials = this.allocate("actual unquantized source", capacity * recordBytes, STORAGE());
      this.paths = this.allocate("actual path accumulation", capacity * giForwardPathBytes(dielectric, medium), STORAGE());
      this.outgoing = this.allocate("actual outgoing radiance status", capacity * 16, STORAGE());
      this.rays = [0, 1].map((i) => this.allocate("actual compact rays " + i, capacity * GI_SCENE_RAY_BYTES, STORAGE())) as [GPUBuffer, GPUBuffer];
      this.maps = [0, 1].map((i) => this.allocate("actual compact source map " + i, capacity * 4, STORAGE())) as [GPUBuffer, GPUBuffer];
      this.args = [0, 1].map((i) => this.allocate("actual compact count " + i, 48, ARGS())) as [GPUBuffer, GPUBuffer];
      this.resetArgs = this.allocate("immutable empty compact dispatch", 48, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST | GPUBufferUsage.UNIFORM);
      this.device.queue.writeBuffer(this.resetArgs, 0, new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0]));
      this.zeroMedium = this.allocate("No supplied medium stack", GI_SECONDARY_MEDIUM_BYTES, STORAGE());
      this.zeroDirect = this.allocate("no actual direct source", 16, STORAGE());
      this.zeroOrigins = this.allocate("unavailable original physical origins", capacity * 16, STORAGE());
      this.primaryOrigins = this.allocate("actual pre-offset primary physical origins", capacity * 16, STORAGE());
      reservation?.commitSync("secondary-primary", syncBytes);
      const exactBytes = GiExactTrace.allocationBytes(capacity);
      const createExact = async (): Promise<GiExactTrace> => {
        const created = await GiExactTrace.create(this.device, capacity, graphics.resource_accounting);
        if (this.cancelled || !this.valid) {
          this.exactRetirePromise ??= created.retire();
        }
        return created;
      };
      this.exact = compile(
        reservation && reservation.remainingFor("secondary-primary") >= exactBytes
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

  get scratch(): SecondaryTransportScratch | null {
    return !this.cancelled && this.valid && this.exact.ready && this.exact.ready.valid
      ? {
          capacity: this.capacity,
          recordBytes: this.recordBytes,
          dielectric: this.dielectric,
          medium: this.medium,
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
          primaryOrigins: this.primaryOrigins
        }
      : null;
  }
}
class AuxiliaryOwner extends GiGpuOwner {
 readonly wave:GPUBuffer;readonly black:GPUTexture;readonly blackView:GPUTextureView;grid:GiLightGrid|null=null;
 gridPublication:{command:GPUCommandContext;revision:number;materials:GiSceneMaterials|undefined;resources:GiLightGridResources}|null=null;
 private readonly blackHandle;
 private blackRetired=false;
 constructor(private readonly graphics:GraphicsContext){super(graphics.device,"Secondary shared source binding",32,graphics.resource_accounting);
   this.wave=this.allocate("actual source wave uniform",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
   this.black=this.device.createTexture({label:"Secondary actual black environment",size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
   this.blackView=this.black.createView();
   const h=graphics.resource_accounting.created({kind:"texture",category:"resident",owner:"Secondary shared source binding",label:this.black.label,bytes:8},this.black);
   this.blackHandle=h;
   this.releases.push(()=>{this.black.destroy();graphics.resource_accounting.destroyed(h);this.grid?.destroy();});
 }
 override retire():Promise<void>{
   if(!this.blackRetired){this.blackRetired=true;this.graphics.resource_accounting.setRetired(this.blackHandle,true);}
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
 get sourceExactReceipt(){return this.sourceExactFallback?.lastReceipt??null;}
 get sourceExactReceipts(){return this.sourceExactFallback?.lastByDomain??null;}
 get sourceExactPrimaryReadiness(){return this.sourceExactFallback?.lastPrimaryReadiness??null;}
 releaseGiSourceExact():void{this.sourceExactFallback?.retire(this);this.sourceExactFallback=null;}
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
 private continuationSerial=0;
 lastAdmissionDecision:SecondaryAdmissionDecision|null=null;
 readonly lastDomainReceipts = new Map<SecondaryTransportDomain, SecondaryDomainTaskReceipt>();
 lastCommandReceipt:{commandId:number;mode:"actual-count"|"admitted-capacity";chunks:number;admittedCount:number;serviceWaves:number;encodedServiceWaves:number;resumedWaves?:number;actualCompactWork:"gpu-indirect-unread";boundsAllocations:number;boundsUploads:number;boundsSource?:Readonly<{complete:boolean;boxes:number;boundaryComplete:boolean|null;boundaryBoxes:number;source:SecondaryMediumBounds["source"]}>}|null=null;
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
 private reservationQuery:GiSceneQuery|null=null;
 private reservationQueryTask:Promise<void>|null=null;
 private reservationQueryFailure:unknown=null;
 reflectionReservationTasks(world:WorldSceneQuerySnapshot,medium:boolean,requiresLocal:boolean):readonly Promise<unknown>[]{
   const result:Promise<unknown>[]=[];
   const q=world.query,m=world.fullMaterials?.materials;
   if(!q?.valid||!m?.valid||!m.secondaryExact||!world.ready||!world.epochsConsistent)return result;
   if(this.reservationQuery===q&&this.reservationQueryTask)result.push(this.reservationQueryTask);
   const own=this.owner;
   if(own?.valid&&own.recordBytes===m.secondaryRecordBytes&&own.dielectric===m.secondaryDielectric&&own.medium===medium&&!own.exact.ready&&own.exact.failure===null)result.push(own.exact.promise);
   const local=requiresLocal?this.localStates.get(m.secondaryDielectric):null;
   if(local&&local.key===giDynamicLocalProfileKey(giDynamicLocalProfile(q))&&!local.task.ready&&local.task.failure===null)result.push(local.task.promise);
   if(requiresLocal&&q.hasAlphaTestedGeometry&&world.owner.reflectionAlphaReservationBytes(world,1)!==Infinity&&world.owner.reflectionAlphaPreparation)result.push(world.owner.reflectionAlphaPreparation);
   return result;
 }
 /** A null device budget is not free physical VRAM. Permit a wider
  * cold shared chunk only from actual recovered Reflection duplication, with
  * the entire prospective source/query/visibility footprint and live
  * overlapping owners charged. Queries here are indirect (no sort buffers);
  * default continuation/spill arena already saturates at <=16384 rays. */
 canAdmitReflectionIsoGrowth(world:WorldSceneQuerySnapshot,materials:GiSceneMaterials,medium:boolean,requiresLocal:boolean,
   oldCount:number,newCount:number,recoveredReflectionBytes:number):boolean{
   if(newCount<=oldCount||this.graphics.vram_governor.budgetBytes!==null)return true;
   const query=world.query;if(!query||!world.ready||!world.epochsConsistent||recoveredReflectionBytes<=0)return false;
   const record=materials.secondaryRecordBytes,dielectric=materials.secondaryDielectric;
   const paths=giForwardPathBytes(dielectric,medium);
   // ScratchOwner's actual allocations, exact trace, both material queue
   // profiles, actual local request/results and Core8 inline alpha owners.
   const row=1.5*GI_SCENE_HIT_BYTES+GI_SCENE_MATERIAL_BYTES+record+paths+16+2*GI_SCENE_RAY_BYTES+8+32+
     GI_SCENE_RAY_BYTES+GI_SCENE_HIT_BYTES+GI_SCENE_MATERIAL_BYTES+24+
     (requiresLocal?80+(query.hasAlphaTestedGeometry?96+GI_SCENE_HIT_BYTES+GI_SCENE_MATERIAL_BYTES:0):0);
   const incumbent=this.owner;
   const local=this.localStates.get(dielectric);
   const overlap=incumbent&&incumbent.capacity<newCount?incumbent.byteLength+(incumbent.exact.ready?.byteLength??incumbent.capacity*288):0;
   const localOverlap=requiresLocal&&local&&local.capacity<newCount?(local.task.ready?.byteLength??local.capacity*80):0;
   const alphaCap=requiresLocal&&query.hasAlphaTestedGeometry?world.owner.admittedInlineAlphaCapacity(world):0;
   const alphaOverlap=alphaCap>0&&alphaCap<newCount?alphaCap*(96+GI_SCENE_HIT_BYTES+GI_SCENE_MATERIAL_BYTES)+65536:0;
   return (newCount-oldCount)*row+overlap+localOverlap+alphaOverlap+65536<=recoveredReflectionBytes+oldCount*96;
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
   const maxBinding = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
   const largest = Math.max(1.5 * GI_SCENE_HIT_BYTES, record, giForwardPathBytes(dielectric, medium), 64);
   let deviceLimitViolation: string | null = null;
   if (
     wanted > materials.hitCapacity ||
     wanted * largest > maxBinding ||
     giSourceHeightHitBytes(wanted) > maxBinding ||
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
     own.medium === medium;
   const local = this.localStates.get(dielectric);
   const localFits =
     local?.capacity !== undefined &&
     local.capacity >= wanted &&
     local.key === giDynamicLocalProfileKey(giDynamicLocalProfile(q));
   const primaryRequired = primaryFits ? 0 : sharedBytes(wanted, record, dielectric, medium);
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
         committedAux += 24;
       }
       if (medium && !this.mediumOwner) {
         this.mediumOwner = new SecondaryMediumSegment(this.graphics);
         committedAux += 80;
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
     primary = this.reservePrimary(wanted, false, record, dielectric, medium, reservation);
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
 affordableGiSourceCapacity(world:WorldSceneQuerySnapshot,materials:GiSceneMaterials,medium:boolean,requiresLocal:boolean,wanted:number,adapterBytes:(n:number)=>number):number {
   const q=world.query;if(this.closed||!q||!q.valid||!world.ready||!world.epochsConsistent||!materials.valid||
     world.fullMaterials?.materials!==materials||!materials.secondaryExact)return 0;
   const limits=this.graphics.device.limits,record=materials.secondaryRecordBytes,dielectric=materials.secondaryDielectric;
   const largest=Math.max(1.5*GI_SCENE_HIT_BYTES,record,giForwardPathBytes(dielectric,medium),64);
   const upper=Math.min(wanted,materials.hitCapacity,Math.floor(Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize)/largest),limits.maxComputeWorkgroupsPerDimension*32);
   const g=this.graphics.vram_governor;
   if (g.underPressure) {
     g.reclaimForAdmission(0);
   }
   const available = g.transportAvailableBytes - this.auxiliaryBytes(medium);
   const own=this.owner,local=this.localStates.get(dielectric);
   const fits=(n:number)=>{
     if(giSourceHeightHitBytes(n)>Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize))return false;
     const primaryFits=own?.valid&&own.capacity>=n&&own.recordBytes===record&&own.dielectric===dielectric&&own.medium===medium;
     const localFits=local?.capacity!==undefined&&local.capacity>=n&&local.key===giDynamicLocalProfileKey(giDynamicLocalProfile(q));
     const primaryBytes = primaryFits ? 0 : sharedBytes(n, record, dielectric, medium);
     const localBytes = !requiresLocal || localFits ? 0 : GiDynamicLocalShadow.allocationBytes(this.graphics.device, n);
     const alphaQuote = requiresLocal && q.hasAlphaTestedGeometry
       ? world.owner.reflectionAlphaReservationQuote(world, n)
       : 0;
     return typeof alphaQuote === "number" && primaryBytes+localBytes+alphaQuote+adapterBytes(n)<=available;
   };
   return admittedBatch(upper, fits);
 }
 private auxiliaryBytes(medium: boolean): number {
   // Wave uniform + black rgba16float texel, and the optional gas parameters.
   return (this.aux ? 0 : 16 + 8) + (medium && !this.mediumOwner ? 80 : 0);
 }
 /** Only already-accounted ready scratch; do not grow/retire an async owner
  * to speculate on a reflection chunk. All local/alpha consumers must fit. */
 lastReflectionAdmissionEvidence:Readonly<Record<string,unknown>>|null=null;
 admittedReflectionChunkCapacity(world:WorldSceneQuerySnapshot,materials:GiSceneMaterials,medium:boolean,requiresLocal:boolean):number {
   const owner=this.owner,query=world.query;
   const finish=(capacity:number,reason:string):number=>{
     this.lastReflectionAdmissionEvidence=Object.freeze({commandId:world.command.id,lease:world.epochs.leaseSerial,capacity,reason,medium,requiresLocal,materialRecordBytes:materials.secondaryRecordBytes,dielectric:materials.secondaryDielectric,materialHitCapacity:materials.hitCapacity,ownerCapacity:owner?.capacity??0,ownerMedium:owner?.medium??null,ownerRecordBytes:owner?.recordBytes??0,ownerDielectric:owner?.dielectric??null});
     return capacity;
   };
   if(this.closed)return finish(0,"secondary-retired");
   if(world.command.closed)return finish(0,"current-command-closed");
   if(!world.ready||!world.epochsConsistent||!query)return finish(0,"current-query-publication");
   if(world.fullMaterials?.materials!==materials||!materials.secondaryExact)return finish(0,"current-material-publication");
   if(!query.standaloneTraceReady||(materials.secondaryDielectric&&!query.solidSpawnTraceReady))return finish(0,"current-query-pipeline");
   if(!owner?.valid||!owner.scratch)return finish(0,"primary-owner-not-ready");
   if(owner.recordBytes!==materials.secondaryRecordBytes||owner.dielectric!==materials.secondaryDielectric||owner.medium!==medium)return finish(0,"primary-owner-profile");
   let cap=Math.min(owner.capacity,materials.hitCapacity,this.graphics.device.limits.maxComputeWorkgroupsPerDimension*32);
   if(requiresLocal){
     const local=this.localStates.get(materials.secondaryDielectric);
     if(!local?.task.ready?.valid)return finish(0,"local-owner-not-ready");
     if(local.key!==giDynamicLocalProfileKey(giDynamicLocalProfile(query)))return finish(0,"local-owner-profile");
     cap=Math.min(cap,local.capacity);
     if(query.hasAlphaTestedGeometry)cap=Math.min(cap,world.owner.admittedInlineAlphaCapacity(world));
   }
   return finish(cap,cap>0?"ready":"actual-alpha-or-capacity-zero");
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
 preparePrimary(command:GPUCommandContext,wanted:number,allowSmaller=true,recordBytes=GI_SECONDARY_MATERIAL_BYTES,dielectric=false,medium=false):SecondaryTransportScratch|null{
   if(command.closed)return null;
   const scratch=this.reservePrimary(wanted,allowSmaller,recordBytes,dielectric,medium);
   if(scratch)this.owner!.observe(command);return scratch;
 }
 private reservePrimary(
   wanted: number,
   allowSmaller: boolean,
   recordBytes: number,
   dielectric: boolean,
   medium: boolean,
   reservation?: GpuVramGroupReservation
 ): SecondaryTransportScratch | null {
   if (this.closed || wanted < 1) {
     return null;
   }
   const compatible =
     this.owner?.recordBytes === recordBytes &&
     this.owner.dielectric === dielectric &&
     this.owner.medium === medium;
   if (!compatible || !this.owner || !this.owner.valid || this.owner.capacity < wanted) {
     const heldSlice = reservation?.remainingFor("secondary-primary") ?? 0;
     const remaining =
       heldSlice +
       this.graphics.vram_governor.transportAvailableBytes -
       (reservation ? 0 : this.auxiliaryBytes(medium));
     const limits = this.graphics.device.limits;
     const maxBinding = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
     const largestRow = Math.max(recordBytes, giForwardPathBytes(dielectric, medium));
     const capacity = admittedBatch(
       wanted,
       (count) =>
         count * largestRow <= maxBinding &&
         giSourceHeightHitBytes(count) <= maxBinding &&
         count <= limits.maxComputeWorkgroupsPerDimension * 32 &&
         sharedBytes(count, recordBytes, dielectric, medium) <= remaining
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
         reservation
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
     this.owner.medium !== medium ||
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
   if (prior) {
     prior.cancelled = true;
     this.trackRetire(prior.task.promise.then((v) => v.retire(), () => undefined));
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
   entry.task = compile(
     reservation && heldSlice > 0
       ? reservation.claim("secondary-local", localBytes, createLocal)
       : governor.createTransportOwner(localBytes, createLocal)
   );
   this.localStates.set(strictStraight, entry);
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
 private currentProfile(command:GPUCommandContext,input:SecondaryTransportProfileInput){
   const device=this.graphics.device;
   const grid=this.resolveGrid(command,input.lights,input.referenceCamera,input.lightGrid,input.materials,(input.directEnvironment??(input.physical!==null))||(input.lights.source?.elements.length??0)>0);
   const cache=device.limits.maxStorageBuffersPerShaderStage>=(grid?16:14)?input.cache:null;
   const physical=input.physical,medium=input.mediumEnabled===true||input.fog?.enabled===true;
   const task=prepare(device,physical!==null,cache!==null,grid!==null,physical?.clouds!=null,input.materials.secondaryExtended,input.materials.secondaryDielectric,medium);
   return {grid,cache,task};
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
   borrowed??=this.preparePrimary(command,input.count,false,recordBytes,dielectric,medium)??undefined;
   if(!borrowed||borrowed.capacity<input.count||borrowed.recordBytes!==recordBytes||borrowed.dielectric!==dielectric||borrowed.medium!==medium)return pending("current secondary exact scratch pipeline pending", null, SECONDARY_TASK_STATE.WAIT_DEPENDENCY);
   const s=borrowed;
   if (this.auxiliaryBytes(medium) > this.graphics.vram_governor.transportAvailableBytes) {
     return pending("secondary binding and medium parameters exceed admission", null, SECONDARY_TASK_STATE.WAIT_BUDGET);
   }
   const aux=this.aux??(this.aux=new AuxiliaryOwner(this.graphics));aux.observe(command);
   const {grid,cache,task}=this.currentProfile(command,input);
   const sourceCount=grid?.lightCount??(input.lights.source?.elements.length??0);
   const physical=input.physical;
   const environmentDirect=input.directEnvironment??(physical!==null);
   if(environmentDirect&&!physical)return pending("actual directional environment source unavailable",s.outgoing);
   const directDemand=sourceCount>0||environmentDirect;
   const local=directDemand&&grid?this.prepareLocal(input.query,input.count,dielectric):null;
   const p=task.ready;
   if(!p)return pending("current common outgoing pipeline pending",s.outgoing);
   const flags=Number(input.lights.hasPublishedAuthoredRectSources)|(Number(sourceCount>0)<<1)|(Number(environmentDirect)<<4)|(Number(input.visibilityEnabled)<<5)|(Number(medium)<<6)|(Number(medium&&input.applyPrimaryMedium===true)<<7)|(Number(input.primaryVacuumQualified===true)<<8)|(Number(input.primaryMedium!==undefined)<<9)|(Number(input.applyPrimaryMedium===true)<<10)|(Number(input.environmentSource==="none"||input.environmentSource==="authored")<<11)|(Number(input.diagnosticCensus!==undefined)<<31);
   const leaseSerial = input.worldQuery.epochs?.leaseSerial ?? 0;
   const writeWave=(value:number)=>{const u=command.allocateStagingSlice(new Uint32Array([input.frameIndex,input.count,leaseSerial,value]),4,65536);command.copyBufferToBuffer(u.buffer,u.offset,aux.wave,0,16);};
   let boundsReceipt:BoundsPublication|null=null;
   if(p.init){
     boundsReceipt=this.publishBounds(command,input.mediumBounds,leaseSerial,input.query);
     if(!boundsReceipt){command.clearBuffer(s.outgoing,0,input.count*16);return pending("actual medium containment publication unavailable",s.outgoing);}
   }
   const mediumOwner = medium ? (this.mediumOwner ?? (this.mediumOwner = new SecondaryMediumSegment(this.graphics))) : null;
   const buildMediumInput = (rays: GPUBuffer, hits: GPUBuffer, args: GPUBuffer, map: GPUBuffer | null) => ({
     rays,
     hits,
     paths: s.paths,
     map,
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
       command.clearBuffer(s.outgoing, 0, input.count * 16);
       return pending("actual medium segment pending", s.outgoing);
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
     const generator = map ? p.continuedDirect : p.direct;
     const extra = sourceGroups(generator);
     if (!extra) {
       return { result: s.zeroDirect, ready: false, encode: null };
     }
     const plan = local.prepareCustom(command, {
       query: input.query,
       capacity: input.count,
       dispatch: args,
       dispatchOffset: 16,
       generate: generator,
       entries: (requests, results, localArgs) => [
         ...(!map ? [{ binding: 0, resource: { buffer: args, size: 16 } }] : []),
         { binding: 1, resource: { buffer: aux.wave } },
         { binding: 2, resource: { buffer: rays } },
         { binding: 3, resource: { buffer: requests } },
         { binding: 4, resource: { buffer: results } },
         { binding: 5, resource: { buffer: localArgs } },
         { binding: 6, resource: { buffer: grid!.uniform } },
         { binding: 7, resource: { buffer: grid!.records } },
         { binding: 8, resource: { buffer: grid!.gridData } },
         { binding: 9, resource: { buffer: hits } },
         { binding: 10, resource: { buffer: exact, size: input.count * recordBytes } },
         { binding: 11, resource: { buffer: s.paths } },
         ...(map ? [{ binding: 12, resource: { buffer: map } }, { binding: 13, resource: { buffer: args, size: 16 } }] : []),
         ...(dielectric && boundsReceipt ? [{ binding: 14, resource: { buffer: boundsReceipt.buffer, size: boundsReceipt.size } }] : [])
       ],
       ...(extra.length ? { extraGroups: () => extra } : {})
     });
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
   // Bit 2 (directReady) is only inspected by seed/continuedSeed; p.init, p.first,
   // and p.direct/p.continuedDirect do not read bit 2, so one staging upload before
   // the coalesced compute pass serves the entire chunk without mid-pass copies.
   writeWave(initialPlan.ready ? flags | (Number(directDemand) << 2) : flags);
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
   const cacheEntries:GPUBindGroupEntry[]=cache?[cache.keys,cache.life,cache.geometry,cache.material,cache.indirect,cache.sun,cache.worldUniform,cache.local].map((buffer,binding)=>({binding,resource:{buffer}})):[];
   const gridEntries:GPUBindGroupEntry[]=grid?[{binding:0,resource:{buffer:grid.uniform}},{binding:1,resource:{buffer:grid.records}},{binding:2,resource:{buffer:grid.gridData}}]:[];
   const groups=(pipe:GPUComputePipeline)=>({cache:this.bindingGroup(pipe,1,{entries:cacheEntries}),env:this.bindingGroup(pipe,2,{entries:envEntries}),
     source:grid?this.bindingGroup(pipe,3,{entries:gridEntries}):null});
   const firstGroups=groups(p.first),termGroups=groups(p.terminal);
   const bindTerminal=(pipe:GPUComputePipeline,args:GPUBuffer,rays:GPUBuffer,hits:GPUBuffer,legacy:GPUBufferBinding,exact:GPUBuffer,map:GPUBuffer|null)=>this.bindingGroup(pipe,0,{entries:[
     {binding:0,resource:{buffer:args,size:16}},{binding:1,resource:{buffer:rays}},{binding:2,resource:{buffer:hits}},
     {binding:3,resource:legacy},{binding:4,resource:{buffer:aux.wave}},{binding:5,resource:{buffer:s.outgoing}},{binding:6,resource:{buffer:s.paths}},
     ...(map?[{binding:7,resource:{buffer:map}},{binding:8,resource:{buffer:args,size:16}},{binding:9,resource:{buffer:exact,size:input.count*recordBytes}}]:
       [{binding:7,resource:{buffer:exact,size:input.count*recordBytes}},{binding:8,resource:{buffer:input.primaryOrigins??s.zeroOrigins}}])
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
   const seed = (
     rays: GPUBuffer,
     hits: GPUBuffer,
     exact: GPUBuffer,
     args: GPUBuffer,
     map: GPUBuffer | null,
     parity: number,
     localResult: GPUBuffer,
     sharedPass?: GPUComputePassEncoder
   ) => {
     const dstArgs = s.args[parity]!;
     const dstRays = s.rays[parity]!;
     const dstMap = s.maps[parity]!;
     const pipeline = map ? p.continuedSeed : p.seed;
     const mediumGroup =
       medium && input.fog && physical
         ? this.mediumOwner?.directGroup(command, pipeline, input.fog, physical, 1)
         : null;
     if (medium && !mediumGroup) {
       return;
     }
     if (sharedPass !== undefined) {
       sharedPass.setPipeline(p.resetArgs);
       sharedPass.setBindGroup(
         0,
         this.bindingGroup(p.resetArgs, 0, { entries: [{ binding: 0, resource: { buffer: dstArgs } }] })
       );
       sharedPass.dispatchWorkgroups(1);
     } else {
       command.copyBufferToBuffer(s.resetArgs, 0, dstArgs, 0, 48);
     }
     const pass =
       sharedPass ??
       command.beginComputePass({ label: "Shared secondary compact physical continuation" }, 400);
     pass.setPipeline(pipeline);
     pass.setBindGroup(
       0,
       this.bindingGroup(pipeline, 0, {
         entries: [
           ...(!map ? [{ binding: 0, resource: { buffer: args, size: 16 } }] : []),
           { binding: 1, resource: { buffer: aux.wave } },
           { binding: 2, resource: { buffer: rays } },
           { binding: 3, resource: { buffer: hits } },
           { binding: 4, resource: { buffer: exact, size: input.count * recordBytes } },
           { binding: 5, resource: { buffer: localResult } },
           { binding: 6, resource: { buffer: s.paths } },
           { binding: 7, resource: { buffer: dstRays } },
           { binding: 8, resource: { buffer: dstMap } },
           { binding: 9, resource: { buffer: dstArgs } },
           { binding: 10, resource: { buffer: s.outgoing } },
           ...(map
             ? [
                 { binding: 11, resource: { buffer: map } },
                 { binding: 12, resource: { buffer: args, size: 16 } }
               ]
             : dielectric
               ? [{ binding: 13, resource: { buffer: input.primaryOrigins ?? s.zeroOrigins } }]
               : []),
           ...(dielectric && boundsReceipt
             ? [{ binding: 14, resource: { buffer: boundsReceipt.buffer, size: boundsReceipt.size } }]
             : [])
         ]
       })
     );
     if (mediumGroup) {
       pass.setBindGroup(1, mediumGroup);
     }
     pass.dispatchWorkgroupsIndirect(args, 16);
     if (!sharedPass) {
       pass.end();
     }
     const tail =
       sharedPass ?? command.beginComputePass({ label: "Shared secondary actual compact padding" }, 400);
     tail.setPipeline(p.tail);
     tail.setBindGroup(
       0,
       this.bindingGroup(p.tail, 0, {
         entries: [
           { binding: 0, resource: { buffer: dstRays } },
           { binding: 1, resource: { buffer: dstArgs, size: 16 } }
         ]
       })
     );
     tail.dispatchWorkgroups(1);
     if (!sharedPass) {
       tail.end();
     }
   };
   const receiptMode=(input.gateActualCountClear??this.gateActualCountClear)?"actual-count":"admitted-capacity";
   const record=(waves:number)=>{
     const pendingBounds = this.pendingBoundsReceipt?.commandId === command.id ? this.pendingBoundsReceipt : null;
     const allocDelta = Number(boundsReceipt?.allocated===true) + (pendingBounds?.allocations ?? 0);
     const uploadDelta = Number(boundsReceipt?.uploaded===true) + (pendingBounds?.uploads ?? 0);
     if (pendingBounds) {
       this.pendingBoundsReceipt = null;
     }
     const r=this.lastCommandReceipt;
     if(r?.commandId===command.id&&r.mode===receiptMode){r.chunks++;r.admittedCount+=input.count;r.serviceWaves+=waves;r.encodedServiceWaves+=waves;r.boundsAllocations+=allocDelta;r.boundsUploads+=uploadDelta;}
     else{this.lastCommandReceipt={commandId:command.id,mode:receiptMode,chunks:1,admittedCount:input.count,serviceWaves:waves,encodedServiceWaves:waves,actualCompactWork:"gpu-indirect-unread",boundsAllocations:allocDelta,boundsUploads:uploadDelta,...(input.mediumBounds?{boundsSource:{complete:input.mediumBounds.complete,boxes:input.mediumBounds.boxes.length,boundaryComplete:input.mediumBounds.boundary?.complete??null,boundaryBoxes:input.mediumBounds.boundary?.boxes.length??0,source:input.mediumBounds.source}}:{})};command.onAborted.addOne(()=>{if(this.lastCommandReceipt?.commandId===command.id)this.lastCommandReceipt=null;});}
   };
   if (!initialPlan.ready) {
     if (!mediumSegment(input.primaryRays, input.primaryHits, input.primaryArgs, null)) {
       command.clearBuffer(s.outgoing, 0, input.count * 16);
       return pending("actual medium segment pending", s.outgoing);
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
       outgoing: s.outgoing,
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
   const canCoalesce =
     actualClear &&
     contMediumReady &&
     wavePlans[0].ready &&
     wavePlans[1].ready &&
     input.diagnosticCensus === undefined &&
     input.diagnosticFirst === undefined &&
     !Object.prototype.hasOwnProperty.call(command, "beginComputePass") &&
     !giMaterialsEncodeInterposed() &&
     !captureAmortizationOff("revert.transport-shared-exact-pass") &&
     input.query.prepareSharedIndirect(command, input.count, dielectric);

   let activePass: GPUComputePassEncoder | undefined = canCoalesce
     ? command.beginComputePass({ label: "Shared secondary transport" }, 400)
     : undefined;

   if (!mediumSegment(input.primaryRays, input.primaryHits, input.primaryArgs, null, activePass)) {
     activePass?.end();
     command.clearBuffer(s.outgoing, 0, input.count * 16);
     return pending("actual medium segment pending", s.outgoing);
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
   runSourcePlan(initialPlan, activePass);
   const firstParity = input.primaryRays === s.rays[0] ? 1 : 0;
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
   input.diagnosticCensus?.(command,{depth:0,count:input.count,pathWords:giForwardPathBytes(dielectric,medium)/4,dielectric,medium,directDemand,args:input.primaryArgs,hits:input.primaryHits,legacy:input.primaryLegacyStatus.buffer,exact:input.primaryExactMaterials,local:initialPlan.result,paths:s.paths,outgoing:s.outgoing,map:null,nextArgs:s.args[firstParity]!,rays:input.primaryRays,origins:input.primaryOrigins??s.zeroOrigins,bounds:boundsReceipt?.buffer??null,localRequests:local?.diagnosticResources.requests??null,localArgs:local?.diagnosticResources.args??null});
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
       if (!mediumSegment(rays, s.hits, args, map, sharedPass)) {
         blockedReason = "current secondary continuation medium unavailable";
         break;
       }
       const term =
         sharedPass ??
         command.beginComputePass({ label: "Shared secondary actual outgoing response" }, 400);
       term.setPipeline(p.terminal);
       term.setBindGroup(
         0,
         bindTerminal(p.terminal, args, rays, s.hits, { buffer: s.legacy }, s.exactMaterials, map)
       );
       term.setBindGroup(1, termGroups.cache);
       term.setBindGroup(2, termGroups.env);
       if (termGroups.source) {
         term.setBindGroup(3, termGroups.source);
       }
       term.dispatchWorkgroupsIndirect(args, 0);
       if (!sharedPass) {
         term.end();
       }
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
       input.diagnosticCensus?.(command,{depth:encodedWaves,count:input.count,pathWords:giForwardPathBytes(dielectric,medium)/4,dielectric,medium,directDemand,args,hits:s.hits,legacy:s.legacy,exact:s.exactMaterials,local:wavePlan.result,paths:s.paths,outgoing:s.outgoing,map,nextArgs:s.args[1-parity]!,rays,origins:input.primaryOrigins??s.zeroOrigins,bounds:boundsReceipt?.buffer??null,localRequests:local?.diagnosticResources.requests??null,localArgs:local?.diagnosticResources.args??null});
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
       outgoing: s.outgoing,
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
       canCoalesce && input.query.prepareSharedIndirect(command, input.count, dielectric)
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
 retire():void{if(this.closed)return;this.closed=true;this.sourceExactFallback?.retire(this);this.sourceExactFallback=null;this.trackRetire(this.owner?.retire());this.owner=null;this.trackRetire(this.aux?.retire());this.aux=null;for(const local of this.localStates.values()){local.cancelled=true;this.trackRetire(local.task.promise.then(v=>v.retire(),()=>undefined));}this.localStates.clear();this.trackRetire(this.mediumOwner?.retire());this.mediumOwner=null;this.trackRetire(this.boundsOwner?.retire());this.boundsOwner=null;this.boundsPublication=null;this.pendingBoundsReceipt=null;this.bindGroups.clear();this.bindingCommand=null;this.lastCommandReceipt=null;this.lastAdmissionDecision=null;this.lastDomainReceipts.clear();this.commandDomainBatches.clear();this.domainReceiptListeners.clear();}
}

