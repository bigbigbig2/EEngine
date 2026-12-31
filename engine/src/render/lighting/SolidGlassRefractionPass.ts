import { core8WindLayout } from "./Core8GeometryProfile.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import {buildGlassSourceDirectory,buildLegacyGlassSourceDirectory,packGlassSourceSuffix,type GlassSourceDirectory,type GlassSourceMaterial} from "./GlassSourcePublication.js";
import { authoredMaterialProfileForOptics,hasAuthoredDeltaGlassForOptics } from "../../gpu/GpuAuthoredMaterialProfile.js";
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
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  packSolidGlassParams,
  SOLID_GLASS_ENV_AUX_BYTES,
  SOLID_GLASS_ENV_AUX_OFFSET,
  SOLID_GLASS_ENV_CUBE_BYTES,
  SOLID_GLASS_MAX_REFR_BOXES,
  SOLID_GLASS_PARAMS_BYTES,
  SOLID_GLASS_REFL_INDIRECT_BYTES,
  SOLID_GLASS_REFL_SCATTER_ARGS_OFFSET,
  SOLID_GLASS_REFL_STATE_BYTES,
  SOLID_GLASS_REFL_TRACE_ARGS_OFFSET,
  SOLID_GLASS_REFRACT_INDIRECT_BYTES,
  solidGlassClassifyTilesWgsl,
  solidGlassEnvProbeWgsl,
  solidGlassFrontSetupWgsl,
  solidGlassReflPrefixWgsl,
  solidGlassReflScatterWgsl,
  solidGlassReflTraceCompactWgsl,
  solidGlassRefractTraceCompactWgsl,
  solidGlassRefractionWgsl,
  solidGlassTraceWgsl,
  planSolidGlassTileSlices,
  type SolidGlassPunctualLightInput
} from "../../shaders/lighting/solid_glass_refraction.js";
import { SHARED_SHADOW_VOLUME_PARAMS_BYTES } from "../../shaders/lighting/shared_shadow_volume.js";
import { GLASS_TRACE_TILE_BYTES, GLASS_TRACE_RECORD_VEC4S } from "../../shaders/lighting/glass_trace_record.js";
import { GI_CWBVH8_SHADOW_OPTICS_BYTES } from "../../shaders/gi/gi_cwbvh8.js";
import type { ActiveCoverageMaterials } from "../WorldSceneQuery.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

const COMPUTE = 4;
const ACTIVE_TILES_TEX_DIM = 256;
const ACTIVE_TILES_TEX_BYTES = ACTIVE_TILES_TEX_DIM * ACTIVE_TILES_TEX_DIM * 4;
const INDIRECT_ARGS_BYTES = 32;
const INDIRECT_RESET = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]);
const REFRACT_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0]);
const MIN_TRACE_RECORD_TILES = 256;

interface TracePipelineEntry {
  readonly g0Layout: GPUBindGroupLayout;
  readonly g1Layout: GPUBindGroupLayout;
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

interface FrontSetupPipelineEntry {
  readonly g0Layout: GPUBindGroupLayout;
  readonly g1Layout: GPUBindGroupLayout;
  readonly g2Layout?: GPUBindGroupLayout;
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

interface ReflSortPipelinesEntry {
  readonly prefixLayout: GPUBindGroupLayout;
  readonly scatterLayout: GPUBindGroupLayout;
  readonly ready: Promise<void>;
  prefixPipeline?: GPUComputePipeline;
  scatterPipeline?: GPUComputePipeline;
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
  readonly integrated3d:GPUTextureView;
  readonly scatterExtinction3d?:GPUTextureView|null;
  readonly incidentBuffer?:GPUBuffer|null;
  readonly integratedTransmittance3d?:GPUTextureView|null;
  readonly transmittanceLut: GPUTextureView;
  readonly skyIrradianceLut: GPUTextureView;
  readonly skyViewLut?:GPUTextureView;
  readonly analyticOnly?: boolean;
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

export interface SolidGlassSunVsmInputs {
  readonly constants: GPUBuffer;
  readonly descriptors: {
    readonly buffer: GPUBuffer;
    readonly offset: number;
    readonly size: number;
  };
  readonly atlas: GPUTextureView;
}

export interface SolidGlassRefractiveBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface SolidGlassRefractionEncodeInput {
  readonly sharedTransport?: unknown;
  readonly requireSharedTransport?: boolean;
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
  /** Actual full typed frame light publication; production never uses the old ranked prefix. */
  readonly lightCollection?: GPULightCollection;
  /** Conservative upper bound of active 8x8 refractive tiles from visible caster screen projection. */
  readonly maxActiveTilesHint?: number;
  /** Same-frame outward certified source-pixel union; not a previous GPU count. */
  readonly maxReceiverPixelsHint?: number;
  /** 32-bit 8x4 screen-tile mask where >=2 refractive AABBs overlap or a non-convex thick mesh projects. */
  readonly nestedColsMask?: number;
  /** True when >=2 refractive objects are visible in the frustum (enables lateral prism TIR multi-slab on thick solids). */
  readonly hasMultipleRefractives?: boolean;
  /** True when >=2 refractive AABBs overlap in 3D world space (gates secondary overlap_probe inside solid slabs). */
  readonly has3dRefractiveOverlap?: boolean;
  /** 16-bit 4x4 screen-tile mask covering 3D-overlapping refractive pairs. */
  readonly overlap3dMask16?: number;
  readonly sceneBoundsMin?: readonly [number, number, number] | null;
  readonly sceneBoundsMax?: readonly [number, number, number] | null;
  readonly refractiveBoxes?: readonly SolidGlassRefractiveBox[];
  readonly totalVisibleRefractiveBoxes?: number;
  readonly nearestDepth?: GPUTexture | null;
  readonly sunVsm?: SolidGlassSunVsmInputs | null;
  readonly revertGlassImprovements?: boolean;
  /** Capture-only transmission delta buffer (`width * height * 8 B`); null/undefined in production. */
  readonly transmissionTermsBuffer?: GPUBuffer | null;
  /** M6 §2.4 previous-frame jittered ViewProjection for refraction/reflection virtual MV contract. */
  readonly prevViewProjection?: Float32Array | null;
  /** Private research candidate: static support only, never a physical certificate. */
  readonly enableStaticOpticalHistory?: boolean;
  readonly unjitteredViewProjection?: Float32Array;
  /** Optional M4 reflection virtual motion texture (`halfWidth x halfHeight` rgba16float) merged into opticalVirtualMotionOut. */
  readonly reflectionVirtualMotion?: GPUTexture | null;
  /** Output M4+M5 unified optical virtual motion texture (`internalWidth x internalHeight` rgba16float). */
  readonly opticalVirtualMotionOut?: GPUTexture | null;
  /** M6 `revert.m6-optical-vmotion` ablation switch. */
  readonly revertOpticalVmotion?: boolean;
  /** Same-generation Native coverage materials (GI on or off); null skips continuation without stale reads. */
  readonly coverageMaterials?: ActiveCoverageMaterials | null;
  /** True when the active scene publication contains alpha-tested materials. */
  readonly hasMaskedMaterials?: boolean;
  /** Monotonic frame index for temporal 2x1 checkerboard off-screen glass tracing. */
  readonly frameIndex?: number;
}

export class SolidGlassRefractionPass {
  private readonly classifyPipelines = new Map<boolean, ClassifyPipelineEntry>();
  private envProbePipelineEntry: ClassifyPipelineEntry | null = null;
  private readonly tracePipelineEntries = new Map<string, TracePipelineEntry>();
  private readonly frontSetupEntries = new Map<string, FrontSetupPipelineEntry>();
  private readonly refractCompactTraceEntries = new Map<string, TracePipelineEntry>();
  private readonly reflCompactTraceEntries = new Map<string, TracePipelineEntry>();
  private reflSortEntry: ReflSortPipelinesEntry | null = null;
  private readonly pipelines = new Map<string, PipelineEntry>();
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);
  private readonly envAuxData = new ArrayBuffer(SOLID_GLASS_ENV_AUX_BYTES);
  private reflHistA: GPUTexture | null = null;
  private reflHistB: GPUTexture | null = null;
  private reflHistAView: GPUTextureView | null = null;
  private reflHistBView: GPUTextureView | null = null;
  private reflHistSize: readonly [number, number] = [0, 0];
  private reflHistBytes = 0;
  private reflHistIdx = 0;
  private reflHistValid = false;
  private reflHistEpoch = 0;
  private prevUnjitteredVp: Float32Array | null = null;
  private dummyHzbTex: GPUTexture | null = null;
  private dummyHzbView: GPUTextureView | null = null;

