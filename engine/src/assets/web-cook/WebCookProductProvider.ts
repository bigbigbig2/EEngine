import { decodeGeometryProductDescriptorBinaryV1 } from "../geometry-product/GeometryProductBinaryV1.js";
import {
  decodeGeometryProductPageRecordV1,
  type GeometryPageProductV1,
  type GeometryProductProviderV1,
  type GeometryProductRevisionSourceV1
} from "../geometry-product/GeometryProductV1.js";
import type { WebCookEvent } from "./protocol/CookSessionProtocol.js";
import { OEGPACK_V4_ASSET_STRIDE } from "../GeometryAbiV4.js";
import type { WebCookProductTaskTraceEventV1 } from "./ProductTaskTrace.js";
import {
  meshSdfSourceFromPagesV1,
  type GeometryMeshSdfSourceV1
} from "../geometry-product/GeometryMeshSdfSourceV1.js";

export interface WebCookProductProviderOptions {
  readonly maxBufferedPages: number;
  readonly maxBufferedBytes: number;
  readonly returnOutputCredits: (blockCount: number, bytes: number) => void;
  readonly onSceneCatalogReady?: (catalog: Readonly<Record<string, unknown>>) => void;
  readonly onProgress?: (progress: {
    readonly stage: string;
    readonly units: number;
    readonly bytes: number;
    readonly timings: Readonly<Record<string, number>>;
  }) => void;
  readonly onProductTaskTrace?: (trace: WebCookProductTaskTraceEventV1) => void;
  readonly onRecoverableFailure?: (failure: {
    readonly scope: string;
    readonly code: string;
    readonly retryAfterMs?: number;
  }) => void;
  /** Reports a terminal stream/transport failure to the owning client. */
  readonly onFatal?: (error: unknown) => void;
  /** Requests a page again after a previous transfer was consumed. */
  readonly requestPage?: (productId: Uint8Array, revision: number, pageId: number) => void;
}

export interface WebCookProductProviderEvidence {
  readonly offeredRevisions: number;
  readonly bufferedPages: number;
  readonly bufferedBytes: number;
  readonly deliveredPages: number;
  readonly discardedPages: number;
  readonly staleEvents: number;
  readonly failures: number;
}

/** Maps Worker Product events to the producer-neutral revision-source contract. */
export class WebCookProductProvider implements GeometryProductProviderV1 {
  readonly #events: AsyncIterable<WebCookEvent>;
  readonly #options: WebCookProductProviderOptions;
  readonly #revisions = new AsyncValueQueue<GeometryProductRevisionSourceV1>();
  readonly #sources = new Map<string, LiveWebCookRevisionSource>();
  #started = false;
  #released = false;
  #offeredRevisions = 0;
  #bufferedPages = 0;
  #bufferedBytes = 0;
  #deliveredPages = 0;
  #discardedPages = 0;
  #staleEvents = 0;
  #failures = 0;

  constructor(events: AsyncIterable<WebCookEvent>, options: WebCookProductProviderOptions) {
    if (
      !Number.isInteger(options.maxBufferedPages) ||
      options.maxBufferedPages <= 0 ||
      !Number.isInteger(options.maxBufferedBytes) ||
      options.maxBufferedBytes <= 0
    )
      throw new RangeError("Web Product provider buffers must be bounded");
    this.#events = events;
    this.#options = options;
  }

