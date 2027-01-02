/**
 * Card H2 (V2-H2-Ultra Pillar 4): Shared `64x36x32` Froxel / Forward-Transparency Shadow Volume owner.
 *
 * Strictly `0 Pass / 0 B` when neither shadowed Froxel Fog nor forward Transparency is active.
 * When active, allocates `1.125 MiB` double-buffered `64x36x32 rgba16float` (`A/B` ping-pong) +
 * `256 B` uniform params and dispatches ONE `4x4x4` compute pass (Scope 381, `0.5 ray/froxel/frame`).
 */
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  packSharedShadowVolumeParams,
  SHARED_SHADOW_VOLUME_BYTES,
  SHARED_SHADOW_VOLUME_DIMS,
  SHARED_SHADOW_VOLUME_FORMAT,
  SHARED_SHADOW_VOLUME_PARAMS_BYTES,
  SHARED_SHADOW_VOLUME_STATUS_RESET_WGSL,
  sharedShadowVolumeWgsl
} from "../../shaders/lighting/shared_shadow_volume.js";
import {
  bindProductionPipelineObject,
  noteProductionPipelineExecuted,
  recordProductionPipelineAudit
} from "../../gpu/RuntimePipelineAudit.js";
import { acquireCore8SpatialQueryGroup } from "../../primitives/SpatialQueryPrimitives.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

const COMPUTE = 4; // GPUShaderStage.COMPUTE (safe under Node/SSR import)

interface PipelineEntry {
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

export interface SharedShadowVolumeVsmInputs {
  readonly constants: GPUBuffer;
  readonly descriptors: {
    readonly buffer: GPUBuffer;
    readonly offset: number;
    readonly size: number;
  };
  readonly atlas: GPUTextureView;
  readonly sampler: GPUSampler;
}

export interface SharedShadowVolumeCloudInputs {
  readonly parameters: GPUBuffer;
  readonly bsm: GPUTextureView;
}

export interface SharedShadowVolumeEncodeInput {
  readonly command: GPUCommandContext;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly currViewProjection: ArrayLike<number>;
  readonly cameraPosition: readonly [number, number, number];
  readonly sunDirectionToLight: readonly [number, number, number];
  readonly nearDistance: number;
  readonly farDistance: number;
  readonly frameIndex: number;
  readonly resetHistory?: boolean;
  readonly vsm?: SharedShadowVolumeVsmInputs | null;
  readonly clouds?: SharedShadowVolumeCloudInputs | null;
  readonly shadowQuery?: GiSceneQuery | null;
}

export class SharedShadowVolumePass {
  private readonly pipelines = new Map<string, PipelineEntry>();
  private statusReset: PipelineEntry | null = null;
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(SHARED_SHADOW_VOLUME_PARAMS_BYTES);
  private readonly prevViewProj = new Float32Array(16);

  private linearSamplerObj: GPUSampler | null = null;
  private volA: GPUTexture | null = null;
  private volAView: GPUTextureView | null = null;
  private volB: GPUTexture | null = null;
  private volBView: GPUTextureView | null = null;
  private paramsBuf: GPUBuffer | null = null;
  private ping = 0;
  private historyValid = false;
  private pending:{command:GPUCommandContext;view:GPUTextureView;params:GPUBuffer}|null=null;
  private lastPipelineKey: string | null = null;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    return this.volA !== null ? SHARED_SHADOW_VOLUME_BYTES + SHARED_SHADOW_VOLUME_PARAMS_BYTES : 0;
  }

  currentResult(command:GPUCommandContext):Readonly<{view:GPUTextureView;params:GPUBuffer}>|null {
    return this.pending?.command===command?this.pending:null;
  }

  get currentView(): GPUTextureView | null {
    if (this.volAView === null || this.volBView === null) {
      return null;
    }
    // `ping` flipped after write, so (ping ^ 1) holds the most recently written volume.
    return (this.ping & 1) === 1 ? this.volBView : this.volAView;
  }

  get paramsBuffer(): GPUBuffer | null {
    return this.paramsBuf;
  }

