/**
 * M5 Solid & Thin-Walled Glass Multi-Interface Refraction Pass (`Transparency/SolidGlassRefract`, Scope 386).
 *
 * Strictly on-demand: `0 Pass / 0 B` when no refractive transmission (`transmission_factor > 0`) exists in the scene.
 * Uses the 5-binding WebGPU Core (`<= 8` storage buffers per stage) `Merged-CWBVH-8` inline bind group
 * (`4` read-only storage buffers + `1` uniform config), consumes pre-fog HDR for refracted segments + post-fog HDR
 * for non-glass pass-through, and supports thin-walled sheets, front-to-back nested multi-glass, off-screen indoor
 * CWBVH-8 shading, Abbe RGB dispersion, and `0 < transmission < 1` dielectric diffuse mixing.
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
  packSolidGlassParams,
  SOLID_GLASS_ENV_CUBE_BYTES,
  SOLID_GLASS_PARAMS_BYTES,
  solidGlassClassifyTilesWgsl,
  solidGlassEnvProbeWgsl,
  solidGlassRefractionWgsl,
  solidGlassTraceWgsl,
  type SolidGlassPunctualLightInput
} from "../../shaders/lighting/solid_glass_refraction.js";
import { SHARED_SHADOW_VOLUME_PARAMS_BYTES } from "../../shaders/lighting/shared_shadow_volume.js";
import { GLASS_TRACE_TILE_BYTES } from "../../shaders/lighting/glass_trace_record.js";
import { GI_CWBVH8_SHADOW_OPTICS_BYTES } from "../../shaders/gi/gi_cwbvh8.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

const COMPUTE = 4;
const ACTIVE_TILES_TEX_DIM = 256;
const ACTIVE_TILES_TEX_BYTES = ACTIVE_TILES_TEX_DIM * ACTIVE_TILES_TEX_DIM * 4;
const INDIRECT_ARGS_BYTES = 32;
const INDIRECT_RESET = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]);
const MIN_TRACE_RECORD_TILES = 1024;

interface TracePipelineEntry {
  readonly g0Layout: GPUBindGroupLayout;
  readonly g1Layout: GPUBindGroupLayout;
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

interface ClassifyPipelineEntry {
  readonly layout: GPUBindGroupLayout;
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

interface PipelineEntry {
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

export interface SolidGlassFogInputs {
  readonly parameters: GPUBuffer;
  readonly environment: GPUBuffer;
  readonly scatter3d: GPUTextureView;
  readonly transmittanceLut: GPUTextureView;
  readonly skyIrradianceLut: GPUTextureView;
}

export interface SolidGlassSharedShadowInputs {
  readonly view: GPUTextureView;
  readonly params: GPUBuffer;
}

export interface SolidGlassSharcInputs {
  readonly keys: GPUBuffer;
  readonly life: GPUBuffer;
  readonly geometry: GPUBuffer;
  readonly indirect: GPUBuffer;
  readonly worldUniform: GPUBuffer;
}

export interface SolidGlassRefractionEncodeInput {
  readonly command: GPUCommandContext;
  readonly width: number;
  readonly height: number;
  readonly inverseViewProjection: Float32Array;
  readonly viewProjection: Float32Array;
  readonly cameraPosition: readonly [number, number, number];
  readonly preExposure: number;
  readonly sunDirection: readonly [number, number, number];
  readonly sunActive: boolean;
  readonly sunIrradiance: readonly [number, number, number];
  readonly skyScale: number;
  readonly glassGbuf: GPUTexture;
  readonly glassDepth: GPUTexture;
  /** Post-fog + sky resolved HDR (used for non-glass pass-through pixels and legacy double-fog revert). */
  readonly opaqueHdr: GPUTexture;
  /** Pre-fog opaque HDR (`reflectedHdr` prior to `EnvironmentResolvePass`); defaults to `opaqueHdr` when fog is inactive. */
  readonly preFogOpaqueHdr?: GPUTexture;
  readonly opaqueDepth: GPUTexture;
  readonly outputHdr: GPUTexture;
  readonly skySpecIbl?: GPUTextureView | null;
  readonly skyDiffIbl?: GPUTextureView | null;
  readonly sharedShadow?: SolidGlassSharedShadowInputs | null;
  readonly shadowQuery?: GiSceneQuery | null;
  readonly shadowOpticsBuffer?: GPUBuffer | null;
  readonly fog?: SolidGlassFogInputs | null;
  readonly sharc?: SolidGlassSharcInputs | null;
  readonly punctualLights?: readonly SolidGlassPunctualLightInput[];
  /** Conservative upper bound of active 8x8 refractive tiles from visible caster screen projection. */
  readonly maxActiveTilesHint?: number;
  /** 32-bit horizontal screen-column mask where >=2 refractive AABBs overlap or a non-convex mesh projects. */
  readonly nestedColsMask?: number;
  /** True when >=2 refractive objects are visible in the frustum (enables lateral prism TIR multi-slab on thick solids). */
  readonly hasMultipleRefractives?: boolean;
  readonly revertGlassImprovements?: boolean;
  /** Capture-only transmission delta buffer (`width * height * 8 B`); null/undefined in production. */
  readonly transmissionTermsBuffer?: GPUBuffer | null;
  /** M6 §2.4 previous-frame jittered ViewProjection for refraction/reflection virtual MV contract. */
  readonly prevViewProjection?: Float32Array | null;
  /** Optional M4 reflection virtual motion texture (`halfWidth x halfHeight` rgba16float) merged into opticalVirtualMotionOut. */
  readonly reflectionVirtualMotion?: GPUTexture | null;
  /** Output M4+M5 unified optical virtual motion texture (`internalWidth x internalHeight` rgba16float). */
  readonly opticalVirtualMotionOut?: GPUTexture | null;
  /** M6 `revert.m6-optical-vmotion` ablation switch. */
  readonly revertOpticalVmotion?: boolean;
}

