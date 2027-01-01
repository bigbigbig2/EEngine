/**
 * Sparse Active-Tile In-Place Physical Glass & Water GPU Owner (`Transparency/SolidGlassRefract`, Scope 386).
 *
 * Operates strictly on active glass 8x8 tiles (~5% Atrium) and scatters in-place into `opaqueHdr`
 * (`STORAGE_BINDING`) and `opticalVirtualMotionOut` (in-place into `HybridReflectionsRuntime.virtualMotion`
 * when reflections are active), eliminating `-16.6 to -20.7 MiB` of full-screen output textures and
 * 75%+ DRAM traffic on non-glass pixels.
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
  glassCompactTilesWgsl,
  glassScatterTilesWgsl,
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
  /** Post-sky + fog resolved HDR — read in shade pass, written in-place on active glass pixels in scatter pass. */
  readonly opaqueHdr: GPUTexture;
  readonly opaqueDepth: GPUTexture;
  /** Transient active-tile scratch buffers owned by FrameGraph (`transient_buffer`). */
  readonly activeTilesBuffer: GPUBuffer;
  readonly tileColorBuffer: GPUBuffer;
  readonly tileVmBuffer: GPUBuffer;
  readonly skySpecIbl?: GPUTextureView | null;
  readonly shadowOpticsBuffer?: GPUBuffer | null;
  readonly wrf?: WrfReadResources | null;
  readonly sunCsm?: {
    readonly constants: GPUBuffer;
    readonly atlasView: GPUTextureView;
    readonly compareSampler: GPUSampler;
  } | null;
  readonly transmissionTermsBuffer?: GPUBuffer | null;
  /** Target half-res virtual motion texture (either `HybridReflectionsRuntime.virtualMotion` in-place or standalone). */
  readonly opticalVirtualMotionOut?: GPUTexture | null;
  /** True when `opticalVirtualMotionOut` already contains reflection virtual motion and must be updated in-place. */
  readonly inPlaceVirtualMotion?: boolean;
  readonly frameIndex?: number;
}

interface GlassShadePipelineEntry {
  readonly g0Layout: GPUBindGroupLayout;
  readonly g1Layout: GPUBindGroupLayout;
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

interface GlassAuxPipelines {
  readonly compactLayout: GPUBindGroupLayout;
  readonly scatterLayout: GPUBindGroupLayout;
  readonly ready: Promise<void>;
  compactPipeline?: GPUComputePipeline;
  scatterPipeline?: GPUComputePipeline;
}

const COMPUTE = GPUShaderStage.COMPUTE;
const INDIRECT_INIT = new Uint32Array([0, 1, 1, 0]);

export class SolidGlassRefractionPass {
  private readonly shadePipelines = new Map<boolean, GlassShadePipelineEntry>();
  private auxPipelines: GlassAuxPipelines | null = null;
  private readonly bindGroups = new GpuBindGroupCache(96);
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);