  get sampler(): GPUSampler {
    this.linearSamplerObj ??= this.device.createSampler({
      label: "SharedShadowVolume/3d linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge"
    });
    return this.linearSamplerObj;
  }

  invalidate(): void {
    this.historyValid = false;
    this.lastPipelineKey = null;
  }

  private track(res: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number, label: string): void {
    if (this.accounting !== undefined) {
      this.tracked.set(
        res,
        this.accounting.created({
          kind,
          owner: "SharedShadowVolume",
          category: "history",
          bytes,
          label
        })
      );
    }
  }

  private releaseTracked(res: GPUBuffer | GPUTexture | null, immediate = false): void {
    if (res === null) {
      return;
    }
    const handle = this.tracked.get(res);
    this.tracked.delete(res);
    if (immediate) {
      res.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
      return;
    }
    if (handle !== undefined) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = () => {
      res.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
    };
    const done = this.device.queue?.onSubmittedWorkDone?.();
    if (done !== undefined) {
      void done.then(finalize, finalize);
    } else {
      finalize();
    }
  }

  /** Strictly releases all GPU textures/buffers (`0 B`) when neither FogView shadows nor Transparency is active. */
  releaseResources(immediate = false): void {
    if (this.volA === null && this.volB === null && this.paramsBuf === null) {
      return;
    }
    this.releaseTracked(this.volA, immediate);
    this.releaseTracked(this.volB, immediate);
    this.releaseTracked(this.paramsBuf, immediate);
    this.volA = null;
    this.volAView = null;
    this.volB = null;
    this.volBView = null;
    this.paramsBuf = null;
    this.pending=null;
    this.ping = 0;
    this.historyValid = false;
    this.lastPipelineKey = null;
    this.bindGroups.clear();
  }

