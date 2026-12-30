import type { GiBroadUncertainRiskResources } from "./GiBroadUncertainRisk.js";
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
import {
  GI_DYNAMIC_MASK_WORDS,
  GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
  GI_DIRTY_EVENT_LOCAL_LIGHT,
  GiDynamicClassifier,
  type GiDirtyBox,
} from "./GiDynamicClassifier.js";
import { GiLightGrid } from "./GiLightGrid.js";
import {
  GI_LEASE_MAX_BYTES_PERFORMANCE,
  GI_LEASE_MAX_BYTES_QUALITY,
  estimateProductsFitGiInlineCache,
  type GiSceneGeneration,
} from "./GiSceneLease.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import { GiSceneQuery } from "./GiSceneQuery.js";
import {
  GiSurfaceCache,
  type GiSunVsmInputs,
  type GiWorldTraceMode,
  type GiCurrentLightingFieldResources,
} from "./GiSurfaceCache.js";
import { GiWorldSdf } from "./GiWorldSdf.js";
import { SrcGiRuntime } from "./SrcGiRuntime.js";
import { SRC_GI_PROBE_GEOMETRY_BYTES } from "../../shaders/gi/src_gi.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";

export type { ActiveCoverageMaterials };

export type GiBroadRiskResources = GiBroadUncertainRiskResources;

export interface GiRendererFrameInput {
  readonly command: GPUCommandContext;
  readonly view: GPUViewContext;
  readonly runtime: GpuRenderWorldRuntime;
  readonly products: readonly VirtualGeometryResidency[];
  readonly worldQuery: WorldSceneQuerySnapshot | null;
  readonly fogSpatialFieldRequested?: boolean;
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly lights: GPULightCollection;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly physical: PhysicalEnvironmentView | null;
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly lightEpoch: number;
  readonly environmentEpoch: number;
  readonly resetHistory: boolean;
  readonly sunShadowEnabled?: boolean;
}

export interface GiRendererFrame {
  readonly owner: GiRenderer;
  readonly command: GPUCommandContext;
  readonly active: boolean;
  readonly computeReady: boolean;
  readonly fade: number;
  readonly diffuse: GPUTexture;
  readonly visibility: GPUTexture;
  readonly identity: GPUTexture;
  readonly octFiltered: GPUTexture;
  readonly probeGeometry: GPUBuffer;
  readonly envDiffuse: GPUTexture;
  readonly envVisibility: GPUTexture;
  readonly serial: number;
  readonly sampleFrameIndex: number;
  readonly primary: boolean;
  readonly resetHistory: boolean;
  readonly lightingResponse: 0 | 1 | 2;
  readonly input: GiRendererFrameInput;
}

interface ViewState {
  camera: readonly [number, number, number];
  forward: readonly [number, number, number];
  warmFrames: number;
}

const GI_WARMUP_FRAMES = 1;
const GI_CROSSFADE_FRAMES = 2;

const LIGHTING_EVENT_DEGREES = 5;
const LIGHTING_EVENT_LUMINANCE = 0.2;
const LIGHTING_RESPONSE_FAST_FRAMES = 10;
const LIGHTING_RESPONSE_FRAMES = 36;

/**
 * Production Global Illumination owner powered by 4-Cascade 3D Split Radiance Cascades (`SRC-GI`)
 * over exact `Core8 CWBVH-8` + all-closure Surface Radiance Cache (`GiSurfaceCache`).
 */
