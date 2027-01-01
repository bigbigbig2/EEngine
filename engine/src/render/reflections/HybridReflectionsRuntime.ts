/**
 * Unified 3-Pass Half-Res Hybrid Reflections Runtime (`HybridReflectionsRuntime`, Wave 3.2).
 *
 * Replaces 2,837 lines of 15-pass 64-bin scatter / multi-chunk HitLight / 3-level A-Trous
 * reflection machinery with THREE coherent GPU passes:
 *   1. `Refl/TraceHiz` (Scope 184): Half-res Hi-Z SSR -> instant 3-cascade `WorldRadianceField`
 *      2-level-mip DDA -> sky IBL + compact indirect queue for smooth mirror misses (`r < 0.08`)
 *      + inline dual-lobe clearcoat secondary base.
 *   2. `Refl/TraceCwbvh8` (Scope 390): Sparse indirect Core8 CWBVH-8 exact triangle trace ONLY
 *      for queued near-mirror misses (`0` workgroups when none exist), shaded with 1-tap `SunCSM`
 *      direct + `WorldRadianceField` multi-bounce GI + GGX sun specular + sky IBL.
 *   3. `Refl/Denoise` (Scope 185): Fused 10x10 LDS roughness-guided bilateral spatial filter +
 *      virtual/surface temporal resolve + RGB9E5 dithered output + `virtualMotion` + `sky_frac`.
 */
import { lightingTermsCaptureArmed } from "../../devtools/LightingTermsCapture.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import { WRF_PARAMS_BYTES } from "../../shaders/gi/world_radiance_field.js";
import {
  REFL_LIGHTING_PARAMS_BYTES,
  REFL_MIRROR_HIT_BYTES,
  reflUnifiedMirrorShadeWgsl,
  reflUnifiedMirrorTraceWgsl,
  reflUnifiedTraceHizWrfWgsl
} from "../../shaders/reflections/refl_intersect.js";
import { reflUnifiedTemporalSpatialWgsl } from "../../shaders/reflections/refl_temporal.js";
import type { FogFrame } from "../environment/FogView.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { GiLightGrid } from "../gi/GiLightGrid.js";
import type { GiSceneMaterials } from "../gi/GiSceneMaterials.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import type { WrfReadResources } from "../gi/WorldRadianceField.js";
import {
  planSssrCapacity,
  reflectionDiagnosticBits,
  resolveSssrMemorySettings,
  SSSR_UNIFORM_BYTES,
  type ReflTraceMode,
  type SssrCapacity,
  type SssrDiagnosticMode,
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

/** Output handles consumed inline by Pass 2B (`OpaqueDeferredLightingPass`) and `NativeTaaRuntime`. */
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
  readonly opticalWorldRoute?: "cwbvh" | "sdf" | "screen";
  readonly opticalSurfaceCache?: boolean;
  readonly opticalCore8Required?: boolean;
  readonly opticalSurfaceCacheRequired?: boolean;
}

export interface HybridReflectionsFrameInput {
  readonly secondaryExact?: boolean;
  readonly secondaryExtended?: boolean;
  readonly sharedTransport?: boolean;
  readonly allowCoat: boolean;
  readonly width: number;
  readonly height: number;
  readonly gbufRt0?: GPUTexture;
  readonly gbufRt1: GPUTexture;
  readonly primaryVisibilityKey?: GPUTexture;
  readonly primaryDescriptorHeap?: GPUBuffer;
  readonly gbufRt2: GPUTexture;
  readonly gbufReflectionLobes: GPUTexture | null;
  readonly gbufFrameIndex: number;
  /** Same command, current physical receiver direct incident (not view HDR). */
  readonly primarySource?: Readonly<{
    incident:GPUTexture; rt0:GPUTexture; rt2:GPUTexture; identity:GPUTexture;
    closurePool:GPUBuffer; frameIndex:number;
  }> | null;
  readonly depth: GPUTexture;
  readonly previousDepth?: GPUTexture;
  readonly previousHdr?: GPUTexture;
  readonly nearestDepth: GPUTexture;
  readonly atmosphere?: PhysicalEnvironmentView | null;
  readonly environmentSpecular?: GPUTextureView | null;
  readonly fog?: FogFrame | null;
  readonly wrf?: WrfReadResources | null;
  readonly sunCsm?: {
    readonly constants: GPUBuffer;
    readonly atlasView: GPUTextureView;
    readonly compareSampler: GPUSampler;
  } | null;
  readonly preExposure?: number;
  readonly gi?: {
    readonly octFiltered: GPUTexture;
    readonly probeGeometry: GPUBuffer;
    readonly worldFallback?: {
      readonly materials?: GiSceneMaterials | null;
      readonly lightGrid?: GiLightGrid["resources"] | null;
      readonly lightCount?: number;
      readonly shadowQuery?: GiSceneQuery | null;
      readonly physical: PhysicalEnvironmentView | null;
      readonly authoredEnvironment: GPUTextureView | null;
    } | null;
  } | null;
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
    readonly leaseSerial?: number;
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
  /** Optional merged AABB of moving/dynamic scene objects (rays hitting it stay 100% full-rate). */
  readonly dynamicBounds?: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  } | null;
  /** Disable off-screen mirror checkerboard (e.g. when dynamic instances exist without tight dirty boxes). */
  readonly forceFullRateMirror?: boolean;
  /** Populate u16 reflection statistics buffer only when SSR samples/variance debug views are active. */
  readonly writeStatistics?: boolean;
  readonly diagnostic?: {
    readonly mode: SssrDiagnosticMode;
    readonly buffer: GPUBuffer;
  };
  readonly capture?: {
    readonly mode: SssrSignalCaptureMode;
    readonly texture: GPUTexture;
  };
  /** Optional sparse active+flush reflective 8x8 tile dispatch produced by HalfResGI prepass (rate == 2). */
  readonly sparseTileDispatch?: {
    readonly tileArgs: GPUBuffer;
    readonly tileList: GPUBuffer;
  };
}

export type SssrCamera = HybridReflectionsCamera;
export type SssrResolvedProduct = HybridReflectionsResolvedProduct;
export type SssrFrameInput = HybridReflectionsFrameInput;

