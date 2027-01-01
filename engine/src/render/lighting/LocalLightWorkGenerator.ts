import type { ViewGeometryExecution } from "../ViewGeometryExecution.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { worldHotInstanceGeneration } from "../../gpu/GpuFrameInstanceAbi.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import {
  LOCAL_LIGHT_ABI_VERSION,
  LOCAL_LIGHT_FRAME_BUDGET,
  LOCAL_LIGHT_FRAME_CAPACITY,
  LOCAL_LIGHT_HEADER_WORDS,
  LOCAL_LIGHT_INDEX_CAPACITY,
  LOCAL_LIGHT_MAX_ADMITTED,
  LOCAL_LIGHT_MODE,
  LOCAL_LIGHT_PARAMETERS_BYTES,
  LOCAL_LIGHT_PEAK_BUDGET,
  localLightId
} from "../../gpu/GpuLocalLightWorkAbi.js";
import {
  LOCAL_LIGHT_SCAN_WGSL,
  LOCAL_LIGHT_WORK_WGSL,
  LOCAL_LIGHT_TRANSPARENT_OCCUPANCY_WGSL,
  LOCAL_LIGHT_MEDIA_OCCUPANCY_WGSL
} from "../../shaders/local_light_work.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { localLightWorkProduct, type LocalLightWorkProduct } from "../pipeline/FrameProducts.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import {
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../../gpu/LightDatabase.js";

/** LightDatabase publishes active non-zero typed slots in its staged frame transaction. */
export function localLightPublication(lights: GPULightCollection): LocalLightPublication {
  const ids = lights.activeLocalLightIds;
  if (ids.length > LOCAL_LIGHT_MAX_ADMITTED) {
    throw new RangeError("Local light admission exceeds the complete-list profile");
  }
  return {
    buffer: lights.buffer_data,
    revision: lights.publicationRevision,
    hasShadowedLocalSources: lights.hasShadowedLocalSources,
    ids,
    currentRevision: () => lights.publicationRevision
  };
}

export interface LocalLightPublication {
  readonly buffer: GPUBuffer;
  readonly revision: number;
  /** Any actual staged local source requiring a true visibility route. */
  readonly hasShadowedLocalSources: boolean;
  /** Exact staged-or-active DB slots; no old filtered list. */
  readonly ids: Uint32Array;
  readonly currentRevision: () => number;
}

/** Small direct lists need no auxiliary occupancy/scan shaders. Froxel
 * receivers require a clustered domain even for small non-empty lists. */
export function localLightWorkMode(count:number, media:boolean): 0 | 1 | 2 {
  return count===0 ? LOCAL_LIGHT_MODE.NONE : count<=16 && !media ? LOCAL_LIGHT_MODE.DIRECT : LOCAL_LIGHT_MODE.SPARSE;
}

export interface LocalLightView {
  readonly width: number;
  readonly height: number;
  readonly near: number;
  readonly far: number;
  readonly depthConversion: readonly [number, number];
  readonly projection: readonly [number, number, number, number];
  readonly view: ArrayLike<number>;
}

export interface LocalLightWorkRequest {
  /** Optional final frame-directory segment; caller owns its completion fence.
   * The producer writes it directly. No private lookup allocation or copy. */
  readonly lookupTarget?: GPUBufferBinding;
  readonly publication: LocalLightPublication;
  readonly view: LocalLightView;
  readonly frameIndex: number;
  readonly deviceEpoch: number;
  readonly visibility?: GPUTextureView;
  readonly depth?: GPUTextureView;
  /** NONE or SPARSE in production; DIRECT remains the complete overflow mode. */
  readonly mode: 0 | 1 | 2;
  readonly indexCapacity?: number;
  readonly taskBudget?: number;
  readonly media?: boolean;
}

interface ScanStage {
  readonly entry: "scan" | "add";
  readonly groups: number;
  readonly settings: Uint32Array<ArrayBuffer>;
}

interface Allocation {
  readonly parameters: GPUBuffer;
  readonly settings?: GPUBuffer;
  readonly lookup: GPUBuffer;
  readonly lookupBinding: GPUBufferBinding;
  readonly ownsLookup: boolean;
  readonly data: GPUBuffer;
  readonly scratch?: GPUBuffer;
  readonly indirect?: GPUBuffer;
  readonly scans: GPUBuffer[];
  readonly bytes: number;
  readonly key: string;
  state: "free" | "prepared" | "encoded" | "submitted" | "destroyed";
  retired?: boolean;
  command?: GPUCommandContext;
  frame?: LocalLightWorkFrame;
}

/** A single immutable publication for the consumer of this encoded frame. */
export interface LocalLightWorkFrame {
  readonly parameters: GPUBuffer;
  readonly lookup: GPUBuffer;
  readonly lookupBinding: GPUBufferBinding;
  readonly data: GPUBuffer;
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  readonly request: LocalLightWorkRequest;
  readonly reservedBytes: number;
}

/** Owns fenced frame products; borrows the staged DB and graph-produced winner/depth. */
export class LocalLightWorkGenerator {
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly pipelines: Map<string, GPUComputePipeline>;
  private readonly allocations: Allocation[] = [];
  private readonly accountingHandles = new Map<GPUBuffer, ResourceHandle>();
  private readonly frames = new WeakMap<
    LocalLightWorkFrame,
    {
      allocation: Allocation;
      pairGroup: GPUBindGroup | null;
      scans: { stage: ScanStage; group: GPUBindGroup }[];
      taskScanCount: number;
      clusters: number;
    }
  >();
  private disposed = false;
  private readonly targetIds = new WeakMap<GPUBuffer, number>();
  private nextTargetId = 1;
  private readonly jobs: Map<"sparse" | "media" | "transparent", Promise<void>>;
  private readonly readyGroups: Set<"sparse" | "media" | "transparent">;

  /** Compile the actual sparse receiver domain; direct/empty lists do not
   * need this at all. Optional receiver occupancy is independent of base
   * clustering and therefore neither a compulsory PSO nor a serial wait. */
  preparePipelines(demand: { readonly media?:boolean; readonly transparent?:boolean } = {}): Promise<void> {
    if(this.disposed) return Promise.reject(new Error("LocalLightWork owner is retired"));
    const ensure = (kind:"sparse"|"media"|"transparent"):Promise<void> => {
      const prior=this.jobs.get(kind);
      if(prior) return prior;
      const work=(kind==="sparse" ? this.createSparsePipelines() : this.createOccupancyPipelines(kind))
        .then(()=>{this.readyGroups.add(kind);})
        .catch(error=>{this.jobs.delete(kind);throw error;});
      this.jobs.set(kind,work);
      return work;
    };
    return Promise.all([
      ensure("sparse"),
      ...(demand.media?[ensure("media")]:[]),
      ...(demand.transparent?[ensure("transparent")]:[])
    ]).then(()=>{});
  }

  constructor(
    private readonly device: GPUDevice,
    readonly deviceEpoch: number,
    private readonly graphics?: GraphicsContext,
    programs?: LocalLightWorkGenerator
  ) {
    this.pipelines = programs?.pipelines ?? new Map();
    this.jobs = programs?.jobs ?? new Map();
    this.readyGroups = programs?.readyGroups ?? new Set();
    if (!Number.isInteger(deviceEpoch) || deviceEpoch < 0 || deviceEpoch > 0xffffffff) {
      throw new RangeError("LocalLightWork epoch must fit the GPU context");
    }
    if (
      device.limits.maxComputeInvocationsPerWorkgroup < 256 ||
      device.limits.maxComputeWorkgroupSizeX < 256 ||
      device.limits.maxComputeWorkgroupStorageSize < 1024 ||
      device.limits.maxStorageBuffersPerShaderStage < 5
    ) {
      throw new RangeError("LocalLightWork requires the portable scan and five-storage profile");
    }
    void device.lost.then(() => this.destroy());
  }

  get allocatedBytes(): number {
    let bytes = 0;
    for (const allocation of this.allocations) {
      bytes += allocation.bytes;
    }
    return bytes;
  }

  get inFlightBytes(): number {
    let bytes = 0;
    for (const allocation of this.allocations) {
      if (allocation.state === "submitted") {
        bytes += allocation.bytes;
      }
    }
    return bytes;
  }

  private async createOccupancyPipelines(kind:"media"|"transparent"): Promise<void> {
    const queue=PipelineCompilationQueue.forDevice(this.device);
    const scope=queue.captureScope();
    const module=this.device.createShaderModule({
      label:`LocalLightWork/${kind} occupancy`,
      code:kind==="media"?LOCAL_LIGHT_MEDIA_OCCUPANCY_WGSL:LOCAL_LIGHT_TRANSPARENT_OCCUPANCY_WGSL
    });
    const entries: readonly (readonly [string,string])[]=kind==="media"
      ? [["media_occupancy","main"]]
      : [["transparent_prepare","transparent_prepare"],["transparent_occupancy","transparent_occupancy"]];
    await Promise.all(entries.map(async ([key,entryPoint])=>{
      const pipeline=await queue.run(
        ()=>this.device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint}}),
        {label:`LocalLightWork/${key}`,caller:"LocalLightWorkGenerator",phase:scope?.phase??"initialize",dependencies:scope?.dependencies}
      );
      this.pipelines.set(key,pipeline);
    }));
  }

  private async createSparsePipelines(): Promise<void> {
    const queue=PipelineCompilationQueue.forDevice(this.device);
    const scope=queue.captureScope();
    const jobOpts=(label:string)=>({
      label,caller:"LocalLightWorkGenerator",phase:scope?.phase??("initialize" as const),
      dependencies:scope?.dependencies
    });
    const stages = [
      "bounds",
      "occupancy",
      "schedule",
      "count",
      "allocate",
      "scatter_schedule",
      "scatter",
      "finalize"
    ];
    const module = this.device.createShaderModule({ label: "LocalLightWork", code: LOCAL_LIGHT_WORK_WGSL });
    // Pair kernels omit writable indirect arguments to preserve indirect usage scopes.
    const layout = this.device.createBindGroupLayout({
      label: "LocalLightWork/frame",
      entries: [
        { binding: 0, visibility: 4, buffer: { type: "uniform" } },
        { binding: 1, visibility: 4, buffer: { type: "uniform" } },
        { binding: 2, visibility: 4, buffer: { type: "read-only-storage" } },
        ...[3, 4, 5, 6].map(
          (binding): GPUBindGroupLayoutEntry => ({
            binding,
            visibility: 4,
            buffer: { type: "storage" }
          })
        ),
        { binding: 8, visibility: 4, texture: { sampleType: "depth" } }
      ]
    });
    const pipelineLayout = this.device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const pairLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [
        this.device.createBindGroupLayout({
          label: "LocalLightWork/pair",
          entries: [
            { binding: 0, visibility: 4, buffer: { type: "uniform" } },
            { binding: 1, visibility: 4, buffer: { type: "uniform" } },
            { binding: 2, visibility: 4, buffer: { type: "read-only-storage" } },
            ...[3, 4, 5].map(
              (binding): GPUBindGroupLayoutEntry => ({
                binding,
                visibility: 4,
                buffer: { type: "storage" }
              })
            )
          ]
        })
      ]
    });
    const jobs = stages.map(async (entryPoint) => {
      const pipeline = await queue.run(
        () =>
          this.device.createComputePipelineAsync({
            label: `LocalLightWork/${entryPoint}`,
            layout: entryPoint === "count" || entryPoint === "scatter" ? pairLayout : pipelineLayout,
            compute: { module, entryPoint }
          }),
        jobOpts(`LocalLightWork/${entryPoint}`)
      );
      this.pipelines.set(entryPoint, pipeline);
    });
    const scanModule = this.device.createShaderModule({
      label: "LocalLightWork/scan",
      code: LOCAL_LIGHT_SCAN_WGSL
    });
    const scanLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [
        this.device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: 4, buffer: { type: "uniform" } },
            { binding: 1, visibility: 4, buffer: { type: "storage" } }
          ]
        })
      ]
    });
    jobs.push(
      ...["scan", "add"].map(async (entryPoint) => {
        const pipeline = await queue.run(
          () =>
            this.device.createComputePipelineAsync({
              label: `LocalLightWork/${entryPoint}`,
              layout: scanLayout,
              compute: { module: scanModule, entryPoint }
            }),
          jobOpts(`LocalLightWork/${entryPoint}`)
        );
        this.pipelines.set(entryPoint, pipeline);
      })
    );
    await Promise.all(jobs);
  }

  prepare(request: LocalLightWorkRequest): LocalLightWorkFrame {
    const sparseRequest = request.mode === LOCAL_LIGHT_MODE.SPARSE && request.publication.ids.length > 0;
    if (this.disposed || (sparseRequest && !this.readyGroups.has("sparse"))) {
      throw new Error("LocalLightWork is unavailable or not ready");
    }
    this.validate(request);
    request = {
      ...request,
      publication: { ...request.publication, ids: request.publication.ids.slice() },
      view: {
        ...request.view,
        view: Array.from(request.view.view),
        projection: [...request.view.projection],
        depthConversion: [...request.view.depthConversion]
      }
    };
    const { width, height } = request.view;
    const n = request.publication.ids.length;
    const sparse = request.mode === LOCAL_LIGHT_MODE.SPARSE && n > 0;
    const tiles = Math.ceil(width / 32) * Math.ceil(height / 32);
    const clusters = sparse ? tiles * 24 : 1;
    if(sparse && (Math.ceil(clusters/64)*64*Math.max(1,n)>0xffffffff || Math.ceil(clusters/64)>this.device.limits.maxComputeWorkgroupsPerDimension)){
      return this.prepare({...request,mode:LOCAL_LIGHT_MODE.DIRECT});
    }
    let capacity = sparse ? (request.indexCapacity ?? LOCAL_LIGHT_INDEX_CAPACITY) : 0;
    const bounds = 0;
    const taskCounts = 8 * n;
    const taskPrefix = taskCounts + n;
    const counts = taskPrefix + n;
    const cursors = counts + clusters;
    const occupancy = cursors + clusters;
    let scratchWords = sparse ? occupancy + tiles : 1;
    const scanStages: ScanStage[] = [];
    const planScan = (source: number, destination: number, count: number): void => {
      const blocks = Math.ceil(count / 256);
      const sums = scratchWords;
      scratchWords += blocks;
      scanStages.push({
        entry: "scan",
        groups: blocks,
        settings: new Uint32Array([source, destination, sums, count])
      });
      if (blocks > 1) {
        const offsets = scratchWords;
        scratchWords += blocks;
        planScan(sums, offsets, blocks);
        scanStages.push({
          entry: "add",
          groups: blocks,
          settings: new Uint32Array([offsets, destination, 0, count])
        });
      }
    };
    if (sparse) {
      planScan(taskCounts, taskPrefix, n);
    }
    const taskScanCount = scanStages.length;
    if (sparse) {
      planScan(counts, cursors, clusters);
    }
    // A WGSL runtime array requires one element even when the logical payload is empty.
    const target = request.lookupTarget;
    const targetBytes=target?(target.size??target.buffer.size-(target.offset??0)):0;
    const lookupBytes=sparse?clusters*8:(target?targetBytes:8);
    const idWords=sparse?2*n:n;
    const dataFixed=(LOCAL_LIGHT_HEADER_WORDS+Math.max(1,idWords))*4;
    const scratchBytes=sparse?Math.max(4,scratchWords*4):0;
    const settingsBytes=sparse?32:0;
    const indirectBytes=sparse?16:0;
    const fixedBytes=128+settingsBytes+(target?0:lookupBytes)+dataFixed+scratchBytes+indirectBytes+scanStages.length*16;
    const deviceMax=Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize);
    if(sparse && (fixedBytes>LOCAL_LIGHT_FRAME_BUDGET || scratchBytes>deviceMax || lookupBytes>deviceMax)) {
      // The direct route consumes the full admitted list, not a truncated prefix.
      return this.prepare({...request,mode:LOCAL_LIGHT_MODE.DIRECT});
    }
    capacity=Math.min(capacity,Math.max(0,Math.floor(Math.min(LOCAL_LIGHT_FRAME_BUDGET-fixedBytes,deviceMax-dataFixed)/4)));
    const dataBytes=(LOCAL_LIGHT_HEADER_WORDS+Math.max(1,idWords+capacity))*4;
    const sizes=[128,settingsBytes,lookupBytes,dataBytes,scratchBytes,indirectBytes];
    if (
      target &&
      ((target.buffer.usage & (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)) !==
        (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) ||
        (target.offset ?? 0) % this.device.limits.minStorageBufferOffsetAlignment !== 0 ||
        (sparse ? targetBytes !== sizes[2] : targetBytes !== 8 && targetBytes !== tiles*24*8) ||
        (target.offset ?? 0) < 0 ||
        (target.offset ?? 0) + sizes[2]! > target.buffer.size)
    ) {
      throw new RangeError("LocalLightWork target must be the complete aligned lookup segment");
    }
    const bytes =
      sizes.reduce((sum, size) => sum + size, 0) + scanStages.length * 16 - (target ? sizes[2]! : 0);
    if (bytes > LOCAL_LIGHT_FRAME_BUDGET) {
      throw new RangeError("LocalLightWork view exceeds the negotiated 6MiB frame profile");
    }
    for (const size of sizes) {
      if (size > this.device.limits.maxStorageBufferBindingSize || size > this.device.limits.maxBufferSize) {
        throw new RangeError("LocalLightWork exceeds device buffer limits");
      }
    }
    let targetId = 0;
    if (target) {
      targetId = this.targetIds.get(target.buffer) ?? this.nextTargetId++;
      this.targetIds.set(target.buffer, targetId);
    }
    const key = `${width}/${height}/${n}/${capacity}/${sparse}/${targetId}/${target?.offset ?? 0}`;
    let allocation = this.allocations.find((value) => value.key === key && value.state === "free");
    if (!allocation) {
      for (const previous of [...this.allocations]) {
        if (
          previous.state === "free" &&
          (this.allocations.length >= LOCAL_LIGHT_FRAME_CAPACITY ||
            this.allocatedBytes + bytes > LOCAL_LIGHT_PEAK_BUDGET)
        ) {
          this.release(previous);
        }
      }
      if (
        this.allocations.length >= LOCAL_LIGHT_FRAME_CAPACITY ||
        this.allocatedBytes + bytes > LOCAL_LIGHT_PEAK_BUDGET
      ) {
        throw new Error("LocalLightWork in-flight capacity exhausted; retain the real completion fence");
      }
      const create = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
        const buffer = this.device.createBuffer({
          label: `LocalLightWork/${label}`,
          size,
          usage: usage | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        });
        const handle = this.graphics?.resource_accounting.created(
          {
            kind: "buffer",
            category: "transient",
            owner: "LocalLightWork",
            bytes: size,
            label: buffer.label
          },
          buffer
        );
        if (handle) {
          this.accountingHandles.set(buffer, handle);
        }
        return buffer;
      };
      const lookup = target?.buffer ?? create("lookup", sizes[2]!, GPUBufferUsage.STORAGE);
      allocation = {
        parameters: create("parameters", sizes[0]!, GPUBufferUsage.UNIFORM),
        ...(sparse?{settings:create("settings", sizes[1]!, GPUBufferUsage.UNIFORM)}:{}),
        lookup,
        lookupBinding: target ? { ...target } : { buffer: lookup },
        ownsLookup: target === undefined,
        data: create("data", sizes[3]!, GPUBufferUsage.STORAGE),
        ...(sparse?{
          scratch:create("scratch", sizes[4]!, GPUBufferUsage.STORAGE),
          indirect:create("indirect", sizes[5]!, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT)
        }:{}),
        scans: scanStages.map(() => create("scan parameters", 16, GPUBufferUsage.UNIFORM)),
        bytes,
        key,
        state: "free"
      };
      this.allocations.push(allocation);
    }
    const packed = new ArrayBuffer(LOCAL_LIGHT_PARAMETERS_BYTES);
    const integers = new Uint32Array(packed);
    const floats = new Float32Array(packed);
    integers.set([
      width,
      height,
      Math.ceil(width / 32),
      Math.ceil(height / 32),
      this.deviceEpoch,
      request.frameIndex,
      request.publication.revision,
      n
    ]);
    floats.set([request.view.near, request.view.far, ...request.view.depthConversion], 8);
    floats.set(request.view.projection, 12);
    floats.set(Array.from(request.view.view), 16);
    const header = new Uint32Array(LOCAL_LIGHT_HEADER_WORDS + n);
    header.set([
      LOCAL_LIGHT_ABI_VERSION,
      n === 0 ? 0 : request.mode,
      0,
      this.deviceEpoch,
      request.frameIndex,
      request.publication.revision,
      n,
      0,
      0,
      n,
      sparse ? clusters : 0,
      capacity,
      idWords,
      0,
      0,
      request.taskBudget ?? 8 * LOCAL_LIGHT_INDEX_CAPACITY
    ]);
    header.set(request.publication.ids, LOCAL_LIGHT_HEADER_WORDS);
    this.device.queue.writeBuffer(allocation.parameters, 0, packed);
    this.device.queue.writeBuffer(allocation.data, 0, header);
    if (allocation.settings) this.device.queue.writeBuffer(
      allocation.settings,
      0,
      new Uint32Array([
        bounds,
        taskCounts,
        taskPrefix,
        counts,
        cursors,
        occupancy,
        this.device.limits.maxComputeWorkgroupsPerDimension,
        Number(request.media)
      ])
    );
    const scans = scanStages.map((stage, index) => {
      this.device.queue.writeBuffer(allocation!.scans[index]!, 0, stage.settings);
      return {
        stage,
        group: this.bindGroups.create(this.device, {
          layout: this.pipelines.get(stage.entry)!.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: allocation!.scans[index]! } },
            { binding: 1, resource: { buffer: allocation!.scratch! } }
          ]
        })
      };
    });
    const pairGroup = sparse
      ? this.bindGroups.create(this.device, {
          layout: this.pipelines.get("count")!.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: allocation.parameters } },
            { binding: 1, resource: { buffer: allocation.settings! } },
            { binding: 2, resource: { buffer: request.publication.buffer } },
            { binding: 3, resource: { buffer: allocation.data } },
            { binding: 4, resource: { buffer: allocation.scratch! } },
            { binding: 5, resource: allocation.lookupBinding }
          ]
        })
      : null;
    allocation.state = "prepared";
    const frame: LocalLightWorkFrame = {
      parameters: allocation.parameters,
      lookup: allocation.lookup,
      lookupBinding: allocation.lookupBinding,
      data: allocation.data,
      request:{...request,indexCapacity:capacity},
      reservedBytes: bytes,
      lightingEntries: [
        { binding: 0, resource: { buffer: request.publication.buffer } },
        { binding: 1, resource: { buffer: allocation.parameters } },
        { binding: 2, resource: allocation.lookupBinding },
        { binding: 3, resource: { buffer: allocation.data } }
      ]
    };
    if (allocation.frame) {
      this.frames.delete(allocation.frame);
    }
    allocation.frame = frame;
    this.frames.set(frame, { allocation, pairGroup, scans, taskScanCount, clusters });
    return frame;
  }

  encode(
    command: GPUCommandContext,
    frame: LocalLightWorkFrame,
    inputs?: {
      visibility?: GPUTextureView;
      depth: GPUTextureView;
      media?: {
        readonly parameters: GPUBuffer;
        readonly volumes: GPUBuffer;
      };
      transparent?: { geometry: NativeSurfaceGeometry; capacity: number; execution: ViewGeometryExecution };
    }
  ): void {
    const state = this.frames.get(frame);
    if (
      this.disposed ||
      !state ||
      state.allocation.frame !== frame ||
      state.allocation.state !== "prepared" ||
      command.closed ||
      command.device !== this.device
    ) {
      throw new Error("LocalLightWork frame is stale or already encoded");
    }
    // prepare() owns the complete bounded allocation pool. No separate
    // two-frame encode gate: it would contradict that pool and frame admission.
    this.validate(frame.request);
    if(frame.request.mode===LOCAL_LIGHT_MODE.SPARSE&&frame.request.publication.ids.length>0&&
       ((inputs?.media&&!this.readyGroups.has("media")) || (inputs?.transparent&&!this.readyGroups.has("transparent")))){
      throw new Error("LocalLightWork requested receiver occupancy was not prepared");
    }
    const allocation = state.allocation;
    allocation.state = "encoded";
    allocation.command = command;
    command.onAborted.addOne(() => {
      if (allocation.state === "encoded") {
        allocation.state = "free";
        allocation.command = undefined;
        if (this.disposed || allocation.retired) {
          this.release(allocation);
        }
      }
    });
    command.onFinished.addOne(() => {
      allocation.state = "submitted";
      const completed = (): void => {
        allocation.state = "free";
        allocation.command = undefined;
        if (this.disposed || allocation.retired) {
          this.release(allocation);
        }
      };
      void command.gpuDone.then(completed, completed);
    });
    const encoder = command.gpu_encoder;
    command.diagnostics?.hostFact("lighting.admittedLocalLights", frame.request.publication.ids.length);
    // Direct/empty shader consumers read the complete ID list only; no
    // cluster range is sampled, so no compute work or lookup clear is needed.
    if (frame.request.mode !== LOCAL_LIGHT_MODE.SPARSE || frame.request.publication.ids.length === 0) return;
    if(!allocation.settings||!allocation.scratch||!allocation.indirect) throw new Error("Missing sparse light work buffers");
    encoder.clearBuffer(
      allocation.lookup,
      allocation.lookupBinding.offset ?? 0,
      allocation.lookupBinding.size ?? allocation.lookup.size
    );
    encoder.clearBuffer(allocation.scratch);
    encoder.clearBuffer(allocation.indirect);
    const depth = inputs?.depth ?? frame.request.depth;
    if (!depth) {
      throw new Error("LocalLightWork requires this frame's raw depth");
    }
    const group = this.bindGroups.create(this.device, {
      layout: this.pipelines.get("bounds")!.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: allocation.parameters } },
        { binding: 1, resource: { buffer: allocation.settings! } },
        { binding: 2, resource: { buffer: frame.request.publication.buffer } },
        { binding: 3, resource: { buffer: allocation.data } },
        { binding: 4, resource: { buffer: allocation.scratch! } },
        { binding: 5, resource: allocation.lookupBinding },
        { binding: 6, resource: { buffer: allocation.indirect! } },
        { binding: 8, resource: depth }
      ]
    });
    // Fuse consecutive LocalLightWork dispatches into a single compute pass (saves 10+ compute-pass
    // barriers/timestamp writes per frame while preserving WebGPU per-dispatch storage/indirect sync).
    let activePass: GPUComputePassEncoder | null = null;
    const ensurePass = (): GPUComputePassEncoder => {
      if (activePass === null) {
        activePass = beginNativeComputePass(encoder, 162, { label: "LocalLightWork/build" });
      }
      return activePass;
    };
    const endPass = (): void => {
      if (activePass !== null) {
        activePass.end();
        activePass = null;
      }
    };
    const dispatch = (entry: string, groups: number, y = 1, indirect = false): void => {
      const pass = ensurePass();
      pass.setPipeline(this.pipelines.get(entry)!);
      pass.setBindGroup(0, indirect ? state.pairGroup! : group);
      if (indirect) {
        pass.dispatchWorkgroupsIndirect(allocation.indirect!, 0);
      } else {
        pass.dispatchWorkgroups(groups, y);
      }
    };
    const scan = (start: number, end: number): void => {
      for (let index = start; index < end; index++) {
        const step = state.scans[index]!;
        const pass = ensurePass();
        pass.setPipeline(this.pipelines.get(step.stage.entry)!);
        pass.setBindGroup(0, step.group);
        pass.dispatchWorkgroups(step.stage.groups);
      }
    };
    dispatch("bounds", Math.ceil(frame.request.publication.ids.length / 64));
    scan(0, state.taskScanCount);
    dispatch("schedule", 1);
    dispatch(
      "occupancy",
      Math.ceil(frame.request.view.width / 32),
      Math.ceil(frame.request.view.height / 32)
    );
    if (inputs?.media) {
      endPass();
      const pipeline = this.pipelines.get("media_occupancy")!;
      const pass = beginNativeComputePass(encoder, 267, { label: "Fog/local light receiver union" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        this.bindGroups.create(this.device, {
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: allocation.parameters } },
            { binding: 1, resource: { buffer: allocation.settings! } },
            { binding: 2, resource: { buffer: allocation.scratch! } },
            { binding: 34, resource: { buffer: inputs.media.parameters } },
            { binding: 35, resource: { buffer: inputs.media.volumes } }
          ]
        })
      );
      const tilesX = Math.ceil(frame.request.view.width / 32);
      const tilesY = Math.ceil(frame.request.view.height / 32);
      pass.dispatchWorkgroups(Math.ceil(tilesX / 8), Math.ceil(tilesY / 8), 24);
      pass.end();
    }
    if (inputs?.transparent) {
      endPass();
      const receiver = inputs.transparent;
      const instGen = worldHotInstanceGeneration(receiver.geometry.instances);
      if (instGen !== 0) {
        const instGenWord = new Uint32Array([instGen]);
        command.writeBuffer(allocation.settings!, 28, instGenWord.buffer, 0, 4);
      }
      receiver.execution.selectBatches(command, () => {
        const dispatchBuffer = command.allocateTransientBuffer(
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
          16
        );
        const prepare = this.pipelines.get("transparent_prepare")!;
        const preparePass = beginNativeComputePass(encoder, 286, {
          label: "LocalLightWork/transparent actual count"
        });
        preparePass.setPipeline(prepare);
        preparePass.setBindGroup(
          0,
          this.bindGroups.create(this.device, {
            layout: prepare.getBindGroupLayout(0),
            entries: [{ binding: 2, resource: { buffer: receiver.geometry.completion } }]
          })
        );
        preparePass.setBindGroup(
          1,
          this.bindGroups.create(this.device, {
            layout: prepare.getBindGroupLayout(1),
            entries: [{ binding: 0, resource: { buffer: dispatchBuffer } }]
          })
        );
        preparePass.dispatchWorkgroups(1);
        preparePass.end();
        const pipeline = this.pipelines.get("transparent_occupancy")!;
        const pass = beginNativeComputePass(encoder, 286, {
          label: "LocalLightWork/transparent receiver union"
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(
          0,
          this.bindGroups.create(this.device, {
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              allocation.parameters,
              allocation.settings!,
              receiver.geometry.completion,
              receiver.geometry.instances,
              allocation.scratch!,
              receiver.geometry.residentClusters
            ].map((buffer, binding) => ({ binding, resource: { buffer } }))
          })
        );
        pass.dispatchWorkgroupsIndirect(dispatchBuffer, 0);
        pass.end();
      }, false, undefined, true);
    }
    dispatch("count", 0, 1, true);
    scan(state.taskScanCount, state.scans.length);
    dispatch("allocate", Math.ceil(state.clusters / 64));
    dispatch("scatter_schedule", 1);
    dispatch("scatter", 0, 1, true);
    dispatch("finalize", Math.ceil(state.clusters / 64));
    endPass();
  }

  abort(frame: LocalLightWorkFrame): void {
    const allocation = this.frames.get(frame)?.allocation;
    if (allocation?.frame !== frame) {
      return;
    }
    if (allocation?.state === "prepared") {
      allocation.state = "free";
    } else if (allocation?.state === "encoded") {
      allocation.command!.abort(new Error("LocalLightWork frame aborted"));
    }
    this.frames.delete(frame);
  }

  /** Macro dependency only; scans and workgroup synchronization remain shader/module-owned. */
  addToGraph(
    graph: FrameGraph,
    job: { frame: LocalLightWorkFrame },
    products: { parameters: GPUBuffer; lookup: GPUBuffer; data: GPUBuffer },
    inputs: {
      visibility?: ResourceId;
      depth: ResourceId;
      database: ResourceId;
      lookup?: ResourceId;
      media?: {
        readonly parameters: ResourceId;
        readonly volumes: ResourceId;
      };
      transparent?: {
        work: ResourceId;
        instances: ResourceId;
        metadata: ResourceId;
        product?: ResourceId;
        banks?: readonly ResourceId[];
        geometry: () => NativeSurfaceGeometry;
        execution: () => ViewGeometryExecution;
        capacity: number;
      };
    }
  ): LocalLightWorkProduct {
    const parameters = graph.import_resource(
      "LocalLightWork/parameters",
      { kind: "imported" },
      products.parameters
    );
    const lookup =
      inputs.lookup ?? graph.import_resource("LocalLightWork/lookup", { kind: "imported" }, products.lookup);
    const data = graph.import_resource("LocalLightWork/data", { kind: "imported" }, products.data);
    // Direct and empty data have already been staged and attached to the
    // command. Do not create an execution node or declare fictitious writes.
    if(job.frame.request.mode!==LOCAL_LIGHT_MODE.SPARSE)return localLightWorkProduct({
      parameters,lookup,data,width:job.frame.request.view.width,height:job.frame.request.view.height,tileSize:32,depthSlices:24
    });
    const node = graph.add("LocalLightWork/generate", job, (current, resources, context) => {
      this.encode(context.encoder as GPUCommandContext, current.frame, {
        visibility: inputs.visibility !== undefined ? resolveTextureView(resources.get(inputs.visibility)) : undefined,
        depth: resolveTextureView(resources.get(inputs.depth)),
        media:
          inputs.media === undefined
            ? undefined
            : {
                parameters: resources.get(inputs.media.parameters) as GPUBuffer,
                volumes: resources.get(inputs.media.volumes) as GPUBuffer,
              },
        transparent: inputs.transparent
          ? {
              geometry: inputs.transparent.geometry(),
              execution: inputs.transparent.execution(),
              capacity: inputs.transparent.capacity
            }
          : undefined
      });
    });
    for (const input of [
      ...(inputs.visibility === undefined ? [] : [inputs.visibility]),
      inputs.depth,
      inputs.database,
      ...(inputs.media === undefined ? [] : [inputs.media.parameters, inputs.media.volumes]),
      ...(inputs.transparent
        ? [
            inputs.transparent.work,
            inputs.transparent.instances,
            inputs.transparent.metadata,
            ...(inputs.transparent.product === undefined ? [] : [inputs.transparent.product]),
            ...(inputs.transparent.banks ?? [])
          ]
        : [])
    ]) {
      node.read(input);
    }
    node.read(parameters);
    return localLightWorkProduct({
      parameters,
      lookup: node.write(lookup),
      data: node.write(data),
      width: job.frame.request.view.width,
      height: job.frame.request.view.height,
      tileSize: 32,
      depthSlices: 24
    });
  }

  private validate(request: LocalLightWorkRequest): void {
    const { view, publication } = request;
    if (request.deviceEpoch !== this.deviceEpoch || publication.revision !== publication.currentRevision()) {
      throw new Error("LocalLightWork stale epoch/publication");
    }
    if (
      ![view.width, view.height, request.frameIndex, publication.revision].every(
        (value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff
      ) ||
      view.width === 0 ||
      view.height === 0
    ) {
      throw new RangeError("LocalLightWork invalid frame context");
    }
    if (
      view.view.length !== 16 ||
      !Array.from(view.view).every(Number.isFinite) ||
      !view.projection.every(Number.isFinite) ||
      view.projection[0] <= 0 ||
      view.projection[1] <= 0 ||
      !view.depthConversion.every(Number.isFinite) ||
      !(view.near > 0 && view.far > view.near && Number.isFinite(view.far))
    ) {
      throw new RangeError("LocalLightWork requires a finite perspective view");
    }
    if (
      ![0, 1, 2].includes(request.mode) ||
      publication.ids.length > LOCAL_LIGHT_MAX_ADMITTED ||
      (request.mode === 0 && publication.ids.length !== 0)
    ) {
      throw new RangeError("LocalLightWork admission/mode exceeded");
    }
    const seen = new Set<number>();
    for (const tuple of publication.ids) {
      const kind = tuple >>> 24;
      localLightId(tuple & 0xffffff, kind);
      const descriptor =
        kind === 0
          ? POINT_LIGHT_DESCRIPTOR
          : kind === 1
            ? SPOT_LIGHT_DESCRIPTOR
            : RECT_AREA_LIGHT_DESCRIPTOR;
      if ((tuple & 0xffffff) >= descriptor.page_limit * descriptor.elements_per_page) {
        throw new RangeError("Local light slot exceeds the actual typed database table");
      }
      if (seen.has(tuple)) {
        throw new Error("Duplicate local light admission");
      }
      seen.add(tuple);
    }
    for (const value of [
      request.indexCapacity ?? LOCAL_LIGHT_INDEX_CAPACITY,
      request.taskBudget ?? 8 * LOCAL_LIGHT_INDEX_CAPACITY
    ]) {
      if (!Number.isInteger(value) || value < 0 || value > 8 * LOCAL_LIGHT_INDEX_CAPACITY) {
        throw new RangeError("LocalLightWork invalid bounded capacity");
      }
    }

  }

  /** No new consumer in the successfully submitted replacement frame. */
  releaseFrameResources(): void {
    if (this.allocations.some((value) => value.state === "prepared" || value.state === "encoded")) {
      throw new Error("LocalLightWork release requires a frame boundary");
    }
    this.bindGroups.clear();
    for (const allocation of [...this.allocations]) {
      allocation.retired = true;
      for (const buffer of this.ownedBuffers(allocation)) {
        const handle = this.accountingHandles.get(buffer);
        if (handle) {
          this.graphics?.resource_accounting.setRetired(handle, true);
        }
      }
      if (allocation.state === "free") {
        this.release(allocation);
      }
    }
  }

  destroy(): void {
    this.bindGroups.clear();
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const allocation of [...this.allocations]) {
      if (allocation.state === "encoded") {
        allocation.command!.abort(new Error("LocalLightWork owner retired"));
      } else if (allocation.state !== "submitted") {
        this.release(allocation);
      }
    }
  }

  private ownedBuffers(allocation: Allocation): GPUBuffer[] {
    return [
      allocation.parameters,allocation.data,
      ...(allocation.ownsLookup?[allocation.lookup]:[]),
      ...(allocation.settings?[allocation.settings]:[]),
      ...(allocation.scratch?[allocation.scratch]:[]),
      ...(allocation.indirect?[allocation.indirect]:[]),
      ...allocation.scans
    ];
  }

  private release(allocation: Allocation): void {
    if (allocation.state === "destroyed") {
      return;
    }
    allocation.state = "destroyed";
    if (allocation.frame) {
      this.frames.delete(allocation.frame);
      allocation.frame = undefined;
    }
    allocation.command = undefined;
    for (const buffer of this.ownedBuffers(allocation)) {
      buffer.destroy();
      const handle = this.accountingHandles.get(buffer);
      if (handle) {
        this.graphics?.resource_accounting.destroyed(handle);
        this.accountingHandles.delete(buffer);
      }
    }
    const index = this.allocations.indexOf(allocation);
    if (index >= 0) {
      this.allocations.splice(index, 1);
    }
  }
}
