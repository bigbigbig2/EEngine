import type { FrameHandle } from "../devtools/FrameIdentity.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { ChangeSignal } from "../core/Signal.js";

export interface FrameEncoding {
  readonly slotIndex: number;
  readonly frameIndex: number;
  readonly command: GPUCommandContext;
}

export interface FrameExecutionEvidence {
  readonly frameIndex: number;
  readonly submitLabel: string;
  readonly closed: true;
  readonly submitted: true;
}

type FrameCommandFactory = (graphics: GraphicsContext, label: string) => GPUCommandContext;
export type FrameAdmissionProfile = "latency" | "throughput";
const FRAME_ADMISSION_LIMITS = Object.freeze({ latency: 2, throughput: 3 });

/**
 * Owns the only command context that may submit work for a render tick.
 * Subsystems receive the encode-only context and must never finish it.
 */
export class FrameCoordinator {
  /** Coalesced wakeup for a host whose render callback was admission-deferred.
   * Owners consume completion first; the host may retry its finalized render
   * state or wait for display RAF. This is never an input/simulation tick.
   * This notification never encodes or submits work itself. */
  readonly onFrameAvailable = new ChangeSignal();
  private admissionDeferred = false;
  private active: FrameEncoding | null = null;
  private destroyed = false;
  private readonly inFlight = new Set<FrameEncoding>();
  private readonly pendingTransactions: {
    command?: GPUCommandContext;
    prepare?: () => GPUCommandContext | undefined;
    current: () => boolean;
    mutatesScene: boolean;
    resolve(): void;
    reject(error: unknown): void;
    detach?(): void;
  }[] = [];
  private deferredSceneMutation = false;
  /** A prepared transaction joins the next normal frame after its readers.
   * This method encodes/submits nothing and never waits on frame visibility. */
  enqueueTransaction(
    command: GPUCommandContext,
    current: () => boolean,
    signal?: AbortSignal,
    mutatesScene = true
  ): Promise<void> {
    if (this.destroyed || command.closed || command.device !== this.graphics.device)
      return Promise.reject(new Error("Frame transaction belongs to an unavailable device owner"));
    if (this.pendingTransactions.length >= 8)
      return Promise.reject(new RangeError("Prepared frame transaction capacity exceeded"));
    return this.enqueue({ command, current, mutatesScene }, signal);
  }
  enqueueDeferredTransaction(
    prepare: () => GPUCommandContext | undefined,
    current: () => boolean,
    signal?: AbortSignal,
    mutatesScene = false
  ): Promise<void> {
    if (this.destroyed || this.pendingTransactions.length >= 8)
      return Promise.reject(new Error("Frame transaction admission unavailable"));
    return this.enqueue({ prepare, current, mutatesScene }, signal);
  }
  private enqueue(
    input: Pick<(typeof this.pendingTransactions)[number], "command" | "prepare" | "current" | "mutatesScene">,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      if (input.command && !input.command.closed) input.command.abort(signal.reason);
      return Promise.reject(signal.reason);
    }
    const pending = new Promise<void>((resolve, reject) => {
      const transaction: (typeof this.pendingTransactions)[number] = { ...input, resolve, reject };
      const cancel = () => {
        const index = this.pendingTransactions.indexOf(transaction);
        if (index < 0) return; // Submitted transactions retire through their fence.
        this.pendingTransactions.splice(index, 1);
        if (!this.pendingTransactions.some((entry) => entry.mutatesScene)) {
          this.deferredSceneMutation = false;
        }
        transaction.detach?.();
        if (transaction.command && !transaction.command.closed) transaction.command.abort(signal!.reason);
        reject(signal!.reason);
      };
      transaction.detach = () => signal?.removeEventListener("abort", cancel);
      this.pendingTransactions.push(transaction);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    this.onFrameAvailable.send0();
    return pending;
  }
  get hasPendingTransactions(): boolean {
    return this.pendingTransactions.length > 0;
  }
  /** Actual GpuScene-changing trailers only. Capacity/fence-only work cannot invalidate a frozen instance source. */
  get hasPendingSceneTransactions():boolean{return this.pendingTransactions.some(entry=>entry.mutatesScene);}
  /** True only if a queued scene-mutating trailer can actually join the current
   * submit. A current-frame instance/asset mutation obliges submitFrame to
   * defer it, so that frame's source readers may safely refresh their facts. */
  get hasTrailingSceneMutation(): boolean {
    return this.hasPendingSceneTransactions && !this.hasPendingSceneMutation();
  }
  /** True after a scene-mutating trailer deferred for a frame that already patched GpuScene.
   * Renderer holds same-frame field patches for one tick so continuous motion never starves publication. */
  get hasDeferredSceneTransaction(): boolean {
    return this.deferredSceneMutation;
  }
  private hasPendingSceneMutation(): boolean {
    return (
      (this.graphics.gpu_scene_if_created?.hasPendingMutation ?? false) ||
      (this.graphics.assets_if_created?.hasPendingMutation ?? false)
    );
  }
  private readonly slots: (FrameEncoding | null)[] = [null, null, null];
  private profile: FrameAdmissionProfile = "latency";
  private submittedCount = 0;
  private completedCount = 0;
  private failedCompletionCount = 0;
  private peakInFlight = 0;

  private transientOverlapBudget = 256 * 1024 ** 2;
  /** Adjust the allowed overlap between submissions. */
  setTransientOverlapBudget(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError("transientOverlapBudget must be a non-negative byte count");
    }
    this.transientOverlapBudget = Math.floor(bytes);
  }
  /** Bounded desktop admission policy; changing it never releases resources. */
  get maxFramesInFlight(): number {
    return FRAME_ADMISSION_LIMITS[this.profile];
  }
  set maxFramesInFlight(value: number) {
    if (value !== 2 && value !== 3) {
      throw new RangeError("Frames in flight must be 2 or 3");
    }
    this.admissionProfile = value === 2 ? "latency" : "throughput";
  }
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Browser-observed queue completion latency, not a GPU timestamp duration.
   * Bounded CPU samples reuse the existing fence; no readback or extra submit. */
  evidence() {
    return Object.freeze({
      submittedCount: this.submittedCount,
      completedCount: this.completedCount,
      failedCompletionCount: this.failedCompletionCount,
      inFlight: this.inFlight.size,
      inFlightLimit: FRAME_ADMISSION_LIMITS[this.profile],
      admissionProfile: this.profile,
      frameContextCapacity: this.slots.length,
      peakInFlight: this.peakInFlight,
      transientPhysical: this.transientPhysical(),
      pendingTransactions: this.pendingTransactions.length,
      transientOverlapBudget: this.transientOverlapBudget
    });
  }

