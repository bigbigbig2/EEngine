// Off-main-thread HTTP range transport.
//
// Under refill load the UI thread is busy with frames, staging and
// publication, and a main-thread fetch waits for it twice: for the response
// to be dispatched and for every body chunk to be drained (which also keeps
// the HTTP/1.1 connection occupied). Measured on Zorah close-up refill, the
// same cached 256 KiB range took p50 10.8 / p95 146 ms from the main thread
// and p50 3.6 / p95 30 ms from a Worker. Range bytes therefore move through a
// small pool of dedicated IO Workers that fetch, validate and transfer the
// complete payload back in one message.
//
// The Worker applies exactly the response contract of HttpRangeReadablePackV6
// (206, exact Content-Range, identity encoding, exact length) and reports a
// failure by message, which the caller rethrows with its own error type.
// Optionally the Worker keeps an origin-private (OPFS) cache of exact ranges
// for URLs containing `cacheMatch`; consumers still verify content identity,
// so the cache can make a read faster but never changes what is accepted.
//
// stage() keeps the payload in the IO Worker for decode Workers connected with
// connect() (RangeIoStaging.ts); the calling thread receives only a receipt.

export type RangeIoCacheMode = "none" | "opfs";

export interface RangeIoTransportOptions {
  /** IO Workers; default 2. */
  readonly workers?: number;
  /** "opfs" keeps exact ranges in origin-private storage across sessions. */
  readonly cache?: RangeIoCacheMode;
  /** Upper bound for the whole OPFS range cache; least recently used ranges leave first. */
  readonly cacheBytes?: number;
  /** Only URLs containing this substring are cached (content-addressed paths). */
  readonly cacheMatch?: string;
  readonly createWorker?: () => Worker;
}

export interface RangeIoCacheStats {
  readonly hits: number;
  readonly hitBytes: number;
  readonly writes: number;
  readonly bytes: number;
  readonly evictions: number;
  readonly errors: number;
}

/** A range kept in an IO Worker until release(). */
export interface RangeIoStagedRead {
  /** IO Worker index, the port index a decode Worker claims through. */
  readonly io: number;
  readonly id: number;
  /** Resolves with the staged byte count; rejects as read() does. */
  readonly done: Promise<number>;
  /** Drops the staged bytes (and cancels the fetch if still running). Idempotent. */
  release(): void;
}

/** One decode Worker's ports, indexed like RangeIoStagedRead.io. */
export interface RangeIoClientLink {
  readonly ports: readonly MessagePort[];
  close(): void;
}

export interface RangeIoEvidence {
  readonly workers: number;
  readonly cache: RangeIoCacheMode;
  readonly requests: number;
  readonly bytes: number;
  readonly inFlight: number;
  /** Ranges kept in IO Workers for decode Workers (fetching or fetched). */
  readonly staged: number;
  readonly cacheStats: RangeIoCacheStats;
}

/** RequestInit fields that may cross to the Worker; anything else stays on the calling thread. */
const FORWARDED_INIT = new Set(["credentials", "mode", "cache", "referrerPolicy", "priority", "signal"]);
const EMPTY_STATS: RangeIoCacheStats = Object.freeze({
  hits: 0,
  hitBytes: 0,
  writes: 0,
  bytes: 0,
  evictions: 0,
  errors: 0
});

interface Pending {
  readonly kind: "read" | "stage";
  readonly resolve: (value: ArrayBuffer | number) => void;
  readonly reject: (error: unknown) => void;
  readonly error: (message: string) => Error;
  readonly slot: number;
  readonly cleanup: () => void;
}

interface WorkerReply {
  readonly kind?: string;
  readonly id?: number;
  readonly ok?: boolean;
  readonly buffer?: ArrayBuffer;
  readonly bytes?: number;
  readonly message?: string;
  readonly abort?: boolean;
  readonly cache?: RangeIoCacheStats;
}

export class RangeIoTransport {
  static #shared: RangeIoTransport | null | undefined;
  static #sharedOptions: RangeIoTransportOptions = {};

  /**
   * Configures the shared transport (replacing an existing one). `false`
   * keeps every range read on the calling thread.
   */
  static configure(options: RangeIoTransportOptions | false): void {
    RangeIoTransport.#shared?.destroy();
    RangeIoTransport.#shared = options === false ? null : undefined;
    if (options !== false) {
      RangeIoTransport.#sharedOptions = options;
    }
  }

  /** The shared transport in a window with Worker support, else null. */
  static shared(): RangeIoTransport | null {
    if (RangeIoTransport.#shared !== undefined) {
      return RangeIoTransport.#shared;
    }
    const usable =
      typeof Worker !== "undefined" &&
      typeof document !== "undefined" &&
      typeof location !== "undefined" &&
      (location.protocol === "http:" || location.protocol === "https:");
    RangeIoTransport.#shared = usable ? new RangeIoTransport(RangeIoTransport.#sharedOptions) : null;
    return RangeIoTransport.#shared;
  }

