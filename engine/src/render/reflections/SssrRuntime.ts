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
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_FORMAT
} from "../../shaders/deferred_surface_read.js";
import { GI_SCREEN_PROBE_GEOMETRY_BYTES } from "../../shaders/gi/gi_screen_probe.js";
import {
  reflClassifyWgsl,
  reflMirrorSdfTraceWgsl,
  reflPrepareIndirectWgsl,
  reflTraceHizWgsl
} from "../../shaders/sssr/sssr_intersect.js";
import { SSSR_TEMPORAL_WGSL } from "../../shaders/sssr/sssr_temporal.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { FogFrame } from "../environment/FogView.js";
import type { GiSurfaceCache } from "../gi/GiSurfaceCache.js";
import type { GiWorldSdf } from "../gi/GiWorldSdf.js";
import type { PrevLitHistorySnapshot } from "../PrevLitHistory.js";
import { loadSssrNoiseTables } from "./SssrNoiseData.js";
import {
  planSssrCapacity,
  resolveSssrMemorySettings,
  SSSR_COUNT_BYTES,
  SSSR_INDIRECT_ARGS_BYTES,
  SSSR_MIRROR_ITEM_BYTES,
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

export interface SssrCamera {
  readonly projection: ArrayLike<number>;
  readonly inverseProjection: ArrayLike<number>;
  readonly view: ArrayLike<number>;
  readonly inverseView: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly viewProjection: ArrayLike<number>;
}

/** Output handles consumed inline by Pass 2B (`OpaqueDeferredLightingPass`) — zero full-res copy. */
export interface SssrResolvedProduct {
  readonly radiance: GPUTexture;
  readonly workSurface: GPUBuffer;
  readonly workWidth: number;
  readonly workHeight: number;
  readonly rate: 1 | 2 | 4;
  readonly maxAlpha: number;
  readonly strength: number;
  readonly allowCoat: boolean;
  readonly frameTag?: number;
}

/** Borrowed products remain live through the ordinary scene submission fence.
 * Reads Split Unified MRT (`RT1/RT2/RT3`) + Depth + `UnifiedDepthPyramid` + shared `PrevLitHistory`
 * + optional GI `octFiltered` / World SDF mirror fallback directly. */
export interface SssrFrameInput {
  readonly allowCoat: boolean;
  readonly width: number;
  readonly height: number;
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
  readonly camera: SssrCamera;
  readonly settings: ScreenSpaceReflectionsSettings;
  readonly reset?: boolean;
  /** A real debug consumer supplies a transient `4 * workPixels` storage buffer. */
  readonly diagnostic?: {
    readonly mode: SssrDiagnosticMode;
    readonly buffer: GPUBuffer;
  };
  /** FrameGraph-owned work-sized raw or denoised signal snapshot. */
  readonly capture?: {
    readonly mode: SssrSignalCaptureMode;
    readonly texture: GPUTexture;
  };
}

type OpticalProfile = "none" | "air" | "cloud";
type Stage =
  | "classify"
  | "trace"
  | "traceAir"
  | "traceAirFog"
  | "prepareIndirect"
  | "mirrorSdf"
  | "mirrorSdfPhysical"
  | "denoise";

interface Workset {
  readonly capacity: SssrCapacity;
  readonly charge: number;
  readonly gpuBytes: number;
  readonly textures: GPUTexture[];
  readonly buffers: GPUBuffer[];
  readonly uniform: GPUBuffer;
  readonly surfaces: readonly [GPUBuffer, GPUBuffer];
  readonly radiance: readonly [GPUTexture, GPUTexture];
  readonly statistics: readonly [GPUTexture, GPUTexture];
  readonly raw: GPUTexture;
  readonly rayLength: GPUTexture;
  readonly mirrorQueue: GPUBuffer;
  readonly activeTiles: GPUBuffer;
  readonly traceQueue: GPUBuffer;
  readonly counts: GPUBuffer;
  readonly args: GPUBuffer;
  unsubmittedUploads: boolean;
}

interface PendingFrame {
  readonly input: SssrFrameInput;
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
  command?: GPUCommandContext;
}

interface SssrPrograms {
  readonly classifyG0Layout: GPUBindGroupLayout;
  readonly traceG0Layout: GPUBindGroupLayout;
  readonly classifyG1Layout: GPUBindGroupLayout;
  readonly traceG1Layout: GPUBindGroupLayout;
  readonly traceG2Layouts: Map<OpticalProfile, GPUBindGroupLayout>;
  readonly prepareIndirectLayout: GPUBindGroupLayout;
  readonly denoiseG0Layout: GPUBindGroupLayout;
  readonly denoiseG1Layout: GPUBindGroupLayout;
  readonly pipelines: Partial<Record<Stage, GPUComputePipeline>>;
  readonly preparation: Map<Stage, Promise<GPUComputePipeline>>;
}

const programsByDevice = new WeakMap<GPUDevice, SssrPrograms>();

function traceStageFor(profile: OpticalProfile): Stage {
  return profile === "cloud" ? "traceAirFog" : profile === "air" ? "traceAir" : "trace";
}

/**
 * Wave 3 / M4 Unified Single-Lobe Half-Res Hybrid Reflections (`Refl/Trace` + `Refl/Denoise`, 2 Pass Scopes).
 * Reads Split Unified MRT (`RT1/RT2/RT3`) + `UnifiedDepthPyramid` + shared `PrevLitHistory`,
 * uses 1-tap Hillaire Aerial + 1-tap Froxel Fog LUTs, inline GI `octFiltered` directional probe radiance,
 * and a 1x1 work-pixel HW-trilinear `r8unorm` 3D World-SDF fallback queue across the entire active SSSR
 * roughness range (`r < sssrMaxRoughness = 0.35`, prioritizing on-screen `PrevLitHistory` reprojection before
 * cone-footprint-filtered SurfaceCache lookup), feeding Pass 2B inline 4-tap bilateral upsample (Option A).
 */
export class SssrRuntime {
  private readonly groups = new GpuBindGroupCache(128);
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
  private readonly linearSampler: GPUSampler;
  private readonly programs: SssrPrograms;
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
    programs: SssrPrograms,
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
  }

  private static getOrCreatePrograms(device: GPUDevice): SssrPrograms {
    let programs = programsByDevice.get(device);
    if (!programs) {
      const classifyG0Layout = device.createBindGroupLayout({
        label: "Refl/classify g0 MRT+closure+depth",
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
      const traceG0Layout = device.createBindGroupLayout({
        label: "Refl/trace g0 MRT+depth",
        entries: [
          uniform(0),
          sampled(2, "uint"),
          sampled(4, "depth"),
          sampled(5, "unfilterable-float"),
          storage(7, false)
        ]
      });
      const classifyG1Layout = device.createBindGroupLayout({
        label: "Refl/classify g1 work+queue",
        entries: [
          storage(0, true),
          storage(1, true),
          storage(2, true),
          storage(3, true),
          output(4, "rgba16float"),
          output(5, "r16float"),
          output(6, "rgba16float"),
          output(7, "rgba16float"),
          storage(8, true)
        ]
      });
      const traceG1Layout = device.createBindGroupLayout({
        label: "Refl/trace g1 work+io",
        entries: [
          storage(0, false),
          storage(1, false),
          storage(2, true),
          storage(3, true),
          storage(4, false),
          sampled(5, "float"),
          sampled(6, "unfilterable-float"),
          output(7, "rgba16float"),
          output(8, "r16float"),
          uniform(9),
          storage(10, true)
        ]
      });
      const traceG2Layouts = new Map<OpticalProfile, GPUBindGroupLayout>([
        [
          "none",
          device.createBindGroupLayout({
            label: "Refl/trace g2 none",
            entries: [
              sampled(0, "float"),
              storage(1, false),
              { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
              sampled(9, "float")
            ]
          })
        ],
        [
          "air",
          device.createBindGroupLayout({
            label: "Refl/trace g2 air",
            entries: [
              sampled(0, "float"),
              storage(1, false),
              { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
              uniform(3),
              sampled(4, "float", "2d"),
              sampled(5, "float", "3d"),
              { binding: 6, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
              sampled(9, "float")
            ]
          })
        ],
        [
          "cloud",
          device.createBindGroupLayout({
            label: "Refl/trace g2 air+fog",
            entries: [
              sampled(0, "float"),
              storage(1, false),
              { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
              uniform(3),
              sampled(4, "float", "2d"),
              sampled(5, "float", "3d"),
              { binding: 6, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
              uniform(7),
              sampled(8, "float", "3d"),
              sampled(9, "float")
            ]
          })
        ]
      ]);
      const prepareIndirectLayout = device.createBindGroupLayout({
        label: "Refl/prepareIndirect g0",
        entries: [uniform(0), storage(1, false), storage(2, true)]
      });
      const denoiseG0Layout = device.createBindGroupLayout({
        label: "Refl/denoise g0",
        entries: [
          uniform(0),
          storage(1, false),
          storage(2, false),
          storage(3, false),
          sampled(4, "uint"),
          sampled(5, "uint")
        ]
      });
      const denoiseG1Layout = device.createBindGroupLayout({
        label: "Refl/denoise g1",
        entries: [
          sampled(0, "unfilterable-float"),
          sampled(1, "unfilterable-float"),
          sampled(2, "unfilterable-float"),
          storage(3, false),
          sampled(4, "unfilterable-float"),
          sampled(5, "uint"),
          output(6, "rgba16float"),
          output(7, "rgba16float"),
          storage(8, true),
          storage(9, false),
          uniform(10),
          uniform(11),
          storage(12, false),
          storage(13, false)
        ]
      });
      programs = {
        classifyG0Layout,
        traceG0Layout,
        classifyG1Layout,
        traceG1Layout,
        traceG2Layouts,
        prepareIndirectLayout,
        denoiseG0Layout,
        denoiseG1Layout,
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
  ): Promise<SssrRuntime> {
    planSssrCapacity(1, 1, device.limits, memory);
    if (!device.features.has("texture-formats-tier1")) {
      throw new Error("Unified Reflections require texture-formats-tier1 for r16float storage textures");
    }
    const tables = await loadSssrNoiseTables();
    const programs = SssrRuntime.getOrCreatePrograms(device);
    const runtime = new SssrRuntime(device, tables, memory, programs, accounting);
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
      let layout: GPUPipelineLayout | "auto";
      switch (stage) {
        case "classify":
          code = reflClassifyWgsl(false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.classifyG0Layout, this.programs.classifyG1Layout]
          });
          break;
        case "trace":
          code = reflTraceHizWgsl(false, false, false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              this.programs.traceG0Layout,
              this.programs.traceG1Layout,
              this.programs.traceG2Layouts.get("none")!
            ]
          });
          break;
        case "traceAir":
          code = reflTraceHizWgsl(true, false, false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              this.programs.traceG0Layout,
              this.programs.traceG1Layout,
              this.programs.traceG2Layouts.get("air")!
            ]
          });
          break;
        case "traceAirFog":
          code = reflTraceHizWgsl(true, true, false);
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [
              this.programs.traceG0Layout,
              this.programs.traceG1Layout,
              this.programs.traceG2Layouts.get("cloud")!
            ]
          });
          break;
        case "prepareIndirect":
          code = reflPrepareIndirectWgsl();
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.prepareIndirectLayout]
          });
          break;
        case "mirrorSdf":
          code = reflMirrorSdfTraceWgsl(false, false);
          layout = "auto";
          break;
        case "mirrorSdfPhysical":
          code = reflMirrorSdfTraceWgsl(true, false);
          layout = "auto";
          break;
        case "denoise":
          code = SSSR_TEMPORAL_WGSL;
          layout = this.device.createPipelineLayout({
            bindGroupLayouts: [this.programs.denoiseG0Layout, this.programs.denoiseG1Layout]
          });
          break;
      }
      pending = PipelineCompilationQueue.forDevice(this.device)
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `Refl/${stage}`,
              layout,
              compute: {
                module: this.device.createShaderModule({ label: `Refl/${stage}`, code }),
                entryPoint: "main"
              }
            }),
          `Refl/${stage}`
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
        traceStageFor(profile),
        "prepareIndirect",
        "denoise",
        profile === "none" ? "mirrorSdf" : "mirrorSdfPhysical"
      ];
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

  /** False means only fence-retired work prevents admission. */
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
      throw new RangeError("Unified Reflections owner cannot hold the complete active/candidate extent");
    }
    return required + this.retiredBytes <= this.memory.ownerMaxBytes;
  }

  prepare(input: SssrFrameInput): boolean {
    this.assertLive();
    if (this.pending) {
      throw new Error("Unified Reflections already has a prepared frame");
    }
    const settings = resolveScreenSpaceReflectionsSettings(input.settings, {});
    if (!settings.enabled || settings.strength === 0) {
      throw new Error("Inactive Unified Reflections must not prepare full-screen work");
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
        throw new RangeError("Unified Reflections owner cannot hold active and candidate worksets");
      }
      if (withoutRetired + this.retiredBytes > this.memory.ownerMaxBytes) {
        return false;
      }
      set = this.allocate(capacity);
    } else if (this.reservedBytes + debugBytes > this.memory.ownerMaxBytes) {
      if (this.reservedBytes - this.retiredBytes + debugBytes > this.memory.ownerMaxBytes) {
        throw new RangeError("Unified Reflections diagnostic consumer exceeds owner memory ceiling");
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

  private validateInputs(input: SssrFrameInput, capacity: SssrCapacity): void {
    const fullTextures: readonly (readonly [GPUTexture, GPUTextureFormat])[] = [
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

  private mirrorFallbackPipelineFor(input: SssrFrameInput): GPUComputePipeline | null {
    const wf = input.gi?.worldFallback;
    if (!wf || this.device.limits.maxStorageBuffersPerShaderStage < 12) {
      return null;
    }
    const stage: Stage = wf.physical !== null ? "mirrorSdfPhysical" : "mirrorSdf";
    const pipe = this.programs.pipelines[stage];
    if (!pipe) {
      void this.compileStage(stage);
      return null;
    }
    return pipe;
  }

  private packFrame(pending: PendingFrame): void {
    const { input, set, historyValid, maxAlpha, strength } = pending;
    const uints = this.scratchU32;
    const floats = this.scratchF32;
    const mirrorPipe = this.mirrorFallbackPipelineFor(input);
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
    // 12: capacity (tiles_x, max_groups_axis, hiz_max_steps = 28 full / 48 low, mirror_queue_cap)
    uints.set(
      [
        set.capacity.tilesX,
        this.device.limits.maxComputeWorkgroupsPerDimension,
        set.capacity.rate === 1 ? 28 : 48,
        set.capacity.mirrorQueueCapacity
      ],
      12
    );
    // 16: physical (meters_per_world, allow_coat, gi_active, has_mirror_fallback)
    floats.set(
      [
        input.settings.metersPerWorldUnit,
        input.allowCoat ? 1 : 0,
        hasGi ? 1 : 0,
        mirrorPipe !== null ? 1 : 0
      ],
      16
    );
    // 20: work (work_w, work_h, scale, flags: bit0=has_fog | bit1=checkerboard)
    // Compare unjittered view matrices: settled static AND gentle smooth motion (< 0.30 m/frame,
    // < ~3.1 deg/frame) use 50% temporal checkerboard reconstructed via sssr_temporal virtual-hit
    // parallax reprojection + LDS neighbor fill; fast whips and cuts drop immediately to 100% trace.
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
    const packedWorkFlags =
      ((hasFog ? 1 : 0) |
        (useCheckerboard ? 2 : 0) |
        (forceClearIneligible ? 4 : 0) |
        (revertReflHitLighting ? 8 : 0) |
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
      input.prevLit.valid ? input.prevLit.viewProjection : input.camera.viewProjection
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
        label: `Refl/${name}`,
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
      const resource = this.device.createBuffer({ label: `Refl/${name}`, size, usage });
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
        texture("history/statistics0", "rgba16float"),
        texture("history/statistics1", "rgba16float")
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
      const rayLength = texture("ray length", "r16float");
      const mirrorQueue = buffer(
        "mirror miss queue",
        capacity.mirrorQueueCapacity * SSSR_MIRROR_ITEM_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const activeTiles = buffer(
        "active tile list",
        Math.max(1, capacity.tiles) * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const traceQueue = buffer(
        "compacted trace ray queue",
        Math.max(1, capacity.workPixels) * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const counts = buffer(
        "active tile and mirror counters",
        SSSR_COUNT_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const args = buffer(
        "indirect mirror and sparse denoise args",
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
        unsubmittedUploads: false,
        charge: capacity.ownedBytes - SSSR_NOISE_BYTES,
        gpuBytes,
        textures,
        buffers,
        radiance,
        statistics,
        surfaces,
        uniform,
        raw,
        rayLength,
        mirrorQueue,
        activeTiles,
        traceQueue,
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
      throw new Error("Unified Reflections command attachment must be unique and open");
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

  encode(encoder: GPUCommandEncoder): SssrResolvedProduct {
    this.assertLive();
    const pending = this.requirePending();
    if (pending.encoded) {
      throw new Error("Unified Reflections frame was already encoded");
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
    // Clear the target workSurface buffer after invalidate() (both ping-pong slots) and once per
    // 4095-frame tag epoch (frameTag 1 & 2 cover both ping-pong buffers) so stale 12-bit tags
    // can never collide across pose revisits or epoch wraps while costing 0 B on steady frames.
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
    const traceStage = traceStageFor(opticalProfile);
    const classifyPipe = this.programs.pipelines.classify;
    const tracePipe = this.programs.pipelines[traceStage];
    const preparePipe = this.programs.pipelines.prepareIndirect;
    const denoisePipe = this.programs.pipelines.denoise;
    if (!classifyPipe || !tracePipe || !preparePipe || !denoisePipe) {
      throw new Error(`Unified Reflections pipeline ${traceStage} was not prepared`);
    }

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
        { binding: 7, resource: { buffer: input.currentExposure, size: 4 } }
      ]
    });
    const traceG0 = this.groups.create(this.device, {
      layout: this.programs.traceG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 2, resource: this.view(input.gbufRt2) },
        { binding: 4, resource: this.view(input.depth) },
        { binding: 5, resource: this.view(input.nearestDepth) },
        { binding: 7, resource: { buffer: input.currentExposure, size: 4 } }
      ]
    });
    const classifyG1 = this.groups.create(this.device, {
      layout: this.programs.classifyG1Layout,
      entries: [
        { binding: 0, resource: { buffer: set.surfaces[write] } },
        { binding: 1, resource: { buffer: set.activeTiles } },
        { binding: 2, resource: { buffer: set.traceQueue } },
        { binding: 3, resource: { buffer: set.counts } },
        { binding: 4, resource: this.view(set.raw) },
        { binding: 5, resource: this.view(set.rayLength) },
        { binding: 6, resource: this.view(set.radiance[write]) },
        { binding: 7, resource: this.view(set.statistics[write]) },
        { binding: 8, resource: debug }
      ]
    });
    const traceG1 = this.groups.create(this.device, {
      layout: this.programs.traceG1Layout,
      entries: [
        { binding: 0, resource: { buffer: set.surfaces[write] } },
        { binding: 1, resource: { buffer: set.traceQueue } },
        { binding: 2, resource: { buffer: set.mirrorQueue } },
        { binding: 3, resource: { buffer: set.counts } },
        { binding: 4, resource: { buffer: this.noiseTables } },
        { binding: 5, resource: input.prevLit.hdrView },
        { binding: 6, resource: input.prevLit.depthView },
        { binding: 7, resource: this.view(set.raw) },
        { binding: 8, resource: this.view(set.rayLength) },
        { binding: 9, resource: { buffer: set.args } },
        { binding: 10, resource: debug }
      ]
    });
    const envSpecView =
      input.environmentSpecular ??
      input.atmosphere?.ibl?.views.specular ??
      this.dummyGiOctView;
    const traceG2Entries: GPUBindGroupEntry[] = [
      {
        binding: 0,
        resource: input.gi ? this.view(input.gi.octFiltered) : this.dummyGiOctView
      },
      {
        binding: 1,
        resource: { buffer: input.gi ? input.gi.probeGeometry : this.dummyGiProbeGeom }
      },
      { binding: 2, resource: this.linearSampler },
      { binding: 9, resource: envSpecView }
    ];
    if (opticalProfile !== "none" && input.atmosphere) {
      traceG2Entries.push(
        { binding: 3, resource: { buffer: input.atmosphere.parameters } },
        { binding: 4, resource: input.atmosphere.luts.views.transmittance },
        { binding: 5, resource: input.atmosphere.atmosphereView!.aerialPerspective },
        { binding: 6, resource: input.atmosphere.luts.sampler }
      );
      if (opticalProfile === "cloud" && input.fog) {
        traceG2Entries.push(
          { binding: 7, resource: { buffer: input.fog.parametersBuffer } },
          { binding: 8, resource: input.fog.integratedView }
        );
      }
    }
    const traceG2 = this.groups.create(this.device, {
      layout: this.programs.traceG2Layouts.get(opticalProfile)!,
      entries: traceG2Entries
    });
    const prepareG0 = this.groups.create(this.device, {
      layout: this.programs.prepareIndirectLayout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: set.counts } },
        { binding: 2, resource: { buffer: set.args } }
      ]
    });

    // Pass Scope 1 (`Refl/Trace`): Classify+Compact -> Prepare -> 100%-Active-Warp Indirect HiZ -> Mirror SDF Queue
    // Distinct Scope per stage (plan V2 §2.3): Trace 184, Denoise 185, so P1 never sums both under one model.
    const tracePass = beginNativeComputePass(encoder, 184, { label: "Refl/Trace" });
    tracePass.setPipeline(classifyPipe);
    tracePass.setBindGroup(0, classifyG0);
    tracePass.setBindGroup(1, classifyG1);
    tracePass.dispatchWorkgroups(set.capacity.tilesX, set.capacity.tilesY);

    tracePass.setPipeline(preparePipe);
    tracePass.setBindGroup(0, prepareG0);
    tracePass.dispatchWorkgroups(1, 1, 1);

    tracePass.setPipeline(tracePipe);
    tracePass.setBindGroup(0, traceG0);
    tracePass.setBindGroup(1, traceG1);
    tracePass.setBindGroup(2, traceG2);
    tracePass.dispatchWorkgroupsIndirect(set.args, SSSR_TRACE_RAYS_ARGS_OFFSET);

    const mirrorPipe = this.mirrorFallbackPipelineFor(input);
    const wf = input.gi?.worldFallback;
    if (mirrorPipe && wf) {
      tracePass.setPipeline(preparePipe);
      tracePass.setBindGroup(0, prepareG0);
      tracePass.dispatchWorkgroups(1, 1, 1);
      const traceRes = wf.worldSdf.tracingResources;
      const cacheRes = wf.surfaceCache.lookupResources;
      const mirrorG0 = this.groups.create(this.device, {
        layout: mirrorPipe.getBindGroupLayout(0),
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
      const mirrorG1 = this.groups.create(this.device, {
        layout: mirrorPipe.getBindGroupLayout(1),
        entries: [
          cacheRes.keys,
          cacheRes.life,
          cacheRes.geometry,
          cacheRes.material,
          cacheRes.indirect,
          cacheRes.sun,
          cacheRes.worldUniform,
          cacheRes.local
        ].map((buffer, binding) => ({ binding, resource: { buffer } }))
      });
      const mirrorSkyField =
        wf.physical !== null && wf.physical.ibl !== null && wf.physical.ibl.hasDynamicSkyContent
          ? wf.physical.ibl.views.skyCloudField
          : this.dummyAuthoredEnvView;
      const mirrorG2 =
        wf.physical !== null
          ? this.groups.create(this.device, {
              layout: mirrorPipe.getBindGroupLayout(2),
              entries: [
                { binding: 2, resource: mirrorSkyField },
                { binding: 3, resource: { buffer: wf.physical.parameters } },
                { binding: 4, resource: wf.physical.luts.views.transmittance },
                {
                  binding: 5,
                  resource: wf.physical.atmosphereView?.skyView ?? wf.physical.luts.views.worldSkyView
                },
                { binding: 7, resource: wf.physical.luts.sampler }
              ]
            })
          : this.groups.create(this.device, {
              layout: mirrorPipe.getBindGroupLayout(2),
              entries: [
                { binding: 2, resource: wf.authoredEnvironment ?? this.dummyAuthoredEnvView }
              ]
            });
      const mirrorG3 = this.groups.create(this.device, {
        layout: mirrorPipe.getBindGroupLayout(3),
        entries: [
          { binding: 0, resource: { buffer: set.mirrorQueue } },
          { binding: 1, resource: { buffer: set.args } },
          { binding: 2, resource: { buffer: input.currentExposure, size: 4 } },
          { binding: 3, resource: { buffer: set.uniform } },
          { binding: 4, resource: this.view(set.raw) },
          { binding: 5, resource: this.view(set.rayLength) },
          { binding: 6, resource: input.prevLit.hdrView },
          { binding: 7, resource: input.prevLit.depthView },
          { binding: 8, resource: this.linearSampler }
        ]
      });
      tracePass.setPipeline(mirrorPipe);
      tracePass.setBindGroup(0, mirrorG0);
      tracePass.setBindGroup(1, mirrorG1);
      tracePass.setBindGroup(2, mirrorG2);
      tracePass.setBindGroup(3, mirrorG3);
      tracePass.dispatchWorkgroupsIndirect(set.args, 0);
    }
    tracePass.end();

    if (input.capture?.mode === "raw") {
      encoder.copyTextureToTexture({ texture: set.raw }, { texture: input.capture.texture }, [
        set.capacity.workWidth,
        set.capacity.workHeight
      ]);
    }

    // Pass Scope 2 (`Refl/Denoise`): Sparse 10x10 LDS Pre-Temporal Bilateral + FFX Dual-Motion Temporal
    const denoiseG0 = this.groups.create(this.device, {
      layout: this.programs.denoiseG0Layout,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: input.currentExposure, size: 4 } },
        { binding: 2, resource: { buffer: input.previousExposure, size: 4 } },
        { binding: 3, resource: { buffer: set.surfaces[write] } },
        { binding: 4, resource: this.view(input.identity) },
        { binding: 5, resource: this.view(input.previousIdentity) }
      ]
    });
    const denoiseG1 = this.groups.create(this.device, {
      layout: this.programs.denoiseG1Layout,
      entries: [
        { binding: 0, resource: this.view(set.raw) },
        { binding: 1, resource: this.view(set.radiance[this.readIndex]) },
        { binding: 2, resource: this.view(set.statistics[this.readIndex]) },
        { binding: 3, resource: { buffer: set.surfaces[this.readIndex] } },
        { binding: 4, resource: this.view(set.rayLength) },
        { binding: 5, resource: this.view(input.seed) },
        { binding: 6, resource: this.view(set.radiance[write]) },
        { binding: 7, resource: this.view(set.statistics[write]) },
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
        { binding: 13, resource: { buffer: input.sourceInstances ?? this.dummySourceInstances } }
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

    pending.encoded = true;
    return {
      radiance: set.radiance[write],
      workSurface: set.surfaces[write],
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

  /** Called only after the caller submits the complete ordinary frame. */
  commit(fence: Promise<void>): void {
    const pending = this.requirePending();
    if (pending.command && !pending.command.closed) {
      throw new Error("Unified Reflections publication requires the submitted frame");
    }
    if (!pending.encoded) {
      throw new Error("Unified Reflections cannot publish incomplete products");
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
      this.pending.command.abort(new Error("Unified Reflections transaction aborted"));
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
      throw new Error("Unified Reflections invalidation requires a frame boundary");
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
      throw new Error("Unified Reflections release requires a frame boundary");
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
        if (handle) this.accounting!.setRetired(handle, true);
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
    readonly statistics: GPUTexture;
    readonly workSurface: GPUBuffer;
    readonly depth: GPUTexture;
    readonly rayLength: GPUTexture;
    readonly counts: GPUBuffer;
    readonly args: GPUBuffer;
    readonly historyValid: boolean;
    readonly capacity: SssrCapacity;
    readonly uniform: GPUBuffer;
    readonly currentExposure: GPUBuffer;
    readonly capturedSignal: GPUTexture | undefined;
    readonly resolved: SssrResolvedProduct;
  } {
    const pending = this.requirePending();
    const { set, write, maxAlpha, strength, input } = pending;
    const radiance = set.radiance[write];
    const workSurface = set.surfaces[write];
    return {
      radiance,
      statistics: set.statistics[write],
      workSurface,
      depth: input.nearestDepth,
      rayLength: set.rayLength,
      counts: set.counts,
      args: set.args,
      historyValid: pending.historyValid,
      capacity: set.capacity,
      uniform: set.uniform,
      currentExposure: input.currentExposure,
      capturedSignal: input.capture?.texture,
      resolved: {
        radiance,
        workSurface,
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

  /** Cold diagnostic access to the latest committed SSSR resolved radiance product. */
  get lastProducts(): Readonly<{
    radiance: GPUTexture;
    /** Trace output (before denoise) of the last encoded frame; single-buffered, cold diagnostics only. */
    raw: GPUTexture;
    statistics: GPUTexture;
    rayLength: GPUTexture;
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
      statistics: this.active.statistics[this.readIndex]!,
      rayLength: this.active.rayLength,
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
      this.globalsAlive = false;
    };
    void (this.lastFence ?? this.initializationFence).then(releaseGlobals, releaseGlobals);
    this.groups.clear();
    this.destroyed = true;
  }

  private assertLive(): void {
    if (this.destroyed || this.lost) {
      throw new Error("Unified Reflections owner is destroyed or its device was lost");
    }
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    if (this.accounting) {
      this.handles.set(
        resource,
        this.accounting.created(
          { owner: "SSSR", category: "history", kind, bytes, label: resource.label },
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
      throw new Error("Unified Reflections requires a prepared frame transaction");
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