  private linearSamplerObj: GPUSampler | null = null;
  private paramsBuf: GPUBuffer | null = null;
  private opticalPendingBuffer: GPUBuffer | null = null;
  private opticalPendingReceipt: Readonly<{
    buffer: GPUBuffer;
    countBuffer?: GPUBuffer;
    commandId: number;
    historyCandidate?: boolean;
    adaptiveCandidate?: boolean;
  }> | null = null;
  get lastOpticalPendingEvidence() {
    return this.opticalPendingReceipt;
  }
  get lastRasterActivationEvidence() {
    return null;
  }
  get lastOpticalPendingBuffer() {
    return this.opticalPendingReceipt?.buffer ?? this.opticalPendingBuffer;
  }
  get lastMediumPendingBuffer() {
    return this.opticalPendingBuffer;
  }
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
  private traceRecordDeltaDirection = false;
  private reflStateBuf: GPUBuffer | null = null;
  private reflIndirectBuf: GPUBuffer | null = null;
  private reflUnsortedBuf: GPUBuffer | null = null;
  private reflSortedBuf: GPUBuffer | null = null;
  private refractIndirectBuf: GPUBuffer | null = null;
  private refractJobsBuf: GPUBuffer | null = null;
  private reflJobsCapacity = 0;
  private reflJobsBytes = 0;
  private refractJobsBytes = 0;
  private glassSourceOwner: GPULightCollection | undefined;
  private glassSourceRevision = -1;
  private glassSourceIds: Uint32Array | undefined;
  private glassSourceMaterials: readonly GlassSourceMaterial[] | undefined;
  private glassSourceDirectory: GlassSourceDirectory | null = null;
  private uploadedGlassSourceDirectory: GlassSourceDirectory | null = null;
  private uploadedGlassSourceBuffer: GPUBuffer | null = null;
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
    const shared = (this.neutralSkyTex ? 8 : 0) + (this.dummyVmotionOutTex ? 8 : 0);
    if (this.paramsBuf === null) {
      return shared;
    }
    return shared + (
      SOLID_GLASS_PARAMS_BYTES +
      SOLID_GLASS_ENV_CUBE_BYTES +
      ACTIVE_TILES_TEX_BYTES +
      INDIRECT_ARGS_BYTES +
      8 +
      SHARED_SHADOW_VOLUME_PARAMS_BYTES +
      GI_CWBVH8_SHADOW_OPTICS_BYTES +
      this.traceRecordsBytes +
      (this.reflStateBuf?.size ?? 0) +
      (this.reflIndirectBuf?.size ?? 0) +
      this.reflJobsBytes * 2 +
      (this.refractIndirectBuf?.size ?? 0) +
      this.refractJobsBytes +
      (this.opticalPendingBuffer?.size ?? 0) +
      this.reflHistBytes +
      (this.dummyHzbTex ? 8 : 0)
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
    this.releaseTracked(this.opticalPendingBuffer, immediate);
    this.opticalPendingBuffer = null;
    this.opticalPendingReceipt = null;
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
      this.traceRecordsBuf === null &&
      this.reflStateBuf === null &&
      this.reflIndirectBuf === null &&
      this.reflUnsortedBuf === null &&
      this.reflSortedBuf === null &&
      this.refractIndirectBuf === null &&
      this.refractJobsBuf === null &&
      this.reflHistA === null &&
      this.reflHistB === null &&
      this.dummyHzbTex === null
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
    this.releaseTracked(this.reflStateBuf, immediate);
    this.releaseTracked(this.reflIndirectBuf, immediate);
    this.releaseTracked(this.reflUnsortedBuf, immediate);
    this.releaseTracked(this.reflSortedBuf, immediate);
    this.releaseTracked(this.refractIndirectBuf, immediate);
    this.releaseTracked(this.refractJobsBuf, immediate);
    this.releaseTracked(this.reflHistA, immediate);
    this.releaseTracked(this.reflHistB, immediate);
    this.releaseTracked(this.dummyHzbTex, immediate);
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
    this.reflStateBuf = null;
    this.reflIndirectBuf = null;
    this.reflUnsortedBuf = null;
    this.reflSortedBuf = null;
    this.refractIndirectBuf = null;
    this.refractJobsBuf = null;
    this.reflJobsCapacity = 0;
    this.reflJobsBytes = 0;
    this.refractJobsBytes = 0;
    this.reflHistA = null;
    this.reflHistB = null;
    this.reflHistAView = null;
    this.reflHistBView = null;
    this.reflHistSize = [0, 0];
    this.reflHistBytes = 0;
    this.reflHistIdx = 0;
    this.reflHistValid = false;
    this.reflHistEpoch = 0;
    this.prevUnjitteredVp = null;
    this.dummyHzbTex = null;
    this.dummyHzbView = null;
    this.traceRecordDeltaDirection=false;
    this.uploadedGlassSourceBuffer=null;this.uploadedGlassSourceDirectory=null;
    this.glassSourceOwner=undefined;this.glassSourceRevision=-1;this.glassSourceIds=undefined;this.glassSourceMaterials=undefined;this.glassSourceDirectory=null;
    this.bindGroups.clear();
  }