  private paramsBuf: GPUBuffer | null = null;
  private indirectArgsBuf: GPUBuffer | null = null;
  private linearSampler: GPUSampler | null = null;
  private pointSampler: GPUSampler | null = null;
  private dummyOpticsBuf: GPUBuffer | null = null;
  private dummySkyTex: GPUTexture | null = null;
  private dummySkyView: GPUTextureView | null = null;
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
    this.indirectArgsBuf = this.trackBuffer(
      this.device.createBuffer({
        label: "UnifiedGlassWater/indirectArgs",
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      }),
      "UnifiedGlassWater/indirectArgs",
      16
    );
    this.linearSampler = this.device.createSampler({
      label: "UnifiedGlassWater/linear",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.pointSampler = this.device.createSampler({
      label: "UnifiedGlassWater/point",
      minFilter: "nearest",
      magFilter: "nearest",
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
    const aux = this.ensureAuxPipelines(priority);
    const shade = this.ensureShadePipeline(false, priority);
    return Promise.all([aux.ready, shade.ready]).then(() => undefined);
  }

  private ensureAuxPipelines(priority = PipelineCompilationPriority.Normal): GlassAuxPipelines {
    if (this.auxPipelines !== null) {
      return this.auxPipelines;
    }
    const compactLayout = this.device.createBindGroupLayout({
      label: "UnifiedGlassWater/compactLayout",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 5, visibility: COMPUTE, sampler: { type: "non-filtering" } }
      ]
    });
    const scatterLayout = this.device.createBindGroupLayout({
      label: "UnifiedGlassWater/scatterLayout",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 6, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });
    const compactPl = this.device.createPipelineLayout({
      label: "UnifiedGlassWater/compactPl",
      bindGroupLayouts: [compactLayout]
    });
    const scatterPl = this.device.createPipelineLayout({
      label: "UnifiedGlassWater/scatterPl",
      bindGroupLayouts: [scatterLayout]
    });
    const entry: GlassAuxPipelines = { compactLayout, scatterLayout, ready: Promise.resolve() };
    const compactCode = glassCompactTilesWgsl();
    const scatterCode = glassScatterTilesWgsl();
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const compactMod = this.device.createShaderModule({
            label: "UnifiedGlassWater/compact",
            code: compactCode
          });
          const scatterMod = this.device.createShaderModule({
            label: "UnifiedGlassWater/scatter",
            code: scatterCode
          });
          const [compactPipeline, scatterPipeline] = await Promise.all([
            this.device.createComputePipelineAsync({
              label: "UnifiedGlassWater/compact",
              layout: compactPl,
              compute: { module: compactMod, entryPoint: "glass_compact_tiles" }
            }),
            this.device.createComputePipelineAsync({
              label: "UnifiedGlassWater/scatter",
              layout: scatterPl,
              compute: { module: scatterMod, entryPoint: "glass_scatter_tiles" }
            })
          ]);
          return { compactPipeline, scatterPipeline };
        },
        "UnifiedGlassWater/aux",
        priority
      )
      .then(({ compactPipeline, scatterPipeline }) => {
        entry.compactPipeline = compactPipeline;
        entry.scatterPipeline = scatterPipeline;
      })
      .catch((error) => {
        if (this.auxPipelines === entry) {
          this.auxPipelines = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.auxPipelines = entry;
    return entry;
  }

  private ensureShadePipeline(
    lightingTerms: boolean,
    priority = PipelineCompilationPriority.Normal
  ): GlassShadePipelineEntry {
    const existing = this.shadePipelines.get(lightingTerms);
    if (existing !== undefined) {
      return existing;
    }
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, texture: { sampleType: "float" } },
      { binding: 4, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 5, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 6, visibility: COMPUTE, texture: { sampleType: "float" } },
      { binding: 7, visibility: COMPUTE, sampler: { type: "filtering" } },
      { binding: 8, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 9, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 10, visibility: COMPUTE, buffer: { type: "storage" } },
      { binding: 11, visibility: COMPUTE, buffer: { type: "storage" } },
      ...(lightingTerms ? [{ binding: 12, visibility: COMPUTE, buffer: { type: "storage" as const } }] : [])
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
    const entry: GlassShadePipelineEntry = { g0Layout, g1Layout, ready: Promise.resolve() };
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
        if (this.shadePipelines.get(lightingTerms) === entry) {
          this.shadePipelines.delete(lightingTerms);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.shadePipelines.set(lightingTerms, entry);
    return entry;
  }

  encode(input: SolidGlassRefractionEncodeInput): boolean {
    if (this.destroyed || input.width <= 0 || input.height <= 0) {
      this._lastOpticalVirtualMotionPopulated = false;
      return false;
    }
    const lightingTerms = input.transmissionTermsBuffer !== null && input.transmissionTermsBuffer !== undefined;
    const aux = this.ensureAuxPipelines(PipelineCompilationPriority.Material);
    const shade = this.ensureShadePipeline(lightingTerms, PipelineCompilationPriority.Material);
    if (
      aux.compactPipeline === undefined ||
      aux.scatterPipeline === undefined ||
      shade.pipeline === undefined
    ) {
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
    const hasVmOut = input.opticalVirtualMotionOut !== null && input.opticalVirtualMotionOut !== undefined;
    const inPlaceVm = input.inPlaceVirtualMotion === true;
    const clearStandaloneVm = hasVmOut && !inPlaceVm;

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
        writeVirtualMotion: hasVmOut,
        clearStandaloneVirtualMotion: clearStandaloneVm,
        opticsCount
      },
      this.paramsData
    );
    input.command.writeBuffer(this.paramsBuf!, 0, this.paramsData, 0, SOLID_GLASS_PARAMS_BYTES);
    input.command.writeBuffer(this.indirectArgsBuf!, 0, INDIRECT_INIT.buffer, 0, 16);
    if (lightingTerms) {
      input.command.clearBuffer(input.transmissionTermsBuffer!, 0, input.transmissionTermsBuffer!.size);
    }

    const glassDepthView = input.glassDepth.createView({ aspect: "depth-only" });
    const vmOutView = hasVmOut ? createNativeTextureView(input.opticalVirtualMotionOut!) : this.dummyVmotionOutView!;

    const compactBg = this.bindGroups.create(this.device, {
      label: "UnifiedGlassWater/compactBg",
      layout: aux.compactLayout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf! } },
        { binding: 1, resource: glassDepthView },
        { binding: 2, resource: { buffer: input.activeTilesBuffer } },
        { binding: 3, resource: { buffer: this.indirectArgsBuf! } },
        { binding: 4, resource: clearStandaloneVm ? vmOutView : this.dummyVmotionOutView! },
        { binding: 5, resource: this.pointSampler! }
      ]
    });

    const shadeG0 = this.bindGroups.create(this.device, {
      label: "UnifiedGlassWater/shadeG0",
      layout: shade.g0Layout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf! } },
        { binding: 1, resource: createNativeTextureView(input.glassGbuf) },
        { binding: 2, resource: glassDepthView },
        { binding: 3, resource: createNativeTextureView(input.opaqueHdr) },
        { binding: 4, resource: input.opaqueDepth.createView({ aspect: "depth-only" }) },
        { binding: 5, resource: { buffer: opticsBuf } },
        { binding: 6, resource: input.skySpecIbl ?? this.dummySkyView! },
        { binding: 7, resource: this.linearSampler! },
        { binding: 8, resource: { buffer: this.indirectArgsBuf! } },
        { binding: 9, resource: { buffer: input.activeTilesBuffer } },
        { binding: 10, resource: { buffer: input.tileColorBuffer } },
        { binding: 11, resource: { buffer: input.tileVmBuffer } },
        ...(lightingTerms ? [{ binding: 12, resource: { buffer: input.transmissionTermsBuffer! } }] : [])
      ]
    });

    const shadeG1 = this.bindGroups.create(this.device, {
      label: "UnifiedGlassWater/shadeG1",
      layout: shade.g1Layout,
      entries: [
        { binding: 0, resource: { buffer: input.wrf?.params ?? this.dummyWrfParamsBuf! } },
        { binding: 1, resource: { buffer: input.wrf?.occArena ?? this.dummyWrfStorageBuf! } },
        { binding: 2, resource: { buffer: input.wrf?.totalRadiance ?? this.dummyWrfStorageBuf! } },
        { binding: 3, resource: { buffer: input.sunCsm?.constants ?? this.dummyCsmConstBuf! } },
        { binding: 4, resource: input.sunCsm?.atlasView ?? this.dummyCsmAtlasView! },
        { binding: 5, resource: input.sunCsm?.compareSampler ?? this.dummyCsmSampler! }
      ]
    });

    const scatterBg = this.bindGroups.create(this.device, {
      label: "UnifiedGlassWater/scatterBg",
      layout: aux.scatterLayout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf! } },
        { binding: 1, resource: { buffer: this.indirectArgsBuf! } },
        { binding: 2, resource: { buffer: input.activeTilesBuffer } },
        { binding: 3, resource: { buffer: input.tileColorBuffer } },
        { binding: 4, resource: { buffer: input.tileVmBuffer } },
        { binding: 5, resource: createNativeTextureView(input.opaqueHdr) },
        { binding: 6, resource: vmOutView }
      ]
    });

    // Pass 1: Compact active glass tiles + Indirect shade reading opaqueHdr (read-only).
    const shadePass = beginNativeComputePass(input.command, 386, {
      label: "Transparency/SolidGlassRefract"
    });
    shadePass.setPipeline(aux.compactPipeline);
    shadePass.setBindGroup(0, compactBg);
    shadePass.dispatchWorkgroups(Math.ceil(input.width / 16), Math.ceil(input.height / 16));
    shadePass.setPipeline(shade.pipeline);
    shadePass.setBindGroup(0, shadeG0);
    shadePass.setBindGroup(1, shadeG1);
    shadePass.dispatchWorkgroupsIndirect(this.indirectArgsBuf!, 0);
    shadePass.end();

    // Pass 2: Indirect in-place scatter into opaqueHdr (STORAGE_BINDING) & opticalVirtualMotionOut.
    const scatterPass = beginNativeComputePass(input.command, 386, {
      label: "Transparency/SolidGlassScatter"
    });
    scatterPass.setPipeline(aux.scatterPipeline);
    scatterPass.setBindGroup(0, scatterBg);
    scatterPass.dispatchWorkgroupsIndirect(this.indirectArgsBuf!, 0);
    scatterPass.end();

    this._lastOpticalVirtualMotionPopulated = clearStandaloneVm;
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
    this.indirectArgsBuf = null;
    this.dummyOpticsBuf = null;
    this.dummySkyTex = null;
    this.dummySkyView = null;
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
