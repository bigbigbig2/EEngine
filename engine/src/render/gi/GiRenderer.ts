import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUViewContext } from "../ViewContext.js";
import type { GlobalIlluminationSettings } from "./GlobalIlluminationSettings.js";
import { GiChangeSources, type GiChangeCounters } from "./GiChangeSources.js";
import { GiDynamicClassifier } from "./GiDynamicClassifier.js";
import { GiLightGrid } from "./GiLightGrid.js";
import {
  GI_LEASE_MAX_BYTES_PERFORMANCE,
  GI_LEASE_MAX_BYTES_QUALITY,
  GiSceneLease,
  type GiSceneGeneration
} from "./GiSceneLease.js";
import { GiSceneMaterials } from "./GiSceneMaterials.js";
import { GiSceneQuery } from "./GiSceneQuery.js";
import { GiRoughSpecular } from "./GiRoughSpecular.js";
import { GiScreenProbes } from "./GiScreenProbes.js";
import { GiSurfaceCache } from "./GiSurfaceCache.js";
import { GiWorldRadianceCache } from "./GiWorldRadianceCache.js";
import { GiWorldSdf } from "./GiWorldSdf.js";
import {
  GI_SCREEN_PROBE_GEOMETRY_BYTES,
  giScreenProbeGrid,
  giScreenProbeOctSize
} from "../../shaders/gi/gi_screen_probe.js";
import { PipelineCompilationPriority } from "../../gpu/PipelineCompilationQueue.js";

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
}

/** FrameProgram binding of the `indirect-diffuse` producer for one View. */
export interface GiRendererFrame {
  readonly owner: GiRenderer;
  readonly command: GPUCommandContext;
  /** G1/G2 transitional state: always false until the screen probe + World surface cache
   * (G2) is wired in. The frame then binds a neutral D (alpha 0: Native keeps diffuse
   * IBL) — the approved transitional product (design doc §6.1 "先删后建"). */
  readonly active: boolean;
  /** Probe grid SH-L1 first 8 f16 coefficients (rgba32uint, binding 17, design §3.4). */
  readonly diffuse: GPUTexture;
  /** Probe grid SH-L1 last 4 f16 coefficients + skyVis/confidence/reactivity (rgba32uint, binding 18). */
  readonly visibility: GPUTexture;
  /** Probe grid metadata: oct normal (rg), linear view depth (b), valid bit (a) (rgba16float, binding 19). */
  readonly identity: GPUTexture;
  /** Spatially-filtered directional probe octahedral radiance (1024x linear Rec.709, a=skyVis or <0 Unknown, binding 27). */
  readonly octFiltered: GPUTexture;
  /** Screen probe geometry buffer (world position/depth + normal/valid, binding 28). */
  readonly probeGeometry: GPUBuffer;
  readonly serial: number;
  readonly primary: boolean;
  readonly resetHistory: boolean;
  /** 0 = steady, 1 = fast initial lighting/cold-start response, 2 = multi-bounce settle response. */
  readonly lightingResponse: 0 | 1 | 2;
  readonly input: GiRendererFrameInput;
}

interface ViewState {
  camera: readonly [number, number, number];
  forward: readonly [number, number, number];
}

const LIGHTING_EVENT_DEGREES = 5;
const LIGHTING_EVENT_LUMINANCE = 0.2;
/** Two-stage lighting response window: frames 0..9 fast track (stage 1), frames 10..35 settle
 * multi-bounce SurfaceCache + WRC + screen-probe updates before handing off to steady EMA (stage 2). */
const LIGHTING_RESPONSE_FAST_FRAMES = 10;
const LIGHTING_RESPONSE_FRAMES = 36;
/** Coarse SDF clipmap half-radius per profile (design §3.6 docking table); also sizes the
 * GiSceneLease geometry window until G1's World SDF compose reads this itself. */
const COARSE_HALF: Readonly<Record<GlobalIlluminationSettings["profile"], number>> =
  Object.freeze({ performance: 32, quality: 40 });

