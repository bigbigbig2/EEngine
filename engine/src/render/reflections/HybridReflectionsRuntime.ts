import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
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
import { SPARSE_CLOSURE_POOL_META_BYTES } from "../../gpu/SparseTileClosurePoolAbi.js";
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
  reflCwbvhMirrorBounceWgsl,
  reflCwbvhResolveAttrsWgsl,
  reflPrefix64Wgsl,
  reflPrepareWorldArgsWgsl,
  reflPrepTexBatchesWgsl,
  reflScatterTexMatWgsl,
  reflShadeWorldCwbvhWgsl,
  reflShadeWorldSdfWgsl,
  reflTraceHizGeomWgsl,
  reflTraceShadeTailWgsl,
  reflTraceWorldCwbvh8Wgsl,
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
  REFL_CHUNK1_ARGS_OFFSET,
  REFL_CHUNK32_ARGS_OFFSET,
  REFL_CHUNK64_ARGS_OFFSET,
  REFL_COMPACT_ARGS_OFFSET,
  REFL_CWBVH_GEO_MAT_BYTES,
  REFL_FAST_CHUNK_SIZE,
  REFL_RAY_ENTRY_BYTES,
  REFL_TAIL_ARGS_OFFSET,
  reflectionMirrorArgsOffset,
  REFL_HITLIGHT_CHUNK_SIZE,
  REFL_HYB_HIT_BYTES,
  REFL_HYB_HIT_OFFSET,
  REFL_HYB_MAT_BYTES,
  REFL_HYB_MAT_SCRATCH_OFFSET,
  REFL_HYB_TEX_AUX_BYTES,
  REFL_HYB_TEX_AUX_OFFSET,
  REFL_HYB_TEX_COUNT_OFFSET,
  REFL_HYB_TEX_LIST_BYTES,
  REFL_HYB_TEX_LIST_OFFSET,
  REFL_L23_TEX_B1_SLOT,
  REFL_L23_TEX_B32_SLOT,
  REFL_L23_TEX_B64_SLOT,
  REFL_NOISE_COMPACT_BYTES,
  REFL_SCATTER_ARGS_OFFSET,
  REFL_SDF_ARGS_OFFSET,
  REFL_SEC_DENOISE_ARGS_OFFSET,
  REFL_TEX_MAX_BATCHES,
  REFL_TEX_MICRO_BATCH,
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
  readonly secPoolBank: 0 | 1;
  readonly maxAlpha: number;
  readonly strength: number;
  readonly allowCoat: boolean;
  readonly compositeDiagnosticBits: number;
  readonly frameTag?: number;
}

export interface HybridReflectionsFrameInput {
  readonly allowCoat: boolean;
  readonly width: number;
  readonly height: number;
  readonly gbufRt0?: GPUTexture;
  readonly gbufRt1: GPUTexture;
  readonly gbufRt2: GPUTexture;
  readonly gbufClosurePool: GPUBuffer;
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
      readonly shadowOpticsBuffer?: GPUBuffer | null;
      readonly allOpaqueConstantMaterials?: boolean;
      readonly physical: PhysicalEnvironmentView | null;
      readonly authoredEnvironment: GPUTextureView | null;
    } | null;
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
  | "scatter"
  | "traceHizNone"
  | "traceHizAir"
  | "traceHizAirFog"
  | "prepareWorldArgs"
  | "compact64Bin"
  | "traceCwbvh8"
  | "traceCwbvh8Hybrid"
  | "traceShadeTail"
  | "prepTexBatches"
  | "traceSdf"
  | "resolveAttrs1"
  | "resolveAttrs2"
  | "resolveAttrs3"
  | "resolveAttrs4"
  | "resolveHybridAttrs1"
  | "resolveHybridAttrs2"
  | "resolveHybridAttrs3"
  | "resolveHybridAttrs4"
  | "scatterTexMat"
  | "directEval"
  | "directEvalFast"
  | "directEvalHybrid"
  | "directShadowOpaque"
  | "directShadowOpaqueOmm"
  | "directShadowTrans"
  | "directShadowTransOmm"
  | "mirrorBounce"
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
  readonly fastChunkCap: number;
  readonly secondaryBase: GPUBuffer;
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
  secPoolBank?: 0 | 1;
  command?: GPUCommandContext;
}

