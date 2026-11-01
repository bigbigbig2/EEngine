import type {
  GeometryProductProviderV1,
  GeometryProductRevisionSourceV1
} from "../geometry-product/GeometryProductV1.js";
import type { WebCookBudgetEvidence, WebCookBudgetLease, WebCookBudgetLedger } from "./WebCookBudget.js";
import {
  WEB_COOK_TRANSFER_BYTES,
  WEB_COOK_PROTOCOL_VERSION,
  type WebCookBootstrapOptions,
  type WebCookBudgets,
  type WebCookCommand,
  type WebCookRuntimeProfile
} from "./protocol/CookSessionProtocol.js";
import { WebCookProductProvider, type WebCookProductProviderEvidence } from "./WebCookProductProvider.js";
import {
  WebCookWorkerTransport,
  type WebCookWorkerPort,
  type WebCookWorkerTransportEvidence
} from "./WebCookWorkerTransport.js";
import type { GlbRangeSourceOptions } from "../../loaders/gltf/streaming/GlbRangeSource.js";
import type { WebCookProductTaskTraceEventV1 } from "./ProductTaskTrace.js";

export interface WebCookSceneCatalogSnapshot {
  readonly schemaVersion: 1;
  readonly primitiveCount: number;
  readonly sourceBytes: number;
  readonly sourceTransferMode: "range" | "whole-source-fallback";
  readonly sourceIdentityHash: Uint8Array;
  readonly scenes: readonly number[];
  readonly instances: readonly {
    readonly nodeIndex: number;
    readonly meshIndex: number;
    readonly worldMatrix: readonly number[];
    readonly localMatrix?: readonly number[];
    readonly instanceIndex?: number;
    readonly flags?: number;
  }[];
  readonly primitives: readonly {
    readonly assetKey: string;
    readonly catalogIndex: number;
    readonly nodeIndex: number;
    readonly instanceNodeIndices: readonly number[];
    readonly meshIndex: number;
    readonly primitiveIndex: number;
    readonly materialIndex: number;
    readonly material: Readonly<Record<string, unknown>>;
    readonly attributeSemantics: readonly string[];
    readonly vertexCount: number;
    readonly triangleCount: number;
    readonly boundsMin: readonly number[];
    readonly boundsMax: readonly number[];
    readonly boundsSphere: readonly number[];
  }[];
  readonly textures: readonly {
    readonly textureIndex: number;
    readonly sourceIndex: number;
    readonly sampler: Readonly<{ magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number }>;
  }[];
  readonly images: readonly {
    readonly imageIndex: number;
    readonly mimeType?: string;
    readonly uri?: string;
    readonly bufferView?: Readonly<{ bufferIndex: number; byteOffset: number; byteLength: number }>;
  }[];
}

export interface WebCookClientOptions {
  readonly scene?: number;
  readonly maxMetadataBytes?: number;
  readonly materialOverrides?: readonly import("../../loaders/gltf/streaming/GlbSceneCatalog.js").GlbCookMaterialDomain[];
  readonly expectedSourceIdentityHash?: readonly number[];
  readonly worker: WebCookWorkerPort;
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly budgets: WebCookBudgets;
  readonly runtimeProfile?: WebCookRuntimeProfile;
  readonly recipe?: Readonly<Record<string, unknown>>;
  /** Initial whole-page output ownership granted to the Worker. */
  readonly initialOutputPageCredits: number;
  readonly maxBufferedPages?: number;
  readonly maxBufferedBytes?: number;
  readonly onSceneCatalogReady?: (catalog: WebCookSceneCatalogSnapshot) => void;
  /**
   * Reports cook progress while the Product is still being produced. `units` is
   * the completed catalog primitive count against `catalogPrimitives`, so a
   * caller can show "N / total" without guessing; `stage` distinguishes the
   * first cut from the refinement that replaces it.
   */
  readonly onProgress?: (progress: WebCookProgress) => void;
  /** Receives structured Product/phase events suitable for watchdog and K0 receipts. */
  readonly onProductTaskTrace?: (trace: WebCookProductTaskTraceEventV1) => void;
  /** Optional page-global ledger that caps sessions and live bytes across clients. */
  readonly ledger?: WebCookBudgetLedger;
  /** Admission priority used when the ledger is saturated. */
  readonly priority?: number;
  /** Applied immediately after catalog metadata arrives, before BIN cooking. */
  readonly initialSourcePriorities?: readonly {
    readonly assetKey: string;
    readonly score: number;
    readonly cameraHintRevision: number;
  }[];
  /** Bounds the first Product cut. Omit both fields to use the automatic selection. */
  readonly bootstrap?: WebCookBootstrapOptions;
  /** Main-thread source options used only for bounded authored-image preflight. */
  readonly source?: GlbRangeSourceOptions;
}

