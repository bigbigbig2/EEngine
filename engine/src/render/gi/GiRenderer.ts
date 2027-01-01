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
import { GiDynamicClassifier,giDirtyBoxEventMask,GI_DIRTY_EVENT_TRANSFORM,GI_DIRTY_EVENT_MATERIAL,type GiDirtyBox } from "./GiDynamicClassifier.js";
import { GiLightGrid } from "./GiLightGrid.js";
import { GiSceneQuery } from "./GiSceneQuery.js";
import { ScreenProbeGi,type PrimaryIncidentEncodeInput } from "./ScreenProbeGi.js";
import { WorldRadianceField } from "./WorldRadianceField.js";
import { SCREEN_PROBE_GEOMETRY_BYTES } from "../../shaders/gi/screen_probe_gi.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";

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
}

const LIGHTING_EVENT_DEGREES = 5;
const LIGHTING_EVENT_LUMINANCE = 0.2;
const LIGHTING_RESPONSE_FAST_FRAMES = 8;
const LIGHTING_RESPONSE_FRAMES = 24;

/**
 * Unified Production Global Illumination owner powered by:
 *   1. `WorldRadianceField` (3-cascade 6-face voxel radiance clipmap with instant F0 direct + 3-bounce bootstrap)
 *   2. `ScreenProbeGi` (zero-CWBVH screen probes tracing Hi-Z near field + 2-level occupancy-mip WRF DDA)
 */
