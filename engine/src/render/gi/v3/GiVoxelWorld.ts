import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES } from "../../../gpu/GeometryQueryDirectory.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";
import type { WorldRayMaterialSource } from "../../rayquery/WorldRayMaterial.js";
import { planWorldRayMaterials } from "../../rayquery/WorldRayMaterial.js";
import { validateWorldRayBindings } from "../../rayquery/WorldRayBindings.js";
import { giVoxelBuildWgsl, type GiVoxelBuildStage } from "../../../shaders/gi_voxel_build.js";
import { GI_V3_ABI, GI_WORLD_STORE_ABI as STORE } from "./GiV3Abi.js";
import { planGiWorldCapacity, type GiWorldCapacity } from "./GiV3Capacity.js";
import type { GiV3Settings } from "./GiV3Settings.js";
import type { GiBrickPoolSnapshot } from "./GiBrickPool.js";
import { GiGpuOwner } from "./GiGpuOwner.js";

const storage = (binding: number, writable = false): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: writable ? "storage" : "read-only-storage" }
});
const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: "uniform" }
});

/** Family A: build_begin is the only writer of the indirect arguments. */
const BEGIN_LAYOUT = [
  [uniform(0), storage(2), storage(3, true), storage(4), storage(5), storage(6), storage(7, true)],
  [storage(0, true), storage(1, true)]
] as const;
/** Family B: store-only stages; the indirect arguments are never bound. */
const STORE_LAYOUT = [
  [uniform(0), storage(2), storage(3, true), storage(6), storage(13)],
  [storage(0, true), storage(1, true), storage(2, true), storage(3, true)]
] as const;
/** Family C: source geometry stages (coverage, per-bin material resolve). */
const GEOMETRY_LAYOUT = [
  [
    uniform(0),
    storage(1),
    storage(3, true),
    storage(4),
    storage(5),
    storage(8),
    storage(9),
    storage(10),
    storage(11),
    storage(12)
  ],
  [storage(0, true), storage(1, true), storage(2, true), storage(4), storage(5)]
] as const;

const STORE_STAGES: readonly GiVoxelBuildStage[] = [
  "store_initialize",
  "build_clear",
  "mark_live",
  "release_slots",
  "build_release",
  "build_allocate",
  "build_publish",
  "build_lookup"
];

const PARAMETER_WORDS = 40;
const BUILD_USAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;

interface MaterialBin {
  readonly pipeline: GPUComputePipeline;
  readonly materialData: GPUBuffer;
  readonly routeWords: number;
  readonly entries: readonly GPUBindGroupEntry[];
  readonly layoutEntries: readonly GPUBindGroupLayoutEntry[];
  readonly virtualTextures: boolean;
}

interface MaterialSet {
  readonly bins: readonly MaterialBin[];
  readonly coverageRoutes: GPUBuffer;
  readonly coverageRouteWords: number;
  readonly virtualTextures: boolean;
  readonly owned: readonly GPUBuffer[];
}

interface SnapshotBinding {
  readonly snapshot: GiBrickPoolSnapshot;
  readonly begin: readonly GPUBindGroup[];
  readonly store: readonly GPUBindGroup[];
  /** One coverage group pair per source segment (base module). */
  readonly coverage: readonly (readonly GPUBindGroup[])[];
  readonly resolve: readonly (readonly GPUBindGroup[])[];
  readonly resolveBins: readonly number[];
  readonly materials: MaterialSet | null;
  readonly segments: number;
  /** Uniform parameter buffers released once the binding is superseded. */
  readonly owned: readonly GPUBuffer[];
}

export interface GiVoxelBuildTiming {
  readonly querySet: GPUQuerySet;
  readonly first: number;
}

/**
 * Persistent world representation (scheme S §7.2), one per GiWorld device epoch.
 *
 * Physical brick slots stay paired with M1 rows (slot + row generation + key);
 * each built slot owns 8³ occupancy bits, an r8 conservative in-brick distance
 * field and up to eight 64-voxel chunks of compact occupied-voxel records.
 * Cold builds consume the bounded M1 GPU build queue with indirect dispatch;
 * material projection keeps one dispatch per native execution bin (cold only).
 * The per-frame trace and world lighting are material-count independent.
 */
