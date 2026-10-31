import { beginNativeComputePass } from "../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import { counterByteOffset } from "../debug/GpuFrameCounters.js";
import type {
  ResourceAccounting,
  ResourceHandle as AccountingResourceHandle
} from "../gpu/ResourceAccounting.js";
import type { FrameGraph } from "../framegraph/FrameGraph.js";
import { resolveGpuEncoder } from "../framegraph/FrameGraph.js";
import type { GpuAssetBindings } from "../gpu/GpuAssetStore.js";
import { GPU_GEOMETRY_ABI_VERSION } from "../gpu/GpuGeometryAbi.js";
import { GPU_INSTANCE_ABI_VERSION } from "../gpu/GpuInstanceAbi.js";
import type { GeometryProductGpuBindingsV1 } from "../gpu/VirtualGeometryResidency.js";
import type { GpuSceneBindings } from "../gpu/GpuScene.js";
import {
  GPU_DISPATCH_INDIRECT_ARGS_SIZE,
  GPU_DRAW_INDIRECT_ARGS_SIZE,
  GPU_RASTER_WORK_SCHEMA,
  GPU_TRAVERSAL_WORK_SCHEMA,
  GPU_VISIBLE_CLUSTER_RECORD_SCHEMA,
  GPU_WORK_QUEUE_HEADER_SCHEMA
} from "../gpu/GpuWorkGenerationAbi.js";
import {
  GEOMETRY_PAGE_DEMAND_MASK_HEADER_BYTES_V1,
  GEOMETRY_PAGE_DEMAND_MASK_WORD_BYTES_V1,
  GEOMETRY_PAGE_DEMAND_MAX_MASK_BYTES_V1,
  GEOMETRY_PAGE_DEMAND_MAX_RECORD_CAPACITY_V1,
  GEOMETRY_PAGE_DEMAND_DEFAULT_FLAGS_V1,
  GEOMETRY_PAGE_DEMAND_RECORD_BYTES,
  GEOMETRY_PAGE_DEMAND_HEADER_BYTES
} from "../gpu/GeometryPageDemandAbiV1.js";
import { writeGpuBuffer } from "../gpu/GpuQueueEvidence.js";
import { HIERARCHY_LOD_ANCHOR_BYTES } from "../shaders/hierarchy_lod.js";
import {
  HIERARCHICAL_VIEW_OFFSETS,
  HIERARCHICAL_VIEW_UNIFORM_SIZE,
  HIERARCHICAL_HZB_WORK_GENERATION_WGSL,
  HIERARCHICAL_VIRTUAL_HZB_WORK_GENERATION_WGSL,
  HIERARCHICAL_VIRTUAL_WORK_GENERATION_WGSL,
  HIERARCHICAL_WORK_GENERATION_WGSL,
  HIERARCHICAL_WORKGROUP_SIZE,
  createHierarchicalWorkGenerationWgsl
} from "../shaders/hierarchical_work_generation.js";

const PREPARED_HIERARCHY_WORK_BRAND: unique symbol = Symbol("EEngine.PreparedHierarchyWork");

// WebGPU validates a runtime-sized storage array against the fixed prefix plus
// one element, even though an empty logical queue is represented by written=0.
const TRAVERSAL_QUEUE_MIN_BINDING_SIZE =
  GPU_WORK_QUEUE_HEADER_SCHEMA.stride + GPU_TRAVERSAL_WORK_SCHEMA.stride;
const VISIBLE_CLUSTER_QUEUE_MIN_BINDING_SIZE =
  GPU_WORK_QUEUE_HEADER_SCHEMA.stride + GPU_VISIBLE_CLUSTER_RECORD_SCHEMA.stride;
const RASTER_WORK_QUEUE_MIN_BINDING_SIZE =
  GPU_WORK_QUEUE_HEADER_SCHEMA.stride + GPU_RASTER_WORK_SCHEMA.stride;

// First production crossover is deliberately bounded to the measured C case
// (144 instances / 144 proven exact-triangle RasterWork capacity).
// Broaden only with another same-condition wavefront-vs-fused GPU sweep; the
// fused shader serializes tiny exact-triangle groups per instance.
export const FUSED_LEAF_INSTANCE_THRESHOLD = 144;
export const FUSED_LEAF_RASTER_WORK_THRESHOLD = 144;
export type HierarchicalWorkImplementation = "wavefront" | "fused-leaf";

export interface HierarchicalWorkSceneDescriptor {
  readonly assets: GpuAssetBindings;
  readonly scene: GpuSceneBindings;
  readonly activeSlots: GPUBuffer;
  readonly instanceCount: number;
  /** Zero-based deepest reachable Cluster depth. */
  readonly maxHierarchyDepth: number;
  readonly traversalWorkCapacity: number;
  readonly visibleClusterCapacity: number;
  readonly rasterWorkCapacity: number;
  /** Real profiler counters or the Packed Scene disabled sink. */
  readonly counterBuffer: GPUBuffer;
  /** Active Product heap; omitted keeps the feature-off V2 pipeline exact. */
  readonly virtualGeometry?: GeometryProductGpuBindingsV1;
}

export interface HierarchicalWorkConfig {
  readonly sseThreshold: number;
  readonly countersEnabled: boolean;
  /** Sampling/test-only queue headers. Defaults to countersEnabled. */
  readonly diagnosticsEnabled?: boolean;
  /** Test-only escape hatch; production uses the static crossover decision. */
  readonly fusedLeafEnabled?: boolean;
  /** Test/pressure override. Production defaults to the proven scene capacity. */
  readonly traversalWorkCapacity?: number;
  /** False for the main VisibilityKey V2 path; leaves VisibleCluster as the terminal queue. */
  readonly rasterExpansionEnabled?: boolean;
  /** Capacity of the GPU-produced virtual geometry page-demand queue. */
  readonly pageDemandCapacity?: number;
}

export interface HierarchicalWorkBindingInputs {
  readonly counterBuffer: GPUBuffer;
  readonly sseThreshold: number;
  readonly countersEnabled: boolean;
}

export interface HierarchicalWorkFeatures {
  /** Requested/selected light-space domains; internal to Shadow Geometry. */
  readonly shadowTiles?: GPUBuffer;
  readonly coneEnabled?: boolean;
  /** Every selected instance must contain these bits; zero keeps the main view behavior. */
  readonly requiredInstanceFlags?: number;
  /** Selected instances must contain none of these bits. */
  readonly excludedInstanceFlags?: number;
  /** Null means history is invalid and the traversal must fail open. */
  readonly previousHzb?: Readonly<{
    view: GPUTextureView;
    width: number;
    height: number;
    mipLevelCount: number;
    /** Matrix used when the committed HZB was built. Column-major. */
    worldToClipMatrix: ArrayLike<number>;
  }> | null;
  /** Frame/scene epoch copied into the GPU demand queue header. */
  readonly demandFrameRevisionLow?: number;
  /** Flags copied into Product page-demand records (main-view flags by default). */
  readonly pageDemandFlags?: number;
  /** Internal Product-local request mask word count; zero when disabled. */
  readonly pageDemandMaskWordCount?: number;
}

export interface HierarchicalWorkEvidenceLayout {
  readonly headerStride: number;
  readonly rootHeaderIndex: 0;
  readonly traversalHeaderBegin: 1;
  readonly traversalHeaderCount: number;
  readonly selectedHeaderIndex: number;
  readonly rasterHeaderIndex: number | null;
  readonly totalHeaderCount: number;
}

export interface GeneratedHierarchyWork {
  /** Shared per-frame view/SSE for the complementary meshlet LOD gate. */
  readonly viewUniform: GPUBuffer;
  /** Current per-instance stable SSE camera positions; owned by hierarchy. */
  readonly lodAnchors: GPUBuffer | null;
  /** Header begins at byte 0; VisibleCluster records begin at byte 32. */
  readonly visibleClusters: GPUBuffer;
  readonly visibleClusterCapacity: number;
  /** Header begins at byte 0; RasterWork records begin at byte 32. */
  readonly rasterWork: GPUBuffer | null;
  readonly rasterWorkCapacity: number;
  /** Complete 16 B drawIndirect record written by the GPU every frame. */
  readonly drawIndirect: GPUBuffer | null;
  /** Sampling-only root, round output, selected and RasterWork headers. */
  readonly evidence: GPUBuffer | null;
  readonly evidenceLayout: HierarchicalWorkEvidenceLayout;
  readonly encodedRoundCount: number;
  readonly implementation: HierarchicalWorkImplementation;
  readonly virtualGeometryEnabled: boolean;
  readonly rasterExpansionEnabled: boolean;
  /** GPU producer queue; present only for virtual geometry scenes. */
  readonly pageDemand: GPUBuffer | null;
  /** Product-local frame scratch mask; never read back as payload. */
  readonly pageDemandMask: GPUBuffer | null;
}

export interface PreparedHierarchyWork {
  readonly [PREPARED_HIERARCHY_WORK_BRAND]: true;
  readonly generated: GeneratedHierarchyWork;
}

export interface HierarchicalWorkGraphJob {
  readonly prepared: PreparedHierarchyWork;
  /** Called at graph execution so compiled graphs do not capture stale view data. */
  readonly view: () => GeometryHierarchyView;
}

interface PreparedState {
  readonly owner: HierarchicalWorkGenerator;
  scene: HierarchicalWorkSceneDescriptor;
  sseThreshold: number;
  readonly traversalCapacity: number;
  readonly roundCount: number;
  readonly implementation: HierarchicalWorkImplementation;
  readonly virtualGeometryEnabled: boolean;
  readonly traversalQueues: readonly [GPUBuffer, GPUBuffer] | null;
  readonly selectedQueue: GPUBuffer;
  readonly rasterQueue: GPUBuffer | null;
  readonly drawIndirect: GPUBuffer | null;
  readonly rasterExpansionEnabled: boolean;
  readonly pageDemand: GPUBuffer | null;
  readonly pageDemandMask: GPUBuffer | null;
  readonly pageDemandMaskWordCount: number;
  readonly dispatchArgs: readonly [GPUBuffer, GPUBuffer, GPUBuffer | null] | null;
  readonly evidence: GPUBuffer | null;
  readonly evidenceLayout: HierarchicalWorkEvidenceLayout;
  readonly viewUniform: GPUBuffer;
  readonly lodAnchors: GPUBuffer | null;
  readonly previousLodAnchors: GPUBuffer | null;
  rootBindGroup: GPUBindGroup | null;
  hzbRootBindGroups: WeakMap<GPUTextureView, GPUBindGroup>;
  traversalBindGroups: readonly [GPUBindGroup, GPUBindGroup] | null;
  hzbTraversalBindGroups: WeakMap<GPUTextureView, readonly [GPUBindGroup, GPUBindGroup]>;
  expansionBindGroup: GPUBindGroup | null;
  readonly dispatchPreparationBindGroup: GPUBindGroup | null;
  leafBindGroup: GPUBindGroup | null;
  hzbLeafBindGroups: WeakMap<GPUTextureView, GPUBindGroup>;
  countersEnabled: boolean;
  readonly diagnosticsEnabled: boolean;
  readonly buffers: readonly GPUBuffer[];
  destroyed: boolean;
}

const PREPARED_STATE = new WeakMap<object, PreparedState>();

