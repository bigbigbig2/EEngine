import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import {
  giSurfaceCacheOwnerWgsl, GI_SURFACE_CACHE_CAPACITY, GI_SURFACE_CACHE_CLAMP_WGSL, GI_SURFACE_CACHE_GEOMETRY_WORDS,
  GI_SURFACE_CACHE_INDIRECT_WORDS, GI_SURFACE_CACHE_LOCAL_WORDS, GI_SURFACE_CACHE_MATERIAL_WORDS, GI_SURFACE_CACHE_N_BIRTH,
  GI_SURFACE_CACHE_N_BIRTH_STATIONARY, GI_SURFACE_CACHE_N_BIRTH_STEADY, GI_SURFACE_CACHE_RESET_LOCAL_WGSL, GI_SURFACE_CACHE_U_CELLS,
  GI_SURFACE_CACHE_UPDATE_WINDOW, GI_SURFACE_CACHE_WORKGROUP,
} from "../../shaders/gi/gi_surface_cache.js";
import { GI_DIRTY_BOX_LIMIT, GI_DYNAMIC_MASK_WORDS, giPackDirtyBoxes, type GiDirtyBox } from "./GiDynamicClassifier.js";
import type { GiLightGridResources } from "./GiLightGrid.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GiExactTrace } from "./GiExactTrace.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneGeneration } from "./GiSceneLease.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiWorldSdf } from "./GiWorldSdf.js";

interface OwnerPipelines {
  readonly resetQueues: GPUComputePipeline;
  readonly decay: GPUComputePipeline;
  readonly birthRays: GPUComputePipeline;
  readonly birthApply: GPUComputePipeline;
  readonly updateTrace: GPUComputePipeline;
  readonly apply: GPUComputePipeline;
}
const ownerPipelines = new WeakMap<GPUDevice, Map<boolean, Promise<OwnerPipelines>>>();
const clampPipelines = new WeakMap<GPUDevice, Promise<readonly [GPUComputePipeline, GPUComputePipeline]>>();
/** Dummy 1x1 environment texture bound at group 2 binding 2 whenever there is no authored
 * environment to sample (physical sky active, or no environment at all): the WGSL always
 * declares that binding (gi_world_environment.ts), so a valid view must be supplied even
 * when its sampled value is never read for this frame's chosen branch. */
const dummyEnvironmentViews = new WeakMap<GPUDevice, GPUTextureView>();
const sharedLayouts = new WeakMap<GPUDevice, {
  readonly group1: GPUBindGroupLayout;
  readonly group3Decay: GPUBindGroupLayout;
  readonly group3Birth: GPUBindGroupLayout;
  readonly group3Update: GPUBindGroupLayout;
  readonly group0: GPUBindGroupLayout;
  readonly empty: GPUBindGroupLayout;
}>();

/**
 * G1 step 4/5 fix: `layout: "auto"` infers a DIFFERENT bind group layout per entry point
 * (only the bindings that specific entry point's shader code statically reaches), but
 * `step()` binds the SAME full group 1 (keys/life/geometry/material/indirect/sun/world)
 * and group 3 (birth/update queues + control) resources to EVERY pipeline unconditionally.
 * An entry point that does not reach every one of those bindings (e.g.
 * `gi_surface_cache_reset_queues` touches none of group 1) then gets an auto layout with
 * empty or partial slots, and `device.createBindGroup()` fails against it -- caught for the
 * first time by this step's real-hardware Sponza run (frame.active never became true before,
 * so `step()` never actually dispatched against a real device until now). Fixed by giving
 * every entry point of this module the SAME explicit group 1 / group 3 layouts (buffer-only,
 * so no type ambiguity) instead of per-entry-point auto inference. Group 0 (World SDF tracing
 * resources, used only by `update_trace`) gets the same treatment for the same reason once
 * any OTHER entry point in the module also declares it (none currently do, but explicit group
 * 0 must still be supplied since WebGPU pipeline layouts are all-explicit-or-all-auto). Group
 * 2 (environment) differs between the physical/non-physical module variants and keeps a
 * per-variant explicit layout built where it is used. */
