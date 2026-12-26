/**
 * GPUBufferAllocator：负责 GPU 资源、数据上传或 GPU 驱动渲染基础设施。
 */
import type { ResourceAccounting, ResourceHandle as AccountingResourceHandle } from "./ResourceAccounting.js";

export type GPUBufferPoolDescriptor = {
  size: number;
  usage: GPUBufferUsageFlags;
  ensure_cleared?: readonly [offset: number, size: number];
};

export type GPUBufferClearEncoder = {
  clearBuffer(buffer: GPUBuffer, offset?: number, size?: number): void;
};

type CachedBuffer = {
  buffer: GPUBuffer;
  last_use_time: number;
};

export interface GPUBufferAllocatorEvidence {
  readonly allocatedBytes: number;
  readonly activeBytes: number;
  readonly pendingBytes: number;
  readonly cachedBytes: number;
  readonly reclaimableBytes: number;
  readonly activeCount: number;
  readonly pendingCount: number;
  readonly cachedCount: number;
  readonly creationCount: number;
}

export class GPUBufferAllocator {
  private recent: CachedBuffer[] = [];
  private recentBytes = 0;
  private aged: CachedBuffer[] = [];
  private agedBytes = 0;
  private readonly active = new Set<GPUBuffer>();
  private readonly pending = new Set<GPUBuffer>();
  private readonly lastSubmission = new WeakMap<GPUBuffer, Promise<void>>();
  private destroyed = false;
  private cacheEpoch = 0;
  private readonly resourceEpoch = new WeakMap<GPUBuffer, number>();
  private time = 0;
  private scanIndex = 0;
  private creationCount = 0;
  private readonly recentAge = 4;
  private readonly accountingHandles = new Map<GPUBuffer, AccountingResourceHandle>();
  private onSubmissionSettled?: () => void;

  constructor(
    private device: GPUDevice,
    private readonly resourceAccounting?: ResourceAccounting
  ) {}

  setSubmissionSettledListener(listener: (() => void) | undefined): void {
    this.onSubmissionSettled = listener;
  }

  increment_time(): void {
    this.time++;
  }

  get(descriptor: GPUBufferPoolDescriptor, encoder?: GPUBufferClearEncoder): GPUBuffer {
    if (this.destroyed) {
      throw new Error("GPUBufferAllocator has been destroyed");
    }
    const request = normalizeDescriptor(descriptor);
    let buffer = this.takeCompatible(this.recent, request, true);
    if (!buffer) {
      buffer = this.takeCompatible(this.aged, request, false);
    }

    if (!buffer) {
      if (request.size > this.device.limits.maxBufferSize) {
        throw new Error(
          `Buffer size ${request.size} is larger than max buffer size ${this.device.limits.maxBufferSize}`
        );
      }
      buffer = this.device.createBuffer({
        label: "GPUBufferAllocator/shared transient",
        size: request.size,
        usage: request.usage
      });
      if (this.resourceAccounting !== undefined) {
        this.accountingHandles.set(
          buffer,
          this.resourceAccounting.created(
            {
              kind: "buffer",
              category: "transient",
              owner: "GPUBufferAllocator",
              bytes: request.size
            },
            buffer
          )
        );
      }
      this.creationCount++;
    } else {
      const clear = request.ensure_cleared;
      if (clear && clear[1] > 0) {
        if (!encoder) {
          throw new Error("GPUBufferAllocator: ensure_cleared requires a command encoder");
        }
        encoder.clearBuffer(buffer, clear[0], clear[1]);
      }
    }

    this.resourceEpoch.set(buffer, this.cacheEpoch);
    this.active.add(buffer);
    return buffer;
  }

  release(buffer: GPUBuffer, reuseAfter?: Promise<void>): boolean {
    if (!this.active.has(buffer)) {
      return false;
    }
    this.active.delete(buffer);
    if (reuseAfter !== undefined) {
      this.pending.add(buffer);
      const handle = this.accountingHandles.get(buffer);
      if (handle) {
        this.resourceAccounting!.setRetired(handle, true);
      }
      void reuseAfter.then(
        () => this.finishPendingRelease(buffer),
        () => this.finishPendingRelease(buffer, true)
      );
      return true;
    }
    this.cacheReleased(buffer);
    return true;
  }

