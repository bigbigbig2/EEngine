/**
 * GPUTextureAllocator：负责 GPU 资源、数据上传或 GPU 驱动渲染基础设施。
 */

import { GPUTextureContext } from "./GPUTextureContext.js";
import type { ResourceAccounting } from "./ResourceAccounting.js";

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
}

export class GPUTextureAllocator {
  private readonly active = new Set<GPUTextureContext>();
  readonly texture_cache: GPUTextureContext[] = [];
  private readonly pending = new Set<GPUTextureContext>();
  private readonly lastSubmission = new WeakMap<GPUTextureContext, Promise<void>>();
  private destroyed = false;
  private cacheEpoch = 0;
  private readonly resourceEpoch = new WeakMap<GPUTextureContext, number>();
  private readonly lastUse = new WeakMap<GPUTextureContext, number>();
  private scanIndex = 0;
  private lastScanTime = now();

  constructor(
    private readonly device: GPUDevice,
    private readonly resourceAccounting?: ResourceAccounting
  ) {}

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
        context = candidate;
        this.texture_cache.splice(index, 1);
      }
    }
    if (!context) {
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
    }
    this.lastUse.set(context, now());
    this.resourceEpoch.set(context, this.cacheEpoch);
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
      this.resourceEpoch.set(context, -1);
      const index = this.texture_cache.indexOf(context);
      if (index >= 0) {
        this.texture_cache.splice(index, 1);
        this.destroyTexture(context);
      }
    }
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
    this.scanIndex = 0;
  }

  private cacheReleased(context: GPUTextureContext): void {
    if (this.destroyed || this.resourceEpoch.get(context) !== this.cacheEpoch) {
      this.destroyTexture(context);
      return;
    }
    const descriptor = descriptorFromContext(context);
    const index = this.lowerBound(descriptor);
    this.texture_cache.splice(index, 0, context);
    this.lastUse.set(context, now());
  }

  update(): void {
    this.trimLargeCache();
    const time = now();
    if (time - this.lastScanTime > 200) this.scanExpired(16, time);
  }

  get gpu_memory_usage(): number {
    let usage = 0;
    for (const context of this.texture_cache) {
      usage += context.gpu_memory_usage;
    }
    for (const context of this.pending) {
      usage += context.gpu_memory_usage;
    }
    for (const context of this.active) {
      usage += context.gpu_memory_usage;
    }
    return usage;
  }

  get pending_count(): number {
    return this.pending.size;
  }

  evidence(): GPUTextureAllocatorEvidence {
    const cachedBytes = this.texture_cache.reduce((sum, texture) => sum + texture.gpu_memory_usage, 0);
    let reclaimableBytes = 0;
    for (const texture of this.texture_cache) {
      if (!this.lastSubmission.has(texture)) reclaimableBytes += texture.gpu_memory_usage;
    }
    let pendingBytes = 0;
    let activeBytes = 0;
    for (const texture of this.active) {
      activeBytes += texture.gpu_memory_usage;
    }
    for (const texture of this.pending) {
      pendingBytes += texture.gpu_memory_usage;
    }
    return Object.freeze({
      allocatedBytes: activeBytes + cachedBytes + pendingBytes,
      activeBytes,
      activeCount: this.active.size,
      pendingBytes,
      cachedBytes,
      reclaimableBytes,
      pendingCount: this.pending.size,
      cachedCount: this.texture_cache.length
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
    for (const context of this.texture_cache) {
      this.destroyTexture(context);
    }
    this.texture_cache.length = 0;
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
    if (count <= 1024) return;
    const indices = Array.from({ length: count }, (_, index) => index);
    indices.sort(
      (a, b) =>
        (this.lastUse.get(this.texture_cache[a]!) ?? 0) - (this.lastUse.get(this.texture_cache[b]!) ?? 0)
    );
    const remove = indices.slice(0, count - 512).sort((a, b) => b - a);
    for (const index of remove) this.destroyAt(index);
  }

  private scanExpired(limit: number, time: number): void {
    let length = this.texture_cache.length;
    let remaining = Math.min(limit, length);
    while (remaining-- > 0 && length > 0) {
      const index = this.scanIndex % length;
      const context = this.texture_cache[index]!;
      if (time - (this.lastUse.get(context) ?? 0) > 3000) {
        this.destroyAt(index);
        length--;
      } else {
        this.scanIndex++;
      }
    }
    this.lastScanTime = time;
  }

  private destroyAt(index: number): void {
    const [context] = this.texture_cache.splice(index, 1);
    if (context) this.destroyTexture(context);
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
