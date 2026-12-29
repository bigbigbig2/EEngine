import {
  analyzePackedSolidShells,
  packedSolidRangesDetailed,
  type PackedSolidCertificate,
  type PackedSolidCertificateStatus,
  type PackedSolidSource
} from "./SecondaryPackedSolidCertificate.js";
import {GEOMETRY_QUERY_CLUSTER_BYTES,GEOMETRY_QUERY_GROUP_BYTES,geometryQueryClusterGroup,geometryQueryIndex} from "../../assets/geometry-product/GeometryQueryProduct.js";
import {GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES} from "../../gpu/GeometryQueryDirectory.js";
import {giSourceHeightHitBytes} from "../../shaders/gi/gi_source_height_context.js";
import { sameGlobalWindSnapshot,GlobalWindPublicationPendingError,type GlobalWindBindings,type GlobalWindField } from "../foliage/GlobalWindField.js";
import type { FoliageWindSnapshot } from "../foliage/WindState.js";
import { authoredMaterialProfileForOptics, AUTHORED_MATERIAL_PROFILE_WORDS } from "../../gpu/GpuAuthoredMaterialProfile.js";
import { worldWpoAuxPlan,worldWpoAssetMembership,type WorldWpoAuxPlan } from "../../gpu/WorldWpoAuxAbi.js";
import { worldWpoAuxBuildWgsl } from "../../shaders/gi/gi_world_wpo.js";
import { GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GeometryQueryInstanceSnapshot, type GeometryQueryInstanceDelta } from "../../gpu/GeometryQueryInstanceSnapshot.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import type { GPUCommandContext, StagingSlice } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue,
  lazyPipelineShaderModule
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
  GI_CWBVH8_CLUSTER_HEADER_BYTES,
  GI_CWBVH8_CLUSTER_HEADER_WORDS,
  GI_CWBVH8_LDS_STACK_DEPTH,
  GI_CWBVH8_LEAF_BYTES,
  GI_CWBVH8_NODE_BYTES,
  GI_CWBVH8_REFIT_QUANTIZE_WGSL,
  GI_CWBVH8_SHADOW_HIT_BYTES,
  GI_CWBVH8_SHADOW_OPTICS_BYTES,
  GI_CWBVH8_SHADOW_RAY_BYTES,
  GI_CWBVH8_SORT_BINS,
  GI_CWBVH8_SORT_RAYS_WGSL,
  GI_CWBVH8_TRIANGLE_BYTES,
  GI_CWBVH8_WORKGROUP,
  GI_HOT_TRIANGLE_CACHE_MAX_TRIS,
  giCwbvh8BuildTrianglesWgsl,
  giCwbvh8CompactRasterReplayWgsl,
  giCwbvh8DecodePackedSolidClustersWgsl,
  giCwbvh8ResolveAttributesWgsl,
  giCwbvh8ShadowTraceWgsl,
  giCwbvh8TraceStorageBindings,
  giCertifiedIndirectStackDepth,
  type GiExactTraceSpecialization,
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
  GI_SCENE_HIT_BYTES, GI_SCENE_HIT_FACT_BYTES,
  GI_SCENE_INSTANCE_LIMIT,
  GI_SCENE_RAY_BYTES,
  GI_SCENE_TOP_LEVEL_WGSL,
  GI_TOP_STABLE_REFIT_WGSL,
  GI_TOP_INVERSE_LEAF_WGSL,
  GI_TOP_SPARSE_REFIT_WGSL
} from "../../shaders/gi/gi_scene_query.js";
import {giSelectedEventQueueBytes} from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiInlineShadowAlphaBatch } from "./GiInlineShadowAlphaBatch.js";
import type { ActiveCoverageMaterials } from "../WorldSceneQuery.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import { GpuGeometryDemandReadbackRingV1 } from "../../gpu/GeometryDemandReadbackRing.js";
import { giSceneIndex, giScenePackedTraversalStackCertificate, GI_SCENE_MISSING_FEEDBACK_WORDS, type GiMissingSubtreeRequest, type GiSceneCwbvh8Index, type GiSceneTraversalStackCertificate } from "./GiSceneIndex.js";

export interface GiSceneQuerySource {
  readonly sourceSnapshot: GPUBuffer;
  readonly count: number;
  readonly records: GPUBuffer;
  readonly bounds: GPUBuffer;
  readonly physicalSlots?: Uint32Array;
  readonly geometryKeys?: Uint32Array;
  readonly instanceFlags?: Uint32Array;
  readonly onMissingFeedback?:(requests:readonly GiMissingSubtreeRequest[])=>void;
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
  readonly accountsHeaders: boolean;
  readonly screenCandidate?:boolean;
  readonly compactFacts?:boolean;
  readonly selectedOrder?:boolean;
  readonly currentAddressHints?:boolean;
  readonly specialization?:GiExactTraceSpecialization;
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
  readonly resolveSourceHeightAttributes: GPUComputePipeline | null;
  readonly decodePackedSolid: GPUComputePipeline | null;
}

interface ShadowPipelines {
  readonly opaqueOmm: GPUComputePipeline;
  readonly full: GPUComputePipeline;
}

const wpoPipelines=new WeakMap<GPUDevice,Map<number,Promise<GPUComputePipeline>>>();
function compileWpoAux(device:GPUDevice,banks:number):Promise<GPUComputePipeline>{
  let map=wpoPipelines.get(device);if(map===undefined){map=new Map();wpoPipelines.set(device,map);}
  let pending=map.get(banks);
  if(pending===undefined){
    const module=lazyPipelineShaderModule(device,()=>({label:"World exact WPO auxiliary",code:worldWpoAuxBuildWgsl(banks)}));
    pending=PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({
      label:"World exact WPO auxiliary",layout:"auto",compute:{module:module(),entryPoint:"build_world_wpo_aux"}
    }),"World exact WPO auxiliary");
    map.set(banks,pending);
    void pending.catch(()=>map!.delete(banks));
  }
  return pending;
}

const refitPipelineCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
const partialRefitPipelineCache = new WeakMap<GPUDevice,Promise<GPUComputePipeline>>();
const stableRefitSmall = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
const stableRefitLarge = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();

function compileStableRefit(device:GPUDevice, large:boolean): Promise<GPUComputePipeline> {
  const cache=large?stableRefitLarge:stableRefitSmall;
  let pending=cache.get(device);
  if (pending===undefined) {
    const module=lazyPipelineShaderModule(device,()=>({label:"GI stable topology refit",code:GI_TOP_STABLE_REFIT_WGSL}));
    pending=PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({
      label:"GI stable topology refit",layout:"auto",compute:{module:module(),entryPoint:large?"stable_leaves":"stable_small"}
    }),"GI stable topology refit");
    cache.set(device,pending);
    void pending.catch(()=>cache.delete(device));
  }
  return pending;
}

interface SparseTopPipelines {readonly inverse:GPUComputePipeline;readonly refit:GPUComputePipeline}
const sparseTopPipelines=new WeakMap<GPUDevice,Promise<SparseTopPipelines>>();
function compileSparseTop(device:GPUDevice):Promise<SparseTopPipelines>{
  let pending=sparseTopPipelines.get(device);
  if(pending===undefined){
    const compile=(code:string,entryPoint:string,label:string)=>PipelineCompilationQueue.forDevice(device).run(
      ()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint}}),label);
    pending=Promise.all([
      compile(GI_TOP_INVERSE_LEAF_WGSL,"main","GI top inverse leaf order"),
      compile(GI_TOP_SPARSE_REFIT_WGSL,"sparse_refit","GI sparse top refit")
    ]).then(([inverse,refit])=>({inverse,refit}));
    sparseTopPipelines.set(device,pending);
    void pending.catch(()=>sparseTopPipelines.delete(device));
  }
  return pending;
}
const fastTopPipelineCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
const lbvhPipelinesCache = new WeakMap<GPUDevice, Promise<LbvhPipelines>>();
const cachedTracePipelineCache = new WeakMap<GPUDevice, Map<number, Promise<TracePipelinePair | null>>>();
const sortedTracePipelinesCache = new WeakMap<GPUDevice, Map<number, Promise<SortedTracePipelines | null>>>();
const sortedTraceResolvedCache = new WeakMap<GPUDevice, Map<number, SortedTracePipelines>>();
const buildTrianglesCache = new WeakMap<GPUDevice, Map<number, Promise<GPUComputePipeline>>>();
const decodePackedSolidCache = new WeakMap<GPUDevice, Map<number, Promise<GPUComputePipeline>>>();
const traceUncachedCache = new WeakMap<GPUDevice, Map<string, Promise<TracePipelinePair | null>>>();
const resolveAttributesCache = new WeakMap<GPUDevice, Map<number, Promise<GPUComputePipeline | null>>>();
const shadowPipelineCache = new WeakMap<GPUDevice,Map<number,Promise<ShadowPipelines>>>();

function compileRefitPipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal,
  partial=false
): Promise<GPUComputePipeline> {
  const cache=partial?partialRefitPipelineCache:refitPipelineCache;
  let pending = cache.get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label: "GI Merged-CWBVH-8 refit & quantize",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: giMissingLeafFeedbackWgsl(GI_CWBVH8_REFIT_QUANTIZE_WGSL,partial) }),
            entryPoint: "gi_cwbvh8_refit_quantize"
          }
        }),
      "GI Merged-CWBVH-8 refit & quantize",
      priority
    );
    cache.set(device, pending);
    void pending.catch(() => {
      cache.delete(device);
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
  bankCount = 1,
  priority = PipelineCompilationPriority.Normal,
  stackDepth = GI_CWBVH8_LDS_STACK_DEPTH,partial=false,withWpo=false,solidSpawn=false,certified=false,accountHeaders=true,screenCandidate=false,compactFacts=false,specialization?:GiExactTraceSpecialization,selectedOrder=false,currentAddressHints=false
): Promise<TracePipelinePair | null> {
  if(selectedOrder&&(!certified||!compactFacts||screenCandidate))return Promise.resolve(null);
  if(currentAddressHints&&(!certified||!compactFacts||selectedOrder||specialization?.accountWork!==false||specialization?.opticalClosest!==true||specialization?.prefilledFacts))return Promise.resolve(null);
  const minStorage = giCwbvh8TraceStorageBindings(bankCount)+2*Number(screenCandidate)+Number(selectedOrder)-2*Number(specialization?.distance===false);
  if (device.limits.maxStorageBuffersPerShaderStage < minStorage) {
    return Promise.resolve(null);
  }
  const multiWave = !certified && device.limits.maxStorageBuffersPerShaderStage >= minStorage + 2;
  let byDepth = cachedTracePipelineCache.get(device);
  if (byDepth === undefined) {
    byDepth = new Map();
    cachedTracePipelineCache.set(device, byDepth);
  }
  const key=stackDepth+(partial?128:0)+(withWpo?256:0)+(solidSpawn?512:0)+(certified?1024:0)+(accountHeaders?0:2048)+bankCount*4096+(screenCandidate?65536:0)+(compactFacts?131072:0)+(specialization?262144*(1+Number(specialization.distance)+2*Number(specialization.domain)+4*Number(specialization.opticalClosest)+8*Number(specialization.accountWork)+16*Number(specialization.prefilledFacts===true)):0)+(selectedOrder?33554432:0)+(currentAddressHints?67108864:0);
  let pending = byDepth.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const suffix = (stackDepth === GI_CWBVH8_LDS_STACK_DEPTH ? "" : ` s${stackDepth}`)+(solidSpawn?" solid-spawn":"")+(certified?" topology-certified":accountHeaders?"":" production-queue")+(currentAddressHints?" current-address":"");
    const module = lazyPipelineShaderModule(device,()=>({
      label: `GI Merged-CWBVH-8 trace (VG-direct${suffix})`,
      code: giMissingLeafFeedbackWgsl(giCwbvh8TraceWgsl(true, bankCount, false, stackDepth, multiWave,withWpo,solidSpawn,accountHeaders,screenCandidate,compactFacts,specialization,selectedOrder,currentAddressHints),partial)
    }));
    const wave0Job = compile.run(
      () =>
        device.createComputePipelineAsync({
          label: `GI Merged-CWBVH-8 trace (VG-direct ${bankCount}b${suffix})`,
          layout: "auto",
          compute: { module:module(), entryPoint: "gi_cwbvh8_trace" }
        }),
      `GI Merged-CWBVH-8 trace (VG-direct ${bankCount}b${suffix})`,
      priority
    );
    const contJob = multiWave
      ? compile.run(
          () =>
            device.createComputePipelineAsync({
              label: `GI Merged-CWBVH-8 trace continue (VG-direct ${bankCount}b${suffix})`,
              layout: "auto",
              compute: { module:module(), entryPoint: "gi_cwbvh8_trace_continue" }
            }),
          `GI Merged-CWBVH-8 trace continue (VG-direct ${bankCount}b${suffix})`,
          priority
        )
      : Promise.resolve(null);
    pending = Promise.all([wave0Job, contJob]).then(([wave0, cont]): TracePipelinePair => ({
      wave0,
      cont,
      multiWave,
      accountsHeaders:multiWave&&accountHeaders,screenCandidate,compactFacts,specialization,selectedOrder,currentAddressHints
    }));
    byDepth.set(key, pending);
    const mapRef = byDepth;
    void pending.catch(() => {
      mapRef.delete(key);
    });
  }
  return pending;
}

function compileSortedTracePipelines(
  device: GPUDevice,
  bankCount = 1,
  priority = PipelineCompilationPriority.Normal,
  stackDepth = GI_CWBVH8_LDS_STACK_DEPTH,partial=false,withWpo=false
): Promise<SortedTracePipelines | null> {
  const minStorage = giCwbvh8TraceStorageBindings(bankCount, true);
  if (device.limits.maxStorageBuffersPerShaderStage < minStorage) {
    return Promise.resolve(null);
  }
  const multiWave = device.limits.maxStorageBuffersPerShaderStage >= minStorage + 2;
  let byDepth = sortedTracePipelinesCache.get(device);
  if (byDepth === undefined) {
    byDepth = new Map();
    sortedTracePipelinesCache.set(device, byDepth);
  }
  const key=stackDepth+(partial?128:0)+(withWpo?256:0)+bankCount*2048;
  let pending = byDepth.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (label:string,descriptor:()=>GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor()), label, priority);
    const sortModule = lazyPipelineShaderModule(device,()=>({
      label: "GI Merged-CWBVH-8 64-bin ray sort",
      code: GI_CWBVH8_SORT_RAYS_WGSL
    }));
    const suffix = stackDepth === GI_CWBVH8_LDS_STACK_DEPTH ? "" : ` s${stackDepth}`;
    pending = Promise.all([
      run("GI CWBVH-8 sort hist",()=>({
        label: "GI CWBVH-8 sort hist",
        layout: "auto",
        compute: { module: sortModule(), entryPoint: "gi_cwbvh8_sort_hist" }
      })),
      run("GI CWBVH-8 sort prefix",()=>({
        label: "GI CWBVH-8 sort prefix",
        layout: "auto",
        compute: { module: sortModule(), entryPoint: "gi_cwbvh8_sort_prefix" }
      })),
      run("GI CWBVH-8 sort scatter",()=>({
        label: "GI CWBVH-8 sort scatter",
        layout: "auto",
        compute: { module: sortModule(), entryPoint: "gi_cwbvh8_sort_scatter" }
      })),
      run(`GI Merged-CWBVH-8 trace (VG-direct ${bankCount}b sorted${suffix})`,()=>({
        label: `GI Merged-CWBVH-8 trace (VG-direct ${bankCount}b sorted${suffix})`,
        layout: "auto",
        compute: {
          module: device.createShaderModule({
            label: `GI Merged-CWBVH-8 trace (VG-direct sorted${suffix})`,
            code: giMissingLeafFeedbackWgsl(giCwbvh8TraceWgsl(true, bankCount, true, stackDepth, multiWave,withWpo),partial)
          }),
          entryPoint: "gi_cwbvh8_trace"
        }
      }))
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
      resMap.set(key, resolved);
      return resolved;
    });
    byDepth.set(key, pending);
    const mapRef = byDepth;
    void pending.catch(() => {
      mapRef.delete(key);
    });
  }
  return pending;
}

function compileBuildTrianglesPipeline(
  device: GPUDevice,
  bankCount: number,
  priority = PipelineCompilationPriority.Normal,partial=false
): Promise<GPUComputePipeline> {
  let map = buildTrianglesCache.get(device);
  if (!map) {
    map = new Map();
    buildTrianglesCache.set(device, map);
  }
  const key=bankCount+(partial?128:0);
  let pending = map.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const label = `GI CWBVH-8 build 36 B triangles (${bankCount}b)`;
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: giMissingLeafFeedbackWgsl(giCwbvh8BuildTrianglesWgsl(bankCount),partial) }),
            entryPoint: "gi_cwbvh8_build_triangles"
          }
        }),
      label,
      priority
    );
    map.set(key, pending);
    void pending.catch(() => {
      map!.delete(key);
    });
  }
  return pending;
}

