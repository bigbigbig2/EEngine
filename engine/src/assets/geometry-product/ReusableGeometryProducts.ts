import type { GeometryPageReadPurpose } from "./GeometryProductV1.js";
import {
  cloneGeometryProductDescriptorV1,
  decodeGeometryProductPageRecordV1,
  type GeometryProductProviderV1,
  type GeometryProductRevisionSourceV1,
  type GeometryProductDescriptorV1,
  type GeometryPageProductV1
} from "./GeometryProductV1.js";
import type { WebGeometryPageSpillStoreV1 } from "./WebGeometryPageSpillStoreV1.js";
import { releasePreparedPage } from "./GeometryProductResidentAttributes.js";
import { cookedAssetPreparation } from "../codec/CookedAssetPreparation.js";
import { geometryAnalysisResidentBytes } from "./GeometryProductAnalysis.js";
import {
  materializeMeshSdfSourceV1,
  meshSdfDecodedBytesV1,
  type GeometryMeshSdfSourceV1
} from "./GeometryMeshSdfSourceV1.js";

interface StoredRevision {
  readonly descriptor: GeometryProductDescriptorV1;
  readonly sceneAssetIndices?: readonly number[];
  readonly readyPages: Set<number>;
  readonly source?: GeometryProductRevisionSourceV1;
  sourceReleased?: boolean;
  failure?: unknown;
  /**
   * GI P2-2: in-memory copy of a non-replayable producer's mesh SDF (the Web Worker stage), taken
   * before the producer is released. Replayable sources keep serving their own SDF.
   */
  meshSdf?: Promise<GeometryMeshSdfSourceV1 | null>;
}

/** Task -> bounded artifact store -> independent reader leases. No GPU owner. */
/**
 * Page reads in flight across every Model of this store. Each read holds one
 * cooked range/decode task. A moved camera refills pages from hundreds of
 * Models at once, one or two pages each, so this bound is the refill rate
 * (4 capped it at ~350 pages/s); the shared cooked credit still bounds memory.
 */
const MAX_ACTIVE_PAGE_READS = 24;

export class ReusableGeometryProducts {
  readonly #stored: StoredRevision[] = [];
  readonly #wake = new Set<() => void>();
  readonly #cancel = new AbortController();
  #done = false;
  #failure: unknown;
  #released = false;
  #leases = 1;
  #activeReads = 0;
  #queuedReads = 0;
  #metadataBytes = 0;
  #meshSdfBytes = 0;
  /** Decoded mesh SDF bytes this store holds for non-replayable producers. */
  get meshSdfBytes(): number {
    return this.#meshSdfBytes;
  }
  readonly #settled: Promise<void>;
  #start: (() => void) | undefined;
  #resolve!: () => void;
  #reject!: (error: unknown) => void;
  get settled(): Promise<void> {
    this.start();
    return this.#settled;
  }

  constructor(
    provider: GeometryProductProviderV1,
    readonly store: WebGeometryPageSpillStoreV1,
    readonly onSettled: () => Promise<void> = async () => {},
    readonly onRelease: () => void | Promise<void> = () => {},
    readonly ownsStore = true,
    deferred = false,
    readonly metadataCapacityBytes = 32 * 1024 ** 2
  ) {
    if (!Number.isSafeInteger(metadataCapacityBytes) || metadataCapacityBytes < 1) {
      throw new RangeError("Model Product metadata capacity must be a positive byte count");
    }
    this.#settled = new Promise<void>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.#start = () => {
      void this.pump(provider).then(this.#resolve, this.#reject);
    };
    // Settlement is also observable through revisions; an unobserved background
    // refinement failure must not become an unhandled rejection.
    void this.#settled.catch(() => {});
    if (!deferred) this.start();
  }

  private start(): void {
    const start = this.#start;
    this.#start = undefined;
    start?.();
  }

