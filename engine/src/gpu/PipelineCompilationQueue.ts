import type { DevToolsRuntime } from "../devtools/DevToolsRuntime.js";

export type CompilationPhase =
  | "initialize"
  | "prewarm"
  | "scene-prepare"
  | "material-upgrade"
  | "view-prepare"
  | "gi-world"
  | "reflections"
  | "glass-caustics"
  | "hot-toggle"
  | "runtime-demand"
  | "background";

export type CompilationJobStatus = "queued" | "active" | "succeeded" | "failed" | "cancelled";

export interface CompilationScope {
  readonly caller?: string;
  readonly phase?: CompilationPhase;
  readonly dependencies?: readonly number[];
}

export interface CompilationJobOptions extends CompilationScope {
  readonly label?: string;
  readonly priority?: PipelineCompilationPriority;
}

export interface CompilationRecord {
  readonly jobId: number;
  readonly label: string;
  readonly caller: string;
  readonly phase: CompilationPhase;
  readonly priority: number;
  readonly dependencies: readonly number[];
  readonly status: CompilationJobStatus;
  readonly enqueuedAt: number;
  /** Backwards-compatible alias of `enqueuedAt`. */
  readonly queuedAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly queueWaitMs: number | null;
  /** Overlapping service window (`finishedAt - startedAt`), not non-overlapping wall time. */
  readonly durationMs: number;
  /** First GPU `pass.setPipeline` timestamp for the compiled pipeline; null until actually bound on a pass. */
  readonly firstUseAt: number | null;
  readonly firstUseFrame: number | null;
  readonly firstUseLagMs: number | null;
}

export interface CompilationDagSummary {
  readonly jobCount: number;
  readonly edgeCount: number;
  readonly rootCount: number;
  readonly maxDepth: number;
  readonly criticalPathMs: number;
  readonly criticalPathJobIds: readonly number[];
}

export interface CompilationPhaseSummary {
  readonly phase: CompilationPhase;
  readonly count: number;
  readonly completed: number;
  readonly firstUsed: number;
  readonly serviceTimeSumMs: number;
  readonly activeWallUnionMs: number;
  readonly maxDurationMs: number;
}

interface CompileJob {
  readonly start: () => void;
  readonly reject: (reason: Error) => void;
  readonly priority: number;
}

interface MutableCompilationRecord {
  readonly jobId: number;
  readonly label: string;
  readonly caller: string;
  readonly phase: CompilationPhase;
  readonly priority: number;
  readonly dependencies: readonly number[];
  status: CompilationJobStatus;
  readonly enqueuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  queueWaitMs: number | null;
  durationMs: number;
  firstUseAt: number | null;
  firstUseFrame: number | null;
  firstUseLagMs: number | null;
  firstUseTracked: boolean;
}

const deviceQueues = new WeakMap<GPUDevice, PipelineCompilationQueue>();
/** Disarm cold-start pass `setPipeline` observation after 64 consecutive idle frames with no new compiles or first-use hits. */
export const FIRST_USE_IDLE_DISARM_FRAMES = 64;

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

function isBindablePipelineObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { getBindGroupLayout?: unknown; __eeMockPipeline?: unknown };
  return typeof candidate.getBindGroupLayout === "function" || candidate.__eeMockPipeline === true;
}

function mergeIntervalUnionMs(intervals: readonly (readonly [number, number])[]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let curStart = sorted[0]![0];
  let curEnd = sorted[0]![1];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i]!;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += Math.max(0, curEnd - curStart);
      curStart = s;
      curEnd = e;
    }
  }
  total += Math.max(0, curEnd - curStart);
  return total;
}

