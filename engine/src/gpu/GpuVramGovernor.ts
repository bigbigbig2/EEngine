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
    reclaimableCacheBytes?(targetCachedBytes?: number): number;
    inFlightCacheBytes?(targetCachedBytes?: number): number;
  };
  readonly bufferAllocator?: {
    trimTo(targetCachedBytes: number): number;
    reclaimableCacheBytes?(targetCachedBytes?: number): number;
    inFlightCacheBytes?(targetCachedBytes?: number): number;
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
  readonly inFlightCacheBytes?: number;
  readonly pendingTransportBytes: number;
  readonly rawHeadroomBytes?: number;
  readonly availableBytes: number;
  readonly recoverableCeilingBytes: number;
  readonly recoverableAfterEventsBytes: number;
  readonly hasRecoveryEvent: boolean;
  readonly normalTransientOverlapBytes: number;
  readonly underPressure: boolean;
}

export interface GpuVramSliceLease {
  readonly ownerKey: string;
  readonly bytes: number;
  readonly remainingBytes: number;
  readonly active: boolean;
  commit(committedBytes?: number): number;
  cancel(): number;
}

export interface GpuVramGroupReservation {
  readonly ownerKeys: readonly string[];
  readonly reservedBytes: number;
  readonly remainingBytes: number;
  remainingFor(ownerKey: string): number;
  commitSync(ownerKey: string, committedBytes?: number): number;
  holdSlice(ownerKey: string, requestedBytes?: number): GpuVramSliceLease;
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
  private defaultTargets: GpuVramGovernorTargets = {};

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

  attachDefaultTargets(targets: GpuVramGovernorTargets): void {
    this.defaultTargets = {
      ...this.defaultTargets,
      ...targets
    };
  }

  get underPressure(): boolean {
    return this.activePressure;
  }

