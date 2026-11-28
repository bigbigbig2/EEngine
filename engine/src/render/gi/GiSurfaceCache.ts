import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import {
  giSurfaceCacheOwnerWgsl, GI_SURFACE_CACHE_CAPACITY, GI_SURFACE_CACHE_CLAMP_WGSL, GI_SURFACE_CACHE_GEOMETRY_WORDS,
  GI_SURFACE_CACHE_INDIRECT_WORDS, GI_SURFACE_CACHE_MATERIAL_WORDS, GI_SURFACE_CACHE_N_BIRTH, GI_SURFACE_CACHE_U_CELLS,
  GI_SURFACE_CACHE_UPDATE_WINDOW, GI_SURFACE_CACHE_WORKGROUP,
} from "../../shaders/gi/gi_surface_cache.js";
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
const clampPipelines = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
/** Dummy 1x1 environment texture bound at group 2 binding 2 whenever there is no authored
 * environment to sample (physical sky active, or no environment at all): the WGSL always
 * declares that binding (gi_world_environment.ts), so a valid view must be supplied even
 * when its sampled value is never read for this frame's chosen branch. */
const dummyEnvironmentViews = new WeakMap<GPUDevice, GPUTextureView>();

async function compileOwner(device: GPUDevice, physical: boolean): Promise<OwnerPipelines> {
  const module = device.createShaderModule({ label: `GI surface cache (physical=${physical})`, code: giSurfaceCacheOwnerWgsl(physical) });
  const compile = PipelineCompilationQueue.forDevice(device);
  const run = (entryPoint: string) => compile.run(() => device.createComputePipelineAsync({
    label: `GI surface cache ${entryPoint}`, layout: "auto", compute: { module, entryPoint } }), `GI/surface cache ${entryPoint}`);
  const [resetQueues, decay, birthRays, birthApply, updateTrace, apply] = await Promise.all([
    run("gi_surface_cache_reset_queues"), run("gi_surface_cache_decay"), run("gi_surface_cache_birth_rays"),
    run("gi_surface_cache_birth_apply"), run("gi_surface_cache_update_trace"), run("gi_surface_cache_apply"),
  ]);
  return { resetQueues, decay, birthRays, birthApply, updateTrace, apply };
}

async function compile(device: GPUDevice, physical: boolean): Promise<OwnerPipelines> {
  let byPhysical = ownerPipelines.get(device);
  if (byPhysical === undefined) {
    byPhysical = new Map();
    ownerPipelines.set(device, byPhysical);
  }
  let pending = byPhysical.get(physical);
  if (pending === undefined) {
    pending = compileOwner(device, physical);
    byPhysical.set(physical, pending);
    void pending.catch(() => { byPhysical!.delete(physical); });
  }
  return pending;
}