/**
 * Production GI owner for one scene world and device epoch: the only producer of
 * FrameProgram `indirect-diffuse`.
 *
 * Transitional state (G1 in progress, design doc `docs/design/eengine-gi-surface-cache-2026-11.md`):
 * the legacy volumetric probe field and View gather (B1) have been retired. The World
 * sparse SDF and surface radiance cache (G1) and the screen probe consumer (G2) are not
 * built yet, so every frame binds a neutral D and World never does any GI compute. The
 * geometry lease (GiSceneLease) and Native hit materials (GiSceneMaterials) are kept
 * live and current across serials — they are reused unchanged by G1's cell birth queries.
 * `GiChangeSources` tracks each change source's own key (anchor A1) so G1 can consume it
 * directly instead of re-deriving a merged epoch key.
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
  private materialsPending: Promise<void> | null = null;
  private materialLease: { release(): void } | null = null;
  /** Query VT channel for VT-sampled GI materials: prepared once, demand held until retire. */
  private queryDemandPending: Promise<void> | null = null;
  private releaseQueryDemand: (() => void) | null = null;
  /** G1 step 2: world sparse SDF composition owner. Created lazily once the device is
   * known; composes tiles but is never read by anything (G1 steps 3-4 are not built). */
  private worldSdf: GiWorldSdf | null = null;
  private worldSdfPending: Promise<void> | null = null;
  /** G1 step 4: World surface radiance cache owner. Created lazily on the same pattern as
   * `worldSdf`. Once created, `encode()` calls `step()` every primary-View serial: cells
   * can now actually be born, updated and read ready via the shared `gi_world_radiance`
   * entry (anchor A2). `frame.active` still stays false (G2's screen probe, the only thing
   * that would feed the cache fresh queries from a View, is not built) — so until G2 lands,
   * nothing ever calls `gi_world_radiance` to create a cell's first entry, and the cache
   * stays empty in practice even though every pass below runs correctly on an empty table.
   * This is the expected G1/G2 module boundary (design §3.2's "创建" is a View-or-World
   * joint responsibility), not a step 4 gap. */
  private surfaceCache: GiSurfaceCache | null = null;
  private surfaceCachePending: Promise<void> | null = null;
  private worldRadianceCache: GiWorldRadianceCache | null = null;
  private worldRadianceCachePending: Promise<void> | null = null;
  private screenProbes: GiScreenProbes | null = null;
  private screenProbesPending: Promise<void> | null = null;
  private roughSpecular: GiRoughSpecular | null = null;
  private roughSpecularPending: Promise<void> | null = null;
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
  } | null = null;
  private responseUntil = -1;
  private responseFrame = -1;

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
      const reference = this.lightingReference;
      let event = false;
      if (reference !== null) {
        const d = input.sunDirection, e = reference.direction;
        const cosine = Math.min(1, Math.max(-1, d[0] * e[0] + d[1] * e[1] + d[2] * e[2]));
        event = (Math.acos(cosine) * 180) / Math.PI > LIGHTING_EVENT_DEGREES ||
          Math.abs(luminance - reference.luminance) > LIGHTING_EVENT_LUMINANCE * Math.max(luminance, reference.luminance) ||
          input.lightEpoch !== reference.lightEpoch || input.environmentEpoch !== reference.environmentEpoch;
      }
      if (reference === null || event) {
        this.lightingReference = { direction: [...input.sunDirection] as [number, number, number], luminance,
          lightEpoch: input.lightEpoch, environmentEpoch: input.environmentEpoch };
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
    options: Readonly<{ profile: GlobalIlluminationSettings["profile"]; physical: boolean }>
  ): Promise<void> {
    const octSize = giScreenProbeOctSize(options.profile);
    const priority = PipelineCompilationPriority.Background;
    return Promise.all([
      GiWorldSdf.prewarm(device, priority),
      GiSurfaceCache.prewarm(device, options.physical, priority),
      GiWorldRadianceCache.prewarm(device, options.physical, priority),
      GiScreenProbes.prewarm(device, { octSize, physical: options.physical }, priority),
      GiRoughSpecular.prewarm(device, options.physical, priority),
      // Pre-warm the uncached direct-bank trace shader (large scenes like Bistro exceed
      // the 48 MiB decoded triangle cache budget and select uncached tracing at lease build).
      GiSceneQuery.prewarm(device, false, false, priority),
    ]).then(() => undefined);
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
      state = { camera: position, forward: [0, 0, -1] };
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
    const worldStreaming = this.worldSdf !== null && this.worldSdf.initialStreaming;
    const lightStage = this.lightingResponse(input);
    const response: 0 | 1 | 2 = lightStage !== 0 ? lightStage : worldStreaming ? 1 : 0;
    const override = this.oracleProbeOverride;
    const physical = input.physical !== null;
    const worldReady =
      this.worldSdf !== null &&
      this.worldSdf.ready &&
      this.surfaceCache !== null &&
      this.surfaceCache.isReadyFor(physical) &&
      this.materialsOwner !== null &&
      this.lease?.generation !== null &&
      this.worldSdf.instanceOverflowGenerations === 0;
    let active = false;
    let diffuse = this.neutralSh0;
    let visibility = this.neutralSh1;
    let identity = this.neutralMeta;
    let octFiltered = this.neutralOctFiltered;
    let probeGeometry = this.neutralProbeGeometry;
    if (override !== null) {
      active = true;
      diffuse = override.diffuse;
      visibility = override.visibility;
      identity = override.identity;
    } else if (worldReady && this.screenProbes !== null && this.screenProbes.isReadyFor(this.settings.profile, physical)) {
      const output = this.screenProbes.prepareView(
        input.view,
        input.width,
        input.height,
        this.settings.profile,
        this.lastFence
      );
      active = true;
      diffuse = output.diffuse;
      visibility = output.visibility;
      identity = output.identity;
      octFiltered = output.octFiltered;
      probeGeometry = output.probeGeometry;
    }
    return Object.freeze({
      owner: this,
      command: input.command,
      active,
      diffuse,
      visibility,
      identity,
      octFiltered,
      probeGeometry,
      serial: input.frameIndex,
      primary,
      resetHistory: input.resetHistory,
      lightingResponse: response,
      input
    });
  }

  /** Starts background creation of the geometry lease and Native hit materials. Both are
   * kept live across serials even though G1/G2 have no consumer for them yet: they are
   * reused unchanged by the World SDF compose and cell-birth exact queries. */
  private prepareOwners(input: GiRendererFrameInput): void {
    const device = this.graphics.device;
    const accounting = this.graphics.resource_accounting;
    const initialPhysical = input.physical !== null;
    const initialOctSize = giScreenProbeOctSize(this.settings.profile);
    this.lease ??= new GiSceneLease(device, this.graphics.gpu_scene, accounting, this.streaming);
    if (this.worldSdf === null && this.worldSdfPending === null) {
      this.worldSdfPending = GiWorldSdf.create(device, accounting).then((owner) => {
        if (this.stopped) { void owner.retire(); return; }
        this.worldSdf = owner;
      }, (error) => { this.failure = error; }).finally(() => { this.worldSdfPending = null; });
    }
    if (this.surfaceCache === null && this.surfaceCachePending === null) {
      this.surfaceCachePending = GiSurfaceCache.create(device, accounting, initialPhysical).then((owner) => {
        if (this.stopped) { void owner.retire(); return; }
        this.surfaceCache = owner;
      }, (error) => { this.failure = error; }).finally(() => { this.surfaceCachePending = null; });
    }
    if (this.worldRadianceCache === null && this.worldRadianceCachePending === null) {
      this.worldRadianceCachePending = GiWorldRadianceCache.create(device, accounting, initialPhysical).then((owner) => {
        if (this.stopped) { void owner.retire(); return; }
        this.worldRadianceCache = owner;
      }, (error) => { this.failure = error; }).finally(() => { this.worldRadianceCachePending = null; });
    }
    if (this.screenProbes === null && this.screenProbesPending === null) {
      this.screenProbesPending = GiScreenProbes.create(device, accounting, {
        octSize: initialOctSize,
        physical: initialPhysical,
      }).then((owner) => {
        if (this.stopped) { void owner.retire(); return; }
        this.screenProbes = owner;
      }, (error) => { this.failure = error; }).finally(() => { this.screenProbesPending = null; });
    }
    if (this.roughSpecular === null && this.roughSpecularPending === null) {
      this.roughSpecularPending = GiRoughSpecular.create(device, accounting, initialPhysical).then((owner) => {
        if (this.stopped) { void owner.retire(); return; }
        this.roughSpecular = owner;
      }, (error) => { this.failure = error; }).finally(() => { this.roughSpecularPending = null; });
    }
    if (this.lightGrid === null) {
      this.lightGrid = new GiLightGrid(device, accounting);
    }
    const native = input.runtime.nativeMaterials;
    const revision = native?.revision ?? 0;
    const contentRevision = native?.giContentRevision ?? revision;
    const identity = native?.identity ?? -1;
    const materialsStale = revision !== this.materialsRevision || identity !== this.materialsIdentity;
    if (native !== null && native !== undefined && revision !== 0 && materialsStale &&
      this.materialsPending === null) {
      // The material lease is admitted in the frame command that publishes it.
      const lease = native.retainGiResources(input.command);
      this.materialsPending = GiSceneMaterials.create(device, lease, native.buildGiMaterialSources(lease),
        MATERIAL_ENTRIES, MATERIAL_BYTES).then((materials) => {
        if (this.stopped) { void materials.retire(); lease.release(); return; }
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
      }, (error) => { lease.release(); this.failure = error; }).finally(() => { this.materialsPending = null; });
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
  }): void {
    void resources;
    const command = frame.command;
    const input = frame.input;
    const lease = this.lease;
    // World CPU state before this frame: restored when the command aborts, so change-source
    // counters only count frames that reached the queue.
    const rollback = { encodedSerial: this.encodedSerial, lastSceneRevision: this.lastSceneRevision, changeSources: this.changeSources.save() };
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
        this.changeSources.restore(rollback.changeSources);
      },
      failed: () => {}
    });
    if (lease === null || this.stopped) return;
    if (frame.primary && this.encodedSerial !== frame.serial) {
      this.encodedSerial = frame.serial;
      const view = this.views.get(input.view);
      // G3a: read GpuScene's bounded CPU change log before lease.frame so non-structural
      // patches refresh in-place without regenerating leases or clearing the entire cache.
      const gpuScene = this.graphics.gpu_scene;
      const sceneRevNow = gpuScene.queryBindingsReadable(command)
        ? gpuScene.queryBindings(command).contentRevision
        : this.lastSceneRevision;
      const g3aChanges =
        this.lastSceneRevision >= 0 && sceneRevNow > this.lastSceneRevision
          ? gpuScene.changesSince(this.lastSceneRevision)
          : { kind: "ok" as const, fromRevision: sceneRevNow, toRevision: sceneRevNow, entries: [] };
      const g3aStep = this.dynamicClassifier.observe(frame.serial, g3aChanges);
      this.lastSceneRevision = sceneRevNow;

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
        const events = this.changeSources.observe({
          sunDirection: input.sunDirection,
          sunIrradiance: input.sunIrradiance,
          environmentEpoch: input.environmentEpoch,
          physical: input.physical !== null,
          lightEpoch: input.lightEpoch,
          materialIdentity: this.materialsIdentity,
          materialRevision: this.materialsContentRevision,
          contentRevision: generation.source.currentContentRevision,
          leaseSerial: generation.serial,
          localGeometryOnly: !g3aStep.requiresFullClear && g3aStep.needsInPlaceRefresh
        });
        this.lastChangeCounters = this.changeSources.counters;

        const refCam = view?.camera ?? [0, 0, 0];
        const worldSdf = this.worldSdf;
        const surfaceCache = this.surfaceCache;
        const materials = this.materialsOwner;

        if (g3aStep.maskDirty) {
          worldSdf?.setDynamicMask(this.dynamicClassifier.dynamicMask);
          surfaceCache?.setDynamicMask(this.dynamicClassifier.dynamicMask);
        }
        if (!events.clear && g3aStep.dirtyBoxes.length > 0) {
          worldSdf?.invalidateBoxes(g3aStep.dirtyBoxes);
        }
        worldSdf?.compose(command, generation, input.products, refCam, view?.forward);

        const lightSync = this.lightGrid?.sync(input.lights, refCam) ?? { changed: false, fullReset: false, dirtyBoxes: [] };

        if (surfaceCache !== null && worldSdf !== null && materials !== null) {
          const wrc = this.worldRadianceCache;
          if (events.clear) {
            surfaceCache.invalidateFull(command);
            wrc?.invalidateFull(command);
          } else {
            if (events.environment || events.sunDirection || events.sunIntensity) {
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
              wrc?.setDirtyBoxes(combinedBoxes);
            } else {
              wrc?.setDirtyBoxes([]);
            }
          }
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
          const worldLightingResponse: 0 | 1 | 2 = input.frameIndex < this.responseUntil
            ? (this.responseUntil - input.frameIndex > LIGHTING_RESPONSE_FRAMES - LIGHTING_RESPONSE_FAST_FRAMES ? 1 : 2)
            : 0;
          surfaceCache.step(command, generation, {
            query: generation.query,
            materials,
            worldSdf,
            referenceCamera: refCam,
            sunDirection: input.sunDirection,
            sunIrradiance: input.sunIrradiance,
            sunEpoch: this.changeSources.sunEpoch,
            physical: input.physical,
            authoredEnvironment: input.authoredEnvironment,
            frameIndex: frame.serial,
            lightingResponse: worldLightingResponse,
            lightGrid: this.lightGrid?.resources,
            feedback
          });
          if (wrc !== null && wrc.ready) {
            wrc.step(command, {
              worldSdf,
              surfaceCache,
              referenceCamera: refCam,
              physical: input.physical,
              authoredEnvironment: input.authoredEnvironment,
              frameIndex: frame.serial,
              lightingResponse: worldLightingResponse,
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
      frame.active &&
      this.oracleProbeOverride === null &&
      this.screenProbes !== null &&
      this.worldSdf !== null &&
      this.surfaceCache !== null &&
      resources.nearest !== undefined
    ) {
      this.screenProbes.encode(command, {
        view: input.view,
        width: input.width,
        height: input.height,
        profile: this.settings.profile,
        frameIndex: frame.serial,
        resetHistory: frame.resetHistory,
        lightingResponse: frame.lightingResponse,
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
        worldSdf: this.worldSdf,
        surfaceCache: this.surfaceCache,
        worldRadianceCache: this.worldRadianceCache,
        physical: input.physical,
        authoredEnvironment: input.authoredEnvironment,
        wind: this.graphics.globalWind.bindings,
      });
    }
  }

  /** Captures post-NativeSurface HDR lit color for next frame's Pass 2B2 screen-hit shading. */
  encodeCaptureLit(
    frame: GiRendererFrame,
    resources: {
      readonly litColor: GPUTexture;
      readonly depth: GPUTexture;
      readonly instanceId?: GPUTexture;
      readonly visibility?: GPUTexture;
      readonly preExposure: GPUBuffer;
    } | null
  ): void {
    if (!frame.active || this.oracleProbeOverride !== null || this.screenProbes === null) {
      return;
    }
    this.screenProbes.encodeCaptureLit(frame.command, {
      view: frame.input.view,
      source: resources,
    });
  }

  /** True when G4a rough-specular fallback pipelines and World GI owners are live. */
  get roughSpecularReady(): boolean {
    return (
      !this.stopped &&
      this.roughSpecular !== null &&
      this.roughSpecular.ready &&
      this.worldSdf !== null &&
      this.worldSdf.ready &&
      this.surfaceCache !== null &&
      this.surfaceCache.ready
    );
  }

  /** G4a: encodes SSSR-miss rough-specular fallback between SSSR intersect and temporal. */
  encodeRoughSpecularFallback(
    encoder: GPUCommandEncoder,
    frame: GiRendererFrame,
    params: {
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
  ): void {
    if (!this.roughSpecularReady || !frame.active) return;
    this.roughSpecular!.encode(encoder, {
      ...params,
      frameIndex: frame.serial,
      profile: this.settings.profile,
      probeSh0: frame.diffuse,
      probeSh1: frame.visibility,
      probeMeta: frame.identity,
      worldSdf: this.worldSdf!,
      surfaceCache: this.surfaceCache!,
      worldRadianceCache: this.worldRadianceCache,
      physical: frame.input.physical,
      authoredEnvironment: frame.input.authoredEnvironment,
    });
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

  /** Test-only hook (G1 step 5's `gi-sdf-trace` Sponza oracle): the live lease generation
   * (exact/coverage-error query, ground truth for a precise first-hit comparison) and the
   * World SDF owner's tracing resources (fine/coarse page tables + atlases), once both
   * exist. No production code path reads this getter. */
  get oracleWorldState(): { readonly generation: GiSceneGeneration; readonly worldSdf: GiWorldSdf;
    readonly surfaceCache: GiSurfaceCache | null; readonly worldRadianceCache: GiWorldRadianceCache | null;
    readonly materials: GiSceneMaterials | null;
    readonly screenProbes: GiScreenProbes | null;
    readonly vtFeedback: { readonly attempted: number; readonly succeeded: number; readonly threw: number;
      readonly lastError: string | null; readonly firstSuccessFrame: number | null } } | null {
    const generation = this.lease?.generation ?? null;
    if (generation === null || this.worldSdf === null) return null;
    return {
      generation,
      worldSdf: this.worldSdf,
      surfaceCache: this.surfaceCache,
      worldRadianceCache: this.worldRadianceCache,
      materials: this.materialsOwner,
      screenProbes: this.screenProbes,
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
        this.worldSdf.instanceOverflowGenerations === 0,
      capacityFailure:
        this.worldSdf !== null && this.worldSdf.instanceOverflowGenerations > 0
          ? "instance-limit-overflow"
          : null,
      views: this.views.size,
      screens: this.screenProbes?.viewCount ?? 0,
      worldBytes:
        (generation?.query.byteLength ?? 0) +
        (this.materialsOwner?.byteLength ?? 0) +
        (this.worldSdf?.byteLength ?? 0) +
        (this.worldRadianceCache?.byteLength ?? 0),
      screenBytes: this.screenProbes?.byteLength ?? 0,
      buildBacklog: this.worldSdf?.diagnostics.backlog ?? null,
      leaseGeneration: generation?.serial ?? 0,
      leaseDomain: generation?.domain ?? null,
      worldEpoch: this.changeSources.sunEpoch,
      worldUpdates: this.surfaceCache?.diagnostics.steps ?? 0,
      epochCycles: 0,
      probesPerUpdate: this.screenProbes?.ready ? giScreenProbeGrid(1920, 1080).count : 0,
      viewSnapshot: false,
      viewSerial: -1,
      // Anchor A1 change-source counters (diagnostics; no GI consumer yet).
      changeCounters: this.lastChangeCounters,
      // G1 step 2 diagnostics (world SDF composition; see GiWorldSdf.diagnostics for detail).
      worldSdf: this.worldSdf?.diagnostics ?? null,
      // G1 step 4 diagnostics (surface cache birth/update/invalidate counters).
      surfaceCache: this.surfaceCache?.diagnostics ?? null,
      // G6-W diagnostics (sparse World Radiance Cache).
      worldRadianceCache: this.worldRadianceCache?.diagnostics ?? null,
      // G3a / G3b diagnostics (dynamic classification & World local light grid).
      dynamicClassifier: Object.freeze({
        dynamicCount: this.dynamicClassifier.dynamicCount,
        promotions: this.dynamicClassifier.promotions,
        demotions: this.dynamicClassifier.demotions,
        dirtyBoxMerges: this.dynamicClassifier.dirtyBoxMerges,
      }),
      lightGrid: this.lightGrid === null ? null : Object.freeze({
        lightCount: this.lightGrid.lightCount,
        globalCount: this.lightGrid.globalCount,
        pageOverflows: this.lightGrid.pageOverflows,
        globalOverflows: this.lightGrid.globalOverflows,
        rebuilds: this.lightGrid.rebuilds,
      }),
      roughSpecular: this.roughSpecular === null ? null : Object.freeze({
        ready: this.roughSpecular.ready,
        dispatches: this.roughSpecular.dispatches,
        bytes: this.roughSpecular.byteLength,
      })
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
      surfaceCache = this.surfaceCache, worldRadianceCache = this.worldRadianceCache,
      screenProbes = this.screenProbes, lightGrid = this.lightGrid, roughSpecular = this.roughSpecular;
    this.lease = null;
    this.materialsOwner = null;
    this.materialLease = null;
    this.worldSdf = null;
    this.surfaceCache = null;
    this.worldRadianceCache = null;
    this.screenProbes = null;
    this.lightGrid = null;
    this.roughSpecular = null;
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
      await roughSpecular?.retire();
      await screenProbes?.retire();
      await worldRadianceCache?.retire();
      await worldSdf?.retire();
      await surfaceCache?.retire();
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

const MATERIAL_ENTRIES = 16384;
const MATERIAL_BYTES = 10 * 1024 * 1024;
