import type { DevToolsRuntime } from "../devtools/DevToolsRuntime.js";

interface CompileJob {
  readonly start: () => void;
  readonly reject: (reason: Error) => void;
  readonly priority: number;
}

export interface CompilationRecord {
  readonly label: string;
  readonly priority: number;
  readonly queuedAt: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly durationMs: number;
}

const deviceQueues = new WeakMap<GPUDevice, PipelineCompilationQueue>();
const COMPILATION_HISTORY_LIMIT = 256;

export class PipelineDeviceDestroyedError extends Error {}

/** Lower and upper bound of startup compile credits per device. */
export const PIPELINE_COMPILATION_MIN_CONCURRENCY = 4;
export const PIPELINE_COMPILATION_MAX_CONCURRENCY = 8;

/**
 * Startup compile credits for one device: half the logical processors, bounded
 * to [4, 8]. The driver compiles each PSO on its own CPU thread, so the bound
 * follows the host CPU rather than a fixed count. Sixteen credits once saturated
 * a 12-thread host; the upper bound keeps the driver compiler working set
 * bounded. Measured basis: docs/history/workstreams/pso-cold-compile.md.
 */
export function pipelineCompilationConcurrency(
  logicalProcessors: number | undefined = globalThis.navigator?.hardwareConcurrency
): number {
  const threads =
    typeof logicalProcessors === "number" && Number.isFinite(logicalProcessors) && logicalProcessors > 0
      ? Math.floor(logicalProcessors)
      : 2 * PIPELINE_COMPILATION_MIN_CONCURRENCY;
  return Math.min(
    PIPELINE_COMPILATION_MAX_CONCURRENCY,
    Math.max(PIPELINE_COMPILATION_MIN_CONCURRENCY, Math.floor(threads / 2))
  );
}

export enum PipelineCompilationPriority {
  /** Speculative/post-first-frame pre-warming (e.g. GI) that fills idle compiler slots without delaying first-frame readiness. */
  Background = -100,
  Normal = 0,
  /** Large material programs dominate first-frame readiness once published. */
  Material = 100
}

/** One credit pool per real device, shared by material and fixed-function owners.
 * Cache/material jobs also create modules/layouts inside their credit. Pass-owned
 * explicit layouts may already exist; the driver PSO call always uses a credit. */
export class PipelineCompilationQueue {
  diagnostics?: DevToolsRuntime;
  private readonly waiting: CompileJob[] = [];
  private readonly activeRejections = new Set<(reason: Error) => void>();
  private active = 0;
  private activeBackground = 0;
  private activeLabel: string | null = null;
  private activeSince = 0;
  /** Bounded startup credits shared by material and fixed-function owners. */
  private readonly concurrency = pipelineCompilationConcurrency();
  /** Reserve half the compiler slots for Normal/Material first-frame jobs and asset decode workers. */
  private readonly backgroundConcurrency = Math.max(2, Math.floor(this.concurrency / 2));
  private completed = 0;
  private failed = 0;
  private queueMs = 0;
  private compileMs = 0;
  private failure: Error | null = null;
  private readonly compilations: CompilationRecord[] = [];

  private constructor(device: GPUDevice) {
    void device.lost?.then(
      (info) => {
        const message = `Pipeline device lost: ${info?.reason ?? "unknown"}: ${info?.message ?? ""}`;
        this.stop(info?.reason === "destroyed" ? new PipelineDeviceDestroyedError(message) : new Error(message));
      },
      (cause) => this.stop(new Error("Pipeline device loss promise failed", { cause }))
    );
  }

  static forDevice(device: GPUDevice): PipelineCompilationQueue {
    let queue = deviceQueues.get(device);
    if (!queue) {
      queue = new PipelineCompilationQueue(device);
      deviceQueues.set(device, queue);
    }
    return queue;
  }

  run<T>(
    compile: () => Promise<T>,
    label = "pipeline",
    priority = PipelineCompilationPriority.Normal
  ): Promise<T> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    const queuedAt = performance.now();
    const diagnostics = this.diagnostics;
    const receipt =
      diagnostics?.beginObservedJob("PipelineCompilationQueue", "pipeline-compile", null, true) ?? null;
    return new Promise<T>((resolve, reject) => {
      const cancel = (error: Error) => {
        diagnostics?.endObservedJob(receipt, "cancelled", error.message);
        reject(error);
      };
      this.waiting.push({
        reject: cancel,
        priority,
        start: () => {
          diagnostics?.startObservedJob(receipt);
          const startedAt = performance.now();
          this.queueMs += startedAt - queuedAt;
          this.active++;
          const isBackground = priority < PipelineCompilationPriority.Normal;
          if (isBackground) this.activeBackground++;
          this.activeLabel = label;
          this.activeSince = startedAt;
          this.activeRejections.add(cancel);
          let result: Promise<T>;
          try {
            result = compile();
          } catch (error) {
            result = Promise.reject(error);
          }
          void result
            .then(
              (value) => {
                if (this.failure) {
                  diagnostics?.endObservedJob(receipt, "cancelled", this.failure.message);
                  reject(this.failure);
                } else {
                  diagnostics?.endObservedJob(receipt, "succeeded");
                  this.completed++;
                  resolve(value);
                }
              },
              (error) => {
                diagnostics?.endObservedJob(
                  receipt,
                  "failed",
                  error instanceof Error ? error.message : String(error)
                );
                this.failed++;
                reject(error);
              }
            )
            .finally(() => {
              const finishedAt = performance.now();
              this.compileMs += finishedAt - startedAt;
              if (this.diagnostics) {
                this.compilations.push(
                  Object.freeze({
                    label,
                    priority,
                    queuedAt,
                    startedAt,
                    finishedAt,
                    durationMs: finishedAt - startedAt
                  })
                );
                if (this.compilations.length > COMPILATION_HISTORY_LIMIT) this.compilations.shift();
              }
              this.active--;
              if (isBackground) this.activeBackground--;
              this.activeLabel = null;
              this.activeSince = 0;
              this.activeRejections.delete(cancel);
              this.pump();
            });
        }
      });
      this.pump();
    });
  }

  evidence() {
    return Object.freeze({
      queued: this.waiting.length,
      active: this.active,
      completed: this.completed,
      failed: this.failed,
      queueMs: this.queueMs,
      compileMs: this.compileMs,
      concurrency: this.concurrency,
      activeLabel: this.activeLabel,
      activeElapsedMs: this.active ? performance.now() - this.activeSince : 0,
      stopped: this.failure !== null,
      compilations: Object.freeze([...this.compilations])
    });
  }

  assertAlive(): void {
    if (this.failure) {
      throw this.failure;
    }
  }

  private pump(): void {
    while (!this.failure && this.active < this.concurrency && this.waiting.length) {
      let selected = -1;
      for (let index = 0; index < this.waiting.length; index++) {
        const job = this.waiting[index]!;
        if (
          job.priority < PipelineCompilationPriority.Normal &&
          this.activeBackground >= this.backgroundConcurrency
        ) {
          continue;
        }
        if (selected === -1 || job.priority > this.waiting[selected]!.priority) {
          selected = index;
        }
      }
      if (selected === -1) {
        break;
      }
      this.waiting.splice(selected, 1)[0]!.start();
    }
  }

  private stop(reason: Error): void {
    this.failure ??= reason;
    for (const job of this.waiting.splice(0)) {
      job.reject(this.failure);
    }
    for (const reject of this.activeRejections) {
      reject(this.failure);
    }
    this.activeRejections.clear();
  }
}