interface CompiledPipe {
  readonly pipeline: GPUComputePipeline;
  readonly g0: GPUBindGroupLayout;
  readonly g1: GPUBindGroupLayout;
  readonly g2?: GPUBindGroupLayout;
}

interface UnifiedReflPrograms {
  readonly traceHizWrf: CompiledPipe;
  readonly temporalSpatial: CompiledPipe;
  readonly mirrorTracePlain: CompiledPipe;
  readonly mirrorShade: CompiledPipe;
}

interface Workset {
  readonly capacity: SssrCapacity;
  readonly gpuBytes: number;
  readonly textures: GPUTexture[];
  readonly buffers: GPUBuffer[];
  readonly uniform: GPUBuffer;
  readonly lightingUniform: GPUBuffer;
  readonly radiance: readonly [GPUTexture, GPUTexture];
  readonly rawRad: GPUTexture;
  readonly rawAux: GPUTexture;
  readonly mirrorQueue: GPUBuffer;
  readonly mirrorHits: GPUBuffer;
  readonly mirrorArgs: GPUBuffer;
  readonly statistics: readonly [GPUBuffer, GPUBuffer];
  readonly virtualMotion: GPUTexture;
  readonly secondaryBase: GPUBuffer;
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
  readonly compositeDiagnosticBits: number;
  encoded: boolean;
  attached: boolean;
  command?: GPUCommandContext;
}

const ZERO_MIRROR_ARGS = new Uint32Array([0, 1, 1, 0]);
const sharedProgramsCache = new WeakMap<GPUDevice, Promise<UnifiedReflPrograms>>();
const mirrorWpoCache = new WeakMap<GPUDevice, Promise<CompiledPipe>>();

function compileUnifiedPrograms(device: GPUDevice): Promise<UnifiedReflPrograms> {
  let pending = sharedProgramsCache.get(device);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const compile = async (label: string, code: string, entryPoint: string, hasG2 = false): Promise<CompiledPipe> => {
      const pipeline = await queue.run(
        () =>
          device.createComputePipelineAsync({
            label,
            layout: "auto",
            compute: { module: device.createShaderModule({ label, code }), entryPoint }
          }),
        label,
        PipelineCompilationPriority.Normal
      );
      return {
        pipeline,
        g0: pipeline.getBindGroupLayout(0),
        g1: pipeline.getBindGroupLayout(1),
        ...(hasG2 ? { g2: pipeline.getBindGroupLayout(2) } : {})
      };
    };
    const useSubgroups = device.features?.has("subgroups" as GPUFeatureName) ?? false;
    pending = Promise.all([
      compile("UnifiedRefl/TraceHizWrf", reflUnifiedTraceHizWrfWgsl(useSubgroups), "refl_trace_hiz_wrf"),
      compile("UnifiedRefl/TemporalSpatial", reflUnifiedTemporalSpatialWgsl(), "refl_temporal_spatial"),
      compile("UnifiedRefl/MirrorTrace", reflUnifiedMirrorTraceWgsl(false, false), "refl_mirror_trace"),
      compile("UnifiedRefl/MirrorShade", reflUnifiedMirrorShadeWgsl(), "refl_mirror_shade")
    ]).then(([traceHizWrf, temporalSpatial, mirrorTracePlain, mirrorShade]) => ({
      traceHizWrf,
      temporalSpatial,
      mirrorTracePlain,
      mirrorShade
    }));
    void pending.catch(() => sharedProgramsCache.delete(device));
    sharedProgramsCache.set(device, pending);
  }
  return pending;
}

function compileMirrorWpoProgram(device: GPUDevice): Promise<CompiledPipe> {
  let pending = mirrorWpoCache.get(device);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    pending = queue
      .run(
        () =>
          device.createComputePipelineAsync({
            label: "UnifiedRefl/MirrorTraceWpo",
            layout: "auto",
            compute: {
              module: device.createShaderModule({
                label: "UnifiedRefl/MirrorTraceWpo",
                code: reflUnifiedMirrorTraceWgsl(true)
              }),
              entryPoint: "refl_mirror_trace"
            }
          }),
        "UnifiedRefl/MirrorTraceWpo",
        PipelineCompilationPriority.Normal
      )
      .then((pipeline) => ({
        pipeline,
        g0: pipeline.getBindGroupLayout(0),
        g1: pipeline.getBindGroupLayout(1)
      }));
    void pending.catch(() => mirrorWpoCache.delete(device));
    mirrorWpoCache.set(device, pending);
  }
  return pending;
}

function diagnosticModeCode(mode: SssrDiagnosticMode | undefined): number {
  switch (mode) {
    case "hit-confidence":
      return 1;
    case "history-acceptance":
      return 2;
    case "sampling":
      return 3;
    case "reprojection-reason":
      return 4;
    case "endpoint-length":
      return 5;
    default:
      return 0;
  }
}

export class HybridReflectionsRuntime {
  static async create(
    device: GPUDevice,
    memory: SssrMemorySettings = {},
    accounting?: ResourceAccounting,
    _opticalProfile?: unknown,
    _gateEmptyAlphaWaves = false
  ): Promise<HybridReflectionsRuntime> {
    const resolvedMemory = resolveSssrMemorySettings(memory);
    planSssrCapacity(1, 1, device.limits, resolvedMemory);
    const programs = await compileUnifiedPrograms(device);
    return new HybridReflectionsRuntime(device, resolvedMemory, programs, accounting);
  }

  private readonly bindGroups = new GpuBindGroupCache(64);
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly uniformData = new ArrayBuffer(SSSR_UNIFORM_BYTES);
  private readonly uniformF32 = new Float32Array(this.uniformData);
  private readonly uniformU32 = new Uint32Array(this.uniformData);
  private readonly lightingData = new ArrayBuffer(REFL_LIGHTING_PARAMS_BYTES);
  private readonly lightingF32 = new Float32Array(this.lightingData);
  private readonly lightingU32 = new Uint32Array(this.lightingData);
  private readonly prevViewProj = new Float32Array(16);
  private readonly prevInvProj = new Float32Array(16);
  private readonly prevCamPos = new Float32Array(3);
  private readonly prevCamFwd = new Float32Array(3);

