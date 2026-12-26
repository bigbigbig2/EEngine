/**
 * GPUTextureAllocator：负责 GPU 资源、数据上传或 GPU 驱动渲染基础设施。
 */

import { GPUTextureContext } from "./GPUTextureContext.js";
import { estimateTextureBytes, type ResourceAccounting } from "./ResourceAccounting.js";

export type GPUTexturePoolDescriptor = {
  width: number;
  height: number;
  depthOrArrayLayers?: number;
  dimension?: GPUTextureDimension;
  format: GPUTextureFormat;
  usage: GPUTextureUsageFlags;
  mipLevelCount?: number;
};

export interface GPUTextureAllocatorEvidence {
  readonly allocatedBytes: number;
  readonly pendingBytes: number;
  readonly cachedBytes: number;
  readonly reclaimableBytes: number;
  readonly pendingCount: number;
  readonly cachedCount: number;
  readonly activeBytes: number;
  readonly activeCount: number;
  readonly cacheHighWaterBytes: number;
  readonly cacheLowWaterBytes: number;
  readonly watermarkEvictedBytes: number;
}

const CACHE_HIGH_WATER_BYTES = 128 * 1024 ** 2;
const CACHE_LOW_WATER_BYTES = 96 * 1024 ** 2;
const CACHE_SCAN_INTERVAL_MS = 200;
const CACHE_IDLE_EXPIRY_MS = 3000;

interface TexturePoolEntry {
  readonly bytes: number;
  epoch: number;
  releasedAt: number;
  releasedAtMaintenance: number;
}

export class GPUTextureAllocator {
  private readonly active = new Set<GPUTextureContext>();
  private readonly texture_cache: GPUTextureContext[] = [];
  private readonly pending = new Set<GPUTextureContext>();
  private readonly lastSubmission = new WeakMap<GPUTextureContext, Promise<void>>();
  private readonly entries = new WeakMap<GPUTextureContext, TexturePoolEntry>();
  private destroyed = false;
  private cacheEpoch = 0;
  private cachedBytes = 0;
  private watermarkEvictedBytes = 0;
  private draining = false;
  private maintenance = 0;
  private scanIndex = 0;
  private lastScanTime = now();
  private onSubmissionSettled?: () => void;

  constructor(
    private readonly device: GPUDevice,
    private readonly resourceAccounting?: ResourceAccounting
  ) {}

  setSubmissionSettledListener(listener: (() => void) | undefined): void {
    this.onSubmissionSettled = listener;
  }

  get(descriptor: GPUTexturePoolDescriptor): GPUTextureContext {
    if (this.destroyed) {
      throw new Error("GPUTextureAllocator has been destroyed");
    }
    const normalized = normalizeDescriptor(descriptor);
    const index = this.lowerBound(normalized);
    let context: GPUTextureContext | undefined;
    if (index >= 0 && index < this.texture_cache.length) {
      const candidate = this.texture_cache[index]!;
      if (compareTexture(normalized, candidate) === 0) {
        context = this.removeCached(index);
      }
    }
    if (!context) {
      let bestIndex = -1;
      let bestExtraBits = Number.MAX_SAFE_INTEGER;
      for (let i = 0; i < this.texture_cache.length; i++) {
        const candidate = this.texture_cache[i]!;
        if (
          candidate.width !== normalized.width ||
          candidate.height !== normalized.height ||
          candidate.depthOrArrayLayers !== normalized.depthOrArrayLayers ||
          candidate.dimension !== normalized.dimension ||
          candidate.format !== normalized.format ||
          candidate.mipLevelCount !== normalized.mipLevelCount
        ) {
          continue;
        }
        if ((candidate.usage & normalized.usage) !== normalized.usage) {
          continue;
        }
        const extraBits = candidate.usage ^ normalized.usage;
        if (extraBits < bestExtraBits) {
          bestExtraBits = extraBits;
          bestIndex = i;
          if (extraBits === 0) {
            break;
          }
        }
      }
      if (bestIndex >= 0) {
        context = this.removeCached(bestIndex);
      }
    }
    if (!context) {
      const bytes = estimateTextureBytes(normalized);
      context = new GPUTextureContext(
        this.device,
        {
          label: "GPUTextureAllocator/shared transient",
          size: [normalized.width, normalized.height, normalized.depthOrArrayLayers],
          dimension: normalized.dimension,
          format: normalized.format,
          usage: normalized.usage,
          mipLevelCount: normalized.mipLevelCount
        },
        {
          accounting: this.resourceAccounting,
          category: "transient",
          owner: "GPUTextureAllocator"
        }
      );
      this.entries.set(context, {
        bytes,
        epoch: this.cacheEpoch,
        releasedAt: 0,
        releasedAtMaintenance: 0
      });
    }
    this.active.add(context);
    return context;
  }

