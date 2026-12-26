import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { captureAmortizationOff } from "../devtools/CaptureOverrides.js";
import type { BufferUploadRegion } from "../framegraph/BufferUploadPlan.js";
import { geometryResidencyBid, planGeometryReplacement, selectGeometryUnusedHeadroom } from "./GeometryResidencyPolicy.js";
import type { GeometryPageAllocationRequest, GeometryPageLease } from "./GeometryProductBytePool.js";
import type { GeometryPageProductV1 } from "../assets/geometry-product/GeometryProductV1.js";
import { sharedGeometryReadAdmission } from "../assets/codec/CookedAssetPreparation.js";
import type { GeometryPageDemandV1 } from "./GeometryPageDemandAbiV1.js";
import { geometryDemandSnapshot, type GeometryDemandSnapshot } from "./GeometryDemandSnapshot.js";
import { VSM_RASTER_STATUS_LIVE_BYTES } from "./GpuVsmGeometryAbi.js";
import type { GeometryQueryCut } from "./GeometryQueryCut.js";
import type { GeometryProductRevisionSourceV1 } from "../assets/geometry-product/GeometryProductV1.js";
import {
  VIEW_GEOMETRY_CONTROL_BYTES,
  viewGeometryControlSnapshot,
  type ViewGeometryControlSnapshot,
} from "./ViewGeometryAbi.js";
import {
  GpuGeometryDemandReadbackRingV1,
  type GpuGeometryDemandReadbackRingOptionsV1,
} from "./GeometryDemandReadbackRing.js";
import {
  GeometryPageSchedulerV1,
  type GeometryPageSchedulerEvidenceV1,
  type GeometryPageSchedulerOptionsV1,
  type GeometryPageSchedulerPressureV1,
  type GeometryPageSchedulerBudgetV1,
} from "./GeometryPageScheduler.js";
import {
  GEOMETRY_PAGE_LOCATION_PINNED,
  VirtualGeometryResidency,
  type GeometryResidencyReplacementCandidate,
  type VirtualGeometryResidencyEvidenceV1,
} from "./VirtualGeometryResidency.js";
import {
  GEOMETRY_PAGE_DEMAND_FLAG_CURRENT_VIEW_MISSING,
  GEOMETRY_PAGE_DEMAND_FLAG_SHADOW,
  GEOMETRY_PAGE_DEMAND_FLAG_PREDICTIVE,
  GEOMETRY_PAGE_DEMAND_FLAG_RESIDENT_USAGE,
  type GeometryPageDemandBatchV1,
} from "./GeometryPageDemandAbiV1.js";

/**
 * A full pool keeps up to this many publication batches of stale pages
 * retiring ahead of blocked uploads, so allocation does not wait for one
 * retirement fence per batch.
 */
const HEADROOM_PUBLICATION_BATCHES = 4;
/**
 * Card D4 quiet-baseline EMA marginal streaming budget:
 * ΔT_budget = min(0.45 * T_base, 12.0 ms), completely abolishing any fixed 60 Hz / 16.67 ms target.
 */
const PUBLICATION_MARGINAL_RATIO = 0.45;
const PUBLICATION_MARGINAL_CAP_MS = 12.0;
/** Minimum normal page progress per moving frame so streaming never stalls under load. */
const PUBLICATION_MIN_MOVING_PAGES = 2;
/** Smallest moving batch as a fraction of the half-size moving batch (64 → 8 pages). */
const PUBLICATION_MIN_SCALE = 1 / 8;
const PUBLICATION_SCALE_STEP = 1 / 8;

export interface GeometryPageStreamingRuntimeOptionsV1 {
  readonly scheduler?: GeometryPageSchedulerV1;
  readonly schedulerOptions?: GeometryPageSchedulerOptionsV1;
  readonly readback?: Omit<GpuGeometryDemandReadbackRingOptionsV1, "device">;
  /** Bounded mapping publications committed per frame. Staged pages that exceed
   * it stay staged and are offered again by the next frame. */
  readonly publicationBatchPages?: number;
  readonly publicationIntervalMs?: number;
  readonly maxPublicationWaitMs?: number;
  readonly publicationPayloadBytes?: number;
  readonly publicationMetadataBytes?: number;
  readonly publicationMetadataRegions?: number;
  /** All View/world feedback rings on this device-local controller. */
  readonly maxFeedbackBytes?: number;
}

export interface GeometryPageStreamingPollEvidenceV1 {
  readonly completedFrame: number;
  readonly cancelled?: boolean;
  readonly mappedSlots: number;
  readonly consumedReadbacks: number;
  readonly malformedReadbacks: number;
  readonly uploadedBytes: number;
  /** Payloads staged by this poll, not mapping publications. */
  readonly stagedPages: number;
}

export interface GeometryPageStreamingRuntimeEvidenceV1 {
  readonly feedbackMemory: Readonly<{
    allocatedBytes: number;
    limitBytes: number;
    activeContexts: number;
    retiringContexts: number;
  }>;
  readonly readback: Readonly<{ submitted: number; overflow: number; inUse: number; ready: number }>;
  readonly shadowReadback?: Readonly<{ submitted: number; overflow: number; inUse: number; ready: number }>;
  readonly scheduler: GeometryPageSchedulerEvidenceV1;
  readonly residency: VirtualGeometryResidencyEvidenceV1;
  readonly lastPoll: GeometryPageStreamingPollEvidenceV1 | null;
  readonly lastError: string | null;
  readonly replacement: Readonly<{
    growthDeferredPages: number;
    attempts: number;
    denied: number;
    waitingForRetirement: number;
    plans: number;
    pages: number;
    bytes: number;
    limited: boolean;
  }>;
  readonly workStatus?: Readonly<{
    frameIndex: number;
    shadow: boolean;
    header: Readonly<ViewGeometryControlSnapshot>;
  }>;
  /** Main-view frames whose packet payload or traversal queues dropped work. */
  readonly packetOverflow: Readonly<{
    frames: number;
    droppedTriangles: number;
    scaledBins: number;
    traversalDropped: number;
    peakWave: number;
    shadowTraversalDropped: number;
    lastFrame: number | null;
  }>;
  readonly products: readonly VirtualGeometryResidencyEvidenceV1[];
  /** Last revision observed by production consumers; sampling evidence must
   * not itself advance the source-publication identity. */
  readonly contentRevision: number;
  readonly publication: Readonly<{
    lastCommittedAtMs: number | null;
    costScale: number;
    costFrame: number;
    dirtyPages: number;
    selectedPages: number;
    trianglePageIncidences: number;
    shadowValid: boolean;
    shadowLimited: boolean;
    committedBatches: number;
    committedPages: number;
    payloadBytes: number;
    metadataBytes: number;
    metadataRegions: number;
    metadataCopies: number;
    effectiveGroups: number;
    abortedBatches: number;
    lastEncodeMs: number;
    lastPages: number;
    /** Moving-camera batch scale from GPU completion cadence (1 = half-size moving batch). */
    gpuScale: number;
    gpuScaleDowns: number;
    gpuQuietIntervalMs: number;
    marginalBudgetMs: number;
    usesFixed60HzTarget: false;
    lastMetadataRegions: number;
    lastMetadataCopies: number;
    /** Delayed counters from the existing 88-byte publication receipt. */
    shadowStatus: Readonly<{
      allocationMisses: number;
      evictions: number;
      coarseMisses: number;
      rasterFailure: number;
      sourceVertices: number;
      sourceTriangles: number;
      expectedChunks: number;
      completedChunks: number;
      rejectedTriangles: number;
      pendingPages: number;
    }> | null;
  }>;
  readonly feedback: Readonly<{
    mainFrame: number;
    mainComplete: boolean;
    shadowFrame: number;
    shadowComplete: boolean;
    lastShadowAttemptedFrame: number;
    evictionSafeFrame: number;
  }>;
}

/**
 * Connects the GPU demand producer to delayed CPU scheduling and the existing
 * Product residency owner.  It has no visibility or draw-list responsibilities.
 */
const DEFAULT_MAIN_CONTEXT = Object.freeze({});
const DEFAULT_SHADOW_CONTEXT = Object.freeze({});
interface GeometryFeedbackContext {
  readonly identity: object;
  readonly shadow: boolean;
  world?: object;
  readonly demand: GpuGeometryDemandReadbackRingV1;
  snapshot?: GeometryDemandSnapshot;
  readonly receipts: Map<number, GeometryDemandSnapshot>;
  work?: GpuGeometryDemandReadbackRingV1;
  cost?: GpuGeometryDemandReadbackRingV1;
  costFrame: number;
  costScale: number;
  shadowValid: boolean;
  shadowLimited: boolean;
  readonly commands: Set<GPUCommandContext>;
  bytes: number;
  retired: boolean;
  frame: number;
  epoch: number;
  lastAttempt: number;
  complete: boolean;
  evictionFrame: number;
  qualityTargetUnmet: boolean;
}

