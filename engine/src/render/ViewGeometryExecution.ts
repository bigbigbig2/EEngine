import {
  nativePacketPipelineDescriptor,
  prepareNativePacketPipelines
} from "../gpu/NativePacketPipelines.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GpuSceneBindings } from "../gpu/GpuScene.js";
import type { GpuNativeMaterialPublication } from "../gpu/GpuNativeMaterialPublication.js";
import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import type { ResourceHandle } from "../gpu/ResourceAccounting.js";
import { GPU_FRAME_INSTANCE_STRIDE } from "../gpu/GpuFrameInstanceAbi.js";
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
import {
  GEOMETRY_INSTANCE_BOX_WORDS,
  GeometryTraversalViewEnvelope,
  GeometryViewMotion,
  geometryInstanceBoxOutside,
  geometryViewEnvelopeCounters,
  writeGeometryInstanceBox
} from "./GeometryTraversalViewEnvelope.js";
import { packHierarchyViewUniform, HIERARCHICAL_VIEW_OFFSETS } from "./GeometryViewUniform.js";
import {
  GeometryTraversalCertificateBuilder,
  GeometryTraversalCertificateView,
  type GeometryFrustumCertificate
} from "./GeometryTraversalFrustum.js";
import {
  viewGeometryCapacity,
  VIEW_GEOMETRY_CONTROL_BYTES,
  VIEW_GEOMETRY_BIN_WORDS,
  VIEW_CLUSTER_REF_BYTES,
  VIEW_GEOMETRY_PACKET_CAPACITY,
  DEFAULT_VIEW_GEOMETRY_MAX_BYTES,
  VIEW_GEOMETRY_NODE_CAPACITY,
  VIEW_GEOMETRY_REF_QUEUE_CAPACITY,
  type ViewGeometryCapacity
} from "../gpu/ViewGeometryAbi.js";
import { viewGeometrySelectionWgsl } from "../shaders/view_geometry_selection.js";
import { viewGeometryPacketWgsl } from "../shaders/view_geometry_packet.js";
import { VIEW_GEOMETRY_INSTANCES_WGSL } from "../shaders/view_geometry_instances.js";
import { VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET, VIEW_GEOMETRY_WINDOW_WGSL } from "../shaders/view_geometry_window.js";
import { nativePacketVisibilityShader } from "../shaders/native_packet_visibility.js";
import { GEOMETRY_PAGE_DEMAND_MAX_RECORD_CAPACITY_V1 } from "../gpu/GeometryPageDemandAbiV1.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../devtools/NativeScopes.js";
import { SHADOW_TILE_DOMAIN_BYTES } from "../shaders/shadow_tile_domain.js";

interface PipelinePack {
  readonly instanceLayout: GPUBindGroupLayout;
  readonly selectionLayout: GPUBindGroupLayout;
  readonly hzbLayout: GPUBindGroupLayout;
  readonly dispatchLayout: GPUBindGroupLayout;
  readonly packetLayout: GPUBindGroupLayout;
  readonly windowLayout: GPUBindGroupLayout;
  readonly instance: PreparedComputePipeline;
  readonly selection: readonly PreparedComputePipeline[];
  readonly packet: readonly PreparedComputePipeline[];
  readonly window: readonly PreparedComputePipeline[];
  readonly ready: Promise<void>;
}
const packs = new WeakMap<GPUDevice, Map<string, PipelinePack>>();
const bankProfile = (device: GPUDevice) => 4;
/** Plan inputs per traversal plan page; see GeometryTraversalPlanPages. */
const TRAVERSAL_PLAN_PAGE_INSTANCES = 1024;

const provokingProfile = (device: GPUDevice) => !device.features.has("primitive-index" as GPUFeatureName);

