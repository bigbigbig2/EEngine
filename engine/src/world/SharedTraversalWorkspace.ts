/**
 * Single Serially-Reused Traversal Workspace (Stage 2 / S1 — Geometry Contract).
 *
 * Exploits WebGPU's single logical GPUQueue: Main View, 4 Sun CSM views, and
 * Local Shadow views execute strictly serially, so ONE growable traversal
 * workspace replaces 5 redundant `ViewGeometryExecution` instances (saving
 * 140-264 MiB), eliminates unconditional 16 MiB Spec-B `#swSurviving` allocation
 * when SW raster is inactive, and avoids full teardown on productEpoch bumps.
 */

import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import { assertCore8StorageBudget } from "./Core8WorldAbi.js";

export type TraversalViewKind = "main" | "sun-csm" | "local-shadow" | "custom";

export interface SharedTraversalWorkspaceOptions {
  /** Initial visible cluster slot capacity (grows monotonically without tearing down views). */
  readonly initialClusterCapacity?: number;
  /** Maximum distinct views served sequentially within one frame (uniform ring slots). */
  readonly maxViewsPerFrame?: number;
  /** Enable on-demand SW micro-triangle surviving queue (default false: 0 MiB allocated). */
  readonly enableSwMicroTriQueue?: boolean;
  /** Initial SW surviving triangle capacity when `enableSwMicroTriQueue === true`. */
  readonly swSurvivingCapacity?: number;
}

export interface TraversalViewUniformInput {
  readonly viewProj: ArrayLike<number>;
  readonly cameraPosition: readonly [number, number, number];
  readonly sseScale: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly instanceCount: number;
  readonly viewKind: TraversalViewKind;
  readonly frustumPlanes: readonly (readonly [number, number, number, number])[];
}

export interface AcquiredTraversalSlot {
  readonly viewIndex: number;
  readonly viewKind: TraversalViewKind;
  readonly viewUniformBuffer: GPUBuffer;
  readonly viewUniformByteOffset: number;
  readonly visibleClusterBuffer: GPUBuffer;
  readonly queuePingBuffer: GPUBuffer;
  readonly queuePongBuffer: GPUBuffer;
  readonly indirectDispatchBuffer: GPUBuffer;
  readonly swSurvivingBuffer: GPUBuffer | null;
  readonly clusterCapacity: number;
  readonly storageBufferCount: number;
}

export interface SharedTraversalWorkspaceEvidence {
  readonly clusterCapacity: number;
  readonly maxViewsPerFrame: number;
  readonly viewsAcquiredThisFrame: number;
  readonly swQueueAllocated: boolean;
  readonly allocatedBytes: number;
  readonly growCount: number;
}

const VIEW_UNIFORM_STRIDE_BYTES = 256; // WebGPU minUniformBufferOffsetAlignment = 256
const CLUSTER_REF_BYTES = 16;
const QUEUE_ENTRY_BYTES = 16;
const INDIRECT_DISPATCH_BYTES = 64; // 4 x draw/dispatch indirect triplets
const SW_SURVIVING_TRI_BYTES = 32;
const DEFAULT_CLUSTER_CAPACITY = 65536;
const DEFAULT_MAX_VIEWS_PER_FRAME = 16;

export class SharedTraversalWorkspace {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;
  private readonly maxViewsPerFrame: number;
  private readonly viewUniformStaging: ArrayBuffer;

  private clusterCapacity: number;
  private viewUniformBuffer: GPUBuffer;
  private visibleClusterBuffer: GPUBuffer;
  private queuePingBuffer: GPUBuffer;
  private queuePongBuffer: GPUBuffer;
  private indirectDispatchBuffer: GPUBuffer;
  private swSurvivingBuffer: GPUBuffer | null = null;
  private swSurvivingCapacity = 0;

  private nextViewSlot = 0;
  private growCount = 0;
  private destroyed = false;

