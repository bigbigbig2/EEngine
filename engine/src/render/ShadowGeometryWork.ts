import { VSM_PAGE_SIZE, VSM_BORDER, VSM_VIRTUAL_PAGES_PER_AXIS } from "./vsm/VsmCapabilities.js";
import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE } from "../gpu/GpuInstanceAbi.js";
import {
  GEOMETRY_PAGE_DEMAND_MAX_PRIORITY,
  GEOMETRY_PAGE_DEMAND_FLAG_SHADOW
} from "../gpu/GeometryPageDemandAbiV1.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { HierarchicalWorkGenerator, type PreparedHierarchyWork } from "./HierarchicalWorkGenerator.js";
import {
  MeshletWorkCandidate,
  VirtualGeometryMeshletWorkCandidate,
  type PreparedMeshletWorkCandidate
} from "./MeshletWorkCandidate.js";
import type { PreparedFrameInstances } from "./FrameInstanceTransforms.js";
import type { PackedVisibilityPrepareJob } from "./passes/PackedVisibilityPass.js";
import {
  sameVisibilityWorkSetKey,
  type VisibilityWorkSetKey,
  type VisibilityWorkSet
} from "./VisibilityWorkSet.js";
import type { VsmDirectionalFrameConstants } from "./vsm/VsmReceiverDemandPass.js";
import { ShadowMeshletBounds } from "./ShadowMeshletBounds.js";
import { ShadowTileDomain } from "./ShadowTileDomain.js";

/** Union of clipmap XY coverage, extruded along the directional light.
 * No camera occlusion/cone test or camera SSE is valid for this caster view. */
export function shadowGeometryView(frame: VsmDirectionalFrameConstants): GeometryHierarchyView {
  const matrix = frame.lightView;
  if (matrix.length !== 16 || !matrix.every(Number.isFinite) || frame.clipOriginExtent.length === 0) {
    throw new RangeError("Shadow Geometry requires finite light/clipmap constants");
  }
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const [x, y, extent] of frame.clipOriginExtent) {
    if (![x, y, extent].every(Number.isFinite) || extent <= 0) {
      throw new RangeError("Shadow Geometry clipmap coverage is invalid");
    }
    // Coarse guard cells extend beyond the fine window. Geometry must cover
    // their full world cells, not merely the receiver's fine clip rectangle.
    const coarsePageWorld = extent / (VSM_VIRTUAL_PAGES_PER_AXIS >> 5);
    const gutterWorld = (coarsePageWorld * VSM_BORDER) / VSM_PAGE_SIZE;
    minX = Math.min(minX, Math.floor(x / coarsePageWorld) * coarsePageWorld - gutterWorld);
    minY = Math.min(minY, Math.floor(y / coarsePageWorld) * coarsePageWorld - gutterWorld);
    maxX = Math.max(maxX, Math.ceil((x + extent) / coarsePageWorld) * coarsePageWorld + gutterWorld);
    maxY = Math.max(maxY, Math.ceil((y + extent) / coarsePageWorld) * coarsePageWorld + gutterWorld);
  }
  return {
    kind: "orthographic",
    cameraPosition: [0, 0, 0],
    viewportHeight: 1,
    verticalWorldSize: maxY - minY,
    frustumPlanes: [
      [matrix[0]!, matrix[4]!, matrix[8]!, matrix[12]! - minX],
      [-matrix[0]!, -matrix[4]!, -matrix[8]!, maxX - matrix[12]!],
      [matrix[1]!, matrix[5]!, matrix[9]!, matrix[13]! - minY],
      [-matrix[1]!, -matrix[5]!, -matrix[9]!, maxY - matrix[13]!],
      [0, 0, 0, 1],
      [0, 0, 0, 1]
    ]
  };
}

export interface PreparedShadowGeometry {
  readonly mainKey: VisibilityWorkSetKey;
  readonly hierarchy: PreparedHierarchyWork;
  readonly work: PreparedMeshletWorkCandidate;
  readonly instances: PreparedFrameInstances;
  readonly bounds: ShadowMeshletBounds;
  readonly tiles: ShadowTileDomain;
}