function sharedBufferLayouts(device: GPUDevice) {
  let layouts = sharedLayouts.get(device);
  if (layouts === undefined) {
    const storage = (binding: number): GPUBindGroupLayoutEntry =>
      ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } });
    const storageRead = (binding: number): GPUBindGroupLayoutEntry =>
      ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } });
    const uniform = (binding: number): GPUBindGroupLayoutEntry =>
      ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } });
    const group1 = device.createBindGroupLayout({ label: "GI surface cache group 1 (shared)", entries:
      [storage(0), storage(1), storage(2), storage(3), storage(4), storage(5), uniform(6), storage(7)] });
    const group3Decay = device.createBindGroupLayout({ label: "GI surface cache group 3 (decay)", entries:
      [storage(0), storage(1), storage(2), uniform(3), storageRead(10)] });
    const group3Birth = device.createBindGroupLayout({ label: "GI surface cache group 3 (birth)", entries:
      [storage(0), storage(4), storageRead(6), storageRead(7), storageRead(11)] });
    const group3Update = device.createBindGroupLayout({ label: "GI surface cache group 3 (update)", entries:
      [storage(1), storage(8), uniform(9), uniform(12), storageRead(13), storageRead(14)] });
    const group0 = device.createBindGroupLayout({ label: "GI surface cache group 0 (World SDF tracing, shared)", entries: [
      storageRead(0), storageRead(1),
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint", viewDimension: "3d" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint", viewDimension: "3d" } },
      uniform(4),
    ] });
    const empty = device.createBindGroupLayout({ label: "GI surface cache empty placeholder", entries: [] });
    layouts = { group1, group3Decay, group3Birth, group3Update, group0, empty };
    sharedLayouts.set(device, layouts);
  }
  return layouts;
}

/** Explicit group 2 (environment) layout matching `gi_world_environment.ts`'s WGSL exactly
 * for one `physical` module variant, and matching exactly what `environmentGroup()` below
 * actually binds for that variant (not necessarily everything the WGSL *declares*: when
 * physical=true, `environment_map` at binding 2 is declared but dead -- the physical branch
 * of `environment()` never reaches it -- so `environmentGroup()` never binds it either, and
 * this layout must omit it too or bind-group creation would fail on a missing entry).
 * Physical: atmosphere uniform + LUT textures + sampler (bindings 3-7) -- not exercised by
 * any GPU run yet (G1 steps 1-5 only drive the authored/non-physical branch), so this half is
 * built from the WGSL's own declared types (gi_world_environment.ts) rather than a
 * proven-working reference; check it specifically the first time a physical-sky scene drives
 * GI. */
