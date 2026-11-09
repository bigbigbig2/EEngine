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
  readonly registrationPressure?: () => boolean;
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
}

interface QueueEntry<TRequest, TResult> {
  readonly task: AssetWorkerTask<TRequest>;
  readonly resolve: (value: TResult) => void;
  readonly reject: (reason: unknown) => void;
  readonly abort: () => void;
}

interface WorkerSlot {
  readonly worker: Worker;
  busy: boolean;
  entry: QueueEntry<any, any> | null;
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

  constructor(private readonly options: AssetWorkerPoolOptions) {
    assertPositiveInteger(options.maxWorkers, "maxWorkers");
    assertPositiveInteger(options.maxInFlightEstimatedBytes, "maxInFlightEstimatedBytes");
    assertPositiveInteger(options.maxQueuedTasks ?? 256, "maxQueuedTasks");
    assertPositiveInteger(options.maxConsecutiveWorkerFailures ?? 3, "maxConsecutiveWorkerFailures");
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
    });
  }

  forgetRegistration(key: string): void {
    for (const slot of this.workers) {
      if (slot.busy) {
        // A verification already awaiting a digest may install its registration
        // after this call. Forget only after that task's receipt arrives.
        slot.forgotten.add(key);
      } else if (slot.directories.has(key)) {
        this.releaseDirectory(slot, key);
        slot.worker.postMessage({ forget: key });
      }
    }
  }

  releaseIdleRegistrations(): void {
    for (const slot of this.workers) if (!slot.busy) this.trimDirectories(slot, 0);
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
      if (slot.entry !== null) {
        const entry = slot.entry;
        this.release(slot);
        entry.reject(error);
      }
      slot.worker.terminate();
      for (const release of slot.directoryCredits.values()) release();
      slot.directoryCredits.clear();
    }
    this.workers.length = 0;
  }

  private pump(): void {
    if (this.disposed) return;
    for (const slot of this.workers) {
      if (!slot.busy) this.assign(slot);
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
              return;
            }
            const slot: WorkerSlot = {
              worker,
              busy: false,
              entry: null,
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
            this.assign(slot);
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

  private assign(slot: WorkerSlot): void {
    if (slot.busy || this.disposed) return;
    const entry = this.takeAdmissible();
    if (entry === null) return;
    slot.busy = true;
    slot.entry = entry;
    this.activeWorkers++;
    this.peakActiveWorkers = Math.max(this.peakActiveWorkers, this.activeWorkers);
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
    } catch (error) {
      this.release(slot);
      entry.reject(error);
      this.removeWorker(slot, true);
      this.pump();
    }
  }

  private finish(slot: WorkerSlot, result: unknown): void {
    const entry = slot.entry;
    if (entry === null) {
      this.options.discardResult?.(result);
      return;
    }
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
    let resultItems: readonly object[];
    try {
      resultItems = this.options.resultItems?.(result, entry.task.request) ?? [];
    } catch (error) {
      this.failWorker(slot, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.release(slot);
    const accepted = this.options.acceptRegistrations?.(result) ?? true;
    for (const directory of entry.task.registrations ?? []) {
      const existing = slot.directories.has(directory.key);
      const release = !existing && accepted ? this.options.retainRegistration?.(directory.bytes) : undefined;
      if (accepted && (existing || !this.options.retainRegistration || release)) {
        slot.directories.delete(directory.key);
        slot.directories.set(directory.key, directory.bytes);
        if (release) slot.directoryCredits.set(directory.key, release);
      } else {
        this.releaseDirectory(slot, directory.key);
        slot.worker.postMessage({ forget: directory.key });
      }
    }
    for (const key of slot.forgotten) {
      this.releaseDirectory(slot, key);
      slot.worker.postMessage({ forget: key });
    }
    slot.forgotten.clear();
    this.trimDirectories(
      slot,
      this.options.registrationPressure?.() ? 0 : (this.options.maxRegistrationBytes ?? 0),
    );
    if (entry.task.retireWorker) this.removeWorker(slot, true);
    this.consecutiveWorkerFailures = 0;
    if (typeof result === "object" && result !== null) successfulResults.add(result);
    for (const item of resultItems) successfulResults.add(item);
    entry.resolve(result);
    this.pump();
  }

  private failWorker(slot: WorkerSlot, error: Error): void {
    const entry = slot.entry;
    if (entry !== null) {
      this.release(slot);
      entry.reject(error);
    }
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
    const slot = this.workers.find((candidate) => candidate.entry === entry);
    if (slot === undefined) return;
    this.release(slot);
    entry.reject(abortError());
    this.removeWorker(slot, true);
    this.pump();
  }

  private release(slot: WorkerSlot): void {
    const entry = slot.entry;
    if (entry === null) return;
    this.detachAbort(entry);
    this.activeWorkers--;
    this.inFlightEstimatedBytes -= entry.task.estimatedPeakBytes;
    slot.entry = null;
    slot.busy = false;
  }

  private detachAbort(entry: QueueEntry<any, any>): void {
    entry.task.signal?.removeEventListener("abort", entry.abort);
  }

  private removeWorker(slot: WorkerSlot, terminate: boolean): void {
    this.workersRetired++;
    const index = this.workers.indexOf(slot);
    if (index >= 0) this.workers.splice(index, 1);
    if (terminate) slot.worker.terminate();
    for (const release of slot.directoryCredits.values()) release();
    slot.directoryCredits.clear();
    slot.directories.clear();
  }

  private takeAdmissible(): QueueEntry<any, any> | null {
    for (const queue of this.queues) {
      const entry = queue[0];
      if (entry === undefined) continue;
      const available =
        this.options.maxInFlightEstimatedBytes - this.inFlightEstimatedBytes - entry.task.estimatedPeakBytes;
      if (available >= 0 && this.registeredBytes() > available) {
        for (const slot of this.workers) {
          if (!slot.busy) this.trimDirectories(slot, 0);
        }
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
    let bytes = 0;
    for (const value of slot.directories.values()) bytes += value;
    for (const [key, value] of slot.directories) {
      if (bytes <= maximum) break;
      this.releaseDirectory(slot, key);
      slot.worker.postMessage({ forget: key });
      bytes -= value;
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
