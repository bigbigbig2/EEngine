import {
  reserveGeometryProductGpuBytes,
  geometryProductGpuBudgetEvidence
} from "./GeometryProductGpuBudget.js";
import {
  defaultGeometryBankCount,
  type GeometryProductResidencyProfilePlanV1
} from "./GeometryProductResidencyProfile.js";
import { OffsetAllocator, type OffsetAllocation } from "./OffsetAllocator.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { Signal } from "../core/Signal.js";
import { ResidentClusterHeap, type ResidentClusterAllocation } from "./ResidentClusterHeap.js";
import type { ResidentClusterPage } from "../assets/geometry-product/ResidentClusterPage.js";

const UNIT_BYTES = 16;
const pools = new WeakMap<GPUDevice, GeometryProductBytePool>();
const configuredBankCounts = new WeakMap<GPUDevice, number>();
const capacityRequests = new WeakMap<GPUDevice, Signal<void>>();

/** Registers the device's configured residency bank count before pool creation. */
export function registerGeometryBankCount(device: GPUDevice, bankCount: number): void {
  if (Number.isSafeInteger(bankCount) && bankCount >= 1 && bankCount <= 4) {
    configuredBankCounts.set(device, bankCount);
  }
}

/** Live byte-pool bank count on `device` (or configured / device default before pool creation). */
export function activeGeometryBankCount(device: GPUDevice): number {
  return (
    pools.get(device)?.bankCount ??
    configuredBankCounts.get(device) ??
    defaultGeometryBankCount(device.limits)
  );
}

export interface GeometryPageLease {
  readonly bankIndex: number;
  readonly byteOffset: number;
  readonly allocatedBytes: number;
  readonly allocation: OffsetAllocation;
}

export interface GeometryPageAllocationRequest {
  readonly bytes: number;
  readonly descriptors: number;
  readonly topologyWords: number;
}

interface BankResource {
  readonly buffer: GPUBuffer;
  readonly bytes: number;
  references: number;
  releaseBudget(): void;
}

interface BankGeneration {
  readonly resources: readonly BankResource[];
  readonly banks: readonly GPUBuffer[];
  readonly bankBytes: number;
  readonly retain: () => () => void;
  readonly release: () => void;
}

/** Immutable physical bank generation. A derived geometry index may outlive
 * the frame which replaced the pool's current bindings. */
export interface GeometryBankLease {
  readonly banks: readonly GPUBuffer[];
  readonly bindingEpoch: number;
  release(): void;
}

type BindingListener = (command: GPUCommandContext, bankBytes: number) => void;

/** Device-owned, exact-length page storage. Live offsets never move.
 * Growth is encoded once before all ordinary-frame consumers, then committed. */
export class GeometryProductBytePool {
  readonly bankCount: number;
  readonly residentClusters: ResidentClusterHeap;
  readonly #clusterAllocations = new Map<GeometryPageLease, ResidentClusterAllocation>();
  readonly #allocators: OffsetAllocator[];
  readonly #listeners = new Set<BindingListener>();
  readonly #leases = new Set<GeometryPageLease>();
  readonly #retired = new Set<BankGeneration>();
  #active: BankGeneration;
  #candidate?: BankGeneration & { readonly command: GPUCommandContext; readonly epoch: number };
  #requestedBank = -1;
  #requestedBytes = 0;
  #budgetBlockedBytes = 0;
  #owners = 0;
  #cursor = 0;
  #epoch = 0;
  #serial = 0;
  #destroyed = false;
  #bindingsExposed = false;
  #waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
  #lastFailure: "none" | "frozen" | "lease-capacity" | "nodes" | "bytes-or-fragmentation" | "growth-budget" | "resident-descriptors" =
    "none";
  #retirementError: string | null = null;

