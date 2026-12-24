import { beginNativeComputePass, beginNativeRenderPass } from "../devtools/NativeScopes.js";
import { PipelineCompilationQueue } from "../gpu/PipelineCompilationQueue.js";
import { CommandDiagnostics } from "../devtools/CommandDiagnostics.js";
import { RendererMetric } from "../devtools/RendererInstrumentation.js";
import type { FrameHandle } from "../devtools/FrameIdentity.js";
import { planBufferUpload, type BufferUploadRegion, type BufferUploadStatistics } from "./BufferUploadPlan.js";
/**
 * GPU 命令上下文：封装命令编码器、渲染/计算通道和调试计时，作为帧图执行层的统一入口。
 */

import { ChangeSignal } from "../core/Signal.js";
import { arrayRemoveFirst } from "../core/arrayUtils.js";
import type { WebGPUType } from "../core/WebGPUTypes.js";
import { writeWgslToBuffer } from "../core/WgslBufferIO.js";
import type { GPUBufferPoolDescriptor } from "../gpu/GPUBufferAllocator.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import { submitGpuCommands } from "../gpu/GpuQueueEvidence.js";
import type {
  CachedComputePipelineDescriptor,
  CachedRenderPipelineDescriptor
} from "../gpu/GPUDescriptorCaches.js";
import {
  CompiledFrameGraph,
  FrameGraph,
  FrameGraphContext,
  FrameGraphResourceManager
} from "./FrameGraph.js";

type ConstructComputePassOptions = {
  pipeline: CachedComputePipelineDescriptor;
  label?: string;
  bindings?: GPUBindingResource[][];
  prepared?: boolean;
};

type ConstructRenderPassOptions = {
  label?: string;
  pipeline: CachedRenderPipelineDescriptor;
  bindings?: GPUBindingResource[][];
  colorAttachments: GPURenderPassColorAttachment[];
  depthStencilAttachment?: GPURenderPassDepthStencilAttachment;
  prepared?: boolean;
};

/** Resource owners settle before fallible public notifications. Callbacks must
 * not allocate GPU resources or throw; failures still reach every owner. */
export interface CommandSubmissionObserver {
  submitted(fence: Promise<void>): void;
  aborted(cause: unknown): void;
  failed(cause: unknown): void;
}

/** Independent non-overlapping staging sub-range owned by a single GPUCommandContext
 * and retained until its submission fence settles (or immediately reclaimed on abort). */
export interface StagingSlice {
  readonly buffer: GPUBuffer;
  readonly offset: number;
  readonly size: number;
}

let openContextCount = 0;
let nextContextId = 0;
let openContextWarningCount = 0;
const openContexts: GPUCommandContext[] = [];
const transientBufferDescriptor: GPUBufferPoolDescriptor = {
  size: 0,
  usage: 0
};