export class GiRenderer {
  private readonly views = new Map<GPUViewContext, ViewState>();
  private worldSdf: GiWorldSdf | null = null;
  private worldSdfPending: Promise<void> | null = null;
  private worldSdfFailure: string | null = null;
  private worldSdfRequested = false;
  private surfaceCache: GiSurfaceCache | null = null;
  private surfaceCachePending: Promise<void> | null = null;
  private srcGi: SrcGiRuntime | null = null;
  private srcGiPending: Promise<void> | null = null;
  private lightGrid: GiLightGrid | null = null;
  private dynamicClassifier: GiDynamicClassifier | null = null;
  private broadRiskPublicationReason = "not-requested";
  private broadRiskPublication: GiBroadRiskResources | null = null;
  private lastSceneRevision = -1;
  private readonly handles: ResourceHandle[] = [];
  private encodedSerial = -1;
  private readonly changeSources = new GiChangeSources();
  private lastChangeCounters: GiChangeCounters = this.changeSources.counters;
  private stopped = false;
  private failure: unknown;
  private lastFence: Promise<void> = Promise.resolve();
  private readonly retireAfterSubmit: (() => Promise<void> | void)[] = [];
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
  private responseFrame = -1;
  private diagnosticSerialOffset: number | null = null;
  private diagnosticResetSerialPending = false;
  private lastWeatherStateKey = 0;
  private lastSceneFieldSunTanRadius: number | undefined;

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
  private packedMaskGeneration = -1;
  private readonly vtFeedbackStats = {
    attempted: 0,
    succeeded: 0,
    threw: 0,
    lastError: null as string | null,
    firstSuccessFrame: null as number | null,
  };
  private giSurfaceCacheJobIds: readonly number[] = [];

