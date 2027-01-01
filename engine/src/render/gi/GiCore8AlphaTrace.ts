import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  GI_CORE8_ALPHA_INDIRECT_BYTES,
  GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES,
  GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET,
  GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET,
  giCore8AlphaQueryWgsl,
  giCore8AlphaStepWgsl,
  GI_CORE8_ALPHA_STATE_BYTES,
  giCore8AlphaResetIndirectWgsl
} from "../../shaders/gi/gi_core8_alpha.js";
import { GI_CWBVH8_WORKGROUP } from "../../shaders/gi/gi_cwbvh8.js";
import { GI_MAX_MASK_CONTINUATION_STEPS } from "../../shaders/gi/gi_mask_continuation.js";
import { GI_SCENE_MATERIAL_BYTES, GI_SCENE_MATERIAL_WORKGROUP } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import {
  giCore8FrontierFinalizeWgsl,
  giCore8FrontierTraceWgsl,
  GI_CORE8_FRONTIER_CLEAR_WGSL,
  GI_CORE8_FRONTIER_REDUCE_WGSL,
  giCore8FrontierFinishWgsl
} from "../../shaders/gi/gi_core8_alpha_frontier.js";
type FrontierPipelines=readonly [GPUComputePipeline,GPUComputePipeline,GPUComputePipeline,GPUComputePipeline,GPUComputePipeline,GPUComputePipeline];
const frontierPipelines=new WeakMap<GPUDevice,Map<string,Promise<FrontierPipelines>>>();

const TOTAL_WAVES = GI_MAX_MASK_CONTINUATION_STEPS + 1;
const SLOTS_PER_BANK = Math.ceil(TOTAL_WAVES / 2);

type Pipelines = readonly [
  traceFirst: GPUComputePipeline,
  traceResume: GPUComputePipeline,
  finalize: GPUComputePipeline,
  resetIndirect: GPUComputePipeline
];
const pipelinesByDevice = new WeakMap<GPUDevice, Map<string, Promise<Pipelines>>>();

interface CachedBatchBindGroups {
  readonly rays: GPUBuffer;
  readonly state: GPUBuffer;
  readonly count: number;
  readonly firstDispatch: GPUBuffer | undefined;
  readonly firstTraceGroup: GPUBindGroup;
  readonly resumeTraceGroups: readonly GPUBindGroup[];
  readonly finalizeGroup: GPUBindGroup;
}

export interface GiCore8AlphaEncodeOptions {
  /** Reuse caller's active compute pass so all waves execute with zero pass splits. */
  readonly sharedPass?: GPUComputePassEncoder;
  /** Skip `materials.resetGatedDispatchArgs(command)` when the caller already cleared it before `sharedPass`. */
  readonly skipMaterialsReset?: boolean;
  /** A distinct 0/1-WG actual consumer gate; banks are zero on entry/exit. */
  readonly resetDispatch?: { readonly buffer: GPUBuffer; readonly offset: number };
  readonly anyHitFrontier?:boolean;
}

/** Sparse optical batches use the same resident geometry and material set as the caller.
 * All waves execute inside a single compute pass with zero full-buffer state clears:
 * wave 0 overwrites active lanes from cursor=0 and an in-pass gated reset restores
 * indirect slots only when wave 0 emitted at least one alpha candidate. */