const INSTANCE_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "R3-D Hierarchy/fused root group0",
  entries: [
    { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform", minBindingSize: HIERARCHICAL_VIEW_UNIFORM_SIZE }
    },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    {
      binding: 5,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: TRAVERSAL_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 6,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: VISIBLE_CLUSTER_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 7,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: GPU_DISPATCH_INDIRECT_ARGS_SIZE }
    },
    { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage", minBindingSize: 256 } }
  ]
};

const HZB_INSTANCE_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "R3-D Hierarchy/fused root + previous HZB group0",
  entries: [
    ...INSTANCE_GROUP.entries,
    {
      binding: 10,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: "unfilterable-float", viewDimension: "2d" }
    }
  ]
};

const VIRTUAL_INSTANCE_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "S1 Geometry Product/fused root group0",
  entries: [
    ...INSTANCE_GROUP.entries,
    {
      binding: 13,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: HIERARCHY_LOD_ANCHOR_BYTES }
    },
    {
      binding: 15,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "read-only-storage", minBindingSize: HIERARCHY_LOD_ANCHOR_BYTES }
    },
    { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    {
      binding: 12,
      visibility: GPUShaderStage.COMPUTE,
      buffer: {
        type: "storage",
        minBindingSize: GEOMETRY_PAGE_DEMAND_HEADER_BYTES + GEOMETRY_PAGE_DEMAND_RECORD_BYTES
      }
    },
    {
      binding: 14,
      visibility: GPUShaderStage.COMPUTE,
      buffer: {
        type: "storage",
        minBindingSize: GEOMETRY_PAGE_DEMAND_MASK_HEADER_BYTES_V1 + GEOMETRY_PAGE_DEMAND_MASK_WORD_BYTES_V1
      }
    }
  ]
};

const HZB_VIRTUAL_INSTANCE_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "S1 Geometry Product/fused root + previous HZB group0",
  entries: [
    ...VIRTUAL_INSTANCE_GROUP.entries,
    {
      binding: 10,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: "unfilterable-float", viewDimension: "2d" }
    }
  ]
};

const TRAVERSAL_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "R3-B Hierarchy/traversal group1",
  entries: [
    {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform", minBindingSize: HIERARCHICAL_VIEW_UNIFORM_SIZE }
    },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    {
      binding: 5,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "read-only-storage", minBindingSize: TRAVERSAL_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 6,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: TRAVERSAL_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 7,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: VISIBLE_CLUSTER_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 8,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: GPU_DISPATCH_INDIRECT_ARGS_SIZE }
    },
    { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage", minBindingSize: 256 } }
  ]
};

const HZB_TRAVERSAL_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "R3-D Hierarchy/traversal + previous HZB group1",
  entries: [
    ...TRAVERSAL_GROUP.entries,
    {
      binding: 10,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: "unfilterable-float", viewDimension: "2d" }
    }
  ]
};

const VIRTUAL_TRAVERSAL_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "S1 Geometry Product/hierarchy traversal group1",
  entries: [
    ...TRAVERSAL_GROUP.entries,
    {
      binding: 12,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "read-only-storage", minBindingSize: HIERARCHY_LOD_ANCHOR_BYTES }
    },
    { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    {
      binding: 13,
      visibility: GPUShaderStage.COMPUTE,
      buffer: {
        type: "storage",
        minBindingSize: GEOMETRY_PAGE_DEMAND_HEADER_BYTES + GEOMETRY_PAGE_DEMAND_RECORD_BYTES
      }
    },
    {
      binding: 14,
      visibility: GPUShaderStage.COMPUTE,
      buffer: {
        type: "storage",
        minBindingSize: GEOMETRY_PAGE_DEMAND_MASK_HEADER_BYTES_V1 + GEOMETRY_PAGE_DEMAND_MASK_WORD_BYTES_V1
      }
    }
  ]
};

const HZB_VIRTUAL_TRAVERSAL_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "S1 Geometry Product/hierarchy traversal + previous HZB group1",
  entries: [
    ...VIRTUAL_TRAVERSAL_GROUP.entries,
    {
      binding: 10,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: "unfilterable-float", viewDimension: "2d" }
    }
  ]
};

const EXPANSION_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "R3-C Hierarchy/RasterWork expansion group2",
  entries: [
    {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform", minBindingSize: HIERARCHICAL_VIEW_UNIFORM_SIZE }
    },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    {
      binding: 2,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "read-only-storage", minBindingSize: VISIBLE_CLUSTER_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 3,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: RASTER_WORK_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 4,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: GPU_DRAW_INDIRECT_ARGS_SIZE }
    },
    { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage", minBindingSize: 256 } },
    { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
  ]
};

const DISPATCH_PREPARATION_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "R3-C Hierarchy/RasterWork dispatch preparation group2",
  entries: [
    {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform", minBindingSize: HIERARCHICAL_VIEW_UNIFORM_SIZE }
    },
    {
      binding: 2,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "read-only-storage", minBindingSize: VISIBLE_CLUSTER_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 5,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: GPU_DISPATCH_INDIRECT_ARGS_SIZE }
    }
  ]
};

const LEAF_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "R3-D Hierarchy/fused leaf group3",
  entries: [
    { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform", minBindingSize: HIERARCHICAL_VIEW_UNIFORM_SIZE }
    },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    {
      binding: 4,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: VISIBLE_CLUSTER_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 5,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: RASTER_WORK_QUEUE_MIN_BINDING_SIZE }
    },
    {
      binding: 6,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage", minBindingSize: GPU_DRAW_INDIRECT_ARGS_SIZE }
    },
    { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage", minBindingSize: 256 } },
    { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
  ]
};

const HZB_LEAF_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "R3-D Hierarchy/fused leaf + previous HZB group3",
  entries: [
    ...LEAF_GROUP.entries,
    {
      binding: 10,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: "unfilterable-float", viewDimension: "2d" }
    }
  ]
};

/**
 * Unique owner for R3 frame-local root/ping-pong/selected work resources.
 *
 * `prepare()` is infrequent scene/topology work. `encode()` performs no CPU
 * visibility traversal, readback or submit. Prepared bindings must be rebuilt
 * when either the Asset or Instance table epoch changes. Call `release()` only
 * after the caller has established GPU completion for the last use.
 */
export class HierarchicalWorkGenerator {
  /** Standalone consumers prepare the implementation selected by the real work
   * descriptor, including the optional raster expansion and previous-HZB path. */
  async prepareWorkPipelines(prepared: PreparedHierarchyWork, previousHzb = false): Promise<void> {
    const state = this.requirePrepared(prepared);
    if (state.implementation === "fused-leaf") {
      await this.leafPipeline.prepare();
      if (previousHzb) {
        await this.obtainHzbLeafPipeline().prepare();
      }
      return;
    }
    await this.preparePipelines({
      product: state.virtualGeometryEnabled,
      previousHzb,
      shadow: false,
      depth: state.scene.maxHierarchyDepth
    });
    if (state.rasterExpansionEnabled) {
      await Promise.all([this.dispatchPreparationPipeline.prepare(), this.expansionPipeline.prepare()]);
    }
  }

  async preparePipelines(profile: {
    product: boolean;
    previousHzb: boolean;
    shadow: boolean;
    depth: number;
  }): Promise<void> {
    const pipelines: PreparedComputePipeline[] = [];
    if (profile.shadow) {
      pipelines.push(this.obtainShadowPipeline(profile.product, false));
      if (profile.depth > 0 || profile.product) {
        pipelines.push(this.obtainShadowPipeline(profile.product, true));
      }
    } else {
      pipelines.push(profile.product ? this.obtainVirtualRootPipeline() : this.rootPipeline);
      if (profile.depth > 0 || profile.product) {
        pipelines.push(profile.product ? this.obtainVirtualTraversalPipeline() : this.traversalPipeline);
      }
      if (profile.previousHzb) {
        pipelines.push(profile.product ? this.obtainHzbVirtualRootPipeline() : this.obtainHzbRootPipeline());
        if (profile.depth > 0 || profile.product) {
          pipelines.push(
            profile.product ? this.obtainHzbVirtualTraversalPipeline() : this.obtainHzbTraversalPipeline()
          );
        }
      }
    }
    await Promise.all(pipelines.map((pipeline) => pipeline.prepare()));
  }