  retain(): () => void {
    if (this.#released) throw new Error("Geometry content has been released");
    this.#leases++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.release();
      }
    };
  }

  acquire(): GeometryProductProviderV1 & { release(): void } {
    this.start();
    const release = this.retain(),
      controller = new AbortController();
    let closed = false;
    const sources = new Set<GeometryProductRevisionSourceV1>();
    const owner = this;
    return {
      async *revisions(signal?: AbortSignal) {
        for (let index = 0; ; index++) {
          while (index >= owner.#stored.length && !owner.#done) {
            check(signal);
            check(controller.signal);
            await owner.wait(signal, controller.signal);
          }
          check(signal);
          check(controller.signal);
          const stored = owner.#stored[index];
          if (!stored) {
            if (owner.#failure) throw owner.#failure;
            return;
          }
          let sourceReleased = false;
          const sourceCancel = new AbortController();
          const source: GeometryProductRevisionSourceV1 = {
            descriptor: stored.descriptor,
            replayable: stored.source?.replayable,
            sceneAssetIndices: stored.sceneAssetIndices,
            ...(stored.source?.pageLocality === undefined
              ? {}
              : { pageLocality: (pageId: number) => stored.source!.pageLocality!(pageId) }),
            ...(stored.meshSdf !== undefined
              ? { openMeshSdf: () => stored.meshSdf! }
              : stored.source?.openMeshSdf === undefined
                ? {}
                : { openMeshSdf: (sdfSignal?: AbortSignal) => stored.source!.openMeshSdf!(sdfSignal) }),
            async readPage(
              pageId: number,
              readSignal?: AbortSignal,
              priority: 0 | 1 | 2 = 0,
              purpose: GeometryPageReadPurpose = "query"
            ): Promise<GeometryPageProductV1> {
              readSignal = AbortSignal.any([
                ...(readSignal ? [readSignal] : []),
                controller.signal,
                sourceCancel.signal
              ]);
              if (closed || sourceReleased) throw new Error("Geometry reader lease has been released");
              check(readSignal);
              check(controller.signal);
              decodeGeometryProductPageRecordV1(stored.descriptor, pageId);
              if (owner.#queuedReads >= 128) throw new RangeError("Model page read queue capacity exceeded");
              owner.#queuedReads++;
              try {
                while (!stored.source && !stored.readyPages.has(pageId)) {
                  check(readSignal);
                  if (stored.failure) throw stored.failure;
                  if (owner.#done) throw owner.#failure ?? new Error("Geometry page was not materialized");
                  await owner.wait(readSignal);
                }
                while (owner.#activeReads >= MAX_ACTIVE_PAGE_READS) {
                  check(readSignal);
                  await owner.wait(readSignal);
                }
              } finally {
                owner.#queuedReads--;
              }
              check(readSignal);
              owner.#activeReads++;
              try {
                if (stored.source) {
                  const page = await stored.source.readPage(pageId, readSignal, priority, purpose);
                  try {
                    check(readSignal);
                    if (
                      page.pageId !== pageId ||
                      page.revision !== stored.descriptor.revision ||
                      !sameBytes(page.productId, stored.descriptor.productId) ||
                      !sameBytes(
                        page.decodedHash128,
                        decodeGeometryProductPageRecordV1(stored.descriptor, pageId).decodedHash128
                      )
                    )
                      throw new Error("Range replay page identity mismatch");
                    return page;
                  } catch (error) {
                    releasePreparedPage(page);
                    throw error;
                  }
                }
                const key = {
                  productId: stored.descriptor.productId,
                  revision: stored.descriptor.revision,
                  pageId
                };
                const artifact =
                  purpose === "render" ? await owner.store.readRender(key) : await owner.store.read(key);
                check(readSignal);
                check(controller.signal);
                if (sourceReleased || !artifact) throw new Error("Geometry artifact is no longer readable");
                let queryBytes: ArrayBuffer | undefined;
                if (purpose === "query") {
                  if (!("queryBytes" in artifact) || !(artifact.queryBytes instanceof ArrayBuffer))
                    throw new Error("Geometry spill omitted its exact Query artifact");
                  queryBytes = artifact.queryBytes;
                }
                return Object.freeze({
                  productId: artifact.productId,
                  revision: artifact.revision,
                  pageId,
                  decodedHash128: artifact.decodedHash128,
                  decodedPageHash128: artifact.decodedPageHash128,
                  bytes: artifact.bytes,
                  queryBytes
                });
              } finally {
                owner.#activeReads--;
                owner.notify();
                owner.cleanup();
              }
            },
            async readPages(
              pageIds: ArrayLike<number>,
              signal?: AbortSignal,
              priority?: 0 | 1 | 2,
              purpose: GeometryPageReadPurpose = "query"
            ): Promise<readonly GeometryPageProductV1[]> {
              if (closed || sourceReleased) throw new Error("Geometry reader lease has been released");
              if (pageIds.length < 1 || pageIds.length > 64)
                throw new RangeError("Model page batch capacity exceeded");
              const combined = AbortSignal.any([
                ...(signal ? [signal] : []),
                controller.signal,
                sourceCancel.signal
              ]);
              check(combined);
              if (!stored.source?.readPages) {
                const pages: GeometryPageProductV1[] = [];
                try {
                  for (let i = 0; i < pageIds.length; i++)
                    pages.push(await source.readPage(pageIds[i]!, combined, priority, purpose));
                  return pages;
                } catch (error) {
                  for (const page of pages) releasePreparedPage(page);
                  throw error;
                }
              }
              for (let i = 0; i < pageIds.length; i++)
                decodeGeometryProductPageRecordV1(stored.descriptor, pageIds[i]!);
              if (owner.#queuedReads >= 128) throw new RangeError("Model page batch queue capacity exceeded");
              owner.#queuedReads++;
              try {
                while (owner.#activeReads >= MAX_ACTIVE_PAGE_READS) {
                  check(combined);
                  await owner.wait(combined);
                }
              } finally {
                owner.#queuedReads--;
              }
              check(combined);
              owner.#activeReads++;
              let pages: readonly GeometryPageProductV1[] = [];
              try {
                pages = await stored.source.readPages(pageIds, combined, priority, purpose);
                check(combined);
                if (pages.length !== pageIds.length) throw new Error("Range batch changed page count");
                for (let i = 0; i < pages.length; i++) {
                  const page = pages[i]!;
                  if (
                    page.pageId !== pageIds[i] ||
                    page.revision !== stored.descriptor.revision ||
                    !sameBytes(page.productId, stored.descriptor.productId) ||
                    !sameBytes(
                      page.decodedHash128,
                      decodeGeometryProductPageRecordV1(stored.descriptor, page.pageId).decodedHash128
                    )
                  ) {
                    throw new Error("Range batch page identity mismatch");
                  }
                }
                return pages;
              } catch (error) {
                for (const page of pages) releasePreparedPage(page);
                throw error;
              } finally {
                owner.#activeReads--;
                owner.notify();
                owner.cleanup();
              }
            },
            release() {
              sourceReleased = true;
              sourceCancel.abort(new Error("Geometry revision reader released"));
              sources.delete(source);
            }
          };
          sources.add(source);
          yield Object.freeze(source);
        }
      },
      release() {
        if (closed) return;
        closed = true;
        controller.abort(new Error("Geometry reader lease released"));
        for (const source of sources) source.release();
        release();
      }
    };
  }

  release(): void {
    if (this.#leases === 0) return;
    if (--this.#leases !== 0) return;
    this.#released = true;
    if (this.#start) {
      this.#start = undefined;
      this.#done = true;
      this.#resolve();
    }
    this.releaseTask();
    this.#cancel.abort(new Error("Last geometry content lease released"));
    this.notify();
    this.cleanup();
  }

  private releaseTask(): void {
    if (this.#taskRelease) return;
    try {
      this.#taskRelease = Promise.resolve(this.onRelease());
    } catch (error) {
      this.#taskRelease = Promise.reject(error);
    }
    void this.#taskRelease.catch(() => {});
  }

  private async pump(provider: GeometryProductProviderV1): Promise<void> {
    try {
      for await (const source of provider.revisions(this.#cancel.signal)) {
        let stored: StoredRevision | undefined;
        try {
          check(this.#cancel.signal);
          const descriptor = cloneGeometryProductDescriptorV1(source.descriptor);
          await cookedAssetPreparation().prepareGeometryDescriptor(descriptor, this.#cancel.signal);
          check(this.#cancel.signal);
          const metadataBytes = geometryAnalysisResidentBytes(descriptor);
          if (this.#metadataBytes + metadataBytes > this.metadataCapacityBytes) {
            throw new RangeError(
              `Model Product metadata capacity exceeded: ${this.#metadataBytes + metadataBytes} > ${this.metadataCapacityBytes}`
            );
          }
          this.#metadataBytes += metadataBytes;
          const count = descriptor.pageRecords.byteLength / 32;
          stored = {
            descriptor,
            readyPages: new Set(),
            ...(source.replayable ? { source } : {}),
            sceneAssetIndices: source.sceneAssetIndices && Object.freeze([...source.sceneAssetIndices])
          };
          if (!source.replayable && source.openMeshSdf !== undefined) {
            // The producer stage runs after the cook; copy it while the producer is alive.
            // Attached before the revision is published: readers build their view once.
            const sdf = source.openMeshSdf(this.#cancel.signal).then(async (opened) => {
              if (opened === null) return null;
              const copy = await materializeMeshSdfSourceV1(opened, this.#cancel.signal);
              this.#meshSdfBytes += meshSdfDecodedBytesV1(copy.section);
              return copy;
            });
            void sdf.catch(() => undefined);
            stored.meshSdf = sdf;
          }
          this.#stored.push(stored);
          this.notify();
          if (source.replayable) continue;
          const order = new Set<number>(descriptor.activationPageIds);
          for (let id = 0; id < count; id++) order.add(id);
          for (const pageId of order) {
            check(this.#cancel.signal);
            const page = await source.readPage(pageId, this.#cancel.signal);
            try {
              check(this.#cancel.signal);
              if (
                page.pageId !== pageId ||
                page.revision !== descriptor.revision ||
                !sameBytes(page.productId, descriptor.productId) ||
                !sameBytes(
                  page.decodedHash128,
                  decodeGeometryProductPageRecordV1(descriptor, pageId).decodedHash128
                )
              ) {
                throw new Error("Geometry content producer returned a different page identity");
              }
              if (page.queryBytes === undefined)
                throw new Error("Geometry producer omitted its exact Query artifact");
              await this.store.put({ ...page, bytes: page.bytes, queryBytes: page.queryBytes });
              check(this.#cancel.signal);
              stored.readyPages.add(pageId);
              this.notify();
            } finally {
              // The store owns its artifact after put settles. Producer ready
              // storage must retire on success, rejected identity, IO or abort.
              releasePreparedPage(page);
            }
          }
          check(this.#cancel.signal);
        } catch (error) {
          if (stored) stored.failure = error;
          throw error;
        } finally {
          if (!source.replayable || !stored || stored.failure) {
            const releaseSource = (): void => {
              source.release();
              if (stored) stored.sourceReleased = true;
            };
            // A pending SDF copy needs its producer; release it once the copy settles.
            if (stored?.meshSdf !== undefined && stored.failure === undefined)
              void stored.meshSdf.then(releaseSource, releaseSource);
            else releaseSource();
          }
        }
      }
      // Producer tasks retire on settlement: every SDF copy must be taken before that.
      await Promise.allSettled(this.#stored.map((stored) => stored.meshSdf));
      await this.onSettled();
    } catch (error) {
      this.#failure = error;
      this.releaseTask();
      throw error;
    } finally {
      this.#done = true;
      this.notify();
      this.cleanup();
    }
  }

  private cleanup(): void {
    if (this.#released && this.#done && this.#activeReads === 0) {
      for (const stored of this.#stored) {
        if (!stored.sourceReleased) stored.source?.release();
        stored.sourceReleased = true;
      }
      this.#stored.length = 0;
      // Store disposal errors remain observable through the explicit close promise.
      this.#disposal ??= this.ownsStore ? this.store.dispose() : Promise.resolve();
      void this.#disposal.catch(() => {});
    }
  }
  #disposal: Promise<void> | undefined;
  #taskRelease: Promise<void> | undefined;
  async waitForRelease(): Promise<void> {
    if (!this.#released) throw new Error("Geometry content still has live leases");
    await this.#settled.catch(() => {});
    while (this.#activeReads > 0) await this.wait();
    this.cleanup();
    await this.#disposal;
    await this.#taskRelease;
  }
  private notify(): void {
    for (const wake of this.#wake) wake();
    this.#wake.clear();
  }
  private wait(...signals: (AbortSignal | undefined)[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.#wake.delete(wake);
        for (const signal of signals) signal?.removeEventListener("abort", abort);
      };
      const wake = () => {
        cleanup();
        resolve();
      };
      const abort = () => {
        cleanup();
        reject(signals.find((signal) => signal?.aborted)?.reason);
      };
      this.#wake.add(wake);
      for (const signal of signals) {
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) {
          abort();
          break;
        }
      }
    });
  }
}

function check(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
}
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}
