import {captureAmortizationOff} from "../../devtools/CaptureOverrides.js";
import {giLinkedSecondaryMaterialWgsl,giLinkedCoverageMaterialWgsl} from "../../shaders/gi/gi_linked_scene_material.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GpuNativeMaterialScene } from "../../gpu/GpuNativeMaterialScene.js";
import type { NativeMaterialBindings } from "../../gpu/NativeMaterialBindings.js";
import { PipelineCompilationQueue,PipelineCompilationPriority } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  GI_MATERIAL_QUEUE_WGSL,
  GI_SECONDARY_MATERIAL_QUEUE_WGSL,
  GI_MATERIAL_UNRESOLVED_REASON,
  GI_MATERIAL_UNRESOLVED_TAG,
  GI_SCENE_MATERIAL_BYTES,
  GI_SECONDARY_MATERIAL_BYTES,
  GI_SCENE_MATERIAL_WORKGROUP,
  giSceneMaterialWgsl,giCompactMaterialPacketLayout,giCompactMaterialPacketClassifyWgsl,
} from "../../shaders/gi/gi_scene_material.js";
import { giProgramNeedsSourceHeight,giSourceHeightHitBytes } from "../../shaders/gi/gi_source_height_context.js";
import { GI_SCENE_HIT_BYTES,giSelectedEventQueueBytes } from "../../shaders/gi/gi_scene_query.js";
import { RAY_MATERIAL_INPUT_NAMES } from "../../shaders/native/native_ray_material_context.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import { giCwbvh8LocalMaterialAttributesWgsl } from "../../shaders/gi/gi_cwbvh8.js";
import { GiGpuOwner } from "./GiGpuOwner.js";

type Source = ReturnType<GpuNativeMaterialScene["buildGiMaterialSources"]>[number];
/** Actual geometry-independent Native input contract used by BOTH routed
 *  legacy and exact evaluators. Keep tangent and original footprint validity;
 *  only color/UV channels which cannot be read by these sources are removed.
 *  A graph can use dynamic instance inputs and actual ray context, not guessed
 *  scalar material values. Unknown/texture/product/height inputs stay full. */
export function giNativeGeometryAttributeDemand(program:NativeMaterialBindings["program"]):0|2|3{
  if(!Array.isArray(program.inputs)||!Array.isArray(program.textureQueries)||!Array.isArray(program.productQueries)||
     program.pointHeight===true||giProgramNeedsSourceHeight(program)||program.virtualTextures===true||
     program.textureQueries.some(n=>n!==0)||program.productQueries.some(n=>n!==0))return 0;
  // Untextured Standard graphs often genuinely consume vertex color, but
  // neither UVs nor UV gradients. Preserve real interpolated color as a
  // separate profile rather than treating that entire material as textured.
  if(!program.inputs.every(input=>input.domain==="dynamic"||(input.domain==="geometry"&&(input.name==="vertexColor"||RAY_MATERIAL_INPUT_NAMES.includes(input.name)))))return 0;
  return program.inputs.some(input=>input.domain==="geometry"&&input.name==="vertexColor")?3:2;
}
type Lease = ReturnType<GpuNativeMaterialScene["retainGiResources"]>;
type Route = { readonly bindings: NativeMaterialBindings; readonly bindingSet: number; readonly bases: Uint32Array<ArrayBuffer>; readonly coverageCanonical?:boolean;readonly secondaryCanonical?:boolean;readonly linked?:Readonly<{members:readonly NativeMaterialBindings[];source:string}> };
type Pass = { readonly native:readonly NativeMaterialBindings[];readonly pipeline: GPUComputePipeline; readonly resources: GPUBindGroup; readonly settings: GPUBuffer; readonly bases: GPUBuffer; readonly virtual: boolean; readonly sourceHeight: boolean; readonly linkedSlots?:number; fanoutSettings?: GPUBuffer };
export {giCompactMaterialPacketLayout};
export function giCompactExpandedRouteWords(directory:Uint32Array,routes:readonly {bases:Uint32Array,members:number}[]):Uint32Array{
  const slots=directory.length/2,words=new Uint32Array(slots);let first=0;
  words.fill(GI_MATERIAL_UNRESOLVED_TAG|GI_MATERIAL_UNRESOLVED_REASON.missingSlot);
  for(let r=0;r<routes.length;r++){
    const route=routes[r]!,members=route.members;
    for(let slot=0;slot<slots;slot++)if(directory[slot*2]===r+1){
      const member=members>1?route.bases[slots+slot]!:0;
      if(member<members&&route.bases[slot]!<GI_MATERIAL_UNRESOLVED_TAG)words[slot]=first+member;
    }
    first+=members;
  }
  for(let slot=0;slot<slots;slot++)if((directory[slot*2]!&GI_MATERIAL_UNRESOLVED_TAG)!==0)words[slot]=directory[slot*2]!;
  return words;
}
export interface GiCompactMaterialRouteScratch {readonly payload:GPUBuffer;readonly args:GPUBuffer;readonly classifyArgs:GPUBuffer;readonly capacity:number;readonly routeCount:number;}
type CompactPacketProfile={readonly reset:GPUComputePipeline;readonly classify:GPUComputePipeline;readonly routes:readonly CompactMaterialPass[];readonly table:GPUBuffer;};
type CompactMaterialPass={pipeline:GPUComputePipeline;native:NativeMaterialBindings;resources:GPUBindGroup;settings:GPUBuffer;bases:GPUBuffer;emptyGroup:GPUBindGroup|null};
const compactMaterialPipelines=new WeakMap<GPUDevice,Map<string,Promise<GPUComputePipeline>>>();type QueuePipelines = readonly [
  clearCounters: GPUComputePipeline,
  clearIndirect: GPUComputePipeline,
  classify: GPUComputePipeline,
  finalize: GPUComputePipeline,
  scatter: GPUComputePipeline,
];
const exactClassPipelines = new WeakMap<GPUDevice, Promise<QueuePipelines>>();
const classPipelines = new WeakMap<GPUDevice, Promise<QueuePipelines>>();
const evaluatorPipelines = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();
// Only linked optional PSOs are serialized per physical GPU device. Existing
// independent production PSOs retain their normal compilation scheduling.
const linkedCompilerTail=new WeakMap<GPUDevice,Promise<void>>();
function serialLinked<T>(device:GPUDevice,compile:()=>Promise<T>):Promise<T>{
 const job=(linkedCompilerTail.get(device)??Promise.resolve()).then(compile);
 linkedCompilerTail.set(device,job.then(()=>undefined,()=>undefined));return job;
}
type LinkedPlanEvidence={before:number;planned:number;linkedGroups:number;groups:readonly unknown[];candidates:readonly unknown[];status:string;linkedFinished:number};
let captureLinkedPlan=false;
const linkedPlanEvidence=new WeakMap<GPUDevice,LinkedPlanEvidence>();
const linkedCoveragePlanEvidence=new WeakMap<GPUDevice,LinkedPlanEvidence>();
export function setGiLinkedRoutePlanCapture(enabled:boolean):void{captureLinkedPlan=enabled;}
export function giLinkedRoutePlanEvidence(device:GPUDevice):Readonly<LinkedPlanEvidence>|null{return linkedPlanEvidence.get(device)??null;}
export function giLinkedCoveragePlanEvidence(device:GPUDevice):Readonly<LinkedPlanEvidence>|null{return linkedCoveragePlanEvidence.get(device)??null;}

function routeLayoutSignature(bindings: NativeMaterialBindings): string {
  return bindings.layoutEntries
    .map(
      (entry) =>
        `${entry.binding}:${entry.visibility}:${entry.buffer?.type ?? ""}:${entry.sampler?.type ?? ""}:${entry.texture?.sampleType ?? ""}:${entry.texture?.viewDimension ?? ""}:${entry.storageTexture?.format ?? ""}`
    )
    .join(",");
}

type MaterialBufferEntry={readonly binding:number;readonly resource:GPUBufferBinding};
export interface GiMaterialGroupReceipt {
  readonly commandId:number;
  readonly maxEntries:number;
  status:"encoding"|"submitted"|"aborted"|"failed"|"destroyed";
  encodeCalls:number;
  shadingCalls:number;
  coverageCalls:number;
  sharedPassCalls:number;
  standaloneCalls:number;
  gatedStandaloneCalls:number;gateInitialResets:number;gatedFinalizeDispatches:number;gatedFinalResets:number;nativePasses:number;
  coverageFanoutCalls:number;coverageFanoutDispatches:number;coverageFanoutAvoidedDispatches:number;
  secondaryFanoutCalls:number;secondaryFanoutDispatches:number;secondaryFanoutAvoidedDispatches:number;
  requestCount:number;
  creationCount:number;
  evictionCount:number;
  peakEntries:number;
  retainedEntries:number;
}

/** Cache actual bind groups, not phase-name guesses. Pipeline identity fixes
 * the immutable layout; each binding's underlying buffer identity and exact
 * range fix the resource tuple. Indirect dispatch arguments are not bind
 * resources and remain separately encoded on every call. */
class MaterialCommandGroups {
  private readonly ids=new WeakMap<object,number>();
  private nextId=1;
  private readonly groups=new Map<string,GPUBindGroup>();
  readonly receipt:GiMaterialGroupReceipt;
  constructor(private readonly device:GPUDevice,commandId:number,maxEntries:number){
    this.receipt={commandId,maxEntries,status:"encoding",encodeCalls:0,shadingCalls:0,coverageCalls:0,sharedPassCalls:0,standaloneCalls:0,gatedStandaloneCalls:0,gateInitialResets:0,gatedFinalizeDispatches:0,gatedFinalResets:0,nativePasses:0,coverageFanoutCalls:0,coverageFanoutDispatches:0,coverageFanoutAvoidedDispatches:0,secondaryFanoutCalls:0,secondaryFanoutDispatches:0,secondaryFanoutAvoidedDispatches:0,requestCount:0,creationCount:0,evictionCount:0,peakEntries:0,retainedEntries:0};
  }
  private id(resource:object):number{
    let value=this.ids.get(resource);
    if(value===undefined){value=this.nextId++;this.ids.set(resource,value);}
    return value;
  }
  obtain(pipeline:GPUComputePipeline,index:number,entries:readonly MaterialBufferEntry[]):GPUBindGroup{
    if(this.receipt.status!=="encoding")throw new Error("GI material bind group requested outside its encoding command");
    this.receipt.requestCount++;
    const key=this.id(pipeline)+"/"+index+entries.map(({binding,resource})=>"/"+binding+":"+this.id(resource.buffer)+":"+(resource.offset??0)+":"+(resource.size??-1)).join("");
    const known=this.groups.get(key);
    if(known){this.groups.delete(key);this.groups.set(key,known);return known;}
    const group=this.device.createBindGroup({layout:pipeline.getBindGroupLayout(index),entries});
    this.receipt.creationCount++;
    if(this.groups.size>=this.receipt.maxEntries){
      const first=this.groups.keys().next();
      if(!first.done){this.groups.delete(first.value);this.receipt.evictionCount++;}
    }
    this.groups.set(key,group);
    this.receipt.retainedEntries=this.groups.size;
    this.receipt.peakEntries=Math.max(this.receipt.peakEntries,this.groups.size);
    return group;
  }
  close(status:GiMaterialGroupReceipt["status"]):void{
    if(this.receipt.status==="encoding"||status==="failed")this.receipt.status=status;
    this.groups.clear();
    this.receipt.retainedEntries=0;
  }
}

