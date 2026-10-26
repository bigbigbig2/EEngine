import type {
  AccountedResourceCategory,
  ResourceAccounting,
  ResourceHandle as AccountingResourceHandle
} from "./profiling/ResourceAccounting.js";

export interface GpuReadbackRingOptions {
  byteLength: number;
  slotCount?: number;
  label?: string;
  onResult: (result: GpuReadbackResult) => void;
  onError?: (failure: GpuReadbackFailure) => void;
  resourceAccounting?: ResourceAccounting;
  resourceCategory?: AccountedResourceCategory;
  resourceOwner?: string;
}
export interface GpuReadbackIdentity {
  readonly runId?: string;
  readonly deviceEpoch?: number;
  readonly sourceReceipt?: object;
}
export interface GpuReadbackIssuance {
  readonly deviceEpoch: number;
  readonly serial: number;
  readonly issuedAtHostMs: number;
}
export interface GpuReadbackResult extends GpuReadbackIdentity {
  readonly frameIndex: number;
  readonly generation: number;
  readonly data: ArrayBuffer;
  readonly issuance?: GpuReadbackIssuance;
}
export interface GpuReadbackFailure extends GpuReadbackIdentity {
  readonly frameIndex: number;
  readonly generation: number;
  readonly error: unknown;
  readonly issuance?: GpuReadbackIssuance;
}
export interface GpuReadbackRingStats {
  slotCount: number;
  pending: number;
  completed: number;
  dropped: number;
  failed: number;
  observerErrors: number;
}
export interface GpuReadbackTicket extends GpuReadbackIdentity {
  readonly slotIndex: number;
  readonly generation: number;
  readonly frameIndex: number;
}
interface GpuReadbackSlot {
  readonly buffer: GPUBuffer;
  readonly accountingHandle?: AccountingResourceHandle;
  state: "idle" | "encoded" | "mapping" | "destroyed";
  generation: number;
  ticket: GpuReadbackTicket | null;
  issuance: GpuReadbackIssuance | undefined;
}

/** Fixed existing MAP_READ ring. Saturation drops diagnosis; only settlement releases a mapping slot. */
export class GpuReadbackRing {
  readonly byteLength: number;
  readonly slotCount: number;
  private readonly slots: GpuReadbackSlot[] = [];
  private readonly onResult: GpuReadbackRingOptions["onResult"];
  private readonly onError: GpuReadbackRingOptions["onError"];
  private readonly resourceAccounting: ResourceAccounting | undefined;
  private cursor = 0;
  private completedCount = 0;
  private droppedCount = 0;
  private failedCount = 0;
  private observerErrorCount = 0;
  private destroyed = false;