  release(context: GPUTextureContext, reuseAfter?: Promise<void>): void {
    if (!this.active.has(context)) {
      return;
    }
    void context.gpu_texture;
    this.active.delete(context);
    if (reuseAfter !== undefined) {
      this.pending.add(context);
      context.setRetired(true);
      void reuseAfter.then(
        () => this.finishPendingRelease(context),
        () => this.finishPendingRelease(context, true)
      );
      return;
    }
    this.cacheReleased(context);
  }

  /** Submitted scratch can be reused by later commands on the same queue. */
  releaseSubmitted(context: GPUTextureContext, fence: Promise<void>): void {
    if (!this.active.has(context)) {
      return;
    }
    this.lastSubmission.set(context, fence);
    void fence.then(
      () => this.completeSubmission(context, fence, false),
      () => this.completeSubmission(context, fence, true)
    );
    this.release(context);
  }

  private completeSubmission(context: GPUTextureContext, fence: Promise<void>, failed: boolean): void {
    if (this.lastSubmission.get(context) !== fence) {
      return;
    }
    this.lastSubmission.delete(context);
    if (failed) {
      this.entries.get(context)!.epoch = -1;
      const index = this.texture_cache.indexOf(context);
      if (index >= 0) {
        this.destroyTexture(this.removeCached(index));
      }
    }
    this.onSubmissionSettled?.();
  }

  private destroyTexture(context: GPUTextureContext): void {
    const fence = this.lastSubmission.get(context);
    if (fence !== undefined) {
      this.lastSubmission.delete(context);
      this.pending.add(context);
      context.setRetired(true);
      const retire = (): void => {
        this.pending.delete(context);
        context.destroy();
      };
      void fence.then(retire, retire);
      return;
    }
    context.destroy();
  }

  /** Extent transitions evict reusable scratch; unfinished last users retire
   * behind their fence. Encoding leases retain their epoch until release. */
  discardCache(): void {
    this.cacheEpoch++;
    for (const context of this.texture_cache) {
      this.destroyTexture(context);
    }
    this.texture_cache.length = 0;
    this.cachedBytes = 0;
    this.draining = false;
    this.scanIndex = 0;
  }

  /** Proactively evict oldest idle reusable cached textures down to `targetCachedBytes`
   * without invalidating in-flight cache epochs (Card D1 GpuVramGovernor). */
  trimTo(targetCachedBytes: number): number {
    const cap = Math.max(0, targetCachedBytes);
    if (this.cachedBytes <= cap || this.texture_cache.length === 0) {
      return 0;
    }
    let reclaimed = 0;
    const candidates: { index: number; releasedAt: number; bytes: number }[] = [];
    for (let i = 0; i < this.texture_cache.length; i++) {
      const texture = this.texture_cache[i]!;
      if (this.lastSubmission.has(texture)) {
        continue;
      }
      const entry = this.entries.get(texture)!;
      candidates.push({ index: i, releasedAt: entry.releasedAt, bytes: entry.bytes });
    }
    candidates.sort((a, b) => a.releasedAt - b.releasedAt);
    const removeIndices: number[] = [];
    let projected = this.cachedBytes;
    for (const candidate of candidates) {
      if (projected <= cap) {
        break;
      }
      removeIndices.push(candidate.index);
      projected -= candidate.bytes;
    }
    removeIndices.sort((a, b) => b - a);
    for (const idx of removeIndices) {
      const texture = this.texture_cache.splice(idx, 1)[0]!;
      const entry = this.entries.get(texture)!;
      this.cachedBytes -= entry.bytes;
      this.watermarkEvictedBytes += entry.bytes;
      reclaimed += entry.bytes;
      this.destroyTexture(texture);
    }
    if (this.scanIndex >= this.texture_cache.length) {
      this.scanIndex = 0;
    }
    return reclaimed;
  }

