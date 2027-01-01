import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import {
  GI_INLINE_SHADOW_ALPHA_ARGS_BYTES,
  GI_INLINE_SHADOW_ALPHA_REQUEST_BYTES,
  GI_INLINE_SHADOW_ALPHA_RESET_WGSL,
  GI_INLINE_ALPHA_REPLAY_ADVANCE_WGSL,
  giInlineShadowAlphaPartitionWgsl
} from "../../shaders/gi/gi_inline_shadow_alpha.js";
import { GI_CORE8_ALPHA_STATE_BYTES } from "../../shaders/gi/gi_core8_alpha.js";
import { GiCore8AlphaTrace } from "./GiCore8AlphaTrace.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

const resets = new WeakMap<GPUDevice, Promise<readonly [GPUComputePipeline,GPUComputePipeline,GPUComputePipeline]>>();

export interface GiInlineShadowAlphaPartition {
  readonly args: GPUBuffer; readonly stride: number; readonly chunks: number;
  encode(pass: GPUComputePassEncoder): void;
}

/** Bounded shared scratch for same-frame exact Native coverage of inline rays.
 * One WorldSceneQuery owns the batch, not each visibility consumer. No readback,
 * extra geometry/material publication or submit. A caller must divide the actual
 * request domain so a batch cannot overflow, then resolve before reusing it. */
export class GiInlineShadowAlphaBatch extends GiGpuOwner {
  readonly requests: GPUBuffer;
  readonly args: GPUBuffer;
  readonly state: GPUBuffer;
  private readonly resetGroup: GPUBindGroup;
  private readonly partitionConfig: GPUBuffer;
  private partitionArgs: GPUBuffer | null = null;
  private replayJournal: GPUBuffer | null = null;
  private replayNext:GPUBuffer|null=null;
  private replayAdvanceGroup:GPUBindGroup|null=null;

  static allocationBytes(device: GPUDevice, capacity: number): number {
    return GiCore8AlphaTrace.allocationBytes(device, capacity) +
      capacity * (GI_INLINE_SHADOW_ALPHA_REQUEST_BYTES + GI_CORE8_ALPHA_STATE_BYTES) +
      GI_INLINE_SHADOW_ALPHA_ARGS_BYTES + 2 * Math.max(16, device.limits.minUniformBufferOffsetAlignment);
  }

  private constructor(device: GPUDevice, readonly capacity: number,
    private readonly tracer: GiCore8AlphaTrace, private readonly resetPipeline: GPUComputePipeline,
    private readonly partitionPipeline: GPUComputePipeline,
    private readonly replayAdvancePipeline:GPUComputePipeline,
    accounting?: ResourceAccounting) {
    super(device, "World/inline alpha batch",
      capacity * (GI_INLINE_SHADOW_ALPHA_REQUEST_BYTES + GI_CORE8_ALPHA_STATE_BYTES) +
      GI_INLINE_SHADOW_ALPHA_ARGS_BYTES + 2 * device.limits.minUniformBufferOffsetAlignment +
      2 * Math.min(device.limits.maxBufferSize,device.limits.maxStorageBufferBindingSize), accounting);
    try {
      this.requests = this.allocate("sparse rays and proved values", capacity * GI_INLINE_SHADOW_ALPHA_REQUEST_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      this.state = this.allocate("exact continuation state", capacity * GI_CORE8_ALPHA_STATE_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      this.args = this.allocate("sparse arguments", GI_INLINE_SHADOW_ALPHA_ARGS_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC);
      this.partitionConfig = this.allocate("partition config",2 * Math.max(16,device.limits.minUniformBufferOffsetAlignment),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
      this.resetGroup = device.createBindGroup({ layout: resetPipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: this.args } }
      ]});
      this.releases.push(() => { void tracer.retire().catch(() => undefined); });
    } catch(error) {
      this.destroy();
      void tracer.retire().catch(() => undefined);
      throw error;
    }
  }