  private shadowLayout?: GPUBindGroupLayout;
  private readonly shadowPipelines = new Map<string, PreparedComputePipeline>();
  private readonly shadowGroups = new WeakMap<GPUBuffer, GPUBindGroup>();
  private readonly rootPipeline: PreparedComputePipeline;
  private hzbRootPipeline: PreparedComputePipeline | null = null;
  private virtualRootPipeline: PreparedComputePipeline | null = null;
  private hzbVirtualRootPipeline: PreparedComputePipeline | null = null;
  private readonly traversalPipeline: PreparedComputePipeline;
  private hzbTraversalPipeline: PreparedComputePipeline | null = null;
  private virtualTraversalPipeline: PreparedComputePipeline | null = null;
  private hzbVirtualTraversalPipeline: PreparedComputePipeline | null = null;
  private readonly leafPipeline: PreparedComputePipeline;
  private hzbLeafPipeline: PreparedComputePipeline | null = null;
  private readonly expansionPipeline: PreparedComputePipeline;
  private readonly dispatchPreparationPipeline: PreparedComputePipeline;
  private readonly instanceLayout: GPUBindGroupLayout;
  private hzbInstanceLayout: GPUBindGroupLayout | null = null;
  private virtualInstanceLayout: GPUBindGroupLayout | null = null;
  private hzbVirtualInstanceLayout: GPUBindGroupLayout | null = null;
  private readonly traversalLayout: GPUBindGroupLayout;
  private hzbTraversalLayout: GPUBindGroupLayout | null = null;
  private virtualTraversalLayout: GPUBindGroupLayout | null = null;
  private hzbVirtualTraversalLayout: GPUBindGroupLayout | null = null;
  private readonly leafLayout: GPUBindGroupLayout;
  private hzbLeafLayout: GPUBindGroupLayout | null = null;
  private readonly expansionLayout: GPUBindGroupLayout;
  private readonly dispatchPreparationLayout: GPUBindGroupLayout;
  private readonly emptyLayout: GPUBindGroupLayout;
  private readonly prepared = new Set<PreparedHierarchyWork>();
  private readonly accountingHandles = new WeakMap<GPUBuffer, AccountingResourceHandle>();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly resourceAccounting?: ResourceAccounting,
    private readonly accountingOwner = "VisibilityWorkSet"
  ) {
    const module = device.createShaderModule({
      label: "R3-B Hierarchical Work Generation",
      code: HIERARCHICAL_WORK_GENERATION_WGSL
    });
    this.instanceLayout = device.createBindGroupLayout(INSTANCE_GROUP);
    this.traversalLayout = device.createBindGroupLayout(TRAVERSAL_GROUP);
    this.leafLayout = device.createBindGroupLayout(LEAF_GROUP);
    this.expansionLayout = device.createBindGroupLayout(EXPANSION_GROUP);
    this.dispatchPreparationLayout = device.createBindGroupLayout(DISPATCH_PREPARATION_GROUP);
    this.emptyLayout = device.createBindGroupLayout({
      label: "R3-B Hierarchy/empty group0",
      entries: []
    });
    this.rootPipeline = new PreparedComputePipeline(device, {
      label: "R3-D Hierarchy/fused InstanceCull + root Cluster",
      layout: device.createPipelineLayout({
        label: "R3-D Hierarchy/fused root pipeline layout",
        bindGroupLayouts: [this.instanceLayout]
      }),
      compute: { module, entryPoint: "r3_fused_root_cull" }
    });
    this.traversalPipeline = new PreparedComputePipeline(device, {
      label: "R3-B Hierarchy/Cluster Frustum + SSE traversal",
      layout: device.createPipelineLayout({
        label: "R3-B Hierarchy/traversal pipeline layout",
        bindGroupLayouts: [this.emptyLayout, this.traversalLayout]
      }),
      compute: { module, entryPoint: "r3_traverse_clusters" }
    });
    this.leafPipeline = new PreparedComputePipeline(device, {
      label: "R3-D Hierarchy/depth-0 fused leaf work",
      layout: device.createPipelineLayout({
        label: "R3-D Hierarchy/fused leaf pipeline layout",
        bindGroupLayouts: [this.emptyLayout, this.emptyLayout, this.emptyLayout, this.leafLayout]
      }),
      compute: { module, entryPoint: "r3_fused_leaf_work" }
    });
    this.expansionPipeline = new PreparedComputePipeline(device, {
      label: "R3-C Hierarchy/VisibleCluster → RasterWork",
      layout: device.createPipelineLayout({
        label: "R3-C Hierarchy/RasterWork expansion pipeline layout",
        bindGroupLayouts: [this.emptyLayout, this.emptyLayout, this.expansionLayout]
      }),
      compute: { module, entryPoint: "r3_expand_raster_work" }
    });
    this.dispatchPreparationPipeline = new PreparedComputePipeline(device, {
      label: "R3-C Hierarchy/prepare RasterWork dispatch",
      layout: device.createPipelineLayout({
        label: "R3-C Hierarchy/RasterWork dispatch preparation layout",
        bindGroupLayouts: [this.emptyLayout, this.emptyLayout, this.dispatchPreparationLayout]
      }),
      compute: { module, entryPoint: "r3_prepare_raster_dispatch" }
    });
  }

  prepare(scene: HierarchicalWorkSceneDescriptor, config: HierarchicalWorkConfig): PreparedHierarchyWork {
    this.assertAlive();
    validateSceneDescriptor(scene);
    if (!Number.isFinite(config.sseThreshold) || config.sseThreshold < 0) {
      throw new RangeError("R3-B sseThreshold must be non-negative and finite");
    }
    if (typeof config.countersEnabled !== "boolean") {
      throw new TypeError("R3-C countersEnabled must be boolean");
    }
    if (config.diagnosticsEnabled !== undefined && typeof config.diagnosticsEnabled !== "boolean") {
      throw new TypeError("R3-D diagnosticsEnabled must be boolean");
    }
    const traversalCapacity = config.traversalWorkCapacity ?? scene.traversalWorkCapacity;
    assertPositiveU32(traversalCapacity, "R3-B traversal capacity");
    if (traversalCapacity > scene.traversalWorkCapacity) {
      throw new RangeError("R3-B traversal capacity override exceeds the proven scene capacity");
    }
    const rasterExpansionEnabled = config.rasterExpansionEnabled ?? true;
    const virtualGeometryEnabled = scene.virtualGeometry !== undefined;
    // Product root dispatch only seeds nodes. Even a depth-0 forest needs
    // one traversal dispatch to consume its leaf; ordinary roots are tested
    // in the root shader itself.
    const roundCount = checkedAddU32(
      scene.maxHierarchyDepth,
      virtualGeometryEnabled ? 2 : 1,
      "Geometry hierarchy round count"
    );
    const pageDemandCapacity =
      config.pageDemandCapacity ??
      Math.min(Math.max(1, scene.visibleClusterCapacity), GEOMETRY_PAGE_DEMAND_MAX_RECORD_CAPACITY_V1);
    assertPositiveU32(pageDemandCapacity, "R3-D virtual page demand capacity");
    if (pageDemandCapacity > GEOMETRY_PAGE_DEMAND_MAX_RECORD_CAPACITY_V1) {
      throw new RangeError("R3-D virtual page demand capacity exceeds the bounded readback queue");
    }
    const pageDemandMaskWordCount = virtualGeometryEnabled
      ? Math.ceil(scene.virtualGeometry!.pageCount / 32)
      : 0;
    if (
      virtualGeometryEnabled &&
      (!Number.isSafeInteger(scene.virtualGeometry!.pageCount) ||
        scene.virtualGeometry!.pageCount <= 0 ||
        pageDemandMaskWordCount <= 0 ||
        GEOMETRY_PAGE_DEMAND_MASK_HEADER_BYTES_V1 +
          pageDemandMaskWordCount * GEOMETRY_PAGE_DEMAND_MASK_WORD_BYTES_V1 >
          GEOMETRY_PAGE_DEMAND_MAX_MASK_BYTES_V1)
    ) {
      throw new RangeError("S4 Product-local page demand mask exceeds the bounded mask budget");
    }
    const implementation = virtualGeometryEnabled
      ? "wavefront"
      : rasterExpansionEnabled
        ? selectHierarchicalWorkImplementation(scene, config)
        : "wavefront";
    const diagnosticsEnabled = config.diagnosticsEnabled ?? config.countersEnabled;
    validateDispatchCapacity(
      this.device,
      scene.instanceCount,
      implementation === "fused-leaf" ? "R3-D fused leaf work" : "R3-D fused root work"
    );
    if (implementation === "wavefront") {
      validateDispatchCapacity(this.device, traversalCapacity, "R3-B Cluster traversal");
      if (rasterExpansionEnabled) {
        validateWorkgroupCapacity(this.device, scene.visibleClusterCapacity, "R3-C RasterWork expansion");
      }
    }

    const buffers: GPUBuffer[] = [];
    try {
      const ping =
        implementation === "wavefront"
          ? this.createQueue(
              "R3-D/TraversalQueue/ping",
              traversalCapacity,
              GPU_TRAVERSAL_WORK_SCHEMA.stride,
              buffers
            )
          : null;
      const pong =
        implementation === "wavefront"
          ? this.createQueue(
              "R3-D/TraversalQueue/pong",
              traversalCapacity,
              GPU_TRAVERSAL_WORK_SCHEMA.stride,
              buffers
            )
          : null;
      const selectedQueue = this.createQueue(
        "R3-D/VisibleClusterQueue",
        scene.visibleClusterCapacity,
        GPU_VISIBLE_CLUSTER_RECORD_SCHEMA.stride,
        buffers
      );
      const pageDemand = virtualGeometryEnabled
        ? this.createPageDemandQueue("S4/GeometryPageDemand", pageDemandCapacity, buffers)
        : null;
      const pageDemandMask = virtualGeometryEnabled
        ? this.createPageDemandMask("S4/GeometryPageDemandMask", pageDemandMaskWordCount, buffers)
        : null;
      const anchorBytes = Math.max(
        HIERARCHY_LOD_ANCHOR_BYTES,
        scene.scene.highWaterCount * HIERARCHY_LOD_ANCHOR_BYTES
      );
      if (virtualGeometryEnabled && anchorBytes > Number(this.device.limits.maxStorageBufferBindingSize)) {
        throw new RangeError("LOD anchors exceed maxStorageBufferBindingSize");
      }
      const makeAnchors = (label: string): GPUBuffer | null =>
        virtualGeometryEnabled
          ? this.createBuffer(
              {
                label,
                size: anchorBytes,
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
              },
              buffers
            )
          : null;
      const lodAnchors = makeAnchors("Geometry/LOD current anchors");
      const previousLodAnchors = makeAnchors("Geometry/LOD committed anchors");
      const rasterQueue = rasterExpansionEnabled
        ? this.createQueue(
            "R3-D/RasterWorkQueue",
            scene.rasterWorkCapacity,
            GPU_RASTER_WORK_SCHEMA.stride,
            buffers
          )
        : null;
      const pingArgs =
        implementation === "wavefront" ? this.createDispatchArgs("R3-D/dispatch/ping", buffers) : null;
      const pongArgs =
        implementation === "wavefront" ? this.createDispatchArgs("R3-D/dispatch/pong", buffers) : null;
      const selectedArgs =
        implementation === "wavefront" && rasterExpansionEnabled
          ? this.createDispatchArgs("R3-D/dispatch/VisibleCluster", buffers)
          : null;
      const drawIndirect = rasterExpansionEnabled
        ? this.createInitializedBuffer(
            {
              label: "R3-C/Hardware Visibility drawIndirect",
              size: GPU_DRAW_INDIRECT_ARGS_SIZE,
              usage:
                GPUBufferUsage.STORAGE |
                GPUBufferUsage.INDIRECT |
                GPUBufferUsage.COPY_SRC |
                GPUBufferUsage.COPY_DST
            },
            new Uint8Array(new Uint32Array([0, 1, 0, 0]).buffer),
            buffers
          )
        : null;
      const evidenceHeaderCount = checkedAddU32(
        roundCount,
        rasterExpansionEnabled ? 3 : 2,
        "R3-B evidence header count"
      );
      const evidence = diagnosticsEnabled
        ? this.createEvidenceBuffer(
            evidenceHeaderCount,
            roundCount,
            scene,
            traversalCapacity,
            rasterExpansionEnabled,
            buffers
          )
        : null;
      const viewUniform = this.createBuffer(
        {
          label: "R3-B/view-uniform",
          size: HIERARCHICAL_VIEW_UNIFORM_SIZE,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        },
        buffers
      );

      const rootBindGroup =
        implementation === "wavefront"
          ? this.createRootBindGroup(
              virtualGeometryEnabled ? this.obtainVirtualInstanceLayout() : this.instanceLayout,
              "R3-D/fused root bindings",
              scene,
              viewUniform,
              ping!,
              selectedQueue,
              pingArgs!,
              pageDemand ?? undefined,
              pageDemandMask ?? undefined,
              lodAnchors ?? undefined,
              previousLodAnchors ?? undefined
            )
          : null;
      const createTraversalGroup = (
        label: string,
        input: GPUBuffer,
        output: GPUBuffer,
        outputArgs: GPUBuffer
      ): GPUBindGroup =>
        this.device.createBindGroup({
          label,
          layout: virtualGeometryEnabled ? this.obtainVirtualTraversalLayout() : this.traversalLayout,
          entries: [
            { binding: 0, resource: { buffer: viewUniform } },
            { binding: 1, resource: { buffer: scene.scene.instances } },
            { binding: 2, resource: { buffer: scene.assets.geometryRecords } },
            { binding: 3, resource: { buffer: scene.assets.clusterRecords } },
            { binding: 4, resource: { buffer: scene.assets.clusterChildren } },
            { binding: 5, resource: { buffer: input } },
            { binding: 6, resource: { buffer: output } },
            { binding: 7, resource: { buffer: selectedQueue } },
            { binding: 8, resource: { buffer: outputArgs } },
            { binding: 9, resource: { buffer: scene.counterBuffer } },
            ...(scene.virtualGeometry === undefined
              ? []
              : [
                  { binding: 11, resource: { buffer: scene.virtualGeometry.metadata } },
                  { binding: 12, resource: { buffer: lodAnchors! } },
                  { binding: 13, resource: { buffer: pageDemand! } },
                  { binding: 14, resource: { buffer: pageDemandMask! } }
                ])
          ]
        });
      const traversalBindGroups =
        implementation === "wavefront"
          ? Object.freeze([
              createTraversalGroup("R3-D/ping → pong", ping!, pong!, pongArgs!),
              createTraversalGroup("R3-D/pong → ping", pong!, ping!, pingArgs!)
            ] as const)
          : null;
      const expansionBindGroup =
        implementation === "wavefront" && rasterExpansionEnabled
          ? this.device.createBindGroup({
              label: "R3-C/VisibleCluster → RasterWork bindings",
              layout: this.expansionLayout,
              entries: [
                { binding: 0, resource: { buffer: viewUniform } },
                { binding: 1, resource: { buffer: scene.assets.clusterRecords } },
                { binding: 2, resource: { buffer: selectedQueue } },
                { binding: 3, resource: { buffer: rasterQueue! } },
                { binding: 4, resource: { buffer: drawIndirect! } },
                { binding: 6, resource: { buffer: scene.counterBuffer } },
                { binding: 7, resource: { buffer: scene.assets.meshletRecords } }
              ]
            })
          : null;
      const dispatchPreparationBindGroup =
        implementation === "wavefront" && rasterExpansionEnabled
          ? this.device.createBindGroup({
              label: "R3-C/prepare RasterWork dispatch bindings",
              layout: this.dispatchPreparationLayout,
              entries: [
                { binding: 0, resource: { buffer: viewUniform } },
                { binding: 2, resource: { buffer: selectedQueue } },
                { binding: 5, resource: { buffer: selectedArgs! } }
              ]
            })
          : null;
      const leafBindGroup =
        implementation === "fused-leaf"
          ? this.createLeafBindGroup(
              this.leafLayout,
              "R3-D/fused leaf bindings",
              scene,
              viewUniform,
              selectedQueue,
              rasterQueue!,
              drawIndirect!
            )
          : null;
      const evidenceLayout = Object.freeze({
        headerStride: GPU_WORK_QUEUE_HEADER_SCHEMA.stride,
        rootHeaderIndex: 0 as const,
        traversalHeaderBegin: 1 as const,
        traversalHeaderCount: roundCount,
        selectedHeaderIndex: roundCount + 1,
        rasterHeaderIndex: rasterExpansionEnabled ? roundCount + 2 : null,
        totalHeaderCount: evidenceHeaderCount
      });
      const generated = Object.freeze({
        viewUniform,
        lodAnchors,
        visibleClusters: selectedQueue,
        visibleClusterCapacity: scene.visibleClusterCapacity,
        rasterWork: rasterQueue,
        rasterWorkCapacity: rasterExpansionEnabled ? scene.rasterWorkCapacity : 0,
        drawIndirect,
        evidence,
        evidenceLayout,
        encodedRoundCount: roundCount,
        implementation,
        virtualGeometryEnabled,
        rasterExpansionEnabled,
        pageDemand,
        pageDemandMask
      });
      const prepared = Object.freeze({
        [PREPARED_HIERARCHY_WORK_BRAND]: true as const,
        generated
      });
      const state: PreparedState = {
        owner: this,
        scene,
        sseThreshold: config.sseThreshold,
        traversalCapacity,
        roundCount,
        implementation,
        virtualGeometryEnabled,
        traversalQueues: ping !== null && pong !== null ? [ping, pong] : null,
        selectedQueue,
        rasterQueue,
        drawIndirect,
        rasterExpansionEnabled,
        pageDemand,
        pageDemandMask,
        pageDemandMaskWordCount,
        lodAnchors,
        previousLodAnchors,
        dispatchArgs: pingArgs !== null && pongArgs !== null ? [pingArgs, pongArgs, selectedArgs] : null,
        evidence,
        evidenceLayout,
        viewUniform,
        rootBindGroup,
        hzbRootBindGroups: new WeakMap(),
        traversalBindGroups,
        hzbTraversalBindGroups: new WeakMap(),
        expansionBindGroup,
        dispatchPreparationBindGroup,
        leafBindGroup,
        hzbLeafBindGroups: new WeakMap(),
        countersEnabled: config.countersEnabled,
        diagnosticsEnabled,
        buffers: Object.freeze(buffers),
        destroyed: false
      };
      PREPARED_STATE.set(prepared as object, state);
      this.prepared.add(prepared);
      return prepared;
    } catch (error) {
      for (const buffer of buffers) this.destroyBuffer(buffer);
      throw error;
    }
  }

  /** Rebuilds only lightweight bind groups and uniforms for a stable work set. */
  rebind(prepared: PreparedHierarchyWork, bindings: HierarchicalWorkBindingInputs): void {
    const state = this.requirePrepared(prepared);
    if (!Number.isFinite(bindings.sseThreshold) || bindings.sseThreshold < 0) {
      throw new RangeError("R3-B sseThreshold must be non-negative and finite");
    }
    if (typeof bindings.countersEnabled !== "boolean") {
      throw new TypeError("R3-C countersEnabled must be boolean");
    }
    if (
      state.scene.counterBuffer === bindings.counterBuffer &&
      state.sseThreshold === bindings.sseThreshold &&
      state.countersEnabled === bindings.countersEnabled
    ) {
      return;
    }

    state.scene = Object.freeze({
      ...state.scene,
      counterBuffer: bindings.counterBuffer
    });
    state.sseThreshold = bindings.sseThreshold;
    state.countersEnabled = bindings.countersEnabled;
    state.hzbRootBindGroups = new WeakMap();
    state.hzbTraversalBindGroups = new WeakMap();
    state.hzbLeafBindGroups = new WeakMap();

    if (state.implementation === "wavefront") {
      const queues = state.traversalQueues!;
      const args = state.dispatchArgs!;
      state.rootBindGroup = this.createRootBindGroup(
        state.virtualGeometryEnabled ? this.obtainVirtualInstanceLayout() : this.instanceLayout,
        "R3-D/fused root bindings",
        state.scene,
        state.viewUniform,
        queues[0],
        state.selectedQueue,
        args[0],
        state.pageDemand ?? undefined,
        state.pageDemandMask ?? undefined,
        state.lodAnchors ?? undefined,
        state.previousLodAnchors ?? undefined
      );
      const createTraversalGroup = (
        label: string,
        input: GPUBuffer,
        output: GPUBuffer,
        outputArgs: GPUBuffer
      ): GPUBindGroup =>
        this.device.createBindGroup({
          label,
          layout: state.virtualGeometryEnabled ? this.obtainVirtualTraversalLayout() : this.traversalLayout,
          entries: [
            { binding: 0, resource: { buffer: state.viewUniform } },
            { binding: 1, resource: { buffer: state.scene.scene.instances } },
            { binding: 2, resource: { buffer: state.scene.assets.geometryRecords } },
            { binding: 3, resource: { buffer: state.scene.assets.clusterRecords } },
            { binding: 4, resource: { buffer: state.scene.assets.clusterChildren } },
            { binding: 5, resource: { buffer: input } },
            { binding: 6, resource: { buffer: output } },
            { binding: 7, resource: { buffer: state.selectedQueue } },
            { binding: 8, resource: { buffer: outputArgs } },
            { binding: 9, resource: { buffer: state.scene.counterBuffer } },
            ...(state.scene.virtualGeometry === undefined
              ? []
              : [
                  { binding: 11, resource: { buffer: state.scene.virtualGeometry.metadata } },
                  { binding: 12, resource: { buffer: state.lodAnchors! } },
                  { binding: 13, resource: { buffer: state.pageDemand! } },
                  { binding: 14, resource: { buffer: state.pageDemandMask! } }
                ])
          ]
        });
      state.traversalBindGroups = Object.freeze([
        createTraversalGroup("R3-D/ping → pong", queues[0], queues[1], args[1]),
        createTraversalGroup("R3-D/pong → ping", queues[1], queues[0], args[0])
      ] as const);
      state.expansionBindGroup = state.rasterExpansionEnabled
        ? this.device.createBindGroup({
            label: "R3-C/VisibleCluster → RasterWork bindings",
            layout: this.expansionLayout,
            entries: [
              { binding: 0, resource: { buffer: state.viewUniform } },
              { binding: 1, resource: { buffer: state.scene.assets.clusterRecords } },
              { binding: 2, resource: { buffer: state.selectedQueue } },
              { binding: 3, resource: { buffer: state.rasterQueue! } },
              { binding: 4, resource: { buffer: state.drawIndirect! } },
              { binding: 6, resource: { buffer: state.scene.counterBuffer } },
              { binding: 7, resource: { buffer: state.scene.assets.meshletRecords } }
            ]
          })
        : null;
    } else {
      state.leafBindGroup = this.createLeafBindGroup(
        this.leafLayout,
        "R3-D/fused leaf bindings",
        state.scene,
        state.viewUniform,
        state.selectedQueue,
        state.rasterQueue!,
        state.drawIndirect!
      );
    }
  }

  encode(
    encoder: GPUCommandEncoder,
    prepared: PreparedHierarchyWork,
    view: GeometryHierarchyView,
    features: HierarchicalWorkFeatures = {}
  ): GeneratedHierarchyWork {
    this.assertAlive();
    const state = this.requirePrepared(prepared);
    const instrumentationEnabled = state.countersEnabled || state.diagnosticsEnabled;
    const viewBytes = packHierarchyViewUniform(
      view,
      state.sseThreshold,
      state.scene.scene.highWaterCount,
      state.scene.instanceCount,
      state.roundCount,
      instrumentationEnabled,
      Number(this.device.limits.maxComputeWorkgroupsPerDimension),
      { ...features, pageDemandMaskWordCount: state.pageDemandMaskWordCount }
    );
    writeGpuBuffer(this.device.queue, "HierarchicalWorkGenerator/view", state.viewUniform, 0, viewBytes);

    clearQueueCounters(encoder, state.selectedQueue);
    if (state.rasterQueue !== null) clearQueueCounters(encoder, state.rasterQueue);
    if (state.pageDemand !== null) {
      clearPageDemandCounters(encoder, state.pageDemand);
      if (state.pageDemandMask !== null) {
        encoder.clearBuffer(state.pageDemandMask, 0, state.pageDemandMask.size);
      }
      const frameRevisionLow = features.demandFrameRevisionLow ?? 0;
      assertU32(frameRevisionLow, "R3-D demand frame revision");
      writeGpuBuffer(
        this.device.queue,
        "HierarchicalWorkGenerator/demand-frame",
        state.pageDemand,
        12,
        new Uint32Array([frameRevisionLow])
      );
    }
    if (state.evidence !== null) {
      clearEvidenceCounters(encoder, state.evidence, state.evidenceLayout.totalHeaderCount);
    }
    // instanceCount/firstVertex/firstInstance are immutable initialized lanes;
    // the GPU resets and publishes only exact vertexCount = triangles * 3.
    if (state.drawIndirect !== null) encoder.clearBuffer(state.drawIndirect, 0, 4);
    const rootGrid = computeHierarchicalDispatchGrid(
      state.scene.instanceCount,
      Number(this.device.limits.maxComputeWorkgroupsPerDimension)
    );
    const hzbEnabled = features.previousHzb !== null && features.previousHzb !== undefined;
    const shadowTiles = features.shadowTiles;
    if (shadowTiles !== undefined && (hzbEnabled || state.implementation !== "wavefront")) {
      throw new Error("Shadow tile domains require the geometry wavefront without camera HZB");
    }

    if (state.implementation === "fused-leaf") {
      const leafPass = beginNativeComputePass(encoder, 117, {
        label: "R3-D/Fused leaf work generation"
      });
      leafPass.setPipeline((hzbEnabled ? this.obtainHzbLeafPipeline() : this.leafPipeline).requirePrepared());
      leafPass.setBindGroup(
        3,
        hzbEnabled ? this.obtainHzbLeafBindGroup(state, features.previousHzb!.view) : state.leafBindGroup!
      );
      leafPass.dispatchWorkgroups(rootGrid.x, rootGrid.y, 1);
      leafPass.end();
    } else {
      const queues = state.traversalQueues!;
      const args = state.dispatchArgs!;
      clearQueueCounters(encoder, queues[0]);
      clearQueueCounters(encoder, queues[1]);
      for (const dispatch of args) {
        if (dispatch !== null) encoder.clearBuffer(dispatch, 0, 12);
      }

      const rootPass = beginNativeComputePass(encoder, 118, {
        label: "R3-D/Fused root hierarchy work generation"
      });
      rootPass.setPipeline(
        (shadowTiles !== undefined
          ? this.obtainShadowPipeline(state.virtualGeometryEnabled, false)
          : state.virtualGeometryEnabled
            ? hzbEnabled
              ? this.obtainHzbVirtualRootPipeline()
              : this.obtainVirtualRootPipeline()
            : hzbEnabled
              ? this.obtainHzbRootPipeline()
              : this.rootPipeline
        ).requirePrepared()
      );
      rootPass.setBindGroup(
        0,
        hzbEnabled ? this.obtainHzbRootBindGroup(state, features.previousHzb!.view) : state.rootBindGroup!
      );
      if (shadowTiles !== undefined) {
        rootPass.setBindGroup(2, this.obtainShadowGroup(shadowTiles));
      }
      rootPass.dispatchWorkgroups(rootGrid.x, rootGrid.y, 1);
      rootPass.end();
      this.copyQueueEvidence(state, encoder, queues[0], 1);

      for (let round = 1; round < state.roundCount; round++) {
        const outputIndex = round % 2;
        const inputIndex = (round - 1) % 2;
        const outputQueue = queues[outputIndex]!;
        const outputArgs = args[outputIndex]!;
        if (round >= 2) {
          clearQueueCounters(encoder, outputQueue);
          encoder.clearBuffer(outputArgs, 0, 12);
        }
        const traversalGroups = hzbEnabled
          ? this.obtainHzbTraversalBindGroups(state, features.previousHzb!.view)
          : state.traversalBindGroups!;
        const traversalPass = beginNativeComputePass(encoder, 119, {
          label: `R3-B/Hierarchy round ${round}`
        });
        traversalPass.setPipeline(
          (shadowTiles !== undefined
            ? this.obtainShadowPipeline(state.virtualGeometryEnabled, true)
            : state.virtualGeometryEnabled
              ? hzbEnabled
                ? this.obtainHzbVirtualTraversalPipeline()
                : this.obtainVirtualTraversalPipeline()
              : hzbEnabled
                ? this.obtainHzbTraversalPipeline()
                : this.traversalPipeline
          ).requirePrepared()
        );
        traversalPass.setBindGroup(1, traversalGroups[inputIndex]!);
        if (shadowTiles !== undefined) {
          traversalPass.setBindGroup(2, this.obtainShadowGroup(shadowTiles));
        }
        traversalPass.dispatchWorkgroupsIndirect(args[inputIndex]!, 0);
        traversalPass.end();
        this.copyQueueEvidence(state, encoder, outputQueue, round + 1);
      }

      if (state.rasterExpansionEnabled) {
        const dispatchPreparationPass = beginNativeComputePass(encoder, 120, {
          label: "R3-C/prepare RasterWork dispatch"
        });
        dispatchPreparationPass.setPipeline(this.dispatchPreparationPipeline.requirePrepared());
        dispatchPreparationPass.setBindGroup(2, state.dispatchPreparationBindGroup!);
        dispatchPreparationPass.dispatchWorkgroups(1, 1, 1);
        dispatchPreparationPass.end();
        const expansionPass = beginNativeComputePass(encoder, 121, {
          label: "R3-C/VisibleCluster → RasterWork"
        });
        expansionPass.setPipeline(this.expansionPipeline.requirePrepared());
        expansionPass.setBindGroup(2, state.expansionBindGroup!);
        expansionPass.dispatchWorkgroupsIndirect(args[2]!, 0);
        expansionPass.end();
      }
    }

    if (state.lodAnchors !== null && state.previousLodAnchors !== null) {
      // The history update exists only in the owning encoder: abort cannot
      // advance it. Current anchors also feed the later meshlet handoff.
      encoder.copyBufferToBuffer(state.lodAnchors, 0, state.previousLodAnchors, 0, state.lodAnchors.size);
    }
    this.writeSampledEvidence(state, encoder);
    return prepared.generated;
  }

  addToGraph(graph: FrameGraph, job: HierarchicalWorkGraphJob): GeneratedHierarchyWork {
    const state = this.requirePrepared(job.prepared);
    const builder = graph.add("R3-B Hierarchical Work Generation", job, (data, _resources, context) => {
      const encoder = resolveGpuEncoder(context);
      if (encoder === undefined) {
        throw new Error("R3-B HierarchicalWorkGenerator requires a GPU encoder");
      }
      this.encode(encoder, data.prepared, data.view());
    });
    builder.make_side_effect();
    return Object.freeze({ ...job.prepared.generated, encodedRoundCount: state.roundCount });
  }

  release(prepared: PreparedHierarchyWork): void {
    const state = this.requirePrepared(prepared);
    state.destroyed = true;
    for (const buffer of state.buffers) this.destroyBuffer(buffer);
    PREPARED_STATE.delete(prepared as object);
    this.prepared.delete(prepared);
  }

  evidence(prepared: PreparedHierarchyWork): Readonly<{
    schemaVersion: 2;
    implementation: HierarchicalWorkImplementation;
    rootCapacity: number;
    rootWorkBytes: 0;
    traversalCapacity: number;
    visibleClusterCapacity: number;
    rasterWorkCapacity: number;
    drawIndirectBytes: 0 | 16;
    encodedRoundCount: number;
    encodedTraversalPassCount: number;
    sampledEvidenceBytes: number;
    transientBytes: number;
    privateSubmitCount: 0;
    coneResources: 0;
    hzbResources: 0;
    softwareRasterResources: 0;
  }> {
    const state = this.requirePrepared(prepared);
    return Object.freeze({
      schemaVersion: 2,
      implementation: state.implementation,
      rootCapacity: state.scene.instanceCount,
      rootWorkBytes: 0,
      traversalCapacity: state.traversalCapacity,
      visibleClusterCapacity: state.scene.visibleClusterCapacity,
      rasterWorkCapacity: state.rasterExpansionEnabled ? state.scene.rasterWorkCapacity : 0,
      drawIndirectBytes: state.rasterExpansionEnabled ? (GPU_DRAW_INDIRECT_ARGS_SIZE as 16) : 0,
      encodedRoundCount: state.roundCount,
      encodedTraversalPassCount: state.implementation === "wavefront" ? state.roundCount - 1 : 0,
      sampledEvidenceBytes: state.evidence?.size ?? 0,
      transientBytes: state.buffers.reduce((sum, buffer) => sum + buffer.size, 0),
      privateSubmitCount: 0,
      coneResources: 0,
      hzbResources: 0,
      softwareRasterResources: 0
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    for (const prepared of [...this.prepared]) this.release(prepared);
    this.destroyed = true;
  }

  private createEvidenceBuffer(
    headerCount: number,
    roundCount: number,
    scene: HierarchicalWorkSceneDescriptor,
    traversalCapacity: number,
    rasterExpansionEnabled: boolean,
    buffers: GPUBuffer[]
  ): GPUBuffer {
    const size = checkedByteLength(
      headerCount,
      GPU_WORK_QUEUE_HEADER_SCHEMA.stride,
      0,
      "R3-D sampled evidence"
    );
    const initial = new Uint8Array(size);
    const view = new DataView(initial.buffer);
    const capacityOffset = GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.capacity!;
    view.setUint32(capacityOffset, scene.instanceCount, true);
    for (let round = 0; round < roundCount; round++) {
      view.setUint32(
        (round + 1) * GPU_WORK_QUEUE_HEADER_SCHEMA.stride + capacityOffset,
        traversalCapacity,
        true
      );
    }
    view.setUint32(
      (roundCount + 1) * GPU_WORK_QUEUE_HEADER_SCHEMA.stride + capacityOffset,
      scene.visibleClusterCapacity,
      true
    );
    if (rasterExpansionEnabled) {
      view.setUint32(
        (roundCount + 2) * GPU_WORK_QUEUE_HEADER_SCHEMA.stride + capacityOffset,
        scene.rasterWorkCapacity,
        true
      );
    }
    return this.createInitializedBuffer(
      {
        label: "R3-D/sampled queue evidence",
        size,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      },
      initial,
      buffers
    );
  }

  private createRootBindGroup(
    layout: GPUBindGroupLayout,
    label: string,
    scene: HierarchicalWorkSceneDescriptor,
    viewUniform: GPUBuffer,
    output: GPUBuffer,
    selected: GPUBuffer,
    outputArgs: GPUBuffer,
    pageDemand?: GPUBuffer,
    pageDemandMask?: GPUBuffer,
    lodAnchors?: GPUBuffer,
    previousLodAnchors?: GPUBuffer,
    hzbView?: GPUTextureView
  ): GPUBindGroup {
    return this.device.createBindGroup({
      label,
      layout,
      entries: [
        { binding: 11, resource: { buffer: scene.activeSlots } },
        { binding: 0, resource: { buffer: viewUniform } },
        { binding: 1, resource: { buffer: scene.scene.instances } },
        { binding: 2, resource: { buffer: scene.assets.geometryRecords } },
        { binding: 3, resource: { buffer: scene.assets.clusterRecords } },
        { binding: 4, resource: { buffer: scene.assets.clusterChildren } },
        { binding: 5, resource: { buffer: output } },
        { binding: 6, resource: { buffer: selected } },
        { binding: 7, resource: { buffer: outputArgs } },
        { binding: 8, resource: { buffer: scene.counterBuffer } },
        ...(scene.virtualGeometry === undefined
          ? []
          : [
              { binding: 9, resource: { buffer: scene.virtualGeometry.metadata } },
              { binding: 13, resource: { buffer: lodAnchors! } },
              { binding: 15, resource: { buffer: previousLodAnchors! } },
              { binding: 12, resource: { buffer: pageDemand! } },
              { binding: 14, resource: { buffer: pageDemandMask! } }
            ]),
        ...(hzbView === undefined ? [] : [{ binding: 10, resource: hzbView }])
      ]
    });
  }

  private createLeafBindGroup(
    layout: GPUBindGroupLayout,
    label: string,
    scene: HierarchicalWorkSceneDescriptor,
    viewUniform: GPUBuffer,
    selected: GPUBuffer,
    raster: GPUBuffer,
    drawIndirect: GPUBuffer,
    hzbView?: GPUTextureView
  ): GPUBindGroup {
    return this.device.createBindGroup({
      label,
      layout,
      entries: [
        { binding: 11, resource: { buffer: scene.activeSlots } },
        { binding: 0, resource: { buffer: viewUniform } },
        { binding: 1, resource: { buffer: scene.scene.instances } },
        { binding: 2, resource: { buffer: scene.assets.geometryRecords } },
        { binding: 3, resource: { buffer: scene.assets.clusterRecords } },
        { binding: 4, resource: { buffer: selected } },
        { binding: 5, resource: { buffer: raster } },
        { binding: 6, resource: { buffer: drawIndirect } },
        { binding: 7, resource: { buffer: scene.counterBuffer } },
        { binding: 8, resource: { buffer: scene.assets.meshletRecords } },
        ...(hzbView === undefined ? [] : [{ binding: 10, resource: hzbView }])
      ]
    });
  }

  private copyQueueEvidence(
    state: PreparedState,
    encoder: GPUCommandEncoder,
    queue: GPUBuffer,
    headerIndex: number
  ): void {
    if (state.evidence === null) return;
    encoder.copyBufferToBuffer(
      queue,
      0,
      state.evidence,
      headerIndex * GPU_WORK_QUEUE_HEADER_SCHEMA.stride,
      GPU_WORK_QUEUE_HEADER_SCHEMA.stride
    );
  }

  private writeSampledEvidence(state: PreparedState, encoder: GPUCommandEncoder): void {
    if (state.evidence === null) return;
    const rootOffset = state.evidenceLayout.rootHeaderIndex * GPU_WORK_QUEUE_HEADER_SCHEMA.stride;
    encoder.copyBufferToBuffer(
      state.scene.counterBuffer,
      counterByteOffset("visibleInstances"),
      state.evidence,
      rootOffset + GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.written!,
      4
    );
    encoder.copyBufferToBuffer(
      state.scene.counterBuffer,
      counterByteOffset("candidateInstances"),
      state.evidence,
      rootOffset + GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.attempted!,
      4
    );
    encoder.copyBufferToBuffer(
      state.scene.counterBuffer,
      counterByteOffset("visibleInstances"),
      state.evidence,
      rootOffset + GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.peak!,
      4
    );
    this.copyQueueEvidence(state, encoder, state.selectedQueue, state.evidenceLayout.selectedHeaderIndex);
    if (state.rasterQueue !== null && state.evidenceLayout.rasterHeaderIndex !== null) {
      this.copyQueueEvidence(state, encoder, state.rasterQueue, state.evidenceLayout.rasterHeaderIndex);
    }
  }

  private createQueue(
    label: string,
    capacity: number,
    elementStride: number,
    buffers: GPUBuffer[]
  ): GPUBuffer {
    assertPositiveU32(capacity, `${label} capacity`);
    const size = checkedByteLength(capacity, elementStride, GPU_WORK_QUEUE_HEADER_SCHEMA.stride, label);
    validateStorageBufferSize(this.device, size, label);
    const initial = new Uint8Array(size);
    new DataView(initial.buffer).setUint32(GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.capacity!, capacity, true);
    return this.createInitializedBuffer(
      {
        label,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      },
      initial,
      buffers
    );
  }

  private createPageDemandQueue(label: string, capacity: number, buffers: GPUBuffer[]): GPUBuffer {
    const size = checkedByteLength(
      capacity,
      GEOMETRY_PAGE_DEMAND_RECORD_BYTES,
      GEOMETRY_PAGE_DEMAND_HEADER_BYTES,
      label
    );
    validateStorageBufferSize(this.device, size, label);
    const initial = new Uint8Array(size);
    new DataView(initial.buffer).setUint32(4, capacity, true);
    return this.createInitializedBuffer(
      {
        label,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      },
      initial,
      buffers
    );
  }

  private createPageDemandMask(label: string, wordCount: number, buffers: GPUBuffer[]): GPUBuffer {
    assertPositiveU32(wordCount, `${label} word count`);
    const size =
      GEOMETRY_PAGE_DEMAND_MASK_HEADER_BYTES_V1 + wordCount * GEOMETRY_PAGE_DEMAND_MASK_WORD_BYTES_V1;
    if (!Number.isSafeInteger(size) || size > GEOMETRY_PAGE_DEMAND_MAX_MASK_BYTES_V1) {
      throw new RangeError(`${label} exceeds the bounded mask budget`);
    }
    validateStorageBufferSize(this.device, size, label);
    return this.createInitializedBuffer(
      {
        label,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      },
      new Uint8Array(size),
      buffers
    );
  }

  private createDispatchArgs(label: string, buffers: GPUBuffer[]): GPUBuffer {
    const initial = new Uint32Array([0, 1, 1]);
    return this.createInitializedBuffer(
      {
        label,
        size: GPU_DISPATCH_INDIRECT_ARGS_SIZE,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      },
      new Uint8Array(initial.buffer),
      buffers
    );
  }

  private createInitializedBuffer(
    descriptor: GPUBufferDescriptor,
    initial: Uint8Array,
    buffers: GPUBuffer[]
  ): GPUBuffer {
    const buffer = this.device.createBuffer({
      ...descriptor,
      mappedAtCreation: true
    });
    this.accountBuffer(buffer, descriptor);
    buffers.push(buffer);
    new Uint8Array(buffer.getMappedRange()).set(initial);
    buffer.unmap();
    return buffer;
  }

  private createBuffer(descriptor: GPUBufferDescriptor, buffers: GPUBuffer[]): GPUBuffer {
    if (descriptor.size > Number(this.device.limits.maxBufferSize)) {
      throw new RangeError(`${descriptor.label ?? "R3-B buffer"} exceeds maxBufferSize`);
    }
    const buffer = this.device.createBuffer(descriptor);
    this.accountBuffer(buffer, descriptor);
    buffers.push(buffer);
    return buffer;
  }

  private accountBuffer(buffer: GPUBuffer, descriptor: GPUBufferDescriptor): void {
    if (this.resourceAccounting === undefined) return;
    this.accountingHandles.set(
      buffer,
      this.resourceAccounting.created({
        kind: "buffer",
        category: "resident",
        owner: this.accountingOwner,
        bytes: Number(descriptor.size),
        label: descriptor.label
      })
    );
  }

  private destroyBuffer(buffer: GPUBuffer): void {
    const accounting = this.accountingHandles.get(buffer);
    if (accounting !== undefined) {
      this.accountingHandles.delete(buffer);
      this.resourceAccounting!.destroyed(accounting);
    }
    buffer.destroy();
  }

  private requirePrepared(prepared: PreparedHierarchyWork): PreparedState {
    const state = PREPARED_STATE.get(prepared as object);
    if (state === undefined || state.owner !== this || state.destroyed) {
      throw new Error("R3-B prepared work is stale or belongs to another owner");
    }
    return state;
  }

  private obtainHzbRootPipeline(): PreparedComputePipeline {
    this.hzbRootPipeline ??= new PreparedComputePipeline(this.device, {
      label: "R3-D Hierarchy/fused root + previous HZB",
      layout: this.device.createPipelineLayout({
        label: "R3-D Hierarchy/fused root HZB pipeline layout",
        bindGroupLayouts: [this.obtainHzbInstanceLayout()]
      }),
      compute: {
        module: this.device.createShaderModule({
          label: "R3-D Hierarchical previous-HZB Work Generation",
          code: HIERARCHICAL_HZB_WORK_GENERATION_WGSL
        }),
        entryPoint: "r3_fused_root_cull"
      }
    });
    return this.hzbRootPipeline;
  }

  private obtainHzbRootBindGroup(state: PreparedState, hzbView: GPUTextureView): GPUBindGroup {
    const cached = state.hzbRootBindGroups.get(hzbView);
    if (cached !== undefined) return cached;
    const queues = state.traversalQueues!;
    const args = state.dispatchArgs!;
    const group = this.createRootBindGroup(
      state.virtualGeometryEnabled ? this.obtainHzbVirtualInstanceLayout() : this.obtainHzbInstanceLayout(),
      "R3-D/fused root + previous HZB bindings",
      state.scene,
      state.viewUniform,
      queues[0],
      state.selectedQueue,
      args[0],
      state.pageDemand ?? undefined,
      state.pageDemandMask ?? undefined,
      state.lodAnchors ?? undefined,
      state.previousLodAnchors ?? undefined,
      hzbView
    );
    state.hzbRootBindGroups.set(hzbView, group);
    return group;
  }

  private obtainHzbInstanceLayout(): GPUBindGroupLayout {
    this.hzbInstanceLayout ??= this.device.createBindGroupLayout(HZB_INSTANCE_GROUP);
    return this.hzbInstanceLayout;
  }

  private obtainHzbTraversalPipeline(): PreparedComputePipeline {
    this.hzbTraversalPipeline ??= new PreparedComputePipeline(this.device, {
      label: "R3-D Hierarchy/Cluster Cone + previous HZB traversal",
      layout: this.device.createPipelineLayout({
        label: "R3-D Hierarchy/HZB traversal pipeline layout",
        bindGroupLayouts: [this.emptyLayout, this.obtainHzbTraversalLayout()]
      }),
      compute: {
        module: this.device.createShaderModule({
          label: "R3-D Hierarchical previous-HZB Work Generation",
          code: HIERARCHICAL_HZB_WORK_GENERATION_WGSL
        }),
        entryPoint: "r3_traverse_clusters"
      }
    });
    return this.hzbTraversalPipeline;
  }

  private obtainHzbTraversalBindGroups(
    state: PreparedState,
    hzbView: GPUTextureView
  ): readonly [GPUBindGroup, GPUBindGroup] {
    const cached = state.hzbTraversalBindGroups.get(hzbView);
    if (cached !== undefined) return cached;
    const create = (
      label: string,
      input: GPUBuffer,
      output: GPUBuffer,
      outputArgs: GPUBuffer
    ): GPUBindGroup =>
      this.device.createBindGroup({
        label,
        layout: state.virtualGeometryEnabled
          ? this.obtainHzbVirtualTraversalLayout()
          : this.obtainHzbTraversalLayout(),
        entries: [
          { binding: 0, resource: { buffer: state.viewUniform } },
          { binding: 1, resource: { buffer: state.scene.scene.instances } },
          { binding: 2, resource: { buffer: state.scene.assets.geometryRecords } },
          { binding: 3, resource: { buffer: state.scene.assets.clusterRecords } },
          { binding: 4, resource: { buffer: state.scene.assets.clusterChildren } },
          { binding: 5, resource: { buffer: input } },
          { binding: 6, resource: { buffer: output } },
          { binding: 7, resource: { buffer: state.selectedQueue } },
          { binding: 8, resource: { buffer: outputArgs } },
          { binding: 9, resource: { buffer: state.scene.counterBuffer } },
          { binding: 10, resource: hzbView },
          ...(state.scene.virtualGeometry === undefined
            ? []
            : [
                { binding: 11, resource: { buffer: state.scene.virtualGeometry.metadata } },
                { binding: 12, resource: { buffer: state.lodAnchors! } },
                { binding: 13, resource: { buffer: state.pageDemand! } },
                { binding: 14, resource: { buffer: state.pageDemandMask! } }
              ])
        ]
      });
    const queues = state.traversalQueues!;
    const args = state.dispatchArgs!;
    const groups = Object.freeze([
      create("R3-D/ping → pong + previous HZB", queues[0], queues[1], args[1]),
      create("R3-D/pong → ping + previous HZB", queues[1], queues[0], args[0])
    ] as const);
    state.hzbTraversalBindGroups.set(hzbView, groups);
    return groups;
  }

  private obtainHzbTraversalLayout(): GPUBindGroupLayout {
    this.hzbTraversalLayout ??= this.device.createBindGroupLayout(HZB_TRAVERSAL_GROUP);
    return this.hzbTraversalLayout;
  }

  private obtainHzbLeafPipeline(): PreparedComputePipeline {
    this.hzbLeafPipeline ??= new PreparedComputePipeline(this.device, {
      label: "R3-D Hierarchy/fused leaf + previous HZB",
      layout: this.device.createPipelineLayout({
        label: "R3-D Hierarchy/fused leaf HZB pipeline layout",
        bindGroupLayouts: [this.emptyLayout, this.emptyLayout, this.emptyLayout, this.obtainHzbLeafLayout()]
      }),
      compute: {
        module: this.device.createShaderModule({
          label: "R3-D Hierarchical previous-HZB Work Generation",
          code: HIERARCHICAL_HZB_WORK_GENERATION_WGSL
        }),
        entryPoint: "r3_fused_leaf_work"
      }
    });
    return this.hzbLeafPipeline;
  }

  private obtainHzbLeafBindGroup(state: PreparedState, hzbView: GPUTextureView): GPUBindGroup {
    const cached = state.hzbLeafBindGroups.get(hzbView);
    if (cached !== undefined) return cached;
    const group = this.createLeafBindGroup(
      this.obtainHzbLeafLayout(),
      "R3-D/fused leaf + previous HZB bindings",
      state.scene,
      state.viewUniform,
      state.selectedQueue,
      state.rasterQueue!,
      state.drawIndirect!,
      hzbView
    );
    state.hzbLeafBindGroups.set(hzbView, group);
    return group;
  }

  private obtainHzbLeafLayout(): GPUBindGroupLayout {
    this.hzbLeafLayout ??= this.device.createBindGroupLayout(HZB_LEAF_GROUP);
    return this.hzbLeafLayout;
  }

  private obtainVirtualRootPipeline(): PreparedComputePipeline {
    this.virtualRootPipeline ??= new PreparedComputePipeline(this.device, {
      label: "S1 Geometry Product/fused root",
      layout: this.device.createPipelineLayout({
        label: "S1 Geometry Product/fused root pipeline layout",
        bindGroupLayouts: [this.obtainVirtualInstanceLayout()]
      }),
      compute: {
        module: this.device.createShaderModule({
          label: "S1 Geometry Product hierarchy work generation",
          code: HIERARCHICAL_VIRTUAL_WORK_GENERATION_WGSL
        }),
        entryPoint: "r3_fused_root_cull"
      }
    });
    return this.virtualRootPipeline;
  }

  private obtainHzbVirtualRootPipeline(): PreparedComputePipeline {
    this.hzbVirtualRootPipeline ??= new PreparedComputePipeline(this.device, {
      label: "S1 Geometry Product/fused root + previous HZB",
      layout: this.device.createPipelineLayout({
        label: "S1 Geometry Product/fused root HZB pipeline layout",
        bindGroupLayouts: [this.obtainHzbVirtualInstanceLayout()]
      }),
      compute: {
        module: this.device.createShaderModule({
          label: "S1 Geometry Product previous-HZB hierarchy work generation",
          code: HIERARCHICAL_VIRTUAL_HZB_WORK_GENERATION_WGSL
        }),
        entryPoint: "r3_fused_root_cull"
      }
    });
    return this.hzbVirtualRootPipeline;
  }

  private obtainVirtualTraversalPipeline(): PreparedComputePipeline {
    this.virtualTraversalPipeline ??= new PreparedComputePipeline(this.device, {
      label: "S1 Geometry Product/hierarchy traversal",
      layout: this.device.createPipelineLayout({
        label: "S1 Geometry Product/traversal pipeline layout",
        bindGroupLayouts: [this.emptyLayout, this.obtainVirtualTraversalLayout()]
      }),
      compute: {
        module: this.device.createShaderModule({
          label: "S1 Geometry Product hierarchy work generation",
          code: HIERARCHICAL_VIRTUAL_WORK_GENERATION_WGSL
        }),
        entryPoint: "r3_traverse_clusters"
      }
    });
    return this.virtualTraversalPipeline;
  }

  private obtainHzbVirtualTraversalPipeline(): PreparedComputePipeline {
    this.hzbVirtualTraversalPipeline ??= new PreparedComputePipeline(this.device, {
      label: "S1 Geometry Product/hierarchy traversal + previous HZB",
      layout: this.device.createPipelineLayout({
        label: "S1 Geometry Product/traversal HZB pipeline layout",
        bindGroupLayouts: [this.emptyLayout, this.obtainHzbVirtualTraversalLayout()]
      }),
      compute: {
        module: this.device.createShaderModule({
          label: "S1 Geometry Product previous-HZB hierarchy work generation",
          code: HIERARCHICAL_VIRTUAL_HZB_WORK_GENERATION_WGSL
        }),
        entryPoint: "r3_traverse_clusters"
      }
    });
    return this.hzbVirtualTraversalPipeline;
  }

  private obtainVirtualInstanceLayout(): GPUBindGroupLayout {
    this.virtualInstanceLayout ??= this.device.createBindGroupLayout(VIRTUAL_INSTANCE_GROUP);
    return this.virtualInstanceLayout;
  }

  private obtainHzbVirtualInstanceLayout(): GPUBindGroupLayout {
    this.hzbVirtualInstanceLayout ??= this.device.createBindGroupLayout(HZB_VIRTUAL_INSTANCE_GROUP);
    return this.hzbVirtualInstanceLayout;
  }

  private obtainVirtualTraversalLayout(): GPUBindGroupLayout {
    this.virtualTraversalLayout ??= this.device.createBindGroupLayout(VIRTUAL_TRAVERSAL_GROUP);
    return this.virtualTraversalLayout;
  }

  private obtainHzbVirtualTraversalLayout(): GPUBindGroupLayout {
    this.hzbVirtualTraversalLayout ??= this.device.createBindGroupLayout(HZB_VIRTUAL_TRAVERSAL_GROUP);
    return this.hzbVirtualTraversalLayout;
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error("HierarchicalWorkGenerator is destroyed");
  }

  private obtainShadowLayout(): GPUBindGroupLayout {
    return (this.shadowLayout ??= this.device.createBindGroupLayout({
      label: "Shadow geometry/tile domains group2",
      entries: [{ binding: 15, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }]
    }));
  }

  private obtainShadowGroup(buffer: GPUBuffer): GPUBindGroup {
    let group = this.shadowGroups.get(buffer);
    if (group === undefined) {
      group = this.device.createBindGroup({
        label: "Shadow geometry/hierarchy tile domains",
        layout: this.obtainShadowLayout(),
        entries: [{ binding: 15, resource: { buffer } }]
      });
      this.shadowGroups.set(buffer, group);
    }
    return group;
  }

  private obtainShadowPipeline(product: boolean, traversal: boolean): PreparedComputePipeline {
    const key = `${product}/${traversal}`;
    let pipeline = this.shadowPipelines.get(key);
    if (pipeline === undefined) {
      const layouts = traversal
        ? [this.emptyLayout, product ? this.obtainVirtualTraversalLayout() : this.traversalLayout]
        : [product ? this.obtainVirtualInstanceLayout() : this.instanceLayout, this.emptyLayout];
      pipeline = new PreparedComputePipeline(this.device, {
        label: `Shadow geometry/${traversal ? "traversal" : "root"} tile selection`,
        layout: this.device.createPipelineLayout({
          bindGroupLayouts: [...layouts, this.obtainShadowLayout()]
        }),
        compute: {
          module: this.device.createShaderModule({
            label: "Shadow geometry/shared requested and dirty traversal",
            code: createHierarchicalWorkGenerationWgsl(false, product, true)
          }),
          entryPoint: traversal ? "r3_traverse_clusters" : "r3_fused_root_cull"
        }
      });
      this.shadowPipelines.set(key, pipeline);
    }
    return pipeline;
  }
}

export function packHierarchyViewUniform(
  view: GeometryHierarchyView,
  sseThreshold: number,
  instanceCapacity: number,
  instanceCount: number,
  encodedRoundCount: number,
  countersEnabled = false,
  maxComputeWorkgroupsPerDimension = 65535,
  features: HierarchicalWorkFeatures = {}
): Uint8Array<ArrayBuffer> {
  validateGpuHierarchyView(view);
  if (!Number.isFinite(sseThreshold) || sseThreshold < 0) {
    throw new RangeError("R3-B sseThreshold must be non-negative and finite");
  }
  assertU32(instanceCapacity, "Hierarchy physical instance capacity");
  assertPositiveU32(instanceCount, "R3-B instance count");
  assertPositiveU32(encodedRoundCount, "R3-B encoded round count");
  assertPositiveU32(maxComputeWorkgroupsPerDimension, "R3-B maxComputeWorkgroupsPerDimension");
  if (instanceCount > instanceCapacity) {
    throw new RangeError("Hierarchy active count exceeds physical capacity");
  }
  const bytes = new Uint8Array(HIERARCHICAL_VIEW_UNIFORM_SIZE);
  const data = new DataView(bytes.buffer);
  for (let lane = 0; lane < 3; lane++) {
    data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.cameraPosition + lane * 4, view.cameraPosition[lane]!, true);
  }
  for (let planeIndex = 0; planeIndex < 6; planeIndex++) {
    const plane = view.frustumPlanes[planeIndex]!;
    for (let lane = 0; lane < 4; lane++) {
      data.setFloat32(
        HIERARCHICAL_VIEW_OFFSETS.frustumPlanes + planeIndex * 16 + lane * 4,
        plane[lane]!,
        true
      );
    }
  }
  const projectionScaleY = view.kind === "perspective" ? 1 / Math.tan(view.verticalFovRadians * 0.5) : 0;
  const nearPlane = view.kind === "perspective" ? view.nearPlane : 1;
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.sse, sseThreshold, true);
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.sse + 4, view.viewportHeight, true);
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.sse + 8, projectionScaleY, true);
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.sse + 12, nearPlane, true);
  data.setFloat32(
    HIERARCHICAL_VIEW_OFFSETS.orthographic,
    view.kind === "orthographic" ? view.verticalWorldSize : 1,
    true
  );
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.orthographic + 4, view.kind === "orthographic" ? 1 : 0, true);
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.scene, instanceCapacity, true);
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.scene + 4, instanceCount, true);
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.scene + 8, encodedRoundCount, true);
  const requiredInstanceFlags = features.requiredInstanceFlags ?? 0;
  assertU32(requiredInstanceFlags, "R5 SecondaryRasterWork required instance flags");
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.scene + 12, requiredInstanceFlags, true);
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.limits, maxComputeWorkgroupsPerDimension, true);
  const excludedInstanceFlags = features.excludedInstanceFlags ?? 0;
  assertU32(excludedInstanceFlags, "R5 SecondaryRasterWork excluded instance flags");
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.limits + 4, excludedInstanceFlags, true);
  const pageDemandFlags = features.pageDemandFlags ?? GEOMETRY_PAGE_DEMAND_DEFAULT_FLAGS_V1;
  assertU32(pageDemandFlags, "R3-D Product page demand flags");
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.limits + 8, pageDemandFlags, true);
  const pageDemandMaskWordCount = features.pageDemandMaskWordCount ?? 0;
  assertU32(pageDemandMaskWordCount, "R3-D Product page demand mask word count");
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.limits + 12, pageDemandMaskWordCount, true);
  const previousHzb = features.previousHzb ?? null;
  const worldToClip = previousHzb?.worldToClipMatrix;
  if (previousHzb !== null && (worldToClip === undefined || worldToClip.length < 16)) {
    throw new RangeError("R3-D previous HZB requires its 16-value previous worldToClipMatrix");
  }
  const matrix = worldToClip ?? IDENTITY_MATRIX;
  for (let index = 0; index < 16; index++) {
    const value = Number(matrix[index]);
    if (!Number.isFinite(value)) {
      throw new RangeError(`R3-D worldToClipMatrix[${index}] must be finite`);
    }
    data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.worldToClip + index * 4, value, true);
  }
  let featureFlags = features.coneEnabled === true ? 1 : 0;
  if (previousHzb !== null) {
    assertPositiveU32(previousHzb.width, "R3-D previous HZB width");
    assertPositiveU32(previousHzb.height, "R3-D previous HZB height");
    assertPositiveU32(previousHzb.mipLevelCount, "R3-D previous HZB mip count");
    featureFlags |= 2;
    data.setUint32(HIERARCHICAL_VIEW_OFFSETS.hzb, previousHzb.width, true);
    data.setUint32(HIERARCHICAL_VIEW_OFFSETS.hzb + 4, previousHzb.height, true);
    data.setUint32(HIERARCHICAL_VIEW_OFFSETS.hzb + 8, previousHzb.mipLevelCount, true);
  }
  if (countersEnabled) featureFlags |= 4;
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.hzb + 12, featureFlags, true);
  return bytes;
}

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const);

