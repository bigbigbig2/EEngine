import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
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
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl,
  reflCwbvhResolveAttrsWgsl,
  reflPrefix64Wgsl,
  reflPrepareWorldArgsWgsl,
  reflShadeScreenWgsl,
  reflShadeWorldWgsl,
  reflTraceHizGeomWgsl,
  reflTraceWorldCwbvh8Wgsl,
  reflTraceWorldSdfWgsl
} from "../../shaders/sssr/sssr_intersect.js";
import { REFL_SPATIAL_POLISH_WGSL, SSSR_TEMPORAL_WGSL } from "../../shaders/sssr/sssr_temporal.js";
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
  REFL_CWBVH_ARGS_OFFSET,
  REFL_CWBVH_GEO_MAT_BYTES,
  REFL_CWBVH_SHADED_BYTES,
  REFL_HIT_LIGHT_MAX_HITS,
  REFL_HITLIGHT_ARGS_OFFSET,
  REFL_HIT_RECORD_BYTES,
  REFL_SCATTER_ARGS_OFFSET,
  REFL_SDF_ARGS_OFFSET,
  REFL_WORLD_SHADE_ARGS_OFFSET,
  resolveSssrMemorySettings,
  SSSR_COUNT_BYTES,
  SSSR_INDIRECT_ARGS_BYTES,
  SSSR_NOISE_BYTES,
  SSSR_SPARSE_DENOISE_ARGS_OFFSET,
  SSSR_TRACE_RAYS_ARGS_OFFSET,
  SSSR_UNIFORM_BYTES,
  SSSR_WORK_SURFACE_BYTES,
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
  readonly statistics: GPUTexture;
  readonly workSurface: GPUBuffer;
  readonly secondaryBase: GPUBuffer;
  readonly workWidth: number;
  readonly workHeight: number;
  readonly rate: 1 | 2 | 4;
  readonly maxAlpha: number;
  readonly strength: number;
  readonly allowCoat: boolean;
  readonly frameTag?: number;
}

