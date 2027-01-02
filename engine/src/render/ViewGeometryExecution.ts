import { SSSR_LOBE_FRAGMENT_BINDING } from "../shaders/reflections/refl_surface_lobes.js";
import {
  nativePacketDepthIdPipelineDescriptor,
  nativePacketMrtPipelineDescriptor,
  nativePacketPipelineDescriptor,
  nativePacketVtFeedbackPipelineDescriptor,
  nativeWindVelocityPipelineDescriptor,
  prepareNativePacketPipelines
} from "../gpu/NativePacketPipelines.js";
import {
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SKY_SENTINEL
} from "../gpu/FinalPixelAbi.js";
import { GpuBindGroupCache } from "../gpu/GpuBindGroupResourceCache.js";
import {
  NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
  NATIVE_SURFACE_WEATHER_UNIFORM_BINDING
} from "../shaders/native/native_surface_weather.js";
import { NATIVE_CANOPY_VOLUME_BINDING } from "../shaders/foliage/foliage_optics.js";
import {
  NATIVE_MRT_CLOSURE_CTRL_BINDING,
  NATIVE_MRT_CLOSURE_POOL_BINDING,
  SPARSE_CLOSURE_CTRL_META_WORDS,
  SPARSE_CLOSURE_POOL_META_BYTES,
  TILE_CLOSURE_PRE_ALLOC_WGSL
} from "../gpu/SparseTileClosurePoolAbi.js";
import { captureAmortizationOff } from "../devtools/CaptureOverrides.js";
import { nativeExecutionDispatch } from "./surface/NativeExecutionBins.js";
import type { DeferredGbufSet } from "./surface/NativeSurface.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GpuSceneBindings } from "../gpu/GpuScene.js";
import type { GpuNativeMaterialPublication } from "../gpu/GpuNativeMaterialPublication.js";
import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import type { ResourceHandle } from "../gpu/ResourceAccounting.js";
import { GPU_FRAME_INSTANCE_STRIDE, worldHotInstanceGeneration } from "../gpu/GpuFrameInstanceAbi.js";
import { activeGeometryBankCount } from "../gpu/GeometryProductBytePool.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_OFFSETS,
  GPU_INSTANCE_RECORD_STRIDE
} from "../gpu/GpuInstanceAbi.js";
import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import { noteProductionPipelineExecuted } from "../gpu/RuntimePipelineAudit.js";
import { GeometryDemandSnapshot, prepareGeometryDemandSnapshot } from "../gpu/GeometryDemandSnapshot.js";
import type { GeometryTraversalAsset } from "../assets/geometry-product/GeometryControlIndex.js";
import {
  geometryTraversalBatchNeedsLevel2,
  geometryTraversalClusterUpperBound,
  geometryTraversalNodeUpperBound
} from "./GeometryTraversalPlan.js";
import { GeometryTraversalPlanPages } from "./GeometryTraversalPlanPages.js";
import { packHierarchyViewUniform, HIERARCHICAL_VIEW_OFFSETS } from "./GeometryViewUniform.js";
import {
  viewGeometryCapacity,
  VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET,
  VIEW_GEOMETRY_BIN_HEADER_WORDS,
  VIEW_GEOMETRY_CONTROL_BYTES,
  VIEW_GEOMETRY_BIN_WORDS,
  VIEW_CLUSTER_REF_BYTES,
  DEFAULT_VIEW_GEOMETRY_MAX_BYTES,
  HW_MRT_INDEX_TRI_DEFAULT_CAPACITY,
  SW_SURVIVING_TRI_BYTES,
  SW_SURVIVING_TRI_DEFAULT_CAPACITY,
  VIEW_GEOMETRY_DISPATCH_BYTES,
  VIEW_GEOMETRY_DISPATCH_OFFSETS,
  VIEW_GEOMETRY_NODE_CAPACITY,
  VIEW_GEOMETRY_REF_QUEUE_CAPACITY,
  VIEW_GEOMETRY_SW_MERGE_DRAW_BYTE_OFFSET,
  type ViewGeometryCapacity
} from "../gpu/ViewGeometryAbi.js";
import {
  viewGeometrySelectionPrepareWgsl,
  viewGeometrySelectionWgsl
} from "../shaders/view_geometry_selection.js";
import { viewGeometryHwCullWgsl, viewGeometryRouteWgsl } from "../shaders/view_geometry_route.js";
import {
  swRasterClearWgsl,
  swRasterMergeWgsl,
  swRasterSpecAWgsl,
  swRasterSpecBWgsl
} from "../shaders/view_geometry_sw_raster.js";
import {
  detectWebGpuGeometryCapabilities,
  geometryCapabilityKey,
  type WebGpuGeometryCapabilities
} from "../shaders/subgroup_primitives.js";
import { VIEW_GEOMETRY_INSTANCE_REVS_WGSL } from "../shaders/view_geometry_instances.js";
import {
  VIEW_CULL_SETTINGS_BYTES,
  VIEW_CULL_SETTINGS_WORDS,
  viewGeometryCullGroupsWgsl,
  VIEW_GEOMETRY_CULL_PREPARE_WGSL,
  viewGeometryCullInstancesWgsl
} from "../shaders/view_geometry_cull.js";
import {
  nativePacketMrtShader,
  nativePacketUniversalVtFeedbackShader,
  nativePacketVisibilityShader,
  nativeWindVelocityShader
} from "../shaders/native/native_packet_visibility.js";
import { GEOMETRY_PAGE_DEMAND_MAX_RECORD_CAPACITY_V1 } from "../gpu/GeometryPageDemandAbiV1.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../devtools/NativeScopes.js";
import type { OctahedralImpostorPass } from "./foliage/OctahedralImpostorPass.js";
import { SHADOW_TILE_DOMAIN_BYTES } from "../shaders/shadow_tile_domain.js";
import type { GpuInstanceGroupBindings } from "../gpu/GpuInstanceGroups.js";

interface PipelinePack {
  readonly capabilities: WebGpuGeometryCapabilities;
  readonly cullGroupsLayout: GPUBindGroupLayout;
  readonly cullPrepareLayout: GPUBindGroupLayout;
  readonly cullInstancesLayout: GPUBindGroupLayout;
  readonly instanceLayout: GPUBindGroupLayout;
  readonly selectionPrepLayout: GPUBindGroupLayout;
  readonly emptyGroup1Layout: GPUBindGroupLayout;
  readonly traverseLayout: GPUBindGroupLayout;
  readonly selectGroupsLayout: GPUBindGroupLayout;
  readonly hzbLayout: GPUBindGroupLayout;
  readonly dispatchLayout: GPUBindGroupLayout;
  readonly routePrepLayout: GPUBindGroupLayout;
  readonly routeLayout: GPUBindGroupLayout;
  readonly hwCullLayout: GPUBindGroupLayout;
  readonly swClearLayout: GPUBindGroupLayout;
  readonly swRasterLayout: GPUBindGroupLayout;
  readonly swPrepareVis32Layout?: GPUBindGroupLayout;
  readonly swVis32Layout?: GPUBindGroupLayout;
  readonly closurePreAllocLayout: GPUBindGroupLayout;
  readonly swMergeLayout: GPUBindGroupLayout;
  readonly swMergeDescriptor: {
    readonly layout: { readonly bindGroupLayouts: readonly { readonly entries: readonly GPUBindGroupLayoutEntry[] }[] };
    readonly vertex: { readonly module: { readonly code: string }; readonly entryPoint: "sw_merge_vs" };
    readonly fragment: {
      readonly module: { readonly code: string };
      readonly entryPoint: "sw_merge_fs";
      readonly targets: readonly { readonly format: GPUTextureFormat }[];
    };
    readonly primitive: { readonly topology: GPUPrimitiveTopology; readonly cullMode: GPUCullMode };
    readonly depthStencil: {
      readonly format: GPUTextureFormat;
      readonly depthWriteEnabled: boolean;
      readonly depthCompare: GPUCompareFunction;
    };
  };
  readonly cullGroups: PreparedComputePipeline;
  readonly prepareCullInstances: PreparedComputePipeline;
  readonly cullInstances: PreparedComputePipeline;
  readonly cullInstancesShadow: PreparedComputePipeline;
  readonly instanceRevs: PreparedComputePipeline;
  readonly prepareLevel1Empty: PreparedComputePipeline;
  readonly prepareLevel1: PreparedComputePipeline;
  readonly traverseLevel1: PreparedComputePipeline;
  readonly prepareLevel2: PreparedComputePipeline;
  readonly traverseLevel2: PreparedComputePipeline;
  readonly prepareDeepFallback: PreparedComputePipeline;
  readonly traverseDeepFallback: PreparedComputePipeline;
  readonly ensureDeepFallback: () => Promise<void>;
  readonly prepareSelectGroups: PreparedComputePipeline;
  readonly selectGroups: PreparedComputePipeline;
  readonly prepareRoute: PreparedComputePipeline;
  readonly routeAndBin: PreparedComputePipeline;
  readonly prefixAndFinalize: PreparedComputePipeline;
  readonly scatterHw: PreparedComputePipeline;
  readonly hwCull: PreparedComputePipeline;
  readonly swClear: PreparedComputePipeline;
  readonly swRaster: PreparedComputePipeline;
  readonly swPrepareVis32?: PreparedComputePipeline;
  readonly swVis32?: PreparedComputePipeline;
  readonly swOverflow32?: PreparedComputePipeline;
  readonly closurePreAlloc: PreparedComputePipeline;
  readonly ready: Promise<void>;
}
const packs = new WeakMap<GPUDevice, Map<string, PipelinePack>>();
const bankProfile = (device: GPUDevice, explicit?: number) => explicit ?? activeGeometryBankCount(device);
/** Plan inputs per traversal plan page; see GeometryTraversalPlanPages. */
const TRAVERSAL_PLAN_PAGE_INSTANCES = 1024;

/** Bind group layout entries of every Wave 4 view geometry compute/merge layout for a bank profile. */
export function viewGeometryLayoutEntries(banks: number, specA = false) {
  const read = (binding: number, visibility = 4): GPUBindGroupLayoutEntry => ({
    binding,
    visibility,
    buffer: { type: "read-only-storage" }
  });
  const write = (binding: number, visibility = 4): GPUBindGroupLayoutEntry => ({
    binding,
    visibility,
    buffer: { type: "storage" }
  });
  const uniform = (binding: number, minBindingSize: number, visibility = 4): GPUBindGroupLayoutEntry => ({
    binding,
    visibility,
    buffer: { type: "uniform", minBindingSize }
  });
  const cullGroups = [
    uniform(0, 256),
    uniform(1, VIEW_CULL_SETTINGS_BYTES),
    read(2),
    uniform(3, SHADOW_TILE_DOMAIN_BYTES),
    write(4)
  ];
  const cullPrepare = [uniform(0, VIEW_CULL_SETTINGS_BYTES), read(1), read(2), read(3), write(4)];
  const cullInstances = [
    uniform(0, 256),
    uniform(1, VIEW_CULL_SETTINGS_BYTES),
    read(2),
    read(3),
    uniform(4, SHADOW_TILE_DOMAIN_BYTES),
    read(5),
    read(6),
    write(7),
    write(8),
    write(9)
  ];
  const instance = [uniform(0, 16), read(1), read(2), read(3), write(4)];
  // 3 storage buffers in Group 0 + 1 in dispatchLayout = 4 storage buffers total.
  const selectionPrep = [uniform(0, 256), uniform(1, 144), write(5), write(6), read(9)];
  // 6 storage buffers in Group 0 + 2 in hzbLayout = 8 storage buffers total (WebGPU Core <= 8).
  const traverse = [
    uniform(0, 256),
    uniform(1, 144),
    read(2),
    read(4),
    write(5),
    write(6),
    read(8),
    read(9)
  ];
  // 6 storage buffers in Group 0 + 2 in hzbLayout = 8 storage buffers total (WebGPU Core <= 8).
  const selectGroups = [
    uniform(0, 256),
    uniform(1, 144),
    read(2),
    read(3),
    read(4),
    write(5),
    write(6),
    read(8)
  ];
  const hzb: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: 4, texture: { sampleType: "unfilterable-float" } },
    write(1),
    write(2),
    uniform(3, SHADOW_TILE_DOMAIN_BYTES)
  ];
  const dispatch = [write(0)];
  // 2 storage buffers in Group 0 + 1 in dispatchLayout = 3 storage buffers total.
  const routePrep = [uniform(0, 128), write(1), write(8)];
  // 8 storage buffers in Group 0 (WebGPU Core <= 8).
  const route = [
    uniform(0, 128),
    write(1),
    read(2),
    read(3),
    read(4),
    write(5),
    write(6),
    write(7),
    write(8)
  ];
  // 6 + banks <= 10 storage buffers per stage (cull_hw_mrt_triangles).
  const hwCull: GPUBindGroupLayoutEntry[] = [
    uniform(0, 128),
    read(1),
    write(2),
    read(3),
    read(4),
    read(5),
    write(6)
  ];
  for (let i = 0; i < banks; i++) {
    hwCull.push(read(7 + i));
  }
  const swClear = specA ? [uniform(0, 96), write(1), write(2), write(3)] : [uniform(0, 96), write(1), write(2)];
  const swRaster: GPUBindGroupLayoutEntry[] = [
    uniform(0, 96),
    read(1),
    read(2),
    read(3),
    read(4),
    { binding: 5, visibility: 4, texture: { sampleType: "depth" } },
    write(6),
    write(7)
  ];
  const firstBank = 8;
  for (let i = 0; i < banks; i++) {
    swRaster.push(read(firstBank + i));
  }
  const swPrepareVis32 = [uniform(0, 96), read(2), write(7)];
  const swVis32 = [uniform(0, 96), write(6), write(7)];
  const swMerge: GPUBindGroupLayoutEntry[] = specA
    ? [uniform(0, 96, 3), read(1, 2), read(2, 2), read(3, 2)]
    : [uniform(0, 96, 3), read(1, 2), read(2, 2)];
  const closurePreAlloc: GPUBindGroupLayoutEntry[] = [
    uniform(0, 16),
    { binding: 1, visibility: 4, texture: { sampleType: "uint", viewDimension: "2d" } },
    read(2),
    read(3),
    write(4),
    write(5)
  ];
  return {
    cullGroups,
    cullPrepare,
    cullInstances,
    instance,
    selectionPrep,
    traverse,
    selectGroups,
    hzb,
    dispatch,
    routePrep,
    route,
    hwCull,
    swClear,
    swRaster,
    swPrepareVis32,
    swVis32,
    swMerge,
    closurePreAlloc
  };
}

/** Bind group layout sets used by the Wave 4 view geometry compute pipelines. */
export function viewGeometryPipelineLayoutSets(banks: number, specA = false) {
  const e = viewGeometryLayoutEntries(banks, specA);
  return [
    [e.cullGroups],
    [e.cullPrepare],
    [e.cullInstances],
    [e.instance],
    [e.selectionPrep, [], e.dispatch],
    [e.traverse, e.hzb],
    [e.selectGroups, e.hzb],
    [e.routePrep, e.dispatch],
    [e.route],
    [e.hwCull],
    [e.swClear],
    [e.swRaster],
    ...(specA ? [] : [[e.swPrepareVis32, e.dispatch], [e.swVis32]])
  ];
}

const isStorage = (entry: GPUBindGroupLayoutEntry) =>
  entry.buffer?.type === "storage" || entry.buffer?.type === "read-only-storage";

/** Largest per-stage storage buffer count over all Wave 4 view geometry pipeline layouts (<= 10). */
export function viewGeometryStorageBuffersPerStage(banks: number, specA = false) {
  return Math.max(
    ...viewGeometryPipelineLayoutSets(banks, specA).map((set) =>
      set.reduce((sum, entries) => sum + entries.filter(isStorage).length, 0)
    )
  );
}

function pipelinePack(
  graphics: GraphicsContext,
  explicitBanks?: number,
  capabilityOverrides?: Partial<WebGpuGeometryCapabilities>
): PipelinePack {
  const device = graphics.device;
  const banks = bankProfile(device, explicitBanks);
  const capabilities = detectWebGpuGeometryCapabilities(device, capabilityOverrides);
  const specA = capabilities.atomicVec2uMinMax;
  let profiles = packs.get(device);
  if (!profiles) packs.set(device, (profiles = new Map()));
  const key = `${banks}/${geometryCapabilityKey(capabilities)}`;
  const cached = profiles.get(key);
  if (cached) return cached;
  if (
    device.limits.maxStorageBuffersPerShaderStage < viewGeometryStorageBuffersPerStage(banks, specA) ||
    device.limits.maxBindGroups < 4 ||
    device.limits.maxComputeInvocationsPerWorkgroup < 128 ||
    device.limits.maxComputeWorkgroupStorageSize < 12288
  ) {
    throw new RangeError("View geometry execution exceeds the negotiated device capability profile");
  }
  const entries = viewGeometryLayoutEntries(banks, specA);
  const cullGroupsLayout = device.createBindGroupLayout({ entries: entries.cullGroups });
  const cullPrepareLayout = device.createBindGroupLayout({ entries: entries.cullPrepare });
  const cullInstancesLayout = device.createBindGroupLayout({ entries: entries.cullInstances });
  const instanceLayout = device.createBindGroupLayout({ entries: entries.instance });
  const selectionPrepLayout = device.createBindGroupLayout({ entries: entries.selectionPrep });
  const emptyGroup1Layout = device.createBindGroupLayout({ entries: [] });
  const traverseLayout = device.createBindGroupLayout({ entries: entries.traverse });
  const selectGroupsLayout = device.createBindGroupLayout({ entries: entries.selectGroups });
  const hzbLayout = device.createBindGroupLayout({ entries: entries.hzb });
  const dispatchLayout = device.createBindGroupLayout({ entries: entries.dispatch });
  const routePrepLayout = device.createBindGroupLayout({ entries: entries.routePrep });
  const routeLayout = device.createBindGroupLayout({ entries: entries.route });
  const hwCullLayout = device.createBindGroupLayout({ entries: entries.hwCull });
  const swClearLayout = device.createBindGroupLayout({ entries: entries.swClear });
  const swRasterLayout = device.createBindGroupLayout({ entries: entries.swRaster });
  const swPrepareVis32Layout = specA
    ? undefined
    : device.createBindGroupLayout({ entries: entries.swPrepareVis32 });
  const swVis32Layout = specA ? undefined : device.createBindGroupLayout({ entries: entries.swVis32 });
  const closurePreAllocLayout = device.createBindGroupLayout({ entries: entries.closurePreAlloc });
  const swMergeLayout = graphics.pipeline_layouts
    ? graphics.pipeline_layouts.obtainBindGroupLayout({ entries: entries.swMerge })
    : device.createBindGroupLayout({ entries: entries.swMerge });

  const cullGroupsModule = device.createShaderModule({
    code: viewGeometryCullGroupsWgsl(capabilities),
    label: "Geometry/spatial group pre-cull"
  });
  const cullPrepareModule = device.createShaderModule({
    code: VIEW_GEOMETRY_CULL_PREPARE_WGSL,
    label: "Geometry/pre-cull indirect dispatch"
  });
  const cullInstancesModule = device.createShaderModule({
    code: viewGeometryCullInstancesWgsl(capabilities, false),
    label: "Geometry/instance pre-cull"
  });
  const cullInstancesShadowModule = device.createShaderModule({
    code: viewGeometryCullInstancesWgsl(capabilities, true),
    label: "Geometry/shadow instance pre-cull"
  });
  const instanceModule = device.createShaderModule({
    code: VIEW_GEOMETRY_INSTANCE_REVS_WGSL,
    label: "Geometry/delta instance revisions"
  });
  const selectionPrepareModule = device.createShaderModule({
    code: viewGeometrySelectionPrepareWgsl(true),
    label: "Geometry/2-level traversal dispatch prepare"
  });
  const selectionModule = device.createShaderModule({
    code: viewGeometrySelectionWgsl(banks, capabilities, {
      includeDeepFallback: false,
      includePrepareEntries: false
    }),
    label: "Geometry/2-level LDS BVH8 traversal"
  });
  let deepFallbackModule: GPUShaderModule | undefined;
  const getDeepFallbackModule = () => {
    if (!deepFallbackModule) {
      deepFallbackModule = device.createShaderModule({
        code: viewGeometrySelectionWgsl(banks, capabilities, {
          includeDeepFallback: true,
          includePrepareEntries: false
        }),
        label: "Geometry/deep BVH8 fallback (>12 levels)"
      });
    }
    return deepFallbackModule;
  };
  const routeModule = device.createShaderModule({
    code: viewGeometryRouteWgsl(capabilities),
    label: "Geometry/SW+HW cluster routing"
  });
  const hwCullModule = device.createShaderModule({
    code: viewGeometryHwCullWgsl(banks, capabilities),
    label: "Geometry/HW MRT triangle micro-cull"
  });
  const swClearModule = device.createShaderModule({
    code: swRasterClearWgsl(specA),
    label: "Geometry/SW target dirty-tile clear"
  });
  const swRasterModule = device.createShaderModule({
    code: specA ? swRasterSpecAWgsl(banks) : swRasterSpecBWgsl(banks, capabilities),
    label: specA ? "Geometry/SW micro-tri raster Spec A (64-bit)" : "Geometry/SW micro-tri raster Spec B (32-bit 2-pass)"
  });
  const closurePreAllocModule = device.createShaderModule({
    code: TILE_CLOSURE_PRE_ALLOC_WGSL,
    label: "Geometry/2B TileClosurePreAlloc"
  });
  const swMergeCode = swRasterMergeWgsl(specA, capabilities.fragmentDepth);
  const swMergeDescriptor = {
    layout: { bindGroupLayouts: [{ entries: entries.swMerge }] },
    vertex: { module: { code: swMergeCode }, entryPoint: "sw_merge_vs" as const },
    fragment: {
      module: { code: swMergeCode },
      entryPoint: "sw_merge_fs" as const,
      targets: [
        { format: "rg32uint" as GPUTextureFormat },
        { format: NATIVE_TEMPORAL_IDENTITY_FORMAT as GPUTextureFormat }
      ]
    },
    primitive: { topology: "triangle-list" as GPUPrimitiveTopology, cullMode: "none" as GPUCullMode },
    depthStencil: {
      format: "depth32float" as GPUTextureFormat,
      depthWriteEnabled: true,
      depthCompare: "greater" as GPUCompareFunction
    }
  };

  const compute = (
    label: string,
    module: GPUShaderModule,
    entryPoint: string,
    layouts: GPUBindGroupLayout[]
  ) =>
    new PreparedComputePipeline(device, {
      label,
      layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module, entryPoint }
    });

  const cullGroups = compute("Geometry/cull_groups", cullGroupsModule, "cull_groups", [cullGroupsLayout]);
  const prepareCullInstances = compute(
    "Geometry/prepare_cull_instances_dispatch",
    cullPrepareModule,
    "prepare_cull_instances_dispatch",
    [cullPrepareLayout]
  );
  const cullInstances = compute(
    "Geometry/cull_instances",
    cullInstancesModule,
    "cull_instances",
    [cullInstancesLayout]
  );
  const cullInstancesShadow = compute(
    "Geometry/cull_instances_shadow",
    cullInstancesShadowModule,
    "cull_instances",
    [cullInstancesLayout]
  );
  const instanceRevs = compute("Geometry/delta instance revisions", instanceModule, "main", [instanceLayout]);

  const prepareLevel1Empty = compute(
    "Geometry/prepare_level1_empty",
    selectionPrepareModule,
    "prepare_level1_empty",
    [selectionPrepLayout, emptyGroup1Layout, dispatchLayout]
  );
  const prepareLevel1 = compute(
    "Geometry/prepare_level1_traversal",
    selectionPrepareModule,
    "prepare_level1_traversal",
    [selectionPrepLayout, emptyGroup1Layout, dispatchLayout]
  );
  const traverseLevel1 = compute("Geometry/traverse_level1_bvh", selectionModule, "traverse_level1_bvh", [
    traverseLayout,
    hzbLayout
  ]);
  const prepareLevel2 = compute(
    "Geometry/prepare_level2_traversal",
    selectionPrepareModule,
    "prepare_level2_traversal",
    [selectionPrepLayout, emptyGroup1Layout, dispatchLayout]
  );
  const traverseLevel2 = compute("Geometry/traverse_level2_bvh", selectionModule, "traverse_level2_bvh", [
    traverseLayout,
    hzbLayout
  ]);
  const prepareDeepFallback = compute(
    "Geometry/prepare_deep_bvh_fallback",
    selectionPrepareModule,
    "prepare_deep_bvh_fallback",
    [selectionPrepLayout, emptyGroup1Layout, dispatchLayout]
  );
  let traverseDeepFallbackPipeline: PreparedComputePipeline | undefined;
  const getTraverseDeepFallback = () => {
    if (!traverseDeepFallbackPipeline) {
      traverseDeepFallbackPipeline = compute(
        "Geometry/traverse_deep_bvh_fallback",
        getDeepFallbackModule(),
        "traverse_deep_bvh_fallback",
        [traverseLayout, hzbLayout]
      );
    }
    return traverseDeepFallbackPipeline;
  };
  let deepFallbackReady: Promise<void> | undefined;
  const ensureDeepFallback = () => {
    if (!deepFallbackReady) {
      deepFallbackReady = Promise.all([
        prepareDeepFallback.prepare(),
        getTraverseDeepFallback().prepare()
      ]).then(() => undefined);
    }
    return deepFallbackReady;
  };
  const prepareSelectGroups = compute(
    "Geometry/prepare_select_groups",
    selectionPrepareModule,
    "prepare_select_groups",
    [selectionPrepLayout, emptyGroup1Layout, dispatchLayout]
  );
  const selectGroups = compute("Geometry/select_groups", selectionModule, "select_groups", [
    selectGroupsLayout,
    hzbLayout
  ]);

  const prepareRoute = compute("Geometry/prepare_route_dispatch", routeModule, "prepare_route_dispatch", [
    routePrepLayout,
    dispatchLayout
  ]);
  const routeAndBin = compute("Geometry/route_and_bin_clusters", routeModule, "route_and_bin_clusters", [routeLayout]);
  const prefixAndFinalize = compute(
    "Geometry/prefix_and_finalize_queues",
    routeModule,
    "prefix_and_finalize_queues",
    [routePrepLayout, dispatchLayout]
  );
  const scatterHw = compute("Geometry/scatter_hw_clusters", routeModule, "scatter_hw_clusters", [routeLayout]);
  const hwCull = compute("Geometry/cull_hw_mrt_triangles", hwCullModule, "cull_hw_mrt_triangles", [hwCullLayout]);

  const swClear = compute("Geometry/clear_sw_target", swClearModule, "clear_sw_target", [swClearLayout]);
  const swRaster = compute(
    specA ? "Geometry/sw_raster_64" : "Geometry/sw_raster_depth_32",
    swRasterModule,
    specA ? "sw_raster_64" : "sw_raster_depth_32",
    [swRasterLayout]
  );
  const swPrepareVis32 = specA
    ? undefined
    : compute("Geometry/prepare_sw_vis_32", swRasterModule, "prepare_sw_vis_32", [
        swPrepareVis32Layout!,
        dispatchLayout
      ]);
  const swVis32 = specA
    ? undefined
    : compute("Geometry/sw_raster_vis_32", swRasterModule, "sw_raster_vis_32", [swVis32Layout!]);
  const swOverflow32 = specA
    ? undefined
    : compute("Geometry/sw_raster_vis_overflow_32", swRasterModule, "sw_raster_vis_overflow_32", [swRasterLayout]);
  const closurePreAlloc = compute(
    "Geometry/2B TileClosurePreAlloc",
    closurePreAllocModule,
    "pre_alloc_extended_tiles",
    [closurePreAllocLayout]
  );

  const ready = Promise.all([
    cullGroups.prepare(),
    prepareCullInstances.prepare(),
    cullInstances.prepare(),
    cullInstancesShadow.prepare(),
    instanceRevs.prepare(),
    prepareLevel1Empty.prepare(),
    prepareLevel1.prepare(),
    traverseLevel1.prepare(),
    prepareLevel2.prepare(),
    traverseLevel2.prepare(),
    prepareSelectGroups.prepare(),
    selectGroups.prepare(),
    prepareRoute.prepare(),
    routeAndBin.prepare(),
    prefixAndFinalize.prepare(),
    scatterHw.prepare(),
    hwCull.prepare(),
    swClear.prepare(),
    swRaster.prepare(),
    ...(swPrepareVis32 ? [swPrepareVis32.prepare()] : []),
    ...(swVis32 ? [swVis32.prepare()] : []),
    ...(swOverflow32 ? [swOverflow32.prepare()] : []),
    closurePreAlloc.prepare(),
    ...(graphics.render_pipelines ? [graphics.render_pipelines.prepare(swMergeDescriptor)] : []),
    prepareGeometryDemandSnapshot(device)
  ]).then(() => undefined);

  const result: PipelinePack = {
    capabilities,
    cullGroupsLayout,
    cullPrepareLayout,
    cullInstancesLayout,
    instanceLayout,
    selectionPrepLayout,
    emptyGroup1Layout,
    traverseLayout,
    selectGroupsLayout,
    hzbLayout,
    dispatchLayout,
    routePrepLayout,
    routeLayout,
    hwCullLayout,
    swClearLayout,
    swRasterLayout,
    swPrepareVis32Layout,
    swVis32Layout,
    closurePreAllocLayout,
    swMergeLayout,
    swMergeDescriptor,
    cullGroups,
    prepareCullInstances,
    cullInstances,
    cullInstancesShadow,
    instanceRevs,
    prepareLevel1Empty,
    prepareLevel1,
    traverseLevel1,
    prepareLevel2,
    traverseLevel2,
    prepareDeepFallback,
    get traverseDeepFallback() {
      return getTraverseDeepFallback();
    },
    ensureDeepFallback,
    prepareSelectGroups,
    selectGroups,
    prepareRoute,
    routeAndBin,
    prefixAndFinalize,
    scatterHw,
    hwCull,
    swClear,
    swRaster,
    swPrepareVis32,
    swVis32,
    swOverflow32,
    closurePreAlloc,
    ready
  };
  profiles.set(key, result);
  return result;
}