export interface GiUnresolvedMaterialSlot {
  readonly reason: number;
  readonly unsupportedInputs?: readonly string[];
}

export class GiSceneMaterials extends GiGpuOwner {
  private readonly constants: GPUBuffer;
  private readonly directory: GPUBuffer;
  private readonly tickets: GPUBuffer;
  private readonly queue: GPUBuffer;
  private readonly counters: GPUBuffer;
  private readonly indirect: GPUBuffer;
  private readonly settings: readonly [GPUBuffer, GPUBuffer];
  private readonly passes: readonly [readonly Pass[], readonly Pass[]];
  private readonly compactSlotWords:Uint32Array|null;
  private compactSlotTable:GPUBuffer|null=null;
  readonly virtual: boolean;
  readonly coverageVirtual: boolean;
  private readonly routeHasSourceHeight:boolean;
  private readonly routeSecondaryExtended:boolean;
  private readonly routeSecondaryDielectric:boolean;
  private secondaryProfile:GiSceneMaterials|null=null;
  private attributeDemand:GPUBuffer|null=null;
  private attributeDemandCount=0;
  // Actual ordinary source program's independent height-context admission.
  // Unknown or unrouted slot is 1; a valid ordinary program explicitly proves 0.
  private sourceHeightDemand:GPUBuffer|null=null;
  geometrySourceHeightDemand(command:GPUCommandContext):GPUBuffer|undefined{
    if(!this.valid||!this.sourceHeightDemand)return undefined;
    this.observe(command);return this.sourceHeightDemand;
  }
  get qualifiedAttributeDemandSlots():number{return this.attributeDemandCount;}
  geometryAttributeDemand(command:GPUCommandContext):GPUBuffer|undefined{
    if(!this.valid||!this.attributeDemand||captureAmortizationOff("revert.transport-material-attribute-demand"))return undefined;
    this.observe(command);return this.attributeDemand;
  }
  private secondaryFailure:string|null=null;
  get hasSourceHeight():boolean{return this.routeHasSourceHeight||(this.secondaryProfile?.routeHasSourceHeight??false);}
  /** Optional private exact evaluator profile shares the retained scene
   * publication; no ordinary route, output allocation or extra shader work. */
  get secondaryExact():boolean{return this.exactEvaluator||this.secondaryProfile?.valid===true;}
  get secondaryExtended():boolean{return this.exactEvaluator?this.routeSecondaryExtended:(this.secondaryProfile?.routeSecondaryExtended??false);}
  get secondaryDielectric():boolean{return this.exactEvaluator?this.routeSecondaryDielectric:(this.secondaryProfile?.routeSecondaryDielectric??false);}
  get secondaryRecordBytes():number{return GI_SECONDARY_MATERIAL_BYTES*(this.secondaryExtended?2:1);}
  get secondaryVirtual():boolean{return this.exactEvaluator?this.virtual:(this.secondaryProfile?.virtual??false);}
  get secondaryUnavailableReason():string|null{return this.secondaryFailure;}
  get secondaryRouteCount():number{return this.exactEvaluator?this.routeCounts[0]:this.secondaryProfile?.secondaryRouteCount??0;}
  get secondaryUnresolvedSlots():ReadonlyMap<number,GiUnresolvedMaterialSlot>|null{return this.secondaryProfile?.unresolvedSlots??null;}
  override get byteLength():number{return super.byteLength+(this.secondaryProfile?.byteLength??0);}
  readonly routeCounts: readonly [number, number];
  coverageRouteCensus:Readonly<{before:number;after:number;sourceRows:readonly unknown[]}>|null=null;
  private exactRouteCensus:Readonly<{before:number;after:number;sourceRows:readonly unknown[]}>|null=null;
  get secondaryRouteCensus():Readonly<{before:number;after:number;sourceRows:readonly unknown[]}>|null{return this.exactEvaluator?this.exactRouteCensus:this.secondaryProfile?.secondaryRouteCensus??null;}
  readonly unresolvedSlots: ReadonlyMap<number, GiUnresolvedMaterialSlot>;
  get hasCoverage(): boolean { return this.passes[1].length !== 0; }
  /** Every actual Alpha hit receives one coverage status, including all
   * negative source/footprint reasons. No qualification for queue fallback. */
  hasExclusiveCoverageWriter(feedback:GPUBuffer|undefined,indirect:GPUBuffer|undefined,gate:GPUBuffer|undefined):boolean{
    if(this.coverageVirtual&&feedback===undefined)return false;
    const routes=this.passes[1];
    return routes.length===1||(routes.length>1&&indirect!==undefined&&gate!==undefined&&
      routes.every(route=>route.fanoutSettings!==undefined)&&!captureAmortizationOff("revert.transport-coverage-fanout"));
  }
  get hitCapacity(): number { return Math.min(this.capacity,this.secondaryProfile?.capacity??this.capacity); }
  /** Exclusive in-place evaluation owns no per-ray queue slot. The true
   *  limiting range is the actual hit/material storage binding and device
   *  dispatch size. Queue fallback remains bounded by its existing capacity. */
  private directSpanLimit(phase:0|1):number {
    const routes=this.passes[phase];
    const exclusive=routes.length===1||((phase===1||this.exactEvaluator)&&routes.length>1&&routes.every(r=>r.fanoutSettings!==undefined)&&
      !captureAmortizationOff(phase===1?"revert.transport-coverage-fanout":"revert.transport-secondary-fanout"));
    if(!exclusive)return this.capacity;
    const l=this.device.limits;
    const bytes=Math.min(l.maxStorageBufferBindingSize,l.maxBufferSize);
    const record=phase===0&&this.exactEvaluator?this.secondaryRecordBytes:GI_SCENE_MATERIAL_BYTES;
    let count=Math.floor(Math.min(bytes/Math.max(GI_SCENE_HIT_BYTES,record,GI_SCENE_MATERIAL_BYTES),l.maxComputeWorkgroupsPerDimension*GI_SCENE_MATERIAL_WORKGROUP,0xffffffff));
    if(phase===0&&this.hasSourceHeight){
      count=Math.min(count,Math.floor(bytes/GI_SCENE_HIT_BYTES*2/3));
      if(count>0&&giSourceHeightHitBytes(count,true)>bytes)count--;
    }
    return Math.max(0,count);
  }
  /** Secondary caller must retain actual indirect/gate and no timestamps for fanout.
   *  Callers needing Alpha coverage also check coverageDirectSpanCapacity, unless
   *  the current query has a genuine zero-Alpha proof. */
  get secondaryDirectSpanCapacity():number {
    if(this.exactEvaluator)return this.directSpanLimit(0);
    return this.secondaryProfile?.valid===true?this.secondaryProfile.directSpanLimit(0):this.hitCapacity;
  }
  get coverageDirectSpanCapacity():number{return this.hasCoverage?this.directSpanLimit(1):this.secondaryDirectSpanCapacity;}
  canEncodeDirectSpan(count:number):boolean{return Number.isSafeInteger(count)&&count>=0&&count<=this.secondaryDirectSpanCapacity;}
  get indirectBuffer(): GPUBuffer { return this.indirect; }