  private readonly linearSampler: GPUSampler;
  private readonly dummyLobesTex: GPUTexture;
  private readonly dummyLobesView: GPUTextureView;
  private readonly dummyHdrTex: GPUTexture;
  private readonly dummyHdrView: GPUTextureView;
  private readonly dummyCaptureTex: GPUTexture;
  private readonly dummyCaptureView: GPUTextureView;
  private readonly dummyDiagBuf: GPUBuffer;
  private readonly dummyWrfParamsBuf: GPUBuffer;
  private readonly dummyWrfStorageBuf: GPUBuffer;
  private readonly dummyCsmConstBuf: GPUBuffer;
  private readonly dummyCsmAtlasTex: GPUTexture;
  private readonly dummyCsmAtlasView: GPUTextureView;
  private readonly dummyCsmSampler: GPUSampler;

  private mirrorWpoPipe: CompiledPipe | null = null;
  private mirrorWpoPending = false;
  private active: Workset | null = null;
  private pending: PendingFrame | null = null;
  private readIndex: 0 | 1 = 0;
  private hasPreviousCamera = false;
  private historyKey = "";
  private submittedPhase = 0;
  private frameTagCounter = 0;
  private lastMaxAlpha = 0.1225;
  private lastStrength = 1;
  private retiredGpuBytes = 0;
  private lastFence: Promise<void> = Promise.resolve();
  private destroyed = false;