  constructor(
    private readonly graphics: GraphicsContext,
    readonly deviceEpoch: number,
    private settings: GlobalIlluminationSettings,
    private readonly worldQuery: () => WorldSceneQuery | null = () => null
  ) {
    const device = graphics.device;
    const texture = (label: string, format: GPUTextureFormat, bytes: number): GPUTexture => {
      const value = device.createTexture({
        label,
        size: [1, 1],
        format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.handles.push(
        graphics.resource_accounting.created(
          { kind: "texture", category: "resident", owner: "GI/neutral", label, bytes },
          value
        )
      );
      return value;
    };
    this.neutralSh0 = texture("GI/neutral probe SH0", "rgba32uint", 16);
    this.neutralSh1 = texture("GI/neutral probe SH1", "rgba32uint", 16);
    this.neutralMeta = texture("GI/neutral probe meta", "rgba16float", 8);
    this.neutralOctFiltered = texture("GI/neutral probe oct filtered", "rgba16float", 8);
    this.neutralProbeGeometry = device.createBuffer({
      label: "GI/neutral probe geometry",
      size: SRC_GI_PROBE_GEOMETRY_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.handles.push(
      graphics.resource_accounting.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "GI/neutral",
          label: "GI/neutral probe geometry",
          bytes: SRC_GI_PROBE_GEOMETRY_BYTES,
        },
        this.neutralProbeGeometry
      )
    );
    const weak = new WeakRef(this);
    void device.lost.then(() => weak.deref()?.retire(Promise.resolve()));
  }

  currentBroadUncertainRisk(command: GPUCommandContext): GiBroadRiskResources | null {
    return this.broadRiskPublication?.commandId === command.id ? this.broadRiskPublication : null;
  }

  currentFogSpatialField(command: GPUCommandContext): GiWorldSdf | null {
    return this.worldSdf?.qualifiedTraceReady(command) === true ? this.worldSdf : null;
  }

  get broadProductionReceipt() {
    return {
      reason: this.broadRiskPublicationReason,
      riskCommand: this.broadRiskPublication?.commandId ?? null,
      riskLease: this.broadRiskPublication?.lease ?? null,
      packetBytes: this.broadRiskPublication?.size ?? 0,
      world: this.worldSdf?.broadQualificationReceipt ?? null,
      optionalFogSpatialFailure: this.worldSdfFailure,
    };
  }

  get profile(): GlobalIlluminationSettings["profile"] {
    return this.settings.profile;
  }

  get contactOcclusion(): number {
    return this.settings.contactOcclusion;
  }

  get retired(): boolean {
    return this.stopped;
  }

  applySettings(settings: GlobalIlluminationSettings): void {
    if (this.stopped) {
      return;
    }
    const profileChanged = settings.profile !== this.settings.profile;
    this.settings = settings;
    if (profileChanged) {
      this.changeSources.reset();
    }
  }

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
          physical: isPhysical,
        };
      }
      if (event) {
        this.responseUntil = input.frameIndex + LIGHTING_RESPONSE_FRAMES;
      }
    }
    const remaining = this.responseUntil - input.frameIndex;
    if (remaining <= 0) {
      return 0;
    }
    return remaining > LIGHTING_RESPONSE_FRAMES - LIGHTING_RESPONSE_FAST_FRAMES ? 1 : 2;
  }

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
    const priority = PipelineCompilationPriority.Background;
    const queue = PipelineCompilationQueue.forDevice(device);
    const bankCount = options.bankCount ?? activeGeometryBankCount(device);
    const worldMode: GiWorldTraceMode = options.worldMode ?? "auto";
    const sunVsm = options.sunVsm ?? options.physical;
    const cacheTriangles = worldMode === "cwbvh8";
    const worldStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world" },
      () => [
        GiWorldSdf.prewarm(device, priority),
        GiSceneQuery.prewarm(device, cacheTriangles, false, priority, bankCount, {
          instanceCount: options.instanceCount,
        }),
      ]
    );
    const cacheStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world", dependencies: worldStage.jobIds },
      () => GiSurfaceCache.prewarm(device, options.physical, priority, { worldMode, sunVsm })
    );
    const probeStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world", dependencies: cacheStage.jobIds },
      () => SrcGiRuntime.prewarm(device, { physical: options.physical }, priority)
    );
    return Promise.all([...worldStage.result, cacheStage.result, probeStage.result]).then(() => undefined);
  }

  prepareFrame(input: GiRendererFrameInput): GiRendererFrame {
    if (this.failure !== undefined) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    if (this.stopped) {
      throw new Error("GI renderer has retired");
    }
    const camera = input.view.camera.camera;
    const position = [camera.worldMatrix[12]!, camera.worldMatrix[13]!, camera.worldMatrix[14]!] as const;
    let state = this.views.get(input.view);
    if (state === undefined) {
      state = { camera: position, forward: [0, 0, -1], warmFrames: 0 };
      this.views.set(input.view, state);
    }
    state.camera = position;
    state.forward = [-camera.worldMatrix[8]!, -camera.worldMatrix[9]!, -camera.worldMatrix[10]!];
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
    const worldStreaming = !cwbvhReadyNow;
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

    if (override !== null) {
      active = true;
      fade = 1;
      diffuse = override.diffuse;
      visibility = override.visibility;
      identity = override.identity;
    } else if (worldReady && this.srcGi !== null && this.srcGi.isReadyFor(physical, wq?.inlineQuery)) {
      const output = this.srcGi.prepareView(input.view, input.width, input.height, this.lastFence);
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
      input,
    });
  }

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
    return predicted === true ? "cwbvh8" : "deferred";
  }

  private prepareOwners(input: GiRendererFrameInput): void {
    const device = this.graphics.device;
    const queue = PipelineCompilationQueue.forDevice(device);
    const accounting = this.graphics.resource_accounting;
    const initialPhysical = input.physical !== null;
    const worldMode = this.resolveWorldMode(input);
    const initialSunVsm =
      (input.sunShadowEnabled ?? (initialPhysical && input.sunDirection[1] > -0.01)) &&
      !captureAmortizationOff("revert.gi-cache-vsm");
    this.worldSdfRequested=input.fogSpatialFieldRequested===true||this.oracleEncodeHook!==null;
    if(!this.worldSdfRequested&&this.worldSdf){const old=this.worldSdf;this.worldSdf=null;this.retireAfterSubmit.push(()=>old.retire());}

    if (this.worldSdfRequested && this.worldSdf === null && this.worldSdfPending === null && !this.worldSdfFailure) {
      const stage = queue.trackStage(
        { caller: "GiRenderer.prepareOwners", phase: "gi-world" },
        () => GiWorldSdf.create(device, accounting)
      );
      this.worldSdfPending = stage.result
        .then(
          (owner) => {
            if (this.stopped || !this.worldSdfRequested) {
              void owner.retire();
              return;
            }
            this.worldSdf = owner;
          },
          (error) => {
            this.worldSdfFailure = String(error);
          }
        )
        .finally(() => {
          this.worldSdfPending = null;
        });
    }

    if (this.surfaceCache === null && this.surfaceCachePending === null) {
      const stage = queue.trackStage(
        { caller: "GiRenderer.prepareOwners", phase: "gi-world" },
        () =>
          GiSurfaceCache.create(device, accounting, initialPhysical, {
            worldMode,
            sunVsm: initialSunVsm,
            worldCausticField: false,
            sourceCount: input.runtime.instanceCount,
          })
      );
      if (stage.jobIds.length > 0) {
        this.giSurfaceCacheJobIds = stage.jobIds;
      }
      this.surfaceCachePending = stage.result
        .then(
          (owner) => {
            if (this.stopped) {
              void owner.retire();
              return;
            }
            this.surfaceCache = owner;
          },
          (error) => {
            this.failure = error;
          }
        )
        .finally(() => {
          this.surfaceCachePending = null;
        });
    }

    if (this.srcGi === null && this.srcGiPending === null) {
      this.srcGiPending = queue
        .withScope(
          { caller: "GiRenderer.prepareOwners", phase: "gi-world", dependencies: this.giSurfaceCacheJobIds },
          () => SrcGiRuntime.create(device, accounting, { physical: initialPhysical })
        )
        .then(
          (owner) => {
            if (this.stopped) {
              void owner.retire();
              return;
            }
            this.srcGi = owner;
          },
          (error) => {
            this.failure = error;
          }
        )
        .finally(() => {
          this.srcGiPending = null;
        });
    }

    if (worldMode !== "deferred") {
      const useCwbvh8 = worldMode === "cwbvh8";
      if (this.surfaceCache !== null) {
        queue.withScope({ caller: "GiRenderer.prepareOwners", phase: "gi-world" }, () =>
          this.surfaceCache!.ensureWorldMode(initialPhysical, useCwbvh8, initialSunVsm)
        );
      }
      if (this.srcGi !== null) {
        this.srcGi.ensureWorldMode(initialPhysical, input.worldQuery?.inlineQuery);
      }
    }

    if (this.lightGrid === null) {
      this.lightGrid = new GiLightGrid(device, accounting);
    }
  }

  encode(
    frame: GiRendererFrame,
    resources: {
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
      readonly previousReceiverIdentity?: unknown;
      readonly sunVsm?: GiSunVsmInputs;
      readonly preExposureBuffer?: GPUBuffer;
      readonly prevPreExposureBuffer?: GPUBuffer;
      readonly surfaceWeather?: {
        readonly uniform: GPUBuffer;
        readonly occlusionPacked: GPUBuffer;
        readonly stateKey: number;
      } | null;
      readonly needWorldSdf?: boolean;
      readonly sourceExactTransport?: unknown;
      readonly sourceVisibilityEnabled?: boolean;
      readonly tanSunAngularRadius?: number;
      readonly sourceFog?: Parameters<GiSurfaceCache["step"]>[2]["sourceFog"];
      readonly causticProduct?: import("../lighting/RefractiveCausticsPass.js").CausticWorldPhotonProduct | null;
      readonly sourceEnvironment?: {
        readonly physical: PhysicalEnvironmentView | null;
        readonly authoredEnvironment: GPUTextureView | null;
        readonly directEnvironment?: boolean;
      };
      readonly sourceMediumBounds?: unknown;
    }
  ): boolean {
    const command = frame.command;
    const input = frame.input;
    const wq = input.worldQuery;
    const rollback = {
      encodedSerial: this.encodedSerial,
      lastSceneRevision: this.lastSceneRevision,
      lastWeatherStateKey: this.lastWeatherStateKey,
      lastSceneFieldSunTanRadius: this.lastSceneFieldSunTanRadius,
      changeSources: this.changeSources.save(),
    };
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
        this.drainRetireAfterSubmit(fence);
      },
      aborted: () => {
        if (this.stopped) {
          return;
        }
        this.encodedSerial = rollback.encodedSerial;
        this.lastSceneRevision = rollback.lastSceneRevision;
        this.lastWeatherStateKey = rollback.lastWeatherStateKey;
        this.lastSceneFieldSunTanRadius = rollback.lastSceneFieldSunTanRadius;
        this.changeSources.restore(rollback.changeSources);
      },
      failed: () => {},
    });
    if (wq === null || this.stopped) {
      return false;
    }

    let flushStepProbeHistoryForScreen = false;
    if (frame.primary && this.encodedSerial !== frame.serial) {
      this.surfaceCache?.beginTransportFrame();
      this.encodedSerial = frame.serial;
      const view = this.views.get(input.view);
      const observed = wq.owner.currentDynamicSupport(command);
      const classifier = observed.classifier;
      this.dynamicClassifier = classifier;
      const skipped = this.lastSceneRevision >= 0 && this.lastSceneRevision !== observed.previousRevision;
      const g3aStep = skipped
        ? { ...observed.step, requiresFullClear: true, maskDirty: true, recentMaskDirty: true }
        : observed.step;
      this.lastSceneRevision = observed.revision;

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
          localGeometryOnly: !g3aStep.requiresFullClear && g3aStep.needsInPlaceRefresh,
        });
        this.lastChangeCounters = this.changeSources.counters;

        const refCam = view?.camera ?? [0, 0, 0];
        const worldSdf = this.worldSdf;
        const surfaceCache = this.surfaceCache;
        const materials = activeMaterials?.materials ?? null;

        if (g3aStep.maskDirty || g3aStep.recentMaskDirty || this.packedMaskGeneration !== generation.serial) {
          const packed = this.packedDynamicMask;
          packed.fill(0);
          if (classifier.dynamicCount > 0 || classifier.recentTransformCount > 0) {
            const physDyn = classifier.dynamicMask;
            const physRecent = classifier.recentTransformMask;
            const physSlots = generation.source.physicalSlots;
            const limit = Math.min(physSlots.length, GI_DYNAMIC_MASK_WORDS * 32);
            for (let ord = 0; ord < limit; ord++) {
              const ps = physSlots[ord]!;
              const pw = ps >>> 5;
              const bit = 1 << (ps & 31);
              if (pw < physDyn.length && ((physDyn[pw]! | physRecent[pw]!) & bit) !== 0) {
                packed[ord >>> 5]! |= 1 << (ord & 31);
              }
            }
          }
          worldSdf?.setDynamicMask(packed);
          surfaceCache?.setDynamicMask(packed);
          this.packedMaskGeneration = generation.serial;
        }

        if (!events.clear && g3aStep.sdfDirtyBoxes.length > 0) {
          worldSdf?.invalidateBoxes(g3aStep.sdfDirtyBoxes);
        }

        const lightSync = this.lightGrid?.sync(input.lights, refCam, materials?.lease.sources) ?? {
          changed: false,
          fullReset: false,
          hadStep: false,
          dirtyBoxes: [],
        };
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
          this.probeResponseUntil = Math.max(this.probeResponseUntil, input.frameIndex + 16);
        }

        const radiusChanged = this.lastSceneFieldSunTanRadius !== resources.tanSunAngularRadius;
        this.lastSceneFieldSunTanRadius = resources.tanSunAngularRadius;

        const risk = wq.owner.prepareCurrentRisk(command);
        this.broadRiskPublication = risk;
        this.broadRiskPublicationReason = wq.owner.currentRiskReason;
        command.onAborted.addOne(() => {
          if (this.broadRiskPublication?.commandId === command.id) {
            this.broadRiskPublication = null;
          }
        });

        const hasDynamicInstances =
          classifier.dynamicCount > 0 ||
          classifier.recentTransformCount > 0 ||
          g3aStep.dirtyBoxes.length > 0 ||
          g3aStep.needsInPlaceRefresh;
        const worldSdfComposeOptions = {
          localGeometryOnly: !events.clear && !g3aStep.requiresFullClear && g3aStep.needsInPlaceRefresh,
          coarseAndFarOnly: false,
        };

        if (worldSdf !== null && (this.worldSdfRequested || resources.needWorldSdf === true)) {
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

        if (surfaceCache !== null && materials !== null) {
          generation.query.ensureTopLevelBuilt(command);
          const weatherKeyNow = resources.surfaceWeather?.stateKey ?? 0;
          const weatherChanged = weatherKeyNow !== this.lastWeatherStateKey;
          this.lastWeatherStateKey = weatherKeyNow;
          const discreteEnvOrSunEvent =
            !smoothPhysicalSunOnly &&
            (events.environment || events.sunDirection || events.sunIntensity);

          if (events.clear || weatherChanged || surfaceCache.takeDiagnosticClear()) {
            surfaceCache.invalidateFull(command);
          } else {
            if (discreteEnvOrSunEvent || radiusChanged) {
              surfaceCache.invalidateEnvironment(command);
            } else if (events.sunDirection || events.sunIntensity) {
              surfaceCache.invalidateSourceIncident(command);
            }
            const geometryTransport = this.lightGrid?.occluderTransportSources(g3aStep.dirtyBoxes) ?? [];
            const globalLightSupport: GiDirtyBox[] =
              lightSync.changed && lightSync.fullReset
                ? [
                    {
                      min: [-3e30, -3e30, -3e30],
                      max: [3e30, 3e30, 3e30],
                      kind: GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
                      influenceRadius: 0,
                      eventMask: GI_DIRTY_EVENT_LOCAL_LIGHT,
                    },
                  ]
                : [];
            const combinedBoxes = [...g3aStep.dirtyBoxes, ...lightSync.dirtyBoxes, ...globalLightSupport];
            if (combinedBoxes.length > 0) {
              surfaceCache.setDirtyBoxes(combinedBoxes, geometryTransport);
            }
            if (lightSync.hadStep && !captureAmortizationOff("revert.gi-sharc-dual-window")) {
              surfaceCache.notifyDiscreteStep();
            }
          }

          const worldLightingResponse: 0 | 1 | 2 =
            input.frameIndex < this.responseUntil
              ? this.responseUntil - input.frameIndex > LIGHTING_RESPONSE_FRAMES - LIGHTING_RESPONSE_FAST_FRAMES
                ? 1
                : 2
              : 0;
          const worldDynamic =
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
            surfaceCache.step(command, generation, {
              worldCards: null,
              query: generation.query,
              sourceOptics: wq.shadowOpticsBuffer,
              materials,
              referenceCamera: refCam,
              referenceForward: view?.forward,
              sunDirection: input.sunDirection,
              sunIrradiance: input.sunIrradiance,
              sunEpoch: this.changeSources.sunEpoch,
              physical: input.physical,
              authoredEnvironment: input.authoredEnvironment,
              frameIndex: frame.sampleFrameIndex,
              tanSunAngularRadius: resources.tanSunAngularRadius,
              causticProduct: resources.causticProduct ?? null,
              sourceFog: resources.sourceFog ?? null,
              sourceMediumPhysical:
                resources.sourceEnvironment !== undefined
                  ? resources.sourceEnvironment.physical
                  : input.physical,
              broadUncertainRisk: this.currentBroadUncertainRisk(command) ?? undefined,
              opticalBroadphase: {
                active: input.runtime.transparentInstanceCount > 0,
                complete: true,
                boxes: [],
              },
              sourceFogEnabled: resources.sourceFog?.enabled === true,
              sourceFogRevision: resources.sourceFog?.revision ?? 0,
              sceneSurfaceDemand: null,
              lightingResponse: worldLightingResponse,
              lightGrid: this.lightGrid?.resources,
              sunVsm: resources.sunVsm,
              surfaceWeather: resources.surfaceWeather ?? null,
              hasDynamicOccluders: hasDynamicInstances,
              hasActiveSceneMotion: g3aStep.hasMacroOccluderMotion || lightSync.changed,
              hasZeroLocalLights: (this.lightGrid?.lightCount ?? 0) === 0,
              preferCwbvh8: this.resolveWorldMode(input) !== "sdf",
              feedback,
              sourcePrimaryBudget: () => {
                const governor = this.graphics.vram_governor;
                if (!governor || governor.budgetBytes === null || governor.softWatermarkBytes === null) {
                  return null;
                }
                return {
                  ceiling: Math.min(governor.budgetBytes, governor.softWatermarkBytes),
                  currentBytes: this.graphics.resource_accounting.totalBytes,
                  underPressure: governor.underPressure,
                };
              },
            });
          } else {
            surfaceCache.publishCurrentLightingField(command, generation.serial, {
              referenceCamera: refCam,
              sunDirection: input.sunDirection,
              sunIrradiance: input.sunIrradiance,
              sunEpoch: this.changeSources.sunEpoch,
              frameIndex: frame.sampleFrameIndex,
              tanSunAngularRadius: resources.tanSunAngularRadius,
              sourceFogEnabled: resources.sourceFog?.enabled === true,
              sourceFogRevision: resources.sourceFog?.revision ?? 0,
              hasActiveSceneMotion: false,
              hasDynamicOccluders: hasDynamicInstances,
              causticProduct: resources.causticProduct ?? null,
            });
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
            gbufRt0: resources.gbufRt0,
            gbufRt1: resources.gbufRt1,
            gbufRt2: resources.gbufRt2,
            gbufFrameIndex: resources.gbufFrameIndex,
            worldSdf,
            surfaceCache,
            generation,
            width: input.width,
            height: input.height,
            frameIndex: frame.serial,
          });
        }
      }
    }

    if (
      frame.computeReady &&
      this.oracleProbeOverride === null &&
      this.srcGi !== null &&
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
      const worldStepResp: 0 | 1 | 2 | 3 =
        input.frameIndex < this.responseUntil
          ? this.responseUntil - input.frameIndex >= LIGHTING_RESPONSE_FRAMES
            ? 1
            : this.responseUntil - input.frameIndex === LIGHTING_RESPONSE_FRAMES - 1
              ? 3
              : 2
          : 0;
      const effectiveProbeResponse: 0 | 1 | 2 | 3 =
        probeStepResp === 1 || worldStepResp === 1
          ? 1
          : probeStepResp === 3 || worldStepResp === 3
            ? 3
            : frame.lightingResponse !== 0 || worldStepResp === 2 || probeStepResp === 2
              ? 2
              : 0;
      const camMat = input.view.camera.camera.worldMatrix;
      return this.srcGi.encode(command, {
        view: input.view,
        width: input.width,
        height: input.height,
        profile: this.settings.profile,
        frameIndex: frame.sampleFrameIndex,
        resetHistory: frame.resetHistory || flushStepProbeHistoryForScreen,
        lightingResponse: effectiveProbeResponse,
        viewProjectionMatrix: input.view.camera.camera.viewProjectionMatrix,
        cameraPosition: [camMat[12]!, camMat[13]!, camMat[14]!],
        depth: resources.depth,
        nearest: resources.nearest,
        camera: resources.camera,
        gbufRt2: resources.gbufRt2,
        gbufFrameIndex: resources.gbufFrameIndex,
        query: wq.inlineQuery,
        worldSdf: this.worldSdf,
        surfaceCache: this.surfaceCache,
        physical: input.physical,
        authoredEnvironment: input.authoredEnvironment,
        preExposureBuffer: resources.preExposureBuffer,
        prevPreExposureBuffer: resources.prevPreExposureBuffer,
      });
    }
    return false;
  }

  get currentLocalLightGrid(): GiLightGrid["resources"] | null {
    return this.stopped ? null : (this.lightGrid?.resources ?? null);
  }

  currentLightingFieldResources(command: GPUCommandContext): GiCurrentLightingFieldResources | null {
    return this.stopped ? null : (this.surfaceCache?.currentLightingFieldResources(command) ?? null);
  }

  currentSceneFieldPrimaryDirect(_command: GPUCommandContext, _lightPublicationRevision: number) {
    return null;
  }

  get reflectionWorldFallback(): {
    readonly surfaceCache: GiSurfaceCache;
    readonly materials: GiSceneMaterials | null;
    readonly lightGrid: GiLightGrid["resources"] | null;
    readonly lightCount: number;
    readonly acquireVtQueryFeedback: (command: GPUCommandContext) => GPUBuffer | undefined;
  } | null {
    if (this.stopped || this.surfaceCache === null || !this.surfaceCache.ready) {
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
        activeMats?.acquireVtQueryFeedback(command),
    };
  }

  setOracleHooks(hooks: {
    readonly probeOverride?: {
      readonly diffuse: GPUTexture;
      readonly visibility: GPUTexture;
      readonly identity: GPUTexture;
    } | null;
    readonly encodeHook?: GiRenderer["oracleEncodeHook"];
  }): void {
    if ("probeOverride" in hooks) {
      this.oracleProbeOverride = hooks.probeOverride ?? null;
    }
    if ("encodeHook" in hooks) {
      this.oracleEncodeHook = hooks.encodeHook ?? null;
    }
  }

  private retireView(view: GPUViewContext): void {
    this.views.delete(view);
    if (this.primaryView === view) {
      this.primaryView = null;
      this.primaryCommand = null;
    }
  }

  releaseView(view: GPUViewContext, fence: Promise<void> = Promise.resolve()): void {
    this.srcGi?.releaseView(view, fence);
    this.retireView(view);
  }

  resetDiagnosticState(): void {
    if (this.stopped) {
      return;
    }
    this.surfaceCache?.requestDiagnosticClear();
    this.worldSdf?.requestDiagnosticReset();
    this.srcGi?.resetDiagnosticState();
    for (const v of this.views.values()) {
      v.warmFrames = 0;
    }
    this.diagnosticResetSerialPending = true;
    this.responseUntil = -1;
    this.probeResponseUntil = -1;
    this.probeStepStage1Frame = -1;
    this.responseFrame = -1;
    this.lightingReference = null;
  }

  get oracleWorldState(): {
    readonly generation: GiSceneGeneration;
    readonly worldSdf: GiWorldSdf | null;
    readonly surfaceCache: GiSurfaceCache | null;
    readonly sceneSurfaceDemand: null;
    readonly broadProduction: GiRenderer["broadProductionReceipt"];
    readonly materials: GiSceneMaterials | null;
    readonly screenProbes: null;
    readonly resetDiagnosticState: () => void;
    readonly vtFeedback: {
      readonly attempted: number;
      readonly succeeded: number;
      readonly threw: number;
      readonly lastError: string | null;
      readonly firstSuccessFrame: number | null;
    };
  } | null {
    const wq = this.worldQuery();
    const generation = wq?.generation ?? null;
    if (generation === null) {
      return null;
    }
    return {
      generation,
      worldSdf: this.worldSdf,
      surfaceCache: this.surfaceCache,
      sceneSurfaceDemand: null,
      broadProduction: this.broadProductionReceipt,
      materials: wq?.materials ?? null,
      screenProbes: null,
      resetDiagnosticState: () => this.resetDiagnosticState(),
      vtFeedback: { ...this.vtFeedbackStats },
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
      capacityFailure: null,
      views: this.views.size,
      screens: this.srcGi?.viewCount ?? 0,
      worldBytes: (wq?.byteLength ?? 0) + (this.worldSdf?.byteLength ?? 0),
      screenBytes: this.srcGi?.byteLength ?? 0,
      buildBacklog: this.worldSdf?.diagnostics.backlog ?? null,
      leaseGeneration: generation?.serial ?? 0,
      leaseDomain: generation?.domain ?? null,
      leaseSupport: generation?.support ?? null,
      worldEpoch: this.changeSources.sunEpoch,
      worldUpdates: this.surfaceCache?.diagnostics.steps ?? 0,
      epochCycles: 0,
      probesPerUpdate: this.srcGi?.ready ? this.srcGi.probeCount : 0,
      viewSnapshot: false,
      viewSerial: -1,
      changeCounters: this.lastChangeCounters,
      worldSdf: this.worldSdf?.diagnostics ?? null,
      surfaceCache: this.surfaceCache?.diagnostics ?? null,
      dynamicClassifier: Object.freeze({
        dynamicCount: this.dynamicClassifier?.dynamicCount ?? 0,
        promotions: this.dynamicClassifier?.promotions ?? 0,
        demotions: this.dynamicClassifier?.demotions ?? 0,
        dirtyBoxMerges: this.dynamicClassifier?.dirtyBoxMerges ?? 0,
      }),
      lightGrid:
        this.lightGrid === null
          ? null
          : Object.freeze({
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

  async releaseWorld(fence: Promise<void>): Promise<void> {
    this.retire(fence);
    await fence.catch(() => undefined);
    await this.retirement;
  }

  retire(fence: Promise<void>): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    for (const view of [...this.views.keys()]) {
      this.retireView(view);
    }
    const worldSdf = this.worldSdf;
    const surfaceCache = this.surfaceCache;
    const srcGi = this.srcGi;
    const lightGrid = this.lightGrid;
    this.worldSdf = null;
    this.surfaceCache = null;
    this.srcGi = null;
    this.lightGrid = null;
    this.broadRiskPublication = null;
    const replaced = this.retireAfterSubmit.splice(0);
    this.primaryView = null;
    this.primaryCommand = null;
    const destroy = async () => {
      for (const release of replaced) {
        await release();
      }
      await srcGi?.retire();
      await worldSdf?.retire();
      await surfaceCache?.retire();
      lightGrid?.destroy();
      this.neutralSh0.destroy();
      this.neutralSh1.destroy();
      this.neutralMeta.destroy();
      this.neutralOctFiltered.destroy();
      this.neutralProbeGeometry.destroy();
      for (const handle of this.handles) {
        this.graphics.resource_accounting.destroyed(handle);
      }
    };
    this.retirement = fence.then(destroy, destroy).then(
      () => undefined,
      () => undefined
    );
  }
}
