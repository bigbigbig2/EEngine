import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";
import type { GpuAssetBindings } from "../../gpu/GpuAssetStore.js";
import type { GpuSceneBindings } from "../../gpu/GpuScene.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { ViewGeometryBudget } from "../../gpu/ViewGeometryAbi.js";
import {
  PackedVisibilityPass,
  type PackedVisibilityBeginOutputs,
  type PackedVisibilityInputs,
  type PackedVisibilityJob,
  type PackedVisibilityLateRecheckInputs,
  type PackedVisibilityOutputs,
  type PackedVisibilityPreparationEvidence,
  type PackedVisibilityPrepareJob,
  type PackedVisibilityScheme2BContext,
  type PreparedPackedVisibility
} from "../passes/PackedVisibilityPass.js";

/**
 * P3 Visibility Feature：统一拥有 GPU work generation → VisibilityKey/depth
 * 的生产路径；具体 raster 算法仍由已验证的 PackedVisibilityPass 执行。
 */
export class VisibilityFeature {
  validatePublication(
    runtime: GpuRenderWorldRuntime,
    frameBudget?: Partial<ViewGeometryBudget>
  ): void {
    this.implementation.validatePublication(runtime, frameBudget);
  }
  async preparePipelines(
    runtime: Readonly<{ product: boolean; hierarchyMaxDepth: number; banks?: number }>,
    previousHzb: boolean,
    lateRecheck: boolean,
    _shadow: boolean
  ): Promise<void> {
    await this.implementation.preparePipelines(runtime, previousHzb, lateRecheck);
  }

  private readonly implementation: PackedVisibilityPass;

  constructor(graphics: GraphicsContext) {
    this.implementation = new PackedVisibilityPass(graphics);
  }

  releaseView(camera: GPUBuffer, fence: Promise<void>): void {
    this.implementation.releaseView(camera, fence);
  }

  get lastDrawIndirect(): boolean {
    return this.implementation.lastDrawIndirect;
  }
  get lastMeshletWorkCapacity(): number {
    return this.implementation.lastMeshletWorkCapacity;
  }
  get lastVerticesPerTriangle(): number {
    return this.implementation.lastVerticesPerTriangle;
  }
  get lastVisibilityKeyAttachmentBytes(): number {
    return this.implementation.lastVisibilityKeyAttachmentBytes;
  }
  get lastImplementation(): "hierarchy" {
    return this.implementation.lastImplementation;
  }
  get lastPreparation(): Readonly<PackedVisibilityPreparationEvidence> | null {
    return this.implementation.lastPreparation;
  }
  get lastExecution() {
    return this.implementation.lastExecution;
  }

  addBeginToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    inputs: PackedVisibilityInputs
  ): PackedVisibilityBeginOutputs {
    return this.implementation.addBeginToGraph(graph, job, inputs);
  }

  addMainDrawToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    begun: PackedVisibilityBeginOutputs,
    inputs: PackedVisibilityInputs
  ): PackedVisibilityOutputs {
    return this.implementation.addMainDrawToGraph(graph, job, begun, inputs);
  }

  addToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    inputs: PackedVisibilityInputs
  ): PackedVisibilityOutputs {
    return this.implementation.addToGraph(graph, job, inputs);
  }

  addCurrentHzbLateRecheckToGraph(
    graph: FrameGraph,
    job: PackedVisibilityJob,
    inputs: PackedVisibilityLateRecheckInputs
  ): PackedVisibilityOutputs {
    return this.implementation.addCurrentHzbLateRecheckToGraph(graph, job, inputs);
  }

  prepare(
    job: PackedVisibilityPrepareJob,
    counters: GPUBuffer,
    camera: GPUBuffer,
    command: GPUCommandContext
  ): PreparedPackedVisibility {
    return this.implementation.prepareHierarchy(job, counters, camera, command);
  }

  release(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    this.implementation.release(runtime, command);
  }

  publicationChanged(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    this.implementation.publicationChanged(runtime, command);
  }

  destroy(): void {
    this.implementation.destroy();
  }
}

export type {
  PackedVisibilityBeginOutputs,
  PackedVisibilityInputs,
  PackedVisibilityJob,
  PackedVisibilityLateRecheckInputs,
  PackedVisibilityOutputs,
  PackedVisibilityPreparationEvidence,
  PackedVisibilityPrepareJob,
  PackedVisibilityScheme2BContext,
  PreparedPackedVisibility,
  GeometryHierarchyView,
  GpuAssetBindings,
  GpuSceneBindings,
  GpuRenderWorldRuntime
};