export class SolidGlassRefractionPass {
  private readonly classifyPipelines = new Map<boolean, ClassifyPipelineEntry>();
  private envProbePipelineEntry: ClassifyPipelineEntry | null = null;
  private tracePipelineEntry: TracePipelineEntry | null = null;
  private readonly pipelines = new Map<string, PipelineEntry>();
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);

  private linearSamplerObj: GPUSampler | null = null;
  private paramsBuf: GPUBuffer | null = null;
  private envCubeBuf: GPUBuffer | null = null;
  private activeTilesTex: GPUTexture | null = null;
  private activeTilesView: GPUTextureView | null = null;
  private indirectArgsBuf: GPUBuffer | null = null;
  private neutralSkyTex: GPUTexture | null = null;
  private neutralSkyView: GPUTextureView | null = null;
  private neutralShvTex: GPUTexture | null = null;
  private neutralShvView: GPUTextureView | null = null;
  private neutralShvParams: GPUBuffer | null = null;
  private neutralOpticsBuf: GPUBuffer | null = null;
  private dummyVmotionOutTex: GPUTexture | null = null;
  private dummyVmotionOutView: GPUTextureView | null = null;
  private traceRecordsBuf: GPUBuffer | null = null;
  private traceRecordsBytes = 0;
  private traceRecordTiles = 0;
  private opticalVirtualMotionPopulated = false;
  private destroyed = false;

  get lastOpticalVirtualMotionPopulated(): boolean {
    return this.opticalVirtualMotionPopulated;
  }

  markOpticalVirtualMotionUnused(): void {
    this.opticalVirtualMotionPopulated = false;
  }

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    if (this.paramsBuf === null) {
      return 0;
    }
    return (
      SOLID_GLASS_PARAMS_BYTES +
      SOLID_GLASS_ENV_CUBE_BYTES +
      ACTIVE_TILES_TEX_BYTES +
      INDIRECT_ARGS_BYTES +
      8 +
      8 +
      SHARED_SHADOW_VOLUME_PARAMS_BYTES +
      GI_CWBVH8_SHADOW_OPTICS_BYTES +
      8 +
      this.traceRecordsBytes
    );
  }

  private track(res: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number, label: string): void {
    if (this.accounting !== undefined) {
      this.tracked.set(
        res,
        this.accounting.created({
          kind,
          owner: "SolidGlassRefractionPass",
          category: "transient",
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
    const finalize = (): void => {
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

  /** Strictly releases all GPU buffers/fallbacks (`0 B`) when no refractive glass exists. */
  releaseResources(immediate = false): void {
    if (
      this.paramsBuf === null &&
      this.envCubeBuf === null &&
      this.activeTilesTex === null &&
      this.indirectArgsBuf === null &&
      this.neutralSkyTex === null &&
      this.neutralShvTex === null &&
      this.neutralShvParams === null &&
      this.neutralOpticsBuf === null &&
      this.dummyVmotionOutTex === null &&
      this.traceRecordsBuf === null
    ) {
      return;
    }
    this.releaseTracked(this.paramsBuf, immediate);
    this.releaseTracked(this.envCubeBuf, immediate);
    this.releaseTracked(this.activeTilesTex, immediate);
    this.releaseTracked(this.indirectArgsBuf, immediate);
    this.releaseTracked(this.neutralSkyTex, immediate);
    this.releaseTracked(this.neutralShvTex, immediate);
    this.releaseTracked(this.neutralShvParams, immediate);
    this.releaseTracked(this.neutralOpticsBuf, immediate);
    this.releaseTracked(this.dummyVmotionOutTex, immediate);
    this.releaseTracked(this.traceRecordsBuf, immediate);
    this.paramsBuf = null;
    this.envCubeBuf = null;
    this.activeTilesTex = null;
    this.activeTilesView = null;
    this.indirectArgsBuf = null;
    this.neutralSkyTex = null;
    this.neutralSkyView = null;
    this.neutralShvTex = null;
    this.neutralShvView = null;
    this.neutralShvParams = null;
    this.neutralOpticsBuf = null;
    this.dummyVmotionOutTex = null;
    this.dummyVmotionOutView = null;
    this.traceRecordsBuf = null;
    this.traceRecordsBytes = 0;
    this.traceRecordTiles = 0;
    this.bindGroups.clear();
  }

  private ensureResources(): {
    readonly paramsBuf: GPUBuffer;
    readonly envCubeBuf: GPUBuffer;
    readonly activeTilesView: GPUTextureView;
    readonly indirectArgsBuf: GPUBuffer;
    readonly linearSampler: GPUSampler;
    readonly neutralSkyView: GPUTextureView;
    readonly neutralShvView: GPUTextureView;
    readonly neutralShvParams: GPUBuffer;
    readonly neutralOpticsBuf: GPUBuffer;
    readonly dummyVmotionOutView: GPUTextureView;
  } {
    if (this.linearSamplerObj === null) {
      this.linearSamplerObj = this.device.createSampler({
        label: "SolidGlassRefraction/linear clamp",
        minFilter: "linear",
        magFilter: "linear",
        mipmapFilter: "linear",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
        addressModeW: "clamp-to-edge"
      });
    }
    if (this.paramsBuf === null) {
      this.paramsBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/params",
        size: SOLID_GLASS_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track(this.paramsBuf, "buffer", SOLID_GLASS_PARAMS_BYTES, this.paramsBuf.label);

      this.envCubeBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/env cube",
        size: SOLID_GLASS_ENV_CUBE_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM
      });
      this.track(this.envCubeBuf, "buffer", SOLID_GLASS_ENV_CUBE_BYTES, this.envCubeBuf.label);

      this.activeTilesTex = this.device.createTexture({
        label: "SolidGlassRefraction/active tiles 256x256 r32uint",
        size: [ACTIVE_TILES_TEX_DIM, ACTIVE_TILES_TEX_DIM],
        format: "r32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
      });
      this.track(this.activeTilesTex, "texture", ACTIVE_TILES_TEX_BYTES, this.activeTilesTex.label);
      this.activeTilesView = this.activeTilesTex.createView();

      this.indirectArgsBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/indirect args",
        size: INDIRECT_ARGS_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      });
      this.track(this.indirectArgsBuf, "buffer", INDIRECT_ARGS_BYTES, this.indirectArgsBuf.label);

      this.neutralSkyTex = this.device.createTexture({
        label: "SolidGlassRefraction/neutral sky 1x1",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.neutralSkyTex, "texture", 8, this.neutralSkyTex.label);
      this.neutralSkyView = this.neutralSkyTex.createView();

      this.neutralShvTex = this.device.createTexture({
        label: "SolidGlassRefraction/neutral shv 1x1x1",
        size: [1, 1, 1],
        dimension: "3d",
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.neutralShvTex, "texture", 8, this.neutralShvTex.label);
      this.neutralShvView = this.neutralShvTex.createView({ dimension: "3d" });

      this.neutralShvParams = this.device.createBuffer({
        label: "SolidGlassRefraction/neutral shv params",
        size: SHARED_SHADOW_VOLUME_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM
      });
      this.track(
        this.neutralShvParams,
        "buffer",
        SHARED_SHADOW_VOLUME_PARAMS_BYTES,
        this.neutralShvParams.label
      );

      this.neutralOpticsBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/neutral optics",
        size: GI_CWBVH8_SHADOW_OPTICS_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      const defaultWords = new Uint32Array(12);
      const defaultF32 = new Float32Array(defaultWords.buffer);
      defaultF32[3] = 1.5;
      defaultF32[4] = 0.0;
      defaultWords[5] = 0xffffffff;
      defaultF32[7] = 1.0;
      defaultWords[8] = 0xffcccccc;
      this.device.queue.writeBuffer(this.neutralOpticsBuf, 0, defaultWords);
      this.track(
        this.neutralOpticsBuf,
        "buffer",
        GI_CWBVH8_SHADOW_OPTICS_BYTES,
        this.neutralOpticsBuf.label
      );

      this.dummyVmotionOutTex = this.device.createTexture({
        label: "SolidGlassRefraction/dummy vmotion 1x1",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
      });
      this.track(this.dummyVmotionOutTex, "texture", 8, this.dummyVmotionOutTex.label);
      this.dummyVmotionOutView = this.dummyVmotionOutTex.createView();
      this.bindGroups.clear();
    }
    return {
      paramsBuf: this.paramsBuf,
      envCubeBuf: this.envCubeBuf!,
      activeTilesView: this.activeTilesView!,
      indirectArgsBuf: this.indirectArgsBuf!,
      linearSampler: this.linearSamplerObj,
      neutralSkyView: this.neutralSkyView!,
      neutralShvView: this.neutralShvView!,
      neutralShvParams: this.neutralShvParams!,
      neutralOpticsBuf: this.neutralOpticsBuf!,
      dummyVmotionOutView: this.dummyVmotionOutView!
    };
  }

  private ensureTraceRecordsBuffer(width: number, height: number, maxTilesHint?: number): { readonly buf: GPUBuffer; readonly maxTiles: number } {
    const fullScreenTiles8 = Math.max(64, Math.ceil(width / 8) * Math.ceil(height / 8));
    const hint8 = maxTilesHint !== undefined && maxTilesHint > 0 ? Math.min(fullScreenTiles8, maxTilesHint + 128) : fullScreenTiles8;
    const requested = Math.min(fullScreenTiles8, Math.max(512, hint8));
    const fullScreenTiles = fullScreenTiles8;
    let bucketTiles = MIN_TRACE_RECORD_TILES;
    while (bucketTiles < requested && bucketTiles < fullScreenTiles) {
      bucketTiles = Math.min(fullScreenTiles, bucketTiles * 2);
    }
    const neededBytes = bucketTiles * GLASS_TRACE_TILE_BYTES;
    if (neededBytes > Math.min(this.device.limits.maxBufferSize, this.device.limits.maxStorageBufferBindingSize)) {
      throw new RangeError("Glass trace record working set exceeds the admitted storage binding size");
    }
    if (this.traceRecordsBuf === null || this.traceRecordTiles < bucketTiles || (this.traceRecordTiles > bucketTiles * 2 && bucketTiles >= MIN_TRACE_RECORD_TILES)) {
      this.releaseTracked(this.traceRecordsBuf, false);
      this.traceRecordsBuf = this.device.createBuffer({
        label: `SolidGlassRefraction/trace records (${bucketTiles} tiles)`,
        size: neededBytes,
        usage: GPUBufferUsage.STORAGE
      });
      this.traceRecordsBytes = neededBytes;
      this.traceRecordTiles = bucketTiles;
      this.track(this.traceRecordsBuf, "buffer", neededBytes, this.traceRecordsBuf.label);
      this.bindGroups.clear();
    }
    return { buf: this.traceRecordsBuf, maxTiles: this.traceRecordTiles };
  }

  private ensureTracePipeline(priority = PipelineCompilationPriority.Normal): TracePipelineEntry {
    if (this.tracePipelineEntry !== null) {
      return this.tracePipelineEntry;
    }
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const g0Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/trace-g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 4, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 6, visibility: COMPUTE, buffer: { type: "uniform" } }
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/trace-g1-core8",
      entries: [
        read(0),
        read(1),
        read(2),
        read(3),
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } }
      ]
    });
    const entry: TracePipelineEntry = { g0Layout, g1Layout, ready: Promise.resolve() };
    const code = solidGlassTraceWgsl();
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: "SolidGlassRefraction/trace",
            code
          });
          return await this.device.createComputePipelineAsync({
            label: "SolidGlassRefraction/trace",
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [g0Layout, g1Layout] }),
            compute: { module, entryPoint: "main" }
          });
        },
        "SolidGlassRefraction/trace",
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.tracePipelineEntry === entry) {
          this.tracePipelineEntry = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.tracePipelineEntry = entry;
    return entry;
  }

  private ensureEnvProbePipeline(
    priority = PipelineCompilationPriority.Normal
  ): ClassifyPipelineEntry {
    if (this.envProbePipelineEntry !== null) {
      return this.envProbePipelineEntry;
    }
    const layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/env-probe-g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 4, visibility: COMPUTE, texture: { sampleType: "float" } },
        { binding: 5, visibility: COMPUTE, sampler: { type: "filtering" } },
        { binding: 6, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 7, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 8, visibility: COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const entry: ClassifyPipelineEntry = { layout, ready: Promise.resolve() };
    const code = solidGlassEnvProbeWgsl();
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: "SolidGlassRefraction/env-probe",
            code
          });
          return await this.device.createComputePipelineAsync({
            label: "SolidGlassRefraction/env-probe",
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module, entryPoint: "main" }
          });
        },
        "SolidGlassRefraction/env-probe",
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.envProbePipelineEntry === entry) {
          this.envProbePipelineEntry = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.envProbePipelineEntry = entry;
    return entry;
  }

  private ensureClassifyPipeline(
    lightingTerms: boolean,
    priority = PipelineCompilationPriority.Normal
  ): ClassifyPipelineEntry {
    const existing = this.classifyPipelines.get(lightingTerms);
    if (existing !== undefined) {
      return existing;
    }
    const layout = this.device.createBindGroupLayout({
      label: `SolidGlassRefraction/classify-g0/${Number(lightingTerms)}`,
      entries: lightingTerms
        ? [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
            { binding: 2, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
            { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
            { binding: 4, visibility: COMPUTE, storageTexture: { format: "r32uint", access: "write-only" } },
            { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 6, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 7, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
            { binding: 8, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
          ]
        : [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
            { binding: 4, visibility: COMPUTE, storageTexture: { format: "r32uint", access: "write-only" } },
            { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 7, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
            { binding: 8, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
          ]
    });
    const entry: ClassifyPipelineEntry = { layout, ready: Promise.resolve() };
    const code = solidGlassClassifyTilesWgsl(lightingTerms);
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: `SolidGlassRefraction/classify/${Number(lightingTerms)}`,
            code
          });
          return await this.device.createComputePipelineAsync({
            label: `SolidGlassRefraction/classify/${Number(lightingTerms)}`,
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module, entryPoint: "main" }
          });
        },
        `SolidGlassRefraction/classify/${Number(lightingTerms)}`,
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.classifyPipelines.get(lightingTerms) === entry) {
          this.classifyPipelines.delete(lightingTerms);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.classifyPipelines.set(lightingTerms, entry);
    return entry;
  }

  private pipelineKey(
    withCwbvh: boolean,
    withFog: boolean,
    lightingTerms: boolean,
    withSharc: boolean
  ): string {
    return `${Number(withCwbvh)}/${Number(withFog)}/${Number(lightingTerms)}/${Number(withSharc)}`;
  }

  prepare(
    options: {
      readonly withCwbvh: boolean;
      readonly withFog: boolean;
      readonly lightingTerms?: boolean;
      readonly withSharc?: boolean;
    },
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    const lightingTerms = options.lightingTerms === true;
    const maxStorage = this.device.limits.maxStorageBuffersPerShaderStage;
    const sharcNeeded = (options.withCwbvh ? 2 : 1) + 1 + 4 + (lightingTerms ? 1 : 0);
    const withSharc = Boolean(options.withSharc && options.withCwbvh && maxStorage >= sharcNeeded);
    const key = this.pipelineKey(options.withCwbvh, options.withFog, lightingTerms, withSharc);
    const classifyEntry = this.ensureClassifyPipeline(lightingTerms, priority);
    const envProbeEntry = this.ensureEnvProbePipeline(priority);
    const traceWait = options.withCwbvh ? this.ensureTracePipeline(priority).ready : Promise.resolve();
    const existing = this.pipelines.get(key);
    if (existing !== undefined) {
      return Promise.all([classifyEntry.ready, envProbeEntry.ready, traceWait, existing.ready]).then(() => undefined);
    }
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 4, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 5, visibility: COMPUTE, texture: { sampleType: "float" } },
      { binding: 6, visibility: COMPUTE, sampler: { type: "filtering" } },
      { binding: 7, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 8, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 9, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 10, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 11, visibility: COMPUTE, texture: { sampleType: "float" } },
      ...(lightingTerms
        ? [{ binding: 12, visibility: COMPUTE, buffer: { type: "storage" as const } }]
        : []),
      { binding: 13, visibility: COMPUTE, texture: { sampleType: "uint" } },
      { binding: 14, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 15, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 16, visibility: COMPUTE, buffer: { type: "uniform" } }
    ];
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const g1Entries: GPUBindGroupLayoutEntry[] = options.withCwbvh
      ? [
          read(0),
          read(1),
          { binding: 2, visibility: COMPUTE, buffer: { type: "uniform" } }
        ]
      : [read(0)];
    const layouts: GPUBindGroupLayout[] = [
      this.device.createBindGroupLayout({ label: `SolidGlassRefraction/g0/${key}`, entries: g0Entries }),
      this.device.createBindGroupLayout({ label: `SolidGlassRefraction/g1-core8/${key}`, entries: g1Entries })
    ];
    if (options.withFog) {
      layouts.push(
        this.device.createBindGroupLayout({
          label: `SolidGlassRefraction/g2-fog/${key}`,
          entries: [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 2, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
            { binding: 3, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
            { binding: 4, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } }
          ]
        })
      );
    }
    if (withSharc) {
      layouts.push(
        this.device.createBindGroupLayout({
          label: `SolidGlassRefraction/g-sharc/${key}`,
          entries: [
            read(0),
            read(1),
            read(2),
            read(3),
            { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } }
          ]
        })
      );
    }

    const source = solidGlassRefractionWgsl(options.withCwbvh, options.withFog, lightingTerms, withSharc);
    const entry: PipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: `SolidGlassRefraction/${key}`,
            code: source
          });
          const layout = this.device.createPipelineLayout({ bindGroupLayouts: [...layouts] });
          return await this.device.createComputePipelineAsync({
            label: `SolidGlassRefraction/${key}`,
            layout,
            compute: { module, entryPoint: "main" }
          });
        },
        `SolidGlassRefraction/${key}`,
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
    return Promise.all([classifyEntry.ready, traceWait, ready]).then(() => undefined);
  }

  encode(input: SolidGlassRefractionEncodeInput): boolean {
    this.opticalVirtualMotionPopulated = false;
    if (this.destroyed) {
      return false;
    }
    const maxStorage = this.device.limits.maxStorageBuffersPerShaderStage;
    const lightingTerms = input.transmissionTermsBuffer != null;
    const withCwbvh =
      input.shadowQuery != null &&
      input.shadowQuery.shadowInlineReady &&
      maxStorage >= 5;
    const withFog = input.fog != null;
    const minSharcStorage = (withCwbvh ? 2 : 1) + 1 + 4 + (lightingTerms ? 1 : 0);
    const withSharc = withCwbvh && input.sharc != null && maxStorage >= minSharcStorage;
    const classifyEntry = this.ensureClassifyPipeline(lightingTerms, PipelineCompilationPriority.Material);
    const traceEntry = withCwbvh ? this.ensureTracePipeline(PipelineCompilationPriority.Material) : null;
    const key = this.pipelineKey(withCwbvh, withFog, lightingTerms, withSharc);
    const entry = this.pipelines.get(key);
    if (
      entry === undefined ||
      entry.pipeline === undefined ||
      classifyEntry.pipeline === undefined ||
      (withCwbvh && (traceEntry === null || traceEntry.pipeline === undefined))
    ) {
      void this.prepare(
        { withCwbvh, withFog, lightingTerms, withSharc },
        PipelineCompilationPriority.Material
      ).catch(() => undefined);
      return false;
    }

    const res = this.ensureResources();
    const traceRec = this.ensureTraceRecordsBuffer(input.width, input.height, withCwbvh ? input.maxActiveTilesHint : 64);
    const revert = input.revertGlassImprovements === true;
    const packed = packSolidGlassParams(
      {
        inverseViewProjection: input.inverseViewProjection,
        viewProjection: input.viewProjection,
        cameraPosition: input.cameraPosition,
        preExposure: input.preExposure,
        sunDirection: input.sunDirection,
        sunActive: input.sunActive,
        sunIrradiance: input.sunIrradiance,
        hasCwbvh: withCwbvh,
        width: input.width,
        height: input.height,
        hasFog: withFog,
        hasSharedShadow: input.sharedShadow != null,
        hasSharc: withSharc && !revert,
        skyScale: input.skyScale,
        maxActiveTiles: traceRec.maxTiles,
        nestedColsMask: input.nestedColsMask,
        hasMultipleRefractives: input.hasMultipleRefractives,
        punctualLights: input.punctualLights,
        revertDoubleFog: revert,
        revertOffscreenSky: revert,
        revertSingleLayer: revert,
        prevViewProjection: input.prevViewProjection ?? null,
        hasReflVirtualMotionIn: input.reflectionVirtualMotion != null,
        revertOpticalVmotion: input.revertOpticalVmotion === true
      },
      this.paramsData
    );
    input.command.writeBuffer(res.paramsBuf, 0, packed, 0, SOLID_GLASS_PARAMS_BYTES);
    input.command.writeBuffer(res.indirectArgsBuf, 0, INDIRECT_RESET.buffer, 0, INDIRECT_ARGS_BYTES);

    const glassDepthView = input.glassDepth.createView({ aspect: "depth-only" });
    const postFogView = input.opaqueHdr.createView();
    const outputHdrView = input.outputHdr.createView();
    const reflVmotionInView = input.reflectionVirtualMotion?.createView() ?? res.neutralSkyView;
    const opticalVmotionOutView = input.opticalVirtualMotionOut?.createView() ?? res.dummyVmotionOutView;
    const classifyG0 = this.bindGroups.create(this.device, {
      layout: classifyEntry.layout,
      entries: lightingTerms && input.transmissionTermsBuffer != null
        ? [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: glassDepthView },
            { binding: 2, resource: postFogView },
            { binding: 3, resource: outputHdrView },
            { binding: 4, resource: res.activeTilesView },
            { binding: 5, resource: { buffer: res.indirectArgsBuf } },
            { binding: 6, resource: { buffer: input.transmissionTermsBuffer } },
            { binding: 7, resource: reflVmotionInView },
            { binding: 8, resource: opticalVmotionOutView }
          ]
        : [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: glassDepthView },
            { binding: 4, resource: res.activeTilesView },
            { binding: 5, resource: { buffer: res.indirectArgsBuf } },
            { binding: 7, resource: reflVmotionInView },
            { binding: 8, resource: opticalVmotionOutView }
          ]
    });

    const preFogTex = revert ? input.opaqueHdr : (input.preFogOpaqueHdr ?? input.opaqueHdr);
    const g0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: res.paramsBuf } },
      { binding: 1, resource: input.glassGbuf.createView() },
      { binding: 2, resource: glassDepthView },
      { binding: 3, resource: preFogTex.createView() },
      { binding: 4, resource: input.opaqueDepth.createView({ aspect: "depth-only" }) },
      { binding: 5, resource: input.skySpecIbl ?? res.neutralSkyView },
      { binding: 6, resource: res.linearSampler },
      { binding: 7, resource: input.sharedShadow?.view ?? res.neutralShvView },
      { binding: 8, resource: { buffer: input.sharedShadow?.params ?? res.neutralShvParams } },
      { binding: 9, resource: outputHdrView },
      { binding: 10, resource: postFogView },
      { binding: 11, resource: input.skyDiffIbl ?? res.neutralSkyView },
      ...(lightingTerms && input.transmissionTermsBuffer != null
        ? [{ binding: 12, resource: { buffer: input.transmissionTermsBuffer } }]
        : []),
      { binding: 13, resource: res.activeTilesView },
      { binding: 14, resource: { buffer: traceRec.buf } },
      { binding: 15, resource: opticalVmotionOutView },
      { binding: 16, resource: { buffer: res.envCubeBuf } }
    ];
    const g0 = this.bindGroups.create(this.device, {
      layout: entry.layouts[0]!,
      entries: g0Entries
    });

    const glassGbufView = input.glassGbuf.createView();
    const opaqueDepthView = input.opaqueDepth.createView({ aspect: "depth-only" });
    let traceG0: GPUBindGroup | null = null;
    let traceG1: GPUBindGroup | null = null;
    let g1: GPUBindGroup | null = null;
    if (withCwbvh && traceEntry !== null) {
      const shadowOpts = {
        optics: input.shadowOpticsBuffer ?? undefined,
        smoothNormals: !revert
      };
      traceG1 = input.shadowQuery!.encodeInlineCore8ShadowGroup(input.command, traceEntry.g1Layout, shadowOpts);
      g1 = input.shadowQuery!.encodeInlineCore8ShadeGroup(
        input.command,
        entry.layouts[1]!,
        shadowOpts
      );
      if (traceG1 === null || g1 === null) {
        return false;
      }
      traceG0 = this.bindGroups.create(this.device, {
        layout: traceEntry.g0Layout,
        entries: [
          { binding: 0, resource: { buffer: res.paramsBuf } },
          { binding: 1, resource: glassGbufView },
          { binding: 2, resource: glassDepthView },
          { binding: 3, resource: opaqueDepthView },
          { binding: 4, resource: res.activeTilesView },
          { binding: 5, resource: { buffer: traceRec.buf } },
          { binding: 6, resource: { buffer: res.envCubeBuf } }
        ]
      });
    } else {
      g1 = this.bindGroups.create(this.device, {
        layout: entry.layouts[1]!,
        entries: [{ binding: 0, resource: { buffer: input.shadowOpticsBuffer ?? res.neutralOpticsBuf } }]
      });
    }

    let g2: GPUBindGroup | null = null;
    if (withFog && input.fog != null) {
      g2 = this.bindGroups.create(this.device, {
        layout: entry.layouts[2]!,
        entries: [
          { binding: 0, resource: { buffer: input.fog.parameters } },
          { binding: 1, resource: { buffer: input.fog.environment } },
          { binding: 2, resource: input.fog.scatter3d },
          { binding: 3, resource: input.fog.transmittanceLut },
          { binding: 4, resource: input.fog.skyIrradianceLut }
        ]
      });
    }
    let gSharc: GPUBindGroup | null = null;
    const sharcGroupIdx = withFog ? 3 : 2;
    if (withSharc && input.sharc != null) {
      gSharc = this.bindGroups.create(this.device, {
        layout: entry.layouts[sharcGroupIdx]!,
        entries: [
          { binding: 0, resource: { buffer: input.sharc.keys } },
          { binding: 1, resource: { buffer: input.sharc.life } },
          { binding: 2, resource: { buffer: input.sharc.geometry } },
          { binding: 3, resource: { buffer: input.sharc.indirect } },
          { binding: 4, resource: { buffer: input.sharc.worldUniform } }
        ]
      });
    }

    if (!lightingTerms) {
      // Hardware DMA pass-through for all non-glass background pixels (~0.08 ms at 1080p),
      // leaving Stage 1 ClassifyTiles strictly depth-only (1/4 threads, 0 HDR reads/writes).
      input.command.gpu_encoder.copyTextureToTexture(
        { texture: input.opaqueHdr },
        { texture: input.outputHdr },
        [input.width, input.height, 1]
      );
    }

    const envProbeEntry = this.ensureEnvProbePipeline(PipelineCompilationPriority.Normal);
    if (envProbeEntry.pipeline === undefined) {
      return false;
    }
    const envProbeG0 = this.bindGroups.create(this.device, {
      layout: envProbeEntry.layout,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: preFogTex.createView() },
        { binding: 2, resource: opaqueDepthView },
        { binding: 3, resource: input.skySpecIbl ?? res.neutralSkyView },
        { binding: 4, resource: input.skyDiffIbl ?? res.neutralSkyView },
        { binding: 5, resource: res.linearSampler },
        { binding: 6, resource: input.sharedShadow?.view ?? res.neutralShvView },
        { binding: 7, resource: { buffer: input.sharedShadow?.params ?? res.neutralShvParams } },
        { binding: 8, resource: { buffer: res.envCubeBuf } }
      ]
    });

    // Stage 1: Lightweight 8x8 tile classifier (~10 VGPR, 0 BVH) + 1-WG frame-wide 64-probe env cube.
    const classifyPass = beginNativeComputePass(input.command.gpu_encoder, 386, {
      label: "Transparency/SolidGlassRefract"
    });
    classifyPass.setPipeline(classifyEntry.pipeline);
    classifyPass.setBindGroup(0, classifyG0);
    classifyPass.dispatchWorkgroups(Math.ceil(input.width / 16), Math.ceil(input.height / 16));
    classifyPass.setPipeline(envProbeEntry.pipeline);
    classifyPass.setBindGroup(0, envProbeG0);
    classifyPass.dispatchWorkgroups(1);
    classifyPass.end();

    // Stage 2A: Pure geometry & Fresnel CWBVH-8 refraction/reflection trace (0 samplers, 0 SHaRC, 0 Froxel -> zero VGPR spill).
    if (withCwbvh && traceEntry?.pipeline !== undefined && traceG0 !== null && traceG1 !== null) {
      const tracePass = beginNativeComputePass(input.command.gpu_encoder, 386, {
        label: "Transparency/SolidGlassRefract"
      });
      tracePass.setPipeline(traceEntry.pipeline);
      tracePass.setBindGroup(0, traceG0);
      tracePass.setBindGroup(1, traceG1);
      tracePass.dispatchWorkgroupsIndirect(res.indirectArgsBuf, 0);
      tracePass.end();
    }

    // Stage 2B: Zero-BVH active-tile post-trace shading (Core-8 3-binding geometry decode + SHaRC 2.0 + Froxel media).
    const pass = beginNativeComputePass(input.command.gpu_encoder, 386, {
      label: "Transparency/SolidGlassRefract"
    });
    pass.setPipeline(entry.pipeline);
    pass.setBindGroup(0, g0);
    pass.setBindGroup(1, g1);
    if (g2 !== null) {
      pass.setBindGroup(2, g2);
    }
    if (gSharc !== null) {
      pass.setBindGroup(sharcGroupIdx, gSharc);
    }
    pass.dispatchWorkgroupsIndirect(res.indirectArgsBuf, 0);
    pass.end();
    this.opticalVirtualMotionPopulated = input.opticalVirtualMotionOut != null;
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseResources(true);
    this.classifyPipelines.clear();
    this.envProbePipelineEntry = null;
    this.tracePipelineEntry = null;
    this.pipelines.clear();
    this.bindGroups.clear();
    this.linearSamplerObj = null;
  }
}