  /** True when `init` contains only fields the Worker can reproduce. */
  static forwardable(init: RequestInit): boolean {
    for (const key of Object.keys(init)) {
      if (!FORWARDED_INIT.has(key)) {
        return false;
      }
    }
    return true;
  }

  readonly #workers: Worker[] = [];
  readonly #load: number[] = [];
  readonly #cacheStats: RangeIoCacheStats[] = [];
  readonly #pending = new Map<number, Pending>();
  readonly #cache: RangeIoCacheMode;
  readonly #staged = new Set<number>();
  #nextId = 1;
  #nextClient = 1;
  #requests = 0;
  #bytes = 0;
  #broken: Error | null = null;
  #destroyed = false;

  constructor(options: RangeIoTransportOptions = {}) {
    const count = options.workers ?? 2;
    if (!Number.isInteger(count) || count < 1 || count > 8) {
      throw new RangeError("Range IO workers must be in 1..8");
    }
    this.#cache = options.cache ?? "none";
    if (this.#cache !== "none" && this.#cache !== "opfs") {
      throw new RangeError("Range IO cache mode is invalid");
    }
    const cacheBytes = options.cacheBytes ?? 4 * 1024 ** 3;
    if (!Number.isSafeInteger(cacheBytes) || cacheBytes < 0) {
      throw new RangeError("Range IO cache budget is invalid");
    }
    const create =
      options.createWorker ??
      (() => new Worker(new URL("./workers/range-io-worker.js", import.meta.url), { type: "module" }));
    for (let index = 0; index < count; index++) {
      const worker = create();
      worker.onmessage = (event: MessageEvent) => this.#receive(index, event.data as WorkerReply);
      worker.onerror = (event) =>
        this.#fail(new Error(`Range IO worker failed: ${event.message || "error"}`));
      worker.postMessage({
        kind: "configure",
        index,
        cache: this.#cache,
        cacheBytes: Math.floor(cacheBytes / count),
        cacheMatch: options.cacheMatch
      });
      this.#workers.push(worker);
      this.#load.push(0);
      this.#cacheStats.push(EMPTY_STATS);
    }
  }

