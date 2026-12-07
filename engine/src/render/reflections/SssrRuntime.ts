import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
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
import { sssrClassifyWgsl } from "../../shaders/sssr/sssr_classify.js";
import { SSSR_INTERSECT_WGSL, sssrIntersectWgsl } from "../../shaders/sssr/sssr_intersect.js";
import { SSSR_WORK_PREPARE_WGSL } from "../../shaders/sssr/sssr_work_prepare.js";
import { SSSR_TEMPORAL_WGSL } from "../../shaders/sssr/sssr_temporal.js";
import { SSSR_SPATIAL_WGSL } from "../../shaders/sssr/sssr_spatial.js";
import { SSSR_FINISH_WGSL } from "../../shaders/sssr/sssr_composite.js";
import {
  SSSR_BLUE_NOISE_WGSL,
  SSSR_INDIRECT_WGSL
} from "../../shaders/sssr/sssr_prepare.js";
import { loadSssrNoiseTables } from "./SssrNoiseData.js";
import {
  planSssrCapacity,
  resolveSssrMemorySettings,
  SSSR_COUNT_BYTES,
  SSSR_INDIRECT_ARGS_BYTES,
  SSSR_NOISE_BYTES,
  SSSR_PREPARE_ARGS_OFFSET,
  SSSR_SPARSE_DENOISE_ARGS_OFFSET,
  SSSR_TRACE_ARGS_BYTES,
  SSSR_UNIFORM_BYTES,
  SSSR_WORK_SURFACE_BYTES,
  type SssrCapacity,
  type SssrLobeCount,
  type SssrDiagnosticMode,
  type SssrSignalCaptureMode,
  type SssrMemorySettings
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

/** Borrowed products remain live through the ordinary scene submission fence.
 * Depth is FINAL opaque reverse-Z, radiance is pre-SSR Rec2020 x GPU P;
 * environment is the existing linear Rec709 octahedral specular texture.
 * Seed.xy is current_uv-previous_uv. No CPU exposure surrogate is accepted. */
export interface SssrFrameInput {
  readonly lobeCount: SssrLobeCount;
  readonly output?: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly receivers: GPUBuffer;
  readonly depth: GPUTexture;
  /** Shared FrameProgram `nearest-depth` (logical mips 1..6, half extent). */
  readonly nearestDepth: GPUTexture;
  readonly opaqueRadiance: GPUTexture;
  readonly environment: GPUTexture;
  readonly atmosphere?: import("../environment/PhysicalEnvironmentRuntime.js").PhysicalEnvironmentView | null;
  readonly fog?: import("../environment/FogView.js").FogFrame | null;
  readonly seed: GPUTexture;
  readonly response: GPUTexture;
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
  /** A real debug consumer supplies a transient 4P storage buffer. No optional
   * diagnostic allocation survives when that consumer disappears. */
  readonly diagnostic?: {
    readonly mode: SssrDiagnosticMode;
    readonly lobe: 0 | 1;
    readonly buffer: GPUBuffer;
  };
  /** FrameGraph-owned rate-sized raw or accumulated temporal snapshot.
   * No capture allocation or copy exists without this explicit consumer. */
  readonly capture?: {
    readonly mode: SssrSignalCaptureMode;
    readonly lobe: 0 | 1;
    readonly texture: GPUTexture;
  };
  /** Optional G4a GI rough-specular fallback invoked between SSSR intersect and temporal. */
  readonly giFallback?: (
    encoder: GPUCommandEncoder,
    args: {
      readonly fullWidth: number;
      readonly fullHeight: number;
      readonly workWidth: number;
      readonly workHeight: number;
      readonly lobe: number;
      readonly invViewProjection: ArrayLike<number>;
      readonly invView: ArrayLike<number>;
      readonly rawTexture: GPUTexture;
      readonly rayLengthTexture: GPUTexture;
      readonly workSurface: GPUBuffer;
      readonly currentExposure: GPUBuffer;
      readonly classifyIndirect?: { readonly buffer: GPUBuffer; readonly offset: number };
    }
  ) => void;
}

type Stage =
  | "noise"
  | "args"
  | "classify"
  | "intersectCloud"
  | "intersectAir"
  | "intersect"
  | "workPrepare"
  | "temporal"
  | "spatial"
  | "finish";

interface LobeResources {
  readonly radiance: readonly [GPUTexture, GPUTexture];
  readonly statistics: readonly [GPUTexture, GPUTexture];
}

interface Workset {
  readonly borrowedOutput: boolean;
  readonly capacity: SssrCapacity;
  readonly charge: number;
  readonly gpuBytes: number;
  readonly textures: GPUTexture[];
  readonly buffers: GPUBuffer[];
  readonly uniforms: readonly GPUBuffer[];
  readonly surfaces: readonly [GPUBuffer, GPUBuffer];
  readonly lobes: readonly LobeResources[];
  readonly raw: GPUTexture;
  readonly temporal: GPUTexture;
  readonly rayLength: GPUTexture;
  readonly rays: GPUBuffer;
  readonly activeTiles: GPUBuffer;
  readonly unionTileBits: GPUBuffer;
  readonly counts: GPUBuffer;
  readonly args: GPUBuffer;
  readonly output: GPUTexture | undefined;
  unsubmittedUploads: boolean;
}

interface PendingFrame {
  readonly input: SssrFrameInput;
  readonly set: Workset;
  readonly write: 0 | 1;
  readonly historyValid: boolean;
  readonly historyKey: string;
  encoded: boolean;
  attached: boolean;
  command?: GPUCommandContext;
}

/** Complete selected algorithm, with FrameProgram's demanded lobe closure.
 * It never creates an encoder, submits, reads visible work or owns materials.
 * prepare -> encode -> successful commit / abort is one scene-frame transaction. */
interface SssrPrograms {
  readonly commonLayout: GPUBindGroupLayout;
  readonly temporalCommonLayout: GPUBindGroupLayout;
  readonly stages: Map<Stage, GPUBindGroupLayout>;
  readonly pipelines: Record<Stage, GPUComputePipeline>;
  readonly preparation: Map<Stage, Promise<GPUComputePipeline>>;
}
const programsByDevice = new WeakMap<GPUDevice, Map<string, Promise<SssrPrograms>>>();

export class SssrRuntime {
  private readonly groups = new GpuBindGroupCache(128);
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly memory: Required<SssrMemorySettings>;
  private readonly noiseTables: GPUBuffer;
  private readonly noise: GPUTexture;
  private readonly dummyDiagnostic: GPUBuffer;
  private readonly dummySeedView: GPUBuffer;
  private readonly dummyInstanceRevs: GPUBuffer;
  private readonly dummySourceInstances: GPUBuffer;
  private readonly environmentSampler: GPUSampler;
  private readonly commonLayout: GPUBindGroupLayout;
  private readonly temporalCommonLayout: GPUBindGroupLayout;
  private readonly initializationFence: Promise<void>;
  private pipelines!: Record<Stage, GPUComputePipeline>;
  private readonly stageLayouts: Map<Stage, GPUBindGroupLayout>;
  private readonly stagePreparation: Map<Stage, Promise<GPUComputePipeline>>;
  private readonly opticalPreparation = new Map<string, Promise<void>>();
  private readonly scratch = [new ArrayBuffer(SSSR_UNIFORM_BYTES), new ArrayBuffer(SSSR_UNIFORM_BYTES)];
  private readonly previousViewProjection = new Float32Array(16);
  private readonly previousInverseProjection = new Float32Array(16);
  private readonly pendingViewProjection = new Float32Array(16);
  private readonly pendingInverseProjection = new Float32Array(16);
  private active: Workset | null = null;
  private pending: PendingFrame | null = null;
  private readIndex: 0 | 1 = 0;
  private submittedPhase = 0;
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
    programs?: SssrPrograms,
    private readonly accounting?: ResourceAccounting
  ) {
    this.stageLayouts = programs?.stages ?? new Map();
    this.stagePreparation = programs?.preparation ?? new Map();
    if (programs) {
      this.pipelines = programs.pipelines;
    }
    this.memory = resolveSssrMemorySettings(memory);
    this.environmentSampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
    void device.lost.then(() => {
      this.lost = true;
      this.abort();
      this.retire(this.active, this.lastFence);
      this.active = null;
      this.groups.clear();
    });
    this.commonLayout =
      programs?.commonLayout ??
      device.createBindGroupLayout({
        label: "SSSR/frame products",
        entries: [
          uniform(0),
          storage(1, false),
          sampled(2, "unfilterable-float"),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          sampled(6, "uint"),
          sampled(7, "depth")
        ]
      });
    this.temporalCommonLayout =
      programs?.temporalCommonLayout ??
      device.createBindGroupLayout({
        label: "SSSR/temporal frame products",
        entries: [
          uniform(0),
          storage(3, false),
          storage(4, false),
          storage(5, false),
          sampled(6, "uint"),
          sampled(7, "depth")
        ]
      });
    this.noiseTables = device.createBuffer({
      label: "SSSR/pinned Sobol and scrambling",
      size: tables.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.track(this.noiseTables, "buffer", tables.byteLength);
    device.queue.writeBuffer(this.noiseTables, 0, tables);
    this.initializationFence = device.queue.onSubmittedWorkDone();
    this.noise = device.createTexture({
      label: "SSSR/128x128 blue noise",
      size: [128, 128],
      format: "rg8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    this.track(this.noise, "texture", 128 * 128 * 2);
    this.dummyDiagnostic = device.createBuffer({
      label: "SSSR/no diagnostic consumer",
      size: 4,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(this.dummyDiagnostic, "buffer", 4);
    this.dummySeedView = device.createBuffer({
      label: "SSSR/dummy seed view",
      size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
      usage: GPUBufferUsage.UNIFORM
    });
    this.dummyInstanceRevs = device.createBuffer({
      label: "SSSR/dummy instance revs",
      size: 16,
      usage: GPUBufferUsage.STORAGE
    });
    this.dummySourceInstances = device.createBuffer({
      label: "SSSR/dummy source instances",
      size: GPU_INSTANCE_RECORD_STRIDE,
      usage: GPUBufferUsage.STORAGE
    });
  }

  static async create(
    device: GPUDevice,
    memory: SssrMemorySettings = {},
    accounting?: ResourceAccounting,
    opticalProfile: "none" | "air" | "cloud" = "none"
  ): Promise<SssrRuntime> {
    // Preflight the complete profile BEFORE allocating even device-local tables.
    planSssrCapacity(1, 1, device.limits, memory);
    if (!device.features.has("texture-formats-tier1")) {
      throw new Error("SSSR requires texture-formats-tier1 for RG8/R16/RG16 storage formats");
    }
    const tables = await loadSssrNoiseTables();
    let profiles = programsByDevice.get(device);
    if (!profiles) {
      profiles = new Map();
      programsByDevice.set(device, profiles);
    }
    const existing = profiles.get(opticalProfile);
    const runtime = new SssrRuntime(
      device,
      tables,
      memory,
      existing ? await existing : undefined,
      accounting
    );
    let programs = existing;
    if (!programs) {
      programs = runtime.initializePipelines(opticalProfile).then(() => ({
        commonLayout: runtime.commonLayout,
        temporalCommonLayout: runtime.temporalCommonLayout,
        stages: runtime.stageLayouts,
        pipelines: runtime.pipelines,
        preparation: runtime.stagePreparation
      }));
      profiles.set(opticalProfile, programs);
      void programs.catch(() => {
        if (profiles.get(opticalProfile) === programs) {
          profiles.delete(opticalProfile);
        }
      });
    }
    try {
      await Promise.all([programs, runtime.initializationFence]);
      return runtime;
    } catch (error) {
      runtime.destroy();
      throw error;
    }
  }

  private async initializePipelines(opticalProfile: "none" | "air" | "cloud"): Promise<void> {
    const definitions: readonly [Stage, string, readonly GPUBindGroupLayoutEntry[], boolean][] = [
      ["noise", SSSR_BLUE_NOISE_WGSL, [uniform(0), storage(1, false), output(2, "rg8unorm")], false],
      ["args", SSSR_INDIRECT_WGSL, [uniform(0), storage(1, false), storage(2, true)], false],
      [
        "workPrepare",
        SSSR_WORK_PREPARE_WGSL,
        [
          uniform(0),
          storage(1, false),
          sampled(2, "depth"),
          sampled(3, "uint"),
          storage(4, true),
          storage(5, true),
          storage(6, true),
          output(7, "rgba16float"),
          output(8, "r32float"),
          storage(9, true),
          output(10, "rgba16float"),
          output(11, "rgba16float"),
          storage(12, true),
          storage(13, true)
        ],
        false
      ],
      [
        "classify",
        sssrClassifyWgsl(this.device.features.has("subgroups")),
        [
          storage(0, true),
          storage(1, true),
          output(2, "rgba16float"),
          output(3, "r32float"),
          storage(4, true),
          output(5, "rgba16float"),
          output(6, "rgba16float"),
          storage(7, true)
        ],
        true
      ],
      [
        "intersect",
        SSSR_INTERSECT_WGSL,
        [
          storage(0, false),
          storage(1, false),
          sampled(2),
          sampled(3),
          sampled(4),
          output(5, "rgba16float"),
          output(6, "r32float"),
          storage(7, true),
          { binding: 20, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
        ],
        true
      ],
      [
        "intersectAir",
        sssrIntersectWgsl(true),
        [
          storage(0, false),
          storage(1, false),
          sampled(2),
          sampled(3),
          sampled(4),
          output(5, "rgba16float"),
          output(6, "r32float"),
          storage(7, true),
          { binding: 20, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          uniform(8),
          sampled(9),
          sampled(10, "float", "2d"),
          sampled(11, "float", "2d"),
          { binding: 12, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
        ],
        true
      ],
      [
        "intersectCloud",
        sssrIntersectWgsl(true, true),
        [
          storage(0, false),
          storage(1, false),
          sampled(2),
          sampled(3),
          sampled(4),
          output(5, "rgba16float"),
          output(6, "r32float"),
          storage(7, true),
          { binding: 20, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          uniform(8),
          sampled(9),
          sampled(10, "float", "2d"),
          sampled(11, "float", "2d"),
          { binding: 12, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          uniform(13),
          sampled(14, "float", "2d")
        ],
        true
      ],
      [
        "temporal",
        SSSR_TEMPORAL_WGSL,
        [
          sampled(0),
          sampled(1),
          sampled(2),
          storage(3, false),
          sampled(4, "unfilterable-float"),
          sampled(5, "uint"),
          sampled(6),
          sampled(7, "uint"),
          output(8, "rgba16float"),
          output(9, "rgba16float"),
          storage(10, true),
          storage(11, false),
          uniform(12),
          uniform(13),
          storage(14, false),
          storage(15, false)
        ],
        true
      ],
      [
        "spatial",
        SSSR_SPATIAL_WGSL,
        [sampled(0), sampled(1), output(2, "rgba16float"), storage(3, false), storage(4, false)],
        true
      ],
      [
        "finish",
        SSSR_FINISH_WGSL,
        [
          sampled(0),
          sampled(1),
          sampled(2),
          output(3, "rgba16float"),
          sampled(4, "uint"),
          storage(5, false),
          storage(6, false)
        ],
        true
      ]
    ];
    const entries = await Promise.all(
      definitions
        .filter(([stage]) => {
          if (stage === "intersect") return opticalProfile === "none";
          if (stage === "intersectAir") return opticalProfile === "air";
          if (stage === "intersectCloud") return opticalProfile === "cloud";
          return true;
        })
        .map(async ([stage, code, bindings, common]) => {
          let pending = this.stagePreparation.get(stage);
          if (!pending) {
            const layout = this.device.createBindGroupLayout({
              label: `SSSR/${stage} products`,
              entries: bindings
            });
            this.stageLayouts.set(stage, layout);
            pending = PipelineCompilationQueue.forDevice(this.device).run(() =>
              this.device.createComputePipelineAsync({
                label: `SSSR/${stage}`,
                layout: this.device.createPipelineLayout({
                  bindGroupLayouts: common
                    ? [stage === "temporal" ? this.temporalCommonLayout : this.commonLayout, layout]
                    : [layout]
                }),
                compute: {
                  module: this.device.createShaderModule({ label: `SSSR/${stage}`, code }),
                  entryPoint: "main"
                }
              })
            );
            this.stagePreparation.set(stage, pending);
          }
          const pipeline = await pending;
          return [stage, pipeline] as const;
        })
    );
    this.pipelines ??= {} as Record<Stage, GPUComputePipeline>;
    Object.assign(this.pipelines, Object.fromEntries(entries));
  }

  /** Scene optical profile changes are prepared before frame admission. */
  prepareOpticalProfile(profile: "none" | "air" | "cloud"): Promise<void> {
    let pending = this.opticalPreparation.get(profile);
    if (!pending) {
      pending = this.initializePipelines(profile);
      this.opticalPreparation.set(profile, pending);
    }
    return pending;
  }

  /** False means only fence-retired work prevents admission. A real capacity or
   * input error throws; no resolution/quality fallback hides it. */
  canAdmit(
    width: number,
    height: number,
    diagnostic = false,
    lobeCount: SssrLobeCount = 2,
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
      lobeCount,
      signalCapture,
      reflectionResolution
    );
    const debugBytes = (diagnostic ? 4 * capacity.pixels : 0) + (signalCapture ? 8 * capacity.workPixels : 0);
    const active = this.active;
    const replacement =
      !active ||
      active.capacity.width !== width ||
      active.capacity.height !== height ||
      active.capacity.lobeCount !== lobeCount ||
      active.capacity.rate !== capacity.rate;
    const charge = capacity.activeBytes - SSSR_NOISE_BYTES - debugBytes;
    const required = SSSR_NOISE_BYTES + (active?.charge ?? 0) + (replacement ? charge : 0) + debugBytes;
    if (required > this.memory.ownerMaxBytes) {
      throw new RangeError("SSSR owner cannot hold the complete active/candidate extent");
    }
    return required + this.retiredBytes <= this.memory.ownerMaxBytes;
  }

  prepare(input: SssrFrameInput): boolean {
    this.assertLive();
    if (this.pending) {
      throw new Error("SSSR already has a prepared frame");
    }
    const settings = resolveScreenSpaceReflectionsSettings(input.settings, {});
    if (!settings.enabled || settings.strength === 0) {
      throw new Error("Inactive SSSR must not prepare full-screen work");
    }
    const capacity = planSssrCapacity(
      input.width,
      input.height,
      this.device.limits,
      this.memory,
      input.diagnostic !== undefined,
      input.lobeCount,
      input.capture !== undefined,
      settings.reflectionResolution
    );
    this.validateInputs(input, capacity);
    const debugBytes =
      (input.diagnostic ? 4 * capacity.pixels : 0) + (input.capture ? 8 * capacity.workPixels : 0);
    const historyKey = screenSpaceReflectionsHistoryKey(settings);
    let set = this.active;
    if (
      !set ||
      set.capacity.width !== input.width ||
      set.capacity.height !== input.height ||
      set.capacity.lobeCount !== input.lobeCount ||
      set.capacity.rate !== capacity.rate ||
      set.borrowedOutput !== (input.output !== undefined)
    ) {
      const charge = capacity.activeBytes - SSSR_NOISE_BYTES - debugBytes;
      const withoutRetired = SSSR_NOISE_BYTES + (this.active?.charge ?? 0) + charge + debugBytes;
      if (withoutRetired > this.memory.ownerMaxBytes) {
        throw new RangeError("SSSR owner cannot hold active and candidate worksets");
      }
      if (withoutRetired + this.retiredBytes > this.memory.ownerMaxBytes) {
        return false;
      }
      set = this.allocate(capacity, input.output);
    } else if (this.reservedBytes + debugBytes > this.memory.ownerMaxBytes) {
      if (this.reservedBytes - this.retiredBytes + debugBytes > this.memory.ownerMaxBytes) {
        throw new RangeError("SSSR diagnostic consumer exceeds the owner memory ceiling");
      }
      return false;
    }
    const historyValid =
      set === this.active && !this.invalid && !input.reset && historyKey === this.historyKey;
    const pending: PendingFrame = {
      input,
      set,
      write: this.readIndex === 0 ? 1 : 0,
      historyValid,
      historyKey,
      encoded: false,
      attached: false
    };
    this.pending = pending;
    this.pendingViewProjection.set(input.camera.viewProjection);
    this.pendingInverseProjection.set(input.camera.inverseProjection);
    for (let lobe = 0; lobe < set.capacity.lobeCount; lobe++) {
      this.packFrame(pending, lobe);
    }
    return true;
  }

  private validateInputs(input: SssrFrameInput, capacity: SssrCapacity): void {
    const textures: readonly (readonly [GPUTexture, GPUTextureFormat])[] = [
      ...(input.output ? [[input.output, "rgba16float"] as const] : []),
      [input.depth, "depth32float"],
      [input.opaqueRadiance, "rgba16float"],
      [input.response, "rgba8unorm"],
      [input.identity, NATIVE_TEMPORAL_IDENTITY_FORMAT],
      [input.previousIdentity, NATIVE_TEMPORAL_IDENTITY_FORMAT]
    ];
    for (const [texture, format] of textures) {
      if (
        texture.width !== input.width ||
        texture.height !== input.height ||
        texture.depthOrArrayLayers !== 1 ||
        texture.sampleCount !== 1 ||
        texture.format !== format ||
        (texture.usage & GPUTextureUsage.TEXTURE_BINDING) === 0
      ) {
        throw new RangeError(`SSSR input ${format} does not match the complete viewport/usage`);
      }
    }
    if (
      input.seed.format !== NATIVE_TEMPORAL_SEED_FORMAT ||
      input.seed.depthOrArrayLayers !== 1 ||
      input.seed.sampleCount !== 1 ||
      (input.seed.usage & GPUTextureUsage.TEXTURE_BINDING) === 0 ||
      !((input.seed.width === input.width && input.seed.height === input.height) || (input.seed.width === 1 && input.seed.height === 1))
    ) {
      throw new RangeError(`SSSR input ${NATIVE_TEMPORAL_SEED_FORMAT} does not match dynamic velocity or 1x1 dummy contract`);
    }
    if (
      input.nearestDepth.format !== "rg32float" ||
      input.nearestDepth.width !== Math.max(1, input.width >> 1) ||
      input.nearestDepth.height !== Math.max(1, input.height >> 1) ||
      input.nearestDepth.mipLevelCount < Math.max(1, capacity.mipCount - 1)
    ) {
      throw new RangeError("SSSR nearest depth does not match the shared pyramid contract");
    }
    if (
      input.output &&
      (input.output === input.opaqueRadiance || (input.output.usage & GPUTextureUsage.STORAGE_BINDING) === 0)
    ) {
      throw new RangeError("SSSR correction requires a distinct writable HDR output");
    }
    if (
      input.environment.format !== "rgba16float" ||
      input.environment.sampleCount !== 1 ||
      input.environment.depthOrArrayLayers !== 1 ||
      (input.environment.usage & GPUTextureUsage.TEXTURE_BINDING) === 0
    ) {
      throw new RangeError("SSSR requires the native rgba16float octahedral environment");
    }
    for (const [buffer, bytes] of [
      [input.receivers, capacity.receiverBytes],
      [input.currentExposure, 4],
      [input.previousExposure, 4]
    ] as const) {
      if (buffer.size < bytes || (buffer.usage & GPUBufferUsage.STORAGE) === 0) {
        throw new RangeError("SSSR borrowed buffer has insufficient size/usage");
      }
    }
    if (
      input.diagnostic &&
      (input.diagnostic.buffer.size < capacity.pixels * 4 ||
        (input.diagnostic.buffer.usage & (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)) !==
          (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) ||
        ![0, 1].includes(input.diagnostic.lobe) ||
        ![
          "hit-confidence",
          "history-acceptance",
          "sampling",
          "reprojection-reason",
          "endpoint-length"
        ].includes(input.diagnostic.mode))
    ) {
      throw new RangeError("SSSR diagnostic consumer must supply a full 4P buffer and valid mode/lobe");
    }
    if (
      input.capture &&
      (input.capture.texture.width !== capacity.workWidth ||
        input.capture.texture.height !== capacity.workHeight ||
        input.capture.texture.format !== "rgba16float" ||
        input.capture.texture.depthOrArrayLayers !== 1 ||
        input.capture.texture.sampleCount !== 1 ||
        !["raw", "reprojected"].includes(input.capture.mode) ||
        !Number.isInteger(input.capture.lobe) ||
        input.capture.lobe < 0 ||
        input.capture.lobe >= input.lobeCount ||
        input.capture.texture === input.output ||
        input.capture.texture === input.opaqueRadiance ||
        input.capture.texture === input.environment ||
        input.capture.texture.mipLevelCount !== 1 ||
        (input.capture.texture.usage & (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING)) !==
          (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING))
    ) {
      throw new RangeError(
        "SSSR signal capture requires a distinct complete writable texture and a demanded lobe"
      );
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
      if (!matrix) {
        throw new RangeError(`SSSR camera lacks ${key}`);
      }
      if (matrix.length !== 16) {
        throw new RangeError("SSSR camera requires complete 4x4 matrices");
      }
      for (let index = 0; index < 16; index++) {
        if (!Number.isFinite(Math.fround(matrix[index]!))) {
          throw new RangeError("SSSR camera matrix is not finite f32");
        }
      }
    }
  }

  private packFrame(pending: PendingFrame, lobe: number): void {
    const { input, set, historyValid } = pending;
    const memory = this.scratch[lobe]!;
    const uints = new Uint32Array(memory);
    const floats = new Float32Array(memory);
    uints.set([input.width, input.height, set.capacity.mipCount - 1, lobe], 0);
    floats.set(
      [
        screenSpaceReflectionsMaxAlpha(input.settings),
        input.settings.thicknessMeters / input.settings.metersPerWorldUnit,
        input.settings.temporalStability,
        input.settings.strength
      ],
      4
    );
    uints.set(
      [
        this.submittedPhase,
        1,
        Number(historyValid),
        input.diagnostic
          ? input.diagnostic.mode === "hit-confidence"
            ? 1
            : input.diagnostic.mode === "history-acceptance"
              ? 2
              : input.diagnostic.mode === "sampling"
                ? 3
                : input.diagnostic.mode === "reprojection-reason"
                  ? 4
                  : 5
          : 0
      ],
      8
    );
    uints.set(
      [
        set.capacity.tilesX,
        this.device.limits.maxComputeWorkgroupsPerDimension,
        128,
        input.diagnostic?.lobe ?? 0
      ],
      12
    );
    floats.set([input.settings.metersPerWorldUnit, 0, set.capacity.lobeCount, 0], 16);
    uints.set([set.capacity.workWidth, set.capacity.workHeight, set.capacity.rate, 0], 20);
    const matrices = [
      input.camera.inverseProjection,
      input.camera.projection,
      input.camera.view,
      input.camera.inverseView,
      input.camera.inverseViewProjection,
      historyValid ? this.previousViewProjection : input.camera.viewProjection,
      historyValid ? this.previousInverseProjection : input.camera.inverseProjection
    ];
    for (let matrix = 0; matrix < matrices.length; matrix++) {
      floats.set(matrices[matrix]!, 24 + matrix * 16);
    }
    this.device.queue.writeBuffer(set.uniforms[lobe]!, 0, memory);
    set.unsubmittedUploads = true;
  }

  private allocate(capacity: SssrCapacity, borrowedOutput?: GPUTexture): Workset {
    const textures: GPUTexture[] = [];
    const buffers: GPUBuffer[] = [];
    const texture = (
      name: string,
      format: GPUTextureFormat,
      width = capacity.width,
      height = capacity.height,
      layers = 1,
      mipLevelCount = 1
    ): GPUTexture => {
      const resource = this.device.createTexture({
        label: `SSSR/${name}`,
        size: [width, height, layers],
        format,
        mipLevelCount,
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC |
          (format === "rgba16float" ? GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT : 0)
      });
      textures.push(resource);
      this.track(
        resource,
        "texture",
        estimateTextureBytes({ format, width, height, depthOrArrayLayers: layers, mipLevelCount })
      );
      return resource;
    };
    const buffer = (name: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const resource = this.device.createBuffer({ label: `SSSR/${name}`, size, usage });
      buffers.push(resource);
      this.track(resource, "buffer", size);
      return resource;
    };
    try {
      const lobes = Array.from({ length: capacity.lobeCount }, (_, lobe): LobeResources => ({
        radiance: [
          texture(`lobe${lobe}/radiance0`, "rgba16float", capacity.workWidth, capacity.workHeight),
          texture(`lobe${lobe}/radiance1`, "rgba16float", capacity.workWidth, capacity.workHeight)
        ],
        statistics: [
          texture(`lobe${lobe}/statistics0`, "rgba16float", capacity.workWidth, capacity.workHeight),
          texture(`lobe${lobe}/statistics1`, "rgba16float", capacity.workWidth, capacity.workHeight)
        ]
      }));
      const surfaces = [0, 1].map((index) =>
        buffer(
          `work surface ${index}`,
          capacity.workPixels * SSSR_WORK_SURFACE_BYTES,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
        )
      ) as [GPUBuffer, GPUBuffer];
      const uniforms = Array.from({ length: capacity.lobeCount }, (_, lobe) =>
        buffer(`lobe${lobe} constants`, SSSR_UNIFORM_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
      );
      const raw = texture("shared raw", "rgba16float", capacity.workWidth, capacity.workHeight);
      const temporal = texture("shared temporal", "rgba16float", capacity.workWidth, capacity.workHeight);
      const rayLength = texture(
        "shared endpoint length",
        "r32float",
        capacity.workWidth,
        capacity.workHeight
      );
      const rays = buffer(
        "work ray capacity",
        capacity.rayBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const activeTiles = buffer(
        "active work tile list",
        capacity.tiles * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const unionTileBits = buffer(
        "union active work tile bitmask",
        Math.max(1, Math.ceil(capacity.tiles / 32)) * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const counts = buffer(
        "ray, active tile, coat demand and union tile counters",
        SSSR_COUNT_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const args = buffer(
        "indirect trace and filter",
        SSSR_INDIRECT_ARGS_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
      );
      const outputTexture = borrowedOutput ? undefined : texture("corrected opaque", "rgba16float");
      let gpuBytes = buffers.reduce((bytes, resource) => bytes + resource.size, 0);
      for (const resource of textures) {
        gpuBytes += estimateTextureBytes({
          format: resource.format,
          width: resource.width,
          height: resource.height,
          depthOrArrayLayers: resource.depthOrArrayLayers,
          mipLevelCount: resource.mipLevelCount
        });
      }
      return {
        borrowedOutput: borrowedOutput !== undefined,
        capacity,
        unsubmittedUploads: false,
        charge: capacity.ownedBytes + capacity.receiverBytes - SSSR_NOISE_BYTES,
        gpuBytes,
        textures,
        buffers,
        lobes,
        surfaces,
        uniforms,
        raw,
        temporal,
        rayLength,
        rays,
        activeTiles,
        unionTileBits,
        counts,
        args,
        output: outputTexture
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
      throw new Error("SSSR command attachment must be unique and open");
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

  encode(encoder: GPUCommandEncoder): GPUTexture {
    this.assertLive();
    const pending = this.requirePending();
    if (pending.encoded) {
      throw new Error("SSSR frame was already encoded");
    }
    const { input, set, write } = pending;
    if (input.diagnostic) {
      // The graph consumer owns this transient output; initialize all pixels.
      encoder.clearBuffer(input.diagnostic.buffer, 0, set.capacity.pixels * 4);
    }
    const diagnostic = input.diagnostic?.buffer ?? this.dummyDiagnostic;
    const debug = { buffer: diagnostic, size: input.diagnostic ? set.capacity.pixels * 4 : 4 };
    encoder.clearBuffer(set.counts);
    encoder.clearBuffer(set.unionTileBits);
    this.dispatch(
      encoder,
      "workPrepare",
      [
        { buffer: set.uniforms[0]! },
        { buffer: input.receivers, size: set.capacity.receiverBytes },
        this.view(input.depth),
        this.view(input.identity),
        { buffer: set.surfaces[write] },
        { buffer: set.rays },
        { buffer: set.counts },
        this.view(set.raw),
        this.view(set.rayLength),
        debug,
        this.view(set.lobes[0]!.radiance[write]),
        this.view(set.lobes[0]!.statistics[write]),
        { buffer: set.activeTiles },
        { buffer: set.unionTileBits }
      ],
      set.capacity.workWidth,
      set.capacity.workHeight
    );
    for (let lobe = 0; lobe < set.capacity.lobeCount; lobe++) {
      const resources = set.lobes[lobe]!;
      const common = this.commonGroup(set, input, lobe);
      if (lobe !== 0) {
        // Clear only lobe counters [0..2] (12 B), preserving counts[3] = union active tile count.
        encoder.clearBuffer(set.counts, 0, 12);
        this.dispatchCommon(
          encoder,
          "classify",
          common,
          [
            [0, { buffer: set.rays }],
            [1, { buffer: set.counts }],
            [2, this.view(set.raw)],
            [3, this.view(set.rayLength)],
            [4, debug],
            [5, this.view(resources.radiance[write])],
            [6, this.view(resources.statistics[write])],
            [7, { buffer: set.activeTiles }]
          ],
          set.capacity.tilesX,
          set.capacity.tilesY
        );
      }
      this.dispatch(
        encoder,
        "args",
        [{ buffer: set.uniforms[lobe]! }, { buffer: set.counts }, { buffer: set.args }],
        1,
        1,
        1
      );
      if (lobe === 0) {
        this.dispatch(
          encoder,
          "noise",
          [{ buffer: set.uniforms[0]! }, { buffer: this.noiseTables }, this.view(this.noise)],
          128,
          128,
          8,
          { buffer: set.args, offset: SSSR_PREPARE_ARGS_OFFSET }
        );
        // The nearest pyramid is the shared FrameProgram `nearest-depth` product.
      }
      const useFogIntersect = Boolean(input.atmosphere && input.fog?.enabled);
      this.dispatchCommon(
        encoder,
        useFogIntersect ? "intersectCloud" : input.atmosphere ? "intersectAir" : "intersect",
        common,
        [
          [0, { buffer: set.rays }],
          [1, { buffer: set.counts }],
          [2, this.view(this.noise)],
          [3, this.view(input.opaqueRadiance)],
          [4, this.view(input.environment)],
          [5, this.view(set.raw)],
          [6, this.view(set.rayLength)],
          [7, debug],
          [20, this.environmentSampler],
          ...(useFogIntersect && input.atmosphere && input.fog
            ? ([
                [13, { buffer: input.fog.parametersBuffer }],
                [14, input.atmosphere.luts.views.irradiance]
              ] as const)
            : []),
          ...(input.atmosphere
            ? ([
                [8, { buffer: input.atmosphere.parameters }],
                [9, input.atmosphere.luts.views.transmittance],
                [10, input.atmosphere.atmosphereView?.skyView ?? input.atmosphere.luts.views.worldSkyView],
                [11, input.atmosphere.luts.views.multiScattering],
                [12, input.atmosphere.luts.sampler]
              ] as const)
            : [])
        ],
        0,
        0,
        set.args
      );
      if (input.giFallback !== undefined) {
        input.giFallback(encoder, {
          fullWidth: set.capacity.width,
          fullHeight: set.capacity.height,
          workWidth: set.capacity.workWidth,
          workHeight: set.capacity.workHeight,
          lobe,
          invViewProjection: input.camera.inverseViewProjection,
          invView: input.camera.inverseView,
          rawTexture: set.raw,
          rayLengthTexture: set.rayLength,
          workSurface: set.surfaces[write],
          currentExposure: input.currentExposure,
          classifyIndirect: { buffer: set.args, offset: SSSR_TRACE_ARGS_BYTES },
        });
      }
      if (input.capture?.lobe === lobe && input.capture.mode === "raw") {
        encoder.copyTextureToTexture({ texture: set.raw }, { texture: input.capture.texture }, [
          set.capacity.workWidth,
          set.capacity.workHeight
        ]);
      }
      const captureTemporal = input.capture?.lobe === lobe && input.capture.mode === "reprojected";
      if (captureTemporal) {
        beginNativeRenderPass(encoder, 183, {
          label: "SSSR/clear temporal capture",
          colorAttachments: [
            {
              view: this.view(set.temporal),
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 0 }
            }
          ]
        }).end();
      }
      const temporalCommon = this.temporalCommonGroup(set, input, lobe);
      this.dispatchCommon(
        encoder,
        "temporal",
        temporalCommon,
        [
          [0, this.view(set.raw)],
          [1, this.view(resources.radiance[this.readIndex])],
          [2, this.view(resources.statistics[this.readIndex])],
          [3, { buffer: set.surfaces[this.readIndex] }],
          [4, this.view(set.rayLength)],
          [5, this.view(input.seed)],
          [6, this.view(input.response)],
          [7, this.view(input.previousIdentity)],
          [8, this.view(set.temporal)],
          [9, this.view(resources.statistics[write])],
          [10, debug],
          [11, { buffer: set.activeTiles }],
          [12, { buffer: set.args }],
          [13, { buffer: input.seedView ?? this.dummySeedView, size: NATIVE_TEMPORAL_SEED_VIEW_BYTES }],
          [14, { buffer: input.instanceRevs ?? this.dummyInstanceRevs }],
          [15, { buffer: input.sourceInstances ?? this.dummySourceInstances }]
        ],
        0,
        0,
        set.args,
        SSSR_SPARSE_DENOISE_ARGS_OFFSET
      );
      if (captureTemporal) {
        encoder.copyTextureToTexture({ texture: set.temporal }, { texture: input.capture!.texture }, [
          set.capacity.workWidth,
          set.capacity.workHeight
        ]);
      }
      this.dispatchCommon(
        encoder,
        "spatial",
        common,
        [
          [0, this.view(set.temporal)],
          [1, this.view(resources.statistics[write])],
          [2, this.view(resources.radiance[write])],
          [3, { buffer: set.activeTiles }],
          [4, { buffer: set.args }]
        ],
        0,
        0,
        set.args,
        SSSR_SPARSE_DENOISE_ARGS_OFFSET
      );
    }
    const output = input.output ?? set.output!;
    this.dispatchCommon(
      encoder,
      "finish",
      this.commonGroup(set, input, 0),
      [
        [0, this.view(input.opaqueRadiance)],
        [1, this.view(set.lobes[0]!.radiance[write])],
        [2, this.view((set.lobes[1] ?? set.lobes[0]!).radiance[write])],
        [3, this.view(output)],
        [4, this.view(input.identity)],
        [5, { buffer: set.args }],
        [6, { buffer: set.unionTileBits }]
      ],
      Math.ceil(input.width / 8),
      Math.ceil(input.height / 8)
    );
    pending.encoded = true;
    return output;
  }

  private commonGroup(set: Workset, input: SssrFrameInput, lobe: number): GPUBindGroup {
    return this.groups.create(this.device, {
      layout: this.commonLayout,
      entries: [
        { binding: 0, resource: { buffer: set.uniforms[lobe]! } },
        { binding: 1, resource: { buffer: input.receivers, size: set.capacity.receiverBytes } },
        { binding: 2, resource: this.view(input.nearestDepth) },
        { binding: 3, resource: { buffer: input.currentExposure, size: 4 } },
        { binding: 4, resource: { buffer: input.previousExposure, size: 4 } },
        { binding: 5, resource: { buffer: set.surfaces[this.requirePending().write] } },
        { binding: 6, resource: this.view(input.identity) },
        { binding: 7, resource: this.view(input.depth) }
      ]
    });
  }

  private temporalCommonGroup(set: Workset, input: SssrFrameInput, lobe: number): GPUBindGroup {
    return this.groups.create(this.device, {
      layout: this.temporalCommonLayout,
      entries: [
        { binding: 0, resource: { buffer: set.uniforms[lobe]! } },
        { binding: 3, resource: { buffer: input.currentExposure, size: 4 } },
        { binding: 4, resource: { buffer: input.previousExposure, size: 4 } },
        { binding: 5, resource: { buffer: set.surfaces[this.requirePending().write] } },
        { binding: 6, resource: this.view(input.identity) },
        { binding: 7, resource: this.view(input.depth) }
      ]
    });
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

  private dispatch(
    encoder: GPUCommandEncoder,
    stage: Stage,
    resources: readonly GPUBindingResource[],
    width: number,
    height: number,
    workgroupSize = 8,
    indirect?: { buffer: GPUBuffer; offset: number }
  ): void {
    const pipeline = this.pipelines[stage];
    const layout = this.stageLayouts.get(stage);
    if (!pipeline || !layout) {
      throw new Error(
        `SSSR stage ${stage} was not prepared; available: ${[...this.stageLayouts.keys()].join(",")}`
      );
    }
    const group = this.groups.create(this.device, {
      layout,
      entries: resources.map((resource, binding) => ({ binding, resource }))
    });
    const pass = beginNativeComputePass(encoder, 184, { label: `SSSR/${stage}` });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    if (indirect) {
      pass.dispatchWorkgroupsIndirect(indirect.buffer, indirect.offset);
    } else {
      pass.dispatchWorkgroups(Math.ceil(width / workgroupSize), Math.ceil(height / workgroupSize));
    }
    pass.end();
  }

  private dispatchCommon(
    encoder: GPUCommandEncoder,
    stage: Stage,
    common: GPUBindGroup,
    bindings: readonly (readonly [number, GPUBindingResource])[],
    x: number,
    y: number,
    indirect?: GPUBuffer,
    offset = 0
  ): void {
    const pipeline = this.pipelines[stage];
    const layout = this.stageLayouts.get(stage);
    if (!pipeline || !layout) {
      throw new Error(
        `SSSR stage ${stage} was not prepared; available: ${[...this.stageLayouts.keys()].join(",")}`
      );
    }
    const group = this.groups.create(this.device, {
      layout,
      entries: bindings.map(([binding, resource]) => ({ binding, resource }))
    });
    const pass = beginNativeComputePass(encoder, 185, { label: `SSSR/${stage}` });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, common);
    pass.setBindGroup(1, group);
    if (indirect) {
      pass.dispatchWorkgroupsIndirect(indirect, offset);
    } else {
      pass.dispatchWorkgroups(x, y);
    }
    pass.end();
  }

  /** Called only after the caller submits the complete ordinary frame. */
  commit(fence: Promise<void>): void {
    const pending = this.requirePending();
    if (pending.command && !pending.command.closed) {
      throw new Error("SSSR publication requires the submitted frame");
    }
    if (!pending.encoded) {
      throw new Error("SSSR cannot publish incomplete products");
    }
    if (pending.set !== this.active) {
      this.retire(this.active, this.lastFence);
    }
    this.active = pending.set;
    // The ordinary submission fence now covers both uniform uploads and passes.
    this.active.unsubmittedUploads = false;
    this.readIndex = pending.write;
    this.previousViewProjection.set(this.pendingViewProjection);
    this.previousInverseProjection.set(this.pendingInverseProjection);
    this.historyKey = pending.historyKey;
    this.submittedPhase = (this.submittedPhase + 1) >>> 0;
    this.invalid = false;
    this.lastFence = fence;
    this.pending = null;
  }

  abort(): void {
    if (!this.pending) {
      return;
    }
    if (this.pending.command && !this.pending.command.closed) {
      this.pending.command.abort(new Error("SSSR transaction aborted"));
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
      throw new Error("SSSR invalidation requires a frame boundary");
    }
    this.invalid = true;
  }

  releaseHistory(): void {
    this.assertLive();
    if (this.pending) {
      throw new Error("SSSR release requires a frame boundary");
    }
    this.retire(this.active, this.lastFence);
    this.active = null;
    this.invalid = true;
    this.historyKey = "";
    this.groups.clear();
  }

  private retire(set: Workset | null, fence: Promise<void> | null): void {
    if (!set) {
      return;
    }
    if (set.unsubmittedUploads) {
      // prepare writes uniforms before an encoder exists. An aborted candidate
      // still has queue work; retain its allocation without adding a frame wait.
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
      // Both outcomes release resources; the submitting frame retains the
      // original rejecting fence and reports device failure to its caller.
      void fence.then(release, release);
    } else {
      release();
    }
  }

  get frame(): {
    readonly output: GPUTexture;
    readonly base: GPUTexture;
    readonly coat: GPUTexture | undefined;
    readonly baseStatistics: GPUTexture;
    readonly coatStatistics: GPUTexture | undefined;
    readonly depth: GPUTexture;
    readonly rayLength: GPUTexture;
    readonly counts: GPUBuffer;
    readonly args: GPUBuffer;
    readonly historyValid: boolean;
    readonly capacity: SssrCapacity;
    readonly receivers: GPUBuffer;
    readonly uniforms: readonly GPUBuffer[];
    readonly currentExposure: GPUBuffer;
    readonly capturedSignal: GPUTexture | undefined;
  } {
    const pending = this.requirePending();
    const { set, write } = pending;
    return {
      output: pending.input.output ?? set.output!,
      base: set.lobes[0]!.radiance[write],
      coat: set.lobes[1]?.radiance[write],
      baseStatistics: set.lobes[0]!.statistics[write],
      coatStatistics: set.lobes[1]?.statistics[write],
      depth: pending.input.nearestDepth,
      rayLength: set.rayLength,
      counts: set.counts,
      args: set.args,
      historyValid: pending.historyValid,
      capacity: set.capacity,
      receivers: pending.input.receivers,
      uniforms: set.uniforms,
      currentExposure: pending.input.currentExposure,
      capturedSignal: pending.input.capture?.texture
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

  /** Admission charge includes borrowed Native records and constant headroom;
   * allocatedBytes instead reports only this owner's actual GPU descriptors. */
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
      this.releaseResource(this.noise);
      this.releaseResource(this.dummyDiagnostic);
      this.dummySeedView.destroy();
      this.dummyInstanceRevs.destroy();
      this.dummySourceInstances.destroy();
      this.globalsAlive = false;
    };
    void (this.lastFence ?? this.initializationFence).then(releaseGlobals, releaseGlobals);
    this.groups.clear();
    this.destroyed = true;
  }

  private assertLive(): void {
    if (this.destroyed || this.lost) {
      throw new Error("SSSR owner is destroyed or its device was lost");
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
      throw new Error("SSSR requires a prepared frame transaction");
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
