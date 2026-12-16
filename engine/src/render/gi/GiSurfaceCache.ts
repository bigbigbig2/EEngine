import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import {
  giSurfaceCacheOwnerWgsl, GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS, GI_SURFACE_CACHE_CAPACITY, GI_SURFACE_CACHE_CLAMP_WGSL, GI_SURFACE_CACHE_GEOMETRY_WORDS,
  GI_SURFACE_CACHE_IDENTITY_WORDS, GI_SURFACE_CACHE_INDIRECT_WORDS, GI_SURFACE_CACHE_LOCAL_WORDS, GI_SURFACE_CACHE_MATERIAL_WORDS, GI_SURFACE_CACHE_N_BIRTH,
  GI_SURFACE_CACHE_N_BIRTH_PER_STEP, GI_SURFACE_CACHE_RESET_LOCAL_WGSL, GI_SURFACE_CACHE_U_CELLS,
  GI_SURFACE_CACHE_U_CELLS_RESPONSE, GI_SURFACE_CACHE_U_CELLS_SHARC_STEADY, GI_SURFACE_CACHE_U_CELLS_STEADY, GI_SURFACE_CACHE_SETTLE_STEPS, GI_SURFACE_CACHE_UPDATE_WINDOW, GI_SURFACE_CACHE_WORKGROUP,
  GI_SURFACE_CACHE_VSM_BINDINGS,
  GI_SURFACE_CACHE_CONVERGE_STEPS, GI_SURFACE_CACHE_COUNTER_WORDS, GI_SURFACE_CACHE_K_STILL,
  GI_SURFACE_CACHE_LIT_PRIORITY_BIT, GI_SURFACE_CACHE_LOCAL_LIGHT_BIT, GI_SURFACE_CACHE_QUEUE_FIX_BIT,
  GI_SURFACE_CACHE_RAMP_END_STEPS, GI_SURFACE_CACHE_RAMP_START_STEPS, GI_SURFACE_CACHE_SHORT_WINDOW,
  GI_SURFACE_CACHE_SHORT_WINDOW_BIT, GI_SURFACE_CACHE_SUN_EPOCH_BIT, GI_SURFACE_CACHE_CAMERA_STILL_BIT,
  GI_SURFACE_CACHE_VOID_HOLD_BIT, GI_SURFACE_CACHE_VSM_EXACT_BIT, GI_SURFACE_CACHE_DUAL_WINDOW_BIT,
  GI_SURFACE_CACHE_DYNAMIC_SCENE_BIT,
  GI_SURFACE_CACHE_STEP_CLEAR_DEBT_BIT,
  GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS_BIT,
} from "../../shaders/gi/gi_surface_cache.js";
import {
  GI_DIRTY_COMPACT_BOX_LIMIT,
  GI_DIRTY_PAGE_BUFFER_BYTES,
  GI_DYNAMIC_MASK_WORDS,
  giCompactDirtyBoxesLinear,
  giPackDirtyBoxes,
  type GiDirtyBox,
} from "./GiDynamicClassifier.js";
import type { GiLightGridResources } from "./GiLightGrid.js";
import { CLOUD_PARAMETERS_BYTES } from "../../shaders/clouds.js";
import { SURFACE_WEATHER_UNIFORM_BYTES } from "../../shaders/atmosphere/precipitation.js";
import {
  GI_SURFACE_WEATHER_OCCLUSION_BINDING,
  GI_SURFACE_WEATHER_UNIFORM_BINDING,
} from "../../shaders/native/native_surface_weather.js";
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
  readonly compactQueues: GPUComputePipeline;
  readonly birthRays: GPUComputePipeline;
  readonly birthApply: GPUComputePipeline;
  readonly updateTrace: GPUComputePipeline;
  readonly apply: GPUComputePipeline;
  readonly stepBurstLocal: GPUComputePipeline;
  readonly stepBurstBounceTrace: GPUComputePipeline;
  readonly stepBurstBounceCommit: GPUComputePipeline;
}
const ownerPipelines = new WeakMap<GPUDevice, Map<string, Promise<OwnerPipelines>>>();
/** update_trace of the sun-VSM variant binds one more storage buffer (14 -> 15 per stage with Card F5 sdfBlob). */
const SUN_VSM_MIN_STORAGE_BUFFERS = 15;
const clampPipelines = new WeakMap<GPUDevice, Promise<readonly [GPUComputePipeline, GPUComputePipeline]>>();
/** Dummy 1x1 environment texture bound at group 2 binding 2 whenever there is no authored
 * environment to sample (physical sky active, or no environment at all): the WGSL always
 * declares that binding (gi_world_environment.ts), so a valid view must be supplied even
 * when its sampled value is never read for this frame's chosen branch. */
const dummyEnvironmentViews = new WeakMap<GPUDevice, GPUTextureView>();
const dummyCloudSolarMap = new WeakMap<GPUDevice, { readonly parameters: GPUBuffer; readonly bsm: GPUTextureView }>();
const dummySurfaceWeatherMap = new WeakMap<GPUDevice, { readonly uniform: GPUBuffer; readonly occlusionPacked: GPUBuffer }>();

