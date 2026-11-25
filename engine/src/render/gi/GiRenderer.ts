import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GI_SCREEN_STAGES } from "../../shaders/gi/gi_screen.js";
import { GI_WORLD_LIGHTING_STAGES } from "../../shaders/gi/gi_world_lighting.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { GPUViewContext } from "../ViewContext.js";
import type { GlobalIlluminationSettings } from "./GlobalIlluminationSettings.js";
import { GiWorld } from "./GiWorld.js";
import { GiCardCapture } from "./GiCardCapture.js";
import { giWorldSettings } from "./GiWorldSettings.js";
import type { GiWorldLightingCapture } from "./GiWorldLighting.js";
import { GI_SCREEN_POLICIES, GiScreen, type GiScreenCaptureInput, type ScreenPipelinesHandle } from "./GiScreen.js";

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
  /** False until the world (coarsest level composed), lighting owner and screen
   * pipelines are live; the frame then binds a neutral D (alpha 0: Native keeps diffuse IBL). */
  readonly active: boolean;
  /** D consumed by Native Surface this frame. */
  readonly diffuse: GPUTexture;
  /** Sky visibility (r) for specular occlusion; 1x1 neutral until live. */
  readonly visibility: GPUTexture;
  /** GI U1 radiance history (screen passes read, the capture after Native Surface
   * writes); 1x1 neutral until live, when the capture pass does not encode. */
  readonly radiance: GPUTexture;
  readonly screen: GiScreen | null;
  readonly pipelines: ScreenPipelinesHandle | null;
  readonly capture: GiWorldLightingCapture;
  /** Native material publication the card capture evaluates; null without a Native scene. */
  readonly materials: GpuNativeMaterialPublication | null;
  /** Render world the card capture selects from. */
  readonly runtime: GpuRenderWorldRuntime;
  readonly serial: number;
  readonly camera: {
    readonly position: readonly [number, number, number];
    readonly forward: readonly [number, number, number];
    readonly viewProjection: Float32Array;
    readonly inverseViewProjection: Float32Array;
  };
  readonly resetHistory: boolean;
  /** The View that drives the world clipmap; only its frame encodes the world update. */
  readonly primary: boolean;
  /** Frames after a lighting event (sun jump, light/environment epoch): screen
   * histories shorten so the indirect light follows within ~30 frames (W6 S6). */
  readonly lightingResponse: boolean;
}

interface ViewState {
  screen: GiScreen | null;
  camera: readonly [number, number, number];
}

/** Background plan cadence of a stable world (picks up new SDF sources, instance changes). */
const IDLE_REFRESH_FRAMES = 30;
/** Cadence while the world is not ready yet (lighting owner, screen pipelines). */
const WARMUP_REFRESH_FRAMES = 4;
/** Lighting event (W6 S6): sun direction more than this from the last event's ... */
const LIGHTING_EVENT_DEGREES = 5;
/** ... or sun luminance changed by more than this fraction, or an epoch changed. */
const LIGHTING_EVENT_LUMINANCE = 0.2;
/** Frames with shortened screen histories after an event (8 traces of every interleave phase). */
const LIGHTING_RESPONSE_FRAMES = 32;

/**
 * Production GI owner (scheme S, world P2: mesh SDF) for one scene world and device
 * epoch: the only producer of FrameProgram `indirect-diffuse`.
 *
 * Frames never wait. The primary View's camera sets the desired clipmap windows on the
 * host; a background pump plans the mesh SDF world for them (instance capture, atlas
 * residency, brick reads) and creates the lighting owner and screen pipelines; it
 * encodes nothing. The primary View's frame command applies the plan, uploads a
 * bounded brick batch, composes a bounded number of clipmap bricks and resolves the
 * brick radiance cache, then every View encodes its screen passes. Frames bind a
 * neutral D until the coarsest level is composed and the owners are live.
 */
