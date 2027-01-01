import { SSSR_LOBE_BYTES, SSSR_LOBE_COMPUTE_BINDING, SSSR_LOBE_F90_FORMAT,sssrLobeFormat } from "../../shaders/reflections/refl_surface_lobes.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { NATIVE_SURFACE_DEBUG_WORDS } from "../../debug/NativeSurfaceDebug.js";
import {
  PHYSICAL_LIGHTING_DIAGNOSTICS,
  type PhysicalLightingDiagnostic
} from "../environment/PhysicalEnvironmentState.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { worldHotInstanceGeneration } from "../../gpu/GpuFrameInstanceAbi.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import type { SssrResolvedProduct } from "../reflections/HybridReflectionsRuntime.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import { recordNativeFact } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { resolveGpuEncoder } from "../../framegraph/FrameGraph.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import { VIEW_GEOMETRY_CONTROL_OFFSETS } from "../../gpu/ViewGeometryAbi.js";
import { activeGeometryBankCount } from "../../gpu/GeometryProductBytePool.js";
import {
  MICRO_VIS_ATTR_RECORD_BYTES,
  microVisAttrChunkCapacityForExtent,
  microVisAttrInterpolateShader
} from "../../shaders/native/micro_vis_attr.js";
import { NATIVE_EXECUTION_BIN_WORDS, packNativeMicroMaterialRoutes } from "../../shaders/native/native_execution_bins.js";
import type { InlineVbaoParamsInput } from "../../shaders/ao/inline_vbao.js";
import {
  NATIVE_LOCAL_CONTACT_SHADOW_BINDING,
  NATIVE_SURFACE_SETTINGS_BYTES
} from "../../shaders/native/native_surface.js";
import { SURFACE_WEATHER_UNIFORM_BYTES } from "../../shaders/atmosphere/precipitation.js";
import {
  NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
  NATIVE_SURFACE_WEATHER_UNIFORM_BINDING
} from "../../shaders/native/native_surface_weather.js";
import {
  CANOPY_VOLUME_HEADER_WORDS,
  NATIVE_CANOPY_VOLUME_BINDING
} from "../../shaders/foliage/foliage_optics.js";
import { FINAL_PIXEL_LIGHTING_RANGES_BYTES } from "../../gpu/FinalPixelAbi.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { NativeExecutionBins, type NativeMicroDispatchArgs } from "./NativeExecutionBins.js";
import { NativeExecutionTiles, type NativeExecutionTileFrame } from "./NativeExecutionTiles.js";
import { OpaqueDeferredLightingPass, type ClosureWaveConsumer, type HalfResGiSparseReflDispatch, type SunShadowProbeInputs, type OpaqueDeferredWaveSpillContext, type CurrentLocalVisibility } from "../lighting/OpaqueDeferredLightingPass.js";
import {
  OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING,
  planSparseTileClosurePool,
  SPARSE_CLOSURE_CTRL_META_WORDS,
  SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET,
  SPARSE_CLOSURE_POOL_META_BYTES,
  SPARSE_CLOSURE_WAVE_CLEAR_INDIRECT_OFFSET,
  SPARSE_CLOSURE_WAVE_FULL_ROUTE_INDIRECT_OFFSET,
  SPARSE_CLOSURE_WAVE_INDIRECT_BYTES,
  SPARSE_CLOSURE_WAVE_PLAN_INDIRECT_OFFSET,
  SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET,
  sparseClosureCtrlInitWords,
  sparseClosurePoolMetaWords,
  TILE_CLOSURE_PRE_ALLOC_WGSL,
  tileClosurePreAllocConstExtWgsl,
  TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL,
  TILE_CLOSURE_WAVE_PLAN_WGSL,
  TILE_CLOSURE_WAVE_PREPARE_WGSL,
  type SparseTileClosurePoolPlan
} from "../../gpu/SparseTileClosurePoolAbi.js";
import { OPAQUE_DEFERRED_RT3_AUX_FORMAT } from "../../shaders/deferred_surface_read.js";
import {
  OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
  OPAQUE_DEFERRED_FAST_STRIDE_BYTES,
  OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES,
  OPAQUE_DEFERRED_RT0_BINDING,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_BINDING,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_BINDING,
  OPAQUE_DEFERRED_RT2_FORMAT
} from "../../shaders/opaque_deferred_lighting.js";
import {
  createLtcGgxLutData,
  LTC_GGX_LUT_BYTES,
  LTC_GGX_TEX_DIM,
  LTC_GGX_TEX_LAYERS,
  NATIVE_LTC_LUT_BINDING,
  NATIVE_LTC_LUT_SAMPLER_BINDING
} from "../../shaders/ltc_ggx.js";
import { NATIVE_LOCAL_VSM_SAMPLER_BINDING } from "../../shaders/vsm/vsm_local_sampling.js";
import type { GlobalWindBindings } from "../foliage/GlobalWindField.js";
import type {
  OpaqueDeferredLightingDescriptorProfile
} from "../../gpu/AppearanceProgramRegistry.js";

export interface NativeSurfaceGeometry {
  readonly completion: GPUBuffer;
  readonly residentClusters: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly sourceInstances?: GPUBuffer;
  readonly banks: readonly GPUBuffer[];
}

export interface NativeSurfaceRoute {
  readonly programIndex: number;
  readonly bindingSet: number;
  readonly materialEntries: readonly GPUBindGroupEntry[];
  /** Validated dynamic/nonlocal inputs in native program input order; geometry slots are ignored. */
  readonly frameInputs: Float32Array<ArrayBuffer>;
  readonly unlit: boolean;
}

export interface NativeSurfaceFrame {
  readonly diagnostic?: { readonly mode: number; readonly source: number; readonly borders: boolean };
  readonly virtualFeedback?: GPUBuffer;
  readonly width: number;
  readonly height: number;
  readonly generation: number;
  /** Production queue generation is GPU-authored; no CPU control readback. */
  readonly generationSource?: GPUBuffer;
  readonly frameIndex: number;
  /** Selected lobe only; reuses the existing view uniform, not a sidecar. */
  readonly lightingDiagnostic?: PhysicalLightingDiagnostic;
  /** 0..1 screen-AO weight on GI diffuse (settings word 5); 0 or absent = none. */
  readonly giContactOcclusion?: number;
  readonly giWorldCandidate?: boolean;
  readonly giFade?: number;
  readonly cameraPosition: readonly [number, number, number];
  /** GPU radiometry product; COPY_SRC enables a 4-byte GPU copy into frame uniforms. */
  readonly preExposure: GPUBuffer;
  readonly viewMatrix: ArrayLike<number>;
  /** Current jittered GPU camera publication, copied into the Native uniform. */
  readonly camera: GPUBuffer;
  /** Optional FrameGraph-owned final HDR. Surface never destroys a borrowed output. */
  readonly output?: GPUTexture;
  readonly visibility: GPUTexture;
  readonly depth: GPUTexture;
  /** Shared UnifiedDepthPyramid (`rg32float`) for inline 32-bit VBAO in Pass 2B. */
  readonly depthPyramid?: GPUTexture;
  /** Card H/M5 inline 32-bit VBAO parameters consumed by Pass 2B (0 B when AO is off). */
  readonly vbaoParams?: InlineVbaoParamsInput;
  /** Optional Card H2 SunShadowPass RGB transmittance mask (`rgba8unorm`) consumed in Pass 2B. */
  readonly sunShadowMask?: GPUTexture;
  /** True when directional VSM sun shadows are active for this frame. */
  readonly hasActiveSunShadows?: boolean;
  /** Optional provider-owned pre-exposed HDR initialization image. Default is black. */
  readonly background?: GPUTexture;
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  /** Lighting group entries use native_surface.ts bindings 0..11, including real AO and VSM. */
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  /** Unique (programIndex, bindingSet) resources, never one route per material instance. */
  readonly routes: readonly NativeSurfaceRoute[];
  /** Demanded Temporal input. Owned by the Aux owner, not by NativeSurface. */
  readonly reactive?: GPUTexture;
  /** Whether temporal anti-aliasing / reconstruction is active this frame. */
  readonly temporalActive?: boolean;
  /** When true, disables provisional sub-probe GI gap fill (unresolved_gap_sky) so unresolved sub-probe pixels remain zero. */
  readonly disableProvisionalGiGapFill?: boolean;
  /** Texture LOD bias in mips (`log2(s) - 0.25` when converged, `0` under `t2.mip-bias-zero`):
   * materials pick the mip of the output pixel footprint, not the internal one. */
  readonly mipBias?: number;
  /** M6 §2.3 pre-GBuffer de-occlusion safety factor (`r8unorm`, 0=disoccluded -> gradScale=1, 1=converged). */
  readonly mipSafety?: GPUTexture;
  /** Temporal owns production Seed outputs and successful-submit view roles. */
  readonly temporal?: {
    readonly seed: GPUTexture;
    readonly identity: GPUTexture;
    readonly viewBuffer: GPUBuffer;
  };
  /** Global dual-frame wind field bindings consumed only by wind-animated bins. */
  /** When false, skip allocating the Sparse Tile Closure Pool (bind 64 B zero dummy; 0 B pool). Defaults to true. */
  readonly hasDeferredExtended?: boolean;
  readonly hasDeferredEon?: boolean;
  readonly hasDeferredSlab1?: boolean;
  readonly hasDeferredF90Tail?:boolean;
  readonly reflectionF90?:boolean;
  readonly publishReflectionLobes?: boolean;
  /** When false, skip allocating Slab 2 inside the Sparse Closure Pool (0 B Slab 2 when no translucency/fuzz/aniso). */
  readonly hasDeferredSlab2?: boolean;
  readonly hasDeferredThinFilm?: boolean;
  /** When false, specialize Pass 2B without clearcoat BRDF/IBL/reflection VGPRs. Defaults to true. */
  readonly hasDeferredCoat?: boolean;
  /** When false, specialize Pass 2B without subsurface/translucency BRDF/IBL VGPRs. Defaults to true. */
  readonly hasDeferredTranslucency?: boolean;
  /** When false, specialize Pass 2B without folded AmbientFill uniform code (0.00 ms on Bistro/Sponza). */
  readonly hasAmbientFill?: boolean;
  readonly wind?: GlobalWindBindings;
  /** CPU-known flag: false skips Pass 2A local-light dispatch completely (0.00 ms). */
  readonly hasActiveLocalLightWork?: boolean;
  /** CPU-known flag: false selects the zero-VSM Pass 2A pipeline (eliminates dead PCSS VGPR bloat). */
  readonly hasActiveLocalShadows?: boolean;
  /** CPU-known flag: false selects the zero-contact-shadow Pass 2A pipeline. */
  readonly hasActiveLocalContactShadows?: boolean;
  /** CPU-known flag: false omits Point/Spot/Directional BRDF code from Pass 2A. */
  readonly hasActivePunctualLights?: boolean;
  /** CPU-known flag: false omits RectAreaLight LTC code and LUT bindings from Pass 2A. */
  readonly hasActiveRectAreaLights?: boolean;
  /** Optional Scheme 2B indirect micro-tri dispatch args for 0.00 ms auto-skip when micro_written == 0. */
  readonly microDispatch?: NativeMicroDispatchArgs;
  /** When true, 100% of opaque winners were shaded by HW MRT (0 VisBuffer pixels); skip compute-3 shading. */
  readonly skipVisBufferShading?: boolean;
  /** When true, at least one material uses an independent source closure requiring per-frame reflectionLobes clear. */
  readonly hasDeferredIndependent?: boolean;
}

export interface NativeSurfaceDeferredResolveInput {
  readonly lightingEntries?: readonly GPUBindGroupEntry[];
  readonly depthPyramid?: GPUTexture;
  readonly sunShadowMask?: GPUTexture;
  readonly hasActiveSunShadows?: boolean;
  readonly hasActiveLocalLightWork?: boolean;
  readonly hasActiveLocalShadows?: boolean;
  readonly currentLocalVisibility?: CurrentLocalVisibility;
  readonly hasActiveLocalContactShadows?: boolean;
  readonly hasShadowedRectAreaLights?: boolean;
  readonly hasShadowedSpotCoverageRisk?: boolean;
  readonly hasShadowedLocalSources?: boolean;
  readonly hasIndependentSourceClosures?: boolean;
  readonly hasDeferredFractionalF90?: boolean;
  readonly hasAuthoredSourceRadiometry?: boolean;
  readonly authoredSourceShadowsRequired?: boolean;
  readonly independentSourceShadowsRequired?: boolean;
  readonly hasUnshadowedRectAreaLights?: boolean;
  readonly hasPunctualLocalLights?: boolean;
  readonly activeShadowedRectAreaLightCount?: number;
  readonly hasDirectionalLights?: boolean;
  readonly admittedLocalLightCount?: number;
  readonly localLightsOverlapTransparentCasters?: boolean;
  readonly broadUncertainRisk?: import("../gi/GiBroadUncertainRisk.js").GiBroadUncertainRiskResources | null;
  readonly hasMovingInstances?: boolean;
  readonly autoExposureEnabled?: boolean;
  readonly cameraUnjitteredViewProj?: ArrayLike<number>;
  readonly lightRevision?: number;
  readonly lightTopologyRevision?: number;
  readonly restirReset?: boolean;
  readonly frameIndex?: number;
  readonly preExposure?: number;
  readonly temporalSeedView?: GPUBuffer;
  readonly temporalIdentity?: GPUTexture;
  readonly temporalJitter?: readonly [number, number];
  readonly previousDepth?: GPUTexture;
  readonly shadowQuery?: GiSceneQuery | null;
  readonly command?: GPUCommandContext;
  readonly reflectionResolved?: SssrResolvedProduct;
  readonly hasActiveGlobalIllumination?: boolean;
  readonly giOctFiltered?: GPUTexture;
  readonly giProbeGeometry?: GPUBuffer;
  readonly giEnvDiffuse?: GPUTexture;
  readonly giEnvVisibility?: GPUTexture;
  readonly disableProvisionalGiGapFill?: boolean;
  readonly vbaoParams?: InlineVbaoParamsInput;
  readonly inlineAerial?: Readonly<{
    readonly transmittance: GPUTextureView;
    readonly aerialPerspective: GPUTextureView;
  }>;
  readonly inlineFog?: Readonly<{
    readonly fogParams: GPUBuffer;
    readonly fogFrame: GPUBuffer;
    readonly inscatterView: GPUTextureView;
    readonly horizonView: GPUTextureView;
  }>;
}

export interface NativeSurfaceGraphProducts {
  readonly hdr: ResourceId;
  /** Written resource version, suitable for the subsequent Temporal read. */
  readonly reactive?: ResourceId;
  readonly seed?: ResourceId;
  readonly identity?: ResourceId;
}

interface RouteState {
  readonly pipeline: GPUComputePipeline;
  readonly groups: readonly GPUBindGroup[];
  readonly constants: GPUBuffer;
  readonly waveConstants: GPUBuffer;
  waveGroup2?: GPUBindGroup;
  readonly inputs: GPUBuffer;
  readonly unlit: boolean;
  readonly microVisAttr: boolean;
  readonly chunkGroups?: GPUBindGroup[];
  readonly waveMaterialChunkGroups?: GPUBindGroup[];
  readonly waveMaterialChunkFeedback?: ReadonlyArray<Readonly<{ layout: GPUBindGroupLayout; entries: readonly GPUBindGroupEntry[] }>>;
  readonly chunkFeedback?: ReadonlyArray<Readonly<{ layout: GPUBindGroupLayout; entries: readonly GPUBindGroupEntry[] }>>;
  readonly feedback?: { readonly layout: GPUBindGroupLayout; readonly entries: readonly GPUBindGroupEntry[] };
  readonly waveFeedback?: { readonly layout: GPUBindGroupLayout; readonly entries: readonly GPUBindGroupEntry[] };
}

interface MicroVisAttrState {
  readonly pipeline: GPUComputePipeline;
  readonly chunkGroups: readonly GPUBindGroup[];
  readonly waveChunkGroups: readonly GPUBindGroup[];
  readonly chunkCount: number;
  readonly waveQueueSettings: GPUBuffer;
}

export interface DeferredGbufSet {
  readonly rt0: GPUTexture;
  readonly rt1: GPUTexture;
  readonly rt2: GPUTexture;
  readonly rt3Aux: GPUTexture | null;
  readonly closurePool: GPUBuffer | null;
  readonly closurePoolBuffer: GPUBuffer;
  readonly reflectionLobes: GPUTexture | null;
  readonly reflectionLobesFormat:GPUTextureFormat;
  readonly reflectionLobesView: GPUTextureView;
  readonly closureCtrl: GPUBuffer | null;
  readonly closureCtrlBuffer: GPUBuffer;
  readonly closurePoolPlan: SparseTileClosurePoolPlan;
  readonly rt0View: GPUTextureView;
  readonly rt1View: GPUTextureView;
  readonly rt2View: GPUTextureView;
  readonly rt3AuxView: GPUTextureView | null;
  readonly hasMrtStorage: boolean;
  readonly needsReflectionLobesClear: boolean;
}

interface OwnedDeferredGbufSlot {
  readonly width: number;
  readonly height: number;
  readonly hasExtended: boolean;
  readonly hasSlab2: boolean;
  readonly gbuf: DeferredGbufSet;
  lastFrameIndex: number;
}

interface ClosureCapacityObservation {
  readonly gbuf: DeferredGbufSet;
  readonly frameIndex: number;
  readonly slab1Pixels: number;
  readonly slab2Pixels?: number;
  readonly wave0SpilledTiles: number;
}

interface ExtentState {
  readonly geometry: NativeSurfaceGeometry;
  readonly visibility: GPUTexture;
  readonly depth: GPUTexture;
  readonly deferredProfile?: OpaqueDeferredLightingDescriptorProfile;
  readonly deferredGbuf?: DeferredGbufSet;
  readonly deferredLocalDirect?: GPUTexture;
  readonly microVisAttr?: MicroVisAttrState;
  readonly deferredLightingEntries: readonly GPUBindGroupEntry[];
  readonly allocation: ExtentAllocation;
  readonly width: number;
  readonly height: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly bins: NativeExecutionBins;
  readonly hdr: GPUTexture;
  readonly ownsHdr: boolean;
  readonly settings: GPUBuffer;
  readonly shadingView: GPUBuffer;
  readonly preExposure: GPUBuffer;
  readonly camera: GPUBuffer;
  readonly resources: GPUBuffer[];
  readonly generationSource?: GPUBuffer;
  readonly routes: RouteState[];
  readonly identity: readonly unknown[];
  readonly background: GPUTexture | undefined;
  readonly reactive: GPUTexture | undefined;
  /** When false, skip allocating the Sparse Tile Closure Pool (bind 64 B zero dummy). Defaults to true. */
  readonly hasDeferredExtended?: boolean;
  readonly wind?: GlobalWindBindings;
  readonly skipVisBufferShading?: boolean;
}

interface ClosureWavePipelines {
  readonly prepareLayout: GPUBindGroupLayout;
  readonly planLayout: GPUBindGroupLayout;
  readonly preparePipeline: GPUComputePipeline;
  readonly finalizePipeline: GPUComputePipeline;
  readonly clearPipeline: GPUComputePipeline;
  readonly planPipeline: GPUComputePipeline;
  readonly prepareReplayPipeline: GPUComputePipeline;
  readonly requeuePipeline: GPUComputePipeline;
}

/** Storage depends on extent/code, while frame products are late-bound. References
 * include submitted binding snapshots until their actual completion fences. */
interface ExtentAllocation {
  readonly deferredGbuf?: DeferredGbufSet;
  readonly deferredLocalDirect?: GPUTexture;
  readonly microVisAttrBuffer?: GPUBuffer;
  readonly microChunkUniforms?: GPUBuffer;
  readonly microChunkUniformsWave?: GPUBuffer;
  readonly microRouteConstants?: GPUBuffer;
  readonly waveMicroQueueSettings?: GPUBuffer;
  readonly microChunkCapacity: number;
  readonly width: number;
  readonly height: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly borrowedOutput: boolean;
  readonly bins: NativeExecutionBins;
  readonly settings: GPUBuffer;
  readonly shadingView: GPUBuffer;
  readonly resources: GPUBuffer[];
  readonly routeBuffers: ReadonlyArray<Readonly<{ constants: GPUBuffer; waveConstants: GPUBuffer; inputs: GPUBuffer }>>;
  readonly ownedHdr: GPUTexture | null;
  references: number;
}

/**
 * Native opaque production owner. It borrows
 * Geometry/material/Lighting resources, owns HDR/execution scratch and submits
 * nothing. RendererCore owns lifecycle; FrameProgram binds the macro products.
 * Publication readiness/commit is independent; aborting a frame cannot publish
 * a candidate or advance Temporal history. Stable resource identities reuse
 * pipelines, groups and scratch. Resize/rebind retires against the last fence.
 */
export class NativeSurface {
  private readonly bindGroups = new GpuBindGroupCache();
  readonly tiles: NativeExecutionTiles;
  deferredLighting: OpaqueDeferredLightingPass;
  private gbufferEncoded = false;
  private currentFrameIndex = -1;
  private currentLocalVisibility: CurrentLocalVisibility | undefined;
  private currentHasActiveSunShadows = false;
  private currentHasDeferredCoat = true;
  private currentHasDeferredTranslucency = true;
  private currentHasDeferredSlab2OrFilm = true;
  private currentHasDeferredThinFilm = true;
  private currentHasAmbientFill = false;
  private currentHasDebugView = false;
  private currentDepthPyramid: GPUTexture | undefined;
  private currentVbaoParams: InlineVbaoParamsInput | undefined;
  private currentGiWorldCandidate = false;
  private currentGiFade: number | undefined;
  private currentSunShadowMask: GPUTexture | undefined;
  private currentHasActiveLocalLightWork = true;
  private currentHasActiveLocalShadows = true;
  private currentHasActiveLocalContactShadows = true;
  private currentHasActivePunctualLights = true;
  private currentHasActiveRectAreaLights = true;
  private currentMicroDispatch: NativeMicroDispatchArgs | undefined;
  private ownedDeferredGbuf: OwnedDeferredGbufSlot | null = null;
  private retiredDeferredGbufBytes = 0;
  // Optional capacity advisory, never a same-frame product/queue dependency.
  // One 80 B slot and the existing submission fence; no wait in rendering.
  private closureCapacityObservation: ClosureCapacityObservation | null = null;
  private closureCapacityReadback: GPUBuffer | null = null;
  private closureCapacityReadbackBusy = false;
  private closureCapacityReadbackRetiring = false;
  private closureCapacityBoundaryFrame = -1;
  private scheme2bClearedFrameIndex = -1;
  private scheme2bClosureClearedFrameIndex = -1;
  private dummyClosurePool: GPUBuffer | null = null;
  private dummyReflectionLobes: GPUTexture | null = null;
  private dummyReflectionLobesF90:GPUTexture|null=null;
  private reflectionClear: { readonly texture: GPUTexture; readonly encoder: GPUCommandEncoder } | null = null;
  private dummyClosureCtrl: GPUBuffer | null = null;
  private neutralMipSafetyTexture: GPUTexture | null = null;
  private neutralMipSafetyView: GPUTextureView | null = null;
  private closurePreAllocSettings: GPUBuffer | null = null;
  private readonly closurePreAllocWords = new Uint32Array(4);
  private closureWaveIndirect: GPUBuffer | null = null;
  private closurePreAllocPipeline: { readonly pipeline: GPUComputePipeline; readonly layout: GPUBindGroupLayout } | null =
    null;
  private closurePreAllocPromise:
    | Promise<{ readonly pipeline: GPUComputePipeline; readonly layout: GPUBindGroupLayout }>
    | null = null;
  private readonly closurePreAllocConstExtPipelines = new Map<
    boolean,
    {
      readonly preAlloc: GPUComputePipeline;
      readonly waveMaterialize: GPUComputePipeline;
      readonly layout: GPUBindGroupLayout;
    }
  >();
  private readonly closurePreAllocConstExtPromises = new Map<
    boolean,
    Promise<{
      readonly preAlloc: GPUComputePipeline;
      readonly waveMaterialize: GPUComputePipeline;
      readonly layout: GPUBindGroupLayout;
    }>
  >();
  private currentLightingMode = 0;
  private closureWavePipelines: ClosureWavePipelines | null = null;
  private closureWavePromise: Promise<ClosureWavePipelines> | null = null;
  private closureWaveMicroPipelines: {
    readonly layout: GPUBindGroupLayout;
    readonly resetPipeline: GPUComputePipeline;
    readonly countPipeline: GPUComputePipeline;
    readonly finalizePipeline: GPUComputePipeline;
    readonly scatterPipeline: GPUComputePipeline;
  } | null = null;
  private closureWaveMicroPromise:
    | Promise<{
        readonly layout: GPUBindGroupLayout;
        readonly resetPipeline: GPUComputePipeline;
        readonly countPipeline: GPUComputePipeline;
        readonly finalizePipeline: GPUComputePipeline;
        readonly scatterPipeline: GPUComputePipeline;
      }>
    | null = null;
  private readonly microVisPipelines = new Map<
    string,
    { readonly pipeline: GPUComputePipeline; readonly layout: GPUBindGroupLayout }
  >();
  private readonly microVisPipelinePromises = new Map<
    string,
    Promise<{ readonly pipeline: GPUComputePipeline; readonly layout: GPUBindGroupLayout }>
  >();
  get ready(): Promise<void> {
    return this.tiles.ready;
  }
  get solarSampler(): GPUSampler {
    return this.deferredLighting.solarSampler;
  }

