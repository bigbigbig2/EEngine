import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../../gpu/ResourceAccounting.js";
import { PipelineCompilationQueue } from "../../../gpu/PipelineCompilationQueue.js";
import type { GeometryQueryInstanceSnapshot } from "../../../gpu/GeometryQueryInstanceSnapshot.js";
import type { GeometryQueryGeometryLease } from "../../../gpu/VirtualGeometryResidency.js";
import { GI_WORLD_COVERAGE_WGSL } from "../../../shaders/gi_world_coverage.js";
import type { GiBrickDemand } from "./GiWorldDemand.js";
import { GI_V3_WORLD_ABI as ABI } from "./GiV3Abi.js";
import { giAssetCoverageCatalog, giSourceCatalog } from "./GiSourceCatalog.js";
import {
  geometryQueryIndex,
  geometryQueryClusterGroup
} from "../../../assets/geometry-product/GeometryQueryProduct.js";

const entries = [
  "count",
  "scan_blocks",
  "scan_totals",
  "allocate_slots",
  "merge",
  "scatter",
  "publish",
  "reschedule",
  "reuse_geometry"
] as const;
const pipelines = new WeakMap<GPUDevice, Promise<ReadonlyMap<string, GPUComputePipeline>>>();

/** Immutable M1 allocation generation. Geometry/radiance remain pending M2/M4.
 * Row state: 0 unknown, 1 known empty, 2 sources ready, 4 capacity rejected.
 * Slot indices are private to this snapshot and must be paired with generation.
 * A later voxel store can retain the snapshot, never retarget these addresses. */
export class GiBrickPoolSnapshot {
  readonly rows: GPUBuffer;
  readonly control: GPUBuffer;
  readonly references: GPUBuffer;
  directory!: GPUBuffer;
  ringBuckets!: GPUBuffer;
  catalog!: GPUBuffer;
  /** M2 reads the complete immutable source catalog and bounded pending batch. */
  layout!: Readonly<{
    clusterCount: number;
    assetCount: number;
    logicalCapacity: number;
    physicalCapacity: number;
    pendingCapacity: number;
    buildQueueWordOffset: number;
  }>;
  get byteLength(): number {
    return (
      this.buffers.reduce((sum, buffer) => sum + buffer.size, 0) +
      this.leases.reduce((sum, lease) => sum + lease.metadataByteLength, 0) +
      this.source.sourceSnapshot.size +
      this.source.identitySnapshot.size
    );
  }
  private readonly buffers: GPUBuffer[] = [];
  private readonly handles: ResourceHandle[] = [];
  private readonly pending = new Set<GPUCommandContext>();
  private readonly uses = new WeakSet<GPUCommandContext>();
  private fences: Promise<void> = Promise.resolve();
  private retiring = false;
  private destroyed = false;
  private poisoned = false;
  private referencesHeld = 1;
  private readonly guards: (() => void)[] = [];
  private encoded = false;
  private readonly retired: Promise<void>;
  private completeRetirement!: () => void;
  private group!: GPUBindGroup;
  private queueGroup!: GPUBindGroup;
  private queueResources: readonly GPUBindGroupEntry[] = [];
  private parameters!: GPUBuffer;
  private previous?: GiBrickPoolSnapshot;
  private physicalCapacity = 0;
  private materialLease?: {
    readonly valid: boolean;
    isCurrent(command: GPUCommandContext): boolean;
    release(): void;
  };
  private readonly ownership: (() => void)[] = [];
  private sourceSealed = false;
  coverageRevision = 0;
  get acceptsGeometryBuilds(): boolean {
    return !this.sourceSealed;
  }
  private exactPages: readonly ReadonlySet<number>[] | undefined;
  get retainedSourcePages(): readonly ReadonlySet<number>[] {
    return this.exactPages ?? this.leases.map((lease) => new Set(lease.pages.map((page) => page.pageId)));
  }
  exactClusterKeys(required: Uint32Array): ReadonlySet<string> {
    const catalog = new Uint32Array(giSourceCatalog(this.leases).buffer);
    const keys = new Set<string>();
    for (let i = 0; i < required.length; i++) {
      if (required[i] !== 0) {
        keys.add(`${catalog[i * 16]}/${catalog[i * 16 + 1]}/${catalog[i * 16 + 3]}`);
      }
    }
    return keys;
  }