export class GPUCommandContext {
  readonly #id = nextContextId++;
  #encoder: GPUCommandEncoder | undefined;
  #graphics!: GraphicsContext;
  #transientBuffers: GPUBuffer[] = [];
  #stagingBuffers: GPUBuffer[] = [];
  #activeStagingBuffer: GPUBuffer | undefined;
  #activeStagingOffset = 0;
  #activeStagingCapacity = 0;
  readonly #graphResources: FrameGraphResourceManager[] = [];
  readonly #releasedTransientBuffers = new Set<GPUBuffer>();
  #finished = false;
  #submitted = false;
  #submittedAtMs: number | null = null;
  #submitCpuMs = 0;
  #finishCpuMs = 0;
  #gpuDonePromise: Promise<void> | undefined;
  #submittedPromise: Promise<void> | undefined;
  #resolveSubmitted: (() => void) | undefined;
  #rejectSubmitted: ((cause: unknown) => void) | undefined;
  #submissionFence: Promise<void> | undefined;
  #abortCause: unknown | undefined;
  #label = "";
  diagnostics: CommandDiagnostics | null = null;
  attachDiagnostics(frame: FrameHandle): void {
    if (this.diagnostics || this.#finished) {
      throw new Error("Command diagnostics already attached or command closed");
    }
    this.diagnostics = new CommandDiagnostics(this.#graphics.instrumentation, frame, this.#encoder!);
  }
  readonly #submissionObservers: CommandSubmissionObserver[] = [];

  observeSubmission(observer: CommandSubmissionObserver): void {
    if (this.#finished) {
      throw new Error("Cannot attach a resource transaction to a closed command");
    }
    this.#submissionObservers.push(observer);
  }

  readonly onFinished = new ChangeSignal<this>();
  readonly onAborted = new ChangeSignal<this, unknown>();
  readonly onBeforeFinish = new ChangeSignal<this>();

  constructor() {}

  get id(): number {
    return this.#id;
  }

  get label(): string {
    return this.#label;
  }

  get isAborted(): boolean {
    return this.#finished && this.#abortCause !== undefined;
  }

  get isGPUCommandContext(): boolean {
    return true;
  }

  get gpu_encoder(): GPUCommandEncoder {
    return this.#encoder!;
  }

  get device(): GPUDevice {
    return this.#graphics.device!;
  }

  get textures() {
    return this.#graphics.textures;
  }

  get compute_pipelines() {
    return this.#graphics.compute_pipelines;
  }

  get closed(): boolean {
    return this.#finished;
  }

  get wasSubmitted(): boolean {
    return this.#submitted;
  }

  /** Resolves once the command buffer has been handed to GPUQueue. */
  get submitted(): Promise<void> {
    if (this.#finished) {
      return this.#abortCause === undefined ? Promise.resolve() : Promise.reject(this.#abortCause);
    }
    return (this.#submittedPromise ??= new Promise((resolve, reject) => {
      this.#resolveSubmitted = resolve;
      this.#rejectSubmitted = reject;
    }));
  }

  /** One completion future for this submission's queue prefix. Calls before
   * and after submit return the same future, including all reuse observers. */
  get gpuDone(): Promise<void> {
    if (this.#gpuDonePromise !== undefined) {
      return this.#gpuDonePromise;
    }
    if (this.#submitted) {
      return (this.#gpuDonePromise = this.#submissionFence!);
    }
    return (this.#gpuDonePromise ??= this.submitted.then(() => this.#submissionFence!));
  }
  /** CPU timestamp at queue submission; null for unsubmitted/aborted commands. */
  get submittedAtMs(): number | null {
    return this.#submittedAtMs;
  }
  get submitCpuMs(): number {
    return this.#submitCpuMs;
  }
  get finishCpuMs(): number {
    return this.#finishCpuMs;
  }

  static create(graphics: GraphicsContext, label = ""): GPUCommandContext {
    const context = new GPUCommandContext();
    context.#graphics = graphics;
    context.#label = label;
    context.#encoder = graphics.device!.createCommandEncoder({ label });
    const compileQueue = PipelineCompilationQueue.forDevice(graphics.device!);
    if (compileQueue.shouldObserveFirstUse) {
      compileQueue.attachEncoderFirstUseObserver(context.#encoder, context);
    }
    openContextCount++;
    openContexts.push(context);

    if (openContextCount > 1024 && openContextWarningCount < 20) {
      console.warn("Too many open GPU contexts");
      openContextWarningCount++;
    }
    return context;
  }

  createFrameGraphContext(): FrameGraphContext {
    const resources = new FrameGraphResourceManager(this.device, undefined, true);
    this.#graphResources.push(resources);
    return new FrameGraphContext({
      encoder: this,
      device: this.device,
      graphics: this.#graphics,
      resource_manager: resources,
      diagnostics: this.diagnostics ?? undefined
    });
  }

  encodeGraph(graph: FrameGraph): void {
    const ticket = this.diagnostics?.beginCpu(13);
    let compiled: CompiledFrameGraph;
    try {
      compiled = graph.compile();
    } finally {
      if (ticket) this.diagnostics!.endCpu(ticket);
    }
    this.encodeCompiledGraph(compiled, undefined);
  }

  encodeCompiledGraph(graph: CompiledFrameGraph, bindings: unknown): void {
    this.diagnostics?.associateGraph(graph);
    const ticket = this.diagnostics?.beginCpu(14);
    try {
      graph.execute(this.createFrameGraphContext(), bindings);
    } finally {
      this.diagnostics?.leavePass();
      if (ticket) this.diagnostics!.endCpu(ticket);
    }
  }

  recordReadback(_label: string, bytes: number): void {
    this.diagnostics?.add(RendererMetric.ReadbackBytes, bytes);
  }

  /** Keeps an encoded resource alive until this command is submitted or aborted. */
  destroyAfterSubmit(resource: { destroy(): void }): void {
    this.onFinished.addOne(() => resource.destroy());
    this.onAborted.addOne(() => resource.destroy());
  }

  /** Retires a resource only after submitted GPU work is complete. */
  destroyAfterGpuDone(resource: { destroy(): void }): void {
    let retired = false;
    const destroy = (): void => {
      if (retired) return;
      retired = true;
      resource.destroy();
    };
    this.onFinished.addOne(() => {
      void this.gpuDone.then(destroy, destroy);
    });
    // The resource may have been used by an earlier submission even if this
    // encoder aborts, so abort is not permission to destroy it immediately.
    this.onAborted.addOne(() => {
      void this.device.queue.onSubmittedWorkDone().then(destroy, destroy);
    });
  }

  clearBuffer(buffer: GPUBuffer, offset = 0, size?: number): void {
    this.#encoder!.clearBuffer(buffer, offset, size);
    this.diagnostics?.add(RendererMetric.BufferClearBytes, size ?? buffer.size - offset);
  }

  clearTexture(): void {
    throw new Error("Documentation hint only, use texture_fill_rectangle instead");
  }

  copyBufferToBuffer(
    source: GPUBuffer,
    sourceOffset: number,
    destination: GPUBuffer,
    destinationOffset: number,
    size?: number
  ): void {
    this.#encoder!.copyBufferToBuffer(source, sourceOffset, destination, destinationOffset, size);
    this.diagnostics?.add(
      RendererMetric.BufferCopyBytes,
      size ?? Math.min(source.size - sourceOffset, destination.size - destinationOffset)
    );
  }

  copyTextureToTexture(
    source: GPUImageCopyTexture,
    destination: GPUImageCopyTexture,
    copySize: GPUExtent3DStrict
  ): void {
    this.#encoder!.copyTextureToTexture(source, destination, copySize);
  }

  /** Transactional cooked texture upload; encoded in the existing command/submit. */
  copyBufferToTexture(
    source: GPUTexelCopyBufferInfo,
    destination: GPUTexelCopyTextureInfo,
    copySize: GPUExtent3DStrict
  ): void {
    this.#encoder!.copyBufferToTexture(source, destination, copySize);
  }

  beginComputePass(descriptor?: GPUComputePassDescriptor, scopeId = 1): GPUComputePassEncoder {
    return beginNativeComputePass(this.#encoder!, scopeId, descriptor);
  }

  constructComputePass(
    { pipeline, label, bindings = [], prepared = false }: ConstructComputePassOptions,
    scopeId = 1
  ): GPUComputePassEncoder {
    const descriptor: GPUComputePassDescriptor = { label };
    if (label === undefined) descriptor.label = pipeline.label;
    const pass = this.beginComputePass(descriptor, scopeId);
    const nativePipeline = prepared
      ? this.#graphics.compute_pipelines.requirePrepared(pipeline)
      : this.#graphics.compute_pipelines.obtain(pipeline);
    pass.setPipeline(nativePipeline);
    this.#graphics.setPipelineBindings(pass, pipeline, bindings);
    return pass;
  }

  pushDebugGroup(label: string): void {
    void label;
  }

  popDebugGroup(): void {}

  insertDebugMarker(label: string): void {
    this.#encoder!.insertDebugMarker(label);
  }

  constructRenderPass(
    {
      label,
      pipeline,
      bindings,
      colorAttachments,
      depthStencilAttachment,
      prepared = false
    }: ConstructRenderPassOptions,
    scopeId = 2
  ): GPURenderPassEncoder {
    const descriptor: GPURenderPassDescriptor = {
      label,
      colorAttachments,
      depthStencilAttachment
    };
    if (label === undefined) descriptor.label = pipeline.label;
    const nativePipeline = prepared
      ? this.#graphics.render_pipelines.requirePrepared(pipeline)
      : this.#graphics.render_pipelines.obtain(pipeline);
    const pass = this.beginRenderPass(descriptor, scopeId);
    pass.setPipeline(nativePipeline);
    this.#graphics.setPipelineBindings(pass, pipeline, bindings!);
    return pass;
  }

  beginRenderPass(descriptor: GPURenderPassDescriptor, scopeId = 2): GPURenderPassEncoder {
    return beginNativeRenderPass(this.#encoder!, scopeId, descriptor);
  }

  resolveQuerySet(
    querySet: GPUQuerySet,
    firstQuery: number,
    queryCount: number,
    destination: GPUBuffer,
    destinationOffset: number
  ): void {
    this.#encoder!.resolveQuerySet(querySet, firstQuery, queryCount, destination, destinationOffset);
  }

  releaseTransientBuffer(buffer: GPUBuffer): boolean {
    if (!this.#transientBuffers.includes(buffer) || this.#releasedTransientBuffers.has(buffer)) {
      return false;
    }
    // Ending a logical use does not make an unsubmitted encoder reusable.
    this.#releasedTransientBuffers.add(buffer);
    return true;
  }

  allocateTransientBuffer(usage: GPUBufferUsageFlags = GPUBufferUsage.UNIFORM, size: number): GPUBuffer {
    transientBufferDescriptor.size = size;
    transientBufferDescriptor.usage = usage | GPUBufferUsage.COPY_DST;
    const buffer = this.#graphics.buffer_allocator_main.get(transientBufferDescriptor, this);
    this.#transientBuffers.push(buffer);
    return buffer;
  }

  allocateTransientBufferAndLoad(
    data: ArrayBuffer,
    usage: GPUBufferUsageFlags = GPUBufferUsage.UNIFORM,
    offset = 0,
    size = data.byteLength
  ): GPUBuffer {
    const buffer = this.allocateTransientBuffer(usage, size);
    this.writeBuffer(buffer, 0, data, offset, size);
    return buffer;
  }

  allocateTransientValueBuffer<T>(type: WebGPUType, value: T, usage?: GPUBufferUsageFlags): GPUBuffer {
    const buffer = this.allocateTransientBuffer(usage, type.aligned_size);
    this.writeValueBuffer(buffer, 0, type, value);
    return buffer;
  }

  writeValueBuffer<T>(buffer: GPUBuffer, buffer_offset: number, type: WebGPUType, value: T): void {
    const size = type.aligned_size;
    const bytes = new ArrayBuffer(size);
    writeWgslToBuffer(value, type, bytes, 0);
    this.writeBuffer(buffer, buffer_offset, bytes, 0, size);
  }

  writeBuffer(
    buffer: GPUBuffer,
    buffer_offset: number,
    data: ArrayBuffer,
    data_offset: number,
    size: number
  ): void {
    const staging = this.#graphics.buffer_allocator_staging.get(size);
    this.device.queue.writeBuffer(staging, 0, data, data_offset, size);
    this.#stagingBuffers.push(staging);
    this.diagnostics?.add(RendererMetric.BufferUploadBytes, size);
    this.copyBufferToBuffer(staging, 0, buffer, buffer_offset, size);
  }

  /**
   * One pooled upload buffer for many small destinations, then one ordered copy
   * per contiguous destination run inside this frame's encoder. Overlapping
   * writes retain their original order. Used by transactional address
   * publication: nothing becomes visible before the submission that carries it,
   * and an aborted command drops every copy with its encoder.
   */
  uploadRegions(regions: readonly BufferUploadRegion[]): BufferUploadStatistics {
    if (regions.length === 0) {
      return { regions: 0, copies: 0, bytes: 0 };
    }
    const plan = planBufferUpload(regions);
    const total = plan.bytes;
    const staging = this.#graphics.buffer_allocator_staging.get(total);
    const packed = new Uint8Array(total);
    let offset = 0;
    for (const region of plan.regions) {
      packed.set(region.bytes, offset);
      offset += region.bytes.byteLength;
    }
    this.device.queue.writeBuffer(staging, 0, packed);
    this.#stagingBuffers.push(staging);
    this.diagnostics?.add(RendererMetric.BufferUploadBytes, total);
    for (const copy of plan.copies) {
      this.copyBufferToBuffer(
        staging,
        copy.sourceOffset,
        copy.destination,
        copy.destinationOffset,
        copy.byteLength
      );
    }
    return { regions: regions.length, copies: plan.copies.length, bytes: total };
  }

  /** One pooled upload buffer, then direct buffer-to-texture copy; no intermediate buffer copy. */
  allocateTextureUploadBuffer(data: ArrayBuffer): GPUBuffer {
    const staging = this.#graphics.buffer_allocator_staging.get(data.byteLength);
    this.device.queue.writeBuffer(staging, 0, data);
    this.#stagingBuffers.push(staging);
    this.diagnostics?.add(RendererMetric.BufferUploadBytes, data.byteLength);
    return staging;
  }

  /**
   * Allocates an independent, non-overlapping aligned staging slice backed by this
   * command context's pooled staging slabs. Every caller receives a disjoint
   * `[offset, offset + size)` range so multiple ordered copies in one submission
   * never overwrite each other's source data, and the backing buffer stays retained
   * until this submission's completion fence settles.
   */
  allocateStagingSlice(
    data: ArrayBuffer | ArrayBufferView,
    alignment = 256,
    hintTotalBytes?: number
  ): StagingSlice {
    if (this.#finished) {
      throw new Error("Cannot allocate a staging slice on a closed command context");
    }
    const view =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const byteLength = view.byteLength;
    if (byteLength === 0) {
      throw new RangeError("Staging slice requires non-empty data");
    }
    const align = Math.max(4, alignment);
    const alignedSize = Math.ceil(byteLength / 4) * 4;
    const maxBufferSize = this.device.limits.maxBufferSize;
    if (alignedSize > maxBufferSize) {
      throw new RangeError(
        `Staging slice ${alignedSize} B exceeds device maxBufferSize (${maxBufferSize} B)`
      );
    }
    let offset = Math.ceil(this.#activeStagingOffset / align) * align;
    if (this.#activeStagingBuffer === undefined || offset + alignedSize > this.#activeStagingCapacity) {
      const slabCap = Math.min(maxBufferSize, 32 * 1024 * 1024);
      const desired = Math.max(alignedSize, Math.min(hintTotalBytes ?? alignedSize, slabCap));
      const staging = this.#graphics.buffer_allocator_staging.get(desired);
      this.#stagingBuffers.push(staging);
      this.#activeStagingBuffer = staging;
      this.#activeStagingCapacity = staging.size;
      this.#activeStagingOffset = 0;
      offset = 0;
    }
    if ((byteLength & 3) === 0) {
      this.device.queue.writeBuffer(
        this.#activeStagingBuffer,
        offset,
        view.buffer as ArrayBuffer,
        view.byteOffset,
        byteLength
      );
    } else {
      const padded = new Uint8Array(alignedSize);
      padded.set(view);
      this.device.queue.writeBuffer(this.#activeStagingBuffer, offset, padded);
    }
    this.#activeStagingOffset = offset + alignedSize;
    this.diagnostics?.add(RendererMetric.BufferUploadBytes, byteLength);
    return {
      buffer: this.#activeStagingBuffer,
      offset,
      size: byteLength
    };
  }

  /**
   * Retires replaced resources only after BOTH any supplied `priorFence` and this
   * command's submission fence settle (or, if this command aborts before submit,
   * after the queue drains any earlier submission that may still reference them).
   */
  retireAfterGpuDone(retire: () => void, priorFence?: Promise<void>): void {
    let retired = false;
    const finish = (): void => {
      if (retired) return;
      retired = true;
      retire();
    };
    const settleAfter = (fence: Promise<void>): void => {
      const gate = priorFence ? Promise.allSettled([priorFence, fence]) : fence;
      void gate.then(finish, finish);
    };
    this.observeSubmission({
      submitted: (fence) => settleAfter(fence),
      aborted: () => {
        const drain =
          typeof this.device.queue.onSubmittedWorkDone === "function"
            ? this.device.queue.onSubmittedWorkDone()
            : Promise.resolve();
        settleAfter(drain);
      },
      failed: () => {}
    });
  }

  /** All contexts belong to one queue submission. Trailers execute after this
   * context's consumers, allowing a world transaction to replace records only
   * after the frame which still uses the committed world. */
  finish(trailers: readonly GPUCommandContext[] = []): void {
    if (this.#finished) {
      if (trailers.length) throw new Error("Cannot batch a closed command");
      console.warn("Context already finished");
      return;
    }
    const contexts = [this, ...trailers];
    if (
      new Set(contexts).size !== contexts.length ||
      contexts.some((context) => context.#finished || context.#graphics !== this.#graphics)
    )
      throw new Error("A submission requires distinct open contexts on one GraphicsContext");
    let failure: { cause: unknown } | undefined;
    let fence: Promise<void> | undefined;
    try {
      const buffers: GPUCommandBuffer[] = [];
      for (const context of contexts) {
        context.onBeforeFinish.send1Checked(context);
        context.diagnostics?.resolve(context.#encoder!);
        const started = performance.now();
        const finishScope = context.diagnostics?.beginCpu(16);
        try {
          buffers.push(context.#encoder!.finish());
        } finally {
          if (finishScope) context.diagnostics!.endCpu(finishScope);
        }
        context.#finishCpuMs = performance.now() - started;
      }
      const submittedAt = performance.now();
      const submitScope = this.diagnostics?.beginCpu(17);
      let issued;
      try {
        issued = submitGpuCommands(
          this.#graphics.device!,
          this.#label || "unlabeled-command-context",
          buffers
        );
      } finally {
        if (submitScope) this.diagnostics!.endCpu(submitScope);
      }
      // Mark every owner before requesting the fence: failure after submit can
      // never turn a member of this batch into an abortable transaction.
      for (const context of contexts) {
        context.#submitted = true;
        context.#submittedAtMs = submittedAt;
        context.#submitCpuMs = performance.now() - submittedAt;
      }
      fence = this.device.queue.onSubmittedWorkDone();
      for (const context of contexts) context.diagnostics?.issued(issued);
    } catch (cause) {
      if (!this.#submitted) {
        for (const context of [...contexts].reverse()) {
          try {
            context.abort(cause);
          } catch (abortFailure) {
            console.error("GPU batch abort observer failed", abortFailure);
          }
        }
        throw cause;
      }
      failure = { cause };
      fence ??= Promise.reject(cause);
      void fence.catch(() => {});
    }
    for (const context of contexts) {
      context.#submissionFence = fence!;
      openContextCount--;
      arrayRemoveFirst(openContexts, context);
      context.#finished = true;
      context.#encoder = undefined;
      context.#resolveSubmitted?.();
      context.#resolveSubmitted = undefined;
      context.#rejectSubmitted = undefined;
      try {
        context.diagnostics?.retain(fence!);
        context.#releaseBuffers(fence!, failure === undefined);
      } catch (cause) {
        failure ??= { cause };
      }
    }
    for (const context of contexts) {
      for (const observer of context.#submissionObservers) {
        try {
          observer.submitted(fence!);
        } catch (cause) {
          failure ??= { cause };
        }
      }
      try {
        context.diagnostics?.readback();
        context.onFinished.send1Checked(context);
      } catch (cause) {
        failure ??= { cause };
      }
    }
    if (failure) for (const context of contexts) context.#notifySubmissionFailure(failure.cause);
    for (const context of contexts) context.#releaseObservers();
    if (failure) throw failure.cause;
  }

  #releaseObservers(): void {
    this.#submissionObservers.length = 0;
    this.onBeforeFinish.removeAll();
    this.onFinished.removeAll();
    this.onAborted.removeAll();
  }

  #notifySubmissionFailure(cause: unknown): void {
    let notificationFailure: { cause: unknown } | undefined;
    for (const observer of this.#submissionObservers) {
      try {
        observer.failed(cause);
      } catch (error) {
        notificationFailure ??= { cause: error };
      }
    }
    if (notificationFailure !== undefined) {
      // The original submission/settlement failure remains the caller's error.
      // Notification failure is reported after all dependent owners are poisoned.
      console.error("GPU command failure observer failed", notificationFailure.cause);
    }
  }

  /** Discards an unsubmitted encoder and settles asynchronous observers. */
  abort(cause: unknown = new Error("GPU command context aborted")): void {
    if (this.#finished) {
      return;
    }
    openContextCount--;
    arrayRemoveFirst(openContexts, this);
    this.#finished = true;
    this.#abortCause = cause;
    this.#rejectSubmitted?.(cause);
    this.#resolveSubmitted = undefined;
    this.#rejectSubmitted = undefined;
    this.#encoder = undefined;
    this.#releaseBuffers();
    let failure: { cause: unknown } | undefined;
    for (const observer of this.#submissionObservers) {
      try {
        observer.aborted(cause);
      } catch (error) {
        failure ??= { cause: error };
      }
    }

    this.diagnostics?.abort(cause);
    try {
      this.onAborted.send2Checked(this, cause);
    } catch (error) {
      failure ??= { cause: error };
    }
    if (failure !== undefined) {
      this.#releaseObservers();
      throw failure.cause;
    }
    this.#releaseObservers();
  }

  #releaseBuffers(reuseAfter?: Promise<void>, queueOrdered = false): void {
    for (const resources of this.#graphResources) {
      resources.settle(queueOrdered ? reuseAfter : undefined, reuseAfter);
    }
    this.#graphResources.length = 0;
    const transientAllocator = this.#graphics.buffer_allocator_main;
    for (let index = this.#transientBuffers.length - 1; index >= 0; index--) {
      const buffer = this.#transientBuffers[index]!;
      if (reuseAfter && queueOrdered) {
        transientAllocator.releaseSubmitted(buffer, reuseAfter);
      } else {
        transientAllocator.release(buffer, reuseAfter);
      }
    }
    this.#releasedTransientBuffers.clear();
    const stagingAllocator = this.#graphics.buffer_allocator_staging;
    for (const buffer of this.#stagingBuffers) {
      stagingAllocator.release(buffer, reuseAfter);
    }
    this.#transientBuffers.length = 0;
    this.#stagingBuffers.length = 0;
    this.#activeStagingBuffer = undefined;
    this.#activeStagingOffset = 0;
    this.#activeStagingCapacity = 0;
  }
}
