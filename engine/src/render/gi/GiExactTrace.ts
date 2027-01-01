import {giSourceHeightHitBytes} from "../../shaders/gi/gi_source_height_context.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  GI_MASK_SELECT_WGSL,GI_MASK_ADVANCE_WGSL,GI_MASK_RESET_WGSL,
  GI_MASK_CONTINUATION_WORKGROUP,
  GI_MAX_MASK_CONTINUATION_STEPS,
} from "../../shaders/gi/gi_mask_continuation.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_HIT_FACT_BYTES, GI_SCENE_RAY_BYTES,giSelectedEventQueueBytes } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

type Pipelines = readonly [
  selectAlpha: GPUComputePipeline|null,
  advanceAlpha: GPUComputePipeline|null,
  resetMaskArgs: GPUComputePipeline|null,
  resetQuery: GPUComputePipeline,
];
const cache = new WeakMap<GPUDevice, Promise<Pipelines>>();
const resetCache=new WeakMap<GPUDevice,Promise<GPUComputePipeline>>();
function compileQueryReset(device:GPUDevice,priority:PipelineCompilationPriority):Promise<GPUComputePipeline>{
  const old=resetCache.get(device);if(old)return old;
  const label="GI exact query indirect reset";
  const code=`
@group(0) @binding(0) var<storage,read> header:array<u32>;
@group(0) @binding(1) var<storage,read_write> arena:array<u32>;
@group(0) @binding(2) var<storage,read_write> argsA:array<u32>;
@group(0) @binding(3) var<storage,read_write> argsB:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x<arrayLength(&header){arena[id.x]=header[id.x];}
 let v=select(0u,1u,(id.x&3u)==1u||(id.x&3u)==2u);
 if id.x<arrayLength(&argsA){argsA[id.x]=v;}
 if id.x<arrayLength(&argsB){argsB[id.x]=v;}
}`;
  const p=PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label,priority);
  resetCache.set(device,p);void p.catch(()=>{resetCache.delete(device);});return p;
}

/**
 * Exact current scene query with actual original-lane sparse MASK continuation. A batch of `count` rays is traced through the current scene
 * query; when the material set has coverage routes, rejected MASK hits continue up to
 * `GI_MAX_MASK_CONTINUATION_STEPS` layers in lexicographic `(t, instance, primitive)` order
 * (executing 0 GPU workgroups as soon as no rejected MASK rays remain), and any still-unresolved
 * ray becomes `GI_LEAF_UNKNOWN` (`2u`) rather than a false miss.
 */
export class GiExactTrace extends GiGpuOwner {
  static allocationBytes(capacity: number,zeroAlpha=false): number {
    if(zeroAlpha)return 0;
    // Original-lane continuation, compact Alpha facts and two selected original ID queues.
    return capacity*(GI_SCENE_RAY_BYTES+GI_SCENE_HIT_BYTES+GI_SCENE_MATERIAL_BYTES)+2*giSelectedEventQueueBytes(capacity);
  }
  private readonly continuation!: GPUBuffer;
  private readonly alphaHits!: GPUBuffer;
  private readonly coverage!: GPUBuffer;

  private readonly alphaQueue!:GPUBuffer;
  private readonly continuationQueue!:GPUBuffer;
  private readonly groups=new GpuBindGroupCache(32);
  private readonly groupLayouts:readonly (GPUBindGroupLayout|undefined)[];
  private bindingCommand:GPUCommandContext|null=null;
  private beginBindings(command:GPUCommandContext):void{
    if(this.bindingCommand===command)return;this.bindingCommand=command;this.groups.clear();
    const release=()=>{if(this.bindingCommand===command){this.bindingCommand=null;this.groups.clear();}};
    command.onFinished.addOne(release);command.onAborted.addOne(release);
  }

