import { CookedAssetCredit } from "./codec/CookedAssetCredit.js";
import { imageRanges } from "./codec/ImageTextureDelivery.js";
import { HttpRangeReadablePackV6, rangeFetchPriority } from "./OegPackV6.js";

export type AssetRangeRead = (
  url: string,
  offset: bigint,
  bytes: number,
  signal: AbortSignal,
  priority: 0 | 1 | 2
) => Promise<ArrayBuffer>;

interface Request {
  readonly url: string;
  readonly offset: bigint;
  readonly bytes: number;
  readonly signal: AbortSignal;
  readonly priority: 0 | 1 | 2;
  /** Caller urgency before startup-demand remapping; decides the fetch priority. */
  readonly requested: 0 | 1 | 2;
  readonly resolve: (bytes: ArrayBuffer) => void;
  readonly reject: (error: unknown) => void;
}

export interface AssetRangeSchedulerOptions {
  readonly maxBytes?: number;
  readonly maxConcurrentRanges?: number;
}

export class AssetRangeScheduler {
  private readonly abort = new AbortController();
  private readonly credit: CookedAssetCredit;
  private pending: Request[] = [];
  private scheduled = false;
  private outstanding = 0;
  private logicalRequests = 0;
  private physicalRequests = 0;
  private usefulBytes = 0;
  private fetchedBytes = 0;
  private readonly demand = new Map<string, { begin: bigint; end: bigint }[]>();
  private readonly planned = new Map<string, { begin: bigint; end: bigint; key: string }[]>();
  private readonly cached = new Map<string, ArrayBuffer>();
  private cachedBytes = 0;
  private peakCachedBytes = 0;
  private cacheHits = 0;
  private plannedJoins = 0;
  private consumerReads = 0;
  private readonly plannedReads = new Map<
    string,
    { promise: Promise<ArrayBuffer>; abort: AbortController; users: number; done: boolean }
  >();