function compileUncachedTracePipeline(
  device: GPUDevice,
  bankCount: number,
  priority = PipelineCompilationPriority.Normal,
  stackDepth = GI_CWBVH8_LDS_STACK_DEPTH,partial=false,withWpo=false,solidSpawn=false,certified=false,accountHeaders=true,compactFacts=false,specialization?:GiExactTraceSpecialization
): Promise<TracePipelinePair | null> {
  const minStorage=giCwbvh8TraceStorageBindings(bankCount)-2*Number(specialization?.distance===false);
  if (device.limits.maxStorageBuffersPerShaderStage < minStorage) {
    return Promise.resolve(null);
  }
  const multiWave = !certified && device.limits.maxStorageBuffersPerShaderStage >= minStorage+2;
  let map = traceUncachedCache.get(device);
  if (!map) {
    map = new Map();
    traceUncachedCache.set(device, map);
  }
  const key = `${bankCount}:${stackDepth}:${partial}:${withWpo}:${solidSpawn}:${certified}:${accountHeaders}:${compactFacts}:${JSON.stringify(specialization??null)}`;
  let pending = map.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const suffix = (stackDepth === GI_CWBVH8_LDS_STACK_DEPTH ? "" : ` s${stackDepth}`)+(solidSpawn?" solid-spawn":"")+(certified?" topology-certified":accountHeaders?"":" production-queue");
    const label = `GI Merged-CWBVH-8 trace uncached (${bankCount}b${suffix})`;
    const module = lazyPipelineShaderModule(device,()=>({
      label,
      code: giMissingLeafFeedbackWgsl(giCwbvh8TraceWgsl(false, bankCount, false, stackDepth, multiWave,withWpo,solidSpawn,accountHeaders,false,compactFacts,specialization),partial)
    }));
    const wave0Job = compile.run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: "auto",
          compute: { module:module(), entryPoint: "gi_cwbvh8_trace" }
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
              compute: { module:module(), entryPoint: "gi_cwbvh8_trace_continue" }
            }),
          `GI Merged-CWBVH-8 trace continue uncached (${bankCount}b${suffix})`,
          priority
        )
      : Promise.resolve(null);
    pending = Promise.all([wave0Job, contJob]).then(([wave0, cont]): TracePipelinePair => ({
      wave0,
      cont,
      multiWave,
      accountsHeaders:multiWave&&accountHeaders,compactFacts,specialization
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
  priority = PipelineCompilationPriority.Normal,withWpo=false,sourceHeightContext=false,rasterOwnerReplay=false,materialDemand=false
): Promise<GPUComputePipeline | null> {
  if (device.limits.maxStorageBuffersPerShaderStage < 4 + bankCount + (withWpo?1:0)+(rasterOwnerReplay?2:0)+(materialDemand?1:0)) {
    return Promise.resolve(null);
  }
  let map = resolveAttributesCache.get(device);
  if (!map) {
    map = new Map();
    resolveAttributesCache.set(device, map);
  }
  const key=bankCount+(withWpo?256:0)+(sourceHeightContext?512:0)+(rasterOwnerReplay?1024:0)+(materialDemand?2048:0);
  let pending = map.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const label = `GI CWBVH-8 post-hit ${rasterOwnerReplay?"raster-owned seam":"resolve attributes"} (${bankCount}b)`;
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: giCwbvh8ResolveAttributesWgsl(bankCount,undefined,withWpo,sourceHeightContext,rasterOwnerReplay,materialDemand) }),
            entryPoint: "gi_cwbvh8_resolve_attributes"
          }
        }),
      label,
      priority
    );
    map.set(key, pending);
    void pending.catch(() => {
      map!.delete(key);
    });
  }
  return pending;
}

