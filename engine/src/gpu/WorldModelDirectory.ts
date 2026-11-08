import type { ModelInstanceContent } from "../scene/ModelInstance.js";
import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "./ResourceAccounting.js";
import { PreparedComputePipeline } from "./PreparedPipeline.js";
import { GpuGeometryDemandReadbackRingV1 } from "./GeometryDemandReadbackRing.js";
import { writeGpuBuffer } from "./GpuQueueEvidence.js";

export interface WorldModelDirectoryRow {
  readonly key: string;
  readonly content: ModelInstanceContent;
  readonly transform: ArrayLike<number>;
  readonly sphere?: readonly [number, number, number, number];
  readonly flags: number;
}
interface DirectoryGeneration {
  revision: number;
  readonly indices: Map<string, number>;
  readonly slots: Map<object, number>;
  bytes: Uint8Array<ArrayBuffer>;
  readonly contents: (ModelInstanceContent | undefined)[];
  readonly modelRows: number[];
  readonly freeModels: number[];
  rows: GPUBuffer;
  rowCount: number;
  readonly releaseContent: Map<number, () => void>;
  accounting?: ResourceHandle;
  readonly commands: Set<GPUCommandContext>;
  retired: boolean;
  lastFence: Promise<void>;
}
interface DemandContext {
  readonly view: object;
  readonly shadow: boolean;
  readonly uniform: GPUBuffer;
  readonly bits: GPUBuffer;
  readonly readback: GpuGeometryDemandReadbackRingV1;
  readonly accounting: readonly ResourceHandle[];
  readonly commands: Set<GPUCommandContext>;
  readonly receipts: Map<number, { generation: DirectoryGeneration; revision: number; viewRevision: number }>;
  group?: GPUBindGroup;
  groupRows?: GPUBuffer;
  lastWords?: Uint32Array;
  demanded: ReadonlySet<object>;
  frame: number;
  generation: number;
  viewRevision: number;
  planes?: Float32Array;
  retired: boolean;
  destroyed: boolean;
}

/** One Scene/device's light model/placement directory. Scene membership stays
 * authored and complete. Delayed GPU demand controls model preparation only;
 * it never creates a current-frame visible list or waits on readback. */
export class WorldModelDirectory {
  private readonly contexts = new Map<object, DemandContext>();
  private readonly retiredContexts = new Set<DemandContext>();
  private readonly generations = new Set<DirectoryGeneration>();
  private readonly pipelines: PreparedComputePipeline;
  private readonly layout: GPUBindGroupLayout;
  private readonly desired = new Set<object>();
  private readonly queryConsumers = new Set<object>();
  private generation?: DirectoryGeneration;
  private revision = 0;
  private readonly rowKeys: string[] = [];
  private destroyed = false;
  private failure: unknown;
  private explicit = false;
  private recoveryDemand?: ReadonlySet<object>;
  private prepared = false;
  private readonly maxModels = 65536;
  private readonly wordCount = this.maxModels / 32;