/** Geometry-owned shadow selection. Shares scene/residency, never main selected work. */
export class ShadowGeometryWork {
  async preparePipelines(runtime: Readonly<{ product: boolean; hierarchyMaxDepth: number }>): Promise<void> {
    const product = runtime.product;
    await Promise.all([
      this.hierarchy.preparePipelines({
        product,
        previousHzb: false,
        shadow: true,
        depth: runtime.hierarchyMaxDepth
      }),
      product ? this.product.preparePipelines() : this.ordinary.preparePipelines(),
      ShadowMeshletBounds.preparePipelines(this.graphics.device, product),
      ShadowTileDomain.preparePipelines(this.graphics.device)
    ]);
  }

  private readonly hierarchy: HierarchicalWorkGenerator;
  private readonly ordinary: MeshletWorkCandidate;
  private readonly product: VirtualGeometryMeshletWorkCandidate;
  private readonly states = new Map<GpuRenderWorldRuntime, PreparedShadowGeometry>();
  private readonly allocations = new Set<PreparedShadowGeometry>();
  private destroyed = false;

  constructor(private readonly graphics: GraphicsContext) {
    this.hierarchy = new HierarchicalWorkGenerator(
      graphics.device,
      graphics.resource_accounting,
      "ShadowGeometryWork"
    );
    this.ordinary = new MeshletWorkCandidate(graphics.device, graphics.resource_accounting);
    this.product = new VirtualGeometryMeshletWorkCandidate(
      graphics.device,
      graphics.resource_accounting,
      true
    );
  }

  prepare(
    job: PackedVisibilityPrepareJob,
    main: VisibilityWorkSet,
    camera: GPUBuffer,
    command: GPUCommandContext
  ): PreparedShadowGeometry | null {
    if (!job.shadowFrame) {
      this.release(job.runtime, command);
      return null;
    }
    shadowGeometryView(job.shadowFrame);
    const existing = this.states.get(job.runtime);
    if (existing && sameVisibilityWorkSetKey(existing.mainKey, main.key)) {
      this.graphics.frame_instances.rebind(existing.instances, camera);
      if (!existing.work.productMode) {
        this.ordinary.rebind(existing.work, {
          camera,
          counterBuffer: job.runtime.counterSink,
          countersEnabled: false
        });
      }
      return existing;
    }
    const hierarchy = this.hierarchy.prepare(
      {
        assets: job.assets,
        scene: job.scene,
        activeSlots: job.runtime.activeSlots,
        instanceCount: job.runtime.instanceCount,
        maxHierarchyDepth: job.runtime.hierarchyMaxDepth,
        traversalWorkCapacity: job.runtime.hierarchyTraversalCapacity,
        visibleClusterCapacity: job.runtime.hierarchyVisibleClusterCapacity,
        rasterWorkCapacity: job.runtime.hierarchyRasterWorkCapacity,
        counterBuffer: job.runtime.counterSink,
        virtualGeometry: job.virtualGeometry
      },
      {
        sseThreshold: job.shadowFrame.settings?.shadowLodErrorTexels ?? 1,
        countersEnabled: false,
        diagnosticsEnabled: false,
        rasterExpansionEnabled: false,
        traversalWorkCapacity: main.key.traversalCapacity
      }
    );
    let work: PreparedMeshletWorkCandidate | null = null;
    let instances: PreparedFrameInstances | null = null;
    let bounds: ShadowMeshletBounds | null = null;
    let tiles: ShadowTileDomain | null = null;
    try {
      const common = {
        visibleClusters: hierarchy.generated.visibleClusters,
        visibleClusterCapacity: hierarchy.generated.visibleClusterCapacity,
        capacity: main.key.meshletWorkCandidateCapacity,
        counterBuffer: job.runtime.counterSink,
        countersEnabled: false,
        scene: job.scene,
        stickyFailure: job.runtime.hierarchyRasterWorkCapacity > main.key.meshletWorkCandidateCapacity
      };
      work = job.virtualGeometry
        ? this.product.prepare({
            ...common,
            virtualGeometry: job.virtualGeometry,
            viewUniform: hierarchy.generated.viewUniform,
            lodAnchors: hierarchy.generated.lodAnchors!
          })
        : this.ordinary.prepare({
            ...common,
            camera,
            assets: job.assets,
            compactionPath: main.key.meshletWorkCompactionPath
          });
      instances = this.graphics.frame_instances.prepare({
        camera,
        source: job.scene.instances,
        work: work.queue,
        workCapacity: work.capacity,
        instanceCapacity: Math.floor(job.scene.instances.size / GPU_INSTANCE_RECORD_STRIDE)
      });
      bounds = new ShadowMeshletBounds(
        this.graphics.device,
        work,
        job.scene.instances,
        job.assets.meshletRecords,
        this.graphics.resource_accounting
      );
      tiles = new ShadowTileDomain(this.graphics.device, this.graphics.resource_accounting);
    } catch (error) {
      bounds?.destroy();
      tiles?.destroy();
      if (instances) {
        this.graphics.frame_instances.release(instances);
      }
      if (work) {
        this.releaseWork(work);
      }
      this.hierarchy.release(hierarchy);
      throw error;
    }
    const next = Object.freeze({ mainKey: main.key, hierarchy, work, instances, bounds, tiles });
    this.allocations.add(next);
    this.states.set(job.runtime, next);
    if (existing) {
      existing.bounds.retire();
      command.destroyAfterGpuDone({ destroy: () => this.dispose(existing) });
    }
    return next;
  }