  /** Only after queue.submit. Later leases encode GPU writes/copies on this
   * device queue; completion callbacks never release an encoding lease. */
  releaseSubmitted(buffer: GPUBuffer, fence: Promise<void>): void {
    if (!this.active.has(buffer)) {
      return;
    }
    if ((buffer.usage & (GPUBufferUsage.MAP_READ | GPUBufferUsage.MAP_WRITE)) !== 0) {
      this.release(buffer, fence);
      return;
    }
    this.lastSubmission.set(buffer, fence);
    void fence.then(
      () => this.completeSubmission(buffer, fence, false),
      () => this.completeSubmission(buffer, fence, true)
    );
    this.release(buffer);
  }

  private completeSubmission(buffer: GPUBuffer, fence: Promise<void>, failed: boolean): void {
    if (this.lastSubmission.get(buffer) !== fence) {
      return;
    }
    this.lastSubmission.delete(buffer);
    if (failed) {
      this.resourceEpoch.set(buffer, -1);
      const recentIndex = this.recent.findIndex((entry) => entry.buffer === buffer);
      const agedIndex = this.aged.findIndex((entry) => entry.buffer === buffer);
      if (recentIndex >= 0) {
        this.recent.splice(recentIndex, 1);
        this.recentBytes -= buffer.size;
        this.destroyBuffer(buffer);
      } else if (agedIndex >= 0) {
        this.aged.splice(agedIndex, 1);
        this.agedBytes -= buffer.size;
        this.destroyBuffer(buffer);
      }
    }
    this.onSubmissionSettled?.();
  }

  update(): void {
    this.ageRecent();
    this.trimAged();
  }

  get gpu_memory_usage(): number {
    let bytes = this.recentBytes + this.agedBytes;
    for (const buffer of this.active) bytes += buffer.size;
    for (const buffer of this.pending) bytes += buffer.size;
    return bytes;
  }

  get active_count(): number {
    return this.active.size;
  }

  get cached_count(): number {
    return this.recent.length + this.aged.length;
  }

  get pending_count(): number {
    return this.pending.size;
  }

  reclaimableCacheBytes(targetCachedBytes = 0): number {
    const cap = Math.max(0, targetCachedBytes);
    const totalCached = this.recentBytes + this.agedBytes;
    if (totalCached <= cap) {
      return 0;
    }
    let idleBytes = 0;
    for (const entry of this.recent) {
      if (!this.lastSubmission.has(entry.buffer)) {
        idleBytes += entry.buffer.size;
      }
    }
    for (const entry of this.aged) {
      if (!this.lastSubmission.has(entry.buffer)) {
        idleBytes += entry.buffer.size;
      }
    }
    return Math.min(idleBytes, totalCached - cap);
  }

  inFlightCacheBytes(targetCachedBytes = 0): number {
    const cap = Math.max(0, targetCachedBytes);
    const totalCached = this.recentBytes + this.agedBytes;
    if (totalCached <= cap) {
      return 0;
    }
    const excess = totalCached - cap;
    return Math.max(0, excess - this.reclaimableCacheBytes(cap));
  }

