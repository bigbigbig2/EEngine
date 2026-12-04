import { GeometryOperationHeap } from "./GeometryOperationHeap.js";
import {
  geometryQueryIndex,
  verifyGeometryQueryPage,
} from "../assets/geometry-product/GeometryQueryProduct.js";
import {
  GeometryPageDemandBatchV1,
  GEOMETRY_PAGE_DEMAND_FLAG_CURRENT_VIEW_MISSING,
  GEOMETRY_PAGE_DEMAND_FLAG_PREDICTIVE,
  GEOMETRY_PAGE_DEMAND_FLAG_RESIDENT_USAGE,
  GEOMETRY_PAGE_DEMAND_FLAG_SHADOW,
  unpackGeometryPageDemandHeaderV1,
  type GeometryPageDemandV1,
} from "./GeometryPageDemandAbiV1.js";
import {
  GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE,
  decodeGeometryProductPageRecordV1,
  isPageIntegrityPreverifiedV1,
  snapshotUnverifiedGeometryPageV1,
  type GeometryProductRevisionSourceV1,
  type GeometryPageLocalityV1,
  type GeometryPageProductV1,
} from "../assets/geometry-product/GeometryProductV1.js";
import { releasePreparedPage } from "../assets/geometry-product/GeometryProductResidentAttributes.js";

const DEFAULT_VIEW_CONSUMER = Object.freeze({});
/**
 * Refinement prefetch bounds. GPU selection requests one missing group page
 * per traversal level, so a fine cut costs one demand round trip per level.
 * A request whose projected error is still several times the target also
 * prefetches up to this many finer levels and pages (breadth first).
 */
const REFINEMENT_PREFETCH_MAX_DEPTH = 2;
/**
 * Locality companions. Each page usually belongs to a different Product, and
 * reads are per Product, so a refill used to issue one transport request per
 * page. When a read starts, queued pages of other Products that sit within
 * this window of it in the same transport object start in the same wave and
 * coalesce downstream into one range request.
 */
// Matches the cooked envelope hole bound: a farther neighbour would become a
// separate request anyway and only bypass priority order.
const LOCALITY_COMPANION_WINDOW_BYTES = 64 * 1024;
const LOCALITY_COMPANION_MAX_PAGES = 48;
const REFINEMENT_PREFETCH_MAX_PAGES = 8;
/** Ordinary frame-time samples kept for the scene's own cadence baseline. */
const FRAME_TIME_HISTORY = 64;
/** Fewer samples than this produce no relative frame pressure. */
const FRAME_TIME_MIN_SAMPLES = 8;
/** A frame slower than this multiple of the recent median is a spike. */
const FRAME_SPIKE_RATIO = 1.5;
/**
 * The per-frame upload option is defined at this cadence. A slower frame
 * receives proportionally more bytes so the per-second supply stays constant,
 * bounded by MAX_FRAME_BUDGET_SCALE and the staged-byte hard cap.
 */
const REFERENCE_FRAME_TIME_MS = 1000 / 60;
const MAX_FRAME_BUDGET_SCALE = 4;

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
  stagePage(page: GeometryPageProductV1, identity: GeometryPageDemandV1): boolean | void | "resident";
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
  readonly payloadBytes?: number;
  readonly metadataBytes?: number;
  readonly metadataRegions?: number;
}

export interface GeometryPublicationSelectionV1 {
  readonly nowMs: number;
  readonly maxWaitMs: number;
  readonly maxDamageUnits?: number;
  readonly maxTriangleWork?: number;
  readonly maxPayloadBytes?: number;
  readonly maxMetadataBytes?: number;
  readonly maxMetadataRegions?: number;
  readonly hint: (generation: number, pageId: number) => GeometryPagePublicationHintV1;
}

export interface GeometryPageSchedulerPressureV1 {
  readonly cameraState?: GeometryPageSchedulerCameraStateV1;
  readonly ioThroughputBytesPerSecond?: number;
  readonly gpuPressure?: number;
  /** Delta time of the ordinary frame that carries this sample. */
  readonly frameTimeMs?: number;
  /**
   * Optional absolute frame target. When omitted, frame pressure measures a
   * spike against the recent median frame time of this scene.
   */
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
  readonly maxStagedBytes?: number;
  /**
   * Upload cap per frame while the camera moves (review 10.17 P2). Each staged
   * page is a queue write the GPU executes outside the frame's command span;
   * motion frames measured 5–12 ms of such work at about 1.8 MiB per frame.
   * Never below one complete page. Default 2 MiB.
   */
  readonly maxMovingUploadBytesPerFrame?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly adaptive?: boolean;
  readonly minConcurrentReads?: number;
  readonly minInFlightBytes?: number;
  readonly minUploadBytesPerFrame?: number;
  readonly targetIoThroughputBytesPerSecond?: number;
  /**
   * Downstream preparation credit. When set, a read starts only if preparation
   * would admit it without queueing, so reads wait here, in priority order,
   * instead of inside downstream credit; released credit pumps again.
   */
  readonly admission?: {
    fits(decodedBytes: number): boolean;
    subscribe(listener: () => void): () => void;
  };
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
  readonly stagedBytes: number;
  readonly peakStagedBytes: number;
  readonly stagingBackpressure: number;
  readonly stageBudgetDeferrals: number;
  readonly allocationWaitP95Ms: number;
  readonly verifiedWaitP95Ms: number;
  readonly publicationWaitP95Ms: number;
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
  /** Predictive finer-level reads created from current-view requests. */
  readonly refinementPrefetches: number;
  /** Pages started together with a neighbouring read of another Product. */
  readonly localityCompanionPages: number;
  /**
   * Current-view pages not yet resident whose projected error is still at
   * least twice the target (demand priority >= 512). Zero means the view has
   * reached "medium" precision even if finer pages are still arriving.
   */
  readonly pendingCoarse: number;
  /** Cumulative read / verified->staged / staged->published waits (difference two samples). */
  readonly waitTotals: Readonly<{
    reads: number;
    readTotalMs: number;
    urgentReads: number;
    urgentReadTotalMs: number;
    verifiedWaits: number;
    verifiedWaitTotalMs: number;
    publicationWaits: number;
    publicationWaitTotalMs: number;
  }>;
  readonly cancelled: number;
  readonly lateResults: number;
  readonly uploadBudgetExhausted: number;
  /** Reads held at this queue because downstream preparation credit was full. */
  readonly admissionDeferrals: number;
  /** Frames whose staging was capped by maxMovingUploadBytesPerFrame. */
  readonly movingUploadCapped: number;
  readonly demandOverflow: number;
  readonly malformedReadbacks: number;
  readonly adaptive: GeometryPageSchedulerAdaptiveEvidenceV1;
}

export interface GeometryPageRegistrationOptionsV1 {
  readonly preparePage?: (page: GeometryPageProductV1) => Promise<void>;
  /** Defaults to scheduler ownership. Use external when Residency owns the source. */
  readonly sourceOwnership?: "scheduler" | "external";
  readonly renderDependencies?: (pageId: number) => readonly number[];
  /** Non-resident pages of finer groups below `pageId`, up to `depth` levels. */
  readonly refinementPages?: (pageId: number, depth: number, limit: number) => readonly number[];
  readonly queryReady?: (pageId: number) => boolean;
}

interface RegisteredProduct {
  readonly pageLocality?: (pageId: number) => GeometryPageLocalityV1 | undefined;
  readonly preparePage?: (page: GeometryPageProductV1) => Promise<void>;
  readonly queryReady?: (pageId: number) => boolean;
  readonly generation: number;
  readonly productTableSlot: number;
  readonly source: GeometryProductRevisionSourceV1;
  readonly pageCount: number;
  readonly readBytes: Uint32Array;
  readonly maximumReadBytes: number;
  readonly maximumUploadBytes: number;
  readonly ownsSource: boolean;
  readonly operations: Map<number, Operation>;
  readonly queued: GeometryOperationHeap<Operation>;
  readonly ready: GeometryOperationHeap<Operation>;
  readonly staged: Set<Operation>;
  readonly renderDependencies?: (pageId: number) => readonly number[];
  /** Non-resident pages of finer groups below `pageId`, up to `depth` levels. */
  readonly refinementPages?: (pageId: number, depth: number, limit: number) => readonly number[];
  readsServed: number;
  uploadsServed: number;
}
interface Operation {
  demand: GeometryPageDemandV1;
  readonly sequence: number;
  readonly product: RegisteredProduct;
  state: GeometryPageOperationStateV1;
  page?: GeometryPageProductV1;
  attempts: number;
  nextRetryAt: number;
  age: number;
  lastSeen: number;
  lastFeedbackFrame: number;
  /** Feedback frame of the last render-dependency refresh (review 10.20). */
  dependencyFrame?: number;
  consumers: number;
  readonly views: Set<object>;
  readonly shadows: Set<object>;
  readonly viewFrames: Map<object, number>;
  readonly shadowFrames: Map<object, number>;
  stagedAt?: number;
  verifiedAt?: number;
  stagedCost?: number;
  allocationBlockedAt?: number;
  prioritySpan: number;
  currentPriority: number;
  previousPriority: number;
  controller?: AbortController;
  readPurpose?: "render" | "query";
  /** Cached render-payload placement; resolved once it is known. */
  locality?: GeometryPageLocalityV1;
  /** Key under which this queued operation is in the locality index. */
  localityKey?: string;
}

