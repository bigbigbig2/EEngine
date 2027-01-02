import { beginNativeComputePass } from "../devtools/NativeScopes.js";
import { noteProductionPipelineExecuted } from "./RuntimePipelineAudit.js";
import { PipelineCompilationQueue } from "./PipelineCompilationQueue.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import {
  virtualTextureFeedbackLayout,
  VT_PAGE_CAPACITY,
  VT_FEEDBACK_HEADER_WORDS,
  VT_WANTED,
  VT_USED,
  VT_IMPORTANT,
  VT_PAGE_MASK,
} from "./VirtualTextureAbi.js";
import {
  VIRTUAL_TEXTURE_FINALIZE_WGSL,
  VIRTUAL_TEXTURE_HW_FEEDBACK_FOLD_WGSL,
} from "../shaders/virtual_texture.js";
import { GpuBindGroupCache } from "./GpuBindGroupResourceCache.js";
import type { ResourceAccounting, ResourceHandle } from "./ResourceAccounting.js";

export interface VirtualTextureHwFeedbackInput {
  readonly idsView: GPUTextureView;
  readonly tableView: GPUTextureView;
  readonly width: number;
  readonly height: number;
}

interface Slot<T> {
  readonly gpu: GPUBuffer;
  readonly readback: GPUBuffer;
  readonly group: GPUBindGroup;
  readonly indirect: GPUBuffer;
  readonly header: GPUBuffer;
  state: "free" | "encoded" | "submitted" | "mapping" | "recovery" | "recovering";
  frame: number;
  view: number;
  snapshot: T | null;
  pages: number;
}
export interface VirtualTextureObservation<T> {
  readonly frame: number;
  readonly view: number;
  readonly snapshot: T;
  readonly wanted: readonly number[];
  readonly used: readonly number[];
  /** Approximate central-screen importance; never replaces wanted/used. */
  readonly important?: readonly number[];
}

/** Three exclusive GPU/CPU slots. Mirrored geometry's first-union-hit append,
 * with separate wanted/used bits and a retained overflow snapshot. No submit. */