export class GiRenderer {
  private readonly views = new Map<GPUViewContext, ViewState>();
  private worldField: WorldRadianceField | null = null;
  private worldFieldPending: Promise<void> | null = null;
  private screenProbes: ScreenProbeGi | null = null;
  private readonly currentPrimaryIncidents=new WeakMap<GPUViewContext,{command:GPUCommandContext;texture:GPUTexture}>();
  private screenProbesPending: Promise<void> | null = null;
  private lightGrid: GiLightGrid | null = null;
  private dynamicClassifier: GiDynamicClassifier | null = null;
  private probeDirty:{command:GPUCommandContext;full:boolean;boxes:readonly GiDirtyBox[];lightingChanged:boolean}|null=null;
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
  private responseUntil = -1;
  private responseFrame = -1;
  private diagnosticSerialOffset: number | null = null;
  private diagnosticResetSerialPending = false;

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
      size: SCREEN_PROBE_GEOMETRY_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.handles.push(
      graphics.resource_accounting.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "GI/neutral",
          label: "GI/neutral probe geometry",
          bytes: SCREEN_PROBE_GEOMETRY_BYTES,
        },
        this.neutralProbeGeometry
      )
    );
    const weak = new WeakRef(this);
    void device.lost.then(() => weak.deref()?.retire(Promise.resolve()));
  }

  get worldRadianceField(): WorldRadianceField | null {
    return this.stopped ? null : this.worldField;
  }

  currentBroadUncertainRisk(command: GPUCommandContext): GiBroadRiskResources | null {
    return this.broadRiskPublication?.commandId === command.id ? this.broadRiskPublication : null;
  }

  currentFogSpatialField(_command: GPUCommandContext): null {
    return null;
  }

  get broadProductionReceipt() {
    return {
      reason: this.broadRiskPublicationReason,
      riskCommand: this.broadRiskPublication?.commandId ?? null,
      riskLease: this.broadRiskPublication?.lease ?? null,
      packetBytes: this.broadRiskPublication?.size ?? 0,
      world: null,
      optionalFogSpatialFailure: null,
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
      const reference = this.lightingReference;
      let event = false;
      if (reference !== null) {
        const e = reference.direction;
        const cosine = Math.min(1, Math.max(-1, d[0] * e[0] + d[1] * e[1] + d[2] * e[2]));
        const sunAngleJump = (Math.acos(cosine) * 180) / Math.PI > LIGHTING_EVENT_DEGREES;
        const sunLumJump =
          Math.abs(luminance - reference.luminance) >
          LIGHTING_EVENT_LUMINANCE * Math.max(luminance, reference.luminance);
        event =
          sunAngleJump ||
          sunLumJump ||
          input.environmentEpoch !== reference.environmentEpoch ||
          isPhysical !== reference.physical;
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
      worldMode?: string;
      instanceCount?: number;
    }>
  ): Promise<void> {
    const priority = PipelineCompilationPriority.Background;
    const queue = PipelineCompilationQueue.forDevice(device);
    const bankCount = options.bankCount ?? activeGeometryBankCount(device);
    const queryStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world" },
      () =>
        GiSceneQuery.prewarm(device, true, false, priority, bankCount, {
          instanceCount: options.instanceCount,
        })
    );
    const wrfStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world", dependencies: queryStage.jobIds },
      () => WorldRadianceField.prewarm(device, options.physical, priority)
    );
    const probeStage = queue.trackStage(
      { caller: "GiRenderer.prewarmPipelines", phase: "gi-world", dependencies: wrfStage.jobIds },
      () => ScreenProbeGi.prewarm(device, options.physical, priority)
    );
    return Promise.all([queryStage.result, wrfStage.result, probeStage.result]).then(() => undefined);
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
      state = { camera: position, forward: [0, 0, -1] };
      this.views.set(input.view, state);
    }
    state.camera = position;
    // Camera nodes look along +Z of worldMatrix (see Camera.ts).
    state.forward = [camera.worldMatrix[8]!, camera.worldMatrix[9]!, camera.worldMatrix[10]!];
    if (this.primaryCommand !== input.command) {
      this.primaryCommand = input.command;
      this.primaryView = input.view;
    }
    const primary = this.primaryView === input.view;
    this.prepareOwners(input);

    const physical = input.physical !== null;
    const hasPhysicalIbl = physical && input.physical.ibl !== null;
    const wq = input.worldQuery;
    const response = this.lightingResponse(input);
    const override = this.oracleProbeOverride;

    if (this.diagnosticResetSerialPending) {
      this.diagnosticSerialOffset = input.frameIndex;
      this.diagnosticResetSerialPending = false;
    }
    const sampleFrameIndex =
      this.diagnosticSerialOffset !== null
        ? Math.max(0, input.frameIndex - this.diagnosticSerialOffset)
        : input.frameIndex;

    const worldReady =
      this.worldField !== null &&
      this.worldField.isReadyFor(physical, hasPhysicalIbl) &&
      wq !== null &&
      wq.ready &&
      wq.inlineQuery !== null &&
      wq.inlineQuery.shadowInlineReady;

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
    } else if (worldReady && this.screenProbes !== null && this.screenProbes.isReadyFor(physical, hasPhysicalIbl)) {
      const output = this.screenProbes.prepareView(input.view, input.width, input.height, this.lastFence);
      // Instant Frame-0 GI: WorldRadianceField voxelizes + injects direct + 3 bounce sweeps on Frame 0!
      computeReady = true;
      active = true;
      fade = 1;
      diffuse = output.diffuse;
      visibility = output.visibility;
      identity = output.identity;
      octFiltered = output.octFiltered;
      probeGeometry = output.probeGeometry;
      envDiffuse = output.envDiffuse;
      envVisibility = output.envVisibility;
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

  private prepareOwners(input: GiRendererFrameInput): void {
    const device = this.graphics.device;
    const queue = PipelineCompilationQueue.forDevice(device);
    const accounting = this.graphics.resource_accounting;
    const initialPhysical = input.physical !== null;
    const hasPhysicalIbl = initialPhysical && input.physical.ibl !== null;

    if (this.worldField === null && this.worldFieldPending === null) {
      this.worldFieldPending = queue
        .withScope({ caller: "GiRenderer.prepareOwners", phase: "gi-world" }, () =>
          WorldRadianceField.create(device, accounting, initialPhysical)
        )
        .then(
          (owner) => {
            if (this.stopped) {
              void owner.retire();
              return;
            }
            this.worldField = owner;
          },
          (error) => {
            this.failure = error;
          }
        )
        .finally(() => {
          this.worldFieldPending = null;
        });
    } else if (this.worldField !== null) {
      this.worldField.ensureMode(initialPhysical, hasPhysicalIbl);
    }

    if (this.screenProbes === null && this.screenProbesPending === null) {
      this.screenProbesPending = queue
        .withScope({ caller: "GiRenderer.prepareOwners", phase: "gi-world" }, () =>
          ScreenProbeGi.create(device, accounting, initialPhysical)
        )
        .then(
          (owner) => {
            if (this.stopped) {
              void owner.retire();
              return;
            }
            this.screenProbes = owner;
          },
          (error) => {
            this.failure = error;
          }
        )
        .finally(() => {
          this.screenProbesPending = null;
        });
    } else if (this.screenProbes !== null) {
      this.screenProbes.ensureMode(initialPhysical, hasPhysicalIbl);
    }

    if (this.lightGrid === null) {
      this.lightGrid = new GiLightGrid(device, accounting);
    }
  }

  encodePrimaryIncident(frame:GiRendererFrame,resources:Omit<PrimaryIncidentEncodeInput,"view"|"width"|"height"|"sunDirection"|"sunIrradiance"|"physical">):boolean {
    const input=frame.input;
    this.currentPrimaryIncidents.delete(input.view);
    const ok=this.screenProbes?.encodePrimaryIncident(frame.command,{...resources,view:input.view,width:input.width,height:input.height,
      sunDirection:input.sunDirection,sunIrradiance:input.sunIrradiance,physical:input.physical})===true;
    if(ok)this.currentPrimaryIncidents.set(input.view,{command:frame.command,texture:resources.output});
    return ok;
  }
  currentPrimaryIncident(frame:GiRendererFrame):GPUTexture|undefined {
    const it=this.currentPrimaryIncidents.get(frame.input.view);return it?.command===frame.command?it.texture:undefined;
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
      readonly gbufRt2?: GPUTexture;readonly closurePool?:GPUBuffer;
      readonly gbufFrameIndex?: number;
      readonly receiverRevisions?:{readonly buffer:GPUBuffer;readonly base:number;readonly capacity:number};
      readonly sunCsm?: {
        readonly constants: GPUBuffer;
        readonly atlasView: GPUTextureView;
        readonly compareSampler: GPUSampler;
      };
      readonly sunVsm?: unknown;
      readonly preExposureBuffer?: GPUBuffer;
      readonly prevPreExposureBuffer?: GPUBuffer;
      readonly surfaceWeather?: unknown;
      readonly needWorldSdf?: boolean;
      readonly sourceVisibilityEnabled?: boolean;
      readonly tanSunAngularRadius?: number;
      readonly sourceFog?: unknown;
      readonly sourceEnvironment?: unknown;
      readonly sourceMediumBounds?: unknown;
    }
  ): boolean {
    const command = frame.command;
    const input = frame.input;
    const wq = input.worldQuery;
    const rollback = {
      encodedSerial: this.encodedSerial,
      lastSceneRevision: this.lastSceneRevision,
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
        this.changeSources.restore(rollback.changeSources);
      },
      failed: () => {},
    });
    if (wq === null || this.stopped) {
      return false;
    }

    let forceBootstrapProbe = false;
    if (frame.primary && this.encodedSerial !== frame.serial) {
      this.encodedSerial = frame.serial;
      const view = this.views.get(input.view);
      const observed = wq.owner.currentDynamicSupport(command);
      this.dynamicClassifier = observed.classifier;
      const skipped = this.lastSceneRevision >= 0 && this.lastSceneRevision !== observed.previousRevision;
      const g3aStep = skipped
        ? { ...observed.step, requiresFullClear: true, maskDirty: true, recentMaskDirty: true }
        : observed.step;
      this.lastSceneRevision = observed.revision;

      const risk = wq.owner.prepareCurrentRisk(command);
      this.broadRiskPublication = risk;
      this.broadRiskPublicationReason = wq.owner.currentRiskReason;
      command.onAborted.addOne(() => {
        if (this.broadRiskPublication?.commandId === command.id) {
          this.broadRiskPublication = null;
        }
      });

      const generation = wq.ready ? wq.generation : null;
      const query = wq.inlineQuery;
      if (generation !== null && query !== null && this.worldField !== null && this.lightGrid !== null) {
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
        const lightSync = this.lightGrid.sync(input.lights, refCam, activeMaterials?.materials.lease.sources);
        const forceRevoxelize = events.clear || g3aStep.requiresFullClear;
        // The shared classifier already publishes the actual old/new swept bounds.
        // Refresh affected cascades in the same frame, never defer motion to a
        // camera-near 16-frame heartbeat or keep stale coarser geometry.
        const dirtyGeometryBounds = g3aStep.hasMacroOccluderMotion
          ? g3aStep.dirtyBoxes
          : undefined;
        // Camera cuts, autoExposure switches, and renderScale changes (input.resetHistory) only invalidate
        // screen-space temporal buffers — NEVER the 3D world-space radiance field or its textured albedos!
        const forceBootstrap =
          forceRevoxelize ||
          events.environment ||
          events.sunDirection ||
          events.sunIntensity ||
          lightSync.fullReset;
        forceBootstrapProbe=forceRevoxelize;
        const geometryBoxes=g3aStep.dirtyBoxes.filter(b=>(giDirtyBoxEventMask(b)&(GI_DIRTY_EVENT_TRANSFORM|GI_DIRTY_EVENT_MATERIAL))!==0);
        this.probeDirty={command,full:forceRevoxelize||(events.materials&&geometryBoxes.length===0),boxes:geometryBoxes,
          lightingChanged:forceBootstrap||events.localLights||events.materials||lightSync.changed};

        const hasSceneChange =
          forceBootstrap ||
          dirtyGeometryBounds !== undefined ||
          events.localLights ||
          events.materials ||
          lightSync.changed ||
          (events.geometry && !events.geometryLocal);

        const fieldEncoded = this.worldField.step(command, {
          query,
          referenceCamera: refCam,
          referenceForward: view?.forward,
          sunDirection: input.sunDirection,
          sunIrradiance: input.sunIrradiance,
          physical: input.physical,
          authoredEnvironment: input.authoredEnvironment,
          lightGrid: this.lightGrid.resources,
          lightCount: this.lightGrid.lightCount,
          actualMaterials:activeMaterials?.materials,acquireMaterialFeedback:activeMaterials?.acquireVtQueryFeedback,materialContentEpoch:activeMaterials?.contentRevision,
          frameIndex: frame.sampleFrameIndex,
          forceRevoxelize:forceRevoxelize||events.materials,
          dirtyGeometryBounds,directLightDirtyBounds:lightSync.dirtyBoxes,forceDirectRefresh:forceBootstrap||lightSync.fullReset||events.sunDirection||events.sunIntensity||events.environment,forceMaterialRefresh:events.materials,
          forceBootstrap,
          hasSceneChange,
          sunCsm: resources.sunCsm,
          gbuf:
            resources.gbufRt0 !== undefined && resources.gbufRt2 !== undefined
              ? {
                  camera: resources.camera,
                  depth: resources.depth,
                  rt0: resources.gbufRt0,
                  rt2: resources.gbufRt2,identity:resources.instanceId,primaryIncident:this.currentPrimaryIncident(frame),closurePool:resources.closurePool,
                  width: input.width,
                  height: input.height,
                  frameIndex: resources.gbufFrameIndex ?? 0,
                }
              : undefined,
        });
        if (!fieldEncoded) {
          // A compiled PSO is not a produced world field. Keep the failure visible and
          // retry the current state rather than qualifying a stale producer.
          this.worldField.requestFullReset();
        }
      }
    }

    if (
      frame.computeReady &&
      this.oracleProbeOverride === null &&
      this.screenProbes !== null &&
      this.worldField !== null &&wq.inlineQuery!==null&&
      resources.nearest !== undefined
    ) {
      const camMat = input.view.camera.camera.worldMatrix;
      return this.screenProbes.encode(command, {
        view: input.view,
        width: input.width,
        height: input.height,
        frameIndex: frame.sampleFrameIndex,
        resetHistory: frame.resetHistory || forceBootstrapProbe,
        lightingResponse:this.probeDirty?.command===command&&this.probeDirty.lightingChanged?1:frame.lightingResponse,
        geometryDirty:this.probeDirty?.command===command?this.probeDirty:undefined,receiverRevisions:resources.receiverRevisions,
        viewProjectionMatrix: input.view.camera.camera.viewProjectionMatrix,
        cameraPosition: [camMat[12]!, camMat[13]!, camMat[14]!],
        depth: resources.depth,
        nearest: resources.nearest,
        camera: resources.camera,
        gbufRt2: resources.gbufRt2,gbufRt0:resources.gbufRt0,instanceId:resources.instanceId,closurePool:resources.closurePool,primaryIncident:this.currentPrimaryIncident(frame),
        gbufFrameIndex: resources.gbufFrameIndex,
        worldField: this.worldField,query:wq.inlineQuery,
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

  get reflectionWorldFallback(): null {
    return null;
  }

  setOracleHooks(hooks: {
    readonly probeOverride?: {
      readonly diffuse: GPUTexture;
      readonly visibility: GPUTexture;
      readonly identity: GPUTexture;
    } | null;
    readonly encodeHook?: unknown;
  }): void {
    if ("probeOverride" in hooks) {
      this.oracleProbeOverride = hooks.probeOverride ?? null;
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
    this.screenProbes?.releaseView(view, fence);
    this.retireView(view);
  }

  resetDiagnosticState(): void {
    if (this.stopped) {
      return;
    }
    this.worldField?.requestFullReset();
    this.screenProbes?.resetDiagnosticState();
    this.diagnosticResetSerialPending = true;
    this.responseUntil = -1;
    this.responseFrame = -1;
    this.lightingReference = null;
  }

  get oracleWorldState(): {
    readonly generation: NonNullable<WorldSceneQuery["generation"]>;
    readonly worldSdf: null;
    readonly surfaceCache: null;
    readonly worldRadianceField: WorldRadianceField | null;
    readonly sceneSurfaceDemand: null;
    readonly broadProduction: GiRenderer["broadProductionReceipt"];
    readonly materials: WorldSceneQuery["materials"];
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
      worldSdf: null,
      surfaceCache: null,
      worldRadianceField: this.worldField,
      sceneSurfaceDemand: null,
      broadProduction: this.broadProductionReceipt,
      materials: wq?.materials ?? null,
      screenProbes: null,
      resetDiagnosticState: () => this.resetDiagnosticState(),
      vtFeedback: {
        attempted: 0,
        succeeded: 0,
        threw: 0,
        lastError: null,
        firstSuccessFrame: null,
      },
    };
  }

  async readActualAngularWork():Promise<unknown[]>{return this.screenProbes?.readActualAngularWork()??[];}
  get cost() {
    const wq = this.worldQuery();
    const generation = wq?.generation ?? null;
    const wqSnap = wq?.currentSnapshot ?? null;
    return Object.freeze({
      profile: this.settings.profile,
      worldReady:
        this.worldField !== null &&
        this.worldField.hasPublishedField &&
        wqSnap !== null &&
        wqSnap.ready &&
        wqSnap.inlineQuery !== null &&
        generation !== null,
      capacityFailure: null,
      views: this.views.size,
      screens: this.screenProbes?.viewCount ?? 0,
      worldBytes: (wq?.byteLength ?? 0) + (this.worldField?.byteLength ?? 0),
      screenBytes: this.screenProbes?.byteLength ?? 0,
      buildBacklog: null,
      leaseGeneration: generation?.serial ?? 0,
      leaseDomain: generation?.domain ?? null,
      leaseSupport: generation?.support ?? null,
      worldEpoch: this.changeSources.sunEpoch,
      worldUpdates: this.worldField?.steps ?? 0,
      wrfGeometryRefresh: this.worldField?.geometryRefreshEvidence ?? null,
      epochCycles: 0,
      probesPerUpdate: this.screenProbes?.ready ? this.screenProbes.probeCount : 0,
      viewSnapshot: false,
      viewSerial: -1,
      changeCounters: this.lastChangeCounters,
      worldSdf: null,
      surfaceCache: null,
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
    const worldField = this.worldField;
    const screenProbes = this.screenProbes;
    const lightGrid = this.lightGrid;
    this.worldField = null;
    this.screenProbes = null;
    this.lightGrid = null;
    this.broadRiskPublication = null;
    const replaced = this.retireAfterSubmit.splice(0);
    this.primaryView = null;
    this.primaryCommand = null;
    const destroy = async () => {
      for (const release of replaced) {
        await release();
      }
      await screenProbes?.retire();
      await worldField?.retire();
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
