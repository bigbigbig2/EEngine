import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";

/** Shared fenced lifetime for the GI world owners: every buffer is accounted at
 * creation, marked retired on retire(), and destroyed after the last observed
 * command fence (or immediately on device loss). No private submit or readback. */
export class GiGpuOwner {
  private readonly buffers: GPUBuffer[] = [];
  private readonly handles = new Map<GPUBuffer, ResourceHandle>();
  private readonly pending = new Set<GPUCommandContext>();
  private readonly observed = new WeakSet<GPUCommandContext>();
  private deferred: GPUBuffer[] = [];
  protected readonly releases: (() => void)[] = [];
  private fences: Promise<void> = Promise.resolve();
  private retiring = false;
  private destroyed = false;
  private poisoned = false;
  private readonly finished: Promise<void>;
  private finish!: () => void;

  constructor(
    readonly device: GPUDevice,
    protected readonly owner: string,
    protected readonly maximumBytes: number,
    protected readonly accounting?: ResourceAccounting
  ) {
    this.finished = new Promise((resolve) => {
      this.finish = resolve;
    });
    void device.lost.then(() => this.destroy());
  }

  get byteLength(): number {
    let bytes = 0;
    for (const buffer of this.buffers) {
      bytes += buffer.size;
    }
    return bytes;
  }

  get valid(): boolean {
    return !this.destroyed && !this.poisoned && !this.retiring;
  }

  protected allocate(label: string, bytes: number, usage: number): GPUBuffer {
    const size = Math.max(16, Math.ceil(bytes / 4) * 4);
    if (!Number.isSafeInteger(size) || this.byteLength + size > this.maximumBytes) {
      throw new RangeError(`${this.owner} ${label} exceeds the admitted owner bytes (${this.usage()})`);
    }
    const buffer = this.device.createBuffer({
      label: `${this.owner}/${label}`,
      size,
      usage
    });
    this.buffers.push(buffer);
    if (this.accounting !== undefined) {
      this.handles.set(
        buffer,
        this.accounting.created(
          {
            kind: "buffer",
            owner: this.owner,
            category: "resident",
            bytes: size,
            label: buffer.label
          },
          buffer
        )
      );
    }
    return buffer;
  }

  /** Live bytes by buffer label and the deferred (retired, awaiting a fence) share,
   * for budget failures. */
  private usage(): string {
    const byLabel = new Map<string, { count: number; bytes: number }>();
    for (const buffer of this.buffers) {
      const label = buffer.label.slice(this.owner.length + 1);
      const entry = byLabel.get(label) ?? { count: 0, bytes: 0 };
      entry.count++;
      entry.bytes += buffer.size;
      byLabel.set(label, entry);
    }
    const deferred = this.deferred.reduce((sum, buffer) => sum + buffer.size, 0);
    const parts = [...byLabel].map(([label, e]) => `${label} ${e.count}x ${e.bytes} B`);
    return `${this.byteLength} of ${this.maximumBytes} B; deferred ${this.deferred.length} / ${deferred} B; ${parts.join(", ")}`;
  }

  /** Buffers no future command binds. They are destroyed after the fence of the
   * next submitted observed command (queue order covers every earlier user). */
  protected deferRelease(buffers: readonly GPUBuffer[]): void {
    for (const buffer of buffers) {
      const handle = this.handles.get(buffer);
      if (handle !== undefined) {
        this.accounting!.setRetired(handle, true);
      }
      this.deferred.push(buffer);
    }
  }

  /** Buffers created for a command that was aborted before submission: no GPU work
   * ever referenced them, so they are destroyed at once. */
  protected releaseUnsubmitted(buffers: readonly GPUBuffer[]): void {
    this.releaseDeferred(buffers);
  }

  protected releaseAfterFence(buffers: readonly GPUBuffer[], fence: Promise<void>): void {
    for (const buffer of buffers) {
      const handle = this.handles.get(buffer);
      if (handle !== undefined) this.accounting!.setRetired(handle, true);
    }
    void fence.then(() => this.releaseDeferred(buffers), () => undefined);
  }

  private releaseDeferred(batch: readonly GPUBuffer[]): void {
    if (this.destroyed) {
      return;
    }
    for (const buffer of batch) {
      const index = this.buffers.indexOf(buffer);
      if (index < 0) {
        continue;
      }
      this.buffers.splice(index, 1);
      buffer.destroy();
      const handle = this.handles.get(buffer);
      if (handle !== undefined) {
        this.accounting!.destroyed(handle);
        this.handles.delete(buffer);
      }
    }
  }

  /** Every command that binds an owner buffer must be observed before it closes. */
  observe(command: GPUCommandContext): void {
    if (!this.valid || command.closed || command.device !== this.device) {
      throw new Error(`${this.owner} is unavailable for a new consumer`);
    }
    if (this.observed.has(command)) {
      return;
    }
    this.observed.add(command);
    this.pending.add(command);
    command.observeSubmission({
      submitted: (fence) => {
        this.pending.delete(command);
        if (this.deferred.length > 0) {
          const batch = this.deferred;
          this.deferred = [];
          void fence.then(
            () => this.releaseDeferred(batch),
            () => undefined
          );
        }
        this.fences = Promise.all([this.fences, fence]).then(() => undefined);
        void this.fences.catch(() => {
          this.poisoned = true;
        });
        this.collect();
      },
      aborted: () => {
        this.pending.delete(command);
        this.collect();
      },
      failed: () => {
        this.pending.delete(command);
        this.poisoned = true;
        this.collect();
      }
    });
  }

  retire(): Promise<void> {
    if (!this.retiring && !this.destroyed) {
      this.retiring = true;
      for (const handle of this.handles.values()) {
        this.accounting!.setRetired(handle, true);
      }
    }
    this.collect();
    return this.finished;
  }

  private collect(): void {
    if (this.retiring && this.pending.size === 0 && !this.destroyed) {
      void this.fences.then(
        () => this.destroy(),
        () => {
          // A failed fence never grants physical reuse; device loss tears it down.
          this.poisoned = true;
        }
      );
    }
  }

  protected destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const buffer of this.buffers) {
      buffer.destroy();
    }
    for (const handle of this.handles.values()) {
      this.accounting!.destroyed(handle);
    }
    for (const release of this.releases) {
      release();
    }
    this.finish();
  }
}
