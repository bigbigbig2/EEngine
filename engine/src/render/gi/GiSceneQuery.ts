import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease } from "../../gpu/VirtualGeometryResidency.js";
import {
  GI_CWBVH8_LEAF_BYTES,
  GI_CWBVH8_NODE_BYTES,
  GI_CWBVH8_REFIT_QUANTIZE_WGSL,
  GI_CWBVH8_SHADOW_HIT_BYTES,
  GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL,
  GI_CWBVH8_SHADOW_OPTICS_BYTES,
  GI_CWBVH8_SHADOW_RAY_BYTES,
  GI_CWBVH8_SHADOW_TRACE_WGSL,
  GI_CWBVH8_SORT_BINS,
  GI_CWBVH8_SORT_RAYS_WGSL,
  GI_CWBVH8_TRIANGLE_BYTES,
  GI_CWBVH8_WORKGROUP,
  giCwbvh8BuildTrianglesWgsl,
  giCwbvh8ResolveAttributesWgsl,
  giCwbvh8TraceWgsl
} from "../../shaders/gi/gi_cwbvh8.js";
import {
  GI_LBVH_MORTON_WGSL,
  GI_LBVH_RADIX_HISTOGRAM_WGSL,
  GI_LBVH_RADIX_PREFIX_WGSL,
  GI_LBVH_RADIX_SCATTER_WGSL,
  GI_LBVH_REFIT_LEVEL_WGSL,
  GI_LBVH_WRITE_LEAVES_WGSL,
  GI_SCENE_FAST_TOP_LIMIT,
  GI_SCENE_HIT_BYTES,
  GI_SCENE_INSTANCE_LIMIT,
  GI_SCENE_RAY_BYTES,
  GI_SCENE_TOP_LEVEL_WGSL
} from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { giSceneIndex, type GiSceneCwbvh8Index } from "./GiSceneIndex.js";

export interface GiSceneQuerySource {
  readonly sourceSnapshot: GPUBuffer;
  readonly count: number;
  readonly records: GPUBuffer;
  readonly bounds: GPUBuffer;
  readonly physicalSlots?: Uint32Array;
  readonly ensureTransformsEncoded?: (command: GPUCommandContext) => void;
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

/** Minimum direct-dispatch ray batch size that activates 64-Bin `(octant, morton3)` ray sorting. */
const GI_CWBVH8_SORT_THRESHOLD = 256;

interface LbvhPipelines {
  readonly morton: GPUComputePipeline;
  readonly histogram: GPUComputePipeline;
  readonly prefix: GPUComputePipeline;
  readonly scatter: GPUComputePipeline;
  readonly writeLeaves: GPUComputePipeline;
  readonly refitLevel: GPUComputePipeline;
}

interface SortPipelines {
  readonly hist: GPUComputePipeline;
  readonly prefix: GPUComputePipeline;
  readonly scatter: GPUComputePipeline;
}

interface BaseQueryPipelines {
  readonly buildTop: GPUComputePipeline;
  readonly refitCwbvh8: GPUComputePipeline;
  readonly lbvh: LbvhPipelines;
  readonly sort: SortPipelines;
  readonly traceCached: GPUComputePipeline | null;
  readonly traceCachedSorted: GPUComputePipeline | null;
}

interface BankPipelines {
  readonly buildTriangles: GPUComputePipeline;
  readonly traceUncached: GPUComputePipeline | null;
  readonly resolveAttributes: GPUComputePipeline | null;
}

interface ShadowPipelines {
  readonly opaqueOmm: GPUComputePipeline;
  readonly full: GPUComputePipeline;
}

const basePipelinesCache = new WeakMap<GPUDevice, Promise<BaseQueryPipelines>>();
const bankPipelinesCache = new WeakMap<GPUDevice, Map<number, Promise<BankPipelines>>>();
const shadowPipelineCache = new WeakMap<GPUDevice, Promise<ShadowPipelines>>();

function compileBasePipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<BaseQueryPipelines> {
  let pending = basePipelinesCache.get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (descriptor: GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label, priority);
    const sortModule = device.createShaderModule({
      label: "GI Merged-CWBVH-8 64-bin ray sort",
      code: GI_CWBVH8_SORT_RAYS_WGSL
    });
    pending = Promise.all([
      run({
        label: "GI instance index",
        layout: "auto",
        compute: {
          module: device.createShaderModule({ code: GI_SCENE_TOP_LEVEL_WGSL }),
          entryPoint: "gi_build_top"
        }
      }),
      run({
        label: "GI Merged-CWBVH-8 refit & quantize",
        layout: "auto",
        compute: {
          module: device.createShaderModule({ code: GI_CWBVH8_REFIT_QUANTIZE_WGSL }),
          entryPoint: "gi_cwbvh8_refit_quantize"
        }
      }),
      Promise.all([
        run({
          label: "GI LBVH morton",
          layout: "auto",
          compute: { module: device.createShaderModule({ code: GI_LBVH_MORTON_WGSL }), entryPoint: "gi_lbvh_morton" }
        }),
        run({
          label: "GI LBVH hist",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: GI_LBVH_RADIX_HISTOGRAM_WGSL }),
            entryPoint: "gi_lbvh_radix_histogram"
          }
        }),
        run({
          label: "GI LBVH prefix",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: GI_LBVH_RADIX_PREFIX_WGSL }),
            entryPoint: "gi_lbvh_radix_prefix"
          }
        }),
        run({
          label: "GI LBVH scatter",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: GI_LBVH_RADIX_SCATTER_WGSL }),
            entryPoint: "gi_lbvh_radix_scatter"
          }
        }),
        run({
          label: "GI LBVH leaves",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: GI_LBVH_WRITE_LEAVES_WGSL }),
            entryPoint: "gi_lbvh_write_leaves"
          }
        }),
        run({
          label: "GI LBVH refit",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: GI_LBVH_REFIT_LEVEL_WGSL }),
            entryPoint: "gi_lbvh_refit_level"
          }
        })
      ]).then(
        ([morton, histogram, prefix, scatter, writeLeaves, refitLevel]): LbvhPipelines => ({
          morton,
          histogram,
          prefix,
          scatter,
          writeLeaves,
          refitLevel
        })
      ),
      Promise.all([
        run({
          label: "GI CWBVH-8 sort hist",
          layout: "auto",
          compute: { module: sortModule, entryPoint: "gi_cwbvh8_sort_hist" }
        }),
        run({
          label: "GI CWBVH-8 sort prefix",
          layout: "auto",
          compute: { module: sortModule, entryPoint: "gi_cwbvh8_sort_prefix" }
        }),
        run({
          label: "GI CWBVH-8 sort scatter",
          layout: "auto",
          compute: { module: sortModule, entryPoint: "gi_cwbvh8_sort_scatter" }
        })
      ]).then(([hist, prefix, scatter]): SortPipelines => ({ hist, prefix, scatter })),
      device.limits.maxStorageBuffersPerShaderStage >= 11
        ? run({
            label: "GI Merged-CWBVH-8 trace (cached 36 B)",
            layout: "auto",
            compute: {
              module: device.createShaderModule({
                label: "GI Merged-CWBVH-8 trace (cached)",
                code: giCwbvh8TraceWgsl(true, 1, false)
              }),
              entryPoint: "gi_cwbvh8_trace"
            }
          })
        : Promise.resolve(null),
      device.limits.maxStorageBuffersPerShaderStage >= 11
        ? run({
            label: "GI Merged-CWBVH-8 trace (cached 36 B sorted)",
            layout: "auto",
            compute: {
              module: device.createShaderModule({
                label: "GI Merged-CWBVH-8 trace (cached sorted)",
                code: giCwbvh8TraceWgsl(true, 1, true)
              }),
              entryPoint: "gi_cwbvh8_trace"
            }
          })
        : Promise.resolve(null)
    ]).then(([buildTop, refitCwbvh8, lbvh, sort, traceCached, traceCachedSorted]) => ({
      buildTop,
      refitCwbvh8,
      lbvh,
      sort,
      traceCached,
      traceCachedSorted
    }));
    basePipelinesCache.set(device, pending);
    void pending.catch(() => {
      basePipelinesCache.delete(device);
    });
  }
  return pending;
}

