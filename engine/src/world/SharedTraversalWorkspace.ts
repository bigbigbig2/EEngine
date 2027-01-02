/**
 * Single Serially-Reused GPU Traversal Workspace & Buffer Pool (Stage 2 / S1+S2 — Geometry Contract).
 *
 * Exploits WebGPU's single logical GPUQueue:
 *   - All non-raster visibility traversals (4 Sun/Local Shadow `ViewGeometryExecution`s +
 *     `PrecipitationOcclusionPass`) execute strictly serially and share ONE physical
 *     `"serial-nonraster"` buffer pool (`refs`, `seeds`, `visibleGroups`, `visibleSlots`,
 *     `impostorSlots`, `visibleBitmap`, `demandActive`, `demandMask`, `dispatchArguments`),
 *     eliminating 4-5x redundant 140-264 MiB geometry traversal allocations.
 *   - Per-camera `"main-opaque"` pools persist across `productEpoch` streaming bumps so
 *     `PackedVisibilityPass` never double-allocates 66+ MiB during residency transitions.
 *   - SW micro-triangle surviving queue (`#swSurviving`) stays strictly 0 B when unused.
 */

import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../gpu/ResourceAccounting.js";
import { assertCore8StorageBudget } from "./Core8WorldAbi.js";

export type TraversalViewKind = "main" | "sun-csm" | "local-shadow" | "precipitation" | "custom";

export interface SharedTraversalWorkspaceOptions {
  /** Initial fallback cluster capacity when used standalone. */
  readonly initialClusterCapacity?: number;
  /** Maximum distinct views served sequentially within one frame (uniform ring slots). */
  readonly maxViewsPerFrame?: number;
  /** Enable on-demand SW micro-triangle surviving queue (default false: 0 MiB allocated). */
  readonly enableSwMicroTriQueue?: boolean;
  /** Initial SW surviving triangle capacity when `enableSwMicroTriQueue === true`. */
  readonly swSurvivingCapacity?: number;
}

export interface SharedTraversalWorkspaceEvidence {
  readonly pooledDomainCount: number;
  readonly pooledBufferCount: number;
  readonly serialPoolReuseCount: number;
  readonly viewsAcquiredThisFrame: number;
  readonly swQueueAllocated: boolean;
  readonly allocatedBytes: number;
  readonly growCount: number;
}

interface PooledBufferEntry {
  buffer: GPUBuffer;
  usage: GPUBufferUsageFlags;
  handle: ResourceHandle | null;
  label: string;
}

export class SharedTraversalWorkspace {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;
  private readonly pools = new Map<string, PooledBufferEntry>();
  private readonly cameraDomainIds = new WeakMap<GPUBuffer, number>();
  private nextCameraDomainId = 1;

  private swSurvivingBuffer: GPUBuffer | null = null;
  private swSurvivingHandle: ResourceHandle | null = null;
  private swSurvivingCapacity = 0;

  private serialPoolReuseCount = 0;
  private viewsAcquiredThisFrame = 0;
  private growCount = 0;
  private destroyed = false;

  constructor(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    options: Readonly<SharedTraversalWorkspaceOptions> = {}
  ) {
    this.device = device;
    this.accounting = accounting;
    assertCore8StorageBudget("SharedTraversalWorkspace", 5);

    if (options.enableSwMicroTriQueue === true) {
      this.ensureSwMicroTriQueue(options.swSurvivingCapacity ?? 131072);
    }
  }

  /** Stable per-camera domain key so `productEpoch` rebuilds reuse the same physical buffers. */
  mainDomainForCamera(cameraBuffer: GPUBuffer): string {
    let id = this.cameraDomainIds.get(cameraBuffer);
    if (id === undefined) {
      id = this.nextCameraDomainId++;
      this.cameraDomainIds.set(cameraBuffer, id);
    }
    return `main-opaque:${id}`;
  }

  /** Reset frame-local telemetry counters (zero GPU allocation). */
  beginFrame(): void {
    this.viewsAcquiredThisFrame = 0;
  }

  /** Record a serial view acquisition on this shared workspace. */
  noteViewAcquired(): void {
    this.viewsAcquiredThisFrame++;
  }

