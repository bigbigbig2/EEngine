import type { ResourceAccounting } from "./ResourceAccounting.js";

const MIB = 1024 * 1024;

export const DEFAULT_VRAM_SOFT_WATERMARK_RATIO = 0.8375;
export const DEFAULT_VRAM_RELEASE_HYSTERESIS = 0.9;
export const DEFAULT_TRANSIENT_OVERLAP_NORMAL_BYTES = 256 * MIB;
export const DEFAULT_TRANSIENT_OVERLAP_PRESSURE_BYTES = 128 * MIB;

export interface GpuVramGovernorOptions {
  readonly budgetBytes?: number;
  readonly softWatermarkBytes?: number;
  readonly releaseHysteresis?: number;
  readonly normalTransientOverlapBytes?: number;
  readonly pressureTransientOverlapBytes?: number;
}

export interface GpuVramGovernorTargets {
  readonly textureAllocator?: {
    trimTo(targetCachedBytes: number): number;
  };
  readonly bufferAllocator?: {
    trimTo(targetCachedBytes: number): number;
  };
  readonly virtualTextures?: {
    setMemoryPressure(high: boolean): void;
  };
  readonly frameCoordinator?: {
    setTransientOverlapBudget(bytes: number): void;
  };
  /** 回调用于按需回收冷几何页，返回本帧进入 retiring 的页数。 */
  readonly evictColdGeometryPages?: (maxBytes: number, frameIndex: number) => number;
}

export interface GpuVramHeadroomSnapshot {
  readonly budgetBytes: number | null;
  readonly softWatermarkBytes: number | null;
  readonly currentBytes: number;
  readonly liveCommittedBytes: number;
  readonly retiredBytes: number;
  readonly reclaimableBytes: number;
  readonly pendingTransportBytes: number;
  readonly availableBytes: number;
  readonly recoverableCeilingBytes: number;
  readonly recoverableAfterEventsBytes: number;
  readonly hasRecoveryEvent: boolean;
  readonly normalTransientOverlapBytes: number;
  readonly underPressure: boolean;
}

export interface GpuVramGroupReservation {
  readonly ownerKeys: readonly string[];
  readonly reservedBytes: number;
  readonly remainingBytes: number;
  remainingFor(ownerKey: string): number;
  commitSync(ownerKey: string, committedBytes?: number): number;
  claim<T>(ownerKey: string, bytes: number, create: () => Promise<T>): Promise<T>;
  refund(ownerKey: string): number;
  releaseAll(): number;
}

export interface GpuVramGovernorEvidence {
  readonly schemaVersion: 1;
  readonly budgetBytes: number | null;
  readonly softWatermarkBytes: number | null;
  readonly releaseWatermarkBytes: number | null;
  readonly activePressure: boolean;
  readonly currentBytes: number;
  readonly peakBytes: number;
  readonly pressureActivations: number;
  readonly reclaimedTextureBytes: number;
  readonly reclaimedBufferBytes: number;
  readonly retiredVgPages: number;
  readonly lastActionFrame: number;
  readonly lastTickActions: readonly string[];
}

export class GpuVramGovernor {
  readonly budgetBytes: number | null;
  readonly softWatermarkBytes: number | null;
  readonly releaseWatermarkBytes: number | null;
  readonly normalTransientOverlapBytes: number;
  readonly pressureTransientOverlapBytes: number;

  private activePressure = false;
  private pendingTransportBytes = 0;
  private pressureActivations = 0;
  private reclaimedTextureBytes = 0;
  private reclaimedBufferBytes = 0;
  private retiredVgPages = 0;
  private lastActionFrame = -1;
  private lastTickActions: readonly string[] = Object.freeze([]);
  private budgetRecoveryPromise: Promise<void> | null = null;
  private resolveBudgetRecovery: (() => void) | null = null;

  constructor(
    private readonly accounting: ResourceAccounting,
    options: GpuVramGovernorOptions = {}
  ) {
    const resolved = resolveVramGovernorOptions(options);
    this.budgetBytes = resolved.budgetBytes;
    this.softWatermarkBytes = resolved.softWatermarkBytes;
    this.releaseWatermarkBytes = resolved.releaseWatermarkBytes;
    this.normalTransientOverlapBytes = resolved.normalTransientOverlapBytes;
    this.pressureTransientOverlapBytes = resolved.pressureTransientOverlapBytes;
    this.accounting.onRetiredDestroyed(() => {
      this.notifyBudgetRecovery();
    });
  }

  get underPressure(): boolean {
    return this.activePressure;
  }