  constructor(
    private readonly device: GPUDevice,
    private readonly changed: () => void,
    private readonly accounting?: ResourceAccounting
  ) {
    this.layout = device.createBindGroupLayout({
      label: "Model directory/layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 112 } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage", minBindingSize: 32 }
        },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage", minBindingSize: 4 } }
      ]
    });
    this.pipelines = new PreparedComputePipeline(device, {
      label: "Model directory/frustum demand",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: device.createShaderModule({ code: WORLD_MODEL_DEMAND_WGSL }),
        entryPoint: "demand_models"
      }
    });
    const owner = new WeakRef(this);
    void device.lost.then(() => owner.deref()?.destroy());
  }

  get ready(): Promise<void> {
    return this.pipelines.prepare().then(() => {
      if (this.destroyed) throw new Error("Model directory was retired during pipeline preparation");
      this.prepared = true;
    });
  }
  get isReady(): boolean {
    return this.prepared && this.hasDirectory;
  }
  get error(): unknown {
    return this.failure;
  }
  get modelCount(): number {
    return this.generation?.slots.size ?? 0;
  }
  get revisionId(): number {
    return this.revision;
  }
  get hasDirectory(): boolean {
    return this.generation !== undefined;
  }
  get demandedIdentities(): ReadonlySet<object> {
    return this.desired;
  }
  get explicitPreload(): boolean {
    return this.explicit;
  }
  /** CPU identities only. Device-local slots and feedback are never replayed.
   * Keep the previous complete prepared domain until fresh view feedback arrives. */
  restoreDemand(identities: ReadonlySet<object>): void {
    if (this.hasDirectory) throw new Error("Recovery demand must precede directory publication");
    this.recoveryDemand = identities;
  }
  *demandedContents(): Iterable<ModelInstanceContent> {
    const generation = this.generation;
    if (!generation) return;
    for (const identity of this.desired) {
      const slot = generation.slots.get(identity);
      if (slot === undefined) throw new Error("Model demand escaped its directory generation");
      yield generation.contents[slot]!;
    }
  }
  get demandKnown(): boolean {
    return (
      this.explicit ||
      this.recoveryDemand !== undefined ||
      this.queryConsumers.size > 0 ||
      this.modelCount === 0 ||
      (this.contexts.size > 0 &&
        [...this.contexts.values()].every((context) => context.generation === this.generation?.revision))
    );
  }

  preloadAll(enabled: boolean): void {
    if (this.explicit === enabled) return;
    this.explicit = enabled;
    this.rebuildDemand();
  }
  queryDemand(consumer: object, enabled: boolean): void {
    const changed = enabled ? !this.queryConsumers.has(consumer) : this.queryConsumers.has(consumer);
    if (!changed) return;
    if (enabled) this.queryConsumers.add(consumer);
    else this.queryConsumers.delete(consumer);
    this.rebuildDemand();
  }
  wants(content: ModelInstanceContent): boolean {
    return this.desired.has(content.identity);
  }
  contains(identity: object): boolean {
    return this.generation?.slots.has(identity) ?? false;
  }

  /** Initial/full snapshot callers use the same delta owner. Production scene
   * journals call patch directly and never repack the complete directory. */
  publish(rows: readonly WorldModelDirectoryRow[]): void {
    const keys = new Set(rows.map((row) => row.key));
    if (keys.size !== rows.length) throw new Error("Duplicate model directory row identity");
    this.patch(
      rows,
      [...(this.generation?.indices.keys() ?? [])].filter((key) => !keys.has(key))
    );
  }

  /** Stable model slots and dense placement rows. Only changed rows are uploaded;
   * a removed row moves the tail. Queue ordering protects submitted readers,
   * while unsubmitted readers prohibit mutation. Receipts also carry revision. */
  patch(upserts: readonly WorldModelDirectoryRow[], removed: readonly string[]): void {
    if (this.destroyed) throw new Error("Model directory is destroyed");
    let generation = this.generation;
    if (generation && [...generation.commands].some((command) => !command.closed)) {
      throw new Error("Cannot change directory membership with an unsubmitted reader");
    }
    const seen = new Set<string>();
    for (const row of upserts) {
      if (seen.has(row.key)) throw new Error("Duplicate model directory row identity");
      seen.add(row.key);
    }
    const maximum = Math.min(
      this.device.limits.maxBufferSize,
      this.device.limits.maxStorageBufferBindingSize
    );
    const removedKeys = new Set(removed);
    let required = generation?.rowCount ?? 0;
    for (const key of removedKeys) if (generation?.indices.has(key)) required--;
    for (const row of upserts) if (!generation?.indices.has(row.key) || removedKeys.has(row.key)) required++;
    if (!Number.isSafeInteger(required * 32) || required * 32 > maximum) {
      throw new RangeError("Complete model directory exceeds device limits");
    }
    if (!generation) {
      const capacity = Math.min(
        maximum,
        Math.max(32, 2 ** Math.ceil(Math.log2(Math.max(32, required * 32))))
      );
      const rows = this.device.createBuffer({
        label: "World/model directory",
        size: capacity,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const accounting = this.accounting?.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "World/model directory",
          label: rows.label,
          bytes: rows.size
        },
        rows
      );
      generation = {
        revision: 0,
        contents: [],
        modelRows: [],
        freeModels: [],
        indices: new Map(),
        slots: new Map(),
        bytes: new Uint8Array(capacity),
        rows,
        rowCount: 0,
        releaseContent: new Map(),
        accounting,
        commands: new Set(),
        retired: false,
        lastFence: Promise.resolve()
      };
      this.generation = generation;
      this.generations.add(generation);
    }
    const current = generation;
    const touched = new Set<number>();
    const inverse = this.rowKeys;
    const releaseModel = (slot: number): void => {
      current.modelRows[slot] = current.modelRows[slot]! - 1;
      if (current.modelRows[slot]) return;
      const content = current.contents[slot]!;
      current.slots.delete(content.identity);
      current.contents[slot] = undefined;
      current.freeModels.push(slot);
      const release = current.releaseContent.get(slot)!;
      current.releaseContent.delete(slot);
      void current.lastFence.then(release, (error) => {
        this.failure = error;
        this.changed();
      });
    };
    const remove = (key: string): void => {
      const index = current.indices.get(key);
      if (index === undefined) return;
      const data = new DataView(current.bytes.buffer);
      releaseModel(data.getUint32(index * 32 + 16, true));
      const tail = --current.rowCount;
      if (index !== tail) {
        current.bytes.copyWithin(index * 32, tail * 32, tail * 32 + 32);
        const moved = inverse[tail]!;
        inverse[index] = moved;
        current.indices.set(moved, index);
        touched.add(index);
      }
      inverse.pop();
      current.indices.delete(key);
    };
    // Stage semantic checks before the first GPU mutation. A failed CPU update
    // is fatal to this owner; it cannot acknowledge a partially applied journal.
    try {
      const counts = new Map<object, number>();
      const adjust = (identity: object, change: number): void => {
        const slot = current.slots.get(identity);
        counts.set(
          identity,
          (counts.get(identity) ?? (slot === undefined ? 0 : current.modelRows[slot]!)) + change
        );
      };
      const removeCount = (key: string): void => {
        const index = current.indices.get(key);
        if (index === undefined) return;
        const slot = new DataView(current.bytes.buffer).getUint32(index * 32 + 16, true);
        adjust(current.contents[slot]!.identity, -1);
      };
      for (const key of removedKeys) removeCount(key);
      for (const row of upserts) {
        if (!removedKeys.has(row.key)) removeCount(row.key);
        adjust(row.content.identity, 1);
      }
      let models = current.slots.size;
      for (const [identity, count] of counts) {
        if (count < 0) throw new Error("Directory model reference underflow");
        models += Number(count > 0) - Number(current.slots.has(identity));
      }
      if (models > this.maxModels) throw new RangeError("Model slot capacity exceeded");
      for (const key of removed) remove(key);
      // Release all replaced identities before admitting their replacements;
      // a legal transaction at the model limit needs no temporary extra slot.
      for (const row of upserts) {
        const index = current.indices.get(row.key);
        if (index === undefined) continue;
        const slot = new DataView(current.bytes.buffer).getUint32(index * 32 + 16, true);
        if (current.contents[slot]!.identity !== row.content.identity) remove(row.key);
      }
      for (const row of upserts) {
        let index = current.indices.get(row.key);
        if (index !== undefined) {
          const oldSlot = new DataView(current.bytes.buffer).getUint32(index * 32 + 16, true);
          if (current.contents[oldSlot]!.identity !== row.content.identity) {
            remove(row.key);
            index = undefined;
          }
        }
        let slot = current.slots.get(row.content.identity);
        if (slot === undefined) {
          slot = current.freeModels.pop() ?? current.contents.length;
          const release = row.content.retain();
          current.contents[slot] = row.content;
          current.modelRows[slot] = 0;
          current.slots.set(row.content.identity, slot);
          current.releaseContent.set(slot, release);
        }
        if (index === undefined) {
          index = current.rowCount++;
          current.indices.set(row.key, index);
          inverse[index] = row.key;
          current.modelRows[slot] = current.modelRows[slot]! + 1;
        }
        const bytes = new Uint8Array(32);
        packDirectoryRow(new DataView(bytes.buffer), 0, row, slot);
        if (index * 32 + 32 > current.bytes.length) {
          const capacity = Math.min(maximum, Math.max(index * 32 + 32, current.bytes.length * 2));
          const next = new Uint8Array(capacity);
          next.set(current.bytes);
          current.bytes = next;
        }
        current.bytes.set(bytes, index * 32);
        touched.add(index);
      }
      const bytes = Math.max(32, current.rowCount * 32);
      if (bytes > current.rows.size) {
        const previous = current.rows,
          oldAccounting = current.accounting;
        const buffer = this.device.createBuffer({
          label: "World/model directory",
          size: current.bytes.length,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        });
        current.rows = buffer;
        current.accounting = this.accounting?.created(
          {
            kind: "buffer",
            category: "resident",
            owner: "World/model directory",
            label: buffer.label,
            bytes: buffer.size
          },
          buffer
        );
        writeGpuBuffer(
          this.device.queue,
          "World/model directory growth",
          buffer,
          0,
          current.bytes.subarray(0, bytes)
        );
        void current.lastFence.then(
          () => {
            previous.destroy();
            if (oldAccounting) this.accounting!.destroyed(oldAccounting);
          },
          (error) => {
            this.failure = error;
            this.changed();
          }
        );
      } else {
        for (const index of touched)
          if (index < current.rowCount) {
            writeGpuBuffer(
              this.device.queue,
              "World/model directory delta",
              current.rows,
              index * 32,
              current.bytes.subarray(index * 32, index * 32 + 32)
            );
          }
      }
      current.revision = ++this.revision;
      for (const context of this.contexts.values()) {
        for (const identity of context.demanded) {
          if (!current.slots.has(identity)) (context.demanded as Set<object>).delete(identity);
        }
        context.generation = -1;
      }
      this.rebuildDemand();
    } catch (error) {
      this.failure = error;
      this.changed();
      throw error;
    }
  }

  /** Field-only changes preserve model IDs, row ordinals and buffer ownership.
   * Caller commits these writes after submitting the authoring field patch.
   * Previously submitted readers see the old bytes by queue order. */
  updateRows(rows: readonly WorldModelDirectoryRow[]): void {
    const generation = this.generation;
    if (!generation || this.destroyed) throw new Error("Model directory is unavailable");
    if ([...generation.commands].some((command) => !command.closed))
      throw new Error("Cannot update model directory while a reader is unsubmitted");
    const updates: { index: number; bytes: Uint8Array<ArrayBuffer> }[] = [];
    const seen = new Set<number>();
    for (const row of rows) {
      const index = generation.indices.get(row.key),
        slot = generation.slots.get(row.content.identity);
      if (index === undefined || slot === undefined || seen.has(index))
        throw new Error("Model directory field update changed membership or duplicated a row");
      seen.add(index);
      const bytes = new Uint8Array(32);
      packDirectoryRow(new DataView(bytes.buffer), 0, row, slot);
      const old = generation.bytes.subarray(index * 32, index * 32 + 32);
      if (new DataView(old.buffer, old.byteOffset, 32).getUint32(16, true) !== slot)
        throw new Error("Model directory field update changed content identity");
      if (bytes.some((value, at) => value !== old[at])) updates.push({ index, bytes });
    }
    if (!updates.length) return;
    // All identities are checked before the first write. A device/queue failure
    // is fatal to this owner, never acknowledged as a successful field update.
    try {
      for (const { index, bytes } of updates) {
        writeGpuBuffer(this.device.queue, "World/model directory fields", generation.rows, index * 32, bytes);
        generation.bytes.set(bytes, index * 32);
      }
    } catch (error) {
      this.failure = error;
      this.changed();
      throw error;
    }
    generation.revision = ++this.revision;
    for (const context of this.contexts.values()) context.generation = -1;
  }

  private rebuildDemand(): void {
    const next = new Set<object>();
    if (this.explicit || this.queryConsumers.size > 0) {
      for (const content of this.generation?.contents ?? []) if (content) next.add(content.identity);
    } else {
      for (const identity of this.recoveryDemand ?? []) {
        if (this.generation?.slots.has(identity)) next.add(identity);
      }
      for (const context of this.contexts.values())
        for (const identity of context.demanded) next.add(identity);
    }
    if (next.size === this.desired.size && [...next].every((identity) => this.desired.has(identity))) return;
    this.desired.clear();
    for (const identity of next) this.desired.add(identity);
    this.changed();
  }

  private context(view: object, shadow: boolean): DemandContext {
    let context = this.contexts.get(view);
    if (context) {
      if (context.shadow !== shadow) throw new Error("Model demand context changed its role");
      return context;
    }
    if (this.contexts.size + this.retiredContexts.size >= 32)
      throw new RangeError("Model demand feedback context capacity exceeded");
    const buffers: GPUBuffer[] = [],
      handles: ResourceHandle[] = [];
    const allocate = (label: string, size: number, usage: GPUBufferUsageFlags) => {
      const buffer = this.device.createBuffer({ label, size, usage });
      buffers.push(buffer);
      if (this.accounting)
        handles.push(
          this.accounting.created(
            { kind: "buffer", category: "transient", owner: "World/model feedback", label, bytes: size },
            buffer
          )
        );
      return buffer;
    };
    let ring: GpuGeometryDemandReadbackRingV1 | undefined;
    try {
      const uniform = allocate("Model demand/View", 112, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const bits = allocate(
        "Model demand/bitset",
        this.wordCount * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      ring = new GpuGeometryDemandReadbackRingV1({ device: this.device, bytesPerSlot: this.wordCount * 4 });
      if (this.accounting)
        handles.push(
          this.accounting.created({
            kind: "buffer",
            category: "readback",
            owner: "World/model feedback",
            label: "Model feedback three-slot readback ring",
            bytes: this.wordCount * 4 * 3
          })
        );
      context = {
        view,
        shadow,
        uniform,
        bits,
        readback: ring,
        accounting: handles,
        commands: new Set(),
        receipts: new Map(),
        demanded: new Set(),
        frame: -1,
        generation: -1,
        viewRevision: 0,
        retired: false,
        destroyed: false
      };
      this.contexts.set(view, context);
      return context;
    } catch (error) {
      ring?.destroy();
      for (const buffer of buffers) buffer.destroy();
      for (const handle of handles) this.accounting!.destroyed(handle);
      throw error;
    }
  }

  encode(
    command: GPUCommandContext,
    view: object,
    volume: GeometryHierarchyView,
    frame: number,
    shadow = false
  ): void {
    const generation = this.generation;
    if (!generation || this.destroyed) return;
    const context = this.context(view, shadow);
    const data = new Uint8Array(112),
      floats = new Float32Array(data.buffer),
      words = new Uint32Array(data.buffer);
    for (let plane = 0; plane < 6; plane++) floats.set(volume.frustumPlanes[plane]!, plane * 4);
    const planes = floats.subarray(0, 24);
    if (!context.planes || planes.some((value, index) => value !== context.planes![index])) {
      context.planes = planes.slice();
      context.viewRevision++;
      context.generation = -1;
    }
    // An unchanged view and directory have exactly the same model set. Keep
    // the accepted demand without another scan, atomics or readback. During
    // continuous motion accept monotonically newer delayed results rather than
    // invalidating every result before it can reach the CPU.
    if (context.generation === generation.revision) return;
    words[24] = generation.rowCount;
    words[25] = shadow ? 2 : 0;
    writeGpuBuffer(this.device.queue, "Model demand/View", context.uniform, 0, data);
    command.gpu_encoder.clearBuffer(context.bits);
    if (context.groupRows !== generation.rows) {
      context.groupRows = generation.rows;
      context.group = this.device.createBindGroup({
        layout: this.layout,
        entries: [context.uniform, generation.rows, context.bits].map((buffer, binding) => ({
          binding,
          resource: { buffer }
        }))
      });
    }
    if (generation.rowCount > 0) {
      const pass = command.gpu_encoder.beginComputePass({ label: "World/model demand" });
      pass.setPipeline(this.pipelines.requirePrepared());
      pass.setBindGroup(0, context.group!);
      const count = Math.ceil(generation.rowCount / 64),
        maximum = this.device.limits.maxComputeWorkgroupsPerDimension;
      pass.dispatchWorkgroups(Math.min(maximum, count), Math.max(1, Math.ceil(count / maximum)));
      pass.end();
    }
    const slot = context.readback.encode(command.gpu_encoder, context.bits, frame);
    if (slot !== undefined) {
      context.receipts.set(frame, {
        generation,
        revision: generation.revision,
        viewRevision: context.viewRevision
      });
      command.onFinished.addOne(() => context.readback.commit(slot));
      command.onAborted.addOne(() => {
        context.readback.cancel(slot);
        context.receipts.delete(frame);
      });
    }
    if (!context.commands.has(command)) {
      context.commands.add(command);
      generation.commands.add(command);
      const release = () => {
        context.commands.delete(command);
        generation.commands.delete(command);
        this.tryDestroyGeneration(generation);
        if (context.retired) this.tryDestroyContext(context);
      };
      command.observeSubmission({
        submitted: (fence) => {
          generation.lastFence = fence;
          void fence.then(
            () => {
              release();
              if (!context.retired)
                void this.poll(context, frame + 1).catch((error) => {
                  if (!this.destroyed && !context.retired) {
                    this.failure = error;
                    this.changed();
                  }
                });
            },
            (error) => {
              release();
              this.failure = error;
              this.changed();
            }
          );
        },
        aborted: release,
        failed: (error) => {
          this.failure = error;
          this.changed();
        }
      });
    }
  }

  private async poll(context: DemandContext, completed: number): Promise<void> {
    let results;
    try {
      results = await context.readback.poll(completed);
    } catch (error) {
      for (const frame of context.receipts.keys()) if (frame < completed) context.receipts.delete(frame);
      throw error;
    }
    if (this.destroyed || context.retired) return;
    for (const result of results) {
      try {
        const receipt = context.receipts.get(result.frameIndex);
        const generation = receipt?.generation;
        if (
          !generation ||
          generation !== this.generation ||
          receipt!.revision !== generation.revision ||
          result.frameIndex < context.frame
        )
          continue;
        const bits = new Uint32Array(result.bytes);
        const currentView = receipt!.viewRevision === context.viewRevision;
        if (
          currentView &&
          context.generation === generation.revision &&
          context.lastWords &&
          bits.every((value, index) => value === context.lastWords![index])
        ) {
          context.frame = result.frameIndex;
          continue;
        }
        const desired = new Set<object>();
        for (let word = 0; word < bits.length; word++) {
          let value = bits[word]!;
          while (value) {
            const bit = 31 - Math.clz32(value & -value),
              index = word * 32 + bit;
            const content = generation.contents[index];
            if (!content) throw new Error("GPU model feedback escaped its source generation");
            desired.add(content.identity);
            value &= value - 1;
          }
        }
        context.frame = result.frameIndex;
        context.generation = currentView ? generation.revision : -1;
        context.demanded = desired;
        context.lastWords = bits;
        if (currentView) this.recoveryDemand = undefined;
      } finally {
        context.receipts.delete(result.frameIndex);
        context.readback.release(result.slotIndex);
      }
    }
    this.rebuildDemand();
  }

  releaseView(view: object): void {
    const context = this.contexts.get(view);
    if (!context) return;
    this.contexts.delete(view);
    context.retired = true;
    this.retiredContexts.add(context);
    this.tryDestroyContext(context);
    this.rebuildDemand();
  }
  private tryDestroyContext(context: DemandContext): void {
    if (context.destroyed || context.commands.size > 0) return;
    context.destroyed = true;
    context.readback.destroy();
    context.group = undefined;
    context.groupRows = undefined;
    context.lastWords = undefined;
    context.receipts.clear();
    context.uniform.destroy();
    context.bits.destroy();
    for (const handle of context.accounting) this.accounting!.destroyed(handle);
    this.retiredContexts.delete(context);
  }
  private tryDestroyGeneration(generation: DirectoryGeneration): void {
    if (generation.retired && generation.commands.size === 0) this.destroyGeneration(generation);
  }
  async dispose(fence: Promise<void>): Promise<void> {
    await fence;
    this.destroy();
  }
  private destroyGeneration(generation: DirectoryGeneration): void {
    if (!this.generations.delete(generation)) return;
    generation.rows.destroy();
    if (generation.accounting) this.accounting!.destroyed(generation.accounting);
    for (const release of generation.releaseContent.values()) release();
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const context of [...this.contexts.values(), ...this.retiredContexts]) {
      context.commands.clear();
      context.retired = true;
      this.tryDestroyContext(context);
    }
    this.contexts.clear();
    for (const generation of this.generations) this.destroyGeneration(generation);
    this.generation = undefined;
    this.queryConsumers.clear();
    this.desired.clear();
    this.recoveryDemand = undefined;
  }

  evidence() {
    return {
      revision: this.revision,
      authoredRows: this.generation?.rowCount ?? 0,
      models: this.modelCount,
      demandedModels: this.desired.size,
      demandKnown: this.demandKnown,
      gpuDirectoryBytes: [...this.generations].reduce((sum, generation) => sum + generation.rows.size, 0),
      feedbackBytes: (this.contexts.size + this.retiredContexts.size) * (112 + this.wordCount * 16),
      contexts: this.contexts.size,
      retiringContexts: this.retiredContexts.size,
      queryConsumers: this.queryConsumers.size,
      explicitPreload: this.explicit,
      error: this.failure instanceof Error ? this.failure.message : (this.failure ?? null)
    };
  }
}

