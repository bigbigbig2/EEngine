import { imageTextureHash, checkedImageHash } from "./ImageTextureProduct.js";
import { HttpRangeReadablePackV6, rangeFetchPriority } from "./OegPackV6.js";
import { productBytes } from "./MaterialProduct.js";
import { imageRanges } from "./codec/ImageTextureDelivery.js";
import { CookedAssetCredit } from "./codec/CookedAssetCredit.js";
import { AssetRangeScheduler, type AssetRangeRead } from "./AssetRangeScheduler.js";

import { ReleaseLocatorPage, type ReleaseLocator } from "./ReleaseLocator.js";
export type ReleaseBlobLocation = ReleaseLocator;
/** Opt-in cold IO diagnostics. No frame callbacks or retained production log.
 * Caller owns bounded storage and must not throw; events describe authenticated
 * completed reads, not GPU residency. */
export interface AssetAccessEvent {
  readonly ids: readonly string[];
  readonly kind: string;
  readonly priority: number;
  readonly cacheHit: boolean;
  readonly bytes: number;
  readonly usefulBytes: number;
  readonly ranges: number;
  readonly startedMs: number;
  readonly completedMs: number;
  readonly accessUnit?: string;
  readonly cell?: string;
  readonly mip?: number;
  readonly page?: number;
  readonly plane?: number;
  readonly pageX?: number;
  readonly pageY?: number;
}
export type AssetAccessObserver = (event: AssetAccessEvent) => void;
type AccessContext = Pick<AssetAccessEvent, "cell">;
const RELEASE_ENCODED_BYTES = 64 * 1024 ** 2;
const RELEASE_LOCATOR_CONCURRENCY = 16;
export interface ReleaseRoot {
  readonly schema: "eengine-asset-release-v2";
  readonly profile: "exact-soa4-query4-image5-scene1";
  readonly releaseId: string;
  readonly scene: string;
  readonly locatorPages: Readonly<
    Record<string, { readonly uri: string; readonly id: string; readonly bytes: number }>
  >;
  readonly blobCount: number;
  readonly qualityEvaluated: boolean;
  readonly startup?: { readonly uri: string; readonly id: string; readonly bytes: number };
}
export interface AssetReleaseOptions {
  /** Authenticated locator working set, independent of payload/IO credit. */
  readonly locatorCacheBytes?: number;
  /** Concurrent authenticated range reads. Transport lanes are independent of
   * decode workers and remain bounded by the encoded byte budget. */
  readonly rangeConcurrency?: number;
}

/** CPU range/source owner, no GPU ownership. Bounded locator cache and
 * configured in-flight metadata/blob reads. Closing cancels every waiter/IO. */