  /**
   * Acquire or monotonically grow a shared pooled GPU buffer for `(domain, slot)`.
   * All `raster === false` views (4x UnifiedShadowSystem + Precipitation) pass
   * `domain = "serial-nonraster"` and physically reuse the exact same GPU buffers.
   */
  acquirePooledBuffer(
    domain: string,
    slot: string,
    minBytes: number,
    usage: GPUBufferUsageFlags,
    label: string,
    retireCommand?: GPUCommandContext
  ): GPUBuffer {
    if (this.destroyed) {
      throw new Error("SharedTraversalWorkspace has been destroyed");
    }
    const limits = this.device.limits;
    const alignedBytes = Math.max(16, Math.ceil(minBytes / 4) * 4);
    if (
      !Number.isSafeInteger(alignedBytes) ||
      alignedBytes > Number(limits.maxBufferSize) ||
      ((usage & GPUBufferUsage.STORAGE) !== 0 && alignedBytes > Number(limits.maxStorageBufferBindingSize))
    ) {
      throw new RangeError(`SharedTraversalWorkspace/${domain}/${slot} (${alignedBytes} B) exceeds device limits`);
    }

    const key = `${domain}/${slot}`;
    const existing = this.pools.get(key);
    if (existing !== undefined && existing.buffer.size >= alignedBytes && (existing.usage & usage) === usage) {
      this.serialPoolReuseCount++;
      return existing.buffer;
    }

    const mergedUsage = existing !== undefined ? existing.usage | usage : usage;
    const nextSize = existing !== undefined ? Math.max(alignedBytes, existing.buffer.size) : alignedBytes;
    const buffer = this.device.createBuffer({
      label: `SharedTraversal/${key} (${label})`,
      size: nextSize,
      usage: mergedUsage
    });
    const handle =
      this.accounting?.created(
        {
          kind: "buffer",
          category: "work-cache",
          owner: "SharedTraversalWorkspace",
          bytes: buffer.size,
          label: `SharedTraversal/${key}`
        },
        buffer
      ) ?? null;

    if (existing !== undefined) {
      this.growCount++;
      const oldBuffer = existing.buffer;
      const oldHandle = existing.handle;
      const releaseOld = (): void => {
        oldBuffer.destroy();
        if (oldHandle !== null) {
          this.accounting?.destroyed(oldHandle);
        }
      };
      if (retireCommand !== undefined) {
        retireCommand.destroyAfterGpuDone({ destroy: releaseOld });
      } else {
        void this.device.queue.onSubmittedWorkDone().then(releaseOld, releaseOld);
      }
    }

    this.pools.set(key, {
      buffer,
      usage: mergedUsage,
      handle,
      label
    });
    return buffer;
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
      const oldBuf = this.swSurvivingBuffer;
      const oldHandle = this.swSurvivingHandle;
      oldBuf.destroy();
      if (oldHandle !== null) {
        this.accounting?.destroyed(oldHandle);
      }
    }
    const bytes = 16 + target * 32;
    this.swSurvivingCapacity = target;
    this.swSurvivingBuffer = this.device.createBuffer({
      label: "SharedTraversal/sw-surviving",
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.swSurvivingHandle =
      this.accounting?.created(
        {
          kind: "buffer",
          category: "work-cache",
          owner: "SharedTraversalWorkspace",
          bytes: this.swSurvivingBuffer.size,
          label: "SharedTraversal/sw-surviving"
        },
        this.swSurvivingBuffer
      ) ?? null;
    return this.swSurvivingBuffer;
  }

  evidence(): SharedTraversalWorkspaceEvidence {
    const domains = new Set<string>();
    let allocatedBytes = this.swSurvivingBuffer?.size ?? 0;
    for (const [key, entry] of this.pools) {
      const slash = key.indexOf("/");
      domains.add(slash >= 0 ? key.slice(0, slash) : key);
      allocatedBytes += entry.buffer.size;
    }
    return Object.freeze({
      pooledDomainCount: domains.size,
      pooledBufferCount: this.pools.size,
      serialPoolReuseCount: this.serialPoolReuseCount,
      viewsAcquiredThisFrame: this.viewsAcquiredThisFrame,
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
    for (const entry of this.pools.values()) {
      entry.buffer.destroy();
      if (entry.handle !== null) {
        this.accounting?.destroyed(entry.handle);
      }
    }
    this.pools.clear();
    if (this.swSurvivingBuffer !== null) {
      this.swSurvivingBuffer.destroy();
      if (this.swSurvivingHandle !== null) {
        this.accounting?.destroyed(this.swSurvivingHandle);
      }
      this.swSurvivingBuffer = null;
      this.swSurvivingHandle = null;
    }
  }
}