interface HybridReflectionsPrograms {
  readonly classifyG0Layout: GPUBindGroupLayout;
  readonly classifyG1Layout: GPUBindGroupLayout;
  readonly prefixG0Layout: GPUBindGroupLayout;
  readonly scatterG0Layout: GPUBindGroupLayout;
  readonly traceHizG0Layout: GPUBindGroupLayout;
  readonly traceHizG3Layout: GPUBindGroupLayout;
  readonly prepareWorldG0Layout: GPUBindGroupLayout;
  readonly compact64G0Layout: GPUBindGroupLayout;
  readonly cwbvhG0Layout: GPUBindGroupLayout;
  readonly cwbvhG1Layout: GPUBindGroupLayout;
  readonly traceShadeTailG0Layout: GPUBindGroupLayout;
  readonly prepTexBatchesG0Layout: GPUBindGroupLayout;
  readonly resolveAttrsG0Layout: GPUBindGroupLayout;
  readonly resolveHybridAttrsG0Layout: GPUBindGroupLayout;
  readonly resolveAttrsG1Layouts: Readonly<Record<1 | 2 | 3 | 4, GPUBindGroupLayout>>;
  readonly scatterTexMatG0Layout: GPUBindGroupLayout;
  readonly directEvalG0Layout: GPUBindGroupLayout;
  readonly directEvalTexG0Layout: GPUBindGroupLayout;
  readonly directEvalG1Layout: GPUBindGroupLayout;
  readonly directShadowG0Layout: GPUBindGroupLayout;
  readonly mirrorBounceG0Layout: GPUBindGroupLayout;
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
  private readonly dummyPrevDepth: GPUTexture;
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
  private readIndex: 0 | 1 = 0;
  private lastMaxAlpha = 0.25;
  private lastStrength = 0;
  private submittedPhase = 0;
  private lastCommittedTag = 0;
  private historyKey = "";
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
          storage(3, false),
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
      const scatterG0Layout = device.createBindGroupLayout({
        label: "Refl/scatter g0",
        entries: [
          uniform(0),
          storage(1, false),
          uniform(2),
          storage(3, false),
          storage(4, true),
          storage(5, true)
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
          storage(7, false),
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
      const prepTexBatchesG0Layout = device.createBindGroupLayout({
        label: "Refl/prepTexBatches g0",
        entries: [storage(0, true), storage(1, true), uniformDynamic(2)]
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
          sampled(10, "depth")
        ]
      });
      const resolveHybridAttrsG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight resolveHybridAttrs g0",
        entries: [
          uniform(0),
          storage(1, false),
          uniformDynamic(2),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          storage(6, false),
          storage(7, true),
          sampled(8, "unfilterable-float"),
          sampled(9, "uint"),
          sampled(10, "depth"),
          storage(11, true),
          storage(12, true)
        ]
      });
      const scatterTexMatG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight scatterTexMat g0",
        entries: [
          uniformDynamic(0),
          storage(1, false),
          storage(2, true),
          storage(3, true),
          storage(4, true),
          storage(5, true),
          storage(6, true)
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
      const directEvalG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight directEvalFast g0",
        entries: [
          uniform(0),
          uniform(1),
          uniformDynamic(2),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          storage(6, false),
          storage(7, true),
          storage(8, true),
          sampled(9, "unfilterable-float"),
          sampled(10, "uint"),
          sampled(11, "depth")
        ]
      });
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
          sampled(11, "depth")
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
          storage(8, true)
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
          { binding: 10, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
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
          { binding: 8, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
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
          storage(11, false)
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
          storage(7, false),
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
          storage(7, true)
        ]
      });
      const traceShadeTailG0Layout = device.createBindGroupLayout({
        label: "Refl/traceShadeTail g0",
        entries: [
          uniform(0),
          uniform(1),
          sampled(2, "uint"),
          sampled(3, "depth"),
          storage(4, false),
          storage(5, false),
          uniform(6),
          sampled(7, "float"),
          { binding: 8, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
        ]
      });
      const emptyLayout = device.createBindGroupLayout({ label: "Refl/empty", entries: [] });
      programs = {
        classifyG0Layout,
        classifyG1Layout,
        prefixG0Layout,
        scatterG0Layout,
        traceHizG0Layout,
        traceHizG3Layout,
        prepareWorldG0Layout,
        compact64G0Layout,
        cwbvhG0Layout,
        cwbvhG1Layout,
        traceShadeTailG0Layout,
        prepTexBatchesG0Layout,
        resolveAttrsG0Layout,
        resolveHybridAttrsG0Layout,
        resolveAttrsG1Layouts,
        scatterTexMatG0Layout,
        directEvalG0Layout,
        directEvalTexG0Layout,
        directEvalG1Layout,
        directShadowG0Layout,
        mirrorBounceG0Layout,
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
          code = reflTraceWorldCwbvh8Wgsl(false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.cwbvhG0Layout, this.programs.cwbvhG1Layout]
          });
          break;
        case "traceCwbvh8Hybrid":
          code = reflTraceWorldCwbvh8Wgsl(true);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.cwbvhG0Layout, this.programs.cwbvhG1Layout]
          });
          break;
        case "traceShadeTail":
          code = reflTraceShadeTailWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              this.programs.traceShadeTailG0Layout,
              this.programs.cwbvhG1Layout,
              this.programs.shadeG3Layout
            ]
          });
          break;
        case "prepTexBatches":
          code = reflPrepTexBatchesWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.prepTexBatchesG0Layout]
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
          code = reflCwbvhResolveAttrsWgsl(bankCount, false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.resolveAttrsG0Layout, this.programs.resolveAttrsG1Layouts[bankCount]]
          });
          break;
        }
        case "resolveHybridAttrs1":
        case "resolveHybridAttrs2":
        case "resolveHybridAttrs3":
        case "resolveHybridAttrs4": {
          const bankCount = Number(stage.slice(-1)) as 1 | 2 | 3 | 4;
          code = reflCwbvhResolveAttrsWgsl(bankCount, true);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.resolveHybridAttrsG0Layout, this.programs.resolveAttrsG1Layouts[bankCount]]
          });
          break;
        }
        case "scatterTexMat":
          code = reflScatterTexMatWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.scatterTexMatG0Layout]
          });
          break;
        case "directEval":
          code = reflCwbvhDirectEvalWgsl("textured");
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.directEvalTexG0Layout, this.programs.directEvalG1Layout]
          });
          break;
        case "directEvalFast":
          code = reflCwbvhDirectEvalWgsl("fastConstant");
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.directEvalG0Layout, this.programs.directEvalG1Layout]
          });
          break;
        case "directEvalHybrid":
          code = reflCwbvhDirectEvalWgsl("hybrid");
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.directEvalG0Layout, this.programs.directEvalG1Layout]
          });
          break;
        case "directShadowOpaque":
        case "directShadowOpaqueOmm":
        case "directShadowTrans":
        case "directShadowTransOmm":
          code = reflCwbvhDirectShadowWgsl(
            stage === "directShadowTrans" || stage === "directShadowTransOmm",
            stage === "directShadowOpaqueOmm" || stage === "directShadowTransOmm"
          );
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.directShadowG0Layout, this.programs.cwbvhG1Layout]
          });
          break;
        case "mirrorBounce":
          code = reflCwbvhMirrorBounceWgsl();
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

  prepareOpticalProfile(profile: OpticalProfile): Promise<void> {
    let pending = this.opticalPreparation.get(profile);
    if (!pending) {
      const hasCwbvh = this.device.limits.maxStorageBuffersPerShaderStage >= 15;
      // Only block first-frame readiness on essential active stages; secondary HitLight/clearcoat
      // stages warm in Background (guarded by lazy compile checks in encode), and SDF fallback
      // stages compile strictly on demand on CWBVH-8 devices (saves ~10+ CPU-seconds on cold start).
      const requiredStages: Stage[] = [
        "classify",
        "prefix64",
        "scatter",
        traceHizStageFor(profile),
        "prepareWorldArgs",
        "compact64Bin",
        "denoise",
        "atrous1",
        "atrous2",
        "atrous3"
      ];
      const backgroundStages: Stage[] = ["secAtrous1", "secAtrous2", "secAtrous3"];
      if (hasCwbvh) {
        requiredStages.push("traceCwbvh8", shadeCwbvhStageFor(profile, true));
        backgroundStages.push(
          "traceCwbvh8Hybrid",
          "traceShadeTail",
          "prepTexBatches",
          "resolveAttrs1",
          "resolveHybridAttrs1",
          "scatterTexMat",
          "directEval",
          "directEvalFast",
          "directEvalHybrid",
          "directShadowOpaque",
          "mirrorBounce",
          shadeCwbvhStageFor(profile, false)
        );
      } else {
        requiredStages.push(shadeSdfStageFor(profile, false));
        if (this.device.limits.maxStorageBuffersPerShaderStage >= 8) {
          requiredStages.push("traceSdf");
        }
        backgroundStages.push(shadeSdfStageFor(profile, true));
      }
      for (const stage of backgroundStages) {
        void this.compileStage(stage, PipelineCompilationPriority.Background).catch(() => undefined);
      }
      pending = Promise.all(
        requiredStages.map((stage) => this.compileStage(stage, PipelineCompilationPriority.Normal))
      ).then(() => undefined);
      this.opticalPreparation.set(profile, pending);
      void pending.catch(() => {
        if (this.opticalPreparation.get(profile) === pending) {
          this.opticalPreparation.delete(profile);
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
    const historyValid =
      set === this.active && !this.invalid && !input.reset && historyKey === this.historyKey;
    const maxAlpha = screenSpaceReflectionsMaxAlpha(settings);
    const frameTag = ((this.submittedPhase % 4095) + 1) >>> 0;
    const prevFrameTag = historyValid ? this.lastCommittedTag : 0;
    const pending: PendingFrame = {
      input,
      set,
      write: this.readIndex === 0 ? 1 : 0,
      historyValid,
      historyKey,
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
    this.packFrame(pending);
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
    if (
      (input.gbufClosurePool.usage & GPUBufferUsage.STORAGE) === 0 ||
      input.gbufClosurePool.size < SPARSE_CLOSURE_POOL_META_BYTES
    ) {
      throw new RangeError("Refl input sparse closure pool does not match storage buffer contract");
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
  } {
    const wf = input.gi?.worldFallback;
    if (!wf) {
      return { sdfPipe: null, cwbvhPipe: null, hasSurfaceCache: false };
    }
    let sdfPipe: GPUComputePipeline | null = null;
    if (this.device.limits.maxStorageBuffersPerShaderStage >= 8) {
      sdfPipe = this.programs.pipelines.traceSdf ?? null;
      if (!sdfPipe) {
        void this.compileStage("traceSdf");
      }
    }
    let cwbvhPipe: GPUComputePipeline | null = null;
    if (
      wf.shadowQuery &&
      wf.shadowQuery.shadowInlineReady &&
      wf.materials !== null &&
      wf.materials !== undefined &&
      wf.shadowQuery.geometryAttributeResources !== null &&
      this.device.limits.maxStorageBuffersPerShaderStage >= 15
    ) {
      cwbvhPipe = this.programs.pipelines.traceCwbvh8 ?? null;
      if (!cwbvhPipe) {
        void this.compileStage("traceCwbvh8");
      }
    }
    const hasSurfaceCache = this.device.limits.maxStorageBuffersPerShaderStage >= 15;
    return { sdfPipe, cwbvhPipe, hasSurfaceCache };
  }

  private packFrame(pending: PendingFrame): void {
    const { input, set, write, historyValid, maxAlpha, strength } = pending;
    const uints = this.scratchU32;
    const floats = this.scratchF32;
    const worldCaps = this.worldTraceCapabilities(input);
    const hasGi = input.gi !== null && input.gi !== undefined;
    const hasFog = Boolean(input.atmosphere && input.fog?.enabled);
    const wf = input.gi?.worldFallback ?? null;
    const opticalProfile: OpticalProfile =
      input.atmosphere && input.fog?.enabled ? "cloud" : input.atmosphere ? "air" : "none";
    const geoAttrs = wf?.shadowQuery?.geometryAttributeResources ?? null;
    const bankCount =
      geoAttrs !== null && geoAttrs.bankCount >= 1 && geoAttrs.bankCount <= 4
        ? (geoAttrs.bankCount as 1 | 2 | 3 | 4)
        : null;
    const resolveStage: Stage | null = bankCount !== null ? (`resolveAttrs${bankCount}` as Stage) : null;
    const resolveHybridStage: Stage | null = bankCount !== null ? (`resolveHybridAttrs${bankCount}` as Stage) : null;
    const hasTransShadow = Boolean(wf?.shadowQuery?.hasTransparentShadowCasters);
    const hasAlphaOmm = Boolean(wf?.shadowQuery?.hasAlphaOmmShadowCasters);
    const shadowStage: Stage = hasTransShadow
      ? hasAlphaOmm
        ? "directShadowTransOmm"
        : "directShadowTrans"
      : hasAlphaOmm
        ? "directShadowOpaqueOmm"
        : "directShadowOpaque";
    const useCache =
      wf !== null &&
      worldCaps.hasSurfaceCache &&
      this.programs.pipelines[shadeCwbvhStageFor(opticalProfile, true)] !== undefined;
    const shadeCwbvhReady =
      this.programs.pipelines[shadeCwbvhStageFor(opticalProfile, useCache)] !== undefined;
    const revertP1HitLight = captureAmortizationOff("revert.p1-refl-hit-light");
    const revertHybridMacroChunk = captureAmortizationOff("revert.m4-hybrid-macro-chunk");
    const useFastConstant =
      !revertP1HitLight &&
      !captureAmortizationOff("revert.m4-shadeworld-hitlight") &&
      wf !== null &&
      wf.allOpaqueConstantMaterials === true &&
      wf.shadowOpticsBuffer !== null &&
      wf.shadowOpticsBuffer !== undefined &&
      this.programs.pipelines.directEvalFast !== undefined;
    const useHybridMacroChunk =
      !revertP1HitLight &&
      !revertHybridMacroChunk &&
      !useFastConstant &&
      wf !== null &&
      wf.shadowOpticsBuffer !== null &&
      wf.shadowOpticsBuffer !== undefined &&
      wf.materials !== null &&
      wf.materials !== undefined &&
      REFL_TEX_MICRO_BATCH <= wf.materials.hitCapacity &&
      set.fastChunkCap >= REFL_FAST_CHUNK_SIZE &&
      set.hitWorkBuf.size >= REFL_HYB_TEX_AUX_OFFSET + REFL_HYB_TEX_AUX_BYTES &&
      set.hlScratch.size >= REFL_HYB_MAT_SCRATCH_OFFSET + REFL_HYB_MAT_BYTES &&
      resolveHybridStage !== null &&
      this.programs.pipelines.traceCwbvh8Hybrid !== undefined &&
      this.programs.pipelines.prepTexBatches !== undefined &&
      this.programs.pipelines[resolveHybridStage] !== undefined &&
      this.programs.pipelines.scatterTexMat !== undefined &&
      this.programs.pipelines.directEvalHybrid !== undefined;
    const cwbvhReady =
      !revertP1HitLight &&
      worldCaps.cwbvhPipe !== null &&
      pending.command !== undefined &&
      wf !== null &&
      this.programs.pipelines[shadowStage] !== undefined &&
      shadeCwbvhReady &&
      (useFastConstant ||
        useHybridMacroChunk ||
        (wf.materials !== null &&
          wf.materials !== undefined &&
          resolveStage !== null &&
          this.programs.pipelines[resolveStage] !== undefined &&
          this.programs.pipelines.directEval !== undefined &&
          set.hlChunkCap <= wf.materials.hitCapacity));
    if (resolveStage !== null && !this.programs.pipelines[resolveStage]) {
      void this.compileStage(resolveStage);
    }
    if (resolveHybridStage !== null && !this.programs.pipelines[resolveHybridStage]) {
      void this.compileStage(resolveHybridStage);
    }
    if (worldCaps.cwbvhPipe !== null) {
      if (!this.programs.pipelines[shadowStage]) void this.compileStage(shadowStage);
      if (!this.programs.pipelines.traceCwbvh8Hybrid) void this.compileStage("traceCwbvh8Hybrid");
      if (!this.programs.pipelines.prepTexBatches) void this.compileStage("prepTexBatches");
      if (!this.programs.pipelines.scatterTexMat) void this.compileStage("scatterTexMat");
      if (!this.programs.pipelines.directEvalHybrid) void this.compileStage("directEvalHybrid");
    }
    const worldFlags = (worldCaps.sdfPipe !== null ? 1 : 0) | (cwbvhReady ? 2 : 0);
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
    const revertShadeWorldHl = captureAmortizationOff("revert.m4-shadeworld-hitlight");
    const numFastChunksPreview = set.capacity.fastChunks;
    const maxHybridChunksForWork =
      useHybridMacroChunk && this.programs.pipelines.traceShadeTail != null
        ? Math.min(
            numFastChunksPreview,
            Math.min(15, Math.max(2, Math.ceil((set.capacity.tracePixels * 0.15) / REFL_FAST_CHUNK_SIZE)))
          )
        : 0;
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
        (revertShadeWorldHl ? 1024 : 0) |
        (useFastConstant || useHybridMacroChunk ? 8192 : 0) |
        ((pending.frameTag & 0xfff) << 16) |
        ((maxHybridChunksForWork & 0xf) << 28)) >>>
      0;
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
      const statistics: readonly [GPUBuffer, GPUBuffer] = [
        makeBuf("stats0 u16 half", statsBufBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST),
        makeBuf("stats1 u16 half", statsBufBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
      ];
      const virtualMotion = makeTex(
        "virtual motion R9/R4",
        capacity.halfWidth,
        capacity.halfHeight,
        "rgba16float"
      );
      const uniform = makeBuf("frame constants", SSSR_UNIFORM_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const { ordinaryChunks, fastChunks, chunkUniformStride } = capacity;
      const totalChunkSlots = ordinaryChunks + fastChunks + REFL_TEX_MAX_BATCHES;
      const chunkUniformWords = chunkUniformStride / 4;
      const chunkUniforms = makeBuf(
        "hitlight chunk uniforms",
        totalChunkSlots * chunkUniformStride,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const hlChunkCap = Math.min(capacity.rayQueueCapacity, REFL_HITLIGHT_CHUNK_SIZE);
      const fastChunkCap = Math.min(capacity.rayQueueCapacity, REFL_FAST_CHUNK_SIZE);
      const chunkData = new Uint32Array(totalChunkSlots * chunkUniformWords);
      for (let c = 0; c < ordinaryChunks; c++) {
        const o = c * chunkUniformWords;
        chunkData[o] = c;
        chunkData[o + 1] = c * REFL_HITLIGHT_CHUNK_SIZE;
        chunkData[o + 2] = hlChunkCap;
        chunkData[o + 3] = 0;
      }
      // Cap full VT-textured hybrid micro-batches to the first ~20% of trace pixels (min 3 chunks = 61,440 rays @ 0.67x,
      // 6 chunks = 122,880 rays @ 1.0x); extreme tail chunks beyond that use shi_optics constant albedo so empty overflow
      // chunks do not pay 7 D3D12/Dawn UAV barriers per chunk (~1.0 ms saved at 0.67x, ~2.0 ms at 1.0x).
      const maxTexChunks = Math.min(
        fastChunks,
        Math.max(3, Math.ceil((capacity.tracePixels * 0.20) / REFL_FAST_CHUNK_SIZE))
      );
      for (let c = 0; c < fastChunks; c++) {
        const o = (ordinaryChunks + c) * chunkUniformWords;
        chunkData[o] = c;
        chunkData[o + 1] = c * REFL_FAST_CHUNK_SIZE;
        chunkData[o + 2] = fastChunkCap;
        chunkData[o + 3] = c < maxTexChunks ? 1 : 3;
      }
      for (let b = 0; b < REFL_TEX_MAX_BATCHES; b++) {
        const o = (ordinaryChunks + fastChunks + b) * chunkUniformWords;
        chunkData[o] = b;
        chunkData[o + 1] = 0;
        chunkData[o + 2] = b * REFL_TEX_MICRO_BATCH;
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
      const hlHybWorkBytes =
        fastChunkCap >= REFL_FAST_CHUNK_SIZE ? REFL_HYB_TEX_AUX_OFFSET + REFL_HYB_TEX_AUX_BYTES : 0;
      const hitWorkBytes = Math.max(
        capacity.rayQueueCapacity * REFL_RAY_ENTRY_BYTES,
        fastChunkCap * 56,
        hlChunkCap * (GI_SCENE_HIT_BYTES + 4),
        hlHybWorkBytes
      );
      const hitWorkBuf = makeBuf(
        "miss scratch / chunked HitLight+MirrorList / A-Trous L2",
        hitWorkBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const hlTexGeoBytes = Math.ceil(Math.max(16, hlChunkCap * REFL_CWBVH_GEO_MAT_BYTES) / 256) * 256;
      const hlTexMatBytes = Math.max(48, hlChunkCap * GI_SCENE_MATERIAL_BYTES);
      const hlFastGeoBytes = Math.max(16, fastChunkCap * REFL_CWBVH_GEO_MAT_BYTES);
      const hlHybScratchBytes =
        fastChunkCap >= REFL_FAST_CHUNK_SIZE ? REFL_HYB_MAT_SCRATCH_OFFSET + REFL_HYB_MAT_BYTES : 0;
      const hlScratch = makeBuf(
        "chunked cwbvh geo/mat + GiSceneMaterial disjoint scratch",
        Math.max(hlFastGeoBytes, hlTexGeoBytes + hlTexMatBytes, hlHybScratchBytes),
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
        chunkUniforms,
        rawAndAux,
        rayAndMissBuf,
        hitWorkBuf,
        hlScratch,
        hlTexGeoBytes,
        hlChunkCap,
        fastChunkCap,
        secondaryBase,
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
    this.packFrame(pending);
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
    if (input.diagnostic) {
      encoder.clearBuffer(input.diagnostic.buffer, 0, set.capacity.workPixels * 4);
    }
    const diagnostic = input.diagnostic?.buffer ?? this.dummyDiagnostic;
    const debug = { buffer: diagnostic, size: input.diagnostic ? set.capacity.workPixels * 4 : 4 };
    encoder.clearBuffer(set.counts);

    const opticalProfile: OpticalProfile =
      input.atmosphere && input.fog !== null
        ? "cloud"
        : input.atmosphere
          ? "air"
          : "none";
    const worldCaps = this.worldTraceCapabilities(input);
    const wf = input.gi?.worldFallback ?? null;
    const wantCwbvhShade = worldCaps.cwbvhPipe !== null && !captureAmortizationOff("revert.m4-roughness-c1");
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
    if (wantCwbvhShade && this.programs.pipelines[shadeCwbvhStage] === undefined) {
      void this.compileStage(shadeCwbvhStage, PipelineCompilationPriority.Normal).catch(() => undefined);
    }
    if (wf !== null && worldCaps.hasSurfaceCache && !useSurfaceCache) {
      if (wantCwbvhShade) void this.compileStage(shadeCwbvhStageFor(opticalProfile, true));
      else void this.compileStage(shadeSdfStageFor(opticalProfile, true));
    }

    const classifyPipe = this.programs.pipelines.classify;
    const prefixPipe = this.programs.pipelines.prefix64;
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
        : wf?.authoredEnvironment ?? this.dummyAuthoredEnvView;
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
        { binding: 3, resource: { buffer: input.gbufClosurePool } },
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
    const scatterG0 = this.groups.create(this.device, {
      layout: this.programs.scatterG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: set.activeTiles } },
        { binding: 2, resource: { buffer: set.args } },
        { binding: 3, resource: { buffer: set.rawAndAux } },
        { binding: 4, resource: { buffer: set.counts } },
        { binding: 5, resource: { buffer: set.rayAndMissBuf } }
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
        { binding: 7, resource: { buffer: input.gbufClosurePool } },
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

    const traceHizPass = beginNativeComputePass(encoder, 184, { label: "Refl/TraceHiz" });
    traceHizPass.setPipeline(traceHizPipe);
    traceHizPass.setBindGroup(0, traceHizG0);
    traceHizPass.setBindGroup(1, this.emptyBindGroup);
    traceHizPass.setBindGroup(2, shadeG2);
    traceHizPass.setBindGroup(3, traceHizG3);
    traceHizPass.dispatchWorkgroupsIndirect(set.args, SSSR_TRACE_RAYS_ARGS_OFFSET);

    const cwbvhPipe = wf !== null && pending.command !== undefined ? worldCaps.cwbvhPipe : null;
    const cwbvhG1 =
      cwbvhPipe !== null && wf?.shadowQuery && pending.command !== undefined
        ? wf.shadowQuery.encodeInlineShadowGroup(pending.command, this.programs.cwbvhG1Layout)
        : null;
    const sdfPipe = wf !== null ? worldCaps.sdfPipe : null;

    if ((cwbvhPipe !== null && cwbvhG1 !== null) || sdfPipe !== null) {
      traceHizPass.setPipeline(prepareWorldPipe);
      traceHizPass.setBindGroup(0, prepWorldG0);
      traceHizPass.dispatchWorkgroups(1, 1, 1);

      traceHizPass.setPipeline(compact64Pipe);
      traceHizPass.setBindGroup(0, compact64G0);
      traceHizPass.dispatchWorkgroupsIndirect(set.args, REFL_COMPACT_ARGS_OFFSET);
    }
    traceHizPass.end();

    // ── Pass Scope 3 (Scope 390): Streaming L2-Resident Multi-Chunk CWBVH-8 + HitLight + Slim ShadeWorldCwbvh ──
    const geoAttrs = wf?.shadowQuery?.geometryAttributeResources ?? null;
    const bankCount =
      geoAttrs !== null && geoAttrs.bankCount >= 1 && geoAttrs.bankCount <= 4
        ? (geoAttrs.bankCount as 1 | 2 | 3 | 4)
        : null;
    const resolveAttrsStage: Stage | null = bankCount !== null ? (`resolveAttrs${bankCount}` as Stage) : null;
    const resolveHybridStage: Stage | null = bankCount !== null ? (`resolveHybridAttrs${bankCount}` as Stage) : null;
    const hasTransShadow = Boolean(wf?.shadowQuery?.hasTransparentShadowCasters);
    const hasAlphaOmm = Boolean(wf?.shadowQuery?.hasAlphaOmmShadowCasters);
    const shadowStage: Stage = hasTransShadow
      ? hasAlphaOmm
        ? "directShadowTransOmm"
        : "directShadowTrans"
      : hasAlphaOmm
        ? "directShadowOpaqueOmm"
        : "directShadowOpaque";
    let resolveAttrsPipe: GPUComputePipeline | null = null;
    let resolveHybridPipe: GPUComputePipeline | null = null;
    let cwbvhHybridPipe: GPUComputePipeline | null = null;
    let prepTexBatchesPipe: GPUComputePipeline | null = null;
    let scatterTexMatPipe: GPUComputePipeline | null = null;
    let directEvalPipe: GPUComputePipeline | null = null;
    let directEvalHybridPipe: GPUComputePipeline | null = null;
    let directShadowPipe: GPUComputePipeline | null = null;
    if (
      cwbvhPipe !== null &&
      cwbvhG1 !== null &&
      wf !== null &&
      wf.materials !== null &&
      wf.materials !== undefined &&
      geoAttrs !== null &&
      resolveAttrsStage !== null &&
      resolveHybridStage !== null &&
      pending.command !== undefined &&
      this.device.limits.maxStorageBuffersPerShaderStage >= 15
    ) {
      resolveAttrsPipe = this.programs.pipelines[resolveAttrsStage] ?? null;
      resolveHybridPipe = this.programs.pipelines[resolveHybridStage] ?? null;
      cwbvhHybridPipe = this.programs.pipelines.traceCwbvh8Hybrid ?? null;
      prepTexBatchesPipe = this.programs.pipelines.prepTexBatches ?? null;
      scatterTexMatPipe = this.programs.pipelines.scatterTexMat ?? null;
      directEvalPipe = this.programs.pipelines.directEval ?? null;
      directEvalHybridPipe = this.programs.pipelines.directEvalHybrid ?? null;
      directShadowPipe = this.programs.pipelines[shadowStage] ?? null;
      if (!resolveAttrsPipe) void this.compileStage(resolveAttrsStage);
      if (!resolveHybridPipe) void this.compileStage(resolveHybridStage);
      if (!cwbvhHybridPipe) void this.compileStage("traceCwbvh8Hybrid");
      if (!prepTexBatchesPipe) void this.compileStage("prepTexBatches");
      if (!scatterTexMatPipe) void this.compileStage("scatterTexMat");
      if (!directEvalPipe) void this.compileStage("directEval");
      if (!directEvalHybridPipe) void this.compileStage("directEvalHybrid");
      if (!directShadowPipe) void this.compileStage(shadowStage);
    }
    const vtFeedback =
      wf?.materials?.virtual && pending.command
        ? wf.acquireVtQueryFeedback?.(pending.command)
        : undefined;
    const directEvalFastPipe = this.programs.pipelines.directEvalFast ?? null;
    if (!directEvalFastPipe && cwbvhPipe !== null) {
      void this.compileStage("directEvalFast");
    }
    const mirrorBouncePipe = this.programs.pipelines.mirrorBounce ?? null;
    if (!mirrorBouncePipe && cwbvhPipe !== null) {
      void this.compileStage("mirrorBounce");
    }
    const revertP1HitLight = captureAmortizationOff("revert.p1-refl-hit-light");
    const revertHybridMacroChunk = captureAmortizationOff("revert.m4-hybrid-macro-chunk");
    const useFastConstant =
      !revertP1HitLight &&
      !captureAmortizationOff("revert.m4-shadeworld-hitlight") &&
      cwbvhPipe !== null &&
      cwbvhG1 !== null &&
      directEvalFastPipe !== null &&
      directShadowPipe !== null &&
      shadeCwbvhPipe !== undefined &&
      wf !== null &&
      wf.allOpaqueConstantMaterials === true &&
      wf.shadowOpticsBuffer !== null &&
      wf.shadowOpticsBuffer !== undefined &&
      pending.command !== undefined;
    const useHybridMacroChunk =
      !revertP1HitLight &&
      !revertHybridMacroChunk &&
      !useFastConstant &&
      cwbvhHybridPipe !== null &&
      cwbvhG1 !== null &&
      prepTexBatchesPipe !== null &&
      resolveHybridPipe !== null &&
      scatterTexMatPipe !== null &&
      directEvalHybridPipe !== null &&
      directShadowPipe !== null &&
      shadeCwbvhPipe !== undefined &&
      wf !== null &&
      wf.shadowOpticsBuffer !== null &&
      wf.shadowOpticsBuffer !== undefined &&
      wf.materials !== null &&
      wf.materials !== undefined &&
      geoAttrs !== null &&
      bankCount !== null &&
      pending.command !== undefined &&
      REFL_TEX_MICRO_BATCH <= wf.materials.hitCapacity &&
      set.fastChunkCap >= REFL_FAST_CHUNK_SIZE &&
      set.hitWorkBuf.size >= REFL_HYB_TEX_AUX_OFFSET + REFL_HYB_TEX_AUX_BYTES &&
      set.hlScratch.size >= REFL_HYB_MAT_SCRATCH_OFFSET + REFL_HYB_MAT_BYTES &&
      (!wf.materials.virtual || vtFeedback !== undefined);
    const canRunChunkedCwbvh =
      useFastConstant ||
      useHybridMacroChunk ||
      (!revertP1HitLight &&
        cwbvhPipe !== null &&
        cwbvhG1 !== null &&
        resolveAttrsPipe !== null &&
        directEvalPipe !== null &&
        directShadowPipe !== null &&
        shadeCwbvhPipe !== undefined &&
        wf !== null &&
        wf.materials !== null &&
        wf.materials !== undefined &&
        geoAttrs !== null &&
        bankCount !== null &&
        pending.command !== undefined &&
        set.hlChunkCap <= wf.materials.hitCapacity &&
        (!wf.materials.virtual || vtFeedback !== undefined));

    if (canRunChunkedCwbvh) {
      encoder.clearBuffer(set.l23Args);
      const useMacroChunks = useFastConstant || useHybridMacroChunk;
      const chunkUniformBinding = { buffer: set.chunkUniforms, offset: 0, size: 16 };
      const hlGeoRange = useMacroChunks
        ? { buffer: set.hlScratch, offset: 0, size: Math.max(16, set.fastChunkCap * REFL_CWBVH_GEO_MAT_BYTES) }
        : { buffer: set.hlScratch, offset: 0, size: Math.max(16, set.hlChunkCap * REFL_CWBVH_GEO_MAT_BYTES) };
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
      const lightGrid = wf!.lightGrid ?? null;
      const clouds = input.atmosphere?.clouds ?? null;
      const directEvalG0 = this.groups.create(this.device, {
        layout: useMacroChunks ? this.programs.directEvalG0Layout : this.programs.directEvalTexG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: set.rawAndAux } },
          { binding: 4, resource: { buffer: set.rayAndMissBuf } },
          { binding: 5, resource: { buffer: set.secondaryBase } },
          { binding: 6, resource: useMacroChunks ? { buffer: wf!.shadowOpticsBuffer! } : hlMatRange },
          { binding: 7, resource: hlGeoRange },
          { binding: 8, resource: { buffer: set.hitWorkBuf } },
          { binding: 9, resource: this.view(input.gbufRt1) },
          { binding: 10, resource: this.view(input.gbufRt2) },
          { binding: 11, resource: this.view(input.depth) }
        ]
      });
      const directEvalG1 = this.groups.create(this.device, {
        layout: this.programs.directEvalG1Layout,
        entries: [
          { binding: 0, resource: { buffer: wf!.surfaceCache.lookupResources.worldUniform } },
          { binding: 1, resource: { buffer: lightGrid ? lightGrid.uniform : this.dummyLightGridUniform } },
          { binding: 2, resource: { buffer: lightGrid ? lightGrid.records : this.dummyLightRecords } },
          { binding: 3, resource: { buffer: lightGrid ? lightGrid.gridData : this.dummyLightGridData } },
          { binding: 4, resource: { buffer: clouds ? clouds.parameters : this.dummyCloudParams } },
          { binding: 5, resource: clouds ? clouds.bsm : this.dummyCloudBsmView }
        ]
      });
      const directShadowG0 = this.groups.create(this.device, {
        layout: this.programs.directShadowG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: wf!.surfaceCache.lookupResources.worldUniform } },
          { binding: 4, resource: hlGeoRange },
          { binding: 5, resource: { buffer: set.hitWorkBuf } },
          { binding: 6, resource: { buffer: set.l23Args } }
        ]
      });
      const mirrorBounceG0 = this.groups.create(this.device, {
        layout: this.programs.mirrorBounceG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: chunkUniformBinding },
          { binding: 3, resource: { buffer: wf!.surfaceCache.lookupResources.worldUniform } },
          { binding: 4, resource: hlGeoRange },
          { binding: 5, resource: { buffer: set.hitWorkBuf } },
          { binding: 6, resource: { buffer: set.l23Args } }
        ]
      });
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
          { binding: 10, resource: this.linearSampler }
        ]
      });

      if (useFastConstant) {
        // M4 Zero-Overflow Constant-Material Fast Path: <= 16 chunks x 36,864 rays.
        // Chunk 0 is split into distinct Roofline scopes (390 TraceCwbvh8 / 393 HitLight / 392 ShadeWorld)
        // for honest per-pass attribution; chunks 1..N-1 run fused inside scope 396 (Refl/HitLightOverflow).
        const numFastChunks = set.capacity.fastChunks;
        const dynOff0 = set.capacity.ordinaryChunks * set.capacity.chunkUniformStride;
        const off64_0 = REFL_CHUNK64_ARGS_OFFSET;
        const off32_0 = REFL_CHUNK32_ARGS_OFFSET;

        const cwbvhPass0 = beginNativeComputePass(encoder, 390, { label: "Refl/TraceCwbvh8" });
        cwbvhPass0.setPipeline(cwbvhPipe!);
        cwbvhPass0.setBindGroup(0, cwbvhG0, [dynOff0]);
        cwbvhPass0.setBindGroup(1, cwbvhG1!);
        cwbvhPass0.dispatchWorkgroupsIndirect(set.args, off64_0);
        cwbvhPass0.end();

        const hitLightPass0 = beginNativeComputePass(encoder, 393, { label: "Refl/HitLight" });
        hitLightPass0.setPipeline(directEvalFastPipe!);
        hitLightPass0.setBindGroup(0, directEvalG0, [dynOff0]);
        hitLightPass0.setBindGroup(1, directEvalG1);
        hitLightPass0.dispatchWorkgroupsIndirect(set.args, off64_0);

        hitLightPass0.setPipeline(directShadowPipe!);
        hitLightPass0.setBindGroup(0, directShadowG0, [dynOff0]);
        hitLightPass0.setBindGroup(1, cwbvhG1!);
        hitLightPass0.dispatchWorkgroupsIndirect(set.args, off64_0);

        if (mirrorBouncePipe !== null) {
          hitLightPass0.setPipeline(mirrorBouncePipe);
          hitLightPass0.setBindGroup(0, mirrorBounceG0, [dynOff0]);
          hitLightPass0.setBindGroup(1, cwbvhG1!);
          hitLightPass0.dispatchWorkgroupsIndirect(set.l23Args, reflectionMirrorArgsOffset(0));
        }
        if (pending.revertRoughnessC1) {
          // Keep scope 392 unique for shadeSdfPass when revert.m4-roughness-c1 also dispatches SDF fallback.
          hitLightPass0.setPipeline(shadeCwbvhPipe!);
          hitLightPass0.setBindGroup(0, shadeCwbvhG0, [dynOff0]);
          hitLightPass0.setBindGroup(1, shadeG1);
          hitLightPass0.setBindGroup(2, shadeG2);
          hitLightPass0.setBindGroup(3, shadeG3);
          hitLightPass0.dispatchWorkgroupsIndirect(set.args, off64_0);
        }
        hitLightPass0.end();

        if (!pending.revertRoughnessC1) {
          const shadePass0 = beginNativeComputePass(encoder, 392, { label: "Refl/ShadeWorld" });
          shadePass0.setPipeline(shadeCwbvhPipe!);
          shadePass0.setBindGroup(0, shadeCwbvhG0, [dynOff0]);
          shadePass0.setBindGroup(1, shadeG1);
          shadePass0.setBindGroup(2, shadeG2);
          shadePass0.setBindGroup(3, shadeG3);
          shadePass0.dispatchWorkgroupsIndirect(set.args, off64_0);
          shadePass0.end();
        }

        if (numFastChunks > 1) {
          const overflowPass = beginNativeComputePass(encoder, 396, { label: "Refl/HitLightOverflow" });
          for (let c = 1; c < numFastChunks; c++) {
            const dynOff = (set.capacity.ordinaryChunks + c) * set.capacity.chunkUniformStride;
            const off64 = REFL_CHUNK64_ARGS_OFFSET + c * 16;
            const off32 = REFL_CHUNK32_ARGS_OFFSET + c * 16;

            overflowPass.setPipeline(cwbvhPipe!);
            overflowPass.setBindGroup(0, cwbvhG0, [dynOff]);
            overflowPass.setBindGroup(1, cwbvhG1!);
            overflowPass.dispatchWorkgroupsIndirect(set.args, off64);

            overflowPass.setPipeline(directEvalFastPipe!);
            overflowPass.setBindGroup(0, directEvalG0, [dynOff]);
            overflowPass.setBindGroup(1, directEvalG1);
            overflowPass.dispatchWorkgroupsIndirect(set.args, off64);

            overflowPass.setPipeline(directShadowPipe!);
            overflowPass.setBindGroup(0, directShadowG0, [dynOff]);
            overflowPass.setBindGroup(1, cwbvhG1!);
            overflowPass.dispatchWorkgroupsIndirect(set.args, off64);

            if (mirrorBouncePipe !== null) {
              overflowPass.setPipeline(mirrorBouncePipe);
              overflowPass.setBindGroup(0, mirrorBounceG0, [dynOff]);
              overflowPass.setBindGroup(1, cwbvhG1!);
              overflowPass.dispatchWorkgroupsIndirect(set.l23Args, reflectionMirrorArgsOffset(c));
            }

            overflowPass.setPipeline(shadeCwbvhPipe!);
            overflowPass.setBindGroup(0, shadeCwbvhG0, [dynOff]);
            overflowPass.setBindGroup(1, shadeG1);
            overflowPass.setBindGroup(2, shadeG2);
            overflowPass.setBindGroup(3, shadeG3);
            overflowPass.dispatchWorkgroupsIndirect(set.args, off64);
          }
          overflowPass.end();
        }
      } else if (useHybridMacroChunk) {
        // Hybrid 36,864-ray Macro-Chunk Path (4x fewer UAV barriers + exact constant-material bypass
        // + 8 x 4,608 indirect zero-empty-dispatch textured micro-batches within <= 31.3 MiB VRAM!).
        encoder.clearBuffer(wf!.materials!.indirectBuffer);
        encoder.clearBuffer(set.hitWorkBuf, REFL_HYB_TEX_COUNT_OFFSET, 4);
        const hybHitRange = { buffer: set.hitWorkBuf, offset: REFL_HYB_HIT_OFFSET, size: REFL_HYB_HIT_BYTES };
        const hybTexListRange = {
          buffer: set.hitWorkBuf,
          offset: REFL_HYB_TEX_LIST_OFFSET,
          size: REFL_HYB_TEX_LIST_BYTES
        };
        const hybTexAuxRange = {
          buffer: set.hitWorkBuf,
          offset: REFL_HYB_TEX_AUX_OFFSET,
          size: REFL_HYB_TEX_AUX_BYTES
        };
        const hybMatRange = {
          buffer: set.hlScratch,
          offset: REFL_HYB_MAT_SCRATCH_OFFSET,
          size: REFL_HYB_MAT_BYTES
        };
        const prepTexBatchesG0 = this.groups.create(this.device, {
          layout: this.programs.prepTexBatchesG0Layout,
          entries: [
            { binding: 0, resource: { buffer: set.hitWorkBuf } },
            { binding: 1, resource: { buffer: set.l23Args } },
            { binding: 2, resource: chunkUniformBinding }
          ]
        });
        const resolveHybridG0 = this.groups.create(this.device, {
          layout: this.programs.resolveHybridAttrsG0Layout,
          entries: [
            { binding: 0, resource: { buffer: set.uniform } },
            { binding: 1, resource: { buffer: set.l23Args } },
            { binding: 2, resource: chunkUniformBinding },
            { binding: 3, resource: { buffer: set.rawAndAux } },
            { binding: 4, resource: { buffer: set.rayAndMissBuf } },
            { binding: 5, resource: { buffer: set.secondaryBase } },
            { binding: 6, resource: hlGeoRange },
            { binding: 7, resource: hybHitRange },
            { binding: 8, resource: this.view(input.gbufRt1) },
            { binding: 9, resource: this.view(input.gbufRt2) },
            { binding: 10, resource: this.view(input.depth) },
            { binding: 11, resource: hybTexListRange },
            { binding: 12, resource: hybTexAuxRange }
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
        const scatterTexMatG0 = this.groups.create(this.device, {
          layout: this.programs.scatterTexMatG0Layout,
          entries: [
            { binding: 0, resource: chunkUniformBinding },
            { binding: 1, resource: { buffer: set.l23Args } },
            { binding: 2, resource: hlGeoRange },
            { binding: 3, resource: hybMatRange },
            { binding: 4, resource: hybHitRange },
            { binding: 5, resource: hybTexListRange },
            { binding: 6, resource: hybTexAuxRange }
          ]
        });
        const encodeHybridTexBatches = (pass: GPUComputePassEncoder, chunkIndex: number): void => {
          const chunkDynOff = (set.capacity.ordinaryChunks + chunkIndex) * set.capacity.chunkUniformStride;
          pass.setPipeline(prepTexBatchesPipe!);
          pass.setBindGroup(0, prepTexBatchesG0, [chunkDynOff]);
          // Indirect on chunk1[chunkIndex]: launches 0 WGs on empty overflow chunks (B32/B64/B1 already self-cleared by ScatterTexMat!).
          pass.dispatchWorkgroupsIndirect(set.args, REFL_CHUNK1_ARGS_OFFSET + chunkIndex * 16);
          for (let b = 0; b < REFL_TEX_MAX_BATCHES; b++) {
            const batchDynOff = (set.capacity.ordinaryChunks + set.capacity.fastChunks + b) * set.capacity.chunkUniformStride;
            const b32Off = (REFL_L23_TEX_B32_SLOT + b) * 16;
            const b64Off = (REFL_L23_TEX_B64_SLOT + b) * 16;
            const b1Off = (REFL_L23_TEX_B1_SLOT + b) * 16;

            pass.setPipeline(resolveHybridPipe!);
            pass.setBindGroup(0, resolveHybridG0, [batchDynOff]);
            pass.setBindGroup(1, resolveG1);
            pass.dispatchWorkgroupsIndirect(set.l23Args, b32Off);

            wf!.materials!.encode(
              pending.command!,
              set.hitWorkBuf,
              set.hlScratch,
              false,
              vtFeedback,
              REFL_TEX_MICRO_BATCH,
              undefined,
              set.l23Args,
              b32Off,
              393,
              "Refl/HitLight",
              pass,
              REFL_HYB_HIT_OFFSET,
              REFL_HYB_MAT_SCRATCH_OFFSET,
              set.l23Args,
              b1Off
            );

            pass.setPipeline(scatterTexMatPipe!);
            pass.setBindGroup(0, scatterTexMatG0, [batchDynOff]);
            pass.dispatchWorkgroupsIndirect(set.l23Args, b64Off);
          }
        };

        const numFastChunks = set.capacity.fastChunks;
        const maxTexChunks = Math.min(
          numFastChunks,
          Math.max(3, Math.ceil((set.capacity.tracePixels * 0.20) / REFL_FAST_CHUNK_SIZE))
        );
        const dynOff0 = set.capacity.ordinaryChunks * set.capacity.chunkUniformStride;
        const off64_0 = REFL_CHUNK64_ARGS_OFFSET;
        const off32_0 = REFL_CHUNK32_ARGS_OFFSET;

        const cwbvhPass0 = beginNativeComputePass(encoder, 390, { label: "Refl/TraceCwbvh8" });
        cwbvhPass0.setPipeline(cwbvhHybridPipe!);
        cwbvhPass0.setBindGroup(0, cwbvhG0, [dynOff0]);
        cwbvhPass0.setBindGroup(1, cwbvhG1!);
        cwbvhPass0.dispatchWorkgroupsIndirect(set.args, off64_0);
        cwbvhPass0.end();

        const hitLightPass0 = beginNativeComputePass(encoder, 393, { label: "Refl/HitLight" });
        encodeHybridTexBatches(hitLightPass0, 0);

        hitLightPass0.setPipeline(directEvalHybridPipe!);
        hitLightPass0.setBindGroup(0, directEvalG0, [dynOff0]);
        hitLightPass0.setBindGroup(1, directEvalG1);
        hitLightPass0.dispatchWorkgroupsIndirect(set.args, off64_0);

        hitLightPass0.setPipeline(directShadowPipe!);
        hitLightPass0.setBindGroup(0, directShadowG0, [dynOff0]);
        hitLightPass0.setBindGroup(1, cwbvhG1!);
        hitLightPass0.dispatchWorkgroupsIndirect(set.args, off64_0);

        if (mirrorBouncePipe !== null) {
          hitLightPass0.setPipeline(mirrorBouncePipe);
          hitLightPass0.setBindGroup(0, mirrorBounceG0, [dynOff0]);
          hitLightPass0.setBindGroup(1, cwbvhG1!);
          hitLightPass0.dispatchWorkgroupsIndirect(set.l23Args, reflectionMirrorArgsOffset(0));
        }
        if (pending.revertRoughnessC1) {
          hitLightPass0.setPipeline(shadeCwbvhPipe!);
          hitLightPass0.setBindGroup(0, shadeCwbvhG0, [dynOff0]);
          hitLightPass0.setBindGroup(1, shadeG1);
          hitLightPass0.setBindGroup(2, shadeG2);
          hitLightPass0.setBindGroup(3, shadeG3);
          hitLightPass0.dispatchWorkgroupsIndirect(set.args, off64_0);
        }
        hitLightPass0.end();

        if (!pending.revertRoughnessC1) {
          const shadePass0 = beginNativeComputePass(encoder, 392, { label: "Refl/ShadeWorld" });
          shadePass0.setPipeline(shadeCwbvhPipe!);
          shadePass0.setBindGroup(0, shadeCwbvhG0, [dynOff0]);
          shadePass0.setBindGroup(1, shadeG1);
          shadePass0.setBindGroup(2, shadeG2);
          shadePass0.setBindGroup(3, shadeG3);
          shadePass0.dispatchWorkgroupsIndirect(set.args, off64_0);
          shadePass0.end();
        }

        const traceShadeTailPipe = this.programs.pipelines.traceShadeTail ?? null;
        if (!traceShadeTailPipe) {
          void this.compileStage("traceShadeTail", PipelineCompilationPriority.Background).catch(() => undefined);
        }
        const maxHybridChunks =
          traceShadeTailPipe !== null
            ? Math.min(
                numFastChunks,
                Math.min(15, Math.max(2, Math.ceil((set.capacity.tracePixels * 0.15) / REFL_FAST_CHUNK_SIZE)))
              )
            : numFastChunks;
        if (numFastChunks > 1) {
          const overflowPass = beginNativeComputePass(encoder, 396, { label: "Refl/HitLightOverflow" });
          for (let c = 1; c < maxHybridChunks; c++) {
            const dynOff = (set.capacity.ordinaryChunks + c) * set.capacity.chunkUniformStride;
            const off64 = REFL_CHUNK64_ARGS_OFFSET + c * 16;

            overflowPass.setPipeline(cwbvhHybridPipe!);
            overflowPass.setBindGroup(0, cwbvhG0, [dynOff]);
            overflowPass.setBindGroup(1, cwbvhG1!);
            overflowPass.dispatchWorkgroupsIndirect(set.args, off64);

            if (c < maxTexChunks) {
              encodeHybridTexBatches(overflowPass, c);
            }

            overflowPass.setPipeline(directEvalHybridPipe!);
            overflowPass.setBindGroup(0, directEvalG0, [dynOff]);
            overflowPass.setBindGroup(1, directEvalG1);
            overflowPass.dispatchWorkgroupsIndirect(set.args, off64);

            overflowPass.setPipeline(directShadowPipe!);
            overflowPass.setBindGroup(0, directShadowG0, [dynOff]);
            overflowPass.setBindGroup(1, cwbvhG1!);
            overflowPass.dispatchWorkgroupsIndirect(set.args, off64);

            if (mirrorBouncePipe !== null) {
              overflowPass.setPipeline(mirrorBouncePipe);
              overflowPass.setBindGroup(0, mirrorBounceG0, [dynOff]);
              overflowPass.setBindGroup(1, cwbvhG1!);
              overflowPass.dispatchWorkgroupsIndirect(set.l23Args, reflectionMirrorArgsOffset(c));
            }

            overflowPass.setPipeline(shadeCwbvhPipe!);
            overflowPass.setBindGroup(0, shadeCwbvhG0, [dynOff]);
            overflowPass.setBindGroup(1, shadeG1);
            overflowPass.setBindGroup(2, shadeG2);
            overflowPass.setBindGroup(3, shadeG3);
            overflowPass.dispatchWorkgroupsIndirect(set.args, off64);
          }
          if (traceShadeTailPipe !== null && maxHybridChunks < numFastChunks) {
            const tailG0 = this.groups.create(this.device, {
              layout: this.programs.traceShadeTailG0Layout,
              entries: [
                { binding: 0, resource: { buffer: set.uniform } },
                { binding: 1, resource: { buffer: set.args } },
                { binding: 2, resource: this.view(input.gbufRt2) },
                { binding: 3, resource: this.view(input.depth) },
                { binding: 4, resource: { buffer: input.currentExposure } },
                { binding: 5, resource: { buffer: set.rayAndMissBuf } },
                { binding: 6, resource: { buffer: wf!.surfaceCache.lookupResources.worldUniform } },
                { binding: 7, resource: envSpecView },
                { binding: 8, resource: this.linearSampler }
              ]
            });
            overflowPass.setPipeline(traceShadeTailPipe);
            overflowPass.setBindGroup(0, tailG0);
            overflowPass.setBindGroup(1, cwbvhG1!);
            overflowPass.setBindGroup(2, shadeG3);
            overflowPass.dispatchWorkgroupsIndirect(set.args, REFL_TAIL_ARGS_OFFSET);
          }
          overflowPass.end();
        }
      } else {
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
            { binding: 10, resource: this.view(input.depth) }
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
        const numChunks = set.capacity.ordinaryChunks;
        const cwbvhPass = beginNativeComputePass(encoder, 390, { label: "Refl/TraceCwbvh8" });
        for (let c = 0; c < numChunks; c++) {
          const dynOff = c * set.capacity.chunkUniformStride;
          const off64 = REFL_CHUNK64_ARGS_OFFSET + c * 16;
          const off32 = REFL_CHUNK32_ARGS_OFFSET + c * 16;

          cwbvhPass.setPipeline(cwbvhPipe!);
          cwbvhPass.setBindGroup(0, cwbvhG0, [dynOff]);
          cwbvhPass.setBindGroup(1, cwbvhG1!);
          cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);

          cwbvhPass.setPipeline(resolveAttrsPipe!);
          cwbvhPass.setBindGroup(0, resolveG0, [dynOff]);
          cwbvhPass.setBindGroup(1, resolveG1);
          cwbvhPass.dispatchWorkgroupsIndirect(set.args, off32);

          wf!.materials!.encode(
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
            set.hlTexGeoBytes
          );

          cwbvhPass.setPipeline(directEvalPipe!);
          cwbvhPass.setBindGroup(0, directEvalG0, [dynOff]);
          cwbvhPass.setBindGroup(1, directEvalG1);
          cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);

          cwbvhPass.setPipeline(directShadowPipe!);
          cwbvhPass.setBindGroup(0, directShadowG0, [dynOff]);
          cwbvhPass.setBindGroup(1, cwbvhG1!);
          cwbvhPass.dispatchWorkgroupsIndirect(set.args, off64);

          if (mirrorBouncePipe !== null) {
            cwbvhPass.setPipeline(mirrorBouncePipe);
            cwbvhPass.setBindGroup(0, mirrorBounceG0, [dynOff]);
            cwbvhPass.setBindGroup(1, cwbvhG1!);
            cwbvhPass.dispatchWorkgroupsIndirect(set.l23Args, reflectionMirrorArgsOffset(c));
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
    }

    // ── Pass Scope 3B (Scopes 391/392): Optional World SDF Fallback (when CWBVH-8 absent or revert.m4-roughness-c1) ──
    const cwbvhCapable = this.device.limits.maxStorageBuffersPerShaderStage >= 15 && wf?.shadowQuery != null;
    if (wf !== null && (!cwbvhCapable || pending.revertRoughnessC1)) {
      if (sdfPipe === null) void this.compileStage("traceSdf", PipelineCompilationPriority.Normal).catch(() => undefined);
      if (shadeSdfPipe === undefined) void this.compileStage(shadeSdfStage, PipelineCompilationPriority.Normal).catch(() => undefined);
    }
    if (sdfPipe !== null && shadeSdfPipe !== undefined && wf !== null && (!canRunChunkedCwbvh || pending.revertRoughnessC1)) {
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
          { binding: 8, resource: { buffer: set.hitWorkBuf } }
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
          { binding: 8, resource: this.linearSampler }
        ]
      });
      const shadeSdfPass = beginNativeComputePass(encoder, 392, { label: "Refl/ShadeWorld" });
      shadeSdfPass.setPipeline(shadeSdfPipe);
      shadeSdfPass.setBindGroup(0, shadeSdfG0);
      shadeSdfPass.setBindGroup(1, shadeG1);
      shadeSdfPass.setBindGroup(2, shadeG2);
      shadeSdfPass.setBindGroup(3, shadeG3);
      shadeSdfPass.dispatchWorkgroupsIndirect(set.args, REFL_SDF_ARGS_OFFSET);
      shadeSdfPass.end();
    }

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
        { binding: 11, resource: { buffer: input.gbufClosurePool } }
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
    let secPoolBank: 0 | 1 = write;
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
          { binding: 7, resource: { buffer: input.gbufClosurePool } },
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
          { binding: 7, resource: { buffer: input.gbufClosurePool } },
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

      if (!pending.revertAtrousClearcoat && secAtrous1Pipe && secAtrous2Pipe && secAtrous3Pipe) {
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
            { binding: 7, resource: { buffer: set.hitWorkBuf } }
          ]
        });
        polishPass.setPipeline(secAtrous1Pipe);
        polishPass.setBindGroup(0, secG0);
        polishPass.dispatchWorkgroupsIndirect(set.args, REFL_SEC_DENOISE_ARGS_OFFSET);

        polishPass.setPipeline(secAtrous2Pipe);
        polishPass.setBindGroup(0, secG0);
        polishPass.dispatchWorkgroupsIndirect(set.args, REFL_SEC_DENOISE_ARGS_OFFSET);

        polishPass.setPipeline(secAtrous3Pipe);
        polishPass.setBindGroup(0, secG0);
        polishPass.dispatchWorkgroupsIndirect(set.args, REFL_SEC_DENOISE_ARGS_OFFSET);
        secPoolBank = this.readIndex;
      }
      polishPass.end();
      outRadiance = set.radiance[this.readIndex];
    }

    pending.outRadiance = outRadiance;
    pending.secPoolBank = secPoolBank;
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
      secPoolBank,
      maxAlpha,
      strength,
      allowCoat: input.allowCoat,
      compositeDiagnosticBits: pending.compositeDiagnosticBits,
      frameTag: pending.frameTag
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
    this.submittedPhase = (this.submittedPhase + 1) >>> 0;
    this.lastCommittedTag = pending.frameTag;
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
    const secPoolBank = pending.secPoolBank ?? write;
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
        secPoolBank,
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
      this.releaseResource(this.dummyPrevDepth);
      this.releaseResource(this.dummyCloudParams);
      this.releaseResource(this.dummyCloudBsm);
      this.releaseResource(this.dummyLightGridUniform);
      this.releaseResource(this.dummyLightRecords);
      this.releaseResource(this.dummyLightGridData);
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