export function computeHierarchicalDispatchGrid(
  invocationCapacity: number,
  maxComputeWorkgroupsPerDimension: number
): Readonly<{ x: number; y: number }> {
  assertPositiveU32(invocationCapacity, "R3 dispatch invocation capacity");
  assertPositiveU32(maxComputeWorkgroupsPerDimension, "R3 maxComputeWorkgroupsPerDimension");
  const linearWorkgroups = Math.ceil(invocationCapacity / HIERARCHICAL_WORKGROUP_SIZE);
  const x = Math.min(linearWorkgroups, maxComputeWorkgroupsPerDimension);
  const y = Math.ceil(linearWorkgroups / x);
  if (y > maxComputeWorkgroupsPerDimension) {
    throw new RangeError(
      `R3 dispatch requires ${linearWorkgroups} workgroups, adapter 2D limit is ` +
        `${maxComputeWorkgroupsPerDimension}²`
    );
  }
  return Object.freeze({ x, y });
}

/** R3-D one selected Cluster maps to one expansion workgroup. */
export function computeHierarchicalWorkgroupGrid(
  workgroupCapacity: number,
  maxComputeWorkgroupsPerDimension: number
): Readonly<{ x: number; y: number }> {
  assertPositiveU32(workgroupCapacity, "R3 workgroup capacity");
  assertPositiveU32(maxComputeWorkgroupsPerDimension, "R3 maxComputeWorkgroupsPerDimension");
  const x = Math.min(workgroupCapacity, maxComputeWorkgroupsPerDimension);
  const y = Math.ceil(workgroupCapacity / x);
  if (y > maxComputeWorkgroupsPerDimension) {
    throw new RangeError(
      `R3 dispatch requires ${workgroupCapacity} workgroups, adapter 2D limit is ` +
        `${maxComputeWorkgroupsPerDimension}²`
    );
  }
  return Object.freeze({ x, y });
}

