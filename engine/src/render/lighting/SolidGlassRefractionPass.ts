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
  planSolidGlassTileSlices,
  type SolidGlassPunctualLightInput
} from "../../shaders/lighting/solid_glass_refraction.js";
import { SHARED_SHADOW_VOLUME_PARAMS_BYTES } from "../../shaders/lighting/shared_shadow_volume.js";
import { GLASS_TRACE_TILE_BYTES, GLASS_TRACE_TILE_EDGE, GLASS_TRACE_RECORD_VEC4S } from "../../shaders/lighting/glass_trace_record.js";
import { GLASS_ALPHA_JOB_BYTES } from "../../shaders/lighting/glass_alpha_resume.js";
import { GI_CWBVH8_SHADOW_OPTICS_BYTES } from "../../shaders/gi/gi_cwbvh8.js";
import { GI_MAX_MASK_CONTINUATION_STEPS } from "../../shaders/gi/gi_mask_continuation.js";
import type { ActiveCoverageMaterials } from "../WorldSceneQuery.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import { SolidGlassAlphaContinuation, type GlassAlphaFrameResult } from "./SolidGlassAlphaContinuation.js";
import { GlassSecondaryTransport,type GlassSharedTransportInput } from "./GlassSecondaryTransport.js";
import {SECONDARY_TASK_STATE,SECONDARY_SAMPLE_QUALIFICATION,verifySecondaryRequestClosure} from "../gi/SecondaryTransport.js";

const COMPUTE = 4;
const ACTIVE_TILES_TEX_DIM = 256;
const ACTIVE_TILES_TEX_BYTES = ACTIVE_TILES_TEX_DIM * ACTIVE_TILES_TEX_DIM * 4;
const INDIRECT_ARGS_BYTES = 32;
const INDIRECT_RESET = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]);
const MIN_TRACE_RECORD_TILES = 256;
// Sized from device limits & materials.capacity (up to 1,024 tiles = 65,536 concurrent Unknown-alpha pixels
// in Pass 0 alone, 4x larger than 256 while remaining inside 128 MiB storage binding and 4 GB GPU budgets).
const MAX_ALPHA_CONTINUATION_SLICE_TILES = 1024;
const ALPHA_TILE_PIXELS = GLASS_TRACE_TILE_EDGE ** 2;

interface GlassDeferredReadbackSlot {
  readonly buffer: GPUBuffer;
  inFlight: boolean;
  pending: Promise<void>;
}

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
  readonly integrated3d:GPUTextureView;
  readonly scatterExtinction3d?:GPUTextureView|null;
  readonly incidentBuffer?:GPUBuffer|null;
  readonly integratedTransmittance3d?:GPUTextureView|null;
  readonly transmittanceLut: GPUTextureView;
  readonly skyIrradianceLut: GPUTextureView;
  readonly skyViewLut?:GPUTextureView;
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
  readonly sharedTransport?:GlassSharedTransportInput;
  readonly requireSharedTransport?:boolean;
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
  /** 32-bit horizontal screen-column mask where >=2 refractive AABBs overlap or a non-convex mesh projects. */
  readonly nestedColsMask?: number;
  /** True when >=2 refractive objects are visible in the frustum (enables lateral prism TIR multi-slab on thick solids). */
  readonly hasMultipleRefractives?: boolean;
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
  /** Diagnostic/negative-control overrides (production defaults derive from capability and GI_MAX_MASK_CONTINUATION_STEPS). */
  readonly alphaContinuationWaves?: number;
  readonly alphaContinuationTileCapacity?: number;
  readonly alphaContinuationMaxDeferredSlices?: number;
  /** Diagnostic hook observing the encoded continuation result buffers before submit (never performs CPU readback). */
  readonly onAlphaContinuationEncoded?: (result: GlassAlphaFrameResult, traceRecords: GPUBuffer, activeTilesArgs: GPUBuffer) => void;
}