  /** Residency-only delayed release after ALL geometry windows are complete.
   * GPU flags select retained exact clusters; this never schedules GPU work. */
  releaseOrdinarySourcePages(requiredClusters: Uint32Array): void {
    if (
      this.sourceSealed ||
      !this.valid ||
      this.pending.size !== 0 ||
      requiredClusters.length !== this.layout.clusterCount
    ) {
      throw new Error("GI source sealing requires every completed immutable geometry window");
    }
    const catalog = new Uint32Array(giSourceCatalog(this.leases).buffer);
    const exactPages: ReadonlySet<number>[] = [];
    for (const lease of this.leases) {
      const index = geometryQueryIndex(lease.cut.descriptor);
      const retained = new Set<number>();
      for (let i = 0; i < this.layout.clusterCount; i++) {
        if (
          requiredClusters[i] === 0 ||
          catalog[i * 16] !== lease.productTableSlot ||
          catalog[i * 16 + 1] !== lease.productGeneration
        ) {
          continue;
        }
        const group = geometryQueryClusterGroup(index, catalog[i * 16 + 3]!);
        retained.add(index.view.getUint32(index.groups + group * 64, true));
      }
      if (lease.releaseUnusedPages === undefined) {
        throw new Error("GI source lease cannot release ordinary pins");
      }
      lease.releaseUnusedPages(retained);
      exactPages.push(retained);
    }
    this.sourceSealed = true;
    this.exactPages = Object.freeze(exactPages);
  }

  private constructor(
    readonly device: GPUDevice,
    readonly generation: number,
    readonly bricks: readonly GiBrickDemand[],
    readonly source: GeometryQueryInstanceSnapshot,
    readonly leases: readonly GeometryQueryGeometryLease[],
    readonly materialRevision: number,
    readonly sourceSignature: string,
    private readonly pipeline: ReadonlyMap<string, GPUComputePipeline>,
    referenceCapacity: number,
    controlBytes: number,
    private readonly accounting?: ResourceAccounting
  ) {
    this.retired = new Promise((resolve) => {
      this.completeRetirement = resolve;
    });
    try {
      this.rows = this.allocate("directory rows", Math.max(ABI.rowBytes, bricks.length * ABI.rowBytes));
      this.control = this.allocate("capacity and block scan", controlBytes);
      this.references = this.allocate(
        "complete source assignments",
        Math.max(ABI.referenceBytes, referenceCapacity * ABI.referenceBytes)
      );
    } catch (error) {
      this.destroy();
      throw error;
    }
    this.source.retain();
    this.ownership.push(() => this.source.destroy());
    void device.lost.then(() => this.destroy());
  }

  private allocate(name: string, size: number, uniform = false): GPUBuffer {
    const buffer = this.device.createBuffer({
      label: `GI V3/M1 ${name}`,
      size,
      usage:
        (uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE) |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST |
        (name === "capacity and block scan" ? GPUBufferUsage.INDIRECT : 0)
    });
    this.buffers.push(buffer);
    if (this.accounting !== undefined) {
      this.handles.push(
        this.accounting.created(
          {
            kind: "buffer",
            owner: "GI V3/M1 snapshot",
            category: "resident",
            bytes: size,
            label: buffer.label
          },
          buffer
        )
      );
    }
    return buffer;
  }

