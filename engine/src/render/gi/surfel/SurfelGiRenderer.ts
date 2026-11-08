import { GeometryQueryInstanceSnapshot } from "../../../gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryWorkingSet } from "../../../gpu/GeometryQueryWorkingSet.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../../gpu/GpuRenderWorld.js";
import type { NativeSceneGiLease } from "../../../gpu/GpuNativeMaterialScene.js";
import type { VirtualGeometryResidency } from "../../../gpu/VirtualGeometryResidency.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../../gpu/GeometryPageStreamingRuntime.js";
import type { GPULightCollection } from "../../../gpu/LightDatabase.js";
import type { PhysicalEnvironmentView } from "../../environment/PhysicalEnvironmentRuntime.js";
import type { GPUViewContext } from "../../ViewContext.js";
import type { PackedVisibilityJob } from "../../passes/PackedVisibilityPass.js";
import { nativeWinnerGeometry } from "../../ResidentWinnerGeometry.js";
import { WorldRayScene } from "../../rayquery/WorldRayScene.js";
import { planWorldRayMaterials, type WorldRayMaterialPlan } from "../../rayquery/WorldRayMaterial.js";
import { geometryQueryCut, type GeometryQueryCut } from "../../../gpu/GeometryQueryCut.js";
import type { GeometryProductDescriptorV1 } from "../../../assets/geometry-product/GeometryProductV1.js";
import { SurfelGiPool } from "./SurfelGiPool.js";
import { SurfelGiGrid } from "./SurfelGiGrid.js";
import { SurfelGiSpawn } from "./SurfelGiSpawn.js";
import { SurfelGiScreen } from "./SurfelGiScreen.js";
import { SurfelGiIntegrator } from "./SurfelGiIntegrator.js";
import { SurfelGiLifecycle } from "./SurfelGiLifecycle.js";
import type { SurfelGiSettings } from "./SurfelGiSettings.js";
import { SURFEL_GI_DEBUG_VIEWS } from "./SurfelGiSettings.js";
import type { ResourceHandle, AccountedResourceCategory } from "../../../gpu/ResourceAccounting.js";

interface ViewState {
  readonly pool: SurfelGiPool;
  readonly grid: SurfelGiGrid;
  readonly spawn: SurfelGiSpawn;
  screen: SurfelGiScreen;
  integrator: SurfelGiIntegrator | null;
  integralKey: readonly unknown[];
  parity: 0 | 1;
  frame: number;
  origin: readonly [number, number, number];
  completion: Promise<void>;
  poisoned: boolean;
  pending: GPUCommandContext | null;
}

export interface SurfelGiRendererFrame {
  readonly owner: SurfelGiRenderer;
  readonly view: GPUViewContext;
  readonly settings: SurfelGiSettings;
  readonly diffuse: GPUTexture;
  readonly query: WorldRayScene;
  readonly lifecycle: SurfelGiLifecycle;
  readonly state: ViewState;
  readonly command: GPUCommandContext;
  readonly camera: readonly [number, number, number];
  readonly integrator: SurfelGiIntegrator;
  readonly screen: SurfelGiScreen;
}

/** Per-View persistent cache, shared immutable WorldRay scene. Renderer remains
 * the composition root; this owner never submits or reads GPU work on CPU. */