export class GiRenderer {
  private world: GiWorld | null = null;
  private readonly views = new Map<GPUViewContext, ViewState>();
  private latest: GiRendererFrameInput | null = null;
  private pumping: Promise<void> | null = null;
  private idleFrames = 0;
  private stopped = false;
  private failure: unknown;
  /** Last background plan rejected for capacity; GI binds the neutral D until the
   * planned input (instance world or product list) changes. */
  private capacityFailure: {
    readonly message: string;
    readonly world: GpuRenderWorldRuntime["instanceHandle"];
    readonly products: readonly VirtualGeometryResidency[];
  } | null = null;
  private encodedSerial = -1;
  private pipelines: ScreenPipelinesHandle | null = null;
  private pipelinePreparation: Promise<void> | null = null;
  private readonly neutralDiffuse: GPUTexture;
  private readonly neutralEnvironment: GPUTexture;
  private readonly neutralEnvironmentView: GPUTextureView;
  private readonly neutralHandles: ResourceHandle[] = [];
  private readonly retiringScreens = new Set<Promise<void>>();

  constructor(
    private readonly graphics: GraphicsContext,
    readonly deviceEpoch: number,
    private settings: GlobalIlluminationSettings
  ) {
    const device = graphics.device;
    const neutral = (label: string): GPUTexture => {
      const texture = device.createTexture({
        label,
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.neutralHandles.push(
        graphics.resource_accounting.created(
          { kind: "texture", category: "resident", owner: "GI/neutral", label, bytes: 8 },
          texture
        )
      );
      return texture;
    };
    this.neutralDiffuse = neutral("GI/neutral indirect diffuse");
    this.neutralEnvironment = neutral("GI/neutral environment");
    this.neutralEnvironmentView = this.neutralEnvironment.createView();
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

  /** The current GI world (diagnostics and oracles). */
  get worldOwner(): GiWorld | null {
    return this.world;
  }

  /** A profile change rebuilds the world and View owners at the next frame. */
  applySettings(settings: GlobalIlluminationSettings, fence: Promise<void>): void {
    if (settings.profile === this.settings.profile) {
      this.settings = settings;
      return;
    }
    this.settings = settings;
    this.resetWorld(fence);
  }

  private resetWorld(fence: Promise<void>): void {
    const world = this.world;
    this.world = null;
    this.encodedSerial = -1;
    this.pipelines = null;
    for (const view of [...this.views.keys()]) {
      this.retireView(view, fence);
    }
    void world?.retire();
  }

  private lightingReference: {
    readonly direction: readonly [number, number, number];
    readonly luminance: number;
    readonly lightEpoch: number;
    readonly environmentEpoch: number;
  } | null = null;
  private responseUntil = -1;
  private responseFrame = -1;

  /** Detects a lighting event once per frame; returns whether this frame responds to one. */
  /** Native publication for the card capture. A new scene snapshot (revision) always
   * builds a new publication; the revision, not object identity, drives card invalidation. */
  private materials(input: GiRendererFrameInput): GpuNativeMaterialPublication | null {
    const scene = input.runtime.nativeMaterials;
    const revision = scene?.revision ?? 0;
    if (revision !== this.materialRevision) {
      this.materialRevision = revision;
      this.world?.surfaceCache?.invalidateMaterials();
    }
    if (scene === null || revision === 0) return null;
    return scene.publication;
  }

  private materialRevision = 0;
  private cardCapture: GiCardCapture | null = null;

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
      if (event) {
        this.responseUntil = input.frameIndex + LIGHTING_RESPONSE_FRAMES;
      }
    }
    return input.frameIndex < this.responseUntil;
  }

  private capture(input: GiRendererFrameInput): GiWorldLightingCapture {
    // Clouds are never captured: their per-tick selections would churn the owner.
    const physical = input.physical === null ? undefined : { ...input.physical, clouds: null };
    return {
      lightEpoch: input.lightEpoch,
      environmentEpoch: input.environmentEpoch,
      lights: input.lights,
      environment: input.authoredEnvironment ?? this.neutralEnvironmentView,
      sunDirection: input.sunDirection,
      sunIrradiance: input.sunIrradiance,
      ...(physical === undefined ? {} : { physical }),
      retain: () => ({ valid: true, release() {} })
    };
  }

  /** Synchronous per-View frame binding; never waits for GI preparation. */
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
    // View axis from the uploaded (jittered) inverse view-projection: the screen
    // centre on the reverse-Z near plane (z = 1) lies along the view forward.
    const inverse = input.view.gpu_camera_state.view_projection_matrix_inverse;
    const w = inverse[11]! + inverse[15]!;
    const near = [
      (inverse[8]! + inverse[12]!) / w - position[0],
      (inverse[9]! + inverse[13]!) / w - position[1],
      (inverse[10]! + inverse[14]!) / w - position[2]
    ];
    const forwardLength = Math.hypot(near[0]!, near[1]!, near[2]!) || 1;
    const forward = [near[0]! / forwardLength, near[1]! / forwardLength, near[2]! / forwardLength] as const;
    let state = this.views.get(input.view);
    if (state === undefined) {
      state = { screen: null, camera: position };
      this.views.set(input.view, state);
    }
    state.camera = position;
    // One clipmap per world, following the first live View.
    const primary = this.views.keys().next().value === input.view;
    if (primary) {
      this.world?.setCamera(position);
      this.world?.observe({
        scene: this.graphics.gpu_scene,
        world: input.runtime.instanceHandle,
        products: input.products
      });
    }
    this.latest = input;
    const capture = this.capture(input);
    const world = this.world;
    const lighting = world?.worldLighting ?? null;
    const policy = GI_SCREEN_POLICIES[this.settings.profile];
    if (
      state.screen !== null &&
      (state.screen.width !== input.width || state.screen.height !== input.height || !state.screen.valid ||
        state.screen.policy !== policy)
    ) {
      this.retireView(input.view, input.command.gpuDone);
      state = { screen: null, camera: position };
      this.views.set(input.view, state);
    }
    const active =
      this.capacityFailure === null &&
      world !== null &&
      world.ready &&
      lighting !== null &&
      world.lightingMatches(capture) &&
      this.pipelines !== null &&
      this.pipelines.lighting === lighting;
    if (active && state.screen === null) {
      state.screen = new GiScreen(
        this.graphics.device,
        input.width,
        input.height,
        policy,
        this.graphics.resource_accounting
      );
    }
    this.schedule();
    const materials = this.materials(input);
    const response = this.lightingResponse(input);
    const screen = active ? state.screen : null;
    return Object.freeze({
      owner: this,
      command: input.command,
      active,
      diffuse: screen === null ? this.neutralDiffuse : screen.nextDiffuse,
      visibility: screen === null ? this.neutralDiffuse : screen.visibility,
      radiance: screen === null ? this.neutralDiffuse : screen.radiance,
      screen,
      pipelines: active ? this.pipelines : null,
      capture,
      materials,
      runtime: input.runtime,
      serial: input.frameIndex,
      camera: {
        position,
        forward,
        viewProjection: Float32Array.from(input.view.gpu_camera_state.viewProjectionMatrix),
        inverseViewProjection: Float32Array.from(input.view.gpu_camera_state.view_projection_matrix_inverse)
      },
      resetHistory: input.resetHistory,
      primary,
      lightingResponse: response
    });
  }