  constructor(device: GPUDevice, options: GpuReadbackRingOptions) {
    this.byteLength = alignedByteLength(options.byteLength);
    this.slotCount = positiveInteger(options.slotCount ?? 3, "slotCount");
    if (this.slotCount < 3) {
      throw new RangeError("GpuReadbackRing requires at least three slots");
    }
    if (device.limits && this.byteLength > device.limits.maxBufferSize) {
      throw new RangeError("Readback exceeds maxBufferSize");
    }
    this.onResult = options.onResult;
    this.onError = options.onError;
    this.resourceAccounting = options.resourceAccounting;
    const label = options.label ?? "gpu-readback";
    try {
      for (let index = 0; index < this.slotCount; index++) {
        const buffer = device.createBuffer({
          label: label + "/slot-" + index,
          size: this.byteLength,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        const accountingHandle = this.resourceAccounting?.created(
          {
            kind: "buffer",
            category: options.resourceCategory ?? "readback",
            owner: options.resourceOwner ?? label,
            bytes: this.byteLength,
            label: label + "/slot-" + index
          },
          buffer
        );
        this.slots.push({
          buffer,
          accountingHandle,
          state: "idle",
          generation: 0,
          ticket: null,
          issuance: undefined
        });
      }
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  get stats(): GpuReadbackRingStats {
    let pending = 0;
    for (const slot of this.slots) {
      if (slot.state === "encoded" || slot.state === "mapping") {
        pending++;
      }
    }
    return {
      slotCount: this.slotCount,
      pending,
      completed: this.completedCount,
      dropped: this.droppedCount,
      failed: this.failedCount,
      observerErrors: this.observerErrorCount
    };
  }

  encodeCopy(
    encoder: Pick<GPUCommandEncoder, "copyBufferToBuffer">,
    source: GPUBuffer,
    sourceOffset: number,
    frameIndex: number,
    identity: GpuReadbackIdentity = {}
  ): GpuReadbackTicket | null {
    this.assertAlive();
    nonNegativeInteger(frameIndex, "frameIndex");
    nonNegativeInteger(sourceOffset, "sourceOffset");
    if (sourceOffset % 4 !== 0 || sourceOffset + this.byteLength > source.size) {
      throw new RangeError("Invalid readback source range");
    }
    let slotIndex = -1;
    for (let offset = 0; offset < this.slotCount; offset++) {
      const candidate = (this.cursor + offset) % this.slotCount;
      if (this.slots[candidate]!.state === "idle") {
        slotIndex = candidate;
        break;
      }
    }
    if (slotIndex < 0) {
      this.droppedCount++;
      return null;
    }
    const slot = this.slots[slotIndex]!;
    if (slot.generation === Number.MAX_SAFE_INTEGER) {
      throw new RangeError("Readback generation exhausted");
    }
    // A synchronous encoding error must leave the slot reusable.
    encoder.copyBufferToBuffer(source, sourceOffset, slot.buffer, 0, this.byteLength);
    const ticket = Object.freeze({
      slotIndex,
      generation: ++slot.generation,
      frameIndex,
      runId: identity.runId,
      deviceEpoch: identity.deviceEpoch,
      sourceReceipt: identity.sourceReceipt
    });
    slot.ticket = ticket;
    slot.issuance = undefined;
    slot.state = "encoded";
    this.cursor = (slotIndex + 1) % this.slotCount;
    return ticket;
  }

  markSubmitted(ticket: GpuReadbackTicket, issuance?: GpuReadbackIssuance): void {
    if (this.destroyed) {
      return;
    }
    const slot = this.slots[ticket.slotIndex];
    if (!slot || slot.ticket !== ticket || slot.state !== "encoded") {
      throw new Error("Stale readback ticket or duplicate submission");
    }
    if (issuance) {
      nonNegativeInteger(issuance.deviceEpoch, "device epoch");
      nonNegativeInteger(issuance.serial, "submission serial");
      if (
        !Number.isFinite(issuance.issuedAtHostMs) ||
        issuance.issuedAtHostMs < 0 ||
        (ticket.deviceEpoch !== undefined && ticket.deviceEpoch !== issuance.deviceEpoch)
      ) {
        throw new Error("Invalid readback submission identity");
      }
    }
    slot.issuance = issuance ? Object.freeze({ ...issuance }) : undefined;
    slot.state = "mapping";
    void this.mapSlot(slot, ticket);
  }

  cancel(ticket: GpuReadbackTicket, error: unknown): void {
    if (this.destroyed) {
      return;
    }
    const slot = this.slots[ticket.slotIndex];
    if (!slot || slot.ticket !== ticket || slot.state !== "encoded") {
      return;
    }
    slot.state = "idle";
    slot.ticket = null;
    this.failedCount++;
    this.deliverFailure(ticket, error, slot.issuance);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const slot of this.slots) {
      if (slot.state === "mapping") {
        if (slot.accountingHandle) {
          this.resourceAccounting!.setRetired(slot.accountingHandle, true);
        }
      } else {
        const ticket = slot.ticket;
        this.destroySlot(slot);
        if (ticket) {
          this.failedCount++;
          this.deliverFailure(ticket, "readback-ring-destroyed", undefined);
        }
      }
    }
  }

  private async mapSlot(slot: GpuReadbackSlot, ticket: GpuReadbackTicket): Promise<void> {
    const issuance = slot.issuance;
    let data: ArrayBuffer | null = null;
    let failure: unknown;
    let failed = false;
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ, 0, this.byteLength);
      try {
        if (!this.destroyed) {
          data = slot.buffer.getMappedRange(0, this.byteLength).slice(0);
        }
      } finally {
        slot.buffer.unmap();
      }
    } catch (error) {
      failed = true;
      failure = error;
    }
    if (this.destroyed) {
      this.destroySlot(slot);
      return;
    }
    slot.state = "idle";
    slot.ticket = null;
    slot.issuance = undefined;
    if (failed) {
      this.failedCount++;
      this.deliverFailure(ticket, failure, issuance);
    } else if (data) {
      this.completedCount++;
      // Consumer errors cannot be mistaken for a second GPU mapping failure.
      try {
        this.onResult({ ...ticket, data, issuance });
      } catch {
        this.observerErrorCount++;
      }
    }
  }

  private deliverFailure(
    ticket: GpuReadbackTicket,
    error: unknown,
    issuance: GpuReadbackIssuance | undefined
  ): void {
    try {
      this.onError?.({ ...ticket, error, issuance });
    } catch {
      this.observerErrorCount++;
    }
  }
  private destroySlot(slot: GpuReadbackSlot): void {
    if (slot.state === "destroyed") {
      return;
    }
    if (slot.buffer.mapState === "mapped") {
      slot.buffer.unmap();
    }
    slot.buffer.destroy();
    if (slot.accountingHandle) {
      this.resourceAccounting!.destroyed(slot.accountingHandle);
    }
    slot.state = "destroyed";
    slot.ticket = null;
    slot.issuance = undefined;
  }
  private assertAlive(): void {
    if (this.destroyed) {
      throw new Error("GpuReadbackRing is destroyed");
    }
  }
}
function alignedByteLength(value: number): number {
  positiveInteger(value, "byteLength");
  const aligned = Math.ceil(value / 4) * 4;
  if (!Number.isSafeInteger(aligned)) {
    throw new RangeError("Readback byte size overflow");
  }
  return aligned;
}
function positiveInteger(value: number, name: string): number {
  nonNegativeInteger(value, name);
  if (value < 1) {
    throw new RangeError("Invalid " + name);
  }
  return value;
}
function nonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Invalid " + name);
  }
}