/** Local integration. Complete fixed model bitset, no append overflow, no
 * fixed subgroup width. 64 lanes/linear row scan, one atomicOr per accepted
 * row; readback is 8KiB/context and never controls the same submitted frame. */
export const WORLD_MODEL_DEMAND_WGSL = /* wgsl */ `
struct View { planes: array<vec4<f32>, 6>, count: u32, required: u32, a: u32, b: u32 };
struct Row { sphere: vec4<f32>, model: u32, flags: u32, unbounded: u32, reserved: u32 };
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> rows: array<Row>;
@group(0) @binding(2) var<storage, read_write> bits: array<atomic<u32>>;
@compute @workgroup_size(64)
fn demand_models(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) grid: vec3<u32>) {
  let index = id.x + id.y * grid.x * 64u;
  if (index >= view.count) { return; }
  let row = rows[index];
  if ((row.flags & 1u) == 0u || (row.flags & view.required) != view.required) { return; }
  if (row.unbounded == 0u) {
    for (var plane = 0u; plane < 6u; plane++) {
      let p = view.planes[plane];
      let rounding = (dot(abs(p.xyz), abs(row.sphere.xyz)) + abs(p.w)) * 0.00000095367431640625;
      if (dot(p.xyz, row.sphere.xyz) + p.w < -row.sphere.w * length(p.xyz) - rounding) { return; }
    }
  }
  atomicOr(&bits[row.model / 32u], 1u << (row.model % 32u));
}
`;

