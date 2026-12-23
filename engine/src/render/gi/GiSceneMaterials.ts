import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GpuNativeMaterialScene } from "../../gpu/GpuNativeMaterialScene.js";
import type { NativeMaterialBindings } from "../../gpu/NativeMaterialBindings.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  GI_MATERIAL_QUEUE_WGSL,
  GI_MATERIAL_UNRESOLVED_REASON,
  GI_MATERIAL_UNRESOLVED_TAG,
  GI_SCENE_MATERIAL_BYTES,
  GI_SCENE_MATERIAL_WORKGROUP,
  giSceneMaterialWgsl,
} from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";

type Source = ReturnType<GpuNativeMaterialScene["buildGiMaterialSources"]>[number];
type Lease = ReturnType<GpuNativeMaterialScene["retainGiResources"]>;
type Route = { readonly bindings: NativeMaterialBindings; readonly bindingSet: number; readonly bases: Uint32Array<ArrayBuffer> };
type Pass = { readonly pipeline: GPUComputePipeline; readonly resources: GPUBindGroup; readonly settings: GPUBuffer; readonly bases: GPUBuffer; readonly virtual: boolean };
type QueuePipelines = readonly [
  clearCounters: GPUComputePipeline,
  clearIndirect: GPUComputePipeline,
  classify: GPUComputePipeline,
  finalize: GPUComputePipeline,
  scatter: GPUComputePipeline,
];
const classPipelines = new WeakMap<GPUDevice, Promise<QueuePipelines>>();
const evaluatorPipelines = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();

function routeLayoutSignature(bindings: NativeMaterialBindings): string {
  return bindings.layoutEntries
    .map(
      (entry) =>
        `${entry.binding}:${entry.visibility}:${entry.buffer?.type ?? ""}:${entry.sampler?.type ?? ""}:${entry.texture?.sampleType ?? ""}:${entry.texture?.viewDimension ?? ""}:${entry.storageTexture?.format ?? ""}`
    )
    .join(",");
}

export interface GiUnresolvedMaterialSlot {
  readonly reason: number;
  readonly unsupportedInputs?: readonly string[];
}

export class GiSceneMaterials extends GiGpuOwner {
  private readonly constants: GPUBuffer;
  private readonly directory: GPUBuffer;
  private readonly tickets: GPUBuffer;
  private readonly queue: GPUBuffer;
  private readonly counters: GPUBuffer;
  private readonly indirect: GPUBuffer;
  private readonly settings: readonly [GPUBuffer, GPUBuffer];
  private readonly passes: readonly [readonly Pass[], readonly Pass[]];
  readonly virtual: boolean;
  readonly coverageVirtual: boolean;
  readonly routeCounts: readonly [number, number];
  readonly unresolvedSlots: ReadonlyMap<number, GiUnresolvedMaterialSlot>;
  get hasCoverage(): boolean { return this.passes[1].length !== 0; }
  get hitCapacity(): number { return this.capacity; }
  get indirectBuffer(): GPUBuffer { return this.indirect; }

