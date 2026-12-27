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
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

type Pipelines = readonly [
  continueMask: GPUComputePipeline,
  stepMask: GPUComputePipeline,
  resolveMask: GPUComputePipeline,
  clearCoverage: GPUComputePipeline,
  resetMaskArgs: GPUComputePipeline,
  resetQuery: GPUComputePipeline,
];
const cache = new WeakMap<GPUDevice, Promise<Pipelines>>();

/**
 * Bounded exact scene query with GPU-driven multi-layer MASK continuation (Card C C4, shared by
 * World cell birth and validation). A batch of `count` rays is traced through the current scene
 * query; when the material set has coverage routes, rejected MASK hits continue up to
 * `GI_MAX_MASK_CONTINUATION_STEPS` layers in lexicographic `(t, instance, primitive)` order
 * (executing 0 GPU workgroups as soon as no rejected MASK rays remain), and any still-unresolved
 * ray becomes `GI_LEAF_UNKNOWN` (`2u`) rather than a false miss.
 */
export class GiExactTrace extends GiGpuOwner {
  static allocationBytes(capacity: number): number {
    // Continuation, hit, coverage and three 48-byte indirect/reset records.
    return capacity * (GI_SCENE_RAY_BYTES + GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES) + 3 * 48;
  }
  private readonly continuation: GPUBuffer;
  private readonly continuedHits: GPUBuffer;
  private readonly coverage: GPUBuffer;
  private readonly continuationReset: GPUBuffer;
  private readonly continuationIndirect: readonly [GPUBuffer, GPUBuffer];
  private readonly groups=new GpuBindGroupCache(32);
  private readonly groupLayouts:readonly GPUBindGroupLayout[];
  private bindingCommand:GPUCommandContext|null=null;
  private beginBindings(command:GPUCommandContext):void{
    if(this.bindingCommand===command)return;this.bindingCommand=command;this.groups.clear();
    const release=()=>{if(this.bindingCommand===command){this.bindingCommand=null;this.groups.clear();}};
    command.onFinished.addOne(release);command.onAborted.addOne(release);
  }

