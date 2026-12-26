import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";
import type { VsmDirectionalFrameConstants } from "../vsm/VsmReceiverDemandPass.js";
import type { VsmFoliageWpoFrame } from "../../shaders/vsm/vsm_foliage_wpo.js";
import type { PreparedShadowGeometry } from "../ShadowGeometryWork.js";
import type { GpuAssetBindings } from "../../gpu/GpuAssetStore.js";
import type { GpuSceneBindings } from "../../gpu/GpuScene.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GeometryProductGpuBindingsV1 } from "../../gpu/VirtualGeometryResidency.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { OctahedralImpostorPass } from "../foliage/OctahedralImpostorPass.js";
import type { ViewGeometryBudget } from "../../gpu/ViewGeometryAbi.js";
import { NATIVE_TEMPORAL_IDENTITY_FORMAT } from "../../gpu/FinalPixelAbi.js";
import {
  ViewGeometryExecution,
  type ViewGeometryScheme2BFrame,
  type ViewGeometryScheme2BOptions,
  type ViewGeometryVtFeedbackTarget
} from "../ViewGeometryExecution.js";
import { viewGeometryCapacity } from "../../gpu/ViewGeometryAbi.js";
import { resolveDepthAttachmentView, resolveTextureView } from "../RenderTargetViews.js";
import {
  meshletWorkFrame,
  textureDomain,
  visibilityFrame,
  type VisibilityFrame
} from "../pipeline/FrameProducts.js";
import { visibilityBindingSet, type VisibilityBindingSet } from "../VisibilityBindingSet.js";