  /** A shared bounded scratch journal, allocated only when a multi-query path needs exact replay. */
  prepareReplayJournal(command: GPUCommandContext,steps:number): GPUBuffer {
    const bytes=this.capacity*(steps+1)*16;
    if(!Number.isSafeInteger(steps)||steps<1||steps>31||
      bytes>Math.min(this.device.limits.maxBufferSize,this.device.limits.maxStorageBufferBindingSize))
      throw new RangeError("Inline exact alpha replay journal exceeds device");
    this.observe(command);
    if(this.replayJournal===null||this.replayJournal.size<bytes) {
      if(this.replayJournal!==null)this.deferRelease([this.replayJournal]);
      this.replayJournal=this.allocate("sparse qualified replay journal",bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
    }
    if(this.replayNext===null){
      this.replayNext=this.allocate("next sparse replay count",16,GPUBufferUsage.STORAGE);
      this.replayAdvanceGroup=this.device.createBindGroup({layout:this.replayAdvancePipeline.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:this.args}},{binding:1,resource:{buffer:this.replayNext}}
      ]});
    }
    return this.replayJournal;
  }

  get replayNextCount():GPUBuffer {if(this.replayNext===null)throw new Error("Sparse replay not prepared");return this.replayNext;}
  advanceReplay(pass:GPUComputePassEncoder,gate?:{buffer:GPUBuffer;offset:number}):void {
    if(this.replayAdvanceGroup===null)throw new Error("Sparse replay not prepared");
    pass.setPipeline(this.replayAdvancePipeline);pass.setBindGroup(0,this.replayAdvanceGroup);
    if(gate)pass.dispatchWorkgroupsIndirect(gate.buffer,gate.offset);else pass.dispatchWorkgroups(1);
  }

  get withWpo():boolean {return this.tracer.withWpo;}
  get partial():boolean {return this.tracer.partial;}
  get bankCount():number {return this.tracer.bankCount;}
  get resultGeometry(): GPUBuffer {return this.tracer.resultGeometry;}
  get anyHitFrontierBytes():number{return this.tracer.anyHitFrontierBytes;}
  get diagnosticFrontierReceipt():GPUBuffer|null{return this.tracer.diagnosticFrontierReceipt;}
  prepareAnyHitFrontier(command:GPUCommandContext,query:GiSceneQuery):boolean{return this.tracer.prepareAnyHitFrontier(command,query);}

  get ownedBytes(): number { return this.byteLength + this.tracer.byteLength; }

  static async create(device: GPUDevice, capacity: number, accounting?: ResourceAccounting, withWpo=false,partial=false,bankCount=1): Promise<GiInlineShadowAlphaBatch> {
    let reset = resets.get(device);
    if (reset === undefined) {
      const stride = Math.max(32,device.limits.minUniformBufferOffsetAlignment);
      const definitions = [
        ["Inline exact alpha batch reset", GI_INLINE_SHADOW_ALPHA_RESET_WGSL],
        ["Inline exact alpha partition",giInlineShadowAlphaPartitionWgsl(stride/4)],
        ["Inline exact alpha replay advance",GI_INLINE_ALPHA_REPLAY_ADVANCE_WGSL]
      ] as const;
      reset = Promise.all(definitions.map(([label,code]) => {
        const module=device.createShaderModule({label,code});
        return PipelineCompilationQueue.forDevice(device).run(
          () => device.createComputePipelineAsync({label,layout:"auto",compute:{module,entryPoint:"main"}}),label);
      })) as Promise<[GPUComputePipeline,GPUComputePipeline,GPUComputePipeline]>;
      resets.set(device,reset);
      void reset.catch(() => resets.delete(device));
    }
    const [pipeline, partition,advance] = await reset;
    const tracer = await GiCore8AlphaTrace.create(device,capacity,accounting,withWpo,partial,bankCount);
    return new GiInlineShadowAlphaBatch(device,capacity,tracer,pipeline,partition,advance,accounting);
  }

  prepare(command: GPUCommandContext, query: GiSceneQuery): boolean {
    return this.tracer.prepare(command,query);
  }
  /** Prepare an immutable encoded admission for an existing count buffer (or
   * known dense domain). The actual counters are read on GPU after producers.
   * Capacity counts requests, not workgroups, and caller supplies the maximum
   * per unit. A new larger argument buffer retires behind the command fence. */
  partition(command: GPUCommandContext, domain: number, unitWidth: number,
    maxRequestsPerUnit: number, countSource?: GPUBuffer, countWord=0, singleChunk=false): GiInlineShadowAlphaPartition {
    const device=this.device;
    const stride=Math.max(32,device.limits.minUniformBufferOffsetAlignment);
    const cap=singleChunk
      ? Math.ceil(domain/unitWidth)*unitWidth
      : Math.floor(this.capacity/maxRequestsPerUnit/unitWidth)*unitWidth;
    if(!Number.isSafeInteger(domain)||domain<1||!Number.isSafeInteger(cap)||cap<unitWidth||unitWidth<1||
      maxRequestsPerUnit<1||(countSource!==undefined&&(countWord<0||countWord*4+4>countSource.size)))
      throw new RangeError("Inline exact alpha partition exceeds admitted domain");
    const chunks=Math.ceil(domain/cap), bytes=chunks*stride;
    if(bytes>Math.min(device.limits.maxBufferSize,device.limits.maxStorageBufferBindingSize))
      throw new RangeError("Inline exact alpha argument partition exceeds device");
    this.observe(command);
    if(this.partitionArgs===null||this.partitionArgs.size<bytes) {
      if(this.partitionArgs!==null) this.deferRelease([this.partitionArgs]);
      this.partitionArgs=this.allocate("bounded partition args",bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_SRC);
    }
    const args=this.partitionArgs;
    const limit=device.limits.maxComputeWorkgroupsPerDimension;
    command.writeBuffer(this.partitionConfig,0,new Uint32Array([domain,cap,unitWidth,countSource===undefined?0xffffffff:countWord]).buffer,0,16);
    command.writeBuffer(this.partitionConfig,stride,new Uint32Array([limit,chunks,0,0]).buffer,0,16);
    const group=device.createBindGroup({layout:this.partitionPipeline.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:countSource??this.args}},
      {binding:1,resource:{buffer:args,size:bytes}},
      {binding:2,resource:{buffer:this.partitionConfig,size:16}},
      {binding:3,resource:{buffer:this.partitionConfig,offset:stride,size:16}}
    ]});
    const groups=Math.ceil(chunks/64),x=Math.min(groups,limit),rows=Math.ceil(groups/x),y=Math.min(rows,limit),z=Math.ceil(rows/y);
    if(z>limit)throw new RangeError("Inline exact alpha partition dispatch exceeds device");
    return {args,stride,chunks,encode:(pass)=>{
      pass.setPipeline(this.partitionPipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(x,y,z);
    }};
  }

  /** The owning consumer opens its existing compute pass after clearing material
   * route counters; each successive batch resets its own counters in that pass. */
  reset(command: GPUCommandContext, pass: GPUComputePassEncoder,gate?:{buffer:GPUBuffer;offset:number}): void {
    this.observe(command);
    pass.setPipeline(this.resetPipeline);
    pass.setBindGroup(0,this.resetGroup);
    if(gate)pass.dispatchWorkgroupsIndirect(gate.buffer,gate.offset);else pass.dispatchWorkgroups(1);
  }

  /** Dispatch only compacted lanes. The destination resolve is caller-specific and
   * must follow this in the same command (and before another reset). */
  encode(command: GPUCommandContext, pass: GPUComputePassEncoder, query: GiSceneQuery,
    materials: GiSceneMaterials, feedback?: GPUBuffer,gate?:{buffer:GPUBuffer;offset:number},anyHitFrontier=false): boolean {
    if (materials.capacity < this.capacity || (materials.coverageVirtual && feedback === undefined)) return false;
    this.observe(command);
    return this.tracer.encode(command,query,materials,this.requests,this.state,this.capacity,this.args,feedback,
      undefined,{sharedPass:pass,skipMaterialsReset:true,resetDispatch:gate,anyHitFrontier});
  }
}