  evidence(): GPUBufferAllocatorEvidence {
    let activeBytes = 0;
    let pendingBytes = 0;
    for (const buffer of this.active) activeBytes += buffer.size;
    for (const buffer of this.pending) pendingBytes += buffer.size;
    const cachedBytes = this.recentBytes + this.agedBytes;
    let reclaimableBytes = 0;
    for (const entry of this.recent) {
      if (!this.lastSubmission.has(entry.buffer)) reclaimableBytes += entry.buffer.size;
    }
    for (const entry of this.aged) {
      if (!this.lastSubmission.has(entry.buffer)) reclaimableBytes += entry.buffer.size;
    }
    return Object.freeze({
      allocatedBytes: activeBytes + pendingBytes + cachedBytes,
      activeBytes,
      pendingBytes,
      cachedBytes,
      reclaimableBytes,
      activeCount: this.active.size,
      pendingCount: this.pending.size,
      cachedCount: this.recent.length + this.aged.length,
      creationCount: this.creationCount
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const buffer of this.active) this.destroyBuffer(buffer);
    this.active.clear();
    for (const entry of this.recent) this.destroyBuffer(entry.buffer);
    this.recent.length = 0;
    for (const entry of this.aged) this.destroyBuffer(entry.buffer);
    this.aged.length = 0;
    this.recentBytes = 0;
    this.agedBytes = 0;
  }

  /** Called at an extent transition, never as a steady-frame scan. A resource
   * already leased by an encoder remains alive until its normal release fence. */
  discardCache(): void {
    this.cacheEpoch++;
    for (const entry of this.recent) {
      this.destroyBuffer(entry.buffer);
    }
    for (const entry of this.aged) {
      this.destroyBuffer(entry.buffer);
    }
    this.recent.length = 0;
    this.aged.length = 0;
    this.recentBytes = 0;
    this.agedBytes = 0;
    this.scanIndex = 0;
  }

  /** Proactively evict idle aged then recent cached buffers down to `targetCachedBytes`
   * without invalidating in-flight cache epochs (Card D1 GpuVramGovernor). */
  trimTo(targetCachedBytes: number): number {
    const cap = Math.max(0, targetCachedBytes);
    if (this.recentBytes + this.agedBytes <= cap) {
      return 0;
    }
    let reclaimed = 0;
    const trimList = (list: CachedBuffer[], isAged: boolean): void => {
      const indices: number[] = [];
      for (let i = 0; i < list.length; i++) {
        if (!this.lastSubmission.has(list[i]!.buffer)) {
          indices.push(i);
        }
      }
      indices.sort((a, b) => list[a]!.last_use_time - list[b]!.last_use_time);
      const toRemove: number[] = [];
      let total = this.recentBytes + this.agedBytes;
      for (const idx of indices) {
        if (total <= cap) {
          break;
        }
        toRemove.push(idx);
        total -= list[idx]!.buffer.size;
      }
      toRemove.sort((a, b) => b - a);
      for (const idx of toRemove) {
        const entry = list.splice(idx, 1)[0]!;
        if (isAged) {
          this.agedBytes -= entry.buffer.size;
        } else {
          this.recentBytes -= entry.buffer.size;
        }
        reclaimed += entry.buffer.size;
        this.destroyBuffer(entry.buffer);
      }
    };
    trimList(this.aged, true);
    if (this.recentBytes + this.agedBytes > cap) {
      trimList(this.recent, false);
    }
    if (this.scanIndex >= this.recent.length) {
      this.scanIndex = 0;
    }
    return reclaimed;
  }

  private cacheReleased(buffer: GPUBuffer): void {
    if (this.destroyed || this.resourceEpoch.get(buffer) !== this.cacheEpoch) {
      this.destroyBuffer(buffer);
      return;
    }
    const entry: CachedBuffer = { buffer, last_use_time: this.time };
    insertSorted(this.recent, entry);
    this.recentBytes += buffer.size;
  }

  private finishPendingRelease(buffer: GPUBuffer, failed = false): void {
    if (!this.pending.delete(buffer)) {
      return;
    }
    if (this.destroyed || failed) {
      this.destroyBuffer(buffer);
      return;
    }
    const handle = this.accountingHandles.get(buffer);
    if (handle) {
      this.resourceAccounting!.setRetired(handle, false);
    }
    this.cacheReleased(buffer);
  }

  private takeCompatible(
    cache: CachedBuffer[],
    request: GPUBufferPoolDescriptor,
    recent: boolean
  ): GPUBuffer | null {
    const index = findCompatible(cache, request);
    if (index < 0) return null;
    const [entry] = cache.splice(index, 1);
    if (!entry) return null;
    if (recent) this.recentBytes -= entry.buffer.size;
    else this.agedBytes -= entry.buffer.size;
    return entry.buffer;
  }

  private ageRecent(minimumIterations = 4): void {
    let length = this.recent.length;
    if (length === 0) return;
    let iterations = Math.min(length, Math.max(Math.ceil(1.1 * this.creationCount), minimumIterations));
    let moved = 0;
    while (iterations-- > 0 && this.recent.length > 0) {
      const index = this.scanIndex++ % this.recent.length;
      const entry = this.recent[index]!;
      if (this.time - entry.last_use_time > this.recentAge) {
        this.recent.splice(index, 1);
        this.recentBytes -= entry.buffer.size;
        insertSorted(this.aged, entry);
        this.agedBytes += entry.buffer.size;
        this.scanIndex--;
        moved++;
      }
    }
    this.creationCount += moved;
    this.creationCount = Math.floor(0.9 * this.creationCount);
  }

  private trimAged(): void {
    const byteLimit = Math.max(0, 16384, 0.2 * this.recentBytes);
    const countLimit = Math.max(0, 16, Math.ceil(0.5 * this.recent.length));
    while (this.agedBytes > byteLimit || this.aged.length > countLimit) {
      if (!this.destroyOldestAged()) break;
    }
  }

  private destroyOldestAged(): boolean {
    let oldestTime = Number.POSITIVE_INFINITY;
    let oldestIndex = -1;
    for (let index = 0; index < this.aged.length; index++) {
      const entry = this.aged[index]!;
      if (entry.last_use_time < oldestTime) {
        oldestTime = entry.last_use_time;
        oldestIndex = index;
      }
    }
    if (oldestIndex < 0) return false;
    const [entry] = this.aged.splice(oldestIndex, 1);
    if (!entry) return false;
    this.agedBytes -= entry.buffer.size;
    this.destroyBuffer(entry.buffer);
    return true;
  }

  private destroyBuffer(buffer: GPUBuffer): void {
    const fence = this.lastSubmission.get(buffer);
    if (fence !== undefined) {
      this.lastSubmission.delete(buffer);
      this.pending.add(buffer);
      const handle = this.accountingHandles.get(buffer);
      if (handle) this.resourceAccounting!.setRetired(handle, true);
      const retire = (): void => {
        this.pending.delete(buffer);
        this.destroyBuffer(buffer);
      };
      void fence.then(retire, retire);
      return;
    }
    const handle = this.accountingHandles.get(buffer);
    if (handle !== undefined) {
      this.accountingHandles.delete(buffer);
      this.resourceAccounting!.destroyed(handle);
    }
    buffer.destroy();
  }
}

export class GPUNativeBufferAllocator {
  constructor(
    private readonly device: GPUDevice,
    private readonly resourceAccounting?: ResourceAccounting
  ) {}

