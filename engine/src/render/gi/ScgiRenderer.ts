import { scgiExecutionCapacity } from "./ScgiEstimatorLayout.js";
import { scgiReceiverSnapshotCost } from "./ScgiReceiverSnapshot.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { PhysicalEnvironmentRuntime } from "../environment/PhysicalEnvironmentRuntime.js";
import type { PackedVisibilityJob } from "../passes/PackedVisibilityPass.js";
import type { GPUViewContext } from "../ViewContext.js";
import { scgiInteger } from "./ScgiCapacity.js";
import { nativeWinnerGeometry } from "../MeshletBucketRaster.js";
import { ScgiRuntime, type ScgiFrameTransaction } from "./ScgiRuntime.js";
import { ScgiCache } from "./ScgiCache.js";
import { ScgiAnchors } from "./ScgiAnchors.js";
import { ScgiFilter } from "./ScgiFilter.js";
import { ScgiInvalidation } from "./ScgiInvalidation.js";
import { ScgiEstimator } from "./ScgiEstimator.js";
import { ScgiQueryScene } from "./ScgiQueryScene.js";
import { ScgiQueryScenePublication } from "./ScgiQueryScenePublication.js";
import {
  surfaceCacheGiFilter,
  surfaceCacheGiUpdateCapacity,
  type SurfaceCacheGiSettings
} from "./SurfaceCacheGiSettings.js";
import { geometryQueryCut } from "../../gpu/GeometryQueryCut.js";
import type { GeometryQueryCut } from "../../gpu/GeometryQueryCut.js";
import type { GeometryProductDescriptorV1 } from "../../assets/geometry-product/GeometryProductV1.js";
import { ScgiGather, type ScgiGatherFrame } from "./ScgiGather.js";

export interface ScgiRendererFrame {
  readonly owner: ScgiRenderer;
  readonly transaction: ScgiFrameTransaction;
  readonly query: ScgiQueryScene;
  readonly estimator: ScgiEstimator;
  readonly settings: SurfaceCacheGiSettings;
  readonly view: GPUViewContext;
  readonly camera: readonly [number, number, number];
  readonly cacheFocus: readonly [number, number, number];
  readonly previousValid: boolean;
  readonly lightingChanged: boolean;
  readonly queryRevision: number;
  readonly gather: ScgiGatherFrame | null;
}

interface ScreenResources {
  configuration: string;
  cache?: ScgiCache;
  anchors?: ScgiAnchors;
  filter?: ScgiFilter;
  gather: ScgiGather | null;
  gatherKey: string;
}

/** Composition of the existing GI owners. Asynchronous preparation borrows the
 * open Renderer command; all GPU writes still execute in that single submit.
 * Scene snapshots are replaced only when their source publication changes. */
export class ScgiRenderer {
  readonly runtime: ScgiRuntime;
  private readonly scenes = new ScgiQueryScenePublication();
  private readonly screens = new Map<GPUViewContext, ScreenResources>();
  private readonly frames = new WeakMap<GPUCommandContext, ScgiRendererFrame>();
  private screen(view: GPUViewContext): ScreenResources {
    let state = this.screens.get(view);
    if (!state) {
      state = { configuration: "", gather: null, gatherKey: "" };
      this.screens.set(view, state);
    }
    return state;
  }
  releaseView(view: GPUViewContext): void {
    this.screens.get(view)?.gather?.retire();
    this.screens.delete(view);
    this.runtime.releaseView(view);
  }
  private invalidation: ScgiInvalidation | null = null;
  private estimator: ScgiEstimator | null = null;
  private estimatorKey = "";
  private lastFence: Promise<void> = Promise.resolve();
  private stopped = false;
  private committedLighting = "";
  private committedCacheFocus: readonly [number, number, number] | null = null;
  private committedFocusMode: "camera" | "explicit" = "camera";
  private readonly exactCuts = new WeakMap<GeometryProductDescriptorV1, GeometryQueryCut>();
  private sceneEpoch = 0;
  private sourceSceneEpoch = -1;
  private voxelSize = 0;
  private queryRevision = 0;
  private readonly queryRevisions = new WeakMap<ScgiQueryScene, number>();