function environmentLayout(device: GPUDevice, physical: boolean): GPUBindGroupLayout {
  const entries: GPUBindGroupLayoutEntry[] = physical ? [] : [
    { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
  ];
  if (physical) {
    entries.push(
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
    );
  }
  return device.createBindGroupLayout({ label: `GI surface cache group 2 (physical=${physical})`, entries });
}

async function compileOwner(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<OwnerPipelines> {
  const module = device.createShaderModule({ label: `GI surface cache (physical=${physical})`, code: giSurfaceCacheOwnerWgsl(physical) });
  const compile = PipelineCompilationQueue.forDevice(device);
  const { group0, group1, group3Decay, group3Birth, group3Update, empty } = sharedBufferLayouts(device);
  const group2 = environmentLayout(device, physical);
  const decayLayout = device.createPipelineLayout({ label: `GI surface cache decay layout`,
    bindGroupLayouts: [empty, group1, empty, group3Decay] });
  const birthLayout = device.createPipelineLayout({ label: `GI surface cache birth layout`,
    bindGroupLayouts: [empty, group1, empty, group3Birth] });
  const updateLayout = device.createPipelineLayout({ label: `GI surface cache update layout (physical=${physical})`,
    bindGroupLayouts: [group0, group1, group2, group3Update] });
  const run = (entryPoint: string, layout: GPUPipelineLayout) => compile.run(() => device.createComputePipelineAsync({
    label: `GI surface cache ${entryPoint}`, layout, compute: { module, entryPoint } }), `GI/surface cache ${entryPoint}`, priority);
  const [resetQueues, decay, birthRays, birthApply, updateTrace, apply] = await Promise.all([
    run("gi_surface_cache_reset_queues", decayLayout),
    run("gi_surface_cache_decay", decayLayout),
    run("gi_surface_cache_birth_rays_pass", birthLayout),
    run("gi_surface_cache_birth_apply", birthLayout),
    run("gi_surface_cache_update_trace", updateLayout),
    run("gi_surface_cache_apply", updateLayout),
  ]);
  return { resetQueues, decay, birthRays, birthApply, updateTrace, apply };
}

async function compile(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<OwnerPipelines> {
  let byPhysical = ownerPipelines.get(device);
  if (byPhysical === undefined) {
    byPhysical = new Map();
    ownerPipelines.set(device, byPhysical);
  }
  let pending = byPhysical.get(physical);
  if (pending === undefined) {
    pending = compileOwner(device, physical, priority);
    byPhysical.set(physical, pending);
    void pending.catch(() => { byPhysical!.delete(physical); });
  }
  return pending;
}

async function compileClamp(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<readonly [GPUComputePipeline, GPUComputePipeline]> {
  let pending = clampPipelines.get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const { group1, empty } = sharedBufferLayouts(device);
    const layout = device.createPipelineLayout({ label: "GI surface cache clamp layout", bindGroupLayouts: [empty, group1] });
    pending = Promise.all([
      compile.run(() => device.createComputePipelineAsync({ label: "GI surface cache clamp indirect", layout,
        compute: { module: device.createShaderModule({ code: GI_SURFACE_CACHE_CLAMP_WGSL }), entryPoint: "gi_surface_cache_clamp_indirect" } }),
        "GI/surface cache clamp", priority),
      compile.run(() => device.createComputePipelineAsync({ label: "GI surface cache reset local", layout,
        compute: { module: device.createShaderModule({ code: GI_SURFACE_CACHE_RESET_LOCAL_WGSL }), entryPoint: "gi_surface_cache_reset_local" } }),
        "GI/surface cache reset local", priority),
    ]);
    clampPipelines.set(device, pending);
    void pending.catch(() => { clampPipelines.delete(device); });
  }
  return pending;
}

function dummyEnvironment(device: GPUDevice): GPUTextureView {
  let view = dummyEnvironmentViews.get(device);
  if (view === undefined) {
    const texture = device.createTexture({ label: "GI/surface cache dummy environment", size: [1, 1], format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING });
    view = texture.createView();
    dummyEnvironmentViews.set(device, view);
  }
  return view;
}

const groups = (n: number) => Math.ceil(n / GI_SURFACE_CACHE_WORKGROUP);
const RESET_GROUPS = groups(Math.max(GI_SURFACE_CACHE_N_BIRTH, GI_SURFACE_CACHE_U_CELLS));
const DECAY_GROUPS = groups(GI_SURFACE_CACHE_CAPACITY);
const BIRTH_GROUPS = groups(GI_SURFACE_CACHE_N_BIRTH);
const UPDATE_GROUPS = groups(GI_SURFACE_CACHE_U_CELLS);

/** Inputs the World reference camera, sun and environment that `step()` needs each serial;
 * supplied by `GiRenderer.encode` from its `GiRendererFrameInput`. */
export interface GiSurfaceCacheStepInput {
  readonly query: import("./GiSceneQuery.js").GiSceneQuery;
  readonly materials: GiSceneMaterials;
  readonly worldSdf: GiWorldSdf;
  readonly referenceCamera: readonly [number, number, number];
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly sunEpoch: number;
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly frameIndex: number;
  /** 0 = steady, 1 = fast initial lighting response, 2 = multi-bounce settle response. */
  readonly lightingResponse?: 0 | 1 | 2 | boolean;
  /** Optional G3b World light grid resources; falls back to an internal empty grid when omitted. */
  readonly lightGrid?: GiLightGridResources;
  /** Supplied only when `materials.virtual` is true (VT-routed Native materials): the VT
   * residency owner's per-command query feedback ring (see `VirtualTextureResidency
   * .beginQueryFeedback`). NOT exercised by any GPU run yet (G1 steps 1-3 never reached a
   * birth query) — check this path specifically once Sponza's actual materials are tested
   * in step 5, in case a VT-routed material is hit during cell birth. */
  readonly feedback?: GPUBuffer;
}

/**
 * G1 step 4 owner: the World surface radiance cache (design §3.2). Orchestrates, once per
 * serial: reset the birth/update queues -> decay/select -> birth (build exact rays, run them
 * through the shared `GiExactTrace` + `GiSceneMaterials`, apply the result) -> update (trace
 * sun + cosine bounce rays inline via `gi_world_trace`, apply V_sun / E_ind). Exposes no
 * tracing or shading of its own to the caller beyond `invalidateFull` / `invalidateEnvironment`
 * (anchor A1 responses) and `diagnostics`: every real consumer reads cells through the shared
 * `gi_world_radiance` WGSL entry (anchor A2), which lives in the owner module compiled here but
 * is also available standalone via `GI_SURFACE_CACHE_LOOKUP_WGSL` for a future G2/G4 consumer
 * that only needs to query, never to run World's own birth/update passes.
 */
export class GiSurfaceCache extends GiGpuOwner {
  private readonly keys: GPUBuffer;
  private readonly life: GPUBuffer;
  private readonly geometry: GPUBuffer;
  private readonly material: GPUBuffer;
  private readonly indirect: GPUBuffer;
  private readonly local: GPUBuffer;
  private readonly sun: GPUBuffer;
  private readonly worldUniform: GPUBuffer;
  private readonly dirtyBoxesBuffer: GPUBuffer;
  private readonly dynamicMaskBuffer: GPUBuffer;
  private readonly emptyLightUniform: GPUBuffer;
  private readonly emptyLightRecords: GPUBuffer;
  private readonly emptyLightGridData: GPUBuffer;
  private pendingDirtyBoxCount = 0;
  private readonly birthQueue: GPUBuffer;
  private readonly updateQueue: GPUBuffer;
  private readonly counters: GPUBuffer;
  private readonly decayControl: GPUBuffer;
  private readonly frameControl: GPUBuffer;
  private readonly birthRaysBuffer: GPUBuffer;
  private readonly birthHits: GPUBuffer;
  private readonly birthMaterials: GPUBuffer;
  private readonly staging: GPUBuffer;
  private readonly exactTrace: GiExactTrace;
  private readonly emptyGroup: GPUBindGroup;
  private readonly cacheGroup1: GPUBindGroup;
  private readonly g3DecaySlots: readonly GPUBindGroup[];
  private readonly g3Birth: GPUBindGroup;
  private readonly worldUniformBuf = new ArrayBuffer(48);
  private readonly worldUniformF32 = new Float32Array(this.worldUniformBuf);
  private readonly worldUniformU32 = new Uint32Array(this.worldUniformBuf);
  private readonly decayControlScratch = new Uint32Array(4);
  private readonly frameControlScratch = new Uint32Array(4);
  private readonly pipelinesByPhysical = new Map<boolean, OwnerPipelines>();
  private readonly pendingPhysical = new Set<boolean>();
  private readonly pendingJobs = new Set<Promise<void>>();
  private clampPipeline: GPUComputePipeline | null = null;
  private resetLocalPipeline: GPUComputePipeline | null = null;
  private cursor = 0;
  private stopped = false;
  tilesCleared = 0;
  environmentClamps = 0;
  localLightResets = 0;
  localBoxInvalidations = 0;
  steps = 0;
  private stepsSinceClear = 0;
  private stationarySteps = 0;
  private lastCameraX = Number.NaN;
  private lastCameraY = Number.NaN;
  private lastCameraZ = Number.NaN;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined, exactTrace: GiExactTrace) {
    super(device, "GI/surface cache", GI_SURFACE_CACHE_CAPACITY * 56 + 6 * 1024 * 1024, accounting);
    this.exactTrace = exactTrace;
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
      const storageWrite = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
      this.keys = this.allocate("keys", GI_SURFACE_CACHE_CAPACITY * 4, storageWrite);
      this.life = this.allocate("life", GI_SURFACE_CACHE_CAPACITY * 4, storageWrite);
      this.geometry = this.allocate("geometry", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_GEOMETRY_WORDS * 4, storage);
      this.material = this.allocate("material", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_MATERIAL_WORDS * 4, storage);
      this.indirect = this.allocate("indirect", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_INDIRECT_WORDS * 4, storage);
      this.local = this.allocate("local", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_LOCAL_WORDS * 4, storageWrite);
      this.sun = this.allocate("sun", GI_SURFACE_CACHE_CAPACITY * 4, storage);
      this.worldUniform = this.allocate("world uniform", 48, uniform);
      this.dirtyBoxesBuffer = this.allocate("dirty boxes", GI_DIRTY_BOX_LIMIT * 32, storageWrite);
      this.dynamicMaskBuffer = this.allocate("dynamic mask", GI_DYNAMIC_MASK_WORDS * 4, storageWrite);
      device.queue.writeBuffer(this.dynamicMaskBuffer, 0, new Uint32Array(GI_DYNAMIC_MASK_WORDS));
      this.emptyLightUniform = this.allocate("empty light uniform", 32, uniform);
      device.queue.writeBuffer(this.emptyLightUniform, 0, new Uint32Array(8));
      this.emptyLightRecords = this.allocate("empty light records", 64, storageWrite);
      this.emptyLightGridData = this.allocate("empty light grid", 128 * 4, storageWrite);
      this.birthQueue = this.allocate("birth queue", GI_SURFACE_CACHE_N_BIRTH * 4, storage);
      this.updateQueue = this.allocate("update queue", GI_SURFACE_CACHE_U_CELLS * 4, storage);
      this.counters = this.allocate("decay counters", 48, storage | GPUBufferUsage.INDIRECT);
      // 12 x 256 B aligned slots so transient lighting-response sub-steps inside one command
      // encoder never overwrite each other's uniform bindings (zero steady-state overhead).
      this.decayControl = this.allocate("decay control", 12 * 256, uniform);
      this.frameControl = this.allocate("frame control", 12 * 256, uniform);
      this.birthRaysBuffer = this.allocate("birth rays", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_RAY_BYTES, storage);
      this.birthHits = this.allocate("birth hits", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_HIT_BYTES, storage);
      this.birthMaterials = this.allocate("birth materials", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_MATERIAL_BYTES, storage);
      this.staging = this.allocate("update staging", GI_SURFACE_CACHE_U_CELLS * 32, storage);

      const layouts = sharedBufferLayouts(device);
      this.emptyGroup = device.createBindGroup({ label: "GI surface cache empty", layout: layouts.empty, entries: [] });
      this.cacheGroup1 = device.createBindGroup({
        label: "GI surface cache group 1",
        layout: layouts.group1,
        entries: [this.keys, this.life, this.geometry, this.material, this.indirect, this.sun, this.worldUniform, this.local]
          .map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      const decaySlots: GPUBindGroup[] = [];
      for (let sub = 0; sub < 12; sub++) {
        decaySlots.push(
          device.createBindGroup({
            label: `GI surface cache decay g3 (${sub})`,
            layout: layouts.group3Decay,
            entries: [
              { binding: 0, resource: { buffer: this.birthQueue } },
              { binding: 1, resource: { buffer: this.updateQueue } },
              { binding: 2, resource: { buffer: this.counters } },
              { binding: 3, resource: { buffer: this.decayControl, offset: sub * 256, size: 16 } },
              { binding: 10, resource: { buffer: this.dirtyBoxesBuffer } },
            ],
          })
        );
      }
      this.g3DecaySlots = decaySlots;
      this.g3Birth = device.createBindGroup({
        label: "GI surface cache birth g3",
        layout: layouts.group3Birth,
        entries: [
          { binding: 0, resource: { buffer: this.birthQueue } },
          { binding: 4, resource: { buffer: this.birthRaysBuffer } },
          { binding: 6, resource: { buffer: this.birthHits } },
          { binding: 7, resource: { buffer: this.birthMaterials } },
          { binding: 11, resource: { buffer: this.dynamicMaskBuffer } },
        ],
      });
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static prewarm(
    device: GPUDevice,
    physical: boolean,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    return Promise.all([
      GiExactTrace.prewarm(device, priority),
      compile(device, physical, priority),
      compileClamp(device, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    initialPhysical?: boolean
  ): Promise<GiSurfaceCache> {
    // Launch shader compilation in parallel with GiExactTrace instead of serializing behind it.
    const clampPromise = compileClamp(device);
    const initialVariants: readonly boolean[] =
      initialPhysical !== undefined ? [initialPhysical] : [false, true];
    const variantPromises = initialVariants.map((physical) => [physical, compile(device, physical)] as const);
    const exactTrace = await GiExactTrace.create(device, GI_SURFACE_CACHE_N_BIRTH, accounting);
    const owner = new GiSurfaceCache(device, accounting, exactTrace);
    owner.trackJob(
      clampPromise.then(
        ([clamp, resetLocal]) => {
          if (owner.stopped) return;
          owner.clampPipeline = clamp;
          owner.resetLocalPipeline = resetLocal;
        },
        (error) => { console.error("GI/surface cache clamp pipeline compile failed:", error); }
      )
    );
    for (const [physical, promise] of variantPromises) {
      owner.pendingPhysical.add(physical);
      owner.trackJob(
        promise
          .then(
            (compiled) => {
              if (owner.stopped) return;
              owner.pipelinesByPhysical.set(physical, compiled);
            },
            (error) => { console.error("GI/surface cache pipeline compile failed:", error); }
          )
          .finally(() => {
            owner.pendingPhysical.delete(physical);
          })
      );
    }
    return owner;
  }

  private trackJob(job: Promise<void>): void {
    const tracked = job.catch(() => undefined).finally(() => {
      this.pendingJobs.delete(tracked);
    });
    this.pendingJobs.add(tracked);
  }

  private ensurePhysicalVariant(physical: boolean): void {
    if (this.stopped || this.pipelinesByPhysical.has(physical) || this.pendingPhysical.has(physical)) {
      return;
    }
    this.pendingPhysical.add(physical);
    this.trackJob(
      compile(this.device, physical)
        .then(
          (compiled) => {
            if (this.stopped) return;
            this.pipelinesByPhysical.set(physical, compiled);
          },
          (error) => { console.error("GI/surface cache pipeline compile failed:", error); }
        )
        .finally(() => {
          this.pendingPhysical.delete(physical);
        })
    );
  }

  /** True once compute pipelines are compiled and ready to execute. */
  get ready(): boolean {
    return !this.stopped && this.clampPipeline !== null && this.pipelinesByPhysical.size > 0;
  }

  isReadyFor(physical: boolean): boolean {
    if (this.stopped) return false;
    const ready = this.pipelinesByPhysical.has(physical);
    if (!ready) this.ensurePhysicalVariant(physical);
    return this.clampPipeline !== null && ready;
  }

  get diagnostics() {
    return Object.freeze({ cursor: this.cursor, tilesCleared: this.tilesCleared,
      environmentClamps: this.environmentClamps, localLightResets: this.localLightResets,
      localBoxInvalidations: this.localBoxInvalidations, steps: this.steps });
  }

  /** Uploads G3a dynamic-instance bitset (consumed in birth_apply -> dynamic hits become void). */
  setDynamicMask(mask: Uint32Array): void {
    if (this.stopped) return;
    const words = Math.min(mask.length, GI_DYNAMIC_MASK_WORDS);
    this.device.queue.writeBuffer(this.dynamicMaskBuffer, 0, mask.buffer as ArrayBuffer, mask.byteOffset, words * 4);
  }

  /** Queues bounded dirty world AABBs (<= 64) for the next serial's decay pass (G3a/G3b). */
  setDirtyBoxes(boxes: readonly GiDirtyBox[]): void {
    if (this.stopped || boxes.length === 0) return;
    const packed = giPackDirtyBoxes(boxes);
    if (packed.count === 0) return;
    this.device.queue.writeBuffer(this.dirtyBoxesBuffer, 0, packed.data.buffer as ArrayBuffer, packed.data.byteOffset, packed.count * 32);
    this.pendingDirtyBoxCount = packed.count;
    this.localBoxInvalidations += packed.count;
  }

  /** Read-only cell storage and counters for validation oracles and World stats labs
   * (`GI_SURFACE_CACHE_LOOKUP_WGSL`, group 1). */
  get lookupResources(): { readonly keys: GPUBuffer; readonly life: GPUBuffer; readonly geometry: GPUBuffer;
    readonly material: GPUBuffer; readonly indirect: GPUBuffer; readonly sun: GPUBuffer;
    readonly worldUniform: GPUBuffer; readonly local: GPUBuffer; readonly counters: GPUBuffer } {
    return { keys: this.keys, life: this.life, geometry: this.geometry, material: this.material,
      indirect: this.indirect, sun: this.sun, worldUniform: this.worldUniform, local: this.local, counters: this.counters };
  }

  /** Clears the key array (design §3.2 "失效": material/geometry revision change ->
   * "清空整个缓存（clearBuffer 清键数组）"). Life/geometry/material words are left as-is;
   * every lookup already treats key == 0 as empty regardless of stale life/material content,
   * and the next CAS insert overwrites them unconditionally. */
  invalidateFull(command: GPUCommandContext): void {
    this.observe(command);
    command.clearBuffer(this.keys, 0, this.keys.size);
    this.tilesCleared++;
    this.stepsSinceClear = 0;
    this.stationarySteps = 0;
  }

  /** Clamps every occupied cell's indirect sample count to <= 2 (design §3.2 "失效":
   * environment/sky change). */
  invalidateEnvironment(command: GPUCommandContext): void {
    if (this.clampPipeline === null) return; // not compiled yet; next environment change retries
    this.observe(command);
    const pass = beginNativeComputePass(command, 318, { label: "GI surface cache clamp indirect" });
    pass.setPipeline(this.clampPipeline);
    pass.setBindGroup(0, this.emptyGroup);
    pass.setBindGroup(1, this.cacheGroup1);
    pass.dispatchWorkgroups(DECAY_GROUPS);
    pass.end();
    this.environmentClamps++;
  }

  /** G3b (anchor A1): resets all cells' E_loc and clamps E_ind <= 2 when infinite/directional local lights change. */
  invalidateLocalLightsFull(command: GPUCommandContext): void {
    if (this.resetLocalPipeline === null) return;
    this.observe(command);
    const pass = beginNativeComputePass(command, 318, { label: "GI surface cache reset local lights" });
    pass.setPipeline(this.resetLocalPipeline);
    pass.setBindGroup(0, this.emptyGroup);
    pass.setBindGroup(1, this.cacheGroup1);
    pass.dispatchWorkgroups(DECAY_GROUPS);
    pass.end();
    this.localLightResets++;
  }

  private environmentGroup(pipeline: GPUComputePipeline, input: GiSurfaceCacheStepInput): GPUBindGroup {
    const device = this.device;
    if (input.physical !== null) {
      const p = input.physical;
      return device.createBindGroup({ layout: pipeline.getBindGroupLayout(2), entries: [
        { binding: 3, resource: { buffer: p.parameters } },
        { binding: 4, resource: p.luts.views.transmittance },
        { binding: 5, resource: p.luts.views.worldSkyView },
        { binding: 7, resource: p.luts.sampler },
      ] });
    }
    return device.createBindGroup({ layout: pipeline.getBindGroupLayout(2), entries: [
      { binding: 2, resource: input.authoredEnvironment ?? dummyEnvironment(device) },
    ] });
  }

  /**
   * One World serial's worth of surface-cache work (design §3.2's full lifecycle). Call at
   * most once per serial (anchor A5); no CPU readback of any counter or queue happens here.
   */
  step(command: GPUCommandContext, generation: GiSceneGeneration, input: GiSurfaceCacheStepInput): void {
    const physical = input.physical !== null;
    const pipelines = this.pipelinesByPhysical.get(physical);
    if (pipelines === undefined) this.ensurePhysicalVariant(physical);
    if (this.stopped || pipelines === undefined) {
      // Still compiling (or compile failed silently last attempt): nothing to encode this
      // serial. `prepareFrame`/`prepareOwners`-style lazy creation elsewhere already retries.
      return;
    }
    this.observe(command);
    const wf = this.worldUniformF32;
    wf[0] = input.sunDirection[0];
    wf[1] = input.sunDirection[1];
    wf[2] = input.sunDirection[2];
    wf[3] = 0;
    wf[4] = input.sunIrradiance[0];
    wf[5] = input.sunIrradiance[1];
    wf[6] = input.sunIrradiance[2];
    wf[7] = 0;
    wf[8] = input.referenceCamera[0];
    wf[9] = input.referenceCamera[1];
    wf[10] = input.referenceCamera[2];
    // referenceCamera.w carries bitcast(sunEpoch) as a u32.
    this.worldUniformU32[11] = input.sunEpoch >>> 0;
    this.device.queue.writeBuffer(this.worldUniform, 0, this.worldUniformBuf);
    const dirtyCount = this.pendingDirtyBoxCount;
    this.pendingDirtyBoxCount = 0;
    const respCode = typeof input.lightingResponse === "number" ? input.lightingResponse : (input.lightingResponse ? 1 : 0);
    const totalSubSteps = respCode === 1 ? 12 : respCode === 2 ? 6 : 1;
    const camX = input.referenceCamera[0];
    const camY = input.referenceCamera[1];
    const camZ = input.referenceCamera[2];
    const dxCam = camX - this.lastCameraX;
    const dyCam = camY - this.lastCameraY;
    const dzCam = camZ - this.lastCameraZ;
    const cameraMoved = !Number.isFinite(this.lastCameraX) || dxCam * dxCam + dyCam * dyCam + dzCam * dzCam > 0.0025;
    if (cameraMoved || dirtyCount > 0 || respCode !== 0) {
      this.stationarySteps = 0;
      this.lastCameraX = camX;
      this.lastCameraY = camY;
      this.lastCameraZ = camZ;
    } else {
      this.stationarySteps++;
    }
    // Cold start (first 48 steps) runs full 2048 births/frame; moving camera runs 64 on even frames;
    // stationary settled camera (AMD GI-1.0 idle quiescence) runs a 16-ray maintenance trickle every
    // 32nd frame (~2 Hz) and skips all 4 birth passes on CPU (0.00 ms) on the other 31 frames.
    let birthBudget: number;
    if (this.stepsSinceClear < 48) {
      birthBudget = GI_SURFACE_CACHE_N_BIRTH;
    } else if (this.stationarySteps < 32) {
      birthBudget = (this.stepsSinceClear & 1) === 0 ? GI_SURFACE_CACHE_N_BIRTH_STEADY : 0;
    } else {
      birthBudget = (this.stationarySteps & 31) === 0 ? GI_SURFACE_CACHE_N_BIRTH_STATIONARY : 0;
    }
    for (let sub = 0; sub < totalSubSteps; sub++) {
      const windowSize = sub === 0 ? GI_SURFACE_CACHE_UPDATE_WINDOW : GI_SURFACE_CACHE_CAPACITY;
      this.decayControlScratch[0] = this.cursor;
      this.decayControlScratch[1] = windowSize;
      // Encode birthBudget + 1 in upper 16 bits so 0 still means legacy default (N_BIRTH), while 1 means explicit 0 births.
      this.decayControlScratch[2] =
        sub === 0 ? ((dirtyCount & 0xffff) | (((birthBudget + 1) & 0xffff) << 16)) >>> 0 : 0;
      this.decayControlScratch[3] = sub === 0 ? 0 : 1;
      this.device.queue.writeBuffer(this.decayControl, sub * 256, this.decayControlScratch);
      this.frameControlScratch[0] = (input.frameIndex + sub * 10007) >>> 0;
      this.frameControlScratch[1] = respCode;
      this.frameControlScratch[2] = 0;
      this.frameControlScratch[3] = 0;
      this.device.queue.writeBuffer(this.frameControl, sub * 256, this.frameControlScratch);
      this.cursor = (this.cursor + GI_SURFACE_CACHE_UPDATE_WINDOW) % GI_SURFACE_CACHE_CAPACITY;
    }

    const traceResources = input.worldSdf.tracingResources;
    const worldTraceGroup = this.device.createBindGroup({ layout: pipelines.updateTrace.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: traceResources.fineTable } },
      { binding: 1, resource: { buffer: traceResources.coarseTable } },
      { binding: 2, resource: traceResources.fineAtlas.createView() },
      { binding: 3, resource: traceResources.coarseAtlas.createView() },
      { binding: 4, resource: { buffer: traceResources.window } },
    ] });
    const envGroup = this.environmentGroup(pipelines.updateTrace, input);
    const lightUniform = input.lightGrid?.uniform ?? this.emptyLightUniform;
    const lightRecords = input.lightGrid?.records ?? this.emptyLightRecords;
    const lightGridData = input.lightGrid?.gridData ?? this.emptyLightGridData;

    const g3Decay0 = this.g3DecaySlots[0]!;
    const makeG3Update = (sub: number) =>
      this.device.createBindGroup({
        layout: pipelines.updateTrace.getBindGroupLayout(3),
        entries: [
          { binding: 1, resource: { buffer: this.updateQueue } },
          { binding: 8, resource: { buffer: this.staging } },
          { binding: 9, resource: { buffer: this.frameControl, offset: sub * 256, size: 16 } },
          { binding: 12, resource: { buffer: lightUniform } },
          { binding: 13, resource: { buffer: lightRecords } },
          { binding: 14, resource: { buffer: lightGridData } },
        ],
      });
    const g3Update0 = makeG3Update(0);

    const dispatchDecay = (pipeline: GPUComputePipeline, label: string, groupCount: number, scopeId: number, g3 = g3Decay0): void => {
      const pass = command.beginComputePass({ label }, scopeId);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.emptyGroup);
      pass.setBindGroup(1, this.cacheGroup1);
      pass.setBindGroup(2, this.emptyGroup);
      pass.setBindGroup(3, g3);
      pass.dispatchWorkgroups(groupCount);
      pass.end();
    };
    const dispatchBirth = (pipeline: GPUComputePipeline, label: string, groupCount: number, scopeId: number): void => {
      const pass = command.beginComputePass({ label }, scopeId);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.emptyGroup);
      pass.setBindGroup(1, this.cacheGroup1);
      pass.setBindGroup(2, this.emptyGroup);
      pass.setBindGroup(3, this.g3Birth);
      pass.dispatchWorkgroups(groupCount);
      pass.end();
    };
    const dispatchUpdate = (pipeline: GPUComputePipeline, label: string, groupCount: number, scopeId: number, g3 = g3Update0): void => {
      const pass = command.beginComputePass({ label }, scopeId);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, worldTraceGroup);
      pass.setBindGroup(1, this.cacheGroup1);
      pass.setBindGroup(2, envGroup);
      pass.setBindGroup(3, g3);
      pass.dispatchWorkgroups(groupCount);
      pass.end();
    };

    dispatchDecay(pipelines.resetQueues, "GI surface cache reset queues", RESET_GROUPS, 318);
    dispatchDecay(pipelines.decay, "GI surface cache decay", DECAY_GROUPS, 319);
    // When birthBudget === 0 (7/8 stationary frames & odd steady frames), decay sets birthLimit = 0u
    // so birthQueue is guaranteed empty; skip the 4 empty birth passes (including multi-bin material
    // evaluation) on CPU for exact 0.00 ms idle quiescence.
    if (birthBudget > 0) {
      dispatchBirth(pipelines.birthRays, "GI surface cache birth rays", BIRTH_GROUPS, 321);

      this.exactTrace.trace(command, input.query, input.materials, this.birthRaysBuffer, this.birthHits, GI_SURFACE_CACHE_N_BIRTH,
        undefined, "exact", this.counters, 16, 32);
      if (input.materials.virtual && input.feedback !== undefined) {
        input.materials.encode(command, this.birthHits, this.birthMaterials, false, input.feedback, GI_SURFACE_CACHE_N_BIRTH,
          undefined, this.counters, 16);
      } else {
        input.materials.encode(command, this.birthHits, this.birthMaterials, false, undefined, GI_SURFACE_CACHE_N_BIRTH,
          undefined, this.counters, 16);
      }

      dispatchBirth(pipelines.birthApply, "GI surface cache birth apply", BIRTH_GROUPS, 325);
    }
    dispatchUpdate(pipelines.updateTrace, "GI surface cache update trace", UPDATE_GROUPS, 326);
    dispatchUpdate(pipelines.apply, "GI surface cache apply", UPDATE_GROUPS, 327);

    // Extra transient update sub-steps only during a lighting event response window so
    // multi-bounce cells across the whole scene converge well within 3.0 s (zero steady cost).
    for (let sub = 1; sub < totalSubSteps; sub++) {
      const g3d = this.g3DecaySlots[sub]!;
      const g3u = makeG3Update(sub);
      dispatchDecay(pipelines.resetQueues, "GI surface cache reset queues (response)", RESET_GROUPS, 318, g3d);
      dispatchDecay(pipelines.decay, "GI surface cache select (response)", DECAY_GROUPS, 319, g3d);
      dispatchUpdate(pipelines.updateTrace, "GI surface cache update trace (response)", UPDATE_GROUPS, 326, g3u);
      dispatchUpdate(pipelines.apply, "GI surface cache apply (response)", UPDATE_GROUPS, 327, g3u);
    }
    void generation;
    this.steps++;
    this.stepsSinceClear++;
  }

  override async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pendingJobs.size > 0) await Promise.all([...this.pendingJobs]).catch(() => undefined);
    await this.exactTrace.retire();
    this.destroy();
  }
}
