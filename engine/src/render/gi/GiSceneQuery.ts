import { authoredMaterialProfileForOptics, AUTHORED_MATERIAL_PROFILE_WORDS } from "../../gpu/GpuAuthoredMaterialProfile.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease } from "../../gpu/VirtualGeometryResidency.js";
import {
  buildQueryHeaderInitWords,
  buildQueryWaveArgsInitWords,
  computeQueryArenaLayout,
  QUERY_CONTINUATION_BYTES,
  QUERY_HEADER_BYTES,
  QUERY_KIND,
  QUERY_MAX_WAVES_DEFAULT,
  QUERY_SPILL_ENTRY_BYTES,
  type QueryArenaLayout
} from "../../gpu/QueryQueueAbi.js";
import {
  GI_CWBVH8_LDS_STACK_DEPTH,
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
import type { GiInlineShadowAlphaBatch } from "./GiInlineShadowAlphaBatch.js";
import type { ActiveCoverageMaterials } from "../WorldSceneQuery.js";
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

export interface GiSceneQueryStackOptions {
  /** Override finite LDS BLAS stack depth (default 16; K08 tests narrow stack e.g. 1..2). */
  readonly stackDepth?: number;
  /** Maximum multi-wave continuation waves (default 8; set 1 for overflow negative control). */
  readonly maxWaves?: number;
  /** Optional cap on continuation items per wave (for overflow negative control). */
  readonly maxContinuationCapacity?: number;
  /** Optional cap on global spill stack entries (for overflow negative control). */
  readonly maxSpillCapacity?: number;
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

interface TracePipelinePair {
  readonly wave0: GPUComputePipeline;
  readonly cont: GPUComputePipeline | null;
  readonly multiWave: boolean;
}

interface BaseQueryPipelines {
  readonly refitCwbvh8: GPUComputePipeline;
  readonly buildTop: GPUComputePipeline | null;
  readonly lbvh: LbvhPipelines | null;
  readonly traceCached: TracePipelinePair | null;
}

interface SortedTracePipelines {
  readonly sort: SortPipelines;
  readonly traceCachedSorted: GPUComputePipeline;
  readonly multiWave: boolean;
}

interface BankPipelines {
  readonly buildTriangles: GPUComputePipeline | null;
  readonly traceUncached: TracePipelinePair | null;
  readonly resolveAttributes: GPUComputePipeline | null;
}

interface ShadowPipelines {
  readonly opaqueOmm: GPUComputePipeline;
  readonly full: GPUComputePipeline;
}

const refitPipelineCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
const fastTopPipelineCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
const lbvhPipelinesCache = new WeakMap<GPUDevice, Promise<LbvhPipelines>>();
const cachedTracePipelineCache = new WeakMap<GPUDevice, Map<number, Promise<TracePipelinePair | null>>>();
const sortedTracePipelinesCache = new WeakMap<GPUDevice, Map<number, Promise<SortedTracePipelines | null>>>();
const sortedTraceResolvedCache = new WeakMap<GPUDevice, Map<number, SortedTracePipelines>>();
const buildTrianglesCache = new WeakMap<GPUDevice, Map<number, Promise<GPUComputePipeline>>>();
const traceUncachedCache = new WeakMap<GPUDevice, Map<string, Promise<TracePipelinePair | null>>>();
const resolveAttributesCache = new WeakMap<GPUDevice, Map<number, Promise<GPUComputePipeline | null>>>();
const shadowPipelineCache = new WeakMap<GPUDevice, Promise<ShadowPipelines>>();

function compileRefitPipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  let pending = refitPipelineCache.get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label: "GI Merged-CWBVH-8 refit & quantize",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: GI_CWBVH8_REFIT_QUANTIZE_WGSL }),
            entryPoint: "gi_cwbvh8_refit_quantize"
          }
        }),
      "GI Merged-CWBVH-8 refit & quantize",
      priority
    );
    refitPipelineCache.set(device, pending);
    void pending.catch(() => {
      refitPipelineCache.delete(device);
    });
  }
  return pending;
}

function compileFastTopPipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  let pending = fastTopPipelineCache.get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label: "GI instance index",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: GI_SCENE_TOP_LEVEL_WGSL }),
            entryPoint: "gi_build_top"
          }
        }),
      "GI instance index",
      priority
    );
    fastTopPipelineCache.set(device, pending);
    void pending.catch(() => {
      fastTopPipelineCache.delete(device);
    });
  }
  return pending;
}

function compileLbvhPipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<LbvhPipelines> {
  let pending = lbvhPipelinesCache.get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (descriptor: GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label, priority);
    pending = Promise.all([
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
    ]).then(([morton, histogram, prefix, scatter, writeLeaves, refitLevel]): LbvhPipelines => ({
      morton,
      histogram,
      prefix,
      scatter,
      writeLeaves,
      refitLevel
    }));
    lbvhPipelinesCache.set(device, pending);
    void pending.catch(() => {
      lbvhPipelinesCache.delete(device);
    });
  }
  return pending;
}

function compileCachedTracePipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal,
  stackDepth = GI_CWBVH8_LDS_STACK_DEPTH
): Promise<TracePipelinePair | null> {
  if (device.limits.maxStorageBuffersPerShaderStage < 13) {
    return Promise.resolve(null);
  }
  const multiWave = device.limits.maxStorageBuffersPerShaderStage >= 15;
  let byDepth = cachedTracePipelineCache.get(device);
  if (byDepth === undefined) {
    byDepth = new Map();
    cachedTracePipelineCache.set(device, byDepth);
  }
  let pending = byDepth.get(stackDepth);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const suffix = stackDepth === GI_CWBVH8_LDS_STACK_DEPTH ? "" : ` s${stackDepth}`;
    const module = device.createShaderModule({
      label: `GI Merged-CWBVH-8 trace (cached${suffix})`,
      code: giCwbvh8TraceWgsl(true, 1, false, stackDepth, multiWave)
    });
    const wave0Job = compile.run(
      () =>
        device.createComputePipelineAsync({
          label: `GI Merged-CWBVH-8 trace (cached 36 B${suffix})`,
          layout: "auto",
          compute: { module, entryPoint: "gi_cwbvh8_trace" }
        }),
      `GI Merged-CWBVH-8 trace (cached 36 B${suffix})`,
      priority
    );
    const contJob = multiWave
      ? compile.run(
          () =>
            device.createComputePipelineAsync({
              label: `GI Merged-CWBVH-8 trace continue (cached 36 B${suffix})`,
              layout: "auto",
              compute: { module, entryPoint: "gi_cwbvh8_trace_continue" }
            }),
          `GI Merged-CWBVH-8 trace continue (cached 36 B${suffix})`,
          priority
        )
      : Promise.resolve(null);
    pending = Promise.all([wave0Job, contJob]).then(([wave0, cont]): TracePipelinePair => ({
      wave0,
      cont,
      multiWave
    }));
    byDepth.set(stackDepth, pending);
    const mapRef = byDepth;
    void pending.catch(() => {
      mapRef.delete(stackDepth);
    });
  }
  return pending;
}

function compileSortedTracePipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal,
  stackDepth = GI_CWBVH8_LDS_STACK_DEPTH
): Promise<SortedTracePipelines | null> {
  if (device.limits.maxStorageBuffersPerShaderStage < 14) {
    return Promise.resolve(null);
  }
  const multiWave = device.limits.maxStorageBuffersPerShaderStage >= 16;
  let byDepth = sortedTracePipelinesCache.get(device);
  if (byDepth === undefined) {
    byDepth = new Map();
    sortedTracePipelinesCache.set(device, byDepth);
  }
  let pending = byDepth.get(stackDepth);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (descriptor: GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor), descriptor.label, priority);
    const sortModule = device.createShaderModule({
      label: "GI Merged-CWBVH-8 64-bin ray sort",
      code: GI_CWBVH8_SORT_RAYS_WGSL
    });
    const suffix = stackDepth === GI_CWBVH8_LDS_STACK_DEPTH ? "" : ` s${stackDepth}`;
    pending = Promise.all([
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
      }),
      run({
        label: `GI Merged-CWBVH-8 trace (cached 36 B sorted${suffix})`,
        layout: "auto",
        compute: {
          module: device.createShaderModule({
            label: `GI Merged-CWBVH-8 trace (cached sorted${suffix})`,
            code: giCwbvh8TraceWgsl(true, 1, true, stackDepth, multiWave)
          }),
          entryPoint: "gi_cwbvh8_trace"
        }
      })
    ]).then(([hist, prefix, scatter, traceCachedSorted]): SortedTracePipelines => {
      const resolved: SortedTracePipelines = {
        sort: { hist, prefix, scatter },
        traceCachedSorted,
        multiWave
      };
      let resMap = sortedTraceResolvedCache.get(device);
      if (resMap === undefined) {
        resMap = new Map();
        sortedTraceResolvedCache.set(device, resMap);
      }
      resMap.set(stackDepth, resolved);
      return resolved;
    });
    byDepth.set(stackDepth, pending);
    const mapRef = byDepth;
    void pending.catch(() => {
      mapRef.delete(stackDepth);
    });
  }
  return pending;
}

function compileBuildTrianglesPipeline(
  device: GPUDevice,
  bankCount: number,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  let map = buildTrianglesCache.get(device);
  if (!map) {
    map = new Map();
    buildTrianglesCache.set(device, map);
  }
  let pending = map.get(bankCount);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const label = `GI CWBVH-8 build 36 B triangles (${bankCount}b)`;
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: giCwbvh8BuildTrianglesWgsl(bankCount) }),
            entryPoint: "gi_cwbvh8_build_triangles"
          }
        }),
      label,
      priority
    );
    map.set(bankCount, pending);
    void pending.catch(() => {
      map!.delete(bankCount);
    });
  }
  return pending;
}

function compileUncachedTracePipeline(
  device: GPUDevice,
  bankCount: number,
  priority = PipelineCompilationPriority.Normal,
  stackDepth = GI_CWBVH8_LDS_STACK_DEPTH
): Promise<TracePipelinePair | null> {
  if (device.limits.maxStorageBuffersPerShaderStage < 11 + bankCount) {
    return Promise.resolve(null);
  }
  const multiWave = device.limits.maxStorageBuffersPerShaderStage >= 13 + bankCount;
  let map = traceUncachedCache.get(device);
  if (!map) {
    map = new Map();
    traceUncachedCache.set(device, map);
  }
  const key = `${bankCount}:${stackDepth}`;
  let pending = map.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const suffix = stackDepth === GI_CWBVH8_LDS_STACK_DEPTH ? "" : ` s${stackDepth}`;
    const label = `GI Merged-CWBVH-8 trace uncached (${bankCount}b${suffix})`;
    const module = device.createShaderModule({
      label,
      code: giCwbvh8TraceWgsl(false, bankCount, false, stackDepth, multiWave)
    });
    const wave0Job = compile.run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: "auto",
          compute: { module, entryPoint: "gi_cwbvh8_trace" }
        }),
      label,
      priority
    );
    const contJob = multiWave
      ? compile.run(
          () =>
            device.createComputePipelineAsync({
              label: `GI Merged-CWBVH-8 trace continue uncached (${bankCount}b${suffix})`,
              layout: "auto",
              compute: { module, entryPoint: "gi_cwbvh8_trace_continue" }
            }),
          `GI Merged-CWBVH-8 trace continue uncached (${bankCount}b${suffix})`,
          priority
        )
      : Promise.resolve(null);
    pending = Promise.all([wave0Job, contJob]).then(([wave0, cont]): TracePipelinePair => ({
      wave0,
      cont,
      multiWave
    }));
    map.set(key, pending);
    const mapRef = map;
    void pending.catch(() => {
      mapRef.delete(key);
    });
  }
  return pending;
}

function compileResolveAttributesPipeline(
  device: GPUDevice,
  bankCount: number,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline | null> {
  if (device.limits.maxStorageBuffersPerShaderStage < 4 + bankCount) {
    return Promise.resolve(null);
  }
  let map = resolveAttributesCache.get(device);
  if (!map) {
    map = new Map();
    resolveAttributesCache.set(device, map);
  }
  let pending = map.get(bankCount);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const label = `GI CWBVH-8 post-hit resolve attributes (${bankCount}b)`;
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: giCwbvh8ResolveAttributesWgsl(bankCount) }),
            entryPoint: "gi_cwbvh8_resolve_attributes"
          }
        }),
      label,
      priority
    );
    map.set(bankCount, pending);
    void pending.catch(() => {
      map!.delete(bankCount);
    });
  }
  return pending;
}