  private cacheReleased(context: GPUTextureContext): void {
    const entry = this.entries.get(context)!;
    if (this.destroyed || entry.epoch !== this.cacheEpoch) {
      this.destroyTexture(context);
      return;
    }
    const descriptor = descriptorFromContext(context);
    const index = this.lowerBound(descriptor);
    this.texture_cache.splice(index, 0, context);
    entry.releasedAt = now();
    entry.releasedAtMaintenance = this.maintenance;
    this.cachedBytes += entry.bytes;
  }

  update(): void {
    this.maintenance++;
    this.trimLargeCache();
    if (this.cachedBytes > CACHE_HIGH_WATER_BYTES) {
      this.draining = true;
    }
    const time = now();
    if (time - this.lastScanTime > CACHE_SCAN_INTERVAL_MS) {
      this.scanCache(this.draining ? 32 : 16, time);
    }
  }

  get gpu_memory_usage(): number {
    let usage = this.cachedBytes;
    for (const context of this.pending) {
      usage += this.entries.get(context)!.bytes;
    }
    for (const context of this.active) {
      usage += this.entries.get(context)!.bytes;
    }
    return usage;
  }

  get pending_count(): number {
    return this.pending.size;
  }

  reclaimableCacheBytes(targetCachedBytes = 0): number {
    const cap = Math.max(0, targetCachedBytes);
    if (this.cachedBytes <= cap || this.texture_cache.length === 0) {
      return 0;
    }
    let idleBytes = 0;
    for (const texture of this.texture_cache) {
      if (!this.lastSubmission.has(texture)) {
        idleBytes += this.entries.get(texture)!.bytes;
      }
    }
    return Math.min(idleBytes, this.cachedBytes - cap);
  }

  inFlightCacheBytes(targetCachedBytes = 0): number {
    const cap = Math.max(0, targetCachedBytes);
    if (this.cachedBytes <= cap || this.texture_cache.length === 0) {
      return 0;
    }
    const excess = this.cachedBytes - cap;
    return Math.max(0, excess - this.reclaimableCacheBytes(cap));
  }

