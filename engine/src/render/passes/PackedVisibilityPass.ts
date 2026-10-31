import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";
import type { VsmDirectionalFrameConstants } from "../vsm/VsmReceiverDemandPass.js";
import type { PreparedShadowGeometry } from "../ShadowGeometryWork.js";
import type { GpuAssetBindings } from "../../gpu/GpuAssetStore.js";
import type { GpuSceneBindings } from "../../gpu/GpuScene.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GeometryProductGpuBindingsV1 } from "../../gpu/VirtualGeometryResidency.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import { geometryProductMeshletWorkCapacity } from "../../assets/geometry-product/GeometryProductWorkload.js";
import {
  DEFAULT_GEOMETRY_WORK_BUDGET,
  normalizeGeometryWorkBudget,
  type GeometryWorkBudget
} from "../GeometryWorkBudget.js";
import {
  GPU_VISIBILITY_KEY_MAX_MESHLET_WORK_CAPACITY,
  type GpuVisibilityBufferLimits
} from "../../gpu/GpuVisibilityKeyAbi.js";
import {
  GPU_MESHLET_RASTER_WORK_RECORD_STRIDE,
  GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE,
  gpuMeshletWorkQueueByteLength
} from "../../gpu/GpuMeshletRasterWorkAbi.js";
import { HierarchicalWorkGenerator, type PreparedHierarchyWork } from "../HierarchicalWorkGenerator.js";
import { VIS_MESH_CLEAR_SENTINEL } from "../VisibilityBufferContract.js";
import { resolveDepthAttachmentView, resolveTextureView } from "../RenderTargetViews.js";
import {
  meshletWorkFrame,
  textureDomain,
  visibilityFrame,
  type VisibilityFrame
} from "../pipeline/FrameProducts.js";
import { visibilityBindingSet, type VisibilityBindingSet } from "../VisibilityBindingSet.js";
import {
  MeshletWorkCandidate,
  VirtualGeometryMeshletWorkCandidate,
  type PreparedMeshletWorkCandidate
} from "../MeshletWorkCandidate.js";
import { MeshletBucketRaster } from "../MeshletBucketRaster.js";
import type { FrameInstanceTransforms, PreparedFrameInstances } from "../FrameInstanceTransforms.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import type { FrameGeometryVertices, PreparedFrameVertices } from "../FrameGeometryVertices.js";
import type { FrameGeometryArena, PreparedFrameGeometryArena } from "../FrameGeometryArena.js";
import {
  frameGeometryArenaBudgetForWork,
  type FrameGeometryArenaBudget
} from "../../gpu/GpuFrameGeometryArenaAbi.js";
import {
  sameVisibilityWorkSetKey,
  visibilityWorkSet,
  visibilityWorkSetKey,
  type VisibilityWorkSet
} from "../VisibilityWorkSet.js";
import {
  TemporalOcclusionWork,
  type TemporalOcclusionInputs,
  type PreparedTemporalOcclusion
} from "../TemporalOcclusionWork.js";

export interface PackedVisibilityPrepareJob {
  readonly shadowFrame?: VsmDirectionalFrameConstants | null;
  readonly runtime: GpuRenderWorldRuntime;
  readonly assets: GpuAssetBindings;
  readonly scene: GpuSceneBindings;
  readonly countersEnabled: boolean;
  readonly width: number;
  readonly height: number;
  readonly hierarchyView: GeometryHierarchyView;
  readonly virtualGeometry?: GeometryProductGpuBindingsV1;
  readonly sseThreshold: number;
  readonly geometryWorkBudget?: GeometryWorkBudget;
  /** Optional preparation overrides; the default is bounded by admitted work. */
  readonly frameGeometryBudget?: Partial<
    Omit<FrameGeometryArenaBudget, "workCapacity" | "filteredWorkCapacity">
  >;
  readonly coneEnabled: boolean;
  /** Positive test pressure override; omitted uses the proven triangle capacity upper bound. */
  readonly meshletWorkCandidateCapacity?: number;
  /** Step-2 specialization policy; auto selects subgroup only when negotiated. */
  readonly meshletWorkCompactionPath?: "auto" | "portable" | "subgroup";
  readonly previousHzb: Readonly<{
    view: GPUTextureView;
    width: number;
    height: number;
    mipLevelCount: number;
    worldToClipMatrix: ArrayLike<number>;
  }> | null;
  readonly demandFrameRevisionLow?: number;
  /** Optional delayed demand consumer; its copy is encoded into this frame. */
  readonly streamingRuntime?: GeometryPageStreamingRuntimeV1;
  /** Monotonic frame identity required when streamingRuntime is supplied. */
  readonly demandFrameIndex?: number;
  /** Optional same-frame Product filter. Null/off allocates no work buffers;
   * finite Product PSOs are prepared at Scene publication for later toggles. */
  readonly currentHzbLateRecheck?: Readonly<{
    readonly width: number;
    readonly height: number;
    readonly mipLevelCount: number;
  }> | null;
}

