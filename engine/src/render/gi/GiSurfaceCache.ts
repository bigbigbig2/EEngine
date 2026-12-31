import type {GiSceneQuery} from "./GiSceneQuery.js";
import {GI_WEATHER_ROOF_REQUEST_WGSL,GI_WEATHER_ROOF_SCATTER_WGSL} from "../../shaders/gi/gi_weather_roof_query.js";
import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from "../../shaders/gi/gi_surface_direct_abi.js";
import type {GiBroadUncertainBounds} from "./GiBroadUncertainBounds.js";
import type {GiBroadUncertainRiskResources} from "./GiBroadUncertainRisk.js";
import {giPrimaryResidualDummy} from "./GiSourcePrimary.js";
import {giSourceHeightHitBytes} from "../../shaders/gi/gi_source_height_context.js";
import { core8WindLayout } from "../lighting/Core8GeometryProfile.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import {compileGiInlineAlphaReplay,prepareGiInlineAlphaReplay,type GiInlineAlphaReplayPipelines} from "./GiInlineAlphaReplay.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationPriority, PipelineCompilationQueue, PipelineDeviceDestroyedError, lazyPipelineShaderModule } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import {
  giSurfaceCacheOwnerWgsl, GI_SURFACE_CACHE_SCENE_DEMAND_WGSL,GI_SURFACE_CACHE_GRID_DEMAND_WGSL, GI_SURFACE_CACHE_DIRECT_BIRTH_WGSL, GI_SURFACE_CACHE_DIRECT_BIRTH_SCATTER_WGSL, GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS, GI_SURFACE_CACHE_CAPACITY, GI_SURFACE_CACHE_CLAMP_WGSL, GI_SURFACE_CACHE_GEOMETRY_WORDS, GI_SURFACE_CACHE_SOURCE_WORDS, GI_SURFACE_CACHE_SERVICE_WORDS,GI_SURFACE_CACHE_SOLVER_LOW_WORDS,GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS,GI_SURFACE_CACHE_SERVICE_DEBT_BIT,GI_SURFACE_CACHE_SERVICE_PHYSICAL_BIT,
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
  GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS_BIT,
} from "../../shaders/gi/gi_surface_cache.js";
import {
  GI_SC_SPLIT_CELL_DIRECT_BYTES,
  GI_SC_SPLIT_COUNTER_WORDS,
  GI_SC_SPLIT_HIT_BYTES,
  GI_SC_SPLIT_INDIRECT_BYTES,
  GI_SC_SPLIT_MAX_CELLS,
  GI_SC_SPLIT_MAX_RAYS,
  GI_SC_SPLIT_RAY_BYTES,
  giSurfaceCacheSplitCwbvh8TraceWgsl,
  giSurfaceCacheSplitPrepWgsl,
  giSurfaceCacheSplitRaygenWgsl,
  giSurfaceCacheSplitShadeWgsl,
} from "../../shaders/gi/gi_surface_cache_cwbvh8.js";
import {
  GI_DIRTY_COMPACT_BOX_LIMIT,
  GI_DIRTY_PAGE_BUFFER_BYTES,
  GI_DYNAMIC_MASK_WORDS,
  giCompactDirtyBoxesLinear,
  giPackDirtyBoxes,
  type GiDirtyBox, type GiDirtyShadowSource,
} from "./GiDynamicClassifier.js";
import {GiDynamicLocalShadow,giDynamicLocalProfile,giDynamicLocalProfileKey,type GiDynamicLocalPlan} from "./GiDynamicLocalShadow.js";
import type { GiLightGridResources } from "./GiLightGrid.js";
import { CLOUD_PARAMETERS_BYTES } from "../../shaders/clouds.js";
import { SURFACE_WEATHER_UNIFORM_BYTES } from "../../shaders/atmosphere/precipitation.js";
import {
  GI_SURFACE_WEATHER_OCCLUSION_BINDING,
  GI_SURFACE_WEATHER_FAR_RESULT_BINDING,
  GI_SURFACE_WEATHER_UNIFORM_BINDING,
} from "../../shaders/native/native_surface_weather.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GiExactTrace } from "./GiExactTrace.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneGeneration } from "./GiSceneLease.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";

interface SplitCwbvh8Pipelines {
  readonly reset: GPUComputePipeline;
  readonly raygen: GPUComputePipeline;
  readonly sortPrep: GPUComputePipeline;
  readonly sortScatter: GPUComputePipeline;
  readonly cwbvh8Trace: GPUComputePipeline;
  readonly cwbvh8Layout: GPUBindGroupLayout;
  readonly shade: GPUComputePipeline;
}
const splitPipelinesCache = new WeakMap<GPUDevice, Map<string, Promise<SplitCwbvh8Pipelines>>>();
const splitTraceSharedCache = new WeakMap<GPUDevice, Map<string,Promise<readonly [GPUComputePipeline,GPUComputePipeline,GPUComputePipeline,GPUBindGroupLayout]>>>();
const splitAlphaReplayCache=new WeakMap<GPUDevice,Map<string,Promise<GiInlineAlphaReplayPipelines>>>();
const splitCore8TraceCache = new WeakMap<GPUDevice, Map<string, Promise<readonly [GPUComputePipeline, GPUBindGroupLayout]>>>();

/** World-trace compilation mode selected from real scene/query capability (R1.02). */
export type GiWorldTraceMode = "auto" | "cwbvh8" | "sdf" | "deferred";

interface CoreOwnerPipelines {
  readonly resetQueues: GPUComputePipeline;
  readonly decay: GPUComputePipeline;
  readonly compactQueues: GPUComputePipeline;
  readonly birthApply: GPUComputePipeline;
  readonly apply: GPUComputePipeline;
}
const ownerModuleCache = new WeakMap<GPUDevice, Map<string, GPUShaderModule>>();
const coreOwnerPipelines = new WeakMap<GPUDevice, Map<string, Promise<CoreOwnerPipelines>>>();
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
  readonly group3BirthApply: GPUBindGroupLayout;
  readonly group3Update: GPUBindGroupLayout;
  readonly group3UpdateVsm: GPUBindGroupLayout;
  readonly group0: GPUBindGroupLayout;
  readonly splitGroup0Prep: GPUBindGroupLayout;
  readonly splitGroup0Raygen: GPUBindGroupLayout;
  readonly splitGroup0Trace: GPUBindGroupLayout;
  readonly splitGroup0Shade: GPUBindGroupLayout;
  readonly splitGroup3Raygen: GPUBindGroupLayout;
  readonly splitGroup3RaygenVsm: GPUBindGroupLayout;
  readonly splitGroup3Shade: GPUBindGroupLayout;
  readonly splitCwbvhG1: GPUBindGroupLayout;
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
    const group3BirthApply = device.createBindGroupLayout({ label: "GI surface cache group 3 (birth apply)", entries: [
      storage(0),storageRead(5),
      storageRead(6),
      storageRead(7),
      storageRead(11),
      uniform(GI_SURFACE_WEATHER_UNIFORM_BINDING),
      storageRead(GI_SURFACE_WEATHER_OCCLUSION_BINDING),
      storageRead(GI_SURFACE_WEATHER_FAR_RESULT_BINDING),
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
    const splitGroup0Prep = device.createBindGroupLayout({
      label: "GI surface cache split prep g0",
      entries: [storage(0), storage(1)],
    });
    const splitGroup0Raygen = device.createBindGroupLayout({
      label: "GI surface cache split raygen g0",
      entries: [storage(0), storage(1), storage(2), storage(3), uniform(4)],
    });
    const splitGroup0Trace = device.createBindGroupLayout({
      label: "GI surface cache split trace g0",
      entries: [storageRead(0), storageRead(1), storageRead(2), storage(3), storageRead(4), uniform(5),...(device.limits.maxStorageBuffersPerShaderStage>=16?[storageRead(9)]:[])],
    });
    const splitGroup0Shade = device.createBindGroupLayout({
      label: "GI surface cache split shade g0",
      entries: [storageRead(0), storageRead(1), storageRead(2), uniform(3)],
    });
    const splitGroup3Raygen = device.createBindGroupLayout({
      label: "GI surface cache split raygen g3",
      entries: [storageRead(1), uniform(12), storageRead(13), storageRead(14)],
    });
    const splitGroup3RaygenVsm = device.createBindGroupLayout({
      label: "GI surface cache split raygen g3 (sun VSM)",
      entries: [
        storageRead(1), uniform(12), storageRead(13), storageRead(14),
        uniform(vb.constants), storageRead(vb.descriptors),
        { binding: vb.atlas, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: vb.sampler, visibility: GPUShaderStage.COMPUTE, sampler: { type: "non-filtering" } },
      ],
    });
    const splitGroup3Shade = device.createBindGroupLayout({
      label: "GI surface cache split shade g3",
      entries: [storageRead(1), storage(8), uniform(12), storageRead(13), storageRead(14)],
    });
    const splitCwbvhG1 = device.createBindGroupLayout({
      label: "GI surface cache split CWBVH-8 g1",
      entries: [
        storageRead(0), storageRead(1), storageRead(2), storageRead(3), storageRead(4),
        storageRead(5), storageRead(6), storageRead(7), storageRead(8), uniform(9), storageRead(10),
      ],
    });
    const empty = device.createBindGroupLayout({ label: "GI surface cache empty placeholder", entries: [] });
    layouts = {
      group1, group1BirthApply, group3Decay, group3BirthApply,
      group3Update, group3UpdateVsm, group0:empty,
      splitGroup0Prep, splitGroup0Raygen, splitGroup0Trace, splitGroup0Shade,
      splitGroup3Raygen, splitGroup3RaygenVsm, splitGroup3Shade, splitCwbvhG1,
      empty,
    };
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
const envLayouts = new WeakMap<GPUDevice, Map<boolean, GPUBindGroupLayout>>();
function environmentLayout(device: GPUDevice, physical: boolean): GPUBindGroupLayout {
  let byPhys = envLayouts.get(device);
  if (byPhys === undefined) {
    byPhys = new Map();
    envLayouts.set(device, byPhys);
  }
  let layout = byPhys.get(physical);
  if (layout === undefined) {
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
    layout = device.createBindGroupLayout({ label: `GI surface cache group 2 (physical=${physical})`, entries });
    byPhys.set(physical, layout);
  }
  return layout;
}

function getOwnerModule(device: GPUDevice, physical: boolean, sunVsm: boolean): GPUShaderModule {
  let byKey = ownerModuleCache.get(device);
  if (byKey === undefined) {
    byKey = new Map();
    ownerModuleCache.set(device, byKey);
  }
  const key = `${physical}/${sunVsm}`;
  let mod = byKey.get(key);
  if (mod === undefined) {
    mod = device.createShaderModule({
      label: `GI surface cache (physical=${physical}, sunVsm=${sunVsm})`,
      code: giSurfaceCacheOwnerWgsl(physical, sunVsm),
    });
    byKey.set(key, mod);
  }
  return mod;
}

async function compileCoreOwner(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal,
  sunVsm = false
): Promise<CoreOwnerPipelines> {
  const module = ()=>getOwnerModule(device, physical, sunVsm);
  const compile = PipelineCompilationQueue.forDevice(device);
  const { group0, group1, group1BirthApply, group3Decay, group3BirthApply, group3Update: group3UpdateBase, group3UpdateVsm, empty } = sharedBufferLayouts(device);
  const group3Update = sunVsm ? group3UpdateVsm : group3UpdateBase;
  const group2 = environmentLayout(device, physical);
  const decayLayout = device.createPipelineLayout({ label: `GI surface cache decay layout`,
    bindGroupLayouts: [empty, group1, empty, group3Decay] });
  const birthApplyLayout = device.createPipelineLayout({ label: `GI surface cache birth apply layout`,
    bindGroupLayouts: [group0, group1BirthApply, empty, group3BirthApply] });
  const updateLayout = device.createPipelineLayout({ label: `GI surface cache update layout (physical=${physical})`,
    bindGroupLayouts: [group0, group1, group2, group3Update] });
  const run = (entryPoint: string, layout: GPUPipelineLayout) => compile.run(() => device.createComputePipelineAsync({
    label: `GI surface cache ${entryPoint}`, layout, compute: { module:module(), entryPoint } }), `GI/surface cache ${entryPoint}`, priority);
  const [
    resetQueues,
    decay,
    compactQueues,
    birthApply,
    apply
  ] = await Promise.all([
    run("gi_surface_cache_reset_queues", decayLayout),
    run("gi_surface_cache_decay", decayLayout),
    run("gi_surface_cache_compact_queues", decayLayout),
    run("gi_surface_cache_birth_apply", birthApplyLayout),
    run("gi_surface_cache_apply", updateLayout),
  ]);
  return {
    resetQueues,
    decay,
    compactQueues,
    birthApply,
    apply
  };
}

async function compileCore(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal,
  sunVsm = false
): Promise<CoreOwnerPipelines> {
  let byKey = coreOwnerPipelines.get(device);
  if (byKey === undefined) {
    byKey = new Map();
    coreOwnerPipelines.set(device, byKey);
  }
  const key = `${physical}/${sunVsm}`;
  let pending = byKey.get(key);
  if (pending === undefined) {
    pending = compileCoreOwner(device, physical, priority, sunVsm);
    byKey.set(key, pending);
    void pending.catch(() => { byKey!.delete(key); });
  }
  return pending;
}

async function compileSplitTraceShared(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal,withWpo=false,partial=false
): Promise<readonly [GPUComputePipeline,GPUComputePipeline,GPUComputePipeline,GPUBindGroupLayout]> {
  let cache=splitTraceSharedCache.get(device);
  if(cache===undefined){cache=new Map();splitTraceSharedCache.set(device,cache);}
  const key=`${withWpo}/${partial}`;
  let pending=cache.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const { splitGroup0Prep, splitGroup0Trace, splitCwbvhG1:staticG1 } = sharedBufferLayouts(device);
    const C=GPUShaderStage.COMPUTE;
    const splitCwbvhG1=withWpo||partial?device.createBindGroupLayout({entries:[
      ...Array.from({length:11},(_,binding):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type:binding===9?"uniform":binding===1&&partial?"storage":"read-only-storage"}})),
      ...(withWpo?[
        {binding:11,visibility:C,buffer:{type:"uniform"}},
        {binding:12,visibility:C,buffer:{type:"uniform"}},
        {binding:13,visibility:C,texture:{sampleType:"float"}},
        {binding:14,visibility:C,sampler:{type:"filtering"}}
      ] as GPUBindGroupLayoutEntry[]:[])
    ]}):staticG1;
    const prepModule = lazyPipelineShaderModule(device,()=>({
      label: "GI surface cache split prep",
      code: giSurfaceCacheSplitPrepWgsl(),
    }));
    const prepLayout = device.createPipelineLayout({
      label: "GI surface cache split prep layout",
      bindGroupLayouts: [splitGroup0Prep],
    });
    const module = lazyPipelineShaderModule(device,()=>({
      label: "GI surface cache split CWBVH-8 trace",
      code: giMissingLeafFeedbackWgsl(giSurfaceCacheSplitCwbvh8TraceWgsl(null,withWpo,false,false,device.limits.maxStorageBuffersPerShaderStage>=16),partial),
    }));
    const layout = device.createPipelineLayout({
      label: "GI surface cache split CWBVH-8 trace layout",
      bindGroupLayouts: [splitGroup0Trace, splitCwbvhG1],
    });
    pending = Promise.all([
      compile.run(
        () => device.createComputePipelineAsync({
          label: "GI surface cache gi_sc_split_reset",
          layout: prepLayout,
          compute: { module: prepModule(), entryPoint: "gi_sc_split_reset" },
        }),
        "GI/surface cache split reset",
        priority
      ),
      compile.run(
        () => device.createComputePipelineAsync({
          label: "GI surface cache gi_sc_split_sort_prep",
          layout: prepLayout,
          compute: { module: prepModule(), entryPoint: "gi_sc_split_sort_prep" },
        }),
        "GI/surface cache split sort prep",
        priority
      ),
      compile.run(
        () => device.createComputePipelineAsync({
          label: "GI surface cache gi_sc_split_cwbvh8_trace",
          layout,
          compute: { module:module(), entryPoint: "gi_sc_split_cwbvh8_trace" },
        }),
        "GI/surface cache split cwbvh8 trace",
        priority
      ),
    ]).then(([reset,prep,trace])=>[reset,prep,trace,splitCwbvhG1] as const);
    cache.set(key,pending);
    void pending.catch(()=>cache!.delete(key));
  }
  return pending;
}

