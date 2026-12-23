import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { packInstanceSwOmmTable, type SparseOpacityMicromapN3 } from "../../geometry/SparseOpacityMicromap.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { activeGeometryBankCount } from "../../gpu/GeometryProductBytePool.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { PrevLitHistorySnapshot } from "../PrevLitHistory.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUViewContext } from "../ViewContext.js";
import type { GlobalIlluminationSettings } from "./GlobalIlluminationSettings.js";
import { GiChangeSources, type GiChangeCounters } from "./GiChangeSources.js";
import { GI_DYNAMIC_MASK_WORDS, GiDynamicClassifier } from "./GiDynamicClassifier.js";
import { GiLightGrid } from "./GiLightGrid.js";
import {
  GI_LEASE_MAX_BYTES_PERFORMANCE,
  GI_LEASE_MAX_BYTES_QUALITY,
  GiSceneLease,
  estimateProductsFitGiInlineCache,
  type GiSceneGeneration
} from "./GiSceneLease.js";
import { GiSceneMaterials } from "./GiSceneMaterials.js";
import { GiSceneQuery } from "./GiSceneQuery.js";
import { GiScreenProbes } from "./GiScreenProbes.js";
import { GiSurfaceCache, type GiSunVsmInputs, type GiWorldTraceMode } from "./GiSurfaceCache.js";
import { GiWorldSdf } from "./GiWorldSdf.js";
import {
  GI_SCREEN_PROBE_GEOMETRY_BYTES,
  giScreenProbeGrid,
  giScreenProbeOctSize
} from "../../shaders/gi/gi_screen_probe.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";

export interface ActiveCoverageMaterials {
  readonly materials: GiSceneMaterials;
  readonly revision: number;
  readonly identity: number;
  readonly acquireVtQueryFeedback: (command: GPUCommandContext) => GPUBuffer | undefined;
}

export interface GiRendererFrameInput {
  readonly command: GPUCommandContext;
  readonly view: GPUViewContext;
  readonly runtime: GpuRenderWorldRuntime;
  readonly products: readonly VirtualGeometryResidency[];
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly lights: GPULightCollection;
  /** Raw authored radiance; null for physical sky or no environment. */
  readonly authoredEnvironment: GPUTextureView | null;
  readonly physical: PhysicalEnvironmentView | null;
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly lightEpoch: number;
  readonly environmentEpoch: number;
  readonly resetHistory: boolean;
  /** A prepared frame transaction joins this command's submission; its pre-finish
   * work may mutate GpuScene after GI encoded, so no query snapshot is captured. */
  readonly trailingTransactions: boolean;
  /** True when sun VSM shadowing is active for this scene (selects exact GiSurfaceCache sunVsm variant on first compile). */
  readonly sunShadowEnabled?: boolean;
}

/** FrameProgram binding of the `indirect-diffuse` producer for one View. */
export interface GiRendererFrame {
  readonly owner: GiRenderer;
  readonly command: GPUCommandContext;
  /** True when World (SDF + surface cache) and this View's screen probes are ready and the
   * frame binds real GI products; false binds a neutral D (alpha 0: shading keeps diffuse IBL). */
  readonly active: boolean;
  /** True when screen probes should execute on GPU (including pre-fade background warm-up). */
  readonly computeReady: boolean;
  /** Smooth 0..1 activation blend eliminating single-frame cold-start black flashes. */
  readonly fade: number;
  /** Probe grid SH-L1 first 8 f16 coefficients (rgba32uint, binding 17, design §3.4). */
  readonly diffuse: GPUTexture;
  /** Probe grid SH-L1 last 4 f16 coefficients + skyVis/confidence/reactivity (rgba32uint, binding 18). */
  readonly visibility: GPUTexture;
  /** Probe grid metadata: oct normal (rg), linear view depth (b), valid bit (a) (rgba16float, binding 19). */
  readonly identity: GPUTexture;
  /** Spatially-filtered directional probe octahedral radiance (E_pre * L_local, a=V_oct_sky or <0 Unknown, binding 27). */
  readonly octFiltered: GPUTexture;
  /** Screen probe geometry buffer (world position/depth + normal/valid, binding 28). */
  readonly probeGeometry: GPUBuffer;
  /** 0-frame spatial-only directional EnvDirect SH-L1 (120x68 rgba32uint, E_pre scaled, zero temporal EMA). */
  readonly envDiffuse: GPUTexture;
  readonly envVisibility: GPUTexture;
  readonly serial: number;
  readonly sampleFrameIndex: number;
  readonly primary: boolean;
  readonly resetHistory: boolean;
  /** 0 = steady, 1 = fast initial lighting/cold-start response, 2 = multi-bounce settle response. */
  readonly lightingResponse: 0 | 1 | 2;
  readonly input: GiRendererFrameInput;
}

interface ViewState {
  camera: readonly [number, number, number];
  forward: readonly [number, number, number];
  warmFrames: number;
}

const GI_WARMUP_FRAMES = 4;
const GI_CROSSFADE_FRAMES = 8;

const LIGHTING_EVENT_DEGREES = 5;
const LIGHTING_EVENT_LUMINANCE = 0.2;
/** Two-stage lighting response window: frames 0..9 fast track (stage 1), frames 10..35 settle
 * multi-bounce SurfaceCache + WRC + screen-probe updates before handing off to steady EMA (stage 2). */
const LIGHTING_RESPONSE_FAST_FRAMES = 10;
const LIGHTING_RESPONSE_FRAMES = 36;
/** Coarse SDF clipmap half-radius per profile (Wave 3: 0.50 m coarse voxel -> +-40.25 m). */
const COARSE_HALF: Readonly<Record<GlobalIlluminationSettings["profile"], number>> =
  Object.freeze({ performance: 42, quality: 42 });

/**
 * Production GI owner for one scene world and device epoch: the only producer of
 * FrameProgram `indirect-diffuse`.
 *
 * Structure (design doc `docs/design/eengine-gi-surface-cache-2026-11.md`; review
 * `docs/design/eengine-lighting-shading-architecture-2026-12.md` §3.1): per serial, the first
 * View drives World — geometry lease + Native hit materials, two-level sparse World SDF
 * (`GiWorldSdf`), world hash surface radiance cache (`GiSurfaceCache`, sun / local-light /
 * bounce updates) and the local light grid (`GiLightGrid`); every View then runs its screen
 * probes (`GiScreenProbes`) and publishes bindings 17/18/19 to deferred shading. `GiChangeSources`
 * tracks each change source's own key (anchor A1).
 */
export class GiRenderer {
  private readonly views = new Map<GPUViewContext, ViewState>();
  private lease: GiSceneLease | null = null;
  private materialsOwner: GiSceneMaterials | null = null;
  private materialsRevision = -1;
  private materialsContentRevision = -1;
  /** Native owner identity of `materialsOwner`. A replaced material owner restarts its
   * revision at 1, so revision alone does not identify a snapshot across owners. */
  private materialsIdentity = -1;
  private latestMaterialsIdentity = -1;
  private latestMaterialsRevision = 0;
  private materialsPending: Promise<void> | null = null;
  private materialLease: { release(): void } | null = null;
  /** Query VT channel for VT-sampled GI materials: prepared once, demand held until retire. */
  private queryDemandPending: Promise<void> | null = null;
  private releaseQueryDemand: (() => void) | null = null;
  /** World sparse SDF composition owner (two-level ring: fine 0.1 m, coarse 0.5 m). Created lazily. */
  private worldSdf: GiWorldSdf | null = null;
  private worldSdfPending: Promise<void> | null = null;
  /** World surface radiance cache owner. Created lazily; `encode()` steps it on primary-View serials
   * (static stationary steps may be skipped, see `GiSurfaceCache.canSkipStaticStep`). */
  private surfaceCache: GiSurfaceCache | null = null;
  private surfaceCachePending: Promise<void> | null = null;
  private screenProbes: GiScreenProbes | null = null;
  private screenProbesPending: Promise<void> | null = null;
  private lightGrid: GiLightGrid | null = null;
  private readonly dynamicClassifier = new GiDynamicClassifier();
  private lastSceneRevision = -1;
  private readonly handles: ResourceHandle[] = [];
  private encodedSerial = -1;
  /** Per-change-source keys (anchor A1); replaces the old single merged epoch key. */
  private readonly changeSources = new GiChangeSources();
  private lastChangeCounters: GiChangeCounters = this.changeSources.counters;
  private stopped = false;
  private failure: unknown;
  private lastFence: Promise<void> = Promise.resolve();
  /** Replaced owners, released after the next submitted GI command: a replacement that
   * resolves between a frame's encode and its submit must outlive that frame too. */
  private readonly retireAfterSubmit: (() => Promise<void> | void)[] = [];
  /** The View whose frame drives the World this frame: the first to bind `primaryCommand`. */
  private primaryCommand: GPUCommandContext | null = null;
  private primaryView: GPUViewContext | null = null;
  private retirement: Promise<void> = Promise.resolve();
  private lightingReference: {
    readonly direction: readonly [number, number, number];
    readonly luminance: number;
    readonly lightEpoch: number;
    readonly environmentEpoch: number;
    readonly physical: boolean;
  } | null = null;
  private prevSunDirection: readonly [number, number, number] | null = null;
  private prevSunLuminance: number | null = null;
  private smoothSunTickFrame = -1;
  private fastSunTickFrame = -1;
  private responseUntil = -1;
  private probeResponseUntil = -1;
  private probeStepStage1Frame = -1;
  private probeStepFlushFrames = 0;
  private responseFrame = -1;
  private diagnosticSerialOffset: number | null = null;
  private diagnosticResetSerialPending = false;
  private lastWeatherStateKey = 0;

