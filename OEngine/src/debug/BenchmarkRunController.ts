import type { DevToolsRuntime } from "../devtools/DevToolsRuntime.js";
import type { BenchmarkEnvironmentManifest } from "./EnvironmentManifest.js";
import {
  summarizeBenchmarkCapture,
  type BenchmarkCaseManifest,
  type BenchmarkResult
} from "./BenchmarkHarness.js";

export type BenchmarkRunState = "idle" | "running" | "settling" | "completed" | "failed";
export interface BenchmarkRunProgress {
  scheduledFrames: number;
  totalFrames: number;
  measuredFrames: number;
  pendingGpuFrames: number;
}
export interface BenchmarkRunOptions {
  frame: (ordinal: number) => void | Promise<void>;
  scheduleFrame?: (ordinal: number) => void | Promise<void>;
  settle?: () => void | Promise<void>;
  gpuWaitTimeoutMs?: number;
  onProgress?: (progress: BenchmarkRunProgress) => void;
  profileId?: string;
  diagnostics?: BenchmarkResult["diagnostics"];
}

/** Drives one Runtime capture. It stores no frame arrays, history, copies or async sample maps. */
export class BenchmarkRunController {
  private stateValue: BenchmarkRunState = "idle";
  private scheduled = 0;
  constructor(
    private readonly runtime: DevToolsRuntime,
    private readonly environment: BenchmarkEnvironmentManifest,
    private readonly manifest: BenchmarkCaseManifest
  ) {}
  get state(): BenchmarkRunState {
    return this.stateValue;
  }
  get progress(): BenchmarkRunProgress {
    const capture = this.runtime.captureProgress;
    return {
      scheduledFrames: this.scheduled,
      totalFrames: this.environment.run.warmupFrames + this.environment.run.sampleFrames,
      measuredFrames: capture?.recordedFrames ?? 0,
      pendingGpuFrames: capture?.pendingFrames ?? 0
    };
  }
  async run(options: BenchmarkRunOptions): Promise<BenchmarkResult> {
    if (this.stateValue !== "idle") {
      throw new Error("Benchmark controller already used");
    }
    const capacity = this.runtime.capacities;
    const timeout = options.gpuWaitTimeoutMs ?? 5000;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new RangeError("Invalid benchmark drain timeout");
    }
    this.runtime.startCapture({
      profileId: options.profileId ?? "capture",
      warmupSuccessfulFrames: this.environment.run.warmupFrames,
      limits: {
        maxFrames: this.environment.run.sampleFrames,
        maxBytes: capacity.budgetBytes,
        maxSpansPerFrame: capacity.spansPerFrame,
        maxMetricSamplesPerFrame: capacity.metricsPerFrame,
        maxJobs: capacity.maxJobs,
        maxTopologyVersions: capacity.maxTopologies,
        prepareTimeoutMs: Math.ceil(timeout),
        warmupTimeoutMs: 60000,
        maxRecordDurationMs: 120000,
        drainTimeoutMs: Math.ceil(timeout)
      }
    });
    this.runtime.capturePrepared();
    this.stateValue = "running";
    try {
      const limit = this.progress.totalFrames * 32;
      while (this.runtime.captureState === "warmup" || this.runtime.captureState === "recording") {
        if (this.scheduled >= limit) {
          throw new Error("Benchmark admission did not produce the required samples");
        }
        if (options.scheduleFrame) {
          await options.scheduleFrame(this.scheduled);
        } else if (typeof requestAnimationFrame !== "undefined") {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        await options.frame(this.scheduled++);
        options.onProgress?.(this.progress);
      }
      this.stateValue = "settling";
      await options.settle?.();
      if (this.runtime.captureState === "draining") {
        await new Promise<void>((resolve, reject) => {
          const unsubscribe = this.runtime.subscribe(() => {
            if (this.runtime.captureState !== "draining") {
              clearTimeout(timer);
              unsubscribe();
              resolve();
            }
          });
          const timer = setTimeout(() => {
            unsubscribe();
            reject(new Error("Benchmark capture drain timed out"));
          }, timeout + 50);
        });
      }
      const capture = this.runtime.captureDocument();
      if (capture.capture.state !== "finalized") {
        throw new Error("Benchmark capture is partial: " + capture.capture.reasons.join(","));
      }
      const result = summarizeBenchmarkCapture(capture, this.environment, this.manifest, options.diagnostics);
      this.stateValue = "completed";
      options.onProgress?.(this.progress);
      return result;
    } catch (error) {
      this.stateValue = "failed";
      if (this.runtime.captureState && !["finalized", "partial"].includes(this.runtime.captureState)) {
        this.runtime.stopCapture("benchmark-failed");
      }
      throw error;
    }
  }
}
