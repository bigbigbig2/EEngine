import {GiRasterFieldSupport,type GiRasterFieldSupportResources} from "./GiRasterFieldSupport.js";
import type {GiBroadUncertainRiskResources} from "./GiBroadUncertainRisk.js";
import type {SecondaryTransport,SecondaryTransportInput} from "./SecondaryTransport.js";
import {acquireResourceQuoteGroup} from "./SecondaryTransportContract.js";
import {giSourceExactReceiptCaptureEnabled,type GiSourceExactDomain} from "./GiSourceExactFallback.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { activeGeometryBankCount } from "../../gpu/GeometryProductBytePool.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUViewContext } from "../ViewContext.js";
import type { ActiveCoverageMaterials, WorldSceneQuery, WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { GlobalIlluminationSettings } from "./GlobalIlluminationSettings.js";
import { GiChangeSources, type GiChangeCounters } from "./GiChangeSources.js";
import { GI_DYNAMIC_MASK_WORDS, GI_DIRTY_BOX_KIND_LOCAL_LIGHT, GI_DIRTY_EVENT_LOCAL_LIGHT, GiDynamicClassifier, type GiDirtyBox } from "./GiDynamicClassifier.js";
import { GiLightGrid } from "./GiLightGrid.js";
import {GiSceneSurfaceDemand,giDynamicSurfaceMembership,type GiSceneSurfaceDemandResources} from "./GiSceneSurfaceDemand.js";
import {GiWorldCardGrid,type GiWorldCardGridResources} from "./GiWorldCardGrid.js";
import {
  GI_LEASE_MAX_BYTES_PERFORMANCE,
  GI_LEASE_MAX_BYTES_QUALITY,
  estimateProductsFitGiInlineCache,
  type GiSceneGeneration
} from "./GiSceneLease.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import { GiSceneQuery } from "./GiSceneQuery.js";
import { GiScreenProbes, type GiReceiverCurrentResources } from "./GiScreenProbes.js";
import { GiSurfaceCache, type GiSunVsmInputs, type GiWorldTraceMode, type GiCurrentLightingFieldResources } from "./GiSurfaceCache.js";
import { GiWorldSdf } from "./GiWorldSdf.js";
import {
  GI_SCREEN_PROBE_GEOMETRY_BYTES,
  giScreenProbeGrid,
  giScreenProbeOctSize
} from "../../shaders/gi/gi_screen_probe.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";

export type { ActiveCoverageMaterials };

export type GiBroadRiskResources=GiBroadUncertainRiskResources;

export interface GiRendererFrameInput {
  readonly command: GPUCommandContext;
  readonly view: GPUViewContext;
  readonly runtime: GpuRenderWorldRuntime;
  readonly products: readonly VirtualGeometryResidency[];
  /** Same-frame frozen WorldSceneQuery publication snapshot owned at world scope (decoupled from GI). */
  readonly worldQuery: WorldSceneQuerySnapshot | null;
  /** Only the actual froxel fog product may own a World SDF; GI/Reflection/Glass never require it. */
  readonly fogSpatialFieldRequested?:boolean;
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
  readonly receiverCurrent?: GiReceiverCurrentResources;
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
  /** World sparse SDF composition owner (two-level ring: fine 0.1 m, coarse 0.5 m). Created lazily. */
  private worldSdf: GiWorldSdf | null = null;
  private worldSdfPending: Promise<void> | null = null;
  private worldSdfRequested=false;
  private worldSdfFailure:string|null=null;
  /** World surface radiance cache owner. Created lazily; `encode()` steps it on primary-View serials
   * (static stationary steps may be skipped, see `GiSurfaceCache.canSkipStaticStep`). */
  private surfaceCache: GiSurfaceCache | null = null;
  private surfaceCachePending: Promise<void> | null = null;
  private sceneSurfaceDemand:GiSceneSurfaceDemand|null=null;
  private worldCardGrid:GiWorldCardGrid|null=null;
  private worldCardPending:{bankCount:number;promise:Promise<void>}|null=null;
  private worldCardFailureBank=-1;
  private sceneSurfaceDemandPending:{bankCount:number;promise:Promise<void>}|null=null;
  private sceneSurfaceDemandGeneration=-1;
  private sceneSurfaceDemandRevision=0;
  private sceneSurfaceDemandGeometryRevision=0;
  private broadRiskPublicationReason="not-requested";
  private broadRiskPublication:GiBroadRiskResources|null=null;
  private rasterFieldOwner:GiRasterFieldSupport|null=null;
  private rasterFieldPublication:GiRasterFieldSupportResources|null=null;
  currentBroadUncertainRisk(command:GPUCommandContext):GiBroadRiskResources|null{return this.broadRiskPublication?.commandId===command.id?this.broadRiskPublication:null;}
  currentFogSpatialField(command:GPUCommandContext):GiWorldSdf|null {
    return this.worldSdf?.qualifiedTraceReady(command)===true?this.worldSdf:null;
  }
  /** Existing capture-only read access; no per-frame metric/schema or GPU work. */
  get broadProductionReceipt(){return {reason:this.broadRiskPublicationReason,riskCommand:this.broadRiskPublication?.commandId??null,
    riskLease:this.broadRiskPublication?.lease??null,packetBytes:this.broadRiskPublication?.size??0,world:this.worldSdf?.broadQualificationReceipt??null,optionalFogSpatialFailure:this.worldSdfFailure};}
  lastSceneSurfaceDemand:Readonly<{commandId:number;publication:GiSceneSurfaceDemandResources}>|null=null;
  private screenProbes: GiScreenProbes | null = null;
  private screenProbesPending: Promise<void> | null = null;
  private lightGrid: GiLightGrid | null = null;
  private dynamicClassifier:GiDynamicClassifier|null=null;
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
  private lastSceneFieldSunTanRadius:number|undefined;

  constructor(
    private readonly graphics: GraphicsContext,
    readonly deviceEpoch: number,
    private settings: GlobalIlluminationSettings,
    private readonly worldQuery: () => WorldSceneQuery | null = () => null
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
    readonly gbufRt0?: GPUTexture;
    readonly gbufRt1?: GPUTexture;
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
    // Logical GI resource order: World SDF + Scene Query -> Surface Cache -> Screen Probes.
    // PSO jobs are intentionally enqueued in the same tick: these resource edges are not compile awaits.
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
    const wq = input.worldQuery;
    const cwbvhAllowed = resolvedWorldMode === "cwbvh8";
    const cwbvhReadyNow = cwbvhAllowed && wq?.inlineReady === true;
    const worldStreaming=!cwbvhReadyNow;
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
    const generationReady = wq !== null && wq.ready && wq.generation !== null;
    const activeUseCwbvh8 = worldModeKnown && cwbvhAllowed && wq?.inlineReady === true;
    const worldReady =
      this.surfaceCache !== null &&
      worldModeKnown &&
      // A selected exact product is not a legacy SDF startup fallback.
      // Remain pending until its current-world query is actually ready.
      activeUseCwbvh8 &&
      generationReady &&
      this.surfaceCache.isReadyFor(physical, activeUseCwbvh8, wantSunVsm) &&
      wq.fullMaterials !== null;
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
    let receiverCurrent: GiReceiverCurrentResources | undefined;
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
        if(this.surfaceCache!==null)receiverCurrent={...output.receiverCurrent,camera:input.view.camera.buffer,cache:this.surfaceCache.lookupResources};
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
      receiverCurrent,
      serial: input.frameIndex,
      sampleFrameIndex,
      primary,
      resetHistory: input.resetHistory,
      lightingResponse: response,
      input
    });
  }

  private giSurfaceCacheJobIds: readonly number[] = [];

  /** Resolves the GI world-trace path (`cwbvh8` vs `sdf` vs `deferred`) strictly from device capability and
   * exact `GiSceneQuery` capacity facts — never compiling unreachable split/SDF twins. */
  private resolveWorldMode(input: GiRendererFrameInput): GiWorldTraceMode {
    const device = this.graphics.device;
    const canInlineCwbvh8 =
      (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 15 &&
      !captureAmortizationOff("revert.m3-gi-cwbvh8");
    if (!canInlineCwbvh8) {
      return "deferred";
    }
    const maxQueryBytes =
      this.settings.profile === "quality"
        ? GI_LEASE_MAX_BYTES_QUALITY
        : GI_LEASE_MAX_BYTES_PERFORMANCE;
    const predicted =
      input.worldQuery?.owner.predictedInlineCache ??
      this.worldQuery()?.predictedInlineCache ??
      estimateProductsFitGiInlineCache(device, input.products, maxQueryBytes);
    if (predicted === true) return "cwbvh8";
    if (predicted === false) return "deferred";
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
    const worldMode = this.resolveWorldMode(input);
    const initialSunVsm =
      (input.sunShadowEnabled ?? (initialPhysical && input.sunDirection[1] > -0.01)) &&
      !captureAmortizationOff("revert.gi-cache-vsm");
    this.worldSdfRequested=input.fogSpatialFieldRequested===true||this.oracleEncodeHook!==null;
    if(!this.worldSdfRequested)this.worldSdfFailure=null;
    if(!this.worldSdfRequested&&this.worldSdf){const old=this.worldSdf;this.worldSdf=null;this.retireAfterNextSubmit(()=>old.retire());}
    if(this.worldSdfRequested&&this.worldSdf===null&&this.worldSdfPending===null&&!this.worldSdfFailure){
      const stage = queue.trackStage(
        { caller: "GiRenderer.prepareOwners", phase: "gi-world" },
        () => GiWorldSdf.create(device, accounting)
      );
      this.worldSdfPending = stage.result.then((owner) => {
        if (this.stopped||!this.worldSdfRequested) { void owner.retire(); return; }
        this.worldSdf = owner;
      }, (error) => { this.worldSdfFailure=String(error); }).finally(() => { this.worldSdfPending = null; });
    }
    if (this.surfaceCache === null && this.surfaceCachePending === null) {
      // Current actual transparent scene demand, not a per-view/fullscreen
      // estimate. No caustic row bank for scenes without optical sources.
      const causticQuote=(input.runtime.transparentInstanceCount>0)?acquireResourceQuoteGroup(this.graphics.vram_governor,{items:[{ownerKey:"gi-current-world-caustic-field",bytes:GiSurfaceCache.worldCausticAdditionalBytes}]}):null;
      const causticReservation=causticQuote?.evaluation.status==="ready"?causticQuote.reservation:null;
      const stage = queue.trackStage(
        { caller: "GiRenderer.prepareOwners", phase: "gi-world" },
        () => GiSurfaceCache.create(device, accounting, initialPhysical, { worldMode, sunVsm: initialSunVsm,worldCausticField:causticReservation!==null,sourceCount:input.runtime.instanceCount })
      );
      if (stage.jobIds.length > 0) this.giSurfaceCacheJobIds = stage.jobIds;
      this.surfaceCachePending = stage.result.then((owner) => {
        if(owner.hasWorldCausticField)causticReservation?.commitSync("gi-current-world-caustic-field",GiSurfaceCache.worldCausticAdditionalBytes);
        if (this.stopped) { void owner.retire(); return; }
        this.surfaceCache = owner;
      }, (error) => { this.failure = error; }).finally(() => { causticReservation?.releaseAll();this.surfaceCachePending = null; });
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
              receiverBudget:()=>{
                const governor=this.graphics.vram_governor;
                if(!governor||governor.budgetBytes===null||governor.softWatermarkBytes===null)return null;
                return {ceiling:Math.min(governor.budgetBytes,governor.softWatermarkBytes),
                  currentBytes:this.graphics.resource_accounting.totalBytes,underPressure:governor.underPressure};
              },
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
          { caller: "GiRenderer.prepareOwners", phase: "gi-world" },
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
    readonly gbufRt0?: GPUTexture;
    readonly gbufRt1?: GPUTexture;
    readonly gbufRt2?: GPUTexture;
    readonly gbufFrameIndex?: number;
    readonly previousReceiverIdentity?:{readonly texture:GPUTexture;readonly revisions:GPUBuffer;readonly currBase:number;readonly prevBase:number};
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
    readonly sourceExactTransport?: SecondaryTransport;
    /** Actual graph demand for ordinary reflective/solid optical consumers. */
    readonly sourceVisibilityEnabled?:boolean;
    readonly tanSunAngularRadius?:number;
    readonly sourceFog?:SecondaryTransportInput["fog"];
    readonly causticProduct?:import("../lighting/RefractiveCausticsPass.js").CausticWorldPhotonProduct|null;
    readonly sourceEnvironment?:Pick<SecondaryTransportInput,"physical"|"authoredEnvironment"|"environmentSource"|"directEnvironment">;
    readonly sourceMediumBounds?:SecondaryTransportInput["mediumBounds"];
  }): boolean {
    void resources;
    const command = frame.command;
    const input = frame.input;
    const wq = input.worldQuery;
    // World CPU state before this frame: restored when the command aborts, so change-source
    // counters only count frames that reached the queue.
    const rollback = { encodedSerial: this.encodedSerial, lastSceneRevision: this.lastSceneRevision, lastWeatherStateKey: this.lastWeatherStateKey,lastSceneFieldSunTanRadius:this.lastSceneFieldSunTanRadius, sceneSurfaceDemandGeneration:this.sceneSurfaceDemandGeneration,sceneSurfaceDemandRevision:this.sceneSurfaceDemandRevision,sceneSurfaceDemandGeometryRevision:this.sceneSurfaceDemandGeometryRevision,changeSources: this.changeSources.save() };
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
        this.sceneSurfaceDemandGeneration=rollback.sceneSurfaceDemandGeneration;this.sceneSurfaceDemandRevision=rollback.sceneSurfaceDemandRevision;this.sceneSurfaceDemandGeometryRevision=rollback.sceneSurfaceDemandGeometryRevision;
        this.lastWeatherStateKey = rollback.lastWeatherStateKey;this.lastSceneFieldSunTanRadius=rollback.lastSceneFieldSunTanRadius;
        this.changeSources.restore(rollback.changeSources);
      },
      failed: () => {}
    });
    if (wq === null || this.stopped) return false;
    const deferredWorld:{task:{domain:GiSourceExactDomain;complete:(admitted:boolean)=>void}|null}={task:null};
    // This is only a coarse capability/admission hint. It must never choose the
    // ordinary lighting model or enqueue opaque rays solely because another
    // scene object is transparent; actual source tags and optical boundary
    // hits alone enter the existing per-ray compact exact service.
    const sourceExactMayBeRequired=resources.sourceExactTransport!==undefined;
    // A generic opaque scene also has real current-source misses and medium
    // residuals. The very same compact source owner can serve these actual
    // requests; no scene-wide optical profile controls ordinary routing.
    const sourceExact=sourceExactMayBeRequired
      ? (domain:GiSourceExactDomain):boolean=>{
        const owner=resources.sourceExactTransport,active=wq.fullMaterials,materials=active?.materials,query=wq.query;
        if(!owner||!materials||!query||!materials.secondaryExact)return false;
        const feedback=materials.virtual||materials.secondaryVirtual?active!.acquireVtQueryFeedback(command):undefined;
        if((materials.virtual||materials.secondaryVirtual)&&!feedback)return false;
        const m=input.view.camera.camera.worldMatrix;
        const context={worldQuery:wq,query,materials,lights:input.lights,lightGrid:this.lightGrid?.resources??null,lightingField:(this.currentLightingFieldResources(command)),...(resources.sourceEnvironment??{physical:input.physical,authoredEnvironment:input.authoredEnvironment}),visibilityEnabled:resources.sourceVisibilityEnabled!==false,feedback,frameIndex:input.frameIndex,referenceCamera:[m[12]!,m[13]!,m[14]!] as [number,number,number],fog:resources.sourceFog,mediumEnabled:resources.sourceFog?.enabled===true,mediumBounds:resources.sourceMediumBounds};
        const current={...domain,hasOpticalBoundary:input.runtime.transparentInstanceCount>0};
        if(domain.domain==="screen"&&deferredWorld.task){
          const pending=deferredWorld.task;deferredWorld.task=null;
          const admitted=owner.encodeGiSourceExactBatch(command,[{...pending.domain,hasOpticalBoundary:input.runtime.transparentInstanceCount>0},current],{...context,completeWorld:pending.complete});
          // Actual same-command world current irradiance is published before
          // the screen pass consumes any world radiance result.
          return admitted[1]===true;
        }
        return owner.encodeGiSourceExact(command,current,context);
      }:undefined;
    const sourceCurrentEncoded=(domain:"world"|"screen")=>{
      const owner=resources.sourceExactTransport,p=owner?.sourceExactPrimaryReadiness?.get(domain),t=owner?.sourceExactTaskReceipts?.get(domain);
      return Boolean(p?.commandId===command.id&&p.profileReady&&t?.commandId===command.id&&t.cpuEncodedCount>0&&t.gpuWorkState==="gpu-indirect-unread");
    };
    const flushDeferredWorld=()=>{const d=deferredWorld.task;if(d){deferredWorld.task=null;d.complete(sourceExact?.(d.domain)===true);}};
    // A screen proposal can use the previous valid directional guiding mask;
    // it never reads world outgoing radiance. Its actual direction and
    // proposal metadata are recorded by the existing ray sampler. Formal
    // capture/oracle paths retain the original independent ordering.
    const deferWorldSource=sourceExactMayBeRequired&&sourceExact&&frame.computeReady&&resources.nearest!==undefined&&this.screenProbes!==null&&
      this.oracleProbeOverride===null&&this.oracleEncodeHook===null&&!giSourceExactReceiptCaptureEnabled()&&
      resources.sourceExactTransport?.explicitQualificationReadbackCommandId!==command.id
      ?(domain:GiSourceExactDomain,complete:(admitted:boolean)=>void):boolean=>{
        if(deferredWorld.task!==null)return false;
        deferredWorld.task={domain,complete};return true;
      }:undefined;
    if(!sourceExact)resources.sourceExactTransport?.releaseGiSourceExact();
    let flushStepProbeHistoryForScreen = false;
    let envSkyChanged = false;
    if (frame.primary && this.encodedSerial !== frame.serial) {
      this.surfaceCache?.beginTransportFrame();
      this.encodedSerial = frame.serial;
      const view = this.views.get(input.view);
      // G3a: read GpuScene's bounded CPU change log for dynamic-mask & dirty-box classification;
      // WorldSceneQuery already advanced the shared lease, transforms, and TLAS before FrameGraph passes.
      const observed=wq.owner.currentDynamicSupport(command);
      const classifier=observed.classifier;
      this.dynamicClassifier=classifier;
      // If GI was disabled while another geometry consumer advanced the
      // shared journal, the old GI products cannot silently inherit it.
      const skipped=this.lastSceneRevision>=0&&this.lastSceneRevision!==observed.previousRevision;
      const g3aStep=skipped?{...observed.step,requiresFullClear:true,maskDirty:true,recentMaskDirty:true}:observed.step;
      this.lastSceneRevision=observed.revision;

      const generation = wq.ready ? wq.generation : null;
      if (generation !== null) {
        const effectiveContentRevision = generation.source.isCurrent(command)
          ? Math.max(generation.source.currentContentRevision, observed.revision)
          : generation.source.currentContentRevision;
        const activeMaterials = wq.fullMaterials;
        const events = this.changeSources.observe({
          sunDirection: input.sunDirection,
          sunIrradiance: input.sunIrradiance,
          environmentEpoch: input.environmentEpoch,
          physical: input.physical !== null,
          lightEpoch: input.lightEpoch,
          materialIdentity: activeMaterials?.identity ?? wq.epochs.opticsIdentity,
          materialRevision: activeMaterials?.contentRevision ?? wq.epochs.opticsRevision,
          contentRevision: effectiveContentRevision,
          leaseSerial: generation.serial,
          localGeometryOnly: !g3aStep.requiresFullClear && g3aStep.needsInPlaceRefresh
        });
        this.lastChangeCounters = this.changeSources.counters;

        const refCam = view?.camera ?? [0, 0, 0];
        const worldSdf = this.worldSdf;
        const surfaceCache = this.surfaceCache;
        const materials = activeMaterials?.materials ?? null;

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
          if (classifier.dynamicCount > 0 || classifier.recentTransformCount > 0) {
            const physDyn = classifier.dynamicMask;
            const physRecent = classifier.recentTransformMask;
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
        // Scene-surface coverage is a real immutable static source product.
        // Animated ordinals do not invalidate all stable surfaces each frame.
        const staticDelta=generation.source.deltaFor(command);
        const staticChanged=staticDelta!==null&&(staticDelta.ordinals===null||
          staticDelta.ordinals.some(o=>((this.packedDynamicMask[o>>>5]??0)&(1<<(o&31)))===0));
        const surfaceGeometryChanged=this.sceneSurfaceDemandGeneration!==generation.serial||g3aStep.requiresFullClear||staticChanged||events.materials;
        if(surfaceGeometryChanged)this.sceneSurfaceDemandGeometryRevision++;
        if(surfaceGeometryChanged||g3aStep.maskDirty||g3aStep.recentMaskDirty){
          this.sceneSurfaceDemandGeneration=generation.serial;
          this.sceneSurfaceDemandRevision++;
        }
        if (!events.clear && g3aStep.sdfDirtyBoxes.length > 0) {
          worldSdf?.invalidateBoxes(g3aStep.sdfDirtyBoxes);
        }

        const lightSync = this.lightGrid?.sync(input.lights,refCam,materials?.lease.sources) ?? {
          changed: false,
          fullReset: false,
          hadStep: false,
          dirtyBoxes: [],
        };
        // Local optical support is now classified at the actual receiver/source
        // in the shared dirty product. Camera-frustum and room-scale motion heuristics
        // no longer trigger a whole-view history reset for bounded changes.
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
        } else if (lightSync.fullReset || fastSmoothSunSweep) {
          // Only genuinely unbounded light support or a global sun event can require
          // global response. Bounded light and geometry edits use current dirty receipts.
          this.probeResponseUntil = Math.max(this.probeResponseUntil, input.frameIndex + 16);
        }

        const radiusChanged=this.lastSceneFieldSunTanRadius!==resources.tanSunAngularRadius;
        this.lastSceneFieldSunTanRadius=resources.tanSunAngularRadius;
        // The world query owns the sole real TLAS support packet. Sun
        // may already have prepared it; reuse exactly that current lease.
        const risk=wq.owner.prepareCurrentRisk(command);
        this.broadRiskPublication=risk;
        // The same current deferred source qualification is shared by both
        // screen transports, with one material table and one current lease.
        this.rasterFieldPublication=null;
        const rasterMaterials=wq.fullMaterials?.materials;
        const wind=wq.query?.hasWindGeometry===true?wq.windQualification?.activeMaxDisplacement:0;
        if(risk&&rasterMaterials&&resources.gbufRt0&&resources.gbufRt1&&resources.gbufRt2&&resources.gbufFrameIndex!==undefined&&wind!==undefined&&resources.sourceVisibilityEnabled!==false){
          const count=rasterMaterials.lease.publication.materialSlotCount;
          if(count>0&&(count+8)*4<=this.graphics.device.limits.maxStorageBufferBindingSize){
            if(!this.rasterFieldOwner?.valid||this.rasterFieldOwner.capacity<count){const old=this.rasterFieldOwner;this.rasterFieldOwner=new GiRasterFieldSupport(this.graphics,count);if(old)this.retireAfterNextSubmit(()=>old.retire());}
            this.rasterFieldPublication=this.rasterFieldOwner.publish(command,rasterMaterials,risk.lease,resources.gbufFrameIndex,wind,(input.lights.source?.elements.length??0)>0,resources.sourceEnvironment?.directEnvironment??(input.physical!=null));
          }
        }
        this.broadRiskPublicationReason=wq.owner.currentRiskReason;
        command.onAborted.addOne(()=>{if(this.broadRiskPublication?.commandId===command.id)this.broadRiskPublication=null;});
        const needWorldSdf=resources.needWorldSdf===true||this.oracleEncodeHook!==null;
        const worldSdfComposeOptions = {
          localGeometryOnly: !events.clear && !g3aStep.requiresFullClear && g3aStep.needsInPlaceRefresh,
          coarseAndFarOnly:false
        };
        if (surfaceCache !== null && materials !== null) {
          generation.query.ensureTopLevelBuilt(command);
          surfaceCache.prepareSourceCards(`${generation.serial}/${this.sceneSurfaceDemandRevision}`,this.graphics.gpu_scene.geometryTraversalRecords(input.runtime.instanceHandle),generation.query,geometry=>input.runtime.virtualGeometry?.certifiedRenderBounds?.(geometry),this.packedDynamicMask);
          const weatherKeyNow = resources.surfaceWeather?.stateKey ?? 0;
          const weatherChanged = weatherKeyNow !== this.lastWeatherStateKey;
          this.lastWeatherStateKey = weatherKeyNow;
          const discreteEnvOrSunEvent =
            !smoothPhysicalSunOnly &&
            (events.environment || events.sunDirection || events.sunIntensity);
          envSkyChanged =
            events.clear ||
            weatherChanged ||
            radiusChanged ||
            discreteEnvOrSunEvent;
          const hasDynamicInstances =
            classifier.dynamicCount > 0 ||
            classifier.recentTransformCount > 0 ||
            g3aStep.dirtyBoxes.length > 0 ||
            g3aStep.needsInPlaceRefresh;
          // Actual froxel fog/explicit oracle is the only SDF consumer.
          // Its maintenance and readiness cannot trigger or delay the source field.
          if(needWorldSdf&&worldSdf){
            worldSdf.compose(command,generation,input.products,refCam,view?.forward,undefined,hasDynamicInstances,worldSdfComposeOptions);
          }
          if (events.clear || weatherChanged || surfaceCache.takeDiagnosticClear()) {
            surfaceCache.invalidateFull(command);
          } else {
            // Camera/temporal resets rebuild the View reconstruction, not
            // the same physical world field. Actual environment changes
            // (including lightning via environmentEpoch), geometry and light
            // source events retain their current invalidation contracts.
            if (discreteEnvOrSunEvent || radiusChanged) {
              surfaceCache.invalidateEnvironment(command);
            } else if(events.sunDirection||events.sunIntensity) {
              surfaceCache.invalidateSourceIncident(command);
            }
            const geometryTransport = this.lightGrid?.occluderTransportSources(g3aStep.dirtyBoxes) ?? [];
            const globalLightSupport: GiDirtyBox[] = lightSync.changed && lightSync.fullReset
              ? [{ min:[-3e30,-3e30,-3e30],max:[3e30,3e30,3e30],
                   kind:GI_DIRTY_BOX_KIND_LOCAL_LIGHT,influenceRadius:0,eventMask:GI_DIRTY_EVENT_LOCAL_LIGHT }]
              : [];
            const combinedBoxes = [...g3aStep.dirtyBoxes, ...lightSync.dirtyBoxes, ...globalLightSupport];
            if (combinedBoxes.length > 0) {
              surfaceCache.setDirtyBoxes(combinedBoxes,geometryTransport);
            }
            if (lightSync.hadStep && !captureAmortizationOff("revert.gi-sharc-dual-window")) {
              // Separate direct/current source refresh from the screen-history decision;
              // this existing burst visits only eligible current dirty cells.
              surfaceCache.notifyDiscreteStep();
            }
          }
          const worldLightingResponse: 0 | 1 | 2 = input.frameIndex < this.responseUntil
            ? (this.responseUntil - input.frameIndex > LIGHTING_RESPONSE_FRAMES - LIGHTING_RESPONSE_FAST_FRAMES ? 1 : 2)
            : 0;
          const currentSurfaceSource=generation.query.instanceSource;
          const attachedDynamicPresent=currentSurfaceSource.geometryKeys!==undefined&&currentSurfaceSource.instanceFlags!==undefined&&
            giDynamicSurfaceMembership(currentSurfaceSource.geometryKeys,currentSurfaceSource.instanceFlags,currentSurfaceSource.count,this.packedDynamicMask).length>0;
          let grid:GiWorldCardGridResources|null=null;
          const bankCount=generation.query.residentBankCount;
          const currentRisk=this.currentBroadUncertainRisk(command);
          if(surfaceCache.hasCurrentLightingField){
            if(this.worldCardGrid?.bankCount===bankCount&&this.worldCardGrid.valid){
              grid=this.worldCardGrid.encode(command,generation.query,refCam,generation.serial,this.sceneSurfaceDemandGeometryRevision,this.packedDynamicMask,currentRisk);
            }else if(!this.worldCardPending&&this.worldCardFailureBank!==bankCount&&bankCount>=1&&bankCount<=4&&
              !this.graphics.vram_governor.underPressure&&this.graphics.vram_governor.transportAvailableBytes>GiWorldCardGrid.allocationBytes()){
              const promise=GiWorldCardGrid.create(this.graphics.device,this.graphics.resource_accounting,bankCount).then(owner=>{
                if(this.stopped){void owner?.retire();return;}
                if(owner){const old=this.worldCardGrid;this.worldCardGrid=owner;if(old)this.retireAfterSubmit.push(()=>old.retire());}
                else this.worldCardFailureBank=bankCount;
              }).catch(error=>{this.worldCardFailureBank=bankCount;console.error("GI actual world card geometry",error);})
                .finally(()=>{if(this.worldCardPending?.promise===promise)this.worldCardPending=null;});
              this.worldCardPending={bankCount,promise};
            }
          }
          const worldCards=grid&&currentRisk?{grid,risk:currentRisk,
            physical:resources.sourceEnvironment!==undefined?resources.sourceEnvironment.physical:input.physical,
            fog:resources.sourceFog??null,includeLocal:(input.lights.source?.elements.length??0)>0,
            includeSun:resources.sourceEnvironment?.directEnvironment??(input.physical!==null),singularActive:resources.causticProduct?.hasSingularSource===true}:null;
          const actualNewGrid=grid!==null&&(this.lastSceneSurfaceDemand?.publication.samples!==grid.surfaceSamples.samples||
            this.lastSceneSurfaceDemand.publication.staticRevision!==grid.surfaceSamples.staticRevision);
          const worldDynamic =
            attachedDynamicPresent || actualNewGrid ||
            input.resetHistory ||
            events.clear ||
            weatherChanged ||
            events.environment ||
            events.sunDirection ||
            events.sunIntensity ||
            radiusChanged ||
            lightSync.changed ||
            g3aStep.hasMacroOccluderMotion ||
            g3aStep.maskDirty ||
            g3aStep.recentMaskDirty ||
            this.oracleEncodeHook !== null;
          if (!surfaceCache.canSkipStaticStep(refCam, worldLightingResponse, worldDynamic, view?.forward)) {
            let feedback: GPUBuffer | undefined;
            if (materials.virtual && activeMaterials !== null) {
              this.vtFeedbackStats.attempted++;
              feedback = activeMaterials.acquireVtQueryFeedback(command);
              if (feedback !== undefined) {
                this.vtFeedbackStats.succeeded++;
                if (this.vtFeedbackStats.firstSuccessFrame === null) {
                  this.vtFeedbackStats.firstSuccessFrame = frame.serial;
                }
              }
            }
            // The geometry grid now owns ordinary static surface birth.
            // Only actual moving attachments retain their separate local
            // coordinate product; no old static area/stratum owner runs.
            let attached:GiSceneSurfaceDemandResources|null=null;
            if(surfaceCache.hasCurrentLightingField&&attachedDynamicPresent){
              const current=this.sceneSurfaceDemand;
              if(current?.bankCount===bankCount){
                attached=current.encode(command,generation.query,frame.sampleFrameIndex,this.packedDynamicMask,!this.graphics.vram_governor.underPressure&&this.graphics.vram_governor.transportAvailableBytes>GiSceneSurfaceDemand.dynamicAllocationBytes(current.capacity));
              }else if(this.sceneSurfaceDemandPending===null&&bankCount>=1&&bankCount<=4&&!this.graphics.vram_governor.underPressure&&
                  this.graphics.vram_governor.transportAvailableBytes>GiSceneSurfaceDemand.allocationBytes()){
                const promise=GiSceneSurfaceDemand.create(this.graphics.device,this.graphics.resource_accounting,bankCount).then(owner=>{
                  if(this.stopped){void owner?.retire();return;}
                  if(owner){const old=this.sceneSurfaceDemand;this.sceneSurfaceDemand=owner;if(old)this.retireAfterSubmit.push(()=>old.retire());}
                }).catch(()=>{}).finally(()=>{if(this.sceneSurfaceDemandPending?.promise===promise)this.sceneSurfaceDemandPending=null;});
                this.sceneSurfaceDemandPending={bankCount,promise};
              }
            }else if(this.sceneSurfaceDemand){const old=this.sceneSurfaceDemand;this.sceneSurfaceDemand=null;this.retireAfterSubmit.push(()=>old.retire());}
            const sceneSurface=grid?{...grid.surfaceSamples,grid,...(attached?.dynamicSamples?{dynamicSamples:attached.dynamicSamples,dynamicArgs:attached.dynamicArgs,dynamicCapacity:attached.dynamicCapacity}:{})}:attached;
            this.lastSceneSurfaceDemand=sceneSurface?{commandId:command.id,publication:sceneSurface}:null;
            surfaceCache.step(command, generation, {
              worldCards,
              query: generation.query,
              sourceOptics:wq.shadowOpticsBuffer,
              materials,
              referenceCamera: refCam,
              referenceForward: view?.forward,
              sunDirection: input.sunDirection,
              sunIrradiance: input.sunIrradiance,
              sunEpoch: this.changeSources.sunEpoch,
              physical: input.physical,
              authoredEnvironment: input.authoredEnvironment,
              frameIndex: frame.sampleFrameIndex,tanSunAngularRadius:resources.tanSunAngularRadius,
              causticProduct:resources.causticProduct??null,sourceFog:resources.sourceFog??null,sourceMediumPhysical:resources.sourceEnvironment!==undefined?resources.sourceEnvironment.physical:input.physical,broadUncertainRisk:this.currentBroadUncertainRisk(command)??undefined,
              opticalBroadphase:{active:input.runtime.transparentInstanceCount>0||(resources.sourceMediumBounds?.boundary?.candidateCount??0)>0,complete:resources.sourceMediumBounds?.boundary?.complete===true,boxes:resources.sourceMediumBounds?.boundary?.boxes??[]},sourceFogEnabled:resources.sourceFog?.enabled===true,sourceFogRevision:resources.sourceFog?.revision??0,sceneSurfaceDemand:sceneSurface,
              lightingResponse: worldLightingResponse,
              lightGrid: this.lightGrid?.resources,
              sunVsm: resources.sunVsm,
              surfaceWeather: resources.surfaceWeather ?? null,
              hasDynamicOccluders: hasDynamicInstances,
              hasActiveSceneMotion: g3aStep.hasMacroOccluderMotion || lightSync.changed,
              hasZeroLocalLights: (this.lightGrid?.lightCount ?? 0) === 0,
              preferCwbvh8: this.resolveWorldMode(input) !== "sdf",
              feedback, sourceExact,sourceCurrentEncoded,deferSourceExact:deferWorldSource,
              sourcePrimaryBudget:()=>{
                const governor=this.graphics.vram_governor;
                if(!governor||governor.budgetBytes===null||governor.softWatermarkBytes===null)return null;
                return {ceiling:Math.min(governor.budgetBytes,governor.softWatermarkBytes),currentBytes:this.graphics.resource_accounting.totalBytes,underPressure:governor.underPressure};
              }
            });
          } else {
            // canSkipStaticStep has proved the current source/lighting state
            // remains supported. Re-publish the same field under this command
            // without an update dispatch or additional rays.
            surfaceCache.publishCurrentLightingField(command,generation.serial,{
              referenceCamera:refCam,sunDirection:input.sunDirection,sunIrradiance:input.sunIrradiance,
              sunEpoch:this.changeSources.sunEpoch,frameIndex:frame.sampleFrameIndex,tanSunAngularRadius:resources.tanSunAngularRadius,
              sourceFogEnabled:resources.sourceFog?.enabled===true,sourceFogRevision:resources.sourceFog?.revision??0,
              hasActiveSceneMotion:false,hasDynamicOccluders:hasDynamicInstances,causticProduct:resources.causticProduct??null
            });
            if(resources.causticProduct?.hasSingularSource){
              const governor=this.graphics.vram_governor;
              const budget=governor&&governor.budgetBytes!==null&&governor.softWatermarkBytes!==null?{
                ceiling:Math.min(governor.budgetBytes,governor.softWatermarkBytes),currentBytes:this.graphics.resource_accounting.totalBytes,underPressure:governor.underPressure}:null;
              surfaceCache.publishWorldCausticProduct(command,generation.serial,resources.causticProduct,budget);
            }
            const governor=this.graphics.vram_governor;
            const budget=governor&&governor.budgetBytes!==null&&governor.softWatermarkBytes!==null?{
              ceiling:Math.min(governor.budgetBytes,governor.softWatermarkBytes),currentBytes:this.graphics.resource_accounting.totalBytes,underPressure:governor.underPressure}:null;
            surfaceCache.publishWorldCardAddresses(command,worldCards,budget);
          }
        } else {
          const hasDynamicInstances =
            classifier.dynamicCount > 0 ||
            classifier.recentTransformCount > 0 ||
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
      const screenEncoded=this.screenProbes.encode(command, {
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
        gbufRt0:resources.gbufRt0,gbufRt1:resources.gbufRt1,gbufRt2: resources.gbufRt2,
        sourceRasterSupport:this.rasterFieldPublication?.commandId===command.id?this.rasterFieldPublication:null,
        gbufFrameIndex: resources.gbufFrameIndex,
        previousReceiverIdentity:resources.previousReceiverIdentity,
        surfaceCache: this.surfaceCache,
        query: wq.inlineQuery ?? wq.query ?? null,
        lightGrid: this.lightGrid?.resources ?? null,
        physical: input.physical,
        authoredEnvironment: input.authoredEnvironment,
        preExposureBuffer: resources.preExposureBuffer,
        prevPreExposureBuffer: resources.prevPreExposureBuffer,
        wind: input.view.globalWind.bindings,
        sourceExact:sourceExactMayBeRequired?sourceExact:undefined,sourceCurrentEncoded,sourcePrimaryGeometryEligible:wq.fullMaterials?.materials.hasSourceHeight===false,pendingWorldSource:()=>deferredWorld.task!==null,flushWorldSource:flushDeferredWorld,
        sourceFog:resources.sourceFog??null,
        sourceMediumPhysical:resources.sourceEnvironment!==undefined?resources.sourceEnvironment.physical:input.physical,sourceRisk:this.currentBroadUncertainRisk(command),
        opticalSourceActive:input.runtime.transparentInstanceCount>0||(resources.sourceMediumBounds?.boundary?.candidateCount??0)>0,
        preferCwbvh8: this.resolveWorldMode(input) !== "sdf",
      });
      flushDeferredWorld();return screenEncoded;
    }
    flushDeferredWorld();return false;
  }

  /** Current scene local-light publication, independent of cache/SDF readiness. */
  get currentLocalLightGrid(): GiLightGrid["resources"] | null {return this.stopped?null:this.lightGrid?.resources??null;}

  /** Same-command low-frequency lighting field, not an exact chart or old frame RGB. */
  currentLightingFieldResources(command:GPUCommandContext):GiCurrentLightingFieldResources|null {
    const field=this.stopped?null:this.surfaceCache?.currentLightingFieldResources(command)??null;
    const raster=this.rasterFieldPublication;
    return field&&raster?.commandId===command.id&&raster.lease===field.lease?{...field,rasterSupport:raster}:field;
  }

  /** Same current scene field and actual already-paid screen feedback
   * scratch. Native direct injection runs after the screen feedback pass,
   * sequentially reusing its winner bank instead of another owner. */
  currentSceneFieldPrimaryDirect(command:GPUCommandContext,lightPublicationRevision:number){
    const field=this.currentLightingFieldResources(command);
    if((!field)||!this.surfaceCache)return null;
    const grid=this.lightGrid;
    if(grid&&grid.resources.publicationRevision!==lightPublicationRevision)return null;
    const winners=this.screenProbes?.currentSceneFieldWinnerScratch(command);
    if(!winners)return null;
    return {field,winners,cache:this.surfaceCache.lookupResources};
  }

  /** Independent complete incoming chart: not the optional world-SDF fallback. */

  /** Read-only current source owner / local light grid for all secondary consumers. Independent of optional fog spatial field. */
  get reflectionWorldFallback(): {
    readonly surfaceCache: GiSurfaceCache;
    readonly materials: GiSceneMaterials | null;
    readonly lightGrid: GiLightGrid["resources"] | null;
    readonly lightCount: number;
    readonly acquireVtQueryFeedback: (command: GPUCommandContext) => GPUBuffer | undefined;
  } | null {
    if (
      this.stopped ||
      this.surfaceCache === null ||
      !this.surfaceCache.ready
    ) {
      return null;
    }
    const activeMats = this.worldQuery()?.currentSnapshot?.fullMaterials ?? null;
    const materials = activeMats?.materials ?? null;
    return {
      surfaceCache: this.surfaceCache,
      materials,
      lightGrid: this.lightGrid?.resources ?? null,
      lightCount: this.lightGrid?.lightCount ?? 0,
      acquireVtQueryFeedback: (command: GPUCommandContext): GPUBuffer | undefined =>
        activeMats?.acquireVtQueryFeedback(command)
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
  get oracleWorldState(): { readonly generation: GiSceneGeneration; readonly worldSdf: GiWorldSdf|null;
    readonly surfaceCache: GiSurfaceCache | null;
    readonly sceneSurfaceDemand: GiRenderer["lastSceneSurfaceDemand"];
    readonly broadProduction: GiRenderer["broadProductionReceipt"];
    readonly materials: GiSceneMaterials | null;
    readonly screenProbes: GiScreenProbes | null;
    readonly resetDiagnosticState: () => void;
    readonly vtFeedback: { readonly attempted: number; readonly succeeded: number; readonly threw: number;
      readonly lastError: string | null; readonly firstSuccessFrame: number | null } } | null {
    const wq = this.worldQuery();
    const generation = wq?.generation ?? null;
    if(generation===null)return null;
    return {
      generation,
      worldSdf: this.worldSdf,
      surfaceCache: this.surfaceCache,
      sceneSurfaceDemand: this.lastSceneSurfaceDemand,
      broadProduction:this.broadProductionReceipt,
      materials: wq?.materials ?? null,
      screenProbes: this.screenProbes,
      resetDiagnosticState: () => this.resetDiagnosticState(),
      vtFeedback: { ...this.vtFeedbackStats }
    };
  }

  get cost() {
    const wq = this.worldQuery();
    const generation = wq?.generation ?? null;
    const wqSnap = wq?.currentSnapshot ?? null;
    return Object.freeze({
      profile: this.settings.profile,
      worldReady:
        this.surfaceCache !== null &&
        this.surfaceCache.ready &&
        wqSnap !== null &&
        wqSnap.ready &&
        wqSnap.fullMaterials !== null &&
        generation !== null,
      capacityFailure:null,
      views: this.views.size,
      screens: this.screenProbes?.viewCount ?? 0,
      worldBytes:
        (wq?.byteLength ?? 0) +
        (this.worldSdf?.byteLength ?? 0)+(this.worldCardGrid?.byteLength??0),
      screenBytes: this.screenProbes?.byteLength ?? 0,
      buildBacklog: this.worldSdf?.diagnostics.backlog ?? null,
      leaseGeneration: generation?.serial ?? 0,
      leaseDomain: generation?.domain ?? null,
      leaseSupport: generation?.support ?? null,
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
        dynamicCount: this.dynamicClassifier?.dynamicCount??0,
        promotions: this.dynamicClassifier?.promotions??0,
        demotions: this.dynamicClassifier?.demotions??0,
        dirtyBoxMerges: this.dynamicClassifier?.dirtyBoxMerges??0,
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
    const worldSdf = this.worldSdf,
      surfaceCache = this.surfaceCache,
      worldCardGrid=this.worldCardGrid,
      sceneSurfaceDemand=this.sceneSurfaceDemand,rasterFieldOwner=this.rasterFieldOwner,
      screenProbes = this.screenProbes,
      lightGrid = this.lightGrid;
    this.worldSdf = null;
    this.surfaceCache = null;
    this.worldCardGrid=null;
    this.sceneSurfaceDemand=null;this.rasterFieldOwner=null;this.rasterFieldPublication=null;this.broadRiskPublication=null;
    this.screenProbes = null;
    this.lightGrid = null;
    // Owners replaced but not yet released go with the owner, after the same fence.
    const replaced = this.retireAfterSubmit.splice(0);
    this.primaryView = null;
    this.primaryCommand = null;
    const destroy = async () => {
      for (const release of replaced) {
        await release();
      }
      await screenProbes?.retire();
      await worldSdf?.retire();
      await surfaceCache?.retire();
      await worldCardGrid?.retire();
      await sceneSurfaceDemand?.retire();
      await rasterFieldOwner?.retire();
      lightGrid?.destroy();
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
