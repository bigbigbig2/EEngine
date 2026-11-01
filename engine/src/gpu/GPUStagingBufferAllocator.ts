import type { ResourceAccounting, ResourceHandle as AccountingResourceHandle } from "./ResourceAccounting.js";

/**
 * GPUStagingBufferAllocator：负责 GPU 资源、数据上传或 GPU 驱动渲染基础设施。
 */

export class GPUStagingBufferAllocator {
  private static readonly maximumCachedBuffers = 64;
  private static readonly maximumCachedBytes = 32 * 1024 * 1024;
  private readonly cache: GPUBuffer[] = [];
  private cachedBytes = 0;
  private readonly pending = new Set<GPUBuffer>();
  private readonly buffers = new Set<GPUBuffer>();
  private readonly accountingHandles = new Map<GPUBuffer, AccountingResourceHandle>();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly resourceAccounting?: ResourceAccounting
  ) {}

  get gpu_memory_usage(): number {
    let bytes = 0;
    for (const buffer of this.buffers) bytes += buffer.size;
    return bytes;
  }

  get(size: number): GPUBuffer {
    if (this.destroyed) {
      throw new Error("GPUStagingBufferAllocator is destroyed");
    }
    if (!Number.isSafeInteger(size) || size < 1 || size > this.device.limits.maxBufferSize) {
      throw new RangeError("Staging upload exceeds negotiated buffer capacity");
    }
    const alignedSize = Math.max(4, Math.ceil(size / 4) * 4);
    // Geometric size classes avoid retaining a new native heap for every
    // slightly larger streaming/publication upload. Capacity slack is < 2x.
    const resolvedSize = Math.min(2 ** Math.ceil(Math.log2(alignedSize)), this.device.limits.maxBufferSize);
    const index = this.lowerBound(resolvedSize);
    const cached = index < this.cache.length ? this.cache.splice(index, 1)[0] : undefined;
    if (cached !== undefined) {
      this.cachedBytes -= cached.size;
      return cached;
    }
    const buffer = this.device.createBuffer({
      label: "GPUStagingBufferAllocator/upload",
      size: resolvedSize,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    this.buffers.add(buffer);
    if (this.resourceAccounting !== undefined) {
      this.accountingHandles.set(
        buffer,
        this.resourceAccounting.created({
          kind: "buffer",
          category: "upload",
          owner: "GPUStagingBufferAllocator",
          bytes: resolvedSize
        })
      );
    }
    return buffer;
  }

  release(buffer: GPUBuffer, reuseAfter?: Promise<unknown>): void {
    if (this.destroyed) {
      return;
    }
    if (reuseAfter !== undefined) {
      if (this.pending.has(buffer)) {
        return;
      }
      this.pending.add(buffer);
      void reuseAfter.then(
        () => {
          if (this.destroyed) {
            return;
          }
          this.pending.delete(buffer);
          this.insert(buffer);
        },
        () => {
          if (this.destroyed) {
            return;
          }
          this.pending.delete(buffer);
          this.insert(buffer);
        }
      );
      return;
    }
    this.insert(buffer);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const buffer of this.buffers) {
      buffer.destroy();
      const handle = this.accountingHandles.get(buffer);
      if (handle !== undefined) this.resourceAccounting!.destroyed(handle);
    }
    this.cache.length = 0;
    this.cachedBytes = 0;
    this.pending.clear();
    this.buffers.clear();
    this.accountingHandles.clear();
  }

  private lowerBound(size: number): number {
    let low = 0;
    let high = this.cache.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.cache[mid]!.size < size) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  private insert(buffer: GPUBuffer): boolean {
    if (
      this.cache.length >= GPUStagingBufferAllocator.maximumCachedBuffers ||
      this.cachedBytes + buffer.size > GPUStagingBufferAllocator.maximumCachedBytes
    ) {
      // Only completion/abort hands buffers here; active readers never lose
      // their backing to meet this cache bound.
      buffer.destroy();
      this.buffers.delete(buffer);
      const handle = this.accountingHandles.get(buffer);
      if (handle !== undefined) {
        this.resourceAccounting!.destroyed(handle);
        this.accountingHandles.delete(buffer);
      }
      return false;
    }
    this.cache.splice(this.lowerBound(buffer.size), 0, buffer);
    this.cachedBytes += buffer.size;
    return true;
  }
}