export interface PackedVisibilityJob extends PackedVisibilityPrepareJob {
  readonly prepared: PreparedPackedVisibility;
}

export interface PackedVisibilityInputs {
  readonly camera: ResourceId;
  readonly counters: ResourceId;
  readonly previousHzb?: ResourceId;
  readonly meshletWorkRecords: ResourceId;
  readonly frameInstances: ResourceId;
  readonly frameGeometry: ResourceId;
  readonly depth: ResourceId;
}

export interface PackedVisibilityOutputs {
  readonly counters: ResourceId;
  readonly frame: VisibilityFrame;
  readonly debugResolve: PackedVisibilityDebugSource;
}

export interface PackedVisibilityLateRecheckInputs {
  readonly camera: ResourceId;
  readonly counters: ResourceId;
  readonly currentHzb: ResourceId;
  readonly sourceMeshletWork: ResourceId;
  readonly visibilityKey: ResourceId;
  readonly depth: ResourceId;
  readonly sourceFrame: VisibilityFrame;
}

export interface PackedVisibilityDebugBindings {
  readonly instances: GPUBuffer;
  readonly meshlets: GPUBuffer;
  readonly meshletWork: GPUBuffer;
  readonly materials: GPUBuffer;
  readonly instanceCount: number;
  readonly geometryRecordCount: number;
  readonly meshletRecordCount: number;
  readonly materialCapacity: number;
  readonly meshletWorkCapacity: number;
}

export interface PackedVisibilityDebugSource {
  /** Valid only while the compiled graph executes after Packed Visibility. */
  resolve(): PackedVisibilityDebugBindings;
}

export interface PackedVisibilityPreparationEvidence {
  readonly requiredCapacity: number;
  readonly requiredByteLength: number;
  readonly keyCapacity: number;
  readonly adapterCapacity: number;
  readonly effectiveCapacity: number;
  readonly effectiveByteLimit: number;
}

type PackedVisibilityHierarchyGenerator = Pick<
  HierarchicalWorkGenerator,
  "prepare" | "rebind" | "encode" | "release" | "destroy"
>;

type PackedVisibilityMeshletCandidate = Pick<
  MeshletWorkCandidate,
  "prepare" | "rebind" | "encode" | "release" | "destroy"
>;

export interface PreparedPackedVisibility {
  readonly shadowGeometry?: PreparedShadowGeometry | null;
  readonly workSet: VisibilityWorkSet;
  readonly bindings: VisibilityBindingSet;
  readonly currentHzbLateRecheck: PreparedTemporalOcclusion | null;
}

export const PACKED_VISIBILITY_FRAGMENT_EVIDENCE = Object.freeze({
  submittedFragments: Object.freeze({
    status: "unsupported" as const,
    blockerTaskId: "WEBGPU-01-PIPELINE-STATISTICS",
    reason: "EEngine WebGPU baseline has no negotiated pipeline statistics producer"
  }),
  usefulFragments: Object.freeze({
    status: "supported" as const,
    counter: "shadedPixels" as const,
    producer: "VisibilityCounterPass/direct VisibilityKey final-pixel reducer"
  }),
  invalidKeys: Object.freeze({
    status: "supported" as const,
    counter: "invalidVisibilityKeys" as const,
    producer: "VisibilityCounterPass/direct VisibilityKey invalid reducer"
  })
});

/** Shared hierarchy visibility producer for main and shadow views. */
export class PackedVisibilityPass {
  async preparePipelines(
    runtime: Readonly<{ product: boolean; hierarchyMaxDepth: number }>,
    previousHzb: boolean,
    lateRecheck: boolean
  ): Promise<void> {
    const product = runtime.product;
    if (!(this.hierarchyGenerator instanceof HierarchicalWorkGenerator)) {
      throw new Error("Production pipeline preparation requires the hierarchy owner");
    }
    const jobs: Promise<unknown>[] = [
      this.instanceTransforms.ready,
      this.vertexTransforms.preparePipelines(product),
      this.hierarchyGenerator.preparePipelines({
        product,
        previousHzb: !product && previousHzb,
        shadow: false,
        depth: runtime.hierarchyMaxDepth
      })
    ];
    if (product) {
      jobs.push(this.virtualMeshletCandidate.preparePipelines());
      if (lateRecheck) {
        this.currentHzbLateRecheck ??= this.graphics.current_hzb_recheck;
        jobs.push(this.currentHzbLateRecheck.ready);
      }
    } else if (this.meshletCandidate instanceof MeshletWorkCandidate) {
      jobs.push(this.meshletCandidate.preparePipelines());
    }
    // Native Product temporal prediction owns camera HZB; hierarchy itself is
    // intentionally run without camera HZB in this production route.
    await Promise.all(jobs);
  }

