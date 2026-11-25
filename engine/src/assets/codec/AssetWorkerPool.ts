type AssetCodecPriority = 0 | 1 | 2;
const successfulResults = new WeakSet<object>();

/** Internal receipt provenance: only a result delivered by an assigned pool Worker. */
export function assertAssetWorkerResult(value: unknown): asserts value is object {
  if (typeof value !== "object" || value === null || !successfulResults.has(value)) {
    throw new Error("Cooked receipt did not originate from an assigned asset Worker task");
  }
}

export interface AssetWorkerPoolOptions {
  readonly maxWorkers: number;
  readonly maxInFlightEstimatedBytes: number;
  readonly maxQueuedTasks?: number;
  readonly maxConsecutiveWorkerFailures?: number;
  readonly createWorker: () => Worker | Promise<Worker>;
  readonly retainedBytes?: (result: unknown) => number;
  /** Close transferred objects delivered after task retirement, including a late terminated Worker. */
  readonly discardResult?: (result: unknown) => void;
  /** Explicit compound receipt protocol. Only actual Worker-delivered children
   * receive provenance, never arbitrary caller-created objects. */
  readonly resultItems?: (result: unknown, request: unknown) => readonly object[];
  /** Per-Worker immutable directory cache; charged against the task budget. */
  readonly maxRegistrationBytes?: number;
  readonly acceptRegistrations?: (result: unknown) => boolean;
  readonly retainRegistration?: (bytes: number) => (() => void) | undefined;
  /** Credit bytes a waiting task lacks that idle directories could return (0: none). */
  readonly registrationShortfall?: () => number;
  /**
   * Tasks per Worker. Above 1, a task marked `pipelined` may be posted behind
   * a running pipelined task, so the Worker starts it as soon as it posts the
   * previous receipt instead of waiting for the UI thread to deliver that
   * receipt. The Worker must process pipelined tasks in arrival order.
   */
  readonly pipelineDepth?: number;
  /** Called once per created Worker when it leaves the pool (retired, failed or disposed). */
  readonly onWorkerRemoved?: (worker: Worker) => void;
}

export interface AssetWorkerRegistration {
  readonly key: string;
  readonly value: unknown;
  readonly bytes: number;
}

export interface AssetWorkerTask<TRequest> {
  readonly request: TRequest;
  readonly transfer: readonly Transferable[];
  readonly estimatedPeakBytes: number;
  readonly priority: AssetCodecPriority;
  readonly signal?: AbortSignal;
  /** Cold imports may load large native parsers/filter heaps. Retire that
   * Worker after transferring its result rather than retaining hidden heaps. */
  readonly retireWorker?: boolean;
  /** Immutable session metadata is cloned once per actual Worker, including replacements. */
  readonly registrations?: readonly AssetWorkerRegistration[];
  /** May queue behind another pipelined task in the same Worker (see pipelineDepth). */
  readonly pipelined?: boolean;
  /**
   * Cancelling this task after it was posted only discards its receipt; the
   * Worker is never terminated for it. For tasks whose Worker-side work ends
   * promptly once their inputs are withdrawn (staged inputs).
   */
  readonly discardOnCancel?: boolean;
}

export interface AssetWorkerPoolEvidence {
  readonly workersCreated: number;
  readonly workersRetired: number;
  readonly activeWorkers: number;
  readonly peakActiveWorkers: number;
  readonly inFlightEstimatedBytes: number;
  readonly peakInFlightEstimatedBytes: number;
  readonly queuedTasks: number;
  readonly workerFailures: number;
  readonly retainedWorkerBytes: number;
  readonly peakRetainedWorkerBytes: number;
  readonly registeredBytes: number;
  readonly registrationClones: number;
  /** Directories dropped from a Worker to free budget or credit. */
  readonly registrationEvictions: number;
}