  get restirReservoirBytes(): number {
    return this.deferredLighting.restirReservoirBytes;
  }

  get megaLightsV2HistoryBytes(): number {
    return this.deferredLighting.megaLightsV2HistoryBytes;
  }
  get lastDeferredAppliedInlineAerial(): boolean {
    return this.deferredLighting.lastAppliedInlineAerial;
  }
  /** Split Unified MRT `RT2` (`rg32uint`, 8 B/px: mapped normal + flags/geom_oct8/frame_tag) for ContactAO & GI. */
  /** Activation bits actually packed into the current prepared settings upload. */
  /** Ready, matching deferred OFF consumer using the committed material publication. */
  canUseReflectionOffFallback(): boolean { return this.deferredLighting.canUseReflectionOffFallback(); }

  get preparedGiFadeWord(): number {
    return this.preparedState ? this.settingsWords[NATIVE_SURFACE_DEBUG_WORDS.borders]! >>> 16 : 0;
  }

  get preparedDeferredGbuf(): GPUTexture | undefined {
    return this.preparedState?.deferredGbuf?.rt2;
  }
  get preparedDeferredRt2(): GPUTexture | undefined {
    return this.preparedState?.deferredGbuf?.rt2;
  }
  get preparedDeferredMrt(): DeferredGbufSet | undefined {
    return this.preparedState?.deferredGbuf;
  }
  get neutralSurfaceWeatherGpuBuffers(): readonly [GPUBuffer, GPUBuffer] {
    void this.neutralSurfaceWeatherEntries;
    return [this.neutralSurfaceWeatherBuffers![0]!, this.neutralSurfaceWeatherBuffers![1]!];
  }
  get neutralCanopyVolumeGpuBuffer(): GPUBuffer {
    void this.neutralCanopyVolumeEntry;
    return this.neutralCanopyVolumeBuffer!;
  }
  /** Cold helper for deterministic tests/captures: awaits any in-flight lazy deferred Pass 2B/2A PSO compilation. */
  async waitForPendingDeferredPipelines(): Promise<void> {
    await this.deferredLighting.waitForPendingPipelines();
  }
  /** Card G.3: Read-only audit summary of the Sparse Tile Closure Pool (`fullScreenRt3Bytes` is strictly 0). */
  get deferredClosurePoolAuditInfo(): Readonly<{
    readonly fullScreenRt3Bytes: 0;
    readonly enabled: boolean;
    readonly poolAllocatedBytes: number;
    readonly headerBytes: number;
    readonly slab1Cap: number;
    readonly slab2Cap: number;
    readonly closurePool: GPUBuffer | null;
    readonly plan: SparseTileClosurePoolPlan | null;
  }> {
    const gbuf = this.ownedDeferredGbuf?.gbuf ?? this.state?.deferredGbuf ?? this.preparedState?.deferredGbuf ?? null;
    if (gbuf === null) {
      return {
        fullScreenRt3Bytes: 0,
        enabled: false,
        poolAllocatedBytes: 0,
        headerBytes: 0,
        slab1Cap: 0,
        slab2Cap: 0,
        closurePool: null,
        plan: null
      };
    }
    return {
      fullScreenRt3Bytes: 0,
      enabled: gbuf.closurePoolPlan.enabled,
      poolAllocatedBytes: gbuf.closurePoolPlan.totalBytes,
      headerBytes: gbuf.closurePoolPlan.headerBytes,
      slab1Cap: gbuf.closurePoolPlan.slab1Cap,
      slab2Cap: gbuf.closurePoolPlan.slab2Cap,
      closurePool: gbuf.closurePool,
      plan: gbuf.closurePoolPlan
    };
  }
  private allocateClosureStorage(
    plan: SparseTileClosurePoolPlan, maxStorageBytes: number
  ): { closurePool: GPUBuffer | null; closureCtrl: GPUBuffer | null } {
    let closurePool: GPUBuffer | null = null;
    let closureCtrl: GPUBuffer | null = null;
    if (plan.enabled) {
      if (plan.totalBytes > maxStorageBytes || plan.ctrlBytes > maxStorageBytes) {
        throw new RangeError(
          `NativeSurface/SparseTileClosurePool (${plan.totalBytes} B pool, ${plan.ctrlBytes} B ctrl) exceeds device storage limit (${maxStorageBytes} B)`
        );
      }
      closurePool = this.device.createBuffer({
        label: "NativeSurface/SparseTileClosurePool",
        size: plan.totalBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true
      });
      const mapped = new Uint32Array(closurePool.getMappedRange(0, SPARSE_CLOSURE_POOL_META_BYTES));
      mapped.set(sparseClosurePoolMetaWords(plan));
      closurePool.unmap();
      this.track(closurePool, "buffer", plan.totalBytes);

      closureCtrl = this.device.createBuffer({
        label: "NativeSurface/SparseTileClosureCtrl",
        size: plan.ctrlBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true
      });
      const ctrlMapped = new Uint32Array(closureCtrl.getMappedRange(0, SPARSE_CLOSURE_CTRL_META_WORDS * 4));
      ctrlMapped.set(sparseClosureCtrlInitWords(plan));
      closureCtrl.unmap();
      this.track(closureCtrl, "buffer", plan.ctrlBytes);
    }
    return { closurePool, closureCtrl };
  }

  private allocateDeferredGbufSet(
    width: number,
    height: number,
    hasExtended: boolean,
    hasSlab2: boolean,
    publishReflectionLobes: boolean,
    closureProfile: {readonly hasEon: boolean; readonly hasSlab1: boolean; readonly hasF90Tail?:boolean;readonly reflectionF90?:boolean;readonly hasConstExtMrt?:boolean;readonly needsMrtStorage?:boolean;readonly needsReflectionLobesClear?:boolean}
  ): DeferredGbufSet {
    const hasMrtStorage = closureProfile.needsMrtStorage !== false;
    const needsReflectionLobesClear = closureProfile.needsReflectionLobesClear !== false;
    // Drop STORAGE_BINDING on RT0/RT1/RT2 when 100% HW-MRT (skipVisBufferShading): unlocks NVIDIA lossless DCC!
    const mrtUsage =
      (hasMrtStorage ? GPUTextureUsage.STORAGE_BINDING : 0) |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.COPY_SRC;
    const lobeUsage =
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.COPY_SRC;
    const rt0 = this.device.createTexture({
      label: "NativeSurface/SplitMRT RT0 diffuse+occ",
      size: [width, height],
      format: OPAQUE_DEFERRED_RT0_FORMAT,
      usage: mrtUsage
    });
    const rt1 = this.device.createTexture({
      label: "NativeSurface/SplitMRT RT1 f0+rough",
      size: [width, height],
      format: OPAQUE_DEFERRED_RT1_FORMAT,
      usage: mrtUsage
    });
    const rt2 = this.device.createTexture({
      label: "NativeSurface/SplitMRT RT2 normal+flags",
      size: [width, height],
      format: OPAQUE_DEFERRED_RT2_FORMAT,
      usage: mrtUsage
    });
    const rt3Aux =
      closureProfile.hasConstExtMrt === true
        ? this.device.createTexture({
            label: "NativeSurface/SplitMRT RT3_AUX const-ext",
            size: [width, height],
            format: OPAQUE_DEFERRED_RT3_AUX_FORMAT,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
          })
        : null;
    const maxStorageBytes = Math.min(
      Number(this.device.limits.maxBufferSize),
      Number(this.device.limits.maxStorageBufferBindingSize)
    );
    const denseClosure = this.graphics?.diagnosticExperiment.closurePoolDense === true;
    // Capability-gated single-wave closure pool: when a lossless 100%-coverage pool fits comfortably within
    // WebGPU storage-binding limits and VRAM headroom (<= 65% of maxStorageBytes, <= 35% of transient overlap,
    // <= 4% of explicit VRAM budget, not under pressure), allocate maxWaves = 1 directly to eliminate both
    // SparseClosureLocalWaves & SparseClosureWaveSpill indirect barrier loops and all Wave-1+ material replay.
    // Higher resolutions (e.g. 4K > 128 MiB) and constrained devices automatically keep sparse multi-wave spill.
    const tilesX = Math.ceil(width / 8);
    const tilesY = Math.ceil(height / 8);
    const fullPixels = tilesX * tilesY * 64;
    const fullSingleWaveBytes =
      SPARSE_CLOSURE_POOL_META_BYTES +
      tilesX * tilesY * 32 +
      (closureProfile.hasEon ? fullPixels : 0) +
      (closureProfile.hasSlab1
        ? fullPixels * (16 + (hasSlab2 ? 16 : 0) + (closureProfile.hasF90Tail ? 4 : 0))
        : 0);
    const governor = this.graphics?.vram_governor;
    const transientCeiling = governor?.normalTransientOverlapBytes ?? 256 * 1024 * 1024;
    const fullSingleWaveEligible =
      denseClosure ||
      (hasExtended &&
        closureProfile.hasSlab1 &&
        !governor?.underPressure &&
        fullSingleWaveBytes <= Math.floor(maxStorageBytes * 0.65) &&
        fullSingleWaveBytes <= Math.floor(transientCeiling * 0.35) &&
        (governor?.budgetBytes == null || fullSingleWaveBytes <= Math.floor(governor.budgetBytes * 0.04)));
    const plan = planSparseTileClosurePool(width, height, hasExtended, hasSlab2, {
      maxStorageBytes,
      ...closureProfile,
      ...(fullSingleWaveEligible ? { slab1Ratio: 1, slab2Ratio: hasSlab2 ? 1 : 0 } : {})
    });
    const { closurePool, closureCtrl } = this.allocateClosureStorage(plan, maxStorageBytes);
    this.track(rt0, "texture", width * height * 4);
    this.track(rt1, "texture", width * height * 4);
    this.track(rt2, "texture", width * height * 8);
    if (rt3Aux !== null) {
      this.track(rt3Aux, "texture", width * height * 4);
    }
    const reflectionLobesFormat=sssrLobeFormat(closureProfile.reflectionF90===true);
    const reflectionLobes = publishReflectionLobes
      ? this.device.createTexture({
          label: "NativeSurface/frame reflection lobes",
          size: [Math.max(2, width), height],
          format: reflectionLobesFormat,
          usage: lobeUsage
        })
      : null;
    if (reflectionLobes !== null) {
      this.track(reflectionLobes, "texture", reflectionLobes.width * height * SSSR_LOBE_BYTES*(closureProfile.reflectionF90===true?2:1));
    } else {
      if(closureProfile.reflectionF90===true)this.dummyReflectionLobesF90??=this.device.createTexture({
        label:"NativeSurface/disabled exact F90 reflection lobes",size:[1,1],format:SSSR_LOBE_F90_FORMAT,
        usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING,
      });
      else this.dummyReflectionLobes ??= this.device.createTexture({
        label: "NativeSurface/disabled reflection lobes",
        size: [1, 1],
        format: sssrLobeFormat(false),
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
    }
    const closurePoolBuffer = closurePool ?? this.obtainDummyClosurePoolBuffer();
    const closureCtrlBuffer = closureCtrl ?? this.obtainDummyClosureCtrlBuffer();
    return {
      rt0,
      rt1,
      rt2,
      rt3Aux,
      closurePool,
      closurePoolBuffer,
      reflectionLobes,
      reflectionLobesFormat,
      reflectionLobesView: createNativeTextureView(reflectionLobes ?? (closureProfile.reflectionF90===true?this.dummyReflectionLobesF90!:this.dummyReflectionLobes!)),
      closureCtrl,
      closureCtrlBuffer,
      closurePoolPlan: plan,
      rt0View: createNativeTextureView(rt0),
      rt1View: createNativeTextureView(rt1),
      rt2View: createNativeTextureView(rt2),
      rt3AuxView: rt3Aux !== null ? createNativeTextureView(rt3Aux) : null,
      hasMrtStorage,
      needsReflectionLobesClear
    };
  }
  private releaseDeferredGbufSet(gbuf: DeferredGbufSet): void {
    this.releaseResource(gbuf.rt0);
    this.releaseResource(gbuf.rt1);
    this.releaseResource(gbuf.rt2);
    if (gbuf.rt3Aux !== null) {
      this.releaseResource(gbuf.rt3Aux);
    }
    if (gbuf.reflectionLobes !== null) {
      this.releaseResource(gbuf.reflectionLobes);
    }
    if (gbuf.closurePool !== null) {
      this.releaseResource(gbuf.closurePool);
    }
    if (gbuf.closureCtrl !== null) {
      this.releaseResource(gbuf.closureCtrl);
    }
  }
  private deferredGbufBytes(gbuf: DeferredGbufSet): number {
    const { width, height } = gbuf.rt2;
    return width * height * (OPAQUE_DEFERRED_FAST_STRIDE_BYTES + (gbuf.rt3Aux !== null ? 4 : 0)) +
      gbuf.closurePoolPlan.totalBytes + gbuf.closurePoolPlan.ctrlBytes +
      (gbuf.reflectionLobes?.width ?? 0) * height * SSSR_LOBE_BYTES*(gbuf.reflectionLobesFormat===SSSR_LOBE_F90_FORMAT?2:1);
  }
  private retireOwnedDeferredGbuf(): void {
    if (this.ownedDeferredGbuf === null) {
      return;
    }
    const stale = this.ownedDeferredGbuf;
    this.ownedDeferredGbuf = null;
    this.closureCapacityObservation = null;
    this.closureCapacityBoundaryFrame = -1;
    this.retireClosureCapacityReadback();
    const bytes = this.deferredGbufBytes(stale.gbuf);
    this.retiredDeferredGbufBytes += bytes;
    const resources: (GPUTexture | GPUBuffer)[] = [stale.gbuf.rt0, stale.gbuf.rt1, stale.gbuf.rt2];
    if (stale.gbuf.rt3Aux !== null) {
      resources.push(stale.gbuf.rt3Aux);
    }
    if (stale.gbuf.reflectionLobes !== null) {
      resources.push(stale.gbuf.reflectionLobes);
    }
    if (stale.gbuf.closurePool !== null) {
      resources.push(stale.gbuf.closurePool);
    }
    if (stale.gbuf.closureCtrl !== null) {
      resources.push(stale.gbuf.closureCtrl);
    }
    for (const res of resources) {
      const handle = this.accountingHandles.get(res);
      if (handle) {
        this.graphics?.resource_accounting.setRetired(handle, true);
      }
    }
    const releaseStale = () => {
      this.retiredDeferredGbufBytes = Math.max(0, this.retiredDeferredGbufBytes - bytes);
      this.releaseDeferredGbufSet(stale.gbuf);
    };
    void this.lastCompletion.then(releaseStale, releaseStale);
  }
  /**
   * Ensure the single persistent Split Unified MRT target set matches `(width, height, hasExtended, hasSlab2)`.
   * Decoupled from `ExtentAllocation` so mid-frame publication/route rebuilds NEVER orphan the
   * GBuffer that Visibility/Scheme 2B already rasterized into on the same frame.
   */
  private ensureOwnedDeferredGbuf(
    width: number,
    height: number,
    hasExtended: boolean,
    hasSlab2 = true,
    publishReflectionLobes = false,
    closureProfile: {readonly hasEon: boolean; readonly hasSlab1: boolean; readonly hasF90Tail?:boolean;readonly reflectionF90?:boolean;readonly hasConstExtMrt?:boolean;readonly needsMrtStorage?:boolean;readonly needsReflectionLobesClear?:boolean} = {hasEon:true,hasSlab1:true}
  ): OwnedDeferredGbufSlot {
    const effSlab2 = hasExtended && closureProfile.hasSlab1 && hasSlab2;
    const earlyLobes = hasExtended && publishReflectionLobes;
    const wantMrtStorage = closureProfile.needsMrtStorage !== false;
    const wantLobesClear = closureProfile.needsReflectionLobesClear !== false;
    if (
      this.ownedDeferredGbuf !== null &&
      this.ownedDeferredGbuf.width === width &&
      this.ownedDeferredGbuf.height === height &&
      this.ownedDeferredGbuf.hasExtended === hasExtended &&
      this.ownedDeferredGbuf.hasSlab2 === effSlab2 &&
      this.ownedDeferredGbuf.gbuf.hasMrtStorage === wantMrtStorage &&
      this.ownedDeferredGbuf.gbuf.needsReflectionLobesClear === wantLobesClear &&
      (this.ownedDeferredGbuf.gbuf.closurePoolPlan.eonBytes > 0) === (hasExtended && closureProfile.hasEon) &&
      (this.ownedDeferredGbuf.gbuf.closurePoolPlan.slab1Cap > 0) === (hasExtended && closureProfile.hasSlab1) &&
      (this.ownedDeferredGbuf.gbuf.closurePoolPlan.f90TailWordBase>0)===(hasExtended&&closureProfile.hasF90Tail===true)&&
      this.ownedDeferredGbuf.gbuf.reflectionLobesFormat===sssrLobeFormat(closureProfile.reflectionF90===true)&&
      (this.ownedDeferredGbuf.gbuf.reflectionLobes !== null) === earlyLobes &&
      (this.ownedDeferredGbuf.gbuf.rt3Aux !== null) === (closureProfile.hasConstExtMrt === true)
    ) {
      return this.ownedDeferredGbuf;
    }
    this.retireOwnedDeferredGbuf();
    const gbuf = this.allocateDeferredGbufSet(width, height, hasExtended, effSlab2, earlyLobes, closureProfile);
    this.ownedDeferredGbuf = { width, height, hasExtended, hasSlab2: effSlab2, gbuf, lastFrameIndex: -1 };
    return this.ownedDeferredGbuf;
  }
  private retireClosureCapacityReadback(): void {
    const buffer = this.closureCapacityReadback;
    if (buffer === null) return;
    if (this.closureCapacityReadbackBusy) {
      this.closureCapacityReadbackRetiring = true;
      return;
    }
    this.closureCapacityReadback = null;
    this.closureCapacityReadbackRetiring = false;
    this.releaseResource(buffer);
  }

  /** Whole Slab1 demand from a completed actual wave, not a predicted material
   * name/coverage. Adapt only on explicitly budgeted devices; unknown budget or
   * pressure retains the mathematically bounded existing sparse replay. */
  private maybeGrowObservedClosurePool(slot: OwnedDeferredGbufSlot, frameIndex: number): OwnedDeferredGbufSlot {
    const observation = this.closureCapacityObservation;
    const previous = slot.gbuf.closurePoolPlan;
    const graphics = this.graphics;
    const governor = graphics?.vram_governor;
    if (
      !observation ||
      observation.gbuf !== slot.gbuf ||
      observation.frameIndex >= frameIndex ||
      !graphics ||
      !governor ||
      governor.underPressure ||
      previous.slab1Cap === 0 ||
      observation.wave0SpilledTiles === 0
    ) {
      return slot;
    }
    const maxStorageBytes = Math.min(
      Number(this.device.limits.maxBufferSize),
      Number(this.device.limits.maxStorageBufferBindingSize)
    );
    const hasSlab2 = previous.slab2Cap > 0;
    const maxPixels = slot.width * slot.height;
    const addHeadroom = (px: number) =>
      maxPixels >= 262144 ? Math.min(maxPixels, Math.ceil(px * 1.18) + 4096) : px;
    const obsS1 = addHeadroom(observation.slab1Pixels);
    const obsS2 = Math.min(obsS1, addHeadroom(observation.slab2Pixels ?? 0));
    const snapFullS1 =
      maxPixels >= 262144 &&
      obsS1 >= Math.floor(maxPixels * 0.45) &&
      (!hasSlab2 || (maxPixels + obsS2) * 16 <= maxStorageBytes * 0.5)
        ? maxPixels
        : obsS1;
    const next = planSparseTileClosurePool(slot.width, slot.height, true, hasSlab2, {
      maxStorageBytes,
      hasEon: previous.eonBytes > 0,
      hasSlab1: true,
      hasF90Tail: previous.f90TailWordBase > 0,
      ...(hasSlab2
        ? { observedDualSlabPixels: [snapFullS1, obsS2] as const }
        : { observedSingleSlabPixels: snapFullS1 })
    });
    this.closureCapacityObservation = null;
    if (
      !next.fullSlab1Wave0 ||
      (previous.fullSlab1Wave0 &&
        next.slab1Cap <= previous.slab1Cap &&
        next.slab2Cap <= previous.slab2Cap) ||
      next.slab1Cap < previous.slab1Cap ||
      next.slab2Cap < previous.slab2Cap
    ) {
      return slot;
    }

    // replaceOwnedClosureStorage swaps ONLY closurePool + closureCtrl (zero duplicate RT0..RT2 / HDR / localDirect).
    const oldAllocation = this.state?.allocation;
    if (!oldAllocation || oldAllocation.deferredGbuf !== slot.gbuf) return slot;
    const newOverlap = next.totalBytes + next.ctrlBytes;
    if (newOverlap > governor.normalTransientOverlapBytes) {
      return slot;
    }
    if (governor.budgetBytes !== null && governor.softWatermarkBytes !== null) {
      const ceiling = Math.min(governor.budgetBytes, governor.softWatermarkBytes);
      if (graphics.resource_accounting.totalBytes + newOverlap > ceiling) {
        return slot;
      }
    }

    return this.replaceOwnedClosureStorage(slot, next, maxStorageBytes);
  }

  private replaceOwnedClosureStorage(
    slot: OwnedDeferredGbufSlot, next: SparseTileClosurePoolPlan, maxStorageBytes: number
  ): OwnedDeferredGbufSlot {
    const previous = slot.gbuf.closurePoolPlan;
    const graphics = this.graphics;
    const old = slot.gbuf;
    const { closurePool, closureCtrl } = this.allocateClosureStorage(next, maxStorageBytes);
    if (closurePool === null || closureCtrl === null) throw new Error("adaptive Slab1 plan missing actual storage");
    const gbuf: DeferredGbufSet = {
      ...old, closurePool, closureCtrl, closurePoolBuffer: closurePool, closureCtrlBuffer: closureCtrl,
      closurePoolPlan: next
    };
    const replacement = { ...slot, gbuf };
    this.ownedDeferredGbuf = replacement;
    this.bindGroups.clear();

    const staleBuffers = [old.closurePool, old.closureCtrl].filter((buffer): buffer is GPUBuffer => buffer !== null);
    const staleBytes = previous.totalBytes + previous.ctrlBytes;
    this.retiredDeferredGbufBytes += staleBytes;
    for (const resource of staleBuffers) {
      const handle = this.accountingHandles.get(resource);
      if (handle) graphics?.resource_accounting.setRetired(handle, true);
    }
    const release = () => {
      this.retiredDeferredGbufBytes = Math.max(0, this.retiredDeferredGbufBytes - staleBytes);
      staleBuffers.forEach(resource => this.releaseResource(resource));
    };
    void this.lastCompletion.then(release, release);
    return replacement;
  }

  /** Pre-acquire the Split Unified MRT target set before Visibility/Scheme 2B runs; shared directly with `createState`. */
  acquireDeferredMrt(
    width: number,
    height: number,
    hasExtended: boolean,
    frameIndex: number,
    hasSlab2 = true,
    publishReflectionLobes = false,
    closureProfile: {readonly hasEon: boolean; readonly hasSlab1: boolean; readonly hasF90Tail?:boolean;readonly reflectionF90?:boolean;readonly hasConstExtMrt?:boolean;readonly needsMrtStorage?:boolean;readonly needsReflectionLobesClear?:boolean} = {hasEon:true,hasSlab1:true}
  ): { readonly mrt: DeferredGbufSet; readonly needsRt2Clear: boolean } {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot acquire Split MRT after teardown");
    }
    let slot = this.ensureOwnedDeferredGbuf(width, height, hasExtended, hasSlab2, publishReflectionLobes, closureProfile);
    // Only the first pre-acquisition of the actual frame can replace the pool.
    // createState and subsequent MRT consumers must retain this exact identity.
    if (this.closureCapacityBoundaryFrame !== frameIndex) {
      this.closureCapacityBoundaryFrame = frameIndex;
      slot = this.maybeGrowObservedClosurePool(slot, frameIndex);
    }
    const last = slot.lastFrameIndex;
    const needsRt2Clear = last < 0 || frameIndex <= last || (frameIndex >>> 7) !== (last >>> 7);
    return { mrt: slot.gbuf, needsRt2Clear };
  }
  initializeReflectionLobes(encoder: GPUCommandEncoder, gbuf: DeferredGbufSet): void {
    const texture = gbuf.reflectionLobes;
    if (
      texture === null ||
      !gbuf.needsReflectionLobesClear ||
      (this.reflectionClear?.texture === texture && this.reflectionClear.encoder === encoder)
    ) {
      return;
    }
    const clear = beginNativeRenderPass(encoder, 192, {
      label: "NativeSurface/clear frame reflection lobes",
      colorAttachments: [{
        view: gbuf.reflectionLobesView,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 0 }
      }]
    });
    clear.end();
    this.reflectionClear = { texture, encoder };
  }