export class GiVoxelWorld extends GiGpuOwner {
  readonly capacity: GiWorldCapacity;
  readonly bricks: GPUBuffer;
  readonly voxels: GPUBuffer;
  readonly control: GPUBuffer;
  readonly scratch: GPUBuffer;
  readonly buildArguments: GPUBuffer;
  /** Uniform GiWorldParams, shared by every trace consumer. */
  readonly params: GPUBuffer;
  private readonly paramsWords = new Uint32Array(20);
  private readonly basePipelines = new Map<GiVoxelBuildStage, GPUComputePipeline>();
  private beginPipeline!: GPUComputePipeline;
  private coveragePipeline!: GPUComputePipeline;
  private readonly storeLayouts: GPUBindGroupLayout[];
  private readonly beginLayouts: GPUBindGroupLayout[];
  private readonly geometryLayouts: GPUBindGroupLayout[];
  private readonly materialSets = new WeakMap<readonly WorldRayMaterialSource[], Promise<MaterialSet>>();
  private latestMaterials: Promise<MaterialSet> | null = null;
  private readonly snapshotBindings = new WeakMap<GiBrickPoolSnapshot, SnapshotBinding>();
  private initialized = false;
  private initializing: GPUCommandContext | null = null;
  private boundSnapshot: GiBrickPoolSnapshot | null = null;
  private serial = 0;
  private backlogRevision = 0;
  /** Delayed (fenced) dirty-row count of the bound snapshot; null until observed. */
  private observedBacklog: { snapshot: GiBrickPoolSnapshot; count: number; revision: number } | null = null;