interface QueueEntry<TRequest, TResult> {
  readonly task: AssetWorkerTask<TRequest>;
  readonly resolve: (value: TResult) => void;
  readonly reject: (reason: unknown) => void;
  readonly abort: () => void;
}

interface InFlightTask {
  readonly entry: QueueEntry<any, any>;
  /** Rejected already; its receipt is discarded when it arrives. */
  cancelled: boolean;
}

interface WorkerSlot {
  readonly worker: Worker;
  /** Posted tasks in arrival order; receipts return in the same order. */
  readonly inFlight: InFlightTask[];
  retainedBytes: number;
  readonly directories: Map<string, number>;
  readonly forgotten: Set<string>;
  readonly directoryCredits: Map<string, () => void>;
}

export class AssetWorkerPool {
  private readonly queues: [QueueEntry<any, any>[], QueueEntry<any, any>[], QueueEntry<any, any>[]] = [
    [],
    [],
    [],
  ];
  private readonly workers: WorkerSlot[] = [];
  private workersCreated = 0;
  private workersRetired = 0;
  private creatingWorkers = 0;
  private activeWorkers = 0;
  private peakActiveWorkers = 0;
  private inFlightEstimatedBytes = 0;
  private peakInFlightEstimatedBytes = 0;
  private workerFailures = 0;
  private consecutiveWorkerFailures = 0;
  private disposed = false;
  private peakRetainedWorkerBytes = 0;
  private registrationClones = 0;
  private registrationEvictions = 0;

  constructor(private readonly options: AssetWorkerPoolOptions) {
    assertPositiveInteger(options.maxWorkers, "maxWorkers");
    assertPositiveInteger(options.maxInFlightEstimatedBytes, "maxInFlightEstimatedBytes");
    assertPositiveInteger(options.maxQueuedTasks ?? 256, "maxQueuedTasks");
    assertPositiveInteger(options.maxConsecutiveWorkerFailures ?? 3, "maxConsecutiveWorkerFailures");
    assertPositiveInteger(options.pipelineDepth ?? 1, "pipelineDepth");
  }

  submit<TRequest, TResult>(task: AssetWorkerTask<TRequest>): Promise<TResult> {
    if (this.disposed) return Promise.reject(new Error("AssetWorkerPool is disposed"));
    assertPositiveInteger(task.estimatedPeakBytes, "estimatedPeakBytes");
    if (task.estimatedPeakBytes > this.options.maxInFlightEstimatedBytes) {
      return Promise.reject(
        new RangeError(
          `Asset worker task requires ${task.estimatedPeakBytes} estimated bytes, budget is ${this.options.maxInFlightEstimatedBytes}`,
        ),
      );
    }
    if (task.priority !== 0 && task.priority !== 1 && task.priority !== 2) {
      return Promise.reject(new RangeError("Asset worker task priority must be 0, 1, or 2"));
    }
    if (task.signal?.aborted) return Promise.reject(abortError());
    if (task.registrations?.some((entry) => !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0)) {
      return Promise.reject(new RangeError("Worker registration requires its complete byte charge"));
    }
    if (task.registrations) {
      let bytes = 0;
      const keys = new Set<string>();
      for (const entry of task.registrations) {
        if (keys.has(entry.key)) return Promise.reject(new Error("Repeated Worker registration key"));
        keys.add(entry.key);
        bytes += entry.bytes;
      }
      if (bytes > task.estimatedPeakBytes) {
        return Promise.reject(new RangeError("Worker task must include incoming directory bytes"));
      }
    }
    if (this.queuedCount() >= (this.options.maxQueuedTasks ?? 256)) {
      return Promise.reject(new RangeError("Asset worker queue capacity exceeded"));
    }
    return new Promise<TResult>((resolve, reject) => {
      const entry: QueueEntry<TRequest, TResult> = {
        task,
        resolve,
        reject,
        abort: () => this.cancelEntry(entry),
      };
      task.signal?.addEventListener("abort", entry.abort, { once: true });
      this.queues[task.priority].push(entry);
      this.pump();
    });
  }