  /** Encoded inside the FrameGraph GI pass, before Native Surface. */
  encode(frame: GiRendererFrame, resources: { readonly depth: GPUTexture; readonly nearest: GPUTexture }): void {
    const world = this.world;
    // World update (SDF plan, brick upload, clipmap composition) of the primary View,
    // before the screen passes read it; also while GI is inactive.
    if (world !== null && frame.primary && this.encodedSerial !== frame.serial && !this.stopped) {
      this.encodedSerial = frame.serial;
      world.encodeFrame(frame.command, { serial: frame.serial });
      // GI P3-S1: budgeted card capture after the plan is applied (also while GI is inactive).
      const cache = world.surfaceCache;
      if (cache !== null && frame.materials !== null && frame.materials.captureDirectory !== null) {
        if (this.cardCapture?.cache !== cache) {
          const previous = this.cardCapture;
          if (previous !== null) frame.command.destroyAfterGpuDone({ destroy: () => previous.destroy() });
          this.cardCapture = new GiCardCapture(this.graphics, cache);
        }
        this.cardCapture.encode(frame.command, {
          serial: frame.serial,
          publication: frame.materials,
          runtime: frame.runtime
        });
      }
    }
    if (!frame.active) {
      return;
    }
    if (world === null || frame.screen === null || frame.pipelines === null) {
      throw new Error("GI frame lost its world owner before encoding");
    }
    const lighting = world.encodeLighting(frame.command, frame.capture, {
      serial: frame.serial,
      response: frame.lightingResponse
    });
    frame.screen.encode(
      frame.command,
      {
        serial: frame.serial,
        camera: frame.camera,
        depth: resources.depth,
        nearest: resources.nearest,
        lighting,
        resetHistory: frame.resetHistory,
        lightingResponse: frame.lightingResponse,
        sunIrradiance: frame.capture.sunIrradiance
      },
      frame.pipelines
    );
  }