export function selectHierarchicalWorkImplementation(
  scene: Pick<HierarchicalWorkSceneDescriptor, "maxHierarchyDepth" | "instanceCount" | "rasterWorkCapacity">,
  config: Pick<HierarchicalWorkConfig, "fusedLeafEnabled"> = {}
): HierarchicalWorkImplementation {
  return config.fusedLeafEnabled !== false &&
    scene.maxHierarchyDepth === 0 &&
    scene.instanceCount <= FUSED_LEAF_INSTANCE_THRESHOLD &&
    scene.rasterWorkCapacity <= FUSED_LEAF_RASTER_WORK_THRESHOLD
    ? "fused-leaf"
    : "wavefront";
}

function validateSceneDescriptor(scene: HierarchicalWorkSceneDescriptor): void {
  if (scene.assets.abiVersion !== GPU_GEOMETRY_ABI_VERSION) {
    throw new Error("R3-B Geometry ABI version mismatch");
  }
  if (scene.scene.abiVersion !== GPU_INSTANCE_ABI_VERSION) {
    throw new Error("R3-B Instance ABI version mismatch");
  }
  if (
    scene.activeSlots.size < scene.instanceCount * 4 ||
    (scene.activeSlots.usage & GPUBufferUsage.STORAGE) === 0
  ) {
    throw new RangeError("Hierarchy requires the complete world active-slot buffer");
  }
  assertPositiveU32(scene.instanceCount, "R3-B instance count");
  assertU32(scene.maxHierarchyDepth, "R3-B max hierarchy depth");
  assertPositiveU32(scene.traversalWorkCapacity, "R3-B proven traversal capacity");
  assertPositiveU32(scene.visibleClusterCapacity, "R3-B VisibleCluster capacity");
  assertPositiveU32(scene.rasterWorkCapacity, "R3-C RasterWork capacity");
  if (scene.counterBuffer.size < 256 || (scene.counterBuffer.usage & GPUBufferUsage.STORAGE) === 0) {
    throw new RangeError("R3-C counter buffer must be a 256 B storage buffer");
  }
  const instanceEnd = scene.instanceCount;
  if (instanceEnd > scene.scene.highWaterCount) {
    throw new RangeError("R3-B Instance range exceeds the resident table");
  }
  if (scene.virtualGeometry === undefined && scene.assets.highWaterCounts.clusterRecords === 0) {
    throw new Error("R3-B requires resident Cluster records");
  }
  if (scene.virtualGeometry !== undefined) {
    const product = scene.virtualGeometry;
    if (
      product.productGeneration === 0 ||
      product.productGeneration === 0xffffffff ||
      product.productTableSlot < 0 ||
      product.productTableSlot >= 0xffffffff
    ) {
      throw new RangeError("S1 Geometry Product bindings have an invalid identity");
    }
    if (!Number.isSafeInteger(product.pageCount) || product.pageCount <= 0) {
      throw new RangeError("S1 Geometry Product bindings require a positive page count");
    }
    if (
      product.metadataByteLength < 64 ||
      product.metadata.size < product.metadataByteLength ||
      (product.metadata.usage & GPUBufferUsage.STORAGE) === 0
    ) {
      throw new RangeError("S1 Geometry Product metadata must be a complete storage buffer");
    }
    if (
      product.banks.length > 4 ||
      product.banks.some((bank) => (bank.usage & GPUBufferUsage.STORAGE) === 0)
    ) {
      throw new RangeError("S1 Geometry Product supports at most four storage-buffer banks");
    }
  }
}