  evidence(): AssetWorkerPoolEvidence {
    return Object.freeze({
      workersCreated: this.workersCreated,
      workersRetired: this.workersRetired,
      activeWorkers: this.activeWorkers,
      peakActiveWorkers: this.peakActiveWorkers,
      inFlightEstimatedBytes: this.inFlightEstimatedBytes,
      peakInFlightEstimatedBytes: this.peakInFlightEstimatedBytes,
      queuedTasks: this.queuedCount(),
      workerFailures: this.workerFailures,
      retainedWorkerBytes: this.workers.reduce((sum, slot) => sum + slot.retainedBytes, 0),
      peakRetainedWorkerBytes: this.peakRetainedWorkerBytes,
      registeredBytes: this.registeredBytes(),
      registrationClones: this.registrationClones,
      registrationEvictions: this.registrationEvictions,
    });
  }

  forgetRegistration(key: string): void {
    for (const slot of this.workers) {
      if (slot.inFlight.length > 0) {
        // A verification already awaiting a digest may install its registration
        // after this call. Forget only after that task's receipt arrives.
        slot.forgotten.add(key);
      } else if (slot.directories.has(key)) {
        this.releaseDirectory(slot, key);
        slot.worker.postMessage({ forget: key });
      }
    }
  }

  /** Frees idle Workers' directories, oldest first, until `bytes` are released. */
  releaseIdleRegistrations(bytes = Number.POSITIVE_INFINITY): void {
    this.reclaimIdleDirectories(bytes);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const error = new Error("AssetWorkerPool is disposed");
    for (const queue of this.queues) {
      for (const entry of queue.splice(0)) {
        this.detachAbort(entry);
        entry.reject(error);
      }
    }
    for (const slot of [...this.workers]) {
      this.abandon(slot, error);
      slot.worker.terminate();
      for (const release of slot.directoryCredits.values()) release();
      slot.directoryCredits.clear();
      this.options.onWorkerRemoved?.(slot.worker);
    }
    this.workers.length = 0;
  }

  private pump(): void {
    if (this.disposed) return;
    for (const slot of [...this.workers]) {
      this.fill(slot);
    }
    while (
      this.hasAdmissibleTask() &&
      this.workers.length + this.creatingWorkers < this.options.maxWorkers &&
      this.creatingWorkers < this.queuedCount()
    ) {
      this.creatingWorkers++;
      void Promise.resolve()
        .then(() => this.options.createWorker())
        .then(
          (worker) => {
            this.creatingWorkers--;
            if (this.disposed) {
              worker.terminate();
              this.options.onWorkerRemoved?.(worker);
              return;
            }
            const slot: WorkerSlot = {
              worker,
              inFlight: [],
              retainedBytes: 0,
              directories: new Map(),
              forgotten: new Set(),
              directoryCredits: new Map(),
            };
            worker.onmessage = (event: MessageEvent<unknown>) => this.finish(slot, event.data);
            worker.onerror = (event: ErrorEvent) => {
              event.preventDefault?.();
              this.failWorker(slot, new Error(event.message || "Asset codec Worker failed"));
            };
            worker.onmessageerror = () =>
              this.failWorker(slot, new Error("Asset codec Worker message deserialization failed"));
            this.workersCreated++;
            this.workers.push(slot);
            this.fill(slot);
            this.pump();
          },
          (error: unknown) => {
            this.creatingWorkers--;
            this.workerFailures++;
            this.consecutiveWorkerFailures++;
            if (this.consecutiveWorkerFailures >= (this.options.maxConsecutiveWorkerFailures ?? 3)) {
              this.rejectAll(
                new Error(`Asset codec Worker initialization failed repeatedly: ${errorMessage(error)}`),
              );
            } else {
              this.pump();
            }
          },
        );
    }
  }