function compileDecodePackedSolidPipeline(
  device: GPUDevice,
  bankCount: number,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline | null> {
  if (device.limits.maxStorageBuffersPerShaderStage < 3 + bankCount) {
    return Promise.resolve(null);
  }
  let map = decodePackedSolidCache.get(device);
  if (!map) {
    map = new Map();
    decodePackedSolidCache.set(device, map);
  }
  let pending = map.get(bankCount);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const label = `GI CWBVH-8 decode packed solid clusters (${bankCount}b)`;
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: "auto",
          compute: {
            module: device.createShaderModule({
              label,
              code: giCwbvh8DecodePackedSolidClustersWgsl(bankCount)
            }),
            entryPoint: "gi_cwbvh8_decode_packed_solid"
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
    readonly partial?:boolean;
    readonly withWpo?:boolean;
    readonly withSourceHeight?:boolean;
  }>
): Promise<readonly [BaseQueryPipelines, BankPipelines]> {
  const priority = options.priority ?? PipelineCompilationPriority.Normal;
  const needTrace = options.needTrace !== false;
  const stackDepth = options.stackDepth ?? GI_CWBVH8_LDS_STACK_DEPTH;
  return Promise.all([
    compileRefitPipeline(device, priority,options.partial),
    options.useLbvh ? Promise.resolve(null) : compileFastTopPipeline(device, priority),
    options.useLbvh ? compileLbvhPipelines(device, priority) : Promise.resolve(null),
    options.canCache && needTrace ? compileCachedTracePipeline(device, bankCount, priority, stackDepth,options.partial,options.withWpo) : Promise.resolve(null),
    options.canCache ? compileBuildTrianglesPipeline(device, bankCount, priority,options.partial) : Promise.resolve(null),
    !options.canCache && needTrace
      ? compileUncachedTracePipeline(device, bankCount, priority, stackDepth,options.partial,options.withWpo)
      : Promise.resolve(null),
    compileResolveAttributesPipeline(device, bankCount, priority,options.withWpo),
    options.withSourceHeight ? compileResolveAttributesPipeline(device,bankCount,priority,options.withWpo,true) : Promise.resolve(null),
    options.canCache ? compileDecodePackedSolidPipeline(device, bankCount, priority) : Promise.resolve(null)
  ]).then(([refitCwbvh8, buildTop, lbvh, traceCached, buildTriangles, traceUncached, resolveAttributes, resolveSourceHeightAttributes, decodePackedSolid]) => [
    { refitCwbvh8, buildTop, lbvh, traceCached },
    { buildTriangles, traceUncached, resolveAttributes, resolveSourceHeightAttributes, decodePackedSolid }
  ] as const);
}

function compileShadowPipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal,partial=false,withWpo=false,bankCount=1
): Promise<ShadowPipelines> {
  let cache=shadowPipelineCache.get(device);if(cache===undefined){cache=new Map();shadowPipelineCache.set(device,cache);}
  const key=Number(partial)+2*Number(withWpo)+bankCount*8;
  let pending = cache.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const run = (label:string,descriptor:()=>GPUComputePipelineDescriptor) =>
      compile.run(() => device.createComputePipelineAsync(descriptor()), label, priority);
    pending = Promise.all([
      run("GI Merged-CWBVH-8 shadow trace (opaque + SW-OMM)",()=>({
        label: "GI Merged-CWBVH-8 shadow trace (opaque + SW-OMM)",
        layout: "auto",
        compute: {
          module: device.createShaderModule({
            label: "GI Merged-CWBVH-8 shadow trace (opaque-omm)",
            code: giMissingLeafFeedbackWgsl(giCwbvh8ShadowTraceWgsl(false,withWpo,bankCount),partial)
          }),
          entryPoint: "gi_cwbvh8_shadow_trace"
        }
      })),
      run("GI Merged-CWBVH-8 dual-mode shadow trace (SW-OMM + glass tint)",()=>({
        label: "GI Merged-CWBVH-8 dual-mode shadow trace (SW-OMM + glass tint)",
        layout: "auto",
        compute: {
          module: device.createShaderModule({
            label: "GI Merged-CWBVH-8 shadow trace (full)",
            code: giMissingLeafFeedbackWgsl(giCwbvh8ShadowTraceWgsl(true,withWpo,bankCount),partial)
          }),
          entryPoint: "gi_cwbvh8_shadow_trace"
        }
      }))
    ]).then(([opaqueOmm, full]): ShadowPipelines => ({ opaqueOmm, full }));
    cache.set(key, pending);
    void pending.catch(() => {
      cache!.delete(key);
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
  readonly authoredIndex:number;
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

  /** Optional exact capture receipt only, no ordinary readback or allocation. */
  diagnosticInlineAlphaResolution?: (command:GPUCommandContext,reason:string,wantedLanes:number)=>void;
  resolveInlineShadowAlpha(command: GPUCommandContext, wantedLanes: number): {
    readonly batch: GiInlineShadowAlphaBatch;
    readonly coverage: ActiveCoverageMaterials;
    readonly feedback: GPUBuffer | undefined;
  } | null {
    const coverage = this.inlineAlphaMaterials.get(command);
    const provider = this.inlineAlphaProviders.get(command);
    const pending=(reason:string)=>{this.diagnosticInlineAlphaResolution?.(command,reason,wantedLanes);return null;};
    if (coverage === undefined) return pending("current coverage not registered");
    if (provider === undefined) return pending("current alpha provider not registered");
    if (command.closed) return pending("command closed");
    if (!this.leasesValid) return pending("query leases invalid");
    if (!coverage.materials.valid) return pending("coverage materials invalid");
    if (!coverage.materials.lease.isCurrent(command)) return pending("coverage material lease not current");
    const batch = provider(wantedLanes);
    if (batch === null) return pending("provider has no admitted current alpha batch");
    if (!batch.valid) return pending("alpha batch invalid");
    if (batch.capacity > coverage.materials.capacity) return pending("coverage capacity smaller than alpha batch");
    const feedback = coverage.acquireVtQueryFeedback(command);
    if (coverage.materials.coverageVirtual && feedback === undefined) return pending("virtual coverage feedback unavailable");
    if (!batch.prepare(command,this)) return pending("core8 exact alpha query preparation unavailable");
    this.diagnosticInlineAlphaResolution?.(command,"admitted",wantedLanes);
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
  private refitResources: GPUBindGroup | null;
  private readonly clusterHeadersEnabled: boolean;
  private readonly clusterHeaderWordOffset: number;
  private readonly outerClusterCount: number;
  readonly hotTriangleCacheCapacity: number;
  readonly hotTriangleCacheBytes: number;
  private initialBuildScratch: readonly GPUBuffer[];
  private readonly physToOrdinal: GPUBuffer;
  private readonly physToOrdinalCount: number;
  private triangleBuild: {
    readonly group: GPUBindGroup;
    readonly groupsX: number;
    readonly groupsY: number;
  } | null;
  private readonly coreMetaSnapshots: CoreMetaSnapshot[] = [];
  private coreMetaRevision = 0;
  private coreMetaCommand: GPUCommandContext | null = null;
  private readonly index: GiSceneCwbvh8Index;
  private readonly packedSolidCertificates = new Map<string, PackedSolidCertificateStatus>();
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
  /** Bind only the actual current pipeline layout and resource ranges. Native
   * groups are immutable; an encoded command retains its own references. This
   * bounded cache owns no GPU buffers and releases every group at submission,
   * abort or failure, never carrying a stale geometry/wind binding to another
   * command. Layout wrappers alone are weakly keyed by immutable pipeline. */
  private readonly exactLayoutCache=new WeakMap<GPUComputePipeline,Map<number,GPUBindGroupLayout>>();
  private readonly exactBindObjectIds=new WeakMap<object,number>();
  private exactBindNextObjectId=1;
  private readonly exactBindCommands=new WeakMap<GPUCommandContext,{
    groups:Map<string,GPUBindGroup>;
    staging:Map<string,StagingSlice>;
    evidence:{commandId:number;requests:number;creations:number;evictions:number;peakEntries:number;
      queryRequests:number;queryCreations:number;attributeRequests:number;attributeCreations:number;seamRequests:number;seamCreations:number;
      stagingRequests:number;stagingUploads:number;stagingBytesUploaded:number;stagingCopies:number;stagingCopyBytes:number;stagingPeakEntries:number};
  }>();
  private exactBindLastEvidence: {commandId:number;requests:number;creations:number;evictions:number;peakEntries:number;
    queryRequests:number;queryCreations:number;attributeRequests:number;attributeCreations:number;seamRequests:number;seamCreations:number;
      stagingRequests:number;stagingUploads:number;stagingBytesUploaded:number;stagingCopies:number;stagingCopyBytes:number;stagingPeakEntries:number}|null=null;
  get lastExactQueryBindingEvidence():Readonly<NonNullable<typeof this.exactBindLastEvidence>>|null{return this.exactBindLastEvidence;}
  private exactBindId(value:object):number{
    let id=this.exactBindObjectIds.get(value);
    if(id===undefined){id=this.exactBindNextObjectId++;this.exactBindObjectIds.set(value,id);}
    return id;
  }
  private exactQueryCommandState(command:GPUCommandContext){
    let state=this.exactBindCommands.get(command);
    if(state===undefined){
      state={groups:new Map(),staging:new Map(),evidence:{commandId:command.id,requests:0,creations:0,evictions:0,peakEntries:0,
        queryRequests:0,queryCreations:0,attributeRequests:0,attributeCreations:0,seamRequests:0,seamCreations:0,
        stagingRequests:0,stagingUploads:0,stagingBytesUploaded:0,stagingCopies:0,stagingCopyBytes:0,stagingPeakEntries:0}};
      this.exactBindCommands.set(command,state);
      const groups=state.groups,staging=state.staging,release=()=>{groups.clear();staging.clear();this.exactBindCommands.delete(command);};
      command.observeSubmission({submitted:release,aborted:release,failed:release});
    }
    this.exactBindLastEvidence=state.evidence;
    return state;
  }
  /** Only immutable uint32 initialization uploads are shared. Every logical
   * query still performs its ordered GPU reset copies before consumption.
   * Exact bytes encode the true count, offsets, epoch, wave capacity, flags;
   * no queue-write to a previously referenced slice, no cross-command reuse. */
  private exactQueryResetStaging(command:GPUCommandContext,words:Uint32Array,reuse:boolean,copies=1):StagingSlice{
    const state=this.exactQueryCommandState(command),e=state.evidence;
    e.stagingRequests++;e.stagingCopies+=copies;e.stagingCopyBytes+=words.byteLength*copies;
    if(!reuse){
      e.stagingUploads++;e.stagingBytesUploaded+=words.byteLength;
      return command.allocateStagingSlice(words);
    }
    const key=words.length+":"+words.join(",");
    const existing=state.staging.get(key);
    if(existing!==undefined)return existing;
    // These copies only require WebGPU's 4-byte alignment, not dynamic uniform
    // alignment. A 64KiB hint prevents one native heap per tiny header.
    const slice=command.allocateStagingSlice(words,4,64*1024);
    e.stagingUploads++;e.stagingBytesUploaded+=words.byteLength;
    if(state.staging.size>=128)state.staging.delete(state.staging.keys().next().value!);
    state.staging.set(key,slice);e.stagingPeakEntries=Math.max(e.stagingPeakEntries,state.staging.size);
    return slice;
  }
  private exactQueryBindGroup(command:GPUCommandContext,pipeline:GPUComputePipeline,index:number,
    entries:readonly GPUBindGroupEntry[],route:"query"|"attribute"|"seam"|"compact-seam"="query"):GPUBindGroup{
    const state=this.exactQueryCommandState(command);
    let layouts=this.exactLayoutCache.get(pipeline);
    if(layouts===undefined){layouts=new Map();this.exactLayoutCache.set(pipeline,layouts);}
    let layout=layouts.get(index);
    if(layout===undefined){layout=pipeline.getBindGroupLayout(index);layouts.set(index,layout);}
    // Include exact pipeline identity, group index, binding number, actual
    // resource object, buffer offset and explicit size. Omitted size stays
    // distinct from an explicit range. Current WPO texture/uniform/sampler
    // bindings and ordinary/source-height/raster-replay PSOs never collide.
    let key=this.exactBindId(pipeline)+":"+index+":"+this.exactBindId(layout);
    for(const {binding,resource} of entries){
      key+="|"+binding+":";
      if(typeof resource==="object"&&resource!==null&&"buffer" in resource){
        key+="b"+this.exactBindId(resource.buffer)+":"+(resource.offset??0)+":"+(resource.size??"all");
      }else key+="r"+this.exactBindId(resource);
    }
    const e=state.evidence,g=state.groups;
    this.exactBindLastEvidence=e;e.requests++;
    if(route==="query")e.queryRequests++;else if(route==="attribute")e.attributeRequests++;else e.seamRequests++;
    const cached=g.get(key);
    if(cached!==undefined){g.delete(key);g.set(key,cached);return cached;}
    const group=this.device.createBindGroup({layout,entries});
    e.creations++;if(route==="query")e.queryCreations++;else if(route==="attribute")e.attributeCreations++;else e.seamCreations++;
    if(g.size>=128){g.delete(g.keys().next().value!);e.evictions++;}
    g.set(key,group);e.peakEntries=Math.max(e.peakEntries,g.size);
    return group;
  }
  private buildCommand: GPUCommandContext | null = null;
  private topBuildCommand: GPUCommandContext | null = null;
  private built = false;
  private topDirty = true;
  private stableRefitAllowed = false;
  private stableRefitPipeline: GPUComputePipeline | null = null;
  private stableRefitPending = false;
  private stableRefitGroup: GPUBindGroup | null = null;
  private stableRefitDone = false;
  private sparseTopOrdinals:readonly number[]|null=null;
  private sparseTopPending:Promise<SparseTopPipelines>|null=null;
  private sparseTop:SparseTopPipelines|null=null;
  private sparseTopDirty:GPUBuffer|null=null;
  private sparseTopGroup:GPUBindGroup|null=null;
  private inverseLeafGroup:GPUBindGroup|null=null;
  private inverseLeafValid=false;
  private sparseTopReceipt:{dirtyLeaves:number;ancestorUpperBound:number;inverseBuilt:boolean}|null=null;
  /** Encoded actual sparse route witness, not a measured timing or unique-node count. */
  get sparseTopRefitEvidence(){return this.sparseTopReceipt;}
  private lastTopBuild:{commandId:number,kind:"sparse"|"refit"|"full",leafCount:number,dirtyLeaves:number}|null=null;
  get lastTopBuildEvidence(){return this.lastTopBuild;}
  /** Lazy compilation; ordinary static generations never request the extra PSOs. */
  prepareSparseTopRefit():Promise<boolean>{
    if(this.lbvhScratch===null||this.byteLength+132>this.maximumBytes&&this.sparseTopDirty===null)return Promise.resolve(false);
    if(this.sparseTop!==null)return Promise.resolve(true);
    this.sparseTopPending??=compileSparseTop(this.device);
    return this.sparseTopPending.then(p=>{this.sparseTop=p;return true;},()=>{this.sparseTopPending=null;return false;});
  }
  private wpoScratch:GPUBuffer|null=null;
  private wpoMembershipKey="";
  private wpoMembershipMatches=true;
  private wpoEncoded=false;
  private wpoGroup:GPUBindGroup|null=null;
  private wpoRows=0;
  private wpoPipeline:GPUComputePipeline|null=null;
  private wpoUnavailable=false;
  private wpoTailOffsetWords=0;
  private wpoTailWords=0;
  private wpoInfo:GPUBuffer|null=null;
  private currentWind:GlobalWindBindings|null=null;
  private readonly commandWind=new WeakMap<GPUCommandContext,{owner:GlobalWindField;snapshot:FoliageWindSnapshot}>();
  registerWind(command:GPUCommandContext,owner:GlobalWindField,snapshot:FoliageWindSnapshot):void{
    if(!this.hasWindGeometry)return;
    const wind=owner.bindings;
    if(this.currentWind===null||this.currentWind.uniformBuffer!==wind.uniformBuffer||
      this.currentWind.textureView!==wind.textureView||this.currentWind.sampler!==wind.sampler){
      this.currentWind=wind;
      for(const snapshot of this.coreMetaSnapshots){snapshot.shadowGroups.clear();snapshot.shadeGroups.clear();}
    }
    this.commandWind.set(command,{owner,snapshot});
  }
  windBindings(command:GPUCommandContext):GlobalWindBindings|undefined{
    const expected=this.commandWind.get(command);
    if(expected===undefined)return undefined;
    const publication=expected.owner.publicationFor(command);
    return publication!==null&&sameGlobalWindSnapshot(publication.snapshot,expected.snapshot)?publication.bindings:undefined;
  }
  private windEntries(command:GPUCommandContext,first:number):GPUBindGroupEntry[]{
    if(!this.hasWindGeometry)return [];
    const wind=this.windBindings(command);
    if(wind===undefined)throw new GlobalWindPublicationPendingError("conflicting-snapshot");
    return [{binding:first,resource:{buffer:wind.uniformBuffer}},
      {binding:first+1,resource:wind.textureView},{binding:first+2,resource:wind.sampler}];
  }
  get wpoMembershipCurrent():boolean{return this.wpoMembershipMatches;}
  get hasWindGeometry():boolean{return Boolean(this.wpoMembershipKey);}
  get wpoAuxiliaryReady():boolean{return this.wpoMembershipMatches&&!this.wpoUnavailable&&(!this.hasWindGeometry||this.wpoEncoded);}
  private missingFeedbackRing:GpuGeometryDemandReadbackRingV1|null=null;
  private missingFeedbackSerial=0;
  private missingFeedbackOverflow=0;
  private missingFeedbackCount=0;
  private readonly missingRequestByLeaf=new Map<number,GiMissingSubtreeRequest>();
  private feedbackCommand:GPUCommandContext|null=null;
  private readonly feedbackQualification=new WeakMap<GPUCommandContext,Promise<boolean>>();
  private readonly feedbackResolvers=new Map<number,(qualified:boolean)=>void>();
  /** Actual existing command feedback only. No extra copy/submit/map. A
   * conservative intersected missing subtree invalidates full startup coverage. */
  missingGeometryQualification(command:GPUCommandContext):Promise<boolean>{
    if(!this.leasesValid||!this.valid)return Promise.resolve(false);
    if(!this.hasMissingSubtrees)return Promise.resolve(true);
    return this.feedbackQualification.get(command)??Promise.resolve(false);
  }
  get hasMissingSubtrees():boolean{return (this.index?.missingSubtreeCount??0)>0;}
  get missingFeedbackEvidence(){return {subtrees:this.index.missingSubtreeCount,requests:this.missingFeedbackCount,overflow:this.missingFeedbackOverflow};}
  private get feedbackBytes():number{return this.hasMissingSubtrees?GI_SCENE_MISSING_FEEDBACK_WORDS*4:0;}
  override get byteLength():number{return super.byteLength+(this.missingFeedbackRing!=null?3*this.feedbackBytes:0);}
  private metaDelta: {previousRevision:number; delta:GeometryQueryInstanceDelta; topChanged:boolean} | null = null;
  private readonly leaseAddressEpoch: number;
  private readonly stackDepth: number;
  private readonly maxWaves: number;
  private readonly stackOptions?: GiSceneQueryStackOptions;
  private standaloneTraceCached: TracePipelinePair | null;
  private standaloneTraceUncached: TracePipelinePair | null;
  private standaloneTracePending: Promise<void> | null = null;
  private solidSpawnTrace:TracePipelinePair|null=null;
  // One actual-demand indirect pair per spawn mode, sharing this query owner.
  // Certified topology uses no continuation arena; unproven topology keeps
  // the complete continuation envelope but neither pays diagnostic per-ray counters.
  private productionIndirectTrace:TracePipelinePair|null=null;
  private productionIndirectSolidSpawnTrace:TracePipelinePair|null=null;
  private async prepareProductionIndirectTrace(base:TracePipelinePair|null,solidSpawn:boolean,priority:PipelineCompilationPriority):Promise<void>{
    const depth=giCertifiedIndirectStackDepth(this.retainedStackCertificate?.maxEntries??null,this.stackDepth,this.maxWaves,this.leafCount);
    // Explicit finite-stack and capacity controls retain full diagnostic conservation.
    if(!base?.multiWave||this.stackOptions!==undefined)return;
    try{
      const bankCount=this.residentBankCount;
      const compile=this.clusterHeadersEnabled?compileCachedTracePipeline:compileUncachedTracePipeline;
      const pair=await compile(this.device,bankCount,priority,depth??this.stackDepth,this.hasMissingSubtrees,this.hasWindGeometry,solidSpawn,depth!==null,false);
      if(this.valid&&pair&&!pair.accountsHeaders){
        if(solidSpawn)this.productionIndirectSolidSpawnTrace=pair;else this.productionIndirectTrace=pair;
      }
    }catch{ /* Unsupported optional PSO leaves canonical full-envelope route intact. */ }
  }
  private screenCandidateTrace:TracePipelinePair|null=null;
  private screenCandidatePending:Promise<boolean>|null=null;
  get screenCandidateTraceReady():boolean{return this.screenCandidateTrace!==null&&!captureAmortizationOff("revert.transport-screen-candidate");}
  prepareScreenCandidateTrace(solidSpawn=true):Promise<boolean>{
    if(!solidSpawn||!this.clusterHeadersEnabled||this.stackOptions!==undefined||!this.rasterSpawnRows||captureAmortizationOff("revert.transport-screen-candidate"))return Promise.resolve(false);
    if(this.screenCandidateTrace)return Promise.resolve(true);
    if(this.screenCandidatePending)return this.screenCandidatePending;
    const depth=giCertifiedIndirectStackDepth(this.retainedStackCertificate?.maxEntries??null,this.stackDepth,this.maxWaves,this.leafCount);
    // No specialization may shrink the actual continuation envelope when topology
    // is unproved. Candidate/row inputs are additional real storage bindings.
    const needed=giCwbvh8TraceStorageBindings(this.residentBankCount,false,depth===null)+2;
    if(this.device.limits.maxStorageBuffersPerShaderStage<needed)return Promise.resolve(false);
    const task=compileCachedTracePipeline(this.device,this.residentBankCount,PipelineCompilationPriority.Normal,depth??this.stackDepth,this.hasMissingSubtrees,this.hasWindGeometry,true,depth!==null,false,true)
      .then(pair=>{if(this.valid&&pair)this.screenCandidateTrace=pair;return this.screenCandidateTrace!==null;},()=>false)
      .finally(()=>{this.screenCandidatePending=null;});
    this.screenCandidatePending=task;return task;
  }
  private readonly compactFactPairs=new Map<number,TracePipelinePair>();
  private readonly compactFactPending=new Map<number,Promise<boolean>>();
  private compactFactKey(solidSpawn:boolean,screenCandidate:boolean,prefilledFacts=false,selectedOrder=false,currentAddressHints=false):number{return Number(solidSpawn)+2*Number(screenCandidate)+4*Number(captureAmortizationOff("revert.transport-certified-query-wave"))+8*Number(prefilledFacts)+16*Number(selectedOrder)+32*Number(currentAddressHints);}
  compactFactTraceReady(solidSpawn=false,screenCandidate=false,allowPrefilledFacts=false,selectedOrder=false,currentAddressHints=false):boolean{return this.compactFactPairs.has(this.compactFactKey(solidSpawn,screenCandidate,allowPrefilledFacts,selectedOrder,currentAddressHints));}
  /** GI source reuse needs the exact production cache address, not restored diagnostic counters. */
  compactSourceFactReady(solidSpawn=false):boolean{return this.clusterHeadersEnabled&&!captureAmortizationOff("revert.transport-certified-query-wave")&&this.compactFactTraceReady(solidSpawn,false,false);}
  prepareCompactFactTrace(solidSpawn=false,screenCandidate=false,allowPrefilledFacts=false,selectedOrder=false,currentAddressHints=false):Promise<boolean>{
    const key=this.compactFactKey(solidSpawn,screenCandidate,allowPrefilledFacts,selectedOrder,currentAddressHints);
    if(this.compactFactPairs.has(key))return Promise.resolve(true);
    const prior=this.compactFactPending.get(key);if(prior)return prior;
    if(this.stackOptions!==undefined||!this.standaloneTraceSupported||screenCandidate&&(!this.clusterHeadersEnabled||!this.rasterSpawnRows))return Promise.resolve(false);
    const diagnostics=captureAmortizationOff("revert.transport-certified-query-wave");
    if(allowPrefilledFacts&&(!this.clusterHeadersEnabled||this.distance!==undefined||this.domain!==undefined||diagnostics))return Promise.resolve(false);
    const specialization:GiExactTraceSpecialization={distance:this.distance!==undefined,domain:this.domain!==undefined,opticalClosest:true,accountWork:diagnostics,prefilledFacts:allowPrefilledFacts};
    const depth=diagnostics?null:giCertifiedIndirectStackDepth(this.retainedStackCertificate?.maxEntries??null,this.stackDepth,this.maxWaves,this.leafCount);
    if(selectedOrder&&(depth===null||diagnostics||!this.clusterHeadersEnabled||screenCandidate||allowPrefilledFacts))return Promise.resolve(false);
    if(currentAddressHints&&(depth===null||diagnostics||!this.clusterHeadersEnabled||selectedOrder||allowPrefilledFacts))return Promise.resolve(false);
    const needed=giCwbvh8TraceStorageBindings(this.residentBankCount,selectedOrder,depth===null)+2*Number(screenCandidate)-2*Number(!specialization.distance);
    if(this.device.limits.maxStorageBuffersPerShaderStage<needed)return Promise.resolve(false);
    const args=[this.device,this.residentBankCount,PipelineCompilationPriority.Normal,depth??this.stackDepth,this.hasMissingSubtrees,this.hasWindGeometry,solidSpawn,depth!==null,false] as const;
    const task=(this.clusterHeadersEnabled?compileCachedTracePipeline(...args,screenCandidate,true,specialization,selectedOrder,currentAddressHints):compileUncachedTracePipeline(...args,true,specialization))
      .then(pair=>{if(this.valid&&pair)this.compactFactPairs.set(key,pair);return this.compactFactPairs.has(key);},()=>false)
      .finally(()=>{this.compactFactPending.delete(key);});
    this.compactFactPending.set(key,task);return task;
  }
  private selectCompactFactTrace(solidSpawn:boolean,screenCandidates?:GPUBuffer,count=0,allowPrefilledFacts=false,selectedOrder=false,currentAddressHints=false):TracePipelinePair|null{
    if(selectedOrder)return this.compactFactPairs.get(this.compactFactKey(solidSpawn,false,false,true))??null;
    const screen=screenCandidates!==undefined&&screenCandidates.size>=count*16;
    if(currentAddressHints)return this.compactFactPairs.get(this.compactFactKey(solidSpawn,screen,false,false,true))??null;
    return (allowPrefilledFacts?(screen?this.compactFactPairs.get(this.compactFactKey(solidSpawn,true,true)):null)??this.compactFactPairs.get(this.compactFactKey(solidSpawn,false,true)):null)??(screen?this.compactFactPairs.get(this.compactFactKey(solidSpawn,true)):null)??this.compactFactPairs.get(this.compactFactKey(solidSpawn,false))??null;
  }
  private selectProductionIndirectTrace(solidSpawn:boolean,screenCandidates?:GPUBuffer,count=0):TracePipelinePair|null{
    if(solidSpawn&&screenCandidates&&screenCandidates.size>=count*16&&this.screenCandidateTraceReady&&this.rasterSpawnRows)return this.screenCandidateTrace;
    return captureAmortizationOff("revert.transport-certified-query-wave")?null:solidSpawn?this.productionIndirectSolidSpawnTrace:this.productionIndirectTrace;
  }
  private solidSpawnPending:Promise<void>|null=null;
  get solidSpawnTraceReady():boolean{return this.solidSpawnTrace!==null;}
  ensureSolidSpawnTrace(priority=PipelineCompilationPriority.Normal):Promise<void>{
    if(!this.standaloneTraceSupported||this.solidSpawnTrace)return Promise.resolve();
    if(this.solidSpawnPending)return this.solidSpawnPending;
    const bankCount = this.leases[0]?.banks.length ?? 1;
    const task=(this.clusterHeadersEnabled?compileCachedTracePipeline(this.device,bankCount,priority,this.stackDepth,this.hasMissingSubtrees,this.hasWindGeometry,true):compileUncachedTracePipeline(this.device,bankCount,priority,this.stackDepth,this.hasMissingSubtrees,this.hasWindGeometry,true)).then(async pipe=>{
      if(pipe!==null){if(pipe.multiWave)this.ensureMinimumMultiWave();this.solidSpawnTrace=pipe;await this.prepareProductionIndirectTrace(pipe,true,priority);}
    }).finally(()=>{if(this.solidSpawnPending===task)this.solidSpawnPending=null;});
    this.solidSpawnPending=task;return task;
  }
  private multiWaveLayout: QueryArenaLayout | null = null;
  private multiWaveArena: GPUBuffer | null = null;
  private multiWaveArgs: readonly [GPUBuffer, GPUBuffer] | null = null;
  private multiWaveUniforms: readonly GPUBuffer[] = [];
  private sharedResetHeader:{arena:GPUBuffer;buffer:GPUBuffer}|null=null;
  private sharedPrepared:{command:GPUCommandContext;count:number;layout:QueryArenaLayout|null;solidSpawn:boolean;certifiedWave:boolean;pair:TracePipelinePair;screenCandidates?:GPUBuffer}|null=null;
  private sharedPassReceipt:{commandId:number;queries:number;resetDispatches:number}|null=null;
  get lastSharedPassReceipt(){return this.sharedPassReceipt;}
  /** Prepare producers and any arena growth before opening external compute pass. */
  prepareSharedIndirect(command:GPUCommandContext,count:number,solidSpawn=false,screenCandidates?:GPUBuffer,compactFacts=false,allowPrefilledFacts=false,selectedOrder=false):boolean{
    this.ensureTopLevelBuilt(command);
    const specialized=compactFacts?this.selectCompactFactTrace(solidSpawn,screenCandidates,count,allowPrefilledFacts,selectedOrder):this.selectProductionIndirectTrace(solidSpawn,screenCandidates,count);
    if(compactFacts&&!specialized)return false;
    const pair=specialized??(solidSpawn?this.solidSpawnTrace:(this.clusterHeadersEnabled?this.standaloneTraceCached:this.standaloneTraceUncached));
    if(!pair)return false;
    let layout:QueryArenaLayout|null=null;
    if(pair.multiWave){
      const reserve=alignedAllocBytes(this.maxWaves*QUERY_HEADER_BYTES);
      layout=this.ensureMultiWaveBuffers(command,count);
      const arena=this.multiWaveArena!;
      if(this.sharedResetHeader&&this.sharedResetHeader.arena!==arena){
        this.retireQueryScratch([this.sharedResetHeader.buffer]);this.sharedResetHeader=null;
      }
      if(!this.sharedResetHeader){
        if(this.byteLength+reserve>this.maximumBytes)return false;
        const words=buildQueryHeaderInitWords(layout,{kind:QUERY_KIND.CLOSEST_HIT,layoutEpoch:this.leaseAddressEpoch,wave0Count:0,indirectWave0:true});
        const buffer=this.allocate("CWBVH-8 immutable indirect header reset",words.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
        this.device.queue.writeBuffer(buffer,0,words);
        this.sharedResetHeader={arena,buffer};
      }
      this.observeQueryScratch(command,this.sharedResetHeader.buffer);
    }
    if(this.sharedPrepared?.command!==command){
      const release=()=>{if(this.sharedPrepared?.command===command)this.sharedPrepared=null;};
      command.observeSubmission({submitted:release,aborted:release,failed:release});
    }
    const certifiedWave=(specialized!==null&&!specialized.multiWave)||(layout!==null&&this.prepareCertifiedQueryWave());
    this.sharedPrepared={command,count,layout,solidSpawn,certifiedWave,pair,screenCandidates:pair.screenCandidate?screenCandidates:undefined};
    return true;
  }
  private retainedStackCertificate:GiSceneTraversalStackCertificate|null=null;
  get queryStackTopologyCertificate(){return this.retainedStackCertificate;}
  private certifiedWaveConfig:GPUBuffer|null=null;
  private waveRouteEvidence:{commandId:number;queries:number;certifiedRequests:number;fullEnvelopeRequests:number;singlePipelineRequests:number;
    arenaFreeRequests:number;telemetryFreeRequests:number;wave0Dispatches:number;continuationDispatches:number;bound:number|null;stack:number;eligible:boolean}|null=null;
  private queryHeadersCurrent=false;
  get lastQueryWaveRouteEvidence(){return this.waveRouteEvidence;}
  private prepareCertifiedQueryWave():boolean{
    const proof=this.retainedStackCertificate,layout=this.multiWaveLayout;
    if(!proof||proof.maxEntries>this.stackDepth||this.leafCount>65536||!layout||layout.maxWaves<=1||
      captureAmortizationOff("revert.transport-certified-query-wave"))return false;
    if(this.certifiedWaveConfig===null){
      if(this.byteLength+16>this.maximumBytes)return false;
      const cfg=this.allocate("CWBVH-8 certified one-wave guard",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
      // Physical stack remains unchanged. If the impossible spill branch is
      // reached, maxWaves=1 makes it fail closed to the original explicit
      // Unknown instead of yielding to a continuation we did not dispatch.
      this.device.queue.writeBuffer(cfg,0,Uint32Array.of(0,1,layout.spillWordOffset,0));
      this.certifiedWaveConfig=cfg;
    }
    return true;
  }
  private readonly queryScratchUsers=new WeakMap<GPUBuffer,{commands:WeakSet<GPUCommandContext>;pending:Set<Promise<void>>}>();
  private multiWaveArenaAllocations=0;
  private multiWaveArenaRetirements=0;
  private multiWaveEvidence:{commandId:number;requests:number;growths:number;reuses:number;requestedCont:number;requestedSpill:number;
    admittedCont:number;admittedSpill:number;arenaBytes:number;arenaSerial:number;allocations:number;retirements:number;
    budgetLimited:boolean;ownerBytes:number;ownerMaximumBytes:number}|null=null;
  get lastMultiWaveArenaEvidence(){return this.multiWaveEvidence;}
  // Observe this specific scratch allocation, not merely the query owner:
  // an overlapping encoder may still reference an arena which was superseded.
  private observeQueryScratch(command:GPUCommandContext,buffer:GPUBuffer):void{
    let users=this.queryScratchUsers.get(buffer);
    if(!users){users={commands:new WeakSet(),pending:new Set()};this.queryScratchUsers.set(buffer,users);}
    if(users.commands.has(command))return;
    users.commands.add(command);
    const pending=users.pending;
    const settled=command.gpuDone.catch(error=>{if(!command.isAborted)throw error;});
    pending.add(settled);
    void settled.then(()=>pending.delete(settled),()=>undefined);
  }
  private retireQueryScratch(buffers:readonly GPUBuffer[]):void{
    for(const buffer of buffers){
      const pending=this.queryScratchUsers.get(buffer)?.pending;
      if(!pending||pending.size===0)this.releaseUnsubmitted([buffer]);
      else this.releaseAfterFence([buffer],Promise.all([...pending]).then(()=>undefined));
    }
  }
  /** A declared multi-wave route needs these fixed controls even if continuation
   * capacity is zero. Reserve them inside the real owner budget, never as an
   * unaccounted raw GPU allocation after a failed capacity negotiation. */
  private ensureMinimumMultiWave():void{
    if(this.multiWaveArena!==null)return;
    const layout=computeQueryArenaLayout(0,0,this.maxWaves);
    const total=alignedAllocBytes(layout.totalBytes)+2*alignedAllocBytes(layout.argsBankBytes)+16*this.maxWaves;
    if(this.byteLength+total>this.maximumBytes)throw new RangeError("GI query minimum multi-wave protocol exceeds admitted owner bytes");
    const created:GPUBuffer[]=[];
    const alloc=(label:string,size:number,usage:number)=>{const b=this.allocate(label,size,usage);created.push(b);return b;};
    try{
      const arena=alloc("CWBVH-8 QueryHeader + continuation arena",layout.totalBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC);
      const argsUsage=GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST;
      const args:[GPUBuffer,GPUBuffer]=[alloc("CWBVH-8 multi-wave indirect args A",layout.argsBankBytes,argsUsage),
        alloc("CWBVH-8 multi-wave indirect args B",layout.argsBankBytes,argsUsage)];
      const uniforms:GPUBuffer[]=[];
      for(let w=0;w<this.maxWaves;w++){
        const u=alloc(`CWBVH-8 wave ${w} cfg`,16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
        // spillWordOffset depends only on immutable maxWaves, not cont/spill capacity.
        this.device.queue.writeBuffer(u,0,Uint32Array.of(w,this.maxWaves,layout.spillWordOffset,((w+1)>>>1)*4));
        uniforms.push(u);
      }
      this.multiWaveArena=arena;this.multiWaveLayout=layout;this.multiWaveArgs=args;this.multiWaveUniforms=uniforms;this.multiWaveArenaAllocations++;
    }catch(error){this.releaseUnsubmitted(created);throw error;}
  }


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
    stackOptions?: GiSceneQueryStackOptions,
    wpoPipeline?:GPUComputePipeline,
    wpoPlan?:WorldWpoAuxPlan,
    wpoMembershipKey=""
  ) {
    super(device, accountingOwner, maximumBytes, accounting);
    this.stackOptions = stackOptions;
    this.wpoPipeline=wpoPipeline??null;
    this.wpoMembershipKey=wpoMembershipKey;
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
    for(const request of this.index.missingRequests)this.missingRequestByLeaf.set(request.leafIndex,request);
    try {
      if(this.standaloneTraceCached?.multiWave||this.standaloneTraceUncached?.multiWave)this.ensureMinimumMultiWave();
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      const maximumBinding = device.limits.maxStorageBufferBindingSize;
      const outerNodeCount = this.index.cwbvh8NodeCount;
      const outerLeafCount = this.index.cwbvh8LeafCount;
      const leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, Math.min(GI_SCENE_INSTANCE_LIMIT, source.count))));
      const extraSubNodes = outerLeafCount * 5;
      const extraSubLeaves = outerLeafCount * 32;
      const subNodeBytes = (outerNodeCount + extraSubNodes) * GI_CWBVH8_NODE_BYTES;
      const subLeafBytes = (outerLeafCount + extraSubLeaves) * GI_CWBVH8_LEAF_BYTES;
      const clusterHeaderBytes = outerLeafCount * GI_CWBVH8_CLUSTER_HEADER_BYTES;
      const instCwbvhBytes = Math.max(16, source.count * 16);
      const lbvhBytes = leafCount > GI_SCENE_FAST_TOP_LIMIT ? leafCount * 16 + Math.ceil(leafCount / 256) * 1024 + 512 : 0;
      const maxWorkgroupsPerDim = device.limits.maxComputeWorkgroupsPerDimension;
      const buildGroupsY = outerLeafCount > 0 ? Math.ceil(outerLeafCount / 65535) : 0;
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
      const canCache =
        cacheTriangles &&
        bankPipelines.buildTriangles !== null &&
        outerLeafCount > 0 &&
        buildGroupsY <= maxWorkgroupsPerDim &&
        this.index.directoryBytes + clusterHeaderBytes <= maximumBinding &&
        estBase +
          alignedAllocBytes(this.index.nodeWords.byteLength) +
          alignedAllocBytes(this.index.leafWords.byteLength + this.feedbackBytes) +
          alignedAllocBytes(clusterHeaderBytes) +
          16 <=
          maximumBytes;
      const canSubdivide =
        canCache &&
        this.index.missingSubtreeCount === 0 &&
        outerNodeCount + extraSubNodes <= 0x00ffffff &&
        outerLeafCount + extraSubLeaves <= 0x00ffffff &&
        Math.max(subNodeBytes, subLeafBytes + this.feedbackBytes) <= maximumBinding &&
        estBase +
          alignedAllocBytes(subNodeBytes) +
          alignedAllocBytes(subLeafBytes + this.feedbackBytes) +
          alignedAllocBytes(clusterHeaderBytes) +
          16 <=
          maximumBytes;
      const nodeBufferBytes = canSubdivide ? subNodeBytes : this.index.nodeWords.byteLength;
      const leafBufferBytes = canSubdivide ? subLeafBytes : this.index.leafWords.byteLength;
      const baseDirBytes = this.index.directoryBytes + (canCache ? clusterHeaderBytes : 0);
      const plannedAuxBytes = (wpoPlan?.rows.length ?? 0) > 0 ? wpoPlan!.wordCount * 4 : 0;
      const auxBytes =
        canCache &&
        baseDirBytes + plannedAuxBytes <= maximumBinding &&
        estBase +
          alignedAllocBytes(nodeBufferBytes) +
          alignedAllocBytes(leafBufferBytes + this.feedbackBytes) +
          alignedAllocBytes(clusterHeaderBytes) +
          32 +
          2 * plannedAuxBytes <=
          maximumBytes
          ? plannedAuxBytes
          : 0;
      const psForHot = source.physicalSlots;
      let maxPhysEst = Math.max(0, source.count);
      if (psForHot !== undefined) {
        for (let ord = 0; ord < psForHot.length; ord++) {
          const s = psForHot[ord]!;
          if (s >= maxPhysEst) {
            maxPhysEst = s + 1;
          }
        }
      }
      const physMapBytesEst = Math.max(4, Math.ceil(maxPhysEst / 4) * 4) * 4;
      const usedBeforeHotCache =
        estBase +
        alignedAllocBytes(nodeBufferBytes) +
        alignedAllocBytes(leafBufferBytes + this.feedbackBytes) +
        alignedAllocBytes(clusterHeaderBytes) +
        alignedAllocBytes(physMapBytesEst) +
        64 +
        2 * auxBytes;
      const coreBaseReserve =
        alignedAllocBytes(leafCount * 64) +
        alignedAllocBytes(instCwbvhBytes) +
        alignedAllocBytes(source.sourceSnapshot.size) +
        alignedAllocBytes(source.records.size) +
        alignedAllocBytes(baseDirBytes + auxBytes) +
        alignedAllocBytes(physMapBytesEst) +
        65536;
      const remainingDirBindingTris = Math.floor(
        Math.max(0, maximumBinding - (baseDirBytes + auxBytes)) / GI_CWBVH8_TRIANGLE_BYTES
      );
      const remainingCoreBindingTris = Math.floor(
        Math.max(0, maximumBinding - coreBaseReserve) / GI_CWBVH8_TRIANGLE_BYTES
      );
      const remainingBudgetTris = Math.floor(
        Math.max(0, maximumBytes - usedBeforeHotCache - coreBaseReserve) / (2 * GI_CWBVH8_TRIANGLE_BYTES)
      );
      const hotTriCapacity = canCache
        ? Math.max(
            0,
            Math.min(
              this.index.primitives,
              GI_HOT_TRIANGLE_CACHE_MAX_TRIS,
              remainingDirBindingTris,
              remainingCoreBindingTris,
              remainingBudgetTris
            )
          )
        : 0;
      const hotTriBytes = hotTriCapacity * GI_CWBVH8_TRIANGLE_BYTES;
      const hotTriWordOffset = (baseDirBytes + auxBytes) / 4;
      const totalDirectoryBytes = baseDirBytes + auxBytes + hotTriBytes;
      if (
        Math.max(
          totalDirectoryBytes,
          nodeBufferBytes,
          leafBufferBytes + this.feedbackBytes,
          this.index.assetWords.byteLength
        ) > maximumBinding
      ) {
        throw new RangeError("GI scene index exceeds its storage binding limit");
      }
      this.clusterHeadersEnabled = canCache;
      this.clusterHeaderWordOffset = this.index.directoryBytes / 4;
      this.outerClusterCount = outerLeafCount;
      this.hotTriangleCacheCapacity = hotTriCapacity;
      this.hotTriangleCacheBytes = hotTriBytes;
      this.wpoTailOffsetWords = baseDirBytes / 4;
      this.wpoTailWords = auxBytes / 4;
      this.wpoUnavailable = this.hasWindGeometry && auxBytes === 0;
      this.directories = this.allocate(
        "retained directory heap and VG cluster decode headers",
        totalDirectoryBytes,
        storage | GPUBufferUsage.COPY_SRC
      );
      this.cwbvh8Nodes = this.allocate("Merged-CWBVH-8 nodes (80 B)", nodeBufferBytes, storage);
      this.cwbvh8Leaves = this.allocate("Merged-CWBVH-8 leaves (16 B)", leafBufferBytes+this.feedbackBytes,
        storage|(this.feedbackBytes>0?GPUBufferUsage.COPY_SRC:0));
      const leafBounds = this.allocate(
        "CWBVH-8 refit leaf bounds",
        outerLeafCount * 32,
        GPUBufferUsage.STORAGE | (this.index.missingLeafBounds!==null?GPUBufferUsage.COPY_DST:0)
      );
      if(this.index.missingLeafBounds!==null)this.device.queue.writeBuffer(leafBounds,0,this.index.missingLeafBounds);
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
      this.limits = this.allocate("query limits", this.hasWindGeometry?32:16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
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

      if(this.hasWindGeometry&&canCache){
        this.wpoInfo=this.allocate("World WPO exact aux info",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(this.wpoInfo,0,new Uint32Array([this.wpoTailOffsetWords,this.wpoTailWords,this.index.primitives,0]));
      }
      if(this.wpoTailWords>0&&wpoPlan!==undefined&&this.wpoPipeline!==null){
        this.wpoScratch=this.allocate("World exact WPO source decode scratch",this.wpoTailWords*4,
          GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(this.wpoScratch,0,wpoPlan.directoryWords.buffer as ArrayBuffer,
          wpoPlan.directoryWords.byteOffset,wpoPlan.directoryWords.byteLength);
        this.wpoRows=wpoPlan.rows.length;
        this.wpoGroup=device.createBindGroup({layout:this.wpoPipeline.getBindGroupLayout(0),
          entries:[...this.leases[0]!.banks.map((buffer,binding)=>({binding,resource:{buffer}})),
            {binding:4,resource:{buffer:this.directories}},{binding:5,resource:{buffer:this.wpoScratch}}]});
      }
      let buildCfg: GPUBuffer | null = null;
      if (canCache) {
        buildCfg = this.allocate(
          "CWBVH-8 cluster header & micro-tree config",
          32,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        );
        device.queue.writeBuffer(
          buildCfg,
          0,
          Uint32Array.of(
            outerNodeCount,
            outerLeafCount,
            canSubdivide ? 1 : 0,
            this.clusterHeaderWordOffset,
            hotTriWordOffset,
            hotTriCapacity,
            0,
            0
          )
        );
        const bankEntries: GPUBindGroupEntry[] = leases[0]!.banks.map((buffer, binding) => ({
          binding,
          resource: { buffer }
        }));
        const group = device.createBindGroup({
          layout: bankPipelines.buildTriangles!.getBindGroupLayout(0),
          entries: [
            ...bankEntries,
            { binding: 4, resource: { buffer: this.directories } },
            { binding: 6, resource: { buffer: buildCfg } },
            { binding: 7, resource: { buffer: this.cwbvh8Nodes } },
            { binding: 8, resource: { buffer: this.cwbvh8Leaves } }
          ]
        });
        this.triangleBuild = {
          group,
          groupsX: Math.min(outerLeafCount, 65535),
          groupsY: buildGroupsY
        };
      } else {
        this.triangleBuild = null;
      }
      this.initialBuildScratch = [
        leafBounds,
        nodeBounds,
        order,
        segments,
        ...(buildCfg !== null ? [buildCfg] : [])
      ];

      this.retainedStackCertificate=giScenePackedTraversalStackCertificate(this.index,canCache&&canSubdivide);
      device.queue.writeBuffer(this.cwbvh8Nodes, 0, this.index.nodeWords);
      device.queue.writeBuffer(this.cwbvh8Leaves, this.feedbackBytes, this.index.leafWords);
      device.queue.writeBuffer(order, 0, this.index.order);
      device.queue.writeBuffer(segments, 0, segmentWords);
      device.queue.writeBuffer(this.assets, 0, this.index.assetWords);
      device.queue.writeBuffer(this.limits, 0, new Uint32Array(this.hasWindGeometry?
        [source.count,256,this.clusterHeaderWordOffset,leafCount,this.wpoTailOffsetWords,this.wpoTailWords,this.index.primitives,0]:
        [source.count,256,this.clusterHeaderWordOffset,leafCount]));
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
            compileCachedTracePipeline(device, bankCount, priority)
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
    // A retained geometry generation may still serve inline consumers on a
    // device that cannot create its standalone trace profile.
    const minStorage = 6 + bankCount;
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
    const clusterHeaderBytes = outerLeafCount * GI_CWBVH8_CLUSTER_HEADER_BYTES;
    const instCwbvhBytes = Math.max(16, source.count * 16);
    const lbvhBytes = useLbvh ? leafCount * 16 + Math.ceil(leafCount / 256) * 1024 + 512 : 0;
    const buildGroupsY = outerLeafCount > 0 ? Math.ceil(outerLeafCount / 65535) : 0;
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
      buildGroupsY <= device.limits.maxComputeWorkgroupsPerDimension &&
      index.directoryBytes + clusterHeaderBytes <= maximumBinding &&
      estBase + alignedAllocBytes(clusterHeaderBytes) + 16 <= maximumBytes;
    const stackDepth = Math.max(1, Math.min(64, Math.floor(stackOptions?.stackDepth ?? GI_CWBVH8_LDS_STACK_DEPTH)));
    const membership=source.geometryKeys!==undefined&&source.instanceFlags!==undefined
      ?worldWpoAssetMembership({geometryKeys:source.geometryKeys,instanceFlags:source.instanceFlags}):null;
    const [basePipelines, bankPipelines] = await compileQueryPipelines(device, bankCount, {
      useLbvh,
      canCache,
      needTrace: needStandaloneTrace && device.limits.maxStorageBuffersPerShaderStage >= giCwbvh8TraceStorageBindings(bankCount),
      partial:index.missingSubtreeCount>0,
      withWpo:(membership?.size??0)>0,
      withSourceHeight:source.instanceFlags?.some(f=>(f&GPU_INSTANCE_FLAGS.AuthoredSourceHeight)!==0)===true,
      stackDepth
    });
    const membershipKey=membership===null?"":[...membership].sort().join("|");
    let wpoPlan:WorldWpoAuxPlan|undefined;
    if(membership?.size&&canCache){
      try{
        const baseDirBytes = index.directoryBytes + clusterHeaderBytes;
        wpoPlan=worldWpoAuxPlan({geometryKeys:source.geometryKeys!,instanceFlags:source.instanceFlags!},index,leases,
          Math.min(maximumBinding - baseDirBytes, Math.floor((maximumBytes - estBase - clusterHeaderBytes) / 2)));
      }catch(error){if(!(error instanceof RangeError))throw error;}
    }
    const wpoPipeline=wpoPlan!==undefined&&wpoPlan.rows.length>0?await compileWpoAux(device,bankCount):undefined;
    const query=new GiSceneQuery(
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
      stackOptions,
      wpoPipeline,
      wpoPlan,
      membershipKey
    );
    const base=query.clusterHeadersEnabled?query.standaloneTraceCached:query.standaloneTraceUncached;
    await query.prepareProductionIndirectTrace(base,false,PipelineCompilationPriority.Normal);
    return query;
  }

  /** Multi-wave QueryHeader arena buffer (first `queryHeaderWaveCount * 64` bytes hold `QueryHeader[0..maxWaves-1]`). */
  get physicalOrdinalBuffer():GPUBuffer {return this.physToOrdinal;}
  private rasterSpawnRowsCache:GPUBuffer|null|undefined;
  private sceneSurfaceRowsCache:Uint32Array|null=null;
  private sceneSurfaceMissingAssetsCache:ReadonlySet<string>|null=null;
  private sceneSurfaceGridCompleteAssetsCache:ReadonlySet<string>|null=null;
  /** Full actual current cut coverage, not merely the existence of a fine
   * source row. Coarse/ambiguous/omitted cluster identities or missing asset
   * groups remain independent world-query debt. */
  get sceneSurfaceGridCompleteAssets():ReadonlySet<string>|null {
    if(!this.valid||!this.leasesValid)return null;
    void this.rasterSpawnRows;
    return this.sceneSurfaceGridCompleteAssetsCache;
  }
  /** Actual missing exact-cut source asset identity, not whole-scene partial flag. */
  get sceneSurfaceMissingAssets():ReadonlySet<string>|null {
    if(!this.valid||!this.leasesValid)return null;
    if(this.sceneSurfaceMissingAssetsCache)return this.sceneSurfaceMissingAssetsCache;
    const assets=new Set<string>();
    for(const lease of this.leases){const index=geometryQueryIndex(lease.cut.descriptor);
      for(const group of lease.cut.missingGroups??[]){if(group<0||group>=index.groupCount)return null;
        const local=index.view.getUint32(index.groups+group*GEOMETRY_QUERY_GROUP_BYTES+4,true);
        assets.add(lease.productTableSlot+":"+lease.productGeneration+":"+(lease.assetReferenceBegin+local));
      }
    }
    if(this.hasMissingSubtrees&&assets.size===0)return null;
    this.sceneSurfaceMissingAssetsCache=assets;return assets;
  }
  /** Same immutable retained exact-cut row truth as rasterSpawnRows. No geometry decode/readback. */
  get sceneSurfaceRows():Uint32Array|null {
    if(!this.valid||!this.leasesValid)return null;
    void this.rasterSpawnRows;return this.sceneSurfaceRowsCache;
  }
  /** One immutable actual exact cut map, built only on first certified
   * reflection spawn demand. No raster descriptor slot is used as a query
   * address. Coarse/missing/ambiguous rows are never certified. */
  get rasterSpawnRows():GPUBuffer|null{
    if(this.rasterSpawnRowsCache!==undefined)return this.rasterSpawnRowsCache;
    this.rasterSpawnRowsCache=null;
    if(!this.valid||!this.leasesValid)return null;
    // The immutable outer leaf identity is the cache header index used by the
    // exact traversal, not an index inferred from raster cluster ordinal.
    const actualLeaves=new Map<string,number>();const stride=GI_CWBVH8_LEAF_BYTES/4;
    for(let i=0;i<this.index.cwbvh8LeafCount;i++){
      const k=this.index.leafWords[i*stride]+":"+this.index.leafWords[i*stride+1];
      actualLeaves.set(k,actualLeaves.has(k)?0xffffffff:i);
    }    const rows:number[][]=[];let ci=0;
    const expected=new Map<string,number>();
    for(const lease of this.leases){
      const ix=geometryQueryIndex(lease.cut.descriptor);let begin=0;
      for(const segment of lease.segments){
        const copy=this.index.copies[ci++];
        if(!copy||copy.buffer!==segment.metadata||begin+copy.rows>lease.cut.clusters.length)return null;
        for(let row=0;row<copy.rows;row++){
          const cluster=lease.cut.clusters[begin+row]!,at=ix.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES;
          const group=ix.groups+geometryQueryClusterGroup(ix,cluster)*GEOMETRY_QUERY_GROUP_BYTES;
          const asset=ix.view.getUint32(group+4,true);
          const key=lease.productTableSlot+":"+lease.productGeneration+":"+(lease.assetReferenceBegin+asset);
          expected.set(key,(expected.get(key)??0)+1);
          if(ix.view.getUint32(at,true)!==0xffffffff)continue;
          const count=ix.view.getUint32(at+4,true)&65535;
          const word=(copy.offset+GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES+row*GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES)/4;
          if(!Number.isInteger(word)||word>=0x07ffffff||row>=0x02000000||count<1||count>128)continue;
          rows.push([lease.productTableSlot,lease.productGeneration,cluster,lease.assetReferenceBegin+asset,word,row,count,actualLeaves.get(copy.offset/4+":"+row)??0xffffffff]);
        }
        begin+=copy.rows;
      }
      if(begin!==lease.cut.clusters.length)return null;
    }
    if(ci!==this.index.copies.length)return null;
    rows.sort((a,b)=>a[0]!-b[0]!||a[1]!-b[1]!||a[2]!-b[2]!);
    // Multiple rows for the same physical source key cannot certify a unique
    // previous triangle; reject the entire duplicated key rather than guess.
    const same=(a:number[],b:number[])=>a[0]===b[0]&&a[1]===b[1]&&a[2]===b[2];
    const unique=rows.filter((r,i)=>(i===0||!same(r,rows[i-1]!))&&(i+1===rows.length||!same(r,rows[i+1]!)));
    const complete=new Set<string>();const actual=new Map<string,number>();
    for(const row of unique)if(row[7]!==0xffffffff){
      const key=row[0]+":"+row[1]+":"+row[3];actual.set(key,(actual.get(key)??0)+1);
    }
    const missing=this.sceneSurfaceMissingAssets;
    if(missing!==null)for(const [key,count] of expected)if(actual.get(key)===count&&!missing.has(key))complete.add(key);
    this.sceneSurfaceGridCompleteAssetsCache=complete;
    const data=new Uint32Array(Math.max(8,unique.length*8));data.fill(0xffffffff);
    for(let i=0;i<unique.length;i++)data.set(unique[i]!,i*8);
    this.sceneSurfaceRowsCache=data.subarray(0,unique.length*8);
    if(data.byteLength>Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize)||this.byteLength+data.byteLength>this.maximumBytes)return null;
    const buffer=this.allocate("actual raster to exact query source rows",data.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
    this.device.queue.writeBuffer(buffer,0,data);this.rasterSpawnRowsCache=buffer;return buffer;
  }
  get queryHeadersBuffer(): GPUBuffer | null {
    // Arena can exist for earlier or explicit diagnostics. Do not advertise
    // conservation receipts for an ordinary route that did not produce them.
    return this.queryHeadersCurrent?this.multiWaveArena:null;
  }

  /** Number of fully accounted waves tracked in `queryHeadersBuffer`. */
  get queryHeaderWaveCount(): number {
    return this.queryHeadersCurrent?(this.multiWaveLayout?.maxWaves ?? 0):0;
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

  /** This retained query's real standalone binding profile. A cached BVH may
   * contain subdivided leaves that cannot be interpreted by the raw-bank
   * meshlet decoder, so an incompatible cached profile must not silently
   * substitute the uncached trace pipeline. Inline query capability remains. */
  private get standaloneTraceRequiredStorageBuffers():number{
    return giCwbvh8TraceStorageBindings(this.residentBankCount);
  }
  get standaloneTraceSupported():boolean{
    return this.device.limits.maxStorageBuffersPerShaderStage>=this.standaloneTraceRequiredStorageBuffers;
  }

  /** Whether standalone `encode()` trace pipelines are prepared for this query's VG-direct/uncached mode. */
  get standaloneTraceReady(): boolean {
    return this.clusterHeadersEnabled
      ? this.standaloneTraceCached !== null
      : this.standaloneTraceUncached !== null;
  }

  /** Lazily prepares standalone `encode()` trace pipelines when a query originally created for inline-only consumers gains a standalone consumer (e.g. GI toggle OFF -> ON). */
  ensureStandaloneTrace(priority = PipelineCompilationPriority.Normal): Promise<void> {
    if (!this.standaloneTraceSupported || this.standaloneTraceReady) {
      return Promise.resolve();
    }
    if (this.standaloneTracePending !== null) {
      return this.standaloneTracePending;
    }
    const useCache = this.clusterHeadersEnabled;
    const bankCount = this.leases[0]?.banks.length ?? 1;
    const task = (
      useCache
        ? compileCachedTracePipeline(this.device, bankCount, priority, this.stackDepth,this.hasMissingSubtrees,this.hasWindGeometry).then(async (pipe) => {
            if (pipe !== null) {
              if(pipe.multiWave)this.ensureMinimumMultiWave();
              this.standaloneTraceCached = pipe;
              await this.prepareProductionIndirectTrace(pipe,false,priority);
            }
          })
        : compileUncachedTracePipeline(this.device, bankCount, priority, this.stackDepth,this.hasMissingSubtrees,this.hasWindGeometry).then(async (pipe) => {
            if (pipe !== null) {
              if(pipe.multiWave)this.ensureMinimumMultiWave();
              this.standaloneTraceUncached = pipe;
              await this.prepareProductionIndirectTrace(pipe,false,priority);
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

  /** Whether VG-page-direct cluster headers & micro-leaf CWBVH-8 are resident (required for inline shadow & Core8 queries). */
  get hasTriangleCache(): boolean {
    return this.clusterHeadersEnabled;
  }

  get residentBankCount(): number {
    return this.leases?.[0]?.banks?.length ?? 1;
  }

  private get primaryResidentBank(): GPUBuffer | null {
    if (!this.clusterHeadersEnabled) {
      return null;
    }
    return this.leases?.[0]?.banks?.[0] ?? null;
  }

  private sourceHeightAttributes:GPUComputePipeline|null=null;
  private sourceHeightAttributesPending:Promise<GPUComputePipeline|null>|null=null;
  /** Prepare only after actual source material demand appears; ordinary
   * attribute pipeline has neither source context nor extra per-hit work. */
  get sourceHeightContextReady():boolean {
    return this.bankPipelines.resolveSourceHeightAttributes!==null || this.sourceHeightAttributes!==null;
  }
  async prepareSourceHeightContext():Promise<boolean> {
    if(this.sourceHeightContextReady)return true;
    this.sourceHeightAttributesPending??=compileResolveAttributesPipeline(
      this.device,this.leases[0]?.banks.length??1,PipelineCompilationPriority.Normal,this.hasWindGeometry,true);
    const pipe=await this.sourceHeightAttributesPending;
    this.sourceHeightAttributesPending=null;
    this.sourceHeightAttributes=pipe;
    return pipe!==null;
  }

  private readonly rasterOwnerReplayPipelines=new Map<boolean,GPUComputePipeline|null>();
  private readonly rasterOwnerReplayPending=new Set<boolean>();
  /** Private Glass-only exact raster ownership replay. Normal queries never
   * compile or bind this variant. Unsupported capability remains explicit. */
  rasterOwnerReplayState(sourceHeight:boolean):"ready"|"pending"|"unsupported"{
    if(this.rasterOwnerReplayPipelines.has(sourceHeight))return this.rasterOwnerReplayPipelines.get(sourceHeight)?"ready":"unsupported";
    if(!this.rasterOwnerReplayPending.has(sourceHeight)){
      this.rasterOwnerReplayPending.add(sourceHeight);
      void compileResolveAttributesPipeline(this.device,this.leases[0]?.banks.length??1,PipelineCompilationPriority.Normal,this.hasWindGeometry,sourceHeight,true)
        .then(p=>{this.rasterOwnerReplayPipelines.set(sourceHeight,p);},()=>{this.rasterOwnerReplayPipelines.set(sourceHeight,null);})
        .finally(()=>this.rasterOwnerReplayPending.delete(sourceHeight));
    }
    return "pending";
  }
  encodeRasterOwnerReplayAttributes(command:GPUCommandContext,rays:GPUBuffer,hits:GPUBuffer,count:number,seams:GPUBuffer,args:GPUBuffer,sourceHeight:boolean,rasterPixels:GPUBuffer,rasterParams:GPUBuffer,rasterDepth:GPUTextureView):boolean{
    const pipeline=this.rasterOwnerReplayPipelines.get(sourceHeight);
    const raySize=count*GI_SCENE_RAY_BYTES,hitSize=giSourceHeightHitBytes(count,sourceHeight);
    if(!pipeline||!this.valid||command.closed||count<1||raySize>rays.size||hitSize>hits.size||count*4>seams.size||count*32>rasterPixels.size||rasterParams.size<176||args.size<16||this.leases.some(l=>!l.valid))return false;
    this.observe(command);
    const group=this.exactQueryBindGroup(command,pipeline,0,[
      ...this.leases[0]!.banks.map((buffer,binding)=>({binding,resource:{buffer}})),
      {binding:4,resource:{buffer:this.directories}},{binding:5,resource:{buffer:this.source.records}},
      {binding:6,resource:{buffer:rays,size:raySize}},{binding:7,resource:{buffer:hits,size:hitSize}},
      {binding:8,resource:{buffer:seams,size:count*4}},{binding:9,resource:{buffer:args,size:16}},
      ...(this.hasWindGeometry?[{binding:10,resource:{buffer:this.source.sourceSnapshot}}]:[]),...this.windEntries(command,11),
      {binding:14,resource:{buffer:rasterPixels,size:count*32}},{binding:15,resource:{buffer:rasterParams,size:176}},{binding:16,resource:rasterDepth}
    ],"seam");
    const pass=command.beginComputePass({label:"Glass exact raster-owned seam attributes"},326);
    pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroupsIndirect(args,0);pass.end();return true;
  }

  private compactRasterReplay:GPUComputePipeline|null|undefined;
  private compactRasterReplayPending=false;
  private compactRasterReplayTask:Promise<boolean>|null=null;
  prepareRasterOwnerReplayCompact(sourceHeight=false):Promise<boolean>{
    const state=this.rasterOwnerReplayCompactState(sourceHeight);
    return state==="pending"&&this.compactRasterReplayTask?this.compactRasterReplayTask:Promise.resolve(state==="ready");
  }
  rasterOwnerReplayCompactState(_sourceHeight=false):"ready"|"pending"|"unsupported"{
    if(this.compactRasterReplay!==undefined)return this.compactRasterReplay?"ready":"unsupported";
    if(!this.compactRasterReplayPending){
      const bankCount=this.residentBankCount;
      if(this.device.limits.maxStorageBuffersPerShaderStage<6+bankCount+Number(this.hasWindGeometry)){this.compactRasterReplay=null;return "unsupported";}
      this.compactRasterReplayPending=true;
      const device=this.device;
      this.compactRasterReplayTask=PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"GI compact raster source seam proof",layout:"auto",compute:{module:device.createShaderModule({code:giCwbvh8CompactRasterReplayWgsl(bankCount,this.hasWindGeometry)}),entryPoint:"gi_cwbvh8_resolve_attributes"}}),"GI compact raster source seam proof",PipelineCompilationPriority.Normal)
        .then(p=>{this.compactRasterReplay=p;return true;},()=>{this.compactRasterReplay=null;return false;}).finally(()=>{this.compactRasterReplayPending=false;});
    }
    return "pending";
  }
  encodeRasterOwnerReplayCompact(command:GPUCommandContext,rays:GPUBuffer,facts:GPUBuffer,count:number,seams:GPUBuffer,args:GPUBuffer,rasterPixels:GPUBuffer,rasterParams:GPUBuffer,rasterDepth:GPUTextureView):boolean{
    const pipeline=this.compactRasterReplay;const raySize=count*GI_SCENE_RAY_BYTES;
    if(!pipeline||!this.valid||command.closed||count<1||raySize>rays.size||facts.size<count*96+16||count*4>seams.size||count*32>rasterPixels.size||rasterParams.size<176||args.size<16||this.leases.some(l=>!l.valid))return false;
    this.observe(command);
    const group=this.exactQueryBindGroup(command,pipeline,0,[...this.leases[0]!.banks.map((buffer,binding)=>({binding,resource:{buffer}})),
      {binding:4,resource:{buffer:this.directories}},{binding:5,resource:{buffer:this.source.records}},{binding:6,resource:{buffer:rays,size:raySize}},{binding:7,resource:{buffer:facts}},
      {binding:8,resource:{buffer:seams,size:count*4}},{binding:9,resource:{buffer:args,size:16}},...(this.hasWindGeometry?[{binding:10,resource:{buffer:this.source.sourceSnapshot}}]:[]),...this.windEntries(command,11),
      {binding:14,resource:{buffer:rasterPixels,size:count*32}},{binding:15,resource:{buffer:rasterParams,size:176}},{binding:16,resource:rasterDepth}],"compact-seam");
    const pass=command.beginComputePass({label:"Glass compact exact raster seam proof"},326);
    pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroupsIndirect(args,0);pass.end();return true;
  }
  /** Current same-command source copy. Pure handle changes do not touch AS. */
  refreshInstanceSource(delta: GeometryQueryInstanceDelta | null,command?:GPUCommandContext): void {
    if (delta?.ordinals?.length === 0) return;
    if(!this.sourceHeightContextReady&&this.source.instanceFlags?.some(f=>(f&GPU_INSTANCE_FLAGS.AuthoredSourceHeight)!==0))
      void this.prepareSourceHeightContext().catch(()=>{this.sourceHeightAttributesPending=null;});
    if((delta===null||delta.wpoMembershipChanged)&&this.source.geometryKeys!==undefined&&this.source.instanceFlags!==undefined){
      const prior=this.wpoMembershipMatches;
      const key=[...worldWpoAssetMembership({geometryKeys:this.source.geometryKeys,instanceFlags:this.source.instanceFlags})].sort().join("|");
      this.wpoMembershipMatches=key===this.wpoMembershipKey;
      command?.observeSubmission({submitted:()=>{},aborted:()=>{this.wpoMembershipMatches=prior;},failed:()=>{this.wpoMembershipMatches=false;}});
    }
    const previousRevision=this.coreMetaRevision;
    if (delta?.transformOrdinals?.length === 0) {
      this.coreMetaRevision++;
      this.metaDelta={previousRevision,delta,topChanged:false};
      return;
    }
    const canRefit = this.built && (!this.topDirty || this.stableRefitAllowed)
      && delta?.refitEligible === true && delta.transformOrdinals !== null &&
      delta.transformOrdinals.length * 8 <= this.source.count;
    const sparse=canRefit&&!this.topDirty&&this.lbvhScratch!==null&&delta!.transformOrdinals!.length<=32
      ?delta!.transformOrdinals:null;
    this.invalidateTopLevel();
    this.stableRefitAllowed = canRefit;
    this.sparseTopOrdinals=sparse;
    if(delta!==null&&delta.ordinals!==null&&delta.transformOrdinals!==null)
      this.metaDelta={previousRevision,delta,topChanged:true};
  }

  invalidateTopLevel(): void {
    this.sparseTopOrdinals=null;
    this.metaDelta=null;
    this.stableRefitAllowed = false;
    this.topDirty = true;
    this.coreMetaRevision++;
    this.topBuildCommand = null;
  }

  private ensureMultiWaveBuffers(command:GPUCommandContext,rayCount:number):QueryArenaLayout{
    this.ensureMinimumMultiWave();
    const current=this.multiWaveLayout!,oldArena=this.multiWaveArena!;
    const desiredCont=this.stackOptions?.maxContinuationCapacity!==undefined
      ?Math.max(0,Math.floor(this.stackOptions.maxContinuationCapacity)):Math.min(Math.max(rayCount,64),16384);
    const perContSpill=Math.max(2,this.stackDepth+1)*Math.max(1,this.maxWaves-1);
    const desiredSpill=this.stackOptions?.maxSpillCapacity!==undefined
      ?Math.max(0,Math.floor(this.stackOptions.maxSpillCapacity)):Math.min(Math.max(desiredCont*perContSpill,256),131072);
    const publish=(layout:QueryArenaLayout,grew:boolean)=>{
      const arena=this.multiWaveArena!;
      this.observeQueryScratch(command,arena);
      const e=this.multiWaveEvidence?.commandId===command.id?this.multiWaveEvidence:
        {commandId:command.id,requests:0,growths:0,reuses:0,requestedCont:0,requestedSpill:0,admittedCont:0,admittedSpill:0,
          arenaBytes:0,arenaSerial:0,allocations:0,retirements:0,budgetLimited:false,ownerBytes:0,ownerMaximumBytes:this.maximumBytes};
      e.requests++;if(grew)e.growths++;else e.reuses++;
      e.requestedCont=desiredCont;e.requestedSpill=desiredSpill;e.admittedCont=layout.contCapacity;e.admittedSpill=layout.spillCapacity;
      e.arenaBytes=arena.size;e.arenaSerial=this.multiWaveArenaAllocations;e.allocations=this.multiWaveArenaAllocations;
      e.retirements=this.multiWaveArenaRetirements;e.budgetLimited=layout.contCapacity<desiredCont||layout.spillCapacity<desiredSpill;
      e.ownerBytes=this.byteLength;this.multiWaveEvidence=e;
      return layout;
    };
    if(current.contCapacity>=desiredCont&&current.spillCapacity>=desiredSpill)return publish(current,false);
    // The old arena remains charged until all its actual submitted users finish.
    // Negotiate one genuine strictly better allocation against current free bytes,
    // never repeatedly replace a budget-limited arena with equal/lower service.
    const fixedHeaderBytes=alignedAllocBytes(this.maxWaves*QUERY_HEADER_BYTES);
    const remainingForPayload=Math.max(0,Math.min(this.maximumBytes-this.byteLength,
      this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize)-fixedHeaderBytes);
    const perContTotal=QUERY_CONTINUATION_BYTES*2;
    const incumbentPayload=current.contCapacity*perContTotal+current.spillCapacity*QUERY_SPILL_ENTRY_BYTES;
    if(remainingForPayload<=incumbentPayload)return publish(current,false);
    // Maintain the actual incumbent's service, then admit as much of both
    // requested deficits as current real bytes allow. The ratio is bounded by
    // the actual requested spill cap, not a larger theoretical per-ray stack.
    const extraCont=Math.max(0,desiredCont-current.contCapacity),extraSpill=Math.max(0,desiredSpill-current.spillCapacity);
    const requestedBytes=extraCont*perContTotal+extraSpill*QUERY_SPILL_ENTRY_BYTES;
    const room=remainingForPayload-incumbentPayload;
    const fraction=Math.min(1,room/Math.max(1,requestedBytes));
    let addCont=Math.floor(extraCont*fraction),addSpill=Math.floor(extraSpill*fraction);
    let left=room-addCont*perContTotal-addSpill*QUERY_SPILL_ENTRY_BYTES;
    const tailCont=Math.min(extraCont-addCont,Math.floor(left/perContTotal));
    addCont+=tailCont;left-=tailCont*perContTotal;
    addSpill+=Math.min(extraSpill-addSpill,Math.floor(left/QUERY_SPILL_ENTRY_BYTES));
    if(addCont===0&&addSpill===0)return publish(current,false);
    const contCap=current.contCapacity+addCont,spillCap=current.spillCapacity+addSpill;
    const layout=computeQueryArenaLayout(contCap,spillCap,this.maxWaves);
    const arena=this.allocate("CWBVH-8 QueryHeader + continuation arena",layout.totalBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC);
    // Args and per-wave configs have fixed immutable shapes (maxWaves). The
    // per-call header still encodes actual count, current cont banks and flags.
    this.multiWaveArena=arena;this.multiWaveLayout=layout;this.multiWaveArenaAllocations++;
    if(this.sharedResetHeader?.arena===oldArena){this.retireQueryScratch([this.sharedResetHeader.buffer]);this.sharedResetHeader=null;}
    this.multiWaveArenaRetirements++;this.retireQueryScratch([oldArena]);
    return publish(layout,true);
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
    const previous=[this.sortBlockHist,this.sortIndices,this.sortUniform].filter((b):b is GPUBuffer=>b!==null);
    const created:GPUBuffer[]=[];
    const alloc=(label:string,size:number,usage:number)=>{const b=this.allocate(label,size,usage);created.push(b);return b;};
    try{
      const hist=alloc("CWBVH-8 64-bin sort hist",histBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
      const ids=alloc("CWBVH-8 64-bin sorted ids",idxBytes,GPUBufferUsage.STORAGE);
      const uniform=alloc("CWBVH-8 64-bin sort params",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
      this.sortBlockHist=hist;this.sortIndices=ids;this.sortUniform=uniform;this.sortCapacity=rayCount;
    }catch(error){this.releaseUnsubmitted(created);throw error;}
    this.retireQueryScratch(previous);
    return true;
  }

  private encodeTopLevelBuild(command: GPUCommandContext): void {
    this.stableRefitDone=false;
    this.sparseTopReceipt=null;
    const dirty=this.sparseTopOrdinals,scratch=this.lbvhScratch;
    if(this.stableRefitAllowed&&dirty!==null&&dirty.length>0&&scratch!==null){
      if(this.sparseTop===null){void this.prepareSparseTopRefit();}
      else if(this.sparseTopDirty!==null||this.byteLength+132<=this.maximumBytes){
        this.sparseTopDirty??=this.allocate("GI sparse TLAS dirty ordinals",132,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
        const data=Uint32Array.of(dirty.length,...dirty);
        command.writeBuffer(this.sparseTopDirty,0,data.buffer,0,data.byteLength);
        const pass=beginNativeComputePass(command,357,{label:"GI dirty leaves and ancestors"});
        const inverseBuilt=!this.inverseLeafValid;
        if(inverseBuilt){
          // Four radix passes finish in valsA; keysB is dead until the next
          // full sort. Reuse its allocation instead of permanently adding 4N.
          this.inverseLeafGroup??=this.device.createBindGroup({layout:this.sparseTop.inverse.getBindGroupLayout(0),
            entries:[scratch.valsA,scratch.keysB].map((buffer,binding)=>({binding,resource:{buffer}}))});
          pass.setPipeline(this.sparseTop.inverse);pass.setBindGroup(0,this.inverseLeafGroup);
          pass.dispatchWorkgroups(Math.ceil(this.leafCount/256));this.inverseLeafValid=true;
        }
        this.sparseTopGroup??=this.device.createBindGroup({layout:this.sparseTop.refit.getBindGroupLayout(0),
          entries:[this.source.bounds,this.source.sourceSnapshot,this.source.records,this.top,this.limits,
            scratch.keysB,this.sparseTopDirty].map((buffer,binding)=>({binding,resource:{buffer}}))});
        pass.setPipeline(this.sparseTop.refit);pass.setBindGroup(0,this.sparseTopGroup);
        pass.dispatchWorkgroups(1);pass.end();
        this.stableRefitDone=true;
        this.sparseTopReceipt={dirtyLeaves:dirty.length,ancestorUpperBound:dirty.length*Math.log2(this.leafCount),inverseBuilt};
        return;
      }
    }
    if (this.stableRefitAllowed) {
      const large = this.lbvhScratch !== null;
      if (this.stableRefitPipeline !== null) {
        this.stableRefitGroup ??= this.device.createBindGroup({
          layout:this.stableRefitPipeline.getBindGroupLayout(0),
          entries:[this.source.bounds,this.source.sourceSnapshot,this.source.records,this.top,this.limits]
            .map((buffer,binding)=>({binding,resource:{buffer}}))
        });
        const pass=beginNativeComputePass(command,357,{label:"GI top-level stable topology refit"});
        pass.setPipeline(this.stableRefitPipeline);
        pass.setBindGroup(0,this.stableRefitGroup);
        pass.dispatchWorkgroups(large?Math.ceil(this.leafCount/256):1);
        if (this.lbvhScratch !== null) {
          const refit=this.basePipelines.lbvh!.refitLevel;
          pass.setPipeline(refit);
          for(const lvl of this.lbvhScratch.levelUniforms){
            pass.setBindGroup(0,this.device.createBindGroup({layout:refit.getBindGroupLayout(0),
              entries:[this.top,lvl.uniform].map((buffer,binding)=>({binding,resource:{buffer}}))}));
            pass.dispatchWorkgroups(Math.ceil(lvl.first/256));
          }
        }
        pass.end();
        this.stableRefitDone=true;
        return;
      }
      if (!this.stableRefitPending) {
        this.stableRefitPending=true;
        void compileStableRefit(this.device,large).then(p=>{this.stableRefitPipeline=p;},()=>{this.stableRefitPending=false;});
      }
    }
    if (this.lbvhScratch === null) {
      const pass = beginNativeComputePass(command, 357, { label: "GI build instance index" });
      pass.setPipeline(this.basePipelines.buildTop!);
      pass.setBindGroup(0, this.topResources!);
      pass.dispatchWorkgroups(1);
      pass.end();
      return;
    }
    this.inverseLeafValid=false;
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

  private ensureWpoAux(command: GPUCommandContext): void {
    if (this.wpoScratch === null || this.wpoEncoded || this.wpoGroup === null || !this.clusterHeadersEnabled) {
      return;
    }
    const scratch = this.wpoScratch;
    this.observe(command);
    const pass = beginNativeComputePass(command, 357, { label: "World exact WPO source attributes" });
    pass.setPipeline(this.wpoPipeline!);
    pass.setBindGroup(0, this.wpoGroup);
    pass.dispatchWorkgroups(Math.ceil(this.wpoRows / 64));
    pass.end();
    command.copyBufferToBuffer(scratch, 0, this.directories, this.wpoTailOffsetWords * 4, this.wpoTailWords * 4);
    this.wpoEncoded = true;
    command.observeSubmission({
      submitted: (fence) => {
        this.wpoScratch = null;
        this.wpoGroup = null;
        this.releaseAfterFence([scratch], fence);
      },
      aborted: () => {
        this.wpoEncoded = false;
      },
      failed: () => {
        this.wpoEncoded = false;
      }
    });
  }

  ensureTopLevelBuilt(command: GPUCommandContext): void {
    this.source.ensureTransformsEncoded?.(command);
    this.captureMissingFeedback(command);
    const needInitial = !this.built && this.buildCommand === null;
    if (!needInitial && !this.topDirty) {
      this.ensureWpoAux(command);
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
    if (GeometryQueryInstanceSnapshot.captureRefreshEvidence) {
      this.lastTopBuild = {
        commandId: command.id,
        kind: this.sparseTopReceipt !== null ? "sparse" : this.stableRefitDone ? "refit" : "full",
        leafCount: this.leafCount,
        dirtyLeaves: this.sparseTopReceipt?.dirtyLeaves ?? this.leafCount
      };
    }
    if (needInitial) {
      if (this.refitResources !== null) {
        const pass = beginNativeComputePass(command, 357, { label: "GI Merged-CWBVH-8 refit & quantize" });
        pass.setPipeline(this.basePipelines.refitCwbvh8);
        pass.setBindGroup(0, this.refitResources);
        pass.dispatchWorkgroups(1);
        pass.end();
      }
      if (this.triangleBuild !== null) {
        const build = beginNativeComputePass(command, 357, { label: "GI CWBVH-8 cluster headers & micro-leaf build" });
        build.setPipeline(this.bankPipelines.buildTriangles!);
        build.setBindGroup(0, this.triangleBuild.group);
        build.dispatchWorkgroups(this.triangleBuild.groupsX, this.triangleBuild.groupsY);
        build.end();
      }
    }
    this.ensureWpoAux(command);
    command.observeSubmission({
      submitted: (fence) => {
        if (needInitial) {
          this.buildCommand = null;
          this.built = true;
          const scratch = this.initialBuildScratch;
          this.initialBuildScratch = [];
          this.refitResources = null;
          this.triangleBuild = null;
          if (scratch.length > 0) {
            this.releaseAfterFence(scratch, fence);
          }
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
        this.stableRefitAllowed = false;
        this.inverseLeafValid=false;this.sparseTopReceipt=null;this.sparseTopOrdinals=null;
        this.metaDelta=null;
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
        this.stableRefitAllowed = false;
        this.inverseLeafValid=false;this.sparseTopReceipt=null;this.sparseTopOrdinals=null;
        this.metaDelta=null;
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
    },
    sourceHeightContext = false,
    shared?:{pass:GPUComputePassEncoder;reset:GPUComputePipeline;resetGate?:{readonly buffer:GPUBuffer;readonly offset:number}},solidSpawn=false,fullHeaderDiagnostics=false,resolveAttributes=true,materialDemand?:GPUBuffer,screenCandidates?:GPUBuffer,compactFacts=false,allowPrefilledFacts=false,selectedIndices?:GPUBuffer,currentAddressHints=false
  ): void {
    if (count === 0) {
      this.queryHeadersCurrent=false;
      return;
    }
    if(!resolveAttributes&&sourceHeightContext)throw new Error("Raw GI hit facts cannot publish resolved source-height attributes");
    const raySize = count * GI_SCENE_RAY_BYTES;
    if(selectedIndices&&(!compactFacts||!indirectDispatch||allowPrefilledFacts||screenCandidates||selectedIndices!==indirectDispatch||selectedIndices.size<giSelectedEventQueueBytes(count)))throw new Error("Invalid actual selected world event source");
    // The actual primary producer writes or clears every original lane in this command. No shared, selected, or old profile may read those tokens.
    if(currentAddressHints&&(!compactFacts||!indirectDispatch||selectedIndices||allowPrefilledFacts||shared))throw new Error("Invalid actual direct primary geometry address source");
    if(compactFacts&&(resolveAttributes||sourceHeightContext||fullHeaderDiagnostics||timestampWrites!==undefined||stageTimestamps!==undefined))throw new Error("Compact facts require actual non-diagnostic raw query");
    const hitSize=count*(compactFacts?GI_SCENE_HIT_FACT_BYTES:GI_SCENE_HIT_BYTES);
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
    if(!shared)this.ensureTopLevelBuilt(command);
    else if(indirectDispatch===undefined||stageTimestamps!==undefined||timestampWrites!==undefined||
      this.sharedPrepared?.command!==command||this.sharedPrepared.count!==count||this.sharedPrepared.solidSpawn!==solidSpawn||Boolean(this.sharedPrepared.pair.compactFacts)!==compactFacts||Boolean(this.sharedPrepared.pair.selectedOrder)!==Boolean(selectedIndices)||(this.sharedPrepared.pair.specialization?.prefilledFacts&&!allowPrefilledFacts)||(this.sharedPrepared.pair.screenCandidate&&this.sharedPrepared.screenCandidates!==screenCandidates))
      throw new Error("GI shared indirect query has no exact prepared producer");

    const useCache = this.clusterHeadersEnabled;
    const bankCount = this.residentBankCount;
    // Keep the actual chosen producer pinned across the prepared shared pass. Direct
    // and timed queries retain the diagnostic envelope and its exact header counters.
    const specialized = !shared&&!fullHeaderDiagnostics&&indirectDispatch!==undefined&&timestampWrites===undefined&&stageTimestamps===undefined
      ? (compactFacts?this.selectCompactFactTrace(solidSpawn,screenCandidates,count,allowPrefilledFacts,selectedIndices!==undefined,currentAddressHints):this.selectProductionIndirectTrace(solidSpawn,screenCandidates,count)):null;
    if(compactFacts&&!shared&&!specialized)throw new Error("Compact factual trace pipeline not ready");
    const tracePair = shared?this.sharedPrepared!.pair:specialized??(solidSpawn ? this.solidSpawnTrace : (useCache ? this.standaloneTraceCached : this.standaloneTraceUncached));
    if (tracePair === null) {
      throw new Error(this.standaloneTraceSupported ? "Full GI standalone trace is pending" : `Full GI standalone trace requires maxStorageBuffersPerShaderStage >= ${this.standaloneTraceRequiredStorageBuffers}`);
    }
    const wantSorted =
      !solidSpawn && useCache &&
      indirectDispatch === undefined &&
      count >= GI_CWBVH8_SORT_THRESHOLD &&
      this.ensureSortBuffers(count);
    let sortedPipelines: SortedTracePipelines | undefined;
    if (wantSorted) {
      const sortKey =
        this.stackDepth +
        (this.hasMissingSubtrees ? 128 : 0) +
        (this.hasWindGeometry ? 256 : 0) +
        bankCount * 2048;
      sortedPipelines = sortedTraceResolvedCache.get(this.device)?.get(sortKey);
      if (sortedPipelines === undefined) {
        void compileSortedTracePipelines(
          this.device,
          bankCount,
          PipelineCompilationPriority.Normal,
          this.stackDepth,
          this.hasMissingSubtrees,
          this.hasWindGeometry
        ).catch(() => undefined);
      }
    }
    const useSorted =
      wantSorted &&
      sortedPipelines !== undefined &&
      sortedPipelines.multiWave === tracePair.multiWave;

    const reuseStaging=!captureAmortizationOff("revert.transport-exact-query-staging");
    const useMultiWave = tracePair.multiWave;
    let certifiedWave=shared?this.sharedPrepared!.certifiedWave:specialized!==null&&!specialized.multiWave;
    let multiWaveLayout: QueryArenaLayout | null = null;
    if (useMultiWave) {
      multiWaveLayout = shared?this.sharedPrepared!.layout:this.ensureMultiWaveBuffers(command,count);
      if(!multiWaveLayout||(shared&&multiWaveLayout!==this.multiWaveLayout))throw new Error("GI shared multi-wave arena not prepared");
      certifiedWave=shared?this.sharedPrepared!.certifiedWave:this.prepareCertifiedQueryWave();
      if(shared){
        const header=this.sharedResetHeader;
        if(!header||header.arena!==this.multiWaveArena)throw new Error("GI shared reset header publication mismatch");
        shared.pass.setPipeline(shared.reset);
        shared.pass.setBindGroup(0,this.exactQueryBindGroup(command,shared.reset,0,[
          {binding:0,resource:{buffer:header.buffer}},
          {binding:1,resource:{buffer:this.multiWaveArena!}},
          {binding:2,resource:{buffer:this.multiWaveArgs![0]}},
          {binding:3,resource:{buffer:this.multiWaveArgs![1]}}
        ]));
        const resetGroups = Math.ceil(header.buffer.size / 4 / 64);
        if (resetGroups === 1 && shared.resetGate !== undefined) {
          shared.pass.dispatchWorkgroupsIndirect(shared.resetGate.buffer, shared.resetGate.offset);
        } else {
          shared.pass.dispatchWorkgroups(resetGroups);
        }
        const e=this.sharedPassReceipt?.commandId===command.id?this.sharedPassReceipt:{commandId:command.id,queries:0,resetDispatches:0};e.resetDispatches++;this.sharedPassReceipt=e;
      }else{
      const headerInit = buildQueryHeaderInitWords(multiWaveLayout, {
        kind: QUERY_KIND.CLOSEST_HIT,
        layoutEpoch: this.leaseAddressEpoch,
        wave0Count: count,
        indirectWave0: indirectDispatch !== undefined
      });
      const argsInit = buildQueryWaveArgsInitWords(multiWaveLayout);
      const headerSlice = this.exactQueryResetStaging(command,headerInit,reuseStaging);
      command.copyBufferToBuffer(
        headerSlice.buffer,
        headerSlice.offset,
        this.multiWaveArena!,
        0,
        headerInit.byteLength
      );
      const args0Slice = this.exactQueryResetStaging(command,argsInit,reuseStaging,reuseStaging?2:1);
      command.copyBufferToBuffer(
        args0Slice.buffer,
        args0Slice.offset,
        this.multiWaveArgs![0],
        0,
        argsInit.byteLength
      );
      const args1Slice = reuseStaging?args0Slice:this.exactQueryResetStaging(command,argsInit,false);
      command.copyBufferToBuffer(
        args1Slice.buffer,
        args1Slice.offset,
        this.multiWaveArgs![1],
        0,
        argsInit.byteLength
      );
      }
    }
    if(shared){
      const e=this.sharedPassReceipt?.commandId===command.id?this.sharedPassReceipt:{commandId:command.id,queries:0,resetDispatches:0};e.queries++;this.sharedPassReceipt=e;
    }

    const bankEntries: GPUBindGroupEntry[] = this.leases[0]!.banks.map((buffer, binding) => ({
      binding,
      resource: { buffer }
    }));

    if (useSorted) {
      for(const b of [this.sortBlockHist!,this.sortIndices!,this.sortUniform!])this.observeQueryScratch(command,b);
      const sortUniformSlice = this.exactQueryResetStaging(command,new Uint32Array([count, groups, 0, 0]),reuseStaging);
      command.copyBufferToBuffer(sortUniformSlice.buffer, sortUniformSlice.offset, this.sortUniform!, 0, 16);
      command.gpu_encoder.clearBuffer(this.sortBlockHist!, 0, GI_CWBVH8_SORT_BINS * 4);
    }

    const splitStages = stageTimestamps !== undefined;
    let pass = shared?.pass??(splitStages
      ? null
      : timestampWrites === undefined
        ? command.beginComputePass({ label: "GI Merged-CWBVH-8 query" }, 322)
        : command.gpu_encoder.beginComputePass({ label: "GI Merged-CWBVH-8 query", timestampWrites }));

    if (useSorted && sortedPipelines !== undefined) {
      const sortPass = splitStages
        ? command.gpu_encoder.beginComputePass(
            stageTimestamps.sort !== undefined
              ? { label: "GI CWBVH-8 sort", timestampWrites: stageTimestamps.sort }
              : { label: "GI CWBVH-8 sort" }
          )
        : pass!;
      const histGroup = this.exactQueryBindGroup(command,sortedPipelines.sort.hist,0,[
          { binding: 0, resource: { buffer: rays, offset: rayOffset, size: raySize } },
          { binding: 1, resource: { buffer: this.sortBlockHist! } },
          { binding: 3, resource: { buffer: this.sortUniform! } }
        ]);
      sortPass.setPipeline(sortedPipelines.sort.hist);
      sortPass.setBindGroup(0, histGroup);
      sortPass.dispatchWorkgroups(groups);

      const prefixGroup = this.exactQueryBindGroup(command,sortedPipelines.sort.prefix,0,[
          { binding: 1, resource: { buffer: this.sortBlockHist! } }
        ]);
      sortPass.setPipeline(sortedPipelines.sort.prefix);
      sortPass.setBindGroup(0, prefixGroup);
      sortPass.dispatchWorkgroups(1);

      const scatterGroup = this.exactQueryBindGroup(command,sortedPipelines.sort.scatter,0,[
          { binding: 0, resource: { buffer: rays, offset: rayOffset, size: raySize } },
          { binding: 1, resource: { buffer: this.sortBlockHist! } },
          { binding: 2, resource: { buffer: this.sortIndices! } },
          { binding: 3, resource: { buffer: this.sortUniform! } }
        ]);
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
      ...bankEntries,
      { binding: 4, resource: { buffer: this.directories } },
      { binding: 5, resource: { buffer: this.cwbvh8Nodes } },
      { binding: 6, resource: { buffer: this.instanceCwbvh } },
      { binding: 7, resource: { buffer: this.source.sourceSnapshot } },
      { binding: 8, resource: { buffer: this.source.records } },
      { binding: 9, resource: { buffer: this.top } },
      { binding: 10, resource: { buffer: rays, offset: rayOffset, size: raySize } },
      { binding: 11, resource: { buffer: hits, offset: hitOffset, size: hitSize } },
      ...(tracePair.specialization?.distance===false?[]:[{binding:12,resource:{buffer:this.distance?.index??this.empty}},{binding:13,resource:{buffer:this.distance?.pages??this.empty}}]),
      { binding: 14, resource: { buffer: this.limits } },
      { binding: 15, resource: { buffer: this.cwbvh8Leaves } },
      ...(tracePair.specialization?.domain===false?[]:[{binding:19,resource:{buffer:this.domainBuffer}}]),
      ...(this.hasWindGeometry && useCache ? [{ binding: 20, resource: { buffer: this.wpoInfo! } }] : []),
      ...this.windEntries(command, 21)
    ];
    const wave0Entries: GPUBindGroupEntry[] = selectedIndices
      ? [...baseTraceEntries,{binding:16,resource:{buffer:selectedIndices}}] :useSorted
      ? [...baseTraceEntries, { binding: 16, resource: { buffer: this.sortIndices! } }]
      : tracePair.screenCandidate? [...baseTraceEntries,{binding:24,resource:{buffer:screenCandidates!,size:count*16}},{binding:25,resource:{buffer:this.rasterSpawnRows!}}] : baseTraceEntries;
    tracePass.setPipeline(tracePipeline);
    tracePass.setBindGroup(
      0,
      this.exactQueryBindGroup(command,tracePipeline,0,wave0Entries)
    );
    if (useMultiWave && multiWaveLayout !== null) {
      tracePass.setBindGroup(
        1,
        this.exactQueryBindGroup(command,tracePipeline,1,[
            { binding: 0, resource: { buffer: this.multiWaveArena! } },
            { binding: 1, resource: { buffer: this.multiWaveArgs![1] } },
            { binding: 2, resource: { buffer: certifiedWave?this.certifiedWaveConfig!:this.multiWaveUniforms[0]! } }
          ])
      );
    }
    const route=this.waveRouteEvidence?.commandId===command.id?this.waveRouteEvidence:{commandId:command.id,queries:0,certifiedRequests:0,
      fullEnvelopeRequests:0,singlePipelineRequests:0,arenaFreeRequests:0,telemetryFreeRequests:0,wave0Dispatches:0,continuationDispatches:0,bound:this.retainedStackCertificate?.maxEntries??null,
      stack:this.stackDepth,eligible:this.retainedStackCertificate!==null&&this.retainedStackCertificate.maxEntries<=this.stackDepth&&this.leafCount<=65536};
    route.queries++;route.wave0Dispatches++;
    if(certifiedWave)route.certifiedRequests++;else if(useMultiWave)route.fullEnvelopeRequests++;else route.singlePipelineRequests++;
    if(!useMultiWave)route.arenaFreeRequests++;
    if(!tracePair.accountsHeaders)route.telemetryFreeRequests++;
    this.queryHeadersCurrent=tracePair.accountsHeaders;
    this.waveRouteEvidence=route;
    if (indirectDispatch !== undefined) {
      tracePass.dispatchWorkgroupsIndirect(indirectDispatch, queryIndirectOffset);
    } else {
      tracePass.dispatchWorkgroups(groups);
    }

    if (useMultiWave && !certifiedWave && multiWaveLayout !== null && tracePair.cont !== null && multiWaveLayout.maxWaves > 1) {
      const contPipe = tracePair.cont;
      const contGroup0 = this.exactQueryBindGroup(command,contPipe,0,baseTraceEntries);
      tracePass.setPipeline(contPipe);
      tracePass.setBindGroup(0, contGroup0);
      for (let w = 1; w < multiWaveLayout.maxWaves; w++) {
        const readBank = (w & 1) as 0 | 1;
        const writeBank = ((w + 1) & 1) as 0 | 1;
        const readSlotOffset = (w >>> 1) * 16;
        tracePass.setBindGroup(
          1,
          this.exactQueryBindGroup(command,contPipe,1,[
              { binding: 0, resource: { buffer: this.multiWaveArena! } },
              { binding: 1, resource: { buffer: this.multiWaveArgs![writeBank] } },
              { binding: 2, resource: { buffer: this.multiWaveUniforms[w]! } }
            ])
        );
        tracePass.dispatchWorkgroupsIndirect(this.multiWaveArgs![readBank], readSlotOffset);route.continuationDispatches++;
      }
    }

    if (splitStages) {
      tracePass.end();
    }

    // Raw fact consumer owns the later final attribute resolve (never read stale attrs).
    if(!resolveAttributes){if(!shared&&!splitStages)tracePass.end();return;}
    // Decoupled post-hit attribute decode pass (0 V5 attribute VGPRs in trace kernel).
    const resolvePass = splitStages
      ? command.gpu_encoder.beginComputePass(
          stageTimestamps.resolve !== undefined
            ? { label: "GI CWBVH-8 resolve", timestampWrites: stageTimestamps.resolve }
            : { label: "GI CWBVH-8 resolve" }
        )
      : pass!;
    this.encodeHitAttributes(command, rays, hits, count, resolvePass, rayOffset, hitOffset, indirectDispatch, queryIndirectOffset, sourceHeightContext,materialDemand);
    if(!shared)resolvePass.end();
  }

  private attributeDemandPipelines=new Map<boolean,GPUComputePipeline|null>();
  private attributeDemandPending=new Map<boolean,Promise<boolean>>();
  /** Compile one actual-demand geometry resolver for a current material publisher.
   *  The private table is indexed by actual handle: 1 means that exact material
   *  consumers require only geometric/shading normal, winding, ray direction and
   *  original footprint qualification; anything else is the complete route. */
  prepareAttributeDemand(sourceHeightContext=false):Promise<boolean>{
    if(this.attributeDemandPipelines.has(sourceHeightContext))return Promise.resolve(this.attributeDemandPipelines.get(sourceHeightContext)!==null);
    const prior=this.attributeDemandPending.get(sourceHeightContext);if(prior)return prior;
    const task=compileResolveAttributesPipeline(this.device,this.residentBankCount,PipelineCompilationPriority.Normal,this.hasWindGeometry,sourceHeightContext,false,true)
      .then(p=>{this.attributeDemandPipelines.set(sourceHeightContext,p);return p!==null;},()=>{this.attributeDemandPipelines.set(sourceHeightContext,null);return false;})
      .finally(()=>{this.attributeDemandPending.delete(sourceHeightContext)});
    this.attributeDemandPending.set(sourceHeightContext,task);return task;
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
    indirectOffset = 0,
    sourceHeightContext = false,
    materialDemand?:GPUBuffer
  ): void {
    if (count === 0) {
      return;
    }
    const raySize = count * GI_SCENE_RAY_BYTES;
    const hitSize = giSourceHeightHitBytes(count,sourceHeightContext);
    const groups = Math.ceil(count / GI_CWBVH8_WORKGROUP);
    if (!Number.isSafeInteger(count) || count < 0 ||
        rayOffset + raySize > rays.size || hitOffset + hitSize > hits.size ||
        groups > this.device.limits.maxComputeWorkgroupsPerDimension || this.leases.some(lease => !lease.valid)) {
      throw new RangeError("Attribute resolution exceeds its retained geometry or buffer range");
    }
    // Variant unavailable: retain the real full attribute product, no guessed flags.
    const demandPipeline=materialDemand&&materialDemand.size>=4?this.attributeDemandPipelines.get(sourceHeightContext):null;
    const useDemand=demandPipeline!=null;
    const pipeline = demandPipeline??(sourceHeightContext ? (this.bankPipelines.resolveSourceHeightAttributes??this.sourceHeightAttributes) : this.bankPipelines.resolveAttributes);
    if (pipeline === null) {
      throw new Error("Post-hit attribute resolution requires maxStorageBuffersPerShaderStage >= 4 + bankCount");
    }
    this.observe(command);
    const attrGroup=this.exactQueryBindGroup(command,pipeline,0,[
      ...this.leases[0]!.banks.map((buffer, binding) => ({ binding, resource: { buffer } })),
      { binding: 4, resource: { buffer: this.directories } },
      { binding: 5, resource: { buffer: this.source.records } },
      { binding: 6, resource: { buffer: rays, offset: rayOffset, size: raySize } },
      { binding: 7, resource: { buffer: hits, offset: hitOffset, size: hitSize } },
      ...(useDemand?[{binding:8,resource:{buffer:materialDemand!}}]:[]),
      ...(this.hasWindGeometry?[{binding:10,resource:{buffer:this.source.sourceSnapshot}}]:[]),
      ...this.windEntries(command,11)
    ],"attribute");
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
    this.shadowPipelines ??= await compileShadowPipelines(
      this.device,
      PipelineCompilationPriority.Normal,
      this.hasMissingSubtrees,
      this.hasWindGeometry,
      this.residentBankCount
    );
  }

  /** Returns whether VG-page-direct cluster headers & micro-leaf CWBVH-8 are ready for inline shadow & Core8 queries. */
  get shadowInlineReady(): boolean {
    return this.primaryResidentBank !== null && this.residentBankCount === 1;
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

  /** Actual retained geometry inputs for compact Native material local decode. */
  compactMaterialGeometryEntries(command:GPUCommandContext):GPUBindGroupEntry[]{
    const resources=this.geometryAttributeResources;if(!resources||!this.valid)throw new Error("Compact material geometry publication unavailable");
    this.observe(command);
    return [...resources.banks.map((buffer,binding)=>({binding,resource:{buffer}})),{binding:4,resource:{buffer:resources.directories}},{binding:5,resource:{buffer:resources.transforms}},
      ...(this.hasWindGeometry?[{binding:10,resource:{buffer:resources.sourceSnapshot}}]:[]),...this.windEntries(command,11)];
  }
  private shadowOmmWords: GPUBuffer | null = null;
  private shadowOpticsBuffer: GPUBuffer | null = null;
  private shadowHasTransparentCasters = false;
  private shadowHasAlphaTestedGeometry = false;
  private exactZeroAlphaCommand: GPUCommandContext | null = null;
  private readonly exactAlphaRouteEvidence = {commandId:-1,traceCalls:0,qualifiedCalls:0,skippedCalls:0,maskCalls:0,
    knownDirectRays:0,indirectCapacity:0,sourceHeightCalls:0,coverageClearSkips:0,coverageClearDispatches:0};
  get lastExactAlphaRouteEvidence(): Readonly<typeof this.exactAlphaRouteEvidence> {return this.exactAlphaRouteEvidence;}
  // Encode-side command fact only, no GPU readback or inferred indirect count.
  recordExactAlphaRoute(command:GPUCommandContext,qualified:boolean,skip:boolean,count:number,indirect:boolean,height:boolean):void {
    const r=this.exactAlphaRouteEvidence;
    if(r.commandId!==command.id){r.commandId=command.id;r.traceCalls=0;r.qualifiedCalls=0;r.skippedCalls=0;r.maskCalls=0;
      r.knownDirectRays=0;r.indirectCapacity=0;r.sourceHeightCalls=0;r.coverageClearSkips=0;r.coverageClearDispatches=0;}
    r.traceCalls++;if(qualified)r.qualifiedCalls++;if(skip)r.skippedCalls++;else r.maskCalls++;
    if(indirect)r.indirectCapacity+=count;else r.knownDirectRays+=count;if(height)r.sourceHeightCalls++;
  }
  recordExactCoverageClear(command:GPUCommandContext,skipped:boolean):void{
    const r=this.exactAlphaRouteEvidence;
    if(r.commandId!==command.id)return;
    if(skipped)r.coverageClearSkips++;else r.coverageClearDispatches++;
  }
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
    readonly qualifiedZeroAlpha?: Readonly<{ command: GPUCommandContext; source: GeometryQueryInstanceSnapshot }>;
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
    // The default false is not evidence. WorldSceneQuery supplies this proof
    // only after qualifying the complete current generation and scanning every
    // actual Active instance, including non-shadow-casters. A new command or
    // unqualified publication cannot inherit a previous negative certificate.
    const zero = options.qualifiedZeroAlpha;
    this.exactZeroAlphaCommand = zero !== undefined && options.hasAlphaTestedGeometry === false &&
      zero.source.sourceSnapshot === this.source.sourceSnapshot && zero.source.instanceFlags === this.source.instanceFlags &&
      zero.source.count === this.source.count && zero.source.instanceFlags.length === this.source.count &&
      zero.source.pendingInstanceCount === 0 && zero.source.isCurrent(zero.command) ? zero.command : null;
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

  hasQualifiedZeroAlphaGeometry(command: GPUCommandContext): boolean {
    return this.exactZeroAlphaCommand === command && !command.closed;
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
    const sources = [
      this.top,
      this.instanceCwbvh,
      this.source.sourceSnapshot,
      this.source.records,
      optics,
      omm,
      this.directories,
      this.empty,
      this.physToOrdinal
    ];
    const authored = authoredMaterialProfileForOptics(optics);
    if (authored !== null) {
      sources.push(authored);
    }

    let bytes = 0;
    for (const source of sources) {
      bytes += source.size;
    }
    const current = this.coreMetaCommand;
    const reusable = this.coreMetaSnapshots.find(
      (item) =>
        this.coreMetaLayoutMatches(item, sources, bytes) &&
        (current === null ||
          item.lastCommand !== current ||
          // A current-encoder generation is reusable only if its registered
          // inputs/epochs are still exactly those requested.
          (item.optics === optics &&
            item.omm === omm &&
            item.optics === (this.shadowOpticsBuffer ?? this.emptyShadowOptics) &&
            item.omm === (this.shadowOmmWords ?? this.empty) &&
            item.revision === this.coreMetaRevision &&
            item.opticsEpoch === this.shadowOpticsEpochValue &&
            item.ommEpoch === this.shadowOmmEpochValue &&
            item.dynamicSources.every((source, index) => source === sources[index])))
    );
    const configBytes = this.hasWindGeometry ? 96 : 80;
    if (reusable) {
      return reusable.configs.size >= 2 || this.byteLength + configBytes <= this.maximumBytes;
    }
    return (
      bytes <= this.device.limits.maxStorageBufferBindingSize &&
      bytes <= this.device.limits.maxBufferSize &&
      this.byteLength + bytes + 2 * configBytes + (this.missingFeedbackRing === null ? 3 * this.feedbackBytes : 0) <=
        this.maximumBytes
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
    const bank0 = this.primaryResidentBank;
    if (bank0 === null || this.residentBankCount !== 1) {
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
        { binding: 2, resource: { buffer: bank0 } },
        { binding: 3, resource: { buffer: this.instanceCwbvh } },
        { binding: 4, resource: { buffer: this.source.sourceSnapshot } },
        { binding: 5, resource: { buffer: this.source.records } },
        { binding: 6, resource: { buffer: this.top } },
        { binding: 7, resource: { buffer: override?.ommWords ?? this.shadowOmmWords ?? this.empty } },
        { binding: 8, resource: { buffer: override?.optics ?? this.shadowOpticsBuffer ?? this.emptyShadowOptics } },
        { binding: 9, resource: { buffer: this.limits } },
        { binding: 10, resource: { buffer: this.directories } },
        ...(this.hasWindGeometry ? [{ binding: 11, resource: { buffer: this.wpoInfo! } }] : []),
        ...this.windEntries(command, 12)
      ]
    });
  }

  private captureMissingFeedback(command:GPUCommandContext):void{
    const bytes=this.feedbackBytes;
    if(bytes===0||this.feedbackCommand===command)return;
    if(this.feedbackCommand!==null)throw new Error("World query feedback has an unsubmitted producer");
    this.feedbackCommand=command;
    this.observe(command);
    let settle!:(qualified:boolean)=>void;
    const qualification=new Promise<boolean>(resolve=>{settle=resolve;});
    this.feedbackQualification.set(command,qualification);
    if(this.missingFeedbackRing===null){
      if(this.byteLength+3*bytes>this.maximumBytes){
        this.missingFeedbackOverflow++;
        this.feedbackCommand=null;
        command.clearBuffer(this.cwbvh8Leaves,0,bytes);
        settle(false);
        return;
      }
      this.missingFeedbackRing=new GpuGeometryDemandReadbackRingV1({device:this.device,bytesPerSlot:bytes});
      const ring=this.missingFeedbackRing;this.releases.push(()=>{
        for(const resolve of this.feedbackResolvers.values())resolve(false);
        this.feedbackResolvers.clear();
        ring.destroy();
      });
    }
    const ring=this.missingFeedbackRing;
    command.clearBuffer(this.cwbvh8Leaves,0,bytes);
    const sequence=++this.missingFeedbackSerial;
    this.feedbackResolvers.set(sequence,settle);
    const resolveSequence=(id:number,value:boolean):void=>{
      const resolve=this.feedbackResolvers.get(id);this.feedbackResolvers.delete(id);resolve?.(value);
    };
    let slot:number|undefined;
    command.onBeforeFinish.addOne(()=>{
      slot=ring.encode(command.gpu_encoder,this.cwbvh8Leaves,sequence,bytes);
      if(slot===undefined){this.missingFeedbackOverflow++;resolveSequence(sequence,false);}
    });
    command.observeSubmission({
      submitted:fence=>{
        this.feedbackCommand=null;
        if(slot===undefined)return;
        ring.commit(slot);
        // Never block ordinary rendering. Map only after the exact submitted
        // consumer commands and copy have completed successfully.
        void fence.then(()=>ring.poll(sequence+1)).then(results=>{
          for(const result of results){
            const words=new Uint32Array(result.bytes);
            const noMissing=words.length===GI_SCENE_MISSING_FEEDBACK_WORDS&&words.every(word=>word===0);
            resolveSequence(result.frameIndex,noMissing&&this.valid&&this.leasesValid);
            if(words[GI_SCENE_MISSING_FEEDBACK_WORDS-1]!==0)this.missingFeedbackOverflow++;
            const requests:GiMissingSubtreeRequest[]=[];
            for(let word=0;word<GI_SCENE_MISSING_FEEDBACK_WORDS-1;word++){
              let mask=words[word]!;
              while(mask!==0){
                const bit=31-Math.clz32(mask&-mask);
                const request=this.missingRequestByLeaf.get(word*32+bit);
                if(request!==undefined)requests.push(request);else this.missingFeedbackOverflow++;
                mask=(mask&(mask-1))>>>0;
              }
            }
            this.missingFeedbackCount+=requests.length;
            if(this.valid&&this.leasesValid&&requests.length)this.source.onMissingFeedback?.(requests);
            ring.release(result.slotIndex);
          }
        }).catch(()=>{
          this.missingFeedbackOverflow++;
          // A failed map can release multiple earlier ring slots. No pending
          // qualification is allowed to survive as a successful proof.
          for(const id of this.feedbackResolvers.keys())resolveSequence(id,false);
        });
      },
      aborted:()=>{this.feedbackCommand=null;if(slot!==undefined)ring.cancel(slot);resolveSequence(sequence,false);},
      failed:()=>{this.feedbackCommand=null;this.missingFeedbackOverflow++;resolveSequence(sequence,false);}
    });
  }

  private prepareCoreMeta(command: GPUCommandContext, override?: CoreMetaOverrides): CoreMetaSnapshot | null {
    if (!this.shadowInlineReady) {
      return null;
    }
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
    const sources = [
      this.top,
      this.instanceCwbvh,
      this.source.sourceSnapshot,
      this.source.records,
      optics,
      omm,
      this.directories,
      this.empty,
      this.physToOrdinal
    ];
    const authored=authoredMaterialProfileForOptics(optics);
    const authoredIndex=authored===null?-1:sources.length;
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
         bytes>this.device.limits.maxBufferSize||this.byteLength+bytes+192+(this.missingFeedbackRing===null?3*this.feedbackBytes:0)>this.maximumBytes)return null;
      const arena=this.allocate("Core8 merged CWBVH meta arena",bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
      const offsets=new Uint32Array(sources.length);let offset=0;for(let i=0;i<sources.length;i++){offsets[i]=offset/4;offset+=sources[i]!.size;}
      snapshot={optics,omm,arena,offsets,layoutBytes:bytes,staticSources:sources.slice(6),authoredIndex,dynamicSources:sources.slice(0,4),configs:new Map(),shadowGroups:new Map(),shadeGroups:new Map(),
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
      const sparseMeta = !firstUse && dynamicDirty && !dynamicSourcesChanged && this.metaDelta != null &&
        snapshot.revision===this.metaDelta.previousRevision;
      const copyOrdinals = (index:number,ordinals:readonly number[],stride:number): void => {
        for(let i=0;i<ordinals.length;){
          const first=ordinals[i]!;
          let end=i+1;while(end<ordinals.length&&ordinals[end]===ordinals[end-1]!+1)end++;
          const offset=first*stride;
          command.copyBufferToBuffer(sources[index]!,offset,snapshot!.arena,snapshot!.offsets[index]!*4+offset,(end-i)*stride);
          i=end;
        }
      };
      for (const [index, source] of sources.entries()) {
        if(sparseMeta&&index<4){
          const delta=this.metaDelta!;
          if(index===0&&!delta.topChanged)continue;
          if(index===1&&(!delta.topChanged||this.stableRefitDone))continue;
          if(index===2){copyOrdinals(index,delta.delta.ordinals!,GPU_INSTANCE_RECORD_STRIDE);continue;}
          if(index===3){copyOrdinals(index,delta.delta.transformOrdinals!,128);continue;}
        }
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
    const bank0 = this.primaryResidentBank;
    if (snapshot === null || bank0 === null) {
      return null;
    }
    const smooth = override?.smoothNormals !== false;
    const groups = shade ? snapshot.shadeGroups : snapshot.shadowGroups;
    let variants = groups.get(layout);
    const cached = variants?.get(smooth);
    if (cached !== undefined) {
      return cached;
    }
    let config = snapshot.configs.get(smooth);
    if (config === undefined) {
      const configBytes = this.hasWindGeometry ? 96 : 80;
      if (this.byteLength + configBytes > this.maximumBytes) {
        return null;
      }
      const primCount = this.index?.primitives ?? 0;
      const baseWords = [
        this.source.count,
        256,
        this.clusterHeaderWordOffset,
        this.leafCount,
        snapshot.offsets[0]!,
        snapshot.offsets[1]!,
        snapshot.offsets[2]!,
        snapshot.offsets[3]!,
        snapshot.offsets[4]!,
        snapshot.offsets[5]!,
        snapshot.offsets[6]!,
        this.outerClusterCount,
        Math.floor(this.instanceCwbvh.size / 16),
        Math.floor(snapshot.optics.size / 48),
        snapshot.omm.size / 4,
        smooth ? Math.max(1, primCount) : 0,
        snapshot.offsets[8]!,
        this.physToOrdinalCount,
        snapshot.authoredIndex >= 0 ? snapshot.offsets[snapshot.authoredIndex]! : 0,
        snapshot.authoredIndex >= 0
          ? (snapshot.staticSources[snapshot.authoredIndex - 6]?.size ?? 0) / (4 * AUTHORED_MATERIAL_PROFILE_WORDS)
          : 0
      ];
      const words = new Uint32Array(
        this.hasWindGeometry
          ? [
              ...baseWords,
              this.wpoTailWords > 0 ? snapshot.offsets[6]! + this.wpoTailOffsetWords : 0,
              this.wpoTailWords,
              primCount,
              0
            ]
          : baseWords
      );
      config = this.allocate(
        "Core8 immutable CWBVH meta config",
        words.byteLength,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.device.queue.writeBuffer(config, 0, words);
      snapshot.configs.set(smooth, config);
    }
    const buffers = shade
      ? [bank0, snapshot.arena, config]
      : [this.cwbvh8Nodes, this.cwbvh8Leaves, bank0, snapshot.arena, config];
    const group = this.device.createBindGroup({
      layout,
      entries: [
        ...buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
        ...this.windEntries(command, 11)
      ]
    });
    if (variants === undefined) {
      variants = new Map();
      groups.set(layout, variants);
    }
    variants.set(smooth, group);
    return group;
  }

  /** Asynchronous exact immutable shell topology proof decoded directly from
   * the same resident V5 virtual-geometry pages consumed by world rays.
   * Distinguishes certified closed 2-manifold volume identities, proven
   * invalid/open/non-manifold topology, pending virtual-geometry/readback
   * state, and complex meshes exceeding the bounded topology certificate cap. */
  packedSolidCertificateStatus(
    command: GPUCommandContext,
    source: PackedSolidSource
  ): PackedSolidCertificateStatus {
    const decodePipe = this.bankPipelines?.decodePackedSolid ?? null;
    if (
      command.closed ||
      !this.valid ||
      !this.leasesValid ||
      this.hasMissingSubtrees ||
      !this.clusterHeadersEnabled ||
      this.primaryResidentBank === null ||
      decodePipe === null
    ) {
      return Object.freeze({ status: "pending", reason: "query or virtual geometry subtree pending" });
    }
    const key = `${source.product}/${source.generation}/${source.reference}`;
    const cached = this.packedSolidCertificates.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const rangeOutcome = packedSolidRangesDetailed(this.leases, this.index, source);
    if (rangeOutcome.status !== "ready") {
      if (rangeOutcome.status !== "pending") {
        this.packedSolidCertificates.set(key, rangeOutcome);
      }
      return rangeOutcome;
    }
    const plan = rangeOutcome.certificate;
    const clusters = plan.clusters ?? [];
    const triBytes = plan.triangles * GI_CWBVH8_TRIANGLE_BYTES;
    const origBytes = plan.triangles * 4;
    const rangesWords = new Uint32Array(Math.max(1, clusters.length) * 4);
    let outPrefix = 0;
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i]!;
      const at = i * 4;
      rangesWords[at] = c.cluster >>> 0;
      rangesWords[at + 1] = c.count >>> 0;
      rangesWords[at + 2] = outPrefix >>> 0;
      rangesWords[at + 3] = 0;
      outPrefix += c.count;
    }
    const created: GPUBuffer[] = [];
    const alloc = (label: string, size: number, usage: number): GPUBuffer => {
      const buf = this.allocate(label, size, usage);
      created.push(buf);
      return buf;
    };
    let rangesBuf: GPUBuffer;
    let decodeOutBuf: GPUBuffer;
    let cfgBuf: GPUBuffer;
    let read: GPUBuffer;
    try {
      rangesBuf = alloc(
        "packed solid cluster ranges",
        rangesWords.byteLength,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
      decodeOutBuf = alloc(
        "packed solid decode scratch",
        triBytes + origBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      cfgBuf = alloc(
        "packed solid decode cfg",
        16,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      read = alloc(
        "small packed solid proof readback",
        triBytes + origBytes,
        GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      );
    } catch {
      this.releaseUnsubmitted(created);
      return Object.freeze({ status: "pending", reason: "certificate readback allocation deferred" });
    }
    const pendingStatus: PackedSolidCertificateStatus = Object.freeze({
      status: "pending",
      reason: "asynchronous solid shell topology readback in flight"
    });
    this.packedSolidCertificates.set(key, pendingStatus);
    this.device.queue.writeBuffer(rangesBuf, 0, rangesWords);
    this.device.queue.writeBuffer(
      cfgBuf,
      0,
      Uint32Array.of(this.clusterHeaderWordOffset, clusters.length, plan.triangles, 0)
    );
    this.observe(command);
    this.ensureTopLevelBuilt(command);
    const banks = this.leases[0]!.banks;
    const decodeGroup = this.device.createBindGroup({
      layout: decodePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: banks[0]! } },
        { binding: 1, resource: { buffer: this.directories } },
        { binding: 2, resource: { buffer: rangesBuf } },
        { binding: 3, resource: { buffer: decodeOutBuf } },
        { binding: 4, resource: { buffer: cfgBuf } },
        ...banks.slice(1).map((buffer, idx) => ({
          binding: 5 + idx,
          resource: { buffer }
        }))
      ]
    });
    const decodePass = beginNativeComputePass(command, 357, {
      label: "GI CWBVH-8 packed solid topology decode"
    });
    decodePass.setPipeline(decodePipe);
    decodePass.setBindGroup(0, decodeGroup);
    decodePass.dispatchWorkgroups(Math.ceil(plan.triangles / 64));
    decodePass.end();
    command.copyBufferToBuffer(decodeOutBuf, 0, read, 0, triBytes + origBytes);

    let completed = false;
    const fail = (): void => {
      if (completed) {
        return;
      }
      completed = true;
      this.packedSolidCertificates.delete(key);
      this.releaseUnsubmitted(created);
    };
    command.onAborted.addOne(fail);
    void command.gpuDone.then(
      async () => {
        if (completed) {
          return;
        }
        try {
          await read.mapAsync(GPUMapMode.READ);
          const mapped = read.getMappedRange(0, triBytes + origBytes);
          const triWords = new Uint32Array(mapped, 0, plan.triangles * 9);
          const origWords = new Uint32Array(mapped, triBytes, plan.triangles);
          const analysis = analyzePackedSolidShells(triWords);
          let resolvedStatus: PackedSolidCertificateStatus;
          if (!analysis.valid || analysis.componentCount < 1) {
            resolvedStatus = Object.freeze({
              status: "invalid-topology",
              reason: "mesh is open, non-manifold, degenerate, or has non-positive signed volume"
            });
          } else if (analysis.componentCount > 255) {
            resolvedStatus = Object.freeze({
              status: "uncertified-complex",
              reason: "connected closed shell count exceeds 255 compact component IDs"
            });
          } else if (analysis.componentCount === 1) {
            const localTriangles = new Float32Array(
              triWords.slice().buffer
            );
            resolvedStatus = Object.freeze({
              status: "certified",
              certificate: Object.freeze({
                ranges: plan.ranges,
                clusters: plan.clusters,
                triangles: plan.triangles,
                componentCount: 1,
                allConvex: analysis.allConvex,
                components: analysis.components,
                localTriangles
              })
            });
          } else {
            const sourcePrimComponentIds = new Uint8Array(plan.triangles);
            const triangleComponentIds = new Uint8Array(plan.triangles);
            let mappingValid = true;
            for (let k = 0; k < plan.triangles; k++) {
              const compId = analysis.triangleComponentIds[k]!;
              triangleComponentIds[k] = compId;
              const srcPrim = origWords[k]! >>> 7;
              if (srcPrim >= plan.triangles || sourcePrimComponentIds[srcPrim] !== 0) {
                mappingValid = false;
                break;
              }
              sourcePrimComponentIds[srcPrim] = compId;
            }
            const localTriangles = mappingValid
              ? new Float32Array(triWords.slice().buffer)
              : undefined;
            resolvedStatus = mappingValid
              ? Object.freeze({
                  status: "certified",
                  certificate: Object.freeze({
                    ranges: plan.ranges,
                    clusters: plan.clusters,
                    triangles: plan.triangles,
                    componentCount: analysis.componentCount,
                    allConvex: analysis.allConvex,
                    components: analysis.components,
                    sourcePrimComponentIds,
                    localTriangles,
                    triangleComponentIds
                  })
                })
              : Object.freeze({
                  status: "invalid-topology",
                  reason: "duplicate or out-of-range source primitive indices across components"
                });
          }
          read.unmap();
          if (this.valid && this.leasesValid) {
            this.packedSolidCertificates.set(key, resolvedStatus);
          }
        } catch {
          this.packedSolidCertificates.delete(key);
        } finally {
          completed = true;
          this.releaseAfterFence(created, Promise.resolve());
        }
      },
      () => {
        if (!completed) {
          completed = true;
          this.packedSolidCertificates.delete(key);
          this.releaseAfterFence(created, Promise.resolve());
        }
      }
    );
    return pendingStatus;
  }

  packedSolidCertificate(command: GPUCommandContext, source: PackedSolidSource): PackedSolidCertificate | null {
    const status = this.packedSolidCertificateStatus(command, source);
    return status.status === "certified" ? status.certificate : null;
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
    const bank0 = this.primaryResidentBank;
    if (bank0 === null) {
      throw new Error("GiSceneQuery.encodeShadow requires VG-page-direct cluster headers");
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
    const banks = this.leases[0]!.banks;
    const group = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.cwbvh8Nodes } },
        { binding: 1, resource: { buffer: this.cwbvh8Leaves } },
        { binding: 2, resource: { buffer: bank0 } },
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
        { binding: 12, resource: { buffer: this.directories } },
        ...(this.hasWindGeometry ? [{ binding: 13, resource: { buffer: this.wpoInfo! } }] : []),
        ...this.windEntries(command, 14),
        ...banks.slice(1).map((buffer, idx) => ({
          binding: 17 + idx,
          resource: { buffer }
        }))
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