  lastDrawIndirect = false;
  lastMeshletWorkCapacity = 0;
  lastVerticesPerTriangle = 3;
  lastVisibilityKeyAttachmentBytes = 0;
  readonly lastImplementation = "hierarchy" as const;
  lastPreparation: Readonly<PackedVisibilityPreparationEvidence> | null = null;
  private readonly hierarchyGenerator: PackedVisibilityHierarchyGenerator;
  private readonly meshletCandidate: PackedVisibilityMeshletCandidate;
  private readonly virtualMeshletCandidate: VirtualGeometryMeshletWorkCandidate;
  private readonly meshletBucketRaster: MeshletBucketRaster;
  private readonly instanceTransforms: FrameInstanceTransforms;
  private readonly vertexTransforms: FrameGeometryVertices;
  private readonly geometryArena: FrameGeometryArena;
  private destroyed = false;
  private readonly retiredWork = new Set<VisibilityWorkSet>();
  private readonly retiredLate = new Map<PreparedTemporalOcclusion, TemporalOcclusionWork>();
  private readonly hierarchyPrepared = new Map<GPUBuffer, VisibilityWorkSet>();
  private currentHzbLateRecheck: TemporalOcclusionWork | null = null;
  private readonly currentHzbPrepared = new Map<GPUBuffer, PreparedTemporalOcclusion>();
  private readonly debugBindings = new Map<GpuRenderWorldRuntime, PackedVisibilityDebugBindings>();

  constructor(
    private readonly graphics: GraphicsContext,
    hierarchyGenerator?: PackedVisibilityHierarchyGenerator,
    meshletCandidate?: PackedVisibilityMeshletCandidate
  ) {
    this.instanceTransforms = graphics.frame_instances;
    this.vertexTransforms = graphics.frame_vertices;
    this.geometryArena = graphics.frame_geometry_arena;
    this.hierarchyGenerator =
      hierarchyGenerator ??
      new HierarchicalWorkGenerator(graphics.device, graphics.resource_accounting, "VisibilityWorkSet");
    this.meshletCandidate =
      meshletCandidate ?? new MeshletWorkCandidate(graphics.device, graphics.resource_accounting);
    this.virtualMeshletCandidate = new VirtualGeometryMeshletWorkCandidate(
      graphics.device,
      graphics.resource_accounting
    );
    this.meshletBucketRaster = new MeshletBucketRaster(graphics);
  }

  addToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    inputs: PackedVisibilityInputs
  ): PackedVisibilityOutputs {
    const output = { visibilityKey: -1 };
    const builder = graph.add(
      "Packed Visibility/MeshletWork bucket producer",
      job,
      (data, resources, context) => {
        const command = requireCommand(context.encoder);
        const camera = requireBuffer(resources.get(inputs.camera), "camera");
        const counters = requireBuffer(resources.get(inputs.counters), "GPU counters");
        this.encodeHierarchy(
          data,
          command,
          camera,
          counters,
          resolveTextureView(resources.get(output.visibilityKey)),
          resolveDepthAttachmentView(resources.get(inputs.depth)),
          inputs.previousHzb === undefined ? null : resolveTextureView(resources.get(inputs.previousHzb))
        );
      }
    );
    builder.read(inputs.camera);
    builder.read(inputs.counters);
    if (inputs.previousHzb !== undefined) builder.read(inputs.previousHzb);
    const depth = builder.write(inputs.depth);
    const meshletWorkRecords = builder.write(inputs.meshletWorkRecords);
    const frameInstances = builder.write(inputs.frameInstances);
    const frameGeometry = builder.write(inputs.frameGeometry);
    const counters = builder.write(inputs.counters);
    output.visibilityKey = builder.create(
      "Packed VisibilityKey",
      packedVisibilityAttachmentDescriptor(job.width, job.height)
    );
    builder.make_side_effect();
    const debugResolve = Object.freeze({
      resolve: (): PackedVisibilityDebugBindings => this.requireDebugBindings(job.runtime)
    });
    const frame = visibilityFrame({
      visibilityKey: output.visibilityKey,
      depth,
      frameInstances,
      frameGeometry,
      meshletWork: meshletWorkFrame({
        records: meshletWorkRecords,
        capacity: requireMeshletWork(job.prepared.workSet).capacity,
        partition: 0,
        generation: "queue-header"
      }),
      domain: textureDomain("internal-full", job.width, job.height, 1)
    });
    return Object.freeze({ counters, frame, debugResolve });
  }

  /** Recover deferred slots in the authoritative current-cut namespace. */
  addCurrentHzbLateRecheckToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    inputs: PackedVisibilityLateRecheckInputs
  ): PackedVisibilityOutputs {
    const prepared = job.prepared.currentHzbLateRecheck;
    if (prepared === null || !job.prepared.workSet.meshletWorkCandidate?.productMode) {
      throw new Error("Current HZB late recheck requires prepared Product MeshletWork");
    }
    if (this.currentHzbLateRecheck === null) {
      throw new Error("Current HZB late-recheck owner is unavailable");
    }
    const owner = this.currentHzbLateRecheck;
    const builder = graph.add(
      "Packed Visibility/current-HZB recovery + recovered raster",
      job,
      (data, resources, context) => {
        const command = requireCommand(context.encoder);
        const currentHzb = resolveTextureView(resources.get(inputs.currentHzb));
        owner.recover(command.gpu_encoder, data.prepared.currentHzbLateRecheck!, currentHzb);
        const workSet = data.prepared.workSet;
        const sourcePrepared = requireMeshletWork(workSet);
        this.vertexTransforms.encodeRecovery(
          command.gpu_encoder,
          workSet.frameVertices,
          data.prepared.currentHzbLateRecheck!.deferred
        );
        this.meshletBucketRaster.encodeRecoveryRaster(command.gpu_encoder, {
          prepared: sourcePrepared,
          camera: requireBuffer(resources.get(inputs.camera), "camera"),
          assets: data.assets,
          scene: data.scene,
          frameInstances: workSet.frameInstances.records,
          frameVertices: workSet.frameVertices,
          runtime: data.runtime,
          visibilityKey: resolveTextureView(resources.get(inputs.visibilityKey)),
          depth: resolveDepthAttachmentView(resources.get(inputs.depth)),
          virtualGeometry: data.virtualGeometry ?? null
        });
        const debug = this.requireDebugBindings(data.runtime);
        this.debugBindings.set(
          data.runtime,
          Object.freeze({
            ...debug,
            meshletWork: data.prepared.currentHzbLateRecheck!.queue,
            meshletWorkCapacity: data.prepared.currentHzbLateRecheck!.capacity
          })
        );
      }
    );
    builder.read(inputs.camera);
    builder.read(inputs.currentHzb);
    builder.read(inputs.sourceMeshletWork);
    builder.read(inputs.sourceFrame.frameInstances);
    builder.read(inputs.sourceFrame.frameGeometry);
    const frameGeometry = builder.write(inputs.sourceFrame.frameGeometry);
    const counters = builder.write(inputs.counters);
    const meshletWorkRecords = builder.write(inputs.sourceMeshletWork);
    const visibilityKey = builder.write(inputs.visibilityKey);
    const depth = builder.write(inputs.depth);
    builder.make_side_effect();
    const source = inputs.sourceFrame;
    const frame = visibilityFrame({
      visibilityKey,
      depth,
      meshletWork: meshletWorkFrame({
        records: meshletWorkRecords,
        capacity: prepared.capacity,
        partition: 0,
        generation: "queue-header"
      }),
      frameInstances: source.frameInstances,
      frameGeometry,
      domain: source.domain
    });
    return Object.freeze({
      counters,
      frame,
      debugResolve: Object.freeze({ resolve: () => this.requireDebugBindings(job.runtime) })
    });
  }

  /** Retires all prepared hierarchy bindings for a Packed Scene in queue order. */
  release(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    const matches = [...this.hierarchyPrepared].filter(([, work]) => work.key.runtime === runtime);
    command.observeSubmission({
      submitted: (fence) => {
        for (const [camera, work] of matches) {
          if (this.hierarchyPrepared.get(camera) === work) {
            this.releaseView(camera, fence);
          }
        }
        this.debugBindings.delete(runtime);
      },
      aborted: () => {},
      failed: () => {}
    });
  }

  releaseView(camera: GPUBuffer, fence: Promise<void>): void {
    const work = this.hierarchyPrepared.get(camera);
    const late = this.currentHzbPrepared.get(camera);
    this.hierarchyPrepared.delete(camera);
    this.currentHzbPrepared.delete(camera);
    if (work) {
      this.retiredWork.add(work);
    }
    if (late && this.currentHzbLateRecheck) {
      this.retiredLate.set(late, this.currentHzbLateRecheck);
    }
    void fence.then(
      () => {
        if (this.destroyed) {
          return;
        }
        if (late) {
          this.retiredLate.get(late)?.release(late);
          this.retiredLate.delete(late);
        }
        if (work && this.retiredWork.delete(work)) {
          this.destroyPrepared(work);
        }
      },
      () => {}
    );
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.debugBindings.clear();
    for (const work of new Set([...this.hierarchyPrepared.values(), ...this.retiredWork])) {
      this.destroyPrepared(work);
    }
    this.retiredWork.clear();
    for (const [late, owner] of this.retiredLate) {
      owner.release(late);
    }
    this.retiredLate.clear();
    this.hierarchyPrepared.clear();
    for (const late of this.currentHzbPrepared.values()) {
      this.currentHzbLateRecheck?.release(late);
    }
    this.currentHzbPrepared.clear();
    this.currentHzbLateRecheck = null;
    this.meshletBucketRaster.destroy();
    this.hierarchyGenerator.destroy();
    this.meshletCandidate.destroy();
    this.virtualMeshletCandidate.destroy();
  }

  private encodeHierarchy(
    job: PackedVisibilityJob,
    command: GPUCommandContext,
    camera: GPUBuffer,
    counters: GPUBuffer,
    visibilityKey: GPUTextureView,
    depth: GPUTextureView,
    predictionHzb: GPUTextureView | null
  ): void {
    const prepared = job.prepared;
    const workSet = prepared.workSet;
    const generated = this.hierarchyGenerator.encode(
      command.gpu_encoder,
      workSet.hierarchy,
      job.hierarchyView,
      {
        coneEnabled: job.coneEnabled,
        excludedInstanceFlags: GPU_INSTANCE_FLAGS.Transparent,
        // A changing refine cut cannot safely reject against the previous cut
        // without Nyx's disocclusion recovery pass. Current-HZB recheck stays live.
        previousHzb: job.virtualGeometry === undefined ? job.previousHzb : null,
        demandFrameRevisionLow: job.demandFrameRevisionLow
      }
    );
    command.diagnostics?.geometryHierarchyProduced({
      traversalCapacity: job.runtime.hierarchyTraversalCapacity,
      visibleClusterCapacity: job.runtime.hierarchyVisibleClusterCapacity,
      rounds: generated.encodedRoundCount,
      meshletCapacity: job.runtime.hierarchyRasterWorkCapacity,
      product: job.virtualGeometry !== undefined
    });
    if (job.streamingRuntime !== undefined) {
      if (generated.pageDemand === null) {
        throw new Error("Geometry page streaming requires virtual geometry work");
      }
      const demandFrameIndex = job.demandFrameIndex;
      if (demandFrameIndex === undefined || !Number.isSafeInteger(demandFrameIndex) || demandFrameIndex < 0) {
        throw new RangeError("Geometry page streaming requires a non-negative demand frame index");
      }
      job.streamingRuntime.encodeDemandReadback(command, generated.pageDemand, demandFrameIndex);
    }
    const meshletWork = requireMeshletWork(workSet);
    if (meshletWork.productMode) {
      this.virtualMeshletCandidate.encode(command, meshletWork);
      if (job.streamingRuntime && job.runtime.hierarchyRasterWorkCapacity > meshletWork.capacity) {
        if (job.demandFrameIndex === undefined) {
          throw new Error("Bounded Product work requires a completed-frame status identity");
        }
        job.streamingRuntime.encodeWorkStatusReadback(command, meshletWork.queue, job.demandFrameIndex);
      }
    } else {
      this.meshletCandidate.encode(command, meshletWork);
    }
    command.diagnostics?.geometryWorkProduced(
      meshletWork.queue,
      meshletWork.productMode === true,
      "main",
      job.runtime.hierarchyRasterWorkCapacity
    );
    if (prepared.currentHzbLateRecheck) {
      if (!predictionHzb || !this.currentHzbLateRecheck)
        throw new Error("Temporal occlusion requires its prediction resource");
      this.currentHzbLateRecheck.predict(
        command.gpu_encoder,
        prepared.currentHzbLateRecheck,
        predictionHzb,
        job.previousHzb?.worldToClipMatrix ?? null
      );
    }
    this.instanceTransforms.encode(command.gpu_encoder, workSet.frameInstances);
    if (!this.geometryArena.metadataPublished(workSet.frameGeometry)) {
      command.onFinished.addOne(
        this.geometryArena.encodeMetadataPublication(command.gpu_encoder, workSet.frameGeometry)
      );
    }
    this.vertexTransforms.encode(command.gpu_encoder, workSet.frameVertices);
    this.meshletBucketRaster.encodeRaster(command.gpu_encoder, {
      prepared: meshletWork,
      camera,
      assets: job.assets,
      scene: job.scene,
      frameInstances: workSet.frameInstances.records,
      frameVertices: workSet.frameVertices,
      runtime: job.runtime,
      visibilityKey,
      depth,
      virtualGeometry: job.virtualGeometry ?? null
    });
    this.debugBindings.set(
      job.runtime,
      Object.freeze({
        instances: job.scene.instances,
        meshlets: job.assets.meshletRecords,
        meshletWork: meshletWork.queue,
        materials: job.runtime.materialResources.materialRecords,
        instanceCount: job.scene.highWaterCount,
        geometryRecordCount: job.assets.highWaterCounts.geometryRecords,
        meshletRecordCount: job.assets.highWaterCounts.meshletRecords,
        materialCapacity: job.runtime.materialResources.materialCapacity,
        meshletWorkCapacity: meshletWork.capacity
      })
    );
    this.lastDrawIndirect = true;
    this.lastMeshletWorkCapacity = meshletWork.capacity;
    this.lastVisibilityKeyAttachmentBytes = job.width * job.height * 4;
  }

  /** Validates capacity before allocating or encoding producer work. */
  prepareHierarchy(
    job: PackedVisibilityPrepareJob,
    counters: GPUBuffer,
    camera: GPUBuffer,
    command: GPUCommandContext
  ): PreparedPackedVisibility {
    const geometryWorkBudget = normalizeGeometryWorkBudget(
      job.geometryWorkBudget ?? DEFAULT_GEOMETRY_WORK_BUDGET
    );
    // Step 4 promotes MeshletWork + bucket raster to the normal producer.
    const meshletWorkCandidateCapacity = Math.min(
      job.virtualGeometry === undefined
        ? normalizeMeshletCandidateCapacity(
            job.meshletWorkCandidateCapacity,
            job.runtime.hierarchyRasterWorkCapacity
          )
        : geometryProductMeshletWorkCapacity(
            job.runtime.hierarchyRasterWorkCapacity,
            job.meshletWorkCandidateCapacity
          ),
      geometryWorkBudget.maxMeshletWork
    );
    if (meshletWorkCandidateCapacity === 0) {
      throw new RangeError("GeometryWorkBudget leaves no MeshletWork capacity");
    }
    this.lastPreparation = validatePackedVisibilityPreparation(meshletWorkCandidateCapacity, {
      maxBufferSize: Number(this.graphics.device.limits.maxBufferSize),
      maxStorageBufferBindingSize: Number(this.graphics.device.limits.maxStorageBufferBindingSize)
    });
    if (
      job.virtualGeometry &&
      meshletWorkCandidateCapacity < job.runtime.hierarchyRasterWorkCapacity &&
      !job.streamingRuntime
    ) {
      throw new Error("Bounded Product work requires its streaming status owner");
    }
    const traversalCapacity = Math.min(
      job.runtime.hierarchyTraversalCapacity,
      geometryWorkBudget.maxTestedHierarchyNodes
    );
    const key = visibilityWorkSetKey({
      runtime: job.runtime,
      assetEpoch: job.assets.epoch,
      sceneResourceEpoch: job.scene.resourceEpoch,
      activeSlots: job.runtime.activeSlots,
      instanceCount: job.runtime.instanceCount,
      maxHierarchyDepth: job.runtime.hierarchyMaxDepth,
      traversalCapacity,
      visibleClusterCapacity: job.runtime.hierarchyVisibleClusterCapacity,
      virtualProductGeneration: job.virtualGeometry?.productGeneration ?? 0,
      virtualProductBankCount: job.virtualGeometry?.banks.length ?? 0,
      virtualProductBindingEpoch: job.virtualGeometry?.bindingEpoch ?? "none",
      meshletWorkCandidateCapacity,
      meshletWorkCompactionPath: job.meshletWorkCompactionPath ?? "auto",
      frameGeometryBudget: Object.freeze({
        ...frameGeometryArenaBudgetForWork(meshletWorkCandidateCapacity, 0),
        ...job.frameGeometryBudget,
        workCapacity: meshletWorkCandidateCapacity,
        filteredWorkCapacity: 0
      })
    });
    const bindings = visibilityBindingSet({
      camera,
      counters,
      countersEnabled: job.countersEnabled,
      sseThreshold: job.sseThreshold
    });
    const existing = this.hierarchyPrepared.get(camera);
    if (existing !== undefined && sameVisibilityWorkSetKey(existing.key, key)) {
      this.instanceTransforms.rebind(existing.frameInstances, camera);
      this.hierarchyGenerator.rebind(existing.hierarchy, {
        counterBuffer: bindings.counters,
        countersEnabled: bindings.countersEnabled,
        sseThreshold: bindings.sseThreshold
      });
      if (existing.meshletWorkCandidate !== null) {
        if (existing.meshletWorkCandidate.productMode) {
          this.virtualMeshletCandidate.rebind(existing.meshletWorkCandidate, {
            counterBuffer: bindings.counters,
            countersEnabled: bindings.countersEnabled
          });
        } else {
          this.meshletCandidate.rebind(existing.meshletWorkCandidate, {
            camera: bindings.camera,
            counterBuffer: bindings.counters,
            countersEnabled: bindings.countersEnabled
          });
        }
      }
      return Object.freeze({
        workSet: existing,
        bindings,
        currentHzbLateRecheck: this.prepareCurrentHzbLateRecheck(job, existing, camera, counters, command)
      });
    }
    const prepared = this.hierarchyGenerator.prepare(
      {
        assets: job.assets,
        scene: job.scene,
        activeSlots: job.runtime.activeSlots,
        instanceCount: job.runtime.instanceCount,
        maxHierarchyDepth: job.runtime.hierarchyMaxDepth,
        traversalWorkCapacity: job.runtime.hierarchyTraversalCapacity,
        visibleClusterCapacity: job.runtime.hierarchyVisibleClusterCapacity,
        rasterWorkCapacity: job.runtime.hierarchyRasterWorkCapacity,
        counterBuffer: counters,
        virtualGeometry: job.virtualGeometry
      },
      {
        sseThreshold: job.sseThreshold,
        countersEnabled: job.countersEnabled,
        // Runtime evidence comes from the sampled frame counter pass. Retaining
        // test-only queue snapshots across counter-buffer rebinding would copy
        // from the disabled sink on subsequent unsampled frames.
        diagnosticsEnabled: false,
        rasterExpansionEnabled: false,
        traversalWorkCapacity: key.traversalCapacity
      }
    );
    let meshletWorkCandidate: PreparedMeshletWorkCandidate | null = null;
    let frameInstances: PreparedFrameInstances | null = null;
    let frameGeometry: PreparedFrameGeometryArena | null = null;
    let frameVertices: PreparedFrameVertices | null = null;
    try {
      if (job.virtualGeometry !== undefined) {
        meshletWorkCandidate = this.virtualMeshletCandidate.prepare({
          virtualGeometry: job.virtualGeometry,
          viewUniform: prepared.generated.viewUniform,
          lodAnchors: prepared.generated.lodAnchors!,
          visibleClusters: prepared.generated.visibleClusters,
          visibleClusterCapacity: prepared.generated.visibleClusterCapacity,
          capacity: key.meshletWorkCandidateCapacity,
          counterBuffer: counters,
          countersEnabled: job.countersEnabled,
          stickyFailure: job.runtime.hierarchyRasterWorkCapacity > key.meshletWorkCandidateCapacity,
          scene: job.scene
        });
      } else {
        meshletWorkCandidate = this.meshletCandidate.prepare({
          camera,
          visibleClusters: prepared.generated.visibleClusters,
          visibleClusterCapacity: prepared.generated.visibleClusterCapacity,
          capacity: key.meshletWorkCandidateCapacity,
          assets: job.assets,
          scene: job.scene,
          counterBuffer: counters,
          countersEnabled: job.countersEnabled,
          compactionPath: key.meshletWorkCompactionPath
        });
      }
      frameInstances = this.instanceTransforms.prepare({
        camera,
        source: job.scene.instances,
        work: meshletWorkCandidate.queue,
        workCapacity: meshletWorkCandidate.capacity,
        instanceCapacity: Math.floor(job.scene.instances.size / GPU_INSTANCE_RECORD_STRIDE)
      });
      frameGeometry = this.geometryArena.prepare(
        job.assets.sparseShading.assetMetadataHeap,
        job.assets.sparseShading.assetMetadataBytes,
        key.frameGeometryBudget
      );
      frameVertices = this.vertexTransforms.prepare({
        arena: frameGeometry,
        instances: frameInstances,
        work: meshletWorkCandidate.queue,
        assets: job.assets,
        product: meshletWorkCandidate.productBindings,
        productBanks: meshletWorkCandidate.productBanks
      });
      this.meshletBucketRaster.prepare(job.runtime, meshletWorkCandidate, job.assets);
    } catch (error) {
      if (frameVertices !== null) this.vertexTransforms.release(frameVertices);
      if (frameGeometry !== null) this.geometryArena.release(frameGeometry);
      if (frameInstances !== null) this.instanceTransforms.release(frameInstances);
      if (meshletWorkCandidate !== null) {
        this.meshletBucketRaster.release(meshletWorkCandidate.queue);
        if (meshletWorkCandidate.productMode) {
          this.virtualMeshletCandidate.release(meshletWorkCandidate);
        } else {
          this.meshletCandidate.release(meshletWorkCandidate);
        }
      }
      this.hierarchyGenerator.release(prepared);
      throw error;
    }
    const next = visibilityWorkSet({
      key,
      hierarchy: prepared,
      frameInstances,
      frameGeometry,
      frameVertices,
      meshletWorkCandidate
    });
    let currentHzbLateRecheck: PreparedTemporalOcclusion | null;
    try {
      currentHzbLateRecheck = this.prepareCurrentHzbLateRecheck(job, next, camera, counters, command);
    } catch (error) {
      this.meshletBucketRaster.release(meshletWorkCandidate!.queue);
      this.vertexTransforms.release(next.frameVertices);
      this.geometryArena.release(next.frameGeometry);
      this.instanceTransforms.release(next.frameInstances);
      if (meshletWorkCandidate!.productMode) this.virtualMeshletCandidate.release(meshletWorkCandidate!);
      else this.meshletCandidate.release(meshletWorkCandidate!);
      this.hierarchyGenerator.release(prepared);
      throw error;
    }
    this.hierarchyPrepared.set(camera, next);
    if (existing !== undefined) this.retirePrepared(existing, command);
    return Object.freeze({
      workSet: next,
      bindings,
      currentHzbLateRecheck
    });
  }

  private prepareCurrentHzbLateRecheck(
    job: PackedVisibilityPrepareJob,
    workSet: VisibilityWorkSet,
    camera: GPUBuffer,
    counters: GPUBuffer,
    command: GPUCommandContext
  ): PreparedTemporalOcclusion | null {
    const config = job.currentHzbLateRecheck ?? null;
    const work = workSet.meshletWorkCandidate;
    if (
      config === null ||
      work === null ||
      !work.productMode ||
      work.productBindings === undefined ||
      work.productBanks === undefined
    ) {
      const previous = this.currentHzbPrepared.get(camera);
      if (previous !== undefined) {
        this.currentHzbPrepared.delete(camera);
        const owner = this.currentHzbLateRecheck;
        command.destroyAfterGpuDone({
          destroy: () => {
            owner?.release(previous);
          }
        });
      }
      return null;
    }
    this.currentHzbLateRecheck ??= this.graphics.current_hzb_recheck;
    const input: TemporalOcclusionInputs = {
      sourceQueue: work.queue,
      capacity: work.capacity,
      camera,
      instances: job.scene.instances,
      virtualGeometry: work.productBindings,
      productBanks: work.productBanks as readonly [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer]
    };
    const previous = this.currentHzbPrepared.get(camera);
    if (previous !== undefined && this.currentHzbLateRecheck.matches(previous, input)) return previous;
    const prepared = this.currentHzbLateRecheck.prepare(input);
    try {
      this.meshletBucketRaster.prepare(job.runtime, work, job.assets, prepared.queue);
    } catch (error) {
      this.currentHzbLateRecheck.release(prepared);
      throw error;
    }
    this.currentHzbPrepared.set(camera, prepared);
    if (previous !== undefined) {
      const owner = this.currentHzbLateRecheck;
      command.destroyAfterGpuDone({
        destroy: () => {
          owner.release(previous);
        }
      });
    }
    return prepared;
  }

  private destroyPrepared(workSet: VisibilityWorkSet): void {
    this.instanceTransforms.release(workSet.frameInstances);
    this.vertexTransforms.release(workSet.frameVertices);
    this.geometryArena.release(workSet.frameGeometry);
    if (workSet.meshletWorkCandidate !== null) {
      this.meshletBucketRaster.release(workSet.meshletWorkCandidate.queue);
      if (workSet.meshletWorkCandidate.productMode) {
        this.virtualMeshletCandidate.release(workSet.meshletWorkCandidate);
      } else {
        this.meshletCandidate.release(workSet.meshletWorkCandidate);
      }
    }
    this.hierarchyGenerator.release(workSet.hierarchy);
  }
  private retirePrepared(workSet: VisibilityWorkSet, command: GPUCommandContext): void {
    command.destroyAfterGpuDone({ destroy: () => this.destroyPrepared(workSet) });
  }

  private requireDebugBindings(runtime: GpuRenderWorldRuntime): PackedVisibilityDebugBindings {
    const bindings = this.debugBindings.get(runtime);
    if (bindings === undefined) {
      throw new Error("Packed Visibility debug resolve executed before work was produced");
    }
    return bindings;
  }
}