  private holds(slot: WorkerSlot, task: AssetWorkerTask<any>): boolean {
    return (task.registrations ?? []).every(
      (directory) => slot.directories.has(directory.key) && !slot.forgotten.has(directory.key),
    );
  }

  private directoryBytes(slot: WorkerSlot): number {
    let bytes = 0;
    for (const value of slot.directories.values()) {
      bytes += value;
    }
    return bytes;
  }

  /**
   * Posts admissible work to one Worker: a task when it is idle and, behind a
   * running pipelined task, further pipelined tasks up to pipelineDepth. A
   * queued task only follows when every directory it needs is already
   * committed to this Worker and none is pending a forget.
   */
  private fill(slot: WorkerSlot): void {
    const depth = this.options.pipelineDepth ?? 1;
    while (!this.disposed && this.workers.includes(slot)) {
      if (slot.inFlight.length === 0) {
        const entry = this.takeAdmissible();
        if (entry === null || !this.post(slot, entry)) {
          return;
        }
        continue;
      }
      if (
        slot.inFlight.length >= depth ||
        !slot.inFlight.every((record) => record.entry.task.pipelined === true && !record.cancelled)
      ) {
        return;
      }
      const entry = this.takeAdmissible(
        (task) => task.pipelined === true && !task.retireWorker && this.holds(slot, task),
      );
      if (entry === null || !this.post(slot, entry)) {
        return;
      }
    }
  }

  private post(slot: WorkerSlot, entry: QueueEntry<any, any>): boolean {
    if (slot.inFlight.length === 0) {
      this.activeWorkers++;
      this.peakActiveWorkers = Math.max(this.peakActiveWorkers, this.activeWorkers);
    }
    slot.inFlight.push({ entry, cancelled: false });
    this.inFlightEstimatedBytes += entry.task.estimatedPeakBytes;
    this.peakInFlightEstimatedBytes = Math.max(this.peakInFlightEstimatedBytes, this.inFlightEstimatedBytes);
    try {
      const request = entry.task.request;
      const missing: AssetWorkerRegistration[] = [];
      for (const directory of entry.task.registrations ?? []) {
        if (!slot.directories.has(directory.key)) {
          missing.push(directory);
        } else {
          const bytes = slot.directories.get(directory.key)!;
          slot.directories.delete(directory.key);
          slot.directories.set(directory.key, bytes);
        }
      }
      slot.worker.postMessage(entry.task.registrations ? { ...request, registrations: missing } : request, [
        ...entry.task.transfer,
      ]);
      this.registrationClones += missing.length;
      return true;
    } catch (error) {
      this.abandon(slot, error);
      this.removeWorker(slot, true);
      this.pump();
      return false;
    }
  }