const splitShadeCache = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();

async function compileSplitShade(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal,resolvedDynamicLocal=false,canonicalSources=false
): Promise<GPUComputePipeline> {
  let byPhys = splitShadeCache.get(device);
  if (byPhys === undefined) {
    byPhys = new Map();
    splitShadeCache.set(device, byPhys);
  }
  const key=physical+"/"+resolvedDynamicLocal+"/"+canonicalSources;
  let pending = byPhys.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const { group1, splitGroup0Shade, splitGroup3Shade } = sharedBufferLayouts(device);
    const group2 = environmentLayout(device, physical);
    const shadeModule = lazyPipelineShaderModule(device,()=>({
      label: `GI surface cache split shade (physical=${physical})`,
      code: giSurfaceCacheSplitShadeWgsl(physical,resolvedDynamicLocal,canonicalSources),
    }));
    const dynamicG0=resolvedDynamicLocal||canonicalSources?device.createBindGroupLayout({entries:[
      ...[0,1,2,...(resolvedDynamicLocal?[4]:[]),...(canonicalSources?[5]:[])].map(binding=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage" as const}})),
      {binding:3,visibility:GPUShaderStage.COMPUTE,buffer:{type:"uniform"}}
    ]}):splitGroup0Shade;
    const shadeLayout = device.createPipelineLayout({
      label: `GI surface cache split shade layout (physical=${physical})`,
      bindGroupLayouts: [dynamicG0, group1, group2, splitGroup3Shade],
    });
    pending = compile.run(
      () =>
        device.createComputePipelineAsync({
          label: "GI surface cache gi_sc_split_shade",
          layout: shadeLayout,
          compute: { module: shadeModule(), entryPoint: "gi_sc_split_shade" },
        }),
      "GI/surface cache gi_sc_split_shade",
      priority
    );
    byPhys.set(key, pending);
    void pending.catch(() => {
      if (byPhys!.get(key) === pending) byPhys!.delete(key);
    });
  }
  return pending;
}

