import {
  nativePacketDepthIdPipelineDescriptor,
  nativePacketMrtPipelineDescriptor,
  nativePacketPipelineDescriptor,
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
import { nativeExecutionDispatch } from "./surface/NativeExecutionBins.js";
import type { DeferredGbufSet } from "./surface/NativeSurface.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GpuSceneBindings } from "../gpu/GpuScene.js";
import type { GpuNativeMaterialPublication } from "../gpu/GpuNativeMaterialPublication.js";
import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import type { ResourceHandle } from "../gpu/ResourceAccounting.js";
import { GPU_FRAME_INSTANCE_STRIDE } from "../gpu/GpuFrameInstanceAbi.js";
import { activeGeometryBankCount } from "../gpu/GeometryProductBytePool.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_OFFSETS,
  GPU_INSTANCE_RECORD_STRIDE
} from "../gpu/GpuInstanceAbi.js";
import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import { GeometryDemandSnapshot, prepareGeometryDemandSnapshot } from "../gpu/GeometryDemandSnapshot.js";
import type { GeometryTraversalAsset } from "../assets/geometry-product/GeometryControlIndex.js";
import {
  geometryTraversalClusterUpperBound,
  geometryTraversalNodeUpperBound,
  geometryTraversalTriangleUpperBound
} from "./GeometryTraversalPlan.js";
import { GeometryTraversalPlanPages } from "./GeometryTraversalPlanPages.js";
import { packHierarchyViewUniform, HIERARCHICAL_VIEW_OFFSETS } from "./GeometryViewUniform.js";
import {
  viewGeometryCapacity,
  VIEW_GEOMETRY_CONTROL_BYTES,
  VIEW_GEOMETRY_BIN_WORDS,
  VIEW_CLUSTER_REF_BYTES,
  DEFAULT_VIEW_GEOMETRY_MAX_BYTES,
  VIEW_GEOMETRY_NODE_CAPACITY,
  VIEW_GEOMETRY_REF_QUEUE_CAPACITY,
  type ViewGeometryCapacity
} from "../gpu/ViewGeometryAbi.js";
import { viewGeometrySelectionWgsl } from "../shaders/view_geometry_selection.js";
import { viewGeometryPacketWgsl } from "../shaders/view_geometry_packet.js";
import { VIEW_GEOMETRY_INSTANCES_WGSL } from "../shaders/view_geometry_instances.js";
import {
  VIEW_CULL_SETTINGS_BYTES,
  VIEW_CULL_SETTINGS_WORDS,
  VIEW_GEOMETRY_CULL_GROUPS_WGSL,
  VIEW_GEOMETRY_CULL_PREPARE_WGSL,
  VIEW_GEOMETRY_CULL_INSTANCES_WGSL,
  VIEW_GEOMETRY_EMIT_SEEDS_WGSL
} from "../shaders/view_geometry_cull.js";
import {
  nativePacketMrtShader,
  nativePacketVisibilityShader,
  nativeWindVelocityShader
} from "../shaders/native/native_packet_visibility.js";
import { GEOMETRY_PAGE_DEMAND_MAX_RECORD_CAPACITY_V1 } from "../gpu/GeometryPageDemandAbiV1.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../devtools/NativeScopes.js";
import type { OctahedralImpostorPass } from "./foliage/OctahedralImpostorPass.js";
import { SHADOW_TILE_DOMAIN_BYTES } from "../shaders/shadow_tile_domain.js";
import type { GpuInstanceGroupBindings } from "../gpu/GpuInstanceGroups.js";

interface PipelinePack {
  readonly cullGroupsLayout: GPUBindGroupLayout;
  readonly cullPrepareLayout: GPUBindGroupLayout;
  readonly cullInstancesLayout: GPUBindGroupLayout;
  readonly emitSeedsLayout: GPUBindGroupLayout;
  readonly instanceLayout: GPUBindGroupLayout;
  readonly selectionLayout: GPUBindGroupLayout;
  readonly hzbLayout: GPUBindGroupLayout;
  readonly dispatchLayout: GPUBindGroupLayout;
  readonly packetLayout: GPUBindGroupLayout;
  readonly cullGroups: PreparedComputePipeline;
  readonly prepareCullInstances: PreparedComputePipeline;
  readonly prepareSnapshot: PreparedComputePipeline;
  readonly cullInstances: PreparedComputePipeline;
  readonly prepareEmitSeeds: PreparedComputePipeline;
  readonly emitSeeds: PreparedComputePipeline;
  readonly instance: PreparedComputePipeline;
  readonly selection: readonly PreparedComputePipeline[];
  readonly packet: readonly PreparedComputePipeline[];
  readonly ready: Promise<void>;
}
const packs = new WeakMap<GPUDevice, Map<string, PipelinePack>>();
const bankProfile = (device: GPUDevice, explicit?: number) => explicit ?? activeGeometryBankCount(device);
/** Plan inputs per traversal plan page; see GeometryTraversalPlanPages. */
const TRAVERSAL_PLAN_PAGE_INSTANCES = 1024;

const provokingProfile = (device: GPUDevice) => !device.features.has("primitive-index" as GPUFeatureName);

/** Bind group layout entries of every view geometry compute layout for a bank profile. */
export function viewGeometryLayoutEntries(banks: number) {
  const read = (binding: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility: 4,
    buffer: { type: "read-only-storage" }
  });
  const write = (binding: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility: 4,
    buffer: { type: "storage" }
  });
  const uniform = (binding: number, minBindingSize: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility: 4,
    buffer: { type: "uniform", minBindingSize }
  });
  const cullGroups = [uniform(0, 256), uniform(1, VIEW_CULL_SETTINGS_BYTES), read(2), read(3), write(4)];
  const cullPrepare = [uniform(0, VIEW_CULL_SETTINGS_BYTES), read(1), read(2), read(3), write(4)];
  const cullInstances = [
    uniform(0, 256),
    uniform(1, VIEW_CULL_SETTINGS_BYTES),
    read(2),
    read(3),
    read(4),
    read(5),
    read(6),
    write(7),
    write(8),
    write(9)
  ];
  const emitSeeds = [uniform(0, 128), read(1), read(2), read(3), read(4), write(5)];
  const instance = [uniform(0, 16), read(1), read(2), write(3), read(4), write(5)];
  const selection = [
    uniform(0, 256),
    uniform(1, 128),
    read(2),
    read(3),
    read(4),
    write(5),
    write(6),
    write(7),
    read(8)
  ];
  const hzb: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: 4, texture: { sampleType: "unfilterable-float" } },
    write(1),
    write(2),
    read(3)
  ];
  const dispatch = [write(0)];
  const packet = [uniform(0, 112), write(1), read(2), read(3), read(4), write(5), write(6)];
  for (let i = 0; i < banks; i++) packet.push(read(7 + i));
  return {
    cullGroups,
    cullPrepare,
    cullInstances,
    emitSeeds,
    instance,
    selection,
    hzb,
    dispatch,
    packet
  };
}

/** Bind group layout sets used by the view geometry compute pipelines. */
export function viewGeometryPipelineLayoutSets(banks: number) {
  const e = viewGeometryLayoutEntries(banks);
  return [
    [e.cullGroups],
    [e.cullPrepare],
    [e.cullInstances],
    [e.emitSeeds],
    [e.emitSeeds, e.dispatch],
    [e.instance],
    [e.selection, e.hzb],
    [e.selection, e.hzb, e.dispatch],
    [e.packet, e.dispatch],
    [e.packet]
  ];
}

const isStorage = (entry: GPUBindGroupLayoutEntry) =>
  entry.buffer?.type === "storage" || entry.buffer?.type === "read-only-storage";

/** Largest per-stage storage buffer count over all view geometry pipeline layouts. */
export function viewGeometryStorageBuffersPerStage(banks: number) {
  return Math.max(
    ...viewGeometryPipelineLayoutSets(banks).map((set) =>
      set.reduce((sum, entries) => sum + entries.filter(isStorage).length, 0)
    )
  );
}