function pipelinePack(graphics: GraphicsContext): PipelinePack {
  const device = graphics.device,
    banks = bankProfile(device),
    provoking = provokingProfile(device);
  let profiles = packs.get(device);
  if (!profiles) packs.set(device, (profiles = new Map()));
  const key = `${banks}/${provoking}`;
  const cached = profiles.get(key);
  if (cached) return cached;
  if (
    device.limits.maxStorageBuffersPerShaderStage < banks + 9 ||
    device.limits.maxBindGroups < 4 ||
    device.limits.maxComputeInvocationsPerWorkgroup < 64 ||
    device.limits.maxComputeWorkgroupStorageSize < 12288
  ) {
    throw new RangeError("View geometry execution exceeds the negotiated device capability profile");
  }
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
  const instanceLayout = device.createBindGroupLayout({
    entries: [uniform(0, 624), uniform(1, 16), read(2), read(3), write(4)]
  });
  const selectionEntries = [
    uniform(0, 256),
    uniform(1, 128),
    read(2),
    read(3),
    read(4),
    write(5),
    write(6),
    write(7)
  ];
  for (let i = 0; i < banks; i++) selectionEntries.push(read(8 + i));
  const selectionLayout = device.createBindGroupLayout({ entries: selectionEntries });
  const hzbLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: 4, texture: { sampleType: "unfilterable-float" } },
      write(1),
      write(2),
      read(3)
    ]
  });
  const dispatchLayout = device.createBindGroupLayout({ entries: [write(0)] });
  const packetEntries = [uniform(0, 32), write(1), read(2), read(3), read(4), write(5), write(6)];
  for (let i = 0; i < banks; i++) packetEntries.push(read(7 + i));
  const packetLayout = device.createBindGroupLayout({ entries: packetEntries });
  const windowLayout = device.createBindGroupLayout({ entries: [uniform(0, 16), write(1), write(2)] });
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
  const instance = compute("Geometry/instance snapshot", instanceModule, "main", [instanceLayout]);
  const selection = [
    "begin_packet_selection",
    "select_nodes",
    "advance_wave",
    "select_groups",
    "finish_traversal"
  ].map((entry) => {
    const layouts = [selectionLayout, hzbLayout];
    if (entry === "begin_packet_selection" || entry === "advance_wave") {
      layouts.push(dispatchLayout);
    }
    return compute(`Geometry/${entry}`, selectionModule, entry, layouts);
  });
  const windowModule = device.createShaderModule({ code: VIEW_GEOMETRY_WINDOW_WGSL });
  // [0] indirect copy, [1] final commit, [2] commit + header + copy arguments.
  const window = ["publish_window", "finish_window", "prepare_window"].map((entry) =>
    compute(
      `Geometry/${entry}`,
      windowModule,
      entry,
      entry === "prepare_window" ? [windowLayout, dispatchLayout] : [windowLayout]
    )
  );
  const packet = [
    "prepare_packet_dispatch",
    "count_packet_bins",
    "prefix_packet_bins",
    "emit_indexed_packet",
    "finalize_packet"
  ].map((entry, index) =>
    compute(`Geometry/${entry}`, packetModule, entry,
      index === 0 ? [packetLayout, dispatchLayout] : [packetLayout])
  );
  const ready = Promise.all([
    instance.prepare(),
    ...selection.map((pipeline) => pipeline.prepare()),
    ...packet.map((pipeline) => pipeline.prepare()),
    ...window.map((pipeline) => pipeline.prepare()),
    prepareGeometryDemandSnapshot(device)
  ]).then(() => undefined);
  const result = {
    instanceLayout,
    selectionLayout,
    hzbLayout,
    dispatchLayout,
    packetLayout,
    windowLayout,
    instance,
    selection,
    packet,
    window,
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
}

/** Single View execution owner. Packet resources live only through ordered draw
 * consumers; final pixels reference device-resident descriptors independently.
 * No submit or same-frame visibility readback. World topology and material
 * changes recreate this owner only at a submitted retirement boundary. */
export class ViewGeometryExecution {
  static preparePipelines(graphics: GraphicsContext): Promise<void> {
    return pipelinePack(graphics).ready;
  }
  static prepareRasterPipelines(
    graphics: GraphicsContext,
    publication: GpuNativeMaterialPublication
  ): Promise<void> {
    return prepareNativePacketPipelines(graphics, publication);
  }

