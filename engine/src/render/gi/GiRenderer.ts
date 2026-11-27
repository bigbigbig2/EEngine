import { nativeComputeScopeWrites } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import { GI_VIEW_QUERY_LIMIT } from "../../shaders/gi/gi_view_gather.js";
import { GI_WORLD_GRID, GI_WORLD_LEVELS, GI_WORLD_PROBES, giWorldLattice } from "../../shaders/gi/gi_world_field.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUViewContext } from "../ViewContext.js";
import type { GlobalIlluminationSettings } from "./GlobalIlluminationSettings.js";
import { GiSceneLease } from "./GiSceneLease.js";
import { GiSceneMaterials } from "./GiSceneMaterials.js";
import { GiViewGather } from "./GiViewGather.js";
import { GiWorldField } from "./GiWorldField.js";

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
}

/** FrameProgram binding of the `indirect-diffuse` producer for one View. */
export interface GiRendererFrame {
  readonly owner: GiRenderer;
  readonly command: GPUCommandContext;
  /** False until the world field, scene query generation and materials are live; the
   * frame then binds a neutral D (alpha 0: Native keeps diffuse IBL). */
  readonly active: boolean;
  /** Half-resolution D (rgb, a = view depth) consumed by Native Surface. */
  readonly diffuse: GPUTexture;
  /** r sky visibility, g reactivity, b high-risk flag, a gathered confidence. */
  readonly visibility: GPUTexture;
  /** Winner key of each gathered tile (Native matches its own receiver). */
  readonly identity: GPUTexture | null;
  /** Kept for the FrameGraph contract; B1 reads no camera HDR (neutral 1x1). */
  readonly radiance: GPUTexture;
  readonly serial: number;
  readonly primary: boolean;
  readonly resetHistory: boolean;
  readonly lightingResponse: boolean;
  readonly input: GiRendererFrameInput;
}

interface ViewState {
  gather: GiViewGather | null;
  pending: Promise<void> | null;
  camera: readonly [number, number, number];
  forward: readonly [number, number, number];
}

/** Level-0 probe spacing (approved B1 revision: 4-level 8³ clipmap from 0.5 m). */
const SPACING = 0.5;
/** Half extent of the coarsest clipmap level: the geometry lease window. */
const COARSE_HALF = (GI_WORLD_GRID - 1) * 0.5 * SPACING * 2 ** (GI_WORLD_LEVELS - 1);
const LIGHTING_EVENT_DEGREES = 5;
const LIGHTING_EVENT_LUMINANCE = 0.2;
const LIGHTING_RESPONSE_FRAMES = 32;
/** Devtools scope of each B1 GI stage (NativeScopeCatalog 316–331); MASK sub-steps share one scope. */
const GI_STAGE_SCOPES: Readonly<Record<string, number>> = Object.freeze({
  gi_generate_primary: 316, "primary query": 317, material: 319, gi_generate_lighting: 320, "lighting query": 321,
  gi_resolve_lighting: 323, gi_integrate_world: 324, gi_relocate_probes: 325, certificate: 326,
  "view gather": 327, "view choose links": 328, "view link query": 329, "view publish links": 331
});
const GI_MASK_SCOPES: Readonly<Record<string, number>> = Object.freeze({ primary: 318, lighting: 322, "view link": 330 });

function giScopeWrites(command: GPUCommandContext, stage: string): GPUComputePassTimestampWrites | undefined {
  const direct = GI_STAGE_SCOPES[stage];
  if (direct !== undefined) return nativeComputeScopeWrites(command, direct);
  const mask = /^(.*) (coverage|mask|continuation|second coverage)$/.exec(stage);
  const scope = mask === null ? undefined : GI_MASK_SCOPES[mask[1]!];
  return scope === undefined ? undefined : nativeComputeScopeWrites(command, scope);
}
const MATERIAL_ENTRIES = 16384;
const MATERIAL_BYTES = 10 * 1024 * 1024;

/**
 * Production GI owner (B1: world-space probe field + low-rate View gather) for one scene
 * world and device epoch: the only producer of FrameProgram `indirect-diffuse`.
 *
 * Frames never wait. The primary View's frame advances the clipmap-domain geometry lease
 * (GiSceneLease), then encodes one budgeted World field update per serial; every View
 * gathers the same published snapshot with probabilistic visibility and budgeted
 * high-risk short segments. Until a scene generation, materials and the field are live,
 * frames bind a neutral D. World never reads camera HDR.
 */