export class GeometryPageStreamingRuntimeV1 {
  readonly #device: GPUDevice;
  readonly #contexts = new Map<object, GeometryFeedbackContext>();
  readonly #retiredContexts = new Set<GeometryFeedbackContext>();
  readonly #readbackOptions: GeometryPageStreamingRuntimeOptionsV1["readback"];
  readonly #maxFeedbackBytes: number;
  #feedbackBytes = 0;
  #workStatus: GeometryPageStreamingRuntimeEvidenceV1["workStatus"];
  #packetOverflowFrames = 0;
  #packetDroppedTriangles = 0;
  #packetScaledBins = 0;
  #traversalDropped = 0;
  #growthDeferredPages = 0;
  #traversalPeakWave = 0;
  #shadowTraversalDropped = 0;
  #packetOverflowLastFrame: number | null = null;
  readonly #scheduler: GeometryPageSchedulerV1;
  #residency: VirtualGeometryResidency;
  readonly #residencies = new Map<number, VirtualGeometryResidency>();
  readonly #publicationSubscriptions = new Map<number, () => void>();
  readonly #dirtyResidencies = new Set<VirtualGeometryResidency>();
  readonly #queryConsumers = new Map<object, Map<number, ReadonlySet<number>>>();
  readonly #queryCuts = new Map<object, Map<number, GeometryQueryCut>>();
  readonly #queryReferences = new Map<number, Map<number, number>>();
  readonly #workSubscriptions = new Map<number, () => void>();
  #pollTail: Promise<unknown> = Promise.resolve();
  readonly #completionPolls = new Map<
    number,
    {
      completion: PromiseLike<void>;
      poll: Promise<GeometryPageStreamingPollEvidenceV1>;
    }
  >();
  #lastError: string | null = null;
  #allocationBlockedPumps = 0;
  #allocationPressure: string | null = null;
  #replacementAttempts = 0;
  #replacementDenied = 0;
  #replacementWaiting = 0;
  #replacementPlans = 0;
  #replacementPages = 0;
  #replacementBytes = 0;
  #replacementLimited = false;
  #lastPoll: GeometryPageStreamingPollEvidenceV1 | null = null;
  #mainFeedbackFrame = -1;
  #shadowFeedbackFrame = -1;
  #mainFeedbackComplete = false;
  #shadowFeedbackComplete = false;
  #lastShadowAttemptedFrame = -1;
  #destroyed = false;
  #publicationBatchPages: number;
  // Moving-camera publication size follows GPU headroom: a publishing frame
  // whose completion interval exceeds the 60 Hz target (or the recent
  // non-publishing cadence when the scene is already slower) halves the next
  // batch; frames within budget grow it back additively.
  #publicationScale = 1;
  #publicationScaleDowns = 0;
  readonly #publishedByFrame = new Map<number, number>();
  #gpuDoneAt = 0;
  #gpuQuietIntervalMs = 0;
  readonly #publicationIntervalMs: number;
  readonly #maxPublicationWaitMs: number;
  readonly #publicationPayloadBytes: number;
  readonly #publicationMetadataBytes: number;
  readonly #publicationMetadataRegions: number;
  #publicationCommittedBatches = 0;
  #publicationCommittedPages = 0;
  #publicationPayloadTotal = 0;
  #publicationMetadataTotal = 0;
  #publicationRegionTotal = 0;
  #publicationCopyTotal = 0;
  #publicationEffectiveGroups = 0;
  #publicationAbortedBatches = 0;
  #publicationLastEncodeMs = 0;
  #publicationLastPages = 0;
  #publicationLastRegions = 0;
  #publicationLastCopies = 0;
  #lastPublicationAt = -Infinity;
  #costScale = 1;
  #costFrame = -1;
  #dirtyPages = 0;
  #selectedPages = 0;
  #trianglePageIncidences = 0;
  #shadowValid = false;
  #shadowLimited = false;
  #shadowStatus: GeometryPageStreamingRuntimeEvidenceV1["publication"]["shadowStatus"] = null;
  #observeConvergence = true;
  readonly #worldConvergence = new WeakMap<object, boolean>();

  observeConvergence(enabled: boolean, world?: object): void {
    if (world) this.#worldConvergence.set(world, enabled);
    else this.#observeConvergence = enabled;
  }
  refinementState(consumer?: object, world?: object) {
    const main = consumer === undefined ? undefined : this.#contexts.get(consumer);
    const scheduler =
      world !== undefined
        ? this.#scheduler.refinementStateForWorld(world)
        : this.#scheduler.refinementState(consumer, main?.world);
    let mainCount = 0,
      shadowCount = 0;
    let mainFrame = Infinity,
      shadowFrame = Infinity,
      vsmFrame = Infinity;
    let mainComplete = true,
      shadowComplete = true,
      vsmValid = true;
    let qualityTargetUnmet = false,
      vsmLimited = false;
    for (const context of this.#contexts.values()) {
      if (
        world !== undefined
          ? context.world !== world
          : consumer !== undefined &&
            context.identity !== consumer &&
            !(context.shadow && context.world === main?.world)
      )
        continue;
      qualityTargetUnmet ||= context.qualityTargetUnmet;
      if (context.shadow) {
        shadowCount++;
        shadowFrame = Math.min(shadowFrame, context.frame);
        shadowComplete &&= context.complete;
        vsmFrame = Math.min(vsmFrame, context.costFrame);
        vsmValid &&= context.shadowValid;
        vsmLimited ||= context.shadowLimited;
      } else {
        mainCount++;
        mainFrame = Math.min(mainFrame, context.frame);
        mainComplete &&= context.complete;
      }
    }
    return {
      ...scheduler,
      error: this.#lastError ?? scheduler.error ?? this.#allocationPressure,
      qualityTargetUnmet: qualityTargetUnmet || this.#replacementLimited,
      mainFrame: mainCount ? mainFrame : -1,
      mainComplete: mainCount > 0 && mainComplete,
      shadowFrame: shadowCount ? shadowFrame : -1,
      shadowComplete: shadowCount > 0 && shadowComplete,
      vsmFrame: shadowCount ? vsmFrame : -1,
      vsmValid: shadowCount > 0 && vsmValid,
      vsmLimited,
    };
  }
  /** Camera state of the last pressure sample. */
  get cameraState(): "stable" | "moving" | "cut" {
    return this.#scheduler.cameraState;
  }