function validateGpuHierarchyView(view: GeometryHierarchyView): void {
  if (view.cameraPosition.length !== 3 || !view.cameraPosition.every(Number.isFinite)) {
    throw new RangeError("R3-B cameraPosition must contain three finite values");
  }
  if (!Number.isFinite(view.viewportHeight) || view.viewportHeight <= 0) {
    throw new RangeError("R3-B viewportHeight must be positive and finite");
  }
  if (view.frustumPlanes.length !== 6) {
    throw new RangeError("R3-B GPU view requires exactly six Frustum planes");
  }
  for (let index = 0; index < 6; index++) {
    const plane = view.frustumPlanes[index]!;
    if (plane.length !== 4 || !plane.every(Number.isFinite)) {
      throw new RangeError(`R3-B frustumPlanes[${index}] is invalid`);
    }
    if (Math.hypot(plane[0], plane[1], plane[2]) === 0 && plane[3] < 0) {
      throw new RangeError(`R3-B frustumPlanes[${index}] disabled plane must have non-negative W`);
    }
  }
  if (view.kind === "perspective") {
    if (
      !Number.isFinite(view.verticalFovRadians) ||
      view.verticalFovRadians <= 0 ||
      view.verticalFovRadians >= Math.PI
    ) {
      throw new RangeError("R3-B verticalFovRadians must be in (0, PI)");
    }
    if (!Number.isFinite(view.nearPlane) || view.nearPlane <= 0) {
      throw new RangeError("R3-B nearPlane must be positive and finite");
    }
  } else if (!Number.isFinite(view.verticalWorldSize) || view.verticalWorldSize <= 0) {
    throw new RangeError("R3-B verticalWorldSize must be positive and finite");
  }
}