  private constructor(
    device: GPUDevice,
    readonly lease: Lease,
    private readonly clearCounters: GPUComputePipeline,
    private readonly clearIndirect: GPUComputePipeline,
    private readonly classify: GPUComputePipeline,
    private readonly finalize: GPUComputePipeline,
    private readonly scatter: GPUComputePipeline,
    routes: readonly [readonly Route[], readonly Route[]],
    pipelines: readonly [readonly GPUComputePipeline[], readonly GPUComputePipeline[]],
    constants: Float32Array<ArrayBuffer>,
    directory: Uint32Array<ArrayBuffer>,
    unresolvedSlots: ReadonlyMap<number, GiUnresolvedMaterialSlot>,
    readonly capacity: number,
    maximumBytes: number,
    accounting?: ResourceAccounting
  ) {
    super(device, "GI/native hit", maximumBytes, accounting);
    this.routeCounts = [routes[0].length, routes[1].length];
    this.unresolvedSlots = unresolvedSlots;
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      const maxRoutes = Math.max(1, routes[0].length, routes[1].length);
      this.constants = this.allocate("constants", constants.byteLength, storage);
      this.directory = this.allocate("route directory", directory.byteLength, storage);
      // Card C C6: O(C) counting prefix-sum scatter replaces O(R * C) queue allocation and removes MAX_ROUTES = 128 cap.
      this.tickets = this.allocate("hit route tickets", capacity * 8, GPUBufferUsage.STORAGE);
      this.queue = this.allocate("compacted hit IDs", capacity * 4, GPUBufferUsage.STORAGE);
      this.counters = this.allocate("route counters & offsets", maxRoutes * 8, storage);
      this.indirect = this.allocate("indirect arguments", maxRoutes * 16, GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      this.settings = [0, 1].map((phase) => {
        const settings = this.allocate("classifier settings", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(settings, 0, Uint32Array.of(routes[phase]!.length, capacity, capacity, phase));
        return settings;
      }) as [GPUBuffer, GPUBuffer];
      this.passes = [0, 1].map((phase) => {
        const singleDirect = routes[phase]!.length === 1 ? 1 : 0;
        return routes[phase]!.map((route, index) => {
          const pipeline = pipelines[phase]![index]!;
          const settings = this.allocate("route settings", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
          const bases = this.allocate("material offsets", route.bases.byteLength, storage);
          device.queue.writeBuffer(settings, 0, Uint32Array.of(index, capacity, singleDirect, 0));
          device.queue.writeBuffer(bases, 0, route.bases);
          const resources = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(1), entries: route.bindings.entries,
          });
          return { pipeline, settings, bases, resources, virtual: route.bindings.program.virtualTextures === true };
        });
      }) as [Pass[], Pass[]];
      this.coverageVirtual = routes[1].some((route) => route.bindings.program.virtualTextures === true);
      this.virtual = routes[0].some((route) => route.bindings.program.virtualTextures === true) || this.coverageVirtual;
      device.queue.writeBuffer(this.constants, 0, constants);
      device.queue.writeBuffer(this.directory, 0, directory);
      // Register lease release only after all allocations succeed so failed create() calls
      // never double-release or leave partial residue across retries.
      let leaseReleased = false;
      this.releases.push(() => {
        if (leaseReleased) return;
        leaseReleased = true;
        lease.release();
      });
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(
    device: GPUDevice,
    lease: Lease,
    sources: readonly Source[],
    capacity: number,
    maximumBytes: number,
    accounting?: ResourceAccounting,
    coverageOnly = false
  ): Promise<GiSceneMaterials> {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("GI material capacity must be a positive integer");
    }
    const maxStorageBuffers = device.limits?.maxStorageBuffersPerShaderStage ?? 8;
    // Queue classify binds 5 storage buffers (`hits, directory, tickets, counts, materials`) + 1 uniform (`settings`);
    // route evaluation binds 6 storage buffers in group 0 + 1 optional VT feedback buffer in group 2 + any group 1 storage buffers.
    let requiredStorageBuffers = 6;
    for (const source of sources) {
      const bindingsList = coverageOnly ? [source.coverage] : [source.material, source.coverage];
      for (const bindings of bindingsList) {
        if (bindings === null) continue;
        const group1Storage = bindings.layoutEntries.filter((e) => e.buffer !== undefined && e.buffer.type !== "uniform").length;
        const total = 6 + group1Storage + (bindings.program.virtualTextures ? 1 : 0);
        if (total > requiredStorageBuffers) {
          requiredStorageBuffers = total;
        }
      }
    }
    if (maxStorageBuffers < requiredStorageBuffers) {
      throw new Error(
        `GI/native hit requires maxStorageBuffersPerShaderStage >= ${requiredStorageBuffers} (got ${maxStorageBuffers})`
      );
    }

    const count = lease.publication.materialSlotCount;
    const directory = new Uint32Array(Math.max(1, count) * 2);
    const defaultMissingWord = (GI_MATERIAL_UNRESOLVED_TAG | GI_MATERIAL_UNRESOLVED_REASON.missingSlot) >>> 0;
    directory.fill(defaultMissingWord);
    const unresolvedSlots = new Map<number, GiUnresolvedMaterialSlot>();
    const routes: [Route[], Route[]] = [[], []];
    const values: Float32Array<ArrayBuffer>[] = [];
    let words = 0;

    for (const source of sources) {
      if (source.slot >= count) {
        throw new RangeError("GI material has no Native directory slot");
      }
      if (!(source.emissionBound >= 0) || !Number.isFinite(source.emissionBound)) {
        throw new RangeError("GI material emission bound must be finite and non-negative");
      }
      if (source.unresolvedReason !== undefined) {
        const reasonWord = (GI_MATERIAL_UNRESOLVED_TAG | (source.unresolvedReason & 0x7fffffff)) >>> 0;
        directory[source.slot * 2] = reasonWord;
        directory[source.slot * 2 + 1] = reasonWord;
        unresolvedSlots.set(source.slot, {
          reason: source.unresolvedReason,
          ...(source.unsupportedInputs !== undefined ? { unsupportedInputs: source.unsupportedInputs } : {}),
        });
        continue;
      }
      for (const phase of (coverageOnly ? ([1] as const) : ([0, 1] as const))) {
        const bindings = phase === 0 ? source.material : source.coverage;
        const constants = phase === 0 ? source.materialConstants : source.coverageConstants;
        if (bindings === null || constants === null) {
          const reason =
            phase === 1
              ? GI_MATERIAL_UNRESOLVED_REASON.missingCoverage
              : GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput;
          directory[source.slot * 2 + phase] = (GI_MATERIAL_UNRESOLVED_TAG | reason) >>> 0;
          if (phase === 0) {
            unresolvedSlots.set(source.slot, { reason });
          }
          continue;
        }
        let routeIndex = routes[phase].findIndex(
          (candidate) =>
            candidate.bindingSet === source.bindingSet &&
            candidate.bindings.program.key === bindings.program.key &&
            candidate.bindings.entries.length === bindings.entries.length &&
            candidate.bindings.entries.every((entry, index) => entry.resource === bindings.entries[index]!.resource)
        );
        if (routeIndex < 0) {
          const bases = new Uint32Array(Math.max(1, count));
          bases.fill(defaultMissingWord);
          const route: Route = { bindings, bindingSet: source.bindingSet, bases };
          routeIndex = routes[phase].length;
          routes[phase].push(route);
        }
        const route = routes[phase][routeIndex]!;
        directory[source.slot * 2 + phase] = routeIndex + 1;
        route.bases[source.slot] = words;
        values.push(constants);
        words += constants.length;
      }
    }

    // The direct evaluator reads the same per-phase unresolved reasons as the classifier.
    for (const phase of [0, 1] as const) {
      if (routes[phase].length !== 1) continue;
      const singleBases = routes[phase][0]!.bases;
      for (let slot = 0; slot < count; slot++) {
        const dirWord = directory[slot * 2 + phase]!;
        if ((dirWord & GI_MATERIAL_UNRESOLVED_TAG) !== 0) {
          singleBases[slot] = dirWord;
        }
      }
    }

    // Pre-flight total GPU byte check against `maximumBytes` BEFORE compiling or allocating buffers so
    // an oversized generation fails atomically with 0 leaked buffers or stale cache mutation.
    const maxRoutes = Math.max(1, routes[0].length, routes[1].length);
    const totalRoutePasses = routes[0].length + routes[1].length;
    const baseSlotBytes = Math.max(1, count) * 4;
    const estimatedBytes =
      Math.max(1, words) * 4 +
      directory.byteLength +
      capacity * 8 +
      capacity * 4 +
      maxRoutes * 8 +
      maxRoutes * 16 +
      32 +
      totalRoutePasses * (16 + baseSlotBytes);
    if (estimatedBytes > maximumBytes) {
      throw new RangeError(`GI/native hit exceeds its byte budget (${estimatedBytes} > ${maximumBytes})`);
    }

    let classifier = classPipelines.get(device);
    if (classifier === undefined) {
      const compile = PipelineCompilationQueue.forDevice(device);
      const module = device.createShaderModule({ code: GI_MATERIAL_QUEUE_WGSL });
      classifier = Promise.all([
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material clear counters", layout: "auto", compute: { module, entryPoint: "gi_clear_material_counters" } }),
          { label: "GI material clear counters", caller: "GiSceneMaterials" }
        ),
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material clear indirect", layout: "auto", compute: { module, entryPoint: "gi_clear_material_indirect" } }),
          { label: "GI material clear indirect", caller: "GiSceneMaterials" }
        ),
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material classify", layout: "auto", compute: { module, entryPoint: "gi_classify_material" } }),
          { label: "GI material classify", caller: "GiSceneMaterials" }
        ),
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material finalize", layout: "auto", compute: { module, entryPoint: "gi_finalize_material" } }),
          { label: "GI material finalize", caller: "GiSceneMaterials" }
        ),
        compile.run(
          () => device.createComputePipelineAsync({ label: "GI material scatter", layout: "auto", compute: { module, entryPoint: "gi_scatter_material" } }),
          { label: "GI material scatter", caller: "GiSceneMaterials" }
        ),
      ]);
      classPipelines.set(device, classifier);
      void classifier.catch(() => { classPipelines.delete(device); });
    }

    const constants = new Float32Array(Math.max(1, words));
    let offset = 0;
    for (const value of values) {
      constants.set(value, offset);
      offset += value.length;
    }
    let cached = evaluatorPipelines.get(device);
    if (cached === undefined) {
      cached = new Map();
      evaluatorPipelines.set(device, cached);
    }
    const pending = [0, 1].map((phase) => Promise.all(routes[phase]!.map(({ bindings }) => {
      const key = `${phase}/${bindings.program.virtualTextures ? "vt" : "std"}/${bindings.program.key}/${routeLayoutSignature(bindings)}`;
      let pipeline = cached!.get(key);
      if (pipeline === undefined) {
        pipeline = PipelineCompilationQueue.forDevice(device).run(() => {
          const visibility = GPUShaderStage.COMPUTE;
          const groups = [device.createBindGroupLayout({ entries: Array.from({ length: 7 }, (_, binding) => ({
            binding, visibility, buffer: { type: binding === 6 ? "uniform" : binding === 5 ? "storage" : "read-only-storage" },
          })) }), device.createBindGroupLayout({ entries: bindings.layoutEntries })];
          if (bindings.program.virtualTextures) {
            groups.push(device.createBindGroupLayout({ entries: [{ binding: 1, visibility, buffer: { type: "storage" } }] }));
          }
          return device.createComputePipelineAsync({
            label: "GI native hit route", layout: device.createPipelineLayout({ bindGroupLayouts: groups }), compute: {
              module: device.createShaderModule({ code: giSceneMaterialWgsl(bindings.program, phase === 1) }), entryPoint: "gi_evaluate_material",
            },
          });
        }, { label: "GI native hit route", caller: "GiSceneMaterials" });
        cached!.set(key, pipeline);
        void pipeline.catch(() => { cached!.delete(key); });
      }
      return pipeline;
    })));
    const [[clearCounters, clearIndirect, classify, finalize, scatter], shading, coverage] = await Promise.all([classifier, pending[0]!, pending[1]!]);
    return new GiSceneMaterials(
      device,
      lease,
      clearCounters,
      clearIndirect,
      classify,
      finalize,
      scatter,
      routes,
      [shading, coverage],
      constants,
      directory,
      unresolvedSlots,
      capacity,
      maximumBytes,
      accounting
    );
  }

  private readonly sharedPassGroupCache = new Map<
    string,
    {
      readonly hits: GPUBuffer;
      readonly output: GPUBuffer;
      readonly feedback: GPUBuffer | undefined;
      readonly clearGroup: GPUBindGroup;
      readonly clearIndirectGroup: GPUBindGroup;
      readonly classifyGroup: GPUBindGroup;
      readonly finalizeGroup: GPUBindGroup;
      readonly scatterGroup: GPUBindGroup;
      readonly routeGroups: readonly GPUBindGroup[];
      readonly routeVtGroups: readonly (GPUBindGroup | null)[];
    }
  >();

  /** Clear route dispatch arguments and counters before the first GPU-gated material wave. */
  resetGatedDispatchArgs(command: GPUCommandContext): void {
    this.observe(command);
    if (this.passes[0].length <= 1 && this.passes[1].length <= 1) {
      return;
    }
    command.clearBuffer(this.indirect);
    command.clearBuffer(this.counters);
  }

  encode(command: GPUCommandContext, hits: GPUBuffer, output: GPUBuffer, coverage: boolean, feedback?: GPUBuffer,
    count = hits.size / GI_SCENE_HIT_BYTES, timestampWrites?: GPUComputePassTimestampWrites,
    indirectDispatch?: GPUBuffer, indirectOffset = 0, scopeId = 324, labelPrefix = "GI",
    sharedPass?: GPUComputePassEncoder, hitOffsetBytes = 0, outOffsetBytes = 0,
    sharedNonEmptyIndirect?: GPUBuffer, sharedNonEmptyOffset = 0): void {
    this.observe(command);
    const phase = Number(coverage) as 0 | 1;
    if (count === 0) {
      return;
    }
    if (!Number.isSafeInteger(count) || count < 0 || count > this.capacity ||
      hitOffsetBytes + count * GI_SCENE_HIT_BYTES > hits.size ||
      outOffsetBytes + count * GI_SCENE_MATERIAL_BYTES > output.size) {
      throw new RangeError("GI material batch exceeds its query and route capacity");
    }
    const hitRange = { buffer: hits, offset: hitOffsetBytes, size: count * GI_SCENE_HIT_BYTES };
    const outRange = { buffer: output, offset: outOffsetBytes, size: count * GI_SCENE_MATERIAL_BYTES };
    let cached = undefined;
    if (sharedPass !== undefined) {
      const key = `${phase}:${count}:${hitOffsetBytes}:${outOffsetBytes}`;
      const existing = this.sharedPassGroupCache.get(key);
      if (existing && existing.hits === hits && existing.output === output && existing.feedback === feedback) {
        cached = existing;
      } else {
        const clearGroup = this.device.createBindGroup({
          layout: this.clearCounters.getBindGroupLayout(0),
          entries: [{ binding: 3, resource: { buffer: this.counters } }]
        });
        const clearIndirectGroup = this.device.createBindGroup({
          layout: this.clearIndirect.getBindGroupLayout(0),
          entries: [
            { binding: 3, resource: { buffer: this.counters } },
            { binding: 5, resource: { buffer: this.indirect } }
          ]
        });
        const classifyGroup = this.device.createBindGroup({
          layout: this.classify.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: hitRange },
            { binding: 1, resource: { buffer: this.directory } },
            { binding: 2, resource: { buffer: this.tickets } },
            { binding: 3, resource: { buffer: this.counters } },
            { binding: 4, resource: { buffer: this.settings[phase] } },
            { binding: 7, resource: outRange }
          ]
        });
        const finalizeGroup = this.device.createBindGroup({
          layout: this.finalize.getBindGroupLayout(0),
          entries: [
            { binding: 3, resource: { buffer: this.counters } },
            { binding: 4, resource: { buffer: this.settings[phase] } },
            { binding: 5, resource: { buffer: this.indirect } }
          ]
        });
        const scatterGroup = this.device.createBindGroup({
          layout: this.scatter.getBindGroupLayout(0),
          entries: [
            { binding: 2, resource: { buffer: this.tickets } },
            { binding: 3, resource: { buffer: this.counters } },
            { binding: 4, resource: { buffer: this.settings[phase] } },
            { binding: 6, resource: { buffer: this.queue } }
          ]
        });
        const routeGroups = this.passes[phase].map((route) =>
          this.device.createBindGroup({
            layout: route.pipeline.getBindGroupLayout(0),
            entries: [hitRange, { buffer: this.queue }, { buffer: this.counters }, { buffer: route.bases }, { buffer: this.constants }, outRange, { buffer: route.settings }]
              .map((resource, binding) => ({ binding, resource }))
          })
        );
        const routeVtGroups = this.passes[phase].map((route) => {
          if (!route.virtual) return null;
          if (feedback === undefined) {
            throw new Error("GI VT material evaluation requires its query feedback buffer");
          }
          return this.device.createBindGroup({
            layout: route.pipeline.getBindGroupLayout(2),
            entries: [{ binding: 1, resource: { buffer: feedback } }]
          });
        });
        cached = { hits, output, feedback, clearGroup, clearIndirectGroup, classifyGroup, finalizeGroup, scatterGroup, routeGroups, routeVtGroups };
        if (this.sharedPassGroupCache.size >= 16) this.sharedPassGroupCache.clear();
        this.sharedPassGroupCache.set(key, cached);
      }
    }
    // A single material route can consume its original masked or shading hits in place.
    if (this.passes[phase].length === 1) {
      const route = this.passes[phase][0]!;
      const directPass =
        sharedPass !== undefined
          ? sharedPass
          : timestampWrites === undefined
            ? command.beginComputePass({ label: `${labelPrefix} native hit evaluation` }, scopeId)
            : command.gpu_encoder.beginComputePass({ label: `${labelPrefix} native hit evaluation`, timestampWrites });
      directPass.setPipeline(route.pipeline);
      directPass.setBindGroup(
        0,
        cached
          ? cached.routeGroups[0]!
          : this.device.createBindGroup({
              layout: route.pipeline.getBindGroupLayout(0),
              entries: [
                hitRange,
                { buffer: this.queue },
                { buffer: this.counters },
                { buffer: route.bases },
                { buffer: this.constants },
                outRange,
                { buffer: route.settings }
              ].map((resource, binding) => ({ binding, resource }))
            })
      );
      directPass.setBindGroup(1, route.resources);
      if (route.virtual) {
        if (feedback === undefined) {
          throw new Error("GI VT material evaluation requires its query feedback buffer");
        }
        directPass.setBindGroup(
          2,
          cached
            ? cached.routeVtGroups[0]!
            : this.device.createBindGroup({
                layout: route.pipeline.getBindGroupLayout(2),
                entries: [{ binding: 1, resource: { buffer: feedback } }]
              })
        );
      }
      if (indirectDispatch !== undefined) {
        directPass.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
      } else {
        directPass.dispatchWorkgroups(Math.ceil(count / GI_SCENE_MATERIAL_WORKGROUP));
      }
      if (sharedPass === undefined) directPass.end();
      return;
    }

    const classifyGroup = cached
      ? cached.classifyGroup
      : this.device.createBindGroup({
          layout: this.classify.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: hitRange },
            { binding: 1, resource: { buffer: this.directory } },
            { binding: 2, resource: { buffer: this.tickets } },
            { binding: 3, resource: { buffer: this.counters } },
            { binding: 4, resource: { buffer: this.settings[phase] } },
            { binding: 7, resource: outRange }
          ]
        });
    let classify: GPUComputePassEncoder;
    if (sharedPass !== undefined) {
      classify = sharedPass;
      if (sharedNonEmptyIndirect === undefined || this.passes[phase].length === 0) {
        classify.setPipeline(this.clearCounters);
        classify.setBindGroup(0, cached!.clearGroup);
        if (sharedNonEmptyIndirect !== undefined) {
          classify.dispatchWorkgroupsIndirect(sharedNonEmptyIndirect, sharedNonEmptyOffset);
        } else {
          classify.dispatchWorkgroups(1);
        }
      }
    } else {
      command.clearBuffer(this.counters);
      classify =
        timestampWrites === undefined
          ? command.beginComputePass({ label: `${labelPrefix} classify hit routes` }, scopeId)
          : this.passes[phase].length === 0
            ? command.gpu_encoder.beginComputePass({ label: `${labelPrefix} classify hit routes`, timestampWrites })
            : command.gpu_encoder.beginComputePass({ label: `${labelPrefix} classify hit routes` });
    }
    classify.setPipeline(this.classify);
    classify.setBindGroup(0, classifyGroup);
    if (indirectDispatch !== undefined) {
      classify.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      classify.dispatchWorkgroups(Math.ceil(count / GI_SCENE_MATERIAL_WORKGROUP));
    }
    if (this.passes[phase].length === 0) {
      if (sharedPass === undefined) classify.end();
      return;
    }
    classify.setPipeline(this.finalize);
    classify.setBindGroup(0, cached ? cached.finalizeGroup : this.device.createBindGroup({ layout: this.finalize.getBindGroupLayout(0), entries: [
      { binding: 3, resource: { buffer: this.counters } },
      { binding: 4, resource: { buffer: this.settings[phase] } },
      { binding: 5, resource: { buffer: this.indirect } },
    ] }));
    if (sharedPass !== undefined && sharedNonEmptyIndirect !== undefined) {
      classify.dispatchWorkgroupsIndirect(sharedNonEmptyIndirect, sharedNonEmptyOffset);
    } else {
      classify.dispatchWorkgroups(1);
    }
    classify.setPipeline(this.scatter);
    classify.setBindGroup(0, cached ? cached.scatterGroup : this.device.createBindGroup({ layout: this.scatter.getBindGroupLayout(0), entries: [
      { binding: 2, resource: { buffer: this.tickets } },
      { binding: 3, resource: { buffer: this.counters } },
      { binding: 4, resource: { buffer: this.settings[phase] } },
      { binding: 6, resource: { buffer: this.queue } },
    ] }));
    if (indirectDispatch !== undefined) {
      classify.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      classify.dispatchWorkgroups(Math.ceil(count / GI_SCENE_MATERIAL_WORKGROUP));
    }
    if (sharedPass === undefined) classify.end();

    const evaluate = sharedPass !== undefined
      ? sharedPass
      : timestampWrites === undefined
        ? command.beginComputePass({ label: `${labelPrefix} native hit evaluation` }, scopeId)
        : command.gpu_encoder.beginComputePass({ label: `${labelPrefix} native hit evaluation`, timestampWrites });
    for (const [index, route] of this.passes[phase].entries()) {
      evaluate.setPipeline(route.pipeline);
      evaluate.setBindGroup(0, cached ? cached.routeGroups[index]! : this.device.createBindGroup({ layout: route.pipeline.getBindGroupLayout(0), entries:
        [hitRange, { buffer: this.queue }, { buffer: this.counters }, { buffer: route.bases }, { buffer: this.constants },
          outRange, { buffer: route.settings }]
          .map((resource, binding) => ({ binding, resource })) }));
      evaluate.setBindGroup(1, route.resources);
      if (route.virtual) {
        if (feedback === undefined) {
          throw new Error("GI VT material evaluation requires its query feedback buffer");
        }
        evaluate.setBindGroup(2, cached ? cached.routeVtGroups[index]! : this.device.createBindGroup({ layout: route.pipeline.getBindGroupLayout(2),
          entries: [{ binding: 1, resource: { buffer: feedback } }] }));
      }
      evaluate.dispatchWorkgroupsIndirect(this.indirect, index * 16);
    }
    if (sharedPass !== undefined && sharedNonEmptyIndirect !== undefined) {
      evaluate.setPipeline(this.clearIndirect);
      evaluate.setBindGroup(0, cached!.clearIndirectGroup);
      evaluate.dispatchWorkgroupsIndirect(sharedNonEmptyIndirect, sharedNonEmptyOffset);
    }
    if (sharedPass === undefined) evaluate.end();
  }
}
