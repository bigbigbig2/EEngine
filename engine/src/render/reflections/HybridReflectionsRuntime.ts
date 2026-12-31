import { GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES } from "../../shaders/gi/gi_surface_direct_abi.js";
import { core8WindLayout } from "../lighting/Core8GeometryProfile.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { SSSR_LOBE_BYTES, SSSR_LOBE_FORMAT, SSSR_LOBE_F90_FORMAT } from "../../shaders/reflections/refl_surface_lobes.js";
import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import type { SecondaryReceiverBound, PrimaryReflectionReceiverBound } from "./SecondaryReceiverBound.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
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
import {
  reflBinScatterWgsl,
  reflClassifyBinHistWgsl,
  reflCompactWorldMiss64BinWgsl,
  reflPrefix64Wgsl,
  reflPrepareSecondaryBatchWgsl,
  reflPlanSecondaryBatchesWgsl,
  reflPrepareWorldArgsWgsl,
  reflTraceHizGeomWgsl,
  reflWorldTraceCore8Wgsl,
  reflWorldShadeCore8Wgsl
} from "../../shaders/reflections/refl_intersect.js";
import {
  reflAtrousWgsl,
  reflSecondaryAtrousWgsl,
  SSSR_TEMPORAL_WGSL
} from "../../shaders/reflections/refl_temporal.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { FogFrame } from "../environment/FogView.js";
import type { GiLightGrid } from "../gi/GiLightGrid.js";
import type { GiSceneMaterials } from "../gi/GiSceneMaterials.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
interface LegacySharcSurfaceCacheRef {
  readonly lookupResources: {
    readonly keys: GPUBuffer;
    readonly life: GPUBuffer;
    readonly geometry: GPUBuffer;
    readonly material: GPUBuffer;
    readonly indirect: GPUBuffer;
    readonly local: GPUBuffer;
    readonly sun: GPUBuffer;
    readonly worldUniform: GPUBuffer;
  };
}
import { loadSssrNoiseTables } from "./SssrNoiseData.js";
import {
  planSssrCapacity,
  reflectionDiagnosticBits,
  reflectionContinuationChunkCount,reflectionChunkCount,reflectionSharedChunkSize,
  REFL_COMPACT_ARGS_OFFSET,
  REFL_CWBVH_ARGS_OFFSET,
  REFL_RAY_ENTRY_BYTES,
  REFL_MEDIUM_PENDING_OFFSET,
  REFL_SHARED_TAIL_DEBT_OFFSET,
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
  readonly secondaryExact?: boolean;
  readonly secondaryExtended?: boolean;
  readonly sharedTransport?: boolean;
  /** Private same-frame receiver certificate supplied by the actual View owner. */
  readonly secondaryReceiverBound?: (capacity: SssrCapacity) => SecondaryReceiverBound;
  readonly primaryReceiverBound?: (capacity: SssrCapacity, maxAlpha: number) => PrimaryReflectionReceiverBound;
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
  /** Previous committed frame linear HDR (Rec.2020 * previousExposure) for crisp on-screen Hi-Z hit shading. */
  readonly previousHdr?: GPUTexture;
  /** Shared FrameProgram `nearest-depth` (`rg32float`, logical mips 1..6, half extent). */
  readonly nearestDepth: GPUTexture;
  readonly atmosphere?: PhysicalEnvironmentView | null;
  readonly environmentSpecular?: GPUTextureView | null;
  readonly fog?: FogFrame | null;
  readonly gi?: {
    readonly octFiltered: GPUTexture;
    readonly probeGeometry: GPUBuffer;
    readonly worldFallback?: {
      readonly surfaceCache: LegacySharcSurfaceCacheRef;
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
  readonly sceneStaticKey?: string;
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

type OpticalProfile = "none" | "air" | "cloud" | "cloud-analytic" | "cloud-rgb" | "cloud-incident";
type Stage =
  | "classify"
  | "prefix64"
  | "prepareSecondaryBatch"
  | "planSecondaryBatches"
  | "scatter"
  | "traceHizNone"
  | "prepareWorldArgs"
  | "prepareDirectWorldArgs"
  | "compact64Bin"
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
  readonly rrPrimaryArgs:GPUBuffer|null;
  readonly rrPending:GPUBuffer|null;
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
  readonly historyWorldQuery: GiSceneQuery | null;
  readonly historyWorldEpochs: string;
  readonly sceneStaticKey: string | undefined;
  readonly staticFrames: number;
  readonly maxAlpha: number;
  readonly strength: number;
  readonly frameTag: number;
  readonly prevFrameTag: number;
  readonly revertAtrousClearcoat: boolean;
  readonly traceDiagnosticBits: number;
  readonly compositeDiagnosticBits: number;
  screenCurrentReady?: boolean;
  screenCandidateReady?: boolean;
  plannedPrimaryServiceChunks?: number;
  sharedChunkSize?: number;
  sharedChunkCap?: number;
  encoded: boolean;
  attached: boolean;
  outRadiance?: GPUTexture;
  secondaryBound?: SecondaryReceiverBound;
  encodedSecondaryContinuations?: number;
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
  readonly worldTraceG0Layout: GPUBindGroupLayout;
  readonly worldShadeG0Layout: GPUBindGroupLayout;
  readonly sharcReadLayout: GPUBindGroupLayout;
  readonly shadeG2Layouts: Readonly<Record<OpticalProfile, GPUBindGroupLayout>>;
  readonly shadeG3Layout: GPUBindGroupLayout;
  readonly shadeG3FogLayout: GPUBindGroupLayout;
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

function traceHizStageFor(_profile:OpticalProfile):Stage{return "traceHizNone";}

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

export class HybridReflectionsRuntime {
  private readonly groups = new GpuBindGroupCache(192);
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly memory: Required<SssrMemorySettings>;
  private readonly noiseTables: GPUBuffer;
  private readonly dummyDiagnostic: GPUBuffer;
  private readonly dummySeedView: GPUBuffer;
  private readonly dummyInstanceRevs: GPUBuffer;
  private readonly dummySourceInstances: GPUBuffer;
  private readonly dummyAuthoredEnv: GPUTexture;
  private readonly dummyAuthoredEnvView: GPUTextureView;
  private readonly dummyRt0: GPUTexture;
  private readonly dummyPrevHdr: GPUTexture;
  private readonly dummyReflectionLobes: GPUTexture;
  private readonly dummyCloudParams: GPUBuffer;
  private readonly dummyCloudBsm: GPUTexture;
  private readonly dummyCloudBsmView: GPUTextureView;
  private readonly dummyLightGridUniform: GPUBuffer;
  private readonly dummyLightRecords: GPUBuffer;
  private readonly dummyLightGridData: GPUBuffer;
  private readonly linearSampler: GPUSampler;
  private readonly emptyBindGroup: GPUBindGroup;
  private readonly programs: HybridReflectionsPrograms;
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
  public gateEmptyAlphaWaves = true;
  private alphaWaveGateReceipt: Readonly<{
    tag: number;
    gbufFrameIndex: number;
    requested: boolean;
    eligible: boolean;
    used: boolean;
    chunks: number;
    sourceResetDirect: number;
    sourceResetGated: number;
    coreResetDirect: number;
    coreResetGated: number;
    replayAdvanceDirect: number;
    replayAdvanceGated: number;
  }> | null = null;
  get lastAlphaWaveGateReceipt() {
    return this.alphaWaveGateReceipt;
  }
  get lastSharedTransportReceipt() {
    return null;
  }
  get lastOpticalPendingBuffer() {
    const pending = this.pending;
    if (pending?.encoded) {
      return { buffer: pending.set.counts, byteOffset: REFL_MEDIUM_PENDING_OFFSET, tag: pending.frameTag };
    }
    if (!pending && this.active && this.lastAlphaWaveGateReceipt?.tag === this.lastCommittedTag && this.lastCommittedTag !== 0) {
      return { buffer: this.active.counts, byteOffset: REFL_MEDIUM_PENDING_OFFSET, tag: this.lastCommittedTag };
    }
    return null;
  }
  get lastMediumPendingBuffer() {
    return this.lastOpticalPendingBuffer;
  }
  get lastSharedTailDebtBuffer() {
    const p = this.lastOpticalPendingBuffer;
    return p ? { ...p, byteOffset: REFL_SHARED_TAIL_DEBT_OFFSET } : null;
  }
  get lastSharedRetainedCounters() {
    const p = this.lastOpticalPendingBuffer;
    return p ? { ...p, byteOffset: REFL_SHARED_TAIL_DEBT_OFFSET + 4, byteSize: 8 } : null;
  }
  private readIndex: 0 | 1 = 0;
  private lastMaxAlpha = 0.25;
  private lastStrength = 0;
  private submittedPhase = 0;
  private lastCommittedTag = 0;
  private lastSecondaryReceiverReceipt: Readonly<{
    tag: number;
    phase: number;
    gbufFrameIndex: number;
    bound: SecondaryReceiverBound | null;
    encodedContinuations: number;
    oldMax: number;
  }> | null = null;
  private historyKey = "";
  private historyWorldQuery: GiSceneQuery | null = null;
  private historyWorldEpochs = "";
  private lastSceneStaticKey: string | undefined = undefined;
  private staticFrames = 0;
  private invalid = true;
  private lastFence: Promise<void> | null = null;
  private retiredBytes = 0;
  private retiredGpuBytes = 0;
  private readonly retiringFences = new Set<Promise<void>>();
  private globalsAlive = true;
  private destroyed = false;
  private lost = false;
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly dummySharcUniform: GPUBuffer;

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
    this.dummyAuthoredEnv = device.createTexture({ label: "Refl/dummy authored env", size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    this.track(this.dummyAuthoredEnv, "texture", 8);
    this.dummyAuthoredEnvView = this.dummyAuthoredEnv.createView();
    this.dummyRt0 = device.createTexture({ label: "Refl/dummy RT0", size: [1, 1], format: OPAQUE_DEFERRED_RT0_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING });
    this.track(this.dummyRt0, "texture", 4);
    this.dummyPrevHdr = device.createTexture({ label: "Refl/dummy prev HDR", size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    this.track(this.dummyPrevHdr, "texture", 8);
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
    this.dummySharcUniform = device.createBuffer({ label: "Refl/dummy sharc world", size: GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM });
    this.track(this.dummySharcUniform, "buffer", GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES);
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
          sampled(9, "unfilterable-float"),
          sampled(10, "unfilterable-float"),
          sampled(11, "depth"),
          storage(12, false),
          storage(13, false)
        ]
      });
      const traceHizG3Layout = device.createBindGroupLayout({
        label: "Refl/traceHiz g3",
        entries: [storage(0, true), storage(1, true), storage(2, true), storage(3, true)]
      });
      const prepareWorldG0Layout = device.createBindGroupLayout({
        label: "Refl/prepareWorldArgs g0",
        entries: [uniform(0), storage(1, true), storage(2, true), storage(3, true)]
      });
      const compact64G0Layout = device.createBindGroupLayout({
        label: "Refl/compact64Bin g0",
        entries: [uniform(0), uniform(1), storage(2, false), storage(3, true), storage(4, true)]
      });
      const worldTraceG0Layout = device.createBindGroupLayout({
        label: "Refl/worldTraceCore8 g0",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          sampled(3, "unfilterable-float"),
          sampled(4, "uint"),
          sampled(5, "depth"),
          sampled(6, "uint"),
          storage(7, false),
          storage(8, false),
          storage(9, true)
        ]
      });
      const worldShadeG0Layout = device.createBindGroupLayout({
        label: "Refl/worldShadeCore8 g0",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          storage(3, false),
          sampled(4, "unfilterable-float"),
          sampled(5, "uint"),
          sampled(6, "depth"),
          sampled(7, "uint"),
          storage(8, true),
          storage(9, true),
          storage(10, false)
        ]
      });
      const sharcReadLayout = device.createBindGroupLayout({
        label: "Refl/sharc read-only",
        entries: [
          storage(0, false),
          storage(1, false),
          storage(2, false),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          uniform(6)
        ]
      });
      const shadeG2BaseEntries:GPUBindGroupLayoutEntry[]=[sampled(2,"float")];
      const shadeG2AirEntries: GPUBindGroupLayoutEntry[] = [
        ...shadeG2BaseEntries,
        uniform(3),
        sampled(4, "float"),
        sampled(5, "float"),
        sampled(6, "float", "3d"),
        { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ];
      const shadeG2CloudAnalyticEntries: GPUBindGroupLayoutEntry[] = [
        ...shadeG2AirEntries,
        uniform(9),
        sampled(11, "float")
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
        "cloud-analytic": device.createBindGroupLayout({
          label: "Refl/shade g2 analytic fog",
          entries: shadeG2CloudAnalyticEntries
        }),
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
        worldTraceG0Layout,
        worldShadeG0Layout,
        sharcReadLayout,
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
        runtime.prepareOpticalProfile(opticalProfile,{secondaryExact:true,sharedTransport:true}),
        runtime.initializationFence
      ]);
      return runtime;
    } catch (error) {
      runtime.destroy();
      throw error;
    }
  }

  private readonly traceHizPipes = new Map<string, GPUComputePipeline>();
  private readonly traceHizPending = new Map<string, Promise<GPUComputePipeline>>();
  private readonly worldTraceCore8Pipes = new Map<
    string,
    { readonly pipeline: GPUComputePipeline; readonly g1Layout: GPUBindGroupLayout }
  >();
  private readonly worldTraceCore8Pending = new Map<
    string,
    Promise<{ readonly pipeline: GPUComputePipeline; readonly g1Layout: GPUBindGroupLayout }>
  >();
  private readonly worldShadeCore8Pipes = new Map<
    string,
    { readonly pipeline: GPUComputePipeline; readonly g1Layout: GPUBindGroupLayout }
  >();
  private readonly worldShadeCore8Pending = new Map<
    string,
    Promise<{ readonly pipeline: GPUComputePipeline; readonly g1Layout: GPUBindGroupLayout }>
  >();

  private prepareTraceHiz(profile: OpticalProfile, hasSharc: boolean): Promise<GPUComputePipeline> {
    const key = `${profile}/${Number(hasSharc)}`;
    const ready = this.traceHizPipes.get(key);
    if (ready) {
      return Promise.resolve(ready);
    }
    let pending = this.traceHizPending.get(key);
    if (pending) {
      return pending;
    }
    const air = profile !== "none";
    const fog = profile.startsWith("cloud");
    const label = `HybridRefl/TraceHiz/${key}`;
    const code = reflTraceHizGeomWgsl(
      air,
      fog,
      profile === "cloud-rgb",
      profile === "cloud-incident",
      hasSharc,
      profile === "cloud-analytic"
    );
    const layout = this.device.createPipelineLayout({
      label,
      bindGroupLayouts: [
        this.programs.traceHizG0Layout,
        hasSharc ? this.programs.sharcReadLayout : this.programs.emptyLayout,
        this.programs.shadeG2Layouts[profile],
        this.programs.traceHizG3Layout
      ]
    });
    pending = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label,
            layout,
            compute: { module: this.device.createShaderModule({ label, code }), entryPoint: "main" }
          }),
        label,
        PipelineCompilationPriority.Normal
      )
      .then((pipeline) => {
        this.traceHizPipes.set(key, pipeline);
        return pipeline;
      });
    this.traceHizPending.set(key, pending);
    void pending.catch(() => {
      if (this.traceHizPending.get(key) === pending) {
        this.traceHizPending.delete(key);
      }
    });
    return pending;
  }

  private prepareWorldTraceCore8(
    withWpo = false,
    partial = false
  ): Promise<{ readonly pipeline: GPUComputePipeline; readonly g1Layout: GPUBindGroupLayout }> {
    const key = `${Number(withWpo)}/${Number(partial)}`;
    const ready = this.worldTraceCore8Pipes.get(key);
    if (ready) {
      return Promise.resolve(ready);
    }
    let pending = this.worldTraceCore8Pending.get(key);
    if (pending) {
      return pending;
    }
    const label = `HybridRefl/WorldTraceCore8/${key}`;
    const g1Layout = this.device.createBindGroupLayout({
      label: `${label}/g1`,
      entries: [
        storage(0, false),
        partial ? storage(1, true) : storage(1, false),
        storage(2, false),
        storage(3, false),
        uniform(4),
        ...core8WindLayout(withWpo)
      ]
    });
    const code = reflWorldTraceCore8Wgsl(withWpo, partial);
    const layout = this.device.createPipelineLayout({
      label,
      bindGroupLayouts: [this.programs.worldTraceG0Layout, g1Layout]
    });
    pending = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label,
            layout,
            compute: { module: this.device.createShaderModule({ label, code }), entryPoint: "main" }
          }),
        label,
        PipelineCompilationPriority.Normal
      )
      .then((pipeline) => {
        const entry = { pipeline, g1Layout };
        this.worldTraceCore8Pipes.set(key, entry);
        return entry;
      });
    this.worldTraceCore8Pending.set(key, pending);
    void pending.catch(() => {
      if (this.worldTraceCore8Pending.get(key) === pending) {
        this.worldTraceCore8Pending.delete(key);
      }
    });
    return pending;
  }

  private prepareWorldShadeCore8(
    profile: OpticalProfile,
    hasSharc: boolean,
    withWpo = false
  ): Promise<{ readonly pipeline: GPUComputePipeline; readonly g1Layout: GPUBindGroupLayout }> {
    const key = `${profile}/${Number(hasSharc)}/${Number(withWpo)}`;
    const ready = this.worldShadeCore8Pipes.get(key);
    if (ready) {
      return Promise.resolve(ready);
    }
    let pending = this.worldShadeCore8Pending.get(key);
    if (pending) {
      return pending;
    }
    const air = profile !== "none";
    const fog = profile.startsWith("cloud");
    const label = `HybridRefl/WorldShadeCore8/${key}`;
    const g1Layout = this.device.createBindGroupLayout({
      label: `${label}/g1`,
      entries: [storage(0, false), storage(1, false), uniform(2), ...core8WindLayout(withWpo)]
    });
    const code = reflWorldShadeCore8Wgsl(
      air,
      fog,
      profile === "cloud-rgb",
      profile === "cloud-incident",
      hasSharc,
      profile === "cloud-analytic"
    );
    const layout = this.device.createPipelineLayout({
      label,
      bindGroupLayouts: [
        this.programs.worldShadeG0Layout,
        g1Layout,
        this.programs.shadeG2Layouts[profile],
        hasSharc ? this.programs.sharcReadLayout : this.programs.emptyLayout
      ]
    });
    pending = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label,
            layout,
            compute: { module: this.device.createShaderModule({ label, code }), entryPoint: "main" }
          }),
        label,
        PipelineCompilationPriority.Normal
      )
      .then((pipeline) => {
        const entry = { pipeline, g1Layout };
        this.worldShadeCore8Pipes.set(key, entry);
        return entry;
      });
    this.worldShadeCore8Pending.set(key, pending);
    void pending.catch(() => {
      if (this.worldShadeCore8Pending.get(key) === pending) {
        this.worldShadeCore8Pending.delete(key);
      }
    });
    return pending;
  }

  private prepareWorldCore8(
    profile: OpticalProfile,
    hasSharc: boolean,
    withWpo = false,
    partial = false
  ): Promise<void> {
    return Promise.all([
      this.prepareWorldTraceCore8(withWpo, partial),
      this.prepareWorldShadeCore8(profile, hasSharc, withWpo)
    ]).then(() => undefined);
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
          code = reflTraceHizGeomWgsl(false, false, false, false, false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              this.programs.traceHizG0Layout,
              this.programs.emptyLayout,
              this.programs.shadeG2Layouts.none,
              this.programs.traceHizG3Layout
            ]
          });
          break;
        case "prepareWorldArgs":
        case "prepareDirectWorldArgs":
          code = reflPrepareWorldArgsWgsl(stage==="prepareDirectWorldArgs");
          layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.programs.prepareWorldG0Layout] });
          break;
        case "compact64Bin":
          code = reflCompactWorldMiss64BinWgsl();
          layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.programs.compact64G0Layout] });
          break;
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
      readonly pureAnalyticHeight?: boolean;
    }>
  ): Promise<void> {
    if (profile === "cloud" && options?.directionalIncident) {
      profile = "cloud-incident";
    } else if (profile === "cloud" && options?.rgbExtinction) {
      profile = "cloud-rgb";
    } else if (profile === "cloud" && options?.pureAnalyticHeight) {
      profile = "cloud-analytic";
    }
    const hasCoat=options?.hasCoat??true;
    const prepKey=profile+"/"+Number(hasCoat);
    let pending = this.opticalPreparation.get(prepKey);
    if (!pending) {
      // Prepare strictly the stages actually consumed by the active scene configuration (R1.02):
      // - match active geometry bank count (`resolveAttrs{bankCount}`)
      // - omit clearcoat `secAtrous*` when no clearcoat material exists
      // - omit non-cache `shadeCwbvh(false)` when GI SurfaceCache is active
      // - never speculatively compile SDF fallback on CWBVH-8 devices.
      const hasSharc = (options?.hasSurfaceCache ?? true) && this.device.limits.maxStorageBuffersPerShaderStage >= 15;
      const requiredStages: Stage[] = [
        "classify",
        "prefix64",
        "prepareSecondaryBatch",
        "planSecondaryBatches",
        "scatter",
        "prepareWorldArgs",
        "prepareDirectWorldArgs",
        "compact64Bin",
        "denoise",
        "atrous1",
        "atrous2",
        "atrous3"
      ];
      const backgroundStages: Stage[] = hasCoat ? ["secAtrous1", "secAtrous2", "secAtrous3"] : [];
      pending = Promise.all([
        this.prepareTraceHiz(profile, hasSharc),
        this.prepareWorldCore8(profile, hasSharc, options?.withWpo === true, options?.partial === true),
        ...requiredStages.map((stage) => this.compileStage(stage, PipelineCompilationPriority.Normal))
      ]).then(() => undefined);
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

  private reservedSharedSize = REFL_HITLIGHT_CHUNK_SIZE;
  cancelHeldViewReservation(): number {
    return 0;
  }

  get reservedReflectionChunkSize(): number {
    return this.reservedSharedSize;
  }

  private extentAdmissionReceipt: Readonly<Record<string, unknown>> | null = null;
  get lastExtentAdmissionReceipt() {
    return this.extentAdmissionReceipt;
  }

  prepare(input: HybridReflectionsFrameInput): boolean {
    this.assertLive();
    this.extentAdmissionReceipt = null;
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
      settings.reflectionResolution,
      false,
      Boolean(input.secondaryExact),
      Boolean(input.secondaryExtended),
      Boolean(input.sharedTransport)
    );
    this.validateInputs(input, capacity);
    const debugBytes =
      (input.diagnostic ? 4 * capacity.workPixels : 0) +
      (input.capture ? 8 * capacity.workPixels : 0);
    const revertAtrousClearcoat = captureAmortizationOff("revert.m4-atrous-clearcoat");
    const rawMaxAlpha = screenSpaceReflectionsMaxAlpha(settings);
    const lumenGiHandoffAlpha = Math.fround(0.30 * 0.30);
    const hasGiOctField =
      input.gi != null &&
      input.diagnostic === undefined &&
      input.capture === undefined;
    const maxAlpha = hasGiOctField
      ? Math.min(rawMaxAlpha, lumenGiHandoffAlpha)
      : rawMaxAlpha;
    const historyKey = `${screenSpaceReflectionsHistoryKey(settings)}|ma:${maxAlpha}|coat:${Number(input.allowCoat)}|tm:${capacity.traceMode}`;
    let set = this.active;
    if (
      !set ||
      set.capacity.width !== input.width ||
      set.capacity.height !== input.height ||
      set.capacity.rate !== capacity.rate ||
      set.capacity.traceMode !== capacity.traceMode ||
      set.capacity.secondaryExact !== capacity.secondaryExact ||
      set.capacity.secondaryExtended !== capacity.secondaryExtended ||
      set.capacity.sharedTransport !== capacity.sharedTransport ||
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
    const historyWorldQuery = input.worldQuery?.shadowQuery ?? input.gi?.worldFallback?.shadowQuery ?? null;
    const historyWorldEpochs = historyWorldQuery
      ? `${historyWorldQuery.addressEpoch}|${historyWorldQuery.shadowOpticsEpoch}|${historyWorldQuery.shadowOmmEpoch}`
      : "";
    const historyValid =
      set === this.active &&
      !this.invalid &&
      !input.reset &&
      historyKey === this.historyKey &&
      historyWorldQuery === this.historyWorldQuery &&
      historyWorldEpochs === this.historyWorldEpochs;
    const frameTag = ((this.submittedPhase % 4095) + 1) >>> 0;
    const prevFrameTag = historyValid ? this.lastCommittedTag : 0;
    let cameraStatic = historyValid;
    if (cameraStatic) {
      for (let i = 0; i < 16; i++) {
        if (Math.abs((this.previousView[i] ?? 0) - (input.camera.view[i] ?? 0)) > 1e-5) {
          cameraStatic = false;
          break;
        }
      }
    }
    const staticFrames =
      cameraStatic &&
      input.sceneStaticKey !== undefined &&
      input.sceneStaticKey === this.lastSceneStaticKey &&
      input.diagnostic === undefined &&
      input.capture === undefined
        ? Math.min(this.staticFrames + 1, 1024)
        : 0;
    const pending: PendingFrame = {
      input,
      set,
      write: this.readIndex === 0 ? 1 : 0,
      historyValid,
      historyKey,
      historyWorldQuery,
      historyWorldEpochs,
      sceneStaticKey: input.sceneStaticKey,
      staticFrames,
      maxAlpha,
      strength: settings.strength,
      frameTag,
      prevFrameTag,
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
    const staticHoldEnabled =
      historyValid &&
      pending.staticFrames >= 4 &&
      input.diagnostic === undefined &&
      input.capture === undefined;
    const hasReflectionLobesTex =
      input.gbufReflectionLobes !== null && input.gbufReflectionLobes.width > 1;
    const stateFlags = ((staticHoldEnabled ? 1 : 0) | (hasReflectionLobesTex ? 2 : 0)) >>> 0;
    uints.set(
      [this.submittedPhase, stateFlags, Number(historyValid), diagCode],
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
        (revert64Bin ? 512 : 0) |
        (captureAmortizationOff("revert.r4-hit-visibility-reuse") ? 1024 : 0) |
        (set.capacity.secondaryExact?2048:0) |
        ((chunkFactorMinus1&15)<<12) | (((chunkFactorMinus1>>>4)&7)<<29) |
        ((pending.frameTag & 0xfff) << 16) |
        (pending.screenCurrentReady ? 1 << 28 : 0)) >>> 0;
    const packedRateAndMode =
      ((set.capacity.rate & 0xf) |
        ((set.capacity.traceMode & 3) << 4) |
        ((write & 1) << 6) |
        pending.traceDiagnosticBits |
        (pending.screenCandidateReady ? 1 << 17 : 0) |
        (pending.plannedPrimaryServiceChunks === undefined
          ? 0
          : (1 << 29) | ((pending.plannedPrimaryServiceChunks & 2047) << 18))) >>> 0;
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
      input.camera.viewProjection,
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
      const hitWorkBytes = Math.max(capacity.rayQueueCapacity * 16, hlChunkCap * 32);
      const hitWorkBuf = makeBuf(
        "miss scratch / current compact first-hit receipt / A-Trous L2",
        hitWorkBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST | GPUBufferUsage.INDIRECT
      );
      const rrPrimaryArgs=makeBuf("shared actual primary count",32,GPUBufferUsage.STORAGE|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST);
      const rrPending=makeBuf("shared unresolved sentinel",16,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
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
        "current chunk gates / sparse glossy L2/L3 indirect args",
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
        rrPrimaryArgs,rrPending,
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
    const gateReceipt = {
      tag: pending.frameTag,
      gbufFrameIndex: input.gbufFrameIndex,
      requested: this.gateEmptyAlphaWaves,
      eligible: false,
      used: false,
      chunks: 0,
      sourceResetDirect: 0,
      sourceResetGated: 0,
      coreResetDirect: 0,
      coreResetGated: 0,
      replayAdvanceDirect: 0,
      replayAdvanceGated: 0
    };
    const reflectionLobes = this.view(input.gbufReflectionLobes ?? this.dummyReflectionLobes);
    if (input.diagnostic) {
      encoder.clearBuffer(input.diagnostic.buffer, 0, set.capacity.workPixels * 4);
    }
    const diagnostic = input.diagnostic?.buffer ?? this.dummyDiagnostic;
    const debug = { buffer: diagnostic, size: input.diagnostic ? set.capacity.workPixels * 4 : 4 };
    const revertSecondaryPlan = captureAmortizationOff("revert.r4-secondary-batch-plan");
    const bound = !revertSecondaryPlan && input.allowCoat ? input.secondaryReceiverBound?.(set.capacity) : undefined;
    const currentCoatBound =
      bound && bound.frameIndex === input.gbufFrameIndex && Number.isSafeInteger(bound.upper) && bound.upper >= 0 && bound.upper <= set.capacity.traceTiles
        ? bound
        : undefined;
    const coatTilesUpper = currentCoatBound?.upper ?? set.capacity.traceTiles;
    const needsSecondaryClear = input.allowCoat && coatTilesUpper > 0;
    encoder.clearBuffer(set.counts);
    const secHistoryLayout = set.capacity.secondaryLayout;
    if (needsSecondaryClear) {
      encoder.clearBuffer(
        set.secondaryBase,
        secHistoryLayout.historyOffsetWords * 4 + write * secHistoryLayout.historyBankWords * 4,
        secHistoryLayout.historyBankWords * 4
      );
      encoder.clearBuffer(
        set.secondaryBase,
        (secHistoryLayout.historyMetaOffsetWords + write * secHistoryLayout.historyMetaBankWords) * 4,
        secHistoryLayout.historyMetaBankWords * 4
      );
      encoder.clearBuffer(
        set.secondaryBase,
        (secHistoryLayout.historySourceOffsetWords + write * secHistoryLayout.historyMetaBankWords) * 4,
        secHistoryLayout.historyMetaBankWords * 4
      );
      encoder.clearBuffer(
        set.secondaryBase,
        secHistoryLayout.directionOffsetWords * 4,
        set.capacity.tracePixels * 4 * 2
      );
    } else {
      encoder.clearBuffer(
        set.secondaryBase,
        (secHistoryLayout.directionOffsetWords + set.capacity.tracePixels) * 4,
        set.capacity.tracePixels * 4
      );
    }
    encoder.clearBuffer(set.secondaryBase, secHistoryLayout.primaryTraceSourceOffsetWords * 4, set.capacity.tracePixels * 4);
    encoder.clearBuffer(set.statistics[write], secHistoryLayout.primaryMetaOffsetWords * 4, secHistoryLayout.primaryMetaBankWords * 4);

    const opticalProfile: OpticalProfile =
      input.atmosphere && input.fog != null
        ? input.fog.incidentBuffer
          ? "cloud-incident"
          : input.fog.rgbExtinction
            ? "cloud-rgb"
            : input.fog.pureAnalyticHeight
              ? "cloud-analytic"
              : "cloud"
        : input.atmosphere
          ? "air"
          : "none";
    const wf = input.gi?.worldFallback ?? null;
    const wq = input.worldQuery ?? null;
    const shadowQuery = wq?.shadowQuery ?? wf?.shadowQuery ?? null;
    const surfaceCache = wf?.surfaceCache ?? null;
    const canStorageSharc = this.device.limits.maxStorageBuffersPerShaderStage >= 15;
    const hasSharcData = surfaceCache !== null && canStorageSharc;
    const withWpo = shadowQuery?.hasWindGeometry === true;
    const partial = shadowQuery?.hasMissingSubtrees === true;
    const cwbvhReady = Boolean(
      shadowQuery !== null &&
        shadowQuery.shadowInlineReady &&
        (!withWpo || (shadowQuery.wpoAuxiliaryReady && pending.command !== undefined && shadowQuery.windBindings(pending.command) !== undefined))
    );

    const traceHizKey = `${opticalProfile}/${Number(hasSharcData)}`;
    if (!this.traceHizPipes.has(traceHizKey)) {
      void this.prepareTraceHiz(opticalProfile, hasSharcData).catch(() => undefined);
    }
    const worldTraceKey = `${Number(withWpo)}/${Number(partial)}`;
    const worldShadeKey = `${opticalProfile}/${Number(hasSharcData)}/${Number(withWpo)}`;
    if (cwbvhReady && (!this.worldTraceCore8Pipes.has(worldTraceKey) || !this.worldShadeCore8Pipes.has(worldShadeKey))) {
      void this.prepareWorldCore8(opticalProfile, hasSharcData, withWpo, partial).catch(() => undefined);
    }

    const classifyPipe = this.programs.pipelines.classify;
    const prefixPipe = this.programs.pipelines.prefix64;
    const prepareSecondaryPipe = this.programs.pipelines.prepareSecondaryBatch;
    const planSecondaryPipe = this.programs.pipelines.planSecondaryBatches;
    const scatterPipe = this.programs.pipelines.scatter;
    const traceHizPipe = this.traceHizPipes.get(traceHizKey) ?? this.traceHizPipes.get(`${opticalProfile}/0`);
    const traceHizUsesSharc = traceHizPipe !== undefined && traceHizPipe === this.traceHizPipes.get(`${opticalProfile}/1`);
    const worldTraceEntry = cwbvhReady ? this.worldTraceCore8Pipes.get(worldTraceKey) : undefined;
    const worldShadeEntry = cwbvhReady ? this.worldShadeCore8Pipes.get(worldShadeKey) : undefined;
    const prepareWorldPipe = this.programs.pipelines.prepareWorldArgs;
    const compact64Pipe = this.programs.pipelines.compact64Bin;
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
      void this.prepareOpticalProfile(opticalProfile, {
        hasSurfaceCache: hasSharcData,
        hasCoat: input.allowCoat,
        withWpo,
        partial
      }).catch(() => undefined);
    }
    if (!classifyPipe || !prefixPipe || !prepareSecondaryPipe || !planSecondaryPipe || !scatterPipe || !prepareWorldPipe || !compact64Pipe || !denoisePipe) {
      throw new Error("Hybrid Reflections core pipeline was not prepared");
    }

    const worldTraceG1 =
      cwbvhReady && worldTraceEntry !== undefined && pending.command !== undefined
        ? shadowQuery!.encodeInlineCore8ShadowGroup(pending.command, worldTraceEntry.g1Layout, {
            smoothNormals: true
          })
        : null;
    const worldShadeG1 =
      cwbvhReady && worldShadeEntry !== undefined && pending.command !== undefined
        ? shadowQuery!.encodeInlineCore8ShadeGroup(pending.command, worldShadeEntry.g1Layout, {
            smoothNormals: true
          })
        : null;
    const worldCwbvhActive =
      worldTraceG1 !== null && worldShadeG1 !== null && worldTraceEntry !== undefined && worldShadeEntry !== undefined;
    const route = { cwbvh: worldCwbvhActive, sdf: false, flags: Number(worldCwbvhActive) << 1 };
    pending.screenCurrentReady = true;
    this.packFrame(pending, route.flags);
    recordNativeFact(encoder, "refl.currentScreenCurrentReady", 1);
    recordNativeFact(encoder, "refl.exactGeometryPending", Number(!route.cwbvh && shadowQuery !== null));

    const envMapView =
      wq?.authoredEnvironment ??
      wf?.authoredEnvironment ??
      (opticalProfile !== "none" && input.atmosphere && input.atmosphere.ibl?.hasDynamicSkyContent
        ? input.atmosphere.ibl.views.skyCloudField
        : this.dummyAuthoredEnvView);

    const shadeG2Entries: GPUBindGroupEntry[] = [{ binding: 2, resource: envMapView }];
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
      if (opticalProfile.startsWith("cloud") && input.fog) {
        shadeG2Entries.push(
          { binding: 9, resource: { buffer: input.fog.parametersBuffer } },
          ...(opticalProfile === "cloud-analytic" ? [] : [{ binding: 10, resource: input.fog.scatterView }]),
          { binding: 11, resource: input.atmosphere.luts.views.irradiance },
          ...(opticalProfile === "cloud-rgb" ? [{ binding: 12, resource: input.fog.scatterExtinctionView! }] : []),
          ...(opticalProfile === "cloud-incident" ? [{ binding: 13, resource: { buffer: input.fog.incidentBuffer! } }] : [])
        );
      }
    }
    const shadeG2 = this.groups.create(this.device, {
      layout: this.programs.shadeG2Layouts[opticalProfile],
      entries: shadeG2Entries
    });

    const sharcLookup = surfaceCache?.lookupResources ?? null;
    const sharcReadGroup =
      hasSharcData && sharcLookup !== null
        ? this.groups.create(this.device, {
            layout: this.programs.sharcReadLayout,
            entries: [
              { binding: 0, resource: { buffer: sharcLookup.keys } },
              { binding: 1, resource: { buffer: sharcLookup.life } },
              { binding: 2, resource: { buffer: sharcLookup.geometry } },
              { binding: 3, resource: { buffer: sharcLookup.indirect } },
              { binding: 4, resource: { buffer: sharcLookup.sun } },
              { binding: 5, resource: { buffer: sharcLookup.local } },
              { binding: 6, resource: { buffer: sharcLookup.worldUniform } }
            ]
          })
        : null;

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
    const secondaryPlanGroup =
      revertSecondaryPlan || !input.allowCoat || coatTilesUpper === 0 || set.secondaryBatchIndices === null
        ? null
        : this.groups.create(this.device, {
            layout: this.programs.planSecondaryBatchesG0Layout,
            entries: [
              { binding: 0, resource: { buffer: set.counts } },
              { binding: 1, resource: { buffer: set.secondaryBase } },
              { binding: 2, resource: { buffer: set.secondaryBatchIndices } }
            ]
          });
    const maxContinuations = Math.max(0, Math.ceil(coatTilesUpper / set.capacity.secondaryLayout.maxSecondaryTiles) - 1);
    pending.secondaryBound = currentCoatBound;
    pending.encodedSecondaryContinuations = input.allowCoat || revertSecondaryPlan ? maxContinuations : 0;
    const prepareSecondaryGroups = Array.from({ length: pending.encodedSecondaryContinuations }, (_, batchIndex) =>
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
    if (secondaryPlanGroup !== null) {
      classifyPass.setPipeline(planSecondaryPipe);
      classifyPass.setBindGroup(0, secondaryPlanGroup);
      classifyPass.dispatchWorkgroups(Math.ceil(set.capacity.secondaryContinuationCount / 64));
    }
    classifyPass.setPipeline(scatterPipe);
    classifyPass.setBindGroup(0, scatterG0);
    classifyPass.dispatchWorkgroupsIndirect(set.args, REFL_SCATTER_ARGS_OFFSET);
    classifyPass.end();

    const prevDepthTex =
      input.previousDepth &&
      input.previousDepth.width === input.width &&
      input.previousDepth.height === input.height
        ? input.previousDepth
        : input.depth;
    const prevHdrTex =
      input.previousHdr && input.previousDepth
        ? input.previousHdr
        : this.dummyPrevHdr;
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
        { binding: 9, resource: this.view(prevHdrTex) },
        { binding: 10, resource: this.view(input.gbufRt0 ?? this.dummyRt0) },
        { binding: 11, resource: this.view(prevDepthTex) },
        { binding: 12, resource: { buffer: set.rayAndMissBuf } },
        { binding: 13, resource: { buffer: input.previousExposure, size: 4 } }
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
    const worldTraceG0 = route.cwbvh
      ? this.groups.create(this.device, {
          layout: this.programs.worldTraceG0Layout,
          entries: [
            { binding: 0, resource: { buffer: set.uniform } },
            { binding: 1, resource: { buffer: set.args } },
            { binding: 2, resource: { buffer: set.rayAndMissBuf } },
            { binding: 3, resource: this.view(input.gbufRt1) },
            { binding: 4, resource: this.view(input.gbufRt2) },
            { binding: 5, resource: this.view(input.depth) },
            { binding: 6, resource: reflectionLobes },
            { binding: 7, resource: { buffer: set.rawAndAux } },
            { binding: 8, resource: { buffer: set.secondaryBase } },
            { binding: 9, resource: { buffer: set.hitWorkBuf } }
          ]
        })
      : null;
    const worldShadeG0 = route.cwbvh
      ? this.groups.create(this.device, {
          layout: this.programs.worldShadeG0Layout,
          entries: [
            { binding: 0, resource: { buffer: set.uniform } },
            { binding: 1, resource: { buffer: set.args } },
            { binding: 2, resource: { buffer: input.currentExposure, size: 4 } },
            { binding: 3, resource: { buffer: set.rayAndMissBuf } },
            { binding: 4, resource: this.view(input.gbufRt1) },
            { binding: 5, resource: this.view(input.gbufRt2) },
            { binding: 6, resource: this.view(input.depth) },
            { binding: 7, resource: reflectionLobes },
            { binding: 8, resource: { buffer: set.rawAndAux } },
            { binding: 9, resource: { buffer: set.secondaryBase } },
            { binding: 10, resource: { buffer: set.hitWorkBuf } }
          ]
        })
      : null;

    const encodeTraceAndWorld = (): void => {
      if (traceHizPipe !== undefined) {
        const traceHizPass = beginNativeComputePass(encoder, 184, { label: "Refl/TraceHiz" });
        traceHizPass.setPipeline(traceHizPipe);
        traceHizPass.setBindGroup(0, traceHizG0);
        traceHizPass.setBindGroup(1, traceHizUsesSharc && sharcReadGroup ? sharcReadGroup : this.emptyBindGroup);
        traceHizPass.setBindGroup(2, shadeG2);
        traceHizPass.setBindGroup(3, traceHizG3);
        traceHizPass.dispatchWorkgroupsIndirect(set.args, SSSR_TRACE_RAYS_ARGS_OFFSET);
        if (route.cwbvh) {
          traceHizPass.setPipeline(prepareWorldPipe);
          traceHizPass.setBindGroup(0, prepWorldG0);
          traceHizPass.dispatchWorkgroups(1);
          traceHizPass.setPipeline(compact64Pipe);
          traceHizPass.setBindGroup(0, compact64G0);
          traceHizPass.dispatchWorkgroupsIndirect(set.args, REFL_COMPACT_ARGS_OFFSET);
        }
        traceHizPass.end();

        if (
          route.cwbvh &&
          worldTraceEntry !== undefined &&
          worldShadeEntry !== undefined &&
          worldTraceG0 !== null &&
          worldShadeG0 !== null &&
          worldTraceG1 !== null &&
          worldShadeG1 !== null
        ) {
          const worldPass = beginNativeComputePass(encoder, 392, { label: "Refl/WorldTraceShadeCore8" });
          worldPass.setPipeline(worldTraceEntry.pipeline);
          worldPass.setBindGroup(0, worldTraceG0);
          worldPass.setBindGroup(1, worldTraceG1);
          worldPass.dispatchWorkgroupsIndirect(set.args, REFL_CWBVH_ARGS_OFFSET);
          worldPass.setPipeline(worldShadeEntry.pipeline);
          worldPass.setBindGroup(0, worldShadeG0);
          worldPass.setBindGroup(1, worldShadeG1);
          worldPass.setBindGroup(2, shadeG2);
          worldPass.setBindGroup(3, hasSharcData && sharcReadGroup ? sharcReadGroup : this.emptyBindGroup);
          worldPass.dispatchWorkgroupsIndirect(set.args, REFL_CWBVH_ARGS_OFFSET);
          worldPass.end();
        }
      }
    };
    encodeTraceAndWorld();
    // ── Pass Scope 4 (Scope 185): Refl/Denoise (Full-Res Temporal + R9 + Secondary Clearcoat Temporal) ──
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
      encoder.clearBuffer(set.counts, 16, 1040);
      encoder.clearBuffer(set.counts, 1572, 12);

      const secondaryPreparePass = beginNativeComputePass(encoder, 388, { label: "Refl/PrepareSecondaryBatch" });
      secondaryPreparePass.setPipeline(prepareSecondaryPipe!);
      secondaryPreparePass.setBindGroup(0, batchGroup);
      if (revertSecondaryPlan) {
        secondaryPreparePass.dispatchWorkgroups(set.capacity.secondaryLayout.maxSecondaryTiles, 1, 1);
      } else {
        secondaryPreparePass.dispatchWorkgroupsIndirect(
          set.secondaryBatchIndices!,
          batchIndex * set.capacity.chunkUniformStride + 4
        );
      }
      secondaryPreparePass.setPipeline(prefixPipe);
      secondaryPreparePass.setBindGroup(0, prefixG0);
      secondaryPreparePass.dispatchWorkgroups(1, 1, 1);
      secondaryPreparePass.setPipeline(scatterPipe);
      secondaryPreparePass.setBindGroup(0, scatterG0);
      secondaryPreparePass.dispatchWorkgroupsIndirect(set.args, REFL_SCATTER_ARGS_OFFSET);
      secondaryPreparePass.end();
      encodeTraceAndWorld();

      const secondaryDenoisePass = beginNativeComputePass(encoder, 185, { label: "Refl/SecondaryTemporalBatch" });
      secondaryDenoisePass.setPipeline(denoisePipe);
      secondaryDenoisePass.setBindGroup(0, denoiseG0);
      secondaryDenoisePass.setBindGroup(1, denoiseG1);
      secondaryDenoisePass.dispatchWorkgroupsIndirect(set.args, SSSR_SPARSE_DENOISE_ARGS_OFFSET);
      secondaryDenoisePass.end();

    }

    let secFiltered = false;
    if (
      input.allowCoat &&
      coatTilesUpper > 0 &&
      runAtrous &&
      !pending.revertAtrousClearcoat &&
      secAtrous1Pipe &&
      secAtrous2Pipe &&
      secAtrous3Pipe
    ) {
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
      opticalSurfaceCache: hasSharcData,
      opticalCore8Required: this.device.limits.maxStorageBuffersPerShaderStage >= 15,
      opticalSurfaceCacheRequired: false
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
    this.historyWorldQuery = pending.historyWorldQuery;
    this.historyWorldEpochs = pending.historyWorldEpochs;
    this.lastSceneStaticKey = pending.sceneStaticKey;
    this.staticFrames = pending.staticFrames;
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
    this.lastSceneStaticKey = undefined;
    this.staticFrames = 0;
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
    this.historyWorldQuery = null;
    this.historyWorldEpochs = "";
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
      this.releaseResource(this.dummyAuthoredEnv);
      this.releaseResource(this.dummyRt0);
      this.releaseResource(this.dummyPrevHdr);

      this.releaseResource(this.dummyReflectionLobes);
      this.releaseResource(this.dummyCloudParams);
      this.releaseResource(this.dummyCloudBsm);
      this.releaseResource(this.dummyLightGridUniform);
      this.releaseResource(this.dummyLightRecords);
      this.releaseResource(this.dummyLightGridData);
      this.releaseResource(this.dummySharcUniform);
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