  static async create(input: {
    device: GPUDevice;
    generation: number;
    bricks: readonly GiBrickDemand[];
    source: GeometryQueryInstanceSnapshot;
    leases: readonly GeometryQueryGeometryLease[];
    missingCoverage?: readonly {
      identity: readonly number[];
      min: readonly number[];
      max: readonly number[];
    }[];
    materialDirectory: GPUBuffer;
    materialRevision: number;
    coverageRevision?: number;
    sourceSignature: string;
    referenceCapacity: number;
    physicalCapacity: number;
    maximumBytes: number;
    previous?: GiBrickPoolSnapshot;
    logicalCapacity?: number;
    pendingCapacity?: number;
    accounting?: ResourceAccounting;
    materialLease: {
      readonly valid: boolean;
      isCurrent(command: GPUCommandContext): boolean;
      release(): void;
    };
  }): Promise<GiBrickPoolSnapshot> {
    const { device, bricks, source, leases } = input;
    const clusterCount = leases.reduce((sum, lease) => sum + lease.cut.clusters.length, 0);
    const assetCount = leases.reduce((sum, lease) => sum + lease.cut.assets.length, 0);
    const missing = input.missingCoverage ?? [];
    const catalogBytes =
      64 + clusterCount * ABI.clusterBytes + (assetCount + missing.length) * ABI.assetCoverageBytes;
    const logicalCapacity =
      input.logicalCapacity ??
      Math.max(bricks.length, ...bricks.map((brick) => (brick.ringIndex ?? 0) + 1), 1);
    const pendingCapacity = input.pendingCapacity ?? input.physicalCapacity;
    const blocks = Math.ceil(bricks.length / 128);
    const controlBytes =
      (16 +
        blocks * 2 +
        (input.previous?.bricks.length ?? 0) * 8 +
        input.physicalCapacity * 2 +
        source.count * 4 +
        (input.previous?.source.count ?? 0) * 4 +
        pendingCapacity * 4) *
      4;
    const sizes = [
      Math.max(ABI.rowBytes, bricks.length * ABI.rowBytes),
      controlBytes,
      Math.max(ABI.referenceBytes, input.referenceCapacity * ABI.referenceBytes),
      Math.max(ABI.brickBytes, bricks.length * ABI.brickBytes),
      catalogBytes,
      48,
      logicalCapacity * 8
    ];
    const bytes =
      sizes.reduce((sum, size) => sum + size, 0) +
      leases.reduce((sum, lease) => sum + lease.metadataByteLength, 0) +
      source.sourceSnapshot.size +
      source.identitySnapshot.size;
    const maximum = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
    if (
      !Number.isSafeInteger(input.maximumBytes) ||
      input.maximumBytes < 0 ||
      !Number.isInteger(input.coverageRevision ?? input.materialRevision) ||
      (input.coverageRevision ?? input.materialRevision) < 0 ||
      (input.coverageRevision ?? input.materialRevision) >= 0xffffffff ||
      !Number.isSafeInteger(bytes) ||
      bytes > input.maximumBytes ||
      sizes.some((size) => !Number.isSafeInteger(size) || size < 0 || size > maximum) ||
      !Number.isSafeInteger(logicalCapacity) ||
      logicalCapacity < 1 ||
      logicalCapacity >= 0xffffffff ||
      !Number.isSafeInteger(clusterCount) ||
      clusterCount >= 0xffffffff ||
      !Number.isSafeInteger(assetCount) ||
      assetCount >= 0xffffffff ||
      input.materialDirectory.size < 16 ||
      input.materialDirectory.size > maximum ||
      !Number.isSafeInteger(pendingCapacity) ||
      pendingCapacity < 1 ||
      pendingCapacity > input.physicalCapacity ||
      !Number.isInteger(input.generation) ||
      input.generation < 1 ||
      input.generation >= 0xffffffff ||
      !Number.isSafeInteger(input.referenceCapacity) ||
      input.referenceCapacity < 1 ||
      input.referenceCapacity >= 0xffffffff ||
      !Number.isSafeInteger(input.physicalCapacity) ||
      input.physicalCapacity < 1 ||
      input.physicalCapacity >= 0xffffffff ||
      device.limits.maxStorageBuffersPerShaderStage < 8 ||
      device.limits.maxComputeWorkgroupStorageSize < 1024 ||
      device.limits.maxComputeInvocationsPerWorkgroup < 128 ||
      device.limits.maxComputeWorkgroupSizeX < 128 ||
      Math.max(bricks.length, source.count) > device.limits.maxComputeWorkgroupsPerDimension * 128
    ) {
      throw new RangeError("GI M1 complete directory/assignment/compute exceeds admission before allocation");
    }
    // Source catalog allocations happen only after the complete sizes admit.
    const clusters = giSourceCatalog(leases);
    const assets = giAssetCoverageCatalog(leases);
    let pending = pipelines.get(device);
    if (pending === undefined) {
      pending = (async () => {
        const module = device.createShaderModule({
          label: "GI V3/M1 coverage assignment",
          code: GI_WORLD_COVERAGE_WGSL
        });
        const compilation = await module.getCompilationInfo();
        const errors = compilation.messages.filter((message) => message.type === "error");
        if (errors.length > 0) {
          throw new Error(
            `GI coverage WGSL compilation failed: ${errors.map((error) => error.message).join("; ")}`
          );
        }
        const layout = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            ...[1, 2, 3, 4, 8].map((binding) => ({
              binding,
              visibility: GPUShaderStage.COMPUTE,
              buffer: { type: "read-only-storage" as const }
            })),
            ...[5, 6, 7].map((binding) => ({
              binding,
              visibility: GPUShaderStage.COMPUTE,
              buffer: { type: "storage" as const }
            }))
          ]
        });
        const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
        const result = new Map<string, GPUComputePipeline>();
        for (const entryPoint of entries) {
          result.set(
            entryPoint,
            await PipelineCompilationQueue.forDevice(device).run(() =>
              device.createComputePipelineAsync({
                label: `GI V3/M1 ${entryPoint}`,
                layout: pipelineLayout,
                compute: { module, entryPoint }
              })
            )
          );
        }
        return result;
      })();
      pipelines.set(device, pending);
      void pending.catch(() => pipelines.delete(device));
    }
    const compiled = await pending;
    if (input.previous !== undefined && input.previous.device !== device) {
      throw new Error("GI previous directory belongs to a different device epoch");
    }
    if (!source.valid || !input.materialLease.valid || leases.some((lease) => !lease.valid)) {
      throw new Error("GI M1 source retired during pipeline preparation");
    }
    const snapshot = new GiBrickPoolSnapshot(
      device,
      input.generation,
      bricks,
      source,
      leases,
      input.materialRevision,
      input.sourceSignature,
      compiled,
      input.referenceCapacity,
      controlBytes,
      input.accounting
    );
    try {
      snapshot.materialLease = input.materialLease;
      snapshot.coverageRevision = input.coverageRevision ?? input.materialRevision;
      input.previous?.retain();
      snapshot.previous = input.previous;
      snapshot.physicalCapacity = input.physicalCapacity;
      snapshot.parameters = snapshot.allocate("parameters", 48, true);
      const domains = snapshot.allocate(
        "world keys and bounds",
        Math.max(ABI.brickBytes, bricks.length * ABI.brickBytes)
      );
      snapshot.directory = domains;
      snapshot.ringBuckets = snapshot.allocate("toroidal bucket ranges", logicalCapacity * 8);
      const buckets = new Uint32Array(logicalCapacity * 2);
      buckets.fill(0xffffffff);
      bricks.forEach((brick, i) => {
        const ring = brick.ringIndex ?? i;
        if (ring >= logicalCapacity || (i > 0 && (bricks[i - 1]!.ringIndex ?? i - 1) > ring)) {
          throw new Error("GI logical directory must be sorted by admitted toroidal bucket");
        }
        if (buckets[ring * 2] === 0xffffffff) {
          buckets[ring * 2] = i;
        }
        buckets[ring * 2 + 1] = i + 1;
      });
      device.queue.writeBuffer(snapshot.ringBuckets, 0, buckets);
      const catalog = snapshot.allocate("source and coverage catalog", catalogBytes);
      snapshot.catalog = catalog;
      snapshot.layout = Object.freeze({
        clusterCount,
        assetCount,
        logicalCapacity,
        physicalCapacity: input.physicalCapacity,
        pendingCapacity,
        buildQueueWordOffset:
          16 +
          blocks * 2 +
          (input.previous?.bricks.length ?? 0) * 8 +
          input.physicalCapacity * 2 +
          source.count * 4 +
          (input.previous?.source.count ?? 0) * 4
      });
      const parameters = new Uint32Array([
        bricks.length,
        source.count,
        clusterCount,
        assetCount,
        input.referenceCapacity,
        input.physicalCapacity,
        blocks,
        input.previous?.source.count ?? 0,
        input.generation,
        source.contentRevision,
        input.materialRevision,
        input.previous?.bricks.length ?? 0
      ]);
      const domainBytes = new Uint8Array(domains.size);
      const words = new Uint32Array(domainBytes.buffer);
      const signed = new Int32Array(domainBytes.buffer);
      const floats = new Float32Array(domainBytes.buffer);
      const prior = new Map(input.previous?.bricks.map((brick, i) => [brick.key, i]));
      bricks.forEach((brick, i) => {
        signed.set([...brick.coord, brick.level], i * 16);
        floats.set([...brick.bounds.min, 1], i * 16 + 4);
        floats.set([...brick.bounds.max, 0], i * 16 + 8);
        words[i * 16 + 12] = prior.get(brick.key) ?? 0xffffffff;
        words[i * 16 + 13] = brick.ringIndex ?? i;
      });
      const catalogData = new Uint8Array(catalogBytes);
      new Uint32Array(catalogData.buffer)[1] = pendingCapacity;
      new Uint32Array(catalogData.buffer)[2] = missing.length;
      const catalogWords = new Uint32Array(catalogData.buffer);
      const catalogFloats = new Float32Array(catalogData.buffer);
      missing.forEach((region, i) => {
        const at = 16 + clusterCount * 16 + (assetCount + i) * 12;
        catalogWords.set(region.identity, at);
        catalogFloats.set(region.min, at + 4);
        catalogFloats.set(region.max, at + 8);
      });
      new Uint32Array(catalogData.buffer)[0] =
        input.previous?.sourceSignature !== input.sourceSignature ||
        input.previous?.coverageRevision !== snapshot.coverageRevision
          ? 1
          : 0;
      new Uint32Array(catalogData.buffer)[3] =
        input.previous !== undefined && input.previous.materialRevision !== input.materialRevision ? 1 : 0;
      catalogData.set(clusters.subarray(0, clusterCount * 64), 64);
      catalogData.set(assets.subarray(0, assetCount * 48), 64 + clusterCount * 64);
      device.queue.writeBuffer(snapshot.parameters, 0, parameters);
      device.queue.writeBuffer(domains, 0, domainBytes);
      device.queue.writeBuffer(catalog, 0, catalogData);
      snapshot.group = device.createBindGroup({
        layout: compiled.get("count")!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: snapshot.parameters } },
          { binding: 1, resource: { buffer: source.sourceSnapshot } },
          { binding: 2, resource: { buffer: input.materialDirectory } },
          { binding: 3, resource: { buffer: domains } },
          { binding: 4, resource: { buffer: catalog } },
          { binding: 5, resource: { buffer: snapshot.rows } },
          { binding: 6, resource: { buffer: snapshot.control } },
          { binding: 7, resource: { buffer: snapshot.references } },
          { binding: 8, resource: { buffer: input.previous?.source.sourceSnapshot ?? source.sourceSnapshot } }
        ]
      });
      snapshot.queueResources = [
        { binding: 0, resource: { buffer: snapshot.parameters } },
        { binding: 1, resource: { buffer: source.sourceSnapshot } },
        { binding: 2, resource: { buffer: input.materialDirectory } },
        { binding: 3, resource: { buffer: domains } },
        { binding: 4, resource: { buffer: catalog } },
        { binding: 5, resource: { buffer: snapshot.rows } },
        { binding: 6, resource: { buffer: snapshot.control } },
        { binding: 7, resource: { buffer: snapshot.references } },
        { binding: 8, resource: { buffer: source.sourceSnapshot } }
      ];
      snapshot.queueGroup = device.createBindGroup({
        layout: compiled.get("reschedule")!.getBindGroupLayout(0),
        entries: [...snapshot.queueResources]
      });
      // Ownership transfers only on successful creation. A rejected factory
      // leaves external leases with its caller; no double release on failure.
      snapshot.ownership.push(() => input.materialLease.release());
      for (const lease of leases) {
        snapshot.ownership.push(() => lease.release());
      }
      return snapshot;
    } catch (error) {
      snapshot.destroy();
      throw error;
    }
  }

  encode(command: GPUCommandContext): void {
    if (this.encoded || this.retiring || !this.valid || command.closed || command.device !== this.device) {
      throw new Error("GI M1 candidate requires one live unencoded command");
    }
    this.assertMaterials(command);
    this.source.assertCurrent(command);
    this.source.encode(command);
    this.encoded = true;
    command.clearBuffer(this.control);
    if (this.previous !== undefined && this.previous.bricks.length > 0) {
      this.previous.observeUse(command, true);
      command.copyBufferToBuffer(
        this.previous.rows,
        0,
        this.control,
        (16 + Math.ceil(this.bricks.length / 128) * 2) * 4,
        this.previous.bricks.length * ABI.rowBytes
      );
    }
    const identityByte =
      (16 +
        Math.ceil(this.bricks.length / 128) * 2 +
        (this.previous?.bricks.length ?? 0) * 8 +
        this.physicalCapacity * 2) *
      4;
    if (this.source.count > 0) {
      command.copyBufferToBuffer(
        this.source.identitySnapshot,
        0,
        this.control,
        identityByte,
        this.source.count * 16
      );
    }
    if (this.previous !== undefined && this.previous.source.count > 0) {
      command.copyBufferToBuffer(
        this.previous.source.identitySnapshot,
        0,
        this.control,
        identityByte + this.source.count * 16,
        this.previous.source.count * 16
      );
    }
    const groups = [
      Math.ceil(this.bricks.length / 128),
      Math.ceil(this.bricks.length / 128),
      1,
      1,
      Math.ceil(this.bricks.length / 128),
      Math.ceil(this.bricks.length / 128),
      1
    ];
    entries.slice(0, 7).forEach((name, i) => {
      const pass = command.gpu_encoder.beginComputePass({ label: `GI V3/M1 ${name}` });
      pass.setPipeline(this.pipeline.get(name)!);
      pass.setBindGroup(0, this.group);
      pass.dispatchWorkgroups(groups[i]!);
      pass.end();
    });
    command.onBeforeFinish.addOne(() => this.assertMaterials(command));
    this.observeUse(command);
    // The previous directory is a build input, not a permanent history chain.
    this.previous?.release();
    this.previous = undefined;
  }

  encodeBuildQueue(command: GPUCommandContext): void {
    this.observeUse(command);
    const pass = command.gpu_encoder.beginComputePass({ label: "GI V3/M2 refill complete dirty backlog" });
    pass.setPipeline(this.pipeline.get("reschedule")!);
    pass.setBindGroup(0, this.queueGroup);
    pass.dispatchWorkgroups(1);
    pass.end();
  }

  encodeReusedGeometry(
    command: GPUCommandContext,
    geometryData: GPUBuffer,
    geometryGeneration: number,
    begin: number,
    count: number
  ): void {
    const parameters = this.allocate("retained geometry window parameters", 48, true);
    this.device.queue.writeBuffer(
      parameters,
      0,
      new Uint32Array([this.bricks.length, 0, 0, 0, 0, 0, 0, 0, 0, geometryGeneration, begin, count])
    );
    const group = this.device.createBindGroup({
      layout: this.pipeline.get("reuse_geometry")!.getBindGroupLayout(0),
      entries: this.queueResources.map((entry) =>
        entry.binding === 0
          ? { binding: 0, resource: { buffer: parameters } }
          : entry.binding === 7
            ? { binding: 7, resource: { buffer: geometryData } }
            : entry
      )
    });
    const pass = command.gpu_encoder.beginComputePass({
      label: "GI V3/reuse unchanged immutable geometry window"
    });
    pass.setPipeline(this.pipeline.get("reuse_geometry")!);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(count / 128));
    pass.end();
  }

  assertMaterials(command: GPUCommandContext): void {
    if (!this.materialLease?.valid || !this.materialLease.isCurrent(command)) {
      throw new Error("GI M1 material publication is stale");
    }
  }

  get valid(): boolean {
    return (
      !this.destroyed &&
      !this.poisoned &&
      (this.materialLease?.valid ?? false) &&
      this.source.valid &&
      this.leases.every((lease) => lease.valid)
    );
  }

  retain(): void {
    if (!this.valid || this.retiring) {
      throw new Error("GI snapshot cannot acquire a retired reference");
    }
    this.referencesHeld++;
  }

  release(): void {
    if (this.destroyed) {
      return;
    }
    if (this.referencesHeld <= 0) {
      throw new Error("Unbalanced GI snapshot release");
    }
    this.referencesHeld--;
    this.collect();
  }

  addGuard(check: () => void): void {
    if (this.encoded) {
      throw new Error("GI snapshot guards must be captured before encode");
    }
    this.guards.push(check);
  }

  observeUse(command: GPUCommandContext, historicalInput = false): void {
    if (!this.valid || command.closed || command.device !== this.device) {
      throw new Error("GI M1 snapshot is unavailable for a new consumer");
    }
    if (!historicalInput) {
      for (const guard of this.guards) {
        guard();
      }
    }
    if (this.uses.has(command)) {
      return;
    }
    this.uses.add(command);
    this.pending.add(command);
    if (!historicalInput) {
      command.onBeforeFinish.addOne(() => {
        for (const guard of this.guards) {
          guard();
        }
      });
    }
    command.observeSubmission({
      submitted: (fence) => {
        this.pending.delete(command);
        this.fences = Promise.all([this.fences, fence]).then(() => undefined);
        void this.fences.catch(() => {
          this.poisoned = true;
        });
        this.collect();
      },
      aborted: () => {
        this.pending.delete(command);
        this.collect();
      },
      failed: () => {
        this.pending.delete(command);
        this.poisoned = true;
        this.collect();
      }
    });
  }

  retire(): Promise<void> {
    if (!this.retiring && !this.destroyed) {
      this.retiring = true;
      this.referencesHeld--;
      for (const handle of this.handles) {
        this.accounting!.setRetired(handle, true);
      }
    }
    this.collect();
    return this.retired;
  }

  private collect(): void {
    if (this.retiring && this.referencesHeld === 0 && this.pending.size === 0 && !this.destroyed) {
      void this.fences.then(
        () => this.destroy(),
        () => {
          // A failed fence does not grant physical page reuse; device loss tears it down.
          this.poisoned = true;
        }
      );
    }
  }

  private destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.previous?.release();
    this.previous = undefined;
    for (const buffer of this.buffers) {
      buffer.destroy();
    }
    for (const release of this.ownership) {
      release();
    }
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
    this.completeRetirement();
  }
}