async function compileClamp(device: GPUDevice): Promise<GPUComputePipeline> {
  let pending = clampPipelines.get(device);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    pending = compile.run(() => device.createComputePipelineAsync({ label: "GI surface cache clamp indirect", layout: "auto",
      compute: { module: device.createShaderModule({ code: GI_SURFACE_CACHE_CLAMP_WGSL }), entryPoint: "gi_surface_cache_clamp_indirect" } }),
      "GI/surface cache clamp");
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
  private readonly sun: GPUBuffer;
  private readonly worldUniform: GPUBuffer;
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
  private pipelinesByPhysical: Map<boolean, OwnerPipelines> | null = null;
  private clampPipeline: GPUComputePipeline | null = null;
  private pipelinesPending: Promise<void> | null = null;
  private cursor = 0;
  private stopped = false;
  tilesCleared = 0;
  environmentClamps = 0;
  steps = 0;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined, exactTrace: GiExactTrace) {
    super(device, "GI/surface cache", GI_SURFACE_CACHE_CAPACITY * 48 + 4 * 1024 * 1024, accounting);
    this.exactTrace = exactTrace;
    try {
      const storage = GPUBufferUsage.STORAGE;
      const storageWrite = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
      this.keys = this.allocate("keys", GI_SURFACE_CACHE_CAPACITY * 4, storageWrite);
      this.life = this.allocate("life", GI_SURFACE_CACHE_CAPACITY * 4, storageWrite);
      this.geometry = this.allocate("geometry", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_GEOMETRY_WORDS * 4, storage);
      this.material = this.allocate("material", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_MATERIAL_WORDS * 4, storage);
      this.indirect = this.allocate("indirect", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_INDIRECT_WORDS * 4, storage);
      this.sun = this.allocate("sun", GI_SURFACE_CACHE_CAPACITY * 4, storage);
      this.worldUniform = this.allocate("world uniform", 48, uniform);
      this.birthQueue = this.allocate("birth queue", GI_SURFACE_CACHE_N_BIRTH * 4, storage);
      this.updateQueue = this.allocate("update queue", GI_SURFACE_CACHE_U_CELLS * 4, storage);
      this.counters = this.allocate("decay counters", 16, storage);
      this.decayControl = this.allocate("decay control", 16, uniform);
      this.frameControl = this.allocate("frame control", 16, uniform);
      this.birthRaysBuffer = this.allocate("birth rays", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_RAY_BYTES, storage);
      this.birthHits = this.allocate("birth hits", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_HIT_BYTES, storage);
      this.birthMaterials = this.allocate("birth materials", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_MATERIAL_BYTES, storage);
      this.staging = this.allocate("update staging", GI_SURFACE_CACHE_U_CELLS * 16, storage);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(device: GPUDevice, accounting?: ResourceAccounting): Promise<GiSurfaceCache> {
    const exactTrace = await GiExactTrace.create(device, GI_SURFACE_CACHE_N_BIRTH, accounting);
    const owner = new GiSurfaceCache(device, accounting, exactTrace);
    owner.pipelinesPending = Promise.all([compile(device, false), compile(device, true), compileClamp(device)]).then(
      ([nonPhysical, physical, clamp]) => {
        if (owner.stopped) return;
        owner.pipelinesByPhysical = new Map([[false, nonPhysical], [true, physical]]);
        owner.clampPipeline = clamp;
      }, () => undefined).finally(() => { owner.pipelinesPending = null; });
    return owner;
  }

  get diagnostics() {
    return Object.freeze({ cursor: this.cursor, tilesCleared: this.tilesCleared,
      environmentClamps: this.environmentClamps, steps: this.steps });
  }

  /** Clears the key array (design §3.2 "失效": material/geometry revision change ->
   * "清空整个缓存（clearBuffer 清键数组）"). Life/geometry/material words are left as-is;
   * every lookup already treats key == 0 as empty regardless of stale life/material content,
   * and the next CAS insert overwrites them unconditionally. */
  invalidateFull(command: GPUCommandContext): void {
    this.observe(command);
    command.clearBuffer(this.keys, 0, this.keys.size);
    this.tilesCleared++;
  }

  /** Clamps every occupied cell's indirect sample count to <= 2 (design §3.2 "失效":
   * environment/sky change). */
  invalidateEnvironment(command: GPUCommandContext): void {
    if (this.clampPipeline === null) return; // not compiled yet; next environment change retries
    this.observe(command);
    const group = this.device.createBindGroup({ layout: this.clampPipeline.getBindGroupLayout(1), entries:
      [this.keys, this.life, this.geometry, this.material, this.indirect, this.sun, this.worldUniform]
        .map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const pass = command.gpu_encoder.beginComputePass({ label: "GI surface cache clamp indirect" });
    pass.setPipeline(this.clampPipeline);
    pass.setBindGroup(1, group);
    pass.dispatchWorkgroups(DECAY_GROUPS);
    pass.end();
    this.environmentClamps++;
  }

  private group1(pipeline: GPUComputePipeline): GPUBindGroup {
    return this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries:
      [this.keys, this.life, this.geometry, this.material, this.indirect, this.sun, this.worldUniform]
        .map((buffer, binding) => ({ binding, resource: { buffer } })) });
  }

  private environmentGroup(pipeline: GPUComputePipeline, input: GiSurfaceCacheStepInput): GPUBindGroup {
    const device = this.device;
    if (input.physical !== null) {
      const p = input.physical;
      return device.createBindGroup({ layout: pipeline.getBindGroupLayout(2), entries: [
        { binding: 3, resource: { buffer: p.parameters } },
        { binding: 4, resource: p.luts.views.transmittance },
        { binding: 5, resource: p.luts.views.scattering },
        { binding: 6, resource: p.luts.views.higherOrderScattering },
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
    const pipelines = this.pipelinesByPhysical?.get(physical);
    if (this.stopped || pipelines === undefined) {
      // Still compiling (or compile failed silently last attempt): nothing to encode this
      // serial. `prepareFrame`/`prepareOwners`-style lazy creation elsewhere already retries.
      return;
    }
    this.observe(command);
    this.device.queue.writeBuffer(this.worldUniform, 0, new Float32Array([
      input.sunDirection[0], input.sunDirection[1], input.sunDirection[2], 0,
      input.sunIrradiance[0], input.sunIrradiance[1], input.sunIrradiance[2], 0,
      input.referenceCamera[0], input.referenceCamera[1], input.referenceCamera[2],
    ]));
    // referenceCamera.w carries bitcast(sunEpoch) as a u32; write it as a separate u32 view
    // over the same bytes rather than as a float (a plain float write would round/misencode it).
    this.device.queue.writeBuffer(this.worldUniform, 44, new Uint32Array([input.sunEpoch]));
    this.device.queue.writeBuffer(this.decayControl, 0, new Uint32Array([this.cursor, GI_SURFACE_CACHE_UPDATE_WINDOW, 0, 0]));
    this.device.queue.writeBuffer(this.frameControl, 0, new Uint32Array([input.frameIndex, 0, 0, 0]));
    this.cursor = (this.cursor + GI_SURFACE_CACHE_UPDATE_WINDOW) % GI_SURFACE_CACHE_CAPACITY;

    const group3Scratch = (pipeline: GPUComputePipeline, extra: readonly (readonly [number, GPUBuffer])[]): GPUBindGroup => {
      const entries: (readonly [number, GPUBuffer])[] = [[0, this.birthQueue], [1, this.updateQueue], [2, this.counters],
        [3, this.decayControl], [4, this.birthRaysBuffer], [6, this.birthHits], [7, this.birthMaterials],
        [8, this.staging], [9, this.frameControl], ...extra];
      return this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(3),
        entries: entries.map(([binding, buffer]) => ({ binding, resource: { buffer } })) });
    };

    const dispatch = (pipeline: GPUComputePipeline, label: string, groupCount: number, extraGroups: readonly [number, GPUBindGroup][] = []): void => {
      const pass = command.gpu_encoder.beginComputePass({ label });
      pass.setPipeline(pipeline);
      pass.setBindGroup(1, this.group1(pipeline));
      pass.setBindGroup(3, group3Scratch(pipeline, []));
      for (const [index, group] of extraGroups) pass.setBindGroup(index, group);
      pass.dispatchWorkgroups(groupCount);
      pass.end();
    };

    dispatch(pipelines.resetQueues, "GI surface cache reset queues", RESET_GROUPS);
    dispatch(pipelines.decay, "GI surface cache decay", DECAY_GROUPS);
    dispatch(pipelines.birthRays, "GI surface cache birth rays", BIRTH_GROUPS);

    this.exactTrace.trace(command, input.query, input.materials, this.birthRaysBuffer, this.birthHits, GI_SURFACE_CACHE_N_BIRTH);
    if (input.materials.virtual && input.feedback !== undefined) {
      input.materials.encode(command, this.birthHits, this.birthMaterials, false, input.feedback, GI_SURFACE_CACHE_N_BIRTH);
    } else {
      input.materials.encode(command, this.birthHits, this.birthMaterials, false, undefined, GI_SURFACE_CACHE_N_BIRTH);
    }

    dispatch(pipelines.birthApply, "GI surface cache birth apply", BIRTH_GROUPS);

    const traceResources = input.worldSdf.tracingResources;
    const worldTraceGroup = this.device.createBindGroup({ layout: pipelines.updateTrace.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: traceResources.fineTable } },
      { binding: 1, resource: { buffer: traceResources.coarseTable } },
      { binding: 2, resource: traceResources.fineAtlas.createView() },
      { binding: 3, resource: traceResources.coarseAtlas.createView() },
    ] });
    dispatch(pipelines.updateTrace, "GI surface cache update trace", UPDATE_GROUPS,
      [[0, worldTraceGroup], [2, this.environmentGroup(pipelines.updateTrace, input)]]);
    dispatch(pipelines.apply, "GI surface cache apply", UPDATE_GROUPS);
    void generation;
    this.steps++;
  }

  override async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pipelinesPending !== null) await this.pipelinesPending.catch(() => undefined);
    await this.exactTrace.retire();
    this.destroy();
  }
}