export interface PackedVisibilityPrepareJob {
  readonly shadowFrame?: VsmDirectionalFrameConstants | null;
  readonly shadowWpo?: VsmFoliageWpoFrame;
  readonly runtime: GpuRenderWorldRuntime;
  readonly assets: GpuAssetBindings;
  readonly scene: GpuSceneBindings;
  readonly countersEnabled: boolean;
  readonly width: number;
  readonly height: number;
  /** Output display width matching `hierarchyView.viewportHeight` when LOD SSE is anchored to output resolution. */
  readonly lodViewportWidth?: number;
  readonly hierarchyView: GeometryHierarchyView;
  readonly worldToClipMatrix?: ArrayLike<number>;
  readonly virtualGeometry?: GeometryProductGpuBindingsV1;
  readonly sseThreshold: number;
  /** Conservative radial periphery SSE boost (0 disables). */
  readonly peripherySseBoost?: number;
  readonly frameGeometryBudget?: Partial<ViewGeometryBudget>;
  readonly previousHzb: Readonly<{
    view: GPUTextureView;
    width: number;
    height: number;
    mipLevelCount: number;
    worldToClipMatrix: ArrayLike<number>;
  }> | null;
  readonly demandFrameRevisionLow?: number;
  readonly demandContext?: object;
  readonly streamingRuntime?: GeometryPageStreamingRuntimeV1;
  readonly demandFrameIndex?: number;
  readonly coverageTemporal?: boolean;
  readonly coverageFrameIndex?: number;
  readonly currentHzbLateRecheck?: Readonly<{ width: number; height: number; mipLevelCount: number }> | null;
  /** Conservative world-space wind displacement pad (meters) from GlobalWindField. */
  readonly windMaxDisplacement?: number;
  /** Projected bounding-sphere diameter (px) below which distant non-impostor detail instances are culled (0 disables). */
  readonly minInstancePixels?: number;
  /** Projected bounding-sphere height threshold (px) for distant octahedral impostor routing. */
  readonly impostorSwitchPixels?: number;
  /** Stateful hysteresis fraction [0, 0.45] around impostorSwitchPixels. */
  readonly impostorHysteresis?: number;
  /** Lazy pass owner encoding Scope 330 indirect preparation when impostors are active. */
  readonly impostorPass?: OctahedralImpostorPass;
  /** Optional ping-pong temporal revision table stamped by `view_geometry_instances`. */
  readonly temporalRevs?: Readonly<{
    buffer: GPUBuffer;
    currBase: number;
    capacity: number;
  }>;
  /** True when lazy dynamic_velocity is active for this frame (wind, ground cover, or impostors). */
  readonly hasDynamicVelocity?: boolean;
  readonly windOwner?: import("../foliage/GlobalWindField.js").GlobalWindField;
  readonly effectiveGeometryRevision?: number;
  readonly geometryCoverageRevision?: number;
  readonly staticHzbEligible?: boolean;
}
export interface PackedVisibilityJob extends PackedVisibilityPrepareJob {
  readonly prepared: PreparedPackedVisibility;
}
export interface PackedVisibilityScheme2BContext {
  readonly resolveBegin: () => ViewGeometryScheme2BFrame | undefined;
  readonly resolveDraw: (
    resources: { get(id: ResourceId): unknown },
    recovery: boolean,
    vtFeedbackTarget?: ViewGeometryVtFeedbackTarget
  ) => ViewGeometryScheme2BOptions | undefined;
  readonly vtResources?: readonly ResourceId[];
  readonly vtFeedback?: ResourceId;
  readonly surfaceWeatherUniform?: ResourceId;
  readonly precipitationOcclusionPacked?: ResourceId;
  readonly physicalEnvironmentSun?: ResourceId;
  readonly deferredGbuf?: ResourceId;
}
export interface PackedVisibilityBeginOutputs {
  readonly frameInstances: ResourceId;
  readonly meshletWorkRecords: ResourceId;
  readonly instanceRevs?: ResourceId;
}
export interface PackedVisibilityInputs {
  readonly camera: ResourceId;
  readonly counters: ResourceId;
  readonly previousHzb?: ResourceId;
  readonly windField?: ResourceId;
  readonly meshletWorkRecords: ResourceId;
  readonly frameInstances: ResourceId;
  readonly frameGeometry: ResourceId;
  readonly depth: ResourceId;
  readonly instanceId?: ResourceId;
  readonly instanceRevs?: ResourceId;
  readonly dynamicVelocity?: ResourceId;
  readonly temporalView?: ResourceId;
  readonly scheme2b?: PackedVisibilityScheme2BContext;
}
export interface PackedVisibilityLateRecheckInputs {
  readonly camera: ResourceId;
  readonly counters: ResourceId;
  readonly currentHzb: ResourceId;
  readonly sourceMeshletWork: ResourceId;
  readonly visibilityKey: ResourceId;
  readonly depth: ResourceId;
  readonly instanceId?: ResourceId;
  readonly dynamicVelocity?: ResourceId;
  readonly temporalView?: ResourceId;
  readonly sourceFrame: VisibilityFrame;
  readonly vtFeedbackIds?: ResourceId;
  readonly vtFeedbackDepth?: ResourceId;
  readonly scheme2b?: PackedVisibilityScheme2BContext;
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
  readonly residentClusters: GPUBuffer;
}
export interface PackedVisibilityDebugSource {
  resolve(): PackedVisibilityDebugBindings;
}
export interface PackedVisibilityOutputs {
  readonly counters: ResourceId;
  readonly frame: VisibilityFrame;
  readonly debugResolve: PackedVisibilityDebugSource;
  readonly vtFeedback?: ResourceId;
  readonly vtFeedbackIds?: ResourceId;
  readonly vtFeedbackDepth?: ResourceId;
  readonly deferredGbuf?: ResourceId;
}
export interface PackedVisibilityPreparationEvidence {
  readonly requiredCapacity: number;
  readonly requiredByteLength: number;
  readonly keyCapacity: number;
  readonly adapterCapacity: number;
  readonly effectiveCapacity: number;
  readonly effectiveByteLimit: number;
}
export interface PreparedPackedVisibility {
  readonly execution: ViewGeometryExecution;
  readonly bindings: VisibilityBindingSet;
  readonly shadowGeometry?: PreparedShadowGeometry | null;
  readonly currentHzbLateRecheck: boolean;
}
export const PACKED_VISIBILITY_FRAGMENT_EVIDENCE = Object.freeze({
  submittedFragments: Object.freeze({
    status: "unsupported" as const,
    blockerTaskId: "WEBGPU-01-PIPELINE-STATISTICS",
    reason: "The negotiated WebGPU profile has no pipeline-statistics producer"
  }),
  usefulFragments: Object.freeze({
    status: "supported" as const,
    counter: "shadedPixels",
    producer: "final VisibilityKey pixel reducer"
  }),
  invalidKeys: Object.freeze({
    status: "supported" as const,
    counter: "invalidVisibilityKeys",
    producer: "final VisibilityKey pixel reducer"
  })
});