export interface WebCookProgress {
  /** `bootstrap-cook` for the first cut, `refinement` for replacement/heartbeat, and `cook-complete` when total cook settles. */
  readonly stage: string;
  /** Catalog primitives whose geometry has been produced so far. */
  readonly units: number;
  /** Catalog primitive count, or 0 before the catalog is known. */
  readonly catalogPrimitives: number;
  /** Live source-window bytes estimated for the current cut; catalog total is `totalBytes`. */
  readonly bytes: number;
  /** Total source bytes the cook will cover once complete, or 0 while unknown. */
  readonly totalBytes: number;
  /** `units / catalogPrimitives`, or `undefined` before the catalog is known. */
  readonly fraction?: number;
  /** Real elapsed milliseconds for the current stage, when the producer reports it. */
  readonly elapsedMs?: number;
  /**
   * Per-phase durations reported by the producer.
   *
   * Keys are `catalogMs`, `bootstrapCookMs`, `firstMeaningfulFrameMs`,
   * `activationStreamMs`, `activationCreditWaitMs`, `activationReadMs`,
   * `refinementMs` and `totalCookMs`, so the caller can see where a load spent
   * its time instead of treating it as one opaque "refining" stretch.
   */
  readonly timings: Readonly<Record<string, number>>;
}

export interface WebCookClientEvidence {
  readonly state: "created" | "open" | "closing" | "cancelled" | "failed" | "disposed";
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly transport: WebCookWorkerTransportEvidence;
  readonly provider: WebCookProductProviderEvidence;
  readonly catalogReady: boolean;
  /**
   * True once `CommitCatalogPriorities` was sent to the Worker.
   *
   * The Worker starts cooking on this commit, so a `false` value after the
   * catalog landed means the first cut was ranked by the Worker's own fallback
   * rather than by the caller's priorities.
   */
  readonly catalogPrioritiesCommitted: boolean;
  readonly progressEvents: number;
  readonly recoverableFailures: number;
  readonly recoverableFailureCodes: readonly string[];
  readonly productTaskTrace: readonly WebCookProductTaskTraceEventV1[];
  readonly currentProductTask?: WebCookProductTaskTraceEventV1;
  readonly budget?: WebCookBudgetEvidence;
}

/**
 * Main-thread owner for the browser-first Web Cook session.
 *
 * This class only coordinates a Dedicated Worker and exposes the
 * producer-neutral Product provider. It never parses source data, owns WASM
 * memory, or creates a WebGPU object.
 */
export class WebCookClient implements GeometryProductProviderV1 {
  readonly #transport: WebCookWorkerTransport;
  readonly #provider: WebCookProductProvider;
  readonly #options: WebCookClientOptions;
  #state: WebCookClientEvidence["state"] = "created";
  #providerConsumed = false;
  #catalog: WebCookSceneCatalogSnapshot | undefined;
  #prioritiesCommitted = false;
  #progressEvents = 0;
  #recoverableFailures = 0;
  readonly #recoverableFailureCodes: string[] = [];
  readonly #productTaskTrace: WebCookProductTaskTraceEventV1[] = [];
  #currentProductTask: WebCookProductTaskTraceEventV1 | undefined;
  readonly #admission = new AbortController();
  #lease: WebCookBudgetLease | undefined;
  #reservedOutputBytes = 0;
  #reservedSourceBytes = 0;
  #reservedWasmBytes = 0;