  constructor(
    private readonly graphics: GraphicsContext,
    readonly deviceEpoch: number
  ) {
    this.runtime = new ScgiRuntime(graphics.device, deviceEpoch, graphics.resource_accounting);
  }

  /** Compound macro write domain: private work stays with its actual owner. */
  graphWork(frame: ScgiRendererFrame) {
    return {
      estimator: this.estimator,
      invalidation: this.invalidation,
      gather: this.screen(frame.view).gather
    };
  }

  get cost() {
    const runtime = this.runtime.snapshot();
    const query = this.scenes.current?.byteLength ?? 0;
    const retainedReceiverBytes = this.runtime.retainedReceiverBytes(this.scenes.current?.receiverSnapshot);
    const estimator = this.estimator?.cost;
    const invalidation = this.invalidation?.cost.privateBytes ?? 0;
    return {
      runtime,
      queryBytes: query,
      supportIndexBytesPerView: this.runtime.currentPlan?.support.bytes ?? 0,
      receiverPublications: scgiReceiverSnapshotCost(this.graphics.device),
      retainedReceiverBytes,
      screenProduct: {
        receiverStride: 64,
        fieldStride: 64,
        halfPixels: this.runtime.currentPlan?.halfPixels ?? 0,
        screenDivisor: this.runtime.currentPlan?.profile.screenDivisor ?? 0,
        nativeTaps: 4,
        nativeMissRecoveryCandidates: 11,
        nativeHalfRadius: 5,
        snapshotBytesPerInstance: 112,
        snapshotForwardBytesPerPhysicalSlot: 4,
        snapshotReverseBytesPerQueryInstance: 4
      },
      cacheDomain: {
        focusMode: this.committedFocusMode,
        focus: this.committedCacheFocus,
        maximumRadius:
          this.runtime.currentPlan === null
            ? 0
            : this.voxelSize *
              2 ** (this.runtime.currentPlan.profile.cascades - 1) *
              (this.runtime.currentPlan.profile.resolution * 0.5 - 0.5),
        note: "Bounded world support around focus, not distance attenuation or unlimited far GI"
      },
      queryArenas: this.scenes.current?.arenas.length ?? 0,
      estimator,
      invalidationBytes: invalidation,
      gather: [...this.screens.values()].map((screen) => screen.gather?.cost),
      currentOwnedBytes:
        runtime.totalBytes +
        query +
        retainedReceiverBytes +
        (estimator?.privateBytes ?? 0) +
        invalidation +
        [...this.screens.values()].reduce((sum, screen) => sum + (screen.gather?.cost.ownedBytes ?? 0), 0) +
        [...this.screens.values()].reduce(
          (sum, screen) => sum + (screen.gather?.cost.queryPrivateBytes ?? 0),
          0
        ),
      note: "Excludes borrowed geometry/textures, retired query/estimator generations, directory and driver allocations"
    };
  }

  prepare(input: {
    command: GPUCommandContext;
    settings: SurfaceCacheGiSettings;
    world: GpuRenderWorldRuntime;
    products: readonly VirtualGeometryResidency[];
    streaming?: GeometryPageStreamingRuntimeV1;
    width: number;
    height: number;
    sceneEpoch: number;
    viewEpoch: number;
    view: GPUViewContext;
    lights: GPULightCollection;
    physical: PhysicalEnvironmentRuntime | null;
    authoredEnvironment: boolean;
    previousValid: boolean;
  }): ScgiRendererFrame | Promise<ScgiRendererFrame> {
    const steps = this.prepareSteps(input);
    const first = steps.next();
    if (first.done) {
      return first.value;
    }
    const resume = async (pending: Promise<unknown>): Promise<ScgiRendererFrame> => {
      let result: IteratorResult<Promise<unknown>, ScgiRendererFrame> = first;
      while (!result.done) {
        let value: unknown;
        try {
          value = await pending;
        } catch (error) {
          result = steps.throw(error);
          if (!result.done) {
            pending = result.value;
          }
          continue;
        }
        result = steps.next(value);
        if (!result.done) {
          pending = result.value;
        }
      }
      return result.value;
    };
    return resume(first.value);
  }

