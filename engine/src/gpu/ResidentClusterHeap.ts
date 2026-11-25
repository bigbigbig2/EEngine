import { OffsetAllocator, type OffsetAllocation } from "./OffsetAllocator.js";
import {
  geometryProductGpuBudgetEvidence,
  reserveGeometryProductMetadataBytes
} from "./GeometryProductGpuBudget.js";
import { RESIDENT_CLUSTER_BYTES, RESIDENT_CLUSTER_WORDS } from "./ResidentClusterAbi.js";
import type { ResidentClusterPage } from "../assets/geometry-product/ResidentClusterPage.js";

export interface ResidentClusterAllocation {
  readonly first: number;
  readonly count: number;
  readonly generation: number;
  readonly descriptors: OffsetAllocation;
  readonly topology?: OffsetAllocation;
}

/** Child of the unique device residency. Addresses remain stable through every
 * submitted reader; the page lease releases this allocation only after its
 * existing final-reader fence. No per-view descriptor copies or private submit.
 * 32MiB baseline, split into descriptor and optional topology domains. */
export class ResidentClusterHeap {
  readonly buffer: GPUBuffer;
  readonly descriptorCapacity: number;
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
    // Provoking aliases cost up to 1.5KiB/cluster; primitive-index devices
    // allocate no unused half-heap for a topology product they never consume.
    const descriptorBytes = provoking ? bytes / 8 : bytes - 16;
    this.descriptorCapacity = Math.min(0x00ffffff, Math.floor(descriptorBytes / RESIDENT_CLUSTER_BYTES));
    this.topologyWordBase = Math.ceil((this.descriptorCapacity * RESIDENT_CLUSTER_BYTES) / 16) * 4;
    this.#descriptors = new OffsetAllocator(this.descriptorCapacity - 1, this.descriptorCapacity * 2 + 1);
    const topologyWords = bytes / 4 - this.topologyWordBase;
    this.#topology = new OffsetAllocator(topologyWords, Math.min(topologyWords * 2 + 1, 262145));
    // Share the device's negotiated metadata ledger with the product tables.
    // Falling back to the default here would reject a legal larger heap after
    // those tables have already reserved part of an explicit application budget.
    this.#releaseBudget = reserveGeometryProductMetadataBytes(
      device,
      bytes,
      geometryProductGpuBudgetEvidence(device).metadataLimitBytes
    );
    let buffer: GPUBuffer | undefined;
    try {
      buffer = device.createBuffer({
        label: "Geometry resident descriptors and derived draw topology",
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      this.buffer = buffer;
      device.queue.writeBuffer(
        this.buffer,
        0,
        new Uint32Array([this.descriptorCapacity, this.topologyWordBase, 0, 0])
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
    const count = page.rows.length / RESIDENT_CLUSTER_WORDS;
    if (!Number.isInteger(count) || count < 1 || count >= this.descriptorCapacity) {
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
      const rows = new Uint32Array(page.rows);
      for (let cluster = 0; cluster < count; cluster++) {
        const at = cluster * RESIDENT_CLUSTER_WORDS;
        rows[at] = bank;
        rows[at + 1] = rows[at + 1]! + payloadByte;
        rows[at + 2] = rows[at + 2]! + payloadByte;
        rows[at + 5] = product;
        rows[at + 10] = allocation.generation;
        rows[at + 19] = topology ? this.topologyWordBase + topology.offset + rows[at + 19]! : 0xffffffff;
      }
      // Both payload domains precede location/effective publication.
      if (topology) {
        this.device.queue.writeBuffer(
          this.buffer,
          (this.topologyWordBase + topology.offset) * 4,
          page.topology
        );
      }
      this.device.queue.writeBuffer(this.buffer, allocation.first * RESIDENT_CLUSTER_BYTES, rows);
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

  canAllocateAfterFree(count: number, topologyWords: number, releases: readonly ResidentClusterAllocation[]): boolean {
    return this.#descriptors.canAllocateAfterFree(count, releases.map(value => value.descriptors)) &&
      (topologyWords === 0 || this.#topology.canAllocateAfterFree(
        topologyWords, releases.flatMap(value => value.topology ? [value.topology] : [])
      ));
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