function pipelinePack(graphics: GraphicsContext, explicitBanks?: number): PipelinePack {
  const device = graphics.device,
    banks = bankProfile(device, explicitBanks),
    provoking = provokingProfile(device);
  let profiles = packs.get(device);
  if (!profiles) packs.set(device, (profiles = new Map()));
  const key = `${banks}/${provoking}`;
  const cached = profiles.get(key);
  if (cached) return cached;
  if (
    device.limits.maxStorageBuffersPerShaderStage < viewGeometryStorageBuffersPerStage(banks) ||
    device.limits.maxBindGroups < 4 ||
    device.limits.maxComputeInvocationsPerWorkgroup < 64 ||
    device.limits.maxComputeWorkgroupStorageSize < 12288
  ) {
    throw new RangeError("View geometry execution exceeds the negotiated device capability profile");
  }
  const entries = viewGeometryLayoutEntries(banks);
  const cullGroupsLayout = device.createBindGroupLayout({ entries: entries.cullGroups });
  const cullPrepareLayout = device.createBindGroupLayout({ entries: entries.cullPrepare });
  const cullInstancesLayout = device.createBindGroupLayout({ entries: entries.cullInstances });
  const emitSeedsLayout = device.createBindGroupLayout({ entries: entries.emitSeeds });
  const instanceLayout = device.createBindGroupLayout({ entries: entries.instance });
  const selectionLayout = device.createBindGroupLayout({ entries: entries.selection });
  const hzbLayout = device.createBindGroupLayout({ entries: entries.hzb });
  const dispatchLayout = device.createBindGroupLayout({ entries: entries.dispatch });
  const packetLayout = device.createBindGroupLayout({ entries: entries.packet });
  const cullGroupsModule = device.createShaderModule({
    code: VIEW_GEOMETRY_CULL_GROUPS_WGSL,
    label: "Geometry/spatial group pre-cull"
  });
  const cullPrepareModule = device.createShaderModule({
    code: VIEW_GEOMETRY_CULL_PREPARE_WGSL,
    label: "Geometry/pre-cull indirect dispatch"
  });
  const cullInstancesModule = device.createShaderModule({
    code: VIEW_GEOMETRY_CULL_INSTANCES_WGSL,
    label: "Geometry/instance pre-cull"
  });
  const emitSeedsModule = device.createShaderModule({
    code: VIEW_GEOMETRY_EMIT_SEEDS_WGSL,
    label: "Geometry/visible root seed emission"
  });
  const instanceModule = device.createShaderModule({
    code: VIEW_GEOMETRY_INSTANCES_WGSL,
    label: "Geometry/frozen instance snapshot"
  });
  const selectionModule = device.createShaderModule({
    code: viewGeometrySelectionWgsl(banks),
    label: "Geometry/certified subtree traversal"
  });
  const packetModule = device.createShaderModule({
    code: viewGeometryPacketWgsl(banks, provoking),
    label: "Geometry/resident indexed pulling"
  });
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
  const prepareSnapshot = compute(
    "Geometry/prepare_snapshot_dispatch",
    cullPrepareModule,
    "prepare_snapshot_dispatch",
    [cullPrepareLayout]
  );
  const cullInstances = compute(
    "Geometry/cull_instances",
    cullInstancesModule,
    "cull_instances",
    [cullInstancesLayout]
  );
  const prepareEmitSeeds = compute(
    "Geometry/prepare_emit_seeds_dispatch",
    emitSeedsModule,
    "prepare_emit_seeds_dispatch",
    [emitSeedsLayout, dispatchLayout]
  );
  const emitSeeds = compute(
    "Geometry/emit_visible_seeds",
    emitSeedsModule,
    "emit_visible_seeds",
    [emitSeedsLayout]
  );
  const instance = compute("Geometry/instance snapshot", instanceModule, "main", [instanceLayout]);
  const selection = [
    "begin_packet_selection",
    "select_nodes",
    "advance_wave",
    "select_groups",
    "finish_traversal",
    "finish_groups"
  ].map((entry) => {
    const layouts = [selectionLayout, hzbLayout];
    if (entry === "begin_packet_selection" || entry === "advance_wave") {
      layouts.push(dispatchLayout);
    }
    return compute(`Geometry/${entry}`, selectionModule, entry, layouts);
  });
  const packet = [
    "prepare_packet_dispatch",
    "count_packet_bins",
    "prefix_packet_bins",
    "emit_indexed_packet",
    "finalize_packet"
  ].map((entry, index) =>
    compute(`Geometry/${entry}`, packetModule, entry,
      index === 0 || index === 4 ? [packetLayout, dispatchLayout] : [packetLayout])
  );
  const ready = Promise.all([
    cullGroups.prepare(),
    prepareCullInstances.prepare(),
    prepareSnapshot.prepare(),
    cullInstances.prepare(),
    prepareEmitSeeds.prepare(),
    emitSeeds.prepare(),
    instance.prepare(),
    ...selection.map((pipeline) => pipeline.prepare()),
    ...packet.map((pipeline) => pipeline.prepare()),
    prepareGeometryDemandSnapshot(device)
  ]).then(() => undefined);
  const result = {
    cullGroupsLayout,
    cullPrepareLayout,
    cullInstancesLayout,
    emitSeedsLayout,
    instanceLayout,
    selectionLayout,
    hzbLayout,
    dispatchLayout,
    packetLayout,
    cullGroups,
    prepareCullInstances,
    prepareSnapshot,
    cullInstances,
    prepareEmitSeeds,
    emitSeeds,
    instance,
    selection,
    packet,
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
  readonly group0: GPUBindGroup;
  readonly group3: GPUBindGroup;
  readonly group1Layout: GPUBindGroupLayout;
  readonly group1StaticEntries: readonly GPUBindGroupEntry[];
  readonly group1Static?: GPUBindGroup;
  readonly needsPhysicalSun: boolean;
  readonly needsSurfaceWeather: boolean;
  readonly needsFoliageOptics: boolean;
  readonly group2Layout: GPUBindGroupLayout;
  readonly group2StaticEntries: readonly GPUBindGroupEntry[];
  readonly group2Static?: GPUBindGroup;
  readonly usesVt: boolean;
}
interface WindVelocityRoute {
  readonly pipeline: GPURenderPipeline;
  readonly group0: GPUBindGroup;
  readonly bin: number;
}
export interface ViewGeometryScheme2BFrame {
  readonly enable: boolean;
  readonly mipBias?: number;
  readonly frameIndex: number;
  readonly lightingMode?: number;
  readonly temporalActive?: boolean;
  readonly vtFeedbackActive?: boolean;
}
export interface ViewGeometryScheme2BOptions {
  readonly mrt: DeferredGbufSet;
  readonly clearRt2: boolean;
  readonly onRt2Cleared?: () => void;
  readonly vtFeedback?: GPUBuffer;
  readonly surfaceWeatherUniform?: GPUBuffer;
  readonly precipitationOcclusionPacked?: GPUBuffer;
  readonly canopyVolumeBuffer?: GPUBuffer | null;
  readonly physicalSunBuffer?: GPUBuffer | null;
  readonly neutralSurfaceWeatherUniform: GPUBuffer;
  readonly neutralSurfaceWeatherOcclusion: GPUBuffer;
  readonly neutralCanopyVolume: GPUBuffer;
}
interface Batch {
  readonly first: number;
  readonly count: number;
  readonly upperBound: number;
  readonly maxDepth: number;
  readonly rejectionWords: number;
  readonly rejectionCapacity: number;
  readonly countWord: number;
  readonly firstGroup: GPUBindGroup;
  readonly recoveryGroup: GPUBindGroup;
  readonly emitGroup: GPUBindGroup;
}

export interface ViewGeometryFrame {
  readonly shadowTiles?: GPUBuffer;
  readonly hierarchyView: GeometryHierarchyView;
  readonly viewportWidth: number;
  readonly worldToClipMatrix?: ArrayLike<number>;
  readonly sse: number;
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
export class ViewGeometryExecution {
  static preparePipelines(graphics: GraphicsContext, banks?: number): Promise<void> {
    return pipelinePack(graphics, banks).ready;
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
  // Instance role membership is recomputed only when the GPU scene or the
  // role's required/excluded flags change (review 10.20: no camera proof).
  #rolesRevision = -1;
  #rolesRequiredFlags = -1;
  #rolesExcludedFlags = -1;
  readonly #nodeCapacity: number;
  readonly #directRefs: boolean;
  readonly #mainForPatch?: ViewGeometryExecution;
  readonly #boundsRevisions = new Map<GeometryTraversalAsset["bounds"], number>();
  #frontierWord = 0;
  #frontierBits = new Uint32Array(0);
  readonly refs: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly resident: GPUBuffer;
  readonly payload: GPUBuffer;
  readonly packetControl: GPUBuffer;
  readonly transparent: ViewGeometryExecution | null;
  readonly #dispatchArguments: GPUBuffer;
  readonly #dispatchGroup: GPUBindGroup;
  readonly demand: GeometryDemandSnapshot;
  readonly feedback: GPUBuffer;
  /** GPU indirect dispatch arguments for micro-tri auto-skip (tilesOffset = 40, denseOffset = 52). */
  get microDispatchArgs(): GPUBuffer {
    return this.#dispatchArguments;
  }
  get hasScheme2BMrtRoutes(): boolean {
    return this.#fastMrtRoutes.length > 0 || this.#extMrtRoutes.length > 0;
  }
  get visBinCount(): number {
    return this.#visBinCount;
  }
  get currentGeneration(): number {
    return this.#currentGeneration;
  }
  get visibleBitmap(): GPUBuffer {
    return this.#visibleBitmap;
  }
  get allocatedBytes(): number {
    return this.#destroyed
      ? 0
      : this.#buffers.reduce((sum, buffer) => sum + buffer.size, 0) +
          (this.#payloadAllocation?.owners.values().next().value === this
            ? this.#payloadAllocation.buffer.size
            : 0) +
          4 +
          (this.transparent?.allocatedBytes ?? 0);
  }
  // One allocation and accounting lease across immutable world publications.
  // Earlier command buffers keep the old execution alive until their fence;
  // queued packet writes are ordered exactly as in an unchanged View.
  #payloadAllocation?: { buffer: GPUBuffer; owners: Set<ViewGeometryExecution>; release: () => void };
  readonly #buffers: GPUBuffer[] = [];
  readonly #handles: ResourceHandle[] = [];
  readonly #releaseBudgets: Array<() => void> = [];
  readonly #pack: PipelinePack;
  readonly #view: GPUBuffer;
  readonly #rasterView: GPUBuffer;
  readonly #cullSettings: GPUBuffer;
  readonly #cullDispatch: GPUBuffer;
  readonly #emptyBitmap: GPUBuffer;
  readonly #dummyInstanceRevs: GPUBuffer;
  #boundInstanceRevs?: GPUBuffer;
  #visibleGroups!: GPUBuffer;
  #visibleGroupsCapacity = 0;
  #visibleSlots!: GPUBuffer;
  #visibleSlotsCapacity = 0;
  #patchSlots!: GPUBuffer;
  #patchSlotsCapacity = 0;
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
  #boundCullShadowTiles?: GPUBuffer;
  #boundMainBitmap?: GPUBuffer;
  #settings!: GPUBuffer;
  #settingsBytes!: Uint8Array<ArrayBuffer>;
  readonly #instanceSettings: GPUBuffer;
  readonly #packetSettings: GPUBuffer;
  #seeds!: GPUBuffer;
  #slotBatch!: GPUBuffer;
  #slotBatchWords = new Uint32Array(0);
  #rejects!: GPUBuffer;
  readonly #demandActive: GPUBuffer;
  readonly #demandMask: GPUBuffer;
  #instanceGroup!: GPUBindGroup;
  readonly #packetGroup: GPUBindGroup;
  readonly #visBinCount: number;
  readonly #routes: readonly Route[];
  readonly #rasterBundles: readonly GPURenderBundle[] | null;
  readonly #depthIdRoutes: readonly Route[];
  readonly #depthIdBundles: readonly GPURenderBundle[] | null;
  readonly #fastMrtRoutes: readonly MrtRoute[];
  readonly #extMrtRoutes: readonly MrtRoute[];
  readonly #mrtBindGroups = new GpuBindGroupCache();
  readonly #windVelocityRoutes: readonly WindVelocityRoute[];
  readonly #windVelocityGroup1Layout?: GPUBindGroupLayout;
  readonly #windVelocityGroups = new WeakMap<GPUBuffer, GPUBindGroup>();
  readonly #controlWords = new Uint32Array(VIEW_GEOMETRY_CONTROL_BYTES / 4);
  readonly #shadowFlag = new Float32Array(1);
  readonly #cullWords = new Uint32Array(VIEW_CULL_SETTINGS_WORDS);
  readonly #cullFloats = new Float32Array(this.#cullWords.buffer);
  readonly #instanceWords = new Uint32Array(4);
  readonly #packetWords = new Uint32Array(8);
  readonly #scheme2bWords = new Uint32Array(4);
  readonly #rasterViewportWord = new Uint32Array(1);
  readonly #rasterPayloadWords = new Uint32Array(4);
  readonly #mrtParamWords = new Uint32Array(4);
  readonly #mrtParamFloats = new Float32Array(this.#mrtParamWords.buffer);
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
  #packetEncoder?: GPUCommandEncoder;
  #packetGeneration = 0;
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
    mainForPatch?: ViewGeometryExecution
  ) {
    const device = graphics.device,
      product = runtime.virtualGeometry;
    if (!product || !runtime.nativeMaterials)
      throw new Error("View geometry requires admitted G5 and native material owners");
    if (mainForPatch !== undefined) {
      if (mainForPatch.camera !== camera) {
        throw new Error("Shadow patch snapshot requires sharing the main view camera buffer");
      }
      if (sharedInstances !== mainForPatch.instances) {
        throw new Error("Shadow patch snapshot requires sharing the main view frame instances buffer");
      }
    }
    this.#mainForPatch = mainForPatch;
    this.#pack = pipelinePack(graphics, product.banks.length);
    this.#pack.cullGroups.requirePrepared();
    this.#pack.prepareCullInstances.requirePrepared();
    this.#pack.prepareSnapshot.requirePrepared();
    this.#pack.cullInstances.requirePrepared();
    this.#pack.prepareEmitSeeds.requirePrepared();
    this.#pack.emitSeeds.requirePrepared();
    this.#pack.instance.requirePrepared();
    this.#pack.selection.forEach((pipeline) => pipeline.requirePrepared());
    this.#pack.packet.forEach((pipeline) => pipeline.requirePrepared());
    const publication = runtime.nativeMaterials.publication;
    this.#visBinCount =
      (role === "transparent"
        ? publication.transparentRoutes.length
        : publication.rasterClasses.length) * 2;
    const mrtBins = raster && role === "opaque" ? publication.mrtClasses.length * 2 : 0;
    const bins = this.#visBinCount + mrtBins;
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
    let potentialTriangles = 0;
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
      this.#planInputs.push({
        ...member,
        asset,
        roleExcluded
      });
      if (!roleMismatch) {
        if (potentialRefs < VIEW_GEOMETRY_REF_QUEUE_CAPACITY) {
          potentialRefs += geometryTraversalClusterUpperBound(asset);
        }
        if (potentialNodes < effectiveMaxNodeCapacity) {
          potentialNodes += geometryTraversalNodeUpperBound(asset);
        }
        potentialTriangles += geometryTraversalTriangleUpperBound(asset);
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
    const maxBufferLimit = Math.min(
      maxPacketBytes,
      Number(device.limits.maxBufferSize),
      Number(device.limits.maxStorageBufferBindingSize)
    );
    const provoking = provokingProfile(device);
    // One packet holds a whole traversal batch (review 10.19): refs follow the
    // traversal queue, and the byte budget bounds only the triangle payload.
    // The GPU reserves that payload from actual pre-cull counts, so no CPU
    // bound splits a batch into windows.
    const triangleBytes = provoking ? 12 : 16;
    const budgetTriangles = Math.floor(maxBufferLimit / triangleBytes);
    if (budgetTriangles < 128 * 128) {
      throw new RangeError("Device cannot fit one complete logical group packet");
    }
    this.capacity = viewGeometryCapacity(
      boundedCapacity(potentialRefs, VIEW_GEOMETRY_REF_QUEUE_CAPACITY),
      bins,
      provoking,
      Math.min(budgetTriangles, potentialTriangles > 0 ? potentialTriangles : Infinity)
    );
    this.#directRefs = potentialRefs <= this.capacity.refs && potentialNodes <= this.#nodeCapacity;
    // Small pages keep a view-envelope rebuild proportional to the instances
    // whose result changed, instead of rebuilding and re-uploading every seed.
    this.plan = new GeometryTraversalPlanPages(
      this.#planInputs,
      this.capacity.refs,
      this.#nodeCapacity,
      TRAVERSAL_PLAN_PAGE_INSTANCES
    );
    try {
      this.resident = product.residentClusters;
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const buffer = (label: string, bytes: number, usage = storage) => this.allocate(label, bytes, usage);
      this.refs = buffer(
        "View compact cluster references and completion",
        VIEW_GEOMETRY_CONTROL_BYTES + this.capacity.refs * VIEW_CLUSTER_REF_BYTES,
        storage | GPUBufferUsage.INDIRECT
      );
      this.instances =
        sharedInstances ??
        buffer(
          "View frozen frame instance records",
          Math.max(1, scene.highWaterCount) * GPU_FRAME_INSTANCE_STRIDE
        );
      const payloadBytes = raster ? this.capacity.payloadBytes : 16;
      const reusable =
        previous &&
        previous.graphics === graphics &&
        previous.camera === camera &&
        previous.raster === raster &&
        !previous.#destroyed
          ? previous.#payloadAllocation
          : undefined;
      if (reusable && reusable.buffer.size >= payloadBytes) {
        reusable.owners.add(this);
        this.#payloadAllocation = reusable;
        this.payload = reusable.buffer;
      } else {
        this.payload = buffer("View reusable indexed packet", payloadBytes, storage | GPUBufferUsage.INDEX);
        // Move this allocation to its single shared lease. Other View buffers
        // remain per-execution, including all feedback/readback identities.
        this.#buffers.pop();
        const handle = this.#handles.pop()!;
        const releaseBudget = this.#releaseBudgets.pop()!;
        const payload = this.payload;
        this.#payloadAllocation = {
          buffer: payload,
          owners: new Set([this]),
          release: () => {
            payload.destroy();
            graphics.resource_accounting.destroyed(handle);
            releaseBudget();
          }
        };
      }
      this.packetControl = buffer(
        "View packet prefix and indexed commands",
        this.capacity.controlBytes,
        storage | GPUBufferUsage.INDIRECT
      );
      // Selection writes these two records in begin/advance dispatches only.
      // Consumer pipeline layouts exclude the writable argument binding.
      // Packet preparation later writes its independent records into the same
      // scratch. Its indirect consumer layouts also exclude writable args.
      this.#dispatchArguments = buffer(
        "View geometry ordered dispatch arguments",
        64,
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
      this.#cullSettings = buffer(
        "View pre-cull settings",
        VIEW_CULL_SETTINGS_BYTES,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#cullDispatch = buffer(
        "View pre-cull indirect dispatch arguments",
        32,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.INDIRECT
      );
      this.#emptyBitmap = buffer("View empty visibility bitmap", 4, GPUBufferUsage.STORAGE);
      this.#dummyInstanceRevs = buffer("View dummy instance revisions", 16, GPUBufferUsage.STORAGE);
      this.#emptyShadowTiles = this.allocate(
        "Geometry/no shadow domain",
        SHADOW_TILE_DOMAIN_BYTES,
        GPUBufferUsage.STORAGE
      );
      this.#instanceSettings = buffer(
        "View instance settings",
        16,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this.#packetSettings = buffer(
        "View packet settings",
        112,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const initialGroups = graphics.gpu_scene.instanceGroups(runtime.instanceHandle);
      this.#visibleGroupsCapacity = Math.max(1, initialGroups.groupCount);
      this.#visibleGroups = buffer(
        "View visible spatial groups",
        4 + this.#visibleGroupsCapacity * 4
      );
      this.#visibleSlotsCapacity = Math.max(1, runtime.instanceCount);
      this.#visibleSlots = buffer(
        "View visible physical instance slots",
        4 + this.#visibleSlotsCapacity * 4
      );
      this.#patchSlotsCapacity = mainForPatch !== undefined ? this.#visibleSlotsCapacity : 1;
      this.#patchSlots = buffer(
        "View offscreen shadow patch slots",
        4 + this.#patchSlotsCapacity * 4
      );
      this.#visibleBitmapWords = Math.max(1, Math.ceil(Math.max(scene.highWaterCount, initialGroups.highWater) / 32));
      this.#visibleBitmap = buffer(
        "View visible physical slot bitmap",
        this.#visibleBitmapWords * 4
      );
      this.rebuildInstanceBindGroup();
      this.configureTraversal();
      const pageCount = Math.max(1, product.pageCount);
      this.#demandActive = buffer("View bounded page demand accumulation", 32 + pageCount * 32);
      this.#demandMask = buffer("View page demand membership mask", 16 + Math.ceil((pageCount * 2) / 32) * 4);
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
      this.#packetGroup = device.createBindGroup({
        layout: this.#pack.packetLayout,
        entries: [
          this.#packetSettings,
          this.refs,
          this.resident,
          this.instances,
          role === "transparent"
            ? publication.transparentDirectory
            : publication.rasterDirectory,
          this.payload,
          this.packetControl,
          ...product.banks
        ].map((value, binding) => ({ binding, resource: { buffer: value } }))
      });
      const builtRoutes =
        raster && role === "opaque"
          ? this.createRoutes(publication, product.banks)
          : {
              routes: [],
              bundles: null,
              depthIdRoutes: [],
              depthIdBundles: null,
              fastMrtRoutes: [],
              extMrtRoutes: [],
              windVelocityRoutes: [],
              windVelocityGroup1Layout: undefined
            };
      this.#routes = builtRoutes.routes;
      this.#rasterBundles = builtRoutes.bundles;
      this.#depthIdRoutes = builtRoutes.depthIdRoutes;
      this.#depthIdBundles = builtRoutes.depthIdBundles;
      this.#fastMrtRoutes = builtRoutes.fastMrtRoutes;
      this.#extMrtRoutes = builtRoutes.extMrtRoutes;
      this.#windVelocityRoutes = builtRoutes.windVelocityRoutes;
      this.#windVelocityGroup1Layout = builtRoutes.windVelocityGroup1Layout;
      this.transparent =
        role === "opaque" && publication.transparentRoutes.length > 0
          ? new ViewGeometryExecution(
              graphics,
              runtime,
              scene,
              camera,
              maxPacketBytes,
              true,
              previous?.transparent ?? undefined,
              "transparent",
              this.instances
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
      const revision = this.graphics.gpu_scene.queryBindings(command).mutationSerial;
      const requiredFlags = (frame!.requiredFlags ?? 0) >>> 0;
      const excludedFlags = (frame!.excludedFlags ?? GPU_INSTANCE_FLAGS.Transparent) >>> 0;
      if (
        revision !== this.#rolesRevision ||
        requiredFlags !== this.#rolesRequiredFlags ||
        excludedFlags !== this.#rolesExcludedFlags
      ) {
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
          }
        }
        this.#rolesRevision = revision;
        this.#rolesRequiredFlags = requiredFlags;
        this.#rolesExcludedFlags = excludedFlags;
        command?.onAborted.addOne(() => {
          this.#rolesRevision = -1;
          this.plan.invalidateAll();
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
    const previousSlotBatch = this.#slotBatch;
    const previousSettings = this.#settings;
    const previousRejects = this.#rejects;
    const previousFrontierWord = this.#frontierWord;
    let frontierChanged = false;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    let hierarchyEnd = 0;
    for (const asset of this.plan.bounds) {
      hierarchyEnd = Math.max(hierarchyEnd, asset.hierarchyRelocation + asset.bounds.queueNodes.length);
    }
    // One bit per Product node, shared across all instances. This is a frozen
    // residency/demand-frontier certificate, never a CPU camera/visibility cut.
    const frontierWords = Math.ceil(hierarchyEnd / 128) * 4;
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
      // Product allocations need not start on a 32-node boundary. Preserve
      // adjacent Products' bits while replacing only this changed range.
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
    // GPU emits Wave 0 root seeds directly from compacted visible_slots[] in
    // O(N_visible), so the task buffer stores only the 3 queues + frontier bits.
    this.#frontierWord = this.#nodeCapacity * 12;
    this.#seeds = replace(
      this.#seeds,
      "View traversal queues and frontier",
      64 + this.#frontierWord * 4 + Math.max(16, frontier.byteLength),
      storage
    );
    if (
      frontier.length &&
      (frontierChanged || previousSeeds !== this.#seeds || previousFrontierWord !== this.#frontierWord)
    ) {
      device.queue.writeBuffer(this.#seeds, 64 + this.#frontierWord * 4, frontier);
    }
    if (this.plan.batches.length > 1) {
      const slotCount = Math.max(1, this.scene.highWaterCount);
      this.#slotBatch = replace(this.#slotBatch, "View multi-batch slot map", slotCount * 4, storage);
      if (planUpdated || previousSlotBatch !== this.#slotBatch) {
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
        device.queue.writeBuffer(this.#slotBatch, 0, this.#slotBatchWords.buffer, 0, slotCount * 4);
      }
    } else {
      this.#slotBatch = replace(this.#slotBatch, "View single-batch slot placeholder", 4, storage);
    }
    const batchCount = Math.max(1, this.plan.batches.length);
    if (this.#settingsBytes?.length !== batchCount * 512) {
      this.#settingsBytes = new Uint8Array(batchCount * 512);
    }
    this.#settings = replace(
      this.#settings,
      "View immutable batch slices",
      this.#settingsBytes.length,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const hzbEnabled = this.raster && this.role === "opaque";
    let rejectionWords = hzbEnabled ? Math.ceil(batchCount / 4) * 4 : 4;
    const maximumWords = (16 * 1024 ** 2) / 4;
    const recordBudget = hzbEnabled ? Math.floor((maximumWords - rejectionWords) / 8) : 0;
    // Batches hold root seeds only (review 10.20), so their node bound is no
    // longer a queue bound: share the whole reject arena by seed count.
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
    this.#rejects = replace(
      this.#rejects,
      "View disjoint rejected frontier",
      Math.max(16, rejectionWords * 4),
      storage | GPUBufferUsage.INDIRECT
    );
    const selectionOutput = this.refs;
    const selectionGroup = (offset: number) =>
      device.createBindGroup({
        layout: this.#pack.selectionLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#settings, offset, size: 128 } },
          ...[
            product.metadata,
            this.resident,
            this.instances,
            this.#seeds,
            selectionOutput,
            this.#rejects,
            this.scene.instances
          ].map((buffer, index) => ({ binding: index + 2, resource: { buffer } }))
        ]
      });
    const emitGroup = (offset: number) =>
      device.createBindGroup({
        layout: this.#pack.emitSeedsLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#settings, offset, size: 128 } },
          { binding: 1, resource: { buffer: product.metadata } },
          { binding: 2, resource: { buffer: this.scene.instances } },
          { binding: 3, resource: { buffer: this.#visibleSlots } },
          { binding: 4, resource: { buffer: this.#slotBatch } },
          { binding: 5, resource: { buffer: this.#seeds } }
        ]
      });
    const stableBindings =
      previousSeeds === this.#seeds &&
      previousSlotBatch === this.#slotBatch &&
      previousSettings === this.#settings &&
      previousRejects === this.#rejects;
    this.#batches = rejects.map((batch, index) => ({
      ...batch,
      firstGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.firstGroup
          : selectionGroup(index * 512),
      recoveryGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.recoveryGroup
          : selectionGroup(index * 512 + 256),
      emitGroup:
        stableBindings && this.#batches[index]
          ? this.#batches[index]!.emitGroup
          : emitGroup(index * 512)
    }));
    for (const asset of this.plan.bounds) {
      this.#boundsRevisions.set(asset.bounds, asset.bounds.revision);
    }
  }

  private rebuildInstanceBindGroup(revBuffer?: GPUBuffer): void {
    const slotSource = this.#mainForPatch !== undefined ? this.#patchSlots : this.#visibleSlots;
    const revs = revBuffer ?? this.#boundInstanceRevs ?? this.#dummyInstanceRevs;
    this.#boundInstanceRevs = revs;
    this.#instanceGroup = this.graphics.device.createBindGroup({
      layout: this.#pack.instanceLayout,
      entries: [
        this.#instanceSettings,
        this.scene.instances,
        slotSource,
        this.instances,
        this.runtime.nativeMaterials!.publication.data,
        revs
      ].map((value, binding) => ({ binding, resource: { buffer: value } }))
    });
  }

  private rebuildBatchEmitGroups(): void {
    const device = this.graphics.device;
    const product = this.runtime.virtualGeometry!;
    this.#batches = this.#batches.map((batch, index) => ({
      ...batch,
      emitGroup: device.createBindGroup({
        layout: this.#pack.emitSeedsLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#settings, offset: index * 512, size: 128 } },
          { binding: 1, resource: { buffer: product.metadata } },
          { binding: 2, resource: { buffer: this.scene.instances } },
          { binding: 3, resource: { buffer: this.#visibleSlots } },
          { binding: 4, resource: { buffer: this.#slotBatch } },
          { binding: 5, resource: { buffer: this.#seeds } }
        ]
      })
    }));
  }

  get impostorBindings(): ViewGeometryImpostorBindings | null {
    if (!this.#impostorActiveThisFrame || this.#impostorDrawArgs === undefined) {
      return null;
    }
    return {
      visibleSlots: this.#patchSlots,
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
    const groups = this.graphics.gpu_scene.instanceGroups(this.runtime.instanceHandle, command);
    const shadowTiles = frame.shadowTiles ?? this.#emptyShadowTiles;
    const canReuseMain =
      this.#mainForPatch !== undefined &&
      this.#mainForPatch.currentGeneration === frame.generation &&
      frame.generation !== 0;

    const retireLater = (previous: GPUBuffer) => {
      command.destroyAfterGpuDone({ destroy: () => this.releaseBuffer(previous) });
    };

    let visibleGroupsChanged = false;
    let visibleSlotsChanged = false;
    let patchSlotsChanged = false;
    let visibleBitmapChanged = false;

    if (groups.groupCount > this.#visibleGroupsCapacity) {
      const previous = this.#visibleGroups;
      this.#visibleGroupsCapacity = Math.max(groups.groupCount, this.#visibleGroupsCapacity * 2);
      this.#visibleGroups = this.allocate(
        "View visible spatial groups",
        4 + this.#visibleGroupsCapacity * 4,
        storage
      );
      retireLater(previous);
      visibleGroupsChanged = true;
    }

    const neededSlots = Math.max(1, this.runtime.instanceCount);
    if (neededSlots > this.#visibleSlotsCapacity) {
      const previous = this.#visibleSlots;
      this.#visibleSlotsCapacity = Math.max(neededSlots, this.#visibleSlotsCapacity * 2);
      this.#visibleSlots = this.allocate(
        "View visible physical instance slots",
        4 + this.#visibleSlotsCapacity * 4,
        storage
      );
      retireLater(previous);
      visibleSlotsChanged = true;
    }

    if ((this.#mainForPatch !== undefined || impostorActive) && neededSlots > this.#patchSlotsCapacity) {
      const previous = this.#patchSlots;
      this.#patchSlotsCapacity = Math.max(neededSlots, this.#patchSlotsCapacity * 2);
      this.#patchSlots = this.allocate(
        impostorActive ? "View visible impostor slots" : "View offscreen shadow patch slots",
        4 + this.#patchSlotsCapacity * 4,
        storage
      );
      retireLater(previous);
      patchSlotsChanged = true;
    }

    const neededBitmapWords = Math.max(1, Math.ceil(Math.max(this.scene.highWaterCount, groups.highWater) / 32));
    if (neededBitmapWords > this.#visibleBitmapWords) {
      const previous = this.#visibleBitmap;
      this.#visibleBitmapWords = Math.max(neededBitmapWords, this.#visibleBitmapWords * 2);
      this.#visibleBitmap = this.allocate(
        "View visible physical slot bitmap",
        this.#visibleBitmapWords * 4,
        storage
      );
      retireLater(previous);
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

    const mainBitmap = impostorActive
      ? this.#impostorBitmaps![this.#impostorReadIndex]!
      : canReuseMain
        ? this.#mainForPatch!.visibleBitmap
        : this.#emptyBitmap;

    if (visibleSlotsChanged || patchSlotsChanged) {
      this.rebuildInstanceBindGroup();
    }
    if (visibleSlotsChanged) {
      this.rebuildBatchEmitGroups();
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
      patchSlotsChanged
    ) {
      this.#cullPrepareBindGroup = device.createBindGroup({
        layout: this.#pack.cullPrepareLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#cullSettings } },
          { binding: 1, resource: { buffer: this.#visibleGroups } },
          { binding: 2, resource: { buffer: this.#visibleSlots } },
          { binding: 3, resource: { buffer: this.#patchSlots } },
          { binding: 4, resource: { buffer: this.#cullDispatch } }
        ]
      });
    }

    if (
      this.#cullInstanceBindGroup === undefined ||
      groups.members !== this.#boundMembersBuffer ||
      shadowTiles !== this.#boundCullShadowTiles ||
      mainBitmap !== this.#boundMainBitmap ||
      visibleGroupsChanged ||
      visibleSlotsChanged ||
      patchSlotsChanged ||
      visibleBitmapChanged
    ) {
      this.#cullInstanceBindGroup = device.createBindGroup({
        layout: this.#pack.cullInstancesLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#view } },
          { binding: 1, resource: { buffer: this.#cullSettings } },
          { binding: 2, resource: { buffer: groups.members } },
          { binding: 3, resource: { buffer: this.scene.instances } },
          { binding: 4, resource: { buffer: shadowTiles } },
          { binding: 5, resource: { buffer: this.#visibleGroups } },
          { binding: 6, resource: { buffer: mainBitmap } },
          { binding: 7, resource: { buffer: this.#visibleSlots } },
          { binding: 8, resource: { buffer: this.#patchSlots } },
          { binding: 9, resource: { buffer: this.#visibleBitmap } }
        ]
      });
    }

    this.#boundGroupsBuffer = groups.groups;
    this.#boundMembersBuffer = groups.members;
    this.#boundCullShadowTiles = shadowTiles;
    this.#boundMainBitmap = mainBitmap;
    return groups;
  }

  private releaseBuffer(buffer: GPUBuffer): void {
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
    extMrtRoutes: readonly MrtRoute[];
    windVelocityRoutes: readonly WindVelocityRoute[];
    windVelocityGroup1Layout?: GPUBindGroupLayout;
  } {
    const device = this.graphics.device,
      routes: Route[] = [],
      depthIdRoutes: Route[] = [],
      fastMrtRoutes: MrtRoute[] = [],
      extMrtRoutes: MrtRoute[] = [],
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
        extMrtRoutes,
        windVelocityRoutes,
        windVelocityGroup1Layout: undefined
      };
    }
    const windShader = hasWindRoutes ? nativeWindVelocityShader(banks.length, this.capacity.provoking) : undefined;
    const windVelocityGroup0Layout = windShader
      ? this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries: windShader.groups[0]! })
      : undefined;
    const windVelocityGroup1Layout = windShader
      ? this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries: windShader.groups[1]! })
      : undefined;
    const stride = Math.max(256, Number(device.limits.minUniformBufferOffsetAlignment ?? 256));
    const strideWords = stride / 4;
    const routeConstants = this.allocate(
      "Packet raster routes",
      totalRoutes * stride,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const routeConstantWords = new Uint32Array(totalRoutes * strideWords);
    let routeCursor = 0;
    const rasterInputsByClass: Array<GPUBuffer | undefined> = [];
    for (let rasterClass = 0; rasterClass < publication.rasterClasses.length; rasterClass++) {
      const route = publication.rasterClasses[rasterClass]!;
      const shader = nativePacketVisibilityShader(
        route.program,
        route.layoutEntries,
        banks.length,
        this.capacity.provoking,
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
            "Packet native coverage frame inputs",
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
        const wind = this.graphics.globalWind.bindings;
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
      for (let side = 0; side < 2; side++) {
        if ((route.sides & (1 << side)) === 0) continue;
        const bin = rasterClass * 2 + side;
        const offset = routeCursor * stride;
        routeConstantWords.set([rasterClass, bin, 0, 0], routeCursor * strideWords);
        routeCursor++;
        const group = device.createBindGroup({
          layout: layouts[0]!,
          entries: [
            { binding: 0, resource: { buffer: this.payload } },
            { binding: 1, resource: { buffer: this.refs } },
            { binding: 2, resource: { buffer: this.resident } },
            { binding: 3, resource: { buffer: this.instances } },
            { binding: 4, resource: { buffer: this.#rasterView } },
            { binding: 5, resource: { buffer: routeConstants, offset, size: 16 } },
            { binding: 6, resource: { buffer: this.packetControl } },
            ...banks.map((value, index) => ({ binding: 7 + index, resource: { buffer: value } }))
          ]
        });
        const pipeline = this.graphics.render_pipelines.requirePrepared(
          nativePacketPipelineDescriptor(shader, side ? "none" : "back")
        );
        routes.push({ pipeline, groups: [group, ...common], bin });
        if (route.wind && windShader) {
          const windPipeline = this.graphics.render_pipelines.requirePrepared(
            nativeWindVelocityPipelineDescriptor(windShader, side ? "none" : "back")
          );
          windVelocityRoutes.push({ pipeline: windPipeline, group0: group, bin });
        }
      }
    }

    // Scheme 2B: HW Large-Tri Depth+ID Prepass (Step 1a) & Fast/Extended MRT (Step 2a/2b).
    const depthShadersByRaster = new Map<
      number,
      {
        readonly depthIdShader: ReturnType<typeof nativePacketVisibilityShader>;
        readonly group0Layout: GPUBindGroupLayout;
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
        this.capacity.provoking,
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
        const wind = this.graphics.globalWind.bindings;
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
      entry = { depthIdShader, group0Layout: layouts[0]!, common };
      depthShadersByRaster.set(rasterIndex, entry);
      return entry;
    };

    for (let mrtIndex = 0; mrtIndex < publication.mrtClasses.length; mrtIndex++) {
      const mrtClass = publication.mrtClasses[mrtIndex]!;
      const depthMeta = obtainDepthRasterClass(mrtClass.rasterClass);
      const mrtShader = nativePacketMrtShader(mrtClass, banks.length, this.capacity.provoking);
      const mrtLayouts = mrtShader.groups.map((entries) =>
        this.graphics.pipeline_layouts.obtainBindGroupLayout({ entries })
      );
      const mrtInputs = this.allocate(
        "Packet Scheme 2B MRT frame inputs",
        Math.max(16, mrtClass.program.inputCount * 16),
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      device.queue.writeBuffer(mrtInputs, 0, mrtClass.frameInputs);
      const group1StaticEntries: GPUBindGroupEntry[] = [];
      if (mrtClass.wind) {
        const wind = this.graphics.globalWind.bindings;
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
      const group1Static =
        !needsPhysicalSun && !needsSurfaceWeather && !needsFoliageOptics
          ? device.createBindGroup({ layout: mrtLayouts[1]!, entries: group1StaticEntries })
          : undefined;
      const usesVt = false;
      const group2StaticEntries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: publication.data } },
        { binding: 4, resource: { buffer: mrtInputs } }
      ];
      const group2Static = device.createBindGroup({
        layout: mrtLayouts[2]!,
        entries: group2StaticEntries
      });
      const group3 = device.createBindGroup({ layout: mrtLayouts[3]!, entries: mrtClass.materialEntries });
      for (let side = 0; side < 2; side++) {
        if ((mrtClass.sides & (1 << side)) === 0) continue;
        const bin = this.#visBinCount + mrtIndex * 2 + side;
        const offset = routeCursor * stride;
        routeConstantWords.set([mrtClass.rasterClass, bin, mrtIndex, 0], routeCursor * strideWords);
        routeCursor++;
        const group0Entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: this.payload } },
          { binding: 1, resource: { buffer: this.refs } },
          { binding: 2, resource: { buffer: this.resident } },
          { binding: 3, resource: { buffer: this.instances } },
          { binding: 4, resource: { buffer: this.#rasterView } },
          { binding: 5, resource: { buffer: routeConstants, offset, size: 16 } },
          { binding: 6, resource: { buffer: this.packetControl } },
          ...banks.map((value, index) => ({ binding: 7 + index, resource: { buffer: value } }))
        ];
        const depthGroup0 = device.createBindGroup({ layout: depthMeta.group0Layout, entries: group0Entries });
        const cullMode: GPUCullMode = side ? "none" : "back";
        depthIdRoutes.push({
          pipeline: this.graphics.render_pipelines.requirePrepared(
            nativePacketDepthIdPipelineDescriptor(depthMeta.depthIdShader, cullMode)
          ),
          groups: [depthGroup0, ...depthMeta.common],
          bin
        });
        const mrtGroup0 = device.createBindGroup({ layout: mrtLayouts[0]!, entries: group0Entries });
        const mrtPipeline = this.graphics.render_pipelines.requirePrepared(
          nativePacketMrtPipelineDescriptor(mrtShader, cullMode, mrtClass.tier)
        );
        const mrtRoute: MrtRoute = {
          pipeline: mrtPipeline,
          bin,
          group0: mrtGroup0,
          group3,
          group1Layout: mrtLayouts[1]!,
          group1StaticEntries,
          group1Static,
          needsPhysicalSun,
          needsSurfaceWeather,
          needsFoliageOptics,
          group2Layout: mrtLayouts[2]!,
          group2StaticEntries,
          group2Static,
          usesVt
        };
        if (mrtClass.tier === "extended") {
          extMrtRoutes.push(mrtRoute);
        } else {
          fastMrtRoutes.push(mrtRoute);
        }
        if (mrtClass.wind && windShader && windVelocityGroup0Layout) {
          const windPipeline = this.graphics.render_pipelines.requirePrepared(
            nativeWindVelocityPipelineDescriptor(windShader, cullMode)
          );
          const windGroup0 = device.createBindGroup({
            layout: windVelocityGroup0Layout,
            entries: group0Entries
          });
          windVelocityRoutes.push({ pipeline: windPipeline, group0: windGroup0, bin });
        }
      }
    }

    device.queue.writeBuffer(routeConstants, 0, routeConstantWords);
    const bakeBundle = (
      label: string,
      colorFormats: GPUTextureFormat[],
      list: readonly Route[]
    ): readonly GPURenderBundle[] | null => {
      if (typeof device.createRenderBundleEncoder !== "function" || list.length === 0) return null;
      const bundle = device.createRenderBundleEncoder({
        label,
        colorFormats,
        depthStencilFormat: "depth32float"
      });
      bundle.setIndexBuffer(
        this.payload,
        "uint32",
        this.capacity.indexWord * 4,
        this.capacity.triangleCapacity * 12
      );
      for (const route of list) {
        bundle.setPipeline(route.pipeline);
        route.groups.forEach((group, index) => bundle.setBindGroup(index, group));
        bundle.drawIndexedIndirect(this.packetControl, (16 + route.bin * VIEW_GEOMETRY_BIN_WORDS + 6) * 4);
      }
      return Object.freeze([bundle.finish()]);
    };
    const bundles = bakeBundle(
      "Geometry/indexed packet raster bundle",
      ["rg32uint", NATIVE_TEMPORAL_IDENTITY_FORMAT],
      routes
    );
    const depthIdBundles = bakeBundle(
      "Geometry/Scheme 2B Depth+ID+VisMarker prepass bundle",
      ["rg32uint", NATIVE_TEMPORAL_IDENTITY_FORMAT],
      depthIdRoutes
    );
    return {
      routes,
      bundles,
      depthIdRoutes,
      depthIdBundles,
      fastMrtRoutes,
      extMrtRoutes,
      windVelocityRoutes,
      windVelocityGroup1Layout
    };
  }

  begin(command: GPUCommandContext, frame: ViewGeometryFrame): void {
    if (this.#destroyed || frame.generation < 1 || frame.generation >= 0xffffffff)
      throw new Error("Invalid View geometry frame lifetime");
    if (!Number.isFinite(frame.viewportWidth) || frame.viewportWidth < 1) {
      throw new RangeError("View geometry requires its actual viewport width");
    }
    this.transparent?.begin(command, {
      ...frame,
      sse: 0,
      previousHzb: null,
      requiredFlags: GPU_INSTANCE_FLAGS.Transparent,
      excludedFlags: 0
    });
    this.configureTraversal(command, frame);
    const patchMode = this.#mainForPatch !== undefined;
    const shadowMode = frame.shadowTiles !== undefined;
    const impostorActive =
      !patchMode &&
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
    this.#packetEncoder = undefined;
    this.#packetGeneration = 0;
    const encoder = command.gpu_encoder,
      device = this.graphics.device;
    const maxGroupsPerDim = Number(device.limits.maxComputeWorkgroupsPerDimension);
    const words = this.#controlWords;
    words.fill(0);
    words[2] = frame.generation;
    device.queue.writeBuffer(this.refs, 0, words);
    if (this.raster && this.role === "opaque") {
      encoder.clearBuffer(this.#rejects, 0, Math.ceil(Math.max(1, this.#batches.length) / 4) * 16);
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
        viewportWidth: frame.viewportWidth,
        coneEnabled,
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
    const slotCapacity = patchMode ? this.#patchSlotsCapacity : this.#visibleSlotsCapacity;
    const windPad = shadowMode ? 0 : Math.max(0, frame.windMaxDisplacement ?? 0);
    this.#cullWords[0] = instanceGroups.groupCount;
    this.#cullWords[1] = Math.max(this.scene.highWaterCount, instanceGroups.highWater);
    this.#cullWords[2] = maxGroupsPerDim;
    this.#cullWords[3] = (patchMode ? 1 : 0) | (shadowMode ? 2 : 0);
    this.#cullWords[4] = requiredFlags;
    this.#cullWords[5] = excludedFlags;
    this.#cullWords[6] = this.#visibleGroupsCapacity;
    this.#cullWords[7] = slotCapacity;
    this.#cullFloats[8] = windPad;
    this.#cullFloats[9] =
      !patchMode && !shadowMode && this.role === "opaque" && frame.hierarchyView.kind === "perspective"
        ? Math.max(0, frame.minInstancePixels ?? 0)
        : 0;
    this.#cullFloats[10] = impostorActive ? frame.impostorSwitchPixels! : 0;
    this.#cullFloats[11] = impostorActive ? (frame.impostorHysteresis ?? 0.15) : 0;
    device.queue.writeBuffer(this.#cullSettings, 0, this.#cullWords);

    this.#instanceWords[0] = slotCapacity;
    this.#instanceWords[1] = frame.generation;
    if (!patchMode && this.role === "opaque" && frame.temporalRevs !== undefined) {
      if (this.#boundInstanceRevs !== frame.temporalRevs.buffer) {
        this.rebuildInstanceBindGroup(frame.temporalRevs.buffer);
      }
      this.#instanceWords[2] = frame.temporalRevs.capacity >>> 0;
      this.#instanceWords[3] = frame.temporalRevs.currBase >>> 0;
    } else {
      this.#instanceWords[2] = 0;
      this.#instanceWords[3] = 0;
    }
    device.queue.writeBuffer(this.#instanceSettings, 0, this.#instanceWords);
    if (this.raster) {
      const vpW = Math.min(65535, Math.max(1, Math.round(frame.viewportWidth)));
      const vpH = Math.min(65535, Math.max(1, Math.round(frame.hierarchyView.viewportHeight)));
      const packedViewport = (vpW | (vpH << 16)) >>> 0;
      const enable2b =
        this.role === "opaque" && frame.scheme2b?.enable === true && this.hasScheme2BMrtRoutes;
      const tileCapacity = Math.ceil(vpW / 8) * Math.ceil(vpH / 8);
      const [tilesX, tilesY] = nativeExecutionDispatch(tileCapacity, maxGroupsPerDim);
      this.#packetWords[0] = this.capacity.refs;
      this.#packetWords[1] = this.capacity.bins;
      this.#packetWords[2] = maxGroupsPerDim;
      this.#packetWords[3] = frame.generation;
      this.#packetWords[4] = this.capacity.indexWord;
      this.#packetWords[5] = this.capacity.primitiveWord;
      this.#packetWords[6] = packedViewport;
      this.#packetWords[7] = this.capacity.triangleCapacity;
      device.queue.writeBuffer(this.#packetSettings, 0, this.#packetWords);
      encoder.copyBufferToBuffer(this.camera, 384, this.#packetSettings, 32, 64);
      this.#scheme2bWords[0] = this.#visBinCount;
      this.#scheme2bWords[1] = enable2b ? 1 : 0;
      this.#scheme2bWords[2] = tilesX;
      this.#scheme2bWords[3] = tilesY;
      device.queue.writeBuffer(this.#packetSettings, 96, this.#scheme2bWords);
      // Zero micro-tri auto-skip dispatch args once per frame; any Main or Recovery batch
      // with micro_written > 0 writes non-zero (tilesX, tilesY, 1) and (ceil(w/8), ceil(h/8), 1).
      encoder.clearBuffer(this.#dispatchArguments, 40, 24);
      encoder.copyBufferToBuffer(this.camera, 384, this.#rasterView, 0, 64);
      encoder.copyBufferToBuffer(this.camera, 128, this.#rasterView, 64, 64);
      encoder.copyBufferToBuffer(this.camera, 240, this.#rasterView, 128, 12);
      this.#rasterViewportWord[0] = packedViewport;
      device.queue.writeBuffer(this.#rasterView, 140, this.#rasterViewportWord);
      this.#rasterPayloadWords[0] = this.capacity.indexWord;
      this.#rasterPayloadWords[1] = this.capacity.primitiveWord;
      this.#rasterPayloadWords[2] = frame.coverageFrameIndex ?? 0;
      this.#rasterPayloadWords[3] = Number(frame.coverageTemporal ?? false);
      device.queue.writeBuffer(this.#rasterView, 144, this.#rasterPayloadWords);
      this.#mrtParamFloats[0] = frame.scheme2b?.mipBias ?? 0;
      this.#mrtParamWords[1] = (frame.scheme2b?.frameIndex ?? 0) >>> 0;
      this.#mrtParamWords[2] = (frame.scheme2b?.lightingMode ?? 0) >>> 0;
      this.#mrtParamWords[3] =
        (frame.scheme2b?.temporalActive ? 1 : 0) | (frame.scheme2b?.vtFeedbackActive ? 2 : 0);
      device.queue.writeBuffer(this.#rasterView, 160, this.#mrtParamWords);
    }
    const settings = new DataView(this.#settingsBytes.buffer);
    const singleBatch = this.#batches.length === 1;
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
        settings.setUint32(at + 28, Number(frame.previousHzb !== null && batch.rejectionCapacity !== 0), true);
        settings.setUint32(at + 32, frame.generation, true);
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
      }
    }
    device.queue.writeBuffer(this.#settings, 0, this.#settingsBytes);
    this.demand.watchAbort(command);
    this.demand.begin(encoder);

    encoder.clearBuffer(this.#visibleGroups, 0, 4);
    encoder.clearBuffer(this.#visibleSlots, 0, 4);
    if (patchMode || impostorActive) {
      encoder.clearBuffer(this.#patchSlots, 0, 4);
    }
    encoder.clearBuffer(this.#visibleBitmap, 0, this.#visibleBitmapWords * 4);

    if (instanceGroups.groupCount > 0) {
      const passLabel = patchMode
        ? "Geometry/shadow pre-cull and patch transforms"
        : this.role === "transparent"
          ? "Geometry/transparent pre-cull and transforms"
          : "Geometry/frozen instance transforms";
      const pass = beginNativeComputePass(encoder, 245, {
        label: passLabel
      });
      const groupWorkgroups = Math.ceil(instanceGroups.groupCount / 64);
      pass.setPipeline(this.#pack.cullGroups.requirePrepared());
      pass.setBindGroup(0, this.#cullGroupBindGroup!);
      pass.dispatchWorkgroups(
        Math.min(groupWorkgroups, maxGroupsPerDim),
        Math.ceil(groupWorkgroups / maxGroupsPerDim)
      );
      pass.setPipeline(this.#pack.prepareCullInstances.requirePrepared());
      pass.setBindGroup(0, this.#cullPrepareBindGroup!);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(this.#pack.cullInstances.requirePrepared());
      pass.setBindGroup(0, this.#cullInstanceBindGroup!);
      pass.dispatchWorkgroupsIndirect(this.#cullDispatch, 0);
      pass.setPipeline(this.#pack.prepareSnapshot.requirePrepared());
      pass.setBindGroup(0, this.#cullPrepareBindGroup!);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(this.#pack.instance.requirePrepared());
      pass.setBindGroup(0, this.#instanceGroup);
      pass.dispatchWorkgroupsIndirect(this.#cullDispatch, 16);
      pass.end();

      if (impostorActive) {
        frame.impostorPass!.encodePrepareIndirect(encoder, {
          visibleImpostors: this.#patchSlots,
          indirectArgs: this.#impostorDrawArgs!,
          nextBitmap: this.#impostorBitmaps![this.#impostorReadIndex ^ 1]!,
          maxInstances: this.#patchSlotsCapacity,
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
        this.#packetEncoder = undefined;
        this.#packetGeneration = 0;
        this.#impostorActiveThisFrame = false;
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
    const scheme2bActive = scheme2b !== undefined && this.hasScheme2BMrtRoutes;
    let first = !recovery;
    let windFirst = windVelocity?.clearFirst === true;
    let rt2NeedsClear = scheme2b?.clearRt2 === true;
    const windGroup1 =
      windVelocity !== undefined &&
      this.#windVelocityRoutes.length > 0 &&
      this.#windVelocityGroup1Layout !== undefined
        ? this.obtainWindVelocityGroup1(windVelocity.temporalView)
        : undefined;
    const encodeRouteList = (
      pass: GPURenderPassEncoder,
      bundles: readonly GPURenderBundle[] | null,
      list: readonly Route[]
    ): void => {
      if (bundles) {
        pass.executeBundles(bundles);
      } else {
        pass.setIndexBuffer(
          this.payload,
          "uint32",
          this.capacity.indexWord * 4,
          this.capacity.triangleCapacity * 12
        );
        for (const route of list) {
          pass.setPipeline(route.pipeline);
          route.groups.forEach((group, index) => pass.setBindGroup(index, group));
          pass.drawIndexedIndirect(this.packetControl, (16 + route.bin * VIEW_GEOMETRY_BIN_WORDS + 6) * 4);
        }
      }
    };
    const encodeMrtList = (
      pass: GPURenderPassEncoder,
      list: readonly MrtRoute[],
      opts: ViewGeometryScheme2BOptions
    ): void => {
      const device = this.graphics.device;
      pass.setIndexBuffer(
        this.payload,
        "uint32",
        this.capacity.indexWord * 4,
        this.capacity.triangleCapacity * 12
      );
      for (const route of list) {
        let group1 = route.group1Static;
        if (!group1) {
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
          group1 = this.#mrtBindGroups.create(device, { layout: route.group1Layout, entries });
        }
        let group2 = route.group2Static;
        if (!group2) {
          if (!opts.vtFeedback) {
            throw new Error("Scheme 2B VT MRT route requires a live vtFeedback buffer");
          }
          group2 = this.#mrtBindGroups.create(device, {
            layout: route.group2Layout,
            entries: [
              ...route.group2StaticEntries,
              { binding: 1, resource: { buffer: opts.vtFeedback } }
            ]
          });
        }
        pass.setPipeline(route.pipeline);
        pass.setBindGroup(0, route.group0);
        pass.setBindGroup(1, group1);
        pass.setBindGroup(2, group2);
        pass.setBindGroup(3, route.group3);
        pass.drawIndexedIndirect(this.packetControl, (16 + route.bin * VIEW_GEOMETRY_BIN_WORDS + 6) * 4);
      }
    };
    this.selectBatches(
      command,
      () => {
        const encoder = command.gpu_encoder;
        this.encodePacket(encoder);
        if (scheme2bActive) {
          // Step 1a: HW Large-Tri Depth + instance_id + MRT-flagged VisibilityKey Prepass.
          // Marking bit 31 in VisibilityKey lets NativeExecutionBins skip 31/32 large-tri tiles
          // while letting 1/32 rotating tiles run lossless Compute VT feedback so Step 2a/2b HW MRT
          // stays 100% UAV-free with true D3D12/Vulkan/Metal hardware Early-Z.
          const prepass = beginNativeRenderPass(encoder, 363, {
            label: first ? "Geometry/Scheme 2B Depth+ID prepass" : "Geometry/Scheme 2B Depth+ID recovery",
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
          encodeRouteList(prepass, this.#depthIdBundles, this.#depthIdRoutes);
          prepass.end();
          // Step 1b: Micro-Tri / Hashed / Unlit VisBuffer + instance_id against Step 1a Depth.
          const microPass = beginNativeRenderPass(encoder, 255, {
            label: "Geometry/Scheme 2B Micro-Tri Visibility",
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
          encodeRouteList(microPass, this.#rasterBundles, this.#routes);
          microPass.end();
          // Step 2a: Fast HW Large-Tri MRT (RT0/RT1/RT2 = 16 B/sample, depth ==, Early-Z 0 overdraw).
          if (this.#fastMrtRoutes.length > 0) {
            const clearRt2Now = rt2NeedsClear;
            const fastPass = beginNativeRenderPass(encoder, 364, {
              label: "Geometry/Scheme 2B Fast HW MRT",
              colorAttachments: [
                { view: scheme2b.mrt.rt0View, loadOp: "load", storeOp: "store" },
                { view: scheme2b.mrt.rt1View, loadOp: "load", storeOp: "store" },
                {
                  view: scheme2b.mrt.rt2View,
                  loadOp: clearRt2Now ? "clear" : "load",
                  storeOp: "store",
                  clearValue: { r: 0, g: 0, b: 0, a: 0 }
                }
              ],
              depthStencilAttachment: { view: depth, depthReadOnly: true }
            });
            encodeMrtList(fastPass, this.#fastMrtRoutes, scheme2b);
            fastPass.end();
            if (clearRt2Now) {
              rt2NeedsClear = false;
              scheme2b.onRt2Cleared?.();
            }
          }
          // Step 2b: Extended HW Large-Tri MRT (RT0..RT3 = 32 B/sample, depth ==).
          if (this.#extMrtRoutes.length > 0) {
            const clearRt2Now = rt2NeedsClear;
            const extPass = beginNativeRenderPass(encoder, 365, {
              label: "Geometry/Scheme 2B Extended HW MRT",
              colorAttachments: [
                { view: scheme2b.mrt.rt0View, loadOp: "load", storeOp: "store" },
                { view: scheme2b.mrt.rt1View, loadOp: "load", storeOp: "store" },
                {
                  view: scheme2b.mrt.rt2View,
                  loadOp: clearRt2Now ? "clear" : "load",
                  storeOp: "store",
                  clearValue: { r: 0, g: 0, b: 0, a: 0 }
                },
                { view: scheme2b.mrt.rt3View, loadOp: "load", storeOp: "store" }
              ],
              depthStencilAttachment: { view: depth, depthReadOnly: true }
            });
            encodeMrtList(extPass, this.#extMrtRoutes, scheme2b);
            extPass.end();
            if (clearRt2Now) {
              rt2NeedsClear = false;
              scheme2b.onRt2Cleared?.();
            }
          }
        } else {
          const draw = beginNativeRenderPass(encoder, 255, {
            label: "Geometry/indexed packet raster",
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
          encodeRouteList(draw, this.#rasterBundles, this.#routes);
          draw.end();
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
          windPass.setIndexBuffer(
            this.payload,
            "uint32",
            this.capacity.indexWord * 4,
            this.capacity.triangleCapacity * 12
          );
          for (const route of this.#windVelocityRoutes) {
            windPass.setPipeline(route.pipeline);
            windPass.setBindGroup(0, route.group0);
            windPass.setBindGroup(1, windGroup1);
            windPass.drawIndexedIndirect(
              this.packetControl,
              (16 + route.bin * VIEW_GEOMETRY_BIN_WORDS + 6) * 4
            );
          }
          windPass.end();
          windFirst = false;
        }
        first = false;
      },
      recovery,
      currentHzb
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
      const wind = this.graphics.globalWind.bindings;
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
    currentHzb?: GPUTextureView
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
      consume(true);
      return;
    }
    const hzb = recovery ? currentHzb : frame.previousHzb?.view;
    const hzbGroup = this.hzbGroup(hzb ?? this.#emptyHzbView);
    let first = true;
    for (const batch of this.#batches) {
      if (recovery && (!frame.previousHzb || batch.rejectionCapacity === 0)) continue;
      const selectionGroup = recovery ? batch.recoveryGroup : batch.firstGroup;
      let pass = beginNativeComputePass(encoder, recovery ? 248 : 247, {
        label: recovery ? "Geometry/ordered recovery traversal" : "Geometry/ordered first traversal"
      });
      if (!recovery) {
        pass.setBindGroup(0, batch.emitGroup);
        pass.setBindGroup(1, this.#dispatchGroup);
        pass.setPipeline(this.#pack.prepareEmitSeeds.requirePrepared());
        pass.dispatchWorkgroups(1);
        pass.setPipeline(this.#pack.emitSeeds.requirePrepared());
        pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, 0);
      }
      pass.setBindGroup(0, selectionGroup);
      pass.setBindGroup(1, hzbGroup);
      pass.setBindGroup(2, this.#dispatchGroup);
      pass.setPipeline(this.#pack.selection[0]!.requirePrepared());
      pass.dispatchWorkgroups(1);
      for (let wave = 0; wave < batch.maxDepth; wave++) {
        pass.setPipeline(this.#pack.selection[1]!.requirePrepared());
        pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, 0);
        pass.setPipeline(this.#pack.selection[2]!.requirePrepared());
        pass.dispatchWorkgroups(1);
      }
      pass.setPipeline(this.#pack.selection[4]!.requirePrepared());
      pass.dispatchWorkgroups(1);
      pass.setPipeline(this.#pack.selection[3]!.requirePrepared());
      pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, 16);
      pass.setPipeline(this.#pack.selection[5]!.requirePrepared());
      pass.dispatchWorkgroups(1);
      pass.end();
      // The whole batch is one packet: consumers size their work from the
      // GPU-written count, so no CPU bound decides how many passes follow.
      consume(first);
      first = false;
    }
    if (cacheableSingleBatch && this.role === "transparent" && !recovery) {
      this.#selectedEncoder = encoder;
      this.#selectedGeneration = frame.generation;
    }
    if (first && !recovery) consume(true);
  }

  /** Consume each exact transparent packet before its shared payload is overwritten. */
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
        this.encodePacket(encoder);
        consume(first);
      }
    );
    if (cacheableSingleBatch && frame) {
      this.#packetEncoder = encoder;
      this.#packetGeneration = frame.generation;
    }
  }

  private encodePacket(encoder: GPUCommandEncoder): void {
    const pipelines = this.#pack.packet;
    const pass = beginNativeComputePass(encoder, 249, { label: "Geometry/ordered indexed packet" });
    pass.setPipeline(pipelines[0]!.requirePrepared());
    pass.setBindGroup(0, this.#packetGroup);
    pass.setBindGroup(1, this.#dispatchGroup);
    pass.dispatchWorkgroups(1);
    for (let stage = 1; stage < 4; stage++) {
      pass.setPipeline(pipelines[stage]!.requirePrepared());
      const offset = stage === 1 ? 12 : stage === 3 ? 28 : 0;
      pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, offset);
    }
    pass.setPipeline(pipelines[4]!.requirePrepared());
    pass.setBindGroup(1, this.#dispatchGroup);
    pass.dispatchWorkgroups(1);
    pass.end();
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
    this.#frame = undefined;
    for (const buffer of this.#buffers) buffer.destroy();
    for (const handle of this.#handles) this.graphics.resource_accounting.destroyed(handle);
    for (const releaseBudget of this.#releaseBudgets) releaseBudget();
    // Pending growth retirement callbacks may settle after device loss. Forget
    // already released buffers so those callbacks cannot release credit twice.
    this.#buffers.length = 0;
    this.#handles.length = 0;
    this.#releaseBudgets.length = 0;
    if (this.#payloadAllocation) {
      this.#payloadAllocation.owners.delete(this);
      if (this.#payloadAllocation.owners.size === 0) this.#payloadAllocation.release();
    }
    this.#payloadAllocation = undefined;
    this.#batches = [];
    this.#mrtBindGroups.clear();
    this.#emptyHzb?.destroy();
  }
}