  encode(
    job: PackedVisibilityPrepareJob,
    prepared: PreparedShadowGeometry,
    command: GPUCommandContext,
    allocation: GPUBuffer
  ): void {
    if (!job.shadowFrame) {
      throw new Error("Shadow Geometry is missing its light view");
    }
    this.hierarchy.rebind(prepared.hierarchy, {
      sseThreshold: job.shadowFrame.settings?.shadowLodErrorTexels ?? 1,
      countersEnabled: false,
      counterBuffer: job.runtime.counterSink
    });
    prepared.tiles.encode(command, job.shadowFrame, allocation);
    const generated = this.hierarchy.encode(
      command.gpu_encoder,
      prepared.hierarchy,
      shadowGeometryView(job.shadowFrame),
      {
        coneEnabled: false,
        previousHzb: null,
        requiredInstanceFlags: GPU_INSTANCE_FLAGS.CastsShadow,
        excludedInstanceFlags: GPU_INSTANCE_FLAGS.Transparent,
        demandFrameRevisionLow: job.demandFrameRevisionLow,
        pageDemandFlags: GEOMETRY_PAGE_DEMAND_MAX_PRIORITY | GEOMETRY_PAGE_DEMAND_FLAG_SHADOW,
        shadowTiles: prepared.tiles.buffer
      }
    );
    if (job.streamingRuntime) {
      if (!generated.pageDemand || job.demandFrameIndex === undefined) {
        throw new Error("Shadow Geometry streaming requires a demand queue and frame identity");
      }
      job.streamingRuntime.encodeShadowDemandReadback(command, generated.pageDemand, job.demandFrameIndex);
    }
    if (prepared.work.productMode) {
      this.product.encode(command, prepared.work, prepared.tiles.buffer);
      if (job.runtime.hierarchyRasterWorkCapacity > prepared.work.capacity) {
        if (!job.streamingRuntime || job.demandFrameIndex === undefined) {
          throw new Error("Bounded shadow Product work requires its streaming status owner");
        }
        job.streamingRuntime.encodeWorkStatusReadback(
          command,
          prepared.work.queue,
          job.demandFrameIndex,
          true
        );
      }
    } else {
      this.ordinary.encode(command, prepared.work);
    }
    command.diagnostics?.geometryWorkProduced(
      prepared.work.queue,
      prepared.work.productMode === true,
      "shadow",
      job.runtime.hierarchyRasterWorkCapacity
    );
    this.graphics.frame_instances.encode(command.gpu_encoder, prepared.instances);
    prepared.bounds.encode(command, job.shadowFrame.lightView, allocation);
  }

  release(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    const state = this.states.get(runtime);
    if (!state) {
      return;
    }
    this.states.delete(runtime);
    state.bounds.retire();
    command.destroyAfterGpuDone({ destroy: () => this.dispose(state) });
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    for (const state of this.allocations) {
      this.dispose(state);
    }
    this.states.clear();
    this.hierarchy.destroy();
    this.ordinary.destroy();
    this.product.destroy();
    this.destroyed = true;
  }

  private releaseWork(work: PreparedMeshletWorkCandidate): void {
    if (work.productMode) {
      this.product.release(work);
    } else {
      this.ordinary.release(work);
    }
  }

  private dispose(state: PreparedShadowGeometry): void {
    if (!this.allocations.delete(state)) {
      return;
    }
    state.tiles.destroy();
    this.graphics.frame_instances.release(state.instances);
    state.bounds.destroy();
    this.releaseWork(state.work);
    this.hierarchy.release(state.hierarchy);
  }
}