  constructor(
    private readonly graphics: GraphicsContext,
    readonly deviceEpoch: number,
    private settings: GlobalIlluminationSettings,
    private readonly streaming: () => GeometryPageStreamingRuntimeV1 | undefined = () => undefined
  ) {
    const device = graphics.device;
    const texture = (label: string, format: GPUTextureFormat, bytes: number): GPUTexture => {
      const value = device.createTexture({ label, size: [1, 1], format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      this.handles.push(graphics.resource_accounting.created(
        { kind: "texture", category: "resident", owner: "GI/neutral", label, bytes }, value));
      return value;
    };
    this.neutralSh0 = texture("GI/neutral probe SH0", "rgba32uint", 16);
    this.neutralSh1 = texture("GI/neutral probe SH1", "rgba32uint", 16);
    this.neutralMeta = texture("GI/neutral probe meta", "rgba16float", 8);
    this.neutralOctFiltered = texture("GI/neutral probe oct filtered", "rgba16float", 8);
    this.neutralProbeGeometry = device.createBuffer({
      label: "GI/neutral probe geometry",
      size: GI_SCREEN_PROBE_GEOMETRY_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.handles.push(graphics.resource_accounting.created(
      {
        kind: "buffer",
        category: "resident",
        owner: "GI/neutral",
        label: "GI/neutral probe geometry",
        bytes: GI_SCREEN_PROBE_GEOMETRY_BYTES
      },
      this.neutralProbeGeometry
    ));
    const weak = new WeakRef(this);
    void device.lost.then(() => weak.deref()?.retire(Promise.resolve()));
  }

  private readonly neutralSh0: GPUTexture;
  private readonly neutralSh1: GPUTexture;
  private readonly neutralMeta: GPUTexture;
  private readonly neutralOctFiltered: GPUTexture;
  private readonly neutralProbeGeometry: GPUBuffer;
  private oracleProbeOverride: {
    readonly diffuse: GPUTexture;
    readonly visibility: GPUTexture;
    readonly identity: GPUTexture;
  } | null = null;
  private oracleEncodeHook: ((command: GPUCommandContext, resources: {
    readonly depth: GPUTexture;
    readonly nearest?: GPUTexture;
    readonly camera: GPUBuffer;
    readonly geometry: NativeSurfaceGeometry;
    readonly visibility?: GPUTexture;
    readonly instanceId?: GPUTexture;
    readonly gbufRt2?: GPUTexture;
    readonly gbufFrameIndex?: number;
    readonly worldSdf: GiWorldSdf;
    readonly surfaceCache: GiSurfaceCache;
    readonly generation: GiSceneGeneration;
    readonly width: number;
    readonly height: number;
    readonly frameIndex: number;
  }) => void) | null = null;
  private readonly packedDynamicMask = new Uint32Array(GI_DYNAMIC_MASK_WORDS);
  private readonly physPackedDynamicMask = new Uint32Array(GI_DYNAMIC_MASK_WORDS);
  private packedMaskGeneration = -1;
  private screenProbesSyncedMaskGen = -1;
  private readonly vtFeedbackStats = {
    attempted: 0,
    succeeded: 0,
    threw: 0,
    lastError: null as string | null,
    firstSuccessFrame: null as number | null
  };

  get profile(): GlobalIlluminationSettings["profile"] {
    return this.settings.profile;
  }

  /** Shading-only screen-AO weight on GI diffuse, read by Native Surface each frame. */
  get contactOcclusion(): number {
    return this.settings.contactOcclusion;
  }

  /** Whether this owner has retired (disable, device loss or world release). */
  get retired(): boolean {
    return this.stopped;
  }

  /** Shading weights (contactOcclusion) apply at the next frame. A profile change
   * restarts change-source tracking (its coarse SDF radius changes); Views keep binding
   * a neutral D until G1/G2 land. Never recompiles the frame program. */
  applySettings(settings: GlobalIlluminationSettings): void {
    if (this.stopped) {
      return;
    }
    const profileChanged = settings.profile !== this.settings.profile;
    this.settings = settings;
    if (!profileChanged) {
      return;
    }
    this.changeSources.reset();
  }

  /** Queues a replaced owner for release after the next submitted GI command's fence. */
  private retireAfterNextSubmit(release: () => Promise<void> | void): void {
    this.retireAfterSubmit.push(release);
  }

  /** Releases every queued replaced owner after `fence`. */
  private drainRetireAfterSubmit(fence: Promise<void>): void {
    if (this.retireAfterSubmit.length === 0) {
      return;
    }
    const releases = this.retireAfterSubmit.splice(0);
    void fence.catch(() => undefined).then(async () => {
      for (const release of releases) {
        await release();
      }
    });
  }

  /** Detects a lighting event once per frame; returns 0 (steady), 1 (fast), or 2 (settle). */
  private lightingResponse(input: GiRendererFrameInput): 0 | 1 | 2 {
    if (this.responseFrame !== input.frameIndex) {
      this.responseFrame = input.frameIndex;
      const [r, g, b] = input.sunIrradiance;
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const isPhysical = input.physical !== null;
      const d = input.sunDirection;
      let sunMovedThisFrame = false;
      let fastSunStepThisFrame = false;
      if (this.prevSunDirection !== null) {
        const p = this.prevSunDirection;
        const stepCos = Math.min(1, Math.max(-1, d[0] * p[0] + d[1] * p[1] + d[2] * p[2]));
        const stepDeg = (Math.acos(stepCos) * 180) / Math.PI;
        const prevLum = this.prevSunLuminance ?? luminance;
        const stepLumRel = Math.abs(luminance - prevLum) / Math.max(luminance, prevLum, 1e-6);
        sunMovedThisFrame =
          d[0] !== p[0] || d[1] !== p[1] || d[2] !== p[2] || Math.abs(luminance - prevLum) > 1e-6;
        fastSunStepThisFrame = stepDeg > 1.5 || stepLumRel > 0.05;
      }
      this.prevSunDirection = [d[0], d[1], d[2]];
      this.prevSunLuminance = luminance;
      const reference = this.lightingReference;
      let event = false;
      if (reference !== null) {
        const e = reference.direction;
        const cosine = Math.min(1, Math.max(-1, d[0] * e[0] + d[1] * e[1] + d[2] * e[2]));
        const sunAngleJump = (Math.acos(cosine) * 180) / Math.PI > LIGHTING_EVENT_DEGREES;
        const sunLumJump =
          Math.abs(luminance - reference.luminance) >
          LIGHTING_EVENT_LUMINANCE * Math.max(luminance, reference.luminance);
        const envEpochChanged = input.environmentEpoch !== reference.environmentEpoch;
        // Smooth physical time-of-day sun ticks (<= 5 deg & <= 20% luminance) increment queryGeneration every frame;
        // avoid Stage-1 PrevLitHistory kills, and only engage Stage-2 probeResponseUntil on rapid sun sweeps
        // (> 0.4 deg/frame or > 2% luminance/frame) so slow astronomical motion keeps converged pixel history.
        const discreteEnvChange =
          envEpochChanged && (!isPhysical || !sunMovedThisFrame || input.resetHistory);
        event = sunAngleJump || sunLumJump || discreteEnvChange || isPhysical !== reference.physical;
        if (!event && isPhysical && sunMovedThisFrame) {
          this.smoothSunTickFrame = input.frameIndex;
          this.fastSunTickFrame = fastSunStepThisFrame ? input.frameIndex : -1;
          if (envEpochChanged) {
            this.lightingReference = { ...reference, environmentEpoch: input.environmentEpoch };
          }
        }
      }
      if (reference === null || event) {
        this.lightingReference = {
          direction: [d[0], d[1], d[2]],
          luminance,
          lightEpoch: input.lightEpoch,
          environmentEpoch: input.environmentEpoch,
          physical: isPhysical
        };
      }
      if (event) this.responseUntil = input.frameIndex + LIGHTING_RESPONSE_FRAMES;
    }
    const remaining = this.responseUntil - input.frameIndex;
    if (remaining <= 0) return 0;
    return remaining > LIGHTING_RESPONSE_FRAMES - LIGHTING_RESPONSE_FAST_FRAMES ? 1 : 2;
  }

  /** Speculatively pre-compiles fixed-function GI pipelines for the active profile and sky
   * source at Background priority so they fill idle Dawn compiler threads during scene
   * admission without ever delaying first-frame Normal/Material pipelines. */
  static prewarmPipelines(
    device: GPUDevice,
    options: Readonly<{
      profile: GlobalIlluminationSettings["profile"];
      physical: boolean;
      sunVsm?: boolean;
      bankCount?: number;
      worldMode?: GiWorldTraceMode;
      instanceCount?: number;
    }>
  ): Promise<void> {
    const octSize = giScreenProbeOctSize(options.profile);
    const priority = PipelineCompilationPriority.Background;
    const queue = PipelineCompilationQueue.forDevice(device);
    const bankCount = options.bankCount ?? activeGeometryBankCount(device);
    const worldMode: GiWorldTraceMode = options.worldMode ?? "auto";
    const sunVsm = options.sunVsm ?? options.physical;
    const cacheTriangles = worldMode === "cwbvh8";
    // Real GI production DAG: World SDF + Scene Query -> Surface Cache -> Screen Probes.
    // Still enqueued in the same tick so LPT credits schedule heavy shaders immediately while preserving dependency edges.
    const worldStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world" },
      () => [
        GiWorldSdf.prewarm(device, priority),
        // Match the device's actual geometry bank count and known inline-cache capability.
        GiSceneQuery.prewarm(device, cacheTriangles, false, priority, bankCount, {
          instanceCount: options.instanceCount
        })
      ]
    );
    const cacheStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world", dependencies: worldStage.jobIds },
      () => GiSurfaceCache.prewarm(device, options.physical, priority, { worldMode, sunVsm })
    );
    const probeStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world", dependencies: cacheStage.jobIds },
      () => GiScreenProbes.prewarm(device, { octSize, physical: options.physical, worldMode }, priority)
    );
    return Promise.all([...worldStage.result, cacheStage.result, probeStage.result]).then(() => undefined);
  }

  /** Synchronous per-View frame binding; never waits for GI preparation. */
  prepareFrame(input: GiRendererFrameInput): GiRendererFrame {
    if (this.failure !== undefined) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    if (this.stopped) throw new Error("GI renderer has retired");
    const camera = input.view.camera.camera;
    const position = [camera.worldMatrix[12]!, camera.worldMatrix[13]!, camera.worldMatrix[14]!] as const;
    let state = this.views.get(input.view);
    if (state === undefined) {
      state = { camera: position, forward: [0, 0, -1], warmFrames: 0 };
      this.views.set(input.view, state);
    }
    state.camera = position;
    state.forward = [-camera.worldMatrix[8]!, -camera.worldMatrix[9]!, -camera.worldMatrix[10]!];
    // The first View bound to this frame's command drives the World (lease, change-source
    // observation); a View that left or did not draw this frame no longer decides it.
    if (this.primaryCommand !== input.command) {
      this.primaryCommand = input.command;
      this.primaryView = input.view;
    }
    const primary = this.primaryView === input.view;
    this.prepareOwners(input);
    const physical = input.physical !== null;
    const resolvedWorldMode = this.resolveWorldMode(input);
    const wantSunVsm =
      (input.sunShadowEnabled ?? (physical && input.sunDirection[1] > -0.01)) &&
      !captureAmortizationOff("revert.gi-cache-vsm");
    const cwbvhAllowed = resolvedWorldMode === "cwbvh8";
    const cwbvhReadyNow =
      cwbvhAllowed &&
      this.lease?.generation?.query.shadowInlineReady === true;
    const worldStreaming = !cwbvhReadyNow && this.worldSdf !== null && this.worldSdf.initialStreaming;
    const lightStage = this.lightingResponse(input);
    const response: 0 | 1 | 2 = lightStage !== 0 ? lightStage : worldStreaming ? 1 : 0;
    const override = this.oracleProbeOverride;
    if (this.diagnosticResetSerialPending) {
      this.diagnosticSerialOffset = input.frameIndex;
      this.diagnosticResetSerialPending = false;
    }
    const sampleFrameIndex =
      this.diagnosticSerialOffset !== null
        ? Math.max(0, input.frameIndex - this.diagnosticSerialOffset)
        : input.frameIndex;
    const worldModeKnown = resolvedWorldMode !== "deferred";
    const generationReady = this.lease?.generation !== null;
    const activeUseCwbvh8 =
      worldModeKnown &&
      cwbvhAllowed &&
      (this.lease?.generation?.query.shadowInlineReady ?? false);
    const worldReady =
      this.worldSdf !== null &&
      this.worldSdf.ready &&
      this.surfaceCache !== null &&
      worldModeKnown &&
      generationReady &&
      this.surfaceCache.isReadyFor(physical, activeUseCwbvh8, wantSunVsm) &&
      this.materialsOwner !== null &&
      !this.worldSdf.currentInstanceOverflow;
    let active = false;
    let computeReady = false;
    let fade = 0;
    let diffuse = this.neutralSh0;
    let visibility = this.neutralSh1;
    let identity = this.neutralMeta;
    let octFiltered = this.neutralOctFiltered;
    let probeGeometry = this.neutralProbeGeometry;
    let envDiffuse = this.neutralSh0;
    let envVisibility = this.neutralSh1;
    if (override !== null) {
      active = true;
      fade = 1;
      diffuse = override.diffuse;
      visibility = override.visibility;
      identity = override.identity;
    } else if (
      worldReady &&
      this.screenProbes !== null &&
      this.screenProbes.isReadyFor(this.settings.profile, physical, activeUseCwbvh8)
    ) {
      const output = this.screenProbes.prepareView(
        input.view,
        input.width,
        input.height,
        this.settings.profile,
        this.lastFence
      );
      computeReady = true;
      state.warmFrames = Math.min(state.warmFrames + 1, GI_WARMUP_FRAMES + GI_CROSSFADE_FRAMES);
      if (state.warmFrames > GI_WARMUP_FRAMES) {
        const t = Math.min(1, (state.warmFrames - GI_WARMUP_FRAMES) / GI_CROSSFADE_FRAMES);
        fade = t * t * (3 - 2 * t);
        active = true;
        diffuse = output.diffuse;
        visibility = output.visibility;
        identity = output.identity;
        octFiltered = output.octFiltered;
        probeGeometry = output.probeGeometry;
        envDiffuse = output.envDiffuse;
        envVisibility = output.envVisibility;
      }
    } else {
      state.warmFrames = 0;
    }
    return Object.freeze({
      owner: this,
      command: input.command,
      active,
      computeReady,
      fade,
      diffuse,
      visibility,
      identity,
      octFiltered,
      probeGeometry,
      envDiffuse,
      envVisibility,
      serial: input.frameIndex,
      sampleFrameIndex,
      primary,
      resetHistory: input.resetHistory,
      lightingResponse: response,
      input
    });
  }

  private giWorldSdfJobIds: readonly number[] = [];
  private giSurfaceCacheJobIds: readonly number[] = [];

  /** Resolves the GI world-trace path (`cwbvh8` vs `sdf` vs `deferred`) strictly from device capability and
   * exact `GiSceneQuery` capacity facts — never compiling unreachable split/SDF twins. */
  private resolveWorldMode(input: GiRendererFrameInput): GiWorldTraceMode {
    const device = this.graphics.device;
    const canInlineCwbvh8 =
      (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 15 &&
      !captureAmortizationOff("revert.m3-gi-cwbvh8");
    if (!canInlineCwbvh8) {
      return "sdf";
    }
    const maxQueryBytes =
      this.settings.profile === "quality"
        ? GI_LEASE_MAX_BYTES_QUALITY
        : GI_LEASE_MAX_BYTES_PERFORMANCE;
    const predicted =
      this.lease?.predictedInlineCache ??
      estimateProductsFitGiInlineCache(device, input.products, maxQueryBytes);
    if (predicted === true) return "cwbvh8";
    if (predicted === false) return "sdf";
    return "deferred";
  }

  /** Starts background creation of the geometry lease and Native hit materials, kept live
   * across serials for the World SDF compose and surface cache cell-birth exact queries. */
  private prepareOwners(input: GiRendererFrameInput): void {
    const device = this.graphics.device;
    const queue = PipelineCompilationQueue.forDevice(device);
    const accounting = this.graphics.resource_accounting;
    const initialPhysical = input.physical !== null;
    const initialOctSize = giScreenProbeOctSize(this.settings.profile);
    this.lease ??= new GiSceneLease(device, this.graphics.gpu_scene, accounting, this.streaming);
    const worldMode = this.resolveWorldMode(input);
    const initialSunVsm =
      (input.sunShadowEnabled ?? (initialPhysical && input.sunDirection[1] > -0.01)) &&
      !captureAmortizationOff("revert.gi-cache-vsm");
    if (this.worldSdf === null && this.worldSdfPending === null) {
      const stage = queue.trackStage(
        { caller: "GiRenderer.prepareOwners", phase: "gi-world" },
        () => GiWorldSdf.create(device, accounting)
      );
      if (stage.jobIds.length > 0) this.giWorldSdfJobIds = stage.jobIds;
      this.worldSdfPending = stage.result.then((owner) => {
        if (this.stopped) { void owner.retire(); return; }
        this.worldSdf = owner;
      }, (error) => { this.failure = error; }).finally(() => { this.worldSdfPending = null; });
    }
    if (this.surfaceCache === null && this.surfaceCachePending === null) {
      const stage = queue.trackStage(
        { caller: "GiRenderer.prepareOwners", phase: "gi-world", dependencies: this.giWorldSdfJobIds },
        () => GiSurfaceCache.create(device, accounting, initialPhysical, { worldMode, sunVsm: initialSunVsm })
      );
      if (stage.jobIds.length > 0) this.giSurfaceCacheJobIds = stage.jobIds;
      this.surfaceCachePending = stage.result.then((owner) => {
        if (this.stopped) { void owner.retire(); return; }
        this.surfaceCache = owner;
      }, (error) => { this.failure = error; }).finally(() => { this.surfaceCachePending = null; });
    }
    if (this.screenProbes === null && this.screenProbesPending === null) {
      this.screenProbesPending = queue
        .withScope(
          { caller: "GiRenderer.prepareOwners", phase: "gi-world", dependencies: this.giSurfaceCacheJobIds },
          () =>
            GiScreenProbes.create(device, accounting, {
              octSize: initialOctSize,
              physical: initialPhysical,
              worldMode,
            })
        )
        .then((owner) => {
          if (this.stopped) { void owner.retire(); return; }
          this.screenProbes = owner;
        }, (error) => { this.failure = error; }).finally(() => { this.screenProbesPending = null; });
    }
    // Once a mega-scene's fine cut resolves `worldMode` from `"deferred"` to `"cwbvh8"` or `"sdf"`,
    // immediately launch ONLY that confirmed world-trace path on the existing owners.
    if (worldMode !== "deferred") {
      const useCwbvh8 = worldMode === "cwbvh8";
      if (this.surfaceCache !== null) {
        queue.withScope(
          { caller: "GiRenderer.prepareOwners", phase: "gi-world", dependencies: this.giWorldSdfJobIds },
          () => this.surfaceCache!.ensureWorldMode(initialPhysical, useCwbvh8, initialSunVsm)
        );
      }
      if (this.screenProbes !== null) {
        queue.withScope(
          { caller: "GiRenderer.prepareOwners", phase: "gi-world", dependencies: this.giSurfaceCacheJobIds },
          () => this.screenProbes!.ensureWorldMode(initialPhysical, useCwbvh8)
        );
      }
    }
    if (this.lightGrid === null) {
      this.lightGrid = new GiLightGrid(device, accounting);
    }
    const native = input.runtime.nativeMaterials;
    const revision = native?.revision ?? 0;
    const contentRevision = native?.giContentRevision ?? revision;
    const identity = native?.identity ?? -1;
    this.latestMaterialsIdentity = identity;
    this.latestMaterialsRevision = revision;
    if (this.materialsOwner !== null && identity !== this.materialsIdentity) {
      // Never reuse a previous Native material owner's routes/constants across distinct owner identities.
      const staleOwner = this.materialsOwner;
      const staleLease = this.materialLease;
      this.materialsOwner = null;
      this.materialLease = null;
      this.materialsRevision = -1;
      this.materialsContentRevision = -1;
      this.materialsIdentity = -1;
      this.retireAfterNextSubmit(async () => {
        await staleOwner.retire();
        staleLease?.release();
      });
    }
    const materialsStale = revision !== this.materialsRevision || identity !== this.materialsIdentity;
    if (native !== null && native !== undefined && revision !== 0 && materialsStale &&
      this.materialsPending === null) {
      // The material lease is admitted in the frame command that publishes it.
      const lease = native.retainGiResources(input.command);
      let builtSources: ReturnType<typeof native.buildGiMaterialSources>;
      try {
        builtSources = native.buildGiMaterialSources(lease);
      } catch (error) {
        lease.release();
        throw error;
      }
      this.materialsPending = queue
        .withScope(
          { caller: "GiRenderer.prepareOwners", phase: "gi-world", dependencies: this.giWorldSdfJobIds },
          () => GiSceneMaterials.create(device, lease, builtSources, MATERIAL_ENTRIES, MATERIAL_BYTES)
        )
        .then((materials) => {
        if (
          this.stopped ||
          identity !== this.latestMaterialsIdentity ||
          revision < this.latestMaterialsRevision
        ) {
          void materials.retire();
          lease.release();
          return;
        }
        const previous = this.materialsOwner;
        const previousLease = this.materialLease;
        this.materialsOwner = materials;
        this.materialLease = lease;
        this.materialsRevision = revision;
        this.materialsContentRevision = contentRevision;
        this.materialsIdentity = identity;
        // A frame may have bound `previous` and still be unsubmitted: release it after the next
        // submitted GI command, which is at or after every frame that could have bound it.
        if (previous !== null || previousLease !== null) {
          this.retireAfterNextSubmit(async () => {
            await previous?.retire();
            previousLease?.release();
          });
        }
      }, (error) => {
        lease.release();
        if (this.materialsOwner !== null && revision !== this.materialsRevision) {
          const superseded = this.materialsOwner;
          const supersededLease = this.materialLease;
          this.materialsOwner = null;
          this.materialLease = null;
          this.retireAfterNextSubmit(async () => {
            await superseded.retire();
            supersededLease?.release();
          });
        }
        this.failure = error;
      }).finally(() => { this.materialsPending = null; });
    }
    const materials = this.materialsOwner;
    if (materials !== null && materials.virtual && this.releaseQueryDemand === null && this.queryDemandPending === null) {
      const virtualTextures = this.graphics.texture_residency.virtualTextures;
      if (virtualTextures === null) {
        throw new Error("GI VT materials require the VT residency owner");
      }
      // enableQueryFeedback only prepares the shared query ring (kept by the VT owner for reuse);
      // demand is the queryUsers count taken by retainQueryDemand. A retired owner never takes it,
      // so a late completion holds nothing; retire releases the one count exactly once.
      this.queryDemandPending = virtualTextures.enableQueryFeedback().then(() => {
        if (this.stopped) {
          return;
        }
        this.releaseQueryDemand = virtualTextures.retainQueryDemand();
      }, (error) => {
        if (!this.stopped) {
          this.failure = error;
        }
      }).finally(() => {
        this.queryDemandPending = null;
      });
    }
  }

  /** Encoded inside the FrameGraph GI pass, before Native Surface. Until G1/G2 land this
   * only advances the geometry lease and records change-source observations; it never
   * dispatches any GI compute (`frame.active` is always false). */
  encode(frame: GiRendererFrame, resources: {
    readonly depth: GPUTexture;
    readonly nearest?: GPUTexture;
    readonly camera: GPUBuffer;
    readonly geometry: NativeSurfaceGeometry;
    readonly visibility?: GPUTexture;
    readonly instanceId?: GPUTexture;
    readonly gbufRt2?: GPUTexture;
    readonly gbufFrameIndex?: number;
    readonly prevLit?: PrevLitHistorySnapshot | null;
    /** M1: this frame's sun VSM; the surface cache takes cell sun visibility from it where it has pages. */
    readonly sunVsm?: GiSunVsmInputs;
    /** USGRF Pillar 2: live GPU camera pre-exposure buffers (current & previous frame). */
    readonly preExposureBuffer?: GPUBuffer;
    readonly prevPreExposureBuffer?: GPUBuffer;
    /** W5: shared 3D surface weather uniform + 512² packed occlusion buffer + quantized state key. */
    readonly surfaceWeather?: {
      readonly uniform: GPUBuffer;
      readonly occlusionPacked: GPUBuffer;
      readonly stateKey: number;
    } | null;
    /** True when an active pass outside GI (e.g. volumetric Froxel fog) consumes World SDF clipmaps. */
    readonly needWorldSdf?: boolean;
  }): void {
    void resources;
    const command = frame.command;
    const input = frame.input;
    const lease = this.lease;
    // World CPU state before this frame: restored when the command aborts, so change-source
    // counters only count frames that reached the queue.
    const rollback = { encodedSerial: this.encodedSerial, lastSceneRevision: this.lastSceneRevision, lastWeatherStateKey: this.lastWeatherStateKey, changeSources: this.changeSources.save() };
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
        // Owners replaced before this submit were bound at most by frames up to this one.
        this.drainRetireAfterSubmit(fence);
      },
      aborted: () => {
        if (this.stopped) {
          return;
        }
        this.encodedSerial = rollback.encodedSerial;
        this.lastSceneRevision = rollback.lastSceneRevision;
        this.lastWeatherStateKey = rollback.lastWeatherStateKey;
        this.changeSources.restore(rollback.changeSources);
      },
      failed: () => {}
    });
    if (lease === null || this.stopped) return;
    let flushStepProbeHistoryForScreen = false;
    let envSkyChanged = false;
    if (frame.primary && this.encodedSerial !== frame.serial) {
      this.encodedSerial = frame.serial;
      const view = this.views.get(input.view);
      // G3a: read GpuScene's bounded CPU change log before lease.frame so non-structural
      // patches refresh in-place without regenerating leases or clearing the entire cache.
      const gpuScene = this.graphics.gpu_scene;
      const readable = gpuScene.queryBindingsReadable(command);
      const sceneRevNow = readable
        ? gpuScene.queryBindings(command).contentRevision
        : this.lastSceneRevision;
      const g3aChanges =
        this.lastSceneRevision >= 0 && readable
          ? gpuScene.changesSince(this.lastSceneRevision, command)
          : { kind: "ok" as const, fromRevision: sceneRevNow, toRevision: sceneRevNow, entries: [] };
      const g3aStep = this.dynamicClassifier.observe(frame.serial, g3aChanges);
      this.lastSceneRevision = Math.max(sceneRevNow, g3aChanges.toRevision);

      lease.frame(command, frame.serial, {
        world: input.runtime.instanceHandle,
        products: input.products,
        window: { center: view?.camera ?? [0, 0, 0], half: COARSE_HALF[this.settings.profile] },
        trailingTransactions: input.trailingTransactions,
        allowInPlaceRefresh: !g3aStep.requiresFullClear && g3aStep.needsInPlaceRefresh,
        maxQueryBytes:
          this.settings.profile === "quality"
            ? GI_LEASE_MAX_BYTES_QUALITY
            : GI_LEASE_MAX_BYTES_PERFORMANCE
      });
      const generation = lease.generation;
      if (generation !== null) {
        lease.observe(command);
        generation.transforms.encode(command);
        const effectiveContentRevision = generation.source.isCurrent(command)
          ? Math.max(generation.source.currentContentRevision, g3aChanges.toRevision)
          : generation.source.currentContentRevision;
        const events = this.changeSources.observe({
          sunDirection: input.sunDirection,
          sunIrradiance: input.sunIrradiance,
          environmentEpoch: input.environmentEpoch,
          physical: input.physical !== null,
          lightEpoch: input.lightEpoch,
          materialIdentity: this.materialsIdentity,
          materialRevision: this.materialsContentRevision,
          contentRevision: effectiveContentRevision,
          leaseSerial: generation.serial,
          localGeometryOnly: !g3aStep.requiresFullClear && g3aStep.needsInPlaceRefresh
        });
        this.lastChangeCounters = this.changeSources.counters;

        const refCam = view?.camera ?? [0, 0, 0];
        const worldSdf = this.worldSdf;
        const surfaceCache = this.surfaceCache;
        const materials = this.materialsOwner;

        if (g3aStep.maskDirty || g3aStep.recentMaskDirty || this.packedMaskGeneration !== generation.serial) {
          // Remap GpuScene physical-slot dynamicMask | recentTransformMask into compacted sourceSnapshot ordinal
          // space (GpuScene reserves slot 0 and allocates arbitrary physical slots, whereas GiWorldSdf /
          // GiSurfaceCache index dynamicMask by compacted lease ordinal 0..source.count-1).
          // Card F5: ORing recentTransformMask gives stationary rigid bodies immediate frame-0 Plane-2 admission
          // on their very first transform patch without altering GiDynamicClassifier's 4-patch promotion contract.
          const packed = this.packedDynamicMask;
          const physPacked = this.physPackedDynamicMask;
          packed.fill(0);
          physPacked.fill(0);
          if (this.dynamicClassifier.dynamicCount > 0 || this.dynamicClassifier.recentTransformCount > 0) {
            const physDyn = this.dynamicClassifier.dynamicMask;
            const physRecent = this.dynamicClassifier.recentTransformMask;
            const physWords = Math.min(physDyn.length, GI_DYNAMIC_MASK_WORDS);
            for (let pw = 0; pw < physWords; pw++) {
              physPacked[pw] = (physDyn[pw]! | physRecent[pw]!) >>> 0;
            }
            const physSlots = generation.source.physicalSlots;
            const limit = Math.min(physSlots.length, GI_DYNAMIC_MASK_WORDS * 32);
            for (let ord = 0; ord < limit; ord++) {
              const ps = physSlots[ord]!;
              const pw = ps >>> 5;
              const bit = 1 << (ps & 31);
              if (pw < physDyn.length && (((physDyn[pw]! | physRecent[pw]!) & bit) !== 0)) {
                packed[ord >>> 5]! |= 1 << (ord & 31);
              }
            }
          }
          worldSdf?.setDynamicMask(packed);
          surfaceCache?.setDynamicMask(packed);
          if (this.screenProbes !== null) {
            this.screenProbes.setPhysicalDynamicMask(physPacked);
            this.screenProbesSyncedMaskGen = generation.serial;
          } else {
            this.screenProbesSyncedMaskGen = -1;
          }
          this.packedMaskGeneration = generation.serial;
        } else if (this.screenProbes !== null && this.screenProbesSyncedMaskGen !== this.packedMaskGeneration) {
          this.screenProbes.setPhysicalDynamicMask(this.physPackedDynamicMask);
          this.screenProbesSyncedMaskGen = this.packedMaskGeneration;
        }
        if (!events.clear && g3aStep.sdfDirtyBoxes.length > 0) {
          worldSdf?.invalidateBoxes(g3aStep.sdfDirtyBoxes);
        }

        const lightSync = this.lightGrid?.sync(input.lights, refCam) ?? {
          changed: false,
          fullReset: false,
          hadStep: false,
          dirtyBoxes: [],
        };
        const frustum = input.view.camera.camera.frustum;
        let lightAffectsView =
          captureAmortizationOff("revert.m3-gi-offfrustum-light") || lightSync.fullReset;
        if (!lightAffectsView && lightSync.dirtyBoxes.length > 0) {
          for (let bi = 0; bi < lightSync.dirtyBoxes.length; bi++) {
            const b = lightSync.dirtyBoxes[bi]!;
            const pad = Math.max(b.influenceRadius, 1.5);
            const hx = 0.5 * (b.max[0] - b.min[0]);
            const hy = 0.5 * (b.max[1] - b.min[1]);
            const hz = 0.5 * (b.max[2] - b.min[2]);
            const isSphere = Math.abs(hx - hy) < 1e-3 && Math.abs(hx - hz) < 1e-3;
            const cx = 0.5 * (b.min[0] + b.max[0]);
            const cy = 0.5 * (b.min[1] + b.max[1]);
            const cz = 0.5 * (b.min[2] + b.max[2]);
            let inside = true;
            for (let pi = 0; pi < 6; pi++) {
              const o = pi * 4;
              const nx = frustum[o]!;
              const ny = frustum[o + 1]!;
              const nz = frustum[o + 2]!;
              const nw = frustum[o + 3]!;
              if (nx === 0 && ny === 0 && nz === 0) continue;
              if (isSphere) {
                if (nx * cx + ny * cy + nz * cz + nw < -(hx + pad)) {
                  inside = false;
                  break;
                }
              } else {
                const px = nx >= 0 ? b.max[0] + pad : b.min[0] - pad;
                const py = ny >= 0 ? b.max[1] + pad : b.min[1] - pad;
                const pz = nz >= 0 ? b.max[2] + pad : b.min[2] - pad;
                if (nx * px + ny * py + nz * pz + nw < 0) {
                  inside = false;
                  break;
                }
              }
            }
            if (inside) {
              lightAffectsView = true;
              break;
            }
          }
        }
        const smoothPhysicalSunOnly =
          this.smoothSunTickFrame === input.frameIndex &&
          frame.lightingResponse !== 1 &&
          !input.resetHistory &&
          !events.clear;
        const fastSmoothSunSweep = smoothPhysicalSunOnly && this.fastSunTickFrame === input.frameIndex;
        if (lightSync.fullReset && lightSync.hadStep) {
          this.responseUntil = Math.max(this.responseUntil, input.frameIndex + LIGHTING_RESPONSE_FRAMES);
          this.probeResponseUntil = Math.max(this.probeResponseUntil, input.frameIndex + 12);
          this.probeStepStage1Frame = input.frameIndex;
          flushStepProbeHistoryForScreen = !captureAmortizationOff("revert.gi-sharc-dual-window");
        } else if (
          lightSync.fullReset ||
          (lightSync.hadStep && lightAffectsView) ||
          g3aStep.dirtyBoxes.length > 0 ||
          g3aStep.hasMacroOccluderMotion ||
          (lightSync.changed && lightAffectsView) ||
          fastSmoothSunSweep
        ) {
          // Discrete local-light toggle/power step affecting the current camera frustum gets a 1-frame
          // stage-1 snap (f0) + 1-frame stage-3 fresh-PrevLit oct flush (f1) + 16-frame stage-2 settle (f2..f17).
          // Off-frustum local lights still invalidate SHaRC dirtyBoxes below without wiping visible ScreenProbes!
          // Continuous dynamic transforms (needsInPlaceRefresh, even after Plane-2 promotion when dirtyBoxes=[]),
          // smooth in-frustum local-light orbits, and smooth physical sun progression use stage-2 settle ONLY.
          this.probeResponseUntil = Math.max(this.probeResponseUntil, input.frameIndex + 16);
          if (lightSync.hadStep && lightAffectsView) {
            this.probeStepStage1Frame = input.frameIndex;
            if (!captureAmortizationOff("revert.gi-sharc-dual-window")) {
              flushStepProbeHistoryForScreen = true;
            }
          }
        }

        const inlineWorld = generation.query.shadowInlineReady &&
          !captureAmortizationOff("revert.m3-gi-cwbvh8") &&
          !captureAmortizationOff("revert.p1-refl-hit-light") &&
          this.graphics.device.limits.maxStorageBuffersPerShaderStage >= 15 &&
          this.oracleEncodeHook === null;
        const pendingWorld = worldSdf?.hasPendingWork(generation) === true;
        const needWorldSdf = resources.needWorldSdf === true || !inlineWorld || pendingWorld;
        const worldSdfComposeOptions = {
          localGeometryOnly: !events.clear && !g3aStep.requiresFullClear && g3aStep.needsInPlaceRefresh,
          coarseAndFarOnly: inlineWorld
        };
        if (surfaceCache !== null && worldSdf !== null && materials !== null) {
          generation.query.ensureTopLevelBuilt(command);
          const weatherKeyNow = resources.surfaceWeather?.stateKey ?? 0;
          const weatherChanged = weatherKeyNow !== this.lastWeatherStateKey;
          this.lastWeatherStateKey = weatherKeyNow;
          const discreteEnvOrSunEvent =
            !smoothPhysicalSunOnly &&
            (events.environment || events.sunDirection || events.sunIntensity);
          envSkyChanged =
            events.clear ||
            weatherChanged ||
            discreteEnvOrSunEvent;
          const hasDynamicInstances =
            this.dynamicClassifier.dynamicCount > 0 ||
            this.dynamicClassifier.recentTransformCount > 0 ||
            g3aStep.dirtyBoxes.length > 0 ||
            g3aStep.needsInPlaceRefresh;
          // Do not run surfaceCache.step() before ScreenProbes finishes async PSO compilation (unless an
          // oracle hook owns cache queries), or surfaceCache burns its entire 220-frame cold-start warmup
          // on an empty 0-cell hash table and enters 2048-cell/1-ray sharcSteady before frame 1 of GI!
          if (!frame.computeReady && this.oracleEncodeHook === null) {
            if (needWorldSdf) {
              worldSdf.compose(
                command,
                generation,
                input.products,
                refCam,
                view?.forward,
                undefined,
                hasDynamicInstances,
                worldSdfComposeOptions
              );
            }
          } else {
          if (events.clear || weatherChanged || surfaceCache.takeDiagnosticClear()) {
            surfaceCache.invalidateFull(command);
          } else {
            if (input.resetHistory) {
              surfaceCache.invalidateIndirect(command);
            }
            if (discreteEnvOrSunEvent || input.resetHistory) {
              surfaceCache.invalidateEnvironment(command);
            }
            if (lightSync.changed && lightSync.fullReset) {
              surfaceCache.invalidateLocalLightsFull(command);
            }
            const combinedBoxes =
              g3aStep.dirtyBoxes.length > 0 && lightSync.dirtyBoxes.length > 0
                ? [...g3aStep.dirtyBoxes, ...lightSync.dirtyBoxes]
                : g3aStep.dirtyBoxes.length > 0
                  ? g3aStep.dirtyBoxes
                  : lightSync.dirtyBoxes;
            if (combinedBoxes.length > 0) {
              surfaceCache.setDirtyBoxes(combinedBoxes);
            }
            if (flushStepProbeHistoryForScreen) {
              surfaceCache.notifyDiscreteStep();
            }
          }
          const worldLightingResponse: 0 | 1 | 2 = input.frameIndex < this.responseUntil
            ? (this.responseUntil - input.frameIndex > LIGHTING_RESPONSE_FRAMES - LIGHTING_RESPONSE_FAST_FRAMES ? 1 : 2)
            : 0;
          const worldDynamic =
            input.resetHistory ||
            events.clear ||
            weatherChanged ||
            events.environment ||
            events.sunDirection ||
            events.sunIntensity ||
            lightSync.changed ||
            g3aStep.hasMacroOccluderMotion ||
            g3aStep.maskDirty ||
            g3aStep.recentMaskDirty ||
            pendingWorld ||
            this.oracleEncodeHook !== null;
          if (!surfaceCache.canSkipStaticStep(refCam, worldLightingResponse, worldDynamic, view?.forward)) {
            let feedback: GPUBuffer | undefined;
            if (materials.virtual) {
              const virtualTextures = this.graphics.texture_residency.virtualTextures;
              if (virtualTextures !== null) {
                this.vtFeedbackStats.attempted++;
                feedback = virtualTextures.beginQueryFeedback(command);
                this.vtFeedbackStats.succeeded++;
                if (this.vtFeedbackStats.firstSuccessFrame === null) {
                  this.vtFeedbackStats.firstSuccessFrame = frame.serial;
                }
              }
            }
            let worldPass: GPUComputePassEncoder | undefined;
            if (needWorldSdf) {
              worldPass = command.beginComputePass({ label: "GI/World" }, 326);
              worldSdf.compose(
                command,
                generation,
                input.products,
                refCam,
                view?.forward,
                worldPass,
                hasDynamicInstances,
                worldSdfComposeOptions
              );
            }
            surfaceCache.step(command, generation, {
              query: generation.query,
              materials,
              worldSdf,
              referenceCamera: refCam,
              referenceForward: view?.forward,
              sunDirection: input.sunDirection,
              sunIrradiance: input.sunIrradiance,
              sunEpoch: this.changeSources.sunEpoch,
              physical: input.physical,
              authoredEnvironment: input.authoredEnvironment,
              frameIndex: frame.sampleFrameIndex,
              lightingResponse: worldLightingResponse,
              lightGrid: this.lightGrid?.resources,
              sunVsm: resources.sunVsm,
              surfaceWeather: resources.surfaceWeather ?? null,
              hasDynamicOccluders: hasDynamicInstances,
              hasActiveSceneMotion: g3aStep.hasMacroOccluderMotion || lightSync.changed,
              hasZeroLocalLights: (this.lightGrid?.lightCount ?? 0) === 0,
              preferCwbvh8: this.resolveWorldMode(input) === "cwbvh8",
              feedback
            }, worldPass);
          }
          }
        } else {
          const hasDynamicInstances =
            this.dynamicClassifier.dynamicCount > 0 ||
            this.dynamicClassifier.recentTransformCount > 0 ||
            g3aStep.dirtyBoxes.length > 0 ||
            g3aStep.needsInPlaceRefresh;
          if (needWorldSdf) {
            worldSdf?.compose(
              command,
              generation,
              input.products,
              refCam,
              view?.forward,
              undefined,
              hasDynamicInstances,
              worldSdfComposeOptions
            );
          }
        }
        if (this.oracleEncodeHook !== null && worldSdf !== null && surfaceCache !== null) {
          this.oracleEncodeHook(command, {
            depth: resources.depth,
            nearest: resources.nearest,
            camera: resources.camera,
            geometry: resources.geometry,
            visibility: resources.visibility,
            instanceId: resources.instanceId,
            gbufRt2: resources.gbufRt2,
            gbufFrameIndex: resources.gbufFrameIndex,
            worldSdf,
            surfaceCache,
            generation,
            width: input.width,
            height: input.height,
            frameIndex: frame.serial
          });
        }
      }
    }
    if (
      frame.computeReady &&
      this.oracleProbeOverride === null &&
      this.screenProbes !== null &&
      this.worldSdf !== null &&
      this.surfaceCache !== null &&
      resources.nearest !== undefined
    ) {
      const probeStepResp: 0 | 1 | 2 | 3 =
        input.frameIndex === this.probeStepStage1Frame
          ? 1
          : input.frameIndex === this.probeStepStage1Frame + 1
            ? 3
            : input.frameIndex < this.probeResponseUntil
              ? 2
              : 0;
      // Only hold ScreenProbes in stage 1 (PrevLitHistory disabled) on frame 0 of a discrete sun/env/light step;
      // frame 1 already has a fresh post-switch PrevLitHistory (stage 3 flushes oct/pixel history while keeping
      // fresh f0 PrevLitHistory -> T_95% <= 2 frames instead of stalling PrevLit for 10 frames).
      const worldStepResp: 0 | 1 | 2 | 3 =
        input.frameIndex < this.responseUntil
          ? (this.responseUntil - input.frameIndex >= LIGHTING_RESPONSE_FRAMES
              ? 1
              : this.responseUntil - input.frameIndex === LIGHTING_RESPONSE_FRAMES - 1
                ? 3
                : 2)
          : 0;
      const effectiveProbeResponse: 0 | 1 | 2 | 3 =
        probeStepResp === 1 || worldStepResp === 1
          ? 1
          : probeStepResp === 3 || worldStepResp === 3
            ? 3
            : frame.lightingResponse !== 0 || worldStepResp === 2 || probeStepResp === 2
              ? 2
              : 0;
      const stepFlushNow = flushStepProbeHistoryForScreen;
      this.screenProbes.encode(command, {
        view: input.view,
        width: input.width,
        height: input.height,
        profile: this.settings.profile,
        frameIndex: frame.sampleFrameIndex,
        resetHistory: frame.resetHistory || stepFlushNow,
        resetEnvHistory: envSkyChanged || frame.resetHistory || stepFlushNow,
        lightingResponse: effectiveProbeResponse,
        viewProjectionMatrix: input.view.camera.camera.viewProjectionMatrix,
        cameraPosition: [input.view.camera.camera.worldMatrix[12]!, input.view.camera.camera.worldMatrix[13]!, input.view.camera.camera.worldMatrix[14]!],
        cameraForward: [-input.view.camera.camera.worldMatrix[8]!, -input.view.camera.camera.worldMatrix[9]!, -input.view.camera.camera.worldMatrix[10]!],
        depth: resources.depth,
        nearest: resources.nearest,
        camera: resources.camera,
        geometry: resources.geometry,
        visibility: resources.visibility,
        instanceId: resources.instanceId,
        gbufRt2: resources.gbufRt2,
        gbufFrameIndex: resources.gbufFrameIndex,
        prevLit: resources.prevLit ?? null,
        worldSdf: this.worldSdf,
        surfaceCache: this.surfaceCache,
        query: lease.generation?.query ?? null,
        lightGrid: this.lightGrid?.resources ?? null,
        physical: input.physical,
        authoredEnvironment: input.authoredEnvironment,
        preExposureBuffer: resources.preExposureBuffer,
        prevPreExposureBuffer: resources.prevPreExposureBuffer,
        wind: this.graphics.globalWind.bindings,
        preferCwbvh8: this.resolveWorldMode(input) === "cwbvh8",
      });
    }
  }

  /** Read-only World SDF, Surface Cache, Native hit materials, and local light grid handles for Hybrid Reflections Hit Lighting. */
  get reflectionWorldFallback(): {
    readonly worldSdf: GiWorldSdf;
    readonly surfaceCache: GiSurfaceCache;
    readonly materials: GiSceneMaterials | null;
    readonly lightGrid: GiLightGrid["resources"] | null;
    readonly lightCount: number;
    readonly acquireVtQueryFeedback: (command: GPUCommandContext) => GPUBuffer | undefined;
  } | null {
    if (
      this.stopped ||
      this.worldSdf === null ||
      !this.worldSdf.ready ||
      this.surfaceCache === null ||
      !this.surfaceCache.ready
    ) {
      return null;
    }
    const materials = this.materialsOwner;
    const virtualTextures = this.graphics.texture_residency.virtualTextures;
    return {
      worldSdf: this.worldSdf,
      surfaceCache: this.surfaceCache,
      materials,
      lightGrid: this.lightGrid?.resources ?? null,
      lightCount: this.lightGrid?.lightCount ?? 0,
      acquireVtQueryFeedback: (command: GPUCommandContext): GPUBuffer | undefined => {
        if (materials === null || !materials.virtual || virtualTextures === null) {
          return undefined;
        }
        try {
          return virtualTextures.beginQueryFeedback(command);
        } catch {
          return undefined;
        }
      }
    };
  }

  /** Test-only oracle hook setter (no production code path calls this). */
  setOracleHooks(hooks: {
    readonly probeOverride?: { readonly diffuse: GPUTexture; readonly visibility: GPUTexture; readonly identity: GPUTexture } | null;
    readonly encodeHook?: GiRenderer["oracleEncodeHook"];
  }): void {
    if ("probeOverride" in hooks) this.oracleProbeOverride = hooks.probeOverride ?? null;
    if ("encodeHook" in hooks) this.oracleEncodeHook = hooks.encodeHook ?? null;
  }

  private retireView(view: GPUViewContext): void {
    this.views.delete(view);
    if (this.primaryView === view) {
      // A View that left never drives the World again; the next frame's first View does.
      this.primaryView = null;
      this.primaryCommand = null;
    }
  }

  releaseView(view: GPUViewContext, fence: Promise<void> = Promise.resolve()): void {
    this.screenProbes?.releaseView(view, fence);
    this.retireView(view);
  }

  /** Resets World SDF, SurfaceCache, ScreenProbes, warmup fade, and GI sample serials for deterministic revisit (Card C C7). */
  resetDiagnosticState(): void {
    if (this.stopped) return;
    this.surfaceCache?.requestDiagnosticClear();
    this.worldSdf?.requestDiagnosticReset();
    this.screenProbes?.resetDiagnosticState();
    for (const v of this.views.values()) {
      v.warmFrames = 0;
    }
    this.diagnosticResetSerialPending = true;
    this.responseUntil = -1;
    this.probeResponseUntil = -1;
    this.probeStepStage1Frame = -1;
    this.probeStepFlushFrames = 0;
    this.responseFrame = -1;
    this.lightingReference = null;
  }

  /** Test-only hook (G1 step 5's `gi-sdf-trace` Sponza oracle): the live lease generation
   * (exact/coverage-error query, ground truth for a precise first-hit comparison) and the
   * World SDF owner's tracing resources (fine/coarse page tables + atlases), once both
   * exist. No production code path reads this getter. */
  get oracleWorldState(): { readonly generation: GiSceneGeneration; readonly worldSdf: GiWorldSdf;
    readonly surfaceCache: GiSurfaceCache | null;
    readonly materials: GiSceneMaterials | null;
    readonly screenProbes: GiScreenProbes | null;
    readonly resetDiagnosticState: () => void;
    readonly vtFeedback: { readonly attempted: number; readonly succeeded: number; readonly threw: number;
      readonly lastError: string | null; readonly firstSuccessFrame: number | null } } | null {
    const generation = this.lease?.generation ?? null;
    if (generation === null || this.worldSdf === null) return null;
    return {
      generation,
      worldSdf: this.worldSdf,
      surfaceCache: this.surfaceCache,
      materials: this.materialsOwner,
      screenProbes: this.screenProbes,
      resetDiagnosticState: () => this.resetDiagnosticState(),
      vtFeedback: { ...this.vtFeedbackStats }
    };
  }

  get cost() {
    const generation = this.lease?.generation ?? null;
    return Object.freeze({
      profile: this.settings.profile,
      worldReady:
        this.worldSdf !== null &&
        this.worldSdf.ready &&
        this.surfaceCache !== null &&
        this.surfaceCache.ready &&
        this.materialsOwner !== null &&
        generation !== null &&
        !this.worldSdf.currentInstanceOverflow,
      capacityFailure:
        this.worldSdf !== null && this.worldSdf.currentInstanceOverflow
          ? "instance-limit-overflow"
          : null,
      views: this.views.size,
      screens: this.screenProbes?.viewCount ?? 0,
      worldBytes:
        (generation?.query.byteLength ?? 0) +
        (this.materialsOwner?.byteLength ?? 0) +
        (this.worldSdf?.byteLength ?? 0),
      screenBytes: this.screenProbes?.byteLength ?? 0,
      buildBacklog: this.worldSdf?.diagnostics.backlog ?? null,
      leaseGeneration: generation?.serial ?? 0,
      leaseDomain: generation?.domain ?? null,
      worldEpoch: this.changeSources.sunEpoch,
      worldUpdates: this.surfaceCache?.diagnostics.steps ?? 0,
      epochCycles: 0,
      probesPerUpdate: this.screenProbes?.ready ? this.screenProbes.probeCount : 0,
      viewSnapshot: false,
      viewSerial: -1,
      changeCounters: this.lastChangeCounters,
      worldSdf: this.worldSdf?.diagnostics ?? null,
      surfaceCache: this.surfaceCache?.diagnostics ?? null,
      dynamicClassifier: Object.freeze({
        dynamicCount: this.dynamicClassifier.dynamicCount,
        promotions: this.dynamicClassifier.promotions,
        demotions: this.dynamicClassifier.demotions,
        dirtyBoxMerges: this.dynamicClassifier.dirtyBoxMerges,
      }),
      lightGrid: this.lightGrid === null ? null : Object.freeze({
        lightCount: this.lightGrid.lightCount,
        globalCount: this.lightGrid.globalCount,
        globalTailCount: this.lightGrid.globalTailCount,
        tailPoolWords: this.lightGrid.tailPoolWords,
        pageOverflows: this.lightGrid.pageOverflows,
        globalOverflows: this.lightGrid.globalOverflows,
        displacedImportance: this.lightGrid.displacedImportance,
        compensatedImportance: this.lightGrid.compensatedImportance,
        rebuilds: this.lightGrid.rebuilds,
      }),
    });
  }

  private ordinalOmmBuffer: GPUBuffer | null = null;
  private ordinalOmmSource: ReadonlyMap<number, SparseOpacityMicromapN3> | null = null;
  private ordinalOmmSerial = -1;

  /**
   * Returns same-generation Native coverage materials for Core8 alpha continuation consumers
   * (Glass, Caustics, Fog). Never returns stale materials across publication switches or owner
   * identity changes, and never depends on World SDF / Surface Cache warmup.
   */
  resolveActiveCoverageMaterials(command: GPUCommandContext): ActiveCoverageMaterials | null {
    if (this.stopped) {
      return null;
    }
    const materials = this.materialsOwner;
    if (
      materials === null ||
      !materials.hasCoverage ||
      !materials.lease.valid ||
      !materials.lease.isCurrent(command) ||
      this.materialsIdentity !== this.latestMaterialsIdentity ||
      this.materialsRevision !== this.latestMaterialsRevision
    ) {
      return null;
    }
    const virtualTextures = this.graphics.texture_residency.virtualTextures;
    if (materials.coverageVirtual && (this.releaseQueryDemand === null || virtualTextures === null)) {
      return null;
    }
    return {
      materials,
      revision: this.materialsRevision,
      identity: this.materialsIdentity,
      acquireVtQueryFeedback: (frameCommand: GPUCommandContext): GPUBuffer | undefined => {
        if (!materials.coverageVirtual || virtualTextures === null) {
          return undefined;
        }
        try {
          return virtualTextures.beginQueryFeedback(frameCommand);
        } catch {
          return undefined;
        }
      }
    };
  }

  /** Exposes the active `Merged-CWBVH-8` scene query to Card H2 shadow consumers (`SunShadowPass`, `MegaLights`, `SharedShadowVolume`). */
  get activeShadowQuery(): import("./GiSceneQuery.js").GiSceneQuery | null {
    const q = this.lease?.generation?.query ?? null;
    return q !== null && q.shadowInlineReady ? q : null;
  }

  /**
   * Synchronizes per-instance N=3 SW-OMM & transparent shadow optics onto the active `GiSceneQuery`.
   * Remaps `GpuScene` physical instance slots (`swOmmBySlot`) into compacted `GiSceneLease` ordinal
   * space (`0..source.count - 1`) so multi-scene / multi-asset MASK material sharing never collides.
   */
  syncShadowResources(options: {
    readonly swOmmBySlot?: ReadonlyMap<number, SparseOpacityMicromapN3> | null;
    readonly fallbackOmmWords?: GPUBuffer | null;
    readonly optics?: GPUBuffer | null;
    readonly hasTransparentCasters?: boolean;
  }): void {
    const generation = this.lease?.generation ?? null;
    const query = generation?.query ?? null;
    if (query === null || !query.shadowInlineReady) {
      return;
    }
    const swOmmBySlot = options.swOmmBySlot ?? null;
    if (swOmmBySlot !== null && swOmmBySlot.size > 0) {
      if (this.ordinalOmmSource !== swOmmBySlot || this.ordinalOmmSerial !== generation!.serial) {
        const prev = this.ordinalOmmBuffer;
        this.ordinalOmmBuffer = null;
        this.ordinalOmmSource = swOmmBySlot;
        this.ordinalOmmSerial = generation!.serial;
        if (prev !== null) {
          this.retireAfterNextSubmit(() => {
            prev.destroy();
          });
        }
        const ordinalOmms = new Map<number, SparseOpacityMicromapN3>();
        const physSlots = generation!.source.physicalSlots;
        const geomKeys = generation!.source.geometryKeys;
        for (let ord = 0; ord < physSlots.length; ord++) {
          const omm = swOmmBySlot.get(physSlots[ord]!);
          if (omm === undefined || omm.packedWords.length === 0) continue;
          const binding = omm.binding;
          if (binding !== undefined && ord * 3 + 2 < geomKeys.length) {
            const keySlot = geomKeys[ord * 3]!;
            const keyGen = geomKeys[ord * 3 + 1]!;
            const keyGeom = geomKeys[ord * 3 + 2]!;
            if (
              (binding.productTableSlot !== undefined && binding.productTableSlot !== keySlot) ||
              (binding.productGeneration !== undefined && binding.productGeneration !== keyGen) ||
              (binding.geometryIndex !== undefined && binding.geometryIndex !== keyGeom)
            ) {
              continue;
            }
          }
          ordinalOmms.set(ord, omm);
        }
        const packed = packInstanceSwOmmTable(ordinalOmms);
        if (packed !== null) {
          const buf = this.graphics.device.createBuffer({
            label: "GiRenderer/SW-OMM N=3 ordinal table",
            size: Math.max(16, packed.byteLength),
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
            mappedAtCreation: true,
          });
          new Uint32Array(buf.getMappedRange()).set(packed);
          buf.unmap();
          this.ordinalOmmBuffer = buf;
        }
      }
    } else if (this.ordinalOmmBuffer !== null) {
      const prev = this.ordinalOmmBuffer;
      this.ordinalOmmBuffer = null;
      this.ordinalOmmSource = null;
      this.ordinalOmmSerial = -1;
      this.retireAfterNextSubmit(() => {
        prev.destroy();
      });
    }
    query.setShadowResources({
      ommWords: this.ordinalOmmBuffer ?? options.fallbackOmmWords ?? null,
      optics: options.optics ?? null,
      hasTransparentCasters: options.hasTransparentCasters === true,
    });
  }

  /** Resolves once View and world resources are released after `fence`. */
  async releaseWorld(fence: Promise<void>): Promise<void> {
    this.retire(fence);
    await fence.catch(() => undefined);
    await this.retirement;
  }

  retire(fence: Promise<void>): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const view of [...this.views.keys()]) this.retireView(view);
    const lease = this.lease, materials = this.materialsOwner, materialLease = this.materialLease, worldSdf = this.worldSdf,
      surfaceCache = this.surfaceCache,
      screenProbes = this.screenProbes, lightGrid = this.lightGrid,
      ordinalOmm = this.ordinalOmmBuffer;
    this.lease = null;
    this.materialsOwner = null;
    this.materialLease = null;
    this.worldSdf = null;
    this.surfaceCache = null;
    this.screenProbes = null;
    this.lightGrid = null;
    this.ordinalOmmBuffer = null;
    this.ordinalOmmSource = null;
    this.ordinalOmmSerial = -1;
    const releaseQueryDemand = this.releaseQueryDemand;
    this.releaseQueryDemand = null;
    // Owners replaced but not yet released go with the owner, after the same fence.
    const replaced = this.retireAfterSubmit.splice(0);
    this.primaryView = null;
    this.primaryCommand = null;
    const destroy = async () => {
      for (const release of replaced) {
        await release();
      }
      releaseQueryDemand?.();
      await lease?.retire();
      await materials?.retire();
      materialLease?.release();
      await screenProbes?.retire();
      await worldSdf?.retire();
      await surfaceCache?.retire();
      lightGrid?.destroy();
      ordinalOmm?.destroy();
      this.neutralSh0.destroy();
      this.neutralSh1.destroy();
      this.neutralMeta.destroy();
      this.neutralOctFiltered.destroy();
      this.neutralProbeGeometry.destroy();
      for (const handle of this.handles) this.graphics.resource_accounting.destroyed(handle);
    };
    this.retirement = fence.then(destroy, destroy).then(() => undefined, () => undefined);
  }
}

const MATERIAL_ENTRIES = 98304;
const MATERIAL_BYTES = 10 * 1024 * 1024;
