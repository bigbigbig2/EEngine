import { OffsetAllocator, type OffsetAllocation } from "./OffsetAllocator.js";
import {
  geometryProductGpuBudgetEvidence,
  reserveGeometryProductMetadataBytes
} from "./GeometryProductGpuBudget.js";
import {
  COLD_CLUSTER_META_BYTES,
  COLD_CLUSTER_META_WORDS,
  HOT_CULL_CLUSTER_BYTES,
  HOT_CULL_CLUSTER_WORDS,
  HOT_RASTER_CLUSTER_BYTES,
  HOT_RASTER_CLUSTER_WORDS,
  RESIDENT_CLUSTER_BYTES
} from "./ResidentClusterAbi.js";
import type { ResidentClusterPage } from "../assets/geometry-product/ResidentClusterPage.js";

// Reusable main-thread scratch views for patching per-page HotRasterCluster / ColdClusterMeta
// before synchronous `queue.writeBuffer` staging (0 heap allocations per uploaded page).
let rasterPatchScratch = new Uint32Array(256 * HOT_RASTER_CLUSTER_WORDS);
let coldPatchScratch = new Uint32Array(256 * COLD_CLUSTER_META_WORDS);

function ensurePatchScratch(count: number): void {
  const rasterWords = count * HOT_RASTER_CLUSTER_WORDS;
  if (rasterPatchScratch.length < rasterWords) {
    rasterPatchScratch = new Uint32Array(Math.max(rasterWords, rasterPatchScratch.length * 2));
  }
  const coldWords = count * COLD_CLUSTER_META_WORDS;
  if (coldPatchScratch.length < coldWords) {
    coldPatchScratch = new Uint32Array(Math.max(coldWords, coldPatchScratch.length * 2));
  }
}

export interface ResidentClusterAllocation {
  readonly first: number;
  readonly count: number;
  readonly generation: number;
  readonly descriptors: OffsetAllocation;
}

/**
 * Three-Stream Split Resident Cluster Heap inside one GPU buffer (0 extra storage bindings):
 *   - Header (slot 0, 32 B): [descriptorCapacity, cullWordBase, coldWordBase, 0, 0, 0, 0, 0]
 *   - Stream 1: HotRasterCluster[capacity] (32 B / slot, 2 per 64 B cache line, at `slot * 8`)
 *   - Stream 2: HotCullCluster[capacity]   (32 B / slot, 2 per 64 B cache line, at `cullWordBase + slot * 8`)
 *   - Stream 3: ColdClusterMeta[capacity]  (16 B / slot, 4 per 64 B cache line, at `coldWordBase + slot * 4`)
 */
export class ResidentClusterHeap {
  readonly buffer: GPUBuffer;
  readonly descriptorCapacity: number;
  readonly cullWordBase: number;
  readonly coldWordBase: number;
  readonly #descriptors: OffsetAllocator;
  readonly #live = new Set<ResidentClusterAllocation>();
  readonly #releaseBudget: () => void;
  #generation = 0;
  #destroyed = false;
  #usedDescriptors = 0;
  #allocationFailures = 0;
  #lastFailure: "none" | "descriptors" | "descriptor-nodes" = "none";

