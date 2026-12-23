import type { GeometryPageReadPurpose } from "../geometry-product/GeometryProductV1.js";
import { residentClusterPageByteBound } from "../geometry-product/ResidentClusterPage.js";
import { locateImageItem, copyImagePayloadBinding } from "../ImageTexturePayload.js";
import {
  geometryAnalysisPeak,
  importGeometryAnalysis,
  preparedGeometryAnalysis,
  type GeometryAnalysisTask,
  type GeometryAnalysisResult,
  type GeometryMetadataTask,
  type GeometryMetadataResult,
  type GeometryPackDirectory,
} from "../geometry-product/GeometryProductAnalysis.js";
import {
  captureWorkerGeometryDescriptor,
  type GeometryProductDescriptorV1,
} from "../geometry-product/GeometryProductV1.js";
import { AssetWorkerPool, assertAssetWorkerResult } from "./AssetWorkerPool.js";
import {
  cookedGeometrySpans,
  COOKED_GEOMETRY_PROTOCOL_VERSION,
  type CookedAssetResult,
  type CookedAssetTask,
  type CookedGeometryRegistration,
  type CookedTaskHeader,
} from "./CookedAssetProtocol.js";
import type { GeometryForwardedIndices } from "../geometry-product/GeometryForwardedIndices.js";
import type {
  CookedGeometryBatch,
  CookedGeometryBatchInput,
  CookedGeometryBatchResult,
  CookedWorkerIoPorts,
} from "./CookedAssetProtocol.js";
import { RangeIoTransport, type RangeIoClientLink, type RangeIoStagedRead } from "../RangeIoTransport.js";
import { loadAssetBatch } from "../AssetLoadBatch.js";
import {
  markPageIntegrityPreverifiedV1,
  type GeometryPageProductV1,
} from "../geometry-product/GeometryProductV1.js";
import {
  importPreparedResidentPage,
  releasePreparedPage,
} from "../geometry-product/GeometryProductResidentAttributes.js";
import { CookedAssetCredit } from "./CookedAssetCredit.js";
import { SharedGeometryRegistrations } from "./SharedGeometryRegistrations.js";
import {
  IMAGE_TEXTURE_LIMITS,
  checkedImageHash,
  checkedImageInteger,
  imageTextureHash,
  readImageTextureDirectory,
  writeImageTextureDirectory,
  type ImageTextureDirectory,
} from "../ImageTextureProduct.js";
import {
  ImageTextureLease,
  closeImageTextureResult,
  imageTaskPeak,
  imageTextureTask,
  registerImageDirectorySnapshot,
  type ImageTextureResult,
  type ImageTextureTask,
} from "./ImageTexturePreparation.js";
import type { ImageTextureImportTask, ImageTextureImportResult } from "./ImageTextureImport.js";
import { geometryQueryIndex } from "../geometry-product/GeometryQueryProduct.js";

import { imageRanges, fetchImageRange, fetchImageItem } from "./ImageTextureDelivery.js";

/** Each successful callback takes the exclusive lease. Unrelated page failures
 * do not revoke an already delivered lease; the consumer owns its retirement. */
export interface ImagePageDelivery {
  ready(id: number, lease: ImageTextureLease): void;
  failed(id: number, error: unknown): void;
}
import type { AssetAccessObserver, AssetAccessEvent } from "../AssetRelease.js";
import { HttpRangeReadablePackV6, OegPackV6Error, rangeFetchPriority } from "../OegPackV6.js";
import type { AssetRangeRead } from "../AssetRangeScheduler.js";
import type { ReleaseStartupTask, ReleaseStartupResult } from "../ReleaseStartup.js";

const MiB = 1024 * 1024;
/** Default in-flight encoded input and decoded-but-unconsumed output credit. */
const DEFAULT_ENCODED_CREDIT = 48 * MiB;
const DEFAULT_READY_CREDIT = 192 * MiB;
/** Gather window for cross-Model geometry range planning (ms). */
const GEOMETRY_GATHER_MS = 3;
/**
 * One coalesced geometry range request: its largest extent and the largest
 * hole between two useful spans inside it. A refill after a camera move reads
 * thousands of ~180 KiB pages from a few hundred 16 MiB shards; per-request
 * browser overhead, not bandwidth, bounded it.
 */
const GEOMETRY_ENVELOPE_MAX_BYTES = 4 * MiB;
// With 1 MiB holes and overfetch up to the useful bytes, a close-up fetched
// 23% more than it used while the browser transport (~160 MiB/s) was the bound.
const GEOMETRY_ENVELOPE_MAX_GAP_BYTES = 64 * 1024;
/** Hole bytes allowed per useful byte inside one envelope. */
const GEOMETRY_ENVELOPE_MAX_OVERFETCH = 0.125;
/** One decode Worker task (the Worker protocol accepts at most 16 tasks). */
const GEOMETRY_WORKER_BATCH_TASKS = 16;
const GEOMETRY_WORKER_BATCH_BYTES = 8 * MiB;
/**
 * Preparation credit a scheduler read of `decodedBytes` (geometry + query) may
 * take, used only for admission: encoded copies (≤ decoded) ×2–3 plus decoded
 * ×3 and the ready lease. Over-estimating only makes the scheduler wait at its
 * own queue instead of inside this credit.
 */
const GEOMETRY_ADMISSION_TOTAL_FACTOR = 5;
const GEOMETRY_ADMISSION_READY_FACTOR = 2;

/** The single admission point a geometry scheduler consults before starting a read (review 10.6 D3). */
export interface GeometryReadAdmissionV1 {
  /** True when a read of `decodedBytes` would be admitted by preparation credit without queueing. */
  fits(decodedBytes: number): boolean;
  /** Called after preparation credit is returned; a held scheduler should pump again. */
  subscribe(listener: () => void): () => void;
}

type GeometryInit = CookedGeometryRegistration["init"];

interface GeometryFrontierEntry {
  readonly task: CookedAssetTask;
  readonly bytes: number;
  readonly registration?: { key: string; value: CookedGeometryRegistration; bytes: number };
  readonly priority: 0 | 1 | 2;
  readonly signal: AbortSignal;
  readonly resolve: (result: CookedAssetResult) => void;
  readonly reject: (error: unknown) => void;
}

/** One encoded byte span a geometry task needs. */
interface GeometryFrontierItem {
  readonly entry: number;
  readonly uri: string;
  readonly offset: string;
  readonly bytes: number;
  readonly init: GeometryInit;
}

/** A coalesced range fetch shared by every item inside [start, end). */
interface GeometryEnvelope {
  readonly uri: string;
  readonly start: bigint;
  readonly end: bigint;
  readonly init: GeometryInit;
  readonly read: AssetRangeRead | undefined;
  readonly abort: AbortController;
  /** Decode tasks that take slices; 1 lets that task take the payload whole. */
  consumers: number;
  /** Decode batches that have not settled yet; a staged envelope is released at 0. */
  remaining: number;
  settled: boolean;
  /** Inline payload, or null once a staged envelope is in its IO Worker. */
  promise: Promise<Uint8Array<ArrayBuffer> | null>;
  /** Staged envelopes: resolves when the IO Worker read has started (after IO admission). */
  opened?: Promise<RangeIoStagedRead>;
  staged?: RangeIoStagedRead;
  addUser(signal: AbortSignal): void;
}

/** Equal own fields share a transport; opaque bodies/options require identity. */
function sameGeometryInit(left: GeometryInit, right: GeometryInit): boolean {
  if (left === right) {
    return true;
  }
  const keys = Object.keys(right) as (keyof GeometryInit)[];
  return (
    Object.keys(left).length === keys.length &&
    keys.every((key) => Object.hasOwn(left, key) && Object.is(left[key], right[key]))
  );
}
interface ImageDirectoryRegistration {
  readonly cacheIdentity: number;
  readonly directory: ImageTextureDirectory;
  readonly controller: AbortController;
  readonly leases: Set<ImageTextureLease>;
  readonly charge: number;
  indexBytes: number;
}

/** Device-independent Cooked CPU owner. The pool never creates GPU objects.
 * Temporary work is admitted before fetch; immutable returned/replay bytes are
 * caller-owned. Session cancellation terminates active tasks via the pool. */