/** Delayed CPU demand consumer. It never builds final visible work and never waits for GPU completion. */
export class GeometryPageSchedulerV1 {
  readonly #options: Required<
    Pick<
      GeometryPageSchedulerOptionsV1,
      "maxConcurrentReads" | "maxInFlightBytes" | "maxUploadBytesPerFrame" | "maxStagedBytes" | "maxRetries" | "retryBaseDelayMs"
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
  readonly #submitted = new Set<Operation>();
  readonly #demandBatch = new GeometryPageDemandBatchV1();
  readonly #sources = new GeometryOperationHeap<RegisteredProduct>(
    (left, right) =>
      priority(right.queued.peek()!.demand) - priority(left.queued.peek()!.demand) ||
      left.readsServed - right.readsServed ||
      compareOperation(left.queued.peek()!, right.queued.peek()!),
  );
  readonly #delayed = new GeometryOperationHeap<Operation>(
    (left, right) => left.nextRetryAt - right.nextRetryAt || left.sequence - right.sequence,
  );
  readonly #ready = new GeometryOperationHeap<RegisteredProduct>(
    (left, right) =>
      priority(right.ready.peek()!.demand) - priority(left.ready.peek()!.demand) ||
      left.uploadsServed - right.uploadsServed ||
      compareOperation(left.ready.peek()!, right.ready.peek()!),
  );
  readonly #expiry = new GeometryOperationHeap<Operation>(
    (left, right) => left.lastSeen - right.lastSeen || left.sequence - right.sequence,
  );
  #nextSequence = 0;
  readonly #inFlight = new Set<Promise<void>>();
  #budget: GeometryPageSchedulerBudgetV1;
  #minimumPageBytes = 0;
  #minimumUploadBytes = 0;
  #clock = 0;
  readonly #viewEpochs = new Map<object, number>();
  readonly #viewOperations = new Map<object, Set<Operation>>();
  readonly #shadowOperations = new Map<object, Set<Operation>>();
  readonly #contextWorlds = new Map<object, object>();
  readonly #worldOperations = new Map<
    object,
    { operations: Map<Operation, number>; staged: Set<Operation> }
  >();
  #feedbackFrame = 0;
  #ingestFrame = 0;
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
  readonly #verifiedWaits: number[] = [];
  readonly #publicationWaits: number[] = [];
  readonly #allocationWaits: number[] = [];
  /** Cumulative sums so a measurement can difference two evidence samples. */
  readonly #waitTotals = {
    reads: 0,
    readTotalMs: 0,
    urgentReads: 0,
    urgentReadTotalMs: 0,
    verifiedWaits: 0,
    verifiedWaitTotalMs: 0,
    publicationWaits: 0,
    publicationWaitTotalMs: 0,
  };
  #stagedBytes = 0;
  #peakStagedBytes = 0;
  #stagingBackpressure = 0;
  #stageBudgetDeferrals = 0;
  #peakInFlightBytes = 0;
  #retries = 0;
  #refinementPrefetches = 0;
  #localityCompanionPages = 0;
  /** Queued operations by transport object, for locality companions. */
  readonly #localityIndex = new Map<string, Set<Operation>>();
  #cancelled = 0;
  #lateResults = 0;
  #uploadBudgetExhausted = 0;
  #admissionDeferrals = 0;
  #maxMovingUploadBytesPerFrame: number;
  /** Frames whose staging was capped by the moving upload budget. */
  #movingUploadCapped = 0;
  /** Bytes started during the current pump: preparation acquires them asynchronously. */
  #admittedThisPump = 0;
  readonly #admission: GeometryPageSchedulerOptionsV1["admission"];
  #demandOverflow = 0;
  #malformedReadbacks = 0;
  #pressureSamples = 0;
  #budgetChanges = 0;
  #cameraCutBursts = 0;
  #throttledFrames = 0;
  #readScale = 1;
  #uploadScale = 1;
  // Recent ordinary frame times. Frame pressure is a spike relative to this
  // scene's own steady cadence, not to an absolute 60 Hz target.
  readonly #frameTimes = new Float64Array(FRAME_TIME_HISTORY);
  readonly #frameTimeScratch = new Float64Array(FRAME_TIME_HISTORY);
  #frameTimeCount = 0;
  #frameTimeCursor = 0;
  #lastFrameTimeMs = REFERENCE_FRAME_TIME_MS;
  #lastPressure: GeometryPageSchedulerAdaptiveEvidenceV1["lastPressure"] = Object.freeze({
    cameraState: "moving",
    gpuPressure: 0,
    framePressure: 0,
    ioPressure: 0,
  });

  constructor(options: GeometryPageSchedulerOptionsV1) {
    this.#admission = options.admission;
    if (options.admission) {
      const scheduler = new WeakRef(this);
      const unsubscribe = options.admission.subscribe(() => {
        const live = scheduler.deref();
        if (!live) {
          unsubscribe();
        } else {
          live.pump(live.#clock);
        }
      });
    }
    const maxUploadBytesPerFrame = options.maxUploadBytesPerFrame ?? 8 * 1024 * 1024;
    const maxMovingUploadBytesPerFrame = options.maxMovingUploadBytesPerFrame ?? 2 * 1024 * 1024;
    if (!Number.isSafeInteger(maxMovingUploadBytesPerFrame) || maxMovingUploadBytesPerFrame <= 0) {
      throw new RangeError("Geometry moving upload budget must be a positive integer");
    }
    this.#maxMovingUploadBytesPerFrame = maxMovingUploadBytesPerFrame;
    const maxStagedBytes = options.maxStagedBytes ?? maxUploadBytesPerFrame * 2;
    if (!Number.isSafeInteger(maxStagedBytes) || maxStagedBytes < maxUploadBytesPerFrame) {
      throw new RangeError("Geometry staged budget must admit one complete upload budget");
    }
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
      maxStagedBytes,
      maxRetries,
      retryBaseDelayMs,
      adaptive,
      minConcurrentReads,
      minInFlightBytes,
      minUploadBytesPerFrame,
      targetIoThroughputBytesPerSecond,
      maxReadBatchPages,
    });
    this.#budget = this.#makeBudget(1);
  }

  registerProduct(
    productTableSlot: number,
    generation: number,
    source: GeometryProductRevisionSourceV1,
    options: GeometryPageRegistrationOptionsV1 = {},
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
      queued: new GeometryOperationHeap<Operation>(compareOperation),
      ready: new GeometryOperationHeap<Operation>(compareOperation),
      staged: new Set(),
      renderDependencies: options.renderDependencies,
      refinementPages: options.refinementPages,
      pageLocality: source.pageLocality === undefined ? undefined : (pageId: number) => source.pageLocality!(pageId),
      queryReady: options.queryReady,
      preparePage: options.preparePage,
      readsServed: 0,
      uploadsServed: 0,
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
      if (operation.state === "resident") this.#resident--;
      if (operation.state === "submitted") this.#staged--;
      operation.state = "failed";
      this.deactivate(operation);
      this.#cancelled++;
    }
    product.operations.clear();
    this.#products.delete(generation);
    this.#minimumPageBytes = [...this.#products.values()].reduce(
      (max, candidate) => Math.max(max, candidate.maximumReadBytes),
      0,
    );
    this.#minimumUploadBytes = [...this.#products.values()].reduce(
      (max, candidate) => Math.max(max, candidate.maximumUploadBytes),
      0,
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
    const targetFrameTimeMs = pressure.targetFrameTimeMs;
    if (targetFrameTimeMs !== undefined && (!Number.isFinite(targetFrameTimeMs) || targetFrameTimeMs <= 0)) {
      throw new RangeError("Geometry page scheduler target frame time is invalid");
    }
    const frameTimeMs = pressure.frameTimeMs;
    if (frameTimeMs !== undefined && (!Number.isFinite(frameTimeMs) || frameTimeMs < 0)) {
      throw new RangeError("Geometry page scheduler frame time is invalid");
    }
    let framePressure = 0;
    if (frameTimeMs !== undefined) {
      if (targetFrameTimeMs !== undefined) {
        framePressure = clamp01((frameTimeMs / targetFrameTimeMs - 1) / 0.75);
      } else {
        // A scene that is steadily slower than 60 Hz is not under streaming
        // pressure. Only a spike against its own recent cadence throttles.
        const baseline = this.#frameTimeBaseline();
        if (baseline > 0) {
          framePressure = clamp01((frameTimeMs / baseline - FRAME_SPIKE_RATIO) / 0.75);
        }
        this.#recordFrameTime(frameTimeMs);
      }
      if (frameTimeMs > 0) {
        this.#lastFrameTimeMs = frameTimeMs;
      }
    }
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
      if (!this.#options.adaptive) {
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
  ingestDemandReadback(
    bytes: ArrayBuffer | Uint8Array,
    nowMs = 0,
    frameIndex = this.#feedbackFrame,
    consumer: object = DEFAULT_VIEW_CONSUMER,
  ): GeometryPageDemandBatchV1 {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    try {
      const header = unpackGeometryPageDemandHeaderV1(view);
      if (header.overflow !== 0 || header.usageOverflow !== 0) this.#demandOverflow++;
      this.#feedbackFrame = Math.max(this.#feedbackFrame, frameIndex);
      this.#ingestFrame = frameIndex;
      this.#demandBatch.decodeRecords(view, header);
      this.ingestDemandBatch(this.#demandBatch, nowMs, undefined, consumer);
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
    records?: readonly GeometryPageDemandV1[],
    consumer: object = DEFAULT_VIEW_CONSUMER,
  ): void {
    this.#clock = Math.max(this.#clock, nowMs);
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
      if ((words[at + 3]! & (1 << 16)) !== 0 && this.#ingestFrame < (this.#viewEpochs.get(consumer) ?? 0)) {
        this.#stale++;
        continue;
      }
      const existing = product.operations.get(pageId);
      if (existing && !records && existing.state !== "resident" && existing.state !== "retiring") {
        // Fast path (review 10.20): a pending page re-requested with no new
        // flag or consumer only refreshes liveness and, when it grew, its
        // priority. Each GPU readback repeats ~5.7k pending pages on Zorah;
        // a materialized record and full re-index for each cost ~165 ms/s.
        // Readback records carry no query flag; flags come from the packed word.
        const packed = words[at + 3]!;
        const viewMissing = (packed & GEOMETRY_PAGE_DEMAND_FLAG_CURRENT_VIEW_MISSING) !== 0;
        const shadow = (packed & GEOMETRY_PAGE_DEMAND_FLAG_SHADOW) !== 0;
        const predictive = (packed & GEOMETRY_PAGE_DEMAND_FLAG_PREDICTIVE) !== 0;
        const consumers = (viewMissing ? 1 : 0) | (shadow ? 2 : 0) | (predictive ? 8 : 0);
        const demand = existing.demand;
        if (
          (existing.consumers | consumers) === existing.consumers &&
          (demand.currentViewMissing || !viewMissing) &&
          (demand.shadow || !shadow) &&
          (!demand.predictive || predictive)
        ) {
          const merged = this.updatePriority(existing, packed & 0xffff, nowMs);
          existing.age++;
          existing.lastSeen = nowMs;
          existing.lastFeedbackFrame = this.#feedbackFrame;
          if (viewMissing) {
            this.trackView(existing, consumer);
          }
          if (shadow) {
            this.trackView(existing, consumer, true);
          }
          if (merged !== demand.priority) {
            // A queued page's projected error grows as the camera approaches:
            // only its own priority heap reorders (half of all re-sightings).
            existing.demand = { ...demand, priority: merged };
            this.#reprioritize(existing);
          }
          this.#touchExpiry(existing);
          // Expiry needs 2 s and 2 feedback frames unseen, so dependencies of
          // an unchanged pending page are refreshed every 8 feedback frames.
          if (this.#feedbackFrame - (existing.dependencyFrame ?? -Infinity) >= DEPENDENCY_REFRESH_FRAMES) {
            this.addRenderDependencies(existing, consumer, RESIGHTED[(viewMissing ? 1 : 0) | (shadow ? 2 : 0)]!);
          }
          continue;
        }
      }
      if (existing) {
        if (existing.state === "resident" || existing.state === "retiring") {
          existing.consumers = 0;
          existing.demand = {
            ...existing.demand,
            currentViewMissing: false,
            shadow: false,
            query: false,
            predictive: false,
          };
        }
        existing.age++;
        existing.lastSeen = nowMs;
        existing.lastFeedbackFrame = this.#feedbackFrame;
        const next = records?.[index] ?? batch.materialize(index);
        if (existing.state === "resident" && next.query && product.queryReady?.(pageId) === false) {
          existing.state = "queued";
          existing.nextRetryAt = nowMs;
          this.#resident--;
          this.#operations.add(existing);
        }
        existing.consumers |= demandConsumers(next);
        if (next.currentViewMissing) this.trackView(existing, consumer);
        if (next.shadow) this.trackView(existing, consumer, true);
        existing.demand = {
          ...existing.demand,
          priority: this.updatePriority(existing, next.priority, nowMs),
          currentViewMissing: existing.demand.currentViewMissing || next.currentViewMissing,
          shadow: existing.demand.shadow || next.shadow,
          query: existing.demand.query || next.query,
          predictive: existing.demand.predictive && next.predictive,
        };
        this.indexOperation(existing);
        this.addRenderDependencies(existing, consumer, next);
        continue;
      }
      const operation: Operation = {
        sequence: this.#nextSequence++,
        demand: records?.[index] ?? batch.materialize(index),
        product,
        state: "queued",
        attempts: 0,
        nextRetryAt: nowMs,
        age: 0,
        lastSeen: nowMs,
        lastFeedbackFrame: this.#feedbackFrame,
        consumers: demandConsumers(records?.[index] ?? batch.materialize(index)),
        views: new Set(),
        shadows: new Set(),
        viewFrames: new Map(),
        shadowFrames: new Map(),
        prioritySpan: Math.floor(nowMs / 2000),
        currentPriority: (records?.[index] ?? batch.materialize(index)).priority,
        previousPriority: 0,
      };
      product.operations.set(pageId, operation);
      this.#operations.add(operation);
      if (operation.demand.currentViewMissing) this.trackView(operation, consumer);
      if (operation.demand.shadow) this.trackView(operation, consumer, true);
      this.indexOperation(operation);
      this.addRenderDependencies(operation, consumer, operation.demand);
      this.addRefinementPrefetch(operation);
    }
    this.pump(nowMs);
  }

  private addRenderDependencies(
    operation: Operation,
    consumer: object,
    demand: Pick<GeometryPageDemandV1, "currentViewMissing" | "shadow">,
  ): void {
    operation.dependencyFrame = this.#feedbackFrame;
    if (operation.demand.query && !operation.demand.currentViewMissing && !operation.demand.shadow) return;
    const product = operation.product;
    for (const dependency of product.renderDependencies?.(operation.demand.pageId) ?? []) {
      const existing = product.operations.get(dependency);
      if (existing) {
        existing.lastSeen = operation.lastSeen;
        existing.lastFeedbackFrame = operation.lastFeedbackFrame;
        for (const view of operation.views)
          this.trackView(existing, view, false, operation.viewFrames.get(view));
        for (const shadow of operation.shadows)
          this.trackView(existing, shadow, true, operation.shadowFrames.get(shadow));
        if (demand.currentViewMissing) this.trackView(existing, consumer);
        if (demand.shadow) this.trackView(existing, consumer, true);
        if (
          (existing.consumers | operation.consumers) === existing.consumers &&
          (existing.demand.currentViewMissing || !operation.demand.currentViewMissing) &&
          (existing.demand.shadow || !operation.demand.shadow)
        ) {
          // Only liveness changed: no scheduling key moved (review 10.20).
          this.#touchExpiry(existing);
          continue;
        }
        existing.consumers |= operation.consumers;
        existing.demand = {
          ...existing.demand,
          currentViewMissing: existing.demand.currentViewMissing || operation.demand.currentViewMissing,
          shadow: existing.demand.shadow || operation.demand.shadow,
        };
        this.indexOperation(existing);
        continue;
      }
      const ancestor: Operation = {
        ...operation,
        sequence: this.#nextSequence++,
        state: "queued",
        page: undefined,
        controller: undefined,
        views: new Set(),
        shadows: new Set(),
        viewFrames: new Map(),
        shadowFrames: new Map(),
        stagedAt: undefined,
        verifiedAt: undefined,
        stagedCost: undefined,
        allocationBlockedAt: undefined,
        prioritySpan: Math.floor(this.#clock / 2000),
        currentPriority: 0xffff,
        previousPriority: 0,
        attempts: 0,
        demand: { ...operation.demand, pageId: dependency, priority: 0xffff },
        age: operation.age + 1,
      };
      product.operations.set(dependency, ancestor);
      this.#operations.add(ancestor);
      for (const view of operation.views) this.trackView(ancestor, view);
      for (const shadow of operation.shadows) this.trackView(ancestor, shadow, true);
      if (demand.currentViewMissing) this.trackView(ancestor, consumer);
      if (demand.shadow) this.trackView(ancestor, consumer, true);
      this.indexOperation(ancestor);
    }
  }

  /**
   * Requests the finer descendants of a newly missing current-view page as
   * predictive reads. Demand priority is ceil(error / target * 256) and the
   * projected error roughly halves per level, so a ratio r still needs about
   * ceil(log2 r) - 1 levels below the requested page. Prefetches rank below
   * every current-view read, never batch with them, are category 0 for
   * residency bids (they cannot evict live pages), and expire like any
   * unconfirmed request. A later real demand merges into the same operation.
   */
  private addRefinementPrefetch(operation: Operation): void {
    const demand = operation.demand;
    const product = operation.product;
    if (!demand.currentViewMissing || demand.query || demand.predictive || !product.refinementPages) {
      return;
    }
    const ratio = demand.priority / 256;
    const depth = Math.min(REFINEMENT_PREFETCH_MAX_DEPTH, Math.ceil(Math.log2(Math.max(1, ratio))) - 1);
    if (depth < 1) {
      return;
    }
    const childPriority = Math.max(1, demand.priority >> 1);
    for (const pageId of product.refinementPages(demand.pageId, depth, REFINEMENT_PREFETCH_MAX_PAGES)) {
      if (product.operations.has(pageId)) {
        continue;
      }
      const prefetch: Operation = {
        ...operation,
        sequence: this.#nextSequence++,
        state: "queued",
        page: undefined,
        controller: undefined,
        consumers: 8,
        views: new Set(),
        shadows: new Set(),
        viewFrames: new Map(),
        shadowFrames: new Map(),
        stagedAt: undefined,
        verifiedAt: undefined,
        stagedCost: undefined,
        allocationBlockedAt: undefined,
        prioritySpan: Math.floor(this.#clock / 2000),
        currentPriority: childPriority,
        previousPriority: 0,
        attempts: 0,
        nextRetryAt: this.#clock,
        demand: {
          ...demand,
          pageId,
          priority: childPriority,
          currentViewMissing: false,
          shadow: false,
          predictive: true
        },
        age: 0
      };
      product.operations.set(pageId, prefetch);
      this.#operations.add(prefetch);
      this.indexOperation(prefetch);
      this.#refinementPrefetches++;
    }
  }

  /** Withdraw only main-view intent; shadow/shared work survives a camera cut. */
  withdrawQueryPages(generation: number, pageIds: readonly number[]): void {
    const product = this.#products.get(generation);
    if (!product) return;
    for (const pageId of pageIds) {
      const operation = product.operations.get(pageId);
      if (!operation) continue;
      operation.consumers &= ~4;
      operation.demand = { ...operation.demand, query: false };
      this.indexOperation(operation);
      // Submitted payloads have already transferred to residency. Complete the
      // transaction, then let ordinary leaf-first eviction reclaim them.
      if (operation.consumers !== 0 || operation.state === "resident" || operation.state === "submitted")
        continue;
      operation.controller?.abort();
      this.dropVerified(operation);
      product.operations.delete(pageId);
      this.deactivate(operation);
      this.#cancelled++;
    }
  }

  beginViewEpoch(frameIndex: number, consumer: object = DEFAULT_VIEW_CONSUMER): void {
    this.#viewEpochs.set(consumer, Math.max(this.#viewEpochs.get(consumer) ?? 0, frameIndex));
    const operations = this.#viewOperations.get(consumer);
    if (!operations) return;
    for (const operation of [...operations]) {
      this.untrackView(operation, consumer);
      if (operation.views.size > 0) continue;
      if ((operation.consumers & 1) === 0 || operation.state === "submitted") continue;
      operation.consumers &= ~1;
      if (operation.consumers !== 0) {
        operation.demand = { ...operation.demand, currentViewMissing: false };
        this.indexOperation(operation);
        continue;
      }
      operation.controller?.abort();
      this.dropVerified(operation);
      operation.product.operations.delete(operation.demand.pageId);
      this.deactivate(operation);
      this.#cancelled++;
    }
  }

  releaseView(consumer: object): void {
    this.beginViewEpoch(Number.MAX_SAFE_INTEGER, consumer);
    this.#viewEpochs.delete(consumer);
    this.#viewOperations.delete(consumer);
    this.#contextWorlds.delete(consumer);
  }

  /** Only a fully accepted frozen cycle can prove that an older request is no
   * longer needed. A full ring or a long frame is not evidence of cancellation. */
  finishDemandSnapshot(consumer: object, frame: number, shadow: boolean): void {
    const directory = shadow ? this.#shadowOperations : this.#viewOperations;
    for (const operation of [...(directory.get(consumer) ?? [])]) {
      const frames = shadow ? operation.shadowFrames : operation.viewFrames;
      if ((frames.get(consumer) ?? -1) >= frame) continue;
      this.untrackView(operation, consumer, shadow);
      if ((shadow ? operation.shadows : operation.views).size > 0) continue;
      operation.consumers &= ~(shadow ? 2 : 1);
      operation.demand = {
        ...operation.demand,
        ...(shadow ? { shadow: false } : { currentViewMissing: false }),
      };
      if (operation.consumers !== 0 || operation.state === "submitted") {
        this.indexOperation(operation);
        continue;
      }
      operation.controller?.abort();
      this.dropVerified(operation);
      operation.product.operations.delete(operation.demand.pageId);
      this.deactivate(operation);
      this.#cancelled++;
    }
  }

  releaseShadow(consumer: object): void {
    const operations = this.#shadowOperations.get(consumer);
    if (!operations) {
      this.#contextWorlds.delete(consumer);
      return;
    }
    for (const operation of [...operations]) {
      this.untrackView(operation, consumer, true);
      if (operation.shadows.size > 0) continue;
      operation.consumers &= ~2;
      operation.demand = { ...operation.demand, shadow: false };
      this.indexOperation(operation);
      if (operation.consumers !== 0 || operation.state === "submitted") continue;
      operation.controller?.abort();
      this.dropVerified(operation);
      operation.product.operations.delete(operation.demand.pageId);
      this.deactivate(operation);
      this.#cancelled++;
    }
    this.#shadowOperations.delete(consumer);
    this.#contextWorlds.delete(consumer);
  }

  registerContextWorld(consumer: object, world: object): void {
    const previous = this.#contextWorlds.get(consumer);
    if (previous !== undefined && previous !== world)
      throw new Error("Geometry demand context changed worlds");
    if (previous === world) return;
    this.#contextWorlds.set(consumer, world);
    for (const directory of [this.#viewOperations, this.#shadowOperations]) {
      for (const operation of directory.get(consumer) ?? []) this.trackWorld(operation, world);
    }
  }

  refinementStateForWorld(world: object) {
    const state = this.#worldOperations.get(world);
    return {
      pending: state?.operations.size ?? 0,
      staged: state?.staged.size ?? 0,
      blockedUploads: this.#blockedUploads,
      error: this.#lastError,
    };
  }

  /** Advances retry eligibility without requiring a new GPU demand record. */
  tick(nowMs = 0, pressure?: GeometryPageSchedulerPressureV1): void {
    if (!Number.isFinite(nowMs) || nowMs < 0)
      throw new RangeError("Geometry page scheduler time must be non-negative");
    this.#clock = Math.max(this.#clock, nowMs);
    for (;;) {
      const operation = this.#expiry.peek();
      if (
        !operation ||
        nowMs - operation.lastSeen <= 2000 ||
        this.#feedbackFrame - operation.lastFeedbackFrame <= 2
      )
        break;
      this.#expiry.pop();
      operation.controller?.abort();
      this.dropVerified(operation);
      operation.product.operations.delete(operation.demand.pageId);
      this.deactivate(operation);
      this.#cancelled++;
    }
    if (pressure !== undefined) this.setPressure(pressure);
    this.pump(nowMs);
  }

  pump(nowMs = 0): void {
    nowMs = Math.max(nowMs, this.#clock);
    this.#clock = Math.max(this.#clock, nowMs);
    while (this.#delayed.peek() && this.#delayed.peek()!.nextRetryAt <= nowMs) {
      const due = this.#delayed.pop()!;
      this.indexOperation(due);
    }
    this.#admittedThisPump = 0;
    while (this.#inFlight.size < this.#budget.maxConcurrentReads) {
      const product = this.#sources.peek();
      if (!product) break;
      const operation = product.queued.peek()!;
      if (!this.#admits(this.#readReservationBytes(operation))) {
        this.#admissionDeferrals++;
        break;
      }
      const batch: Operation[] = [];
      let bytes = 0;
      while (product.queued.size > 0 && batch.length < this.#options.maxReadBatchPages) {
        const candidate = product.queued.peek()!;
        if (
          batch.length > 0 &&
          (!product.source.readPages ||
            candidate.demand.currentViewMissing !== operation.demand.currentViewMissing ||
            candidate.demand.shadow !== operation.demand.shadow ||
            candidate.demand.query !== operation.demand.query ||
            candidate.demand.predictive !== operation.demand.predictive ||
            urgentDemand(candidate.demand) !== urgentDemand(operation.demand))
        )
          break;
        const nextBytes = this.#readReservationBytes(candidate);
        if (this.#inFlightBytes + this.#verifiedBytes + bytes + nextBytes > this.#budget.maxInFlightBytes)
          break;
        if (batch.length > 0 && !this.#admits(bytes + nextBytes)) {
          break;
        }
        product.queued.pop();
        batch.push(candidate);
        bytes += nextBytes;
      }
      this.refreshSource(product);
      if (batch.length === 0) break;
      this.#admittedThisPump += bytes;
      this.#startRead(batch, bytes, nowMs);
      this.#startLocalityCompanions(batch, nowMs);
    }
  }

  /** Starts one per-Product read whose pages were already dequeued. */
  #startRead(batch: Operation[], bytes: number, nowMs: number): void {
    {
      for (const member of batch) {
        member.readPurpose = member.demand.query ? "query" : "render";
        member.state = "producing-or-reading";
        member.controller = new AbortController();
        this.indexOperation(member);
      }
      const product = batch[0]!.product;
      product.readsServed += batch.length;
      this.refreshSource(product);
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
        },
      );
    }
  }

  /**
   * Starts queued pages of other Products that sit next to `anchor`'s pages in
   * the same transport object, in this same wave. Each Product still gets its
   * own read; the shared cooked frontier then fetches the neighbours with one
   * coalesced range. Companions keep the anchor's urgency class and stay
   * within the in-flight byte budget; they may exceed the read-slot count.
   */
  #startLocalityCompanions(anchor: readonly Operation[], nowMs: number): void {
    const first = anchor[0]!;
    const spans = new Map<string, { min: number; max: number }>();
    for (const operation of anchor) {
      const locality = operation.locality;
      if (!locality) {
        continue;
      }
      const span = spans.get(locality.key);
      if (span) {
        span.min = Math.min(span.min, locality.offset);
        span.max = Math.max(span.max, locality.offset + locality.bytes);
      } else {
        spans.set(locality.key, { min: locality.offset, max: locality.offset + locality.bytes });
      }
    }
    if (spans.size === 0) {
      return;
    }
    const byProduct = new Map<RegisteredProduct, Operation[]>();
    let pages = 0;
    let bytes = 0;
    collect: for (const [key, span] of spans) {
      const candidates = this.#localityIndex.get(key);
      if (!candidates) {
        continue;
      }
      for (const operation of candidates) {
        if (pages >= LOCALITY_COMPANION_MAX_PAGES) {
          break collect;
        }
        const locality = operation.locality!;
        if (
          locality.offset + locality.bytes < span.min - LOCALITY_COMPANION_WINDOW_BYTES ||
          locality.offset > span.max + LOCALITY_COMPANION_WINDOW_BYTES ||
          !operation.product.source.readPages ||
          operation.demand.currentViewMissing !== first.demand.currentViewMissing ||
          operation.demand.shadow !== first.demand.shadow ||
          operation.demand.query !== first.demand.query ||
          operation.demand.predictive !== first.demand.predictive ||
          urgentDemand(operation.demand) !== urgentDemand(first.demand)
        ) {
          continue;
        }
        const nextBytes = this.#readReservationBytes(operation);
        if (
          this.#inFlightBytes + this.#verifiedBytes + bytes + nextBytes > this.#budget.maxInFlightBytes ||
          !this.#admits(bytes + nextBytes)
        ) {
          break collect;
        }
        let list = byProduct.get(operation.product);
        if (!list) {
          list = [];
          byProduct.set(operation.product, list);
        }
        list.push(operation);
        pages++;
        bytes += nextBytes;
      }
    }
    // Start after collection: starting a read changes the locality index.
    for (const [product, operations] of byProduct) {
      for (let index = 0; index < operations.length; index += this.#options.maxReadBatchPages) {
        const batch = operations.slice(index, index + this.#options.maxReadBatchPages);
        let batchBytes = 0;
        for (const operation of batch) {
          product.queued.delete(operation);
          batchBytes += this.#readReservationBytes(operation);
        }
        this.#localityCompanionPages += batch.length;
        this.#admittedThisPump += batchBytes;
        this.#startRead(batch, batchBytes, nowMs);
      }
      this.refreshSource(product);
    }
  }

  /** Adds a ready-to-read queued render operation to the locality index. */
  #indexLocality(operation: Operation): void {
    if (operation.demand.query) {
      return;
    }
    const pageLocality = operation.product.pageLocality;
    if (!pageLocality) {
      return;
    }
    // Placement may become known later (locator page arrives); retry then.
    operation.locality ??= pageLocality(operation.demand.pageId);
    const locality = operation.locality;
    if (!locality) {
      return;
    }
    let operations = this.#localityIndex.get(locality.key);
    if (!operations) {
      operations = new Set();
      this.#localityIndex.set(locality.key, operations);
    }
    operations.add(operation);
    operation.localityKey = locality.key;
  }

  #unindexLocality(operation: Operation): void {
    const key = operation.localityKey;
    if (key === undefined) {
      return;
    }
    operation.localityKey = undefined;
    const operations = this.#localityIndex.get(key);
    if (!operations) {
      return;
    }
    operations.delete(operation);
    if (operations.size === 0) {
      this.#localityIndex.delete(key);
    }
  }

  async drainReads(): Promise<void> {
    while (this.#inFlight.size > 0) {
      await Promise.all([...this.#inFlight]);
    }
  }

  drainStageBudget(sink: GeometryPageUploadSinkV1, availableBytes?: number, cpuBudgetMs = Infinity): number {
    this.#blockedUploads = 0;
    // The budget is a per-second supply expressed at the reference cadence.
    // A slower ordinary frame stages proportionally more, so low frame rate
    // does not also lower streaming bandwidth. The staged cap stays hard.
    // While the camera moves, a slow frame is usually slow because of this
    // streaming work; scaling the budget by its dt would feed back. Keep the
    // per-frame budget then and scale only stable/cut frames.
    const frameScale =
      this.#lastPressure.cameraState === "moving"
        ? 1
        : Math.min(MAX_FRAME_BUDGET_SCALE, Math.max(1, this.#lastFrameTimeMs / REFERENCE_FRAME_TIME_MS));
    let remaining = Math.min(this.#options.maxStagedBytes, Math.floor(this.#budget.maxUploadBytesPerFrame * frameScale));
    if (this.#lastPressure.cameraState === "moving") {
      const cap = Math.max(this.#minimumUploadBytes, this.#maxMovingUploadBytesPerFrame);
      if (cap < remaining) {
        remaining = cap;
        this.#movingUploadCapped++;
      }
    }
    let stageCredit = availableBytes ?? this.#options.maxStagedBytes;
    let uploaded = 0;
    // Pop only live ready records; blocked records return after this bounded
    // attempt so one allocation failure cannot spin or hide other products.
    const deferred: Operation[] = [];
    const attempts = this.#operations.size;
    const started = performance.now();
    try {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (uploaded > 0 && cpuBudgetMs !== Infinity && performance.now() - started >= cpuBudgetMs) {
          this.#stageBudgetDeferrals++;
          break;
        }
        const product = this.#ready.peek();
        if (!product) break;
        const operation = product.ready.pop()!;
        this.refreshReady(product);
        deferred.push(operation);
        const page = operation.page!;
        const cost = sink.uploadCost?.(page, operation.demand) ?? page.bytes.byteLength;
        if (!Number.isSafeInteger(cost) || cost < 0 || cost > this.#options.maxUploadBytesPerFrame) {
          this.#lastError = "Geometry page expanded upload exceeds the hard per-frame budget";
          throw new RangeError(this.#lastError);
        }
        if (this.#stagedBytes + cost > this.#options.maxStagedBytes || cost > stageCredit) {
          this.#stagingBackpressure++;
          continue;
        }
        // One indivisible page may exceed the adaptive target, never the hard cap.
        if (cost > remaining && uploaded !== 0) {
          this.#uploadBudgetExhausted++;
          this.#stageBudgetDeferrals++;
          continue;
        }
        const staged = sink.stagePage(page, operation.demand);
        if (staged === false) {
          operation.allocationBlockedAt ??= performance.now();
          this.#blockedUploads++;
          this.#uploadBudgetExhausted++;
          continue;
        }
        if (staged === "resident") {
          this.dropVerified(operation);
          operation.state = "resident";
          this.deactivate(operation);
          this.#resident++;
          continue;
        }
        // Staged, not resident: the address table only advances through a committed
        // frame publication, so the payload stays hidden until then.
        operation.state = "submitted";
        operation.stagedAt = performance.now();
        if (operation.allocationBlockedAt !== undefined) {
          this.#allocationWaits.push(operation.stagedAt - operation.allocationBlockedAt);
          if (this.#allocationWaits.length > 64) {
            this.#allocationWaits.shift();
          }
          operation.allocationBlockedAt = undefined;
        }
        operation.stagedCost = cost;
        this.#stagedBytes += cost;
        this.#peakStagedBytes = Math.max(this.#peakStagedBytes, this.#stagedBytes);
        const verifiedWait = Math.max(0, operation.stagedAt - (operation.verifiedAt ?? operation.stagedAt));
        this.#verifiedWaits.push(verifiedWait);
        this.#waitTotals.verifiedWaits++;
        this.#waitTotals.verifiedWaitTotalMs += verifiedWait;
        if (this.#verifiedWaits.length > 64) {
          this.#verifiedWaits.shift();
        }
        this.indexOperation(operation);
        this.dropVerified(operation);
        operation.product.uploadsServed++;
        this.refreshReady(operation.product);
        this.#staged++;
        this.#uploadedBytes += cost;
        uploaded += cost;
        remaining -= cost;
        stageCredit -= cost;
      }
    } finally {
      for (const operation of deferred)
        if (operation.state === "upload-queued" && this.#operations.has(operation)) {
          operation.product.ready.update(operation);
          this.refreshReady(operation.product);
        }
    }
    this.pump(0);
    return uploaded;
  }

  /** Bounded publication candidates in the order the frame should commit them.
   * Unselected staged pages keep their state and are offered again next frame. */
  selectPublicationCandidates(
    maxPages: number,
    selection?: GeometryPublicationSelectionV1,
  ): readonly GeometryPagePublicationBatchV1[] {
    if (!Number.isInteger(maxPages) || maxPages < 1) {
      throw new RangeError("Geometry page publication budget must be a positive integer");
    }
    for (const limit of [selection?.maxPayloadBytes, selection?.maxMetadataBytes, selection?.maxMetadataRegions]) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
        throw new RangeError("Geometry publication byte/region targets must be positive integers");
      }
    }
    const ranked: Operation[] = [];
    for (const operation of this.#submitted) ranked.push(operation);
    const expired = (operation: Operation): boolean =>
      selection !== undefined &&
      selection.nowMs - (operation.stagedAt ?? selection.nowMs) >= selection.maxWaitMs;
    ranked.sort(
      (a, b) =>
        Number(expired(b)) - Number(expired(a)) ||
        (expired(a) ? (a.stagedAt ?? 0) - (b.stagedAt ?? 0) : 0) ||
        priority(b.demand) + b.age - priority(a.demand) - a.age ||
        a.product.generation - b.product.generation,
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
    let payloadBytes = 0;
    let metadataBytes = 0;
    let metadataRegions = 0;
    const selectedHints: { generation: number; hint: GeometryPagePublicationHintV1 }[] = [];
    for (const operation of ranked) {
      if (count >= maxPages) break;
      if (selection !== undefined) {
        const next = hint(operation);
        const overlaps = selectedHints.some(
          (selected) =>
            selected.generation === operation.product.generation &&
            publicationRegionsOverlap(selected.hint, next),
        );
        const extraDamage = overlaps ? 0 : next.damageUnits;
        const nextTriangles = next.triangleCount * Math.max(1, next.damageUnits);
        const nextPayload = next.payloadBytes ?? operation.stagedCost ?? 0;
        const nextMetadata = next.metadataBytes ?? 0;
        const nextRegions = next.metadataRegions ?? 0;
        // At least one indivisible page progresses, including an over-budget page.
        if (
          count > 0 &&
          ((selection.maxDamageUnits !== undefined && damage + extraDamage > selection.maxDamageUnits) ||
            (selection.maxTriangleWork !== undefined &&
              triangleWork + nextTriangles > selection.maxTriangleWork) ||
            (selection.maxPayloadBytes !== undefined && payloadBytes + nextPayload > selection.maxPayloadBytes) ||
            (selection.maxMetadataBytes !== undefined && metadataBytes + nextMetadata > selection.maxMetadataBytes) ||
            (selection.maxMetadataRegions !== undefined && metadataRegions + nextRegions > selection.maxMetadataRegions))
        )
          continue;
        damage += extraDamage;
        triangleWork += nextTriangles;
        payloadBytes += nextPayload;
        metadataBytes += nextMetadata;
        metadataRegions += nextRegions;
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
    for (const operation of this.#submitted) {
      if (operation.demand.currentViewMissing || nowMs - (operation.stagedAt ?? nowMs) >= maxWaitMs)
        return true;
    }
    return this.#lastPressure.cameraState === "cut";
  }

  /** Camera state of the last pressure sample. */
  get cameraState(): GeometryPageSchedulerCameraStateV1 {
    return this.#lastPressure.cameraState;
  }

  get stagedCount(): number {
    return this.#staged;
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
      const publicationWait = Math.max(0, performance.now() - (operation.stagedAt ?? performance.now()));
      this.#publicationWaits.push(publicationWait);
      this.#waitTotals.publicationWaits++;
      this.#waitTotals.publicationWaitTotalMs += publicationWait;
      if (this.#publicationWaits.length > 64) {
        this.#publicationWaits.shift();
      }
      operation.state = "resident";
      this.deactivate(operation);
      this.#staged--;
      this.#resident++;
      if (operation.demand.query && product.queryReady?.(pageId) === false) {
        operation.state = "queued";
        this.#resident--;
        this.#operations.add(operation);
        this.indexOperation(operation);
      }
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
      this.deactivate(operation);
      this.#staged--;
      this.#cancelled++;
    }
  }

  /** All currently staged page ids, for owners that must release hidden slots. */
  stagedPageIds(productGeneration: number): readonly number[] {
    const product = this.#products.get(productGeneration);
    if (product === undefined) return Object.freeze([]);
    const staged: number[] = [];
    for (const operation of product.staged) staged.push(operation.demand.pageId);
    return Object.freeze(staged);
  }

  markRetiring(productGeneration: number, pageId: number): void {
    const product = this.#products.get(productGeneration);
    const operation = product?.operations.get(pageId);
    if (operation?.state === "resident") {
      operation.state = "retiring";
      this.#resident--;
      return;
    }
    // The residency discards a staged page instead of publishing it, so the
    // operation must not stay submitted against a released hidden slot.
    if (operation?.state === "submitted") {
      operation.state = "absent";
      operation.page = undefined;
      product!.operations.delete(pageId);
      this.deactivate(operation);
      this.#staged--;
    }
  }
  markRetired(productGeneration: number, pageId: number): void {
    const product = this.#products.get(productGeneration);
    const operation = product?.operations.get(pageId);
    if (operation?.state === "retiring") {
      operation.state = "absent";
      product!.operations.delete(pageId);
      this.deactivate(operation);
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
        this.deactivate(operation);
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
  get stagingCapacityBytes(): number {
    return this.#options.maxStagedBytes;
  }

  evidence(): GeometryPageSchedulerEvidenceV1 {
    let pending = 0;
    let pendingCoarse = 0;
    for (const operation of this.#operations) {
      if (
        operation.state === "queued" ||
        operation.state === "upload-queued" ||
        operation.state === "submitted" ||
        operation.state === "producing-or-reading"
      ) {
        pending++;
        if (
          operation.demand.currentViewMissing &&
          !operation.demand.predictive &&
          operation.demand.priority >= COARSE_PRIORITY &&
          operation.demand.priority !== 0xffff
        ) {
          pendingCoarse++;
        }
      }
    }
    return Object.freeze({
      requested: this.#requested,
      deduplicated: this.#deduplicated,
      stale: this.#stale,
      failed: this.#failed,
      resident: this.#resident,
      staged: this.#staged,
      stagedBytes: this.#stagedBytes,
      peakStagedBytes: this.#peakStagedBytes,
      stagingBackpressure: this.#stagingBackpressure,
      stageBudgetDeferrals: this.#stageBudgetDeferrals,
      allocationWaitP95Ms: percentile(this.#allocationWaits, 0.95),
      verifiedWaitP95Ms: percentile(this.#verifiedWaits, 0.95),
      publicationWaitP95Ms: percentile(this.#publicationWaits, 0.95),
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
      refinementPrefetches: this.#refinementPrefetches,
      localityCompanionPages: this.#localityCompanionPages,
      pendingCoarse,
      waitTotals: Object.freeze({ ...this.#waitTotals }),
      cancelled: this.#cancelled,
      lateResults: this.#lateResults,
      uploadBudgetExhausted: this.#uploadBudgetExhausted,
      admissionDeferrals: this.#admissionDeferrals,
      movingUploadCapped: this.#movingUploadCapped,
      demandOverflow: this.#demandOverflow,
      malformedReadbacks: this.#malformedReadbacks,
      adaptive: Object.freeze({
        enabled: this.#options.adaptive,
        pressureSamples: this.#pressureSamples,
        budgetChanges: this.#budgetChanges,
        cameraCutBursts: this.#cameraCutBursts,
        throttledFrames: this.#throttledFrames,
        lastPressure: this.#lastPressure,
        budget: this.#budget,
      }),
    });
  }

  /** Small convergence observation without residency ledgers or latency sorts. */
  refinementState(consumer?: object, shadowWorld?: object) {
    let pending = this.#operations.size,
      staged = this.#staged;
    if (consumer !== undefined) {
      const main = this.#viewOperations.get(consumer);
      pending = main?.size ?? 0;
      staged = 0;
      if (main) for (const operation of main) if (operation.state === "submitted") staged++;
      const shadow = shadowWorld === undefined ? undefined : this.#shadowOperations.get(shadowWorld);
      if (shadow)
        for (const operation of shadow) {
          if (main?.has(operation)) continue;
          pending++;
          if (operation.state === "submitted") staged++;
        }
    }
    return { pending, staged, blockedUploads: this.#blockedUploads, error: this.#lastError };
  }

  private refreshSource(product: RegisteredProduct): void {
    if (product.queued.size === 0) this.#sources.delete(product);
    else this.#sources.update(product);
  }

  private refreshReady(product: RegisteredProduct): void {
    if (product.ready.size === 0) this.#ready.delete(product);
    else this.#ready.update(product);
  }

  private deactivate(operation: Operation): void {
    if (operation.stagedCost !== undefined) {
      this.#stagedBytes -= operation.stagedCost;
      operation.stagedCost = undefined;
    }
    this.#operations.delete(operation);
    this.#submitted.delete(operation);
    operation.product.staged.delete(operation);
    operation.product.queued.delete(operation);
    this.#unindexLocality(operation);
    this.refreshSource(operation.product);
    this.#delayed.delete(operation);
    operation.product.ready.delete(operation);
    this.refreshReady(operation.product);
    this.#expiry.delete(operation);
    for (const view of operation.views) this.untrackView(operation, view);
    for (const shadow of operation.shadows) this.untrackView(operation, shadow, true);
  }

  private trackView(operation: Operation, consumer: object, shadow = false, frame = this.#ingestFrame): void {
    // Resident records retain only lookup/retirement state. Replayed old misses
    // may still ask for their missing ancestors, but must not put the resident
    // page back into per-View pending sets or let a View epoch delete its ledger.
    if (!this.#operations.has(operation)) return;
    const frames = shadow ? operation.shadowFrames : operation.viewFrames;
    frames.set(consumer, Math.max(frames.get(consumer) ?? -1, frame));
    const consumers = shadow ? operation.shadows : operation.views;
    const directory = shadow ? this.#shadowOperations : this.#viewOperations;
    if (consumers.has(consumer)) return;
    consumers.add(consumer);
    let operations = directory.get(consumer);
    if (!operations) directory.set(consumer, (operations = new Set()));
    operations.add(operation);
    const world = this.#contextWorlds.get(consumer);
    if (world) this.trackWorld(operation, world);
  }

  private trackWorld(operation: Operation, world: object): void {
    let state = this.#worldOperations.get(world);
    if (!state) this.#worldOperations.set(world, (state = { operations: new Map(), staged: new Set() }));
    state.operations.set(operation, (state.operations.get(operation) ?? 0) + 1);
    if (operation.state === "submitted") state.staged.add(operation);
  }

  private untrackView(operation: Operation, consumer: object, shadow = false): void {
    const consumers = shadow ? operation.shadows : operation.views;
    if (!consumers.delete(consumer)) return;
    (shadow ? operation.shadowFrames : operation.viewFrames).delete(consumer);
    (shadow ? this.#shadowOperations : this.#viewOperations).get(consumer)?.delete(operation);
    const world = this.#contextWorlds.get(consumer);
    const state = world && this.#worldOperations.get(world);
    if (!state) return;
    const count = state.operations.get(operation)! - 1;
    if (count > 0) state.operations.set(operation, count);
    else {
      state.operations.delete(operation);
      state.staged.delete(operation);
    }
    if (state.operations.size === 0) this.#worldOperations.delete(world!);
  }

  /** Priority orders the queued/ready heaps and their product heaps only;
   * locality, delay, submission and expiry membership do not depend on it. */
  #reprioritize(operation: Operation): void {
    const product = operation.product;
    if (product.queued.has(operation)) {
      product.queued.update(operation);
      this.refreshSource(product);
    } else if (product.ready.has(operation)) {
      product.ready.update(operation);
      this.refreshReady(product);
    }
  }

  /** lastSeen orders the expiry heap; only that heap moves on a re-sighting. */
  #touchExpiry(operation: Operation): void {
    if (this.#expiry.has(operation)) {
      this.#expiry.update(operation);
    }
  }

  private indexOperation(operation: Operation): void {
    const product = operation.product;
    this.#unindexLocality(operation);
    product.queued.delete(operation);
    this.#delayed.delete(operation);
    product.ready.delete(operation);
    this.#submitted.delete(operation);
    product.staged.delete(operation);
    for (const consumer of operation.views) this.updateWorldStage(operation, consumer);
    for (const consumer of operation.shadows) this.updateWorldStage(operation, consumer);
    if (this.#operations.has(operation)) {
      if (operation.state === "queued") {
        if (operation.nextRetryAt <= this.#clock) {
          product.queued.update(operation);
          this.#indexLocality(operation);
        } else {
          this.#delayed.update(operation);
        }
      } else if (operation.state === "upload-queued") product.ready.update(operation);
      else if (operation.state === "submitted") {
        this.#submitted.add(operation);
        product.staged.add(operation);
      }
      if (
        !operation.demand.currentViewMissing &&
        !operation.demand.shadow &&
        !operation.demand.query &&
        operation.state !== "submitted"
      ) {
        this.#expiry.update(operation);
      } else this.#expiry.delete(operation);
    } else this.#expiry.delete(operation);
    this.refreshSource(product);
    this.refreshReady(product);
  }

  private updatePriority(operation: Operation, priority: number, nowMs: number): number {
    const span = Math.floor(nowMs / 2000);
    if (span !== operation.prioritySpan) {
      operation.previousPriority = span === operation.prioritySpan + 1 ? operation.currentPriority : 0;
      operation.currentPriority = 0;
      operation.prioritySpan = span;
    }
    operation.currentPriority = Math.max(operation.currentPriority, priority);
    return Math.max(operation.currentPriority, operation.previousPriority);
  }

  private updateWorldStage(operation: Operation, consumer: object): void {
    const world = this.#contextWorlds.get(consumer);
    const state = world && this.#worldOperations.get(world);
    if (!state) return;
    if (operation.state === "submitted") state.staged.add(operation);
    else state.staged.delete(operation);
  }

  /** Downstream admission for `bytes` more on top of reads this pump already started. */
  #admits(bytes: number): boolean {
    // With nothing of ours in flight, always start one read: downstream then
    // queues or rejects it, so an oversized charge can never stall this queue.
    if (!this.#admission || (this.#inFlight.size === 0 && this.#admittedThisPump === 0)) {
      return true;
    }
    return this.#admission.fits(this.#admittedThisPump + bytes);
  }

  #readReservationBytes(operation: Operation): number {
    // A custom source may return a complete G/Q artifact for a render request.
    // Worker IO/ready admission charges the smaller actual render domain, while
    // the provider-neutral envelope must still cover that legal larger result.
    return operation.product.readBytes[operation.demand.pageId]!;
  }

  /** Median of the recent ordinary frame times, or 0 before enough samples. */
  #frameTimeBaseline(): number {
    const count = this.#frameTimeCount;
    if (count < FRAME_TIME_MIN_SAMPLES) {
      return 0;
    }
    const scratch = this.#frameTimeScratch.subarray(0, count);
    scratch.set(this.#frameTimes.subarray(0, count));
    scratch.sort();
    return scratch[count >> 1]!;
  }

  #recordFrameTime(frameTimeMs: number): void {
    if (frameTimeMs <= 0) {
      return;
    }
    this.#frameTimes[this.#frameTimeCursor] = frameTimeMs;
    this.#frameTimeCursor = (this.#frameTimeCursor + 1) % FRAME_TIME_HISTORY;
    this.#frameTimeCount = Math.min(FRAME_TIME_HISTORY, this.#frameTimeCount + 1);
  }

  #makeBudget(scale: number, uploadScale = scale): GeometryPageSchedulerBudgetV1 {
    const bounded = Math.max(0.25, Math.min(1, scale));
    const boundedUpload = Math.max(0.25, Math.min(1, uploadScale));
    const maxConcurrentReads = Math.max(
      this.#options.minConcurrentReads,
      Math.min(this.#options.maxConcurrentReads, Math.ceil(this.#options.maxConcurrentReads * bounded)),
    );
    const maxInFlightBytes = Math.max(
      this.#minimumPageBytes,
      this.#options.minInFlightBytes,
      Math.min(this.#options.maxInFlightBytes, Math.floor(this.#options.maxInFlightBytes * bounded)),
    );
    const maxUploadBytesPerFrame = Math.max(
      this.#minimumUploadBytes,
      this.#options.minUploadBytesPerFrame,
      Math.min(
        this.#options.maxUploadBytesPerFrame,
        Math.floor(this.#options.maxUploadBytesPerFrame * boundedUpload),
      ),
    );
    return Object.freeze({ maxConcurrentReads, maxInFlightBytes, maxUploadBytesPerFrame });
  }

  private dropVerified(operation: Operation): void {
    if (operation.page !== undefined) {
      this.#verifiedBytes -= operation.page.bytes.byteLength + (operation.page.queryBytes?.byteLength ?? 0);
      releasePreparedPage(operation.page);
      operation.page = undefined;
    }
  }

  private async produceBatch(
    batch: readonly Operation[],
    nowMs: number,
    transferReadyCredit: (bytes: number) => void,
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
      // Urgent current-view pages (error >= 8x target, and DAG ancestors) share
      // the query class: cooked credit, IO lanes, Worker queues and the browser
      // fetch priority serve them before the bulk of finer pages.
      const urgency = first.demand.query || urgentDemand(first.demand) ? 0 : first.demand.predictive ? 2 : 1;
      pages = source.readPages
        ? await source.readPages(
            batch.map((operation) => operation.demand.pageId),
            controller.signal,
            urgency,
            first.demand.query ? "query" : "render",
          )
        : [
            await source.readPage(
              first.demand.pageId,
              controller.signal,
              urgency,
              first.demand.query ? "query" : "render",
            ),
          ];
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
      if (ready) transferReadyCredit(ready.bytes.byteLength + (ready.queryBytes?.byteLength ?? 0));
    }
    for (const page of pages) {
      if (!batch.some((operation) => operation.page === page)) {
        releasePreparedPage(page);
      }
    }
    const readLatency = performance.now() - startedAt;
    this.#readLatencies.push(readLatency);
    this.#waitTotals.reads++;
    this.#waitTotals.readTotalMs += readLatency;
    if (batch.length > 0 && urgentDemand(batch[0]!.demand)) {
      this.#waitTotals.urgentReads++;
      this.#waitTotals.urgentReadTotalMs += readLatency;
    }
    if (this.#readLatencies.length > 64) {
      this.#readLatencies.shift();
    }
  }

  private async produce(
    operation: Operation,
    nowMs: number,
    suppliedPage?: GeometryPageProductV1,
    failure?: unknown,
  ): Promise<void> {
    try {
      if (failure !== undefined) {
        throw failure;
      }
      if (!suppliedPage) {
        throw new Error("Geometry batch is missing a page");
      }
      const page = snapshotUnverifiedGeometryPageV1(suppliedPage);
      if (operation.readPurpose === "query" && page.queryBytes === undefined) {
        throw new Error("Query page read omitted its exact identity payload");
      }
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
      if (page.queryBytes !== undefined)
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
        this.deactivate(operation);
        return;
      }
      await operation.product.preparePage?.(page);
      if (
        operation.controller?.signal.aborted ||
        this.#products.get(operation.product.generation) !== operation.product
      ) {
        releasePreparedPage(page);
        this.#lateResults++;
        operation.state = "failed";
        this.deactivate(operation);
        return;
      }
      operation.page = page;
      operation.verifiedAt = performance.now();
      this.#verifiedBytes += operation.page.bytes.byteLength + (operation.page.queryBytes?.byteLength ?? 0);
      operation.state = "verified";
      operation.state = "upload-queued";
      this.indexOperation(operation);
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
          error instanceof Error ? error.message : String(error),
        );
      if (!deterministic && operation.attempts <= this.#options.maxRetries) {
        this.#lastRetryError = message;
        operation.state = "queued";
        operation.nextRetryAt =
          Math.max(nowMs, this.#clock) + this.#options.retryBaseDelayMs * 2 ** (operation.attempts - 1);
        this.indexOperation(operation);
        this.#retries++;
      } else {
        this.#lastError = message;
        operation.state = "failed";
        this.deactivate(operation);
        this.#failed++;
      }
    }
  }
}

/** Demand priority is ceil(error / target * 256): 512 is twice the target error. */
const COARSE_PRIORITY = 512;

/**
 * Read-class threshold: eight times the target error. At twice the target,
 * 54% of a close-up refill qualified and the class ordered almost nothing.
 * DAG ancestors carry priority 0xffff and always qualify.
 */
const URGENT_PRIORITY = 8 * 256;

/** Current-view render demand far above the target error: read before finer pages. */
function urgentDemand(demand: GeometryPageDemandV1): boolean {
  return demand.currentViewMissing && !demand.predictive && !demand.query && demand.priority >= URGENT_PRIORITY;
}

function priority(demand: GeometryPageDemandV1): number {
  return (
    demand.priority +
    (demand.currentViewMissing ? 0x1000000 : 0) +
    (demand.shadow ? 0x800000 : 0) +
    (demand.query ? 0x800000 : demand.predictive ? -0x400000 : 0)
  );
}

function publicationRegionsOverlap(
  a: GeometryPagePublicationHintV1,
  b: GeometryPagePublicationHintV1,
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

/** Feedback frames between dependency refreshes of an unchanged pending page. */
const DEPENDENCY_REFRESH_FRAMES = 8;
/** Re-sighting flags by (viewMissing | shadow << 1), for addRenderDependencies. */
const RESIGHTED = [
  { currentViewMissing: false, shadow: false },
  { currentViewMissing: true, shadow: false },
  { currentViewMissing: false, shadow: true },
  { currentViewMissing: true, shadow: true },
] as const;

function demandConsumers(demand: GeometryPageDemandV1): number {
  return (
    (demand.currentViewMissing ? 1 : 0) |
    (demand.shadow ? 2 : 0) |
    (demand.query ? 4 : 0) |
    (demand.predictive && !demand.query ? 8 : 0)
  );
}

function compareOperation(left: Operation, right: Operation): number {
  return (
    priority(right.demand) - priority(left.demand) ||
    left.sequence - right.sequence ||
    left.product.generation - right.product.generation ||
    left.demand.pageId - right.demand.pageId
  );
}