function computeDagSummary(records: readonly MutableCompilationRecord[]): CompilationDagSummary {
  if (records.length === 0) {
    return Object.freeze({
      jobCount: 0,
      edgeCount: 0,
      rootCount: 0,
      maxDepth: 0,
      criticalPathMs: 0,
      criticalPathJobIds: Object.freeze([])
    });
  }
  const byId = new Map<number, MutableCompilationRecord>();
  for (const rec of records) byId.set(rec.jobId, rec);

  let edgeCount = 0;
  let rootCount = 0;
  const memoCost = new Map<number, number>();
  const memoDepth = new Map<number, number>();
  const memoPrev = new Map<number, number | null>();
  const visiting = new Set<number>();

  const solve = (id: number): { cost: number; depth: number } => {
    const cachedCost = memoCost.get(id);
    if (cachedCost !== undefined) {
      return { cost: cachedCost, depth: memoDepth.get(id)! };
    }
    const rec = byId.get(id);
    if (!rec || visiting.has(id)) {
      return { cost: 0, depth: 0 };
    }
    visiting.add(id);
    let bestDepCost = 0;
    let bestDepDepth = 0;
    let bestPrev: number | null = null;
    for (const depId of rec.dependencies) {
      if (depId === id || !byId.has(depId) || visiting.has(depId)) continue;
      const dep = solve(depId);
      if (dep.cost > bestDepCost || (dep.cost === bestDepCost && dep.depth > bestDepDepth)) {
        bestDepCost = dep.cost;
        bestDepDepth = dep.depth;
        bestPrev = depId;
      }
    }
    visiting.delete(id);
    const selfDuration = Math.max(0, rec.durationMs);
    const totalCost = bestDepCost + selfDuration;
    const totalDepth = bestDepDepth + 1;
    memoCost.set(id, totalCost);
    memoDepth.set(id, totalDepth);
    memoPrev.set(id, bestPrev);
    return { cost: totalCost, depth: totalDepth };
  };

  let bestEndId: number | null = null;
  let bestCost = -1;
  let maxDepth = 0;
  for (const rec of records) {
    let validDeps = 0;
    for (const depId of rec.dependencies) {
      if (depId !== rec.jobId && byId.has(depId)) validDeps++;
    }
    edgeCount += validDeps;
    if (validDeps === 0) rootCount++;
    const { cost, depth } = solve(rec.jobId);
    if (depth > maxDepth) maxDepth = depth;
    if (cost > bestCost || (cost === bestCost && bestEndId !== null && depth > (memoDepth.get(bestEndId) ?? 0))) {
      bestCost = cost;
      bestEndId = rec.jobId;
    }
  }

  const criticalPath: number[] = [];
  const seen = new Set<number>();
  let cursor = bestEndId;
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    criticalPath.push(cursor);
    cursor = memoPrev.get(cursor) ?? null;
  }
  criticalPath.reverse();

  return Object.freeze({
    jobCount: records.length,
    edgeCount,
    rootCount,
    maxDepth,
    criticalPathMs: Math.max(0, bestCost),
    criticalPathJobIds: Object.freeze(criticalPath)
  });
}