/** Internal Packed Visibility prepare contract; intentionally not public. */
export function validatePackedVisibilityPreparation(
  requiredCapacity: number,
  limits: GpuVisibilityBufferLimits
): Readonly<PackedVisibilityPreparationEvidence> {
  if (
    !Number.isSafeInteger(requiredCapacity) ||
    requiredCapacity <= 0 ||
    requiredCapacity > GPU_VISIBILITY_KEY_MAX_MESHLET_WORK_CAPACITY
  ) {
    throw new RangeError("Required MeshletWork capacity exceeds VisibilityKey V2");
  }
  const effectiveByteLimit = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const adapterCapacity =
    effectiveByteLimit < GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE
      ? 0
      : Math.floor(
          (effectiveByteLimit - GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE) / GPU_MESHLET_RASTER_WORK_RECORD_STRIDE
        );
  const effectiveCapacity = Math.min(GPU_VISIBILITY_KEY_MAX_MESHLET_WORK_CAPACITY, adapterCapacity);
  if (requiredCapacity > effectiveCapacity) {
    throw new RangeError(
      `Required MeshletWork capacity ${requiredCapacity} exceeds effective capacity ${effectiveCapacity}`
    );
  }
  return Object.freeze({
    requiredCapacity,
    requiredByteLength: gpuMeshletWorkQueueByteLength(requiredCapacity),
    keyCapacity: GPU_VISIBILITY_KEY_MAX_MESHLET_WORK_CAPACITY,
    adapterCapacity,
    effectiveCapacity,
    effectiveByteLimit
  });
}