  private constructor(device: GPUDevice, capacity: GiWorldCapacity, accounting?: ResourceAccounting) {
    super(device, "GI V3/world store", capacity.worldBytes, accounting);
    this.capacity = capacity;
    try {
      this.bricks = this.allocate("bricks", capacity.bricksBytes, BUILD_USAGE);
      this.voxels = this.allocate("voxels", capacity.voxelsBytes, BUILD_USAGE);
      this.control = this.allocate("control and queues", capacity.controlWords * 4, BUILD_USAGE);
      this.scratch = this.allocate("cold build scratch", capacity.buildScratchWords * 4, BUILD_USAGE);
      this.buildArguments = this.allocate("build arguments", 16, BUILD_USAGE | GPUBufferUsage.INDIRECT);
      this.params = this.allocate("world parameters", 80, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    } catch (error) {
      this.destroy();
      throw error;
    }
    const cache = geometryQueryPipelines(device).layouts;
    const layouts = (groups: readonly (readonly GPUBindGroupLayoutEntry[])[]) =>
      groups.map((entries) => cache.obtainBindGroupLayout({ entries: [...entries] }));
    this.storeLayouts = layouts(STORE_LAYOUT);
    this.beginLayouts = layouts(BEGIN_LAYOUT);
    this.geometryLayouts = layouts(GEOMETRY_LAYOUT);
    this.writeParams(0);
  }

  static async create(
    device: GPUDevice,
    settings: GiV3Settings,
    accounting?: ResourceAccounting
  ): Promise<GiVoxelWorld> {
    // Complete admission before any allocation; no capacity is clamped.
    const capacity = planGiWorldCapacity(device.limits, settings);
    const world = new GiVoxelWorld(device, capacity, accounting);
    try {
      const empty = planWorldRayMaterials([], 3, true);
      const module = { label: "GI V3/world store build", code: giVoxelBuildWgsl(empty.source, false) };
      const cache = geometryQueryPipelines(device);
      for (const stage of STORE_STAGES) {
        world.basePipelines.set(
          stage,
          await cache.prepare({
            label: `GI V3/world ${stage}`,
            layout: { bindGroupLayouts: STORE_LAYOUT.map((entries) => ({ entries: [...entries] })) },
            compute: { module, entryPoint: stage }
          })
        );
      }
      world.beginPipeline = await cache.prepare({
        label: "GI V3/world build_begin",
        layout: { bindGroupLayouts: BEGIN_LAYOUT.map((entries) => ({ entries: [...entries] })) },
        compute: { module, entryPoint: "build_begin" }
      });
      world.coveragePipeline = await cache.prepare({
        label: "GI V3/world build_coverage",
        layout: { bindGroupLayouts: GEOMETRY_LAYOUT.map((entries) => ({ entries: [...entries] })) },
        compute: { module, entryPoint: "build_coverage" }
      });
      if (!world.valid) {
        throw new Error("GI world store device lost during preparation");
      }
      return world;
    } catch (error) {
      await world.retire();
      throw error;
    }
  }

  get settings(): GiV3Settings {
    return this.capacity.settings;
  }

  /** The store was cleared and initialized by a submitted command. */
  get ready(): boolean {
    return this.valid && this.initialized;
  }

  get boundGeneration(): number {
    return this.boundSnapshot?.generation ?? 0;
  }

  /** Last fenced dirty-row count for the bound snapshot, or null before any. */
  get buildBacklog(): number | null {
    const observed = this.observedBacklog;
    if (observed === null || observed.snapshot !== this.boundSnapshot || observed.revision !== this.backlogRevision) {
      return null;
    }
    return observed.count;
  }

  private writeParams(serial: number): void {
    const capacity = this.capacity;
    const settings = capacity.settings;
    const words = this.paramsWords;
    const floats = new Float32Array(words.buffer);
    words.set([capacity.lookupWordBase, capacity.chunkOwnerWordBase, capacity.slotWordBase, capacity.ringCount], 0);
    words.set([settings.brickCapacity, capacity.chunkCapacity, capacity.voxelWords, capacity.profile.faces], 4);
    words.set([settings.levels, settings.logicalBricksPerAxis, capacity.profile.traceMaxSteps, serial >>> 0], 8);
    floats[12] = settings.baseVoxelSize;
    floats[13] = settings.radianceScale;
    floats[14] = 0;
    floats[15] = 0;
    words.set(
      [capacity.coldQueueWordBase, settings.coldQueueCapacity, capacity.visibleQueueWordBase, settings.visibleQueueCapacity],
      16
    );
    this.device.queue.writeBuffer(this.params, 0, words);
  }

  /** Per-frame serial of the trace consumers (age/visibility). Uniform only. */
  publishFrame(serial: number): void {
    if (!Number.isSafeInteger(serial) || serial < 0) {
      throw new RangeError("GI world frame serial must be a nonnegative integer");
    }
    this.serial = serial;
    this.writeParams(serial);
  }

  get frameSerial(): number {
    return this.serial;
  }

  private dispatch(
    command: GPUCommandContext,
    label: string,
    pipeline: GPUComputePipeline,
    groups: readonly GPUBindGroup[],
    count: number | "indirect",
    timing?: GiVoxelBuildTiming,
    index?: number
  ): void {
    const descriptor: GPUComputePassDescriptor =
      timing === undefined || index === undefined
        ? { label }
        : {
            label,
            timestampWrites: {
              querySet: timing.querySet,
              beginningOfPassWriteIndex: timing.first + index * 2,
              endOfPassWriteIndex: timing.first + index * 2 + 1
            }
          };
    const pass = command.gpu_encoder.beginComputePass(descriptor);
    pass.setPipeline(pipeline);
    for (let group = 0; group < groups.length; group++) {
      pass.setBindGroup(group, groups[group]!);
    }
    if (count === "indirect") {
      pass.dispatchWorkgroupsIndirect(this.buildArguments, 0);
    } else {
      pass.dispatchWorkgroups(count);
    }
    pass.end();
  }

  private ensureInitialized(command: GPUCommandContext, binding: SnapshotBinding): void {
    if (this.initialized || this.initializing === command) {
      return;
    }
    if (this.initializing !== null) {
      throw new Error("GI world store initialization is pending in another command");
    }
    this.initializing = command;
    command.clearBuffer(this.control);
    command.clearBuffer(this.voxels);
    const work = Math.max(this.capacity.chunkCapacity, this.settings.brickCapacity, this.capacity.ringCount);
    this.dispatch(command, "GI V3/world initialize", this.basePipelines.get("store_initialize")!,
      binding.store, Math.ceil(work / 128));
    command.observeSubmission({
      submitted: () => {
        this.initialized = true;
        this.initializing = null;
      },
      aborted: () => {
        this.initializing = null;
      },
      failed: () => {
        this.initializing = null;
      }
    });
  }

  private segmentParams(
    snapshot: GiBrickPoolSnapshot,
    segmentIndex: number,
    lease: GiBrickPoolSnapshot["leases"][number] | undefined,
    segment: { readonly queryTrianglePrefixWordOffset: number } | undefined,
    routeWords: number,
    owned: GPUBuffer[]
  ): GPUBuffer {
    const words = new Uint32Array(PARAMETER_WORDS);
    const floats = new Float32Array(words.buffer);
    const capacity = this.capacity;
    const settings = capacity.settings;
    if (lease !== undefined && segment !== undefined) {
      words.set([
        GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4,
        segment.queryTrianglePrefixWordOffset,
        0,
        lease.productGeneration,
        0,
        0,
        0,
        0,
        lease.productTableSlot,
        lease.assetReferenceBegin
      ]);
    }
    words.set([settings.pendingBrickCapacity, segmentIndex, snapshot.layout.buildQueueWordOffset, snapshot.generation], 16);
    words.set([capacity.lookupWordBase, capacity.chunkOwnerWordBase, capacity.slotWordBase, capacity.ringCount], 20);
    words.set([settings.brickCapacity, capacity.chunkCapacity, capacity.voxelWords, capacity.profile.faces], 24);
    words.set([capacity.buildListWordBase, capacity.buildCellWordBase, capacity.liveSlotWordBase, settings.logicalBricksPerAxis], 28);
    words.set([0, routeWords, capacity.coldQueueWordBase, settings.coldQueueCapacity], 32);
    floats[36] = settings.baseVoxelSize;
    floats[37] = settings.radianceScale;
    const buffer = this.allocate("segment parameters", PARAMETER_WORDS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.device.queue.writeBuffer(buffer, 0, words);
    owned.push(buffer);
    return buffer;
  }

  /** Native execution bins (program x identical resources), planned once per
   * material publication array. Projection resources stay owned by the caller. */
  private materialSet(materials: readonly WorldRayMaterialSource[], feedback?: GPUBuffer): Promise<MaterialSet> {
    let pending = this.materialSets.get(materials);
    if (pending === undefined) {
      const superseded = this.latestMaterials;
      pending = this.prepareMaterialSet(materials, feedback);
      this.materialSets.set(materials, pending);
      this.latestMaterials = pending;
      void pending.catch(() => this.materialSets.delete(materials));
      // A replaced publication is never bound again; release after the next fence.
      if (superseded !== null) {
        void Promise.all([superseded, pending]).then(
          ([old]) => this.deferRelease(old.owned),
          () => undefined
        );
      }
    }
    return pending;
  }

  private async prepareMaterialSet(
    materials: readonly WorldRayMaterialSource[],
    feedback?: GPUBuffer
  ): Promise<MaterialSet> {
    const groups: WorldRayMaterialSource[][] = [];
    const slots = new Set<number>();
    for (const material of materials) {
      if (slots.has(material.materialSlot)) {
        throw new Error("GI geometry material slots must be unique across native bins");
      }
      slots.add(material.materialSlot);
      let bin = groups.find((entries) => {
        const first = entries[0]!;
        return (
          first.binding.program.key === material.binding.program.key &&
          JSON.stringify(first.binding.layoutEntries) === JSON.stringify(material.binding.layoutEntries) &&
          first.binding.entries.length === material.binding.entries.length &&
          first.binding.entries.every((entry, i) => entry.resource === material.binding.entries[i]!.resource)
        );
      });
      if (bin === undefined) {
        bin = [];
        groups.push(bin);
      }
      bin.push(material);
    }
    if (groups.length === 0) {
      throw new Error("GI geometry requires real native material projections");
    }
    const routeSlots = Math.max(...materials.map((entry) => entry.materialSlot + 1));
    const coverage = new Uint32Array(routeSlots * 4);
    for (const entry of materials) {
      coverage[entry.materialSlot * 4 + 3] = entry.alphaCutoff === undefined ? 1 : entry.alphaHash ? 7 : 3;
    }
    const coverageRoutes = this.allocate("coverage routes", coverage.byteLength, BUILD_USAGE);
    this.device.queue.writeBuffer(coverageRoutes, 0, coverage);
    const owned: GPUBuffer[] = [coverageRoutes];
    const cache = geometryQueryPipelines(this.device);
    const bins: MaterialBin[] = [];
    let virtualTextures = false;
    for (const group of groups) {
      const plan = planWorldRayMaterials(group, 3, true);
      const feedbackEntries = plan.virtualTextures ? [storage(1, true)] : [];
      const layout = [GEOMETRY_LAYOUT[0], GEOMETRY_LAYOUT[1], feedbackEntries, plan.layoutEntries];
      // Reject the complete material/geometry binding union before allocation.
      validateWorldRayBindings(this.device.limits, layout.map((entries) => ({ entries: [...entries] })));
      if (plan.virtualTextures && feedback === undefined) {
        throw new Error("GI voxel native VT projection requires the real feedback owner");
      }
      const pipeline = await cache.prepare({
        label: "GI V3/world build_resolve",
        layout: { bindGroupLayouts: layout.map((entries) => ({ entries: [...entries] })) },
        compute: {
          module: { label: "GI V3/world material bin", code: giVoxelBuildWgsl(plan.source, plan.virtualTextures) },
          entryPoint: "build_resolve"
        }
      });
      const routeWords = Math.max(plan.directory.length, routeSlots * 4);
      const directory = new Uint32Array(routeWords);
      directory.set(plan.directory);
      const materialData = this.allocate("native material routes", (routeWords + plan.constants.length) * 4, BUILD_USAGE);
      owned.push(materialData);
      this.device.queue.writeBuffer(materialData, 0, directory);
      if (plan.constants.byteLength > 0) {
        this.device.queue.writeBuffer(materialData, routeWords * 4, plan.constants);
      }
      bins.push({
        pipeline,
        materialData,
        routeWords,
        entries: plan.virtualTextures ? [{ binding: 1, resource: { buffer: feedback! } }, ...plan.entries] : plan.entries,
        layoutEntries: plan.layoutEntries,
        virtualTextures: plan.virtualTextures
      });
      virtualTextures ||= plan.virtualTextures;
    }
    return Object.freeze({ bins, coverageRoutes, coverageRouteWords: routeSlots * 4, virtualTextures, owned });
  }

  private async snapshotBinding(
    snapshot: GiBrickPoolSnapshot,
    materials: readonly WorldRayMaterialSource[] | null,
    feedback?: GPUBuffer
  ): Promise<SnapshotBinding> {
    const existing = this.snapshotBindings.get(snapshot);
    const materialSet = materials === null ? null : await this.materialSet(materials, feedback);
    if (existing !== undefined && (materialSet === null || existing.materials === materialSet)) {
      return existing;
    }
    if (existing !== undefined) {
      this.deferRelease(existing.owned);
    }
    const device = this.device;
    const owned: GPUBuffer[] = [];
    const segments: { lease: GiBrickPoolSnapshot["leases"][number]; segment: GiBrickPoolSnapshot["leases"][number]["segments"][number] }[] = [];
    for (const lease of snapshot.leases) {
      for (const segment of lease.segments) {
        segments.push({ lease, segment });
      }
    }
    const coverageWords = materialSet?.coverageRouteWords ?? 4;
    const baseParams = this.segmentParams(snapshot, segments.length === 0 ? 0xffffffff : 0, segments[0]?.lease,
      segments[0]?.segment, coverageWords, owned);
    const storeOutputs: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.scratch } },
      { binding: 1, resource: { buffer: this.bricks } },
      { binding: 2, resource: { buffer: this.voxels } },
      { binding: 3, resource: { buffer: this.control } }
    ];
    const store = [
      device.createBindGroup({
        label: "GI V3/world store input",
        layout: this.storeLayouts[0]!,
        entries: [
          { binding: 0, resource: { buffer: baseParams } },
          { binding: 2, resource: { buffer: snapshot.directory } },
          { binding: 3, resource: { buffer: snapshot.rows } },
          { binding: 6, resource: { buffer: snapshot.control } },
          { binding: 13, resource: { buffer: snapshot.ringBuckets } }
        ]
      }),
      device.createBindGroup({ label: "GI V3/world store output", layout: this.storeLayouts[1]!, entries: storeOutputs })
    ];
    const begin = [
      device.createBindGroup({
        label: "GI V3/world build_begin input",
        layout: this.beginLayouts[0]!,
        entries: [
          { binding: 0, resource: { buffer: baseParams } },
          { binding: 2, resource: { buffer: snapshot.directory } },
          { binding: 3, resource: { buffer: snapshot.rows } },
          { binding: 4, resource: { buffer: snapshot.references } },
          { binding: 5, resource: { buffer: snapshot.catalog } },
          { binding: 6, resource: { buffer: snapshot.control } },
          { binding: 7, resource: { buffer: this.buildArguments } }
        ]
      }),
      device.createBindGroup({
        label: "GI V3/world build_begin output",
        layout: this.beginLayouts[1]!,
        entries: [
          { binding: 0, resource: { buffer: this.scratch } },
          { binding: 1, resource: { buffer: this.bricks } }
        ]
      })
    ];
    const coverage: GPUBindGroup[][] = [];
    const resolve: GPUBindGroup[][] = [];
    const resolveBins: number[] = [];
    if (materialSet !== null) {
      for (let index = 0; index < segments.length; index++) {
        const { lease, segment } = segments[index]!;
        const geometry = (params: GPUBuffer): GPUBindGroupEntry[] => [
          { binding: 0, resource: { buffer: params } },
          { binding: 1, resource: { buffer: snapshot.source.sourceSnapshot } },
          { binding: 3, resource: { buffer: snapshot.rows } },
          { binding: 4, resource: { buffer: snapshot.references } },
          { binding: 5, resource: { buffer: snapshot.catalog } },
          { binding: 8, resource: { buffer: segment.metadata } },
          ...lease.banks.map((buffer, i) => ({ binding: 9 + i, resource: { buffer } }))
        ];
        const outputs = (materialData: GPUBuffer): GPUBindGroupEntry[] => [
          { binding: 0, resource: { buffer: this.scratch } },
          { binding: 1, resource: { buffer: this.bricks } },
          { binding: 2, resource: { buffer: this.voxels } },
          { binding: 4, resource: { buffer: snapshot.source.identitySnapshot } },
          { binding: 5, resource: { buffer: materialData } }
        ];
        const coverageParams = this.segmentParams(snapshot, index, lease, segment, materialSet.coverageRouteWords, owned);
        coverage.push([
          device.createBindGroup({ label: "GI V3/world coverage source", layout: this.geometryLayouts[0]!,
            entries: geometry(coverageParams) }),
          device.createBindGroup({ label: "GI V3/world coverage store", layout: this.geometryLayouts[1]!,
            entries: outputs(materialSet.coverageRoutes) })
        ]);
        for (let binIndex = 0; binIndex < materialSet.bins.length; binIndex++) {
          const bin = materialSet.bins[binIndex]!;
          const params = this.segmentParams(snapshot, index, lease, segment, bin.routeWords, owned);
          const pipeline = bin.pipeline;
          const feedbackEntries = bin.virtualTextures ? bin.entries.slice(0, 1) : [];
          const materialEntries = bin.virtualTextures ? bin.entries.slice(1) : bin.entries;
          resolve.push([
            device.createBindGroup({ label: "GI V3/world resolve source", layout: pipeline.getBindGroupLayout(0),
              entries: geometry(params) }),
            device.createBindGroup({ label: "GI V3/world resolve store", layout: pipeline.getBindGroupLayout(1),
              entries: outputs(bin.materialData) }),
            device.createBindGroup({ label: "GI V3/world resolve feedback", layout: pipeline.getBindGroupLayout(2),
              entries: [...feedbackEntries] }),
            device.createBindGroup({ label: "GI V3/world resolve material", layout: pipeline.getBindGroupLayout(3),
              entries: [...materialEntries] })
          ]);
          resolveBins.push(binIndex);
        }
      }
    }
    const binding: SnapshotBinding = Object.freeze({
      snapshot,
      begin,
      store,
      coverage,
      resolve,
      resolveBins,
      materials: materialSet,
      segments: segments.length,
      owned
    });
    this.snapshotBindings.set(snapshot, binding);
    return binding;
  }

  /**
   * Bind the submitted current M1 snapshot. On a snapshot change, slots that no
   * source-ready row references release their chunks and the lookup is rebuilt.
   * Same command order: M1 snapshot encode -> bind -> build -> lighting.
   */
  async bindSnapshot(command: GPUCommandContext, snapshot: GiBrickPoolSnapshot): Promise<boolean> {
    if (!this.valid || command.closed || command.device !== this.device || snapshot.device !== this.device) {
      throw new Error("GI world store bind requires a live command on its device");
    }
    if (snapshot === this.boundSnapshot) {
      return false;
    }
    const created = !this.snapshotBindings.has(snapshot);
    const binding = await this.snapshotBinding(snapshot, null);
    if (!this.valid || command.closed || !snapshot.valid) {
      throw new Error("GI world store or snapshot retired during binding");
    }
    this.observe(command);
    snapshot.observeUse(command);
    this.ensureInitialized(command, binding);
    command.clearBuffer(this.scratch, this.capacity.liveSlotWordBase * 4, this.settings.brickCapacity * 4);
    this.dispatch(command, "GI V3/world mark live slots", this.basePipelines.get("mark_live")!, binding.store,
      Math.ceil(Math.max(1, snapshot.bricks.length) / 128));
    this.dispatch(command, "GI V3/world release unreferenced slots", this.basePipelines.get("release_slots")!,
      binding.store, Math.ceil(this.settings.brickCapacity / 128));
    this.dispatch(command, "GI V3/world lookup", this.basePipelines.get("build_lookup")!, binding.store,
      Math.ceil(this.capacity.ringCount / 128));
    const previous = this.boundSnapshot;
    this.boundSnapshot = snapshot;
    this.backlogRevision++;
    command.observeSubmission({
      submitted: () => {
        // The superseded snapshot is never bound again.
        const old = previous === null ? undefined : this.snapshotBindings.get(previous);
        if (old !== undefined && previous !== this.boundSnapshot) {
          this.snapshotBindings.delete(previous!);
          this.deferRelease(old.owned);
        }
      },
      aborted: () => {
        if (this.boundSnapshot === snapshot) {
          this.boundSnapshot = previous;
          this.backlogRevision++;
        }
        // A binding created for this never-submitted command was never used by the
        // GPU. Kept, it would hold its parameter / route buffers in the owner's
        // budget for good: frames aborted while the camera moves (pipeline
        // compilation, a debug view switch) then exhausted it and failed GI with
        // "segment parameters exceeds the admitted owner bytes". The snapshot is
        // bound again (and its binding rebuilt) by the next pump.
        const current = this.snapshotBindings.get(snapshot);
        if (created && current !== undefined && this.boundSnapshot !== snapshot) {
          this.snapshotBindings.delete(snapshot);
          this.releaseUnsubmitted(current.owned);
        }
      },
      failed: () => {}
    });
    return true;
  }

  /**
   * One bounded cold build batch from the M1 GPU queue (<= pendingBrickCapacity
   * bricks). Passes: begin, clear, coverage x segments, release, allocate,
   * resolve x segments x bins, publish, M1 refill, lookup. Stable worlds skip
   * this once a fenced backlog of zero is observed for the bound snapshot.
   */
  async encodeBuild(input: {
    command: GPUCommandContext;
    snapshot: GiBrickPoolSnapshot;
    materials: readonly WorldRayMaterialSource[];
    feedback?: GPUBuffer;
    timing?: GiVoxelBuildTiming;
  }): Promise<void> {
    const { command, snapshot } = input;
    if (snapshot !== this.boundSnapshot) {
      throw new Error("GI world build requires the bound submitted snapshot");
    }
    if (!snapshot.acceptsGeometryBuilds) {
      throw new Error("GI sealed source requires a fresh capture before geometry rebuild");
    }
    const binding = await this.snapshotBinding(snapshot, input.materials, input.feedback);
    if (!this.valid || command.closed || !snapshot.valid || snapshot !== this.boundSnapshot) {
      throw new Error("GI world store or snapshot changed during build preparation");
    }
    this.observe(command);
    snapshot.observeUse(command);
    this.ensureInitialized(command, binding);
    const timing = input.timing;
    this.dispatch(command, "GI V3/world build begin", this.beginPipeline, binding.begin, 1);
    this.dispatch(command, "GI V3/world build clear", this.basePipelines.get("build_clear")!, binding.store, "indirect");
    for (const groups of binding.coverage) {
      this.dispatch(command, "GI V3/world build coverage", this.coveragePipeline, groups, "indirect", timing, 0);
    }
    this.dispatch(command, "GI V3/world build release", this.basePipelines.get("build_release")!, binding.store,
      "indirect");
    this.dispatch(command, "GI V3/world build allocate", this.basePipelines.get("build_allocate")!, binding.store,
      "indirect", timing, 1);
    for (let index = 0; index < binding.resolve.length; index++) {
      const bin = binding.materials!.bins[binding.resolveBins[index]!]!;
      this.dispatch(command, "GI V3/world build resolve", bin.pipeline, binding.resolve[index]!, "indirect");
    }
    this.dispatch(command, "GI V3/world build publish", this.basePipelines.get("build_publish")!, binding.store,
      "indirect");
    snapshot.encodeBuildQueue(command);
    this.dispatch(command, "GI V3/world lookup", this.basePipelines.get("build_lookup")!, binding.store,
      Math.ceil(this.capacity.ringCount / 128));
    this.captureBacklog(command, snapshot);
  }

  /** Delayed residency of the remaining dirty rows; never current-frame control. */
  private captureBacklog(command: GPUCommandContext, snapshot: GiBrickPoolSnapshot): void {
    const staging = this.device.createBuffer({
      label: "GI V3/world build backlog",
      size: 32,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    const handle = this.accounting?.created(
      { kind: "buffer", owner: "GI V3/world backlog", category: "readback", bytes: 32 },
      staging
    );
    const destroy = () => {
      staging.destroy();
      if (handle !== undefined) {
        this.accounting!.destroyed(handle);
      }
    };
    // M1 control: word 0 fault, word 4 published generation, word 5 dirty rows
    // remaining after the refill that follows this batch.
    command.copyBufferToBuffer(snapshot.control, 0, staging, 0, 32);
    const revision = this.backlogRevision;
    command.observeSubmission({
      submitted: (fence) => {
        void (async () => {
          try {
            await fence;
            await staging.mapAsync(GPUMapMode.READ);
            const words = new Uint32Array(staging.getMappedRange());
            const published = words[0] === 0 && words[4] === snapshot.generation;
            const count = published ? words[5]! : 0;
            staging.unmap();
            const prior = this.observedBacklog;
            if (prior === null || prior.snapshot !== snapshot || prior.revision <= revision) {
              this.observedBacklog = { snapshot, count, revision };
            }
          } catch {
            // Device loss or retirement: the backlog stays unknown.
          } finally {
            destroy();
          }
        })();
      },
      aborted: () => destroy(),
      failed: () => destroy()
    });
  }

  /** Release the world's binding caches for a retired snapshot. Its binding's
   * parameter / route buffers go back to the owner budget after the next fence:
   * dropping only the map entry kept them allocated, and every clipmap scroll
   * while the camera moves retires a snapshot, so a walk exhausted the budget
   * (6378 live segment-parameter buffers, "segment parameters exceeds the
   * admitted owner bytes"). */
  forget(snapshot: GiBrickPoolSnapshot): void {
    const binding = this.snapshotBindings.get(snapshot);
    if (binding !== undefined) {
      this.deferRelease(binding.owned);
    }
    this.snapshotBindings.delete(snapshot);
    if (this.boundSnapshot === snapshot) {
      this.boundSnapshot = null;
    }
  }

  get workgroupSize(): number {
    return GI_V3_ABI.workgroupSize;
  }

  static readonly abi = STORE;
}