interface Route {
  readonly pipeline: GPURenderPipeline;
  readonly groups: readonly GPUBindGroup[];
  readonly bin: number;
}
interface MrtRoute {
  readonly pipeline: GPURenderPipeline;
  readonly bin: number;
  readonly group0Layout: GPUBindGroupLayout;
  readonly group0BaseEntries: readonly GPUBindGroupEntry[];
  readonly group3: GPUBindGroup;
  readonly group1Layout: GPUBindGroupLayout;
  readonly group1StaticEntries: readonly GPUBindGroupEntry[];
  readonly group1Static?: GPUBindGroup;
  readonly needsPhysicalSun: boolean;
  readonly needsSurfaceWeather: boolean;
  readonly needsFoliageOptics: boolean;
  readonly needsClosurePool: boolean;
  readonly group2: GPUBindGroup;
}
interface WindVelocityRoute {
  readonly pipeline: GPURenderPipeline;
  readonly group0: GPUBindGroup;
  readonly bin: number;
  readonly indexed: boolean;
}
export interface ViewGeometryScheme2BFrame {
  readonly enable: boolean;
  readonly mipBias?: number;
  readonly frameIndex: number;
  readonly lightingMode?: number;
  readonly temporalActive?: boolean;
}
export interface ViewGeometryVtFeedbackTarget {
  readonly idsView: GPUTextureView;
  readonly depthView: GPUTextureView;
  readonly clearFirst: boolean;
}
export interface ViewGeometryScheme2BOptions {
  readonly mrt: DeferredGbufSet;
  readonly clearRt2: boolean;
  readonly onRt2Cleared?: () => void;
  readonly onClosureCleared?: () => void;
  readonly initializeReflectionLobes: (encoder: GPUCommandEncoder) => void;
  readonly vtFeedbackTarget?: ViewGeometryVtFeedbackTarget;
  readonly surfaceWeatherUniform?: GPUBuffer;
  readonly precipitationOcclusionPacked?: GPUBuffer;
  readonly canopyVolumeBuffer?: GPUBuffer | null;
  readonly physicalSunBuffer?: GPUBuffer | null;
  readonly neutralSurfaceWeatherUniform: GPUBuffer;
  readonly neutralSurfaceWeatherOcclusion: GPUBuffer;
  readonly neutralCanopyVolume: GPUBuffer;
}

function haltonRadicalInverse(index: number, base: number): number {
  let result = 0;
  let invBase = 1 / base;
  let i = index;
  while (i > 0) {
    result += (i % base) * invBase;
    i = Math.floor(i / base);
    invBase /= base;
  }
  return result;
}
interface Batch {
  readonly first: number;
  readonly count: number;
  readonly upperBound: number;
  readonly maxDepth: number;
  readonly needsLevel2: boolean;
  readonly rejectionWords: number;
  readonly rejectionCapacity: number;
  readonly countWord: number;
  readonly prepFirstGroup: GPUBindGroup;
  readonly prepRecoveryGroup: GPUBindGroup;
  readonly traverseFirstGroup: GPUBindGroup;
  readonly traverseRecoveryGroup: GPUBindGroup;
  readonly selectFirstGroup: GPUBindGroup;
  readonly selectRecoveryGroup: GPUBindGroup;
}

export interface ViewGeometryFrame {
  readonly shadowTiles?: GPUBuffer;
  /** Same-command producer word0: actual outstanding heavy shadow geometry work. */
  readonly workGate?: GPUBuffer;
  /** Actual current-frame immutable source+coverage qualification, never camera equality alone. */
  readonly staticHzbEligible?: boolean;
  readonly geometryCoverageRevision?: number;
  readonly hierarchyView: GeometryHierarchyView;
  readonly viewportWidth: number;
  /** Actual raster target height in pixels (defaults to `hierarchyView.viewportHeight` when renderScale === 1). */
  readonly viewportHeight?: number;
  /** Optional LOD-evaluation viewport width matching `hierarchyView.viewportHeight` when LOD SSE is anchored to output resolution. */
  readonly lodViewportWidth?: number;
  readonly worldToClipMatrix?: ArrayLike<number>;
  readonly sse: number;
  /** Conservative radial periphery SSE boost packed into `camera_position.w` (0 disables; forced 0 in shadow/ortho views). */
  readonly peripherySseBoost?: number;
  readonly generation: number;
  readonly feedbackFrame: number;
  readonly coverageTemporal?: boolean;
  readonly coverageFrameIndex?: number;
  readonly previousHzb: Readonly<{
    view: GPUTextureView;
    width: number;
    height: number;
    mipLevelCount: number;
    worldToClipMatrix: ArrayLike<number>;
  }> | null;
  readonly requiredFlags?: number;
  readonly excludedFlags?: number;
  readonly demandFlags?: number;
  readonly coneEnabled?: boolean;
  /** Conservative world-space wind displacement pad (meters) for WindAnimated culling. */
  readonly windMaxDisplacement?: number;
  /** Projected height threshold (px) below which HasImpostor trees route to impostor track (0 disables). */
  readonly minInstancePixels?: number;
  readonly impostorSwitchPixels?: number;
  /** Stateful hysteresis fraction [0, 0.45] preventing VG <-> Impostor oscillation. */
  readonly impostorHysteresis?: number;
  /** Lazy pass owner encoding Scope 330 indirect args + hysteresis bitmap stamp when impostors are active. */
  readonly impostorPass?: OctahedralImpostorPass;
  /** Optional ping-pong temporal revision table stamped by `view_geometry_instances` on the main opaque view. */
  readonly temporalRevs?: Readonly<{
    buffer: GPUBuffer;
    currBase: number;
    capacity: number;
  }>;
  /** Optional Scheme 2B hybrid HW Large-Tri MRT + Micro-Tri VisBuffer routing settings. */
  readonly scheme2b?: ViewGeometryScheme2BFrame;
  /** True when dynamic per-frame motion (wind, ground cover, impostors) is active. */
  readonly hasDynamicVelocity?: boolean;
  /** Monotonic GPU scene content revision for static-camera HZB recovery settling. */
  readonly sceneContentRevision?: number;
  /** Monotonic geometry streaming content revision for static-camera HZB recovery settling. */
  readonly streamingContentRevision?: number;
}

export interface ViewGeometryImpostorBindings {
  readonly visibleSlots: GPUBuffer;
  readonly drawArgs: GPUBuffer;
  readonly sourceInstances: GPUBuffer;
}

/** Single View execution owner. Packet resources live only through ordered draw
 * consumers; final pixels reference device-resident descriptors independently.
 * No submit or same-frame visibility readback. World topology and material
 * changes recreate this owner only at a submitted retirement boundary. */
// Lazy optional shadow pre-cull gate; default/native opaque views allocate no
// extra buffer or PSO. The same existing 32B dispatch owner has a second word.
const workGatePipelines=new WeakMap<GPUDevice,{layout:GPUBindGroupLayout,pipeline:PreparedComputePipeline}>();
const WORK_GATE_WGSL=/* wgsl */ `
struct GateSettings {counts:vec4u,flags:vec4u,wind:vec4f,}
@group(0) @binding(0) var<uniform> settings:GateSettings;
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){
  let groups=select(0u,(settings.counts.x+63u)/64u,work[0]!=0u);
  let x=min(groups,max(settings.counts.z,1u));
  args[4]=x;
  args[5]=select(0u,(groups+max(x,1u)-1u)/max(x,1u),groups!=0u);
  args[6]=select(0u,1u,groups!=0u);
  args[7]=0u;
}
`;
function workGatePipeline(device:GPUDevice){
  let entry=workGatePipelines.get(device);
  if(!entry){
    const layout=device.createBindGroupLayout({entries:[
      {binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:"uniform",minBindingSize:VIEW_CULL_SETTINGS_BYTES}},
      {binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage"}},
      {binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}}
    ]});
    const pipeline=new PreparedComputePipeline(device,{label:"Geometry/actual-work gate",layout:device.createPipelineLayout({bindGroupLayouts:[layout]}),
      compute:{module:device.createShaderModule({label:"Geometry/actual-work gate",code:WORK_GATE_WGSL}),entryPoint:"main"}});
    entry={layout,pipeline};workGatePipelines.set(device,entry);
  }
  return entry;
}

export class ViewGeometryExecution {
  static prepareWorkGate(graphics:GraphicsContext):Promise<void>{return workGatePipeline(graphics.device).pipeline.prepare();}
  static preparePipelines(
    graphics: GraphicsContext,
    banks?: number,
    options?: Readonly<{ includeDeepFallback?: boolean }>
  ): Promise<void> {
    const pack = pipelinePack(graphics, banks);
    if (options?.includeDeepFallback) {
      return Promise.all([pack.ready, pack.ensureDeepFallback()]).then(() => undefined);
    }
    return pack.ready;
  }
  static prepareRasterPipelines(
    graphics: GraphicsContext,
    publication: GpuNativeMaterialPublication,
    banks?: number
  ): Promise<void> {
    return prepareNativePacketPipelines(graphics, publication, banks);
  }

