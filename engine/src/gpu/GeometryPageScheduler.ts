import {
  geometryQueryIndex,
  verifyGeometryQueryPage
} from "../assets/geometry-product/GeometryQueryProduct.js";
import {
  GeometryPageDemandBatchV1,
  GEOMETRY_PAGE_DEMAND_FLAG_RESIDENT_USAGE,
  unpackGeometryPageDemandHeaderV1,
  type GeometryPageDemandV1
} from "./GeometryPageDemandAbiV1.js";
import {
  GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE,
  decodeGeometryProductPageRecordV1,
  isPageIntegrityPreverifiedV1,
  snapshotUnverifiedGeometryPageV1,
  type GeometryProductRevisionSourceV1,
  type GeometryPageProductV1
} from "../assets/geometry-product/GeometryProductV1.js";
import { releasePreparedPage } from "../assets/geometry-product/GeometryProductResidentAttributes.js";

export type GeometryPageOperationStateV1 =
  | "absent"
  | "queued"
  | "producing-or-reading"
  | "verified"
  | "upload-queued"
  | "submitted"
  | "resident"
  | "retiring"
  | "failed";
export type GeometryPageSchedulerCameraStateV1 = "stable" | "moving" | "cut";

export interface GeometryPageUploadSinkV1 {
  /** Includes any resident expansion recorded by this upload, beyond transport bytes. */
  uploadCost?(page: GeometryPageProductV1, identity: GeometryPageDemandV1): number;
  /** False means bounded physical capacity is busy; keep the verified page queued.
   * Staging reserves a hidden slot and writes its payload; it publishes no address. */
  stagePage(page: GeometryPageProductV1, identity: GeometryPageDemandV1): boolean | void;
}

/** One frame's bounded mapping publication, grouped by owning Product. */
export interface GeometryPagePublicationBatchV1 {
  readonly productGeneration: number;
  readonly pageIds: readonly number[];
}

export interface GeometryPagePublicationHintV1 {
  readonly regions: readonly {
    readonly assetIndex: number;
    readonly min: ArrayLike<number>;
    readonly max: ArrayLike<number>;
    readonly fullAsset?: boolean;
  }[];
  readonly triangleCount: number;
  readonly damageUnits: number;
}

export interface GeometryPublicationSelectionV1 {
  readonly nowMs: number;
  readonly maxWaitMs: number;
  readonly maxDamageUnits: number;
  readonly maxTriangleWork: number;
  readonly hint: (generation: number, pageId: number) => GeometryPagePublicationHintV1;
}

export interface GeometryPageSchedulerPressureV1 {
  readonly cameraState?: GeometryPageSchedulerCameraStateV1;
  readonly ioThroughputBytesPerSecond?: number;
  readonly gpuPressure?: number;
  readonly frameTimeMs?: number;
  readonly targetFrameTimeMs?: number;
}

export interface GeometryPageSchedulerBudgetV1 {
  readonly maxConcurrentReads: number;
  readonly maxInFlightBytes: number;
  readonly maxUploadBytesPerFrame: number;
}

export interface GeometryPageSchedulerOptionsV1 {
  /** Hard upper bound. Adaptive pressure never exceeds this value. */
  readonly maxConcurrentReads: number;
  /** Hard upper bound for source bytes in flight. */
  readonly maxInFlightBytes: number;
  /** Hard upper bound for page uploads in one frame. */
  readonly maxUploadBytesPerFrame?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly adaptive?: boolean;
  readonly minConcurrentReads?: number;
  readonly minInFlightBytes?: number;
  readonly minUploadBytesPerFrame?: number;
  readonly targetIoThroughputBytesPerSecond?: number;
  /** Pages selected in one urgency class before the source coalesces offsets. */
  readonly maxReadBatchPages?: number;
}

export interface GeometryPageSchedulerAdaptiveEvidenceV1 {
  readonly enabled: boolean;
  readonly pressureSamples: number;
  readonly budgetChanges: number;
  readonly cameraCutBursts: number;
  readonly throttledFrames: number;
  readonly lastPressure: Readonly<{
    cameraState: GeometryPageSchedulerCameraStateV1;
    gpuPressure: number;
    framePressure: number;
    ioPressure: number;
  }>;
  readonly budget: GeometryPageSchedulerBudgetV1;
}

export interface GeometryPageSchedulerEvidenceV1 {
  readonly requested: number;
  readonly deduplicated: number;
  readonly stale: number;
  readonly failed: number;
  readonly resident: number;
  /** Staged pages whose mapping publication is still pending a frame commit. */
  readonly staged: number;
  readonly uploadedBytes: number;
  readonly verifiedBytes: number;
  readonly peakBufferedBytes: number;
  readonly blockedUploads: number;
  readonly pending: number;
  readonly lastError: string | null;
  /** Historical transient failure retained separately from terminal failure. */
  readonly lastRetryError: string | null;
  readonly readLatencyP50Ms: number;
  readonly readLatencyP95Ms: number;
  readonly inFlightBytes: number;
  readonly peakInFlightBytes: number;
  readonly retries: number;
  readonly cancelled: number;
  readonly lateResults: number;
  readonly uploadBudgetExhausted: number;
  readonly demandOverflow: number;
  readonly malformedReadbacks: number;
  readonly adaptive: GeometryPageSchedulerAdaptiveEvidenceV1;
}