  private constructor(device: GPUDevice, private readonly pipelines: Pipelines, readonly capacity: number,
    accounting?: ResourceAccounting) {
    super(device, "GI/exact trace", GiExactTrace.allocationBytes(capacity), accounting);
    this.groupLayouts=pipelines.map(p=>p.getBindGroupLayout(0));
    try {
      const storage = GPUBufferUsage.STORAGE;
      const indirectUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST;
      this.continuation = this.allocate("MASK continuation rays", capacity * GI_SCENE_RAY_BYTES, storage);
      this.continuedHits = this.allocate("MASK continuation hits", capacity * GI_SCENE_HIT_BYTES, storage);
      this.coverage = this.allocate("MASK coverage", capacity * GI_SCENE_MATERIAL_BYTES, storage | GPUBufferUsage.COPY_DST);
      this.continuationReset = this.allocate("MASK continuation reset", 48, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
      // Two distinct GPUBuffer objects for ping-pong indirect dispatch: WebGPU validates Indirect vs Storage(read-write)
      // synchronization scopes per whole GPUBuffer object rather than per subrange offset.
      this.continuationIndirect = [
        this.allocate("MASK continuation indirect A", 48, indirectUsage),
        this.allocate("MASK continuation indirect B", 48, indirectUsage),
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
      // Same 32-lane actual indirect span as MASK consumption. Continuation
      // span may include holes, so clearing only a compact count is unsafe.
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
      const resetQuery=makeReset("GI exact query indirect reset",`
@group(0) @binding(0) var<storage,read> header:array<u32>;
@group(0) @binding(1) var<storage,read_write> arena:array<u32>;
@group(0) @binding(2) var<storage,read_write> argsA:array<u32>;
@group(0) @binding(3) var<storage,read_write> argsB:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x<arrayLength(&header){arena[id.x]=header[id.x];}
 let v=select(0u,1u,(id.x&3u)==1u||(id.x&3u)==2u);
 if id.x<arrayLength(&argsA){argsA[id.x]=v;}
 if id.x<arrayLength(&argsB){argsB[id.x]=v;}
}`);
      pending = Promise.all([run("gi_continue_mask"), run("gi_step_mask"), run("gi_resolve_mask"),clear,resetMask,resetQuery]);
      cache.set(device, pending);
      void pending.catch(() => { cache.delete(device); });
    }
    return pending;
  }

  static async create(device: GPUDevice, capacity: number, accounting?: ResourceAccounting): Promise<GiExactTrace> {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("GI exact trace capacity must be a positive integer");
    }
    return new GiExactTrace(device, await GiExactTrace.compilePipelines(device), capacity, accounting);
  }

  /** Traces `count` rays of `rays` into `hits` (both indexed from 0). */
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
    externalPass?: GPUComputePassEncoder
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
    this.observe(command);
    this.beginBindings(command);
    const fused =
      externalPass !== undefined ||
      (timings === undefined &&
        actualCountIndirect &&
        indirectDispatch !== undefined &&
        actualGate !== undefined &&
        !captureAmortizationOff("revert.transport-shared-exact-pass") &&
        query.prepareSharedIndirect(command, count, solidSpawn));
    const ownPass =
      externalPass === undefined && fused
        ? command.beginComputePass({ label: "Shared exact query and MASK continuation" }, 400)
        : undefined;
    const sharedPass = externalPass ?? ownPass;
    const sharedQuery = sharedPass ? { pass: sharedPass, reset: this.pipelines[5] } : undefined;
    const resetArgs=(buffer:GPUBuffer)=>{
      if(!sharedPass){command.copyBufferToBuffer(this.continuationReset,0,buffer,0,48);return;}
      sharedPass.setPipeline(this.pipelines[4]);
      sharedPass.setBindGroup(0,this.groups.create(this.device,{layout:this.groupLayouts[4]!,entries:[{binding:0,resource:{buffer}}]}));
      sharedPass.dispatchWorkgroups(1);
    };
    query.encode(command, rays, hits, count, 0, 0, timings?.(`${stage} query`), indirectDispatch, indirectOffset, uncachedQueryIndirectOffset,undefined,false,sharedQuery,solidSpawn);
    const coverageBytes = count * GI_SCENE_MATERIAL_BYTES;
    const clearCoverage=(dispatch?:GPUBuffer,offset=0,gate?:GPUBuffer)=>{
      const exclusive=timings===undefined&&actualCountIndirect&&dispatch!==undefined&&
        !captureAmortizationOff("revert.transport-coverage-clear")&&materials.hasExclusiveCoverageWriter(feedback,dispatch,gate);
      query.recordExactCoverageClear(command,exclusive);
      // MASK continuation consumes coverage only on actual Alpha hits; the
      // exclusive current Native path overwrites every such status, while
      // ordinary/Unknown/continuation holes cannot read stale coverage.
      if(exclusive)return;
      if(!actualCountIndirect||dispatch===undefined){command.clearBuffer(this.coverage,0,coverageBytes);return;}
      const pipeline=this.pipelines[3];
      const pass=sharedPass??command.beginComputePass({label:"GI clear actual MASK coverage"},323);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,this.groups.create(this.device,{layout:this.groupLayouts[3]!,entries:[{binding:0,resource:{buffer:this.coverage,size:coverageBytes}}]}));
      pass.dispatchWorkgroupsIndirect(dispatch,offset);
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
    const qualifiedZeroAlpha=query.hasQualifiedZeroAlphaGeometry(command);
    const skipMask=qualifiedZeroAlpha&&!captureAmortizationOff("revert.transport-exact-zero-alpha");
    query.recordExactAlphaRoute(command,qualifiedZeroAlpha,skipMask,count,indirectDispatch!==undefined,sourceHeightContext);
    if (skipMask) {
      resolveHeight();
      ownPass?.end();
      return;
    }
    if (!materials.hasCoverage) {
      // Anchor A3: if no coverage routes were compiled yet an AlphaTested instance was struck,
      // convert that unresolved MASK hit to GI_LEAF_UNKNOWN (2u) instead of leaving solid GI_LEAF_HIT.
      clearCoverage(indirectDispatch, indirectOffset);
      resetArgs(this.continuationIndirect[0]);
      this.pass(
        command,
        0,
        count,
        [
          [0, rays, 0, rayBytes],
          [1, hits, 0, hitBytes],
          [2, this.coverage, 0, coverageBytes],
          [3, this.continuation, 0, rayBytes],
          [5, this.continuationIndirect[0], 0, 48]
        ],
        timings?.(`${stage} mask`),
        indirectDispatch,
        indirectOffset,
        sharedPass
      );
      resolveHeight();
      ownPass?.end();
      return;
    }
    clearCoverage(indirectDispatch,indirectOffset,actualGate?.buffer);
    materials.encode(command,hits,this.coverage,true,feedback,count,timings?.(`${stage} coverage`),indirectDispatch,indirectOffset,324,"GI",sharedPass,0,0,actualGate?.buffer,actualGate?.offset??0);
    resetArgs(this.continuationIndirect[0]);
    this.pass(command, 0, count, [[0, rays, 0, rayBytes], [1, hits, 0, hitBytes], [2, this.coverage, 0, coverageBytes],
      [3, this.continuation, 0, rayBytes], [5, this.continuationIndirect[0], 0, 48]], timings?.(`${stage} mask`), indirectDispatch, indirectOffset,sharedPass);

    let activeSlot = 0 as 0 | 1;
    for (let step = 0; step < GI_MAX_MASK_CONTINUATION_STEPS; step++) {
      const isLast = step === GI_MAX_MASK_CONTINUATION_STEPS - 1;
      const stepTag = step === 0 ? "" : ` ${step + 1}`;
      const activeIndirect = this.continuationIndirect[activeSlot];
      query.encode(
        command,
        this.continuation,
        this.continuedHits,
        count,
        0,
        0,
        timings?.(`${stage} continuation${stepTag}`),
        activeIndirect,
        0,
        16,undefined,false,sharedQuery,solidSpawn
      );
      clearCoverage(activeIndirect,0,activeIndirect);
      materials.encode(
        command,
        this.continuedHits,
        this.coverage,
        true,
        feedback,
        count,
        timings?.(`${stage} second coverage${stepTag}`),
        activeIndirect,
        0,324,"GI",sharedPass,0,0,activeIndirect,32
      );
      if (!isLast) {
        const nextSlot = (1 - activeSlot) as 0 | 1;
        const nextIndirect = this.continuationIndirect[nextSlot];
        resetArgs(nextIndirect);
        this.pass(
          command,
          1,
          count,
          [
            [0, rays, 0, rayBytes],
            [1, hits, 0, hitBytes],
            [2, this.coverage, 0, coverageBytes],
            [3, this.continuation, 0, rayBytes],
            [4, this.continuedHits, 0, hitBytes],
            [5, nextIndirect, 0, 48],
          ],
          timings?.(`${stage} mask step${stepTag}`),
          activeIndirect,
          0,sharedPass
        );
        activeSlot = nextSlot;
      } else {
        this.pass(
          command,
          2,
          count,
          [
            [1, hits, 0, hitBytes],
            [2, this.coverage, 0, coverageBytes],
            [3, this.continuation, 0, rayBytes],
            [4, this.continuedHits, 0, hitBytes],
          ],
          timings?.(`${stage} mask`),
          activeIndirect,
          0,sharedPass
        );
      }
    }
    resolveHeight();
    ownPass?.end();
  }

  private pass(command: GPUCommandContext, stage: 0 | 1 | 2, count: number,
    buffers: readonly (readonly [number, GPUBuffer, number, number])[], timestampWrites?: GPUComputePassTimestampWrites,
    indirectDispatch?: GPUBuffer, indirectOffset = 0,sharedPass?:GPUComputePassEncoder): void {
    const pipeline = this.pipelines[stage];
    const label = stage === 0 ? "GI continue MASK" : stage === 1 ? "GI step MASK" : "GI resolve MASK";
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