export class CookedAssetPreparation {
  readonly #geometryAnalyses = new WeakMap<
    GeometryProductDescriptorV1,
    {
      controller: AbortController;
      promise: Promise<void>;
      readers: number;
      settled: boolean;
    }
  >();
  readonly #pool: AssetWorkerPool;
  readonly #geometryRetryCounts = new WeakMap<GeometryFrontierEntry, number>();
  #geometryRetries = 0;
  /** One shared copy per Product registration value, posted to every Worker. */
  readonly #sharedRegistrations = new SharedGeometryRegistrations<object, object>(256 * MiB);
  readonly #decoderReservedBytes: number;
  readonly #credit: CookedAssetCredit;
  // Separate IO admission from Worker and byte capacity. A smaller Worker
  // profile may run fewer simultaneous requests, but never bypasses this cap.
  readonly #io: CookedAssetCredit;
  readonly #imageLeases = new Map<string, Set<ImageTextureLease>>();
  readonly #imageDirectories = new Map<string, Map<ImageTextureDirectory, ImageDirectoryRegistration>>();
  readonly #localImagePayloads = new Map<ImageTextureDirectory, ReadonlyMap<string, ArrayBuffer>>();
  #imageDirectoryBytes = 0;
  #localReplayBytes = 0;
  readonly #decodedImages = new Map<
    string,
    { lease: ImageTextureLease; bytes: number; session: string; expires: number }
  >();
  #decodedImageTimer: ReturnType<typeof setTimeout> | undefined;
  #decodedImageBytes = 0;
  #decodedImageHits = 0;
  #task = 0;
  #disposed = false;
  readonly #sessions = new Map<string, AbortController>();
  readonly #geometryRegistrations = new Map<string, CookedGeometryRegistration>();
  readonly #readyLeases = new Map<string, Set<ReturnType<typeof geometryReadyLease>>>();
  #encodedBytes = 0;
  #ioMs = 0;
  #busyMs = 0;
  readonly #geometryPhaseMs: Record<string, number> = {
    block: 0,
    validate: 0,
    hash: 0,
    query: 0,
    attributesIndex: 0,
    attributesSetup: 0,
    attributes: 0,
    draw: 0,
  };
  #ranges = 0;
  #geometryFetchedBytes = 0;
  #geometryHttpRanges = 0;
  readonly #sessionMetrics = new Map<string, { encodedBytes: number; ranges: number }>();
  readonly #accessObservers = new Map<string, AssetAccessObserver>();
  readonly #maxConcurrentRanges: number;
  readonly #rangeReaders = new Map<string, AssetRangeRead>();
  /** Explicit transport (tests), or undefined for the page's shared one. */
  readonly #rangeIoOption: RangeIoTransport | null | undefined;
  /** The transport cooked Workers are linked to; staging only while it is still current. */
  #rangeIo: RangeIoTransport | null | undefined;
  readonly #ioLinks = new Map<Worker, RangeIoClientLink>();
  #geometryStagedRanges = 0;

  setRangeReader(session: string, read: AssetRangeRead): void {
    this.#assertSession(session);
    this.#rangeReaders.set(session, read);
  }

  rangeReader(session: string): AssetRangeRead | undefined {
    return this.#rangeReaders.get(session);
  }

  async planStartup(
    bytes: Uint8Array<ArrayBuffer>, identity: string, scene: string,
    frustum: readonly number[], marginMeters: number, signal?: AbortSignal,
  ) {
    const session = this.openSession();
    const combined = this.#signal(session, signal);
    let release: (() => void) | undefined;
    try {
      release = await this.#credit.acquire({ total: bytes.byteLength * 12, encoded: bytes.byteLength, ready: 0 }, 0, combined);
      const task: ReleaseStartupTask = { version: 14, kind: "release-startup", session,
        task: ++this.#task, bytes: bytes.buffer, identity, scene, frustum, marginMeters };
      const result = await this.#pool.submit<ReleaseStartupTask, ReleaseStartupResult>({
        request: task, transfer: [task.bytes], estimatedPeakBytes: bytes.byteLength * 12,
        priority: 0, signal: combined,
      });
      assertAssetWorkerResult(result);
      this.#assertSession(session, combined);
      if (result.version !== 14 || result.kind !== task.kind || result.session !== session || result.task !== task.task) {
        throw new Error("Startup Worker receipt identity mismatch");
      }
      if (!result.ok) throw new Error(result.message);
      if (result.plan.scene !== scene) throw new Error("Startup receipt scene mismatch");
      return result.plan;
    } finally {
      release?.();
      this.closeSession(session);
    }
  }

  constructor(
    options: {
      maxWorkers?: number;
      maxConcurrentRanges?: number;
      maxTemporaryBytes?: number;
      createWorker?: () => Worker | Promise<Worker>;
      maxEncodedBytes?: number;
      /** Range IO Workers that stage geometry for decode Workers; null keeps bytes on this thread. */
      rangeIo?: RangeIoTransport | null;
    } = {},
  ) {
    this.#rangeIoOption = options.rangeIo;
    // HTTP and decode are independent stages. Range lanes overlap per-request
    // latency; encoded/ready byte credit still bounds prefetch memory. A moved
    // camera refills thousands of one-page reads across hundreds of Products,
    // which saturated 16 lanes, 16 MiB encoded and 64 MiB ready together.
    const maxRanges = options.maxConcurrentRanges ?? 64;
    const maxWorkers =
      // A geometry task holds its Worker through its own range fetch, so with
      // fast decode the pool is fetch-latency bound: more slots, more overlap.
      options.maxWorkers ?? Math.max(1, Math.min(12, (globalThis.navigator?.hardwareConcurrency ?? 3) - 2));
    if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) {
      throw new RangeError("Cooked Worker count must be in 1..16");
    }
    if (!Number.isSafeInteger(maxRanges) || maxRanges < 1 || maxRanges > 64) {
      throw new RangeError("Cooked range concurrency must be in 1..64");
    }
    this.#maxConcurrentRanges = maxRanges;
    this.#io = new CookedAssetCredit({ total: maxRanges, encoded: 0, ready: 0 });
    // Cold KTX can retain libktx (96 MiB), decoder (64 MiB), resampler
    // (64 MiB), canonical chains and PNG framing until its Worker retires.
    const temporaryBytes = options.maxTemporaryBytes ?? 400 * MiB;
    const decoderCapacity = maxWorkers * 4 * MiB;
    this.#decoderReservedBytes = decoderCapacity;
    const taskBytes = temporaryBytes - decoderCapacity;
    if (
      !Number.isSafeInteger(options.maxEncodedBytes ?? DEFAULT_ENCODED_CREDIT) ||
      (options.maxEncodedBytes ?? DEFAULT_ENCODED_CREDIT) < 1 ||
      (options.maxEncodedBytes ?? DEFAULT_ENCODED_CREDIT) > 64 * MiB
    ) {
      throw new RangeError("Cooked encoded input credit must be in 1..64 MiB");
    }
    if (!Number.isSafeInteger(temporaryBytes) || taskBytes < 4 * MiB) {
      throw new RangeError(
        "Cooked budget cannot hold decoder reservations and one maximum resident fragment",
      );
    }
    this.#credit = new CookedAssetCredit(
      {
        total: taskBytes,
        encoded: options.maxEncodedBytes ?? DEFAULT_ENCODED_CREDIT,
        ready: DEFAULT_READY_CREDIT,
      },
      (bytes) => this.#pool.releaseIdleRegistrations(bytes),
    );
    this.#pool = new AssetWorkerPool({
      maxWorkers,
      maxInFlightEstimatedBytes: taskBytes,
      maxRegistrationBytes: Math.min(64 * MiB, Math.floor(taskBytes / maxWorkers / 2)),
      // Geometry batches queue behind the running one (the Worker runs them in
      // order). A staged batch may wait for its IO there, so one more is posted.
      pipelineDepth: 3,
      onWorkerRemoved: (worker) => {
        this.#ioLinks.get(worker)?.close();
        this.#ioLinks.delete(worker);
      },
      retainRegistration: (bytes) => this.#credit.tryAcquireTotal(bytes),
      registrationShortfall: () => this.#credit.totalShortfall(),
      acceptRegistrations: (result) => {
        const batch = result as CookedGeometryBatchResult;
        return batch.kind === "geometry-batch" && batch.results.every((entry) => entry.ok);
      },
      discardResult: (result) => {
        if ((result as { version?: number } | null)?.version === 7) {
          closeImageTextureResult(result as ImageTextureResult);
        }
      },
      resultItems: (result, request) => {
        const batch = result as CookedGeometryBatchResult;
        const input = request as CookedGeometryBatch;
        if (input?.kind !== "geometry-batch") return [];
        if (
          batch?.kind !== "geometry-batch" ||
          !Array.isArray(batch.results) ||
          batch.results.length !== input.tasks.length ||
          batch.results.length > 16 ||
          batch.results.some(
            (value) =>
              !value || value.version !== COOKED_GEOMETRY_PROTOCOL_VERSION || typeof value.ok !== "boolean",
          )
        ) {
          throw new Error("Invalid geometry batch receipt");
        }
        for (let i = 0; i < input.tasks.length; i++) {
          const expected = input.tasks[i]!,
            actual = batch.results[i]!;
          if (
            expected.session !== actual.session ||
            expected.epoch !== actual.epoch ||
            expected.task !== actual.task
          ) {
            throw new Error("Cooked receipt protocol/session/task epoch mismatch");
          }
        }
        return batch.results;
      },
      retainedBytes: (result) => {
        const bytes = (result as { decoderMemoryBytes?: unknown } | null)?.decoderMemoryBytes;
        if (bytes !== 0 && bytes !== 4 * MiB) {
          throw new Error("Cooked Worker decoder memory receipt mismatch");
        }
        return bytes;
      },
      createWorker: async () => {
        const worker = await (
          options.createWorker ??
          (() => {
            if (typeof Worker === "undefined") {
              throw new Error("Cooked assets require Dedicated Worker support");
            }
            return new Worker(new URL("./workers/cooked-asset-worker.js", import.meta.url), { type: "module" });
          })
        )();
        const transport = this.#stagingTransport();
        if (transport) {
          const link = transport.connect();
          this.#ioLinks.set(worker, link);
          const message: CookedWorkerIoPorts = { kind: "io-ports", ports: link.ports };
          worker.postMessage(message, [...link.ports]);
        }
        return worker;
      },
    });
  }

  /** Admission view over this preparation's credit for a page scheduler. */
  geometryAdmission(): GeometryReadAdmissionV1 {
    return {
      fits: (decodedBytes) => {
        const room = this.#credit.headroom();
        return (
          decodedBytes * GEOMETRY_ADMISSION_TOTAL_FACTOR <= room.total &&
          decodedBytes * GEOMETRY_ADMISSION_READY_FACTOR <= room.ready
        );
      },
      subscribe: (listener) => this.#credit.subscribe(listener),
    };
  }

  /** The range IO transport decode Workers are linked to, while it is still the page's current one. */
  #stagingTransport(): RangeIoTransport | null {
    if (this.#rangeIoOption !== undefined) {
      return this.#rangeIoOption;
    }
    const current = RangeIoTransport.shared();
    this.#rangeIo ??= current;
    return current !== null && current === this.#rangeIo ? current : null;
  }

  /** Parse/verify packed metadata and derive all shared CPU directories off the
   * UI thread. The caller retains input; only the admitted snapshot transfers. */
  async openGeometryMetadata(
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<
    GeometryPackDirectory & {
      readonly descriptor: GeometryProductDescriptorV1;
    }
  > {
    if (bytes.byteLength < 256 || bytes.byteLength > 64 * MiB)
      throw new RangeError("Geometry metadata input exceeds capacity");
    const session = this.openSession();
    const combined = this.#signal(session, signal);
    const peak = bytes.byteLength * 12 + 2 * MiB;
    let release: (() => void) | undefined;
    try {
      release = await this.#credit.acquire({ total: peak, encoded: 0, ready: 0 }, 0, combined);
      const input = new Uint8Array(bytes).buffer;
      const task: GeometryMetadataTask = {
        version: 9,
        kind: "geometry-metadata",
        session,
        task: ++this.#task,
        bytes: input,
      };
      const result = await this.#pool.submit<GeometryMetadataTask, GeometryMetadataResult>({
        request: task,
        transfer: [input],
        estimatedPeakBytes: peak,
        priority: 0,
        signal: combined,
      });
      this.#assertSession(session, combined);
      assertAssetWorkerResult(result);
      if (
        result.version !== 9 ||
        result.kind !== task.kind ||
        result.session !== session ||
        result.task !== task.task
      )
        throw new Error("Geometry metadata parse receipt identity mismatch");
      if (!result.ok) throw new Error(result.message);
      const descriptor = captureWorkerGeometryDescriptor(result, result.descriptor);
      // Preserve the exact Worker receipt provenance; no caller-created result
      // is accepted as a substitute for independent validation.
      importGeometryAnalysis(result, descriptor);
      return Object.freeze({ ...result.directory, descriptor });
    } finally {
      release?.();
      this.closeSession(session);
    }
  }

  /** Shared immutable metadata analysis; independent cancellation removes one
   * waiter. The Worker is cancelled only when its last pending reader leaves. */
  async prepareGeometryDescriptor(
    descriptor: GeometryProductDescriptorV1,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (preparedGeometryAnalysis(descriptor)) return;
    let entry = this.#geometryAnalyses.get(descriptor);
    if (!entry) {
      const controller = new AbortController();
      const session = this.openSession();
      const combined = this.#signal(session, controller.signal);
      const task: GeometryAnalysisTask = {
        version: 8,
        kind: "geometry-analysis",
        session,
        task: ++this.#task,
        descriptor,
      };
      const peak = geometryAnalysisPeak(descriptor);
      const owned = { controller, readers: 0, settled: false, promise: Promise.resolve() };
      owned.promise = (async () => {
        let release: (() => void) | undefined;
        try {
          release = await this.#credit.acquire({ total: peak, encoded: 0, ready: 0 }, 0, combined);
          const result = await this.#pool.submit<GeometryAnalysisTask, GeometryAnalysisResult>({
            request: task,
            transfer: [],
            estimatedPeakBytes: peak,
            priority: 0,
            signal: combined,
          });
          this.#assertSession(session, combined);
          assertAssetWorkerResult(result);
          if (
            result.version !== 8 ||
            result.kind !== task.kind ||
            result.session !== session ||
            result.task !== task.task
          )
            throw new Error("Geometry metadata analysis task identity mismatch");
          importGeometryAnalysis(result, descriptor);
        } finally {
          owned.settled = true;
          release?.();
          this.closeSession(session);
          if (this.#geometryAnalyses.get(descriptor) === owned) this.#geometryAnalyses.delete(descriptor);
        }
      })();
      void owned.promise.catch(() => undefined);
      this.#geometryAnalyses.set(descriptor, owned);
      entry = owned;
    }
    const owned = entry;
    owned.readers++;
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () =>
          reject(signal?.reason ?? new DOMException("Geometry metadata reader aborted", "AbortError"));
        signal?.addEventListener("abort", abort, { once: true });
        void owned.promise.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
        if (signal?.aborted) abort();
      });
    } finally {
      if (--owned.readers === 0 && !owned.settled) {
        if (this.#geometryAnalyses.get(descriptor) === owned) this.#geometryAnalyses.delete(descriptor);
        owned.controller.abort(new Error("Last Geometry metadata reader retired"));
      }
    }
  }

  openSession(): string {
    if (this.#disposed) {
      throw new Error("Cooked preparation is disposed");
    }
    const session = crypto.randomUUID();
    this.#sessions.set(session, new AbortController());
    this.#readyLeases.set(session, new Set());
    this.#imageLeases.set(session, new Set());
    this.#imageDirectories.set(session, new Map());
    this.#sessionMetrics.set(session, { encodedBytes: 0, ranges: 0 });
    return session;
  }

  /** Cold diagnostics only; caller owns storage and must not throw from observer. */
  observeSession(session: string, observer: AssetAccessObserver): void {
    this.#assertSession(session);
    this.#accessObservers.set(session, observer);
  }

  closeSession(session: string): void {
    this.#rangeReaders.delete(session);
    this.#geometryRegistrations.delete(session);
    this.#accessObservers.delete(session);
    this.#sessions.get(session)?.abort();
    for (const lease of this.#imageLeases.get(session) ?? []) {
      lease.close();
    }
    this.#imageLeases.delete(session);
    for (const directory of this.#imageDirectories.get(session)?.keys() ?? []) {
      this.releaseImageDirectory(session, directory);
    }
    this.#imageDirectories.delete(session);
    for (const lease of this.#readyLeases.get(session) ?? []) {
      lease.cancel();
    }
    this.#readyLeases.delete(session);
    this.#sessions.delete(session);
    this.#sessionMetrics.delete(session);
    this.#pool.forgetRegistration(session);
  }

  /** Bounded metadata fetch shares the same global IO and byte admission as payload work. */
  async readImageDirectory(
    url: string,
    identity: string,
    byteLength: number,
    signal?: AbortSignal,
  ): Promise<ImageTextureDirectory> {
    checkedImageHash(identity);
    checkedImageInteger(byteLength, 1, IMAGE_TEXTURE_LIMITS.directoryBytes);
    const combined = AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]);
    const session = this.openSession();
    const bounded = AbortSignal.any([combined, this.#sessions.get(session)!.signal]);
    let release;
    let releaseIo;
    try {
      release = await this.#credit.acquire(
        { total: byteLength * 5, encoded: byteLength, ready: 0 },
        0,
        bounded,
      );
      releaseIo = await this.#io.acquire({ total: 1, encoded: 0, ready: 0 }, 0, bounded);
      return await this.#fetchImageDirectory(url, identity, byteLength, bounded);
    } finally {
      releaseIo?.();
      release?.();
      this.closeSession(session);
    }
  }

  async #fetchImageDirectory(
    url: string,
    identity: string,
    byteLength: number,
    signal: AbortSignal,
  ): Promise<ImageTextureDirectory> {
    checkedImageHash(identity);
    checkedImageInteger(byteLength, 1, IMAGE_TEXTURE_LIMITS.directoryBytes);
    const target = new URL(url);
    if (!["http:", "https:"].includes(target.protocol)) {
      throw new Error("Image texture directory requires immutable HTTP transport");
    }
    const combined = signal;
    const response = await fetch(target, { signal: combined });
    if (
      response.status !== 200 ||
      (response.headers.get("content-encoding") ?? "identity") !== "identity" ||
      (response.headers.has("content-length") &&
        response.headers.get("content-length") !== String(byteLength))
    ) {
      await response.body?.cancel();
      throw new Error("Image directory transport status/length/encoding mismatch");
    }
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Image directory body is missing");
    }
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) {
          break;
        }
        if (part.value.byteLength > bytes.length - offset) {
          throw new RangeError("Image directory exceeds its declared byte domain");
        }
        bytes.set(part.value, offset);
        offset += part.value.byteLength;
      }
    } finally {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
    if (offset !== byteLength || (await imageTextureHash(bytes)) !== identity) {
      throw new Error("Image directory byte count/SHA256 mismatch");
    }
    combined.throwIfAborted();

    return readImageTextureDirectory(bytes);
  }

  /** One-item convenience entry; all image preparation shares the same byte owner. */
  async readImageItem(
    session: string,
    directory: ImageTextureDirectory,
    itemId: number,
    baseUrl: string,
    signal?: AbortSignal,
    priority: 0 | 1 | 2 = 1,
  ): Promise<ImageTextureLease> {
    const leases = await this.readImageItems(session, directory, [itemId], baseUrl, signal, priority);
    return leases[0]!;
  }

  /** Sources register immutable metadata/index storage at open, not first payload
   * demand, so dormant sources cannot bypass the shared directory capacity. */
  registerImageSource(session: string, directory: ImageTextureDirectory, spatialIndexBytes: number): void {
    checkedImageInteger(spatialIndexBytes, 0, 32 * MiB);
    const registration = this.#registerImageDirectory(session, directory);
    if (registration.indexBytes !== 0) {
      throw new Error("Image source spatial index was already registered");
    }
    const extra = spatialIndexBytes;
    if (this.#imageDirectoryBytes + extra > 32 * MiB) {
      this.releaseImageDirectory(session, directory);
      throw new RangeError("Image source/index global metadata credit exceeded");
    }
    this.#imageDirectoryBytes += extra;
    registration.indexBytes += extra;
  }

  /** Reserve the entire deduplicated VT neighborhood before decoding its first owner.
   * Child tasks only acquire IO slots. They cannot hold partial ready images while
   * waiting for their own remaining byte credit. Failed siblings settle before release. */
  async readImageItems(
    session: string,
    directory: ImageTextureDirectory,
    itemIds: readonly number[],
    baseUrl: string,
    signal?: AbortSignal,
    priority: 0 | 1 | 2 = 1,
    context?: Pick<AssetAccessEvent, "mip" | "plane" | "pageX" | "pageY">,
    delivery?: ImagePageDelivery,
  ): Promise<readonly ImageTextureLease[]> {
    this.#assertSession(session, signal);
    if (itemIds.length < 1 || itemIds.length > 16) {
      throw new RangeError("Image dependency batch must contain 1..16 item IDs");
    }
    const ids = [...new Set(itemIds)];
    const observer = this.#accessObservers.get(session),
      startedMs = observer ? performance.now() : 0;
    let fetchedBytes = 0,
      usefulBytes = 0,
      rangeCount = 0;
    // Freeze the caller's complete generation before an asynchronous admission wait.
    const admitted = this.#registerImageDirectory(session, directory);
    const snapshot = admitted.directory;
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id < 0 || !snapshot.items[id]) {
        throw new RangeError("Image dependency ID is outside its directory");
      }
      if (
        delivery &&
        snapshot.items[id]!.kind !== "image" &&
        snapshot.items[id]!.kind !== "exact" &&
        snapshot.items[id]!.kind !== "bc-page" &&
        snapshot.items[id]!.kind !== "ntc-guided-bc" &&
        snapshot.items[id]!.kind !== "oprc-procedural-bc"
      ) {
        throw new Error("Independent page delivery requires immutable image, exact, bc-page, ntc-guided-bc, or oprc-procedural-bc pages");
      }
    }
    // Cache identities belong to source registrations, not just identical recipes.
    const keys = new Set(ids.map((id) => `${session}/${admitted.cacheIdentity}/${id}`));
    const hits = new Map<number, ImageTextureLease>();
    for (const id of ids) {
      const cached = this.#decodedImages.get(`${session}/${admitted.cacheIdentity}/${id}`);
      if (cached) {
        cached.expires = performance.now() + 5000;
        this.#decodedImages.delete(`${session}/${admitted.cacheIdentity}/${id}`);
        this.#decodedImages.set(`${session}/${admitted.cacheIdentity}/${id}`, cached);
        hits.set(id, cached.lease.retain());
        this.#decodedImageHits++;
        this.#accessObservers.get(session)?.({
          ...context,
          ids: [snapshot.items[id]!.sha256],
          kind: "image",
          priority,
          cacheHit: true,
          bytes: 0,
          usefulBytes: 0,
          ranges: 0,
          mip: snapshot.items[id]!.mip,
          startedMs: performance.now(),
          completedMs: performance.now(),
        });
      }
    }
    const controller = new AbortController();
    const registration = this.#imageDirectories.get(session)!.get(directory)!;
    const lifetime = AbortSignal.any([
      this.#signal(session, signal),
      controller.signal,
      registration.controller.signal,
    ]);
    let peak = 0;
    let encoded = 0;
    let ready = 0;
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id < 0 || !snapshot.items[id]) {
        throw new RangeError("Image dependency ID is outside its directory");
      }
      const item = snapshot.items[id]!;
      if (hits.has(id)) continue;
      peak += imageTaskPeak(item);
      encoded += item.bytes;
      ready += item.decodedBytes * 2;
    }
    const ranges = imageRanges(
      ids
        .filter((id) => !hits.has(id) && !this.#localImagePayloads.has(directory))
        .map((id) => ({ ...locateImageItem(snapshot, snapshot.items[id]!), priority })),
    ).filter((range) => range.items.length > 1);
    const rangeCharge = ranges.reduce((sum, range) => sum + range.fetchedBytes * 2, 0);
    peak += rangeCharge;
    encoded += rangeCharge;
    const hitBytes = [...hits.values()].reduce((sum, lease) => sum + lease.item.decodedBytes * 2, 0);
    if (peak + hitBytes > this.#credit.limits.total || ready + hitBytes > this.#credit.limits.ready) {
      for (const lease of hits.values()) {
        lease.close();
      }
      throw new RangeError("Cooked cached neighborhood exceeds its credit capacity");
    }
    // Keep LRU neighborhoods while credit permits. On pressure release cold
    // cache references before waiting, so cached ready bytes cannot deadlock IO.
    for (const [key, cached] of this.#decodedImages) {
      const used = this.#credit.evidence().used;
      if (
        used.total + peak <= this.#credit.limits.total &&
        used.encoded + encoded <= this.#credit.limits.encoded &&
        used.ready + ready <= this.#credit.limits.ready
      )
        break;
      if (!keys.has(key)) {
        this.#decodedImages.delete(key);
        this.#decodedImageBytes -= cached.bytes;
        cached.lease.close();
      }
    }
    let release;
    try {
      release = await this.#credit.acquire({ total: peak, encoded, ready }, priority, lifetime);
    } catch (error) {
      for (const lease of hits.values()) lease.close();
      throw error;
    }
    // Waiting for the consumer to release ready bytes is backpressure, not
    // stalled IO. It is cancellable by the batch/source/session lifetime;
    // give the admitted transfer and decode their own finite deadline.
    const combined = AbortSignal.any([lifetime, AbortSignal.timeout(30000)]);
    const charges = new Map<number, { total: number; encoded: number; ready: number }>();
    for (const id of ids) {
      const item = snapshot.items[id]!;
      if (hits.has(id)) continue;
      charges.set(id, { total: imageTaskPeak(item), encoded: item.bytes, ready: item.decodedBytes * 2 });
    }
    const shrink = (id: number, remaining = { total: 0, encoded: 0, ready: 0 }) => {
      const held = charges.get(id)!;
      peak -= held.total - remaining.total;
      encoded -= held.encoded - remaining.encoded;
      ready -= held.ready - remaining.ready;
      charges.set(id, remaining);
      release({ total: peak, encoded, ready });
    };
    const rangeInputs = new Map<number, () => Promise<ArrayBuffer>>();
    for (const range of ranges) {
      let pending: Promise<Uint8Array<ArrayBuffer>> | undefined;
      const fetchRange = () =>
        (pending ??= (async () => {
          const releaseIo = await this.#io.acquire({ total: 1, encoded: 0, ready: 0 }, priority, combined);
          try {
            const started = performance.now();
            const read = this.#rangeReaders.get(session);
            const bytes = read
              ? new Uint8Array(await read(new URL(range.uri, baseUrl).href, BigInt(range.start), range.fetchedBytes, combined, priority))
              : await fetchImageRange(range, baseUrl, combined);
            this.#ioMs += performance.now() - started;
            if (observer) {
              fetchedBytes += bytes.length;
              usefulBytes += range.usefulBytes;
              rangeCount++;
            }
            this.#ranges++;
            this.#encodedBytes += bytes.length;
            const metrics = this.#sessionMetrics.get(session);
            if (metrics) {
              metrics.ranges++;
              metrics.encodedBytes += bytes.length;
            }
            return bytes;
          } finally {
            releaseIo();
          }
        })());
      for (const id of range.items) {
        rangeInputs.set(id, async () => {
          const bytes = await fetchRange();
          const item = locateImageItem(snapshot, snapshot.items[id]!);
          const offset = Number(BigInt(item.offset!) - BigInt(range.start));
          return bytes.slice(offset, offset + item.bytes).buffer;
        });
      }
    }
    const results = await Promise.allSettled(
      ids.map(async (id) => {
        let lease: ImageTextureLease | undefined;
        let handingOff = false;
        try {
          const hit = hits.get(id);
          lease = hit ?? await this.#readImageItem(
            session,
            directory,
            id,
            baseUrl,
            combined,
            priority,
            (remaining) => shrink(id, remaining),
            rangeInputs.get(id),
          );
          if (!delivery) return lease;
          combined.throwIfAborted();
          handingOff = true;
          delivery.ready(id, lease);
          handingOff = false;
          lease = undefined;
          return undefined;
        } catch (error) {
          lease?.close();
          if (!hits.has(id)) shrink(id);
          if (!delivery || handingOff) controller.abort(error);
          if (delivery) {
            try { delivery.failed(id, error); }
            catch (callbackError) { controller.abort(callbackError); throw callbackError; }
          }
          throw error;
        }
      }),
    );
    // All child tasks settled; shared range buffers can now retire.
    rangeInputs.clear();
    peak -= rangeCharge;
    encoded -= rangeCharge;
    release({ total: peak, encoded, ready });
    const failure = results.find((result) => result.status === "rejected");
    if ((!delivery && failure?.status === "rejected") || combined.aborted) {
      for (const result of results) {
        if (result.status === "fulfilled" && result.value) {
          result.value.close();
        }
      }
      for (const id of ids) {
        const key = `${session}/${admitted.cacheIdentity}/${id}`;
        const cached = this.#decodedImages.get(key);
        if (cached) {
          this.#decodedImages.delete(key);
          this.#decodedImageBytes -= cached.bytes;
          cached.lease.close();
        }
      }
      // Other batches may retain a decoded owner: only its last reference
      // returns the original per-item ready charge.
      // Cancellation of siblings must not replace the original decoder/range
      // failure with whichever generic AbortError occurs first in item order.
      throw combined.aborted
        ? combined.reason
        : failure?.status === "rejected"
          ? failure.reason
          : new Error("Image batch failed without an observable cause");
    }
    const misses = observer
      ? ids.filter((id, index) => results[index]!.status === "fulfilled" &&
          !hits.has(id) && !this.#localImagePayloads.has(directory))
      : [];
    for (const id of misses)
      if (!ranges.some((range) => range.items.includes(id))) {
        fetchedBytes += snapshot.items[id]!.bytes;
        usefulBytes += snapshot.items[id]!.bytes;
        rangeCount++;
      }
    if (observer && misses.length)
      observer({
        ...context,
        ids: misses.map((id) => snapshot.items[id]!.sha256),
        kind: "image",
        priority,
        cacheHit: false,
        bytes: fetchedBytes,
        usefulBytes,
        ranges: rangeCount,
        mip: context?.mip ?? snapshot.items[misses[0]!]!.mip,
        startedMs,
        completedMs: performance.now(),
      });
    if (delivery) return [];
    return Object.freeze(
      results.map((result) => {
        if (result.status !== "fulfilled" || !result.value) {
          throw new Error("Image batch lost an admitted result");
        }
        return result.value;
      }),
    );
  }

  #registerImageDirectory(session: string, directory: ImageTextureDirectory): ImageDirectoryRegistration {
    this.#assertSession(session);
    const directories = this.#imageDirectories.get(session)!;
    let registration = directories.get(directory);
    if (!registration) {
      const bytes = writeImageTextureDirectory(directory);
      const charge = bytes.byteLength * 4 + directory.items.length * 128;
      if (this.#imageDirectoryBytes + charge > 32 * MiB) {
        throw new RangeError("Image directory global metadata credit exceeded");
      }
      const snapshot = structuredClone(directory);
      copyImagePayloadBinding(directory, snapshot);
      for (const plane of snapshot.planes) {
        Object.freeze(plane.constants);
        Object.freeze(plane.alphaScales);
        Object.freeze(plane);
      }
      for (const item of snapshot.items) {
        Object.freeze(item);
      }
      Object.freeze(snapshot.items);
      Object.freeze(snapshot.planes);
      Object.freeze(snapshot);
      registerImageDirectorySnapshot(snapshot, directory);
      registration = {
        cacheIdentity: ++this.#task,
        directory: snapshot,
        controller: new AbortController(),
        leases: new Set(),
        charge,
        indexBytes: 0,
      };
      directories.set(directory, registration);
      this.#imageDirectoryBytes += charge;
    }
    return registration;
  }

  async #readImageItem(
    session: string,
    directory: ImageTextureDirectory,
    itemId: number,
    baseUrl: string,
    signal: AbortSignal,
    priority: 0 | 1 | 2,
    release: (remaining?: { total: number; encoded: number; ready: number }) => void,
    sharedInput?: () => Promise<ArrayBuffer>,
  ): Promise<ImageTextureLease> {
    this.#assertSession(session, signal);
    const registration = this.#registerImageDirectory(session, directory);
    const registered = registration;
    const combined = AbortSignal.any([
      this.#signal(session, signal),
      registered.controller.signal,
      AbortSignal.timeout(30000),
    ]);
    const admittedDirectory = registered.directory;
    const cacheKey = `${session}/${registered.cacheIdentity}/${itemId}`;
    let task = imageTextureTask(admittedDirectory, itemId, baseUrl, session, ++this.#task);
    const local = this.#localImagePayloads.get(directory)?.get(task.item.sha256);
    if (local) task = { ...task, input: local.slice(0) };
    const peak = imageTaskPeak(task.item);
    const ready = task.item.decodedBytes * 2;
    let result: ImageTextureResult | undefined;
    try {
      if (sharedInput) task = { ...task, input: await sharedInput() };
      if (!task.input) {
        const releaseIo = await this.#io.acquire({ total: 1, encoded: 0, ready: 0 }, priority, combined);
        try {
          const started = performance.now();
          const read = this.#rangeReaders.get(session);
          const encoded = read && task.item.offset !== null
            ? new Uint8Array(await read(new URL(task.item.uri, task.baseUrl).href, BigInt(task.item.offset), task.item.bytes, combined, priority))
            : await fetchImageItem(task.item, task.baseUrl, combined);
          this.#ioMs += performance.now() - started;
          this.#ranges++;
          this.#encodedBytes += encoded.byteLength;
          const metrics = this.#sessionMetrics.get(session)!;
          metrics.ranges++;
          metrics.encodedBytes += encoded.byteLength;
          task = { ...task, input: encoded.buffer };
        } finally {
          releaseIo();
        }
      }
      combined.throwIfAborted();
      result = await this.#pool.submit<ImageTextureTask, ImageTextureResult>({
        request: task,
        transfer: task.input ? [task.input] : [],
        estimatedPeakBytes: peak,
        priority,
        signal: combined,
      });
      this.#assertSession(session, combined);
      assertAssetWorkerResult(result);
      if (
        result.version !== 7 ||
        result.session !== session ||
        result.epoch !== task.epoch ||
        result.task !== task.task ||
        result.sourceRevision !== task.sourceRevision ||
        result.recipe !== task.recipe ||
        result.itemId !== itemId ||
        (result.decoderMemoryBytes !== 0 && result.decoderMemoryBytes !== 4 * MiB)
      ) {
        const expected = {
          version: 7,
          session,
          epoch: task.epoch,
          task: task.task,
          sourceRevision: task.sourceRevision,
          recipe: task.recipe,
          itemId,
        };
        const mismatches = Object.entries(expected)
          .filter(([key, value]) => (result as unknown as Record<string, unknown>)[key] !== value)
          .map(
            ([key, value]) =>
              `${key}=${String((result as unknown as Record<string, unknown>)[key])}, expected ${String(value)}`,
          );
        throw new Error(
          `Image texture receipt provenance/domain mismatch: ${mismatches.join("; ")}; decoder=${result.decoderMemoryBytes}`,
        );
      }
      if (!result.ok) {
        throw new Error(result.message);
      }
      if (
        result.encodedBytes !== task.item.bytes ||
        (task.item.kind === "image"
          ? result.representation !== "decoded-image" ||
            result.image.width !== task.item.width ||
            result.image.height !== task.item.height
          : result.representation !== "exact-bytes" || result.bytes.byteLength !== task.item.decodedBytes)
      ) {
        throw new Error("Image texture receipt backing mismatch");
      }
      this.#ioMs += result.ioMs;
      this.#busyMs += result.busyMs;
      if (!task.input) {
        this.#ranges++;
        this.#encodedBytes += task.item.bytes;
        const metrics = this.#sessionMetrics.get(session)!;
        metrics.ranges++;
        metrics.encodedBytes += task.item.bytes;
      }
      release({ total: ready, encoded: 0, ready });
      const leases = this.#imageLeases.get(session)!;
      const lease = ImageTextureLease.import(admittedDirectory, task.item, result, () => {
        leases.delete(lease);
        registered.leases.delete(lease);
        release();
      });
      leases.add(lease);
      registered.leases.add(lease);
      if (
        task.plane.mode === "virtual" &&
        task.item.kind === "image" &&
        task.item.decodedBytes * 2 <= 16 * MiB &&
        this.#credit.evidence().waiting === 0
      ) {
        const bytes = task.item.decodedBytes * 2;
        for (const [key, prior] of this.#decodedImages) {
          if (this.#decodedImageBytes + bytes <= 32 * MiB) break;
          this.#decodedImages.delete(key);
          this.#decodedImageBytes -= prior.bytes;
          prior.lease.close();
        }
        const prior = this.#decodedImages.get(cacheKey);
        if (prior) {
          this.#decodedImages.delete(cacheKey);
          this.#decodedImageBytes -= prior.bytes;
          prior.lease.close();
        }
        this.#decodedImages.set(cacheKey, {
          lease: lease.retain(),
          bytes,
          session,
          expires: performance.now() + 10000,
        });
        this.#decodedImageBytes += bytes;
        this.#expireDecodedImages();
      }
      return lease;
    } catch (error) {
      if (result) {
        closeImageTextureResult(result);
      }
      release();
      throw error;
    }
  }

  #expireDecodedImages(): void {
    if (this.#decodedImageTimer !== undefined) {
      return;
    }
    this.#decodedImageTimer = setTimeout(() => {
      this.#decodedImageTimer = undefined;
      const now = performance.now();
      for (const [key, cached] of this.#decodedImages) {
        if (cached.expires <= now) {
          this.#decodedImages.delete(key);
          this.#decodedImageBytes -= cached.bytes;
          cached.lease.close();
        }
      }
      if (this.#decodedImages.size > 0) {
        this.#expireDecodedImages();
      }
    }, 1000);
  }

  /** End this immutable source generation, including in-flight IO/ready objects, without
   * cancelling unrelated products. A later registration gets new task/lease identities. */
  releaseImageDirectory(session: string, directory: ImageTextureDirectory): void {
    const directories = this.#imageDirectories.get(session);
    const registered = directories?.get(directory);
    if (!registered) {
      return;
    }
    registered.controller.abort(new DOMException("Image source retired", "AbortError"));
    for (const [key, cached] of this.#decodedImages) {
      if (cached.session === session && key.startsWith(`${session}/${registered.cacheIdentity}/`)) {
        this.#decodedImages.delete(key);
        this.#decodedImageBytes -= cached.bytes;
        cached.lease.close();
      }
    }
    for (const lease of registered.leases) {
      lease.retire();
    }
    directories!.delete(directory);
    this.#imageDirectoryBytes -= registered.charge + registered.indexBytes;
    const local = this.#localImagePayloads.get(directory);
    if (local) {
      this.#localReplayBytes -= [...local.values()].reduce((sum, value) => sum + value.byteLength, 0);
      this.#localImagePayloads.delete(directory);
    }
  }

  /** Cold Web import shares the existing Worker/credit owner. The temporary
   * registration lifetime includes immutable PNG/exact replay needed after loss. */
  async importImage(
    session: string,
    input: Omit<ImageTextureImportTask, "version" | "session" | "task">,
    signal?: AbortSignal,
  ): Promise<Extract<ImageTextureImportResult, { ok: true }> & { release(): void }> {
    const combined = this.#signal(session, signal);
    const peakBytes = input.mime === "image/ktx2" ? 384 * MiB : 256 * MiB;
    const release = await this.#credit.acquire(
      { total: peakBytes, encoded: input.input.byteLength, ready: 48 * MiB },
      0,
      combined,
    );
    let handedOff = false;
    try {
      const task: ImageTextureImportTask = { ...input, version: 5, session, task: ++this.#task };
      const result = await this.#pool.submit<ImageTextureImportTask, ImageTextureImportResult>({
        request: task,
        transfer: [input.input],
        estimatedPeakBytes: peakBytes,
        priority: 0,
        signal: combined,
        retireWorker: true,
      });
      this.#assertSession(session, combined);
      assertAssetWorkerResult(result);
      if (result.version !== 5 || result.session !== session || result.task !== task.task) {
        throw new Error("Web image import receipt provenance mismatch");
      }
      if (!result.ok) throw new Error(result.message);
      const bytes = [...result.payloads.values()].reduce((sum, payload) => sum + payload.byteLength, 0);
      if (bytes > 48 * MiB) throw new RangeError("Web image output exceeds its admitted receipt capacity");
      release({ total: bytes, ready: bytes, encoded: 0 });
      handedOff = true;
      return { ...result, release };
    } finally {
      if (!handedOff) release();
    }
  }

  registerLocalImagePayloads(
    session: string,
    directory: ImageTextureDirectory,
    payloads: ReadonlyMap<string, ArrayBuffer>,
  ): void {
    this.#registerImageDirectory(session, directory);
    for (const item of directory.items) {
      if (payloads.get(item.sha256)?.byteLength !== item.bytes)
        throw new Error("Local replay payload domain mismatch");
    }
    const bytes = [...payloads.values()].reduce((sum, value) => sum + value.byteLength, 0);
    if (this.#localImagePayloads.has(directory)) throw new Error("Local replay already registered");
    if (this.#localReplayBytes + bytes > 64 * MiB)
      throw new RangeError("Local image replay capacity exceeded");
    this.#localReplayBytes += bytes;
    this.#localImagePayloads.set(directory, payloads);
  }

  async readGeometry(
    session: string,
    registration: CookedGeometryRegistration,
    pageIds: ArrayLike<number>,
    signal?: AbortSignal,
    priority: 0 | 1 | 2 = 1,
    locations?: CookedAssetTask["span"]["locations"],
    purpose: GeometryPageReadPurpose = "query",
  ): Promise<readonly GeometryPageProductV1[]> {
    const spans = cookedGeometrySpans(registration.pages, pageIds, 8 * MiB, purpose, locations !== undefined);
    if (pageIds.length > 64) {
      throw new RangeError("Cooked geometry batch exceeds 64 complete pages");
    }
    const pages = new Map<number, GeometryPageProductV1>();
    const combined = this.#signal(session, signal);
    const previousRegistration = this.#geometryRegistrations.get(session);
    if (previousRegistration && previousRegistration !== registration) {
      throw new Error("Geometry session cannot replace its immutable registration");
    }
    this.#geometryRegistrations.set(session, registration);
    const query = geometryQueryIndex(registration.descriptor);
    const pageCharge = (pageId: number) => {
      const page = registration.pages[pageId]!;
      const clusters = query.view.getUint32(query.pages + pageId * 48 + 36, true);
      return (
        page.decodedBytes +
        residentClusterPageByteBound(registration.descriptor, pageId) +
        (purpose === "query" ? page.query.decodedBytes + clusters * 40 : 0) +
        page.groupCount * 24 +
        clusters * 8
      );
    };
    const decodedBytes = spans.reduce(
      (bytes, span) => bytes + span.pageIds.reduce((sum, id) => sum + pageCharge(id), 0),
      0,
    );
    const encodedBytes = spans.reduce((bytes, span) => bytes + span.bytes, 0);
    const fetchedBound = locations ? Math.ceil(encodedBytes * 1.125) : encodedBytes;
    const readyBytes = decodedBytes * 2;
    // Encoded copies alive at once: inline reads hold the fetched envelope, the
    // UI-thread slice and the Worker's copy; a staged read (D1) only the IO
    // Worker's envelope and the decode Worker's claimed slice.
    const stagedRead =
      !this.#rangeReaders.has(session) &&
      this.#stagingTransport() !== null &&
      RangeIoTransport.forwardable({ ...registration.init, priority: rangeFetchPriority(priority) });
    const encodedCopies = stagedRead ? 2 : 3;
    // Admit the entire result domain atomically. Partial ready reservations can
    // otherwise deadlock two bootstrap batches waiting on each other's tails.
    // Shared registration columns are not copied per Worker (review 10.20).
    const registrationBytes =
      this.#workerColumnBytes(registration.descriptor) +
      4096 +
      registration.pages.length * 512 +
      registration.groups.length * 128 +
      registration.formats.length * 128;
    const release = await this.#credit.acquire(
      {
        total: fetchedBound * encodedCopies + decodedBytes * 3 + registrationBytes * Math.min(4, spans.length),
        encoded: fetchedBound,
        ready: readyBytes,
      },
      priority,
      combined,
    );
    const leases = this.#readyLeases.get(session);
    if (!leases || combined.aborted) {
      release();
      combined.throwIfAborted();
      throw new Error("Cooked asset session is closed");
    }
    const lease = geometryReadyLease(release, decodedBytes, () => leases.delete(lease));
    leases.add(lease);
    try {
      // Credit for the whole call is already held and the frontier coalesces
      // every span into shared envelopes, so spans start together (D3).
      await loadAssetBatch(spans, Math.max(1, spans.length), combined, async (span, _index, batchSignal) => {
        const header = this.#header(session);
        const decodedBytes = span.pageIds.reduce((sum, id) => sum + pageCharge(id), 0);
        const result = await this.#submit(
          {
            ...header,
            kind: "geometry",
            purpose,
            pages: span.pageIds.map((id) => registration.pages[id]!),
            span: locations
              ? { ...span, locations: locations.filter((location) => span.pageIds.includes(location.pageId)) }
              : span,
          },
          span.bytes * 2 + decodedBytes * 3,
          priority,
          batchSignal,
          { key: session, value: registration },
        );
        if (!result.ok || result.kind !== "geometry" || result.pages.length !== span.pageIds.length) {
          throw new Error("Cooked geometry receipt domain mismatch");
        }
        for (let index = 0; index < result.pages.length; index++) {
          const value = result.pages[index]!;
          const pageId = span.pageIds[index]!;
          const descriptor = registration.descriptor;
          if (
            value.pageId !== pageId ||
            (purpose === "query" && value.queryBytes === undefined) ||
            value.bytes.byteLength !== registration.pages[pageId]!.decodedBytes ||
            value.integrity !== (registration.verifyPageSha256 ? "decoded-sha256" : "encoded-crc32") ||
            (registration.verifyPageSha256 && !/^[0-9a-f]{64}$/u.test(value.decodedPageHash128 ?? ""))
          ) {
            throw new Error("Cooked geometry receipt identity/extent mismatch");
          }
          const page = markPageIntegrityPreverifiedV1(
            Object.freeze({
              productId: descriptor.productId.slice(),
              revision: descriptor.revision,
              pageId,
              decodedHash128: descriptor.pageRecords.slice(pageId * 32, pageId * 32 + 16),
              decodedPageHash128:
                value.decodedPageHash128 === undefined
                  ? undefined
                  : Uint8Array.from(value.decodedPageHash128.slice(0, 32).match(/../gu)!, (s) =>
                      parseInt(s, 16),
                    ),
              integrity: value.integrity,
              bytes: value.bytes,
              queryBytes: value.queryBytes,
            }),
          );
          const record = new DataView(
            descriptor.pageRecords.buffer,
            descriptor.pageRecords.byteOffset + pageId * 32,
            32,
          );
          if (
            value.prepared.groupBegin !== record.getUint32(16, true) ||
            value.prepared.groupCount !== record.getUint32(20, true)
          ) {
            throw new Error("Cooked geometry prepared group domain mismatch");
          }
          importPreparedResidentPage(result, page, value.prepared, () =>
            lease.releasePage(pageCharge(pageId)),
          );
          pages.set(pageId, page);
        }
      });
      this.#assertSession(session, combined);
      lease.drained();
      lease.imported();
      const ordered = Array.from(pageIds, (id) => pages.get(id)!);
      pages.clear();
      return ordered;
    } catch (error) {
      for (const page of pages.values()) {
        releasePreparedPage(page);
      }
      lease.drained();
      lease.cancel();
      throw error;
    }
  }

  evidence() {
    return {
      ...this.#pool.evidence(),
      encodedBytes: this.#encodedBytes,
      ioMs: this.#ioMs,
      busyMs: this.#busyMs,
      geometryPhaseMs: Object.freeze({ ...this.#geometryPhaseMs }),
      ranges: this.#ranges,
      geometryFetchedBytes: this.#geometryFetchedBytes,
      geometryHttpRanges: this.#geometryHttpRanges,
      geometryStagedRanges: this.#geometryStagedRanges,
      geometryLogicalRanges: this.#geometryLogicalRanges,
      geometryLogicalBytes: this.#geometryLogicalBytes,
      geometryEnvelopeJoins: this.#geometryEnvelopeJoins,
      geometrySiblingRetries: this.#geometryRetries,
      sessions: this.#sessions.size,
      credit: this.#credit.evidence(),
      imageDirectoryBytes: this.#imageDirectoryBytes,
      localImageReplayBytes: this.#localReplayBytes,
      decoderReservedBytes: this.#decoderReservedBytes,
      taskCapacityBytes: this.#credit.limits.total,
      decodedImageCacheBytes: this.#decodedImageBytes,
      decodedImageCacheHits: this.#decodedImageHits,
      io: this.#io.evidence(),
    };
  }

  sessionEvidence(session: string) {
    return { ...this.#sessionMetrics.get(session) };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const session of this.#sessions.keys()) this.closeSession(session);
    clearTimeout(this.#decodedImageTimer);
    this.#decodedImageTimer = undefined;
    this.#pool.dispose();
  }

  #assertSession(session: string, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.#disposed || !this.#sessions.has(session)) {
      throw new Error("Cooked asset session is closed");
    }
  }
  #signal(session: string, signal?: AbortSignal): AbortSignal {
    this.#assertSession(session, signal);
    return signal
      ? AbortSignal.any([signal, this.#sessions.get(session)!.signal])
      : this.#sessions.get(session)!.signal;
  }
  #header(session: string): CookedTaskHeader {
    this.#assertSession(session);
    return { version: COOKED_GEOMETRY_PROTOCOL_VERSION, session, epoch: 1, task: ++this.#task };
  }
  /**
   * Geometry decode requests waiting for the next gathered flush. Entries from
   * every session (one per Model revision) are planned together, so pages of
   * different Models that sit near each other in one shard file share a single
   * coalesced range request. Worker batches are formed after transport planning.
   */
  readonly #geometryFrontier: GeometryFrontierEntry[] = [];
  #geometryScheduled = false;
  /** In-flight coalesced range fetches by uri, so a later flush can join one. */
  readonly #geometryEnvelopes = new Map<string, GeometryEnvelope[]>();
  /** Physical items requested by geometry tasks, before coalescing. */
  #geometryLogicalRanges = 0;
  /** Useful bytes requested (before envelope coalescing and joins). */
  #geometryLogicalBytes = 0;
  /** Items served by an envelope that an earlier flush had already started. */
  #geometryEnvelopeJoins = 0;

  #geometryTask(
    task: CookedAssetTask,
    bytes: number,
    priority: 0 | 1 | 2,
    signal: AbortSignal,
    registration?: { key: string; value: unknown },
  ): Promise<CookedAssetResult> {
    return new Promise((resolve, reject) => {
      const value = registration?.value as CookedGeometryRegistration | undefined;
      // A Worker maps shared registration columns instead of copying them, so
      // they cost the registering Worker no memory (review 10.20).
      const metadataBytes = value
        ? this.#workerColumnBytes(value.descriptor) +
          4096 +
          value.pages.length * 512 +
          value.groups.length * 128 +
          value.formats.length * 128
        : 0;
      this.#geometryFrontier.push({
        task,
        registration:
          value && registration ? { key: registration.key, value, bytes: metadataBytes } : undefined,
        bytes: bytes + metadataBytes,
        priority,
        signal,
        resolve,
        reject,
      });
      if (!this.#geometryScheduled) {
        this.#geometryScheduled = true;
        // A short gather window lets reads issued by other Models in the same
        // scheduler wave (and admitted by credit a moment later) join this plan.
        setTimeout(() => this.#flushGeometry(), GEOMETRY_GATHER_MS);
      }
    });
  }

  #flushGeometry(): void {
    this.#geometryScheduled = false;
    const pending: GeometryFrontierEntry[] = [];
    for (const entry of this.#geometryFrontier.splice(0)) {
      if (entry.signal.aborted) {
        entry.reject(entry.signal.reason);
      } else {
        pending.push(entry);
      }
    }
    // One lane per urgency class and transport. Coalescing never mixes urgency:
    // a current-view miss must not wait behind a predictive envelope.
    const lanes: { priority: 0 | 1 | 2; read: AssetRangeRead | undefined; entries: GeometryFrontierEntry[] }[] = [];
    for (const entry of pending) {
      const read = this.#rangeReaders.get(entry.task.session);
      let lane = lanes.find((candidate) => candidate.priority === entry.priority && candidate.read === read);
      if (!lane) {
        lane = { priority: entry.priority, read, entries: [] };
        lanes.push(lane);
      }
      lane.entries.push(entry);
    }
    lanes.sort((a, b) => a.priority - b.priority);
    for (const lane of lanes) {
      try {
        this.#dispatchGeometryLane(lane.entries, lane.read, lane.priority);
      } catch (error) {
        for (const entry of lane.entries) {
          entry.reject(error);
        }
      }
    }
  }

  #dispatchGeometryLane(
    entries: readonly GeometryFrontierEntry[],
    read: AssetRangeRead | undefined,
    priority: 0 | 1 | 2,
  ): void {
    // 1. Physical items: every encoded byte span a task needs.
    const items: GeometryFrontierItem[] = [];
    const entryItems: number[][] = entries.map(() => []);
    const add = (entry: number, uri: string, offset: string, bytes: number, init: GeometryInit) => {
      entryItems[entry]!.push(items.length);
      items.push({ entry, uri, offset, bytes, init });
    };
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      if (!entry.registration) {
        throw new Error("Geometry IO requires its immutable source registration");
      }
      const init = entry.registration.value.init;
      if (entry.task.span.locations) {
        for (const location of entry.task.span.locations) {
          if (location.queryUrl) {
            add(index, location.url, location.offset, location.geometryBytes!, init);
            add(index, location.queryUrl, location.queryOffset!, location.bytes - location.geometryBytes!, init);
          } else {
            add(index, location.url, location.offset, location.bytes, init);
          }
        }
      } else {
        add(index, entry.registration.value.url, String(entry.task.span.offset), entry.task.span.bytes, init);
      }
    }
    this.#geometryLogicalRanges += items.length;
    for (const item of items) {
      this.#geometryLogicalBytes += item.bytes;
    }

    // 2. Transport plan across all Models of this lane: join a still-running
    //    envelope when one already covers an item, otherwise coalesce new ones.
    const envelopeOf = new Array<GeometryEnvelope>(items.length);
    const byInit: { init: GeometryInit; ids: number[] }[] = [];
    for (let id = 0; id < items.length; id++) {
      const item = items[id]!;
      const joined = this.#joinGeometryEnvelope(item, read);
      if (joined) {
        envelopeOf[id] = joined;
        this.#geometryEnvelopeJoins++;
        continue;
      }
      // Separate sources commonly hold distinct empty RequestInit objects;
      // equal fields share a transport, opaque values require identity.
      let group = byInit.find((candidate) => sameGeometryInit(candidate.init, item.init));
      if (!group) {
        group = { init: item.init, ids: [] };
        byInit.push(group);
      }
      group.ids.push(id);
    }
    for (const group of byInit) {
      const ranges = imageRanges(
        group.ids.map((id, index) => ({
          id: index,
          uri: items[id]!.uri,
          offset: items[id]!.offset,
          bytes: items[id]!.bytes,
          objectBytes: items[id]!.uri,
          priority,
        })),
        {
          maxBytes: GEOMETRY_ENVELOPE_MAX_BYTES,
          maxGapBytes: GEOMETRY_ENVELOPE_MAX_GAP_BYTES,
          maxOverfetchRatio: GEOMETRY_ENVELOPE_MAX_OVERFETCH,
        },
      );
      for (const range of ranges) {
        const envelope = this.#openGeometryEnvelope(range.uri, BigInt(range.start), BigInt(range.end), group.init, read, priority);
        for (const index of range.items) {
          envelopeOf[group.ids[index]!] = envelope;
        }
      }
    }
    // Every envelope stays alive while any consuming task is live.
    for (let index = 0; index < entries.length; index++) {
      const signal = entries[index]!.signal;
      const seen = new Set<GeometryEnvelope>();
      for (const id of entryItems[index]!) {
        const envelope = envelopeOf[id]!;
        if (!seen.has(envelope)) {
          seen.add(envelope);
          envelope.addUser(signal);
        }
      }
    }

    // 3. Worker batches follow transport locality, so one decode task mostly
    //    consumes one or two envelopes.
    const order = entries.map((_, index) => index);
    const anchor = (index: number) => envelopeOf[entryItems[index]![0]!]!;
    order.sort((a, b) => {
      const left = anchor(a);
      const right = anchor(b);
      return left.uri < right.uri ? -1 : left.uri > right.uri ? 1 : left.start < right.start ? -1 : left.start > right.start ? 1 : a - b;
    });
    const batches: number[][] = [];
    let current: number[] = [];
    let currentBytes = 0;
    for (const index of order) {
      const bytes = entries[index]!.bytes;
      if (current.length && (current.length >= GEOMETRY_WORKER_BATCH_TASKS || currentBytes + bytes > GEOMETRY_WORKER_BATCH_BYTES)) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(index);
      currentBytes += bytes;
    }
    if (current.length) {
      batches.push(current);
    }
    // A payload shared by several decode tasks is copied per item; a payload
    // used by one task is transferred whole.
    for (const batch of batches) {
      const used = new Set<GeometryEnvelope>();
      for (const index of batch) {
        for (const id of entryItems[index]!) {
          used.add(envelopeOf[id]!);
        }
      }
      for (const envelope of used) {
        envelope.consumers++;
        envelope.remaining++;
      }
    }
    for (const batch of batches) {
      void this.#runGeometryBatch(
        batch.map((index) => entries[index]!),
        batch.map((index) => entryItems[index]!.map((id) => ({ item: items[id]!, envelope: envelopeOf[id]! }))),
        priority,
      );
    }
  }

  #joinGeometryEnvelope(item: GeometryFrontierItem, read: AssetRangeRead | undefined): GeometryEnvelope | undefined {
    const start = BigInt(item.offset);
    const end = start + BigInt(item.bytes);
    for (const envelope of this.#geometryEnvelopes.get(item.uri) ?? []) {
      if (
        !envelope.settled &&
        !envelope.abort.signal.aborted &&
        envelope.read === read &&
        envelope.start <= start &&
        end <= envelope.end &&
        sameGeometryInit(envelope.init, item.init)
      ) {
        return envelope;
      }
    }
    return undefined;
  }

  #openGeometryEnvelope(
    uri: string,
    start: bigint,
    end: bigint,
    init: GeometryInit,
    read: AssetRangeRead | undefined,
    priority: 0 | 1 | 2,
  ): GeometryEnvelope {
    const abort = new AbortController();
    const users = new Set<AbortSignal>();
    const check = () => {
      for (const signal of users) {
        if (!signal.aborted) {
          return;
        }
      }
      abort.abort(new DOMException("Every geometry range consumer was cancelled", "AbortError"));
    };
    const envelope: GeometryEnvelope = {
      uri,
      start,
      end,
      init,
      read,
      abort,
      consumers: 0,
      remaining: 0,
      settled: false,
      promise: undefined!,
      addUser: (signal) => {
        if (users.has(signal)) {
          return;
        }
        users.add(signal);
        signal.addEventListener("abort", check, { once: true });
        if (signal.aborted) {
          check();
        }
      },
    };
    const bytes = Number(end - start);
    // Without a startup range reader, the envelope stays in a range IO Worker
    // and decode Workers claim their slices from it (review 10.11, D1).
    const transport = read ? null : this.#stagingTransport();
    const fetchInit = { ...init, priority: rangeFetchPriority(priority) };
    const stageable = transport !== null && RangeIoTransport.forwardable(fetchInit);
    let markOpened: (value: RangeIoStagedRead) => void = () => undefined;
    let failOpened: (error: unknown) => void = () => undefined;
    if (stageable) {
      envelope.opened = new Promise<RangeIoStagedRead>((resolve, reject) => {
        markOpened = resolve;
        failOpened = reject;
      });
      envelope.opened.catch(() => undefined);
    }
    envelope.promise = (async () => {
      // Let the synchronous planning register every user before IO starts.
      await Promise.resolve();
      const releaseIo = await this.#io.acquire({ total: 1, encoded: 0, ready: 0 }, priority, abort.signal);
      try {
        const at = performance.now();
        if (stageable) {
          const staged = transport.stage(uri, fetchInit, start, bytes, abort.signal, (message) => new OegPackV6Error(message));
          envelope.staged = staged;
          markOpened(staged);
          if ((await staged.done) !== bytes) {
            throw new Error("Staged geometry range returned a mismatched extent");
          }
          this.#ioMs += performance.now() - at;
          this.#geometryFetchedBytes += bytes;
          this.#geometryHttpRanges++;
          this.#geometryStagedRanges++;
          return null;
        }
        const payload = new Uint8Array(
          read
            ? await read(uri, start, bytes, abort.signal, priority)
            : await new HttpRangeReadablePackV6(uri, init).read(start, bytes, abort.signal, rangeFetchPriority(priority)),
        );
        if (payload.byteLength !== bytes) {
          throw new Error("Coalesced geometry range returned a mismatched extent");
        }
        this.#ioMs += performance.now() - at;
        this.#geometryFetchedBytes += payload.byteLength;
        this.#geometryHttpRanges++;
        return payload;
      } finally {
        releaseIo();
      }
    })();
    const list = this.#geometryEnvelopes.get(uri) ?? [];
    list.push(envelope);
    this.#geometryEnvelopes.set(uri, list);
    if (stageable) {
      envelope.promise.catch((error: unknown) => failOpened(error));
    }
    const forget = () => {
      envelope.settled = true;
      if (envelope.remaining <= 0) {
        envelope.staged?.release();
      }
      for (const signal of users) {
        signal.removeEventListener("abort", check);
      }
      const live = this.#geometryEnvelopes.get(uri)?.filter((candidate) => candidate !== envelope) ?? [];
      if (live.length) {
        this.#geometryEnvelopes.set(uri, live);
      }
      else {
        this.#geometryEnvelopes.delete(uri);
      }
    };
    // Registered first: `settled` flips before any consumer resumes, so a later
    // flush never joins a payload that a sole consumer may already transfer.
    envelope.promise.then(forget, forget);
    return envelope;
  }

  /** At most GEOMETRY_SIBLING_RETRIES re-plans per entry. */
  #retryGeometry(entry: GeometryFrontierEntry): boolean {
    const count = this.#geometryRetryCounts.get(entry) ?? 0;
    if (count >= GEOMETRY_SIBLING_RETRIES) {
      return false;
    }
    this.#geometryRetryCounts.set(entry, count + 1);
    return true;
  }

  /** Column bytes a Worker registration copies: none when they are shared. */
  #workerColumnBytes(descriptor: GeometryProductDescriptorV1): number {
    return this.#sharedRegistrations.shared ? 0 : descriptorColumnBytes(descriptor);
  }

  async #runGeometryBatch(
    batch: readonly GeometryFrontierEntry[],
    batchItems: readonly (readonly { item: GeometryFrontierItem; envelope: GeometryEnvelope }[])[],
    priority: 0 | 1 | 2,
  ): Promise<void> {
    // Independent source cancellation withdraws only its waiter. The decode task
    // is cancelled when its last live consumer disappears.
    const abort = new AbortController();
    const check = () => {
      if (batch.every((entry) => entry.signal.aborted)) {
        abort.abort(batch[0]!.signal.reason);
      }
    };
    for (const entry of batch) {
      entry.signal.addEventListener("abort", check, { once: true });
    }
    check();
    const envelopes = new Set<GeometryEnvelope>();
    for (const list of batchItems) {
      for (const { envelope } of list) {
        envelopes.add(envelope);
      }
    }
    try {
      const payloads = new Map<GeometryEnvelope, Uint8Array<ArrayBuffer>>();
      const stagedReads = new Map<GeometryEnvelope, RangeIoStagedRead>();
      // A staged envelope only needs its IO Worker read to have started: the
      // decode Worker waits for the bytes itself, off this thread.
      await Promise.all(
        [...envelopes].map(async (envelope) => {
          if (envelope.opened) {
            stagedReads.set(envelope, await envelope.opened);
          } else {
            payloads.set(envelope, (await envelope.promise)!);
          }
        }),
      );
      abort.signal.throwIfAborted();
      const inputs: CookedGeometryBatchInput[] = [];
      const transfer = new Set<ArrayBuffer>();
      const inputKeys = new Set<string>();
      for (const list of batchItems) {
        for (const { item, envelope } of list) {
          const key = `${item.uri}/${item.offset}/${item.bytes}`;
          if (inputKeys.has(key)) {
            continue;
          }
          inputKeys.add(key);
          const at = Number(BigInt(item.offset) - envelope.start);
          const staged = stagedReads.get(envelope);
          if (staged) {
            inputs.push({ key, staged: { io: staged.io, id: staged.id, at, bytes: item.bytes } });
            continue;
          }
          const payload = payloads.get(envelope)!;
          if (envelope.consumers === 1) {
            inputs.push({ key, bytes: payload.subarray(at, at + item.bytes) });
            transfer.add(payload.buffer);
          } else {
            const copy = payload.slice(at, at + item.bytes);
            inputs.push({ key, bytes: copy });
            transfer.add(copy.buffer);
          }
        }
      }
      const result = await this.#pool.submit<CookedGeometryBatch, CookedGeometryBatchResult>({
        request: {
          version: COOKED_GEOMETRY_PROTOCOL_VERSION,
          kind: "geometry-batch",
          tasks: batch.map((entry) => entry.task),
          inputs,
        },
        registrations: [
          ...new Map(
            batch.flatMap((entry) => {
              if (!entry.registration) {
                return [];
              }
              const { key, bytes, value } = entry.registration;
              return [
                [
                  key,
                  {
                    key,
                    bytes,
                    value: this.#sharedRegistrations.get(value, () => ({
                      descriptor: value.descriptor,
                      url: value.url,
                      init: value.init,
                      verifyPageSha256: value.verifyPageSha256,
                      derived: forwardedIndices(value.descriptor),
                    })),
                  },
                ] as const,
              ];
            }),
          ).values(),
        ],
        transfer: [...transfer],
        estimatedPeakBytes: batch.reduce((sum, entry) => sum + entry.bytes, 0),
        priority,
        signal: abort.signal,
        pipelined: true,
        // Withdrawing a staged envelope fails its claims, so the Worker ends
        // the batch by itself; it is never terminated for a cancellation.
        discardOnCancel: stagedReads.size > 0,
      });
      if (result.kind !== "geometry-batch" || result.results.length !== batch.length) {
        throw new Error("Geometry batch receipt domain mismatch");
      }
      if (stagedReads.size > 0 && result.results.some((value) => !value.ok)) {
        // Report a failed staged read with its own error, as an inline read would.
        for (const envelope of stagedReads.keys()) {
          await envelope.promise;
        }
      }
      for (let i = 0; i < batch.length; i++) {
        const entry = batch[i]!;
        if (entry.signal.aborted) {
          entry.reject(entry.signal.reason);
        }
        else {
          entry.resolve(result.results[i]!);
        }
      }
    } catch (error) {
      // A batch mixes tasks of several Models. A cancelled sibling withdraws
      // its staged range and the Worker then fails the whole batch; live
      // entries are not cancelled and plan again (review 10.20), bounded.
      const retry =
        isAbortError(error) ? batch.filter((entry) => !entry.signal.aborted && this.#retryGeometry(entry)) : [];
      for (const entry of batch) {
        if (!retry.includes(entry)) {
          entry.reject(error);
        }
      }
      if (retry.length) {
        this.#geometryRetries += retry.length;
        this.#geometryFrontier.push(...retry);
        if (!this.#geometryScheduled) {
          this.#geometryScheduled = true;
          setTimeout(() => this.#flushGeometry(), GEOMETRY_GATHER_MS);
        }
      }
    } finally {
      for (const entry of batch) {
        entry.signal.removeEventListener("abort", check);
      }
      for (const envelope of envelopes) {
        envelope.remaining--;
        if (envelope.remaining <= 0 && envelope.settled) {
          envelope.staged?.release();
        }
      }
    }
  }

  async #submit(
    task: CookedAssetTask,
    estimatedPeakBytes: number,
    priority: 0 | 1 | 2,
    signal?: AbortSignal,
    registration?: { key: string; value: unknown },
  ): Promise<CookedAssetResult> {
    const combined = this.#signal(task.session, signal);
    {
      const result = await this.#geometryTask(task, estimatedPeakBytes, priority, combined, registration);
      this.#assertSession(task.session, signal);
      assertAssetWorkerResult(result);
      if (
        result.version !== task.version ||
        result.session !== task.session ||
        result.epoch !== task.epoch ||
        result.task !== task.task
      ) {
        throw new Error("Cooked receipt protocol/session/task epoch mismatch");
      }
      if (!result.ok) {
        throw new Error(result.message);
      }
      this.#encodedBytes += result.encodedBytes;
      this.#ioMs += result.ioMs;
      this.#busyMs += result.busyMs;
      if (result.kind === "geometry" && result.phaseMs) {
        for (const [phase, ms] of Object.entries(result.phaseMs)) {
          this.#geometryPhaseMs[phase] = (this.#geometryPhaseMs[phase] ?? 0) + ms;
        }
      }
      const metrics = this.#sessionMetrics.get(task.session)!;
      metrics.encodedBytes += result.encodedBytes;
      if (result.kind === "geometry") {
        this.#ranges++;
        metrics.ranges++;
      }
      return result;
    }
  }
}