  private constructor(device: GPUDevice, private readonly pipelines: Pipelines, readonly capacity: number,
    accounting?: ResourceAccounting,readonly zeroAlphaOnly=false) {
    super(device, "GI/exact trace", GiExactTrace.allocationBytes(capacity,zeroAlphaOnly), accounting);
    this.groupLayouts=pipelines.map(p=>p?.getBindGroupLayout(0));
    if(zeroAlphaOnly)return;
    try {
      const storage = GPUBufferUsage.STORAGE;
      const indirectUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST;
      this.continuation = this.allocate("MASK continuation rays", capacity * GI_SCENE_RAY_BYTES, storage);
      this.alphaHits=this.allocate("actual compact MASK coverage hits",capacity*GI_SCENE_HIT_BYTES,storage);
      this.coverage=this.allocate("actual compact MASK coverage",capacity*GI_SCENE_MATERIAL_BYTES,storage);
      this.alphaQueue=this.allocate("actual selected Alpha original lane IDs",giSelectedEventQueueBytes(capacity),indirectUsage);
      this.continuationQueue=this.allocate("actual rejected Alpha original lane IDs",giSelectedEventQueueBytes(capacity),indirectUsage);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static prewarm(
    device: GPUDevice,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    return GiExactTrace.compilePipelines(device, priority).then(() => undefined);
  }

  private static compilePipelines(
    device: GPUDevice,
    priority = PipelineCompilationPriority.Normal
  ): Promise<Pipelines> {
    let pending = cache.get(device);
    if (pending === undefined) {
      const compile=PipelineCompilationQueue.forDevice(device);
      const run=(label:string,code:string)=>compile.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label,priority);
      pending=Promise.all([run("GI select actual Alpha coverage",GI_MASK_SELECT_WGSL),run("GI resolve actual Alpha and select rejection",GI_MASK_ADVANCE_WGSL),run("GI selected MASK queue reset",GI_MASK_RESET_WGSL),compileQueryReset(device,priority)]);
      cache.set(device, pending);
      void pending.catch(() => { cache.delete(device); });
    }
    return pending;
  }

  static async create(device: GPUDevice, capacity: number, accounting?: ResourceAccounting,zeroAlpha=false): Promise<GiExactTrace> {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("GI exact trace capacity must be a positive integer");
    }
    const pipelines:Pipelines=zeroAlpha?[null,null,null,await compileQueryReset(device,PipelineCompilationPriority.Normal)]:await GiExactTrace.compilePipelines(device);
    return new GiExactTrace(device,pipelines,capacity,accounting,zeroAlpha);
  }

  /** Allocation-size changes are not pipeline dependencies. A live physical
   * profile can create a larger scratch synchronously using immutable PSOs. */
  cloneCapacity(capacity:number,accounting?:ResourceAccounting,zeroAlpha=this.zeroAlphaOnly):GiExactTrace|null {
    if(!this.valid||this.zeroAlphaOnly&&!zeroAlpha)return null;
    return new GiExactTrace(this.device,this.pipelines,capacity,accounting,zeroAlpha);
  }