export class GiCore8AlphaTrace extends GiGpuOwner {
  private static bankStride(device: GPUDevice): number {
    const alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, device.limits.minStorageBufferOffsetAlignment);
    return Math.ceil(GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES / alignment) * alignment;
  }

  private static canCompact(device: GPUDevice): boolean {
    return (device.limits.maxStorageBuffersPerShaderStage ?? 8) >= 12;
  }

  static allocationBytes(device: GPUDevice, capacity: number): number {
    const compactedExtra = GiCore8AlphaTrace.canCompact(device)
      ? capacity * (2 * GI_SCENE_RAY_BYTES + 4)
      : 0;
    // Include the lazy any-hit frontier and both actual aligned indirect banks.
    return capacity * (GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES + GI_SCENE_RAY_BYTES) +
      compactedExtra +
      2 * SLOTS_PER_BANK * GiCore8AlphaTrace.bankStride(device) + 16 + 96;
  }
  private readonly compacted: boolean;
  private readonly candRays: readonly [GPUBuffer, GPUBuffer] | null;
  private readonly hits: GPUBuffer;
  /** Actual directory/triangle record for a qualified compact hit; identity.x
   * is coverage-activity, use state.compact.y to qualify the final result. */
  get resultGeometry(): GPUBuffer { return this.hits; }
  private readonly coverage: GPUBuffer;
  private readonly indirect: readonly [GPUBuffer, GPUBuffer];
  private readonly directLimit: GPUBuffer;
  private readonly waveStride: number;
  private readonly resetGroup: GPUBindGroup;
  // Auto-layout getBindGroupLayout() can return a fresh JS handle each call.
  // Keep each pipeline's own immutable layout identity for the query's cache.
  private readonly firstCoreLayout: GPUBindGroupLayout;
  private readonly resumeCoreLayout: GPUBindGroupLayout;
  private readonly batchGroupCache: CachedBatchBindGroups[] = [];
  private frontierTask:Promise<FrontierPipelines>|null=null;
  private frontierReady:FrontierPipelines|null=null;
  private frontierRays:GPUBuffer|null=null;
  private frontierArgs:GPUBuffer|null=null;
  private frontierDebt:GPUBuffer|null=null;
  private frontierDebtLanes:GPUBuffer|null=null;
  private frontierReceipt:GPUBuffer|null=null;
  get diagnosticFrontierReceipt():GPUBuffer|null{return this.frontierReceipt;}
  private frontierLayout:GPUBindGroupLayout|null=null;
  private frontierCore:{command:GPUCommandContext;group:GPUBindGroup}|null=null;
  private frontierGroups:{rays:GPUBuffer;state:GPUBuffer;limit:GPUBuffer;groups:readonly GPUBindGroup[]}[]=[];
  get anyHitFrontierBytes():number{
    return this.frontierRays===null
      ? this.capacity*(GI_SCENE_RAY_BYTES+(this.compacted?4:0))+96
      : 0;
  }
  /** Optional rare any-hit service. Never allocate or compile for a scene that
   * has not actually requested Native local alpha. All bytes are accounted. */
  prepareAnyHitFrontier(command:GPUCommandContext,query:GiSceneQuery):boolean{
    if(!this.valid||this.device.limits.maxStorageBuffersPerShaderStage<(this.partial?10:9))return false;
    if(this.compacted&&this.device.limits.maxStorageBuffersPerShaderStage<12)return false;
    if(!this.frontierTask){
      let map=frontierPipelines.get(this.device);if(!map){map=new Map();frontierPipelines.set(this.device,map);}
      const key=String(this.withWpo)+"/"+String(this.partial)+"/"+String(this.compacted)+"/"+String(this.capacity)+"/"+String(this.bankCount);
      let task=map.get(key);
      if(!task){
        const queue=PipelineCompilationQueue.forDevice(this.device);
        const definitions=[
          ["final candidate",giCore8FrontierFinalizeWgsl(this.compacted)],
          ["reset",giCore8AlphaResetIndirectWgsl(SLOTS_PER_BANK,this.waveStride/4,true,this.capacity)],
          ["actual finite candidates",giCore8FrontierTraceWgsl(this.withWpo,this.partial,this.compacted,this.bankCount)],
          ["candidate status",GI_CORE8_FRONTIER_CLEAR_WGSL],
          ["physical coverage reduction",GI_CORE8_FRONTIER_REDUCE_WGSL],
          ["resolve",giCore8FrontierFinishWgsl(this.compacted)]
        ] as const;
        const compile=([label,code]:readonly [string,string])=>queue.run(()=>this.device.createComputePipelineAsync({label:"Core8 alpha frontier "+label,layout:"auto",compute:{module:this.device.createShaderModule({code}),entryPoint:label==="reset"?"core8_alpha_reset_indirect":"main"}}),"Core8 alpha frontier "+label);
        task=Promise.all([compile(definitions[0]),compile(definitions[1]),compile(definitions[2]),compile(definitions[3]),compile(definitions[4]),compile(definitions[5])]);
        map.set(key,task);const cache=map;void task.catch(()=>cache.delete(key));
      }
      this.frontierTask=task;void task.then(p=>{if(this.valid)this.frontierReady=p;},()=>{this.frontierTask=null;});
    }
    if(!this.frontierReady)return false;
    this.frontierLayout??=this.frontierReady[2].getBindGroupLayout(1);
    const group=query.encodeInlineCore8ShadowGroup(command,this.frontierLayout,{smoothNormals:false,bankCount:this.bankCount});if(!group)return false;
    if(!this.frontierRays){
      // Same existing actual candidate capacity, not a fixed per-ray layer cap.
      this.frontierRays=this.allocate("actual alpha tail candidate rays",this.capacity*GI_SCENE_RAY_BYTES,GPUBufferUsage.STORAGE);
      this.frontierArgs=this.allocate("actual alpha tail candidate counts",48,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
      this.frontierDebt=this.allocate("actual alpha rejection debt extent",32,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
      if (this.compacted) {
        this.frontierDebtLanes=this.allocate("actual alpha compacted debt lanes",this.capacity*4,GPUBufferUsage.STORAGE);
      }
      this.frontierReceipt=this.allocate("alpha frontier actual candidates receipt",16,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
      this.device.queue.writeBuffer(this.frontierArgs,0,new Uint32Array([0,1,1,0,0,1,1,0,0,1,1,0]));
      this.device.queue.writeBuffer(this.frontierDebt,0,new Uint32Array([0,1,1,0,0,0,0,0]));
    }
    this.frontierCore={command,group};return true;
  }
  private getFrontierGroups(rays:GPUBuffer,state:GPUBuffer,limit:GPUBuffer):readonly GPUBindGroup[]{
    const old=this.frontierGroups.find(x=>x.rays===rays&&x.state===state&&x.limit===limit);if(old)return old.groups;
    const pipes=this.frontierReady!,candidate=this.frontierRays!,args=this.frontierArgs!,debt=this.frontierDebt!;
    const raysRange={buffer:rays,size:this.capacity*GI_SCENE_RAY_BYTES},stateRange={buffer:state,size:this.capacity*GI_CORE8_ALPHA_STATE_BYTES};
    const hit={buffer:this.hits},cov={buffer:this.coverage},lim={buffer:limit,size:16},cand={buffer:candidate};
    const a={buffer:args},au={buffer:args,size:16},d={buffer:debt};
    const make=(idx:number,resources:GPUBufferBinding[])=>this.device.createBindGroup({layout:pipes[idx]!.getBindGroupLayout(0),entries:resources.map((resource,binding)=>({binding,resource}))});
    const lastBank=((TOTAL_WAVES-1)&1) as 0|1;
    const lastSlot=(TOTAL_WAVES-1)>>>1;
    const g0 = this.compacted
      ? make(0,[
          {buffer:this.candRays![lastBank],size:this.capacity*GI_SCENE_RAY_BYTES},
          cov,
          stateRange,
          {buffer:this.indirect[lastBank],offset:lastSlot*this.waveStride,size:16},
          d,
          {buffer:this.frontierDebtLanes!}
        ])
      : make(0,[hit,cov,stateRange,lim,raysRange,d]);
    const g2 = this.compacted
      ? make(2,[raysRange,stateRange,cand,hit,a,d,{buffer:this.frontierDebtLanes!}])
      : make(2,[raysRange,stateRange,cand,hit,a,d]);
    const g5 = this.compacted
      ? make(5,[stateRange,raysRange,cand,hit,cov,d,{buffer:this.frontierDebtLanes!}])
      : make(5,[stateRange,raysRange,cand,hit,cov,d]);
    const groups=[g0,make(1,[{buffer:this.indirect[0]},{buffer:this.indirect[1]},a,d,{buffer:this.frontierReceipt!}]),g2,make(3,[cov,au]),make(4,[cand,cov,stateRange,au,hit]),g5];
    if(this.frontierGroups.length>=4)this.frontierGroups.shift();this.frontierGroups.push({rays,state,limit,groups});return groups;
  }

  private constructor(
    device: GPUDevice,
    private readonly pipelines: Pipelines,
    readonly capacity: number,
    waveStride: number,
    compacted: boolean,
    accounting?: ResourceAccounting,
    readonly withWpo=false,
    readonly partial=false,
    readonly bankCount=1
  ) {
    const bankBytes = SLOTS_PER_BANK * waveStride;
    super(
      device,
      "Core8 alpha trace",
      GiCore8AlphaTrace.allocationBytes(device, capacity),
      accounting
    );
    this.waveStride = waveStride;
    this.compacted = compacted;
    try {
      this.firstCoreLayout = pipelines[0].getBindGroupLayout(1);
      this.resumeCoreLayout = pipelines[1].getBindGroupLayout(1);
      this.candRays = compacted
        ? [
            this.allocate("compacted alpha rays A", capacity * GI_SCENE_RAY_BYTES, GPUBufferUsage.STORAGE),
            this.allocate("compacted alpha rays B", capacity * GI_SCENE_RAY_BYTES, GPUBufferUsage.STORAGE)
          ]
        : null;
      this.hits = this.allocate("candidate hits", capacity * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE);
      this.coverage = this.allocate("coverage", capacity * GI_SCENE_MATERIAL_BYTES, GPUBufferUsage.STORAGE);
      const indirectUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
      this.indirect = [
        this.allocate("continuation A", bankBytes, indirectUsage),
        this.allocate("continuation B", bankBytes, indirectUsage)
      ];
      const emptyBank = new Uint32Array(bankBytes / 4);
      const strideWords = waveStride / 4;
      for (let s = 0; s < SLOTS_PER_BANK; s++) {
        emptyBank.set([0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0], s * strideWords);
      }
      device.queue.writeBuffer(this.indirect[0], 0, emptyBank);
      device.queue.writeBuffer(this.indirect[1], 0, emptyBank);
      this.directLimit = this.allocate("direct batch limit", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(this.directLimit, 0, new Uint32Array([0, 0, 0, capacity]));
      this.resetGroup = device.createBindGroup({
        layout: pipelines[3].getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.indirect[0] } },
          { binding: 1, resource: { buffer: this.indirect[1] } }
        ]
      });
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(device: GPUDevice, capacity: number, accounting?: ResourceAccounting, withWpo=false, partial=false, bankCount=1): Promise<GiCore8AlphaTrace> {
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      capacity * GI_SCENE_HIT_BYTES > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
      Math.ceil(capacity / Math.min(GI_CWBVH8_WORKGROUP, GI_SCENE_MATERIAL_WORKGROUP)) >
        device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("Core8 alpha batch exceeds its device capacity");
    }
    const waveStride = GiCore8AlphaTrace.bankStride(device);
    const compacted = GiCore8AlphaTrace.canCompact(device);
    let byStride = pipelinesByDevice.get(device);
    if (byStride === undefined) {
      byStride = new Map();
      pipelinesByDevice.set(device, byStride);
    }
    const profileKey=`${waveStride}/${withWpo}/${partial}/${compacted}/${bankCount}`;
    let pending = byStride.get(profileKey);
    if (pending === undefined) {
      const queue = PipelineCompilationQueue.forDevice(device);
      const queryModule = device.createShaderModule({ label: "Core8 alpha candidate", code: giCore8AlphaQueryWgsl(withWpo,partial,compacted,bankCount) });
      const stepModule = device.createShaderModule({ label: "Core8 alpha finalize", code: giCore8AlphaStepWgsl(compacted) });
      const resetModule = device.createShaderModule({
        label: "Core8 alpha reset indirect",
        code: giCore8AlphaResetIndirectWgsl(SLOTS_PER_BANK, waveStride / 4)
      });
      const compile = (label: string, module: GPUShaderModule, entryPoint: string) =>
        queue.run(
          () => device.createComputePipelineAsync({ label, layout: "auto", compute: { module, entryPoint } }),
          label
        );
      pending = Promise.all([
        compile("Core8 alpha candidate wave 0", queryModule, "core8_alpha_query_first"),
        compile("Core8 alpha resume wave", queryModule, "core8_alpha_resume"),
        compile("Core8 alpha finalize", stepModule, "core8_alpha_finalize"),
        compile("Core8 alpha reset indirect", resetModule, "core8_alpha_reset_indirect")
      ]);
      byStride.set(profileKey, pending);
      const mapRef = byStride;
      void pending.catch(() => mapRef.delete(profileKey));
    }
    return new GiCore8AlphaTrace(device, await pending, capacity, waveStride, compacted, accounting,withWpo,partial,bankCount);
  }

  private getBatchBindGroups(
    rays: GPUBuffer,
    state: GPUBuffer,
    count: number,
    firstDispatch: GPUBuffer | undefined
  ): CachedBatchBindGroups {
    for (let i = 0; i < this.batchGroupCache.length; i++) {
      const entry = this.batchGroupCache[i]!;
      if (entry.rays === rays && entry.state === state && entry.count === count && entry.firstDispatch === firstDispatch) {
        return entry;
      }
    }
    const [traceFirst, traceResume, finalize] = this.pipelines;
    const rayRange = { buffer: rays, size: count * GI_SCENE_RAY_BYTES };
    const hitRange = { buffer: this.hits, size: count * GI_SCENE_HIT_BYTES };
    const stateRange = { buffer: state, size: count * GI_CORE8_ALPHA_STATE_BYTES };
    const coverageRange = { buffer: this.coverage, size: count * GI_SCENE_MATERIAL_BYTES };
    const limitRange = { buffer: firstDispatch ?? this.directLimit, size: 16 };
    const mkTraceGroup = (
      pipeline: GPUComputePipeline,
      inRayRes: GPUBufferBinding,
      waveLimitRes: GPUBufferBinding,
      bank: 0 | 1,
      slot: number,
      outRayRes?: GPUBufferBinding
    ) =>
      this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: inRayRes },
          { binding: 1, resource: hitRange },
          { binding: 2, resource: stateRange },
          { binding: 3, resource: coverageRange },
          { binding: 4, resource: waveLimitRes },
          {
            binding: 5,
            resource: {
              buffer: this.indirect[bank],
              offset: slot * this.waveStride,
              size: GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES
            }
          },
          ...(outRayRes !== undefined ? [{ binding: 6, resource: outRayRes }] : [])
        ]
      });
    const candRayRange = (idx: 0 | 1): GPUBufferBinding => ({
      buffer: this.candRays![idx],
      size: count * GI_SCENE_RAY_BYTES
    });
    const firstTraceGroup = mkTraceGroup(
      traceFirst,
      rayRange,
      limitRange,
      0,
      0,
      this.compacted ? candRayRange(0) : undefined
    );
    const resumeTraceGroups: GPUBindGroup[] = [];
    for (let wave = 1; wave < TOTAL_WAVES; wave++) {
      const prevBank = ((wave - 1) & 1) as 0 | 1;
      const prevSlot = (wave - 1) >>> 1;
      const outBank = (wave & 1) as 0 | 1;
      const outSlot = wave >>> 1;
      resumeTraceGroups.push(
        mkTraceGroup(
          traceResume,
          this.compacted ? candRayRange(prevBank) : rayRange,
          this.compacted
            ? { buffer: this.indirect[prevBank], offset: prevSlot * this.waveStride, size: 16 }
            : limitRange,
          outBank,
          outSlot,
          this.compacted ? candRayRange(outBank) : undefined
        )
      );
    }
    const lastBank = ((TOTAL_WAVES - 1) & 1) as 0 | 1;
    const lastSlot = (TOTAL_WAVES - 1) >>> 1;
    const finalizeGroup = this.device.createBindGroup({
      layout: finalize.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.compacted ? candRayRange(lastBank) : hitRange },
        { binding: 1, resource: coverageRange },
        { binding: 2, resource: stateRange },
        {
          binding: 3,
          resource: this.compacted
            ? { buffer: this.indirect[lastBank], offset: lastSlot * this.waveStride, size: 16 }
            : limitRange
        }
      ]
    });
    const created: CachedBatchBindGroups = {
      rays,
      state,
      count,
      firstDispatch,
      firstTraceGroup,
      resumeTraceGroups,
      finalizeGroup
    };
    if (this.batchGroupCache.length >= 4) {
      this.batchGroupCache.shift();
    }
    this.batchGroupCache.push(created);
    return created;
  }

  /** Freeze the actual Core8 source copies and groups before a consumer opens a
   * shared compute pass; first-use metadata copies must not occur inside it. */
  prepare(command: GPUCommandContext, query: GiSceneQuery,
    shadow?: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2]): boolean {
    if (query.hasWindGeometry!==this.withWpo||query.hasMissingSubtrees!==this.partial||query.residentBankCount!==this.bankCount) return false;
    const options = shadow !== undefined ? { ...shadow, smoothNormals: shadow.smoothNormals ?? false, bankCount:this.bankCount } : { smoothNormals: false, bankCount:this.bankCount };
    return query.encodeInlineCore8ShadowGroup(command,this.firstCoreLayout,options) !== null &&
      query.encodeInlineCore8ShadowGroup(command,this.resumeCoreLayout,options) !== null;
  }
  /** Writes a compact query result in each state record. The caller owns admission
   * and keeps its geometry and Native material generations frozen until submission.
   * A GPU producer may supply immutable first-wave args. The first vec4u contains
   * the 64-wide dispatch and logical ray count; the second holds the 32-wide material dispatch. */
  encode(
    command: GPUCommandContext,
    query: GiSceneQuery,
    materials: GiSceneMaterials,
    rays: GPUBuffer,
    state: GPUBuffer,
    count: number,
    firstDispatch?: GPUBuffer,
    feedback?: GPUBuffer,
    shadow?: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2],
    options?: GiCore8AlphaEncodeOptions
  ): boolean {
    if (count === 0) return true;
    if (query.hasWindGeometry!==this.withWpo||query.hasMissingSubtrees!==this.partial||query.residentBankCount!==this.bankCount) return false;
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > this.capacity ||
      count > materials.capacity ||
      rays.size < count * GI_SCENE_RAY_BYTES ||
      state.size < count * GI_CORE8_ALPHA_STATE_BYTES ||
      (firstDispatch !== undefined &&
        (firstDispatch.size < GI_CORE8_ALPHA_INDIRECT_BYTES ||
          (firstDispatch.usage & (GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT)) !==
            (GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT)))
    ) {
      throw new RangeError("Core8 alpha batch exceeds its admitted buffers");
    }
    const [traceFirst, traceResume, finalize, resetIndirect] = this.pipelines;
    const coreFirst = query.encodeInlineCore8ShadowGroup(
      command,
      this.firstCoreLayout,
      shadow !== undefined ? { ...shadow, smoothNormals: shadow.smoothNormals ?? false, bankCount:this.bankCount } : { smoothNormals: false, bankCount:this.bankCount }
    );
    const coreResume = query.encodeInlineCore8ShadowGroup(
      command,
      this.resumeCoreLayout,
      shadow !== undefined ? { ...shadow, smoothNormals: shadow.smoothNormals ?? false, bankCount:this.bankCount } : { smoothNormals: false, bankCount:this.bankCount }
    );
    if (coreFirst === null || coreResume === null) return false;
    this.observe(command);

    const groups = Math.ceil(count / GI_CWBVH8_WORKGROUP);
    const cached = this.getBatchBindGroups(rays, state, count, firstDispatch);
    const sharedPass = options?.sharedPass;
    if (sharedPass === undefined && options?.skipMaterialsReset !== true) {
      materials.resetGatedDispatchArgs(command);
    }
    const pass = sharedPass ?? command.gpu_encoder.beginComputePass({ label: "Core8 alpha trace" });

    // Wave 0: trace from cursor=0 (zero clearBuffer(state)), resolve attributes & evaluate coverage only if candidates > 0.
    pass.setPipeline(traceFirst);
    pass.setBindGroup(0, cached.firstTraceGroup);
    pass.setBindGroup(1, coreFirst);
    if (firstDispatch === undefined) {
      pass.dispatchWorkgroups(groups);
    } else {
      pass.dispatchWorkgroupsIndirect(firstDispatch, 0);
    }
    let candBuf = this.indirect[0];
    let candOffset = 0;
    query.encodeHitAttributes(command, this.compacted ? this.candRays![0] : rays, this.hits, count, pass, 0, 0, candBuf, candOffset);
    materials.encode(
      command,
      this.hits,
      this.coverage,
      true,
      feedback,
      count,
      undefined,
      candBuf,
      candOffset + GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET,
      324,
      "Core8 alpha",
      pass,
      0,
      0,
      candBuf,
      candOffset + GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET
    );

    const frontier=options?.anyHitFrontier===true&&count===this.capacity&&this.frontierReady!==null&&this.frontierCore?.command===command&&this.frontierRays!==null;
    // Waves 1..6: fused step + next-candidate trace inside the same compute pass.
    for (let wave = 1; wave < TOTAL_WAVES; wave++) {
      const nextBank = (wave & 1) as 0 | 1;
      const nextSlot = wave >>> 1;
      const nextBuf = this.indirect[nextBank];
      const nextOffset = nextSlot * this.waveStride;
      pass.setPipeline(traceResume);
      pass.setBindGroup(0, cached.resumeTraceGroups[wave - 1]!);
      pass.setBindGroup(1, coreResume);
      pass.dispatchWorkgroupsIndirect(candBuf, candOffset);
      query.encodeHitAttributes(command, this.compacted ? this.candRays![nextBank] : rays, this.hits, count, pass, 0, 0, nextBuf, nextOffset);
      materials.encode(
        command,
        this.hits,
        this.coverage,
        true,
        feedback,
        count,
        undefined,
        nextBuf,
        nextOffset + GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET,
        324,
        "Core8 alpha",
        pass,
        0,
        0,
        nextBuf,
        nextOffset + GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET
      );
      candBuf = nextBuf;
      candOffset = nextOffset;
    }

    // Rare local any-hit debt uses one finite structural candidate traversal,
    // then one actual Native coverage owner invocation. Other consumers keep
    // the old ordered closest contract and honest unresolved sentinel.
    if(frontier){
      const f=this.frontierReady!,groups=this.getFrontierGroups(rays,state,firstDispatch??this.directLimit),args=this.frontierArgs!,debt=this.frontierDebt!,cr=this.frontierRays!;
      pass.setPipeline(f[0]);pass.setBindGroup(0,groups[0]!);pass.dispatchWorkgroupsIndirect(candBuf,candOffset);
      pass.setPipeline(f[2]);pass.setBindGroup(0,groups[2]!);pass.setBindGroup(1,this.frontierCore!.group);pass.dispatchWorkgroupsIndirect(debt,0);
      pass.setPipeline(f[3]);pass.setBindGroup(0,groups[3]!);pass.dispatchWorkgroupsIndirect(args,0);
      query.encodeHitAttributes(command,cr,this.hits,count,pass,0,0,args,0);
      materials.encode(command,this.hits,this.coverage,true,feedback,count,undefined,args,GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET,
        324,"Core8 actual alpha frontier",pass,0,0,args,GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET);
      pass.setPipeline(f[4]);pass.setBindGroup(0,groups[4]!);pass.dispatchWorkgroupsIndirect(args,0);
      pass.setPipeline(f[5]);pass.setBindGroup(0,groups[5]!);pass.dispatchWorkgroupsIndirect(debt,0);
    }else{
      pass.setPipeline(finalize);pass.setBindGroup(0,cached.finalizeGroup);pass.dispatchWorkgroupsIndirect(candBuf,candOffset);
    }

    // Restore internal indirect bank slots (and frontier debt/args when active) when wave 0 ran.
    if (frontier) {
      const frontierGroups = this.getFrontierGroups(rays, state, firstDispatch ?? this.directLimit);
      pass.setPipeline(this.frontierReady![1]);
      pass.setBindGroup(0, frontierGroups[1]!);
    } else {
      pass.setPipeline(resetIndirect);
      pass.setBindGroup(0, this.resetGroup);
    }
    if (options?.resetDispatch !== undefined) {
      pass.dispatchWorkgroupsIndirect(options.resetDispatch.buffer, options.resetDispatch.offset);
    } else {
      pass.dispatchWorkgroups(1);
    }

    if (sharedPass === undefined) {
      pass.end();
    }
    return true;
  }
}