function packDirectoryRow(view: DataView, at: number, input: WorldModelDirectoryRow, slot: number): void {
  view.setUint32(at + 16, slot, true);
  view.setUint32(at + 20, input.flags, true);
  if (!input.sphere) {
    view.setUint32(at + 24, 1, true);
    return;
  }
  const m = input.transform,
    sphere = input.sphere;
  const center = [0, 1, 2].map(
    (axis) => m[axis]! * sphere[0] + m[4 + axis]! * sphere[1] + m[8 + axis]! * sphere[2] + m[12 + axis]!
  );
  const packedCenter = center.map(Math.fround);
  // Gershgorin upper bound on the spectral norm, identical scale semantics
  // to hierarchy LOD (orthogonal transforms are exact; shear conservative).
  let scaleSquared = 0;
  for (let column = 0; column < 3; column++) {
    let sum = 0;
    for (let other = 0; other < 3; other++) {
      let dot = 0;
      for (let axis = 0; axis < 3; axis++) dot += m[column * 4 + axis]! * m[other * 4 + axis]!;
      sum += Math.abs(dot);
    }
    scaleSquared = Math.max(scaleSquared, sum);
  }
  const radius =
    sphere[3] * Math.sqrt(scaleSquared) +
    Math.hypot(...center.map((value, axis) => value - packedCenter[axis]!));
  // Small relative inflation covers f32 center/dot evaluation. Infinite or
  // unrepresentable spheres remain unbounded and cannot be rejected.
  const packedRadius = Math.fround(radius * (1 + 2 ** -20) + 2 ** -120);
  if (!packedCenter.every(Number.isFinite) || !Number.isFinite(packedRadius)) {
    view.setUint32(at + 24, 1, true);
  } else {
    packedCenter.forEach((value, axis) => view.setFloat32(at + axis * 4, value, true));
    view.setFloat32(at + 12, packedRadius, true);
  }
}