function clearQueueCounters(encoder: GPUCommandEncoder, queue: GPUBuffer): void {
  // Preserve immutable capacity at byte 20; reset producer evidence around it.
  encoder.clearBuffer(queue, 0, GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.capacity!);
  encoder.clearBuffer(queue, GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.rejected_cone!, 8);
}

function clearPageDemandCounters(encoder: GPUCommandEncoder, queue: GPUBuffer): void {
  // Preserve capacity at byte 4; reset attempted and overflow for this frame.
  encoder.clearBuffer(queue, 0, 4);
  encoder.clearBuffer(queue, 8, 4);
}

function clearEvidenceCounters(encoder: GPUCommandEncoder, evidence: GPUBuffer, headerCount: number): void {
  for (let index = 0; index < headerCount; index++) {
    const base = index * GPU_WORK_QUEUE_HEADER_SCHEMA.stride;
    encoder.clearBuffer(evidence, base, GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.capacity!);
    encoder.clearBuffer(evidence, base + GPU_WORK_QUEUE_HEADER_SCHEMA.offsets.rejected_cone!, 8);
  }
}

function validateDispatchCapacity(device: GPUDevice, capacity: number, label: string): void {
  try {
    computeHierarchicalDispatchGrid(capacity, Number(device.limits.maxComputeWorkgroupsPerDimension));
  } catch (cause) {
    throw new RangeError(`${label} exceeds the adapter 2D dispatch limit`, {
      cause
    });
  }
}

