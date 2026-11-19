import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../../gpu/ResourceAccounting.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES } from "../../../gpu/GeometryQueryDirectory.js";
import type { WorldRayMaterialSource } from "../../rayquery/WorldRayMaterial.js";
import { planWorldRayMaterials } from "../../rayquery/WorldRayMaterial.js";
import { validateWorldRayBindings } from "../../rayquery/WorldRayBindings.js";
import { giVoxelBuildWgsl } from "../../../shaders/gi_voxel_build.js";
import { GI_ACTIVE_SURFACES_WGSL } from "../../../shaders/gi_active_surfaces.js";
import { GI_QUERY_ABI } from "./GiQueryAbi.js";
import type { GiBrickPoolSnapshot } from "./GiBrickPool.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";

export interface GiVoxelCapacity {
  readonly fragmentCapacity: number;
  readonly attachmentCapacity: number;
  readonly maximumBytes: number;
  /** Cold contiguous logical directory window; no visibility/readback selection. */
  readonly brickBegin?: number;
  readonly brickCount?: number;
}

interface SegmentBinding {
  readonly groups: ReadonlyMap<string, readonly GPUBindGroup[]>;
  readonly settings: GPUBuffer;
  readonly phase: 0 | 1;
  readonly bin: number;
  readonly attachmentBank: number;
  readonly resources: readonly (readonly GPUBindGroupEntry[])[];
}

export interface GiCellQueryBatch {
  readonly offsets: readonly number[];
  encode(command: GPUCommandContext): void;
}

/** M2 immutable geometry candidate. One window keeps all source work, cells,
 * fragments and exact attachments bounded. No private submit/readback control.
 * The source snapshot is retained until the last geometry consumer fence. */
export class GiVoxelStore {
  readonly brickBegin: number;
  readonly brickCount: number;
  readonly data: GPUBuffer;
  readonly fragments: GPUBuffer;
  readonly attachments: GPUBuffer;
  readonly attachmentBanks: readonly GPUBuffer[];
  readonly attributes: GPUBuffer;
  readonly activeOrdinary: GPUBuffer;
  private activePipeline!: GPUComputePipeline;
  private activeGroup!: GPUBindGroup;
  private activeCounts!: Promise<Readonly<{ ordinary: number; exact: number }>>;
  private readonly indirect: GPUBuffer;
  get byteLength(): number {
    return this.buffers.reduce((sum, buffer) => sum + buffer.size, 0);
  }
  private readonly buffers: GPUBuffer[] = [];
  private readonly handles: ResourceHandle[] = [];
  private readonly bindings: SegmentBinding[] = [];
  private readonly parameterWords = new Map<GPUBuffer, Uint32Array>();

  private readonly pipeline: ReadonlyMap<string, GPUComputePipeline>[] = [];
  private readonly exactPipelines: GPUComputePipeline[] = [];
  private readonly exactLayouts: GPUBindGroupLayout[] = [];
  private readonly hybridPipelines: GPUComputePipeline[] = [];
  private ordinaryPipeline!: GPUComputePipeline;
  private ordinaryLayout!: GPUBindGroupLayout;
  private encoded = false;
  private producer: GPUCommandContext | null = null;
  private destroyed = false;
  private retiring = false;
  private queryRetains = 0;
  private poisoned = false;
  private readonly pending = new Set<GPUCommandContext>();
  private readonly commands = new WeakSet<GPUCommandContext>();
  private completion: Promise<void> = Promise.resolve();
  private readonly retired: Promise<void>;
  private finishRetirement!: () => void;