  evidence(): GPUTextureAllocatorEvidence {
    let reclaimableBytes = 0;
    for (const texture of this.texture_cache) {
      if (!this.lastSubmission.has(texture)) {
        reclaimableBytes += this.entries.get(texture)!.bytes;
      }
    }
    let pendingBytes = 0;
    let activeBytes = 0;
    for (const texture of this.active) {
      activeBytes += this.entries.get(texture)!.bytes;
    }
    for (const texture of this.pending) {
      pendingBytes += this.entries.get(texture)!.bytes;
    }
    return Object.freeze({
      allocatedBytes: activeBytes + this.cachedBytes + pendingBytes,
      activeBytes,
      activeCount: this.active.size,
      pendingBytes,
      cachedBytes: this.cachedBytes,
      reclaimableBytes,
      pendingCount: this.pending.size,
      cachedCount: this.texture_cache.length,
      cacheHighWaterBytes: CACHE_HIGH_WATER_BYTES,
      cacheLowWaterBytes: CACHE_LOW_WATER_BYTES,
      watermarkEvictedBytes: this.watermarkEvictedBytes
    });
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const context of this.active) {
      this.destroyTexture(context);
    }
    this.active.clear();
    this.discardCache();
  }

  private finishPendingRelease(context: GPUTextureContext, failed = false): void {
    if (!this.pending.delete(context)) {
      return;
    }
    if (this.destroyed || failed) {
      this.destroyTexture(context);
      return;
    }
    context.setRetired(false);
    this.cacheReleased(context);
  }

  private lowerBound(descriptor: GPUTexturePoolDescriptor): number {
    let low = 0;
    let high = this.texture_cache.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareTexture(descriptor, this.texture_cache[mid]!) > 0) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  }

  private trimLargeCache(): void {
    const count = this.texture_cache.length;
    if (count <= 1024) {
      return;
    }
    const indices = Array.from({ length: count }, (_, index) => index);
    indices.sort(
      (a, b) =>
        this.entries.get(this.texture_cache[a]!)!.releasedAt - this.entries.get(this.texture_cache[b]!)!.releasedAt
    );
    const remove = indices.slice(0, count - 512).sort((a, b) => b - a);
    for (const index of remove) {
      this.destroyTexture(this.removeCached(index));
    }
  }

  private scanCache(limit: number, time: number): void {
    let remaining = Math.min(limit, this.texture_cache.length);
    while (remaining-- > 0 && this.texture_cache.length > 0) {
      const index = this.scanIndex % this.texture_cache.length;
      const context = this.texture_cache[index]!;
      const entry = this.entries.get(context)!;
      const expired = time - entry.releasedAt > CACHE_IDLE_EXPIRY_MS;
      const overWatermark = this.draining && this.cachedBytes > CACHE_LOW_WATER_BYTES &&
        this.maintenance - entry.releasedAtMaintenance >= 2 && !this.lastSubmission.has(context);
      if (expired || overWatermark) {
        if (!expired) {
          this.watermarkEvictedBytes += entry.bytes;
        }
        this.destroyTexture(this.removeCached(index));
        this.scanIndex = index;
      } else {
        this.scanIndex = index + 1;
      }
    }
    if (this.cachedBytes <= CACHE_LOW_WATER_BYTES) {
      this.draining = false;
    }
    this.lastScanTime = time;
  }

  private removeCached(index: number): GPUTextureContext {
    const context = this.texture_cache.splice(index, 1)[0]!;
    this.cachedBytes -= this.entries.get(context)!.bytes;
    return context;
  }
}

function normalizeDescriptor(descriptor: GPUTexturePoolDescriptor): Required<GPUTexturePoolDescriptor> {
  return {
    width: Math.max(1, descriptor.width | 0),
    height: Math.max(1, descriptor.height | 0),
    depthOrArrayLayers: Math.max(1, descriptor.depthOrArrayLayers ?? 1),
    dimension: descriptor.dimension ?? "2d",
    format: descriptor.format,
    usage: descriptor.usage,
    mipLevelCount: Math.max(1, descriptor.mipLevelCount ?? 1)
  };
}

function descriptorFromContext(context: GPUTextureContext): Required<GPUTexturePoolDescriptor> {
  const [width, height, depthOrArrayLayers] = context.size;
  return {
    width,
    height,
    depthOrArrayLayers,
    dimension: context.descriptor.dimension ?? "2d",
    format: context.descriptor.format,
    usage: context.descriptor.usage,
    mipLevelCount: context.descriptor.mipLevelCount ?? 1
  };
}

function compareTexture(request: GPUTexturePoolDescriptor, context: GPUTextureContext): number {
  return compareDescriptors(normalizeDescriptor(request), descriptorFromContext(context));
}

function compareDescriptors(
  a: Required<GPUTexturePoolDescriptor>,
  b: Required<GPUTexturePoolDescriptor>
): number {
  let result = a.dimension.localeCompare(b.dimension);
  if (result !== 0) return result;
  result = a.format.localeCompare(b.format);
  if (result !== 0) return result;
  result = a.usage - b.usage;
  if (result !== 0) return result;
  result = a.mipLevelCount - b.mipLevelCount;
  if (result !== 0) return result;
  result = a.width - b.width;
  if (result !== 0) return result;
  result = a.height - b.height;
  if (result !== 0) return result;
  return a.depthOrArrayLayers - b.depthOrArrayLayers;
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
