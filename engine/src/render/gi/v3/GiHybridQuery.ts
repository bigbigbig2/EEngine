import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../../gpu/ResourceAccounting.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";
import { validateWorldRayBindings } from "../../rayquery/WorldRayBindings.js";
import {
  GI_HYBRID_QUERY_WGSL,
  GI_QUERY_FIELD_WGSL,
} from "../../../shaders/gi_hybrid_query.js";
import { GI_QUERY_ABI as ABI } from "./GiQueryAbi.js";
import type { GiBrickPoolSnapshot } from "./GiBrickPool.js";
import type { GiVoxelStore } from "./GiVoxelStore.js";

export interface GiQueryWindow {
  readonly begin: number;
  readonly store: GiVoxelStore;
}
export interface GiQueryEpoch {
  readonly device: number;
  readonly origin: number;
  readonly light: number;
  readonly environment: number;
  /** zero is the world cohort; screen cohorts must have a nonzero camera epoch. */
  readonly camera: number;
}
export interface GiQueryBatchSettings {
  readonly rayCount: number;
  readonly queueCapacity: number;
  readonly stepsPerRound: number;
  readonly rounds: number;
  readonly epoch: GiQueryEpoch;
  readonly maximumBytes: number;
}

export function giQueryRoundStorage(rounds: number, alignment: number) {
  const stride = Math.ceil(16 / alignment) * alignment;
  const headers = Math.ceil((rounds + 1) / 2) * ABI.queueHeaderWords * 4;
  return { stride, headers, bytes: stride * (rounds + 2) + headers * 2 };
}

const storage = (binding: number, write = false): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: write ? "storage" : "read-only-storage" },
});
const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: "uniform" },
});

/** Query-owned resources retire after the final successful fence. A failed
 * queue prefix does not authorize reuse; confirmed device loss tears it down. */
export class GiQueryResources {
  readonly buffers: GPUBuffer[] = [];
  private readonly handles: ResourceHandle[] = [];
  private readonly commands = new Set<GPUCommandContext>();
  private readonly observed = new WeakSet<GPUCommandContext>();
  private completion: Promise<void> = Promise.resolve();
  private retiring = false;
  protected destroyed = false;
  protected poisoned = false;
  protected readonly done: Promise<void>;
  private resolve!: () => void;
  protected readonly releases: (() => void)[] = [];
  protected externalBytes = 0;

