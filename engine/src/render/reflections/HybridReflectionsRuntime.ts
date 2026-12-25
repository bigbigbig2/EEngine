import {compileGiInlineAlphaReplay,prepareGiInlineAlphaReplay,type GiInlineAlphaReplayPipelines} from "../gi/GiInlineAlphaReplay.js";
import { SSSR_LOBE_BYTES, SSSR_LOBE_FORMAT } from "../../shaders/sssr/sssr_surface_lobes.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import type {SecondaryReceiverBound} from "./SecondaryReceiverBound.js";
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
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import {
  reflBinScatterWgsl,
  reflClassifyBinHistWgsl,
  reflCompactWorldMiss64BinWgsl,
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl,
  reflDenseSunWorkWgsl,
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
import type { GiSurfaceCache } from "../gi/GiSurfaceCache.js";
import type { GiWorldSdf } from "../gi/GiWorldSdf.js";
import type { PrevLitHistorySnapshot } from "../PrevLitHistory.js";
import { loadSssrNoiseTables } from "./SssrNoiseData.js";
import {
  planSssrCapacity,
  reflectionDiagnosticBits,
  reflectionContinuationChunkCount,
  REFL_CHUNK32_ARGS_OFFSET,
  REFL_CHUNK64_ARGS_OFFSET,
  REFL_COMPACT_ARGS_OFFSET,
  REFL_CWBVH_GEO_MAT_BYTES,
  REFL_RAY_ENTRY_BYTES,
  reflectionMirrorArgsOffset,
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
  /** Private same-frame receiver certificate supplied by the actual View owner. */
  readonly secondaryReceiverBound?: (capacity:SssrCapacity)=>SecondaryReceiverBound;
  readonly allowCoat: boolean;
  readonly width: number;
  readonly height: number;
  readonly gbufRt0?: GPUTexture;
  readonly gbufRt1: GPUTexture;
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

type OpticalProfile = "none" | "air" | "cloud";
type Stage =
  | "classify"
  | "prefix64"
  | "prepareSecondaryBatch"
  | "planSecondaryBatches"
  | "scatter"
  | "traceHizNone"
  | "traceHizAir"
  | "traceHizAirFog"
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
  | "directDenseClassify" | `directDense${"Leader"|"Follow"|"Debt"}${"Opaque"|"Trans"}${""|"Omm"}`
  | "mirrorBounce"
  | "mirrorBounceInitial"
  | "mirrorBounceContinuation"
  | "shadeCwbvhNone"
  | "shadeCwbvhAir"
  | "shadeCwbvhAirFog"
  | "shadeCwbvhNoneCache"
  | "shadeCwbvhAirCache"
  | "shadeCwbvhAirFogCache"
  | "shadeSdfNone"
  | "shadeSdfAir"
  | "shadeSdfAirFog"
  | "shadeSdfNoneCache"
  | "shadeSdfAirCache"
  | "shadeSdfAirFogCache"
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
  readonly radiance: readonly [GPUTexture, GPUTexture];
  readonly statistics: readonly [GPUBuffer, GPUBuffer];
  readonly virtualMotion: GPUTexture;
  readonly rawAndAux: GPUBuffer;
  readonly rayAndMissBuf: GPUBuffer;
  readonly hitWorkBuf: GPUBuffer;
  readonly hlScratch: GPUBuffer;
  readonly hlTexGeoBytes: number;
  readonly hlChunkCap: number;
  readonly secondaryBase: GPUBuffer;
  readonly secondaryBatchIndices: GPUBuffer | null;
  readonly activeTiles: GPUBuffer;
  readonly glossyTiles: GPUBuffer;
  readonly l23Args: GPUBuffer;
  readonly mirrorContinuationArgs:GPUBuffer;
  readonly denseSunArgs:GPUBuffer;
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
  readonly maxAlpha: number;
  readonly strength: number;
  readonly frameTag: number;
  readonly prevFrameTag: number;
  readonly revertRoughnessC1: boolean;
  readonly revertAtrousClearcoat: boolean;
  readonly traceDiagnosticBits: number;
  readonly compositeDiagnosticBits: number;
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
  readonly directEvalG1Layout: GPUBindGroupLayout;
  readonly directShadowG0Layout: GPUBindGroupLayout;
  readonly directShadowAlphaG0Layout: GPUBindGroupLayout;
  readonly alphaDirectResolveG0: GPUBindGroupLayout;
  readonly alphaReadG1: GPUBindGroupLayout;
  readonly alphaWorldGatherG0: GPUBindGroupLayout;
  readonly alphaWorldResolveG0: GPUBindGroupLayout;
  readonly alphaWorldReadG1: GPUBindGroupLayout;
  readonly mirrorBounceG0Layout: GPUBindGroupLayout;
  readonly mirrorInitialG0Layout:GPUBindGroupLayout;
  readonly sdfG0Layout: GPUBindGroupLayout;
  readonly sdfG1Layout: GPUBindGroupLayout;
  readonly shadeCwbvhG0Layout: GPUBindGroupLayout;
  readonly shadeSdfG0Layout: GPUBindGroupLayout;
  readonly shadeG1CacheLayout: GPUBindGroupLayout;
  readonly shadeG2Layouts: Readonly<Record<OpticalProfile, GPUBindGroupLayout>>;
  readonly shadeG3Layout: GPUBindGroupLayout;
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
  return profile === "cloud" ? "traceHizAirFog" : profile === "air" ? "traceHizAir" : "traceHizNone";
}

function shadeCwbvhStageFor(profile: OpticalProfile, hasSurfaceCache: boolean): Stage {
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
  private readonly dummyPrevDepth: GPUTexture;
  private readonly dummyCloudParams: GPUBuffer;
  private readonly dummyCloudBsm: GPUTexture;
  private readonly dummyCloudBsmView: GPUTextureView;
  private readonly dummyLightGridUniform: GPUBuffer;
  private readonly dummyLightRecords: GPUBuffer;
  private readonly dummyLightGridData: GPUBuffer;
  private standaloneWorldUniform: GPUBuffer | null = null;
  private readonly standaloneWorldData = new Float32Array(12);
  private readonly linearSampler: GPUSampler;
  private readonly emptyBindGroup: GPUBindGroup;
  private readonly programs: HybridReflectionsPrograms;
  private mirrorAlphaReplay:GiInlineAlphaReplayPipelines|null=null;
  private mirrorAlphaPending=false;
  private mirrorInitialAlphaReplay:GiInlineAlphaReplayPipelines|null=null;
  private mirrorContinuationAlphaReplay:GiInlineAlphaReplayPipelines|null=null;
  private mirrorSplitAlphaPending=false;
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
  private invalid = true;
  private lastFence: Promise<void> | null = null;
  private retiredBytes = 0;
  private retiredGpuBytes = 0;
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
    this.dummyPrevDepth = device.createTexture({ label: "Refl/dummy prev depth", size: [1, 1], format: "depth32float", usage: GPUTextureUsage.TEXTURE_BINDING });
    this.track(this.dummyPrevDepth, "texture", 4);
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
        entries: [uniform(0), storage(1, true), storage(2, true)]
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
      const mirrorInitialG0Layout=device.createBindGroupLayout({label:"Refl/mirror first query & sparse continuation",entries:[uniform(0),uniform(1),uniformDynamic(2),uniform(3),storage(4,false),storage(5,true),storage(6,false),storage(7,true)]});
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
        cloud: device.createBindGroupLayout({ label: "Refl/shade g2 cloud", entries: shadeG2CloudEntries })
      };
      const shadeG3Layout = device.createBindGroupLayout({
        label: "Refl/shade g3 outputs",
        entries: [storage(0, true), storage(1, true)]
      });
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
          storage(8, false),
          storage(9, false)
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
        directEvalTexG0Layout,
        directEvalG1Layout,
        directShadowG0Layout,directShadowAlphaG0Layout,alphaDirectResolveG0,alphaReadG1,alphaWorldGatherG0,alphaWorldResolveG0,alphaWorldReadG1,
        mirrorBounceG0Layout,
        mirrorInitialG0Layout,
        sdfG0Layout,
        sdfG1Layout,
        shadeCwbvhG0Layout,
        shadeSdfG0Layout,
        shadeG1CacheLayout,
        shadeG2Layouts,
        shadeG3Layout,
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
    opticalProfile: OpticalProfile = "none"
  ): Promise<HybridReflectionsRuntime> {
    planSssrCapacity(1, 1, device.limits, memory);
    const tables = await loadSssrNoiseTables();
    const programs = HybridReflectionsRuntime.getOrCreatePrograms(device);
    const runtime = new HybridReflectionsRuntime(device, tables, memory, programs, accounting);
    try {
      await Promise.all([
        runtime.prepareOpticalProfile(opticalProfile),
        runtime.initializationFence
      ]);
      return runtime;
    } catch (error) {
      runtime.destroy();
      throw error;
    }
  }

  private ensureMirrorAlphaReplay(split:boolean):void {
    if(split){
      if(this.destroyed||this.lost||this.mirrorInitialAlphaReplay!==null||this.mirrorSplitAlphaPending)return;
      this.mirrorSplitAlphaPending=true;
      void Promise.all([
        compileGiInlineAlphaReplay(this.device,"Refl/Mirror geometry path",this.programs.mirrorInitialG0Layout,"main",r=>reflCwbvhMirrorBounceWgsl(r,"initial"),4,false),
        compileGiInlineAlphaReplay(this.device,"Refl/Mirror terminal sun",this.programs.mirrorBounceG0Layout,"main",r=>reflCwbvhMirrorBounceWgsl(r,"continuation"),1,false)
      ]).then(([initial,tail])=>{if(!this.destroyed&&!this.lost){this.mirrorInitialAlphaReplay=initial;this.mirrorContinuationAlphaReplay=tail;}},error=>{if(!this.destroyed&&!this.lost)console.error("Refl/Mirror continuation exact alpha compile failed:",error);}).finally(()=>{this.mirrorSplitAlphaPending=false;});
      return;
    }
    if(this.destroyed||this.lost||this.mirrorAlphaReplay!==null||this.mirrorAlphaPending)return;
    this.mirrorAlphaPending=true;
    void compileGiInlineAlphaReplay(this.device,"Refl/Mirror exact path",this.programs.mirrorBounceG0Layout,
      "main",reflCwbvhMirrorBounceWgsl,6,false).then(p=>{if(!this.destroyed&&!this.lost)this.mirrorAlphaReplay=p;},
        error=>{if(!this.destroyed&&!this.lost)console.error("Refl/Mirror exact alpha compile failed:",error);})
      .finally(()=>{this.mirrorAlphaPending=false;});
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
        case "traceHizAirFog": {
          const hasFog = stage === "traceHizAirFog";
          const hasAir = hasFog || stage === "traceHizAir";
          const profile: OpticalProfile = hasFog ? "cloud" : hasAir ? "air" : "none";
          code = reflTraceHizGeomWgsl(hasAir, hasFog);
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
          code = reflTraceWorldCwbvh8Wgsl();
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
          code=reflCwbvhDirectShadowWgsl(stage.includes("Trans"),stage.includes("Omm"),alpha,true);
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
        case "mirrorBounceInitial":
        case "mirrorBounceContinuation":
          code = reflCwbvhMirrorBounceWgsl(null,stage==="mirrorBounceInitial"?"initial":stage==="mirrorBounceContinuation"?"continuation":"legacy");
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [stage==="mirrorBounceInitial"?this.programs.mirrorInitialG0Layout:this.programs.mirrorBounceG0Layout, this.programs.cwbvhG1Layout]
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
        case "shadeSdfAirFogCache": {
          const isCwbvh = stage.startsWith("shadeCwbvh");
          const hasCache = stage.endsWith("Cache");
          const hasFog = stage.includes("AirFog");
          const hasAir = hasFog || stage.includes("Air");
          const profile: OpticalProfile = hasFog ? "cloud" : hasAir ? "air" : "none";
          code = isCwbvh
            ? reflShadeWorldCwbvhWgsl(hasAir, hasFog, hasCache)
            : reflShadeWorldSdfWgsl(hasAir, hasFog, hasCache);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              isCwbvh ? this.programs.shadeCwbvhG0Layout : this.programs.shadeSdfG0Layout,
              hasCache ? this.programs.shadeG1CacheLayout : this.programs.emptyLayout,
              this.programs.shadeG2Layouts[profile],
              this.programs.shadeG3Layout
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
        default: {
          if(!stage.startsWith("directDense")) throw new Error(`Unknown reflection stage ${stage}`);
          const phase=stage==="directDenseClassify"?"classify":stage.includes("Leader")?"leader":stage.includes("Follow")?"follow":"debt";
          code=reflDenseSunWorkWgsl(phase,stage.includes("Trans"),stage.includes("Omm"));
          layout=this.device.createPipelineLayout({bindGroupLayouts:[phase==="classify"||phase==="follow"?this.programs.directShadowG0Layout:this.programs.mirrorBounceG0Layout,this.programs.cwbvhG1Layout]});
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
    }>
  ): Promise<void> {
    const bankCount = Math.max(1, Math.min(4, Math.trunc(options?.bankCount ?? activeGeometryBankCount(this.device)))) as 1 | 2 | 3 | 4;
    const hasSurfaceCache = options?.hasSurfaceCache ?? true;
    const hasCoat = options?.hasCoat ?? true;
    const shadowStage: Stage = options?.hasTransparentShadowCasters
      ? options?.hasAlphaOmmShadowCasters ? "directShadowTransOmm" : "directShadowTrans"
      : options?.hasAlphaOmmShadowCasters ? "directShadowOpaqueOmm" : "directShadowOpaque";
    const splitMirror=!captureAmortizationOff("revert.r4-mirror-continuation");
    const denseSun=!captureAmortizationOff("revert.r4-hit-visibility-reuse");
    const denseSuffix=shadowStage.slice("directShadow".length);
    const denseStages:Stage[]=denseSun?["directDenseClassify",...(["Leader","Follow","Debt"].map(p=>`directDense${p}${denseSuffix}` as Stage))]:[];
    const prepKey = `${profile}/${bankCount}/${Number(hasSurfaceCache)}/${Number(hasCoat)}/${shadowStage}/${Number(splitMirror)}/${Number(denseSun)}`;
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
        requiredStages.push("traceCwbvh8", shadeCwbvhStageFor(profile, hasSurfaceCache));
        demandedWorldStages.push(
          `resolveAttrs${bankCount}` as Stage,
          "directEval",
          shadowStage,
          ...denseStages,
          ...(splitMirror ? ["mirrorBounceInitial","mirrorBounceContinuation"] as const : ["mirrorBounce"] as const)
        );
      } else {
        requiredStages.push(shadeSdfStageFor(profile, hasSurfaceCache));
        if (this.device.limits.maxStorageBuffersPerShaderStage >= 8) {
          requiredStages.push("traceSdf");
        }
      }
      pending = Promise.all(
        requiredStages.map((stage) => this.compileStage(stage, PipelineCompilationPriority.Normal))
      ).then(() => undefined);
      // Schedule only the selected world pipeline family after display-critical stages.
      // Actual required world work is not optional background, but need not delay first display.
      for (const stage of demandedWorldStages) {
        void this.compileStage(stage, PipelineCompilationPriority.Normal).catch(() => undefined);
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
    reflectionResolution: ScreenSpaceReflectionsSettings["reflectionResolution"] = "low-rate"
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
      reflectionResolution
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
      active.capacity.secondaryLayout.maxSecondaryTiles !== capacity.secondaryLayout.maxSecondaryTiles;
    const charge = capacity.activeBytes - SSSR_NOISE_BYTES - debugBytes;
    const required = SSSR_NOISE_BYTES + (active?.charge ?? 0) + (replacement ? charge : 0) + debugBytes;
    if (required > this.memory.ownerMaxBytes) {
      throw new RangeError("Hybrid Reflections owner cannot hold the complete active/candidate extent");
    }
    return required + this.retiredBytes <= this.memory.ownerMaxBytes;
  }

  prepare(input: HybridReflectionsFrameInput): boolean {
    this.assertLive();
    if (this.pending) {
      throw new Error("Hybrid Reflections already has a prepared frame");
    }
    const settings = resolveScreenSpaceReflectionsSettings(input.settings, {});
    if (!settings.enabled || settings.strength === 0) {
      throw new Error("Inactive Hybrid Reflections must not prepare full-screen work");
    }
    const capacity = planSssrCapacity(
      input.width,
      input.height,
      this.device.limits,
      this.memory,
      input.diagnostic !== undefined,
      1,
      input.capture !== undefined,
      settings.reflectionResolution
    );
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
      set.capacity.secondaryLayout.maxSecondaryTiles !== capacity.secondaryLayout.maxSecondaryTiles
    ) {
      const charge = capacity.activeBytes - SSSR_NOISE_BYTES - debugBytes;
      const withoutRetired = SSSR_NOISE_BYTES + (this.active?.charge ?? 0) + charge + debugBytes;
      if (withoutRetired > this.memory.ownerMaxBytes) {
        throw new RangeError("Hybrid Reflections owner cannot hold active and candidate worksets");
      }
      if (withoutRetired + this.retiredBytes > this.memory.ownerMaxBytes) {
        return false;
      }
      set = this.allocate(capacity);
    } else if (this.reservedBytes + debugBytes > this.memory.ownerMaxBytes) {
      if (this.reservedBytes - this.retiredBytes + debugBytes > this.memory.ownerMaxBytes) {
        throw new RangeError("Hybrid Reflections diagnostic consumer exceeds owner memory ceiling");
      }
      return false;
    }
    const historyWorldQuery=input.worldQuery?.shadowQuery ?? input.gi?.worldFallback?.shadowQuery ?? null;
    const historyWorldEpochs=historyWorldQuery ? `${historyWorldQuery.addressEpoch}|${historyWorldQuery.shadowOpticsEpoch}|${historyWorldQuery.shadowOmmEpoch}`:"";
    const historyValid =
      set === this.active && !this.invalid && !input.reset && historyKey === this.historyKey &&
      historyWorldQuery===this.historyWorldQuery && historyWorldEpochs===this.historyWorldEpochs;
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
      historyWorldEpochs,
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
      lobes.format !== SSSR_LOBE_FORMAT ||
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

  private worldTraceCapabilities(input: HybridReflectionsFrameInput): {
    readonly sdfPipe: GPUComputePipeline | null;
    readonly cwbvhPipe: GPUComputePipeline | null;
    readonly hasSurfaceCache: boolean;
    readonly shadowQuery: GiSceneQuery | null;
    readonly materials: GiSceneMaterials | null;
  } {
    const wf = input.gi?.worldFallback ?? null;
    const wq = input.worldQuery ?? null;
    const shadowQuery = wq?.shadowQuery ?? wf?.shadowQuery ?? null;
    const materials = wq?.materials ?? wf?.materials ?? null;
    if (!wf && !shadowQuery) {
      return { sdfPipe: null, cwbvhPipe: null, hasSurfaceCache: false, shadowQuery: null, materials: null };
    }
    let sdfPipe: GPUComputePipeline | null = null;
    if (wf !== null && this.device.limits.maxStorageBuffersPerShaderStage >= 8) {
      sdfPipe = this.programs.pipelines.traceSdf ?? null;
      if (!sdfPipe) {
        void this.compileStage("traceSdf");
      }
    }
    let cwbvhPipe: GPUComputePipeline | null = null;
    if (
      shadowQuery !== null &&
      shadowQuery.shadowInlineReady &&
      materials !== null &&
      materials !== undefined &&
      shadowQuery.geometryAttributeResources !== null &&
      this.device.limits.maxStorageBuffersPerShaderStage >= 15
    ) {
      cwbvhPipe = this.programs.pipelines.traceCwbvh8 ?? null;
      if (!cwbvhPipe) {
        void this.compileStage("traceCwbvh8");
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
        ((pending.frameTag & 0xfff) << 16)) >>> 0;
    const packedRateAndMode =
      ((set.capacity.rate & 0xf) | ((set.capacity.traceMode & 3) << 4) | ((write & 1) << 6) | pending.traceDiagnosticBits) >>> 0;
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
      const statsRowWords = Math.ceil(capacity.halfWidth / 2);
      const statsBufBytes = Math.max(4, statsRowWords * capacity.halfHeight * 4);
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
      const hlChunkCap = Math.min(capacity.rayQueueCapacity, REFL_HITLIGHT_CHUNK_SIZE);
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
      const hitWorkBytes = Math.max(capacity.rayQueueCapacity * REFL_RAY_ENTRY_BYTES, hlChunkCap * (GI_SCENE_HIT_BYTES + 8));
      const hitWorkBuf = makeBuf(
        "miss scratch / chunked HitLight+MirrorList / A-Trous L2",
        hitWorkBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const hlTexGeoBytes = Math.ceil(Math.max(16, hlChunkCap * REFL_CWBVH_GEO_MAT_BYTES) / 256) * 256;
      const hlTexMatBytes = Math.max(48, hlChunkCap * GI_SCENE_MATERIAL_BYTES);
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
      const mirrorContinuationArgs=makeBuf("per-chunk independent mirror continuation indirect args",capacity.bounceArgsBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC);
      const denseSunArgs=makeBuf("per-chunk exact Sun leaders/debt args",capacity.bounceArgsBytes*2,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST);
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
        chunkUniforms,
        rawAndAux,
        rayAndMissBuf,
        hitWorkBuf,
        hlScratch,
        hlTexGeoBytes,
        hlChunkCap,
        secondaryBase,
        secondaryBatchIndices,
        activeTiles,
        glossyTiles,
        l23Args,
        mirrorContinuationArgs,
        denseSunArgs,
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
    encoder.clearBuffer(set.secondaryBase,(secHistoryLayout.primaryMetaOffsetWords+write*secHistoryLayout.primaryMetaBankWords)*4,secHistoryLayout.primaryMetaBankWords*4);
    encoder.clearBuffer(
      set.secondaryBase,
      set.capacity.secondaryLayout.directionOffsetWords * 4,
      set.capacity.tracePixels * 4 * 2
    );

    const opticalProfile: OpticalProfile =
      input.atmosphere && input.fog !== null
        ? "cloud"
        : input.atmosphere
          ? "air"
          : "none";
    const worldCaps = this.worldTraceCapabilities(input);
    const wf = input.gi?.worldFallback ?? null;
    const wq = input.worldQuery ?? null;
    const shadowQuery = worldCaps.shadowQuery;
    const wantCwbvhShade = worldCaps.cwbvhPipe !== null;
    const expectSurfaceCache = wq?.expectSurfaceCache === true;
    const useSurfaceCache =
      wf !== null &&
      worldCaps.hasSurfaceCache &&
      (wantCwbvhShade
        ? this.programs.pipelines[shadeCwbvhStageFor(opticalProfile, true)] !== undefined
        : this.programs.pipelines[shadeSdfStageFor(opticalProfile, true)] !== undefined);
    const traceHizStage = traceHizStageFor(opticalProfile);
    if (this.programs.pipelines[traceHizStage] === undefined) {
      void this.compileStage(traceHizStage, PipelineCompilationPriority.Normal).catch(() => undefined);
    }
    const shadeCwbvhStage = shadeCwbvhStageFor(opticalProfile, useSurfaceCache);
    const shadeSdfStage = shadeSdfStageFor(opticalProfile, useSurfaceCache);
    if (
      wantCwbvhShade &&
      this.programs.pipelines[shadeCwbvhStage] === undefined &&
      (useSurfaceCache || !expectSurfaceCache)
    ) {
      void this.compileStage(shadeCwbvhStage, PipelineCompilationPriority.Normal).catch(() => undefined);
    }
    if (wf !== null && worldCaps.hasSurfaceCache && !useSurfaceCache) {
      if (wantCwbvhShade) void this.compileStage(shadeCwbvhStageFor(opticalProfile, true));
      else void this.compileStage(shadeSdfStageFor(opticalProfile, true));
    }

    const classifyPipe = this.programs.pipelines.classify;
    const prefixPipe = this.programs.pipelines.prefix64;
    const prepareSecondaryPipe = this.programs.pipelines.prepareSecondaryBatch;
    const planSecondaryPipe = this.programs.pipelines.planSecondaryBatches;
    const scatterPipe = this.programs.pipelines.scatter;
    const traceHizPipe =
      this.programs.pipelines[traceHizStage] ??
      this.programs.pipelines.traceHizAirFog ??
      this.programs.pipelines.traceHizAir ??
      this.programs.pipelines.traceHizNone;
    const prepareWorldPipe = this.programs.pipelines.prepareWorldArgs;
    const compact64Pipe = this.programs.pipelines.compact64Bin;
    const shadeCwbvhPipe = this.programs.pipelines[shadeCwbvhStage];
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
    const resolveAttrsPipe = resolveStage === null ? null : this.programs.pipelines[resolveStage] ?? null;
    const directEvalPipe = this.programs.pipelines.directEval ?? null;
    const alphaSource = cwbvhPipe!==null && shadowQuery?.hasAlphaTestedGeometry && pending.command && this.device.limits.maxStorageBuffersPerShaderStage>=15
      ? shadowQuery.resolveInlineShadowAlpha(pending.command,set.hlChunkCap*2) : null;
    const splitMirror=!captureAmortizationOff("revert.r4-mirror-continuation");
    if(alphaSource!==null)this.ensureMirrorAlphaReplay(splitMirror);
    const alphaShadowStage=(shadowStage+"Alpha") as Stage;
    if(alphaSource!==null) for(const stage of [alphaShadowStage,"directShadowAlphaResolve","gatherWorldAlpha","resolveWorldAlpha"] as const)
      if(this.programs.pipelines[stage]===undefined)void this.compileStage(stage).catch(()=>undefined);
    const useAlpha=alphaSource!==null&&alphaSource.batch.capacity>=set.hlChunkCap*2&&this.programs.pipelines[alphaShadowStage]!==undefined&&
      this.programs.pipelines.directShadowAlphaResolve!==undefined&&this.programs.pipelines.gatherWorldAlpha!==undefined&&this.programs.pipelines.resolveWorldAlpha!==undefined;
    const directShadowPipe = this.programs.pipelines[useAlpha?alphaShadowStage:shadowStage] ?? null;
    const denseSun=!captureAmortizationOff("revert.r4-hit-visibility-reuse");
    const denseSuffix=shadowStage.slice("directShadow".length);
    const denseStages:Stage[]=denseSun?["directDenseClassify",...(["Leader","Follow","Debt"].map(p=>`directDense${p}${denseSuffix}` as Stage))]:[];
    const densePipes=denseStages.map(stage=>this.programs.pipelines[stage]??null);
    const denseReady=!denseSun||densePipes.every(p=>p!==null);
    const mirrorStage=splitMirror?"mirrorBounceInitial":"mirrorBounce";
    const mirrorBouncePipe = this.programs.pipelines[mirrorStage] ?? null;
    const mirrorContinuationPipe=splitMirror?this.programs.pipelines.mirrorBounceContinuation??null:null;
    if (cwbvhPipe !== null) {
      for (const stage of [resolveStage, "directEval", shadowStage, mirrorStage, ...denseStages, ...(splitMirror ? ["mirrorBounceContinuation"] as const : [])] as const) {
        if (stage !== null && this.programs.pipelines[stage] === undefined) {
          void this.compileStage(stage).catch(() => undefined);
        }
      }
    }
    const materials = worldCaps.materials;
    const acquireVtFeedback = wq?.acquireVtQueryFeedback ?? wf?.acquireVtQueryFeedback;
    const geometryReady = Boolean(cwbvhPipe && resolveAttrsPipe && directEvalPipe && directShadowPipe &&
      denseReady && mirrorBouncePipe && (!splitMirror||mirrorContinuationPipe!==null) && shadeCwbvhPipe && pending.command && materials && shadowQuery && set.hlChunkCap <= materials.hitCapacity);
    const cwbvhG1 = geometryReady && pending.command && shadowQuery
      ? shadowQuery.encodeInlineShadowGroup(pending.command, this.programs.cwbvhG1Layout)
      : null;
    const vtFeedback = cwbvhG1 !== null && materials?.virtual && pending.command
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
      !cwbvhStructurallyAvailable || (cwbvhG1 !== null && Boolean(materials?.virtual) && !vtFeedback);
    if (needSdfWorldShade && wf !== null && !shadeSdfPipe) {
      void this.compileStage(shadeSdfStage).catch(() => undefined);
    }
    const route = selectReflectionWorldRoute(cwbvhG1 !== null, Boolean(materials?.virtual), vtFeedback !== undefined,
      Boolean(wf !== null && sdfPipe && shadeSdfPipe), pending.revertRoughnessC1);
    this.packFrame(pending, route.flags);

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
      opticalProfile !== "none" && input.atmosphere
        ? input.atmosphere.ibl && input.atmosphere.ibl.hasDynamicSkyContent
          ? input.atmosphere.ibl.views.skyCloudField
          : this.dummyAuthoredEnvView
        : wq?.authoredEnvironment ?? wf?.authoredEnvironment ?? this.dummyAuthoredEnvView;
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
      if (opticalProfile === "cloud" && input.fog) {
        shadeG2Entries.push(
          { binding: 9, resource: { buffer: input.fog.parametersBuffer } },
          { binding: 10, resource: input.fog.scatterView },
          { binding: 11, resource: input.atmosphere.luts.views.irradiance }
        );
      }
    }
    const shadeG2 = this.groups.create(this.device, {
      layout: this.programs.shadeG2Layouts[opticalProfile],
      entries: shadeG2Entries
    });
    const shadeG3 = this.groups.create(this.device, {
      layout: this.programs.shadeG3Layout,
      entries: [
        { binding: 0, resource: { buffer: set.rawAndAux } },
        { binding: 1, resource: { buffer: set.secondaryBase } }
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
    const revertSecondaryPlan=captureAmortizationOff("revert.r4-secondary-batch-plan");
    const secondaryPlanGroup = revertSecondaryPlan || !input.allowCoat || set.secondaryBatchIndices === null ? null : this.groups.create(this.device,{layout:this.programs.planSecondaryBatchesG0Layout,entries:[
      {binding:0,resource:{buffer:set.counts}},{binding:1,resource:{buffer:set.secondaryBase}},{binding:2,resource:{buffer:set.secondaryBatchIndices}}
    ]});
    const bound=!revertSecondaryPlan&&input.allowCoat?input.secondaryReceiverBound?.(set.capacity):undefined;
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
    const traceHizG0 = this.groups.create(this.device, {
      layout: this.programs.traceHizG0Layout,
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
        { binding: 9, resource: input.prevLit.hdrView },
        { binding: 10, resource: input.prevLit.depthView },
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
        { binding: 2, resource: { buffer: set.args } }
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

    const encodeTraceAndWorld = (numChunks: number): void => {
    const traceHizPass = beginNativeComputePass(encoder, 184, { label: "Refl/TraceHiz" });
    traceHizPass.setPipeline(traceHizPipe);
    traceHizPass.setBindGroup(0, traceHizG0);
    traceHizPass.setBindGroup(1, this.emptyBindGroup);
    traceHizPass.setBindGroup(2, shadeG2);
    traceHizPass.setBindGroup(3, traceHizG3);
    traceHizPass.dispatchWorkgroupsIndirect(set.args, SSSR_TRACE_RAYS_ARGS_OFFSET);

    if (route.cwbvh || route.sdf) {
      traceHizPass.setPipeline(prepareWorldPipe);
      traceHizPass.setBindGroup(0, prepWorldG0);
      traceHizPass.dispatchWorkgroups(1, 1, 1);

      traceHizPass.setPipeline(compact64Pipe);
      traceHizPass.setBindGroup(0, compact64G0);
      traceHizPass.dispatchWorkgroupsIndirect(set.args, REFL_COMPACT_ARGS_OFFSET);
    }
    traceHizPass.end();

    if (route.cwbvh) {
      encoder.clearBuffer(set.l23Args);
      if(denseSun)encoder.clearBuffer(set.denseSunArgs);
      if(splitMirror)encoder.clearBuffer(set.mirrorContinuationArgs);
      materials!.resetGatedDispatchArgs(pending.command!);
      const exactMirrorFirst=splitMirror?this.mirrorInitialAlphaReplay:this.mirrorAlphaReplay;
      // One retained max-phase journal, reinterpreted by separately ordered 4/1-phase passes.
      if(splitMirror&&alphaSource!==null&&exactMirrorFirst!==null&&this.mirrorContinuationAlphaReplay!==null)alphaSource.batch.prepareReplayJournal(pending.command!,4);
      const mirrorAlphaPlan=alphaSource!==null&&alphaSource.batch.capacity>=set.hlChunkCap&&exactMirrorFirst!==null&&(!splitMirror||this.mirrorContinuationAlphaReplay!==null)
        ?prepareGiInlineAlphaReplay(this.device,pending.command!,shadowQuery!,alphaSource,exactMirrorFirst):null;
      const mirrorTailAlphaPlan=splitMirror&&mirrorAlphaPlan!==null&&alphaSource!==null&&this.mirrorContinuationAlphaReplay!==null
        ?prepareGiInlineAlphaReplay(this.device,pending.command!,shadowQuery!,alphaSource,this.mirrorContinuationAlphaReplay):null;
      if((useAlpha||mirrorAlphaPlan!==null)&&alphaSource!.coverage.materials!==materials)alphaSource!.coverage.materials.resetGatedDispatchArgs(pending.command!);
      let worldUniformBuf: GPUBuffer;
      if (wf !== null) {
        worldUniformBuf = wf.surfaceCache.lookupResources.worldUniform;
      } else {
        if (this.standaloneWorldUniform === null) {
          this.standaloneWorldUniform = this.device.createBuffer({
            label: "Refl/standalone world sun uniform",
            size: 48,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
          });
          this.track(this.standaloneWorldUniform, "buffer", 48);
        }
        const sunDir = wq?.sunDirection ?? [0, 1, 0];
        const sunIrr = wq?.sunIrradiance ?? [0, 0, 0];
        const camPos = wq?.cameraPosition ?? [0, 0, 0];
        this.standaloneWorldData.set([
          sunDir[0], sunDir[1], sunDir[2], 0,
          sunIrr[0], sunIrr[1], sunIrr[2], 0,
          camPos[0], camPos[1], camPos[2], 0
        ]);
        pending.command!.writeBuffer(this.standaloneWorldUniform, 0, this.standaloneWorldData.buffer, 0, 48);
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
      const directEvalG0 = this.groups.create(this.device, {
        layout: this.programs.directEvalTexG0Layout,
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
          { binding: 12, resource: reflectionLobes }
        ]
      });
      const directEvalG1 = this.groups.create(this.device, {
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
      const directShadowG0 = this.groups.create(this.device, {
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
      const denseSunG0=(read:boolean)=>this.groups.create(this.device,{layout:read?this.programs.mirrorBounceG0Layout:this.programs.directShadowG0Layout,entries:[
        {binding:0,resource:{buffer:set.uniform}}, {binding:1,resource:{buffer:set.args}}, {binding:2,resource:chunkUniformBinding},
        {binding:3,resource:{buffer:worldUniformBuf}}, {binding:4,resource:hlGeoRange}, {binding:5,resource:{buffer:set.hitWorkBuf}}, {binding:6,resource:{buffer:set.denseSunArgs}}
      ]});
      const denseWriteGroup=denseSun?denseSunG0(false):null,denseReadGroup=denseSun?denseSunG0(true):null;
      const mirrorBounceG0 = this.groups.create(this.device, {
        layout: splitMirror?this.programs.mirrorInitialG0Layout:this.programs.mirrorBounceG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: worldUniformBuf } },
          { binding: 4, resource: hlGeoRange },
          { binding: 5, resource: { buffer: set.hitWorkBuf } },
          { binding: 6, resource: { buffer: set.l23Args } },
          ...(splitMirror?[{binding:7,resource:{buffer:set.mirrorContinuationArgs}}]:[])
        ]
      });
      const mirrorContinuationG0=splitMirror?this.groups.create(this.device,{layout:this.programs.mirrorBounceG0Layout,entries:[
        {binding:0,resource:{buffer:set.uniform}},{binding:1,resource:{buffer:set.args}},{binding:2,resource:chunkUniformBinding},
        {binding:3,resource:{buffer:worldUniformBuf}},{binding:4,resource:hlGeoRange},{binding:5,resource:{buffer:set.hitWorkBuf}},{binding:6,resource:{buffer:set.mirrorContinuationArgs}}
      ]}):null;
      const shadeCwbvhG0 = this.groups.create(this.device, {
        layout: this.programs.shadeCwbvhG0Layout,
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
          { binding: 11, resource: reflectionLobes }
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
          { binding: 7, resource: { buffer: set.hitWorkBuf, size: set.hlChunkCap * GI_SCENE_HIT_BYTES } },
          { binding: 8, resource: this.view(input.gbufRt1) },
          { binding: 9, resource: this.view(input.gbufRt2) },
          { binding: 10, resource: this.view(input.depth) },
          { binding: 11, resource: reflectionLobes }
        ]
      });
      const resolveG1 = this.groups.create(this.device, {
        layout: this.programs.resolveAttrsG1Layouts[bankCount!],
        entries: [
          ...geoAttrs!.banks.slice(0, bankCount!).map((buffer, binding) => ({ binding, resource: { buffer } })),
          { binding: 4, resource: { buffer: geoAttrs!.directories } },
          { binding: 5, resource: { buffer: geoAttrs!.transforms } },
          { binding: 6, resource: { buffer: geoAttrs!.sourceSnapshot } }
        ]
      });
      const alphaBatch=useAlpha?alphaSource!.batch:null;
      const alphaDirectResolve=alphaBatch!==null?this.groups.create(this.device,{layout:this.programs.alphaDirectResolveG0,entries:[{binding:0,resource:{buffer:set.hitWorkBuf}}]}):null;
      const alphaEntries=alphaBatch!==null?[
        {binding:0,resource:{buffer:alphaBatch.requests}},
        {binding:1,resource:{buffer:alphaBatch.state}},
        {binding:2,resource:{buffer:alphaBatch.args,size:16}}
      ]:[];
      const alphaRead=alphaBatch!==null?this.groups.create(this.device,{layout:this.programs.alphaReadG1,entries:alphaEntries}):null;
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
      for (let c = 0; c < numChunks; c++) {
        if (c === 1) {
          cwbvhPass.end();
          cwbvhPass = beginNativeComputePass(encoder, 396, { label: "Refl/HitLightOverflow" });
        }
        const dynOff = c * set.capacity.chunkUniformStride;
        const off64 = REFL_CHUNK64_ARGS_OFFSET + c * 16;
        const off32 = REFL_CHUNK32_ARGS_OFFSET + c * 16;

        cwbvhPass.setPipeline(cwbvhPipe!);
        cwbvhPass.setBindGroup(0, cwbvhG0, [dynOff]);
        cwbvhPass.setBindGroup(1, cwbvhG1!);
        cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);

        if (c === 0) {
          cwbvhPass.end();
          cwbvhPass = beginNativeComputePass(encoder, 393, { label: "Refl/HitLight" });
        }
        if(useAlpha && alphaWorldGather!==null && alphaWorldResolve!==null && alphaWorldRead!==null){
          const batch=alphaSource!.batch;batch.reset(pending.command!,cwbvhPass);
          cwbvhPass.setPipeline(this.programs.pipelines.gatherWorldAlpha!);cwbvhPass.setBindGroup(0,alphaWorldGather,[dynOff]);
          cwbvhPass.dispatchWorkgroupsIndirect(set.args,off64);
          if(batch.encode(pending.command!,cwbvhPass,shadowQuery!,alphaSource!.coverage.materials,alphaSource!.feedback)){
            cwbvhPass.setPipeline(this.programs.pipelines.resolveWorldAlpha!);cwbvhPass.setBindGroup(0,alphaWorldResolve);cwbvhPass.setBindGroup(1,alphaWorldRead);
            cwbvhPass.dispatchWorkgroupsIndirect(batch.args,0);
          }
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
          off64
        );

        cwbvhPass.setPipeline(directEvalPipe!);
        cwbvhPass.setBindGroup(0, directEvalG0, [dynOff]);
        cwbvhPass.setBindGroup(1, directEvalG1);
        cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);

        if(denseSun&&denseWriteGroup&&denseReadGroup){
          // Both lists are in the pre-mirror tail of the existing HitWork.
          // Indirect args are read-only in the two trace entry points.
          const denseOff=reflectionMirrorArgsOffset(c)*2;
          cwbvhPass.setPipeline(densePipes[0]!);cwbvhPass.setBindGroup(0,denseWriteGroup,[dynOff]);cwbvhPass.setBindGroup(1,cwbvhG1!);cwbvhPass.dispatchWorkgroupsIndirect(set.args,off64);
          cwbvhPass.setPipeline(densePipes[1]!);cwbvhPass.setBindGroup(0,denseReadGroup,[dynOff]);cwbvhPass.setBindGroup(1,cwbvhG1!);cwbvhPass.dispatchWorkgroupsIndirect(set.denseSunArgs,denseOff);
          cwbvhPass.setPipeline(densePipes[2]!);cwbvhPass.setBindGroup(0,denseWriteGroup,[dynOff]);cwbvhPass.setBindGroup(1,cwbvhG1!);cwbvhPass.dispatchWorkgroupsIndirect(set.args,off64);
          cwbvhPass.setPipeline(densePipes[3]!);cwbvhPass.setBindGroup(0,denseReadGroup,[dynOff]);cwbvhPass.setBindGroup(1,cwbvhG1!);cwbvhPass.dispatchWorkgroupsIndirect(set.denseSunArgs,denseOff+16);
        }
        if(useAlpha)alphaSource!.batch.reset(pending.command!,cwbvhPass);
        cwbvhPass.setPipeline(directShadowPipe!);
        cwbvhPass.setBindGroup(0, directShadowG0, [dynOff]);
        cwbvhPass.setBindGroup(1, cwbvhG1!);
        cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);
        if(useAlpha&&alphaDirectResolve!==null&&alphaRead!==null){
          const batch=alphaSource!.batch;
          if(batch.encode(pending.command!,cwbvhPass,shadowQuery!,alphaSource!.coverage.materials,alphaSource!.feedback)){
            cwbvhPass.setPipeline(this.programs.pipelines.directShadowAlphaResolve!);cwbvhPass.setBindGroup(0,alphaDirectResolve);cwbvhPass.setBindGroup(1,alphaRead);
            cwbvhPass.dispatchWorkgroupsIndirect(batch.args,0);
          }
        }

        if(mirrorAlphaPlan!==null && (!splitMirror||mirrorTailAlphaPlan!==null))mirrorAlphaPlan.encode(cwbvhPass,mirrorBounceG0,[dynOff],
          {buffer:set.l23Args,offset:reflectionMirrorArgsOffset(c)});
        else if (mirrorBouncePipe !== null) {
          cwbvhPass.setPipeline(mirrorBouncePipe);
          cwbvhPass.setBindGroup(0, mirrorBounceG0, [dynOff]);
          cwbvhPass.setBindGroup(1, cwbvhG1!);
          cwbvhPass.dispatchWorkgroupsIndirect(set.l23Args, reflectionMirrorArgsOffset(c));
        }

        if(splitMirror&&mirrorContinuationG0!==null){
          if(mirrorAlphaPlan!==null&&mirrorTailAlphaPlan!==null)mirrorTailAlphaPlan.encode(cwbvhPass,mirrorContinuationG0,[dynOff],{buffer:set.mirrorContinuationArgs,offset:reflectionMirrorArgsOffset(c)});
          else if(mirrorContinuationPipe!==null){
            cwbvhPass.setPipeline(mirrorContinuationPipe);cwbvhPass.setBindGroup(0,mirrorContinuationG0,[dynOff]);cwbvhPass.setBindGroup(1,cwbvhG1!);cwbvhPass.dispatchWorkgroupsIndirect(set.mirrorContinuationArgs,reflectionMirrorArgsOffset(c));
          }
        }
        if (c === 0) {
          cwbvhPass.end();
          cwbvhPass = beginNativeComputePass(encoder, 392, { label: "Refl/ShadeWorld" });
        }
        cwbvhPass.setPipeline(shadeCwbvhPipe!);
        cwbvhPass.setBindGroup(0, shadeCwbvhG0, [dynOff]);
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
    encodeTraceAndWorld(set.capacity.ordinaryChunks);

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
          { binding: 8, resource: { buffer: set.statistics[write] } },
          { binding:9, resource:{buffer:set.secondaryBase} }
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
          { binding: 8, resource: { buffer: set.statistics[write] } },
          { binding:9, resource:{buffer:set.secondaryBase} }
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
      encodeTraceAndWorld(reflectionContinuationChunkCount(set.capacity, batchIndex));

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
      opticalCore8Required: this.device.limits.maxStorageBuffersPerShaderStage >= 15,
      opticalSurfaceCacheRequired: expectSurfaceCache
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
    if (this.pending) {
      throw new Error("Hybrid Reflections release requires a frame boundary");
    }
    this.retire(this.active, this.lastFence);
    this.active = null;
    this.invalid = true;
    this.submittedPhase = 0;
    this.historyKey = "";
    this.historyWorldQuery=null;
    this.historyWorldEpochs="";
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
      void fence.then(release, release);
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
      this.releaseResource(this.dummyReflectionLobes);
      this.releaseResource(this.dummyPrevDepth);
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