  /** Production Glass needs only the two unbound presentation textures.
   * The public standalone historical implementation owns its separate PSOs
   * and storage only when explicitly called in standalone mode. */
  private ensureSharedPresentation():{readonly neutralSkyView:GPUTextureView;readonly dummyVmotionOutView:GPUTextureView}{
    if(this.neutralSkyTex===null){
      this.neutralSkyTex = this.device.createTexture({
        label: "SolidGlassRefraction/neutral sky 1x1",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.neutralSkyTex, "texture", 8, this.neutralSkyTex.label);
      this.neutralSkyView = this.neutralSkyTex.createView();

    }
    if(this.dummyVmotionOutTex===null){
      this.dummyVmotionOutTex = this.device.createTexture({
        label: "SolidGlassRefraction/dummy vmotion 1x1",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
      });
      this.track(this.dummyVmotionOutTex, "texture", 8, this.dummyVmotionOutTex.label);
      this.dummyVmotionOutView = this.dummyVmotionOutTex.createView();
    }
    return {neutralSkyView:this.neutralSkyView!,dummyVmotionOutView:this.dummyVmotionOutView!};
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
    readonly dummyHzbView: GPUTextureView;
  } {
    this.ensureSharedPresentation();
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
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track(this.envCubeBuf, "buffer", SOLID_GLASS_ENV_CUBE_BYTES, this.envCubeBuf.label);

      this.dummyHzbTex = this.device.createTexture({
        label: "SolidGlassRefraction/dummy hzb 1x1",
        size: [1, 1],
        format: "rg32float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.dummyHzbTex, "texture", 8, this.dummyHzbTex.label);
      this.dummyHzbView = this.dummyHzbTex.createView();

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
      dummyVmotionOutView: this.dummyVmotionOutView!,
      dummyHzbView: this.dummyHzbView!
    };
  }

  private ensureReflHistoryTextures(width: number, height: number): {
    readonly prevView: GPUTextureView;
    readonly currView: GPUTextureView;
  } {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    if (this.reflHistA === null || this.reflHistB === null || this.reflHistSize[0] !== w || this.reflHistSize[1] !== h) {
      this.releaseTracked(this.reflHistA, false);
      this.releaseTracked(this.reflHistB, false);
      const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
      const bytesPerTex = w * h * 8;
      this.reflHistA = this.device.createTexture({
        label: `SolidGlassRefraction/refl-hist-A (${w}x${h})`,
        size: [w, h],
        format: "rg32uint",
        usage
      });
      this.reflHistB = this.device.createTexture({
        label: `SolidGlassRefraction/refl-hist-B (${w}x${h})`,
        size: [w, h],
        format: "rg32uint",
        usage
      });
      this.track(this.reflHistA, "texture", bytesPerTex, this.reflHistA.label);
      this.track(this.reflHistB, "texture", bytesPerTex, this.reflHistB.label);
      this.reflHistAView = this.reflHistA.createView();
      this.reflHistBView = this.reflHistB.createView();
      this.reflHistSize = [w, h];
      this.reflHistBytes = bytesPerTex * 2;
      this.reflHistValid = false;
      this.reflHistIdx = 0;
      this.bindGroups.clear();
    }
    return this.reflHistIdx === 0
      ? { prevView: this.reflHistAView!, currView: this.reflHistBView! }
      : { prevView: this.reflHistBView!, currView: this.reflHistAView! };
  }

  private glassSources(input:SolidGlassRefractionEncodeInput):GlassSourceDirectory {
    const owner=input.lightCollection,materials=owner?.hasPublishedAuthoredRectSources?input.coverageMaterials?.materials.lease.sources:undefined;
    // The active ID array itself is immutable publication identity, so an
    // aborted candidate/reused revision cannot return a stale cached list.
    if(owner&&this.glassSourceDirectory&&owner===this.glassSourceOwner&&owner.publicationRevision===this.glassSourceRevision&&owner.activeLocalLightIds===this.glassSourceIds&&materials===this.glassSourceMaterials)return this.glassSourceDirectory;
    const directory=owner?buildGlassSourceDirectory(owner,materials):buildLegacyGlassSourceDirectory(input.punctualLights??[]);
    this.glassSourceOwner=owner;this.glassSourceRevision=owner?.publicationRevision??-1;this.glassSourceIds=owner?.activeLocalLightIds;this.glassSourceMaterials=materials;this.glassSourceDirectory=directory;
    return directory;
  }
  private ensureTraceRecordsBuffer(command:GPUCommandContext,width:number,height:number,source:GlassSourceDirectory,deltaDirection:boolean,maxTilesHint?:number):{readonly buf:GPUBuffer;readonly maxTiles:number} {
    const fullScreenTiles8 = Math.max(64, Math.ceil(width / 8) * Math.ceil(height / 8));
    const maxBindingBytes = Math.min(this.device.limits.maxBufferSize, this.device.limits.maxStorageBufferBindingSize);
    const perTileBytes = GLASS_TRACE_TILE_BYTES + (deltaDirection ? GLASS_TRACE_TILE_BYTES / GLASS_TRACE_RECORD_VEC4S : 0);
    const maxAdmissibleTiles = Math.floor((maxBindingBytes - source.words.byteLength) / perTileBytes);
    if (maxAdmissibleTiles < 64) {
      throw new RangeError("Glass actual trace records plus complete source directory exceed admitted storage size");
    }
    const maxTilesCap = Math.min(fullScreenTiles8, maxAdmissibleTiles);
    const hint8 = maxTilesHint !== undefined && maxTilesHint > 0 ? Math.min(maxTilesCap, maxTilesHint + 128) : maxTilesCap;
    const requested = Math.min(maxTilesCap, Math.max(MIN_TRACE_RECORD_TILES, hint8));
    let bucketTiles = Math.min(maxTilesCap, MIN_TRACE_RECORD_TILES);
    while (bucketTiles < requested && bucketTiles < maxTilesCap) {
      bucketTiles = Math.min(maxTilesCap, bucketTiles * 2);
    }
    const resizeTiles=this.traceRecordsBuf===null||this.traceRecordTiles<bucketTiles||(this.traceRecordTiles>bucketTiles*2&&bucketTiles>=MIN_TRACE_RECORD_TILES);
    const tileCapacity=Math.min(maxTilesCap, resizeTiles?bucketTiles:this.traceRecordTiles);
    const traceLimit=tileCapacity*GLASS_TRACE_TILE_BYTES;
    const deltaBytes=deltaDirection?traceLimit/GLASS_TRACE_RECORD_VEC4S:0;
    const neededBytes=traceLimit+deltaBytes+source.words.byteLength;
    if(neededBytes>maxBindingBytes){
      throw new RangeError("Glass actual trace records plus complete source directory exceed admitted storage size");
    }
    if(resizeTiles||this.traceRecordDeltaDirection!==deltaDirection||this.traceRecordsBuf===null||this.traceRecordsBytes<neededBytes||this.traceRecordsBytes>neededBytes*2){
      this.releaseTracked(this.traceRecordsBuf, false);
      this.traceRecordsBuf = this.device.createBuffer({
        label: `SolidGlassRefraction/trace records + actual source directory (${tileCapacity} tiles)`,
        size: neededBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      this.traceRecordsBytes = neededBytes;
      this.traceRecordTiles=tileCapacity;this.traceRecordDeltaDirection=deltaDirection;
      this.track(this.traceRecordsBuf,"buffer",neededBytes,this.traceRecordsBuf.label);
      this.bindGroups.clear();
    }
    if(this.uploadedGlassSourceBuffer!==this.traceRecordsBuf||this.uploadedGlassSourceDirectory!==source){
      const suffix=packGlassSourceSuffix(source,this.traceRecordsBytes,this.traceRecordTiles*GLASS_TRACE_TILE_BYTES,deltaDirection);
      const target=this.traceRecordsBuf;
      command.writeBuffer(target,suffix.byteOffset,suffix.words.buffer as ArrayBuffer,suffix.words.byteOffset,suffix.words.byteLength);
      this.uploadedGlassSourceBuffer=target;this.uploadedGlassSourceDirectory=source;
      command.onAborted.addOne(()=>{if(this.uploadedGlassSourceBuffer===target&&this.uploadedGlassSourceDirectory===source){this.uploadedGlassSourceBuffer=null;this.uploadedGlassSourceDirectory=null;}});
    }
    return {buf:this.traceRecordsBuf,maxTiles:this.traceRecordTiles};
  }

  private ensureReflCompactBuffers(maxTiles: number): {
    readonly stateBuf: GPUBuffer;
    readonly indirectBuf: GPUBuffer;
    readonly unsortedBuf: GPUBuffer;
    readonly sortedBuf: GPUBuffer;
    readonly refractIndirectBuf: GPUBuffer;
    readonly refractJobsBuf: GPUBuffer;
  } {
    if (this.reflStateBuf === null) {
      this.reflStateBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/refl-sort-state",
        size: SOLID_GLASS_REFL_STATE_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.track(this.reflStateBuf, "buffer", SOLID_GLASS_REFL_STATE_BYTES, this.reflStateBuf.label);
    }
    if (this.reflIndirectBuf === null) {
      this.reflIndirectBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/refl-sort-indirect",
        size: SOLID_GLASS_REFL_INDIRECT_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      });
      this.track(this.reflIndirectBuf, "buffer", SOLID_GLASS_REFL_INDIRECT_BYTES, this.reflIndirectBuf.label);
    }
    if (this.refractIndirectBuf === null) {
      this.refractIndirectBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/refract-compact-indirect",
        size: SOLID_GLASS_REFRACT_INDIRECT_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      });
      this.track(this.refractIndirectBuf, "buffer", SOLID_GLASS_REFRACT_INDIRECT_BYTES, this.refractIndirectBuf.label);
    }
    const maxJobs = Math.max(64, maxTiles * 64);
    const bytes = maxJobs * 8;
    const refractBytes = maxJobs * 4;
    if (
      this.reflUnsortedBuf === null ||
      this.reflSortedBuf === null ||
      this.refractJobsBuf === null ||
      this.reflJobsCapacity < maxJobs ||
      this.reflJobsCapacity > maxJobs * 2
    ) {
      this.releaseTracked(this.reflUnsortedBuf, false);
      this.releaseTracked(this.reflSortedBuf, false);
      this.releaseTracked(this.refractJobsBuf, false);
      this.reflUnsortedBuf = this.device.createBuffer({
        label: `SolidGlassRefraction/refl-jobs-unsorted (${maxJobs})`,
        size: bytes,
        usage: GPUBufferUsage.STORAGE
      });
      this.reflSortedBuf = this.device.createBuffer({
        label: `SolidGlassRefraction/refl-jobs-sorted (${maxJobs})`,
        size: bytes,
        usage: GPUBufferUsage.STORAGE
      });
      this.refractJobsBuf = this.device.createBuffer({
        label: `SolidGlassRefraction/refract-jobs (${maxJobs})`,
        size: refractBytes,
        usage: GPUBufferUsage.STORAGE
      });
      this.reflJobsCapacity = maxJobs;
      this.reflJobsBytes = bytes;
      this.refractJobsBytes = refractBytes;
      this.track(this.reflUnsortedBuf, "buffer", bytes, this.reflUnsortedBuf.label);
      this.track(this.reflSortedBuf, "buffer", bytes, this.reflSortedBuf.label);
      this.track(this.refractJobsBuf, "buffer", refractBytes, this.refractJobsBuf.label);
      this.bindGroups.clear();
    }
    return {
      stateBuf: this.reflStateBuf,
      indirectBuf: this.reflIndirectBuf,
      unsortedBuf: this.reflUnsortedBuf,
      sortedBuf: this.reflSortedBuf,
      refractIndirectBuf: this.refractIndirectBuf,
      refractJobsBuf: this.refractJobsBuf
    };
  }

