import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { GlobalWindBindings } from "../foliage/GlobalWindField.js";
import { loadSssrNoiseTables } from "../reflections/SssrNoiseData.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUViewContext } from "../ViewContext.js";
import {
  GI_BRICK_SH_ACCUM_WORDS,
  GI_BRICK_SH_PARAMS_BYTES,
  GI_BRICK_SH_SLOTS,
  GI_BRICK_SH_SPACING,
  GI_PIXEL_DENOISE_PARAMS_BYTES,
  giBrickShInjectWgsl,
  giBrickShResolveWgsl,
  GI_SCREEN_PROBE_GEOMETRY_BYTES,
  GI_SCREEN_PROBE_LIT_MAX_FOOTPRINT,
  GI_SCREEN_PROBE_OCT_SIZE,
  GI_SCREEN_PROBE_PARAMS_BYTES,
  GI_SCREEN_PROBE_QUEUE_ITEM_BYTES,
  GI_SCREEN_PROBE_RAY_DIR_BYTES,
  GI_SCREEN_PROBE_RAY_SAMPLE_BYTES,
  GI_SCREEN_PROBE_TILE,
  giPixelDenoiseDiv,
  giPixelDenoiseGrid,
  giPixelSpatialFilterWgsl,
  giPixelTemporalResolveWgsl,
  giScreenProbeGrid,
  giScreenProbeOctSize,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbePrepareWgsl,
  giScreenProbeRaysPerProbe,
  giScreenProbeCaptureLitWgsl,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
  giScreenProbeShSpatialWgsl,
  giScreenProbeWorldTraceWgsl,
} from "../../shaders/gi/gi_screen_probe.js";
import type { GiSurfaceCache } from "./GiSurfaceCache.js";
import type { GiWorldRadianceCache } from "./GiWorldRadianceCache.js";
import type { GiWorldSdf } from "./GiWorldSdf.js";
import { GI_WRC_META_BYTES, GI_WRC_PARAMS_BYTES } from "../../shaders/gi/gi_world_radiance_cache.js";
import type { GlobalIlluminationProfile } from "./GlobalIlluminationSettings.js";

export interface GiScreenProbeOutput {
  readonly diffuse: GPUTexture;
  readonly visibility: GPUTexture;
  readonly identity: GPUTexture;
  readonly octFiltered: GPUTexture;
  readonly probeGeometry: GPUBuffer;
}

export interface GiScreenProbeEncodeInput {
  readonly view: GPUViewContext;
  readonly width: number;
  readonly height: number;
  readonly profile: GlobalIlluminationProfile;
  readonly frameIndex: number;
  readonly resetHistory: boolean;
  readonly lightingResponse: 0 | 1 | 2 | boolean;
  readonly viewProjectionMatrix: ArrayLike<number>;
  readonly cameraPosition?: readonly [number, number, number];
  readonly cameraForward?: readonly [number, number, number];
  readonly depth: GPUTexture;
  readonly nearest: GPUTexture;
  readonly camera: GPUBuffer;
  readonly geometry?: NativeSurfaceGeometry;
  readonly visibility?: GPUTexture;
  readonly instanceId?: GPUTexture;
  readonly gbufRt2?: GPUTexture;
  readonly gbufFrameIndex?: number;
  readonly worldSdf: GiWorldSdf;
  readonly surfaceCache: GiSurfaceCache;
  readonly worldRadianceCache?: GiWorldRadianceCache | null;
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly wind: GlobalWindBindings;
}

interface ScreenProbeCorePipelines {
  readonly place: GPUComputePipeline;
  readonly prepare: GPUComputePipeline;
  readonly screenResolve: GPUComputePipeline;
  readonly captureLit: GPUComputePipeline;
  readonly probeShSpatial2: GPUComputePipeline;
  readonly probeShSpatial3: GPUComputePipeline;
  readonly brickShInject: GPUComputePipeline;
  readonly brickShResolve: GPUComputePipeline;
  readonly pixelTemporal: GPUComputePipeline;
  readonly pixelSpatial1: GPUComputePipeline;
  readonly pixelSpatial2: GPUComputePipeline;
}

interface ScreenProbeOctPipelines {
  readonly screenTrace: GPUComputePipeline;
  readonly octTemporal: GPUComputePipeline;
  readonly octSpatialSh: GPUComputePipeline;
}

const corePipelineCache = new WeakMap<GPUDevice, Promise<ScreenProbeCorePipelines>>();
const octPipelineCache = new WeakMap<GPUDevice, Map<4 | 8, Promise<ScreenProbeOctPipelines>>>();
const worldTracePipelineCache = new WeakMap<GPUDevice, Map<boolean, Promise<GPUComputePipeline>>>();

function compileCompute(
  device: GPUDevice,
  label: string,
  code: string,
  entryPoint: string,
  priority: PipelineCompilationPriority
): Promise<GPUComputePipeline> {
  const queue = PipelineCompilationQueue.forDevice(device);
  const module = device.createShaderModule({ label, code });
  return queue.run(
    () =>
      device.createComputePipelineAsync({
        label,
        layout: "auto",
        compute: { module, entryPoint },
      }),
    label,
    priority
  );
}

function compileCorePipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<ScreenProbeCorePipelines> {
  let pending = corePipelineCache.get(device);
  if (pending === undefined) {
    pending = Promise.all([
      compileCompute(device, "GI/screen probe place", giScreenProbePlaceWgsl(), "gi_screen_probe_place", priority),
      compileCompute(device, "GI/screen probe prepare", giScreenProbePrepareWgsl(), "gi_screen_probe_prepare", priority),
      compileCompute(device, "GI/screen probe hit resolve", giScreenProbeScreenResolveWgsl(), "gi_screen_probe_screen_resolve", priority),
      compileCompute(device, "GI/screen probe capture lit", giScreenProbeCaptureLitWgsl(), "gi_screen_probe_capture_lit", priority),
      compileCompute(device, "GI/screen probe sh spatial s2", giScreenProbeShSpatialWgsl(2), "gi_screen_probe_sh_spatial", priority),
      compileCompute(device, "GI/screen probe sh spatial s3", giScreenProbeShSpatialWgsl(3), "gi_screen_probe_sh_spatial", priority),
      compileCompute(device, "GI/world brick sh inject", giBrickShInjectWgsl(), "gi_brick_sh_inject", priority),
      compileCompute(device, "GI/world brick sh resolve", giBrickShResolveWgsl(), "gi_brick_sh_resolve", priority),
      compileCompute(device, "GI/pixel temporal resolve", giPixelTemporalResolveWgsl(), "gi_pixel_temporal_resolve", priority),
      compileCompute(device, "GI/pixel spatial atrous s1", giPixelSpatialFilterWgsl(1, false), "gi_pixel_spatial_filter", priority),
      compileCompute(device, "GI/pixel spatial atrous s2", giPixelSpatialFilterWgsl(2, true), "gi_pixel_spatial_filter", priority),
    ]).then(
      ([
        place,
        prepare,
        screenResolve,
        captureLit,
        probeShSpatial2,
        probeShSpatial3,
        brickShInject,
        brickShResolve,
        pixelTemporal,
        pixelSpatial1,
        pixelSpatial2,
      ]) => ({
        place,
        prepare,
        screenResolve,
        captureLit,
        probeShSpatial2,
        probeShSpatial3,
        brickShInject,
        brickShResolve,
        pixelTemporal,
        pixelSpatial1,
        pixelSpatial2,
      })
    );
    corePipelineCache.set(device, pending);
    void pending.catch(() => {
      corePipelineCache.delete(device);
    });
  }
  return pending;
}

function compileOctPipelines(
  device: GPUDevice,
  octSize: 4 | 8,
  priority = PipelineCompilationPriority.Normal
): Promise<ScreenProbeOctPipelines> {
  let byOct = octPipelineCache.get(device);
  if (byOct === undefined) {
    byOct = new Map();
    octPipelineCache.set(device, byOct);
  }
  let pending = byOct.get(octSize);
  if (pending === undefined) {
    const subgroups = device.features.has("subgroups");
    const suffix = `${octSize}x${octSize}`;
    pending = Promise.all([
      compileCompute(device, `GI/screen probe march ${suffix}`, giScreenProbeScreenTraceWgsl(subgroups, octSize), "gi_screen_probe_screen_trace", priority),
      compileCompute(device, `GI/screen probe oct temporal ${suffix}`, giScreenProbeOctTemporalWgsl(octSize), "gi_screen_probe_oct_temporal", priority),
      compileCompute(device, `GI/screen probe oct spatial sh ${suffix}`, giScreenProbeOctSpatialShWgsl(octSize), "gi_screen_probe_oct_spatial_sh", priority),
    ]).then(([screenTrace, octTemporal, octSpatialSh]) => ({
      screenTrace,
      octTemporal,
      octSpatialSh,
    }));
    byOct.set(octSize, pending);
    void pending.catch(() => {
      byOct!.delete(octSize);
    });
  }
  return pending;
}

