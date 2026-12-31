/**
 * Unified Single-Pass Physical Glass & Water GPU Owner (`Transparency/SolidGlassRefract`, Scope 386).
 *
 * Replaces 2,113 lines of 6-pass CWBVH-8 / SHaRC / checkerboard glass tracing with ONE coherent
 * compute pass consuming `WorldRadianceField`, `UnifiedShadowSystem` Sun CSM, and post-sky `opaqueHdr`.
 * Strictly on-demand (`0 B` persistent history, `0` dispatches when no refractive surface is visible).
 */
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { GI_CWBVH8_SHADOW_OPTICS_BYTES } from "../../shaders/gi/gi_cwbvh8.js";
import { WRF_PARAMS_BYTES } from "../../shaders/gi/world_radiance_field.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import {
  packSolidGlassParams,
  SOLID_GLASS_PARAMS_BYTES,
  unifiedGlassWaterWgsl,
  type SolidGlassPunctualLightInput
} from "../../shaders/lighting/solid_glass_refraction.js";
import type { WrfReadResources } from "../gi/WorldRadianceField.js";

export type { SolidGlassPunctualLightInput };

export interface SolidGlassRefractiveBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface SolidGlassRefractionEncodeInput {
  readonly command: GPUCommandContext;
  readonly width: number;
  readonly height: number;
  readonly inverseViewProjection: Float32Array;
  readonly viewProjection: Float32Array;
  readonly prevViewProjection?: Float32Array | null;
  readonly cameraPosition: readonly [number, number, number];
  readonly preExposure: number;
  readonly sunDirection: readonly [number, number, number];
  readonly sunActive: boolean;
  readonly sunIrradiance: readonly [number, number, number];
  readonly skyScale: number;
  readonly glassGbuf: GPUTexture;
  readonly glassDepth: GPUTexture;
  /** Post-sky + fog resolved HDR (used for thin glass pass-through, submerged water, and reflections). */
  readonly opaqueHdr: GPUTexture;
  readonly opaqueDepth: GPUTexture;
  readonly outputHdr: GPUTexture;
  readonly skySpecIbl?: GPUTextureView | null;
  readonly shadowOpticsBuffer?: GPUBuffer | null;
  readonly wrf?: WrfReadResources | null;
  readonly sunCsm?: {
    readonly constants: GPUBuffer;
    readonly atlasView: GPUTextureView;
    readonly compareSampler: GPUSampler;
  } | null;
  readonly transmissionTermsBuffer?: GPUBuffer | null;
  readonly reflectionVirtualMotion?: GPUTexture | null;
  readonly opticalVirtualMotionOut?: GPUTexture | null;
  readonly frameIndex?: number;
}

interface GlassPipelineEntry {
  readonly g0Layout: GPUBindGroupLayout;
  readonly g1Layout: GPUBindGroupLayout;
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

const COMPUTE = GPUShaderStage.COMPUTE;

export class SolidGlassRefractionPass {
  private readonly pipelines = new Map<boolean, GlassPipelineEntry>();
  private readonly bindGroups = new GpuBindGroupCache(64);
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);

  private paramsBuf: GPUBuffer | null = null;
  private linearSampler: GPUSampler | null = null;
  private dummyOpticsBuf: GPUBuffer | null = null;
  private dummySkyTex: GPUTexture | null = null;
  private dummySkyView: GPUTextureView | null = null;
  private dummyVmotionInTex: GPUTexture | null = null;
  private dummyVmotionInView: GPUTextureView | null = null;
  private dummyVmotionOutTex: GPUTexture | null = null;
  private dummyVmotionOutView: GPUTextureView | null = null;
  private dummyWrfParamsBuf: GPUBuffer | null = null;
  private dummyWrfStorageBuf: GPUBuffer | null = null;
  private dummyCsmConstBuf: GPUBuffer | null = null;
  private dummyCsmAtlasTex: GPUTexture | null = null;
  private dummyCsmAtlasView: GPUTextureView | null = null;
  private dummyCsmSampler: GPUSampler | null = null;

  private _lastOpticalVirtualMotionPopulated = false;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get lastOpticalVirtualMotionPopulated(): boolean {
    return this._lastOpticalVirtualMotionPopulated;
  }