  get(descriptor: GPUBufferDescriptor): GPUBuffer {
    const buffer = this.device.createBuffer(descriptor);
    this.resourceAccounting?.trackBuffer(buffer, "GPUNativeBufferAllocator", "transient");
    return buffer;
  }

  release(buffer: GPUBuffer): boolean {
    this.resourceAccounting?.destroyedPhysical(buffer);
    buffer.destroy();
    return true;
  }

  destroy(): void {}
}

function normalizeDescriptor(descriptor: GPUBufferPoolDescriptor): GPUBufferPoolDescriptor {
  return {
    size: Math.max(4, Math.ceil(descriptor.size / 4) * 4),
    usage: descriptor.usage,
    ensure_cleared: descriptor.ensure_cleared
  };
}

function findCompatible(cache: CachedBuffer[], request: GPUBufferPoolDescriptor): number {
  let index = lowerBound(cache, request);
  for (; index < cache.length; index++) {
    const buffer = cache[index]!.buffer;
    if (buffer.size > 2 * request.size && buffer.size - request.size > 1024) {
      break;
    }
    if (buffer.size >= request.size && (buffer.usage & request.usage) === request.usage) {
      return index;
    }
  }
  return -1;
}

function insertSorted(cache: CachedBuffer[], entry: CachedBuffer): void {
  cache.splice(lowerBound(cache, entry.buffer), 0, entry);
}

function lowerBound(
  cache: CachedBuffer[],
  value: Pick<GPUBuffer, "size" | "usage"> | GPUBufferPoolDescriptor
): number {
  let low = 0;
  let high = cache.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareBuffer(cache[mid]!.buffer, value) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

function compareBuffer(a: Pick<GPUBuffer, "size" | "usage">, b: Pick<GPUBuffer, "size" | "usage">): number {
  const size = a.size - b.size;
  if (size !== 0) return size;
  const usageBits = popcount(a.usage) - popcount(b.usage);
  if (usageBits !== 0) return usageBits;
  return a.usage - b.usage;
}

function popcount(value: number): number {
  let x = value >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
