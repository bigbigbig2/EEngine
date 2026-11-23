import { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import { GI_SCREEN_STAGES } from "../../../shaders/gi_screen.js";
import { GI_WORLD_LIGHTING_STAGES } from "../../../shaders/gi_world_lighting.js";
import type { GraphicsContext } from "../../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../../gpu/GpuRenderWorld.js";
import type { GPULightCollection } from "../../../gpu/LightDatabase.js";
import type { VirtualGeometryResidency } from "../../../gpu/VirtualGeometryResidency.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../../gpu/GeometryPageStreamingRuntime.js";
import type { ResourceHandle } from "../../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../../environment/PhysicalEnvironmentRuntime.js";
import type { GPUViewContext } from "../../ViewContext.js";
import { planWorldRayMaterials } from "../../rayquery/WorldRayMaterial.js";
import type { GlobalIlluminationSettings } from "../GlobalIlluminationSettings.js";
import { GiWorld } from "./GiWorld.js";
import { giV3Settings } from "./GiV3Settings.js";
import type { GiWorldLightingCapture, GiWorldShadowSource } from "./GiWorldLighting.js";
import { GI_SCREEN_POLICIES, GiScreen, type GiScreenCaptureInput, type ScreenPipelinesHandle } from "./GiScreen.js";

/** Enqueues a prepared command that joins the next normal frame submission. */
export type GiTransactionAdmission = (command: GPUCommandContext, current: () => boolean) => Promise<void>;

export interface GiRendererFrameInput {
  readonly command: GPUCommandContext;
  readonly view: GPUViewContext;
  readonly runtime: GpuRenderWorldRuntime;
  readonly products: readonly VirtualGeometryResidency[];
  readonly streaming?: GeometryPageStreamingRuntimeV1;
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
  readonly feedback?: GPUBuffer;
  readonly resetHistory: boolean;
}

/** FrameProgram binding of the `indirect-diffuse` producer for one View. */
export interface GiRendererFrame {
  readonly owner: GiRenderer;
  readonly command: GPUCommandContext;
  /** False until the world store, lighting owner and screen pipelines are live;
   * the frame then binds a neutral D (alpha 0: Native keeps diffuse IBL). */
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
  /** VT feedback owner of this frame (cold build material projection). */
  readonly feedback?: GPUBuffer;
  /** Frames after a lighting event (sun jump, light/environment epoch): screen
   * histories shorten so the indirect light follows within ~30 frames (W6 S6). */
  readonly lightingResponse: boolean;
  /** Same for the world voxels, over a longer window: every further bounce needs
   * another round of voxel updates. */
  readonly worldLightingResponse: boolean;
}

interface ViewState {
  screen: GiScreen | null;
  camera: readonly [number, number, number];
}

interface MaterialDirectory {
  readonly revision: number;
  /** The exact immutable GI projection the directory was planned from. A
   * replaced native material scene restarts its revision counter, so the
   * revision alone does not identify the projection. */
  readonly materials: Parameters<typeof planWorldRayMaterials>[0];
  readonly buffer: GPUBuffer;
  readonly handle: ResourceHandle;
}

/** Background source check cadence of a stable world (resident pages, materials). */
const IDLE_REFRESH_FRAMES = 30;
/** Cadence while the world is not ready yet (lighting owner, screen pipelines). */
const WARMUP_REFRESH_FRAMES = 4;
/** Lighting event (W6 S6): sun direction more than this from the last event's ... */
const LIGHTING_EVENT_DEGREES = 5;
/** ... or sun luminance changed by more than this fraction, or an epoch changed. */
const LIGHTING_EVENT_LUMINANCE = 0.2;
/** Frames with shortened screen histories after an event (8 traces of every interleave phase). */
const LIGHTING_RESPONSE_FRAMES = 32;
/** Frames with a raised world voxel blend floor after an event (multi-bounce propagation). */
const WORLD_LIGHTING_RESPONSE_FRAMES = 60;

/**
 * Production GI owner (scheme S) for one scene world and device epoch: the only
 * producer of FrameProgram `indirect-diffuse`.
 *
 * Frames never wait. The primary View's camera sets the clipmap origins on the
 * host; its frame command encodes the residency scroll and one bounded cold build
 * batch, then the four world lighting and the screen passes. A background pump
 * checks the geometry source and creates owners and pipelines; its command joins
 * the next frame submission as a trailing transaction only when a new source
 * generation was encoded. Frames bind a neutral D until the world (coarsest level
 * built), lighting owner and screen pipelines are live.
 */
export class GiRenderer {
  private world: GiWorld | null = null;
  private readonly views = new Map<GPUViewContext, ViewState>();
  private readonly released = new Set<GPUViewContext>();
  private directory: MaterialDirectory | null = null;
  private latest: GiRendererFrameInput | null = null;
  private pumping: Promise<void> | null = null;
  private idleFrames = 0;
  private stopped = false;
  private failure: unknown;
  private worldReady = false;
  private encodedSerial = -1;
  private pipelines: ScreenPipelinesHandle | null = null;
  private pipelinePreparation: Promise<void> | null = null;
  private readonly neutralDiffuse: GPUTexture;
  private readonly neutralEnvironment: GPUTexture;
  private readonly neutralEnvironmentView: GPUTextureView;
  private readonly neutralHandles: ResourceHandle[] = [];
  private readonly retiringScreens = new Set<Promise<void>>();
  private transactions = 0;

  constructor(
    private readonly graphics: GraphicsContext,
    readonly deviceEpoch: number,
    private settings: GlobalIlluminationSettings,
    private readonly admit: GiTransactionAdmission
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
    this.worldReady = false;
    this.encodedSerial = -1;
    this.pipelines = null;
    for (const view of [...this.views.keys()]) {
      this.retireView(view, fence);
    }
    world?.retire();
  }

  private lightingReference: {
    readonly direction: readonly [number, number, number];
    readonly luminance: number;
    readonly lightEpoch: number;
    readonly environmentEpoch: number;
  } | null = null;
  private responseUntil = -1;
  private worldResponseUntil = -1;
  private responseFrame = -1;

  /** Detects a lighting event once per frame; returns whether this frame responds to one. */
  private lightingResponse(input: GiRendererFrameInput): { readonly screen: boolean; readonly world: boolean } {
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
        this.worldResponseUntil = input.frameIndex + WORLD_LIGHTING_RESPONSE_FRAMES;
      }
    }
    return { screen: input.frameIndex < this.responseUntil, world: input.frameIndex < this.worldResponseUntil };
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
      this.released.delete(input.view);
    }
    state.camera = position;
    // One clipmap per world, following the first live View.
    const primary = this.views.keys().next().value === input.view;
    if (primary) {
      this.world?.setCamera(position);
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
      this.worldReady &&
      world !== null &&
      world.world !== null &&
      world.world.ready &&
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
      serial: input.frameIndex,
      camera: {
        position,
        forward,
        viewProjection: Float32Array.from(input.view.gpu_camera_state.viewProjectionMatrix),
        inverseViewProjection: Float32Array.from(input.view.gpu_camera_state.view_projection_matrix_inverse)
      },
      resetHistory: input.resetHistory,
      primary,
      ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      lightingResponse: response.screen,
      worldLightingResponse: response.world
    });
  }

  /** Encoded inside the FrameGraph GI pass, after VSM and before Native Surface. */
  encode(
    frame: GiRendererFrame,
    resources: { readonly depth: GPUTexture; readonly nearest: GPUTexture; readonly shadow?: GiWorldShadowSource }
  ): void {
    const world = this.world;
    // World update (residency scroll + one bounded cold build batch) of the
    // primary View, before lighting reads the store; also while GI is inactive.
    if (world !== null && frame.primary && this.encodedSerial !== frame.serial && !this.stopped) {
      this.encodedSerial = frame.serial;
      world.encodeFrame(frame.command, {
        serial: frame.serial,
        ...(frame.feedback === undefined ? {} : { feedback: frame.feedback })
      });
    }
    if (!frame.active) {
      return;
    }
    if (world === null || frame.screen === null || frame.pipelines === null) {
      throw new Error("GI frame lost its world owner before encoding");
    }
    const lighting = world.encodeLighting(frame.command, frame.capture, {
      serial: frame.serial,
      response: frame.worldLightingResponse,
      ...(resources.shadow === undefined ? {} : { shadow: resources.shadow })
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
    this.idleFrames++;
    const world = this.world;
    const due =
      world === null ||
      world.needsSource ||
      world.sealable ||
      ((!this.worldReady || this.pipelines === null) && this.idleFrames >= WARMUP_REFRESH_FRAMES) ||
      this.idleFrames >= IDLE_REFRESH_FRAMES;
    if (!due) {
      return;
    }
    this.idleFrames = 0;
    // Start after the current frame: its native material snapshot is prepared
    // for the frame command until submission.
    const pump = Promise.resolve()
      .then(() => this.pump())
      .catch((error) => {
        if (!this.stopped) {
          this.failure = error;
        }
      });
    this.pumping = pump;
    void pump.finally(() => {
      if (this.pumping === pump) {
        this.pumping = null;
      }
    });
  }

  private materialDirectory(revision: number, materials: Parameters<typeof planWorldRayMaterials>[0]): GPUBuffer {
    const current = this.directory;
    if (current !== null && current.revision === revision && current.materials === materials) {
      return current.buffer;
    }
    const plan = planWorldRayMaterials(materials);
    const device = this.graphics.device;
    const buffer = device.createBuffer({
      label: "GI/material coverage directory",
      size: Math.max(16, plan.directory.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(buffer, 0, plan.directory);
    const handle = this.graphics.resource_accounting.created(
      { kind: "buffer", category: "resident", owner: "GI/world", label: buffer.label, bytes: buffer.size },
      buffer
    );
    this.directory = { revision, materials, buffer, handle };
    if (current !== null) {
      // The previous snapshot stops building once its successor is submitted.
      this.retireDirectory(current, device.queue.onSubmittedWorkDone());
    }
    return buffer;
  }

  private retireDirectory(directory: MaterialDirectory, fence: Promise<unknown>): void {
    this.graphics.resource_accounting.setRetired(directory.handle, true);
    const destroy = () => {
      directory.buffer.destroy();
      this.graphics.resource_accounting.destroyed(directory.handle);
    };
    void fence.then(destroy, destroy);
  }

  /** One background step: source check (a transaction only when a new source
   * generation was encoded), readiness, source sealing, lighting owner and
   * screen pipelines. World building itself happens in the frames. */
  private async pump(): Promise<void> {
    const input = this.latest;
    if (this.stopped || input === null) {
      return;
    }
    const native = input.runtime.nativeMaterials;
    // The pump runs between frames: a frame may hold a prepared native
    // candidate, or a full upgrade may have retired this scene. Retry on the
    // next schedule instead of taking a query lease that would throw.
    if (native === undefined || native === null || native.bootstrapShading || !native.giQueryAvailable) {
      return;
    }
    const world = (this.world ??= new GiWorld(
      this.graphics.device,
      this.deviceEpoch,
      this.graphics.resource_accounting,
      giV3Settings({ profile: this.settings.profile })
    ));
    this.released.clear();
    const primary = this.views.values().next().value;
    if (primary !== undefined) {
      world.setCamera(primary.camera);
    }
    if (world.coarseOrigin === null) {
      return;
    }
    await this.prepareWorld(world, input);
    if (this.stopped || this.world !== world) {
      return;
    }
    if (!this.worldReady && world.ready) {
      this.worldReady = true;
    }
    // Sealing only releases source page pins of a completely built world; a
    // later scroll re-pins through a new source generation.
    world.sealGeometry();
    const store = world.world;
    if (store !== null && store.ready) {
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
  }

  /** Returns false when the source was unchanged and nothing was submitted. */
  private async prepareWorld(world: GiWorld, input: GiRendererFrameInput): Promise<boolean> {
    const native = input.runtime.nativeMaterials!;
    const command = GPUCommandContext.create(this.graphics, "GI/world source preparation");
    const leases: { release(): void }[] = [];
    const releaseLeases = () => {
      for (const lease of leases.splice(0)) {
        lease.release();
      }
    };
    try {
      const probe = native.retainGi(command);
      leases.push(probe);
      const directory = this.materialDirectory(probe.revision, probe.materials);
      const encoded = await world.prepare({
        command,
        scene: this.graphics.gpu_scene,
        world: input.runtime.instanceHandle,
        products: input.products,
        materialDirectory: directory,
        materialRevision: probe.revision,
        retainMaterial: () => native.retainGi(command),
        materials: probe.materials,
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
        ...(input.streaming === undefined ? {} : { streaming: input.streaming })
      });
      if (!encoded) {
        releaseLeases();
        command.abort(new Error("GI world source is unchanged; no preparation transaction"));
        return false;
      }
      command.observeSubmission({
        submitted: (fence) => {
          void fence.then(releaseLeases, releaseLeases);
        },
        aborted: releaseLeases,
        failed: releaseLeases
      });
      this.transactions++;
      await this.admit(command, () => !this.stopped && this.world === world);
      return true;
    } catch (error) {
      if (!command.closed) {
        command.abort(error);
      }
      releaseLeases();
      if (this.stopped || this.world !== world) {
        return false;
      }
      // A stale capture (scene or material changed before submission) retries.
      // So does a capture that met another command's prepared native snapshot
      // (an asynchronous world publication holds it across its own awaits).
      // Capturing while a frame owns an uncommitted GpuScene mutation or native
      // publication ("... committed GpuScene boundary" / "... committed live
      // scene") is the same staleness and also retries on the next pump.
      if (error instanceof Error &&
        /stale|changed|retired|cancel|native frame command|committed GpuScene boundary|committed live scene/i.test(error.message)) {
        return false;
      }
      throw error;
    }
  }

  private retireView(view: GPUViewContext, fence: Promise<void>): void {
    const state = this.views.get(view);
    this.views.delete(view);
    this.released.add(view);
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
    const status = world?.residency?.status ?? null;
    return Object.freeze({
      profile: this.settings.profile,
      worldReady: this.worldReady,
      views: this.views.size,
      screens,
      worldBytes: world?.allocatedBytes ?? 0,
      screenBytes,
      directoryBytes: this.directory?.buffer.size ?? 0,
      // Pending residency rows (delayed status); 0 once every window is built.
      buildBacklog: status?.pendingTotal ?? null,
      transactions: this.transactions,
      worldPasses: GI_WORLD_LIGHTING_STAGES.length,
      screenPasses: GI_SCREEN_STAGES.length,
      // GI U1: the radiance capture after Native Surface is one more fixed dispatch.
      capturePasses: 1,
      frameDispatches: GI_WORLD_LIGHTING_STAGES.length + GI_SCREEN_STAGES.length + 1,
      // GI world V4: source generations (why and how long), scrolls, residency status.
      prepare: world?.prepareEvidence ?? null
    });
  }

  /** Resolves once screen owners, world sources (geometry pages and material
   * publication leases) and world resources are released after `fence`. */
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
    const directory = this.directory;
    this.directory = null;
    const destroy = (): Promise<void> | undefined => {
      const retired = world?.retire();
      if (directory !== null) {
        this.retireDirectory(directory, Promise.resolve());
      }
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