/** Separate closure holds only counters/credit, never a batch's payload map. */
function geometryReadyLease(
  release: (remaining?: { total: number; encoded: number; ready: number }) => void,
  decodedBytes: number,
  finished: () => void,
) {
  let remaining = decodedBytes;
  let imported = false;
  let active = true;
  let inputPending = true;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    if (active && !inputPending) {
      active = false;
      release();
      finished();
    }
  };
  const shrink = () => {
    const bytes = remaining * 2;
    release({ total: bytes, encoded: 0, ready: bytes });
    if (remaining === 0) {
      active = false;
      finished();
    }
  };
  return {
    drained() {
      inputPending = false;
      if (cancelled) cancel();
    },
    releasePage(bytes: number) {
      if (!active) {
        return;
      }
      remaining -= bytes;
      if (imported) {
        shrink();
      }
    },
    imported() {
      if (active) {
        imported = true;
        shrink();
      }
    },
    cancel,
  };
}

/**
 * The control index and workload the metadata Worker derived for this exact
 * descriptor object, as imported from its receipt. Absent: the geometry Worker
 * derives them itself.
 */
/** Re-plans of a live entry whose batch failed only through a cancelled sibling. */
const GEOMETRY_SIBLING_RETRIES = 3;

function isAbortError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "AbortError";
}