  /** Last terminal streaming error, without building complete evidence. */
  /** Increments on every observed main-view packet overflow; the renderer
   * widens SSE while it keeps changing (review 10.19). */
  get packetOverflowSerial(): number {
    return this.#packetOverflowFrames;
  }
  get lastError(): string | null {
    return this.#lastError;
  }
  #contentRevision = 0;
  get contentRevision(): number {
    return this.#contentRevision;
  }
  private contentChanged(): void {
    if (this.#contentRevision >= 0xfffffffe) throw new RangeError("Geometry content revision exhausted");
    this.#contentRevision++;
  }

  constructor(
    device: GPUDevice,
    residency: VirtualGeometryResidency,
    options: GeometryPageStreamingRuntimeOptionsV1 = {},
  ) {
    this.#device = device;
    this.#residency = residency;
    const publicationBatchPages = options.publicationBatchPages ?? 128;
    if (!Number.isInteger(publicationBatchPages) || publicationBatchPages < 1) {
      throw new RangeError("publicationBatchPages must be a positive integer");
    }
    this.#publicationBatchPages = publicationBatchPages;
    this.#publicationPayloadBytes = options.publicationPayloadBytes ?? 8 * 1024 * 1024;
    this.#publicationMetadataBytes = options.publicationMetadataBytes ?? 256 * 1024;
    this.#publicationMetadataRegions = options.publicationMetadataRegions ?? 8192;
    for (const limit of [this.#publicationPayloadBytes, this.#publicationMetadataBytes, this.#publicationMetadataRegions]) {
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new RangeError("Geometry publication byte/region targets must be positive integers");
      }
    }
    this.#publicationIntervalMs = options.publicationIntervalMs ?? 50;
    this.#maxPublicationWaitMs = options.maxPublicationWaitMs ?? 100;
    if (
      !Number.isFinite(this.#publicationIntervalMs) ||
      this.#publicationIntervalMs < 0 ||
      !Number.isFinite(this.#maxPublicationWaitMs) ||
      this.#maxPublicationWaitMs < this.#publicationIntervalMs
    ) {
      throw new RangeError("Geometry publication timing is invalid");
    }
    this.#scheduler =
      options.scheduler ??
      new GeometryPageSchedulerV1(
        options.schedulerOptions ?? {
          // A reservation covers fetch + decode; leave more logical slots
          // than decoder Workers so IO can run while earlier work decodes.
          // The same 64MiB byte cap remains the actual admission bound.
          // With HTTP/2 or a local origin, page reads are latency bound; more
          // slots overlap the per-read round trip. The byte cap still bounds memory.
          // Round 7: with Worker CPU halved, 32 slots x ~96 ms per read
          // (fetch + decode + receipt) capped refill at ~333 reads/s.
          maxConcurrentReads: 64,
          maxInFlightBytes: 256 * 1024 * 1024,
          // One queue (review 10.6 D3): reads wait here in priority order
          // while cooked preparation credit is full, not inside that credit.
          admission: sharedGeometryReadAdmission(),
        },
      );
    this.#readbackOptions = options.readback;
    this.#maxFeedbackBytes = options.maxFeedbackBytes ?? 16 * 1024 ** 2;
    if (!Number.isSafeInteger(this.#maxFeedbackBytes) || this.#maxFeedbackBytes < 1) {
      throw new RangeError("Geometry feedback capacity must be positive");
    }
    // Cancel IO and mapping ownership at loss, not later during replay. Source
    // ownership remains with Product residency/checkpoint for recovery retries.
    const runtime = new WeakRef(this);
    void device.lost.then(() => runtime.deref()?.destroy());
  }

  get scheduler(): GeometryPageSchedulerV1 {
    return this.#scheduler;
  }
  /** Source publications only, never a CPU visible/work list. Includes the standalone primary. */
  forEachResidency(visit: (residency: VirtualGeometryResidency) => void): void {
    this.assertAlive();
    if (!this.#residencies.has(this.#residency.productGeneration)) {
      visit(this.#residency);
    }
    for (const residency of this.#residencies.values()) {
      visit(residency);
    }
  }

  /** Applies delayed camera/IO/GPU/frame pressure without changing Product identity. */
  updatePressure(
    pressure: GeometryPageSchedulerPressureV1,
    frameIndex = 0,
    consumer: object = DEFAULT_MAIN_CONTEXT,
    world?: object,
  ): GeometryPageSchedulerBudgetV1 {
    this.assertAlive();
    const context = this.context(consumer, false, world);
    if (pressure.cameraState === "cut") {
      context.epoch = Math.max(context.epoch, frameIndex);
      context.evictionFrame = -1;
      context.snapshot?.setEpoch(context.epoch);
      context.complete = false;
      this.#scheduler.beginViewEpoch(frameIndex, consumer);
    }
    return this.#scheduler.setPressure(pressure);
  }

  /** Registers a Product source without transferring source ownership. */
  registerProduct(source: GeometryProductRevisionSourceV1, residency = this.#residency): void {
    this.assertAlive();
    if (
      source.descriptor.revision !== residency.descriptor.revision ||
      !sameBytes(source.descriptor.productId, residency.descriptor.productId)
    ) {
      throw new Error("Geometry page source does not match the active residency Product");
    }
    // Scheduling must use the descriptor captured by admission, including
    // page sizes and hashes, rather than a provider's later mutable tables.
    source = residency.sourceForStreaming();
    const generation = residency.productGeneration;
    if (this.#residencies.has(generation)) {
      throw new Error("Geometry residency generation is already registered for streaming");
    }
    const registerSource = () => {
      this.#scheduler.registerProduct(residency.productTableSlot, generation, source, {
        sourceOwnership: "external",
        renderDependencies: (pageId) => residency.renderDependencyPages(pageId),
        refinementPages: (pageId, depth, limit) => residency.refinementPages(pageId, depth, limit),
        queryReady: (pageId) => residency.queryPageReady(pageId),
        preparePage: (page) => residency.preparePageForUpload(page),
      });
    };
    // Validate IO budgets before publication, including dormant/candidate sources.
    registerSource();
    if (!residency.publicationActive) {
      this.#scheduler.unregisterProduct(generation);
    }
    this.#residencies.set(generation, residency);
    this.#dirtyResidencies.add(residency);
    const work = residency.workChanged.subscribe(() => this.#dirtyResidencies.add(residency));
    let lastResidencyContentRev =
      typeof residency.contentRevision === "number" ? residency.contentRevision : undefined;
    const content = residency.contentChanged.subscribe(() => {
      const currentRev = typeof residency.contentRevision === "number" ? residency.contentRevision : undefined;
      // Avoid double-bumping contentRevision (and double-invalidating VSM) when #commitPublication
      // commits a candidate whose nextRevision was already announced during encodePublication.
      if (currentRev !== undefined && currentRev === lastResidencyContentRev) {
        return;
      }
      lastResidencyContentRev = currentRev;
      this.contentChanged();
    });
    this.#workSubscriptions.set(generation, () => {
      work();
      content();
    });
    this.contentChanged();
    this.#publicationSubscriptions.set(
      generation,
      residency.publicationChanged.subscribe((state) => {
        this.contentChanged();
        if (state === "active") {
          registerSource();
          return;
        }
        // Cancel reads and drop verified bytes before a source/slot can retire.
        residency.releaseStagedPages(this.#scheduler.stagedPageIds(generation));
        this.#scheduler.unregisterProduct(generation);
        this.forgetQueryProduct(generation);
        if (state === "destroyed") {
          this.#residencies.delete(generation);
          this.#publicationSubscriptions.get(generation)?.();
          this.#publicationSubscriptions.delete(generation);
          this.#workSubscriptions.get(generation)?.();
          this.#workSubscriptions.delete(generation);
          this.#dirtyResidencies.delete(residency);
        }
      }),
    );
  }

  /** Shared content owner withdraws IO before retiring its last device lease. */
  withdrawProduct(residency: VirtualGeometryResidency): void {
    const generation = residency.productGeneration;
    if (this.#residencies.get(generation) !== residency) return;
    residency.releaseStagedPages(this.#scheduler.stagedPageIds(generation));
    this.#scheduler.unregisterProduct(generation);
    this.forgetQueryProduct(generation);
    this.#publicationSubscriptions.get(generation)?.();
    this.#publicationSubscriptions.delete(generation);
    this.#residencies.delete(generation);
    this.#workSubscriptions.get(generation)?.();
    this.#workSubscriptions.delete(generation);
    this.#dirtyResidencies.delete(residency);
    this.contentChanged();
    if (this.#residency === residency) {
      this.#residency = this.#residencies.values().next().value ?? residency;
    }
  }

  /** Cold publication preparation, including teleport prefetch. This requests
   * Product metadata's complete guaranteed cut through the existing scheduler;
   * it never waits for IO, publishes mappings, or submits GPU work. Residency
   * acquisition remains atomic in retainQueryGeometry after the frame has
   * published every page. Until then the caller must keep coverage unknown. */
  requestQueryCoverage(residency: VirtualGeometryResidency, nowMs = performance.now()): number {
    return this.requestQueryPages(residency, residency.queryCoveragePages(), nowMs);
  }

  private forgetQueryProduct(generation: number): void {
    this.#queryReferences.delete(generation);
    for (const [consumer, products] of this.#queryConsumers) {
      products.delete(generation);
      if (products.size === 0) this.#queryConsumers.delete(consumer);
    }
    for (const [consumer, cuts] of this.#queryCuts) {
      cuts.delete(generation);
      if (cuts.size === 0) this.#queryCuts.delete(consumer);
    }
  }

  /** Delayed GPU world demand feeds the existing scheduler. It does not
   * participate in raster/shadow feedback completeness or eviction aging. */
  requestQueryCut(
    residency: VirtualGeometryResidency,
    cut: GeometryQueryCut,
    nowMs = performance.now(),
    consumer: object = residency,
    forceRequeueMissing = false,
  ): number {
    if (cut.descriptor !== residency.descriptor) {
      throw new Error("Query streaming cut belongs to a different Product");
    }
    let cuts = this.#queryCuts.get(consumer);
    if (cuts?.get(residency.productGeneration) === cut) {
      if (!forceRequeueMissing) {
        return 0;
      }
      const hasMissing = cut.pages.some(
        (pageId) =>
          residency.pageLocation(pageId) === undefined ||
          !residency.queryPageReady(pageId) ||
          residency.pageRetirementPending(pageId)
      );
      if (!hasMissing) {
        return 0;
      }
    }
    const requested = this.requestQueryPages(residency, cut.pages, nowMs, consumer);
    if (!cuts) this.#queryCuts.set(consumer, (cuts = new Map()));
    cuts.set(residency.productGeneration, cut);
    return requested;
  }

  /** Withdraw one query controller's intent without cancelling another View's
   * exact demand, or main/shadow consumers of the same physical page. */
  withdrawQueryConsumer(consumer: object): void {
    const products = this.#queryConsumers.get(consumer);
    if (!products) return;
    for (const [generation, pages] of products) this.releaseQueryPages(generation, pages);
    this.#queryConsumers.delete(consumer);
    this.#queryCuts.delete(consumer);
  }

  private releaseQueryPages(generation: number, pages: Iterable<number>): void {
    const references = this.#queryReferences.get(generation);
    if (!references) return;
    const withdrawn: number[] = [];
    for (const page of pages) {
      const count = references.get(page)! - 1;
      if (count > 0) references.set(page, count);
      else {
        references.delete(page);
        withdrawn.push(page);
      }
    }
    if (references.size === 0) this.#queryReferences.delete(generation);
    this.#scheduler.withdrawQueryPages(generation, withdrawn);
  }

  private requestQueryPages(
    residency: VirtualGeometryResidency,
    pages: readonly number[],
    nowMs: number,
    consumer: object = residency,
  ): number {
    this.assertAlive();
    if (this.#residencies.get(residency.productGeneration) !== residency || !residency.publicationActive) {
      throw new Error("Query prefetch requires a registered active Product generation");
    }
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError("Query prefetch time must be finite and nonnegative");
    }
    const generation = residency.productGeneration;
    let products = this.#queryConsumers.get(consumer);
    if (!products) this.#queryConsumers.set(consumer, (products = new Map()));
    const previous = products.get(generation) ?? new Set<number>();
    const next = new Set(pages);
    this.releaseQueryPages(
      generation,
      [...previous].filter((page) => !next.has(page)),
    );
    let references = this.#queryReferences.get(generation);
    if (!references) this.#queryReferences.set(generation, (references = new Map()));
    for (const page of next) if (!previous.has(page)) references.set(page, (references.get(page) ?? 0) + 1);
    products.set(generation, next);
    const demands = [];
    for (const pageId of pages) {
      if (
        residency.pageLocation(pageId) !== undefined &&
        residency.queryPageReady(pageId) &&
        !residency.pageRetirementPending(pageId)
      ) {
        continue;
      }
      demands.push({
        productTableSlot: residency.productTableSlot,
        productGeneration: residency.productGeneration,
        pageId,
        priority: 0xffff,
        currentViewMissing: false,
        shadow: false,
        predictive: false,
        query: true,
      });
    }
    this.#scheduler.ingestDemands(demands, nowMs);
    return demands.length;
  }

  selectEvictionCandidates(frameIndex: number, maxBytes: number, minimumAge = 2): readonly number[] {
    this.assertAlive();
    return this.#residency.selectEvictionCandidates(frameIndex, maxBytes, minimumAge);
  }

  /**
   * Requests eviction. The next ordinary frame owns both mapping revocation
   * and VSM damage, then its successful GPU fence authorizes slot reuse.
   */
  retirePages(pageIds: readonly number[], residency = this.#residency): void {
    this.assertAlive();
    const unique = [...new Set(pageIds)];
    for (const pageId of unique) {
      if (!Number.isSafeInteger(pageId) || pageId < 0) {
        throw new RangeError("Geometry page eviction pageId must be a non-negative integer");
      }
      if (pageId >= residency.descriptor.pageRecords.byteLength / 32) {
        throw new RangeError("Geometry page eviction pageId exceeds the active Product");
      }
      const location = residency.pageLocation(pageId);
      if (location === undefined) continue;
      if (residency.pagePinned(pageId)) {
        throw new Error(`Geometry page ${pageId} is pinned and cannot be evicted`);
      }
      residency.beginRetirePage(pageId);
    }
  }

  private context(identity: object, shadow: boolean, world?: object): GeometryFeedbackContext {
    const existing = this.#contexts.get(identity);
    if (existing) {
      if (
        existing.shadow !== shadow ||
        (world !== undefined && existing.world !== undefined && existing.world !== world)
      ) {
        throw new Error("Geometry feedback identity changed context/world");
      }
      existing.world ??= world;
      if (world) this.#scheduler.registerContextWorld(identity, world);
      return existing;
    }
    const bytes =
      (this.#readbackOptions?.slotCount ?? 3) * (this.#readbackOptions?.bytesPerSlot ?? 256 * 1024);
    if (this.#feedbackBytes + bytes > this.#maxFeedbackBytes) {
      throw new RangeError("Geometry View/world feedback rings exceed their shared capacity");
    }
    const context: GeometryFeedbackContext = {
      identity,
      shadow,
      world,
      demand: new GpuGeometryDemandReadbackRingV1({ device: this.#device, ...this.#readbackOptions }),
      receipts: new Map(),
      commands: new Set(),
      bytes,
      retired: false,
      frame: -1,
      epoch: 0,
      lastAttempt: -1,
      complete: false,
      evictionFrame: -1,
      qualityTargetUnmet: false,
      costFrame: -1,
      costScale: 1,
      shadowValid: false,
      shadowLimited: false,
    };
    this.#contexts.set(identity, context);
    if (world) this.#scheduler.registerContextWorld(identity, world);
    this.#feedbackBytes += bytes;
    return context;
  }

  private retainContext(context: GeometryFeedbackContext, command: GPUCommandContext): void {
    if (context.commands.has(command)) return;
    context.commands.add(command);
    const release = () => {
      context.commands.delete(command);
      if (context.retired && context.commands.size === 0) this.destroyContext(context);
    };
    command.observeSubmission({
      submitted: (fence) => {
        void fence.then(release, release);
      },
      aborted: release,
      failed: (error) => {
        this.#lastError = String(error);
      },
    });
  }

  private destroyContext(context: GeometryFeedbackContext): void {
    if (context.bytes === 0) return;
    context.demand.destroy();
    for (const [frame, snapshot] of context.receipts) snapshot.acknowledge(frame);
    context.receipts.clear();
    context.snapshot = undefined;
    context.work?.destroy();
    context.cost?.destroy();
    this.#feedbackBytes -= context.bytes;
    context.bytes = 0;
    this.#retiredContexts.delete(context);
  }

  releaseDemandContext(identity: object): void {
    const context = this.#contexts.get(identity);
    if (!context) return;
    this.#contexts.delete(identity);
    context.retired = true;
    this.#retiredContexts.add(context);
    if (context.shadow) this.#scheduler.releaseShadow(identity);
    else this.#scheduler.releaseView(identity);
    if (context.commands.size === 0) this.destroyContext(context);
    this.updateFeedbackSummary();
  }

  releaseWorldDemand(world: object): void {
    for (const context of [...this.#contexts.values()]) {
      if (context.world === world || context.identity === world) this.releaseDemandContext(context.identity);
    }
  }

  beginShadowEpoch(consumer: object, frameIndex: number): void {
    const context = this.context(consumer, true, consumer);
    context.epoch = Math.max(context.epoch, frameIndex);
    context.evictionFrame = -1;
    context.snapshot?.setEpoch(context.epoch);
    context.complete = false;
    context.shadowValid = false;
    this.#scheduler.releaseShadow(consumer);
    this.#scheduler.registerContextWorld(consumer, consumer);
  }

  /** Copies each View independently into its delayed ring in the ordinary frame. */
  encodeDemandReadback(
    command: GPUCommandContext,
    demandBuffer: GPUBuffer,
    frameIndex: number,
    consumer: object = DEFAULT_MAIN_CONTEXT,
    world?: object,
  ): number | undefined {
    this.assertAlive();
    const context = this.context(consumer, false, world);
    this.retainContext(context, command);
    context.lastAttempt = frameIndex;
    return this.encodeFeedbackWindow(context, command, demandBuffer, frameIndex);
  }

  private encodeFeedbackWindow(
    context: GeometryFeedbackContext,
    command: GPUCommandContext,
    demandBuffer: GPUBuffer,
    frameIndex: number,
  ): number | undefined {
    const snapshot = geometryDemandSnapshot(demandBuffer);
    if (snapshot) {
      context.snapshot = snapshot;
      snapshot.observe(command, frameIndex);
      snapshot.setEpoch(context.epoch);
      if (!snapshot.reserve(frameIndex)) return undefined;
    }
    let slot: number | undefined;
    try {
      slot = context.demand.encode(command.gpu_encoder, demandBuffer, frameIndex);
    } catch (error) {
      snapshot?.acknowledge(frameIndex);
      throw error;
    }
    if (slot === undefined) {
      snapshot?.acknowledge(frameIndex);
      return undefined;
    }
    if (snapshot) context.receipts.set(frameIndex, snapshot);
    command.onFinished.addOne(() => context.demand.commit(slot));
    command.onAborted.addOne(() => {
      context.demand.cancel(slot);
      context.receipts.delete(frameIndex);
      snapshot?.acknowledge(frameIndex);
    });
    return slot;
  }

  /** Mandatory final-cut status is independent for every View/shadow context. */
  encodeWorkStatusReadback(
    command: GPUCommandContext,
    work: GPUBuffer,
    frameIndex: number,
    shadow = false,
    consumer: object = shadow ? DEFAULT_SHADOW_CONTEXT : DEFAULT_MAIN_CONTEXT,
    world?: object,
  ): void {
    this.assertAlive();
    const context = this.context(consumer, shadow, shadow ? consumer : world);
    this.retainContext(context, command);
    if (!context.work) {
      const bytes = 3 * VIEW_GEOMETRY_CONTROL_BYTES;
      if (this.#feedbackBytes + bytes > this.#maxFeedbackBytes)
        throw new RangeError("Geometry work feedback exceeds capacity");
      context.work = new GpuGeometryDemandReadbackRingV1({
        device: this.#device,
        bytesPerSlot: VIEW_GEOMETRY_CONTROL_BYTES,
      });
      context.bytes += bytes;
      this.#feedbackBytes += bytes;
    }
    const ring = context.work;
    const slot = ring.encode(command.gpu_encoder, work, frameIndex, VIEW_GEOMETRY_CONTROL_BYTES);
    if (slot !== undefined) {
      command.onFinished.addOne(() => ring.commit(slot));
      command.onAborted.addOne(() => ring.cancel(slot));
    }
  }

  encodeShadowDemandReadback(
    command: GPUCommandContext,
    demandBuffer: GPUBuffer,
    frameIndex: number,
    consumer: object = DEFAULT_SHADOW_CONTEXT,
  ): number | undefined {
    this.assertAlive();
    const context = this.context(consumer, true, consumer);
    this.retainContext(context, command);
    context.lastAttempt = frameIndex;
    this.#lastShadowAttemptedFrame = Math.max(this.#lastShadowAttemptedFrame, frameIndex);
    return this.encodeFeedbackWindow(context, command, demandBuffer, frameIndex);
  }

  private updateFeedbackSummary(): void {
    const main = [...this.#contexts.values()].filter((context) => !context.shadow);
    const shadow = [...this.#contexts.values()].filter((context) => context.shadow);
    const summary = (contexts: readonly GeometryFeedbackContext[]) => ({
      frame: contexts.length ? Math.min(...contexts.map((context) => context.frame)) : -1,
      complete: contexts.length > 0 && contexts.every((context) => context.complete),
    });
    const mains = summary(main),
      shadows = summary(shadow);
    this.#mainFeedbackFrame = mains.frame;
    this.#mainFeedbackComplete = mains.complete;
    this.#shadowFeedbackFrame = shadows.frame;
    this.#shadowFeedbackComplete = shadows.complete;
    this.#costScale = shadow.length ? Math.min(...shadow.map((context) => context.costScale)) : 1;
    this.#shadowValid = shadow.length > 0 && shadow.every((context) => context.shadowValid);
    this.#shadowLimited = shadow.some((context) => context.shadowLimited);
    this.#costFrame = shadow.length ? Math.min(...shadow.map((context) => context.costFrame)) : -1;
  }

  /**
   * Encodes this frame's bounded mapping publication. Staged pages become
   * resident only when the submission carrying their encoded copies succeeds, so
   * an aborted frame leaves them staged for the next attempt.
   */
  preparePublication(command: GPUCommandContext, nowMs = performance.now(), frameIndex?: number): number {
    this.assertAlive();
    try {
      const published = this.encodePublication(command, nowMs);
      if (frameIndex !== undefined) {
        this.#publishedByFrame.set(frameIndex, published);
        if (this.#publishedByFrame.size > 64) {
          this.#publishedByFrame.delete(this.#publishedByFrame.keys().next().value!);
        }
      }
      return published;
    } catch (error) {
      // A later Product can fail after earlier Products installed candidates.
      // Roll back the whole encoder; none of those mappings may be submitted.
      command.abort(error);
      throw error;
    }
  }

  private encodePublication(command: GPUCommandContext, nowMs: number): number {
    if (this.#dirtyResidencies.size === 0) {
      return 0;
    }
    // Direct activation (retainAssets -> activatePages -> releaseStagedPages) can reclaim a
    // staged page asynchronously between scheduler drain and frame publication. Reconcile any
    // scheduler-submitted page whose staged slot residency already released before hinting.
    for (const [generation, residency] of this.#residencies) {
      const committed: number[] = [];
      const released: number[] = [];
      for (const page of this.#scheduler.stagedPageIds(generation)) {
        if (residency.stagedAtMs(page) !== undefined) continue;
        if (residency.pageLocation(page) !== undefined) committed.push(page);
        else released.push(page);
      }
      if (committed.length > 0) this.#scheduler.commitPublication(generation, committed);
      if (released.length > 0) this.#scheduler.releaseStaged(generation, released);
    }
    const encodeStarted = performance.now();
    let directExpired = false;
    for (const residency of this.#dirtyResidencies) {
      for (const page of residency.stagedPageIds) {
        const stagedAt = residency.stagedAtMs(page);
        if (stagedAt !== undefined && nowMs - stagedAt >= this.#maxPublicationWaitMs) {
          directExpired = true;
          break;
        }
      }
    }
    // Multiplicity/triangle damage predicts VSM dirty-page re-rasterization,
    // not physical geometry transfer or the normal main-view cut. On a stationary
    // camera with a decoded page backlog (cold-start fill or post-cut catch-up),
    // drain staged geometry at physical GPU transfer limits (128 pages / 8 MiB per
    // frame) instead of choking to costScale=0.125 (~2.5 pages/batch across 1,000+
    // frames), while keeping full VSM damage pacing whenever the camera is moving.
    const moving = this.#scheduler.cameraState === "moving";
    const stationaryBacklogBurst =
      !moving && (!this.#shadowValid || this.#scheduler.stagedCount > 0);
    const opportunity =
      stationaryBacklogBurst ||
      directExpired ||
      nowMs - this.#lastPublicationAt >= this.#publicationIntervalMs ||
      this.#scheduler.publicationUrgent(nowMs, this.#maxPublicationWaitMs);
    const movingScale = 0.5 * this.#publicationScale;
    const batchPages = moving
      ? Math.max(PUBLICATION_MIN_MOVING_PAGES, Math.floor(this.#publicationBatchPages * movingScale))
      : this.#publicationBatchPages;
    const batchPayloadBytes = moving
      ? Math.max(1, Math.floor(this.#publicationPayloadBytes * movingScale))
      : this.#publicationPayloadBytes;
    let shadowCost = false;
    for (const context of this.#contexts.values()) shadowCost ||= context.shadow;
    const applyShadowDamageCap = shadowCost && !stationaryBacklogBurst;
    // During camera motion, avoid starving decoded forest pages when a backlog accumulates in RAM:
    // enforce a Roofline-derived minimum effective scale (>= 0.35 -> >= 22.4 damage units / 700K tris,
    // fitting < 0.5 ms of VSM depth rasterization) and lift proportionally under large staged backlogs.
    const backlogLift =
      moving && this.#scheduler.stagedCount > batchPages * 2
        ? Math.min(1, 0.35 + (this.#scheduler.stagedCount - batchPages * 2) / Math.max(1, batchPages * 4))
        : 0.35;
    const effectiveCostScale = Math.max(this.#costScale, backlogLift);
    const batches = opportunity
      ? this.#scheduler.selectPublicationCandidates(batchPages, {
          nowMs,
          maxWaitMs: this.#maxPublicationWaitMs,
          maxPayloadBytes: batchPayloadBytes,
          maxMetadataBytes: this.#publicationMetadataBytes,
          maxMetadataRegions: this.#publicationMetadataRegions,
          maxDamageUnits: applyShadowDamageCap ? Math.max(1, 64 * effectiveCostScale) : undefined,
          maxTriangleWork: applyShadowDamageCap ? Math.max(1, 2_000_000 * effectiveCostScale) : undefined,
          hint: (generation, pageId) => {
            const residency = this.#residencies.get(generation);
            if (!residency) throw new Error("Geometry publication source disappeared");
            return residency.publicationHint(pageId);
          },
        })
      : [];
    const selected = new Map(batches.map((batch) => [batch.productGeneration, batch.pageIds]));
    let directRemaining = opportunity ? batchPages : 0;
    for (const batch of batches) {
      directRemaining -= batch.pageIds.length;
    }
    let publishedPages = 0;
    let payloadBytes = 0;
    let metadataBytes = 0;
    let effectiveGroups = 0;
    const uploads: BufferUploadRegion[] = [];
    command.onAborted.addOne(() => {
      if (uploads.length > 0) {
        this.#publicationAbortedBatches++;
      }
    });
    let remainingPayload = this.#publicationPayloadBytes;
    const orderedResidencies = new Set<VirtualGeometryResidency>();
    for (const batch of batches) {
      orderedResidencies.add(this.#residencies.get(batch.productGeneration)!);
    }
    for (const residency of this.#dirtyResidencies) {
      orderedResidencies.add(residency);
    }
    for (const residency of orderedResidencies) {
      if (!residency.publicationActive) {
        continue;
      }
      const generation = residency.productGeneration;
      const pages = [...(selected.get(generation) ?? [])];
      // Direct public staging uses the same frame path as scheduled IO.
      for (const page of residency.stagedPageIds) {
        if (directRemaining <= 0) {
          break;
        }
        if (this.#scheduler.state(generation, page) === "absent") {
          pages.push(page);
          directRemaining--;
        }
      }
      let admittedPayload = 0;
      const admitted: number[] = [];
      for (const page of pages) {
        const bytes =
          typeof residency.publicationPayloadBytes === "function"
            ? residency.publicationPayloadBytes(page)
            : (residency.publicationHint(page).payloadBytes ?? 0);
        if (admittedPayload + bytes > remainingPayload && (publishedPages > 0 || admitted.length > 0)) {
          continue;
        }
        admitted.push(page);
        admittedPayload += bytes;
      }
      const encoded = residency.preparePublication(command, admitted, {
        maxBytes: Math.max(0, this.#publicationMetadataBytes - metadataBytes),
        maxRegions: Math.max(0, this.#publicationMetadataRegions - uploads.length),
        allowOversize: uploads.length === 0
      }, uploads);
      publishedPages += encoded.length;
      const cost = residency.candidatePublicationCost;
      if (cost) {
        payloadBytes += cost.payloadBytes;
        remainingPayload = Math.max(0, remainingPayload - cost.payloadBytes);
        metadataBytes += cost.metadataBytes;
        effectiveGroups += cost.effectiveGroups;
      }
      const retiring = residency.candidateRetiringPageIds;
      const scheduled = pages.filter(
        (page) => encoded.includes(page) || residency.pageLocation(page) !== undefined,
      );
      if (scheduled.length === 0 && retiring.length === 0) {
        if (residency.stagedPageIds.length === 0) this.#dirtyResidencies.delete(residency);
        continue;
      }
      command.onFinished.addOne(() => {
        this.#scheduler.commitPublication(generation, scheduled);
        for (const page of retiring) {
          this.#scheduler.markRetiring(generation, page);
        }
        if (retiring.length > 0) {
          void command.gpuDone.then(
            () => {
              if (this.#destroyed) {
                return;
              }
              for (const page of retiring) {
                this.#scheduler.markRetired(generation, page);
              }
            },
            (error: unknown) => {
              this.#lastError = String(error);
            },
          );
        }
      });
    }
    if (uploads.length > 0) {
      const upload = command.uploadRegions(uploads);
      const copies = upload.copies;
      this.#publicationLastPages = publishedPages;
      this.#publicationLastRegions = uploads.length;
      this.#publicationLastCopies = copies;
      command.onFinished.addOne(() => {
        this.#lastPublicationAt = nowMs;
        this.#publicationCommittedBatches++;
        this.#publicationCommittedPages += publishedPages;
        this.#publicationPayloadTotal += payloadBytes;
        this.#publicationMetadataTotal += metadataBytes;
        this.#publicationRegionTotal += uploads.length;
        this.#publicationCopyTotal += copies;
        this.#publicationEffectiveGroups += effectiveGroups;
      });
    }
    this.#publicationLastEncodeMs = performance.now() - encodeStarted;
    return publishedPages;
  }

  /** Delayed workload calibration; never selects this frame's GPU work on CPU. */
  encodePublicationCostReadback(
    command: GPUCommandContext,
    allocation: GPUBuffer,
    rasterStatus: GPUBuffer,
    frameIndex: number,
    failures: GPUBuffer,
    consumer: object = DEFAULT_SHADOW_CONTEXT,
  ): void {
    if (
      (frameIndex % 8 !== 0 && !captureAmortizationOff("geometry.page-streaming-mod8")) ||
      (!this.#scheduler.preparingPages && !(this.#worldConvergence.get(consumer) ?? this.#observeConvergence))
    )
      return;
    const context = this.context(consumer, true, consumer);
    this.retainContext(context, command);
    if (!context.cost) {
      const bytesPerSlot = 8 + VSM_RASTER_STATUS_LIVE_BYTES + 32;
      const bytes = 3 * bytesPerSlot;
      if (this.#feedbackBytes + bytes > this.#maxFeedbackBytes)
        throw new RangeError("Geometry shadow status exceeds feedback capacity");
      context.cost = new GpuGeometryDemandReadbackRingV1({ device: this.#device, bytesPerSlot });
      context.bytes += bytes;
      this.#feedbackBytes += bytes;
    }
    const ring = context.cost;
    const slot = ring.encodeRegions(command.gpu_encoder, frameIndex, [
      { source: allocation, sourceOffset: 0, byteLength: 8 },
      { source: rasterStatus, sourceOffset: 0, byteLength: VSM_RASTER_STATUS_LIVE_BYTES },
      { source: failures, sourceOffset: 0, byteLength: 32 },
    ]);
    if (slot !== undefined) {
      command.onFinished.addOne(() => ring.commit(slot));
      command.onAborted.addOne(() => ring.cancel(slot));
    }
  }

  async consumeCompleted(completedFrame: number, nowMs = 0, stagingCpuBudgetMs = Infinity): Promise<GeometryPageStreamingPollEvidenceV1> {
    this.assertAlive();
    this.#replacementLimited = false;
    for (const residency of this.#residencies.values()) {
      residency.advanceStreamingTime(nowMs);
    }
    // A frame completion is also the scheduler clock. This advances delayed
    // retries even when the GPU produced no new demand this frame.
    this.#scheduler.tick(nowMs);
    let mappedSlots = 0,
      consumedReadbacks = 0,
      malformedReadbacks = 0;
    for (const context of [...this.#contexts.values()]) {
      // A preceding context's map may yield while another world retires.
      // The snapshot is only an iteration list, never a lease on its rings.
      if (this.#destroyed) return this.cancelledPoll(completedFrame);
      if (context.retired) continue;
      if (context.cost) await this.consumeCost(context, completedFrame);
      if (context.retired) continue;
      if (context.work) await this.consumeWorkStatus(context, completedFrame);
      if (context.retired) continue;
      if (this.#destroyed) return this.cancelledPoll(completedFrame);
      let results;
      try {
        results = await context.demand.poll(completedFrame);
      } catch (error) {
        // A failed map releases this ring's submitted siblings. Frozen windows
        // remain intact and are exported again, without losing active requests.
        for (const [frame, snapshot] of context.receipts) {
          if (frame >= completedFrame) continue;
          snapshot.acknowledge(frame);
          context.receipts.delete(frame);
        }
        throw error;
      }
      if (this.#destroyed) return this.cancelledPoll(completedFrame);
      if (context.retired) continue;
      mappedSlots += results.length;
      for (const result of results) {
        try {
          const low = new DataView(result.bytes).getUint32(12, true);
          // Export time cannot rejuvenate usage from an older frozen snapshot.
          const sourceFrame = result.frameIndex - ((result.frameIndex - low) >>> 0);
          if (sourceFrame < context.epoch) continue;
          const batch = this.#scheduler.ingestDemandReadback(
            result.bytes,
            nowMs,
            sourceFrame,
            context.identity,
          );
          const windowComplete = this.recordResidencyFeedback(batch, sourceFrame);
          const snapshot = context.receipts.get(result.frameIndex);
          const completedSnapshot = snapshot?.acknowledge(result.frameIndex, result.bytes);
          if (!snapshot || completedSnapshot) {
            // Only a complete frozen observation advances the certificate.
            // Large usage snapshots span several exports; their intermediate
            // windows neither revoke a prior certificate nor certify a new one.
            context.frame = sourceFrame;
            context.complete = windowComplete;
          } else if (batch.header!.overflow !== 0 || batch.header!.attempted !== 0) {
            // New/frozen misses invalidate immediately, including active misses
            // encoded by the producer while an older snapshot is exporting.
            context.complete = false;
          }
          if (completedSnapshot) {
            context.evictionFrame = sourceFrame;
            this.#scheduler.finishDemandSnapshot(context.identity, sourceFrame, context.shadow);
          }
          consumedReadbacks++;
        } catch (error) {
          context.complete = false;
          this.#lastError = error instanceof Error ? error.message : String(error);
          malformedReadbacks++;
        } finally {
          context.receipts.get(result.frameIndex)?.acknowledge(result.frameIndex);
          context.receipts.delete(result.frameIndex);
          context.demand.release(result.slotIndex);
        }
      }
    }
    this.updateFeedbackSummary();
    this.#scheduler.tick(nowMs);
    const pageResidency = (identity: { productTableSlot: number; productGeneration: number }) => {
      const residency = this.#residencies.get(identity.productGeneration);
      if (
        residency === undefined ||
        !residency.publicationActive ||
        residency.productTableSlot !== identity.productTableSlot
      ) {
        throw new Error("Geometry completion targets an unregistered slot/generation");
      }
      return residency;
    };
    let stagedPages = 0;
    let blockedAllocationPages = 0;
    let awaitingRetirement = false;
    const blocked: Array<{
      residency: VirtualGeometryResidency;
      demand: GeometryPageDemandV1;
      request: GeometryPageAllocationRequest;
    }> = [];
    const sink = {
      uploadCost: (
        page: GeometryPageProductV1,
        identity: GeometryPageDemandV1,
      ) => pageResidency(identity).uploadCost(page),
      stagePage: (
        page: GeometryPageProductV1,
        identity: GeometryPageDemandV1,
      ) => {
        const residency = pageResidency(identity);
        const resident = residency.pageLocation(page.pageId) !== undefined;
        const staged = residency.tryStagePage(page) !== false;
        if (staged && resident) return "resident" as const;
        if (staged) {
          stagedPages++;
        } else if (residency.allocationGrowing) {
          // Measured on Zorah (review 10.20): every eviction came from this
          // path while the pool was still growing below its budget. Waiting
          // for growth keeps pages the camera just left resident.
          this.#growthDeferredPages++;
        } else if (!residency.allocationFrozen) {
          const request = residency.allocationRequest(page);
          blocked.push({ residency, demand: identity, request });
          blockedAllocationPages++;
        }
        return staged;
      },
    };
    let hiddenBytes = 0;
    for (const residency of this.#dirtyResidencies) {
      hiddenBytes += residency.stagedUploadBytes;
    }
    let uploadedBytes = this.#scheduler.drainStageBudget(
      sink,
      Math.max(0, this.#scheduler.stagingCapacityBytes - hiddenBytes),
      stagingCpuBudgetMs
    );
    const feedbackFrame = this.evictionFeedbackFrame();
    if (blockedAllocationPages > 0 && feedbackFrame >= 0) {
      // This is a frame-between pump, never a current-frame control round trip.
      // The next ordinary frame revokes mappings before its consumers run.
      // Its completion fence also covers every earlier submitted consumer.
      const pending: GeometryPageLease[] = [];
      const protectedPages = new Map<number, Map<number, unknown>>();
      for (const [generation, references] of this.#queryReferences) {
        protectedPages.set(generation, new Map(references));
      }
      // A requested fine page must not buy its slot by evicting its own
      // resident ancestors, including siblings waiting in this Stage batch.
      for (const entry of blocked) {
        const generation = entry.residency.productGeneration;
        let pages = protectedPages.get(generation);
        if (!pages) protectedPages.set(generation, (pages = new Map()));
        for (const page of entry.residency.replacementDependencyPages(entry.demand.pageId)) pages.set(page, true);
      }
      let candidates: GeometryResidencyReplacementCandidate[] = [];
      for (const residency of this.#residencies.values()) {
        if (!residency.publicationActive) {
          continue;
        }
        for (const lease of residency.pendingRetirementLeases) {
          pending.push(lease);
        }
        for (const candidate of residency.replacementCandidates(feedbackFrame, protectedPages.get(residency.productGeneration))) {
          candidates.push(candidate);
        }
      }
      blocked.sort((left, right) => {
        const a = geometryResidencyBid(left.demand), b = geometryResidencyBid(right.demand);
        return b.category - a.category || b.priority - a.priority;
      });
      // Headroom: a full pool reclaims stale/no-use pages for the whole
      // blocked working set in one pump, even while earlier retirements are
      // still waiting for their fence. Pending bytes are already future
      // capacity, so they reduce the target instead of blocking the reclaim.
      // Root/query/DAG/usage protection was applied to `candidates` above.
      let pendingBytes = 0;
      for (const lease of pending) {
        pendingBytes += lease.allocatedBytes;
      }
      let blockedBytes = 0;
      for (const entry of blocked) {
        blockedBytes += entry.request.bytes;
      }
      const headroomTarget =
        Math.min(blockedBytes, HEADROOM_PUBLICATION_BATCHES * this.#publicationPayloadBytes) +
        this.#publicationPayloadBytes;
      const headroom = selectGeometryUnusedHeadroom(
        candidates,
        headroomTarget - pendingBytes,
        HEADROOM_PUBLICATION_BATCHES * this.#publicationBatchPages
      );
      if (headroom.length > 0) {
        for (const page of headroom) {
          this.retirePages([page.pageId], page.residency);
          pending.push(page.lease);
          this.#replacementPages++;
          this.#replacementBytes += page.bytes;
        }
        const reclaimed = new Set(headroom);
        candidates = candidates.filter((candidate) => !reclaimed.has(candidate));
      }
      // Live victims still need one paid exact plan per pump.
      for (const entry of blocked) {
        this.#replacementAttempts++;
        const plan = planGeometryReplacement(geometryResidencyBid(entry.demand), candidates,
          pages => entry.residency.canAllocateAfterRetiring(entry.request, [...pending, ...pages.map(page => page.lease)]));
        if (plan === undefined) {
          this.#replacementDenied++;
          this.#replacementLimited = true;
          continue;
        }
        this.#replacementLimited = false;
        if (plan.length === 0) {
          this.#replacementWaiting++;
          awaitingRetirement = true;
        } else {
          this.#replacementPlans++;
          // Never spend an active incoming bid on multiple plans.
          for (const page of plan) {
            this.retirePages([page.pageId], page.residency);
            this.#replacementPages++;
            this.#replacementBytes += page.bytes;
          }
        }
        // One active bid per pump. Headroom above already covers unused pages.
        break;
      }
    }
    if (stagedPages > 0) {
      this.#allocationBlockedPumps = 0;
      this.#allocationPressure = null;
    } else if (this.#replacementLimited || awaitingRetirement) {
      // A rejected bid or protected working set is an explicit quality/capacity
      // limit, not a corrupt allocator or terminal streaming failure.
      this.#allocationBlockedPumps = 0;
      this.#allocationPressure = null;
    } else if (blockedAllocationPages > 0) {
      this.#allocationBlockedPumps++;
      if (this.#allocationBlockedPumps >= 120) {
        this.#allocationPressure =
          "Geometry current-view allocation remains unserviceable after 120 delayed pumps; inspect byte/node/lease/growth budget and thrash diagnostics";
      }
    } else if (this.#scheduler.refinementState().pending === 0) {
      this.#allocationBlockedPumps = 0;
      this.#allocationPressure = null;
    }
    this.#lastPoll = Object.freeze({
      completedFrame,
      mappedSlots,
      consumedReadbacks,
      malformedReadbacks,
      uploadedBytes,
      stagedPages,
    });
    return this.#lastPoll;
  }

  private evictionFeedbackFrame(): number {
    let frame = Infinity;
    for (const context of this.#contexts.values()) {
      if (context.lastAttempt < 0) continue;
      if (context.evictionFrame < context.epoch) return -1;
      frame = Math.min(frame, context.evictionFrame);
    }
    return Number.isFinite(frame) ? frame : -1;
  }

  private async consumeCost(context: GeometryFeedbackContext, completedFrame: number): Promise<void> {
    const ring = context.cost!;
    const results = await ring.poll(completedFrame);
    if (this.#destroyed || context.retired) return;
    for (const result of results) {
      try {
        if (result.frameIndex < context.epoch) continue;
        const words = new Uint32Array(result.bytes);
        this.#costFrame = result.frameIndex;
        context.costFrame = result.frameIndex;
        this.#dirtyPages = words[0]!;
        this.#selectedPages = words[1]!;
        this.#trianglePageIncidences = words[11]! + words[13]! * 0x100000000;
        this.#shadowStatus = Object.freeze({
          allocationMisses: words[14]!,
          evictions: words[15]!,
          coarseMisses: words[17]!,
          rasterFailure: words[2]!,
          pendingPages: words[21]!,
          sourceVertices: words[9]!,
          sourceTriangles: words[10]!,
          expectedChunks: words[3]!,
          completedChunks: words[4]!,
          rejectedTriangles: words[12]!,
        });
        this.#shadowLimited = words[14] !== 0 || words[15] !== 0 || words[17] !== 0;
        this.#shadowValid = words[0] === 0 && words[1] === 0 && !this.#shadowLimited && words[2] === 0;
        context.shadowLimited = this.#shadowLimited;
        context.shadowValid = this.#shadowValid;
        const selected = Math.max(1, this.#selectedPages);
        // Preserve the previous 4096 meshlet/page envelope while changing
        // units to real unique vertices, triangles and triangle/page hits.
        // These are conservative 256V/128T ABI ceilings, not GPU milliseconds.
        const load = Math.max(
          1,
          this.#dirtyPages / selected,
          words[9]! / (selected * 4096 * 256),
          words[10]! / (selected * 4096 * 128),
          this.#trianglePageIncidences / (selected * 4096 * 128),
        );
        // Symmetric EMA (0.25 down / 0.25 up) with 0.35 Roofline floor prevents a single transient
        // shadow spike during camera motion from pinning costScale at 0.125 and starving forest streaming.
        const target = Math.max(0.35, 1 / Math.sqrt(load));
        context.costScale += (target - context.costScale) * 0.25;
      } finally {
        ring.release(result.slotIndex);
      }
    }
  }

  private async consumeWorkStatus(context: GeometryFeedbackContext, completedFrame: number): Promise<void> {
    const ring = context.work!;
    const shadow = context.shadow;
    const statuses = await ring.poll(completedFrame);
    if (this.#destroyed || context.retired) {
      return;
    }
    let failure: Error | undefined;
    for (const status of statuses) {
      try {
        const header = viewGeometryControlSnapshot(status.bytes);
        this.#workStatus = Object.freeze({ frameIndex: status.frameIndex, shadow, header });
        this.#packetScaledBins += header.packetScaledBins;
        if (shadow) {
          this.#shadowTraversalDropped += header.traversalDropped;
        } else {
          this.#traversalPeakWave = Math.max(this.#traversalPeakWave, header.traversalPeakWave);
          if (header.packetDroppedTriangles > 0 || header.traversalDropped > 0) {
            this.#packetOverflowFrames++;
            this.#packetDroppedTriangles += header.packetDroppedTriangles;
            this.#traversalDropped += header.traversalDropped;
            this.#packetOverflowLastFrame = status.frameIndex;
          }
        }
        if (status.frameIndex >= context.epoch) context.qualityTargetUnmet = false;
        if (header.status !== 0 || header.generation === 0) {
          failure ??= new Error(
            `${shadow ? "Shadow" : "Main"} View geometry frame ${status.frameIndex} failed: status=${header.status}, generation=${header.generation}`,
          );
        }
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
      } finally {
        ring.release(status.slotIndex);
      }
    }
    if (failure) {
      this.#lastError = failure.message;
      throw failure;
    }
  }

  private recordResidencyFeedback(batch: GeometryPageDemandBatchV1, frameIndex: number): boolean {
    const header = batch.header!;
    const words = batch.words;
    for (let index = 0; index < batch.count; index++) {
      const at = index * 4;
      const pageId = words[at + 2]!;
      const flags = words[at + 3]!;
      const residency = this.#residencies.get(words[at + 1]!);
      if (
        residency === undefined ||
        !residency.publicationActive ||
        words[at] !== residency.productTableSlot ||
        pageId >= residency.descriptor.pageRecords.byteLength / 32
      )
        continue;
      residency.recordStreamingBid(pageId, flags);
      if ((flags & GEOMETRY_PAGE_DEMAND_FLAG_RESIDENT_USAGE) !== 0) {
        residency.touchPage(pageId, frameIndex);
        continue;
      }
      residency.recordDemand(
        pageId,
        frameIndex,
        (flags & (GEOMETRY_PAGE_DEMAND_FLAG_CURRENT_VIEW_MISSING | GEOMETRY_PAGE_DEMAND_FLAG_SHADOW)) !== 0,
        (flags & GEOMETRY_PAGE_DEMAND_FLAG_PREDICTIVE) !== 0,
      );
    }
    return (
      header.overflow === 0 &&
      header.attempted <= header.capacity &&
      header.usageOverflow === 0 &&
      header.usageAttempted <= header.usageCapacity
    );
  }

  /** Couples a submission completion token to the delayed frame poll. */
  consumeAfterCompletion(
    frameIndex: number,
    completion: PromiseLike<void>,
    nowMs?: number,
    stagingCpuBudgetMs = Infinity,
  ): Promise<GeometryPageStreamingPollEvidenceV1> {
    if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) {
      throw new RangeError("Geometry page streaming frame index must be non-negative");
    }
    const existing = this.#completionPolls.get(frameIndex);
    if (existing) {
      if (existing.completion !== completion)
        throw new Error("One geometry frame has conflicting submit tokens");
      return existing.poll;
    }
    const poll = Promise.resolve(completion)
      .then(async () => {
        if (this.#destroyed) return this.cancelledPoll(frameIndex + 1);
        this.#observeGpuCompletion(frameIndex);
        const consume = this.#pollTail.then(() =>
          this.#destroyed
            ? this.cancelledPoll(frameIndex + 1)
            : this.consumeCompleted(frameIndex + 1, nowMs ?? performance.now(), stagingCpuBudgetMs),
        );
        this.#pollTail = consume.catch((error) => {
          this.#lastError = String(error);
        });
        return consume;
      })
      .catch((error) => {
        if (this.#destroyed) return this.cancelledPoll(frameIndex + 1);
        throw error;
      });
    this.#completionPolls.set(frameIndex, { completion, poll });
    void poll.then(
      () => {
        // Later Views in this submission can still join the completed promise.
        // Retain only the short delayed window, independent of model/page count.
        for (const frame of this.#completionPolls.keys()) {
          if (frame < frameIndex - 3) this.#completionPolls.delete(frame);
        }
      },
      () => undefined,
    );
    return poll;
  }

  private cancelledPoll(completedFrame: number): GeometryPageStreamingPollEvidenceV1 {
    return Object.freeze({
      completedFrame,
      cancelled: true,
      mappedSlots: 0,
      consumedReadbacks: 0,
      malformedReadbacks: 0,
      uploadedBytes: 0,
      stagedPages: 0,
    });
  }

  /** O(1) production pressure input; full evidence is a diagnostic operation. */
  /**
   * Completion cadence of submitted frames. Only frames that published pages
   * while the camera moved can shrink the next moving batch; quiet frames set
   * the scene's own cadence so a scene that is slower than 60 Hz without any
   * publication does not starve streaming.
   */
  #observeGpuCompletion(frameIndex: number): void {
    const now = performance.now();
    const published = this.#publishedByFrame.get(frameIndex) ?? 0;
    this.#publishedByFrame.delete(frameIndex);
    const interval = this.#gpuDoneAt > 0 ? now - this.#gpuDoneAt : 0;
    this.#gpuDoneAt = now;
    // First frame, pauses and hidden tabs carry no cadence information.
    if (interval <= 0 || interval > 250) {
      return;
    }
    if (published === 0) {
      this.#gpuQuietIntervalMs =
        this.#gpuQuietIntervalMs === 0 ? interval : this.#gpuQuietIntervalMs * 0.9 + interval * 0.1;
      this.#publicationScale = Math.min(1, this.#publicationScale + PUBLICATION_SCALE_STEP);
      return;
    }
    if (this.#scheduler.cameraState !== "moving") {
      this.#publicationScale = 1;
      return;
    }
    const baseMs = this.#gpuQuietIntervalMs > 0 ? this.#gpuQuietIntervalMs : interval;
    const deltaBudgetMs = Math.min(PUBLICATION_MARGINAL_RATIO * baseMs, PUBLICATION_MARGINAL_CAP_MS);
    const target = baseMs + deltaBudgetMs;
    if (interval > target) {
      this.#publicationScale = Math.max(PUBLICATION_MIN_SCALE, this.#publicationScale * 0.5);
      this.#publicationScaleDowns++;
    } else {
      this.#publicationScale = Math.min(1, this.#publicationScale + PUBLICATION_SCALE_STEP);
    }
  }

  get lastPoll(): GeometryPageStreamingPollEvidenceV1 | null {
    return this.#lastPoll;
  }

  evidence(): GeometryPageStreamingRuntimeEvidenceV1 {
    return Object.freeze({
      feedbackMemory: Object.freeze({
        allocatedBytes: this.#feedbackBytes,
        limitBytes: this.#maxFeedbackBytes,
        activeContexts: this.#contexts.size,
        retiringContexts: this.#retiredContexts.size,
      }),
      readback: this.feedbackEvidence(false),
      shadowReadback: this.feedbackEvidence(true),
      scheduler: this.#scheduler.evidence(),
      residency: this.#residency.evidence(),
      lastPoll: this.#lastPoll,
      lastError: this.#lastError,
      replacement: Object.freeze({
        growthDeferredPages: this.#growthDeferredPages,
        attempts: this.#replacementAttempts,
        denied: this.#replacementDenied,
        waitingForRetirement: this.#replacementWaiting,
        plans: this.#replacementPlans,
        pages: this.#replacementPages,
        bytes: this.#replacementBytes,
        limited: this.#replacementLimited
      }),
      ...(this.#workStatus === undefined ? {} : { workStatus: this.#workStatus }),
      packetOverflow: Object.freeze({
        frames: this.#packetOverflowFrames,
        droppedTriangles: this.#packetDroppedTriangles,
        scaledBins: this.#packetScaledBins,
        traversalDropped: this.#traversalDropped,
        peakWave: this.#traversalPeakWave,
        shadowTraversalDropped: this.#shadowTraversalDropped,
        lastFrame: this.#packetOverflowLastFrame
      }),
      products: Object.freeze([...this.#residencies.values()].map((residency) => residency.evidence())),
      contentRevision: this.#contentRevision,
      publication: Object.freeze({
        lastCommittedAtMs: Number.isFinite(this.#lastPublicationAt) ? this.#lastPublicationAt : null,
        costScale: this.#costScale,
        costFrame: this.#costFrame,
        dirtyPages: this.#dirtyPages,
        selectedPages: this.#selectedPages,
        trianglePageIncidences: this.#trianglePageIncidences,
        shadowValid: this.#shadowValid,
        shadowLimited: this.#shadowLimited,
        committedBatches: this.#publicationCommittedBatches,
        committedPages: this.#publicationCommittedPages,
        payloadBytes: this.#publicationPayloadTotal,
        metadataBytes: this.#publicationMetadataTotal,
        metadataRegions: this.#publicationRegionTotal,
        metadataCopies: this.#publicationCopyTotal,
        effectiveGroups: this.#publicationEffectiveGroups,
        abortedBatches: this.#publicationAbortedBatches,
        lastEncodeMs: this.#publicationLastEncodeMs,
        lastPages: this.#publicationLastPages,
        gpuScale: this.#publicationScale,
        gpuScaleDowns: this.#publicationScaleDowns,
        gpuQuietIntervalMs: this.#gpuQuietIntervalMs,
        marginalBudgetMs:
          this.#gpuQuietIntervalMs > 0
            ? Math.min(PUBLICATION_MARGINAL_RATIO * this.#gpuQuietIntervalMs, PUBLICATION_MARGINAL_CAP_MS)
            : PUBLICATION_MARGINAL_CAP_MS,
        usesFixed60HzTarget: false as const,
        lastMetadataRegions: this.#publicationLastRegions,
        lastMetadataCopies: this.#publicationLastCopies,
        shadowStatus: this.#shadowStatus,
      }),
      feedback: Object.freeze({
        mainFrame: this.#mainFeedbackFrame,
        mainComplete: this.#mainFeedbackComplete,
        shadowFrame: this.#shadowFeedbackFrame,
        shadowComplete: this.#shadowFeedbackComplete,
        lastShadowAttemptedFrame: this.#lastShadowAttemptedFrame,
        evictionSafeFrame: this.evictionFeedbackFrame(),
      }),
    });
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    // The scheduler registration is owned by this runtime.  Remove the
    // generation before dropping the readback rings so pending reads cannot
    // publish pages against a lost/released residency, including callers that
    // supplied an external scheduler.
    for (const [generation, residency] of this.#residencies) {
      residency.releaseStagedPages(this.#scheduler.stagedPageIds(generation));
      this.#scheduler.unregisterProduct(generation);
    }
    for (const unsubscribe of this.#publicationSubscriptions.values()) {
      unsubscribe();
    }
    this.#publicationSubscriptions.clear();
    this.#residencies.clear();
    for (const unsubscribe of this.#workSubscriptions.values()) unsubscribe();
    this.#workSubscriptions.clear();
    this.#dirtyResidencies.clear();
    this.#queryConsumers.clear();
    this.#queryCuts.clear();
    this.#queryReferences.clear();
    this.#completionPolls.clear();
    for (const context of this.#contexts.values()) {
      context.retired = true;
      this.destroyContext(context);
    }
    this.#contexts.clear();
    for (const context of this.#retiredContexts) this.destroyContext(context);
    this.#retiredContexts.clear();
  }

  private feedbackEvidence(shadow: boolean) {
    const total = { submitted: 0, overflow: 0, inUse: 0, ready: 0 };
    for (const context of this.#contexts.values()) {
      if (context.shadow !== shadow) continue;
      const evidence = context.demand.evidence();
      for (const name of ["submitted", "overflow", "inUse", "ready"] as const) total[name] += evidence[name];
    }
    return Object.freeze(total);
  }

  private assertAlive(): void {
    if (this.#destroyed) throw new Error("Geometry page streaming runtime is destroyed");
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let index = 0; index < a.byteLength; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}