async function compileSplit(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal,
  sunVsm = false,withWpo=false,partial=false
): Promise<SplitCwbvh8Pipelines> {
  let byKey = splitPipelinesCache.get(device);
  if (byKey === undefined) {
    byKey = new Map();
    splitPipelinesCache.set(device, byKey);
  }
  const key = `${physical}/${sunVsm}`+(withWpo||partial?`/${withWpo}/${partial}`:"");
  let pending = byKey.get(key);
  if (pending === undefined) {
    const compile = PipelineCompilationQueue.forDevice(device);
    const {
      group1,
      splitGroup0Raygen,
      splitGroup3Raygen,
      splitGroup3RaygenVsm,
    } = sharedBufferLayouts(device);
    const group2 = environmentLayout(device, physical);
    const raygenModule = lazyPipelineShaderModule(device,()=>({
      label: `GI surface cache split raygen (physical=${physical}, sunVsm=${sunVsm})`,
      code: giSurfaceCacheSplitRaygenWgsl(physical, sunVsm),
    }));
    const raygenLayout = device.createPipelineLayout({
      label: `GI surface cache split raygen layout (physical=${physical}, sunVsm=${sunVsm})`,
      bindGroupLayouts: [splitGroup0Raygen, group1, group2, sunVsm ? splitGroup3RaygenVsm : splitGroup3Raygen],
    });
    const run = (module: ()=>GPUShaderModule, entryPoint: string, layout: GPUPipelineLayout) =>
      compile.run(
        () => device.createComputePipelineAsync({ label: `GI surface cache ${entryPoint}`, layout, compute: { module:module(), entryPoint } }),
        `GI/surface cache ${entryPoint}`,
        priority
      );
    // LPT order: start the heaviest split shade shader at Normal priority FIRST so it never sits behind smaller Background jobs.
    const shadePromise = compileSplitShade(device, physical, PipelineCompilationPriority.Normal);
    pending = Promise.all([
      compileSplitTraceShared(device, priority,withWpo,partial),
      run(raygenModule, "gi_sc_split_raygen", raygenLayout),
      run(raygenModule, "gi_sc_split_sort_scatter", raygenLayout),
      shadePromise,
    ]).then(([[reset, sortPrep, cwbvh8Trace,cwbvh8Layout], raygen, sortScatter, shade]) => ({
      reset,
      raygen,
      sortPrep,
      sortScatter,
      cwbvh8Trace,cwbvh8Layout,
      shade,
    }));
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
const ACTIVE_BITSET_GROUPS = groups(GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS * 4);

/** Sun VSM sampling inputs (identical to `FogVsmInputs`). */
export interface GiSunVsmInputs {
  readonly constants: GPUBuffer;
  readonly descriptors: { readonly buffer: GPUBuffer; readonly offset: number; readonly size: number };
  readonly atlas: GPUTextureView;
  readonly sampler: GPUSampler;
}

/** Read-side diagnostic views of already paid production work; no extra
 * counter, dispatch, copy or readback is encoded by these receipts. */
export type GiDirectBirthReceipt=Readonly<{
  commandId:number;args:GPUBuffer;count:number;counters:GPUBuffer;
  actualBirthCountOffset:number;actualFallbackCountOffset:number;
}>;
export interface GiSurfaceCacheStepInput {
  readonly sourceOptics?:GPUBuffer|null;
  readonly sceneSurfaceDemand?:Readonly<{samples:GPUBuffer;args:GPUBuffer;capacity:number;staticRevision?:number;cellIds?:GPUBuffer;grid?:{buffer:GPUBuffer;size:number};dynamicSamples?:GPUBuffer;dynamicArgs?:GPUBuffer;dynamicCapacity?:number}>|null;
  readonly broadUncertainBounds?:GiBroadUncertainBounds;
  readonly broadUncertainRisk?:GiBroadUncertainRiskResources;
  readonly sourceFog?:import("../environment/FogView.js").FogFrame|null;
  readonly sourceMediumPhysical?:PhysicalEnvironmentView|null;
  readonly sourceFogEnabled?:boolean;
  readonly sourceFogRevision?:number;
  readonly query: import("./GiSceneQuery.js").GiSceneQuery;
  readonly materials: GiSceneMaterials;
  readonly referenceCamera: readonly [number, number, number];
  readonly referenceForward?: readonly [number, number, number];
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly sunEpoch: number;
  /** Same actual finite solar aperture as Native directional visibility. */
  readonly tanSunAngularRadius?: number;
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
  /** M3: true when dynamic instances moved in-place or local lights changed this frame (keeps bounded 8-ray window). */
  readonly hasActiveSceneMotion?: boolean;
  /** Card F1: true when zero active local lights exist in GiLightGrid this frame. */
  readonly hasZeroLocalLights?: boolean;
  /** R1.02: when false, keeps the scene on the active SDF world-trace path instead of triggering a throwaway CWBVH-8 split compile. */
  readonly preferCwbvh8?: boolean;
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
  private actualDynamicMask=false;
  private cwbvhSettleActive=false;
  private dynamicLocal:GiDynamicLocalShadow|null=null;
  private dynamicLocalPending:Promise<GiDynamicLocalShadow>|null=null;
  private readonly resolvedSplitShade=new Map<string,GPUComputePipeline>();
  private readonly resolvedSplitShadePending=new Set<string>();
  hasDynamicLocalDemand(lights?:GiLightGridResources|null):boolean {
    return this.actualDynamicMask&&lights?.hasShadowedSources===true;
  }
  prepareDynamicLocal(command:GPUCommandContext,input:{domain:"world"|"screen";query:import("./GiSceneQuery.js").GiSceneQuery;
    primary:GPUBuffer;hits:GPUBuffer;counts:GPUBuffer;lightGrid:GiLightGridResources;dispatch:GPUBuffer;dispatchOffset:number;capacity:number}):GiDynamicLocalPlan|null{
    if(!this.hasDynamicLocalDemand(input.lightGrid)||this.stopped)return null;
    const key=giDynamicLocalProfileKey(giDynamicLocalProfile(input.query));
    if(this.dynamicLocal&&this.dynamicLocal.valid&&this.dynamicLocal.capacity>=input.capacity&&this.dynamicLocal.profileKey===key){
      return this.dynamicLocal.prepare(command,input);
    }
    if(this.dynamicLocalPending===null){
      const pending=GiDynamicLocalShadow.create(this.device,Math.max(input.capacity,GI_SC_SPLIT_MAX_RAYS,this.dynamicLocal?.capacity??0),input.query,this.accounting);
      this.dynamicLocalPending=pending;
      void pending.then(next=>{
        if(this.stopped||!this.actualDynamicMask){void next.retire();return;}
        const old=this.dynamicLocal;this.dynamicLocal=next;void old?.retire();
      },error=>{console.error("GI dynamic local prepare failed",error);}).finally(()=>{if(this.dynamicLocalPending===pending)this.dynamicLocalPending=null;});
    }
    return null;
  }
  private prepareResolvedSplitShade(physical:boolean,canonicalSources=false,resolvedDynamicLocal=true):GPUComputePipeline|null{
    const key=[physical,canonicalSources,resolvedDynamicLocal].join("/");
    const ready=this.resolvedSplitShade.get(key);if(ready)return ready;
    if(!this.resolvedSplitShadePending.has(key)){
      this.resolvedSplitShadePending.add(key);
      void compileSplitShade(this.device,physical,PipelineCompilationPriority.Normal,resolvedDynamicLocal,canonicalSources).then(p=>{
        if(!this.stopped)this.resolvedSplitShade.set(key,p);
      },error=>console.error("GI source shade prepare failed",error)).finally(()=>this.resolvedSplitShadePending.delete(key));
    }
    return null;
  }
  private readonly emptyLightUniform: GPUBuffer;
  private readonly emptyLightRecords: GPUBuffer;
  private readonly emptyLightGridData: GPUBuffer;
  private pendingDirtyBoxes: GiDirtyBox[] = [];
  private pendingDirtySources:GiDirtyShadowSource[]=[];
  private pendingDirtyBoxCount = 0;
  private readonly birthQueue: GPUBuffer;
  private readonly updateQueue: GPUBuffer;
  private readonly counters: GPUBuffer;
  private readonly decayControl: GPUBuffer;
  private readonly frameControl: GPUBuffer;
  private readonly birthRaysBuffer: GPUBuffer;
  private readonly birthHits: GPUBuffer;
  private sourceHeightBirthHits:GPUBuffer|null=null;
  private lastBirthHitBuffer:GPUBuffer|null=null;
  lastDirectBirthReceipt:GiDirectBirthReceipt|null=null;
  lastCanonicalSourceOwner:{commandId:number;eligible:boolean;active:boolean;directCardsActive:boolean;legacyOrdinaryDispatches:number;reason:string}|null=null;
  private readonly birthMaterials: GPUBuffer;
  private readonly staging: GPUBuffer;
  private readonly splitRays: GPUBuffer;
  private readonly splitHits: GPUBuffer;
  private readonly splitCellDirect: GPUBuffer;
  private readonly splitSortedIndices: GPUBuffer;
  private readonly splitCounters: GPUBuffer;
  private readonly splitIndirect: GPUBuffer;
  private readonly exactTrace: GiExactTrace;
  private readonly emptyGroup: GPUBindGroup;
  private readonly cacheGroup1: GPUBindGroup;
  private readonly cacheGroup1BirthApply: GPUBindGroup;
  private readonly g3Decay: GPUBindGroup;
  private readonly splitG0Prep: GPUBindGroup;
  private readonly splitG0Raygen: GPUBindGroup;
  private readonly splitG0Trace: GPUBindGroup;
  private readonly splitAlphaReplay=new Map<string,GiInlineAlphaReplayPipelines>();
  private readonly splitAlphaPending=new Set<string>();
  private readonly splitCore8Trace = new Map<string, readonly [GPUComputePipeline, GPUBindGroupLayout]>();
  private readonly splitCore8Pending = new Set<string>();
  private readonly splitG0Shade: GPUBindGroup;
  private readonly splitG3Shade: GPUBindGroup;
  private readonly bindGroups = new GpuBindGroupCache(64);
  private readonly worldUniformBuf = new ArrayBuffer(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES);
  private readonly worldUniformF32 = new Float32Array(this.worldUniformBuf);
  private readonly worldUniformU32 = new Uint32Array(this.worldUniformBuf);
  private readonly decayControlScratch = new Uint32Array(4);
  private readonly frameControlScratch = new Uint32Array(4);
  private readonly coreByPhysical = new Map<boolean, CoreOwnerPipelines>();
  private readonly pendingCorePhysical = new Set<boolean>();
  /** Legacy SDF update_trace fallback (compiled strictly on actual SDF/uncached demand, never speculatively in Background). */
  /** M3 3-stage cascaded Merged-CWBVH-8 split pipelines (<= 48 VGPR/stage, primary path). */
  private readonly splitPipelinesByKey = new Map<string, SplitCwbvh8Pipelines>();
  private readonly pendingSplitKeys = new Set<string>();
  private worldMode: GiWorldTraceMode = "auto";
  private preferredSunVsm = false;
  private readonly pendingJobs = new Set<Promise<void>>();
  private clampPipeline: GPUComputePipeline | null = null;
  private resetLocalPipeline: GPUComputePipeline | null = null;
  private cursor = 0;
  private stopped = false;
  private sceneDemandPipeline:{pipeline:GPUComputePipeline;layout:GPUBindGroupLayout}|null=null;
  private gridDemandPipeline:{pipeline:GPUComputePipeline;layout:GPUBindGroupLayout}|null=null;
  private gridDemandCompiling=false;
  private sceneDemandCompiling=false;
  private lastStaticSceneDemand:{samples:GPUBuffer;revision:number;atlasAnchor:string}|null=null;
  private directBirthProgram:{prepare:GPUComputePipeline;scatter:GPUComputePipeline;layout:GPUBindGroupLayout}|null=null;
  private directBirthCompiling=false;
  private directBirthScratch:{rays:GPUBuffer;hits:GPUBuffer;map:GPUBuffer;args:GPUBuffer}|null=null;
  private weatherRoofProgram:{request:GPUComputePipeline;scatter:GPUComputePipeline}|null=null;
  private weatherRoofCompiling=false;
  private weatherRoofScratch:{args:GPUBuffer;results:GPUBuffer}|null=null;
  private weatherRoofUnknown:GPUBuffer|null=null;
  private readonly sourceCardLayoutRevision=0;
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
  private transportDirtyCount=0;
  beginTransportFrame():void { this.transportDirtyCount=0; }
  get currentTransportDirtyCount():number { return this.transportDirtyCount; }

  private teleportBurstSteps = 0;
  private dirtyBurstSteps = 0;
  private stepBurstSteps = 0;
  private lastSunEpoch = -1;
  private serviceGeneration=-1;
  private sunEpochBurstSteps = 0;
  private lastCameraX = Number.NaN;
  private lastCameraY = Number.NaN;
  private lastCameraZ = Number.NaN;
  private lastForwardX = Number.NaN;
  private lastForwardY = Number.NaN;
  private lastForwardZ = Number.NaN;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined, exactTrace: GiExactTrace) {
    super(device, "GI/surface cache", GI_SURFACE_CACHE_CAPACITY * (84 + (GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SERVICE_WORDS+GI_SURFACE_CACHE_SOLVER_LOW_WORDS)*4) + 11 * 1024 * 1024 + GI_SC_SPLIT_MAX_RAYS*144 + 4096, accounting);
    this.exactTrace = exactTrace;
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
      const storageWrite = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
      this.keys = this.allocate("keys", (GI_SURFACE_CACHE_CAPACITY + GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS) * 4, storageWrite);
      this.life = this.allocate("life", GI_SURFACE_CACHE_CAPACITY * 4, storageWrite);
      this.geometry = this.allocate(
        "geometry",
        GI_SURFACE_CACHE_CAPACITY * (GI_SURFACE_CACHE_GEOMETRY_WORDS + GI_SURFACE_CACHE_IDENTITY_WORDS + 1 + GI_SURFACE_CACHE_SOURCE_WORDS + GI_SURFACE_CACHE_SERVICE_WORDS+GI_SURFACE_CACHE_SOLVER_LOW_WORDS) * 4,
        storageWrite
      );
      this.material = this.allocate("material", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_MATERIAL_WORDS * 4, storageWrite);
      this.indirect = this.allocate("indirect", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_INDIRECT_WORDS * 4, storageWrite);
      this.local = this.allocate("local", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_LOCAL_WORDS * 4, storageWrite);
      this.sun = this.allocate("sun", GI_SURFACE_CACHE_CAPACITY * 4, storageWrite);
      this.worldUniform = this.allocate("world uniform", GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES, uniform);
      this.dirtyBoxesBuffer = this.allocate("dirty boxes", GI_DIRTY_PAGE_BUFFER_BYTES, storageWrite);
      this.dynamicMaskBuffer = this.allocate("dynamic mask", GI_DYNAMIC_MASK_WORDS * 4, storageWrite);
      device.queue.writeBuffer(this.dynamicMaskBuffer, 0, new Uint32Array(GI_DYNAMIC_MASK_WORDS));
      this.emptyLightUniform = this.allocate("empty light uniform", 32, uniform);
      device.queue.writeBuffer(this.emptyLightUniform, 0, new Uint32Array(8));
      this.emptyLightRecords = this.allocate("empty light records", 64, storageWrite);
      this.emptyLightGridData = this.allocate("empty light grid", 128 * 4, storageWrite);
      this.birthQueue = this.allocate("birth queue", GI_SURFACE_CACHE_N_BIRTH * 4, storage);
      this.updateQueue = this.allocate("update queue", GI_SURFACE_CACHE_U_CELLS_RESPONSE * 4, storage);
      this.counters = this.allocate("decay counters", GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS * 4, storageWrite | GPUBufferUsage.INDIRECT);
      this.decayControl = this.allocate("decay control", 16, uniform);
      this.frameControl = this.allocate("frame control", 16, uniform);
      this.birthRaysBuffer = this.allocate("birth rays", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_RAY_BYTES, storage);
      this.birthHits = this.allocate("birth hits", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_HIT_BYTES, storage);
      this.birthMaterials = this.allocate("birth materials", GI_SURFACE_CACHE_N_BIRTH * GI_SCENE_MATERIAL_BYTES*3, storageWrite);
      this.staging = this.allocate("update staging", GI_SURFACE_CACHE_U_CELLS_RESPONSE * 48, storageWrite);
      this.splitRays = this.allocate("split CWBVH-8 rays", GI_SC_SPLIT_MAX_RAYS * GI_SC_SPLIT_RAY_BYTES, storage);
      this.splitHits = this.allocate("split CWBVH-8 hits", GI_SC_SPLIT_MAX_RAYS * GI_SC_SPLIT_HIT_BYTES, storage);
      this.splitCellDirect = this.allocate("split cell direct", GI_SC_SPLIT_MAX_CELLS * GI_SC_SPLIT_CELL_DIRECT_BYTES, storage);
      this.splitSortedIndices = this.allocate("split sorted ray indices", GI_SC_SPLIT_MAX_RAYS * 4, storage);
      this.splitCounters = this.allocate("split ray counters", GI_SC_SPLIT_COUNTER_WORDS * 4, storageWrite);
      this.splitIndirect = this.allocate("split ray indirect args", GI_SC_SPLIT_INDIRECT_BYTES, storageWrite | GPUBufferUsage.INDIRECT);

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
      this.splitG0Prep = device.createBindGroup({
        label: "GI surface cache split prep g0",
        layout: layouts.splitGroup0Prep,
        entries: [
          { binding: 0, resource: { buffer: this.splitCounters } },
          { binding: 1, resource: { buffer: this.splitIndirect } },
        ],
      });
      this.splitG0Raygen = device.createBindGroup({
        label: "GI surface cache split raygen g0",
        layout: layouts.splitGroup0Raygen,
        entries: [
          { binding: 0, resource: { buffer: this.splitRays } },
          { binding: 1, resource: { buffer: this.splitCounters } },
          { binding: 2, resource: { buffer: this.splitCellDirect } },
          { binding: 3, resource: { buffer: this.splitSortedIndices } },
          { binding: 4, resource: { buffer: this.frameControl, size: 16 } },
        ],
      });
      this.splitG0Trace = device.createBindGroup({
        label: "GI surface cache split trace g0",
        layout: layouts.splitGroup0Trace,
        entries: [
          { binding: 0, resource: { buffer: this.splitRays } },
          { binding: 1, resource: { buffer: this.splitSortedIndices } },
          { binding: 2, resource: { buffer: this.splitCounters } },
          { binding: 3, resource: { buffer: this.splitHits } },
          { binding: 4, resource: { buffer: this.dynamicMaskBuffer } },
          { binding: 5, resource: { buffer: this.worldUniform } },
          ...(device.limits.maxStorageBuffersPerShaderStage>=16?[{binding:9,resource:{buffer:giPrimaryResidualDummy(device)}}]:[]),
        ],
      });
      this.splitG0Shade = device.createBindGroup({
        label: "GI surface cache split shade g0",
        layout: layouts.splitGroup0Shade,
        entries: [
          { binding: 0, resource: { buffer: this.splitRays } },
          { binding: 1, resource: { buffer: this.splitHits } },
          { binding: 2, resource: { buffer: this.splitCellDirect } },
          { binding: 3, resource: { buffer: this.frameControl, size: 16 } },
        ],
      });
      this.splitG3Shade = device.createBindGroup({
        label: "GI surface cache split shade g3 (default)",
        layout: layouts.splitGroup3Shade,
        entries: [
          { binding: 1, resource: { buffer: this.updateQueue } },
          { binding: 8, resource: { buffer: this.staging } },
          { binding: 12, resource: { buffer: this.emptyLightUniform } },
          { binding: 13, resource: { buffer: this.emptyLightRecords } },
          { binding: 14, resource: { buffer: this.emptyLightGridData } },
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
    priority = PipelineCompilationPriority.Background,
    options?: Readonly<{ readonly worldMode?: GiWorldTraceMode; readonly sunVsm?: boolean }>
  ): Promise<void> {
    const canSplit = (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= SUN_VSM_MIN_STORAGE_BUFFERS;
    const mode = options?.worldMode ?? "auto";
    const sunVsm = options?.sunVsm ?? physical;
    const effectiveMode = mode === "auto" ? (canSplit ? "cwbvh8" : "sdf") : mode;
    const worldJobs: Promise<unknown>[] =
      effectiveMode === "deferred"
        ? []
        : effectiveMode === "cwbvh8" && canSplit
          ? [compileSplit(device, physical, priority, sunVsm)]
          : [];
    return Promise.all([
      ...worldJobs,
      GiExactTrace.prewarm(device, priority),
      compileCore(device, physical, priority),
      compileClamp(device, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    initialPhysical?: boolean,
    options?: Readonly<{ readonly worldMode?: GiWorldTraceMode; readonly sunVsm?: boolean }>
  ): Promise<GiSurfaceCache> {
    const minStorageBuffers = 14;
    const maxStorage = device.limits?.maxStorageBuffersPerShaderStage ?? minStorageBuffers;
    if (maxStorage < minStorageBuffers) {
      throw new Error(
        `GI/surface cache requires maxStorageBuffersPerShaderStage >= ${minStorageBuffers} (got ${maxStorage})`
      );
    }
    // Launch lean core + only the confirmed active world-trace variant (never an unreachable background legacy copy).
    const clampPromise = compileClamp(device);
    const initialVariants: readonly boolean[] =
      initialPhysical !== undefined ? [initialPhysical] : [false, true];
    const variantPromises = initialVariants.map((physical) => [physical, compileCore(device, physical)] as const);
    const exactTrace = await GiExactTrace.create(device, GI_SURFACE_CACHE_N_BIRTH, accounting);
    const owner = new GiSurfaceCache(device, accounting, exactTrace);
    owner.worldMode = options?.worldMode ?? "auto";
    owner.preferredSunVsm = options?.sunVsm ?? (initialPhysical ?? false);
    owner.trackJob(
      clampPromise.then(
        ([clamp, resetLocal]) => {
          if (owner.stopped) return;
          owner.clampPipeline = clamp;
          owner.resetLocalPipeline = resetLocal;
        },
        (error) => owner.reportCompileFailure("clamp", error)
      )
    );
    const canSplit = (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= SUN_VSM_MIN_STORAGE_BUFFERS;
    const effectiveMode = owner.worldMode === "auto" ? (canSplit ? "cwbvh8" : "sdf") : owner.worldMode;
    for (const [physical, promise] of variantPromises) {
      owner.pendingCorePhysical.add(physical);
      owner.trackJob(
        promise
          .then(
            (compiled) => {
              if (owner.stopped) return;
              owner.coreByPhysical.set(physical, compiled);
            },
            (error) => owner.reportCompileFailure("core", error)
          )
          .finally(() => {
            owner.pendingCorePhysical.delete(physical);
          })
      );
      if (effectiveMode === "cwbvh8" && canSplit) {
        const sunVsm = options?.sunVsm ?? physical;
        owner.ensureSplitVariant(physical, sunVsm, PipelineCompilationPriority.Normal);
      }
    }
    return owner;
  }

  /** Activates compilation of the confirmed world-trace path (`cwbvh8` split vs `sdf` legacy) and sun-VSM pairing. */
  ensureWorldMode(physical: boolean, useSplit: boolean, sunVsm: boolean): void {
    const canSplit = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= SUN_VSM_MIN_STORAGE_BUFFERS;
    this.worldMode = useSplit && canSplit ? "cwbvh8" : "sdf";
    this.preferredSunVsm = sunVsm && canSplit;
    if (useSplit && canSplit) {
      this.ensureSplitVariant(physical, this.preferredSunVsm, PipelineCompilationPriority.Normal);
    }
  }

  private ensureSplitCore8Trace(withWpo = false, partial = false): void {
    const key = `${withWpo}/${partial}`;
    if (this.stopped || this.splitCore8Trace.has(key) || this.splitCore8Pending.has(key)) {
      return;
    }
    this.splitCore8Pending.add(key);
    let cache = splitCore8TraceCache.get(this.device);
    if (cache === undefined) {
      cache = new Map();
      splitCore8TraceCache.set(this.device, cache);
    }
    let task = cache.get(key);
    if (task === undefined) {
      const C = GPUShaderStage.COMPUTE;
      const ro = (binding: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: C,
        buffer: { type: "read-only-storage" },
      });
      const coreLayout = this.device.createBindGroupLayout({
        label: "GI/World Core8 direct trace g1",
        entries: [
          ro(0),
          partial ? { binding: 1, visibility: C, buffer: { type: "storage" } } : ro(1),
          ro(2),
          ro(3),
          { binding: 4, visibility: C, buffer: { type: "uniform" } },
          ...core8WindLayout(withWpo),
        ],
      });
      const layout = this.device.createPipelineLayout({
        label: "GI/World Core8 direct trace layout",
        bindGroupLayouts: [sharedBufferLayouts(this.device).splitGroup0Trace, coreLayout],
      });
      const code = giMissingLeafFeedbackWgsl(
        giSurfaceCacheSplitCwbvh8TraceWgsl(
          null,
          withWpo,
          false,
          false,
          this.device.limits.maxStorageBuffersPerShaderStage >= 16,
          true
        ),
        partial
      );
      const module = lazyPipelineShaderModule(this.device, () => ({
        label: `GI/World Core8 direct trace (${key})`,
        code,
      }));
      task = PipelineCompilationQueue.forDevice(this.device)
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `GI/World Core8 direct trace (${key})`,
              layout,
              compute: { module: module(), entryPoint: "gi_sc_split_cwbvh8_trace" },
            }),
          `GI/World Core8 direct trace (${key})`,
          PipelineCompilationPriority.Normal
        )
        .then((pipeline) => [pipeline, coreLayout] as const);
      cache.set(key, task);
      void task.catch(() => cache!.delete(key));
    }
    this.trackJob(
      task
        .then(
          (entry) => {
            if (!this.stopped) {
              this.splitCore8Trace.set(key, entry);
            }
          },
          (error) => this.reportCompileFailure("Core8 direct trace", error)
        )
        .finally(() => {
          this.splitCore8Pending.delete(key);
        })
    );
  }

  private ensureSplitAlphaReplay(withWpo=false,partial=false):void {
    const key=`${withWpo}/${partial}`;
    if(this.stopped||this.splitAlphaReplay.has(key)||this.splitAlphaPending.has(key))return;
    this.splitAlphaPending.add(key);
    let cache=splitAlphaReplayCache.get(this.device);
    if(cache===undefined){cache=new Map();splitAlphaReplayCache.set(this.device,cache);}
    let task=cache.get(key);
    if(task===undefined){
      task=compileGiInlineAlphaReplay(this.device,"GI/World exact path",sharedBufferLayouts(this.device).splitGroup0Trace,
        "gi_sc_split_cwbvh8_trace",(resume,wpo)=>giSurfaceCacheSplitCwbvh8TraceWgsl(resume,wpo,false,false,this.device.limits.maxStorageBuffersPerShaderStage>=16),3,true,undefined,withWpo,partial);
      cache.set(key,task);
      void task.catch(()=>cache!.delete(key));
    }
    this.trackJob(task.then(p=>{if(!this.stopped)this.splitAlphaReplay.set(key,p);},
      error=>this.reportCompileFailure("native alpha path",error)).finally(()=>{this.splitAlphaPending.delete(key);}));
  }

  private ensureSplitVariant(
    physical: boolean,
    sunVsm: boolean,
    priority = PipelineCompilationPriority.Normal,withWpo=false,partial=false
  ): void {
    const key = `${physical}/${sunVsm}`+(withWpo||partial?`/${withWpo}/${partial}`:"");
    if (
      this.stopped ||
      this.splitPipelinesByKey.has(key) ||
      this.pendingSplitKeys.has(key) ||
      (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) < SUN_VSM_MIN_STORAGE_BUFFERS
    ) {
      return;
    }
    this.pendingSplitKeys.add(key);
    this.trackJob(
      compileSplit(this.device, physical, priority, sunVsm,withWpo,partial)
        .then(
          (compiled) => {
            if (this.stopped) return;
            this.splitPipelinesByKey.set(key, compiled);
          },
          (error) => this.reportCompileFailure("split CWBVH-8", error)
        )
        .finally(() => {
          this.pendingSplitKeys.delete(key);
        })
    );
  }

  private reportCompileFailure(label: string, error: unknown): void {
    if (this.stopped && error instanceof PipelineDeviceDestroyedError) return;
    console.error(`GI/surface cache ${label} pipeline compile failed:`, error);
  }

  private trackJob(job: Promise<void>): void {
    const tracked = job.catch(() => undefined).finally(() => {
      this.pendingJobs.delete(tracked);
    });
    this.pendingJobs.add(tracked);
  }

  private ensurePhysicalVariant(physical: boolean): void {
    if (this.stopped || this.coreByPhysical.has(physical) || this.pendingCorePhysical.has(physical)) {
      return;
    }
    this.pendingCorePhysical.add(physical);
    this.trackJob(
      compileCore(this.device, physical)
        .then(
          (compiled) => {
            if (this.stopped) return;
            this.coreByPhysical.set(physical, compiled);
          },
          (error) => this.reportCompileFailure("core", error)
        )
        .finally(() => {
          this.pendingCorePhysical.delete(physical);
        })
    );
    const canSplit = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= SUN_VSM_MIN_STORAGE_BUFFERS;
    const effectiveMode = this.worldMode === "auto" ? (canSplit ? "cwbvh8" : "sdf") : this.worldMode;
    if (effectiveMode === "cwbvh8" && canSplit) {
      this.ensureSplitVariant(physical, this.preferredSunVsm, PipelineCompilationPriority.Normal);
    }
  }

  /** True once compute pipelines are compiled and ready to execute. */
  get ready(): boolean {
    return (
      !this.stopped &&
      this.clampPipeline !== null &&
      this.coreByPhysical.size > 0
    );
  }

  isReadyFor(physical: boolean, preferSplit?: boolean, wantSunVsm?: boolean): boolean {
    if (this.stopped) return false;
    const coreReady = this.coreByPhysical.has(physical);
    if (!coreReady) this.ensurePhysicalVariant(physical);
    const canSplit = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= SUN_VSM_MIN_STORAGE_BUFFERS;
    if (preferSplit !== undefined) {
      const sunVsm = Boolean(wantSunVsm) && canSplit;
      if (preferSplit && canSplit) {
        if (!this.splitPipelinesByKey.has(`${physical}/${sunVsm}`)) {
          this.ensureSplitVariant(physical, sunVsm, PipelineCompilationPriority.Normal);
        }
        return this.clampPipeline !== null && coreReady; // cold exact tail never blocks ordinary source production
      }
      // Ordinary source field remains a single current owner. It prepares its
      // physical profile on the first actual command, never an old SDF solver.
      return this.clampPipeline !== null && coreReady;
    }
    return this.clampPipeline !== null && coreReady;
  }

  get diagnostics() {
    return Object.freeze({ cursor: this.cursor, tilesCleared: this.tilesCleared,
      environmentClamps: this.environmentClamps, localLightResets: this.localLightResets,
      localBoxInvalidations: this.localBoxInvalidations, steps: this.steps,
      // M1: what the last step ran (bounce rays per update, budget control word) and whether sun-VSM is compiled.
      raysPerUpdate: this.lastRaysPerUpdate, budgetWord: this.lastBudgetWord, rayWord: this.lastRayWord,
      dynamicLocalBytes:this.dynamicLocal?.byteLength??0,dynamicLocalCapacity:this.dynamicLocal?.capacity??0,
      sunDirection: Array.from(this.lastSun.subarray(0, 3)), sunIrradiance: Array.from(this.lastSun.subarray(3, 6)),
      cameraStillSteps: this.cameraStillSteps, stationarySteps: this.stationarySteps,
      sunVsmReady:
        this.splitPipelinesByKey.has("true/true") ||
        this.splitPipelinesByKey.has("false/true") });
  }

  /** Uploads G3a dynamic-instance bitset (consumed in birth_apply -> dynamic hits become void). */
  setDynamicMask(mask: Uint32Array): void {
    if (this.stopped) return;
    const words = Math.min(mask.length, GI_DYNAMIC_MASK_WORDS);
    this.actualDynamicMask=mask.subarray(0,words).some(word=>word!==0);
    this.device.queue.writeBuffer(this.dynamicMaskBuffer, 0, mask.buffer as ArrayBuffer, mask.byteOffset, words * 4);
  }

  /** Queues linearly compacted dirty world AABBs (<= 1,024 with spatial-page bitmask, 0 truncation) for the next decay pass. */
  setDirtyBoxes(boxes: readonly GiDirtyBox[],sources:readonly GiDirtyShadowSource[]=[]): void {
    if (this.stopped || boxes.length === 0) return;
    const combined = this.pendingDirtyBoxes.length > 0 ? [...this.pendingDirtyBoxes, ...boxes] : [...boxes];
    const compacted = giCompactDirtyBoxesLinear(combined, GI_DIRTY_COMPACT_BOX_LIMIT).boxes;
    this.pendingDirtyBoxes = compacted;
    if(sources.length>0){
      const merged=new Map<string,GiDirtyShadowSource>();
      for(const l of [...this.pendingDirtySources,...sources])merged.set(`${l.center.join(",")}:${l.radius}:${l.reach}`,l);
      this.pendingDirtySources=[...merged.values()];
    }
    this.pendingDirtyBoxCount = compacted.length;
    this.localBoxInvalidations += compacted.length;
  }

  /** Read-only cell storage and counters for validation oracles and World stats labs
   * (`GI_SURFACE_CACHE_LOOKUP_WGSL`, group 1). */
  get lookupResources(): { readonly keys: GPUBuffer; readonly life: GPUBuffer; readonly geometry: GPUBuffer;
    readonly material: GPUBuffer; readonly indirect: GPUBuffer; readonly sun: GPUBuffer;
    readonly worldUniform: GPUBuffer; readonly local: GPUBuffer; readonly counters: GPUBuffer;
    readonly dynamicMask: GPUBuffer; readonly dirtyBoxes:GPUBuffer;
    /** Last step's update lanes (cell index per lane) and staging (flags word carries GI_SURFACE_CACHE_DIAG). */
    readonly updateQueue: GPUBuffer; readonly staging: GPUBuffer;
    /** Last birth batch: exact hits (GiSceneHit) and their evaluated materials (GiSceneMaterial), per lane. */
    readonly birthQueue: GPUBuffer; readonly birthHits: GPUBuffer; readonly birthMaterials: GPUBuffer;readonly lastDirectBirthReceipt?:GiDirectBirthReceipt|null } {
    return { keys: this.keys, life: this.life, geometry: this.geometry, material: this.material,
      indirect: this.indirect, sun: this.sun, worldUniform: this.worldUniform, local: this.local, counters: this.counters,
      dynamicMask: this.dynamicMaskBuffer, dirtyBoxes:this.dirtyBoxesBuffer,
      updateQueue: this.updateQueue, staging: this.staging,
      birthQueue: this.birthQueue, birthHits: this.lastBirthHitBuffer??this.birthHits, birthMaterials: this.birthMaterials,
      lastDirectBirthReceipt:this.lastDirectBirthReceipt };
  }

  private ensureDirectBirthProgram():void {
    if(this.directBirthCompiling||this.directBirthProgram||this.stopped)return;
    if(this.device.limits.maxStorageBuffersPerShaderStage<14)return;
    this.directBirthCompiling=true;
    const d=this.device,{group1,empty}=sharedBufferLayouts(d);
    const layout=d.createBindGroupLayout({label:"GI direct source birth",entries:Array.from({length:7},(_,binding)=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:binding===0||binding===6?"read-only-storage" as const:"storage" as const}}))});
    const prepareLayout=d.createPipelineLayout({label:"GI direct source birth",bindGroupLayouts:[empty,group1,empty,layout]});
    const q=PipelineCompilationQueue.forDevice(d);
    const run=(label:string,code:string,entryPoint:string,layout:GPUPipelineLayout|"auto")=>q.run(()=>d.createComputePipelineAsync({label,layout,compute:{module:d.createShaderModule({code}),entryPoint}}),label,PipelineCompilationPriority.Normal);
    void Promise.all([run("GI direct source birth",GI_SURFACE_CACHE_DIRECT_BIRTH_WGSL,"gi_direct_birth_prepare",prepareLayout),
      run("GI actual birth fallback scatter",GI_SURFACE_CACHE_DIRECT_BIRTH_SCATTER_WGSL,"gi_direct_birth_scatter","auto")])
      .then(([prepare,scatter])=>{if(!this.stopped)this.directBirthProgram={prepare,scatter,layout};},()=>{}).finally(()=>{this.directBirthCompiling=false;});
  }
  /** True far weather birth only: reuse the actual completed fallback-birth
   * ray/hit/map arena, run one authoritative current geometry/Alpha query.
   * A dry or map-covered frame submits no weather rays. */
  private encodeWeatherRoof(command:GPUCommandContext,input:GiSurfaceCacheStepInput,count:number,birthHits:GPUBuffer):GPUBuffer {
    const usage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
    if(!this.weatherRoofUnknown){
      this.weatherRoofUnknown=this.allocate("unresolved weather roof",4,usage);
      this.device.queue.writeBuffer(this.weatherRoofUnknown,0,new Float32Array([-1]));
    }
    const b=this.directBirthScratch,weather=input.surfaceWeather;
    if(!weather||!b){
      if(this.weatherRoofScratch){this.deferRelease([this.weatherRoofScratch.args,this.weatherRoofScratch.results]);this.weatherRoofScratch=null;}
      return this.weatherRoofUnknown;
    }
    if(!this.weatherRoofProgram&&!this.weatherRoofCompiling){
      this.weatherRoofCompiling=true;const d=this.device,q=PipelineCompilationQueue.forDevice(d);
      const run=(label:string,code:string)=>q.run(()=>d.createComputePipelineAsync({label,layout:"auto",compute:{module:d.createShaderModule({code}),entryPoint:"main"}}),label,PipelineCompilationPriority.Normal);
      void Promise.all([run("GI weather actual roof requests",GI_WEATHER_ROOF_REQUEST_WGSL),run("GI weather complete exact roof result",GI_WEATHER_ROOF_SCATTER_WGSL)])
        .then(([request,scatter])=>{if(!this.stopped)this.weatherRoofProgram={request,scatter};},()=>{}).finally(()=>{this.weatherRoofCompiling=false;});
    }
    const p=this.weatherRoofProgram;if(!p)return this.weatherRoofUnknown;
    if(!this.weatherRoofScratch){this.weatherRoofScratch={args:this.allocate("GI true weather roof args",32,usage|GPUBufferUsage.INDIRECT),results:this.allocate("GI true weather roof results",GI_SURFACE_CACHE_N_BIRTH*4,usage)};}
    const r=this.weatherRoofScratch;
    command.clearBuffer(b.rays);const init=command.allocateStagingSlice(new Uint32Array([0,1,1,0,0,1,1,0]),4,65536);
    command.copyBufferToBuffer(init.buffer,init.offset,r.args,0,32);
    let pass=command.beginComputePass({label:"GI actual far weather roof requests"},326);
    pass.setPipeline(p.request);pass.setBindGroup(0,this.bindGroups.create(this.device,{layout:p.request.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:this.birthRaysBuffer}},{binding:1,resource:{buffer:birthHits,size:count*GI_SCENE_HIT_BYTES}},{binding:2,resource:{buffer:this.counters}},
      {binding:3,resource:{buffer:weather.uniform}},{binding:4,resource:{buffer:weather.occlusionPacked}},
      {binding:5,resource:{buffer:b.rays}},{binding:6,resource:{buffer:b.map}},{binding:7,resource:{buffer:r.args}},{binding:8,resource:{buffer:r.results}}
    ]}));pass.dispatchWorkgroupsIndirect(this.counters,80);pass.end();
    // Original source/Native material products and their birth receipt are
    // untouched. The dead fallback scratch now contains actual far roof rays.
    this.exactTrace.trace(command,input.query,input.materials,b.rays,b.hits,count,undefined,"GI weather roof",r.args,0,16,false,
      input.materials.coverageVirtual?input.feedback:undefined,false,undefined,false,undefined,!this.exactTrace.canTraceRawQualified(command,input.query));
    pass=command.beginComputePass({label:"GI current roof result"},326);
    pass.setPipeline(p.scatter);pass.setBindGroup(0,this.bindGroups.create(this.device,{layout:p.scatter.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:b.hits}},{binding:1,resource:{buffer:b.map}},{binding:2,resource:{buffer:r.args}},{binding:3,resource:{buffer:r.results}}
    ]}));pass.dispatchWorkgroupsIndirect(r.args,16);pass.end();return r.results;
  }
  private encodeDirectBirth(command:GPUCommandContext,input:GiSurfaceCacheStepInput,count:number,birthHits:GPUBuffer,sourceHeight:boolean):boolean {
    const heightDemand=input.materials.geometrySourceHeightDemand(command)??this.emptyLightGridData;
    if(!this.directBirthProgram)this.ensureDirectBirthProgram();
    const p=this.directBirthProgram;if(!p)return false;
    if(!this.directBirthScratch){
      const usage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
      this.directBirthScratch={rays:this.allocate("actual fallback birth rays",GI_SURFACE_CACHE_N_BIRTH*GI_SCENE_RAY_BYTES,usage),
        hits:this.allocate("actual fallback birth hits",GI_SURFACE_CACHE_N_BIRTH*GI_SCENE_HIT_BYTES,usage),
        map:this.allocate("actual fallback birth lane map",GI_SURFACE_CACHE_N_BIRTH*4,usage),
        args:this.allocate("actual fallback birth indirect",32,usage|GPUBufferUsage.INDIRECT)};
    }
    const b=this.directBirthScratch;command.clearBuffer(b.rays);
    const init=command.allocateStagingSlice(new Uint32Array([0,1,1,0,0,1,1,0]),4,65536);
    command.copyBufferToBuffer(init.buffer,init.offset,b.args,0,32);
    const prepare=this.bindGroups.create(this.device,{layout:p.layout,entries:[
      {binding:0,resource:{buffer:this.birthQueue}},{binding:1,resource:{buffer:this.birthRaysBuffer}},{binding:2,resource:{buffer:birthHits,size:count*GI_SCENE_HIT_BYTES}},
      {binding:3,resource:{buffer:b.rays}},{binding:4,resource:{buffer:b.map}},{binding:5,resource:{buffer:b.args}},{binding:6,resource:{buffer:heightDemand}},
    ]});
    let pass=command.beginComputePass({label:"GI direct actual source birth",},326);
    pass.setPipeline(p.prepare);pass.setBindGroup(0,this.emptyGroup);pass.setBindGroup(1,this.cacheGroup1);pass.setBindGroup(2,this.emptyGroup);pass.setBindGroup(3,prepare);
    pass.dispatchWorkgroupsIndirect(this.counters,80);pass.end();
    this.exactTrace.trace(command,input.query,input.materials,b.rays,b.hits,count,undefined,"GI birth fallback",b.args,0,16,false,
      input.materials.coverageVirtual?input.feedback:undefined,false,undefined,false,undefined,!this.exactTrace.canTraceRawQualified(command,input.query));
    pass=command.beginComputePass({label:"GI birth actual source attributes"},326);
    pass.setPipeline(p.scatter);pass.setBindGroup(0,this.bindGroups.create(this.device,{layout:p.scatter.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:b.hits}},{binding:1,resource:{buffer:b.map}},{binding:2,resource:{buffer:b.args}},{binding:3,resource:{buffer:birthHits,size:count*GI_SCENE_HIT_BYTES}},
    ]}));pass.dispatchWorkgroupsIndirect(b.args,16);
    input.query.encodeHitAttributes(command,this.birthRaysBuffer,birthHits,count,pass,0,0,this.counters,80,sourceHeight,input.materials.geometryAttributeDemand?.(command));
    pass.end();
    this.lastDirectBirthReceipt=Object.freeze({commandId:command.id,args:b.args,count,counters:this.counters,actualBirthCountOffset:8*4,actualFallbackCountOffset:3*4});
    command.onAborted.addOne(()=>{if(this.lastDirectBirthReceipt?.commandId===command.id)this.lastDirectBirthReceipt=null;});
    return true;
  }
  private ensureSceneDemandPipeline(grid=false):void {
    if((grid?(this.gridDemandCompiling||this.gridDemandPipeline):(this.sceneDemandCompiling||this.sceneDemandPipeline))||this.stopped)return;
    if(grid)this.gridDemandCompiling=true;else this.sceneDemandCompiling=true;
    const device=this.device;
    const {group1,empty}=sharedBufferLayouts(device);
    const layout=device.createBindGroupLayout({label:"GI scene surface demand inputs",entries:[
      {binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage"}},
      {binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage"}},
      {binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage"}},
      ...(grid?[{binding:3,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage" as const}},{binding:4,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage" as const}}]:[]),
    ]});
    const pipelineLayout=device.createPipelineLayout({label:"GI scene surface demand",bindGroupLayouts:[empty,group1,empty,layout]});
    const compile=PipelineCompilationQueue.forDevice(device);
    void compile.run(()=>device.createComputePipelineAsync({label:"GI scene surface demand",layout:pipelineLayout,
      compute:{module:device.createShaderModule({label:"GI scene surface demand",code:grid?GI_SURFACE_CACHE_GRID_DEMAND_WGSL:GI_SURFACE_CACHE_SCENE_DEMAND_WGSL}),entryPoint:"gi_surface_cache_scene_demand"}}),"GI scene surface demand",PipelineCompilationPriority.Normal)
      .then(pipeline=>{if(!this.stopped){if(grid)this.gridDemandPipeline={pipeline,layout};else this.sceneDemandPipeline={pipeline,layout};}},()=>{}).finally(()=>{if(grid)this.gridDemandCompiling=false;else this.sceneDemandCompiling=false;});
  }
  /** Clears the entire surface cache deterministically (design §3.2 "失效", Card C C1/C7):
   * zeroes keys, life, geometry (+ Plane-1 identity), material, indirect, local, sun, and decay
   * counters, and resets cursor / camera / epoch phase so same-pose revisit starts from bit-identical state. */
  invalidateFull(command: GPUCommandContext): void {
    this.lastStaticSceneDemand=null;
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
    this.pendingDirtySources=[];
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
  /** Immediately clears accumulated indirect/environment bounce radiance while preserving cell keys,
   * geometry, materials, and direct sun/local light state (0-frame lightning extinction with 0 KEY_EMPTY sky leak). */
  invalidateSourceIncident(command:GPUCommandContext):void{
    this.observe(command);
    const offset=GI_SURFACE_CACHE_CAPACITY*(GI_SURFACE_CACHE_GEOMETRY_WORDS+GI_SURFACE_CACHE_IDENTITY_WORDS+1+GI_SURFACE_CACHE_SOURCE_WORDS)*4;
    command.clearBuffer(this.geometry,offset,GI_SURFACE_CACHE_CAPACITY*(GI_SURFACE_CACHE_SERVICE_WORDS)*4);
    command.clearBuffer(this.counters,GI_SURFACE_CACHE_COUNTER_WORDS*4,(GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS-GI_SURFACE_CACHE_COUNTER_WORDS)*4);
  }

  invalidateIndirect(command: GPUCommandContext): void {
    this.invalidateSourceIncident(command);
    this.observe(command);
    command.clearBuffer(this.indirect, 0, this.indirect.size);
    const lowOffset=GI_SURFACE_CACHE_CAPACITY*(GI_SURFACE_CACHE_GEOMETRY_WORDS+GI_SURFACE_CACHE_IDENTITY_WORDS+1+GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SERVICE_WORDS)*4;
    command.clearBuffer(this.geometry,lowOffset,GI_SURFACE_CACHE_CAPACITY*GI_SURFACE_CACHE_SOLVER_LOW_WORDS*4);
    this.notifyDiscreteStep();
    this.environmentClamps++;
    this.stationarySteps = 0;
  }

  invalidateEnvironment(command: GPUCommandContext): void {
    this.invalidateSourceIncident(command);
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
    this.invalidateSourceIncident(command);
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
    const legacyRate = captureAmortizationOff("revert.gi-cache-rate");
    const minClearSteps = this.cwbvhSettleActive && !legacyRate ? 16 : 96;
    const minStationarySteps = legacyRate
      ? 64
      : this.cwbvhSettleActive
        ? 16
        : GI_SURFACE_CACHE_SETTLE_STEPS;
    if (
      this.stopped ||
      captureAmortizationOff("gi.surface-cache-birth") ||
      this.stepsSinceClear < minClearSteps ||
      this.stationarySteps < minStationarySteps ||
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
    this.lastDirectBirthReceipt=null;
    if(!this.hasDynamicLocalDemand(input.lightGrid)&&this.dynamicLocal!==null){const old=this.dynamicLocal;this.dynamicLocal=null;void old.retire();}
    const physical = input.physical !== null;
    const pipelines = this.coreByPhysical.get(physical);
    if (pipelines === undefined) this.ensurePhysicalVariant(physical);
    if (this.stopped || pipelines === undefined) {
      sharedPass?.end();
      return;
    }
    const withWpo=input.query.hasWindGeometry;
    const partial=input.query.hasMissingSubtrees;
    const queryProfile=`${withWpo}/${partial}`;
    const profileSuffix=withWpo||partial?`/${queryProfile}`:"";

    const wantsSplit=input.preferCwbvh8!==false&&!captureAmortizationOff("revert.m3-gi-cwbvh8");
    const wantsSunVsm=input.sunVsm!==undefined&&!captureAmortizationOff("revert.gi-cache-vsm")&&
      (this.device.limits?.maxStorageBuffersPerShaderStage??8)>=SUN_VSM_MIN_STORAGE_BUFFERS;

    if(wantsSplit&&input.query.shadowInlineReady&&(withWpo||partial)){
      if(!this.splitPipelinesByKey.has(`${physical}/${wantsSunVsm}`+profileSuffix)){
        this.ensureSplitVariant(physical,wantsSunVsm,PipelineCompilationPriority.Normal,withWpo,partial);

      }
    }
    if (wantsSplit && input.query.shadowInlineReady && !this.splitCore8Trace.has(queryProfile)) {
      this.ensureSplitCore8Trace(withWpo, partial);
    }
    this.observe(command);
    const wf = this.worldUniformF32;
    const revertEnergy = captureAmortizationOff("revert.m3-gi-energy-conservation");
    const revertCwbvh8 = captureAmortizationOff("revert.m3-gi-cwbvh8");
    const revertDynShading = captureAmortizationOff("revert.m3-gi-dynamic-shading");
    const revertRooflineSplit = captureAmortizationOff("revert.m3-gi-roofline-split");
    wf[0] = input.sunDirection[0];
    wf[1] = input.sunDirection[1];
    wf[2] = input.sunDirection[2];
    this.worldUniformU32[3] =
      ((revertEnergy ? 1 : 0) |
        (revertDynShading ? 4 : 0) |
        (revertRooflineSplit ? 8 : 0) |
        (wantsSplit&&input.query.shadowInlineReady&&!revertEnergy ? 16 : 0)) >>> 0;
    wf[4] = input.sunIrradiance[0];
    wf[5] = input.sunIrradiance[1];
    wf[6] = input.sunIrradiance[2];
    const serial=generation.serial>>>0;
    if(this.serviceGeneration!==serial){
      // WorldSdf may have already encoded its work into the caller's open
      // shared compute pass. Finish JUST that pass before the required
      // CopyDst invalidation. The existing later owner pass opens normally
      // and consumes the reset in the SAME immutable command/submission.
      if(sharedPass){sharedPass.end();sharedPass=undefined;}
      const previous=this.serviceGeneration;this.serviceGeneration=serial;
      this.invalidateSourceIncident(command);
      command.onAborted.addOne(()=>{if(this.serviceGeneration===serial)this.serviceGeneration=previous;});
    }
    this.worldUniformU32[7]=serial;
    wf[8] = input.referenceCamera[0];
    wf[9] = input.referenceCamera[1];
    wf[10] = input.referenceCamera[2];
    this.worldUniformU32[11] = input.sunEpoch >>> 0;
    wf[12] = input.tanSunAngularRadius??0;
    this.device.queue.writeBuffer(this.worldUniform, 0, this.worldUniformBuf);
    let dirtyCount = 0;
    if (this.pendingDirtyBoxes.length > 0) {
      const drainingBoxes=this.pendingDirtyBoxes,drainingSources=this.pendingDirtySources;
      const packed = giPackDirtyBoxes(drainingBoxes,drainingSources);
      dirtyCount = packed.count;
      this.transportDirtyCount=dirtyCount;
      if (dirtyCount > 0) {
        this.device.queue.writeBuffer(
          this.dirtyBoxesBuffer,
          0,
          packed.gpuWords.buffer as ArrayBuffer,
          packed.gpuWords.byteOffset,
          packed.uploadBytes
        );
        if (input.hasActiveSceneMotion !== false) {
          this.dirtyBurstSteps = Math.max(this.dirtyBurstSteps, input.hasActiveSceneMotion === true ? 4 : 2);
        }
      }
      this.pendingDirtyBoxes = [];
      this.pendingDirtySources=[];
      this.pendingDirtyBoxCount = 0;
      // Source snapshots may already have advanced. A command that never reached the queue
      // must not consume the dirty product; requeue the exact support for the next actual step.
      let restored=false;
      const restoreDirty=()=>{
        if(restored||this.stopped)return;
        restored=true;
        this.pendingDirtyBoxes=giCompactDirtyBoxesLinear([...drainingBoxes,...this.pendingDirtyBoxes],GI_DIRTY_COMPACT_BOX_LIMIT).boxes;
        this.pendingDirtySources=[...drainingSources,...this.pendingDirtySources];
        this.pendingDirtyBoxCount=this.pendingDirtyBoxes.length;
      };
      command.observeSubmission({submitted:()=>{},aborted:restoreDirty,failed:restoreDirty});
    } else if (this.dirtyBurstSteps > 0) {
      this.dirtyBurstSteps--;
    }
    if (input.hasActiveSceneMotion === true) {
      // Moving Plane-2 occluders (sliding doors/shutters) and orbiting lights change sun/local shadows on
      // static walls far outside their own AABB; keep a bounded 4-frame windowCap=4 burst active so static
      // SHaRC receivers track moving occluders promptly without pinning wasted frames after motion stops.
      this.dirtyBurstSteps = Math.max(this.dirtyBurstSteps, 4);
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
    if (this.stepBurstSteps > 0) {
      this.stepBurstSteps--;
    }
    const cwbvhActiveForSettle = !revertCwbvh8 && input.query.shadowInlineReady;
    const fullLegacyRate = captureAmortizationOff("revert.gi-cache-rate");
    this.cwbvhSettleActive = cwbvhActiveForSettle && !revertRooflineSplit && !fullLegacyRate;
    const rampEndSteps =
      cwbvhActiveForSettle && !revertRooflineSplit && !fullLegacyRate
        ? 16
        : GI_SURFACE_CACHE_RAMP_END_STEPS;
    const coldWarmupSteps =
      cwbvhActiveForSettle && !revertRooflineSplit && !fullLegacyRate
        ? 10
        : GI_SURFACE_CACHE_RAMP_START_STEPS;
    const sharcSteady =
      queueFix &&
      !captureAmortizationOff("gi.surface-cache-birth") &&
      !fullLegacyRate &&
      respCode === 0 &&
      settledStillSteps >= rampEndSteps &&
      this.dirtyBurstSteps === 0 &&
      !activeStepBurst &&
      this.sunEpochBurstSteps === 0;
    const steadyCap = fullLegacyRate
      ? GI_SURFACE_CACHE_U_CELLS_STEADY
      : revertRooflineSplit
        ? GI_SURFACE_CACHE_U_CELLS_SHARC_STEADY
        : 1024;
    // NVIDIA SHaRC small-batch stochastic maintenance: 1,024 cells steady, 2,048 cells during warmup / dirty motion
    // so multi-bounce radiance populates indoor rooms & soffits cleanly without spending >2 ms/frame steady.
    const smoothMotionBurst =
      !revertRooflineSplit &&
      !activeStepBurst &&
      respCode !== 1 &&
      (dirtyCount > 0 || this.dirtyBurstSteps > 0);
    const dirtyBurstCap = fullLegacyRate ? 6144 : revertRooflineSplit ? GI_SURFACE_CACHE_U_CELLS_RESPONSE : 1024;
    const initialColdWarmup =
      stationaryFull &&
      !sharcSteady &&
      settledStillSteps < coldWarmupSteps &&
      this.dirtyBurstSteps === 0 &&
      dirtyCount === 0;
    const burstCap = fullLegacyRate ? GI_SURFACE_CACHE_U_CELLS_RESPONSE : 2048;
    const coldMoveCap = fullLegacyRate ? GI_SURFACE_CACHE_U_CELLS : 1536;
    const updateBudget =
      respCode === 1 || activeStepBurst || (revertRooflineSplit ? stationaryFull && !sharcSteady : initialColdWarmup)
        ? burstCap
        : dirtyCount > 0 || this.dirtyBurstSteps > 0
          ? dirtyBurstCap
          : sharcSteady
            ? steadyCap
            : respCode === 2 || this.stepsSinceClear < 16 || this.teleportBurstSteps > 0
              ? coldMoveCap
              : steadyCap;
    const multiRay = !captureAmortizationOff("revert.gi-cache-multiray");
    const multiRayStep =
      multiRay &&
      (cameraStill && (!sharcSteady || this.dirtyBurstSteps > 0 || activeStepBurst || respCode !== 0));
    const cwbvhPostWarmupRamp =
      cwbvhActiveForSettle &&
      !revertRooflineSplit &&
      !activeStepBurst &&
      respCode === 0 &&
      settledStillSteps >= coldWarmupSteps &&
      this.dirtyBurstSteps === 0 &&
      dirtyCount === 0;
    const raysPerUpdate = fullLegacyRate && multiRayStep
      ? smoothMotionBurst || cwbvhPostWarmupRamp
        ? 2
        : GI_SURFACE_CACHE_K_STILL
      : multiRay && (activeStepBurst || respCode === 1 || initialColdWarmup)
        ? 2
        : 1;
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
    } else if (this.dirtyBurstSteps > 0 && queueFix) {
      // Keep windowCap = 4 during smoothMotionBurst (raysPerUpdate = 2):
      // alpha = 0.50/sweep tracks moving red doors/shutters within ~4 frames (matching 041615 dynamic-t1)
      // while halving raw 2-ray MC bounce variance compared to windowCap = 2.
      windowCap = 4;
    } else if (windowEnabled && queueFix && settledStillSteps < GI_SURFACE_CACHE_RAMP_END_STEPS) {
      // M3 unbiased 3-phase multi-bounce warmup (sample-value-independent, 0.000 ms steady-state cost):
      // Hold windowCap = 4 (alpha = 1.0 -> 1.0 sweep/bounce) ONLY during initial cold-start empty-cache boot
      // (stepsSinceClear < 72) so high-albedo rooms reach >99.3% equilibrium rapidly; once booted, NEVER wipe
      // converged SHaRC history back to raw 4-ray noise when the camera moves/stops interactively.
      const fastWarmup = !revertEnergy && this.stepsSinceClear < 72 && settledStillSteps < 72;
      windowCap = fastWarmup
        ? GI_SURFACE_CACHE_K_STILL
        : settledStillSteps < GI_SURFACE_CACHE_RAMP_START_STEPS
          ? GI_SURFACE_CACHE_SHORT_WINDOW
          : Math.min(
              steadyWindowCap,
              GI_SURFACE_CACHE_SHORT_WINDOW +
                Math.floor((settledStillSteps - GI_SURFACE_CACHE_RAMP_START_STEPS) / (revertEnergy ? 4 : 8))
            );
    }
    // M1 (2026-12-10 measurement): the adaptive budget (active / 8) cut still steps from 8,192 to ~4,650 cells on
    // lighting-parity floor (37k queried active cells); removed. Still steps use the fixed 8,192 budget.
    const dynamicSceneActive =
      dirtyCount > 0 || this.dirtyBurstSteps > 0 || input.hasDynamicOccluders === true;
    const zeroLocalLights =
      input.hasZeroLocalLights === true && !captureAmortizationOff("revert.gi-sharc-dual-window");
    const physicalService=wantsSplit&&input.query.shadowInlineReady&&
      ((wantsSunVsm&&this.splitPipelinesByKey.has(`${physical}/true`+profileSuffix))||
       this.splitPipelinesByKey.has(`${physical}/false`+profileSuffix));
    // Actual service is a property of the current source/query, not of the
    // camera being still or of the whole scene containing zero dynamic owners.
    // Once the initial bootstrap has run, preserve real outstanding receiver
    // debt in both motion and steady frames. Dirty/stale source cells retain
    // their existing urgent tiers; an incomplete physical tuple cannot pay
    // real debt. Legacy/partial source paths retain their own recovery route.
    const serviceDebtMode=physicalService&&queueFix&&this.stepsSinceClear>=96&&
      !revertEnergy&&!input.query.hasMissingSubtrees&&
      !captureAmortizationOff("revert.gi-cache-service-debt");
    const budgetWord = (updateBudget |
      (serviceDebtMode?GI_SURFACE_CACHE_SERVICE_DEBT_BIT:0) |
      GI_SURFACE_CACHE_SERVICE_PHYSICAL_BIT |
      (captureAmortizationOff("revert.gi-cache-lit-priority") ? 0 : GI_SURFACE_CACHE_LIT_PRIORITY_BIT) |
      (queueFix ? GI_SURFACE_CACHE_QUEUE_FIX_BIT : 0) |
      (queueFix && settledStillSteps >= 64 ? GI_SURFACE_CACHE_CAMERA_STILL_BIT : 0) |
      (queueFix && settledStillSteps >= 160 ? GI_SURFACE_CACHE_VOID_HOLD_BIT : 0) |
      (this.sunEpochBurstSteps > 0 ? GI_SURFACE_CACHE_SUN_EPOCH_BIT : 0) |
      (dynamicSceneActive ? GI_SURFACE_CACHE_DYNAMIC_SCENE_BIT : 0) |
      (zeroLocalLights ? GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS_BIT : 0)) >>> 0;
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
    const cameraMoved = cameraTeleported || dist2Cam > 0.0025 || cameraRotated;
    if (cameraTeleported) {
      this.teleportBurstSteps = Math.max(this.teleportBurstSteps, 12);
    } else if (this.teleportBurstSteps > 0) {
      this.teleportBurstSteps--;
    }
    if (cameraMoved) {
      this.cameraStillSteps = 0;
    } else {
      this.cameraStillSteps++;
    }
    if (cameraMoved || respCode !== 0) {
      this.stationarySteps = 0;
      this.staticIdleFrames = 0;
      if (cameraMoved) {
        this.lastCameraX = camX;
        this.lastCameraY = camY;
        this.lastCameraZ = camZ;
        if (input.referenceForward !== undefined) {
          this.lastForwardX = input.referenceForward[0];
          this.lastForwardY = input.referenceForward[1];
          this.lastForwardZ = input.referenceForward[2];
        }
      }
    } else {
      // Card C USGRF: local dirty boxes (local lights / doors / materials) keep global stationarySteps /
      // cameraStillSteps intact while resetting staticIdleFrames so local invalidations converge immediately.
      if (dirtyCount > 0) {
        this.staticIdleFrames = 0;
      }
      // When Merged-CWBVH-8 split tracing is active, SurfaceCache does not sample World SDF at all,
      // so stationary convergence must not stall waiting for background World SDF streaming backlog.
      if (cwbvhActiveForSettle) this.stationarySteps++;
    }
    let birthBudget: number;
    if (captureAmortizationOff("gi.surface-cache-birth") || fullLegacyRate) {
      birthBudget = GI_SURFACE_CACHE_N_BIRTH;
    } else if (
      this.stepsSinceClear >= 28 &&
      cameraStill &&
      dirtyCount === 0 &&
      respCode === 0 &&
      this.teleportBurstSteps === 0 &&
      !activeStepBurst &&
      !revertRooflineSplit
    ) {
      birthBudget = (this.steps & 3) === 0 ? 256 : 0;
    } else if (this.stepsSinceClear < 28 || (queueFix && stationaryFull && !sharcSteady)) {
      birthBudget = 1024;
    } else if (sharcSteady && dirtyCount === 0 && !revertRooflineSplit && ((this.staticIdleFrames || input.frameIndex) & 3) !== 0) {
      birthBudget = 0;
    } else if (sharcSteady && !revertRooflineSplit) {
      birthBudget = 256;
    } else {
      birthBudget = 512;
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

    // M1/M3: sun visibility from screen sun VSM where it has pages (revert.gi-cache-vsm = ray only).
    const sunVsm =
      input.sunVsm !== undefined &&
      !captureAmortizationOff("revert.gi-cache-vsm") &&
      (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= SUN_VSM_MIN_STORAGE_BUFFERS
        ? input.sunVsm
        : undefined;
    const allowCwbvh8Split =
      !revertCwbvh8 &&
      input.preferCwbvh8 !== false &&
      input.query.shadowInlineReady;
    const splitVsm = allowCwbvh8Split && sunVsm !== undefined ? this.splitPipelinesByKey.get(`${physical}/true`+profileSuffix) : undefined;
    const splitBase = allowCwbvh8Split ? this.splitPipelinesByKey.get(`${physical}/false`+profileSuffix) : undefined;
    if (allowCwbvh8Split) {
      if (sunVsm !== undefined && splitVsm === undefined) {
        this.ensureSplitVariant(physical, true, PipelineCompilationPriority.Normal,withWpo,partial);
      } else if (sunVsm === undefined && splitBase === undefined) {
        this.ensureSplitVariant(physical, false, PipelineCompilationPriority.Normal,withWpo,partial);
      }
    }
    const splitPipes = splitVsm ?? splitBase;
    const splitUsesVsm = splitVsm !== undefined;

    const useCwbvh8Split = allowCwbvh8Split && splitPipes !== undefined;

    const layouts = sharedBufferLayouts(this.device);
    const envGroup = this.environmentGroup(pipelines.apply, input);
    const lightUniform = input.lightGrid?.uniform ?? this.emptyLightUniform;
    const lightRecords = input.lightGrid?.records ?? this.emptyLightRecords;
    const lightGridData = input.lightGrid?.gridData ?? this.emptyLightGridData;
    const makeG3Update = (withVsm: boolean) =>
      this.bindGroups.create(this.device, {
        layout: withVsm ? layouts.group3UpdateVsm : layouts.group3Update,
        entries: [
          { binding: 1, resource: { buffer: this.updateQueue } },
          { binding: 8, resource: { buffer: this.staging } },
          { binding: 9, resource: { buffer: this.frameControl, size: 16 } },
          { binding: 12, resource: { buffer: lightUniform } },
          { binding: 13, resource: { buffer: lightRecords } },
          { binding: 14, resource: { buffer: lightGridData } },
          ...(withVsm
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
    const g3UpdateBase = makeG3Update(false);
    this.lastCanonicalSourceOwner={commandId:command.id,eligible:false,active:false,directCardsActive:false,legacyOrdinaryDispatches:0,reason:"exact unsupported profile"};
    // canSkipStaticStep owns the sole external 1-in-4 settled-frame clock.
    // A scheduled tick executes all maintenance; no second step-index gate.
    this.steps++;
    // Scheduled maintenance is not a completed current-source service.
    // Count a real encoded transport apply, not a cold fallback/birth-only tick.
    const paidStep=()=>{this.stepsSinceClear++;};

    const sceneDemand=input.sceneSurfaceDemand;
    if(sceneDemand){
      const dispatchDemand=(samples:GPUBuffer,args:GPUBuffer,capacity:number,grid?:{buffer:GPUBuffer;size:number},cells?:GPUBuffer):boolean=>{
        const direct=grid!==undefined&&cells!==undefined;
        const program=direct?this.gridDemandPipeline:this.sceneDemandPipeline;
        if(!program)this.ensureSceneDemandPipeline(direct);
        if(!program||capacity<=0||samples.size<capacity*96||args.size<16)return false;
        if(sharedPass){sharedPass.end();sharedPass=undefined;}
        const group=this.bindGroups.create(this.device,{layout:program.layout,entries:[
          {binding:0,resource:{buffer:samples,size:capacity*96}},{binding:1,resource:{buffer:args,size:16}},{binding:2,resource:{buffer:input.materials.geometrySourceHeightDemand(command)??this.emptyLightGridData}},
          ...(direct?[{binding:3,resource:{buffer:grid!.buffer,size:grid!.size}},{binding:4,resource:{buffer:cells!}}]:[]),
        ]});
        const demand=command.beginComputePass({label:"GI/World scene surface demand"},326);
        demand.setPipeline(program.pipeline);demand.setBindGroup(0,this.emptyGroup);demand.setBindGroup(1,this.cacheGroup1);
        demand.setBindGroup(2,this.emptyGroup);demand.setBindGroup(3,group);demand.dispatchWorkgroupsIndirect(args,0);demand.end();return true;
      };
      const prior=this.lastStaticSceneDemand;
      const atlasAnchor=String(this.sourceCardLayoutRevision);
      if(sceneDemand.staticRevision===undefined||prior?.samples!==sceneDemand.samples||prior.revision!==sceneDemand.staticRevision||prior.atlasAnchor!==atlasAnchor){
        if(sceneDemand.grid&&sceneDemand.cellIds&&dispatchDemand(sceneDemand.samples,sceneDemand.args,sceneDemand.capacity,sceneDemand.grid,sceneDemand.cellIds)&&sceneDemand.staticRevision!==undefined){
          const paid={samples:sceneDemand.samples,revision:sceneDemand.staticRevision,atlasAnchor};this.lastStaticSceneDemand=paid;
          const invalidate=()=>{if(this.lastStaticSceneDemand===paid)this.lastStaticSceneDemand=null;};
          command.observeSubmission({submitted:f=>{void f.catch(invalidate);},aborted:invalidate,failed:invalidate});
        }
      }
      if(sceneDemand.dynamicSamples&&sceneDemand.dynamicArgs&&sceneDemand.dynamicCapacity)
        dispatchDemand(sceneDemand.dynamicSamples,sceneDemand.dynamicArgs,sceneDemand.dynamicCapacity);
    }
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
    // Full active-bitset coverage per scheduled tick = one actual four-frame period.
    // Dirty events bypass the outer clock and scan the entire current table immediately.
    pass.dispatchWorkgroups(ACTIVE_BITSET_GROUPS);

    pass.setPipeline(pipelines.compactQueues);
    pass.dispatchWorkgroups(1);
    pass.end();

    const birthCount=Math.min(birthBudget,GI_SURFACE_CACHE_N_BIRTH);
    const birthHeightContext=birthBudget>0&&input.materials.hasSourceHeight&&input.query.sourceHeightContextReady;
    const birthHits=birthHeightContext
      ? (this.sourceHeightBirthHits??=this.allocate("source height birth hits",giSourceHeightHitBytes(GI_SURFACE_CACHE_N_BIRTH),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC))
      : this.birthHits;
    let birthPrepared=false;
    if (birthBudget > 0) {
      birthPrepared=this.encodeDirectBirth(command,input,birthCount,birthHits,birthHeightContext);
      if(birthPrepared){
        const priorBirthHits=this.lastBirthHitBuffer;
        this.lastBirthHitBuffer=birthHits;
        command.observeSubmission({submitted:()=>{},aborted:()=>{this.lastBirthHitBuffer=priorBirthHits;},failed:()=>{this.lastBirthHitBuffer=null;}});
        command.clearBuffer(this.birthMaterials);
        input.materials.encode(command,birthHits,this.birthMaterials,false,
          input.materials.virtual?input.feedback:undefined,birthCount,
          undefined,this.counters,16,324,"GI",undefined,0,0,undefined,0,birthHeightContext,undefined,0,GI_SURFACE_CACHE_N_BIRTH);
      }
    }
    if(birthPrepared){
      const roof=this.encodeWeatherRoof(command,input,birthCount,birthHits);
      const birthApply=command.beginComputePass({label:"GI/World current retained birth apply"},326);
      const weatherRes=input.surfaceWeather??dummySurfaceWeather(this.device);
      const g3BirthApply=this.bindGroups.create(this.device,{layout:pipelines.birthApply.getBindGroupLayout(3),entries:[
        {binding:0,resource:{buffer:this.birthQueue}},
        {binding:5,resource:input.sourceOptics?{buffer:input.sourceOptics}:{buffer:this.emptyLightRecords,size:4}},
        {binding:6,resource:{buffer:birthHits,...(birthHeightContext?{size:birthCount*GI_SCENE_HIT_BYTES}:{})}},
        {binding:7,resource:{buffer:this.birthMaterials}},{binding:11,resource:{buffer:this.dynamicMaskBuffer}},
        {binding:GI_SURFACE_WEATHER_UNIFORM_BINDING,resource:{buffer:weatherRes.uniform}},
        {binding:GI_SURFACE_WEATHER_OCCLUSION_BINDING,resource:{buffer:weatherRes.occlusionPacked}},
        {binding:GI_SURFACE_WEATHER_FAR_RESULT_BINDING,resource:{buffer:roof}},
      ]});
      birthApply.setPipeline(pipelines.birthApply);birthApply.setBindGroup(0,this.emptyGroup);
      birthApply.setBindGroup(1,this.cacheGroup1BirthApply);birthApply.setBindGroup(2,this.emptyGroup);
      birthApply.setBindGroup(3,g3BirthApply);birthApply.dispatchWorkgroupsIndirect(this.counters,80);birthApply.end();
    }
    const finishWithoutTail=()=>{
      this.worldUniformU32[3]=this.worldUniformU32[3]!|256;
      this.device.queue.writeBuffer(this.worldUniform,0,this.worldUniformBuf);
      command.clearBuffer(this.splitCounters,0,4);
      const apply=command.beginComputePass({label:"GI/World unresolved source debt"},326);
      apply.setPipeline(pipelines.apply);apply.setBindGroup(0,this.emptyGroup);apply.setBindGroup(1,this.cacheGroup1);
      apply.setBindGroup(2,envGroup);apply.setBindGroup(3,g3UpdateBase);apply.dispatchWorkgroupsIndirect(this.counters,96);apply.end();
    };
    const actualTraceGroup=this.splitG0Trace;
    const splitCwbvhG1 = useCwbvh8Split
      ? input.query.encodeInlineShadowGroup(command, splitPipes!.cwbvh8Layout)
      : null;

    if (!useCwbvh8Split || splitCwbvhG1 === null) {
      finishWithoutTail();
      return;
    }
    {
      const splitRayCap = Math.min(GI_SC_SPLIT_MAX_RAYS, Math.max(512, updateBudget * (raysPerUpdate + 2)));
      let core8DirectPipe: GPUComputePipeline | null = null;
      let core8DirectG1: GPUBindGroup | null = null;
      const core8Entry = this.splitCore8Trace.get(queryProfile);
      if (core8Entry !== undefined) {
        core8DirectG1 = input.query.encodeInlineCore8ShadowGroup(command, core8Entry[1], { smoothNormals: false });
        if (core8DirectG1 !== null) {
          core8DirectPipe = core8Entry[0];
        }
      } else {
        this.ensureSplitCore8Trace(withWpo, partial);
      }
      if (input.query.hasAlphaTestedGeometry && core8DirectPipe === null) {
        finishWithoutTail();
        return;
      }
      const g3SplitRaygen = this.bindGroups.create(this.device, {
        layout: splitUsesVsm ? layouts.splitGroup3RaygenVsm : layouts.splitGroup3Raygen,
        entries: [
          { binding: 1, resource: { buffer: this.updateQueue } },
          { binding: 12, resource: { buffer: lightUniform } },
          { binding: 13, resource: { buffer: lightRecords } },
          { binding: 14, resource: { buffer: lightGridData } },
          ...(splitUsesVsm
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
      const g3SplitShade = this.bindGroups.create(this.device, {
        layout: layouts.splitGroup3Shade,
        entries: [
          { binding: 1, resource: { buffer: this.updateQueue } },
          { binding: 8, resource: { buffer: this.staging } },
          { binding: 12, resource: { buffer: lightUniform } },
          { binding: 13, resource: { buffer: lightRecords } },
          { binding: 14, resource: { buffer: lightGridData } },
        ],
      });
      const resolvedShade=this.hasDynamicLocalDemand(input.lightGrid)?this.prepareResolvedSplitShade(physical,false):null;
      const dynamicLocalPlan=resolvedShade&&input.lightGrid?this.prepareDynamicLocal(command,{
        domain:"world",query:input.query,primary:this.splitRays,hits:this.splitHits,counts:this.splitCounters,
        lightGrid:input.lightGrid,dispatch:this.splitIndirect,dispatchOffset:0,capacity:splitRayCap}):null;
      const dynamicShadeG0=dynamicLocalPlan&&resolvedShade?this.bindGroups.create(this.device,{
        layout:resolvedShade.getBindGroupLayout(0),entries:[
          {binding:0,resource:{buffer:this.splitRays}},{binding:1,resource:{buffer:this.splitHits}},
          {binding:2,resource:{buffer:this.splitCellDirect}},{binding:3,resource:{buffer:this.frameControl,size:16}},
          {binding:4,resource:{buffer:dynamicLocalPlan.results}}
        ]}):null;
      pass = command.beginComputePass({ label: "GI/World update" }, 326);
      pass.setPipeline(splitPipes!.reset);
      pass.setBindGroup(0, this.splitG0Prep);
      pass.dispatchWorkgroups(1);

      pass.setPipeline(splitPipes!.raygen);
      pass.setBindGroup(0, this.splitG0Raygen);
      pass.setBindGroup(1, this.cacheGroup1);
      pass.setBindGroup(2, envGroup);
      pass.setBindGroup(3, g3SplitRaygen);
      pass.dispatchWorkgroupsIndirect(this.counters, 96);

      pass.setPipeline(splitPipes!.sortPrep);
      pass.setBindGroup(0, this.splitG0Prep);
      pass.dispatchWorkgroups(1);
      pass.end();

      pass = command.beginComputePass({ label: "GI/World trace & apply" }, 326);
      pass.setBindGroup(0, this.splitG0Raygen);pass.setBindGroup(1, this.cacheGroup1);
      pass.setBindGroup(2, envGroup);pass.setBindGroup(3, g3SplitRaygen);
      pass.setPipeline(splitPipes!.sortScatter);pass.dispatchWorkgroupsIndirect(this.splitIndirect,0);

      if (core8DirectPipe !== null && core8DirectG1 !== null) {
        pass.setPipeline(core8DirectPipe);
        pass.setBindGroup(0, actualTraceGroup);
        pass.setBindGroup(1, core8DirectG1);
        pass.dispatchWorkgroupsIndirect(this.splitIndirect, 0);
      } else {
        pass.setPipeline(splitPipes!.cwbvh8Trace);
        pass.setBindGroup(0, actualTraceGroup);
        pass.setBindGroup(1, splitCwbvhG1);
        pass.dispatchWorkgroupsIndirect(this.splitIndirect, 0);
      }

      dynamicLocalPlan?.encode(pass);
      pass.setPipeline(dynamicShadeG0&&resolvedShade?resolvedShade:splitPipes!.shade);
      pass.setBindGroup(0,dynamicShadeG0??this.splitG0Shade);
      pass.setBindGroup(1, this.cacheGroup1);
      pass.setBindGroup(2, envGroup);
      pass.setBindGroup(3, g3SplitShade);
      pass.dispatchWorkgroupsIndirect(this.counters, 96);

      pass.setPipeline(pipelines.apply);
      pass.setBindGroup(0, this.emptyGroup);
      pass.setBindGroup(1, this.cacheGroup1);
      pass.setBindGroup(2, envGroup);
      pass.setBindGroup(3, g3UpdateBase);
      pass.dispatchWorkgroupsIndirect(this.counters, 96);
      pass.end();
      paidStep();
    }
    void generation;
  }

  override async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.bindGroups.clear();
    // Destroy all VRAM resources immediately; in-flight background `createComputePipelineAsync`
    // jobs in `pendingJobs` check `this.stopped` and discard safely without touching buffers.
    await this.dynamicLocal?.retire();
    await this.exactTrace.retire();
    this.destroy();
  }
}
