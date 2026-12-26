import { VSM_PAGE_SIZE, VSM_BORDER, VSM_VIRTUAL_PAGES_PER_AXIS } from "./vsm/VsmCapabilities.js";
import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import {
  GEOMETRY_PAGE_DEMAND_MAX_PRIORITY,
  GEOMETRY_PAGE_DEMAND_FLAG_SHADOW
} from "../gpu/GeometryPageDemandAbiV1.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { PackedVisibilityPrepareJob } from "./passes/PackedVisibilityPass.js";
import type { VsmDirectionalFrameConstants } from "./vsm/VsmReceiverDemandPass.js";
import { ShadowMeshletBounds } from "./ShadowMeshletBounds.js";
import { ViewGeometryExecution } from "./ViewGeometryExecution.js";
import { ShadowDirtyDomain } from "./vsm/ShadowDirtyDomain.js";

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
  readonly main: ViewGeometryExecution;
  readonly execution: ViewGeometryExecution;
  readonly bounds: ShadowMeshletBounds;
  readonly dirty: ShadowDirtyDomain;
}

/** Light-view selection shares the resident product and bounded execution ABI.
 * Each batch is consumed by VSM before its refs are reused. No main-view cut,
 * old work record or independent geometry residency owner is retained. */
export class ShadowGeometryWork {
  private readonly states = new Map<GPUBuffer, PreparedShadowGeometry>();
  private readonly allocations = new Set<PreparedShadowGeometry>();
  private generation = 0;
  constructor(private readonly graphics: GraphicsContext) {}

  async preparePipelines(runtime: Readonly<{ product: boolean; hierarchyMaxDepth: number; banks?: number }>): Promise<void> {
    await Promise.all([
      ViewGeometryExecution.preparePipelines(this.graphics, runtime.banks, {
        includeDeepFallback: runtime.hierarchyMaxDepth > 12
      }),
      ShadowMeshletBounds.preparePipelines(this.graphics.device),
      ShadowDirtyDomain.prepare(this.graphics.device)
    ]);
  }

  prepare(
    job: PackedVisibilityPrepareJob,
    main: ViewGeometryExecution,
    camera: GPUBuffer,
    command: GPUCommandContext
  ): PreparedShadowGeometry | null {
    if (!job.shadowFrame) {
      this.release(job.runtime, command);
      return null;
    }
    shadowGeometryView(job.shadowFrame);
    const existing = this.states.get(camera);
    if (existing?.main === main) return existing;
    const execution = new ViewGeometryExecution(
      this.graphics,
      job.runtime,
      job.scene,
      camera,
      job.frameGeometryBudget?.maxBytes,
      false,
      existing?.execution,
      "opaque",
      main.instances,
      undefined,
      undefined,
      main.globalWindOwner
    );
    let bounds: ShadowMeshletBounds;
    try {
      bounds = new ShadowMeshletBounds(
        this.graphics.device,
        execution,
        this.graphics.resource_accounting,
        existing?.bounds
      );
    } catch (error) {
      execution.destroy();
      throw error;
    }
    let dirty: ShadowDirtyDomain;
    try {
      dirty = new ShadowDirtyDomain(this.graphics.device, this.graphics.resource_accounting);
    } catch (error) {
      bounds.destroy();
      execution.destroy();
      throw error;
    }
    const next = Object.freeze({ main, execution, bounds, dirty });
    this.states.set(camera, next);
    this.allocations.add(next);
    if (existing) command.destroyAfterGpuDone({ destroy: () => this.dispose(existing) });
    return next;
  }

  encode(
    job: PackedVisibilityPrepareJob,
    prepared: PreparedShadowGeometry,
    command: GPUCommandContext,
    allocation: GPUBuffer
  ): void {
    if (!job.shadowFrame || this.generation >= 0xfffffffe)
      throw new Error("Invalid light-view geometry lifetime");
    const sharedGeneration = prepared.main.currentGeneration;
    const generation =
      sharedGeneration >= 1 && sharedGeneration < 0xffffffff ? sharedGeneration : ++this.generation;
    const frame = job.shadowFrame;
    prepared.dirty.encode(command, frame, allocation, job.shadowWpo);
    // LOD error is measured per selected VSM page (hierarchyShadowLodWgsl,
    // keyed by the shadow-domain flag); the view's orthographic size is unused.
    const view = shadowGeometryView(frame);
    prepared.execution.begin(command, {
      hierarchyView: view,
      shadowTiles: prepared.dirty.buffer,
      viewportWidth: 1,
      sse: frame.settings?.shadowLodErrorTexels ?? 1,
      generation,
      feedbackFrame: job.demandFrameIndex ?? generation,
      previousHzb: null,
      minInstancePixels:
        job.minInstancePixels !== undefined && job.minInstancePixels > 0
          ? Math.max(0.5, job.minInstancePixels * 0.5)
          : 0.25,
      requiredFlags: GPU_INSTANCE_FLAGS.CastsShadow,
      excludedFlags: GPU_INSTANCE_FLAGS.Transparent,
      demandFlags: GEOMETRY_PAGE_DEMAND_MAX_PRIORITY | GEOMETRY_PAGE_DEMAND_FLAG_SHADOW
    });
  }

  release(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    for (const [camera, state] of this.states) {
      if (state.execution.runtime.instanceHandle !== runtime.instanceHandle) continue;
      this.states.delete(camera);
      command.destroyAfterGpuDone({ destroy: () => this.dispose(state) });
    }
  }
  releaseView(camera: GPUBuffer, fence: Promise<void>): void {
    const state = this.states.get(camera);
    if (!state) return;
    this.states.delete(camera);
    void fence.then(
      () => this.dispose(state),
      () => this.dispose(state)
    );
  }
  private dispose(state: PreparedShadowGeometry): void {
    if (!this.allocations.delete(state)) return;
    state.bounds.destroy();
    state.dirty.destroy();
    state.execution.destroy();
  }
  destroy(): void {
    for (const state of this.allocations) this.dispose(state);
    this.states.clear();
  }
}