  /** Retiring bytes are already included in totalBytes. Without a device
   * ceiling, bound new work by the existing transient overlap policy, less
   * in-flight retirements. This is a growth window, not a VRAM estimate. */
  get transportAvailableBytes(): number {
    const window = this.activePressure ? this.pressureTransientOverlapBytes : this.normalTransientOverlapBytes;
    const headroom = this.softWatermarkBytes === null
      ? window - this.accounting.currentRetiredBytes
      : this.softWatermarkBytes - this.accounting.totalBytes;
    return Math.max(0, headroom - this.pendingTransportBytes);
  }

  get transportReservedBytes(): number {
    return this.pendingTransportBytes;
  }

  get currentRetiredBytes(): number {
    return this.accounting.currentRetiredBytes;
  }

  /**
   * Maximum prospective transport allocation window once active retirements,
   * in-flight async reservations, and temporary pressure settle.
   */
  get transportRecoverableCeilingBytes(): number {
    if (this.softWatermarkBytes === null) {
      return this.normalTransientOverlapBytes;
    }
    return this.softWatermarkBytes;
  }

  transportHeadroomSnapshot(): GpuVramHeadroomSnapshot {
    const currentBytes = this.accounting.totalBytes;
    const liveCommittedBytes = this.accounting.liveBytes;
    const retiredBytes = this.accounting.currentRetiredBytes;
    const reclaimableBytes = this.accounting.reusableCacheBytes;
    const pendingTransportBytes = this.pendingTransportBytes;
    const availableBytes = this.transportAvailableBytes;
    const hasRecoveryEvent =
      retiredBytes > 0 ||
      pendingTransportBytes > 0 ||
      (this.activePressure && reclaimableBytes > 0);
    const recoverableAfterEventsBytes =
      this.softWatermarkBytes === null
        ? hasRecoveryEvent
          ? this.normalTransientOverlapBytes
          : availableBytes
        : Math.max(
            0,
            this.softWatermarkBytes -
              Math.max(0, liveCommittedBytes - (this.activePressure ? reclaimableBytes : 0))
          );

    return Object.freeze({
      budgetBytes: this.budgetBytes,
      softWatermarkBytes: this.softWatermarkBytes,
      currentBytes,
      liveCommittedBytes,
      retiredBytes,
      reclaimableBytes,
      pendingTransportBytes,
      availableBytes,
      recoverableCeilingBytes: this.transportRecoverableCeilingBytes,
      recoverableAfterEventsBytes,
      hasRecoveryEvent,
      normalTransientOverlapBytes: this.normalTransientOverlapBytes,
      underPressure: this.activePressure
    });
  }

  /** Signal any pending budget waiters that headroom changed via fence
   * retirement, reservation release, or cache reclaim. */
  notifyBudgetRecovery(): void {
    const resolve = this.resolveBudgetRecovery;
    if (resolve === null) {
      return;
    }
    this.budgetRecoveryPromise = null;
    this.resolveBudgetRecovery = null;
    resolve();
  }

  /** Returns a wakeup promise only when a concrete asynchronous budget
   * recovery source currently exists; otherwise returns null so callers
   * never deadlock waiting for an event that cannot happen. */
  waitForBudgetRecovery(): Promise<void> | null {
    const hasConcreteEvent =
      this.accounting.currentRetiredBytes > 0 ||
      this.pendingTransportBytes > 0 ||
      (this.activePressure && this.accounting.reusableCacheBytes > 0);
    if (!hasConcreteEvent) {
      return null;
    }
    if (this.budgetRecoveryPromise === null) {
      this.budgetRecoveryPromise = new Promise<void>((resolve) => {
        this.resolveBudgetRecovery = resolve;
      });
    }
    return this.budgetRecoveryPromise;
  }