/** Composition over the single new View geometry owner. Stable frames preserve
 * world membership, topology plans, buffers, pipelines and bindings. */
export class PackedVisibilityPass {
  lastDrawIndirect = true;
  lastMeshletWorkCapacity = 0;
  lastVerticesPerTriangle = 0;
  lastVisibilityKeyAttachmentBytes = 0;
  readonly lastImplementation = "hierarchy" as const;
  lastPreparation: Readonly<PackedVisibilityPreparationEvidence> | null = null;
  lastExecution: ViewGeometryExecution | null = null;
  readonly #views = new Map<
    GPUBuffer,
    {
      runtime: GpuRenderWorldRuntime;
      scene: GPUBuffer;
      productEpoch: string;
      material: object;
      execution: ViewGeometryExecution;
    }
  >();
  readonly #retiring = new Set<ViewGeometryExecution>();
  #generation = 0;
  #destroyed = false;
  constructor(private readonly graphics: GraphicsContext) {}

  async preparePipelines(
    runtime: Readonly<{ product: boolean; hierarchyMaxDepth: number; banks?: number }>,
    _previous: boolean,
    _late: boolean
  ): Promise<void> {
    if (!runtime.product) throw new Error("Renderer geometry inputs must be cooked into G5");
    await ViewGeometryExecution.preparePipelines(this.graphics, runtime.banks, {
      includeDeepFallback: runtime.hierarchyMaxDepth > 12
    });
  }
  validatePublication(
    runtime: GpuRenderWorldRuntime,
    frameBudget?: Partial<ViewGeometryBudget>
  ): void {
    // Admission runs while G5 activation and material compilation are pending.
    // Only CPU facts are available here; the actual route/bank limits are
    // checked by ViewGeometryExecution before any of its resources are made.
    const bins = Math.max(1, runtime.materialDictionaryCount) * 2;
    const minCap = viewGeometryCapacity(128, bins);
    const limit = Math.min(
      frameBudget?.maxBytes ?? 128 * 1024 ** 2,
      Number(this.graphics.device.limits.maxStorageBufferBindingSize)
    );
    if (minCap.hwClustersBytes > limit || minCap.controlBytes > limit) {
      throw new RangeError("Geometry cannot fit one complete cluster bin queue");
    }
  }
  prepareHierarchy(
    job: PackedVisibilityPrepareJob,
    counters: GPUBuffer,
    camera: GPUBuffer,
    command: GPUCommandContext
  ): PreparedPackedVisibility {
    if (this.#destroyed || !job.runtime.virtualGeometry || !job.runtime.nativeMaterials)
      throw new Error("Geometry preparation requires admitted G5 and materials");
    const existing = this.#views.get(camera),
      epoch = job.runtime.virtualGeometry.bindingEpoch;
    let execution: ViewGeometryExecution;
    if (
      existing &&
      existing.runtime.handle === job.runtime.handle &&
      existing.scene === job.scene.instances &&
      existing.productEpoch === epoch &&
      existing.material === job.runtime.nativeMaterials.publication && existing.execution.globalWindOwner === (job.windOwner ?? this.graphics.globalWind)
    ) {
      execution = existing.execution;
    } else {
      execution = new ViewGeometryExecution(
        this.graphics,
        job.runtime,
        job.scene,
        camera,
        job.frameGeometryBudget?.maxBytes,
        true,
        existing?.execution,
        "opaque",undefined,undefined,undefined,job.windOwner??this.graphics.globalWind
      );
      this.#views.set(camera, {
        runtime: job.runtime,
        scene: job.scene.instances,
        productEpoch: epoch,
        material: job.runtime.nativeMaterials.publication,
        execution
      });
      if (existing) {
        this.#retiring.add(existing.execution);
        command.destroyAfterGpuDone({
          destroy: () => {
            existing.execution.destroy();
            this.#retiring.delete(existing.execution);
          }
        });
      }
    }
    this.lastMeshletWorkCapacity = execution.capacity.refs;
    this.lastExecution = execution;
    this.lastPreparation = Object.freeze({
      requiredCapacity: execution.plan.clusterBound,
      requiredByteLength: execution.plan.clusterBound * 8,
      keyCapacity: 0x00fffffe,
      adapterCapacity: execution.capacity.refs,
      effectiveCapacity: execution.capacity.refs,
      effectiveByteLimit: execution.capacity.hwClustersBytes
    });
    return Object.freeze({
      execution,
      bindings: visibilityBindingSet({
        camera,
        counters,
        countersEnabled: job.countersEnabled,
        sseThreshold: job.sseThreshold
      }),
      currentHzbLateRecheck: job.currentHzbLateRecheck != null
    });
  }

  private beginExecution(
    data: PackedVisibilityJob,
    command: GPUCommandContext,
    scheme2b?: PackedVisibilityScheme2BContext
  ): void {
    if (this.#generation === 0xfffffffe) throw new RangeError("View frame generation exhausted");
    const generation = ++this.#generation;
    data.prepared.execution.begin(command, {
      hierarchyView: data.hierarchyView,
      viewportWidth: data.width,
      viewportHeight: data.height,
      lodViewportWidth: data.lodViewportWidth ?? data.width,
      worldToClipMatrix: data.worldToClipMatrix,
      sse: data.sseThreshold,
      peripherySseBoost: data.peripherySseBoost,
      generation,
      feedbackFrame: data.demandFrameIndex ?? generation,
      coverageTemporal: data.coverageTemporal,
      coverageFrameIndex: data.coverageFrameIndex,
      previousHzb: data.prepared.currentHzbLateRecheck ? data.previousHzb : null,
      windMaxDisplacement: data.windMaxDisplacement,
      minInstancePixels: data.minInstancePixels,
      impostorSwitchPixels: data.impostorSwitchPixels,
      impostorHysteresis: data.impostorHysteresis,
      impostorPass: data.impostorPass,
      temporalRevs: data.temporalRevs,
      scheme2b: scheme2b?.resolveBegin(),
      hasDynamicVelocity: data.hasDynamicVelocity,
      sceneContentRevision: data.effectiveGeometryRevision ?? data.scene.contentRevision,
      staticHzbEligible:data.staticHzbEligible===true && data.effectiveGeometryRevision!==undefined && data.geometryCoverageRevision!==undefined,
      geometryCoverageRevision:data.geometryCoverageRevision,
      streamingContentRevision: data.streamingRuntime?.contentRevision ?? 0
    });
  }

  addBeginToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    inputs: PackedVisibilityInputs
  ): PackedVisibilityBeginOutputs {
    const builder = graph.add("Geometry/prepare frozen instances", job, (data, _resources, context) => {
      this.beginExecution(data, context.encoder as GPUCommandContext, inputs.scheme2b);
    });
    builder.read(inputs.camera);
    if (inputs.previousHzb !== undefined) builder.read(inputs.previousHzb);
    if (inputs.windField !== undefined) builder.read(inputs.windField);
    const frameInstances = builder.write(inputs.frameInstances);
    const meshletWorkRecords = builder.write(inputs.meshletWorkRecords);
    const instanceRevs = inputs.instanceRevs !== undefined ? builder.write(inputs.instanceRevs) : undefined;
    builder.make_side_effect();
    return Object.freeze({ frameInstances, meshletWorkRecords, instanceRevs });
  }

  addMainDrawToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    begun: PackedVisibilityBeginOutputs,
    inputs: PackedVisibilityInputs
  ): PackedVisibilityOutputs {
    let key = -1;
    let instanceId = -1;
    let dynamicVelocity: ResourceId | undefined;
    let vtFeedbackIds: ResourceId | undefined;
    let vtFeedbackDepth: ResourceId | undefined;
    const builder = graph.add("Geometry/select and draw indexed packets", job, (data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const execution = data.prepared.execution;
      const windVelocity =
        data.hasDynamicVelocity &&
        dynamicVelocity !== undefined &&
        inputs.temporalView !== undefined
          ? {
              target: resolveTextureView(resources.get(dynamicVelocity)),
              temporalView: resources.get(inputs.temporalView) as GPUBuffer,
              clearFirst: true
            }
          : undefined;
      const vtFeedbackTarget =
        vtFeedbackIds !== undefined && vtFeedbackDepth !== undefined
          ? {
              idsView: resolveTextureView(resources.get(vtFeedbackIds)),
              depthView: resolveDepthAttachmentView(resources.get(vtFeedbackDepth)),
              clearFirst: true
            }
          : undefined;
      const scheme2bOptions = inputs.scheme2b?.resolveDraw(resources, false, vtFeedbackTarget);
      execution.encode(
        command,
        resolveTextureView(resources.get(key)),
        resolveDepthAttachmentView(resources.get(inputs.depth)),
        false,
        undefined,
        resolveTextureView(resources.get(instanceId)),
        windVelocity,
        scheme2bOptions
      );
      if (!data.prepared.currentHzbLateRecheck) this.publishFeedback(data, command);
      this.lastVisibilityKeyAttachmentBytes = data.width * data.height * 12;
    });
    builder.read(inputs.camera);
    builder.read(inputs.counters);
    builder.read(begun.frameInstances);
    if (inputs.previousHzb !== undefined) builder.read(inputs.previousHzb);
    if (inputs.windField !== undefined) builder.read(inputs.windField);
    if (inputs.temporalView !== undefined) builder.read(inputs.temporalView);
    for (const vt of inputs.scheme2b?.vtResources ?? []) builder.read(vt);
    if (inputs.scheme2b?.surfaceWeatherUniform !== undefined) {
      builder.read(inputs.scheme2b.surfaceWeatherUniform);
    }
    if (inputs.scheme2b?.precipitationOcclusionPacked !== undefined) {
      builder.read(inputs.scheme2b.precipitationOcclusionPacked);
    }
    if (inputs.scheme2b?.physicalEnvironmentSun !== undefined) {
      builder.read(inputs.scheme2b.physicalEnvironmentSun);
    }
    if (inputs.scheme2b?.deferredGbuf !== undefined) {
      builder.read(inputs.scheme2b.deferredGbuf);
    }
    const depth = builder.write(inputs.depth);
    const geometry = builder.write(inputs.frameGeometry);
    const status = builder.write(begun.meshletWorkRecords);
    const counters = builder.write(inputs.counters);
    const outVtFeedback =
      inputs.scheme2b?.vtFeedback !== undefined ? builder.write(inputs.scheme2b.vtFeedback) : undefined;
    if (inputs.scheme2b?.vtFeedback !== undefined) {
      const fbW = Math.max(1, Math.ceil(job.width / 8));
      const fbH = Math.max(1, Math.ceil(job.height / 8));
      vtFeedbackIds = builder.create("Geometry 1/8 HW VT Feedback Ids", {
        kind: "transient_texture" as const,
        width: fbW,
        height: fbH,
        format: "rgba32uint" as GPUTextureFormat,
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC
      });
      vtFeedbackDepth = builder.create("Geometry 1/8 HW VT Feedback Depth", {
        kind: "transient_texture" as const,
        width: fbW,
        height: fbH,
        format: "depth32float" as GPUTextureFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT
      });
    }
    const outDeferredGbuf =
      inputs.scheme2b?.deferredGbuf !== undefined ? builder.write(inputs.scheme2b.deferredGbuf) : undefined;
    key = builder.create(
      "Geometry ABI5 VisibilityKey",
      packedVisibilityAttachmentDescriptor(job.width, job.height)
    );
    instanceId =
      inputs.instanceId !== undefined
        ? builder.write(inputs.instanceId)
        : builder.create("Geometry r32uint InstanceId", {
            kind: "transient_texture" as const,
            width: job.width,
            height: job.height,
            format: NATIVE_TEMPORAL_IDENTITY_FORMAT as GPUTextureFormat,
            usage:
              GPUTextureUsage.RENDER_ATTACHMENT |
              GPUTextureUsage.TEXTURE_BINDING |
              GPUTextureUsage.COPY_SRC
          });
    if (inputs.dynamicVelocity !== undefined) {
      dynamicVelocity = builder.write(inputs.dynamicVelocity);
    }
    builder.make_side_effect();
    const frame = visibilityFrame({
      visibilityKey: key,
      depth,
      instanceId,
      dynamicVelocity,
      instanceRevs: begun.instanceRevs,
      frameInstances: begun.frameInstances,
      frameGeometry: geometry,
      meshletWork: meshletWorkFrame({
        records: status,
        capacity: job.prepared.execution.capacity.refs,
        partition: 0,
        generation: "queue-header"
      }),
      domain: textureDomain("internal-full", job.width, job.height, 1)
    });
    return Object.freeze({
      counters,
      frame,
      debugResolve: this.debugSource(job),
      vtFeedback: outVtFeedback,
      vtFeedbackIds,
      vtFeedbackDepth,
      deferredGbuf: outDeferredGbuf
    });
  }

  addToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    inputs: PackedVisibilityInputs
  ): PackedVisibilityOutputs {
    let key = -1;
    let instanceId = -1;
    let dynamicVelocity: ResourceId | undefined;
    let vtFeedbackIds: ResourceId | undefined;
    let vtFeedbackDepth: ResourceId | undefined;
    const builder = graph.add("Geometry/select and draw indexed packets", job, (data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      this.beginExecution(data, command, inputs.scheme2b);
      const execution = data.prepared.execution;
      const windVelocity =
        data.hasDynamicVelocity &&
        dynamicVelocity !== undefined &&
        inputs.temporalView !== undefined
          ? {
              target: resolveTextureView(resources.get(dynamicVelocity)),
              temporalView: resources.get(inputs.temporalView) as GPUBuffer,
              clearFirst: true
            }
          : undefined;
      const vtFeedbackTarget =
        vtFeedbackIds !== undefined && vtFeedbackDepth !== undefined
          ? {
              idsView: resolveTextureView(resources.get(vtFeedbackIds)),
              depthView: resolveDepthAttachmentView(resources.get(vtFeedbackDepth)),
              clearFirst: true
            }
          : undefined;
      const scheme2bOptions = inputs.scheme2b?.resolveDraw(resources, false, vtFeedbackTarget);
      execution.encode(
        command,
        resolveTextureView(resources.get(key)),
        resolveDepthAttachmentView(resources.get(inputs.depth)),
        false,
        undefined,
        resolveTextureView(resources.get(instanceId)),
        windVelocity,
        scheme2bOptions
      );
      if (!data.prepared.currentHzbLateRecheck) this.publishFeedback(data, command);
      this.lastVisibilityKeyAttachmentBytes = data.width * data.height * 12;
    });
    builder.read(inputs.camera);
    builder.read(inputs.counters);
    if (inputs.previousHzb !== undefined) builder.read(inputs.previousHzb);
    if (inputs.windField !== undefined) builder.read(inputs.windField);
    if (inputs.temporalView !== undefined) builder.read(inputs.temporalView);
    for (const vt of inputs.scheme2b?.vtResources ?? []) builder.read(vt);
    if (inputs.scheme2b?.surfaceWeatherUniform !== undefined) {
      builder.read(inputs.scheme2b.surfaceWeatherUniform);
    }
    if (inputs.scheme2b?.precipitationOcclusionPacked !== undefined) {
      builder.read(inputs.scheme2b.precipitationOcclusionPacked);
    }
    if (inputs.scheme2b?.physicalEnvironmentSun !== undefined) {
      builder.read(inputs.scheme2b.physicalEnvironmentSun);
    }
    if (inputs.scheme2b?.deferredGbuf !== undefined) {
      builder.read(inputs.scheme2b.deferredGbuf);
    }
    const depth = builder.write(inputs.depth),
      instances = builder.write(inputs.frameInstances);
    const geometry = builder.write(inputs.frameGeometry),
      status = builder.write(inputs.meshletWorkRecords);
    const counters = builder.write(inputs.counters);
    const outVtFeedback =
      inputs.scheme2b?.vtFeedback !== undefined ? builder.write(inputs.scheme2b.vtFeedback) : undefined;
    if (inputs.scheme2b?.vtFeedback !== undefined) {
      const fbW = Math.max(1, Math.ceil(job.width / 8));
      const fbH = Math.max(1, Math.ceil(job.height / 8));
      vtFeedbackIds = builder.create("Geometry 1/8 HW VT Feedback Ids", {
        kind: "transient_texture" as const,
        width: fbW,
        height: fbH,
        format: "rgba32uint" as GPUTextureFormat,
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC
      });
      vtFeedbackDepth = builder.create("Geometry 1/8 HW VT Feedback Depth", {
        kind: "transient_texture" as const,
        width: fbW,
        height: fbH,
        format: "depth32float" as GPUTextureFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT
      });
    }
    const outDeferredGbuf =
      inputs.scheme2b?.deferredGbuf !== undefined ? builder.write(inputs.scheme2b.deferredGbuf) : undefined;
    let instanceRevs: ResourceId | undefined;
    if (inputs.instanceRevs !== undefined) {
      instanceRevs = builder.write(inputs.instanceRevs);
    }
    key = builder.create(
      "Geometry ABI5 VisibilityKey",
      packedVisibilityAttachmentDescriptor(job.width, job.height)
    );
    instanceId =
      inputs.instanceId !== undefined
        ? builder.write(inputs.instanceId)
        : builder.create("Geometry r32uint InstanceId", {
            kind: "transient_texture" as const,
            width: job.width,
            height: job.height,
            format: NATIVE_TEMPORAL_IDENTITY_FORMAT as GPUTextureFormat,
            usage:
              GPUTextureUsage.RENDER_ATTACHMENT |
              GPUTextureUsage.TEXTURE_BINDING |
              GPUTextureUsage.COPY_SRC
          });
    if (inputs.dynamicVelocity !== undefined) {
      dynamicVelocity = builder.write(inputs.dynamicVelocity);
    }
    builder.make_side_effect();
    const frame = visibilityFrame({
      visibilityKey: key,
      depth,
      instanceId,
      dynamicVelocity,
      instanceRevs,
      frameInstances: instances,
      frameGeometry: geometry,
      meshletWork: meshletWorkFrame({
        records: status,
        capacity: job.prepared.execution.capacity.refs,
        partition: 0,
        generation: "queue-header"
      }),
      domain: textureDomain("internal-full", job.width, job.height, 1)
    });
    return Object.freeze({
      counters,
      frame,
      debugResolve: this.debugSource(job),
      vtFeedback: outVtFeedback,
      vtFeedbackIds,
      vtFeedbackDepth,
      deferredGbuf: outDeferredGbuf
    });
  }

  addCurrentHzbLateRecheckToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    inputs: PackedVisibilityLateRecheckInputs
  ): PackedVisibilityOutputs {
    const sourceInstanceId = inputs.instanceId ?? inputs.sourceFrame.instanceId;
    if (sourceInstanceId === undefined) {
      throw new Error("Late visibility recheck requires the r32uint instanceId attachment");
    }
    const sourceDynamicVelocity = inputs.dynamicVelocity ?? inputs.sourceFrame.dynamicVelocity;
    let instanceId = -1;
    let dynamicVelocity: ResourceId | undefined;
    const builder = graph.add("Geometry/current-HZB frontier recovery", job, (data, resources, context) => {
      const command = context.encoder as GPUCommandContext,
        execution = data.prepared.execution;
      const windVelocity =
        data.hasDynamicVelocity &&
        dynamicVelocity !== undefined &&
        inputs.temporalView !== undefined
          ? {
              target: resolveTextureView(resources.get(dynamicVelocity)),
              temporalView: resources.get(inputs.temporalView) as GPUBuffer,
              clearFirst: false
            }
          : undefined;
      const vtFeedbackTarget =
        inputs.vtFeedbackIds !== undefined && inputs.vtFeedbackDepth !== undefined
          ? {
              idsView: resolveTextureView(resources.get(inputs.vtFeedbackIds)),
              depthView: resolveDepthAttachmentView(resources.get(inputs.vtFeedbackDepth)),
              clearFirst: false
            }
          : undefined;
      const scheme2bOptions = inputs.scheme2b?.resolveDraw(resources, true, vtFeedbackTarget);
      execution.encode(
        command,
        resolveTextureView(resources.get(inputs.visibilityKey)),
        resolveDepthAttachmentView(resources.get(inputs.depth)),
        true,
        resolveTextureView(resources.get(inputs.currentHzb)),
        resolveTextureView(resources.get(instanceId)),
        windVelocity,
        scheme2bOptions
      );
      this.publishFeedback(data, command);
    });
    builder.read(inputs.camera);
    builder.read(inputs.currentHzb);
    builder.read(inputs.sourceFrame.frameInstances);
    builder.read(inputs.sourceFrame.frameGeometry);
    if (inputs.temporalView !== undefined) builder.read(inputs.temporalView);
    for (const vt of inputs.scheme2b?.vtResources ?? []) builder.read(vt);
    if (inputs.scheme2b?.surfaceWeatherUniform !== undefined) {
      builder.read(inputs.scheme2b.surfaceWeatherUniform);
    }
    if (inputs.scheme2b?.precipitationOcclusionPacked !== undefined) {
      builder.read(inputs.scheme2b.precipitationOcclusionPacked);
    }
    if (inputs.scheme2b?.physicalEnvironmentSun !== undefined) {
      builder.read(inputs.scheme2b.physicalEnvironmentSun);
    }
    if (inputs.scheme2b?.deferredGbuf !== undefined) {
      builder.read(inputs.scheme2b.deferredGbuf);
    }
    const status = builder.write(inputs.sourceMeshletWork),
      counters = builder.write(inputs.counters);
    const key = builder.write(inputs.visibilityKey),
      depth = builder.write(inputs.depth);
    instanceId = builder.write(sourceInstanceId);
    if (sourceDynamicVelocity !== undefined) {
      dynamicVelocity = builder.write(sourceDynamicVelocity);
    }
    const outVtFeedback =
      inputs.scheme2b?.vtFeedback !== undefined ? builder.write(inputs.scheme2b.vtFeedback) : undefined;
    const outVtFeedbackIds =
      inputs.vtFeedbackIds !== undefined ? builder.write(inputs.vtFeedbackIds) : undefined;
    const outVtFeedbackDepth =
      inputs.vtFeedbackDepth !== undefined ? builder.write(inputs.vtFeedbackDepth) : undefined;
    const outDeferredGbuf =
      inputs.scheme2b?.deferredGbuf !== undefined ? builder.write(inputs.scheme2b.deferredGbuf) : undefined;
    builder.make_side_effect();
    const frame = visibilityFrame({
      ...inputs.sourceFrame,
      visibilityKey: key,
      depth,
      instanceId,
      dynamicVelocity,
      meshletWork: meshletWorkFrame({
        records: status,
        capacity: job.prepared.execution.capacity.refs,
        partition: 0,
        generation: "queue-header"
      })
    });
    return Object.freeze({
      counters,
      frame,
      debugResolve: this.debugSource(job),
      vtFeedback: outVtFeedback,
      vtFeedbackIds: outVtFeedbackIds,
      vtFeedbackDepth: outVtFeedbackDepth,
      deferredGbuf: outDeferredGbuf
    });
  }

  private publishFeedback(job: PackedVisibilityJob, command: GPUCommandContext): void {
    command.diagnostics?.geometryViewProduced(job.prepared.execution.refs, "main");
    if (!job.streamingRuntime) return;
    const frame = job.demandFrameIndex;
    if (frame === undefined) throw new Error("Geometry demand requires an explicit frame epoch");
    const owner = job.prepared.execution;
    owner.demand.encode(command.gpu_encoder, frame);
    job.streamingRuntime.encodeDemandReadback(command, owner.feedback, frame, job.demandContext);
    job.streamingRuntime.encodeWorkStatusReadback(command, owner.refs, frame, false, job.demandContext);
  }
  private debugSource(job: PackedVisibilityJob): PackedVisibilityDebugSource {
    return Object.freeze({
      resolve: () => ({
        instances: job.prepared.execution.instances,
        meshlets: job.assets.meshletRecords,
        meshletWork: job.prepared.execution.refs,
        residentClusters: job.prepared.execution.resident,
        materials: job.runtime.materialResources.materialRecords,
        instanceCount: job.scene.highWaterCount,
        geometryRecordCount: job.assets.highWaterCounts.geometryRecords,
        meshletRecordCount: job.assets.highWaterCounts.meshletRecords,
        materialCapacity: job.runtime.materialResources.materialCapacity,
        meshletWorkCapacity: job.prepared.execution.capacity.refs
      })
    });
  }
  publicationChanged(_runtime: GpuRenderWorldRuntime, _command: GPUCommandContext): void {}
  release(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    for (const [camera, state] of this.#views) {
      if (state.runtime.instanceHandle !== runtime.instanceHandle) continue;
      command.observeSubmission({
        submitted: (completion) => this.releaseView(camera, completion),
        aborted: () => {},
        failed: () => {}
      });
    }
  }
  releaseView(camera: GPUBuffer, completion: Promise<void>): void {
    const state = this.#views.get(camera);
    if (!state) return;
    this.#views.delete(camera);
    this.#retiring.add(state.execution);
    const retire = () => {
      state.execution.destroy();
      this.#retiring.delete(state.execution);
    };
    void completion.then(retire, retire);
  }
  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    for (const state of this.#views.values()) state.execution.destroy();
    for (const owner of this.#retiring) owner.destroy();
    this.#views.clear();
    this.#retiring.clear();
  }
}
export function packedVisibilityAttachmentDescriptor(width: number, height: number) {
  return {
    kind: "transient_texture" as const,
    width,
    height,
    format: "rg32uint" as GPUTextureFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
  };
}