  private *prepareSteps(
    input: Parameters<ScgiRenderer["prepare"]>[0]
  ): Generator<Promise<unknown>, ScgiRendererFrame, any> {
    if (this.stopped) {
      throw new Error("SCGI renderer has retired");
    }
    const { command, settings, world, view, width, height } = input;
    const screen = this.screen(view);
    this.runtime.selectView(view);
    const master = this.frames.get(command);
    const reset = this.sourceSceneEpoch !== input.sceneEpoch || this.voxelSize !== settings.voxelSize;
    const sceneEpoch = this.sceneEpoch + Number(reset);
    command.observeSubmission({
      submitted: () => {
        this.sceneEpoch = sceneEpoch;
        this.sourceSceneEpoch = input.sceneEpoch;
        this.voxelSize = settings.voxelSize;
      },
      aborted: () => {},
      failed: () => {}
    });
    const assertPreparing = (): void => {
      if (this.stopped || command.closed) {
        throw new Error("SCGI preparation belongs to a cancelled command");
      }
    };
    // Only submission advances the retirement fence. An aborted frame must
    // never replace the last successful consumer with a rejected future.
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
      },
      aborted: () => {
        this.retireEstimator();
      },
      failed: () => {
        this.runtime.poison(new Error("SCGI submission failed"), this.deviceEpoch);
      }
    });
    const worldChanged = this.scenes.frameReadable(command)?.runtime !== world;
    if (worldChanged && !master) {
      this.retireEstimator();
    }
    const camera = [
      view.camera.camera.worldMatrix[12]!,
      view.camera.camera.worldMatrix[13]!,
      view.camera.camera.worldMatrix[14]!
    ] as const;
    // All-active capacity changes ray counts as well as raw storage. Reject
    // unrepresentable work before configuring any persistent GI allocation.
    const updateCapacity = surfaceCacheGiUpdateCapacity(settings);
    scgiInteger(updateCapacity * settings.hemisphereSamples, "admitted hemisphere work", 1, 0xfffffffe);
    const configuration = JSON.stringify([
      width,
      height,
      settings.screenDivisor,
      settings.spatial ? settings.spatialRadius : 1,
      settings.resolution,
      settings.cascades,
      settings.patches,
      settings.updates,
      settings.updateMode,
      settings.requests,
      settings.bounceRequests,
      settings.batchRays,
      world.virtualGeometry !== null
    ]);
    if (screen.configuration !== configuration) {
      const plan = yield this.runtime.configure(
        { enabled: true, hasGeometry: true, hasLitMaterials: true },
        {
          width,
          height,
          screenDivisor: settings.screenDivisor,
          spatialRadius: settings.spatial ? settings.spatialRadius : 1,
          resolution: settings.resolution,
          cascades: settings.cascades,
          patches: settings.patches,
          updates: updateCapacity,
          requests: settings.requests,
          bounceRequests: settings.bounceRequests,
          rayBatch: scgiExecutionCapacity(
            command.device.limits,
            updateCapacity,
            settings.hemisphereSamples,
            settings.batchRays
          )
        }
      );
      assertPreparing();
      const donor = [...this.screens.values()].find(
        (other) =>
          other !== screen &&
          other.configuration === configuration &&
          other.cache &&
          other.anchors &&
          other.filter
      );
      if (donor) {
        screen.cache = donor.cache!.forPlan(plan!);
        screen.anchors = donor.anchors!.forPlan(plan!);
        screen.filter = donor.filter!.forPlan(plan!);
      } else {
        [screen.cache, screen.anchors, screen.filter] = yield Promise.all([
          ScgiCache.create(command.device, plan!),
          ScgiAnchors.create(command.device, plan!, world.virtualGeometry !== null),
          ScgiFilter.create(command.device, plan!)
        ]);
      }
      assertPreparing();
      screen.configuration = configuration;
      // A View extent/divisor change invalidates its screen history, not the
      // world transport PSOs or every other View's Gather owner.
      screen.gather?.retire();
      screen.gather = null;
      screen.gatherKey = "";
    }
    if (master) {
      const transaction = this.runtime.prepare(command, {
        scene: master.transaction.publication.sceneEpoch,
        view: input.viewEpoch
      });
      if (!transaction) {
        throw new Error("SCGI observation has no private field allocation");
      }
      this.runtime.attachReceiverSnapshot(transaction, master.query.receiverSnapshot);
      return yield* this.frame(input, transaction, master.query, camera);
    }
    let query = worldChanged ? null : this.scenes.current;
    const delayed = query?.delayedCuts;
    const desiredCuts = input.products.map((product) => {
      const published = delayed?.find((cut) => cut.descriptor === product.descriptor);
      if (published !== undefined) {
        this.exactCuts.set(product.descriptor, published);
      }
      const cut = published ?? this.exactCuts.get(product.descriptor);
      if (cut !== undefined) {
        return cut;
      }
      const exact = geometryQueryCut(product.descriptor);
      this.exactCuts.set(product.descriptor, exact);
      return exact;
    });
    for (let index = 0; index < input.products.length; index++) {
      input.streaming?.requestQueryCut(input.products[index]!, desiredCuts[index]!);
    }
    // Cold IO is not a render-frame failure. Admit an explicitly unknown asset
    // until its entire cut is frame-readable. The GPU certificate prevents a
    // partial AS from ever fabricating a physical environment miss.
    const cuts = desiredCuts.map((cut, index) =>
      input.products[index]!.queryPagesAvailable(cut.pages, command)
        ? cut
        : geometryQueryCut(
            cut.descriptor,
            cut.assets.map(() => ({ active: false, domain: null, maximumError: 0 }))
          )
    );
    if (query !== null) {
      // Revision mismatch is a normal new snapshot, not an exception hidden by
      // a stale-scene fallback. Capture the same pending command publication.
      if (
        !query.sourceInstances.isCurrent(command) ||
        !query.materials.source.isCurrent(command) ||
        !query.matchesProducts(input.products) ||
        query.profile.primitiveCapacity !== settings.primitiveCapacity ||
        query.profile.maximumBytes !== settings.queryMaximumBytes ||
        query.profile.workingSet?.voxelSize !== settings.voxelSize ||
        !query.matchesCuts(cuts)
      ) {
        query = null;
      }
    }
    if (query === null) {
      const candidate: ScgiQueryScene = yield ScgiQueryScene.create(
        command.device,
        {
          deviceEpoch: this.deviceEpoch,
          originEpoch: 0,
          primitiveCapacity: settings.primitiveCapacity,
          maximumBytes: settings.queryMaximumBytes,
          queryCuts: cuts,
          workingSet: { voxelSize: settings.voxelSize, receiver: camera },
          subgroup: command.device.features.has("subgroups")
        },
        world,
        this.graphics.gpu_scene,
        input.products,
        this.graphics.resource_accounting,
        command,
        undefined,
        this.scenes.current ?? undefined
      );
      if (this.stopped || command.closed) {
        candidate.destroy();
        throw new Error("SCGI scene preparation cancelled at the frame boundary");
      }
      this.scenes.stage(candidate, command);
      if (this.queryRevision >= 0xfffffffd) {
        throw new RangeError("SCGI query publication revision exhausted");
      }
      this.queryRevisions.set(candidate, ++this.queryRevision);
      query = candidate;
      this.retireEstimator();
    } else {
      query.observeUse(command);
    }
    if (query === null) {
      throw new Error("SCGI query preparation produced no scene");
    }
    const sourceCount = Math.max(1, query.sourceInstances.count);
    if (this.invalidation === null || this.invalidation.capacity < sourceCount) {
      const previous = this.invalidation;
      this.invalidation = null;
      // Retire before awaiting replacement: cancellation must not lose the
      // previous owner when the new allocation has not been installed yet.
      previous?.retire(this.lastFence);
      const invalidation: ScgiInvalidation = yield ScgiInvalidation.create(command.device, sourceCount);
      if (this.stopped || command.closed) {
        invalidation.destroy();
        assertPreparing();
      }
      this.invalidation = invalidation;
    }
    const representatives = this.invalidation!.prepareRepresentatives(this.runtime.currentPlan!);
    if (representatives) {
      yield representatives;
    }
    assertPreparing();
    const estimatorKey = JSON.stringify([
      settings.resolution,
      settings.cascades,
      settings.patches,
      updateCapacity,
      settings.requests,
      settings.bounceRequests,
      settings.spatial ? settings.spatialRadius : 1,
      scgiExecutionCapacity(
        command.device.limits,
        updateCapacity,
        settings.hemisphereSamples,
        settings.batchRays
      ),
      settings.hemisphereSamples,
      settings.maximumLights,
      settings.multiBounce,
      input.authoredEnvironment,
      input.physical !== null
    ]);
    const environment = input.authoredEnvironment
      ? ("authored-preserve-asset" as const)
      : input.physical === null
        ? ("black" as const)
        : ("physical-scattered-sky" as const);
    const estimatorInput = {
      scene: query,
      lights: input.lights,
      physical: input.physical,
      environment,
      authoredSolarDisk: input.authoredEnvironment ? ("embedded" as const) : ("absent" as const),
      view: view.camera.camera.viewMatrix,
      camera,
      coneWidth: 0,
      coneSpread: 2 / (height * Math.abs(view.camera.projectionMatrix[5]!)),
      rayDistance: Infinity,
      environmentScale: 1,
      environmentEpoch: Math.max(
        1,
        input.physical?.queryGeneration ?? input.lights.authoredIbl.publicationRevision
      ),
      lightingEpoch: Math.max(1, input.lights.publicationRevision),
      multiBounce: settings.multiBounce,
      powerSampling: true,
      normalCosine: 0.9,
      planeDistanceScale: 0.02
    };
    if (
      this.estimator === null ||
      this.estimatorKey !== estimatorKey ||
      !this.estimator.matchesPlan(this.runtime.currentPlan!) ||
      !this.estimator.refresh(estimatorInput)
    ) {
      this.retireEstimator();
      // Prepare all asynchronous estimator state before opening the frame
      // transaction. A failed pipeline/query owner must never leave a pending
      // transaction that reaches the submit boundary without an encode.
      const plan = this.runtime.currentPlan;
      if (plan === null) {
        throw new Error("SCGI runtime has no configured allocation plan");
      }
      this.estimator = yield ScgiEstimator.create(
        command.device,
        plan,
        {
          hemisphereSamples: settings.hemisphereSamples,
          maximumLights: settings.maximumLights,
          batchRays: scgiExecutionCapacity(
            command.device.limits,
            updateCapacity,
            settings.hemisphereSamples,
            settings.batchRays
          )
        },
        estimatorInput
      );
      if (this.stopped || command.closed) {
        this.estimator!.destroy();
        this.estimator = null;
        assertPreparing();
      }
      this.estimatorKey = estimatorKey;
    }
    const transaction = this.runtime.prepare(command, { scene: sceneEpoch, view: input.viewEpoch });
    if (transaction !== null) {
      this.runtime.attachReceiverSnapshot(transaction, query.receiverSnapshot);
    }
    if (transaction === null) {
      throw new Error("SCGI runtime did not provide a transaction for the existing estimator");
    }
    try {
      const frame = yield* this.frame(input, transaction, query, camera);
      this.frames.set(command, frame);
      return frame;
    } catch (error) {
      if (transaction.state === "prepared") {
        transaction.aborted(error);
      }
      throw error;
    }
  }

  private *frame(
    input: {
      command: GPUCommandContext;
      settings: SurfaceCacheGiSettings;
      view: GPUViewContext;
      previousValid: boolean;
    },
    transaction: ScgiFrameTransaction,
    query: ScgiQueryScene,
    camera: readonly [number, number, number]
  ): Generator<Promise<unknown>, ScgiRendererFrame, any> {
    const screen = this.screen(input.view);
    const estimatorInput = this.estimator!.input;
    const lighting = JSON.stringify([
      this.estimatorKey,
      estimatorInput.lights.publicationRevision,
      estimatorInput.lights.source.version,
      estimatorInput.lights.authoredIbl.publicationRevision,
      estimatorInput.physical?.queryGeneration ?? 0,
      query.sourceInstances.contentRevision,
      query.materials.source.revision,
      this.queryRevisions.get(query)
    ]);
    const lightingChanged = lighting !== this.committedLighting;
    const receiverBytes = Math.max(
      query.receiverSnapshot.buffer.size,
      transaction.publication.previousReceiverSnapshot?.buffer.size ?? 0
    );
    const gatherKey = JSON.stringify([
      receiverBytes,
      input.settings.gatherTile,
      input.settings.gatherDirections,
      input.settings.gatherBatchRays,
      input.settings.gatherDistance
    ]);
    if (!input.settings.gather || screen.gatherKey !== gatherKey) {
      screen.gather?.retire();
      screen.gather = null;
      screen.gatherKey = "";
    }
    if (input.settings.gather && screen.gather === null) {
      const candidate = yield ScgiGather.create(
        input.command.device,
        transaction.workset.plan,
        this.estimator!,
        input.settings,
        query.runtime.virtualGeometry !== null,
        this.graphics.resource_accounting,
        receiverBytes
      );
      if (this.stopped || input.command.closed) {
        candidate.retire();
        throw new Error("SCGI gather preparation cancelled");
      }
      screen.gather = candidate;
      screen.gatherKey = gatherKey;
    }
    const gather =
      screen.gather?.prepare(
        transaction,
        input.view,
        input.settings,
        camera,
        input.previousValid && !lightingChanged && transaction.publication.previousWorldField !== null
      ) ?? null;
    input.command.observeSubmission({
      submitted: () => {
        if (!transaction.worldWriter) {
          return;
        }
        this.committedLighting = lighting;
        this.committedCacheFocus = input.settings.cacheFocus ?? Object.freeze(camera);
        this.committedFocusMode = input.settings.cacheFocus === null ? "camera" : "explicit";
      },
      aborted: () => {},
      failed: () => {}
    });
    return {
      owner: this,
      transaction,
      query,
      estimator: this.estimator!,
      settings: input.settings,
      view: input.view,
      camera,
      cacheFocus: input.settings.cacheFocus ?? camera,
      previousValid: input.previousValid,
      lightingChanged,
      queryRevision: this.queryRevisions.get(query)!,
      gather
    };
  }

  encode(frame: ScgiRendererFrame, job: PackedVisibilityJob, visibility: GPUTextureView): void {
    const { transaction, query, view, settings } = frame;
    const screen = this.screen(view);
    if (transaction.worldWriter) {
      query.encodeWorkingSet(transaction.command);
    }
    this.runtime.encode(transaction);
    const geometry = nativeWinnerGeometry(
      job.assets,
      job.prepared.workSet.frameVertices,
      job.prepared.workSet.meshletWorkCandidate!.queue,
      job.prepared.workSet.frameInstances.records,
      job.runtime
    );
    const previous = view.gpu_previous_camera_state;
    screen.anchors!.encodeSceneAnchors(
      transaction,
      {
        scene: this.graphics.gpu_scene,
        frameOwner: this.graphics.frame_instances,
        frameInstances: job.prepared.workSet.frameInstances,
        materials: query.materials.source,
        work: geometry.meshletWork,
        metadata: geometry.arena,
        vertices: geometry.vertexPayload,
        visibility,
        source: geometry.source,
        sourcePayload: geometry.sourcePayload,
        product: job.runtime.virtualGeometry ?? undefined
      },
      {
        currentView: view.camera.camera.viewMatrix,
        inverseViewProjection: view.camera.view_projection_matrix_inverse,
        previousView: previous.camera.viewMatrix,
        previousProjection: previous.projectionMatrix,
        previousInverseViewProjection: previous.view_projection_matrix_inverse,
        camera: frame.camera,
        previousValid: frame.previousValid
      }
    );
    const serial = transaction.publication.generation;
    if (transaction.worldWriter) {
      const dirty = this.invalidation!.encode(
        transaction,
        query.sourceInstances,
        Math.max(1, query.materials.source.revision),
        settings.voxelSize
      );
      this.invalidation!.encodeRepresentatives(
        transaction,
        query.sourceInstances,
        query.materialPublication.data
      );
      screen.cache!.encode(transaction, {
        frame: serial,
        originEpoch: 1,
        camera: frame.cacheFocus,
        voxelSize: settings.voxelSize,
        bounceEnabled: settings.multiBounce,
        evictionAge: 120,
        normalCosine: 0.9,
        planeDistanceScale: 0.02,
        updateAge: 8,
        varianceThreshold: 0.1,
        gpuDirty: dirty
      });
      screen.anchors!.encodeSeeds(transaction, {
        distance: settings.voxelSize * 0.02,
        normalCosine: 0.9,
        tangentDistance: settings.voxelSize
      });
      frame.estimator.encode(transaction, {
        view: view.camera.camera.viewMatrix,
        camera: frame.camera,
        coneWidth: 0,
        coneSpread: 2 / (transaction.publication.extent[1] * Math.abs(view.camera.projectionMatrix[5]!))
      });
      screen.cache!.encodeBounce(transaction);
    } else {
      transaction.publication.cacheComplete = true;
      transaction.publication.estimateComplete = true;
    }
    screen.filter!.encode(transaction, surfaceCacheGiFilter(settings, serial, frame.queryRevision));
    transaction.command.diagnostics?.hostFact("gi.queryRevision", frame.queryRevision);
    transaction.command.diagnostics?.hostFact("gi.historyInputValid", Number(frame.previousValid));
    if (frame.gather !== null) {
      frame.gather.owner.encodePrevious(frame.gather);
      frame.gather.owner.encodeRequests(frame.gather);
    }
  }

  encodeGather(frame: ScgiRendererFrame): void {
    if (frame.gather === null) {
      throw new Error("SCGI gather stage has no prepared owner");
    }
    frame.gather.owner.encode(frame.gather);
  }

  private retireEstimator(): void {
    for (const screen of this.screens.values()) {
      screen.gather?.retire();
      screen.gather = null;
      screen.gatherKey = "";
    }
    const previous = this.estimator;
    this.estimator = null;
    this.estimatorKey = "";
    if (previous !== null) {
      previous.retire(this.lastFence);
    }
  }

  async releaseWorld(world: GpuRenderWorldRuntime, completion: Promise<void>): Promise<void> {
    if (this.scenes.current?.runtime === world) {
      this.retireEstimator();
    }
    await this.scenes.releaseWorld(world, completion);
  }

  retire(fence = this.lastFence): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.lastFence = fence;
    this.scenes.retire(fence);
    this.retireEstimator();
    const invalidation = this.invalidation;
    if (invalidation !== null) {
      invalidation.retire(fence);
    }
    this.runtime.destroy();
  }
}