  private finish(slot: WorkerSlot, result: unknown): void {
    const record = slot.inFlight[0];
    if (record === undefined) {
      this.options.discardResult?.(result);
      return;
    }
    const entry = record.entry;
    try {
      const retainedBytes = this.options.retainedBytes?.(result) ?? 0;
      if (retainedBytes < slot.retainedBytes) {
        throw new Error("Live Worker retained memory cannot disappear without retirement");
      }
      slot.retainedBytes = retainedBytes;
      this.peakRetainedWorkerBytes = Math.max(
        this.peakRetainedWorkerBytes,
        this.workers.reduce((sum, worker) => sum + worker.retainedBytes, 0),
      );
    } catch (error) {
      this.options.discardResult?.(result);
      this.failWorker(slot, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let resultItems: readonly object[] = [];
    if (!record.cancelled) {
      try {
        resultItems = this.options.resultItems?.(result, entry.task.request) ?? [];
      } catch (error) {
        this.failWorker(slot, error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
    slot.inFlight.shift();
    this.detachAbort(entry);
    this.inFlightEstimatedBytes -= entry.task.estimatedPeakBytes;
    if (slot.inFlight.length === 0) {
      this.activeWorkers--;
    }
    const accepted = this.options.acceptRegistrations?.(result) ?? true;
    for (const directory of entry.task.registrations ?? []) {
      const existing = slot.directories.has(directory.key);
      const release = !existing && accepted ? this.options.retainRegistration?.(directory.bytes) : undefined;
      if (accepted && (existing || !this.options.retainRegistration || release)) {
        slot.directories.delete(directory.key);
        slot.directories.set(directory.key, directory.bytes);
        if (release) {
          slot.directoryCredits.set(directory.key, release);
        }
      } else if (slot.inFlight.length > 0) {
        // A queued task may still read this directory; forget it after the last one.
        slot.forgotten.add(directory.key);
      } else {
        this.releaseDirectory(slot, directory.key);
        slot.worker.postMessage({ forget: directory.key });
      }
    }
    if (slot.inFlight.length === 0) {
      for (const key of slot.forgotten) {
        this.releaseDirectory(slot, key);
        slot.worker.postMessage({ forget: key });
      }
      slot.forgotten.clear();
      this.trimDirectories(slot, this.options.maxRegistrationBytes ?? 0);
    }
    // A credit waiter short on total bytes reclaims what it lacks, oldest first,
    // instead of every directory this Worker holds.
    const shortfall = this.options.registrationShortfall?.() ?? 0;
    if (shortfall > 0) {
      this.reclaimIdleDirectories(shortfall);
    }
    if (entry.task.retireWorker) {
      this.abandon(slot, new Error("Asset codec Worker retired with queued tasks"));
      this.removeWorker(slot, true);
    }
    this.consecutiveWorkerFailures = 0;
    if (record.cancelled) {
      this.options.discardResult?.(result);
    } else {
      if (typeof result === "object" && result !== null) {
        successfulResults.add(result);
      }
      for (const item of resultItems) {
        successfulResults.add(item);
      }
      entry.resolve(result);
    }
    this.pump();
  }

  private failWorker(slot: WorkerSlot, error: Error): void {
    // Every task posted to this Worker transferred its inputs; none can be retried here.
    this.abandon(slot, error);
    this.workerFailures++;
    this.consecutiveWorkerFailures++;
    this.removeWorker(slot, true);
    if (this.consecutiveWorkerFailures >= (this.options.maxConsecutiveWorkerFailures ?? 3)) {
      this.rejectAll(new Error("Asset codec Workers exceeded the consecutive failure limit"));
      return;
    }
    this.pump();
  }

  private cancelEntry(entry: QueueEntry<any, any>): void {
    for (const queue of this.queues) {
      const index = queue.indexOf(entry);
      if (index >= 0) {
        queue.splice(index, 1);
        this.detachAbort(entry);
        entry.reject(abortError());
        return;
      }
    }
    for (const slot of this.workers) {
      const record = slot.inFlight.find((candidate) => candidate.entry === entry);
      if (record === undefined || record.cancelled) {
        continue;
      }
      this.detachAbort(entry);
      record.cancelled = true;
      entry.reject(abortError());
      // With a live task queued alongside, or a task that ends on its own once
      // its inputs are withdrawn, let it finish and discard its receipt;
      // otherwise stop the Worker as before.
      if (
        !entry.task.discardOnCancel &&
        slot.inFlight.every((candidate) => candidate.cancelled)
      ) {
        this.abandon(slot, null);
        this.removeWorker(slot, true);
        this.pump();
      }
      return;
    }
  }

  /** Drops every posted task of a Worker; live ones reject with `error` (null: already rejected). */
  private abandon(slot: WorkerSlot, error: unknown): void {
    const records = slot.inFlight.splice(0);
    for (const record of records) {
      this.detachAbort(record.entry);
      this.inFlightEstimatedBytes -= record.entry.task.estimatedPeakBytes;
      if (!record.cancelled && error !== null) {
        record.entry.reject(error);
      }
    }
    if (records.length > 0) {
      this.activeWorkers--;
    }
  }

  private detachAbort(entry: QueueEntry<any, any>): void {
    entry.task.signal?.removeEventListener("abort", entry.abort);
  }

  private removeWorker(slot: WorkerSlot, terminate: boolean): void {
    this.workersRetired++;
    const index = this.workers.indexOf(slot);
    if (index >= 0) this.workers.splice(index, 1);
    if (terminate) slot.worker.terminate();
    if (index >= 0) {
      this.options.onWorkerRemoved?.(slot.worker);
    }
    for (const release of slot.directoryCredits.values()) release();
    slot.directoryCredits.clear();
    slot.directories.clear();
  }

  private takeAdmissible(accept?: (task: AssetWorkerTask<any>) => boolean): QueueEntry<any, any> | null {
    for (const queue of this.queues) {
      const entry = queue[0];
      if (entry === undefined) {
        continue;
      }
      // Never let a lower priority overtake a head that cannot be pipelined.
      if (accept !== undefined && !accept(entry.task)) {
        return null;
      }
      const available =
        this.options.maxInFlightEstimatedBytes - this.inFlightEstimatedBytes - entry.task.estimatedPeakBytes;
      if (available >= 0 && this.registeredBytes() > available) {
        this.reclaimIdleDirectories(this.registeredBytes() - available);
      }
      if (
        this.inFlightEstimatedBytes + this.registeredBytes() + entry.task.estimatedPeakBytes <=
        this.options.maxInFlightEstimatedBytes
      ) {
        return queue.shift()!;
      }
    }
    return null;
  }

  private hasAdmissibleTask(): boolean {
    return this.queues.some((queue) => {
      const entry = queue[0];
      return (
        entry !== undefined &&
        this.inFlightEstimatedBytes + this.registeredBytes() + entry.task.estimatedPeakBytes <=
          this.options.maxInFlightEstimatedBytes
      );
    });
  }

  private queuedCount(): number {
    return this.queues.reduce((sum, queue) => sum + queue.length, 0);
  }

  private registeredBytes(): number {
    let bytes = 0;
    for (const slot of this.workers) {
      for (const value of slot.directories.values()) bytes += value;
    }
    return bytes;
  }

  private trimDirectories(slot: WorkerSlot, maximum: number): void {
    let bytes = this.directoryBytes(slot);
    for (const [key, value] of slot.directories) {
      if (bytes <= maximum) {
        break;
      }
      this.releaseDirectory(slot, key);
      slot.worker.postMessage({ forget: key });
      this.registrationEvictions++;
      bytes -= value;
    }
  }

  /** Round-robin over idle Workers, each dropping its least recently used directory. */
  private reclaimIdleDirectories(bytes: number): void {
    let freed = 0;
    let progress = true;
    while (freed < bytes && progress) {
      progress = false;
      for (const slot of this.workers) {
        if (freed >= bytes) {
          break;
        }
        if (slot.inFlight.length !== 0) {
          continue;
        }
        const oldest = slot.directories.entries().next();
        if (oldest.done) {
          continue;
        }
        const [key, value] = oldest.value;
        this.releaseDirectory(slot, key);
        slot.worker.postMessage({ forget: key });
        this.registrationEvictions++;
        freed += value;
        progress = true;
      }
    }
  }

  private releaseDirectory(slot: WorkerSlot, key: string): void {
    slot.directories.delete(key);
    slot.directoryCredits.get(key)?.();
    slot.directoryCredits.delete(key);
  }

  private rejectAll(error: Error): void {
    for (const queue of this.queues) {
      for (const entry of queue.splice(0)) {
        this.detachAbort(entry);
        entry.reject(error);
      }
    }
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${name} must be a positive safe integer`);
}

function abortError(): Error {
  return new DOMException("Asset codec task was aborted", "AbortError");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