function descriptorColumnBytes(descriptor: GeometryProductDescriptorV1): number {
  let bytes = 0;
  for (const part of Object.values(descriptor)) {
    if (ArrayBuffer.isView(part)) {
      bytes += part.byteLength;
    }
  }
  return bytes;
}

function forwardedIndices(descriptor: GeometryProductDescriptorV1): GeometryForwardedIndices | undefined {
  const analysis = preparedGeometryAnalysis(descriptor);
  return analysis ? { control: analysis.control, workload: analysis.workload } : undefined;
}

let shared: CookedAssetPreparation | undefined;
/** Shared CPU pool, independent of any GPU device epoch. Sources own sessions. */
export function cookedAssetPreparation(): CookedAssetPreparation {
  if (!shared) {
    shared = new CookedAssetPreparation();
    for (const listener of sharedAdmissionListeners) {
      sharedAdmissionUnsubscribes.set(listener, shared.geometryAdmission().subscribe(listener));
    }
  }
  return shared;
}

const sharedAdmissionListeners = new Set<() => void>();
const sharedAdmissionUnsubscribes = new Map<() => void, () => void>();

/**
 * Admission over the shared preparation without creating it: before any cooked
 * geometry exists nothing can queue there, so every read fits.
 */
export function sharedGeometryReadAdmission(): GeometryReadAdmissionV1 {
  return {
    fits: (decodedBytes) => (shared ? shared.geometryAdmission().fits(decodedBytes) : true),
    subscribe: (listener) => {
      sharedAdmissionListeners.add(listener);
      if (shared) {
        sharedAdmissionUnsubscribes.set(listener, shared.geometryAdmission().subscribe(listener));
      }
      return () => {
        sharedAdmissionListeners.delete(listener);
        sharedAdmissionUnsubscribes.get(listener)?.();
        sharedAdmissionUnsubscribes.delete(listener);
      };
    },
  };
}