function dummySurfaceWeather(device: GPUDevice): { readonly uniform: GPUBuffer; readonly occlusionPacked: GPUBuffer } {
  let pair = dummySurfaceWeatherMap.get(device);
  if (pair === undefined) {
    const uniform = device.createBuffer({
      label: "GI surface cache dummy surface weather uniform",
      size: SURFACE_WEATHER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const occlusionPacked = device.createBuffer({
      label: "GI surface cache dummy precipitation occlusion",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    pair = { uniform, occlusionPacked };
    dummySurfaceWeatherMap.set(device, pair);
  }
  return pair;
}

function dummyCloudSolar(device: GPUDevice): { readonly parameters: GPUBuffer; readonly bsm: GPUTextureView } {
  let pair = dummyCloudSolarMap.get(device);
  if (pair === undefined) {
    const parameters = device.createBuffer({
      label: "GI surface cache dummy cloud params",
      size: CLOUD_PARAMETERS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const bsmTex = device.createTexture({
      label: "GI surface cache dummy cloud BSM",
      size: [1, 1, 3],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    pair = { parameters, bsm: bsmTex.createView({ dimension: "2d-array" }) };
    dummyCloudSolarMap.set(device, pair);
  }
  return pair;
}
const sharedLayouts = new WeakMap<GPUDevice, {
  readonly group1: GPUBindGroupLayout;
  readonly group1BirthApply: GPUBindGroupLayout;
  readonly group3Decay: GPUBindGroupLayout;
  readonly group3BirthRays: GPUBindGroupLayout;
  readonly group3BirthApply: GPUBindGroupLayout;
  readonly group3Update: GPUBindGroupLayout;
  readonly group3UpdateVsm: GPUBindGroupLayout;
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
    const group1BirthApply = device.createBindGroupLayout({ label: "GI surface cache group 1 (birth apply)", entries:
      [storage(0), storage(1), storage(2), storage(3), storage(4), uniform(6)] });
    const group3Decay = device.createBindGroupLayout({ label: "GI surface cache group 3 (decay)", entries:
      [storage(0), storage(1), storage(2), uniform(3), storageRead(10)] });
    const group3BirthRays = device.createBindGroupLayout({ label: "GI surface cache group 3 (birth rays)", entries:
      [storage(0), storage(4)] });
    const group3BirthApply = device.createBindGroupLayout({ label: "GI surface cache group 3 (birth apply)", entries: [
      storage(0),
      storageRead(6),
      storageRead(7),
      storageRead(11),
      uniform(GI_SURFACE_WEATHER_UNIFORM_BINDING),
      storageRead(GI_SURFACE_WEATHER_OCCLUSION_BINDING),
    ] });
    const group3Update = device.createBindGroupLayout({ label: "GI surface cache group 3 (update)", entries:
      [storage(1), storage(8), uniform(9), uniform(12), storageRead(13), storageRead(14)] });
    const vb = GI_SURFACE_CACHE_VSM_BINDINGS;
    const group3UpdateVsm = device.createBindGroupLayout({ label: "GI surface cache group 3 (update, sun VSM)", entries: [
      storage(1), storage(8), uniform(9), uniform(12), storageRead(13), storageRead(14),
      uniform(vb.constants), storageRead(vb.descriptors),
      { binding: vb.atlas, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
      { binding: vb.sampler, visibility: GPUShaderStage.COMPUTE, sampler: { type: "non-filtering" } },
    ] });
    const group0 = device.createBindGroupLayout({ label: "GI surface cache group 0 (World SDF tracing, shared)", entries: [
      storageRead(0), storageRead(1),
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
      uniform(4),
      { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
      storageRead(8),
    ] });
    const empty = device.createBindGroupLayout({ label: "GI surface cache empty placeholder", entries: [] });
    layouts = { group1, group1BirthApply, group3Decay, group3BirthRays, group3BirthApply, group3Update, group3UpdateVsm, group0, empty };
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
  const entries: GPUBindGroupLayoutEntry[] = [
    { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
  ];
  if (physical) {
    entries.push(
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d-array" } },
    );
  }
  return device.createBindGroupLayout({ label: `GI surface cache group 2 (physical=${physical})`, entries });
}

async function compileOwner(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal,
  sunVsm = false
): Promise<OwnerPipelines> {
  const module = device.createShaderModule({ label: `GI surface cache (physical=${physical}, sunVsm=${sunVsm})`,
    code: giSurfaceCacheOwnerWgsl(physical, sunVsm) });
  const compile = PipelineCompilationQueue.forDevice(device);
  const { group0, group1, group1BirthApply, group3Decay, group3BirthRays, group3BirthApply, group3Update: group3UpdateBase, group3UpdateVsm, empty } = sharedBufferLayouts(device);
  const group3Update = sunVsm ? group3UpdateVsm : group3UpdateBase;
  const group2 = environmentLayout(device, physical);
  const decayLayout = device.createPipelineLayout({ label: `GI surface cache decay layout`,
    bindGroupLayouts: [empty, group1, empty, group3Decay] });
  const birthRaysLayout = device.createPipelineLayout({ label: `GI surface cache birth rays layout`,
    bindGroupLayouts: [empty, group1, empty, group3BirthRays] });
  const birthApplyLayout = device.createPipelineLayout({ label: `GI surface cache birth apply layout`,
    bindGroupLayouts: [group0, group1BirthApply, empty, group3BirthApply] });
  const updateLayout = device.createPipelineLayout({ label: `GI surface cache update layout (physical=${physical})`,
    bindGroupLayouts: [group0, group1, group2, group3Update] });
  const run = (entryPoint: string, layout: GPUPipelineLayout) => compile.run(() => device.createComputePipelineAsync({
    label: `GI surface cache ${entryPoint}`, layout, compute: { module, entryPoint } }), `GI/surface cache ${entryPoint}`, priority);
  const [
    resetQueues,
    decay,
    compactQueues,
    birthRays,
    birthApply,
    updateTrace,
    apply,
    stepBurstLocal,
    stepBurstBounceTrace,
    stepBurstBounceCommit,
  ] = await Promise.all([
    run("gi_surface_cache_reset_queues", decayLayout),
    run("gi_surface_cache_decay", decayLayout),
    run("gi_surface_cache_compact_queues", decayLayout),
    run("gi_surface_cache_birth_rays_pass", birthRaysLayout),
    run("gi_surface_cache_birth_apply", birthApplyLayout),
    run("gi_surface_cache_update_trace", updateLayout),
    run("gi_surface_cache_apply", updateLayout),
    run("gi_surface_cache_step_burst_local", updateLayout),
    run("gi_surface_cache_step_burst_bounce_trace", updateLayout),
    run("gi_surface_cache_step_burst_bounce_commit", updateLayout),
  ]);
  return {
    resetQueues,
    decay,
    compactQueues,
    birthRays,
    birthApply,
    updateTrace,
    apply,
    stepBurstLocal,
    stepBurstBounceTrace,
    stepBurstBounceCommit,
  };
}

async function compile(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal,
  sunVsm = false
): Promise<OwnerPipelines> {
  let byKey = ownerPipelines.get(device);
  if (byKey === undefined) {
    byKey = new Map();
    ownerPipelines.set(device, byKey);
  }
  const key = `${physical}/${sunVsm}`;
  let pending = byKey.get(key);
  if (pending === undefined) {
    pending = compileOwner(device, physical, priority, sunVsm);
    byKey.set(key, pending);
    void pending.catch(() => { byKey!.delete(key); });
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
const RESET_GROUPS = groups(Math.max(GI_SURFACE_CACHE_N_BIRTH, GI_SURFACE_CACHE_U_CELLS_RESPONSE));
const FULL_TABLE_GROUPS = groups(GI_SURFACE_CACHE_CAPACITY);
const ACTIVE_BITSET_GROUPS = groups(GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS);
const STEP_BURST_GROUPS = groups(GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS * 4);

/** Sun VSM sampling inputs (identical to `FogVsmInputs`). */
export interface GiSunVsmInputs {
  readonly constants: GPUBuffer;
  readonly descriptors: { readonly buffer: GPUBuffer; readonly offset: number; readonly size: number };
  readonly atlas: GPUTextureView;
  readonly sampler: GPUSampler;
}

/** Inputs the World reference camera, sun and environment that `step()` needs each serial;
 * supplied by `GiRenderer.encode` from its `GiRendererFrameInput`. */
export interface GiSurfaceCacheStepInput {
  readonly query: import("./GiSceneQuery.js").GiSceneQuery;
  readonly materials: GiSceneMaterials;
  readonly worldSdf: GiWorldSdf;
  readonly referenceCamera: readonly [number, number, number];
  readonly referenceForward?: readonly [number, number, number];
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
  /** M1: this frame's sun VSM (same inputs as the froxel fog). When present, update_trace takes cell sun visibility
   * from qualified VSM pages and keeps the SDF shadow ray only where the VSM has none. */
  readonly sunVsm?: GiSunVsmInputs;
  /** W5: shared 3D surface weather uniform + 512² packed PrecipitationOcclusionPass buffer (null when weather off). */
  readonly surfaceWeather?: { readonly uniform: GPUBuffer; readonly occlusionPacked: GPUBuffer } | null;
  /** Card F: true when active dynamic occluders (e.g. moving shutter/box) or dirty boxes are live this frame. */
  readonly hasDynamicOccluders?: boolean;
  /** Card F1: true when zero active local lights exist in GiLightGrid this frame. */
  readonly hasZeroLocalLights?: boolean;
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
  private pendingDirtyBoxes: GiDirtyBox[] = [];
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
  private readonly cacheGroup1BirthApply: GPUBindGroup;
  private readonly g3Decay: GPUBindGroup;
  private readonly g3BirthRays: GPUBindGroup;
  private readonly bindGroups = new GpuBindGroupCache(64);
  private readonly worldUniformBuf = new ArrayBuffer(48);
  private readonly worldUniformF32 = new Float32Array(this.worldUniformBuf);
  private readonly worldUniformU32 = new Uint32Array(this.worldUniformBuf);
  private readonly decayControlScratch = new Uint32Array(4);
  private readonly frameControlScratch = new Uint32Array(4);
  private readonly pipelinesByPhysical = new Map<boolean, OwnerPipelines>();
  private readonly pendingPhysical = new Set<boolean>();
  /** M1 sun-VSM variants (update_trace / apply only); compiled on first use, base variant runs until ready. */
  private readonly vsmPipelinesByPhysical = new Map<boolean, OwnerPipelines>();
  private readonly pendingVsmPhysical = new Set<boolean>();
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
  /** M1 R5: steps the reference camera has been still, NOT gated by the World SDF backlog (stationarySteps is, and
   * keeps gating the every-4th-frame skip). Drives the full still budget and the multi-ray update. */
  private cameraStillSteps = 0;
  private diagnosticClearPending = false;
  private lastRaysPerUpdate = 1;
  private lastBudgetWord = 0;
  private lastRayWord = 0;
  /** Sun the last step used (cachevs reads it: the world uniform has no COPY_SRC). */
  private readonly lastSun = new Float32Array([0, 1, 0, 0, 0, 0]);
  private staticIdleFrames = 0;
  private teleportBurstSteps = 0;
  private dirtyBurstSteps = 0;
  private stepBurstSteps = 0;
  private lastSunEpoch = -1;
  private sunEpochBurstSteps = 0;
  private lastCameraX = Number.NaN;
  private lastCameraY = Number.NaN;
  private lastCameraZ = Number.NaN;
  private lastForwardX = Number.NaN;
  private lastForwardY = Number.NaN;
  private lastForwardZ = Number.NaN;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined, exactTrace: GiExactTrace) {
    super(device, "GI/surface cache", GI_SURFACE_CACHE_CAPACITY * 80 + 7 * 1024 * 1024, accounting);
    this.exactTrace = exactTrace;
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
      const storageWrite = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
      this.keys = this.allocate("keys", (GI_SURFACE_CACHE_CAPACITY + GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS) * 4, storageWrite);
      this.life = this.allocate("life", GI_SURFACE_CACHE_CAPACITY * 4, storageWrite);
      this.geometry = this.allocate(
        "geometry",
        GI_SURFACE_CACHE_CAPACITY * (GI_SURFACE_CACHE_GEOMETRY_WORDS + GI_SURFACE_CACHE_IDENTITY_WORDS) * 4,
        storageWrite
      );
      this.material = this.allocate("material", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_MATERIAL_WORDS * 4, storageWrite);
      this.indirect = this.allocate("indirect", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_INDIRECT_WORDS * 4, storageWrite);
      this.local = this.allocate("local", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_LOCAL_WORDS * 4, storageWrite);
      this.sun = this.allocate("sun", GI_SURFACE_CACHE_CAPACITY * 4, storageWrite);
      this.worldUniform = this.allocate("world uniform", 48, uniform);
      this.dirtyBoxesBuffer = this.allocate("dirty boxes", GI_DIRTY_PAGE_BUFFER_BYTES, storageWrite);
      this.dynamicMaskBuffer = this.allocate("dynamic mask", GI_DYNAMIC_MASK_WORDS * 4, storageWrite);
      device.queue.writeBuffer(this.dynamicMaskBuffer, 0, new Uint32Array(GI_DYNAMIC_MASK_WORDS));
      this.emptyLightUniform = this.allocate("empty light uniform", 32, uniform);
      device.queue.writeBuffer(this.emptyLightUniform, 0, new Uint32Array(8));
      this.emptyLightRecords = this.allocate("empty light records", 64, storageWrite);
      this.emptyLightGridData = this.allocate("empty light grid", 128 * 4, storageWrite);
      this.birthQueue = this.allocate("birth queue", GI_SURFACE_CACHE_N_BIRTH * 4, storage);
      this.updateQueue = this.allocate("update queue", GI_SURFACE_CACHE_U_CELLS_RESPONSE * 4, storage);
      this.counters = this.allocate("decay counters", GI_SURFACE_CACHE_COUNTER_WORDS * 4, storageWrite | GPUBufferUsage.INDIRECT);
      this.decayControl = this.allocate("decay control", 16, uniform);
      this.frameControl = this.allocate("frame control", 16, uniform);
      this.birthRaysBuffer = this.allocate("birth rays", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_RAY_BYTES, storage);
      this.birthHits = this.allocate("birth hits", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_HIT_BYTES, storage);
      this.birthMaterials = this.allocate("birth materials", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_MATERIAL_BYTES, storageWrite);
      this.staging = this.allocate("update staging", GI_SURFACE_CACHE_U_CELLS_RESPONSE * 32, storage);

      const layouts = sharedBufferLayouts(device);
      this.emptyGroup = device.createBindGroup({ label: "GI surface cache empty", layout: layouts.empty, entries: [] });
      this.cacheGroup1 = device.createBindGroup({
        label: "GI surface cache group 1",
        layout: layouts.group1,
        entries: [this.keys, this.life, this.geometry, this.material, this.indirect, this.sun, this.worldUniform, this.local]
          .map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      this.cacheGroup1BirthApply = device.createBindGroup({
        label: "GI surface cache group 1 (birth apply)",
        layout: layouts.group1BirthApply,
        entries: [
          { binding: 0, resource: { buffer: this.keys } },
          { binding: 1, resource: { buffer: this.life } },
          { binding: 2, resource: { buffer: this.geometry } },
          { binding: 3, resource: { buffer: this.material } },
          { binding: 4, resource: { buffer: this.indirect } },
          { binding: 6, resource: { buffer: this.worldUniform } },
        ],
      });
      this.g3Decay = device.createBindGroup({
        label: "GI surface cache decay g3",
        layout: layouts.group3Decay,
        entries: [
          { binding: 0, resource: { buffer: this.birthQueue } },
          { binding: 1, resource: { buffer: this.updateQueue } },
          { binding: 2, resource: { buffer: this.counters } },
          { binding: 3, resource: { buffer: this.decayControl, size: 16 } },
          { binding: 10, resource: { buffer: this.dirtyBoxesBuffer } },
        ],
      });
      this.g3BirthRays = device.createBindGroup({
        label: "GI surface cache birth rays g3",
        layout: layouts.group3BirthRays,
        entries: [
          { binding: 0, resource: { buffer: this.birthQueue } },
          { binding: 4, resource: { buffer: this.birthRaysBuffer } },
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
      // M1 R7: the sun-VSM variant too, so a cold start does not run SDF-only sun visibility until it compiles.
      ...(device.limits.maxStorageBuffersPerShaderStage >= SUN_VSM_MIN_STORAGE_BUFFERS
        ? [compile(device, physical, priority, true)]
        : []),
      compileClamp(device, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    initialPhysical?: boolean
  ): Promise<GiSurfaceCache> {
    const minStorageBuffers = 14;
    const maxStorage = device.limits?.maxStorageBuffersPerShaderStage ?? minStorageBuffers;
    if (maxStorage < minStorageBuffers) {
      throw new Error(
        `GI/surface cache requires maxStorageBuffersPerShaderStage >= ${minStorageBuffers} (got ${maxStorage})`
      );
    }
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
      // M1 R7: compile the sun-VSM variant alongside, not on the first frame that supplies a VSM; otherwise the
      // first seconds of every cold start mix SDF-ray and VSM sun visibility into the cache.
      owner.ensureSunVsmVariant(physical);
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
    this.ensureSunVsmVariant(physical);
  }

  private ensureSunVsmVariant(physical: boolean): void {
    if (
      this.stopped ||
      this.vsmPipelinesByPhysical.has(physical) ||
      this.pendingVsmPhysical.has(physical) ||
      this.device.limits.maxStorageBuffersPerShaderStage < SUN_VSM_MIN_STORAGE_BUFFERS
    ) {
      return;
    }
    this.pendingVsmPhysical.add(physical);
    this.trackJob(
      compile(this.device, physical, PipelineCompilationPriority.Normal, true)
        .then(
          (compiled) => {
            if (this.stopped) return;
            this.vsmPipelinesByPhysical.set(physical, compiled);
          },
          (error) => { console.error("GI/surface cache sun-VSM pipeline compile failed:", error); }
        )
        .finally(() => {
          this.pendingVsmPhysical.delete(physical);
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
      localBoxInvalidations: this.localBoxInvalidations, steps: this.steps,
      // M1: what the last step ran (bounce rays per update, budget control word) and whether sun-VSM is compiled.
      raysPerUpdate: this.lastRaysPerUpdate, budgetWord: this.lastBudgetWord, rayWord: this.lastRayWord,
      sunDirection: Array.from(this.lastSun.subarray(0, 3)), sunIrradiance: Array.from(this.lastSun.subarray(3, 6)),
      cameraStillSteps: this.cameraStillSteps, stationarySteps: this.stationarySteps,
      sunVsmReady: this.vsmPipelinesByPhysical.size > 0 });
  }

  /** Uploads G3a dynamic-instance bitset (consumed in birth_apply -> dynamic hits become void). */
  setDynamicMask(mask: Uint32Array): void {
    if (this.stopped) return;
    const words = Math.min(mask.length, GI_DYNAMIC_MASK_WORDS);
    this.device.queue.writeBuffer(this.dynamicMaskBuffer, 0, mask.buffer as ArrayBuffer, mask.byteOffset, words * 4);
  }

  /** Queues linearly compacted dirty world AABBs (<= 1,024 with spatial-page bitmask, 0 truncation) for the next decay pass. */
  setDirtyBoxes(boxes: readonly GiDirtyBox[]): void {
    if (this.stopped || boxes.length === 0) return;
    const combined = this.pendingDirtyBoxes.length > 0 ? [...this.pendingDirtyBoxes, ...boxes] : [...boxes];
    const compacted = giCompactDirtyBoxesLinear(combined, GI_DIRTY_COMPACT_BOX_LIMIT).boxes;
    this.pendingDirtyBoxes = compacted;
    this.pendingDirtyBoxCount = compacted.length;
    this.localBoxInvalidations += compacted.length;
  }

  /** Read-only cell storage and counters for validation oracles and World stats labs
   * (`GI_SURFACE_CACHE_LOOKUP_WGSL`, group 1). */
  get lookupResources(): { readonly keys: GPUBuffer; readonly life: GPUBuffer; readonly geometry: GPUBuffer;
    readonly material: GPUBuffer; readonly indirect: GPUBuffer; readonly sun: GPUBuffer;
    readonly worldUniform: GPUBuffer; readonly local: GPUBuffer; readonly counters: GPUBuffer;
    /** Last step's update lanes (cell index per lane) and staging (flags word carries GI_SURFACE_CACHE_DIAG). */
    readonly updateQueue: GPUBuffer; readonly staging: GPUBuffer;
    /** Last birth batch: exact hits (GiSceneHit) and their evaluated materials (GiSceneMaterial), per lane. */
    readonly birthQueue: GPUBuffer; readonly birthHits: GPUBuffer; readonly birthMaterials: GPUBuffer } {
    return { keys: this.keys, life: this.life, geometry: this.geometry, material: this.material,
      indirect: this.indirect, sun: this.sun, worldUniform: this.worldUniform, local: this.local, counters: this.counters,
      updateQueue: this.updateQueue, staging: this.staging,
      birthQueue: this.birthQueue, birthHits: this.birthHits, birthMaterials: this.birthMaterials };
  }

  /** Clears the entire surface cache deterministically (design §3.2 "失效", Card C C1/C7):
   * zeroes keys, life, geometry (+ Plane-1 identity), material, indirect, local, sun, and decay
   * counters, and resets cursor / camera / epoch phase so same-pose revisit starts from bit-identical state. */
  invalidateFull(command: GPUCommandContext): void {
    this.observe(command);
    command.clearBuffer(this.keys, 0, this.keys.size);
    command.clearBuffer(this.life, 0, this.life.size);
    command.clearBuffer(this.geometry, 0, this.geometry.size);
    command.clearBuffer(this.material, 0, this.material.size);
    command.clearBuffer(this.indirect, 0, this.indirect.size);
    command.clearBuffer(this.local, 0, this.local.size);
    command.clearBuffer(this.sun, 0, this.sun.size);
    command.clearBuffer(this.counters, 0, this.counters.size);
    this.pendingDirtyBoxes = [];
    this.pendingDirtyBoxCount = 0;
    this.tilesCleared++;
    this.cursor = 0;
    this.steps = 0;
    this.stepsSinceClear = 0;
    this.stationarySteps = 0;
    // M1 R2: a cleared cache restarts convergence, so the still-camera short window applies again.
    this.cameraStillSteps = 0;
    this.staticIdleFrames = 0;
    this.teleportBurstSteps = 0;
    this.dirtyBurstSteps = 0;
    this.stepBurstSteps = 0;
    this.lastSunEpoch = -1;
    this.sunEpochBurstSteps = 0;
    this.lastCameraX = Number.NaN;
    this.lastCameraY = Number.NaN;
    this.lastCameraZ = Number.NaN;
    this.lastForwardX = Number.NaN;
    this.lastForwardY = Number.NaN;
    this.lastForwardZ = Number.NaN;
  }

  /** Capture-only (diagnostics, 2026-12-11): ask GiRenderer to run invalidateFull at its normal full-clear point
   * (before the GI/World pass opens; clearing inside step() hit a GPUValidationError because the shared pass is
   * open). Used by `converge --flush` to re-converge from an empty cache once streaming has settled. */
  requestDiagnosticClear(): void {
    this.diagnosticClearPending = true;
  }

  /** Returns and clears the pending diagnostic clear request (GiRenderer only). */
  takeDiagnosticClear(): boolean {
    const pending = this.diagnosticClearPending;
    this.diagnosticClearPending = false;
    return pending;
  }

  /** Card F1: arm a short sample-value-independent step-indexed convergence burst on discrete light toggles. */
  notifyDiscreteStep(): void {
    // 14 frames total: f0 refreshes 100% of resetLocal cells + runs full-room multi-bounce wave,
    // f1..f2 run full-room multi-bounce waves (0 steady-state/orbit cost, 0 B extra VRAM) so
    // SHaRC + ScreenGI reach T_95% <= 2 frames, then f3..f13 refine smoothly back to steady window.
    this.stepBurstSteps = Math.max(this.stepBurstSteps, 14);
    this.staticIdleFrames = 0;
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
    pass.dispatchWorkgroups(FULL_TABLE_GROUPS);
    pass.end();
    this.environmentClamps++;
    this.stationarySteps = 0;
    this.staticIdleFrames = 0;
  }

  /** G3b (anchor A1): resets all cells' E_loc and clamps E_ind <= 2 when infinite/directional local lights change. */
  invalidateLocalLightsFull(command: GPUCommandContext): void {
    if (this.resetLocalPipeline === null) return;
    this.observe(command);
    const pass = beginNativeComputePass(command, 318, { label: "GI surface cache reset local lights" });
    pass.setPipeline(this.resetLocalPipeline);
    pass.setBindGroup(0, this.emptyGroup);
    pass.setBindGroup(1, this.cacheGroup1);
    pass.dispatchWorkgroups(FULL_TABLE_GROUPS);
    pass.end();
    this.localLightResets++;
    this.stationarySteps = 0;
    this.staticIdleFrames = 0;
  }

  private environmentGroup(pipeline: GPUComputePipeline, input: GiSurfaceCacheStepInput): GPUBindGroup {
    const device = this.device;
    if (input.physical !== null) {
      const p = input.physical;
      const skyCloudField =
        p.ibl !== null && p.ibl.hasDynamicSkyContent ? p.ibl.views.skyCloudField : dummyEnvironment(device);
      const cloudDummy = dummyCloudSolar(device);
      return this.bindGroups.create(device, { layout: pipeline.getBindGroupLayout(2), entries: [
        { binding: 2, resource: skyCloudField },
        { binding: 3, resource: { buffer: p.parameters } },
        { binding: 4, resource: p.luts.views.transmittance },
        { binding: 5, resource: p.luts.views.worldSkyView },
        { binding: 7, resource: p.luts.sampler },
        { binding: 8, resource: { buffer: p.clouds?.parameters ?? cloudDummy.parameters } },
        { binding: 9, resource: p.clouds?.bsm ?? cloudDummy.bsm },
      ] });
    }
    return this.bindGroups.create(device, { layout: pipeline.getBindGroupLayout(2), entries: [
      { binding: 2, resource: input.authoredEnvironment ?? dummyEnvironment(device) },
    ] });
  }

  /**
   * V2-W3 Scheme C: On converged static cameras with zero world/lighting mutations, step the
   * `"GI/World"` surface-cache pass every 4th frame (skipping 3/4 steady frames = 0.00 ms p50).
   */
  canSkipStaticStep(
    referenceCamera: readonly [number, number, number],
    lightingResponse: number,
    worldDynamic: boolean,
    referenceForward?: readonly [number, number, number]
  ): boolean {
    if (
      this.stopped ||
      captureAmortizationOff("gi.surface-cache-birth") ||
      this.stepsSinceClear < 96 ||
      // M1 (2026-12-10): a stationary view keeps stepping every frame until it has converged (multi-bounce
      // energy needs throughput: lighting-parity floor indirect diffuse 0.67 -> 0.94 of Cycles at 2400 frames),
      // then drops to every 4th frame. revert.gi-cache-rate restores the old 64-step settle.
      this.stationarySteps < (captureAmortizationOff("revert.gi-cache-rate") ? 64 : GI_SURFACE_CACHE_SETTLE_STEPS) ||
      this.teleportBurstSteps > 0 ||
      this.dirtyBurstSteps > 0 ||
      this.stepBurstSteps > 0 ||
      this.pendingDirtyBoxCount > 0 ||
      lightingResponse !== 0 ||
      worldDynamic
    ) {
      this.staticIdleFrames = 0;
      return false;
    }
    if (!Number.isFinite(this.lastCameraX)) {
      this.staticIdleFrames = 0;
      return false;
    }
    const dx = referenceCamera[0] - this.lastCameraX;
    const dy = referenceCamera[1] - this.lastCameraY;
    const dz = referenceCamera[2] - this.lastCameraZ;
    if (dx * dx + dy * dy + dz * dz > 0.0025) {
      this.staticIdleFrames = 0;
      return false;
    }
    if (referenceForward !== undefined) {
      if (!Number.isFinite(this.lastForwardX)) {
        this.staticIdleFrames = 0;
        return false;
      }
      const dfx = referenceForward[0] - this.lastForwardX;
      const dfy = referenceForward[1] - this.lastForwardY;
      const dfz = referenceForward[2] - this.lastForwardZ;
      if (dfx * dfx + dfy * dfy + dfz * dfz > 1e-4) {
        this.staticIdleFrames = 0;
        return false;
      }
    }
    this.staticIdleFrames++;
    return (this.staticIdleFrames & 3) !== 0;
  }

  /**
   * One World serial's worth of surface-cache work (Wave 3: strictly 1 pass-step even on lighting
   * response, coalesced into a single GI/World compute pass when `birthBudget === 0`, 0/frame bind groups).
   * If `sharedPass` is supplied, this method takes ownership of ending it.
   */
  step(
    command: GPUCommandContext,
    generation: GiSceneGeneration,
    input: GiSurfaceCacheStepInput,
    sharedPass?: GPUComputePassEncoder
  ): void {
    const physical = input.physical !== null;
    const pipelines = this.pipelinesByPhysical.get(physical);
    if (pipelines === undefined) this.ensurePhysicalVariant(physical);
    if (this.stopped || pipelines === undefined) {
      sharedPass?.end();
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
    this.worldUniformU32[11] = input.sunEpoch >>> 0;
    this.device.queue.writeBuffer(this.worldUniform, 0, this.worldUniformBuf);
    let dirtyCount = 0;
    if (this.pendingDirtyBoxes.length > 0) {
      const packed = giPackDirtyBoxes(this.pendingDirtyBoxes);
      dirtyCount = packed.count;
      if (dirtyCount > 0) {
        this.device.queue.writeBuffer(
          this.dirtyBoxesBuffer,
          0,
          packed.gpuWords.buffer as ArrayBuffer,
          packed.gpuWords.byteOffset,
          packed.uploadBytes
        );
        this.dirtyBurstSteps = Math.max(this.dirtyBurstSteps, 16);
      }
      this.pendingDirtyBoxes = [];
      this.pendingDirtyBoxCount = 0;
    } else if (this.dirtyBurstSteps > 0) {
      this.dirtyBurstSteps--;
    }
    const respCode = typeof input.lightingResponse === "number" ? input.lightingResponse : (input.lightingResponse ? 1 : 0);
    const stillSteps = captureAmortizationOff("revert.gi-cache-still") ? this.stationarySteps : this.cameraStillSteps;
    const settledStillSteps = Math.min(stillSteps, this.stationarySteps);
    const cameraStill = stillSteps >= 8;
    const stationaryFull = !captureAmortizationOff("revert.gi-cache-rate") && cameraStill;
    const queueFix = !captureAmortizationOff("revert.gi-cache-queue");
    const sunEpochU32 = input.sunEpoch >>> 0;
    if (this.lastSunEpoch !== sunEpochU32 || respCode !== 0) {
      this.lastSunEpoch = sunEpochU32;
      this.sunEpochBurstSteps = 8;
    } else if (this.sunEpochBurstSteps > 0) {
      this.sunEpochBurstSteps--;
    }
    const stepBurstRemaining = this.stepBurstSteps;
    const activeStepBurst =
      stepBurstRemaining > 0 && !captureAmortizationOff("revert.gi-sharc-dual-window");
    const runStepBurstLocal = activeStepBurst && stepBurstRemaining === 14; // f0 only
    const runStepBurstBounce = activeStepBurst && stepBurstRemaining >= 12; // f0, f1, f2 only
    const stepBurstClearDebt = activeStepBurst && stepBurstRemaining === 12; // clear DIRTY_DEBT on f2
    if (this.stepBurstSteps > 0) {
      this.stepBurstSteps--;
    }
    const sharcSteady =
      queueFix &&
      !captureAmortizationOff("gi.surface-cache-birth") &&
      !captureAmortizationOff("revert.gi-cache-rate") &&
      respCode === 0 &&
      settledStillSteps >= GI_SURFACE_CACHE_RAMP_END_STEPS &&
      this.dirtyBurstSteps === 0 &&
      !activeStepBurst &&
      this.sunEpochBurstSteps === 0;
    const updateBudget =
      respCode === 1 || dirtyCount > 0 || activeStepBurst || (stationaryFull && !sharcSteady)
        ? GI_SURFACE_CACHE_U_CELLS_RESPONSE
        : sharcSteady
          ? GI_SURFACE_CACHE_U_CELLS_SHARC_STEADY
          : respCode === 2 || this.dirtyBurstSteps > 0 || this.stepsSinceClear < 64 || this.teleportBurstSteps > 0
            ? GI_SURFACE_CACHE_U_CELLS
            : GI_SURFACE_CACHE_U_CELLS_STEADY;
    const multiRay = !captureAmortizationOff("revert.gi-cache-multiray");
    const multiRayStep =
      multiRay && (runStepBurstBounce || (respCode === 0 && cameraStill && (!sharcSteady || this.dirtyBurstSteps > 0 || activeStepBurst)));
    const raysPerUpdate = multiRayStep ? GI_SURFACE_CACHE_K_STILL : 1;
    const windowEnabled = multiRayStep && !captureAmortizationOff("revert.gi-cache-window");
    const shortWindow = windowEnabled && !queueFix && settledStillSteps < GI_SURFACE_CACHE_CONVERGE_STEPS;
    // Hold 8 rays while World SDF is still draining and for the first 92 settled still steps thereafter,
    // then ramp linearly 8 -> 20 over settled still steps 92..140 (sample-value-independent, unbiased).
    // Card F1: on a discrete local-light toggle (stepBurstSteps=14), cap the window to 4 (f0..f1, alpha=1.0
    // against wave-2/4 multi-bounce) -> 8 (f2..f13) without resetting stationarySteps on smooth orbits.
    let windowCap = 0;
    const steadyWindowCap = queueFix ? 20 : 32;
    if (activeStepBurst) {
      windowCap = stepBurstRemaining >= 13 ? GI_SURFACE_CACHE_K_STILL : GI_SURFACE_CACHE_SHORT_WINDOW;
    } else if (windowEnabled && queueFix && settledStillSteps < GI_SURFACE_CACHE_RAMP_END_STEPS) {
      windowCap = settledStillSteps < GI_SURFACE_CACHE_RAMP_START_STEPS
        ? GI_SURFACE_CACHE_SHORT_WINDOW
        : Math.min(steadyWindowCap, GI_SURFACE_CACHE_SHORT_WINDOW + Math.floor((settledStillSteps - GI_SURFACE_CACHE_RAMP_START_STEPS) / 4));
    }
    // M1 (2026-12-10 measurement): the adaptive budget (active / 8) cut still steps from 8,192 to ~4,650 cells on
    // lighting-parity floor (37k queried active cells); removed. Still steps use the fixed 8,192 budget.
    const dynamicSceneActive =
      dirtyCount > 0 || this.dirtyBurstSteps > 0 || input.hasDynamicOccluders === true;
    const zeroLocalLights =
      input.hasZeroLocalLights === true && !captureAmortizationOff("revert.gi-sharc-dual-window");
    const budgetWord = (updateBudget |
      (captureAmortizationOff("revert.gi-cache-lit-priority") ? 0 : GI_SURFACE_CACHE_LIT_PRIORITY_BIT) |
      (queueFix ? GI_SURFACE_CACHE_QUEUE_FIX_BIT : 0) |
      (queueFix && settledStillSteps >= 64 ? GI_SURFACE_CACHE_CAMERA_STILL_BIT : 0) |
      (queueFix && settledStillSteps >= 160 ? GI_SURFACE_CACHE_VOID_HOLD_BIT : 0) |
      (this.sunEpochBurstSteps > 0 ? GI_SURFACE_CACHE_SUN_EPOCH_BIT : 0) |
      (dynamicSceneActive ? GI_SURFACE_CACHE_DYNAMIC_SCENE_BIT : 0) |
      (zeroLocalLights ? GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS_BIT : 0) |
      (stepBurstClearDebt ? GI_SURFACE_CACHE_STEP_CLEAR_DEBT_BIT : 0)) >>> 0;
    // The first R2 (variance-guided shortening) was removed: an all-dark 4-ray set has zero variance and tripped the
    // test far more often than a set with a bright hit, biasing E_ind low (floor -15 % at 1,200 frames).
    // Card F SHaRC 2.0 replaces it with a strictly symmetric variance-normalized 2-frame same-sign hysteresis test.
    const rayWord = (raysPerUpdate |
      (shortWindow ? GI_SURFACE_CACHE_SHORT_WINDOW_BIT : 0) |
      (captureAmortizationOff("revert.gi-cache-vsm-exact") ? 0 : GI_SURFACE_CACHE_VSM_EXACT_BIT) |
      (captureAmortizationOff("revert.gi-cache-local-light") ? 0 : GI_SURFACE_CACHE_LOCAL_LIGHT_BIT) |
      (captureAmortizationOff("revert.gi-sharc-dual-window") ? 0 : GI_SURFACE_CACHE_DUAL_WINDOW_BIT) |
      ((windowCap & 0xff) << 16)) >>> 0;
    this.lastRaysPerUpdate = raysPerUpdate;
    this.lastBudgetWord = budgetWord;
    this.lastRayWord = rayWord;
    this.lastSun.set(input.sunDirection, 0);
    this.lastSun.set(input.sunIrradiance, 3);
    const camX = input.referenceCamera[0];
    const camY = input.referenceCamera[1];
    const camZ = input.referenceCamera[2];
    const dxCam = camX - this.lastCameraX;
    const dyCam = camY - this.lastCameraY;
    const dzCam = camZ - this.lastCameraZ;
    const dist2Cam = dxCam * dxCam + dyCam * dyCam + dzCam * dzCam;
    const cameraTeleported = !Number.isFinite(this.lastCameraX) || dist2Cam > 1.0;
    let cameraRotated = false;
    if (input.referenceForward !== undefined) {
      const fx = input.referenceForward[0];
      const fy = input.referenceForward[1];
      const fz = input.referenceForward[2];
      if (!Number.isFinite(this.lastForwardX)) {
        cameraRotated = true;
      } else {
        const dfx = fx - this.lastForwardX;
        const dfy = fy - this.lastForwardY;
        const dfz = fz - this.lastForwardZ;
        const diff2Fwd = dfx * dfx + dfy * dfy + dfz * dfz;
        cameraRotated = diff2Fwd > 1e-4;
      }
    }
    const sdfBacklog = input.worldSdf.pendingBacklog;
    const cameraMoved = cameraTeleported || dist2Cam > 0.0025 || cameraRotated;
    if (cameraTeleported) {
      this.teleportBurstSteps = Math.max(this.teleportBurstSteps, 12);
    }
    if (cameraMoved || respCode !== 0) {
      this.stationarySteps = 0;
      this.cameraStillSteps = 0;
      this.staticIdleFrames = 0;
      this.lastCameraX = camX;
      this.lastCameraY = camY;
      this.lastCameraZ = camZ;
      if (input.referenceForward !== undefined) {
        this.lastForwardX = input.referenceForward[0];
        this.lastForwardY = input.referenceForward[1];
        this.lastForwardZ = input.referenceForward[2];
      }
    } else {
      // Card C USGRF: local dirty boxes (local lights / doors / materials) keep global stationarySteps /
      // cameraStillSteps intact while resetting staticIdleFrames so local invalidations converge immediately.
      if (dirtyCount > 0) {
        this.staticIdleFrames = 0;
      }
      this.cameraStillSteps++;
      if (sdfBacklog === 0) this.stationarySteps++;
    }
    let birthBudget: number;
    if (
      this.stepsSinceClear < 24 ||
      captureAmortizationOff("gi.surface-cache-birth") ||
      (queueFix && stationaryFull && !sharcSteady)
    ) {
      birthBudget = GI_SURFACE_CACHE_N_BIRTH;
    } else {
      if (this.teleportBurstSteps > 0) this.teleportBurstSteps--;
      birthBudget = GI_SURFACE_CACHE_N_BIRTH_PER_STEP;
    }

    const windowSize =
      respCode === 1
        ? GI_SURFACE_CACHE_CAPACITY
        : queueFix && (sharcSteady || !cameraStill)
          ? 0
          : GI_SURFACE_CACHE_UPDATE_WINDOW;
    this.decayControlScratch[0] = this.cursor;
    this.decayControlScratch[1] = windowSize;
    this.decayControlScratch[2] = ((dirtyCount & 0xffff) | (((birthBudget + 1) & 0xffff) << 16)) >>> 0;
    this.decayControlScratch[3] = budgetWord;
    this.device.queue.writeBuffer(this.decayControl, 0, this.decayControlScratch);
    this.frameControlScratch[0] = input.frameIndex >>> 0;
    this.frameControlScratch[1] = respCode;
    this.frameControlScratch[2] = budgetWord;
    this.frameControlScratch[3] = rayWord;
    this.device.queue.writeBuffer(this.frameControl, 0, this.frameControlScratch);
    this.cursor = (this.cursor + GI_SURFACE_CACHE_UPDATE_WINDOW) % GI_SURFACE_CACHE_CAPACITY;

    // M1: sun visibility from the screen's sun VSM where it has pages (revert.gi-cache-vsm = SDF ray only).
    const sunVsm =
      input.sunVsm !== undefined &&
      !captureAmortizationOff("revert.gi-cache-vsm") &&
      this.device.limits.maxStorageBuffersPerShaderStage >= SUN_VSM_MIN_STORAGE_BUFFERS
        ? input.sunVsm
        : undefined;
    let update = pipelines;
    if (sunVsm !== undefined) {
      const vsmPipelines = this.vsmPipelinesByPhysical.get(physical);
      if (vsmPipelines === undefined) this.ensureSunVsmVariant(physical);
      else update = vsmPipelines;
    }
    const usingVsm = sunVsm !== undefined && update !== pipelines;
    const traceResources = input.worldSdf.tracingResources;
    const worldTraceGroup = this.bindGroups.create(this.device, {
      layout: update.updateTrace.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: traceResources.fineTable } },
        { binding: 1, resource: { buffer: traceResources.coarseTable } },
        { binding: 2, resource: traceResources.fineAtlasView },
        { binding: 3, resource: traceResources.coarseAtlasView },
        { binding: 4, resource: { buffer: traceResources.window } },
        { binding: 7, resource: traceResources.linearSampler },
        { binding: 8, resource: { buffer: traceResources.sdfBlob } },
      ],
    });
    const envGroup = this.environmentGroup(update.updateTrace, input);
    const lightUniform = input.lightGrid?.uniform ?? this.emptyLightUniform;
    const lightRecords = input.lightGrid?.records ?? this.emptyLightRecords;
    const lightGridData = input.lightGrid?.gridData ?? this.emptyLightGridData;
    const g3Update = this.bindGroups.create(this.device, {
      layout: update.updateTrace.getBindGroupLayout(3),
      entries: [
        { binding: 1, resource: { buffer: this.updateQueue } },
        { binding: 8, resource: { buffer: this.staging } },
        { binding: 9, resource: { buffer: this.frameControl, size: 16 } },
        { binding: 12, resource: { buffer: lightUniform } },
        { binding: 13, resource: { buffer: lightRecords } },
        { binding: 14, resource: { buffer: lightGridData } },
        ...(usingVsm
          ? [
              { binding: GI_SURFACE_CACHE_VSM_BINDINGS.constants, resource: { buffer: sunVsm!.constants } },
              {
                binding: GI_SURFACE_CACHE_VSM_BINDINGS.descriptors,
                resource: { buffer: sunVsm!.descriptors.buffer, offset: sunVsm!.descriptors.offset, size: sunVsm!.descriptors.size },
              },
              { binding: GI_SURFACE_CACHE_VSM_BINDINGS.atlas, resource: sunVsm!.atlas },
              { binding: GI_SURFACE_CACHE_VSM_BINDINGS.sampler, resource: sunVsm!.sampler },
            ]
          : []),
      ],
    });

    // Pass 1 (Scope 326): resetQueues -> 128-WG active-bitset decay -> 1-WG in-place queue compaction + indirect args.
    // Ended strictly BEFORE any dispatchWorkgroupsIndirect(this.counters, ...) to satisfy WebGPU sync-scope validation.
    let pass = sharedPass ?? command.beginComputePass({ label: "GI/World" }, 326);
    pass.setPipeline(pipelines.resetQueues);
    pass.setBindGroup(0, this.emptyGroup);
    pass.setBindGroup(1, this.cacheGroup1);
    pass.setBindGroup(2, this.emptyGroup);
    pass.setBindGroup(3, this.g3Decay);
    pass.dispatchWorkgroups(RESET_GROUPS);

    pass.setPipeline(pipelines.decay);
    pass.dispatchWorkgroups(ACTIVE_BITSET_GROUPS);

    pass.setPipeline(pipelines.compactQueues);
    pass.dispatchWorkgroups(1);
    pass.end();

    if (birthBudget > 0) {
      const birthCount = Math.min(birthBudget, GI_SURFACE_CACHE_N_BIRTH);
      const birthPass = command.beginComputePass({ label: "GI/World birth" }, 326);
      birthPass.setPipeline(pipelines.birthRays);
      birthPass.setBindGroup(0, this.emptyGroup);
      birthPass.setBindGroup(1, this.cacheGroup1);
      birthPass.setBindGroup(2, this.emptyGroup);
      birthPass.setBindGroup(3, this.g3BirthRays);
      birthPass.dispatchWorkgroupsIndirect(this.counters, 80);
      birthPass.end();

      this.exactTrace.trace(command, input.query, input.materials, this.birthRaysBuffer, this.birthHits, birthCount,
        undefined, "exact", this.counters, 16, 80);
      command.clearBuffer(this.birthMaterials, 0, birthCount * GI_SCENE_MATERIAL_BYTES);
      if (input.materials.virtual && input.feedback !== undefined) {
        input.materials.encode(command, this.birthHits, this.birthMaterials, false, input.feedback, birthCount,
          undefined, this.counters, 16);
      } else {
        input.materials.encode(command, this.birthHits, this.birthMaterials, false, undefined, birthCount,
          undefined, this.counters, 16);
      }
    }

    pass = command.beginComputePass({ label: "GI/World update" }, 326);
    if (birthBudget > 0) {
      const weatherRes = input.surfaceWeather ?? dummySurfaceWeather(this.device);
      const g3BirthApply = this.bindGroups.create(this.device, {
        layout: pipelines.birthApply.getBindGroupLayout(3),
        entries: [
          { binding: 0, resource: { buffer: this.birthQueue } },
          { binding: 6, resource: { buffer: this.birthHits } },
          { binding: 7, resource: { buffer: this.birthMaterials } },
          { binding: 11, resource: { buffer: this.dynamicMaskBuffer } },
          { binding: GI_SURFACE_WEATHER_UNIFORM_BINDING, resource: { buffer: weatherRes.uniform } },
          { binding: GI_SURFACE_WEATHER_OCCLUSION_BINDING, resource: { buffer: weatherRes.occlusionPacked } },
        ],
      });
      pass.setPipeline(pipelines.birthApply);
      pass.setBindGroup(0, worldTraceGroup);
      pass.setBindGroup(1, this.cacheGroup1BirthApply);
      pass.setBindGroup(2, this.emptyGroup);
      pass.setBindGroup(3, g3BirthApply);
      pass.dispatchWorkgroupsIndirect(this.counters, 80);
    }

    pass.setBindGroup(0, worldTraceGroup);
    pass.setBindGroup(1, this.cacheGroup1);
    pass.setBindGroup(2, envGroup);
    pass.setBindGroup(3, g3Update);
    // Card F1 event-driven full-room refresh on discrete light steps ONLY (0 steady-state/orbit cost, 0 B extra VRAM):
    // f0: refresh 100% of resetLocal cells before bounce rays, then f0..f2 run race-free double-buffered 2-ray bounce
    // waves over all dirty/clamped cells before normal 8k updateTrace+apply propagates the next bounce on priority cells.
    if (runStepBurstLocal && !zeroLocalLights) {
      pass.setPipeline(update.stepBurstLocal);
      pass.dispatchWorkgroups(STEP_BURST_GROUPS);
    }
    if (runStepBurstBounce) {
      pass.setPipeline(update.stepBurstBounceTrace);
      pass.dispatchWorkgroups(STEP_BURST_GROUPS);
      pass.setPipeline(update.stepBurstBounceCommit);
      pass.dispatchWorkgroups(STEP_BURST_GROUPS);
    }
    pass.setPipeline(update.updateTrace);
    pass.dispatchWorkgroupsIndirect(this.counters, 96);

    pass.setPipeline(update.apply);
    pass.dispatchWorkgroupsIndirect(this.counters, 96);
    pass.end();

    void generation;
    this.steps++;
    this.stepsSinceClear++;
  }

  override async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.bindGroups.clear();
    // Destroy all VRAM resources immediately; in-flight background `createComputePipelineAsync`
    // jobs in `pendingJobs` check `this.stopped` and discard safely without touching buffers.
    await this.exactTrace.retire();
    this.destroy();
  }
}