  private constructor(
    private readonly device: GPUDevice,
    private readonly memory: Required<SssrMemorySettings>,
    private readonly programs: UnifiedReflPrograms,
    private readonly accounting?: ResourceAccounting
  ) {
    this.linearSampler = device.createSampler({
      label: "UnifiedRefl/linear",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.dummyLobesTex = this.trackTexture(
      device.createTexture({
        label: "UnifiedRefl/dummyLobes",
        size: [1, 1],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      "UnifiedRefl/dummyLobes",
      8
    );
    this.dummyLobesView = createNativeTextureView(this.dummyLobesTex);
    this.dummyHdrTex = this.trackTexture(
      device.createTexture({
        label: "UnifiedRefl/dummyHdr",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      "UnifiedRefl/dummyHdr",
      8
    );
    this.dummyHdrView = createNativeTextureView(this.dummyHdrTex);
    this.dummyCaptureTex = this.trackTexture(
      device.createTexture({
        label: "UnifiedRefl/dummyCapture",
        size: [1, 1],
        format: "r32uint",
        usage: GPUTextureUsage.STORAGE_BINDING
      }),
      "UnifiedRefl/dummyCapture",
      4
    );
    this.dummyCaptureView = createNativeTextureView(this.dummyCaptureTex);
    this.dummyDiagBuf = this.trackBuffer(
      device.createBuffer({
        label: "UnifiedRefl/dummyDiag",
        size: 16,
        usage: GPUBufferUsage.STORAGE
      }),
      "UnifiedRefl/dummyDiag",
      16
    );
    this.dummyWrfParamsBuf = this.trackBuffer(
      device.createBuffer({
        label: "UnifiedRefl/dummyWrfParams",
        size: WRF_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM
      }),
      "UnifiedRefl/dummyWrfParams",
      WRF_PARAMS_BYTES
    );
    this.dummyWrfStorageBuf = this.trackBuffer(
      device.createBuffer({
        label: "UnifiedRefl/dummyWrfStorage",
        size: 16,
        usage: GPUBufferUsage.STORAGE
      }),
      "UnifiedRefl/dummyWrfStorage",
      16
    );
    this.dummyCsmConstBuf = this.trackBuffer(
      device.createBuffer({
        label: "UnifiedRefl/dummyCsmConst",
        size: VSM_PROJECTION_CONSTANT_BYTES,
        usage: GPUBufferUsage.UNIFORM
      }),
      "UnifiedRefl/dummyCsmConst",
      VSM_PROJECTION_CONSTANT_BYTES
    );
    this.dummyCsmAtlasTex = this.trackTexture(
      device.createTexture({
        label: "UnifiedRefl/dummyCsmAtlas",
        size: [1, 1],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      "UnifiedRefl/dummyCsmAtlas",
      4
    );
    this.dummyCsmAtlasView = this.dummyCsmAtlasTex.createView({ aspect: "depth-only" });
    this.dummyCsmSampler = device.createSampler({
      label: "UnifiedRefl/dummyCsmCompare",
      minFilter: "linear",
      magFilter: "linear",
      compare: "greater-equal"
    });
  }

  private trackBuffer(buf: GPUBuffer, label: string, bytes: number): GPUBuffer {
    if (this.accounting) {
      this.tracked.set(
        buf,
        this.accounting.created(
          { kind: "buffer", category: "work-cache", owner: "HybridReflections", label, bytes },
          buf
        )
      );
    }
    return buf;
  }

  private trackTexture(tex: GPUTexture, label: string, bytes: number): GPUTexture {
    if (this.accounting) {
      this.tracked.set(
        tex,
        this.accounting.created(
          { kind: "texture", category: "work-cache", owner: "HybridReflections", label, bytes },
          tex
        )
      );
    }
    return tex;
  }

  private releaseResource(res: GPUBuffer | GPUTexture): void {
    const handle = this.tracked.get(res);
    if (handle !== undefined) {
      this.tracked.delete(res);
      this.accounting?.destroyed(handle);
    }
    res.destroy();
  }

  prepareOpticalProfile(
    _profile?: unknown,
    options?: { readonly withWpo?: boolean }
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    if (options?.withWpo === true && this.mirrorWpoPipe === null && !this.mirrorWpoPending) {
      this.mirrorWpoPending = true;
      return compileMirrorWpoProgram(this.device)
        .then((pipe) => {
          if (!this.destroyed) {
            this.mirrorWpoPipe = pipe;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.mirrorWpoPending = false;
        });
    }
    return Promise.resolve();
  }

  canAdmit(
    width: number,
    height: number,
    debug = false,
    _lobeCount = 1,
    signalCapture = false,
    reflectionResolution: ScreenSpaceReflectionsSettings["reflectionResolution"] = "low-rate",
    ..._extra: readonly unknown[]
  ): boolean {
    if (this.destroyed) {
      return false;
    }
    try {
      planSssrCapacity(width, height, this.device.limits, this.memory, debug, 1, signalCapture, reflectionResolution);
      return true;
    } catch {
      return false;
    }
  }

  cancelHeldViewReservation(): number {
    return 0;
  }

  get reservedReflectionChunkSize(): number {
    return 0;
  }

  get lastAlphaWaveGateReceipt(): null {
    return null;
  }

  get lastSharedTransportReceipt(): null {
    return null;
  }

  get lastOpticalPendingBuffer(): null {
    return null;
  }

  get lastMediumPendingBuffer(): null {
    return null;
  }

  get lastSharedTailDebtBuffer(): null {
    return null;
  }

  get lastSharedRetainedCounters(): null {
    return null;
  }

  get lastExtentAdmissionReceipt(): null {
    return null;
  }

  private createWorkset(capacity: SssrCapacity): Workset {
    const textures: GPUTexture[] = [];
    const buffers: GPUBuffer[] = [];
    let gpuBytes = 0;

    const makeTex = (label: string, w: number, h: number, format: GPUTextureFormat): GPUTexture => {
      const bytes = estimateTextureBytes({ format, width: w, height: h, depthOrArrayLayers: 1, mipLevelCount: 1 });
      const tex = this.trackTexture(
        this.device.createTexture({
          label: `UnifiedRefl/${label}`,
          size: [w, h],
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
        }),
        `UnifiedRefl/${label}`,
        bytes
      );
      textures.push(tex);
      gpuBytes += bytes;
      return tex;
    };

    const makeBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const aligned = Math.max(16, (size + 15) & ~15);
      const buf = this.trackBuffer(
        this.device.createBuffer({ label: `UnifiedRefl/${label}`, size: aligned, usage }),
        `UnifiedRefl/${label}`,
        aligned
      );
      buffers.push(buf);
      gpuBytes += aligned;
      return buf;
    };

    const uniform = makeBuf("uniform", SSSR_UNIFORM_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const lightingUniform = makeBuf(
      "lightingUniform",
      REFL_LIGHTING_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const radiance: readonly [GPUTexture, GPUTexture] = [
      makeTex("radiance0", capacity.workWidth, capacity.workHeight, "rgba32uint"),
      makeTex("radiance1", capacity.workWidth, capacity.workHeight, "rgba32uint")
    ];
    const rawRad = makeTex("rawRad", capacity.workWidth, capacity.workHeight, "r32uint");
    const rawAux = makeTex("rawAux", capacity.workWidth, capacity.workHeight, "r32uint");
    const mirrorQueue = makeBuf("mirrorQueue", capacity.mirrorQueueCapacity * 8, GPUBufferUsage.STORAGE);
    const mirrorHits = makeBuf(
      "mirrorHits",
      capacity.mirrorQueueCapacity * REFL_MIRROR_HIT_BYTES,
      GPUBufferUsage.STORAGE
    );
    const mirrorArgs = makeBuf(
      "mirrorArgs",
      16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const statsBytes =
      (capacity.secondaryLayout.primaryMetaOffsetWords + capacity.secondaryLayout.primaryMetaBankWords) * 4;
    const statistics: readonly [GPUBuffer, GPUBuffer] = [
      makeBuf("stats0", statsBytes, GPUBufferUsage.STORAGE),
      makeBuf("stats1", statsBytes, GPUBufferUsage.STORAGE)
    ];
    const virtualMotion = makeTex("virtualMotion", capacity.halfWidth, capacity.halfHeight, "rgba16float");
    const secondaryBase = makeBuf(
      "secondaryBase",
      capacity.secondaryLayout.totalBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    // Write permanent 4-word header for Pass 2B `reflSecondaryPoolWgsl` (`sky_frac` & clearcoat secondary).
    const secHeader = new Uint32Array([
      capacity.traceWidth,
      capacity.traceHeight,
      capacity.traceTilesX,
      capacity.secondaryLayout.maxSecondaryTiles
    ]);
    this.device.queue.writeBuffer(secondaryBase, 0, secHeader);

    return {
      capacity,
      gpuBytes,
      textures,
      buffers,
      uniform,
      lightingUniform,
      radiance,
      rawRad,
      rawAux,
      mirrorQueue,
      mirrorHits,
      mirrorArgs,
      statistics,
      virtualMotion,
      secondaryBase
    };
  }

  private retire(set: Workset | null, fence: Promise<void>): void {
    if (set === null) {
      return;
    }
    this.retiredGpuBytes += set.gpuBytes;
    const cleanup = (): void => {
      this.retiredGpuBytes = Math.max(0, this.retiredGpuBytes - set.gpuBytes);
      for (const tex of set.textures) {
        this.releaseResource(tex);
      }
      for (const buf of set.buffers) {
        this.releaseResource(buf);
      }
      this.bindGroups.clear();
    };
    void fence.then(cleanup, cleanup);
  }

  prepare(input: HybridReflectionsFrameInput): boolean {
    if (this.destroyed) {
      return false;
    }
    if (this.pending !== null) {
      this.abort();
    }
    const settings = resolveScreenSpaceReflectionsSettings(input.settings, {});
    let capacity: SssrCapacity;
    try {
      capacity = planSssrCapacity(
        input.width,
        input.height,
        this.device.limits,
        this.memory,
        input.diagnostic !== undefined,
        1,
        input.capture !== undefined,
        settings.reflectionResolution
      );
    } catch {
      return false;
    }

    const sameExtent =
      this.active !== null &&
      this.active.capacity.width === capacity.width &&
      this.active.capacity.height === capacity.height &&
      this.active.capacity.rate === capacity.rate;

    const set = sameExtent ? this.active! : this.createWorkset(capacity);
    const nextHistoryKey = screenSpaceReflectionsHistoryKey(settings);
    const historyValid =
      sameExtent &&
      this.hasPreviousCamera &&
      !input.reset &&
      nextHistoryKey === this.historyKey;

    const write: 0 | 1 = sameExtent ? (this.readIndex === 0 ? 1 : 0) : 0;
    this.frameTagCounter = ((this.frameTagCounter + 1) & 0xfff) || 1;
    const maxAlpha = screenSpaceReflectionsMaxAlpha(settings);

    this.pending = {
      input,
      set,
      write,
      historyValid,
      historyKey: nextHistoryKey,
      maxAlpha,
      strength: settings.strength,
      frameTag: this.frameTagCounter,
      compositeDiagnosticBits: reflectionDiagnosticBits("composite"),
      encoded: false,
      attached: false
    };
    return true;
  }

  get pendingMaxAlpha(): number {
    return this.pending?.maxAlpha ?? this.lastMaxAlpha;
  }

  get pendingWorkRate(): number {
    return this.pending?.set.capacity.rate ?? 0;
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

  encode(
    encoder: GPUCommandEncoder,
    sparseTileDispatchOverride?: { readonly tileArgs: GPUBuffer; readonly tileList: GPUBuffer }
  ): HybridReflectionsResolvedProduct {
    if (this.destroyed) {
      throw new Error("HybridReflectionsRuntime is destroyed");
    }
    const pending = this.requirePending();
    if (pending.encoded) {
      throw new Error("Unified Reflections frame was already encoded");
    }
    const { input, set, write, historyValid, maxAlpha, strength } = pending;
    const cap = set.capacity;
    const read: 0 | 1 = write === 0 ? 1 : 0;
    const sparseTileDispatch = sparseTileDispatchOverride ?? input.sparseTileDispatch;

    // 1. Upload SssrFrame uniform (672 B, exact ABI with SssrDebug).
    this.uniformF32.fill(0);
    const lastMip = Math.max(0, Math.min(cap.mipCount - 1, input.nearestDepth.mipLevelCount));
    this.uniformU32[0] = cap.width >>> 0;
    this.uniformU32[1] = cap.height >>> 0;
    this.uniformU32[2] = lastMip >>> 0;
    this.uniformU32[3] = input.gbufFrameIndex >>> 0;

    this.uniformF32[4] = maxAlpha;
    this.uniformF32[5] = input.settings.thicknessMeters / Math.max(input.settings.metersPerWorldUnit, 1e-4);
    this.uniformF32[6] = input.settings.temporalStability;
    this.uniformF32[7] = strength;

    const useSparseTiles =
      sparseTileDispatch !== undefined &&
      cap.rate === 2 &&
      input.diagnostic === undefined &&
      input.capture === undefined &&
      !lightingTermsCaptureArmed() &&
      input.writeStatistics !== true;
    const sparseTileListBuf = useSparseTiles ? sparseTileDispatch!.tileList : this.dummyWrfStorageBuf;

    this.uniformU32[8] = this.submittedPhase >>> 0;
    this.uniformU32[9] = useSparseTiles ? 1 : 0;
    this.uniformU32[10] = historyValid ? 1 : 0;
    this.uniformU32[11] = diagnosticModeCode(input.diagnostic?.mode);

    this.uniformU32[12] = cap.tilesX >>> 0;
    this.uniformU32[13] = this.device.limits.maxComputeWorkgroupsPerDimension >>> 0;
    this.uniformU32[14] = 28;
    this.uniformU32[15] = cap.mirrorQueueCapacity >>> 0;

    const shadowQuery = input.worldQuery?.shadowQuery ?? null;
    const canMirrorCwbvh = Boolean(
      shadowQuery !== null &&
        shadowQuery.shadowInlineReady &&
        pending.command !== undefined
    );

    this.uniformF32[16] = input.settings.metersPerWorldUnit;
    this.uniformF32[17] = input.allowCoat ? 1.0 : 0.0;
    this.uniformF32[18] = input.wrf ? 1.0 : 0.0;
    this.uniformF32[19] = canMirrorCwbvh ? 2.0 : 0.0;

    const captureBit = input.capture !== undefined ? 0x100 | (input.capture.mode === "raw" ? 0x200 : 0) : 0;
    const skyFracBit = lightingTermsCaptureArmed() ? 0x400 : 0;
    const statsBit = input.writeStatistics === true ? 0x800 : 0;
    this.uniformU32[20] = cap.workWidth >>> 0;
    this.uniformU32[21] = cap.workHeight >>> 0;
    this.uniformU32[22] = (cap.rate | captureBit | skyFracBit | statsBit) >>> 0;
    this.uniformU32[23] = 0;

    this.uniformF32.set(input.camera.inverseProjection, 24);
    this.uniformF32.set(input.camera.projection, 40);
    this.uniformF32.set(input.camera.view, 56);
    this.uniformF32.set(input.camera.inverseView, 72);
    this.uniformF32.set(input.camera.inverseViewProjection, 88);
    this.uniformF32.set(historyValid ? this.prevViewProj : input.camera.viewProjection, 104);
    this.uniformF32.set(historyValid ? this.prevInvProj : input.camera.inverseProjection, 120);
    this.uniformF32.set(input.camera.projection, 136);
    this.uniformF32.set(input.camera.viewProjection, 152);
    this.device.queue.writeBuffer(set.uniform, 0, this.uniformData);

    // 2. Upload ReflLightingParams uniform (64 B).
    this.lightingF32.fill(0);
    const sunDir = input.worldQuery?.sunDirection ?? [0, 1, 0];
    const sunIrr = input.worldQuery?.sunIrradiance ?? [0, 0, 0];
    const camPos = input.worldQuery?.cameraPosition ?? [
      input.camera.inverseView[12] ?? 0,
      input.camera.inverseView[13] ?? 0,
      input.camera.inverseView[14] ?? 0
    ];
    const hasSun = sunIrr[0] > 1e-5 || sunIrr[1] > 1e-5 || sunIrr[2] > 1e-5;
    const hasWrf = input.wrf !== null && input.wrf !== undefined;
    const hasSunCsm = input.sunCsm !== null && input.sunCsm !== undefined;
    const candidateSource=input.primarySource;
    const primarySource=candidateSource && candidateSource.frameIndex===input.gbufFrameIndex &&
      candidateSource.rt2===input.gbufRt2 && candidateSource.rt0.width===input.width && candidateSource.rt0.height===input.height &&
      candidateSource.identity.width===input.width && candidateSource.identity.height===input.height &&
      candidateSource.incident.width===Math.ceil(input.width/2) && candidateSource.incident.height===Math.ceil(input.height/2)
      ?candidateSource:null;

    this.lightingF32[0] = sunDir[0];
    this.lightingF32[1] = sunDir[1];
    this.lightingF32[2] = sunDir[2];
    this.lightingF32[3] = hasSun ? 1.0 : 0.0;

    this.lightingF32[4] = sunIrr[0];
    this.lightingF32[5] = sunIrr[1];
    this.lightingF32[6] = sunIrr[2];
    this.lightingF32[7] = Math.max(input.preExposure ?? 1.0, 1e-6);

    this.lightingF32[8] = camPos[0];
    this.lightingF32[9] = camPos[1];
    this.lightingF32[10] = camPos[2];
    this.lightingF32[11] = hasWrf ? 1.0 : 0.0;

    // Prepare mirror Core8 bind group up front so we only queue mirrors if Group 1 actually succeeds.
    let mirrorPipe: CompiledPipe | null = null;
    let mirrorG1: GPUBindGroup | null = null;
    if (canMirrorCwbvh && shadowQuery !== null && pending.command !== undefined) {
      shadowQuery.ensureTopLevelBuilt(pending.command);
      const wantWpo = shadowQuery.hasWindGeometry === true;
      if (wantWpo && this.mirrorWpoPipe === null && !this.mirrorWpoPending) {
        void this.prepareOpticalProfile(undefined, { withWpo: true });
      }
      // Wind geometry requires the same actual WPO variant; when cold,
      // retain unresolved instead of tracing a false rest-pose geometry.
      mirrorPipe = wantWpo ? this.mirrorWpoPipe : this.programs.mirrorTracePlain;
      if(mirrorPipe!==null)mirrorG1 = shadowQuery.encodeInlineCore8ShadowGroup(pending.command, mirrorPipe.g1!, { smoothNormals: false });
    }
    const mirrorActive = mirrorPipe !== null && mirrorG1 !== null;

    let lightFlags = 0;
    if (hasSunCsm) lightFlags |= 1;
    if (mirrorActive) lightFlags |= 2;
    if (input.allowCoat) lightFlags |= 8;
    if (write === 1) lightFlags |= 16;
    if (primarySource!==null)lightFlags|=32;

    this.lightingU32[12] = lightFlags >>> 0;
    this.lightingU32[13] = this.submittedPhase >>> 0;
    this.lightingU32[14] = cap.mirrorQueueCapacity >>> 0;
    this.lightingU32[15] = lastMip >>> 0;

    // Dynamic-AABB-guarded 2x1 mirror checkerboard: strictly disabled on F0, reset, whip-pans (>0.25m or >3deg),
    // or unknown moving instances without tight bounds; active on static & smooth motion outside dynamic AABB.
    const ivCur = input.camera.inverseView;
    const camPosCurX = ivCur[12] ?? camPos[0]!;
    const camPosCurY = ivCur[13] ?? camPos[1]!;
    const camPosCurZ = ivCur[14] ?? camPos[2]!;
    const camFwdX = ivCur[8] ?? 0;
    const camFwdY = ivCur[9] ?? 0;
    const camFwdZ = ivCur[10] ?? -1;
    const camStepDist = this.hasPreviousCamera
      ? Math.hypot(
          camPosCurX - this.prevCamPos[0]!,
          camPosCurY - this.prevCamPos[1]!,
          camPosCurZ - this.prevCamPos[2]!
        )
      : 1e9;
    const camCosRot = this.hasPreviousCamera
      ? camFwdX * this.prevCamFwd[0]! + camFwdY * this.prevCamFwd[1]! + camFwdZ * this.prevCamFwd[2]!
      : 0;
    const isCameraWhip = camStepDist > 0.25 || camCosRot < 0.9986; // > 0.25 m/frame or > 3.0 deg/frame
    const allowMirrorCb =
      historyValid &&
      !input.reset &&
      !isCameraWhip &&
      input.forceFullRateMirror !== true &&
      this.submittedPhase >= 2;
    const dynBox = input.dynamicBounds ?? null;
    if (dynBox !== null) {
      this.lightingF32[16] = dynBox.min[0] - 0.35;
      this.lightingF32[17] = dynBox.min[1] - 0.35;
      this.lightingF32[18] = dynBox.min[2] - 0.35;
      this.lightingF32[19] = 1.0;
      this.lightingF32[20] = dynBox.max[0] + 0.35;
      this.lightingF32[21] = dynBox.max[1] + 0.35;
      this.lightingF32[22] = dynBox.max[2] + 0.35;
      this.lightingF32[23] = allowMirrorCb ? 1.0 : 0.0;
    } else {
      this.lightingF32[16] = 0;
      this.lightingF32[17] = 0;
      this.lightingF32[18] = 0;
      this.lightingF32[19] = 0.0;
      this.lightingF32[20] = 0;
      this.lightingF32[21] = 0;
      this.lightingF32[22] = 0;
      this.lightingF32[23] = allowMirrorCb ? 1.0 : 0.0;
    }
    this.device.queue.writeBuffer(set.lightingUniform, 0, this.lightingData);
    this.device.queue.writeBuffer(set.mirrorArgs, 0, ZERO_MIRROR_ARGS);

    const depthView = input.depth.createView({ aspect: "depth-only" });
    const prevDepthView = (input.previousDepth ?? input.depth).createView({ aspect: "depth-only" });
    const hzbView = input.nearestDepth.createView();
    const rt1View = createNativeTextureView(input.gbufRt1);
    const rt2View = createNativeTextureView(input.gbufRt2);
    const lobesView = input.gbufReflectionLobes
      ? createNativeTextureView(input.gbufReflectionLobes)
      : this.dummyLobesView;
    const primaryIncidentView=primarySource?createNativeTextureView(primarySource.incident):this.dummyHdrView;
    const primaryRt0View=primarySource?createNativeTextureView(primarySource.rt0):this.dummyHdrView;
    const primaryIdentityView=primarySource?createNativeTextureView(primarySource.identity):this.dummyLobesView;
    const primaryClosurePool=primarySource?.closurePool??this.dummyWrfStorageBuf;
    const envSpecView = input.environmentSpecular ?? this.dummyHdrView;
    const rawRadView = createNativeTextureView(set.rawRad);
    const rawAuxView = createNativeTextureView(set.rawAux);

    const wrfParamsBuf = input.wrf?.params ?? this.dummyWrfParamsBuf;
    const wrfOccBuf = input.wrf?.occArena ?? this.dummyWrfStorageBuf;
    const wrfTotalBuf = input.wrf?.totalRadiance ?? this.dummyWrfStorageBuf;
    const wrfDirectBuf = input.wrf?.directRadiance ?? this.dummyWrfStorageBuf;

    const groupsX = Math.ceil(cap.workWidth / 8);
    const groupsY = Math.ceil(cap.workHeight / 8);

    // 3. Pass R1: Half-Res Hi-Z SSR + WorldRadianceField DDA + Mirror Queue Push.
    const r1G0 = this.bindGroups.create(this.device, {
      layout: this.programs.traceHizWrf.g0,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: { buffer: set.lightingUniform } },
        { binding: 2, resource: depthView },
        { binding: 3, resource: hzbView },
        { binding: 4, resource: rt1View },
        { binding: 5, resource: rt2View },
        { binding: 6, resource: lobesView },
        { binding: 7, resource: primaryIncidentView },
        { binding: 8, resource: primaryRt0View },
        { binding: 11, resource: primaryIdentityView },
        { binding: 12, resource: rawRadView },
        { binding: 13, resource: rawAuxView },
        { binding: 14, resource: { buffer: set.mirrorQueue } },
        { binding: 15, resource: { buffer: set.mirrorArgs } },
        { binding: 16, resource: { buffer: set.secondaryBase } }
      ]
    });
    const r1G1 = this.bindGroups.create(this.device, {
      layout: this.programs.traceHizWrf.g1,
      entries: [
        { binding: 0, resource: { buffer: wrfParamsBuf } },
        { binding: 1, resource: { buffer: wrfOccBuf } },
        { binding: 2, resource: { buffer: wrfTotalBuf } },
        { binding: 3, resource: { buffer: sparseTileListBuf } },
        { binding: 4, resource: { buffer: wrfDirectBuf } },
        { binding: 5, resource: { buffer: primaryClosurePool } },
        { binding: 6, resource: { buffer: input.sunCsm?.constants ?? this.dummyCsmConstBuf } },
        { binding: 7, resource: input.sunCsm?.atlasView ?? this.dummyCsmAtlasView },
        { binding: 8, resource: input.sunCsm?.compareSampler ?? this.dummyCsmSampler }
      ]
    });

    const pass1 = beginNativeComputePass(encoder, 184, { label: "Refl/TraceHiz" });
    pass1.setPipeline(this.programs.traceHizWrf.pipeline);
    pass1.setBindGroup(0, r1G0);
    pass1.setBindGroup(1, r1G1);
    if (useSparseTiles) {
      pass1.dispatchWorkgroupsIndirect(sparseTileDispatch!.tileArgs, 0);
    } else {
      pass1.dispatchWorkgroups(groupsX, groupsY);
    }
    pass1.end();

    // 4. Pass R1b: Decoupled Sparse Indirect Core8 Mirror Trace -> Lean Mirror Shade (0 workgroups when mirrorCount == 0).
    if (mirrorActive && mirrorPipe !== null && mirrorG1 !== null) {
      const mTraceG0 = this.bindGroups.create(this.device, {
        layout: mirrorPipe.g0,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.lightingUniform } },
          { binding: 2, resource: { buffer: set.mirrorArgs } },
          { binding: 3, resource: { buffer: set.mirrorQueue } },
          { binding: 4, resource: depthView },
          { binding: 5, resource: rt2View },
          { binding: 6, resource: { buffer: set.mirrorHits } },
          { binding: 7, resource: primaryIdentityView }
        ]
      });
      const mShadeG0 = this.bindGroups.create(this.device, {
        layout: this.programs.mirrorShade.g0,
        entries: [
          { binding: 0, resource: { buffer: set.uniform } },
          { binding: 1, resource: { buffer: set.lightingUniform } },
          { binding: 2, resource: { buffer: set.mirrorArgs } },
          { binding: 3, resource: { buffer: set.mirrorQueue } },
          { binding: 4, resource: { buffer: set.mirrorHits } },
          { binding: 5, resource: rawRadView },
          { binding: 6, resource: rawAuxView },
          { binding: 7, resource: envSpecView },
          { binding: 8, resource: this.linearSampler },
          { binding: 9, resource: primaryIncidentView },
          { binding: 10, resource: primaryRt0View },
          { binding: 11, resource: rt1View },
          { binding: 12, resource: rt2View },
          { binding: 13, resource: primaryIdentityView },
          { binding: 14, resource: depthView }
        ]
      });
      const mShadeG1 = this.bindGroups.create(this.device, {
        layout: this.programs.mirrorShade.g1,
        entries: [
          { binding: 0, resource: { buffer: wrfParamsBuf } },
          { binding: 1, resource: { buffer: wrfOccBuf } },
          { binding: 2, resource: { buffer: wrfTotalBuf } },
          { binding: 3, resource: { buffer: wrfDirectBuf } },
          { binding: 4, resource: { buffer: input.sunCsm?.constants ?? this.dummyCsmConstBuf } },
          { binding: 5, resource: input.sunCsm?.atlasView ?? this.dummyCsmAtlasView },
          { binding: 6, resource: input.sunCsm?.compareSampler ?? this.dummyCsmSampler },
          { binding: 7, resource: { buffer: primaryClosurePool } }
        ]
      });
      const pass1b = beginNativeComputePass(encoder, 390, { label: "Refl/TraceCwbvh8" });
      pass1b.setPipeline(mirrorPipe.pipeline);
      pass1b.setBindGroup(0, mTraceG0);
      pass1b.setBindGroup(1, mirrorG1);
      pass1b.dispatchWorkgroupsIndirect(set.mirrorArgs, 0);
      pass1b.setPipeline(this.programs.mirrorShade.pipeline);
      pass1b.setBindGroup(0, mShadeG0);
      pass1b.setBindGroup(1, mShadeG1);
      pass1b.dispatchWorkgroupsIndirect(set.mirrorArgs, 0);
      pass1b.end();
    }

    // 5. Pass R2: Fused LDS Roughness-Guided Spatial Filter + Temporal Resolve.
    const r2G0 = this.bindGroups.create(this.device, {
      layout: this.programs.temporalSpatial.g0,
      entries: [
        { binding: 0, resource: { buffer: set.uniform } },
        { binding: 1, resource: rawRadView },
        { binding: 2, resource: rawAuxView },
        { binding: 3, resource: createNativeTextureView(set.radiance[read]) },
        { binding: 4, resource: depthView },
        { binding: 5, resource: prevDepthView },
        { binding: 6, resource: rt2View },
        { binding: 7, resource: createNativeTextureView(input.identity) },
        { binding: 8, resource: createNativeTextureView(input.previousIdentity) }
      ]
    });
    const r2G1 = this.bindGroups.create(this.device, {
      layout: this.programs.temporalSpatial.g1!,
      entries: [
        { binding: 0, resource: createNativeTextureView(set.radiance[write]) },
        { binding: 1, resource: createNativeTextureView(set.virtualMotion) },
        { binding: 2, resource: { buffer: set.statistics[write] } },
        { binding: 3, resource: { buffer: input.currentExposure } },
        { binding: 4, resource: { buffer: input.previousExposure } },
        { binding: 5, resource: { buffer: set.secondaryBase } },
        { binding: 6, resource: { buffer: input.diagnostic?.buffer ?? this.dummyDiagBuf } },
        {
          binding: 7,
          resource: input.capture ? createNativeTextureView(input.capture.texture) : this.dummyCaptureView
        },
        { binding: 8, resource: { buffer: sparseTileListBuf } }
      ]
    });
    const pass2 = beginNativeComputePass(encoder, 185, { label: "Refl/Denoise" });
    pass2.setPipeline(this.programs.temporalSpatial.pipeline);
    pass2.setBindGroup(0, r2G0);
    pass2.setBindGroup(1, r2G1);
    if (useSparseTiles) {
      pass2.dispatchWorkgroupsIndirect(sparseTileDispatch!.tileArgs, 0);
    } else {
      pass2.dispatchWorkgroups(groupsX, groupsY);
    }
    pass2.end();

    pending.encoded = true;
    return this.frame.resolved;
  }

  commit(fence: Promise<void>): void {
    const pending = this.pending;
    if (pending === null) {
      return;
    }
    this.pending = null;
    if (this.active !== null && this.active !== pending.set) {
      this.retire(this.active, this.lastFence);
    }
    this.active = pending.set;
    this.readIndex = pending.write;
    this.historyKey = pending.historyKey;
    this.prevViewProj.set(pending.input.camera.viewProjection);
    this.prevInvProj.set(pending.input.camera.inverseProjection);
    const iv = pending.input.camera.inverseView;
    this.prevCamPos[0] = iv[12] ?? 0;
    this.prevCamPos[1] = iv[13] ?? 0;
    this.prevCamPos[2] = iv[14] ?? 0;
    this.prevCamFwd[0] = iv[8] ?? 0;
    this.prevCamFwd[1] = iv[9] ?? 0;
    this.prevCamFwd[2] = iv[10] ?? -1;
    this.hasPreviousCamera = true;
    this.lastMaxAlpha = pending.maxAlpha;
    this.lastStrength = pending.strength;
    this.submittedPhase = (this.submittedPhase + 1) >>> 0;
    this.lastFence = fence;
  }

  abort(): void {
    const pending = this.pending;
    if (pending === null) {
      return;
    }
    this.pending = null;
    if (pending.set !== this.active) {
      this.retire(pending.set, Promise.resolve());
    }
  }

  invalidate(): void {
    this.hasPreviousCamera = false;
    this.historyKey = "";
  }

  releaseHistory(): void {
    this.abort();
    this.invalidate();
    this.retire(this.active, this.lastFence);
    this.active = null;
  }

  private requirePending(): PendingFrame {
    if (this.pending === null) {
      throw new Error("Unified Reflections requires prepare() before access");
    }
    return this.pending;
  }

  get frame(): {
    readonly radiance: GPUTexture;
    readonly virtualMotion: GPUTexture;
    readonly statistics: GPUBuffer;
    readonly secondaryBase: GPUBuffer;
    readonly depth: GPUTexture;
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
    return {
      radiance,
      virtualMotion: set.virtualMotion,
      statistics: set.statistics[write],
      secondaryBase: set.secondaryBase,
      depth: input.nearestDepth,
      historyValid: pending.historyValid,
      capacity: set.capacity,
      uniform: set.uniform,
      currentExposure: input.currentExposure,
      capturedSignal: input.capture?.texture,
      resolved: {
        radiance,
        virtualMotion: set.virtualMotion,
        statistics: set.statistics[write],
        secondaryBase: set.secondaryBase,
        workWidth: set.capacity.workWidth,
        workHeight: set.capacity.workHeight,
        rate: set.capacity.rate,
        traceMode: set.capacity.traceMode,
        secMapBank: write,
        secFiltered: false,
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
      this.retiredGpuBytes +
      (this.active?.gpuBytes ?? 0) +
      (this.pending && this.pending.set !== this.active ? this.pending.set.gpuBytes : 0)
    );
  }

  get reservedBytes(): number {
    return this.allocatedBytes;
  }

  get phase(): number {
    return this.submittedPhase;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.abort();
    this.retire(this.active, this.lastFence);
    this.active = null;
    const cleanupGlobals = (): void => {
      this.releaseResource(this.dummyLobesTex);
      this.releaseResource(this.dummyHdrTex);
      this.releaseResource(this.dummyCaptureTex);
      this.releaseResource(this.dummyDiagBuf);
      this.releaseResource(this.dummyWrfParamsBuf);
      this.releaseResource(this.dummyWrfStorageBuf);
      this.releaseResource(this.dummyCsmConstBuf);
      this.releaseResource(this.dummyCsmAtlasTex);
      this.bindGroups.clear();
    };
    void this.lastFence.then(cleanupGlobals, cleanupGlobals);
  }
}

export { HybridReflectionsRuntime as SssrRuntime };