  /** Traces `count` rays of `rays` into `hits` (both indexed from 0). */
  /** True only for the current exact geometry publication and active production route. */
  /** Actual 80-byte production fact stride, not the old raw-in-192 layout.
   *  Current zero-Alpha proof is required; no incomplete covered surface can
   *  be consumed as a material. Full exact path remains the explicit fallback. */
  nextResetGate?: { readonly buffer: GPUBuffer; readonly offset: number };
  traceCompact(command:GPUCommandContext,query:GiSceneQuery,rays:GPUBuffer,facts:GPUBuffer,count:number,
    indirect:GPUBuffer,offset=16,solidSpawn=false,screenCandidates?:GPUBuffer,externalPass?:GPUComputePassEncoder,allowPrefilledFacts=false,selectedIndices?:GPUBuffer,currentAddressHints=false):void{
    const resetGate=this.nextResetGate;this.nextResetGate=undefined;
    if(!Number.isSafeInteger(count)||count<0||count>this.capacity||rays.size<count*GI_SCENE_RAY_BYTES||facts.size<count*GI_SCENE_HIT_FACT_BYTES)
      throw new RangeError("Compact exact query exceeds admitted ray/fact span");
    if(count===0)return;
    const currentReady=currentAddressHints?query.compactFactTraceReady(solidSpawn,!!screenCandidates&&screenCandidates.size>=count*16,false,false,true):query.compactFactTraceReady(solidSpawn,false,false,selectedIndices!==undefined)||allowPrefilledFacts&&query.compactFactTraceReady(solidSpawn,false,true);
    if(!this.canTraceRawQualified(command,query)||!currentReady)throw new Error("Compact exact query profile or current zero-Alpha proof unavailable");
    this.observe(command);
    query.encode(command,rays,facts,count,0,0,undefined,indirect,offset,offset,undefined,false,
      externalPass?{pass:externalPass,reset:this.pipelines[3],resetGate}:undefined,solidSpawn,false,false,undefined,screenCandidates,true,allowPrefilledFacts,selectedIndices,currentAddressHints);
  }
  canTraceRawQualified(command:GPUCommandContext,query:GiSceneQuery):boolean {
    return query.hasQualifiedZeroAlphaGeometry(command)&&!captureAmortizationOff("revert.transport-exact-zero-alpha");
  }
  trace(
    command: GPUCommandContext,
    query: GiSceneQuery,
    materials: GiSceneMaterials,
    rays: GPUBuffer,
    hits: GPUBuffer,
    count: number,
    timings?: (stage: string) => GPUComputePassTimestampWrites | undefined,
    stage = "exact",
    indirectDispatch?: GPUBuffer,
    indirectOffset = 0,
    uncachedQueryIndirectOffset = indirectOffset,
    sourceHeightContext = false,
    feedback?: GPUBuffer,
    actualCountIndirect = false,
    actualGate?: { readonly buffer: GPUBuffer; readonly offset: number },
    solidSpawn = false,
    externalPass?: GPUComputePassEncoder,
    resolveAttributes = true,
    materialDemand?:GPUBuffer,
    screenCandidates?:GPUBuffer
  ): void {
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > this.capacity ||
      rays.size < count * GI_SCENE_RAY_BYTES ||
      hits.size < giSourceHeightHitBytes(count, sourceHeightContext)
    ) {
      throw new RangeError("GI exact batch exceeds its admitted ray and continuation capacity");
    }
    if (count === 0) {
      return;
    }
    if(this.zeroAlphaOnly&&!this.canTraceRawQualified(command,query))
      throw new Error("GI zero-Alpha trace owner lost current geometry proof; full owner required");
    // Raw hit facts are final only when this current exact geometry cannot
    // require MASK continuation. Material classification must not read attrs.
    if(!resolveAttributes&&(sourceHeightContext||!this.canTraceRawQualified(command,query)))
      throw new Error("GI raw facts require current exact zero-Alpha proof and no resolved attribute sidecar");
    this.observe(command);this.beginBindings(command);
    const qualifiedZeroAlpha=query.hasQualifiedZeroAlphaGeometry(command);
    const skipMask=qualifiedZeroAlpha&&!captureAmortizationOff("revert.transport-exact-zero-alpha");
    if(!skipMask&&materials.hasCoverage&&(!query.selectedRawTraceReady(solidSpawn)||!query.selectedCoverageAttributesReady()))
      throw new Error("Actual selected MASK canonical query or Native coverage attributes not prepared");
    const countWord=actualCountIndirect&&indirectDispatch!==undefined?indirectOffset/4+3:0xffffffff;
    // Parameters are immutable before the actual shared compute pass starts.
    const uniform=(v:Uint32Array<ArrayBuffer>)=>command.allocateTransientBufferAndLoad(v.buffer,GPUBufferUsage.UNIFORM);
    const denseP=skipMask?undefined:uniform(Uint32Array.of(0,countWord,count,0));
    const selectedP=skipMask?undefined:uniform(Uint32Array.of(1,3,count,0));
    const advanceP=skipMask?undefined:uniform(Uint32Array.of(0,count,0,0));
    const finalP=skipMask?undefined:uniform(Uint32Array.of(1,count,0,0));
    const fused=externalPass!==undefined||(timings===undefined&&actualCountIndirect&&indirectDispatch!==undefined&&actualGate!==undefined&&
      !captureAmortizationOff("revert.transport-shared-exact-pass")&&query.prepareSharedIndirect(command,count,solidSpawn,screenCandidates)&&
      (skipMask||!materials.hasCoverage||query.prepareSharedSelectedRaw(command,count,solidSpawn)));
    const ownPass=externalPass===undefined&&fused?command.beginComputePass({label:"Shared canonical closest / actual selected MASK"},400):undefined;
    const sharedPass=externalPass??ownPass;
    const sharedQuery=sharedPass?{pass:sharedPass,reset:this.pipelines[3]}:undefined;
    query.recordExactAlphaRoute(command,qualifiedZeroAlpha,skipMask,count,indirectDispatch!==undefined,sourceHeightContext);
    if(skipMask){
      const resolveHeightWithFirst=sourceHeightContext&&timings===undefined;
      const currentDemand=timings===undefined&&resolveAttributes?(materialDemand??materials.geometryAttributeDemand?.(command)):undefined;
      if(currentDemand)void query.prepareAttributeDemand(resolveHeightWithFirst);
      query.encode(command,rays,hits,count,0,0,timings?.(`${stage} query`),indirectDispatch,indirectOffset,uncachedQueryIndirectOffset,undefined,resolveHeightWithFirst,sharedQuery,solidSpawn,timings!==undefined,resolveAttributes,currentDemand,screenCandidates);
      if(sourceHeightContext&&!resolveHeightWithFirst){
        const pass=sharedPass??command.beginComputePass({label:"GI final source height hit attributes"},326);
        query.encodeHitAttributes(command,rays,hits,count,pass,0,0,indirectDispatch,uncachedQueryIndirectOffset,true);
        if(!sharedPass)pass.end();
      }
      ownPass?.end();return;
    }
    // Canonical raw first closest for all actual rays. Native coverage does
    // not own a second continuation fact bank; final facts remain original.
    query.encode(command,rays,hits,count,0,0,timings?.(`${stage} query`),indirectDispatch,indirectOffset,uncachedQueryIndirectOffset,undefined,false,sharedQuery,solidSpawn,timings!==undefined,false,undefined,screenCandidates);
    const b=(binding:number,buffer:GPUBuffer,size?:number):GPUBindGroupEntry=>({binding,resource:{buffer,...(size===undefined?{}:{size})}});
    const rayBytes=count*GI_SCENE_RAY_BYTES,hitBytes=count*GI_SCENE_HIT_BYTES,coverageBytes=count*GI_SCENE_MATERIAL_BYTES;
    const run=(index:0|1|2,label:string,entries:GPUBindGroupEntry[],args?:GPUBuffer,offset=0,groups=1,ts?:GPUComputePassTimestampWrites)=>{
      const p=this.pipelines[index]!;
      const pass=sharedPass??(ts?command.gpu_encoder.beginComputePass({label,timestampWrites:ts}):command.beginComputePass({label},323));
      pass.setPipeline(p);pass.setBindGroup(0,this.groups.create(this.device,{layout:this.groupLayouts[index]!,entries}));
      if(args)pass.dispatchWorkgroupsIndirect(args,offset);else pass.dispatchWorkgroups(groups);
      if(!sharedPass)pass.end();
    };
    const reset=(queue:GPUBuffer)=>run(2,"GI reset selected Alpha IDs",[b(0,queue)]);
    const stages=materials.hasCoverage?GI_MAX_MASK_CONTINUATION_STEPS:0;
    for(let round=0;round<=stages;round++){
      const last=round===stages,first=round===0;
      if(!first)query.encodeSelectedRaw(command,this.continuation,hits,count,this.continuationQueue,solidSpawn,sharedQuery);
      // Actual raw candidates become compact coverage facts. No full-prefix
      // attribute decode, duplicate continuation ray copies or padding pass.
      reset(this.alphaQueue);
      const input=first?(indirectDispatch??this.continuationQueue):this.continuationQueue;
      run(0,"GI actual Alpha candidate selection",[b(0,(first?denseP:selectedP)!),b(1,hits,hitBytes),b(2,this.alphaHits,hitBytes),b(3,this.coverage,coverageBytes),b(4,input),b(5,this.alphaQueue)],first?indirectDispatch:this.continuationQueue,first?indirectOffset:16,Math.ceil(count/GI_MASK_CONTINUATION_WORKGROUP),timings?.(`${stage} selected mask ${round}`));
      if(materials.hasCoverage){
        // Original ray supplies exact current footprint and authored attributes;
        // only compact admitted hits are decoded. Its same dispatch invalidates
        // the rounded tail before Native evaluates it.
        query.encodeSelectedCoverageAttributes(command,rays,this.alphaHits,count,this.alphaQueue,sharedPass);
        materials.encode(command,this.alphaHits,this.coverage,true,feedback,count,timings?.(`${stage} selected coverage ${round}`),this.alphaQueue,16,324,"GI",sharedPass,0,0,this.alphaQueue,32);
      }
      reset(this.continuationQueue);
      run(1,"GI actual Alpha coverage resolution",[b(0,(last?finalP:advanceP)!),b(1,hits,hitBytes),b(2,this.coverage,coverageBytes),b(3,this.alphaQueue),b(4,rays,rayBytes),b(5,this.continuation,rayBytes),b(6,this.continuationQueue)],this.alphaQueue,16,1,timings?.(`${stage} resolve mask ${round}`));
    }
    // One actual full attribute resolve, only after every MASK candidate has
    // been accepted, missed or explicitly marked unknown. Original ray facts
    // and authored source-height context remain the sole material inputs.
    const final=sharedPass??command.beginComputePass({label:"GI final physical closest attributes"},326);
    query.encodeHitAttributes(command,rays,hits,count,final,0,0,indirectDispatch,uncachedQueryIndirectOffset,sourceHeightContext);
    if(!sharedPass)final.end();
    ownPass?.end();
  }
}
