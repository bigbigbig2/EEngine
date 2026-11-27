import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease } from "../../gpu/VirtualGeometryResidency.js";
import { GI_BUILD_TRIANGLES_WGSL, GI_CACHED_TRIANGLE_BYTES, GI_SCENE_HIT_BYTES, GI_SCENE_INSTANCE_LIMIT,
  GI_SCENE_QUERY_WORKGROUP, GI_SCENE_RAY_BYTES, giSceneRefitWgsl, GI_SCENE_TOP_LEVEL_WGSL,
  giSceneQueryWgsl } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { giSceneIndex } from "./GiSceneIndex.js";
import { GI_WORLD_FIELD_SETTINGS_WGSL } from "../../shaders/gi/gi_world_field.js";
import { GI_PROBE_CLEARANCE_OCTANTS } from "../../shaders/gi/gi_clearance.js";

export interface GiSceneQuerySource {
  readonly sourceSnapshot: GPUBuffer;
  readonly count: number;
  readonly records: GPUBuffer;
  readonly bounds: GPUBuffer;
}

export interface GiSceneQueryDistance {
  readonly index: GPUBuffer;
  readonly pages: GPUBuffer;
  readonly offsets: Parameters<typeof giSceneIndex>[2];
}

/** World box whose geometry the query's leases retain; segments leaving it are Unknown. */
export interface GiSceneQueryDomain {
  readonly low: readonly [number, number, number];
  readonly high: readonly [number, number, number];
}

type QueryPipelines = readonly [GPUComputePipeline, GPUComputePipeline, GPUComputePipeline, GPUComputePipeline];
type CachePipelines = readonly [GPUComputePipeline, GPUComputePipeline, GPUComputePipeline];
/** Index 0: binary mesh trees; index 1: BVH4 mesh trees (validation-side wide-BVH comparison). */
const pipelines = [new WeakMap<GPUDevice, Promise<QueryPipelines>>(), new WeakMap<GPUDevice, Promise<QueryPipelines>>()] as const;
const cachePipelines = [new WeakMap<GPUDevice, Promise<CachePipelines>>(), new WeakMap<GPUDevice, Promise<CachePipelines>>()] as const;

export class GiSceneQuery extends GiGpuOwner {
  private readonly directories: GPUBuffer;
  private readonly nodes: GPUBuffer;
  private readonly assets: GPUBuffer;
  private readonly limits: GPUBuffer;
  private readonly empty: GPUBuffer;
  private readonly top: GPUBuffer;
  private readonly topResources: GPUBindGroup;
  private readonly refitResources: GPUBindGroup;
  private readonly triangleCache: GPUBuffer | null;
  private readonly triangleBuild: readonly { group: GPUBindGroup; rows: number }[];
  private readonly index: ReturnType<typeof giSceneIndex>;
  private readonly domainBuffer: GPUBuffer;
  private buildCommand: GPUCommandContext | null = null;
  private built = false;