export class SurfelGiRenderer {
  private readonly views = new Map<GPUViewContext, ViewState>();
  private query: WorldRayScene | null = null;
  private materialLease: NativeSceneGiLease | null = null;
  private materials: WorldRayMaterialPlan | null = null;
  private materialDirectory: GPUBuffer | null = null;
  private lifecycle: SurfelGiLifecycle | null = null;
  private noise: GPUTexture | null = null;
  private noiseReady: Promise<void> | null = null;
  private readonly black: GPUTexture;
  private readonly sampler: GPUSampler;
  private readonly blackView: GPUTextureView;
  private noiseView: GPUTextureView | null = null;
  private demandSnapshot: GeometryQueryInstanceSnapshot | null = null;
  private readonly queryDemand = new Map<
    VirtualGeometryResidency,
    { working: GeometryQueryWorkingSet; cut: GeometryQueryCut; empty: GeometryQueryCut }
  >();
  private demandFrame = 0;
  private queryDemandError: unknown;
  private selectedCuts: readonly GeometryQueryCut[] = [];
  private pendingScene: GPUCommandContext | null = null;
  private stopped = false;
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly retiringViews = new Set<Promise<void>>();
  private readonly retiringScenes = new Set<Promise<void>>();
  private readonly preparations = new Set<Promise<SurfelGiRendererFrame>>();
  private readonly diagnostics = new WeakMap<GPUViewContext, Readonly<Record<string, number>>>();
  private diagnosticRequest: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (cause: unknown) => void;
  } | null = null;

  private releaseQueryDemand(): void {
    for (const entry of this.queryDemand.values()) entry.working.retire();
    this.queryDemand.clear();
    this.demandSnapshot?.destroy();
    this.demandSnapshot = null;
  }

  private retireScene(
    query: WorldRayScene,
    lease: NativeSceneGiLease | null,
    directory: GPUBuffer | null,
  ): void {
    const retirement = query.retire().then(() => {
      lease?.release();
      if (directory !== null) this.releaseResource(directory);
    });
    this.retiringScenes.add(retirement);
    void retirement.then(() => this.retiringScenes.delete(retirement));
  }

  constructor(
    private readonly graphics: GraphicsContext,
    readonly deviceEpoch: number,
  ) {
    this.black = graphics.device.createTexture({
      label: "SurfelGI/black environment",
      size: [1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.sampler = graphics.samplers.obtain({ minFilter: "linear", magFilter: "linear" });
    this.blackView = this.black.createView();
    this.accountResource(this.black, "resident", 4);
    const weak = new WeakRef(this);
    void graphics.device.lost.then(() => weak.deref()?.retire(Promise.resolve()));
  }

  private accountResource(
    resource: GPUBuffer | GPUTexture,
    category: AccountedResourceCategory,
    textureBytes?: number,
  ): void {
    const handle = this.graphics.resource_accounting.created(
      {
        kind: textureBytes === undefined ? "buffer" : "texture",
        category,
        owner: "SurfelGI/World",
        label: resource.label,
        bytes: textureBytes ?? (resource as GPUBuffer).size,
      },
      resource,
    );
    this.handles.set(resource, handle);
  }

  private releaseResource(resource: GPUBuffer | GPUTexture): void {
    resource.destroy();
    const handle = this.handles.get(resource);
    if (handle !== undefined) {
      this.graphics.resource_accounting.destroyed(handle);
      this.handles.delete(resource);
    }
  }

  private prepareNoise(): Promise<void> {
    return (this.noiseReady ??= (async () => {
      const response = await fetch(new URL("../../assets/surfel-gi/blue-noise-rgba8.bin", import.meta.url));
      if (!response.ok) throw new Error(`Surfel GI pinned noise fetch failed: ${response.status}`);
      const bytes = await response.arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const hash = [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
      if (hash !== "c7846c1875023868952e4605b1d54178d978a47285147f839203567d31001723")
        throw new Error("Surfel GI pinned blue-noise hash mismatch");
      if (this.stopped) throw new Error("Surfel GI noise preparation cancelled");
      this.noise = this.graphics.device.createTexture({
        label: "SurfelGI/WebGIYA CC0 blue noise",
        size: [1024, 1024],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.accountResource(this.noise, "resident", 4 * 1024 * 1024);
      this.graphics.device.queue.writeTexture(
        { texture: this.noise },
        bytes,
        { bytesPerRow: 4096 },
        [1024, 1024],
      );
      this.noiseView = this.noise.createView();
    })());
  }

  prepare(input: {
    command: GPUCommandContext;
    settings: SurfelGiSettings;
    world: GpuRenderWorldRuntime;
    products: readonly VirtualGeometryResidency[];
    streaming?: GeometryPageStreamingRuntimeV1;
    width: number;
    height: number;
    view: GPUViewContext;
    lights: GPULightCollection;
    physical: PhysicalEnvironmentView | null;
    authoredEnvironment: boolean;
  }): Promise<SurfelGiRendererFrame> {
    const preparation = this.prepareFrame(input);
    this.preparations.add(preparation);
    void preparation.then(
      () => this.preparations.delete(preparation),
      () => this.preparations.delete(preparation),
    );
    return preparation;
  }

  private assertPreparing(command: GPUCommandContext): void {
    if (command.closed || this.stopped) throw new Error("Surfel GI preparation cancelled");
  }

  private async prepareFrame(input: {
    command: GPUCommandContext;
    settings: SurfelGiSettings;
    world: GpuRenderWorldRuntime;
    products: readonly VirtualGeometryResidency[];
    streaming?: GeometryPageStreamingRuntimeV1;
    width: number;
    height: number;
    view: GPUViewContext;
    lights: GPULightCollection;
    physical: PhysicalEnvironmentView | null;
    authoredEnvironment: boolean;
  }): Promise<SurfelGiRendererFrame> {
    if (this.stopped) throw new Error("Surfel GI owner has retired");
    const { command, world, settings, view } = input;
    await this.prepareNoise();
    if (command.closed || this.stopped) throw new Error("Surfel GI preparation cancelled");
    const source = this.graphics.gpu_scene.queryBindings(command);
    if (this.lifecycle === null || this.lifecycle.capacity < source.highWaterCount) {
      const previous = this.lifecycle;
      const candidate = await SurfelGiLifecycle.create(
        command.device,
        Math.max(1, source.highWaterCount),
        this.graphics.resource_accounting,
      );
      if (command.closed || this.stopped) {
        candidate.destroy();
        this.assertPreparing(command);
      }
      this.lifecycle = candidate;
      if (previous !== null) candidate.inherit(command, previous);
      command.observeSubmission({
        submitted: (fence) => {
          if (previous !== null)
            void fence.then(
              () => previous.destroy(),
              () => previous.destroy(),
            );
        },
        aborted: () => {
          this.lifecycle = previous;
          candidate.destroy();
        },
        failed: () => {
          this.lifecycle = previous;
          void command.device.queue.onSubmittedWorkDone().then(
            () => candidate.destroy(),
            () => candidate.destroy(),
          );
        },
      });
    }
    if (this.pendingScene !== null && this.pendingScene !== command)
      throw new Error("WorldRay has an unsubmitted scene producer");
    if (this.queryDemandError !== undefined) throw this.queryDemandError;
    if (
      this.demandSnapshot === null ||
      !this.demandSnapshot.isCurrent(command) ||
      input.products.length !== this.queryDemand.size ||
      input.products.some((product) => !this.queryDemand.has(product))
    ) {
      for (const entry of this.queryDemand.values()) entry.working.retire();
      this.queryDemand.clear();
      this.demandSnapshot?.destroy();
      const snapshot = new GeometryQueryInstanceSnapshot(
        command.device,
        this.graphics.gpu_scene,
        world.instanceHandle,
        this.graphics.resource_accounting,
        command
      );
      this.demandSnapshot = snapshot;
      const frame = ++this.demandFrame;
      try {
        // Donor GI rays have unbounded t_max. Preserve that domain: GPU reduction
        // eliminates products/assets with no world instances, never distant occluders.
        // A finite camera envelope here would fabricate sky visibility.
        for (const product of input.products) {
          const empty = geometryQueryCut(
            product.descriptor,
            Array.from({ length: product.descriptor.assetRecords.byteLength / 128 }, () => ({
              active: false,
              domain: null,
              maximumError: 0
            }))
          );
          const working = await GeometryQueryWorkingSet.create(command.device, snapshot, product, {
            voxelSize: 1,
            errorFraction: 0,
            receiver: [0, 0, 0],
            angularFootprint: 0,
            maximumBytes: 16 * 1024 ** 2
          });
          this.queryDemand.set(product, { working, cut: empty, empty });
          this.assertPreparing(command);
          working.encode(command, frame);
        }
        command.observeSubmission({
          submitted: (fence) => {
            void fence
              .then(async () => {
                if (this.stopped || this.demandSnapshot !== snapshot) return;
                for (const [product, entry] of this.queryDemand) {
                  if (this.stopped || this.demandSnapshot !== snapshot) return;
                  const cut = await entry.working.consumeCompleted(frame + 1, input.streaming);
                  if (this.stopped || this.demandSnapshot !== snapshot) return;
                  if (cut) entry.cut = cut;
                  if (entry.working.error !== undefined) throw entry.working.error;
                }
              })
              .catch((error) => {
                if (!this.stopped && this.demandSnapshot === snapshot) this.queryDemandError = error;
              });
          },
          aborted: () => {
            if (this.demandSnapshot === snapshot) this.releaseQueryDemand();
          },
          failed: (error) => {
            this.queryDemandError = error;
          }
        });
      } catch (error) {
        this.releaseQueryDemand();
        throw error;
      }
    }
    const selectedCuts = input.products.map((product, index) => {
      const cut = this.queryDemand.get(product)!.cut;
      input.streaming?.requestQueryCut(
        product,
        cut,
        performance.now(),
        this.queryDemand.get(product)!.working
      );
      // The live WorldRay scene owns page pins for its cut. A stable frame can
      // reuse that lease instead of rescanning every exact source page.
      if (this.query?.valid && this.selectedCuts[index] === cut) return cut;
      if (product.queryPagesAvailable(cut.pages, command)) return cut;
      return this.queryDemand.get(product)!.empty;
    });
    const changed =
      this.query === null ||
      !this.query.valid ||
      !this.query.source.isCurrent(command) ||
      this.materialLease === null ||
      !this.materialLease.isCurrent(command) ||
      this.selectedCuts.length !== selectedCuts.length ||
      selectedCuts.some((cut, i) => cut !== this.selectedCuts[i]);
    if (changed) {
      if (this.pendingScene !== null) throw new Error("WorldRay source changed during one frame preparation");
      const lease = world.nativeMaterials!.retainGi(command);
      let query: WorldRayScene | null = null;
      let directory: GPUBuffer | null = null;
      try {
        const materials = planWorldRayMaterials(lease.materials);
        directory = command.device.createBuffer({
          label: "WorldRay/material coverage directory",
          size: materials.directory.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        this.accountResource(directory, "resident");
        command.uploadRegions([
          { destination: directory, destinationOffset: 0, bytes: new Uint8Array(materials.directory.buffer) },
        ]);
        query = await WorldRayScene.create(
          command.device,
          this.graphics.gpu_scene,
          world.instanceHandle,
          input.products,
          directory,
          command,
          materials,
          selectedCuts,
          this.graphics.resource_accounting,
          this.demandSnapshot!
        );
        this.assertPreparing(command);
        query.encode(command);
        const old = this.query,
          oldLease = this.materialLease,
          oldDirectory = this.materialDirectory;
        const oldMaterials = this.materials,
          oldCuts = this.selectedCuts;
        this.query = query;
        this.materialLease = lease;
        this.materialDirectory = directory;
        this.materials = materials;
        this.selectedCuts = selectedCuts;
        this.pendingScene = command;
        const candidate = query,
          candidateDirectory = directory;
        const rollback = () => {
          this.pendingScene = null;
          this.query = old;
          this.materialLease = oldLease;
          this.materialDirectory = oldDirectory;
          this.materials = oldMaterials;
          this.selectedCuts = oldCuts;
          this.retireScene(candidate, lease, candidateDirectory);
        };
        command.observeSubmission({
          submitted: () => {
            this.pendingScene = null;
            if (old !== null) this.retireScene(old, oldLease, oldDirectory);
          },
          aborted: rollback,
          failed: rollback,
        });
      } catch (error) {
        if (query !== null) {
          const captured = directory;
          this.retireScene(query, lease, captured);
        } else {
          if (directory !== null) this.releaseResource(directory);
          lease.release();
        }
        throw error;
      }
    }
    let state = this.views.get(view);
    if (state !== undefined && state.pending !== null)
      throw new Error("Surfel GI View already has an unsubmitted frame");
    if (
      state !== undefined &&
      (state.pool.layout.capacity !== settings.capacity ||
        state.grid.cascades !== settings.cascades ||
        state.poisoned)
    ) {
      this.releaseView(view);
      state = undefined;
    }
    if (state === undefined) {
      const pool = new SurfelGiPool(command.device, settings.capacity, this.graphics.resource_accounting);
      let grid: SurfelGiGrid | undefined;
      let spawn: SurfelGiSpawn | undefined;
      try {
        grid = await SurfelGiGrid.create(pool, settings.cascades);
        this.assertPreparing(command);
        spawn = await SurfelGiSpawn.create(pool, grid.buffer, settings.cascades);
        this.assertPreparing(command);
        const screen = await SurfelGiScreen.create(
          pool,
          grid,
          input.width,
          input.height
        );
        if (command.closed || this.stopped) {
          screen.destroy();
          this.assertPreparing(command);
        }
        state = {
          pool,
          grid,
          spawn,
          screen,
          integrator: null,
          integralKey: [],
          parity: 0,
          frame: 0,
          origin: [0.001, 0.001, 0.001],
          completion: Promise.resolve(),
          poisoned: false,
          pending: null,
        };
        this.views.set(view, state);
      } catch (error) {
        spawn?.destroy();
        grid?.destroy();
        pool.destroy();
        throw error;
      }
    }
    const previousScreen = state.screen,
      previousIntegrator = state.integrator,
      previousKey = state.integralKey;
    if (state.screen.width !== input.width || state.screen.height !== input.height) {
      const resized = await SurfelGiScreen.create(
        state.pool,
        state.grid,
        input.width,
        input.height
      );
      if (command.closed || this.stopped || state.poisoned) {
        resized.destroy();
        throw new Error("Surfel GI View retired during screen preparation");
      }
      state.screen = resized;
    }
    const environment = input.authoredEnvironment
      ? input.lights.authoredIbl.views.radiance
      : (input.physical?.ibl?.views.radiance ?? this.blackView);
    const feedback = this.materials!.virtualTextures
      ? this.graphics.texture_residency.virtualTextures?.frameFeedback
      : undefined;
    const key = [
      this.query,
      this.materials,
      environment,
      feedback,
      input.physical?.parameters,
      input.physical?.luts.views.transmittance,
      input.physical?.clouds?.parameters,
      settings.diagnostics,
    ];
    if (state.integrator === null || key.some((value, i) => value !== state!.integralKey[i])) {
      try {
        const candidate = await SurfelGiIntegrator.create(
          state.pool,
          state.grid,
          this.query!,
          this.materials!,
          this.noiseView!,
          environment,
          this.sampler,
          feedback,
          input.physical ?? undefined,
          settings.diagnostics,
        );
        if (command.closed || this.stopped || state.poisoned) {
          candidate.destroy();
          throw new Error("Surfel GI View retired during integration preparation");
        }
        state.integrator = candidate;
      } catch (error) {
        if (state.screen !== previousScreen) state.screen.destroy();
        state.screen = previousScreen;
        throw error;
      }
      state.integralKey = key;
    }
    const camera = [
      view.camera.camera.worldMatrix[12]!,
      view.camera.camera.worldMatrix[13]!,
      view.camera.camera.worldMatrix[14]!,
    ] as const;
    const captured = state,
      screen = state.screen,
      integrator = state.integrator!;
    state.pending = command;
    const rollback = () => {
      captured.pending = null;
      captured.screen = previousScreen;
      captured.integrator = previousIntegrator;
      captured.integralKey = previousKey;
      if (screen !== previousScreen) screen.destroy();
      if (integrator !== previousIntegrator) integrator.destroy();
    };
    command.observeSubmission({
      submitted: (fence) => {
        captured.pending = null;
        captured.completion = fence;
        if (screen !== previousScreen)
          void fence.then(
            () => previousScreen.destroy(),
            () => previousScreen.destroy(),
          );
        if (previousIntegrator !== null && integrator !== previousIntegrator)
          void fence.then(
            () => previousIntegrator.destroy(),
            () => previousIntegrator.destroy(),
          );
        void fence.catch(() => {
          captured.poisoned = true;
        });
      },
      aborted: rollback,
      failed: () => {
        captured.pending = null;
        captured.poisoned = true;
        // Failure may follow submission. Replaced owners must outlive all
        // potentially submitted commands, not leak or retire immediately.
        const retireReplaced = () => {
          if (screen !== previousScreen) previousScreen.destroy();
          if (previousIntegrator !== null && integrator !== previousIntegrator) previousIntegrator.destroy();
        };
        void command.device.queue.onSubmittedWorkDone().then(retireReplaced, retireReplaced);
      },
    });
    return {
      owner: this,
      view,
      settings,
      diffuse: screen.diffuse,
      query: this.query!,
      lifecycle: this.lifecycle!,
      state,
      command,
      camera,
      integrator,
      screen,
    };
  }

  encode(frame: SurfelGiRendererFrame, job: PackedVisibilityJob, visibility: GPUTextureView): void {
    const { state, command, settings, view, query } = frame;
    if (state.poisoned || command.closed || this.stopped || state.pending !== command)
      throw new Error("Surfel GI frame is unavailable");
    const source = this.graphics.gpu_scene.queryBindings(command);
    query.source.assertCurrent(command);
    frame.lifecycle.encode(command, source, job.runtime.nativeMaterials!.publication.data);
    const previousParity = state.parity,
      parity = (1 - previousParity) as 0 | 1,
      serial = (state.frame + 1) >>> 0;
    command.diagnostics?.hostFact("gi.queryRevision", query.source.contentRevision);
    command.diagnostics?.hostFact("gi.historyInputValid", Number(state.frame > 0));
    state.spawn.prepare(
      command,
      state.screen.candidates,
      frame.lifecycle.buffer,
      frame.camera,
      state.origin,
      serial,
      previousParity,
      parity,
      state.screen.tiles,
      frame.lifecycle.capacity,
    );
    const geometry = nativeWinnerGeometry(job.prepared.execution, job.runtime);
    const screen = {
      geometry,
      visibility,
      lifecycle: frame.lifecycle.buffer,
      instanceCapacity: frame.lifecycle.capacity,
      camera: frame.camera,
      viewMatrix: view.camera.camera.viewMatrix,
      inverseViewProjection: view.camera.view_projection_matrix_inverse,
      previousOrigin: state.origin,
      frame: serial,
      previousParity,
      parity,
      radialDepth: settings.radialDepth,
      debug: SURFEL_GI_DEBUG_VIEWS.indexOf(settings.debug),
      diagnostics: settings.diagnostics,
    };
    state.screen.find(command, screen);
    state.spawn.allocate(command, state.screen.candidates, frame.lifecycle.buffer, state.screen.tiles);
    state.grid.encode(command, frame.camera, parity);
    const sun = view.environment.scene.physical_environment;
    frame.integrator.encode(command, {
      camera: frame.camera,
      sunDirection: sun.sunDirectionWorld,
      sunIrradiance: sun.solarEnabled ? sun.sunIrradiance : [0, 0, 0],
      environmentScale: settings.environmentScale,
      directScale: settings.directScale,
      indirectScale: settings.multiBounce ? settings.indirectScale : 0,
      environmentLod: 4,
      albedoBoost: settings.albedoBoost,
      frame: serial,
      previousParity,
      parity,
      baseSamples: settings.baseSamples,
      guidingStrength: settings.guiding ? settings.guidingStrength : 0,
      radialDepth: settings.radialDepth,
    });
    state.screen.resolve(command, screen);
    this.encodeDiagnostics(command, state, view);
    query.observeUse(command);
    command.observeSubmission({
      submitted: (fence) => {
        state.parity = parity;
        state.frame = serial;
        state.origin = frame.camera.map((v) => Math.floor(v / 0.2) * 0.2 + 0.001) as [number, number, number];
        state.completion = fence;
        void fence.catch(() => {
          state.poisoned = true;
        });
      },
      aborted: () => {},
      failed: () => {
        state.poisoned = true;
      },
    });
  }

  get cost() {
    return {
      views: this.views.size,
      poolBytes: [...this.views.values()].reduce((n, view) => n + view.pool.byteLength, 0),
      gridBytes: [...this.views.values()].reduce((n, view) => n + view.grid.buffer.size, 0),
      productionCutover: true,
      diagnostics: [...this.views.keys()].map((view) => this.diagnostics.get(view) ?? null),
      frames: [...this.views.values()].map((state) => state.frame),
      coreDispatches: 14,
      lifecycleDispatches: 1,
      memoryBytes:
        [...this.views.values()].reduce(
          (n, state) =>
            n +
            state.pool.byteLength +
            state.grid.buffer.size +
            state.screen.candidates.size +
            state.screen.width * state.screen.height * 8 +
            state.pool.layout.capacity * 544,
          0,
        ) + [...this.views.values()].reduce((bytes, state) => bytes + 64 + 64 + 224 + 112, 0),
      memoryScope:
        "View working set only; shared WorldRay/geometry/material/VT, lifecycle, noise and retiring resources are in resourceAccounting",
      resourceAccounting: this.graphics.resource_accounting.snapshot(),
    };
  }

  /** Explicit asynchronous diagnostic readback, never a frame work decision. */
  readDiagnostics(): Promise<void> {
    if (this.stopped || this.views.size === 0) return Promise.resolve();
    if (this.diagnosticRequest !== null) return this.diagnosticRequest.promise;
    let resolve!: () => void;
    let reject!: (cause: unknown) => void;
    const promise = new Promise<void>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    this.diagnosticRequest = { promise, resolve, reject };
    return promise;
  }

  private encodeDiagnostics(command: GPUCommandContext, state: ViewState, view: GPUViewContext): void {
    const request = this.diagnosticRequest;
    if (request === null) return;
    this.diagnosticRequest = null;
    const read = command.device.createBuffer({
      size: 512 + (state.grid.cells + 1) * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    this.accountResource(read, "readback");
    command.copyBufferToBuffer(state.pool.control, 0, read, 0, 512);
    command.copyBufferToBuffer(state.grid.buffer, 0, read, 512, (state.grid.cells + 1) * 4);
    command.observeSubmission({
      submitted: (fence) => {
        void fence.then(
          async () => {
            try {
              await read.mapAsync(GPUMapMode.READ);
              const words = new Uint32Array(read.getMappedRange());
              const occupied: number[] = [];
              for (let cell = 0; cell < state.grid.cells; cell++) {
                const count = words[128 + cell + 1]! - words[128 + cell]!;
                if (count > 0) occupied.push(count);
              }
              occupied.sort((a, b) => a - b);
              const percentile = (quantile: number) => {
                const target = Math.ceil(words[27]! * quantile);
                let sum = 0;
                for (let i = 0; i <= 64; i++) {
                  sum += words[32 + i]!;
                  if (sum >= target) return i;
                }
                return 0;
              };
              this.diagnostics.set(
                view,
                Object.freeze({
                  active: words[1]!,
                  new: words[2]!,
                  retired: words[3]!,
                  rejectedSpawn: words[4]!,
                  fault: words[8]!,
                  memberships: words[9]!,
                  giRays: words[20]!,
                  probes: words[21]!,
                  sunRays: words[22]!,
                  hits: words[23]!,
                  nodes: words[24]!,
                  failedCohorts: words[25]!,
                  misses: words[26]!,
                  rays: words[20]! + words[21]! + words[22]!,
                  gridCells: state.grid.cells,
                  occupiedGridCells: occupied.length,
                  gridOccupancyMean: words[9]! / Math.max(1, occupied.length),
                  gridOccupancyP50: occupied[Math.max(0, Math.ceil(occupied.length * 0.5) - 1)] ?? 0,
                  gridOccupancyP95: occupied[Math.max(0, Math.ceil(occupied.length * 0.95) - 1)] ?? 0,
                  gridOccupancyMaximum: occupied.at(-1) ?? 0,
                  raysPerSurfel: words[20]! / Math.max(1, words[1]!),
                  nodesPerRay: words[24]! / Math.max(1, words[20]! + words[22]!),
                  averageSurfelsPerPixel: words[28]! / Math.max(1, words[27]!),
                  p50SurfelsPerPixel: percentile(0.5),
                  p95SurfelsPerPixel: percentile(0.95),
                  maximumSurfelsPerPixel: words[29]!,
                }),
              );
              read.unmap();
              request.resolve();
            } catch (error) {
              request.reject(error);
            } finally {
              this.releaseResource(read);
            }
          },
          (error) => {
            this.releaseResource(read);
            request.reject(error);
          },
        );
      },
      aborted: () => {
        this.releaseResource(read);
        request.resolve();
      },
      failed: (error) => {
        this.releaseResource(read);
        request.reject(error);
      },
    });
  }

  releaseView(view: GPUViewContext): void {
    const state = this.views.get(view);
    if (state === undefined) return;
    this.views.delete(view);
    state.poisoned = true;
    state.pool.markRetired();
    const destroy = () => {
      state.integrator?.destroy();
      state.screen.destroy();
      state.spawn.destroy();
      state.grid.destroy();
      state.pool.destroy();
    };
    const fence = state.pending?.gpuDone ?? state.completion;
    // Cold async preparation may still hold this View's buffers before it has
    // registered its command observer. Wait for it to settle as well.
    const retirement = Promise.allSettled([fence, ...this.preparations]).then(destroy);
    this.retiringViews.add(retirement);
    void retirement.then(() => this.retiringViews.delete(retirement));
  }

  async releaseWorld(_runtime: GpuRenderWorldRuntime, fence: Promise<void>): Promise<void> {
    await Promise.allSettled(this.preparations);
    if (this.pendingScene !== null) throw new Error("WorldRay retirement requires its frame settlement");
    for (const view of [...this.views.keys()]) this.releaseView(view);
    const query = this.query,
      lease = this.materialLease,
      directory = this.materialDirectory;
    this.query = null;
    this.materialLease = null;
    this.materialDirectory = null;
    this.materials = null;
    this.selectedCuts = [];
    this.diagnosticRequest?.resolve();
    this.diagnosticRequest = null;
    await fence;
    await Promise.all(this.retiringViews);
    await query?.retire();
    lease?.release();
    if (directory !== null) this.releaseResource(directory);
    await Promise.all(this.retiringScenes);
  }

  retire(fence: Promise<void>): void {
    if (this.stopped) return;
    this.stopped = true;
    this.releaseQueryDemand();
    this.diagnosticRequest?.resolve();
    this.diagnosticRequest = null;
    for (const view of [...this.views.keys()]) this.releaseView(view);
    const destroy = async () => {
      await Promise.allSettled(this.preparations);
      for (const view of [...this.views.keys()]) this.releaseView(view);
      await Promise.all(this.retiringViews);
      await this.query?.retire();
      await Promise.all(this.retiringScenes);
      this.materialLease?.release();
      if (this.materialDirectory !== null) this.releaseResource(this.materialDirectory);
      this.lifecycle?.destroy();
      if (this.noise !== null) this.releaseResource(this.noise);
      this.releaseResource(this.black);
    };
    void fence.then(destroy, destroy);
  }
}
