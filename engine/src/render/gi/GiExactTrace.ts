import {giSourceHeightHitBytes} from "../../shaders/gi/gi_source_height_context.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  GI_MASK_CONTINUATION_WGSL,
  GI_MASK_CONTINUATION_WORKGROUP,
  GI_MAX_MASK_CONTINUATION_STEPS,
} from "../../shaders/gi/gi_mask_continuation.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_HIT_FACT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

type Pipelines = readonly [
  continueMask: GPUComputePipeline|null,
  stepMask: GPUComputePipeline|null,
  resolveMask: GPUComputePipeline|null,
  clearCoverage: GPUComputePipeline|null,
  resetMaskArgs: GPUComputePipeline|null,
  resetQuery: GPUComputePipeline,
  padMask: GPUComputePipeline|null,
  unavailableMask: GPUComputePipeline|null,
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
 * Bounded exact scene query with GPU-driven multi-layer MASK continuation (Card C C4, shared by
 * World cell birth and validation). A batch of `count` rays is traced through the current scene
 * query; when the material set has coverage routes, rejected MASK hits continue up to
 * `GI_MAX_MASK_CONTINUATION_STEPS` layers in lexicographic `(t, instance, primitive)` order
 * (executing 0 GPU workgroups as soon as no rejected MASK rays remain), and any still-unresolved
 * ray becomes `GI_LEAF_UNKNOWN` (`2u`) rather than a false miss.
 */
export class GiExactTrace extends GiGpuOwner {
  static allocationBytes(capacity: number,zeroAlpha=false): number {
    if(zeroAlpha)return 0;
    // Two compact ray/index banks, one compact hit/coverage bank and headers.
    return capacity * (2*GI_SCENE_RAY_BYTES + 8 + GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES) + 3 * 48;
  }
  private readonly continuation!: readonly [GPUBuffer,GPUBuffer];
  private readonly continuedHits!: GPUBuffer;
  private readonly coverage!: GPUBuffer;
  private readonly continuationReset!: GPUBuffer;
  private readonly continuationIndirect!: readonly [GPUBuffer, GPUBuffer];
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
      this.continuation = [
        this.allocate("MASK compact rays A", capacity*GI_SCENE_RAY_BYTES,storage),
        this.allocate("MASK compact rays B", capacity*GI_SCENE_RAY_BYTES,storage)
      ];
      this.continuedHits = this.allocate("MASK continuation hits", capacity * GI_SCENE_HIT_BYTES, storage);
      this.coverage = this.allocate("MASK coverage", capacity * GI_SCENE_MATERIAL_BYTES, storage | GPUBufferUsage.COPY_DST);
      this.continuationReset = this.allocate("MASK continuation reset", 48, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
      // Two distinct GPUBuffer objects for ping-pong indirect dispatch: WebGPU validates Indirect vs Storage(read-write)
      // synchronization scopes per whole GPUBuffer object rather than per subrange offset.
      this.continuationIndirect = [
        this.allocate("MASK continuation indirect A", 48+capacity*4, indirectUsage),
        this.allocate("MASK continuation indirect B", 48+capacity*4, indirectUsage),
      ];
      device.queue.writeBuffer(this.continuationReset, 0, new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0,0,1,1,0]));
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
      const module = device.createShaderModule({ label: "GI MASK continuation", code: GI_MASK_CONTINUATION_WGSL });
      const compile = PipelineCompilationQueue.forDevice(device);
      const run = (entryPoint: string) => compile.run(() => device.createComputePipelineAsync({
        label: entryPoint, layout: "auto", compute: { module, entryPoint } }), `GI/exact trace ${entryPoint}`, priority);
      // Clear only the actual rounded 32-lane coverage frontier.
      const clearModule=device.createShaderModule({label:"GI active MASK coverage clear",code:`
@group(0) @binding(0) var<storage,read_write> words:array<u32>;
@compute @workgroup_size(${GI_MASK_CONTINUATION_WORKGROUP})
fn main(@builtin(global_invocation_id) id:vec3u){
 let b=id.x*${GI_SCENE_MATERIAL_BYTES/4}u;
 if b+${GI_SCENE_MATERIAL_BYTES/4-1}u>=arrayLength(&words){return;}
 for(var k=0u;k<${GI_SCENE_MATERIAL_BYTES/4}u;k++){words[b+k]=0u;}
}`});
      const clear=compile.run(()=>device.createComputePipelineAsync({label:"GI clear active coverage",layout:"auto",compute:{module:clearModule,entryPoint:"main"}}),"GI/exact active coverage clear",priority);
      const makeReset=(label:string,code:string)=>compile.run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint:"main"}}),label,priority);
      const resetMask=makeReset("GI exact MASK args reset",`
@group(0) @binding(0) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){for(var i=0u;i<12u;i++){args[i]=select(0u,1u,(i&3u)==1u||(i&3u)==2u);}}`);
      const resetQuery=compileQueryReset(device,priority);

      pending = Promise.all([run("gi_continue_mask"), run("gi_step_mask"), run("gi_resolve_mask"),clear,resetMask,resetQuery,run("gi_mask_padding"),run("gi_unavailable_mask")]);
      cache.set(device, pending);
      void pending.catch(() => { cache.delete(device); });
    }
    return pending;
  }

  static async create(device: GPUDevice, capacity: number, accounting?: ResourceAccounting,zeroAlpha=false): Promise<GiExactTrace> {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("GI exact trace capacity must be a positive integer");
    }
    const pipelines:Pipelines=zeroAlpha?[null,null,null,null,null,await compileQueryReset(device,PipelineCompilationPriority.Normal),null,null]:await GiExactTrace.compilePipelines(device);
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
      externalPass?{pass:externalPass,reset:this.pipelines[5],resetGate}:undefined,solidSpawn,false,false,undefined,screenCandidates,true,allowPrefilledFacts,selectedIndices,currentAddressHints);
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
    this.observe(command);
    this.beginBindings(command);
    const fused =
      externalPass !== undefined ||
      (timings === undefined &&
        actualCountIndirect &&
        indirectDispatch !== undefined &&
        actualGate !== undefined &&
        !captureAmortizationOff("revert.transport-shared-exact-pass") &&
        query.prepareSharedIndirect(command, count, solidSpawn,screenCandidates));
    // Actual incoming count is in the caller's 32-lane header word3.
    // The uniform is private to this invocation, including an existing pass.
    const qualifiedZeroAlpha=query.hasQualifiedZeroAlphaGeometry(command);
    const skipMask=qualifiedZeroAlpha&&!captureAmortizationOff("revert.transport-exact-zero-alpha");
    const maskInit=skipMask?undefined:command.allocateTransientBuffer(GPUBufferUsage.UNIFORM,16);
    if(maskInit)this.device.queue.writeBuffer(maskInit,0,Uint32Array.of(actualCountIndirect&&indirectDispatch!==undefined?indirectOffset/4+3:0xffffffff,count,0,0));
    const ownPass =
      externalPass === undefined && fused
        ? command.beginComputePass({ label: "Shared exact query and MASK continuation" }, 400)
        : undefined;
    const sharedPass = externalPass ?? ownPass;
    const sharedQuery = sharedPass ? { pass: sharedPass, reset: this.pipelines[5] } : undefined;
    const resetArgs=(buffer:GPUBuffer)=>{
      if(!sharedPass){command.copyBufferToBuffer(this.continuationReset,0,buffer,0,48);return;}
      sharedPass.setPipeline(this.pipelines[4]!);
      sharedPass.setBindGroup(0,this.groups.create(this.device,{layout:this.groupLayouts[4]!,entries:[{binding:0,resource:{buffer}}]}));
      sharedPass.dispatchWorkgroups(1);
    };
    // With a current zero-Alpha proof, initial closest hit IS the final physical
    // hit. Resolve any required source-height sidecar in this one final attr pass.
    const resolveHeightWithFirst=skipMask&&sourceHeightContext&&timings===undefined;
    const currentDemand=skipMask&&timings===undefined&&resolveAttributes?(materialDemand??materials.geometryAttributeDemand?.(command)):undefined;
    if(currentDemand)void query.prepareAttributeDemand(resolveHeightWithFirst);
    query.encode(command, rays, hits, count, 0, 0, timings?.(`${stage} query`), indirectDispatch, indirectOffset, uncachedQueryIndirectOffset,undefined,resolveHeightWithFirst,sharedQuery,solidSpawn,timings!==undefined,resolveAttributes,currentDemand,screenCandidates);
    const coverageBytes = count * GI_SCENE_MATERIAL_BYTES;
    const clearCoverage=(dispatch?:GPUBuffer,offset=0,gate?:GPUBuffer)=>{
      const counted=actualCountIndirect||dispatch===this.continuationIndirect[0]||dispatch===this.continuationIndirect[1];
      const exclusive=timings===undefined&&counted&&dispatch!==undefined&&
        !captureAmortizationOff("revert.transport-coverage-clear")&&materials.hasExclusiveCoverageWriter(feedback,dispatch,gate);
      query.recordExactCoverageClear(command,exclusive);
      // MASK continuation consumes coverage only on actual Alpha hits; the
      // exclusive current Native path overwrites every such status, while
      // ordinary/Unknown/continuation holes cannot read stale coverage.
      if(exclusive)return;
      if((!counted||dispatch===undefined)&&!sharedPass){command.clearBuffer(this.coverage,0,coverageBytes);return;}
      const pipeline=this.pipelines[3]!;
      const pass=sharedPass??command.beginComputePass({label:"GI clear actual MASK coverage"},323);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,this.groups.create(this.device,{layout:this.groupLayouts[3]!,entries:[{binding:0,resource:{buffer:this.coverage,size:coverageBytes}}]}));
      if(dispatch!==undefined)pass.dispatchWorkgroupsIndirect(dispatch,offset);else pass.dispatchWorkgroups(Math.ceil(count/GI_MASK_CONTINUATION_WORKGROUP));
      if(!sharedPass)pass.end();
    };
    const rayBytes = count * GI_SCENE_RAY_BYTES;
    const hitBytes = count * GI_SCENE_HIT_BYTES;
    const resolveHeight=()=>{
      if(!sourceHeightContext)return;
      // MASK continuation preserves the original world origin/direction and
      // absolute hit t (only tMin/rules change). Evaluate context on the final
      // selected physical hit, never a rejected earlier surface.
      const pass=sharedPass??command.beginComputePass({label:"GI final source height hit attributes"},326);
      query.encodeHitAttributes(command,rays,hits,count,pass,0,0,indirectDispatch,uncachedQueryIndirectOffset,true);
      if(!sharedPass)pass.end();
    };
    // gi_needs_coverage only changes a real hit with AlphaTested. A qualified
    // current zero-alpha source cannot enter any MASK continuation; Unknown,
    // misses and ordinary closest hits are already final. Keep real selected
    // hit authored-height attributes, with identical dispatch and context.
    query.recordExactAlphaRoute(command,qualifiedZeroAlpha,skipMask,count,indirectDispatch!==undefined,sourceHeightContext);
    if (skipMask) {
      if(!resolveHeightWithFirst)resolveHeight();
      ownPass?.end();
      return;
    }
    const initialArgs=actualCountIndirect&&indirectDispatch!==undefined?indirectDispatch:this.continuationIndirect[1];
    const initialBindings= [[8,initialArgs,0,initialArgs.size],[9,maskInit!,0,16]] as const;
    if (!materials.hasCoverage) {
      // No physical coverage result exists; never accept a MASK as opaque.
      this.pass(command,7,count,[[1,hits,0,hitBytes],...initialBindings],timings?.(`${stage} unavailable MASK`),indirectDispatch,indirectOffset,sharedPass);
      resolveHeight();ownPass?.end();return;
    }
    clearCoverage(indirectDispatch,indirectOffset,actualGate?.buffer);
    materials.encode(command,hits,this.coverage,true,feedback,count,timings?.(`${stage} coverage`),indirectDispatch,indirectOffset,324,"GI",sharedPass,0,0,actualGate?.buffer,actualGate?.offset??0);
    const queueBytes=48+count*4;
    resetArgs(this.continuationIndirect[0]);
    this.pass(command,0,count,[[0,rays,0,rayBytes],[1,hits,0,hitBytes],[2,this.coverage,0,coverageBytes],
      [3,this.continuation[0],0,rayBytes],[5,this.continuationIndirect[0],0,queueBytes],...initialBindings],timings?.(`${stage} mask`),indirectDispatch,indirectOffset,sharedPass);
    let activeSlot=0 as 0|1;
    for(let step=0;step<GI_MAX_MASK_CONTINUATION_STEPS;step++){
      const isLast=step===GI_MAX_MASK_CONTINUATION_STEPS-1;
      const tag=step===0?"":` ${step+1}`;
      const activeIndirect=this.continuationIndirect[activeSlot];
      // Clear at most 63 inactive lanes of the actual rounded Core8 dispatch.
      this.pass(command,6,count,[[3,this.continuation[activeSlot],0,rayBytes],[8,activeIndirect,0,queueBytes]],undefined,activeIndirect,32,sharedPass);
      query.encode(command,this.continuation[activeSlot],this.continuedHits,count,0,0,timings?.(`${stage} continuation${tag}`),
        activeIndirect,0,16,undefined,false,sharedQuery,solidSpawn,timings!==undefined);
      clearCoverage(activeIndirect,0,activeIndirect);
      materials.encode(command,this.continuedHits,this.coverage,true,feedback,count,timings?.(`${stage} second coverage${tag}`),activeIndirect,0,324,"GI",sharedPass,0,0,activeIndirect,32);
      const consume=[[1,hits,0,hitBytes],[2,this.coverage,0,coverageBytes],[4,this.continuedHits,0,hitBytes],[8,activeIndirect,0,queueBytes]] as const;
      if(!isLast){
        const nextSlot=(1-activeSlot) as 0|1;const nextIndirect=this.continuationIndirect[nextSlot];
        resetArgs(nextIndirect);
        this.pass(command,1,count,[[0,rays,0,rayBytes],...consume,[3,this.continuation[nextSlot],0,rayBytes],[5,nextIndirect,0,queueBytes]],timings?.(`${stage} mask step${tag}`),activeIndirect,0,sharedPass);
        activeSlot=nextSlot;
      }else this.pass(command,2,count,consume,timings?.(`${stage} mask resolve`),activeIndirect,0,sharedPass);
    }
    resolveHeight();
    ownPass?.end();
  }

  private pass(command: GPUCommandContext, stage: 0 | 1 | 2 | 6 | 7, count: number,
    buffers: readonly (readonly [number, GPUBuffer, number, number])[], timestampWrites?: GPUComputePassTimestampWrites,
    indirectDispatch?: GPUBuffer, indirectOffset = 0,sharedPass?:GPUComputePassEncoder): void {
    const pipeline = this.pipelines[stage]!;
    const label = stage === 0 ? "GI continue MASK" : stage === 1 ? "GI step MASK" : stage===6?"GI compact MASK tail":"GI resolve MASK";
    const pass = sharedPass??(timestampWrites === undefined
      ? command.beginComputePass({ label }, 323)
      : command.gpu_encoder.beginComputePass({ label, timestampWrites }));
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.groups.create(this.device,{ layout:this.groupLayouts[stage]!, entries:
      buffers.map(([binding, buffer, offset, size]) => ({ binding, resource: { buffer, offset, size } })) }));
    if (indirectDispatch !== undefined) {
      pass.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      pass.dispatchWorkgroups(Math.ceil(count / GI_MASK_CONTINUATION_WORKGROUP));
    }
    if(!sharedPass)pass.end();
  }
}
