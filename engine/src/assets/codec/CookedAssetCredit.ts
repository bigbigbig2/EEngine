interface Charge {
  readonly total: number;
  readonly encoded: number;
  readonly ready: number;
}

interface Waiter {
  readonly charge: Charge;
  readonly priority: number;
  previous?: Waiter;
  next?: Waiter;
  queued: boolean;
  readonly signal: AbortSignal;
  readonly resolve: (release: (remaining?: Charge) => void) => void;
  readonly reject: (error: unknown) => void;
  readonly abort: () => void;
}

/** Shared input, scratch and returned-page admission. Ready ownership stays
 * charged until the renderer stages or discards the page. Replay textures are
 * immutable caller-owned storage after their complete import. */
export class CookedAssetCredit {
  readonly #used = { total: 0, encoded: 0, ready: 0 };
  readonly #peak = { total: 0, encoded: 0, ready: 0 };
  readonly #queues: { first?: Waiter; last?: Waiter }[] = [{}, {}, {}];
  #waiting = 0;
  /** Charges of queued waiters: admitted work ahead of any new request. */
  readonly #queued = { total: 0, encoded: 0, ready: 0 };
  readonly #listeners = new Set<() => void>();
  #notifyScheduled = false;

  /** `reclaim(bytes)` frees optional caches charged to `total`: at least `bytes` if it can. */
  constructor(readonly limits: Charge, private readonly reclaim?: (bytes: number) => void) {}

  /** Optional immutable caches only. A refused reservation cannot wait while
   * holding a completed task's result; that cache must simply be discarded. */
  tryAcquireTotal(bytes: number): (() => void) | undefined {
    // A cache may use `total` only while the oldest waiter still fits beside it;
    // a waiter short on encoded/ready bytes is not helped by refusing a cache.
    const reserve = this.#head()?.charge.total ?? 0;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || this.#used.total + bytes + reserve > this.limits.total) {
      return undefined;
    }
    this.#used.total += bytes;
    this.#peak.total = Math.max(this.#peak.total, this.#used.total);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#used.total -= bytes;
      this.#pump();
      this.#notify();
    };
  }

  /** Bytes a new request could take now without queueing behind anyone. */
  headroom(): Charge {
    return {
      total: Math.max(0, this.limits.total - this.#used.total - this.#queued.total),
      encoded: Math.max(0, this.limits.encoded - this.#used.encoded - this.#queued.encoded),
      ready: Math.max(0, this.limits.ready - this.#used.ready - this.#queued.ready),
    };
  }

  /** Called (coalesced, asynchronously) after any credit is returned. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify(): void {
    if (this.#notifyScheduled || this.#listeners.size === 0) {
      return;
    }
    this.#notifyScheduled = true;
    queueMicrotask(() => {
      this.#notifyScheduled = false;
      for (const listener of [...this.#listeners]) {
        listener();
      }
    });
  }

  acquire(charge: Charge, priority: number, signal: AbortSignal): Promise<(remaining?: Charge) => void> {
    for (const key of ["total", "encoded", "ready"] as const) {
      if (!Number.isSafeInteger(charge[key]) || charge[key] < 0 || charge[key] > this.limits[key]) {
        return Promise.reject(new RangeError(`Cooked ${key} task exceeds its credit capacity`));
      }
    }
    if (!Number.isInteger(priority) || priority < 0 || priority > 2)
      return Promise.reject(new RangeError("Cooked credit urgency must be 0..2"));
    signal.throwIfAborted();
    if (this.#used.total + charge.total > this.limits.total) {
      this.reclaim?.(this.#used.total + charge.total - this.limits.total);
    }
    return new Promise((resolve, reject) => {
      const queue = this.#queues[priority]!;
      const waiter: Waiter = {
        charge,
        priority,
        signal,
        resolve,
        reject,
        queued: true,
        previous: queue.last,
        abort: () => {
          if (waiter.queued) {
            this.#unlink(waiter);
            signal.removeEventListener("abort", waiter.abort);
            reject(signal.reason);
            this.#pump();
          }
        }
      };
      signal.addEventListener("abort", waiter.abort, { once: true });
      if (queue.last) queue.last.next = waiter;
      else queue.first = waiter;
      queue.last = waiter;
      this.#waiting++;
      for (const key of ["total", "encoded", "ready"] as const) {
        this.#queued[key] += charge[key];
      }
      this.#pump();
    });
  }

  evidence() {
    return { used: { ...this.#used }, peak: { ...this.#peak }, waiting: this.#waiting };
  }

  /** `total` bytes the oldest waiter still lacks; 0 when it waits only on encoded/ready. */
  totalShortfall(): number {
    const head = this.#head();
    return head ? Math.max(0, this.#used.total + head.charge.total - this.limits.total) : 0;
  }

  #head(): Waiter | undefined {
    return this.#waiting > 0 ? this.#queues.find((queue) => queue.first !== undefined)?.first : undefined;
  }

  #pump(): void {
    while (this.#waiting > 0) {
      const waiter = this.#queues.find((queue) => queue.first !== undefined)!.first!;
      // Urgency precedes fairness. FIFO within one class reserves an old large
      // request's opportunity without promoting prefetch above current misses.
      if (
        this.#used.total + waiter.charge.total > this.limits.total ||
        this.#used.encoded + waiter.charge.encoded > this.limits.encoded ||
        this.#used.ready + waiter.charge.ready > this.limits.ready
      ) {
        return;
      }
      this.#unlink(waiter);
      waiter.signal.removeEventListener("abort", waiter.abort);
      for (const key of ["total", "encoded", "ready"] as const) {
        this.#used[key] += waiter.charge[key];
        this.#peak[key] = Math.max(this.#peak[key], this.#used[key]);
      }
      let held = waiter.charge;
      waiter.resolve((remaining = { total: 0, encoded: 0, ready: 0 }) => {
        for (const key of ["total", "encoded", "ready"] as const) {
          if (!Number.isSafeInteger(remaining[key]) || remaining[key] < 0 || remaining[key] > held[key]) {
            throw new RangeError("Cooked credit can only shrink after admission");
          }
        }
        for (const key of ["total", "encoded", "ready"] as const) {
          this.#used[key] -= held[key] - remaining[key];
        }
        held = remaining;
        this.#pump();
        this.#notify();
      });
    }
  }
  #unlink(waiter: Waiter): void {
    const queue = this.#queues[waiter.priority]!;
    if (waiter.previous) waiter.previous.next = waiter.next;
    else queue.first = waiter.next;
    if (waiter.next) waiter.next.previous = waiter.previous;
    else queue.last = waiter.previous;
    waiter.previous = undefined;
    waiter.next = undefined;
    waiter.queued = false;
    this.#waiting--;
    for (const key of ["total", "encoded", "ready"] as const) {
      this.#queued[key] -= waiter.charge[key];
    }
  }
}