  /** Atomically reserves a multi-owner prospective slice in pendingTransportBytes
   * so concurrent or sequenced owners transfer ownership synchronously (commitSync)
   * or asynchronously (claim) without double-counting or leaking on failure. */
  reserveTransportGroup(slices: ReadonlyMap<string, number>): GpuVramGroupReservation {
    let total = 0;
    const remaining = new Map<string, number>();
    for (const [ownerKey, bytes] of slices.entries()) {
      if (!ownerKey || !Number.isSafeInteger(bytes) || bytes < 0) {
        throw new RangeError(`Invalid group reservation slice for '${ownerKey || "<empty>"}'`);
      }
      if (bytes > 0) {
        remaining.set(ownerKey, bytes);
        total += bytes;
      }
    }
    if (total > this.transportAvailableBytes) {
      throw new RangeError("Transport group reservation exceeds available allocation window");
    }
    this.pendingTransportBytes += total;
    const ownerKeys = Object.freeze([...remaining.keys()]);
    let remainingTotal = total;

    const subtractPending = (bytes: number): void => {
      if (bytes <= 0) {
        return;
      }
      this.pendingTransportBytes -= bytes;
      this.notifyBudgetRecovery();
    };

    const takeFromSlice = (ownerKey: string, requested: number): number => {
      if (!Number.isSafeInteger(requested) || requested < 0) {
        throw new RangeError(`Invalid slice transfer for '${ownerKey}'`);
      }
      const held = remaining.get(ownerKey) ?? 0;
      const taken = Math.min(held, requested);
      if (taken > 0) {
        const next = held - taken;
        if (next === 0) {
          remaining.delete(ownerKey);
        } else {
          remaining.set(ownerKey, next);
        }
        remainingTotal -= taken;
      }
      return taken;
    };

    return {
      ownerKeys,
      reservedBytes: total,
      get remainingBytes(): number {
        return remainingTotal;
      },
      remainingFor(ownerKey: string): number {
        return remaining.get(ownerKey) ?? 0;
      },
      commitSync(ownerKey: string, committedBytes?: number): number {
        const held = remaining.get(ownerKey) ?? 0;
        const target = committedBytes === undefined ? held : committedBytes;
        const taken = takeFromSlice(ownerKey, target);
        subtractPending(taken);
        return taken;
      },
      claim: async <T>(ownerKey: string, bytes: number, create: () => Promise<T>): Promise<T> => {
        if (!Number.isSafeInteger(bytes) || bytes < 0) {
          throw new RangeError("Transport owner claim must be a non-negative safe integer");
        }
        const fromSlice = takeFromSlice(ownerKey, bytes);
        const extra = bytes - fromSlice;
        if (extra > this.transportAvailableBytes) {
          // Restore un-transferred slice before throwing.
          if (fromSlice > 0) {
            remaining.set(ownerKey, (remaining.get(ownerKey) ?? 0) + fromSlice);
            remainingTotal += fromSlice;
          }
          throw new RangeError("Transport owner claim exceeds available allocation window");
        }
        if (extra > 0) {
          this.pendingTransportBytes += extra;
        }
        try {
          return await create();
        } finally {
          subtractPending(bytes);
        }
      },
      refund(ownerKey: string): number {
        const held = remaining.get(ownerKey) ?? 0;
        const taken = takeFromSlice(ownerKey, held);
        subtractPending(taken);
        return taken;
      },
      releaseAll(): number {
        const released = remainingTotal;
        remaining.clear();
        remainingTotal = 0;
        subtractPending(released);
        return released;
      }
    };
  }