  revisions(signal?: AbortSignal): AsyncIterable<GeometryProductRevisionSourceV1> {
    if (this.#started) throw new Error("Web Product provider revisions can only be consumed once");
    this.#started = true;
    void this.#pump(signal);
    return this.#revisions.iterable(signal);
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    const error = new Error("Web Product provider released");
    for (const source of this.#sources.values()) source.fail(error);
    this.#sources.clear();
    this.#revisions.fail(error);
  }

  evidence(): WebCookProductProviderEvidence {
    return Object.freeze({
      offeredRevisions: this.#offeredRevisions,
      bufferedPages: this.#bufferedPages,
      bufferedBytes: this.#bufferedBytes,
      deliveredPages: this.#deliveredPages,
      discardedPages: this.#discardedPages,
      staleEvents: this.#staleEvents,
      failures: this.#failures
    });
  }

  async #pump(signal?: AbortSignal): Promise<void> {
    try {
      for await (const event of this.#events) {
        if (signal?.aborted) throw abortReason(signal);
        if (this.#released) break;
        this.#accept(event);
      }
      for (const source of this.#sources.values()) source.finish();
      this.#revisions.finish();
    } catch (error) {
      this.#failures++;
      for (const source of this.#sources.values()) source.fail(error);
      this.#revisions.fail(error);
      this.#options.onFatal?.(error);
    }
  }

  #accept(event: WebCookEvent): void {
    if (event.type === "RevisionOffered") {
      const descriptor = decodeGeometryProductDescriptorBinaryV1(event.descriptor);
      const key = productKey(descriptor.productId, descriptor.revision);
      if (this.#sources.has(key)) throw new Error("Web Cook offered a duplicate Product revision");
      const assetCount = descriptor.assetRecords.byteLength / OEGPACK_V4_ASSET_STRIDE;
      if (
        event.sceneAssetIndices !== undefined &&
        (event.sceneAssetIndices.length !== assetCount ||
          event.sceneAssetIndices.some((value) => !Number.isInteger(value) || value < 0))
      ) {
        throw new Error("Web Cook revision sceneAssetIndices do not match its Product asset table");
      }
      const source = new LiveWebCookRevisionSource(
        descriptor,
        this,
        event.sceneAssetIndices === undefined ? undefined : Object.freeze([...event.sceneAssetIndices])
      );
      this.#sources.set(key, source);
      this.#offeredRevisions++;
      this.#revisions.push(source);
      return;
    }
    if (event.type === "SceneCatalogReady") {
      this.#options.onSceneCatalogReady?.(Object.freeze({ ...event.catalog }));
      return;
    }
    if (event.type === "Progress") {
      this.#options.onProgress?.(
        Object.freeze({
          stage: event.stage,
          units: event.units,
          bytes: event.bytes,
          timings: Object.freeze({ ...event.timings })
        })
      );
      // End descriptor enumeration while retaining the event pump for page
      // rereads, streaming and device recovery after producer settlement.
      if (event.stage === "cook-complete") this.#revisions.finish();
      return;
    }
    if (event.type === "ProductTaskTrace") {
      this.#options.onProductTaskTrace?.(event.trace);
      return;
    }
    if (event.type === "RecoverableFailure") {
      this.#options.onRecoverableFailure?.(
        Object.freeze({
          scope: event.scope,
          code: event.code,
          ...(event.retryAfterMs === undefined ? {} : { retryAfterMs: event.retryAfterMs })
        })
      );
      return;
    }
    if (event.type === "PageReady") {
      const source = this.#sources.get(productKey(event.productId, event.revision));
      if (!source) {
        this.#staleEvents++;
        this._discardPage(event.bytes.byteLength + event.queryBytes.byteLength);
        return;
      }
      try {
        source.acceptPage(event);
      } catch (error) {
        this._discardPage(event.bytes.byteLength + event.queryBytes.byteLength);
        throw error;
      }
      return;
    }
    if (event.type === "MeshSdfReady") {
      const source = this.#sources.get(productKey(event.productId, event.revision));
      if (!source) {
        this.#staleEvents++;
        return;
      }
      source.acceptMeshSdf(event);
      return;
    }
    if (event.type === "FatalSessionFailure") throw new Error(`Web Cook failed: ${event.code}`);
  }

  _reservePage(bytes: number): void {
    if (
      this.#bufferedPages + 1 > this.#options.maxBufferedPages ||
      this.#bufferedBytes + bytes > this.#options.maxBufferedBytes
    )
      throw new Error("Web Product provider output buffer budget exhausted");
    this.#bufferedPages++;
    this.#bufferedBytes += bytes;
  }
  _deliverBufferedPage(bytes: number): void {
    this.#bufferedPages--;
    this.#bufferedBytes -= bytes;
    this.#deliveredPages++;
    this.#options.returnOutputCredits(1, bytes);
  }
  _deliverIncomingPage(bytes: number): void {
    this.#deliveredPages++;
    this.#options.returnOutputCredits(1, bytes);
  }
  _discardPage(bytes: number): void {
    this.#discardedPages++;
    this.#options.returnOutputCredits(1, bytes);
  }
  _discardBufferedPage(bytes: number): void {
    this.#bufferedPages--;
    this.#bufferedBytes -= bytes;
    this.#discardedPages++;
    this.#options.returnOutputCredits(1, bytes);
  }
  _releaseSource(source: LiveWebCookRevisionSource): void {
    this.#sources.delete(productKey(source.descriptor.productId, source.descriptor.revision));
  }
  _hasPageRequester(): boolean {
    return this.#options.requestPage !== undefined;
  }
  _requestPage(productId: Uint8Array, revision: number, pageId: number): void {
    this.#options.requestPage?.(productId.slice(), revision, pageId);
  }
}

class LiveWebCookRevisionSource implements GeometryProductRevisionSourceV1 {
  readonly #pages = new Map<number, GeometryPageProductV1>();
  readonly #waiters = new Map<number, Deferred<GeometryPageProductV1>>();
  /** Pages already handed to the consumer; such a copy is re-readable. */
  readonly #delivered = new Set<number>();
  /** GI P2-2: settled by the revision's single MeshSdfReady (null: none), the stream end or a failure. */
  readonly #meshSdf = new Deferred<GeometryMeshSdfSourceV1 | null>();
  #meshSdfSettled = false;
  #released = false;
  #finished = false;
  #failure: unknown;
  constructor(
    readonly descriptor: ReturnType<typeof decodeGeometryProductDescriptorBinaryV1>,
    readonly owner: WebCookProductProvider,
    readonly sceneAssetIndices?: readonly number[]
  ) {
    void this.#meshSdf.promise.catch(() => undefined);
  }

  async openMeshSdf(signal?: AbortSignal): Promise<GeometryMeshSdfSourceV1 | null> {
    if (this.#released && !this.#meshSdfSettled) throw new Error("Web Product revision has been released");
    if (!signal) return this.#meshSdf.promise;
    signal.throwIfAborted();
    return new Promise<GeometryMeshSdfSourceV1 | null>((resolve, reject) => {
      const abort = (): void => reject(abortReason(signal));
      signal.addEventListener("abort", abort, { once: true });
      this.#meshSdf.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  acceptMeshSdf(event: Extract<WebCookEvent, { type: "MeshSdfReady" }>): void {
    if (this.#meshSdfSettled) throw new Error("Web Cook emitted a second mesh SDF for one revision");
    this.#meshSdfSettled = true;
    if (event.section === null) {
      this.#meshSdf.resolve(null);
      return;
    }
    try {
      this.#meshSdf.resolve(
        meshSdfSourceFromPagesV1(
          new Uint8Array(event.section),
          this.descriptor.assetRecords.byteLength / OEGPACK_V4_ASSET_STRIDE,
          event.pages
        )
      );
    } catch (error) {
      this.#meshSdf.reject(error);
    }
  }

  async readPage(pageId: number, signal?: AbortSignal): Promise<GeometryPageProductV1> {
    decodeGeometryProductPageRecordV1(this.descriptor, pageId);
    if (this.#released) throw new Error("Web Product revision has been released");
    if (this.#failure) throw this.#failure;
    const ready = this.#pages.get(pageId);
    if (ready) {
      this.#pages.delete(pageId);
      this.#delivered.add(pageId);
      this.owner._deliverBufferedPage(ready.bytes.byteLength + (ready.queryBytes?.byteLength ?? 0));
      return ready;
    }
    if (this.#finished && !this.owner._hasPageRequester())
      throw new Error(`Web Product stream ended before page ${pageId} arrived`);
    if (this.#waiters.has(pageId)) throw new Error(`Web Product page ${pageId} already has a pending reader`);
    const deferred = new Deferred<GeometryPageProductV1>();
    this.#waiters.set(pageId, deferred);
    try {
      this.owner._requestPage(this.descriptor.productId, this.descriptor.revision, pageId);
    } catch (error) {
      this.#waiters.delete(pageId);
      deferred.reject(error);
    }
    const abort = (): void => {
      if (this.#waiters.delete(pageId))
        deferred.reject(signal ? abortReason(signal) : new Error("Web Product page read aborted"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await deferred.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  acceptPage(event: Extract<WebCookEvent, { type: "PageReady" }>): void {
    if (this.#released) {
      this.owner._discardPage(event.bytes.byteLength + event.queryBytes.byteLength);
      return;
    }
    const expected = decodeGeometryProductPageRecordV1(this.descriptor, event.pageId);
    if (
      !sameBytes(event.productId, this.descriptor.productId) ||
      event.revision !== this.descriptor.revision ||
      event.decodedHash128.byteLength !== 16 ||
      !sameBytes(event.decodedHash128, expected.decodedHash128) ||
      event.decodedPageHash128.byteLength !== 16 ||
      event.bytes.byteLength !== expected.decodedBytes
    )
      throw new Error("Web Cook page does not match its immutable Product descriptor");
    if (this.#pages.has(event.pageId)) throw new Error(`Web Cook emitted duplicate page ${event.pageId}`);
    const page = Object.freeze({
      productId: event.productId.slice(),
      revision: event.revision,
      pageId: event.pageId,
      decodedHash128: event.decodedHash128.slice(),
      decodedPageHash128: event.decodedPageHash128.slice(),
      bytes: event.bytes,
      queryBytes: event.queryBytes
    });
    const waiter = this.#waiters.get(event.pageId);
    if (waiter) {
      this.#waiters.delete(event.pageId);
      this.#delivered.add(event.pageId);
      this.owner._deliverIncomingPage(event.bytes.byteLength + (event.queryBytes?.byteLength ?? 0));
      waiter.resolve(page);
      return;
    }
    if (this.#pages.has(event.pageId)) throw new Error(`Web Cook emitted duplicate page ${event.pageId}`);
    // The consumer already received and consumed this page and nobody is waiting
    // for a copy, so this is a re-read emission racing the in-flight original.
    // Page content is immutable and hash-validated, so buffering the copy would
    // only hold output credit that a later demand or recovery read needs.
    if (this.#delivered.has(event.pageId)) {
      this.owner._discardPage(event.bytes.byteLength + event.queryBytes.byteLength);
      return;
    }
    this.owner._reservePage(event.bytes.byteLength + (event.queryBytes?.byteLength ?? 0));
    this.#pages.set(event.pageId, page);
  }

  finish(): void {
    this.#finished = true;
    // A stream that ends without the revision's MeshSdfReady offers no SDF.
    if (!this.#meshSdfSettled) {
      this.#meshSdfSettled = true;
      this.#meshSdf.resolve(null);
    }
    for (const [pageId, waiter] of this.#waiters)
      waiter.reject(new Error(`Web Product stream ended before page ${pageId} arrived`));
    this.#waiters.clear();
  }
  fail(error: unknown): void {
    this.#failure = error;
    if (!this.#meshSdfSettled) {
      this.#meshSdfSettled = true;
      this.#meshSdf.reject(error);
    }
    for (const waiter of this.#waiters.values()) waiter.reject(error);
    this.#waiters.clear();
    this.release();
  }
  release(): void {
    if (this.#released) return;
    this.#released = true;
    if (!this.#meshSdfSettled) {
      this.#meshSdfSettled = true;
      this.#meshSdf.resolve(null);
    }
    this.#delivered.clear();
    for (const page of this.#pages.values())
      this.owner._discardBufferedPage(page.bytes.byteLength + (page.queryBytes?.byteLength ?? 0));
    this.#pages.clear();
    for (const waiter of this.#waiters.values()) waiter.reject(new Error("Web Product revision released"));
    this.#waiters.clear();
    this.owner._releaseSource(this);
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

class AsyncValueQueue<T> {
  readonly #values: T[] = [];
  readonly #waiters: Deferred<IteratorResult<T>>[] = [];
  #finished = false;
  #failure: unknown;
  push(value: T): void {
    if (this.#finished || this.#failure) throw new Error("async queue is closed");
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve({ done: false, value });
    else this.#values.push(value);
  }
  finish(): void {
    if (this.#finished || this.#failure) return;
    this.#finished = true;
    for (const waiter of this.#waiters.splice(0)) waiter.resolve({ done: true, value: undefined });
  }
  fail(error: unknown): void {
    if (this.#finished || this.#failure) return;
    this.#failure = error;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
  iterable(signal?: AbortSignal): AsyncIterable<T> {
    const queue = this;
    return {
      [Symbol.asyncIterator](): AsyncIterator<T> {
        return {
          async next(): Promise<IteratorResult<T>> {
            if (signal?.aborted) throw abortReason(signal);
            const value = queue.#values.shift();
            if (value !== undefined) return { done: false, value };
            if (queue.#failure) throw queue.#failure;
            if (queue.#finished) return { done: true, value: undefined };
            const waiter = new Deferred<IteratorResult<T>>();
            queue.#waiters.push(waiter);
            const abort = (): void => {
              const index = queue.#waiters.indexOf(waiter);
              if (index >= 0) queue.#waiters.splice(index, 1);
              waiter.reject(signal ? abortReason(signal) : new Error("async iteration aborted"));
            };
            signal?.addEventListener("abort", abort, { once: true });
            try {
              return await waiter.promise;
            } finally {
              signal?.removeEventListener("abort", abort);
            }
          }
        };
      }
    };
  }
}

function productKey(productId: Uint8Array, revision: number): string {
  return `${hex(productId)}:${revision}`;
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) if (left[index] !== right[index]) return false;
  return true;
}
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}
