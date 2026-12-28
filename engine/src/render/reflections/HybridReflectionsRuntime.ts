import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from "../../shaders/gi/gi_surface_direct_abi.js";
import type {GiBroadUncertainRiskResources} from "../gi/GiBroadUncertainRisk.js";
import type {GiBroadUncertainBounds} from "../gi/GiBroadUncertainBounds.js";
import { staticOpticalDistributionKey,sameStaticOpticalDistribution,type StaticOpticalDistributionKey } from "../gi/StaticOpticalDistribution.js";
import {opticalGeometryPublication,opticalGeometryDelta,type OpticalGeometryPublication,type OpticalGeometryDelta} from "../gi/OpticalReplayProof.js";
import {giSourceHeightHitBytes} from "../../shaders/gi/gi_source_height_context.js";
import type { GpuVramSliceLease } from "../../gpu/GpuVramGovernor.js";
import {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  qualificationForSecondaryTaskState,
  verifySecondaryRequestClosure,
  type SecondaryAdmissionStatus,
  type SecondaryMediumBounds,
  type SecondarySampleQualification,
  type SecondaryTaskState,
  type SecondaryTransport, type SecondaryVisibleLightingInput
} from "../gi/SecondaryTransport.js";
import type {WorldSceneQuerySnapshot} from "../WorldSceneQuery.js";
import type {GPULightCollection} from "../../gpu/LightDatabase.js";
import {reflExactTransportSeedWgsl} from "../../shaders/sssr/refl_hit_light.js";
import {planTransportDomain} from "../gi/TransportDomainPlan.js";
import {reflShadeExactTransportWgsl,reflSharedPrimaryReceiptWgsl,reflPrepareCoarseArgsWgsl,reflTraceCoarseSceneWgsl} from "../../shaders/sssr/sssr_intersect.js";
import {compileGiInlineAlphaReplay,prepareGiInlineAlphaReplay,type GiInlineAlphaReplayPipelines} from "../gi/GiInlineAlphaReplay.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import { SSSR_LOBE_BYTES, SSSR_LOBE_FORMAT,SSSR_LOBE_F90_FORMAT } from "../../shaders/sssr/sssr_surface_lobes.js";
import { beginNativeComputePass,recordNativeFact } from "../../devtools/NativeScopes.js";
import { captureAmortizationOff, captureSceneFieldCandidate } from "../../devtools/CaptureOverrides.js";
import type {SecondaryReceiverBound,PrimaryReflectionReceiverBound} from "./SecondaryReceiverBound.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { activeGeometryBankCount } from "../../gpu/GeometryProductBytePool.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import {
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_FORMAT,
  NATIVE_TEMPORAL_SEED_VIEW_BYTES
} from "../../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import { CLOUD_PARAMETERS_BYTES } from "../../shaders/clouds.js";
import {
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_FORMAT
} from "../../shaders/deferred_surface_read.js";
import { GI_SCREEN_PROBE_GEOMETRY_BYTES } from "../../shaders/gi/gi_screen_probe.js";
import { GI_SCENE_MATERIAL_BYTES,GI_SECONDARY_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import {
  reflBinScatterWgsl,
  reflClassifyBinHistWgsl,
  reflCompactWorldMiss64BinWgsl,
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl,
  reflCwbvhDirectAlphaResolveWgsl,
  reflCwbvhMirrorBounceWgsl,
  reflCwbvhResolveAttrsWgsl,
  reflPrefix64Wgsl,
  reflPrepareSecondaryBatchWgsl,
  reflPlanSecondaryBatchesWgsl,
  reflPrepareWorldArgsWgsl,
  reflShadeWorldCwbvhWgsl,
  reflShadeWorldSdfWgsl,
  reflTraceHizGeomWgsl,
  reflTraceWorldCwbvh8Wgsl,
  reflResolveWorldExactAlphaWgsl,
  reflTraceWorldSdfWgsl
} from "../../shaders/sssr/sssr_intersect.js";
import {
  reflAtrousWgsl,
  reflSecondaryAtrousWgsl,
  SSSR_TEMPORAL_WGSL
} from "../../shaders/sssr/sssr_temporal.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { FogFrame } from "../environment/FogView.js";
import type { GiLightGrid } from "../gi/GiLightGrid.js";
import type { GiSceneMaterials } from "../gi/GiSceneMaterials.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import type { GiSurfaceCache,GiCurrentLightingFieldResources } from "../gi/GiSurfaceCache.js";
import type { GiWorldSdf } from "../gi/GiWorldSdf.js";
import type { PrevLitHistorySnapshot } from "../PrevLitHistory.js";
import { loadSssrNoiseTables } from "./SssrNoiseData.js";
import {
  planSssrCapacity,
  reflectionDiagnosticBits,
  reflectionContinuationChunkCount,reflectionChunkCount,reflectionSharedChunkSize,
  REFL_CHUNK32_ARGS_OFFSET,
  REFL_CHUNK64_ARGS_OFFSET,
  REFL_COMPACT_ARGS_OFFSET,
  REFL_COARSE_ARGS_OFFSET,
  REFL_CWBVH_GEO_MAT_BYTES,
  REFL_RAY_ENTRY_BYTES,
  reflectionMirrorArgsOffset,
  reflectionAlphaGateArgsOffset,
  REFL_MEDIUM_PENDING_OFFSET,
  REFL_SHARED_TAIL_DEBT_OFFSET,
  selectReflectionWorldRoute,
  REFL_HITLIGHT_CHUNK_SIZE,
  REFL_NOISE_COMPACT_BYTES,
  REFL_SCATTER_ARGS_OFFSET,
  REFL_SDF_ARGS_OFFSET,
  REFL_SEC_DENOISE_ARGS_OFFSET,
  resolveSssrMemorySettings,
  SSSR_COUNT_BYTES,
  SSSR_INDIRECT_ARGS_BYTES,
  SSSR_NOISE_BYTES,
  SSSR_SPARSE_DENOISE_ARGS_OFFSET,
  SSSR_TRACE_RAYS_ARGS_OFFSET,
  SSSR_UNIFORM_BYTES,
  type ReflTraceMode,
  type SssrCapacity,
  type SssrDiagnosticMode,
  type SssrLobeCount,
  type SssrMemorySettings,
  type SssrSignalCaptureMode
} from "./SssrAbi.js";
import {
  resolveScreenSpaceReflectionsSettings,
  screenSpaceReflectionsHistoryKey,
  screenSpaceReflectionsMaxAlpha,
  type ScreenSpaceReflectionsSettings
} from "./ScreenSpaceReflectionsSettings.js";

export interface HybridReflectionsCamera {
  readonly projection: ArrayLike<number>;
  readonly inverseProjection: ArrayLike<number>;
  readonly view: ArrayLike<number>;
  readonly inverseView: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly viewProjection: ArrayLike<number>;
}

/** Output handles consumed inline by Pass 2B (`OpaqueDeferredLightingPass`) and `NativeTaaRuntime` (`R9/R4`). */
export interface HybridReflectionsResolvedProduct {
  readonly radiance: GPUTexture;
  readonly virtualMotion: GPUTexture;
  readonly statistics: GPUBuffer;
  readonly secondaryBase: GPUBuffer;
  readonly workWidth: number;
  readonly workHeight: number;
  readonly rate: 1 | 2 | 4;
  readonly traceMode: ReflTraceMode;
  readonly secMapBank: 0 | 1;
  readonly secFiltered: boolean;
  readonly maxAlpha: number;
  readonly strength: number;
  readonly allowCoat: boolean;
  readonly compositeDiagnosticBits: number;
  readonly frameTag?: number;
  /** Actual route of the encoded product, not a requested or cached pipeline. */
  readonly opticalWorldRoute?: "cwbvh" | "sdf" | "screen";
  readonly opticalSurfaceCache?: boolean;
  readonly opticalCore8Required?: boolean;
  readonly opticalSurfaceCacheRequired?: boolean;
}

export interface HybridReflectionsFrameInput {
  readonly secondaryExact?:boolean;
  readonly secondaryExtended?:boolean;
  readonly sharedTransport?:boolean;
  readonly secondaryTransport?:Readonly<{lightingField?:GiCurrentLightingFieldResources|null;visibleLighting?:SecondaryVisibleLightingInput|null;broadWorld?:GiWorldSdf|null;broadUncertainBounds?:GiBroadUncertainBounds;broadUncertainRisk?:GiBroadUncertainRiskResources;allSceneBounds?:GiBroadUncertainRiskResources;owner:SecondaryTransport;worldQuery:WorldSceneQuerySnapshot;lights:GPULightCollection;currentAuthoredOpticalContent?:boolean;allowPhysicalChart?:boolean;physicalChartCache?:GiSurfaceCache["lookupResources"]|null;lightGrid:GiLightGrid["resources"]|null;visibilityEnabled:boolean;frameIndex:number;referenceCamera:readonly[number,number,number];mediumBounds?:SecondaryMediumBounds;sourceEnvironment?:Pick<import("../gi/SecondaryTransport.js").SecondaryTransportInput,"physical"|"authoredEnvironment"|"environmentSource"|"directEnvironment">}>;
  /** Private same-frame receiver certificate supplied by the actual View owner. */
  readonly secondaryReceiverBound?: (capacity:SssrCapacity)=>SecondaryReceiverBound;
  readonly primaryReceiverBound?: (capacity:SssrCapacity,maxAlpha:number)=>PrimaryReflectionReceiverBound;
  readonly allowCoat: boolean;
  readonly width: number;
  readonly height: number;
  readonly gbufRt0?: GPUTexture;
  readonly gbufRt1: GPUTexture;
  /** Actual same-frame native winner for certified solid-sensitive reflection spawn. */
  readonly primaryVisibilityKey?:GPUTexture;
  readonly primaryDescriptorHeap?:GPUBuffer;
  readonly gbufRt2: GPUTexture;
  readonly gbufReflectionLobes: GPUTexture | null;
  readonly gbufFrameIndex: number;
  readonly depth: GPUTexture;
  /** Previous frame full-res depth for zero-`work_surface` temporal disocclusion validation. */
  readonly previousDepth?: GPUTexture;
  /** Shared FrameProgram `nearest-depth` (`rg32float`, logical mips 1..6, half extent). */
  readonly nearestDepth: GPUTexture;
  readonly prevLit: PrevLitHistorySnapshot;
  readonly atmosphere?: PhysicalEnvironmentView | null;
  readonly environmentSpecular?: GPUTextureView | null;
  readonly fog?: FogFrame | null;
  readonly gi?: {
    readonly octFiltered: GPUTexture;
    readonly probeGeometry: GPUBuffer;
    readonly worldFallback?: {
      readonly worldSdf: GiWorldSdf;
      readonly surfaceCache: GiSurfaceCache;
      readonly materials?: GiSceneMaterials | null;
      readonly lightGrid?: GiLightGrid["resources"] | null;
      readonly lightCount?: number;
      readonly acquireVtQueryFeedback?: (command: GPUCommandContext) => GPUBuffer | undefined;
      readonly shadowQuery?: GiSceneQuery | null;
      readonly physical: PhysicalEnvironmentView | null;
      readonly authoredEnvironment: GPUTextureView | null;
    } | null;
  } | null;
  /** Decoupled WorldSceneQuery binding allowing CWBVH-8 world reflection tracing even when GI is off or warming up (R2.01). */
  readonly worldQuery?: {
    readonly shadowQuery: GiSceneQuery | null;
    readonly materials: GiSceneMaterials | null;
    readonly acquireVtQueryFeedback?: (command: GPUCommandContext) => GPUBuffer | undefined;
    readonly sunDirection: readonly [number, number, number];
    readonly sunIrradiance: readonly [number, number, number];
    readonly cameraPosition: readonly [number, number, number];
    readonly physical: PhysicalEnvironmentView | null;
    readonly authoredEnvironment: GPUTextureView | null;
    readonly expectSurfaceCache?: boolean;
    readonly leaseSerial?:number;
  } | null;
  readonly seed: GPUTexture;
  readonly identity: GPUTexture;
  readonly previousIdentity: GPUTexture;
  readonly seedView?: GPUBuffer;
  readonly instanceRevs?: GPUBuffer;
  readonly sourceInstances?: GPUBuffer;
  readonly currentExposure: GPUBuffer;
  readonly previousExposure: GPUBuffer;
  readonly camera: HybridReflectionsCamera;
  readonly settings: ScreenSpaceReflectionsSettings;
  readonly reset?: boolean;
  readonly diagnostic?: {
    readonly mode: SssrDiagnosticMode;
    readonly buffer: GPUBuffer;
  };
  readonly capture?: {
    readonly mode: SssrSignalCaptureMode;
    readonly texture: GPUTexture;
  };
}

export type SssrCamera = HybridReflectionsCamera;
export type SssrResolvedProduct = HybridReflectionsResolvedProduct;
export type SssrFrameInput = HybridReflectionsFrameInput;

type OpticalProfile = "none" | "air" | "cloud" | "cloud-rgb" | "cloud-incident";
type Stage =
  | "classify"
  | "prefix64"
  | "prepareSecondaryBatch"
  | "planSecondaryBatches"
  | "scatter"
  | "traceHizNone"
  | "traceHizAir"
  | "traceHizAirFog"
  | "traceHizAirFogRgb" | "traceHizAirFogIncident"
  | "prepareWorldArgs"
  | "compact64Bin"
  | "traceCwbvh8"
  | "traceSdf"
  | "resolveAttrs1"
  | "resolveAttrs2"
  | "resolveAttrs3"
  | "resolveAttrs4"
  | "directEval"
  | "directShadowOpaque"
  | "directShadowOpaqueOmm"
  | "directShadowTrans"
  | "directShadowTransOmm"
  | "directShadowOpaqueAlpha" | "directShadowOpaqueOmmAlpha" | "directShadowTransAlpha" | "directShadowTransOmmAlpha"
  | "directShadowAlphaResolve" | "gatherWorldAlpha" | "resolveWorldAlpha"
  | "mirrorBounce"
  | "mirrorBounceLocal"
  | "shadeCwbvhNone"
  | "shadeCwbvhAir"
  | "shadeCwbvhAirFog"
  | "shadeCwbvhNoneCache"
  | "shadeCwbvhAirCache"
  | "shadeCwbvhAirFogCache"
  | "shadeCwbvhAirFogRgb" | "shadeCwbvhAirFogRgbCache" | "shadeCwbvhAirFogIncident" | "shadeCwbvhAirFogIncidentCache"
  | "shadeSdfNone"
  | "shadeSdfAir"
  | "shadeSdfAirFog"
  | "shadeSdfNoneCache"
  | "shadeSdfAirCache"
  | "shadeSdfAirFogCache"
  | "shadeSdfAirFogRgb" | "shadeSdfAirFogRgbCache" | "shadeSdfAirFogIncident" | "shadeSdfAirFogIncidentCache"
  | "denoise"
  | "atrous1"
  | "atrous2"
  | "atrous3"
  | "secAtrous1"
  | "secAtrous2"
  | "secAtrous3";

interface Workset {
  readonly capacity: SssrCapacity;
  readonly charge: number;
  gpuBytes: number;
  readonly textures: GPUTexture[];
  readonly buffers: GPUBuffer[];
  readonly uniform: GPUBuffer;
  readonly chunkUniforms: GPUBuffer;
  chunkLeaseSerial:number;
  chunkPublishedSize:number;
  readonly radiance: readonly [GPUTexture, GPUTexture];
  readonly statistics: readonly [GPUBuffer, GPUBuffer];
  readonly virtualMotion: GPUTexture;
  readonly rawAndAux: GPUBuffer;
  readonly rayAndMissBuf: GPUBuffer;
  readonly hitWorkBuf: GPUBuffer;
  readonly hlScratch: GPUBuffer;
  readonly hlSecondary:GPUBuffer|null;
  readonly rrPrimaryRays:GPUBuffer|null;
  readonly rrPrimaryArgs:GPUBuffer|null;
  readonly rrPending:GPUBuffer|null;
  readonly hlTexGeoBytes: number;
  readonly hlChunkCap: number;
  readonly secondaryBase: GPUBuffer;
  readonly secondaryBatchIndices: GPUBuffer | null;
  readonly activeTiles: GPUBuffer;
  readonly glossyTiles: GPUBuffer;
  readonly l23Args: GPUBuffer;
  readonly counts: GPUBuffer;
  readonly args: GPUBuffer;
  unsubmittedUploads: boolean;
}

interface PendingFrame {
  readonly input: HybridReflectionsFrameInput;
  readonly set: Workset;
  readonly write: 0 | 1;
  readonly historyValid: boolean;
  readonly historyKey: string;
  readonly historyWorldQuery:GiSceneQuery|null;
  readonly historyWorldEpochs:string;
  readonly historyLightSources:StaticOpticalDistributionKey|null;
  readonly opticalGeometryPublication:OpticalGeometryPublication|null;
  readonly opticalGeometryDelta:OpticalGeometryDelta|null;
  readonly staticEstimatorKey:StaticOpticalDistributionKey|null;
  readonly staticEstimatorReuse:boolean;
  readonly maxAlpha: number;
  readonly strength: number;
  readonly frameTag: number;
  readonly prevFrameTag: number;
  readonly revertRoughnessC1: boolean;
  readonly revertAtrousClearcoat: boolean;
  readonly traceDiagnosticBits: number;
  readonly compositeDiagnosticBits: number;
  screenCurrentReady?:boolean; // current world solve, even without optional screen acceleration
  screenCandidateReady?:boolean; // actual optional nearest-triangle accelerator
  plannedPrimaryServiceChunks?:number;
  sharedChunkSize?:number;
  sharedChunkCap?:number;
  encoded: boolean;
  attached: boolean;
  outRadiance?: GPUTexture;
  secondaryBound?:SecondaryReceiverBound;
  encodedSecondaryContinuations?:number;
  secFiltered?: boolean;
  command?: GPUCommandContext;
}

interface HybridReflectionsPrograms {
  readonly classifyG0Layout: GPUBindGroupLayout;
  readonly classifyG1Layout: GPUBindGroupLayout;
  readonly prefixG0Layout: GPUBindGroupLayout;
  readonly prepareSecondaryBatchG0Layout: GPUBindGroupLayout;
  readonly planSecondaryBatchesG0Layout: GPUBindGroupLayout;
  readonly scatterG0Layout: GPUBindGroupLayout;
  readonly traceHizG0Layout: GPUBindGroupLayout;
  readonly traceHizG3Layout: GPUBindGroupLayout;
  readonly prepareWorldG0Layout: GPUBindGroupLayout;
  readonly compact64G0Layout: GPUBindGroupLayout;
  readonly cwbvhG0Layout: GPUBindGroupLayout;
  readonly cwbvhG1Layout: GPUBindGroupLayout;
  readonly resolveAttrsG0Layout: GPUBindGroupLayout;
  readonly resolveAttrsG1Layouts: Readonly<Record<1 | 2 | 3 | 4, GPUBindGroupLayout>>;
  readonly directEvalTexG0Layout: GPUBindGroupLayout;
  readonly directEvalExactG0Layout:GPUBindGroupLayout;
  readonly rrSeedG0Layout:GPUBindGroupLayout;
  readonly rrShadeG0Layout:GPUBindGroupLayout;
  readonly directEvalG1Layout: GPUBindGroupLayout;
  readonly directShadowG0Layout: GPUBindGroupLayout;
  readonly directShadowAlphaG0Layout: GPUBindGroupLayout;
  readonly alphaDirectResolveG0: GPUBindGroupLayout;
  readonly alphaReadG1: GPUBindGroupLayout;
  readonly alphaWorldGatherG0: GPUBindGroupLayout;
  readonly alphaWorldResolveG0: GPUBindGroupLayout;
  readonly alphaWorldReadG1: GPUBindGroupLayout;
  readonly mirrorBounceG0Layout: GPUBindGroupLayout;
  readonly sdfG0Layout: GPUBindGroupLayout;
  readonly sdfG1Layout: GPUBindGroupLayout;
  readonly shadeCwbvhG0Layout: GPUBindGroupLayout;
  readonly shadeCwbvhExactG0Layout:GPUBindGroupLayout;
  readonly shadeSdfG0Layout: GPUBindGroupLayout;
  readonly shadeG1CacheLayout: GPUBindGroupLayout;
  readonly shadeG2Layouts: Readonly<Record<OpticalProfile, GPUBindGroupLayout>>;
  readonly shadeG3Layout: GPUBindGroupLayout;
  readonly shadeG3FogLayout:GPUBindGroupLayout;
  readonly denoiseG0Layout: GPUBindGroupLayout;
  readonly denoiseG1Layout: GPUBindGroupLayout;
  readonly atrousG0Layout: GPUBindGroupLayout;
  readonly atrousL1G1Layout: GPUBindGroupLayout;
  readonly atrousL2G1Layout: GPUBindGroupLayout;
  readonly atrousL3G1Layout: GPUBindGroupLayout;
  readonly secAtrousG0Layout: GPUBindGroupLayout;
  readonly emptyLayout: GPUBindGroupLayout;
  readonly pipelines: Partial<Record<Stage, GPUComputePipeline>>;
  readonly preparation: Map<Stage, Promise<GPUComputePipeline>>;
}

const programsByDevice = new WeakMap<GPUDevice, HybridReflectionsPrograms>();

function traceHizStageFor(profile: OpticalProfile): Stage {
  return profile === "cloud-incident"?"traceHizAirFogIncident":profile === "cloud-rgb"?"traceHizAirFogRgb":profile === "cloud" ? "traceHizAirFog" : profile === "air" ? "traceHizAir" : "traceHizNone";
}

function shadeCwbvhStageFor(profile: OpticalProfile, hasSurfaceCache: boolean): Stage {
  if(profile==="cloud-incident")return hasSurfaceCache?"shadeCwbvhAirFogIncidentCache":"shadeCwbvhAirFogIncident";
  if(profile==="cloud-rgb")return hasSurfaceCache?"shadeCwbvhAirFogRgbCache":"shadeCwbvhAirFogRgb";
  if (hasSurfaceCache) {
    return profile === "cloud"
      ? "shadeCwbvhAirFogCache"
      : profile === "air"
        ? "shadeCwbvhAirCache"
        : "shadeCwbvhNoneCache";
  }
  return profile === "cloud" ? "shadeCwbvhAirFog" : profile === "air" ? "shadeCwbvhAir" : "shadeCwbvhNone";
}

function shadeSdfStageFor(profile: OpticalProfile, hasSurfaceCache: boolean): Stage {
  if(profile==="cloud-incident")return hasSurfaceCache?"shadeSdfAirFogIncidentCache":"shadeSdfAirFogIncident";
  if(profile==="cloud-rgb")return hasSurfaceCache?"shadeSdfAirFogRgbCache":"shadeSdfAirFogRgb";
  if (hasSurfaceCache) {
    return profile === "cloud"
      ? "shadeSdfAirFogCache"
      : profile === "air"
        ? "shadeSdfAirCache"
        : "shadeSdfNoneCache";
  }
  return profile === "cloud" ? "shadeSdfAirFog" : profile === "air" ? "shadeSdfAir" : "shadeSdfNone";
}

function compactNoiseTables32KiB(rawTables: ArrayBuffer): Uint32Array {
  const src = new Uint32Array(rawTables);
  const compact = new Uint32Array(REFL_NOISE_COMPACT_BYTES / 4);
  const s0 = src[0] ?? 0;
  const s1 = src[1] ?? 0;
  for (let idx = 0; idx < 128 * 128; idx++) {
    const base = 65536 + idx * 8;
    const a = (s0 ^ (src[base] ?? 0)) & 0xff;
    const b = (s1 ^ (src[base + 1] ?? 0)) & 0xff;
    const pair = a | (b << 8);
    compact[idx >> 1] = (compact[idx >> 1]! | (pair << ((idx & 1) * 16))) >>> 0;
  }
  return compact;
}

/**
 * M4 Compact Full-Rate `HybridReflectionsRuntime`:
 *   - Eliminates `0.33x` nested sub-native flicker & keeps reflection VRAM <= 32 MiB @ 1080p full-rate
 *     (<= 19.3 MiB @ 0.67x full-rate, <= 20.1 MiB @ 1080p 4 GB low-rate, strictly 0 B when off).
 *   - True 64-Bin post-Hi-Z miss compaction -> coherent CWBVH-8 warps.
 *   - Zero-overflow streaming multi-chunk HitLight (`CHUNK = 12,288`, 3.0 MiB L2-resident working set)
 *     with `cloud_solar_world` cloud shadows and up-to-2-hop sharp-mirror CWBVH-8 reflections.
 *   - Slimmed `ShadeWorldCwbvh` (`<= 9` hash probes returning diffuse + sun_vis together).
 *   - Full-res `r32uint` `rgb9e5` temporal history with anti-diffusion 1-tap bijection + true 3-level
 *     lobe/hit-distance aware À-Trous + equal temporal & 3-level À-Trous denoising for `secondary_base` clearcoat.
 */
export class HybridReflectionsRuntime {
  private readonly groups = new GpuBindGroupCache(192);
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly memory: Required<SssrMemorySettings>;
  private readonly noiseTables: GPUBuffer;
  private readonly dummyDiagnostic: GPUBuffer;
  private readonly dummySeedView: GPUBuffer;
  private readonly dummyInstanceRevs: GPUBuffer;
  private readonly dummySourceInstances: GPUBuffer;
  private readonly dummyGiOct: GPUTexture;
  private readonly dummyGiOctView: GPUTextureView;
  private readonly dummyGiProbeGeom: GPUBuffer;
  private readonly dummyAuthoredEnv: GPUTexture;
  private readonly dummyAuthoredEnvView: GPUTextureView;
  private readonly dummyRt0: GPUTexture;
  private readonly dummyReflectionLobes: GPUTexture;
  private readonly dummyCloudParams: GPUBuffer;
  private readonly dummyCloudBsm: GPUTexture;
  private readonly dummyCloudBsmView: GPUTextureView;
  private readonly dummyLightGridUniform: GPUBuffer;
  private readonly dummyLightRecords: GPUBuffer;
  private readonly dummyLightGridData: GPUBuffer;
  private standaloneWorldUniform: GPUBuffer | null = null;
  private readonly standaloneWorldData = new Float32Array(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES/4);
  private readonly linearSampler: GPUSampler;
  private readonly emptyBindGroup: GPUBindGroup;
  private readonly programs: HybridReflectionsPrograms;
  private readonly mirrorAlphaReplay=new Map<string,GiInlineAlphaReplayPipelines>();
  private readonly mirrorAlphaPending=new Set<string>();
  private readonly exactGeometryPipelines=new Map<string,GPUComputePipeline>();
  private readonly exactGeometryPreparation=new Map<string,Promise<GPUComputePipeline>>();
  private readonly exactGeometryLayouts=new Map<string,GPUBindGroupLayout>();
  private readonly exactAttributeLayouts=new Map<number,GPUBindGroupLayout>();
  private readonly initializationFence: Promise<void>;
  private readonly opticalPreparation = new Map<string, Promise<void>>();
  private readonly scratch = new ArrayBuffer(SSSR_UNIFORM_BYTES);
  private readonly scratchU32 = new Uint32Array(this.scratch);
  private readonly scratchF32 = new Float32Array(this.scratch);
  private readonly previousViewProjection = new Float32Array(16);
  private readonly previousInverseProjection = new Float32Array(16);
  private readonly previousView = new Float32Array(16);
  private readonly pendingViewProjection = new Float32Array(16);
  private readonly pendingInverseProjection = new Float32Array(16);
  private readonly pendingView = new Float32Array(16);
  private active: Workset | null = null;
  private pending: PendingFrame | null = null;
  /** Private diagnostic A/B: identical physical shaders; only empty alpha reset/advance execution differs. */
  public gateEmptyAlphaWaves=true;
  private alphaWaveGateReceipt:Readonly<{tag:number;gbufFrameIndex:number;requested:boolean;eligible:boolean;used:boolean;chunks:number;sourceResetDirect:number;sourceResetGated:number;coreResetDirect:number;coreResetGated:number;replayAdvanceDirect:number;replayAdvanceGated:number}>|null=null;
  get lastAlphaWaveGateReceipt(){return this.alphaWaveGateReceipt;}
  private sharedTransportReceipt:Readonly<{tag:number;gbufFrameIndex:number;encodedChunks:number;unresolvedChunks:number;coldSkippedChunks:number;primaryEncodedChunks:number;primaryUnresolvedChunks:number;encodedWaves:number;effectiveChunkSize:number;allocatedChunkSize:number;reservedChunkSize:number;retainedContinuationEncoded:boolean;adaptiveStratumActive:boolean;repairEncodedChunks:number;plannedCoatContinuations:number;taskState:SecondaryTaskState;sampleQualification:SecondarySampleQualification}>|null=null;
  get lastSharedTransportReceipt(){return this.sharedTransportReceipt;}
  get lastOpticalPendingBuffer(){
    const pending=this.pending;
    if(pending?.encoded)return {buffer:pending.set.counts,byteOffset:REFL_MEDIUM_PENDING_OFFSET,tag:pending.frameTag};
    if(!pending&&this.active&&this.lastAlphaWaveGateReceipt?.tag===this.lastCommittedTag&&this.lastCommittedTag!==0)
      return {buffer:this.active.counts,byteOffset:REFL_MEDIUM_PENDING_OFFSET,tag:this.lastCommittedTag};
    return null;
  }
  get lastMediumPendingBuffer(){return this.lastOpticalPendingBuffer;}
  /** Exact total actual survivor debt over every current View chunk, not the
   * broader optical pending count. No ordinary readback or false completion. */
  get lastSharedTailDebtBuffer(){const p=this.lastOpticalPendingBuffer;return p?{...p,byteOffset:REFL_SHARED_TAIL_DEBT_OFFSET}:null;}
  get lastSharedRetainedCounters(){const p=this.lastOpticalPendingBuffer;return p?{...p,byteOffset:REFL_SHARED_TAIL_DEBT_OFFSET+4,byteSize:8}:null;}
  private readIndex: 0 | 1 = 0;
  private lastMaxAlpha = 0.25;
  private lastStrength = 0;
  private submittedPhase = 0;
  private lastCommittedTag = 0;
  // CPU-only exact same submitted View evidence; private, no GPU readback.
  private lastSecondaryReceiverReceipt:Readonly<{tag:number;phase:number;gbufFrameIndex:number;bound:SecondaryReceiverBound|null;encodedContinuations:number;oldMax:number}>|null=null;
  private historyKey = "";
  private historyWorldQuery:GiSceneQuery|null=null;
  private historyWorldEpochs="";
  private historyLightSources:StaticOpticalDistributionKey|null=null;
  private previousOpticalGeometry:OpticalGeometryPublication|null=null;
  /** Actual source journal for this pending view, not path/RGB qualification. */
  get currentOpticalGeometryDelta():OpticalGeometryDelta|null{return this.pending?.opticalGeometryDelta??null;}
  private staticEstimatorKey:StaticOpticalDistributionKey|null=null;
  private invalid = true;
  private lastFence: Promise<void> | null = null;
  private retiredBytes = 0;
  private retiredGpuBytes = 0;
  private readonly retiringFences = new Set<Promise<void>>();
  private globalsAlive = true;
  private destroyed = false;
  private lost = false;
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();

  private constructor(
    private readonly device: GPUDevice,
    tables: ArrayBuffer,
    memory: SssrMemorySettings,
    programs: HybridReflectionsPrograms,
    private readonly accounting?: ResourceAccounting
  ) {
    this.programs = programs;
    this.memory = resolveSssrMemorySettings(memory);
    this.linearSampler = device.createSampler({
      label: "Refl/linear clamp sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.emptyBindGroup = device.createBindGroup({
      label: "Refl/empty bind group",
      layout: programs.emptyLayout,
      entries: []
    });
    void device.lost.then(() => {
      this.lost = true;
      this.abort();
      this.retire(this.active, this.lastFence);
      this.active = null;
      this.groups.clear();
    });
    const compactNoise = compactNoiseTables32KiB(tables);
    this.noiseTables = device.createBuffer({
      label: "Refl/compact 32KiB blue-noise",
      size: compactNoise.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.track(this.noiseTables, "buffer", compactNoise.byteLength);
    device.queue.writeBuffer(this.noiseTables, 0, compactNoise.buffer, compactNoise.byteOffset, compactNoise.byteLength);
    this.initializationFence = device.queue.onSubmittedWorkDone();

    this.dummyDiagnostic = device.createBuffer({ label: "Refl/no diagnostic", size: 4, usage: GPUBufferUsage.STORAGE });
    this.track(this.dummyDiagnostic, "buffer", 4);
    this.dummySeedView = device.createBuffer({ label: "Refl/dummy seed view", size: NATIVE_TEMPORAL_SEED_VIEW_BYTES, usage: GPUBufferUsage.UNIFORM });
    this.track(this.dummySeedView, "buffer", NATIVE_TEMPORAL_SEED_VIEW_BYTES);
    this.dummyInstanceRevs = device.createBuffer({ label: "Refl/dummy instance revs", size: 16, usage: GPUBufferUsage.STORAGE });
    this.track(this.dummyInstanceRevs, "buffer", 16);
    this.dummySourceInstances = device.createBuffer({ label: "Refl/dummy source instances", size: GPU_INSTANCE_RECORD_STRIDE, usage: GPUBufferUsage.STORAGE });
    this.track(this.dummySourceInstances, "buffer", GPU_INSTANCE_RECORD_STRIDE);
    this.dummyGiOct = device.createTexture({ label: "Refl/dummy GI oct", size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    this.track(this.dummyGiOct, "texture", 8);
    this.dummyGiOctView = this.dummyGiOct.createView();
    this.dummyGiProbeGeom = device.createBuffer({ label: "Refl/dummy GI probe geom", size: GI_SCREEN_PROBE_GEOMETRY_BYTES, usage: GPUBufferUsage.STORAGE });
    this.track(this.dummyGiProbeGeom, "buffer", GI_SCREEN_PROBE_GEOMETRY_BYTES);
    this.dummyAuthoredEnv = device.createTexture({ label: "Refl/dummy authored env", size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    this.track(this.dummyAuthoredEnv, "texture", 8);
    this.dummyAuthoredEnvView = this.dummyAuthoredEnv.createView();
    this.dummyRt0 = device.createTexture({ label: "Refl/dummy RT0", size: [1, 1], format: OPAQUE_DEFERRED_RT0_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING });
    this.track(this.dummyRt0, "texture", 4);
    this.dummyReflectionLobes = device.createTexture({
      label: "Refl/no extended lobes",
      size: [1, 1],
      format: SSSR_LOBE_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.track(this.dummyReflectionLobes, "texture", SSSR_LOBE_BYTES);
    this.dummyCloudParams = device.createBuffer({ label: "Refl/dummy cloud params", size: CLOUD_PARAMETERS_BYTES, usage: GPUBufferUsage.UNIFORM });
    this.track(this.dummyCloudParams, "buffer", CLOUD_PARAMETERS_BYTES);
    this.dummyCloudBsm = device.createTexture({
      label: "Refl/dummy cloud BSM",
      size: [1, 1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.track(this.dummyCloudBsm, "texture", 8);
    this.dummyCloudBsmView = this.dummyCloudBsm.createView({ dimension: "2d-array" });
    this.dummyLightGridUniform = device.createBuffer({ label: "Refl/dummy light grid uniform", size: 32, usage: GPUBufferUsage.UNIFORM });
    this.track(this.dummyLightGridUniform, "buffer", 32);
    this.dummyLightRecords = device.createBuffer({ label: "Refl/dummy light records", size: 64, usage: GPUBufferUsage.STORAGE });
    this.track(this.dummyLightRecords, "buffer", 64);
    this.dummyLightGridData = device.createBuffer({ label: "Refl/dummy light grid data", size: 256, usage: GPUBufferUsage.STORAGE });
    this.track(this.dummyLightGridData, "buffer", 256);
  }

  private static getOrCreatePrograms(device: GPUDevice): HybridReflectionsPrograms {
    let programs = programsByDevice.get(device);
    if (!programs) {
      const classifyG0Layout = device.createBindGroupLayout({
        label: "Refl/classify g0",
        entries: [
          uniform(0),
          sampled(1, "unfilterable-float"),
          sampled(2, "uint"),
          sampled(3, "uint"),
          sampled(4, "depth"),
          sampled(5, "unfilterable-float"),
          sampled(6, "uint"),
          storage(7, false)
        ]
      });
      const classifyG1Layout = device.createBindGroupLayout({
        label: "Refl/classify g1",
        entries: [
          storage(0, true),
          storage(1, true),
          storage(2, true),
          output(3, "rgba16float"),
          output(4, "r32uint"),
          storage(5, true),
          storage(6, true)
        ]
      });
      const prefixG0Layout = device.createBindGroupLayout({
        label: "Refl/prefix64 g0",
        entries: [uniform(0), storage(1, true), storage(2, true)]
      });
      const prepareSecondaryBatchG0Layout = device.createBindGroupLayout({
        label: "Refl/prepare secondary batch g0",
        entries: [storage(0, true), storage(1, true), storage(3, true), uniform(4), uniform(5)]
      });
      const planSecondaryBatchesG0Layout = device.createBindGroupLayout({label:"Refl/actual continuation plan",entries:[storage(0,false),storage(1,false),storage(2,true)]});
      const scatterG0Layout = device.createBindGroupLayout({
        label: "Refl/scatter g0",
        entries: [
          uniform(0),
          storage(1, false),
          uniform(2),
          storage(3, false),
          storage(4, true),
          storage(5, true),
          storage(6, false)
        ]
      });
      const traceHizG0Layout = device.createBindGroupLayout({
        label: "Refl/traceHiz g0",
        entries: [
          uniform(0),
          sampled(1, "unfilterable-float"),
          sampled(2, "uint"),
          sampled(3, "depth"),
          sampled(4, "unfilterable-float"),
          sampled(5, "uint"),
          storage(6, false),
          sampled(7, "uint"),
          uniform(8),
          sampled(9, "float"),
          sampled(10, "unfilterable-float"),
          { binding: 11, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          storage(12, false)
        ]
      });
      const traceHizG3Layout = device.createBindGroupLayout({
        label: "Refl/traceHiz g3",
        entries: [storage(0, true), storage(1, true), storage(2, true), storage(3, true)]
      });
      const prepareWorldG0Layout = device.createBindGroupLayout({
        label: "Refl/prepareWorldArgs g0",
        entries: [uniform(0), storage(1, true), storage(2, true),storage(3,true)]
      });
      const compact64G0Layout = device.createBindGroupLayout({
        label: "Refl/compact64Bin g0",
        entries: [uniform(0), uniform(1), storage(2, false), storage(3, true), storage(4, true)]
      });
      const cwbvhG0Layout = device.createBindGroupLayout({
        label: "Refl/traceCwbvh8 g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          sampled(6, "uint"),
          sampled(7, "depth"),
          storage(8, true),
          storage(9, true)
        ]
      });
      const cwbvhG1Layout = device.createBindGroupLayout({
        label: "Refl/traceCwbvh8 g1",
        entries: [
          storage(0, false),
          storage(1, false),
          storage(2, false),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          storage(6, false),
          storage(7, false),
          storage(8, false),
          uniform(9),
          storage(10, false)
        ]
      });
      const resolveAttrsG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight resolveAttrs g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          storage(6, false),
          storage(7, true),
          sampled(8, "unfilterable-float"),
          sampled(9, "uint"),
          sampled(10, "depth"),
          sampled(11, "uint")
        ]
      });
      const makeResolveG1 = (bankCount: 1 | 2 | 3 | 4): GPUBindGroupLayout =>
        device.createBindGroupLayout({
          label: `Refl/hitLight resolveAttrs g1 (${bankCount}b)`,
          entries: [
            ...Array.from({ length: bankCount }, (_, b) => storage(b, false)),
            storage(4, false),
            storage(5, false),
            storage(6, false)
          ]
        });
      const resolveAttrsG1Layouts: Readonly<Record<1 | 2 | 3 | 4, GPUBindGroupLayout>> = {
        1: makeResolveG1(1),
        2: makeResolveG1(2),
        3: makeResolveG1(3),
        4: makeResolveG1(4)
      };
      // Textured DirectEval binds disjoint sub-ranges of `hlScratch` at binding 6 (hlMatBuf) & 7 (hlGeoMat):
      // both use `storage` (read_write) so WebGPU whole-buffer usage scope has zero ReadOnly vs ReadWrite conflict!
      const directEvalTexG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight directEvalTex g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          storage(6, true),
          storage(7, true),
          storage(8, true),
          sampled(9, "unfilterable-float"),
          sampled(10, "uint"),
          sampled(11, "depth"),
          sampled(12, "uint")
        ]
      });
      const directEvalExactG0Layout = device.createBindGroupLayout({
        label: "Refl/exact material hitLight directEvalTex g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          storage(6, true),
          storage(7, true),
          storage(8, true),
          sampled(9, "unfilterable-float"),
          sampled(10, "uint"),
          sampled(11, "depth"),
          sampled(12, "uint") ,storage(13, false)
        ]
      });
      const rrSeedG0Layout=device.createBindGroupLayout({label:"Refl/actual compact transport ray seed",entries:[uniform(0),uniform(1),uniformDynamic(2),storage(3,false),storage(4,false),storage(5,false),sampled(6,"unfilterable-float"),sampled(7,"uint"),sampled(8,"depth"),sampled(9,"uint"),storage(10,true),storage(11,true),storage(12,true)]});
      const rrShadeG0Layout=device.createBindGroupLayout({label:"Refl/actual compact transport result",entries:[uniform(0),uniform(1),uniformDynamic(2),storage(3,false),storage(4,false),storage(5,false),storage(6,false),storage(7,false),storage(8,false),storage(9,false),uniform(10),uniform(11)]});
      const directEvalG1Layout = device.createBindGroupLayout({
        label: "Refl/hitLight directEval g1 (lights+cloud)",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          storage(3, false),
          uniform(4),
          sampled(5, "unfilterable-float", "2d-array")
        ]
      });
      const directShadowG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight directShadow g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          uniform(3),
          storage(4, false),
          storage(5, true),
          storage(6, true)
        ]
      });
      const directShadowAlphaG0Layout=device.createBindGroupLayout({label:"Refl/HitLight alpha direct",entries:[
        uniform(0),uniform(1),uniformDynamic(2),uniform(3),storage(4,false),storage(5,true),storage(6,true),storage(7,true),storage(8,true)]});
      const alphaDirectResolveG0=device.createBindGroupLayout({entries:[storage(0,true)]});
      const alphaReadG1=device.createBindGroupLayout({entries:[storage(0,false),storage(1,false),uniform(2)]});
      const alphaWorldReadG1=device.createBindGroupLayout({entries:[storage(0,false),storage(1,false),uniform(2),storage(3,false)]});
      const alphaWorldGatherG0=device.createBindGroupLayout({entries:[
        uniform(0),uniform(1),uniformDynamic(2),storage(3,false),storage(4,false),storage(5,false),
        sampled(6,"uint"),sampled(7,"depth"),storage(8,true),storage(9,true),storage(10,true),storage(11,true),sampled(12,"unfilterable-float"),sampled(13,"uint")]});
      const alphaWorldResolveG0=device.createBindGroupLayout({entries:[storage(0,true),storage(1,true),storage(2,false)]});
      // MirrorBounce dispatches indirectly from `set.l23Args` while reading `mirror_args[c_off + 3]`:
      // binding 6 MUST be `read-only-storage` so Indirect + ReadOnlyStorage stay in the read-only usage scope!
      const mirrorBounceG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight mirrorBounce g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          uniform(3),
          storage(4, false),
          storage(5, true),
          storage(6, false)
        ]
      });
      const sdfG0Layout = device.createBindGroupLayout({
        label: "Refl/traceSdf g0",
        entries: [
          storage(0, false),
          storage(1, false),
          sampled(2, "float", "3d"),
          sampled(3, "float", "3d"),
          uniform(4),
          { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          storage(8, false)
        ]
      });
      const sdfG1Layout = device.createBindGroupLayout({
        label: "Refl/traceSdf g1",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          storage(3, false),
          storage(4, false),
          sampled(5, "unfilterable-float"),
          sampled(6, "uint"),
          sampled(7, "depth"),
          storage(8, true),
          sampled(9,"uint")
        ]
      });
      const shadeCwbvhG0Layout = device.createBindGroupLayout({
        label: "Refl/shadeCwbvh g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          sampled(3, "unfilterable-float"),
          sampled(4, "uint"),
          sampled(5, "depth"),
          storage(6, false),
          storage(7, false),
          storage(8, false),
          storage(9, false),
          { binding: 10, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          sampled(11, "uint")
        ]
      });
      const shadeCwbvhExactG0Layout = device.createBindGroupLayout({
        label: "Refl/exact material shadeCwbvh g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          sampled(3, "unfilterable-float"),
          sampled(4, "uint"),
          sampled(5, "depth"),
          storage(6, false),
          storage(7, false),
          storage(8, false),
          storage(9, false),
          { binding: 10, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          sampled(11, "uint") ,storage(12, false)
        ]
      });
      const shadeSdfG0Layout = device.createBindGroupLayout({
        label: "Refl/shadeSdf g0",
        entries: [
          uniform(0),
          uniform(1),
          sampled(2, "unfilterable-float"),
          sampled(3, "uint"),
          sampled(4, "depth"),
          storage(5, false),
          storage(6, false),
          storage(7, false),
          { binding: 8, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          sampled(9, "uint")
        ]
      });
      const shadeG1CacheLayout = device.createBindGroupLayout({
        label: "Refl/shade g1 surface cache",
        entries: [
          storage(0, true),
          storage(1, true),
          storage(2, true),
          storage(3, true),
          storage(4, true),
          storage(5, true),
          uniform(6),
          storage(7, true)
        ]
      });
      const shadeG2BaseEntries: GPUBindGroupLayoutEntry[] = [
        sampled(0, "float"),
        storage(1, false),
        sampled(2, "float"),
        sampled(8, "float")
      ];
      const shadeG2AirEntries: GPUBindGroupLayoutEntry[] = [
        ...shadeG2BaseEntries,
        uniform(3),
        sampled(4, "float"),
        sampled(5, "float"),
        sampled(6, "float", "3d"),
        { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ];
      const shadeG2CloudEntries: GPUBindGroupLayoutEntry[] = [
        ...shadeG2AirEntries,
        uniform(9),
        sampled(10, "float", "3d"),
        sampled(11, "float")
      ];
      const shadeG2Layouts: Readonly<Record<OpticalProfile, GPUBindGroupLayout>> = {
        none: device.createBindGroupLayout({ label: "Refl/shade g2 none", entries: shadeG2BaseEntries }),
        air: device.createBindGroupLayout({ label: "Refl/shade g2 air", entries: shadeG2AirEntries }),
        cloud: device.createBindGroupLayout({ label: "Refl/shade g2 cloud", entries: shadeG2CloudEntries }),
        "cloud-rgb":device.createBindGroupLayout({label:"Refl/shade g2 chromatic fog",entries:[...shadeG2CloudEntries,sampled(12,"float","3d")]}),
        "cloud-incident":device.createBindGroupLayout({label:"Refl/shade g2 directional incident",entries:[...shadeG2CloudEntries,{binding:13,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage"}}]})
      };
      const shadeG3Layout = device.createBindGroupLayout({
        label: "Refl/shade g3 outputs",
        entries: [storage(0, true), storage(1, true)]
      });
      const shadeG3FogLayout=device.createBindGroupLayout({label:"Refl/shade g3 actual medium",entries:[storage(0,true),storage(1,true),storage(2,true)]});
      const denoiseG0Layout = device.createBindGroupLayout({
        label: "Refl/denoise g0",
        entries: [
          uniform(0),
          storage(1, false),
          storage(2, false),
          sampled(3, "depth"),
          sampled(4, "depth"),
          sampled(5, "uint"),
          sampled(6, "uint"),
          storage(7, false),
          sampled(8, "unfilterable-float"),
          sampled(9, "unfilterable-float"),
          sampled(10, "uint"),
          sampled(11, "uint")
        ]
      });
      const denoiseG1Layout = device.createBindGroupLayout({
        label: "Refl/denoise g1",
        entries: [
          sampled(0, "uint"),
          storage(1, false),
          sampled(2, "uint"),
          output(3, "r32uint"),
          storage(4, true),
          output(5, "rgba16float"),
          storage(6, true),
          storage(7, false),
          uniform(8),
          uniform(9),
          storage(10, false),
          storage(11, false),
          storage(12, true)
        ]
      });
      const atrousG0Layout = device.createBindGroupLayout({
        label: "Refl/atrous g0",
        entries: [
          uniform(0),
          storage(1, false),
          uniform(2),
          storage(3, false),
          sampled(4, "depth"),
          sampled(5, "unfilterable-float"),
          sampled(6, "uint"),
          sampled(7, "uint"),
          storage(8, false)
        ]
      });
      const atrousL1G1Layout = device.createBindGroupLayout({
        label: "Refl/atrous L1 g1",
        entries: [
          sampled(0, "uint"),
          output(1, "r32uint"),
          storage(2, false),
          storage(3, true),
          storage(4, true),
          storage(5, true)
        ]
      });
      const atrousL2G1Layout = device.createBindGroupLayout({
        label: "Refl/atrous L2 g1",
        entries: [sampled(0, "uint"), storage(1, false), storage(2, true), storage(3, true), storage(4, true)]
      });
      const atrousL3G1Layout = device.createBindGroupLayout({
        label: "Refl/atrous L3 g1",
        entries: [output(0, "r32uint"), storage(1, false), storage(2, false), storage(3, false), storage(4, false)]
      });
      const secAtrousG0Layout = device.createBindGroupLayout({
        label: "Refl/secAtrous g0",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          sampled(3, "depth"),
          sampled(4, "unfilterable-float"),
          sampled(5, "uint"),
          storage(6, true),
          storage(7, true),
          sampled(8,"uint")
        ]
      });
      const emptyLayout = device.createBindGroupLayout({ label: "Refl/empty", entries: [] });
      programs = {
        classifyG0Layout,
        classifyG1Layout,
        prefixG0Layout,
        prepareSecondaryBatchG0Layout,
        planSecondaryBatchesG0Layout,
        scatterG0Layout,
        traceHizG0Layout,
        traceHizG3Layout,
        prepareWorldG0Layout,
        compact64G0Layout,
        cwbvhG0Layout,
        cwbvhG1Layout,
        resolveAttrsG0Layout,
        resolveAttrsG1Layouts,
        directEvalTexG0Layout,directEvalExactG0Layout,rrSeedG0Layout,rrShadeG0Layout,
        directEvalG1Layout,
        directShadowG0Layout,directShadowAlphaG0Layout,alphaDirectResolveG0,alphaReadG1,alphaWorldGatherG0,alphaWorldResolveG0,alphaWorldReadG1,
        mirrorBounceG0Layout,
        sdfG0Layout,
        sdfG1Layout,
        shadeCwbvhG0Layout,shadeCwbvhExactG0Layout,
        shadeSdfG0Layout,
        shadeG1CacheLayout,
        shadeG2Layouts,
        shadeG3Layout,shadeG3FogLayout,
        denoiseG0Layout,
        denoiseG1Layout,
        atrousG0Layout,
        atrousL1G1Layout,
        atrousL2G1Layout,
        atrousL3G1Layout,
        secAtrousG0Layout,
        emptyLayout,
        pipelines: {},
        preparation: new Map()
      };
      programsByDevice.set(device, programs);
    }
    return programs;
  }

  static async create(
    device: GPUDevice,
    memory: SssrMemorySettings = {},
    accounting?: ResourceAccounting,
    opticalProfile: OpticalProfile = "none",
    productionSharedTransport=false
  ): Promise<HybridReflectionsRuntime> {
    planSssrCapacity(1, 1, device.limits, memory);
    const tables = await loadSssrNoiseTables();
    const programs = HybridReflectionsRuntime.getOrCreatePrograms(device);
    const runtime = new HybridReflectionsRuntime(device, tables, memory, programs, accounting);
    try {
      await Promise.all([
        runtime.prepareOpticalProfile(opticalProfile,productionSharedTransport?{secondaryExact:true,sharedTransport:true}:undefined),
        runtime.initializationFence
      ]);
      return runtime;
    } catch (error) {
      runtime.destroy();
      throw error;
    }
  }

  /** Admit only the actual fixed subgroup layout and sufficient combined
   * CWBVH + compact local terminal LDS. Other devices use original exact path. */
  private supportsLocalMirror():boolean {
    const adapter=(this.device as GPUDevice & {adapterInfo?:{subgroupMinSize?:number;subgroupMaxSize?:number}}).adapterInfo;
    return this.device.features.has("subgroups")&&globalThis.navigator?.gpu?.wgslLanguageFeatures.has("subgroup_id")===true&&
      adapter?.subgroupMinSize===32&&adapter?.subgroupMaxSize===32&&this.device.limits.maxComputeWorkgroupStorageSize>=4232;
  }
  private exactGeometryKey(withWpo:boolean,partial:boolean):string {
    return `${Number(withWpo)}/${Number(partial)}`;
  }
  private exactGeometryLayout(withWpo:boolean,partial:boolean):GPUBindGroupLayout {
    if(!withWpo&&!partial)return this.programs.cwbvhG1Layout;
    const key=this.exactGeometryKey(withWpo,partial);
    let layout=this.exactGeometryLayouts.get(key);
    if(layout===undefined){
      layout=this.device.createBindGroupLayout({label:"Refl/exact geometry "+key,entries:[
        storage(0,false),storage(1,partial),storage(2,false),storage(3,false),
        storage(4,false),storage(5,false),storage(6,false),storage(7,false),
        storage(8,false),uniform(9),storage(10,false),
        ...(withWpo?[uniform(11),uniform(12),sampled(13),
          {binding:14,visibility:GPUShaderStage.COMPUTE,sampler:{type:"filtering" as const}}]:[])
      ]});
      this.exactGeometryLayouts.set(key,layout);
    }
    return layout;
  }
  private exactAttributeLayout(bankCount:1|2|3|4,withWpo:boolean):GPUBindGroupLayout {
    if(!withWpo)return this.programs.resolveAttrsG1Layouts[bankCount];
    let layout=this.exactAttributeLayouts.get(bankCount);
    if(layout===undefined){
      layout=this.device.createBindGroupLayout({label:`Refl/exact wind attributes ${bankCount}b`,entries:[
        ...Array.from({length:bankCount},(_,b)=>storage(b,false)),storage(4,false),storage(5,false),storage(6,false),
        uniform(7),sampled(8),{binding:9,visibility:GPUShaderStage.COMPUTE,sampler:{type:"filtering"}}
      ]});
      this.exactAttributeLayouts.set(bankCount,layout);
    }
    return layout;
  }
  /** Only actual geometry-consuming stages receive partial and wind profiles.
   * The original static pipelines stay unchanged and are never substitutes
   * for a pending exact dynamic profile. Attribute decode needs no writable
   * leaf feedback; its profile is solely the actual wind publication. */
  private exactStageKey(stage:Stage,withWpo:boolean,partial:boolean,sourceHeight=false):string {
    return stage+"/"+this.exactGeometryKey(withWpo,partial&&!stage.startsWith("resolveAttrs"))+ (sourceHeight&&stage.startsWith("resolveAttrs")?"/sourceHeight":"");
  }
  private geometryPipeline(stage:Stage,withWpo:boolean,partial:boolean,sourceHeight=false):GPUComputePipeline|undefined {
    if(stage.startsWith("resolveAttrs"))partial=false;
    if(!withWpo&&!partial&&!(sourceHeight&&stage.startsWith("resolveAttrs")))return this.programs.pipelines[stage];
    return this.exactGeometryPipelines.get(this.exactStageKey(stage,withWpo,partial,sourceHeight));
  }
  private compileGeometryStage(stage:Stage,withWpo:boolean,partial:boolean,
    priority=PipelineCompilationPriority.Normal,sourceHeight=false):Promise<GPUComputePipeline> {
    if(stage.startsWith("resolveAttrs"))partial=false;
    if(!withWpo&&!partial&&!(sourceHeight&&stage.startsWith("resolveAttrs")))return this.compileStage(stage,priority);
    const key=this.exactStageKey(stage,withWpo,partial,sourceHeight);
    const ready=this.exactGeometryPipelines.get(key);
    if(ready!==undefined)return Promise.resolve(ready);
    let pending=this.exactGeometryPreparation.get(key);
    if(pending!==undefined)return pending;
    let source:string;
    let g0:GPUBindGroupLayout;
    let g1:GPUBindGroupLayout;
    if(stage.startsWith("resolveAttrs")){
      const banks=Number(stage.slice(-1)) as 1|2|3|4;
      source=reflCwbvhResolveAttrsWgsl(banks,withWpo,sourceHeight);
      g0=this.programs.resolveAttrsG0Layout;
      g1=this.exactAttributeLayout(banks,withWpo);
    }else{
      g1=this.exactGeometryLayout(withWpo,partial);
      if(stage==="traceCwbvh8"){
        source=reflTraceWorldCwbvh8Wgsl(false,withWpo);
        g0=this.programs.cwbvhG0Layout;
      }else if(stage.startsWith("directShadow")&&stage!=="directShadowAlphaResolve"){
        const alpha=stage.endsWith("Alpha");
        source=reflCwbvhDirectShadowWgsl(stage.includes("Trans"),stage.includes("Omm"),alpha,withWpo);
        g0=alpha?this.programs.directShadowAlphaG0Layout:this.programs.directShadowG0Layout;
      }else if(stage==="mirrorBounce"||stage==="mirrorBounceLocal"){
        source=reflCwbvhMirrorBounceWgsl(null,stage==="mirrorBounceLocal"?"local":"legacy",withWpo);
        g0=this.programs.mirrorBounceG0Layout;
      }else throw new Error("Invalid exact reflection geometry stage "+stage);
      source=giMissingLeafFeedbackWgsl(source,partial);
    }
    const label="HybridRefl/"+key;
    const module=this.device.createShaderModule({label,code:source});
    const layout=this.device.createPipelineLayout({label,bindGroupLayouts:[g0,g1]});
    pending=PipelineCompilationQueue.forDevice(this.device).run(
      ()=>this.device.createComputePipelineAsync({label,layout,compute:{module,entryPoint:"main"}}),label,priority
    ).then(pipeline=>{if(!this.destroyed&&!this.lost)this.exactGeometryPipelines.set(key,pipeline);return pipeline;});
    this.exactGeometryPreparation.set(key,pending);
    void pending.catch(()=>{if(this.exactGeometryPreparation.get(key)===pending)this.exactGeometryPreparation.delete(key);});
    return pending;
  }

  private ensureMirrorAlphaReplay(withWpo:boolean,partial:boolean):void {
    const key=this.exactGeometryKey(withWpo,partial);
    if(this.destroyed||this.lost||this.mirrorAlphaReplay.has(key)||this.mirrorAlphaPending.has(key))return;
    this.mirrorAlphaPending.add(key);
    void compileGiInlineAlphaReplay(this.device,"Refl/Mirror exact path "+key,this.programs.mirrorBounceG0Layout,
      "main",(resume,wind)=>reflCwbvhMirrorBounceWgsl(resume,"legacy",wind),6,false,undefined,withWpo,partial)
      .then(p=>{if(!this.destroyed&&!this.lost)this.mirrorAlphaReplay.set(key,p);},
        error=>{if(!this.destroyed&&!this.lost)console.error("Refl/Mirror exact alpha compile failed:",error);})
      .finally(()=>{this.mirrorAlphaPending.delete(key);});
  }

  private readonly rrSnapshots=new Map<boolean,GPUComputePipeline>();
  private readonly rrSnapshotPending=new Map<boolean,Promise<GPUComputePipeline>>();
  private prepareRrSnapshot(compact=false):Promise<GPUComputePipeline>{
    const live=this.rrSnapshots.get(compact);if(live)return Promise.resolve(live);
    let task=this.rrSnapshotPending.get(compact);
    if(!task){const label="HybridRefl/Shared exact primary receipt "+Number(compact);
      const module=this.device.createShaderModule({label,code:reflSharedPrimaryReceiptWgsl(compact)});
      task=PipelineCompilationQueue.forDevice(this.device).run(()=>this.device.createComputePipelineAsync({label,layout:"auto",compute:{module,entryPoint:"main"}}),label,PipelineCompilationPriority.Normal).then(p=>{this.rrSnapshots.set(compact,p);return p;});
      this.rrSnapshotPending.set(compact,task);void task.catch(()=>this.rrSnapshotPending.delete(compact));
    }return task;
  }
  private readonly rrSeeds=new Map<string,GPUComputePipeline>();
  private readonly rrSeedPending=new Map<string,Promise<GPUComputePipeline>>();
  private readonly rrShade=new Map<OpticalProfile,GPUComputePipeline>();
  private readonly screenFieldPipes=new Map<string,GPUComputePipeline>();
  private readonly screenVisibleG2=new Map<string,GPUBindGroupLayout>();
  private readonly screenFieldPending=new Map<string,Promise<GPUComputePipeline>>();
  private screenFieldLayout:GPUBindGroupLayout|null=null;
  private screenFieldG0Layout:GPUBindGroupLayout|null=null;
  private screenFieldSupport:GPUBuffer|null=null;
  private coarsePrepare:GPUComputePipeline|null=null;
  private coarsePreparePending:Promise<GPUComputePipeline>|null=null;
  private readonly coarsePipes=new Map<string,GPUComputePipeline>();
  private readonly coarsePending=new Map<string,Promise<GPUComputePipeline>>();
  private coarsePrepareError:string|null=null;
  private readonly coarseCompileErrors=new Map<string,string>();
  private coarseG1Layout:GPUBindGroupLayout|null=null;
  private coarseG3Layout:GPUBindGroupLayout|null=null;
  private coarseMediumLayouts=new Map<string,GPUBindGroupLayout>();
  private prepareCoarseScene(profile:OpticalProfile,detachedMedium=false):void{
    const key=profile+"/"+detachedMedium;
    const vis=GPUShaderStage.COMPUTE;
    if(!this.coarseG1Layout){const u=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:vis,buffer:{type:"uniform"}});const s=(binding:number,write:boolean):GPUBindGroupLayoutEntry=>({binding,visibility:vis,buffer:{type:write?"storage":"read-only-storage"}});const t=(binding:number,sampleType:GPUTextureSampleType):GPUBindGroupLayoutEntry=>({binding,visibility:vis,texture:{sampleType}});this.coarseG1Layout=this.device.createBindGroupLayout({entries:[u(0),u(1),s(2,true),s(3,false),s(4,true),s(5,true),s(6,true),s(7,false),t(8,"unfilterable-float"),t(9,"uint"),t(10,"depth"),t(11,"uint"),t(12,"uint"),s(13,false)]});this.coarseG3Layout=this.device.createBindGroupLayout({entries:[s(0,false),s(1,false),s(2,false)]});}
    if(!this.coarsePrepare&&!this.coarsePreparePending&&!this.coarsePrepareError){const label="Refl/prepare actual coarse requests";const module=this.device.createShaderModule({label,code:reflPrepareCoarseArgsWgsl()});const layout=this.device.createPipelineLayout({bindGroupLayouts:[this.programs.prepareWorldG0Layout]});const task=PipelineCompilationQueue.forDevice(this.device).run(()=>this.device.createComputePipelineAsync({label,layout,compute:{module,entryPoint:"main"}}),label,PipelineCompilationPriority.Normal).then(p=>{this.coarsePrepare=p;return p;});this.coarsePreparePending=task;void task.catch(error=>{this.coarsePreparePending=null;this.coarsePrepareError=String(error);});}
    if(!this.coarsePipes.has(key)&&!this.coarsePending.has(key)&&!this.coarseCompileErrors.has(key)){
      const label="Refl/current coarse ordinary scene "+profile,air=profile!=="none"||detachedMedium,fog=profile.startsWith("cloud")||detachedMedium;const module=this.device.createShaderModule({label,code:reflTraceCoarseSceneWgsl(air,fog,profile==="cloud-rgb",profile==="cloud-incident")});
      let mediumLayout=this.coarseMediumLayouts.get(key);if(!mediumLayout){const u=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:vis,buffer:{type:"uniform"}});const t=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:vis,texture:{sampleType:"float"}});const entries:GPUBindGroupLayoutEntry[]=air?[u(0),t(1),t(2),t(3),{binding:4,visibility:vis,sampler:{type:"filtering"}},...(fog?[u(5)]:[])]:[];mediumLayout=air?this.device.createBindGroupLayout({entries}):this.programs.emptyLayout;this.coarseMediumLayouts.set(key,mediumLayout);}
      const layout=this.device.createPipelineLayout({bindGroupLayouts:[this.programs.sdfG0Layout,this.coarseG1Layout!,mediumLayout,this.coarseG3Layout!]});
      const t=PipelineCompilationQueue.forDevice(this.device).run(()=>this.device.createComputePipelineAsync({label,layout,compute:{module,entryPoint:"main"}}),label,PipelineCompilationPriority.Normal).then(p=>{this.coarsePipes.set(key,p);return p;});this.coarsePending.set(key,t);void t.catch(error=>{this.coarsePending.delete(key);this.coarseCompileErrors.set(key,String(error));});
    }
  }
  private publishSceneSupport(command:GPUCommandContext,input:HybridReflectionsFrameInput,materials:GiSceneMaterials,risk:GiBroadUncertainRiskResources):{buffer:GPUBuffer;size:number}|null{
    const world=input.secondaryTransport?.worldQuery;
    if(!world||world.command!==command||!world.ready||!world.epochsConsistent||risk.commandId!==command.id||risk.lease!==world.epochs.leaseSerial)return null;
    const wind=world.query?.hasWindGeometry===true?world.windQualification?.activeMaxDisplacement:0;
    if(wind===undefined||!Number.isFinite(wind)||wind<0||wind>16)return null;
    const count=materials.lease.publication.materialSlotCount;
    // Private material eligibility table, no duplicate optical AABB mirror.
    // The actual current shared TLAS risk packet owns every competing source.
    const words=new Uint32Array(4+count);const f=new Float32Array(words.buffer);
    words[0]=count;f[1]=wind;words[2]=1|Number((input.secondaryTransport?.lights.source?.elements.length??0)>0)*2|Number(input.secondaryTransport?.sourceEnvironment?.directEnvironment??(input.atmosphere!=null))*4;words[3]=risk.lease;
    for(const src of materials.lease.sources){const r=src.raster;if(!r||src.materialSlot>=count||src.forward||src.shadowOptics||r.alphaMask||r.alphaHash||r.wind||r.unlit||r.hasEmissiveTexture||r.extendedSlab1||r.extendedSlab2||src.mrt?.hasSlab2||r.fractionalF90Tail||r.independentSource||src.mrt?.foliageOptics)continue;const eon=r.constantEonByte??(r.extendedEon?null:0);if(eon===null||!Number.isInteger(eon)||eon<0||eon>255)continue;words[4+src.materialSlot]=eon+1;}
    if(words.byteLength>this.device.limits.maxStorageBufferBindingSize)return null;
    if(!this.screenFieldSupport||this.screenFieldSupport.size<words.byteLength){const old=this.screenFieldSupport;this.screenFieldSupport=this.device.createBuffer({label:"Reflection current scene source support",size:words.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});this.track(this.screenFieldSupport,"buffer",words.byteLength);if(old){const release=()=>this.releaseResource(old);void(this.lastFence??this.initializationFence).then(release,release);}}
    command.writeBuffer(this.screenFieldSupport,0,words.buffer,0,words.byteLength);return {buffer:this.screenFieldSupport,size:words.byteLength};
  }

  private prepareScreenField(profile:OpticalProfile,visible=false,detachedMedium=false):Promise<GPUComputePipeline>{
    const key=profile+"/"+visible+"/"+detachedMedium;const ready=this.screenFieldPipes.get(key);if(ready)return Promise.resolve(ready);
    let pending=this.screenFieldPending.get(key);if(pending)return pending;
    const visibility=GPUShaderStage.COMPUTE;
    if(!this.screenFieldLayout)this.screenFieldLayout=this.device.createBindGroupLayout({entries:[0,1,2,3,4].map(binding=>({binding,visibility,buffer:{type:"read-only-storage" as const}}))});
    if(!this.screenFieldG0Layout){const u=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"uniform"}});const s=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"read-only-storage"}});const tex=(binding:number,sampleType:GPUTextureSampleType):GPUBindGroupLayoutEntry=>({binding,visibility,texture:{sampleType}});this.screenFieldG0Layout=this.device.createBindGroupLayout({entries:[u(0),tex(1,"unfilterable-float"),tex(2,"uint"),tex(3,"depth"),tex(4,"unfilterable-float"),tex(5,"uint"),s(6),tex(7,"uint"),u(8),tex(9,"uint"),tex(10,"unfilterable-float"),{binding:11,visibility,sampler:{type:"filtering"}},s(12)]});}
    const label="Refl/current source screen lighting "+profile,air=profile!=="none",fog=profile.startsWith("cloud");
    const module=this.device.createShaderModule({label,code:reflTraceHizGeomWgsl(air,fog,profile==="cloud-rgb",profile==="cloud-incident",true,visible,detachedMedium)});
    let g2=this.screenVisibleG2.get(key);
    if(!g2){
      const tex=(binding:number,sampleType:GPUTextureSampleType,viewDimension:GPUTextureViewDimension="2d"):GPUBindGroupLayoutEntry=>({binding,visibility,texture:{sampleType,viewDimension}});
      const u=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"uniform"}});
      const st=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"read-only-storage"}});
      const e:GPUBindGroupLayoutEntry[]=[tex(0,visible?"uint":"float"),st(1),tex(2,"float"),tex(8,visible?"uint":"float")];
      if(air)e.push(u(3),tex(4,"float"),tex(5,"float"),tex(6,"float","3d"),{binding:7,visibility,sampler:{type:"filtering"}},...(detachedMedium?[]:[tex(14,"float"),tex(15,"float")]));
      if(fog)e.push(u(9),tex(10,"float","3d"),tex(11,"float"));
      if(profile==="cloud-rgb")e.push(tex(12,"float","3d"));
      if(profile==="cloud-incident")e.push(st(13));
      if(detachedMedium)e.push(u(16),u(17),tex(18,"float"),tex(19,"float"),tex(20,"float"),{binding:21,visibility,sampler:{type:"filtering"}});
      g2=this.device.createBindGroupLayout({entries:e});this.screenVisibleG2.set(key,g2);
    }
    const layout=this.device.createPipelineLayout({label,bindGroupLayouts:[this.screenFieldG0Layout,this.screenFieldLayout,g2,this.programs.traceHizG3Layout]});
    pending=PipelineCompilationQueue.forDevice(this.device).run(()=>this.device.createComputePipelineAsync({label,layout,compute:{module,entryPoint:"main"}}),label,PipelineCompilationPriority.Normal).then(p=>{this.screenFieldPipes.set(key,p);return p;});
    this.screenFieldPending.set(key,pending);void pending.catch(()=>{if(this.screenFieldPending.get(key)===pending)this.screenFieldPending.delete(key);});return pending;
  }
  private readonly rrShadePending=new Map<OpticalProfile,Promise<GPUComputePipeline>>();
  private prepareRrSeed(spawn=false,compact=false):Promise<GPUComputePipeline>{
    const key=`${spawn}/${compact}`;const live=this.rrSeeds.get(key);if(live)return Promise.resolve(live);
    let task=this.rrSeedPending.get(key);
    if(!task){
      const label=`HybridRefl/Actual receiver spawn ${key}`;
      let g0=this.programs.rrSeedG0Layout;
      if(spawn){
        const visibility=GPUShaderStage.COMPUTE;
        const u=(binding:number,dynamic=false):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:"uniform",hasDynamicOffset:dynamic}});
        const st=(binding:number,write=false):GPUBindGroupLayoutEntry=>({binding,visibility,buffer:{type:write?"storage":"read-only-storage"}});
        const tex=(binding:number,sampleType:GPUTextureSampleType):GPUBindGroupLayoutEntry=>({binding,visibility,texture:{sampleType}});
        g0=this.device.createBindGroupLayout({entries:[u(0),u(1),u(2,true),st(3),st(4),st(5),tex(6,"unfilterable-float"),tex(7,"uint"),tex(8,"depth"),tex(9,"uint"),st(10,true),st(11,true),st(12,true),tex(13,"uint"),st(14),st(15),st(16),st(17),st(18),st(19,true)]});
      }
      const layout=this.device.createPipelineLayout({label,bindGroupLayouts:[g0]});
      const module=this.device.createShaderModule({label,code:reflExactTransportSeedWgsl(spawn,spawn,compact)});
      task=PipelineCompilationQueue.forDevice(this.device).run(()=>this.device.createComputePipelineAsync({label,layout,compute:{module,entryPoint:"main"}}),label,PipelineCompilationPriority.Normal).then(p=>{this.rrSeeds.set(key,p);return p;});
      this.rrSeedPending.set(key,task);void task.catch(()=>this.rrSeedPending.delete(key));
    }return task;
  }
  private prepareRrShade(profile:OpticalProfile):Promise<GPUComputePipeline>{
    const ready=this.rrShade.get(profile);if(ready)return Promise.resolve(ready);
    let pending=this.rrShadePending.get(profile);if(pending)return pending;
    const fog=profile.startsWith("cloud"),rgb=profile==="cloud-rgb",incident=profile==="cloud-incident",air=profile!=="none";
    const label="HybridRefl/Shared exact source output "+profile;
    const module=this.device.createShaderModule({label,code:reflShadeExactTransportWgsl(air,fog,rgb,incident)});
    const layout=this.device.createPipelineLayout({label,bindGroupLayouts:[this.programs.rrShadeG0Layout,this.programs.emptyLayout,this.programs.shadeG2Layouts[profile],this.programs.shadeG3FogLayout]});
    pending=PipelineCompilationQueue.forDevice(this.device).run(()=>this.device.createComputePipelineAsync({label,layout,compute:{module,entryPoint:"main"}}),label,PipelineCompilationPriority.Normal).then(p=>{this.rrShade.set(profile,p);return p;});
    this.rrShadePending.set(profile,pending);void pending.catch(()=>{if(this.rrShadePending.get(profile)===pending)this.rrShadePending.delete(profile);});return pending;
  }
  private readonly exactMaterialStages=new Map<Stage,GPUComputePipeline>();
  private readonly exactMaterialPreparation=new Map<Stage,Promise<GPUComputePipeline>>();
  private materialStage(stage:Stage,exact:boolean):GPUComputePipeline|undefined {
    return exact?this.exactMaterialStages.get(stage):this.programs.pipelines[stage];
  }
  private compileMaterialStage(stage:Stage,exact:boolean):Promise<GPUComputePipeline>{
    if(!exact)return this.compileStage(stage,PipelineCompilationPriority.Normal);
    const ready=this.exactMaterialStages.get(stage);if(ready)return Promise.resolve(ready);
    let pending=this.exactMaterialPreparation.get(stage);if(pending)return pending;
    let code:string,bindGroupLayouts:GPUBindGroupLayout[];
    if(stage==="directEval"){
      code=reflCwbvhDirectEvalWgsl(true);bindGroupLayouts=[this.programs.directEvalExactG0Layout,this.programs.directEvalG1Layout];
    }else{
      const cached=stage.endsWith("Cache"),fog=stage.includes("AirFog"),air=fog||stage.includes("Air"),rgb=stage.includes("Rgb"),incident=stage.includes("Incident");
      const profile:OpticalProfile=incident?"cloud-incident":rgb?"cloud-rgb":fog?"cloud":air?"air":"none";
      code=reflShadeWorldCwbvhWgsl(air,fog,cached,rgb,incident,true);
      bindGroupLayouts=[this.programs.shadeCwbvhExactG0Layout,cached?this.programs.shadeG1CacheLayout:this.programs.emptyLayout,this.programs.shadeG2Layouts[profile],this.programs.shadeG3FogLayout];
    }
    const label="HybridRefl/ExactMaterial/"+stage;
    const module=this.device.createShaderModule({label,code}),layout=this.device.createPipelineLayout({label,bindGroupLayouts});
    pending=PipelineCompilationQueue.forDevice(this.device).run(()=>this.device.createComputePipelineAsync({label,layout,compute:{module,entryPoint:"main"}}),label,PipelineCompilationPriority.Normal).then(pipe=>{if(!this.destroyed&&!this.lost)this.exactMaterialStages.set(stage,pipe);return pipe;});
    this.exactMaterialPreparation.set(stage,pending);void pending.catch(()=>{if(this.exactMaterialPreparation.get(stage)===pending)this.exactMaterialPreparation.delete(stage);});return pending;
  }

  private compileStage(
    stage: Stage,
    priority: PipelineCompilationPriority = PipelineCompilationPriority.Normal
  ): Promise<GPUComputePipeline> {
    const existing = this.programs.pipelines[stage];
    if (existing) {
      return Promise.resolve(existing);
    }
    let pending = this.programs.preparation.get(stage);
    if (!pending) {
      let code: string;
      let layout: GPUPipelineLayout;
      switch (stage) {
        case "classify":
          code = reflClassifyBinHistWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.classifyG0Layout, this.programs.classifyG1Layout]
          });
          break;
        case "prefix64":
          code = reflPrefix64Wgsl();
          layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.programs.prefixG0Layout] });
          break;
        case "planSecondaryBatches":
          code = reflPlanSecondaryBatchesWgsl();
          layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.programs.planSecondaryBatchesG0Layout] });
          break;
        case "prepareSecondaryBatch":
          code = reflPrepareSecondaryBatchWgsl();
          layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.programs.prepareSecondaryBatchG0Layout] });
          break;
        case "scatter":
          code = reflBinScatterWgsl();
          layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.programs.scatterG0Layout] });
          break;
        case "traceHizNone":
        case "traceHizAir":
        case "traceHizAirFog":
        case "traceHizAirFogIncident":case "traceHizAirFogRgb": {
          const rgb=stage==="traceHizAirFogRgb";
          const incident=stage==="traceHizAirFogIncident";
          const hasFog = stage === "traceHizAirFog"||rgb||incident;
          const hasAir = hasFog || stage === "traceHizAir";
          const profile: OpticalProfile = incident?"cloud-incident":rgb?"cloud-rgb":hasFog ? "cloud" : hasAir ? "air" : "none";
          code = reflTraceHizGeomWgsl(hasAir, hasFog,rgb,incident);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              this.programs.traceHizG0Layout,
              this.programs.emptyLayout,
              this.programs.shadeG2Layouts[profile],
              this.programs.traceHizG3Layout
            ]
          });
          break;
        }
        case "prepareWorldArgs":
          code = reflPrepareWorldArgsWgsl();
          layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.programs.prepareWorldG0Layout] });
          break;
        case "compact64Bin":
          code = reflCompactWorldMiss64BinWgsl();
          layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.programs.compact64G0Layout] });
          break;
        case "traceCwbvh8":
          code = giMissingLeafFeedbackWgsl(reflTraceWorldCwbvh8Wgsl(),false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.cwbvhG0Layout, this.programs.cwbvhG1Layout]
          });
          break;
        case "traceSdf":
          code = reflTraceWorldSdfWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.sdfG0Layout, this.programs.sdfG1Layout]
          });
          break;
        case "resolveAttrs1":
        case "resolveAttrs2":
        case "resolveAttrs3":
        case "resolveAttrs4": {
          const bankCount = Number(stage.slice(-1)) as 1 | 2 | 3 | 4;
          code = reflCwbvhResolveAttrsWgsl(bankCount);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.resolveAttrsG0Layout, this.programs.resolveAttrsG1Layouts[bankCount]]
          });
          break;
        }
        case "directEval":
          code = reflCwbvhDirectEvalWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.directEvalTexG0Layout, this.programs.directEvalG1Layout]
          });
          break;
        case "directShadowOpaque":
        case "directShadowOpaqueOmm":
        case "directShadowTrans":
        case "directShadowTransOmm":
        case "directShadowOpaqueAlpha":
        case "directShadowOpaqueOmmAlpha":
        case "directShadowTransAlpha":
        case "directShadowTransOmmAlpha": {
          const alpha=stage.endsWith("Alpha");
          code=giMissingLeafFeedbackWgsl(reflCwbvhDirectShadowWgsl(stage.includes("Trans"),stage.includes("Omm"),alpha),false);
          layout=this.device.createPipelineLayout({bindGroupLayouts:[alpha?this.programs.directShadowAlphaG0Layout:this.programs.directShadowG0Layout,this.programs.cwbvhG1Layout]});
          break;
        }
        case "directShadowAlphaResolve": {
          code=reflCwbvhDirectAlphaResolveWgsl();
          layout=this.device.createPipelineLayout({bindGroupLayouts:[this.programs.alphaDirectResolveG0,this.programs.alphaReadG1]});
          break;
        }
        case "gatherWorldAlpha": {
          code=reflTraceWorldCwbvh8Wgsl(true);
          layout=this.device.createPipelineLayout({bindGroupLayouts:[this.programs.alphaWorldGatherG0]});
          break;
        }
        case "resolveWorldAlpha": {
          code=reflResolveWorldExactAlphaWgsl();
          layout=this.device.createPipelineLayout({bindGroupLayouts:[this.programs.alphaWorldResolveG0,this.programs.alphaWorldReadG1]});
          break;
        }
        case "mirrorBounce":
        case "mirrorBounceLocal":
          code = giMissingLeafFeedbackWgsl(reflCwbvhMirrorBounceWgsl(null,stage==="mirrorBounceLocal"?"local":"legacy"),false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.mirrorBounceG0Layout, this.programs.cwbvhG1Layout]
          });
          break;
        case "shadeCwbvhNone":
        case "shadeCwbvhAir":
        case "shadeCwbvhAirFog":
        case "shadeCwbvhNoneCache":
        case "shadeCwbvhAirCache":
        case "shadeCwbvhAirFogCache":
        case "shadeSdfNone":
        case "shadeSdfAir":
        case "shadeSdfAirFog":
        case "shadeSdfNoneCache":
        case "shadeSdfAirCache":
        case "shadeSdfAirFogCache":
        case "shadeCwbvhAirFogRgb":case "shadeCwbvhAirFogRgbCache":
        case "shadeSdfAirFogRgb":case "shadeSdfAirFogRgbCache":
        case "shadeCwbvhAirFogIncident":case "shadeCwbvhAirFogIncidentCache":case "shadeSdfAirFogIncident":case "shadeSdfAirFogIncidentCache": {
          const isCwbvh = stage.startsWith("shadeCwbvh");
          const hasCache = stage.endsWith("Cache");
          const hasFog = stage.includes("AirFog");
          const hasAir = hasFog || stage.includes("Air");
          const rgb=stage.includes("Rgb");const incident=stage.includes("Incident");
          const profile: OpticalProfile = incident?"cloud-incident":rgb?"cloud-rgb":hasFog ? "cloud" : hasAir ? "air" : "none";
          code = isCwbvh
            ? reflShadeWorldCwbvhWgsl(hasAir, hasFog, hasCache,rgb,incident)
            : reflShadeWorldSdfWgsl(hasAir, hasFog, hasCache,rgb,incident);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              isCwbvh ? this.programs.shadeCwbvhG0Layout : this.programs.shadeSdfG0Layout,
              hasCache ? this.programs.shadeG1CacheLayout : this.programs.emptyLayout,
              this.programs.shadeG2Layouts[profile],
              hasFog?this.programs.shadeG3FogLayout:this.programs.shadeG3Layout
            ]
          });
          break;
        }
        case "denoise":
          code = SSSR_TEMPORAL_WGSL;
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.denoiseG0Layout, this.programs.denoiseG1Layout]
          });
          break;
        case "atrous1":
          code = reflAtrousWgsl(1);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.atrousG0Layout, this.programs.atrousL1G1Layout]
          });
          break;
        case "atrous2":
          code = reflAtrousWgsl(2);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.atrousG0Layout, this.programs.atrousL2G1Layout]
          });
          break;
        case "atrous3":
          code = reflAtrousWgsl(3);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.atrousG0Layout, this.programs.atrousL3G1Layout]
          });
          break;
        case "secAtrous1":
        case "secAtrous2":
        case "secAtrous3": {
          const lv = Number(stage.slice(-1)) as 1 | 2 | 3;
          code = reflSecondaryAtrousWgsl(lv);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.secAtrousG0Layout]
          });
          break;
        }
      }
      pending = PipelineCompilationQueue.forDevice(this.device)
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `HybridRefl/${stage}`,
              layout,
              compute: {
                module: this.device.createShaderModule({ label: `HybridRefl/${stage}`, code }),
                entryPoint: "main"
              }
            }),
          `HybridRefl/${stage}`,
          priority
        )
        .then((pipeline) => {
          this.programs.pipelines[stage] = pipeline;
          return pipeline;
        });
      this.programs.preparation.set(stage, pending);
      void pending.catch(() => {
        if (this.programs.preparation.get(stage) === pending) {
          this.programs.preparation.delete(stage);
        }
      });
    }
    return pending;
  }

  prepareOpticalProfile(
    profile: OpticalProfile,
    options?: Readonly<{
      readonly bankCount?: number;
      readonly hasSurfaceCache?: boolean;
      readonly hasCoat?: boolean;
      readonly hasTransparentShadowCasters?: boolean;
      readonly hasAlphaOmmShadowCasters?: boolean;
      readonly withWpo?:boolean;
      readonly partial?:boolean;
      readonly sourceHeight?:boolean;
      readonly secondaryExact?:boolean;
      readonly sharedTransport?:boolean;
      readonly rgbExtinction?:boolean;
      readonly directionalIncident?:boolean;
    }>
  ): Promise<void> {
    if(profile==="cloud"&&options?.directionalIncident)profile="cloud-incident";else if(profile==="cloud"&&options?.rgbExtinction)profile="cloud-rgb";
    const bankCount = Math.max(1, Math.min(4, Math.trunc(options?.bankCount ?? activeGeometryBankCount(this.device)))) as 1 | 2 | 3 | 4;
    const hasSurfaceCache = options?.hasSurfaceCache ?? true;
    const hasCoat = options?.hasCoat ?? true;
    const shadowStage: Stage = options?.hasTransparentShadowCasters
      ? options?.hasAlphaOmmShadowCasters ? "directShadowTransOmm" : "directShadowTrans"
      : options?.hasAlphaOmmShadowCasters ? "directShadowOpaqueOmm" : "directShadowOpaque";
    const localMirror=this.supportsLocalMirror()&&!captureAmortizationOff("revert.r4-mirror-continuation");
    const withWpo=options?.withWpo===true,partial=options?.partial===true,sourceHeight=options?.sourceHeight===true,secondaryExact=options?.secondaryExact===true,sharedTransport=options?.sharedTransport===true;
    const prepKey = `${profile}/${bankCount}/${Number(hasSurfaceCache)}/${Number(hasCoat)}/${shadowStage}/${Number(localMirror)}/${this.exactGeometryKey(withWpo,partial)}/${Number(sourceHeight)}/${Number(secondaryExact)}/${Number(sharedTransport)}`;
    let pending = this.opticalPreparation.get(prepKey);
    if (!pending) {
      const hasCwbvh = this.device.limits.maxStorageBuffersPerShaderStage >= 15;
      // Prepare strictly the stages actually consumed by the active scene configuration (R1.02):
      // - match active geometry bank count (`resolveAttrs{bankCount}`)
      // - omit clearcoat `secAtrous*` when no clearcoat material exists
      // - omit non-cache `shadeCwbvh(false)` when GI SurfaceCache is active
      // - never speculatively compile SDF fallback on CWBVH-8 devices.
      const requiredStages: Stage[] = [
        "classify",
        "prefix64",
        "prepareSecondaryBatch",
        "planSecondaryBatches",
        "scatter",
        traceHizStageFor(profile),
        "prepareWorldArgs",
        "compact64Bin",
        "denoise",
        "atrous1",
        "atrous2",
        "atrous3"
      ];
      const backgroundStages: Stage[] = hasCoat ? ["secAtrous1", "secAtrous2", "secAtrous3"] : [];
      const demandedWorldStages: Stage[] = [];
      if (hasCwbvh) {
        if(!sharedTransport){requiredStages.push("traceCwbvh8",shadeCwbvhStageFor(profile, hasSurfaceCache));
          demandedWorldStages.push(`resolveAttrs${bankCount}` as Stage,"directEval",shadowStage,"mirrorBounce",...(localMirror?["mirrorBounceLocal"] as const:[]));}
      }else if(!sharedTransport){
        requiredStages.push(shadeSdfStageFor(profile, hasSurfaceCache));
        if (this.device.limits.maxStorageBuffersPerShaderStage >= 8) {
          requiredStages.push("traceSdf");
        }
      }
      pending = Promise.all([
        ...(sharedTransport?[this.prepareRrSeed(),this.prepareRrSeed(false,true),this.prepareRrSnapshot(),this.prepareRrSnapshot(true),this.prepareRrShade(profile)]:[]),...requiredStages.map((stage) => stage==="traceCwbvh8"
          ?this.compileGeometryStage(stage,withWpo,partial,PipelineCompilationPriority.Normal)
          :stage.startsWith("shadeCwbvh")?this.compileMaterialStage(stage,secondaryExact):this.compileStage(stage, PipelineCompilationPriority.Normal))
      ]).then(() => undefined);
      // Schedule only the selected world pipeline family after display-critical stages.
      // Actual required world work is not optional background, but need not delay first display.
      for (const stage of demandedWorldStages) {
        void (stage==="directEval"?this.compileMaterialStage(stage,secondaryExact):
          this.compileGeometryStage(stage,withWpo,partial,PipelineCompilationPriority.Normal,sourceHeight)).catch(()=>undefined);
      }
      for (const stage of backgroundStages) {
        void this.compileStage(stage, PipelineCompilationPriority.Background).catch(() => undefined);
      }
      this.opticalPreparation.set(prepKey, pending);
      void pending.catch(() => {
        if (this.opticalPreparation.get(prepKey) === pending) {
          this.opticalPreparation.delete(prepKey);
        }
      });
    }
    return pending;
  }

  canAdmit(
    width: number,
    height: number,
    diagnostic = false,
    _lobeCount: SssrLobeCount = 1,
    signalCapture = false,
    reflectionResolution: ScreenSpaceReflectionsSettings["reflectionResolution"] = "low-rate",
    sourceHeight=false,secondaryExact=false,secondaryExtended=false,sharedTransport=false
  ): boolean {
    this.assertLive();
    const capacity = planSssrCapacity(
      width,
      height,
      this.device.limits,
      this.memory,
      diagnostic,
      1,
      signalCapture,
      reflectionResolution,sourceHeight,secondaryExact,secondaryExtended,sharedTransport
    );
    const debugBytes =
      (diagnostic ? 4 * capacity.workPixels : 0) + (signalCapture ? 8 * capacity.workPixels : 0);
    const active = this.active;
    const replacement =
      !active ||
      active.capacity.width !== width ||
      active.capacity.height !== height ||
      active.capacity.rate !== capacity.rate ||
      active.capacity.traceMode !== capacity.traceMode ||
      active.capacity.sourceHeight !== capacity.sourceHeight ||
      active.capacity.secondaryExact !== capacity.secondaryExact ||
      active.capacity.secondaryExtended !== capacity.secondaryExtended || active.capacity.sharedTransport !== capacity.sharedTransport ||
      active.capacity.secondaryLayout.maxSecondaryTiles !== capacity.secondaryLayout.maxSecondaryTiles;
    const charge = capacity.activeBytes - SSSR_NOISE_BYTES - debugBytes;
    const required = SSSR_NOISE_BYTES + (active?.charge ?? 0) + (replacement ? charge : 0) + debugBytes;
    if (required > this.memory.ownerMaxBytes) {
      throw new RangeError("Hybrid Reflections owner cannot hold the complete active/candidate extent");
    }
    return required + this.retiredBytes <= this.memory.ownerMaxBytes;
  }

  private reservedSharedProfile="";
  private reservedSharedSize=REFL_HITLIGHT_CHUNK_SIZE;
  private heldViewReservation: GpuVramSliceLease | null = null;
  cancelHeldViewReservation(): number {
    const refunded = this.heldViewReservation?.cancel() ?? 0;
    this.heldViewReservation = null;
    return refunded;
  }
  budgetRecoveryTasks(): readonly Promise<unknown>[] {
    return [...this.retiringFences];
  }

  /** Call from existing publication-ready preflight before encoding a full
   * View; previous snapshot is used ONLY for owner preparation, not for
   * physical current-frame ray consumption. */
  reserveSharedTransport(
    world: WorldSceneQuerySnapshot,
    owner: SecondaryTransport,
    width: number,
    height: number,
    resolution: ScreenSpaceReflectionsSettings["reflectionResolution"],
    medium: boolean,
    requiresLocal: boolean,
    diagnostic = false,
    signalCapture = false,
    mediumBounds?: SecondaryMediumBounds,
    completeRequiredWorld=true
  ): SecondaryAdmissionStatus {
    const materials = world.fullMaterials?.materials;
    const query = world.query;
    if (!materials || !query || !world.ready || !world.epochsConsistent || !materials.secondaryExact) {
      return "pending-dependency";
    }
    const profile = [
      width,
      height,
      resolution,
      materials.hasSourceHeight,
      materials.secondaryExtended,
      materials.secondaryDielectric,
      medium,
      requiresLocal,
      query.hasWindGeometry,
      query.hasMissingSubtrees,
      query.hasAlphaTestedGeometry,
      diagnostic,
      signalCapture
    ].join("/");
    if (profile !== this.reservedSharedProfile) {
      this.reservedSharedProfile = profile;
      this.reservedSharedSize = REFL_HITLIGHT_CHUNK_SIZE;
    }
    const plan = (size: number) =>
      planSssrCapacity(
        width,
        height,
        this.device.limits,
        this.memory,
        diagnostic,
        1,
        signalCapture,
        resolution,
        materials.hasSourceHeight,
        true,
        materials.secondaryExtended,
        true,
        size
      );
    let base: SssrCapacity;
    try {
      base = plan(REFL_HITLIGHT_CHUNK_SIZE);
    } catch (e) {
      if (e instanceof RangeError) {
        return "unsupported-capability";
      }
      throw e;
    }
    // Do not reserve an empty larger chunk when the actual frame's entire
    // possible ray domain fits fewer chunks. The final partial chunk only
    // needs its actual admitted ray count, not padding up to the stride.
    const max = Math.min(
      reflectionSharedChunkSize((world.query?.hasQualifiedZeroAlphaGeometry(world.command)||(world.command.closed&&world.ready&&world.epochsConsistent&&world.query?.hasAlphaTestedGeometry===false))?materials.secondaryDirectSpanCapacity:materials.hitCapacity),
      Math.max(1, Math.ceil(base.rayQueueCapacity / REFL_HITLIGHT_CHUNK_SIZE)) * REFL_HITLIGHT_CHUNK_SIZE,
      // During real upstream world publication bootstrap, keep the legal
      // existing exact material span rather than pin every possible future
      // reflection lane while the GI/SDF publisher is still allocating.
      // The SAME solver services disjoint ranges now; no request is delayed
      // by this sizing choice, and a complete world immediately grows once.
      completeRequiredWorld?Infinity:reflectionSharedChunkSize(materials.hitCapacity)
    );
    let sawBudgetWait = false;
    // Select highest truly affordable span against the current group quote,
    // not yesterday's material-queue/retained-chunk ceiling.
    const startSize = max;
    for (let size = startSize; size >= REFL_HITLIGHT_CHUNK_SIZE; size -= REFL_HITLIGHT_CHUNK_SIZE) {
      let c: SssrCapacity;
      try {
        c = plan(size);
      } catch (e) {
        if (e instanceof RangeError) {
          continue;
        }
        throw e;
      }
      const active = this.active;
      const debug = (diagnostic ? 4 * c.workPixels : 0) + (signalCapture ? 8 * c.workPixels : 0);
      const same =
        active?.capacity.width === c.width &&
        active.capacity.height === c.height &&
        active.capacity.rate === c.rate &&
        active.capacity.traceMode === c.traceMode &&
        active.capacity.sourceHeight === c.sourceHeight &&
        active.capacity.secondaryExtended === c.secondaryExtended &&
        active.capacity.sharedTransport &&
        active.capacity.hitLightChunkSize === size;
      const charge = same ? 0 : c.activeBytes - SSSR_NOISE_BYTES;
      const ownerExceedsNow = SSSR_NOISE_BYTES + (active?.charge ?? 0) + charge + debug + this.retiredBytes > this.memory.ownerMaxBytes;
      const ownerFitsAfterRetire = SSSR_NOISE_BYTES + (active?.charge ?? 0) + charge + debug <= this.memory.ownerMaxBytes;
      if (ownerExceedsNow) {
        if (ownerFitsAfterRetire && this.retiredBytes > 0) {
          sawBudgetWait = true;
        }
        continue;
      }
      const heldBytes = this.heldViewReservation?.remainingBytes ?? 0;
      const viewAdmission = owner.evaluateReflectionViewAdmission(
        charge,
        Boolean(active) && !same,
        heldBytes
      );
      if (viewAdmission.status !== "ready") {
        if (viewAdmission.status === "pending-budget") {
          sawBudgetWait = true;
        }
        continue;
      }
      const newCount = Math.min(c.rayQueueCapacity, size);
      // Group reservation below charges the actual new/old overlap for
      // all shared owners. The historical 98k recovered-byte estimate is
      // not a second admission rule; it blocks a coherent large frontier.
      let nextLease = null as GpuVramSliceLease | null;
      const result = owner.reserveReflectionChunk(
        world,
        materials,
        medium,
        requiresLocal,
        newCount,
        charge,
        mediumBounds,
        {
          callerHeldViewBytes: heldBytes,
          callerHeldViewLease: this.heldViewReservation,
          onHoldViewLease: (lease) => {
            nextLease = lease;
          }
        }
      );
      if (result === "unsupported-capability") {
        nextLease?.cancel();
        continue;
      }
      if (result === "pending-budget") {
        nextLease?.cancel();
        sawBudgetWait = true;
        continue;
      }
      if (result === "invalid") {
        nextLease?.cancel();
        this.cancelHeldViewReservation();
        return "invalid";
      }
      // Pending preparation is not an admitted current scratch size. Keep
      // the last ready reservation until all actual owners have settled.
      if (result === "ready") {
        this.cancelHeldViewReservation();
        this.heldViewReservation = nextLease;
        this.reservedSharedSize = size;
      } else {
        nextLease?.cancel();
        this.cancelHeldViewReservation();
      }
      return result;
    }
    this.cancelHeldViewReservation();
    return sawBudgetWait ? "pending-budget" : "unsupported-capability";
  }
  get reservedReflectionChunkSize():number{return this.reservedSharedSize;}
  private admittedSharedChunk(input:HybridReflectionsFrameInput):number {
    const context=input.secondaryTransport,materials=context?.worldQuery.fullMaterials?.materials;
    if(!context||!materials)return 0;
    const hasSources=(context.lightGrid?.lightCount??0)>0||(context.lights.source?.elements.length??0)>0||(context.sourceEnvironment?.directEnvironment??(input.atmosphere!=null));
    const medium=input.fog?.enabled===true;
    let current=context.owner.admittedReflectionChunkCapacity(context.worldQuery,materials,medium,hasSources,context.mediumBounds);
    if(current===0&&!context.worldQuery.command.closed&&context.worldQuery.ready&&context.worldQuery.epochsConsistent){
      // A previous allocation is a sizing quote only. Newly published alpha/
      // nonuniform source is not silently treated as the prior compact profile.
      // Use the same group's real current full or compact exact admission; if
      // cold, the existing physical pending receipt remains truthful.
      const span=context.owner.affordableGiSourceCapacity(context.worldQuery,materials,medium,hasSources,this.reservedSharedSize,()=>0,context.mediumBounds);
      if(span>0)context.owner.reserveReflectionChunk(context.worldQuery,materials,medium,hasSources,span,0,context.mediumBounds);
      current=context.owner.admittedReflectionChunkCapacity(context.worldQuery,materials,medium,hasSources,context.mediumBounds);
    }
    return current;
  }

  private extentAdmissionReceipt:Readonly<{gbufFrameIndex:number;reservedChunkSize:number;currentAdmitted:number;retainedChunkSize:number;allocatedChunkSize:number;rayQueueCapacity:number;currentMaterialKnown:boolean}>|null=null;
  get lastExtentAdmissionReceipt(){return this.extentAdmissionReceipt;}
  private currentSharedRouteEvidence:Readonly<Record<string,unknown>>|null=null;
  get lastCurrentSharedRouteEvidence(){return this.currentSharedRouteEvidence;}
  prepare(input: HybridReflectionsFrameInput): boolean {
    this.assertLive();
    this.extentAdmissionReceipt=null;this.currentSharedRouteEvidence=null;
    if (this.pending) {
      throw new Error("Hybrid Reflections already has a prepared frame");
    }
    const settings = resolveScreenSpaceReflectionsSettings(input.settings, {});
    if (!settings.enabled || settings.strength === 0) {
      throw new Error("Inactive Hybrid Reflections must not prepare full-screen work");
    }
    // The current exact source can be unavailable during a legitimate scene
    // lease transition. Retained allocation shape is not actual ray support.
    // Do not shrink an existing compatible view solely because its current
    // material profile has not been published yet.
    const sharedRequested=input.sharedTransport===true||(input.secondaryExact===true&&input.secondaryTransport!=null);
    const currentMaterials=sharedRequested?input.secondaryTransport?.worldQuery.fullMaterials?.materials:
      (input.worldQuery?.materials??input.gi?.worldFallback?.materials);
    const allocationSourceHeight=currentMaterials?.hasSourceHeight??(sharedRequested?this.active?.capacity.sourceHeight??false:false);
    const allocationExtended=input.secondaryExtended===true||(currentMaterials?.secondaryExtended??(sharedRequested?this.active?.capacity.secondaryExtended??false:false));
    let currentAdmitted=0;
    let capacity = planSssrCapacity(
      input.width,
      input.height,
      this.device.limits,
      this.memory,
      input.diagnostic !== undefined,
      1,
      input.capture !== undefined,
      settings.reflectionResolution,
      allocationSourceHeight,
      input.secondaryExact===true||currentMaterials?.secondaryExact===true,
      allocationExtended,
      sharedRequested
    );
    // Choose a larger allocated view only if the actual shared transport
    // scratch (including direct/alpha) is already ready, and the entire
    // candidate view fits the real global/per-owner overlap. Once allocated,
    // retain it across temporary source readiness changes; effective stride
    // may independently fall back to the legacy exact size at encode.
    const active=this.active;
    const sameProfile=Boolean(active&&active.capacity.width===capacity.width&&active.capacity.height===capacity.height&&
      active.capacity.rate===capacity.rate&&active.capacity.traceMode===capacity.traceMode&&active.capacity.sourceHeight===capacity.sourceHeight&&
      active.capacity.secondaryExact===capacity.secondaryExact&&active.capacity.secondaryExtended===capacity.secondaryExtended&&
      active.capacity.sharedTransport===capacity.sharedTransport&&active.capacity.secondaryLayout.maxSecondaryTiles===capacity.secondaryLayout.maxSecondaryTiles);
    const retained=sameProfile?active!.capacity.hitLightChunkSize:REFL_HITLIGHT_CHUNK_SIZE;
    if(capacity.sharedTransport&&input.secondaryTransport){
      const context=input.secondaryTransport;
      const plan=(size:number)=>planSssrCapacity(input.width,input.height,this.device.limits,this.memory,
        input.diagnostic!==undefined,1,input.capture!==undefined,settings.reflectionResolution,
        capacity.sourceHeight,capacity.secondaryExact,capacity.secondaryExtended,true,size);
      if(retained>REFL_HITLIGHT_CHUNK_SIZE)capacity=plan(retained);
      // Only actual admitted capacity can justify a larger allocation. Try
      // descending legal factors; never change the requested rayQueueCapacity.
      const admitted=this.admittedSharedChunk(input);currentAdmitted=admitted;
      const available=admitted>=Math.min(capacity.rayQueueCapacity,this.reservedSharedSize)?this.reservedSharedSize:
        Math.min(this.reservedSharedSize,reflectionSharedChunkSize(admitted));
      // Smaller/zero current support is a legitimate pending optical
      // product, not a changed View extent. Retain already allocated shape;
      // only actually admitted scratch may grow it. Encode independently
      // verifies actual current source and derives its legal chunk stride.
      for(let size=available;size>retained&&capacity.ordinaryChunks>1;size-=REFL_HITLIGHT_CHUNK_SIZE){
        try{
          const c=plan(size);
          const debug=(input.diagnostic?4*c.workPixels:0)+(input.capture?8*c.workPixels:0);
          const newCharge=c.activeBytes-SSSR_NOISE_BYTES-debug;
          const heldBytes = this.heldViewReservation?.remainingBytes ?? 0;
          if(SSSR_NOISE_BYTES+(active?.charge??0)+newCharge+debug+this.retiredBytes>this.memory.ownerMaxBytes||
             !context.owner.canAdmitReflectionViewBytes(c.activeBytes-SSSR_NOISE_BYTES,active!==null,heldBytes))continue;
          capacity=c;break;
        }catch(error){if(!(error instanceof RangeError))throw error;}
      }
    }
    this.validateInputs(input, capacity);
    const debugBytes =
      (input.diagnostic ? 4 * capacity.workPixels : 0) +
      (input.capture ? 8 * capacity.workPixels : 0);
    const revertRoughnessC1 = captureAmortizationOff("revert.m4-roughness-c1");
    const revertAtrousClearcoat = captureAmortizationOff("revert.m4-atrous-clearcoat");
    const historyKey = `${screenSpaceReflectionsHistoryKey(settings)}|coat:${Number(input.allowCoat)}|tm:${capacity.traceMode}|c1:${Number(revertRoughnessC1)}`;
    let set = this.active;
    if (
      !set ||
      set.capacity.width !== input.width ||
      set.capacity.height !== input.height ||
      set.capacity.rate !== capacity.rate ||
      set.capacity.traceMode !== capacity.traceMode ||
      set.capacity.sourceHeight !== capacity.sourceHeight ||
      set.capacity.secondaryExact !== capacity.secondaryExact ||
      set.capacity.secondaryExtended !== capacity.secondaryExtended || set.capacity.sharedTransport !== capacity.sharedTransport ||
      set.capacity.hitLightChunkSize!==capacity.hitLightChunkSize || set.capacity.secondaryLayout.maxSecondaryTiles !== capacity.secondaryLayout.maxSecondaryTiles
    ) {
      const charge = capacity.activeBytes - SSSR_NOISE_BYTES - debugBytes;
      const withoutRetired = SSSR_NOISE_BYTES + (this.active?.charge ?? 0) + charge + debugBytes;
      if (withoutRetired > this.memory.ownerMaxBytes) {
        throw new RangeError("Hybrid Reflections owner cannot hold active and candidate worksets");
      }
      if (withoutRetired + this.retiredBytes > this.memory.ownerMaxBytes) {
        this.cancelHeldViewReservation();
        return false;
      }
      set = this.allocate(capacity);
      this.heldViewReservation?.commit(charge);
      this.cancelHeldViewReservation();
    } else if (this.reservedBytes + debugBytes > this.memory.ownerMaxBytes) {
      this.cancelHeldViewReservation();
      if (this.reservedBytes - this.retiredBytes + debugBytes > this.memory.ownerMaxBytes) {
        throw new RangeError("Hybrid Reflections diagnostic consumer exceeds owner memory ceiling");
      }
      return false;
    } else {
      this.cancelHeldViewReservation();
    }
    const historyWorldQuery=input.worldQuery?.shadowQuery ?? input.gi?.worldFallback?.shadowQuery ?? null;
    const historyWorldEpochs=historyWorldQuery ? `${historyWorldQuery.addressEpoch}|${historyWorldQuery.shadowOpticsEpoch}|${historyWorldQuery.shadowOmmEpoch}`:"";
    const ctx=input.secondaryTransport,env=ctx?.sourceEnvironment;
    // Endpoint geometry identity alone cannot qualify stale incident radiance
    // after actual authored source publication. No per-frame blanket reset.
    const historyLightSources:StaticOpticalDistributionKey|null=ctx?[ctx.lights,ctx.lights.publicationRevision,ctx.lights.authoredIbl.publicationRevision,env?.authoredEnvironment??"",env?.environmentSource??"",Number(env?.directEnvironment===true)]:null;
    const sameSources=historyLightSources===null?this.historyLightSources===null:sameStaticOpticalDistribution(historyLightSources,this.historyLightSources);
    const historyValid =
      set === this.active && !this.invalid && !input.reset && historyKey === this.historyKey &&
      historyWorldQuery===this.historyWorldQuery && historyWorldEpochs===this.historyWorldEpochs && sameSources;
    const staticEstimatorKey=captureAmortizationOff("transport.enable-static-reflection-estimator")&&ctx&&set.capacity.rate===1?
      staticOpticalDistributionKey({world:ctx.worldQuery,lights:ctx.lights,sourceCurrent:ctx.currentAuthoredOpticalContent===true,
        environmentSource:env?.environmentSource,authoredEnvironment:env?.authoredEnvironment,directEnvironment:env?.directEnvironment,
        physical:env?.physical,hasCache:!!input.gi,hasMedium:input.fog?.enabled===true,
        width:input.width,height:input.height,projection:input.camera.viewProjection,camera:ctx.referenceCamera,
        visibilityEnabled:ctx.visibilityEnabled,extra:[set.capacity.traceMode]}):null;
    const opticalPublication=ctx?opticalGeometryPublication(ctx.worldQuery):null;
    const geometryDelta=ctx?opticalGeometryDelta(this.previousOpticalGeometry,opticalPublication,ctx.worldQuery.command):null;
    const staticEstimatorReuse=historyValid&&geometryDelta!==null&&geometryDelta.boxes.length===0&&sameStaticOpticalDistribution(staticEstimatorKey,this.staticEstimatorKey);
    const maxAlpha = screenSpaceReflectionsMaxAlpha(settings);
    const frameTag = ((this.submittedPhase % 4095) + 1) >>> 0;
    const prevFrameTag = historyValid ? this.lastCommittedTag : 0;
    const pending: PendingFrame = {
      input,
      set,
      write: this.readIndex === 0 ? 1 : 0,
      historyValid,
      historyKey,
      historyWorldQuery,
      historyWorldEpochs,historyLightSources,
      opticalGeometryPublication:opticalPublication,opticalGeometryDelta:geometryDelta,
      staticEstimatorKey,staticEstimatorReuse,
      maxAlpha,
      strength: settings.strength,
      frameTag,
      prevFrameTag,
      revertRoughnessC1,
      revertAtrousClearcoat,
      traceDiagnosticBits: reflectionDiagnosticBits("trace"),
      compositeDiagnosticBits: reflectionDiagnosticBits("composite"),
      encoded: false,
      attached: false
    };
    this.pending = pending;
    if(sharedRequested)this.extentAdmissionReceipt=Object.freeze({gbufFrameIndex:input.gbufFrameIndex,reservedChunkSize:this.reservedSharedSize,currentAdmitted,retainedChunkSize:retained,allocatedChunkSize:capacity.hitLightChunkSize,rayQueueCapacity:capacity.rayQueueCapacity,currentMaterialKnown:currentMaterials!=null});
    this.pendingViewProjection.set(input.camera.viewProjection);
    this.pendingInverseProjection.set(input.camera.inverseProjection);
    this.pendingView.set(input.camera.view);
    return true;
  }

  private validateInputs(input: HybridReflectionsFrameInput, capacity: SssrCapacity): void {
    const fullTextures: readonly (readonly [GPUTexture, GPUTextureFormat])[] = [
      ...(input.gbufRt0 ? ([[input.gbufRt0, OPAQUE_DEFERRED_RT0_FORMAT]] as const) : []),
      [input.gbufRt1, OPAQUE_DEFERRED_RT1_FORMAT],
      [input.gbufRt2, OPAQUE_DEFERRED_RT2_FORMAT],
      [input.depth, "depth32float"],
      [input.identity, NATIVE_TEMPORAL_IDENTITY_FORMAT],
      [input.previousIdentity, NATIVE_TEMPORAL_IDENTITY_FORMAT]
    ];
    for (const [texture, format] of fullTextures) {
      if (
        texture.width !== input.width ||
        texture.height !== input.height ||
        texture.depthOrArrayLayers !== 1 ||
        texture.sampleCount !== 1 ||
        texture.format !== format ||
        (texture.usage & GPUTextureUsage.TEXTURE_BINDING) === 0
      ) {
        throw new RangeError(`Refl input ${format} does not match viewport/usage`);
      }
    }
    const lobes = input.gbufReflectionLobes;
    if (lobes !== null && (
      lobes.width !== Math.max(2, input.width) ||
      lobes.height !== input.height ||
      lobes.depthOrArrayLayers !== 1 ||
      lobes.sampleCount !== 1 ||
      (lobes.format !== SSSR_LOBE_FORMAT && lobes.format!==SSSR_LOBE_F90_FORMAT)||
      (lobes.usage & GPUTextureUsage.TEXTURE_BINDING) === 0
    )) {
      throw new RangeError("Refl input lobe texture does not match viewport/usage");
    }
    if (
      input.seed.format !== NATIVE_TEMPORAL_SEED_FORMAT ||
      input.seed.depthOrArrayLayers !== 1 ||
      input.seed.sampleCount !== 1 ||
      (input.seed.usage & GPUTextureUsage.TEXTURE_BINDING) === 0 ||
      !(
        (input.seed.width === input.width && input.seed.height === input.height) ||
        (input.seed.width === 1 && input.seed.height === 1)
      )
    ) {
      throw new RangeError(`Refl input ${NATIVE_TEMPORAL_SEED_FORMAT} does not match velocity contract`);
    }
    if (
      input.nearestDepth.format !== "rg32float" ||
      input.nearestDepth.width !== Math.max(1, input.width >> 1) ||
      input.nearestDepth.height !== Math.max(1, input.height >> 1) ||
      input.nearestDepth.mipLevelCount < Math.max(1, capacity.mipCount - 1)
    ) {
      throw new RangeError("Refl nearest depth does not match UnifiedDepthPyramid contract");
    }
    for (const [buffer, bytes] of [
      [input.currentExposure, 4],
      [input.previousExposure, 4]
    ] as const) {
      if (buffer.size < bytes || (buffer.usage & GPUBufferUsage.STORAGE) === 0) {
        throw new RangeError("Refl exposure buffer has insufficient size/usage");
      }
    }
    if (
      input.diagnostic &&
      (input.diagnostic.buffer.size < capacity.workPixels * 4 ||
        (input.diagnostic.buffer.usage & (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)) !==
          (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) ||
        ![
          "hit-confidence",
          "history-acceptance",
          "sampling",
          "reprojection-reason",
          "endpoint-length"
        ].includes(input.diagnostic.mode))
    ) {
      throw new RangeError("Refl diagnostic consumer must supply a 4*workPixels buffer and valid mode");
    }
    if (
      input.capture &&
      (input.capture.texture.width !== capacity.workWidth ||
        input.capture.texture.height !== capacity.workHeight ||
        (input.capture.texture.format !== "r32uint" && input.capture.texture.format !== "rgba16float") ||
        input.capture.texture.depthOrArrayLayers !== 1 ||
        input.capture.texture.sampleCount !== 1 ||
        !["raw", "reprojected"].includes(input.capture.mode) ||
        input.capture.texture.mipLevelCount !== 1 ||
        (input.capture.texture.usage & (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING)) !==
          (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING))
    ) {
      throw new RangeError("Refl signal capture requires a complete work-sized texture");
    }
    for (const key of [
      "projection",
      "inverseProjection",
      "view",
      "inverseView",
      "inverseViewProjection",
      "viewProjection"
    ] as const) {
      const matrix = input.camera[key];
      if (!matrix || matrix.length !== 16) {
        throw new RangeError(`Refl camera requires complete 4x4 ${key}`);
      }
      for (let index = 0; index < 16; index++) {
        if (!Number.isFinite(Math.fround(matrix[index]!))) {
          throw new RangeError("Refl camera matrix is not finite f32");
        }
      }
    }
  }

  private worldTraceCapabilities(input: HybridReflectionsFrameInput,shared=false): {
    readonly sdfPipe: GPUComputePipeline | null;
    readonly cwbvhPipe: GPUComputePipeline | null;
    readonly hasSurfaceCache: boolean;
    readonly shadowQuery: GiSceneQuery | null;
    readonly materials: GiSceneMaterials | null;
  } {
    const wf = input.gi?.worldFallback ?? null;
    const wq = input.worldQuery ?? null;
    const shadowQuery = (shared?input.secondaryTransport?.worldQuery.query:null) ?? wq?.shadowQuery ?? wf?.shadowQuery ?? null;
    const materials = (shared?input.secondaryTransport?.worldQuery.fullMaterials?.materials:null) ?? wq?.materials ?? wf?.materials ?? null;
    if (!wf && !shadowQuery) {
      return { sdfPipe: null, cwbvhPipe: null, hasSurfaceCache: false, shadowQuery: null, materials: null };
    }
    const withWpo=shadowQuery?.hasWindGeometry===true,partial=shadowQuery?.hasMissingSubtrees===true;
    const exactOnly=withWpo||partial;
    let sdfPipe: GPUComputePipeline | null = null;
    if (!shared && !exactOnly && wf !== null && this.device.limits.maxStorageBuffersPerShaderStage >= 8) {
      sdfPipe = this.programs.pipelines.traceSdf ?? null;
      if (!sdfPipe) {
        void this.compileStage("traceSdf");
      }
    }
    let cwbvhPipe: GPUComputePipeline | null = null;
    if (
      !shared && shadowQuery !== null &&
      shadowQuery.shadowInlineReady &&
      materials !== null &&
      materials !== undefined &&
      shadowQuery.geometryAttributeResources !== null &&
      this.device.limits.maxStorageBuffersPerShaderStage >= 15
    ) {
      cwbvhPipe = this.geometryPipeline("traceCwbvh8",withWpo,partial) ?? null;
      if (!cwbvhPipe) {
        void this.compileGeometryStage("traceCwbvh8",withWpo,partial).catch(()=>undefined);
      }
    }
    const hasSurfaceCache = wf !== null && this.device.limits.maxStorageBuffersPerShaderStage >= 15;
    return { sdfPipe, cwbvhPipe, hasSurfaceCache, shadowQuery, materials };
  }

  private packFrame(pending: PendingFrame, worldFlags: number): void {
    const { input, set, write, historyValid, maxAlpha, strength } = pending;
    const uints = this.scratchU32;
    const floats = this.scratchF32;
    const hasGi = input.gi !== null && input.gi !== undefined;
    const hasFog = Boolean(input.atmosphere && input.fog?.enabled);
    const diagCode = input.diagnostic
      ? input.diagnostic.mode === "hit-confidence"
        ? 1
        : input.diagnostic.mode === "history-acceptance"
          ? 2
          : input.diagnostic.mode === "sampling"
            ? 3
            : input.diagnostic.mode === "reprojection-reason"
              ? 4
              : 5
      : 0;

    uints.set([input.width, input.height, set.capacity.mipCount - 1, input.gbufFrameIndex >>> 0], 0);
    floats.set(
      [
        maxAlpha,
        input.settings.thicknessMeters / input.settings.metersPerWorldUnit,
        input.settings.temporalStability,
        strength
      ],
      4
    );
    uints.set(
      [this.submittedPhase, Number(input.prevLit.valid), Number(historyValid), diagCode],
      8
    );
    uints.set(
      [
        set.capacity.traceTilesX,
        this.device.limits.maxComputeWorkgroupsPerDimension,
        set.capacity.rate === 1 ? 36 : 48,
        set.capacity.rayQueueCapacity
      ],
      12
    );
    floats.set(
      [
        input.settings.metersPerWorldUnit,
        input.allowCoat ? 1 : 0,
        hasGi ? 1 : 0,
        worldFlags
      ],
      16
    );
    const forceClearIneligible = Boolean(input.capture || input.diagnostic);
    const revertReflHitLighting = captureAmortizationOff("revert.refl-hit-lighting");
    const disableHlEmissive = captureAmortizationOff("revert.p1-hl-emissive");
    const disableHlSun = captureAmortizationOff("revert.p1-hl-sun");
    const disableHlLocal = captureAmortizationOff("revert.p1-hl-local");
    const disableHlIndirect = captureAmortizationOff("revert.p1-hl-indirect");
    const revert64Bin = captureAmortizationOff("revert.m4-64bin-compact");
    const chunkFactorMinus1=(pending.sharedChunkSize??REFL_HITLIGHT_CHUNK_SIZE)/REFL_HITLIGHT_CHUNK_SIZE-1;
    const packedWorkFlags =
      ((hasFog ? 1 : 0) |
        (forceClearIneligible ? 4 : 0) |
        (revertReflHitLighting ? 8 : 0) |
        (disableHlEmissive ? 16 : 0) |
        (disableHlSun ? 32 : 0) |
        (disableHlLocal ? 64 : 0) |
        (disableHlIndirect ? 128 : 0) |
        (pending.revertRoughnessC1 ? 256 : 0) |
        (revert64Bin ? 512 : 0) |
        (captureAmortizationOff("revert.r4-hit-visibility-reuse") ? 1024 : 0) |
        (set.capacity.secondaryExact?2048:0) |
        ((chunkFactorMinus1&15)<<12) | (((chunkFactorMinus1>>>4)&7)<<29) |
        ((pending.frameTag & 0xfff) << 16) | (pending.screenCurrentReady?1<<28:0)) >>> 0;
    const packedRateAndMode =
      ((set.capacity.rate & 0xf) | ((set.capacity.traceMode & 3) << 4) | ((write & 1) << 6) | pending.traceDiagnosticBits |
        (pending.staticEstimatorKey?1<<14:0)|(pending.staticEstimatorReuse?1<<15:0)|(pending.screenCandidateReady?1<<17:0)|
        (pending.plannedPrimaryServiceChunks===undefined?0:(1<<29)|((pending.plannedPrimaryServiceChunks&2047)<<18))) >>> 0;
    uints.set(
      [set.capacity.workWidth, set.capacity.workHeight, packedRateAndMode, packedWorkFlags],
      20
    );
    const matrices: readonly ArrayLike<number>[] = [
      input.camera.inverseProjection,
      input.camera.projection,
      input.camera.view,
      input.camera.inverseView,
      input.camera.inverseViewProjection,
      historyValid ? this.previousViewProjection : input.camera.viewProjection,
      historyValid ? this.previousInverseProjection : input.camera.inverseProjection,
      input.prevLit.valid ? input.prevLit.viewProjection : input.camera.viewProjection,
      input.camera.viewProjection
    ];
    for (let m = 0; m < matrices.length; m++) {
      floats.set(matrices[m]!, 24 + m * 16);
    }
    if(set.capacity.secondaryExact){
      const lease=((input.secondaryTransport?.worldQuery.epochs?.leaseSerial??input.worldQuery?.leaseSerial??0)>>>0);
      const size=pending.sharedChunkSize??REFL_HITLIGHT_CHUNK_SIZE;
      if(set.chunkLeaseSerial!==lease||set.chunkPublishedSize!==size){
        const words=set.capacity.chunkUniformStride/4,chunkData=new Uint32Array(set.capacity.ordinaryChunks*words);
        for(let c=0;c<set.capacity.ordinaryChunks;c++){const o=c*words;chunkData[o]=c;chunkData[o+1]=c*size;chunkData[o+2]=pending.sharedChunkCap??set.hlChunkCap;chunkData[o+3]=lease;}
        this.device.queue.writeBuffer(set.chunkUniforms,0,chunkData);set.chunkLeaseSerial=lease;set.chunkPublishedSize=size;
      }
    }
    this.device.queue.writeBuffer(set.uniform, 0, this.scratch);
    set.unsubmittedUploads = true;
  }

  private allocate(capacity: SssrCapacity): Workset {
    const textures: GPUTexture[] = [];
    const buffers: GPUBuffer[] = [];
    const makeTex = (name: string, width: number, height: number, format: GPUTextureFormat): GPUTexture => {
      const resource = this.device.createTexture({
        label: `HybridRefl/${name}`,
        size: [width, height],
        format,
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC
      });
      textures.push(resource);
      this.track(
        resource,
        "texture",
        estimateTextureBytes({ format, width, height, depthOrArrayLayers: 1, mipLevelCount: 1 })
      );
      return resource;
    };
    const makeBuf = (name: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const resource = this.device.createBuffer({ label: `HybridRefl/${name}`, size, usage });
      buffers.push(resource);
      this.track(resource, "buffer", size);
      return resource;
    };
    try {
      const radiance: readonly [GPUTexture, GPUTexture] = [
        makeTex("radiance0 r32uint", capacity.workWidth, capacity.workHeight, "r32uint"),
        makeTex("radiance1 r32uint", capacity.workWidth, capacity.workHeight, "r32uint")
      ];
      const statsBufBytes=(capacity.secondaryLayout.primaryMetaOffsetWords+capacity.secondaryLayout.primaryMetaBankWords)*4;
      const statsUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const statistics: readonly [GPUBuffer, GPUBuffer] = [
        makeBuf("stats0 u16 half", statsBufBytes, statsUsage),
        makeBuf("stats1 u16 half", statsBufBytes, statsUsage)
      ];
      const virtualMotion = makeTex(
        "virtual motion R9/R4",
        capacity.halfWidth,
        capacity.halfHeight,
        "rgba16float"
      );
      const uniform = makeBuf("frame constants", SSSR_UNIFORM_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const { ordinaryChunks, chunkUniformStride } = capacity;
      const chunkUniformWords = chunkUniformStride / 4;
      const chunkUniforms = makeBuf(
        "hitlight chunk uniforms",
        ordinaryChunks * chunkUniformStride,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const hlChunkCap = Math.min(capacity.rayQueueCapacity,capacity.hitLightChunkSize);
      const chunkData = new Uint32Array(ordinaryChunks * chunkUniformWords);
      for (let c = 0; c < ordinaryChunks; c++) {
        const o = c * chunkUniformWords;
        chunkData[o] = c;
        chunkData[o + 1] = c * REFL_HITLIGHT_CHUNK_SIZE;
        chunkData[o + 2] = hlChunkCap;
        chunkData[o + 3] = 0;
      }
      this.device.queue.writeBuffer(chunkUniforms, 0, chunkData);

      const rawAndAux = makeBuf(
        "raw+aux (aliased A-Trous L2)",
        Math.max(8, capacity.tracePixels * 8),
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const rayAndMissBuf = makeBuf(
        "64-bin ray+miss queue (aliased A-Trous L2)",
        Math.max(8, capacity.rayQueueCapacity * REFL_RAY_ENTRY_BYTES),
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const hitWorkBytes = Math.max(capacity.rayQueueCapacity * REFL_RAY_ENTRY_BYTES, capacity.sharedTransport?hlChunkCap*16:capacity.sourceHeight?giSourceHeightHitBytes(hlChunkCap):hlChunkCap*(GI_SCENE_HIT_BYTES+4));
      const hitWorkBuf = makeBuf(
        "miss scratch / chunked HitLight+MirrorList / A-Trous L2",
        hitWorkBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST | (capacity.sharedTransport?GPUBufferUsage.INDIRECT:0)
      );
      const hlTexGeoBytes = capacity.sharedTransport?0:Math.ceil(Math.max(16, hlChunkCap * REFL_CWBVH_GEO_MAT_BYTES) / 256) * 256;
      const hlTexMatBytes = capacity.sharedTransport?16:Math.max(48, hlChunkCap * GI_SCENE_MATERIAL_BYTES);
      const hlSecondary=capacity.secondaryExact&&!capacity.sharedTransport?makeBuf("exact secondary Native closures",hlChunkCap*GI_SECONDARY_MATERIAL_BYTES*(capacity.secondaryExtended?2:1),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST):null;
      const rrPrimaryRays=capacity.sharedTransport?makeBuf("shared actual primary rays",hlChunkCap*48,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST):null;
      const rrPrimaryArgs=capacity.sharedTransport?makeBuf("shared actual primary count",32,GPUBufferUsage.STORAGE|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST):null;
      const rrPending=capacity.sharedTransport?makeBuf("shared unresolved sentinel",16,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST):null;
      const hlScratch = makeBuf(
        "chunked cwbvh geo/mat + GiSceneMaterial disjoint scratch",
        hlTexGeoBytes + hlTexMatBytes,
        GPUBufferUsage.STORAGE
      );
      const secondaryBase = makeBuf(
        "secondary clearcoat pool + sky_frac",
        capacity.secondaryLayout.totalBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      const secHeader = new Uint32Array([
        capacity.traceWidth,
        capacity.traceHeight,
        capacity.traceTilesX,
        capacity.secondaryLayout.maxSecondaryTiles
      ]);
      this.device.queue.writeBuffer(secondaryBase, 0, secHeader);
      const { secondaryContinuationCount } = capacity;
      const secondaryBatchIndices = secondaryContinuationCount > 0
        ? makeBuf("secondary continuation batch indices", secondaryContinuationCount * chunkUniformStride,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT)
        : null;
      if (secondaryBatchIndices) {
        const secondaryBatchData = new Uint32Array(secondaryContinuationCount * chunkUniformWords);
        for (let i = 0; i < secondaryContinuationCount; i++) {
          secondaryBatchData[i * chunkUniformWords] = i;
        }
        this.device.queue.writeBuffer(secondaryBatchIndices, 0, secondaryBatchData);
      }
      const activeTiles = makeBuf(
        "active trace tile list",
        Math.max(1, capacity.traceTiles) * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const glossyTiles = makeBuf(
        "sparse glossy L2/L3 A-Trous tile list + written bitmask",
        (Math.max(1, capacity.tiles) + capacity.glossyBitmaskWords) * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const l23Args = makeBuf(
        "per-chunk mirrorBounce / sparse glossy L2/L3 indirect args",
        capacity.bounceArgsBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      );
      const counts = makeBuf(
        "64-bin counters & cursors",
        SSSR_COUNT_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const args = makeBuf(
        "indirect dispatch args",
        SSSR_INDIRECT_ARGS_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
      );

      let gpuBytes = buffers.reduce((bytes, resource) => bytes + resource.size, 0);
      for (const resource of textures) {
        gpuBytes += estimateTextureBytes({
          format: resource.format,
          width: resource.width,
          height: resource.height,
          depthOrArrayLayers: 1,
          mipLevelCount: 1
        });
      }
      return {
        capacity,
        unsubmittedUploads: true,
        charge: capacity.ownedBytes - SSSR_NOISE_BYTES,
        gpuBytes,
        textures,
        buffers,
        radiance,
        statistics,
        virtualMotion,
        uniform,
        chunkUniforms,chunkLeaseSerial:0,chunkPublishedSize:REFL_HITLIGHT_CHUNK_SIZE,
        rawAndAux,
        rayAndMissBuf,
        hitWorkBuf,
        hlScratch,hlSecondary,rrPrimaryRays,rrPrimaryArgs,rrPending,
        hlTexGeoBytes,
        hlChunkCap,
        secondaryBase,
        secondaryBatchIndices,
        activeTiles,
        glossyTiles,
        l23Args,
        counts,
        args
      };
    } catch (error) {
      for (const resource of [...textures, ...buffers]) {
        this.releaseResource(resource);
      }
      throw error;
    }
  }

  attach(command: GPUCommandContext): void {
    const pending = this.requirePending();
    if (pending.attached || command.closed) {
      throw new Error("Hybrid Reflections command attachment must be unique and open");
    }
    pending.attached = true;
    pending.command = command;
    command.onFinished.addOne(() => {
      if (this.pending === pending) {
        this.commit(command.gpuDone);
      }
    });
    command.onAborted.addOne(() => {
      if (this.pending === pending) {
        this.abort();
      }
    });
  }

  encode(encoder: GPUCommandEncoder): HybridReflectionsResolvedProduct {
    this.assertLive();
    const pending = this.requirePending();
    if (pending.encoded) {
      throw new Error("Hybrid Reflections frame was already encoded");
    }
    const { input, set, write, maxAlpha, strength } = pending;
    this.sharedTransportReceipt=null;
    const gateReceipt={tag:pending.frameTag,gbufFrameIndex:input.gbufFrameIndex,requested:this.gateEmptyAlphaWaves,
      eligible:false,used:false,chunks:0,sourceResetDirect:0,sourceResetGated:0,coreResetDirect:0,coreResetGated:0,replayAdvanceDirect:0,replayAdvanceGated:0};
    const reflectionLobes = this.view(input.gbufReflectionLobes ?? this.dummyReflectionLobes);
    if (input.diagnostic) {
      encoder.clearBuffer(input.diagnostic.buffer, 0, set.capacity.workPixels * 4);
    }
    const diagnostic = input.diagnostic?.buffer ?? this.dummyDiagnostic;
    const debug = { buffer: diagnostic, size: input.diagnostic ? set.capacity.workPixels * 4 : 4 };
    encoder.clearBuffer(set.counts);
    encoder.clearBuffer(
      set.secondaryBase,
      set.capacity.secondaryLayout.historyOffsetWords * 4 + write * set.capacity.secondaryLayout.historyBankWords * 4,
      set.capacity.secondaryLayout.historyBankWords * 4
    );
    const secHistoryLayout=set.capacity.secondaryLayout;
    encoder.clearBuffer(set.secondaryBase,(secHistoryLayout.historyMetaOffsetWords+write*secHistoryLayout.historyMetaBankWords)*4,secHistoryLayout.historyMetaBankWords*4);
    encoder.clearBuffer(set.secondaryBase,(secHistoryLayout.historySourceOffsetWords+write*secHistoryLayout.historyMetaBankWords)*4,secHistoryLayout.historyMetaBankWords*4);
    encoder.clearBuffer(set.secondaryBase,secHistoryLayout.primaryTraceSourceOffsetWords*4,set.capacity.tracePixels*4);
    encoder.clearBuffer(set.statistics[write],secHistoryLayout.primaryMetaOffsetWords*4,secHistoryLayout.primaryMetaBankWords*4);
    encoder.clearBuffer(
      set.secondaryBase,
      set.capacity.secondaryLayout.directionOffsetWords * 4,
      set.capacity.tracePixels * 4 * 2
    );

    const opticalProfile: OpticalProfile =
      input.atmosphere && input.fog !== null
        ? (input.fog?.incidentBuffer?"cloud-incident":input.fog?.rgbExtinction?"cloud-rgb":"cloud")
        : input.atmosphere
          ? "air"
          : "none";
    const gasActive=input.fog?.enabled===true;
    const mediumPhysical=gasActive?(input.secondaryTransport?.sourceEnvironment?.physical??input.atmosphere):input.atmosphere;
    const mediumReady=!gasActive||mediumPhysical!=null;
    const detachedMedium=gasActive&&mediumPhysical!=null&&mediumPhysical!==input.atmosphere;
    const coarseKey=opticalProfile+"/"+detachedMedium;
    const worldCaps = this.worldTraceCapabilities(input,set.capacity.sharedTransport);
    const wf = input.gi?.worldFallback ?? null;
    const wq = input.worldQuery ?? null;
    const shadowQuery = worldCaps.shadowQuery;
    const wantCwbvhShade = worldCaps.cwbvhPipe !== null;
    const secondaryExact=set.capacity.secondaryExact;
    const sharedTransport=set.capacity.sharedTransport;
    if(sharedTransport){
      for(const compact of [false,true]){
        void this.prepareRrSeed(false,compact).catch(()=>undefined);
        if(worldCaps.materials?.secondaryDielectric&&input.primaryVisibilityKey&&input.primaryDescriptorHeap&&input.sourceInstances)void this.prepareRrSeed(true,compact).catch(()=>undefined);
        void this.prepareRrSnapshot(compact).catch(()=>undefined);
      }
      if(!this.rrShade.has(opticalProfile))void this.prepareRrShade(opticalProfile).catch(()=>undefined);
    }
    const expectSurfaceCache = wq?.expectSurfaceCache === true;
    const useSurfaceCache =
      wf !== null &&
      worldCaps.hasSurfaceCache &&
      (wantCwbvhShade
        ? this.materialStage(shadeCwbvhStageFor(opticalProfile, true),secondaryExact) !== undefined
        : this.programs.pipelines[shadeSdfStageFor(opticalProfile, true)] !== undefined);
    const traceHizStage = traceHizStageFor(opticalProfile);
    if (this.programs.pipelines[traceHizStage] === undefined) {
      void this.compileStage(traceHizStage, PipelineCompilationPriority.Normal).catch(() => undefined);
    }
    const shadeCwbvhStage = shadeCwbvhStageFor(opticalProfile, useSurfaceCache);
    const shadeSdfStage = shadeSdfStageFor(opticalProfile, useSurfaceCache);
    if (
      wantCwbvhShade && !sharedTransport &&
      this.materialStage(shadeCwbvhStage,secondaryExact) === undefined &&
      (useSurfaceCache || !expectSurfaceCache)
    ) {
      void this.compileMaterialStage(shadeCwbvhStage,secondaryExact).catch(() => undefined);
    }
    if (!sharedTransport&&wf !== null && worldCaps.hasSurfaceCache && !useSurfaceCache) {
      if (wantCwbvhShade) void this.compileMaterialStage(shadeCwbvhStageFor(opticalProfile, true),secondaryExact);
      else void this.compileStage(shadeSdfStageFor(opticalProfile, true));
    }

    const classifyPipe = this.programs.pipelines.classify;
    const prefixPipe = this.programs.pipelines.prefix64;
    const prepareSecondaryPipe = this.programs.pipelines.prepareSecondaryBatch;
    const planSecondaryPipe = this.programs.pipelines.planSecondaryBatches;
    const scatterPipe = this.programs.pipelines.scatter;
    let traceHizPipe = this.programs.pipelines[traceHizStage] ?? ((opticalProfile==="cloud-rgb"||opticalProfile==="cloud-incident")?undefined:
      this.programs.pipelines.traceHizAirFog ?? this.programs.pipelines.traceHizAir ?? this.programs.pipelines.traceHizNone);
    const prepareWorldPipe = this.programs.pipelines.prepareWorldArgs;
    const compact64Pipe = this.programs.pipelines.compact64Bin;
    const shadeCwbvhPipe = this.materialStage(shadeCwbvhStage,secondaryExact);
    const shadeSdfPipe = this.programs.pipelines[shadeSdfStage];
    const denoisePipe = this.programs.pipelines.denoise;
    if (
      !classifyPipe ||
      !prefixPipe ||
      !prepareSecondaryPipe ||
      !planSecondaryPipe ||
      !scatterPipe ||
      !traceHizPipe ||
      !prepareWorldPipe ||
      !compact64Pipe ||
      !denoisePipe
    ) {
      const missing = !classifyPipe
        ? "classify"
        : !prefixPipe
          ? "prefix64"
          : !prepareSecondaryPipe
            ? "prepareSecondaryBatch"
            : !planSecondaryPipe ? "planSecondaryBatches"
          : !scatterPipe
            ? "scatter"
            : !traceHizPipe
              ? traceHizStage
              : !prepareWorldPipe
                ? "prepareWorldArgs"
                : !compact64Pipe
                  ? "compact64Bin"
                  : "denoise";
      throw new Error(`Hybrid Reflections pipeline ${missing} was not prepared`);
    }

    const geoAttrs = shadowQuery?.geometryAttributeResources ?? null;
    const bankCount = geoAttrs && geoAttrs.bankCount >= 1 && geoAttrs.bankCount <= 4
      ? geoAttrs.bankCount as 1 | 2 | 3 | 4
      : null;
    const resolveStage = bankCount === null ? null : `resolveAttrs${bankCount}` as Stage;
    const shadowStage: Stage = shadowQuery?.hasTransparentShadowCasters
      ? shadowQuery.hasAlphaOmmShadowCasters ? "directShadowTransOmm" : "directShadowTrans"
      : shadowQuery?.hasAlphaOmmShadowCasters ? "directShadowOpaqueOmm" : "directShadowOpaque";
    const cwbvhPipe = captureAmortizationOff("revert.p1-refl-hit-light") ? null : worldCaps.cwbvhPipe;
    const withWpo=shadowQuery?.hasWindGeometry===true,partial=shadowQuery?.hasMissingSubtrees===true;
    const exactOnly=withWpo||partial;
    const windBindings=!sharedTransport&&withWpo&&shadowQuery&&pending.command?shadowQuery.windBindings(pending.command):undefined;
    const exactG1=this.exactGeometryLayout(withWpo,partial);
    const resolveAttrsPipe = resolveStage === null ? null : this.geometryPipeline(resolveStage,withWpo,partial,set.capacity.sourceHeight) ?? null;
    const directEvalPipe = this.materialStage("directEval",secondaryExact) ?? null;
    const alphaSource = !sharedTransport&&cwbvhPipe!==null && shadowQuery?.hasAlphaTestedGeometry && pending.command && this.device.limits.maxStorageBuffersPerShaderStage>=15
      ? shadowQuery.resolveInlineShadowAlpha(pending.command,set.hlChunkCap*2) : null;
    const localMirror=shadowQuery!==null&&!shadowQuery?.hasAlphaTestedGeometry&&this.supportsLocalMirror()&&!captureAmortizationOff("revert.r4-mirror-continuation");
    if(alphaSource!==null&&!sharedTransport)this.ensureMirrorAlphaReplay(withWpo,partial);
    const mirrorAlphaReplay=this.mirrorAlphaReplay.get(this.exactGeometryKey(withWpo,partial));
    const alphaShadowStage=(shadowStage+"Alpha") as Stage;
    if(alphaSource!==null){
      if(this.geometryPipeline(alphaShadowStage,withWpo,partial)===undefined)
        void this.compileGeometryStage(alphaShadowStage,withWpo,partial).catch(()=>undefined);
      for(const stage of ["directShadowAlphaResolve","gatherWorldAlpha","resolveWorldAlpha"] as const)
        if(this.programs.pipelines[stage]===undefined)void this.compileStage(stage).catch(()=>undefined);
    }
    const useAlpha=alphaSource!==null&&alphaSource.batch.capacity>=set.hlChunkCap*2&&(sharedTransport||(this.geometryPipeline(alphaShadowStage,withWpo,partial)!==undefined&&this.programs.pipelines.directShadowAlphaResolve!==undefined))&&this.programs.pipelines.gatherWorldAlpha!==undefined&&this.programs.pipelines.resolveWorldAlpha!==undefined;
    const directShadowPipe = this.geometryPipeline(useAlpha?alphaShadowStage:shadowStage,withWpo,partial) ?? null;
    const mirrorStage:Stage=localMirror?"mirrorBounceLocal":"mirrorBounce";
    const mirrorBouncePipe = this.geometryPipeline(mirrorStage,withWpo,partial) ?? null;
    if (shadowQuery!==null&&shadowQuery.shadowInlineReady) {
      if(!sharedTransport&&this.materialStage("directEval",secondaryExact)===undefined)void this.compileMaterialStage("directEval",secondaryExact).catch(()=>undefined);
      const actualGeometryStages:readonly (Stage|null)[]=sharedTransport?[]:[resolveStage,shadowStage,mirrorStage];
      for (const stage of actualGeometryStages) {
        if (stage !== null && this.geometryPipeline(stage,withWpo,partial,set.capacity.sourceHeight)===undefined) {
          void this.compileGeometryStage(stage,withWpo,partial,PipelineCompilationPriority.Normal,set.capacity.sourceHeight).catch(()=>undefined);
        }
      }
    }
    const materials = worldCaps.materials;
    const certifiedSpawn=materials?.secondaryDielectric===true;
    const spawnRows=certifiedSpawn&&input.primaryVisibilityKey&&input.primaryDescriptorHeap&&input.sourceInstances?shadowQuery?.rasterSpawnRows??null:null;

    if(sharedTransport&&certifiedSpawn&&spawnRows&&shadowQuery){void shadowQuery.prepareScreenCandidateTrace().catch(()=>undefined);}
    const acquireVtFeedback = wq?.acquireVtQueryFeedback ?? wf?.acquireVtQueryFeedback;
    const admittedChunk=sharedTransport?this.admittedSharedChunk(input):0;
    const actualChunkSize=sharedTransport?(admittedChunk>=Math.min(set.capacity.rayQueueCapacity,set.capacity.hitLightChunkSize)?set.capacity.hitLightChunkSize:
      Math.min(set.capacity.hitLightChunkSize,reflectionSharedChunkSize(admittedChunk))):REFL_HITLIGHT_CHUNK_SIZE;
    const actualChunkCap=sharedTransport?Math.min(set.capacity.rayQueueCapacity,actualChunkSize):set.hlChunkCap;
    // The allocated queue is a worst-case storage envelope, not the number
    // of current CPU service batches. Current certified raster source bounds
    // account primary and coat independently. Uncertain geometry/material
    // retains full same-frame processing, including all true new demands.
    const gateChunks=reflectionChunkCount(set.capacity.rayQueueCapacity,actualChunkSize);
    const revertSecondaryPlan=captureAmortizationOff("revert.r4-secondary-batch-plan");
    const bound=!revertSecondaryPlan&&input.allowCoat?input.secondaryReceiverBound?.(set.capacity):undefined;
    const primaryBound=sharedTransport&&!revertSecondaryPlan?input.primaryReceiverBound?.(set.capacity,pending.maxAlpha):undefined;
    const primaryMax=set.capacity.traceWidth*set.capacity.traceHeight;
    const primaryUpper=primaryBound&&primaryBound.frameIndex===input.gbufFrameIndex&&Number.isSafeInteger(primaryBound.upper)&&primaryBound.upper>=0&&primaryBound.upper<=primaryMax?primaryBound.upper:primaryMax;
    const coatUpper=input.allowCoat||revertSecondaryPlan?Math.min(set.capacity.secondaryLayout.maxSecondaryTiles,bound&&bound.frameIndex===input.gbufFrameIndex&&Number.isSafeInteger(bound.upper)&&bound.upper>=0&&bound.upper<=set.capacity.traceTiles?bound.upper:set.capacity.traceTiles)*64:0;
    const domainPlan=planTransportDomain(sharedTransport&&!revertSecondaryPlan?primaryUpper+coatUpper:set.capacity.rayQueueCapacity,actualChunkSize);
    const actualChunks=domainPlan.ranges.length;
    pending.plannedPrimaryServiceChunks=sharedTransport&&actualChunks<gateChunks?actualChunks:undefined;
    pending.sharedChunkSize=actualChunkSize;pending.sharedChunkCap=actualChunkCap;
    const sharedPrimary=sharedTransport&&admittedChunk>=actualChunkCap&&pending.command&&materials?.secondaryExact&&shadowQuery?input.secondaryTransport?.owner.preparePrimary(pending.command,actualChunkCap,false,materials.secondaryRecordBytes,materials.secondaryDielectric,input.fog?.enabled===true,materials.hasSourceHeight,shadowQuery.hasQualifiedZeroAlphaGeometry(pending.command)&&!captureAmortizationOff("revert.transport-exact-zero-alpha"))??null:null;
    const compact=sharedPrimary?.compactFacts===true&&sharedPrimary.compactMaterials===true;
    const rrCurrentSeed=(!certifiedSpawn||spawnRows&&shadowQuery?.solidSpawnTraceReady)?this.rrSeeds.get(`${certifiedSpawn}/${compact}`):undefined;
    const rrCurrentSnapshot=this.rrSnapshots.get(compact);
    const sharedPrerequisitesReady=Boolean(sharedTransport&&admittedChunk>=actualChunkCap&&rrCurrentSeed&&rrCurrentSnapshot&&this.rrShade.has(opticalProfile)&&input.secondaryTransport?.owner&&sharedPrimary&&
      pending.command&&input.secondaryTransport.worldQuery.ready&&input.secondaryTransport.worldQuery.epochsConsistent&&
      shadowQuery?.standaloneTraceReady&&shadowQuery===input.secondaryTransport.worldQuery.query&&materials?.secondaryExact&&materials===input.secondaryTransport.worldQuery.fullMaterials?.materials&&actualChunkCap<=(shadowQuery?.hasQualifiedZeroAlphaGeometry(pending.command!)?materials.secondaryDirectSpanCapacity:materials.hitCapacity)&&
      (!shadowQuery.hasAlphaTestedGeometry||materials.hasCoverage)&&
      (!materials.hasSourceHeight||set.capacity.sourceHeight)&&(!materials.secondaryExtended||set.capacity.secondaryExtended));
    const sharedContext=input.secondaryTransport;
    const sharedProfile=sharedPrerequisitesReady&&sharedContext&&pending.command&&shadowQuery&&materials?
      sharedContext.owner.prepareCurrentProfile(pending.command,{
        worldQuery:sharedContext.worldQuery,query:shadowQuery,materials,lights:sharedContext.lights,lightGrid:sharedContext.lightGrid,
        ...(sharedContext.sourceEnvironment??{physical:input.atmosphere??null}),cache:wf?.surfaceCache.lookupResources??null,physicalChartCache:sharedContext.physicalChartCache,lightingField:sharedContext.lightingField??null,visibleLighting:sharedContext.visibleLighting??null,broadWorld:sharedContext.broadWorld??wf?.worldSdf??null,broadUncertainRisk:sharedContext.broadUncertainRisk,allSceneBounds:sharedContext.allSceneBounds,
        referenceCamera:sharedContext.referenceCamera,fog:input.fog??null,mediumEnabled:input.fog?.enabled===true,allowProvisionalIncident:sharedContext.allowPhysicalChart===true&&!captureAmortizationOff("revert.transport-chart-reconstruction")
      }):null;
    if(sharedProfile?.failure!==null&&sharedProfile?.failure!==undefined)throw sharedProfile.failure;
    // Keep the same actual world demand route while its common solver is
    // cold. Clearing this flag would wrongly allow camera-angle history
    // on sharp direction-sensitive conductors.
    const sharedReady=sharedPrerequisitesReady;
    const geometryReady = sharedReady||Boolean(!sharedTransport&&cwbvhPipe && resolveAttrsPipe && directEvalPipe&&directShadowPipe&&mirrorBouncePipe&&shadeCwbvhPipe && pending.command && materials && shadowQuery &&
      (!withWpo||windBindings!==undefined) && (!secondaryExact||materials.secondaryExact===true) && (!set.capacity.secondaryExtended||materials.secondaryExtended===true) && set.hlChunkCap <= materials.hitCapacity);
    const cwbvhG1 = !sharedTransport&&geometryReady && pending.command && shadowQuery
      ? shadowQuery.encodeInlineShadowGroup(pending.command, exactG1)
      : null;
    const needsMaterialFeedback=materials?.virtual===true||(secondaryExact&&materials?.secondaryVirtual===true);
    const vtFeedback = geometryReady && needsMaterialFeedback && pending.command
      ? acquireVtFeedback?.(pending.command)
      : undefined;
    const sdfPipe = worldCaps.sdfPipe;
    // R1.02: Only trigger SDF world-shade compilation when CWBVH-8 HitLight is genuinely unavailable
    // (low-storage device, uncached query, revert flag, or missing VT feedback) — NEVER merely because
    // CWBVH HitLight compute stages are still finishing their own async compile on startup frames.
    const cwbvhStructurallyAvailable = Boolean(
      cwbvhPipe &&
        resolveStage !== null &&
        shadowQuery?.shadowInlineReady &&
        materials &&
        set.hlChunkCap <= materials.hitCapacity &&
        !pending.revertRoughnessC1
    );
    const needSdfWorldShade =
      !exactOnly && !secondaryExact && (!cwbvhStructurallyAvailable || (cwbvhG1 !== null && needsMaterialFeedback && !vtFeedback));
    if (needSdfWorldShade && wf !== null && !shadeSdfPipe) {
      void this.compileStage(shadeSdfStage).catch(() => undefined);
    }
    const legacyRoute = selectReflectionWorldRoute(sharedReady||cwbvhG1 !== null, needsMaterialFeedback, vtFeedback !== undefined,
      Boolean(!exactOnly && !secondaryExact && wf !== null && sdfPipe && shadeSdfPipe), !exactOnly&&!secondaryExact&&pending.revertRoughnessC1);
    if(sharedTransport)this.currentSharedRouteEvidence=Object.freeze({gbufFrameIndex:input.gbufFrameIndex,actualChunkCap,admittedChunk,primaryBound:primaryBound??null,coatBound:bound??null,primaryUpper,coatUpper,plannedServiceChunks:actualChunks,allocatedGateChunks:gateChunks,domainServiceMode:domainPlan.mode,sourceDomainUpper:domainPlan.sourceUpper,sourceEnvironment:input.secondaryTransport?.sourceEnvironment?.environmentSource??null,directEnvironment:input.secondaryTransport?.sourceEnvironment?.directEnvironment??null,sourceRuntime:!!input.secondaryTransport?.sourceEnvironment?.physical,authoredMap:!!input.secondaryTransport?.sourceEnvironment?.authoredEnvironment,sharedPrerequisitesReady,sharedProfileReady:sharedProfile?.ready??false,sharedProfileReason:sharedProfile?.ready===true?null:"current-shared-profile-pending",rrSeed:!!rrCurrentSeed,certifiedSpawn,spawnRows:!!spawnRows,rrSnapshot:!!rrCurrentSnapshot,compactFacts:compact,rrShade:this.rrShade.has(opticalProfile),sharedPrimary:!!sharedPrimary,currentWorldReady:input.secondaryTransport?.worldQuery.ready??false,currentWorldEpochs:input.secondaryTransport?.worldQuery.epochsConsistent??false,currentShadowIdentity:shadowQuery===input.secondaryTransport?.worldQuery.query,currentMaterialIdentity:materials===input.secondaryTransport?.worldQuery.fullMaterials?.materials,materialExact:materials?.secondaryExact??false,materialCoverage:materials?.hasCoverage??false,needsMaterialFeedback,feedbackReady:vtFeedback!==undefined,routeCwbvh:legacyRoute.cwbvh,routeSdf:legacyRoute.sdf});
    // A current full exact route is the physical product. The optional
    // raster triangle best-bound accelerator may be unavailable on a storage
    // limit; that must not retain invalid previous-camera incident radiance.
    pending.screenCurrentReady=Boolean(sharedTransport&&legacyRoute.cwbvh&&sharedPrerequisitesReady&&sharedProfile?.ready);
    pending.screenCandidateReady=Boolean(pending.screenCurrentReady&&certifiedSpawn&&(compact?shadowQuery?.compactFactTraceReady(true,true):shadowQuery?.screenCandidateTraceReady));
    // The native dynamic atrium actual candidate admitted zero strata and
    // consumed extra dispatch topology. Retire this unqualified experiment
    // from production; the ordinary classifier emits all independent rays.
    // The explicit factory remains only for isolated research/negative evidence.
    const sceneCommand=pending.command;
    const sceneField=input.secondaryTransport?.lightingField;
    const sceneVisible=input.secondaryTransport?.visibleLighting?.lighting;
    const coarseRisk=input.secondaryTransport?.broadUncertainRisk;
    // Known current raster endpoints are not disabled by unrelated uncertain
    // sources. Every actual segment checks that same command's risk tree.
    const screenRisk=sceneCommand&&coarseRisk?.commandId===sceneCommand.id&&
      coarseRisk.lease===input.secondaryTransport?.worldQuery.epochs.leaseSerial&&
      coarseRisk.size>=16&&coarseRisk.size<=coarseRisk.buffer.size&&coarseRisk.size<=this.device.limits.maxStorageBufferBindingSize?coarseRisk:null;
    const screenFieldCurrent=sceneCommand&&sceneField?.commandId===sceneCommand.id&&sceneField.lease===screenRisk?.lease;
    const sceneSupport=sceneCommand&&materials?.lease.isCurrent(sceneCommand)&&pending.screenCurrentReady&&(screenFieldCurrent||sceneVisible?.commandId===sceneCommand.id)&&shadowQuery&&screenRisk&&captureSceneFieldCandidate()?this.publishSceneSupport(sceneCommand,input,materials,screenRisk):null;
    // This is a distinct ordinary first-query product. Do not wait for the
    // former GI legacy SDF/HitLight combination or the full exact route's
    // material/optical choice before preparing its own pipeline. The current
    // risk tree already represents every bounded excluded optical source;
    // qualification is per ray in the shader, not a second global boundary gate.
    const coarseWorld=input.secondaryTransport?.broadWorld??wf?.worldSdf??null;
    const coarseEnabled=captureAmortizationOff("candidate.transport-refl-coarse-sdf")&&mediumReady&&captureSceneFieldCandidate()&&sharedTransport&&
      input.secondaryTransport?.visibilityEnabled===true&&this.device.limits.maxStorageBuffersPerShaderStage>=13;
    if(coarseEnabled)this.prepareCoarseScene(opticalProfile,detachedMedium);
    const coarseFieldCurrent=!!(sceneCommand&&sceneField?.commandId===sceneCommand.id);
    const coarseRiskCurrent=!!(sceneCommand&&coarseRisk?.commandId===sceneCommand.id&&coarseRisk.lease===sceneField?.lease&&coarseRisk.size>=16&&coarseRisk.size<=coarseRisk.buffer.size);
    const coarseWorldCurrent=!!(sceneCommand&&coarseWorld?.qualifiedTraceReady(sceneCommand,sceneField?.lease));
    const coarsePipe=coarseEnabled?this.coarsePipes.get(coarseKey):undefined;
    const coarseProgramReady=!!(coarsePipe&&this.coarsePrepare&&this.coarseG1Layout&&this.coarseG3Layout);
    // Failed ordinary candidates and sharp/complex rays still demand current
    // exact facts. Reserve that product before dispatching; this is capacity
    // for real fallback, not ordering the exact query ahead of the coarse one.
    const coarseFallbackReady=legacyRoute.cwbvh&&sharedPrerequisitesReady&&sharedProfile?.ready===true;
    const coarseOriginReady=!!(input.primaryVisibilityKey&&shadowQuery?.physicalOrdinalBuffer&&sceneSupport);
    const coarseReady=coarseOriginReady&&coarseEnabled&&coarseFieldCurrent&&coarseRiskCurrent&&coarseWorldCurrent&&coarseProgramReady&&coarseFallbackReady;
    // The ordinary qualified coarse stage owns the tail queue; never additionally
    // run the older all-or-nothing SDF route on that same tail.
    const route=coarseReady?{cwbvh:true,sdf:false,flags:2}:legacyRoute;
    if(this.currentSharedRouteEvidence)this.currentSharedRouteEvidence=Object.freeze({...this.currentSharedRouteEvidence,coarseReady,coarseEnabled,coarseFieldCurrent,coarseRiskCurrent,coarseWorldCurrent,coarseProgramReady,coarseFallbackReady,coarseOriginReady,coarseCompileError:this.coarsePrepareError??this.coarseCompileErrors.get(coarseKey)??null,routeCwbvh:route.cwbvh,routeSdf:route.sdf});
    this.packFrame(pending,route.flags|(coarseReady?4:0));
    recordNativeFact(encoder,"refl.currentScreenCurrentReady",Number(pending.screenCurrentReady));
    recordNativeFact(encoder,"refl.currentScreenCandidateReady",Number(pending.screenCandidateReady));
    // An unqualified exact geometry profile is pending, never an SDF/static
    // substitute or a successful world-product receipt.
    recordNativeFact(encoder,"refl.exactGeometryPending",Number((exactOnly||secondaryExact)&&!route.cwbvh));


    // ── Shared Optical G2 & SurfaceCache G1 Bind Groups ──
    const shadeG1 =
      useSurfaceCache && wf !== null
        ? this.groups.create(this.device, {
            layout: this.programs.shadeG1CacheLayout,
            entries: [
              wf.surfaceCache.lookupResources.keys,
              wf.surfaceCache.lookupResources.life,
              wf.surfaceCache.lookupResources.geometry,
              wf.surfaceCache.lookupResources.material,
              wf.surfaceCache.lookupResources.indirect,
              wf.surfaceCache.lookupResources.sun,
              wf.surfaceCache.lookupResources.worldUniform,
              wf.surfaceCache.lookupResources.local
            ].map((buffer, binding) => ({ binding, resource: { buffer } }))
          })
        : this.emptyBindGroup;
    const envSpecView =
      input.environmentSpecular ??
      input.atmosphere?.ibl?.views.specular ??
      this.dummyGiOctView;
    const envMapView =
      input.secondaryTransport?.sourceEnvironment?.authoredEnvironment??wq?.authoredEnvironment??wf?.authoredEnvironment??
      (opticalProfile !== "none" && input.atmosphere && input.atmosphere.ibl?.hasDynamicSkyContent
        ? input.atmosphere.ibl.views.skyCloudField : this.dummyAuthoredEnvView);
    const shadeG2Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: input.gi ? this.view(input.gi.octFiltered) : this.dummyGiOctView },
      { binding: 1, resource: { buffer: input.gi ? input.gi.probeGeometry : this.dummyGiProbeGeom } },
      { binding: 2, resource: envMapView },
      { binding: 8, resource: envSpecView }
    ];
    if (opticalProfile !== "none" && input.atmosphere) {
      shadeG2Entries.push(
        { binding: 3, resource: { buffer: input.atmosphere.parameters } },
        { binding: 4, resource: input.atmosphere.luts.views.transmittance },
        {
          binding: 5,
          resource: input.atmosphere.atmosphereView?.skyView ?? input.atmosphere.luts.views.worldSkyView
        },
        { binding: 6, resource: input.atmosphere.atmosphereView!.aerialPerspective },
        { binding: 7, resource: input.atmosphere.luts.sampler }
      );
      if ((opticalProfile === "cloud"||opticalProfile==="cloud-rgb"||opticalProfile==="cloud-incident") && input.fog) {
        shadeG2Entries.push(
          { binding: 9, resource: { buffer: input.fog.parametersBuffer } },
          { binding: 10, resource: input.fog.scatterView },
          { binding: 11, resource: input.atmosphere.luts.views.irradiance },
          ...(opticalProfile==="cloud-rgb"?[{binding:12,resource:input.fog.scatterExtinctionView!}]:[]),
          ...(opticalProfile==="cloud-incident"?[{binding:13,resource:{buffer:input.fog.incidentBuffer!}}]:[])
        );
      }
    }
    const shadeG2 = this.groups.create(this.device, {
      layout: this.programs.shadeG2Layouts[opticalProfile],
      entries: shadeG2Entries
    });
    const shadeFog=secondaryExact||opticalProfile==="cloud"||opticalProfile==="cloud-rgb"||opticalProfile==="cloud-incident";
    const shadeG3 = this.groups.create(this.device, {
      layout: shadeFog?this.programs.shadeG3FogLayout:this.programs.shadeG3Layout,
      entries: [
        { binding: 0, resource: { buffer: set.rawAndAux } },
        { binding: 1, resource: { buffer: set.secondaryBase } },
        ...(shadeFog?[{binding:2,resource:{buffer:set.counts}}]:[])
      ]
    });

    // ── Pass Scope 1 (Scope 388): Refl/ClassifyBinSort ──
    const classifyG0 = this.groups.create(this.device, {
      layout: this.programs.classifyG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: this.view(input.gbufRt1) },
        { binding: 2, resource: this.view(input.gbufRt2) },
        { binding: 3, resource: reflectionLobes },
        { binding: 4, resource: this.view(input.depth) },
        { binding: 5, resource: this.view(input.nearestDepth) },
        { binding: 6, resource: this.view(input.identity) },
        { binding: 7, resource: { buffer: this.noiseTables } }
      ]
    });
    const classifyG1 = this.groups.create(this.device, {
      layout: this.programs.classifyG1Layout,
      entries: [
        { binding: 0, resource: { buffer: set.activeTiles } },
        { binding: 1, resource: { buffer: set.rawAndAux } },
        { binding: 2, resource: { buffer: set.counts } },
        { binding: 3, resource: this.view(set.virtualMotion) },
        { binding: 4, resource: this.view(set.radiance[write]) },
        { binding: 5, resource: { buffer: set.secondaryBase } },
        { binding: 6, resource: debug }
      ]
    });
    const prefixG0 = this.groups.create(this.device, {
      layout: this.programs.prefixG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: set.counts } },
        { binding: 2, resource: { buffer: set.args } }
      ]
    });
    const secondaryPlanGroup = revertSecondaryPlan || !input.allowCoat || set.secondaryBatchIndices === null ? null : this.groups.create(this.device,{layout:this.programs.planSecondaryBatchesG0Layout,entries:[
      {binding:0,resource:{buffer:set.counts}},{binding:1,resource:{buffer:set.secondaryBase}},{binding:2,resource:{buffer:set.secondaryBatchIndices}}
    ]});
    const maxContinuations=bound&&Number.isSafeInteger(bound.upper)&&bound.upper>=0&&bound.upper<=set.capacity.traceTiles
      ? Math.max(0,Math.ceil(bound.upper/set.capacity.secondaryLayout.maxSecondaryTiles)-1)
      : set.capacity.secondaryContinuationCount;
    pending.secondaryBound=bound;
    pending.encodedSecondaryContinuations=(input.allowCoat||revertSecondaryPlan)?maxContinuations:0;
    const prepareSecondaryGroups = Array.from({ length:pending.encodedSecondaryContinuations }, (_, batchIndex) =>
      this.groups.create(this.device, {
        layout: this.programs.prepareSecondaryBatchG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.counts } },
          { binding: 1, resource: { buffer: set.activeTiles } },
          { binding: 3, resource: { buffer: set.secondaryBase } },
          { binding: 4, resource: { buffer: set.uniform } },
          { binding: 5, resource: { buffer: set.secondaryBatchIndices!, offset: batchIndex * set.capacity.chunkUniformStride, size: 4 } }
        ]
      })
    );
    const scatterG0 = this.groups.create(this.device, {
      layout: this.programs.scatterG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: set.activeTiles } },
        { binding: 2, resource: { buffer: set.args } },
        { binding: 3, resource: { buffer: set.rawAndAux } },
        { binding: 4, resource: { buffer: set.counts } },
        { binding: 5, resource: { buffer: set.rayAndMissBuf } },
        { binding: 6, resource: { buffer: set.secondaryBase } }
      ]
    });

    const classifyPass = beginNativeComputePass(encoder, 388, { label: "Refl/ClassifyBinSort" });
    classifyPass.setPipeline(classifyPipe);
    classifyPass.setBindGroup(0, classifyG0);
    classifyPass.setBindGroup(1, classifyG1);
    classifyPass.dispatchWorkgroups(set.capacity.traceTilesX, set.capacity.traceTilesY);
    classifyPass.setPipeline(prefixPipe);
    classifyPass.setBindGroup(0, prefixG0);
    classifyPass.dispatchWorkgroups(1, 1, 1);
    if(secondaryPlanGroup!==null){
      classifyPass.setPipeline(planSecondaryPipe);classifyPass.setBindGroup(0,secondaryPlanGroup);
      classifyPass.dispatchWorkgroups(Math.ceil(set.capacity.secondaryContinuationCount/64));
    }
    classifyPass.setPipeline(scatterPipe);
    classifyPass.setBindGroup(0, scatterG0);
    classifyPass.dispatchWorkgroupsIndirect(set.args, REFL_SCATTER_ARGS_OFFSET);
    classifyPass.end();

    // ── Pass Scope 2 (Scope 184): Refl/TraceHiz (Fused Hi-Z + Inline Screen Shade + True 64-Bin Compaction) ──
    let screenFieldGroup:GPUBindGroup|null=null;let screenFieldG2=shadeG2;
    const field=sceneField,visible=sceneVisible,fieldCommand=sceneCommand;
    if(mediumReady&&sceneSupport&&screenRisk&&fieldCommand&&shadowQuery&&input.primaryVisibilityKey&&input.sourceInstances&&input.gbufRt0&&input.secondaryTransport?.visibilityEnabled===true&&this.device.limits.maxStorageBuffersPerShaderStage>=(opticalProfile==="cloud-incident"?13:12)){
      const useVisible=visible?.commandId===fieldCommand.id;const fieldKey=opticalProfile+"/"+useVisible+"/"+detachedMedium;
      if(!this.screenFieldPipes.has(fieldKey))void this.prepareScreenField(opticalProfile,useVisible,detachedMedium).catch(()=>undefined);
      const fieldPipe=this.screenFieldPipes.get(fieldKey);
      if(fieldPipe&&this.screenFieldLayout){
        screenFieldGroup=this.groups.create(this.device,{layout:this.screenFieldLayout,entries:[{binding:0,resource:{buffer:screenFieldCurrent&&field?field.geometry:this.dummyGiProbeGeom}},{binding:1,resource:{buffer:input.sourceInstances}},{binding:2,resource:{buffer:shadowQuery.physicalOrdinalBuffer}},{binding:3,resource:sceneSupport},{binding:4,resource:{buffer:screenRisk.buffer,size:screenRisk.size}}]});
        const entries=shadeG2Entries.map(e=>useVisible&&e.binding===0?{binding:0,resource:this.view(visible!.incident)}:useVisible&&e.binding===8?{binding:8,resource:this.view(visible!.solar)}:e);
        if(input.atmosphere&&!detachedMedium)entries.push({binding:14,resource:input.atmosphere.luts.views.irradiance},{binding:15,resource:input.atmosphere.luts.views.multiScattering});
        if(detachedMedium&&mediumPhysical)entries.push({binding:16,resource:{buffer:input.fog!.parametersBuffer}},{binding:17,resource:{buffer:mediumPhysical.parameters}},{binding:18,resource:mediumPhysical.luts.views.transmittance},{binding:19,resource:mediumPhysical.luts.views.irradiance},{binding:20,resource:mediumPhysical.luts.views.multiScattering},{binding:21,resource:mediumPhysical.luts.sampler});
        screenFieldG2=this.groups.create(this.device,{layout:this.screenVisibleG2.get(fieldKey)!,entries});
        traceHizPipe=fieldPipe;
      }
    }
    recordNativeFact(encoder,"refl.currentScreenFieldReady",Number(screenFieldGroup!==null));
    const traceHizG0 = this.groups.create(this.device, {
      layout: screenFieldGroup?this.screenFieldG0Layout!:this.programs.traceHizG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: this.view(input.gbufRt1) },
        { binding: 2, resource: this.view(input.gbufRt2) },
        { binding: 3, resource: this.view(input.depth) },
        { binding: 4, resource: this.view(input.nearestDepth) },
        { binding: 5, resource: this.view(input.identity) },
        { binding: 6, resource: { buffer: input.currentExposure, size: 4 } },
        { binding: 7, resource: reflectionLobes },
        { binding: 8, resource: { buffer: set.args } },
        { binding: 9, resource: screenFieldGroup?this.view(input.primaryVisibilityKey!):input.prevLit.hdrView },
        { binding: 10, resource: screenFieldGroup?this.view(input.gbufRt0!):input.prevLit.depthView },
        { binding: 11, resource: this.linearSampler },
        { binding: 12, resource: { buffer: set.rayAndMissBuf } }
      ]
    });
    const traceHizG3 = this.groups.create(this.device, {
      layout: this.programs.traceHizG3Layout,
      entries: [
        { binding: 0, resource: { buffer: set.rawAndAux } },
        { binding: 1, resource: { buffer: set.hitWorkBuf } },
        { binding: 2, resource: { buffer: set.counts } },
        { binding: 3, resource: { buffer: set.secondaryBase } }
      ]
    });
    const prepWorldG0 = this.groups.create(this.device, {
      layout: this.programs.prepareWorldG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: set.counts } },
        { binding: 2, resource: { buffer: set.args } },
        { binding: 3, resource: { buffer: set.l23Args } }
      ]
    });
    const compact64G0 = this.groups.create(this.device, {
      layout: this.programs.compact64G0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: set.args } },
        { binding: 2, resource: { buffer: set.hitWorkBuf } },
        { binding: 3, resource: { buffer: set.counts } },
        { binding: 4, resource: { buffer: set.rayAndMissBuf } }
      ]
    });

    const coarseGroups=coarseReady&&coarseWorld&&coarseRisk&&sceneField&&sceneSupport&&input.primaryVisibilityKey&&shadowQuery?(()=>{
      const traceRes=coarseWorld.tracingResources;
      const g0=this.groups.create(this.device,{layout:this.programs.sdfG0Layout,entries:[{binding:0,resource:{buffer:traceRes.fineTable}},{binding:1,resource:{buffer:traceRes.coarseTable}},{binding:2,resource:traceRes.fineAtlasView},{binding:3,resource:traceRes.coarseAtlasView},{binding:4,resource:{buffer:traceRes.window}},{binding:7,resource:traceRes.linearSampler},{binding:8,resource:{buffer:traceRes.sdfBlob}}]});
      const g1=this.groups.create(this.device,{layout:this.coarseG1Layout!,entries:[{binding:0,resource:{buffer:set.uniform}},{binding:1,resource:{buffer:set.args}},{binding:2,resource:{buffer:set.rawAndAux}},{binding:3,resource:{buffer:set.hitWorkBuf}},{binding:4,resource:{buffer:set.rayAndMissBuf}},{binding:5,resource:{buffer:set.secondaryBase}},{binding:6,resource:{buffer:set.counts}},{binding:7,resource:{buffer:input.currentExposure,size:4}},{binding:8,resource:this.view(input.gbufRt1)},{binding:9,resource:this.view(input.gbufRt2)},{binding:10,resource:this.view(input.depth)},{binding:11,resource:reflectionLobes},{binding:12,resource:this.view(input.primaryVisibilityKey!)},{binding:13,resource:{buffer:shadowQuery.physicalOrdinalBuffer}}]});
      const g3=this.groups.create(this.device,{layout:this.coarseG3Layout!,entries:[{binding:0,resource:{buffer:sceneField.geometry}},{binding:1,resource:{buffer:coarseRisk.buffer,size:coarseRisk.size}},{binding:2,resource:sceneSupport}]});
      const physical=mediumPhysical;
      const g2=opticalProfile==="none"&&!detachedMedium?this.emptyBindGroup:this.groups.create(this.device,{layout:this.coarseMediumLayouts.get(coarseKey)!,entries:[{binding:0,resource:{buffer:physical!.parameters}},{binding:1,resource:physical!.luts.views.transmittance},{binding:2,resource:physical!.luts.views.irradiance},{binding:3,resource:physical!.luts.views.multiScattering},{binding:4,resource:physical!.luts.sampler},...((opticalProfile.startsWith("cloud")||detachedMedium)?[{binding:5,resource:{buffer:input.fog!.parametersBuffer}}]:[])]});
      return {g0,g1,g2,g3};
    })():null;
    const encodeTraceAndWorld = (numChunks: number,mainPrimary=false): void => {
    const traceHizPass = beginNativeComputePass(encoder,184,{label:"Refl/TraceHiz"});
    traceHizPass.setPipeline(traceHizPipe);
    traceHizPass.setBindGroup(0, traceHizG0);
    traceHizPass.setBindGroup(1, screenFieldGroup??this.emptyBindGroup);
    traceHizPass.setBindGroup(2, screenFieldG2);
    traceHizPass.setBindGroup(3, traceHizG3);
    traceHizPass.dispatchWorkgroupsIndirect(set.args, SSSR_TRACE_RAYS_ARGS_OFFSET);
    if(coarseGroups&&coarsePipe&&this.coarsePrepare){
      traceHizPass.setPipeline(this.coarsePrepare);traceHizPass.setBindGroup(0,prepWorldG0);traceHizPass.dispatchWorkgroups(1);
      traceHizPass.setPipeline(coarsePipe);traceHizPass.setBindGroup(0,coarseGroups.g0);traceHizPass.setBindGroup(1,coarseGroups.g1);traceHizPass.setBindGroup(2,coarseGroups.g2);traceHizPass.setBindGroup(3,coarseGroups.g3);
      traceHizPass.dispatchWorkgroupsIndirect(set.args,REFL_COARSE_ARGS_OFFSET);
    }
    if (route.cwbvh || route.sdf) {
      traceHizPass.setPipeline(prepareWorldPipe);
      traceHizPass.setBindGroup(0, prepWorldG0);
      traceHizPass.dispatchWorkgroups(1, 1, 1);
      if(!coarseGroups){traceHizPass.setPipeline(compact64Pipe);
      traceHizPass.setBindGroup(0, compact64G0);
      traceHizPass.dispatchWorkgroupsIndirect(set.args, REFL_COMPACT_ARGS_OFFSET);}
    }
    traceHizPass.end();

    if(route.cwbvh&&sharedTransport){
      const cmd=pending.command!,context=input.secondaryTransport!,scratch=sharedPrimary!;
      const leaseSerial=(context.worldQuery.epochs?.leaseSerial??0)>>>0;
      const mediumBoundsBinding=certifiedSpawn
        ? context.owner.ensureMediumBounds(cmd,context.mediumBounds,leaseSerial,shadowQuery!)
        : null;
      const chunkUniformBinding={buffer:set.chunkUniforms,offset:0,size:16};
      const rrSeedG0=rrCurrentSeed?this.groups.create(this.device,{layout:rrCurrentSeed.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:set.uniform}},{binding:1,resource:{buffer:set.args}},{binding:2,resource:chunkUniformBinding},
        {binding:3,resource:{buffer:set.rawAndAux}},{binding:4,resource:{buffer:set.rayAndMissBuf}},{binding:5,resource:{buffer:set.secondaryBase}},
        {binding:6,resource:this.view(input.gbufRt1)},{binding:7,resource:this.view(input.gbufRt2)},{binding:8,resource:this.view(input.depth)},
        {binding:9,resource:reflectionLobes},{binding:10,resource:{buffer:set.rrPrimaryRays!}},{binding:11,resource:{buffer:scratch.primaryOrigins}},{binding:12,resource:{buffer:scratch.legacy}},
        ...(certifiedSpawn?[
          {binding:13,resource:this.view(input.primaryVisibilityKey!)},
          {binding:14,resource:{buffer:input.primaryDescriptorHeap!}},
          {binding:15,resource:{buffer:shadowQuery!.physicalOrdinalBuffer}},
          {binding:16,resource:{buffer:input.sourceInstances!}},
          {binding:17,resource:{buffer:spawnRows!}},
          {binding:18,resource:mediumBoundsBinding?{buffer:mediumBoundsBinding.buffer,size:mediumBoundsBinding.size}:{buffer:scratch.zeroOrigins,size:16}},
          {binding:19,resource:{buffer:scratch.screenCandidates,size:actualChunkCap*16}}
        ]:[])
      ]}):null;
      const rrSnapshotGroup=rrCurrentSnapshot?this.groups.create(this.device,{layout:rrCurrentSnapshot.getBindGroupLayout(0),entries:[
        {binding:0,resource:compact?{buffer:scratch.hits}:{buffer:scratch.hits,size:actualChunkCap*GI_SCENE_HIT_BYTES}},
        {binding:1,resource:{buffer:set.rrPrimaryArgs!,size:16}},
        {binding:2,resource:{buffer:set.hitWorkBuf,size:actualChunkCap*16}}
      ]}):null;
      let sharedEncodedChunks=0,sharedUnresolvedChunks=0,sharedColdSkippedChunks=0,sharedEncodedWaves=0;
      const receiptBinding={buffer:set.hitWorkBuf,size:actualChunkCap*16};
      const raysBinding={buffer:set.rrPrimaryRays!,size:actualChunkCap*48};
      const originBinding={buffer:scratch.primaryOrigins,size:actualChunkCap*16};
      const shadeShared=(dynOff:number,outgoing:GPUBuffer,tailArgs:GPUBuffer,shadeArgs:{buffer:GPUBuffer;offset?:number;size:number},dispatch:GPUBuffer,dispatchOffset:number)=>{
          const shadeGroup=this.groups.create(this.device,{layout:this.programs.rrShadeG0Layout,entries:[
            {binding:0,resource:{buffer:set.uniform}},{binding:1,resource:{buffer:set.args}},{binding:2,resource:chunkUniformBinding},
            {binding:3,resource:{buffer:input.currentExposure,size:4}},{binding:4,resource:{buffer:set.rayAndMissBuf}},
            {binding:5,resource:{buffer:shadowQuery!.instanceSource.sourceSnapshot}},{binding:6,resource:receiptBinding},
            {binding:7,resource:raysBinding},{binding:8,resource:{buffer:outgoing}},{binding:9,resource:originBinding},{binding:10,resource:{buffer:tailArgs,size:16}},{binding:11,resource:shadeArgs}
          ]});
          const out=beginNativeComputePass(encoder,dynOff===0?392:396,{label:"Refl/shared actual outgoing"});
          out.setPipeline(this.rrShade.get(opticalProfile)!);out.setBindGroup(0,shadeGroup,[dynOff]);out.setBindGroup(1,this.emptyBindGroup);out.setBindGroup(2,shadeG2);out.setBindGroup(3,shadeG3);
          out.dispatchWorkgroupsIndirect(dispatch,dispatchOffset);out.end();
      };
      for(let c=0;c<numChunks;c++){
        const dynOff=c*set.capacity.chunkUniformStride,off64=REFL_CHUNK64_ARGS_OFFSET+c*16,off32=REFL_CHUNK32_ARGS_OFFSET+c*16;
        const actualGateOffset=reflectionAlphaGateArgsOffset(gateChunks,c);
        let outgoing=set.rrPending!,tailArgs=scratch.resetArgs;
        if(!sharedProfile?.ready){encoder.copyBufferToBuffer(set.args,off32,set.rrPrimaryArgs!,0,16);encoder.copyBufferToBuffer(set.args,off64,set.rrPrimaryArgs!,16,16);encoder.clearBuffer(set.hitWorkBuf,0,actualChunkCap*16);}
        if(sharedProfile?.ready){
        // Actual original compact world miss rays, one common exact
        // primary query/MASK/material product, no legacy geo replay.
        encoder.copyBufferToBuffer(set.args,off32,set.rrPrimaryArgs!,0,16);
        encoder.copyBufferToBuffer(set.args,off64,set.rrPrimaryArgs!,16,16);
        const seed=beginNativeComputePass(encoder,c===0?393:396,{label:"Refl/actual shared transport rays"});
        seed.setPipeline(rrCurrentSeed!);seed.setBindGroup(0,rrSeedG0!,[dynOff]);seed.dispatchWorkgroupsIndirect(set.args,off64);seed.end();
        if(compact){
          scratch.exact.traceCompact(cmd,shadowQuery!,set.rrPrimaryRays!,scratch.hits,actualChunkCap,set.rrPrimaryArgs!,16,certifiedSpawn,pending.screenCandidateReady?scratch.screenCandidates:undefined);
          if(!materials!.encodeCompactExact(cmd,shadowQuery!,set.rrPrimaryRays!,scratch.hits,scratch.exactMaterials,scratch.extensionCounter,actualChunkCap,set.rrPrimaryArgs!,0,vtFeedback,undefined,context.owner.prepareMaterialPackets(cmd,shadowQuery!,materials!,actualChunkCap,set.rrPrimaryArgs!)))throw new Error("admitted compact reflection material event became unavailable");
        }else{
          scratch.exact.trace(cmd,shadowQuery!,materials!,set.rrPrimaryRays!,scratch.hits,actualChunkCap,undefined,"Refl shared actual primary",set.rrPrimaryArgs!,0,16,materials!.hasSourceHeight,vtFeedback,context.owner.gateActualCountClear,{buffer:set.l23Args,offset:actualGateOffset},certifiedSpawn,undefined,true,undefined,pending.screenCandidateReady?scratch.screenCandidates:undefined);
          materials!.encode(cmd,scratch.hits,scratch.legacy,false,vtFeedback,actualChunkCap,undefined,set.rrPrimaryArgs!,0,400,"Refl shared actual primary",undefined,0,0,set.l23Args,actualGateOffset,materials!.hasSourceHeight,scratch.exactMaterials);
        }
        const receiptPass=beginNativeComputePass(encoder,400,{label:"Refl/actual compact primary query receipt"});
        receiptPass.setPipeline(rrCurrentSnapshot!);receiptPass.setBindGroup(0,rrSnapshotGroup!);receiptPass.dispatchWorkgroupsIndirect(set.rrPrimaryArgs!,0);receiptPass.end();
          const fieldBoundedWaves =
            context.lightingField != null &&
            captureSceneFieldCandidate() &&
            context.owner.explicitQualificationReadbackCommandId !== cmd.id;
          let result=context.owner.encode(cmd,{
            primaryRays:set.rrPrimaryRays!,primaryHits:scratch.hits,primaryExactMaterials:scratch.exactMaterials,primaryOrigins:sharedPrimary!.primaryOrigins,
            primaryLegacyStatus:{buffer:sharedPrimary!.legacy,size:compact?GI_SCENE_MATERIAL_BYTES:actualChunkCap*GI_SCENE_MATERIAL_BYTES},allowProvisionalIncident:context.allowPhysicalChart===true&&!captureAmortizationOff("revert.transport-chart-reconstruction"),
            count:actualChunkCap,primaryArgs:set.rrPrimaryArgs!,query:shadowQuery!,materials:materials!,worldQuery:context.worldQuery,
            lights:context.lights,lightGrid:context.lightGrid,...(context.sourceEnvironment??{physical:input.atmosphere??null,authoredEnvironment:wq?.authoredEnvironment??wf?.authoredEnvironment??null}),
            cache:wf?.surfaceCache.lookupResources??null,physicalChartCache:context.physicalChartCache,lightingField:context.lightingField??null,visibleLighting:context.visibleLighting??null,broadWorld:context.broadWorld??wf?.worldSdf??null,broadUncertainRisk:context.broadUncertainRisk,allSceneBounds:context.allSceneBounds,physicalChartConsumer:"reflection",
            visibilityEnabled:context.visibilityEnabled,feedback:vtFeedback,frameIndex:context.frameIndex,
            referenceCamera:[...context.referenceCamera],fog:input.fog??null,mediumEnabled:input.fog?.enabled===true,mediumBounds:context.mediumBounds,applyPrimaryMedium:true,
            ...(fieldBoundedWaves ? { serviceWaves: c === 0 ? 6 : 4 } : {})
          },sharedPrimary!);
          // Whole-domain normal route: the stable actual frontier stays in
          // this one owner and advances by depth. Genuine resource-limited
          // fallback gives every current slice the same complete service
          // envelope before scratch reuse. No retained-copy capacity can
          // lose live paths or defer a new receiver to another frame.
          if(mainPrimary&&!fieldBoundedWaves&&result.resumeCurrent)result=result.resumeCurrent(4);
          sharedEncodedWaves+=result.serviceWaves??0;
          if(result.encoded&&result.reason===null)sharedEncodedChunks++;else sharedUnresolvedChunks++;
          outgoing=result.encoded&&result.outgoing?result.outgoing:set.rrPending!;
          tailArgs=result.survivorQueue?.args??scratch.resetArgs;
        }else{
          sharedUnresolvedChunks++;if(sharedProfile!==null)sharedColdSkippedChunks++;
        }
        // Cold lanes use original actual demand and immutable pending sentinel.
        shadeShared(dynOff,outgoing,tailArgs,{buffer:set.rrPrimaryArgs!,size:16},set.args,off64);
      }
      recordNativeFact(encoder,"refl.sharedTransportChunkSize",actualChunkSize);recordNativeFact(encoder,"refl.sharedTransportAllocatedChunkSize",set.capacity.hitLightChunkSize);recordNativeFact(encoder,"refl.sharedTransportEncodedChunks",sharedEncodedChunks);recordNativeFact(encoder,"refl.sharedTransportUnresolvedChunks",sharedUnresolvedChunks);recordNativeFact(encoder,"refl.sharedTransportColdSkippedChunks",sharedColdSkippedChunks);
      const previous=this.sharedTransportReceipt?.tag===pending.frameTag&&this.sharedTransportReceipt.gbufFrameIndex===input.gbufFrameIndex?this.sharedTransportReceipt:null;
      const totalEncodedChunks = (previous?.encodedChunks ?? 0) + sharedEncodedChunks;
      const totalUnresolvedChunks = (previous?.unresolvedChunks ?? 0) + sharedUnresolvedChunks;
      const totalColdSkippedChunks = (previous?.coldSkippedChunks ?? 0) + sharedColdSkippedChunks;
      const reflTaskState: SecondaryTaskState =
        totalUnresolvedChunks > 0 || totalColdSkippedChunks > 0
          ? SECONDARY_TASK_STATE.WAIT_DEPENDENCY
          : SECONDARY_TASK_STATE.CPU_ENCODED;
      const reflSampleQualification: SecondarySampleQualification =
        qualificationForSecondaryTaskState(reflTaskState);
      const receipt = Object.freeze({
        tag: pending.frameTag,
        gbufFrameIndex: input.gbufFrameIndex,
        encodedChunks: totalEncodedChunks,
        unresolvedChunks: totalUnresolvedChunks,
        coldSkippedChunks: totalColdSkippedChunks,
        primaryEncodedChunks: (previous?.primaryEncodedChunks ?? 0) + (mainPrimary ? sharedEncodedChunks : 0),
        primaryUnresolvedChunks: (previous?.primaryUnresolvedChunks ?? 0) + (mainPrimary ? sharedUnresolvedChunks : 0),
        encodedWaves:(previous?.encodedWaves??0)+sharedEncodedWaves,
        effectiveChunkSize: actualChunkSize,
        allocatedChunkSize: set.capacity.hitLightChunkSize,
        reservedChunkSize: this.reservedSharedSize,
        retainedContinuationEncoded:false,
        adaptiveStratumActive:false,
        repairEncodedChunks:0,
        plannedCoatContinuations:pending.encodedSecondaryContinuations??0,
        taskState: reflTaskState,
        sampleQualification: reflSampleQualification
      });
      this.sharedTransportReceipt = receipt;
      const clearReceipt = () => {
        if (this.sharedTransportReceipt === receipt) {
          this.sharedTransportReceipt = null;
        }
      };
      pending.command?.observeSubmission({
        submitted: (fence) => {
          void fence.catch(clearReceipt);
        },
        aborted: clearReceipt,
        failed: clearReceipt
      });
      const requestedChunkUnits = totalEncodedChunks + totalUnresolvedChunks;
      const unresolvedNonCold = Math.max(0, totalUnresolvedChunks - totalColdSkippedChunks);
      const requestedLanes = requestedChunkUnits * actualChunkSize;
      const cpuEncodedLanes = totalEncodedChunks * actualChunkSize;
      const partialLanes = unresolvedNonCold * actualChunkSize;
      const coldWaitLanes = totalColdSkippedChunks * actualChunkSize;
      context.owner.recordDomainTaskReceipt(
        cmd,
        {
          domain: "reflection",
          commandId: cmd.id,
          taskState: reflTaskState,
          sampleQualification: reflSampleQualification,
          requestedCount: requestedLanes,
          cpuEncodedCount: cpuEncodedLanes,
          admittedCount: cpuEncodedLanes,
          gpuWorkState: totalEncodedChunks > 0 ? "gpu-indirect-unread" : "not-encoded",
          gpuActualWorkCount: null,
          gpuCompletedCount: null,
          gpuPendingCount: null,
          gpuContinuationCount: null,
          encodedWaves: receipt.encodedWaves,
          reason:
            totalColdSkippedChunks > 0
              ? "reflection shared transport profile cold"
              : totalUnresolvedChunks > 0
                ? "reflection shared transport chunks unresolved"
                : null,
          closure: verifySecondaryRequestClosure({
            requested: requestedLanes,
            exactComplete: 0,
            knownZero: 0,
            rrTerminated: 0,
            qualifiedApprox: 0,
            partial: partialLanes,
            cpuEncodedUnverified: cpuEncodedLanes,
            waitDependency: coldWaitLanes,
            waitBudget: 0,
            inCommandContinuation: 0,
            queuedReplay: 0,
            unsupported: 0,
            invalid: 0,
            cancelledStale: 0
          })
        },
        "reflection-shared"
      );
    }else if (route.cwbvh) {
      encoder.clearBuffer(set.l23Args,0,reflectionMirrorArgsOffset(set.capacity.ordinaryChunks));
      materials!.resetGatedDispatchArgs(pending.command!);
      const mirrorAlphaPlan=!sharedTransport&&alphaSource!==null&&alphaSource.batch.capacity>=set.hlChunkCap&&mirrorAlphaReplay!==undefined
        ?prepareGiInlineAlphaReplay(this.device,pending.command!,shadowQuery!,alphaSource,mirrorAlphaReplay):null;
      if((useAlpha||mirrorAlphaPlan!==null)&&alphaSource!.coverage.materials!==materials)alphaSource!.coverage.materials.resetGatedDispatchArgs(pending.command!);
      let worldUniformBuf: GPUBuffer;
      if (wf !== null) {
        worldUniformBuf = wf.surfaceCache.lookupResources.worldUniform;
      } else {
        if (this.standaloneWorldUniform === null) {
          this.standaloneWorldUniform = this.device.createBuffer({
            label: "Refl/standalone world sun uniform",
            size: GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
          });
          this.track(this.standaloneWorldUniform, "buffer", GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES);
        }
        const sunDir = wq?.sunDirection ?? [0, 1, 0];
        const sunIrr = wq?.sunIrradiance ?? [0, 0, 0];
        const camPos = wq?.cameraPosition ?? [0, 0, 0];
        this.standaloneWorldData.set([
          sunDir[0], sunDir[1], sunDir[2], 0,
          sunIrr[0], sunIrr[1], sunIrr[2], 0,
          camPos[0], camPos[1], camPos[2], 0
        ]);
        pending.command!.writeBuffer(this.standaloneWorldUniform, 0, this.standaloneWorldData.buffer, 0, GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES);
        worldUniformBuf = this.standaloneWorldUniform;
      }
      const chunkUniformBinding = { buffer: set.chunkUniforms, offset: 0, size: 16 };
      const hlGeoRange = { buffer: set.hlScratch, offset: 0, size: set.hlChunkCap * REFL_CWBVH_GEO_MAT_BYTES };
      const hlMatRange = {
        buffer: set.hlScratch,
        offset: set.hlTexGeoBytes,
        size: Math.max(48, set.hlChunkCap * GI_SCENE_MATERIAL_BYTES)
      };
      const cwbvhG0 = this.groups.create(this.device, {
        layout: this.programs.cwbvhG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: set.rawAndAux } },
          { binding: 4, resource: { buffer: set.rayAndMissBuf } },
          { binding: 5, resource: { buffer: set.secondaryBase } },
          { binding: 6, resource: this.view(input.gbufRt2) },
          { binding: 7, resource: this.view(input.depth) },
          { binding: 8, resource: hlGeoRange },
          { binding: 9, resource: { buffer: set.hitWorkBuf } }
        ]
      });
      const lightGrid = wf?.lightGrid ?? null;
      const clouds = input.atmosphere?.clouds ?? null;
      const directEvalG0 = sharedTransport?null:this.groups.create(this.device, {
        layout: secondaryExact?this.programs.directEvalExactG0Layout:this.programs.directEvalTexG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: set.rawAndAux } },
          { binding: 4, resource: { buffer: set.rayAndMissBuf } },
          { binding: 5, resource: { buffer: set.secondaryBase } },
          { binding: 6, resource: hlMatRange },
          { binding: 7, resource: hlGeoRange },
          { binding: 8, resource: { buffer: set.hitWorkBuf } },
          { binding: 9, resource: this.view(input.gbufRt1) },
          { binding: 10, resource: this.view(input.gbufRt2) },
          { binding: 11, resource: this.view(input.depth) },
          { binding: 12, resource: reflectionLobes },
          ...(secondaryExact?[{binding:13,resource:{buffer:set.hlSecondary!}}]:[])
        ]
      });
      const directEvalG1 = sharedTransport?null:this.groups.create(this.device, {
        layout: this.programs.directEvalG1Layout,
        entries: [
          { binding: 0, resource: { buffer: worldUniformBuf } },
          { binding: 1, resource: { buffer: lightGrid ? lightGrid.uniform : this.dummyLightGridUniform } },
          { binding: 2, resource: { buffer: lightGrid ? lightGrid.records : this.dummyLightRecords } },
          { binding: 3, resource: { buffer: lightGrid ? lightGrid.gridData : this.dummyLightGridData } },
          { binding: 4, resource: { buffer: clouds ? clouds.parameters : this.dummyCloudParams } },
          { binding: 5, resource: clouds ? clouds.bsm : this.dummyCloudBsmView }
        ]
      });
      const directShadowG0 = sharedTransport?null:this.groups.create(this.device, {
        layout: useAlpha?this.programs.directShadowAlphaG0Layout:this.programs.directShadowG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: worldUniformBuf } },
          { binding: 4, resource: hlGeoRange },
          { binding: 5, resource: { buffer: set.hitWorkBuf } },
          { binding: 6, resource: { buffer: set.l23Args } },
          ...(useAlpha?[{binding:7,resource:{buffer:alphaSource!.batch.requests}},{binding:8,resource:{buffer:alphaSource!.batch.args}}]:[])
        ]
      });
      const mirrorBounceG0 = sharedTransport?null:this.groups.create(this.device, {
        layout: this.programs.mirrorBounceG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: worldUniformBuf } },
          { binding: 4, resource: hlGeoRange },
          { binding: 5, resource: { buffer: set.hitWorkBuf } },
          { binding: 6, resource: { buffer: set.l23Args } }
        ]
      });
      const shadeCwbvhG0 = sharedTransport?null:this.groups.create(this.device, {
        layout: secondaryExact?this.programs.shadeCwbvhExactG0Layout:this.programs.shadeCwbvhG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: this.view(input.gbufRt1) },
          { binding: 4, resource: this.view(input.gbufRt2) },
          { binding: 5, resource: this.view(input.depth) },
          { binding: 6, resource: { buffer: input.currentExposure, size: 4 } },
          { binding: 7, resource: { buffer: set.rayAndMissBuf } },
          { binding: 8, resource: hlGeoRange },
          { binding: 9, resource: { buffer: set.hitWorkBuf } },
          { binding: 10, resource: this.linearSampler },
          { binding: 11, resource: reflectionLobes },
          ...(secondaryExact?[{binding:12,resource:{buffer:set.hlSecondary!}}]:[])
        ]
      });

      const resolveG0 = this.groups.create(this.device, {
        layout: this.programs.resolveAttrsG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: set.rawAndAux } },
          { binding: 4, resource: { buffer: set.rayAndMissBuf } },
          { binding: 5, resource: { buffer: set.secondaryBase } },
          { binding: 6, resource: hlGeoRange },
          { binding: 7, resource: { buffer: set.hitWorkBuf, size: giSourceHeightHitBytes(set.hlChunkCap,set.capacity.sourceHeight) } },
          { binding: 8, resource: this.view(input.gbufRt1) },
          { binding: 9, resource: this.view(input.gbufRt2) },
          { binding: 10, resource: this.view(input.depth) },
          { binding: 11, resource: reflectionLobes }
        ]
      });
      const resolveG1 = this.groups.create(this.device, {
        layout: this.exactAttributeLayout(bankCount!,withWpo),
        entries: [
          ...geoAttrs!.banks.slice(0, bankCount!).map((buffer, binding) => ({ binding, resource: { buffer } })),
          { binding: 4, resource: { buffer: geoAttrs!.directories } },
          { binding: 5, resource: { buffer: geoAttrs!.transforms } },
          { binding: 6, resource: { buffer: geoAttrs!.sourceSnapshot } },
          ...(withWpo?[{binding:7,resource:{buffer:windBindings!.uniformBuffer}},
            {binding:8,resource:windBindings!.textureView},{binding:9,resource:windBindings!.sampler}]:[])
        ]
      });
      const alphaBatch=useAlpha?alphaSource!.batch:null;
      const alphaDirectResolve=!sharedTransport&&alphaBatch!==null?this.groups.create(this.device,{layout:this.programs.alphaDirectResolveG0,entries:[{binding:0,resource:{buffer:set.hitWorkBuf}}]}):null;
      const alphaEntries=alphaBatch!==null?[
        {binding:0,resource:{buffer:alphaBatch.requests}},
        {binding:1,resource:{buffer:alphaBatch.state}},
        {binding:2,resource:{buffer:alphaBatch.args,size:16}}
      ]:[];
      const alphaRead=!sharedTransport&&alphaBatch!==null?this.groups.create(this.device,{layout:this.programs.alphaReadG1,entries:alphaEntries}):null;
      const alphaWorldRead=alphaBatch!==null?this.groups.create(this.device,{layout:this.programs.alphaWorldReadG1,entries:[...alphaEntries,{binding:3,resource:{buffer:alphaBatch.resultGeometry}}]}):null;
      const alphaWorldGather=alphaBatch!==null?this.groups.create(this.device,{layout:this.programs.alphaWorldGatherG0,entries:[
        {binding:0,resource:{buffer:set.uniform}}, {binding:1,resource:{buffer:set.args}}, {binding:2,resource:chunkUniformBinding},
        {binding:3,resource:{buffer:set.rawAndAux}},{binding:4,resource:{buffer:set.rayAndMissBuf}},{binding:5,resource:{buffer:set.secondaryBase}},
        {binding:6,resource:this.view(input.gbufRt2)},{binding:7,resource:this.view(input.depth)}, {binding:8,resource:hlGeoRange},{binding:9,resource:{buffer:set.hitWorkBuf}},
        {binding:10,resource:{buffer:alphaBatch.requests}},{binding:11,resource:{buffer:alphaBatch.args}},{binding:12,resource:this.view(input.gbufRt1)},{binding:13,resource:reflectionLobes}
      ]}):null;
      const alphaWorldResolve=alphaBatch!==null?this.groups.create(this.device,{layout:this.programs.alphaWorldResolveG0,entries:[
        {binding:0,resource:hlGeoRange},{binding:1,resource:{buffer:set.hitWorkBuf}},{binding:2,resource:{buffer:geoAttrs!.sourceSnapshot}}
      ]}):null;

      let cwbvhPass = beginNativeComputePass(encoder, 390, { label: "Refl/TraceCwbvh8" });
      // All empty chunk gates may now skip reset safely: initialize once and
      // restore source args after each *actual* producer/consumer pair.
      const eligible=alphaSource!==null&&(useAlpha||mirrorAlphaPlan!==null);
      const useGate=eligible&&gateReceipt.requested;
      if(eligible){gateReceipt.eligible=true;gateReceipt.used ||= useGate;gateReceipt.chunks+=numChunks;}
      if(useGate){alphaSource!.batch.reset(pending.command!,cwbvhPass);gateReceipt.sourceResetDirect++;}
      for (let c = 0; c < numChunks; c++) {
        if (c === 1) {
          cwbvhPass.end();
          cwbvhPass = beginNativeComputePass(encoder, 396, { label: "Refl/HitLightOverflow" });
        }
        const dynOff = c * set.capacity.chunkUniformStride;
        const off64 = REFL_CHUNK64_ARGS_OFFSET + c * 16;
        const off32 = REFL_CHUNK32_ARGS_OFFSET + c * 16;
        const alphaGate=useGate?{buffer:set.l23Args,offset:reflectionAlphaGateArgsOffset(set.capacity.ordinaryChunks,c)}:undefined;

        cwbvhPass.setPipeline(cwbvhPipe!);
        cwbvhPass.setBindGroup(0, cwbvhG0, [dynOff]);
        cwbvhPass.setBindGroup(1, cwbvhG1!);
        cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);

        if (c === 0) {
          cwbvhPass.end();
          cwbvhPass = beginNativeComputePass(encoder, 393, { label: "Refl/HitLight" });
        }
        if(useAlpha && alphaWorldGather!==null && alphaWorldResolve!==null && alphaWorldRead!==null){
          const batch=alphaSource!.batch;
          if(!useGate){batch.reset(pending.command!,cwbvhPass);gateReceipt.sourceResetDirect++;}
          cwbvhPass.setPipeline(this.programs.pipelines.gatherWorldAlpha!);cwbvhPass.setBindGroup(0,alphaWorldGather,[dynOff]);
          cwbvhPass.dispatchWorkgroupsIndirect(set.args,off64);
          if(batch.encode(pending.command!,cwbvhPass,shadowQuery!,alphaSource!.coverage.materials,alphaSource!.feedback,alphaGate)){
            if(useGate)gateReceipt.coreResetGated++;else gateReceipt.coreResetDirect++;
            cwbvhPass.setPipeline(this.programs.pipelines.resolveWorldAlpha!);cwbvhPass.setBindGroup(0,alphaWorldResolve);cwbvhPass.setBindGroup(1,alphaWorldRead);
            cwbvhPass.dispatchWorkgroupsIndirect(batch.args,0);
          }
          if(useGate){batch.reset(pending.command!,cwbvhPass,alphaGate);gateReceipt.sourceResetGated++;}
        }
        cwbvhPass.setPipeline(resolveAttrsPipe!);
        cwbvhPass.setBindGroup(0, resolveG0, [dynOff]);
        cwbvhPass.setBindGroup(1, resolveG1);
        cwbvhPass.dispatchWorkgroupsIndirect(set.args, off32);

        materials!.encode(
          pending.command!,
          set.hitWorkBuf,
          set.hlScratch,
          false,
          vtFeedback,
          set.hlChunkCap,
          undefined,
          set.args,
          off32,
          393,
          "Refl/HitLight",
          cwbvhPass,
          0,
          set.hlTexGeoBytes,
          set.args,
          off64,
          set.capacity.sourceHeight,set.hlSecondary??undefined,0
        );

        cwbvhPass.setPipeline(directEvalPipe!);
        cwbvhPass.setBindGroup(0, directEvalG0!, [dynOff]);
        cwbvhPass.setBindGroup(1, directEvalG1!);
        cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);

        if(useAlpha&&!useGate){alphaSource!.batch.reset(pending.command!,cwbvhPass);gateReceipt.sourceResetDirect++;}
        cwbvhPass.setPipeline(directShadowPipe!);
        cwbvhPass.setBindGroup(0, directShadowG0!, [dynOff]);
        cwbvhPass.setBindGroup(1, cwbvhG1!);
        cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);
        if(useAlpha&&alphaDirectResolve!==null&&alphaRead!==null){
          const batch=alphaSource!.batch;
          if(batch.encode(pending.command!,cwbvhPass,shadowQuery!,alphaSource!.coverage.materials,alphaSource!.feedback,alphaGate)){
            if(useGate)gateReceipt.coreResetGated++;else gateReceipt.coreResetDirect++;
            cwbvhPass.setPipeline(this.programs.pipelines.directShadowAlphaResolve!);cwbvhPass.setBindGroup(0,alphaDirectResolve);cwbvhPass.setBindGroup(1,alphaRead);
            cwbvhPass.dispatchWorkgroupsIndirect(batch.args,0);
          }
          if(useGate){batch.reset(pending.command!,cwbvhPass,alphaGate);gateReceipt.sourceResetGated++;}
        }

        if(mirrorAlphaPlan!==null){mirrorAlphaPlan.encode(cwbvhPass,mirrorBounceG0!,[dynOff],
          {buffer:set.l23Args,offset:reflectionMirrorArgsOffset(c),gate:alphaGate});
          const steps=mirrorAlphaReplay!.steps;
          if(useGate){gateReceipt.sourceResetGated+=2;gateReceipt.coreResetGated+=steps;gateReceipt.replayAdvanceGated+=steps;
            alphaSource!.batch.reset(pending.command!,cwbvhPass,alphaGate);}
          else {gateReceipt.sourceResetDirect++;gateReceipt.coreResetDirect+=steps;gateReceipt.replayAdvanceDirect+=steps;}
        }
        else if (mirrorBouncePipe !== null) {
          cwbvhPass.setPipeline(mirrorBouncePipe);
          cwbvhPass.setBindGroup(0, mirrorBounceG0!, [dynOff]);
          cwbvhPass.setBindGroup(1, cwbvhG1!);
          cwbvhPass.dispatchWorkgroupsIndirect(set.l23Args, reflectionMirrorArgsOffset(c));
        }

        if (c === 0) {
          cwbvhPass.end();
          cwbvhPass = beginNativeComputePass(encoder, 392, { label: "Refl/ShadeWorld" });
        }
        cwbvhPass.setPipeline(shadeCwbvhPipe!);
        cwbvhPass.setBindGroup(0, shadeCwbvhG0!, [dynOff]);
        cwbvhPass.setBindGroup(1, shadeG1);
        cwbvhPass.setBindGroup(2, shadeG2);
        cwbvhPass.setBindGroup(3, shadeG3);
        cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);
      }
      cwbvhPass.end();
    }

    // ── Pass Scope 3B (Scopes 391/392): Optional World SDF Fallback (when CWBVH-8 absent or revert.m4-roughness-c1) ──
    if (route.sdf && sdfPipe !== null && shadeSdfPipe !== undefined && wf !== null) {
      const traceRes = wf.worldSdf.tracingResources;
      const sdfG0 = this.groups.create(this.device, {
        layout: this.programs.sdfG0Layout,
        entries: [
          { binding: 0, resource: { buffer: traceRes.fineTable } },
          { binding: 1, resource: { buffer: traceRes.coarseTable } },
          { binding: 2, resource: traceRes.fineAtlasView },
          { binding: 3, resource: traceRes.coarseAtlasView },
          { binding: 4, resource: { buffer: traceRes.window } },
          { binding: 7, resource: traceRes.linearSampler },
          { binding: 8, resource: { buffer: traceRes.sdfBlob } }
        ]
      });
      const sdfG1 = this.groups.create(this.device, {
        layout: this.programs.sdfG1Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: { buffer: set.rawAndAux } },
          { binding: 3, resource: { buffer: set.rayAndMissBuf } },
          { binding: 4, resource: { buffer: set.secondaryBase } },
          { binding: 5, resource: this.view(input.gbufRt1) },
          { binding: 6, resource: this.view(input.gbufRt2) },
          { binding: 7, resource: this.view(input.depth) },
          { binding: 8, resource: { buffer: set.hitWorkBuf } },
          { binding:9,resource:reflectionLobes }
        ]
      });
      const sdfPass = beginNativeComputePass(encoder, 391, { label: "Refl/TraceSdf" });
      sdfPass.setPipeline(sdfPipe);
      sdfPass.setBindGroup(0, sdfG0);
      sdfPass.setBindGroup(1, sdfG1);
      sdfPass.dispatchWorkgroupsIndirect(set.args, REFL_SDF_ARGS_OFFSET);
      sdfPass.end();

      const shadeSdfG0 = this.groups.create(this.device, {
        layout: this.programs.shadeSdfG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: this.view(input.gbufRt1) },
          { binding: 3, resource: this.view(input.gbufRt2) },
          { binding: 4, resource: this.view(input.depth) },
          { binding: 5, resource: { buffer: input.currentExposure, size: 4 } },
          { binding: 6, resource: { buffer: set.rayAndMissBuf } },
          { binding: 7, resource: { buffer: set.hitWorkBuf } },
          { binding: 8, resource: this.linearSampler },
          { binding: 9, resource: reflectionLobes }
        ]
      });
      const shadeSdfPass = route.cwbvh
        ? encoder.beginComputePass({ label: "Refl/ShadeWorldSdf" })
        : beginNativeComputePass(encoder, 392, { label: "Refl/ShadeWorldSdf" });
      shadeSdfPass.setPipeline(shadeSdfPipe);
      shadeSdfPass.setBindGroup(0, shadeSdfG0);
      shadeSdfPass.setBindGroup(1, shadeG1);
      shadeSdfPass.setBindGroup(2, shadeG2);
      shadeSdfPass.setBindGroup(3, shadeG3);
      shadeSdfPass.dispatchWorkgroupsIndirect(set.args, REFL_SDF_ARGS_OFFSET);
      shadeSdfPass.end();
    }

    };
    encodeTraceAndWorld(actualChunks,true);
    // ── Pass Scope 4 (Scope 185): Refl/Denoise (Full-Res Temporal + R9 + Secondary Clearcoat Temporal) ──
    const prevDepthTex =
      input.previousDepth &&
      input.previousDepth.width === input.width &&
      input.previousDepth.height === input.height
        ? input.previousDepth
        : input.depth;
    const denoiseG0 = this.groups.create(this.device, {
      layout: this.programs.denoiseG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: input.currentExposure, size: 4 } },
        { binding: 2, resource: { buffer: input.previousExposure, size: 4 } },
        { binding: 3, resource: this.view(input.depth) },
        { binding: 4, resource: this.view(prevDepthTex) },
        { binding: 5, resource: this.view(input.identity) },
        { binding: 6, resource: this.view(input.previousIdentity) },
        { binding: 7, resource: { buffer: set.rawAndAux } },
        { binding: 8, resource: this.view(input.gbufRt0 ?? this.dummyRt0) },
        { binding: 9, resource: this.view(input.gbufRt1) },
        { binding: 10, resource: this.view(input.gbufRt2) },
        { binding: 11, resource: reflectionLobes }
      ]
    });
    const denoiseG1 = this.groups.create(this.device, {
      layout: this.programs.denoiseG1Layout,
      entries: [
        { binding: 0, resource: this.view(set.radiance[this.readIndex]) },
        { binding: 1, resource: { buffer: set.statistics[this.readIndex] } },
        { binding: 2, resource: this.view(input.seed) },
        { binding: 3, resource: this.view(set.radiance[write]) },
        { binding: 4, resource: { buffer: set.statistics[write] } },
        { binding: 5, resource: this.view(set.virtualMotion) },
        { binding: 6, resource: debug },
        { binding: 7, resource: { buffer: set.activeTiles } },
        { binding: 8, resource: { buffer: set.args } },
        {
          binding: 9,
          resource: {
            buffer: input.seedView ?? this.dummySeedView,
            size: NATIVE_TEMPORAL_SEED_VIEW_BYTES
          }
        },
        { binding: 10, resource: { buffer: input.instanceRevs ?? this.dummyInstanceRevs } },
        { binding: 11, resource: { buffer: input.sourceInstances ?? this.dummySourceInstances } },
        { binding: 12, resource: { buffer: set.secondaryBase } }
      ]
    });
    const denoisePass = beginNativeComputePass(encoder, 185, { label: "Refl/Denoise" });
    denoisePass.setPipeline(denoisePipe);
    denoisePass.setBindGroup(0, denoiseG0);
    denoisePass.setBindGroup(1, denoiseG1);
    denoisePass.dispatchWorkgroupsIndirect(set.args, SSSR_SPARSE_DENOISE_ARGS_OFFSET);
    denoisePass.end();

    if (input.capture && input.capture.texture.format === "r32uint") {
      encoder.copyTextureToTexture(
        { texture: set.radiance[write] },
        { texture: input.capture.texture },
        [set.capacity.workWidth, set.capacity.workHeight]
      );
    }

    // ── Pass Scope 4B (Scope 394): True 3-Level Lobe/Hit-Distance A-Trous + Sparse Clearcoat Secondary A-Trous ──
    const atrous1Pipe = this.programs.pipelines.atrous1;
    const atrous2Pipe = this.programs.pipelines.atrous2;
    const atrous3Pipe = this.programs.pipelines.atrous3;
    const secAtrous1Pipe = this.programs.pipelines.secAtrous1;
    const secAtrous2Pipe = this.programs.pipelines.secAtrous2;
    const secAtrous3Pipe = this.programs.pipelines.secAtrous3;
    let outRadiance = set.radiance[write];
    const runAtrous =
      !captureAmortizationOff("revert.refl-spatial-polish") &&
      atrous1Pipe !== undefined &&
      atrous2Pipe !== undefined &&
      atrous3Pipe !== undefined;
    if (runAtrous) {
      encoder.clearBuffer(set.l23Args, 0, 16);
      encoder.clearBuffer(
        set.glossyTiles,
        Math.max(1, set.capacity.tiles) * 4,
        set.capacity.glossyBitmaskWords * 4
      );
      const atrousG0 = this.groups.create(this.device, {
        layout: this.programs.atrousG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.activeTiles } },
          { binding: 2, resource: { buffer: set.args } },
          { binding: 3, resource: { buffer: input.currentExposure, size: 4 } },
          { binding: 4, resource: this.view(input.depth) },
          { binding: 5, resource: this.view(input.gbufRt1) },
          { binding: 6, resource: this.view(input.gbufRt2) },
          { binding: 7, resource: reflectionLobes },
          { binding: 8, resource: { buffer: set.statistics[write] } }
        ]
      });
      const atrousG0L23 = this.groups.create(this.device, {
        layout: this.programs.atrousG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.glossyTiles } },
          { binding: 2, resource: { buffer: set.args } },
          { binding: 3, resource: { buffer: input.currentExposure, size: 4 } },
          { binding: 4, resource: this.view(input.depth) },
          { binding: 5, resource: this.view(input.gbufRt1) },
          { binding: 6, resource: this.view(input.gbufRt2) },
          { binding: 7, resource: reflectionLobes },
          { binding: 8, resource: { buffer: set.statistics[write] } }
        ]
      });
      const atrousL1G1 = this.groups.create(this.device, {
        layout: this.programs.atrousL1G1Layout,
        entries: [
          { binding: 0, resource: this.view(set.radiance[write]) },
          { binding: 1, resource: this.view(set.radiance[this.readIndex]) },
          { binding: 2, resource: { buffer: set.rawAndAux } },
          { binding: 3, resource: { buffer: set.statistics[this.readIndex] } },
          { binding: 4, resource: { buffer: set.glossyTiles } },
          { binding: 5, resource: { buffer: set.l23Args } }
        ]
      });
      const atrousL2G1 = this.groups.create(this.device, {
        layout: this.programs.atrousL2G1Layout,
        entries: [
          { binding: 0, resource: this.view(set.radiance[this.readIndex]) },
          { binding: 1, resource: { buffer: set.statistics[this.readIndex] } },
          { binding: 2, resource: { buffer: set.rawAndAux } },
          { binding: 3, resource: { buffer: set.rayAndMissBuf } },
          { binding: 4, resource: { buffer: set.hitWorkBuf } }
        ]
      });
      const atrousL3G1 = this.groups.create(this.device, {
        layout: this.programs.atrousL3G1Layout,
        entries: [
          { binding: 0, resource: this.view(set.radiance[this.readIndex]) },
          { binding: 1, resource: { buffer: set.statistics[this.readIndex] } },
          { binding: 2, resource: { buffer: set.rawAndAux } },
          { binding: 3, resource: { buffer: set.rayAndMissBuf } },
          { binding: 4, resource: { buffer: set.hitWorkBuf } }
        ]
      });

      const polishPass = beginNativeComputePass(encoder, 394, { label: "Refl/SpatialPolish" });
      polishPass.setPipeline(atrous1Pipe!);
      polishPass.setBindGroup(0, atrousG0);
      polishPass.setBindGroup(1, atrousL1G1);
      polishPass.dispatchWorkgroupsIndirect(set.args, SSSR_SPARSE_DENOISE_ARGS_OFFSET);

      polishPass.setPipeline(atrous2Pipe!);
      polishPass.setBindGroup(0, atrousG0L23);
      polishPass.setBindGroup(1, atrousL2G1);
      polishPass.dispatchWorkgroupsIndirect(set.l23Args, 0);

      polishPass.setPipeline(atrous3Pipe!);
      polishPass.setBindGroup(0, atrousG0L23);
      polishPass.setBindGroup(1, atrousL3G1);
      polishPass.dispatchWorkgroupsIndirect(set.l23Args, 0);

      polishPass.end();
      outRadiance = set.radiance[this.readIndex];
    }

    // R0.28 bounded same-frame continuation. The first pass already completed primary temporal/spatial
    // work. Each continuation reuses the 900-slot pool for one stable pending-tile batch and writes its
    // secondary history into the full trace-pixel bank before the next batch can overwrite the pool.
    for (const [batchIndex, batchGroup] of prepareSecondaryGroups.entries()) {
      encoder.clearBuffer(set.counts, 0, 12);
      encoder.clearBuffer(set.counts, 16, 784);
      encoder.clearBuffer(set.counts, 1572, 12);

      const secondaryPreparePass = beginNativeComputePass(encoder, 388, { label: "Refl/PrepareSecondaryBatch" });
      secondaryPreparePass.setPipeline(prepareSecondaryPipe!);
      secondaryPreparePass.setBindGroup(0, batchGroup);
      if(revertSecondaryPlan)secondaryPreparePass.dispatchWorkgroups(set.capacity.secondaryLayout.maxSecondaryTiles,1,1);
      else secondaryPreparePass.dispatchWorkgroupsIndirect(set.secondaryBatchIndices!,batchIndex*set.capacity.chunkUniformStride+4);
      secondaryPreparePass.end();

      const secondaryPrefixPass = beginNativeComputePass(encoder, 388, { label: "Refl/PrefixSecondaryBatch" });
      secondaryPrefixPass.setPipeline(prefixPipe);
      secondaryPrefixPass.setBindGroup(0, prefixG0);
      secondaryPrefixPass.dispatchWorkgroups(1, 1, 1);
      secondaryPrefixPass.end();

      const secondaryScatterPass = beginNativeComputePass(encoder, 388, { label: "Refl/ScatterSecondaryBatch" });
      secondaryScatterPass.setPipeline(scatterPipe);
      secondaryScatterPass.setBindGroup(0, scatterG0);
      secondaryScatterPass.dispatchWorkgroupsIndirect(set.args, REFL_SCATTER_ARGS_OFFSET);
      secondaryScatterPass.end();
      encodeTraceAndWorld(reflectionContinuationChunkCount(set.capacity,batchIndex,actualChunkSize));

      const secondaryDenoisePass = beginNativeComputePass(encoder, 185, { label: "Refl/SecondaryTemporalBatch" });
      secondaryDenoisePass.setPipeline(denoisePipe);
      secondaryDenoisePass.setBindGroup(0, denoiseG0);
      secondaryDenoisePass.setBindGroup(1, denoiseG1);
      secondaryDenoisePass.dispatchWorkgroupsIndirect(set.args, SSSR_SPARSE_DENOISE_ARGS_OFFSET);
      secondaryDenoisePass.end();

    }

    let secFiltered = false;
    if (input.allowCoat && runAtrous && !pending.revertAtrousClearcoat && secAtrous1Pipe && secAtrous2Pipe && secAtrous3Pipe) {
      // All ray consumers are finished. hitWorkBuf has at least 8 bytes per trace pixel for
      // two distinct u32 filter planes, and L3 publishes into the retired direction plane.
      const secG0 = this.groups.create(this.device, {
        layout: this.programs.secAtrousG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: { buffer: input.currentExposure, size: 4 } },
          { binding: 3, resource: this.view(input.depth) },
          { binding: 4, resource: this.view(input.gbufRt1) },
          { binding: 5, resource: this.view(input.gbufRt2) },
          { binding: 6, resource: { buffer: set.secondaryBase } },
          { binding: 7, resource: { buffer: set.hitWorkBuf } },
          { binding:8,resource:reflectionLobes }
        ]
      });
      const secondaryPolish = beginNativeComputePass(encoder, 394, { label: "Refl/SecondarySpatialPolish" });
      secondaryPolish.setBindGroup(0, secG0);
      for (const pipe of [secAtrous1Pipe, secAtrous2Pipe, secAtrous3Pipe]) {
        secondaryPolish.setPipeline(pipe);
        secondaryPolish.dispatchWorkgroupsIndirect(set.args, REFL_SEC_DENOISE_ARGS_OFFSET);
      }
      secondaryPolish.end();
      secFiltered = true;
    }

    this.alphaWaveGateReceipt=Object.freeze({...gateReceipt});
    recordNativeFact(encoder,"refl.alphaGateEligible",Number(gateReceipt.eligible));
    recordNativeFact(encoder,"refl.alphaGateUsed",Number(gateReceipt.used));
    recordNativeFact(encoder,"refl.alphaGateChunks",gateReceipt.chunks);
    recordNativeFact(encoder,"refl.alphaResetDirectCommands",gateReceipt.sourceResetDirect+gateReceipt.coreResetDirect+gateReceipt.replayAdvanceDirect);
    recordNativeFact(encoder,"refl.alphaResetGatedCommands",gateReceipt.sourceResetGated+gateReceipt.coreResetGated+gateReceipt.replayAdvanceGated);
    pending.outRadiance = outRadiance;
    pending.secFiltered = secFiltered;
    pending.encoded = true;
    return {
      radiance: outRadiance,
      virtualMotion: set.virtualMotion,
      statistics: set.statistics[write],
      secondaryBase: set.secondaryBase,
      workWidth: set.capacity.workWidth,
      workHeight: set.capacity.workHeight,
      rate: set.capacity.rate,
      traceMode: set.capacity.traceMode,
      secMapBank: write,
      secFiltered,
      maxAlpha,
      strength,
      allowCoat: input.allowCoat,
      compositeDiagnosticBits: pending.compositeDiagnosticBits,
      frameTag: pending.frameTag,
      opticalWorldRoute: route.cwbvh ? "cwbvh" : route.sdf ? "sdf" : "screen",
      opticalSurfaceCache: useSurfaceCache,
      opticalCore8Required: sharedTransport || this.device.limits.maxStorageBuffersPerShaderStage >= 15,
      // Shared transport qualifies its actual source/visibility and counter; old optional legacy cache PSO is not its product.
      opticalSurfaceCacheRequired: expectSurfaceCache && !sharedTransport
    };
  }

  private view(texture: GPUTexture, array = false): GPUTextureView {
    let view = this.views.get(texture);
    if (!view) {
      view = texture.createView({
        dimension: !array && texture.depthOrArrayLayers === 1 ? "2d" : "2d-array"
      });
      this.views.set(texture, view);
    }
    return view;
  }

  commit(fence: Promise<void>): void {
    const pending = this.requirePending();
    if (pending.command && !pending.command.closed) {
      throw new Error("Hybrid Reflections publication requires the submitted frame");
    }
    if (!pending.encoded) {
      throw new Error("Hybrid Reflections cannot publish incomplete products");
    }
    if (pending.set !== this.active) {
      this.retire(this.active, this.lastFence);
    }
    this.active = pending.set;
    this.active.unsubmittedUploads = false;
    this.readIndex = pending.write;
    this.lastMaxAlpha = pending.maxAlpha;
    this.lastStrength = pending.strength;
    this.previousViewProjection.set(this.pendingViewProjection);
    this.previousInverseProjection.set(this.pendingInverseProjection);
    this.previousView.set(this.pendingView);
    this.historyKey = pending.historyKey;
    this.historyWorldQuery=pending.historyWorldQuery;
    this.historyWorldEpochs=pending.historyWorldEpochs;
    this.historyLightSources=pending.historyLightSources;
    this.previousOpticalGeometry=pending.opticalGeometryPublication;
    this.staticEstimatorKey=pending.staticEstimatorKey;
    // Prepared epochs describe the dispatched product.
    this.submittedPhase = (this.submittedPhase + 1) >>> 0;
    this.lastCommittedTag = pending.frameTag;
    this.lastSecondaryReceiverReceipt=pending.input.allowCoat?{
      tag:pending.frameTag,phase:this.submittedPhase,gbufFrameIndex:pending.input.gbufFrameIndex,
      bound:pending.secondaryBound??null,encodedContinuations:pending.encodedSecondaryContinuations??-1,
      oldMax:pending.set.capacity.secondaryContinuationCount
    }:null;
    this.invalid = false;
    this.lastFence = fence;
    this.pending = null;
  }

  abort(): void {
    this.cancelHeldViewReservation();
    if (!this.pending) {
      return;
    }
    if (this.pending.command && !this.pending.command.closed) {
      this.pending.command.abort(new Error("Hybrid Reflections transaction aborted"));
      return;
    }
    if (this.pending.set !== this.active) {
      this.retire(this.pending.set, null);
    }
    this.pending = null;
  }

  invalidate(): void {
    this.assertLive();
    if (this.pending) {
      throw new Error("Hybrid Reflections invalidation requires a frame boundary");
    }
    this.invalid = true;
    this.readIndex = 0;
    this.submittedPhase = 0;
    this.lastCommittedTag = 0;
  }

  releaseHistory(): void {
    this.assertLive();
    this.cancelHeldViewReservation();
    if (this.pending) {
      throw new Error("Hybrid Reflections release requires a frame boundary");
    }
    this.retire(this.active, this.lastFence);
    this.active = null;
    this.invalid = true;
    this.submittedPhase = 0;
    this.historyKey = "";
    this.historyWorldQuery=null;
    this.historyWorldEpochs="";this.historyLightSources=null;this.staticEstimatorKey=null;this.previousOpticalGeometry=null;
    this.groups.clear();
  }

  private retire(set: Workset | null, fence: Promise<void> | null): void {
    if (!set) {
      return;
    }
    if (set.unsubmittedUploads) {
      const uploadsDone = this.device.queue.onSubmittedWorkDone();
      fence = fence ? Promise.allSettled([fence, uploadsDone]).then(() => undefined) : uploadsDone;
    }
    const release = (): void => {
      for (const resource of [...set.textures, ...set.buffers]) {
        this.releaseResource(resource);
      }
      if (fence) {
        this.retiredBytes -= set.charge;
        this.retiredGpuBytes -= set.gpuBytes;
      }
    };
    if (fence) {
      for (const resource of [...set.textures, ...set.buffers]) {
        const handle = this.handles.get(resource);
        if (handle) {
          this.accounting!.setRetired(handle, true);
        }
      }
      this.retiredBytes += set.charge;
      this.retiredGpuBytes += set.gpuBytes;
      const retirementTask = fence.then(release, release);
      this.retiringFences.add(retirementTask);
      void retirementTask.finally(() => {
        this.retiringFences.delete(retirementTask);
      });
    } else {
      release();
    }
  }

  get frame(): {
    readonly radiance: GPUTexture;
    readonly virtualMotion: GPUTexture;
    readonly statistics: GPUBuffer;
    readonly secondaryBase: GPUBuffer;
    readonly depth: GPUTexture;
    readonly counts: GPUBuffer;
    readonly args: GPUBuffer;
    readonly historyValid: boolean;
    readonly capacity: SssrCapacity;
    readonly uniform: GPUBuffer;
    readonly currentExposure: GPUBuffer;
    readonly capturedSignal: GPUTexture | undefined;
    readonly resolved: HybridReflectionsResolvedProduct;
  } {
    const pending = this.requirePending();
    const { set, write, maxAlpha, strength, input } = pending;
    const radiance = set.radiance[write];
    const resolvedRadiance = pending.outRadiance ?? radiance;
    const secFiltered = pending.secFiltered ?? false;
    return {
      radiance,
      virtualMotion: set.virtualMotion,
      statistics: set.statistics[write],
      secondaryBase: set.secondaryBase,
      depth: input.nearestDepth,
      counts: set.counts,
      args: set.args,
      historyValid: pending.historyValid,
      capacity: set.capacity,
      uniform: set.uniform,
      currentExposure: input.currentExposure,
      capturedSignal: input.capture?.texture,
      resolved: {
        radiance: resolvedRadiance,
        virtualMotion: set.virtualMotion,
        statistics: set.statistics[write],
        secondaryBase: set.secondaryBase,
        workWidth: set.capacity.workWidth,
        workHeight: set.capacity.workHeight,
        rate: set.capacity.rate,
        traceMode: set.capacity.traceMode,
        secMapBank: write,
        secFiltered,
        maxAlpha,
        strength,
        allowCoat: input.allowCoat,
        compositeDiagnosticBits: pending.compositeDiagnosticBits,
        frameTag: pending.frameTag
      }
    };
  }

  get lastProducts(): Readonly<{
    radiance: GPUTexture;
    virtualMotion: GPUTexture;
    statistics: GPUBuffer;
    secondaryBase: GPUBuffer;
    width: number;
    height: number;
    maxAlpha: number;
    strength: number;
  }> | null {
    if (this.active === null) {
      return null;
    }
    return {
      radiance: this.active.radiance[this.readIndex]!,
      virtualMotion: this.active.virtualMotion,
      statistics: this.active.statistics[this.readIndex]!,
      secondaryBase: this.active.secondaryBase,
      width: this.active.capacity.workWidth,
      height: this.active.capacity.workHeight,
      maxAlpha: this.lastMaxAlpha,
      strength: this.lastStrength
    };
  }

  get allocatedBytes(): number {
    return (
      (this.globalsAlive ? SSSR_NOISE_BYTES + 4 : 0) +
      this.retiredGpuBytes +
      (this.active?.gpuBytes ?? 0) +
      (this.pending && this.pending.set !== this.active ? this.pending.set.gpuBytes : 0)
    );
  }

  get reservedBytes(): number {
    return (
      SSSR_NOISE_BYTES +
      this.retiredBytes +
      (this.active?.charge ?? 0) +
      (this.pending && this.pending.set !== this.active ? this.pending.set.charge : 0)
    );
  }

  get phase(): number {
    return this.submittedPhase;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.abort();
    this.retire(this.active, this.lastFence);
    this.active = null;
    const releaseGlobals = (): void => {
      this.releaseResource(this.noiseTables);
      this.releaseResource(this.dummyDiagnostic);
      this.releaseResource(this.dummySeedView);
      this.releaseResource(this.dummyInstanceRevs);
      this.releaseResource(this.dummySourceInstances);
      this.releaseResource(this.dummyGiOct);
      this.releaseResource(this.dummyGiProbeGeom);
      this.releaseResource(this.dummyAuthoredEnv);
      this.releaseResource(this.dummyRt0);
      if(this.screenFieldSupport){this.releaseResource(this.screenFieldSupport);this.screenFieldSupport=null;}
      this.releaseResource(this.dummyReflectionLobes);
      this.releaseResource(this.dummyCloudParams);
      this.releaseResource(this.dummyCloudBsm);
      this.releaseResource(this.dummyLightGridUniform);
      this.releaseResource(this.dummyLightRecords);
      this.releaseResource(this.dummyLightGridData);
      if (this.standaloneWorldUniform !== null) {
        this.releaseResource(this.standaloneWorldUniform);
        this.standaloneWorldUniform = null;
      }
      this.globalsAlive = false;
    };
    void (this.lastFence ?? this.initializationFence).then(releaseGlobals, releaseGlobals);
    this.groups.clear();
    this.destroyed = true;
  }

  private assertLive(): void {
    if (this.destroyed || this.lost) {
      throw new Error("Hybrid Reflections owner is destroyed or its device was lost");
    }
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    if (this.accounting) {
      this.handles.set(
        resource,
        this.accounting.created(
          { owner: "HybridReflectionsRuntime", category: "history", kind, bytes, label: resource.label },
          resource
        )
      );
    }
  }

  private releaseResource(resource: GPUBuffer | GPUTexture): void {
    const handle = this.handles.get(resource);
    if (handle) {
      this.handles.delete(resource);
      this.accounting!.destroyed(handle);
    }
    resource.destroy();
  }

  private requirePending(): PendingFrame {
    if (!this.pending) {
      throw new Error("Hybrid Reflections requires a prepared frame transaction");
    }
    return this.pending;
  }
}

function uniform(binding: number): GPUBindGroupLayoutEntry {
  return { binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } };
}
function uniformDynamic(binding: number): GPUBindGroupLayoutEntry {
  return { binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true } };
}
function storage(binding: number, writable: boolean): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.COMPUTE,
    buffer: { type: writable ? "storage" : "read-only-storage" }
  };
}
function sampled(
  binding: number,
  sampleType: GPUTextureSampleType = "float",
  viewDimension: GPUTextureViewDimension = "2d"
): GPUBindGroupLayoutEntry {
  return { binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType, viewDimension } };
}
function output(
  binding: number,
  format: GPUTextureFormat,
  viewDimension: GPUTextureViewDimension = "2d"
): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.COMPUTE,
    storageTexture: { format, viewDimension, access: "write-only" }
  };
}