function compileQueryPipelines(
  device: GPUDevice,
  bankCount: number,
  options: Readonly<{
    readonly useLbvh: boolean;
    readonly canCache: boolean;
    readonly needTrace?: boolean;
    readonly priority?: PipelineCompilationPriority;
    readonly stackDepth?: number;
  }>
): Promise<readonly [BaseQueryPipelines, BankPipelines]> {
  const priority = options.priority ?? PipelineCompilationPriority.Normal;
  const needTrace = options.needTrace !== false;
  const stackDepth = options.stackDepth ?? GI_CWBVH8_LDS_STACK_DEPTH;
  return Promise.all([
    compileRefitPipeline(device, priority),
    options.useLbvh ? Promise.resolve(null) : compileFastTopPipeline(device, priority),
    options.useLbvh ? compileLbvhPipelines(device, priority) : Promise.resolve(null),
    options.canCache && needTrace ? compileCachedTracePipeline(device, priority, stackDepth) : Promise.resolve(null),
    options.canCache ? compileBuildTrianglesPipeline(device, bankCount, priority) : Promise.resolve(null),
    !options.canCache && needTrace
      ? compileUncachedTracePipeline(device, bankCount, priority, stackDepth)
      : Promise.resolve(null),
    compileResolveAttributesPipeline(device, bankCount, priority)
  ]).then(([refitCwbvh8, buildTop, lbvh, traceCached, buildTriangles, traceUncached, resolveAttributes]) => [
    { refitCwbvh8, buildTop, lbvh, traceCached },
    { buildTriangles, traceUncached, resolveAttributes }
  ] as const);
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

interface CoreMetaSnapshot {
  optics: GPUBuffer;
  omm: GPUBuffer;
  readonly arena: GPUBuffer;
  readonly offsets: Uint32Array;
  readonly layoutBytes:number;
  readonly staticSources:readonly GPUBuffer[];
  dynamicSources:readonly GPUBuffer[];
  readonly configs: Map<boolean, GPUBuffer>;
  readonly shadowGroups: Map<GPUBindGroupLayout, Map<boolean, GPUBindGroup>>;
  readonly shadeGroups: Map<GPUBindGroupLayout, Map<boolean, GPUBindGroup>>;
  revision: number;
  opticsEpoch: number;
  ommEpoch: number;
  lastCommand: GPUCommandContext | null;
}

type CoreMetaOverrides = {
  readonly ommWords?: GPUBuffer;
  readonly optics?: GPUBuffer;
  readonly smoothNormals?: boolean;
  readonly opticsEpoch?: number;
  readonly ommEpoch?: number;
};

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
  /** The world publishes this command's single Native coverage batch. No
   * consumer may reuse a different command's materials or acceleration epoch. */
  private readonly inlineAlphaProviders = new WeakMap<GPUCommandContext, (lanes: number) => GiInlineShadowAlphaBatch | null>();
  private readonly inlineAlphaMaterials = new WeakMap<GPUCommandContext, ActiveCoverageMaterials>();

  registerInlineShadowAlpha(command: GPUCommandContext, coverage: ActiveCoverageMaterials,
    provider: (lanes: number) => GiInlineShadowAlphaBatch | null): void {
    this.inlineAlphaProviders.set(command, provider);
    this.inlineAlphaMaterials.set(command, coverage);
  }

  resolveInlineShadowAlpha(command: GPUCommandContext, wantedLanes: number): {
    readonly batch: GiInlineShadowAlphaBatch;
    readonly coverage: ActiveCoverageMaterials;
    readonly feedback: GPUBuffer | undefined;
  } | null {
    const coverage = this.inlineAlphaMaterials.get(command);
    const provider = this.inlineAlphaProviders.get(command);
    if (coverage === undefined || provider === undefined || command.closed || !this.leasesValid ||
      !coverage.materials.valid || !coverage.materials.lease.isCurrent(command)) return null;
    const batch = provider(wantedLanes);
    if (batch === null || !batch.valid || batch.capacity > coverage.materials.capacity) return null;
    const feedback = coverage.acquireVtQueryFeedback(command);
    if ((coverage.materials.coverageVirtual && feedback === undefined) || !batch.prepare(command,this)) return null;
    return { batch, coverage, feedback };
  }

  private readonly directories: GPUBuffer;
  private readonly cwbvh8Nodes: GPUBuffer;
  private readonly cwbvh8Leaves: GPUBuffer;
  private readonly assets: GPUBuffer;
  private readonly instanceCwbvh: GPUBuffer;
  private readonly limits: GPUBuffer;
  private readonly empty: GPUBuffer;
  private readonly emptyShadowOptics: GPUBuffer;
  private readonly top: GPUBuffer;
  private readonly topResources: GPUBindGroup | null;
  private readonly refitResources: GPUBindGroup;
  private readonly triangleCache: GPUBuffer | null;
  private readonly triangleOrig: GPUBuffer | null;
  private readonly triangleNormals: GPUBuffer | null;
  private readonly physToOrdinal: GPUBuffer;
  private readonly physToOrdinalCount: number;
  private readonly triangleBuild: { readonly group: GPUBindGroup; readonly groups: number } | null;
  private readonly coreMetaSnapshots: CoreMetaSnapshot[] = [];
  private coreMetaRevision = 0;
  private coreMetaCommand: GPUCommandContext | null = null;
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
  private readonly attrBindGroupCache: {
    readonly rays: GPUBuffer;
    readonly hits: GPUBuffer;
    readonly rayOffset: number;
    readonly raySize: number;
    readonly hitOffset: number;
    readonly hitSize: number;
    readonly group: GPUBindGroup;
  }[] = [];
  private buildCommand: GPUCommandContext | null = null;
  private topBuildCommand: GPUCommandContext | null = null;
  private built = false;
  private topDirty = true;
  private readonly leaseAddressEpoch: number;
  private readonly stackDepth: number;
  private readonly maxWaves: number;
  private readonly stackOptions?: GiSceneQueryStackOptions;
  private standaloneTraceCached: TracePipelinePair | null;
  private standaloneTraceUncached: TracePipelinePair | null;
  private standaloneTracePending: Promise<void> | null = null;
  private multiWaveLayout: QueryArenaLayout | null = null;
  private multiWaveArena: GPUBuffer | null = null;
  private multiWaveArgs: readonly [GPUBuffer, GPUBuffer] | null = null;
  private multiWaveUniforms: readonly GPUBuffer[] = [];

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
    accountingOwner = "WorldSceneQuery",
    stackOptions?: GiSceneQueryStackOptions
  ) {
    super(device, accountingOwner, maximumBytes, accounting);
    this.stackOptions = stackOptions;
    this.stackDepth = Math.max(1, Math.min(64, Math.floor(stackOptions?.stackDepth ?? GI_CWBVH8_LDS_STACK_DEPTH)));
    this.maxWaves = Math.max(1, Math.min(16, Math.floor(stackOptions?.maxWaves ?? QUERY_MAX_WAVES_DEFAULT)));
    this.standaloneTraceCached = basePipelines.traceCached;
    this.standaloneTraceUncached = bankPipelines.traceUncached;
    let addrHash = 2166136261 >>> 0;
    for (let i = 0; i < leases.length; i++) {
      const lease = leases[i]!;
      addrHash = Math.imul(addrHash ^ (lease.productTableSlot >>> 0), 16777619) >>> 0;
      addrHash = Math.imul(addrHash ^ (lease.productGeneration >>> 0), 16777619) >>> 0;
      addrHash = Math.imul(addrHash ^ (lease.assetReferenceBegin >>> 0), 16777619) >>> 0;
    }
    this.leaseAddressEpoch = addrHash;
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

      this.topResources =
        this.lbvhScratch === null && basePipelines.buildTop !== null
          ? device.createBindGroup({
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
            })
          : null;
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
        bankPipelines.buildTriangles !== null &&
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
          layout: bankPipelines.buildTriangles!.getBindGroupLayout(0),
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
    cacheTriangles = true,
    _wide = true,
    priority = PipelineCompilationPriority.Background,
    bankCount = 1,
    options?: Readonly<{ readonly instanceCount?: number }>
  ): Promise<void> {
    const minStorage = 6 + bankCount;
    if (device.limits.maxStorageBuffersPerShaderStage < minStorage) {
      return Promise.resolve();
    }
    const jobs: Promise<unknown>[] = [
      compileRefitPipeline(device, priority),
      compileResolveAttributesPipeline(device, bankCount, priority),
      ...(cacheTriangles
        ? [
            compileBuildTrianglesPipeline(device, bankCount, priority),
            compileCachedTracePipeline(device, priority)
          ]
        : [compileUncachedTracePipeline(device, bankCount, priority)])
    ];
    if (options?.instanceCount !== undefined) {
      const leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, Math.min(GI_SCENE_INSTANCE_LIMIT, options.instanceCount))));
      jobs.push(
        leafCount > GI_SCENE_FAST_TOP_LIMIT
          ? compileLbvhPipelines(device, priority)
          : compileFastTopPipeline(device, priority)
      );
    }
    return Promise.all(jobs).then(() => undefined);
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
    accountingOwner = "WorldSceneQuery",
    needStandaloneTrace = true,
    stackOptions?: GiSceneQueryStackOptions
  ): Promise<GiSceneQuery> {
    const banks = leases[0]?.banks;
    const bankCount = banks?.length ?? 0;
    const minStorage = needStandaloneTrace ? 10 + bankCount : 6 + bankCount;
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
    const leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, Math.min(GI_SCENE_INSTANCE_LIMIT, source.count))));
    const useLbvh = leafCount > GI_SCENE_FAST_TOP_LIMIT;
    const maximumBinding = device.limits.maxStorageBufferBindingSize;
    const outerNodeCount = index.cwbvh8NodeCount;
    const outerLeafCount = index.cwbvh8LeafCount;
    const cacheBytes = Math.max(GI_CWBVH8_TRIANGLE_BYTES, index.primitives * GI_CWBVH8_TRIANGLE_BYTES);
    const origBytes = Math.max(16, index.primitives * 4);
    const normBytes = Math.max(16, index.primitives * 12);
    const instCwbvhBytes = Math.max(16, source.count * 16);
    const lbvhBytes = useLbvh ? leafCount * 16 + Math.ceil(leafCount / 256) * 1024 + 512 : 0;
    const estBase =
      alignedAllocBytes(index.directoryBytes) +
      alignedAllocBytes(outerLeafCount * 32) +
      alignedAllocBytes(outerNodeCount * 32) +
      alignedAllocBytes(index.order.byteLength) +
      alignedAllocBytes((2 + index.copies.length * 3) * 4) +
      alignedAllocBytes(index.assetWords.byteLength) +
      alignedAllocBytes(instCwbvhBytes) +
      alignedAllocBytes(leafCount * 64) +
      lbvhBytes +
      alignedAllocBytes(index.nodeWords.byteLength) +
      alignedAllocBytes(index.leafWords.byteLength) +
      4096;
    const canCache =
      cacheTriangles &&
      outerLeafCount > 0 &&
      outerLeafCount <= device.limits.maxComputeWorkgroupsPerDimension &&
      Math.max(cacheBytes, Math.max(origBytes, normBytes)) <= maximumBinding &&
      estBase + alignedAllocBytes(cacheBytes) + alignedAllocBytes(origBytes) + alignedAllocBytes(normBytes) + 16 <=
        maximumBytes;
    const stackDepth = Math.max(1, Math.min(64, Math.floor(stackOptions?.stackDepth ?? GI_CWBVH8_LDS_STACK_DEPTH)));
    const [basePipelines, bankPipelines] = await compileQueryPipelines(device, bankCount, {
      useLbvh,
      canCache,
      needTrace: needStandaloneTrace,
      stackDepth
    });
    return new GiSceneQuery(
      device,
      basePipelines,
      bankPipelines,
      source,
      leases,
      maximumBytes,
      distance,
      accounting,
      canCache,
      wide,
      domain,
      index,
      accountingOwner,
      stackOptions
    );
  }

  /** Multi-wave QueryHeader arena buffer (first `queryHeaderWaveCount * 64` bytes hold `QueryHeader[0..maxWaves-1]`). */
  get queryHeadersBuffer(): GPUBuffer | null {
    return this.multiWaveArena;
  }

  /** Number of waves tracked in `queryHeadersBuffer`. */
  get queryHeaderWaveCount(): number {
    return this.multiWaveLayout?.maxWaves ?? 0;
  }

  /** Configured finite LDS BLAS stack depth for standalone `encode()`. */
  get configuredStackDepth(): number {
    return this.stackDepth;
  }

  /** Whether every retained geometry lease backing this query is still valid in its product publication. */
  get leasesValid(): boolean {
    for (let i = 0; i < this.leases.length; i++) {
      if (!this.leases[i]!.valid) {
        return false;
      }
    }
    return true;
  }

  /** Deterministic address-epoch fingerprint derived from retained `(productTableSlot, productGeneration, assetReferenceBegin)` tuples. */
  get addressEpoch(): number {
    return this.leaseAddressEpoch;
  }

  /** Whether standalone `encode()` trace pipelines are prepared for this query's cached/uncached mode. */
  get standaloneTraceReady(): boolean {
    return this.triangleCache !== null
      ? this.standaloneTraceCached !== null
      : this.standaloneTraceUncached !== null;
  }

  /** Lazily prepares standalone `encode()` trace pipelines when a query originally created for inline-only consumers gains a standalone consumer (e.g. GI toggle OFF -> ON). */
  ensureStandaloneTrace(priority = PipelineCompilationPriority.Normal): Promise<void> {
    if (this.standaloneTraceReady) {
      return Promise.resolve();
    }
    if (this.standaloneTracePending !== null) {
      return this.standaloneTracePending;
    }
    const useCache = this.triangleCache !== null;
    const bankCount = this.leases[0]?.banks.length ?? 1;
    const task = (
      useCache
        ? compileCachedTracePipeline(this.device, priority, this.stackDepth).then((pipe) => {
            if (pipe !== null) {
              this.standaloneTraceCached = pipe;
            }
          })
        : compileUncachedTracePipeline(this.device, bankCount, priority, this.stackDepth).then((pipe) => {
            if (pipe !== null) {
              this.standaloneTraceUncached = pipe;
            }
          })
    ).finally(() => {
      if (this.standaloneTracePending === task) {
        this.standaloneTracePending = null;
      }
    });
    this.standaloneTracePending = task;
    return task;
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
    this.coreMetaRevision++;
    this.topBuildCommand = null;
  }

  private ensureMultiWaveBuffers(rayCount: number): QueryArenaLayout {
    const desiredCont =
      this.stackOptions?.maxContinuationCapacity !== undefined
        ? Math.max(0, Math.floor(this.stackOptions.maxContinuationCapacity))
        : Math.min(Math.max(rayCount, 64), 16384);
    const perContSpill = Math.max(2, this.stackDepth + 1) * Math.max(1, this.maxWaves - 1);
    const desiredSpill =
      this.stackOptions?.maxSpillCapacity !== undefined
        ? Math.max(0, Math.floor(this.stackOptions.maxSpillCapacity))
        : Math.min(Math.max(desiredCont * perContSpill, 256), 131072);

    if (
      this.multiWaveLayout !== null &&
      this.multiWaveArena !== null &&
      this.multiWaveArgs !== null &&
      this.multiWaveLayout.contCapacity >= desiredCont &&
      this.multiWaveLayout.spillCapacity >= desiredSpill
    ) {
      return this.multiWaveLayout;
    }

    const argsSlots = Math.max(1, Math.ceil(this.maxWaves / 2));
    const argsBytes = alignedAllocBytes(argsSlots * 16);
    const uniformsBytes = this.multiWaveUniforms.length === this.maxWaves ? 0 : this.maxWaves * 16;
    const argsNeed = this.multiWaveArgs === null ? argsBytes * 2 : 0;
    const fixedHeaderBytes = alignedAllocBytes(this.maxWaves * QUERY_HEADER_BYTES);
    const remainingForPayload = Math.max(
      0,
      this.maximumBytes - this.byteLength - fixedHeaderBytes - argsNeed - uniformsBytes
    );

    let contCap = desiredCont;
    let spillCap = desiredSpill;
    const perContTotal = QUERY_CONTINUATION_BYTES * 2;
    if (contCap * perContTotal + spillCap * QUERY_SPILL_ENTRY_BYTES > remainingForPayload) {
      if (this.stackOptions?.maxContinuationCapacity === undefined && this.stackOptions?.maxSpillCapacity === undefined) {
        const unitBytes = perContTotal + perContSpill * QUERY_SPILL_ENTRY_BYTES;
        contCap = Math.min(desiredCont, Math.floor(remainingForPayload / Math.max(unitBytes, 1)));
        spillCap = Math.min(desiredSpill, contCap * perContSpill);
      } else {
        // Explicit override (e.g. negative control): honor override within remaining budget.
        contCap = Math.min(contCap, Math.floor(remainingForPayload / Math.max(perContTotal, 1)));
        const leftAfterCont = Math.max(0, remainingForPayload - contCap * perContTotal);
        spillCap = Math.min(spillCap, Math.floor(leftAfterCont / QUERY_SPILL_ENTRY_BYTES));
      }
    }

    const layout = computeQueryArenaLayout(contCap, spillCap, this.maxWaves);
    const arenaUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const argsUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST;
    const totalNeeded = alignedAllocBytes(layout.totalBytes) + argsNeed + uniformsBytes;
    const withinBudget = this.byteLength + totalNeeded <= this.maximumBytes;
    const allocBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      if (withinBudget) {
        return this.allocate(label, size, usage);
      }
      // Synthetic micro-budget tests (e.g. 4 KiB) still need valid @group(1) QueryHeader buffers.
      const buf = this.device.createBuffer({ label: `${this.owner} ${label}`, size: alignedAllocBytes(size), usage });
      this.releases.push(() => buf.destroy());
      return buf;
    };

    this.multiWaveArena = allocBuf("CWBVH-8 QueryHeader + continuation arena", layout.totalBytes, arenaUsage);
    if (this.multiWaveArgs === null) {
      this.multiWaveArgs = [
        allocBuf("CWBVH-8 multi-wave indirect args A", layout.argsBankBytes, argsUsage),
        allocBuf("CWBVH-8 multi-wave indirect args B", layout.argsBankBytes, argsUsage)
      ];
    }
    if (this.multiWaveUniforms.length !== this.maxWaves) {
      const uniforms: GPUBuffer[] = [];
      for (let w = 0; w < this.maxWaves; w++) {
        const u = allocBuf(`CWBVH-8 wave ${w} cfg`, 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        const nextArgsSlotWord = ((w + 1) >>> 1) * 4;
        this.device.queue.writeBuffer(
          u,
          0,
          Uint32Array.of(w, this.maxWaves, layout.spillWordOffset, nextArgsSlotWord)
        );
        uniforms.push(u);
      }
      this.multiWaveUniforms = uniforms;
    }
    this.multiWaveLayout = layout;
    return layout;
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
      pass.setPipeline(this.basePipelines.buildTop!);
      pass.setBindGroup(0, this.topResources!);
      pass.dispatchWorkgroups(1);
      pass.end();
      return;
    }
    const lbvh = this.basePipelines.lbvh!;
    const s = this.lbvhScratch;
    const groups = Math.ceil(this.leafCount / 256);
    const pass = beginNativeComputePass(command, 357, { label: "GI LBVH top-level build" });
    pass.setPipeline(lbvh.morton);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: lbvh.morton.getBindGroupLayout(0),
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
      pass.setPipeline(lbvh.histogram);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: lbvh.histogram.getBindGroupLayout(0),
          entries: [inK, s.blockHist, u].map((buffer, binding) => ({ binding, resource: { buffer } }))
        })
      );
      pass.dispatchWorkgroups(groups);

      pass.setPipeline(lbvh.prefix);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: lbvh.prefix.getBindGroupLayout(0),
          entries: [s.blockHist, u].map((buffer, binding) => ({ binding, resource: { buffer } }))
        })
      );
      pass.dispatchWorkgroups(1);

      pass.setPipeline(lbvh.scatter);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: lbvh.scatter.getBindGroupLayout(0),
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

    pass.setPipeline(lbvh.writeLeaves);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: lbvh.writeLeaves.getBindGroupLayout(0),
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

    pass.setPipeline(lbvh.refitLevel);
    for (const lvl of s.levelUniforms) {
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: lbvh.refitLevel.getBindGroupLayout(0),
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
    this.coreMetaRevision++;
    this.encodeTopLevelBuild(command);
    if (needInitial) {
      const pass = beginNativeComputePass(command, 357, { label: "GI Merged-CWBVH-8 refit & quantize" });
      pass.setPipeline(this.basePipelines.refitCwbvh8);
      pass.setBindGroup(0, this.refitResources);
      pass.dispatchWorkgroups(1);
      pass.end();
      if (this.triangleBuild !== null) {
        const build = beginNativeComputePass(command, 357, { label: "GI CWBVH-8 decode & micro-leaf build" });
        build.setPipeline(this.bankPipelines.buildTriangles!);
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
        this.coreMetaRevision++;
      },
      failed: () => {
        if (needInitial) {
          this.buildCommand = null;
        }
        if (this.topBuildCommand === command) {
          this.topBuildCommand = null;
        }
        this.topDirty = true;
        this.coreMetaRevision++;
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
    const tracePair = useCache ? this.standaloneTraceCached : this.standaloneTraceUncached;
    if (tracePair === null) {
      throw new Error("Full GI trace requires maxStorageBuffersPerShaderStage >= 11 + bankCount");
    }
    const wantSorted =
      useCache &&
      indirectDispatch === undefined &&
      count >= GI_CWBVH8_SORT_THRESHOLD &&
      this.ensureSortBuffers(count);
    let sortedPipelines: SortedTracePipelines | undefined;
    if (wantSorted) {
      sortedPipelines = sortedTraceResolvedCache.get(this.device)?.get(this.stackDepth);
      if (sortedPipelines === undefined) {
        void compileSortedTracePipelines(this.device, PipelineCompilationPriority.Normal, this.stackDepth).catch(
          () => undefined
        );
      }
    }
    const useSorted =
      wantSorted &&
      sortedPipelines !== undefined &&
      sortedPipelines.multiWave === tracePair.multiWave;

    const useMultiWave = tracePair.multiWave;
    let multiWaveLayout: QueryArenaLayout | null = null;
    if (useMultiWave) {
      multiWaveLayout = this.ensureMultiWaveBuffers(count);
      const headerInit = buildQueryHeaderInitWords(multiWaveLayout, {
        kind: QUERY_KIND.CLOSEST_HIT,
        layoutEpoch: this.leaseAddressEpoch,
        wave0Count: count,
        indirectWave0: indirectDispatch !== undefined
      });
      const argsInit = buildQueryWaveArgsInitWords(multiWaveLayout);
      const headerSlice = command.allocateStagingSlice(headerInit);
      command.copyBufferToBuffer(
        headerSlice.buffer,
        headerSlice.offset,
        this.multiWaveArena!,
        0,
        headerInit.byteLength
      );
      const args0Slice = command.allocateStagingSlice(argsInit);
      command.copyBufferToBuffer(
        args0Slice.buffer,
        args0Slice.offset,
        this.multiWaveArgs![0],
        0,
        argsInit.byteLength
      );
      const args1Slice = command.allocateStagingSlice(argsInit);
      command.copyBufferToBuffer(
        args1Slice.buffer,
        args1Slice.offset,
        this.multiWaveArgs![1],
        0,
        argsInit.byteLength
      );
    }

    const bankEntries: GPUBindGroupEntry[] = this.leases[0]!.banks.map((buffer, binding) => ({
      binding,
      resource: { buffer }
    }));

    if (useSorted) {
      const sortUniformSlice = command.allocateStagingSlice(new Uint32Array([count, groups, 0, 0]));
      command.copyBufferToBuffer(sortUniformSlice.buffer, sortUniformSlice.offset, this.sortUniform!, 0, 16);
      command.gpu_encoder.clearBuffer(this.sortBlockHist!, 0, GI_CWBVH8_SORT_BINS * 4);
    }

    const splitStages = stageTimestamps !== undefined;
    let pass = splitStages
      ? null
      : timestampWrites === undefined
        ? command.beginComputePass({ label: "GI Merged-CWBVH-8 query" }, 322)
        : command.gpu_encoder.beginComputePass({ label: "GI Merged-CWBVH-8 query", timestampWrites });

    if (useSorted && sortedPipelines !== undefined) {
      const sortPass = splitStages
        ? command.gpu_encoder.beginComputePass(
            stageTimestamps.sort !== undefined
              ? { label: "GI CWBVH-8 sort", timestampWrites: stageTimestamps.sort }
              : { label: "GI CWBVH-8 sort" }
          )
        : pass!;
      const histGroup = this.device.createBindGroup({
        layout: sortedPipelines.sort.hist.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: rays, offset: rayOffset, size: raySize } },
          { binding: 1, resource: { buffer: this.sortBlockHist! } },
          { binding: 3, resource: { buffer: this.sortUniform! } }
        ]
      });
      sortPass.setPipeline(sortedPipelines.sort.hist);
      sortPass.setBindGroup(0, histGroup);
      sortPass.dispatchWorkgroups(groups);

      const prefixGroup = this.device.createBindGroup({
        layout: sortedPipelines.sort.prefix.getBindGroupLayout(0),
        entries: [
          { binding: 1, resource: { buffer: this.sortBlockHist! } }
        ]
      });
      sortPass.setPipeline(sortedPipelines.sort.prefix);
      sortPass.setBindGroup(0, prefixGroup);
      sortPass.dispatchWorkgroups(1);

      const scatterGroup = this.device.createBindGroup({
        layout: sortedPipelines.sort.scatter.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: rays, offset: rayOffset, size: raySize } },
          { binding: 1, resource: { buffer: this.sortBlockHist! } },
          { binding: 2, resource: { buffer: this.sortIndices! } },
          { binding: 3, resource: { buffer: this.sortUniform! } }
        ]
      });
      sortPass.setPipeline(sortedPipelines.sort.scatter);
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
    const tracePipeline = useSorted && sortedPipelines !== undefined
      ? sortedPipelines.traceCachedSorted
      : tracePair.wave0;
    const baseTraceEntries: GPUBindGroupEntry[] = [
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
      ...(useCache
        ? [
            { binding: 17, resource: { buffer: this.triangleCache! } },
            { binding: 18, resource: { buffer: this.triangleOrig! } }
          ]
        : []),
      { binding: 19, resource: { buffer: this.domainBuffer } }
    ];
    const wave0Entries: GPUBindGroupEntry[] = useSorted
      ? [...baseTraceEntries, { binding: 16, resource: { buffer: this.sortIndices! } }]
      : baseTraceEntries;
    tracePass.setPipeline(tracePipeline);
    tracePass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: tracePipeline.getBindGroupLayout(0),
        entries: wave0Entries
      })
    );
    if (useMultiWave && multiWaveLayout !== null) {
      tracePass.setBindGroup(
        1,
        this.device.createBindGroup({
          layout: tracePipeline.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: { buffer: this.multiWaveArena! } },
            { binding: 1, resource: { buffer: this.multiWaveArgs![1] } },
            { binding: 2, resource: { buffer: this.multiWaveUniforms[0]! } }
          ]
        })
      );
    }
    if (indirectDispatch !== undefined) {
      tracePass.dispatchWorkgroupsIndirect(indirectDispatch, queryIndirectOffset);
    } else {
      tracePass.dispatchWorkgroups(groups);
    }

    if (useMultiWave && multiWaveLayout !== null && tracePair.cont !== null && multiWaveLayout.maxWaves > 1) {
      const contPipe = tracePair.cont;
      const contGroup0 = this.device.createBindGroup({
        layout: contPipe.getBindGroupLayout(0),
        entries: baseTraceEntries
      });
      tracePass.setPipeline(contPipe);
      tracePass.setBindGroup(0, contGroup0);
      for (let w = 1; w < multiWaveLayout.maxWaves; w++) {
        const readBank = (w & 1) as 0 | 1;
        const writeBank = ((w + 1) & 1) as 0 | 1;
        const readSlotOffset = (w >>> 1) * 16;
        tracePass.setBindGroup(
          1,
          this.device.createBindGroup({
            layout: contPipe.getBindGroupLayout(1),
            entries: [
              { binding: 0, resource: { buffer: this.multiWaveArena! } },
              { binding: 1, resource: { buffer: this.multiWaveArgs![writeBank] } },
              { binding: 2, resource: { buffer: this.multiWaveUniforms[w]! } }
            ]
          })
        );
        tracePass.dispatchWorkgroupsIndirect(this.multiWaveArgs![readBank], readSlotOffset);
      }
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
    this.encodeHitAttributes(command, rays, hits, count, resolvePass, rayOffset, hitOffset, indirectDispatch, queryIndirectOffset);
    resolvePass.end();
  }

  /** Resolves hits against this query's retained directory and geometry, without tracing again. */
  encodeHitAttributes(
    command: GPUCommandContext,
    rays: GPUBuffer,
    hits: GPUBuffer,
    count: number,
    pass: GPUComputePassEncoder,
    rayOffset = 0,
    hitOffset = 0,
    indirectDispatch?: GPUBuffer,
    indirectOffset = 0
  ): void {
    if (count === 0) {
      return;
    }
    const raySize = count * GI_SCENE_RAY_BYTES;
    const hitSize = count * GI_SCENE_HIT_BYTES;
    const groups = Math.ceil(count / GI_CWBVH8_WORKGROUP);
    if (!Number.isSafeInteger(count) || count < 0 ||
        rayOffset + raySize > rays.size || hitOffset + hitSize > hits.size ||
        groups > this.device.limits.maxComputeWorkgroupsPerDimension || this.leases.some(lease => !lease.valid)) {
      throw new RangeError("Attribute resolution exceeds its retained geometry or buffer range");
    }
    const pipeline = this.bankPipelines.resolveAttributes;
    if (pipeline === null) {
      throw new Error("Post-hit attribute resolution requires maxStorageBuffersPerShaderStage >= 4 + bankCount");
    }
    this.observe(command);
    let attrGroup: GPUBindGroup | undefined;
    for (let i = 0; i < this.attrBindGroupCache.length; i++) {
      const entry = this.attrBindGroupCache[i]!;
      if (
        entry.rays === rays &&
        entry.hits === hits &&
        entry.rayOffset === rayOffset &&
        entry.raySize === raySize &&
        entry.hitOffset === hitOffset &&
        entry.hitSize === hitSize
      ) {
        attrGroup = entry.group;
        break;
      }
    }
    if (attrGroup === undefined) {
      attrGroup = this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          ...this.leases[0]!.banks.map((buffer, binding) => ({ binding, resource: { buffer } })),
          { binding: 4, resource: { buffer: this.directories } },
          { binding: 5, resource: { buffer: this.source.records } },
          { binding: 6, resource: { buffer: rays, offset: rayOffset, size: raySize } },
          { binding: 7, resource: { buffer: hits, offset: hitOffset, size: hitSize } }
        ]
      });
      if (this.attrBindGroupCache.length >= 8) {
        this.attrBindGroupCache.shift();
      }
      this.attrBindGroupCache.push({ rays, hits, rayOffset, raySize, hitOffset, hitSize, group: attrGroup });
    }
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, attrGroup);
    if (indirectDispatch !== undefined) {
      pass.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      pass.dispatchWorkgroups(groups);
    }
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
  private shadowHasAlphaTestedGeometry = false;
  private shadowHasAlphaTestedCasters = false;
  private shadowHasUnbackedAlphaTestedCasters = false;
  private shadowOpticsEpochValue = 0;
  private shadowOmmEpochValue = 0;

  /** Registers optional scene-level sparse N=3 SW-OMM words & transparent optics for inline shadow queries.
   * Supplying monotonic `opticsEpoch` / `ommEpoch` forces Core8 arena synchronization even when the same
   * GPUBuffer reference is updated in-place across frames. */
  setShadowResources(options: {
    readonly ommWords?: GPUBuffer | null;
    readonly optics?: GPUBuffer | null;
    readonly hasTransparentCasters?: boolean;
    readonly hasAlphaTestedGeometry?: boolean;
    readonly hasAlphaTestedCasters?: boolean;
    readonly hasUnbackedAlphaTestedCasters?: boolean;
    readonly opticsEpoch?: number;
    readonly ommEpoch?: number;
  }): void {
    const nextOmm = options.ommWords ?? null;
    const nextOptics = options.optics ?? null;
    if (options.opticsEpoch !== undefined) {
      this.shadowOpticsEpochValue = options.opticsEpoch;
    } else if (nextOptics !== this.shadowOpticsBuffer) {
      this.shadowOpticsEpochValue++;
    }
    if (options.ommEpoch !== undefined) {
      this.shadowOmmEpochValue = options.ommEpoch;
    } else if (nextOmm !== this.shadowOmmWords) {
      this.shadowOmmEpochValue++;
    }
    this.shadowOmmWords = nextOmm;
    this.shadowOpticsBuffer = nextOptics;
    this.shadowHasTransparentCasters = options.hasTransparentCasters === true;
    this.shadowHasAlphaTestedCasters = options.hasAlphaTestedCasters === true;
    this.shadowHasAlphaTestedGeometry = options.hasAlphaTestedGeometry ?? this.shadowHasAlphaTestedCasters;
    this.shadowHasUnbackedAlphaTestedCasters = options.hasUnbackedAlphaTestedCasters === true;
  }

  get shadowOpticsEpoch(): number {
    return this.shadowOpticsEpochValue;
  }

  get shadowOmmEpoch(): number {
    return this.shadowOmmEpochValue;
  }

  get hasTransparentShadowCasters(): boolean {
    return this.shadowHasTransparentCasters;
  }

  get hasAlphaOmmShadowCasters(): boolean {
    return this.shadowOmmWords !== null;
  }

  get hasAlphaTestedGeometry(): boolean {
    return this.shadowHasAlphaTestedGeometry;
  }

  get hasAlphaTestedShadowCasters(): boolean {
    return this.shadowHasAlphaTestedCasters;
  }

  get hasUnbackedAlphaTestedShadowCasters(): boolean {
    return this.shadowHasUnbackedAlphaTestedCasters;
  }

  private coreMetaLayoutMatches(item:CoreMetaSnapshot,sources:readonly GPUBuffer[],bytes:number):boolean {
    if(item.layoutBytes!==bytes||item.offsets.length!==sources.length||
      !item.staticSources.every((source,index)=>source===sources[index+6]))return false;
    let offset=0;for(let i=0;i<sources.length;i++){if(item.offsets[i]!==offset/4)return false;offset+=sources[i]!.size;}
    return true;
  }

  /** Authoritative check that Core8 merged meta arena & uniform config fit device binding and owner byte limits. */
  canEncodeCoreMeta(opticsOverride?: GPUBuffer | null, ommOverride?: GPUBuffer | null): boolean {
    if (!this.shadowInlineReady) {
      return false;
    }
    const optics = opticsOverride ?? this.shadowOpticsBuffer ?? this.emptyShadowOptics;
    const omm = ommOverride ?? this.shadowOmmWords ?? this.empty;
    const sources=[this.top,this.instanceCwbvh,this.source.sourceSnapshot,this.source.records,
      optics,omm,this.triangleOrig!,this.triangleNormals!,this.physToOrdinal];
    const authored=authoredMaterialProfileForOptics(optics);
    if(authored!==null)sources.push(authored);
    let bytes=0;for(const source of sources)bytes+=source.size;
    const current=this.coreMetaCommand;
    const reusable=this.coreMetaSnapshots.find(item=>this.coreMetaLayoutMatches(item,sources,bytes)&&
      (current===null||item.lastCommand!==current||
        // A current-encoder generation is reusable only if its registered
        // inputs/epochs are still exactly those requested.
        (item.optics===optics&&item.omm===omm&&item.optics=== (this.shadowOpticsBuffer??this.emptyShadowOptics)&&
          item.omm===(this.shadowOmmWords??this.empty)&&item.revision===this.coreMetaRevision&&
          item.opticsEpoch===this.shadowOpticsEpochValue&&item.ommEpoch===this.shadowOmmEpochValue&&
          item.dynamicSources.every((source,index)=>source===sources[index]))));
    if(reusable)return reusable.configs.size>=2||this.byteLength+80<=this.maximumBytes;
    return (
      bytes <= this.device.limits.maxStorageBufferBindingSize &&
      bytes <= this.device.limits.maxBufferSize &&
      this.byteLength + bytes + 160 <= this.maximumBytes
    );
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

  private prepareCoreMeta(command: GPUCommandContext, override?: CoreMetaOverrides): CoreMetaSnapshot | null {
    if (this.triangleCache === null || this.triangleOrig === null || this.triangleNormals === null) return null;
    if (this.coreMetaCommand !== null && this.coreMetaCommand !== command) {
      throw new Error("Core8 metadata has an unsubmitted producer");
    }
    this.observe(command);
    this.ensureTopLevelBuilt(command);
    const optics = override?.optics ?? this.shadowOpticsBuffer ?? this.emptyShadowOptics;
    const omm = override?.ommWords ?? this.shadowOmmWords ?? this.empty;
    const effectiveOpticsEpoch = override?.opticsEpoch ??
      (optics === (this.shadowOpticsBuffer ?? this.emptyShadowOptics) ? this.shadowOpticsEpochValue : undefined);
    const effectiveOmmEpoch = override?.ommEpoch ??
      (omm === (this.shadowOmmWords ?? this.empty) ? this.shadowOmmEpochValue : undefined);
    // The registered buffers inherit the producer's generation even when a consumer
    // passes the same handle explicitly. An independent override must name its generation.
    if (effectiveOpticsEpoch === undefined || effectiveOmmEpoch === undefined) {
      return null;
    }
    const sources = [this.top, this.instanceCwbvh, this.source.sourceSnapshot, this.source.records,
      optics, omm, this.triangleOrig, this.triangleNormals, this.physToOrdinal];
    const authored=authoredMaterialProfileForOptics(optics);
    if(authored!==null)sources.push(authored);
    let bytes=0;for(const source of sources)bytes+=source.size;
    const sameLayout=(item:CoreMetaSnapshot):boolean=>this.coreMetaLayoutMatches(item,sources,bytes);
    const sameDynamic=(item:CoreMetaSnapshot):boolean=>item.dynamicSources.every((source,index)=>source===sources[index]);
    const sameSources=(item:CoreMetaSnapshot):boolean=>item.optics===optics&&item.omm===omm;
    const owned=this.coreMetaSnapshots.find(item=>
      sameSources(item)&&sameLayout(item)&&sameDynamic(item)&&item.lastCommand===command&&item.revision===this.coreMetaRevision&&
      item.opticsEpoch===effectiveOpticsEpoch&&item.ommEpoch===effectiveOmmEpoch);
    // A later encoder is ordered after the previous submitted consumers. Its
    // exact same-layout arena can update only changed source ranges; a second
    // generation in THIS encoder must never overwrite an already-bound arena.
    let snapshot=owned??this.coreMetaSnapshots.find(item=>sameSources(item)&&sameLayout(item)&&item.lastCommand!==command)??
      this.coreMetaSnapshots.find(item=>sameLayout(item)&&item.lastCommand!==command);
    const opticsSourceChanged=snapshot!==undefined&&snapshot.optics!==optics;
    const ommSourceChanged=snapshot!==undefined&&snapshot.omm!==omm;
    const dynamicSourcesChanged=snapshot!==undefined&&!sameDynamic(snapshot);
    if(!snapshot){
      if(bytes>this.device.limits.maxStorageBufferBindingSize||
         bytes>this.device.limits.maxBufferSize||this.byteLength+bytes+160>this.maximumBytes)return null;
      const arena=this.allocate("Core8 merged CWBVH meta arena",bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
      const offsets=new Uint32Array(sources.length);let offset=0;for(let i=0;i<sources.length;i++){offsets[i]=offset/4;offset+=sources[i]!.size;}
      snapshot={optics,omm,arena,offsets,layoutBytes:bytes,staticSources:sources.slice(6),dynamicSources:sources.slice(0,4),configs:new Map(),shadowGroups:new Map(),shadeGroups:new Map(),
        revision:-1,opticsEpoch:-2,ommEpoch:-2,lastCommand:null};
      this.coreMetaSnapshots.push(snapshot);
    }
    if (this.coreMetaCommand === null) {
      this.coreMetaCommand = command;
      command.observeSubmission({
        submitted: (fence) => {
          this.coreMetaCommand = null;
          for (let index = this.coreMetaSnapshots.length - 1; index >= 0; index--) {
            const item = this.coreMetaSnapshots[index]!;
            // Keep the last newly captured generation of each source pair. Older
            // arenas are still live until this encoder's consumers reach the fence.
            const superseded = this.coreMetaSnapshots.some((candidate, candidateIndex) =>
              candidateIndex > index && candidate.lastCommand === command &&
              candidate.optics === item.optics && candidate.omm === item.omm
            );
            if (item.lastCommand === command && !superseded) continue;
            this.coreMetaSnapshots.splice(index, 1);
            this.releaseAfterFence([item.arena, ...item.configs.values()], fence);
          }
        },
        aborted: () => {
          this.coreMetaCommand = null;
          this.coreMetaRevision++;
          for (const item of this.coreMetaSnapshots) {
            if (item.lastCommand === command) {
              item.revision = -1;
              item.opticsEpoch = -2;
              item.ommEpoch = -2;
            }
          }
        },
        failed: () => {
          this.coreMetaCommand = null;
          this.coreMetaRevision++;
        }
      });
    }
    const firstUse = snapshot.revision < 0;
    const dynamicDirty=snapshot.revision!==this.coreMetaRevision||dynamicSourcesChanged;
    const opticsDirty=firstUse||opticsSourceChanged||snapshot.opticsEpoch!==effectiveOpticsEpoch;
    const ommDirty=firstUse||ommSourceChanged||snapshot.ommEpoch!==effectiveOmmEpoch;
    if (firstUse || dynamicDirty || opticsDirty || ommDirty) {
      for (const [index, source] of sources.entries()) {
        const shouldCopy =
          firstUse ||
          (dynamicDirty && index < 4) ||
          (opticsDirty && index === 4) ||
          (ommDirty && index === 5);
        if (shouldCopy) {
          command.copyBufferToBuffer(source, 0, snapshot.arena, snapshot.offsets[index]! * 4, source.size);
        }
      }
      snapshot.optics=optics;snapshot.omm=omm;if(dynamicSourcesChanged)snapshot.dynamicSources=sources.slice(0,4);
      snapshot.revision = this.coreMetaRevision;
      snapshot.opticsEpoch = effectiveOpticsEpoch;
      snapshot.ommEpoch = effectiveOmmEpoch;
    }
    snapshot.lastCommand = command;
    return snapshot;
  }

  private coreMetaGroup(
    command: GPUCommandContext,
    layout: GPUBindGroupLayout,
    shade: boolean,
    override?: CoreMetaOverrides
  ): GPUBindGroup | null {
    const snapshot = this.prepareCoreMeta(command, override);
    if (snapshot === null || this.triangleCache === null) return null;
    const smooth = override?.smoothNormals !== false;
    const groups = shade ? snapshot.shadeGroups : snapshot.shadowGroups;
    let variants = groups.get(layout);
    const cached = variants?.get(smooth);
    if (cached !== undefined) return cached;
    let config = snapshot.configs.get(smooth);
    if (config === undefined) {
      if (this.byteLength + 80 > this.maximumBytes) return null;
      const words = new Uint32Array([
        this.source.count, 256, 768, this.leafCount,
        ...snapshot.offsets.subarray(0, 8),
        Math.floor(this.instanceCwbvh.size / 16), Math.floor(snapshot.optics.size / 48), snapshot.omm.size / 4,
        smooth ? this.index.primitives : 0, snapshot.offsets[8]!, this.physToOrdinalCount,
        snapshot.offsets[9] ?? 0, (snapshot.staticSources[3]?.size ?? 0)/(4*AUTHORED_MATERIAL_PROFILE_WORDS)
      ]);
      config = this.allocate("Core8 immutable CWBVH meta config", words.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.device.queue.writeBuffer(config, 0, words);
      snapshot.configs.set(smooth, config);
    }
    const buffers = shade ? [this.triangleCache, snapshot.arena, config] :
      [this.cwbvh8Nodes, this.cwbvh8Leaves, this.triangleCache, snapshot.arena, config];
    const group = this.device.createBindGroup({ layout, entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    if (variants === undefined) {
      variants = new Map();
      groups.set(layout, variants);
    }
    variants.set(smooth, group);
    return group;
  }

  encodeInlineCore8ShadowGroup(command: GPUCommandContext, layout: GPUBindGroupLayout, override?: CoreMetaOverrides): GPUBindGroup | null {
    return this.coreMetaGroup(command, layout, false, override);
  }

  encodeInlineCore8ShadeGroup(command: GPUCommandContext, layout: GPUBindGroupLayout, override?: CoreMetaOverrides): GPUBindGroup | null {
    return this.coreMetaGroup(command, layout, true, override);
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
    const opaqueOmm = options?.mode === "opaque-omm";
    const pipeline = opaqueOmm ? this.shadowPipelines.opaqueOmm : this.shadowPipelines.full;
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
        // Opaque-OMM shader now has no material optics references; auto-layout omits binding 10.
        ...(opaqueOmm ? [] : [{ binding: 10, resource: { buffer: options?.optics ?? this.emptyShadowOptics } }]),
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