export class GiRenderer {
  private readonly views = new Map<GPUViewContext, ViewState>();
  private field: GiWorldField | null = null;
  /** Lattice of the latest World update (diagnostics and oracles). */
  lattice: readonly number[] | null = null;
  private fieldPending: Promise<void> | null = null;
  private lease: GiSceneLease | null = null;
  private materialsOwner: GiSceneMaterials | null = null;
  private materialsRevision = -1;
  private materialsPending: Promise<void> | null = null;
  private materialLease: { release(): void } | null = null;
  /** Query VT channel for VT-sampled GI materials: prepared once, demand held until retire. */
  private queryDemandPending: Promise<void> | null = null;
  private releaseQueryDemand: (() => void) | null = null;
  private environment: GPUTexture;
  private environmentView: GPUTextureView;
  private readonly neutral: GPUTexture;
  private readonly handles: ResourceHandle[] = [];
  private encodedSerial = -1;
  private epoch = 0;
  private epochKey = "";
  /** Lighting/environment part of the epoch key: an epoch that changes only the lease generation seeds. */
  private epochLightingKey = "";
  /** The current epoch seeds its first committed update from the previous epoch's snapshot. */
  private seedPending = false;
  /** Probe lattice of the current epoch (fixed until the next epoch). */
  private epochLattice: [number, number, number, number] | null = null;
  /** Whether the latest View gather read a published World snapshot, and its serial. */
  private viewSnapshot = false;
  private viewSerial = -1;
  private stopped = false;
  private failure: unknown;
  private lastFence: Promise<void> = Promise.resolve();
  private retirement: Promise<void> = Promise.resolve();
  private updates = 0;
  /** Field updates committed in the current epoch (one lattice cycle = probes / budget). */
  private epochUpdates = 0;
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
    const texture = (label: string): GPUTexture => {
      const value = device.createTexture({ label, size: [1, 1], format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      this.handles.push(graphics.resource_accounting.created(
        { kind: "texture", category: "resident", owner: "GI/neutral", label, bytes: 8 }, value));
      return value;
    };
    this.neutral = texture("GI/neutral indirect diffuse");
    this.environment = texture("GI/neutral environment");
    this.environmentView = this.environment.createView();
    const weak = new WeakRef(this);
    void device.lost.then(() => weak.deref()?.retire(Promise.resolve()));
  }

  get profile(): GlobalIlluminationSettings["profile"] {
    return this.settings.profile;
  }

  /** Shading-only screen-AO weight on GI diffuse, read by Native Surface each frame. */
  get contactOcclusion(): number {
    return this.settings.contactOcclusion;
  }

  /** The current B1 world field (diagnostics and oracles). */
  get worldOwner(): GiWorldField | null {
    return this.field;
  }

  applySettings(settings: GlobalIlluminationSettings, _fence: Promise<void>): void {
    this.settings = settings;
  }

  /** Detects a lighting event once per frame; returns whether this frame responds to one. */
  private lightingResponse(input: GiRendererFrameInput): boolean {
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
    return input.frameIndex < this.responseUntil;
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
      state = { gather: null, pending: null, camera: position, forward: [0, 0, -1] };
      this.views.set(input.view, state);
    }
    state.camera = position;
    state.forward = [-camera.worldMatrix[8]!, -camera.worldMatrix[9]!, -camera.worldMatrix[10]!];
    const primary = this.views.keys().next().value === input.view;
    this.prepareOwners(input, state);
    const response = this.lightingResponse(input);
    const gather = state.gather;
    const active = gather !== null && this.field !== null && this.materialsOwner !== null &&
      this.lease?.generation !== null && this.lease?.generation !== undefined;
    return Object.freeze({
      owner: this,
      command: input.command,
      active,
      diffuse: active ? gather!.diffuse : this.neutral,
      visibility: active ? gather!.visibility : this.neutral,
      identity: active ? gather!.identity : null,
      radiance: this.neutral,
      serial: input.frameIndex,
      primary,
      resetHistory: input.resetHistory,
      lightingResponse: response,
      input
    });
  }