  /** Constructors allocate after asynchronous PSO creation. Hold the quote
   * across that gap, including superseded jobs, until ownership transfers to
   * ResourceAccounting or creation fails. */
  async createTransportOwner<T>(bytes: number, create: () => Promise<T>): Promise<T> {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.transportAvailableBytes) {
      throw new RangeError("Transport owner exceeds available allocation window");
    }
    this.pendingTransportBytes += bytes;
    try {
      return await create();
    } finally {
      this.pendingTransportBytes -= bytes;
      this.notifyBudgetRecovery();
    }
  }

  /**
   * 每帧边界执行一次。低于水位时零分配快路径退出；超水位时按 5 级优先顺序回收。
   */
  tick(frameIndex: number, targets: GpuVramGovernorTargets): boolean {
    if (this.softWatermarkBytes === null || this.releaseWatermarkBytes === null) return false;
    const currentBytes = this.accounting.totalBytes;
    if (!this.activePressure && currentBytes <= this.softWatermarkBytes) {
      if (this.lastTickActions.length > 0) {
        this.lastTickActions = Object.freeze([]);
      }
      return false;
    }

    if (this.activePressure && currentBytes <= this.releaseWatermarkBytes) {
      this.activePressure = false;
      targets.virtualTextures?.setMemoryPressure(false);
      targets.frameCoordinator?.setTransientOverlapBudget(this.normalTransientOverlapBytes);
      this.lastActionFrame = frameIndex;
      this.lastTickActions = Object.freeze(["release-pressure"]);
      this.notifyBudgetRecovery();
      return false;
    }

    const actions: string[] = [];
    if (!this.activePressure) {
      this.activePressure = true;
      this.pressureActivations++;
      actions.push("enter-pressure");
    }

    const excess = Math.max(0, currentBytes - this.releaseWatermarkBytes);

    // 1. 裁剪瞬态纹理闲置缓存
    if (targets.textureAllocator && this.accounting.totalBytes > this.releaseWatermarkBytes) {
      const targetCached = Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.25));
      const freed = targets.textureAllocator.trimTo(targetCached);
      if (freed > 0) {
        this.reclaimedTextureBytes += freed;
        actions.push(`trim-textures:${freed}`);
      }
    }

    // 2. 裁剪瞬态缓冲闲置缓存
    if (targets.bufferAllocator && this.accounting.totalBytes > this.releaseWatermarkBytes) {
      const targetCached = Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.125));
      const freed = targets.bufferAllocator.trimTo(targetCached);
      if (freed > 0) {
        this.reclaimedBufferBytes += freed;
        actions.push(`trim-buffers:${freed}`);
      }
    }

    // 3. VT 压力降载（停止推测预取并缩短 hold 窗口）
    if (targets.virtualTextures) {
      targets.virtualTextures.setMemoryPressure(true);
      actions.push("vt-pressure");
    }

    // 4. 若仍超过软水位，向虚拟几何请求逐出冷页
    if (targets.evictColdGeometryPages && this.accounting.totalBytes > this.softWatermarkBytes) {
      const remainingExcess = Math.max(
        16 * MIB,
        this.accounting.totalBytes - this.releaseWatermarkBytes
      );
      const retired = targets.evictColdGeometryPages(Math.min(remainingExcess, Math.max(excess, 64 * MIB)), frameIndex);
      if (retired > 0) {
        this.retiredVgPages += retired;
        actions.push(`retire-vg-pages:${retired}`);
      }
    }

    // 5. 收紧 FrameCoordinator 瞬态重叠预算
    if (targets.frameCoordinator) {
      targets.frameCoordinator.setTransientOverlapBudget(this.pressureTransientOverlapBytes);
      actions.push("tighten-transient-budget");
    }


    this.lastActionFrame = frameIndex;
    this.lastTickActions = Object.freeze(actions);
    if (actions.some((action) => action.startsWith("trim-"))) {
      this.notifyBudgetRecovery();
    }
    return true;
  }

  evidence(): GpuVramGovernorEvidence {
    return Object.freeze({
      schemaVersion: 1,
      budgetBytes: this.budgetBytes,
      softWatermarkBytes: this.softWatermarkBytes,
      releaseWatermarkBytes: this.releaseWatermarkBytes,
      activePressure: this.activePressure,
      currentBytes: this.accounting.totalBytes,
      peakBytes: this.accounting.peakTotalBytes,
      pressureActivations: this.pressureActivations,
      reclaimedTextureBytes: this.reclaimedTextureBytes,
      reclaimedBufferBytes: this.reclaimedBufferBytes,
      retiredVgPages: this.retiredVgPages,
      lastActionFrame: this.lastActionFrame,
      lastTickActions: this.lastTickActions
    });
  }
}

export function resolveVramGovernorOptions(options: GpuVramGovernorOptions = {}) {
  const budget = options.budgetBytes ?? null;
  const watermark = options.softWatermarkBytes ?? (budget === null ? null : Math.max(1, Math.floor(budget * DEFAULT_VRAM_SOFT_WATERMARK_RATIO)));
  for (const value of [budget, watermark]) {
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) throw new RangeError("Resource ceilings must be positive byte counts");
  }
  if (budget !== null && watermark !== null && watermark > budget) throw new RangeError("Resource watermark exceeds ceiling");
  const hysteresis = options.releaseHysteresis ?? DEFAULT_VRAM_RELEASE_HYSTERESIS;
  if (!Number.isFinite(hysteresis) || hysteresis <= 0 || hysteresis >= 1) throw new RangeError("Invalid resource release hysteresis");
  const normal = options.normalTransientOverlapBytes ?? Math.min(DEFAULT_TRANSIENT_OVERLAP_NORMAL_BYTES, budget ?? Infinity);
  const pressure = options.pressureTransientOverlapBytes ?? Math.min(normal, DEFAULT_TRANSIENT_OVERLAP_PRESSURE_BYTES);
  if (![normal, pressure].every(value => Number.isSafeInteger(value) && value >= 0) || pressure > normal || (budget !== null && normal > budget)) {
    throw new RangeError("Transient overlap exceeds resource ceiling");
  }
  return Object.freeze({ budgetBytes: budget, softWatermarkBytes: watermark,
    releaseWatermarkBytes: watermark === null ? null : Math.floor(watermark * hysteresis),
    normalTransientOverlapBytes: normal, pressureTransientOverlapBytes: pressure });
}