  /** Reusable submitted scratch is a single physical baseline. Only active
   * leases, retired generations and uploads add exclusive overlap pressure.
   * This is CPU resource metadata, never GPU work/visibility readback. */
  private transientPhysical() {
    const buffers = this.graphics.buffer_allocator_main?.evidence();
    const textures = this.graphics.allocator_textures?.evidence();
    const reusableBytes = (buffers?.cachedBytes ?? 0) + (textures?.cachedBytes ?? 0);
    const activeBytes = (buffers?.activeBytes ?? 0) + (textures?.activeBytes ?? 0);
    const pendingBytes = (buffers?.pendingBytes ?? 0) + (textures?.pendingBytes ?? 0);
    const uploadBytes = this.graphics.buffer_allocator_staging?.gpu_memory_usage ?? 0;
    return {
      allocatedBytes: reusableBytes + activeBytes + pendingBytes + uploadBytes,
      reusableBytes,
      activeBytes,
      pendingBytes,
      uploadBytes,
      exclusiveBytes: activeBytes + pendingBytes + uploadBytes
    };
  }

  get canBeginFrame(): boolean {
    return (
      !this.destroyed &&
      this.active === null &&
      this.inFlight.size < FRAME_ADMISSION_LIMITS[this.profile] &&
      (this.inFlight.size === 0 || this.transientPhysical().exclusiveBytes <= this.transientOverlapBudget)
    );
  }