function compileWorldTracePipeline(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  let byPhysical = worldTracePipelineCache.get(device);
  if (byPhysical === undefined) {
    byPhysical = new Map();
    worldTracePipelineCache.set(device, byPhysical);
  }
  let pending = byPhysical.get(physical);
  if (pending === undefined) {
    const label = physical ? "GI/screen probe world trace (physical)" : "GI/screen probe world trace (authored)";
    pending = compileCompute(device, label, giScreenProbeWorldTraceWgsl(physical), "gi_screen_probe_world_trace", priority);
    byPhysical.set(physical, pending);
    void pending.catch(() => {
      byPhysical!.delete(physical);
    });
  }
  return pending;
}

interface ScreenProbeViewResources {
  readonly width: number;
  readonly height: number;
  readonly profile: GlobalIlluminationProfile;
  readonly gridW: number;
  readonly gridH: number;
  readonly pxGridW: number;
  readonly pxGridH: number;
  readonly pxDiv: number;
  readonly octSize: 4 | 8;
  readonly spp: number;
  readonly maxRays: number;
  readonly bytes: number;
  readonly handles: ResourceHandle[];
  readonly octHistory: readonly [GPUTexture, GPUTexture];
  readonly octHistoryView: readonly [GPUTextureView, GPUTextureView];
  readonly octFiltered: GPUTexture;
  readonly octFilteredView: GPUTextureView;
  readonly tempMeta: readonly [GPUTexture, GPUTexture];
  readonly tempMetaView: readonly [GPUTextureView, GPUTextureView];
  readonly probeAge: readonly [GPUTexture, GPUTexture];
  readonly probeAgeView: readonly [GPUTextureView, GPUTextureView];
  readonly probeSh0: GPUTexture;
  readonly probeSh0View: GPUTextureView;
  readonly probeSh1: GPUTexture;
  readonly probeSh1View: GPUTextureView;
  readonly probeShTmp0: GPUTexture;
  readonly probeShTmp0View: GPUTextureView;
  readonly probeShTmp1: GPUTexture;
  readonly probeShTmp1View: GPUTextureView;
  readonly probeFiltMeta: GPUTexture;
  readonly probeFiltMetaView: GPUTextureView;
  readonly pixelSh0: readonly [GPUTexture, GPUTexture];
  readonly pixelSh0View: readonly [GPUTextureView, GPUTextureView];
  readonly pixelSh1: readonly [GPUTexture, GPUTexture];
  readonly pixelSh1View: readonly [GPUTextureView, GPUTextureView];
  readonly pixelMeta: readonly [GPUTexture, GPUTexture];
  readonly pixelMetaView: readonly [GPUTextureView, GPUTextureView];
  readonly pixelMoments: readonly [GPUTexture, GPUTexture];
  readonly pixelMomentsView: readonly [GPUTextureView, GPUTextureView];
  readonly outSh0: GPUTexture;
  readonly outSh0View: GPUTextureView;
  readonly outSh1: GPUTexture;
  readonly outSh1View: GPUTextureView;
  readonly outMeta: GPUTexture;
  readonly outMetaView: GPUTextureView;
  readonly prevLitColor: GPUTexture;
  readonly prevLitColorView: GPUTextureView;
  readonly prevLitW: number;
  readonly prevLitH: number;
  readonly probeGeometry: GPUBuffer;
  readonly raySamples: GPUBuffer;
  readonly rayDirs: GPUBuffer;
  readonly rayQueue: GPUBuffer;
  readonly counters: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly paramsUniform: GPUBuffer;
  readonly pixelParamsUniform: GPUBuffer;
  readonly brickParamsUniform: GPUBuffer;
  readonly gbufCtrlUniform: GPUBuffer;
  readonly brickMeta: GPUBuffer;
  readonly brickSh0: GPUBuffer;
  readonly brickSh1: GPUBuffer;
  readonly brickAccum: GPUBuffer;
  cachedPipes: ScreenProbeCorePipelines | null;
  cachedOctPipes: ScreenProbeOctPipelines | null;
  screenTraceG1: GPUBindGroup | null;
  prepareG0: GPUBindGroup | null;
  screenResolveG0: GPUBindGroup | null;
  octTemporalG0: readonly [GPUBindGroup, GPUBindGroup] | null;
  octSpatialShG0: readonly [GPUBindGroup, GPUBindGroup] | null;
  probeShSpatial2G0: GPUBindGroup | null;
  probeShSpatial3G0: GPUBindGroup | null;
  brickShInjectG0: GPUBindGroup | null;
  brickShResolveG0: GPUBindGroup | null;
  pixelTemporalG2: readonly [GPUBindGroup, GPUBindGroup] | null;
  pixelSpatial1G0: readonly [GPUBindGroup, GPUBindGroup] | null;
  pixelSpatial2G0: readonly [GPUBindGroup, GPUBindGroup] | null;
  ping: 0 | 1;
  hasHistory: boolean;
  prevLitViewFrame: number;
  hasPrevCamPose: boolean;
  prevViewProjection: Float32Array;
  prevCamPos: Float32Array;
  prevCamFwd: Float32Array;
}

/**
 * G6-P per-View screen probe owner (16x16 probes + 8x8 hemisphere octahedral radiance atlas).
 * Traces 8 spp (perf) / 32 spp (quality) via Compact Indirect screen->SDF resolution, maintains
 * per-direction octahedral radiance+hitDist history, performs workgroup shared-memory 3x3
 * parallax-corrected directional spatial reuse directly into SH-L1 (replacing 64 px À-Trous),
 * and outputs Anchor A6 bindings 17/18/19 via lightweight pixel edge resolve.
 */
