import type { CommandSubmissionObserver } from "../../framegraph/GPUCommandContext.js";

interface GiProbeCommand {
  readonly closed: boolean;
  observeSubmission(observer: CommandSubmissionObserver): void;
}

interface ProbeSlot<Product> {
  readonly product: Product;
  readers: number;
  writer: boolean;
}

export interface GiProbeSnapshot<Product> {
  readonly product: Product;
  readonly generation: number;
  readonly epoch: number;
}

export class GiProbePublication<Product> {
  private readonly slots: readonly ProbeSlot<Product>[];
  private committed: (GiProbeSnapshot<Product> & { slot: ProbeSlot<Product>; serial: number }) | null = null;
  private frozen: typeof this.committed = null;
  private serial = -1;
  private epoch = -1;
  /** Epoch that continues the previous one; -1 when none. */
  private inherited = -1;
  private offered = false;
  private pending = false;
  private generation = 0;
  private retired = false;
  private destroyed = false;
  private poisoned = false;

  constructor(products: readonly Product[], private readonly release: (product: Product) => void) {
    if (products.length < 2 || new Set(products).size !== products.length) {
      throw new RangeError("GI probe publication requires distinct physical slots");
    }
    this.slots = products.map((product) => ({ product, readers: 0, writer: false }));
  }

  private select(serial: number, epoch: number, command: GiProbeCommand): boolean {
    if (this.retired || this.destroyed || this.poisoned) {
      return false;
    }
    if (command.closed || !Number.isSafeInteger(serial) || !Number.isSafeInteger(epoch) ||
      serial < 0 || epoch < 0 || epoch < this.epoch || serial < this.serial || (serial === this.serial && epoch !== this.epoch)) {
      throw new Error("GI probe consumers require a single current serial and epoch");
    }
    if (serial !== this.serial) {
      this.serial = serial;
      this.epoch = epoch;
      this.offered = false;
      const committed = this.committed !== null && this.committed.serial < serial ? this.committed : null;
      // An inheriting epoch keeps lending the previous epoch's snapshot (self-consistent: it
      // carries its own lattice) until its own first snapshot commits.
      const handoff = committed !== null && committed.epoch < epoch && epoch === this.inherited;
      this.frozen = committed !== null && (committed.epoch === epoch || handoff) ? committed : null;
    }
    return true;
  }

  /**
   * Declare that `epoch` continues the previous one (same lighting and environment, recentred
   * lattice only): until `epoch` publishes, readers keep the latest earlier snapshot.
   */
  inherit(epoch: number): void {
    if (!Number.isSafeInteger(epoch) || epoch < this.epoch) {
      throw new Error("GI probe inheritance must name the current or a later epoch");
    }
    this.inherited = epoch;
  }

  read(serial: number, epoch: number, command: GiProbeCommand): GiProbeSnapshot<Product> | null {
    if (!this.select(serial, epoch, command)) {
      return null;
    }
    return this.lend(this.frozen, command);
  }

  /**
   * Latest committed snapshot of this or an earlier epoch. Only for consumers that read the
   * snapshot's own settings (lattice, epoch): the World's cross-generation seed and a View on
   * the first serial of a new epoch, before that epoch has published.
   */
  readLatest(serial: number, epoch: number, command: GiProbeCommand): GiProbeSnapshot<Product> | null {
    if (!this.select(serial, epoch, command)) {
      return null;
    }
    const committed = this.committed !== null && this.committed.serial < serial ? this.committed : null;
    return this.lend(this.frozen ?? committed, command);
  }

  private lend(snapshot: typeof this.committed, command: GiProbeCommand): GiProbeSnapshot<Product> | null {
    if (snapshot === null) {
      return null;
    }
    const { slot, product, generation, epoch } = snapshot;
    slot.readers++;
    const releaseRead = () => {
      slot.readers--;
      this.collect();
    };
    command.observeSubmission({
      submitted: (fence) => {
        void fence.then(releaseRead, () => { this.poisoned = true; });
      },
      aborted: releaseRead,
      failed: () => { this.poisoned = true; },
    });
    return { product, generation, epoch };
  }

  write(serial: number, epoch: number, command: GiProbeCommand): Product | null {
    if (!this.select(serial, epoch, command) || this.offered || this.pending) {
      return null;
    }
    const slot = this.slots.find((candidate) => candidate !== this.committed?.slot && candidate !== this.frozen?.slot &&
      candidate.readers === 0 && !candidate.writer);
    if (slot === undefined) {
      return null;
    }
    this.offered = true;
    this.pending = true;
    slot.writer = true;
    const releaseWrite = () => {
      slot.writer = false;
      this.collect();
    };
    command.observeSubmission({
      submitted: (fence) => {
        this.pending = false;
        if (!this.retired && !this.poisoned && this.epoch === epoch) {
          this.committed = { slot, product: slot.product, epoch, serial, generation: ++this.generation };
        }
        void fence.then(releaseWrite, () => { this.poisoned = true; });
      },
      aborted: () => {
        this.pending = false;
        if (this.serial === serial) {
          this.offered = false;
        }
        releaseWrite();
      },
      failed: () => { this.poisoned = true; },
    });
    return slot.product;
  }

  retire(): void {
    this.retired = true;
    this.collect();
  }

  deviceLost(): void {
    this.retired = true;
    this.destroy();
  }

  private collect(): void {
    if (this.retired && !this.poisoned && this.slots.every((slot) => slot.readers === 0 && !slot.writer)) {
      this.destroy();
    }
  }

  private destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.committed = null;
    this.frozen = null;
    for (const slot of this.slots) {
      this.release(slot.product);
    }
  }
}