  private constructor(
    readonly source: GiBrickPoolSnapshot,
    readonly capacity: GiVoxelCapacity,
    private readonly accounting?: ResourceAccounting
  ) {
    this.retired = new Promise((resolve) => {
      this.finishRetirement = resolve;
    });
    const device = source.device;
    this.brickBegin = capacity.brickBegin ?? 0;
    this.brickCount = capacity.brickCount ?? source.bricks.length;
    if (
      !Number.isSafeInteger(this.brickBegin) ||
      !Number.isSafeInteger(this.brickCount) ||
      this.brickBegin < 0 ||
      this.brickCount < 1 ||
      this.brickBegin + this.brickCount > source.bricks.length
    ) {
      throw new RangeError("GI geometry window must cover a complete admitted directory interval");
    }
    const cells = this.brickCount * 512;
    if (
      ![capacity.fragmentCapacity, capacity.attachmentCapacity, capacity.maximumBytes].every(
        (value) => Number.isSafeInteger(value) && value > 0
      ) ||
      capacity.attachmentCapacity > 4194304
    ) {
      throw new RangeError("GI geometry requires finite complete record capacities within four banks");
    }
    if (
      Math.ceil(cells / 128) > device.limits.maxComputeWorkgroupsPerDimension ||
      Math.ceil(capacity.fragmentCapacity / 128) > device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("GI voxel dispatch exceeds negotiated one-dimensional work capacity");
    }
    const bankSizes: number[] = [];
    for (let begin = 0; begin < capacity.attachmentCapacity; begin += 1048576) {
      bankSizes.push(Math.min(1048576, capacity.attachmentCapacity - begin) * 96);
    }
    const sizes = [
      (32 + cells * 8 + source.layout.clusterCount) * 4,
      capacity.fragmentCapacity * 32,
      ...bankSizes,
      cells * 64 + capacity.fragmentCapacity * 48,
      (1 + cells) * 4
    ];
    const total = sizes.reduce((a, b) => a + Math.max(16, b), 0);
    if (
      ![capacity.fragmentCapacity, capacity.attachmentCapacity, capacity.maximumBytes].every(
        (value) => Number.isSafeInteger(value) && value > 0
      ) ||
      capacity.attachmentCapacity > 4194304 ||
      total > capacity.maximumBytes ||
      sizes.some(
        (size) =>
          !Number.isSafeInteger(size) ||
          size > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize)
      )
    ) {
      throw new RangeError(
        "GI voxel complete geometry/fragment/attachment capacity rejected before allocation"
      );
    }
    source.retain();
    try {
      this.data = this.allocate("cell coverage and publication", sizes[0]!);
      this.fragments = this.allocate("complete fragment locator index", sizes[1]!);
      this.attachmentBanks = Object.freeze(
        bankSizes.map((size, index) => this.allocate(`exact surface attachments bank ${index}`, size))
      );
      this.attachments = this.attachmentBanks[0]!;
      this.attributes = this.allocate(
        "single-writer surface attributes",
        cells * 64 + capacity.fragmentCapacity * 48
      );
      this.indirect = this.allocate("resolve indirect arguments", 12);
      this.activeOrdinary = this.allocate("active ordinary surface directory", sizes.at(-1)!);
    } catch (error) {
      this.destroy();
      throw error;
    }
    void device.lost.then(() => this.destroy());
  }

  private allocate(label: string, bytes: number, uniform = false): GPUBuffer {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      this.byteLength + Math.max(16, bytes) > this.capacity.maximumBytes
    ) {
      throw new RangeError("GI geometry candidate including bindings exceeds admitted bytes");
    }
    const buffer = this.source.device.createBuffer({
      label: `GI V3/M2 ${label}`,
      size: Math.max(16, bytes),
      usage:
        (uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE) |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST |
        (label === "resolve indirect arguments" ? GPUBufferUsage.INDIRECT : 0)
    });
    this.buffers.push(buffer);
    if (this.accounting !== undefined) {
      this.handles.push(
        this.accounting.created(
          {
            kind: "buffer",
            owner: "GI V3/M2 geometry",
            bytes: buffer.size,
            category: "resident",
            label: buffer.label
          },
          buffer
        )
      );
    }
    return buffer;
  }

  static async create(input: {
    source: GiBrickPoolSnapshot;
    materials: readonly WorldRayMaterialSource[];
    capacity: GiVoxelCapacity;
    feedback?: GPUBuffer;
    accounting?: ResourceAccounting;
  }): Promise<GiVoxelStore> {
    const device = input.source.device;
    if (!input.source.acceptsGeometryBuilds) {
      throw new Error("GI sealed source requires a fresh capture before geometry rebuild");
    }
    // Material bins preserve native resources and do not depend on material
    // instance count. A finite union is admitted before any GPU allocation.
    const bins: WorldRayMaterialSource[][] = [];
    const slots = new Set<number>();
    for (const material of input.materials) {
      if (slots.has(material.materialSlot)) {
        throw new Error("GI geometry material slots must be unique across native bins");
      }
      slots.add(material.materialSlot);
      let bin = bins.find((entries) => {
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
        bins.push(bin);
      }
      bin.push(material);
    }
    if (bins.length === 0) {
      throw new Error("GI geometry requires real native material projections");
    }
    // Reject the complete real material/geometry binding union before allocating
    // geometry buffers (VT consumes one extra storage).
    for (const bin of bins) {
      const material = planWorldRayMaterials(bin, 3, true);
      const storage = (binding: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" }
      });
      validateWorldRayBindings(device.limits, [
        {
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            ...Array.from({ length: 11 }, (_, i) => storage(i + 1))
          ]
        },
        { entries: Array.from({ length: 4 }, (_, i) => storage(i)) },
        { entries: material.virtualTextures ? [storage(1)] : [] },
        { entries: material.layoutEntries }
      ]);
    }
    const result = new GiVoxelStore(input.source, input.capacity, input.accounting);
    try {
      result.activePipeline = await geometryQueryPipelines(device).prepare({
        label: "GI V3/M2 active ordinary surfaces",
        layout: { bindGroupLayouts: [{ entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        ] }] },
        compute: { module: { code: GI_ACTIVE_SURFACES_WGSL }, entryPoint: "main" },
      });
      result.activeGroup = device.createBindGroup({
        layout: result.activePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: result.data } },
          { binding: 1, resource: { buffer: result.activeOrdinary } },
        ],
      });
      for (let binIndex = 0; binIndex < bins.length; binIndex++) {
        const material = planWorldRayMaterials(bins[binIndex]!, 3, true);
        const storage = (binding: number, writable = false): GPUBindGroupLayoutEntry => ({
          binding,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: writable ? "storage" : "read-only-storage" }
        });
        const geometryEntries: GPUBindGroupLayoutEntry[] = [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          ...[1, 2, 4, 5, 8, 9, 10, 11, 12].map((binding) => storage(binding)),
          storage(3, true),
          storage(6, true),
          storage(7, true)
        ];
        const outputEntries = [storage(0, true), storage(1), storage(2), storage(3, true)];
        const feedbackEntries = material.virtualTextures ? [storage(1, true)] : [];
        const stages = new Map<string, readonly (readonly GPUBindGroupLayoutEntry[])[]>();
        for (const name of ["clear", "coverage", "admit", "resolve", "publish"]) {
          const geometry =
            name === "coverage"
              ? geometryEntries
              : name === "resolve"
                ? geometryEntries.filter((entry) => entry.binding !== 3)
                : name === "publish"
                  ? geometryEntries.filter(
                      (entry) => entry.binding === 0 || entry.binding === 3 || entry.binding === 6
                    )
                  : geometryEntries.filter((entry) => entry.binding === 0 || entry.binding === 6);
          const outputs =
            name === "resolve"
              ? outputEntries
              : name === "coverage"
                ? outputEntries.filter((entry) => entry.binding === 2)
                : [];
          const entries = [
            geometry,
            outputs,
            name === "resolve" ? feedbackEntries : [],
            name === "resolve" ? material.layoutEntries : []
          ];
          validateWorldRayBindings(
            device.limits,
            entries.map((entries) => ({ entries }))
          );
          stages.set(name, entries);
        }
        if (material.virtualTextures && input.feedback === undefined) {
          throw new Error("GI voxel native VT projection requires the real feedback owner");
        }
        const feedbackResources = material.virtualTextures
          ? [{ binding: 1, resource: { buffer: input.feedback! } }]
          : [];
        const cache = geometryQueryPipelines(device);
        const layouts = new Map<string, GPUBindGroupLayout[]>();
        for (const [name, entries] of stages) {
          layouts.set(
            name,
            entries.map((entries) => cache.layouts.obtainBindGroupLayout({ entries: [...entries] }))
          );
        }
        const queryCode = `
struct GiCellQuery { origin: vec4f, direction: vec4f, cell: vec4u, }
@group(0) @binding(13) var<storage, read> cell_queries: array<GiCellQuery>;
@group(1) @binding(4) var<storage, read_write> cell_results: array<vec4u>;
@compute @workgroup_size(64)
fn exact_queries(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=arrayLength(&cell_queries)) {return;}
  let ray=cell_queries[id.x];
  let input = GiQueryInput(ray.origin, ray.direction, vec4u(0u), vec4u(0u), vec4u(0u));
  let hit=gi_local_exact_cell(ray.cell.x,input,ray.origin.w,ray.direction.w);
  let uncertain = hit.uncertain <= hit.distance;
  cell_results[id.x*2u]=vec4u(select(hit.status, 2u, uncertain),hit.fragment,hit.attachment,hit.side);
  cell_results[id.x*2u+1u]=vec4u(bitcast<u32>(hit.distance),bitcast<vec2u>(hit.bary),0u);
}
@compute @workgroup_size(64)
fn ordinary_queries(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=arrayLength(&cell_queries)) {return;}
  let ray=cell_queries[id.x];
  let hit=gi_ordinary_cell(ray.cell.x,ray.origin.xyz,ray.direction.xyz,ray.origin.w,ray.direction.w);
  cell_results[id.x*2u]=vec4u(hit.status,hit.fragment,hit.attachment,hit.side);
  cell_results[id.x*2u+1u]=vec4u(bitcast<u32>(hit.distance),bitcast<vec2u>(hit.bary),0u);
}
`;
        // The hybrid path reduces into one ray record across the strictly
        // ordered native/segment dispatches.
        const hybridCode = /* wgsl */ `
@group(0) @binding(13) var<storage, read> gi_cell_queue: array<u32>;
@group(1) @binding(4) var<storage, read_write> gi_states: array<GiQueryState>;
@group(1) @binding(5) var<uniform> queue_round: GiQueueRound;
@compute @workgroup_size(64)
fn hybrid_exact(@builtin(global_invocation_id) id: vec3u) {
  let head = queue_round.read_head;
  if (id.x >= gi_cell_queue[head + 2u] || gi_cell_queue[head + 1u] != 0u) { return; }
  let index = gi_cell_queue[id.x + queue_round.payload + queue_round.capacity];
  var state = gi_states[index];
  if (state.result.x != GI_EXACT_CELL || state.cursor.y != params.offsets.x) { return; }
  if (atomicLoad(&data[cell_word(state.cursor.z) + 6u]) != 2u) { return; }
  let end = bitcast<f32>(state.cursor.w);
  let hit = gi_local_exact_cell(state.cursor.z, state.ray, bitcast<f32>(state.cursor.x),
    min(end, bitcast<f32>(state.hit.x)));
  // Fragment coverage and nearest unknown distance are separate from accepted hit.
  if (hit.status == 5u || hit.status == 2u) {
    state.result.x = GI_FAULT;
    gi_states[index] = state;
    return;
  }
  state.ray.self_hit.w += hit.visited;
  state.hit.w = bitcast<u32>(min(bitcast<f32>(state.hit.w), hit.uncertain));
  if (hit.status == 0u) {
    let prior = state.result.y;
    if (prior == GI_INVALID || hit.distance < bitcast<f32>(state.hit.x) ||
        (hit.distance == bitcast<f32>(state.hit.x) &&
         fragments[hit.fragment * 2u].x < fragments[prior * 2u].x)) {
      state.result = vec4u(GI_EXACT_CELL, hit.fragment, hit.attachment, hit.side);
      state.hit = vec4u(bitcast<u32>(hit.distance), bitcast<vec2u>(hit.bary), state.hit.w);
    }
  }
  gi_states[index] = state;
}
`;
        const module = {
          label: "GI V3/M2 voxel build",
          code: giVoxelBuildWgsl(material.source, material.virtualTextures) + queryCode
        };

        const pipelines = new Map<string, GPUComputePipeline>();
        for (const entryPoint of ["clear", "coverage", "admit", "resolve", "publish"]) {
          pipelines.set(
            entryPoint,
            await cache.prepare({
              label: `GI V3/M2 ${entryPoint}`,
              layout: {
                bindGroupLayouts: stages.get(entryPoint)!.map((entries) => ({ entries: [...entries] }))
              },
              compute: { module, entryPoint }
            })
          );
        }
        result.pipeline.push(pipelines);
        if (binIndex === 0) {
          const ordinaryEntries = [
            geometryEntries.filter((entry) => entry.binding === 0 || entry.binding === 6).concat(storage(13)),
            [storage(3, true), storage(4, true)]
          ];
          validateWorldRayBindings(
            device.limits,
            ordinaryEntries.map((entries) => ({ entries }))
          );
          result.ordinaryLayout = cache.layouts.obtainBindGroupLayout({ entries: ordinaryEntries[1]! });
          result.ordinaryPipeline = await cache.prepare({
            label: "GI V3/M2 ordinary plane queries",
            layout: { bindGroupLayouts: ordinaryEntries.map((entries) => ({ entries })) },
            compute: { module, entryPoint: "ordinary_queries" }
          });
        }
        const exactEntries = [
          [
            ...geometryEntries.filter((entry) => entry.binding !== 3 && entry.binding !== 2),
            storage(13)
          ],
          [storage(1), storage(2), storage(4, true)],
          feedbackEntries,
          material.layoutEntries
        ];
        validateWorldRayBindings(
          device.limits,
          exactEntries.map((entries) => ({ entries }))
        );
        const exactLayouts = exactEntries.map((entries) =>
          cache.layouts.obtainBindGroupLayout({ entries: [...entries] })
        );
        result.exactLayouts.push(...exactLayouts);
        result.exactPipelines.push(
          await cache.prepare({
            label: "GI V3/M2 local exact query",
            layout: { bindGroupLayouts: exactEntries.map((entries) => ({ entries: [...entries] })) },
            compute: { module, entryPoint: "exact_queries" }
          })
        );
        result.hybridPipelines.push(
          await cache.prepare({
            label: "GI V3/M3 native exact interval reduction",
            layout: { bindGroupLayouts: exactEntries.map((entries, group) => ({
              entries: group === 1 ? [...entries, {
                binding: 5, visibility: GPUShaderStage.COMPUTE,
                buffer: { type: "uniform" as const, hasDynamicOffset: true, minBindingSize: 16 }
              }] : [...entries]
            })) },
            compute: {
              module: {
                label: "GI V3/M3 native interval",
                code: giVoxelBuildWgsl(material.source, material.virtualTextures) + hybridCode
              },
              entryPoint: "hybrid_exact"
            }
          })
        );
        if (!input.source.valid) {
          throw new Error("GI source retired during voxel pipeline preparation");
        }
        const routeBytes = Math.max(
          material.directory.byteLength,
          ...input.materials.map((entry) => (entry.materialSlot + 1) * 16)
        );
        const directory = new Uint32Array(routeBytes / 4);
        directory.set(material.directory);
        if (binIndex === 0) {
          // Coverage needs flags for every bin, but never their native resources.
          for (const entry of input.materials) {
            const at = entry.materialSlot * 4;
            if (directory[at + 3] === 0) {
              directory[at + 3] = entry.alphaCutoff === undefined ? 1 : entry.alphaHash ? 7 : 3;
            }
          }
        }
        const materialData = result.allocate(
          "native material constants and routes",
          routeBytes + material.constants.byteLength
        );
        device.queue.writeBuffer(materialData, 0, directory);
        if (material.constants.byteLength > 0) {
          device.queue.writeBuffer(materialData, routeBytes, material.constants);
        }
        const coverageData = result.allocate("coverage routes", routeBytes + material.constants.byteLength);
        device.queue.writeBuffer(coverageData, 0, directory);
        // Resolve must see only routes this execution bin owns.
        const resolveDirectory = new Uint32Array(routeBytes / 4);
        resolveDirectory.set(material.directory);
        device.queue.writeBuffer(materialData, 0, resolveDirectory);
        const outputResources: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: result.attachments } },
          { binding: 1, resource: { buffer: input.source.source.identitySnapshot } },
          { binding: 2, resource: { buffer: materialData } },
          { binding: 3, resource: { buffer: result.attributes } }
        ];
        let segmentIndex = 0;
        for (const lease of input.source.leases) {
          for (const segment of lease.segments) {
            for (let attachmentBank = 0; attachmentBank < result.attachmentBanks.length; attachmentBank++) {
              for (const phase of [0, 1] as const) {
                if (attachmentBank !== 0 && phase === 0) {
                  continue;
                }
                const parameters = result.allocate("immutable source segment parameters", 112, true);
                const words = new Uint32Array(28);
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
                  lease.assetReferenceBegin,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0
                ]);
                words.set(
                  [
                    input.capacity.fragmentCapacity,
                    input.capacity.attachmentCapacity,
                    result.brickCount,
                    segmentIndex
                  ],
                  16
                );
                words.set(
                  [input.source.layout.buildQueueWordOffset, result.brickCount * 512, 0, routeBytes / 4],
                  20
                );
                words.set(
                  [
                    input.source.generation,
                    input.source.materialRevision,
                    phase + attachmentBank * 2,
                    result.brickBegin
                  ],
                  24
                );
                device.queue.writeBuffer(parameters, 0, words);
                result.parameterWords.set(parameters, words);
                const entries: GPUBindGroupEntry[] = [
                  { binding: 0, resource: { buffer: parameters } },
                  { binding: 1, resource: { buffer: input.source.source.sourceSnapshot } },
                  { binding: 2, resource: { buffer: input.source.directory } },
                  { binding: 3, resource: { buffer: input.source.rows } },
                  { binding: 4, resource: { buffer: input.source.references } },
                  { binding: 5, resource: { buffer: input.source.catalog } },
                  { binding: 6, resource: { buffer: result.data } },
                  { binding: 7, resource: { buffer: result.fragments } },
                  { binding: 8, resource: { buffer: segment.metadata } },
                  ...lease.banks.map((buffer, i) => ({ binding: 9 + i, resource: { buffer } }))
                ];
                const groups = new Map<string, readonly GPUBindGroup[]>();
                for (const [name, stage] of stages) {
                  const resources = [
                    entries,
                    outputResources.map((entry) =>
                      entry.binding === 0
                        ? { binding: 0, resource: { buffer: result.attachmentBanks[attachmentBank]! } }
                        : name === "coverage" && entry.binding === 2
                          ? { binding: 2, resource: { buffer: coverageData } }
                          : entry
                    ),
                    feedbackResources,
                    [...material.entries]
                  ];
                  groups.set(
                    name,
                    stage.map((layoutEntries, group) =>
                      device.createBindGroup({
                        layout: layouts.get(name)![group]!,
                        entries: resources[group]!.filter((entry) =>
                          layoutEntries.some((layout) => layout.binding === entry.binding)
                        )
                      })
                    )
                  );
                }
                result.bindings.push({
                  phase,
                  bin: binIndex,
                  attachmentBank,
                  settings: parameters,
                  groups,
                  resources: [
                    entries,
                    outputResources,
                    feedbackResources,
                    [...material.entries]
                  ]
                });
              }
            }
            segmentIndex++;
          }
        }
      }
      if (result.bindings.length === 0) {
        throw new Error("GI voxel store requires at least the empty real source segment");
      }
      return result;
    } catch (error) {
      result.destroy();
      throw error;
    }
  }

  prepareHybridExact(
    window: number,
    queue: GPUBuffer,
    rounds: GPUBuffer,
    states: GPUBuffer,
    allocate: (bytes: number) => GPUBuffer
  ): readonly { pipeline: GPUComputePipeline; groups: readonly GPUBindGroup[] }[] {
    const passes: { pipeline: GPUComputePipeline; groups: GPUBindGroup[] }[] = [];
    for (const binding of this.bindings) {
      if (binding.phase !== 1 || binding.attachmentBank !== 0) {
        continue;
      }
        const settings = allocate(112);
        const words = new Uint32Array(this.parameterWords.get(binding.settings)!);
        words[20] = window;
        this.source.device.queue.writeBuffer(settings, 0, words);
        const resources = [
          [
            ...binding.resources[0]!.filter((entry) => ![0, 2, 3].includes(entry.binding)),
            { binding: 0, resource: { buffer: settings } },
            { binding: 13, resource: { buffer: queue } }
          ],
          [
            ...binding.resources[1]!.filter((entry) => entry.binding === 1 || entry.binding === 2),
            { binding: 4, resource: { buffer: states } },
            { binding: 5, resource: { buffer: rounds, size: 16 } }
          ],
          binding.resources[2]!,
          binding.resources[3]!
        ];
        const pipeline = this.hybridPipelines[binding.bin]!;
        const groups = resources.map((entries, group) =>
          this.source.device.createBindGroup({
            label: `GI V3/M3 exact window ${window} group ${group}`,
            layout: pipeline.getBindGroupLayout(group),
            entries: [...entries]
          })
        );
        passes.push({ pipeline, groups });
    }
    return passes;
  }

  get hybridBindingCount(): number {
    let count = 0;
    for (const binding of this.bindings) {
      if (binding.phase === 1 && binding.attachmentBank === 0) {
        count++;
      }
    }
    return count;
  }

  encode(command: GPUCommandContext): void {
    if (
      this.encoded ||
      !this.valid ||
      !this.source.acceptsGeometryBuilds ||
      command.closed ||
      command.device !== this.source.device
    ) {
      throw new Error("GI geometry candidate requires one live source command");
    }
    this.source.assertMaterials(command);
    this.source.source.assertCurrent(command);
    this.source.observeUse(command);
    this.encoded = true;
    this.producer = command;
    command.clearBuffer(this.data);
    command.copyBufferToBuffer(this.source.control, 16, this.data, 20, 4);
    const dispatch = (name: string, binding: SegmentBinding, count: number) => {
      const pass = command.gpu_encoder.beginComputePass({ label: `GI V3/M2 ${name}` });
      pass.setPipeline(this.pipeline[binding.bin]!.get(name)!);
      binding.groups.get(name)!.forEach((group, i) => pass.setBindGroup(i, group));
      if (name === "resolve") {
        pass.dispatchWorkgroupsIndirect(this.indirect, 0);
      } else {
        pass.dispatchWorkgroups(count);
      }
      pass.end();
    };
    dispatch("clear", this.bindings[0]!, Math.ceil((this.brickCount * 512) / 128));
    for (const binding of this.bindings) {
      if (binding.phase === 0 && binding.bin === 0) {
        dispatch("coverage", binding, this.brickCount);
      }
    }
    dispatch("admit", this.bindings[0]!, 1);
    // A writable storage binding cannot also be the indirect source in the
    // same usage scope. Keep the three GPU-produced words in a separate buffer.
    command.copyBufferToBuffer(this.data, 32, this.indirect, 0, 12);
    for (const binding of this.bindings) {
      if (binding.phase === 1 && binding.bin === 0 && binding.attachmentBank === 0) {
        dispatch("coverage", binding, this.brickCount);
      }
    }
    for (const binding of this.bindings) {
      if (binding.phase === 1) {
        dispatch("resolve", binding, Math.ceil(this.capacity.fragmentCapacity / 128));
      }
    }
    dispatch("publish", this.bindings[0]!, 1);
    const active = command.gpu_encoder.beginComputePass({ label: "GI V3/M2 active ordinary surfaces" });
    active.setPipeline(this.activePipeline);
    active.setBindGroup(0, this.activeGroup);
    active.dispatchWorkgroups(Math.ceil(this.brickCount * 512 / 128));
    active.end();
    this.captureActiveCounts(command);
    this.source.encodeBuildQueue(command);
    this.observeUse(command);
  }

  private captureActiveCounts(command: GPUCommandContext): void {
    const device = this.source.device;
    const staging = device.createBuffer({
      label: "GI V3/M2 active surface counts",
      size: 16,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const handle = this.accounting?.created(
      { kind: "buffer", owner: "GI V3/M2 active counts", category: "readback", bytes: staging.size }, staging,
    );
    const destroy = () => {
      staging.destroy();
      if (handle) this.accounting!.destroyed(handle);
    };
    command.copyBufferToBuffer(this.data, 8, staging, 0, 12);
    command.copyBufferToBuffer(this.activeOrdinary, 0, staging, 12, 4);
    this.activeCounts = new Promise((resolve, reject) => {
      command.observeSubmission({
        submitted: (fence) => {
          void (async () => {
            try {
              await fence;
              await staging.mapAsync(GPUMapMode.READ);
              const words = new Uint32Array(staging.getMappedRange());
              const exact = words[0]!, generation = words[2]!, ordinary = words[3]!;
              if (generation === 0) {
                resolve(Object.freeze({ ordinary: 0, exact: 0 }));
              } else if (generation !== this.source.generation || ordinary > this.brickCount * 512 ||
                  exact > this.capacity.attachmentCapacity) {
                reject(new Error("GI active counts exceed their geometry publication"));
              } else {
                resolve(Object.freeze({ ordinary, exact }));
              }
            } catch (error) {
              reject(error);
            } finally {
              destroy();
            }
          })();
        },
        aborted: (error) => { destroy(); reject(error); },
        failed: (error) => { destroy(); reject(error); },
      });
    });
    void this.activeCounts.catch(() => undefined);
  }

  /** Metadata from a prior geometry submission, never a wait on the caller's frame. */
  submittedActiveCounts(): Promise<Readonly<{ ordinary: number; exact: number }>> {
    if (!this.valid || !this.producer?.wasSubmitted) {
      throw new Error("GI active counts require a previously submitted geometry publication");
    }
    return this.activeCounts;
  }

  /** M2 cell-local exact stage; caller supplies the entered interval and reduces
   * statuses across source segments/bins. M3 owns spatial traversal scheduling. */
  prepareExactQueries(queries: GPUBuffer, results: GPUBuffer, count: number): GiCellQueryBatch {
    if (
      !this.valid ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      queries.size < count * 48 ||
      count * 48 > this.source.device.limits.maxStorageBufferBindingSize ||
      count * 32 > this.source.device.limits.maxStorageBufferBindingSize ||
      Math.ceil(count / 64) > this.source.device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("GI exact query requires complete live cell intervals and output capacity");
    }
    const alignment = this.source.device.limits.minStorageBufferOffsetAlignment;
    const stride = Math.ceil((count * 32) / alignment) * alignment;
    const batches = this.bindings.filter((binding) => binding.phase === 1 && binding.attachmentBank === 0);
    if (results.size < stride * batches.length) {
      throw new RangeError("GI exact results must include every segment/bin slice");
    }
    const offsets: number[] = [];
    const prepared: { pipeline: GPUComputePipeline; groups: GPUBindGroup[] }[] = [];
    for (const binding of batches) {
      const base = binding.bin * 4;
      const resources = [
        [
          ...binding.resources[0]!.filter(
            (entry) => entry.binding !== 3 && entry.binding !== 2 && entry.binding !== 0
          ),
          { binding: 0, resource: { buffer: binding.settings } },
          { binding: 13, resource: { buffer: queries, size: count * 48 } }
        ],
        [
          ...binding.resources[1]!.filter((entry) => entry.binding === 1 || entry.binding === 2),
          { binding: 4, resource: { buffer: results, offset: offsets.length * stride, size: count * 32 } }
        ],
        binding.resources[2]!,
        binding.resources[3]!
      ];
      const groups = resources.map((entries, i) =>
        this.source.device.createBindGroup({ layout: this.exactLayouts[base + i]!, entries: [...entries] })
      );
      prepared.push({ pipeline: this.exactPipelines[binding.bin]!, groups });
      offsets.push(offsets.length * stride);
    }
    return Object.freeze({
      offsets: Object.freeze(offsets),
      encode: (command: GPUCommandContext) => {
        this.assertQueryReady(command);
        this.observeUse(command);
        for (const batch of prepared) {
          const pass = command.gpu_encoder.beginComputePass({ label: "GI V3/M2 exact cell intervals" });
          pass.setPipeline(batch.pipeline);
          batch.groups.forEach((group, i) => pass.setBindGroup(i, group));
          pass.dispatchWorkgroups(Math.ceil(count / 64));
          pass.end();
        }
      }
    });
  }

  prepareOrdinaryQueries(queries: GPUBuffer, results: GPUBuffer, count: number): GiCellQueryBatch {
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      queries.size < count * 48 ||
      results.size < count * 32 ||
      count * 48 > this.source.device.limits.maxStorageBufferBindingSize ||
      count * 32 > this.source.device.limits.maxStorageBufferBindingSize ||
      Math.ceil(count / 64) > this.source.device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("GI ordinary plane query capacity rejected");
    }
    const device = this.source.device;
    const groups = [
      device.createBindGroup({
        layout: this.ordinaryPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.bindings[0]!.settings } },
          { binding: 6, resource: { buffer: this.data } },
          { binding: 13, resource: { buffer: queries, size: count * 48 } }
        ]
      }),
      device.createBindGroup({
        layout: this.ordinaryLayout,
        entries: [
          { binding: 3, resource: { buffer: this.attributes } },
          { binding: 4, resource: { buffer: results, size: count * 32 } }
        ]
      })
    ];
    return Object.freeze({
      offsets: Object.freeze([0]),
      encode: (command: GPUCommandContext) => {
        this.observeUse(command);
        const pass = command.gpu_encoder.beginComputePass({ label: "GI V3/M2 ordinary plane intervals" });
        pass.setPipeline(this.ordinaryPipeline);
        groups.forEach((group, i) => pass.setBindGroup(i, group));
        pass.dispatchWorkgroups(Math.ceil(count / 64));
        pass.end();
      }
    });
  }

  /** Delayed residency metadata only. This copy joins the caller's frame submit;
   * neither its readback nor its result creates current-frame GPU work. */
  captureSourceUsage(command: GPUCommandContext): Promise<Uint32Array | null> {
    this.observeUse(command);
    const count = this.source.layout.clusterCount;
    const staging = this.source.device.createBuffer({
      label: "GI V3/completed exact source pin usage",
      size: Math.max(8, 4 + count * 4),
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    const handle = this.accounting?.created(
      { kind: "buffer", owner: "GI V3/source pin retirement", category: "readback", bytes: staging.size },
      staging
    );
    command.copyBufferToBuffer(this.data, 16, staging, 0, 4);
    if (count > 0) {
      command.copyBufferToBuffer(this.data, (32 + this.brickCount * 512 * 8) * 4, staging, 4, count * 4);
    }
    return new Promise((resolve, reject) => {
      const destroy = () => {
        staging.destroy();
        if (handle !== undefined) {
          this.accounting!.destroyed(handle);
        }
      };
      command.observeSubmission({
        submitted: (fence) => {
          void (async () => {
            try {
              await fence;
              await staging.mapAsync(GPUMapMode.READ);
              const words = new Uint32Array(staging.getMappedRange());
              const result = words[0] === this.source.generation ? words.slice(1, 1 + count) : null;
              if (result === null) {
                this.poisoned = true;
              }
              staging.unmap();
              resolve(result);
            } catch (error) {
              reject(error);
            } finally {
              destroy();
            }
          })();
        },
        aborted: () => {
          destroy();
          resolve(null);
        },
        failed: (error) => {
          destroy();
          reject(error);
        }
      });
    });
  }

  get valid(): boolean {
    return !this.destroyed && !this.poisoned && this.source.valid;
  }

  assertQueryReady(command: GPUCommandContext): void {
    if (!this.encoded || (this.producer !== command && !this.producer?.wasSubmitted)) {
      throw new Error("GI geometry query requires its submitted or same-command producer");
    }
  }

  retainQuery(): () => void {
    if (!this.valid || this.retiring) {
      throw new Error("GI query cannot retain a retired window");
    }
    this.queryRetains++;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.queryRetains--;
      this.collect();
    };
  }

  get hasQueryRetains(): boolean {
    return this.queryRetains !== 0;
  }

  observeUse(command: GPUCommandContext): void {
    if (!this.valid || command.closed || command.device !== this.source.device || this.retiring) {
      throw new Error("GI geometry snapshot unavailable");
    }
    this.source.source.assertCurrent(command);
    this.source.assertMaterials(command);
    this.source.observeUse(command);
    command.onBeforeFinish.addOne(() => {
      this.source.source.assertCurrent(command);
      this.source.assertMaterials(command);
    });
    if (this.commands.has(command)) {
      return;
    }
    this.commands.add(command);
    this.pending.add(command);
    command.observeSubmission({
      submitted: (fence) => {
        this.pending.delete(command);
        this.completion = Promise.all([this.completion, fence]).then(() => undefined);
        void this.completion.catch(() => {
          this.poisoned = true;
        });
        this.collect();
      },
      aborted: () => {
        this.pending.delete(command);
        if (command === this.producer) {
          this.poisoned = true;
        }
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
      for (const handle of this.handles) {
        this.accounting!.setRetired(handle, true);
      }
    }
    this.collect();
    return this.retired;
  }
  private collect(): void {
    if (this.retiring && this.pending.size === 0 && this.queryRetains === 0 && !this.destroyed) {
      void this.completion.then(
        () => this.destroy(),
        () => {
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
    for (const buffer of this.buffers) {
      buffer.destroy();
    }
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
    this.source.release();
    this.finishRetirement();
  }
}