export interface HybridReflectionsFrameInput {
  readonly allowCoat: boolean;
  readonly width: number;
  readonly height: number;
  /** Optional Split-MRT RT0 (`rgba8unorm`, diffuse albedo) used for R9 specular-energy dominance weighting. */
  readonly gbufRt0?: GPUTexture;
  readonly gbufRt1: GPUTexture;
  readonly gbufRt2: GPUTexture;
  readonly gbufClosurePool: GPUBuffer;
  readonly gbufFrameIndex: number;
  readonly depth: GPUTexture;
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
  | "traceHiz"
  | "prepareWorldArgs"
  | "traceCwbvh8"
  | "traceSdf"
  | "resolveAttrs1"
  | "resolveAttrs2"
  | "resolveAttrs3"
  | "resolveAttrs4"
  | "directEval"
  | "directShadowOpaque"
  | "directShadowTrans"
  | "shadeScreenNone"
  | "shadeScreenAir"
  | "shadeScreenAirFog"
  | "shadeScreenNoneCache"
  | "shadeScreenAirCache"
  | "shadeScreenAirFogCache"
  | "shadeWorldNone"
  | "shadeWorldAir"
  | "shadeWorldAirFog"
  | "shadeWorldNoneCache"
  | "shadeWorldAirCache"
  | "shadeWorldAirFogCache"
  | "denoise"
  | "spatialPolish";

interface HitLightScratch {
  readonly hitCap: number;
  readonly cwbvhGeoMat: GPUBuffer;
  readonly hitScratch: GPUBuffer;
  readonly hitMats: GPUBuffer;
}

interface Workset {
  readonly capacity: SssrCapacity;
  readonly charge: number;
  gpuBytes: number;
  readonly textures: GPUTexture[];
  readonly buffers: GPUBuffer[];
  readonly uniform: GPUBuffer;
  readonly surfaces: readonly [GPUBuffer, GPUBuffer];
  readonly radiance: readonly [GPUTexture, GPUTexture];
  readonly statistics: readonly [GPUTexture, GPUTexture];
  readonly raw: GPUTexture;
  readonly virtualMotion: GPUTexture;
  readonly denoiseAux: GPUBuffer;
  readonly rayQueueBuf: GPUBuffer;
  readonly secondaryBase: GPUBuffer;
  readonly activeTiles: GPUBuffer;
  readonly counts: GPUBuffer;
  readonly args: GPUBuffer;
  hitLight: HitLightScratch | null;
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
  encoded: boolean;
  attached: boolean;
  outRadiance?: GPUTexture;
  command?: GPUCommandContext;
}

interface HybridReflectionsPrograms {
  readonly classifyG0Layout: GPUBindGroupLayout;
  readonly classifyG1Layout: GPUBindGroupLayout;
  readonly prefixG0Layout: GPUBindGroupLayout;
  readonly scatterG0Layout: GPUBindGroupLayout;
  readonly traceHizG0Layout: GPUBindGroupLayout;
  readonly traceHizG1Layout: GPUBindGroupLayout;
  readonly prepareWorldG0Layout: GPUBindGroupLayout;
  readonly cwbvhG0Layout: GPUBindGroupLayout;
  readonly cwbvhG1Layout: GPUBindGroupLayout;
  readonly resolveAttrsG0Layout: GPUBindGroupLayout;
  readonly resolveAttrsG1Layouts: Readonly<Record<1 | 2 | 3 | 4, GPUBindGroupLayout>>;
  readonly directEvalG0Layout: GPUBindGroupLayout;
  readonly directEvalG1Layout: GPUBindGroupLayout;
  readonly directShadowG0Layout: GPUBindGroupLayout;
  readonly sdfG0Layout: GPUBindGroupLayout;
  readonly sdfG1Layout: GPUBindGroupLayout;
  readonly shadeG0Layout: GPUBindGroupLayout;
  readonly shadeG1CacheLayout: GPUBindGroupLayout;
  readonly shadeG2Layouts: Readonly<Record<OpticalProfile, GPUBindGroupLayout>>;
  readonly shadeG3Layout: GPUBindGroupLayout;
  readonly denoiseG0Layout: GPUBindGroupLayout;
  readonly denoiseG1Layout: GPUBindGroupLayout;
  readonly spatialPolishG0Layout: GPUBindGroupLayout;
  readonly emptyLayout: GPUBindGroupLayout;
  readonly pipelines: Partial<Record<Stage, GPUComputePipeline>>;
  readonly preparation: Map<Stage, Promise<GPUComputePipeline>>;
}

const programsByDevice = new WeakMap<GPUDevice, HybridReflectionsPrograms>();

function shadeScreenStageFor(profile: OpticalProfile, hasSurfaceCache: boolean): Stage {
  if (hasSurfaceCache) {
    return profile === "cloud"
      ? "shadeScreenAirFogCache"
      : profile === "air"
        ? "shadeScreenAirCache"
        : "shadeScreenNoneCache";
  }
  return profile === "cloud" ? "shadeScreenAirFog" : profile === "air" ? "shadeScreenAir" : "shadeScreenNone";
}

function shadeWorldStageFor(profile: OpticalProfile, hasSurfaceCache: boolean): Stage {
  if (hasSurfaceCache) {
    return profile === "cloud"
      ? "shadeWorldAirFogCache"
      : profile === "air"
        ? "shadeWorldAirCache"
        : "shadeWorldNoneCache";
  }
  return profile === "cloud" ? "shadeWorldAirFog" : profile === "air" ? "shadeWorldAir" : "shadeWorldNone";
}

/**
 * Card H/M7 `HybridReflectionsRuntime` (4 Decoupled GPU Scopes: `ClassifyBinSort` [388] -> `TraceGeometry` [184] ->
 * `ShadeHits` [389] -> `Denoise` [185]):
 *   - 64-Bin direction-roughness-depth ray sorting (`256 B` LDS single-pass histogram + scan + scatter).
 *   - Pure geometry traversal (`TraceHizGeom` + `Merged-CWBVH-8` exact triangle trace for `r < 0.25` +
 *     `L0/L1/L2 World SDF` for `0.25 <= r < 0.55`; zero `want_hiz_glint`, zero pre-miss `octFiltered`).
 *   - Split-Regime Dual-Lobe Clearcoat routing (`r_b' >= 0.22` broad base via decoupled `octFiltered + Bitmask-GGX`,
 *     `r_c < 0.22 && r_b' < 0.22` via sparse secondary tile pool).
 *   - Dupuy 2023 Spherical-Cap Bounded GGX VNDF, HPG 2026 compatibility-guided denoise, footprint-driven
 *     history window `N_max(alpha, d_eff, v_virt)`, closed-form 3D Fermat paraxial curvature-velocity Jacobian (`R9`),
 *     variance reactivity (`R4`), off-axis `(T_RH, S_RH)` fog media, and `sky_frac` split (`term_env_spec` vs `term_gi_spec`).
 */
export class HybridReflectionsRuntime {
  private readonly groups = new GpuBindGroupCache(160);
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
  private readonly dummyCwbvhGeoMat: GPUBuffer;
  private readonly dummyCwbvhShaded: GPUBuffer;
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
  private lastMaxAlpha = 0.1225;
  private lastStrength = 0;
  private submittedPhase = 0;
  private lastCommittedTag = 0;
  private staticFrames = 0;
  private pendingStaticFrames = 0;
  private stableMotionFrames = 0;
  private pendingStableMotionFrames = 0;
  private historyKey = "";
  private invalid = true;
  private clearSurfacesPending: [boolean, boolean] = [false, false];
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
    this.noiseTables = device.createBuffer({
      label: "Refl/pinned Sobol and scrambling",
      size: tables.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.track(this.noiseTables, "buffer", tables.byteLength);
    device.queue.writeBuffer(this.noiseTables, 0, tables);
    this.initializationFence = device.queue.onSubmittedWorkDone();
    this.dummyDiagnostic = device.createBuffer({
      label: "Refl/no diagnostic consumer",
      size: 4,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummyDiagnostic, "buffer", 4);
    this.dummySeedView = device.createBuffer({
      label: "Refl/dummy seed view",
      size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
      usage: GPUBufferUsage.UNIFORM
    });
    this.track(this.dummySeedView, "buffer", NATIVE_TEMPORAL_SEED_VIEW_BYTES);
    this.dummyInstanceRevs = device.createBuffer({
      label: "Refl/dummy instance revs",
      size: 16,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummyInstanceRevs, "buffer", 16);
    this.dummySourceInstances = device.createBuffer({
      label: "Refl/dummy source instances",
      size: GPU_INSTANCE_RECORD_STRIDE,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummySourceInstances, "buffer", GPU_INSTANCE_RECORD_STRIDE);
    this.dummyGiOct = device.createTexture({
      label: "Refl/dummy GI oct",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.track(this.dummyGiOct, "texture", 8);
    this.dummyGiOctView = this.dummyGiOct.createView();
    this.dummyGiProbeGeom = device.createBuffer({
      label: "Refl/dummy GI probe geom",
      size: GI_SCREEN_PROBE_GEOMETRY_BYTES,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummyGiProbeGeom, "buffer", GI_SCREEN_PROBE_GEOMETRY_BYTES);
    this.dummyAuthoredEnv = device.createTexture({
      label: "Refl/dummy authored env",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.track(this.dummyAuthoredEnv, "texture", 8);
    this.dummyAuthoredEnvView = this.dummyAuthoredEnv.createView();
    this.dummyRt0 = device.createTexture({
      label: "Refl/dummy RT0",
      size: [1, 1],
      format: OPAQUE_DEFERRED_RT0_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.track(this.dummyRt0, "texture", 4);
    this.dummyCwbvhGeoMat = device.createBuffer({
      label: "Refl/dummy cwbvh geo mat",
      size: REFL_CWBVH_GEO_MAT_BYTES,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummyCwbvhGeoMat, "buffer", REFL_CWBVH_GEO_MAT_BYTES);
    this.dummyCwbvhShaded = device.createBuffer({
      label: "Refl/dummy cwbvh shaded",
      size: REFL_CWBVH_SHADED_BYTES,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummyCwbvhShaded, "buffer", REFL_CWBVH_SHADED_BYTES);
    this.dummyLightGridUniform = device.createBuffer({
      label: "Refl/dummy light grid uniform",
      size: 32,
      usage: GPUBufferUsage.UNIFORM
    });
    this.track(this.dummyLightGridUniform, "buffer", 32);
    this.dummyLightRecords = device.createBuffer({
      label: "Refl/dummy light records",
      size: 64,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummyLightRecords, "buffer", 64);
    this.dummyLightGridData = device.createBuffer({
      label: "Refl/dummy light grid data",
      size: 256,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummyLightGridData, "buffer", 256);
  }

  private static getOrCreatePrograms(device: GPUDevice): HybridReflectionsPrograms {
    let programs = programsByDevice.get(device);
    if (!programs) {
      const classifyG0Layout = device.createBindGroupLayout({
        label: "Refl/classify g0 MRT+closure+depth+noise",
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
        label: "Refl/classify g1 work+hist+clear",
        entries: [
          storage(0, true),
          storage(1, true),
          storage(2, true),
          storage(3, true),
          output(4, "rgba16float"),
          output(5, "rgba16float"),
          output(6, "rgba16float"),
          output(7, "rgba8unorm"),
          storage(8, true),
          storage(9, true)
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
        label: "Refl/traceHiz g0 depth+mrt",
        entries: [
          uniform(0),
          sampled(1, "unfilterable-float"),
          sampled(2, "uint"),
          sampled(3, "depth"),
          sampled(4, "unfilterable-float")
        ]
      });
      const traceHizG1Layout = device.createBindGroupLayout({
        label: "Refl/traceHiz g1 queues",
        entries: [
          storage(0, false),
          storage(1, false),
          storage(2, true),
          storage(3, true),
          uniform(4),
          storage(5, false)
        ]
      });
      const prepareWorldG0Layout = device.createBindGroupLayout({
        label: "Refl/prepareWorldArgs g0",
        entries: [uniform(0), storage(1, false), storage(2, true)]
      });
      const cwbvhG0Layout = device.createBindGroupLayout({
        label: "Refl/traceCwbvh8 g0",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          storage(3, true),
          storage(4, true),
          sampled(5, "uint"),
          storage(6, false),
          storage(7, true)
        ]
      });
      const resolveAttrsG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight resolveAttrs g0",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          storage(6, false),
          storage(7, true),
          sampled(8, "unfilterable-float"),
          sampled(9, "uint")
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
        label: "Refl/hitLight directEval g0",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          storage(6, false),
          storage(7, true),
          storage(8, true),
          sampled(9, "uint")
        ]
      });
      const directEvalG1Layout = device.createBindGroupLayout({
        label: "Refl/hitLight directEval g1",
        entries: [uniform(0), uniform(1), storage(2, false), storage(3, false)]
      });
      const directShadowG0Layout = device.createBindGroupLayout({
        label: "Refl/hitLight directShadow g0",
        entries: [uniform(0), uniform(1), storage(2, false), storage(3, true)]
      });
      const cwbvhG1Layout = device.createBindGroupLayout({
        label: "Refl/traceCwbvh8 g1 inline shadow group",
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
      const sdfG0Layout = device.createBindGroupLayout({
        label: "Refl/traceSdf g0 world sdf",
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
        label: "Refl/traceSdf g1 queues",
        entries: [
          uniform(0),
          uniform(1),
          storage(2, false),
          storage(3, false),
          storage(4, true),
          sampled(5, "uint"),
          storage(6, false)
        ]
      });
      const shadeG0Layout = device.createBindGroupLayout({
        label: "Refl/shade g0",
        entries: [
          uniform(0),
          sampled(1, "uint"),
          sampled(2, "depth"),
          sampled(3, "uint"),
          storage(4, false),
          storage(5, false),
          storage(6, false),
          uniform(7),
          sampled(8, "float"),
          sampled(9, "unfilterable-float"),
          { binding: 10, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          sampled(11, "unfilterable-float"),
          storage(12, false)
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
        entries: [output(0, "rgba16float"), storage(1, true), storage(2, true), storage(3, true)]
      });
      const denoiseG0Layout = device.createBindGroupLayout({
        label: "Refl/denoise g0",
        entries: [
          uniform(0),
          storage(1, false),
          storage(2, false),
          storage(3, false),
          sampled(4, "uint"),
          sampled(5, "uint"),
          storage(6, false),
          sampled(7, "unfilterable-float"),
          sampled(8, "unfilterable-float")
        ]
      });
      const denoiseG1Layout = device.createBindGroupLayout({
        label: "Refl/denoise g1",
        entries: [
          sampled(0, "unfilterable-float"),
          sampled(1, "unfilterable-float"),
          sampled(2, "unfilterable-float"),
          storage(3, false),
          sampled(4, "uint"),
          output(5, "rgba16float"),
          output(6, "rgba8unorm"),
          output(7, "rgba16float"),
          storage(8, true),
          storage(9, false),
          uniform(10),
          uniform(11),
          storage(12, false),
          storage(13, false),
          storage(14, true)
        ]
      });
      const spatialPolishG0Layout = device.createBindGroupLayout({
        label: "Refl/spatialPolish g0",
        entries: [
          uniform(0),
          storage(1, false),
          storage(2, false),
          uniform(3),
          sampled(4, "unfilterable-float"),
          output(5, "rgba16float")
        ]
      });
      const emptyLayout = device.createBindGroupLayout({
        label: "Refl/empty group layout",
        entries: []
      });
      programs = {
        classifyG0Layout,
        classifyG1Layout,
        prefixG0Layout,
        scatterG0Layout,
        traceHizG0Layout,
        traceHizG1Layout,
        prepareWorldG0Layout,
        cwbvhG0Layout,
        cwbvhG1Layout,
        resolveAttrsG0Layout,
        resolveAttrsG1Layouts,
        directEvalG0Layout,
        directEvalG1Layout,
        directShadowG0Layout,
        sdfG0Layout,
        sdfG1Layout,
        shadeG0Layout,
        shadeG1CacheLayout,
        shadeG2Layouts,
        shadeG3Layout,
        denoiseG0Layout,
        denoiseG1Layout,
        spatialPolishG0Layout,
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

  private compileStage(stage: Stage): Promise<GPUComputePipeline> {
    const existing = this.programs.pipelines[stage];
    if (existing) {
      return Promise.resolve(existing);
    }
    let pending = this.programs.preparation.get(stage);
    if (!pending) {
      let code: string;
      let layout: GPUPipelineLayout | "auto" = "auto";
      switch (stage) {
        case "classify":
          code = reflClassifyBinHistWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.classifyG0Layout, this.programs.classifyG1Layout]
          });
          break;
        case "prefix64":
          code = reflPrefix64Wgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.prefixG0Layout]
          });
          break;
        case "scatter":
          code = reflBinScatterWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.scatterG0Layout]
          });
          break;
        case "traceHiz":
          code = reflTraceHizGeomWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.traceHizG0Layout, this.programs.traceHizG1Layout]
          });
          break;
        case "prepareWorldArgs":
          code = reflPrepareWorldArgsWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.prepareWorldG0Layout]
          });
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
            bindGroupLayouts: [
              this.programs.resolveAttrsG0Layout,
              this.programs.resolveAttrsG1Layouts[bankCount]
            ]
          });
          break;
        }
        case "directEval":
          code = reflCwbvhDirectEvalWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.directEvalG0Layout, this.programs.directEvalG1Layout]
          });
          break;
        case "directShadowOpaque":
        case "directShadowTrans":
          code = reflCwbvhDirectShadowWgsl(stage === "directShadowTrans");
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.directShadowG0Layout, this.programs.cwbvhG1Layout]
          });
          break;
        case "shadeScreenNone":
        case "shadeScreenAir":
        case "shadeScreenAirFog":
        case "shadeScreenNoneCache":
        case "shadeScreenAirCache":
        case "shadeScreenAirFogCache":
        case "shadeWorldNone":
        case "shadeWorldAir":
        case "shadeWorldAirFog":
        case "shadeWorldNoneCache":
        case "shadeWorldAirCache":
        case "shadeWorldAirFogCache": {
          const isWorld = stage.startsWith("shadeWorld");
          const hasCache = stage.endsWith("Cache");
          const hasFog = stage.includes("AirFog");
          const hasAir = hasFog || stage.includes("Air");
          const profile: OpticalProfile = hasFog ? "cloud" : hasAir ? "air" : "none";
          code = isWorld
            ? reflShadeWorldWgsl(hasAir, hasFog, hasCache)
            : reflShadeScreenWgsl(hasAir, hasFog, hasCache);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              this.programs.shadeG0Layout,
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
        case "spatialPolish":
          code = REFL_SPATIAL_POLISH_WGSL;
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.spatialPolishG0Layout]
          });
          break;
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
          `HybridRefl/${stage}`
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

  /** Scene optical profile changes are prepared before frame admission. */
  prepareOpticalProfile(profile: OpticalProfile): Promise<void> {
    let pending = this.opticalPreparation.get(profile);
    if (!pending) {
      const stages: Stage[] = [
        "classify",
        "prefix64",
        "scatter",
        "traceHiz",
        "prepareWorldArgs",
        shadeScreenStageFor(profile, false),
        shadeWorldStageFor(profile, false),
        "denoise",
        "spatialPolish"
      ];
      if (this.device.limits.maxStorageBuffersPerShaderStage >= 15) {
        stages.push(
          "traceCwbvh8",
          "traceSdf",
          "resolveAttrs1",
          "directEval",
          "directShadowOpaque",
          shadeScreenStageFor(profile, true),
          shadeWorldStageFor(profile, true)
        );
      } else if (this.device.limits.maxStorageBuffersPerShaderStage >= 8) {
        stages.push("traceSdf");
      }
      pending = Promise.all(stages.map((stage) => this.compileStage(stage))).then(() => undefined);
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
      active.capacity.rate !== capacity.rate;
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
    const historyKey = `${screenSpaceReflectionsHistoryKey(settings)}|coat:${Number(input.allowCoat)}`;
    let set = this.active;
    if (
      !set ||
      set.capacity.width !== input.width ||
      set.capacity.height !== input.height ||
      set.capacity.rate !== capacity.rate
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
        input.capture.texture.format !== "rgba16float" ||
        input.capture.texture.depthOrArrayLayers !== 1 ||
        input.capture.texture.sampleCount !== 1 ||
        !["raw", "reprojected"].includes(input.capture.mode) ||
        input.capture.texture.mipLevelCount !== 1 ||
        (input.capture.texture.usage & (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING)) !==
          (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING))
    ) {
      throw new RangeError("Refl signal capture requires a complete work-sized rgba16float texture");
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
    const { input, set, historyValid, maxAlpha, strength } = pending;
    const uints = this.scratchU32;
    const floats = this.scratchF32;
    const worldCaps = this.worldTraceCapabilities(input);
    const hasGi = input.gi !== null && input.gi !== undefined;
    const hasFog = Boolean(input.atmosphere && input.fog?.enabled);
    const worldFlags =
      (worldCaps.sdfPipe !== null ? 1 : 0) |
      (worldCaps.cwbvhPipe !== null && pending.command !== undefined ? 2 : 0);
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

    // 0: dimensions (width, height, last_depth_mip, gbuf_frame_index)
    uints.set([input.width, input.height, set.capacity.mipCount - 1, input.gbufFrameIndex >>> 0], 0);
    // 4: settings (max_alpha, world_thickness, stability, strength)
    floats.set(
      [
        maxAlpha,
        input.settings.thicknessMeters / input.settings.metersPerWorldUnit,
        input.settings.temporalStability,
        strength
      ],
      4
    );
    // 8: state (phase, has_prev_lit, history_valid, diagnostic_mode)
    uints.set(
      [this.submittedPhase, Number(input.prevLit.valid), Number(historyValid), diagCode],
      8
    );
    // 12: capacity (tiles_x, max_groups_axis, hiz_max_steps = 28 full / 48 low, ray_queue_cap)
    uints.set(
      [
        set.capacity.tilesX,
        this.device.limits.maxComputeWorkgroupsPerDimension,
        set.capacity.rate === 1 ? 28 : 48,
        set.capacity.rayQueueCapacity
      ],
      12
    );
    // 16: physical (meters_per_world, allow_coat, gi_active, world_trace_flags)
    floats.set(
      [
        input.settings.metersPerWorldUnit,
        input.allowCoat ? 1 : 0,
        hasGi ? 1 : 0,
        worldFlags
      ],
      16
    );
    let cameraStatic = historyValid;
    let gentleMotion = false;
    if (historyValid) {
      const v = input.camera.view;
      const p = this.previousView;
      for (let index = 0; index < 16; index++) {
        if (Math.abs((v[index] ?? 0) - p[index]!) > 1e-5) {
          cameraStatic = false;
          break;
        }
      }
      if (!cameraStatic) {
        const v0 = v[0] ?? 0, v1 = v[1] ?? 0, v2 = v[2] ?? 0;
        const v4 = v[4] ?? 0, v5 = v[5] ?? 0, v6 = v[6] ?? 0;
        const v8 = v[8] ?? 0, v9 = v[9] ?? 0, v10 = v[10] ?? 0;
        const v12 = v[12] ?? 0, v13 = v[13] ?? 0, v14 = v[14] ?? 0;
        const p0 = p[0]!, p1 = p[1]!, p2 = p[2]!;
        const p4 = p[4]!, p5 = p[5]!, p6 = p[6]!;
        const p8 = p[8]!, p9 = p[9]!, p10 = p[10]!;
        const p12 = p[12]!, p13 = p[13]!, p14 = p[14]!;
        const rotTrace =
          v0 * p0 + v1 * p1 + v2 * p2 +
          v4 * p4 + v5 * p5 + v6 * p6 +
          v8 * p8 + v9 * p9 + v10 * p10;
        const cosAngle = (rotTrace - 1) * 0.5;
        const ex = -(v12 * v0 + v13 * v1 + v14 * v2);
        const ey = -(v12 * v4 + v13 * v5 + v14 * v6);
        const ez = -(v12 * v8 + v13 * v9 + v14 * v10);
        const px = -(p12 * p0 + p13 * p1 + p14 * p2);
        const py = -(p12 * p4 + p13 * p5 + p14 * p6);
        const pz = -(p12 * p8 + p13 * p9 + p14 * p10);
        const distSq = (ex - px) * (ex - px) + (ey - py) * (ey - py) + (ez - pz) * (ez - pz);
        gentleMotion = cosAngle > 0.9985 && distSq < 0.30 * 0.30;
      }
    }
    this.pendingStaticFrames = cameraStatic ? Math.min(this.staticFrames + 1, 16) : 0;
    this.pendingStableMotionFrames =
      cameraStatic || gentleMotion ? Math.min(this.stableMotionFrames + 1, 16) : 0;
    const minStaticForChecker = set.capacity.rate === 1 ? 2 : 8;
    const useCheckerboard =
      (this.pendingStaticFrames >= minStaticForChecker ||
        (gentleMotion && this.pendingStableMotionFrames >= 4)) &&
      historyValid &&
      !input.diagnostic &&
      input.capture?.mode !== "raw" &&
      set.capacity.workWidth >= 16 &&
      !captureAmortizationOff("sssr.checkerboard");
    const forceClearIneligible = Boolean(input.capture || input.diagnostic);
    const revertReflHitLighting = captureAmortizationOff("revert.refl-hit-lighting");
    const disableHlEmissive = captureAmortizationOff("revert.p1-hl-emissive");
    const disableHlSun = captureAmortizationOff("revert.p1-hl-sun");
    const disableHlLocal = captureAmortizationOff("revert.p1-hl-local");
    const disableHlIndirect = captureAmortizationOff("revert.p1-hl-indirect");
    const packedWorkFlags =
      ((hasFog ? 1 : 0) |
        (useCheckerboard ? 2 : 0) |
        (forceClearIneligible ? 4 : 0) |
        (revertReflHitLighting ? 8 : 0) |
        (disableHlEmissive ? 16 : 0) |
        (disableHlSun ? 32 : 0) |
        (disableHlLocal ? 64 : 0) |
        (disableHlIndirect ? 128 : 0) |
        ((pending.frameTag & 0xfff) << 8) |
        ((pending.prevFrameTag & 0xfff) << 20)) >>>
      0;
    uints.set(
      [
        set.capacity.workWidth,
        set.capacity.workHeight,
        set.capacity.rate,
        packedWorkFlags
      ],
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
    const texture = (name: string, format: GPUTextureFormat): GPUTexture => {
      const resource = this.device.createTexture({
        label: `HybridRefl/${name}`,
        size: [capacity.workWidth, capacity.workHeight],
        format,
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC |
          (format === "rgba16float" ? GPUTextureUsage.COPY_DST : 0)
      });
      textures.push(resource);
      this.track(
        resource,
        "texture",
        estimateTextureBytes({
          format,
          width: capacity.workWidth,
          height: capacity.workHeight,
          depthOrArrayLayers: 1,
          mipLevelCount: 1
        })
      );
      return resource;
    };
    const buffer = (name: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const resource = this.device.createBuffer({ label: `HybridRefl/${name}`, size, usage });
      buffers.push(resource);
      this.track(resource, "buffer", size);
      return resource;
    };
    try {
      const radiance: readonly [GPUTexture, GPUTexture] = [
        texture("history/radiance0", "rgba16float"),
        texture("history/radiance1", "rgba16float")
      ];
      const statistics: readonly [GPUTexture, GPUTexture] = [
        texture("history/statistics0", "rgba8unorm"),
        texture("history/statistics1", "rgba8unorm")
      ];
      const surfaces: readonly [GPUBuffer, GPUBuffer] = [
        buffer(
          "work surface 0",
          capacity.workPixels * SSSR_WORK_SURFACE_BYTES,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
        ),
        buffer(
          "work surface 1",
          capacity.workPixels * SSSR_WORK_SURFACE_BYTES,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
        )
      ];
      const uniform = buffer(
        "frame constants",
        SSSR_UNIFORM_BYTES,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const raw = texture("raw", "rgba16float");
      const virtualMotion = texture("virtual motion R9/R4", "rgba16float");
      const denoiseAux = buffer(
        "denoise aux (kappa+dist+inst+sky)",
        Math.max(1, capacity.workPixels) * 8,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const rayQueueBuf = buffer(
        "64-bin ray + 8B hit + world miss queue",
        capacity.rayQueueCapacity * (4 + REFL_HIT_RECORD_BYTES + 4),
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const secondaryBase = buffer(
        "sparse dual-sharp base pool + sky_frac",
        capacity.secondaryLayout.totalBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      const secHeader = new Uint32Array([
        capacity.workWidth,
        capacity.workHeight,
        capacity.tilesX,
        capacity.secondaryLayout.maxSecondaryTiles
      ]);
      this.device.queue.writeBuffer(secondaryBase, 0, secHeader);
      const activeTiles = buffer(
        "active tile list",
        Math.max(1, capacity.tiles) * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const counts = buffer(
        "64-bin counters & cursors",
        SSSR_COUNT_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const args = buffer(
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
        surfaces,
        uniform,
        raw,
        virtualMotion,
        denoiseAux,
        rayQueueBuf,
        secondaryBase,
        activeTiles,
        counts,
        args,
        hitLight: null
      };
    } catch (error) {
      for (const resource of [...textures, ...buffers]) {
        this.releaseResource(resource);
      }
      throw error;
    }
  }

  private ensureHitLightScratch(set: Workset, materialCapacity: number): HitLightScratch | null {
    if (set.hitLight !== null) {
      if (set.hitLight.hitCap <= materialCapacity) {
        return set.hitLight;
      }
      return null;
    }
    const hitCap = Math.min(set.capacity.rayQueueCapacity, REFL_HIT_LIGHT_MAX_HITS, materialCapacity);
    if (hitCap < 1) {
      return null;
    }
    const maxBinding = Math.min(
      this.device.limits.maxBufferSize,
      this.device.limits.maxStorageBufferBindingSize
    );
    const geoMatBytes = hitCap * REFL_CWBVH_GEO_MAT_BYTES;
    const hitScratchBytes = Math.max(hitCap * GI_SCENE_HIT_BYTES, hitCap * REFL_CWBVH_SHADED_BYTES);
    const hitMatsBytes = hitCap * GI_SCENE_MATERIAL_BYTES;
    if (Math.max(geoMatBytes, hitScratchBytes, hitMatsBytes) > maxBinding) {
      return null;
    }
    const created: GPUBuffer[] = [];
    try {
      const alloc = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
        const buf = this.device.createBuffer({ label: `Refl/HitLight ${label}`, size, usage });
        this.track(buf, "buffer", size);
        created.push(buf);
        return buf;
      };
      const cwbvhGeoMat = alloc("cwbvh geo/mat 16B", geoMatBytes, GPUBufferUsage.STORAGE);
      const hitScratch = alloc("GiSceneHit + Shaded 32B", hitScratchBytes, GPUBufferUsage.STORAGE);
      const hitMats = alloc("GiSceneMaterial 48B", hitMatsBytes, GPUBufferUsage.STORAGE);
      for (const buf of created) {
        set.buffers.push(buf);
        set.gpuBytes += buf.size;
      }
      set.hitLight = {
        hitCap,
        cwbvhGeoMat,
        hitScratch,
        hitMats
      };
      return set.hitLight;
    } catch {
      for (const buf of created) {
        this.releaseResource(buf);
      }
      return null;
    }
  }

  attach(command: GPUCommandContext): void {
    const pending = this.requirePending();
    if (pending.attached || command.closed) {
      throw new Error("Hybrid Reflections command attachment must be unique and open");
    }
    pending.attached = true;
    pending.command = command;
    // Update physical.w world_trace_flags now that command is attached for CWBVH-8 TLAS!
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
    const debug = {
      buffer: diagnostic,
      size: input.diagnostic ? set.capacity.workPixels * 4 : 4
    };
    encoder.clearBuffer(set.counts);
    if (
      this.clearSurfacesPending[write] ||
      ((pending.frameTag === 1 || pending.frameTag === 2) && this.submittedPhase >= 2)
    ) {
      encoder.clearBuffer(set.surfaces[write]);
    }

    const opticalProfile: OpticalProfile =
      input.atmosphere && input.fog?.enabled
        ? "cloud"
        : input.atmosphere
          ? "air"
          : "none";
    const worldCaps = this.worldTraceCapabilities(input);
    const wf = input.gi?.worldFallback ?? null;
    const useSurfaceCache =
      wf !== null &&
      worldCaps.hasSurfaceCache &&
      this.programs.pipelines[shadeScreenStageFor(opticalProfile, true)] !== undefined &&
      this.programs.pipelines[shadeWorldStageFor(opticalProfile, true)] !== undefined;
    const shadeScreenStage = shadeScreenStageFor(opticalProfile, useSurfaceCache);
    const shadeWorldStage = shadeWorldStageFor(opticalProfile, useSurfaceCache);
    if (wf !== null && worldCaps.hasSurfaceCache && !useSurfaceCache) {
      void this.compileStage(shadeScreenStageFor(opticalProfile, true));
      void this.compileStage(shadeWorldStageFor(opticalProfile, true));
    }

    const classifyPipe = this.programs.pipelines.classify;
    const prefixPipe = this.programs.pipelines.prefix64;
    const scatterPipe = this.programs.pipelines.scatter;
    const traceHizPipe = this.programs.pipelines.traceHiz;
    const prepareWorldPipe = this.programs.pipelines.prepareWorldArgs;
    const shadeScreenPipe = this.programs.pipelines[shadeScreenStage];
    const shadeWorldPipe = this.programs.pipelines[shadeWorldStage];
    const denoisePipe = this.programs.pipelines.denoise;
    if (
      !classifyPipe ||
      !prefixPipe ||
      !scatterPipe ||
      !traceHizPipe ||
      !prepareWorldPipe ||
      !shadeScreenPipe ||
      !shadeWorldPipe ||
      !denoisePipe
    ) {
      throw new Error(`Hybrid Reflections pipeline ${shadeScreenStage}/${shadeWorldStage} was not prepared`);
    }

    // ── Pass Scope 1 (Scope 388): Refl/ClassifyBinSort (Classify+Curvature -> Prefix64 -> 64-Bin Scatter) ──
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
        { binding: 0, resource: { buffer: set.surfaces[write] } },
        { binding: 1, resource: { buffer: set.activeTiles } },
        { binding: 2, resource: { buffer: set.denoiseAux } },
        { binding: 3, resource: { buffer: set.counts } },
        { binding: 4, resource: this.view(set.raw) },
        { binding: 5, resource: this.view(set.virtualMotion) },
        { binding: 6, resource: this.view(set.radiance[write]) },
        { binding: 7, resource: this.view(set.statistics[write]) },
        { binding: 8, resource: { buffer: set.secondaryBase } },
        { binding: 9, resource: debug }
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
        { binding: 3, resource: { buffer: set.denoiseAux } },
        { binding: 4, resource: { buffer: set.counts } },
        { binding: 5, resource: { buffer: set.rayQueueBuf } }
      ]
    });

    const classifyPass = beginNativeComputePass(encoder, 388, { label: "Refl/ClassifyBinSort" });
    classifyPass.setPipeline(classifyPipe);
    classifyPass.setBindGroup(0, classifyG0);
    classifyPass.setBindGroup(1, classifyG1);
    classifyPass.dispatchWorkgroups(set.capacity.tilesX, set.capacity.tilesY);

    classifyPass.setPipeline(prefixPipe);
    classifyPass.setBindGroup(0, prefixG0);
    classifyPass.dispatchWorkgroups(1, 1, 1);

    classifyPass.setPipeline(scatterPipe);
    classifyPass.setBindGroup(0, scatterG0);
    classifyPass.dispatchWorkgroupsIndirect(set.args, REFL_SCATTER_ARGS_OFFSET);
    classifyPass.end();

    // ── Pass Scope 2 (Scope 184): Refl/TraceGeometry (Pure Hi-Z -> CWBVH-8 Sharp -> World SDF Mid-Rough) ──
    const cwbvhPipe =
      wf !== null && pending.command !== undefined ? worldCaps.cwbvhPipe : null;
    const cwbvhG1 =
      cwbvhPipe !== null && wf?.shadowQuery && pending.command !== undefined
        ? wf.shadowQuery.encodeInlineShadowGroup(pending.command, this.programs.cwbvhG1Layout)
        : null;
    const sdfPipe = wf !== null ? worldCaps.sdfPipe : null;

    const traceHizG0 = this.groups.create(this.device, {
      layout: this.programs.traceHizG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: this.view(input.gbufRt1) },
        { binding: 2, resource: this.view(input.gbufRt2) },
        { binding: 3, resource: this.view(input.depth) },
        { binding: 4, resource: this.view(input.nearestDepth) }
      ]
    });
    const traceHizG1 = this.groups.create(this.device, {
      layout: this.programs.traceHizG1Layout,
      entries: [
        { binding: 0, resource: { buffer: set.surfaces[write] } },
        { binding: 1, resource: { buffer: set.denoiseAux } },
        { binding: 2, resource: { buffer: set.rayQueueBuf } },
        { binding: 3, resource: { buffer: set.counts } },
        { binding: 4, resource: { buffer: set.args } },
        { binding: 5, resource: { buffer: set.secondaryBase } }
      ]
    });

    const traceHizPass = beginNativeComputePass(encoder, 184, { label: "Refl/TraceHiz" });
    traceHizPass.setPipeline(traceHizPipe);
    traceHizPass.setBindGroup(0, traceHizG0);
    traceHizPass.setBindGroup(1, traceHizG1);
    traceHizPass.dispatchWorkgroupsIndirect(set.args, SSSR_TRACE_RAYS_ARGS_OFFSET);

    if ((cwbvhPipe !== null && cwbvhG1 !== null) || sdfPipe !== null) {
      const prepWorldG0 = this.groups.create(this.device, {
        layout: this.programs.prepareWorldG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.counts } },
          { binding: 2, resource: { buffer: set.args } }
        ]
      });
      traceHizPass.setPipeline(prepareWorldPipe);
      traceHizPass.setBindGroup(0, prepWorldG0);
      traceHizPass.dispatchWorkgroups(1, 1, 1);
    }
    traceHizPass.end();

    const geoAttrs = wf?.shadowQuery?.geometryAttributeResources ?? null;
    const bankCount =
      geoAttrs !== null && geoAttrs.bankCount >= 1 && geoAttrs.bankCount <= 4
        ? (geoAttrs.bankCount as 1 | 2 | 3 | 4)
        : null;
    const resolveAttrsStage: Stage | null = bankCount !== null ? (`resolveAttrs${bankCount}` as Stage) : null;
    const shadowStage: Stage = wf?.shadowQuery?.hasTransparentShadowCasters
      ? "directShadowTrans"
      : "directShadowOpaque";
    let resolveAttrsPipe: GPUComputePipeline | null = null;
    let directEvalPipe: GPUComputePipeline | null = null;
    let directShadowPipe: GPUComputePipeline | null = null;
    if (
      cwbvhPipe !== null &&
      cwbvhG1 !== null &&
      wf !== null &&
      wf.materials !== null &&
      wf.materials !== undefined &&
      geoAttrs !== null &&
      resolveAttrsStage !== null &&
      pending.command !== undefined &&
      this.device.limits.maxStorageBuffersPerShaderStage >= 15
    ) {
      resolveAttrsPipe = this.programs.pipelines[resolveAttrsStage] ?? null;
      directEvalPipe = this.programs.pipelines.directEval ?? null;
      directShadowPipe = this.programs.pipelines[shadowStage] ?? null;
      if (!resolveAttrsPipe) {
        void this.compileStage(resolveAttrsStage);
      }
      if (!directEvalPipe) {
        void this.compileStage("directEval");
      }
      if (!directShadowPipe) {
        void this.compileStage(shadowStage);
      }
    }
    const vtFeedback =
      wf?.materials?.virtual && pending.command
        ? wf.acquireVtQueryFeedback?.(pending.command)
        : undefined;
    const revertP1HitLight = captureAmortizationOff("revert.p1-refl-hit-light");
    const canRunHitLight =
      !revertP1HitLight &&
      resolveAttrsPipe !== null &&
      directEvalPipe !== null &&
      directShadowPipe !== null &&
      wf !== null &&
      wf.materials !== null &&
      wf.materials !== undefined &&
      geoAttrs !== null &&
      bankCount !== null &&
      pending.command !== undefined &&
      (!wf.materials.virtual || vtFeedback !== undefined);
    const hlScratch = canRunHitLight
      ? this.ensureHitLightScratch(set, wf!.materials!.hitCapacity)
      : null;

    if (cwbvhPipe !== null && cwbvhG1 !== null) {
      const cwbvhG0 = this.groups.create(this.device, {
        layout: this.programs.cwbvhG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: { buffer: set.surfaces[write] } },
          { binding: 3, resource: { buffer: set.denoiseAux } },
          { binding: 4, resource: { buffer: set.rayQueueBuf } },
          { binding: 5, resource: this.view(input.gbufRt2) },
          { binding: 6, resource: { buffer: set.secondaryBase } },
          { binding: 7, resource: { buffer: hlScratch ? hlScratch.cwbvhGeoMat : this.dummyCwbvhGeoMat } }
        ]
      });
      const cwbvhPass = beginNativeComputePass(encoder, 390, { label: "Refl/TraceCwbvh8" });
      cwbvhPass.setPipeline(cwbvhPipe);
      cwbvhPass.setBindGroup(0, cwbvhG0);
      cwbvhPass.setBindGroup(1, cwbvhG1);
      cwbvhPass.dispatchWorkgroupsIndirect(set.args, REFL_CWBVH_ARGS_OFFSET);
      cwbvhPass.end();
    }

    // ── Pass Scope 393: Refl/HitLight (Single-Chunk V5 Attr Decode -> GiSceneMaterials -> Fused Pack+DirectEval+Shadow) ──
    if (hlScratch !== null && canRunHitLight) {
      const resolveG1Entries: GPUBindGroupEntry[] = [
        ...geoAttrs!.banks.slice(0, bankCount!).map((buffer, binding) => ({ binding, resource: { buffer } })),
        { binding: 4, resource: { buffer: geoAttrs!.directories } },
        { binding: 5, resource: { buffer: geoAttrs!.transforms } },
        { binding: 6, resource: { buffer: geoAttrs!.sourceSnapshot } }
      ];
      const resolveG1 = this.groups.create(this.device, {
        layout: this.programs.resolveAttrsG1Layouts[bankCount!],
        entries: resolveG1Entries
      });
      const resolveG0 = this.groups.create(this.device, {
        layout: this.programs.resolveAttrsG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: { buffer: set.surfaces[write] } },
          { binding: 3, resource: { buffer: set.denoiseAux } },
          { binding: 4, resource: { buffer: set.rayQueueBuf } },
          { binding: 5, resource: { buffer: set.secondaryBase } },
          { binding: 6, resource: { buffer: hlScratch.cwbvhGeoMat } },
          { binding: 7, resource: { buffer: hlScratch.hitScratch, size: hlScratch.hitCap * GI_SCENE_HIT_BYTES } },
          { binding: 8, resource: this.view(input.gbufRt1) },
          { binding: 9, resource: this.view(input.gbufRt2) }
        ]
      });
      const resolvePass = beginNativeComputePass(encoder, 393, { label: "Refl/HitLight" });
      resolvePass.setPipeline(resolveAttrsPipe!);
      resolvePass.setBindGroup(0, resolveG0);
      resolvePass.setBindGroup(1, resolveG1);
      resolvePass.dispatchWorkgroupsIndirect(set.args, REFL_HITLIGHT_ARGS_OFFSET);
      resolvePass.end();

      wf!.materials!.encode(
        pending.command!,
        hlScratch.hitScratch,
        hlScratch.hitMats,
        false,
        vtFeedback,
        hlScratch.hitCap,
        undefined,
        set.args,
        REFL_HITLIGHT_ARGS_OFFSET,
        393,
        "Refl/HitLight"
      );

      const directBufSize = hlScratch.hitCap * REFL_CWBVH_SHADED_BYTES;
      const lightGrid = wf!.lightGrid ?? null;
      const directEvalG0 = this.groups.create(this.device, {
        layout: this.programs.directEvalG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: { buffer: set.surfaces[write] } },
          { binding: 3, resource: { buffer: set.denoiseAux } },
          { binding: 4, resource: { buffer: set.rayQueueBuf } },
          { binding: 5, resource: { buffer: set.secondaryBase } },
          { binding: 6, resource: { buffer: hlScratch.hitMats } },
          { binding: 7, resource: { buffer: hlScratch.cwbvhGeoMat } },
          { binding: 8, resource: { buffer: hlScratch.hitScratch, size: directBufSize } },
          { binding: 9, resource: this.view(input.gbufRt2) }
        ]
      });
      const directEvalG1 = this.groups.create(this.device, {
        layout: this.programs.directEvalG1Layout,
        entries: [
          { binding: 0, resource: { buffer: wf!.surfaceCache.lookupResources.worldUniform } },
          { binding: 1, resource: { buffer: lightGrid ? lightGrid.uniform : this.dummyLightGridUniform } },
          { binding: 2, resource: { buffer: lightGrid ? lightGrid.records : this.dummyLightRecords } },
          { binding: 3, resource: { buffer: lightGrid ? lightGrid.gridData : this.dummyLightGridData } }
        ]
      });
      const directShadowG0 = this.groups.create(this.device, {
        layout: this.programs.directShadowG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.args } },
          { binding: 1, resource: { buffer: wf!.surfaceCache.lookupResources.worldUniform } },
          { binding: 2, resource: { buffer: hlScratch.cwbvhGeoMat } },
          { binding: 3, resource: { buffer: hlScratch.hitScratch, size: directBufSize } }
        ]
      });
      const directPass = beginNativeComputePass(encoder, 393, { label: "Refl/HitLight" });
      directPass.setPipeline(directEvalPipe!);
      directPass.setBindGroup(0, directEvalG0);
      directPass.setBindGroup(1, directEvalG1);
      directPass.dispatchWorkgroupsIndirect(set.args, REFL_CWBVH_ARGS_OFFSET);
      directPass.setPipeline(directShadowPipe!);
      directPass.setBindGroup(0, directShadowG0);
      directPass.setBindGroup(1, cwbvhG1!);
      directPass.dispatchWorkgroupsIndirect(set.args, REFL_CWBVH_ARGS_OFFSET);
      directPass.end();
    }

    if (sdfPipe !== null && wf !== null) {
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
          { binding: 2, resource: { buffer: set.surfaces[write] } },
          { binding: 3, resource: { buffer: set.denoiseAux } },
          { binding: 4, resource: { buffer: set.rayQueueBuf } },
          { binding: 5, resource: this.view(input.gbufRt2) },
          { binding: 6, resource: { buffer: set.secondaryBase } }
        ]
      });
      const sdfPass = beginNativeComputePass(encoder, 391, { label: "Refl/TraceSdf" });
      sdfPass.setPipeline(sdfPipe);
      sdfPass.setBindGroup(0, sdfG0);
      sdfPass.setBindGroup(1, sdfG1);
      sdfPass.dispatchWorkgroupsIndirect(set.args, REFL_SDF_ARGS_OFFSET);
      sdfPass.end();
    }

    // ── Pass Scope 3 (Scope 389): Refl/ShadeHits (3A Lean ShadeScreen + 3B Compacted ShadeWorld) ──
    const shadeG0 = this.groups.create(this.device, {
      layout: this.programs.shadeG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: this.view(input.gbufRt2) },
        { binding: 2, resource: this.view(input.depth) },
        { binding: 3, resource: this.view(input.identity) },
        { binding: 4, resource: { buffer: input.currentExposure, size: 4 } },
        { binding: 5, resource: { buffer: set.surfaces[write] } },
        { binding: 6, resource: { buffer: set.rayQueueBuf } },
        { binding: 7, resource: { buffer: set.args } },
        { binding: 8, resource: input.prevLit.hdrView },
        { binding: 9, resource: input.prevLit.depthView },
        { binding: 10, resource: this.linearSampler },
        { binding: 11, resource: this.view(input.gbufRt1) },
        {
          binding: 12,
          resource:
            hlScratch !== null
              ? { buffer: hlScratch.hitScratch, size: hlScratch.hitCap * REFL_CWBVH_SHADED_BYTES }
              : { buffer: this.dummyCwbvhShaded }
        }
      ]
    });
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
        : this.groups.create(this.device, {
            layout: this.programs.emptyLayout,
            entries: []
          });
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
        { binding: 0, resource: this.view(set.raw) },
        { binding: 1, resource: { buffer: set.denoiseAux } },
        { binding: 2, resource: { buffer: set.secondaryBase } },
        { binding: 3, resource: debug }
      ]
    });

    const shadeScreenPass = beginNativeComputePass(encoder, 389, { label: "Refl/ShadeScreen" });
    shadeScreenPass.setPipeline(shadeScreenPipe);
    shadeScreenPass.setBindGroup(0, shadeG0);
    shadeScreenPass.setBindGroup(1, shadeG1);
    shadeScreenPass.setBindGroup(2, shadeG2);
    shadeScreenPass.setBindGroup(3, shadeG3);
    shadeScreenPass.dispatchWorkgroupsIndirect(set.args, SSSR_TRACE_RAYS_ARGS_OFFSET);
    shadeScreenPass.end();

    if ((cwbvhPipe !== null && cwbvhG1 !== null) || sdfPipe !== null) {
      const shadeWorldPass = beginNativeComputePass(encoder, 392, { label: "Refl/ShadeWorld" });
      shadeWorldPass.setPipeline(shadeWorldPipe);
      shadeWorldPass.setBindGroup(0, shadeG0);
      shadeWorldPass.setBindGroup(1, shadeG1);
      shadeWorldPass.setBindGroup(2, shadeG2);
      shadeWorldPass.setBindGroup(3, shadeG3);
      shadeWorldPass.dispatchWorkgroupsIndirect(set.args, REFL_WORLD_SHADE_ARGS_OFFSET);
      shadeWorldPass.end();
    }

    if (input.capture?.mode === "raw") {
      encoder.copyTextureToTexture({ texture: set.raw }, { texture: input.capture.texture }, [
        set.capacity.workWidth,
        set.capacity.workHeight
      ]);
    }

    // ── Pass Scope 4 (Scope 185): Refl/Denoise (HPG 2026 Compat + 3D Fermat R9 + Footprint N_max + R4) ──
    const denoiseG0 = this.groups.create(this.device, {
      layout: this.programs.denoiseG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: input.currentExposure, size: 4 } },
        { binding: 2, resource: { buffer: input.previousExposure, size: 4 } },
        { binding: 3, resource: { buffer: set.surfaces[write] } },
        { binding: 4, resource: this.view(input.identity) },
        { binding: 5, resource: this.view(input.previousIdentity) },
        { binding: 6, resource: { buffer: set.denoiseAux } },
        { binding: 7, resource: this.view(input.gbufRt0 ?? this.dummyRt0) },
        { binding: 8, resource: this.view(input.gbufRt1) }
      ]
    });
    const denoiseG1 = this.groups.create(this.device, {
      layout: this.programs.denoiseG1Layout,
      entries: [
        { binding: 0, resource: this.view(set.raw) },
        { binding: 1, resource: this.view(set.radiance[this.readIndex]) },
        { binding: 2, resource: this.view(set.statistics[this.readIndex]) },
        { binding: 3, resource: { buffer: set.surfaces[this.readIndex] } },
        { binding: 4, resource: this.view(input.seed) },
        { binding: 5, resource: this.view(set.radiance[write]) },
        { binding: 6, resource: this.view(set.statistics[write]) },
        { binding: 7, resource: this.view(set.virtualMotion) },
        { binding: 8, resource: debug },
        { binding: 9, resource: { buffer: set.activeTiles } },
        { binding: 10, resource: { buffer: set.args } },
        {
          binding: 11,
          resource: {
            buffer: input.seedView ?? this.dummySeedView,
            size: NATIVE_TEMPORAL_SEED_VIEW_BYTES
          }
        },
        { binding: 12, resource: { buffer: input.instanceRevs ?? this.dummyInstanceRevs } },
        { binding: 13, resource: { buffer: input.sourceInstances ?? this.dummySourceInstances } },
        { binding: 14, resource: { buffer: set.secondaryBase } }
      ]
    });
    const denoisePass = beginNativeComputePass(encoder, 185, { label: "Refl/Denoise" });
    denoisePass.setPipeline(denoisePipe);
    denoisePass.setBindGroup(0, denoiseG0);
    denoisePass.setBindGroup(1, denoiseG1);
    denoisePass.dispatchWorkgroupsIndirect(set.args, SSSR_SPARSE_DENOISE_ARGS_OFFSET);
    denoisePass.end();

    if (input.capture?.mode === "reprojected") {
      encoder.copyTextureToTexture(
        { texture: set.radiance[write] },
        { texture: input.capture.texture },
        [set.capacity.workWidth, set.capacity.workHeight]
      );
    }

    // ── Pass Scope 4B (Scope 394): Refl/SpatialPolish (0 B VRAM: reads radiance[write], writes dead set.raw) ──
    const spatialPolishPipe = this.programs.pipelines.spatialPolish;
    let outRadiance = set.radiance[write];
    if (spatialPolishPipe && !captureAmortizationOff("revert.refl-spatial-polish")) {
      const polishG0 = this.groups.create(this.device, {
        layout: this.programs.spatialPolishG0Layout,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.surfaces[write] } },
          { binding: 2, resource: { buffer: set.activeTiles } },
          { binding: 3, resource: { buffer: set.args } },
          { binding: 4, resource: this.view(set.radiance[write]) },
          { binding: 5, resource: this.view(set.raw) }
        ]
      });
      const polishPass = beginNativeComputePass(encoder, 394, { label: "Refl/SpatialPolish" });
      polishPass.setPipeline(spatialPolishPipe);
      polishPass.setBindGroup(0, polishG0);
      polishPass.dispatchWorkgroupsIndirect(set.args, SSSR_SPARSE_DENOISE_ARGS_OFFSET);
      polishPass.end();
      outRadiance = set.raw;
    }

    pending.outRadiance = outRadiance;
    pending.encoded = true;
    return {
      radiance: outRadiance,
      virtualMotion: set.virtualMotion,
      statistics: set.statistics[write],
      workSurface: set.surfaces[write],
      secondaryBase: set.secondaryBase,
      workWidth: set.capacity.workWidth,
      workHeight: set.capacity.workHeight,
      rate: set.capacity.rate,
      maxAlpha,
      strength,
      allowCoat: input.allowCoat,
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
      this.clearSurfacesPending = [false, false];
    } else {
      this.clearSurfacesPending[pending.write] = false;
    }
    this.active = pending.set;
    this.active.unsubmittedUploads = false;
    this.readIndex = pending.write;
    this.lastMaxAlpha = pending.maxAlpha;
    this.lastStrength = pending.strength;
    this.previousViewProjection.set(this.pendingViewProjection);
    this.previousInverseProjection.set(this.pendingInverseProjection);
    this.previousView.set(this.pendingView);
    this.staticFrames = this.pendingStaticFrames;
    this.stableMotionFrames = this.pendingStableMotionFrames;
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
    this.clearSurfacesPending = [true, true];
    this.readIndex = 0;
    this.submittedPhase = 0;
    this.lastCommittedTag = 0;
    this.staticFrames = 0;
    this.stableMotionFrames = 0;
  }

  releaseHistory(): void {
    this.assertLive();
    if (this.pending) {
      throw new Error("Hybrid Reflections release requires a frame boundary");
    }
    this.retire(this.active, this.lastFence);
    this.active = null;
    this.invalid = true;
    this.clearSurfacesPending = [false, false];
    this.submittedPhase = 0;
    this.staticFrames = 0;
    this.stableMotionFrames = 0;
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
    readonly statistics: GPUTexture;
    readonly workSurface: GPUBuffer;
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
    const workSurface = set.surfaces[write];
    return {
      radiance,
      virtualMotion: set.virtualMotion,
      statistics: set.statistics[write],
      workSurface,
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
        workSurface,
        secondaryBase: set.secondaryBase,
        workWidth: set.capacity.workWidth,
        workHeight: set.capacity.workHeight,
        rate: set.capacity.rate,
        maxAlpha,
        strength,
        allowCoat: input.allowCoat,
        frameTag: pending.frameTag
      }
    };
  }

  /** Cold diagnostic access to the latest committed HybridReflections resolved radiance & R9/R4 virtual motion. */
  get lastProducts(): Readonly<{
    radiance: GPUTexture;
    raw: GPUTexture;
    virtualMotion: GPUTexture;
    statistics: GPUTexture;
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
      raw: this.active.raw,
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
      this.releaseResource(this.dummyCwbvhGeoMat);
      this.releaseResource(this.dummyCwbvhShaded);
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