export class VirtualTextureFeedback<T> {
  readonly ready: Promise<void>;
  readonly disabled: GPUBuffer;
  readonly layout: ReturnType<typeof virtualTextureFeedbackLayout>;
  private readonly slots: Slot<T>[] = [];
  private readonly bindLayout: GPUBindGroupLayout;
  private readonly hwFoldLayout: GPUBindGroupLayout;
  private readonly hwFoldGroups = new GpuBindGroupCache();
  private foldTiles: GPUComputePipeline | null = null;
  private foldHwFeedback: GPUComputePipeline | null = null;
  private prepare!: GPUComputePipeline;
  private finalize!: GPUComputePipeline;
  private stopped = false;
  private active: Slot<T> | undefined;
  private gaps = 0;
  private overflows = 0;
  private recoveries = 0;
  private lastGapFrame = -1;
  private lastFrame = -1;
  private readonly accountingHandles: ResourceHandle[] = [];
  private readonly headerWords = new Uint32Array(VT_FEEDBACK_HEADER_WORDS);
  /** Cold pipeline/binding preparation only; frame selection stays in begin. */
  get gpuBuffers(): readonly GPUBuffer[] {
    return [this.disabled, ...this.slots.map((slot) => slot.gpu)];
  }
  constructor(
    private readonly device: GPUDevice,
    private readonly observe: (value: VirtualTextureObservation<T>) => void,
    private readonly fail: (error: unknown) => void,
    private readonly accounting?: ResourceAccounting,
    private readonly importance = false,
    private readonly tileSlab = false,
  ) {
    this.layout = virtualTextureFeedbackLayout(VT_PAGE_CAPACITY, undefined, importance, tileSlab);
    const maximum = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
    if (this.layout.bytes > maximum) {
      throw new RangeError("VT feedback exceeds negotiated buffer limits");
    }
    this.bindLayout = device.createBindGroupLayout({
      label: "VT/feedback finalize layout",
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }],
    });
    this.hwFoldLayout = device.createBindGroupLayout({
      label: "VT/feedback HW fold layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint", viewDimension: "2d" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint", viewDimension: "2d-array" } },
      ],
    });
    this.disabled = device.createBuffer({
      label: "VT/disabled feedback",
      size: VT_FEEDBACK_HEADER_WORDS * 4,
      usage: GPUBufferUsage.STORAGE,
    });
    const readbackBytes = Math.max(
      VT_FEEDBACK_HEADER_WORDS * 4 + this.layout.capacity * 4,
      this.layout.words * (importance ? 12 : 8),
    );
    for (let i = 0; i < 3; i++) {
      const gpu = device.createBuffer({
        label: `VT/feedback ${i}`,
        size: this.layout.bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      const readback = device.createBuffer({
        label: `VT/feedback readback ${i}`,
        size: readbackBytes,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const group = device.createBindGroup({
        label: `VT/feedback finalize ${i}`,
        layout: this.bindLayout,
        entries: [{ binding: 0, resource: { buffer: gpu } }],
      });
      const indirect = device.createBuffer({
        label: `VT/feedback indirect ${i}`,
        size: 12,
        usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
      });
      const header = device.createBuffer({
        label: `VT/feedback header ${i}`,
        size: VT_FEEDBACK_HEADER_WORDS * 4,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      this.slots.push({
        gpu,
        readback,
        group,
        indirect,
        header,
        state: "free",
        frame: -1,
        view: -1,
        snapshot: null,
        pages: 0,
      });
    }
    for (const buffer of [
      this.disabled,
      ...this.slots.flatMap((slot) => [slot.gpu, slot.readback, slot.indirect, slot.header]),
    ]) {
      const handle = accounting?.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "VirtualTextureFeedback",
          bytes: buffer.size,
          label: buffer.label,
        },
        buffer,
      );
      if (handle) {
        this.accountingHandles.push(handle);
      }
    }
    const module = device.createShaderModule({
      label: "VT/feedback finalize",
      code: VIRTUAL_TEXTURE_FINALIZE_WGSL,
    });
    const hwFoldModule = device.createShaderModule({
      label: "VT/feedback HW fold",
      code: VIRTUAL_TEXTURE_HW_FEEDBACK_FOLD_WGSL,
    });
    const layout = device.createPipelineLayout({
      label: "VT/feedback pipeline layout",
      bindGroupLayouts: [this.bindLayout],
    });
    const hwFoldPipelineLayout = device.createPipelineLayout({
      label: "VT/feedback HW fold pipeline layout",
      bindGroupLayouts: [this.hwFoldLayout],
    });
    const vtQueue = PipelineCompilationQueue.forDevice(device);
    this.ready = Promise.all([
      tileSlab
        ? vtQueue.run(
            () =>
              device.createComputePipelineAsync({
                label: "VT/feedback fold tiles",
                layout,
                compute: { module, entryPoint: "fold_tiles" },
              }),
            { label: "VT/feedback fold tiles", caller: "VirtualTextureFeedback" }
          )
        : Promise.resolve(null),
      vtQueue.run(
        () =>
          device.createComputePipelineAsync({
            label: "VT/feedback fold HW ids",
            layout: hwFoldPipelineLayout,
            compute: { module: hwFoldModule, entryPoint: "fold_hw_feedback" },
          }),
        { label: "VT/feedback fold HW ids", caller: "VirtualTextureFeedback" }
      ),
      vtQueue.run(
        () =>
          device.createComputePipelineAsync({
            label: "VT/feedback arguments",
            layout,
            compute: { module, entryPoint: "prepare" },
          }),
        { label: "VT/feedback arguments", caller: "VirtualTextureFeedback" }
      ),
      vtQueue.run(
        () =>
          device.createComputePipelineAsync({
            label: "VT/feedback flags",
            layout,
            compute: { module, entryPoint: "finalize" },
          }),
        { label: "VT/feedback flags", caller: "VirtualTextureFeedback" }
      ),
      module.getCompilationInfo().then((info) => {
        const errors = info.messages.filter((message) => message.type === "error");
        if (errors.length) {
          throw new Error(errors.map((message) => message.message).join("\n"));
        }
      }),
      hwFoldModule.getCompilationInfo().then((info) => {
        const errors = info.messages.filter((message) => message.type === "error");
        if (errors.length) {
          throw new Error(errors.map((message) => message.message).join("\n"));
        }
      }),
    ]).then(([foldTiles, foldHwFeedback, prepare, finalize]) => {
      this.foldTiles = foldTiles;
      this.foldHwFeedback = foldHwFeedback;
      this.prepare = prepare;
      this.finalize = finalize;
    });
    void this.ready.catch(fail);
  }

  /** Read-only disabled feedback buffer (header.enabled = 0) for amortized static frames. */
  get disabledBuffer(): GPUBuffer {
    return this.disabled;
  }

  /** True once all required compute pipelines have finished async compilation. */
  get isReady(): boolean {
    return (
      !this.stopped &&
      this.prepare !== undefined &&
      this.finalize !== undefined &&
      this.foldHwFeedback !== null &&
      (!this.tileSlab || this.foldTiles !== null)
    );
  }

  begin(command: GPUCommandContext, frame: number, view: number, snapshot: T, pages: number): GPUBuffer {
    if (this.stopped || this.active) {
      throw new Error("VT feedback owner is stopped or has an unclosed frame");
    }
    this.lastFrame = frame;
    if (!this.isReady) {
      return this.disabled;
    }
    for (const slot of this.slots) {
      if (slot.state !== "recovery") {
        continue;
      }
      slot.state = "recovering";
      const words = Math.ceil(slot.pages / 32);
      const offsets = [this.layout.wanted, this.layout.used];
      if (this.importance) offsets.push(this.layout.important);
      for (const [index, offset] of offsets.entries())
        command.copyBufferToBuffer(slot.gpu, offset * 4, slot.readback, index * words * 4, words * 4);
      command.onAborted.addOne(() => {
        slot.state = "recovery";
      });
      command.onFinished.addOne(() => {
        slot.state = "submitted";
        // onFinished runs after submit. mapAsync waits for this buffer's GPU
        // users; a preceding queue-wide completion promise adds no ownership.
        void this.map(slot, true).catch((error) => this.report(error));
      });
    }
    const slot = this.slots.find((value) => value.state === "free");
    if (!slot) {
      this.gaps++;
      this.lastGapFrame = frame;
      return this.disabled;
    }
    this.active = slot;
    slot.state = "encoded";
    slot.frame = frame;
    slot.view = view;
    slot.snapshot = snapshot;
    slot.pages = pages;
    // The page identities/offsets stay fixed for all live slots. Only the live
    // domain needs clearing/copying; stale queue entries are outside count.
    const words = Math.ceil(pages / 32);
    const offsets = [this.layout.wanted, this.layout.used, this.layout.union];
    if (this.importance) offsets.push(this.layout.important);
    for (const offset of offsets) if (words) command.clearBuffer(slot.gpu, offset * 4, words * 4);
    if (this.tileSlab && this.layout.tileWords > 0) {
      command.clearBuffer(slot.gpu, this.layout.tileOffset * 4, this.layout.tileWords * 4);
    }
    this.headerWords.fill(0);
    this.headerWords[0] = 1;
    this.headerWords[1] = pages;
    this.headerWords[2] = this.layout.words;
    this.headerWords[3] = this.layout.capacity;
    this.headerWords[6] = this.layout.wanted;
    this.headerWords[7] = this.layout.used;
    this.headerWords[8] = this.layout.union;
    this.headerWords[9] = this.layout.queue;
    this.headerWords[10] = this.layout.important;
    this.headerWords[11] = Number(this.importance);
    this.headerWords[15] = this.layout.tileOffset;
    this.device.queue.writeBuffer(slot.header, 0, this.headerWords);
    command.copyBufferToBuffer(slot.header, 0, slot.gpu, 0, slot.header.size);
    command.onAborted.addOne(() => {
      this.active = undefined;
      slot.state = "free";
      slot.snapshot = null;
    });
    command.onFinished.addOne(() => {
      this.active = undefined;
      slot.state = "submitted";
      void this.map(slot, false).catch((error) => this.report(error));
    });
    return slot.gpu;
  }

  end(command: GPUCommandContext, hwFeedback?: VirtualTextureHwFeedbackInput): void {
    const slot = this.active;
    if (!slot) {
      return;
    }
    const argumentsPass = beginNativeComputePass(command.gpu_encoder, 112, {
      label: "VT/feedback actual count",
    });
    if (hwFeedback && this.foldHwFeedback && hwFeedback.width > 0 && hwFeedback.height > 0) {
      const hwGroup = this.hwFoldGroups.create(this.device, {
        label: "VT/feedback HW fold group",
        layout: this.hwFoldLayout,
        entries: [
          { binding: 0, resource: { buffer: slot.gpu } },
          { binding: 1, resource: hwFeedback.idsView },
          { binding: 2, resource: hwFeedback.tableView },
        ],
      });
      noteProductionPipelineExecuted(this.device, this.foldHwFeedback);
      argumentsPass.setPipeline(this.foldHwFeedback);
      argumentsPass.setBindGroup(0, hwGroup);
      argumentsPass.dispatchWorkgroups(Math.ceil(hwFeedback.width / 8), Math.ceil(hwFeedback.height / 8), 1);
    }
    if (this.tileSlab && this.foldTiles && this.layout.tileWords > 0) {
      noteProductionPipelineExecuted(this.device, this.foldTiles);
      argumentsPass.setPipeline(this.foldTiles);
      argumentsPass.setBindGroup(0, slot.group);
      argumentsPass.dispatchWorkgroups(Math.ceil(this.layout.tileWords / 256));
    }
    noteProductionPipelineExecuted(this.device, this.prepare);
    argumentsPass.setPipeline(this.prepare);
    argumentsPass.setBindGroup(0, slot.group);
    argumentsPass.dispatchWorkgroups(1);
    argumentsPass.end();
    // A writable-storage buffer cannot also be an indirect source in the
    // same usage scope. Keep arguments in a separate 12-byte resource.
    command.copyBufferToBuffer(slot.gpu, 12 * 4, slot.indirect, 0, 12);
    const flagPass = beginNativeComputePass(command.gpu_encoder, 113, {
      label: "VT/feedback wanted and used",
    });
    noteProductionPipelineExecuted(this.device, this.finalize);
    flagPass.setPipeline(this.finalize);
    flagPass.setBindGroup(0, slot.group);
    flagPass.dispatchWorkgroupsIndirect(slot.indirect, 0);
    flagPass.end();
    command.copyBufferToBuffer(slot.gpu, 0, slot.readback, 0, VT_FEEDBACK_HEADER_WORDS * 4);
    command.copyBufferToBuffer(
      slot.gpu,
      this.layout.queue * 4,
      slot.readback,
      VT_FEEDBACK_HEADER_WORDS * 4,
      Math.min(slot.pages, this.layout.capacity) * 4,
    );
  }

  private async map(slot: Slot<T>, recovery: boolean): Promise<void> {
    if (this.stopped) {
      return;
    }
    slot.state = "mapping";
    const mappedBytes = recovery
      ? Math.ceil(slot.pages / 32) * (this.importance ? 12 : 8)
      : VT_FEEDBACK_HEADER_WORDS * 4 + Math.min(slot.pages, this.layout.capacity) * 4;
    await slot.readback.mapAsync(GPUMapMode.READ, 0, mappedBytes);
    let wanted: number[] = [],
      used: number[] = [],
      important: number[] = [];
    let overflow = false;
    try {
      if (this.stopped) {
        return;
      }
      const words = new Uint32Array(slot.readback.getMappedRange(0, mappedBytes));
      if (recovery) {
        const count = Math.ceil(slot.pages / 32);
        for (let word = 0; word < count; word++) {
          let remaining = (words[word]! | words[count + word]!) >>> 0;
          while (remaining) {
            const bit = 31 - Math.clz32(remaining & -remaining);
            const mask = 1 << bit;
            const id = word * 32 + bit;
            if (words[word]! & mask) wanted.push(id);
            if (words[count + word]! & mask) used.push(id);
            if (this.importance && words[word]! & mask && words[count * 2 + word]! & mask) important.push(id);
            remaining = (remaining & ~mask) >>> 0;
          }
        }
        this.recoveries++;
      } else {
        overflow = words[5] !== 0;
        if (!overflow) {
          const count = Math.min(words[4]!, this.layout.capacity);
          for (let i = 0; i < count; i++) {
            const item = words[VT_FEEDBACK_HEADER_WORDS + i]!;
            if (item & VT_WANTED) wanted.push(item & VT_PAGE_MASK);
            if (item & VT_USED) used.push(item & VT_PAGE_MASK);
            if (this.importance && item & VT_WANTED && item & VT_IMPORTANT)
              important.push(item & VT_PAGE_MASK);
          }
        }
      }
    } finally {
      slot.readback.unmap();
      slot.state = overflow ? "recovery" : "free";
    }
    if (overflow) {
      this.overflows++;
      return;
    }
    const snapshot = slot.snapshot!;
    slot.snapshot = null;
    this.observe({ frame: slot.frame, view: slot.view, snapshot, wanted, used, important });
  }
  evidence() {
    let oldestFrame = this.lastFrame;
    let outstanding = 0;
    for (const slot of this.slots) {
      if (slot.state !== "free") {
        outstanding++;
        oldestFrame = Math.min(oldestFrame, slot.frame);
      }
    }
    return {
      gaps: this.gaps,
      overflows: this.overflows,
      recoveries: this.recoveries,
      lastGapFrame: this.lastGapFrame,
      outstanding,
      oldestOutstandingAgeFrames: this.lastFrame - oldestFrame,
      allocatedBytes:
        this.disabled.size +
        this.slots.reduce(
          (sum, slot) => sum + slot.gpu.size + slot.readback.size + slot.indirect.size + slot.header.size,
          0,
        ),
    };
  }
  private report(error: unknown): void {
    if (!this.stopped) this.fail(error);
  }
  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.disabled.destroy();
    for (const slot of this.slots) {
      slot.snapshot = null;
      slot.gpu.destroy();
      slot.readback.destroy();
      slot.indirect.destroy();
      slot.header.destroy();
    }
    this.active = undefined;
    for (const handle of this.accountingHandles) {
      this.accounting?.destroyed(handle);
    }
    this.accountingHandles.length = 0;
  }
}
