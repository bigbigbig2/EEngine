import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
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
import type { GiWorldSourceGeneration } from "./GiWorldSource.js";
import type { GiWorldResidency } from "./GiWorldResidency.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { GI_RESIDENCY_CONTROL } from "../../../shaders/gi_world_residency.js";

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
  [uniform(0), storage(2), storage(3, true), storage(4), storage(5), storage(6, true), storage(7, true)],
  [storage(0, true), storage(1, true)]
] as const;
/** Family B: store-only stages; the indirect arguments are never bound. */
const STORE_LAYOUT = [
  [uniform(0), storage(2), storage(3, true), storage(6)],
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
  /** Material resources (group 3); the VT feedback buffer is bound per frame (group 2). */
  readonly entries: readonly GPUBindGroupEntry[];
  readonly layoutEntries: readonly GPUBindGroupLayoutEntry[];
  readonly virtualTextures: boolean;
  /** Feedback group per VT feedback buffer: the VT owner rotates a fixed set of
   * buffers frame to frame, so each gets its group once (GI world V4). */
  readonly feedbackGroups: WeakMap<GPUBuffer, GPUBindGroup>;
  readonly emptyFeedback: GPUBindGroup | null;
}

interface MaterialSet {
  readonly bins: readonly MaterialBin[];
  readonly coverageRoutes: GPUBuffer;
  readonly coverageRouteWords: number;
  readonly virtualTextures: boolean;
  readonly owned: readonly GPUBuffer[];
}

interface SourceBinding {
  readonly generation: GiWorldSourceGeneration;
  readonly residency: GiWorldResidency;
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
 * Physical brick slots stay paired with residency rows (slot + row generation +
 * key); each built slot owns 8³ occupancy bits, an r8 conservative in-brick
 * distance field and up to eight 64-voxel chunks of compact occupied-voxel
 * records. Cold builds consume the bounded residency build queue of the same
 * command with indirect dispatch; material projection keeps one dispatch per
 * native execution bin. Bindings exist per source generation, never per window
 * move. The per-frame trace and world lighting are material-count independent.
 */
export class GiVoxelWorld extends GiGpuOwner {
  readonly capacity: GiWorldCapacity;
  readonly bricks: GPUBuffer;
  readonly voxels: GPUBuffer;
  readonly control: GPUBuffer;
  readonly scratch: GPUBuffer;
  readonly buildArguments: GPUBuffer;
  /** Brick radiance cache (one entry per ring row) and its per-frame atomic
   * accumulator; written by world lighting and screen probes, read by traces. */
  readonly cache: GPUBuffer;
  readonly cacheAccumulate: GPUBuffer;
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
  private readonly sourceBindings = new WeakMap<GiWorldSourceGeneration, SourceBinding>();
  private readonly preparing = new WeakMap<GiWorldSourceGeneration, Promise<SourceBinding>>();
  private initialized = false;
  private initializing: GPUCommandContext | null = null;
  /** Source generation of the batch in flight (cross-frame build). */
  private buildGeneration: GiWorldSourceGeneration | null = null;
  private serial = 0;