  constructor(
    readonly device: GPUDevice,
    bytes = 32 * 1024 ** 2
  ) {
    bytes =
      Math.floor(
        Math.min(
          bytes,
          Number(device.limits.maxBufferSize),
          Number(device.limits.maxStorageBufferBindingSize)
        ) / 16
      ) * 16;
    if (bytes < 1024 * 1024) {
      throw new RangeError("Resident cluster heap cannot fit negotiated limits");
    }
    const descriptorBytes = bytes - 64;
    this.descriptorCapacity = Math.min(0x00ffffff, Math.floor(descriptorBytes / RESIDENT_CLUSTER_BYTES));
    // All sub-arrays are 32-byte aligned (multiples of 8 words).
    this.cullWordBase = Math.ceil((this.descriptorCapacity * HOT_RASTER_CLUSTER_WORDS) / 8) * 8;
    this.coldWordBase =
      this.cullWordBase + Math.ceil((this.descriptorCapacity * HOT_CULL_CLUSTER_WORDS) / 8) * 8;
    this.#descriptors = new OffsetAllocator(this.descriptorCapacity - 1, this.descriptorCapacity * 2 + 1);
    this.#releaseBudget = reserveGeometryProductMetadataBytes(
      device,
      bytes,
      geometryProductGpuBudgetEvidence(device).metadataLimitBytes
    );
    let buffer: GPUBuffer | undefined;
    try {
      buffer = device.createBuffer({
        label: "Geometry 3-stream split resident clusters",
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      this.buffer = buffer;
      device.queue.writeBuffer(
        this.buffer,
        0,
        new Uint32Array([
          this.descriptorCapacity,
          this.cullWordBase,
          this.coldWordBase,
          0,
          0,
          0,
          0,
          0
        ])
      );
    } catch (error) {
      buffer?.destroy();
      this.#releaseBudget();
      throw error;
    }
  }

  allocate(
    page: ResidentClusterPage,
    product: number,
    bank: number,
    payloadByte: number
  ): ResidentClusterAllocation | undefined {
    if (this.#destroyed) {
      throw new Error("Resident cluster heap is destroyed");
    }
    const count = page.rasterRows.length / HOT_RASTER_CLUSTER_WORDS;
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count >= this.descriptorCapacity ||
      page.cullRows.length !== count * HOT_CULL_CLUSTER_WORDS ||
      page.coldRows.length !== count * COLD_CLUSTER_META_WORDS
    ) {
      throw new RangeError("Resident page descriptor count is invalid");
    }
    const descriptors = this.#descriptors.allocate(count);
    if (!descriptors) {
      this.#allocationFailures++;
      this.#lastFailure = this.#descriptors.availableNodes < 2 ? "descriptor-nodes" : "descriptors";
      return undefined;
    }
    if (this.#generation === 0xfffffffe) {
      this.#descriptors.free(descriptors);
      throw new RangeError("Resident descriptor generation exhausted");
    }
    const allocation = Object.freeze({
      first: descriptors.offset + 1,
      count,
      generation: ++this.#generation,
      descriptors
    });
    try {
      const payloadWord = payloadByte >>> 2;
      const bankBits = (bank & 0x3) << 24;
      ensurePatchScratch(count);
      const rasterWords = count * HOT_RASTER_CLUSTER_WORDS;
      const coldWords = count * COLD_CLUSTER_META_WORDS;
      const raster = rasterPatchScratch.subarray(0, rasterWords);
      const cold = coldPatchScratch.subarray(0, coldWords);
      raster.set(page.rasterRows);
      cold.set(page.coldRows);
      const prodLow = product & 0xffff;
      const generationU32 = allocation.generation >>> 0;
      for (let cluster = 0; cluster < count; cluster++) {
        const rAt = cluster * HOT_RASTER_CLUSTER_WORDS;
        raster[rAt] = (raster[rAt]! + payloadWord) >>> 0;
        raster[rAt + 1] = (raster[rAt + 1]! + payloadWord) >>> 0;
        raster[rAt + 2] = (raster[rAt + 2]! + payloadWord) >>> 0;
        raster[rAt + 3] = ((raster[rAt + 3]! & ~(0x3 << 24)) | bankBits) >>> 0;

        const mAt = cluster * COLD_CLUSTER_META_WORDS;
        cold[mAt] = generationU32;
        // Preserve cold[mAt + 2] (asset-relative LOD0 triangle offset for multi-cluster VSM SW-OMM).
        cold[mAt + 3] = ((cold[mAt + 3]! & 0xffff0000) | prodLow) >>> 0;
      }
      this.device.queue.writeBuffer(this.buffer, allocation.first * HOT_RASTER_CLUSTER_BYTES, raster);
      this.device.queue.writeBuffer(
        this.buffer,
        this.cullWordBase * 4 + allocation.first * HOT_CULL_CLUSTER_BYTES,
        page.cullRows
      );
      this.device.queue.writeBuffer(
        this.buffer,
        this.coldWordBase * 4 + allocation.first * COLD_CLUSTER_META_BYTES,
        cold
      );
      this.#live.add(allocation);
      this.#usedDescriptors += count;
      this.#lastFailure = "none";
      return allocation;
    } catch (error) {
      this.#descriptors.free(descriptors);
      throw error;
    }
  }

  canAllocateAfterFree(
    count: number,
    releases: readonly ResidentClusterAllocation[]
  ): boolean {
    return this.#descriptors.canAllocateAfterFree(
      count,
      releases.map((value) => value.descriptors)
    );
  }

  release(allocation: ResidentClusterAllocation): void {
    if (!this.#live.delete(allocation)) {
      throw new Error("Resident descriptor allocation released twice");
    }
    this.#descriptors.free(allocation.descriptors);
    this.#usedDescriptors -= allocation.count;
  }

  destroy(): void {
    if (this.#destroyed) return;
    if (this.#live.size) {
      throw new Error("Resident cluster heap still has page readers");
    }
    this.#destroyed = true;
    this.buffer.destroy();
    this.#releaseBudget();
  }

  evidence() {
    return Object.freeze({
      allocatedBytes: this.buffer.size,
      descriptorCapacity: this.descriptorCapacity - 1,
      usedDescriptors: this.#usedDescriptors,
      freeDescriptorUnits: this.#descriptors.freeUnits,
      allocatorCpuBytes: this.#descriptors.cpuBytes,
      pages: this.#live.size,
      allocationFailures: this.#allocationFailures,
      lastFailure: this.#lastFailure
    });
  }
}