  /** GI U1: Encoded in the FrameGraph radiance capture pass, after Native Surface of
   * the same frame. No-op while the frame binds the neutral D (no screen passes ran). */
  encodeCapture(frame: GiRendererFrame, resources: GiScreenCaptureInput): void {
    if (!frame.active || frame.screen === null || frame.pipelines === null) {
      return;
    }
    frame.screen.encodeCapture(frame.command, resources, frame.pipelines);
  }

  private schedule(): void {
    if (this.pumping !== null || this.stopped) {
      return;
    }
    const capacity = this.capacityFailure;
    const latest = this.latest;
    if (capacity !== null) {
      if (latest !== null && latest.runtime.instanceHandle === capacity.world && latest.products === capacity.products) {
        return;
      }
      this.capacityFailure = null;
      this.idleFrames = IDLE_REFRESH_FRAMES;
    }
    this.idleFrames++;
    const world = this.world;
    const due =
      world === null ||
      world.needsSource ||
      ((!world.ready || this.pipelines === null) && this.idleFrames >= WARMUP_REFRESH_FRAMES) ||
      this.idleFrames >= IDLE_REFRESH_FRAMES;
    if (!due) {
      return;
    }
    this.idleFrames = 0;
    const planned = this.latest;
    const pump = Promise.resolve()
      .then(() => this.pump())
      .catch((error) => {
        if (this.stopped) {
          return;
        }
        if (error instanceof RangeError && planned !== null) {
          // Capacity (e.g. SDF instances over maxInstances): GI stays inactive and
          // observable through `cost.capacityFailure`; no replan until the input changes.
          this.capacityFailure = {
            message: error.message,
            world: planned.runtime.instanceHandle,
            products: planned.products
          };
          return;
        }
        this.failure = error;
      });
    this.pumping = pump;
    void pump.finally(() => {
      if (this.pumping === pump) {
        this.pumping = null;
      }
    });
  }

