import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease } from "../../gpu/VirtualGeometryResidency.js";
import { giBuildTrianglesWgsl, GI_CACHED_TRIANGLE_BYTES, GI_LBVH_MORTON_WGSL, GI_LBVH_RADIX_HISTOGRAM_WGSL,
  GI_LBVH_RADIX_PREFIX_WGSL, GI_LBVH_RADIX_SCATTER_WGSL, GI_LBVH_REFIT_LEVEL_WGSL, GI_LBVH_WRITE_LEAVES_WGSL,
  GI_SCENE_FAST_TOP_LIMIT, GI_SCENE_HIT_BYTES, GI_SCENE_INSTANCE_LIMIT,
  GI_SCENE_QUERY_UNCACHED_WORKGROUP, GI_SCENE_QUERY_WORKGROUP, GI_SCENE_RAY_BYTES, giSceneRefitWgsl,
  GI_SCENE_TOP_LEVEL_WGSL, giSceneQueryWgsl } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { giSceneIndex } from "./GiSceneIndex.js";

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

interface LbvhPipelines {
  readonly morton: GPUComputePipeline;
  readonly histogram: GPUComputePipeline;
  readonly prefix: GPUComputePipeline;
  readonly scatter: GPUComputePipeline;
  readonly writeLeaves: GPUComputePipeline;
  readonly refitLevel: GPUComputePipeline;
}
type BaseQueryPipelines = readonly [GPUComputePipeline, GPUComputePipeline, LbvhPipelines];
type CachePipelines = readonly [GPUComputePipeline, GPUComputePipeline];
/** Index 0: binary mesh trees; index 1: BVH4 mesh trees (validation-side wide-BVH comparison). */
const basePipelines = [new WeakMap<GPUDevice, Promise<BaseQueryPipelines>>(), new WeakMap<GPUDevice, Promise<BaseQueryPipelines>>()] as const;
const uncachedTracePipelines = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();
const cachePipelines = new WeakMap<GPUDevice, Map<string, Promise<CachePipelines>>>();

function compileBasePipelines(
  device: GPUDevice,
  wide: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<BaseQueryPipelines> {
  const variant = wide ? 1 : 0;
  let pending = basePipelines[variant].get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (descriptor: GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label, priority);
    pending = Promise.all([
      run({
        label: "GI instance index", layout: "auto",
        compute: { module: device.createShaderModule({ code: GI_SCENE_TOP_LEVEL_WGSL }), entryPoint: "gi_build_top" },
      }),
      run({
        label: "GI leaf index refit", layout: "auto",
        compute: { module: device.createShaderModule({ code: giSceneRefitWgsl(wide) }), entryPoint: "gi_refit_leaves" },
      }),
      Promise.all([
        run({ label: "GI LBVH morton", layout: "auto", compute: { module: device.createShaderModule({ code: GI_LBVH_MORTON_WGSL }), entryPoint: "gi_lbvh_morton" } }),
        run({ label: "GI LBVH hist", layout: "auto", compute: { module: device.createShaderModule({ code: GI_LBVH_RADIX_HISTOGRAM_WGSL }), entryPoint: "gi_lbvh_radix_histogram" } }),
        run({ label: "GI LBVH prefix", layout: "auto", compute: { module: device.createShaderModule({ code: GI_LBVH_RADIX_PREFIX_WGSL }), entryPoint: "gi_lbvh_radix_prefix" } }),
        run({ label: "GI LBVH scatter", layout: "auto", compute: { module: device.createShaderModule({ code: GI_LBVH_RADIX_SCATTER_WGSL }), entryPoint: "gi_lbvh_radix_scatter" } }),
        run({ label: "GI LBVH leaves", layout: "auto", compute: { module: device.createShaderModule({ code: GI_LBVH_WRITE_LEAVES_WGSL }), entryPoint: "gi_lbvh_write_leaves" } }),
        run({ label: "GI LBVH refit", layout: "auto", compute: { module: device.createShaderModule({ code: GI_LBVH_REFIT_LEVEL_WGSL }), entryPoint: "gi_lbvh_refit_level" } }),
      ]).then(([morton, histogram, prefix, scatter, writeLeaves, refitLevel]): LbvhPipelines => ({
        morton, histogram, prefix, scatter, writeLeaves, refitLevel
      })),
    ]);
    basePipelines[variant].set(device, pending);
    void pending.catch(() => { basePipelines[variant].delete(device); });
  }
  return pending;
}

