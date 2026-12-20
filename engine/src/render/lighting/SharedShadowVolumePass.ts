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
  sharedShadowVolumeWgsl
} from "../../shaders/lighting/shared_shadow_volume.js";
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
  private lastPipelineKey: string | null = null;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    return this.volA !== null ? SHARED_SHADOW_VOLUME_BYTES + SHARED_SHADOW_VOLUME_PARAMS_BYTES : 0;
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
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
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

  private pipelineKey(vsm: boolean, clouds: boolean, cwbvh: boolean, transmissive: boolean): string {
    return `${Number(vsm)}/${Number(clouds)}/${Number(cwbvh)}/${Number(transmissive)}`;
  }

  prepare(
    options: { readonly vsm: boolean; readonly clouds: boolean; readonly cwbvh: boolean; readonly transmissive?: boolean },
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    const allowCwbvh = options.cwbvh && (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 11;
    const transmissive = allowCwbvh && options.transmissive === true;
    const key = this.pipelineKey(options.vsm, options.clouds, allowCwbvh, transmissive);
    const existing = this.pipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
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
    const layouts: GPUBindGroupLayout[] = [
      this.device.createBindGroupLayout({ label: `SharedShadowVolume/g0/${key}`, entries: g0Entries })
    ];
    if (allowCwbvh) {
      const read = (binding: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: COMPUTE,
        buffer: { type: "read-only-storage" }
      });
      layouts.push(
        this.device.createBindGroupLayout({
          label: `SharedShadowVolume/g1-cwbvh8/${key}`,
          entries: [
            read(0),
            read(1),
            read(2),
            read(3),
            read(4),
            read(5),
            read(6),
            read(7),
            read(8),
            { binding: 9, visibility: COMPUTE, buffer: { type: "uniform" } },
            read(10)
          ]
        })
      );
    }
    const source = sharedShadowVolumeWgsl({
      vsm: options.vsm,
      clouds: options.clouds,
      cwbvh: allowCwbvh,
      transmissive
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
    if (this.destroyed) {
      return false;
    }
    const hasVsm = input.vsm != null;
    const hasClouds = input.clouds != null;
    const hasCwbvh = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 11 && input.shadowQuery != null && input.shadowQuery.shadowInlineReady;
    const transmissive = hasCwbvh && Boolean(input.shadowQuery?.hasTransparentShadowCasters);
    const key = this.pipelineKey(hasVsm, hasClouds, hasCwbvh, transmissive);
    const entry = this.pipelines.get(key);
    if (entry === undefined || entry.pipeline === undefined) {
      void this.prepare(
        { vsm: hasVsm, clouds: hasClouds, cwbvh: hasCwbvh, transmissive },
        PipelineCompilationPriority.Material
      ).catch(() => undefined);
      return false;
    }

    const res = this.ensureResources();
    // Invalidate temporal history on pipeline feature transitions (e.g. CWBVH-8 becoming ready on cold start)
    // so pre-CWBVH v_sky=1.0 froxels never linger inside sealed rooms for ~96 frames.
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
    this.device.queue.writeBuffer(res.paramsBuf, 0, packed);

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
    const g1 =
      hasCwbvh && entry.layouts[1] !== undefined
        ? input.shadowQuery!.encodeInlineShadowGroup(input.command, entry.layouts[1]!)
        : null;
    if (hasCwbvh && g1 === null) {
      return false;
    }

    const pass = beginNativeComputePass(input.command.gpu_encoder, 381, {
      label: "SharedShadowVolume/froxel"
    });
    pass.setPipeline(entry.pipeline);
    pass.setBindGroup(0, g0);
    if (g1 !== null) {
      pass.setBindGroup(1, g1);
    }
    pass.dispatchWorkgroups(
      Math.ceil(SHARED_SHADOW_VOLUME_DIMS[0] / 4),
      Math.ceil(SHARED_SHADOW_VOLUME_DIMS[1] / 4),
      Math.ceil(SHARED_SHADOW_VOLUME_DIMS[2] / 4)
    );
    pass.end();

    for (let i = 0; i < 16; i++) {
      this.prevViewProj[i] = Number(input.currViewProjection[i] ?? 0);
    }
    this.ping ^= 1;
    this.historyValid = true;
    this.lastPipelineKey = key;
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