  markDeferredRt2ClearedByScheme2B(frameIndex: number): void {
    this.scheme2bClearedFrameIndex = frameIndex;
  }
  markDeferredClosureClearedByScheme2B(frameIndex: number): void {
    this.scheme2bClosureClearedFrameIndex = frameIndex;
  }
  private obtainClosurePreAllocSettingsBuffer(): GPUBuffer {
    if (this.closurePreAllocSettings === null) {
      this.closurePreAllocSettings = this.device.createBuffer({
        label: "NativeSurface/TileClosurePreAlloc settings",
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }
    return this.closurePreAllocSettings;
  }
  private obtainClosureWaveIndirectBuffer(): GPUBuffer {
    if (this.closureWaveIndirect === null) {
      this.closureWaveIndirect = this.device.createBuffer({
        label: "NativeSurface/SparseClosureWaveSpill indirect",
        size: SPARSE_CLOSURE_WAVE_INDIRECT_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      });
    }
    return this.closureWaveIndirect;
  }
  private obtainDummyClosurePoolBuffer(): GPUBuffer {
    if (this.dummyClosurePool === null) {
      // Zero-initialized 64 B dummy (`tiles_x == 0u`): guarantees 0 B extended closure allocation when absent.
      this.dummyClosurePool = this.device.createBuffer({
        label: "NativeSurface/dummy SparseTileClosurePool",
        size: SPARSE_CLOSURE_POOL_META_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
    }
    return this.dummyClosurePool;
  }
  private obtainDummyClosureCtrlBuffer(): GPUBuffer {
    if (this.dummyClosureCtrl === null) {
      this.dummyClosureCtrl = this.device.createBuffer({
        label: "NativeSurface/dummy SparseTileClosureCtrl",
        size: SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
    }
    return this.dummyClosureCtrl;
  }
  private prepareClosurePreAllocPipeline(): Promise<{
    readonly pipeline: GPUComputePipeline;
    readonly layout: GPUBindGroupLayout;
  }> {
    if (this.closurePreAllocPipeline !== null) {
      return Promise.resolve(this.closurePreAllocPipeline);
    }
    if (this.closurePreAllocPromise !== null) {
      return this.closurePreAllocPromise;
    }
    const layoutDesc: GPUBindGroupLayoutDescriptor = {
      label: "NativeSurface/TileClosurePreAlloc layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    };
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const capturedScope = queue.captureScope();
    const promise = (async () => {
      if (this.graphics !== undefined) {
        const layout = this.graphics.pipeline_layouts.obtainBindGroupLayout(layoutDesc);
        const pipeline = await queue.withScope(
          { ...(capturedScope ?? {}), caller: "NativeSurface" },
          () =>
            this.graphics!.compute_pipelines.prepare({
              label: "NativeSurface/pre_alloc_extended_tiles",
              layout: { bindGroupLayouts: [layoutDesc] },
              compute: { module: { code: TILE_CLOSURE_PRE_ALLOC_WGSL }, entryPoint: "pre_alloc_extended_tiles" }
            })
        );
        this.closurePreAllocPipeline = { pipeline, layout };
        return this.closurePreAllocPipeline;
      }
      const layout = this.device.createBindGroupLayout(layoutDesc);
      const module = this.device.createShaderModule({
        label: "NativeSurface/TileClosurePreAlloc",
        code: TILE_CLOSURE_PRE_ALLOC_WGSL
      });
      const pipeline = await queue.run(
        () =>
          this.device.createComputePipelineAsync({
            label: "NativeSurface/pre_alloc_extended_tiles",
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module, entryPoint: "pre_alloc_extended_tiles" }
          }),
        { ...(capturedScope ?? {}), label: "NativeSurface/pre_alloc_extended_tiles", caller: "NativeSurface" }
      );
      this.closurePreAllocPipeline = { pipeline, layout };
      return this.closurePreAllocPipeline;
    })();
    this.closurePreAllocPromise = promise;
    void promise.catch(() => {
      this.closurePreAllocPromise = null;
    });
    return promise;
  }
  private prepareClosurePreAllocConstExtPipeline(exactF90: boolean): Promise<{
    readonly preAlloc: GPUComputePipeline;
    readonly waveMaterialize: GPUComputePipeline;
    readonly layout: GPUBindGroupLayout;
  }> {
    const cached = this.closurePreAllocConstExtPipelines.get(exactF90);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
    const inflight = this.closurePreAllocConstExtPromises.get(exactF90);
    if (inflight !== undefined) {
      return inflight;
    }
    const layoutDesc: GPUBindGroupLayoutDescriptor = {
      label: `NativeSurface/TileClosurePreAllocConstExt layout${exactF90 ? " (f90)" : ""}`,
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: sssrLobeFormat(exactF90), access: "write-only" } }
      ]
    };
    const code = tileClosurePreAllocConstExtWgsl(exactF90);
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const capturedScope = queue.captureScope();
    const promise = (async () => {
      if (this.graphics !== undefined) {
        const layout = this.graphics.pipeline_layouts.obtainBindGroupLayout(layoutDesc);
        const [preAlloc, waveMaterialize] = await queue.withScope(
          { ...(capturedScope ?? {}), caller: "NativeSurface" },
          () =>
            Promise.all([
              this.graphics!.compute_pipelines.prepare({
                label: `NativeSurface/pre_alloc_const_ext_tiles${exactF90 ? "/f90" : ""}`,
                layout: { bindGroupLayouts: [layoutDesc] },
                compute: { module: { code }, entryPoint: "pre_alloc_extended_tiles" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: `NativeSurface/materialize_const_ext_wave${exactF90 ? "/f90" : ""}`,
                layout: { bindGroupLayouts: [layoutDesc] },
                compute: { module: { code }, entryPoint: "materialize_const_ext_wave" }
              })
            ])
        );
        const entry = { preAlloc, waveMaterialize, layout };
        this.closurePreAllocConstExtPipelines.set(exactF90, entry);
        return entry;
      }
      const layout = this.device.createBindGroupLayout(layoutDesc);
      const module = this.device.createShaderModule({
        label: "NativeSurface/TileClosurePreAllocConstExt",
        code
      });
      const pipelineLayout = this.device.createPipelineLayout({ bindGroupLayouts: [layout] });
      const [preAlloc, waveMaterialize] = await Promise.all([
        queue.run(
          () =>
            this.device.createComputePipelineAsync({
              label: "NativeSurface/pre_alloc_const_ext_tiles",
              layout: pipelineLayout,
              compute: { module, entryPoint: "pre_alloc_extended_tiles" }
            }),
          { ...(capturedScope ?? {}), label: "NativeSurface/pre_alloc_const_ext_tiles", caller: "NativeSurface" }
        ),
        queue.run(
          () =>
            this.device.createComputePipelineAsync({
              label: "NativeSurface/materialize_const_ext_wave",
              layout: pipelineLayout,
              compute: { module, entryPoint: "materialize_const_ext_wave" }
            }),
          { ...(capturedScope ?? {}), label: "NativeSurface/materialize_const_ext_wave", caller: "NativeSurface" }
        )
      ]);
      const entry = { preAlloc, waveMaterialize, layout };
      this.closurePreAllocConstExtPipelines.set(exactF90, entry);
      return entry;
    })();
    this.closurePreAllocConstExtPromises.set(exactF90, promise);
    void promise.catch(() => {
      this.closurePreAllocConstExtPromises.delete(exactF90);
    });
    return promise;
  }
  private prepareClosureWavePipelines(): Promise<ClosureWavePipelines> {
    if (this.closureWavePipelines !== null) {
      return Promise.resolve(this.closureWavePipelines);
    }
    if (this.closureWavePromise !== null) {
      return this.closureWavePromise;
    }
    const prepareLayoutDesc: GPUBindGroupLayoutDescriptor = {
      label: "NativeSurface/TileClosureWavePrepare layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    };
    const planLayoutDesc: GPUBindGroupLayoutDescriptor = {
      label: "NativeSurface/TileClosureWavePlan layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    };
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const capturedScope = queue.captureScope();
    const promise = (async () => {
      if (this.graphics !== undefined) {
        const prepareLayout = this.graphics.pipeline_layouts.obtainBindGroupLayout(prepareLayoutDesc);
        const planLayout = this.graphics.pipeline_layouts.obtainBindGroupLayout(planLayoutDesc);
        const [preparePipeline, finalizePipeline, clearPipeline, planPipeline, prepareReplayPipeline, requeuePipeline] = await queue.withScope(
          { ...(capturedScope ?? {}), caller: "NativeSurface" },
          () =>
            Promise.all([
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/prepare_wave_clear_indirect",
                layout: { bindGroupLayouts: [prepareLayoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_PREPARE_WGSL }, entryPoint: "prepare_wave_clear_indirect" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/finalize_wave_tile_indirect",
                layout: { bindGroupLayouts: [prepareLayoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_PREPARE_WGSL }, entryPoint: "finalize_wave_tile_indirect" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/clear_prev_wave_headers",
                layout: { bindGroupLayouts: [planLayoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_PLAN_WGSL }, entryPoint: "clear_prev_wave_headers" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/plan_spill_wave",
                layout: { bindGroupLayouts: [planLayoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_PLAN_WGSL }, entryPoint: "plan_spill_wave" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/prepare_wave_replay",
                layout: { bindGroupLayouts: [prepareLayoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_PREPARE_WGSL }, entryPoint: "prepare_wave_replay" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/requeue_wave_tiles",
                layout: { bindGroupLayouts: [planLayoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_PLAN_WGSL }, entryPoint: "requeue_wave_tiles" }
              })
            ])
        );
        this.closureWavePipelines = {
          prepareLayout,
          planLayout,
          preparePipeline,
          finalizePipeline,
          clearPipeline,
          planPipeline,
          prepareReplayPipeline,
          requeuePipeline
        };
        return this.closureWavePipelines;
      }
      const prepareLayout = this.device.createBindGroupLayout(prepareLayoutDesc);
      const planLayout = this.device.createBindGroupLayout(planLayoutDesc);
      const prepareMod = this.device.createShaderModule({
        label: "NativeSurface/TileClosureWavePrepare",
        code: TILE_CLOSURE_WAVE_PREPARE_WGSL
      });
      const planMod = this.device.createShaderModule({
        label: "NativeSurface/TileClosureWavePlan",
        code: TILE_CLOSURE_WAVE_PLAN_WGSL
      });
      const preparePl = this.device.createPipelineLayout({ bindGroupLayouts: [prepareLayout] });
      const planPl = this.device.createPipelineLayout({ bindGroupLayouts: [planLayout] });
      const [preparePipeline, finalizePipeline, clearPipeline, planPipeline, prepareReplayPipeline, requeuePipeline] = await Promise.all([
        queue.run(
          () =>
            this.device.createComputePipelineAsync({
              label: "NativeSurface/prepare_wave_clear_indirect",
              layout: preparePl,
              compute: { module: prepareMod, entryPoint: "prepare_wave_clear_indirect" }
            }),
          { ...(capturedScope ?? {}), label: "NativeSurface/prepare_wave_clear_indirect", caller: "NativeSurface" }
        ),
        queue.run(
          () =>
            this.device.createComputePipelineAsync({
              label: "NativeSurface/finalize_wave_tile_indirect",
              layout: preparePl,
              compute: { module: prepareMod, entryPoint: "finalize_wave_tile_indirect" }
            }),
          { ...(capturedScope ?? {}), label: "NativeSurface/finalize_wave_tile_indirect", caller: "NativeSurface" }
        ),
        queue.run(
          () =>
            this.device.createComputePipelineAsync({
              label: "NativeSurface/clear_prev_wave_headers",
              layout: planPl,
              compute: { module: planMod, entryPoint: "clear_prev_wave_headers" }
            }),
          { ...(capturedScope ?? {}), label: "NativeSurface/clear_prev_wave_headers", caller: "NativeSurface" }
        ),
        queue.run(
          () =>
            this.device.createComputePipelineAsync({
              label: "NativeSurface/plan_spill_wave",
              layout: planPl,
              compute: { module: planMod, entryPoint: "plan_spill_wave" }
            }),
          { ...(capturedScope ?? {}), label: "NativeSurface/plan_spill_wave", caller: "NativeSurface" }
        ),
        queue.run(
          () => this.device.createComputePipelineAsync({
            label: "NativeSurface/prepare_wave_replay",
            layout: preparePl,
            compute: { module: prepareMod, entryPoint: "prepare_wave_replay" }
          }),
          { ...(capturedScope ?? {}), label: "NativeSurface/prepare_wave_replay", caller: "NativeSurface" }
        ),
        queue.run(
          () => this.device.createComputePipelineAsync({
            label: "NativeSurface/requeue_wave_tiles",
            layout: planPl,
            compute: { module: planMod, entryPoint: "requeue_wave_tiles" }
          }),
          { ...(capturedScope ?? {}), label: "NativeSurface/requeue_wave_tiles", caller: "NativeSurface" }
        )
      ]);
      this.closureWavePipelines = {
        prepareLayout,
        planLayout,
        preparePipeline,
        finalizePipeline,
        clearPipeline,
        planPipeline,
        prepareReplayPipeline,
        requeuePipeline
      };
      return this.closureWavePipelines;
    })();
    this.closureWavePromise = promise;
    void promise.catch(() => {
      this.closureWavePromise = null;
    });
    return promise;
  }
  private prepareClosureWaveMicroPipelines(): Promise<{
    readonly layout: GPUBindGroupLayout;
    readonly resetPipeline: GPUComputePipeline;
    readonly countPipeline: GPUComputePipeline;
    readonly finalizePipeline: GPUComputePipeline;
    readonly scatterPipeline: GPUComputePipeline;
  }> {
    if (this.closureWaveMicroPipelines !== null) {
      return Promise.resolve(this.closureWaveMicroPipelines);
    }
    if (this.closureWaveMicroPromise !== null) {
      return this.closureWaveMicroPromise;
    }
    const layoutDesc: GPUBindGroupLayoutDescriptor = {
      label: "NativeSurface/TileClosureWaveMicroQueue layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    };
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const capturedScope = queue.captureScope();
    const promise = (async () => {
      if (this.graphics !== undefined) {
        const layout = this.graphics.pipeline_layouts.obtainBindGroupLayout(layoutDesc);
        const [resetPipeline, countPipeline, finalizePipeline, scatterPipeline] = await queue.withScope(
          { ...(capturedScope ?? {}), caller: "NativeSurface" },
          () =>
            Promise.all([
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/wave_micro_reset",
                layout: { bindGroupLayouts: [layoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL }, entryPoint: "wave_micro_reset" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/wave_micro_count",
                layout: { bindGroupLayouts: [layoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL }, entryPoint: "wave_micro_count" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/wave_micro_finalize",
                layout: { bindGroupLayouts: [layoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL }, entryPoint: "wave_micro_finalize" }
              }),
              this.graphics!.compute_pipelines.prepare({
                label: "NativeSurface/wave_micro_scatter",
                layout: { bindGroupLayouts: [layoutDesc] },
                compute: { module: { code: TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL }, entryPoint: "wave_micro_scatter" }
              })
            ])
        );
        this.closureWaveMicroPipelines = { layout, resetPipeline, countPipeline, finalizePipeline, scatterPipeline };
        return this.closureWaveMicroPipelines;
      }
      const layout = this.device.createBindGroupLayout(layoutDesc);
      const mod = this.device.createShaderModule({
        label: "NativeSurface/TileClosureWaveMicroQueue",
        code: TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL
      });
      const pl = this.device.createPipelineLayout({ bindGroupLayouts: [layout] });
      const [resetPipeline, countPipeline, finalizePipeline, scatterPipeline] = await Promise.all([
        queue.run(
          () => this.device.createComputePipelineAsync({ label: "NativeSurface/wave_micro_reset", layout: pl, compute: { module: mod, entryPoint: "wave_micro_reset" } }),
          { ...(capturedScope ?? {}), label: "NativeSurface/wave_micro_reset", caller: "NativeSurface" }
        ),
        queue.run(
          () => this.device.createComputePipelineAsync({ label: "NativeSurface/wave_micro_count", layout: pl, compute: { module: mod, entryPoint: "wave_micro_count" } }),
          { ...(capturedScope ?? {}), label: "NativeSurface/wave_micro_count", caller: "NativeSurface" }
        ),
        queue.run(
          () => this.device.createComputePipelineAsync({ label: "NativeSurface/wave_micro_finalize", layout: pl, compute: { module: mod, entryPoint: "wave_micro_finalize" } }),
          { ...(capturedScope ?? {}), label: "NativeSurface/wave_micro_finalize", caller: "NativeSurface" }
        ),
        queue.run(
          () => this.device.createComputePipelineAsync({ label: "NativeSurface/wave_micro_scatter", layout: pl, compute: { module: mod, entryPoint: "wave_micro_scatter" } }),
          { ...(capturedScope ?? {}), label: "NativeSurface/wave_micro_scatter", caller: "NativeSurface" }
        )
      ]);
      this.closureWaveMicroPipelines = { layout, resetPipeline, countPipeline, finalizePipeline, scatterPipeline };
      return this.closureWaveMicroPipelines;
    })();
    this.closureWaveMicroPromise = promise;
    void promise.catch(() => {
      this.closureWaveMicroPromise = null;
    });
    return promise;
  }
  async preparePipelines(
    background: boolean,
    publication?: GpuNativeMaterialPublication,
    sunShadows = true,
    deferredDemand?: import("../lighting/OpaqueDeferredLightingPass.js").OpaqueDeferredPrepareDemand,
    deferredFlags?: Readonly<{
      readonly hasDeferredExtended?: boolean;
      readonly hasDeferredCoat?: boolean;
      readonly hasDeferredTranslucency?: boolean;
    }>
  ): Promise<void> {
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const parentScope = queue.captureScope();
    const hasMicroVis =
      publication === undefined ||
      publication.bins.some((bin) => publication.descriptor(bin.programIndex).microVisAttr === true);
    const hasWindRaster =
      publication === undefined ||
      publication.rasterClasses.some((rc) => rc.wind === true);
    const hasDeferredExtended = deferredFlags?.hasDeferredExtended !== false;
    const { result: jobs, jobIds: baseJobIds } = queue.trackStage(
      { ...(parentScope ?? {}), caller: "NativeSurface.preparePipelines" },
      () => {
        const list: Promise<unknown>[] = [];
        if (hasDeferredExtended) {
          list.push(this.prepareClosurePreAllocPipeline(), this.prepareClosureWavePipelines());
          if (publication === undefined || publication.hasConstExtMrt) {
            list.push(this.prepareClosurePreAllocConstExtPipeline(false));
          }
          if (hasMicroVis) {
            list.push(this.prepareClosureWaveMicroPipelines());
          }
        }
        if (background) {
          list.push(this.ready);
        }
        const defaultBanks = activeGeometryBankCount(this.device);
        if (hasMicroVis) {
          list.push(this.prepareMicroVisAttrPipeline(defaultBanks, false));
          if (hasWindRaster && 5 + defaultBanks <= Number(this.device.limits.maxStorageBuffersPerShaderStage)) {
            list.push(this.prepareMicroVisAttrPipeline(defaultBanks, true));
          }
        }
        return list;
      }
    );
    if (publication) {
      const deferredDeps = [
        ...(parentScope?.dependencies ?? []),
        ...baseJobIds
      ];
      jobs.push(
        queue.withScope(
          { ...(parentScope ?? {}), caller: "NativeSurface.prepareDeferredPipelines", dependencies: deferredDeps },
          () => this.prepareDeferredPipelines(publication, sunShadows, deferredDemand, deferredFlags)
        )
      );
    }
    await Promise.all(jobs);
  }

  private prepareMicroVisAttrPipeline(
    bankCount: number,
    wind: boolean
  ): Promise<{ readonly pipeline: GPUComputePipeline; readonly layout: GPUBindGroupLayout }> {
    const key = `${bankCount}:${wind ? 1 : 0}`;
    const existing = this.microVisPipelines.get(key);
    if (existing) {
      return Promise.resolve(existing);
    }
    const inflight = this.microVisPipelinePromises.get(key);
    if (inflight) {
      return inflight;
    }
    const shader = microVisAttrInterpolateShader({ bankCount, wind });
    const layoutDesc: GPUBindGroupLayoutDescriptor = {
      label: `NativeSurface/MicroVisAttrInterpolate layout (${key})`,
      entries: [...shader.group0Layout]
    };
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const capturedScope = queue.captureScope();
    const promise = (async () => {
      if (this.graphics !== undefined) {
        const layout = this.graphics.pipeline_layouts.obtainBindGroupLayout(layoutDesc);
        const pipeline = await queue.withScope(
          { ...(capturedScope ?? {}), caller: "NativeSurface" },
          () =>
            this.graphics!.compute_pipelines.prepare({
              label: `NativeSurface/MicroVisAttrInterpolate (${key})`,
              layout: { bindGroupLayouts: [layoutDesc] },
              compute: { module: { code: shader.source }, entryPoint: shader.entryPoint }
            })
        );
        const entry = { pipeline, layout };
        this.microVisPipelines.set(key, entry);
        return entry;
      }
      const layout = this.device.createBindGroupLayout(layoutDesc);
      const module = this.device.createShaderModule({
        label: `NativeSurface/MicroVisAttrInterpolate (${key})`,
        code: shader.source
      });
      const pipeline = await queue.run(
        () =>
          this.device.createComputePipelineAsync({
            label: `NativeSurface/MicroVisAttrInterpolate (${key})`,
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module, entryPoint: shader.entryPoint }
          }),
        { ...(capturedScope ?? {}), label: `NativeSurface/MicroVisAttrInterpolate (${key})`, caller: "NativeSurface" }
      );
      const entry = { pipeline, layout };
      this.microVisPipelines.set(key, entry);
      return entry;
    })();
    this.microVisPipelinePromises.set(key, promise);
    void promise.catch(() => {
      this.microVisPipelinePromises.delete(key);
    });
    return promise;
  }

  private requireMicroVisAttrPipeline(
    bankCount: number,
    wind: boolean
  ): { readonly pipeline: GPUComputePipeline; readonly layout: GPUBindGroupLayout } {
    const key = `${bankCount}:${wind ? 1 : 0}`;
    const cached = this.microVisPipelines.get(key);
    if (cached) {
      return cached;
    }
    if (this.graphics !== undefined) {
      const shader = microVisAttrInterpolateShader({ bankCount, wind });
      const layoutDesc: GPUBindGroupLayoutDescriptor = {
        label: `NativeSurface/MicroVisAttrInterpolate layout (${key})`,
        entries: [...shader.group0Layout]
      };
      const layout = this.graphics.pipeline_layouts.obtainBindGroupLayout(layoutDesc);
      const pipeline = this.graphics.compute_pipelines.requirePrepared({
        layout: { bindGroupLayouts: [layoutDesc] },
        compute: { module: { code: shader.source }, entryPoint: shader.entryPoint }
      });
      const entry = { pipeline, layout };
      this.microVisPipelines.set(key, entry);
      return entry;
    }
    throw new Error(`NativeSurface/MicroVisAttrInterpolate (${key}) must be prepared asynchronously before prepareFrameNow`);
  }
  private async prepareDeferredPipelines(
    publication: GpuNativeMaterialPublication,
    sunShadows = true,
    deferredDemand?: import("../lighting/OpaqueDeferredLightingPass.js").OpaqueDeferredPrepareDemand,
    deferredFlags?: Readonly<{
      readonly hasDeferredExtended?: boolean;
      readonly hasDeferredCoat?: boolean;
      readonly hasDeferredTranslucency?: boolean;
    }>
  ): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    for (const profile of publication.deferredLightingProfiles) {
      jobs.push(
        this.deferredLighting.prepare(
          {
            ...profile,
            sunShadows: profile.physicalSun && sunShadows,
            ...(deferredFlags?.hasDeferredCoat !== undefined ? { hasCoat: deferredFlags.hasDeferredCoat } : {}),
            ...(deferredFlags?.hasDeferredTranslucency !== undefined
              ? { hasTranslucency: deferredFlags.hasDeferredExtended !== false && deferredFlags.hasDeferredTranslucency }
              : {})
          },
          deferredDemand
        )
      );
    }
    await Promise.all(jobs);
  }

  /** Read-only active surface uniform/G-Buffer handles consumed by Card H2 `SunShadowPass`. */
  get activeSunShadowSurfaceInputs(): Readonly<{
    settings: GPUBuffer;
    shadingView: GPUBuffer;
    rt2View: GPUTextureView | null;
    reflectionLobesView: GPUTextureView | null;
  }> | null {
    const state = this.preparedState ?? this.state;
    if (state === null) {
      return null;
    }
    return {
      settings: state.settings,
      shadingView: state.shadingView,
      rt2View: state.deferredGbuf?.rt2View ?? null,
      reflectionLobesView: state.deferredGbuf?.reflectionLobes ? state.deferredGbuf.reflectionLobesView : null
    };
  }

  /**
   * Dev-only transactional hot-swap for OpaqueDeferredLightingPass.
   * Compiles and validates candidate pipelines against active profiles before
   * replacing the live owner; rolls back cleanly on error.
   */
  async hotSwapLightingPasses(overrides: {
    readonly DeferredCtor?: typeof OpaqueDeferredLightingPass;
  }): Promise<{ readonly deferred: boolean }> {
    if (this.destroyed) {
      throw new Error("NativeSurface is destroyed");
    }
    const activeState = this.state ?? this.preparedState;
    const publication = activeState?.publication ?? null;

    let nextDeferred: OpaqueDeferredLightingPass | null = null;

    this.device.pushErrorScope("validation");
    let compileError: unknown = null;
    try {
      const jobs: Promise<void>[] = [];
      if (overrides.DeferredCtor) {
        nextDeferred = new overrides.DeferredCtor(this.device, this.graphics?.resource_accounting);
        if (publication && publication.deferredLightingProfiles.length > 0) {
          for (const profile of publication.deferredLightingProfiles) {
            jobs.push(nextDeferred.prepare(profile));
          }
        } else if (activeState?.deferredProfile) {
          jobs.push(nextDeferred.prepare(activeState.deferredProfile));
        } else {
          jobs.push(
            nextDeferred.prepare({
              physicalSun: true,
              sunShadows: false,
              clouds: false,
              globalIllumination: false,
              localLights: true,
              localShadows: false,
              localContactShadows: false,
              ambientOcclusion: "scalar",
              reflections: "off"
            })
          );
        }
      }
      await Promise.all(jobs);
    } catch (error) {
      compileError = error;
    }
    const validationErr = await this.device.popErrorScope();
    if (compileError !== null || validationErr !== null) {
      nextDeferred?.destroy();
      throw compileError ?? new Error(validationErr!.message);
    }

    const oldDeferred = nextDeferred ? this.deferredLighting : null;
    if (nextDeferred) {
      this.deferredLighting = nextDeferred;
    }
    this.bindGroups.clear();

    if (oldDeferred) {
      const retire = () => {
        oldDeferred.destroy();
      };
      void this.lastCompletion.then(retire, retire);
    }
    return {
      deferred: Boolean(nextDeferred)
    };
  }
  private neutralEntries: readonly GPUBindGroupEntry[] | null = null;
  private neutralEnvironmentEntries: readonly GPUBindGroupEntry[] | null = null;
  private neutralEnvironmentTexture: GPUTexture | null = null;
  private neutralGiTextures: readonly GPUTexture[] | null = null;
  private neutralGi: readonly GPUBindGroupEntry[] | null = null;
  private neutralSourceBuffers: readonly GPUBuffer[] | null = null;
  private neutralSurfaceWeatherBuffers: readonly GPUBuffer[] | null = null;
  private neutralSurfaceWeather: readonly GPUBindGroupEntry[] | null = null;
  private neutralCanopyVolumeBuffer: GPUBuffer | null = null;
  private neutralCanopyVolume: GPUBindGroupEntry | null = null;
  private neutralLocalContactTexture: GPUTexture | null = null;
  private neutralLocalContactEntry: GPUBindGroupEntry | null = null;
  private ltcGgxLutBuffer: GPUBuffer | null = null;
  private ltcGgxLutEntry: GPUBindGroupEntry | null = null;
  private ltcGgxLutTexture: GPUTexture | null = null;
  private ltcGgxLutHardwareBindEntries: readonly GPUBindGroupEntry[] | null = null;
  private localVsmCompareEntry: GPUBindGroupEntry | null = null;
  private neutralBuffers: readonly GPUBuffer[] = [];
  private neutralTextures: readonly GPUTexture[] = [];
  private state: ExtentState | null = null;
  private readonly roleStates: ExtentState[] = [];
  private preparedState: ExtentState | null = null;
  private prepared = false;
  private preparing = false;
  private prepareEpoch = 0;
  private encoded = false;
  private destroyed = false;
  private lastCompletion: Promise<void> = Promise.resolve();
  private readonly retired = new Map<ExtentState, number>();
  // Attachment changes replace bind groups, not the ordered GPU scratch queue.
  // References include submitted retired states until their exact fences settle.
  private readonly accountingHandles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly settingsData = new ArrayBuffer(NATIVE_SURFACE_SETTINGS_BYTES);
  private readonly settingsWords = new Uint32Array(this.settingsData);
  private readonly settingsFloats = new Float32Array(this.settingsData);
  private readonly shadingViewWords = new Uint32Array(4);
  private readonly routeZeroOffset = new Uint32Array(2);
  private currentDisableProvisionalGiGapFill = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly reactive = false,
    private readonly graphics?: GraphicsContext,
    /** Publish the HDR and Temporal seed/identity products used by reconstruction. */
    private readonly finalPixel = false,
    programs?: NativeSurface
  ) {
    if (finalPixel) {
      if (!reactive || device.limits.maxStorageTexturesPerShaderStage < 4) {
        throw new RangeError("Final Pixel requires HDR and all three Temporal products");
      }
    }
    this.tiles = new NativeExecutionTiles(device, finalPixel, graphics, programs?.tiles);
    this.deferredLighting = new OpaqueDeferredLightingPass(device, graphics?.resource_accounting);
    void device.lost.then(() => this.destroy());
  }

  get neutralLightingEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralEntries !== null) {
      return this.neutralEntries;
    }
    const shadowConstants = this.device.createBuffer({
      label: "NativeSurface/disabled VSM constants",
      size: VSM_PROJECTION_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM
    });
    const shadowVisibility = this.device.createTexture({
      label: "NativeSurface/disabled VSM atlas",
      size: [1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
    });
    const sampler = this.device.createSampler({ label: "NativeSurface/VSM point sampler" });
    this.neutralBuffers = [shadowConstants];
    this.neutralBuffers.forEach((buffer) => this.track(buffer, "buffer", buffer.size));
    this.track(shadowVisibility, "texture", 4);
    this.neutralTextures = [shadowVisibility];
    this.neutralEntries = [
      { binding: 8, resource: { buffer: shadowConstants } },
      { binding: 10, resource: createNativeTextureView(shadowVisibility) },
      { binding: 16, resource: sampler }
    ];
    return this.neutralEntries;
  }

  /** 1x1 D (a = 0, unsupported) and sky visibility for frames whose committed
   * programs consume GI while no GI producer runs (GI switched off at runtime). */
  get neutralGiEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralGi !== null) {
      return this.neutralGi;
    }
    const diffuse = this.device.createTexture({
      label: "NativeSurface/neutral GI SH0",
      size: [1, 1],
      format: "rgba32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const visibility = this.device.createTexture({
      label: "NativeSurface/neutral GI SH1",
      size: [1, 1],
      format: "rgba32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const identity = this.device.createTexture({
      label: "NativeSurface/neutral GI meta",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.track(diffuse, "texture", 16);
    this.track(visibility, "texture", 16);
    this.track(identity, "texture", 8);
    this.neutralGiTextures = [diffuse, visibility, identity];
    this.neutralGi = [
      { binding: 17, resource: createNativeTextureView(diffuse) },
      { binding: 18, resource: createNativeTextureView(visibility) },
      { binding: 19, resource: createNativeTextureView(identity) }
    ];
    return this.neutralGi;
  }

  /** Dry-frame neutral W7 bindings (64 B zero uniform + 4 B zero occlusion storage buffer).
   * Shared by every lit opaque NativeSurface route so dry/wet/snow reuse 0 new PSO variants. */
  get neutralSurfaceWeatherEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralSurfaceWeather !== null) {
      return this.neutralSurfaceWeather;
    }
    const uniformBuf = this.device.createBuffer({
      label: "NativeSurface/neutral surface weather uniform",
      size: SURFACE_WEATHER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM
    });
    const occBuf = this.device.createBuffer({
      label: "NativeSurface/neutral surface weather occlusion",
      size: 4,
      usage: GPUBufferUsage.STORAGE
    });
    this.neutralSurfaceWeatherBuffers = [uniformBuf, occBuf];
    this.neutralSurfaceWeatherBuffers.forEach((buffer) => this.track(buffer, "buffer", buffer.size));
    this.neutralSurfaceWeather = [
      { binding: NATIVE_SURFACE_WEATHER_UNIFORM_BINDING, resource: { buffer: uniformBuf } },
      { binding: NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING, resource: { buffer: occBuf } }
    ];
    return this.neutralSurfaceWeather;
  }

  /** Neutral 16 B zero header for Group 1 @binding(25) 3D Volumetric Canopy AO buffer.
   * Exits on the first scalar `layer_count == 0u` branch on non-forest scenes (0.00 ms tax). */
  get neutralCanopyVolumeEntry(): GPUBindGroupEntry {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralCanopyVolume !== null) {
      return this.neutralCanopyVolume;
    }
    const canopyBuf = this.device.createBuffer({
      label: "NativeSurface/neutral canopy volume",
      size: CANOPY_VOLUME_HEADER_WORDS * 4,
      usage: GPUBufferUsage.STORAGE
    });
    this.neutralCanopyVolumeBuffer = canopyBuf;
    this.track(canopyBuf, "buffer", canopyBuf.size);
    this.neutralCanopyVolume = {
      binding: NATIVE_CANOPY_VOLUME_BINDING,
      resource: { buffer: canopyBuf }
    };
    return this.neutralCanopyVolume;
  }

  private ensureNeutralMipSafetyView(): GPUTextureView {
    if (this.neutralMipSafetyView !== null) {
      return this.neutralMipSafetyView;
    }
    const tex = this.device.createTexture({
      label: "NativeSurface/neutral mip safety 1x1",
      size: [1, 1],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.device.queue.writeTexture({ texture: tex }, new Uint8Array([255]), { bytesPerRow: 256 }, [1, 1, 1]);
    this.neutralMipSafetyTexture = tex;
    this.neutralMipSafetyView = tex.createView();
    this.track(tex, "texture", 1);
    return this.neutralMipSafetyView;
  }

  /** Neutral 1x1x1 white (1.0) 2d-array texture for Group 1 @binding(26) local contact shadow mask. */
  get neutralLocalContactShadowEntry(): GPUBindGroupEntry {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralLocalContactEntry !== null) {
      return this.neutralLocalContactEntry;
    }
    const format: GPUTextureFormat = this.device.features.has("texture-formats-tier1") ? "r8unorm" : "r32float";
    const tex = this.device.createTexture({
      label: "NativeSurface/neutral local contact shadows",
      size: [1, 1, 1],
      dimension: "2d",
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    if (format === "r8unorm") {
      this.device.queue.writeTexture({ texture: tex }, new Uint8Array([255]), { bytesPerRow: 256 }, [1, 1, 1]);
    } else {
      this.device.queue.writeTexture({ texture: tex }, new Float32Array([1.0]), { bytesPerRow: 256 }, [1, 1, 1]);
    }
    this.neutralLocalContactTexture = tex;
    this.track(tex, "texture", format === "r8unorm" ? 1 : 4);
    this.neutralLocalContactEntry = {
      binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING,
      resource: tex.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 1 })
    };
    return this.neutralLocalContactEntry;
  }

  /** Immutable 16 KiB pre-inverted `rgba16float` LTC GGX uniform LUT for fused/forward 16-texture-capped paths (binding 29). */
  get ltcGgxLutBindingEntry(): GPUBindGroupEntry {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate LTC LUT after teardown");
    }
    if (this.ltcGgxLutEntry !== null) {
      return this.ltcGgxLutEntry;
    }
    const lutBuf = this.device.createBuffer({
      label: "NativeSurface/LTC GGX LUT uniform",
      size: LTC_GGX_LUT_BYTES,
      usage: GPUBufferUsage.UNIFORM,
      mappedAtCreation: true
    });
    new Uint16Array(lutBuf.getMappedRange()).set(createLtcGgxLutData());
    lutBuf.unmap();
    this.track(lutBuf, "buffer", lutBuf.size);
    this.ltcGgxLutBuffer = lutBuf;
    this.ltcGgxLutEntry = { binding: NATIVE_LTC_LUT_BINDING, resource: { buffer: lutBuf } };
    return this.ltcGgxLutEntry;
  }

  /** Immutable 16 KiB hardware-filtered `rgba16float` 2D-array LTC GGX LUT + linear clamp sampler (bindings 29 & 30). */
  get ltcGgxLutHardwareEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate hardware LTC LUT after teardown");
    }
    if (this.ltcGgxLutHardwareBindEntries !== null) {
      return this.ltcGgxLutHardwareBindEntries;
    }
    const lutTex = this.device.createTexture({
      label: "NativeSurface/LTC GGX LUT 2d-array",
      size: [LTC_GGX_TEX_DIM, LTC_GGX_TEX_DIM, LTC_GGX_TEX_LAYERS],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.device.queue.writeTexture(
      { texture: lutTex },
      createLtcGgxLutData(),
      { bytesPerRow: LTC_GGX_TEX_DIM * 8, rowsPerImage: LTC_GGX_TEX_DIM },
      [LTC_GGX_TEX_DIM, LTC_GGX_TEX_DIM, LTC_GGX_TEX_LAYERS]
    );
    const sampler = this.device.createSampler({
      label: "NativeSurface/LTC GGX LUT sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.track(lutTex, "texture", LTC_GGX_LUT_BYTES);
    this.ltcGgxLutTexture = lutTex;
    this.ltcGgxLutHardwareBindEntries = [
      {
        binding: NATIVE_LTC_LUT_BINDING,
        resource: lutTex.createView({
          dimension: "2d-array",
          baseArrayLayer: 0,
          arrayLayerCount: LTC_GGX_TEX_LAYERS
        })
      },
      { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, resource: sampler }
    ];
    return this.ltcGgxLutHardwareBindEntries;
  }

  /** Hardware Reverse-Z `greater-equal` linear comparison sampler for Local VSM PCF/PCSS (binding 31). */
  get localVsmCompareSamplerEntry(): GPUBindGroupEntry {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate Local VSM compare sampler after teardown");
    }
    if (this.localVsmCompareEntry !== null) {
      return this.localVsmCompareEntry;
    }
    const sampler = this.device.createSampler({
      label: "NativeSurface/Local VSM compare sampler",
      minFilter: "linear",
      magFilter: "linear",
      compare: "greater-equal",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.localVsmCompareEntry = { binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING, resource: sampler };
    return this.localVsmCompareEntry;
  }

  /** Absent environment radiance contributes exactly zero to every IBL lobe.
   * The same zero texel supplies diffuse/specular/DFG; no convolution is needed. */
  get absentEnvironmentSpecular(): GPUTexture {
    void this.absentEnvironmentEntries;
    return this.neutralEnvironmentTexture!;
  }
  get absentEnvironmentEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralEnvironmentEntries !== null) {
      return this.neutralEnvironmentEntries;
    }
    const texture = this.device.createTexture({
      label: "NativeSurface/absent environment radiance",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.neutralEnvironmentTexture = texture;
    this.track(texture, "texture", 8);
    const view = createNativeTextureView(texture);
    const sampler = this.device.createSampler({
      label: "NativeSurface/absent environment sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.neutralEnvironmentEntries = [
      { binding: 5, resource: view },
      { binding: 6, resource: view },
      { binding: 7, resource: view },
      { binding: 15, resource: sampler }
    ];
    return this.neutralEnvironmentEntries;
  }

  get hdr(): GPUTexture {
    if (!this.prepared || this.preparedState === null) {
      throw new Error("NativeSurface has no prepared HDR product");
    }
    return this.preparedState.hdr;
  }

  /** Readonly view of the most recent prepared surface textures for cold diagnostic readbacks. */
  get lastProducts(): Readonly<{
    hdr: GPUTexture;
    visibility: GPUTexture;
    depth: GPUTexture;
    depthPyramid: GPUTexture | null;
    width: number;
    height: number;
    deferredGbuf: Readonly<{
      rt0: GPUTexture;
      rt1: GPUTexture;
      rt2: GPUTexture;
      closurePool: GPUBuffer | null;
    }> | null;
    deferredLocalDirect: GPUTexture | null;
    deferredLightingAudit: Readonly<{
      halfGiPacked: GPUTexture | null;
      sunShadowMask: GPUTexture | null;
      sunShadowMaskUnaliased: boolean;
      sunShadowInputs: Readonly<SunShadowProbeInputs>;
      lightingTerms: Readonly<{ buffer: GPUBuffer; width: number; height: number; frame: number }> | null;
      megaLightsV2RayReq: GPUBuffer | null;
    }>;
  }> | null {
    const current = this.state ?? this.preparedState;
    if (current === null) {
      return null;
    }
    return {
      hdr: current.hdr,
      visibility: current.visibility,
      depth: current.depth,
      depthPyramid: this.currentDepthPyramid ?? null,
      width: current.width,
      height: current.height,
      deferredGbuf: current.deferredGbuf
        ? {
            rt0: current.deferredGbuf.rt0,
            rt1: current.deferredGbuf.rt1,
            rt2: current.deferredGbuf.rt2,
            closurePool: current.deferredGbuf.closurePool
          }
        : null,
      deferredLocalDirect: current.deferredLocalDirect ?? null,
      deferredLightingAudit: this.deferredLighting.lastAuditProducts
    };
  }

  get executionBins(): NativeExecutionBins {
    if (!this.prepared || this.preparedState === null) {
      throw new Error("NativeSurface has no prepared execution bins");
    }
    return this.preparedState.bins;
  }

  get allocatedBytes(): number {
    const allocations = new Set<ExtentAllocation>();
    if (this.state !== null) {
      allocations.add(this.state.allocation);
    }
    if (this.preparedState !== null) {
      allocations.add(this.preparedState.allocation);
    }
    for (const state of this.retired.keys()) {
      allocations.add(state.allocation);
    }
    let total =
      this.neutralBuffers.reduce((total, buffer) => total + buffer.size, 0) +
      (this.neutralSourceBuffers?.reduce((sum, buffer) => sum + buffer.size, 0) ?? 0) +
      (this.neutralSurfaceWeatherBuffers?.reduce((sum, buffer) => sum + buffer.size, 0) ?? 0) +
      (this.neutralCanopyVolumeBuffer?.size ?? 0) +
      (this.neutralEntries === null ? 0 : 4) +
      (this.neutralEnvironmentTexture === null ? 0 : 8) +
      (this.neutralGiTextures === null ? 0 : 40);
    for (const allocation of allocations) {
      total += allocation.width * allocation.height * Number(allocation.ownedHdr !== null) * 8;
      total += allocation.deferredLocalDirect ? allocation.width * allocation.height * OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES : 0;
      total += allocation.resources.reduce((bytes, buffer) => bytes + buffer.size, 0);
    }
    if (this.ownedDeferredGbuf !== null) {
      total += this.deferredGbufBytes(this.ownedDeferredGbuf.gbuf);
    }
    total += this.retiredDeferredGbufBytes;
    return total + this.tiles.allocatedBytes;
  }

  canPrepareFrame(): boolean {
    return !this.destroyed && !this.prepared && !this.preparing;
  }

  private sourceBindings(frame: NativeSurfaceFrame): NativeSurfaceFrame {
    // Final-Pixel Unlit still publishes a requested emissive source. An
    // Unlit-only scene has no lighting owner; bind a disabled source range.
    // Other lighting entries (e.g. neutral GI views) may still be present, so
    // test for the source directory itself rather than an empty list.
    const hasSource = (binding: number) => frame.lightingEntries.some((entry) => entry.binding === binding);
    if (this.finalPixel && !hasSource(2) && !hasSource(9)) {
      if (this.neutralSourceBuffers === null) {
        this.neutralSourceBuffers = [
          this.device.createBuffer({
            label: "NativeSurface/disabled source directory",
            size: 4,
            usage: GPUBufferUsage.STORAGE
          }),
          this.device.createBuffer({
            label: "NativeSurface/disabled source ranges",
            size: FINAL_PIXEL_LIGHTING_RANGES_BYTES,
            usage: GPUBufferUsage.UNIFORM
          })
        ];
        this.neutralSourceBuffers.forEach((buffer) => this.track(buffer, "buffer", buffer.size));
      }
      frame = {
        ...frame,
        lightingEntries: [
          ...frame.lightingEntries,
          { binding: 2, resource: { buffer: this.neutralSourceBuffers[0]! } },
          { binding: 9, resource: { buffer: this.neutralSourceBuffers[1]! } }
        ]
      };
    }
    const missingWeather = !hasSource(NATIVE_SURFACE_WEATHER_UNIFORM_BINDING) || !hasSource(NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING);
    if (missingWeather) {
      const defaults = this.neutralSurfaceWeatherEntries;
      const additions = defaults.filter(
        (entry) => !frame.lightingEntries.some((existing) => existing.binding === entry.binding)
      );
      if (additions.length > 0) {
        frame = {
          ...frame,
          lightingEntries: [...frame.lightingEntries, ...additions]
        };
      }
    }
    if (!hasSource(NATIVE_CANOPY_VOLUME_BINDING)) {
      frame = {
        ...frame,
        lightingEntries: [...frame.lightingEntries, this.neutralCanopyVolumeEntry]
      };
    }
    if (!hasSource(NATIVE_LOCAL_CONTACT_SHADOW_BINDING)) {
      frame = {
        ...frame,
        lightingEntries: [...frame.lightingEntries, this.neutralLocalContactShadowEntry]
      };
    }
    if (!hasSource(NATIVE_LTC_LUT_BINDING)) {
      frame = {
        ...frame,
        lightingEntries: [...frame.lightingEntries, this.ltcGgxLutBindingEntry]
      };
    }
    if (!hasSource(NATIVE_LOCAL_VSM_SAMPLER_BINDING)) {
      frame = {
        ...frame,
        lightingEntries: [...frame.lightingEntries, this.localVsmCompareSamplerEntry]
      };
    }
    return frame;
  }

  async prepareFrame(frame: NativeSurfaceFrame): Promise<void> {
    if (this.destroyed || this.prepared || this.preparing) {
      throw new Error("NativeSurface is stopped or already prepared");
    }
    frame = this.sourceBindings(frame);
    this.validate(frame);
    this.preparing = true;
    const epoch = ++this.prepareEpoch;
    try {
      await this.ready;
      await frame.publication.ready;
      const hasMicroVis = frame.routes.some(
        (route) => frame.publication.descriptor(route.programIndex).microVisAttr === true
      );
      if (hasMicroVis) {
        const sceneHasWind = frame.publication.rasterClasses.some((rc) => rc.wind === true);
        const hasWind =
          sceneHasWind &&
          (frame.wind ?? this.graphics?.globalWind.bindings) !== undefined &&
          frame.geometry.sourceInstances !== undefined &&
          5 + frame.geometry.banks.length <= Number(this.device.limits.maxStorageBuffersPerShaderStage);
        await this.prepareMicroVisAttrPipeline(frame.geometry.banks.length, hasWind);
      }
      const hasCompactWaveBins =
        frame.routes.length > 1 &&
        frame.routes.some((route) => !route.unlit && frame.publication.descriptor(route.programIndex).microVisAttr !== true);
      if (frame.hasDeferredExtended !== false) {
        await Promise.all([
          this.prepareClosurePreAllocPipeline(),
          ...(frame.publication.hasConstExtMrt
            ? [this.prepareClosurePreAllocConstExtPipeline(frame.reflectionF90 === true)]
            : []),
          this.prepareClosureWavePipelines(),
          ...(hasMicroVis || hasCompactWaveBins ? [this.prepareClosureWaveMicroPipelines()] : [])
        ]);
      }
      await this.prepareDeferredPipelines(frame.publication, frame.hasActiveSunShadows ?? true);
      await this.tiles.prepare(this.executionFrame(frame));
      if (this.destroyed || epoch !== this.prepareEpoch) {
        throw new Error("NativeSurface prepare was superseded");
      }
      this.preparing = false;
      this.prepareFrameNow(frame);
    } finally {
      this.preparing = false;
      if (!this.prepared) {
        this.tiles.abort();
      }
    }
  }

  private executionFrame(frame: NativeSurfaceFrame): NativeExecutionTileFrame {
    const hasMicroVis = frame.routes.some(
      (route) => frame.publication.descriptor(route.programIndex).microVisAttr === true
    );
    const microAttrChunkCapacity = hasMicroVis
      ? microVisAttrChunkCapacityForExtent(frame.width, frame.height)
      : 0;
    return {
      width: frame.width,
      height: frame.height,
      publication: frame.publication,
      visibility: frame.visibility,
      completion: frame.geometry.completion,
      instances: frame.geometry.instances,
      generation: frame.generation,
      generationSource: frame.generationSource,
      microDispatch: frame.microDispatch,
      forceCompact: hasMicroVis,
      microAttrChunkCapacity
    };
  }

  /** Production has already admitted all PSOs; late-bound graph products need no await. */
  prepareFrameNow(frame: NativeSurfaceFrame): void {
    if (this.destroyed || this.prepared || this.preparing) {
      throw new Error("NativeSurface is stopped or already prepared");
    }
    frame = this.sourceBindings(frame);
    this.validate(frame);
    if (!this.tiles.prepared) {
      this.tiles.prepareNow(this.executionFrame(frame));
    }
    // Synchronous preparation consumes descriptors and uploads numeric values
    // before returning. No CPU descriptor is retained by a GPU consumer.
    this.preparing = true;
    const epoch = ++this.prepareEpoch;
    let candidate: ExtentState | null = null;
    try {
      if (this.destroyed || epoch !== this.prepareEpoch) {
        throw new Error("NativeSurface prepare was superseded");
      }
      const resourceIdentity = (entries: readonly GPUBindGroupEntry[]): unknown[] =>
        entries.flatMap((entry) => {
          const resource = entry.resource as GPUBufferBinding;
          return resource.buffer === undefined
            ? [entry.binding, entry.resource]
            : [entry.binding, resource.buffer, resource.offset ?? 0, resource.size ?? resource.buffer.size];
        });
      const identity: unknown[] = [
        frame.width,
        frame.height,
        frame.output,
        frame.publication,
        frame.visibility,
        frame.depth,
        frame.background,
        frame.reactive,
        frame.mipSafety ?? null,
        frame.preExposure,
        frame.camera,
        frame.generationSource,
        frame.hasDeferredExtended !== false,
        frame.hasDeferredEon !== false,
        frame.hasDeferredSlab1 !== false,
        frame.hasDeferredF90Tail===true,
        frame.reflectionF90===true,
        frame.publishReflectionLobes === true,
        frame.hasDeferredSlab2 ?? frame.hasDeferredTranslucency ?? true,
        this.ownedDeferredGbuf?.gbuf ?? null,
        ...Object.values(frame.geometry).flat(),
        ...resourceIdentity(frame.lightingEntries),
        ...frame.routes.flatMap((route) => [
          route.programIndex,
          route.bindingSet,
          route.unlit,
          ...resourceIdentity(route.materialEntries)
        ])
      ];
      if (
        this.state === null ||
        this.state.identity.length !== identity.length ||
        this.state.identity.some((value, index) => value !== identity[index])
      ) {
        const cached = this.roleStates.find(
          (state) =>
            state.allocation === this.state?.allocation &&
            state.identity.length === identity.length &&
            state.identity.every((value, index) => value === identity[index])
        );
        if (cached) {
          cached.allocation.references++;
          candidate = cached;
        } else {
          this.validateProfiles(frame);
          candidate = this.createState(frame, identity);
        }
        if (this.destroyed || epoch !== this.prepareEpoch) {
          throw new Error("NativeSurface stopped during prepare");
        }
      }
      const state = candidate ?? this.state!;
      for (const route of state.routes) {
        if (route.chunkFeedback && route.chunkGroups) {
          if (!frame.virtualFeedback) {
            throw new Error("VT Surface requires a live feedback binding");
          }
          for (let c = 0; c < route.chunkFeedback.length; c++) {
            const fb = route.chunkFeedback[c]!;
            route.chunkGroups[c] = this.bindGroups.create(this.device, {
              layout: fb.layout,
              entries: [...fb.entries, { binding: 1, resource: { buffer: frame.virtualFeedback } }]
            });
            const waveFb = route.waveMaterialChunkFeedback?.[c];
            if (waveFb && route.waveMaterialChunkGroups) {
              route.waveMaterialChunkGroups[c] = this.bindGroups.create(this.device, {
                layout: waveFb.layout,
                entries: [...waveFb.entries, { binding: 1, resource: { buffer: frame.virtualFeedback } }]
              });
            }
          }
        } else if (route.feedback) {
          if (!frame.virtualFeedback) {
            throw new Error("VT Surface requires a live feedback binding");
          }
          (route.groups as GPUBindGroup[])[2] = this.bindGroups.create(this.device, {
            layout: route.feedback.layout,
            entries: [...route.feedback.entries, { binding: 1, resource: { buffer: frame.virtualFeedback } }]
          });
          if (route.waveFeedback) {
            route.waveGroup2 = this.bindGroups.create(this.device, {
              layout: route.waveFeedback.layout,
              entries: [...route.waveFeedback.entries, { binding: 1, resource: { buffer: frame.virtualFeedback } }]
            });
          }
        }
      }
      const words = this.settingsWords;
      const floats = this.settingsFloats;
      words.fill(0, 0, 8);
      words[1] = worldHotInstanceGeneration(frame.geometry.instances);
      words[2] = Number(
        frame.background === undefined &&
          state.bins.queue === null &&
          state.routes.length > 0 &&
          state.deferredGbuf === undefined
      );
      const disableProvisionalGiGapFill =
        frame.disableProvisionalGiGapFill === true ||
        captureAmortizationOff("transport.disable-provisional-gi-gap");
      this.currentDisableProvisionalGiGapFill = disableProvisionalGiGapFill;
      words[3] =
        Number(frame.temporalActive ?? false) |
        (Number(disableProvisionalGiGapFill) << 1);
      this.currentHasActiveSunShadows = frame.hasActiveSunShadows ?? true;
      this.currentHasDeferredCoat = frame.hasDeferredCoat ?? true;
      this.currentHasDeferredTranslucency = frame.hasDeferredTranslucency ?? true;
      this.currentHasDeferredSlab2OrFilm =
        (frame.hasDeferredSlab2 ?? frame.hasDeferredTranslucency ?? true) ||
        frame.hasDeferredThinFilm === true;
      this.currentHasDeferredThinFilm = frame.hasDeferredThinFilm ?? true;
      this.currentHasAmbientFill = frame.hasAmbientFill ?? false;
      this.currentDepthPyramid = frame.depthPyramid;
      this.currentVbaoParams = frame.vbaoParams;
      this.currentGiWorldCandidate = frame.giWorldCandidate === true;
      this.currentGiFade = frame.giFade;
      this.currentSunShadowMask = frame.sunShadowMask;
      this.currentHasActiveLocalLightWork = frame.hasActiveLocalLightWork ?? true;
      this.currentHasActiveLocalShadows = frame.hasActiveLocalShadows ?? true;
      this.currentHasActiveLocalContactShadows = frame.hasActiveLocalContactShadows ?? true;
      this.currentHasActivePunctualLights = frame.hasActivePunctualLights ?? true;
      this.currentHasActiveRectAreaLights = frame.hasActiveRectAreaLights ?? true;
      this.currentMicroDispatch = frame.microDispatch;
      floats[0] = frame.mipBias ?? 0;
      const giFadeBits =
        frame.giWorldCandidate === true
          ? (Math.max(1, Math.min(65535, Math.round((frame.giFade ?? 1) * 65535))) << 16) >>> 0
          : 0;
      const vbaoCbX = (frame.vbaoParams?.noiseIndex ?? 0) & 1;
      const vbaoCbY = ((frame.vbaoParams?.noiseIndex ?? 0) >> 1) & 1;
      words[NATIVE_SURFACE_DEBUG_WORDS.borders] =
        (Number(frame.diagnostic?.borders ?? false) |
          (Number(frame.giWorldCandidate === true) << 1) |
          // bit 2: M1 2026-12-11 revert of the exact-at-geometric-normal SH irradiance rescale (half-res GI).
          (Number(captureAmortizationOff("revert.gi-sh-exact")) << 2) |
          // bit 3: M2 C1 2026-12-11 revert of single-occlusion GI AO contract (restores gi_mat_occ * gi_contact).
          (Number(captureAmortizationOff("revert.comp-single-ao")) << 3) |
          // bit 4: M2 C3 2026-12-11 revert of single-source diffInd (restores 34..40 m far-fade & IBL fallback mix).
          (Number(captureAmortizationOff("revert.comp-single-diff")) << 4) |
          // bit 5: M2 C1 2026-12-11 revert of dielectric-only F0 in diffuse IBL/GI energy conservation.
          (Number(captureAmortizationOff("revert.comp-dielectric-energy")) << 5) |
          // bit 6: M4 C2 2026-12-11 revert of single convex specInd & dominant-GGX SH-L1 specular.
          (Number(captureAmortizationOff("revert.comp-single-spec")) << 6) |
          // bit 7: Card F6 revert of half-res GI & reflection 3D point-to-plane bilateral upsample + foreground quad rep.
          (Number(captureAmortizationOff("revert.half-gi-plane-upsample-f6")) << 7) |
          // bit 8: M1 revert of OpenPBR 1.1 full closure pool (EON / F82-Tint / Thin-Film / coat_tint+ior+darkening / Fuzz / Aniso).
          (Number(captureAmortizationOff("revert.m1-openpbr-closure")) << 8) |
          // bit 9: M1 revert of Kaplanyan/Toksvig alpha^2 = r^4 Specular AA (restores legacy sqrt(r^2 + var)).
          (Number(captureAmortizationOff("revert.m1-spec-aa")) << 9) |
          // bit 10: M1 revert of dielectric-only KHR_materials_specular (restores legacy metallic multiplication).
          (Number(captureAmortizationOff("revert.m1-khr-specular")) << 10) |
          // bits 11..12: M3 32-bit VBAO 2x2 checkerboard subpixel phase (cb.x, cb.y).
          (vbaoCbX << 11) |
          (vbaoCbY << 12) |
          // bit 13: M3 revert of 32-bit VBAO checkerboard alignment + surf_oct4 normal rejection + real coat roughness.
          (Number(captureAmortizationOff("revert.m3-vbao-fixes")) << 13) |
          // bit 14: M3 revert of multi-bounce GI energy conservation (analytical SH completion + per-channel exact diff).
          (Number(captureAmortizationOff("revert.m3-gi-energy-conservation")) << 14) |
          // bit 15: M3 revert of GI Roofline split & half-res LDS probe tile cache.
          (Number(captureAmortizationOff("revert.m3-gi-roofline-split")) << 15) |
          giFadeBits) >>> 0;
      floats[5] = frame.giContactOcclusion ?? 0;
      words[NATIVE_SURFACE_DEBUG_WORDS.mode] = frame.diagnostic?.mode ?? 0;
      this.currentHasDebugView = (frame.diagnostic?.mode ?? 0) !== 0;
      words[NATIVE_SURFACE_DEBUG_WORDS.source] = frame.diagnostic?.source ?? 0xffffffff;
      words[8] = frame.width;
      words[9] = frame.height;
      words[10] = frame.frameIndex;
      words[11] = frame.generation;
      floats[12] = frame.cameraPosition[0];
      floats[13] = frame.cameraPosition[1];
      floats[14] = frame.cameraPosition[2];
      floats[15] = 1;
      for (let index = 0; index < 16; index++) {
        floats[16 + index] = frame.viewMatrix[index]!;
      }
      this.device.queue.writeBuffer(state.settings, 0, this.settingsData);
      const diagnosticCode = PHYSICAL_LIGHTING_DIAGNOSTICS[frame.lightingDiagnostic ?? "all"];
      this.shadingViewWords[0] = frame.width;
      this.shadingViewWords[1] = frame.height;
      this.shadingViewWords[2] = frame.frameIndex;
      this.shadingViewWords[3] = diagnosticCode;
      this.currentLightingMode = diagnosticCode;
      this.currentFrameIndex = frame.frameIndex;
      this.device.queue.writeBuffer(state.shadingView, 0, this.shadingViewWords);
      state.routes.forEach((route, index) => {
        if (!route.microVisAttr) {
          this.device.queue.writeBuffer(route.constants, 4, this.routeZeroOffset);
        }
        const values = frame.routes[index]!.frameInputs;
        this.device.queue.writeBuffer(route.inputs, 0, values);
      });
      // Preparation owns a candidate. Only the submitted frame can replace the
      // active extent; abort/retry must leave the previous extent usable.
      this.preparedState = state;
      this.currentLocalVisibility = undefined;
      candidate = null;
      this.prepared = true;
      this.encoded = false;
      this.gbufferEncoded = false;
    } catch (error) {
      if (candidate !== null) {
        this.release(candidate);
      }
      throw error;
    } finally {
      this.preparing = false;
    }
  }

  private validate(frame: NativeSurfaceFrame): void {
    if (frame.output !== undefined) {
      const required =
        GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;
      if (
        frame.output.width !== frame.width ||
        frame.output.height !== frame.height ||
        frame.output.depthOrArrayLayers !== 1 ||
        frame.output.format !== "rgba16float" ||
        (frame.output.usage & required) !== required ||
        frame.output === frame.background
      ) {
        throw new RangeError(
          "NativeSurface HDR output requires the complete initialization/write profile and a distinct source"
        );
      }
    }
    if (this.reactive !== (frame.reactive !== undefined)) {
      throw new Error("NativeSurface demanded reactive profile must match its physical outputs");
    }
    for (const dimension of [frame.width, frame.height]) {
      if (
        !Number.isSafeInteger(dimension) ||
        dimension < 1 ||
        dimension > this.device.limits.maxTextureDimension2D
      ) {
        throw new RangeError("NativeSurface extent exceeds negotiated limits");
      }
      if (Math.ceil(dimension / 8) > this.device.limits.maxComputeWorkgroupsPerDimension) {
        throw new RangeError("NativeSurface extent exceeds the background/dense dispatch limit");
      }
    }
    if (
      !Number.isSafeInteger(frame.generation) ||
      frame.generation < 1 ||
      frame.generation > 0xffffffff ||
      !Number.isSafeInteger(frame.frameIndex) ||
      frame.frameIndex < 0 ||
      frame.frameIndex > 0xffffffff
    ) {
      throw new RangeError("NativeSurface frame context must be complete u32 values");
    }
    if (
      frame.preExposure.size < 4 ||
      frame.camera.size < PACKED_CAMERA_TYPE.size ||
      (frame.camera.usage & GPUBufferUsage.COPY_SRC) === 0 ||
      (frame.preExposure.usage & GPUBufferUsage.COPY_SRC) === 0 ||
      frame.viewMatrix.length !== 16 ||
      ![...frame.cameraPosition, ...Array.from(frame.viewMatrix)].every((value) =>
        Number.isFinite(Math.fround(value))
      )
    ) {
      throw new RangeError("NativeSurface requires finite camera and a GPU pre-exposure product");
    }
    for (const image of [
      frame.visibility,
      frame.depth,
      ...(frame.background ? [frame.background] : []),
      ...(frame.reactive ? [frame.reactive] : [])
    ]) {
      if (image.width !== frame.width || image.height !== frame.height || image.depthOrArrayLayers !== 1) {
        throw new RangeError("Native Surface input products must share the render extent");
      }
    }
    if (
      frame.visibility.format !== "rg32uint" ||
      frame.depth.format !== "depth32float" ||
      (frame.background && frame.background.format !== "rgba16float") ||
      (frame.reactive && frame.reactive.format !== "rgba8unorm")
    ) {
      throw new RangeError("Native Surface winner/Aux formats violate their consumer contract");
    }
    for (const image of [frame.visibility, frame.depth]) {
      if ((image.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) {
        throw new RangeError("NativeSurface sampled input products require TEXTURE_BINDING usage");
      }
    }
    if (frame.background && (frame.background.usage & GPUTextureUsage.COPY_SRC) === 0) {
      throw new RangeError("NativeSurface background initialization image requires COPY_SRC usage");
    }
    if (
      frame.reactive !== undefined &&
      (frame.reactive.usage & (GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)) !==
        (GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)
    ) {
      throw new RangeError(
        "NativeSurface reactive product requires STORAGE_BINDING and RENDER_ATTACHMENT usage"
      );
    }
    const geometry = frame.geometry;
    if (geometry.banks.length < 1 || geometry.banks.length > 4) {
      throw new Error("Virtual Geometry requires 1 to 4 resident geometry banks");
    }
    for (const buffer of [
      geometry.completion,
      geometry.residentClusters,
      geometry.instances,
      ...(geometry.sourceInstances ? [geometry.sourceInstances] : []),
      frame.publication.data,
      ...geometry.banks
    ]) {
      if (
        buffer.size < 4 ||
        buffer.size > Number(this.device.limits.maxStorageBufferBindingSize) ||
        (buffer.usage & GPUBufferUsage.STORAGE) === 0
      ) {
        throw new RangeError("NativeSurface borrowed GPU data requires STORAGE usage");
      }
    }
    const bins = frame.publication.bins;
    if (
      bins.length !== frame.routes.length ||
      bins.some(
        (bin, index) =>
          bin.programIndex !== frame.routes[index]!.programIndex ||
          bin.bindingSet !== frame.routes[index]!.bindingSet
      )
    ) {
      throw new Error("NativeSurface routes must cover the complete publication bins in order");
    }
    for (const route of frame.routes) {
      if (!route.frameInputs.every(Number.isFinite)) {
        throw new RangeError("Native frame inputs must contain finite values");
      }
    }
  }

  /** Verify the compiled physical profile before allocating an extent candidate. */
  private validateProfiles(frame: NativeSurfaceFrame): void {
    const anyMicroVis = frame.routes.some(
      (route) => frame.publication.descriptor(route.programIndex).microVisAttr === true
    );
    const compact = frame.publication.bins.length > 1 || anyMicroVis;
    const settingsBytes = NATIVE_SURFACE_SETTINGS_BYTES;
    if (
      settingsBytes > this.device.limits.maxUniformBufferBindingSize ||
      settingsBytes > Number(this.device.limits.maxBufferSize)
    ) {
      throw new RangeError("NativeSurface frame settings exceed negotiated uniform limits");
    }
    for (const route of frame.routes) {
      const descriptor = frame.publication.descriptor(route.programIndex);
      if (
        descriptor.groups.length !== 4 ||
        descriptor.workgroupSize !== 64 ||
        descriptor.entryPoint !== "main"
      ) {
        throw new Error("NativeSurface requires its complete four-group native shader profile");
      }
      const isDeferred = descriptor.deferredLighting !== undefined;
      const isMicroVis = descriptor.microVisAttr === true;
      const geometry = descriptor.groups[0]!;
      const lighting = descriptor.groups[1]!;
      const material = descriptor.groups[2]!;
      const bankBindings = Array.from({ length: frame.geometry.banks.length }, (_, i) => 11 + i);
      const usesColdInstances = geometry.some((entry) => entry.binding === 16);
      const usesFrameInstances = geometry.some((entry) => entry.binding === 4);
      if (usesColdInstances && frame.geometry.sourceInstances === undefined) {
        throw new Error("NativeSurface route requiring cold source instances must provide sourceInstances");
      }
      const geometryBindings = isMicroVis
        ? [
            0,
            1,
            OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING,
            ...(usesFrameInstances ? [4] : []),
            OPAQUE_DEFERRED_RT0_BINDING,
            OPAQUE_DEFERRED_RT1_BINDING,
            OPAQUE_DEFERRED_RT2_BINDING,
            OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
            SSSR_LOBE_COMPUTE_BINDING,
            ...(usesColdInstances ? [16] : []),
            18
          ]
        : [
            0,
            1,
            2,
            ...(isDeferred ? [OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING] : []),
            4,
            5,
            ...(isDeferred
              ? [
                  OPAQUE_DEFERRED_RT0_BINDING,
                  OPAQUE_DEFERRED_RT1_BINDING,
                  OPAQUE_DEFERRED_RT2_BINDING,
                  OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
                  SSSR_LOBE_COMPUTE_BINDING,
                  18
                ]
              : [7]),
            ...(this.reactive && !isDeferred ? [8] : []),
            ...bankBindings,
            ...(usesColdInstances ? [16] : [])
          ];
      const usesVt = frame.publication.entries.some(
        (entry) => entry.programIndex === route.programIndex && entry.program.virtualTextures
      );
      const usesWind = material.some(
        (entry) => entry.binding === 5 || entry.binding === 6 || entry.binding === 7
      );
      const materialBindings = [
        0,
        3,
        4,
        ...(usesVt ? [1] : []),
        ...(compact ? [2] : []),
        ...(usesWind ? [5, 6, 7] : [])
      ];
      if (
        geometry.length !== geometryBindings.length ||
        geometryBindings.some((binding) => !geometry.some((entry) => entry.binding === binding)) ||
        material.length !== materialBindings.length ||
        materialBindings.some((binding) => !material.some((entry) => entry.binding === binding))
      ) {
        throw new Error(
          "NativeSurface dense/compact, reactive or Product shader profile is incompatible with its resources"
        );
      }
      if (lighting.every((entry) => entry.binding === 2 || entry.binding === 9) !== route.unlit) {
        throw new Error("NativeSurface Unlit route must match the compiled lighting profile");
      }
      const geoReadStorageBindings = isMicroVis
        ? [1, ...(usesFrameInstances ? [4] : []), ...(usesColdInstances ? [16] : [])]
        : [1, 2, 4, ...bankBindings, ...(usesColdInstances ? [16] : [])];
      for (const [group, bindings, type] of [
        [geometry, [0], "uniform"],
        [geometry, geoReadStorageBindings, "read-only-storage"],
        [
          geometry,
          isDeferred ? [OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING, OPAQUE_DEFERRED_CLOSURE_POOL_BINDING] : [],
          "storage"
        ],
        [material, [0, ...(compact ? [2] : [])], "read-only-storage"],
        [material, usesVt ? [1] : [], "storage"],
        [material, [3, 4, ...(usesWind ? [5] : [])], "uniform"]
      ] as const) {
        for (const binding of bindings) {
          if (group.find((entry) => entry.binding === binding)?.buffer?.type !== type) {
            throw new Error("NativeSurface native buffer access does not match its binding ABI");
          }
        }
      }
      if (
        usesWind &&
        (material.find((entry) => entry.binding === 6)?.texture?.sampleType !== "float" ||
          material.find((entry) => entry.binding === 7)?.sampler?.type !== "filtering")
      ) {
        throw new Error("NativeSurface wind bindings do not match GlobalWindField ABI");
      }
      if (usesWind && (frame.wind ?? this.graphics?.globalWind.bindings) === undefined) {
        throw new Error("Wind-animated NativeSurface route requires GlobalWindField bindings");
      }
      if (
        (!isMicroVis && geometry.find((entry) => entry.binding === 5)?.texture?.sampleType !== "uint") ||
        (!isDeferred && geometry.find((entry) => entry.binding === 7)?.storageTexture?.format !== "rgba16float") ||
        (isDeferred &&
          (geometry.find((entry) => entry.binding === OPAQUE_DEFERRED_RT0_BINDING)?.storageTexture?.format !==
            OPAQUE_DEFERRED_RT0_FORMAT ||
            geometry.find((entry) => entry.binding === OPAQUE_DEFERRED_RT1_BINDING)?.storageTexture?.format !==
              OPAQUE_DEFERRED_RT1_FORMAT ||
            geometry.find((entry) => entry.binding === OPAQUE_DEFERRED_RT2_BINDING)?.storageTexture?.format !==
              OPAQUE_DEFERRED_RT2_FORMAT ||
            geometry.find((entry) => entry.binding === SSSR_LOBE_COMPUTE_BINDING)?.storageTexture?.format !==
              sssrLobeFormat(frame.reflectionF90===true))) ||
        (this.reactive &&
          !isDeferred &&
          geometry.find((entry) => entry.binding === 8)?.storageTexture?.format !== "rgba8unorm")
      ) {
        throw new Error("NativeSurface native image bindings do not match winner/HDR/reactive formats");
      }
      let storageBuffers = 0;
      let uniforms = 0;
      let sampled = 0;
      let storageTextures = 0;
      let samplers = 0;
      for (const group of descriptor.groups) {
        if (group.length > this.device.limits.maxBindingsPerBindGroup) {
          throw new RangeError("NativeSurface binding group exceeds negotiated limits");
        }
        for (const entry of group) {
          if (entry.buffer !== undefined) {
            if (entry.buffer.type === "uniform") {
              uniforms++;
            } else {
              storageBuffers++;
            }
          }
          if (entry.texture !== undefined) {
            sampled++;
          }
          if (entry.storageTexture !== undefined) {
            storageTextures++;
          }
          if (entry.sampler !== undefined) {
            samplers++;
          }
        }
      }
      if (
        descriptor.groups.length > this.device.limits.maxBindGroups ||
        storageBuffers > this.device.limits.maxStorageBuffersPerShaderStage ||
        uniforms > this.device.limits.maxUniformBuffersPerShaderStage ||
        sampled > this.device.limits.maxSampledTexturesPerShaderStage ||
        storageTextures > this.device.limits.maxStorageTexturesPerShaderStage ||
        samplers > this.device.limits.maxSamplersPerShaderStage
      ) {
        throw new RangeError("NativeSurface complete shader resources exceed negotiated limits");
      }
      const program = frame.publication.entries.find(
        (entry) => entry.programIndex === route.programIndex
      )!.program;
      const inputBytes = Math.max(16, program.inputCount * 16);
      let requiredInputs = 0;
      program.inputs.forEach((input, index) => {
        if (input.domain === "dynamic" || input.domain === "nonlocal") {
          requiredInputs = (index + 1) * 16;
        }
      });
      if (
        route.frameInputs.byteLength % 16 !== 0 ||
        route.frameInputs.byteLength < requiredInputs ||
        route.frameInputs.byteLength > inputBytes ||
        inputBytes > this.device.limits.maxUniformBufferBindingSize ||
        inputBytes > Number(this.device.limits.maxBufferSize)
      ) {
        throw new RangeError("NativeSurface frame inputs must cover the compiled dynamic input profile");
      }
      this.validateEntries(
        lighting.filter((entry) => entry.binding !== 4),
        frame.lightingEntries.filter(
          (entry) => entry.binding !== 4 && lighting.some((expected) => expected.binding === entry.binding)
        )
      );
      this.validateEntries(descriptor.groups[3]!, route.materialEntries);
    }
  }

  private validateEntries(
    layout: readonly GPUBindGroupLayoutEntry[],
    entries: readonly GPUBindGroupEntry[]
  ): void {
    if (
      entries.length !== layout.length ||
      new Set(entries.map((entry) => entry.binding)).size !== entries.length
    ) {
      throw new Error(
        `NativeSurface binding resources must exactly cover their compiled profile: layout [${layout
          .map((entry) => entry.binding)
          .join(",")}] vs resources [${entries.map((entry) => entry.binding).join(",")}]`
      );
    }
    for (const expected of layout) {
      const actual = entries.find((entry) => entry.binding === expected.binding);
      if (actual === undefined) {
        throw new Error("NativeSurface binding resources omit a compiled input");
      }
      if (expected.buffer !== undefined) {
        const resource = actual.resource as GPUBufferBinding;
        const uniform = expected.buffer.type === "uniform";
        const usage = uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE;
        const offset = resource.offset ?? 0;
        const size = resource.size ?? (resource.buffer?.size ?? 0) - offset;
        const alignment = uniform
          ? this.device.limits.minUniformBufferOffsetAlignment
          : this.device.limits.minStorageBufferOffsetAlignment;
        const limit = uniform
          ? this.device.limits.maxUniformBufferBindingSize
          : this.device.limits.maxStorageBufferBindingSize;
        if (
          resource.buffer === undefined ||
          (resource.buffer.usage & usage) === 0 ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset % alignment !== 0 ||
          !Number.isSafeInteger(size) ||
          size < Math.max(4, expected.buffer.minBindingSize ?? 0) ||
          size % 4 !== 0 ||
          size > Number(limit) ||
          offset + size > resource.buffer.size
        ) {
          throw new RangeError(
            "NativeSurface borrowed buffer binding violates its size, access or alignment profile"
          );
        }
      }
    }
  }

  private reusableAllocation(frame: NativeSurfaceFrame): ExtentAllocation | null {
    const allocation = this.state?.allocation;
    const deferredProfile = frame.routes
      .map((route) => frame.publication.descriptor(route.programIndex).deferredLighting)
      .find((profile) => profile !== undefined);
    const needDeferred = deferredProfile !== undefined;
    const needDeferredExt = needDeferred && frame.hasDeferredExtended !== false;
    const needDeferredSlab2 = needDeferredExt && frame.hasDeferredSlab1 !== false && (frame.hasDeferredSlab2 ?? frame.hasDeferredTranslucency ?? true);
    const needLocalDirect = deferredProfile?.localLights === true;
    const needMicroVis = frame.routes.some(
      (route) => frame.publication.descriptor(route.programIndex).microVisAttr === true
    );
    const needMicroCap = needMicroVis ? microVisAttrChunkCapacityForExtent(frame.width, frame.height) : 0;
    if (
      allocation !== undefined &&
      allocation.width === frame.width &&
      allocation.height === frame.height &&
      allocation.bins.plan.windowTiles[0] === Math.ceil(frame.width / 8) &&
      allocation.bins.plan.windowTiles[1] === Math.ceil(frame.height / 8) &&
      allocation.publication === frame.publication &&
      allocation.borrowedOutput === (frame.output !== undefined) &&
      allocation.microChunkCapacity === needMicroCap &&
      (needDeferred
        ? allocation.deferredGbuf !== undefined &&
          allocation.deferredGbuf === this.ownedDeferredGbuf?.gbuf &&
          (allocation.deferredGbuf.closurePool !== null) === needDeferredExt &&
          (allocation.deferredGbuf.closurePoolPlan.slab2Cap > 0) === needDeferredSlab2 &&
          (allocation.deferredGbuf.closurePoolPlan.eonBytes > 0) === (needDeferredExt && frame.hasDeferredEon !== false) &&
          (allocation.deferredGbuf.closurePoolPlan.slab1Cap > 0) === (needDeferredExt && frame.hasDeferredSlab1 !== false) &&
          (allocation.deferredGbuf.closurePoolPlan.f90TailWordBase>0)===(needDeferredExt&&frame.hasDeferredF90Tail===true)&&
          allocation.deferredGbuf.reflectionLobesFormat===sssrLobeFormat(frame.reflectionF90===true)&&
          (allocation.deferredGbuf.reflectionLobes !== null) === (needDeferredExt && frame.publishReflectionLobes === true) &&
          (allocation.deferredGbuf.rt3Aux !== null) === frame.publication.hasConstExtMrt
        : allocation.deferredGbuf === undefined) &&
      (allocation.deferredLocalDirect !== undefined) === needLocalDirect
    ) {
      return allocation;
    }
    return null;
  }

  private createState(frame: NativeSurfaceFrame, identity: readonly unknown[]): ExtentState {
    const previous = this.reusableAllocation(frame);
    const bins = this.tiles.bins;
    const resources: GPUBuffer[] = previous?.resources ?? [];
    let allocation: ExtentAllocation | null = previous;
    let hdr: GPUTexture | null = null;
    let deferredGbuf: DeferredGbufSet | undefined;
    let deferredLocalDirect: GPUTexture | undefined;
    const buffer = (size: number, values?: Uint32Array): GPUBuffer => {
      const result = this.device.createBuffer({
        label: "NativeSurface/frame uniforms",
        size,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: values !== undefined
      });
      resources.push(result);
      this.track(result, "buffer", size);
      if (values !== undefined) {
        new Uint32Array(result.getMappedRange()).set(values);
        result.unmap();
      }
      return result;
    };
    try {
      const settings =
        previous?.settings ??
        buffer(NATIVE_SURFACE_SETTINGS_BYTES);
      const shadingView = previous?.shadingView ?? buffer(16);
      const deferredProfile = frame.routes
        .map((route) => frame.publication.descriptor(route.programIndex).deferredLighting)
        .find((profile) => profile !== undefined);
      if (deferredProfile !== undefined) {
        const needExt = frame.hasDeferredExtended !== false;
        const needSlab2 = needExt && (frame.hasDeferredSlab2 ?? frame.hasDeferredTranslucency ?? true);
        deferredGbuf = this.ensureOwnedDeferredGbuf(frame.width, frame.height, needExt, needSlab2, frame.publishReflectionLobes, {hasEon:frame.hasDeferredEon!==false,hasSlab1:frame.hasDeferredSlab1!==false,hasF90Tail:frame.hasDeferredF90Tail===true,reflectionF90:frame.reflectionF90===true,hasConstExtMrt:frame.publication.hasConstExtMrt,needsMrtStorage:frame.skipVisBufferShading!==true,needsReflectionLobesClear:frame.hasDeferredIndependent===true||frame.reflectionF90===true}).gbuf;
      }
      deferredLocalDirect = previous?.deferredLocalDirect;
      if (deferredProfile?.localLights && deferredLocalDirect === undefined) {
        const localDirectBytes = frame.width * frame.height * OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES;
        deferredLocalDirect = this.device.createTexture({
          label: "NativeSurface/deferred local direct FP16",
          size: [frame.width, frame.height],
          format: "rgba16float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
        });
        this.track(deferredLocalDirect, "texture", localDirectBytes);
      }
      hdr =
        previous?.ownedHdr ??
        frame.output ??
        this.device.createTexture({
          label: "NativeSurface/HDR",
          size: [frame.width, frame.height],
          format: "rgba16float",
          usage:
            GPUTextureUsage.STORAGE_BINDING |
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_SRC |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.RENDER_ATTACHMENT
        });
      if (previous === null && hdr !== frame.output) {
        this.track(hdr, "texture", frame.width * frame.height * 8);
      }
      const hasMicroVis = frame.routes.some(
        (route) => frame.publication.descriptor(route.programIndex).microVisAttr === true
      );
      const microChunkCap = hasMicroVis ? bins.plan.microChunkCapacity : 0;
      const microChunkCount = hasMicroVis ? bins.plan.microChunkCount : 0;
      const microMaterialRouteCount = microChunkCount * frame.routes.length;
      const hasMicroMaterialReplay = (deferredGbuf?.closurePoolPlan.maxWaves ?? 0) > 1;
      let microVisAttrBuffer = previous?.microVisAttrBuffer;
      let microChunkUniforms = previous?.microChunkUniforms;
      let microChunkUniformsWave = previous?.microChunkUniformsWave;
      let microRouteConstants = previous?.microRouteConstants;
      let waveMicroQueueSettings = previous?.waveMicroQueueSettings;
      const metadataWords = frame.publication.bins.length * NATIVE_EXECUTION_BIN_WORDS;
      const chunkTableOffset = bins.plan.microChunkTableOffset;
      if (hasMicroVis && microChunkCap > 0 && microChunkCount > 0 && bins.queue !== null) {
        if (microVisAttrBuffer === undefined) {
          const microBytes = microChunkCap * MICRO_VIS_ATTR_RECORD_BYTES;
          microVisAttrBuffer = this.device.createBuffer({
            label: "NativeSurface/MicroVisAttr transient records",
            size: microBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
          });
          resources.push(microVisAttrBuffer);
          this.track(microVisAttrBuffer, "buffer", microBytes);
        }
        if (microChunkUniforms === undefined) {
          const chunkWords = new Uint32Array(microChunkCount * 64);
          for (let c = 0; c < microChunkCount; c++) {
            chunkWords.set([c, c * microChunkCap, metadataWords, chunkTableOffset], c * 64);
          }
          microChunkUniforms = buffer(microChunkCount * 256, chunkWords);
        }
        if (microChunkUniformsWave === undefined) {
          const chunkWaveWords = new Uint32Array(microChunkCount * 64);
          for (let c = 0; c < microChunkCount; c++) {
            chunkWaveWords.set([(c | 0x80000000) >>> 0, c * microChunkCap, metadataWords, chunkTableOffset], c * 64);
          }
          microChunkUniformsWave = buffer(microChunkCount * 256, chunkWaveWords);
        }
        if (microRouteConstants === undefined) {
          const rcWords = packNativeMicroMaterialRoutes(microChunkCount, frame.routes.length,
            chunkTableOffset, hasMicroMaterialReplay);
          microRouteConstants = buffer(rcWords.byteLength, rcWords);
        }
      }
      if (
        waveMicroQueueSettings === undefined &&
        bins.queue !== null &&
        ((hasMicroVis && microChunkCap > 0 && microChunkCount > 0) ||
          (hasMicroMaterialReplay && frame.routes.length > 1 && this.closureWaveMicroPipelines !== null))
      ) {
        waveMicroQueueSettings = buffer(
          48,
          new Uint32Array([
            frame.width,
            frame.height,
            frame.routes.length,
            metadataWords,
            microChunkCap,
            microChunkCount,
            chunkTableOffset,
            bins.plan.maxGroups,
            bins.plan.pixels,
            0,
            0,
            0
          ])
        );
      }
      const visibilityView = createNativeTextureView(frame.visibility);
      let microVisAttrState: MicroVisAttrState | undefined;
      if (
        hasMicroVis &&
        microVisAttrBuffer !== undefined &&
        microChunkUniforms !== undefined &&
        microChunkUniformsWave !== undefined &&
        waveMicroQueueSettings !== undefined &&
        bins.queue !== null &&
        microChunkCount > 0
      ) {
        const wind = frame.wind ?? this.graphics?.globalWind.bindings;
        const sceneHasWind = frame.publication.rasterClasses.some((rc) => rc.wind === true);
        const useWind =
          sceneHasWind &&
          wind !== undefined &&
          frame.geometry.sourceInstances !== undefined &&
          5 + frame.geometry.banks.length <= Number(this.device.limits.maxStorageBuffersPerShaderStage);
        const microPipe = this.requireMicroVisAttrPipeline(frame.geometry.banks.length, useWind);
        const baseMicroEntries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: settings } },
          { binding: 2, resource: { buffer: frame.geometry.residentClusters } },
          { binding: 3, resource: { buffer: bins.queue } },
          { binding: 4, resource: { buffer: frame.geometry.instances } },
          { binding: 5, resource: visibilityView },
          { binding: 6, resource: { buffer: microVisAttrBuffer } },
          ...frame.geometry.banks.map((bank, i) => ({ binding: 11 + i, resource: { buffer: bank } })),
          ...(useWind
            ? [
                { binding: 16, resource: { buffer: frame.geometry.sourceInstances! } },
                { binding: 17, resource: { buffer: wind!.uniformBuffer } },
                { binding: 18, resource: wind!.textureView },
                { binding: 19, resource: wind!.sampler }
              ]
            : [])
        ];
        const chunkGroups: GPUBindGroup[] = [];
        const waveChunkGroups: GPUBindGroup[] = [];
        for (let c = 0; c < microChunkCount; c++) {
          chunkGroups.push(
            this.bindGroups.create(this.device, {
              layout: microPipe.layout,
              entries: [
                ...baseMicroEntries,
                { binding: 7, resource: { buffer: microChunkUniforms, offset: c * 256, size: 16 } }
              ]
            })
          );
          waveChunkGroups.push(
            this.bindGroups.create(this.device, {
              layout: microPipe.layout,
              entries: [
                ...baseMicroEntries,
                { binding: 7, resource: { buffer: microChunkUniformsWave, offset: c * 256, size: 16 } }
              ]
            })
          );
        }
        microVisAttrState = {
          pipeline: microPipe.pipeline,
          chunkGroups,
          waveChunkGroups,
          chunkCount: microChunkCount,
          waveQueueSettings: waveMicroQueueSettings
        };
      }
      const geometryEntries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: settings } },
        { binding: 1, resource: { buffer: frame.geometry.completion } },
        { binding: 2, resource: { buffer: frame.geometry.residentClusters } },
        { binding: 4, resource: { buffer: frame.geometry.instances } },
        { binding: 5, resource: visibilityView },
        { binding: 7, resource: createNativeTextureView(hdr) }
      ];
      if (deferredGbuf !== undefined) {
        geometryEntries.push(
          { binding: OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING, resource: { buffer: deferredGbuf.closureCtrlBuffer } },
          { binding: OPAQUE_DEFERRED_RT0_BINDING, resource: deferredGbuf.rt0View },
          { binding: OPAQUE_DEFERRED_RT1_BINDING, resource: deferredGbuf.rt1View },
          { binding: OPAQUE_DEFERRED_RT2_BINDING, resource: deferredGbuf.rt2View },
          { binding: SSSR_LOBE_COMPUTE_BINDING, resource: deferredGbuf.reflectionLobesView },
          { binding: OPAQUE_DEFERRED_CLOSURE_POOL_BINDING, resource: { buffer: deferredGbuf.closurePoolBuffer } }
        );
      }
      if (frame.reactive !== undefined) {
        geometryEntries.push({ binding: 8, resource: createNativeTextureView(frame.reactive) });
      }
      frame.geometry.banks.forEach((bank, index) =>
        geometryEntries.push({ binding: 11 + index, resource: { buffer: bank } })
      );
      if (frame.geometry.sourceInstances !== undefined) {
        geometryEntries.push({ binding: 16, resource: { buffer: frame.geometry.sourceInstances } });
      }
      const mipSafetyView =
        frame.mipSafety !== undefined
          ? createNativeTextureView(frame.mipSafety)
          : this.ensureNeutralMipSafetyView();
      geometryEntries.push({ binding: 18, resource: mipSafetyView });
      const microGeometryEntries: GPUBindGroupEntry[] =
        microVisAttrBuffer !== undefined
          ? [
              { binding: 0, resource: { buffer: settings } },
              { binding: 1, resource: { buffer: microVisAttrBuffer } },
              { binding: 4, resource: { buffer: frame.geometry.instances } },
              ...(deferredGbuf !== undefined
                ? [
                    { binding: OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING, resource: { buffer: deferredGbuf.closureCtrlBuffer } },
                    { binding: OPAQUE_DEFERRED_RT0_BINDING, resource: deferredGbuf.rt0View },
                    { binding: OPAQUE_DEFERRED_RT1_BINDING, resource: deferredGbuf.rt1View },
                    { binding: OPAQUE_DEFERRED_RT2_BINDING, resource: deferredGbuf.rt2View },
                    { binding: SSSR_LOBE_COMPUTE_BINDING, resource: deferredGbuf.reflectionLobesView },
                    { binding: OPAQUE_DEFERRED_CLOSURE_POOL_BINDING, resource: { buffer: deferredGbuf.closurePoolBuffer } }
                  ]
                : []),
              ...(frame.geometry.sourceInstances !== undefined
                ? [{ binding: 16, resource: { buffer: frame.geometry.sourceInstances } }]
                : []),
              { binding: 18, resource: mipSafetyView }
            ]
          : [];
      const lightingEntries = [
        ...frame.lightingEntries.filter((entry) => entry.binding !== 4),
        { binding: 4, resource: { buffer: shadingView } }
      ];
      const routes: RouteState[] = [];
      const useWaveBinQueue =
        bins.queue !== null &&
        bins.scratch !== null &&
        this.closureWaveMicroPipelines !== null &&
        waveMicroQueueSettings !== undefined &&
        frame.routes.length > 1;
      const waveRouteMode = useWaveBinQueue ? 2 : 1;
      frame.routes.forEach((route, bin) => {
        const pipeline = frame.publication.pipeline(route.programIndex);
        const descriptor = frame.publication.descriptor(route.programIndex);
        const isMicroVis = descriptor.microVisAttr === true;
        if (isMicroVis && (microRouteConstants === undefined || microChunkCount <= 0 || bins.queue === null)) {
          throw new Error(
            "NativeSurface microVisAttr route requires compact NativeExecutionBins with non-zero microAttrChunkCapacity"
          );
        }
        const constants =
          previous?.routeBuffers[bin]!.constants ?? buffer(16, new Uint32Array([bin, 0, 0, 0]));
        const waveConstants =
          previous?.routeBuffers[bin]!.waveConstants ?? buffer(16, new Uint32Array([bin, 0, 0, waveRouteMode]));
        const program = frame.publication.entries.find(
          (entry) => entry.programIndex === route.programIndex
        )!.program;
        const inputs = previous?.routeBuffers[bin]!.inputs ?? buffer(Math.max(16, program.inputCount * 16));
        const entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: frame.publication.data } },
          { binding: 3, resource: { buffer: constants } },
          { binding: 4, resource: { buffer: inputs } }
        ];
        if (program.virtualTextures) {
          if (!frame.virtualFeedback) {
            throw new Error("Native VT program requires its frame feedback owner");
          }
          entries.push({ binding: 1, resource: { buffer: frame.virtualFeedback } });
        }
        if (bins.queue !== null) {
          entries.push({ binding: 2, resource: { buffer: bins.queue } });
        }
        const wind = frame.wind ?? this.graphics?.globalWind.bindings;
        if (descriptor.groups[2]!.some((entry) => entry.binding === 5)) {
          if (wind === undefined) {
            throw new Error("Wind-animated NativeSurface route requires GlobalWindField bindings");
          }
          entries.push(
            { binding: 5, resource: { buffer: wind.uniformBuffer } },
            { binding: 6, resource: wind.textureView },
            { binding: 7, resource: wind.sampler }
          );
        }
        const skipComputeRoutes = frame.skipVisBufferShading === true;
        const geoSource = isMicroVis ? microGeometryEntries : geometryEntries;
        const groups = skipComputeRoutes
          ? []
          : [
              this.bindGroups.create(this.device, {
                layout: pipeline.layouts[0]!,
                entries: geoSource.filter((entry) => descriptor.groups[0]!.some((expected) => expected.binding === entry.binding))
              }),
              this.bindGroups.create(this.device, {
                layout: pipeline.layouts[1]!,
                entries: lightingEntries.filter((entry) =>
                  descriptor.groups[1]!.some((expected) => expected.binding === entry.binding)
                )
              }),
              this.bindGroups.create(this.device, { layout: pipeline.layouts[2]!, entries }),
              this.bindGroups.create(this.device, {
                layout: pipeline.layouts[3]!,
                entries: route.materialEntries
              })
            ];
        let chunkGroups: GPUBindGroup[] | undefined;
        let waveMaterialChunkGroups: GPUBindGroup[] | undefined;
        let waveMaterialChunkFeedback: RouteState["waveMaterialChunkFeedback"];
        let chunkFeedback:
          | ReadonlyArray<Readonly<{ layout: GPUBindGroupLayout; entries: readonly GPUBindGroupEntry[] }>>
          | undefined;
        if (isMicroVis && !skipComputeRoutes) {
          const binCount = frame.routes.length;
          chunkGroups = [];
          const fbList: Array<Readonly<{ layout: GPUBindGroupLayout; entries: readonly GPUBindGroupEntry[] }>> = [];
          const waveFbList: typeof fbList = [];
          if (hasMicroMaterialReplay && !route.unlit) waveMaterialChunkGroups = [];
          for (let c = 0; c < microChunkCount; c++) {
            const cEntries = entries.map((e) =>
              e.binding === 3
                ? {
                    binding: 3,
                    resource: { buffer: microRouteConstants!, offset: (c * binCount + bin) * 256, size: 16 }
                  }
                : e
            );
            chunkGroups.push(this.bindGroups.create(this.device, { layout: pipeline.layouts[2]!, entries: cEntries }));
            if (waveMaterialChunkGroups) {
              const replayEntries = cEntries.map((e) => e.binding === 3 ? {
                binding: 3,
                resource: { buffer: microRouteConstants!, offset: (microMaterialRouteCount + c * binCount + bin) * 256, size: 16 }
              } : e);
              waveMaterialChunkGroups.push(this.bindGroups.create(this.device, { layout: pipeline.layouts[2]!, entries: replayEntries }));
              if (program.virtualTextures) waveFbList.push({ layout: pipeline.layouts[2]!, entries: replayEntries.filter(e => e.binding !== 1) });
            }
            if (program.virtualTextures) {
              fbList.push({
                layout: pipeline.layouts[2]!,
                entries: cEntries.filter((e) => e.binding !== 1)
              });
            }
          }
          if (program.virtualTextures) {
            chunkFeedback = fbList;
            if (waveMaterialChunkGroups) waveMaterialChunkFeedback = waveFbList;
          }
        }
        const waveEntries = entries.map((e) =>
          e.binding === 3 ? { binding: 3, resource: { buffer: waveConstants } } : e
        );
        const waveGroup2 = !skipComputeRoutes && !isMicroVis && !route.unlit && deferredGbuf !== undefined
          ? this.bindGroups.create(this.device, { layout: pipeline.layouts[2]!, entries: waveEntries })
          : undefined;
        routes.push({
          pipeline: pipeline.pipeline,
          groups,
          constants,
          waveConstants,
          ...(waveGroup2 !== undefined ? { waveGroup2 } : {}),
          inputs,
          unlit: route.unlit,
          microVisAttr: isMicroVis,
          ...(chunkGroups ? { chunkGroups } : {}),
          ...(waveMaterialChunkGroups ? { waveMaterialChunkGroups } : {}),
          ...(waveMaterialChunkFeedback ? { waveMaterialChunkFeedback } : {}),
          ...(chunkFeedback ? { chunkFeedback } : {}),
          ...(!skipComputeRoutes && program.virtualTextures && !isMicroVis
            ? {
                feedback: {
                  layout: pipeline.layouts[2]!,
                  entries: entries.filter((entry) => entry.binding !== 1)
                },
                ...(waveGroup2 !== undefined
                  ? {
                      waveFeedback: {
                        layout: pipeline.layouts[2]!,
                        entries: waveEntries.filter((entry) => entry.binding !== 1)
                      }
                    }
                  : {})
              }
            : {})
        });
      });
      allocation ??= {
        deferredGbuf,
        deferredLocalDirect,
        microVisAttrBuffer,
        microChunkUniforms,
        microChunkUniformsWave,
        microRouteConstants,
        waveMicroQueueSettings,
        microChunkCapacity: microChunkCap,
        width: frame.width,
        height: frame.height,
        publication: frame.publication,
        borrowedOutput: frame.output !== undefined,
        bins,
        settings,
        shadingView,
        resources,
        routeBuffers: routes.map(({ constants, waveConstants, inputs }) => ({ constants, waveConstants, inputs })),
        ownedHdr: frame.output === undefined ? hdr : null,
        references: 0
      };
      allocation.references++;
      return {
        geometry: frame.geometry,
        visibility: frame.visibility,
        depth: frame.depth,
        deferredProfile,
        deferredGbuf,
        deferredLocalDirect,
        microVisAttr: microVisAttrState,
        deferredLightingEntries: lightingEntries,
        allocation,
        width: frame.width,
        height: frame.height,
        publication: frame.publication,
        bins,
        hdr,
        ownsHdr: frame.output === undefined,
        settings,
        shadingView,
        preExposure: frame.preExposure,
        camera: frame.camera,
        generationSource: frame.generationSource,
        resources,
        routes,
        identity,
        background: frame.background,
        reactive: frame.reactive,
        wind: frame.wind ?? this.graphics?.globalWind.bindings,
        skipVisBufferShading: frame.skipVisBufferShading
      };
    } catch (error) {
      if (previous !== null) {
        throw error;
      }
      if (hdr !== frame.output) {
        if (hdr) {
          this.releaseResource(hdr);
        }
      }
      resources.forEach((resource) => this.releaseResource(resource));
      if (deferredLocalDirect !== undefined) {
        this.releaseResource(deferredLocalDirect);
      }
      throw error;
    }
  }

  /** Pass 1 (G-Buffer-First): initialize targets and shade material bins into `deferred_gbuf` (or direct HDR for unlit/diagnostic). */
  encodeGBuffer(encoder: GPUCommandEncoder): void {
    if (!this.prepared || this.gbufferEncoded || this.encoded || this.preparedState === null) {
      throw new Error("NativeSurface.encodeGBuffer requires one encoding of a prepared frame");
    }
    const state = this.preparedState;
    this.deferredLighting.clearPrepassHalfResGi();
    this.tiles.assertEncoded();
    if (state.deferredGbuf !== undefined) {
      this.initializeReflectionLobes(encoder, state.deferredGbuf);
      // Pass 1 stamps a 7-bit frame tag into RT2.y[25..31] (bit 24 is ReceivesShadow);
      // hardware-clear 8 B/px RT2 only on fresh allocation, reset, or 128-frame epoch wraparound (99.2% skipped).
      const gbufSlot = this.ownedDeferredGbuf;
      const last = gbufSlot !== null && gbufSlot.gbuf === state.deferredGbuf ? gbufSlot.lastFrameIndex : -1;
      const cur = this.currentFrameIndex;
      const alreadyCleared = this.scheme2bClearedFrameIndex === cur;
      const needsClear =
        !alreadyCleared && (last < 0 || cur <= last || (cur >>> 7) !== (last >>> 7));
      if (needsClear) {
        const clearGbuf = beginNativeRenderPass(encoder, 192, {
          label: "NativeSurface/SplitMRT RT2 tag epoch clear",
          colorAttachments: [
            {
              view: state.deferredGbuf.rt2View,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 0 }
            }
          ]
        });
        clearGbuf.end();
      }
      if (gbufSlot !== null && gbufSlot.gbuf === state.deferredGbuf) {
        gbufSlot.lastFrameIndex = cur;
      }
      if (
        state.deferredGbuf.closurePool !== null &&
        state.deferredGbuf.closureCtrl !== null
      ) {
        // R0.19: Zero atomic cursors [0..3], per-tile state/spill region in ctrl, and 32 B/tile pure-POPC headers
        // (skipped when Scheme 2B TileClosurePreAlloc already cleared and populated Wave 0 headers for this frame).
        const plan = state.deferredGbuf.closurePoolPlan;
        const needSlabPrealloc=this.scheme2bClosureClearedFrameIndex !== cur;
        const finalEon=plan.eonBytes>0&&state.publication.hasConstantDeferredEon&&!captureAmortizationOff("revert.m1-openpbr-closure");
        if(needSlabPrealloc){
          encoder.clearBuffer(state.deferredGbuf.closureCtrl, 0, 16);
          encoder.clearBuffer(
            state.deferredGbuf.closureCtrl,
            SPARSE_CLOSURE_CTRL_META_WORDS * 4,
            plan.ctrlHeadClearBytes
          );
          encoder.clearBuffer(
            state.deferredGbuf.closurePool,
            SPARSE_CLOSURE_POOL_META_BYTES,
            plan.headerClearBytes
          );
        }
        // Visibility is now final, including HW recovery and SW merge. If geometry
        // already preallocated Slabs, only publish EON (leave its wave state intact).
        const preallocSlab=needSlabPrealloc&&plan.slab1Cap>0;
        const exactF90 = state.deferredGbuf.reflectionLobesFormat === SSSR_LOBE_F90_FORMAT;
        const constExtPipe =
          state.publication.hasConstExtMrt &&
          state.deferredGbuf.rt3AuxView !== null &&
          state.publication.constClosureBuffer !== null
            ? (this.closurePreAllocConstExtPipelines.get(exactF90) ?? null)
            : null;
        if (state.publication.hasConstExtMrt && constExtPipe === null) {
          void this.prepareClosurePreAllocConstExtPipeline(exactF90).catch(() => undefined);
        }
        if ((preallocSlab || finalEon) && (constExtPipe !== null || this.closurePreAllocPipeline !== null)) {
          const settingsBuf = this.obtainClosurePreAllocSettingsBuffer();
          const emissiveDisabled = this.currentLightingMode !== 0 && this.currentLightingMode !== 8;
          this.closurePreAllocWords[0] = state.width;
          this.closurePreAllocWords[1] = state.height;
          this.closurePreAllocWords[2] = plan.tilesX;
          this.closurePreAllocWords[3] =
            (plan.tilesY |
              (finalEon ? 0x80000000 : 0) |
              (preallocSlab ? 0 : 0x40000000) |
              (emissiveDisabled ? 0x20000000 : 0)) >>>
            0;
          this.device.queue.writeBuffer(settingsBuf, 0, this.closurePreAllocWords);
          const preAllocPass = beginNativeComputePass(encoder, 376, {
            label: constExtPipe !== null ? "NativeSurface/TileClosurePreAlloc (ConstExt)" : "NativeSurface/TileClosurePreAlloc"
          });
          if (constExtPipe !== null) {
            const preAllocBg = this.bindGroups.create(this.device, {
              layout: constExtPipe.layout,
              entries: [
                { binding: 0, resource: { buffer: settingsBuf } },
                { binding: 1, resource: createNativeTextureView(state.visibility) },
                { binding: 2, resource: { buffer: state.geometry.instances } },
                { binding: 3, resource: { buffer: state.publication.rasterDirectory } },
                { binding: 4, resource: { buffer: state.deferredGbuf.closurePool } },
                { binding: 5, resource: { buffer: state.deferredGbuf.closureCtrl } },
                { binding: 6, resource: state.deferredGbuf.rt3AuxView! },
                { binding: 7, resource: { buffer: state.publication.constClosureBuffer! } },
                { binding: 8, resource: state.deferredGbuf.reflectionLobesView }
              ]
            });
            preAllocPass.setPipeline(constExtPipe.preAlloc);
            preAllocPass.setBindGroup(0, preAllocBg);
          } else {
            const preAllocBg = this.bindGroups.create(this.device, {
              layout: this.closurePreAllocPipeline!.layout,
              entries: [
                { binding: 0, resource: { buffer: settingsBuf } },
                { binding: 1, resource: createNativeTextureView(state.visibility) },
                { binding: 2, resource: { buffer: state.geometry.instances } },
                { binding: 3, resource: { buffer: state.publication.rasterDirectory } },
                { binding: 4, resource: { buffer: state.deferredGbuf.closurePool } },
                { binding: 5, resource: { buffer: state.deferredGbuf.closureCtrl } }
              ]
            });
            preAllocPass.setPipeline(this.closurePreAllocPipeline!.pipeline);
            preAllocPass.setBindGroup(0, preAllocBg);
          }
          preAllocPass.dispatchWorkgroups(plan.tilesX, plan.tilesY, 1);
          preAllocPass.end();
        }
      }
    }
    encoder.copyBufferToBuffer(state.preExposure, 0, state.settings, 60, 4);
    encoder.copyBufferToBuffer(
      state.camera,
      PACKED_CAMERA_TYPE.fields.find((field) => field.name === "view_projection_matrix_inverse")!.offset,
      state.settings,
      144,
      64
    );
    encoder.copyBufferToBuffer(
      state.camera,
      PACKED_CAMERA_TYPE.fields.find((field) => field.name === "view_projection_matrix")!.offset,
      state.settings,
      208,
      64
    );
    if (state.generationSource !== undefined) {
      encoder.copyBufferToBuffer(
        state.generationSource,
        VIEW_GEOMETRY_CONTROL_OFFSETS.generation,
        state.settings,
        44,
        4
      );
    }
    const target = state.hdr;
    const attachments: GPURenderPassColorAttachment[] = [];
    if (state.background !== undefined) {
      encoder.copyTextureToTexture({ texture: state.background }, { texture: target }, [
        state.width,
        state.height
      ]);
    } else if (
      state.deferredProfile === undefined &&
      (state.bins.queue !== null || state.routes.length === 0 || state.deferredGbuf !== undefined)
    ) {
      attachments.push({
        view: createNativeTextureView(target),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 }
      });
    }
    if (state.reactive !== undefined && state.deferredGbuf === undefined) {
      attachments.push({
        view: createNativeTextureView(state.reactive),
        loadOp: "clear",
        storeOp: "store",
        clearValue: this.finalPixel ? { r: 0, g: 1, b: 0, a: 0 } : { r: 0, g: 0, b: 0, a: 0 }
      });
    }
    if (attachments.length !== 0) {
      const initialize = beginNativeRenderPass(encoder, 192, {
        label: "NativeSurface/HDR and Aux initialization",
        colorAttachments: attachments
      });
      initialize.end();
    }
    const perBin = this.graphics?.diagnosticExperiment.nativeSurfaceBinTiming === true && state.routes.length > 1;
    let pass: GPUComputePassEncoder | null = null;
    if (!state.skipVisBufferShading) {
      if (state.microVisAttr !== undefined && state.bins.queue !== null) {
        const micro = state.microVisAttr;
        // Card G.2 Roofline: fuse all chunk interpolate + shade dispatches into ONE single compute pass
        // (WebGPU guarantees storage buffer synchronization between consecutive dispatches within a pass),
        // eliminating 15 redundant beginComputePass/end + query drains (~0.34 ms saved on empty chunks!).
        if (!perBin) {
          pass = beginNativeComputePass(encoder, 193, {
            label: "NativeSurface/MicroVisAttr + native winner shading"
          });
        }
        for (let c = 0; c < micro.chunkCount; c++) {
          if (perBin) {
            pass?.end();
            pass = beginNativeComputePass(encoder, 193, {
              label: `NativeSurface/MicroVisAttrInterpolate${micro.chunkCount > 1 ? ` chunk ${c}` : ""}`
            });
          }
          pass!.setPipeline(micro.pipeline);
          pass!.setBindGroup(0, micro.chunkGroups[c]!);
          pass!.dispatchWorkgroupsIndirect(state.bins.queue, state.bins.microChunkIndirectOffset(c));
          if (perBin) {
            pass!.end();
            pass = null;
          }

          for (const [bin, route] of state.routes.entries()) {
            if (!route.microVisAttr || !route.chunkGroups) continue;
            if (pass === null || perBin) {
              pass?.end();
              pass = beginNativeComputePass(encoder, 193, {
                label: `NativeSurface/native winner shading${perBin ? ` bin ${bin}` : ""}`
              });
            }
            pass.setPipeline(route.pipeline);
            pass.setBindGroup(0, route.groups[0]!);
            pass.setBindGroup(1, route.groups[1]!);
            pass.setBindGroup(2, route.chunkGroups[c]!);
            pass.setBindGroup(3, route.groups[3]!);
            pass.dispatchWorkgroupsIndirect(state.bins.queue, state.bins.microBinChunkIndirectOffset(c, bin));
          }
        }
      }
      for (const [bin, route] of state.routes.entries()) {
        if (route.microVisAttr) continue;
        if (pass === null || perBin) {
          pass?.end();
          pass = beginNativeComputePass(encoder, 193, { label: `NativeSurface/native winner shading${perBin ? ` bin ${bin}` : ""}` });
        }
        pass.setPipeline(route.pipeline);
        route.groups.forEach((group, index) => pass!.setBindGroup(index, group));
        if (state.bins.queue !== null) {
          pass.dispatchWorkgroupsIndirect(state.bins.queue, state.bins.indirectOffset(bin, 0));
        } else if (this.currentMicroDispatch !== undefined) {
          pass.dispatchWorkgroupsIndirect(
            this.currentMicroDispatch.buffer,
            this.currentMicroDispatch.denseOffset
          );
        } else {
          pass.dispatchWorkgroups(Math.ceil(state.width / 8), Math.ceil(state.height / 8));
        }
      }
      if (pass !== null) {
        pass.end();
      } else if (state.microVisAttr === undefined) {
        beginNativeComputePass(encoder, 193, { label: "NativeSurface/native winner shading" }).end();
      }
    }
    // R0.19: Mirror Wave 0 committed Slab 1/2 counts & wave telemetry into closurePool meta words [10..13].
    if (
      state.deferredGbuf !== undefined &&
      state.deferredGbuf.closurePool !== null &&
      state.deferredGbuf.closureCtrl !== null
    ) {
      encoder.copyBufferToBuffer(state.deferredGbuf.closureCtrl, 64, state.deferredGbuf.closurePool, 40, 8);
      encoder.copyBufferToBuffer(state.deferredGbuf.closureCtrl, 60, state.deferredGbuf.closurePool, 48, 4);
      encoder.copyBufferToBuffer(state.deferredGbuf.closureCtrl, 12, state.deferredGbuf.closurePool, 52, 4);
    }
    this.gbufferEncoded = true;
    if (state.deferredProfile === undefined) {
      this.encoded = true;
      recordNativeFact(encoder, "surface.programRoutes", state.routes.length);
      recordNativeFact(encoder, "surface.dispatchCommands", state.routes.length);
    }
  }

  /** Zero-overhead HalfResGI prepass invoked directly inside `reflectionPass` to emit sparse reflective tiles. */
  encodeHalfResGiPrepass(
    encoder: GPUCommandEncoder,
    input: Readonly<{
      readonly lightingEntries: readonly GPUBindGroupEntry[];
      readonly giOctFiltered?: GPUTexture;
      readonly giProbeGeometry?: GPUBuffer;
      readonly maxAlpha: number;
      readonly allowCoat: boolean;
    }>
  ): HalfResGiSparseReflDispatch | null {
    if (!this.prepared || !this.gbufferEncoded || this.encoded || this.preparedState === null) {
      return null;
    }
    const state = this.preparedState;
    if (
      state.deferredProfile === undefined ||
      state.deferredGbuf === undefined ||
      !state.deferredProfile.globalIllumination ||
      state.deferredProfile.reflections === "off"
    ) {
      return null;
    }
    const merged = [
      ...input.lightingEntries.filter((entry) => entry.binding !== 4),
      { binding: 4, resource: { buffer: state.shadingView } }
    ];
    return this.deferredLighting.encodeHalfResGiPrepass(encoder, {
      width: state.width,
      height: state.height,
      settings: state.settings,
      deferredGbuf: state.deferredGbuf,
      depth: state.depth,
      lightingEntries: merged,
      giOctFiltered: input.giOctFiltered,
      giProbeGeometry: input.giProbeGeometry,
      maxAlpha: input.maxAlpha,
      allowCoat: input.allowCoat
    });
  }

  /** Move the existing Atlas-PCF producer ahead of GI, using the exact
   * current GBuffer, settings and light directory. Nothing is dispatched by
   * an unlit/bootstrap route without a real deferred view. Ordinary late
   * lighting automatically consumes this same publication. */
  encodeCurrentLocalVisibility(encoder: GPUCommandEncoder, input: Readonly<{
    lightingEntries?: readonly GPUBindGroupEntry[];
    hasActiveLocalShadows?: boolean;
    hasActiveLocalLightWork?: boolean;
  }>): CurrentLocalVisibility | undefined {
    if (!this.prepared || !this.gbufferEncoded || this.encoded || this.preparedState === null) {
      throw new Error("NativeSurface.encodeCurrentLocalVisibility requires current GBuffer before deferred resolve");
    }
    const state = this.preparedState;
    if (!state.deferredProfile || !state.deferredGbuf) return undefined;
    const requested = !!(state.deferredProfile.localLights && state.deferredProfile.localShadows &&
      state.deferredLocalDirect !== undefined &&
      (input.hasActiveLocalLightWork ?? this.currentHasActiveLocalLightWork) &&
      (input.hasActiveLocalShadows ?? this.currentHasActiveLocalShadows));
    return this.currentLocalVisibility = this.deferredLighting.encodeCurrentLocalVisibility(encoder, {
      frameIndex: this.currentFrameIndex,
      width: state.width,
      height: state.height,
      settings: state.settings,
      depth: state.depth,
      rt2View: state.deferredGbuf.rt2View,
      lightingEntries: input.lightingEntries ?? state.deferredLightingEntries,
      requested
    });
  }

  /** Pass 2 (DeferredResolve): evaluate LocalLights + Sun/VSM + GI + IBL + ContactAO -> HDR/Reactive/Reflections. */
  encodeDeferredResolve(
    encoder: GPUCommandEncoder,
    resolve?: NativeSurfaceDeferredResolveInput
  ): OpaqueDeferredWaveSpillContext | null {
    if (!this.prepared || !this.gbufferEncoded || this.preparedState === null) {
      throw new Error("NativeSurface.encodeDeferredResolve requires encodeGBuffer first");
    }
    const state = this.preparedState;
    if (state.deferredProfile === undefined) {
      // Non-deferred (unlit/diagnostic/bootstrap): already completed in encodeGBuffer.
      this.encoded = true;
      return null;
    }
    if (this.encoded) {
      throw new Error("NativeSurface.encodeDeferredResolve already encoded for this frame");
    }
    let optical: OpaqueDeferredWaveSpillContext | null = null;
    if (state.deferredGbuf !== undefined && state.reactive !== undefined) {
      let lightingEntries: readonly GPUBindGroupEntry[];
      if (resolve?.lightingEntries !== undefined) {
        const merged = [
          ...resolve.lightingEntries.filter((entry) => entry.binding !== 4),
          { binding: 4, resource: { buffer: state.shadingView } }
        ];
        const has = (binding: number) => merged.some((entry) => entry.binding === binding);
        if (!has(NATIVE_LOCAL_CONTACT_SHADOW_BINDING)) {
          merged.push(this.neutralLocalContactShadowEntry);
        }
        if (!has(NATIVE_LTC_LUT_BINDING)) {
          merged.push(this.ltcGgxLutBindingEntry);
        }
        if (!has(NATIVE_LOCAL_VSM_SAMPLER_BINDING)) {
          merged.push(this.localVsmCompareSamplerEntry);
        }
        lightingEntries = merged;
      } else {
        lightingEntries = state.deferredLightingEntries;
      }
      if (resolve?.depthPyramid !== undefined) {
        this.currentDepthPyramid = resolve.depthPyramid;
      }
      const deferredGbuf=state.deferredGbuf;
      const finish=(spillCtx:OpaqueDeferredWaveSpillContext|null):OpaqueDeferredWaveSpillContext|null=>{
      if (spillCtx !== null && deferredGbuf.closurePoolPlan.maxWaves > 1) {
        this.encodeClosureWaves(
          encoder,
          state,
          (pass, indirect, offset) => {
            this.deferredLighting.encodeWaveSpillDispatches(pass, spillCtx, indirect, offset);
          },
          spillCtx.replayEnvironment ? 0 : 1
        );
      }
      if (spillCtx !== null) this.observeClosureCapacity(encoder, deferredGbuf, resolve?.command, this.currentFrameIndex);
        this.encoded=true;
        recordNativeFact(encoder,"surface.programRoutes",state.routes.length);
        recordNativeFact(encoder,"surface.dispatchCommands",state.routes.length);
        return spillCtx;
      };
      const spillCtx = this.deferredLighting.encode(encoder, {
        profile: state.deferredProfile,
        width: state.width,
        height: state.height,
        settings: state.settings,
        deferredGbuf: state.deferredGbuf,
        deferredLocalDirect: state.deferredLocalDirect,
        depth: state.depth,
        depthPyramid: resolve?.depthPyramid ?? this.currentDepthPyramid,
        sunShadowMask: resolve?.sunShadowMask ?? this.currentSunShadowMask,
        hdr: state.hdr,
        reactive: state.reactive,
        lightingEntries,
        hasActiveSunShadows: resolve?.hasActiveSunShadows ?? this.currentHasActiveSunShadows,
        hasActiveLocalPassWork: resolve?.hasActiveLocalLightWork ?? this.currentHasActiveLocalLightWork,
        hasActiveLocalShadows: resolve?.hasActiveLocalShadows ?? this.currentHasActiveLocalShadows,
        currentLocalVisibility: resolve?.currentLocalVisibility ?? this.currentLocalVisibility,
        localVisibilityFrameIndex: this.currentFrameIndex,
        hasActiveLocalContactShadows:
          resolve?.hasActiveLocalContactShadows ?? this.currentHasActiveLocalContactShadows,
        hasShadowedRectAreaLights: resolve?.hasShadowedRectAreaLights,
        hasShadowedSpotCoverageRisk: resolve?.hasShadowedSpotCoverageRisk,
        hasShadowedLocalSources: resolve?.hasShadowedLocalSources,
        hasIndependentSourceClosures: resolve?.hasIndependentSourceClosures,
        hasDeferredFractionalF90: resolve?.hasDeferredFractionalF90,
        hasAuthoredSourceRadiometry: resolve?.hasAuthoredSourceRadiometry,
        authoredSourceShadowsRequired: resolve?.authoredSourceShadowsRequired,
        independentSourceShadowsRequired: resolve?.independentSourceShadowsRequired,
        hasUnshadowedRectAreaLights: resolve?.hasUnshadowedRectAreaLights,
        hasPunctualLocalLights: resolve?.hasPunctualLocalLights,
        activeShadowedRectAreaLightCount: resolve?.activeShadowedRectAreaLightCount,
        hasDirectionalLights: resolve?.hasDirectionalLights,
        admittedLocalLightCount: resolve?.admittedLocalLightCount,
        localLightsOverlapTransparentCasters: resolve?.localLightsOverlapTransparentCasters,
        broadUncertainRisk: resolve?.broadUncertainRisk,
        hasMovingInstances: resolve?.hasMovingInstances,
        autoExposureEnabled: resolve?.autoExposureEnabled,
        cameraUnjitteredViewProj: resolve?.cameraUnjitteredViewProj,
        lightRevision: resolve?.lightRevision,
        lightTopologyRevision: resolve?.lightTopologyRevision,
        restirReset: resolve?.restirReset,
        frameIndex: resolve?.frameIndex,
        preExposure: resolve?.preExposure,
        preExposureBuffer: state.preExposure,
        temporalSeedView: resolve?.temporalSeedView,
        temporalIdentity: resolve?.temporalIdentity,
        temporalJitter: resolve?.temporalJitter,
        previousDepth: resolve?.previousDepth,
        shadowQuery: resolve?.shadowQuery,
        command: resolve?.command,
        hasCoat: this.currentHasDeferredCoat,
        hasTranslucency: state.deferredGbuf.closurePool !== null && this.currentHasDeferredTranslucency,
        hasSlab2: state.deferredGbuf.closurePool !== null && this.currentHasDeferredSlab2OrFilm,
        hasThinFilm: state.deferredGbuf.closurePool !== null && this.currentHasDeferredThinFilm,
        hasAmbientFill: this.currentHasAmbientFill,
        hasDebugView: this.currentHasDebugView,
        reflectionResolved: resolve?.reflectionResolved,
        hasActiveGlobalIllumination: resolve?.hasActiveGlobalIllumination,
        giOctFiltered: resolve?.giOctFiltered,
        giProbeGeometry: resolve?.giProbeGeometry,
        giEnvDiffuse: resolve?.giEnvDiffuse,
        giEnvVisibility: resolve?.giEnvVisibility,
        disableProvisionalGiGapFill:
          resolve?.disableProvisionalGiGapFill ?? this.currentDisableProvisionalGiGapFill,
        giWorldCandidate: this.currentGiWorldCandidate,
        giFade: this.currentGiFade,
        vbaoParams: resolve?.vbaoParams ?? this.currentVbaoParams,
        inlineAerial:
          resolve?.inlineAerial !== undefined && !state.routes.some((route) => route.unlit)
            ? resolve.inlineAerial
            : undefined,
        inlineFog:
          resolve?.inlineFog !== undefined && !state.routes.some((route) => route.unlit)
            ? resolve.inlineFog
            : undefined,
        consumeLocalClosureWaves: state.deferredGbuf.closurePoolPlan.maxWaves > 1
          ? (consume) => this.encodeClosureWaves(encoder, state, consume, 1, true)
          : undefined
      });
      optical = finish(spillCtx);
      return optical;
    }
    this.encoded = true;
    return optical;
  }

  private observeClosureCapacity(
    encoder: GPUCommandEncoder, gbuf: DeferredGbufSet,
    command: GPUCommandContext | undefined, frameIndex: number | undefined
  ): void {
    const plan = gbuf.closurePoolPlan;
    const governor = this.graphics?.vram_governor;
    if (
      !command ||
      command.gpu_encoder !== encoder ||
      command.closed ||
      frameIndex === undefined ||
      !Number.isSafeInteger(frameIndex) ||
      frameIndex < 0 ||
      this.destroyed ||
      this.closureCapacityBoundaryFrame !== frameIndex ||
      !governor ||
      governor.underPressure ||
      plan.slab1Cap === 0 ||
      plan.maxWaves <= 1 ||
      gbuf.closureCtrl === null ||
      this.closureCapacityReadbackBusy ||
      this.closureCapacityReadbackRetiring
    ) {
      return;
    }
    // ctrl words 0..19 include both pending banks and the final unique committed
    // count. Environment replays reset the count before reconstructing the same masks.
    const bytes = 20 * 4;
    let readback = this.closureCapacityReadback;
    if (readback === null) {
      readback = this.device.createBuffer({
        label: "NativeSurface/optional completed Slab1 capacity advisory",
        size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      this.closureCapacityReadback = readback;
      this.track(readback, "buffer", bytes);
    }
    const buffer = readback;
    this.closureCapacityReadbackBusy = true;
    encoder.copyBufferToBuffer(gbuf.closureCtrl, 0, buffer, 0, bytes);
    const hasDualSlab = plan.slab2Cap > 0;
    void command.gpuDone.then(async () => {
      if (this.destroyed || this.closureCapacityReadbackRetiring) return;
      await buffer.mapAsync(GPUMapMode.READ, 0, bytes);
      const raw = new Uint32Array(buffer.getMappedRange(0, bytes));
      const maxPixels = gbuf.rt2.width * gbuf.rt2.height;
      const slab2Valid = hasDualSlab ? raw[17]! <= raw[16]! : raw[17] === 0;
      const complete =
        raw[2] === 0 &&
        raw[11] === 0 &&
        raw[13] === 0 &&
        slab2Valid &&
        raw[16]! <= maxPixels;
      if (complete && !this.destroyed && !this.closureCapacityReadbackRetiring &&
          this.ownedDeferredGbuf?.gbuf === gbuf) {
        this.closureCapacityObservation = hasDualSlab
          ? {
              gbuf,
              frameIndex,
              slab1Pixels: raw[16]!,
              slab2Pixels: raw[17]!,
              wave0SpilledTiles: raw[18]!
            }
          : {
              gbuf,
              frameIndex,
              slab1Pixels: raw[16]!,
              wave0SpilledTiles: raw[18]!
            };
      }
    }, () => undefined).catch(() => undefined).finally(() => {
      if (buffer.mapState === "mapped") buffer.unmap();
      this.closureCapacityReadbackBusy = false;
      if (this.destroyed || this.closureCapacityReadbackRetiring) this.retireClosureCapacityReadback();
    });
  }

  private encodeClosureWaves(
    encoder: GPUCommandEncoder,
    state: ExtentState,
    consume: ClosureWaveConsumer,
    firstWave: 0 | 1,
    replayForEnvironment = false
  ): void {
    const gbuf = state.deferredGbuf;
    if (gbuf?.closurePool == null || gbuf.closureCtrl === null || gbuf.closurePoolPlan.maxWaves <= 1) {
      return;
    }
    const closurePlan = gbuf.closurePoolPlan;
    const wavePipes = this.closureWavePipelines;
    if (wavePipes === null) {
      throw new Error("NativeSurface/TileClosureWavePlan must be prepared asynchronously before encodeDeferredResolve");
    }
    const waveIndirect = this.obtainClosureWaveIndirectBuffer();
    const prepareBg = this.bindGroups.create(this.device, {
      layout: wavePipes.prepareLayout,
      entries: [
        { binding: 0, resource: { buffer: gbuf.closurePool } },
        { binding: 1, resource: { buffer: gbuf.closureCtrl } },
        { binding: 2, resource: { buffer: waveIndirect } }
      ]
    });
    const planBg = this.bindGroups.create(this.device, {
      layout: wavePipes.planLayout,
      entries: [
        { binding: 0, resource: { buffer: gbuf.closurePool } },
        { binding: 1, resource: { buffer: gbuf.closureCtrl } }
      ]
    });
    const nonMicroWaveRoutes = state.skipVisBufferShading
      ? []
      : state.routes
          .map((r, bin) => ({ route: r, bin }))
          .filter(({ route }) => !route.microVisAttr && !route.unlit && route.waveGroup2 !== undefined);
    const microWaveRoutes = state.skipVisBufferShading
      ? []
      : state.routes
          .map((r, bin) => ({ route: r, bin }))
          .filter(({ route }) => route.microVisAttr && !route.unlit && route.waveMaterialChunkGroups !== undefined);
    const waveQueueSettings = state.microVisAttr?.waveQueueSettings ?? state.allocation.waveMicroQueueSettings;
    const useNonMicroBinQueue =
      nonMicroWaveRoutes.length > 0 &&
      state.routes.length > 1 &&
      waveQueueSettings !== undefined &&
      state.bins.queue !== null &&
      state.bins.scratch !== null &&
      this.closureWaveMicroPipelines !== null;
    const hasWaveMicro =
      microWaveRoutes.length > 0 &&
      state.microVisAttr !== undefined &&
      state.bins.queue !== null &&
      state.bins.scratch !== null &&
      this.closureWaveMicroPipelines !== null;
    const hasWaveBinQueue = useNonMicroBinQueue || hasWaveMicro;
    const waveMicroBg = hasWaveBinQueue
      ? this.bindGroups.create(this.device, {
          layout: this.closureWaveMicroPipelines!.layout,
          entries: [
            { binding: 0, resource: { buffer: waveQueueSettings! } },
            { binding: 1, resource: createNativeTextureView(state.visibility) },
            { binding: 2, resource: { buffer: state.geometry.instances } },
            { binding: 3, resource: { buffer: state.publication.data } },
            { binding: 4, resource: { buffer: gbuf.closurePool } },
            { binding: 5, resource: { buffer: gbuf.closureCtrl } },
            { binding: 6, resource: { buffer: state.bins.scratch! } },
            { binding: 7, resource: { buffer: state.bins.queue! } }
          ]
        })
      : null;
    const waveMicroChunks =
      hasWaveMicro && state.allocation.microChunkCapacity > 0
        ? Math.min(
            state.microVisAttr!.chunkCount,
            Math.max(1, Math.ceil(closurePlan.slab1Cap / state.allocation.microChunkCapacity))
          )
        : 0;

    const spillPass = beginNativeComputePass(encoder, 193, {
      label: replayForEnvironment ? "NativeSurface/SparseClosureLocalWaves" : "NativeSurface/SparseClosureWaveSpill"
    });
    for (let w = firstWave; w < closurePlan.maxWaves; w++) {
      spillPass.setPipeline(wavePipes.preparePipeline);
      spillPass.setBindGroup(0, prepareBg);
      spillPass.dispatchWorkgroups(1);

      spillPass.setPipeline(wavePipes.clearPipeline);
      spillPass.setBindGroup(0, planBg);
      spillPass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_CLEAR_INDIRECT_OFFSET);

      spillPass.setPipeline(wavePipes.planPipeline);
      spillPass.setBindGroup(0, planBg);
      spillPass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_PLAN_INDIRECT_OFFSET);

      spillPass.setPipeline(wavePipes.finalizePipeline);
      spillPass.setBindGroup(0, prepareBg);
      spillPass.dispatchWorkgroups(1);

      if (hasWaveBinQueue && waveMicroBg !== null) {
        const wm = this.closureWaveMicroPipelines!;
        spillPass.setPipeline(wm.resetPipeline);
        spillPass.setBindGroup(0, waveMicroBg);
        spillPass.dispatchWorkgroups(1);

        spillPass.setPipeline(wm.countPipeline);
        spillPass.setBindGroup(0, waveMicroBg);
        spillPass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_FULL_ROUTE_INDIRECT_OFFSET);

        spillPass.setPipeline(wm.finalizePipeline);
        spillPass.setBindGroup(0, waveMicroBg);
        spillPass.dispatchWorkgroups(1);

        spillPass.setPipeline(wm.scatterPipeline);
        spillPass.setBindGroup(0, waveMicroBg);
        spillPass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_FULL_ROUTE_INDIRECT_OFFSET);
      }

      for (const { route, bin } of nonMicroWaveRoutes) {
        spillPass.setPipeline(route.pipeline);
        spillPass.setBindGroup(0, route.groups[0]!);
        spillPass.setBindGroup(1, route.groups[1]!);
        spillPass.setBindGroup(2, route.waveGroup2!);
        spillPass.setBindGroup(3, route.groups[3]!);
        if (useNonMicroBinQueue) {
          spillPass.dispatchWorkgroupsIndirect(state.bins.queue!, state.bins.indirectOffset(bin, 0));
        } else {
          spillPass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_FULL_ROUTE_INDIRECT_OFFSET);
        }
      }

      if (hasWaveMicro && waveMicroBg !== null) {
        const micro = state.microVisAttr!;
        for (let c = 0; c < waveMicroChunks; c++) {
          spillPass.setPipeline(micro.pipeline);
          spillPass.setBindGroup(0, micro.waveChunkGroups[c]!);
          spillPass.dispatchWorkgroupsIndirect(state.bins.queue!, state.bins.microChunkIndirectOffset(c));
          for (const { route, bin } of microWaveRoutes) {
            spillPass.setPipeline(route.pipeline);
            spillPass.setBindGroup(0, route.groups[0]!);
            spillPass.setBindGroup(1, route.groups[1]!);
            spillPass.setBindGroup(2, route.waveMaterialChunkGroups![c]!);
            spillPass.setBindGroup(3, route.groups[3]!);
            spillPass.dispatchWorkgroupsIndirect(
              state.bins.queue!,
              state.bins.microBinChunkIndirectOffset(c, bin)
            );
          }
        }
      }

      const waveExactF90 = gbuf.reflectionLobesFormat === SSSR_LOBE_F90_FORMAT;
      const waveConstExtPipe =
        state.publication.hasConstExtMrt &&
        gbuf.rt3AuxView !== null &&
        state.publication.constClosureBuffer !== null
          ? (this.closurePreAllocConstExtPipelines.get(waveExactF90) ?? null)
          : null;
      if (waveConstExtPipe !== null) {
        const waveConstExtBg = this.bindGroups.create(this.device, {
          layout: waveConstExtPipe.layout,
          entries: [
            { binding: 0, resource: { buffer: this.obtainClosurePreAllocSettingsBuffer() } },
            { binding: 1, resource: createNativeTextureView(state.visibility) },
            { binding: 2, resource: { buffer: state.geometry.instances } },
            { binding: 3, resource: { buffer: state.publication.rasterDirectory } },
            { binding: 4, resource: { buffer: gbuf.closurePool } },
            { binding: 5, resource: { buffer: gbuf.closureCtrl } },
            { binding: 6, resource: gbuf.rt3AuxView! },
            { binding: 7, resource: { buffer: state.publication.constClosureBuffer! } },
            { binding: 8, resource: gbuf.reflectionLobesView }
          ]
        });
        spillPass.setPipeline(waveConstExtPipe.waveMaterialize);
        spillPass.setBindGroup(0, waveConstExtBg);
        spillPass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET);
      }

      consume(spillPass, waveIndirect, SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET);
    }
    if (replayForEnvironment) {
      spillPass.setPipeline(wavePipes.prepareReplayPipeline);
      spillPass.setBindGroup(0, prepareBg);
      spillPass.dispatchWorkgroups(1);
      spillPass.setPipeline(wavePipes.requeuePipeline);
      spillPass.setBindGroup(0, planBg);
      spillPass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_CLEAR_INDIRECT_OFFSET);
    }
    spillPass.end();
  }

  encode(encoder: GPUCommandEncoder): void {
    this.encodeGBuffer(encoder);
    if (!this.encoded) {
      this.encodeDeferredResolve(encoder);
    }
  }

  /** Macro dependency seam; callers declare every upstream product, including provider writes. */
  addToGraph(
    graph: FrameGraph,
    dependencies: readonly ResourceId[],
    reactive?: ResourceId,
    temporal?: { seed: ResourceId; identity: ResourceId }
  ): NativeSurfaceGraphProducts {
    if (!this.prepared) {
      throw new Error("NativeSurface frame must be prepared before graph construction");
    }
    if (this.reactive !== (reactive !== undefined)) {
      throw new Error("NativeSurface graph must declare every demanded reactive output");
    }
    if (this.finalPixel !== (temporal !== undefined)) {
      throw new Error("Surface graph must declare both Seed and identity writers");
    }
    const state = this.preparedState;
    const hdr = graph.import_resource(
      "NativeSurface/HDR",
      { kind: "imported", domain: "internal-full" },
      this.hdr
    );
    const pass = graph.add("NativeSurface/native opaque", {}, (_data, _resources, context) => {
      const encoder = resolveGpuEncoder(context);
      if (encoder === undefined) {
        throw new Error("NativeSurface requires the frame's GPU command encoder");
      }
      if (this.preparedState !== state) {
        throw new Error("NativeSurface graph resources changed; rebuild the extent binding recipe");
      }
      this.tiles.encode(encoder);
      this.encode(encoder);
    });
    dependencies.forEach((resource) => pass.read(resource));
    const output = pass.write(hdr);
    const reactiveOutput = reactive === undefined ? undefined : pass.write(reactive);
    return Object.freeze({
      hdr: output,
      reactive: reactiveOutput,
      seed: temporal ? pass.write(temporal.seed) : undefined,
      identity: temporal ? pass.write(temporal.identity) : undefined
    });
  }

  commit(completion: Promise<void>): void {
    if (!this.prepared || !this.encoded || this.preparedState === null) {
      throw new Error("NativeSurface commit requires an encoded frame and its real submission fence");
    }
    const previous = this.state;
    this.tiles.commit(completion);
    this.state = this.preparedState;
    for (let index = this.roleStates.length - 1; index >= 0; index--) {
      if (this.roleStates[index]!.allocation !== this.state.allocation) {
        this.release(this.roleStates.splice(index, 1)[0]!);
      }
    }
    if (!this.roleStates.includes(this.state)) {
      this.state.allocation.references++;
      this.roleStates.push(this.state);
      if (this.roleStates.length > 8) {
        this.release(this.roleStates.shift()!);
      }
    }
    if (previous !== null && previous !== this.state) {
      this.retire(previous);
    }
    this.lastCompletion = completion;
    this.preparedState = null;
    this.currentLocalVisibility = undefined;
    this.prepared = false;
    this.encoded = false;
    this.gbufferEncoded = false;
    this.scheme2bClearedFrameIndex = -1;
    this.currentMicroDispatch = undefined;
  }

  abort(): void {
    this.tiles.abort();
    this.scheme2bClearedFrameIndex = -1;
    this.currentMicroDispatch = undefined;
    if (this.preparing) {
      ++this.prepareEpoch;
      return;
    }
    if (!this.prepared) {
      return;
    }
    if (this.preparedState !== null) {
      if (this.ownedDeferredGbuf !== null) {
        this.ownedDeferredGbuf.lastFrameIndex = -1;
      }
      if (this.preparedState !== this.state) {
        this.release(this.preparedState);
      }
    }
    this.preparedState = null;
    this.currentLocalVisibility = undefined;
    this.prepared = false;
    this.encoded = false;
    this.gbufferEncoded = false;
  }

  invalidate(): void {
    if (this.prepared || this.preparing) {
      throw new Error("NativeSurface cannot invalidate an active frame");
    }
    // No Surface history/cache exists. Temporal/effect owners invalidate their own products.
  }

  /** Retire the unused scene working set after an empty replacement submits.
   * Pipelines remain reusable; prior snapshots retain bindings until last use. */
  releaseFrameResources(): void {
    if (this.prepared || this.preparing || this.destroyed) {
      throw new Error("NativeSurface release requires a live frame boundary");
    }
    this.bindGroups.clear();
    this.deferredLighting.releaseFrameResources();
    this.tiles.releaseFrameResources();
    this.retireOwnedDeferredGbuf();
    this.scheme2bClearedFrameIndex = -1;
    this.currentMicroDispatch = undefined;
    for (const state of this.roleStates.splice(0)) {
      this.release(state);
    }
    if (this.state !== null) {
      const state = this.state;
      this.state = null;
      this.retire(state);
    }
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    const handle = this.graphics?.resource_accounting.created(
      { kind, category: "transient", owner: "NativeSurface", bytes, label: resource.label },
      resource
    );
    if (handle) {
      this.accountingHandles.set(resource, handle);
    }
  }

  private releaseResource(resource: GPUBuffer | GPUTexture): void {
    resource.destroy();
    const handle = this.accountingHandles.get(resource);
    if (handle) {
      this.graphics?.resource_accounting.destroyed(handle);
      this.accountingHandles.delete(resource);
    }
  }

  private release(state: ExtentState): void {
    const allocation = state.allocation;
    allocation.references--;
    if (allocation.references === 0) {
      if (allocation.ownedHdr !== null) {
        this.releaseResource(allocation.ownedHdr);
      }
      if (allocation.deferredLocalDirect !== undefined) {
        this.releaseResource(allocation.deferredLocalDirect);
      }
      allocation.resources.forEach((resource) => this.releaseResource(resource));
    }
  }

  private retire(state: ExtentState): void {
    this.retired.set(state, (this.retired.get(state) ?? 0) + 1);
    const resources: (GPUBuffer | GPUTexture)[] = [...state.resources];
    if (state.ownsHdr) {
      resources.push(state.hdr);
    }
    if (state.allocation.deferredLocalDirect !== undefined) {
      resources.push(state.allocation.deferredLocalDirect);
    }
    for (const resource of this.state?.allocation === state.allocation ? [] : resources) {
      const handle = this.accountingHandles.get(resource);
      if (handle) {
        this.graphics?.resource_accounting.setRetired(handle, true);
      }
    }
    const complete = (): void => {
      const remaining = this.retired.get(state)! - 1;
      if (remaining === 0) {
        this.retired.delete(state);
      } else {
        this.retired.set(state, remaining);
      }
      this.release(state);
    };
    void this.lastCompletion.then(complete, complete);
  }

  destroy(): void {
    this.bindGroups.clear();
    this.microVisPipelines.clear();
    this.microVisPipelinePromises.clear();
    this.tiles.destroy();
    this.deferredLighting.destroy();
    for (const state of this.roleStates.splice(0)) {
      this.release(state);
    }
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    const releaseNeutral = () => {
      this.neutralBuffers.forEach((buffer) => this.releaseResource(buffer));
      this.neutralTextures.forEach((texture) => this.releaseResource(texture));
      this.neutralBuffers = [];
      this.neutralTextures = [];
      this.neutralEntries = null;
      if (this.neutralEnvironmentTexture !== null) {
        this.releaseResource(this.neutralEnvironmentTexture);
        this.neutralEnvironmentTexture = null;
      }
      this.neutralEnvironmentEntries = null;
      this.neutralGiTextures?.forEach((texture) => this.releaseResource(texture));
      this.neutralGiTextures = null;
      this.neutralGi = null;
      this.neutralSourceBuffers?.forEach((buffer) => this.releaseResource(buffer));
      this.neutralSourceBuffers = null;
      this.neutralSurfaceWeatherBuffers?.forEach((buffer) => this.releaseResource(buffer));
      this.neutralSurfaceWeatherBuffers = null;
      this.neutralSurfaceWeather = null;
      if (this.neutralCanopyVolumeBuffer !== null) {
        this.releaseResource(this.neutralCanopyVolumeBuffer);
        this.neutralCanopyVolumeBuffer = null;
      }
      this.neutralCanopyVolume = null;
      if (this.neutralLocalContactTexture !== null) {
        this.releaseResource(this.neutralLocalContactTexture);
        this.neutralLocalContactTexture = null;
      }
      this.neutralLocalContactEntry = null;
      if (this.neutralMipSafetyTexture !== null) {
        this.releaseResource(this.neutralMipSafetyTexture);
        this.neutralMipSafetyTexture = null;
      }
      this.neutralMipSafetyView = null;
      if (this.ltcGgxLutBuffer !== null) {
        this.releaseResource(this.ltcGgxLutBuffer);
        this.ltcGgxLutBuffer = null;
      }
      this.ltcGgxLutEntry = null;
      if (this.ltcGgxLutTexture !== null) {
        this.releaseResource(this.ltcGgxLutTexture);
        this.ltcGgxLutTexture = null;
      }
      this.ltcGgxLutHardwareBindEntries = null;
      this.localVsmCompareEntry = null;
      this.retireClosureCapacityReadback();
      this.closureCapacityObservation = null;
      this.dummyReflectionLobes?.destroy();
      this.dummyReflectionLobes = null;
      this.dummyReflectionLobesF90?.destroy();this.dummyReflectionLobesF90=null;
      this.reflectionClear = null;
      if (this.dummyClosurePool !== null) {
        this.dummyClosurePool.destroy();
        this.dummyClosurePool = null;
      }
      if (this.dummyClosureCtrl !== null) {
        this.dummyClosureCtrl.destroy();
        this.dummyClosureCtrl = null;
      }
      if (this.closurePreAllocSettings !== null) {
        this.closurePreAllocSettings.destroy();
        this.closurePreAllocSettings = null;
      }
      if (this.closureWaveIndirect !== null) {
        this.closureWaveIndirect.destroy();
        this.closureWaveIndirect = null;
      }
      this.closurePreAllocPipeline = null;
      this.closurePreAllocPromise = null;
      this.closurePreAllocConstExtPipelines.clear();
      this.closurePreAllocConstExtPromises.clear();
      this.closureWavePipelines = null;
      this.closureWavePromise = null;
      this.closureWaveMicroPipelines = null;
      this.closureWaveMicroPromise = null;
      if (this.ownedDeferredGbuf !== null) {
        this.releaseDeferredGbufSet(this.ownedDeferredGbuf.gbuf);
        this.ownedDeferredGbuf = null;
      }
      this.scheme2bClearedFrameIndex = -1;
      this.currentMicroDispatch = undefined;
    };
    void this.lastCompletion.then(releaseNeutral, releaseNeutral);
    ++this.prepareEpoch;
    this.prepared = false;
    if (this.preparedState !== null) {
      if (this.ownedDeferredGbuf !== null) {
        this.ownedDeferredGbuf.lastFrameIndex = -1;
      }
      if (this.preparedState !== this.state) {
        this.release(this.preparedState);
      }
    }
    this.preparedState = null;
    this.currentLocalVisibility = undefined;
    if (this.state !== null) {
      const state = this.state;
      this.state = null;
      this.retire(state);
    }
  }
}