export function packedVisibilityAttachmentDescriptor(width: number, height: number) {
  assertPositiveDimension(width, "width");
  assertPositiveDimension(height, "height");
  return Object.freeze({
    kind: "transient_texture" as const,
    label: "Packed VisibilityKey r32uint",
    width,
    height,
    format: "r32uint" as const,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
  });
}

function requireCommand(value: unknown): GPUCommandContext {
  if (value && typeof value === "object" && "isGPUCommandContext" in value) {
    return value as GPUCommandContext;
  }
  throw new Error("PackedVisibilityPass requires GPUCommandContext");
}

function normalizeMeshletCandidateCapacity(value: number | undefined, defaultCapacity: number): number {
  if (value === undefined || value === 0) return defaultCapacity;
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError("MeshletWork capacity must be a positive u32 or zero for default");
  }
  return value;
}

function requireBuffer(value: unknown, label: string): GPUBuffer {
  if (value && typeof value === "object" && "size" in value && "usage" in value) {
    return value as GPUBuffer;
  }
  throw new Error(`PackedVisibilityPass expected ${label} GPUBuffer`);
}

function requireMeshletWork(workSet: VisibilityWorkSet): PreparedMeshletWorkCandidate {
  if (workSet.meshletWorkCandidate === null) {
    throw new Error("VisibilityKey V2 normal producer requires MeshletWork");
  }
  return workSet.meshletWorkCandidate;
}

function assertPositiveDimension(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`Packed Visibility ${label} must be a positive integer`);
  }
}