  private constructor(device: GPUDevice, capacity: GiWorldCapacity, accounting?: ResourceAccounting) {
    super(device, "GI V3/world store", capacity.worldBytes, accounting);
    this.capacity = capacity;
    try {
      this.bricks = this.allocate("bricks", capacity.bricksBytes, BUILD_USAGE);
      this.voxels = this.allocate("voxels", capacity.voxelsBytes, BUILD_USAGE);
      this.control = this.allocate("control and queues", capacity.controlWords * 4, BUILD_USAGE);
      this.scratch = this.allocate("cold build scratch", capacity.buildScratchWords * 4, BUILD_USAGE);
      this.buildArguments = this.allocate("build arguments", 48, BUILD_USAGE | GPUBufferUsage.INDIRECT);
      this.params = this.allocate("world parameters", 80, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.cache = this.allocate("brick radiance cache", capacity.cacheBytes, BUILD_USAGE);
      this.cacheAccumulate = this.allocate("brick radiance cache accumulator", capacity.cacheAccumulateBytes, BUILD_USAGE);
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

  /** `scope`: devtools scope id (NativeScopeCatalog 309-314); an explicit oracle
   * `timing` slot replaces it. */
  private dispatch(
    command: GPUCommandContext,
    label: string,
    pipeline: GPUComputePipeline,
    groups: readonly GPUBindGroup[],
    // Indirect arguments of build_begin: clear (first frame of a batch), coverage, finish.
    count: number | "clear" | "coverage" | "finish",
    scope: number,
    timing?: GiVoxelBuildTiming,
    index?: number
  ): void {
    const pass =
      timing === undefined || index === undefined
        ? beginNativeComputePass(command, scope, { label })
        : command.gpu_encoder.beginComputePass({
            label,
            timestampWrites: {
              querySet: timing.querySet,
              beginningOfPassWriteIndex: timing.first + index * 2,
              endOfPassWriteIndex: timing.first + index * 2 + 1
            }
          });
    pass.setPipeline(pipeline);
    for (let group = 0; group < groups.length; group++) {
      pass.setBindGroup(group, groups[group]!);
    }
    if (typeof count === "string") {
      pass.dispatchWorkgroupsIndirect(this.buildArguments, count === "clear" ? 0 : count === "coverage" ? 16 : 32);
    } else {
      pass.dispatchWorkgroups(count);
    }
    pass.end();
  }

  private ensureInitialized(command: GPUCommandContext, binding: SourceBinding): void {
    if (this.initialized || this.initializing === command) {
      return;
    }
    if (this.initializing !== null) {
      throw new Error("GI world store initialization is pending in another command");
    }
    this.initializing = command;
    command.clearBuffer(this.control);
    command.clearBuffer(this.voxels);
    command.clearBuffer(this.cache);
    command.clearBuffer(this.cacheAccumulate);
    const work = Math.max(this.capacity.chunkCapacity, this.settings.brickCapacity, this.capacity.ringCount);
    this.dispatch(command, "GI V3/world initialize", this.basePipelines.get("store_initialize")!,
      binding.store, Math.ceil(work / 128), 310);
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
    binding: { readonly generation: GiWorldSourceGeneration; readonly residency: GiWorldResidency },
    segmentIndex: number,
    lease: GiWorldSourceGeneration["leases"][number] | undefined,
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
    words.set([settings.pendingBrickCapacity, segmentIndex, binding.residency.layout.buildQueueWordOffset,
      binding.generation.generation], 16);
    words.set([capacity.lookupWordBase, capacity.chunkOwnerWordBase, capacity.slotWordBase, capacity.ringCount], 20);
    words.set([settings.brickCapacity, capacity.chunkCapacity, capacity.voxelWords, capacity.profile.faces], 24);
    words.set([capacity.buildListWordBase, capacity.buildCellWordBase, capacity.liveSlotWordBase, settings.logicalBricksPerAxis], 28);
    words.set([0, routeWords, capacity.coldQueueWordBase, settings.coldQueueCapacity], 32);
    floats[36] = settings.baseVoxelSize;
    floats[37] = settings.radianceScale;
    // grid.z: references per batch brick per frame (cross-frame build window).
    words[38] = settings.buildWindowReferences;
    const buffer = this.allocate("segment parameters", PARAMETER_WORDS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.device.queue.writeBuffer(buffer, 0, words);
    owned.push(buffer);
    return buffer;
  }

  /** Native execution bins (program x identical resources), planned once per
   * material publication array. Projection resources stay owned by the caller. */
  private materialSet(materials: readonly WorldRayMaterialSource[]): Promise<MaterialSet> {
    let pending = this.materialSets.get(materials);
    if (pending === undefined) {
      const superseded = this.latestMaterials;
      pending = this.prepareMaterialSet(materials);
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

  private async prepareMaterialSet(materials: readonly WorldRayMaterialSource[]): Promise<MaterialSet> {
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
        entries: plan.entries,
        layoutEntries: plan.layoutEntries,
        virtualTextures: plan.virtualTextures,
        feedbackGroups: new WeakMap(),
        emptyFeedback: plan.virtualTextures
          ? null
          : this.device.createBindGroup({ label: "GI V3/world resolve no feedback", layout: pipeline.getBindGroupLayout(2), entries: [] })
      });
      virtualTextures ||= plan.virtualTextures;
    }
    return Object.freeze({ bins, coverageRoutes, coverageRouteWords: routeSlots * 4, virtualTextures, owned });
  }

  private async createBinding(
    generation: GiWorldSourceGeneration,
    residency: GiWorldResidency,
    materials: readonly WorldRayMaterialSource[],
    feedback?: GPUBuffer
  ): Promise<SourceBinding> {
    const materialSet = await this.materialSet(materials);
    if (materialSet.virtualTextures && feedback === undefined) {
      throw new Error("GI voxel native VT projection requires the real feedback owner");
    }
    const device = this.device;
    const owned: GPUBuffer[] = [];
    const key = { generation, residency };
    const segments: {
      lease: GiWorldSourceGeneration["leases"][number];
      segment: GiWorldSourceGeneration["leases"][number]["segments"][number];
    }[] = [];
    for (const lease of generation.leases) {
      for (const segment of lease.segments) {
        segments.push({ lease, segment });
      }
    }
    const baseParams = this.segmentParams(key, segments.length === 0 ? 0xffffffff : 0, segments[0]?.lease,
      segments[0]?.segment, materialSet.coverageRouteWords, owned);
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
          { binding: 2, resource: { buffer: residency.directory } },
          { binding: 3, resource: { buffer: residency.rows } },
          { binding: 6, resource: { buffer: residency.control } }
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
          { binding: 2, resource: { buffer: residency.directory } },
          { binding: 3, resource: { buffer: residency.rows } },
          { binding: 4, resource: { buffer: residency.references } },
          { binding: 5, resource: { buffer: generation.catalog } },
          { binding: 6, resource: { buffer: residency.control } },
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
    for (let index = 0; index < segments.length; index++) {
      const { lease, segment } = segments[index]!;
      const geometry = (params: GPUBuffer): GPUBindGroupEntry[] => [
        { binding: 0, resource: { buffer: params } },
        { binding: 1, resource: { buffer: generation.source.sourceSnapshot } },
        { binding: 3, resource: { buffer: residency.rows } },
        { binding: 4, resource: { buffer: residency.references } },
        { binding: 5, resource: { buffer: generation.catalog } },
        { binding: 8, resource: { buffer: segment.metadata } },
        ...lease.banks.map((buffer, i) => ({ binding: 9 + i, resource: { buffer } }))
      ];
      const outputs = (materialData: GPUBuffer): GPUBindGroupEntry[] => [
        { binding: 0, resource: { buffer: this.scratch } },
        { binding: 1, resource: { buffer: this.bricks } },
        { binding: 2, resource: { buffer: this.voxels } },
        { binding: 4, resource: { buffer: generation.source.identitySnapshot } },
        { binding: 5, resource: { buffer: materialData } }
      ];
      const coverageParams = this.segmentParams(key, index, lease, segment, materialSet.coverageRouteWords, owned);
      coverage.push([
        device.createBindGroup({ label: "GI V3/world coverage source", layout: this.geometryLayouts[0]!,
          entries: geometry(coverageParams) }),
        device.createBindGroup({ label: "GI V3/world coverage store", layout: this.geometryLayouts[1]!,
          entries: outputs(materialSet.coverageRoutes) })
      ]);
      for (let binIndex = 0; binIndex < materialSet.bins.length; binIndex++) {
        const bin = materialSet.bins[binIndex]!;
        const params = this.segmentParams(key, index, lease, segment, bin.routeWords, owned);
        const pipeline = bin.pipeline;
        // Group 2 (VT feedback) is chosen per frame (resolveFeedback).
        resolve.push([
          device.createBindGroup({ label: "GI V3/world resolve source", layout: pipeline.getBindGroupLayout(0),
            entries: geometry(params) }),
          device.createBindGroup({ label: "GI V3/world resolve store", layout: pipeline.getBindGroupLayout(1),
            entries: outputs(bin.materialData) }),
          device.createBindGroup({ label: "GI V3/world resolve material", layout: pipeline.getBindGroupLayout(3),
            entries: [...bin.entries] })
        ]);
        resolveBins.push(binIndex);
      }
    }
    return Object.freeze({
      generation,
      residency,
      begin,
      store,
      coverage,
      resolve,
      resolveBins,
      materials: materialSet,
      segments: segments.length,
      owned
    });
  }

  /**
   * Bind groups of one source generation (created once per generation, off the
   * frame path). Frames encode only generations whose binding is ready.
   */
  prepareBinding(
    generation: GiWorldSourceGeneration,
    residency: GiWorldResidency,
    materials: readonly WorldRayMaterialSource[],
    feedback?: GPUBuffer
  ): Promise<void> {
    const existing = this.sourceBindings.get(generation);
    if (existing !== undefined && existing.residency === residency) {
      return Promise.resolve();
    }
    let pending = this.preparing.get(generation);
    if (pending === undefined) {
      pending = this.createBinding(generation, residency, materials, feedback);
      this.preparing.set(generation, pending);
      void pending.then(
        (binding) => {
          this.preparing.delete(generation);
          if (!this.valid) {
            return;
          }
          const previous = this.sourceBindings.get(generation);
          if (previous !== undefined) {
            this.deferRelease(previous.owned);
          }
          this.sourceBindings.set(generation, binding);
        },
        () => this.preparing.delete(generation)
      );
    }
    return pending.then(() => undefined);
  }

  /** A binding for this generation is ready (the VT feedback buffer is bound per frame). */
  hasBinding(generation: GiWorldSourceGeneration): boolean {
    return this.sourceBindings.has(generation);
  }

  /** VT feedback group of one material bin for this frame's feedback buffer. */
  private resolveFeedback(bin: MaterialBin, feedback: GPUBuffer | undefined): GPUBindGroup {
    if (!bin.virtualTextures) {
      return bin.emptyFeedback!;
    }
    if (feedback === undefined) {
      throw new Error("GI voxel native VT projection requires the frame's VT feedback buffer");
    }
    let group = bin.feedbackGroups.get(feedback);
    if (group === undefined) {
      group = this.device.createBindGroup({
        label: "GI V3/world resolve feedback",
        layout: bin.pipeline.getBindGroupLayout(2),
        entries: [{ binding: 1, resource: { buffer: feedback } }]
      });
      bin.feedbackGroups.set(feedback, group);
    }
    return group;
  }

  /**
   * Frame-encoded world update after the residency passes of the same command:
   * release slots no ready row references, one bounded cold build batch of the
   * published residency queue (when `build`), then the toroidal lookup.
   * Synchronous; never awaits, never reads back.
   */
  encodeUpdate(
    command: GPUCommandContext,
    generation: GiWorldSourceGeneration,
    input: { readonly build: boolean; readonly feedback?: GPUBuffer; readonly timing?: GiVoxelBuildTiming }
  ): void {
    const binding = this.sourceBindings.get(generation);
    if (binding === undefined) {
      throw new Error("GI world store update requires the prepared binding of its source generation");
    }
    if (!this.valid || command.closed || command.device !== this.device) {
      throw new Error("GI world store update requires a live command on its device");
    }
    this.observe(command);
    generation.observeUse(command);
    this.ensureInitialized(command, binding);
    if (input.build && this.buildGeneration !== generation) {
      // A batch in flight belongs to the previous source generation (its references
      // and catalog indices): drop it. Its rows stay dirty and are selected again.
      command.clearBuffer(this.scratch, 0, STORE.buildScratchHeaderWords * 4);
      command.clearBuffer(binding.residency.control, GI_RESIDENCY_CONTROL.buildBusy * 4, 4);
      this.buildGeneration = generation;
    }
    const rows = binding.residency.ringCount;
    command.clearBuffer(this.scratch, this.capacity.liveSlotWordBase * 4, this.settings.brickCapacity * 4);
    this.dispatch(command, "GI V3/world mark live slots", this.basePipelines.get("mark_live")!, binding.store,
      Math.ceil(rows / 128), 309);
    this.dispatch(command, "GI V3/world release unreferenced slots", this.basePipelines.get("release_slots")!,
      binding.store, Math.ceil(this.settings.brickCapacity / 128), 309);
    if (input.build) {
      const timing = input.timing;
      this.dispatch(command, "GI V3/world build begin", this.beginPipeline, binding.begin, 1, 310);
      this.dispatch(command, "GI V3/world build clear", this.basePipelines.get("build_clear")!, binding.store, "clear", 310);
      for (const groups of binding.coverage) {
        this.dispatch(command, "GI V3/world build coverage", this.coveragePipeline, groups, "coverage", 311, timing, 0);
      }
      this.dispatch(command, "GI V3/world build release", this.basePipelines.get("build_release")!, binding.store,
        "finish", 310);
      this.dispatch(command, "GI V3/world build allocate", this.basePipelines.get("build_allocate")!, binding.store,
        "finish", 312, timing, 1);
      for (let index = 0; index < binding.resolve.length; index++) {
        const bin = binding.materials!.bins[binding.resolveBins[index]!]!;
        const [source, store, material] = binding.resolve[index]!;
        this.dispatch(command, "GI V3/world build resolve", bin.pipeline,
          [source!, store!, this.resolveFeedback(bin, input.feedback), material!], "finish", 313);
      }
      this.dispatch(command, "GI V3/world build publish", this.basePipelines.get("build_publish")!, binding.store,
        "finish", 310);
    }
    this.dispatch(command, "GI V3/world lookup", this.basePipelines.get("build_lookup")!, binding.store,
      Math.ceil(this.capacity.ringCount / 128), 314);
  }

  /** Release the binding of a retired source generation after the next fence. */
  forget(generation: GiWorldSourceGeneration): void {
    const binding = this.sourceBindings.get(generation);
    if (binding !== undefined) {
      this.deferRelease(binding.owned);
    }
    this.sourceBindings.delete(generation);
  }

  get workgroupSize(): number {
    return GI_V3_ABI.workgroupSize;
  }

  static readonly abi = STORE;
}