function computePhaseSummaries(records: readonly MutableCompilationRecord[]): readonly CompilationPhaseSummary[] {
  const grouped = new Map<CompilationPhase, MutableCompilationRecord[]>();
  for (const rec of records) {
    let list = grouped.get(rec.phase);
    if (!list) {
      list = [];
      grouped.set(rec.phase, list);
    }
    list.push(rec);
  }
  const summaries: CompilationPhaseSummary[] = [];
  for (const [phase, list] of grouped) {
    let completed = 0;
    let firstUsed = 0;
    let serviceTimeSumMs = 0;
    let maxDurationMs = 0;
    const intervals: [number, number][] = [];
    for (const rec of list) {
      if (rec.status === "succeeded") completed++;
      if (rec.firstUseAt !== null) firstUsed++;
      if (rec.startedAt !== null && rec.finishedAt !== null) {
        serviceTimeSumMs += rec.durationMs;
        if (rec.durationMs > maxDurationMs) maxDurationMs = rec.durationMs;
        intervals.push([rec.startedAt, rec.finishedAt]);
      }
    }
    summaries.push(
      Object.freeze({
        phase,
        count: list.length,
        completed,
        firstUsed,
        serviceTimeSumMs,
        activeWallUnionMs: mergeIntervalUnionMs(intervals),
        maxDurationMs
      })
    );
  }
  summaries.sort((a, b) => b.activeWallUnionMs - a.activeWallUnionMs || b.serviceTimeSumMs - a.serviceTimeSumMs);
  return Object.freeze(summaries);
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
  private nextJobId = 1;
  private completed = 0;
  private failed = 0;
  private cancelled = 0;
  private queueMs = 0;
  private compileMs = 0;
  private failure: Error | null = null;
  /** Full unbounded compilation record history (R1.01 removes the legacy 256-entry cap). */
  private readonly records: MutableCompilationRecord[] = [];
  private readonly recordsById = new Map<number, MutableCompilationRecord>();
  private readonly scopeStack: CompilationScope[] = [];
  private readonly stageTrackers: number[][] = [];
  private readonly pipelineToRecord = new WeakMap<object, MutableCompilationRecord>();
  private pendingFirstUseCount = 0;
  private firstUseObservedCount = 0;
  private currentFrameIndex = 0;
  private idleFramesSinceActivity = 0;
  private encoderWrapCount = 0;
  private backgroundDrainCompletedAtMs: number | null = null;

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

  /** Capture the active synchronous compilation scope before an `await` so async continuations retain true caller/phase/DAG edges. */
  captureScope(): CompilationScope | null {
    const top = this.scopeStack.at(-1);
    if (!top) return null;
    return {
      caller: top.caller,
      phase: top.phase,
      dependencies: top.dependencies ? [...top.dependencies] : undefined
    };
  }

  /** Run `fn` with an explicit caller/phase/dependency scope merged onto the enclosing scope stack. */
  withScope<R>(scope: CompilationScope, fn: () => R): R {
    const merged = this.mergeScope(scope);
    this.scopeStack.push(merged);
    try {
      return fn();
    } finally {
      this.scopeStack.pop();
    }
  }

  /** Run `fn` inside `scope` and return both its result and the exact `jobId`s enqueued synchronously during `fn`. */
  trackStage<R>(scope: CompilationScope, fn: () => R): { readonly result: R; readonly jobIds: readonly number[] } {
    const bucket: number[] = [];
    this.stageTrackers.push(bucket);
    try {
      const result = this.withScope(scope, fn);
      return { result, jobIds: Object.freeze(bucket) };
    } finally {
      this.stageTrackers.pop();
    }
  }

  /** True only while pipelines are compiling or recently compiled and still awaiting their first GPU `pass.setPipeline`.
   * Automatically disarms to `false` in steady state so steady-state frames incur strictly 0 encoder/pass wrapping and 0 closures. */
  get shouldObserveFirstUse(): boolean {
    if (this.active > 0 || this.waiting.length > 0) return true;
    if (this.pendingFirstUseCount <= 0) return false;
    return this.idleFramesSinceActivity < FIRST_USE_IDLE_DISARM_FRAMES;
  }

  /** Re-arm pass-level `firstUse` observation (for example on hot-toggle or newly requested render state). */
  armFirstUseObservation(): void {
    this.idleFramesSinceActivity = 0;
  }

  /** Advance frame counter for `firstUseFrame` attribution and steady-state observation auto-disarm. */
  setCurrentFrame(frameIndex: number): void {
    this.currentFrameIndex = frameIndex;
    if (this.active === 0 && this.waiting.length === 0 && this.pendingFirstUseCount > 0) {
      if (this.idleFramesSinceActivity < FIRST_USE_IDLE_DISARM_FRAMES) {
        this.idleFramesSinceActivity++;
      }
    } else if (this.active > 0 || this.waiting.length > 0) {
      this.idleFramesSinceActivity = 0;
    }
  }

  /** Attach a cold-start-only `pass.setPipeline` observer to `encoder`. Callers MUST guard with `if (queue.shouldObserveFirstUse)` so steady-state frames do 0 wraps. */
  attachEncoderFirstUseObserver(encoder: GPUCommandEncoder): void {
    if (!this.shouldObserveFirstUse) return;
    const queue = this;
    const rawCompute = encoder.beginComputePass.bind(encoder);
    const rawRender = encoder.beginRenderPass.bind(encoder);
    this.encoderWrapCount++;

    encoder.beginComputePass = ((descriptor?: GPUComputePassDescriptor): GPUComputePassEncoder => {
      const pass = rawCompute(descriptor);
      if (queue.shouldObserveFirstUse) {
        const rawSet = pass.setPipeline.bind(pass);
        pass.setPipeline = ((pipeline: GPUComputePipeline): void => {
          queue.recordFirstUse(pipeline);
          rawSet(pipeline);
        }) as typeof pass.setPipeline;
      }
      return pass;
    }) as typeof encoder.beginComputePass;

    encoder.beginRenderPass = ((descriptor: GPURenderPassDescriptor): GPURenderPassEncoder => {
      const pass = rawRender(descriptor);
      if (queue.shouldObserveFirstUse) {
        const rawSet = pass.setPipeline.bind(pass);
        pass.setPipeline = ((pipeline: GPURenderPipeline): void => {
          queue.recordFirstUse(pipeline);
          rawSet(pipeline);
        }) as typeof pass.setPipeline;
      }
      return pass;
    }) as typeof encoder.beginRenderPass;
  }

  /** Associate one or more compiled GPU pipeline objects (direct or wrapped in `{ pipeline }` / `{ pipelines }` / arrays) with `jobId`. */
  private registerCompiledValue(jobId: number, value: unknown, depth = 0): void {
    if (value === null || value === undefined || typeof value !== "object" || depth > 2) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        this.registerCompiledValue(jobId, item, depth + 1);
      }
      return;
    }
    if (isBindablePipelineObject(value)) {
      this.registerPipeline(jobId, value);
      return;
    }
    const obj = value as Record<string, unknown>;
    if ("pipeline" in obj) {
      this.registerCompiledValue(jobId, obj.pipeline, depth + 1);
    }
    if ("pipelines" in obj) {
      this.registerCompiledValue(jobId, obj.pipelines, depth + 1);
    }
    if (depth === 0 && !("pipeline" in obj) && !("pipelines" in obj)) {
      for (const prop of Object.values(obj)) {
        if (isBindablePipelineObject(prop)) {
          this.registerPipeline(jobId, prop);
        }
      }
    }
  }

  /** Associate a compiled GPU pipeline object with its compilation `jobId` for pass-level `firstUse` tracking. */
  registerPipeline(jobId: number, pipeline: object): void {
    const rec = this.recordsById.get(jobId);
    if (!rec) return;
    if (!this.pipelineToRecord.has(pipeline)) {
      this.pipelineToRecord.set(pipeline, rec);
      if (!rec.firstUseTracked) {
        rec.firstUseTracked = true;
        this.pendingFirstUseCount++;
        this.idleFramesSinceActivity = 0;
      }
    }
  }

  /** Record first actual GPU pass binding (`pass.setPipeline`) for `pipeline`. Idempotent; never called from descriptor cache `obtain()`. */
  recordFirstUse(pipeline: object, frameIndex: number = this.currentFrameIndex, now = performance.now()): boolean {
    const rec = this.pipelineToRecord.get(pipeline);
    if (!rec || rec.firstUseAt !== null) return false;
    rec.firstUseAt = now;
    rec.firstUseFrame = frameIndex;
    rec.firstUseLagMs = rec.finishedAt !== null ? Math.max(0, now - rec.finishedAt) : 0;
    this.firstUseObservedCount++;
    if (rec.firstUseTracked && this.pendingFirstUseCount > 0) {
      this.pendingFirstUseCount--;
    }
    this.idleFramesSinceActivity = 0;
    return true;
  }

  /** Enqueue one pipeline compilation job with explicit label/caller/phase/dependencies and return its promise + `jobId`. */
  runTracked<T>(
    compile: () => Promise<T>,
    labelOrOptions: string | CompilationJobOptions = "pipeline",
    priorityArg?: PipelineCompilationPriority
  ): { readonly jobId: number; readonly promise: Promise<T> } {
    if (this.failure) {
      return { jobId: 0, promise: Promise.reject(this.failure) };
    }
    const opts: CompilationJobOptions =
      typeof labelOrOptions === "string" ? { label: labelOrOptions } : labelOrOptions;
    const activeScope = this.scopeStack.at(-1);
    const label = opts.label ?? "pipeline";
    const priority = opts.priority ?? priorityArg ?? PipelineCompilationPriority.Normal;
    const caller = opts.caller ?? activeScope?.caller ?? label;
    const phase: CompilationPhase =
      opts.phase ??
      activeScope?.phase ??
      (priority < PipelineCompilationPriority.Normal ? "background" : "runtime-demand");
    const depSet = new Set<number>();
    if (activeScope?.dependencies) {
      for (const dep of activeScope.dependencies) depSet.add(dep);
    }
    if (opts.dependencies) {
      for (const dep of opts.dependencies) depSet.add(dep);
    }

    const jobId = this.nextJobId++;
    depSet.delete(jobId);
    const dependencies = Object.freeze([...depSet]);
    const enqueuedAt = performance.now();

    const record: MutableCompilationRecord = {
      jobId,
      label,
      caller,
      phase,
      priority,
      dependencies,
      status: "queued",
      enqueuedAt,
      startedAt: null,
      finishedAt: null,
      queueWaitMs: null,
      durationMs: 0,
      firstUseAt: null,
      firstUseFrame: null,
      firstUseLagMs: null,
      firstUseTracked: false
    };
    this.records.push(record);
    this.recordsById.set(jobId, record);
    for (const tracker of this.stageTrackers) {
      tracker.push(jobId);
    }
    this.idleFramesSinceActivity = 0;
    this.backgroundDrainCompletedAtMs = null;

    const diagnostics = this.diagnostics;
    const receipt =
      diagnostics?.beginObservedJob("PipelineCompilationQueue", "pipeline-compile", null, true) ?? null;

    const promise = new Promise<T>((resolve, reject) => {
      const cancel = (error: Error) => {
        if (record.status === "queued" || record.status === "active") {
          record.status = "cancelled";
          record.finishedAt = performance.now();
          if (record.startedAt !== null) {
            record.durationMs = Math.max(0, record.finishedAt - record.startedAt);
          }
          this.cancelled++;
        }
        diagnostics?.endObservedJob(receipt, "cancelled", error.message);
        reject(error);
      };
      this.waiting.push({
        reject: cancel,
        priority,
        start: () => {
          diagnostics?.startObservedJob(receipt);
          const startedAt = performance.now();
          const waitMs = Math.max(0, startedAt - enqueuedAt);
          record.status = "active";
          record.startedAt = startedAt;
          record.queueWaitMs = waitMs;
          this.queueMs += waitMs;
          this.active++;
          const isBackground = priority < PipelineCompilationPriority.Normal;
          if (isBackground) this.activeBackground++;
          this.activeLabel = label;
          this.activeSince = startedAt;
          this.activeRejections.add(cancel);
          let finalized = false;
          const finalize = (finishedAt: number): void => {
            if (finalized) return;
            finalized = true;
            if (record.finishedAt === null) {
              record.finishedAt = finishedAt;
              record.durationMs = Math.max(0, finishedAt - startedAt);
            }
            this.compileMs += record.durationMs;
            this.active--;
            if (isBackground) this.activeBackground--;
            this.activeLabel = null;
            this.activeSince = 0;
            this.activeRejections.delete(cancel);
            this.idleFramesSinceActivity = 0;
            this.pump();
            if (this.active === 0 && this.waiting.length === 0) {
              this.backgroundDrainCompletedAtMs = finishedAt;
            }
          };
          let result: Promise<T>;
          try {
            result = compile();
          } catch (error) {
            result = Promise.reject(error);
          }
          void result.then(
            (value) => {
              const finishedAt = performance.now();
              record.finishedAt = finishedAt;
              record.durationMs = Math.max(0, finishedAt - startedAt);
              if (this.failure) {
                record.status = "cancelled";
                this.cancelled++;
                diagnostics?.endObservedJob(receipt, "cancelled", this.failure.message);
                finalize(finishedAt);
                reject(this.failure);
              } else {
                record.status = "succeeded";
                diagnostics?.endObservedJob(receipt, "succeeded");
                this.completed++;
                this.registerCompiledValue(jobId, value);
                finalize(finishedAt);
                resolve(value);
              }
            },
            (error) => {
              const finishedAt = performance.now();
              record.finishedAt = finishedAt;
              record.durationMs = Math.max(0, finishedAt - startedAt);
              record.status = "failed";
              diagnostics?.endObservedJob(
                receipt,
                "failed",
                error instanceof Error ? error.message : String(error)
              );
              this.failed++;
              finalize(finishedAt);
              reject(error);
            }
          );
        }
      });
      this.pump();
    });

    return { jobId, promise };
  }

  run<T>(
    compile: () => Promise<T>,
    labelOrOptions: string | CompilationJobOptions = "pipeline",
    priority?: PipelineCompilationPriority
  ): Promise<T> {
    return this.runTracked(compile, labelOrOptions, priority).promise;
  }

  evidence() {
    const intervals: [number, number][] = [];
    let minEnqueued = Number.POSITIVE_INFINITY;
    let maxFinished = 0;
    const snapshots: CompilationRecord[] = new Array(this.records.length);
    for (let i = 0; i < this.records.length; i++) {
      const r = this.records[i]!;
      if (r.enqueuedAt < minEnqueued) minEnqueued = r.enqueuedAt;
      if (r.finishedAt !== null && r.finishedAt > maxFinished) maxFinished = r.finishedAt;
      if (r.startedAt !== null && r.finishedAt !== null) {
        intervals.push([r.startedAt, r.finishedAt]);
      }
      snapshots[i] = Object.freeze({
        jobId: r.jobId,
        label: r.label,
        caller: r.caller,
        phase: r.phase,
        priority: r.priority,
        dependencies: r.dependencies,
        status: r.status,
        enqueuedAt: r.enqueuedAt,
        queuedAt: r.enqueuedAt,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        queueWaitMs: r.queueWaitMs,
        durationMs: r.durationMs,
        firstUseAt: r.firstUseAt,
        firstUseFrame: r.firstUseFrame,
        firstUseLagMs: r.firstUseLagMs
      });
    }
    const activeWallUnionMs = mergeIntervalUnionMs(intervals);
    const enqueuedWallSpanMs =
      this.records.length > 0 && maxFinished > 0 && Number.isFinite(minEnqueued)
        ? Math.max(0, maxFinished - minEnqueued)
        : 0;
    const dag = computeDagSummary(this.records);
    const byPhase = computePhaseSummaries(this.records);

    return Object.freeze({
      queued: this.waiting.length,
      active: this.active,
      completed: this.completed,
      failed: this.failed,
      cancelled: this.cancelled,
      totalEnqueued: this.records.length,
      /** Sum of per-job queue waits across all jobs (overlapping across concurrent slots; NOT wall time). */
      queueMs: this.queueMs,
      queueWaitSumMs: this.queueMs,
      /** Sum of per-job service windows across all jobs (overlapping across concurrent slots; NOT wall time). */
      compileMs: this.compileMs,
      serviceTimeSumMs: this.compileMs,
      /** Exact non-overlapping wall-time union of active compilation intervals `[startedAt, finishedAt]`. */
      activeWallUnionMs,
      /** Span from earliest `enqueuedAt` to latest `finishedAt`. */
      enqueuedWallSpanMs,
      concurrency: this.concurrency,
      activeLabel: this.activeLabel,
      activeElapsedMs: this.active ? performance.now() - this.activeSince : 0,
      stopped: this.failure !== null,
      firstUseObservedCount: this.firstUseObservedCount,
      unusedCompletedCount: Math.max(0, this.pendingFirstUseCount),
      firstUseObservationActive: this.shouldObserveFirstUse,
      encoderWrapCount: this.encoderWrapCount,
      backgroundDrainCompletedAtMs: this.backgroundDrainCompletedAtMs,
      dag,
      byPhase,
      compilations: Object.freeze(snapshots)
    });
  }

  assertAlive(): void {
    if (this.failure) {
      throw this.failure;
    }
  }

  private mergeScope(scope: CompilationScope): CompilationScope {
    const parent = this.scopeStack.at(-1);
    if (!parent) return scope;
    const deps = new Set<number>();
    if (parent.dependencies) for (const d of parent.dependencies) deps.add(d);
    if (scope.dependencies) for (const d of scope.dependencies) deps.add(d);
    return {
      caller: scope.caller ?? parent.caller,
      phase: scope.phase ?? parent.phase,
      dependencies: deps.size > 0 ? [...deps] : undefined
    };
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