  /** One background step: world plan, lighting owner and screen pipelines. World
   * building itself happens in the frames. */
  private async pump(): Promise<void> {
    const input = this.latest;
    if (this.stopped || input === null) {
      return;
    }
    const world = (this.world ??= new GiWorld(
      this.graphics.device,
      this.deviceEpoch,
      this.graphics.resource_accounting,
      giWorldSettings({ profile: this.settings.profile })
    ));
    const primary = this.views.values().next().value;
    if (primary !== undefined) {
      world.setCamera(primary.camera);
    }
    if (world.coarseOrigin === null) {
      return;
    }
    const prepareInput = {
      scene: this.graphics.gpu_scene,
      world: input.runtime.instanceHandle,
      products: input.products
    };
    world.observe(prepareInput);
    await world.prepare(prepareInput);
    if (this.stopped || this.world !== world) {
      return;
    }
    const capture = this.capture(input);
    if (!world.lightingMatches(capture)) {
      await world.ensureLighting(capture);
    }
    const lighting = world.worldLighting;
    if (lighting !== null && this.pipelines?.lighting !== lighting) {
      this.pipelinePreparation ??= GiScreen.pipelines(lighting).then((pipelines) => {
        if (!this.stopped && world.worldLighting === lighting) {
          this.pipelines = pipelines;
        }
      }).finally(() => {
        this.pipelinePreparation = null;
      });
      await this.pipelinePreparation;
    }
  }

  private retireView(view: GPUViewContext, fence: Promise<void>): void {
    const state = this.views.get(view);
    this.views.delete(view);
    const screen = state?.screen;
    if (screen !== null && screen !== undefined) {
      const retirement = fence.then(
        () => screen.retire(),
        () => screen.retire()
      );
      this.retiringScreens.add(retirement);
      void retirement.then(() => this.retiringScreens.delete(retirement));
    }
  }

  releaseView(view: GPUViewContext, fence: Promise<void> = Promise.resolve()): void {
    this.retireView(view, fence);
  }

  get cost() {
    const world = this.world;
    let screenBytes = 0;
    let screens = 0;
    for (const state of this.views.values()) {
      if (state.screen !== null) {
        screenBytes += state.screen.residentBytes;
        screens++;
      }
    }
    const evidence = world?.prepareEvidence ?? null;
    return Object.freeze({
      profile: this.settings.profile,
      worldReady: world?.ready ?? false,
      // Capacity rejection of the last plan (GI inactive until the input changes); null otherwise.
      capacityFailure: this.capacityFailure?.message ?? null,
      views: this.views.size,
      screens,
      worldBytes: world?.allocatedBytes ?? 0,
      screenBytes,
      // Clipmap bricks not composed yet for the current windows; 0 once complete.
      buildBacklog: evidence === null || evidence.dirtyRows < 0 ? null : evidence.dirtyRows,
      // P2-3: the composition and the cache resolve.
      worldPasses: 1 + GI_WORLD_LIGHTING_STAGES.length,
      screenPasses: GI_SCREEN_STAGES.length,
      // GI U1: the radiance capture after Native Surface is one more fixed dispatch.
      capturePasses: 1,
      frameDispatches: 1 + GI_WORLD_LIGHTING_STAGES.length + GI_SCREEN_STAGES.length + 1,
      prepare: evidence,
      sdf: world?.sdfWorld?.evidence() ?? null,
      // GI P3-S1: surface cache cards / coverage / bytes (no shading consumer yet).
      surfaceCache: world?.surfaceCache?.evidence() ?? null,
      cardCapture: this.cardCapture?.evidence() ?? null
    });
  }

  /** Resolves once screen owners and world resources are released after `fence`. */
  async releaseWorld(fence: Promise<void>): Promise<void> {
    this.retire(fence);
    await fence.catch(() => undefined);
    await Promise.all(this.retiringScreens);
    await this.retirement;
  }

  private retirement: Promise<void> = Promise.resolve();

  retire(fence: Promise<void>): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    for (const view of [...this.views.keys()]) {
      this.retireView(view, fence);
    }
    const world = this.world;
    this.world = null;
    const capture = this.cardCapture;
    this.cardCapture = null;
    const destroy = (): Promise<void> | undefined => {
      capture?.destroy();
      const retired = world?.retire();
      this.neutralDiffuse.destroy();
      this.neutralEnvironment.destroy();
      for (const handle of this.neutralHandles) {
        this.graphics.resource_accounting.destroyed(handle);
      }
      return retired;
    };
    this.retirement = fence.then(destroy, destroy).then(
      () => undefined,
      () => undefined
    );
  }
}