  readonly capacity: ViewGeometryCapacity;
  readonly plan: GeometryTraversalPlanPages;
  readonly #planInputs: Array<{
    instance: number;
    geometry: number;
    ordinal: number;
    asset: GeometryTraversalAsset;
    roleExcluded?: boolean;
    certifiedEmpty?: boolean;
    certificate?: GeometryFrustumCertificate;
  }>;
  // The affine/plane arrays and traversal stacks are sequential CPU scratch,
  // not instance state. Only immutable nonempty proof results belong to rows.
  readonly #certificateBuilders = new Map<GeometryTraversalAsset, GeometryTraversalCertificateBuilder>();
  readonly #certificatePlanes = new Float64Array(24).fill(NaN);
  readonly #certificateProjection = new Float64Array(21).fill(NaN);
  #certificateRevision = -1;
  #certificateRequiredFlags = -1;
  #certificateExcludedFlags = -1;
  #certificateRefinement = 0;
  /** Moving-view envelope for the all-LOD instance proofs; undefined forces a rebuild. */
  #envelope: GeometryTraversalViewEnvelope | undefined = undefined;
  /**
   * Which capacity proof the refinement cursor is producing.
   * "envelope": frustum-only, against the moving-view envelope planes. Valid
   *   for every camera inside the envelope, so it survives ordinary motion.
   * "exact": frustum and LOD metric for the current frozen view; tighter, but
   *   dropped on any camera change (the envelope proof is rebuilt then).
   */
  #certificateMode: "envelope" | "exact" = "exact";
  readonly #envelopeCertificates = new WeakSet<object>();
  /** Camera motion that sizes the next envelope (review 10.17 P1). */
  readonly #motion = new GeometryViewMotion();
  /** World oriented box of each plan input's all-LOD render envelope,
   * GEOMETRY_INSTANCE_BOX_WORDS per input. Rebuilt when instance records change. */
  #instanceBoxes = new Float64Array(0);
  readonly #nodeCapacity: number;
  readonly #refCapacity: number;
  readonly #directRefs: boolean;
  readonly #ownsInstances: boolean;
  readonly #boundsRevisions = new Map<GeometryTraversalAsset["bounds"], number>();
  #frontierWord = 0;
  #frontierBits = new Uint32Array(0);
  readonly refs: GPUBuffer;
  readonly #selected?: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly resident: GPUBuffer;
  readonly payload: GPUBuffer;
  readonly packetControl: GPUBuffer;
  readonly transparent: ViewGeometryExecution | null;
  readonly #dispatchArguments: GPUBuffer;
  readonly #dispatchGroup: GPUBindGroup;
  readonly demand: GeometryDemandSnapshot;
  readonly feedback: GPUBuffer;
  get currentGeneration(): number {
    return this.#currentGeneration;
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
  #settings!: GPUBuffer;
  #settingsBytes!: Uint8Array<ArrayBuffer>;
  readonly #instanceSettings?: GPUBuffer;
  readonly #packetSettings: GPUBuffer;
  #seeds!: GPUBuffer;
  #rejects!: GPUBuffer;
  readonly #demandActive: GPUBuffer;
  readonly #demandMask: GPUBuffer;
  readonly #instanceGroup?: GPUBindGroup;
  readonly #packetGroup: GPUBindGroup;
  readonly #windowGroups: readonly GPUBindGroup[];
  readonly #routes: readonly Route[];
  readonly #rasterBundles: readonly GPURenderBundle[] | null;
  readonly #controlWords = new Uint32Array(VIEW_GEOMETRY_CONTROL_BYTES / 4);
  readonly #shadowFlag = new Float32Array(1);
  readonly #instanceWords = new Uint32Array(4);
  readonly #packetWords = new Uint32Array(8);
  readonly #rasterPayloadWords = new Uint32Array(4);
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
    sharedInstances?: GPUBuffer
  ) {
    const device = graphics.device,
      product = runtime.virtualGeometry;
    if (!product || !runtime.nativeMaterials)
      throw new Error("View geometry requires admitted G5 and native material owners");
    this.#pack = pipelinePack(graphics);
    this.#pack.instance.requirePrepared();
    this.#pack.selection.forEach((pipeline) => pipeline.requirePrepared());
    this.#pack.packet.forEach((pipeline) => pipeline.requirePrepared());
    const publication = runtime.nativeMaterials.publication;
    const bins =
      (role === "transparent" ? publication.transparentRoutes.length : publication.rasterClasses.length) * 2;
    const members = graphics.gpu_scene.geometryTraversalMembers(runtime.instanceHandle);
    this.#planInputs = [];
    const traversalAssets = new Map<number, GeometryTraversalAsset>();
    let potentialRefs = 0,
      potentialNodes = 0,
      potentialTriangles = 0;
    for (const member of members) {
      let asset = traversalAssets.get(member.geometry);
      if (!asset) {
        asset = product.traversalAsset(member.geometry);
        if (asset) traversalAssets.set(member.geometry, asset);
      }
      if (!asset) throw new Error("Admitted instance is missing G5 traversal metadata");
      this.#planInputs.push({
        ...member,
        asset
      });
      if (potentialRefs < VIEW_GEOMETRY_REF_QUEUE_CAPACITY) {
        potentialRefs += geometryTraversalClusterUpperBound(asset);
      }
      if (potentialNodes < VIEW_GEOMETRY_NODE_CAPACITY)
        potentialNodes += geometryTraversalNodeUpperBound(asset);
      potentialTriangles += geometryTraversalTriangleUpperBound(asset);
    }
    const boundedCapacity = (needed: number, maximum: number) => {
      let value = 128;
      while (value < needed && value < maximum) value *= 2;
      return value;
    };
    this.#nodeCapacity = boundedCapacity(potentialNodes, VIEW_GEOMETRY_NODE_CAPACITY);
    const maxBufferLimit = Math.min(
      maxPacketBytes,
      Number(device.limits.maxBufferSize),
      Number(device.limits.maxStorageBufferBindingSize)
    );
    const provoking = provokingProfile(device);
    let refs = 128;
    while (refs < potentialRefs && refs < VIEW_GEOMETRY_PACKET_CAPACITY) refs *= 2;
    for (;;) {
      const worstPlan = viewGeometryCapacity(refs, bins, provoking);
      if (worstPlan.payloadBytes <= maxBufferLimit) {
        this.capacity = viewGeometryCapacity(
          refs,
          bins,
          provoking,
          this.#planInputs.length > 0 ? potentialTriangles : undefined
        );
        break;
      }
      refs = Math.floor(refs / 2);
      if (refs < 128) throw new RangeError("Device cannot fit one complete logical group packet");
    }
    this.#directRefs = potentialRefs <= this.capacity.refs && potentialNodes <= this.#nodeCapacity;
    this.#refCapacity = this.#directRefs
      ? this.capacity.refs
      : boundedCapacity(potentialRefs, VIEW_GEOMETRY_REF_QUEUE_CAPACITY);
    this.#ownsInstances = sharedInstances === undefined;
    // Small pages keep a view-envelope rebuild proportional to the instances
    // whose result changed, instead of rebuilding and re-uploading every seed.
    this.plan = new GeometryTraversalPlanPages(
      this.#planInputs,
      this.#refCapacity,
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
      if (this.#directRefs) {
        this.#windowGroups = [];
      } else {
        const selected = buffer(
          "View complete compact traversal references",
          VIEW_GEOMETRY_CONTROL_BYTES + this.#refCapacity * VIEW_CLUSTER_REF_BYTES
        );
        this.#selected = selected;
        const windows = Math.ceil(this.#refCapacity / this.capacity.refs);
        const windowSettings = buffer(
          "View ref window slices",
          windows * 256,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        );
        const windowWords = new Uint32Array(windows * 64);
        this.#windowGroups = Array.from({ length: windows }, (_, index) => {
          windowWords.set([index * this.capacity.refs, this.capacity.refs, 0, 0], index * 64);
          return device.createBindGroup({
            layout: this.#pack.windowLayout,
            entries: [
              { binding: 0, resource: { buffer: windowSettings, offset: index * 256, size: 16 } },
              { binding: 1, resource: { buffer: selected } },
              { binding: 2, resource: { buffer: this.refs } }
            ]
          });
        });
        device.queue.writeBuffer(windowSettings, 0, windowWords);
      }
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
        VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET + 16,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.INDIRECT
      );
      this.#dispatchGroup = device.createBindGroup({
        layout: this.#pack.dispatchLayout,
        entries: [{ binding: 0, resource: { buffer: this.#dispatchArguments } }]
      });
      this.#view = buffer("View LOD/frustum snapshot", 256, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.#rasterView = buffer(
        "View raster snapshot",
        160,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      if (this.#ownsInstances) {
        this.#instanceSettings = buffer(
          "View instance settings",
          16,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        );
      }
      this.#packetSettings = buffer(
        "View packet settings",
        32,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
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
      this.#emptyShadowTiles = this.allocate("Geometry/no shadow domain", SHADOW_TILE_DOMAIN_BYTES, GPUBufferUsage.STORAGE);
      if (this.#ownsInstances) {
        this.#instanceGroup = device.createBindGroup({
          layout: this.#pack.instanceLayout,
          entries: [camera, this.#instanceSettings!, scene.instances, runtime.activeSlots, this.instances].map(
            (value, binding) => ({ binding, resource: { buffer: value } })
          )
        });
      }
      this.#packetGroup = device.createBindGroup({
        layout: this.#pack.packetLayout,
        entries: [
          this.#packetSettings,
          this.refs,
          this.resident,
          this.instances,
          role === "transparent" ? publication.transparentDirectory : publication.rasterDirectory,
          this.payload,
          this.packetControl,
          ...product.banks
        ].map((value, binding) => ({ binding, resource: { buffer: value } }))
      });
      const builtRoutes =
        raster && role === "opaque"
          ? this.createRoutes(publication, product.banks)
          : { routes: [], bundles: null };
      this.#routes = builtRoutes.routes;
      this.#rasterBundles = builtRoutes.bundles;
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
    const boundsChanged = this.plan.boundsChanged();
    if (view) {
      this.#motion.observe(view, performance.now());
      const revision = this.graphics.gpu_scene.queryBindings(command).mutationSerial;
      const requiredFlags = (frame!.requiredFlags ?? 0) >>> 0;
      const excludedFlags = (frame!.excludedFlags ?? GPU_INSTANCE_FLAGS.Transparent) >>> 0;
      const flagsChanged =
        revision !== this.#certificateRevision ||
        requiredFlags !== this.#certificateRequiredFlags ||
        excludedFlags !== this.#certificateExcludedFlags;
      let exactChanged = false;
      for (let plane = 0; plane < 6; plane++) {
        for (let lane = 0; lane < 4; lane++) {
          const index = plane * 4 + lane,
            value = view.frustumPlanes[plane]![lane]!;
          exactChanged ||= this.#certificatePlanes[index] !== value;
          this.#certificatePlanes[index] = value;
        }
      }
      this.#certificateRevision = revision;
      this.#certificateRequiredFlags = requiredFlags;
      this.#certificateExcludedFlags = excludedFlags;
      for (let i = 0; i < 21; i++) {
        const value =
          i < 16
            ? (frame?.worldToClipMatrix?.[i] ?? NaN)
            : i === 16
              ? frame!.viewportWidth
              : i === 17
                ? view.viewportHeight
                : i === 18
                  ? frame!.sse
                  : i === 19
                    ? view.kind === "orthographic"
                      ? view.verticalWorldSize
                      : view.nearPlane
                    : Number(view.kind === "orthographic");
        exactChanged ||= !Object.is(this.#certificateProjection[i], value);
        this.#certificateProjection[i] = value;
      }
      // The all-LOD instance proof uses each asset's cached render envelope,
      // which a bounds revision does not change. Bounds revisions only stale
      // exact certificates and dirty their own plan pages in plan.update().
      const envelopeValid = !flagsChanged && this.#envelope !== undefined && this.#envelope.contains(view);
      if (!envelopeValid) {
        const records = this.graphics.gpu_scene.geometryTraversalRecords(this.runtime.instanceHandle);
        // Re-prove every instance's all-LOD bounds against a view envelope
        // that also contains every nearby camera (GeometryTraversalViewEnvelope),
        // so ordinary motion inside it needs no proof and no plan rebuild.
        // Orthographic or degenerate views get no envelope and are proven
        // exactly every time they change, as before. Only inputs whose result
        // changed, or that held an exact certificate, dirty their plan page.
        const counters = geometryViewEnvelopeCounters;
        counters.rebuilds++;
        if (flagsChanged) {
          counters.rebuildsFlags++;
        } else if (this.#envelope) {
          counters.rebuildsOutside++;
        } else {
          counters.rebuildsMissing++;
        }
        this.#envelope = GeometryTraversalViewEnvelope.createForMotion(view, this.#motion);
        if (this.#envelope) {
          counters.created++;
          counters.lastTranslation = this.#envelope.translation;
          counters.lastRotationDegrees = (this.#envelope.rotation * 180) / Math.PI;
          counters.lastShift = this.#envelope.originDistance(view.cameraPosition);
        } else {
          counters.failed++;
        }
        const planes = this.#envelope?.view.frustumPlanes ?? view.frustumPlanes;
        const boxWords = this.#planInputs.length * GEOMETRY_INSTANCE_BOX_WORDS;
        const refreshBoxes = flagsChanged || this.#instanceBoxes.length !== boxWords;
        if (this.#instanceBoxes.length !== boxWords) {
          this.#instanceBoxes = new Float64Array(boxWords);
        }
        const boxes = this.#instanceBoxes;
        for (let inputIndex = 0; inputIndex < this.#planInputs.length; inputIndex++) {
          const input = this.#planInputs[inputIndex]!;
          if (flagsChanged || input.roleExcluded === undefined) {
            const flags = records.getUint32(
              input.ordinal * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags,
              true
            );
            input.roleExcluded =
              (flags & GPU_INSTANCE_FLAGS.Active) === 0 ||
              (flags & requiredFlags) !== requiredFlags ||
              (flags & excludedFlags) !== 0;
          }
          let certifiedEmpty = true;
          if (!input.roleExcluded) {
            if (refreshBoxes) {
              writeGeometryInstanceBox(boxes, inputIndex, records, input.ordinal, input.asset);
            }
            certifiedEmpty = geometryInstanceBoxOutside(boxes, inputIndex, planes);
          }
          if (certifiedEmpty !== input.certifiedEmpty || input.certificate !== undefined) {
            this.plan.invalidateInput(inputIndex);
          }
          input.certifiedEmpty = certifiedEmpty;
          input.certificate = undefined;
        }
        this.#certificateRefinement = 0;
        this.#certificateMode = this.#envelope ? "envelope" : "exact";
        command?.onAborted.addOne(() => {
          this.#certificateRevision = -1;
          this.#envelope = undefined;
          this.plan.invalidateAll();
        });
      } else if (exactChanged || boundsChanged) {
        // Moving inside the envelope: certifiedEmpty still holds, and so do
        // envelope proofs. Exact certificates belong to the previous view:
        // drop them and rebuild envelope proofs from the start.
        for (let inputIndex = 0; inputIndex < this.#planInputs.length; inputIndex++) {
          const input = this.#planInputs[inputIndex]!;
          if (input.certificate !== undefined && !this.#envelopeCertificates.has(input.certificate)) {
            input.certificate = undefined;
            this.plan.invalidateInput(inputIndex);
          }
        }
        if (this.#certificateMode === "exact" || !this.#envelope) this.#certificateRefinement = 0;
        this.#certificateMode = this.#envelope ? "envelope" : "exact";
        command?.onAborted.addOne(() => {
          this.#certificateRevision = -1;
          this.#envelope = undefined;
          this.plan.invalidateAll();
        });
      }
      const viewStable = envelopeValid && !exactChanged && !boundsChanged;
      if (
        this.#certificateMode === "envelope" &&
        this.#envelope &&
        this.#certificateRefinement >= this.#planInputs.length &&
        viewStable
      ) {
        // Envelope proofs are complete and the view has settled: tighten them
        // with exact proofs (frustum + LOD metric) for this frozen view.
        this.#certificateMode = "exact";
        this.#certificateRefinement = 0;
      }
      if (
        this.#certificateRefinement < this.#planInputs.length &&
        (this.#certificateMode === "envelope" ? this.#envelope !== undefined : viewStable || !this.#envelope)
      ) {
        // The optional capacity proof finishes over several ordinary frames.
        // No current-frame readback or selected cut is used. Envelope proofs
        // hold for every camera inside the envelope; exact proofs are built
        // only for a stable view and dropped above on any change.
        const envelopeMode = this.#certificateMode === "envelope";
        // A 4x budget for envelope proofs completed 7-10 proofs per 6 s of
        // motion instead of about 1, but added about 4 ms of render() CPU per
        // frame and lowered walking FPS (review 10.18), so both modes share it.
        const proofBudget = 16384;
        const budget = { remaining: proofBudget };
        const records = this.graphics.gpu_scene.geometryTraversalRecords(this.runtime.instanceHandle);
        // Transparent traversal ignores SSE, including zero-error groups. Its
        // capacity proof may reject frustum bounds but never a metric branch.
        // The envelope view has widened planes and no LOD metric: a metric
        // proof at one eye position does not hold for nearby cameras.
        const certificateView = envelopeMode
          ? new GeometryTraversalCertificateView(this.#envelope!.view)
          : new GeometryTraversalCertificateView(
              view,
              this.role === "opaque" && frame?.worldToClipMatrix
                ? { matrix: frame.worldToClipMatrix, width: frame.viewportWidth, sse: frame.sse }
                : undefined
            );
        let remainingInstances = proofBudget;
        while (this.#certificateRefinement < this.#planInputs.length && budget.remaining > 0 && remainingInstances-- > 0) {
          const inputIndex = this.#certificateRefinement++;
          const input = this.#planInputs[inputIndex]!;
          if (input.roleExcluded || input.certifiedEmpty) continue;
          const proof = this.certificateBuilder(input.asset);
          proof.prepare(records, input.ordinal, certificateView);
          const candidate = proof.prove(budget, 4096);
          // A proof identical to the admitted conservative bounds changes no
          // seed or queue credit. Keep the previous immutable result when its
          // values match; do not allocate a Map/pair set merely for a revision.
          let useful = false;
          if (candidate) {
            for (const [node, pair] of candidate.nodes) {
              if (pair[0] !== input.asset.bounds.counts[node] || pair[1] !== input.asset.bounds.queueNodes[node]) {
                useful = true;
                break;
              }
            }
          }
          const previous = input.certificate;
          let equal = useful ? previous?.nodes.size === candidate!.nodes.size : previous === undefined;
          if (equal && useful) {
            for (const [node, pair] of candidate!.nodes) {
              const retained = previous!.nodes.get(node);
              if (!retained || retained[0] !== pair[0] || retained[1] !== pair[1]) {
                equal = false;
                break;
              }
            }
          }
          if (!equal) {
            input.certificate = useful ? proof.snapshot() : undefined;
            if (input.certificate && envelopeMode) this.#envelopeCertificates.add(input.certificate);
            this.plan.invalidateInput(inputIndex);
          }
        }
        if (this.#certificateRefinement >= this.#planInputs.length) {
          if (envelopeMode) {
            geometryViewEnvelopeCounters.envelopeProofsCompleted++;
          } else {
            geometryViewEnvelopeCounters.exactProofsCompleted++;
          }
        }
        command?.onAborted.addOne(() => {
          this.#certificateRevision = -1;
          this.#envelope = undefined;
          this.plan.invalidateAll();
        });
      }
    }
    if (!this.plan.update() && this.#settings) {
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
    this.#frontierWord = this.#nodeCapacity * 12 + this.plan.seedWords;
    this.#seeds = replace(
      this.#seeds,
      "View certified spatial seeds",
      64 + this.#frontierWord * 4 + Math.max(16, frontier.byteLength),
      storage
    );
    const seedPages = previousSeeds !== this.#seeds ? this.plan.pages : this.plan.uploads;
    for (const page of seedPages) {
      if (page.plan!.seeds.byteLength) {
        device.queue.writeBuffer(this.#seeds,
          64 + this.#nodeCapacity * 3 * 16 + page.offset * 4, page.plan!.seeds);
      }
    }
    if (
      frontier.length &&
      (frontierChanged || previousSeeds !== this.#seeds || previousFrontierWord !== this.#frontierWord)
    ) {
      device.queue.writeBuffer(this.#seeds, 64 + this.#frontierWord * 4, frontier);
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
    const maximumWords = (32 * 1024 ** 2) / 4;
    const recordBudget = hzbEnabled ? Math.floor((maximumWords - rejectionWords) / 8) : 0;
    const rejects = this.plan.batches.map((batch, index) => {
      const capacity = hzbEnabled
        ? Math.min(
            batch.nodeBound,
            Math.floor((recordBudget * batch.nodeBound) / Math.max(1, this.plan.nodeBound))
          )
        : 0;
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
    const selectionOutput = this.#directRefs ? this.refs : this.#selected!;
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
            ...product.banks
          ].map((buffer, index) => ({ binding: index + 2, resource: { buffer } }))
        ]
      });
    const stableBindings =
      previousSeeds === this.#seeds &&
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
          : selectionGroup(index * 512 + 256)
    }));
    for (const asset of this.plan.bounds) {
      this.#boundsRevisions.set(asset.bounds, asset.bounds.revision);
    }
  }

  private certificateBuilder(asset: GeometryTraversalAsset): GeometryTraversalCertificateBuilder {
    let proof = this.#certificateBuilders.get(asset);
    if (!proof) {
      proof = new GeometryTraversalCertificateBuilder(asset);
      this.#certificateBuilders.set(asset, proof);
    }
    return proof;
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
  ): { routes: readonly Route[]; bundles: readonly GPURenderBundle[] | null } {
    const device = this.graphics.device,
      routes: Route[] = [];
    let totalRoutes = 0;
    for (const route of publication.rasterClasses) {
      for (let side = 0; side < 2; side++) {
        if ((route.sides & (1 << side)) !== 0) totalRoutes++;
      }
    }
    if (totalRoutes === 0) return { routes, bundles: null };
    const stride = Math.max(256, Number(device.limits.minUniformBufferOffsetAlignment ?? 256));
    const strideWords = stride / 4;
    const routeConstants = this.allocate(
      "Packet raster routes",
      totalRoutes * stride,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const routeConstantWords = new Uint32Array(totalRoutes * strideWords);
    let routeCursor = 0;
    for (let rasterClass = 0; rasterClass < publication.rasterClasses.length; rasterClass++) {
      const route = publication.rasterClasses[rasterClass]!;
      const shader = nativePacketVisibilityShader(
        route.program,
        route.layoutEntries,
        banks.length,
        this.capacity.provoking,
        undefined,
        route.hashed,
        this.graphics.foliage.sampling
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
      const common = [
        device.createBindGroup({ layout: layouts[1]!, entries:
          route.hashed && this.graphics.foliage.sampling === "fast"
            ? [{ binding: 0, resource: this.graphics.foliageNoise.view }] : [] }),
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
      }
    }
    device.queue.writeBuffer(routeConstants, 0, routeConstantWords);
    let bundles: readonly GPURenderBundle[] | null = null;
    if (typeof device.createRenderBundleEncoder === "function") {
      const bundle = device.createRenderBundleEncoder({
        label: "Geometry/indexed packet raster bundle",
        colorFormats: ["rg32uint"],
        depthStencilFormat: "depth32float"
      });
      bundle.setIndexBuffer(
        this.payload,
        "uint32",
        this.capacity.indexWord * 4,
        this.capacity.triangleCapacity * 12
      );
      for (const route of routes) {
        bundle.setPipeline(route.pipeline);
        route.groups.forEach((group, index) => bundle.setBindGroup(index, group));
        bundle.drawIndexedIndirect(this.packetControl, (16 + route.bin * VIEW_GEOMETRY_BIN_WORDS + 6) * 4);
      }
      bundles = Object.freeze([bundle.finish()]);
    }
    return { routes, bundles };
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
    this.#frame = frame;
    this.#currentGeneration = frame.generation;
    this.#selectedEncoder = undefined;
    this.#selectedGeneration = 0;
    this.#packetEncoder = undefined;
    this.#packetGeneration = 0;
    const encoder = command.gpu_encoder,
      device = this.graphics.device;
    const words = this.#controlWords;
    words.fill(0);
    words[2] = frame.generation;
    device.queue.writeBuffer(this.refs, 0, words);
    if (this.#selected) {
      device.queue.writeBuffer(this.#selected, 0, words);
    }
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
      Number(device.limits.maxComputeWorkgroupsPerDimension),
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
    if (this.#ownsInstances) {
      this.#instanceWords[0] = this.runtime.instanceCount;
      this.#instanceWords[1] = frame.generation;
      this.#instanceWords[2] = 0;
      this.#instanceWords[3] = 0;
      device.queue.writeBuffer(this.#instanceSettings!, 0, this.#instanceWords);
    }
    if (this.raster) {
      const vpW = Math.min(65535, Math.max(1, Math.round(frame.viewportWidth)));
      const vpH = Math.min(65535, Math.max(1, Math.round(frame.hierarchyView.viewportHeight)));
      const packedViewport = (vpW | (vpH << 16)) >>> 0;
      this.#packetWords[0] = this.capacity.refs;
      this.#packetWords[1] = this.capacity.bins;
      this.#packetWords[2] = Number(device.limits.maxComputeWorkgroupsPerDimension);
      this.#packetWords[3] = frame.generation;
      this.#packetWords[4] = this.capacity.indexWord;
      this.#packetWords[5] = this.capacity.primitiveWord;
      this.#packetWords[6] = packedViewport;
      this.#packetWords[7] = this.capacity.triangleCapacity;
      device.queue.writeBuffer(this.#packetSettings, 0, this.#packetWords);
      encoder.copyBufferToBuffer(this.camera, 384, this.#rasterView, 0, 64);
      encoder.copyBufferToBuffer(this.camera, 128, this.#rasterView, 64, 64);
      encoder.copyBufferToBuffer(this.camera, 240, this.#rasterView, 128, 12);
      this.#rasterPayloadWords[0] = this.capacity.indexWord;
      this.#rasterPayloadWords[1] = this.capacity.primitiveWord;
      this.#rasterPayloadWords[2] = frame.coverageFrameIndex ?? 0;
      this.#rasterPayloadWords[3] = Number(frame.coverageTemporal ?? false);
      device.queue.writeBuffer(this.#rasterView, 144, this.#rasterPayloadWords);
    }
    const settings = new DataView(this.#settingsBytes.buffer);
    for (let index = 0; index < this.#batches.length; index++) {
      const batch = this.#batches[index]!;
      for (let mode = 0; mode < 2; mode++) {
        const at = index * 512 + mode * 256;
        settings.setUint32(at, batch.first, true);
        settings.setUint32(at + 4, batch.count, true);
        settings.setUint32(at + 8, this.#refCapacity, true);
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
        settings.setUint32(at + 116, this.#nodeCapacity * 3, true);
        settings.setUint32(at + 120, this.#frontierWord, true);
      }
    }
    device.queue.writeBuffer(this.#settings, 0, this.#settingsBytes);
    this.demand.watchAbort(command);
    this.demand.begin(encoder);
    if (this.#ownsInstances) {
      const pass = beginNativeComputePass(encoder, 245, { label: "Geometry/frozen instance transforms" });
      pass.setPipeline(this.#pack.instance.requirePrepared());
      pass.setBindGroup(0, this.#instanceGroup!);
      const groups = Math.ceil(this.runtime.instanceCount / 64),
        max = Number(device.limits.maxComputeWorkgroupsPerDimension);
      pass.dispatchWorkgroups(Math.min(groups, max), Math.ceil(groups / max));
      pass.end();
    }
    command.observeSubmission({
      submitted: (completion) => {
        this.#lastCompletion = completion;
      },
      aborted: () => {
        this.#frame = undefined;
        this.#currentGeneration = 0;
        this.#selectedEncoder = undefined;
        this.#selectedGeneration = 0;
        this.#packetEncoder = undefined;
        this.#packetGeneration = 0;
      },
      failed: () => {}
    });
  }

  encode(
    command: GPUCommandContext,
    visibility: GPUTextureView,
    depth: GPUTextureView,
    recovery = false,
    currentHzb?: GPUTextureView
  ): void {
    if (!this.raster)
      throw new Error("Light-view geometry must be consumed through its bounded selection batches");
    let first = !recovery;
    this.selectBatches(
      command,
      (_batchFirst, window, windows) => {
        const encoder = command.gpu_encoder;
        this.encodePacket(encoder, window, windows);
        const draw = beginNativeRenderPass(encoder, 255, {
          label: "Geometry/indexed packet raster",
          colorAttachments: [
            {
              view: visibility,
              loadOp: first ? "clear" : "load",
              storeOp: "store",
              clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 }
            }
          ],
          depthStencilAttachment: {
            view: depth,
            depthLoadOp: first ? "clear" : "load",
            depthStoreOp: "store",
            depthClearValue: 0
          }
        });
        if (this.#rasterBundles) {
          draw.executeBundles(this.#rasterBundles);
        } else {
          draw.setIndexBuffer(
            this.payload,
            "uint32",
            this.capacity.indexWord * 4,
            this.capacity.triangleCapacity * 12
          );
          for (const route of this.#routes) {
            draw.setPipeline(route.pipeline);
            route.groups.forEach((group, index) => draw.setBindGroup(index, group));
            draw.drawIndexedIndirect(this.packetControl, (16 + route.bin * VIEW_GEOMETRY_BIN_WORDS + 6) * 4);
          }
        }
        draw.end();
        first = false;
      },
      recovery,
      currentHzb,
      true
    );
    if (first && !recovery) {
      const clear = command.gpu_encoder.beginRenderPass({
        colorAttachments: [
          {
            view: visibility,
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 }
          }
        ],
        depthStencilAttachment: {
          view: depth,
          depthLoadOp: "clear",
          depthStoreOp: "store",
          depthClearValue: 0
        }
      });
      clear.end();
    }
  }

  /** Every consumer finishes a batch before the next selection overwrites refs.
   * Final pixels use resident identity; VSM consumes the same compact ABI in its
   * independent light view. Empty worlds still publish one complete batch. */
  selectBatches(
    command: GPUCommandContext,
    consume: (first: boolean, window?: number, windows?: number) => void,
    recovery = false,
    currentHzb?: GPUTextureView,
    fuseWindowIntoPacket = false
  ): void {
    const frame = this.#frame;
    if (!frame || this.#destroyed) throw new Error("View geometry is not frozen for this frame");
    const encoder = command.gpu_encoder;
    if (
      this.#directRefs &&
      this.role === "transparent" &&
      !recovery &&
      this.#selectedEncoder === encoder &&
      this.#selectedGeneration === frame.generation
    ) {
      consume(true, 0, 1);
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
      pass.end();
      if (this.#directRefs) {
        consume(first, 0, 1);
        first = false;
        continue;
      }
      const windowBound = recovery
        ? Math.min(batch.upperBound, batch.rejectionCapacity * 128)
        : batch.upperBound;
      const windows = Math.max(1, Math.ceil(windowBound / this.capacity.refs));
      if (fuseWindowIntoPacket) {
        for (let window = 0; window < windows; window++) {
          consume(first, window, windows);
          first = false;
        }
        continue;
      }
      for (let window = 0; window < windows; window++) {
        pass = beginNativeComputePass(encoder, 246, { label: "Geometry/publish compact ref window" });
        this.encodeWindow(pass, window);
        pass.end();
        consume(first, window, windows);
        first = false;
      }
      pass = beginNativeComputePass(encoder, 246, { label: "Geometry/commit final window completion" });
      pass.setPipeline(this.#pack.window[1]!.requirePrepared());
      pass.setBindGroup(0, this.#windowGroups[0]!);
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    if (this.#directRefs && this.role === "transparent" && !recovery) {
      this.#selectedEncoder = encoder;
      this.#selectedGeneration = frame.generation;
    }
    if (first && !recovery) consume(true, 0, 1);
  }

  /** Consume each exact transparent packet before its shared payload is overwritten. */
  encodePackets(command: GPUCommandContext, consume: (first: boolean) => void): void {
    if (this.role !== "transparent") {
      throw new Error("Forward packets require the transparent selection profile");
    }
    const frame = this.#frame;
    const encoder = command.gpu_encoder;
    if (
      this.#directRefs &&
      frame &&
      this.#packetEncoder === encoder &&
      this.#packetGeneration === frame.generation
    ) {
      consume(true);
      return;
    }
    this.selectBatches(
      command,
      (first, window, windows) => {
        this.encodePacket(encoder, window, windows);
        consume(first);
      },
      false,
      undefined,
      true
    );
    if (this.#directRefs && frame) {
      this.#packetEncoder = encoder;
      this.#packetGeneration = frame.generation;
    }
  }

  /** Commit the previous window and publish this one. The copy is sized on the
   * GPU from the actual selected count, so windows past it dispatch nothing;
   * the CPU still encodes every certified window and never drops one. */
  private encodeWindow(pass: GPUComputePassEncoder, window: number): void {
    pass.setBindGroup(0, this.#windowGroups[window]!);
    pass.setBindGroup(1, this.#dispatchGroup);
    pass.setPipeline(this.#pack.window[2]!.requirePrepared());
    pass.dispatchWorkgroups(1);
    pass.setPipeline(this.#pack.window[0]!.requirePrepared());
    pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET);
  }

  private encodePacket(encoder: GPUCommandEncoder, window?: number, windows?: number): void {
    const pipelines = this.#pack.packet;
    const pass = beginNativeComputePass(encoder, 249, { label: "Geometry/ordered indexed packet" });
    if (!this.#directRefs && window !== undefined) {
      this.encodeWindow(pass, window);
    }
    pass.setPipeline(pipelines[0]!.requirePrepared());
    pass.setBindGroup(0, this.#packetGroup);
    pass.setBindGroup(1, this.#dispatchGroup);
    pass.dispatchWorkgroups(1);
    for (let stage = 1; stage < pipelines.length; stage++) {
      pass.setPipeline(pipelines[stage]!.requirePrepared());
      const offset = stage === 1 ? 12 : stage === 3 ? 28 : 0;
      pass.dispatchWorkgroupsIndirect(this.#dispatchArguments, offset);
    }
    if (!this.#directRefs && window !== undefined && windows !== undefined && window === windows - 1) {
      pass.setPipeline(this.#pack.window[1]!.requirePrepared());
      pass.setBindGroup(0, this.#windowGroups[0]!);
      pass.dispatchWorkgroups(1);
    }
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
    this.#emptyHzb?.destroy();
  }
}