  get lastOpticalPendingEvidence(): null {
    return null;
  }

  get lastRasterActivationEvidence(): null {
    return null;
  }

  get allocatedBytes(): number {
    let bytes = 0;
    for (const res of this.tracked.keys()) {
      if ("size" in res) {
        bytes += res.size;
      } else {
        bytes += res.width * res.height * 8;
      }
    }
    return bytes;
  }

  markOpticalVirtualMotionUnused(): void {
    this._lastOpticalVirtualMotionPopulated = false;
  }

  private trackBuffer(buf: GPUBuffer, label: string, bytes: number): GPUBuffer {
    if (this.accounting) {
      this.tracked.set(
        buf,
        this.accounting.created(
          { kind: "buffer", category: "work-cache", owner: "SolidGlassRefraction", label, bytes },
          buf
        )
      );
    }
    return buf;
  }

  private trackTexture(tex: GPUTexture, label: string, bytes: number): GPUTexture {
    if (this.accounting) {
      this.tracked.set(
        tex,
        this.accounting.created(
          { kind: "texture", category: "work-cache", owner: "SolidGlassRefraction", label, bytes },
          tex
        )
      );
    }
    return tex;
  }

  private ensureResources(): void {
    if (this.paramsBuf !== null) {
      return;
    }
    this.paramsBuf = this.trackBuffer(
      this.device.createBuffer({
        label: "UnifiedGlassWater/params",
        size: SOLID_GLASS_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      }),
      "UnifiedGlassWater/params",
      SOLID_GLASS_PARAMS_BYTES
    );
    this.linearSampler = this.device.createSampler({
      label: "UnifiedGlassWater/linear",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.dummyOpticsBuf = this.trackBuffer(
      this.device.createBuffer({
        label: "UnifiedGlassWater/dummyOptics",
        size: GI_CWBVH8_SHADOW_OPTICS_BYTES,
        usage: GPUBufferUsage.STORAGE
      }),
      "UnifiedGlassWater/dummyOptics",
      GI_CWBVH8_SHADOW_OPTICS_BYTES
    );
    this.dummySkyTex = this.trackTexture(
      this.device.createTexture({
        label: "UnifiedGlassWater/dummySky",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      "UnifiedGlassWater/dummySky",
      8
    );
    this.dummySkyView = createNativeTextureView(this.dummySkyTex);
    this.dummyVmotionInTex = this.trackTexture(
      this.device.createTexture({
        label: "UnifiedGlassWater/dummyVmotionIn",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      "UnifiedGlassWater/dummyVmotionIn",
      8
    );
    this.dummyVmotionInView = createNativeTextureView(this.dummyVmotionInTex);
    this.dummyVmotionOutTex = this.trackTexture(
      this.device.createTexture({
        label: "UnifiedGlassWater/dummyVmotionOut",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING
      }),
      "UnifiedGlassWater/dummyVmotionOut",
      8
    );
    this.dummyVmotionOutView = createNativeTextureView(this.dummyVmotionOutTex);
    this.dummyWrfParamsBuf = this.trackBuffer(
      this.device.createBuffer({
        label: "UnifiedGlassWater/dummyWrfParams",
        size: WRF_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM
      }),
      "UnifiedGlassWater/dummyWrfParams",
      WRF_PARAMS_BYTES
    );
    this.dummyWrfStorageBuf = this.trackBuffer(
      this.device.createBuffer({
        label: "UnifiedGlassWater/dummyWrfStorage",
        size: 16,
        usage: GPUBufferUsage.STORAGE
      }),
      "UnifiedGlassWater/dummyWrfStorage",
      16
    );
    this.dummyCsmConstBuf = this.trackBuffer(
      this.device.createBuffer({
        label: "UnifiedGlassWater/dummyCsmConst",
        size: VSM_PROJECTION_CONSTANT_BYTES,
        usage: GPUBufferUsage.UNIFORM
      }),
      "UnifiedGlassWater/dummyCsmConst",
      VSM_PROJECTION_CONSTANT_BYTES
    );
    this.dummyCsmAtlasTex = this.trackTexture(
      this.device.createTexture({
        label: "UnifiedGlassWater/dummyCsmAtlas",
        size: [1, 1],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      "UnifiedGlassWater/dummyCsmAtlas",
      4
    );
    this.dummyCsmAtlasView = this.dummyCsmAtlasTex.createView({ aspect: "depth-only" });
    this.dummyCsmSampler = this.device.createSampler({
      label: "UnifiedGlassWater/dummyCsmCompare",
      minFilter: "linear",
      magFilter: "linear",
      compare: "greater-equal"
    });
  }

  prepare(
    _options?: unknown,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    return this.ensurePipeline(false, priority).ready;
  }

  private ensurePipeline(
    lightingTerms: boolean,
    priority = PipelineCompilationPriority.Normal
  ): GlassPipelineEntry {
    const existing = this.pipelines.get(lightingTerms);
    if (existing !== undefined) {
      return existing;
    }
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 4, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 5, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 6, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 7, visibility: COMPUTE, texture: { sampleType: "float" } },
      { binding: 8, visibility: COMPUTE, sampler: { type: "filtering" } },
      { binding: 9, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 10, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      ...(lightingTerms ? [{ binding: 11, visibility: COMPUTE, buffer: { type: "storage" as const } }] : [])
    ];
    const g0Layout = this.device.createBindGroupLayout({
      label: `UnifiedGlassWater/g0/${Number(lightingTerms)}`,
      entries: g0Entries
    });
    const g1Layout = this.device.createBindGroupLayout({
      label: `UnifiedGlassWater/g1/${Number(lightingTerms)}`,
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 5, visibility: COMPUTE, sampler: { type: "comparison" } }
      ]
    });
    const layout = this.device.createPipelineLayout({
      label: `UnifiedGlassWater/layout/${Number(lightingTerms)}`,
      bindGroupLayouts: [g0Layout, g1Layout]
    });
    const entry: GlassPipelineEntry = { g0Layout, g1Layout, ready: Promise.resolve() };
    const code = unifiedGlassWaterWgsl(lightingTerms);
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const mod = this.device.createShaderModule({
            label: `UnifiedGlassWater/${Number(lightingTerms)}`,
            code
          });
          return this.device.createComputePipelineAsync({
            label: `UnifiedGlassWater/${Number(lightingTerms)}`,
            layout,
            compute: { module: mod, entryPoint: "main" }
          });
        },
        `UnifiedGlassWater/${Number(lightingTerms)}`,
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.pipelines.get(lightingTerms) === entry) {
          this.pipelines.delete(lightingTerms);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.pipelines.set(lightingTerms, entry);
    return entry;
  }

  encode(input: SolidGlassRefractionEncodeInput): boolean {
    if (this.destroyed || input.width <= 0 || input.height <= 0) {
      this._lastOpticalVirtualMotionPopulated = false;
      return false;
    }
    const lightingTerms = input.transmissionTermsBuffer !== null && input.transmissionTermsBuffer !== undefined;
    const entry = this.ensurePipeline(lightingTerms, PipelineCompilationPriority.Material);
    if (entry.pipeline === undefined) {
      this._lastOpticalVirtualMotionPopulated = false;
      return false;
    }

    this.ensureResources();
    const opticsBuf = input.shadowOpticsBuffer ?? this.dummyOpticsBuf!;
    const opticsCount =
      input.shadowOpticsBuffer !== null && input.shadowOpticsBuffer !== undefined
        ? Math.floor(input.shadowOpticsBuffer.size / GI_CWBVH8_SHADOW_OPTICS_BYTES)
        : 0;
    const hasWrf = input.wrf !== null && input.wrf !== undefined;
    const hasSunCsm = input.sunCsm !== null && input.sunCsm !== undefined;
    const hasReflVmIn = input.reflectionVirtualMotion !== null && input.reflectionVirtualMotion !== undefined;
    const hasVmOut = input.opticalVirtualMotionOut !== null && input.opticalVirtualMotionOut !== undefined;

    packSolidGlassParams(
      {
        inverseViewProjection: input.inverseViewProjection,
        viewProjection: input.viewProjection,
        prevViewProjection: input.prevViewProjection,
        cameraPosition: input.cameraPosition,
        preExposure: input.preExposure,
        sunDirection: input.sunDirection,
        sunActive: input.sunActive,
        sunIrradiance: input.sunIrradiance,
        skyScale: input.skyScale,
        width: input.width,
        height: input.height,
        frameIndex: input.frameIndex ?? 0,
        hasWrf,
        hasSunCsm,
        hasReflVirtualMotionIn: hasReflVmIn,
        opticsCount
      },
      this.paramsData
    );
    input.command.writeBuffer(this.paramsBuf!, 0, this.paramsData, 0, SOLID_GLASS_PARAMS_BYTES);

    const g0 = this.bindGroups.create(this.device, {
      label: "UnifiedGlassWater/g0",
      layout: entry.g0Layout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf! } },
        { binding: 1, resource: createNativeTextureView(input.glassGbuf) },
        { binding: 2, resource: input.glassDepth.createView({ aspect: "depth-only" }) },
        { binding: 3, resource: createNativeTextureView(input.opaqueHdr) },
        { binding: 4, resource: input.opaqueDepth.createView({ aspect: "depth-only" }) },
        { binding: 5, resource: createNativeTextureView(input.outputHdr) },
        { binding: 6, resource: { buffer: opticsBuf } },
        { binding: 7, resource: input.skySpecIbl ?? this.dummySkyView! },
        { binding: 8, resource: this.linearSampler! },
        {
          binding: 9,
          resource: hasReflVmIn ? createNativeTextureView(input.reflectionVirtualMotion!) : this.dummyVmotionInView!
        },
        {
          binding: 10,
          resource: hasVmOut ? createNativeTextureView(input.opticalVirtualMotionOut!) : this.dummyVmotionOutView!
        },
        ...(lightingTerms ? [{ binding: 11, resource: { buffer: input.transmissionTermsBuffer! } }] : [])
      ]
    });
    const g1 = this.bindGroups.create(this.device, {
      label: "UnifiedGlassWater/g1",
      layout: entry.g1Layout,
      entries: [
        { binding: 0, resource: { buffer: input.wrf?.params ?? this.dummyWrfParamsBuf! } },
        { binding: 1, resource: { buffer: input.wrf?.occArena ?? this.dummyWrfStorageBuf! } },
        { binding: 2, resource: { buffer: input.wrf?.totalRadiance ?? this.dummyWrfStorageBuf! } },
        { binding: 3, resource: { buffer: input.sunCsm?.constants ?? this.dummyCsmConstBuf! } },
        { binding: 4, resource: input.sunCsm?.atlasView ?? this.dummyCsmAtlasView! },
        { binding: 5, resource: input.sunCsm?.compareSampler ?? this.dummyCsmSampler! }
      ]
    });

    const pass = beginNativeComputePass(input.command, 386, {
      label: "Transparency/SolidGlassRefract"
    });
    pass.setPipeline(entry.pipeline);
    pass.setBindGroup(0, g0);
    pass.setBindGroup(1, g1);
    pass.dispatchWorkgroups(Math.ceil(input.width / 8), Math.ceil(input.height / 8));
    pass.end();

    this._lastOpticalVirtualMotionPopulated = hasVmOut;
    return true;
  }

  releaseResources(): void {
    this._lastOpticalVirtualMotionPopulated = false;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.bindGroups.clear();
    for (const [res, handle] of this.tracked) {
      res.destroy();
      this.accounting?.destroyed(handle);
    }
    this.tracked.clear();
    this.paramsBuf = null;
    this.dummyOpticsBuf = null;
    this.dummySkyTex = null;
    this.dummySkyView = null;
    this.dummyVmotionInTex = null;
    this.dummyVmotionInView = null;
    this.dummyVmotionOutTex = null;
    this.dummyVmotionOutView = null;
    this.dummyWrfParamsBuf = null;
    this.dummyWrfStorageBuf = null;
    this.dummyCsmConstBuf = null;
    this.dummyCsmAtlasTex = null;
    this.dummyCsmAtlasView = null;
    this.dummyCsmSampler = null;
  }
}