  constructor(
    readonly device: GPUDevice,
    private readonly ceiling: number,
    private readonly accounting?: ResourceAccounting,
  ) {
    this.done = new Promise((resolve) => {
      this.resolve = resolve;
    });
    void device.lost.then(() => this.destroy());
  }
  get byteLength(): number {
    return this.externalBytes + this.buffers.reduce((sum, buffer) => sum + buffer.size, 0);
  }
  get valid(): boolean {
    return !this.destroyed && !this.poisoned;
  }
  allocate(
    bytes: number,
    usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  ): GPUBuffer {
    const size = Math.max(16, bytes);
    const binding = (usage & GPUBufferUsage.STORAGE) !== 0;
    if (
      !this.valid ||
      !Number.isSafeInteger(size) ||
      size % 4 !== 0 ||
      this.byteLength + size > this.ceiling ||
      size > this.device.limits.maxBufferSize ||
      (binding && size > this.device.limits.maxStorageBufferBindingSize)
    ) {
      throw new RangeError("GI query complete resource capacity rejected before allocation");
    }
    const buffer = this.device.createBuffer({ label: "GI V3/M3 query", size, usage });
    this.buffers.push(buffer);
    if (this.accounting !== undefined) {
      this.handles.push(
        this.accounting.created({ kind: "buffer", owner: "GI V3/M3 query", bytes: size }, buffer),
      );
    }
    return buffer;
  }
  observe(command: GPUCommandContext, producer = false): void {
    if (!this.valid || this.retiring || command.closed || command.device !== this.device) {
      throw new Error("GI query requires a live captured device and command");
    }
    if (this.observed.has(command)) {
      return;
    }
    this.observed.add(command);
    this.commands.add(command);
    command.observeSubmission({
      submitted: (fence) => {
        this.commands.delete(command);
        this.completion = Promise.all([this.completion, fence]).then(() => undefined);
        void this.completion.catch(() => {
          this.poisoned = true;
        });
        this.collect();
      },
      aborted: () => {
        this.commands.delete(command);
        this.poisoned ||= producer;
        this.collect();
      },
      failed: (error) => {
        this.commands.delete(command);
        this.poisoned = true;
        this.completion = Promise.reject(error);
        void this.completion.catch(() => undefined);
      },
    });
  }
  retire(): Promise<void> {
    if (!this.retiring && !this.destroyed) {
      this.retiring = true;
      for (const handle of this.handles) {
        this.accounting!.setRetired(handle, true);
      }
    }
    this.collect();
    return this.done;
  }
  private collect(): void {
    if (this.retiring && !this.destroyed && this.commands.size === 0) {
      void this.completion.then(
        () => this.destroy(),
        () => {
          this.poisoned = true;
        },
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
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
    for (const release of this.releases) {
      release();
    }
    this.resolve();
  }
}

interface SpatialNode {
  low: number[];
  high: number[];
  left: number;
  right: number;
  escape: number;
  brick: number;
  complete: boolean;
  depth: number;
}

/** Complete captured M1 directory + immutable M2 window mappings. Unknown rows
 * have leaves too; absence of an M2 window can never create a known-empty hole. */
export class GiHybridQuery extends GiQueryResources {
  readonly parameters: GPUBuffer;
  readonly nodes: GPUBuffer;
  readonly bricks: GPUBuffer;
  readonly masks: GPUBuffer;
  readonly distance: GPUBuffer;
  readonly sceneBounds: GPUBuffer;
  readonly diagnostics: GPUBuffer;
  private readonly pipelines = new Map<string, GPUComputePipeline>();
  private classifyGroup!: GPUBindGroup;
  private sceneGroups!: readonly GPUBindGroup[];
  private readonly fieldGroups: (readonly GPUBindGroup[])[] = [];
  private readonly reductions: { groups: readonly GPUBindGroup[]; count: number }[] = [];
  readonly windowParameters: GPUBuffer[] = [];
  private encoded = false;
  private references = 1;
  private retiringOwner = false;
  private producer: GPUCommandContext | null = null;
  private readonly observedUses = new WeakSet<GPUCommandContext>();
  private reservedBatchBytes = 0;
  private availableBatchBytes: (() => number) | undefined;

  /** Includes in-flight preparation and retired batches until their final fence. */
  get allocatedBytes(): number {
    return this.byteLength + this.reservedBatchBytes;
  }

  reserveBatch(bytes: number): () => void {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      !this.valid ||
      this.retiringOwner ||
      this.allocatedBytes + bytes > this.maximumBytes ||
      bytes > (this.availableBatchBytes?.() ?? Infinity)
    ) {
      throw new RangeError("GI query batches exceed complete owner admission");
    }
    this.reservedBatchBytes += bytes;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.reservedBatchBytes -= bytes;
      }
    };
  }

  private constructor(
    readonly source: GiBrickPoolSnapshot,
    readonly windows: readonly GiQueryWindow[],
    private readonly maximumBytes: number,
    readonly distanceEnabled: boolean,
    readonly diagnosticsEnabled: boolean,
    private readonly baseVoxelSize: number | undefined,
    accounting?: ResourceAccounting,
  ) {
    super(source.device, maximumBytes, accounting);
    try {
      source.retain();
      this.releases.push(() => source.release());
      for (const entry of windows) {
        this.releases.push(entry.store.retainQuery());
      }
      this.parameters = this.allocate(96, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const n = source.bricks.length;
      this.nodes = this.allocate(Math.max(1, n * 2) * ABI.nodeWords * 4);
      this.bricks = this.allocate(Math.max(1, n) * ABI.brickWords * 4);
      const fields = windows.reduce((sum, entry) => sum + entry.store.brickCount, 0);
      this.masks = this.allocate(Math.max(1, fields) * ABI.cellMaskWords * 4);
      this.distance = this.allocate(distanceEnabled ? Math.max(1, fields) * 512 * 4 : 16);
      this.sceneBounds = this.allocate(32);
      this.diagnostics = this.allocate(ABI.controlWords * 4);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(input: {
    source: GiBrickPoolSnapshot;
    windows: readonly GiQueryWindow[];
    maximumBytes: number;
    /** Experimental cost probe only. Regular traversal pays no distance-field tax. */
    diagnosticEnableDistance?: boolean;
    diagnostics?: boolean;
    baseVoxelSize?: number;
    accounting?: ResourceAccounting;
    /** Composition root admission, including other active and retired owners. */
    availableBatchBytes?: () => number;
  }): Promise<GiHybridQuery> {
    const { source } = input;
    const windows = [...input.windows].sort((a, b) => a.begin - b.begin);
    const maximum = source.device.limits;
    if (
      !source.valid ||
      source.bricks.length * 2 > maximum.maxComputeWorkgroupsPerDimension * 128 ||
      maximum.maxComputeWorkgroupSizeX < 128 ||
      maximum.maxComputeInvocationsPerWorkgroup < 128 ||
      maximum.maxComputeWorkgroupStorageSize < ABI.fieldWorkgroupStorageBytes
    ) {
      throw new RangeError("GI query directory/workgroup capacity rejected");
    }
    const fieldLayouts = [uniform(0), ...Array.from({ length: 7 }, (_, i) => storage(i + 1, true))];
    validateWorldRayBindings(maximum, [{ entries: fieldLayouts }]);
    let last = 0;
    for (const entry of windows) {
      if (
        !entry.store.valid ||
        entry.store.source.device !== source.device ||
        !Number.isInteger(entry.begin) ||
        entry.begin < last ||
        entry.begin + entry.store.brickCount > source.bricks.length
      ) {
        throw new Error("GI query windows must be disjoint, complete, live geometry ranges");
      }
      for (let i = 0; i < entry.store.brickCount; i++) {
        const old = entry.store.source.bricks[entry.store.brickBegin + i]!;
        const current = source.bricks[entry.begin + i]!;
        if (
          old.key !== current.key ||
          entry.store.source.materialRevision !== source.materialRevision ||
          entry.store.source.coverageRevision !== source.coverageRevision ||
          entry.store.source.sourceSignature !== source.sourceSignature
        ) {
          throw new Error("GI query window/source/material capture mismatch");
        }
      }
      if (entry.store.brickCount > maximum.maxComputeWorkgroupsPerDimension) {
        throw new RangeError("GI distance window dispatch exceeds negotiated capacity");
      }
      last = entry.begin + entry.store.brickCount;
    }
    if (
      !Number.isSafeInteger(input.maximumBytes) ||
      input.maximumBytes < 1 ||
      (input.baseVoxelSize !== undefined &&
        (!Number.isFinite(input.baseVoxelSize) || input.baseVoxelSize <= 0))
    ) {
      throw new RangeError("GI query requires an admitted finite spatial domain");
    }
    const n = Math.max(1, source.bricks.length),
      mapped = windows.reduce((sum, entry) => sum + entry.store.brickCount, 0);
    const sizes = [
      96,
      n * ABI.nodeWords * 8,
      n * ABI.brickWords * 4,
      Math.max(1, mapped) * ABI.cellMaskWords * 4,
      input.diagnosticEnableDistance ? Math.max(1, mapped) * 2048 : 16,
      32,
      64,
      n * 8,
    ];
    const overhead = windows.length * 32 + (Math.ceil(Math.log2(n)) + 1) * 16;
    const total = sizes.reduce((sum, bytes) => sum + bytes, overhead);
    if (
      !Number.isSafeInteger(total) ||
      total > input.maximumBytes ||
      sizes.some((bytes) => bytes > Math.min(maximum.maxBufferSize, maximum.maxStorageBufferBindingSize))
    ) {
      throw new RangeError("GI spatial/field snapshot complete reservation rejected before allocation");
    }
    const result = new GiHybridQuery(
      source,
      windows,
      input.maximumBytes,
      input.diagnosticEnableDistance === true,
      input.diagnostics === true,
      input.baseVoxelSize,
      input.accounting,
    );
    result.availableBatchBytes = input.availableBatchBytes;
    try {
      await result.prepare();
      if (!result.valid) {
        throw new Error("GI query device lost during asynchronous preparation");
      }
      return result;
    } catch (error) {
      result.destroy();
      throw error;
    }
  }

  private async prepare(): Promise<void> {
    const { device, source } = this;
    const spatial: SpatialNode[] = [];
    const leafIndices = new Uint32Array(source.bricks.length);
    const roots = new Uint32Array(16).fill(ABI.invalid);
    let levels = 1;
    for (const brick of source.bricks) {
      levels = Math.max(levels, brick.level + 1);
    }
    if (levels > 16) {
      throw new RangeError("GI query supports sixteen complete level roots");
    }
    // Clipmap ownership follows exact world keys. M2 may outward-expand its
    // voxel envelope; contiguous slabs must not inherit overlapping ownership.
    // Use the frozen unexpanded clipmap h when available; custom oracle bounds
    // deliberately use their exact supplied range instead.
    const ownBounds = source.bricks.map((brick) => {
      const edge = this.baseVoxelSize === undefined ? undefined : this.baseVoxelSize * 8 * 2 ** brick.level;
      const low = (edge === undefined ? brick.bounds.min : brick.coord.map((v) => v * edge)).map(Math.fround);
      const high = (edge === undefined ? brick.bounds.max : brick.coord.map((v) => (v + 1) * edge)).map(
        Math.fround,
      );
      const voxel = brick.bounds.min.map(
        (v, axis) => (Math.fround(brick.bounds.max[axis]!) - Math.fround(v)) / 8,
      );
      if (
        !low.every(
          (value, axis) =>
            Number.isFinite(value) &&
            high[axis]! > value &&
            value >= Math.fround(brick.bounds.min[axis]!) &&
            high[axis]! <= Math.fround(brick.bounds.max[axis]!),
        ) ||
        !voxel.every((v) => Number.isFinite(v) && v > 0)
      ) {
        throw new RangeError("GI query grid requires a representable rebased brick envelope");
      }
      return { low, high };
    });
    const build = (indices: number[], depth: number): number => {
      const at = spatial.length;
      const low = [Infinity, Infinity, Infinity],
        high = [-Infinity, -Infinity, -Infinity];
      for (const index of indices) {
        for (let axis = 0; axis < 3; axis++) {
          low[axis] = Math.min(low[axis]!, ownBounds[index]!.low[axis]!);
          high[axis] = Math.max(high[axis]!, ownBounds[index]!.high[axis]!);
        }
      }
      const node: SpatialNode = {
        low,
        high,
        left: ABI.invalid,
        right: ABI.invalid,
        escape: ABI.invalid,
        brick: ABI.invalid,
        complete: true,
        depth,
      };
      spatial.push(node);
      if (indices.length === 1) {
        node.brick = indices[0]!;
        leafIndices[node.brick] = at;
      } else {
        const lengths = high.map((v, axis) => v - low[axis]!);
        const axis = lengths.indexOf(Math.max(...lengths));
        indices.sort((a, b) => source.bricks[a]!.coord[axis]! - source.bricks[b]!.coord[axis]! || a - b);
        const middle = Math.floor(indices.length / 2);
        node.left = build(indices.slice(0, middle), depth + 1);
        node.right = build(indices.slice(middle), depth + 1);
        const left = spatial[node.left]!,
          right = spatial[node.right]!;
        const joins = (a: SpatialNode, b: SpatialNode, split: number) =>
          a.high[split] === b.low[split] &&
          a.low.every((v, axis) => axis === split || (v === b.low[axis] && a.high[axis] === b.high[axis]));
        node.complete =
          left.complete &&
          right.complete &&
          [0, 1, 2].some((axis) => joins(left, right, axis) || joins(right, left, axis));
      }
      node.escape = spatial.length;
      return at;
    };
    for (let level = 0; level < levels; level++) {
      const indices = source.bricks.flatMap((brick, i) => (brick.level === level ? [i] : []));
      if (indices.length > 0) {
        roots[level] = build(indices, 0);
      }
    }
    const nodeBytes = new ArrayBuffer(this.nodes.size);
    const words = new Uint32Array(nodeBytes),
      floats = new Float32Array(nodeBytes),
      signed = new Int32Array(nodeBytes);
    for (let i = 0; i < spatial.length; i++) {
      const node = spatial[i]!,
        at = i * ABI.nodeWords;
      floats.set(node.low, at);
      floats.set(node.high, at + 4);
      const rootLevel = node.brick === ABI.invalid ? -1 : source.bricks[node.brick]!.level;
      const next =
        node.escape >= spatial.length || spatial[node.escape]!.depth === 0 ? ABI.invalid : node.escape;
      words.set([node.left, node.right, next, node.brick], at + 8);
      words.set([Number(node.complete), 6, 0, 0], at + 12);
      if (rootLevel >= 0) {
        const brick = source.bricks[node.brick]!;
        floats.set(
          [
            ...brick.bounds.min,
            Math.min(
              ...brick.bounds.min.map((v, a) => (Math.fround(brick.bounds.max[a]!) - Math.fround(v)) / 8),
            ),
          ],
          at + 16,
        );
        floats.set([...brick.bounds.max, 0], at + 20);
        signed.set([...brick.coord, brick.level], at + 24);
      }
    }
    device.queue.writeBuffer(this.nodes, 0, nodeBytes);
    const brickWords = new Uint32Array(this.bricks.size / 4);
    brickWords.fill(ABI.invalid);
    for (let i = 0; i < source.bricks.length; i++) {
      brickWords.set([ABI.invalid, 0, 0, source.bricks[i]!.level, 6, ABI.invalid, 0, leafIndices[i]!], i * 8);
    }
    let fieldBase = 0;
    for (let window = 0; window < this.windows.length; window++) {
      const entry = this.windows[window]!;
      const parameters = this.allocate(32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(
        parameters,
        0,
        new Uint32Array([
          window,
          entry.begin,
          entry.store.brickCount,
          entry.store.source.generation,
          entry.store.brickBegin,
          fieldBase,
          0,
          0,
        ]),
      );
      this.windowParameters.push(parameters);
      for (let i = 0; i < entry.store.brickCount; i++) {
        brickWords.set(
          [
            window,
            i,
            entry.store.source.generation,
            source.bricks[entry.begin + i]!.level,
            6,
            fieldBase + i,
            0,
            leafIndices[entry.begin + i]!,
          ],
          (entry.begin + i) * 8,
        );
      }
      fieldBase += entry.store.brickCount;
    }
    device.queue.writeBuffer(this.bricks, 0, brickWords);
    const parameterWords = new Uint32Array(24);
    parameterWords.set([
      spatial.length,
      source.bricks.length,
      levels,
      source.generation,
      Number(this.distanceEnabled),
      Number(this.diagnosticsEnabled),
      source.source.count,
      0,
    ]);
    parameterWords.set(roots, 8);
    device.queue.writeBuffer(this.parameters, 0, parameterWords);

    const cache = geometryQueryPipelines(device);
    const base = [uniform(0), storage(1), storage(2), ...[3, 4, 5, 6, 7].map((i) => storage(i, true))];
    const baseResources: GPUBindGroupEntry[] = [
      this.parameters,
      source.rows,
      source.control,
      this.bricks,
      this.nodes,
      this.masks,
      this.distance,
      this.diagnostics,
    ].map((buffer, binding) => ({ binding, resource: { buffer } }));
    for (const name of ["classify", "build_window", "reduce_nodes", "build_scene_bounds"]) {
      const first =
        name === "classify"
          ? base.filter((e) => [0, 1, 2, 3].includes(e.binding))
          : name === "build_window"
            ? base.filter((e) => [0, 3, 4, 5, 6, 7].includes(e.binding))
            : name === "reduce_nodes"
              ? base.filter((e) => e.binding === 3 || e.binding === 4)
              : base.filter((e) => e.binding === 0);
      const second =
        name === "build_window"
          ? [uniform(0), storage(1), storage(2)]
          : name === "reduce_nodes"
            ? [uniform(3), storage(4)]
            : name === "build_scene_bounds"
              ? [storage(5), storage(6, true)]
              : [];
      const layouts = [first, second];
      validateWorldRayBindings(
        device.limits,
        layouts.map((entries) => ({ entries })),
      );
      const pipeline = await cache.prepare({
        label: `GI V3/M3 ${name}`,
        layout: { bindGroupLayouts: layouts.map((entries) => ({ entries })) },
        compute: { module: { label: "GI V3/M3 field", code: GI_QUERY_FIELD_WGSL }, entryPoint: name },
      });
      this.pipelines.set(name, pipeline);
      const group0 = device.createBindGroup({
        label: `GI V3/M3 ${name} grid`,
        layout: pipeline.getBindGroupLayout(0),
        entries: baseResources.filter((e) => first.some((l) => l.binding === e.binding)),
      });
      const bind = (entries: GPUBindGroupEntry[]) => [
        group0,
        device.createBindGroup({
          label: `GI V3/M3 ${name} source`,
          layout: pipeline.getBindGroupLayout(1),
          entries,
        }),
      ];
      if (name === "classify") {
        this.classifyGroup = group0;
      }
      if (name === "build_scene_bounds") {
        this.sceneGroups = bind([
          { binding: 5, resource: { buffer: source.source.sourceSnapshot } },
          { binding: 6, resource: { buffer: this.sceneBounds } },
        ]);
      }
      if (name === "build_window") {
        for (let i = 0; i < this.windows.length; i++) {
          const store = this.windows[i]!.store;
          this.fieldGroups.push(
            bind([
              { binding: 0, resource: { buffer: this.windowParameters[i]! } },
              { binding: 1, resource: { buffer: store.data } },
              { binding: 2, resource: { buffer: store.source.directory } },
            ]),
          );
        }
      }
      if (name === "reduce_nodes") {
        const order = spatial.map((_, i) => i).sort((a, b) => spatial[b]!.depth - spatial[a]!.depth);
        const orderBuffer = this.allocate(Math.max(1, order.length) * 4);
        if (order.length > 0) {
          device.queue.writeBuffer(orderBuffer, 0, new Uint32Array(order));
        }
        for (let start = 0; start < order.length;) {
          let end = start + 1;
          while (end < order.length && spatial[order[end]!]!.depth === spatial[order[start]!]!.depth) {
            end++;
          }
          const parameters = this.allocate(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
          device.queue.writeBuffer(parameters, 0, new Uint32Array([start, end - start, 0, 0]));
          this.reductions.push({
            groups: bind([
              { binding: 3, resource: { buffer: parameters } },
              { binding: 4, resource: { buffer: orderBuffer } },
            ]),
            count: Math.ceil((end - start) / 128),
          });
          start = end;
        }
      }
    }
  }

  encode(command: GPUCommandContext, timing?: { querySet: GPUQuerySet; first: number }): void {
    if (this.encoded) {
      throw new Error("GI field candidate is immutable after its one producer");
    }
    if (
      timing !== undefined &&
      (!this.device.features.has("timestamp-query") ||
        !Number.isInteger(timing.first) ||
        timing.first < 0 ||
        timing.first + 1 >= timing.querySet.count ||
        this.windows.length === 0)
    ) {
      throw new RangeError("GI field timing requires valid negotiated timestamp indices");
    }
    this.observeUse(command, true);
    this.encoded = true;
    this.producer = command;
    command.clearBuffer(this.diagnostics);
    const run = (
      name: string,
      groups: readonly GPUBindGroup[],
      count: number,
      timestampWrites?: GPUComputePassTimestampWrites,
    ) => {
      const pass = command.gpu_encoder.beginComputePass({ label: `GI V3/M3 ${name}`, timestampWrites });
      pass.setPipeline(this.pipelines.get(name)!);
      groups.forEach((group, i) => pass.setBindGroup(i, group));
      pass.dispatchWorkgroups(count);
      pass.end();
    };
    run("classify", [this.classifyGroup], Math.ceil(this.source.bricks.length / 128));
    run("build_scene_bounds", this.sceneGroups, 1);
    for (let i = 0; i < this.windows.length; i++) {
      const writes =
        timing !== undefined && (i === 0 || i === this.windows.length - 1)
          ? {
              querySet: timing.querySet,
              ...(i === 0 ? { beginningOfPassWriteIndex: timing.first } : {}),
              ...(i === this.windows.length - 1 ? { endOfPassWriteIndex: timing.first + 1 } : {}),
            }
          : undefined;
      run("build_window", this.fieldGroups[i]!, this.windows[i]!.store.brickCount, writes);
    }
    for (const reduction of this.reductions) {
      run("reduce_nodes", reduction.groups, reduction.count);
    }
  }

  observeUse(command: GPUCommandContext, producer = false): void {
    if (this.retiringOwner) {
      throw new Error("GI query owner retired before encoding another consumer");
    }
    if (!producer && (!this.encoded || (this.producer !== command && !this.producer?.wasSubmitted))) {
      throw new Error("GI query has no submitted or same-command field product");
    }
    if (this.observedUses.has(command)) {
      return;
    }
    this.source.source.assertCurrent(command);
    this.source.assertMaterials(command);
    this.source.observeUse(command);
    this.windows.forEach((entry) => {
      entry.store.assertQueryReady(command);
      entry.store.observeUse(command);
    });
    command.onBeforeFinish.addOne(() => {
      this.source.source.assertCurrent(command);
      this.source.assertMaterials(command);
    });
    this.observe(command, producer);
    this.observedUses.add(command);
  }
  retain(): () => void {
    if (this.retiringOwner || !this.valid) {
      throw new Error("GI query snapshot is retired");
    }
    this.references++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.references--;
        if (this.references === 0) {
          void super.retire();
        }
      }
    };
  }
  override retire(): Promise<void> {
    if (!this.retiringOwner) {
      this.retiringOwner = true;
      this.references--;
    }
    if (this.references === 0) {
      return super.retire();
    }
    // The root resource promise is only settled once the batch references retire.
    return this.done;
  }

  async prepareBatch(
    input: GPUBuffer,
    settings: GiQueryBatchSettings,
    accounting?: ResourceAccounting,
  ): Promise<GiQueryBatch> {
    return GiQueryBatch.create(this, input, settings, accounting);
  }
}

export class GiQueryBatch extends GiQueryResources {
  readonly states: GPUBuffer;
  readonly control: GPUBuffer;
  private readonly parameters: GPUBuffer;
  private readonly queues: readonly [GPUBuffer, GPUBuffer];
  private readonly roundParameters: GPUBuffer;
  private readonly roundStorage;
  private readonly roundOffsets: Uint32Array;
  private readonly pipelines = new Map<string, GPUComputePipeline>();
  private readonly groups = new Map<string, readonly (readonly GPUBindGroup[])[]>();
  private readonly exact: (readonly { pipeline: GPUComputePipeline; groups: readonly GPUBindGroup[] }[])[] =
    [];
  private readonly cells: (readonly (readonly GPUBindGroup[])[])[] = [];
  private started = false;
  private pending: GPUCommandContext | null = null;
  private screenRestart = false;
  private screenWork: {
    readonly count: GPUBuffer;
    readonly indirect: GPUBuffer;
    readonly rayOffset: number;
  } | undefined;

  /** A new screen cohort always restarts; old camera rays are never resumed. */
  encodeScreen(
    command: GPUCommandContext,
    cameraEpoch: number,
    work: NonNullable<GiQueryBatch["screenWork"]>,
  ): void {
    if (
      this.settings.epoch.camera === 0 ||
      !Number.isInteger(cameraEpoch) ||
      cameraEpoch < 1 ||
      cameraEpoch >= 0xffffffff
    ) {
      throw new RangeError("Screen query requires a nonzero finite camera cohort");
    }
    this.screenRestart = true;
    this.screenWork = work;
    try {
      command.copyBufferToBuffer(work.count, 0, this.parameters, 0, 4);
      this.encode(command, undefined, undefined, true);
    } finally {
      this.screenRestart = false;
      this.screenWork = undefined;
    }
  }

  private constructor(
    readonly query: GiHybridQuery,
    private readonly inputs: GPUBuffer,
    readonly settings: GiQueryBatchSettings,
    releaseReservation: () => void,
    accounting?: ResourceAccounting,
  ) {
    super(query.device, settings.maximumBytes, accounting);
    this.releases.push(releaseReservation);
    try {
      this.releases.push(query.retain());
      this.states = this.allocate(settings.rayCount * ABI.stateBytes);
      this.parameters = this.allocate(48, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const roundStorage = giQueryRoundStorage(settings.rounds, this.device.limits.minUniformBufferOffsetAlignment);
      this.roundStorage = roundStorage;
      this.roundOffsets = Uint32Array.from({ length: settings.rounds + 2 }, (_, i) => i * roundStorage.stride);
      const queueBytes = roundStorage.headers + settings.queueCapacity * 8;
      const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST;
      this.queues = [this.allocate(queueBytes, usage), this.allocate(queueBytes, usage)];
      this.control = this.allocate(64);
      this.roundParameters = this.allocate(
        roundStorage.stride * (settings.rounds + 2), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      );
      const roundWords = new Uint32Array(this.roundParameters.size / 4);
      roundWords.set([0, 0, roundStorage.headers / 4, settings.queueCapacity]);
      for (let round = 0; round <= settings.rounds; round++) {
        roundWords.set([
          Math.floor(round / 2) * ABI.queueHeaderWords,
          Math.floor((round + 1) / 2) * ABI.queueHeaderWords,
          roundStorage.headers / 4,
          settings.queueCapacity,
        ], (round + 1) * roundStorage.stride / 4);
      }
      this.device.queue.writeBuffer(this.roundParameters, 0, roundWords);
      const { epoch } = settings;
      this.device.queue.writeBuffer(
        this.parameters,
        0,
        new Uint32Array([
          settings.rayCount,
          settings.queueCapacity,
          settings.stepsPerRound,
          0,
          epoch.device,
          epoch.origin,
          epoch.light,
          epoch.environment,
          query.source.generation,
          query.source.materialRevision,
          epoch.camera,
          1,
        ]),
      );
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  static async create(
    query: GiHybridQuery,
    inputs: GPUBuffer,
    settings: GiQueryBatchSettings,
    accounting?: ResourceAccounting,
  ): Promise<GiQueryBatch> {
    const { rayCount, queueCapacity, stepsPerRound, rounds, maximumBytes, epoch } = settings;
    if (
      ![rayCount, queueCapacity, stepsPerRound, rounds, maximumBytes].every(
        (value) => Number.isSafeInteger(value) && value > 0,
      ) ||
      rounds > 4096 ||
      stepsPerRound > 4096 ||
      inputs.size < rayCount * ABI.inputBytes ||
      inputs.size > query.device.limits.maxStorageBufferBindingSize ||
      (inputs.usage & GPUBufferUsage.STORAGE) === 0 ||
      rayCount > query.device.limits.maxComputeWorkgroupsPerDimension * 64 ||
      rayCount * ABI.inputBytes > query.device.limits.maxStorageBufferBindingSize ||
      queueCapacity > 0xffffffff ||
      !Object.values(epoch).every((value) => Number.isInteger(value) && value >= 0 && value < 0xffffffff)
    ) {
      throw new RangeError("GI complete ray/continuation cohort capacity rejected before allocation");
    }
    validateWorldRayBindings(query.device.limits, [
      { entries: [uniform(0), uniform(1), ...Array.from({ length: 11 }, (_, i) => storage(i + 2))] },
    ]);
    const auxiliary = query.windows.reduce((sum, entry) => sum + entry.store.hybridBindingCount * 112 * 2, 0);
    const stateBytes = rayCount * ABI.stateBytes;
    const roundStorage = giQueryRoundStorage(rounds, query.device.limits.minUniformBufferOffsetAlignment);
    const queueBytes = roundStorage.headers + queueCapacity * 8;
    const upper = stateBytes + queueCapacity * 16 + ABI.batchFixedBytes + roundStorage.bytes + auxiliary;
    const bindingLimit = Math.min(
      query.device.limits.maxBufferSize,
      query.device.limits.maxStorageBufferBindingSize,
    );
    if (
      !Number.isSafeInteger(upper) ||
      upper > maximumBytes ||
      stateBytes > bindingLimit ||
      queueBytes > bindingLimit || roundStorage.stride * (rounds + 2) > query.device.limits.maxBufferSize
    ) {
      throw new RangeError("GI query batch complete byte reservation rejected");
    }
    const releaseReservation = query.reserveBatch(upper);
    const result = new GiQueryBatch(
      query,
      inputs,
      Object.freeze({ ...settings, epoch: Object.freeze({ ...epoch }) }),
      releaseReservation,
      accounting,
    );
    try {
      await result.prepare();
      if (!result.valid) {
        throw new Error("GI batch device lost during asynchronous preparation");
      }
      return result;
    } catch (error) {
      result.destroy();
      throw error;
    }
  }
  private async prepare(): Promise<void> {
    const cache = geometryQueryPipelines(this.device);
    const query = this.query;
    const gridEntries = [uniform(0), ...[1, 2, 3, 4, 5].map((i) => storage(i)), storage(6, true)];
    const gridBuffers = [
      query.parameters,
      query.nodes,
      query.bricks,
      query.masks,
      query.distance,
      query.sceneBounds,
      this.control,
    ];
    const workEntries = [uniform(0), storage(1, true), storage(2), storage(3), storage(4, true), {
      ...uniform(5), buffer: { type: "uniform" as const, hasDynamicOffset: true, minBindingSize: 16 },
    }];
    const names = ["start", "resume", "walk", "resolve_cell", "finish"];
    for (const name of names) {
      const first =
        name === "walk"
          ? gridEntries
          : name === "resolve_cell"
            ? gridEntries.filter((e) => e.binding === 0 || e.binding === 6)
            : name === "finish" || name === "start" || name === "resume"
              ? gridEntries.filter((e) => e.binding === 6)
              : [];
      const second = workEntries.filter((e) =>
        name === "start"
          ? [0, 1, 2, 4, 5].includes(e.binding)
          : name === "resume"
            ? [0, 1, 4, 5].includes(e.binding)
            : name === "walk"
              ? [0, 1, 3, 4, 5].includes(e.binding)
              : name === "resolve_cell"
                ? [1, 3, 5].includes(e.binding)
                : [0, 1].includes(e.binding),
      );
      const third = name === "resolve_cell" ? [uniform(0), ...[1, 2, 3, 4, 5, 6].map((i) => storage(i))] : [];
      const layouts = [first, second, third];
      validateWorldRayBindings(
        this.device.limits,
        layouts.map((entries) => ({ entries })),
      );
      const pipeline = await cache.prepare({
        label: `GI V3/M3 ${name}`,
        layout: { bindGroupLayouts: layouts.map((entries) => ({ entries })) },
        compute: { module: { label: "GI V3/M3 hybrid query", code: GI_HYBRID_QUERY_WGSL }, entryPoint: name },
      });
      this.pipelines.set(name, pipeline);
      const group0 = this.device.createBindGroup({
        label: `GI V3/M3 ${name} grid`,
        layout: pipeline.getBindGroupLayout(0),
        entries: first.map((e) => ({ binding: e.binding, resource: { buffer: gridBuffers[e.binding]! } })),
      });
      const byQueue: (readonly GPUBindGroup[])[] = [];
      for (let queue = 0; queue < 2; queue++) {
        const buffers = [
          this.parameters,
          this.states,
          this.inputs,
          this.queues[queue]!,
          this.queues[1 - queue]!,
        ];
        const group1 = this.device.createBindGroup({
          label: `GI V3/M3 ${name} queue ${queue}`,
          layout: pipeline.getBindGroupLayout(1),
          entries: second.map((e) => ({ binding: e.binding, resource: e.binding === 5
            ? { buffer: this.roundParameters, size: 16 }
            : { buffer: buffers[e.binding]! } })),
        });
        byQueue.push([group0, group1]);
        if (name === "resolve_cell") {
          const windows: (readonly GPUBindGroup[])[] = [];
          for (let i = 0; i < query.windows.length; i++) {
            const store = query.windows[i]!.store;
            const resources = [
              query.windowParameters[i]!,
              store.data,
              store.attributes,
              store.fragments,
              store.source.source.identitySnapshot,
              store.source.references,
              store.source.catalog,
            ];
            windows.push([
              group0,
              group1,
              this.device.createBindGroup({
                label: `GI V3/M3 cell window ${i}`,
                layout: pipeline.getBindGroupLayout(2),
                entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } })),
              }),
            ]);
          }
          this.cells.push(windows);
        }
      }
      this.groups.set(name, byQueue);
    }
    for (let queue = 0; queue < 2; queue++) {
      this.exact.push(
        query.windows.flatMap((entry, window) =>
          entry.store.prepareHybridExact(
            window,
            this.queues[queue]!,
            this.roundParameters,
            this.states,
            (bytes) => this.allocate(bytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
          ),
        ),
      );
    }
  }

  encode(
    command: GPUCommandContext,
    epoch: GiQueryEpoch = this.settings.epoch,
    timing?: { querySet: GPUQuerySet; first: number },
    restart = false,
    activeRays?: number,
  ): void {
    const expected = this.settings.epoch;
    if (
      (this.pending !== null && !(restart && this.pending === command)) ||
      Object.keys(expected).some(
        (key) => epoch[key as keyof GiQueryEpoch] !== expected[key as keyof GiQueryEpoch],
      ) ||
      (this.started && expected.camera !== 0 && !this.screenRestart)
    ) {
      throw new Error("GI continuation epoch/camera/previous submission mismatch");
    }
    if (
      timing !== undefined &&
      (!this.device.features.has("timestamp-query") ||
        !Number.isInteger(timing.first) ||
        timing.first < 0 ||
        timing.first + 1 >= timing.querySet.count)
    ) {
      throw new RangeError("GI query timing requires negotiated timestamps and a valid pair");
    }
    if (activeRays !== undefined) {
      if (!restart || !Number.isSafeInteger(activeRays) || activeRays < 1 || activeRays > this.settings.rayCount) {
        throw new RangeError("GI query active cohort exceeds reserved ray scratch");
      }
      command.uploadRegions([
        { destination: this.parameters, destinationOffset: 0, bytes: new Uint8Array(new Uint32Array([activeRays]).buffer) },
      ]);
    }
    if (this.pending !== command) {
      this.query.observeUse(command);
      this.observe(command);
      this.pending = command;
      command.observeSubmission({
        submitted: () => {
          this.pending = null;
          this.started = true;
        },
        aborted: () => {
          this.pending = null;
        },
        failed: () => {
          this.pending = null;
        },
      });
    }
    command.clearBuffer(this.control);
    command.clearBuffer(this.queues[0], 0, this.roundStorage.headers);
    command.clearBuffer(this.queues[1], 0, this.roundStorage.headers);
    const screenWork = this.screenWork;
    // Each dispatch reads indirect arguments from its read-only input queue.
    const pass = command.gpu_encoder.beginComputePass({
      label: "GI V3/M3 query cohort",
      timestampWrites: timing && {
        querySet: timing.querySet,
        beginningOfPassWriteIndex: timing.first,
        endOfPassWriteIndex: timing.first + 1,
      },
    });
    const dispatch = (name: string, queue: number, round: number, groups?: readonly GPUBindGroup[]) => {
      pass.setPipeline(this.pipelines.get(name)!);
      const bindings = groups ?? this.groups.get(name)![queue]!;
      for (let i = 0; i < bindings.length; i++) {
        if (i === 1 && name !== "finish") {
          pass.setBindGroup(i, bindings[i]!, this.roundOffsets, round + 1, 1);
        } else {
          pass.setBindGroup(i, bindings[i]!);
        }
      }
      if (round >= 0) {
        pass.dispatchWorkgroupsIndirect(this.queues[queue]!,
          Math.floor(round / 2) * ABI.queueHeaderWords * 4 + ABI.queueWalkOffset);
      } else if (screenWork !== undefined) {
        pass.dispatchWorkgroupsIndirect(screenWork.indirect, screenWork.rayOffset);
      } else {
        pass.dispatchWorkgroups(Math.ceil((activeRays ?? this.settings.rayCount) / 64));
      }
    };
    dispatch(this.started && !restart ? "resume" : "start", 1, -1);
    let queue = 0;
    for (let round = 0; round < this.settings.rounds; round++) {
      dispatch("walk", queue, round);
      queue = 1 - queue;
      for (const batch of this.exact[queue]!) {
        pass.setPipeline(batch.pipeline);
        for (let group = 0; group < batch.groups.length; group++) {
          if (group === 1) {
            pass.setBindGroup(group, batch.groups[group]!, this.roundOffsets, round + 2, 1);
          } else {
            pass.setBindGroup(group, batch.groups[group]!);
          }
        }
        pass.dispatchWorkgroupsIndirect(this.queues[queue]!,
          Math.floor((round + 1) / 2) * ABI.queueHeaderWords * 4 + ABI.queueExactOffset);
      }
      for (const groups of this.cells[queue]!) {
        dispatch("resolve_cell", queue, round + 1, groups);
      }
    }
    dispatch("finish", 0, -1);
    pass.end();
  }
}