  get admissionProfile(): FrameAdmissionProfile {
    return this.profile;
  }
  set admissionProfile(profile: FrameAdmissionProfile) {
    if (!Object.hasOwn(FRAME_ADMISSION_LIMITS, profile))
      throw new RangeError("Unknown frame admission profile");
    if (this.active !== null) throw new Error("Cannot change admission during frame encoding");
    this.profile = profile;
  }

  deferFrame(): void {
    if (!this.destroyed) {
      this.admissionDeferred = true;
    }
  }

  constructor(
    private readonly graphics: GraphicsContext,
    private readonly createCommand: FrameCommandFactory = GPUCommandContext.create
  ) {}

  beginFrame(
    frameIndex: number,
    submitLabel: string,
    diagnosticFrame: FrameHandle | null = null
  ): FrameEncoding {
    if (this.destroyed) throw new Error("FrameCoordinator has been destroyed");
    if (this.active !== null) {
      throw new Error(`FrameCoordinator frame ${this.active.frameIndex} is still active`);
    }
    if (!this.canBeginFrame) throw new Error("FrameCoordinator is waiting for GPU completion");
    if (!Number.isInteger(frameIndex) || frameIndex < 0) {
      throw new RangeError("frameIndex must be a non-negative integer");
    }
    if (submitLabel.length === 0) {
      throw new Error("render-frame submit label must not be empty");
    }
    // The deferred publication owns the next mutation opportunity, including
    // admission wakes and beginFrame; otherwise continuous field patches
    // prevent the trailer from ever running.
    this.admissionDeferred = false;
    const slotIndex = this.slots.findIndex((slot) => slot === null);
    if (slotIndex < 0) throw new Error("Bounded frame context capacity is exhausted");
    const frame: FrameEncoding = {
      slotIndex,
      frameIndex,
      command: this.createCommand(this.graphics, submitLabel)
    };
    try {
      if (diagnosticFrame) {
        frame.command.attachDiagnostics(diagnosticFrame);
      }
    } catch (error) {
      frame.command.abort(error);
      throw error;
    }
    this.slots[frame.slotIndex] = frame;
    this.active = frame;
    return frame;
  }

