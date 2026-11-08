import { weatherWord } from "./WeatherMetrics.js";
import {
  GpuReadbackRing,
  type GpuReadbackTicket,
  type GpuReadbackResult,
  type GpuReadbackFailure
} from "../debug/GpuReadbackRing.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import type { FrameHandle, IssuedSubmission } from "./FrameIdentity.js";
import type { AsyncSampleTicket } from "./FrameStore.js";
import type { DevToolsRuntime } from "./DevToolsRuntime.js";

export interface GpuMetricField {
  readonly metric: number;
  readonly byteOffset: number;
  readonly encoding: "u32" | "f32" | "u64";
}
export interface GpuMetricReadbackOptions {
  readonly byteLength: number;
  readonly slotCount?: number;
  readonly fields: readonly GpuMetricField[];
  readonly label: string;
  readonly accounting?: ResourceAccounting;
}
interface MetricBatch {
  readonly samples: readonly { readonly field: GpuMetricField; readonly ticket: AsyncSampleTicket }[];
}

/** Static ABI decoding over the same readback primitive used by the existing counter owner. */
export class GpuMetricReadback {
  private readonly ring: GpuReadbackRing;
  private readonly fields: readonly GpuMetricField[];

  constructor(
    device: GPUDevice,
    private readonly runtime: DevToolsRuntime,
    options: GpuMetricReadbackOptions
  ) {
    const seen = new Set<number>();
    this.fields = Object.freeze(options.fields.map((field) => Object.freeze({ ...field })));
    for (const field of this.fields) {
      const descriptor = runtime.catalog.metrics[field.metric];
      const width = field.encoding === "u64" ? 8 : 4;
      if (
        !descriptor ||
        descriptor.origin !== "gpu" ||
        seen.has(field.metric) ||
        !["u32", "u64", "f32"].includes(field.encoding) ||
        !Number.isSafeInteger(field.byteOffset) ||
        field.byteOffset < 0 ||
        field.byteOffset % width !== 0 ||
        field.byteOffset + width > options.byteLength ||
        descriptor.scalar !== (field.encoding === "f32" ? "f64" : field.encoding)
      ) {
        throw new Error("Invalid GPU metric ABI field");
      }
      seen.add(field.metric);
    }
    this.ring = new GpuReadbackRing(device, {
      byteLength: options.byteLength,
      slotCount: options.slotCount,
      label: options.label,
      resourceAccounting: options.accounting,
      resourceOwner: options.label,
      onResult: (result) => this.consume(result),
      onError: (error) => this.fail(error)
    });
  }

  get stats() {
    return this.ring.stats;
  }

  encode(
    encoder: GPUCommandEncoder,
    source: GPUBuffer,
    frame: FrameHandle,
    sourceOffset = 0
  ): GpuReadbackTicket | null {
    const samples: { field: GpuMetricField; ticket: AsyncSampleTicket }[] = [];
    for (const field of this.fields) {
      const ticket = this.runtime.requestMetric(frame, field.metric);
      if (ticket) {
        samples.push({ field, ticket });
      }
    }
    if (samples.length === 0) {
      return null;
    }
    if (!this.runtime.reserveGpuReadback(frame, this.ring.byteLength)) {
      for (const sample of samples) {
        this.runtime.completeMetric(sample.ticket, "dropped", null, "readback-profile-capacity-exceeded");
      }
      return null;
    }
    const receipt: MetricBatch = Object.freeze({ samples: Object.freeze(samples) });
    let ticket: GpuReadbackTicket | null;
    try {
      ticket = this.ring.encodeCopy(encoder, source, sourceOffset, frame.attemptSerial, {
        runId: frame.sessionId,
        deviceEpoch: frame.deviceEpoch,
        sourceReceipt: receipt
      });
    } catch (error) {
      this.runtime.cancelGpuReadbackReservation(frame, this.ring.byteLength);
      throw error;
    }
    if (!ticket) {
      this.runtime.cancelGpuReadbackReservation(frame, this.ring.byteLength);
      for (const sample of samples) {
        this.runtime.completeMetric(sample.ticket, "dropped", null, "readback-ring-full");
      }
    }
    return ticket;
  }

  markIssued(ticket: GpuReadbackTicket, issued: IssuedSubmission): void {
    this.ring.markSubmitted(ticket, issued);
  }
  abort(ticket: GpuReadbackTicket, cause: unknown): void {
    this.ring.cancel(ticket, cause);
  }
  destroy(): void {
    this.ring.destroy();
  }

  private consume(result: GpuReadbackResult): void {
    const batch = result.sourceReceipt as MetricBatch;
    const issued = result.issuance;
    const view = new DataView(result.data);
    for (const { field, ticket } of batch.samples) {
      if (!issued || issued.deviceEpoch !== ticket.deviceEpoch) {
        this.runtime.completeMetric(ticket, "invalid", null, "readback-missing-issued-identity");
        continue;
      }
      const descriptor = this.runtime.catalog.metrics[field.metric]!;
      if (
        descriptor.group === "weather" &&
        view.byteLength >= (weatherWord("counterOverflow") + 1) * 4 &&
        view.getUint32(weatherWord("counterOverflow") * 4, true) !== 0
      ) {
        this.runtime.completeMetric(
          { ...ticket, issuedSerial: issued.serial },
          "invalid",
          null,
          "weather-counter-u32-overflow",
        );
        continue;
      }
      const value =
        field.encoding === "u64"
          ? view.getBigUint64(field.byteOffset, true).toString()
          : field.encoding === "f32"
            ? view.getFloat32(field.byteOffset, true)
            : view.getUint32(field.byteOffset, true);
      const bound = { ...ticket, issuedSerial: issued.serial };
      if (typeof value === "number" && !Number.isFinite(value)) {
        this.runtime.completeMetric(bound, "invalid", null, "GPU metric is not finite");
      } else {
        this.runtime.completeMetric(bound, "available", value);
      }
    }
  }

  private fail(failure: GpuReadbackFailure): void {
    const batch = failure.sourceReceipt as MetricBatch;
    const reason =
      failure.error instanceof Error ? failure.error.message.slice(0, 256) : "GPU metric readback failed";
    for (const sample of batch.samples) {
      const ticket = failure.issuance
        ? { ...sample.ticket, issuedSerial: failure.issuance.serial }
        : sample.ticket;
      this.runtime.completeMetric(ticket, "unavailable", null, reason);
    }
  }
}