  private constructor(
    readonly device: GPUDevice,
    readonly profile: GeometryProductResidencyProfilePlanV1
  ) {
    this.bankCount = Math.max(1, Math.min(4, profile.bankCount | 0));
    const nodes = profile.maxPageLeases * 2 + 1;
    const cpuBytes = this.bankCount * (32 + 1024 + nodes * 37);
    if (cpuBytes > 80 * 1024 * 1024) {
      throw new RangeError("Geometry allocator CPU metadata exceeds its 80MiB budget");
    }
    this.#allocators = Array.from(
      { length: this.bankCount },
      () => new OffsetAllocator(profile.initialBankBytes / UNIT_BYTES, nodes)
    );
    this.#active = this.#createBanks(profile.initialBankBytes);
    const provoking = !device.features.has("primitive-index" as GPUFeatureName);
    const descriptorBytes = profile.residentDescriptorBytes ?? Math.max(4 * 1024 ** 2, Math.min(
      provoking ? 128 * 1024 ** 2 : 64 * 1024 ** 2,
      profile.capacityBytes / (provoking ? 2 : 16)));
    try {
      this.residentClusters = new ResidentClusterHeap(device, descriptorBytes);
    } catch (error) {
      this.#active.release();
      throw error;
    }
  }

  static retain(device: GPUDevice, profile: GeometryProductResidencyProfilePlanV1): GeometryProductBytePool {
    let pool = pools.get(device);
    if (pool === undefined) {
      pool = new GeometryProductBytePool(device, profile);
      pools.set(device, pool);
    } else if (
      pool.profile.bankBytes !== profile.bankBytes ||
      pool.profile.residentDescriptorBytes !== profile.residentDescriptorBytes ||
      pool.profile.maxPageLeases !== profile.maxPageLeases
    ) {
      throw new Error("Geometry shared pool capacity contract cannot change while owners are alive");
    }
    pool.#owners++;
    return pool;
  }

  static prepareDeviceFrame(device: GPUDevice, command: GPUCommandContext): void {
    pools.get(device)?.prepareFrame(command);
  }
  static capacityPending(device: GPUDevice): boolean {
    const pool = pools.get(device);
    return pool !== undefined && (pool.#requestedBank >= 0 || pool.#candidate !== undefined);
  }
  static onCapacityRequested(device: GPUDevice, listener: () => void): () => void {
    let signal = capacityRequests.get(device);
    if (!signal) capacityRequests.set(device, (signal = new Signal<void>()));
    return signal.subscribe(listener);
  }

  get banks(): readonly GPUBuffer[] {
    return (this.#candidate ?? this.#active).banks;
  }
  get bankBytes(): number {
    return (this.#candidate ?? this.#active).bankBytes;
  }
  get allocatedBankBytes(): number {
    return (this.#candidate ?? this.#active).resources.reduce((sum, bank) => sum + bank.bytes, 0);
  }
  get bindingEpoch(): number {
    return this.#candidate?.epoch ?? this.#epoch;
  }

  retainBanks(command?: GPUCommandContext): GeometryBankLease {
    if (
      this.#destroyed ||
      command?.closed ||
      (this.#candidate !== undefined && this.#candidate.command !== command)
    ) {
      throw new Error("Geometry bank lease requires a committed generation or its exact command");
    }
    const generation = this.#candidate ?? this.#active;
    return Object.freeze({
      banks: generation.banks,
      bindingEpoch: this.bindingEpoch,
      release: generation.retain()
    });
  }
  get frozen(): boolean {
    return this.#candidate !== undefined;
  }
  /** A failed allocation requested growth that the next frame will create
   * (review 10.20). Until it settles, the pool is not full: replacement must
   * not evict resident pages to make room. */
  get growthPending(): boolean {
    return this.#requestedBank >= 0 || this.#candidate !== undefined;
  }

  exposeBindings(): void {
    this.#bindingsExposed = true;
  }

  abortPendingFrame(reason: Error): void {
    this.#candidate?.command.abort(reason);
  }

  onBindings(listener: BindingListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  allocate(payloadBytes: number): GeometryPageLease | undefined {
    const bytes = alignedPayload(payloadBytes);
    if (this.frozen) {
      this.#lastFailure = "frozen";
      return undefined;
    }
    if (this.#leases.size >= this.profile.maxPageLeases) {
      this.#lastFailure = "lease-capacity";
      return undefined;
    }
    let nodesExhausted = false;
    for (let attempt = 0; attempt < this.bankCount; attempt++) {
      const bankIndex = (this.#cursor + attempt) % this.bankCount;
      const allocator = this.#allocators[bankIndex]!;
      nodesExhausted ||= allocator.availableNodes < 2;
      const allocation = allocator.allocate(bytes / UNIT_BYTES);
      if (allocation === undefined) {
        continue;
      }
      const lease = Object.freeze({
        bankIndex,
        byteOffset: allocation.offset * UNIT_BYTES,
        allocatedBytes: bytes,
        allocation
      });
      this.#leases.add(lease);
      this.#cursor = (bankIndex + 1) % this.bankCount;
      this.#lastFailure = "none";
      return lease;
    }
    this.#lastFailure = nodesExhausted ? "nodes" : "bytes-or-fragmentation";
    if (!nodesExhausted) {
      const growthMin = Math.min(this.profile.bankBytes, 4 * 1024 * 1024);
      const nextBankBytes = Math.min(
        this.profile.bankBytes,
        Math.max(bytes, growthMin, Math.ceil((this.#active.bankBytes * 2) / 16) * 16)
      );
      this.requestGrowth(nextBankBytes);
    }
    return undefined;
  }

  release(lease: GeometryPageLease): void {
    if (!this.#leases.delete(lease)) {
      throw new Error("Geometry page lease was released twice or belongs to another pool");
    }
    this.#allocators[lease.bankIndex]!.free(lease.allocation);
    const clusters = this.#clusterAllocations.get(lease);
    if (clusters) {
      this.#clusterAllocations.delete(lease);
      this.residentClusters.release(clusters);
    }
  }

  /** Checks payload fragmentation, lease capacity, descriptors and topology
   * together. Used only after a failed Stage; retirement still needs its fence. */
  canAllocateAfterRetiring(request: GeometryPageAllocationRequest, releases: readonly GeometryPageLease[]): boolean {
    if (this.frozen || this.#leases.size - releases.length >= this.profile.maxPageLeases) {
      return false;
    }
    const clusters: ResidentClusterAllocation[] = [];
    for (const lease of releases) {
      if (!this.#leases.has(lease)) {
        throw new Error("Geometry replacement preview contains a foreign lease");
      }
      const allocation = this.#clusterAllocations.get(lease);
      if (allocation) {
        clusters.push(allocation);
      }
    }
    const payloadFits = this.#allocators.some((allocator, bank) => allocator.canAllocateAfterFree(
      Math.ceil(request.bytes / UNIT_BYTES),
      releases.filter(lease => lease.bankIndex === bank).map(lease => lease.allocation)
    ));
    return payloadFits && this.residentClusters.canAllocateAfterFree(request.descriptors, request.topologyWords, clusters);
  }

  prepareClusters(lease: GeometryPageLease, page: ResidentClusterPage, product: number): ResidentClusterAllocation | undefined {
    const existing = this.#clusterAllocations.get(lease);
    if (existing) return existing;
    if (!this.#leases.has(lease)) {
      throw new Error("Descriptor preparation requires a fresh payload lease");
    }
    const allocation = this.residentClusters.allocate(page, product, lease.bankIndex, lease.byteOffset,
      !this.device.features.has("primitive-index" as GPUFeatureName));
    if (allocation) this.#clusterAllocations.set(lease, allocation);
    else this.#lastFailure = "resident-descriptors";
    return allocation;
  }

  /** Bootstrap reserves the whole activation set before any asynchronous page IO. */
  async reserveActivation(
    payloadBytes: ArrayLike<number>,
    signal?: AbortSignal,
    onReserved?: (leases: readonly GeometryPageLease[]) => void
  ): Promise<GeometryPageLease[]> {
    if (
      !this.#bindingsExposed &&
      this.#leases.size === 0 &&
      this.#epoch === 0 &&
      this.#candidate === undefined
    ) {
      let bytes = 0;
      let largest = 16;
      for (let index = 0; index < payloadBytes.length; index++) {
        const count = alignedPayload(payloadBytes[index]!);
        bytes += count;
        largest = Math.max(largest, count);
      }
      const target = Math.min(
        this.profile.bankBytes,
        Math.max(largest, Math.ceil((bytes * 1.25) / (16 * this.bankCount)) * 16)
      );
      if (target > this.#active.bankBytes) {
        const next = this.#createBanks(target);
        for (const allocator of this.#allocators) {
          allocator.grow(target / UNIT_BYTES);
        }
        const previous = this.#active;
        this.#active = next;
        previous.release();
      }
    }
    for (;;) {
      signal?.throwIfAborted();
      if (this.#destroyed) {
        throw new Error("Geometry byte pool was destroyed during admission");
      }
      const leases: GeometryPageLease[] = [];
      for (let index = 0; index < payloadBytes.length; index++) {
        const lease = this.allocate(payloadBytes[index]!);
        if (lease === undefined) {
          break;
        }
        leases.push(lease);
      }
      if (leases.length === payloadBytes.length) {
        onReserved?.(leases);
        return leases;
      }
      for (const lease of leases) {
        this.release(lease);
      }
      if (this.#requestedBank < 0 && !this.frozen) {
        throw new RangeError(`Geometry activation admission failed: ${this.#lastFailure}`);
      }
      await this.waitForGrowth(signal);
    }
  }

  requestGrowth(bankBytes: number): void {
    let bank = -1;
    for (let index = 0; index < this.bankCount; index++) {
      if (
        this.#active.resources[index]!.bytes < this.profile.bankBytes &&
        (bank < 0 || this.#active.resources[index]!.bytes < this.#active.resources[bank]!.bytes)
      )
        bank = index;
    }
    if (bank < 0) return;
    const previous = this.#active.resources[bank]!.bytes;
    const target = Math.min(
      this.profile.bankBytes,
      Math.max(previous + 16, Math.ceil(Math.min(bankBytes, previous * 1.5) / 16) * 16)
    );
    if (target === this.#budgetBlockedBytes) {
      this.#lastFailure = "growth-budget";
      return;
    }
    this.#requestedBank = bank;
    this.#requestedBytes = target;
    capacityRequests.get(this.device)?.emit();
  }

  waitForGrowth(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        },
        reject: (error: unknown) => {
          signal?.removeEventListener("abort", abort);
          reject(error);
        }
      };
      const abort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) {
          this.#waiters.splice(index, 1);
        }
        waiter.reject(signal?.reason ?? new Error("Geometry admission aborted"));
      };
      if (signal?.aborted) {
        abort();
      } else {
        this.#waiters.push(waiter);
        signal?.addEventListener("abort", abort, { once: true });
      }
    });
  }

  prepareFrame(command: GPUCommandContext): void {
    if (this.#candidate !== undefined) {
      if (this.#candidate.command !== command) {
        throw new Error("Geometry pool already belongs to another unsubmitted command");
      }
      return;
    }
    if (this.#requestedBank >= 0) {
      const bytes = this.#requestedBytes;
      const bank = this.#requestedBank;
      const replacingBytes = this.#active.resources[bank]!.bytes;
      const transientBudgetCap =
        this.bankCount === 1 ? this.profile.capacityBytes + replacingBytes : this.profile.capacityBytes;
      const ledger = geometryProductGpuBudgetEvidence(this.device);
      if (ledger.allocatedBytes + bytes > transientBudgetCap) {
        this.#lastFailure = "growth-budget";
        // Retiring generations may release credit later. A permanent peak failure is explicit.
        if (this.#retired.size === 0) {
          this.#budgetBlockedBytes = bytes;
          this.#requestedBytes = 0;
          this.#requestedBank = -1;
          this.#settleWaiters(new RangeError("Geometry growth peak exceeds the configured GPU budget"));
        }
      } else {
        const resources = [...this.#active.resources];
        resources[bank] = this.#createBank(bytes, bank, transientBudgetCap);
        const generation = this.#generation(resources);
        const candidate = { ...generation, command, epoch: ++this.#serial };
        const previous = this.#active;
        this.#candidate = candidate;
        command.observeSubmission({
          aborted: () => {
            if (this.#candidate !== candidate) {
              return;
            }
            this.#candidate = undefined;
            candidate.release();
            this.#settleWaiters();
          },
          failed: (error) => {
            this.#retirementError = String(error);
          },
          submitted: (fence) => {
            if (this.#candidate !== candidate) {
              throw new Error("Geometry growth command lost its candidate");
            }
            this.#allocators[bank]!.grow(bytes / UNIT_BYTES);
            this.#active = {
              resources: candidate.resources,
              banks: candidate.banks,
              bankBytes: candidate.bankBytes,
              retain: candidate.retain,
              release: candidate.release
            };
            this.#candidate = undefined;
            this.#requestedBytes = 0;
            this.#requestedBank = -1;
            this.#budgetBlockedBytes = 0;
            this.#epoch = candidate.epoch;
            this.#retired.add(previous);
            this.#settleWaiters();
            void fence.then(
              () => {
                if (this.#retired.delete(previous)) {
                  previous.release();
                }
              },
              (error: unknown) => {
                this.#retirementError = String(error);
              }
            );
          }
        });
        command.copyBufferToBuffer(
          previous.banks[bank]!,
          0,
          candidate.banks[bank]!,
          0,
          previous.resources[bank]!.bytes
        );
      }
    }
    // Metadata owners encode their own candidate copies/header after the bank copy.
    for (const listener of this.#listeners) {
      listener(command, this.bankBytes);
    }
  }

  evidence() {
    let freeBytes = 0;
    let allocatorCpuBytes = 0;
    for (const allocator of this.#allocators) {
      freeBytes += allocator.freeUnits * UNIT_BYTES;
      allocatorCpuBytes += allocator.cpuBytes;
    }
    return Object.freeze({
      bankBytes: this.bankBytes,
      allocatedBytes: (this.#candidate ?? this.#active).resources.reduce((sum, bank) => sum + bank.bytes, 0),
      usedBytes: this.#active.resources.reduce((sum, bank) => sum + bank.bytes, 0) - freeBytes,
      freeBytes,
      leases: this.#leases.size,
      maxPageLeases: this.profile.maxPageLeases,
      allocatorCpuBytes,
      bindingEpoch: this.bindingEpoch,
      lastFailure: this.#lastFailure,
      residentClusters: this.residentClusters.evidence(),
      retirementError: this.#retirementError
    });
  }

  releaseOwner(): void {
    if (--this.#owners < 0) {
      throw new Error("Geometry pool owner was released twice");
    }
    if (this.#owners !== 0) {
      return;
    }
    if (this.#leases.size !== 0) {
      throw new Error("Geometry byte pool leaked live leases");
    }
    this.#candidate?.command.abort(new Error("Geometry pool destroyed"));
    this.#destroyed = true;
    this.residentClusters.destroy();
    pools.delete(this.device);
    this.#active.release();
    for (const generation of this.#retired) {
      generation.release();
    }
    this.#retired.clear();
    this.#listeners.clear();
    this.#settleWaiters(new Error("Geometry pool destroyed"));
  }

  #settleWaiters(error?: unknown): void {
    for (const waiter of this.#waiters.splice(0)) {
      if (error === undefined) {
        waiter.resolve();
      } else {
        waiter.reject(error);
      }
    }
  }

  #createBanks(bankBytes: number): BankGeneration {
    const resources: BankResource[] = [];
    try {
      for (let index = 0; index < this.bankCount; index++) resources.push(this.#createBank(bankBytes, index));
      return this.#generation(resources);
    } catch (error) {
      for (const resource of resources) {
        resource.buffer.destroy();
        resource.releaseBudget();
      }
      throw error;
    }
  }

  #createBank(bytes: number, index: number, budgetLimit = this.profile.capacityBytes): BankResource {
    const releaseBudget = reserveGeometryProductGpuBytes(this.device, bytes, budgetLimit);
    try {
      return {
        buffer: this.device.createBuffer({
          label: `EEngine Geometry byte bank ${index}`,
          size: bytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        }),
        bytes,
        references: 0,
        releaseBudget
      };
    } catch (error) {
      releaseBudget();
      throw error;
    }
  }

  #generation(resources: readonly BankResource[]): BankGeneration {
    for (const resource of resources) resource.references++;
    let references = 1;
    const dropReference = (): void => {
      references--;
      if (references === 0) {
        for (const resource of resources) {
          if (--resource.references === 0) {
            resource.buffer.destroy();
            resource.releaseBudget();
          }
        }
      }
    };
    const releaseOnce = (): (() => void) => {
      let released = false;
      return () => {
        if (!released) {
          released = true;
          dropReference();
        }
      };
    };
    return {
      resources: Object.freeze([...resources]),
      banks: Object.freeze(resources.map((resource) => resource.buffer)),
      bankBytes: Math.max(...resources.map((resource) => resource.bytes)),
      retain: () => {
        if (references === 0) {
          throw new Error("Cannot retain a retired geometry bank generation");
        }
        references++;
        return releaseOnce();
      },
      release: releaseOnce()
    };
  }
}

function alignedPayload(bytes: number): number {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 1024 * 1024 || bytes % 4 !== 0) {
    throw new RangeError("Geometry payload prefix is invalid");
  }
  return Math.ceil(bytes / UNIT_BYTES) * UNIT_BYTES;
}
