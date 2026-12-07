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

export interface ResidentClusterAllocation {
  readonly first: number;
  readonly count: number;
  readonly generation: number;
  readonly descriptors: OffsetAllocation;
  readonly topology?: OffsetAllocation;
}

/**
 * Three-Stream Split Resident Cluster Heap inside one GPU buffer (0 extra storage bindings):
 *   - Header (slot 0, 32 B): [descriptorCapacity, cullWordBase, coldWordBase, topologyWordBase, 0, 0, 0, 0]
 *   - Stream 1: HotRasterCluster[capacity] (32 B / slot, 2 per 64 B cache line, at `slot * 8`)
 *   - Stream 2: HotCullCluster[capacity]   (32 B / slot, 2 per 64 B cache line, at `cullWordBase + slot * 8`)
 *   - Stream 3: ColdClusterMeta[capacity]  (16 B / slot, 4 per 64 B cache line, at `coldWordBase + slot * 4`)
 *   - Optional !primitive-index topology words at `topologyWordBase`
 */
export class ResidentClusterHeap {
  readonly buffer: GPUBuffer;
  readonly descriptorCapacity: number;
  readonly cullWordBase: number;
  readonly coldWordBase: number;
  readonly topologyWordBase: number;
  readonly #descriptors: OffsetAllocator;
  readonly #topology: OffsetAllocator;
  readonly #live = new Set<ResidentClusterAllocation>();
  readonly #releaseBudget: () => void;
  #generation = 0;
  #destroyed = false;
  #usedDescriptors = 0;
  #allocationFailures = 0;
  #lastFailure: "none" | "descriptors" | "descriptor-nodes" | "topology" | "topology-nodes" = "none";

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
    const provoking = !device.features.has("primitive-index" as GPUFeatureName);
    const descriptorBytes = provoking ? bytes / 8 : bytes - 64;
    this.descriptorCapacity = Math.min(0x00ffffff, Math.floor(descriptorBytes / RESIDENT_CLUSTER_BYTES));
    // All sub-arrays are 32-byte aligned (multiples of 8 words).
    this.cullWordBase = Math.ceil((this.descriptorCapacity * HOT_RASTER_CLUSTER_WORDS) / 8) * 8;
    this.coldWordBase =
      this.cullWordBase + Math.ceil((this.descriptorCapacity * HOT_CULL_CLUSTER_WORDS) / 8) * 8;
    this.topologyWordBase =
      this.coldWordBase + Math.ceil((this.descriptorCapacity * COLD_CLUSTER_META_WORDS) / 8) * 8;
    this.#descriptors = new OffsetAllocator(this.descriptorCapacity - 1, this.descriptorCapacity * 2 + 1);
    const topologyWords = Math.max(0, bytes / 4 - this.topologyWordBase);
    this.#topology = new OffsetAllocator(
      Math.max(1, topologyWords),
      Math.min(Math.max(3, topologyWords * 2 + 1), 262145)
    );
    this.#releaseBudget = reserveGeometryProductMetadataBytes(
      device,
      bytes,
      geometryProductGpuBudgetEvidence(device).metadataLimitBytes
    );
    let buffer: GPUBuffer | undefined;
    try {
      buffer = device.createBuffer({
        label: "Geometry 3-stream split resident clusters and derived draw topology",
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
          this.topologyWordBase,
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
    payloadByte: number,
    provoking: boolean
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
    if (provoking && !page.provoking) {
      throw new Error("Resident draw page lacks provoking topology for this device");
    }
    const topology =
      provoking && page.topology.length ? this.#topology.allocate(page.topology.length) : undefined;
    if (provoking && !topology) {
      this.#descriptors.free(descriptors);
      this.#allocationFailures++;
      this.#lastFailure = this.#topology.availableNodes < 2 ? "topology-nodes" : "topology";
      return undefined;
    }
    if (this.#generation === 0xfffffffe) {
      this.#descriptors.free(descriptors);
      if (topology) this.#topology.free(topology);
      throw new RangeError("Resident descriptor generation exhausted");
    }
    const allocation = Object.freeze({
      first: descriptors.offset + 1,
      count,
      generation: ++this.#generation,
      descriptors,
      ...(topology ? { topology } : {})
    });
    try {
      const payloadWord = payloadByte >>> 2;
      const bankBits = (bank & 0x3) << 24;
      const raster = new Uint32Array(page.rasterRows);
      const cold = new Uint32Array(page.coldRows);
      const prodLow = product & 0xffff;
      for (let cluster = 0; cluster < count; cluster++) {
        const rAt = cluster * HOT_RASTER_CLUSTER_WORDS;
        raster[rAt] = (raster[rAt]! + payloadWord) >>> 0;
        raster[rAt + 1] = (raster[rAt + 1]! + payloadWord) >>> 0;
        raster[rAt + 2] = (raster[rAt + 2]! + payloadWord) >>> 0;
        raster[rAt + 3] = ((raster[rAt + 3]! & ~(0x3 << 24)) | bankBits) >>> 0;

        const mAt = cluster * COLD_CLUSTER_META_WORDS;
        cold[mAt] = allocation.generation >>> 0;
        cold[mAt + 2] = topology ? (this.topologyWordBase + topology.offset + cold[mAt + 2]!) >>> 0 : 0xffffffff;
        cold[mAt + 3] = ((cold[mAt + 3]! & 0xffff0000) | prodLow) >>> 0;
      }
      if (topology) {
        this.device.queue.writeBuffer(
          this.buffer,
          (this.topologyWordBase + topology.offset) * 4,
          page.topology
        );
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
      if (topology) this.#topology.free(topology);
      throw error;
    }
  }

  canAllocateAfterFree(
    count: number,
    topologyWords: number,
    releases: readonly ResidentClusterAllocation[]
  ): boolean {
    return (
      this.#descriptors.canAllocateAfterFree(
        count,
        releases.map((value) => value.descriptors)
      ) &&
      (topologyWords === 0 ||
        this.#topology.canAllocateAfterFree(
          topologyWords,
          releases.flatMap((value) => (value.topology ? [value.topology] : []))
        ))
    );
  }

  release(allocation: ResidentClusterAllocation): void {
    if (!this.#live.delete(allocation)) {
      throw new Error("Resident descriptor allocation released twice");
    }
    this.#descriptors.free(allocation.descriptors);
    this.#usedDescriptors -= allocation.count;
    if (allocation.topology) {
      this.#topology.free(allocation.topology);
    }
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
      freeTopologyWords: this.#topology.freeUnits,
      allocatorCpuBytes: this.#descriptors.cpuBytes + this.#topology.cpuBytes,
      pages: this.#live.size,
      allocationFailures: this.#allocationFailures,
      lastFailure: this.#lastFailure
    });
  }
}