  private ensureFrontSetupPipeline(
    priority = PipelineCompilationPriority.Normal,
    withWpo = false,
    withAuthoredSky = true,
    withVsm = false
  ): FrontSetupPipelineEntry {
    const key = `${withWpo}/${withAuthoredSky}/${withVsm}`;
    const existing = this.frontSetupEntries.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const g0Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/front-setup-g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 4, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 6, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 7, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 8, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 9, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 10, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 11, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 12, visibility: COMPUTE, texture: { sampleType: "uint" } }
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/front-setup-g1-core8-shade",
      entries: [
        read(0),
        read(1),
        { binding: 2, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...core8WindLayout(withWpo)
      ]
    });
    const g2Layout = withVsm
      ? this.device.createBindGroupLayout({
          label: "SolidGlassRefraction/front-setup-g2-vsm",
          entries: [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            read(1),
            { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } }
          ]
        })
      : undefined;
    const layouts = g2Layout ? [g0Layout, g1Layout, g2Layout] : [g0Layout, g1Layout];
    const entry: FrontSetupPipelineEntry = { g0Layout, g1Layout, g2Layout, ready: Promise.resolve() };
    const code = solidGlassFrontSetupWgsl(withWpo, withAuthoredSky, withVsm);
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: "SolidGlassRefraction/front-setup",
            code
          });
          return await this.device.createComputePipelineAsync({
            label: "SolidGlassRefraction/front-setup",
            layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
            compute: { module, entryPoint: "main" }
          });
        },
        "SolidGlassRefraction/front-setup",
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.frontSetupEntries.get(key) === entry) {
          this.frontSetupEntries.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.frontSetupEntries.set(key, entry);
    return entry;
  }

  private ensureRefractCompactTracePipeline(
    priority = PipelineCompilationPriority.Normal,
    withWpo = false,
    partial = false,
    withAuthoredSky = true
  ): TracePipelineEntry {
    const key = `${withWpo}/${partial}/${withAuthoredSky}`;
    const existing = this.refractCompactTraceEntries.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const g0Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/refract-compact-g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 4, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 6, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 7, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/refract-compact-g1-core8",
      entries: [
        read(0),
        partial ? { binding: 1, visibility: COMPUTE, buffer: { type: "storage" } } : read(1),
        read(2),
        read(3),
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...core8WindLayout(withWpo)
      ]
    });
    const entry: TracePipelineEntry = { g0Layout, g1Layout, ready: Promise.resolve() };
    const code = solidGlassRefractTraceCompactWgsl(withWpo, partial, withAuthoredSky);
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: "SolidGlassRefraction/refract-compact-trace",
            code
          });
          return await this.device.createComputePipelineAsync({
            label: "SolidGlassRefraction/refract-compact-trace",
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [g0Layout, g1Layout] }),
            compute: { module, entryPoint: "main" }
          });
        },
        "SolidGlassRefraction/refract-compact-trace",
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.refractCompactTraceEntries.get(key) === entry) {
          this.refractCompactTraceEntries.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.refractCompactTraceEntries.set(key, entry);
    return entry;
  }

  private ensureReflSortPipelines(priority = PipelineCompilationPriority.Normal): ReflSortPipelinesEntry {
    if (this.reflSortEntry !== null) {
      return this.reflSortEntry;
    }
    const prefixLayout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/refl-prefix-g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const scatterLayout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/refl-scatter-g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const entry: ReflSortPipelinesEntry = { prefixLayout, scatterLayout, ready: Promise.resolve() };
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const [prefixPipe, scatterPipe] = await Promise.all([
            this.device.createComputePipelineAsync({
              label: "SolidGlassRefraction/refl-prefix",
              layout: this.device.createPipelineLayout({ bindGroupLayouts: [prefixLayout] }),
              compute: {
                module: this.device.createShaderModule({ label: "SolidGlassRefraction/refl-prefix", code: solidGlassReflPrefixWgsl() }),
                entryPoint: "main"
              }
            }),
            this.device.createComputePipelineAsync({
              label: "SolidGlassRefraction/refl-scatter",
              layout: this.device.createPipelineLayout({ bindGroupLayouts: [scatterLayout] }),
              compute: {
                module: this.device.createShaderModule({ label: "SolidGlassRefraction/refl-scatter", code: solidGlassReflScatterWgsl() }),
                entryPoint: "main"
              }
            })
          ]);
          return [prefixPipe, scatterPipe] as const;
        },
        "SolidGlassRefraction/refl-sort",
        priority
      )
      .then(([prefixPipe, scatterPipe]) => {
        entry.prefixPipeline = prefixPipe;
        entry.scatterPipeline = scatterPipe;
      })
      .catch((error) => {
        if (this.reflSortEntry === entry) {
          this.reflSortEntry = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.reflSortEntry = entry;
    return entry;
  }

  private ensureReflCompactTracePipeline(
    priority = PipelineCompilationPriority.Normal,
    withWpo = false,
    partial = false
  ): TracePipelineEntry {
    const key = `${withWpo}/${partial}`;
    const existing = this.reflCompactTraceEntries.get(key);
    if (existing !== undefined) return existing;
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const g0Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/refl-compact-trace-g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/refl-compact-trace-g1-core8",
      entries: [
        read(0),
        partial ? { binding: 1, visibility: COMPUTE, buffer: { type: "storage" } } : read(1),
        read(2),
        read(3),
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...core8WindLayout(withWpo)
      ]
    });
    const entry: TracePipelineEntry = { g0Layout, g1Layout, ready: Promise.resolve() };
    const code = solidGlassReflTraceCompactWgsl(withWpo, partial);
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: "SolidGlassRefraction/refl-compact-trace",
            code
          });
          return await this.device.createComputePipelineAsync({
            label: "SolidGlassRefraction/refl-compact-trace",
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [g0Layout, g1Layout] }),
            compute: { module, entryPoint: "main" }
          });
        },
        "SolidGlassRefraction/refl-compact-trace",
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.reflCompactTraceEntries.get(key) === entry) {
          this.reflCompactTraceEntries.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.reflCompactTraceEntries.set(key, entry);
    return entry;
  }

  private ensureTracePipeline(
    priority = PipelineCompilationPriority.Normal,
    withWpo = false,
    partial = false,
    compactRefl = false
  ): TracePipelineEntry {
    const key = `${withWpo}/${partial}/${compactRefl}`;
    const existing = this.tracePipelineEntries.get(key);
    if (existing !== undefined) return existing;
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 4, visibility: COMPUTE, texture: { sampleType: "uint" } },
      { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
      { binding: 6, visibility: COMPUTE, buffer: { type: "uniform" } },
      ...(compactRefl
        ? [
            { binding: 7, visibility: COMPUTE, buffer: { type: "storage" as const } },
            { binding: 8, visibility: COMPUTE, buffer: { type: "storage" as const } }
          ]
        : [])
    ];
    const g0Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/trace-g0",
      entries: g0Entries
    });
    const g1Layout = this.device.createBindGroupLayout({
      label: "SolidGlassRefraction/trace-g1-core8",
      entries: [
        read(0),
        partial ? { binding: 1, visibility: COMPUTE, buffer: { type: "storage" } } : read(1),
        read(2),
        read(3),
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...core8WindLayout(withWpo)
      ]
    });
    const entry: TracePipelineEntry = { g0Layout, g1Layout, ready: Promise.resolve() };
    const code = solidGlassTraceWgsl(false, withWpo, partial, compactRefl);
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
        if (this.tracePipelineEntries.get(key) === entry) {
          this.tracePipelineEntries.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.tracePipelineEntries.set(key, entry);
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
    withSharc: boolean,
    withWpo = false,
    rgbExtinction = false,
    directionalIncident = false,
    analyticFog = false,
    withAuthoredSky = true
  ): string {
    const useAnalyticFog = withFog && analyticFog && !rgbExtinction && !directionalIncident;
    return `${Number(withCwbvh)}/${Number(withFog)}/${Number(lightingTerms)}/${Number(withSharc)}/${Number(withCwbvh && withWpo)}/${Number(withFog && rgbExtinction)}/${Number(withFog && directionalIncident)}/${Number(useAnalyticFog)}/${Number(withAuthoredSky)}`;
  }

  prepare(
    options: {
      readonly withCwbvh: boolean;
      readonly withWpo?: boolean;
      readonly partial?: boolean;
      readonly withFog: boolean;
      readonly analyticFog?: boolean;
      readonly rgbExtinction?: boolean;
      readonly directionalIncident?: boolean;
      readonly lightingTerms?: boolean;
      readonly withSharc?: boolean;
      readonly withAuthoredSky?: boolean;
      readonly withVsm?: boolean;
    },
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    const lightingTerms = options.lightingTerms === true;
    const maxStorage = this.device.limits.maxStorageBuffersPerShaderStage;
    const sharcNeeded = (options.withCwbvh ? 2 : 1) + 1 + 4 + (lightingTerms ? 1 : 0) + 1 + Number(!!options.directionalIncident);
    const withSharc = Boolean(options.withSharc && options.withCwbvh && maxStorage >= sharcNeeded);
    const useAnalyticFog =
      options.withFog &&
      options.analyticFog === true &&
      !options.rgbExtinction &&
      !options.directionalIncident;
    const withAuthoredSky = options.withAuthoredSky !== false;
    const key = this.pipelineKey(
      options.withCwbvh,
      options.withFog,
      lightingTerms,
      withSharc,
      options.withWpo,
      options.rgbExtinction,
      options.directionalIncident,
      useAnalyticFog,
      withAuthoredSky
    );
    const classifyEntry = this.ensureClassifyPipeline(lightingTerms, priority);
    const envProbeEntry = this.ensureEnvProbePipeline(priority);
    const compactRefl = options.withCwbvh && maxStorage >= 7;
    const prepVsm = options.withVsm === true && maxStorage >= (options.withWpo === true ? 9 : 8);
    const traceWait = options.withCwbvh
      ? compactRefl
        ? Promise.all([
            this.ensureFrontSetupPipeline(priority, options.withWpo === true, withAuthoredSky, prepVsm).ready,
            this.ensureRefractCompactTracePipeline(priority, options.withWpo === true, options.partial === true, withAuthoredSky).ready,
            this.ensureReflSortPipelines(priority).ready,
            this.ensureReflCompactTracePipeline(priority, options.withWpo === true, options.partial === true).ready
          ])
        : this.ensureTracePipeline(priority, options.withWpo, options.partial, false).ready
      : Promise.resolve();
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
      { binding: 16, visibility: COMPUTE, buffer: { type: "uniform" } },
      {binding:17,visibility:COMPUTE,buffer:{type:"storage"}},
      { binding: 18, visibility: COMPUTE, storageTexture: { format: "rg32uint", access: "write-only" } }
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
          { binding: 2, visibility: COMPUTE, buffer: { type: "uniform" } },
          ...core8WindLayout(options.withWpo === true)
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
          entries: useAnalyticFog
            ? [
                { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
                { binding: 1, visibility: COMPUTE, buffer: { type: "uniform" } },
                { binding: 3, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
                { binding: 4, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } }
              ]
            : [
                { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
                { binding: 1, visibility: COMPUTE, buffer: { type: "uniform" } },
                { binding: 2, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
                { binding: 3, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
                { binding: 4, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
                { binding: 5, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
                ...(options.rgbExtinction
                  ? [
                      { binding: 6, visibility: COMPUTE, texture: { sampleType: "float" as const, viewDimension: "3d" as const } },
                      { binding: 7, visibility: COMPUTE, texture: { sampleType: "float" as const, viewDimension: "3d" as const } }
                    ]
                  : []),
                ...(options.directionalIncident
                  ? [
                      { binding: 8, visibility: COMPUTE, buffer: { type: "read-only-storage" as const } },
                      { binding: 9, visibility: COMPUTE, texture: { sampleType: "float" as const, viewDimension: "2d" as const } }
                    ]
                  : [])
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

    const source = solidGlassRefractionWgsl(
      options.withCwbvh,
      options.withFog,
      lightingTerms,
      withSharc,
      options.withWpo,
      options.rgbExtinction,
      options.directionalIncident,
      1,
      useAnalyticFog,
      withAuthoredSky
    );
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
    this.opticalPendingReceipt = null;
    this.opticalVirtualMotionPopulated = false;
    if (this.destroyed) {
      return false;
    }
    const maxStorage = this.device.limits.maxStorageBuffersPerShaderStage;
    const lightingTerms = input.transmissionTermsBuffer != null;
    const hasAuthoredRayMaterial=authoredMaterialProfileForOptics(input.shadowOpticsBuffer)!==null;
    const glassSourceDir = this.glassSources(input);
    const withAuthoredSky = hasAuthoredRayMaterial || glassSourceDir.relativeProfileWords.length > 0;
    const deltaDirection=hasAuthoredDeltaGlassForOptics(input.shadowOpticsBuffer);
    const withCwbvh =
      input.shadowQuery != null &&
      input.shadowQuery.shadowInlineReady &&
      maxStorage >= 5;
    if((hasAuthoredRayMaterial||deltaDirection||input.shadowQuery!=null)&&!withCwbvh)return false;
    const withWpo = input.shadowQuery?.hasWindGeometry === true;
    const partial = input.shadowQuery?.hasMissingSubtrees === true;
    if (withWpo && (!input.shadowQuery!.wpoAuxiliaryReady || input.shadowQuery!.windBindings(input.command) === undefined)) return false;
    const withFog = input.fog != null;
    const directionalIncident=withFog&&input.fog?.incidentBuffer!=null;
    if(directionalIncident&&!input.fog?.skyViewLut)throw new Error("Glass directional incident requires actual sky-view LUT");
    const rgbExtinction=withFog&&input.fog?.scatterExtinction3d!=null&&input.fog?.integratedTransmittance3d!=null;
    if(withFog&&((input.fog?.scatterExtinction3d!=null)!==(input.fog?.integratedTransmittance3d!=null)))throw new Error("Glass chromatic medium product incomplete");
    const analyticFog = withFog && input.fog?.analyticOnly === true && !rgbExtinction && !directionalIncident;
    const minSharcStorage = (withCwbvh ? 2 : 1) + 1 + 4 + (lightingTerms ? 1 : 0)+1+Number(directionalIncident);
    const hasSharcData = withCwbvh && input.sharc != null && maxStorage >= minSharcStorage;
    const compactRefl = withCwbvh && maxStorage >= 7;
    const useFrontVsm = compactRefl && input.sunVsm != null && maxStorage >= (withWpo ? 9 : 8);
    const classifyEntry = this.ensureClassifyPipeline(lightingTerms, PipelineCompilationPriority.Material);
    const traceEntry = withCwbvh && !compactRefl ? this.ensureTracePipeline(PipelineCompilationPriority.Material, withWpo, partial, false) : null;
    const frontSetupEntry = compactRefl ? this.ensureFrontSetupPipeline(PipelineCompilationPriority.Material, withWpo, withAuthoredSky, useFrontVsm) : null;
    const refractCompactEntry = compactRefl ? this.ensureRefractCompactTracePipeline(PipelineCompilationPriority.Material, withWpo, partial, withAuthoredSky) : null;
    const reflSortEntry = compactRefl ? this.ensureReflSortPipelines(PipelineCompilationPriority.Material) : null;
    const reflCompactEntry = compactRefl ? this.ensureReflCompactTracePipeline(PipelineCompilationPriority.Material, withWpo, partial) : null;
    // R1.02: When GI is warming up (input.sharc === null), reuse an already-prepared or in-flight
    // `withSharc = true` pipeline (`1/1/0/1`) with neutral dummy SHaRC bindings and uniform `hasSharc = false`
    // instead of compiling a throwaway `1/1/0/0` (~6.2 s) pipeline that dies the moment GI activates.
    const sharcKey = withCwbvh && maxStorage >= minSharcStorage
      ? this.pipelineKey(true, withFog, lightingTerms, true, withWpo, rgbExtinction, directionalIncident, analyticFog, withAuthoredSky)
      : null;
    const sharcEntry = sharcKey !== null ? this.pipelines.get(sharcKey) : undefined;
    let useSharcPipeline = hasSharcData;
    let entry: PipelineEntry | undefined;
    if (hasSharcData) {
      entry = sharcEntry;
    } else if (sharcEntry !== undefined) {
      if (sharcEntry.pipeline !== undefined) {
        useSharcPipeline = true;
        entry = sharcEntry;
      } else {
        // `1/1/0/1` is already compiling asynchronously; wait for it rather than duplicating a 6 s compile.
        return false;
      }
    } else {
      entry = this.pipelines.get(this.pipelineKey(withCwbvh, withFog, lightingTerms, false, withWpo, rgbExtinction, directionalIncident, analyticFog, withAuthoredSky));
    }
    if (
      entry === undefined ||
      entry.pipeline === undefined ||
      classifyEntry.pipeline === undefined ||
      (withCwbvh && !compactRefl && (traceEntry === null || traceEntry.pipeline === undefined)) ||
      (compactRefl &&
        (frontSetupEntry?.pipeline === undefined ||
          refractCompactEntry?.pipeline === undefined ||
          reflSortEntry?.prefixPipeline === undefined ||
          reflSortEntry?.scatterPipeline === undefined ||
          reflCompactEntry?.pipeline === undefined))
    ) {
      void this.prepare(
        {
          withCwbvh,
          withFog,
          analyticFog,
          lightingTerms,
          withSharc: useSharcPipeline,
          withWpo,
          partial,
          rgbExtinction,
          directionalIncident,
          withAuthoredSky,
          withVsm: useFrontVsm
        },
        PipelineCompilationPriority.Material
      ).catch(() => undefined);
      return false;
    }

    const res = this.ensureResources();
    const reflHist = this.ensureReflHistoryTextures(input.width, input.height);
    const currVp = input.unjitteredViewProjection ?? input.viewProjection;
    let cameraStatic = false;
    if (this.reflHistValid && this.prevUnjitteredVp !== null && currVp.length >= 16) {
      cameraStatic = true;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(this.prevUnjitteredVp[i]! - currVp[i]!) > 1e-6) {
          cameraStatic = false;
          break;
        }
      }
    }
    const prevEpoch = this.reflHistValid ? this.reflHistEpoch : 0;
    const currEpoch = (this.reflHistEpoch % 15) + 1;
    const frameMod4 = (input.frameIndex ?? 0) & 3;
    const hasHzb = input.nearestDepth != null;
    const auxU32 = new Uint32Array(this.envAuxData);
    const auxF32 = new Float32Array(this.envAuxData);
    auxU32.fill(0);
    const boxes = input.refractiveBoxes ?? [];
    const totalBoxes = input.totalVisibleRefractiveBoxes ?? boxes.length;
    const packedBoxes = totalBoxes <= SOLID_GLASS_MAX_REFR_BOXES ? Math.min(boxes.length, SOLID_GLASS_MAX_REFR_BOXES) : 0;
    auxU32[0] = totalBoxes;
    auxU32[1] =
      (cameraStatic ? 1 : 0) |
      (this.reflHistValid && !input.revertGlassImprovements ? 2 : 0) |
      (hasHzb ? 4 : 0) |
      (useFrontVsm ? 8 : 0);
    auxU32[2] = (currEpoch & 15) | ((prevEpoch & 15) << 4) | (frameMod4 << 8);
    auxU32[3] = packedBoxes;
    for (let i = 0; i < packedBoxes; i++) {
      const box = boxes[i]!;
      const bMin = 4 + i * 4;
      const bMax = 4 + SOLID_GLASS_MAX_REFR_BOXES * 4 + i * 4;
      auxF32[bMin] = box.min[0];
      auxF32[bMin + 1] = box.min[1];
      auxF32[bMin + 2] = box.min[2];
      auxF32[bMax] = box.max[0];
      auxF32[bMax + 1] = box.max[1];
      auxF32[bMax + 2] = box.max[2];
    }
    input.command.writeBuffer(res.envCubeBuf, SOLID_GLASS_ENV_AUX_OFFSET, this.envAuxData, 0, SOLID_GLASS_ENV_AUX_BYTES);
    if(this.opticalPendingBuffer===null){this.opticalPendingBuffer=this.device.createBuffer({label:"SolidGlass/actual optical pending pixels",size:4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});this.track(this.opticalPendingBuffer,"buffer",4,"actual optical pending pixels");}
    input.command.gpu_encoder.clearBuffer(this.opticalPendingBuffer);
    const traceRec = this.ensureTraceRecordsBuffer(input.command,input.width,input.height,glassSourceDir,deltaDirection,withCwbvh?input.maxActiveTilesHint:64);
    const revert = input.revertGlassImprovements === true;
    const paramsInput = {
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
        hasSharc: hasSharcData && !revert,
        skyScale: input.skyScale,
        maxActiveTiles: traceRec.maxTiles,
        nestedColsMask: input.nestedColsMask,
        hasMultipleRefractives: input.hasMultipleRefractives,
        has3dRefractiveOverlap: input.has3dRefractiveOverlap,
        overlap3dMask16: input.overlap3dMask16,
        punctualLights: input.punctualLights,
        revertDoubleFog: revert,
        revertOffscreenSky: revert,
        revertSingleLayer: revert,
        prevViewProjection: input.prevViewProjection ?? null,
        hasReflVirtualMotionIn: input.reflectionVirtualMotion != null,
        revertOpticalVmotion: input.revertOpticalVmotion === true,
        frameIndex: input.frameIndex
      } as const;
    const packed = packSolidGlassParams(
      {
        ...paramsInput,
        sliceGroupOrigin: [0, 0]
      },
      this.paramsData
    );
    input.command.writeBuffer(res.paramsBuf, 0, packed, 0, SOLID_GLASS_PARAMS_BYTES);
    input.command.writeBuffer(res.indirectArgsBuf, 0, INDIRECT_RESET.buffer, 0, INDIRECT_ARGS_BYTES);

    const glassDepthView = createNativeTextureView(input.glassDepth, { aspect: "depth-only" });
    const postFogView = createNativeTextureView(input.opaqueHdr);
    const outputHdrView = createNativeTextureView(input.outputHdr);
    const reflVmotionInView =
      input.reflectionVirtualMotion != null
        ? createNativeTextureView(input.reflectionVirtualMotion)
        : res.neutralSkyView;
    const opticalVmotionOutView =
      input.opticalVirtualMotionOut != null
        ? createNativeTextureView(input.opticalVirtualMotionOut)
        : res.dummyVmotionOutView;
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
    const preFogView = createNativeTextureView(preFogTex);
    const glassGbufView = createNativeTextureView(input.glassGbuf);
    const opaqueDepthView = createNativeTextureView(input.opaqueDepth, { aspect: "depth-only" });
    const g0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: res.paramsBuf } },
      { binding: 1, resource: glassGbufView },
      { binding: 2, resource: glassDepthView },
      { binding: 3, resource: preFogView },
      { binding: 4, resource: opaqueDepthView },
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
      { binding: 16, resource: { buffer: res.envCubeBuf } },
      {binding:17,resource:{buffer:this.opticalPendingBuffer}},
      { binding: 18, resource: reflHist.currView }
    ];
    const g0 = this.bindGroups.create(this.device, {
      layout: entry.layouts[0]!,
      entries: g0Entries
    });

    let traceG0: GPUBindGroup | null = null;
    let traceG1: GPUBindGroup | null = null;
    let frontSetupG0: GPUBindGroup | null = null;
    let frontSetupG1: GPUBindGroup | null = null;
    let frontSetupG2: GPUBindGroup | null = null;
    let refractCompactG0: GPUBindGroup | null = null;
    let refractCompactG1: GPUBindGroup | null = null;
    let reflCompactBufs: ReturnType<SolidGlassRefractionPass["ensureReflCompactBuffers"]> | null = null;
    let reflPrefixG0: GPUBindGroup | null = null;
    let reflScatterG0: GPUBindGroup | null = null;
    let reflTraceG0: GPUBindGroup | null = null;
    let reflTraceG1: GPUBindGroup | null = null;
    let g1: GPUBindGroup | null = null;
    if (withCwbvh) {
      const shadowOpts = {
        optics: input.shadowOpticsBuffer ?? undefined,
        smoothNormals: !revert
      };
      if (compactRefl && frontSetupEntry !== null && refractCompactEntry !== null && reflSortEntry !== null && reflCompactEntry !== null) {
        reflCompactBufs = this.ensureReflCompactBuffers(traceRec.maxTiles);
        const hzbView = input.nearestDepth != null ? createNativeTextureView(input.nearestDepth) : res.dummyHzbView;
        frontSetupG0 = this.bindGroups.create(this.device, {
          layout: frontSetupEntry.g0Layout,
          entries: [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: glassGbufView },
            { binding: 2, resource: glassDepthView },
            { binding: 3, resource: opaqueDepthView },
            { binding: 4, resource: res.activeTilesView },
            { binding: 5, resource: { buffer: traceRec.buf } },
            { binding: 6, resource: { buffer: res.envCubeBuf } },
            { binding: 7, resource: { buffer: reflCompactBufs.unsortedBuf } },
            { binding: 8, resource: { buffer: reflCompactBufs.stateBuf } },
            { binding: 9, resource: { buffer: reflCompactBufs.refractJobsBuf } },
            { binding: 10, resource: { buffer: reflCompactBufs.refractIndirectBuf } },
            { binding: 11, resource: hzbView },
            { binding: 12, resource: reflHist.prevView }
          ]
        });
        frontSetupG1 = input.shadowQuery!.encodeInlineCore8ShadeGroup(input.command, frontSetupEntry.g1Layout, shadowOpts);
        if (frontSetupG1 === null) {
          return false;
        }
        if (useFrontVsm && frontSetupEntry.g2Layout !== undefined && input.sunVsm != null) {
          frontSetupG2 = this.bindGroups.create(this.device, {
            layout: frontSetupEntry.g2Layout,
            entries: [
              { binding: 0, resource: { buffer: input.sunVsm.constants } },
              {
                binding: 1,
                resource: {
                  buffer: input.sunVsm.descriptors.buffer,
                  offset: input.sunVsm.descriptors.offset,
                  size: input.sunVsm.descriptors.size
                }
              },
              { binding: 2, resource: input.sunVsm.atlas }
            ]
          });
        }
        refractCompactG0 = this.bindGroups.create(this.device, {
          layout: refractCompactEntry.g0Layout,
          entries: [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: glassGbufView },
            { binding: 2, resource: glassDepthView },
            { binding: 3, resource: opaqueDepthView },
            { binding: 4, resource: res.activeTilesView },
            { binding: 5, resource: { buffer: traceRec.buf } },
            { binding: 6, resource: { buffer: res.envCubeBuf } },
            { binding: 7, resource: { buffer: reflCompactBufs.refractJobsBuf } },
            { binding: 8, resource: { buffer: reflCompactBufs.refractIndirectBuf } }
          ]
        });
        refractCompactG1 = input.shadowQuery!.encodeInlineCore8ShadowGroup(input.command, refractCompactEntry.g1Layout, shadowOpts);
        if (refractCompactG1 === null) {
          return false;
        }
        reflPrefixG0 = this.bindGroups.create(this.device, {
          layout: reflSortEntry.prefixLayout,
          entries: [
            { binding: 0, resource: { buffer: reflCompactBufs.stateBuf } },
            { binding: 1, resource: { buffer: reflCompactBufs.unsortedBuf } },
            { binding: 2, resource: { buffer: reflCompactBufs.indirectBuf } }
          ]
        });
        reflScatterG0 = this.bindGroups.create(this.device, {
          layout: reflSortEntry.scatterLayout,
          entries: [
            { binding: 0, resource: { buffer: reflCompactBufs.stateBuf } },
            { binding: 1, resource: { buffer: reflCompactBufs.unsortedBuf } },
            { binding: 2, resource: { buffer: reflCompactBufs.sortedBuf } }
          ]
        });
        reflTraceG0 = this.bindGroups.create(this.device, {
          layout: reflCompactEntry.g0Layout,
          entries: [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: glassGbufView },
            { binding: 2, resource: glassDepthView },
            { binding: 3, resource: res.activeTilesView },
            { binding: 4, resource: { buffer: traceRec.buf } },
            { binding: 5, resource: { buffer: reflCompactBufs.sortedBuf } },
            { binding: 6, resource: { buffer: reflCompactBufs.stateBuf } }
          ]
        });
        reflTraceG1 = input.shadowQuery!.encodeInlineCore8ShadowGroup(input.command, reflCompactEntry.g1Layout, shadowOpts);
        if (reflTraceG1 === null) {
          return false;
        }
      } else if (traceEntry !== null) {
        traceG1 = input.shadowQuery!.encodeInlineCore8ShadowGroup(input.command, traceEntry.g1Layout, shadowOpts);
        if (traceG1 === null) {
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
      }
      g1 = input.shadowQuery!.encodeInlineCore8ShadeGroup(
        input.command,
        entry.layouts[1]!,
        shadowOpts
      );
      if (g1 === null) {
        return false;
      }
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
        entries: analyticFog
          ? [
              { binding: 0, resource: { buffer: input.fog.parameters } },
              { binding: 1, resource: { buffer: input.fog.environment } },
              { binding: 3, resource: input.fog.transmittanceLut },
              { binding: 4, resource: input.fog.skyIrradianceLut }
            ]
          : [
              { binding: 0, resource: { buffer: input.fog.parameters } },
              { binding: 1, resource: { buffer: input.fog.environment } },
              { binding: 2, resource: input.fog.scatter3d },
              { binding: 3, resource: input.fog.transmittanceLut },
              { binding: 4, resource: input.fog.skyIrradianceLut },
              { binding: 5, resource: input.fog.integrated3d },
              ...(rgbExtinction
                ? [
                    { binding: 6, resource: input.fog.scatterExtinction3d! },
                    { binding: 7, resource: input.fog.integratedTransmittance3d! }
                  ]
                : []),
              ...(directionalIncident
                ? [
                    { binding: 8, resource: { buffer: input.fog.incidentBuffer! } },
                    { binding: 9, resource: input.fog.skyViewLut! }
                  ]
                : [])
            ]
      });
    }
    let gSharc: GPUBindGroup | null = null;
    const sharcGroupIdx = withFog ? 3 : 2;
    if (useSharcPipeline) {
      gSharc = this.bindGroups.create(this.device, {
        layout: entry.layouts[sharcGroupIdx]!,
        entries:
          hasSharcData && input.sharc != null
            ? [
                { binding: 0, resource: { buffer: input.sharc.keys } },
                { binding: 1, resource: { buffer: input.sharc.life } },
                { binding: 2, resource: { buffer: input.sharc.geometry } },
                { binding: 3, resource: { buffer: input.sharc.indirect } },
                { binding: 4, resource: { buffer: input.sharc.worldUniform } }
              ]
            : [
                { binding: 0, resource: { buffer: res.neutralOpticsBuf } },
                { binding: 1, resource: { buffer: res.neutralOpticsBuf } },
                { binding: 2, resource: { buffer: res.neutralOpticsBuf } },
                { binding: 3, resource: { buffer: res.neutralOpticsBuf } },
                { binding: 4, resource: { buffer: res.neutralShvParams } }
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
        { binding: 1, resource: preFogView },
        { binding: 2, resource: opaqueDepthView },
        { binding: 3, resource: input.skySpecIbl ?? res.neutralSkyView },
        { binding: 4, resource: input.skyDiffIbl ?? res.neutralSkyView },
        { binding: 5, resource: res.linearSampler },
        { binding: 6, resource: input.sharedShadow?.view ?? res.neutralShvView },
        { binding: 7, resource: { buffer: input.sharedShadow?.params ?? res.neutralShvParams } },
        { binding: 8, resource: { buffer: res.envCubeBuf } }
      ]
    });

    const groups16X = Math.max(1, Math.ceil(input.width / 16));
    const maxSliceGroups16 = Math.min(9984, Math.min(groups16X, 256) * 76);
    const fullScreenTiles8 = Math.max(64, Math.ceil(input.width / 8) * Math.ceil(input.height / 8));
    // When the conservative CPU refractive-tile upper bound fits strictly inside traceRec.maxTiles
    // (which includes +128 padding + power-of-2 rounding + GPU slot < max_tiles guard), classify the
    // viewport in a single pass instead of splitting sparse window/crystal scenes into 4-34 slices.
    // Only slice by traceRec.maxTiles when wide water/glass exceeds the admitted trace-record buffer.
    const hintFitsInBuffer =
      input.maxActiveTilesHint !== undefined &&
      input.maxActiveTilesHint > 0 &&
      input.maxActiveTilesHint <= traceRec.maxTiles;
    const maxSliceTiles8 = Math.min(
      hintFitsInBuffer ? fullScreenTiles8 : traceRec.maxTiles,
      35840
    );
    const slices = planSolidGlassTileSlices(
      input.width,
      input.height,
      maxSliceTiles8,
      maxSliceGroups16
    );

    let firstSlice = true;
    for (const slice of slices) {
      const slicePacked = packSolidGlassParams(
        {
          ...paramsInput,
          sliceGroupOrigin: [slice.groupXStart, slice.groupYStart]
        },
        this.paramsData
      );
      input.command.writeBuffer(res.paramsBuf, 0, slicePacked, 0, SOLID_GLASS_PARAMS_BYTES);
      input.command.writeBuffer(res.indirectArgsBuf, 0, INDIRECT_RESET.buffer, 0, INDIRECT_ARGS_BYTES);

      const classifyPass = beginNativeComputePass(input.command.gpu_encoder, 386, {
        label: "Transparency/SolidGlassRefract"
      });
      classifyPass.setPipeline(classifyEntry.pipeline);
      classifyPass.setBindGroup(0, classifyG0);
      classifyPass.dispatchWorkgroups(slice.groupXCount, slice.groupYCount);
      if (firstSlice) {
        classifyPass.setPipeline(envProbeEntry.pipeline);
        classifyPass.setBindGroup(0, envProbeG0);
        classifyPass.dispatchWorkgroups(1);
        firstSlice = false;
      }
      classifyPass.end();

      if (
        withCwbvh &&
        compactRefl &&
        reflCompactBufs !== null &&
        frontSetupEntry?.pipeline !== undefined &&
        refractCompactEntry?.pipeline !== undefined &&
        reflSortEntry?.prefixPipeline !== undefined &&
        reflSortEntry?.scatterPipeline !== undefined &&
        reflCompactEntry?.pipeline !== undefined &&
        frontSetupG0 !== null &&
        frontSetupG1 !== null &&
        refractCompactG0 !== null &&
        refractCompactG1 !== null &&
        reflPrefixG0 !== null &&
        reflScatterG0 !== null &&
        reflTraceG0 !== null &&
        reflTraceG1 !== null
      ) {
        input.command.gpu_encoder.clearBuffer(reflCompactBufs.stateBuf, 0, SOLID_GLASS_REFL_STATE_BYTES);
        input.command.writeBuffer(
          reflCompactBufs.refractIndirectBuf,
          0,
          REFRACT_INDIRECT_RESET.buffer,
          0,
          SOLID_GLASS_REFRACT_INDIRECT_BYTES
        );
        const frontSetupPass = beginNativeComputePass(input.command.gpu_encoder, 386, {
          label: "Transparency/SolidGlassFrontSetup"
        });
        frontSetupPass.setPipeline(frontSetupEntry.pipeline);
        frontSetupPass.setBindGroup(0, frontSetupG0);
        frontSetupPass.setBindGroup(1, frontSetupG1);
        if (frontSetupG2 !== null) {
          frontSetupPass.setBindGroup(2, frontSetupG2);
        }
        frontSetupPass.dispatchWorkgroupsIndirect(res.indirectArgsBuf, 0);
        frontSetupPass.end();

        const refractCompactPass = beginNativeComputePass(input.command.gpu_encoder, 386, {
          label: "Transparency/SolidGlassRefractCompact"
        });
        refractCompactPass.setPipeline(refractCompactEntry.pipeline);
        refractCompactPass.setBindGroup(0, refractCompactG0);
        refractCompactPass.setBindGroup(1, refractCompactG1);
        refractCompactPass.dispatchWorkgroupsIndirect(reflCompactBufs.refractIndirectBuf, 0);
        refractCompactPass.end();

        const reflTracePass = beginNativeComputePass(input.command.gpu_encoder, 386, {
          label: "Transparency/SolidGlassReflCompact"
        });
        reflTracePass.setPipeline(reflSortEntry.prefixPipeline);
        reflTracePass.setBindGroup(0, reflPrefixG0);
        reflTracePass.dispatchWorkgroups(1);
        reflTracePass.setPipeline(reflSortEntry.scatterPipeline);
        reflTracePass.setBindGroup(0, reflScatterG0);
        reflTracePass.dispatchWorkgroupsIndirect(reflCompactBufs.indirectBuf, SOLID_GLASS_REFL_SCATTER_ARGS_OFFSET);
        reflTracePass.setPipeline(reflCompactEntry.pipeline);
        reflTracePass.setBindGroup(0, reflTraceG0);
        reflTracePass.setBindGroup(1, reflTraceG1);
        reflTracePass.dispatchWorkgroupsIndirect(reflCompactBufs.indirectBuf, SOLID_GLASS_REFL_TRACE_ARGS_OFFSET);
        reflTracePass.end();
      } else if (withCwbvh && traceEntry?.pipeline !== undefined && traceG0 !== null && traceG1 !== null) {
        const tracePass = beginNativeComputePass(input.command.gpu_encoder, 386, {
          label: "Transparency/SolidGlassRefract"
        });
        tracePass.setPipeline(traceEntry.pipeline);
        tracePass.setBindGroup(0, traceG0);
        tracePass.setBindGroup(1, traceG1);
        tracePass.dispatchWorkgroupsIndirect(res.indirectArgsBuf, 0);
        tracePass.end();
      }

      const shadePass = beginNativeComputePass(input.command.gpu_encoder, 386, {
        label: "Transparency/SolidGlassRefract"
      });
      shadePass.setPipeline(entry.pipeline);
      shadePass.setBindGroup(0, g0);
      shadePass.setBindGroup(1, g1);
      if (g2 !== null) {
        shadePass.setBindGroup(2, g2);
      }
      if (gSharc !== null) {
        shadePass.setBindGroup(sharcGroupIdx, gSharc);
      }
      shadePass.dispatchWorkgroupsIndirect(res.indirectArgsBuf, 0);
      shadePass.end();
    }

    this.reflHistIdx = 1 - this.reflHistIdx;
    this.reflHistValid = true;
    this.reflHistEpoch = currEpoch;
    if (currVp.length >= 16) {
      if (this.prevUnjitteredVp === null) {
        this.prevUnjitteredVp = new Float32Array(16);
      }
      for (let i = 0; i < 16; i++) {
        this.prevUnjitteredVp[i] = currVp[i]!;
      }
    }
    this.opticalVirtualMotionPopulated = input.opticalVirtualMotionOut != null;
    const opticalReceipt=Object.freeze({buffer:this.opticalPendingBuffer!,commandId:input.command.id});
    this.opticalPendingReceipt=opticalReceipt;
    input.command.onAborted.addOne(()=>{if(this.opticalPendingReceipt===opticalReceipt)this.opticalPendingReceipt=null;});
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseResources(true);
    this.classifyPipelines.clear();
    this.envProbePipelineEntry = null;
    this.tracePipelineEntries.clear();
    this.frontSetupEntries.clear();
    this.refractCompactTraceEntries.clear();
    this.reflCompactTraceEntries.clear();
    this.reflSortEntry = null;
    this.pipelines.clear();
    this.bindGroups.clear();
    this.linearSamplerObj = null;
  }
}