export class AssetRelease {
  readonly #abort = new AbortController();
  readonly #pages = new Map<string, ReleaseLocatorPage>();
  readonly #pending = new Map<string, Promise<ReleaseLocatorPage>>();
  #metadataBytes = 0;
  readonly #locatorCacheBytes: number;
  #locatorReads = 0;
  #locatorHits = 0;
  #locatorEvictions = 0;
  readonly #rangeConcurrency: number;
  readonly #ioCredit: CookedAssetCredit;
  readonly #locatorCredit: CookedAssetCredit;
  #scheduler?: AssetRangeScheduler;
  readonly #startupLocations = new Map<string, ReleaseBlobLocation>();
  readonly #startupBytes = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly #resolvedUriCache = new Map<string, string>();
  #startupIndexPrefetch: Promise<Uint8Array<ArrayBuffer>> | null = null;
  #startupRetainedBytes = 0;
  #startupPrefetching = false;
  #startupInstalling = false;
  #reads = 0;
  #fetchedBytes = 0;
  private constructor(
    readonly url: string,
    readonly root: ReleaseRoot,
    readonly observeAccess?: AssetAccessObserver,
    options: AssetReleaseOptions = {}
  ) {
    this.#locatorCacheBytes = options.locatorCacheBytes ?? 8 * 1024 ** 2;
    const rangeConcurrency = options.rangeConcurrency ?? 4;
    if (!Number.isSafeInteger(this.#locatorCacheBytes) || this.#locatorCacheBytes < 512 * 1024) {
      throw new RangeError("Release locator cache must be a finite byte count of at least 512 KiB");
    }
    if (
      !Number.isSafeInteger(rangeConcurrency) ||
      rangeConcurrency < 1 ||
      rangeConcurrency > 64
    ) {
      throw new RangeError("Release range concurrency must be in 1..64");
    }
    this.#rangeConcurrency = rangeConcurrency;
    this.#ioCredit = new CookedAssetCredit({ total: rangeConcurrency, encoded: RELEASE_ENCODED_BYTES, ready: 0 });
    this.#locatorCredit = new CookedAssetCredit({
      total: RELEASE_LOCATOR_CONCURRENCY,
      encoded: RELEASE_ENCODED_BYTES,
      ready: 0
    });
  }

  static async open(
    url: string,
    signal?: AbortSignal,
    observeAccess?: AssetAccessObserver,
    options?: AssetReleaseOptions
  ): Promise<AssetRelease> {
    const target = new URL(url, globalThis.location?.href).href;
    const response = await fetch(target, { signal });
    const bytes = await boundedResponse(response, 128 * 1024);
    const root = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as ReleaseRoot;
    if (
      root.schema !== "eengine-asset-release-v2" ||
      root.profile !== "exact-soa4-query4-image5-scene1" ||
      !Number.isInteger(root.blobCount) ||
      root.blobCount < 1 ||
      root.blobCount > 1_000_000 ||
      typeof root.qualityEvaluated !== "boolean" ||
      Object.keys(root.locatorPages).length > 256
    )
      throw new Error("Unsupported release root/profile/capacity");
    const { releaseId, ...content } = root;
    checkedImageHash(releaseId);
    checkedImageHash(root.scene);
    if ((await imageTextureHash(productBytes(content))) !== releaseId)
      throw new Error("Release root content hash mismatch");
    for (const [prefix, page] of Object.entries(root.locatorPages)) {
      checkedImageHash(page.id);
      if (
        !/^[0-9a-f]{2}$/.test(prefix) ||
        !Number.isSafeInteger(page.bytes) ||
        page.bytes < 1 ||
        page.bytes > 512 * 1024
      )
        throw new Error("Invalid locator page extent");
      relativeUri(page.uri);
    }
    const release = new AssetRelease(target, root, observeAccess, options);
    if (signal) {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => release.close(signal.reason), { once: true });
    }
    return release;
  }

  async #io<T>(
    work: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    bytes = 512 * 1024,
    credit: CookedAssetCredit = this.#ioCredit
  ): Promise<T> {
    const bounded = AbortSignal.any([
      this.#abort.signal,
      AbortSignal.timeout(30000),
      ...(signal ? [signal] : [])
    ]);
    const release = await credit.acquire({ total: 1, encoded: bytes, ready: 0 }, 1, bounded);
    try {
      bounded.throwIfAborted();
      return await work(bounded);
    } finally {
      release();
    }
  }

  #locatorPage(prefix: string): ReleaseLocatorPage | Promise<ReleaseLocatorPage> {
    const page = this.#pages.get(prefix);
    if (page) {
      this.#locatorHits++;
      this.#pages.delete(prefix);
      this.#pages.set(prefix, page);
      return page;
    }
    const inFlight = this.#pending.get(prefix);
    if (inFlight) {
      return inFlight;
    }
    const entry = this.root.locatorPages[prefix];
    if (!entry) {
      throw new Error("Missing release blob prefix");
    }
    const pending = this.#io(
      async (bounded) => {
        const response = await fetch(new URL(relativeUri(entry.uri), this.url), { signal: bounded });
        const bytes = await boundedResponse(response, entry.bytes, entry.bytes);
        this.#reads++;
        this.#fetchedBytes += bytes.length;
        if ((await imageTextureHash(bytes)) !== entry.id) {
          throw new Error("Release locator page hash mismatch");
        }
        bounded.throwIfAborted();
        const records = new ReleaseLocatorPage(bytes, prefix);
        this.#locatorReads++;
        while (this.#pages.size && this.#metadataBytes + records.retainedBytes > this.#locatorCacheBytes) {
          const key = this.#pages.keys().next().value!;
          this.#metadataBytes -= this.#pages.get(key)!.retainedBytes;
          this.#pages.delete(key);
          this.#locatorEvictions++;
        }
        this.#metadataBytes += records.retainedBytes;
        this.#pages.set(prefix, records);
        return records;
      },
      undefined,
      entry.bytes,
      this.#locatorCredit
    ).finally(() => this.#pending.delete(prefix));
    this.#pending.set(prefix, pending);
    return pending;
  }

  #resolveRelativeUri(uri: string): string {
    let resolved = this.#resolvedUriCache.get(uri);
    if (resolved === undefined) {
      resolved = new URL(relativeUri(uri), this.url).href;
      this.#resolvedUriCache.set(uri, resolved);
    }
    return resolved;
  }

  #resolveLocator(page: ReleaseLocatorPage, id: string): ReleaseBlobLocation {
    const location = page.get(id);
    if (!location) {
      throw new Error("Release dependency blob is missing");
    }
    let uri = this.#resolvedUriCache.get(location.uri);
    if (uri === undefined) {
      uri = new URL(location.uri, this.url).href;
      this.#resolvedUriCache.set(location.uri, uri);
    }
    return Object.freeze({ ...location, uri });
  }

  /**
   * Synchronous blob placement when its locator page is already cached, or a
   * startup location. Never fetches; undefined means not known yet.
   */
  peekLocation(id: string): ReleaseBlobLocation | undefined {
    const startup = this.#startupLocations.get(id);
    if (startup) {
      return startup;
    }
    const location = this.#pages.get(id.slice(0, 2))?.get(id);
    if (!location) return undefined;
    let uri = this.#resolvedUriCache.get(location.uri);
    if (uri === undefined) {
      uri = new URL(location.uri, this.url).href;
      this.#resolvedUriCache.set(location.uri, uri);
    }
    return Object.freeze({ ...location, uri });
  }

  async location(id: string, signal?: AbortSignal): Promise<ReleaseBlobLocation> {
    checkedImageHash(id);
    this.#abort.signal.throwIfAborted();
    signal?.throwIfAborted();
    const startup = this.#startupLocations.get(id);
    if (startup) {
      return startup;
    }
    const page = this.#locatorPage(id.slice(0, 2));
    const resolved = page instanceof ReleaseLocatorPage
      ? page
      : await waitFor(page, signal ? AbortSignal.any([this.#abort.signal, signal]) : this.#abort.signal);
    signal?.throwIfAborted();
    this.#abort.signal.throwIfAborted();
    return this.#resolveLocator(resolved, id);
  }

  async locations(ids: readonly string[], signal?: AbortSignal): Promise<Map<string, ReleaseBlobLocation>> {
    this.#abort.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (ids.every((id) => this.#startupLocations.has(id))) {
      return new Map(ids.map((id) => [id, this.#startupLocations.get(id)!]));
    }
    const result = new Map<string, ReleaseBlobLocation>();
    const byPrefix = new Map<string, string[]>();
    const seen = new Set<string>();
    for (const id of ids) {
      checkedImageHash(id);
      const startup = this.#startupLocations.get(id);
      if (startup) {
        result.set(id, startup);
        continue;
      }
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      const prefix = id.slice(0, 2);
      let group = byPrefix.get(prefix);
      if (!group) {
        group = [];
        byPrefix.set(prefix, group);
      }
      group.push(id);
    }
    const combined = signal ? AbortSignal.any([this.#abort.signal, signal]) : this.#abort.signal;
    await Promise.all(
      [...byPrefix].map(async ([prefix, group]) => {
        const page = this.#locatorPage(prefix);
        const resolved = page instanceof ReleaseLocatorPage
          ? page
          : await waitFor(page, combined);
        combined.throwIfAborted();
        for (const id of group) {
          result.set(id, this.#resolveLocator(resolved, id));
        }
      })
    );
    return result;
  }

  async read(
    id: string,
    maxBytes = 8 * 1024 ** 2,
    signal?: AbortSignal,
    context?: AccessContext
  ): Promise<Uint8Array<ArrayBuffer>> {
    this.#abort.signal.throwIfAborted();
    signal?.throwIfAborted();
    const cached = this.#startupBytes.get(id);
    if (cached) {
      if (cached.byteLength > maxBytes) throw new RangeError("Product exceeds consumer read budget");
      this.#startupBytes.delete(id);
      this.#startupRetainedBytes -= cached.byteLength;
      return cached;
    }
    const location = await this.location(id, signal);
    if (location.bytes > maxBytes) throw new RangeError("Product exceeds consumer read budget");
    return this.#io(
      async (bounded) => {
        const startedMs = this.observeAccess ? performance.now() : 0;
        const bytes = new Uint8Array(
          await this.readRange(location.uri, BigInt(location.offset), location.bytes, bounded, 1)
        );
        this.#reads++;
        this.#fetchedBytes += bytes.length;
        if ((await imageTextureHash(bytes)) !== id) throw new Error("Release blob hash mismatch");
        this.observeAccess?.({
          ...context,
          ids: [id],
          kind: location.kind,
          priority: location.priority ?? 1,
          cacheHit: false,
          bytes: bytes.length,
          usefulBytes: bytes.length,
          ranges: 1,
          startedMs,
          completedMs: performance.now()
        });
        return bytes;
      },
      signal,
      location.bytes
    );
  }
  async json<T>(id: string, maxBytes?: number, signal?: AbortSignal, context?: AccessContext): Promise<T> {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(await this.read(id, maxBytes, signal, context))
    ) as T;
  }
  /** Cold activation only. Bounded gaps share the existing Image delivery planner;
   * every requested blob is independently authenticated. No payload cache. */
  async readMany(
    ids: readonly string[],
    signal?: AbortSignal,
    context?: AccessContext
  ): Promise<ReadonlyMap<string, Uint8Array<ArrayBuffer>>> {
    this.#abort.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (ids.length > 64) {
      throw new RangeError("Release read batch exceeds 64 blobs");
    }
    const result = new Map<string, Uint8Array<ArrayBuffer>>();
    const missing: string[] = [];
    let totalBytes = 0;
    for (const id of new Set(ids)) {
      const cached = this.#startupBytes.get(id);
      if (cached) {
        result.set(id, cached);
        totalBytes += cached.byteLength;
      } else missing.push(id);
    }
    const byId = await this.locations(missing, signal);
    const locations = missing.map((id) => byId.get(id)!);
    for (const location of locations) {
      totalBytes += location.bytes;
      if (totalBytes > 8 * 1024 ** 2) {
        throw new RangeError("Release read batch exceeds 8MiB");
      }
    }
    if (totalBytes > 8 * 1024 ** 2) {
      throw new RangeError("Release read batch exceeds 8MiB");
    }
    for (const [id, cached] of result) {
      if (this.#startupBytes.get(id) === cached) {
        this.#startupBytes.delete(id);
        this.#startupRetainedBytes -= cached.byteLength;
      }
    }
    locations.sort(
      (a, b) =>
        a.uri.localeCompare(b.uri) ||
        (BigInt(a.offset) < BigInt(b.offset) ? -1 : BigInt(a.offset) > BigInt(b.offset) ? 1 : 0)
    );
    const startedMs = this.observeAccess ? performance.now() : 0;
    const ranges = imageRanges(
      locations.map((location, id) => ({
        ...location,
        id,
        priority: location.priority ?? 1
      })),
      { maxBytes: 8 * 1024 ** 2, maxGapBytes: 4096, maxOverfetchRatio: 0.125 }
    );
    const fetchedBytes = ranges.reduce((sum, range) => sum + range.fetchedBytes, 0);
    if (fetchedBytes > 9 * 1024 ** 2) throw new RangeError("Release overfetch exceeds batch capacity");
    const abort = new AbortController();
    const combined = AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]);
    // Bounded IO credits schedule the frontier: <=8MiB useful and <=9MiB fetched,
    // including gaps. Every borrowed view stays within its authenticated blob.
    const reads = await Promise.allSettled(
      ranges.map(async (range) => {
        const bytes = range.fetchedBytes;
        try {
          return await this.#io(
            async (bounded) => {
              const payload = new Uint8Array(
                await this.readRange(range.uri, BigInt(range.start), bytes, bounded, 1)
              );
              this.#reads++;
              this.#fetchedBytes += payload.length;
              for (const index of range.items) {
                const location = locations[index]!;
                const offset = Number(BigInt(location.offset) - BigInt(range.start));
                const view = payload.subarray(offset, offset + location.bytes);
                if ((await imageTextureHash(view)) !== location.id) {
                  throw new Error("Release batch blob hash mismatch");
                }
                bounded.throwIfAborted();
              }
              return payload;
            },
            combined,
            bytes
          );
        } catch (error) {
          abort.abort(error);
          throw error;
        }
      })
    );
    for (const read of reads) {
      if (read.status === "rejected") {
        throw abort.signal.reason;
      }
    }
    for (let index = 0; index < ranges.length; index++) {
      const range = ranges[index]!;
      const read = reads[index]!;
      if (read.status !== "fulfilled") {
        throw new Error("Authenticated release range is unavailable");
      }
      for (const item of range.items) {
        const location = locations[item]!;
        const offset = Number(BigInt(location.offset) - BigInt(range.start));
        result.set(location.id, read.value.subarray(offset, offset + location.bytes));
      }
    }
    this.#abort.signal.throwIfAborted();
    signal?.throwIfAborted();
    // Keep the logical request batch, not just today's coalesced spans. Repack
    // can then compare the same demand against a different physical layout.
    if (locations.length)
      this.observeAccess?.({
        ...context,
        ids: locations.map((location) => location.id),
        kind: locations[0]!.kind,
        priority: Math.min(...locations.map((location) => location.priority ?? 1)),
        cacheHit: false,
        bytes: fetchedBytes,
        usefulBytes: totalBytes,
        ranges: ranges.length,
        startedMs,
        completedMs: performance.now()
      });
    return result;
  }
  evidence() {
    const io = this.#ioCredit.evidence();
    const locatorIo = this.#locatorCredit.evidence();
    return {
      reads: this.#reads,
      fetchedBytes: this.#fetchedBytes,
      locatorRetainedBytes: this.#metadataBytes,
      locatorCacheBytes: this.#locatorCacheBytes,
      locatorReads: this.#locatorReads,
      locatorHits: this.#locatorHits,
      locatorEvictions: this.#locatorEvictions,
      inFlight: io.used.total + locatorIo.used.total,
      payloadInFlight: io.used.total,
      locatorInFlight: locatorIo.used.total,
      inFlightEncodedBytes: io.used.encoded + locatorIo.used.encoded,
      peakEncodedBytes: Math.max(io.peak.encoded, locatorIo.peak.encoded),
      waiting: io.waiting + locatorIo.waiting,
      startupRetainedBytes: this.#startupRetainedBytes,
      rangeScheduling: this.#scheduler?.evidence() ?? null
    };
  }
  close(reason = new Error("Asset release source closed")): void {
    this.#abort.abort(reason);
    this.#scheduler?.close();
    this.#startupIndexPrefetch = null;
    this.#startupBytes.clear();
    this.#startupLocations.clear();
    this.#startupRetainedBytes = 0;
    this.#pages.clear();
    this.#metadataBytes = 0;
  }

  readonly readRange: AssetRangeRead = (url, offset, bytes, signal, priority) =>
    this.#scheduler
      ? this.#scheduler.read(url, offset, bytes, signal, priority)
      : new HttpRangeReadablePackV6(url).read(offset, bytes, signal, rangeFetchPriority(priority));

  /** Speculatively begins fetching the immutable startup index so it overlaps with GPU init. */
  prefetchStartupIndex(): void {
    if (this.#abort.signal.aborted || this.#startupIndexPrefetch !== null) return;
    const entry = this.root.startup;
    if (!entry || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > 8 * 1024 ** 2) {
      return;
    }
    try {
      checkedImageHash(entry.id);
      const url = new URL(relativeUri(entry.uri), this.url);
      const pending = (async (): Promise<Uint8Array<ArrayBuffer>> => {
        const response = await fetch(url, { signal: this.#abort.signal });
        return new Uint8Array(await boundedResponse(response, entry.bytes, entry.bytes));
      })();
      this.#startupIndexPrefetch = pending;
      void pending.catch(() => {
        if (this.#startupIndexPrefetch === pending) {
          this.#startupIndexPrefetch = null;
        }
      });
    } catch {
      // Let explicit startupIndexBytes() surface any malformed manifest entry.
    }
  }

  async startupIndexBytes(signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const entry = this.root.startup;
    if (!entry || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > 8 * 1024 ** 2) {
      throw new Error("Release has no bounded startup index; repack with --startup-index");
    }
    checkedImageHash(entry.id);
    if (this.#startupIndexPrefetch !== null) {
      const prefetched = this.#startupIndexPrefetch;
      this.#startupIndexPrefetch = null;
      return signal ? waitFor(prefetched, signal) : prefetched;
    }
    const response = await fetch(new URL(relativeUri(entry.uri), this.url), {
      signal: AbortSignal.any([this.#abort.signal, ...(signal ? [signal] : [])])
    });
    return new Uint8Array(await boundedResponse(response, entry.bytes, entry.bytes));
  }

  async installStartupLocations(locations: readonly ReleaseBlobLocation[]): Promise<void> {
    this.#abort.signal.throwIfAborted();
    if (this.#scheduler || this.#startupInstalling || locations.length > 65536)
      throw new Error("Startup transport already installed or oversized");
    this.#startupInstalling = true;
    try {
      const installed = new Map<string, ReleaseBlobLocation>();
      let sliceAt = performance.now();
      for (const location of locations) {
        if (performance.now() - sliceAt >= 8) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          this.#abort.signal.throwIfAborted();
          sliceAt = performance.now();
        }
        checkedImageHash(location.id);
        const offset = BigInt(location.offset),
          size = BigInt(location.objectBytes);
        if (
          !Number.isSafeInteger(location.bytes) ||
          location.bytes < 1 ||
          location.bytes > 64 * 1024 ** 2 ||
          offset < 0n ||
          offset + BigInt(location.bytes) > size ||
          installed.has(location.id)
        ) {
          throw new Error("Invalid startup locator extent/identity");
        }
        installed.set(
          location.id,
          Object.freeze({ ...location, uri: this.#resolveRelativeUri(location.uri) })
        );
      }
      for (const [id, location] of installed) this.#startupLocations.set(id, location);
      this.#scheduler = new AssetRangeScheduler({
        maxConcurrentRanges: Math.max(24, this.#rangeConcurrency)
      });
    } finally {
      this.#startupInstalling = false;
    }
  }

  prioritizeStartup(ids: readonly string[]): void {
    this.#scheduler?.setDemand(
      ids.flatMap((id) => {
        const location = this.#startupLocations.get(id);
        return location ? [location] : [];
      })
    );
  }

  async prefetchStartup(ids: readonly string[], signal?: AbortSignal): Promise<void> {
    this.#abort.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (this.#startupPrefetching) {
      throw new Error("Startup metadata prefetch already active");
    }
    this.#startupPrefetching = true;
    try {
      const selected = [...new Set(ids)].filter((id) => !this.#startupBytes.has(id));
      const combined = AbortSignal.any([this.#abort.signal, ...(signal ? [signal] : [])]);
      const locations: ReleaseBlobLocation[] = [];
      let charge = this.#startupRetainedBytes;
      for (const id of selected) {
        const location = this.#startupLocations.get(id);
        if (!location || location.bytes > 8 * 1024 ** 2) continue;
        if (charge + location.bytes > 16 * 1024 ** 2) continue;
        charge += location.bytes;
        locations.push(location);
      }
      locations.sort(
        (left, right) =>
          left.uri.localeCompare(right.uri) ||
          (BigInt(left.offset) < BigInt(right.offset)
            ? -1
            : BigInt(left.offset) > BigInt(right.offset)
              ? 1
              : 0)
      );
      let sliceAt = performance.now();
      for (let first = 0; first < locations.length;) {
        const batch: string[] = [];
        let bytes = 0;
        while (first < locations.length && batch.length < 64) {
          const location = locations[first]!;
          if (bytes + location.bytes > 8 * 1024 ** 2) break;
          batch.push(location.id);
          bytes += location.bytes;
          first++;
        }
        const products = await this.readMany(batch, combined);
        combined.throwIfAborted();
        for (const [id, view] of products) {
          const bytes = new Uint8Array(view);
          this.#startupBytes.set(id, bytes);
          this.#startupRetainedBytes += bytes.byteLength;
        }
        if (performance.now() - sliceAt >= 8) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          sliceAt = performance.now();
        }
      }
    } finally {
      this.#startupPrefetching = false;
    }
  }
}

function waitFor<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
}

function relativeUri(uri: string): string {
  if (
    typeof uri !== "string" ||
    !uri ||
    uri.length > 2048 ||
    /[\\?#\u0000-\u001f]|^[a-z][a-z\d+.-]*:|^\//i.test(uri) ||
    uri.split("/").some((segment) => segment === ".." || decodeURIComponent(segment) === "..")
  )
    throw new Error("Release locator must remain a relative immutable object");
  return uri;
}
async function boundedResponse(response: Response, limit: number, exact?: number): Promise<Uint8Array> {
  if (
    response.status !== 200 ||
    (response.headers.get("content-encoding") ?? "identity") !== "identity" ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error("Release metadata status/encoding mismatch");
  }
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > limit) throw new RangeError("Release metadata exceeds capacity");
      chunks.push(part.value);
    }
    if (exact !== undefined && size !== exact) throw new Error("Release metadata length mismatch");
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }
    return output;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