  constructor(options: AssetRangeSchedulerOptions = {}) {
    const maxBytes = options.maxBytes ?? 32 * 1024 ** 2;
    const maxConcurrentRanges = options.maxConcurrentRanges ?? 24;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 * 1024 || maxBytes > 256 * 1024 ** 2) {
      throw new RangeError("Range scheduler byte credit must be in 1 MiB..256 MiB");
    }
    if (
      !Number.isSafeInteger(maxConcurrentRanges) ||
      maxConcurrentRanges < 1 ||
      maxConcurrentRanges > 64
    ) {
      throw new RangeError("Range scheduler concurrency must be in 1..64");
    }
    this.credit = new CookedAssetCredit({ total: maxBytes, encoded: maxConcurrentRanges, ready: 0 });
  }

  setDemand(ranges: readonly { uri: string; offset: string; bytes: number }[]): void {
    this.demand.clear();
    this.planned.clear();
    this.cached.clear();
    this.cachedBytes = 0;
    for (const range of ranges) {
      let spans = this.demand.get(range.uri);
      if (!spans) {
        spans = [];
        this.demand.set(range.uri, spans);
      }
      spans.push({ begin: BigInt(range.offset), end: BigInt(range.offset) + BigInt(range.bytes) });
    }
    for (const [uri, spans] of this.demand) {
      spans.sort((left, right) => (left.begin < right.begin ? -1 : left.begin > right.begin ? 1 : 0));
      const merged: typeof spans = [];
      for (const span of spans) {
        const last = merged.at(-1);
        if (last && span.begin <= last.end) {
          last.end = span.end > last.end ? span.end : last.end;
        } else {
          merged.push(span);
        }
      }
      this.demand.set(uri, merged);
    }
    const envelopes = imageRanges(
      ranges.map((range, id) => ({ ...range, id, objectBytes: range.uri, priority: 0 })),
      { maxBytes: 1024 * 1024, maxGapBytes: 64 * 1024, maxOverfetchRatio: 0.125 }
    );
    for (const envelope of envelopes) {
      if (envelope.fetchedBytes > 1024 * 1024) continue;
      let spans = this.planned.get(envelope.uri);
      if (!spans) {
        spans = [];
        this.planned.set(envelope.uri, spans);
      }
      spans.push({
        begin: BigInt(envelope.start),
        end: BigInt(envelope.end),
        key: `${envelope.uri}/${envelope.start}/${envelope.end}`
      });
    }
  }

  private demandPriority(url: string, offset: bigint, bytes: number, priority: 0 | 1 | 2): 0 | 1 | 2 {
    if (!this.demand.size) {
      return priority;
    }
    const spans = this.demand.get(url) ?? [];
    let low = 0,
      high = spans.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (spans[middle]!.end <= offset) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return spans[low] && spans[low]!.begin < offset + BigInt(bytes) ? 0 : priority === 2 ? 2 : 1;
  }

  readonly read: AssetRangeRead = async (url, offset, bytes, signal, priority) => {
    signal.throwIfAborted();
    this.abort.signal.throwIfAborted();
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 8 * 1024 ** 2 || offset < 0n) {
      throw new RangeError("Startup range exceeds its 8MiB request budget");
    }
    this.consumerReads++;
    const spans = this.planned.get(url);
    let low = 0;
    let high = spans?.length ?? 0;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (spans![middle]!.end <= offset) low = middle + 1;
      else high = middle;
    }
    const span = spans?.[low];
    if (!span || offset < span.begin || offset + BigInt(bytes) > span.end) {
      return this.readRequested(url, offset, bytes, signal, priority);
    }
    const cached = this.cached.get(span.key);
    if (cached) {
      this.cacheHits++;
      this.cached.delete(span.key);
      this.cached.set(span.key, cached);
      const begin = Number(offset - span.begin);
      return cached.slice(begin, begin + bytes);
    }
    let pending = this.plannedReads.get(span.key);
    if (pending?.abort.signal.aborted) pending = undefined;
    if (!pending) {
      const abort = new AbortController();
      const entry = { abort, users: 0, done: false, promise: Promise.resolve(new ArrayBuffer(0)) };
      entry.promise = this.readRequested(
        url,
        span.begin,
        Number(span.end - span.begin),
        abort.signal,
        priority
      )
        .then((payload) => {
          this.abort.signal.throwIfAborted();
          if (this.planned.get(url) === spans) {
            while (this.cached.size && this.cachedBytes + payload.byteLength > 16 * 1024 ** 2) {
              const oldest = this.cached.keys().next().value!;
              this.cachedBytes -= this.cached.get(oldest)!.byteLength;
              this.cached.delete(oldest);
            }
            this.cached.set(span.key, payload);
            this.cachedBytes += payload.byteLength;
            this.peakCachedBytes = Math.max(this.peakCachedBytes, this.cachedBytes);
          }
          return payload;
        })
        .finally(() => {
          entry.done = true;
          if (this.plannedReads.get(span.key) === entry) this.plannedReads.delete(span.key);
        });
      pending = entry;
      this.plannedReads.set(span.key, entry);
    } else {
      this.plannedJoins++;
    }
    pending.users++;
    try {
      const payload = await new Promise<ArrayBuffer>((resolve, reject) => {
        const cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        void pending!.promise
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", cancel));
        if (signal.aborted) cancel();
      });
      signal.throwIfAborted();
      const begin = Number(offset - span.begin);
      return payload.slice(begin, begin + bytes);
    } finally {
      pending.users--;
      if (!pending.done && pending.users === 0) pending.abort.abort(signal.reason);
    }
  };

  private readonly readRequested: AssetRangeRead = (url, offset, bytes, signal, priority) => {
    signal.throwIfAborted();
    this.abort.signal.throwIfAborted();
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 8 * 1024 ** 2 || offset < 0n) {
      return Promise.reject(new RangeError("Startup range exceeds its 8MiB request budget"));
    }
    if (this.outstanding >= 4096) {
      return Promise.reject(new RangeError("Startup range request frontier exceeds capacity"));
    }
    return new Promise((resolve, reject) => {
      this.outstanding++;
      let settled = false;
      const finish = (error: unknown, payload?: ArrayBuffer) => {
        if (settled) {
          return;
        }
        settled = true;
        this.outstanding--;
        if (payload) {
          resolve(payload);
        } else {
          reject(error);
        }
      };
      this.pending.push({
        url,
        offset,
        bytes,
        signal,
        priority: this.demandPriority(url, offset, bytes, priority),
        requested: priority,
        resolve: (payload) => finish(undefined, payload),
        reject: (error) => finish(error)
      });
      this.logicalRequests++;
      if (!this.scheduled) {
        this.scheduled = true;
        queueMicrotask(() => this.flush());
      }
    });
  };

  private flush(): void {
    this.scheduled = false;
    const pending = this.pending.splice(0, 256);
    if (this.pending.length) {
      this.scheduled = true;
      queueMicrotask(() => this.flush());
    }
    const live: Request[] = [];
    for (const request of pending) {
      if (request.signal.aborted || this.abort.signal.aborted) {
        request.reject(request.signal.reason ?? this.abort.signal.reason);
      } else {
        live.push(request);
      }
    }
    const ranges = imageRanges(
      live.map((request, id) => ({
        id,
        uri: request.url,
        offset: String(request.offset),
        bytes: request.bytes,
        objectBytes: request.url,
        priority: request.priority
      })),
      { maxBytes: 1024 * 1024, maxGapBytes: 4096, maxOverfetchRatio: 0.125 }
    );
    ranges.sort((left, right) => left.priority - right.priority);
    for (const range of ranges) {
      let readers: Request[] = [];
      let copiedBytes = 0;
      const submit = () => {
        const batch = readers;
        void this.deliver(batch, BigInt(range.start), range.fetchedBytes).catch((error) => {
          for (const reader of batch) {
            reader.reject(error);
          }
        });
        readers = [];
        copiedBytes = 0;
      };
      for (const id of range.items) {
        const reader = live[id]!;
        if (readers.length && range.fetchedBytes + copiedBytes + reader.bytes > this.credit.limits.total) {
          submit();
        }
        readers.push(reader);
        copiedBytes += reader.bytes;
      }
      submit();
    }
  }

  private async deliver(readers: readonly Request[], offset: bigint, bytes: number): Promise<void> {
    const abort = new AbortController();
    const combined = AbortSignal.any([this.abort.signal, abort.signal, AbortSignal.timeout(30000)]);
    const check = () => {
      if (readers.every((reader) => reader.signal.aborted)) {
        abort.abort(readers[0]!.signal.reason);
      }
    };
    for (const reader of readers) {
      reader.signal.addEventListener("abort", check, { once: true });
    }
    check();
    let release: (() => void) | undefined;
    try {
      const copiedBytes = readers.reduce((sum, reader) => sum + reader.bytes, 0);
      release = await this.credit.acquire(
        { total: bytes + copiedBytes, encoded: 1, ready: 0 },
        readers[0]!.priority,
        combined
      );
      // Startup demand (remapped to 0) and urgent callers keep High; the rest is Low.
      const urgent = readers.some((reader) => reader.priority === 0 || reader.requested === 0);
      const payload = await new HttpRangeReadablePackV6(readers[0]!.url).read(
        offset,
        bytes,
        combined,
        rangeFetchPriority(urgent ? 0 : 1)
      );
      this.physicalRequests++;
      this.fetchedBytes += bytes;
      let sliceAt = performance.now();
      for (const reader of readers) {
        if (performance.now() - sliceAt >= 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          combined.throwIfAborted();
          sliceAt = performance.now();
        }
        if (reader.signal.aborted) {
          reader.reject(reader.signal.reason);
        } else {
          const begin = Number(reader.offset - offset);
          reader.resolve(payload.slice(begin, begin + reader.bytes));
          this.usefulBytes += reader.bytes;
        }
      }
    } finally {
      release?.();
      for (const reader of readers) {
        reader.signal.removeEventListener("abort", check);
      }
    }
  }

  evidence() {
    return {
      logicalRequests: this.logicalRequests,
      physicalRequests: this.physicalRequests,
      usefulBytes: this.usefulBytes,
      fetchedBytes: this.fetchedBytes,
      cachedBytes: this.cachedBytes,
      peakCachedBytes: this.peakCachedBytes,
      cacheHits: this.cacheHits,
      plannedJoins: this.plannedJoins,
      consumerReads: this.consumerReads,
      outstanding: this.outstanding,
      credit: this.credit.evidence()
    };
  }

  close(): void {
    this.abort.abort(new Error("Startup range scheduler closed"));
    this.demand.clear();
    this.planned.clear();
    this.cached.clear();
    this.cachedBytes = 0;
    for (const request of this.pending.splice(0)) {
      request.reject(this.abort.signal.reason);
    }
  }
}