  private constructor(
    device: GPUDevice,
    readonly lease: Lease,
    private readonly clearCounters: GPUComputePipeline,
    private readonly clearIndirect: GPUComputePipeline,
    private readonly classify: GPUComputePipeline,
    private readonly finalize: GPUComputePipeline,
    private readonly scatter: GPUComputePipeline,
    routes: readonly [readonly Route[], readonly Route[]],
    pipelines: readonly [readonly GPUComputePipeline[], readonly GPUComputePipeline[]],
    constants: Float32Array<ArrayBuffer>,
    directory: Uint32Array<ArrayBuffer>,
    unresolvedSlots: ReadonlyMap<number, GiUnresolvedMaterialSlot>,
    readonly capacity: number,
    maximumBytes: number,
    accounting?: ResourceAccounting,
    private readonly exactEvaluator=false,
    ownsLease=true
  ) {
    super(device, exactEvaluator?"GI/exact secondary hit":"GI/native hit", maximumBytes, accounting);
    this.routeCounts = [routes[0].length, routes[1].length];
    // Linked evaluators retain every original material member. The representative
    // describes their identical resource layout only, never their optical closure ABI.
    const anyProgram=(route:Route,predicate:(program:NativeMaterialBindings["program"])=>boolean):boolean=>
      route.linked?route.linked.members.some(member=>predicate(member.program)):predicate(route.bindings.program);
    this.routeSecondaryExtended=exactEvaluator&&routes[0].some(r=>anyProgram(r,p=>p.secondaryExtended===true));
    this.routeSecondaryDielectric=exactEvaluator&&routes[0].some(r=>anyProgram(r,p=>p.secondaryDielectric===true));
    this.routeHasSourceHeight=routes[0].some(r=>anyProgram(r,giProgramNeedsSourceHeight));
    this.unresolvedSlots = unresolvedSlots;
    // Frozen source directory -> actual expanded Native member; preserve original
    // unresolved reasons, including linked member distinction. No surface summary.
    this.compactSlotWords=exactEvaluator?giCompactExpandedRouteWords(directory,routes[0].map(r=>({bases:r.bases,members:r.linked?.members.length??1}))):null;
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      const maxRoutes = Math.max(1, routes[0].length, routes[1].length);
      this.constants = this.allocate("constants", constants.byteLength, storage);
      this.directory = this.allocate("route directory", directory.byteLength, storage);
      // Card C C6: O(C) counting prefix-sum scatter replaces O(R * C) queue allocation and removes MAX_ROUTES = 128 cap.
      this.tickets = this.allocate("hit route tickets", capacity * 8, GPUBufferUsage.STORAGE);
      this.queue = this.allocate("compacted hit IDs", capacity * 4, GPUBufferUsage.STORAGE);
      this.counters = this.allocate("route counters & offsets", maxRoutes * 8, storage);
      this.indirect = this.allocate("indirect arguments", maxRoutes * 16, GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      this.settings = [0, 1].map((phase) => {
        const settings = this.allocate("classifier settings", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(settings, 0, Uint32Array.of(routes[phase]!.length, capacity, capacity, phase));
        return settings;
      }) as [GPUBuffer, GPUBuffer];
      this.passes = [0, 1].map((phase) => {
        const singleDirect = routes[phase]!.length === 1 ? 1 : 0;
        return routes[phase]!.map((route, index) => {
          const pipeline = pipelines[phase]![index]!;
          const settings = this.allocate("route settings", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
          const bases = this.allocate("material offsets", route.bases.byteLength, storage);
          device.queue.writeBuffer(settings, 0, Uint32Array.of(index, singleDirect?0xffffffff:capacity, singleDirect, route.linked?route.bases.length/2:0));
          device.queue.writeBuffer(bases, 0, route.bases);
          const resources = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(1), entries: route.bindings.entries,
          });
          return { native:route.linked?.members??[route.bindings],pipeline, settings, bases, resources, linkedSlots:route.linked?route.bases.length/2:undefined, virtual:anyProgram(route,p=>p.virtualTextures===true), sourceHeight:phase===0&&anyProgram(route,giProgramNeedsSourceHeight) };
        });
      }) as [Pass[], Pass[]];
      this.coverageVirtual = routes[1].some(route=>anyProgram(route,p=>p.virtualTextures===true));
      this.virtual = routes[0].some(route=>anyProgram(route,p=>p.virtualTextures===true)) || this.coverageVirtual;
      device.queue.writeBuffer(this.constants, 0, constants);
      device.queue.writeBuffer(this.directory, 0, directory);
      // Register lease release only after all allocations succeed so failed create() calls
      // never double-release or leave partial residue across retries.
      let leaseReleased = false;
      if(ownsLease)this.releases.push(() => {
        if (leaseReleased) return;
        leaseReleased = true;
        lease.release();
      });
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(
    device: GPUDevice,
    lease: Lease,
    sources: readonly Source[],
    capacity: number,
    maximumBytes: number,
    accounting?: ResourceAccounting,
    coverageOnly = false,
    secondarySources?:readonly Source[],
    exactEvaluator=false,
    disableLinked=false
  ): Promise<GiSceneMaterials> {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("GI material capacity must be a positive integer");
    }
    const maxStorageBuffers = device.limits?.maxStorageBuffersPerShaderStage ?? 8;
    // Queue classify binds 5 storage buffers (`hits, directory, tickets, counts, materials`) + 1 uniform (`settings`);
    // route evaluation binds 6 storage buffers in group 0 + 1 optional VT feedback buffer in group 2 + any group 1 storage buffers.
    let requiredStorageBuffers = exactEvaluator?7:6;
    for (const source of sources) {
      const bindingsList = exactEvaluator ? [source.material] : coverageOnly ? [source.coverage] : [source.material, source.coverage];
      for (const bindings of bindingsList) {
        if (bindings === null) continue;
        const group1Storage = bindings.layoutEntries.filter((e) => e.buffer !== undefined && e.buffer.type !== "uniform").length;
        const total = (exactEvaluator?7:6) + group1Storage + (bindings.program.virtualTextures ? 1 : 0);
        if (total > requiredStorageBuffers) {
          requiredStorageBuffers = total;
        }
      }
    }
    if (maxStorageBuffers < requiredStorageBuffers) {
      throw new Error(
        `GI/native hit requires maxStorageBuffersPerShaderStage >= ${requiredStorageBuffers} (got ${maxStorageBuffers})`
      );
    }

    const count = lease.publication.materialSlotCount;
    const directory = new Uint32Array(Math.max(1, count) * 2);
    const defaultMissingWord = (GI_MATERIAL_UNRESOLVED_TAG | GI_MATERIAL_UNRESOLVED_REASON.missingSlot) >>> 0;
    directory.fill(defaultMissingWord);
    const unresolvedSlots = new Map<number, GiUnresolvedMaterialSlot>();
    const routes: [Route[], Route[]] = [[], []];
    const values: Float32Array<ArrayBuffer>[] = [];
    let words = 0;

    for (const source of sources) {
      if (source.slot >= count) {
        throw new RangeError("GI material has no Native directory slot");
      }
      if (!(source.emissionBound >= 0) || !Number.isFinite(source.emissionBound)) {
        throw new RangeError("GI material emission bound must be finite and non-negative");
      }
      if (source.unresolvedReason !== undefined) {
        const reasonWord = (GI_MATERIAL_UNRESOLVED_TAG | (source.unresolvedReason & 0x7fffffff)) >>> 0;
        directory[source.slot * 2] = reasonWord;
        directory[source.slot * 2 + 1] = reasonWord;
        unresolvedSlots.set(source.slot, {
          reason: source.unresolvedReason,
          ...(source.unsupportedInputs !== undefined ? { unsupportedInputs: source.unsupportedInputs } : {}),
        });
        continue;
      }
      for (const phase of (exactEvaluator?([0] as const):coverageOnly ? ([1] as const) : ([0, 1] as const))) {
        const bindings = phase === 0 ? source.material : source.coverage;
        const constants = phase === 0 ? source.materialConstants : source.coverageConstants;
        if (bindings === null || constants === null) {
          const reason =
            phase === 1
              ? GI_MATERIAL_UNRESOLVED_REASON.missingCoverage
              : GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput;
          directory[source.slot * 2 + phase] = (GI_MATERIAL_UNRESOLVED_TAG | reason) >>> 0;
          if (phase === 0) {
            unresolvedSlots.set(source.slot, { reason });
          }
          continue;
        }
        let routeIndex = routes[phase].findIndex(
          (candidate) =>
            (candidate.bindingSet === source.bindingSet||(phase===1&&candidate.coverageCanonical===true&&source.coverageCanonical===true)||(exactEvaluator&&phase===0&&candidate.secondaryCanonical===true&&source.secondaryCanonical===true)) &&
            candidate.bindings.program.key === bindings.program.key &&
            candidate.bindings.program.source === bindings.program.source &&
            candidate.bindings.entries.length === bindings.entries.length &&
            candidate.bindings.entries.every((entry, index) => entry.binding===bindings.entries[index]!.binding&&entry.resource === bindings.entries[index]!.resource)
        );
        if (routeIndex < 0) {
          const bases = new Uint32Array(Math.max(1, count));
          bases.fill(defaultMissingWord);
          const route: Route = { bindings, bindingSet: source.bindingSet, bases,coverageCanonical:phase===1&&source.coverageCanonical===true,secondaryCanonical:exactEvaluator&&phase===0&&source.secondaryCanonical===true };
          routeIndex = routes[phase].length;
          routes[phase].push(route);
        }
        const route = routes[phase][routeIndex]!;
        directory[source.slot * 2 + phase] = routeIndex + 1;
        route.bases[source.slot] = words;
        values.push(constants);
        words += constants.length;
      }
    }

    // Link bounded, physically identical resource profiles only. No source
    // graph substitution: every original evaluator remains its own member.
    // The actual route directory and same compact queue now own groups.
    let linkedGroups=0;
    const linkPhase=exactEvaluator?0:1;const linkedBefore=routes[linkPhase].length;const linkedPlanGroups:unknown[]=[],linkedPlanCandidates:unknown[]=[];
    if(!disableLinked&&!captureAmortizationOff(exactEvaluator?"revert.transport-linked-secondary-routes":"revert.transport-linked-coverage-routes")&&routes[linkPhase].length>1){
      const original=routes[linkPhase].slice(),oldDirectory=directory.slice(),unused=new Set(original.map((_,i)=>i));
      const grouped:Route[]=[];
      const same=(a:Route,b:Route)=>a.bindings.program.virtualTextures===b.bindings.program.virtualTextures&&
        JSON.stringify(a.bindings.layoutEntries)===JSON.stringify(b.bindings.layoutEntries)&&
        a.bindings.entries.length===b.bindings.entries.length&&a.bindings.entries.every((e,i)=>e.binding===b.bindings.entries[i]!.binding&&e.resource===b.bindings.entries[i]!.resource);
      for(let i=0;i<original.length;i++){
        if(!unused.has(i))continue;
        const first=original[i]!;
        // Pair only, and try actual eligible siblings in order; a complex
        // candidate does not prevent a cheaper exact physical sibling.
        let candidates=[i];let linkedSource:string|null=null;
        for(const j of unused){if(j<=i||!same(first,original[j]!))continue;
          const programs=[first.bindings.program,original[j]!.bindings.program];
          const candidate=exactEvaluator?giLinkedSecondaryMaterialWgsl(programs):giLinkedCoverageMaterialWgsl(programs);
          if(captureLinkedPlan)linkedPlanCandidates.push({routes:[i+1,j+1],memberBytes:programs.map(p=>p.source.length),outputs:programs.map(p=>p.outputCount),layout:routeLayoutSignature(first.bindings),accepted:candidate!==null});
          if(candidate){candidates=[i,j];linkedSource=candidate;break;}
        }
        const routeIndex=grouped.length+1;
        if(linkedSource&&candidates.length>1){
          linkedGroups++;
          if(captureLinkedPlan)linkedPlanGroups.push({routes:candidates.map(i=>i+1),linkedBytes:linkedSource.length,memberBytes:candidates.map(i=>original[i]!.bindings.program.source.length)});
          const bases=new Uint32Array(Math.max(1,count)*2);bases.fill(defaultMissingWord,0,count);bases.fill(0xffffffff,count);
          for(let member=0;member<candidates.length;member++){
            const index=candidates[member]!;unused.delete(index);const old=original[index]!;
            for(let slot=0;slot<count;slot++){if(oldDirectory[slot*2+linkPhase]!==index+1)continue;bases[slot]=old.bases[slot]!;bases[count+slot]=member;directory[slot*2+linkPhase]=routeIndex;}
          }
          grouped.push({...first,bases,linked:{members:candidates.map(j=>original[j]!.bindings),source:linkedSource}});
        }else{
          unused.delete(i);for(let slot=0;slot<count;slot++)if(oldDirectory[slot*2+linkPhase]===i+1)directory[slot*2+linkPhase]=routeIndex;
          grouped.push(first);
        }
      }
      routes[linkPhase]=grouped;
    }
    const linkedEvidence:LinkedPlanEvidence|null=captureLinkedPlan?{before:linkedBefore,planned:routes[linkPhase].length,linkedGroups,groups:linkedPlanGroups,candidates:linkedPlanCandidates,status:disableLinked?"fallback-original":"planned",linkedFinished:0}:null;
    if(linkedEvidence)(exactEvaluator?linkedPlanEvidence:linkedCoveragePlanEvidence).set(device,linkedEvidence);

    // The direct evaluator reads the same per-phase unresolved reasons as the classifier.
    for (const phase of [0, 1] as const) {
      if (routes[phase].length !== 1) continue;
      const singleBases = routes[phase][0]!.bases;
      for (let slot = 0; slot < count; slot++) {
        const dirWord = directory[slot * 2 + phase]!;
        if ((dirWord & GI_MATERIAL_UNRESOLVED_TAG) !== 0) {
          singleBases[slot] = dirWord;
        }
      }
    }

    // Small exact-source domains need no global ticket/scatter queue per
    // bounce. Every real slot has one exclusive writer; route zero alone
    // owns missing/invalid sources. Other programs do not touch nonmembers.
    // Wider domains retain the exact, compact counting-scatter fallback.
    const fanoutPhase=exactEvaluator?0:1;
    const fanoutRoutes=routes[fanoutPhase];
    if(fanoutRoutes.length>1&&fanoutRoutes.length<=4){
      for(let slot=0;slot<count;slot++){
        const d=directory[slot*2+fanoutPhase]!;
        for(let index=0;index<fanoutRoutes.length;index++){
          if(d===index+1)continue;
          fanoutRoutes[index]!.bases[slot]=index===0&&(d&GI_MATERIAL_UNRESOLVED_TAG)!==0?d:
            index===0&&d===0?defaultMissingWord:0xffffffff;
        }
      }
    }

    // Pre-flight total GPU byte check against `maximumBytes` BEFORE compiling or allocating buffers so
    // an oversized generation fails atomically with 0 leaked buffers or stale cache mutation.
    const maxRoutes = Math.max(1, routes[0].length, routes[1].length);
    const totalRoutePasses = routes[0].length + routes[1].length;
    const totalRouteBaseBytes=routes.flat().reduce((sum,route)=>sum+route.bases.byteLength,0);
    // Enlarged optional exact source queues are admitted from actual route
    // bytes, not an arbitrary number. Preserve original capacity/diagnostic
    // failure semantics; only the optional wider stride may be reduced.
    const fixedBytes=Math.max(1,words)*4+directory.byteLength+maxRoutes*8+maxRoutes*16+32+totalRoutePasses*16+totalRouteBaseBytes;
    if(capacity>98304){
      const bound=Math.floor(Math.max(0,maximumBytes-fixedBytes)/12/24576)*24576;
      capacity=Math.max(98304,Math.min(capacity,bound));
    }
    const estimatedBytes =
      Math.max(1, words) * 4 +
      directory.byteLength +
      capacity * 8 +
      capacity * 4 +
      maxRoutes * 8 +
      maxRoutes * 16 +
      32 +
      totalRoutePasses * 16 + totalRouteBaseBytes;
    if (estimatedBytes > maximumBytes) {
      throw new RangeError(`GI/native hit exceeds its byte budget (${estimatedBytes} > ${maximumBytes})`);
    }

    const classCache=exactEvaluator?exactClassPipelines:classPipelines;
    let classifier = classCache.get(device);
    if (classifier === undefined) {
      const compile = PipelineCompilationQueue.forDevice(device);
      const module = device.createShaderModule({ code: exactEvaluator?GI_SECONDARY_MATERIAL_QUEUE_WGSL:GI_MATERIAL_QUEUE_WGSL });
      classifier = Promise.all([
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material clear counters", layout: "auto", compute: { module, entryPoint: "gi_clear_material_counters" } }),
          { label: "GI material clear counters", caller: "GiSceneMaterials" }
        ),
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material clear indirect", layout: "auto", compute: { module, entryPoint: "gi_clear_material_indirect" } }),
          { label: "GI material clear indirect", caller: "GiSceneMaterials" }
        ),
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material classify", layout: "auto", compute: { module, entryPoint: "gi_classify_material" } }),
          { label: "GI material classify", caller: "GiSceneMaterials" }
        ),
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material finalize", layout: "auto", compute: { module, entryPoint: "gi_finalize_material" } }),
          { label: "GI material finalize", caller: "GiSceneMaterials" }
        ),
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material scatter", layout: "auto", compute: { module, entryPoint: "gi_scatter_material" } }),
          { label: "GI material scatter", caller: "GiSceneMaterials" }
        ),
      ]);
      classCache.set(device, classifier);
      void classifier.catch(() => { classCache.delete(device); });
    }

    const constants = new Float32Array(Math.max(1, words));
    let offset = 0;
    for (const value of values) {
      constants.set(value, offset);
      offset += value.length;
    }
    let cached = evaluatorPipelines.get(device);
    if (cached === undefined) {
      cached = new Map();
      evaluatorPipelines.set(device, cached);
    }
    const compileRoute=(phase:number,{bindings,linked}:Route):Promise<GPUComputePipeline>=>{
      const key = `${phase}/${exactEvaluator?"exact-secondary":"legacy"}/${bindings.program.virtualTextures ? "vt" : "std"}/${bindings.program.key}/${routeLayoutSignature(bindings)}`+(linked?"|linked|"+linked.source:"");
      let pipeline = cached!.get(key);
      if (pipeline === undefined) {
        pipeline = PipelineCompilationQueue.forDevice(device).run(() => {
          const visibility = GPUShaderStage.COMPUTE;
          const groups = [device.createBindGroupLayout({ entries: Array.from({ length: exactEvaluator?8:7 }, (_, binding) => ({
            binding, visibility, buffer: { type: binding === 6 ? "uniform" : binding === 5 || binding===7 ? "storage" : "read-only-storage" },
          })) }), device.createBindGroupLayout({ entries: bindings.layoutEntries })];
          if (bindings.program.virtualTextures) {
            groups.push(device.createBindGroupLayout({ entries: [{ binding: 1, visibility, buffer: { type: "storage" } }] }));
          }
          return device.createComputePipelineAsync({
            label: "GI native hit route", layout: device.createPipelineLayout({ bindGroupLayouts: groups }), compute: {
              module: device.createShaderModule({ code: linked?.source??giSceneMaterialWgsl(bindings.program, phase === 1, exactEvaluator) }), entryPoint: "gi_evaluate_material",
            },
          });
        }, { label: linked?"GI native exact linked pair":"GI native hit route", caller:"GiSceneMaterials",
          priority:linked?PipelineCompilationPriority.Background:PipelineCompilationPriority.Normal });
        cached!.set(key, pipeline);
        void pipeline.catch(() => { cached!.delete(key); });
      }
      return pipeline;
    };
    const jobs=routes.map((phaseRoutes,phase)=>phaseRoutes.map(route=>route.linked?null:compileRoute(phase,route)));
    // Do not overlap any linked pair with this owner's normal route or
    // classifier compilation. Native compiler memory is substantially larger
    // than source bytes; even different optional pairs never overlap across
    // material publications on this GPU. Unrelated jobs retain normal queue.
    let linkedSequence:Promise<void>=Promise.all([classifier,...jobs.flat().filter((p):p is Promise<GPUComputePipeline>=>p!==null)]).then(()=>undefined);
    for(let phase=0;phase<routes.length;phase++)for(let i=0;i<routes[phase]!.length;i++){
      const route=routes[phase]![i]!;if(!route.linked)continue;
      const start=linkedSequence.then(()=>serialLinked(device,()=>{
        if(linkedEvidence)linkedEvidence.status="compiling-one-linked-pair";
        return compileRoute(phase,route);
      }));
      jobs[phase]![i]=start;
      linkedSequence=start.then(()=>{if(linkedEvidence)linkedEvidence.linkedFinished++;});
    }
    // The per-owner chain may reject; all jobs below observe the same failure.
    void linkedSequence.catch(()=>undefined);
    const pending=jobs.map(phase=>Promise.all(phase.map(p=>p!)));
    const compiled=await Promise.all([classifier,pending[0]!,pending[1]!]).catch(error=>{
      if(linkedGroups>0)return null;
      throw error;
    });
    // Compiler/device qualification is authoritative. Retry the same exact
    // original programs if optional linkage failed, before GPU allocations.
    if(compiled===null){if(linkedEvidence)linkedEvidence.status="link-failed-original-fallback";return GiSceneMaterials.create(device,lease,sources,capacity,maximumBytes,accounting,coverageOnly,secondarySources,exactEvaluator,true);}
    if(linkedEvidence)linkedEvidence.status="compiled";
    const [[clearCounters,clearIndirect,classify,finalize,scatter],shading,coverage]=compiled;
    const result=new GiSceneMaterials(
      device,
      lease,
      clearCounters,
      clearIndirect,
      classify,
      finalize,
      scatter,
      routes,
      [shading, coverage],
      constants,
      directory,
      unresolvedSlots,
      capacity,
      maximumBytes,
      accounting,
      exactEvaluator,
      !exactEvaluator
    );
    if(secondarySources!==undefined&&!exactEvaluator&&!coverageOnly){
      try{
        // Same immutable Native lease is retained by the sole world owner.
        // This private optional compartment has separate exact route constants
        // and queue ranges, because source resource routes may be different.
        const profile=await GiSceneMaterials.create(device,lease,secondarySources,capacity,
          maximumBytes-result.byteLength,accounting,false,undefined,true);
        result.secondaryProfile=profile;
        result.releases.push(()=>{profile.destroy();result.secondaryProfile=null;});
      }catch(error){
        // Legacy route remains genuinely valid, exact profile does not.
        result.secondaryFailure=String(error instanceof Error?error.message:error);
      }
    }
    if(!exactEvaluator&&!coverageOnly){
      const height=new Uint32Array(directory.length/2);height.fill(1);
      for(const source of sources){
        const program=source.material?.program;
        if(!program||!source.materialConstants||source.unresolvedReason!==undefined||
          directory[source.slot*2]===0||directory[source.slot*2]!>=0x80000000)continue;
        const needsHeight=program.pointHeight===true||giProgramNeedsSourceHeight(program);
        // Rigid invariant packed material requires actual stable local
        // inputs and no footprint/view/resource/dynamic dependency.
        const rigid=!needsHeight&&!program.virtualTextures&&!program.instanceInputs&&
          program.textureQueries.every(n=>n===0)&&program.productQueries.every(n=>n===0)&&
          program.inputs.every(i=>i.domain==="geometry"&&["uv0","uv1","uv2","vertexColor","_eeSourceObjectPosition"].includes(i.name));
        height[source.slot]=Number(needsHeight)|(rigid?2:0);
      }
      let table:GPUBuffer|undefined;
      try{
        table=result.allocate("actual material source-height demand",Math.max(height.byteLength,4),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(table,0,height.length?height:new Uint32Array([1]));result.sourceHeightDemand=table;
      }catch{if(table)result.releaseUnsubmitted([table]);}
    }
    // Material owner publishes one immutable proof per actual source handle.
    // Where a separate exact source profile exists both source programs must
    // prove the same compact geometry consumption; failed profiles keep full.
    if(!exactEvaluator&&!coverageOnly&&(!secondarySources||result.secondaryProfile?.valid===true)){
      const demand=new Uint32Array(directory.length/2);
      const exactBySlot=secondarySources?new Map(secondarySources.map(source=>[source.slot,source])):null;
      for(const source of sources){
        const exact=exactBySlot?.get(source.slot);
        if(source.unresolvedReason!==undefined||!source.material||!source.materialConstants||
           directory[source.slot*2]===0||directory[source.slot*2]!>=0x80000000||
           (exactBySlot&&(!exact||exact.unresolvedReason!==undefined||!exact.material||!exact.materialConstants||
             giNativeGeometryAttributeDemand(exact.material.program)===0)))continue;
        const legacy=giNativeGeometryAttributeDemand(source.material.program);
        const secondary=exact?giNativeGeometryAttributeDemand(exact.material!.program):legacy;
        // The same global facts may feed both actual source profiles. Their
        // required channels form a union, not whichever compiled first.
        demand[source.slot]=legacy===0||secondary===0?0:Math.max(legacy,secondary);
      }
      const count=demand.reduce((n,v)=>n+Number(v!==0),0);
      if(count>0){
        let table:GPUBuffer|undefined;
        try{
          table=result.allocate("actual material geometry attribute demand",demand.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
          device.queue.writeBuffer(table,0,demand);
          result.attributeDemand=table;result.attributeDemandCount=count;
        }catch{if(table)result.releaseUnsubmitted([table]);}
      }
    }
    if(sources.some(source=>source.coverageOriginal!==undefined)){
      const old:{bindingSet:number;bindings:NativeMaterialBindings}[]=[];
      const resourceIds=new Map<object,number>(),rid=(resource:object)=>{let id=resourceIds.get(resource);if(id===undefined){id=resourceIds.size+1;resourceIds.set(resource,id);}return id;};
      const sourceRows=sources.flatMap(source=>{
        if(!source.coverageOriginal||!source.coverage)return [];
        const before=source.coverageOriginal,after=source.coverage;
        let oldIndex=old.findIndex(route=>route.bindingSet===source.bindingSet&&route.bindings.program.key===before.program.key&&
          route.bindings.program.source===before.program.source&&route.bindings.entries.length===before.entries.length&&
          route.bindings.entries.every((e,i)=>e.binding===before.entries[i]!.binding&&e.resource===before.entries[i]!.resource));
        if(oldIndex<0){oldIndex=old.length;old.push({bindingSet:source.bindingSet,bindings:before});}
        const signature=(b:NativeMaterialBindings)=>({programBytes:b.program.source.length,inputCount:b.program.inputCount,textureQueries:b.program.textureQueries,
          layout:routeLayoutSignature(b),resources:b.entries.map(e=>({binding:e.binding,id:rid(e.resource as object)}))});
        return [{slot:source.slot,bindingSet:source.bindingSet,beforeRoute:oldIndex+1,afterRoute:directory[source.slot*2+1],canonical:source.coverageCanonical===true,before:signature(before),after:signature(after)}];
      });
      result.coverageRouteCensus=Object.freeze({before:old.length,after:routes[1].length,sourceRows:Object.freeze(sourceRows)});
    }
    if(exactEvaluator&&sources.some(source=>source.secondaryOriginal!==undefined)){
      const old:{bindingSet:number;bindings:NativeMaterialBindings}[]=[];
      const sourceRows=sources.flatMap(source=>{
        const before=source.secondaryOriginal,after=source.material;if(!before||!after)return [];
        let index=old.findIndex(r=>r.bindingSet===source.bindingSet&&r.bindings.program.key===before.program.key&&
          r.bindings.program.source===before.program.source&&r.bindings.entries.length===before.entries.length&&
          r.bindings.entries.every((e,i)=>e.binding===before.entries[i]!.binding&&e.resource===before.entries[i]!.resource));
        if(index<0){index=old.length;old.push({bindingSet:source.bindingSet,bindings:before});}
        return [{slot:source.slot,beforeRoute:index+1,afterRoute:directory[source.slot*2],canonical:source.secondaryCanonical===true}];
      });
      result.exactRouteCensus=Object.freeze({before:old.length,after:routes[0].length,sourceRows:Object.freeze(sourceRows)});
    }
    result.enableDirectFanout();
    return result;
  }

  private readonly compactRoutes=new Map<string,readonly CompactMaterialPass[]>();
  private readonly compactPacketProfiles=new Map<string,CompactPacketProfile>();
  private readonly compactSelectedProfiles=new Map<string,Readonly<{reset:GPUComputePipeline;classify:GPUComputePipeline}>>();
  private readonly compactSelectedPending=new Map<string,Promise<boolean>>();
  /** Only actual raster-primary fallback lanes; existing Native packet
   * members and resources are shared, preserving already-written raster
   * material and extension slots. No replacement or extra material owner. */
  compactSelectedReady(query:GiSceneQuery):boolean{
    if(!this.exactEvaluator)return this.secondaryProfile?.valid===true&&this.secondaryProfile.compactSelectedReady(query);
    return this.valid&&this.compactSelectedProfiles.has(this.compactKey(query));
  }
  prepareCompactSelected(query:GiSceneQuery):Promise<boolean>{
    if(!this.exactEvaluator)return this.secondaryProfile?.valid===true?this.secondaryProfile.prepareCompactSelected(query):Promise.resolve(false);
    const key=this.compactKey(query),profile=this.compactPacketProfiles.get(key),device=this.device;
    if(!this.valid||!profile||device.limits.maxStorageBuffersPerShaderStage<8)return Promise.resolve(false);
    if(this.compactSelectedProfiles.has(key))return Promise.resolve(true);
    const old=this.compactSelectedPending.get(key);if(old)return old;
    const module=device.createShaderModule({code:giCompactMaterialPacketClassifyWgsl(profile.routes.length,true)});
    const queue=PipelineCompilationQueue.forDevice(device),label="Current actual raster material fallback packets";
    const promise=Promise.all(["gi_reset_packets","gi_classify_packets"].map(entryPoint=>queue.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module,entryPoint}}),{label,caller:"GiSceneMaterials",priority:PipelineCompilationPriority.Normal}))).then(([reset,classify])=>{
      if(this.valid&&reset&&classify){this.compactSelectedProfiles.set(key,{reset,classify});return true;}return false;
    },()=>false).finally(()=>this.compactSelectedPending.delete(key));this.compactSelectedPending.set(key,promise);return promise;
  }
  private readonly compactGeometryGroups=new WeakMap<GPUCommandContext,Map<GiSceneQuery,Map<GPUComputePipeline,GPUBindGroup>>>();
  private readonly compactPending=new Map<string,Promise<boolean>>();
  private compactGeometryHeight=false;
  private compactKey(query:GiSceneQuery):string{return `${query.residentBankCount}/${query.hasWindGeometry}/${this.compactGeometryHeight||this.hasSourceHeight}`;}
  compactExactReady(query:GiSceneQuery):boolean{
    if(!this.exactEvaluator)return this.secondaryProfile?.valid===true&&this.secondaryProfile.compactExactReady(query);
    return this.valid&&this.compactRoutes.has(this.compactKey(query));
  }
  compactRoutePacketCount(query:GiSceneQuery):number{
    if(!this.exactEvaluator)return this.secondaryProfile?.valid===true?this.secondaryProfile.compactRoutePacketCount(query):0;
    return this.valid?(this.compactPacketProfiles.get(this.compactKey(query))?.routes.length??0):0;
  }
  /** Actual direct membership only. Each current Native route member gets the
   * same source graph/resources and local packed-geometry decode; no substitute
   * evaluator and no duplicate global material owner. */
  prepareCompactExact(query:GiSceneQuery,_sourceHeight=false):Promise<boolean>{
    if(!this.exactEvaluator)return this.secondaryProfile?.valid?this.secondaryProfile.prepareCompactExact(query,_sourceHeight||this.hasSourceHeight):Promise.resolve(false);
    this.compactGeometryHeight=this.compactGeometryHeight||_sourceHeight||this.hasSourceHeight;
    const key=this.compactKey(query);if(this.compactRoutes.has(key))return Promise.resolve(true);
    const pending=this.compactPending.get(key);if(pending)return pending;
    const routes=this.passes[0],geometry=query.geometryAttributeResources;
    if(!this.valid||!geometry||routes.length===0||routes.length>4||(routes.length>1&&routes.some(r=>!r.fanoutSettings)))return Promise.resolve(false);
    const device=this.device,bankCount=geometry.bankCount,wpo=query.hasWindGeometry;
    if(device.limits.maxBindGroups<4)return Promise.resolve(false);
    const task=(async()=>{
      const compiled:{pipeline:GPUComputePipeline;native:NativeMaterialBindings;route:Pass;index:number;member:number}[]=[];
      let cache=compactMaterialPipelines.get(device);if(!cache){cache=new Map();compactMaterialPipelines.set(device,cache);}
      for(let index=0;index<routes.length;index++){
        const route=routes[index]!;
        for(let member=0;member<route.native.length;member++){
          const native=route.native[member]!;const program=native.program;
          const storage=6+bankCount+2+Number(wpo)+Number(program.virtualTextures===true)+native.layoutEntries.filter(x=>x.buffer&&x.buffer.type!=="uniform").length;
          if(storage>device.limits.maxStorageBuffersPerShaderStage)return false;
          const height=this.compactGeometryHeight||this.hasSourceHeight||giProgramNeedsSourceHeight(program),demand=giNativeGeometryAttributeDemand(program);
          const cacheKey=`${key}/${program.key}/${routeLayoutSignature(native)}/${height}/${demand}`;
          let pipeline=cache.get(cacheKey);
          if(!pipeline){
            const create=()=>{
              const v=GPUShaderStage.COMPUTE;
              const g0=device.createBindGroupLayout({entries:[0,1,2,3,4,5,6].map(binding=>({binding,visibility:v,buffer:{type:binding===5?"uniform":binding===0||binding===4||binding===6?"storage":"read-only-storage"}}))});
              const g1=device.createBindGroupLayout({entries:native.layoutEntries});
              const g2=device.createBindGroupLayout({entries:program.virtualTextures?[{binding:1,visibility:v,buffer:{type:"storage"}}]:[]});
              const g3entries:GPUBindGroupLayoutEntry[]=[...Array.from({length:bankCount},(_,binding)=>({binding,visibility:v,buffer:{type:"read-only-storage" as const}})),{binding:4,visibility:v,buffer:{type:"read-only-storage"}},{binding:5,visibility:v,buffer:{type:"read-only-storage"}}];
              if(wpo)g3entries.push({binding:10,visibility:v,buffer:{type:"read-only-storage"}},{binding:11,visibility:v,buffer:{type:"uniform"}},{binding:12,visibility:v,texture:{sampleType:"float",viewDimension:"2d"}},{binding:13,visibility:v,sampler:{type:"filtering"}});
              const g3=device.createBindGroupLayout({entries:g3entries});
              const source=giSceneMaterialWgsl(program,false,true,giCwbvh8LocalMaterialAttributesWgsl(bankCount,wpo,height,demand));
              return device.createComputePipelineAsync({label:"GI compact exact Native event",layout:device.createPipelineLayout({bindGroupLayouts:[g0,g1,g2,g3]}),compute:{module:device.createShaderModule({code:source}),entryPoint:"gi_evaluate_material"}});
            };
            pipeline=PipelineCompilationQueue.forDevice(device).run(create,{label:"GI compact exact Native material event",caller:"GiSceneMaterials",priority:PipelineCompilationPriority.Normal});cache.set(cacheKey,pipeline);void pipeline.catch(()=>cache!.delete(cacheKey));
          }
          compiled.push({pipeline:await pipeline,native,route,index,member});
        }
      }
      if(!this.valid)return false;
      const allocated:GPUBuffer[]=[];const output:CompactMaterialPass[]=[];
      try{
        for(const item of compiled){
          const settings=this.allocate("compact actual Native member settings",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);allocated.push(settings);
          device.queue.writeBuffer(settings,0,Uint32Array.of(item.index,0xffffffff,item.route.linkedSlots?item.member+1:0,item.route.linkedSlots??0));
          output.push({pipeline:item.pipeline,native:item.native,resources:device.createBindGroup({layout:item.pipeline.getBindGroupLayout(1),entries:item.native.entries}),settings,bases:item.route.bases,emptyGroup:item.native.program.virtualTextures?null:device.createBindGroup({layout:item.pipeline.getBindGroupLayout(2),entries:[]})});
        }
        this.compactRoutes.set(key,output);
        await this.prepareCompactPacketProfile(key,query,compiled,output).catch(()=>undefined);
        return true;
      }catch{this.releaseUnsubmitted(allocated);return false;}
    })().catch(()=>false).finally(()=>this.compactPending.delete(key));
    this.compactPending.set(key,task);return task;
  }
  /** Packet PSOs retain the exact same evaluator and resources. Their only
   * difference is actual route-member index selection rather than whole span
   * scans; lack of capability or resource admission retains the direct PSO. */
  private async prepareCompactPacketProfile(key:string,query:GiSceneQuery,compiled:readonly {pipeline:GPUComputePipeline;native:NativeMaterialBindings;route:Pass;index:number;member:number}[],original:readonly CompactMaterialPass[]):Promise<void>{
    const routes=compiled.length,device=this.device,bankCount=query.residentBankCount,wpo=query.hasWindGeometry;
    if(routes<1||routes>8||!this.compactSlotWords||device.limits.maxComputeInvocationsPerWorkgroup<256||device.limits.maxComputeWorkgroupSizeX<256||device.limits.maxStorageBuffersPerShaderStage<7)return;
    if(compiled.some(({native})=>7+bankCount+2+Number(wpo)+Number(native.program.virtualTextures===true)+native.layoutEntries.filter(x=>x.buffer&&x.buffer.type!=="uniform").length>device.limits.maxStorageBuffersPerShaderStage))return;
    const label="GI actual Native route packet";
    const compile=PipelineCompilationQueue.forDevice(device);
    const classifyModule=device.createShaderModule({code:giCompactMaterialPacketClassifyWgsl(routes)});
    const [reset,classify]=await Promise.all(["gi_reset_packets","gi_classify_packets"].map(entryPoint=>compile.run(()=>device.createComputePipelineAsync({label:label+entryPoint,layout:"auto",compute:{module:classifyModule,entryPoint}}),{label,caller:"GiSceneMaterials",priority:PipelineCompilationPriority.Normal})));
    const pipelines=await Promise.all(compiled.map(({native},i)=>{
      const program=native.program;const height=this.compactGeometryHeight||this.hasSourceHeight||giProgramNeedsSourceHeight(program),demand=giNativeGeometryAttributeDemand(program);
      const cacheKey=`${key}/${program.key}/${routeLayoutSignature(native)}/${height}/${demand}/packets${routes}`;
      let cache=compactMaterialPipelines.get(device);if(!cache){cache=new Map();compactMaterialPipelines.set(device,cache);}
      let task=cache.get(cacheKey);if(!task){
        task=compile.run(()=>{
          const v=GPUShaderStage.COMPUTE;
          const g0=device.createBindGroupLayout({entries:[0,1,2,3,4,5,6,7].map(binding=>({binding,visibility:v,buffer:{type:binding===5?"uniform":binding===0||binding===4||binding===6?"storage":"read-only-storage"}}))});
          const p=original[i]!.pipeline;
          return device.createComputePipelineAsync({label,layout:device.createPipelineLayout({bindGroupLayouts:[g0,p.getBindGroupLayout(1),p.getBindGroupLayout(2),p.getBindGroupLayout(3)]}),compute:{module:device.createShaderModule({code:giSceneMaterialWgsl(program,false,true,giCwbvh8LocalMaterialAttributesWgsl(bankCount,wpo,height,demand),routes)}),entryPoint:"gi_evaluate_material"}});
        },{label,caller:"GiSceneMaterials",priority:PipelineCompilationPriority.Normal});cache.set(cacheKey,task);void task.catch(()=>cache!.delete(cacheKey));
      }
      return task;
    }));
    if(!this.valid||!reset||!classify)return;
    const allocated:GPUBuffer[]=[];
    try{
      let table=this.compactSlotTable;
      if(!table){table=this.allocate("exact expanded Native member directory",this.compactSlotWords.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);allocated.push(table);device.queue.writeBuffer(table,0,new Uint32Array(this.compactSlotWords));}
      const passes=compiled.map((item,index)=>{
        const pipeline=pipelines[index]!,settings=this.allocate("actual Native packet member settings",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);allocated.push(settings);
        device.queue.writeBuffer(settings,0,Uint32Array.of(index,0xffffffff,item.route.linkedSlots?item.member+1:0,item.route.linkedSlots??0));
        return {pipeline,native:item.native,resources:device.createBindGroup({layout:pipeline.getBindGroupLayout(1),entries:item.native.entries}),settings,bases:item.route.bases,emptyGroup:item.native.program.virtualTextures?null:device.createBindGroup({layout:pipeline.getBindGroupLayout(2),entries:[]})};
      });
      this.compactSlotTable=table;this.compactPacketProfiles.set(key,{reset,classify,routes:passes,table});
    }catch{this.releaseUnsubmitted(allocated);}
  }
  /** Material and fact arenas include their immutable end footers; count is
   * the admitted current span, not either allocation capacity. The extension
   * counter must already be reset when borrowing an external compute pass. */
  encodeCompactExact(command:GPUCommandContext,query:GiSceneQuery,rays:GPUBuffer,facts:GPUBuffer,materials:GPUBuffer,extensionCounter:GPUBuffer,count:number,indirect:GPUBuffer,indirectOffset=0,feedback?:GPUBuffer,sharedPass?:GPUComputePassEncoder,packetScratch?:GiCompactMaterialRouteScratch,selectedIndices?:GPUBuffer,resetGate?:{readonly buffer:GPUBuffer;readonly offset:number}):boolean{
    this.observe(command);
    if(!this.exactEvaluator)return this.secondaryProfile?.valid===true&&this.secondaryProfile.encodeCompactExact(command,query,rays,facts,materials,extensionCounter,count,indirect,indirectOffset,feedback,sharedPass,packetScratch,selectedIndices,resetGate);
    const directRoutes=this.compactRoutes.get(this.compactKey(query));const limit=this.device.limits.maxStorageBufferBindingSize;
    let packet=this.compactPacketProfiles.get(this.compactKey(query));
    if(packet&&packetScratch&&(selectedIndices!==undefined||packet.routes.length>=2)&&packetScratch.routeCount===packet.routes.length&&packetScratch.capacity>=count&&indirectOffset===0&&(indirect.usage&GPUBufferUsage.STORAGE)!==0){
      const layout=giCompactMaterialPacketLayout(packetScratch.capacity,packetScratch.routeCount);
      if(layout.capacity!==packetScratch.capacity||packetScratch.payload.size!==layout.payloadBytes||packetScratch.args.size!==layout.argsBytes||packetScratch.classifyArgs.size!==layout.classifyArgsBytes||layout.payloadBytes>limit||layout.packetCapacity>this.device.limits.maxComputeWorkgroupsPerDimension)packet=undefined;
    }else packet=undefined;
    const selected=selectedIndices?this.compactSelectedProfiles.get(this.compactKey(query)):undefined;
    if(selectedIndices&&(!packet||!selected||selectedIndices!==indirect||selectedIndices.size<giSelectedEventQueueBytes(count)))return false;
    const routes=packet?.routes??directRoutes;
    if(!routes||routes.some(r=>r.native.program.virtualTextures&&feedback===undefined)||!Number.isSafeInteger(count)||count<1||rays.size<count*48||facts.size<count*96+16||materials.size<count*100+16||facts.size>limit||materials.size>limit||extensionCounter.size<16)return false;
    const geometry=query.compactMaterialGeometryEntries(command);
    let byQuery=this.compactGeometryGroups.get(command);if(!byQuery){byQuery=new Map();this.compactGeometryGroups.set(command,byQuery);const release=()=>this.compactGeometryGroups.delete(command);command.observeSubmission({submitted:release,aborted:release,failed:release});}
    let geometryGroups=byQuery.get(query);if(!geometryGroups){geometryGroups=new Map();byQuery.set(query,geometryGroups);}
    if(!sharedPass&&!packet&&!selectedIndices)command.clearBuffer(extensionCounter,0,16);
    const pass=sharedPass??command.beginComputePass({label:"GI compact exact Native events"},324);
    const groups=this.groupsFor(command);
    if(packet){
      const payload=packetScratch!.payload,args=packetScratch!.args;
      const reset=selected?.reset??packet.reset,classify=selected?.classify??packet.classify;
      pass.setPipeline(reset);pass.setBindGroup(0,groups.obtain(reset,0,[{binding:5,resource:{buffer:args}},{binding:6,resource:{buffer:indirect}},...(selected?[]:[{binding:7,resource:{buffer:extensionCounter}}]),{binding:8,resource:{buffer:packetScratch!.classifyArgs}}]));
      // Selected and unselected packet counters share the same prior actual
      // frontier gate. First maintenance initializes even an empty new chunk.
      if(resetGate){pass.dispatchWorkgroupsIndirect(resetGate.buffer,resetGate.offset);}
      else{pass.dispatchWorkgroups(1);}
      pass.setPipeline(classify);pass.setBindGroup(0,groups.obtain(classify,0,[{binding:0,resource:{buffer:facts}},{binding:1,resource:{buffer:rays,size:count*48}},{binding:2,resource:{buffer:packet.table}},{binding:3,resource:{buffer:materials}},{binding:4,resource:{buffer:payload}},{binding:5,resource:{buffer:args}},{binding:6,resource:{buffer:indirect}}]));pass.dispatchWorkgroupsIndirect(packetScratch!.classifyArgs,0);
    }
    for(let routeIndex=0;routeIndex<routes.length;routeIndex++){
      const route=routes[routeIndex]!;
      const p=route.pipeline;pass.setPipeline(p);
      pass.setBindGroup(0,groups.obtain(p,0,[{binding:0,resource:{buffer:facts}},{binding:1,resource:{buffer:rays,size:count*48}},{binding:2,resource:{buffer:route.bases}},{binding:3,resource:{buffer:this.constants}},{binding:4,resource:{buffer:materials}},{binding:5,resource:{buffer:route.settings}},{binding:6,resource:{buffer:extensionCounter}},...(packet?[{binding:7,resource:{buffer:packetScratch!.payload}}]:[])]));
      pass.setBindGroup(1,route.resources);
      if(route.native.program.virtualTextures)pass.setBindGroup(2,groups.obtain(p,2,[{binding:1,resource:{buffer:feedback!}}]));
      else pass.setBindGroup(2,route.emptyGroup!);
      let geometryGroup=geometryGroups.get(p);if(!geometryGroup){geometryGroup=this.device.createBindGroup({layout:p.getBindGroupLayout(3),entries:geometry});geometryGroups.set(p,geometryGroup);}
      pass.setBindGroup(3,geometryGroup);
      pass.dispatchWorkgroupsIndirect(packet?packetScratch!.args:indirect,packet?routeIndex*16:indirectOffset);
    }
    if(!sharedPass)pass.end();return true;
  }
  /** Optional CPU-command-cost path. Do not spend existing exact secondary
   * material capacity to acquire it; budget insufficiency retains queue path.
   * At most four cheap route membership scans avoid four global queue
   * maintenance dispatches; wider domains retain normal counting scatter.
   * This is a scheduling choice only, never a material qualification cap. */
  private enableDirectFanout():void{
    const routes=this.passes[this.exactEvaluator?0:1];
    if(routes.length<2||routes.length>4||this.byteLength+routes.length*16>this.maximumBytes)return;
    const created:GPUBuffer[]=[];
    try{
      for(let i=0;i<routes.length;i++){
        const b=this.allocate("exclusive direct membership settings",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
        created.push(b);this.device.queue.writeBuffer(b,0,Uint32Array.of(i,0xffffffff,2,routes[i]!.linkedSlots??0));
      }
      for(let i=0;i<routes.length;i++)routes[i]!.fanoutSettings=created[i]!;
    }catch{this.releaseUnsubmitted(created);}
  }

  // All material bind-group tuples are borrowed only by their encoding command.
  // Immutable group-1 material resources remain the publication owner's groups.
  private readonly commandGroups = new WeakMap<GPUCommandContext, MaterialCommandGroups>();
  private readonly activeCommandGroups = new Set<MaterialCommandGroups>();
  private lastGroupReceipt:GiMaterialGroupReceipt|null=null;
  get lastBindGroupReceipt():Readonly<{primary:Readonly<GiMaterialGroupReceipt>|null;secondary:Readonly<GiMaterialGroupReceipt>|null}>{
    return {
      primary:this.lastGroupReceipt?{...this.lastGroupReceipt}:null,
      secondary:this.secondaryProfile?.lastGroupReceipt?{...this.secondaryProfile.lastGroupReceipt}:null,
    };
  }

  private groupsFor(command:GPUCommandContext):MaterialCommandGroups{
    const existing=this.commandGroups.get(command);
    if(existing)return existing;
    // Bound retained CPU references; eviction does not alter encoded commands.
    // Route-proportional capacity avoids the old all-clear at sixteen tuples.
    const maxEntries=Math.max(64,Math.min(4096,32*(this.routeCounts[0]+this.routeCounts[1])+16));
    const state=new MaterialCommandGroups(this.device,command.id,maxEntries);
    this.commandGroups.set(command,state);
    this.activeCommandGroups.add(state);
    this.lastGroupReceipt=state.receipt;
    const settle=(status:GiMaterialGroupReceipt["status"])=>{
      state.close(status);
      this.commandGroups.delete(command);
      this.activeCommandGroups.delete(state);
    };
    command.observeSubmission({submitted:()=>settle("submitted"),aborted:()=>settle("aborted"),failed:()=>settle("failed")});
    return state;
  }

  protected override destroy():void{
    for(const state of this.activeCommandGroups)state.close("destroyed");
    this.activeCommandGroups.clear();
    super.destroy();
  }

  // Banks are known clean only after a real clear or an encoded gated
  // classify/evaluate/final-clear sequence on the current command. An older
  // ungated route may leave indirect counts nonzero; never reuse those.
  private gateCommand:GPUCommandContext|null=null;
  private gateClean=false;
  private updateGateState(command:GPUCommandContext,clean:boolean):void{
    if(this.gateCommand!==command){this.gateCommand=command;this.gateClean=false;
      const release=()=>{if(this.gateCommand===command){this.gateCommand=null;this.gateClean=false;}};
      command.observeSubmission({submitted:release,aborted:release,failed:release});}
    this.gateClean=clean;
  }
  /** Clear route dispatch arguments and counters before the first GPU-gated material wave. */
  resetGatedDispatchArgs(command: GPUCommandContext): void {
    this.observe(command);
    this.secondaryProfile?.resetGatedDispatchArgs(command);
    if (this.passes[0].length <= 1 && this.passes[1].length <= 1) {
      return;
    }
    command.clearBuffer(this.indirect);
    command.clearBuffer(this.counters);
    this.updateGateState(command,true);
  }

  encode(command: GPUCommandContext, hits: GPUBuffer, output: GPUBuffer, coverage: boolean, feedback?: GPUBuffer,
    count = hits.size / GI_SCENE_HIT_BYTES, timestampWrites?: GPUComputePassTimestampWrites,
    indirectDispatch?: GPUBuffer, indirectOffset = 0, scopeId = 324, labelPrefix = "GI",
    sharedPass?: GPUComputePassEncoder, hitOffsetBytes = 0, outOffsetBytes = 0,
    sharedNonEmptyIndirect?: GPUBuffer, sharedNonEmptyOffset = 0, sourceHeightContext = false,
    secondaryOutput?:GPUBuffer, secondaryOffset=0, cardCaptureCapacity=0): void {
    this.observe(command);
    if(secondaryOutput&&!this.exactEvaluator){
      const profile=this.secondaryProfile;
      if(!profile?.valid)throw new Error("Exact secondary Native material profile unavailable: "+(this.secondaryFailure??"not requested"));
      if(coverage)throw new RangeError("Exact secondary shading cannot replace Native coverage");
      profile.encode(command,hits,output,false,feedback,count,timestampWrites,indirectDispatch,indirectOffset,scopeId,labelPrefix,
        sharedPass,hitOffsetBytes,outOffsetBytes,sharedNonEmptyIndirect,sharedNonEmptyOffset,sourceHeightContext,secondaryOutput,secondaryOffset);
      return;
    }
    if(this.exactEvaluator&&(!secondaryOutput||coverage))
      throw new Error("Exact secondary evaluation needs its own cleared private output range");
    const phase = Number(coverage) as 0 | 1;
    if (count === 0) {
      return;
    }
    const fanoutRoutes=this.passes[phase];
    const exactFanout=this.exactEvaluator&&!coverage&&secondaryOutput!==undefined;
    const fanout=(coverage||exactFanout)&&indirectDispatch!==undefined&&sharedNonEmptyIndirect!==undefined&&timestampWrites===undefined&&
      fanoutRoutes.length>1&&fanoutRoutes.every(route=>route.fanoutSettings!==undefined)&&
      !captureAmortizationOff(coverage?"revert.transport-coverage-fanout":"revert.transport-secondary-fanout");
    const exclusive=fanoutRoutes.length===1||fanout;
    const admitted=exclusive?this.directSpanLimit(phase):this.capacity;
    if (!Number.isSafeInteger(count) || count < 0 || count > admitted ||
      hitOffsetBytes + count * GI_SCENE_HIT_BYTES > hits.size ||
      outOffsetBytes + count * GI_SCENE_MATERIAL_BYTES > output.size) {
      throw new RangeError("GI material batch exceeds its query and route capacity");
    }
    const hitRange = { buffer: hits, offset: hitOffsetBytes, size: count * GI_SCENE_HIT_BYTES };
    const useHeight = sourceHeightContext && !coverage && this.hasSourceHeight;
    if (useHeight && hitOffsetBytes + giSourceHeightHitBytes(count) > hits.size)
      throw new RangeError("GI source height context exceeds actual logical hit allocation");
    const routeHitRange = (route:Pass) => useHeight && route.sourceHeight
      ? {...hitRange,size:giSourceHeightHitBytes(count)} : hitRange;
    const cardCapture=cardCaptureCapacity>0&&!coverage&&!this.exactEvaluator&&cardCaptureCapacity>=count;
    const outRange = { buffer: output, offset: outOffsetBytes, size: (cardCapture?cardCaptureCapacity*3:count)*GI_SCENE_MATERIAL_BYTES };
    if(outRange.offset+outRange.size>output.size)throw new RangeError("Actual source card capture output range is not admitted");
    const secondaryRange = secondaryOutput ? {buffer:secondaryOutput,offset:secondaryOffset,size:count*this.secondaryRecordBytes} : undefined;
    if(secondaryRange){
      if(secondaryOffset<0||!Number.isSafeInteger(secondaryOffset)||secondaryOffset+secondaryRange.size>secondaryOutput!.size||
        (secondaryOutput!.usage&GPUBufferUsage.STORAGE)===0)
        throw new RangeError("Exact secondary output range is not admitted");

    }
    const evaluatorResources=(route:Pass,routeSettings=route.settings)=>[
      routeHitRange(route), {buffer:this.queue}, {buffer:this.counters},{buffer:route.bases},{buffer:this.constants},
      outRange,{buffer:routeSettings},...(secondaryRange?[secondaryRange]:[])
    ].map((resource,binding)=>({binding,resource}));
    const groups=this.groupsFor(command);
    groups.receipt.encodeCalls++;
    if(coverage)groups.receipt.coverageCalls++;else groups.receipt.shadingCalls++;
    if(sharedPass!==undefined)groups.receipt.sharedPassCalls++;else groups.receipt.standaloneCalls++;
    const bind=(pipeline:GPUComputePipeline,index:number,entries:readonly MaterialBufferEntry[])=>groups.obtain(pipeline,index,entries);
    // A single material route can consume its original masked or shading hits in place.
    if (this.passes[phase].length === 1) {
      const route = this.passes[phase][0]!;
      const directPass =
        sharedPass !== undefined
          ? sharedPass
          : timestampWrites === undefined
            ? command.beginComputePass({ label: `${labelPrefix} native hit evaluation` }, scopeId)
            : command.gpu_encoder.beginComputePass({ label: `${labelPrefix} native hit evaluation`, timestampWrites });
      directPass.setPipeline(route.pipeline);
      directPass.setBindGroup(0,bind(route.pipeline,0,evaluatorResources(route)));
      directPass.setBindGroup(1, route.resources);
      if (route.virtual) {
        if (feedback === undefined) {
          throw new Error("GI VT material evaluation requires its query feedback buffer");
        }
        directPass.setBindGroup(2,bind(route.pipeline,2,[{binding:1,resource:{buffer:feedback}}]));
      }
      if (indirectDispatch !== undefined) {
        directPass.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
      } else {
        directPass.dispatchWorkgroups(Math.ceil(count / GI_SCENE_MATERIAL_WORKGROUP));
      }
      if (sharedPass === undefined){groups.receipt.nativePasses++;directPass.end();}
      return;
    }


    if(fanout){
      const pass=sharedPass??command.beginComputePass({label:`${labelPrefix} direct ${coverage?"coverage":"secondary source"} membership`},scopeId);
      if(coverage)groups.receipt.coverageFanoutCalls++;else groups.receipt.secondaryFanoutCalls++;
      // The current actual incoming span is the only dispatch authority. The
      // same immutable Native graph and exact VT feedback remain active, but
      // a slot is evaluated exclusively by its owner route in place.
      for(const route of fanoutRoutes){
        pass.setPipeline(route.pipeline);
        pass.setBindGroup(0,bind(route.pipeline,0,evaluatorResources(route,route.fanoutSettings!)));
        pass.setBindGroup(1,route.resources);
        if(route.virtual){
          if(feedback===undefined)throw new Error("GI VT material evaluation requires its query feedback buffer");
          pass.setBindGroup(2,bind(route.pipeline,2,[{binding:1,resource:{buffer:feedback}}]));
        }
        pass.dispatchWorkgroupsIndirect(indirectDispatch!,indirectOffset);
        if(coverage)groups.receipt.coverageFanoutDispatches++;else groups.receipt.secondaryFanoutDispatches++;
      }
      if(coverage)groups.receipt.coverageFanoutAvoidedDispatches+=4;else groups.receipt.secondaryFanoutAvoidedDispatches+=4;
      if(sharedPass===undefined){groups.receipt.nativePasses++;pass.end();}
      // No route counter/queue/args mutation: any previous queued mode's
      // clean/dirty state remains exactly as it was for the next real use.
      return;
    }

    const classifyGroup=bind(this.classify,0,[
      {binding:0,resource:hitRange},
      {binding:1,resource:{buffer:this.directory}},
      {binding:2,resource:{buffer:this.tickets}},
      {binding:3,resource:{buffer:this.counters}},
      {binding:4,resource:{buffer:this.settings[phase]}},
      {binding:7,resource:outRange},
      ...(secondaryRange?[{binding:8,resource:secondaryRange}]:[]),
    ]);
    // Standalone owners can use the same real 0/1 gate as Core8 without
    // splitting classify/evaluate into separate native passes. Existing
    // explicitly timestamped diagnostic paths retain their old scopes.
    const ownGatedPass=sharedPass===undefined&&sharedNonEmptyIndirect!==undefined&&timestampWrites===undefined;
    if(ownGatedPass){sharedPass=command.beginComputePass({label:`${labelPrefix} actual gated hit evaluation`},scopeId);groups.receipt.gatedStandaloneCalls++;groups.receipt.nativePasses++;}
    const gated=sharedPass!==undefined&&sharedNonEmptyIndirect!==undefined;
    if(gated&&!(this.gateCommand===command&&this.gateClean)){
      // Cold/ungated→gated transition. The first clear is required even
      // if this particular incoming gate is zero, otherwise stale indirect
      // route args would execute prior material work.
      sharedPass!.setPipeline(this.clearIndirect);
      sharedPass!.setBindGroup(0,bind(this.clearIndirect,0,[{binding:3,resource:{buffer:this.counters}},{binding:5,resource:{buffer:this.indirect}}]));
      sharedPass!.dispatchWorkgroups(1);groups.receipt.gateInitialResets++;
      this.updateGateState(command,true);
    }
    let classify: GPUComputePassEncoder;
    if (sharedPass !== undefined) {
      classify = sharedPass;
      if (sharedNonEmptyIndirect === undefined || this.passes[phase].length === 0) {
        classify.setPipeline(this.clearCounters);
        classify.setBindGroup(0,bind(this.clearCounters,0,[{binding:3,resource:{buffer:this.counters}}]));
        if (sharedNonEmptyIndirect !== undefined) {
          classify.dispatchWorkgroupsIndirect(sharedNonEmptyIndirect, sharedNonEmptyOffset);
        } else {
          classify.dispatchWorkgroups(1);
        }
      }
    } else {
      command.clearBuffer(this.counters);
      groups.receipt.nativePasses++;classify =
        timestampWrites === undefined
          ? command.beginComputePass({ label: `${labelPrefix} classify hit routes` }, scopeId)
          : this.passes[phase].length === 0
            ? command.gpu_encoder.beginComputePass({ label: `${labelPrefix} classify hit routes`, timestampWrites })
            : command.gpu_encoder.beginComputePass({ label: `${labelPrefix} classify hit routes` });
    }
    classify.setPipeline(this.classify);
    classify.setBindGroup(0, classifyGroup);
    if (indirectDispatch !== undefined) {
      classify.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      classify.dispatchWorkgroups(Math.ceil(count / GI_SCENE_MATERIAL_WORKGROUP));
    }
    if (this.passes[phase].length === 0) {
      if (sharedPass === undefined||ownGatedPass) classify.end();
      if(!gated)this.updateGateState(command,false);
      return;
    }
    classify.setPipeline(this.finalize);
    classify.setBindGroup(0,bind(this.finalize,0,[
      { binding: 3, resource: { buffer: this.counters } },
      { binding: 4, resource: { buffer: this.settings[phase] } },
      { binding: 5, resource: { buffer: this.indirect } },
    ]));
    if (sharedPass !== undefined && sharedNonEmptyIndirect !== undefined) {
      classify.dispatchWorkgroupsIndirect(sharedNonEmptyIndirect, sharedNonEmptyOffset);groups.receipt.gatedFinalizeDispatches++;
    } else {
      classify.dispatchWorkgroups(1);
    }
    classify.setPipeline(this.scatter);
    classify.setBindGroup(0,bind(this.scatter,0,[
      { binding: 2, resource: { buffer: this.tickets } },
      { binding: 3, resource: { buffer: this.counters } },
      { binding: 4, resource: { buffer: this.settings[phase] } },
      { binding: 6, resource: { buffer: this.queue } },
    ]));
    if (indirectDispatch !== undefined) {
      classify.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      classify.dispatchWorkgroups(Math.ceil(count / GI_SCENE_MATERIAL_WORKGROUP));
    }
    if (sharedPass === undefined) classify.end();

    if(sharedPass===undefined)groups.receipt.nativePasses++;
    const evaluate = sharedPass !== undefined
      ? sharedPass
      : timestampWrites === undefined
        ? command.beginComputePass({ label: `${labelPrefix} native hit evaluation` }, scopeId)
        : command.gpu_encoder.beginComputePass({ label: `${labelPrefix} native hit evaluation`, timestampWrites });
    for (const [index, route] of this.passes[phase].entries()) {
      evaluate.setPipeline(route.pipeline);
      evaluate.setBindGroup(0,bind(route.pipeline,0,evaluatorResources(route)));
      evaluate.setBindGroup(1, route.resources);
      if (route.virtual) {
        if (feedback === undefined) {
          throw new Error("GI VT material evaluation requires its query feedback buffer");
        }
        evaluate.setBindGroup(2,bind(route.pipeline,2,[{binding:1,resource:{buffer:feedback}}]));
      }
      evaluate.dispatchWorkgroupsIndirect(this.indirect, index * 16);
    }
    if (sharedPass !== undefined && sharedNonEmptyIndirect !== undefined) {
      evaluate.setPipeline(this.clearIndirect);
      evaluate.setBindGroup(0,bind(this.clearIndirect,0,[{binding:3,resource:{buffer:this.counters}},{binding:5,resource:{buffer:this.indirect}}]));
      evaluate.dispatchWorkgroupsIndirect(sharedNonEmptyIndirect, sharedNonEmptyOffset);groups.receipt.gatedFinalResets++;
      this.updateGateState(command,true);
    }else this.updateGateState(command,false);
    if (sharedPass === undefined||ownGatedPass) evaluate.end();
  }
}

const CANONICAL_GI_MATERIALS_ENCODE = GiSceneMaterials.prototype.encode;

export function giMaterialsEncodeInterposed(): boolean {
  return GiSceneMaterials.prototype.encode !== CANONICAL_GI_MATERIALS_ENCODE;
}