export interface GeometryPageRegistrationOptionsV1 {
  /** Defaults to scheduler ownership. Use external when Residency owns the source. */
  readonly sourceOwnership?: "scheduler" | "external";
}

interface RegisteredProduct {
  readonly generation: number;
  readonly productTableSlot: number;
  readonly source: GeometryProductRevisionSourceV1;
  readonly pageCount: number;
  readonly readBytes: Uint32Array;
  readonly maximumReadBytes: number;
  readonly maximumUploadBytes: number;
  readonly ownsSource: boolean;
  readonly operations: Map<number, Operation>;
  readsServed: number;
  uploadsServed: number;
}
interface Operation {
  demand: GeometryPageDemandV1;
  readonly product: RegisteredProduct;
  state: GeometryPageOperationStateV1;
  page?: GeometryPageProductV1;
  attempts: number;
  nextRetryAt: number;
  age: number;
  stagedAt?: number;
  controller?: AbortController;
}

/** Delayed CPU demand consumer. It never builds final visible work and never waits for GPU completion. */
export class GeometryPageSchedulerV1 {
  readonly #options: Required<
    Pick<
      GeometryPageSchedulerOptionsV1,
      "maxConcurrentReads" | "maxInFlightBytes" | "maxUploadBytesPerFrame" | "maxRetries" | "retryBaseDelayMs"
    >
  > & {
    adaptive: boolean;
    minConcurrentReads: number;
    minInFlightBytes: number;
    minUploadBytesPerFrame: number;
    targetIoThroughputBytesPerSecond: number;
    maxReadBatchPages: number;
  };
  readonly #products = new Map<number, RegisteredProduct>();
  // Preserve global insertion order for stable scheduling ties across Products.
  // Identity lookup belongs to the registered generation's numeric page map.
  readonly #operations = new Set<Operation>();
  readonly #demandBatch = new GeometryPageDemandBatchV1();
  readonly #inFlight = new Set<Promise<void>>();
  #budget: GeometryPageSchedulerBudgetV1;
  #minimumPageBytes = 0;
  #minimumUploadBytes = 0;
  #requested = 0;
  #deduplicated = 0;
  #stale = 0;
  #failed = 0;
  #resident = 0;
  #staged = 0;
  #uploadedBytes = 0;
  #inFlightBytes = 0;
  #verifiedBytes = 0;
  #blockedUploads = 0;
  #peakBufferedBytes = 0;
  #lastError: string | null = null;
  #lastRetryError: string | null = null;
  readonly #readLatencies: number[] = [];
  #peakInFlightBytes = 0;
  #retries = 0;
  #cancelled = 0;
  #lateResults = 0;
  #uploadBudgetExhausted = 0;
  #demandOverflow = 0;
  #malformedReadbacks = 0;
  #pressureSamples = 0;
  #budgetChanges = 0;
  #cameraCutBursts = 0;
  #throttledFrames = 0;
  #readScale = 1;
  #uploadScale = 1;
  #lastPressure: GeometryPageSchedulerAdaptiveEvidenceV1["lastPressure"] = Object.freeze({
    cameraState: "moving",
    gpuPressure: 0,
    framePressure: 0,
    ioPressure: 0
  });

  constructor(options: GeometryPageSchedulerOptionsV1) {
    const maxUploadBytesPerFrame = options.maxUploadBytesPerFrame ?? 8 * 1024 * 1024;
    const maxRetries = options.maxRetries ?? 3;
    const retryBaseDelayMs = options.retryBaseDelayMs ?? 100;
    const adaptive = options.adaptive ?? true;
    const minConcurrentReads = options.minConcurrentReads ?? 1;
    const minInFlightBytes = options.minInFlightBytes ?? 0;
    const minUploadBytesPerFrame = options.minUploadBytesPerFrame ?? 0;
    const targetIoThroughputBytesPerSecond = options.targetIoThroughputBytesPerSecond ?? 64 * 1024 * 1024;
    const maxReadBatchPages = options.maxReadBatchPages ?? 16;
    if (
      !Number.isInteger(options.maxConcurrentReads) ||
      options.maxConcurrentReads <= 0 ||
      !Number.isInteger(options.maxInFlightBytes) ||
      options.maxInFlightBytes <= 0 ||
      !Number.isInteger(maxUploadBytesPerFrame) ||
      maxUploadBytesPerFrame <= 0 ||
      !Number.isInteger(maxRetries) ||
      maxRetries < 0 ||
      !Number.isFinite(retryBaseDelayMs) ||
      retryBaseDelayMs < 0 ||
      !Number.isInteger(minConcurrentReads) ||
      minConcurrentReads <= 0 ||
      minConcurrentReads > options.maxConcurrentReads ||
      !Number.isInteger(minInFlightBytes) ||
      minInFlightBytes < 0 ||
      minInFlightBytes > options.maxInFlightBytes ||
      !Number.isInteger(minUploadBytesPerFrame) ||
      minUploadBytesPerFrame < 0 ||
      minUploadBytesPerFrame > maxUploadBytesPerFrame ||
      !Number.isFinite(targetIoThroughputBytesPerSecond) ||
      targetIoThroughputBytesPerSecond <= 0 ||
      !Number.isSafeInteger(maxReadBatchPages) ||
      maxReadBatchPages < 1 ||
      maxReadBatchPages > 64
    ) {
      throw new RangeError("Geometry page scheduler budgets/retry options are invalid");
    }
    this.#options = Object.freeze({
      maxConcurrentReads: options.maxConcurrentReads,
      maxInFlightBytes: options.maxInFlightBytes,
      maxUploadBytesPerFrame,
      maxRetries,
      retryBaseDelayMs,
      adaptive,
      minConcurrentReads,
      minInFlightBytes,
      minUploadBytesPerFrame,
      targetIoThroughputBytesPerSecond,
      maxReadBatchPages
    });
    this.#budget = this.#makeBudget(1);
  }

  registerProduct(
    productTableSlot: number,
    generation: number,
    source: GeometryProductRevisionSourceV1,
    options: GeometryPageRegistrationOptionsV1 = {}
  ): void {
    const pageCount = source.descriptor.pageRecords.byteLength / GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE;
    const index = geometryQueryIndex(source.descriptor);
    const readBytes = new Uint32Array(pageCount);
    let pageBytes = 0,
      maximumUploadBytes = 0;
    for (let page = 0; page < pageCount; page++) {
      const geometryBytes = decodeGeometryProductPageRecordV1(source.descriptor, page).decodedBytes;
      const queryBytes = index.view.getUint32(index.pages + page * 48 + 32, true);
      // An unverified custom provider needs an immutable snapshot while the
      // original batch still exists. Worker preparation has its own scratch credit.
      readBytes[page] = (geometryBytes + queryBytes) * 2;
      pageBytes = Math.max(pageBytes, readBytes[page]!);
      maximumUploadBytes = Math.max(maximumUploadBytes, geometryBytes);
    }
    if (
      !Number.isInteger(productTableSlot) ||
      productTableSlot < 0 ||
      !Number.isInteger(generation) ||
      generation <= 0 ||
      generation === 0xffffffff ||
      !Number.isInteger(pageCount) ||
      pageCount <= 0 ||
      !Number.isInteger(pageBytes) ||
      pageBytes <= 0 ||
      pageBytes > this.#options.maxInFlightBytes ||
      maximumUploadBytes > this.#options.maxUploadBytesPerFrame
    ) {
      throw new RangeError("invalid Geometry Product scheduler registration or page budget");
    }
    if (this.#products.has(generation))
      throw new Error(`product generation ${generation} is already registered`);
    if (
      options.sourceOwnership !== undefined &&
      options.sourceOwnership !== "scheduler" &&
      options.sourceOwnership !== "external"
    ) {
      throw new RangeError("invalid Geometry Product source ownership");
    }
    this.#products.set(generation, {
      productTableSlot,
      generation,
      source,
      pageCount,
      readBytes,
      maximumReadBytes: pageBytes,
      maximumUploadBytes,
      ownsSource: options.sourceOwnership !== "external",
      operations: new Map(),
      readsServed: 0,
      uploadsServed: 0
    });
    this.#minimumPageBytes = Math.max(this.#minimumPageBytes, pageBytes);
    this.#minimumUploadBytes = Math.max(this.#minimumUploadBytes, maximumUploadBytes);
    this.#budget = this.#makeBudget(this.#readScale, this.#uploadScale);
  }

  unregisterProduct(generation: number): void {
    const product = this.#products.get(generation);
    if (!product) return;
    for (const operation of product.operations.values()) {
      operation.controller?.abort();
      this.dropVerified(operation);
      if (operation.state === "submitted") this.#staged--;
      operation.state = "failed";
      this.#operations.delete(operation);
      this.#cancelled++;
    }
    product.operations.clear();
    this.#products.delete(generation);
    this.#minimumPageBytes = [...this.#products.values()].reduce(
      (max, candidate) => Math.max(max, candidate.maximumReadBytes),
      0
    );
    this.#minimumUploadBytes = [...this.#products.values()].reduce(
      (max, candidate) => Math.max(max, candidate.maximumUploadBytes),
      0
    );
    this.#budget = this.#makeBudget(this.#readScale, this.#uploadScale);
    if (product.ownsSource) product.source.release();
  }

  /** Updates bounded budgets from delayed camera/IO/GPU/frame pressure. */
  setPressure(pressure: GeometryPageSchedulerPressureV1 = {}): GeometryPageSchedulerBudgetV1 {
    const cameraState = pressure.cameraState ?? "moving";
    if (cameraState !== "stable" && cameraState !== "moving" && cameraState !== "cut") {
      throw new RangeError("Geometry page scheduler camera state is invalid");
    }
    const gpuPressure = clampPressure(pressure.gpuPressure ?? 0, "gpuPressure");
    const targetFrameTimeMs = pressure.targetFrameTimeMs ?? 16.67;
    if (!Number.isFinite(targetFrameTimeMs) || targetFrameTimeMs <= 0)
      throw new RangeError("Geometry page scheduler target frame time is invalid");
    const frameTimeMs = pressure.frameTimeMs ?? targetFrameTimeMs;
    if (!Number.isFinite(frameTimeMs) || frameTimeMs < 0)
      throw new RangeError("Geometry page scheduler frame time is invalid");
    const framePressure = clamp01((frameTimeMs / targetFrameTimeMs - 1) / 0.75);
    const throughput = pressure.ioThroughputBytesPerSecond;
    if (throughput !== undefined && (!Number.isFinite(throughput) || throughput < 0))
      throw new RangeError("Geometry page scheduler IO throughput is invalid");
    const ioPressure =
      throughput === undefined ? 0 : clamp01(1 - throughput / this.#options.targetIoThroughputBytesPerSecond);
    const load = Math.max(gpuPressure, framePressure, ioPressure);
    // Network pressure controls preparation; delayed GPU/encoding pressure
    // controls uploads. Ready bytes provide the cross-stage backpressure.
    // Fast reduction, slow recovery and a deadband avoid one noisy sample
    // changing every capacity at once.
    const smooth = (previous: number, target: number): number => {
      if (cameraState === "cut" || !this.#options.adaptive) {
        return 1;
      }
      if (Math.abs(target - previous) < 0.05) {
        return target === 1 ? 1 : previous;
      }
      return target < previous ? target : Math.min(target, previous + 0.02);
    };
    this.#readScale = smooth(this.#readScale, 1 - 0.55 * ioPressure);
    this.#uploadScale = smooth(this.#uploadScale, 1 - 0.55 * Math.max(gpuPressure, framePressure));
    this.#lastPressure = Object.freeze({ cameraState, gpuPressure, framePressure, ioPressure });
    this.#pressureSamples++;
    if (cameraState === "cut") this.#cameraCutBursts++;
    if (load > 0.35 && cameraState !== "cut") this.#throttledFrames++;
    const next = this.#makeBudget(this.#readScale, this.#uploadScale);
    if (!sameBudget(next, this.#budget)) this.#budgetChanges++;
    this.#budget = next;
    this.pump(0);
    return this.#budget;
  }

  budget(): GeometryPageSchedulerBudgetV1 {
    return this.#budget;
  }

  /** Consumes delayed feedback. Returned scratch is valid until the next ingestion;
   * residency must consume it synchronously, without retaining it across an await. */
  ingestDemandReadback(bytes: ArrayBuffer | Uint8Array, nowMs = 0): GeometryPageDemandBatchV1 {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    try {
      const header = unpackGeometryPageDemandHeaderV1(view);
      if (header.overflow !== 0) this.#demandOverflow++;
      this.#demandBatch.decodeRecords(view, header);
      this.ingestDemandBatch(this.#demandBatch, nowMs);
      return this.#demandBatch;
    } catch (error) {
      this.#malformedReadbacks++;
      throw error;
    }
  }

  ingestDemands(demands: readonly GeometryPageDemandV1[], nowMs = 0): void {
    this.#demandBatch.setRecords(demands);
    this.ingestDemandBatch(this.#demandBatch, nowMs, demands);
  }

  private ingestDemandBatch(
    batch: GeometryPageDemandBatchV1,
    nowMs: number,
    records?: readonly GeometryPageDemandV1[]
  ): void {
    this.#requested += batch.requested;
    this.#deduplicated += batch.count - batch.uniqueCount;
    const words = batch.words;
    for (const index of batch.uniqueIndices) {
      const at = index * 4;
      if ((words[at + 3]! & GEOMETRY_PAGE_DEMAND_FLAG_RESIDENT_USAGE) !== 0) {
        continue;
      }
      const slot = words[at]!;
      const generation = words[at + 1]!;
      const pageId = words[at + 2]!;
      const product = this.#products.get(generation);
      if (!product || product.productTableSlot !== slot || pageId >= product.pageCount) {
        this.#stale++;
        continue;
      }
      const existing = product.operations.get(pageId);
      if (existing) {
        existing.age++;
        if (batch.priority(index) > priority(existing.demand)) {
          existing.demand = records?.[index] ?? batch.materialize(index);
        }
        continue;
      }
      const operation: Operation = {
        demand: records?.[index] ?? batch.materialize(index),
        product,
        state: "queued",
        attempts: 0,
        nextRetryAt: nowMs,
        age: 0
      };
      product.operations.set(pageId, operation);
      this.#operations.add(operation);
    }
    this.pump(nowMs);
  }

  /** Advances retry eligibility without requiring a new GPU demand record. */
  tick(nowMs = 0, pressure?: GeometryPageSchedulerPressureV1): void {
    if (!Number.isFinite(nowMs) || nowMs < 0)
      throw new RangeError("Geometry page scheduler time must be non-negative");
    for (const operation of this.#operations) {
      if (operation.state === "queued" || operation.state === "upload-queued") operation.age++;
    }
    if (pressure !== undefined) this.setPressure(pressure);
    this.pump(nowMs);
  }

  pump(nowMs = 0): void {
    while (this.#inFlight.size < this.#budget.maxConcurrentReads) {
      let operation: Operation | undefined;
      for (const candidate of this.#operations) {
        if (candidate.state !== "queued" || !(candidate.nextRetryAt <= nowMs)) {
          continue;
        }
        // Strict comparison retains the first insertion on equal priority,
        // exactly as the former stable sort. Re-select after readsServed changes.
        if (
          operation === undefined ||
          candidate.product.readsServed < operation.product.readsServed ||
          (candidate.product.readsServed === operation.product.readsServed &&
            priority(candidate.demand) + candidate.age > priority(operation.demand) + operation.age)
        ) {
          operation = candidate;
        }
      }
      if (!operation) break;
      const batch = [operation];
      const pageBytes = this.#readReservationBytes(operation);
      let bytes = pageBytes;
      if (operation.product.source.readPages) {
        const candidates = [...operation.product.operations.values()].filter(
          (candidate) =>
            candidate !== operation &&
            candidate.state === "queued" &&
            candidate.nextRetryAt <= nowMs &&
            candidate.demand.currentViewMissing === operation!.demand.currentViewMissing &&
            candidate.demand.shadow === operation!.demand.shadow &&
            candidate.demand.predictive === operation!.demand.predictive
        );
        candidates.sort((a, b) => priority(b.demand) + b.age - priority(a.demand) - a.age);
        for (const candidate of candidates) {
          const candidateBytes = this.#readReservationBytes(candidate);
          if (
            batch.length >= this.#options.maxReadBatchPages ||
            this.#inFlightBytes + this.#verifiedBytes + bytes + candidateBytes > this.#budget.maxInFlightBytes
          ) {
            break;
          }
          batch.push(candidate);
          bytes += candidateBytes;
        }
      }
      if (this.#inFlightBytes + this.#verifiedBytes + bytes > this.#budget.maxInFlightBytes) {
        break;
      }
      for (const member of batch) {
        member.state = "producing-or-reading";
        member.controller = new AbortController();
      }
      operation.product.readsServed += batch.length;
      this.#inFlightBytes += bytes;
      this.#peakBufferedBytes = Math.max(this.#peakBufferedBytes, this.#inFlightBytes + this.#verifiedBytes);
      this.#peakInFlightBytes = Math.max(this.#peakInFlightBytes, this.#inFlightBytes);
      let heldBytes = bytes;
      const task = this.produceBatch(batch, nowMs, (readyBytes) => {
        heldBytes -= readyBytes;
        this.#inFlightBytes -= readyBytes;
      });
      this.#inFlight.add(task);
      void task.then(
        () => {
          this.#inFlight.delete(task);
          this.#inFlightBytes -= heldBytes;
          this.pump(nowMs);
        },
        (error) => {
          this.#lastError = String(error);
          this.#inFlight.delete(task);
          this.#inFlightBytes -= heldBytes;
          this.pump(nowMs);
        }
      );
    }
  }

  async drainReads(): Promise<void> {
    while (this.#inFlight.size > 0) {
      await Promise.all([...this.#inFlight]);
    }
  }

  drainStageBudget(sink: GeometryPageUploadSinkV1, availableBytes?: number): number {
    this.#blockedUploads = 0;
    let remaining = availableBytes ?? this.#budget.maxUploadBytesPerFrame,
      uploaded = 0;
    // Keep this call's snapshot and stable re-sorts: uploadsServed changes after
    // each accepted upload, and a sink may ingest more demands synchronously.
    const ready: Operation[] = [];
    for (const operation of this.#operations) {
      if (operation.state === "upload-queued" && operation.page !== undefined) {
        ready.push(operation);
      }
    }
    while (ready.length > 0) {
      ready.sort(
        (a, b) =>
          a.product.uploadsServed - b.product.uploadsServed ||
          priority(b.demand) + b.age - priority(a.demand) - a.age
      );
      const operation = ready.shift()!;
      const page = operation.page!;
      const cost = sink.uploadCost?.(page, operation.demand) ?? page.bytes.byteLength;
      if (!Number.isSafeInteger(cost) || cost < 0 || cost > this.#options.maxUploadBytesPerFrame) {
        this.#lastError = "Geometry page expanded upload exceeds the hard per-frame budget";
        throw new RangeError(this.#lastError);
      }
      // One indivisible page may exceed the adaptive target, never the hard cap.
      if (cost > remaining && (uploaded !== 0 || availableBytes !== undefined)) {
        this.#uploadBudgetExhausted++;
        continue;
      }
      if (sink.stagePage(page, operation.demand) === false) {
        this.#blockedUploads++;
        this.#uploadBudgetExhausted++;
        continue;
      }
      // Staged, not resident: the address table only advances through a committed
      // frame publication, so the payload stays hidden until then.
      operation.state = "submitted";
      operation.stagedAt = performance.now();
      this.dropVerified(operation);
      operation.product.uploadsServed++;
      this.#staged++;
      this.#uploadedBytes += cost;
      uploaded += cost;
      remaining -= cost;
    }
    this.pump(0);
    return uploaded;
  }

  /** Bounded publication candidates in the order the frame should commit them.
   * Unselected staged pages keep their state and are offered again next frame. */
  selectPublicationCandidates(
    maxPages: number,
    selection?: GeometryPublicationSelectionV1
  ): readonly GeometryPagePublicationBatchV1[] {
    if (!Number.isInteger(maxPages) || maxPages < 1) {
      throw new RangeError("Geometry page publication budget must be a positive integer");
    }
    const ranked: Operation[] = [];
    for (const operation of this.#operations) {
      if (operation.state === "submitted") ranked.push(operation);
    }
    const expired = (operation: Operation): boolean =>
      selection !== undefined &&
      selection.nowMs - (operation.stagedAt ?? selection.nowMs) >= selection.maxWaitMs;
    ranked.sort(
      (a, b) =>
        Number(expired(b)) - Number(expired(a)) ||
        (expired(a) ? (a.stagedAt ?? 0) - (b.stagedAt ?? 0) : 0) ||
        priority(b.demand) + b.age - priority(a.demand) - a.age ||
        a.product.generation - b.product.generation
    );
    const hints = new Map<Operation, GeometryPagePublicationHintV1>();
    const hint = (operation: Operation): GeometryPagePublicationHintV1 => {
      let value = hints.get(operation);
      if (value === undefined) {
        value = selection!.hint(operation.product.generation, operation.demand.pageId);
        hints.set(operation, value);
      }
      return value;
    };
    const seed = ranked[0];
    if (selection !== undefined && seed !== undefined) {
      const seedHint = hint(seed);
      ranked.sort((a, b) => {
        if (a === seed) return -1;
        if (b === seed) return 1;
        if (expired(a) || expired(b)) {
          return Number(expired(b)) - Number(expired(a)) || (a.stagedAt ?? 0) - (b.stagedAt ?? 0);
        }
        // Urgent camera work keeps precedence over shadow/predictive reads.
        return (
          Number(b.demand.currentViewMissing) - Number(a.demand.currentViewMissing) ||
          Number(b.product === seed.product && publicationRegionsOverlap(seedHint, hint(b))) -
            Number(a.product === seed.product && publicationRegionsOverlap(seedHint, hint(a))) ||
          priority(b.demand) + b.age - priority(a.demand) - a.age
        );
      });
    }
    const grouped = new Map<number, number[]>();
    let count = 0;
    let damage = 0;
    let triangleWork = 0;
    const selectedHints: { generation: number; hint: GeometryPagePublicationHintV1 }[] = [];
    for (const operation of ranked) {
      if (count >= maxPages) break;
      if (selection !== undefined) {
        const next = hint(operation);
        const overlaps = selectedHints.some(
          (selected) =>
            selected.generation === operation.product.generation &&
            publicationRegionsOverlap(selected.hint, next)
        );
        const extraDamage = overlaps ? 0 : next.damageUnits;
        const nextTriangles = next.triangleCount * Math.max(1, next.damageUnits);
        // At least one indivisible page progresses, including an over-budget page.
        if (
          count > 0 &&
          (damage + extraDamage > selection.maxDamageUnits ||
            triangleWork + nextTriangles > selection.maxTriangleWork)
        )
          continue;
        damage += extraDamage;
        triangleWork += nextTriangles;
        selectedHints.push({ generation: operation.product.generation, hint: next });
      }
      const pages = grouped.get(operation.product.generation) ?? [];
      pages.push(operation.demand.pageId);
      grouped.set(operation.product.generation, pages);
      count++;
    }
    const batches: GeometryPagePublicationBatchV1[] = [];
    for (const [productGeneration, pageIds] of grouped) {
      batches.push(Object.freeze({ productGeneration, pageIds: Object.freeze(pageIds) }));
    }
    return Object.freeze(batches);
  }

  publicationUrgent(nowMs: number, maxWaitMs: number): boolean {
    for (const operation of this.#operations) {
      if (
        operation.state === "submitted" &&
        (operation.demand.currentViewMissing || nowMs - (operation.stagedAt ?? nowMs) >= maxWaitMs)
      )
        return true;
    }
    return this.#lastPressure.cameraState === "cut";
  }

  get preparingPages(): boolean {
    return this.#staged > 0 || this.#inFlight.size > 0 || this.#verifiedBytes > 0;
  }

  /** Marks staged pages resident. Runs only from the submission that carried
   * their encoded mapping copies. */
  commitPublication(productGeneration: number, pageIds: readonly number[]): void {
    const product = this.#products.get(productGeneration);
    if (product === undefined) return;
    for (const pageId of pageIds) {
      const operation = product.operations.get(pageId);
      if (operation?.state !== "submitted") continue;
      operation.state = "resident";
      this.#staged--;
      this.#resident++;
    }
  }

  /** Drops staged pages without publishing them: cancel, generation replacement
   * or device loss. The residency releases the hidden slots. */
  releaseStaged(productGeneration: number, pageIds: readonly number[]): void {
    const product = this.#products.get(productGeneration);
    if (product === undefined) return;
    for (const pageId of pageIds) {
      const operation = product.operations.get(pageId);
      if (operation?.state !== "submitted") continue;
      operation.state = "absent";
      operation.page = undefined;
      product.operations.delete(pageId);
      this.#operations.delete(operation);
      this.#staged--;
      this.#cancelled++;
    }
  }

  /** All currently staged page ids, for owners that must release hidden slots. */
  stagedPageIds(productGeneration: number): readonly number[] {
    const product = this.#products.get(productGeneration);
    if (product === undefined) return Object.freeze([]);
    const staged: number[] = [];
    for (const operation of product.operations.values()) {
      if (operation.state === "submitted") staged.push(operation.demand.pageId);
    }
    return Object.freeze(staged);
  }

  markRetiring(productGeneration: number, pageId: number): void {
    const product = this.#products.get(productGeneration);
    const operation = product?.operations.get(pageId);
    if (operation?.state === "resident") {
      operation.state = "retiring";
      return;
    }
    // The residency discards a staged page instead of publishing it, so the
    // operation must not stay submitted against a released hidden slot.
    if (operation?.state === "submitted") {
      operation.state = "absent";
      operation.page = undefined;
      product!.operations.delete(pageId);
      this.#operations.delete(operation);
      this.#staged--;
    }
  }
  markRetired(productGeneration: number, pageId: number): void {
    const product = this.#products.get(productGeneration);
    const operation = product?.operations.get(pageId);
    if (operation?.state === "retiring") {
      operation.state = "absent";
      product!.operations.delete(pageId);
      this.#operations.delete(operation);
    }
  }
  cancelGeneration(productGeneration: number): void {
    const product = this.#products.get(productGeneration);
    if (product === undefined) {
      return;
    }
    for (const [pageId, operation] of product.operations) {
      if (operation.state !== "resident") {
        operation.controller?.abort();
        this.dropVerified(operation);
        if (operation.state === "submitted") this.#staged--;
        operation.state = "failed";
        product.operations.delete(pageId);
        this.#operations.delete(operation);
        this.#cancelled++;
      }
    }
  }
  state(productGeneration: number, pageId: number): GeometryPageOperationStateV1 {
    return this.#products.get(productGeneration)?.operations.get(pageId)?.state ?? "absent";
  }

  get blockedUploads(): number {
    return this.#blockedUploads;
  }

  evidence(): GeometryPageSchedulerEvidenceV1 {
    let pending = 0;
    for (const operation of this.#operations) {
      if (
        operation.state === "queued" ||
        operation.state === "upload-queued" ||
        operation.state === "submitted" ||
        operation.state === "producing-or-reading"
      ) {
        pending++;
      }
    }
    return Object.freeze({
      requested: this.#requested,
      deduplicated: this.#deduplicated,
      stale: this.#stale,
      failed: this.#failed,
      resident: this.#resident,
      staged: this.#staged,
      uploadedBytes: this.#uploadedBytes,
      blockedUploads: this.#blockedUploads,
      verifiedBytes: this.#verifiedBytes,
      peakBufferedBytes: this.#peakBufferedBytes,
      pending,
      lastError: this.#lastError,
      lastRetryError: this.#lastRetryError,
      readLatencyP50Ms: percentile(this.#readLatencies, 0.5),
      readLatencyP95Ms: percentile(this.#readLatencies, 0.95),
      inFlightBytes: this.#inFlightBytes,
      peakInFlightBytes: this.#peakInFlightBytes,
      retries: this.#retries,
      cancelled: this.#cancelled,
      lateResults: this.#lateResults,
      uploadBudgetExhausted: this.#uploadBudgetExhausted,
      demandOverflow: this.#demandOverflow,
      malformedReadbacks: this.#malformedReadbacks,
      adaptive: Object.freeze({
        enabled: this.#options.adaptive,
        pressureSamples: this.#pressureSamples,
        budgetChanges: this.#budgetChanges,
        cameraCutBursts: this.#cameraCutBursts,
        throttledFrames: this.#throttledFrames,
        lastPressure: this.#lastPressure,
        budget: this.#budget
      })
    });
  }

  /** Small convergence observation without residency ledgers or latency sorts. */
  refinementState() {
    let pending = 0;
    for (const operation of this.#operations) {
      if (
        operation.state === "queued" ||
        operation.state === "producing-or-reading" ||
        operation.state === "upload-queued" ||
        operation.state === "submitted" ||
        operation.state === "verified"
      ) {
        pending++;
      }
    }
    return { pending, staged: this.#staged, blockedUploads: this.#blockedUploads, error: this.#lastError };
  }

  #readReservationBytes(operation: Operation): number {
    return operation.product.readBytes[operation.demand.pageId]!;
  }

  #makeBudget(scale: number, uploadScale = scale): GeometryPageSchedulerBudgetV1 {
    const bounded = Math.max(0.25, Math.min(1, scale));
    const boundedUpload = Math.max(0.25, Math.min(1, uploadScale));
    const maxConcurrentReads = Math.max(
      this.#options.minConcurrentReads,
      Math.min(this.#options.maxConcurrentReads, Math.ceil(this.#options.maxConcurrentReads * bounded))
    );
    const maxInFlightBytes = Math.max(
      this.#minimumPageBytes,
      this.#options.minInFlightBytes,
      Math.min(this.#options.maxInFlightBytes, Math.floor(this.#options.maxInFlightBytes * bounded))
    );
    const maxUploadBytesPerFrame = Math.max(
      this.#minimumUploadBytes,
      this.#options.minUploadBytesPerFrame,
      Math.min(
        this.#options.maxUploadBytesPerFrame,
        Math.floor(this.#options.maxUploadBytesPerFrame * boundedUpload)
      )
    );
    return Object.freeze({ maxConcurrentReads, maxInFlightBytes, maxUploadBytesPerFrame });
  }

  private dropVerified(operation: Operation): void {
    if (operation.page !== undefined) {
      this.#verifiedBytes -= operation.page.bytes.byteLength + operation.page.queryBytes.byteLength;
      releasePreparedPage(operation.page);
      operation.page = undefined;
    }
  }

  private async produceBatch(
    batch: readonly Operation[],
    nowMs: number,
    transferReadyCredit: (bytes: number) => void
  ): Promise<void> {
    const first = batch[0]!;
    const startedAt = performance.now();
    let pages: readonly GeometryPageProductV1[] = [];
    let failure: unknown;
    const controller = new AbortController();
    const cancel = () => {
      if (batch.every((operation) => operation.controller?.signal.aborted)) {
        controller.abort();
      }
    };
    for (const operation of batch) {
      operation.controller!.signal.addEventListener("abort", cancel, { once: true });
    }
    try {
      const source = first.product.source;
      pages = source.readPages
        ? await source.readPages(
            batch.map((operation) => operation.demand.pageId),
            controller.signal,
            first.demand.currentViewMissing ? 0 : first.demand.predictive ? 2 : 1
          )
        : [await source.readPage(first.demand.pageId, controller.signal)];
      if (pages.length !== batch.length) {
        throw new Error("Geometry batch returned a mismatched page domain");
      }
    } catch (error) {
      failure = error;
    } finally {
      for (const operation of batch) {
        operation.controller!.signal.removeEventListener("abort", cancel);
      }
    }
    for (let index = 0; index < batch.length; index++) {
      await this.produce(batch[index]!, nowMs, pages[index], failure);
      const ready = batch[index]!.page;
      if (ready) transferReadyCredit(ready.bytes.byteLength + ready.queryBytes.byteLength);
    }
    for (const page of pages) {
      if (!batch.some((operation) => operation.page === page)) {
        releasePreparedPage(page);
      }
    }
    this.#readLatencies.push(performance.now() - startedAt);
    if (this.#readLatencies.length > 64) {
      this.#readLatencies.shift();
    }
  }

  private async produce(
    operation: Operation,
    nowMs: number,
    suppliedPage?: GeometryPageProductV1,
    failure?: unknown
  ): Promise<void> {
    try {
      if (failure !== undefined) {
        throw failure;
      }
      if (!suppliedPage) {
        throw new Error("Geometry batch is missing a page");
      }
      const page = snapshotUnverifiedGeometryPageV1(suppliedPage);
      const descriptor = operation.product.source.descriptor;
      const expected = decodeGeometryProductPageRecordV1(descriptor, operation.demand.pageId);
      if (
        page.revision !== descriptor.revision ||
        page.pageId !== operation.demand.pageId ||
        !sameBytes(page.productId, descriptor.productId) ||
        page.bytes.byteLength !== expected.decodedBytes ||
        !sameBytes(page.decodedHash128, expected.decodedHash128)
      )
        throw new Error("page key/size/identity mismatch");
      await verifyGeometryQueryPage(descriptor, page.pageId, page.queryBytes);
      if (!isPageIntegrityPreverifiedV1(page)) {
        if (page.decodedPageHash128?.byteLength !== 16) {
          throw new Error("page integrity digest is missing");
        }
        const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", page.bytes));
        if (!sameBytes(digest.subarray(0, 16), page.decodedPageHash128))
          throw new Error("page integrity hash mismatch");
      }
      if (
        this.#products.get(operation.product.generation) !== operation.product ||
        operation.controller?.signal.aborted
      ) {
        this.#lateResults++;
        operation.state = "failed";
        return;
      }
      operation.page = page;
      this.#verifiedBytes += operation.page.bytes.byteLength + operation.page.queryBytes.byteLength;
      operation.state = "verified";
      operation.state = "upload-queued";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        this.#products.get(operation.product.generation) !== operation.product ||
        operation.controller?.signal.aborted
      ) {
        this.#lateResults++;
        operation.state = "failed";
        return;
      }
      operation.attempts++;
      const deterministic =
        /hash|size|key|profile|corrupt|unsupported|identity|integrity|checksum|crc|layout|non.?finite|domain|invalid|section|offset|header|decode|descriptor|protocol/i.test(
          error instanceof Error ? error.message : String(error)
        );
      if (!deterministic && operation.attempts <= this.#options.maxRetries) {
        this.#lastRetryError = message;
        operation.state = "queued";
        operation.nextRetryAt = nowMs + this.#options.retryBaseDelayMs * 2 ** (operation.attempts - 1);
        this.#retries++;
      } else {
        this.#lastError = message;
        operation.state = "failed";
        this.#failed++;
      }
    }
  }
}

function priority(demand: GeometryPageDemandV1): number {
  return (
    demand.priority +
    (demand.currentViewMissing ? 0x1000000 : 0) +
    (demand.shadow ? 0x800000 : 0) +
    (demand.predictive ? 0x400000 : 0)
  );
}

function publicationRegionsOverlap(
  a: GeometryPagePublicationHintV1,
  b: GeometryPagePublicationHintV1
): boolean {
  for (const left of a.regions) {
    for (const right of b.regions) {
      if (left.assetIndex !== right.assetIndex) continue;
      if (
        left.fullAsset ||
        right.fullAsset ||
        (left.min[0]! <= right.max[0]! &&
          right.min[0]! <= left.max[0]! &&
          left.min[1]! <= right.max[1]! &&
          right.min[1]! <= left.max[1]! &&
          left.min[2]! <= right.max[2]! &&
          right.min[2]! <= left.max[2]!)
      )
        return true;
    }
  }
  return false;
}
function sameBudget(a: GeometryPageSchedulerBudgetV1, b: GeometryPageSchedulerBudgetV1): boolean {
  return (
    a.maxConcurrentReads === b.maxConcurrentReads &&
    a.maxInFlightBytes === b.maxInFlightBytes &&
    a.maxUploadBytesPerFrame === b.maxUploadBytesPerFrame
  );
}
function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
function clampPressure(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1)
    throw new RangeError(`Geometry page scheduler ${label} is invalid`);
  return value;
}
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let index = 0; index < a.byteLength; index++) if (a[index] !== b[index]) return false;
  return true;
}

function percentile(samples: readonly number[], quantile: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * quantile))]!;
}