  constructor(options: WebCookClientOptions) {
    validateOptions(options);
    this.#options = Object.freeze({ ...options, recipe: Object.freeze({ ...(options.recipe ?? {}) }) });
    this.#transport = new WebCookWorkerTransport(
      options.worker,
      options.sessionId,
      options.sessionGeneration,
      options.budgets.maxQueuedEvents
    );
    const maxBufferedPages = options.maxBufferedPages ?? options.initialOutputPageCredits;
    const maxBufferedBytes = options.maxBufferedBytes ?? maxBufferedPages * WEB_COOK_TRANSFER_BYTES;
    if (
      maxBufferedPages <= 0 ||
      maxBufferedPages > options.budgets.maxQueuedEvents ||
      maxBufferedBytes < maxBufferedPages * WEB_COOK_TRANSFER_BYTES ||
      maxBufferedBytes > options.budgets.maxOutputBytes
    ) {
      throw new RangeError("Web Cook client output buffer exceeds the session budget");
    }
    this.#provider = new WebCookProductProvider(this.#transport, {
      maxBufferedPages,
      maxBufferedBytes,
      returnOutputCredits: (blockCount, bytes) => this.#returnOutputCredits(blockCount, bytes),
      onSceneCatalogReady: (catalog) => {
        this.#catalog = catalog as unknown as WebCookSceneCatalogSnapshot;
        // The catalog records total source size, but the ledger accounts live
        // memory. Phase B retains at most one configured source window.
        this.#reserveSource(Math.min(this.#catalog.sourceBytes, this.#options.budgets.maxSourceBytes));
        for (const priority of this.#options.initialSourcePriorities ?? [])
          this.setSourcePriority(priority.assetKey, priority.score, priority.cameraHintRevision);
        // The caller's hook is its one chance to rank the catalog against the
        // default view, so the commit must follow it rather than the options
        // above. It is in a `finally` so a throwing hook still opens the
        // Worker's priority window instead of making it wait out the deadline.
        try {
          this.#options.onSceneCatalogReady?.(this.#catalog);
        } finally {
          this.#commitCatalogPriorities();
        }
      },
      onProgress: (progress) => {
        this.#progressEvents++;
        if (this.#options.onProgress === undefined) return;
        // The catalog arrives before cooking, so the denominator is real rather
        // than an estimate. Before it lands the caller gets bytes only.
        const catalogPrimitives = this.#catalog?.primitiveCount ?? 0;
        const totalBytes = this.#catalog?.sourceBytes ?? 0;
        const fraction = catalogPrimitives > 0 ? Math.min(1, progress.units / catalogPrimitives) : undefined;
        const elapsedMs = progress.timings.elapsedMs;
        this.#options.onProgress(
          Object.freeze({
            stage: progress.stage,
            units: progress.units,
            catalogPrimitives,
            bytes: progress.bytes,
            totalBytes,
            ...(fraction === undefined ? {} : { fraction }),
            ...(elapsedMs === undefined ? {} : { elapsedMs }),
            timings: progress.timings
          })
        );
      },
      onProductTaskTrace: (trace) => {
        this.#productTaskTrace.push(trace);
        this.#currentProductTask =
          trace.kind === "completed" || trace.kind === "failed" || trace.kind === "cancelled"
            ? undefined
            : trace;
        this.#options.onProductTaskTrace?.(trace);
      },
      onRecoverableFailure: (failure) => {
        this.#recoverableFailures++;
        this.#recoverableFailureCodes.push(`${failure.scope}:${failure.code}`);
      },
      onFatal: (error) => {
        if (this.#state !== "open") return;
        this.#state = "failed";
        this.#releaseBudget();
        this.#transport.close(true);
      },
      requestPage: (productId, revision, pageId) =>
        this.requestPages(productId, revision, new Uint32Array([pageId]), 0)
    });
  }

  get state(): WebCookClientEvidence["state"] {
    return this.#state;
  }
  get catalog(): WebCookSceneCatalogSnapshot | undefined {
    return this.#catalog;
  }

  /** Starts one bounded GLB source session and grants only whole-page credit. */
  open(url: string): void {
    if (this.#state !== "created") throw new Error(`Web Cook client cannot open from '${this.#state}'`);
    if (!url || typeof url !== "string")
      throw new TypeError("Web Cook source URL must be a non-empty string");
    this.#state = "open";
    void this.#begin(url);
  }

  /** Waits for the page-global budget when present, then opens the session. */
  async #begin(url: string): Promise<void> {
    try {
      const ledger = this.#options.ledger;
      if (ledger !== undefined) {
        this.#lease = await ledger.acquireSession(
          this.#options.sessionId,
          this.#options.priority ?? 0,
          this.#admission.signal
        );
        if (this.#state !== "open") {
          // A waiter can be granted concurrently with cancel/dispose. Do not
          // strand the lease when the state transition wins that race.
          this.#lease.release();
          this.#lease = undefined;
          return;
        }
        // Reserve the configured WASM/canonical-input ceiling before source
        // work starts so concurrent sessions cannot overcommit the page cap.
        this.#reserveWasm(this.#options.budgets.maxWasmBytes);
      }
      this.#reserveOutput(this.#options.initialOutputPageCredits * WEB_COOK_TRANSFER_BYTES);
      this.#send({
        type: "CreateSession",
        runtimeProfile: this.#options.runtimeProfile ?? "portable-single",
        recipe: this.#options.recipe ?? {},
        budgets: this.#options.budgets,
        ...(this.#options.bootstrap === undefined ? {} : { bootstrap: this.#options.bootstrap })
      });
      this.#send({
        type: "GrantOutputCredits",
        blockCount: this.#options.initialOutputPageCredits,
        bytes: this.#options.initialOutputPageCredits * WEB_COOK_TRANSFER_BYTES
      });
      const { signal: _sourceSignal, ...sourceInit } = this.#options.source?.init ?? {};
      void _sourceSignal;
      this.#send({
        type: "OpenSource",
        source: {
          url,
          scene: this.#options.scene,
          maxMetadataBytes: this.#options.maxMetadataBytes,
          materialOverrides: this.#options.materialOverrides,
          expectedSourceIdentityHash: this.#options.expectedSourceIdentityHash,
          rangeOptions: this.#options.source && {
            init: sourceInit,
            wholeSourceFallbackBytes: this.#options.source.wholeSourceFallbackBytes,
            baseUrl: this.#options.source.baseUrl
          }
        }
      });
    } catch (error) {
      if (this.#state !== "open") return;
      this.#state = "failed";
      this.#releaseBudget();
      this.#provider.release();
      this.#transport.close(true);
    }
  }

  revisions(signal?: AbortSignal): AsyncIterable<GeometryProductRevisionSourceV1> {
    if (this.#state !== "open")
      throw new Error(`Web Cook client cannot consume revisions from '${this.#state}'`);
    if (this.#providerConsumed) throw new Error("Web Cook client revisions can only be consumed once");
    this.#providerConsumed = true;
    const revisions = this.#provider.revisions(signal);
    const client = this;
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<GeometryProductRevisionSourceV1> {
        // `next()` is the producer stream; everything after it is the
        // consumer's body. They must be attributed differently: an error from
        // the producer means the session is dead, while an error thrown by the
        // consumer - for example a renderer publish callback that failed - is
        // the consumer's own problem and must not terminate a healthy session
        // for every later revision.
        const iterator = revisions[Symbol.asyncIterator]();
        while (true) {
          let result: IteratorResult<GeometryProductRevisionSourceV1>;
          try {
            result = await iterator.next();
          } catch (error) {
            if (client.#state === "open") client.#state = "failed";
            throw error;
          }
          if (result.done) return;
          yield result.value;
        }
      }
    };
  }

  requestPages(productId: Uint8Array, revision: number, pageIds: Uint32Array, priority: number): void {
    if (this.#state !== "open") throw new Error(`Web Cook client cannot request pages from '${this.#state}'`);
    if (
      productId.byteLength !== 32 ||
      !Number.isInteger(revision) ||
      revision < 0 ||
      revision === 0xffffffff ||
      pageIds.some((pageId) => pageId === 0xffffffff) ||
      !Number.isInteger(priority) ||
      priority < 0
    )
      throw new RangeError("Web Cook page request identity/priority is invalid");
    this.#send({
      type: "RequestPages",
      productId: productId.slice(),
      revision,
      pageIds: pageIds.slice(),
      priority
    });
  }

  setSourcePriority(assetKey: string, score: number, cameraHintRevision: number): void {
    if (this.#state !== "open") throw new Error(`Web Cook client cannot prioritize from '${this.#state}'`);
    if (
      !assetKey ||
      !Number.isFinite(score) ||
      !Number.isInteger(cameraHintRevision) ||
      cameraHintRevision < 0
    )
      throw new RangeError("Web Cook source priority is invalid");
    this.#send({ type: "SetSourcePriority", assetKey, score, cameraHintRevision });
  }

  cancel(reason = "session"): void {
    if (this.#state !== "open") return;
    this.#admission.abort(new Error("Web Cook session cancelled"));
    try {
      this.#send({ type: "CancelScope", scope: reason });
    } finally {
      this.#state = "cancelled";
      this.#releaseBudget();
      this.#provider.release();
      this.#transport.close(true);
    }
  }

  /** Graceful settled-session cleanup; rejects on missing acknowledgement, then terminates. */
  async disposeAsync(timeoutMs = 10_000): Promise<Readonly<Record<string, number>>> {
    if (this.#state !== "open") {
      this.dispose();
      throw new Error("Graceful disposal requires an open settled session");
    }
    const worker = this.#options.worker;
    this.#state = "closing";
    let listener!: (event: MessageEvent<unknown>) => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Readonly<Record<string, number>>>((resolve, reject) => {
        listener = (event) => {
          const value = event.data as {
            sessionId?: string;
            sessionGeneration?: number;
            type?: string;
            stage?: string;
            timings?: Readonly<Record<string, number>>;
            code?: string;
          };
          if (
            value?.sessionId !== this.#options.sessionId ||
            value.sessionGeneration !== this.#options.sessionGeneration
          )
            return;
          if (value.type === "Progress" && value.stage === "session-disposed") resolve(value.timings ?? {});
          if (value.type === "FatalSessionFailure") reject(new Error(value.code));
        };
        worker.addEventListener("message", listener);
        timer = setTimeout(
          () => reject(new Error("Web Cook artifact disposal acknowledgement timed out")),
          timeoutMs
        );
        this.#send({ type: "DisposeSession" });
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      worker.removeEventListener("message", listener);
      this.dispose();
    }
  }

  dispose(): void {
    if (this.#state === "disposed") return;
    this.#admission.abort(new Error("Web Cook session disposed"));
    try {
      if (this.#state === "open") this.#send({ type: "DisposeSession" });
    } finally {
      this.#state = "disposed";
      this.#releaseBudget();
      this.#provider.release();
      this.#transport.close(true);
    }
  }

  evidence(): WebCookClientEvidence {
    return Object.freeze({
      state: this.#state,
      sessionId: this.#options.sessionId,
      sessionGeneration: this.#options.sessionGeneration,
      transport: this.#transport.evidence(),
      provider: this.#provider.evidence(),
      catalogReady: this.#catalog !== undefined,
      catalogPrioritiesCommitted: this.#prioritiesCommitted,
      progressEvents: this.#progressEvents,
      recoverableFailures: this.#recoverableFailures,
      recoverableFailureCodes: Object.freeze(this.#recoverableFailureCodes.slice()),
      productTaskTrace: Object.freeze(this.#productTaskTrace.slice()),
      ...(this.#currentProductTask === undefined ? {} : { currentProductTask: this.#currentProductTask }),
      ...(this.#options.ledger === undefined ? {} : { budget: this.#options.ledger.evidence() })
    });
  }

  /**
   * Tells the Worker that the catalog ranking is final so cooking may start.
   *
   * Sent at most once per session. The Worker starts cooking on this commit, so
   * repeating it is meaningless, and omitting it would cost the bounded window
   * before cooking begins.
   */
  #commitCatalogPriorities(): void {
    if (this.#prioritiesCommitted || this.#state !== "open") return;
    this.#prioritiesCommitted = true;
    this.#send({ type: "CommitCatalogPriorities" });
  }

  #send(command: WebCookClientCommand): void {
    this.#transport.send({
      protocolVersion: WEB_COOK_PROTOCOL_VERSION,
      sessionId: this.#options.sessionId,
      sessionGeneration: this.#options.sessionGeneration,
      ...command
    } as WebCookCommand);
  }

  #returnOutputCredits(blockCount: number, bytes: number): void {
    if (this.#state !== "open") return;
    this.#releaseOutput(bytes);
    this.#send({ type: "ReturnOutputCredits", blockCount, bytes });
  }

  #reserveOutput(bytes: number): void {
    const ledger = this.#options.ledger;
    if (ledger === undefined || this.#lease === undefined) return;
    if (!ledger.reserve(this.#lease, "output", bytes))
      throw new Error("Web Cook global output budget is exhausted");
    this.#reservedOutputBytes += bytes;
  }

  #reserveSource(bytes: number): void {
    const ledger = this.#options.ledger;
    if (ledger === undefined || this.#lease === undefined || this.#reservedSourceBytes !== 0) return;
    if (!Number.isSafeInteger(bytes) || bytes < 0)
      throw new RangeError("Web Cook source byte count is invalid");
    if (!ledger.reserve(this.#lease, "source", bytes))
      throw new Error("Web Cook global source budget is exhausted");
    this.#reservedSourceBytes = bytes;
  }

  #reserveWasm(bytes: number): void {
    const ledger = this.#options.ledger;
    if (ledger === undefined || this.#lease === undefined || this.#reservedWasmBytes !== 0) return;
    if (!Number.isSafeInteger(bytes) || bytes < 0)
      throw new RangeError("Web Cook WASM byte count is invalid");
    if (!ledger.reserve(this.#lease, "wasm", bytes))
      throw new Error("Web Cook global WASM budget is exhausted");
    this.#reservedWasmBytes = bytes;
  }

  #releaseOutput(bytes: number): void {
    const ledger = this.#options.ledger;
    if (ledger === undefined || this.#lease === undefined) return;
    const applied = Math.min(bytes, this.#reservedOutputBytes);
    this.#reservedOutputBytes -= applied;
    ledger.release(this.#lease, "output", applied);
  }

  #releaseBudget(): void {
    const ledger = this.#options.ledger;
    if (ledger !== undefined && this.#lease !== undefined) {
      if (this.#reservedOutputBytes > 0) ledger.release(this.#lease, "output", this.#reservedOutputBytes);
      if (this.#reservedSourceBytes > 0) ledger.release(this.#lease, "source", this.#reservedSourceBytes);
      if (this.#reservedWasmBytes > 0) ledger.release(this.#lease, "wasm", this.#reservedWasmBytes);
      this.#lease.release();
    }
    this.#reservedOutputBytes = 0;
    this.#reservedSourceBytes = 0;
    this.#reservedWasmBytes = 0;
    this.#lease = undefined;
  }
}

type WebCookClientCommand = WebCookCommand extends infer Command
  ? Command extends WebCookCommand
    ? Omit<Command, "protocolVersion" | "sessionId" | "sessionGeneration">
    : never
  : never;

function validateOptions(options: WebCookClientOptions): void {
  if (
    !options ||
    !options.worker ||
    !options.sessionId ||
    !Number.isInteger(options.sessionGeneration) ||
    options.sessionGeneration <= 0 ||
    options.sessionGeneration === 0xffffffff
  )
    throw new RangeError("Web Cook client identity is invalid");
  for (const [name, value] of Object.entries(options.budgets ?? {}))
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new RangeError(`${name} must be a positive safe integer`);
  if (!Number.isInteger(options.initialOutputPageCredits) || options.initialOutputPageCredits <= 0)
    throw new RangeError("initialOutputPageCredits must be positive");
  if (
    options.initialOutputPageCredits > options.budgets.maxQueuedEvents ||
    options.initialOutputPageCredits * WEB_COOK_TRANSFER_BYTES > options.budgets.maxOutputBytes
  )
    throw new RangeError("initial output credits exceed the session budget");
  for (const priority of options.initialSourcePriorities ?? []) {
    if (
      !priority.assetKey ||
      !Number.isFinite(priority.score) ||
      !Number.isInteger(priority.cameraHintRevision) ||
      priority.cameraHintRevision < 0
    )
      throw new RangeError("initial source priority is invalid");
  }
  const bootstrap = options.bootstrap;
  if (
    bootstrap?.unitCount !== undefined &&
    (!Number.isSafeInteger(bootstrap.unitCount) || bootstrap.unitCount <= 0)
  )
    throw new RangeError("bootstrap unitCount must be a positive safe integer");
  if (
    bootstrap?.maxSourceBytes !== undefined &&
    (!Number.isSafeInteger(bootstrap.maxSourceBytes) || bootstrap.maxSourceBytes <= 0)
  )
    throw new RangeError("bootstrap maxSourceBytes must be a positive safe integer");
  if (bootstrap?.maxSourceBytes !== undefined && bootstrap.maxSourceBytes > options.budgets.maxWasmBytes)
    throw new RangeError("bootstrap maxSourceBytes exceeds the session WASM budget");
}