  constructor(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    options: Readonly<SharedTraversalWorkspaceOptions> = {}
  ) {
    this.device = device;
    this.accounting = accounting;
    this.clusterCapacity = Math.max(1024, options.initialClusterCapacity ?? DEFAULT_CLUSTER_CAPACITY);
    this.maxViewsPerFrame = Math.max(1, options.maxViewsPerFrame ?? DEFAULT_MAX_VIEWS_PER_FRAME);
    this.viewUniformStaging = new ArrayBuffer(VIEW_UNIFORM_STRIDE_BYTES);

    this.viewUniformBuffer = this.createBuffer(
      "SharedTraversalWorkspace/view-uniforms",
      this.maxViewsPerFrame * VIEW_UNIFORM_STRIDE_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this.visibleClusterBuffer = this.createBuffer(
      "SharedTraversalWorkspace/visible-clusters",
      16 + this.clusterCapacity * CLUSTER_REF_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.queuePingBuffer = this.createBuffer(
      "SharedTraversalWorkspace/queue-ping",
      16 + this.clusterCapacity * QUEUE_ENTRY_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.queuePongBuffer = this.createBuffer(
      "SharedTraversalWorkspace/queue-pong",
      16 + this.clusterCapacity * QUEUE_ENTRY_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.indirectDispatchBuffer = this.createBuffer(
      "SharedTraversalWorkspace/indirect-args",
      INDIRECT_DISPATCH_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );

    if (options.enableSwMicroTriQueue === true) {
      this.ensureSwMicroTriQueue(options.swSurvivingCapacity ?? 131072);
    }
  }

  private createBuffer(label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const aligned = Math.max(16, (size + 15) & ~15);
    const buffer = this.device.createBuffer({ label, size: aligned, usage });
    this.accounting?.trackBuffer(buffer, "SharedTraversalWorkspace", "work-cache");
    return buffer;
  }

  private destroyBuffer(buffer: GPUBuffer): void {
    this.accounting?.destroyedPhysical(buffer);
    buffer.destroy();
  }

  /** Reset sequential view slot cursor at the beginning of each frame (zero allocation). */
  beginFrame(): void {
    this.nextViewSlot = 0;
  }

  /** Grow high-water cluster capacity cleanly without tearing down view state. */
  ensureClusterCapacity(requiredClusters: number): void {
    if (this.destroyed) {
      throw new Error("SharedTraversalWorkspace has been destroyed");
    }
    if (requiredClusters <= this.clusterCapacity) {
      return;
    }
    let nextCap = this.clusterCapacity;
    while (nextCap < requiredClusters) {
      nextCap <<= 1;
    }
    this.destroyBuffer(this.visibleClusterBuffer);
    this.destroyBuffer(this.queuePingBuffer);
    this.destroyBuffer(this.queuePongBuffer);
    this.clusterCapacity = nextCap;
    this.visibleClusterBuffer = this.createBuffer(
      "SharedTraversalWorkspace/visible-clusters",
      16 + nextCap * CLUSTER_REF_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.queuePingBuffer = this.createBuffer(
      "SharedTraversalWorkspace/queue-ping",
      16 + nextCap * QUEUE_ENTRY_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.queuePongBuffer = this.createBuffer(
      "SharedTraversalWorkspace/queue-pong",
      16 + nextCap * QUEUE_ENTRY_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.growCount++;
  }

  /** Allocate SW micro-tri surviving queue strictly on demand (0 bytes when unused). */
  ensureSwMicroTriQueue(capacity: number): GPUBuffer {
    if (this.destroyed) {
      throw new Error("SharedTraversalWorkspace has been destroyed");
    }
    const target = Math.max(4096, capacity);
    if (this.swSurvivingBuffer !== null && this.swSurvivingCapacity >= target) {
      return this.swSurvivingBuffer;
    }
    if (this.swSurvivingBuffer !== null) {
      this.destroyBuffer(this.swSurvivingBuffer);
    }
    this.swSurvivingCapacity = target;
    this.swSurvivingBuffer = this.createBuffer(
      "SharedTraversalWorkspace/sw-surviving",
      16 + target * SW_SURVIVING_TRI_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    return this.swSurvivingBuffer;
  }

  /**
   * Acquire the single shared workspace for the next serial view in the frame
   * (Main View, Sun CSM cascade, or Local Shadow tile).
   */
  acquireForView(encoder: GPUCommandEncoder, input: TraversalViewUniformInput): AcquiredTraversalSlot {
    if (this.destroyed) {
      throw new Error("SharedTraversalWorkspace has been destroyed");
    }
    if (this.nextViewSlot >= this.maxViewsPerFrame) {
      throw new RangeError(
        `SharedTraversalWorkspace exceeded maxViewsPerFrame (${this.maxViewsPerFrame})`
      );
    }
    const viewIndex = this.nextViewSlot++;
    const viewUniformByteOffset = viewIndex * VIEW_UNIFORM_STRIDE_BYTES;

    const view = new DataView(this.viewUniformStaging);
    for (let i = 0; i < 16; i++) {
      view.setFloat32(i * 4, input.viewProj[i] ?? 0, true);
    }
    view.setFloat32(64, input.cameraPosition[0], true);
    view.setFloat32(68, input.cameraPosition[1], true);
    view.setFloat32(72, input.cameraPosition[2], true);
    view.setFloat32(76, input.sseScale, true);
    view.setUint32(80, input.viewportWidth >>> 0, true);
    view.setUint32(84, input.viewportHeight >>> 0, true);
    view.setUint32(88, input.instanceCount >>> 0, true);
    view.setUint32(92, viewIndex >>> 0, true);
    for (let p = 0; p < 6; p++) {
      const plane = input.frustumPlanes[p] ?? [0, 0, 0, 1];
      const base = 96 + p * 16;
      view.setFloat32(base + 0, plane[0], true);
      view.setFloat32(base + 4, plane[1], true);
      view.setFloat32(base + 8, plane[2], true);
      view.setFloat32(base + 12, plane[3], true);
    }
    this.device.queue.writeBuffer(
      this.viewUniformBuffer,
      viewUniformByteOffset,
      this.viewUniformStaging,
      0,
      VIEW_UNIFORM_STRIDE_BYTES
    );

    // Reset queue headers & indirect counts via zero-overhead GPU clearBuffer before serial reuse.
    encoder.clearBuffer(this.visibleClusterBuffer, 0, 16);
    encoder.clearBuffer(this.queuePingBuffer, 0, 16);
    encoder.clearBuffer(this.queuePongBuffer, 0, 16);
    encoder.clearBuffer(this.indirectDispatchBuffer, 0, INDIRECT_DISPATCH_BYTES);
    if (this.swSurvivingBuffer !== null) {
      encoder.clearBuffer(this.swSurvivingBuffer, 0, 16);
    }

    const storageBufferCount = this.swSurvivingBuffer !== null ? 5 : 4;
    assertCore8StorageBudget("SharedTraversalWorkspace", storageBufferCount);

    return Object.freeze({
      viewIndex,
      viewKind: input.viewKind,
      viewUniformBuffer: this.viewUniformBuffer,
      viewUniformByteOffset,
      visibleClusterBuffer: this.visibleClusterBuffer,
      queuePingBuffer: this.queuePingBuffer,
      queuePongBuffer: this.queuePongBuffer,
      indirectDispatchBuffer: this.indirectDispatchBuffer,
      swSurvivingBuffer: this.swSurvivingBuffer,
      clusterCapacity: this.clusterCapacity,
      storageBufferCount
    });
  }

  evidence(): SharedTraversalWorkspaceEvidence {
    const allocatedBytes =
      this.viewUniformBuffer.size +
      this.visibleClusterBuffer.size +
      this.queuePingBuffer.size +
      this.queuePongBuffer.size +
      this.indirectDispatchBuffer.size +
      (this.swSurvivingBuffer?.size ?? 0);
    return Object.freeze({
      clusterCapacity: this.clusterCapacity,
      maxViewsPerFrame: this.maxViewsPerFrame,
      viewsAcquiredThisFrame: this.nextViewSlot,
      swQueueAllocated: this.swSurvivingBuffer !== null,
      allocatedBytes,
      growCount: this.growCount
    });
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.destroyBuffer(this.viewUniformBuffer);
    this.destroyBuffer(this.visibleClusterBuffer);
    this.destroyBuffer(this.queuePingBuffer);
    this.destroyBuffer(this.queuePongBuffer);
    this.destroyBuffer(this.indirectDispatchBuffer);
    if (this.swSurvivingBuffer !== null) {
      this.destroyBuffer(this.swSurvivingBuffer);
      this.swSurvivingBuffer = null;
    }
  }
}