  submitFrame(frame: FrameEncoding): FrameExecutionEvidence {
    this.assertActive(frame);
    const transactions = this.pendingTransactions.splice(0);
    const admitted: typeof transactions = [];
    const deferred: typeof transactions = [];
    try {
      for (const transaction of transactions) {
        if (transaction.mutatesScene && this.hasPendingSceneMutation()) {
          // GpuScene / GpuAssetStore allow one uncommitted mutation per submission.
          // A frame carrying a motion/field patch (or an earlier admitted trailer) must
          // submit and commit its pending mutation before a reconcile/release trailer
          // encodes against the committed records.
          deferred.push(transaction);
          continue;
        }
        transaction.detach?.();
        try {
          if (!transaction.current()) throw new Error("Prepared frame transaction became stale");
          transaction.command ??= transaction.prepare!();
          if (transaction.command?.closed) throw new Error("Prepared frame transaction is closed");
          // Run a trailer's own pre-finish guards here: a stale transaction is
          // rejected alone and can never abort the frame it would have joined.
          transaction.command?.onBeforeFinish.send1Checked(transaction.command);
          admitted.push(transaction);
        } catch (error) {
          if (transaction.command && !transaction.command.closed) transaction.command.abort(error);
          transaction.reject(error);
        }
      }
      if (deferred.length > 0) {
        this.pendingTransactions.unshift(...deferred);
      }
      // Only a genuinely still-deferred scene trailer holds mutation priority.
      // A stale/cancelled or admitted last trailer releases it.
      this.deferredSceneMutation = deferred.some(transaction => transaction.mutatesScene);
      frame.command.finish(
        admitted.flatMap((transaction) => (transaction.command ? [transaction.command] : []))
      );
      for (const transaction of admitted) transaction.resolve();
      this.retainSubmittedFrame(frame);
    } catch (cause) {
      for (const transaction of admitted) {
        if (transaction.command && !transaction.command.closed) transaction.command.abort(cause);
        transaction.reject(cause);
      }
      // Publication may throw after queue submission. Such a frame still owns
      // its admission slot until the captured GPU fence settles.
      if (frame.command.wasSubmitted) this.retainSubmittedFrame(frame);
      else {
        this.slots[frame.slotIndex] = null;
        if (!frame.command.closed) {
          try {
            frame.command.abort(cause);
          } catch (abortError) {
            console.error("Frame abort failed after submit error", abortError);
          }
        }
      }
      throw cause;
    } finally {
      this.active = null;
    }
    if (deferred.length > 0 && !this.destroyed && this.pendingTransactions.length > 0) {
      if (this.canBeginFrame) {
        queueMicrotask(() => {
          if (!this.destroyed && this.pendingTransactions.length > 0 && this.canBeginFrame) {
            this.onFrameAvailable.send0();
          }
        });
      } else {
        this.admissionDeferred = true;
      }
    }
    return {
      frameIndex: frame.frameIndex,
      submitLabel: frame.command.label,
      closed: true,
      submitted: true
    };
  }

  private retainSubmittedFrame(frame: FrameEncoding): void {
    if (this.inFlight.has(frame)) return;
    this.submittedCount++;
    this.inFlight.add(frame);
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight.size);
    const completed = () => {
      this.inFlight.delete(frame);
      if (this.slots[frame.slotIndex] === frame) this.slots[frame.slotIndex] = null;
      if (this.destroyed) return;
      this.completedCount++;
      if (this.admissionDeferred) {
        // Let all same-fence retirement observers run before waking the host.
        // An intervening RAF or teardown cancels this coalesced notification.
        queueMicrotask(() => {
          if (this.admissionDeferred && this.canBeginFrame) {
            this.admissionDeferred = false;
            this.onFrameAvailable.send0();
          }
        });
      }
    };
    void frame.command.gpuDone.then(completed, () => {
      this.inFlight.delete(frame);
      if (this.slots[frame.slotIndex] === frame) this.slots[frame.slotIndex] = null;
      if (!this.destroyed) this.failedCompletionCount++;
    });
  }

  abortFrame(frame: FrameEncoding, cause: unknown): void {
    this.assertActive(frame);
    this.active = null;
    this.slots[frame.slotIndex] = null;
    frame.command.abort(cause);
  }

  destroy(): void {
    if (this.destroyed) return;
    if (this.active !== null) {
      const active = this.active;
      this.active = null;
      active.command.abort(new Error(`FrameCoordinator destroyed during frame ${active.frameIndex}`));
    }
    this.destroyed = true;
    for (const transaction of this.pendingTransactions.splice(0)) {
      transaction.detach?.();
      const error = new Error("FrameCoordinator destroyed with a prepared transaction");
      if (transaction.command && !transaction.command.closed) transaction.command.abort(error);
      transaction.reject(error);
    }
    this.deferredSceneMutation = false;
    this.admissionDeferred = false;
    this.onFrameAvailable.removeAll();
    this.inFlight.clear();
    this.slots.fill(null);
  }

  private assertActive(frame: FrameEncoding): void {
    if (this.destroyed) throw new Error("FrameCoordinator has been destroyed");
    if (this.active !== frame) {
      throw new Error("FrameEncoding is stale or is not owned by this coordinator");
    }
  }
}