  readonly capacity: ViewGeometryCapacity;
  readonly plan: GeometryTraversalPlanPages;
  readonly #planInputs: Array<{
    instance: number;
    geometry: number;
    ordinal: number;
    asset: GeometryTraversalAsset;
    roleExcluded?: boolean;
  }>;
  // Instance role membership is recomputed incrementally from InstanceDelta
  // (only visibility/structural changes touch roleExcluded; transform-only deltas skip O(N) scan).
  #rolesRevision = -1;
  #rolesContentRevision = -1;
  #rolesResourceEpoch = -1;
  #rolesRequiredFlags = -1;
  #rolesExcludedFlags = -1;
  readonly #slotToPlanInput = new Map<number, number>();
  readonly #nodeCapacity: number;
  readonly #needsSecondLevel2: boolean;
  readonly #needsDeepBvhFallback: boolean;
  readonly #directRefs: boolean;
  readonly #instanceGeneration: number;
  #worldBounds: GPUBuffer;
  /** Current shared derived instance bounds, reused by actual optical demand. */
  get worldBounds():GPUBuffer{return this.#worldBounds;}
  readonly #boundsRevisions = new Map<GeometryTraversalAsset["bounds"], number>();
  #frontierWord = 0;
  #slotBatchWord = 0;
  #slotBatchCount = 0;
  #frontierBits = new Uint32Array(0);
  readonly refs: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly resident: GPUBuffer;
  readonly hwClusters: GPUBuffer;
  readonly swClusters: GPUBuffer;
  readonly binControl: GPUBuffer;
  readonly transparent: ViewGeometryExecution | null;
  readonly #hwBinTags: GPUBuffer;
  readonly #dispatchArguments: GPUBuffer;
  readonly #dispatchGroup: GPUBindGroup;
  readonly demand: GeometryDemandSnapshot;
  readonly feedback: GPUBuffer;
  #ownedDemandRuntimes?: Set<import("../gpu/GeometryPageStreamingRuntime.js").GeometryPageStreamingRuntimeV1>;
  /** GPU indirect dispatch arguments for micro-tri auto-skip (see VIEW_GEOMETRY_DISPATCH_OFFSETS). */
  get microDispatchArgs(): GPUBuffer {
    return this.#dispatchArguments;
  }
  get hasScheme2BMrtRoutes(): boolean {
    return this.#fastMrtRoutes.length > 0;
  }
  get allowSwThisFrame(): boolean {
    return this.#allowSwThisFrame;
  }
  get mrtClassCount(): number {
    return this.#fastMrtRoutes.length;
  }
  get fastMrtRouteCount(): number {
    return this.#fastMrtRoutes.length;
  }
  get skipRecoveryThisFrame(): boolean {
    return this.#skipRecoveryThisFrame;
  }
  get extMrtRouteCount(): number {
    return 0;
  }
  get hasVtFeedbackRoutes(): boolean {
    return this.#vtFeedbackRoutes.length > 0;
  }
  get visBinCount(): number {
    return this.#visBinCount;
  }
  get currentGeneration(): number {
    return this.#currentGeneration;
  }
  get instanceGeneration(): number {
    return this.#instanceGeneration;
  }
  get visibleBitmap(): GPUBuffer {
    return this.#visibleBitmap;
  }
  get capabilities(): WebGpuGeometryCapabilities {
    return this.#pack.capabilities;
  }
  get allocatedBytes(): number {
    return this.#destroyed
      ? 0
      : this.#buffers.reduce((sum, buffer) => sum + buffer.size, 0) +
          (this.#swTargetAllocation?.owners.values().next().value === this
            ? this.#swTargetAllocation.buffer.size + (this.#swTargetAllocation.dirtyBuffer?.size ?? 0)
            : 0) +
          4 +
          (this.transparent?.allocatedBytes ?? 0);
  }
  #swTargetAllocation?: {
    buffer: GPUBuffer;
    dirtyBuffer?: GPUBuffer;
    tilesX: number;
    tilesY: number;
    owners: Set<ViewGeometryExecution>;
    release: () => void;
  };
  #swTarget?: GPUBuffer;
  #swDirtyTiles?: GPUBuffer;
  #swTargetPaddedPixels = 0;
  #swTargetClearGroups = 0;
  #allowSwThisFrame = false;
  #swNeedsResizeClear = false;
  #swSurviving?: GPUBuffer;
  #swSurvivingCapacity = 0;
  #swClearGroup?: GPUBindGroup;
  #swMergeGroup?: GPUBindGroup;
  #swPrepareVis32Group?: GPUBindGroup;
  #swVis32Group?: GPUBindGroup;
  #swRasterGroups = new WeakMap<GPUTextureView, GPUBindGroup>();
  readonly #buffers: GPUBuffer[] = [];
  readonly #handles: ResourceHandle[] = [];
  readonly #releaseBudgets: Array<() => void> = [];
  readonly #pooledBuffers = new Set<GPUBuffer>();
  readonly #poolDomain: string;
  readonly #pack: PipelinePack;
  readonly #view: GPUBuffer;
  readonly #rasterView: GPUBuffer;
  readonly #vtFeedbackView: GPUBuffer;
  readonly #cullSettings: GPUBuffer;
  readonly #cullDispatch: GPUBuffer;
  #workGateBindGroups?:WeakMap<GPUBuffer,GPUBindGroup>;
  readonly #emptyBitmap: GPUBuffer;
  readonly #dummyInstanceRevs: GPUBuffer;
  #revDeltaSlots?: GPUBuffer;
  #revDeltaSlotsCapacity = 0;
  #revDeltaUpload = new Uint32Array(0);
  #revDeltaBindGroup?: GPUBindGroup;
  #revFullBindGroup?: GPUBindGroup;
  #boundRevFullActiveSlots?: GPUBuffer;
  #boundRevFullBuffer?: GPUBuffer;
  #boundRevDeltaSlots?: GPUBuffer;
  #boundRevDeltaBuffer?: GPUBuffer;
  #boundRevInstances?: GPUBuffer;
  #boundRevMaterials?: GPUBuffer;
  #revHalfSyncedMaterials: [GPUBuffer | undefined, GPUBuffer | undefined] = [undefined, undefined];
  #revHalfSyncedRevision: [number, number] = [-1, -1];
  #revHalfSyncedBuffer: [GPUBuffer | undefined, GPUBuffer | undefined] = [undefined, undefined];
  #revHalfSyncedEpoch: [number, number] = [-1, -1];
  #visibleGroups!: GPUBuffer;
  #visibleGroupsCapacity = 0;
  #visibleSlots!: GPUBuffer;
  #visibleSlotsCapacity = 0;
  #impostorSlots!: GPUBuffer;
  #impostorSlotsCapacity = 0;
  #visibleBitmap!: GPUBuffer;
  #visibleBitmapWords = 0;
  #impostorDrawArgs?: GPUBuffer;
  #impostorBitmaps?: [GPUBuffer, GPUBuffer];
  #impostorBitmapWords = 0;
  #impostorReadIndex = 0;
  #impostorActiveThisFrame = false;
  #cullGroupBindGroup?: GPUBindGroup;
  #cullPrepareBindGroup?: GPUBindGroup;
  #cullInstanceBindGroup?: GPUBindGroup;
  #boundGroupsBuffer?: GPUBuffer;
  #boundMembersBuffer?: GPUBuffer;
  #boundWorldBoundsBuffer?: GPUBuffer;
  #boundCullShadowTiles?: GPUBuffer;
  #boundImpostorPrevBitmap?: GPUBuffer;
  #settings!: GPUBuffer;
  #settingsBytes!: Uint8Array<ArrayBuffer>;
  #settingsView!: DataView;
  readonly #prevUnjitteredVp = new Float64Array(16);
  #hasPrevUnjitteredVp = false;
  #prevStaticSceneKey = "";
  #staticHzbSettledFrames = 0;
  #skipRecoveryThisFrame = false;
  readonly #instanceSettings: GPUBuffer;
  readonly #routeSettings: GPUBuffer;
  readonly #routeSettingsRecovery: GPUBuffer;
  readonly #swSettings: GPUBuffer;
  readonly #hwIndices?: GPUBuffer;
  readonly #hwIndexTriCapacity: number;
  readonly #hwCullGroup?: GPUBindGroup;
  readonly #hwCullRecoveryGroup?: GPUBindGroup;
  #seeds!: GPUBuffer;
  #slotBatchWords = new Uint32Array(0);
  #rejectBaseWord = 0;
  readonly #emptyGroup1: GPUBindGroup;
  readonly #demandActive: GPUBuffer;
  readonly #demandMask: GPUBuffer;
  readonly #routePrepGroup: GPUBindGroup;
  readonly #routePrepRecoveryGroup: GPUBindGroup;
  readonly #routeGroup: GPUBindGroup;
  readonly #routeRecoveryGroup: GPUBindGroup;
  readonly #visBinCount: number;
  readonly #routes: readonly Route[];
  readonly #rasterBundles: readonly GPURenderBundle[] | null;
  readonly #depthIdRoutes: readonly Route[];
  readonly #depthIdBundles: readonly GPURenderBundle[] | null;
  readonly #fastMrtRoutes: readonly MrtRoute[];
  readonly #hasExtendedSparseMrtRoutes: boolean;
  readonly #hasConstExtMrtRoutes: boolean;
  readonly #rasterDirectory: GPUBuffer;
  readonly #closurePreAllocSettings: GPUBuffer;
  readonly #closurePreAllocWords = new Uint32Array(4);
  #closurePreAllocTilesX = 0;
  #closurePreAllocTilesY = 0;
  #fastMrtBundleCache?: {
    readonly visibility: GPUTextureView;
    readonly sun: GPUBuffer | null | undefined;
    readonly weather: GPUBuffer;
    readonly occlusion: GPUBuffer;
    readonly canopy: GPUBuffer;
    readonly closurePool: GPUBuffer;
    readonly closureCtrl: GPUBuffer;
    readonly reflectionLobesView: GPUTextureView;
    readonly bundles: readonly GPURenderBundle[];
  };
  readonly #vtFeedbackRoutes: readonly Route[];
  readonly #vtFeedbackBundles: readonly GPURenderBundle[] | null;
  readonly #mrtBindGroups = new GpuBindGroupCache();
  readonly #windVelocityRoutes: readonly WindVelocityRoute[];
  readonly #windVelocityGroup1Layout?: GPUBindGroupLayout;
  readonly #windVelocityGroups = new WeakMap<GPUBuffer, GPUBindGroup>();
  readonly #controlWords = new Uint32Array(VIEW_GEOMETRY_CONTROL_BYTES / 4);
  readonly #shadowFlag = new Float32Array(1);
  readonly #cullWords = new Uint32Array(VIEW_CULL_SETTINGS_WORDS);
  readonly #cullFloats = new Float32Array(this.#cullWords.buffer);
  readonly #instanceWords = new Uint32Array(4);
  readonly #routeHeadWords = new Uint32Array(8);
  readonly #routeScheme2bWords = new Uint32Array(4);
  readonly #swParamWords = new Uint32Array(8);
  readonly #rasterViewportWord = new Uint32Array(1);
  readonly #rasterPayloadWords = new Uint32Array(4);
  readonly #rasterPayloadFloats = new Float32Array(this.#rasterPayloadWords.buffer);
  readonly #mrtParamWords = new Uint32Array(4);
  readonly #mrtParamFloats = new Float32Array(this.#mrtParamWords.buffer);
  readonly #vtFeedbackParamWords = new Uint32Array(8);
  readonly #vtFeedbackParamFloats = new Float32Array(this.#vtFeedbackParamWords.buffer);
  readonly #immediateRouteWords = new Uint32Array(4);
  #batches: readonly Batch[] = [];
  readonly #hzbGroups = new WeakMap<GPUTextureView, WeakMap<GPUBuffer, GPUBindGroup>>();
  readonly #emptyShadowTiles: GPUBuffer;
  readonly #emptyHzb: GPUTexture;
  readonly #emptyHzbView: GPUTextureView;
  #destroyed = false;
  #frame?: ViewGeometryFrame;
  #currentGeneration = 0;
  #selectedEncoder?: GPUCommandEncoder;
  #selectedGeneration = 0;
  /** Whether the cached transparent selection also encoded route + bin (forward draw packets). */
  #selectedRouted = false;
  #packetEncoder?: GPUCommandEncoder;
  #packetGeneration = 0;
  #feedbackEncoder?: GPUCommandEncoder;
  #feedbackGeneration = 0;
  #lastCompletion: Promise<void> = Promise.resolve();

  constructor(
    readonly graphics: GraphicsContext,
    readonly runtime: GpuRenderWorldRuntime,
    readonly scene: GpuSceneBindings,
    readonly camera: GPUBuffer,
    maxPacketBytes = DEFAULT_VIEW_GEOMETRY_MAX_BYTES,
    readonly raster = true,
    previous?: ViewGeometryExecution,
    readonly role: "opaque" | "transparent" = "opaque",
    sharedInstances?: GPUBuffer,
    _mainForPatch?: ViewGeometryExecution,
    capabilityOverrides?: Partial<WebGpuGeometryCapabilities>,
    readonly globalWindOwner=graphics.globalWind
  ) {
    const device = graphics.device,
      product = runtime.virtualGeometry;
    if (!product || !runtime.nativeMaterials)
      throw new Error("View geometry requires admitted G5 and native material owners");
    this.#pack = pipelinePack(graphics, product.banks.length, capabilityOverrides);
    this.#pack.cullGroups.requirePrepared();
    this.#pack.prepareCullInstances.requirePrepared();
    this.#pack.cullInstances.requirePrepared();
    this.#pack.cullInstancesShadow.requirePrepared();
    this.#pack.instanceRevs.requirePrepared();
    this.#pack.prepareLevel1Empty.requirePrepared();
    this.#pack.prepareLevel1.requirePrepared();
    this.#pack.traverseLevel1.requirePrepared();
    this.#pack.prepareLevel2.requirePrepared();
    this.#pack.traverseLevel2.requirePrepared();
    this.#pack.prepareSelectGroups.requirePrepared();
    this.#pack.selectGroups.requirePrepared();
    this.#pack.prepareRoute.requirePrepared();
    this.#pack.routeAndBin.requirePrepared();
    this.#pack.prefixAndFinalize.requirePrepared();
    this.#pack.scatterHw.requirePrepared();
    this.#pack.hwCull.requirePrepared();
    this.#pack.swClear.requirePrepared();
    this.#pack.swRaster.requirePrepared();
    this.#pack.swPrepareVis32?.requirePrepared();
    this.#pack.swVis32?.requirePrepared();
    this.#pack.swOverflow32?.requirePrepared();
    this.#pack.closurePreAlloc.requirePrepared();
    const publication = runtime.nativeMaterials.publication;
    this.#visBinCount =
      (role === "transparent"
        ? publication.transparentRoutes.length
        : publication.rasterClasses.length) * 2;
    const mrtBins = raster && role === "opaque" ? publication.mrtClasses.length * 2 : 0;
    const bins = Math.max(1, this.#visBinCount + mrtBins);
    const members = graphics.gpu_scene.geometryTraversalMembers(runtime.instanceHandle);
    const initialRecords = graphics.gpu_scene.geometryTraversalRecords(runtime.instanceHandle);
    const initialRequiredFlags = (role === "transparent" ? GPU_INSTANCE_FLAGS.Transparent : 0) >>> 0;
    const initialExcludedFlags = (role === "transparent" ? 0 : GPU_INSTANCE_FLAGS.Transparent) >>> 0;
    const maxBindingNodes = Math.max(
      131072,
      Math.floor((Number(device.limits.maxStorageBufferBindingSize) - 4 * 1024 * 1024) / 48)
    );
    const effectiveMaxNodeCapacity = Math.min(
      VIEW_GEOMETRY_NODE_CAPACITY,
      1 << Math.floor(Math.log2(maxBindingNodes))
    );
    this.#planInputs = [];
    const traversalAssets = new Map<number, GeometryTraversalAsset>();
    let potentialRefs = 0;
    let potentialNodes = 0;
    for (const member of members) {
      let asset = traversalAssets.get(member.geometry);
      if (!asset) {
        asset = product.traversalAsset(member.geometry);
        if (asset) {
          traversalAssets.set(member.geometry, asset);
        }
      }
      if (!asset) {
        throw new Error("Admitted instance is missing G5 traversal metadata");
      }
      const flags = initialRecords.getUint32(
        member.ordinal * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags,
        true
      );
      const roleMismatch =
        (flags & initialRequiredFlags) !== initialRequiredFlags ||
        (flags & initialExcludedFlags) !== 0;
      const roleExcluded = (flags & GPU_INSTANCE_FLAGS.Active) === 0 || roleMismatch;
      const inputIndex = this.#planInputs.length;
      this.#planInputs.push({
        ...member,
        asset,
        roleExcluded
      });
      this.#slotToPlanInput.set(member.instance, inputIndex);
      if (!roleMismatch) {
        if (potentialRefs < VIEW_GEOMETRY_REF_QUEUE_CAPACITY) {
          potentialRefs += geometryTraversalClusterUpperBound(asset);
        }
        if (potentialNodes < effectiveMaxNodeCapacity) {
          potentialNodes += geometryTraversalNodeUpperBound(asset);
        }
      }
    }
    const boundedCapacity = (needed: number, maximum: number) => {
      let value = 128;
      while (value < needed && value < maximum) {
        value *= 2;
      }
      return value;
    };
    this.#nodeCapacity = boundedCapacity(potentialNodes, effectiveMaxNodeCapacity);
    this.#needsSecondLevel2 = runtime.hierarchyMaxDepth > 4;
    this.#needsDeepBvhFallback = runtime.hierarchyMaxDepth > 12;
    if (this.#needsDeepBvhFallback) {
      this.#pack.prepareDeepFallback.requirePrepared();
      this.#pack.traverseDeepFallback.requirePrepared();
    }
    this.capacity = viewGeometryCapacity(
      boundedCapacity(potentialRefs, VIEW_GEOMETRY_REF_QUEUE_CAPACITY),
      bins
    );
    this.#directRefs = potentialRefs <= this.capacity.refs && potentialNodes <= this.#nodeCapacity;
    this.plan = new GeometryTraversalPlanPages(
      this.#planInputs,
      this.capacity.refs,
      this.#nodeCapacity,
      TRAVERSAL_PLAN_PAGE_INSTANCES
    );
    try {
      this.#poolDomain = !raster
        ? "serial-nonraster"
        : role === "opaque"
          ? graphics.shared_traversal.mainDomainForCamera(camera)
          : `main-transparent:${graphics.shared_traversal.mainDomainForCamera(camera)}`;
      const sharedPool = graphics.shared_traversal;
      const poolBuffer = (
        slot: string,
        label: string,
        bytes: number,
        usage: GPUBufferUsageFlags = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      ): GPUBuffer => {
        const buf = sharedPool.acquirePooledBuffer(this.#poolDomain, slot, bytes, usage, label);
        this.#pooledBuffers.add(buf);
        return buf;
      };
      this.resident = product.residentClusters;
      const derived = graphics.gpu_scene.syncDerivedInstances(runtime.instanceHandle);
      this.#worldBounds = derived.worldBounds;
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const buffer = (label: string, bytes: number, usage = storage) => this.allocate(label, bytes, usage);
      // All non-raster views (4x UnifiedShadowSystem + PrecipitationOcclusionPass) execute strictly serially
      // and physically reuse ONE SharedTraversalWorkspace `refs` buffer instead of 5 independent 16-32 MiB copies.
      this.refs = !raster
        ? poolBuffer(
            "refs",
            "View compact cluster references and completion",
            VIEW_GEOMETRY_CONTROL_BYTES + this.capacity.refs * VIEW_CLUSTER_REF_BYTES,
            storage | GPUBufferUsage.INDIRECT
          )
        : buffer(
            "View compact cluster references and completion",
            VIEW_GEOMETRY_CONTROL_BYTES + this.capacity.refs * VIEW_CLUSTER_REF_BYTES,
            storage | GPUBufferUsage.INDIRECT
          );
      this.instances = sharedInstances ?? derived.hotInstances;
      this.#instanceGeneration = worldHotInstanceGeneration(this.instances) || derived.instanceGeneration;
      this.hwClusters = raster
        ? poolBuffer("hwClusters", "View compacted HW cluster refs", this.capacity.hwClustersBytes)
        : poolBuffer("hwClusters-stub", "View compacted HW cluster refs", 16);
      this.swClusters =
        raster && role === "opaque"
          ? poolBuffer("swClusters", "View compacted SW micro-tri cluster refs", this.capacity.swClustersBytes)
          : poolBuffer("swClusters-stub", "View compacted SW micro-tri cluster refs", 16);
      this.#hwBinTags = raster
        ? poolBuffer("hwBinTags", "View HW cluster bin tags", this.capacity.binTagsBytes)
        : poolBuffer("hwBinTags-stub", "View HW cluster bin tags", 16);
      this.binControl = !raster
        ? poolBuffer(
            "binControl",
            "View SW+HW bin control and drawIndirect args",
            this.capacity.controlBytes,
            storage | GPUBufferUsage.INDIRECT
          )
        : buffer(
            "View SW+HW bin control and drawIndirect args",
            this.capacity.controlBytes,
            storage | GPUBufferUsage.INDIRECT
          );
      // Reuse viewport-sized SW target allocation across immutable world publications (0 spike).
      const reusableSw =
        raster &&
        role === "opaque" &&
        previous &&
        previous.graphics === graphics &&
        previous.camera === camera &&
        previous.raster === raster &&
        previous.role === "opaque" &&
        !previous.#destroyed
          ? previous.#swTargetAllocation
          : undefined;
      if (reusableSw) {
        reusableSw.owners.add(this);
        this.#swTargetAllocation = reusableSw;
        this.#swTarget = reusableSw.buffer;
        this.#swDirtyTiles = reusableSw.dirtyBuffer;
        const tileCount = reusableSw.tilesX * reusableSw.tilesY;
        this.#swTargetPaddedPixels = tileCount * 64;
        this.#swTargetClearGroups = Math.max(1, Math.ceil(tileCount / 128));
        this.#swNeedsResizeClear = true;
      }
      // S1: Allocate Spec-B 16 MiB `#swSurviving` lazily inside `ensureSwTarget()` only when SW micro-tri raster is actually used.
      this.#dispatchArguments = !raster
        ? poolBuffer(
            "dispatchArguments",
            "View geometry ordered dispatch arguments",
            VIEW_GEOMETRY_DISPATCH_BYTES,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.INDIRECT
          )
        : buffer(
            "View geometry ordered dispatch arguments",
            VIEW_GEOMETRY_DISPATCH_BYTES,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.INDIRECT
          );
      this.#dispatchGroup = device.createBindGroup({
        layout: this.#pack.dispatchLayout,
        entries: [{ binding: 0, resource: { buffer: this.#dispatchArguments } }]
      });
      this.#view = buffer("View LOD/frustum snapshot", 256, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.#rasterView = buffer(
        "View raster snapshot",
        176,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#vtFeedbackView = buffer(
        "View 1/8 HW VT feedback snapshot",
        96,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#cullSettings = buffer(
        "View pre-cull settings",
        VIEW_CULL_SETTINGS_BYTES,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#cullDispatch = !raster
        ? poolBuffer(
            "cullDispatch",
            "View pre-cull indirect dispatch arguments",
            32,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.INDIRECT
          )
        : buffer(
            "View pre-cull indirect dispatch arguments",
            32,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.INDIRECT
          );
      this.#emptyBitmap = buffer("View empty visibility bitmap", 4, GPUBufferUsage.STORAGE);
      this.#dummyInstanceRevs = buffer("View dummy instance revisions", 16, GPUBufferUsage.STORAGE);
      this.#emptyShadowTiles = this.allocate(
        "Geometry/no shadow domain",
        SHADOW_TILE_DOMAIN_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM
      );
      this.#instanceSettings = buffer(
        "View instance settings",
        16,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#routeSettings = buffer(
        "View SW+HW route settings",
        128,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#routeSettingsRecovery = buffer(
        "View SW+HW recovery route settings",
        128,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#swSettings = buffer(
        "View SW raster settings",
        96,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      if (raster && role === "opaque" && mrtBins > 0) {
        const maxTriCap = Math.min(
          HW_MRT_INDEX_TRI_DEFAULT_CAPACITY,
          Math.max(65536, this.capacity.refs * 24),
          Math.floor(device.limits.maxStorageBufferBindingSize / 12),
          Math.floor(device.limits.maxBufferSize / 12)
        );
        this.#hwIndexTriCapacity = Math.max(1024, maxTriCap);
        this.#hwIndices = poolBuffer(
          "hwIndices",
          "View HW MRT culled triangle indices",
          this.#hwIndexTriCapacity * 12,
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDEX
        );
      } else {
        this.#hwIndexTriCapacity = 0;
      }
      const initialGroups = graphics.gpu_scene.instanceGroups(runtime.instanceHandle);
      this.#visibleGroupsCapacity = Math.max(1, initialGroups.groupCount);
      this.#visibleGroups = poolBuffer(
        "visibleGroups",
        "View visible spatial groups",
        4 + this.#visibleGroupsCapacity * 4
      );
      this.#visibleSlotsCapacity = Math.max(1, runtime.instanceCount);
      this.#visibleSlots = poolBuffer(
        "visibleSlots",
        "View visible physical instance slots",
        4 + this.#visibleSlotsCapacity * 4
      );
      this.#impostorSlotsCapacity = 1;
      this.#impostorSlots = poolBuffer(
        "impostorSlots",
        "View visible impostor slots",
        4 + this.#impostorSlotsCapacity * 4
      );
      this.#visibleBitmapWords = Math.max(1, Math.ceil(Math.max(scene.highWaterCount, initialGroups.highWater) / 32));
      this.#visibleBitmap = poolBuffer(
        "visibleBitmap",
        "View visible physical slot bitmap",
        this.#visibleBitmapWords * 4
      );
      this.configureTraversal();
      const pageCount = Math.max(1, product.pageCount);
      this.#demandActive = !raster
        ? poolBuffer("demandActive", "View bounded page demand accumulation", 32 + pageCount * 32)
        : buffer("View bounded page demand accumulation", 32 + pageCount * 32);
      this.#demandMask = !raster
        ? poolBuffer("demandMask", "View page demand membership mask", 16 + Math.ceil((pageCount * 2) / 32) * 4)
        : buffer("View page demand membership mask", 16 + Math.ceil((pageCount * 2) / 32) * 4);
      this.demand = new GeometryDemandSnapshot(
        device,
        this.#demandActive,
        this.#demandMask,
        pageCount,
        GEOMETRY_PAGE_DEMAND_MAX_RECORD_CAPACITY_V1,
        (descriptor) =>
          this.allocate(descriptor.label ?? "View feedback", Number(descriptor.size), descriptor.usage)
      );
      this.feedback = this.demand.output;
      this.#emptyHzb = device.createTexture({
        label: "Geometry invalid-history HZB",
        size: [1, 1],
        format: "r32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      device.queue.writeTexture({ texture: this.#emptyHzb }, new Float32Array([0]), {}, [1, 1]);
      this.#emptyHzbView = this.#emptyHzb.createView();
      this.#emptyGroup1 = device.createBindGroup({
        layout: this.#pack.emptyGroup1Layout,
        entries: []
      });
      const makeRoutePrepGroup = (settingsBuf: GPUBuffer) =>
        device.createBindGroup({
          layout: this.#pack.routePrepLayout,
          entries: [
            { binding: 0, resource: { buffer: settingsBuf } },
            { binding: 1, resource: { buffer: this.refs } },
            { binding: 8, resource: { buffer: this.binControl } }
          ]
        });
      this.#routePrepGroup = makeRoutePrepGroup(this.#routeSettings);
      this.#routePrepRecoveryGroup = makeRoutePrepGroup(this.#routeSettingsRecovery);
      const makeRouteGroup = (settingsBuf: GPUBuffer) =>
        device.createBindGroup({
          layout: this.#pack.routeLayout,
          entries: [
            settingsBuf,
            this.refs,
            this.resident,
            this.instances,
            role === "transparent"
              ? publication.transparentDirectory
              : publication.rasterDirectory,
            this.swClusters,
            this.hwClusters,
            this.#hwBinTags,
            this.binControl
          ].map((value, binding) => ({ binding, resource: { buffer: value } }))
        });
      this.#routeGroup = makeRouteGroup(this.#routeSettings);
      this.#routeRecoveryGroup = makeRouteGroup(this.#routeSettingsRecovery);
      if (this.#hwIndices) {
        const makeHwCullGroup = (settingsBuf: GPUBuffer) =>
          device.createBindGroup({
            layout: this.#pack.hwCullLayout,
            entries: [
              { binding: 0, resource: { buffer: settingsBuf } },
              { binding: 1, resource: { buffer: this.hwClusters } },
              { binding: 2, resource: { buffer: this.binControl } },
              { binding: 3, resource: { buffer: this.resident } },
              { binding: 4, resource: { buffer: this.instances } },
              { binding: 5, resource: { buffer: publication.rasterDirectory } },
              { binding: 6, resource: { buffer: this.#hwIndices! } },
              ...product.banks.map((value, index) => ({
                binding: 7 + index,
                resource: { buffer: value }
              }))
            ]
          });
        this.#hwCullGroup = makeHwCullGroup(this.#routeSettings);
        this.#hwCullRecoveryGroup = makeHwCullGroup(this.#routeSettingsRecovery);
      }
      if (this.#swTarget) {
        this.rebuildSwStaticBindGroups();
      }
      const builtRoutes =
        raster && role === "opaque"
          ? this.createRoutes(publication, product.banks)
          : {
              routes: [],
              bundles: null,
              depthIdRoutes: [],
              depthIdBundles: null,
              fastMrtRoutes: [],
              vtFeedbackRoutes: [],
              vtFeedbackBundles: null,
              windVelocityRoutes: [],
              windVelocityGroup1Layout: undefined
            };
      this.#routes = builtRoutes.routes;
      this.#rasterBundles = builtRoutes.bundles;
      this.#depthIdRoutes = builtRoutes.depthIdRoutes;
      this.#depthIdBundles = builtRoutes.depthIdBundles;
      this.#fastMrtRoutes = builtRoutes.fastMrtRoutes;
      this.#hasExtendedSparseMrtRoutes = builtRoutes.fastMrtRoutes.some((r) => r.needsClosurePool);
      this.#hasConstExtMrtRoutes = publication.hasConstExtMrt;
      this.#rasterDirectory = publication.rasterDirectory;
      this.#closurePreAllocSettings = this.allocate(
        "Geometry/2B TileClosurePreAlloc settings",
        16,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#vtFeedbackRoutes = builtRoutes.vtFeedbackRoutes;
      this.#vtFeedbackBundles = builtRoutes.vtFeedbackBundles;
      this.#windVelocityRoutes = builtRoutes.windVelocityRoutes;
      this.#windVelocityGroup1Layout = builtRoutes.windVelocityGroup1Layout;
      // Only raster main views consume transparent packets; non-raster shadow/local-VSM/precipitation
      // views exclude transparent instances and never consume `.transparent`, avoiding dead 245 passes.
      this.transparent =
        raster && role === "opaque" && publication.transparentRoutes.length > 0
          ? new ViewGeometryExecution(
              graphics,
              runtime,
              scene,
              camera,
              maxPacketBytes,
              true,
              previous?.transparent ?? undefined,
              "transparent",
              this.instances,
              undefined,
              capabilityOverrides,
              this.globalWindOwner
            )
          : null;
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  /** Refresh only when effective group counts change. Packet payload, instance
   * snapshot, pipelines and material bindings stay owned by this View. Buffers
   * grow independently and old slices retire behind the real command fence. */
  private configureTraversal(command?: GPUCommandContext, frame?: ViewGeometryFrame): void {
    const view = frame?.hierarchyView;
    const device = this.graphics.device;
    const product = this.runtime.virtualGeometry!;
    if (view) {
      const queryBindings = this.graphics.gpu_scene.queryBindings(command);
      const revision = queryBindings.mutationSerial;
      const requiredFlags = (frame!.requiredFlags ?? 0) >>> 0;
      const excludedFlags = (frame!.excludedFlags ?? GPU_INSTANCE_FLAGS.Transparent) >>> 0;
      if (
        revision !== this.#rolesRevision ||
        requiredFlags !== this.#rolesRequiredFlags ||
        excludedFlags !== this.#rolesExcludedFlags
      ) {
        const prevRolesRevision = this.#rolesRevision;
        const prevRolesContentRevision = this.#rolesContentRevision;
        const prevRolesResourceEpoch = this.#rolesResourceEpoch;
        const prevRequiredFlags = this.#rolesRequiredFlags;
        const prevExcludedFlags = this.#rolesExcludedFlags;
        const sameRoleFilter =
          requiredFlags === this.#rolesRequiredFlags &&
          excludedFlags === this.#rolesExcludedFlags &&
          queryBindings.resourceEpoch === this.#rolesResourceEpoch &&
          this.#rolesContentRevision >= 0;
        let incrementalHandled = false;
        let invalidatedAny = false;
        if (sameRoleFilter) {
          const delta = this.graphics.gpu_scene.changesSince(this.#rolesContentRevision, command);
          if (delta.kind === "ok" && !delta.entries.some((e) => e.kind === "structural")) {
            incrementalHandled = true;
            const roleTouched = delta.entries.filter((e) => e.kind === "visibility" || e.kind === "material");
            if (roleTouched.length > 0) {
              const records = this.graphics.gpu_scene.geometryTraversalRecords(this.runtime.instanceHandle);
              for (let i = 0; i < roleTouched.length; i++) {
                const inputIndex = this.#slotToPlanInput.get(roleTouched[i]!.physicalSlot);
                if (inputIndex === undefined) continue;
                const input = this.#planInputs[inputIndex]!;
                const flags = records.getUint32(
                  input.ordinal * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags,
                  true
                );
                const excluded =
                  (flags & GPU_INSTANCE_FLAGS.Active) === 0 ||
                  (flags & requiredFlags) !== requiredFlags ||
                  (flags & excludedFlags) !== 0;
                if (excluded !== input.roleExcluded) {
                  input.roleExcluded = excluded;
                  this.plan.invalidateInput(inputIndex);
                  invalidatedAny = true;
                }
              }
            }
            this.#rolesContentRevision = delta.toRevision;
          }
        }
        if (!incrementalHandled) {
          // Batches depend only on which instances take part in this role; the
          // GPU frustum/LOD predicates decide visibility and capacity overflow.
          const records = this.graphics.gpu_scene.geometryTraversalRecords(this.runtime.instanceHandle);
          for (let inputIndex = 0; inputIndex < this.#planInputs.length; inputIndex++) {
            const input = this.#planInputs[inputIndex]!;
            const flags = records.getUint32(
              input.ordinal * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags,
              true
            );
            const excluded =
              (flags & GPU_INSTANCE_FLAGS.Active) === 0 ||
              (flags & requiredFlags) !== requiredFlags ||
              (flags & excludedFlags) !== 0;
            if (excluded !== input.roleExcluded) {
              input.roleExcluded = excluded;
              this.plan.invalidateInput(inputIndex);
              invalidatedAny = true;
            }
          }
          this.#rolesContentRevision = this.graphics.gpu_scene.changesSince(0, command).toRevision;
        }
        this.#rolesRevision = revision;
        this.#rolesResourceEpoch = queryBindings.resourceEpoch;
        this.#rolesRequiredFlags = requiredFlags;
        this.#rolesExcludedFlags = excludedFlags;
        command?.onAborted.addOne(() => {
          this.#rolesRevision = prevRolesRevision;
          this.#rolesContentRevision = prevRolesContentRevision;
          this.#rolesResourceEpoch = prevRolesResourceEpoch;
          this.#rolesRequiredFlags = prevRequiredFlags;
          this.#rolesExcludedFlags = prevExcludedFlags;
          if (invalidatedAny) {
            this.plan.invalidateAll();
          }
        });
      }
    }
    // Seeds change only with the world or role; the demand frontier changes
    // with every residency revision and must still be republished then.
    let frontierStale = false;
    for (const asset of this.plan.bounds) {
      if (this.#boundsRevisions.get(asset.bounds) !== asset.bounds.revision) {
        frontierStale = true;
        break;
      }
    }
    const planUpdated = this.plan.update();
    if (!planUpdated && this.#settings && !frontierStale) {
      return;
    }
    const replace = (
      previous: GPUBuffer | undefined,
      label: string,
      bytes: number,
      usage: GPUBufferUsageFlags
    ): GPUBuffer => {
      if (previous && previous.size >= bytes) return previous;
      const next = this.allocate(label, bytes, usage);
      if (previous) {
        if (!command) throw new Error("Traversal growth requires a frame retirement boundary");
        command.destroyAfterGpuDone({ destroy: () => this.releaseBuffer(previous) });
      }
      return next;
    };
    const previousSeeds = this.#seeds;
    const previousSettings = this.#settings;
    const previousFrontierWord = this.#frontierWord;
    const previousSlotBatchWord = this.#slotBatchWord;
    const previousRejectBaseWord = this.#rejectBaseWord;
    let frontierChanged = false;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    let hierarchyEnd = 0;
    for (const asset of this.plan.bounds) {
      hierarchyEnd = Math.max(hierarchyEnd, asset.hierarchyRelocation + asset.bounds.queueNodes.length);
    }
    // One bit per Product node, shared across all instances. This is a frozen
    // residency/demand-frontier certificate, never a CPU camera/visibility cut.
    const frontierWords = Math.max(4, Math.ceil(hierarchyEnd / 128) * 4);
    if (frontierWords > this.#frontierBits.length) {
      const next = new Uint32Array(frontierWords);
      next.set(this.#frontierBits);
      this.#frontierBits = next;
    }
    const frontier = this.#frontierBits;
    for (const asset of this.plan.bounds) {
      const { bounds, hierarchyRelocation } = asset;
      if (this.#boundsRevisions.get(bounds) === bounds.revision) continue;
      frontierChanged = true;
      const firstWord = hierarchyRelocation >>> 5;
      const shift = hierarchyRelocation & 31;
      for (let local = 0; local < bounds.frontierBits.length; local++) {
        const valid = Math.min(32, bounds.queueNodes.length - local * 32);
        const mask = valid === 32 ? 0xffffffff : (2 ** valid - 1) >>> 0;
        const bits = bounds.frontierBits[local]!;
        const word = firstWord + local;
        frontier[word] = (frontier[word]! & ~(mask << shift)) | (bits << shift);
        if (shift && valid + shift > 32) {
          frontier[word + 1] = (frontier[word + 1]! & ~(mask >>> (32 - shift))) | (bits >>> (32 - shift));
        }
      }
    }
    // Tasks buffer stores overflow_0[N], overflow_1[N], group_tasks[N], frontier bits,
    // (when multi-batch) slot_batch[], and tail HZB rejected frontier (keeps <= 8 storage buffers).
    this.#frontierWord = this.#nodeCapacity * 12;
    this.#slotBatchWord = this.#frontierWord + frontier.length;
    const multiBatch = this.plan.batches.length > 1;
    const slotCount = multiBatch ? Math.max(1, this.scene.highWaterCount) : 0;
    const slotBatchPaddedWords = multiBatch ? Math.ceil(slotCount / 4) * 4 : 4;
    this.#slotBatchCount = slotCount;
    this.#rejectBaseWord = this.#slotBatchWord + slotBatchPaddedWords;

    const batchCount = Math.max(1, this.plan.batches.length);
    if (this.#settingsBytes?.length !== batchCount * 512) {
      this.#settingsBytes = new Uint8Array(batchCount * 512);
      this.#settingsView = new DataView(this.#settingsBytes.buffer);
    }
    this.#settings = replace(
      this.#settings,
      "View immutable batch slices",
      this.#settingsBytes.length,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const hzbEnabled = this.raster && this.role === "opaque";
    let rejectionWords = hzbEnabled ? Math.ceil(batchCount / 4) * 4 : 4;
    const maxBindingWords = Math.max(
      this.#rejectBaseWord + rejectionWords,
      Math.floor((Math.min(Number(device.limits.maxStorageBufferBindingSize), Number(device.limits.maxBufferSize)) - 64) / 4)
    );
    const availableRejectWords = Math.max(rejectionWords, maxBindingWords - this.#rejectBaseWord);
    const maximumWords = Math.min((16 * 1024 ** 2) / 4, availableRejectWords);
    const recordBudget = hzbEnabled ? Math.floor(Math.max(0, maximumWords - rejectionWords) / 8) : 0;
    let seedTotal = 0;
    for (const batch of this.plan.batches) {
      seedTotal += batch.count;
    }
    const rejects = this.plan.batches.map((batch, index) => {
      const capacity = hzbEnabled ? Math.floor((recordBudget * batch.count) / Math.max(1, seedTotal)) : 0;
      const value = { ...batch, rejectionWords, rejectionCapacity: capacity, countWord: index };
      rejectionWords += capacity * 8;
      return value;
    });

    const seedsBytes = 64 + (this.#rejectBaseWord + Math.max(4, rejectionWords)) * 4;
    if (!multiBatch || this.raster) {
      this.#seeds = this.graphics.shared_traversal.acquirePooledBuffer(
        this.#poolDomain,
        "seeds",
        seedsBytes,
        storage,
        "View traversal queues, frontier, slot batch map and rejected frontier",
        command
      );
      this.#pooledBuffers.add(this.#seeds);
    } else {
      this.#seeds = replace(
        this.#seeds,
        "View traversal queues, frontier, slot batch map and rejected frontier",
        seedsBytes,
        storage
      );
    }
    if (
      frontier.length &&
      (frontierChanged || previousSeeds !== this.#seeds || previousFrontierWord !== this.#frontierWord)
    ) {
      if (command) {
        command.writeBuffer(
          this.#seeds,
          64 + this.#frontierWord * 4,
          frontier.buffer,
          frontier.byteOffset,
          frontier.byteLength
        );
      } else {
        device.queue.writeBuffer(this.#seeds, 64 + this.#frontierWord * 4, frontier);
      }
    }
    if (
      multiBatch &&
      (planUpdated || previousSeeds !== this.#seeds || previousSlotBatchWord !== this.#slotBatchWord)
    ) {
      if (this.#slotBatchWords.length < slotCount) {
        this.#slotBatchWords = new Uint32Array(slotCount);
      }
      this.#slotBatchWords.fill(0xffffffff, 0, slotCount);
      const pages = this.plan.pages;
      let pageCursor = 0;
      for (let batchIndex = 0; batchIndex < this.plan.batches.length; batchIndex++) {
        const batch = this.plan.batches[batchIndex]!;
        const batchEnd = batch.first + batch.count;
        for (let seedIndex = batch.first; seedIndex < batchEnd; seedIndex++) {
          while (pageCursor < pages.length) {
            const page = pages[pageCursor]!;
            const pageEnd = (page.offset + (page.plan?.seeds.length ?? 0)) / 4;
            if (seedIndex < pageEnd) {
              break;
            }
            pageCursor++;
          }
          if (pageCursor >= pages.length) {
            break;
          }
          const page = pages[pageCursor]!;
          const localSeed = seedIndex - page.offset / 4;
          const physicalSlot = page.plan!.seeds[localSeed * 4]!;
          if (physicalSlot < slotCount) {
            this.#slotBatchWords[physicalSlot] = batchIndex;
          }
        }
      }
      device.queue.writeBuffer(
        this.#seeds,
        64 + this.#slotBatchWord * 4,
        this.#slotBatchWords.buffer,
        0,
        slotCount * 4
      );
    }

    const selectionOutput = this.refs;
    const prepGroup = (offset: number) =>
      device.createBindGroup({
        layout: this.#pack.selectionPrepLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#settings, offset, size: 144 } },
          { binding: 5, resource: { buffer: this.#seeds } },
          { binding: 6, resource: { buffer: selectionOutput } },
          { binding: 9, resource: { buffer: this.#visibleSlots } }
        ]
      });
    const traverseGroup = (offset: number) =>
      device.createBindGroup({
        layout: this.#pack.traverseLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#settings, offset, size: 144 } },
          { binding: 2, resource: { buffer: product.metadata } },
          { binding: 4, resource: { buffer: this.instances } },
          { binding: 5, resource: { buffer: this.#seeds } },
          { binding: 6, resource: { buffer: selectionOutput } },
          { binding: 8, resource: { buffer: this.scene.instances } },
          { binding: 9, resource: { buffer: this.#visibleSlots } }
        ]
      });
    const selectGroup = (offset: number) =>
      device.createBindGroup({
        layout: this.#pack.selectGroupsLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#settings, offset, size: 144 } },
          { binding: 2, resource: { buffer: product.metadata } },
          { binding: 3, resource: { buffer: this.resident } },
          { binding: 4, resource: { buffer: this.instances } },
          { binding: 5, resource: { buffer: this.#seeds } },
          { binding: 6, resource: { buffer: selectionOutput } },
          { binding: 8, resource: { buffer: this.scene.instances } }
        ]
      });
    const stableBindings =
      previousSeeds === this.#seeds &&
      previousSettings === this.#settings &&
      previousRejectBaseWord === this.#rejectBaseWord;
    this.#batches = rejects.map((batch, index) => ({
      ...batch,
      needsLevel2: geometryTraversalBatchNeedsLevel2(batch),
      prepFirstGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.prepFirstGroup
          : prepGroup(index * 512),
      prepRecoveryGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.prepRecoveryGroup
          : prepGroup(index * 512 + 256),
      traverseFirstGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.traverseFirstGroup
          : traverseGroup(index * 512),
      traverseRecoveryGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.traverseRecoveryGroup
          : traverseGroup(index * 512 + 256),
      selectFirstGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.selectFirstGroup
          : selectGroup(index * 512),
      selectRecoveryGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.selectRecoveryGroup
          : selectGroup(index * 512 + 256)
    }));
    for (const asset of this.plan.bounds) {
      this.#boundsRevisions.set(asset.bounds, asset.bounds.revision);
    }
  }

  private obtainRevBindGroup(
    slotsBuffer: GPUBuffer,
    revBuffer: GPUBuffer,
    isFullActive: boolean
  ): GPUBindGroup {
    const instances = this.scene.instances;
    const materials = this.runtime.nativeMaterials!.publication.data;
    if (instances !== this.#boundRevInstances || materials !== this.#boundRevMaterials) {
      this.#revFullBindGroup = undefined;
      this.#revDeltaBindGroup = undefined;
      this.#boundRevInstances = instances;
      this.#boundRevMaterials = materials;
    }
    if (isFullActive) {
      if (
        this.#revFullBindGroup !== undefined &&
        this.#boundRevFullActiveSlots === slotsBuffer &&
        this.#boundRevFullBuffer === revBuffer
      ) {
        return this.#revFullBindGroup;
      }
      this.#boundRevFullActiveSlots = slotsBuffer;
      this.#boundRevFullBuffer = revBuffer;
      this.#revFullBindGroup = this.graphics.device.createBindGroup({
        layout: this.#pack.instanceLayout,
        entries: [
          this.#instanceSettings,
          instances,
          slotsBuffer,
          materials,
          revBuffer
        ].map((value, binding) => ({ binding, resource: { buffer: value } }))
      });
      return this.#revFullBindGroup;
    }
    if (
      this.#revDeltaBindGroup !== undefined &&
      this.#boundRevDeltaSlots === slotsBuffer &&
      this.#boundRevDeltaBuffer === revBuffer
    ) {
      return this.#revDeltaBindGroup;
    }
    this.#boundRevDeltaSlots = slotsBuffer;
    this.#boundRevDeltaBuffer = revBuffer;
    this.#revDeltaBindGroup = this.graphics.device.createBindGroup({
      layout: this.#pack.instanceLayout,
      entries: [
        this.#instanceSettings,
        instances,
        slotsBuffer,
        materials,
        revBuffer
      ].map((value, binding) => ({ binding, resource: { buffer: value } }))
    });
    return this.#revDeltaBindGroup;
  }

  private ensureRevDeltaSlotsBuffer(neededCount: number, command: GPUCommandContext): GPUBuffer {
    if (this.#revDeltaSlots !== undefined && this.#revDeltaSlotsCapacity >= neededCount) {
      return this.#revDeltaSlots;
    }
    const previous = this.#revDeltaSlots;
    const nextCap = Math.max(256, neededCount, this.#revDeltaSlotsCapacity * 2);
    this.#revDeltaSlotsCapacity = nextCap;
    this.#revDeltaSlots = this.allocate(
      "View delta revision physical slots",
      nextCap * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    if (this.#revDeltaUpload.length < nextCap) {
      this.#revDeltaUpload = new Uint32Array(nextCap);
    }
    if (previous !== undefined) {
      command.destroyAfterGpuDone({ destroy: () => this.releaseBuffer(previous) });
    }
    return this.#revDeltaSlots;
  }

  private rebuildBatchTraverseGroups(): void {
    const device = this.graphics.device;
    const product = this.runtime.virtualGeometry!;
    const makePrep = (offset: number) =>
      device.createBindGroup({
        layout: this.#pack.selectionPrepLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#settings, offset, size: 144 } },
          { binding: 5, resource: { buffer: this.#seeds } },
          { binding: 6, resource: { buffer: this.refs } },
          { binding: 9, resource: { buffer: this.#visibleSlots } }
        ]
      });
    const make = (offset: number) =>
      device.createBindGroup({
        layout: this.#pack.traverseLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#settings, offset, size: 144 } },
          { binding: 2, resource: { buffer: product.metadata } },
          { binding: 4, resource: { buffer: this.instances } },
          { binding: 5, resource: { buffer: this.#seeds } },
          { binding: 6, resource: { buffer: this.refs } },
          { binding: 8, resource: { buffer: this.scene.instances } },
          { binding: 9, resource: { buffer: this.#visibleSlots } }
        ]
      });
    this.#batches = this.#batches.map((batch, index) => ({
      ...batch,
      prepFirstGroup: makePrep(index * 512),
      prepRecoveryGroup: makePrep(index * 512 + 256),
      traverseFirstGroup: make(index * 512),
      traverseRecoveryGroup: make(index * 512 + 256)
    }));
  }

  get impostorBindings(): ViewGeometryImpostorBindings | null {
    if (!this.#impostorActiveThisFrame || this.#impostorDrawArgs === undefined) {
      return null;
    }
    return {
      visibleSlots: this.#impostorSlots,
      drawArgs: this.#impostorDrawArgs,
      sourceInstances: this.scene.instances
    };
  }

  private ensureCullResources(
    command: GPUCommandContext,
    frame: ViewGeometryFrame,
    impostorActive: boolean
  ): GpuInstanceGroupBindings {
    const device = this.graphics.device;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const derived = this.graphics.gpu_scene.syncDerivedInstances(this.runtime.instanceHandle, command);
    this.#worldBounds = derived.worldBounds;
    const groups = this.graphics.gpu_scene.instanceGroups(this.runtime.instanceHandle, command);
    const shadowTiles = frame.shadowTiles ?? this.#emptyShadowTiles;

    const retireLater = (previous: GPUBuffer) => {
      command.destroyAfterGpuDone({ destroy: () => this.releaseBuffer(previous) });
    };

    let visibleGroupsChanged = false;
    let visibleSlotsChanged = false;
    let impostorSlotsChanged = false;
    let visibleBitmapChanged = false;

    if (groups.groupCount > this.#visibleGroupsCapacity) {
      this.#visibleGroupsCapacity = Math.max(groups.groupCount, this.#visibleGroupsCapacity * 2);
      this.#visibleGroups = this.graphics.shared_traversal.acquirePooledBuffer(
        this.#poolDomain,
        "visibleGroups",
        4 + this.#visibleGroupsCapacity * 4,
        storage,
        "View visible spatial groups",
        command
      );
      this.#pooledBuffers.add(this.#visibleGroups);
      visibleGroupsChanged = true;
    }

    const neededSlots = Math.max(1, this.runtime.instanceCount);
    if (neededSlots > this.#visibleSlotsCapacity) {
      this.#visibleSlotsCapacity = Math.max(neededSlots, this.#visibleSlotsCapacity * 2);
      this.#visibleSlots = this.graphics.shared_traversal.acquirePooledBuffer(
        this.#poolDomain,
        "visibleSlots",
        4 + this.#visibleSlotsCapacity * 4,
        storage,
        "View visible physical instance slots",
        command
      );
      this.#pooledBuffers.add(this.#visibleSlots);
      visibleSlotsChanged = true;
    }

    if (impostorActive && neededSlots > this.#impostorSlotsCapacity) {
      this.#impostorSlotsCapacity = Math.max(neededSlots, this.#impostorSlotsCapacity * 2);
      this.#impostorSlots = this.graphics.shared_traversal.acquirePooledBuffer(
        this.#poolDomain,
        "impostorSlots",
        4 + this.#impostorSlotsCapacity * 4,
        storage,
        "View visible impostor slots",
        command
      );
      this.#pooledBuffers.add(this.#impostorSlots);
      impostorSlotsChanged = true;
    }

    const neededBitmapWords = Math.max(1, Math.ceil(Math.max(this.scene.highWaterCount, groups.highWater) / 32));
    if (neededBitmapWords > this.#visibleBitmapWords) {
      this.#visibleBitmapWords = Math.max(neededBitmapWords, this.#visibleBitmapWords * 2);
      this.#visibleBitmap = this.graphics.shared_traversal.acquirePooledBuffer(
        this.#poolDomain,
        "visibleBitmap",
        this.#visibleBitmapWords * 4,
        storage,
        "View visible physical slot bitmap",
        command
      );
      this.#pooledBuffers.add(this.#visibleBitmap);
      visibleBitmapChanged = true;
    }

    if (impostorActive) {
      if (this.#impostorDrawArgs === undefined) {
        this.#impostorDrawArgs = this.allocate(
          "View impostor drawIndexedIndirect args",
          20,
          GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
      }
      if (this.#impostorBitmaps === undefined || neededBitmapWords > this.#impostorBitmapWords) {
        const previous = this.#impostorBitmaps;
        this.#impostorBitmapWords = Math.max(neededBitmapWords, this.#impostorBitmapWords * 2);
        this.#impostorBitmaps = [
          this.allocate("View impostor hysteresis bitmap 0", this.#impostorBitmapWords * 4, storage),
          this.allocate("View impostor hysteresis bitmap 1", this.#impostorBitmapWords * 4, storage)
        ];
        if (previous !== undefined) {
          retireLater(previous[0]);
          retireLater(previous[1]);
        }
      }
    }

    const impostorPrevBitmap = impostorActive
      ? this.#impostorBitmaps![this.#impostorReadIndex]!
      : this.#emptyBitmap;

    if (visibleSlotsChanged) {
      this.rebuildBatchTraverseGroups();
    }

    if (
      this.#cullGroupBindGroup === undefined ||
      groups.groups !== this.#boundGroupsBuffer ||
      shadowTiles !== this.#boundCullShadowTiles ||
      visibleGroupsChanged
    ) {
      this.#cullGroupBindGroup = device.createBindGroup({
        layout: this.#pack.cullGroupsLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#cullSettings } },
          { binding: 2, resource: { buffer: groups.groups } },
          { binding: 3, resource: { buffer: shadowTiles } },
          { binding: 4, resource: { buffer: this.#visibleGroups } }
        ]
      });
    }

    if (
      this.#cullPrepareBindGroup === undefined ||
      visibleGroupsChanged ||
      visibleSlotsChanged ||
      impostorSlotsChanged
    ) {
      this.#cullPrepareBindGroup = device.createBindGroup({
        layout: this.#pack.cullPrepareLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#cullSettings } },
          { binding: 1, resource: { buffer: this.#visibleGroups } },
          { binding: 2, resource: { buffer: this.#visibleSlots } },
          { binding: 3, resource: { buffer: this.#impostorSlots } },
          { binding: 4, resource: { buffer: this.#cullDispatch } }
        ]
      });
    }

    if (
      this.#cullInstanceBindGroup === undefined ||
      groups.members !== this.#boundMembersBuffer ||
      this.#worldBounds !== this.#boundWorldBoundsBuffer ||
      shadowTiles !== this.#boundCullShadowTiles ||
      impostorPrevBitmap !== this.#boundImpostorPrevBitmap ||
      visibleGroupsChanged ||
      visibleSlotsChanged ||
      impostorSlotsChanged ||
      visibleBitmapChanged
    ) {
      this.#cullInstanceBindGroup = device.createBindGroup({
        layout: this.#pack.cullInstancesLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#cullSettings } },
          { binding: 2, resource: { buffer: groups.members } },
          { binding: 3, resource: { buffer: this.#worldBounds } },
          { binding: 4, resource: { buffer: shadowTiles } },
          { binding: 5, resource: { buffer: this.#visibleGroups } },
          { binding: 6, resource: { buffer: impostorPrevBitmap } },
          { binding: 7, resource: { buffer: this.#visibleSlots } },
          { binding: 8, resource: { buffer: this.#impostorSlots } },
          { binding: 9, resource: { buffer: this.#visibleBitmap } }
        ]
      });
    }

    this.#boundGroupsBuffer = groups.groups;
    this.#boundMembersBuffer = groups.members;
    this.#boundWorldBoundsBuffer = this.#worldBounds;
    this.#boundCullShadowTiles = shadowTiles;
    this.#boundImpostorPrevBitmap = impostorPrevBitmap;
    return groups;
  }

  private releaseBuffer(buffer: GPUBuffer): void {
    if (this.#pooledBuffers.has(buffer)) return;
    const index = this.#buffers.indexOf(buffer);
    if (index < 0) return;
    buffer.destroy();
    this.graphics.resource_accounting.destroyed(this.#handles[index]!);
    this.#releaseBudgets[index]!();
    this.#buffers.splice(index, 1);
    this.#handles.splice(index, 1);
    this.#releaseBudgets.splice(index, 1);
  }

  private allocate(label: string, bytes: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const limits = this.graphics.device.limits;
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 4 ||
      bytes > Number(limits.maxBufferSize) ||
      ((usage & GPUBufferUsage.STORAGE) !== 0 && bytes > Number(limits.maxStorageBufferBindingSize))
    ) {
      throw new RangeError(`${label} exceeds negotiated buffer limits`);
    }
    const releaseBudget = this.graphics.reserveViewGeometry(bytes);
    let buffer: GPUBuffer;
    try {
      buffer = this.graphics.device.createBuffer({ label, size: Math.ceil(bytes / 4) * 4, usage });
    } catch (error) {
      releaseBudget();
      throw error;
    }
    this.#releaseBudgets.push(releaseBudget);
    this.#buffers.push(buffer);
    this.#handles.push(
      this.graphics.resource_accounting.created(
        { kind: "buffer", category: "transient", owner: "ViewGeometryExecution", bytes: buffer.size, label },
        buffer
      )
    );
    return buffer;
  }

  private createRoutes(
    publication: GpuNativeMaterialPublication,
    banks: readonly GPUBuffer[]
  ): {
    routes: readonly Route[];
    bundles: readonly GPURenderBundle[] | null;
    depthIdRoutes: readonly Route[];
    depthIdBundles: readonly GPURenderBundle[] | null;
    fastMrtRoutes: readonly MrtRoute[];
    vtFeedbackRoutes: readonly Route[];
    vtFeedbackBundles: readonly GPURenderBundle[] | null;
    windVelocityRoutes: readonly WindVelocityRoute[];
    windVelocityGroup1Layout?: GPUBindGroupLayout;
  } {
    const device = this.graphics.device,
      routes: Route[] = [],
      depthIdRoutes: Route[] = [],
      fastMrtRoutes: MrtRoute[] = [],
      vtFeedbackOpaqueRoutes: Route[] = [],
      vtFeedbackMaskedRoutes: Route[] = [],
      windVelocityRoutes: WindVelocityRoute[] = [];
    let totalRoutes = 0;
    let hasWindRoutes = false;
    for (const route of publication.rasterClasses) {
      if (route.wind) hasWindRoutes = true;
      for (let side = 0; side < 2; side++) {
        if ((route.sides & (1 << side)) !== 0) totalRoutes++;
      }
    }
    for (const mrtClass of publication.mrtClasses) {
      if (mrtClass.wind) hasWindRoutes = true;
      for (let side = 0; side < 2; side++) {
        if ((mrtClass.sides & (1 << side)) !== 0) totalRoutes++;
      }
    }
    if (totalRoutes === 0) {
      return {
        routes,
        bundles: null,
        depthIdRoutes,
        depthIdBundles: null,
        fastMrtRoutes,
        vtFeedbackRoutes: [],
        vtFeedbackBundles: null,
        windVelocityRoutes,
        windVelocityGroup1Layout: undefined
      };
    }
    const rasterCaps = this.#pack.capabilities;
    const mrtRasterCaps = { ...rasterCaps, indexedMrt: true };
    const useFirstInstance = rasterCaps.indirectFirstInstance;
    const useImmediateRoute = !useFirstInstance && rasterCaps.immediateData;
    const needsRouteUniform = !useFirstInstance && !useImmediateRoute;
    const windShader = hasWindRoutes ? nativeWindVelocityShader(banks.length, rasterCaps) : undefined;
    const windMrtShader = hasWindRoutes ? nativeWindVelocityShader(banks.length, mrtRasterCaps) : undefined;
    const windVelocityGroup0Layout = windShader
      ? this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries: windShader.groups[0]! })
      : undefined;
    const windMrtGroup0Layout = windMrtShader
      ? this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries: windMrtShader.groups[0]! })
      : undefined;
    const windVelocityGroup1Layout = windShader
      ? this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries: windShader.groups[1]! })
      : undefined;
    const stride = Math.max(256, Number(device.limits.minUniformBufferOffsetAlignment ?? 256));
    const strideWords = stride / 4;
    const routeConstants = needsRouteUniform
      ? this.allocate(
          "HW instanced raster routes",
          totalRoutes * stride,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        )
      : undefined;
    const routeConstantWords = needsRouteUniform ? new Uint32Array(totalRoutes * strideWords) : undefined;
    const makeGroup0Entries = (routeOffset: number): GPUBindGroupEntry[] => [
      { binding: 0, resource: { buffer: this.hwClusters } },
      { binding: 2, resource: { buffer: this.resident } },
      { binding: 3, resource: { buffer: this.instances } },
      { binding: 4, resource: { buffer: this.#rasterView } },
      ...(needsRouteUniform
        ? [{ binding: 5, resource: { buffer: routeConstants!, offset: routeOffset, size: 16 } }]
        : []),
      ...(!useFirstInstance ? [{ binding: 6, resource: { buffer: this.binControl } }] : []),
      ...banks.map((value, index) => ({ binding: 7 + index, resource: { buffer: value } }))
    ];
    const indexedGroup0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.hwClusters } },
      { binding: 2, resource: { buffer: this.resident } },
      { binding: 3, resource: { buffer: this.instances } },
      { binding: 4, resource: { buffer: this.#rasterView } },
      ...banks.map((value, index) => ({ binding: 7 + index, resource: { buffer: value } }))
    ];
    const vtFeedbackGroup0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.hwClusters } },
      { binding: 2, resource: { buffer: this.resident } },
      { binding: 3, resource: { buffer: this.instances } },
      { binding: 4, resource: { buffer: this.#vtFeedbackView } },
      ...banks.map((value, index) => ({ binding: 7 + index, resource: { buffer: value } }))
    ];
    let routeCursor = 0;
    const rasterInputsByClass: Array<GPUBuffer | undefined> = [];
    for (let rasterClass = 0; rasterClass < publication.rasterClasses.length; rasterClass++) {
      const route = publication.rasterClasses[rasterClass]!;
      const shader = nativePacketVisibilityShader(
        route.program,
        route.layoutEntries,
        banks.length,
        rasterCaps,
        undefined,
        route.hashed,
        this.graphics.foliage.sampling,
        "instance",
        !!route.wind
      );
      const layouts = shader.groups.map((entries) =>
        this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries })
      );
      const inputs = route.program
        ? this.allocate(
            "HW native coverage frame inputs",
            Math.max(16, route.program.inputCount * 16),
            GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
          )
        : undefined;
      if (inputs) device.queue.writeBuffer(inputs, 0, route.frameInputs);
      rasterInputsByClass.push(inputs);
      const group1Entries: GPUBindGroupEntry[] = [];
      if (route.hashed && this.graphics.foliage.sampling === "fast") {
        group1Entries.push({ binding: 0, resource: this.graphics.foliageNoise.view });
      }
      if (route.wind) {
        const wind = this.globalWindOwner.bindings;
        group1Entries.push(
          { binding: 1, resource: { buffer: wind.uniformBuffer } },
          { binding: 2, resource: wind.textureView },
          { binding: 3, resource: wind.sampler }
        );
      }
      if (route.wind || route.hashed) {
        group1Entries.push({ binding: 4, resource: { buffer: this.scene.instances } });
      }
      const common = [
        device.createBindGroup({ layout: layouts[1]!, entries: group1Entries }),
        device.createBindGroup({
          layout: layouts[2]!,
          entries: [
            { binding: 1, resource: { buffer: publication.rasterDirectory } },
            ...(inputs
              ? [
                  { binding: 0, resource: { buffer: publication.rasterConstants } },
                  { binding: 4, resource: { buffer: inputs } }
                ]
              : [])
          ]
        }),
        device.createBindGroup({ layout: layouts[3]!, entries: route.materialEntries })
      ];
      const sharedGroup0 = needsRouteUniform
        ? undefined
        : device.createBindGroup({ layout: layouts[0]!, entries: makeGroup0Entries(0) });
      for (let side = 0; side < 2; side++) {
        if ((route.sides & (1 << side)) === 0) continue;
        const bin = rasterClass * 2 + side;
        const offset = routeCursor * stride;
        if (routeConstantWords) {
          routeConstantWords.set([rasterClass, bin, 0, 0], routeCursor * strideWords);
        }
        routeCursor++;
        const group =
          sharedGroup0 ??
          device.createBindGroup({
            layout: layouts[0]!,
            entries: makeGroup0Entries(offset)
          });
        const pipeline = this.graphics.render_pipelines.requirePrepared(
          nativePacketPipelineDescriptor(shader, side ? "none" : "back")
        );
        routes.push({ pipeline, groups: [group, ...common], bin });
        if (route.wind && windShader) {
          const windPipeline = this.graphics.render_pipelines.requirePrepared(
            nativeWindVelocityPipelineDescriptor(windShader, side ? "none" : "back")
          );
          const windGroup0 = needsRouteUniform
            ? device.createBindGroup({ layout: windVelocityGroup0Layout!, entries: makeGroup0Entries(offset) })
            : group;
          windVelocityRoutes.push({ pipeline: windPipeline, group0: windGroup0, bin, indexed: false });
        }
      }
    }

    // Scheme 2B: HW Large-Tri Depth+ID Prepass (Step 1a) & Fast/Extended MRT (Step 2a/2b).
    const depthShadersByRaster = new Map<
      number,
      {
        readonly depthIdShader: ReturnType<typeof nativePacketVisibilityShader>;
        readonly group0Layout: GPUBindGroupLayout;
        readonly sharedGroup0?: GPUBindGroup;
        readonly common: readonly GPUBindGroup[];
      }
    >();
    const obtainDepthRasterClass = (rasterIndex: number) => {
      let entry = depthShadersByRaster.get(rasterIndex);
      if (entry) return entry;
      const route = publication.rasterClasses[rasterIndex]!;
      const depthIdShader = nativePacketVisibilityShader(
        route.program,
        route.layoutEntries,
        banks.length,
        mrtRasterCaps,
        undefined,
        false,
        this.graphics.foliage.sampling,
        "instance",
        !!route.wind,
        "depth-id"
      );
      const layouts = depthIdShader.groups.map((entries) =>
        this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries })
      );
      const group1Entries: GPUBindGroupEntry[] = [];
      if (route.wind) {
        const wind = this.globalWindOwner.bindings;
        group1Entries.push(
          { binding: 1, resource: { buffer: wind.uniformBuffer } },
          { binding: 2, resource: wind.textureView },
          { binding: 3, resource: wind.sampler },
          { binding: 4, resource: { buffer: this.scene.instances } }
        );
      }
      const inputs = rasterInputsByClass[rasterIndex];
      const common = [
        device.createBindGroup({ layout: layouts[1]!, entries: group1Entries }),
        device.createBindGroup({
          layout: layouts[2]!,
          entries: [
            { binding: 1, resource: { buffer: publication.rasterDirectory } },
            ...(inputs
              ? [
                  { binding: 0, resource: { buffer: publication.rasterConstants } },
                  { binding: 4, resource: { buffer: inputs } }
                ]
              : [])
          ]
        }),
        device.createBindGroup({ layout: layouts[3]!, entries: route.materialEntries })
      ];
      const sharedGroup0 = device.createBindGroup({ layout: layouts[0]!, entries: indexedGroup0Entries });
      entry = { depthIdShader, group0Layout: layouts[0]!, sharedGroup0, common };
      depthShadersByRaster.set(rasterIndex, entry);
      return entry;
    };

    // Card D3: Universal 2-PSO data-driven 1/8 HW VT Feedback shared across all MRT classes.
    const anyVtFeedback = publication.mrtClasses.some(
      (mrtClass) => (mrtClass.program.vtFeedbackSlots?.length ?? 0) > 0
    );
    const universalVtFbShader = anyVtFeedback
      ? nativePacketUniversalVtFeedbackShader(banks.length, mrtRasterCaps)
      : undefined;
    const universalVtFbGroups = universalVtFbShader
      ? (() => {
          const layouts = universalVtFbShader.groups.map((entries) =>
            this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries })
          );
          const wind = this.globalWindOwner.bindings;
          return [
            device.createBindGroup({ layout: layouts[0]!, entries: vtFeedbackGroup0Entries }),
            device.createBindGroup({
              layout: layouts[1]!,
              entries: [
                { binding: 1, resource: { buffer: wind.uniformBuffer } },
                { binding: 2, resource: wind.textureView },
                { binding: 3, resource: wind.sampler },
                { binding: 4, resource: { buffer: this.scene.instances } }
              ]
            }),
            device.createBindGroup({
              layout: layouts[2]!,
              entries: [
                { binding: 0, resource: { buffer: publication.data } },
                { binding: 1, resource: { buffer: publication.vtFeedbackTable } }
              ]
            })
          ];
        })()
      : undefined;
    let universalVtFbOpaquePipeline: GPURenderPipeline | undefined;
    let universalVtFbMaskedPipeline: GPURenderPipeline | undefined;

    for (let mrtIndex = 0; mrtIndex < publication.mrtClasses.length; mrtIndex++) {
      const mrtClass = publication.mrtClasses[mrtIndex]!;
      const depthMeta = obtainDepthRasterClass(mrtClass.rasterClass);
      const mrtShader = nativePacketMrtShader(mrtClass, banks.length, mrtRasterCaps);
      const mrtLayouts = mrtShader.groups.map((entries) =>
        this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries })
      );
      const mrtInputs = this.allocate(
        "HW Scheme 2B MRT frame inputs",
        Math.max(16, mrtClass.program.inputCount * 16),
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      device.queue.writeBuffer(mrtInputs, 0, mrtClass.frameInputs);
      const group1StaticEntries: GPUBindGroupEntry[] = [];
      if (mrtClass.wind) {
        const wind = this.globalWindOwner.bindings;
        group1StaticEntries.push(
          { binding: 1, resource: { buffer: wind.uniformBuffer } },
          { binding: 2, resource: wind.textureView },
          { binding: 3, resource: wind.sampler }
        );
      }
      if (mrtClass.wind || mrtClass.foliageOptics) {
        group1StaticEntries.push({ binding: 4, resource: { buffer: this.scene.instances } });
      }
      const needsPhysicalSun = mrtClass.surfaceWeather && mrtClass.physicalSun;
      const needsSurfaceWeather = mrtClass.surfaceWeather;
      const needsFoliageOptics = mrtClass.foliageOptics;
      const needsClosurePool = mrtClass.tier === "extended-sparse";
      const group1Static =
        !needsPhysicalSun && !needsSurfaceWeather && !needsFoliageOptics && !needsClosurePool
          ? device.createBindGroup({ layout: mrtLayouts[1]!, entries: group1StaticEntries })
          : undefined;
      const group2 = device.createBindGroup({
        layout: mrtLayouts[2]!,
        entries: [
          { binding: 0, resource: { buffer: publication.data } },
          { binding: 4, resource: { buffer: mrtInputs } }
        ]
      });
      const group3 = device.createBindGroup({ layout: mrtLayouts[3]!, entries: mrtClass.materialEntries });
      const sharedWindMrtGroup0 =
        mrtClass.wind && windMrtGroup0Layout
          ? device.createBindGroup({ layout: windMrtGroup0Layout, entries: indexedGroup0Entries })
          : undefined;
      const hasVtFeedback = (mrtClass.program.vtFeedbackSlots?.length ?? 0) > 0;
      for (let side = 0; side < 2; side++) {
        if ((mrtClass.sides & (1 << side)) === 0) continue;
        const bin = this.#visBinCount + mrtIndex * 2 + side;
        if (routeConstantWords) {
          routeConstantWords.set([mrtClass.rasterClass, bin, mrtIndex, 0], routeCursor * strideWords);
        }
        routeCursor++;
        const depthGroup0 = depthMeta.sharedGroup0!;
        const cullMode: GPUCullMode = side ? "none" : "back";
        depthIdRoutes.push({
          pipeline: this.graphics.render_pipelines.requirePrepared(
            nativePacketDepthIdPipelineDescriptor(depthMeta.depthIdShader, cullMode)
          ),
          groups: [depthGroup0, ...depthMeta.common],
          bin
        });
        const mrtPipeline = this.graphics.render_pipelines.requirePrepared(
          nativePacketMrtPipelineDescriptor(mrtShader, cullMode, publication.hasConstExtMrt)
        );
        const mrtRoute: MrtRoute = {
          pipeline: mrtPipeline,
          bin,
          group0Layout: mrtLayouts[0]!,
          group0BaseEntries: indexedGroup0Entries,
          group3,
          group1Layout: mrtLayouts[1]!,
          group1StaticEntries,
          group1Static,
          needsPhysicalSun,
          needsSurfaceWeather,
          needsFoliageOptics,
          needsClosurePool,
          group2
        };
        fastMrtRoutes.push(mrtRoute);
        if (hasVtFeedback && universalVtFbShader && universalVtFbGroups) {
          const vtFbPipeline = mrtClass.masked
            ? (universalVtFbMaskedPipeline ??= this.graphics.render_pipelines.requirePrepared(
                nativePacketVtFeedbackPipelineDescriptor(universalVtFbShader, "none", true)
              ))
            : (universalVtFbOpaquePipeline ??= this.graphics.render_pipelines.requirePrepared(
                nativePacketVtFeedbackPipelineDescriptor(universalVtFbShader, "none", false)
              ));
          const vtFbRoute: Route = {
            pipeline: vtFbPipeline,
            groups: universalVtFbGroups,
            bin
          };
          if (mrtClass.masked) {
            vtFeedbackMaskedRoutes.push(vtFbRoute);
          } else {
            vtFeedbackOpaqueRoutes.push(vtFbRoute);
          }
        }
        if (mrtClass.wind && windMrtShader && sharedWindMrtGroup0) {
          const windPipeline = this.graphics.render_pipelines.requirePrepared(
            nativeWindVelocityPipelineDescriptor(windMrtShader, cullMode)
          );
          windVelocityRoutes.push({ pipeline: windPipeline, group0: sharedWindMrtGroup0, bin, indexed: true });
        }
      }
    }

    const vtFeedbackRoutes = [...vtFeedbackOpaqueRoutes, ...vtFeedbackMaskedRoutes];

    if (routeConstants && routeConstantWords) {
      device.queue.writeBuffer(routeConstants, 0, routeConstantWords);
    }
    const bakeBundle = (
      label: string,
      colorFormats: GPUTextureFormat[],
      list: readonly Route[],
      indexed: boolean
    ): readonly GPURenderBundle[] | null => {
      if (
        typeof device.createRenderBundleEncoder !== "function" ||
        list.length === 0 ||
        (!indexed && useImmediateRoute)
      ) {
        return null;
      }
      const bundle = device.createRenderBundleEncoder({
        label,
        colorFormats,
        depthStencilFormat: "depth32float"
      });
      if (indexed && this.#hwIndices) {
        bundle.setIndexBuffer(this.#hwIndices, "uint32");
      }
      for (const route of list) {
        bundle.setPipeline(route.pipeline);
        route.groups.forEach((group, index) => bundle.setBindGroup(index, group));
        const byteOffset =
          (VIEW_GEOMETRY_BIN_HEADER_WORDS + route.bin * VIEW_GEOMETRY_BIN_WORDS + VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) *
          4;
        if (indexed) {
          bundle.drawIndexedIndirect(this.binControl, byteOffset);
        } else {
          bundle.drawIndirect(this.binControl, byteOffset);
        }
      }
      return Object.freeze([bundle.finish()]);
    };
    const bundles = bakeBundle(
      "Geometry/HW instanced visibility bundle",
      ["rg32uint", NATIVE_TEMPORAL_IDENTITY_FORMAT],
      routes,
      false
    );
    const depthIdBundles = bakeBundle(
      "Geometry/Scheme 2B Depth+ID+VisMarker prepass bundle",
      ["rg32uint", NATIVE_TEMPORAL_IDENTITY_FORMAT],
      depthIdRoutes,
      this.#hwIndices !== undefined
    );
    const vtFeedbackBundles = bakeBundle(
      "Geometry/HW 1/8 VT Feedback bundle",
      ["rgba32uint"],
      vtFeedbackRoutes,
      this.#hwIndices !== undefined
    );
    return {
      routes,
      bundles,
      depthIdRoutes,
      depthIdBundles,
      fastMrtRoutes,
      vtFeedbackRoutes,
      vtFeedbackBundles,
      windVelocityRoutes,
      windVelocityGroup1Layout
    };
  }

  private ensureSwTarget(command: GPUCommandContext, vpW: number, vpH: number): void {
    const specA = this.#pack.capabilities.atomicVec2uMinMax;
    const tilesX = Math.ceil(vpW / 8);
    const tilesY = Math.ceil(vpH / 8);
    const tileCount = tilesX * tilesY;
    const paddedPixels = tileCount * 64;
    const dirtyVec4Count = Math.max(1, Math.ceil(tileCount / 128));
    const dirtyBytes = dirtyVec4Count * 16;
    const neededBytes = specA ? paddedPixels * 8 : paddedPixels * 8 + dirtyBytes;
    const current = this.#swTarget;
    const currentDirty = this.#swDirtyTiles;
    const currentAlloc = this.#swTargetAllocation;
    const dirtyFits = !specA || (currentDirty !== undefined && currentDirty.size >= dirtyBytes && currentDirty.size <= dirtyBytes * 2);
    if (current && currentAlloc && current.size >= neededBytes && current.size <= neededBytes * 2 && dirtyFits) {
      const dimsChanged = currentAlloc.tilesX !== tilesX || currentAlloc.tilesY !== tilesY;
      this.#swTargetPaddedPixels = paddedPixels;
      this.#swTargetClearGroups = dirtyVec4Count;
      if (dimsChanged || this.#swNeedsResizeClear) {
        command.gpu_encoder.clearBuffer(current, 0, current.size);
        if (currentDirty) {
          command.gpu_encoder.clearBuffer(currentDirty, 0, currentDirty.size);
        }
        currentAlloc.tilesX = tilesX;
        currentAlloc.tilesY = tilesY;
        this.#swNeedsResizeClear = true;
        command.observeSubmission({
          submitted: () => {
            this.#swNeedsResizeClear = false;
          },
          aborted: () => {},
          failed: () => {}
        });
      }
      return;
    }
    const previousAllocation = this.#swTargetAllocation;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const next = this.allocate("View SW micro-tri 8x8 tiled target", neededBytes, storage);
    this.#buffers.pop();
    const handle = this.#handles.pop()!;
    const releaseBudget = this.#releaseBudgets.pop()!;
    let nextDirty: GPUBuffer | undefined;
    let dirtyHandle: ResourceHandle | undefined;
    let releaseDirtyBudget: (() => void) | undefined;
    if (specA) {
      nextDirty = this.allocate("View SW micro-tri 8x8 dirty tiles", dirtyBytes, storage);
      this.#buffers.pop();
      dirtyHandle = this.#handles.pop()!;
      releaseDirtyBudget = this.#releaseBudgets.pop()!;
    }
    const allocation = {
      buffer: next,
      dirtyBuffer: nextDirty,
      tilesX,
      tilesY,
      owners: new Set<ViewGeometryExecution>([this]),
      release: () => {
        next.destroy();
        this.graphics.resource_accounting.destroyed(handle);
        releaseBudget();
        if (nextDirty && dirtyHandle && releaseDirtyBudget) {
          nextDirty.destroy();
          this.graphics.resource_accounting.destroyed(dirtyHandle);
          releaseDirtyBudget();
        }
      }
    };
    if (this.#swSurviving === undefined) {
      this.#swSurvivingCapacity = specA ? 0 : SW_SURVIVING_TRI_DEFAULT_CAPACITY;
      this.#swSurviving = this.allocate(
        specA ? "View SW surviving header stub" : "View Spec B SwSurvivingTri32B queue",
        specA ? 16 : 16 + this.#swSurvivingCapacity * SW_SURVIVING_TRI_BYTES,
        storage
      );
    }
    this.#swTargetAllocation = allocation;
    this.#swTarget = next;
    this.#swDirtyTiles = nextDirty;
    this.#swTargetPaddedPixels = paddedPixels;
    this.#swTargetClearGroups = dirtyVec4Count;
    this.#swNeedsResizeClear = false;
    this.rebuildSwStaticBindGroups();
    if (previousAllocation) {
      previousAllocation.owners.delete(this);
      if (previousAllocation.owners.size === 0) {
        command.destroyAfterGpuDone({ destroy: () => previousAllocation.release() });
      }
    }
  }

  private rebuildSwStaticBindGroups(): void {
    const device = this.graphics.device;
    const specA = this.#pack.capabilities.atomicVec2uMinMax;
    const target = this.#swTarget;
    const surviving = this.#swSurviving;
    const dirty = this.#swDirtyTiles;
    if (!target || !surviving || (specA && !dirty)) {
      return;
    }
    this.#swRasterGroups = new WeakMap();
    const clearEntries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.#swSettings } },
      { binding: 1, resource: { buffer: target } },
      { binding: 2, resource: { buffer: surviving } }
    ];
    if (specA) {
      clearEntries.push({ binding: 3, resource: { buffer: dirty! } });
    }
    this.#swClearGroup = device.createBindGroup({
      layout: this.#pack.swClearLayout,
      entries: clearEntries
    });
    const mergeEntries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.#swSettings } },
      { binding: 1, resource: { buffer: this.swClusters } },
      { binding: 2, resource: { buffer: target } }
    ];
    if (specA) {
      mergeEntries.push({ binding: 3, resource: { buffer: dirty! } });
    }
    this.#swMergeGroup = device.createBindGroup({
      layout: this.#pack.swMergeLayout,
      entries: mergeEntries
    });
    if (!specA) {
      this.#swPrepareVis32Group = device.createBindGroup({
        layout: this.#pack.swPrepareVis32Layout!,
        entries: [
          { binding: 0, resource: { buffer: this.#swSettings } },
          { binding: 2, resource: { buffer: this.binControl } },
          { binding: 7, resource: { buffer: surviving } }
        ]
      });
      this.#swVis32Group = device.createBindGroup({
        layout: this.#pack.swVis32Layout!,
        entries: [
          { binding: 0, resource: { buffer: this.#swSettings } },
          { binding: 6, resource: { buffer: target } },
          { binding: 7, resource: { buffer: surviving } }
        ]
      });
    }
  }

  private obtainSwRasterBindGroup(depthView: GPUTextureView): GPUBindGroup {
    let group = this.#swRasterGroups.get(depthView);
    if (!group) {
      const specA = this.#pack.capabilities.atomicVec2uMinMax;
      const banks = this.runtime.virtualGeometry!.banks;
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: this.#swSettings } },
        { binding: 1, resource: { buffer: this.swClusters } },
        { binding: 2, resource: { buffer: this.binControl } },
        { binding: 3, resource: { buffer: this.resident } },
        { binding: 4, resource: { buffer: this.instances } },
        { binding: 5, resource: depthView },
        { binding: 6, resource: { buffer: this.#swTarget! } },
        { binding: 7, resource: { buffer: specA ? this.#swDirtyTiles! : this.#swSurviving! } }
      ];
      const firstBank = 8;
      for (let i = 0; i < banks.length; i++) {
        entries.push({ binding: firstBank + i, resource: { buffer: banks[i]! } });
      }
      group = this.graphics.device.createBindGroup({
        layout: this.#pack.swRasterLayout,
        entries
      });
      this.#swRasterGroups.set(depthView, group);
    }
    return group;
  }

  begin(command: GPUCommandContext, frame: ViewGeometryFrame): void {
    if (this.#destroyed || frame.generation < 1 || frame.generation >= 0xffffffff)
      throw new Error("Invalid View geometry frame lifetime");
    const actualViewportHeight = frame.viewportHeight ?? frame.hierarchyView.viewportHeight;
    if (!Number.isFinite(frame.viewportWidth) || frame.viewportWidth < 1) {
      throw new RangeError("View geometry requires its actual viewport width");
    }
    if (!Number.isFinite(actualViewportHeight) || actualViewportHeight < 1) {
      throw new RangeError("View geometry requires its actual viewport height");
    }
    this.transparent?.begin(command, {
      ...frame,
      sse: 0,
      previousHzb: null,
      requiredFlags: GPU_INSTANCE_FLAGS.Transparent,
      excludedFlags: 0
    });
    this.configureTraversal(command, frame);
    const shadowMode = frame.shadowTiles !== undefined;
    const isShadowView = !this.raster && this.role === "opaque";
    const impostorActive =
      this.raster &&
      !shadowMode &&
      this.role === "opaque" &&
      frame.hierarchyView.kind === "perspective" &&
      (frame.impostorSwitchPixels ?? 0) > 0 &&
      frame.impostorPass !== undefined &&
      this.graphics.impostorAtlas.hasLayers;
    this.#impostorActiveThisFrame = impostorActive;
    const instanceGroups = this.ensureCullResources(command, frame, impostorActive);
    this.#frame = frame;
    this.#currentGeneration = frame.generation;
    this.#selectedEncoder = undefined;
    this.#selectedGeneration = 0;
    this.#selectedRouted = false;
    this.#packetEncoder = undefined;
    this.#packetGeneration = 0;
    this.#feedbackEncoder = undefined;
    this.#feedbackGeneration = 0;
    const encoder = command.gpu_encoder,
      device = this.graphics.device;
    const maxGroupsPerDim = Number(device.limits.maxComputeWorkgroupsPerDimension);
    const words = this.#controlWords;
    words.fill(0);
    words[2] = frame.generation;
    device.queue.writeBuffer(this.refs, 0, words);
    if (this.raster && this.role === "opaque") {
      encoder.clearBuffer(
        this.#seeds,
        64 + this.#rejectBaseWord * 4,
        Math.ceil(Math.max(1, this.#batches.length) / 4) * 16
      );
    }
    const maskWords = (this.#demandMask.size - 16) / 4;
    const coneEnabled = frame.coneEnabled ?? (frame.hierarchyView.kind === "perspective");
    const view = packHierarchyViewUniform(
      frame.hierarchyView,
      frame.sse,
      this.scene.highWaterCount,
      Math.max(1, this.runtime.instanceCount),
      1,
      true,
      maxGroupsPerDim,
      {
        viewportWidth: frame.lodViewportWidth ?? frame.viewportWidth,
        coneEnabled,
        peripherySseBoost: shadowMode ? 0 : Math.max(0, frame.peripherySseBoost ?? 0),
        pageDemandFlags: frame.demandFlags ?? 0x1ffff,
        pageDemandMaskWordCount: maskWords
      }
    );
    device.queue.writeBuffer(this.#view, 0, view);
    this.#shadowFlag[0] = Number(frame.shadowTiles !== undefined);
    device.queue.writeBuffer(this.#view, HIERARCHICAL_VIEW_OFFSETS.orthographic + 12, this.#shadowFlag);
    // SSE must use this frame's projective transform. Prediction has its own
    // frozen previous transform in SelectionSettings; it cannot supply LOD.
    encoder.copyBufferToBuffer(this.camera, 384, this.#view, HIERARCHICAL_VIEW_OFFSETS.worldToClip, 64);

    const requiredFlags = (frame.requiredFlags ?? 0) >>> 0;
    const excludedFlags = (frame.excludedFlags ?? GPU_INSTANCE_FLAGS.Transparent) >>> 0;
    const slotCapacity = this.#visibleSlotsCapacity;
    const windPad = shadowMode ? 0 : Math.max(0, frame.windMaxDisplacement ?? 0);
    const directSmallGroups =
      instanceGroups.groupCount > 0 &&
      instanceGroups.groupCount <= 64 &&
      !(frame.workGate && isShadowView);
    this.#cullWords[0] = instanceGroups.groupCount;
    this.#cullWords[1] = Math.max(this.scene.highWaterCount, instanceGroups.highWater);
    this.#cullWords[2] = maxGroupsPerDim;
    this.#cullWords[3] =
      (shadowMode ? 2 : 0) | (impostorActive ? 4 : 0) | (directSmallGroups ? 8 : 0);
    this.#cullWords[4] = requiredFlags;
    this.#cullWords[5] = excludedFlags;
    this.#cullWords[6] = this.#visibleGroupsCapacity;
    this.#cullWords[7] = slotCapacity;
    this.#cullFloats[8] = windPad;
    this.#cullFloats[9] =
      (this.raster && !shadowMode && this.role === "opaque" && frame.hierarchyView.kind === "perspective") || shadowMode
        ? Math.max(0, frame.minInstancePixels ?? 0)
        : 0;
    this.#cullFloats[10] = impostorActive ? frame.impostorSwitchPixels! : 0;
    this.#cullFloats[11] = impostorActive ? (frame.impostorHysteresis ?? 0.15) : 0;
    device.queue.writeBuffer(this.#cullSettings, 0, this.#cullWords);

    // Delta-driven temporal identity rev_table update (Main Opaque only; 0 dispatches on static frames).
    let revStampCount = 0;
    let revStampBindGroup: GPUBindGroup | undefined;
    let revHalfIndex = -1;
    let prevRevHalfRevision = -1;
    let prevRevHalfBuffer: GPUBuffer | undefined;
    let prevRevHalfEpoch = -1;
    let prevRevHalfMaterials: GPUBuffer | undefined;
    if (this.raster && this.role === "opaque" && frame.temporalRevs !== undefined && frame.temporalRevs.capacity > 0) {
      const revs = frame.temporalRevs;
      revHalfIndex = revs.currBase === 0 ? 0 : 1;
      prevRevHalfRevision = this.#revHalfSyncedRevision[revHalfIndex]!;
      prevRevHalfBuffer = this.#revHalfSyncedBuffer[revHalfIndex];
      prevRevHalfEpoch = this.#revHalfSyncedEpoch[revHalfIndex]!;
      prevRevHalfMaterials = this.#revHalfSyncedMaterials[revHalfIndex];
      const materialData = this.runtime.nativeMaterials!.publication.data;
      const qb = this.graphics.gpu_scene.queryBindings(command);
      const sameTarget =
        prevRevHalfBuffer === revs.buffer &&
        prevRevHalfEpoch === qb.resourceEpoch &&
        prevRevHalfMaterials === materialData &&
        prevRevHalfRevision >= 0;
      let deltaHandled = false;
      if (sameTarget) {
        const delta = this.graphics.gpu_scene.changesSince(prevRevHalfRevision, command);
        if (delta.kind === "ok" && !delta.entries.some((e) => e.kind === "structural")) {
          deltaHandled = true;
          if (delta.entries.length > 0) {
            const seen = new Set<number>();
            let write = 0;
            const deltaBuf = this.ensureRevDeltaSlotsBuffer(delta.entries.length, command);
            for (let i = 0; i < delta.entries.length; i++) {
              const physSlot = delta.entries[i]!.physicalSlot;
              if (!seen.has(physSlot)) {
                seen.add(physSlot);
                this.#revDeltaUpload[write++] = physSlot;
              }
            }
            if (write > 0) {
              command.writeBuffer(deltaBuf, 0, this.#revDeltaUpload.buffer, 0, write * 4);
              revStampCount = write;
              revStampBindGroup = this.obtainRevBindGroup(deltaBuf, revs.buffer, false);
            }
          }
          this.#revHalfSyncedRevision[revHalfIndex] = delta.toRevision;
        }
      }
      if (!deltaHandled) {
        const domain = this.graphics.gpu_scene.domain(this.runtime.instanceHandle);
        if (domain.count > 0) {
          revStampCount = domain.count;
          revStampBindGroup = this.obtainRevBindGroup(domain.activeSlots, revs.buffer, true);
        }
        this.#revHalfSyncedRevision[revHalfIndex] = this.graphics.gpu_scene.changesSince(0, command).toRevision;
        this.#revHalfSyncedBuffer[revHalfIndex] = revs.buffer;
        this.#revHalfSyncedEpoch[revHalfIndex] = qb.resourceEpoch;
        this.#revHalfSyncedMaterials[revHalfIndex] = materialData;
      }
      if (revStampCount > 0) {
        this.#instanceWords[0] = revStampCount >>> 0;
        this.#instanceWords[1] = 0;
        this.#instanceWords[2] = revs.capacity >>> 0;
        this.#instanceWords[3] = revs.currBase >>> 0;
        device.queue.writeBuffer(this.#instanceSettings, 0, this.#instanceWords);
      }
    }
    if (this.raster) {
      const vpW = Math.min(65535, Math.max(1, Math.round(frame.viewportWidth)));
      const vpH = Math.min(65535, Math.max(1, Math.round(actualViewportHeight)));
      const packedViewport = (vpW | (vpH << 16)) >>> 0;
      const enable2b =
        this.role === "opaque" && frame.scheme2b?.enable === true && this.hasScheme2BMrtRoutes;
      const hasDenseNaniteMesh =
        this.plan.clusterBound >= 16384 && this.#batches.some((batch) => batch.maxDepth >= 4);
      const allowSw = this.role === "opaque" && vpW >= 1 && vpH >= 1 && hasDenseNaniteMesh;
      this.#allowSwThisFrame = allowSw;
      if (allowSw) {
        this.ensureSwTarget(command, vpW, vpH);
      }
      const tileCapacity = Math.ceil(vpW / 8) * Math.ceil(vpH / 8);
      const [tilesX, tilesY] = nativeExecutionDispatch(tileCapacity, maxGroupsPerDim);
      const routeFlags =
        (enable2b ? 1 : 0) |
        (allowSw ? 2 : 0) |
        (this.#pack.capabilities.indirectFirstInstance ? 4 : 0);
      this.#routeHeadWords[0] = this.capacity.refs;
      this.#routeHeadWords[1] = this.capacity.bins;
      this.#routeHeadWords[2] = maxGroupsPerDim;
      this.#routeHeadWords[3] = this.#instanceGeneration;
      this.#routeHeadWords[4] = vpW;
      this.#routeHeadWords[5] = vpH;
      this.#routeHeadWords[6] = allowSw ? this.#swTargetClearGroups : 0;
      this.#routeHeadWords[7] = routeFlags;
      device.queue.writeBuffer(this.#routeSettings, 0, this.#routeHeadWords);
      encoder.copyBufferToBuffer(this.camera, 384, this.#routeSettings, 32, 64);
      this.#routeScheme2bWords[0] = this.#visBinCount;
      this.#routeScheme2bWords[1] = tilesX;
      this.#routeScheme2bWords[2] = tilesY;
      this.#routeScheme2bWords[3] = enable2b ? this.#hwIndexTriCapacity : 0;
      device.queue.writeBuffer(this.#routeSettings, 96, this.#routeScheme2bWords);
      if (this.#hasExtendedSparseMrtRoutes) {
        const preTilesX = Math.ceil(vpW / 8);
        const preTilesY = Math.ceil(vpH / 8);
        this.#closurePreAllocTilesX = preTilesX;
        this.#closurePreAllocTilesY = preTilesY;
        this.#closurePreAllocWords[0] = vpW;
        this.#closurePreAllocWords[1] = vpH;
        this.#closurePreAllocWords[2] = preTilesX;
        this.#closurePreAllocWords[3] = preTilesY;
        device.queue.writeBuffer(this.#closurePreAllocSettings, 0, this.#closurePreAllocWords);
      } else {
        this.#closurePreAllocTilesX = 0;
        this.#closurePreAllocTilesY = 0;
      }
      // Recovery route settings: disable SW raster on small recovery batches to skip a 2nd 16 MiB SW clear + fullscreen merge.
      this.#routeHeadWords[6] = 0;
      this.#routeHeadWords[7] = routeFlags & ~2;
      device.queue.writeBuffer(this.#routeSettingsRecovery, 0, this.#routeHeadWords);
      encoder.copyBufferToBuffer(this.camera, 384, this.#routeSettingsRecovery, 32, 64);
      device.queue.writeBuffer(this.#routeSettingsRecovery, 96, this.#routeScheme2bWords);
      if (allowSw) {
        encoder.copyBufferToBuffer(this.camera, 384, this.#swSettings, 0, 64);
        this.#swParamWords[0] = vpW;
        this.#swParamWords[1] = vpH;
        this.#swParamWords[2] = Math.ceil(vpW / 8);
        this.#swParamWords[3] = this.#swTargetPaddedPixels;
        this.#swParamWords[4] = this.capacity.refs;
        this.#swParamWords[5] = this.#swSurvivingCapacity;
        this.#swParamWords[6] = maxGroupsPerDim;
        this.#swParamWords[7] = 0;
        device.queue.writeBuffer(this.#swSettings, 64, this.#swParamWords);
      }
      // Zero micro-tri auto-skip dispatch args once per frame; any Main or Recovery batch
      // with sw_count > 0 || vis_hw_count > 0 writes non-zero microTiles & microDense args.
      encoder.clearBuffer(
        this.#dispatchArguments,
        VIEW_GEOMETRY_DISPATCH_OFFSETS.microTiles,
        VIEW_GEOMETRY_DISPATCH_BYTES - VIEW_GEOMETRY_DISPATCH_OFFSETS.microTiles
      );
      encoder.copyBufferToBuffer(this.camera, 384, this.#rasterView, 0, 64);
      encoder.copyBufferToBuffer(this.camera, 128, this.#rasterView, 64, 64);
      encoder.copyBufferToBuffer(this.camera, 240, this.#rasterView, 128, 12);
      this.#rasterViewportWord[0] = packedViewport;
      device.queue.writeBuffer(this.#rasterView, 140, this.#rasterViewportWord);
      this.#rasterPayloadFloats[0] = frame.scheme2b?.mipBias ?? 0;
      this.#rasterPayloadWords[1] = 0;
      this.#rasterPayloadWords[2] = frame.coverageFrameIndex ?? 0;
      this.#rasterPayloadWords[3] = Number(frame.coverageTemporal ?? false);
      device.queue.writeBuffer(this.#rasterView, 144, this.#rasterPayloadWords);
      this.#mrtParamFloats[0] = frame.scheme2b?.mipBias ?? 0;
      this.#mrtParamWords[1] = (frame.scheme2b?.frameIndex ?? 0) >>> 0;
      this.#mrtParamWords[2] = (frame.scheme2b?.lightingMode ?? 0) >>> 0;
      this.#mrtParamWords[3] = Number(!!frame.scheme2b?.temporalActive) >>> 0;
      device.queue.writeBuffer(this.#rasterView, 160, this.#mrtParamWords);
      if (this.#vtFeedbackRoutes.length > 0) {
        const fbW = Math.max(1, Math.ceil(vpW / 8));
        const fbH = Math.max(1, Math.ceil(vpH / 8));
        const frameIdx = (frame.scheme2b?.frameIndex ?? 0) >>> 0;
        // S2 fix: Align Halton feedback cycle (16 frames) inside VT holdWindow (16/24 frames)
        // to eliminate 64-frame vs 12/24-frame blurry-mip thrashing.
        const haltonSlot = (frameIdx & 15) + 1;
        const hx = haltonRadicalInverse(haltonSlot, 2) - 0.5;
        const hy = haltonRadicalInverse(haltonSlot, 3) - 0.5;
        encoder.copyBufferToBuffer(this.camera, 384, this.#vtFeedbackView, 0, 64);
        this.#vtFeedbackParamFloats[0] = (hx * 2) / fbW;
        this.#vtFeedbackParamFloats[1] = (-hy * 2) / fbH;
        this.#vtFeedbackParamFloats[2] = Math.log2(fbW / vpW) + (frame.scheme2b?.mipBias ?? 0);
        this.#vtFeedbackParamFloats[3] = 0;
        this.#vtFeedbackParamWords[4] = fbW;
        this.#vtFeedbackParamWords[5] = fbH;
        this.#vtFeedbackParamWords[6] = frameIdx;
        this.#vtFeedbackParamWords[7] = 0;
        device.queue.writeBuffer(this.#vtFeedbackView, 64, this.#vtFeedbackParamWords);
      }
    }
    const settings = this.#settingsView;
    const singleBatch = this.#batches.length === 1;
    // Static-camera HZB recovery fast path: after >= 2 settled frames with identical unjittered VP,
    // unchanged scene/streaming/viewport/SSE revisions, and zero dynamic velocity or wind pad,
    // Phase 1 previous-HZB occlusion is already exact, so skip Phase 3 recovery dispatches + 4 RenderPasses.
    const vp = frame.worldToClipMatrix;
    let canSkipRecovery = false;
    if (
      this.raster &&
      this.role === "opaque" &&
      !shadowMode &&
      frame.previousHzb !== null &&
      frame.staticHzbEligible === true &&
      frame.geometryCoverageRevision !== undefined &&
      (frame.windMaxDisplacement ?? 0) === 0 &&
      vp !== undefined &&
      vp.length >= 16 &&
      frame.sceneContentRevision !== undefined
    ) {
      const staticKey =
        `${frame.sceneContentRevision}|${frame.geometryCoverageRevision}|${frame.streamingContentRevision ?? 0}|` +
        `${frame.viewportWidth}|${actualViewportHeight}|${frame.lodViewportWidth ?? frame.viewportWidth}|${frame.hierarchyView.viewportHeight}|${frame.sse}|` +
        `${frame.previousHzb.width}x${frame.previousHzb.height}x${frame.previousHzb.mipLevelCount}|` +
        `${this.#rolesRevision}|${this.plan.clusterBound}|${this.#batches.length}`;
      let sameCamera = this.#hasPrevUnjitteredVp && staticKey === this.#prevStaticSceneKey;
      if (sameCamera) {
        for (let lane = 0; lane < 16; lane++) {
          // Compare the actual f32 projection, not an arbitrary camera epsilon.
          if (Math.fround(vp[lane] ?? 0) !== Math.fround(this.#prevUnjitteredVp[lane]!)) {
            sameCamera = false;
            break;
          }
        }
      }
      if (sameCamera) {
        this.#staticHzbSettledFrames = Math.min(this.#staticHzbSettledFrames + 1, 8);
        canSkipRecovery = this.#staticHzbSettledFrames >= 2;
      } else {
        this.#staticHzbSettledFrames = 0;
        this.#prevStaticSceneKey = staticKey;
        for (let lane = 0; lane < 16; lane++) {
          this.#prevUnjitteredVp[lane] = vp[lane] ?? 0;
        }
        this.#hasPrevUnjitteredVp = true;
      }
    } else {
      this.#staticHzbSettledFrames = 0;
      this.#hasPrevUnjitteredVp = false;
      this.#prevStaticSceneKey = "";
    }
    this.#skipRecoveryThisFrame = canSkipRecovery;
    for (let index = 0; index < this.#batches.length; index++) {
      const batch = this.#batches[index]!;
      const batchFilter = singleBatch ? 0xffffffff : index;
      for (let mode = 0; mode < 2; mode++) {
        const at = index * 512 + mode * 256;
        settings.setUint32(at, batchFilter, true);
        settings.setUint32(at + 4, this.#visibleSlotsCapacity, true);
        settings.setUint32(at + 8, this.capacity.refs, true);
        settings.setUint32(at + 12, mode, true);
        settings.setUint32(at + 16, batch.rejectionWords, true);
        settings.setUint32(at + 20, batch.rejectionCapacity, true);
        settings.setUint32(at + 24, batch.countWord, true);
        const hzbMode =
          frame.previousHzb !== null && batch.rejectionCapacity !== 0
            ? canSkipRecovery
              ? 2
              : 1
            : 0;
        settings.setUint32(at + 28, hzbMode, true);
        settings.setUint32(at + 32, this.#instanceGeneration, true);
        settings.setUint32(at + 36, frame.requiredFlags ?? 0, true);
        settings.setUint32(at + 40, frame.excludedFlags ?? GPU_INSTANCE_FLAGS.Transparent, true);
        settings.setUint32(at + 44, frame.feedbackFrame, true);
        const previous = frame.previousHzb?.worldToClipMatrix;
        for (let lane = 0; lane < 16; lane++)
          settings.setFloat32(at + 48 + lane * 4, previous?.[lane] ?? Number(lane % 5 === 0), true);
        settings.setUint32(at + 112, this.#nodeCapacity, true);
        settings.setFloat32(at + 116, windPad, true);
        settings.setUint32(at + 120, this.#frontierWord, true);
        settings.setUint32(at + 124, maxGroupsPerDim, true);
        settings.setUint32(at + 128, this.#slotBatchWord, true);
        settings.setUint32(at + 132, this.#slotBatchCount, true);
        settings.setUint32(at + 136, this.#rejectBaseWord, true);
        settings.setUint32(at + 140, 0, true);
      }
    }
    device.queue.writeBuffer(this.#settings, 0, this.#settingsBytes);
    this.demand.watchAbort(command);
    this.demand.begin(encoder);

    if (!directSmallGroups) {
      encoder.clearBuffer(this.#visibleGroups, 0, 4);
    }
    encoder.clearBuffer(this.#visibleSlots, 0, 4);
    if (impostorActive) {
      encoder.clearBuffer(this.#impostorSlots, 0, 4);
    }
    encoder.clearBuffer(this.#visibleBitmap, 0, this.#visibleBitmapWords * 4);

    if (instanceGroups.groupCount > 0 || revStampCount > 0) {
      const passLabel = isShadowView
        ? "Geometry/shadow pre-cull"
        : this.role === "transparent"
          ? "Geometry/transparent pre-cull"
          : "Geometry/main pre-cull";
      const pass = beginNativeComputePass(encoder, 245, {
        label: passLabel
      });
      if (instanceGroups.groupCount > 0) {
        if (directSmallGroups) {
          pass.setPipeline(
            (isShadowView || shadowMode ? this.#pack.cullInstancesShadow : this.#pack.cullInstances).requirePrepared()
          );
          pass.setBindGroup(0, this.#cullInstanceBindGroup!);
          pass.dispatchWorkgroups(instanceGroups.groupCount);
        } else {
          const groupWorkgroups = Math.ceil(instanceGroups.groupCount / 64);
          const gate=frame.workGate&&isShadowView?workGatePipelines.get(device):undefined;
          if(gate?.pipeline.isPrepared&&frame.workGate){
            const cache=(this.#workGateBindGroups??=new WeakMap());
            let group=cache.get(frame.workGate);
            if(!group){group=device.createBindGroup({layout:gate.layout,entries:[
              {binding:0,resource:{buffer:this.#cullSettings}},
              {binding:1,resource:{buffer:frame.workGate}},
              {binding:2,resource:{buffer:this.#cullDispatch}}
            ]});cache.set(frame.workGate,group);}
            pass.setPipeline(gate.pipeline.requirePrepared());pass.setBindGroup(0,group);pass.dispatchWorkgroups(1);
            pass.setPipeline(this.#pack.cullGroups.requirePrepared());pass.setBindGroup(0,this.#cullGroupBindGroup!);
            pass.dispatchWorkgroupsIndirect(this.#cullDispatch,16);
          }else{
            pass.setPipeline(this.#pack.cullGroups.requirePrepared());
            pass.setBindGroup(0,this.#cullGroupBindGroup!);
            pass.dispatchWorkgroups(Math.min(groupWorkgroups,maxGroupsPerDim),Math.ceil(groupWorkgroups/maxGroupsPerDim));
          }
          pass.setPipeline(this.#pack.prepareCullInstances.requirePrepared());
          pass.setBindGroup(0, this.#cullPrepareBindGroup!);
          pass.dispatchWorkgroups(1);
          pass.setPipeline(
            (isShadowView || shadowMode ? this.#pack.cullInstancesShadow : this.#pack.cullInstances).requirePrepared()
          );
          pass.setBindGroup(0, this.#cullInstanceBindGroup!);
          pass.dispatchWorkgroupsIndirect(this.#cullDispatch, 0);
        }
      }
      if (revStampCount > 0 && revStampBindGroup !== undefined) {
        const revGroups = Math.ceil(revStampCount / 64);
        pass.setPipeline(this.#pack.instanceRevs.requirePrepared());
        pass.setBindGroup(0, revStampBindGroup);
        pass.dispatchWorkgroups(
          Math.min(revGroups, maxGroupsPerDim),
          Math.ceil(revGroups / maxGroupsPerDim)
        );
      }
      pass.end();

      if (impostorActive && instanceGroups.groupCount > 0) {
        frame.impostorPass!.encodePrepareIndirect(encoder, {
          visibleImpostors: this.#impostorSlots,
          indirectArgs: this.#impostorDrawArgs!,
          nextBitmap: this.#impostorBitmaps![this.#impostorReadIndex ^ 1]!,
          maxInstances: this.#impostorSlotsCapacity,
          bitmapWords: this.#impostorBitmapWords
        });
      }
    } else if (impostorActive) {
      encoder.clearBuffer(this.#impostorDrawArgs!, 0, 20);
      encoder.clearBuffer(
        this.#impostorBitmaps![this.#impostorReadIndex ^ 1]!,
        0,
        this.#impostorBitmapWords * 4
      );
    }
    command.observeSubmission({
      submitted: (completion) => {
        this.#lastCompletion = completion;
        if (impostorActive) {
          this.#impostorReadIndex ^= 1;
        }
      },
      aborted: () => {
        this.#frame = undefined;
        this.#currentGeneration = 0;
        this.#selectedEncoder = undefined;
        this.#selectedGeneration = 0;
        this.#selectedRouted = false;
        this.#packetEncoder = undefined;
        this.#packetGeneration = 0;
        this.#impostorActiveThisFrame = false;
        this.#staticHzbSettledFrames = 0;
        this.#hasPrevUnjitteredVp=false;this.#prevStaticSceneKey="";
        this.#skipRecoveryThisFrame = false;
        if (revHalfIndex >= 0) {
          this.#revHalfSyncedRevision[revHalfIndex] = prevRevHalfRevision;
          this.#revHalfSyncedBuffer[revHalfIndex] = prevRevHalfBuffer;
          this.#revHalfSyncedEpoch[revHalfIndex] = prevRevHalfEpoch;
          this.#revHalfSyncedMaterials[revHalfIndex] = prevRevHalfMaterials;
        }
      },
      failed: () => {}
    });
  }

  encode(
    command: GPUCommandContext,
    visibility: GPUTextureView,
    depth: GPUTextureView,
    recovery = false,
    currentHzb?: GPUTextureView,
    instanceId?: GPUTextureView,
    windVelocity?: Readonly<{
      target: GPUTextureView;
      temporalView: GPUBuffer;
      clearFirst: boolean;
    }>,
    scheme2b?: ViewGeometryScheme2BOptions
  ): void {
    if (!this.raster)
      throw new Error("Light-view geometry must be consumed through its bounded selection batches");
    if (!instanceId) {
      throw new Error("View geometry raster requires the r32uint instance_id_tex target");
    }
    if (recovery && this.#skipRecoveryThisFrame) {
      return;
    }
    const scheme2bActive = scheme2b !== undefined && this.hasScheme2BMrtRoutes;
    let first = !recovery;
    let windFirst = windVelocity?.clearFirst === true;
    let rt2NeedsClear = scheme2b?.clearRt2 === true;
    let vtFbFirst = true;
    const windGroup1 =
      windVelocity !== undefined &&
      this.#windVelocityRoutes.length > 0 &&
      this.#windVelocityGroup1Layout !== undefined
        ? this.obtainWindVelocityGroup1(windVelocity.temporalView)
        : undefined;
    const useImmediateRoute =
      !this.#pack.capabilities.indirectFirstInstance && this.#pack.capabilities.immediateData;
    const drawIndirectBin = (pass: GPURenderPassEncoder, bin: number): void => {
      if (useImmediateRoute) {
        this.#immediateRouteWords[0] = 0;
        this.#immediateRouteWords[1] = bin;
        this.#immediateRouteWords[2] = 0;
        this.#immediateRouteWords[3] = 0;
        (pass as GPURenderPassEncoder & { setImmediates(offset: number, data: Uint32Array): void }).setImmediates(
          0,
          this.#immediateRouteWords
        );
      }
      pass.drawIndirect(
        this.binControl,
        (VIEW_GEOMETRY_BIN_HEADER_WORDS + bin * VIEW_GEOMETRY_BIN_WORDS + VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) * 4
      );
    };
    const encodeRouteList = (
      pass: GPURenderPassEncoder,
      bundles: readonly GPURenderBundle[] | null,
      list: readonly Route[],
      indexed = false
    ): void => {
      if (bundles) {
        for (const route of list) {
          noteProductionPipelineExecuted(this.graphics.device, route.pipeline);
        }
        pass.executeBundles(bundles);
      } else {
        if (indexed && this.#hwIndices) {
          pass.setIndexBuffer(this.#hwIndices, "uint32");
        }
        for (const route of list) {
          noteProductionPipelineExecuted(this.graphics.device, route.pipeline);
          pass.setPipeline(route.pipeline);
          route.groups.forEach((group, index) => pass.setBindGroup(index, group));
          if (indexed) {
            pass.drawIndexedIndirect(
              this.binControl,
              (VIEW_GEOMETRY_BIN_HEADER_WORDS + route.bin * VIEW_GEOMETRY_BIN_WORDS + VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) *
                4
            );
          } else {
            drawIndirectBin(pass, route.bin);
          }
        }
      }
    };
    const resolveMrtGroup1 = (route: MrtRoute, opts: ViewGeometryScheme2BOptions): GPUBindGroup => {
      if (route.group1Static) {
        return route.group1Static;
      }
      const entries: GPUBindGroupEntry[] = [...route.group1StaticEntries];
      if (route.needsPhysicalSun) {
        if (!opts.physicalSunBuffer) {
          throw new Error("Scheme 2B MRT surface weather requires physicalSunBuffer");
        }
        entries.push({ binding: 12, resource: { buffer: opts.physicalSunBuffer } });
      }
      if (route.needsSurfaceWeather) {
        entries.push(
          {
            binding: NATIVE_SURFACE_WEATHER_UNIFORM_BINDING,
            resource: { buffer: opts.surfaceWeatherUniform ?? opts.neutralSurfaceWeatherUniform }
          },
          {
            binding: NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
            resource: {
              buffer: opts.precipitationOcclusionPacked ?? opts.neutralSurfaceWeatherOcclusion
            }
          }
        );
      }
      if (route.needsFoliageOptics) {
        entries.push({
          binding: NATIVE_CANOPY_VOLUME_BINDING,
          resource: { buffer: opts.canopyVolumeBuffer ?? opts.neutralCanopyVolume }
        });
      }
      if (route.needsClosurePool) {
        entries.push(
          {
            binding: NATIVE_MRT_CLOSURE_POOL_BINDING,
            resource: { buffer: opts.mrt.closurePoolBuffer }
          },
          {
            binding: NATIVE_MRT_CLOSURE_CTRL_BINDING,
            resource: { buffer: opts.mrt.closureCtrlBuffer }
          },
          { binding: SSSR_LOBE_FRAGMENT_BINDING, resource: opts.mrt.reflectionLobesView }
        );
      }
      return this.#mrtBindGroups.create(this.graphics.device, { layout: route.group1Layout, entries });
    };
    const resolveMrtGroup0 = (route: MrtRoute, vis: GPUTextureView): GPUBindGroup =>
      this.#mrtBindGroups.create(this.graphics.device, {
        layout: route.group0Layout,
        entries: [...route.group0BaseEntries, { binding: 1, resource: vis }]
      });
    const encodeFastMrtList = (
      pass: GPURenderPassEncoder,
      list: readonly MrtRoute[],
      opts: ViewGeometryScheme2BOptions,
      vis: GPUTextureView
    ): void => {
      const device = this.graphics.device;
      if (typeof device.createRenderBundleEncoder === "function" && this.#hwIndices && list.length > 0) {
        const sun = opts.physicalSunBuffer;
        const weather = opts.surfaceWeatherUniform ?? opts.neutralSurfaceWeatherUniform;
        const occlusion = opts.precipitationOcclusionPacked ?? opts.neutralSurfaceWeatherOcclusion;
        const canopy = opts.canopyVolumeBuffer ?? opts.neutralCanopyVolume;
        const closurePool = opts.mrt.closurePoolBuffer;
        const closureCtrl = opts.mrt.closureCtrlBuffer;
        const reflectionLobesView = opts.mrt.reflectionLobesView;
        const cached = this.#fastMrtBundleCache;
        let bundles =
          cached &&
          cached.visibility === vis &&
          cached.sun === sun &&
          cached.weather === weather &&
          cached.occlusion === occlusion &&
          cached.canopy === canopy &&
          cached.closurePool === closurePool &&
          cached.closureCtrl === closureCtrl &&
          cached.reflectionLobesView === reflectionLobesView
            ? cached.bundles
            : undefined;
        if (!bundles) {
          const colorFormats: GPUTextureFormat[] = this.#hasConstExtMrtRoutes
            ? ["rgba8unorm", "rgba8unorm", "rg32uint", "r32uint"]
            : ["rgba8unorm", "rgba8unorm", "rg32uint"];
          const bundle = device.createRenderBundleEncoder({
            label: "Geometry/Scheme 2B Fast HW MRT bundle",
            colorFormats,
            depthStencilFormat: "depth32float",
            depthReadOnly: true
          });
          bundle.setIndexBuffer(this.#hwIndices, "uint32");
          for (const route of list) {
            const group0 = resolveMrtGroup0(route, vis);
            const group1 = resolveMrtGroup1(route, opts);
            bundle.setPipeline(route.pipeline);
            bundle.setBindGroup(0, group0);
            bundle.setBindGroup(1, group1);
            bundle.setBindGroup(2, route.group2);
            bundle.setBindGroup(3, route.group3);
            bundle.drawIndexedIndirect(
              this.binControl,
              (VIEW_GEOMETRY_BIN_HEADER_WORDS + route.bin * VIEW_GEOMETRY_BIN_WORDS + VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) *
                4
            );
          }
          bundles = Object.freeze([bundle.finish()]);
          this.#fastMrtBundleCache = {
            visibility: vis,
            sun,
            weather,
            occlusion,
            canopy,
            closurePool,
            closureCtrl,
            reflectionLobesView,
            bundles
          };
        }
        for (const route of list) {
          noteProductionPipelineExecuted(this.graphics.device, route.pipeline);
        }
        pass.executeBundles(bundles);
        return;
      }
      if (this.#hwIndices) {
        pass.setIndexBuffer(this.#hwIndices, "uint32");
      }
      for (const route of list) {
        const group0 = resolveMrtGroup0(route, vis);
        const group1 = resolveMrtGroup1(route, opts);
        noteProductionPipelineExecuted(this.graphics.device, route.pipeline);
        pass.setPipeline(route.pipeline);
        pass.setBindGroup(0, group0);
        pass.setBindGroup(1, group1);
        pass.setBindGroup(2, route.group2);
        pass.setBindGroup(3, route.group3);
        pass.drawIndexedIndirect(
          this.binControl,
          (VIEW_GEOMETRY_BIN_HEADER_WORDS + route.bin * VIEW_GEOMETRY_BIN_WORDS + VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) *
            4
        );
      }
    };
    this.selectBatches(
      command,
      () => {
        const encoder = command.gpu_encoder;
        // Render Pass 1: HW Large-Tri Depth+ID Prepass + HW VisBuffer (merged into 1 pass!).
        // On Recovery, closer HW triangles overwrite stale Pass-1 SW VisibilityKey with MRT-flagged key + instance_id.
        const hwPass = beginNativeRenderPass(encoder, scheme2bActive ? 363 : 255, {
          label: scheme2bActive
            ? first
              ? "Geometry/HW Depth+ID & VisBuffer"
              : "Geometry/HW Depth+ID & VisBuffer recovery"
            : "Geometry/HW instanced visibility",
          colorAttachments: [
            {
              view: visibility,
              loadOp: first ? "clear" : "load",
              storeOp: "store",
              clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 }
            },
            {
              view: instanceId,
              loadOp: first ? "clear" : "load",
              storeOp: "store",
              clearValue: { r: NATIVE_TEMPORAL_SKY_SENTINEL, g: 0, b: 0, a: 0 }
            }
          ],
          depthStencilAttachment: {
            view: depth,
            depthLoadOp: first ? "clear" : "load",
            depthStoreOp: "store",
            depthClearValue: 0
          }
        });
        if (scheme2bActive) {
          encodeRouteList(hwPass, this.#depthIdBundles, this.#depthIdRoutes, this.#hwIndices !== undefined);
        }
        encodeRouteList(hwPass, this.#rasterBundles, this.#routes, false);
        hwPass.end();

        // Compute Pass + Render Pass 2: Main-Viewport SW Micro-Tri Compute Raster (free Early-Z vs HW depth) + Fullscreen SW Merge.
        // Skipped on Recovery (allowSw=false in #routeSettingsRecovery) so Recovery pays 0 extra 16 MiB clear + 0 extra fullscreen merge.
        if (!recovery && this.#allowSwThisFrame && this.#swTarget && this.#swClearGroup && this.#swMergeGroup) {
          this.encodeSwRasterAndMerge(encoder, visibility, depth, instanceId);
        }

        if (scheme2bActive) {
          scheme2b.initializeReflectionLobes(encoder);
          // Step 1b: 8x8 Dual-Bitmap POPC Pre-Allocation for Scheme 2B Extended-Sparse HW MRT (0 Pass when no extended MRT routes).
          if (
            !recovery &&
            this.#hasExtendedSparseMrtRoutes &&
            scheme2b.mrt.closurePool !== null &&
            scheme2b.mrt.closureCtrl !== null &&
            this.#closurePreAllocTilesX > 0 &&
            this.#closurePreAllocTilesY > 0
          ) {
            encoder.clearBuffer(scheme2b.mrt.closureCtrl, 0, 16);
            encoder.clearBuffer(
              scheme2b.mrt.closureCtrl,
              SPARSE_CLOSURE_CTRL_META_WORDS * 4,
              scheme2b.mrt.closurePoolPlan.ctrlHeadClearBytes
            );
            encoder.clearBuffer(
              scheme2b.mrt.closurePool,
              SPARSE_CLOSURE_POOL_META_BYTES,
              scheme2b.mrt.closurePoolPlan.headerClearBytes
            );
            scheme2b.onClosureCleared?.();
            const preAllocGroup = this.#mrtBindGroups.create(this.graphics.device, {
              layout: this.#pack.closurePreAllocLayout,
              entries: [
                { binding: 0, resource: { buffer: this.#closurePreAllocSettings } },
                { binding: 1, resource: visibility },
                { binding: 2, resource: { buffer: this.instances } },
                { binding: 3, resource: { buffer: this.#rasterDirectory } },
                { binding: 4, resource: { buffer: scheme2b.mrt.closurePoolBuffer } },
                { binding: 5, resource: { buffer: scheme2b.mrt.closureCtrlBuffer } }
              ]
            });
            const preAllocPass = beginNativeComputePass(encoder, 376, {
              label: "Geometry/2B TileClosurePreAlloc"
            });
            preAllocPass.setPipeline(this.#pack.closurePreAlloc.requirePrepared());
            preAllocPass.setBindGroup(0, preAllocGroup);
            preAllocPass.dispatchWorkgroups(this.#closurePreAllocTilesX, this.#closurePreAllocTilesY, 1);
            preAllocPass.end();
          }
          // Step 2a: Fast + Extended-Sparse HW Large-Tri MRT (strictly 16 B RT0..RT2 <= 32 B Core WebGPU, RT3 = 0 B,
          // depth ==, 0 overdraw Early-Z; Extended-Sparse writes lock-free POPC Slab 1/2 into SparseTileClosurePool).
          if (this.#fastMrtRoutes.length > 0) {
            const clearRt2Now = rt2NeedsClear;
            // All deferred RT0/RT1 consumers gate on RT2's 7-bit epoch (deferred_is_valid_pixel);
            // skipping per-frame uncompressed 16.6 MiB clear when !clearRt2Now saves ~0.10-0.12 ms on TU117!
            const fastColorAttachments: GPURenderPassColorAttachment[] = [
              {
                view: scheme2b.mrt.rt0View,
                loadOp: clearRt2Now ? "clear" : "load",
                storeOp: "store",
                clearValue: { r: 0, g: 0, b: 0, a: 0 }
              },
              {
                view: scheme2b.mrt.rt1View,
                loadOp: clearRt2Now ? "clear" : "load",
                storeOp: "store",
                clearValue: { r: 0, g: 0, b: 0, a: 0 }
              },
              {
                view: scheme2b.mrt.rt2View,
                loadOp: clearRt2Now ? "clear" : "load",
                storeOp: "store",
                clearValue: { r: 0, g: 0, b: 0, a: 0 }
              }
            ];
            if (this.#hasConstExtMrtRoutes) {
              if (scheme2b.mrt.rt3AuxView === null) {
                throw new Error("ConstExtFastMrt requires RT3_AUX view on DeferredGbufSet");
              }
              fastColorAttachments.push({
                view: scheme2b.mrt.rt3AuxView,
                loadOp: clearRt2Now ? "clear" : "load",
                storeOp: "store",
                clearValue: { r: 0, g: 0, b: 0, a: 0 }
              });
            }
            const fastPass = beginNativeRenderPass(encoder, 364, {
              label: "Geometry/Scheme 2B Fast HW MRT",
              colorAttachments: fastColorAttachments,
              depthStencilAttachment: { view: depth, depthReadOnly: true }
            });
            encodeFastMrtList(fastPass, this.#fastMrtRoutes, scheme2b, visibility);
            fastPass.end();
            if (clearRt2Now) {
              rt2NeedsClear = false;
              scheme2b.onRt2Cleared?.();
            }
          }
          // Step 2b (Scope 365 Extended HW MRT) is RETIRED by Card G.3: authored extended materials
          // flow via Ext-Via-Vis -> MicroVisAttrInterpolate -> NativeSurface -> 8x8 Sparse Closure Pool.
          // Step 2c: 1/8-Resolution UAV-Free Hardware VT Feedback (0 Group 3 textures, 0 fragment UAVs).
          // Skip redundant 2nd feedback RenderPass during HZB recovery; recovered objects receive feedback on next frame's Phase 1.
          if (!recovery && scheme2b.vtFeedbackTarget && this.#vtFeedbackRoutes.length > 0) {
            const clearVtFb = scheme2b.vtFeedbackTarget.clearFirst && vtFbFirst;
            const vtFbPass = beginNativeRenderPass(encoder, 371, {
              label: "Geometry/HW 1/8 VT Feedback",
              colorAttachments: [
                {
                  view: scheme2b.vtFeedbackTarget.idsView,
                  loadOp: clearVtFb ? "clear" : "load",
                  storeOp: "store",
                  clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0xffffffff, a: 0xffffffff }
                }
              ],
              depthStencilAttachment: {
                view: scheme2b.vtFeedbackTarget.depthView,
                depthLoadOp: clearVtFb ? "clear" : "load",
                depthStoreOp: "store",
                depthClearValue: 0.0
              }
            });
            encodeRouteList(vtFbPass, this.#vtFeedbackBundles, this.#vtFeedbackRoutes, this.#hwIndices !== undefined);
            vtFbPass.end();
            vtFbFirst = false;
          }
        }
        if (windVelocity !== undefined && windGroup1 !== undefined) {
          const windPass = beginNativeRenderPass(encoder, 366, {
            label: "Geometry/sparse wind dynamic velocity",
            colorAttachments: [
              {
                view: windVelocity.target,
                loadOp: windFirst ? "clear" : "load",
                storeOp: "store",
                clearValue: { r: 0, g: 0, b: 0, a: 0 }
              }
            ],
            depthStencilAttachment: {
              view: depth,
              depthReadOnly: true
            }
          });
          for (const route of this.#windVelocityRoutes) {
            windPass.setPipeline(route.pipeline);
            windPass.setBindGroup(0, route.group0);
            windPass.setBindGroup(1, windGroup1);
            if (route.indexed && this.#hwIndices) {
              windPass.setIndexBuffer(this.#hwIndices, "uint32");
              windPass.drawIndexedIndirect(
                this.binControl,
                (VIEW_GEOMETRY_BIN_HEADER_WORDS + route.bin * VIEW_GEOMETRY_BIN_WORDS + VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) *
                  4
              );
            } else {
              drawIndirectBin(windPass, route.bin);
            }
          }
          windPass.end();
          windFirst = false;
        }
        first = false;
      },
      recovery,
      currentHzb,
      true
    );
    if (first && !recovery) {
      const clearAttachments: GPURenderPassColorAttachment[] = [
        {
          view: visibility,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 }
        },
        {
          view: instanceId,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: NATIVE_TEMPORAL_SKY_SENTINEL, g: 0, b: 0, a: 0 }
        }
      ];
      if (rt2NeedsClear && scheme2b !== undefined) {
        clearAttachments.push({
          view: scheme2b.mrt.rt2View,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 }
        });
        rt2NeedsClear = false;
        scheme2b.onRt2Cleared?.();
      }
      const clear = beginNativeRenderPass(command, 355, {
        label: "Geometry/empty visibility clear",
        colorAttachments: clearAttachments,
        depthStencilAttachment: {
          view: depth,
          depthLoadOp: "clear",
          depthStoreOp: "store",
          depthClearValue: 0
        }
      });
      clear.end();
    }
    if (windVelocity !== undefined && windFirst) {
      const clearWind = beginNativeRenderPass(command, 355, {
        label: "Geometry/empty dynamic velocity clear",
        colorAttachments: [
          {
            view: windVelocity.target,
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0, g: 0, b: 0, a: 0 }
          }
        ]
      });
      clearWind.end();
    }
  }

  private obtainWindVelocityGroup1(temporalView: GPUBuffer): GPUBindGroup {
    let group = this.#windVelocityGroups.get(temporalView);
    if (!group) {
      const wind = this.globalWindOwner.bindings;
      group = this.graphics.device.createBindGroup({
        layout: this.#windVelocityGroup1Layout!,
        entries: [
          { binding: 1, resource: { buffer: wind.uniformBuffer } },
          { binding: 2, resource: wind.textureView },
          { binding: 3, resource: wind.sampler },
          { binding: 4, resource: { buffer: this.scene.instances } },
          { binding: 5, resource: { buffer: temporalView } }
        ]
      });
      this.#windVelocityGroups.set(temporalView, group);
    }
    return group;
  }

  /** Every consumer finishes a batch before the next selection overwrites refs.
   * Final pixels use resident identity; VSM consumes the same compact ABI in its
   * independent light view. Empty worlds still publish one complete batch. */
  selectBatches(
    command: GPUCommandContext,
    consume: (first: boolean) => void,
    recovery = false,
    currentHzb?: GPUTextureView,
    fuseRoute = false,
    gateIndirect?: Readonly<{ readonly buffer: GPUBuffer; readonly offsetBytes: number }>
  ): void {
    const frame = this.#frame;
    if (!frame || this.#destroyed) throw new Error("View geometry is not frozen for this frame");
    const encoder = command.gpu_encoder;
    const cacheableSingleBatch = this.#directRefs || this.#batches.length <= 1;
    if (
      cacheableSingleBatch &&
      this.role === "transparent" &&
      !recovery &&
      this.#selectedEncoder === encoder &&
      this.#selectedGeneration === frame.generation
    ) {
      // A selection-only consumer (VSM transparent receiver demand) may have run first. Its cached refs are
      // valid for this frame, but route + bin were never encoded, so forward packets must still be routed;
      // returning here used to leave every transparent draw count at zero (Separate Translucency invisible
      // whenever VSM was enabled, 2026-12-10 parity baseline P1-4).
      if (fuseRoute && !this.#selectedRouted) {
        const route = beginNativeComputePass(encoder, 247, { label: "Geometry/transparent route after cached selection" });
        this.encodeRouteIntoPass(route, false);
        route.end();
        this.#selectedRouted = true;
      }
      consume(true);
      return;
    }
    const hzb = recovery ? currentHzb : frame.previousHzb?.view;
    const hzbGroup = this.hzbGroup(hzb ?? this.#emptyHzbView);
    let first = true;
    for (const batch of this.#batches) {
      if (recovery && (!frame.previousHzb || batch.rejectionCapacity === 0)) continue;
      const prepGroup = recovery ? batch.prepRecoveryGroup : batch.prepFirstGroup;
      const traverseGroup = recovery ? batch.traverseRecoveryGroup : batch.traverseFirstGroup;
      const selectGroup = recovery ? batch.selectRecoveryGroup : batch.selectFirstGroup;
      const pass = beginNativeComputePass(encoder, recovery ? 248 : 247, {
        label: recovery ? "Geometry/2-level HZB recovery traversal" : "Geometry/2-level first traversal"
      });
      // 2-Level Bounded LDS BVH8 traversal (0 emit_visible_seeds, 0 maxDepth serial loop; L2 0.00ms skipped when empty).
      const encodePrep = (pipe: PreparedComputePipeline) => {
        pass.setBindGroup(0, prepGroup);
        pass.setBindGroup(1, this.#emptyGroup1);
        pass.setBindGroup(2, this.#dispatchGroup);
        pass.setPipeline(pipe.requirePrepared());
        pass.dispatchWorkgroups(1);
      };
      const encodeTrav = (pipe: PreparedComputePipeline) => {
        pass.setBindGroup(0, traverseGroup);
        pass.setBindGroup(1, hzbGroup);
        pass.setPipeline(pipe.requirePrepared());
        pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_DISPATCH_OFFSETS.traversal);
      };
      if (gateIndirect !== undefined) {
        encodePrep(this.#pack.prepareLevel1Empty);
        pass.setBindGroup(0, prepGroup);
        pass.setBindGroup(1, this.#emptyGroup1);
        pass.setBindGroup(2, this.#dispatchGroup);
        pass.setPipeline(this.#pack.prepareLevel1.requirePrepared());
        pass.dispatchWorkgroupsIndirect(gateIndirect.buffer, gateIndirect.offsetBytes);
      } else {
        encodePrep(this.#pack.prepareLevel1);
      }
      encodeTrav(this.#pack.traverseLevel1);
      if (batch.needsLevel2) {
        encodePrep(this.#pack.prepareLevel2);
        encodeTrav(this.#pack.traverseLevel2);
      }
      if (this.#needsSecondLevel2 && batch.maxDepth > 4) {
        encodePrep(this.#pack.prepareLevel2);
        encodeTrav(this.#pack.traverseLevel2);
      }
      if (this.#needsDeepBvhFallback && batch.maxDepth > 12) {
        encodePrep(this.#pack.prepareDeepFallback);
        encodeTrav(this.#pack.traverseDeepFallback);
      }
      encodePrep(this.#pack.prepareSelectGroups);

      pass.setBindGroup(0, selectGroup);
      pass.setBindGroup(1, hzbGroup);
      pass.setPipeline(this.#pack.selectGroups.requirePrepared());
      pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_DISPATCH_OFFSETS.selectGroups);
      if (fuseRoute) {
        this.encodeRouteIntoPass(pass, recovery);
      }
      pass.end();
      consume(first);
      first = false;
    }
    if (cacheableSingleBatch && this.role === "transparent" && !recovery) {
      this.#selectedEncoder = encoder;
      this.#selectedGeneration = frame.generation;
      this.#selectedRouted = fuseRoute && this.#batches.length > 0;
    }
    if (first && !recovery) consume(true);
  }

  /** Consume each exact transparent cluster bin before shared queues are overwritten. */
  encodePackets(command: GPUCommandContext, consume: (first: boolean) => void): void {
    if (this.role !== "transparent") {
      throw new Error("Forward packets require the transparent selection profile");
    }
    const frame = this.#frame;
    const encoder = command.gpu_encoder;
    const cacheableSingleBatch = this.#directRefs || this.#batches.length <= 1;
    if (
      cacheableSingleBatch &&
      frame &&
      this.#packetEncoder === encoder &&
      this.#packetGeneration === frame.generation
    ) {
      consume(true);
      return;
    }
    this.selectBatches(
      command,
      (first) => {
        consume(first);
      },
      false,
      undefined,
      true
    );
    if (cacheableSingleBatch && frame) {
      this.#packetEncoder = encoder;
      this.#packetGeneration = frame.generation;
    }
  }

  /**
   * Publishes delayed page-demand & work-status readbacks for this View role at most once per frame
   * (essential for `role === "transparent"` standalone virtual-geometry glass/translucent assets).
   */
  publishDemandFeedback(
    command: GPUCommandContext,
    streamingRuntime: import("../gpu/GeometryPageStreamingRuntime.js").GeometryPageStreamingRuntimeV1 | undefined,
    frameIndex: number | undefined,
    consumer: object = this,
    world?: object
  ): void {
    if (!streamingRuntime || frameIndex === undefined || this.#destroyed) {
      return;
    }
    const encoder = command.gpu_encoder;
    const gen = this.#currentGeneration;
    if (this.#feedbackEncoder === encoder && this.#feedbackGeneration === gen) {
      return;
    }
    this.#feedbackEncoder = encoder;
    this.#feedbackGeneration = gen;
    if (consumer === this) {
      (this.#ownedDemandRuntimes ??= new Set()).add(streamingRuntime);
    }
    this.demand.encode(encoder, frameIndex);
    streamingRuntime.encodeDemandReadback(command, this.feedback, frameIndex, consumer, world);
    streamingRuntime.encodeWorkStatusReadback(command, this.refs, frameIndex, false, consumer, world);
  }

  private encodeRouteIntoPass(pass: GPUComputePassEncoder, recovery = false): void {
    const prepGroup = recovery ? this.#routePrepRecoveryGroup : this.#routePrepGroup;
    const mainGroup = recovery ? this.#routeRecoveryGroup : this.#routeGroup;
    pass.setBindGroup(0, prepGroup);
    pass.setBindGroup(1, this.#dispatchGroup);
    pass.setPipeline(this.#pack.prepareRoute.requirePrepared());
    pass.dispatchWorkgroups(1);
    pass.setBindGroup(0, mainGroup);
    pass.setPipeline(this.#pack.routeAndBin.requirePrepared());
    pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_DISPATCH_OFFSETS.routeScatter);
    pass.setBindGroup(0, prepGroup);
    pass.setBindGroup(1, this.#dispatchGroup);
    pass.setPipeline(this.#pack.prefixAndFinalize.requirePrepared());
    pass.dispatchWorkgroups(1);
    pass.setBindGroup(0, mainGroup);
    pass.setPipeline(this.#pack.scatterHw.requirePrepared());
    pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_DISPATCH_OFFSETS.routeScatter);
    const hwCullGroup = recovery ? this.#hwCullRecoveryGroup : this.#hwCullGroup;
    if (hwCullGroup) {
      pass.setPipeline(this.#pack.hwCull.requirePrepared());
      pass.setBindGroup(0, hwCullGroup);
      pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_DISPATCH_OFFSETS.hwCull);
    }
  }

  private encodeSwRasterAndMerge(
    encoder: GPUCommandEncoder,
    visibility: GPUTextureView,
    depth: GPUTextureView,
    instanceId: GPUTextureView
  ): void {
    const swRasterGroup = this.obtainSwRasterBindGroup(depth);
    const computePass = beginNativeComputePass(encoder, 251, {
      label: this.#pack.capabilities.atomicVec2uMinMax
        ? "Geometry/SW micro-tri raster (Spec A 64-bit)"
        : "Geometry/SW micro-tri raster (Spec B 32-bit 2-pass)"
    });
    computePass.setPipeline(this.#pack.swClear.requirePrepared());
    computePass.setBindGroup(0, this.#swClearGroup!);
    computePass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_DISPATCH_OFFSETS.swClear);

    computePass.setPipeline(this.#pack.swRaster.requirePrepared());
    computePass.setBindGroup(0, swRasterGroup);
    computePass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_DISPATCH_OFFSETS.swRaster);

    if (!this.#pack.capabilities.atomicVec2uMinMax) {
      computePass.setPipeline(this.#pack.swPrepareVis32!.requirePrepared());
      computePass.setBindGroup(0, this.#swPrepareVis32Group!);
      computePass.setBindGroup(1, this.#dispatchGroup);
      computePass.dispatchWorkgroups(1);

      computePass.setPipeline(this.#pack.swVis32!.requirePrepared());
      computePass.setBindGroup(0, this.#swVis32Group!);
      computePass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_DISPATCH_OFFSETS.swVis32);

      computePass.setPipeline(this.#pack.swOverflow32!.requirePrepared());
      computePass.setBindGroup(0, swRasterGroup);
      computePass.dispatchWorkgroupsIndirect(
        this.#dispatchArguments,
        VIEW_GEOMETRY_DISPATCH_OFFSETS.swOverflow32
      );
    }
    computePass.end();

    const mergePass = beginNativeRenderPass(encoder, 252, {
      label: "Geometry/SW micro-tri merge",
      colorAttachments: [
        { view: visibility, loadOp: "load", storeOp: "store" },
        { view: instanceId, loadOp: "load", storeOp: "store" }
      ],
      depthStencilAttachment: {
        view: depth,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    mergePass.setPipeline(this.graphics.render_pipelines.requirePrepared(this.#pack.swMergeDescriptor));
    mergePass.setBindGroup(0, this.#swMergeGroup!);
    mergePass.drawIndirect(this.binControl, VIEW_GEOMETRY_SW_MERGE_DRAW_BYTE_OFFSET);
    mergePass.end();
  }

  private hzbGroup(hzb: GPUTextureView): GPUBindGroup {
    const shadowTiles = this.#frame?.shadowTiles ?? this.#emptyShadowTiles;
    let roles = this.#hzbGroups.get(hzb);
    if (!roles) {
      roles = new WeakMap();
      this.#hzbGroups.set(hzb, roles);
    }
    let group = roles.get(shadowTiles);
    if (!group) {
      group = this.graphics.device.createBindGroup({
        layout: this.#pack.hzbLayout,
        entries: [
          { binding: 0, resource: hzb },
          { binding: 1, resource: { buffer: this.#demandActive } },
          { binding: 2, resource: { buffer: this.#demandMask } },
          { binding: 3, resource: { buffer: shadowTiles } }
        ]
      });
      roles.set(shadowTiles, group);
    }
    return group;
  }

  retire(completion = this.#lastCompletion): Promise<void> {
    return completion.then(
      () => this.destroy(),
      () => this.destroy()
    );
  }
  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.transparent?.destroy();
    if (this.#ownedDemandRuntimes) {
      for (const runtime of this.#ownedDemandRuntimes) {
        runtime.releaseDemandContext(this);
      }
      this.#ownedDemandRuntimes.clear();
    }
    this.#frame = undefined;
    for (const buffer of this.#buffers) buffer.destroy();
    for (const handle of this.#handles) this.graphics.resource_accounting.destroyed(handle);
    for (const releaseBudget of this.#releaseBudgets) releaseBudget();
    // Pending growth retirement callbacks may settle after device loss. Forget
    // already released buffers so those callbacks cannot release credit twice.
    this.#buffers.length = 0;
    this.#handles.length = 0;
    this.#releaseBudgets.length = 0;
    if (this.#swTargetAllocation) {
      this.#swTargetAllocation.owners.delete(this);
      if (this.#swTargetAllocation.owners.size === 0) this.#swTargetAllocation.release();
    }
    this.#swTargetAllocation = undefined;
    this.#swTarget = undefined;
    this.#swDirtyTiles = undefined;
    this.#swRasterGroups = new WeakMap();
    this.#batches = [];
    this.#mrtBindGroups.clear();
    this.#emptyHzb?.destroy();
  }
}

const transparentDemandTokens = new WeakMap<object, object>();

/** Stable per-view streaming demand consumer token for companion transparent geometry execution. */
export function transparentDemandContext(demandContext: object | undefined): object | undefined {
  if (demandContext === undefined) return undefined;
  let token = transparentDemandTokens.get(demandContext);
  if (token === undefined) {
    token = {};
    transparentDemandTokens.set(demandContext, token);
  }
  return token;
}

/** Returns an existing transparent demand consumer token without allocating one. */
export function peekTransparentDemandContext(demandContext: object | undefined): object | undefined {
  return demandContext === undefined ? undefined : transparentDemandTokens.get(demandContext);
}