function compileBankPipelines(
  device: GPUDevice,
  bankCount: number,
  priority = PipelineCompilationPriority.Normal
): Promise<BankPipelines> {
  let map = bankPipelinesCache.get(device);
  if (!map) {
    map = new Map();
    bankPipelinesCache.set(device, map);
  }
  let pending = map.get(bankCount);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (descriptor: GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label, priority);
    const canCompileFullGi = device.limits.maxStorageBuffersPerShaderStage >= 10 + bankCount;
    pending = Promise.all([
      run({
        label: `GI CWBVH-8 build 36 B triangles (${bankCount}b)`,
        layout: "auto",
        compute: {
          module: device.createShaderModule({ code: giCwbvh8BuildTrianglesWgsl(bankCount) }),
          entryPoint: "gi_cwbvh8_build_triangles"
        }
      }),
      canCompileFullGi
        ? run({
            label: `GI Merged-CWBVH-8 trace uncached (${bankCount}b)`,
            layout: "auto",
            compute: {
              module: device.createShaderModule({ code: giCwbvh8TraceWgsl(false, bankCount, false) }),
              entryPoint: "gi_cwbvh8_trace"
            }
          })
        : Promise.resolve(null),
      canCompileFullGi
        ? run({
            label: `GI CWBVH-8 post-hit resolve attributes (${bankCount}b)`,
            layout: "auto",
            compute: {
              module: device.createShaderModule({ code: giCwbvh8ResolveAttributesWgsl(bankCount) }),
              entryPoint: "gi_cwbvh8_resolve_attributes"
            }
          })
        : Promise.resolve(null)
    ]).then(([buildTriangles, traceUncached, resolveAttributes]) => ({
      buildTriangles,
      traceUncached,
      resolveAttributes
    }));
    map.set(bankCount, pending);
    void pending.catch(() => {
      map!.delete(bankCount);
    });
  }
  return pending;
}

function compileShadowPipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<ShadowPipelines> {
  let pending = shadowPipelineCache.get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (descriptor: GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label, priority);
    pending = Promise.all([
      run({
        label: "GI Merged-CWBVH-8 shadow trace (opaque + SW-OMM)",
        layout: "auto",
        compute: {
          module: device.createShaderModule({
            label: "GI Merged-CWBVH-8 shadow trace (opaque-omm)",
            code: GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL
          }),
          entryPoint: "gi_cwbvh8_shadow_trace"
        }
      }),
      run({
        label: "GI Merged-CWBVH-8 dual-mode shadow trace (SW-OMM + glass tint)",
        layout: "auto",
        compute: {
          module: device.createShaderModule({
            label: "GI Merged-CWBVH-8 shadow trace (full)",
            code: GI_CWBVH8_SHADOW_TRACE_WGSL
          }),
          entryPoint: "gi_cwbvh8_shadow_trace"
        }
      })
    ]).then(([opaqueOmm, full]): ShadowPipelines => ({ opaqueOmm, full }));
    shadowPipelineCache.set(device, pending);
    void pending.catch(() => {
      shadowPipelineCache.delete(device);
    });
  }
  return pending;
}

function alignedAllocBytes(bytes: number): number {
  return Math.max(16, Math.ceil(bytes / 4) * 4);
}

/**
 * Unified `Merged-CWBVH-8` scene ray query owner (`WG=64`, `80 B` quantized nodes, `16 B` leaves,
 * `36 B/tri` local triangles, pure-register TLAS `uint2` trail bit-stack, `4.00 KiB` LDS BLAS
 * short stack, automatic `64-Bin` ray sorting, decoupled post-hit attribute decode, and H2
 * dual-mode `SW-OMM + universal glass Fresnel/Beer` shadow entry).
 */
export class GiSceneQuery extends GiGpuOwner {
  private readonly directories: GPUBuffer;
  private readonly cwbvh8Nodes: GPUBuffer;
  private readonly cwbvh8Leaves: GPUBuffer;
  private readonly assets: GPUBuffer;
  private readonly instanceCwbvh: GPUBuffer;
  private readonly limits: GPUBuffer;
  private readonly empty: GPUBuffer;
  private readonly emptyShadowOptics: GPUBuffer;
  private readonly top: GPUBuffer;
  private readonly topResources: GPUBindGroup;
  private readonly refitResources: GPUBindGroup;
  private readonly triangleCache: GPUBuffer | null;
  private readonly triangleOrig: GPUBuffer | null;
  private readonly triangleNormals: GPUBuffer | null;
  private readonly physToOrdinal: GPUBuffer;
  private readonly physToOrdinalCount: number;
  private readonly triangleBuild: { readonly group: GPUBindGroup; readonly groups: number } | null;
  private coreMetaArena: GPUBuffer | null = null;
  private coreMetaArenaBytes = 0;
  private coreMetaConfig: GPUBuffer | null = null;
  private coreMetaDirty = true;
  private lastCoreOptics: GPUBuffer | null = null;
  private lastCoreOmm: GPUBuffer | null = null;
  private lastCoreSmooth = true;
  private lastCoreSyncedCommand: GPUCommandContext | null = null;
  private coreBindGroups = new WeakMap<GPUBindGroupLayout, GPUBindGroup>();
  private readonly index: GiSceneCwbvh8Index;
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
  private sortCapacity = 0;
  private sortBlockHist: GPUBuffer | null = null;
  private sortIndices: GPUBuffer | null = null;
  private sortUniform: GPUBuffer | null = null;
  private shadowPipelines: ShadowPipelines | null = null;
  private buildCommand: GPUCommandContext | null = null;
  private topBuildCommand: GPUCommandContext | null = null;
  private built = false;
  private topDirty = true;

