const FREE = 0;
const RESERVED = 1;
const LIVE = 2;
const RETIRING = 3;
const EXHAUSTED = 4;

export interface InstanceSlotReservation {
  readonly slots: Uint32Array;
  readonly generations: Uint32Array;
  commit(): void;
  abort(): void;
}

/** Physical slots only, independent of Scene/source identity and active order.
 * Reuse requires successful completion of every borrowing consumer. Failed
 * submitted work poisons the device table; it is not a pre-submit rollback. */
export class InstanceSlotTable {
  #capacity = 1;
  #highWater = 1;
  #freeHead = 0;
  #freeCount = 0;
  #active = 0;
  #reserved = 0;
  #retiring = 0;
  #state = new Uint8Array(1);
  #generation = new Uint32Array(1);
  #next = new Uint32Array(1);
  #previous = new Uint32Array(1);
  #poisoned = false;
  #destroyed = false;

  constructor(readonly maximum: number) {
    if (!Number.isSafeInteger(maximum) || maximum < 2 || maximum > 0xffffffff) {
      throw new RangeError("Physical instance capacity must include the reserved zero slot");
    }
  }

  reserve(count: number): InstanceSlotReservation {
    this.assertAvailable();
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError("Physical instance reservation count must be nonnegative");
    }
    const additional = Math.max(0, count - this.#freeCount);
    if (this.#highWater + additional > this.maximum) {
      throw new RangeError("Physical instance capacity is occupied or still fenced");
    }
    const slots = new Uint32Array(count);
    const generations = new Uint32Array(count);
    this.grow(this.#highWater + additional);
    for (let i = 0; i < count; i++) {
      const slot = this.#freeHead || this.#highWater++;
      if (this.#freeHead) {
        this.unlink(slot);
      }
      this.#state[slot] = RESERVED;
      this.#generation[slot] = this.#generation[slot]! + 1;
      slots[i] = slot;
      generations[i] = this.#generation[slot]!;
    }
    this.#reserved += count;
    let state: "reserved" | "live" | "aborted" = "reserved";
    return {
      slots,
      generations,
      commit: () => {
        this.assertAvailable();
        if (state !== "reserved") {
          throw new Error("Instance slot reservation already settled");
        }
        state = "live";
        for (const slot of slots) {
          this.#state[slot] = LIVE;
        }
        this.#reserved -= count;
        this.#active += count;
      },
      abort: () => {
        if (state !== "reserved") {
          return;
        }
        state = "aborted";
        if (!this.#destroyed) {
          this.#reserved -= count;
          for (const slot of slots) {
            this.makeFree(slot);
          }
          this.trim();
        }
      }
    };
  }

  /** Withdraw immediately, quarantine until the caller's complete fence set.
   * Failure retains quarantine and rejects; no slot silently returns to free. */
  retire(slots: Uint32Array, generations: Uint32Array, completion: Promise<unknown>): Promise<void> {
    this.assertAvailable();
    if (slots.length !== generations.length) {
      throw new RangeError("Instance retirement requires the full slot generation domain");
    }
    const unique = new Set<number>();
    for (let i = 0; i < slots.length; i++) {
      this.assertLive(slots[i]!, generations[i]!);
      if (unique.has(slots[i]!)) {
        throw new RangeError("Instance retirement contains duplicate slots");
      }
      unique.add(slots[i]!);
    }
    const owned = slots.slice();
    for (const slot of owned) {
      this.#state[slot] = RETIRING;
    }
    this.#active -= owned.length;
    this.#retiring += owned.length;
    const retired = completion.then(
      () => {
        if (this.#destroyed) {
          return;
        }
        this.#retiring -= owned.length;
        for (const slot of owned) {
          this.makeFree(slot);
        }
        this.trim();
      },
      (error) => {
        if (!this.#destroyed) {
          this.#poisoned = true;
        }
        throw error;
      }
    );
    // The returned promise remains rejecting for its lifecycle owner.
    void retired.catch(() => undefined);
    return retired;
  }

  assertLive(slot: number, generation: number): void {
    this.assertAvailable();
    if (
      !Number.isInteger(slot) ||
      slot <= 0 ||
      slot >= this.#highWater ||
      this.#state[slot] !== LIVE ||
      this.#generation[slot] !== generation
    ) {
      throw new Error("Physical instance slot is stale or not published");
    }
  }

  evidence() {
    return {
      capacity: this.#capacity,
      highWater: this.#highWater,
      active: this.#active,
      reserved: this.#reserved,
      retiring: this.#retiring,
      free: this.#freeCount,
      poisoned: this.#poisoned,
      cpuBytes:
        this.#state.byteLength +
        this.#generation.byteLength +
        this.#next.byteLength +
        this.#previous.byteLength
    };
  }

  destroy(): void {
    this.#destroyed = true;
    this.#capacity = 0;
    this.#highWater = 1;
    this.#active = 0;
    this.#reserved = 0;
    this.#retiring = 0;
    this.#freeCount = 0;
    this.#freeHead = 0;
    this.#state = new Uint8Array(0);
    this.#generation = new Uint32Array(0);
    this.#next = new Uint32Array(0);
    this.#previous = new Uint32Array(0);
  }

  private assertAvailable(): void {
    if (this.#destroyed || this.#poisoned) {
      throw new Error("Physical instance table requires a live, unpoisoned device epoch");
    }
  }
  private unlink(slot: number): void {
    const previous = this.#previous[slot]!;
    const next = this.#next[slot]!;
    if (previous) {
      this.#next[previous] = next;
    } else {
      this.#freeHead = next;
    }
    if (next) {
      this.#previous[next] = previous;
    }
    this.#previous[slot] = 0;
    this.#next[slot] = 0;
    this.#freeCount--;
  }
  private makeFree(slot: number): void {
    if (this.#generation[slot] === 0xffffffff) {
      this.#state[slot] = EXHAUSTED;
      return;
    }
    this.#state[slot] = FREE;
    this.#previous[slot] = 0;
    this.#next[slot] = this.#freeHead;
    if (this.#freeHead) {
      this.#previous[this.#freeHead] = slot;
    }
    this.#freeHead = slot;
    this.#freeCount++;
  }
  private trim(): void {
    while (this.#highWater > 1 && this.#state[this.#highWater - 1] === FREE) {
      this.unlink(--this.#highWater);
    }
  }
  private grow(required: number): void {
    if (required <= this.#capacity) {
      return;
    }
    const capacity = Math.min(this.maximum, Math.max(required, this.#capacity * 2, 16));
    const state = new Uint8Array(capacity);
    const generation = new Uint32Array(capacity);
    const next = new Uint32Array(capacity);
    const previous = new Uint32Array(capacity);
    state.set(this.#state);
    generation.set(this.#generation);
    next.set(this.#next);
    previous.set(this.#previous);
    this.#capacity = capacity;
    this.#state = state;
    this.#generation = generation;
    this.#next = next;
    this.#previous = previous;
  }
}