function validateWorkgroupCapacity(device: GPUDevice, capacity: number, label: string): void {
  try {
    computeHierarchicalWorkgroupGrid(capacity, Number(device.limits.maxComputeWorkgroupsPerDimension));
  } catch (cause) {
    throw new RangeError(`${label} exceeds the adapter 2D dispatch limit`, {
      cause
    });
  }
}

function validateStorageBufferSize(device: GPUDevice, size: number, label: string): void {
  const limit = Math.min(
    Number(device.limits.maxBufferSize),
    Number(device.limits.maxStorageBufferBindingSize)
  );
  if (size > limit) {
    throw new RangeError(`${label} requires ${size} bytes, adapter limit is ${limit}`);
  }
}

function checkedByteLength(count: number, stride: number, header: number, label: string): number {
  assertU32(count, `${label} count`);
  const size = header + count * stride;
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new RangeError(`${label} byte length is invalid`);
  }
  return size;
}

function checkedAddU32(left: number, right: number, label: string): number {
  assertU32(left, label);
  assertU32(right, label);
  const result = left + right;
  assertU32(result, label);
  return result;
}

function assertPositiveU32(value: number, label: string): void {
  assertU32(value, label);
  if (value === 0) throw new RangeError(`${label} must be positive`);
}

function assertU32(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} ${value} is outside u32`);
  }
}