function compileUncachedTracePipeline(
  device: GPUDevice,
  wide: boolean,
  bankCount = 4,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  const key = `${Number(wide)}/${bankCount}`;
  let map = uncachedTracePipelines.get(device);
  if (!map) {
    map = new Map();
    uncachedTracePipelines.set(device, map);
  }
  let pending = map.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    pending = compile.run(
      () => device.createComputePipelineAsync({
        label: `GI scene query (${bankCount}b)`,
        layout: "auto",
        compute: { module: device.createShaderModule({ label: "GI scene query", code: giSceneQueryWgsl(false, wide, bankCount) }), entryPoint: "gi_scene_trace" },
      }),
      "GI scene query",
      priority
    );
    map.set(key, pending);
    void pending.catch(() => { map!.delete(key); });
  }
  return pending;
}

function compileCachePipelines(
  device: GPUDevice,
  wide: boolean,
  bankCount = 4,
  priority = PipelineCompilationPriority.Normal
): Promise<CachePipelines> {
  const key = `${Number(wide)}/${bankCount}`;
  let map = cachePipelines.get(device);
  if (!map) {
    map = new Map();
    cachePipelines.set(device, map);
  }
  let pending = map.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (descriptor: GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label, priority);
    pending = Promise.all([
      run({
        label: `GI decode exact leaf positions (${bankCount}b)`, layout: "auto",
        compute: { module: device.createShaderModule({ code: giBuildTrianglesWgsl(bankCount) }), entryPoint: "gi_build_triangles" },
      }),
      run({
        label: `GI cached triangle query (${bankCount}b)`, layout: "auto",
        compute: { module: device.createShaderModule({ code: giSceneQueryWgsl(true, wide, bankCount) }), entryPoint: "gi_scene_trace" },
      }),
    ]);
    map.set(key, pending);
    void pending.catch(() => { map!.delete(key); });
  }
  return pending;
}