  /**
   * Reads [start, start + bytes) of `url`. Rejects with `error(message)` when
   * the response breaks the range contract and with the signal's reason when
   * aborted, as the calling-thread path does.
   */
  read(
    url: string,
    init: RequestInit,
    start: bigint,
    bytes: number,
    signal: AbortSignal | null | undefined,
    error: (message: string) => Error
  ): Promise<ArrayBuffer> {
    if (this.#destroyed) {
      return Promise.reject(new Error("Range IO transport is destroyed"));
    }
    if (this.#broken) {
      return Promise.reject(this.#broken);
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    const absolute = new URL(url, location.href).href;
    const slot =
      this.#cache === "opfs" ? keySlot(absolute, start, bytes, this.#workers.length) : this.#leastLoaded();
    const worker = this.#workers[slot]!;
    const id = this.#nextId++;
    const forwarded: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(init)) {
      if (key !== "signal") {
        forwarded[key] = value;
      }
    }
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const onAbort = () => {
        if (!this.#settle(id)) {
          return;
        }
        worker.postMessage({ kind: "cancel", id });
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        kind: "read",
        resolve: resolve as (value: ArrayBuffer | number) => void,
        reject,
        error,
        slot,
        cleanup: () => signal?.removeEventListener("abort", onAbort)
      });
      this.#load[slot]!++;
      this.#requests++;
      worker.postMessage({
        kind: "read",
        id,
        url: absolute,
        init: forwarded,
        start: start.toString(),
        bytes
      });
    });
  }

  /**
   * Like read(), but the payload stays in the IO Worker until release(); decode
   * Workers linked with connect() claim slices of it. Ids open in increasing
   * order per IO Worker, before any batch that names them is posted.
   */
  stage(
    url: string,
    init: RequestInit,
    start: bigint,
    bytes: number,
    signal: AbortSignal | null | undefined,
    error: (message: string) => Error
  ): RangeIoStagedRead {
    if (this.#destroyed || this.#broken) {
      const failure = this.#broken ?? new Error("Range IO transport is destroyed");
      return { io: 0, id: 0, done: Promise.reject(failure), release: () => undefined };
    }
    if (signal?.aborted) {
      return { io: 0, id: 0, done: Promise.reject(signal.reason), release: () => undefined };
    }
    const absolute = new URL(url, location.href).href;
    const slot =
      this.#cache === "opfs" ? keySlot(absolute, start, bytes, this.#workers.length) : this.#leastLoaded();
    const worker = this.#workers[slot]!;
    const id = this.#nextId++;
    const forwarded: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(init)) {
      if (key !== "signal") {
        forwarded[key] = value;
      }
    }
    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      this.#staged.delete(id);
      const pending = this.#settle(id);
      worker.postMessage({ kind: "release", id });
      pending?.reject(new DOMException("Staged range released", "AbortError"));
    };
    const done = new Promise<number>((resolve, reject) => {
      const onAbort = () => {
        const pending = this.#settle(id);
        released = true;
        this.#staged.delete(id);
        worker.postMessage({ kind: "release", id });
        pending?.reject(signal!.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        kind: "stage",
        resolve: resolve as (value: ArrayBuffer | number) => void,
        reject,
        error,
        slot,
        cleanup: () => signal?.removeEventListener("abort", onAbort)
      });
    });
    this.#staged.add(id);
    this.#load[slot]!++;
    this.#requests++;
    worker.postMessage({
      kind: "stage",
      id,
      url: absolute,
      init: forwarded,
      start: start.toString(),
      bytes
    });
    return { io: slot, id, done, release };
  }

  /** MessagePorts for one decode Worker, one per IO Worker. close() when that Worker retires. */
  connect(): RangeIoClientLink {
    if (this.#destroyed) {
      throw new Error("Range IO transport is destroyed");
    }
    const client = this.#nextClient++;
    const ports = this.#workers.map((worker) => {
      const channel = new MessageChannel();
      worker.postMessage({ kind: "connect", client, port: channel.port1 }, [channel.port1]);
      return channel.port2;
    });
    let closed = false;
    return {
      ports,
      close: () => {
        if (closed) {
          return;
        }
        closed = true;
        if (!this.#destroyed) {
          for (const worker of this.#workers) {
            worker.postMessage({ kind: "disconnect", client });
          }
        }
        for (const port of ports) {
          port.close();
        }
      }
    };
  }

  evidence(): RangeIoEvidence {
    const cacheStats = this.#cacheStats.reduce(
      (sum, stats) => ({
        hits: sum.hits + stats.hits,
        hitBytes: sum.hitBytes + stats.hitBytes,
        writes: sum.writes + stats.writes,
        bytes: sum.bytes + stats.bytes,
        evictions: sum.evictions + stats.evictions,
        errors: sum.errors + stats.errors
      }),
      EMPTY_STATS
    );
    return Object.freeze({
      workers: this.#workers.length,
      cache: this.#cache,
      requests: this.#requests,
      bytes: this.#bytes,
      inFlight: this.#pending.size,
      staged: this.#staged.size,
      cacheStats: Object.freeze(cacheStats)
    });
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    this.#fail(new Error("Range IO transport is destroyed"));
    for (const worker of this.#workers) {
      worker.terminate();
    }
    if (RangeIoTransport.#shared === this) {
      RangeIoTransport.#shared = undefined;
    }
  }

  #leastLoaded(): number {
    let slot = 0;
    for (let index = 1; index < this.#load.length; index++) {
      if (this.#load[index]! < this.#load[slot]!) {
        slot = index;
      }
    }
    return slot;
  }

  #settle(id: number): Pending | undefined {
    const pending = this.#pending.get(id);
    if (!pending) {
      return undefined;
    }
    this.#pending.delete(id);
    pending.cleanup();
    this.#load[pending.slot] = Math.max(0, this.#load[pending.slot]! - 1);
    return pending;
  }

  #receive(slot: number, message: WorkerReply): void {
    if (message?.kind === "cache-stats" && message.cache) {
      this.#cacheStats[slot] = Object.freeze({ ...message.cache });
      return;
    }
    if ((message?.kind !== "read" && message?.kind !== "staged") || typeof message.id !== "number") {
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending || pending.slot !== slot || (pending.kind === "stage") !== (message.kind === "staged")) {
      return;
    }
    this.#settle(message.id);
    if (message.kind === "staged") {
      if (message.ok && typeof message.bytes === "number") {
        this.#bytes += message.bytes;
        pending.resolve(message.bytes);
      } else if (message.abort) {
        pending.reject(new DOMException(message.message ?? "Range read aborted", "AbortError"));
      } else {
        pending.reject(pending.error(message.message ?? "Range IO worker staged no payload"));
      }
    } else if (message.ok && message.buffer instanceof ArrayBuffer) {
      this.#bytes += message.buffer.byteLength;
      pending.resolve(message.buffer);
    } else if (message.abort) {
      pending.reject(new DOMException(message.message ?? "Range read aborted", "AbortError"));
    } else {
      pending.reject(pending.error(message.message ?? "Range IO worker returned no payload"));
    }
  }

  #fail(error: Error): void {
    this.#broken ??= error;
    for (const id of [...this.#pending.keys()]) {
      this.#settle(id)?.reject(error);
    }
  }
}

/** Stable Worker for one exact range, so each cache file has a single writer. */
function keySlot(url: string, start: bigint, bytes: number, count: number): number {
  const key = `${url}|${start}|${bytes}`;
  let hash = 2166136261;
  for (let index = 0; index < key.length; index++) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 16777619);
  }
  return (hash >>> 0) % count;
}