  /** Actual synchronously reclaimable idle bytes in attached transient
   * allocators. Never reads accounting.reusableCacheBytes (which tracks
   * persistent pass-owned work-cache LUTs/uniforms that trimTo never frees). */
  actualReclaimableBytes(aggressive = true): number {
    const texTarget = aggressive ? 0 : Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.25));
    const bufTarget = aggressive ? 0 : Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.125));
    const texBytes = this.defaultTargets.textureAllocator?.reclaimableCacheBytes?.(texTarget) ?? 0;
    const bufBytes = this.defaultTargets.bufferAllocator?.reclaimableCacheBytes?.(bufTarget) ?? 0;
    return Math.max(0, texBytes) + Math.max(0, bufBytes);
  }

  /** Cached transient pool bytes currently guarded by an in-flight submission
   * fence; they become synchronously reclaimable once that fence resolves. */
  actualInFlightCacheBytes(aggressive = true): number {
    const texTarget = aggressive ? 0 : Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.25));
    const bufTarget = aggressive ? 0 : Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.125));
    const texBytes = this.defaultTargets.textureAllocator?.inFlightCacheBytes?.(texTarget) ?? 0;
    const bufBytes = this.defaultTargets.bufferAllocator?.inFlightCacheBytes?.(bufTarget) ?? 0;
    return Math.max(0, texBytes) + Math.max(0, bufBytes);
  }

  /** Synchronously reclaims idle cached textures/buffers and releases stale
   * pressure hysteresis when memory already settled below releaseWatermarkBytes.
   * Prevents circular waits where admission defers before Renderer can tick. */
  reclaimForAdmission(requiredBytes: number): number {
    if (
      this.activePressure &&
      this.releaseWatermarkBytes !== null &&
      this.accounting.totalBytes <= this.releaseWatermarkBytes
    ) {
      this.activePressure = false;
      this.defaultTargets.virtualTextures?.setMemoryPressure(false);
      this.defaultTargets.frameCoordinator?.setTransientOverlapBudget(this.normalTransientOverlapBytes);
      this.lastTickActions = Object.freeze(["release-pressure"]);
      this.notifyBudgetRecovery();
    }

    const needsReclaim =
      this.activePressure ||
      (Number.isSafeInteger(requiredBytes) && requiredBytes > this.transportAvailableBytes);
    if (!needsReclaim) {
      return 0;
    }

    let reclaimed = 0;
    const texAlloc = this.defaultTargets.textureAllocator;
    const bufAlloc = this.defaultTargets.bufferAllocator;
    const pressureTexCap = Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.25));
    const pressureBufCap = Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.125));

    if (texAlloc) {
      const freed = texAlloc.trimTo(pressureTexCap);
      if (freed > 0) {
        this.reclaimedTextureBytes += freed;
        reclaimed += freed;
      }
    }
    if (bufAlloc) {
      const freed = bufAlloc.trimTo(pressureBufCap);
      if (freed > 0) {
        this.reclaimedBufferBytes += freed;
        reclaimed += freed;
      }
    }

    const stillShort =
      this.activePressure ||
      (Number.isSafeInteger(requiredBytes) && requiredBytes > this.transportAvailableBytes);
    if (stillShort) {
      if (texAlloc) {
        const freed = texAlloc.trimTo(0);
        if (freed > 0) {
          this.reclaimedTextureBytes += freed;
          reclaimed += freed;
        }
      }
      if (bufAlloc && (this.activePressure || requiredBytes > this.transportAvailableBytes)) {
        const freed = bufAlloc.trimTo(0);
        if (freed > 0) {
          this.reclaimedBufferBytes += freed;
          reclaimed += freed;
        }
      }
    }

    if (
      this.activePressure &&
      this.releaseWatermarkBytes !== null &&
      this.accounting.totalBytes <= this.releaseWatermarkBytes
    ) {
      this.activePressure = false;
      this.defaultTargets.virtualTextures?.setMemoryPressure(false);
      this.defaultTargets.frameCoordinator?.setTransientOverlapBudget(this.normalTransientOverlapBytes);
      this.lastTickActions = Object.freeze(
        reclaimed > 0 ? [`reclaim-admission:${reclaimed}`, "release-pressure"] : ["release-pressure"]
      );
      this.notifyBudgetRecovery();
      return reclaimed;
    }

    if (reclaimed > 0) {
      this.notifyBudgetRecovery();
    }
    return reclaimed;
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
    const reclaimableBytes = this.actualReclaimableBytes(true);
    const inFlightCacheBytes = this.actualInFlightCacheBytes(true);
    const pendingTransportBytes = this.pendingTransportBytes;
    const window = this.activePressure
      ? this.pressureTransientOverlapBytes
      : this.normalTransientOverlapBytes;
    const rawHeadroomBytes =
      this.softWatermarkBytes === null
        ? window - retiredBytes
        : this.softWatermarkBytes - currentBytes;
    const availableBytes = this.transportAvailableBytes;
    const hasAsyncEvent = retiredBytes > 0 || pendingTransportBytes > 0 || inFlightCacheBytes > 0;
    const hasSyncReclaim = reclaimableBytes > 0;
    const hasRecoveryEvent = hasAsyncEvent || hasSyncReclaim;
    const recoverableAfterEventsBytes =
      this.softWatermarkBytes === null
        ? hasAsyncEvent
          ? this.normalTransientOverlapBytes
          : availableBytes
        : Math.max(
            0,
            this.softWatermarkBytes -
              Math.max(0, liveCommittedBytes - reclaimableBytes - inFlightCacheBytes)
          );

    return Object.freeze({
      budgetBytes: this.budgetBytes,
      softWatermarkBytes: this.softWatermarkBytes,
      currentBytes,
      liveCommittedBytes,
      retiredBytes,
      reclaimableBytes,
      inFlightCacheBytes,
      pendingTransportBytes,
      rawHeadroomBytes,
      availableBytes,
      recoverableCeilingBytes: this.transportRecoverableCeilingBytes,
      recoverableAfterEventsBytes:
        this.activePressure && !hasRecoveryEvent && this.releaseWatermarkBytes !== null && currentBytes > this.releaseWatermarkBytes
          ? 0
          : recoverableAfterEventsBytes,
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

  /** Returns a wakeup promise ONLY when a concrete asynchronous budget
   * recovery source (in-flight GPU retirement fence or async reservation claim)
   * currently exists. Synchronous cache reclamation is executed immediately
   * and is NEVER awaited as an asynchronous promise. */
  waitForBudgetRecovery(): Promise<void> | null {
    const hasConcreteAsyncEvent =
      this.accounting.currentRetiredBytes > 0 ||
      this.pendingTransportBytes > 0 ||
      this.actualInFlightCacheBytes(true) > 0;
    if (!hasConcreteAsyncEvent) {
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
   * so concurrent or sequenced owners transfer ownership synchronously (commitSync),
   * hold across frame-phase gaps (holdSlice), or claim asynchronously (claim)
   * without double-counting or leaking on failure. */
  reserveTransportGroup(
    slices: ReadonlyMap<string, number>,
    options?: Readonly<{
      creditedHeldBytes?: number;
      creditedOwnerKey?: string;
    }>
  ): GpuVramGroupReservation {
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
    const rawCredited = options?.creditedHeldBytes ?? 0;
    if (!Number.isSafeInteger(rawCredited) || rawCredited < 0) {
      throw new RangeError("Invalid creditedHeldBytes in group reservation");
    }
    const credited = Math.min(total, this.pendingTransportBytes, rawCredited);
    const netNew = total - credited;
    if (netNew > this.transportAvailableBytes) {
      throw new RangeError("Transport group reservation exceeds available allocation window");
    }
    // Keep full requested slice entitlements in `remaining` so `remainingFor`,
    // `holdSlice`, `commitSync`, and `claim` never under-admit or throw a
    // post-ready RangeError, while tracking per-slice `backed` bytes (summing
    // to `netNew`) so releasing/committing credited slices never double-charges
    // or underflows the caller's external held lease.
    const backed = new Map<string, number>(remaining);
    if (credited > 0) {
      let leftToCredit = credited;
      const creditSlice = (ownerKey: string): void => {
        if (leftToCredit <= 0) {
          return;
        }
        const curBacked = backed.get(ownerKey) ?? 0;
        if (curBacked <= 0) {
          return;
        }
        const deduct = Math.min(curBacked, leftToCredit);
        leftToCredit -= deduct;
        backed.set(ownerKey, curBacked - deduct);
      };
      if (options?.creditedOwnerKey) {
        creditSlice(options.creditedOwnerKey);
      }
      if (leftToCredit > 0) {
        for (const ownerKey of remaining.keys()) {
          creditSlice(ownerKey);
          if (leftToCredit <= 0) {
            break;
          }
        }
      }
    }
    this.pendingTransportBytes += netNew;
    const ownerKeys = Object.freeze([...remaining.keys()]);
    let remainingTotal = total;
    let remainingBackedTotal = netNew;

    const subtractPending = (bytes: number): void => {
      if (bytes <= 0) {
        return;
      }
      this.pendingTransportBytes = Math.max(0, this.pendingTransportBytes - bytes);
      this.notifyBudgetRecovery();
    };

    const takeFromSlice = (
      ownerKey: string,
      requested: number
    ): Readonly<{ taken: number; backedTaken: number }> => {
      if (!Number.isSafeInteger(requested) || requested < 0) {
        throw new RangeError(`Invalid slice transfer for '${ownerKey}'`);
      }
      const held = remaining.get(ownerKey) ?? 0;
      const taken = Math.min(held, requested);
      let backedTaken = 0;
      if (taken > 0) {
        const curBacked = backed.get(ownerKey) ?? 0;
        backedTaken = Math.min(curBacked, taken);
        const next = held - taken;
        const nextBacked = curBacked - backedTaken;
        if (next === 0) {
          remaining.delete(ownerKey);
          backed.delete(ownerKey);
        } else {
          remaining.set(ownerKey, next);
          backed.set(ownerKey, nextBacked);
        }
        remainingTotal -= taken;
        remainingBackedTotal -= backedTaken;
      }
      return { taken, backedTaken };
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
        const { taken, backedTaken } = takeFromSlice(ownerKey, target);
        subtractPending(backedTaken);
        return taken;
      },
      holdSlice(ownerKey: string, requestedBytes?: number): GpuVramSliceLease {
        const held = remaining.get(ownerKey) ?? 0;
        const target = requestedBytes === undefined ? held : requestedBytes;
        const { taken: detached, backedTaken } = takeFromSlice(ownerKey, target);
        let leaseRemaining = detached;
        let leaseBacked = backedTaken;
        return {
          ownerKey,
          bytes: detached,
          get remainingBytes(): number {
            return leaseRemaining;
          },
          get active(): boolean {
            return leaseRemaining > 0;
          },
          commit(committedBytes?: number): number {
            if (leaseRemaining <= 0) {
              return 0;
            }
            const want = committedBytes === undefined ? leaseRemaining : committedBytes;
            if (!Number.isSafeInteger(want) || want < 0) {
              throw new RangeError(`Invalid lease commit for '${ownerKey}'`);
            }
            const used = Math.min(leaseRemaining, want);
            const usedBacked = Math.min(leaseBacked, used);
            leaseRemaining -= used;
            leaseBacked -= usedBacked;
            subtractPending(usedBacked);
            return used;
          },
          cancel(): number {
            const refunded = leaseRemaining;
            const refundedBacked = leaseBacked;
            leaseRemaining = 0;
            leaseBacked = 0;
            subtractPending(refundedBacked);
            return refunded;
          }
        };
      },
      claim: async <T>(ownerKey: string, bytes: number, create: () => Promise<T>): Promise<T> => {
        if (!Number.isSafeInteger(bytes) || bytes < 0) {
          throw new RangeError("Transport owner claim must be a non-negative safe integer");
        }
        const { taken: fromSlice, backedTaken } = takeFromSlice(ownerKey, bytes);
        const extra = bytes - fromSlice;
        if (extra > this.transportAvailableBytes) {
          // Restore un-transferred slice before throwing.
          if (fromSlice > 0) {
            remaining.set(ownerKey, (remaining.get(ownerKey) ?? 0) + fromSlice);
            backed.set(ownerKey, (backed.get(ownerKey) ?? 0) + backedTaken);
            remainingTotal += fromSlice;
            remainingBackedTotal += backedTaken;
          }
          throw new RangeError("Transport owner claim exceeds available allocation window");
        }
        if (extra > 0) {
          this.pendingTransportBytes += extra;
        }
        try {
          return await create();
        } finally {
          subtractPending(backedTaken + extra);
        }
      },
      refund(ownerKey: string): number {
        const held = remaining.get(ownerKey) ?? 0;
        const { taken, backedTaken } = takeFromSlice(ownerKey, held);
        subtractPending(backedTaken);
        return taken;
      },
      releaseAll(): number {
        const released = remainingTotal;
        const releasedBacked = remainingBackedTotal;
        remaining.clear();
        backed.clear();
        remainingTotal = 0;
        remainingBackedTotal = 0;
        subtractPending(releasedBacked);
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
      this.pendingTransportBytes = Math.max(0, this.pendingTransportBytes - bytes);
      this.notifyBudgetRecovery();
    }
  }

  /**
   * 每帧边界执行一次。低于水位时零分配快路径退出；超水位时按 5 级优先顺序回收。
   */
  tick(frameIndex: number, targets: GpuVramGovernorTargets = {}): boolean {
    const merged: GpuVramGovernorTargets = {
      ...this.defaultTargets,
      ...targets
    };
    this.defaultTargets = {
      ...this.defaultTargets,
      ...(targets.textureAllocator ? { textureAllocator: targets.textureAllocator } : {}),
      ...(targets.bufferAllocator ? { bufferAllocator: targets.bufferAllocator } : {}),
      ...(targets.virtualTextures ? { virtualTextures: targets.virtualTextures } : {}),
      ...(targets.frameCoordinator ? { frameCoordinator: targets.frameCoordinator } : {})
    };
    if (this.softWatermarkBytes === null || this.releaseWatermarkBytes === null) {
      return false;
    }
    const currentBytes = this.accounting.totalBytes;
    if (!this.activePressure && currentBytes <= this.softWatermarkBytes) {
      if (this.lastTickActions.length > 0) {
        this.lastTickActions = Object.freeze([]);
      }
      return false;
    }

    if (this.activePressure && currentBytes <= this.releaseWatermarkBytes) {
      this.activePressure = false;
      merged.virtualTextures?.setMemoryPressure(false);
      merged.frameCoordinator?.setTransientOverlapBudget(this.normalTransientOverlapBytes);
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
    if (merged.textureAllocator && this.accounting.totalBytes > this.releaseWatermarkBytes) {
      const targetCached = Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.25));
      const freed = merged.textureAllocator.trimTo(targetCached);
      if (freed > 0) {
        this.reclaimedTextureBytes += freed;
        actions.push(`trim-textures:${freed}`);
      }
    }

    // 2. 裁剪瞬态缓冲闲置缓存
    if (merged.bufferAllocator && this.accounting.totalBytes > this.releaseWatermarkBytes) {
      const targetCached = Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.125));
      const freed = merged.bufferAllocator.trimTo(targetCached);
      if (freed > 0) {
        this.reclaimedBufferBytes += freed;
        actions.push(`trim-buffers:${freed}`);
      }
    }

    // 2b. 若仅剩余闲置瞬态池使总驻留高于释放滞回线（完全回收闲置池即可解除压力态），按需继续回收以防止滞回锁死
    const texIdle = merged.textureAllocator?.reclaimableCacheBytes?.(0) ?? 0;
    const bufIdle = merged.bufferAllocator?.reclaimableCacheBytes?.(0) ?? 0;
    const remainingIdle = texIdle + bufIdle;
    if (
      remainingIdle > 0 &&
      this.accounting.totalBytes > this.releaseWatermarkBytes &&
      this.accounting.totalBytes - remainingIdle <= this.releaseWatermarkBytes
    ) {
      if (merged.textureAllocator && texIdle > 0 && this.accounting.totalBytes > this.releaseWatermarkBytes) {
        const needed = this.accounting.totalBytes - this.releaseWatermarkBytes;
        const freed = merged.textureAllocator.trimTo(Math.max(0, texIdle - needed));
        if (freed > 0) {
          this.reclaimedTextureBytes += freed;
          actions.push(`trim-textures-aggressive:${freed}`);
        }
      }
      if (merged.bufferAllocator && bufIdle > 0 && this.accounting.totalBytes > this.releaseWatermarkBytes) {
        const needed = this.accounting.totalBytes - this.releaseWatermarkBytes;
        const freed = merged.bufferAllocator.trimTo(Math.max(0, bufIdle - needed));
        if (freed > 0) {
          this.reclaimedBufferBytes += freed;
          actions.push(`trim-buffers-aggressive:${freed}`);
        }
      }
    }

    // 若同步缓存裁剪已经将实际驻留字节降至释放水位以下，立即解除压力态，避免后续准入被过期的 activePressure 阻塞
    if (this.accounting.totalBytes <= this.releaseWatermarkBytes) {
      this.activePressure = false;
      merged.virtualTextures?.setMemoryPressure(false);
      merged.frameCoordinator?.setTransientOverlapBudget(this.normalTransientOverlapBytes);
      actions.push("release-pressure");
      this.lastActionFrame = frameIndex;
      this.lastTickActions = Object.freeze(actions);
      this.notifyBudgetRecovery();
      return false;
    }

    // 3. VT 压力降载（停止推测预取并缩短 hold 窗口）
    if (merged.virtualTextures) {
      merged.virtualTextures.setMemoryPressure(true);
      actions.push("vt-pressure");
    }

    // 4. 若仍超过软水位，向虚拟几何请求逐出冷页
    if (merged.evictColdGeometryPages && this.accounting.totalBytes > this.softWatermarkBytes) {
      const remainingExcess = Math.max(
        16 * MIB,
        this.accounting.totalBytes - this.releaseWatermarkBytes
      );
      const retired = merged.evictColdGeometryPages(Math.min(remainingExcess, Math.max(excess, 64 * MIB)), frameIndex);
      if (retired > 0) {
        this.retiredVgPages += retired;
        actions.push(`retire-vg-pages:${retired}`);
      }
    }

    // 5. 收紧 FrameCoordinator 瞬态重叠预算
    if (merged.frameCoordinator) {
      merged.frameCoordinator.setTransientOverlapBudget(this.pressureTransientOverlapBytes);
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