function alignedAllocBytes(bytes: number): number {
  return Math.max(16, Math.ceil(bytes / 4) * 4);
}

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
  private readonly leafCount: number;
  private readonly lbvhScratch: {
    readonly keysA: GPUBuffer;
    readonly valsA: GPUBuffer;
    readonly keysB: GPUBuffer;
    readonly valsB: GPUBuffer;
    readonly blockHist: GPUBuffer;
    readonly passUniforms: readonly GPUBuffer[];
    readonly levelUniforms: readonly { readonly first: number; readonly uniform: GPUBuffer }[];
  } | null;
  private buildCommand: GPUCommandContext | null = null;
  private built = false;
  private topDirty = true;

  private constructor(
    device: GPUDevice,
    private readonly pipeline: GPUComputePipeline | undefined,
    private readonly buildTop: GPUComputePipeline,
    private readonly refit: GPUComputePipeline,
    private readonly lbvh: LbvhPipelines,
    private readonly source: GiSceneQuerySource,
    private readonly leases: readonly GeometryQueryGeometryLease[],
    maximumBytes: number,
    private readonly distance?: GiSceneQueryDistance,
    accounting?: ResourceAccounting,
    private readonly cached?: CachePipelines,
    readonly wide = false,
    readonly domain?: GiSceneQueryDomain,
    precomputedIndex?: ReturnType<typeof giSceneIndex>
  ) {
    super(device, "GI/query candidate", maximumBytes, accounting);
    this.index = precomputedIndex ?? giSceneIndex(leases, maximumBytes, distance?.offsets, wide);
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
      this.leafCount = leafCount;
      this.top = this.allocate("instance index", leafCount * 64, GPUBufferUsage.STORAGE);
      if (leafCount > GI_SCENE_FAST_TOP_LIMIT) {
        const groupCount = Math.ceil(leafCount / 256);
        const keysA = this.allocate("LBVH keys A", leafCount * 4, GPUBufferUsage.STORAGE);
        const valsA = this.allocate("LBVH vals A", leafCount * 4, GPUBufferUsage.STORAGE);
        const keysB = this.allocate("LBVH keys B", leafCount * 4, GPUBufferUsage.STORAGE);
        const valsB = this.allocate("LBVH vals B", leafCount * 4, GPUBufferUsage.STORAGE);
        const blockHist = this.allocate("LBVH radix hist", 256 * groupCount * 4, GPUBufferUsage.STORAGE);
        const passUniforms: GPUBuffer[] = [];
        for (let p = 0; p < 4; p++) {
          const u = this.allocate(`LBVH pass ${p}`, 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
          device.queue.writeBuffer(u, 0, new Uint32Array([leafCount, groupCount, p * 8, 0]));
          passUniforms.push(u);
        }
        const levelUniforms: { readonly first: number; readonly uniform: GPUBuffer }[] = [];
        for (let first = leafCount >> 1; first > 0; first >>= 1) {
          const u = this.allocate(`LBVH refit ${first}`, 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
          device.queue.writeBuffer(u, 0, new Uint32Array([leafCount, groupCount, 0, first]));
          levelUniforms.push({ first, uniform: u });
        }
        this.lbvhScratch = { keysA, valsA, keysB, valsB, blockHist, passUniforms, levelUniforms };
      } else {
        this.lbvhScratch = null;
      }
      this.topResources = device.createBindGroup({ layout: buildTop.getBindGroupLayout(0), entries:
        [source.bounds, source.sourceSnapshot, source.records, this.top, this.limits]
          .map((buffer, binding) => ({ binding, resource: { buffer } })) });
      this.refitResources = device.createBindGroup({ layout: refit.getBindGroupLayout(0), entries:
        [this.directories, this.nodes, order, segments].map((buffer, binding) => ({ binding, resource: { buffer } })) });
      const cacheBytes = this.index.primitives * GI_CACHED_TRIANGLE_BYTES;
      const activeCopies = this.index.copies.filter((copy) => copy.rows > 0);
      const buildUniformBytes = activeCopies.length * 16;
      // Optional decoded triangle cache: keep it when it fits inside the admitted owner budget
      // and storage binding limit; otherwise fall back cleanly to the direct bank-decode query
      // pipeline so large scenes (e.g. Bistro) stay within the fixed GI/query byte budget.
      const canCache =
        cached !== undefined &&
        cacheBytes <= maximumBinding &&
        this.byteLength + alignedAllocBytes(cacheBytes) + buildUniformBytes <= maximumBytes;
      this.triangleCache = canCache ? this.allocate("exact leaf positions", cacheBytes, GPUBufferUsage.STORAGE) : null;
      this.triangleBuild = !canCache ? [] : activeCopies.map((copy) => {
        const uniform = this.allocate("triangle build segment", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(uniform, 0, Uint32Array.of(copy.offset / 4, 0, 0, 0));
        const bankEntries: GPUBindGroupEntry[] = leases[0]!.banks.map((buffer, binding) => ({ binding, resource: { buffer } }));
        const group = device.createBindGroup({
          layout: cached[0].getBindGroupLayout(0),
          entries: [
            ...bankEntries,
            { binding: 4, resource: { buffer: this.directories } },
            { binding: 5, resource: { buffer: this.triangleCache! } },
            { binding: 6, resource: { buffer: uniform } }
          ]
        });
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

  static prewarm(
    device: GPUDevice,
    cacheTriangles = true,
    wide = false,
    priority = PipelineCompilationPriority.Background,
    bankCount = 1
  ): Promise<void> {
    const minStorage = 10 + bankCount;
    if (device.limits.maxStorageBuffersPerShaderStage < minStorage) {
      return Promise.resolve();
    }
    const useCache = cacheTriangles && device.limits.maxStorageBuffersPerShaderStage >= minStorage + 1;
    return Promise.all([
      compileBasePipelines(device, wide, priority),
      useCache
        ? compileCachePipelines(device, wide, bankCount, priority)
        : compileUncachedTracePipeline(device, wide, bankCount, priority),
    ]).then(() => undefined);
  }

  static async create(device: GPUDevice, source: GiSceneQuerySource, leases: readonly GeometryQueryGeometryLease[],
    maximumBytes: number, distance?: GiSceneQueryDistance, accounting?: ResourceAccounting, cacheTriangles = true,
    wide = false, domain?: GiSceneQueryDomain): Promise<GiSceneQuery> {
    const banks = leases[0]?.banks;
    const bankCount = banks?.length ?? 0;
    const minStorage = 10 + bankCount;
    if (bankCount < 1 || bankCount > 4 || device.limits.maxStorageBuffersPerShaderStage < minStorage ||
      leases.some((lease) => !lease.valid || lease.banks.length !== bankCount || lease.banks.some((bank, index) => bank !== banks![index]))) {
      throw new Error("GI scene query requires shared retained geometry banks and sufficient storage bindings");
    }
    if (cacheTriangles && device.limits.maxStorageBuffersPerShaderStage < minStorage + 1) {
      throw new RangeError("GI exact triangle cache requires one additional storage binding");
    }
    const index = giSceneIndex(leases, maximumBytes, distance?.offsets, wide);
    const leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, Math.min(GI_SCENE_INSTANCE_LIMIT, source.count))));
    let baseBytes =
      alignedAllocBytes(index.directoryBytes) +
      alignedAllocBytes(index.nodeWords.byteLength) +
      alignedAllocBytes(index.order.byteLength) +
      alignedAllocBytes((1 + index.copies.length * 3) * 4) +
      alignedAllocBytes(index.assetWords.byteLength) +
      16 + // limits
      32 + // domainBuffer
      16 + // empty
      alignedAllocBytes(leafCount * 64); // top
    if (leafCount > GI_SCENE_FAST_TOP_LIMIT) {
      const groupCount = Math.ceil(leafCount / 256);
      baseBytes += 4 * alignedAllocBytes(leafCount * 4) + alignedAllocBytes(256 * groupCount * 4) + 4 * 16;
      for (let first = leafCount >> 1; first > 0; first >>= 1) baseBytes += 16;
    }
    const cacheBytes = index.primitives * GI_CACHED_TRIANGLE_BYTES;
    const activeCopyCount = index.copies.reduce((n, copy) => n + (copy.rows > 0 ? 1 : 0), 0);
    const maximumBinding = device.limits.maxStorageBufferBindingSize;
    const willUseCache =
      cacheTriangles &&
      cacheBytes <= maximumBinding &&
      baseBytes + alignedAllocBytes(cacheBytes) + activeCopyCount * 16 <= maximumBytes;
    const [[top, refit, lbvh], trace, cached] = await Promise.all([
      compileBasePipelines(device, wide),
      willUseCache ? Promise.resolve(undefined) : compileUncachedTracePipeline(device, wide, bankCount),
      willUseCache ? compileCachePipelines(device, wide, bankCount) : Promise.resolve(undefined),
    ]);
    return new GiSceneQuery(device, trace, top, refit, lbvh, source, leases, maximumBytes, distance, accounting, cached, wide, domain, index);
  }

  /** Instance records, transforms and world bounds this query traces (read-only; the World SDF
   * compose culls the same generation's instances from them). */
  get instanceSource(): GiSceneQuerySource {
    return this.source;
  }

  /** Read-only top-level BVH and instance records for an external box-overlap candidate
   * gather (World SDF composition, G1 step 2). Same buffers the retired empty-space
   * certify kernel once read; this is the only consumer today. */
  get topLevelCandidates(): { readonly top: GPUBuffer; readonly limits: GPUBuffer; readonly instances: GPUBuffer;
    readonly transforms: GPUBuffer } {
    return { top: this.top, limits: this.limits, instances: this.source.sourceSnapshot, transforms: this.source.records };
  }

  /** Builds the retained directory heap, leaf index and top-level BVH (`gi_top`) exactly
   * once, if not already built. Previously only ever ran as a side effect of the first
   * `encode()` call per instance; a consumer that never calls `encode()` (e.g. the World
   * SDF compose candidate gather, G1 step 2/3) needs the top-level BVH without issuing any
   * ray batch, so this is now its own idempotent entry point. `encode()` calls it too. */
  /** Marks the top-level instance BVH dirty after an in-place transform patch (GI G3a). */
  invalidateTopLevel(): void {
    this.topDirty = true;
  }

  private encodeTopLevelBuild(command: GPUCommandContext): void {
    if (this.lbvhScratch === null) {
      const pass = beginNativeComputePass(command, 357, { label: "GI build instance index" });
      pass.setPipeline(this.buildTop);
      pass.setBindGroup(0, this.topResources);
      pass.dispatchWorkgroups(1);
      pass.end();
      return;
    }
    // G3c: multi-dispatch 32-bit Morton + 4-pass 8-bit Radix Sort + Leaf Write + Level Refit
    const s = this.lbvhScratch;
    const groups = Math.ceil(this.leafCount / 256);
    const pass = beginNativeComputePass(command, 357, { label: "GI LBVH top-level build" });
    pass.setPipeline(this.lbvh.morton);
    pass.setBindGroup(0, this.device.createBindGroup({
      layout: this.lbvh.morton.getBindGroupLayout(0),
      entries: [this.source.bounds, this.source.sourceSnapshot, this.source.records, s.keysA, s.valsA, this.limits]
        .map((buffer, binding) => ({ binding, resource: { buffer } })),
    }));
    pass.dispatchWorkgroups(groups);

    let inK = s.keysA, inV = s.valsA, outK = s.keysB, outV = s.valsB;
    for (let p = 0; p < 4; p++) {
      const u = s.passUniforms[p]!;
      pass.setPipeline(this.lbvh.histogram);
      pass.setBindGroup(0, this.device.createBindGroup({
        layout: this.lbvh.histogram.getBindGroupLayout(0),
        entries: [inK, s.blockHist, u].map((buffer, binding) => ({ binding, resource: { buffer } })),
      }));
      pass.dispatchWorkgroups(groups);

      pass.setPipeline(this.lbvh.prefix);
      pass.setBindGroup(0, this.device.createBindGroup({
        layout: this.lbvh.prefix.getBindGroupLayout(0),
        entries: [s.blockHist, u].map((buffer, binding) => ({ binding, resource: { buffer } })),
      }));
      pass.dispatchWorkgroups(1);

      pass.setPipeline(this.lbvh.scatter);
      pass.setBindGroup(0, this.device.createBindGroup({
        layout: this.lbvh.scatter.getBindGroupLayout(0),
        entries: [inK, inV, s.blockHist, outK, outV, u].map((buffer, binding) => ({ binding, resource: { buffer } })),
      }));
      pass.dispatchWorkgroups(groups);

      [inK, outK] = [outK, inK];
      [inV, outV] = [outV, inV];
    }

    pass.setPipeline(this.lbvh.writeLeaves);
    pass.setBindGroup(0, this.device.createBindGroup({
      layout: this.lbvh.writeLeaves.getBindGroupLayout(0),
      entries: [this.source.bounds, this.source.sourceSnapshot, this.source.records, inV, this.top, this.limits]
        .map((buffer, binding) => ({ binding, resource: { buffer } })),
    }));
    pass.dispatchWorkgroups(groups);

    pass.setPipeline(this.lbvh.refitLevel);
    for (const lvl of s.levelUniforms) {
      pass.setBindGroup(0, this.device.createBindGroup({
        layout: this.lbvh.refitLevel.getBindGroupLayout(0),
        entries: [this.top, lvl.uniform].map((buffer, binding) => ({ binding, resource: { buffer } })),
      }));
      pass.dispatchWorkgroups(Math.ceil(lvl.first / 256));
    }
    pass.end();
  }

  ensureTopLevelBuilt(command: GPUCommandContext): void {
    if (this.built && !this.topDirty) {
      return;
    }
    if (this.buildCommand !== null && this.buildCommand !== command) {
      throw new Error("GI query directories have an unsubmitted producer");
    }
    if (this.buildCommand !== null) {
      return;
    }
    this.buildCommand = command;
    const initialBuild = !this.built;
    if (initialBuild) {
      for (const copy of this.index.copies) {
        command.copyBufferToBuffer(copy.buffer, 0, this.directories, copy.offset, copy.buffer.size);
      }
    }
    this.encodeTopLevelBuild(command);
    if (initialBuild) {
      const pass = beginNativeComputePass(command, 357, { label: "GI leaf index refit" });
      pass.setPipeline(this.refit);
      pass.setBindGroup(0, this.refitResources);
      pass.dispatchWorkgroups(1);
      pass.end();
      if (this.triangleCache !== null && this.cached !== undefined) {
        const build = beginNativeComputePass(command, 357, { label: "GI decode retained leaf positions" });
        build.setPipeline(this.cached[0]);
        for (const segment of this.triangleBuild) {
          build.setBindGroup(0, segment.group);
          build.dispatchWorkgroups(segment.rows);
        }
        build.end();
      }
    }
    command.observeSubmission({
      submitted: () => { this.buildCommand = null; this.built = true; this.topDirty = false; },
      aborted: () => { this.buildCommand = null; },
      failed: () => { this.buildCommand = null; },
    });
  }

  encode(command: GPUCommandContext, rays: GPUBuffer, hits: GPUBuffer, count: number, rayOffset = 0, hitOffset = 0,
    timestampWrites?: GPUComputePassTimestampWrites, indirectDispatch?: GPUBuffer, indirectOffset = 0,
    uncachedIndirectOffset = indirectOffset): void {
    if (count === 0) {
      return;
    }
    const raySize = count * GI_SCENE_RAY_BYTES;
    const hitSize = count * GI_SCENE_HIT_BYTES;
    const useCache = this.triangleCache !== null && this.cached !== undefined;
    const groups = Math.ceil(count / (useCache ? GI_SCENE_QUERY_WORKGROUP : GI_SCENE_QUERY_UNCACHED_WORKGROUP));
    if (!Number.isSafeInteger(count) || count < 0 || rayOffset + raySize > rays.size || hitOffset + hitSize > hits.size ||
      groups > this.device.limits.maxComputeWorkgroupsPerDimension || this.leases.some((lease) => !lease.valid)) {
      throw new RangeError("GI scene query batch exceeds its active publication or buffer range");
    }
    this.observe(command);
    this.ensureTopLevelBuilt(command);
    const bankEntries: GPUBindGroupEntry[] = this.leases[0]!.banks.map((buffer, binding) => ({
      binding,
      resource: { buffer }
    }));
    const pipeline = useCache ? this.cached![1] : this.pipeline!;
    const group = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        ...bankEntries,
        { binding: 4, resource: { buffer: this.directories } },
        { binding: 5, resource: { buffer: this.nodes } },
        { binding: 6, resource: { buffer: this.assets } },
        { binding: 7, resource: { buffer: this.source.sourceSnapshot } },
        { binding: 8, resource: { buffer: this.source.records } },
        { binding: 9, resource: { buffer: this.top } },
        { binding: 10, resource: { buffer: rays, offset: rayOffset, size: raySize } },
        { binding: 11, resource: { buffer: hits, offset: hitOffset, size: hitSize } },
        { binding: 12, resource: { buffer: this.distance?.index ?? this.empty } },
        { binding: 13, resource: { buffer: this.distance?.pages ?? this.empty } },
        { binding: 14, resource: { buffer: this.limits } },
        ...(this.triangleCache === null ? [] : [{ binding: 17, resource: { buffer: this.triangleCache } }]),
        { binding: 19, resource: { buffer: this.domainBuffer } },
      ],
    });
    const pass = timestampWrites === undefined
      ? command.beginComputePass({ label: "GI bounded scene query" }, 322)
      : command.gpu_encoder.beginComputePass({ label: "GI bounded scene query", timestampWrites });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    if (indirectDispatch !== undefined) {
      const wgSize = useCache ? GI_SCENE_QUERY_WORKGROUP : GI_SCENE_QUERY_UNCACHED_WORKGROUP;
      pass.dispatchWorkgroupsIndirect(indirectDispatch, wgSize === 1 ? uncachedIndirectOffset : indirectOffset);
    } else {
      pass.dispatchWorkgroups(groups);
    }
    pass.end();
  }
}