  private constructor(
    device: GPUDevice,
    private readonly basePipelines: BaseQueryPipelines,
    private readonly bankPipelines: BankPipelines,
    private readonly source: GiSceneQuerySource,
    private readonly leases: readonly GeometryQueryGeometryLease[],
    maximumBytes: number,
    private readonly distance?: GiSceneQueryDistance,
    accounting?: ResourceAccounting,
    cacheTriangles = true,
    readonly wide = true,
    readonly domain?: GiSceneQueryDomain,
    precomputedIndex?: GiSceneCwbvh8Index,
    accountingOwner = "GI/query candidate"
  ) {
    super(device, accountingOwner, maximumBytes, accounting);
    this.index = precomputedIndex ?? giSceneIndex(leases, maximumBytes, distance?.offsets, wide);
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      const maximumBinding = device.limits.maxStorageBufferBindingSize;
      const outerNodeCount = this.index.cwbvh8NodeCount;
      const outerLeafCount = this.index.cwbvh8LeafCount;
      const leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, Math.min(GI_SCENE_INSTANCE_LIMIT, source.count))));
      const extraSubNodes = outerLeafCount * 5;
      const extraSubLeaves = outerLeafCount * 32;
      const subNodeBytes = (outerNodeCount + extraSubNodes) * GI_CWBVH8_NODE_BYTES;
      const subLeafBytes = (outerLeafCount + extraSubLeaves) * GI_CWBVH8_LEAF_BYTES;
      const cacheBytes = Math.max(GI_CWBVH8_TRIANGLE_BYTES, this.index.primitives * GI_CWBVH8_TRIANGLE_BYTES);
      const origBytes = Math.max(16, this.index.primitives * 4);
      const normBytes = Math.max(16, this.index.primitives * 12);
      const instCwbvhBytes = Math.max(16, source.count * 16);
      const lbvhBytes = leafCount > GI_SCENE_FAST_TOP_LIMIT ? leafCount * 16 + Math.ceil(leafCount / 256) * 1024 + 512 : 0;
      const estBase =
        alignedAllocBytes(this.index.directoryBytes) +
        alignedAllocBytes(outerLeafCount * 32) +
        alignedAllocBytes(outerNodeCount * 32) +
        alignedAllocBytes(this.index.order.byteLength) +
        alignedAllocBytes((2 + this.index.copies.length * 3) * 4) +
        alignedAllocBytes(this.index.assetWords.byteLength) +
        alignedAllocBytes(instCwbvhBytes) +
        alignedAllocBytes(leafCount * 64) +
        lbvhBytes +
        4096;
      const canSubdivide =
        cacheTriangles &&
        outerLeafCount > 0 &&
        outerLeafCount <= device.limits.maxComputeWorkgroupsPerDimension &&
        outerNodeCount + extraSubNodes <= 0x00ffffff &&
        outerLeafCount + extraSubLeaves <= 0x00ffffff &&
        Math.max(subNodeBytes, subLeafBytes, cacheBytes, origBytes) <= maximumBinding &&
        estBase +
          alignedAllocBytes(subNodeBytes) +
          alignedAllocBytes(subLeafBytes) +
          alignedAllocBytes(cacheBytes) +
          alignedAllocBytes(origBytes) <=
          maximumBytes;
      const nodeBufferBytes = canSubdivide ? subNodeBytes : this.index.nodeWords.byteLength;
      const leafBufferBytes = canSubdivide ? subLeafBytes : this.index.leafWords.byteLength;
      if (
        Math.max(
          this.index.directoryBytes,
          nodeBufferBytes,
          leafBufferBytes,
          this.index.assetWords.byteLength
        ) > maximumBinding
      ) {
        throw new RangeError("GI scene index exceeds its storage binding limit");
      }
      this.directories = this.allocate("retained directory heap", this.index.directoryBytes, storage);
      this.cwbvh8Nodes = this.allocate("Merged-CWBVH-8 nodes (80 B)", nodeBufferBytes, storage);
      this.cwbvh8Leaves = this.allocate("Merged-CWBVH-8 leaves (16 B)", leafBufferBytes, storage);
      const leafBounds = this.allocate(
        "CWBVH-8 refit leaf bounds",
        outerLeafCount * 32,
        GPUBufferUsage.STORAGE
      );
      const nodeBounds = this.allocate(
        "CWBVH-8 refit node bounds",
        outerNodeCount * 32,
        GPUBufferUsage.STORAGE
      );
      const order = this.allocate("CWBVH-8 refit levels", this.index.order.byteLength, storage);
      const segmentWords = new Uint32Array(2 + this.index.copies.length * 3);
      segmentWords[0] = this.index.copies.length;
      for (const [segment, copy] of this.index.copies.entries()) {
        segmentWords.set([copy.offset / 4, copy.firstPrimitive, copy.productPrimitive], 1 + segment * 3);
      }
      segmentWords[1 + this.index.copies.length * 3] = outerLeafCount;
      const segments = this.allocate("segment primitive bases", segmentWords.byteLength, storage);
      this.assets = this.allocate("Product asset keys", this.index.assetWords.byteLength, storage);
      this.instanceCwbvh = this.allocate(
        "instance pre-resolved CWBVH roots",
        instCwbvhBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      this.limits = this.allocate("query limits", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.domainBuffer = this.allocate("leased geometry domain", 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(
        this.domainBuffer,
        0,
        domain === undefined ? new Float32Array(8) : Float32Array.of(...domain.low, 1, ...domain.high, 0)
      );
      this.empty = this.allocate("no distance pages", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      {
        const ps = source.physicalSlots;
        let maxPhys = Math.max(0, source.count);
        if (ps !== undefined) {
          for (let ord = 0; ord < ps.length; ord++) {
            const s = ps[ord]!;
            if (s >= maxPhys) maxPhys = s + 1;
          }
        }
        const mapLen = Math.max(4, Math.ceil(maxPhys / 4) * 4);
        const mapWords = new Uint32Array(mapLen);
        mapWords.fill(0xffffffff);
        if (ps !== undefined) {
          for (let ord = 0; ord < ps.length; ord++) {
            const s = ps[ord]!;
            if (s < mapLen) mapWords[s] = ord >>> 0;
          }
        } else {
          for (let ord = 0; ord < source.count && ord < mapLen; ord++) {
            mapWords[ord] = ord >>> 0;
          }
        }
        this.physToOrdinalCount = mapLen;
        this.physToOrdinal = this.allocate(
          "physical-slot to ordinal map",
          mapWords.byteLength,
          storage | GPUBufferUsage.COPY_SRC
        );
        device.queue.writeBuffer(this.physToOrdinal, 0, mapWords);
      }
      this.emptyShadowOptics = this.allocate(
        "default shadow optics",
        GI_CWBVH8_SHADOW_OPTICS_BYTES,
        storage | GPUBufferUsage.COPY_SRC
      );
      const defaultOpticsWords = new Uint32Array(12);
      const defaultOpticsF32 = new Float32Array(defaultOpticsWords.buffer);
      defaultOpticsF32[3] = 1.5;
      defaultOpticsF32[4] = 0.01;
      defaultOpticsWords[5] = 0xffffffff;
      defaultOpticsWords[8] = 0xffcccccc;
      device.queue.writeBuffer(this.emptyShadowOptics, 0, defaultOpticsWords);

      this.leafCount = leafCount;
      this.top = this.allocate("instance index", leafCount * 64, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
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

      this.topResources = device.createBindGroup({
        layout: basePipelines.buildTop.getBindGroupLayout(0),
        entries: [
          source.bounds,
          source.sourceSnapshot,
          source.records,
          this.top,
          this.limits,
          this.assets,
          this.instanceCwbvh
        ].map((buffer, binding) => ({ binding, resource: { buffer } }))
      });
      this.refitResources = device.createBindGroup({
        layout: basePipelines.refitCwbvh8.getBindGroupLayout(0),
        entries: [
          this.directories,
          this.cwbvh8Nodes,
          this.cwbvh8Leaves,
          leafBounds,
          nodeBounds,
          order,
          segments
        ].map((buffer, binding) => ({ binding, resource: { buffer } }))
      });

      const canCache =
        cacheTriangles &&
        outerLeafCount > 0 &&
        outerLeafCount <= device.limits.maxComputeWorkgroupsPerDimension &&
        Math.max(cacheBytes, Math.max(origBytes, normBytes)) <= maximumBinding &&
        this.byteLength +
          alignedAllocBytes(cacheBytes) +
          alignedAllocBytes(origBytes) +
          alignedAllocBytes(normBytes) +
          16 <=
          maximumBytes;
      this.triangleCache = canCache
        ? this.allocate("CWBVH-8 36 B triangles", cacheBytes, GPUBufferUsage.STORAGE)
        : null;
      this.triangleOrig = canCache
        ? this.allocate("CWBVH-8 tri orig indices", origBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC)
        : null;
      this.triangleNormals = canCache
        ? this.allocate("CWBVH-8 tri smooth normals", normBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC)
        : null;
      if (canCache) {
        const cfg = this.allocate("CWBVH-8 triangle build config", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(cfg, 0, Uint32Array.of(outerNodeCount, outerLeafCount, canSubdivide ? 1 : 0, 0));
        const bankEntries: GPUBindGroupEntry[] = leases[0]!.banks.map((buffer, binding) => ({
          binding,
          resource: { buffer }
        }));
        const group = device.createBindGroup({
          layout: bankPipelines.buildTriangles.getBindGroupLayout(0),
          entries: [
            ...bankEntries,
            { binding: 4, resource: { buffer: this.directories } },
            { binding: 5, resource: { buffer: this.triangleCache! } },
            { binding: 6, resource: { buffer: cfg } },
            { binding: 7, resource: { buffer: this.cwbvh8Nodes } },
            { binding: 8, resource: { buffer: this.cwbvh8Leaves } },
            { binding: 9, resource: { buffer: this.triangleOrig! } },
            { binding: 10, resource: { buffer: this.triangleNormals! } }
          ]
        });
        this.triangleBuild = { group, groups: outerLeafCount };
      } else {
        this.triangleBuild = null;
      }

      device.queue.writeBuffer(this.cwbvh8Nodes, 0, this.index.nodeWords);
      device.queue.writeBuffer(this.cwbvh8Leaves, 0, this.index.leafWords);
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
    _cacheTriangles = true,
    _wide = true,
    priority = PipelineCompilationPriority.Background,
    bankCount = 1
  ): Promise<void> {
    const minStorage = 6 + bankCount;
    if (device.limits.maxStorageBuffersPerShaderStage < minStorage) {
      return Promise.resolve();
    }
    return Promise.all([
      compileBasePipelines(device, priority),
      compileBankPipelines(device, bankCount, priority)
    ]).then(() => undefined);
  }

  static prewarmShadow(
    device: GPUDevice,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    if (device.limits.maxStorageBuffersPerShaderStage < 11) {
      return Promise.resolve();
    }
    return compileShadowPipelines(device, priority).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    source: GiSceneQuerySource,
    leases: readonly GeometryQueryGeometryLease[],
    maximumBytes: number,
    distance?: GiSceneQueryDistance,
    accounting?: ResourceAccounting,
    cacheTriangles = true,
    wide = true,
    domain?: GiSceneQueryDomain,
    accountingOwner = "GI/query candidate"
  ): Promise<GiSceneQuery> {
    const banks = leases[0]?.banks;
    const bankCount = banks?.length ?? 0;
    const minStorage = accountingOwner === "ShadowAccel" ? 6 + bankCount : 10 + bankCount;
    if (
      bankCount < 1 ||
      bankCount > 4 ||
      device.limits.maxStorageBuffersPerShaderStage < minStorage ||
      leases.some(
        (lease) =>
          !lease.valid ||
          lease.banks.length !== bankCount ||
          lease.banks.some((bank, index) => bank !== banks![index])
      )
    ) {
      throw new Error("GI scene query requires shared retained geometry banks and sufficient storage bindings");
    }
    const index = giSceneIndex(leases, maximumBytes, distance?.offsets, wide);
    const [basePipelines, bankPipelines] = await Promise.all([
      compileBasePipelines(device),
      compileBankPipelines(device, bankCount)
    ]);
    return new GiSceneQuery(
      device,
      basePipelines,
      bankPipelines,
      source,
      leases,
      maximumBytes,
      distance,
      accounting,
      cacheTriangles,
      wide,
      domain,
      index,
      accountingOwner
    );
  }

  get instanceSource(): GiSceneQuerySource {
    return this.source;
  }

  get topLevelCandidates(): {
    readonly top: GPUBuffer;
    readonly limits: GPUBuffer;
    readonly instances: GPUBuffer;
    readonly transforms: GPUBuffer;
  } {
    return {
      top: this.top,
      limits: this.limits,
      instances: this.source.sourceSnapshot,
      transforms: this.source.records
    };
  }

  /** Whether the compact 36 B/tri cache is resident (required for H2 shadow queries). */
  get hasTriangleCache(): boolean {
    return this.triangleCache !== null;
  }

  invalidateTopLevel(): void {
    this.topDirty = true;
    this.coreMetaDirty = true;
    this.topBuildCommand = null;
  }

  private ensureSortBuffers(rayCount: number): boolean {
    const groups = Math.ceil(rayCount / GI_CWBVH8_WORKGROUP);
    const histBytes = (groups + 1) * GI_CWBVH8_SORT_BINS * 4;
    const idxBytes = rayCount * 4;
    const needed = alignedAllocBytes(histBytes) + alignedAllocBytes(idxBytes) + 16;
    if (rayCount <= this.sortCapacity && this.sortBlockHist !== null && this.sortIndices !== null && this.sortUniform !== null) {
      return true;
    }
    if (this.byteLength + needed > this.maximumBytes) {
      return false;
    }
    this.sortBlockHist = this.allocate(
      "CWBVH-8 64-bin sort hist",
      histBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.sortIndices = this.allocate("CWBVH-8 64-bin sorted ids", idxBytes, GPUBufferUsage.STORAGE);
    this.sortUniform = this.allocate("CWBVH-8 64-bin sort params", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.sortCapacity = rayCount;
    return true;
  }

  private encodeTopLevelBuild(command: GPUCommandContext): void {
    if (this.lbvhScratch === null) {
      const pass = beginNativeComputePass(command, 357, { label: "GI build instance index" });
      pass.setPipeline(this.basePipelines.buildTop);
      pass.setBindGroup(0, this.topResources);
      pass.dispatchWorkgroups(1);
      pass.end();
      return;
    }
    const s = this.lbvhScratch;
    const groups = Math.ceil(this.leafCount / 256);
    const pass = beginNativeComputePass(command, 357, { label: "GI LBVH top-level build" });
    pass.setPipeline(this.basePipelines.lbvh.morton);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.basePipelines.lbvh.morton.getBindGroupLayout(0),
        entries: [
          this.source.bounds,
          this.source.sourceSnapshot,
          this.source.records,
          s.keysA,
          s.valsA,
          this.limits
        ].map((buffer, binding) => ({ binding, resource: { buffer } }))
      })
    );
    pass.dispatchWorkgroups(groups);

    let inK = s.keysA;
    let inV = s.valsA;
    let outK = s.keysB;
    let outV = s.valsB;
    for (let p = 0; p < 4; p++) {
      const u = s.passUniforms[p]!;
      pass.setPipeline(this.basePipelines.lbvh.histogram);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: this.basePipelines.lbvh.histogram.getBindGroupLayout(0),
          entries: [inK, s.blockHist, u].map((buffer, binding) => ({ binding, resource: { buffer } }))
        })
      );
      pass.dispatchWorkgroups(groups);

      pass.setPipeline(this.basePipelines.lbvh.prefix);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: this.basePipelines.lbvh.prefix.getBindGroupLayout(0),
          entries: [s.blockHist, u].map((buffer, binding) => ({ binding, resource: { buffer } }))
        })
      );
      pass.dispatchWorkgroups(1);

      pass.setPipeline(this.basePipelines.lbvh.scatter);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: this.basePipelines.lbvh.scatter.getBindGroupLayout(0),
          entries: [inK, inV, s.blockHist, outK, outV, u].map((buffer, binding) => ({
            binding,
            resource: { buffer }
          }))
        })
      );
      pass.dispatchWorkgroups(groups);

      [inK, outK] = [outK, inK];
      [inV, outV] = [outV, inV];
    }

    pass.setPipeline(this.basePipelines.lbvh.writeLeaves);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.basePipelines.lbvh.writeLeaves.getBindGroupLayout(0),
        entries: [
          this.source.bounds,
          this.source.sourceSnapshot,
          this.source.records,
          inV,
          this.top,
          this.limits,
          this.assets,
          this.instanceCwbvh
        ].map((buffer, binding) => ({ binding, resource: { buffer } }))
      })
    );
    pass.dispatchWorkgroups(groups);

    pass.setPipeline(this.basePipelines.lbvh.refitLevel);
    for (const lvl of s.levelUniforms) {
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: this.basePipelines.lbvh.refitLevel.getBindGroupLayout(0),
          entries: [this.top, lvl.uniform].map((buffer, binding) => ({ binding, resource: { buffer } }))
        })
      );
      pass.dispatchWorkgroups(Math.ceil(lvl.first / 256));
    }
    pass.end();
  }

  ensureTopLevelBuilt(command: GPUCommandContext): void {
    this.source.ensureTransformsEncoded?.(command);
    const needInitial = !this.built && this.buildCommand === null;
    if (!needInitial && !this.topDirty) {
      return;
    }
    if (this.buildCommand !== null && this.buildCommand !== command) {
      throw new Error("GI query directories have an unsubmitted producer");
    }
    if (this.topBuildCommand !== null && this.topBuildCommand !== command) {
      throw new Error("GI query top-level index has an unsubmitted producer");
    }
    if (!needInitial && this.topBuildCommand === command) {
      return;
    }
    if (needInitial) {
      this.buildCommand = command;
      for (const copy of this.index.copies) {
        command.copyBufferToBuffer(copy.buffer, 0, this.directories, copy.offset, copy.buffer.size);
      }
    }
    this.topBuildCommand = command;
    this.topDirty = false;
    this.coreMetaDirty = true;
    this.encodeTopLevelBuild(command);
    if (needInitial) {
      const pass = beginNativeComputePass(command, 357, { label: "GI Merged-CWBVH-8 refit & quantize" });
      pass.setPipeline(this.basePipelines.refitCwbvh8);
      pass.setBindGroup(0, this.refitResources);
      pass.dispatchWorkgroups(1);
      pass.end();
      if (this.triangleBuild !== null) {
        const build = beginNativeComputePass(command, 357, { label: "GI CWBVH-8 decode & micro-leaf build" });
        build.setPipeline(this.bankPipelines.buildTriangles);
        build.setBindGroup(0, this.triangleBuild.group);
        build.dispatchWorkgroups(this.triangleBuild.groups);
        build.end();
      }
    }
    command.observeSubmission({
      submitted: () => {
        if (needInitial) {
          this.buildCommand = null;
          this.built = true;
        }
        if (this.topBuildCommand === command) {
          this.topBuildCommand = null;
        }
      },
      aborted: () => {
        if (needInitial) {
          this.buildCommand = null;
        }
        if (this.topBuildCommand === command) {
          this.topBuildCommand = null;
        }
        this.topDirty = true;
        this.coreMetaDirty = true;
      },
      failed: () => {
        if (needInitial) {
          this.buildCommand = null;
        }
        if (this.topBuildCommand === command) {
          this.topBuildCommand = null;
        }
        this.topDirty = true;
        this.coreMetaDirty = true;
      }
    });
  }

  encode(
    command: GPUCommandContext,
    rays: GPUBuffer,
    hits: GPUBuffer,
    count: number,
    rayOffset = 0,
    hitOffset = 0,
    timestampWrites?: GPUComputePassTimestampWrites,
    indirectDispatch?: GPUBuffer,
    indirectOffset = 0,
    queryIndirectOffset = indirectOffset,
    stageTimestamps?: {
      readonly sort?: GPUComputePassTimestampWrites;
      readonly trace?: GPUComputePassTimestampWrites;
      readonly resolve?: GPUComputePassTimestampWrites;
    }
  ): void {
    if (count === 0) {
      return;
    }
    const raySize = count * GI_SCENE_RAY_BYTES;
    const hitSize = count * GI_SCENE_HIT_BYTES;
    const groups = Math.ceil(count / GI_CWBVH8_WORKGROUP);
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      rayOffset + raySize > rays.size ||
      hitOffset + hitSize > hits.size ||
      groups > this.device.limits.maxComputeWorkgroupsPerDimension ||
      this.leases.some((lease) => !lease.valid)
    ) {
      throw new RangeError("GI scene query batch exceeds its active publication or buffer range");
    }
    this.observe(command);
    this.ensureTopLevelBuilt(command);

    const useCache = this.triangleCache !== null;
    const useSorted =
      useCache &&
      indirectDispatch === undefined &&
      count >= GI_CWBVH8_SORT_THRESHOLD &&
      this.ensureSortBuffers(count);

    const bankEntries: GPUBindGroupEntry[] = this.leases[0]!.banks.map((buffer, binding) => ({
      binding,
      resource: { buffer }
    }));

    if (useSorted) {
      this.device.queue.writeBuffer(this.sortUniform!, 0, new Uint32Array([count, groups, 0, 0]));
      command.gpu_encoder.clearBuffer(this.sortBlockHist!, 0, GI_CWBVH8_SORT_BINS * 4);
    }

    const splitStages = stageTimestamps !== undefined;
    let pass = splitStages
      ? null
      : timestampWrites === undefined
        ? command.beginComputePass({ label: "GI Merged-CWBVH-8 query" }, 322)
        : command.gpu_encoder.beginComputePass({ label: "GI Merged-CWBVH-8 query", timestampWrites });

    if (useSorted) {
      const sortPass = splitStages
        ? command.gpu_encoder.beginComputePass(
            stageTimestamps.sort !== undefined
              ? { label: "GI CWBVH-8 sort", timestampWrites: stageTimestamps.sort }
              : { label: "GI CWBVH-8 sort" }
          )
        : pass!;
      const histGroup = this.device.createBindGroup({
        layout: this.basePipelines.sort.hist.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: rays, offset: rayOffset, size: raySize } },
          { binding: 1, resource: { buffer: this.sortBlockHist! } },
          { binding: 3, resource: { buffer: this.sortUniform! } }
        ]
      });
      sortPass.setPipeline(this.basePipelines.sort.hist);
      sortPass.setBindGroup(0, histGroup);
      sortPass.dispatchWorkgroups(groups);

      const prefixGroup = this.device.createBindGroup({
        layout: this.basePipelines.sort.prefix.getBindGroupLayout(0),
        entries: [
          { binding: 1, resource: { buffer: this.sortBlockHist! } }
        ]
      });
      sortPass.setPipeline(this.basePipelines.sort.prefix);
      sortPass.setBindGroup(0, prefixGroup);
      sortPass.dispatchWorkgroups(1);

      const scatterGroup = this.device.createBindGroup({
        layout: this.basePipelines.sort.scatter.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: rays, offset: rayOffset, size: raySize } },
          { binding: 1, resource: { buffer: this.sortBlockHist! } },
          { binding: 2, resource: { buffer: this.sortIndices! } },
          { binding: 3, resource: { buffer: this.sortUniform! } }
        ]
      });
      sortPass.setPipeline(this.basePipelines.sort.scatter);
      sortPass.setBindGroup(0, scatterGroup);
      sortPass.dispatchWorkgroups(groups);
      if (splitStages) {
        sortPass.end();
      }
    }

    const tracePass = splitStages
      ? command.gpu_encoder.beginComputePass(
          stageTimestamps.trace !== undefined
            ? { label: "GI CWBVH-8 trace", timestampWrites: stageTimestamps.trace }
            : { label: "GI CWBVH-8 trace" }
        )
      : pass!;
    const tracePipeline = useCache
      ? useSorted
        ? this.basePipelines.traceCachedSorted
        : this.basePipelines.traceCached
      : this.bankPipelines.traceUncached;
    if (tracePipeline === null || this.bankPipelines.resolveAttributes === null) {
      throw new Error("Full GI trace/resolve pipelines require maxStorageBuffersPerShaderStage >= 10 + bankCount");
    }
    const traceEntries: GPUBindGroupEntry[] = [
      ...(useCache ? [] : bankEntries),
      { binding: 4, resource: { buffer: this.directories } },
      { binding: 5, resource: { buffer: this.cwbvh8Nodes } },
      { binding: 6, resource: { buffer: this.instanceCwbvh } },
      { binding: 7, resource: { buffer: this.source.sourceSnapshot } },
      { binding: 8, resource: { buffer: this.source.records } },
      { binding: 9, resource: { buffer: this.top } },
      { binding: 10, resource: { buffer: rays, offset: rayOffset, size: raySize } },
      { binding: 11, resource: { buffer: hits, offset: hitOffset, size: hitSize } },
      { binding: 12, resource: { buffer: this.distance?.index ?? this.empty } },
      { binding: 13, resource: { buffer: this.distance?.pages ?? this.empty } },
      { binding: 14, resource: { buffer: this.limits } },
      { binding: 15, resource: { buffer: this.cwbvh8Leaves } },
      ...(useSorted ? [{ binding: 16, resource: { buffer: this.sortIndices! } }] : []),
      ...(useCache
        ? [
            { binding: 17, resource: { buffer: this.triangleCache! } },
            { binding: 18, resource: { buffer: this.triangleOrig! } }
          ]
        : []),
      { binding: 19, resource: { buffer: this.domainBuffer } }
    ];
    tracePass.setPipeline(tracePipeline);
    tracePass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: tracePipeline.getBindGroupLayout(0),
        entries: traceEntries
      })
    );
    if (indirectDispatch !== undefined) {
      tracePass.dispatchWorkgroupsIndirect(indirectDispatch, queryIndirectOffset);
    } else {
      tracePass.dispatchWorkgroups(groups);
    }
    if (splitStages) {
      tracePass.end();
    }

    // Decoupled post-hit attribute decode pass (0 V5 attribute VGPRs in trace kernel).
    const resolvePass = splitStages
      ? command.gpu_encoder.beginComputePass(
          stageTimestamps.resolve !== undefined
            ? { label: "GI CWBVH-8 resolve", timestampWrites: stageTimestamps.resolve }
            : { label: "GI CWBVH-8 resolve" }
        )
      : pass!;
    const attrGroup = this.device.createBindGroup({
      layout: this.bankPipelines.resolveAttributes.getBindGroupLayout(0),
      entries: [
        ...bankEntries,
        { binding: 4, resource: { buffer: this.directories } },
        { binding: 5, resource: { buffer: this.source.records } },
        { binding: 6, resource: { buffer: rays, offset: rayOffset, size: raySize } },
        { binding: 7, resource: { buffer: hits, offset: hitOffset, size: hitSize } }
      ]
    });
    resolvePass.setPipeline(this.bankPipelines.resolveAttributes);
    resolvePass.setBindGroup(0, attrGroup);
    if (indirectDispatch !== undefined) {
      resolvePass.dispatchWorkgroupsIndirect(indirectDispatch, queryIndirectOffset);
    } else {
      resolvePass.dispatchWorkgroups(groups);
    }
    resolvePass.end();
  }

  /**
   * Dual-mode short-range shadow query entry exposed to Card H2 (`V2-H2-Ultra`):
   * traces `[t_min, dist - ray_end_bias]` shadow rays with backface `-N_g` bias, sparse `N=3 SW-OMM`
   * barycentric evaluation, and generic dual-interface Fresnel + Beer-Lambert RGB transmittance.
   */
  async prepareShadow(): Promise<void> {
    this.shadowPipelines ??= await compileShadowPipelines(this.device);
  }

  /** Returns whether the compact 36 B/tri CWBVH-8 triangle cache is ready for inline shadow rays. */
  get shadowInlineReady(): boolean {
    return this.triangleCache !== null && this.triangleOrig !== null && this.triangleNormals !== null;
  }

  /** Exposes resident V5 geometry banks, cluster directories, transforms, and source instances for post-hit attribute decode. */
  get geometryAttributeResources(): {
    readonly banks: readonly GPUBuffer[];
    readonly bankCount: number;
    readonly directories: GPUBuffer;
    readonly transforms: GPUBuffer;
    readonly sourceSnapshot: GPUBuffer;
  } | null {
    const firstLease = this.leases[0];
    if (firstLease === undefined || firstLease.banks.length === 0) {
      return null;
    }
    return {
      banks: firstLease.banks,
      bankCount: firstLease.banks.length,
      directories: this.directories,
      transforms: this.source.records,
      sourceSnapshot: this.source.sourceSnapshot
    };
  }

  private shadowOmmWords: GPUBuffer | null = null;
  private shadowOpticsBuffer: GPUBuffer | null = null;
  private shadowHasTransparentCasters = false;

  /** Registers optional scene-level sparse N=3 SW-OMM words & transparent optics for inline shadow queries. */
  setShadowResources(options: {
    readonly ommWords?: GPUBuffer | null;
    readonly optics?: GPUBuffer | null;
    readonly hasTransparentCasters?: boolean;
  }): void {
    this.shadowOmmWords = options.ommWords ?? null;
    this.shadowOpticsBuffer = options.optics ?? null;
    this.shadowHasTransparentCasters = options.hasTransparentCasters === true;
  }

  get hasTransparentShadowCasters(): boolean {
    return this.shadowHasTransparentCasters;
  }

  get hasAlphaOmmShadowCasters(): boolean {
    return this.shadowOmmWords !== null;
  }

  /**
   * Ensures TLAS is up to date and creates the shared 11-binding `@group(1)` inline CWBVH-8 shadow
   * bind group consumed by Card H2 (`SunShadowPass`, `MegaLights`, `SharedShadowVolume`).
   */
  encodeInlineShadowGroup(
    command: GPUCommandContext,
    layout: GPUBindGroupLayout,
    override?: { readonly ommWords?: GPUBuffer; readonly optics?: GPUBuffer }
  ): GPUBindGroup | null {
    if (this.triangleCache === null || this.triangleOrig === null) {
      return null;
    }
    this.observe(command);
    this.ensureTopLevelBuilt(command);
    return this.device.createBindGroup({
      label: "GI Merged-CWBVH-8 inline shadow group",
      layout,
      entries: [
        { binding: 0, resource: { buffer: this.cwbvh8Nodes } },
        { binding: 1, resource: { buffer: this.cwbvh8Leaves } },
        { binding: 2, resource: { buffer: this.triangleCache } },
        { binding: 3, resource: { buffer: this.instanceCwbvh } },
        { binding: 4, resource: { buffer: this.source.sourceSnapshot } },
        { binding: 5, resource: { buffer: this.source.records } },
        { binding: 6, resource: { buffer: this.top } },
        { binding: 7, resource: { buffer: override?.ommWords ?? this.shadowOmmWords ?? this.empty } },
        { binding: 8, resource: { buffer: override?.optics ?? this.shadowOpticsBuffer ?? this.emptyShadowOptics } },
        { binding: 9, resource: { buffer: this.limits } },
        { binding: 10, resource: { buffer: this.triangleOrig } }
      ]
    });
  }

  /**
   * WebGPU Core (`maxStorageBuffersPerShaderStage <= 8`) 5-binding `@group(1)` inline CWBVH-8 bind group
   * (`4` read-only storage buffers + `1` uniform config), including smooth barycentric vertex normals.
   */
  encodeInlineCore8ShadowGroup(
    command: GPUCommandContext,
    layout: GPUBindGroupLayout,
    override?: { readonly ommWords?: GPUBuffer; readonly optics?: GPUBuffer; readonly smoothNormals?: boolean }
  ): GPUBindGroup | null {
    if (this.triangleCache === null || this.triangleOrig === null || this.triangleNormals === null) {
      return null;
    }
    this.observe(command);
    const needsRebuild =
      !this.built ||
      this.topDirty ||
      (this.buildCommand === command && this.lastCoreSyncedCommand !== command);
    this.ensureTopLevelBuilt(command);
    const rebuiltNow = this.buildCommand === command && this.lastCoreSyncedCommand !== command;

    const opticsBuf = override?.optics ?? this.shadowOpticsBuffer ?? this.emptyShadowOptics;
    const ommBuf = override?.ommWords ?? this.shadowOmmWords ?? this.empty;
    const smoothNormals = override?.smoothNormals !== false;

    const topBytes = this.top.size;
    const instCwbvhBytes = this.instanceCwbvh.size;
    const instancesBytes = this.source.sourceSnapshot.size;
    const transformsBytes = this.source.records.size;
    const opticsBytes = opticsBuf.size;
    const ommBytes = ommBuf.size;
    const origBytes = this.triangleOrig.size;
    const normBytes = this.triangleNormals.size;
    const physBytes = this.physToOrdinal.size;

    const offTop = 0;
    const offInstCwbvh = offTop + (topBytes >>> 2);
    const offInstances = offInstCwbvh + (instCwbvhBytes >>> 2);
    const offTransforms = offInstances + (instancesBytes >>> 2);
    const offOptics = offTransforms + (transformsBytes >>> 2);
    const offOmm = offOptics + (opticsBytes >>> 2);
    const offOrig = offOmm + (ommBytes >>> 2);
    const offNorm = offOrig + (origBytes >>> 2);
    const offPhysMap = offNorm + (normBytes >>> 2);
    const totalBytes = Math.max(64, (offPhysMap + (physBytes >>> 2)) * 4);
    if (totalBytes > this.device.limits.maxStorageBufferBindingSize) {
      return null;
    }

    let reallocated = false;
    if (this.coreMetaArena === null || this.coreMetaArenaBytes < totalBytes) {
      const allocBytes = Math.ceil(totalBytes / 4096) * 4096;
      const arena = this.device.createBuffer({
        label: `${this.owner}/Core8 merged CWBVH meta arena`,
        size: allocBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const handle = this.accounting?.created(
        {
          kind: "buffer",
          owner: this.owner,
          category: "resident",
          bytes: allocBytes,
          label: arena.label
        },
        arena
      );
      this.releases.push(() => {
        arena.destroy();
        if (handle !== undefined) this.accounting?.destroyed(handle);
      });
      this.coreMetaArena = arena;
      this.coreMetaArenaBytes = allocBytes;
      reallocated = true;
    }
    if (this.coreMetaConfig === null) {
      const cfg = this.device.createBuffer({
        label: `${this.owner}/Core8 merged CWBVH meta config`,
        size: 80,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const handle = this.accounting?.created(
        {
          kind: "buffer",
          owner: this.owner,
          category: "resident",
          bytes: 80,
          label: cfg.label
        },
        cfg
      );
      this.releases.push(() => {
        cfg.destroy();
        if (handle !== undefined) this.accounting?.destroyed(handle);
      });
      this.coreMetaConfig = cfg;
      reallocated = true;
    }

    const dirty =
      reallocated ||
      needsRebuild ||
      rebuiltNow ||
      this.coreMetaDirty ||
      this.lastCoreOptics !== opticsBuf ||
      this.lastCoreOmm !== ommBuf ||
      this.lastCoreSmooth !== smoothNormals;

    if (dirty) {
      const arena = this.coreMetaArena;
      command.copyBufferToBuffer(this.top, 0, arena, offTop * 4, topBytes);
      command.copyBufferToBuffer(this.instanceCwbvh, 0, arena, offInstCwbvh * 4, instCwbvhBytes);
      command.copyBufferToBuffer(this.source.sourceSnapshot, 0, arena, offInstances * 4, instancesBytes);
      command.copyBufferToBuffer(this.source.records, 0, arena, offTransforms * 4, transformsBytes);
      command.copyBufferToBuffer(opticsBuf, 0, arena, offOptics * 4, opticsBytes);
      command.copyBufferToBuffer(ommBuf, 0, arena, offOmm * 4, ommBytes);
      command.copyBufferToBuffer(this.triangleOrig, 0, arena, offOrig * 4, origBytes);
      command.copyBufferToBuffer(this.triangleNormals, 0, arena, offNorm * 4, normBytes);
      command.copyBufferToBuffer(this.physToOrdinal, 0, arena, offPhysMap * 4, physBytes);

      const cfgWords = new Uint32Array([
        this.source.count >>> 0,
        256,
        768,
        this.leafCount >>> 0,
        offTop >>> 0,
        offInstCwbvh >>> 0,
        offInstances >>> 0,
        offTransforms >>> 0,
        offOptics >>> 0,
        offOmm >>> 0,
        offOrig >>> 0,
        offNorm >>> 0,
        Math.floor(instCwbvhBytes / 16) >>> 0,
        Math.floor(opticsBytes / 48) >>> 0,
        Math.floor(ommBytes / 4) >>> 0,
        smoothNormals ? (this.index.primitives >>> 0) : 0,
        offPhysMap >>> 0,
        this.physToOrdinalCount >>> 0,
        0,
        0
      ]);
      this.device.queue.writeBuffer(this.coreMetaConfig, 0, cfgWords);
      this.coreMetaDirty = false;
      this.lastCoreOptics = opticsBuf;
      this.lastCoreOmm = ommBuf;
      this.lastCoreSmooth = smoothNormals;
      this.lastCoreSyncedCommand = command;
      this.coreBindGroups = new WeakMap();
    }

    let cached = this.coreBindGroups.get(layout);
    if (cached === undefined) {
      cached = this.device.createBindGroup({
        label: "GI Merged-CWBVH-8 Core8 inline shadow group",
        layout,
        entries: [
          { binding: 0, resource: { buffer: this.cwbvh8Nodes } },
          { binding: 1, resource: { buffer: this.cwbvh8Leaves } },
          { binding: 2, resource: { buffer: this.triangleCache } },
          { binding: 3, resource: { buffer: this.coreMetaArena } },
          { binding: 4, resource: { buffer: this.coreMetaConfig } }
        ]
      });
      this.coreBindGroups.set(layout, cached);
    }
    return cached;
  }

  private coreShadeBindGroups = new WeakMap<GPUBindGroupLayout, GPUBindGroup>();

  /**
   * 3-binding (`triangleCache`, `coreMetaArena`, `coreMetaConfig` — only 2 storage buffers!) `@group(1)`
   * post-trace geometry/attribute decode bind group for zero-BVH shading stages.
   */
  encodeInlineCore8ShadeGroup(
    command: GPUCommandContext,
    layout: GPUBindGroupLayout,
    dummy4Layout: GPUBindGroupLayout,
    override?: { readonly ommWords?: GPUBuffer; readonly optics?: GPUBuffer; readonly smoothNormals?: boolean }
  ): GPUBindGroup | null {
    const prevArena = this.coreMetaArena;
    const prevOptics = this.lastCoreOptics;
    const prevSmooth = this.lastCoreSmooth;
    const dirtyBefore = this.coreMetaDirty;
    if (this.encodeInlineCore8ShadowGroup(command, dummy4Layout, override) === null) {
      return null;
    }
    if (
      dirtyBefore ||
      this.coreMetaArena !== prevArena ||
      this.lastCoreOptics !== prevOptics ||
      this.lastCoreSmooth !== prevSmooth
    ) {
      this.coreShadeBindGroups = new WeakMap();
    }
    let cached = this.coreShadeBindGroups.get(layout);
    if (cached === undefined) {
      cached = this.device.createBindGroup({
        label: "GI Merged-CWBVH-8 Core8 post-trace shade group",
        layout,
        entries: [
          { binding: 0, resource: { buffer: this.triangleCache! } },
          { binding: 1, resource: { buffer: this.coreMetaArena! } },
          { binding: 2, resource: { buffer: this.coreMetaConfig! } }
        ]
      });
      this.coreShadeBindGroups.set(layout, cached);
    }
    return cached;
  }

  encodeShadow(
    command: GPUCommandContext,
    rays: GPUBuffer,
    hits: GPUBuffer,
    count: number,
    options?: {
      readonly mode?: "opaque-omm" | "full";
      readonly ommWords?: GPUBuffer;
      readonly optics?: GPUBuffer;
      readonly rayOffset?: number;
      readonly hitOffset?: number;
      readonly timestampWrites?: GPUComputePassTimestampWrites;
    }
  ): void {
    if (count === 0) {
      return;
    }
    if (this.shadowPipelines === null) {
      throw new Error("GiSceneQuery.encodeShadow requires prepareShadow() to complete first");
    }
    if (this.triangleCache === null) {
      throw new Error("GiSceneQuery.encodeShadow requires the compact 36 B/tri CWBVH-8 triangle cache");
    }
    const pipeline = options?.mode === "opaque-omm" ? this.shadowPipelines.opaqueOmm : this.shadowPipelines.full;
    const rayOffset = options?.rayOffset ?? 0;
    const hitOffset = options?.hitOffset ?? 0;
    const raySize = count * GI_CWBVH8_SHADOW_RAY_BYTES;
    const hitSize = count * GI_CWBVH8_SHADOW_HIT_BYTES;
    const groups = Math.ceil(count / GI_CWBVH8_WORKGROUP);
    if (rayOffset + raySize > rays.size || hitOffset + hitSize > hits.size) {
      throw new RangeError("GI CWBVH-8 shadow query batch exceeds ray/hit buffer bounds");
    }
    this.observe(command);
    this.ensureTopLevelBuilt(command);
    const group = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.cwbvh8Nodes } },
        { binding: 1, resource: { buffer: this.cwbvh8Leaves } },
        { binding: 2, resource: { buffer: this.triangleCache } },
        { binding: 3, resource: { buffer: this.instanceCwbvh } },
        { binding: 4, resource: { buffer: this.source.sourceSnapshot } },
        { binding: 5, resource: { buffer: this.source.records } },
        { binding: 6, resource: { buffer: this.top } },
        { binding: 7, resource: { buffer: rays, offset: rayOffset, size: raySize } },
        { binding: 8, resource: { buffer: hits, offset: hitOffset, size: hitSize } },
        { binding: 9, resource: { buffer: options?.ommWords ?? this.empty } },
        { binding: 10, resource: { buffer: options?.optics ?? this.emptyShadowOptics } },
        { binding: 11, resource: { buffer: this.limits } },
        { binding: 12, resource: { buffer: this.triangleOrig! } }
      ]
    });
    const pass =
      options?.timestampWrites === undefined
        ? command.beginComputePass({ label: "GI Merged-CWBVH-8 shadow query" }, 322)
        : command.gpu_encoder.beginComputePass({
            label: "GI Merged-CWBVH-8 shadow query",
            timestampWrites: options.timestampWrites
          });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(groups);
    pass.end();
  }
}