export class SolidGlassRefractionPass {
  private readonly classifyPipelines = new Map<boolean, ClassifyPipelineEntry>();
  private envProbePipelineEntry: ClassifyPipelineEntry | null = null;
  private readonly tracePipelineEntries = new Map<string, TracePipelineEntry>();
  private readonly pipelines = new Map<string, PipelineEntry>();
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);

  private linearSamplerObj: GPUSampler | null = null;
  private paramsBuf: GPUBuffer | null = null;
  private opticalPendingBuffer:GPUBuffer|null=null;
  private opticalPendingReceipt:Readonly<{buffer:GPUBuffer;countBuffer?:GPUBuffer;commandId:number;historyCandidate?:boolean;adaptiveCandidate?:boolean;rasterRouteBuffer?:GPUBuffer;rasterActivation?:import('./GlassSecondaryTransport.js').GlassRasterActivationEvidence|null}>|null=null;
  get lastOpticalPendingEvidence(){return this.opticalPendingReceipt;}
  private rasterActivationReceipt:import('./GlassSecondaryTransport.js').GlassRasterActivationEvidence|null=null;
  get lastRasterActivationEvidence(){return this.rasterActivationReceipt;}
  get lastOpticalPendingBuffer(){return this.opticalPendingReceipt?.buffer??this.opticalPendingBuffer;}
  private sharedGlass:GlassSecondaryTransport|null=null;
  /** Compatibility getter: now counts any actual unresolved optical contribution. */
  get lastMediumPendingBuffer(){return this.opticalPendingBuffer;}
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
  private traceRecordDeltaDirection=false;
  private glassSourceOwner:GPULightCollection|undefined;
  private glassSourceRevision=-1;
  private glassSourceIds:Uint32Array|undefined;
  private glassSourceMaterials:readonly GlassSourceMaterial[]|undefined;
  private glassSourceDirectory:GlassSourceDirectory|null=null;
  private uploadedGlassSourceDirectory:GlassSourceDirectory|null=null;
  private uploadedGlassSourceBuffer:GPUBuffer|null=null;
  private alphaContinuation: SolidGlassAlphaContinuation | null = null;
  private alphaContinuationPending: Promise<void> | null = null;
  private alphaContinuationKey = "";
  private alphaDeferredReadback: readonly GlassDeferredReadbackSlot[] | null = null;
  private alphaDeferredReadbackRetired = false;
  private alphaObservedDeferredSlices = 0;
  private alphaZeroDeferredStreak = 0;
  private alphaLastDeferredTiles = 0;
  private alphaLastOverflowLanes = 0;
  private lastAlphaTelemetry: {
    readonly active: boolean;
    readonly tileCapacity: number;
    readonly maxDeferredTiles: number;
    readonly encodedSlices: number;
    readonly deferredSlices: number;
    readonly wavesPerSlice: number;
    readonly scratchBytes: number;
    readonly lastDeferredTiles: number;
    readonly lastOverflowLanes: number;
  } = {
    active: false,
    tileCapacity: 0,
    maxDeferredTiles: 0,
    encodedSlices: 0,
    deferredSlices: 0,
    wavesPerSlice: 0,
    scratchBytes: 0,
    lastDeferredTiles: 0,
    lastOverflowLanes: 0
  };
  private opticalVirtualMotionPopulated = false;
  private destroyed = false;

  get lastAlphaContinuationTelemetry() {
    return this.lastAlphaTelemetry;
  }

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
    const shared=(this.sharedGlass?.byteLength??0)+(this.neutralSkyTex?8:0)+(this.dummyVmotionOutTex?8:0);
    if (this.paramsBuf === null) return shared;
    return shared + (
      SOLID_GLASS_PARAMS_BYTES +
      SOLID_GLASS_ENV_CUBE_BYTES +
      ACTIVE_TILES_TEX_BYTES +
      INDIRECT_ARGS_BYTES +
      8 +
      SHARED_SHADOW_VOLUME_PARAMS_BYTES +
      GI_CWBVH8_SHADOW_OPTICS_BYTES +
      this.traceRecordsBytes +
      (this.alphaContinuation?.byteLength ?? 0)+(this.opticalPendingBuffer?.size??0)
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

  private retireDeferredReadback(immediate = false): void {
    const slots = this.alphaDeferredReadback;
    this.alphaDeferredReadback = null;
    this.alphaDeferredReadbackRetired = true;
    this.alphaObservedDeferredSlices = 0;
    this.alphaZeroDeferredStreak = 0;
    this.alphaLastDeferredTiles = 0;
    this.alphaLastOverflowLanes = 0;
    if (slots === null) return;
    const finalize = (): void => {
      for (const s of slots) {
        try {
          s.buffer.unmap();
        } catch {
          // Ignore already unmapped buffers.
        }
        s.buffer.destroy();
      }
    };
    if (immediate) {
      finalize();
      return;
    }
    const waiters: Promise<unknown>[] = slots.map((s) => s.pending);
    const done = this.device.queue?.onSubmittedWorkDone?.();
    if (done !== undefined) {
      waiters.push(done);
    }
    void Promise.allSettled(waiters).then(finalize, finalize);
  }

  private ensureDeferredReadback(): readonly GlassDeferredReadbackSlot[] {
    if (this.alphaDeferredReadback === null) {
      this.alphaDeferredReadbackRetired = false;
      this.alphaDeferredReadback = [0, 1].map((idx) => ({
        buffer: this.device.createBuffer({
          label: `SolidGlassRefraction/deferred telemetry ${idx}`,
          size: 16,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        }),
        inFlight: false,
        pending: Promise.resolve()
      }));
    }
    return this.alphaDeferredReadback;
  }

  private retireAlphaContinuation(immediate = false): void {
    this.retireDeferredReadback(immediate);
    const owner = this.alphaContinuation;
    this.alphaContinuation = null;
    this.alphaContinuationKey = "";
    if (owner !== null) {
      if (immediate) {
        void owner.retire();
      } else {
        const done = this.device.queue?.onSubmittedWorkDone?.();
        if (done !== undefined) {
          void done.then(() => owner.retire(), () => owner.retire());
        } else {
          void owner.retire();
        }
      }
    }
  }

  private resolveAlphaContinuationPlan(
    maxTiles: number,
    materialsCapacity: number,
    bankCount: number,
    requestedTileCapacity?: number,
    requestedWaves?: number
  ): { readonly tileCapacity: number; readonly waveCapacity: number; readonly maxDeferredTiles: number; readonly bytes: number; readonly key: string } | null {
    if (this.device.limits.maxStorageBuffersPerShaderStage < 8 || bankCount < 1 || bankCount > 4) {
      return null;
    }
    const maxByBinding = Math.floor(
      Math.min(this.device.limits.maxBufferSize, this.device.limits.maxStorageBufferBindingSize) /
        (2 * ALPHA_TILE_PIXELS * GLASS_ALPHA_JOB_BYTES)
    );
    const maxByMaterials = Math.floor(materialsCapacity / ALPHA_TILE_PIXELS);
    const maxByWorkgroups = Math.floor(this.device.limits.maxComputeWorkgroupsPerDimension / 2);
    const maxAllowed = Math.min(MAX_ALPHA_CONTINUATION_SLICE_TILES, maxByBinding, maxByMaterials, maxByWorkgroups);
    if (maxAllowed < 1) {
      return null;
    }
    const tileCapacity = requestedTileCapacity !== undefined
      ? Math.max(1, Math.min(requestedTileCapacity, maxAllowed))
      : Math.min(maxTiles, maxAllowed);
    const waveCapacity = Math.max(GI_MAX_MASK_CONTINUATION_STEPS, requestedWaves ?? GI_MAX_MASK_CONTINUATION_STEPS);
    const maxDeferredTiles = maxTiles > tileCapacity ? Math.min(maxTiles, 65536) : 0;
    const bytes = SolidGlassAlphaContinuation.estimateBytes(this.device, tileCapacity, waveCapacity, maxDeferredTiles);
    const key = `${tileCapacity}/${waveCapacity}/${bankCount}/${maxDeferredTiles}`;
    return { tileCapacity, waveCapacity, maxDeferredTiles, bytes, key };
  }

  private ensureAlphaContinuation(
    plan: { readonly tileCapacity: number; readonly waveCapacity: number; readonly maxDeferredTiles: number; readonly bytes: number; readonly key: string },
    bankCount: number,
    withWpo = false,
    partial = false
  ): Promise<void> {
    if (
      this.alphaContinuation !== null &&
      this.alphaContinuation.tileCapacity === plan.tileCapacity &&
      this.alphaContinuation.waveCapacity >= plan.waveCapacity &&
      this.alphaContinuation.bankCount === bankCount &&
      this.alphaContinuation.withWpo === withWpo && this.alphaContinuation.partial === partial &&
      this.alphaContinuation.maxDeferredTiles >= plan.maxDeferredTiles
    ) {
      return Promise.resolve();
    }
    const key = `${plan.key}/${withWpo}/${partial}`;
    if (this.alphaContinuationPending !== null && this.alphaContinuationKey === key) {
      return this.alphaContinuationPending;
    }
    this.alphaContinuationKey = key;
    const task = SolidGlassAlphaContinuation.create(
      this.device,
      plan.tileCapacity,
      plan.waveCapacity,
      plan.bytes + 4096,
      bankCount,
      this.accounting,
      plan.maxDeferredTiles,
      withWpo,
      partial
    )
      .then((owner) => {
        if (this.destroyed || this.alphaContinuationKey !== key) {
          void owner.retire();
          return;
        }
        const prev = this.alphaContinuation;
        this.alphaContinuation = owner;
        if (prev !== null) {
          const done = this.device.queue?.onSubmittedWorkDone?.();
          if (done !== undefined) {
            void done.then(() => prev.retire(), () => prev.retire());
          } else {
            void prev.retire();
          }
        }
      })
      .catch(() => {
        if (this.alphaContinuationKey === key) {
          this.alphaContinuationKey = "";
        }
      })
      .finally(() => {
        if (this.alphaContinuationPending === task) {
          this.alphaContinuationPending = null;
        }
      });
    this.alphaContinuationPending = task;
    return task;
  }

  /** Strictly releases all GPU buffers/fallbacks (`0 B`) when no refractive glass exists. */
  releaseResources(immediate = false): void {
    const oldGlass=this.sharedGlass;this.sharedGlass=null;if(oldGlass)void oldGlass.retire();
    this.retireAlphaContinuation(immediate);
    this.releaseTracked(this.opticalPendingBuffer,immediate);this.opticalPendingBuffer=null;this.opticalPendingReceipt=null;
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
      dummyVmotionOutView: this.dummyVmotionOutView!
    };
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
    const hint8 = maxTilesHint !== undefined && maxTilesHint > 0 ? Math.min(fullScreenTiles8, maxTilesHint + 128) : fullScreenTiles8;
    const requested = Math.min(fullScreenTiles8, Math.max(MIN_TRACE_RECORD_TILES, hint8));
    const fullScreenTiles = fullScreenTiles8;
    let bucketTiles = Math.min(fullScreenTiles, MIN_TRACE_RECORD_TILES);
    while (bucketTiles < requested && bucketTiles < fullScreenTiles) {
      bucketTiles = Math.min(fullScreenTiles, bucketTiles * 2);
    }
    const resizeTiles=this.traceRecordsBuf===null||this.traceRecordTiles<bucketTiles||(this.traceRecordTiles>bucketTiles*2&&bucketTiles>=MIN_TRACE_RECORD_TILES);
    const tileCapacity=resizeTiles?bucketTiles:this.traceRecordTiles;
    const traceLimit=tileCapacity*GLASS_TRACE_TILE_BYTES;
    const deltaBytes=deltaDirection?traceLimit/GLASS_TRACE_RECORD_VEC4S:0;
    const neededBytes=traceLimit+deltaBytes+source.words.byteLength;
    if(neededBytes>Math.min(this.device.limits.maxBufferSize,this.device.limits.maxStorageBufferBindingSize)){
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

  private ensureTracePipeline(priority = PipelineCompilationPriority.Normal, withWpo = false, partial = false): TracePipelineEntry {
    const key = `${withWpo}/${partial}`;
    const existing = this.tracePipelineEntries.get(key);
    if (existing !== undefined) return existing;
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
        partial ? { binding: 1, visibility: COMPUTE, buffer: { type: "storage" } } : read(1),
        read(2),
        read(3),
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...core8WindLayout(withWpo)
      ]
    });
    const entry: TracePipelineEntry = { g0Layout, g1Layout, ready: Promise.resolve() };
    const code = solidGlassTraceWgsl(false, withWpo, partial);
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
    withWpo = false,rgbExtinction=false,directionalIncident=false
  ): string {
    return `${Number(withCwbvh)}/${Number(withFog)}/${Number(lightingTerms)}/${Number(withSharc)}/${Number(withCwbvh && withWpo)}/${Number(withFog&&rgbExtinction)}/${Number(withFog&&directionalIncident)}`;
  }

  prepareSharedTransport():Promise<void>{return GlassSecondaryTransport.prepare(this.device);}

  prepare(
    options: {
      readonly withCwbvh: boolean;
      readonly withWpo?: boolean;
      readonly partial?: boolean;
      readonly withFog: boolean;
      readonly rgbExtinction?:boolean;
      readonly directionalIncident?:boolean;
      readonly lightingTerms?: boolean;
      readonly withSharc?: boolean;
      readonly alphaContinuation?: {
        readonly tileCapacity: number;
        readonly bankCount: number;
        readonly waveCapacity?: number;
        readonly maxDeferredTiles?: number;
      };
    },
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    const lightingTerms = options.lightingTerms === true;
    const maxStorage = this.device.limits.maxStorageBuffersPerShaderStage;
    const sharcNeeded = (options.withCwbvh ? 2 : 1) + 1 + 4 + (lightingTerms ? 1 : 0)+1+Number(!!options.directionalIncident);
    const withSharc = Boolean(options.withSharc && options.withCwbvh && maxStorage >= sharcNeeded);
    const key = this.pipelineKey(options.withCwbvh, options.withFog, lightingTerms, withSharc, options.withWpo,options.rgbExtinction,options.directionalIncident);
    const classifyEntry = this.ensureClassifyPipeline(lightingTerms, priority);
    const envProbeEntry = this.ensureEnvProbePipeline(priority);
    const traceWait = options.withCwbvh ? this.ensureTracePipeline(priority, options.withWpo, options.partial).ready : Promise.resolve();
    let alphaWait: Promise<void> = Promise.resolve();
    if (options.withCwbvh && options.alphaContinuation !== undefined) {
      const ac = options.alphaContinuation;
      const waveCap = ac.waveCapacity ?? GI_MAX_MASK_CONTINUATION_STEPS;
      const maxDeferred = ac.maxDeferredTiles ?? 0;
      const bytes = SolidGlassAlphaContinuation.estimateBytes(this.device, ac.tileCapacity, waveCap, maxDeferred);
      alphaWait = this.ensureAlphaContinuation(
        {
          tileCapacity: ac.tileCapacity,
          waveCapacity: waveCap,
          maxDeferredTiles: maxDeferred,
          bytes,
          key: `${ac.tileCapacity}/${waveCap}/${ac.bankCount}/${maxDeferred}`
        },
        ac.bankCount, options.withWpo, options.partial
      );
    }
    const existing = this.pipelines.get(key);
    if (existing !== undefined) {
      return Promise.all([classifyEntry.ready, envProbeEntry.ready, traceWait, alphaWait, existing.ready]).then(() => undefined);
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
      {binding:17,visibility:COMPUTE,buffer:{type:"storage"}}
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
          entries: [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 2, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
            { binding: 3, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
            { binding: 4, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
            { binding: 5,visibility:COMPUTE,texture:{sampleType:"float",viewDimension:"3d"}},
            ...(options.rgbExtinction?[{binding:6,visibility:COMPUTE,texture:{sampleType:"float" as const,viewDimension:"3d" as const}},{binding:7,visibility:COMPUTE,texture:{sampleType:"float" as const,viewDimension:"3d" as const}}]:[]),
            ...(options.directionalIncident?[{binding:8,visibility:COMPUTE,buffer:{type:"read-only-storage" as const}},{binding:9,visibility:COMPUTE,texture:{sampleType:"float" as const,viewDimension:"2d" as const}}]:[])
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

    const source = solidGlassRefractionWgsl(options.withCwbvh, options.withFog, lightingTerms, withSharc, options.withWpo,options.rgbExtinction,options.directionalIncident);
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
    return Promise.all([classifyEntry.ready, traceWait, alphaWait, ready]).then(() => undefined);
  }

  encode(input: SolidGlassRefractionEncodeInput): boolean {
    this.opticalPendingReceipt=null;
    this.rasterActivationReceipt=null;
    this.opticalVirtualMotionPopulated = false;
    if(input.requireSharedTransport||input.sharedTransport){
      if(this.destroyed||!input.sharedTransport)return false;
      const tiles=Math.ceil(input.width/8)*Math.ceil(input.height/8);
      const receiverCapacity=GlassSecondaryTransport.receiverCapacityFor(input.width,input.height,input.maxActiveTilesHint,input.maxReceiverPixelsHint);
      if(!this.sharedGlass||!this.sharedGlass.valid||this.sharedGlass.tileCapacity<tiles||this.sharedGlass.receiverCapacity<receiverCapacity){
        const old=this.sharedGlass;const owner=input.sharedTransport.owner;
        const bytes=GlassSecondaryTransport.allocationBytes(receiverCapacity);
        const next=owner.reserveGlassReceiverAdapter(bytes,old?.byteLength??0,()=>new GlassSecondaryTransport(this.device,tiles,receiverCapacity,this.accounting));
        if(!next){
          this.rasterActivationReceipt=Object.freeze({commandId:input.command.id,lightingFieldPresent:!!input.sharedTransport.lightingField,
            availableStorageBindings:this.device.limits.maxStorageBuffersPerShaderStage,rasterReady:false,rasterActive:false,
            blockedReasons:Object.freeze(["glass compact receiver owner budget unavailable"])});
          // The conservative source bound is not a measured GPU request. No
          // work was encoded; report a real budget dependency, not empty glass.
          owner.recordDomainTaskReceipt(input.command,{domain:"glass",commandId:input.command.id,taskState:SECONDARY_TASK_STATE.WAIT_BUDGET,sampleQualification:SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,requestedCount:receiverCapacity,cpuEncodedCount:0,admittedCount:0,gpuWorkState:"not-encoded",gpuActualWorkCount:null,gpuCompletedCount:null,gpuPendingCount:null,gpuContinuationCount:null,encodedWaves:0,reason:"glass compact receiver owner budget unavailable",closure:verifySecondaryRequestClosure({requested:receiverCapacity,exactComplete:0,knownZero:0,rrTerminated:0,qualifiedApprox:0,partial:0,cpuEncodedUnverified:0,waitDependency:0,waitBudget:receiverCapacity,inCommandContinuation:0,queuedReplay:0,unsupported:0,invalid:0,cancelledStale:0})},"glass-primary");
          return false;
        }
        this.sharedGlass=next;if(old)void old.retire();
      }
      const res=this.ensureSharedPresentation();
      const encoded=this.sharedGlass.encode(input,input.sharedTransport,res.neutralSkyView,res.dummyVmotionOutView);
      this.rasterActivationReceipt=this.sharedGlass.lastRasterActivation;
      if(!encoded)return false;
      const receipt=Object.freeze({buffer:this.sharedGlass.opticalPending,countBuffer:this.sharedGlass.count,commandId:input.command.id,historyCandidate:this.sharedGlass.lastHistoryCandidate,adaptiveCandidate:false,rasterRouteBuffer:this.sharedGlass.lastRasterRouting,rasterActivation:this.sharedGlass.lastRasterActivation});this.opticalPendingReceipt=receipt;
      input.command.onAborted.addOne(()=>{if(this.opticalPendingReceipt===receipt)this.opticalPendingReceipt=null;});
      this.opticalVirtualMotionPopulated=input.opticalVirtualMotionOut!=null;return true;
    }
    if (this.destroyed) {
      return false;
    }
    const maxStorage = this.device.limits.maxStorageBuffersPerShaderStage;
    const lightingTerms = input.transmissionTermsBuffer != null;
    const hasAuthoredRayMaterial=authoredMaterialProfileForOptics(input.shadowOpticsBuffer)!==null;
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
    const minSharcStorage = (withCwbvh ? 2 : 1) + 1 + 4 + (lightingTerms ? 1 : 0)+1+Number(directionalIncident);
    const hasSharcData = withCwbvh && input.sharc != null && maxStorage >= minSharcStorage;
    const classifyEntry = this.ensureClassifyPipeline(lightingTerms, PipelineCompilationPriority.Material);
    const traceEntry = withCwbvh ? this.ensureTracePipeline(PipelineCompilationPriority.Material, withWpo, partial) : null;
    // R1.02: When GI is warming up (input.sharc === null), reuse an already-prepared or in-flight
    // `withSharc = true` pipeline (`1/1/0/1`) with neutral dummy SHaRC bindings and uniform `hasSharc = false`
    // instead of compiling a throwaway `1/1/0/0` (~6.2 s) pipeline that dies the moment GI activates.
    const sharcKey = withCwbvh && maxStorage >= minSharcStorage
      ? this.pipelineKey(true, withFog, lightingTerms, true, withWpo,rgbExtinction,directionalIncident)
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
      entry = this.pipelines.get(this.pipelineKey(withCwbvh, withFog, lightingTerms, false, withWpo,rgbExtinction,directionalIncident));
    }
    if (
      entry === undefined ||
      entry.pipeline === undefined ||
      classifyEntry.pipeline === undefined ||
      (withCwbvh && (traceEntry === null || traceEntry.pipeline === undefined))
    ) {
      void this.prepare(
        { withCwbvh, withFog, lightingTerms, withSharc: useSharcPipeline, withWpo, partial,rgbExtinction,directionalIncident },
        PipelineCompilationPriority.Material
      ).catch(() => undefined);
      return false;
    }

    const res = this.ensureResources();
    if(this.opticalPendingBuffer===null){this.opticalPendingBuffer=this.device.createBuffer({label:"SolidGlass/actual optical pending pixels",size:4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});this.track(this.opticalPendingBuffer,"buffer",4,"actual optical pending pixels");}
    input.command.gpu_encoder.clearBuffer(this.opticalPendingBuffer);
    const traceRec = this.ensureTraceRecordsBuffer(input.command,input.width,input.height,this.glassSources(input),deltaDirection,withCwbvh?input.maxActiveTilesHint:64);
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
        punctualLights: input.punctualLights,
        revertDoubleFog: revert,
        revertOffscreenSky: revert,
        revertSingleLayer: revert,
        prevViewProjection: input.prevViewProjection ?? null,
        hasReflVirtualMotionIn: input.reflectionVirtualMotion != null,
        revertOpticalVmotion: input.revertOpticalVmotion === true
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
      { binding: 16, resource: { buffer: res.envCubeBuf } },
      {binding:17,resource:{buffer:this.opticalPendingBuffer}}
    ];
    const g0 = this.bindGroups.create(this.device, {
      layout: entry.layouts[0]!,
      entries: g0Entries
    });

    const glassGbufView = input.glassGbuf.createView();
    const opaqueDepthView = input.opaqueDepth.createView({ aspect: "depth-only" });
    let traceG0: GPUBindGroup | null = null;
    let traceG1: GPUBindGroup | null = null;
    let traceGlobals: readonly GPUBindGroupEntry[] | null = null;
    let shadowOpts: { readonly optics?: GPUBuffer; readonly smoothNormals: boolean } | null = null;
    let g1: GPUBindGroup | null = null;
    let alphaContinuationToRun: {
      readonly owner: SolidGlassAlphaContinuation;
      readonly materials: ActiveCoverageMaterials;
      readonly feedback: GPUBuffer | undefined;
      readonly waves: number;
    } | null = null;
    if (withCwbvh && traceEntry !== null) {
      shadowOpts = {
        optics: input.shadowOpticsBuffer ?? undefined,
        smoothNormals: !revert
      };
      traceGlobals = [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: glassGbufView },
        { binding: 2, resource: glassDepthView },
        { binding: 3, resource: opaqueDepthView },
        { binding: 4, resource: res.activeTilesView },
        { binding: 5, resource: { buffer: traceRec.buf } },
        { binding: 6, resource: { buffer: res.envCubeBuf } }
      ];
      const coverage = input.coverageMaterials ?? null;
      const geomAttr = input.shadowQuery!.geometryAttributeResources;
      if (coverage !== null && coverage.materials.hasCoverage && geomAttr !== null) {
        const waves = Math.max(0, input.alphaContinuationWaves ?? GI_MAX_MASK_CONTINUATION_STEPS);
        const plan = this.resolveAlphaContinuationPlan(
          traceRec.maxTiles,
          coverage.materials.capacity,
          geomAttr.bankCount,
          input.alphaContinuationTileCapacity,
          waves
        );
        if (plan !== null) {
          void this.ensureAlphaContinuation(plan, geomAttr.bankCount, withWpo, partial);
          const owner = this.alphaContinuation;
          if (
            owner !== null &&
            owner.tileCapacity === plan.tileCapacity &&
            owner.waveCapacity >= waves &&
            owner.bankCount === geomAttr.bankCount &&
            owner.withWpo === withWpo && owner.partial === partial &&
            owner.maxDeferredTiles >= plan.maxDeferredTiles
          ) {
            const feedback = coverage.materials.coverageVirtual
              ? coverage.acquireVtQueryFeedback(input.command)
              : undefined;
            if (!coverage.materials.coverageVirtual || feedback !== undefined) {
              alphaContinuationToRun = { owner, materials: coverage, feedback, waves };
            }
          }
        }
      } else if (input.hasMaskedMaterials !== true && coverage === null && this.alphaContinuation !== null) {
        this.retireAlphaContinuation(false);
      }

      if((hasAuthoredRayMaterial||input.hasMaskedMaterials===true||coverage?.materials.hasCoverage===true)&&alphaContinuationToRun===null)return false;
      if (alphaContinuationToRun === null) {
        traceG1 = input.shadowQuery!.encodeInlineCore8ShadowGroup(input.command, traceEntry.g1Layout, shadowOpts);
        if (traceG1 === null) {
          return false;
        }
        traceG0 = this.bindGroups.create(this.device, {
          layout: traceEntry.g0Layout,
          entries: traceGlobals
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
      if (input.hasMaskedMaterials !== true && this.alphaContinuation !== null) {
        this.retireAlphaContinuation(false);
      }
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
          { binding: 4, resource: input.fog.skyIrradianceLut },
          {binding:5,resource:input.fog.integrated3d},
          ...(rgbExtinction?[{binding:6,resource:input.fog.scatterExtinction3d!},{binding:7,resource:input.fog.integratedTransmittance3d!}]:[]),
          ...(directionalIncident?[{binding:8,resource:{buffer:input.fog.incidentBuffer!}},{binding:9,resource:input.fog.skyViewLut!}]:[])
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

    const slices = planSolidGlassTileSlices(
      input.width,
      input.height,
      Math.min(traceRec.maxTiles, 35840),
      9984
    );

    this.lastAlphaTelemetry = {
      active: false,
      tileCapacity: this.alphaContinuation?.tileCapacity ?? 0,
      maxDeferredTiles: this.alphaContinuation?.maxDeferredTiles ?? 0,
      encodedSlices: 0,
      deferredSlices: 0,
      wavesPerSlice: 0,
      scratchBytes: this.alphaContinuation?.byteLength ?? 0,
      lastDeferredTiles: this.alphaLastDeferredTiles,
      lastOverflowLanes: this.alphaLastOverflowLanes
    };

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

      if (withCwbvh && alphaContinuationToRun !== null && traceGlobals !== null && shadowOpts !== null) {
        const ownerCapacity = Math.max(1, alphaContinuationToRun.owner.tileCapacity);
        const boundedDeferredSlices = Math.ceil(slice.tile8Count / ownerCapacity);
        const requestedDeferredSlices = input.alphaContinuationMaxDeferredSlices ?? boundedDeferredSlices;
        const frameResult = alphaContinuationToRun.owner.encodeFrame(
          input.command,
          input.shadowQuery!,
          alphaContinuationToRun.materials.materials,
          traceGlobals,
          res.indirectArgsBuf,
          slice.tile8Count,
          alphaContinuationToRun.waves,
          shadowOpts,
          alphaContinuationToRun.feedback,
          requestedDeferredSlices,
          (label) => beginNativeComputePass(input.command.gpu_encoder, 386, { label })
        );
        if (frameResult === null) {
          return false;
        }
        // Readback remains telemetry only. Same-frame correctness is already covered by boundedDeferredSlices.
        if (frameResult.deferredStatus !== null && input.alphaContinuationMaxDeferredSlices === undefined) {
          const slots = this.ensureDeferredReadback();
          const readSlot = slots.find((candidate) => !candidate.inFlight);
          if (readSlot !== undefined) {
            readSlot.inFlight = true;
            input.command.copyBufferToBuffer(
              frameResult.deferredStatus.buffer,
              frameResult.deferredStatus.offset,
              readSlot.buffer,
              0,
              16
            );
            const maxRequired = boundedDeferredSlices;
            const slotsRef = slots;
            readSlot.pending = input.command.gpuDone
              .then(async () => {
                if (this.destroyed || this.alphaDeferredReadbackRetired || this.alphaDeferredReadback !== slotsRef) {
                  return;
                }
                await readSlot.buffer.mapAsync(GPUMapMode.READ);
                try {
                  if (this.destroyed || this.alphaDeferredReadbackRetired || this.alphaDeferredReadback !== slotsRef) {
                    return;
                  }
                  const words = new Uint32Array(readSlot.buffer.getMappedRange());
                  const deferredTiles = words[0]!;
                  const overflowLanes = words[1]!;
                  this.alphaLastDeferredTiles = deferredTiles;
                  this.alphaLastOverflowLanes = overflowLanes;
                  if (deferredTiles === 0) {
                    if (this.alphaObservedDeferredSlices > 0) {
                      this.alphaZeroDeferredStreak++;
                      if (this.alphaZeroDeferredStreak >= 4) {
                        this.alphaObservedDeferredSlices = 0;
                        this.alphaZeroDeferredStreak = 0;
                      }
                    }
                  } else {
                    this.alphaZeroDeferredStreak = 0;
                    const needed = Math.ceil(deferredTiles / ownerCapacity);
                    this.alphaObservedDeferredSlices = Math.min(maxRequired, needed);
                  }
                } finally {
                  readSlot.buffer.unmap();
                }
              })
              .catch(() => undefined)
              .finally(() => {
                readSlot.inFlight = false;
              });
          }
        }
        const reportedDeferredSlices = input.alphaContinuationMaxDeferredSlices !== undefined || this.alphaLastDeferredTiles > 0
          ? frameResult.deferredSlices
          : 0;
        this.lastAlphaTelemetry = {
          active: true,
          tileCapacity: alphaContinuationToRun.owner.tileCapacity,
          maxDeferredTiles: alphaContinuationToRun.owner.maxDeferredTiles,
          encodedSlices: 1 + reportedDeferredSlices,
          deferredSlices: reportedDeferredSlices,
          wavesPerSlice: frameResult.wavesPerSlice,
          scratchBytes: alphaContinuationToRun.owner.byteLength,
          lastDeferredTiles: this.alphaLastDeferredTiles,
          lastOverflowLanes: this.alphaLastOverflowLanes
        };
        input.onAlphaContinuationEncoded?.(frameResult, traceRec.buf, res.indirectArgsBuf);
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

    this.opticalVirtualMotionPopulated = input.opticalVirtualMotionOut != null;
    const opticalReceipt=Object.freeze({buffer:this.opticalPendingBuffer!,commandId:input.command.id});
    this.opticalPendingReceipt=opticalReceipt;
    input.command.onAborted.addOne(()=>{if(this.opticalPendingReceipt===opticalReceipt)this.opticalPendingReceipt=null;});
    return true;
  }

  destroy(): void {
    if(this.sharedGlass)void this.sharedGlass.retire();this.sharedGlass=null;
    this.destroyed = true;
    this.releaseResources(true);
    this.classifyPipelines.clear();
    this.envProbePipelineEntry = null;
    this.tracePipelineEntries.clear();
    this.pipelines.clear();
    this.bindGroups.clear();
    this.linearSamplerObj = null;
  }
}