  /** Starts background creation of the field, materials and per-View gather. */
  private prepareOwners(input: GiRendererFrameInput, state: ViewState): void {
    const device = this.graphics.device;
    const accounting = this.graphics.resource_accounting;
    this.lease ??= new GiSceneLease(device, this.graphics.gpu_scene, accounting, this.streaming);
    if (this.field === null && this.fieldPending === null) {
      this.fieldPending = GiWorldField.create(device, input.physical !== null, accounting).then((field) => {
        if (this.stopped) { void field.retire(); return; }
        this.field = field;
      }, (error) => { this.failure = error; }).finally(() => { this.fieldPending = null; });
    }
    const native = input.runtime.nativeMaterials;
    const revision = native?.revision ?? 0;
    if (native !== null && native !== undefined && revision !== 0 && revision !== this.materialsRevision &&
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
        const fence = this.lastFence;
        void fence.catch(() => undefined).then(async () => { await previous?.retire(); previousLease?.release(); });
      }, (error) => { lease.release(); this.failure = error; }).finally(() => { this.materialsPending = null; });
    }
    const materials = this.materialsOwner;
    if (materials !== null && materials.virtual && this.releaseQueryDemand === null && this.queryDemandPending === null) {
      const virtualTextures = this.graphics.texture_residency.virtualTextures;
      if (virtualTextures === null) {
        throw new Error("GI VT materials require the VT residency owner");
      }
      this.queryDemandPending = virtualTextures.enableQueryFeedback().then(() => {
        if (this.stopped) {
          return;
        }
        this.releaseQueryDemand = virtualTextures.retainQueryDemand();
      }, (error) => { this.failure = error; }).finally(() => { this.queryDemandPending = null; });
    }
    if ((state.gather === null || state.gather.width !== Math.ceil(input.width / 2) ||
      state.gather.height !== Math.ceil(input.height / 2)) && state.pending === null) {
      const previous = state.gather;
      state.pending = GiViewGather.create(device, input.width, input.height, undefined, accounting).then((gather) => {
        if (this.stopped) { void gather.retire(); return; }
        state.gather = gather;
        if (previous !== null) void this.lastFence.catch(() => undefined).then(() => previous.retire());
      }, (error) => { this.failure = error; }).finally(() => { state.pending = null; });
    }
  }

  /** Encoded inside the FrameGraph GI pass, before Native Surface. */
  encode(frame: GiRendererFrame, resources: {
    readonly depth: GPUTexture;
    readonly nearest?: GPUTexture;
    readonly camera: GPUBuffer;
    readonly geometry: NativeSurfaceGeometry;
    readonly visibility: GPUTexture;
  }): void {
    const command = frame.command;
    const input = frame.input;
    const lease = this.lease;
    const field = this.field;
    const materials = this.materialsOwner;
    command.observeSubmission({ submitted: (fence) => { this.lastFence = fence; }, aborted: () => {}, failed: () => {} });
    if (lease === null || this.stopped) return;
    if (frame.primary && this.encodedSerial !== frame.serial) {
      this.encodedSerial = frame.serial;
      lease.frame(command, frame.serial, {
        world: input.runtime.instanceHandle,
        products: input.products,
        window: { center: this.views.get(input.view)?.camera ?? [0, 0, 0], half: COARSE_HALF }
      });
      const generation = lease.generation;
      if (generation !== null && field !== null && materials !== null) {
        lease.observe(command);
        // Camera-centred clipmap: the fine levels surround the primary camera, snapped to the
        // level-0 spacing so probes keep their lattice.
        const view = this.views.get(input.view);
        const center = [0, 1, 2].map((axis) => view === undefined
          ? (generation.domain.low[axis]! + generation.domain.high[axis]!) / 2
          : Math.round(view.camera[axis]! / SPACING) * SPACING) as [number, number, number];
        // The lattice is a transport input fixed for the whole epoch: centred when the epoch starts,
        // recentred only by the next epoch (lease generation when the camera leaves the lease's inner
        // region, lighting, environment). A walking camera keeps converging one field instead of
        // restarting it at every 0.5 m snap.
        const lightingKey = JSON.stringify([input.sunDirection, input.sunIrradiance,
          input.lightEpoch, input.environmentEpoch, input.physical !== null]);
        const key = JSON.stringify([generation.serial, lightingKey]);
        if (key !== this.epochKey || this.epochLattice === null) {
          // A new lease generation alone keeps the field (seeded from the previous snapshot);
          // lighting and environment events restart it, since old radiance is not valid history.
          // The seed waits for the epoch's first committed update (VT feedback may defer it).
          this.seedPending = this.epochLightingKey === lightingKey && this.epochLattice !== null;
          this.epochKey = key;
          this.epochLightingKey = lightingKey;
          this.epoch++;
          this.epochUpdates = 0;
          this.epochLattice = giWorldLattice(center, SPACING);
          if (this.seedPending) {
            // Views keep reading the previous epoch's snapshot (it carries its own lattice) until
            // the seeded epoch commits, instead of losing the field for the switch frame.
            field.publication.inherit(this.epoch);
          }
        }
        const lattice = this.epochLattice;
        generation.transforms.encode(command);
        // A converged static epoch has no dirty World work: no VT query feedback, no World pass.
        const converged = field.converged(this.epoch);
        // VT materials update only once the query channel holds demand; until then D keeps its last serial.
        const feedback = converged ? null : this.queryFeedback(command, materials);
        if (feedback !== null && field.update(command, generation.query, materials, {
          serial: frame.serial, epoch: this.epoch, lattice: (this.lattice = lattice),
          sunDirection: input.sunDirection, sunIrradiance: input.sunIrradiance,
          environment: input.authoredEnvironment ?? this.environmentView, physical: input.physical,
          range: COARSE_HALF * 3, distanceSteps: 0, seed: this.seedPending, feedback,
          timings: (stage) => giScopeWrites(command, stage)
        })) {
          this.seedPending = false;
          this.updates++;
          this.epochUpdates++;
        }
      }
    }
    if (!frame.active) return;
    const gather = this.views.get(input.view)?.gather;
    const generation = lease.generation;
    if (gather === null || gather === undefined || generation === null || field === null || materials === null) {
      throw new Error("GI frame lost its owners before encoding");
    }
    this.viewSnapshot = gather.encode(command, { camera: resources.camera, geometry: resources.geometry,
      visibility: resources.visibility, depth: resources.depth }, field, generation.query, materials, frame.serial, this.epoch,
      GI_VIEW_QUERY_LIMIT, frame.resetHistory || frame.lightingResponse, frame.serial, (stage) => giScopeWrites(command, stage));
    this.viewSerial = frame.serial;
  }

  /** Query VT feedback for this frame's field update: undefined when materials sample no VT,
   * null while the query channel is still being prepared. */
  private queryFeedback(command: GPUCommandContext, materials: GiSceneMaterials): GPUBuffer | undefined | null {
    if (!materials.virtual) {
      return undefined;
    }
    if (this.releaseQueryDemand === null) {
      return null;
    }
    return this.graphics.texture_residency.virtualTextures!.beginQueryFeedback(command);
  }

  /** B1 reads no camera HDR: the former radiance capture is gone. */
  encodeCapture(_frame: GiRendererFrame, _resources: unknown): void {}

  private retireView(view: GPUViewContext, fence: Promise<void>): void {
    const state = this.views.get(view);
    this.views.delete(view);
    const gather = state?.gather;
    if (gather !== null && gather !== undefined) {
      void fence.catch(() => undefined).then(() => gather.retire());
    }
  }

  releaseView(view: GPUViewContext, fence: Promise<void> = Promise.resolve()): void {
    this.retireView(view, fence);
  }

  get cost() {
    let viewBytes = 0;
    let views = 0;
    for (const state of this.views.values()) {
      if (state.gather !== null) {
        viewBytes += state.gather.byteLength;
        views++;
      }
    }
    const generation = this.lease?.generation ?? null;
    return Object.freeze({
      profile: this.settings.profile,
      worldReady: this.field !== null && generation !== null && this.materialsOwner !== null,
      capacityFailure: null,
      views: this.views.size,
      screens: views,
      worldBytes: (this.field?.byteLength ?? 0) + (generation?.query.byteLength ?? 0) + (this.materialsOwner?.byteLength ?? 0),
      screenBytes: viewBytes,
      buildBacklog: null,
      leaseGeneration: generation?.serial ?? 0,
      leaseDomain: generation?.domain ?? null,
      worldEpoch: this.epoch,
      worldUpdates: this.updates,
      // Lattice cycles accumulated in the current epoch: ≥1 means every probe was traced.
      epochCycles: this.field === null ? 0 : this.epochUpdates * this.field.probesPerUpdate / GI_WORLD_PROBES,
      probesPerUpdate: this.field?.probesPerUpdate ?? 0,
      viewSnapshot: this.viewSnapshot,
      viewSerial: this.viewSerial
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
    for (const view of [...this.views.keys()]) this.retireView(view, fence);
    const field = this.field, lease = this.lease, materials = this.materialsOwner, materialLease = this.materialLease;
    this.field = null;
    this.lease = null;
    this.materialsOwner = null;
    this.materialLease = null;
    const releaseQueryDemand = this.releaseQueryDemand;
    this.releaseQueryDemand = null;
    const destroy = async () => {
      releaseQueryDemand?.();
      await field?.retire();
      await lease?.retire();
      await materials?.retire();
      materialLease?.release();
      this.neutral.destroy();
      this.environment.destroy();
      for (const handle of this.handles) this.graphics.resource_accounting.destroyed(handle);
    };
    this.retirement = fence.then(destroy, destroy).then(() => undefined, () => undefined);
  }
}