export class GiScreenProbes {
  private readonly device: GPUDevice;
  private readonly accounting: ResourceAccounting | undefined;
  private readonly views = new Map<GPUViewContext, ScreenProbeViewResources>();
  private readonly sharedHandles: ResourceHandle[] = [];
  private readonly dummyNoise: GPUBuffer;
  private readonly paramsData = new ArrayBuffer(GI_SCREEN_PROBE_PARAMS_BYTES);
  private readonly paramsU32 = new Uint32Array(this.paramsData);
  private readonly paramsF32 = new Float32Array(this.paramsData);
  private readonly pixelParamsData = new ArrayBuffer(GI_PIXEL_DENOISE_PARAMS_BYTES);
  private readonly pixelParamsU32 = new Uint32Array(this.pixelParamsData);
  private readonly pixelParamsF32 = new Float32Array(this.pixelParamsData);
  private readonly brickParamsData = new ArrayBuffer(GI_BRICK_SH_PARAMS_BYTES);
  private readonly brickParamsI32 = new Int32Array(this.brickParamsData);
  private readonly brickParamsU32 = new Uint32Array(this.brickParamsData);
  private readonly gbufCtrlData = new Uint32Array(4);
  private dummyEnvTex: GPUTexture | null = null;
  private dummyEnvView: GPUTextureView | null = null;
  private dummyGbufRt2Tex: GPUTexture | null = null;
  private dummyGbufRt2View: GPUTextureView | null = null;
  private dummyInstanceIdTex: GPUTexture | null = null;
  private dummyInstanceIdView: GPUTextureView | null = null;
  private dummyWrcResources: {
    readonly params: GPUBuffer;
    readonly meta: GPUBuffer;
    readonly marks: GPUBuffer;
    readonly atlas: GPUTexture;
    readonly atlasView: GPUTextureView;
  } | null = null;
  private noiseBuffer: GPUBuffer | null = null;
  private noiseHandle: ResourceHandle | null = null;
  private pipelines: ScreenProbeCorePipelines | null = null;
  private readonly octPipelines = new Map<4 | 8, ScreenProbeOctPipelines>();
  private readonly worldTracePipelines = new Map<boolean, GPUComputePipeline>();
  private readonly pendingVariants = new Set<string>();
  private readonly pendingJobs = new Set<Promise<void>>();
  private stopped = false;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined) {
    this.device = device;
    this.accounting = accounting;
    this.dummyNoise = device.createBuffer({
      label: "GI screen probes dummy noise",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if (accounting !== undefined) {
      this.sharedHandles.push(
        accounting.created(
          { kind: "buffer", category: "resident", owner: "GI/screen probes", label: this.dummyNoise.label, bytes: 16 },
          this.dummyNoise
        )
      );
    }
    void loadSssrNoiseTables()
      .then((data) => {
        if (this.stopped) return;
        const buf = device.createBuffer({
          label: "GI screen probes blue noise",
          size: data.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(buf, 0, data);
        this.noiseBuffer = buf;
        if (this.accounting !== undefined) {
          this.noiseHandle = this.accounting.created(
            { kind: "buffer", category: "resident", owner: "GI/screen probes", label: buf.label, bytes: buf.size },
            buf
          );
        }
      })
      .catch(() => {
        // Fallback PCG hash remains active when blue-noise.bin cannot be fetched (e.g. isolated unit tests).
      });
  }

  static prewarm(
    device: GPUDevice,
    options: Readonly<{ octSize: 4 | 8; physical: boolean }>,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    void loadSssrNoiseTables().catch(() => undefined);
    return Promise.all([
      compileCorePipelines(device, priority),
      compileOctPipelines(device, options.octSize, priority),
      compileWorldTracePipeline(device, options.physical, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    initial?: Readonly<{ octSize?: 4 | 8; physical?: boolean }>
  ): Promise<GiScreenProbes> {
    const owner = new GiScreenProbes(device, accounting);
    const coreJob = compileCorePipelines(device).then((compiled) => {
      if (owner.stopped) return;
      owner.pipelines = compiled;
    });
    owner.trackJob(coreJob);
    if (initial?.octSize !== undefined) {
      owner.ensureOctVariant(initial.octSize);
    } else {
      owner.ensureOctVariant(4);
      owner.ensureOctVariant(8);
    }
    if (initial?.physical !== undefined) {
      owner.ensureWorldTraceVariant(initial.physical);
    } else {
      owner.ensureWorldTraceVariant(false);
      owner.ensureWorldTraceVariant(true);
    }
    return owner;
  }

  private trackJob(job: Promise<void>): void {
    const tracked = job.catch(() => undefined).finally(() => {
      this.pendingJobs.delete(tracked);
    });
    this.pendingJobs.add(tracked);
  }

  private ensureOctVariant(octSize: 4 | 8): void {
    const key = `oct:${octSize}`;
    if (this.stopped || this.octPipelines.has(octSize) || this.pendingVariants.has(key)) {
      return;
    }
    this.pendingVariants.add(key);
    const job = compileOctPipelines(this.device, octSize)
      .then((compiled) => {
        if (this.stopped) return;
        this.octPipelines.set(octSize, compiled);
      })
      .finally(() => {
        this.pendingVariants.delete(key);
      });
    this.trackJob(job);
  }

  private ensureWorldTraceVariant(physical: boolean): void {
    const key = `wt:${physical}`;
    if (this.stopped || this.worldTracePipelines.has(physical) || this.pendingVariants.has(key)) {
      return;
    }
    this.pendingVariants.add(key);
    const job = compileWorldTracePipeline(this.device, physical)
      .then((compiled) => {
        if (this.stopped) return;
        this.worldTracePipelines.set(physical, compiled);
      })
      .finally(() => {
        this.pendingVariants.delete(key);
      });
    this.trackJob(job);
  }

  private getDummyEnvironment(): GPUTextureView {
    if (this.dummyEnvView === null) {
      const tex = this.device.createTexture({
        label: "GI screen probes dummy environment",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      this.dummyEnvTex = tex;
      this.dummyEnvView = tex.createView();
    }
    return this.dummyEnvView;
  }

  private getDummyWrc() {
    if (this.dummyWrcResources === null) {
      const device = this.device;
      const params = device.createBuffer({
        label: "GI screen probes dummy WRC params",
        size: GI_WRC_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const meta = device.createBuffer({
        label: "GI screen probes dummy WRC meta",
        size: GI_WRC_META_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const marks = device.createBuffer({
        label: "GI screen probes dummy WRC marks",
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const atlas = device.createTexture({
        label: "GI screen probes dummy WRC atlas",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      device.queue.writeBuffer(params, 0, new Uint32Array(GI_WRC_PARAMS_BYTES / 4));
      this.dummyWrcResources = { params, meta, marks, atlas, atlasView: atlas.createView() };
    }
    return this.dummyWrcResources;
  }

  get ready(): boolean {
    return (
      !this.stopped &&
      this.pipelines !== null &&
      this.octPipelines.size > 0 &&
      this.worldTracePipelines.size > 0
    );
  }

  isReadyFor(profile: GlobalIlluminationProfile, physical: boolean): boolean {
    if (this.stopped) return false;
    const octSize = giScreenProbeOctSize(profile);
    const octReady = this.octPipelines.has(octSize);
    const wtReady = this.worldTracePipelines.has(physical);
    if (!octReady) this.ensureOctVariant(octSize);
    if (!wtReady) this.ensureWorldTraceVariant(physical);
    return this.pipelines !== null && octReady && wtReady;
  }

  get viewCount(): number {
    return this.views.size;
  }

  get byteLength(): number {
    let total = this.dummyNoise.size + (this.noiseBuffer?.size ?? 0);
    for (const view of this.views.values()) {
      total += view.bytes;
    }
    return total;
  }

  /** Read-only GPU resource handles for validation oracles (never allocates or submits). */
  oracleViewResources(view?: GPUViewContext): {
    readonly width: number;
    readonly height: number;
    readonly gridW: number;
    readonly gridH: number;
    readonly spp: number;
    readonly maxRays: number;
    readonly probeGeometry: GPUBuffer;
    readonly raySamples: GPUBuffer;
    readonly rayDirs: GPUBuffer;
    readonly missQueue: GPUBuffer;
    readonly hitQueue: GPUBuffer;
    readonly counters: GPUBuffer;
    readonly octHistory: readonly [GPUTexture, GPUTexture];
    readonly probeSh0: GPUTexture;
    readonly probeSh1: GPUTexture;
    readonly probeFiltMeta: GPUTexture;
    readonly outSh0: GPUTexture;
    readonly outSh1: GPUTexture;
    readonly outMeta: GPUTexture;
  } | null {
    const state = view !== undefined ? this.views.get(view) : this.views.values().next().value;
    if (state === undefined) {
      return null;
    }
    return {
      width: state.width,
      height: state.height,
      gridW: state.gridW,
      gridH: state.gridH,
      spp: state.spp,
      maxRays: state.maxRays,
      probeGeometry: state.probeGeometry,
      raySamples: state.raySamples,
      rayDirs: state.rayDirs,
      missQueue: state.rayQueue,
      hitQueue: state.rayQueue,
      counters: state.counters,
      octHistory: state.octHistory,
      probeSh0: state.probeSh0,
      probeSh1: state.probeSh1,
      probeFiltMeta: state.probeFiltMeta,
      outSh0: state.outSh0,
      outSh1: state.outSh1,
      outMeta: state.outMeta,
    };
  }

  /** Ensures per-View probe textures match `(width, height, profile)` and returns the
   * output bindings (17/18/19) for `GiRendererFrame`. Retires replaced View resources
   * after `retireFence` when resizing or changing profile. */
  prepareView(
    view: GPUViewContext,
    width: number,
    height: number,
    profile: GlobalIlluminationProfile,
    retireFence: Promise<void>
  ): GiScreenProbeOutput {
    let state = this.views.get(view);
    if (
      state === undefined ||
      state.width !== width ||
      state.height !== height ||
      state.profile !== profile
    ) {
      if (state !== undefined) {
        const obsolete = state;
        void retireFence.catch(() => undefined).then(() => this.destroyViewResources(obsolete));
      }
      state = this.allocateViewResources(width, height, profile);
      this.views.set(view, state);
    }
    return {
      diffuse: state.outSh0,
      visibility: state.outSh1,
      identity: state.outMeta,
      octFiltered: state.octFiltered,
      probeGeometry: state.probeGeometry,
    };
  }

  private allocateViewResources(
    width: number,
    height: number,
    profile: GlobalIlluminationProfile
  ): ScreenProbeViewResources {
    const device = this.device;
    const accounting = this.accounting;
    const grid = giScreenProbeGrid(width, height);
    const pxDiv = giPixelDenoiseDiv(profile);
    const pxGrid = giPixelDenoiseGrid(width, height, profile);
    const octSize = giScreenProbeOctSize(profile);
    const spp = giScreenProbeRaysPerProbe(profile);
    const maxRays = grid.count * spp;
    const octW = grid.width * octSize;
    const octH = grid.height * octSize;
    const handles: ResourceHandle[] = [];
    let bytes = 0;

    const makeTexSized = (label: string, tw: number, th: number, format: GPUTextureFormat, bpp: number): GPUTexture => {
      const tex = device.createTexture({
        label,
        size: [tw, th],
        format,
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      const size = tw * th * bpp;
      bytes += size;
      if (accounting !== undefined) {
        handles.push(
          accounting.created({ kind: "texture", category: "resident", owner: "GI/screen probes", label, bytes: size }, tex)
        );
      }
      return tex;
    };
    const makeTex = (label: string, format: GPUTextureFormat, bpp: number): GPUTexture =>
      makeTexSized(label, grid.width, grid.height, format, bpp);
    const makeOctTex = (label: string): GPUTexture =>
      makeTexSized(label, octW, octH, "rgba16float", 8);
    const makePxTex = (label: string, format: GPUTextureFormat, bpp: number): GPUTexture =>
      makeTexSized(label, pxGrid.width, pxGrid.height, format, bpp);

    const makeBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const aligned = Math.max(16, Math.ceil(size / 16) * 16);
      const buf = device.createBuffer({ label, size: aligned, usage });
      bytes += aligned;
      if (accounting !== undefined) {
        handles.push(
          accounting.created({ kind: "buffer", category: "resident", owner: "GI/screen probes", label, bytes: aligned }, buf)
        );
      }
      return buf;
    };

    const octHistory: readonly [GPUTexture, GPUTexture] = [
      makeOctTex("GI/screen probe oct atlas A"),
      makeOctTex("GI/screen probe oct atlas B"),
    ];
    const octFiltered = makeOctTex("GI/screen probe oct filtered");
    const tempMeta: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe temp meta A", "rgba16float", 8),
      makeTex("GI/screen probe temp meta B", "rgba16float", 8),
    ];
    const probeAge: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe age A", "r32uint", 4),
      makeTex("GI/screen probe age B", "r32uint", 4),
    ];
    const probeSh0 = makeTex("GI/screen probe SH0", "rgba32uint", 16);
    const probeSh1 = makeTex("GI/screen probe SH1", "rgba32uint", 16);
    const probeShTmp0 = makeTex("GI/screen probe SH0 tmp", "rgba32uint", 16);
    const probeShTmp1 = makeTex("GI/screen probe SH1 tmp", "rgba32uint", 16);
    const probeFiltMeta = makeTex("GI/screen probe filt meta", "rgba16float", 8);
    const pixelSh0: readonly [GPUTexture, GPUTexture] = [
      makePxTex("GI/pixel denoise SH0 A", "rgba32uint", 16),
      makePxTex("GI/pixel denoise SH0 B", "rgba32uint", 16),
    ];
    const pixelSh1: readonly [GPUTexture, GPUTexture] = [
      makePxTex("GI/pixel denoise SH1 A", "rgba32uint", 16),
      makePxTex("GI/pixel denoise SH1 B", "rgba32uint", 16),
    ];
    const pixelMeta: readonly [GPUTexture, GPUTexture] = [
      makePxTex("GI/pixel denoise meta A", "rgba16float", 8),
      makePxTex("GI/pixel denoise meta B", "rgba16float", 8),
    ];
    const pixelMoments: readonly [GPUTexture, GPUTexture] = [
      makePxTex("GI/pixel denoise moments A", "rgba16float", 8),
      makePxTex("GI/pixel denoise moments B", "rgba16float", 8),
    ];
    const outSh0 = makePxTex("GI/screen probe out SH0", "rgba32uint", 16);
    const outSh1 = makePxTex("GI/screen probe out SH1", "rgba32uint", 16);
    const outMeta = makePxTex("GI/screen probe out meta", "rgba16float", 8);
    const prevLitDiv = profile === "quality" ? 2 : GI_SCREEN_PROBE_LIT_MAX_FOOTPRINT;
    const prevLitW = Math.max(1, Math.ceil(width / prevLitDiv));
    const prevLitH = Math.max(1, Math.ceil(height / prevLitDiv));
    const prevLitColor = makeTexSized("GI/screen probe prev lit surface", prevLitW, prevLitH, "rgba32uint", 16);

    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const probeGeometry = makeBuf("GI/screen probe geometry", grid.count * GI_SCREEN_PROBE_GEOMETRY_BYTES, rw);
    const raySamples = makeBuf("GI/screen probe ray samples", maxRays * GI_SCREEN_PROBE_RAY_SAMPLE_BYTES, rw);
    const rayDirs = makeBuf("GI/screen probe ray dirs", maxRays * GI_SCREEN_PROBE_RAY_DIR_BYTES, rw);
    const rayQueue = makeBuf("GI/screen probe ray queue", maxRays * GI_SCREEN_PROBE_QUEUE_ITEM_BYTES, rw);
    const counters = makeBuf("GI/screen probe counters", 16, rw);
    const indirectArgs = makeBuf(
      "GI/screen probe indirect args",
      32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    const paramsUniform = makeBuf(
      "GI/screen probe params",
      GI_SCREEN_PROBE_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const pixelParamsUniform = makeBuf(
      "GI/pixel denoise params",
      GI_PIXEL_DENOISE_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const brickParamsUniform = makeBuf(
      "GI/world brick sh params",
      GI_BRICK_SH_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const gbufCtrlUniform = makeBuf(
      "GI/view gbuf ctrl",
      16,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const brickMeta = makeBuf("GI/world brick sh meta", GI_BRICK_SH_SLOTS * 16, rw);
    const brickSh0 = makeBuf("GI/world brick sh0", GI_BRICK_SH_SLOTS * 16, rw);
    const brickSh1 = makeBuf("GI/world brick sh1", GI_BRICK_SH_SLOTS * 16, rw);
    const brickAccum = makeBuf("GI/world brick sh accum", GI_BRICK_SH_SLOTS * GI_BRICK_SH_ACCUM_WORDS * 4, rw);
    device.queue.writeBuffer(brickParamsUniform, 0, new Uint32Array(GI_BRICK_SH_PARAMS_BYTES / 4));
    device.queue.writeBuffer(brickMeta, 0, new Uint32Array(GI_BRICK_SH_SLOTS * 4));

    return {
      width,
      height,
      profile,
      gridW: grid.width,
      gridH: grid.height,
      pxGridW: pxGrid.width,
      pxGridH: pxGrid.height,
      pxDiv,
      octSize,
      spp,
      maxRays,
      bytes,
      handles,
      octHistory,
      octHistoryView: [octHistory[0].createView(), octHistory[1].createView()],
      octFiltered,
      octFilteredView: octFiltered.createView(),
      tempMeta,
      tempMetaView: [tempMeta[0].createView(), tempMeta[1].createView()],
      probeAge,
      probeAgeView: [probeAge[0].createView(), probeAge[1].createView()],
      probeSh0,
      probeSh0View: probeSh0.createView(),
      probeSh1,
      probeSh1View: probeSh1.createView(),
      probeShTmp0,
      probeShTmp0View: probeShTmp0.createView(),
      probeShTmp1,
      probeShTmp1View: probeShTmp1.createView(),
      probeFiltMeta,
      probeFiltMetaView: probeFiltMeta.createView(),
      pixelSh0,
      pixelSh0View: [pixelSh0[0].createView(), pixelSh0[1].createView()],
      pixelSh1,
      pixelSh1View: [pixelSh1[0].createView(), pixelSh1[1].createView()],
      pixelMeta,
      pixelMetaView: [pixelMeta[0].createView(), pixelMeta[1].createView()],
      pixelMoments,
      pixelMomentsView: [pixelMoments[0].createView(), pixelMoments[1].createView()],
      outSh0,
      outSh0View: outSh0.createView(),
      outSh1,
      outSh1View: outSh1.createView(),
      outMeta,
      outMetaView: outMeta.createView(),
      prevLitColor,
      prevLitColorView: prevLitColor.createView(),
      prevLitW,
      prevLitH,
      probeGeometry,
      raySamples,
      rayDirs,
      rayQueue,
      counters,
      indirectArgs,
      paramsUniform,
      pixelParamsUniform,
      brickParamsUniform,
      gbufCtrlUniform,
      brickMeta,
      brickSh0,
      brickSh1,
      brickAccum,
      cachedPipes: null,
      cachedOctPipes: null,
      screenTraceG1: null,
      prepareG0: null,
      screenResolveG0: null,
      octTemporalG0: null,
      octSpatialShG0: null,
      probeShSpatial2G0: null,
      probeShSpatial3G0: null,
      brickShInjectG0: null,
      brickShResolveG0: null,
      pixelTemporalG2: null,
      pixelSpatial1G0: null,
      pixelSpatial2G0: null,
      ping: 0,
      hasHistory: false,
      prevLitViewFrame: -2,
      hasPrevCamPose: false,
      prevViewProjection: new Float32Array(16),
      prevCamPos: new Float32Array(3),
      prevCamFwd: new Float32Array(3),
    };
  }

  private ensureViewBindGroups(
    state: ScreenProbeViewResources,
    pipes: ScreenProbeCorePipelines,
    octPipes: ScreenProbeOctPipelines
  ): void {
    if (state.cachedPipes === pipes && state.cachedOctPipes === octPipes) {
      return;
    }
    const device = this.device;
    state.screenTraceG1 = device.createBindGroup({
      label: "GI/screen march g1",
      layout: octPipes.screenTrace.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: state.raySamples } },
        { binding: 1, resource: { buffer: state.rayDirs } },
        { binding: 2, resource: { buffer: state.rayQueue } },
        { binding: 3, resource: { buffer: state.counters } },
      ],
    });
    state.prepareG0 = device.createBindGroup({
      label: "GI/screen prepare g0",
      layout: pipes.prepare.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.counters } },
        { binding: 1, resource: { buffer: state.indirectArgs } },
      ],
    });
    state.screenResolveG0 = device.createBindGroup({
      label: "GI/screen hit resolve g0",
      layout: pipes.screenResolve.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.rayQueue } },
        { binding: 1, resource: { buffer: state.counters } },
        { binding: 2, resource: { buffer: state.raySamples } },
        { binding: 3, resource: { buffer: state.paramsUniform } },
        { binding: 4, resource: state.prevLitColorView },
      ],
    });
    const makeOctTemporal = (cur: 0 | 1): GPUBindGroup => {
      const prev: 0 | 1 = cur === 0 ? 1 : 0;
      return device.createBindGroup({
        label: `GI/screen oct temporal g0 (${cur})`,
        layout: octPipes.octTemporal.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: { buffer: state.raySamples } },
          { binding: 3, resource: { buffer: state.rayDirs } },
          { binding: 4, resource: state.octHistoryView[prev] },
          { binding: 5, resource: state.tempMetaView[prev] },
          { binding: 6, resource: state.probeAgeView[prev] },
          { binding: 7, resource: state.octHistoryView[cur] },
          { binding: 8, resource: state.probeAgeView[cur] },
        ],
      });
    };
    state.octTemporalG0 = [makeOctTemporal(0), makeOctTemporal(1)];
    const makeOctSpatialSh = (cur: 0 | 1): GPUBindGroup =>
      device.createBindGroup({
        label: `GI/screen oct spatial sh g0 (${cur})`,
        layout: octPipes.octSpatialSh.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: state.octHistoryView[cur] },
          { binding: 3, resource: state.tempMetaView[cur] },
          { binding: 4, resource: state.probeAgeView[cur] },
          { binding: 5, resource: state.probeSh0View },
          { binding: 6, resource: state.probeSh1View },
          { binding: 7, resource: state.probeFiltMetaView },
          { binding: 8, resource: state.octFilteredView },
        ],
      });
    state.octSpatialShG0 = [makeOctSpatialSh(0), makeOctSpatialSh(1)];
    state.probeShSpatial2G0 = device.createBindGroup({
      label: "GI/screen probe sh spatial s2 g0",
      layout: pipes.probeShSpatial2.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.paramsUniform } },
        { binding: 1, resource: { buffer: state.probeGeometry } },
        { binding: 2, resource: state.probeSh0View },
        { binding: 3, resource: state.probeSh1View },
        { binding: 4, resource: state.probeFiltMetaView },
        { binding: 5, resource: state.probeShTmp0View },
        { binding: 6, resource: state.probeShTmp1View },
      ],
    });
    state.probeShSpatial3G0 = device.createBindGroup({
      label: "GI/screen probe sh spatial s3 g0",
      layout: pipes.probeShSpatial3.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.paramsUniform } },
        { binding: 1, resource: { buffer: state.probeGeometry } },
        { binding: 2, resource: state.probeShTmp0View },
        { binding: 3, resource: state.probeShTmp1View },
        { binding: 4, resource: state.probeFiltMetaView },
        { binding: 5, resource: state.probeSh0View },
        { binding: 6, resource: state.probeSh1View },
      ],
    });
    state.brickShInjectG0 = device.createBindGroup({
      label: "GI/world brick sh inject g0",
      layout: pipes.brickShInject.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.brickParamsUniform } },
        { binding: 1, resource: { buffer: state.probeGeometry } },
        { binding: 2, resource: state.probeSh0View },
        { binding: 3, resource: state.probeSh1View },
        { binding: 4, resource: state.probeFiltMetaView },
        { binding: 5, resource: { buffer: state.brickAccum } },
      ],
    });
    state.brickShResolveG0 = device.createBindGroup({
      label: "GI/world brick sh resolve g0",
      layout: pipes.brickShResolve.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.brickParamsUniform } },
        { binding: 1, resource: { buffer: state.brickAccum } },
        { binding: 2, resource: { buffer: state.brickMeta } },
        { binding: 3, resource: { buffer: state.brickSh0 } },
        { binding: 4, resource: { buffer: state.brickSh1 } },
      ],
    });
    const makePixelTemporalG2 = (cur: 0 | 1): GPUBindGroup => {
      const prev: 0 | 1 = cur === 0 ? 1 : 0;
      return device.createBindGroup({
        label: `GI/pixel temporal g2 (${cur})`,
        layout: pipes.pixelTemporal.getBindGroupLayout(2),
        entries: [
          { binding: 0, resource: { buffer: state.pixelParamsUniform } },
          { binding: 1, resource: state.probeSh0View },
          { binding: 2, resource: state.probeSh1View },
          { binding: 3, resource: state.probeFiltMetaView },
          { binding: 4, resource: state.pixelSh0View[prev] },
          { binding: 5, resource: state.pixelSh1View[prev] },
          { binding: 6, resource: state.pixelMetaView[prev] },
          { binding: 7, resource: state.pixelMomentsView[prev] },
          { binding: 8, resource: state.pixelSh0View[cur] },
          { binding: 9, resource: state.pixelSh1View[cur] },
          { binding: 10, resource: state.pixelMetaView[cur] },
          { binding: 11, resource: state.pixelMomentsView[cur] },
          { binding: 12, resource: { buffer: state.brickParamsUniform } },
          { binding: 13, resource: { buffer: state.brickMeta } },
          { binding: 14, resource: { buffer: state.brickSh0 } },
          { binding: 15, resource: { buffer: state.brickSh1 } },
        ],
      });
    };
    state.pixelTemporalG2 = [makePixelTemporalG2(0), makePixelTemporalG2(1)];
    // Pass 5B1 reuses the dead [prev] ping-pong textures as intermediate À-Trous scratch
    // (Pass 5A already consumed [prev] and next frame's Pass 5A will overwrite [prev] as cur),
    // saving 4.94 MiB @1080p perf / 19.7 MiB @1080p quality with zero history corruption.
    const makePixelSpatial1G0 = (cur: 0 | 1): GPUBindGroup => {
      const scratch: 0 | 1 = cur === 0 ? 1 : 0;
      return device.createBindGroup({
        label: `GI/pixel spatial atrous s1 g0 (${cur})`,
        layout: pipes.pixelSpatial1.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.pixelParamsUniform } },
          { binding: 1, resource: state.pixelSh0View[cur] },
          { binding: 2, resource: state.pixelSh1View[cur] },
          { binding: 3, resource: state.pixelMetaView[cur] },
          { binding: 4, resource: state.pixelMomentsView[cur] },
          { binding: 5, resource: state.pixelSh0View[scratch] },
          { binding: 6, resource: state.pixelSh1View[scratch] },
          { binding: 7, resource: state.pixelMomentsView[scratch] },
        ],
      });
    };
    const makePixelSpatial2G0 = (cur: 0 | 1): GPUBindGroup => {
      const scratch: 0 | 1 = cur === 0 ? 1 : 0;
      return device.createBindGroup({
        label: `GI/pixel spatial atrous s2 g0 (${cur})`,
        layout: pipes.pixelSpatial2.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.pixelParamsUniform } },
          { binding: 1, resource: state.pixelSh0View[scratch] },
          { binding: 2, resource: state.pixelSh1View[scratch] },
          { binding: 3, resource: state.pixelMetaView[cur] },
          { binding: 4, resource: state.pixelMomentsView[scratch] },
          { binding: 5, resource: state.outSh0View },
          { binding: 6, resource: state.outSh1View },
          { binding: 7, resource: state.outMetaView },
        ],
      });
    };
    state.pixelSpatial1G0 = [makePixelSpatial1G0(0), makePixelSpatial1G0(1)];
    state.pixelSpatial2G0 = [makePixelSpatial2G0(0), makePixelSpatial2G0(1)];
    state.cachedPipes = pipes;
    state.cachedOctPipes = octPipes;
  }

  private destroyViewResources(state: ScreenProbeViewResources): void {
    state.octHistory[0].destroy();
    state.octHistory[1].destroy();
    state.octFiltered.destroy();
    state.tempMeta[0].destroy();
    state.tempMeta[1].destroy();
    state.probeAge[0].destroy();
    state.probeAge[1].destroy();
    state.probeSh0.destroy();
    state.probeSh1.destroy();
    state.probeShTmp0.destroy();
    state.probeShTmp1.destroy();
    state.probeFiltMeta.destroy();
    state.pixelSh0[0].destroy();
    state.pixelSh0[1].destroy();
    state.pixelSh1[0].destroy();
    state.pixelSh1[1].destroy();
    state.pixelMeta[0].destroy();
    state.pixelMeta[1].destroy();
    state.pixelMoments[0].destroy();
    state.pixelMoments[1].destroy();
    state.outSh0.destroy();
    state.outSh1.destroy();
    state.outMeta.destroy();
    state.prevLitColor.destroy();
    state.probeGeometry.destroy();
    state.raySamples.destroy();
    state.rayDirs.destroy();
    state.rayQueue.destroy();
    state.counters.destroy();
    state.indirectArgs.destroy();
    state.paramsUniform.destroy();
    state.pixelParamsUniform.destroy();
    state.brickParamsUniform.destroy();
    state.gbufCtrlUniform.destroy();
    state.brickMeta.destroy();
    state.brickSh0.destroy();
    state.brickSh1.destroy();
    state.brickAccum.destroy();
    for (const handle of state.handles) {
      this.accounting?.destroyed(handle);
    }
    state.handles.length = 0;
  }

  /** Encodes the G6-P octahedral screen-probe pipeline for one View into `command`. */
  encode(command: GPUCommandContext, input: GiScreenProbeEncodeInput): void {
    const pipes = this.pipelines;
    const state = this.views.get(input.view);
    if (this.stopped || pipes === null || state === undefined) {
      return;
    }
    const physical = input.physical !== null;
    const octPipes = this.octPipelines.get(state.octSize);
    const worldTracePipe = this.worldTracePipelines.get(physical);
    if (octPipes === undefined) this.ensureOctVariant(state.octSize);
    if (worldTracePipe === undefined) this.ensureWorldTraceVariant(physical);
    if (octPipes === undefined || worldTracePipe === undefined) {
      return;
    }

    this.ensureViewBindGroups(state, pipes, octPipes);

    const rollbackPing = state.ping;
    const rollbackHasHistory = state.hasHistory;
    const rollbackHasPrevCamPose = state.hasPrevCamPose;
    const rollbackPrevVp = new Float32Array(state.prevViewProjection);
    const rollbackPrevCamPos = new Float32Array(state.prevCamPos);
    const rollbackPrevCamFwd = new Float32Array(state.prevCamFwd);

    const cur = state.ping;
    const prev: 0 | 1 = cur === 0 ? 1 : 0;
    const resetHistory = input.resetHistory || !state.hasHistory;
    const maxMip = Math.max(0, input.nearest.mipLevelCount);
    const maxHistory = state.spp >= 16 ? 48 : 96;

    const u32 = this.paramsU32;
    const f32 = this.paramsF32;
    u32[0] = input.width;
    u32[1] = input.height;
    u32[2] = state.gridW;
    u32[3] = state.gridH;
    u32[4] = GI_SCREEN_PROBE_TILE;
    u32[5] = state.spp;
    u32[6] = input.frameIndex >>> 0;
    u32[7] = maxMip;
    u32[8] = resetHistory ? 1 : 0;
    u32[9] = typeof input.lightingResponse === "number" ? input.lightingResponse : (input.lightingResponse ? 1 : 0);
    u32[10] = this.noiseBuffer !== null ? 1 : 0;
    u32[11] = maxHistory;
    // G7 Layer 2: detect static camera from unjittered world pose (position + forward) so
    // FSR3/TAA sub-pixel projection jitter never defeats Pass 1 static tile-center lock.
    let cameraStatic = state.hasHistory && !resetHistory;
    if (cameraStatic) {
      if (input.cameraPosition !== undefined && state.hasPrevCamPose) {
        const posMoved =
          Math.abs(input.cameraPosition[0] - state.prevCamPos[0]!) > 1e-4 ||
          Math.abs(input.cameraPosition[1] - state.prevCamPos[1]!) > 1e-4 ||
          Math.abs(input.cameraPosition[2] - state.prevCamPos[2]!) > 1e-4;
        const fwdMoved =
          input.cameraForward !== undefined &&
          (Math.abs(input.cameraForward[0] - state.prevCamFwd[0]!) > 1e-4 ||
            Math.abs(input.cameraForward[1] - state.prevCamFwd[1]!) > 1e-4 ||
            Math.abs(input.cameraForward[2] - state.prevCamFwd[2]!) > 1e-4);
        if (posMoved || fwdMoved) {
          cameraStatic = false;
        }
      } else {
        for (let i = 0; i < 16; i++) {
          if (Math.abs((input.viewProjectionMatrix[i] ?? 0) - state.prevViewProjection[i]!) > 1e-5) {
            cameraStatic = false;
            break;
          }
        }
      }
    }
    u32[12] = state.gridW;
    u32[13] = state.gridH;
    u32[14] = state.prevLitViewFrame === input.view.frame_index - 1 && !resetHistory ? 1 : 0;
    u32[15] = cameraStatic ? 1 : 0;
    const prevGpuVp = input.view.gpu_previous_camera_state?.viewProjectionMatrix ?? state.prevViewProjection;
    for (let i = 0; i < 16; i++) {
      f32[16 + i] = (state.hasHistory ? prevGpuVp[i] : state.prevViewProjection[i]) ?? 0;
    }
    f32.set(prevGpuVp, 32);
    this.device.queue.writeBuffer(state.paramsUniform, 0, this.paramsData);
    command.clearBuffer(state.counters, 0, 16);

    const gx = Math.ceil(state.gridW / 8);
    const gy = Math.ceil(state.gridH / 8);
    const depthView = input.depth.createView();
    if (this.dummyGbufRt2View === null) {
      this.dummyGbufRt2Tex = this.device.createTexture({
        label: "GI/dummy gbuf rt2",
        size: [1, 1],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.dummyGbufRt2View = this.dummyGbufRt2Tex.createView();
      if (this.accounting !== undefined) {
        this.sharedHandles.push(
          this.accounting.created(
            { kind: "texture", category: "resident", owner: "GI/screen probes", label: this.dummyGbufRt2Tex.label, bytes: 8 },
            this.dummyGbufRt2Tex
          )
        );
      }
    }
    if (this.dummyInstanceIdView === null) {
      this.dummyInstanceIdTex = this.device.createTexture({
        label: "GI/dummy instance id",
        size: [1, 1],
        format: "r32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.device.queue.writeTexture(
        { texture: this.dummyInstanceIdTex },
        new Uint32Array([0xffffffff]),
        { bytesPerRow: 4 },
        [1, 1]
      );
      this.dummyInstanceIdView = this.dummyInstanceIdTex.createView();
      if (this.accounting !== undefined) {
        this.sharedHandles.push(
          this.accounting.created(
            { kind: "texture", category: "resident", owner: "GI/screen probes", label: this.dummyInstanceIdTex.label, bytes: 4 },
            this.dummyInstanceIdTex
          )
        );
      }
    }
    const gbufRt2View = input.gbufRt2 !== undefined ? input.gbufRt2.createView() : this.dummyGbufRt2View;
    const instanceIdTex = input.instanceId ?? input.visibility;
    const instanceIdView = instanceIdTex !== undefined ? instanceIdTex.createView() : this.dummyInstanceIdView;
    this.gbufCtrlData[0] = (input.gbufFrameIndex ?? 0) >>> 0;
    this.gbufCtrlData[1] = input.gbufRt2 !== undefined ? 1 : 0;
    this.gbufCtrlData[2] = 0;
    this.gbufCtrlData[3] = 0;
    this.device.queue.writeBuffer(state.gbufCtrlUniform, 0, this.gbufCtrlData);

    // Pass 1: Probe Placement (16x16 tiles, scope 241)
    {
      const g0 = this.device.createBindGroup({
        layout: pipes.place.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input.camera } },
          { binding: 1, resource: gbufRt2View },
          { binding: 2, resource: depthView },
          { binding: 3, resource: instanceIdView },
          { binding: 4, resource: { buffer: state.gbufCtrlUniform } },
        ],
      });
      const wrcMark = input.worldRadianceCache?.ready ? input.worldRadianceCache.markResources : null;
      const wrcFallback = wrcMark === null ? this.getDummyWrc() : null;
      const g1 = this.device.createBindGroup({
        layout: pipes.place.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: state.tempMetaView[cur] },
          { binding: 3, resource: { buffer: wrcMark?.params ?? wrcFallback!.params } },
          { binding: 4, resource: { buffer: wrcMark?.marks ?? wrcFallback!.marks } },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen probe setup" }, 241);
      pass.setPipeline(pipes.place);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.dispatchWorkgroups(gx, gy);
      pass.end();
    }

    // Pass 2A: Structured 8x8 Octahedral Screen HiZ Trace + Bidirectional Compact (scope 232)
    {
      const g0 = this.device.createBindGroup({
        layout: octPipes.screenTrace.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input.camera } },
          { binding: 1, resource: { buffer: state.paramsUniform } },
          { binding: 2, resource: depthView },
          { binding: 3, resource: input.nearest.createView() },
          { binding: 4, resource: { buffer: state.probeGeometry } },
          { binding: 5, resource: { buffer: this.noiseBuffer ?? this.dummyNoise } },
          { binding: 6, resource: state.octHistoryView[prev] },
          { binding: 7, resource: state.tempMetaView[prev] },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen march" }, 232);
      pass.setPipeline(octPipes.screenTrace);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, state.screenTraceG1!);
      pass.dispatchWorkgroups(Math.ceil(state.maxRays / 64));
      pass.end();
    }

    // Pass 2-Prep: Indirect Dispatch Args (1 workgroup)
    {
      const pass = command.beginComputePass({ label: "GI/screen march prepare" }, 232);
      pass.setPipeline(pipes.prepare);
      pass.setBindGroup(0, state.prepareG0!);
      pass.dispatchWorkgroups(1);
      pass.end();
    }

    const traceRes = input.worldSdf.tracingResources;
    const cacheRes = input.surfaceCache.lookupResources;

    // Pass 2B1: Indirect World SDF Trace + Surface Cache (scope 242)
    {
      const pipe = worldTracePipe;
      const g0 = this.device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: traceRes.fineTable } },
          { binding: 1, resource: { buffer: traceRes.coarseTable } },
          { binding: 2, resource: traceRes.fineAtlas.createView() },
          { binding: 3, resource: traceRes.coarseAtlas.createView() },
          { binding: 4, resource: { buffer: traceRes.window } },
        ],
      });
      const g1 = this.device.createBindGroup({
        layout: pipe.getBindGroupLayout(1),
        entries: [
          cacheRes.keys,
          cacheRes.life,
          cacheRes.geometry,
          cacheRes.material,
          cacheRes.indirect,
          cacheRes.sun,
          cacheRes.worldUniform,
          cacheRes.local,
        ].map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      const g2 = physical
        ? this.device.createBindGroup({
            layout: pipe.getBindGroupLayout(2),
            entries: [
              { binding: 3, resource: { buffer: input.physical!.parameters } },
              { binding: 4, resource: input.physical!.luts.views.transmittance },
              {
                binding: 5,
                resource:
                  input.physical!.atmosphereView?.skyView ?? input.physical!.luts.views.worldSkyView,
              },
              { binding: 7, resource: input.physical!.luts.sampler },
            ],
          })
        : this.device.createBindGroup({
            layout: pipe.getBindGroupLayout(2),
            entries: [{ binding: 2, resource: input.authoredEnvironment ?? this.getDummyEnvironment() }],
          });
      const wrcLookup = input.worldRadianceCache?.ready ? input.worldRadianceCache.lookupResources : null;
      const wrcFallback = wrcLookup === null ? this.getDummyWrc() : null;
      const g3 = this.device.createBindGroup({
        layout: pipe.getBindGroupLayout(3),
        entries: [
          { binding: 0, resource: { buffer: state.rayQueue } },
          { binding: 1, resource: { buffer: state.counters } },
          { binding: 2, resource: { buffer: state.raySamples } },
          { binding: 3, resource: { buffer: wrcLookup?.params ?? wrcFallback!.params } },
          { binding: 4, resource: { buffer: wrcLookup?.meta ?? wrcFallback!.meta } },
          { binding: 5, resource: wrcLookup !== null ? wrcLookup.atlasView : wrcFallback!.atlasView },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen world resolve" }, 242);
      pass.setPipeline(pipe);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.setBindGroup(2, g2);
      pass.setBindGroup(3, g3);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs, 0);
      pass.end();
    }

    // Pass 2B2: Indirect Screen-Hit Surface Cache Lookup (scope 243)
    {
      const g1 = this.device.createBindGroup({
        layout: pipes.screenResolve.getBindGroupLayout(1),
        entries: [
          cacheRes.keys,
          cacheRes.life,
          cacheRes.geometry,
          cacheRes.material,
          cacheRes.indirect,
          cacheRes.sun,
          cacheRes.worldUniform,
          cacheRes.local,
        ].map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      const pass = command.beginComputePass({ label: "GI/screen hit resolve" }, 243);
      pass.setPipeline(pipes.screenResolve);
      pass.setBindGroup(0, state.screenResolveG0!);
      pass.setBindGroup(1, g1);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs, 16);
      pass.end();
    }

    // Pass 3A: 8x8 Octahedral Directional Temporal Update (1 WG = 1 probe, scope 237)
    {
      const pass = command.beginComputePass({ label: "GI/screen oct temporal" }, 237);
      pass.setPipeline(octPipes.octTemporal);
      pass.setBindGroup(0, state.octTemporalG0![cur]);
      pass.dispatchWorkgroups(state.gridW, state.gridH);
      pass.end();
    }

    // Pass 3B: Workgroup Shared-Memory 3x3 Parallax Directional Reuse + Direct SH-L1 Integrate (scope 234)
    {
      const pass = command.beginComputePass({ label: "GI/screen oct spatial sh" }, 234);
      pass.setPipeline(octPipes.octSpatialSh);
      pass.setBindGroup(0, state.octSpatialShG0![cur]);
      pass.dispatchWorkgroups(state.gridW, state.gridH);
      pass.end();
    }

    // Pass 3C + 3D: Coplanar Probe-Space SH-L1 Spatial Filter (step=2, step=3 with 3D plane & midpoint wall guard, scope 234)
    {
      const pass2 = command.beginComputePass({ label: "GI/screen probe sh spatial s2" }, 234);
      pass2.setPipeline(pipes.probeShSpatial2);
      pass2.setBindGroup(0, state.probeShSpatial2G0!);
      pass2.dispatchWorkgroups(gx, gy);
      pass2.end();

      const pass3 = command.beginComputePass({ label: "GI/screen probe sh spatial s3" }, 234);
      pass3.setPipeline(pipes.probeShSpatial3);
      pass3.setBindGroup(0, state.probeShSpatial3G0!);
      pass3.dispatchWorkgroups(gx, gy);
      pass3.end();
    }

    // Pass 3E: Near-Field World-Space Brick SH-L1 Cache (Brixelizer GI Brick Irradiance Cache)
    {
      const camPos = input.cameraPosition ?? [0, 0, 0];
      const bi32 = this.brickParamsI32;
      const bu32 = this.brickParamsU32;
      bi32[0] = Math.floor(camPos[0] / GI_BRICK_SH_SPACING);
      bi32[1] = Math.floor(camPos[1] / GI_BRICK_SH_SPACING);
      bi32[2] = Math.floor(camPos[2] / GI_BRICK_SH_SPACING);
      bi32[3] = 1;
      bu32[4] = typeof input.lightingResponse === "number" ? input.lightingResponse : (input.lightingResponse ? 1 : 0);
      bu32[5] = resetHistory ? 1 : 0;
      bu32[6] = state.gridW;
      bu32[7] = state.gridH;
      this.device.queue.writeBuffer(state.brickParamsUniform, 0, this.brickParamsData);
      command.clearBuffer(state.brickAccum, 0, state.brickAccum.size);

      const passInj = command.beginComputePass({ label: "GI/world brick sh inject" }, 237);
      passInj.setPipeline(pipes.brickShInject);
      passInj.setBindGroup(0, state.brickShInjectG0!);
      passInj.dispatchWorkgroups(gx, gy);
      passInj.end();

      const passRes = command.beginComputePass({ label: "GI/world brick sh resolve" }, 237);
      passRes.setPipeline(pipes.brickShResolve);
      passRes.setBindGroup(0, state.brickShResolveG0!);
      passRes.dispatchWorkgroups(Math.ceil(GI_BRICK_SH_SLOTS / 64));
      passRes.end();
    }

    // Pass 5A + 5B: Lightweight Pixel Edge Resolve + Short Temporal Stabilization -> Anchor A6 (bindings 17/18/19)
    {
      const pu32 = this.pixelParamsU32;
      const pf32 = this.pixelParamsF32;
      pu32[0] = input.width;
      pu32[1] = input.height;
      pu32[2] = state.gridW;
      pu32[3] = state.gridH;
      pu32[4] = state.pxGridW;
      pu32[5] = state.pxGridH;
      pu32[6] = state.pxDiv;
      pu32[7] = GI_SCREEN_PROBE_TILE;
      pu32[8] = resetHistory ? 1 : 0;
      pu32[9] = typeof input.lightingResponse === "number" ? input.lightingResponse : (input.lightingResponse ? 1 : 0);
      pu32[10] = 16;
      pu32[11] = input.frameIndex >>> 0;
      pu32[12] = state.pxGridW;
      pu32[13] = state.pxGridH;
      pu32[14] = 0;
      pu32[15] = 0;
      for (let i = 0; i < 16; i++) {
        pf32[16 + i] = (state.hasHistory ? prevGpuVp[i] : state.prevViewProjection[i]) ?? 0;
      }
      this.device.queue.writeBuffer(state.pixelParamsUniform, 0, this.pixelParamsData);

      const pxGx = Math.ceil(state.pxGridW / 8);
      const pxGy = Math.ceil(state.pxGridH / 8);

      const g0 = this.device.createBindGroup({
        layout: pipes.pixelTemporal.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input.camera } },
          { binding: 1, resource: gbufRt2View },
          { binding: 2, resource: depthView },
          { binding: 3, resource: instanceIdView },
          { binding: 4, resource: { buffer: state.gbufCtrlUniform } },
        ],
      });
      // Group 1 binds ONLY the exact read-only Surface Cache subset statically referenced by
      // gi_world_irradiance (keys, life, indirect, worldUniform) under layout: "auto".
      const g1 = this.device.createBindGroup({
        layout: pipes.pixelTemporal.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: cacheRes.keys } },
          { binding: 1, resource: { buffer: cacheRes.life } },
          { binding: 4, resource: { buffer: cacheRes.indirect } },
          { binding: 6, resource: { buffer: cacheRes.worldUniform } },
        ],
      });
      const passT = command.beginComputePass({ label: "GI/pixel temporal resolve" }, 237);
      passT.setPipeline(pipes.pixelTemporal);
      passT.setBindGroup(0, g0);
      passT.setBindGroup(1, g1);
      passT.setBindGroup(2, state.pixelTemporalG2![cur]);
      passT.dispatchWorkgroups(pxGx, pxGy);
      passT.end();

      const passS1 = command.beginComputePass({ label: "GI/pixel spatial atrous s1" }, 234);
      passS1.setPipeline(pipes.pixelSpatial1);
      passS1.setBindGroup(0, state.pixelSpatial1G0![cur]);
      passS1.dispatchWorkgroups(pxGx, pxGy);
      passS1.end();

      const passS2 = command.beginComputePass({ label: "GI/pixel spatial atrous s2" }, 234);
      passS2.setPipeline(pipes.pixelSpatial2);
      passS2.setBindGroup(0, state.pixelSpatial2G0![cur]);
      passS2.dispatchWorkgroups(pxGx, pxGy);
      passS2.end();
    }

    // Advance temporal history state, with exact rollback if this command aborts.
    state.ping = prev;
    state.hasHistory = true;
    for (let i = 0; i < 16; i++) {
      state.prevViewProjection[i] = input.viewProjectionMatrix[i]!;
    }
    if (input.cameraPosition !== undefined) {
      state.prevCamPos[0] = input.cameraPosition[0];
      state.prevCamPos[1] = input.cameraPosition[1];
      state.prevCamPos[2] = input.cameraPosition[2];
      if (input.cameraForward !== undefined) {
        state.prevCamFwd[0] = input.cameraForward[0];
        state.prevCamFwd[1] = input.cameraForward[1];
        state.prevCamFwd[2] = input.cameraForward[2];
      }
      state.hasPrevCamPose = true;
    }
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.stopped || this.views.get(input.view) !== state) return;
        state.ping = rollbackPing;
        state.hasHistory = rollbackHasHistory;
        state.hasPrevCamPose = rollbackHasPrevCamPose;
        state.prevViewProjection.set(rollbackPrevVp);
        state.prevCamPos.set(rollbackPrevCamPos);
        state.prevCamFwd.set(rollbackPrevCamFwd);
      },
      failed: () => {},
    });
  }

  /** Captures regular NativeSurface lighting for the next frame, or invalidates debug frames. */
  encodeCaptureLit(
    command: GPUCommandContext,
    input: {
      readonly view: GPUViewContext;
      readonly source: {
        readonly litColor: GPUTexture;
        readonly depth: GPUTexture;
        readonly instanceId?: GPUTexture;
        readonly visibility?: GPUTexture;
        readonly preExposure: GPUBuffer;
      } | null;
    }
  ): void {
    const pipes = this.pipelines;
    const state = this.views.get(input.view);
    if (this.stopped || pipes === null || state === undefined) {
      return;
    }
    const rollbackLitViewFrame = state.prevLitViewFrame;
    const source = input.source;
    if (source !== null) {
      const idTex = source.instanceId ?? source.visibility;
      if (idTex === undefined) {
        throw new Error("GI/captureLit requires instanceId texture");
      }
      const group = this.device.createBindGroup({
        label: "GI/screen capture prev lit g0",
        layout: pipes.captureLit.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: idTex.createView() },
          { binding: 1, resource: source.litColor.createView() },
          { binding: 2, resource: source.depth.createView() },
          { binding: 3, resource: { buffer: source.preExposure, size: 4 } },
          { binding: 4, resource: state.prevLitColorView },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/capture previous lit color" }, 243);
      pass.setPipeline(pipes.captureLit);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(state.prevLitW / 8), Math.ceil(state.prevLitH / 8));
      pass.end();
    }
    state.prevLitViewFrame = source !== null ? input.view.frame_index : -2;
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.stopped || this.views.get(input.view) !== state) return;
        state.prevLitViewFrame = rollbackLitViewFrame;
      },
      failed: () => {},
    });
  }

  releaseView(view: GPUViewContext, fence: Promise<void>): void {
    const state = this.views.get(view);
    if (state === undefined) return;
    this.views.delete(view);
    void fence.catch(() => undefined).then(() => this.destroyViewResources(state));
  }

  async retire(fence: Promise<void> = Promise.resolve()): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pendingJobs.size > 0) {
      await Promise.all([...this.pendingJobs]).catch(() => undefined);
    }
    await fence.catch(() => undefined);
    for (const state of this.views.values()) {
      this.destroyViewResources(state);
    }
    this.views.clear();
    this.dummyNoise.destroy();
    if (this.dummyEnvTex !== null) {
      this.dummyEnvTex.destroy();
      this.dummyEnvTex = null;
      this.dummyEnvView = null;
    }
    if (this.dummyGbufRt2Tex !== null) {
      this.dummyGbufRt2Tex.destroy();
      this.dummyGbufRt2Tex = null;
      this.dummyGbufRt2View = null;
    }
    if (this.dummyInstanceIdTex !== null) {
      this.dummyInstanceIdTex.destroy();
      this.dummyInstanceIdTex = null;
      this.dummyInstanceIdView = null;
    }
    if (this.dummyWrcResources !== null) {
      this.dummyWrcResources.params.destroy();
      this.dummyWrcResources.meta.destroy();
      this.dummyWrcResources.marks.destroy();
      this.dummyWrcResources.atlas.destroy();
      this.dummyWrcResources = null;
    }
    for (const handle of this.sharedHandles) {
      this.accounting?.destroyed(handle);
    }
    this.sharedHandles.length = 0;
    if (this.noiseBuffer !== null) {
      this.noiseBuffer.destroy();
      this.noiseBuffer = null;
    }
    if (this.noiseHandle !== null) {
      this.accounting?.destroyed(this.noiseHandle);
      this.noiseHandle = null;
    }
  }
}
