import {
  assertGeometryProductDescriptorV1,
  cloneGeometryProductDescriptorV1,
  decodeGeometryProductPageRecordV1,
  type GeometryProductProviderV1,
  type GeometryProductRevisionSourceV1,
  type GeometryProductDescriptorV1,
  type GeometryPageProductV1
} from "./GeometryProductV1.js";
import type { WebGeometryPageSpillStoreV1 } from "./WebGeometryPageSpillStoreV1.js";
import { releasePreparedPage } from "./GeometryProductResidentAttributes.js";

interface StoredRevision {
  readonly descriptor: GeometryProductDescriptorV1;
  readonly sceneAssetIndices?: readonly number[];
  readonly readyPages: Set<number>;
  readonly source?: GeometryProductRevisionSourceV1;
  failure?: unknown;
}

/** Task -> bounded artifact store -> independent reader leases. No GPU owner. */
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
  readonly settled: Promise<void>;

  constructor(
    provider: GeometryProductProviderV1,
    readonly store: WebGeometryPageSpillStoreV1,
    readonly onSettled: () => Promise<void> = async () => {},
    readonly onRelease: () => void | Promise<void> = () => {},
    readonly ownsStore = true
  ) {
    this.settled = this.pump(provider);
    // Settlement is also observable through revisions; an unobserved background
    // refinement failure must not become an unhandled rejection.
    void this.settled.catch(() => {});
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
            descriptor: cloneGeometryProductDescriptorV1(stored.descriptor),
            sceneAssetIndices: stored.sceneAssetIndices,
            async readPage(pageId: number, readSignal?: AbortSignal): Promise<GeometryPageProductV1> {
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
                while (owner.#activeReads >= 4) {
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
                  const page = await stored.source.readPage(pageId, readSignal);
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
                }
                const artifact = await owner.store.read({
                  productId: stored.descriptor.productId,
                  revision: stored.descriptor.revision,
                  pageId
                });
                check(readSignal);
                check(controller.signal);
                if (sourceReleased || !artifact) throw new Error("Geometry artifact is no longer readable");
                return Object.freeze({
                  productId: artifact.productId,
                  revision: artifact.revision,
                  pageId,
                  decodedHash128: artifact.decodedHash128,
                  decodedPageHash128: artifact.decodedPageHash128,
                  bytes: artifact.bytes,
                  queryBytes: artifact.queryBytes
                });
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
          assertGeometryProductDescriptorV1(descriptor);
          const metadataBytes = Object.values(descriptor).reduce<number>(
            (sum, value) => sum + (ArrayBuffer.isView(value) ? value.byteLength : 0),
            0
          );
          if (this.#metadataBytes + metadataBytes > 32 * 1024 * 1024)
            throw new RangeError("Model Product metadata capacity exceeded");
          this.#metadataBytes += metadataBytes;
          const count = descriptor.pageRecords.byteLength / 32;
          stored = {
            descriptor,
            readyPages: new Set(),
            ...(source.replayable ? { source } : {}),
            sceneAssetIndices: source.sceneAssetIndices && Object.freeze([...source.sceneAssetIndices])
          };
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
              await this.store.put({ ...page, bytes: page.bytes });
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
          if (!source.replayable || stored?.failure) source.release();
        }
      }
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
      for (const stored of this.#stored) stored.source?.release();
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
    await this.settled.catch(() => {});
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