  private constructor(
    device: GPUDevice,
    private readonly pipeline: GPUComputePipeline,
    private readonly buildTop: GPUComputePipeline,
    private readonly refit: GPUComputePipeline,
    private readonly certify: GPUComputePipeline,
    private readonly source: GiSceneQuerySource,
    private readonly leases: readonly GeometryQueryGeometryLease[],
    maximumBytes: number,
    private readonly distance?: GiSceneQueryDistance,
    accounting?: ResourceAccounting,
    private readonly cached?: CachePipelines,
    readonly wide = false,
    readonly domain?: GiSceneQueryDomain
  ) {
    super(device, "GI/query candidate", maximumBytes, accounting);
    this.index = giSceneIndex(leases, maximumBytes, distance?.offsets, wide);
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      const maximumBinding = device.limits.maxStorageBufferBindingSize;
      if (Math.max(this.index.directoryBytes, this.index.nodeWords.byteLength, this.index.assetWords.byteLength) > maximumBinding) {
        throw new RangeError("GI scene index exceeds its storage binding limit");
      }
      this.directories = this.allocate("retained directory heap", this.index.directoryBytes, storage);
      this.nodes = this.allocate("leaf index", this.index.nodeWords.byteLength, storage);
      const order = this.allocate("leaf index levels", this.index.order.byteLength, storage);
      const segmentWords = new Uint32Array(1 + this.index.copies.length * 3);
      segmentWords[0] = this.index.copies.length;
      for (const [segment, copy] of this.index.copies.entries()) {
        segmentWords.set([copy.offset / 4, copy.firstPrimitive, copy.productPrimitive], 1 + segment * 3);
      }
      const segments = this.allocate("segment primitive bases", segmentWords.byteLength, storage);
      this.assets = this.allocate("Product asset keys", this.index.assetWords.byteLength, storage);
      this.limits = this.allocate("query limits", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.domainBuffer = this.allocate("leased geometry domain", 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      // Default: no lease domain (validation fixtures retain the full scene).
      device.queue.writeBuffer(this.domainBuffer, 0, domain === undefined ? new Float32Array(8)
        : Float32Array.of(...domain.low, 1, ...domain.high, 0));
      this.empty = this.allocate("no distance pages", 16, GPUBufferUsage.STORAGE);
      const leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, Math.min(GI_SCENE_INSTANCE_LIMIT, source.count))));
      this.top = this.allocate("instance index", leafCount * 64, GPUBufferUsage.STORAGE);
      this.topResources = device.createBindGroup({ layout: buildTop.getBindGroupLayout(0), entries:
        [source.bounds, source.sourceSnapshot, source.records, this.top, this.limits]
          .map((buffer, binding) => ({ binding, resource: { buffer } })) });
      this.refitResources = device.createBindGroup({ layout: refit.getBindGroupLayout(0), entries:
        [this.directories, this.nodes, order, segments].map((buffer, binding) => ({ binding, resource: { buffer } })) });
      const cacheBytes = this.index.primitives * GI_CACHED_TRIANGLE_BYTES;
      if (cached !== undefined && cacheBytes > maximumBinding) {
        throw new RangeError("GI cached triangles exceed their admitted storage binding limit");
      }
      this.triangleCache = cached === undefined ? null : this.allocate("exact leaf positions", cacheBytes, GPUBufferUsage.STORAGE);
      this.triangleBuild = cached === undefined ? [] : this.index.copies.filter((copy) => copy.rows > 0).map((copy) => {
        const uniform = this.allocate("triangle build segment", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(uniform, 0, Uint32Array.of(copy.offset / 4, 0, 0, 0));
        const group = device.createBindGroup({ layout: cached[0].getBindGroupLayout(0), entries:
          [...leases[0]!.banks, this.directories, this.triangleCache!, uniform].map((buffer, binding) => ({ binding, resource: { buffer } })) });
        return { group, rows: copy.rows };
      });
      device.queue.writeBuffer(this.nodes, 0, this.index.nodeWords);
      device.queue.writeBuffer(order, 0, this.index.order);
      device.queue.writeBuffer(segments, 0, segmentWords);
      device.queue.writeBuffer(this.assets, 0, this.index.assetWords);
      device.queue.writeBuffer(this.limits, 0, new Uint32Array([source.count, 256, 768, leafCount]));
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(device: GPUDevice, source: GiSceneQuerySource, leases: readonly GeometryQueryGeometryLease[],
    maximumBytes: number, distance?: GiSceneQueryDistance, accounting?: ResourceAccounting, cacheTriangles = true,
    wide = false, domain?: GiSceneQueryDomain): Promise<GiSceneQuery> {
    const variant = wide ? 1 : 0;
    const banks = leases[0]?.banks;
    if (device.limits.maxStorageBuffersPerShaderStage < 14 || banks?.length !== 4 ||
      leases.some((lease) => !lease.valid || lease.banks.some((bank, index) => bank !== banks[index]))) {
      throw new Error("GI scene query requires four shared retained banks and 14 storage bindings");
    }
    let pending = pipelines[variant].get(device);
    if (pending === undefined) {
      const compile = PipelineCompilationQueue.forDevice(device);
      const run = (descriptor: GPUComputePipelineDescriptor) => compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label);
      pending = Promise.all([run({
        label: "GI scene query",
        layout: "auto",
        compute: { module: device.createShaderModule({ label: "GI scene query", code: giSceneQueryWgsl("", false, wide) }), entryPoint: "gi_scene_trace" },
      }), run({
        label: "GI instance index", layout: "auto",
        compute: { module: device.createShaderModule({ code: GI_SCENE_TOP_LEVEL_WGSL }), entryPoint: "gi_build_top" },
      }), run({
        label: "GI leaf index refit", layout: "auto",
        compute: { module: device.createShaderModule({ code: giSceneRefitWgsl(wide) }), entryPoint: "gi_refit_leaves" },
      }), run({
        label: "GI certify local empty space", layout: "auto", compute: {
          module: device.createShaderModule({ code: giSceneQueryWgsl(GI_WORLD_FIELD_SETTINGS_WGSL, false, wide) }), entryPoint: "gi_certify_probe_space",
        },
      })]);
      pipelines[variant].set(device, pending);
      void pending.catch(() => { pipelines[variant].delete(device); });
    }
    const [trace, top, refit, certify] = await pending;
    let cached = cacheTriangles ? cachePipelines[variant].get(device) : undefined;
    if (cacheTriangles && device.limits.maxStorageBuffersPerShaderStage < 15) {
      throw new RangeError("GI exact triangle cache requires 15 storage bindings");
    }
    if (cacheTriangles && cached === undefined) {
      const compile = PipelineCompilationQueue.forDevice(device);
      const run = (descriptor: GPUComputePipelineDescriptor) => compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label);
      cached = Promise.all([run({
        label: "GI decode exact leaf positions", layout: "auto",
        compute: { module: device.createShaderModule({ code: GI_BUILD_TRIANGLES_WGSL }), entryPoint: "gi_build_triangles" },
      }), run({
        label: "GI cached triangle query", layout: "auto",
        compute: { module: device.createShaderModule({ code: giSceneQueryWgsl("", true, wide) }), entryPoint: "gi_scene_trace" },
      }), run({
        label: "GI certify local empty space (triangles)", layout: "auto", compute: {
          module: device.createShaderModule({ code: giSceneQueryWgsl(GI_WORLD_FIELD_SETTINGS_WGSL, true, wide) }), entryPoint: "gi_certify_probe_space",
        },
      })]);
      cachePipelines[variant].set(device, cached);
      void cached.catch(() => { cachePipelines[variant].delete(device); });
    }
    return new GiSceneQuery(device, trace, top, refit, certify, source, leases, maximumBytes, distance, accounting, await cached, wide, domain);
  }

  /** Instance records, transforms and world bounds this query traces (read-only; the World
   * emitter list is built from them for the same generation). */
  get instanceSource(): GiSceneQuerySource {
    return this.source;
  }

  certifyProbeSpace(command: GPUCommandContext, settings: GPUBuffer, placement: GPUBuffer, output: GPUBuffer, count: number,
    timestampWrites?: GPUComputePassTimestampWrites): void {
    if (!this.built && this.buildCommand !== command) {
      throw new Error("GI clearance certificates require the same retained scene index as transport");
    }
    this.observe(command);
    const certify = this.cached?.[2] ?? this.certify;
    const buffers: readonly (readonly [number, GPUBuffer])[] = [[5, this.nodes], [6, this.assets],
      [7, this.source.sourceSnapshot], [8, this.source.records], [9, this.top], [14, this.limits], [15, settings], [16, output],
      [18, placement], ...(this.triangleCache === null ? [] : [[4, this.directories] as const, [17, this.triangleCache] as const])];
    const group = this.device.createBindGroup({
      layout: certify.getBindGroupLayout(0),
      entries: buffers.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
    });
    const pass = command.gpu_encoder.beginComputePass({ label: "GI certify local empty space", timestampWrites });
    pass.setPipeline(certify);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(count * GI_PROBE_CLEARANCE_OCTANTS / GI_SCENE_QUERY_WORKGROUP));
    pass.end();
  }

  encode(command: GPUCommandContext, rays: GPUBuffer, hits: GPUBuffer, count: number, rayOffset = 0, hitOffset = 0,
    timestampWrites?: GPUComputePassTimestampWrites): void {
    if (count === 0) {
      return;
    }
    const raySize = count * GI_SCENE_RAY_BYTES;
    const hitSize = count * GI_SCENE_HIT_BYTES;
    const groups = Math.ceil(count / GI_SCENE_QUERY_WORKGROUP);
    if (!Number.isSafeInteger(count) || count < 0 || rayOffset + raySize > rays.size || hitOffset + hitSize > hits.size ||
      groups > this.device.limits.maxComputeWorkgroupsPerDimension || this.leases.some((lease) => !lease.valid)) {
      throw new RangeError("GI scene query batch exceeds its active publication or buffer range");
    }
    this.observe(command);
    if (!this.built) {
      if (this.buildCommand !== null && this.buildCommand !== command) {
        throw new Error("GI query directories have an unsubmitted producer");
      }
      if (this.buildCommand === null) {
        this.buildCommand = command;
        for (const copy of this.index.copies) {
          command.copyBufferToBuffer(copy.buffer, 0, this.directories, copy.offset, copy.buffer.size);
        }
        const pass = command.gpu_encoder.beginComputePass({ label: "GI build instance index" });
        pass.setPipeline(this.buildTop);
        pass.setBindGroup(0, this.topResources);
        pass.dispatchWorkgroups(1);
        pass.setPipeline(this.refit);
        pass.setBindGroup(0, this.refitResources);
        pass.dispatchWorkgroups(1);
        pass.end();
        if (this.cached !== undefined) {
          const build = command.gpu_encoder.beginComputePass({ label: "GI decode retained leaf positions" });
          build.setPipeline(this.cached[0]);
          for (const segment of this.triangleBuild) {
            build.setBindGroup(0, segment.group);
            build.dispatchWorkgroups(segment.rows);
          }
          build.end();
        }
        command.observeSubmission({
          submitted: () => { this.buildCommand = null; this.built = true; },
          aborted: () => { this.buildCommand = null; },
          failed: () => { this.buildCommand = null; },
        });
      }
    }
    const buffers = [...this.leases[0]!.banks, this.directories, this.nodes, this.assets,
      this.source.sourceSnapshot, this.source.records, this.top];
    const pipeline = this.cached?.[1] ?? this.pipeline;
    const group = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        ...buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
        { binding: 10, resource: { buffer: rays, offset: rayOffset, size: raySize } },
        { binding: 11, resource: { buffer: hits, offset: hitOffset, size: hitSize } },
        { binding: 12, resource: { buffer: this.distance?.index ?? this.empty } },
        { binding: 13, resource: { buffer: this.distance?.pages ?? this.empty } },
        { binding: 14, resource: { buffer: this.limits } },
        ...(this.triangleCache === null ? [] : [{ binding: 17, resource: { buffer: this.triangleCache } }]),
        { binding: 19, resource: { buffer: this.domainBuffer } },
      ],
    });
    const pass = command.gpu_encoder.beginComputePass({ label: "GI bounded scene query", timestampWrites });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(groups);
    pass.end();
  }
}