  private ensureResources(): {
    readonly prevView: GPUTextureView;
    readonly currView: GPUTextureView;
    readonly paramsBuf: GPUBuffer;
  } {
    if (this.volA === null || this.volB === null || this.paramsBuf === null) {
      const [w, h, d] = SHARED_SHADOW_VOLUME_DIMS;
      const oneBytes = w * h * d * 8;
      this.volA = this.device.createTexture({
        label: "SharedShadowVolume/A (64x36x32 rgba16float)",
        size: [w, h, d],
        dimension: "3d",
        format: SHARED_SHADOW_VOLUME_FORMAT,
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.volA, "texture", oneBytes, this.volA.label);
      this.volB = this.device.createTexture({
        label: "SharedShadowVolume/B (64x36x32 rgba16float)",
        size: [w, h, d],
        dimension: "3d",
        format: SHARED_SHADOW_VOLUME_FORMAT,
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.volB, "texture", oneBytes, this.volB.label);
      this.volAView = this.volA.createView({ dimension: "3d" });
      this.volBView = this.volB.createView({ dimension: "3d" });
      this.paramsBuf = this.device.createBuffer({
        label: "SharedShadowVolume/params (256 B)",
        size: SHARED_SHADOW_VOLUME_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      this.track(this.paramsBuf, "buffer", SHARED_SHADOW_VOLUME_PARAMS_BYTES, this.paramsBuf.label);
      this.ping = 0;
      this.historyValid = false;
      this.bindGroups.clear();
    }
    const isPing0 = (this.ping & 1) === 0;
    return {
      prevView: isPing0 ? this.volAView! : this.volBView!,
      currView: isPing0 ? this.volBView! : this.volAView!,
      paramsBuf: this.paramsBuf
    };
  }

  private canQualifyStatus(vsm: boolean, cwbvh: boolean): boolean {
    // Core-8 storage count: status(1) + vsm(0..1) + cwbvh(0..4) <= 6 <= 8.
    const needed = 1 + (vsm ? 1 : 0) + (cwbvh ? 4 : 0);
    return this.device.limits.maxStorageBuffersPerShaderStage >= needed;
  }

  private pipelineKey(vsm:boolean,clouds:boolean,cwbvh:boolean,transmissive:boolean,
    mode:"base"|"append"|"resolve"="base",status=this.canQualifyStatus(vsm,cwbvh),withWpo=false,partial=false):string {
    return `${Number(vsm)}/${Number(clouds)}/${Number(cwbvh)}/${Number(transmissive)}/${mode}/${Number(status)}/${Number(cwbvh&&withWpo)}/${Number(cwbvh&&partial)}`;
  }

  private ensureStatusReset():PipelineEntry {
    if(this.statusReset!==null)return this.statusReset;
    const resetEntries: GPUBindGroupLayoutEntry[] = [{ binding: 0, visibility: COMPUTE, buffer: { type: "storage" } }];
    const resetAudit = recordProductionPipelineAudit(this.device, {
      label: "SharedShadowVolume/qualification reset",
      kind: "compute",
      layoutDescriptors: [{ entries: resetEntries }]
    });
    const layouts=[this.device.createBindGroupLayout({entries:resetEntries})];
    const module=this.device.createShaderModule({label:"SharedShadowVolume/qualification reset",code:SHARED_SHADOW_VOLUME_STATUS_RESET_WGSL});
    const entry:PipelineEntry={layouts,ready:Promise.resolve()};
    const ready=PipelineCompilationQueue.forDevice(this.device).run(
      ()=>this.device.createComputePipelineAsync({label:"SharedShadowVolume/qualification reset",layout:this.device.createPipelineLayout({bindGroupLayouts:layouts}),compute:{module,entryPoint:"main"}}),
      "SharedShadowVolume/qualification reset").then(p=>{
        entry.pipeline=p;
        bindProductionPipelineObject(this.device, resetAudit, p);
      });
    Object.assign(entry,{ready});this.statusReset=entry;
    void ready.catch(()=>{if(this.statusReset===entry)this.statusReset=null;});
    return entry;
  }

  prepare(
    options: { readonly vsm: boolean; readonly clouds: boolean; readonly cwbvh: boolean; readonly transmissive?: boolean; readonly alphaMode?:"base"|"append"|"resolve"; readonly withWpo?:boolean; readonly partial?:boolean },
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    // Strict Core-8 budget: status(0..1) + vsm(0..1) + Core-8 CWBVH(4) <= 6 <= 8 storage buffers!
    const allowCwbvh = options.cwbvh && (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 6;
    const transmissive = allowCwbvh && options.transmissive === true;
    const mode = "base";
    const status = this.canQualifyStatus(options.vsm, allowCwbvh);
    const key = this.pipelineKey(options.vsm, options.clouds, allowCwbvh, transmissive, mode, status, options.withWpo, options.partial);
    if (status) this.ensureStatusReset();
    const existing = this.pipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: status ? "storage" : "uniform" } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 2, visibility: COMPUTE, sampler: { type: "filtering" } },
      {
        binding: 3,
        visibility: COMPUTE,
        storageTexture: { format: SHARED_SHADOW_VOLUME_FORMAT, access: "write-only", viewDimension: "3d" }
      }
    ];
    if (options.vsm) {
      g0Entries.push(
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 7, visibility: COMPUTE, sampler: { type: "non-filtering" } }
      );
    }
    if (options.clouds) {
      g0Entries.push(
        { binding: 8, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 9, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d-array" } }
      );
    }
    const layoutDescriptors: GPUBindGroupLayoutDescriptor[] = [
      { label: `SharedShadowVolume/g0/${key}`, entries: g0Entries }
    ];
    const layouts: GPUBindGroupLayout[] = [
      this.device.createBindGroupLayout(layoutDescriptors[0]!)
    ];
    if (allowCwbvh) {
      const read = (binding: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: COMPUTE,
        buffer: { type: "read-only-storage" }
      });
      const g1Entries: GPUBindGroupLayoutEntry[] = [
        read(0),
        options.partial ? { binding: 1, visibility: COMPUTE, buffer: { type: "storage" } } : read(1),
        read(2),
        read(3),
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...(options.withWpo
          ? ([
              { binding: 11, visibility: COMPUTE, buffer: { type: "uniform" } },
              { binding: 12, visibility: COMPUTE, texture: { sampleType: "float" } },
              { binding: 13, visibility: COMPUTE, sampler: { type: "filtering" } }
            ] as GPUBindGroupLayoutEntry[])
          : [])
      ];
      layoutDescriptors.push({ label: `SharedShadowVolume/g1-core8/${key}`, entries: g1Entries });
      layouts.push(this.device.createBindGroupLayout(layoutDescriptors[1]!));
    }
    const froxelAudit = recordProductionPipelineAudit(this.device, {
      label: `SharedShadowVolume/froxel/${key}`,
      kind: "compute",
      layoutDescriptors
    });
    const source = sharedShadowVolumeWgsl({
      vsm: options.vsm,
      clouds: options.clouds,
      cwbvh: allowCwbvh,
      transmissive,
      alphaMode: mode,
      qualifiedStatus: status,
      withWpo: options.withWpo,
      partial: options.partial
    });
    const entry: PipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: `SharedShadowVolume/froxel/${key}`,
            code: source
          });
          const layout = this.device.createPipelineLayout({ bindGroupLayouts: [...layouts] });
          return await this.device.createComputePipelineAsync({
            label: `SharedShadowVolume/froxel/${key}`,
            layout,
            compute: { module, entryPoint: "main" }
          });
        },
        `SharedShadowVolume/froxel/${key}`,
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
        bindProductionPipelineObject(this.device, froxelAudit, pipeline);
      })
      .catch((error) => {
        if (this.pipelines.get(key) === entry) {
          this.pipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.pipelines.set(key, entry);
    return ready;
  }

  encode(input: SharedShadowVolumeEncodeInput): boolean {
    if (this.pending !== null) throw new Error("Volume shadow already has an unsubmitted publication");
    if (this.destroyed) {
      return false;
    }
    const hasVsm = input.vsm != null;
    const hasClouds = input.clouds != null;
    const hasCwbvh =
      (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 6 &&
      input.shadowQuery != null &&
      input.shadowQuery.shadowInlineReady &&
      input.shadowQuery.canEncodeCoreMeta();
    if (input.shadowQuery != null && !hasCwbvh) return false;
    const withWpo = input.shadowQuery?.hasWindGeometry === true;
    const partial = input.shadowQuery?.hasMissingSubtrees === true;
    if (withWpo && (!input.shadowQuery!.wpoAuxiliaryReady || input.shadowQuery!.windBindings(input.command) === undefined)) return false;
    const transmissive = hasCwbvh && Boolean(input.shadowQuery?.hasTransparentShadowCasters);
    const status = this.canQualifyStatus(hasVsm, hasCwbvh);
    const key = this.pipelineKey(hasVsm, hasClouds, hasCwbvh, transmissive, "base", status, withWpo, partial);
    const base = this.pipelines.get(key);
    if (base?.pipeline === undefined || (status && this.ensureStatusReset().pipeline === undefined)) {
      void this.prepare({ vsm: hasVsm, clouds: hasClouds, cwbvh: hasCwbvh, transmissive, withWpo, partial }, PipelineCompilationPriority.Material).catch(() => undefined);
      return false;
    }
    const entry = base;
    const res = this.ensureResources();
    const historyValid = this.historyValid && input.resetHistory !== true && this.lastPipelineKey === key;
    const packed = packSharedShadowVolumeParams(
      {
        inverseViewProjection: input.inverseViewProjection,
        prevViewProjection: historyValid ? this.prevViewProj : input.currViewProjection,
        currViewProjection: input.currViewProjection,
        cameraPosition: input.cameraPosition,
        sunDirectionToLight: input.sunDirectionToLight,
        nearDistance: input.nearDistance,
        farDistance: input.farDistance,
        frameIndex: input.frameIndex,
        active: true,
        historyValid,
        vsmActive: hasVsm,
        cloudsActive: hasClouds,
        cwbvhActive: hasCwbvh,
        transmissive
      },
      this.paramsData
    );
    if(status) {
      // Keep the previous GPU pending counter in the reserved 32-bit word; the
      // first dispatch moves it to the previous-validity bit, zeroes current.
      this.device.queue.writeBuffer(res.paramsBuf,0,packed,0,236);
      this.device.queue.writeBuffer(res.paramsBuf,240,packed,240,16);
    } else {
      new Uint32Array(packed)[59]=1; // low-binding variant checks every actual tap
      this.device.queue.writeBuffer(res.paramsBuf,0,packed);
    }

    const g0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: res.paramsBuf } },
      { binding: 1, resource: res.prevView },
      { binding: 2, resource: this.sampler },
      { binding: 3, resource: res.currView }
    ];
    if (hasVsm && input.vsm != null) {
      g0Entries.push(
        { binding: 4, resource: { buffer: input.vsm.constants } },
        {
          binding: 5,
          resource: {
            buffer: input.vsm.descriptors.buffer,
            offset: input.vsm.descriptors.offset,
            size: input.vsm.descriptors.size
          }
        },
        { binding: 6, resource: input.vsm.atlas },
        { binding: 7, resource: input.vsm.sampler }
      );
    }
    if (hasClouds && input.clouds != null) {
      g0Entries.push(
        { binding: 8, resource: { buffer: input.clouds.parameters } },
        { binding: 9, resource: input.clouds.bsm }
      );
    }
    const g0 = this.bindGroups.create(this.device, {
      layout: entry.layouts[0]!,
      entries: g0Entries
    });
    const extraStorage = (status ? 1 : 0) + (hasVsm ? 1 : 0);
    const spatialBinding =
      hasCwbvh && entry.layouts[1] !== undefined
        ? acquireCore8SpatialQueryGroup(input.shadowQuery!, input.command, entry.layouts[1]!, extraStorage, {
            smoothNormals: false,
            bankCount: 1
          })
        : null;
    const g1 = spatialBinding?.bindGroup ?? null;
    if (hasCwbvh && g1 === null) return false;
    const pass = beginNativeComputePass(input.command.gpu_encoder, 381, { label: "SharedShadowVolume/froxel" });
    if (status) {
      const reset = this.ensureStatusReset();
      const resetGroup = this.bindGroups.create(this.device, {
        layout: reset.layouts[0]!,
        entries: [{ binding: 0, resource: { buffer: res.paramsBuf } }]
      });
      noteProductionPipelineExecuted(this.device, reset.pipeline!);
      pass.setPipeline(reset.pipeline!);
      pass.setBindGroup(0, resetGroup);
      pass.dispatchWorkgroups(1);
    }
    noteProductionPipelineExecuted(this.device, entry.pipeline!);
    pass.setPipeline(entry.pipeline!);
    pass.setBindGroup(0, g0);
    if (g1 !== null) pass.setBindGroup(1, g1);
    pass.dispatchWorkgroups(
      Math.ceil(SHARED_SHADOW_VOLUME_DIMS[0] / 4),
      Math.ceil(SHARED_SHADOW_VOLUME_DIMS[1] / 4),
      Math.ceil(SHARED_SHADOW_VOLUME_DIMS[2] / 4)
    );
    pass.end();

    const nextVP=Float32Array.from(input.currViewProjection);
    const pending={command:input.command,view:res.currView,params:res.paramsBuf};
    this.pending=pending;
    input.command.observeSubmission({
      submitted:()=>{
        if(this.pending!==pending)return;
        this.prevViewProj.set(nextVP);
        this.ping^=1;
        this.historyValid=true;
        this.lastPipelineKey=key;
        this.pending=null;
      },
      aborted:()=>{if(this.pending===pending)this.pending=null;},
      failed:()=>{if(this.pending===pending)this.pending=null;this.historyValid=false;}
    });
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseResources(true);
    this.pipelines.clear();
    this.bindGroups.clear();
    this.linearSamplerObj = null;
  }
}
