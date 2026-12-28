import type {GiBroadUncertainBounds} from "./GiBroadUncertainBounds.js";
import type {GiBroadUncertainRiskResources} from "./GiBroadUncertainRisk.js";
import {GI_SCENE_RAY_BYTES,giCompactFactArenaLayout,giCompactFactArenaFooter} from "../../shaders/gi/gi_scene_query.js";
import {giSourcePrimaryReady,encodeGiSourcePrimary} from "./GiSourcePrimary.js";
import type {GiSourceExactDomain} from "./GiSourceExactFallback.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import { giReceiverAtlasLayout,giReceiverScheduleBytes,giReceiverScheduleWgsl } from "../../shaders/gi/gi_receiver_atlas.js";
import {compileGiInlineAlphaReplay,prepareGiInlineAlphaReplay,type GiInlineAlphaReplayPipelines} from "./GiInlineAlphaReplay.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { captureAmortizationOff,captureSceneFieldCandidate } from "../../devtools/CaptureOverrides.js";
import { GI_CURRENT_LIGHTING_FIELD_CAPACITY } from "../../shaders/gi/gi_current_lighting_field.js";
import { GI_SURFACE_CACHE_PROBE_EDGE_APPLY_WGSL } from "../../shaders/gi/gi_surface_cache.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationPriority, PipelineCompilationQueue, lazyPipelineShaderModule } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { FogFrame } from "../environment/FogView.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { GlobalWindBindings } from "../foliage/GlobalWindField.js";
import type { PrevLitHistorySnapshot } from "../PrevLitHistory.js";
import { loadSssrNoiseTables } from "../reflections/SssrNoiseData.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUViewContext } from "../ViewContext.js";
import {
  GI_PIXEL_DENOISE_PARAMS_BYTES,
  GI_SCREEN_PROBE_CWBVH_HIT_BYTES,
  GI_SCREEN_PROBE_GEOMETRY_BYTES,
  GI_SCREEN_PROBE_PARAMS_BYTES,
  GI_SCREEN_PROBE_QUEUE_ITEM_BYTES,
  GI_SCREEN_PROBE_RAY_DIR_BYTES,
  GI_SCREEN_PROBE_RAY_SAMPLE_BYTES,
  GI_SCREEN_PROBE_TILE,
  giEdgeStabilizeWgsl,
  giPixelDenoiseDiv,
  giPixelDenoiseGrid,
  giScreenProbeGrid,
  giScreenProbeOctProbesPerWg,
  giScreenProbeOctSize,
  giScreenProbeOctSkyWords,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbeWorldFeedbackWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbePrepareWgsl,
  giScreenProbeRaysPerProbe,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeCurrentScreenWgsl,GI_SCREEN_PROBE_CURRENT_SCREEN_MERGE_WGSL,
  giScreenProbeScreenTraceWgsl,
  giScreenProbeShSpatialWgsl,
  giScreenProbeSortMissesWgsl,
  giScreenProbeWorldShadeCwbvh8Wgsl,
  giScreenProbeWorldTraceCwbvh8Wgsl,
  giScreenProbeWorldTraceWgsl,
  giScreenProbeBroadWorldWgsl,GI_SCREEN_PROBE_BROAD_FINALIZE_WGSL,giScreenProbeBrickFeedbackWgsl,
} from "../../shaders/gi/gi_screen_probe.js";
import { GI_DYNAMIC_MASK_WORDS } from "./GiDynamicClassifier.js";
import type { GiLightGridResources } from "./GiLightGrid.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import type { GiSurfaceCache, GiWorldTraceMode } from "./GiSurfaceCache.js";
import type { GiWorldSdf } from "./GiWorldSdf.js";
import type { GlobalIlluminationProfile } from "./GlobalIlluminationSettings.js";

export interface GiReceiverCurrentSource {
  readonly sh0: GPUTexture; readonly sh1: GPUTexture; readonly meta: GPUTexture;
  readonly params: GPUBuffer; readonly counter: GPUBuffer;
}
export interface GiReceiverCurrentResources extends GiReceiverCurrentSource {
  readonly camera: GPUBuffer;
  readonly cache: Pick<GiSurfaceCache["lookupResources"],"keys"|"life"|"geometry"|"indirect"|"worldUniform">;
}
export interface GiScreenProbeOutput {
  readonly diffuse: GPUTexture;
  readonly visibility: GPUTexture;
  readonly identity: GPUTexture;
  readonly octFiltered: GPUTexture;
  readonly probeGeometry: GPUBuffer;
  /** 0-frame spatial-only directional EnvDirect SH-L1 (120x68 rgba32uint, E_pre scaled, zero temporal EMA). */
  readonly envDiffuse: GPUTexture;
  readonly envVisibility: GPUTexture;
  readonly receiverCurrent: GiReceiverCurrentSource;
}

export interface GiScreenProbeEncodeInput {
  readonly sourceExact?:(domain:GiSourceExactDomain)=>boolean;
  readonly sourceFog?:FogFrame|null;
  readonly sourceWindDisplacement?:number;
  readonly sourceMediumPhysical?:PhysicalEnvironmentView|null;
  readonly broadUncertainBounds?:GiBroadUncertainBounds;
  readonly broadUncertainRisk?:GiBroadUncertainRiskResources;
  readonly sourcePrimaryEligible?:boolean;
  /** Complete any delayed same-command world source product before shading. */
  readonly pendingWorldSource?:()=>boolean;
  readonly flushWorldSource?:()=>void;
  readonly opticalBroadphase?:{readonly active:boolean;readonly complete:boolean;readonly boxes:readonly {readonly min:readonly[number,number,number];readonly max:readonly[number,number,number]}[]};
  readonly view: GPUViewContext;
  readonly width: number;
  readonly height: number;
  readonly profile: GlobalIlluminationProfile;
  readonly frameIndex: number;
  readonly resetHistory: boolean;
  /** Flush EnvDirect temporal history on frame 0 when sky/sun/clouds/weather change (strict 0-frame reactivity). */
  readonly resetEnvHistory?: boolean;
  readonly lightingResponse: 0 | 1 | 2 | 3 | boolean;
  readonly viewProjectionMatrix: ArrayLike<number>;
  readonly cameraPosition?: readonly [number, number, number];
  readonly cameraForward?: readonly [number, number, number];
  readonly depth: GPUTexture;
  readonly nearest: GPUTexture;
  readonly camera: GPUBuffer;
  readonly geometry?: NativeSurfaceGeometry;
  readonly visibility?: GPUTexture;
  readonly instanceId?: GPUTexture;
  readonly gbufRt2?: GPUTexture;
  readonly gbufFrameIndex?: number;
  readonly previousReceiverIdentity?:{readonly texture:GPUTexture;readonly revisions:GPUBuffer;readonly currBase:number;readonly prevBase:number};
  readonly prevLit?: PrevLitHistorySnapshot | null;
  readonly worldSdf: GiWorldSdf;
  readonly surfaceCache: GiSurfaceCache;
  readonly query?: GiSceneQuery | null;
  readonly lightGrid?: GiLightGridResources | null;
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly preExposureBuffer?: GPUBuffer;
  readonly prevPreExposureBuffer?: GPUBuffer;
  readonly wind?: GlobalWindBindings;
  /** R1.02: when false, stays on the active SDF world-trace path instead of triggering a throwaway CWBVH-8 compile. */
  readonly preferCwbvh8?: boolean;
}

interface ScreenProbeCorePipelines {
  readonly place: GPUComputePipeline;
  readonly prepare: GPUComputePipeline;
  readonly sortMisses: GPUComputePipeline;
  readonly screenResolve: GPUComputePipeline;
  readonly probeShSpatial2: GPUComputePipeline;
  readonly probeEnvShSpatial: GPUComputePipeline;
  readonly probeEnvShSpatial2Temporal: GPUComputePipeline;
  readonly probeShSpatial3: GPUComputePipeline;
  readonly probeShSpatial4: GPUComputePipeline;
  readonly probeShSpatial8: GPUComputePipeline;
  readonly probeWorldFeedback: GPUComputePipeline;
  readonly edgeStabilize: GPUComputePipeline;
  readonly receiverSchedule: GPUComputePipeline;
}

interface ScreenProbeCwbvh8TracePipeline {
  readonly tracePipeline: GPUComputePipeline;
  readonly g0Layout: GPUBindGroupLayout;
  readonly g1Layout: GPUBindGroupLayout;
}

interface ScreenProbeOctPipelines {
  readonly screenTrace: GPUComputePipeline;
  readonly octTemporal: GPUComputePipeline;
  readonly worldGuiding: boolean;
  readonly balancedCurrent:boolean;
}

const corePipelineCache = new WeakMap<GPUDevice, Promise<ScreenProbeCorePipelines>>();
const cwbvh8TracePipelineCache = new WeakMap<GPUDevice, Map<string,Promise<ScreenProbeCwbvh8TracePipeline | null>>>();
const cwbvh8AlphaReplayCache=new WeakMap<GPUDevice,Map<string,Promise<GiInlineAlphaReplayPipelines>>>();
const cwbvh8ShadePipelineCache = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();
const sdfWorldTraceCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
const octPipelineCache = new WeakMap<GPUDevice, Map<4 | 8, Promise<ScreenProbeOctPipelines>>>();
const octSpatialShPipelineCache = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();

function compileCompute(
  device: GPUDevice,
  label: string,
  code: string,
  entryPoint: string,
  priority: PipelineCompilationPriority
): Promise<GPUComputePipeline> {
  const queue = PipelineCompilationQueue.forDevice(device);
  const module = lazyPipelineShaderModule(device,()=>({label,code}));
  return queue.run(
    () =>
      device.createComputePipelineAsync({
        label,
        layout: "auto",
        compute: { module:module(), entryPoint },
      }),
    label,
    priority
  );
}

function compileCwbvh8TracePipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal,
  withWpo=false,partial=false
): Promise<ScreenProbeCwbvh8TracePipeline | null> {
  if ((device.limits?.maxStorageBuffersPerShaderStage ?? 8) < 14) {
    return Promise.resolve(null);
  }
  let variants=cwbvh8TracePipelineCache.get(device);
  if(variants===undefined){variants=new Map();cwbvh8TracePipelineCache.set(device,variants);}
  const key=`${withWpo}/${partial}`;
  let pending=variants.get(key);
  if (pending === undefined) {
    const C = GPUShaderStage.COMPUTE;
    const g0Layout = device.createBindGroupLayout({
      label: "GI/screen probe CWBVH-8 g0",
      entries: [
        { binding: 0, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: C, buffer: { type: "storage" } },
        { binding: 3, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: C, buffer: { type: "uniform" } },
      ],
    });
    const g1Layout = device.createBindGroupLayout({
      label: "GI/screen probe CWBVH-8 g1",
      entries: [
        { binding: 0, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: C, buffer: { type: partial?"storage":"read-only-storage" } },
        { binding: 2, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 7, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 9, visibility: C, buffer: { type: "uniform" } },
        { binding: 10, visibility: C, buffer: { type: "read-only-storage" } },
        ...(withWpo?[
          {binding:11,visibility:C,buffer:{type:"uniform"}},
          {binding:12,visibility:C,buffer:{type:"uniform"}},
          {binding:13,visibility:C,texture:{sampleType:"float"}},
          {binding:14,visibility:C,sampler:{type:"filtering"}}
        ] as GPUBindGroupLayoutEntry[]:[]),
      ],
    });
    const module = lazyPipelineShaderModule(device,()=>({
      label: "GI/screen probe world trace CWBVH-8",
      code: giMissingLeafFeedbackWgsl(giScreenProbeWorldTraceCwbvh8Wgsl(null,false,withWpo),partial),
    }));
    const pipeLayout = device.createPipelineLayout({
      label: "GI/screen probe world trace CWBVH-8 layout",
      bindGroupLayouts: [g0Layout, g1Layout],
    });
    const queue = PipelineCompilationQueue.forDevice(device);
    pending = queue
      .run(
        () =>
          device.createComputePipelineAsync({
            label: "GI/screen probe world trace CWBVH-8",
            layout: pipeLayout,
            compute: { module:module(), entryPoint: "gi_screen_probe_world_trace_cwbvh8" },
          }),
        "GI/screen probe world trace CWBVH-8",
        priority
      )
      .then((tracePipeline) => ({
        tracePipeline,
        g0Layout,
        g1Layout,
      }));
    variants.set(key,pending);
    void pending.catch(() => {
      variants!.delete(key);
    });
  }
  return pending;
}

function compileCwbvh8ShadePipeline(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal,resolvedDynamicLocal=false,brickFeedback=false
): Promise<GPUComputePipeline> {
  let byPhys = cwbvh8ShadePipelineCache.get(device);
  if (byPhys === undefined) {
    byPhys = new Map();
    cwbvh8ShadePipelineCache.set(device, byPhys);
  }
  const key=physical+"/"+resolvedDynamicLocal+"/"+brickFeedback;
  let pending = byPhys.get(key);
  if (pending === undefined) {
    pending = compileCompute(
      device,
      `GI/screen probe world shade CWBVH-8 (${physical ? "physical" : "authored"})`,
      giScreenProbeWorldShadeCwbvh8Wgsl(physical,resolvedDynamicLocal,brickFeedback),
      "gi_screen_probe_world_shade_cwbvh8",
      priority
    );
    byPhys.set(key,pending);
    void pending.catch(() => {
      if (byPhys!.get(key) === pending) byPhys!.delete(key);
    });
  }
  return pending;
}

function compileSdfWorldTracePipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Background
): Promise<GPUComputePipeline> {
  let pending = sdfWorldTraceCache.get(device);
  if (pending === undefined) {
    pending = compileCompute(
      device,
      "GI/screen probe world trace",
      giScreenProbeWorldTraceWgsl(true),
      "gi_screen_probe_world_trace",
      priority
    );
    sdfWorldTraceCache.set(device, pending);
    void pending.catch(() => {
      sdfWorldTraceCache.delete(device);
    });
  }
  return pending;
}

function compileCorePipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<ScreenProbeCorePipelines> {
  let pending = corePipelineCache.get(device);
  if (pending === undefined) {
    pending = Promise.all([
      compileCompute(device, "GI/screen probe place", giScreenProbePlaceWgsl(), "gi_screen_probe_place", priority),
      compileCompute(device, "GI/screen probe prepare", giScreenProbePrepareWgsl(), "gi_screen_probe_prepare", priority),
      compileCompute(device, "GI/screen probe sort misses", giScreenProbeSortMissesWgsl(), "gi_screen_probe_sort_misses", priority),
      compileCompute(device, "GI/screen probe hit resolve", giScreenProbeScreenResolveWgsl(), "gi_screen_probe_screen_resolve", priority),
      compileCompute(device, "GI/screen probe sh spatial s1", giScreenProbeShSpatialWgsl(1, 0, false, true,false,supportsBalancedProbe(device,8)), "gi_screen_probe_sh_spatial", priority),
      compileCompute(device, "GI/screen probe env sh spatial s1", giScreenProbeShSpatialWgsl(1, 0, true, true), "gi_screen_probe_sh_spatial", priority),
      compileCompute(device, "GI/screen probe env sh spatial s2 temporal", giScreenProbeShSpatialWgsl(2, 0, false, true, true), "gi_screen_probe_sh_spatial", priority),
      compileCompute(device, "GI/screen probe sh spatial s2", giScreenProbeShSpatialWgsl(2, 0, false, true), "gi_screen_probe_sh_spatial", priority),
      compileCompute(device, "GI/screen probe sh spatial s4", giScreenProbeShSpatialWgsl(4, 10, false, true), "gi_screen_probe_sh_spatial", priority),
      compileCompute(device, "GI/screen probe sh spatial s8", giScreenProbeShSpatialWgsl(8, 6, false, true), "gi_screen_probe_sh_spatial", priority),
      compileCompute(device, "GI/screen probe world feedback", giScreenProbeWorldFeedbackWgsl(), "gi_screen_probe_world_feedback", priority),
      compileCompute(device, "GI/edge stabilize", giEdgeStabilizeWgsl(true), "gi_edge_stabilize", priority),
      compileCompute(device, "GI/receiver exact demand reservation",giReceiverScheduleWgsl(),"gi_receiver_schedule",priority),
    ]).then(([place, prepare, sortMisses, screenResolve, probeShSpatial2, probeEnvShSpatial, probeEnvShSpatial2Temporal, probeShSpatial3, probeShSpatial4, probeShSpatial8, probeWorldFeedback, edgeStabilize,receiverSchedule]) => ({
      place,
      prepare,
      sortMisses,
      screenResolve,
      probeShSpatial2,
      probeEnvShSpatial,
      probeEnvShSpatial2Temporal,
      probeShSpatial3,
      probeShSpatial4,
      probeShSpatial8,
      probeWorldFeedback,
      edgeStabilize,
      receiverSchedule,
    }));
    corePipelineCache.set(device, pending);
    void pending.catch(() => {
      corePipelineCache.delete(device);
    });
  }
  return pending;
}

function supportsBalancedProbe(device:GPUDevice,octSize:4|8):boolean{
  const n=device.limits?.maxStorageBuffersPerShaderStage??8;return octSize===8&&n>=14;
}
function compileOctPipelines(
  device: GPUDevice,
  octSize: 4 | 8,
  priority = PipelineCompilationPriority.Normal
): Promise<ScreenProbeOctPipelines> {
  let byOct = octPipelineCache.get(device);
  if (byOct === undefined) {
    byOct = new Map();
    octPipelineCache.set(device, byOct);
  }
  let pending = byOct.get(octSize);
  if (pending === undefined) {
    const subgroups = device.features.has("subgroups");
    const worldGuiding = octSize === 8 && (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 10;
    const balancedCurrent=supportsBalancedProbe(device,octSize);
    const suffix = `${octSize}x${octSize}`;
    pending = Promise.all([
      compileCompute(device, `GI/screen probe march ${suffix}`, giScreenProbeScreenTraceWgsl(subgroups, octSize, worldGuiding, balancedCurrent), "gi_screen_probe_screen_trace", priority),
      compileCompute(device, `GI/screen probe oct temporal ${suffix}`, giScreenProbeOctTemporalWgsl(octSize), "gi_screen_probe_oct_temporal", priority),
    ]).then(([screenTrace, octTemporal]) => ({
      screenTrace,
      octTemporal,
      worldGuiding,
      balancedCurrent,
    }));
    byOct.set(octSize, pending);
    void pending.catch(() => {
      byOct!.delete(octSize);
    });
  }
  return pending;
}

function compileOctSpatialShPipeline(
  device: GPUDevice,
  octSize: 4 | 8,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  let byKey = octSpatialShPipelineCache.get(device);
  if (byKey === undefined) {
    byKey = new Map();
    octSpatialShPipelineCache.set(device, byKey);
  }
  const key = `${octSize}:${physical ? "phys" : "auth"}`;
  let pending = byKey.get(key);
  if (pending === undefined) {
    const label = `GI/screen probe oct spatial sh ${octSize}x${octSize} (${physical ? "physical" : "authored"})`;
    // M3 Roofline: worldFeedback=false removes GI_SURFACE_CACHE_* VGPR bloat & 63-lane hash stall from 522k threads;
    // world feedback runs in dedicated 8,160-thread probeWorldFeedback pass right after octSpatialSh.
    pending = compileCompute(
      device,
      label,
      giScreenProbeOctSpatialShWgsl(octSize, false, physical, true, false,supportsBalancedProbe(device,octSize)),
      "gi_screen_probe_oct_spatial_sh",
      priority
    );
    byKey.set(key, pending);
    void pending.catch(() => {
      byKey!.delete(key);
    });
  }
  return pending;
}

interface ScreenProbeViewResources {
  readonly width: number;
  readonly height: number;
  readonly profile: GlobalIlluminationProfile;
  readonly gridW: number;
  readonly gridH: number;
  readonly pxGridW: number;
  readonly pxGridH: number;
  readonly pxDiv: number;
  readonly octSize: 4 | 8;
  readonly spp: number;
  readonly maxRays: number;
  bytes: number;
  readonly handles: ResourceHandle[];
  readonly octHistory: readonly [GPUTexture, GPUTexture];
  readonly octHistoryView: readonly [GPUTextureView, GPUTextureView];
  readonly octSkyHistory: readonly [GPUBuffer, GPUBuffer];
  readonly octFiltered: GPUTexture;
  readonly octFilteredView: GPUTextureView;
  readonly tempMeta: readonly [GPUTexture, GPUTexture];
  readonly tempMetaView: readonly [GPUTextureView, GPUTextureView];
  readonly probeAge: readonly [GPUTexture, GPUTexture];
  readonly probeAgeView: readonly [GPUTextureView, GPUTextureView];
  readonly probeSh0: GPUTexture;
  readonly probeSh0View: GPUTextureView;
  readonly probeSh1: GPUTexture;
  readonly probeSh1View: GPUTextureView;
  readonly probeShTmp0: GPUTexture;
  readonly probeShTmp0View: GPUTextureView;
  readonly probeShTmp1: GPUTexture;
  readonly probeShTmp1View: GPUTextureView;
  readonly probeEnvSh: GPUBuffer;
  readonly balancedMomentReceipt:GPUBuffer|null;
  readonly outEnvSh0: readonly [GPUTexture, GPUTexture];
  readonly outEnvSh0View: readonly [GPUTextureView, GPUTextureView];
  readonly outEnvSh1: readonly [GPUTexture, GPUTexture];
  readonly outEnvSh1View: readonly [GPUTextureView, GPUTextureView];
  readonly probeFiltMeta: GPUTexture;
  readonly probeFiltMetaView: GPUTextureView;
  // Direct ping-pong Anchor A6 output textures (eliminates 5 intermediate pixel-denoise textures).
  readonly outSh0: readonly [GPUTexture, GPUTexture];
  readonly outSh0View: readonly [GPUTextureView, GPUTextureView];
  readonly outSh1: readonly [GPUTexture, GPUTexture];
  readonly outSh1View: readonly [GPUTextureView, GPUTextureView];
  readonly outMeta: readonly [GPUTexture, GPUTexture];
  readonly outMetaView: readonly [GPUTextureView, GPUTextureView];
  readonly receiverCounter: GPUBuffer;
  readonly receiverFineCapacity: number;
  readonly receiverDenseAdmission:{readonly dense:boolean;readonly localBudget:number;readonly denseBytes:number;readonly global:GiReceiverBudgetSnapshot|null};
  readonly probeGeometry: GPUBuffer;
  readonly raySamples: GPUBuffer;
  readonly rayDirs: GPUBuffer;
  readonly rayQueue: GPUBuffer;
  readonly sortedMissQueue: GPUBuffer;
  readonly cwbvhHits: GPUBuffer;
  sourcePrimaryScratch:{rays:GPUBuffer;facts:GPUBuffer;bytes:number;handles:ResourceHandle[]}|null;
  brickProbeScratch:{packets:GPUBuffer;bytes:number;handles:ResourceHandle[]}|null;
  readonly counters: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly paramsUniform: GPUBuffer;
  readonly pixelParamsUniform: GPUBuffer;
  readonly gbufCtrlUniform: GPUBuffer;
  cachedPipes: ScreenProbeCorePipelines | null;
  cachedOctPipes: ScreenProbeOctPipelines | null;
  cachedOctSpatialPipe: GPUComputePipeline | null;
  cachedTransportOwner: GiSurfaceCache | null;
  placeG1: readonly [GPUBindGroup, GPUBindGroup] | null;
  screenTraceG1: GPUBindGroup | null;
  prepareG0: GPUBindGroup | null;
  sortMissesG0: GPUBindGroup | null;
  octTemporalG0: readonly [GPUBindGroup, GPUBindGroup] | null;
  octSpatialShG0: readonly [GPUBindGroup, GPUBindGroup] | null;
  octSpatialShEmptyG1: GPUBindGroup | null;
  probeWorldFeedbackG0: readonly [GPUBindGroup, GPUBindGroup] | null;
  probeShSpatial2G0: GPUBindGroup | null;
  probeShSpatial3G0: GPUBindGroup | null;
  probeShSpatial4G0: GPUBindGroup | null;
  probeShSpatial8G0: GPUBindGroup | null;
  probeEnvShSpatialG0: GPUBindGroup | null;
  probeEnvShSpatial2G0: readonly [GPUBindGroup, GPUBindGroup] | null;
  ping: 0 | 1;
  hasHistory: boolean;
  lastGbufFrameIndex:number;
  hasPrevCamPose: boolean;
  staticFrames: number;
  stableMotionFrames: number;
  prevViewProjection: Float32Array;
  prevCamPos: Float32Array;
  prevCamFwd: Float32Array;
  rollbackPrevVp: Float32Array;
  rollbackPrevCamPos: Float32Array;
  rollbackPrevCamFwd: Float32Array;
}

/**
 * Wave 3 per-View 2-Cache Screen Probe owner (16x16 probes + 4x4/8x8 hemisphere octahedral atlas +
 * 1-Pass 16x16 LDS Edge Stabilizer). Zero Brick SH, zero WRC, zero V5 decode, zero per-frame
 * createBindGroup()/createView() allocations, coalesced into 1 Compute Pass Scope (`GI/ScreenProbes`).
 */
export interface GiReceiverBudgetSnapshot{readonly ceiling:number;readonly currentBytes:number;readonly underPressure:boolean}
/** Existing exact dense history is admitted through actual global accounting,
 * not a GPU model or an arbitrary larger owner cap. Sparse current-only
 * spill remains the fallback when the physical resource envelope cannot fit. */
export function giReceiverDenseAdmission(baseBytes:number,denseBytes:number,localBudget:number,global:GiReceiverBudgetSnapshot|null):boolean{
 if(baseBytes+denseBytes<=localBudget)return true;
 return global!==null&&!global.underPressure&&global.currentBytes+denseBytes<=global.ceiling;
}
export class GiScreenProbes {
  private readonly device: GPUDevice;
  private readonly accounting: ResourceAccounting | undefined;
  private readonly receiverBudget:(()=>GiReceiverBudgetSnapshot|null)|undefined;
  private readonly views = new Map<GPUViewContext, ScreenProbeViewResources>();
  private readonly sharedHandles: ResourceHandle[] = [];
  private readonly bindGroups = new GpuBindGroupCache(96);
  private readonly texViews = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly dummyNoise: GPUBuffer;
  private readonly physDynamicMask: GPUBuffer;
  private readonly paramsData = new ArrayBuffer(GI_SCREEN_PROBE_PARAMS_BYTES);
  private readonly paramsU32 = new Uint32Array(this.paramsData);
  private readonly paramsF32 = new Float32Array(this.paramsData);
  private readonly pixelParamsData = new ArrayBuffer(GI_PIXEL_DENOISE_PARAMS_BYTES);
  private readonly pixelParamsU32 = new Uint32Array(this.pixelParamsData);
  private readonly pixelParamsF32 = new Float32Array(this.pixelParamsData);
  private readonly gbufCtrlData = new Uint32Array(4);
  private dummyEnvTex: GPUTexture | null = null;
  private dummyEnvView: GPUTextureView | null = null;
  private dummyGbufRt2Tex: GPUTexture | null = null;
  private dummyGbufRt2View: GPUTextureView | null = null;
  private dummyInstanceIdTex: GPUTexture | null = null;
  private dummyInstanceIdView: GPUTextureView | null = null;
  private dummyPrevLitHdrTex: GPUTexture | null = null;
  private dummyPrevLitHdrView: GPUTextureView | null = null;
  private dummyPrevLitDepthTex: GPUTexture | null = null;
  private dummyPrevLitDepthView: GPUTextureView | null = null;
  private dummyLightUniform: GPUBuffer | null = null;
  private dummyLightRecords: GPUBuffer | null = null;
  private dummyLightData: GPUBuffer | null = null;
  private noiseBuffer: GPUBuffer | null = null;
  private noiseHandle: ResourceHandle | null = null;
  private pipelines: ScreenProbeCorePipelines | null = null;
  private cwbvh8Pipeline: ScreenProbeCwbvh8TracePipeline | null = null;
  private readonly cwbvh8AlphaReplay=new Map<string,GiInlineAlphaReplayPipelines>();
  private readonly cwbvh8ProfilePipelines=new Map<string,ScreenProbeCwbvh8TracePipeline>();
  private readonly cwbvh8ShadePipelines = new Map<boolean, GPUComputePipeline>();
  private readonly cwbvh8ResolvedDynamicShadePipelines=new Map<boolean,GPUComputePipeline>();
  private readonly cwbvh8BrickShadePipelines=new Map<boolean,GPUComputePipeline>();
  private readonly cwbvh8BrickResolvedShadePipelines=new Map<boolean,GPUComputePipeline>();
  private readonly brickProbeFeedbackPipelines=new Map<string,GPUComputePipeline>();
  private brickProbeApplyPipeline:GPUComputePipeline|null=null;
  // One source-slot winner bank shared by the ordered screen feedback and
  // Native primary-direct operations. It is not a screen-probe product:
  // Native may need it when the world tick or screen shader is unavailable.
  private brickWinner:{buffer:GPUBuffer;handle:ResourceHandle|null}|null=null;
  private readonly brickWinners=new WeakMap<GPUCommandContext,GPUBuffer>();
  private canAdmitScratchBytes(totalBytes: number, maxSingleBindingBytes = totalBytes): boolean {
    const limit = Math.min(
      this.device.limits.maxBufferSize,
      this.device.limits.maxStorageBufferBindingSize
    );
    if (maxSingleBindingBytes > limit) {
      return false;
    }
    const budget = this.receiverBudget?.() ?? null;
    if (budget !== null && (budget.underPressure || budget.currentBytes + totalBytes > budget.ceiling)) {
      return false;
    }
    return true;
  }

  /** This is a scratch lease, not evidence of a prior probe publication.
   * Each producer clears before its own use; the frame program orders probe
   * apply before Native direct. A failed/aborted command publishes no lease. */
  currentSceneFieldWinnerScratch(command:GPUCommandContext):GPUBuffer|null{
    if (command.closed || this.stopped || !captureSceneFieldCandidate()) {
      return null;
    }
    const prior = this.brickWinners.get(command);
    if (prior) {
      return prior;
    }
    if (!this.brickWinner) {
      const bytes = GI_CURRENT_LIGHTING_FIELD_CAPACITY * 4;
      if (!this.canAdmitScratchBytes(bytes)) {
        return null;
      }
      const label = "GI scene source winner scratch";
      const buffer = this.device.createBuffer({
        label,
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      this.brickWinner = {
        buffer,
        handle:
          this.accounting?.created(
            { kind: "buffer", category: "resident", owner: "GI/screen probes", label, bytes },
            buffer
          ) ?? null
      };
    }
    const buffer = this.brickWinner.buffer;
    this.brickWinners.set(command, buffer);
    const release = () => {
      this.brickWinners.delete(command);
    };
    command.observeSubmission({
      submitted: (fence) => {
        void fence.then(release, release);
      },
      aborted: release,
      failed: release
    });
    return buffer;
  }
  private ensureBrickProbeFeedback(physical:boolean,oct:4|8):void{
    const profile=physical+"/"+oct,key="brick-probe-feedback/"+profile;
    if(!this.brickProbeFeedbackPipelines.has(profile)&&!this.pendingVariants.has(key)){
      this.pendingVariants.add(key);
      this.trackJob(compileCompute(this.device,key,giScreenProbeBrickFeedbackWgsl(physical,oct),"main",PipelineCompilationPriority.Normal)
        .then(p=>{if(!this.stopped)this.brickProbeFeedbackPipelines.set(profile,p);}).finally(()=>this.pendingVariants.delete(key)),key);
    }
    const apply="brick-probe-apply";
    if(!this.brickProbeApplyPipeline&&!this.pendingVariants.has(apply)){
      this.pendingVariants.add(apply);
      this.trackJob(compileCompute(this.device,apply,GI_SURFACE_CACHE_PROBE_EDGE_APPLY_WGSL,"main",PipelineCompilationPriority.Normal)
        .then(p=>{if(!this.stopped)this.brickProbeApplyPipeline=p;}).finally(()=>this.pendingVariants.delete(apply)),apply);
    }
  }
  private sdfWorldTracePipeline: GPUComputePipeline | null = null;
  private broadWorldPipelines=new Map<string,{trace:GPUComputePipeline;finalize:GPUComputePipeline}>();
  private ensureBroadWorld(mode:"none"|"air"|"fog",brick=false):void{
    const profile=mode+"/"+brick,key="broad-current-world/"+profile;
    if(this.stopped||this.broadWorldPipelines.has(profile)||this.pendingVariants.has(key))return;
    this.pendingVariants.add(key);
    const promise=Promise.all([
      compileCompute(this.device,key,giScreenProbeBroadWorldWgsl(mode,brick),"main",PipelineCompilationPriority.Normal),
      compileCompute(this.device,key+"/finalize",GI_SCREEN_PROBE_BROAD_FINALIZE_WGSL,"main",PipelineCompilationPriority.Normal),
    ]).then(([trace,finalize])=>{if(!this.stopped)this.broadWorldPipelines.set(profile,{trace,finalize});})
      .finally(()=>this.pendingVariants.delete(key));
    this.trackJob(promise,key);
  }
  private currentScreenPipes=new Map<string,{resolve:GPUComputePipeline;merge:GPUComputePipeline}>();
  private ensureCurrentScreen(mode:"none"|"air"|"fog"):void{
    const key="current-screen/"+mode;
    if(this.stopped||this.currentScreenPipes.has(mode)||this.pendingVariants.has(key))return;
    this.pendingVariants.add(key);
    const p=Promise.all([
      compileCompute(this.device,key,giScreenProbeCurrentScreenWgsl(mode),"main",PipelineCompilationPriority.Normal),
      compileCompute(this.device,key+"/merge",GI_SCREEN_PROBE_CURRENT_SCREEN_MERGE_WGSL,"main",PipelineCompilationPriority.Normal)
    ]).then(([resolve,merge])=>{if(!this.stopped)this.currentScreenPipes.set(mode,{resolve,merge});}).finally(()=>this.pendingVariants.delete(key));
    this.trackJob(p,key);
  }
  private readonly octPipelines = new Map<4 | 8, ScreenProbeOctPipelines>();
  private readonly octSpatialShPipelines = new Map<string, GPUComputePipeline>();
  private readonly pendingVariants = new Set<string>();
  private readonly pendingJobs = new Set<Promise<void>>();
  private stopped = false;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined,receiverBudget?:()=>GiReceiverBudgetSnapshot|null) {
    this.device = device;
    this.accounting = accounting;
    this.receiverBudget=receiverBudget;
    this.dummyNoise = device.createBuffer({
      label: "GI screen probes dummy noise",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.physDynamicMask = device.createBuffer({
      label: "GI screen probes phys dynamic mask",
      size: GI_DYNAMIC_MASK_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.physDynamicMask, 0, new Uint32Array(GI_DYNAMIC_MASK_WORDS));
    if (accounting !== undefined) {
      this.sharedHandles.push(
        accounting.created(
          { kind: "buffer", category: "resident", owner: "GI/screen probes", label: this.dummyNoise.label, bytes: 16 },
          this.dummyNoise
        ),
        accounting.created(
          {
            kind: "buffer",
            category: "resident",
            owner: "GI/screen probes",
            label: this.physDynamicMask.label,
            bytes: GI_DYNAMIC_MASK_WORDS * 4,
          },
          this.physDynamicMask
        )
      );
    }
    void loadSssrNoiseTables()
      .then((data) => {
        if (this.stopped) return;
        const buf = device.createBuffer({
          label: "GI screen probes blue noise",
          size: data.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(buf, 0, data);
        this.noiseBuffer = buf;
        if (this.accounting !== undefined) {
          this.noiseHandle = this.accounting.created(
            { kind: "buffer", category: "resident", owner: "GI/screen probes", label: buf.label, bytes: buf.size },
            buf
          );
        }
      })
      .catch(() => {
        // Fallback PCG hash remains active when blue-noise.bin cannot be fetched (e.g. isolated unit tests).
      });
  }

  static prewarm(
    device: GPUDevice,
    options: Readonly<{ octSize: 4 | 8; physical: boolean; worldMode?: GiWorldTraceMode }>,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    void loadSssrNoiseTables().catch(() => undefined);
    const canCwbvh8 = (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 14;
    const mode = options.worldMode ?? "auto";
    const effectiveMode = mode === "auto" ? (canCwbvh8 ? "cwbvh8" : "sdf") : mode;
    const worldJobs: Promise<unknown>[] =
      effectiveMode === "deferred"
        ? []
        : effectiveMode === "cwbvh8" && canCwbvh8
          ? [
              // LPT order: start the heaviest CWBVH-8 world shade shader first at Normal priority so it never forms a cold-start tail.
              compileCwbvh8ShadePipeline(device, options.physical, PipelineCompilationPriority.Normal),
              compileCwbvh8TracePipeline(device, priority),
            ]
          : [compileSdfWorldTracePipeline(device, priority)];
    return Promise.all([
      ...worldJobs,
      compileCorePipelines(device, priority),
      compileOctPipelines(device, options.octSize, priority),
      compileOctSpatialShPipeline(device, options.octSize, options.physical, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    initial?: Readonly<{ octSize?: 4 | 8; physical?: boolean; worldMode?: GiWorldTraceMode;receiverBudget?:()=>GiReceiverBudgetSnapshot|null }>
  ): Promise<GiScreenProbes> {
    const owner = new GiScreenProbes(device, accounting,initial?.receiverBudget);
    const coreJob = compileCorePipelines(device).then((compiled) => {
      if (owner.stopped) return;
      owner.pipelines = compiled;
    });
    owner.trackJob(coreJob, "core");
    const canCwbvh8 = (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 14;
    const physList: readonly boolean[] = initial?.physical !== undefined ? [initial.physical] : [false, true];
    const mode = initial?.worldMode ?? "auto";
    const effectiveMode = mode === "auto" ? (canCwbvh8 ? "cwbvh8" : "sdf") : mode;
    if (effectiveMode === "cwbvh8" && canCwbvh8) {
      // Compile strictly the active CWBVH-8 world-trace path; SDF fallback compiles lazily only if actually demanded.
      owner.ensureCwbvh8Trace();
      for (const phys of physList) {
        owner.ensureCwbvh8ShadeVariant(phys);
      }
    } else if (effectiveMode === "sdf") {
      owner.ensureSdfWorldTrace();
    }
    const octSizes: readonly (4 | 8)[] = initial?.octSize !== undefined ? [initial.octSize] : [4, 8];
    for (const octSize of octSizes) {
      owner.ensureOctVariant(octSize);
      for (const phys of physList) {
        owner.ensureOctSpatialShVariant(octSize, phys);
      }
    }
    return owner;
  }

  /** Activates compilation of the confirmed world-trace path (`cwbvh8` vs `sdf`) without compiling the unused twin. */
  ensureWorldMode(physical: boolean, useCwbvh8: boolean): void {
    const canCwbvh8 = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 14;
    if (useCwbvh8 && canCwbvh8) {
      this.ensureCwbvh8Trace();
      this.ensureCwbvh8ShadeVariant(physical);
    } else {
      this.ensureSdfWorldTrace();
    }
  }

  private ensureCwbvh8AlphaReplay(g0:GPUBindGroupLayout,withWpo=false,partial=false):void {
    const profile=`${withWpo}/${partial}`;
    const key="cwbvh8-alpha-replay/"+profile;
    if(this.stopped||this.cwbvh8AlphaReplay.has(profile)||this.pendingVariants.has(key))return;
    this.pendingVariants.add(key);
    let cache=cwbvh8AlphaReplayCache.get(this.device);
    if(cache===undefined){cache=new Map();cwbvh8AlphaReplayCache.set(this.device,cache);}
    let task=cache.get(profile);
    if(task===undefined){
      task=compileGiInlineAlphaReplay(this.device,"GI/Screen exact path",g0,
        "gi_screen_probe_world_trace_cwbvh8",(resume,wpo)=>giScreenProbeWorldTraceCwbvh8Wgsl(resume,false,wpo),4,true,undefined,withWpo,partial);
      cache.set(profile,task);
      void task.catch(()=>cache!.delete(profile));
    }
    this.trackJob(task.then(p=>{if(!this.stopped)this.cwbvh8AlphaReplay.set(profile,p);})
      .finally(()=>this.pendingVariants.delete(key)),key);
  }

  private ensureCwbvh8Trace(withWpo=false,partial=false):void {
    const profile=`${withWpo}/${partial}`;
    const key="cwbvh8-trace/"+profile;
    if(this.stopped||this.cwbvh8ProfilePipelines.has(profile)||this.pendingVariants.has(key)||
       (this.device.limits?.maxStorageBuffersPerShaderStage??8)<14)return;
    this.pendingVariants.add(key);
    const job=compileCwbvh8TracePipeline(this.device,PipelineCompilationPriority.Normal,withWpo,partial)
      .then(compiled=>{if(!this.stopped&&compiled!==null){
        this.cwbvh8ProfilePipelines.set(profile,compiled);
        if(!withWpo&&!partial)this.cwbvh8Pipeline=compiled;
      }}).finally(()=>this.pendingVariants.delete(key));
    this.trackJob(job,key);
  }

  private ensureSdfWorldTrace(): void {
    const key = "sdf-world-trace";
    if (this.stopped || this.sdfWorldTracePipeline !== null || this.pendingVariants.has(key)) {
      return;
    }
    this.pendingVariants.add(key);
    const job = compileSdfWorldTracePipeline(this.device, PipelineCompilationPriority.Normal)
      .then((compiled) => {
        if (this.stopped) return;
        this.sdfWorldTracePipeline = compiled;
      })
      .finally(() => {
        this.pendingVariants.delete(key);
      });
    this.trackJob(job, key);
  }

  private viewOf(texture: GPUTexture): GPUTextureView {
    let view = this.texViews.get(texture);
    if (view === undefined) {
      view = texture.createView();
      this.texViews.set(texture, view);
    }
    return view;
  }

  private trackJob(job: Promise<void>, label = "unknown"): void {
    const tracked = job
      .catch((error) => {
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.includes("Device was destroyed")) {
          console.error(`GI/screen probes pipeline compile failed (${label}):`, error);
        }
      })
      .finally(() => {
        this.pendingJobs.delete(tracked);
      });
    this.pendingJobs.add(tracked);
  }

  private ensureOctVariant(octSize: 4 | 8): void {
    const key = `oct:${octSize}`;
    if (this.stopped || this.octPipelines.has(octSize) || this.pendingVariants.has(key)) {
      return;
    }
    this.pendingVariants.add(key);
    const job = compileOctPipelines(this.device, octSize)
      .then((compiled) => {
        if (this.stopped) return;
        this.octPipelines.set(octSize, compiled);
      })
      .finally(() => {
        this.pendingVariants.delete(key);
      });
    this.trackJob(job, key);
  }

  private ensureCwbvh8ShadeVariant(physical: boolean,resolvedDynamicLocal=false,brickFeedback=false): void {
    const key = `cwbvh8-shade:${physical ? "phys" : "auth"}:${resolvedDynamicLocal}:${brickFeedback}`;
    const pipelines=brickFeedback?(resolvedDynamicLocal?this.cwbvh8BrickResolvedShadePipelines:this.cwbvh8BrickShadePipelines):(resolvedDynamicLocal?this.cwbvh8ResolvedDynamicShadePipelines:this.cwbvh8ShadePipelines);
    if (this.stopped || pipelines.has(physical) || this.pendingVariants.has(key)) {
      return;
    }
    this.pendingVariants.add(key);
    const job = compileCwbvh8ShadePipeline(this.device,physical,PipelineCompilationPriority.Normal,resolvedDynamicLocal,brickFeedback)
      .then((compiled) => {
        if (this.stopped) return;
        pipelines.set(physical, compiled);
      })
      .finally(() => {
        this.pendingVariants.delete(key);
      });
    this.trackJob(job, key);
  }

  private ensureOctSpatialShVariant(octSize: 4 | 8, physical: boolean): void {
    const mapKey = `${octSize}:${physical ? "phys" : "auth"}`;
    const key = `osh:${mapKey}`;
    if (this.stopped || this.octSpatialShPipelines.has(mapKey) || this.pendingVariants.has(key)) {
      return;
    }
    this.pendingVariants.add(key);
    const job = compileOctSpatialShPipeline(this.device, octSize, physical)
      .then((compiled) => {
        if (this.stopped) return;
        this.octSpatialShPipelines.set(mapKey, compiled);
      })
      .finally(() => {
        this.pendingVariants.delete(key);
      });
    this.trackJob(job, key);
  }

  private getDummyEnvironment(): GPUTextureView {
    if (this.dummyEnvView === null) {
      const tex = this.device.createTexture({
        label: "GI screen probes dummy environment",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      this.dummyEnvTex = tex;
      this.dummyEnvView = tex.createView();
    }
    return this.dummyEnvView;
  }

  private getDummyPrevLit(): { hdrView: GPUTextureView; depthView: GPUTextureView } {
    if (this.dummyPrevLitHdrView === null) {
      this.dummyPrevLitHdrTex = this.device.createTexture({
        label: "GI/dummy prev lit hdr",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.dummyPrevLitHdrView = this.dummyPrevLitHdrTex.createView();
      this.dummyPrevLitDepthTex = this.device.createTexture({
        label: "GI/dummy prev lit depth",
        size: [1, 1],
        format: "r32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.dummyPrevLitDepthView = this.dummyPrevLitDepthTex.createView();
    }
    return {
      hdrView: this.dummyPrevLitHdrView,
      depthView: this.dummyPrevLitDepthView!,
    };
  }

  get ready(): boolean {
    return (
      !this.stopped &&
      this.pipelines !== null &&
      (this.cwbvh8Pipeline !== null || this.sdfWorldTracePipeline !== null) &&
      this.octPipelines.size > 0 &&
      this.octSpatialShPipelines.size > 0
    );
  }

  isReadyFor(profile: GlobalIlluminationProfile, physical: boolean, useCwbvh8?: boolean): boolean {
    if (this.stopped) return false;
    const octSize = giScreenProbeOctSize(profile);
    const octReady = this.octPipelines.has(octSize);
    const oshKey = `${octSize}:${physical ? "phys" : "auth"}`;
    const oshReady = this.octSpatialShPipelines.has(oshKey);
    if (!octReady) this.ensureOctVariant(octSize);
    if (!oshReady) this.ensureOctSpatialShVariant(octSize, physical);
    const canCwbvh8 = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 14;
    let worldReady: boolean;
    if (useCwbvh8 !== undefined) {
      if (useCwbvh8 && canCwbvh8) {
        if (this.cwbvh8Pipeline === null) this.ensureCwbvh8Trace();
        if (!this.cwbvh8ShadePipelines.has(physical)) this.ensureCwbvh8ShadeVariant(physical);
        worldReady = this.cwbvh8Pipeline !== null && this.cwbvh8ShadePipelines.has(physical);
      } else {
        if (this.sdfWorldTracePipeline === null) this.ensureSdfWorldTrace();
        worldReady = this.sdfWorldTracePipeline !== null;
      }
    } else {
      worldReady = this.cwbvh8Pipeline !== null || this.sdfWorldTracePipeline !== null;
    }
    return this.pipelines !== null && worldReady && octReady && oshReady;
  }

  get viewCount(): number {
    return this.views.size;
  }

  /** Probes actually allocated across live views (real internal grids, not an assumed 1080p view). */
  get probeCount(): number {
    let n = 0;
    for (const view of this.views.values()) n += view.gridW * view.gridH;
    return n;
  }

  /** Uploads G3a physical-slot dynamic bitset (consumed in screenTrace to route dynamic hits to exact CWBVH-8). */
  setPhysicalDynamicMask(mask: Uint32Array): void {
    if (this.stopped) return;
    const words = Math.min(mask.length, GI_DYNAMIC_MASK_WORDS);
    this.device.queue.writeBuffer(this.physDynamicMask, 0, mask.buffer as ArrayBuffer, mask.byteOffset, words * 4);
  }

  get byteLength(): number {
    let total = this.dummyNoise.size + this.physDynamicMask.size + (this.noiseBuffer?.size ?? 0) + (this.brickWinner?.buffer.size ?? 0);
    for (const view of this.views.values()) {
      total += view.bytes;
    }
    return total;
  }

  /** Read-only GPU resource handles for validation oracles (never allocates or submits). */
  oracleViewResources(view?: GPUViewContext): {
    readonly width: number;
    readonly height: number;
    readonly gridW: number;
    readonly gridH: number;
    readonly spp: number;
    readonly maxRays: number;
    readonly probeGeometry: GPUBuffer;
    readonly raySamples: GPUBuffer;
    readonly rayDirs: GPUBuffer;
    readonly missQueue: GPUBuffer;
    readonly hitQueue: GPUBuffer;
    readonly sortedMissQueue: GPUBuffer;
    readonly cwbvhHits: GPUBuffer;
    readonly receiverDenseAdmission:ScreenProbeViewResources["receiverDenseAdmission"];
    readonly receiverFineCapacity:number;readonly receiverAllocatedBytes:number;
    readonly counters: GPUBuffer;
    readonly octHistory: readonly [GPUTexture, GPUTexture];
    readonly probeSh0: GPUTexture;
    readonly probeSh1: GPUTexture;
    readonly probeFiltMeta: GPUTexture;
    readonly outSh0: GPUTexture;
    readonly outSh1: GPUTexture;
    readonly outMeta: GPUTexture;
    readonly outEnvSh0: GPUTexture;
    readonly outEnvSh1: GPUTexture;
  } | null {
    const state = view !== undefined ? this.views.get(view) : this.views.values().next().value;
    if (state === undefined) {
      return null;
    }
    const lastWritten = (): 0 | 1 => (state.hasHistory ? (state.ping === 0 ? 1 : 0) : state.ping);
    return {
      width: state.width,
      height: state.height,
      gridW: state.gridW,
      gridH: state.gridH,
      spp: state.spp,
      maxRays: state.maxRays,
      probeGeometry: state.probeGeometry,
      raySamples: state.raySamples,
      rayDirs: state.rayDirs,
      missQueue: state.rayQueue,
      hitQueue: state.rayQueue,
      sortedMissQueue: state.sortedMissQueue,
      cwbvhHits: state.cwbvhHits,
      receiverDenseAdmission:state.receiverDenseAdmission,receiverFineCapacity:state.receiverFineCapacity,
      receiverAllocatedBytes:state.receiverCounter.size+2*(state.outSh0[0].width*state.outSh0[0].height*16+state.outSh1[0].width*state.outSh1[0].height*16+state.outMeta[0].width*state.outMeta[0].height*8),
      counters: state.counters,
      octHistory: state.octHistory,
      probeSh0: state.probeSh0,
      probeSh1: state.probeSh1,
      probeFiltMeta: state.probeFiltMeta,
      get outSh0() {
        return state.outSh0[lastWritten()];
      },
      get outSh1() {
        return state.outSh1[lastWritten()];
      },
      get outMeta() {
        return state.outMeta[lastWritten()];
      },
      get outEnvSh0() {
        return state.outEnvSh0[lastWritten()];
      },
      get outEnvSh1() {
        return state.outEnvSh1[lastWritten()];
      },
    };
  }

  /** Diagnostic-only explicit A/B transition. The caller has stopped view
   * submission and supplies its last actual fence; no ordinary allocation
   * reacts to fluctuating global headroom. */
  async resetReceiverBudgetForDiagnostic(view:GPUViewContext,fence:Promise<void>):Promise<void>{
    const prior=this.views.get(view);if(prior===undefined)return;
    await fence;
    if(this.views.get(view)===prior){this.views.delete(view);this.destroyViewResources(prior);}
  }
  /** Ensures per-View probe textures match `(width, height, profile)` and returns the
   * output bindings (17/18/19) for `GiRendererFrame` targeting this frame's `state.ping` slot. */
  prepareView(
    view: GPUViewContext,
    width: number,
    height: number,
    profile: GlobalIlluminationProfile,
    retireFence: Promise<void>
  ): GiScreenProbeOutput {
    let state = this.views.get(view);
    if (
      state === undefined ||
      state.width !== width ||
      state.height !== height ||
      state.profile !== profile
    ) {
      if (state !== undefined) {
        const obsolete = state;
        void retireFence.catch(() => undefined).then(() => this.destroyViewResources(obsolete));
      }
      state = this.allocateViewResources(width, height, profile);
      this.views.set(view, state);
    }
    const writeSlot = state.ping;
    return {
      diffuse: state.outSh0[writeSlot],
      visibility: state.outSh1[writeSlot],
      identity: state.outMeta[writeSlot],
      octFiltered: state.octFiltered,
      probeGeometry: state.probeGeometry,
      envDiffuse: state.outEnvSh0[writeSlot],
      envVisibility: state.outEnvSh1[writeSlot],
      receiverCurrent:{sh0:state.probeSh0,sh1:state.probeSh1,meta:state.probeFiltMeta,params:state.pixelParamsUniform,counter:state.receiverCounter},
    };
  }

  private allocateViewResources(
    width: number,
    height: number,
    profile: GlobalIlluminationProfile
  ): ScreenProbeViewResources {
    const device = this.device;
    const accounting = this.accounting;
    const grid = giScreenProbeGrid(width, height);
    const pxDiv = giPixelDenoiseDiv(profile, width, height);
    const pxGrid = giPixelDenoiseGrid(width, height, profile);
    const octSize = giScreenProbeOctSize(profile);
    const spp = giScreenProbeRaysPerProbe(profile);
    const maxRays = grid.count * spp;
    const octW = grid.width * octSize;
    const octH = grid.height * octSize;
    const handles: ResourceHandle[] = [];
    let bytes = 0;

    const makeTexSized = (label: string, tw: number, th: number, format: GPUTextureFormat, bpp: number): GPUTexture => {
      const tex = device.createTexture({
        label,
        size: [tw, th],
        format,
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      const size = tw * th * bpp;
      bytes += size;
      if (accounting !== undefined) {
        handles.push(
          accounting.created({ kind: "texture", category: "resident", owner: "GI/screen probes", label, bytes: size }, tex)
        );
      }
      return tex;
    };
    const makeTex = (label: string, format: GPUTextureFormat, bpp: number): GPUTexture =>
      makeTexSized(label, grid.width, grid.height, format, bpp);
    const makeOctTex = (label: string): GPUTexture =>
      makeTexSized(label, octW, octH, "rgba16float", 8);

    const makeBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const aligned = Math.max(16, Math.ceil(size / 16) * 16);
      const buf = device.createBuffer({ label, size: aligned, usage });
      bytes += aligned;
      if (accounting !== undefined) {
        handles.push(
          accounting.created({ kind: "buffer", category: "resident", owner: "GI/screen probes", label, bytes: aligned }, buf)
        );
      }
      return buf;
    };

    const octHistory: readonly [GPUTexture, GPUTexture] = [
      makeOctTex("GI/screen probe oct atlas A"),
      makeOctTex("GI/screen probe oct atlas B"),
    ];
    const octSkyBytes = giScreenProbeOctSkyWords(grid.count, octSize) * 4;
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const octSkyHistory: readonly [GPUBuffer, GPUBuffer] = [
      makeBuf("GI/screen probe oct sky A", octSkyBytes, rw),
      makeBuf("GI/screen probe oct sky B", octSkyBytes, rw),
    ];
    const octFiltered = makeOctTex("GI/screen probe oct filtered");
    const tempMeta: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe temp meta A", "rgba16float", 8),
      makeTex("GI/screen probe temp meta B", "rgba16float", 8),
    ];
    const probeAge: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe age A", "r32uint", 4),
      makeTex("GI/screen probe age B", "r32uint", 4),
    ];
    const probeSh0 = makeTex("GI/screen probe SH0", "rgba32uint", 16);
    const probeSh1 = makeTex("GI/screen probe SH1", "rgba32uint", 16);
    const probeShTmp0 = makeTex("GI/screen probe SH0 tmp", "rgba32uint", 16);
    const probeShTmp1 = makeTex("GI/screen probe SH1 tmp", "rgba32uint", 16);
    const balancedMomentReceipt=supportsBalancedProbe(device,octSize)?makeBuf("GI/balanced moment receipt",Math.max(1,grid.count)*80,rw):null;
    const probeEnvSh = makeBuf("GI/screen probe env SH", Math.max(1, grid.count) * 32, rw);
    const outEnvSh0: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe out env SH0 A", "rgba32uint", 16),
      makeTex("GI/screen probe out env SH0 B", "rgba32uint", 16),
    ];
    const outEnvSh1: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe out env SH1 A", "rgba32uint", 16),
      makeTex("GI/screen probe out env SH1 B", "rgba32uint", 16),
    ];
    const probeFiltMeta = makeTex("GI/screen probe filt meta", "rgba16float", 8);
    const probeGeometry = makeBuf("GI/screen probe geometry", grid.count * GI_SCREEN_PROBE_GEOMETRY_BYTES, rw);
    const raySamples = makeBuf("GI/screen probe ray samples", maxRays * GI_SCREEN_PROBE_RAY_SAMPLE_BYTES, rw);
    const rayDirs = makeBuf("GI/screen probe ray dirs", maxRays * GI_SCREEN_PROBE_RAY_DIR_BYTES, rw);
    const rayQueue = makeBuf("GI/screen probe ray queue", maxRays * GI_SCREEN_PROBE_QUEUE_ITEM_BYTES, rw);
    const sortedMissQueue = makeBuf("GI/screen probe sorted miss queue", maxRays * GI_SCREEN_PROBE_QUEUE_ITEM_BYTES, rw);
    const cwbvhHits = makeBuf("GI/screen probe CWBVH-8 hits", maxRays * GI_SCREEN_PROBE_CWBVH_HIT_BYTES, rw);
    // [0..3]: missCount/hitCount/reserved; [4..67]: 64-bin dir counts; [68..131]: 64-bin dir cursors
    const counters = makeBuf("GI/screen probe counters", 132 * 4, rw);
    const indirectArgs = makeBuf(
      "GI/screen probe indirect args",
      32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    const paramsUniform = makeBuf(
      "GI/screen probe params",
      GI_SCREEN_PROBE_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const pixelParamsUniform = makeBuf(
      "GI/edge stabilize params",
      GI_PIXEL_DENOISE_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const gbufCtrlUniform = makeBuf(
      "GI/view gbuf ctrl",
      16,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );

    // A known fixed parent history and actual admitted fine records share the
    // original performance memory ceiling. Reserve exact 40B packets and a
    // compact directory. Admission beyond this capacity takes current-only spill.
    let hi=pxGrid.count,lo=0;
    const budget=profile==="performance"?36*1024*1024:Number.MAX_SAFE_INTEGER;
    const denseBytes=pxGrid.count*80;
    const globalBudget=captureAmortizationOff("revert.gi-receiver-budget")?null:this.receiverBudget?.()??null;
    const dense=giReceiverDenseAdmission(bytes+16,denseBytes,budget,globalBudget);
    const receiverCounter=makeBuf("GI/receiver sparse demand",dense?16:giReceiverScheduleBytes(pxGrid.width,pxGrid.height),rw);
    if(!dense)while(lo<hi){const m=Math.ceil((lo+hi)/2);if(bytes+giReceiverAtlasLayout(width,height,m).bytes<=budget)lo=m;else hi=m-1;}
    const atlas=giReceiverAtlasLayout(width,height,lo);
    const receiverDenseAdmission=Object.freeze({dense,localBudget:budget,denseBytes,global:globalBudget});
    const makeReceiver=(label:string,format:GPUTextureFormat,bpp:number,dir=false)=>makeTexSized(label,dense?pxGrid.width:atlas.atlasWidth,dense?pxGrid.height:(dir?atlas.sh0Height:atlas.recordHeight),format,bpp);
    const outSh0: readonly [GPUTexture,GPUTexture]=[makeReceiver("GI/receiver SH0 A","rgba32uint",16,true),makeReceiver("GI/receiver SH0 B","rgba32uint",16,true)];
    const outSh1: readonly [GPUTexture,GPUTexture]=[makeReceiver("GI/receiver SH1 A","rgba32uint",16),makeReceiver("GI/receiver SH1 B","rgba32uint",16)];
    const outMeta: readonly [GPUTexture,GPUTexture]=[makeReceiver("GI/receiver guide A","rgba16float",8),makeReceiver("GI/receiver guide B","rgba16float",8)];
    device.queue.writeBuffer(receiverCounter,12,Uint32Array.of(dense?pxGrid.count:atlas.fineCapacity));

    return {
      width,
      height,
      profile,
      gridW: grid.width,
      gridH: grid.height,
      pxGridW: pxGrid.width,
      pxGridH: pxGrid.height,
      pxDiv,
      octSize,
      spp,
      maxRays,
      bytes,
      handles,
      octHistory,
      octHistoryView: [octHistory[0].createView(), octHistory[1].createView()],
      octSkyHistory,
      octFiltered,
      octFilteredView: octFiltered.createView(),
      tempMeta,
      tempMetaView: [tempMeta[0].createView(), tempMeta[1].createView()],
      probeAge,
      probeAgeView: [probeAge[0].createView(), probeAge[1].createView()],
      probeSh0,
      probeSh0View: probeSh0.createView(),
      probeSh1,
      probeSh1View: probeSh1.createView(),
      probeShTmp0,
      probeShTmp0View: probeShTmp0.createView(),
      probeShTmp1,
      probeShTmp1View: probeShTmp1.createView(),
      probeEnvSh,
      balancedMomentReceipt,
      outEnvSh0,
      outEnvSh0View: [outEnvSh0[0].createView(), outEnvSh0[1].createView()],
      outEnvSh1,
      outEnvSh1View: [outEnvSh1[0].createView(), outEnvSh1[1].createView()],
      probeFiltMeta,
      probeFiltMetaView: probeFiltMeta.createView(),
      outSh0,
      outSh0View: [outSh0[0].createView(), outSh0[1].createView()],
      outSh1,
      outSh1View: [outSh1[0].createView(), outSh1[1].createView()],
      outMeta,
      outMetaView: [outMeta[0].createView(), outMeta[1].createView()],
      receiverCounter, receiverFineCapacity: dense?pxGrid.count:atlas.fineCapacity,receiverDenseAdmission,
      probeGeometry,
      raySamples,
      rayDirs,
      rayQueue,
      sortedMissQueue,
      cwbvhHits,sourcePrimaryScratch:null,brickProbeScratch:null,
      counters,
      indirectArgs,
      paramsUniform,
      pixelParamsUniform,
      gbufCtrlUniform,
      cachedPipes: null,
      cachedOctPipes: null,
      cachedOctSpatialPipe: null,
      cachedTransportOwner:null,
      placeG1: null,
      screenTraceG1: null,
      prepareG0: null,
      sortMissesG0: null,
      octTemporalG0: null,
      octSpatialShG0: null,
      octSpatialShEmptyG1: null,
      probeWorldFeedbackG0: null,
      probeShSpatial2G0: null,
      probeShSpatial3G0: null,
      probeShSpatial4G0: null,
      probeShSpatial8G0: null,
      probeEnvShSpatialG0: null,
      probeEnvShSpatial2G0: null,
      ping: 0,
      hasHistory: false,
      lastGbufFrameIndex:-1,
      hasPrevCamPose: false,
      staticFrames: 0,
      stableMotionFrames: 0,
      prevViewProjection: new Float32Array(16),
      prevCamPos: new Float32Array(3),
      prevCamFwd: new Float32Array(3),
      rollbackPrevVp: new Float32Array(16),
      rollbackPrevCamPos: new Float32Array(3),
      rollbackPrevCamFwd: new Float32Array(3),
    };
  }

  private ensureViewBindGroups(
    state: ScreenProbeViewResources,
    pipes: ScreenProbeCorePipelines,
    octPipes: ScreenProbeOctPipelines,
    octSpatialPipe: GPUComputePipeline,
    transportOwner:GiSurfaceCache
  ): void {
    if (
      state.cachedPipes === pipes &&
      state.cachedOctPipes === octPipes &&
      state.cachedOctSpatialPipe === octSpatialPipe && state.cachedTransportOwner === transportOwner
    ) {
      return;
    }
    const device = this.device;
    const makePlaceG1 = (cur: 0 | 1): GPUBindGroup =>
      device.createBindGroup({
        label: `GI/screen place g1 (${cur})`,
        layout: pipes.place.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: state.tempMetaView[cur] },
          { binding: 3, resource: { buffer: state.counters } },
        ],
      });
    state.placeG1 = [makePlaceG1(0), makePlaceG1(1)];

    state.screenTraceG1 = device.createBindGroup({
      label: "GI/screen march g1",
      layout: octPipes.screenTrace.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: state.raySamples } },
        { binding: 1, resource: { buffer: state.rayDirs } },
        { binding: 2, resource: { buffer: state.rayQueue } },
        { binding: 3, resource: { buffer: state.counters } },
      ],
    });
    state.prepareG0 = device.createBindGroup({
      label: "GI/screen prepare g0",
      layout: pipes.prepare.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.counters } },
        { binding: 1, resource: { buffer: state.indirectArgs } },
      ],
    });
    state.sortMissesG0 = device.createBindGroup({
      label: "GI/screen sort misses g0",
      layout: pipes.sortMisses.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.rayQueue } },
        { binding: 1, resource: { buffer: state.counters } },
        { binding: 2, resource: { buffer: state.sortedMissQueue } },
      ],
    });
    const makeOctTemporal = (cur: 0 | 1): GPUBindGroup => {
      const prev: 0 | 1 = cur === 0 ? 1 : 0;
      return device.createBindGroup({
        label: `GI/screen oct temporal g0 (${cur})`,
        layout: octPipes.octTemporal.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: { buffer: state.raySamples } },
          { binding: 3, resource: { buffer: state.rayDirs } },
          { binding: 4, resource: state.octHistoryView[prev] },
          { binding: 5, resource: state.tempMetaView[prev] },
          { binding: 6, resource: state.probeAgeView[prev] },
          { binding: 7, resource: state.octHistoryView[cur] },
          { binding: 8, resource: state.probeAgeView[cur] },
          { binding: 9, resource: { buffer: state.octSkyHistory[prev] } },
          { binding: 10, resource: { buffer: state.octSkyHistory[cur] } },
          { binding: 11, resource: { buffer: transportOwner.lookupResources.dirtyBoxes } },
          { binding: 12, resource: { buffer: transportOwner.lookupResources.worldUniform } },
        ],
      });
    };
    state.octTemporalG0 = [makeOctTemporal(0), makeOctTemporal(1)];
    const makeOctSpatialSh = (cur: 0 | 1): GPUBindGroup =>
      device.createBindGroup({
        label: `GI/screen oct spatial sh g0 (${cur})`,
        layout: octSpatialPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: state.octHistoryView[cur] },
          { binding: 3, resource: state.tempMetaView[cur] },
          { binding: 4, resource: state.probeAgeView[cur] },
          { binding: 5, resource: state.probeSh0View },
          { binding: 6, resource: state.probeSh1View },
          { binding: 7, resource: state.probeFiltMetaView },
          { binding: 8, resource: state.octFilteredView },
          { binding: 9, resource: { buffer: state.octSkyHistory[cur] } },
          { binding: 10, resource: { buffer: state.probeEnvSh } },
          ...(octPipes.balancedCurrent?[
            {binding:11,resource:{buffer:state.raySamples}},
            {binding:12,resource:{buffer:state.rayDirs}},
          ]:[]),
        ],
      });
    state.octSpatialShG0 = [makeOctSpatialSh(0), makeOctSpatialSh(1)];
    state.octSpatialShEmptyG1 = octPipes.balancedCurrent?null:device.createBindGroup({
      label: "GI/oct spatial sh empty g1",
      layout: octSpatialPipe.getBindGroupLayout(1),
      entries: [],
    });
    const makeWorldFeedback = (cur: 0 | 1): GPUBindGroup =>
      device.createBindGroup({
        label: `GI/probe world feedback g0 (${cur})`,
        layout: pipes.probeWorldFeedback.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: state.probeSh0View },
          { binding: 3, resource: state.probeSh1View },
          { binding: 4, resource: { buffer: state.probeEnvSh } },
          { binding: 5, resource: state.probeAgeView[cur] },
        ],
      });
    state.probeWorldFeedbackG0 = [makeWorldFeedback(0), makeWorldFeedback(1)];
    state.probeShSpatial2G0 = device.createBindGroup({
      label: "GI/screen probe sh spatial s2 g0",
      layout: pipes.probeShSpatial2.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.paramsUniform } },
        { binding: 1, resource: { buffer: state.probeGeometry } },
        { binding: 2, resource: state.probeSh0View },
        { binding: 3, resource: state.probeSh1View },
        { binding: 4, resource: state.probeFiltMetaView },
        { binding: 5, resource: state.probeShTmp0View },
        { binding: 6, resource: state.probeShTmp1View },
        { binding: 7, resource: { buffer: state.probeEnvSh } },
        ...(supportsBalancedProbe(device,8)?[{binding:8,resource:{buffer:state.balancedMomentReceipt??state.probeEnvSh}}]:[]),
      ],
    });
    // 2-pass (s1 -> s2 + 0-frame-reactive temporal reprojection) coplanar filter on EnvDirect SH-L1:
    // executes right after probeShSpatial8 when probeShTmp0/1 are dead, eliminating 60-83% of fast-whip
    // 100-200 px skylight blotches while flushing immediately (0 frames lag) on any sky/sun/cloud/weather event.
    state.probeEnvShSpatialG0 = device.createBindGroup({
      label: "GI/screen probe env sh spatial s1 g0",
      layout: pipes.probeEnvShSpatial.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.paramsUniform } },
        { binding: 1, resource: { buffer: state.probeGeometry } },
        { binding: 2, resource: { buffer: state.probeEnvSh } },
        { binding: 4, resource: state.probeFiltMetaView },
        { binding: 5, resource: state.probeShTmp0View },
        { binding: 6, resource: state.probeShTmp1View },
      ],
    });
    const makeEnvSpatial2Temporal = (cur: 0 | 1): GPUBindGroup => {
      const prev: 0 | 1 = cur === 0 ? 1 : 0;
      return device.createBindGroup({
        label: `GI/screen probe env sh spatial s2 temporal g0 (${cur})`,
        layout: pipes.probeEnvShSpatial2Temporal.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: state.probeShTmp0View },
          { binding: 3, resource: state.probeShTmp1View },
          { binding: 4, resource: state.probeFiltMetaView },
          { binding: 5, resource: state.outEnvSh0View[cur] },
          { binding: 6, resource: state.outEnvSh1View[cur] },
          { binding: 7, resource: { buffer: state.probeEnvSh } },
          { binding: 8, resource: state.outEnvSh0View[prev] },
          { binding: 9, resource: state.outEnvSh1View[prev] },
          { binding: 10, resource: state.tempMetaView[prev] },
        ],
      });
    };
    state.probeEnvShSpatial2G0 = [makeEnvSpatial2Temporal(0), makeEnvSpatial2Temporal(1)];
    state.probeShSpatial3G0 = device.createBindGroup({
      label: "GI/screen probe sh spatial s3 g0",
      layout: pipes.probeShSpatial3.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.paramsUniform } },
        { binding: 1, resource: { buffer: state.probeGeometry } },
        { binding: 2, resource: state.probeShTmp0View },
        { binding: 3, resource: state.probeShTmp1View },
        { binding: 4, resource: state.probeFiltMetaView },
        { binding: 5, resource: state.probeSh0View },
        { binding: 6, resource: state.probeSh1View },
        { binding: 7, resource: { buffer: state.probeEnvSh } },
      ],
    });
    state.probeShSpatial4G0 = device.createBindGroup({
      label: "GI/screen probe sh spatial s4 g0",
      layout: pipes.probeShSpatial4.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.paramsUniform } },
        { binding: 1, resource: { buffer: state.probeGeometry } },
        { binding: 2, resource: state.probeSh0View },
        { binding: 3, resource: state.probeSh1View },
        { binding: 4, resource: state.probeFiltMetaView },
        { binding: 5, resource: state.probeShTmp0View },
        { binding: 6, resource: state.probeShTmp1View },
        { binding: 7, resource: { buffer: state.probeEnvSh } },
      ],
    });
    state.probeShSpatial8G0 = device.createBindGroup({
      label: "GI/screen probe sh spatial s8 g0",
      layout: pipes.probeShSpatial8.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.paramsUniform } },
        { binding: 1, resource: { buffer: state.probeGeometry } },
        { binding: 2, resource: state.probeShTmp0View },
        { binding: 3, resource: state.probeShTmp1View },
        { binding: 4, resource: state.probeFiltMetaView },
        { binding: 5, resource: state.probeSh0View },
        { binding: 6, resource: state.probeSh1View },
        { binding: 7, resource: { buffer: state.probeEnvSh } },
      ],
    });
    state.cachedPipes = pipes;
    state.cachedOctPipes = octPipes;
    state.cachedOctSpatialPipe = octSpatialPipe;
    state.cachedTransportOwner = transportOwner;
  }

  private destroySourcePrimaryScratch(scratch:NonNullable<ScreenProbeViewResources["sourcePrimaryScratch"]>):void{
    scratch.rays.destroy();scratch.facts.destroy();for(const handle of scratch.handles)this.accounting?.destroyed(handle);
  }
  private retireSourcePrimaryScratch(command:GPUCommandContext,state:ScreenProbeViewResources):void{
    const scratch=state.sourcePrimaryScratch;if(!scratch)return;
    state.sourcePrimaryScratch=null;state.bytes-=scratch.bytes;
    for(const h of scratch.handles)this.accounting?.setRetired(h,true);
    const free=(fence:Promise<void>)=>{void fence.catch(()=>undefined).then(()=>this.destroySourcePrimaryScratch(scratch));};
    command.observeSubmission({submitted:free,aborted:()=>free(this.device.queue.onSubmittedWorkDone()),failed:()=>free(this.device.queue.onSubmittedWorkDone())});
  }
  private ensureSourcePrimaryScratch(
    state: ScreenProbeViewResources
  ): ScreenProbeViewResources["sourcePrimaryScratch"] {
    if (state.sourcePrimaryScratch) {
      return state.sourcePrimaryScratch;
    }
    const layout = giCompactFactArenaLayout(
      state.maxRays,
      this.device.limits.minStorageBufferOffsetAlignment
    );
    const rayBytes = state.maxRays * GI_SCENE_RAY_BYTES;
    const bytes = rayBytes + layout.bytes;
    if (!this.canAdmitScratchBytes(bytes, Math.max(rayBytes, layout.bytes))) {
      return null;
    }
    const handles: ResourceHandle[] = [];
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const make = (label: string, size: number) => {
      const buf = this.device.createBuffer({ label, size, usage });
      if (this.accounting) {
        handles.push(
          this.accounting.created(
            { kind: "buffer", category: "resident", owner: "GI/screen probes", label, bytes: size },
            buf
          )
        );
      }
      return buf;
    };
    const rays = make("GI/screen canonical original rays", rayBytes);
    const facts = make("GI/screen canonical original facts", layout.bytes);
    this.device.queue.writeBuffer(
      facts,
      layout.footerOffset,
      new Uint32Array(giCompactFactArenaFooter(layout))
    );
    const scratch = { rays, facts, bytes, handles };
    state.sourcePrimaryScratch = scratch;
    state.bytes += bytes;
    return scratch;
  }

  private destroyBrickProbeScratch(s:NonNullable<ScreenProbeViewResources["brickProbeScratch"]>):void{
    s.packets.destroy();for(const h of s.handles)this.accounting?.destroyed(h);
  }
  private retireBrickProbeScratch(command:GPUCommandContext,state:ScreenProbeViewResources):void{
    const s=state.brickProbeScratch;if(!s)return;state.brickProbeScratch=null;state.bytes-=s.bytes;
    for(const h of s.handles)this.accounting?.setRetired(h,true);
    const free=(fence:Promise<void>)=>{void fence.catch(()=>undefined).then(()=>this.destroyBrickProbeScratch(s));};
    command.observeSubmission({submitted:free,aborted:()=>free(this.device.queue.onSubmittedWorkDone()),failed:()=>free(this.device.queue.onSubmittedWorkDone())});
  }
  private ensureBrickProbeScratch(
    state: ScreenProbeViewResources
  ): ScreenProbeViewResources["brickProbeScratch"] {
    if (state.brickProbeScratch) {
      return state.brickProbeScratch;
    }
    const packetBytes = state.gridW * state.gridH * 80;
    const bytes = packetBytes;
    if (!this.canAdmitScratchBytes(bytes, packetBytes)) {
      return null;
    }
    const handles: ResourceHandle[] = [];
    const make = (name: string, size: number) => {
      const b = this.device.createBuffer({
        label: name,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      if (this.accounting) {
        handles.push(
          this.accounting.created(
            { kind: "buffer", category: "resident", owner: "GI/screen probes", label: name, bytes: size },
            b
          )
        );
      }
      return b;
    };
    const packets = make("GI current independent probe edge packets", packetBytes);
    const s = { packets, bytes, handles };
    state.brickProbeScratch = s;
    state.bytes += bytes;
    return s;
  }

  private destroyViewResources(state: ScreenProbeViewResources): void {
    state.octHistory[0].destroy();
    state.octHistory[1].destroy();
    state.octSkyHistory[0].destroy();
    state.octSkyHistory[1].destroy();
    state.octFiltered.destroy();
    state.tempMeta[0].destroy();
    state.tempMeta[1].destroy();
    state.probeAge[0].destroy();
    state.probeAge[1].destroy();
    state.probeSh0.destroy();
    state.probeSh1.destroy();
    state.probeShTmp0.destroy();
    state.probeShTmp1.destroy();
    state.probeEnvSh.destroy();
    state.balancedMomentReceipt?.destroy();
    state.outEnvSh0[0].destroy();
    state.outEnvSh0[1].destroy();
    state.outEnvSh1[0].destroy();
    state.outEnvSh1[1].destroy();
    state.probeFiltMeta.destroy();
    state.outSh0[0].destroy();
    state.outSh0[1].destroy();
    state.outSh1[0].destroy();
    state.outSh1[1].destroy();
    state.outMeta[0].destroy();
    state.outMeta[1].destroy();
    state.receiverCounter.destroy();
    state.probeGeometry.destroy();
    state.raySamples.destroy();
    state.rayDirs.destroy();
    state.rayQueue.destroy();
    state.sortedMissQueue.destroy();
    state.cwbvhHits.destroy();
    if(state.sourcePrimaryScratch)this.destroySourcePrimaryScratch(state.sourcePrimaryScratch);
    if(state.brickProbeScratch)this.destroyBrickProbeScratch(state.brickProbeScratch);
    state.counters.destroy();
    state.indirectArgs.destroy();
    state.paramsUniform.destroy();
    state.pixelParamsUniform.destroy();
    state.gbufCtrlUniform.destroy();
    for (const handle of state.handles) {
      this.accounting?.destroyed(handle);
    }
    state.handles.length = 0;
  }

  /** Encodes the coalesced 1-scope Wave 3 Screen Probes + Edge Stabilizer pipeline (`GI/ScreenProbes`). */
  /** Returns whether this View actually encoded its current final probe products. */
  encode(command: GPUCommandContext, input: GiScreenProbeEncodeInput): boolean {
    const pipes = this.pipelines;
    const state = this.views.get(input.view);
    if (this.stopped || pipes === null || state === undefined) {
      return false;
    }
    const physical = input.physical !== null;
    const octPipes = this.octPipelines.get(state.octSize);
    const oshKey = `${state.octSize}:${physical ? "phys" : "auth"}`;
    const octSpatialPipe = this.octSpatialShPipelines.get(oshKey);
    if (octPipes === undefined) this.ensureOctVariant(state.octSize);
    if (octSpatialPipe === undefined) this.ensureOctSpatialShVariant(state.octSize, physical);
    if (octPipes === undefined || octSpatialPipe === undefined) {
      return false;
    }

    this.ensureViewBindGroups(state, pipes, octPipes, octSpatialPipe,input.surfaceCache);

    const rollbackPing = state.ping;
    const rollbackHasHistory = state.hasHistory;
    const rollbackGbufFrameIndex=state.lastGbufFrameIndex;
    const rollbackHasPrevCamPose = state.hasPrevCamPose;
    state.rollbackPrevVp.set(state.prevViewProjection);
    state.rollbackPrevCamPos.set(state.prevCamPos);
    state.rollbackPrevCamFwd.set(state.prevCamFwd);

    const cur = state.ping;
    const prev: 0 | 1 = cur === 0 ? 1 : 0;
    const resetHistory = input.resetHistory || !state.hasHistory;
    const maxMip = Math.max(0, input.nearest.mipLevelCount);
    // M1 probe lag fix (2026-12-11, revert.gi-probe-lag): under 50 % checkerboard,probe age counts traced steps
    // (1 every 2 real frames), so maxHistory = 48 was 96 real frames and gave tau_oct = 67–102 real frames (closed-loop
    // ~111 frames through prev-lit, dominating floor settling after the surface cache had already converged by f180).
    // 16 traced steps = 32 real frames (512 rays/probe before 3x3 + multi-scale SH spatial + edge-stabilize temporal).
    const fastProbeSettle = !captureAmortizationOff("revert.gi-probe-lag");
    // Keep 8x8 oct maxHistory = 40 (steadyAlpha = 1/6 = 0.167, tau ~ 96 frames) so multi-bounce closed cavities
    // and high-albedo rooms converge to >99.5% equilibrium with zero cold-start freeze (maxHistory=160 froze
    // 34% cold-start lag across 360 frames, costing -1.8..-2.2% in T3 White Furnace and shaded indirect walls).
    const maxHistory = fastProbeSettle ? (state.spp >= 16 ? 20 : 40) : (state.spp >= 16 ? 48 : 96);
    const prevLit = input.prevLit ?? null;
    const hasPrevLit = prevLit !== null && prevLit.valid && !resetHistory;

    const u32 = this.paramsU32;
    const f32 = this.paramsF32;
    u32[0] = input.width;
    u32[1] = input.height;
    u32[2] = state.gridW;
    u32[3] = state.gridH;
    u32[4] = GI_SCREEN_PROBE_TILE;
    u32[5] = state.spp;
    u32[6] = input.frameIndex >>> 0;
    u32[7] = maxMip;
    u32[8] = resetHistory ? 1 : 0;
    u32[9] = typeof input.lightingResponse === "number" ? input.lightingResponse : (input.lightingResponse ? 1 : 0);
    u32[10] = this.noiseBuffer !== null ? 1 : 0;
    u32[11] = maxHistory;

    let cameraStatic = state.hasHistory && !resetHistory;
    let gentleMotion = false;
    if (state.hasHistory && !resetHistory) {
      if (input.cameraPosition !== undefined && state.hasPrevCamPose) {
        const dx = input.cameraPosition[0] - state.prevCamPos[0]!;
        const dy = input.cameraPosition[1] - state.prevCamPos[1]!;
        const dz = input.cameraPosition[2] - state.prevCamPos[2]!;
        const posMoved = Math.abs(dx) > 1e-4 || Math.abs(dy) > 1e-4 || Math.abs(dz) > 1e-4;
        const fwdMoved =
          input.cameraForward !== undefined &&
          (Math.abs(input.cameraForward[0] - state.prevCamFwd[0]!) > 1e-4 ||
            Math.abs(input.cameraForward[1] - state.prevCamFwd[1]!) > 1e-4 ||
            Math.abs(input.cameraForward[2] - state.prevCamFwd[2]!) > 1e-4);
        if (posMoved || fwdMoved) {
          cameraStatic = false;
          const posDistSq = dx * dx + dy * dy + dz * dz;
          const fwdDot =
            input.cameraForward !== undefined
              ? input.cameraForward[0] * state.prevCamFwd[0]! +
                input.cameraForward[1] * state.prevCamFwd[1]! +
                input.cameraForward[2] * state.prevCamFwd[2]!
              : 1.0;
          // Smooth walking/panning (< 0.35 m/frame and < ~3.1 deg/frame) retains 50% temporal
          // checkerboard; fast whips and teleports drop immediately to 100% full-rate tracing.
          gentleMotion = posDistSq < 0.35 * 0.35 && fwdDot > 0.9985;
        }
      } else {
        for (let i = 0; i < 16; i++) {
          if (Math.abs((input.viewProjectionMatrix[i] ?? 0) - state.prevViewProjection[i]!) > 1e-5) {
            cameraStatic = false;
            break;
          }
        }
      }
    }
    state.staticFrames = cameraStatic ? Math.min(state.staticFrames + 1, 16) : 0;
    state.stableMotionFrames = cameraStatic || gentleMotion ? Math.min(state.stableMotionFrames + 1, 16) : 0;
    const responseCode = u32[9]!;
    const priorReceiver=input.previousReceiverIdentity;
    const exactPriorView=priorReceiver!==undefined&&input.gbufFrameIndex!==undefined&&state.lastGbufFrameIndex>=0&&
      input.gbufFrameIndex===state.lastGbufFrameIndex+1&&cameraStatic&&!resetHistory&&
      priorReceiver.texture.width===input.width&&priorReceiver.texture.height===input.height;

    const checkerboard =
      state.staticFrames >= 8 &&
      !resetHistory &&
      responseCode === 0 && input.surfaceCache.currentTransportDirtyCount===0 &&
      state.gridW >= 2 &&
      !captureAmortizationOff("gi.screen-probe-checkerboard");
    u32[12] = state.gridW;
    u32[13] = state.gridH;
    u32[14] = hasPrevLit ? 1 : 0;
    const wantsCwbvh8=input.preferCwbvh8!==false&&!captureAmortizationOff("revert.m3-gi-cwbvh8");
    const allowCwbvh8 = wantsCwbvh8 && input.query != null && input.query.shadowInlineReady &&
      (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 14;
    const withWpo=input.query?.hasWindGeometry===true;
    const partial=input.query?.hasMissingSubtrees===true;
    const queryProfile=`${withWpo}/${partial}`;
    const cwbvhPipe=this.cwbvh8ProfilePipelines.get(queryProfile)??null;
    if(withWpo&&(!input.query!.wpoAuxiliaryReady||input.query!.windBindings(command)===undefined))return false;
    const cwbvhShadePipe = this.cwbvh8ShadePipelines.get(physical) ?? null;
    if (allowCwbvh8) {
      if (cwbvhPipe === null) this.ensureCwbvh8Trace(withWpo,partial);
      if (cwbvhShadePipe === null) this.ensureCwbvh8ShadeVariant(physical);
    }
    const cwbvh8Active =
      allowCwbvh8 &&
      cwbvhPipe !== null &&
      cwbvhShadePipe !== null;
    if ((wantsCwbvh8||withWpo||partial)&&!cwbvh8Active)return false;
    if (!wantsCwbvh8 && this.sdfWorldTracePipeline === null) {
      this.ensureSdfWorldTrace();
    }
    // The current low-frequency field and independent screen injection are
    // a single candidate-only owner, not a second default renderer.
    const sceneCandidate=captureSceneFieldCandidate();
    const currentField=sceneCandidate?input.surfaceCache.currentLowFrequencyField(command):null;
    if(sceneCandidate&&cwbvh8Active){
      this.ensureBrickProbeFeedback(physical,state.octSize);
      this.ensureCwbvh8ShadeVariant(physical,false,true);
    }
    const brickGather=this.brickProbeFeedbackPipelines.get(physical+"/"+state.octSize)??null;
    const brickShade=this.cwbvh8BrickShadePipelines.get(physical)??null;
    const brickApply=this.brickProbeApplyPipeline;
    const brickPotential=sceneCandidate&&input.surfaceCache.currentBrickProducerReady(command)&&cwbvh8Active&&currentField!==null&&input.query!==null&&input.query!==undefined&&input.instanceId!==undefined&&brickGather!==null&&brickShade!==null&&brickApply!==null;
    const brickWins=brickPotential?this.currentSceneFieldWinnerScratch(command):null;
    const brickScratch=brickWins?this.ensureBrickProbeScratch(state):null;
    const brickFeedback=brickPotential&&brickScratch!==null&&brickWins!==null;
    if(!sceneCandidate&&state.brickProbeScratch)this.retireBrickProbeScratch(command,state);
    if(brickFeedback)command.clearBuffer(brickWins!);
    const mediumPhysical=input.sourceFog?.enabled===true?(input.sourceMediumPhysical??null):input.physical;
    const broadMode:"none"|"air"|"fog"|null=input.sourceFog?.enabled===true?(mediumPhysical?"fog":null):(input.physical?"air":"none");
    const broadRequested=captureAmortizationOff("candidate.transport-screen-broad-sdf")&&(input.query?.hasWindGeometry!==true||(input.sourceWindDisplacement!==undefined&&Number.isFinite(input.sourceWindDisplacement)&&input.sourceWindDisplacement>=0&&input.sourceWindDisplacement<=16))&&currentField!==null&&cwbvh8Active&&input.worldSdf.qualifiedTraceReady(command,currentField.lease)&&input.broadUncertainRisk?.commandId===command.id&&input.broadUncertainRisk.lease===currentField.lease&&broadMode!==null;
    if(broadRequested)this.ensureBroadWorld(broadMode!,brickFeedback);
    const broad=broadRequested?this.broadWorldPipelines.get(broadMode!+"/"+brickFeedback)??null:null;
    const wind=input.query?.hasWindGeometry===true?input.sourceWindDisplacement:0;
    const windReady=wind!==undefined&&Number.isFinite(wind)&&wind>=0&&wind<=16;
    if(broad&&broadMode&&windReady&&input.instanceId&&input.gbufRt2&&input.query)this.ensureCurrentScreen(broadMode);
    const currentScreen=broad&&broadMode&&windReady&&input.instanceId&&input.gbufRt2&&input.query?this.currentScreenPipes.get(broadMode)??null:null;
    // bit 4: GI screen hits keep only the view-independent part of prev-lit (M1 2026-12-11; revert.gi-screen-diffuse).
    // bit 8: the two biased probe spike clamps (static temporal cap, brightest-tap rejection); revert.gi-probe-clamps.
    // bit 16: bounded 25–38 real-frame octahedral temporal time constant; revert.gi-probe-lag.
    // bit 128: coplanar 2x2 ready-neighbour lookup on unready hit cell; revert.gi-hit-neighbor.
    // bit 256: Card E H31 legacy noise-dependent clamps (8/24 soft-knee, 24.0 ray lum cap, Pass 4 outlier clip); revert.gi-h31-bias.
    // bit 512: disable directional Sun -> Glossy/Metallic -> Diffuse GI bounce (revert.gi-probe-sun-spec).
    // bit 1024: revert M3 multi-bounce GI energy conservation (analytical SH completion, vi>=0.97, s4 steadyFloor=0).
    // bit 2048: M3 Merged-CWBVH-8 active for screen-probe world miss trace (cm-scale bias + exact triangle hits).
    // bit 4096: revert M3 real dynamic surface shading (restores legacy amb.diffuse * 0.35 fake fill).
    // bit 8192: revert M3 GI Roofline split/slimming.
    // bit 16384: flush EnvDirect temporal history on frame 0 (sky/sun/cloud/weather change -> 0-frame lag).
    const balancedCurrent=!brickFeedback&&octPipes.balancedCurrent&&state.spp===8&&cwbvh8Active&&!withWpo&&!partial&&input.opticalBroadphase?.active!==true&&exactPriorView&&responseCode===0&&
      input.surfaceCache.currentTransportDirtyCount===0&&!input.resetEnvHistory&&
      !captureAmortizationOff("revert.gi-balanced-current-moments");
    u32[15] = (cameraStatic ? 1 : 0) | (checkerboard ? 2 : 0) |
      (captureAmortizationOff("revert.gi-screen-diffuse") ? 0 : 4) |
      (captureAmortizationOff("revert.gi-probe-clamps") ? 8 : 0) |
      (fastProbeSettle ? 16 : 0) |
      (captureAmortizationOff("revert.gi-hit-neighbor") ? 128 : 0) |
      (captureAmortizationOff("revert.gi-h31-bias") ? 256 : 0) |
      (captureAmortizationOff("revert.gi-probe-sun-spec") ? 512 : 0) |
      (captureAmortizationOff("revert.m3-gi-energy-conservation") ? 1024 : 0) |
      (cwbvh8Active ? 2048 : 0) |
      (captureAmortizationOff("revert.m3-gi-dynamic-shading") ? 4096 : 0) |
      (captureAmortizationOff("revert.m3-gi-roofline-split") ? 8192 : 0) |
      (input.resetEnvHistory ? 16384 : 0) |
      (captureAmortizationOff("revert.gi-complete-probe-spatial-support") ? 2097152 : 0) | (balancedCurrent?4194304:0)|(brickFeedback?8388608:0)|(brickFeedback&&input.sourceFog?.enabled!==true?16777216:0)|(currentScreen?33554432:0)|(sceneCandidate&&input.sourceFog?.enabled===true&&!currentScreen?67108864:0);
    const prevGpuVp = input.view.gpu_previous_camera_state?.viewProjectionMatrix ?? state.prevViewProjection;
    for (let i = 0; i < 16; i++) {
      f32[16 + i] = (state.hasHistory ? prevGpuVp[i] : state.prevViewProjection[i]) ?? 0;
    }
    const prevLitVp = hasPrevLit ? prevLit.viewProjection : prevGpuVp;
    f32.set(prevLitVp, 32);
    f32[48] = 1.0;
    f32[49] = 1.0;
    f32[50] = input.surfaceCache.currentTransportDirtyCount;
    // Private unused exposureScale.w bit carrier, actual existing temporal
    // revision table bases are 0/cap and cap/0; no buffer layout growth.
    f32[51]=balancedCurrent?Math.max(priorReceiver!.currBase,priorReceiver!.prevBase)*(priorReceiver!.currBase>0?-1:1):0;
    // Same already-frozen actual scene source boxes. Up to eight exact
    // boxes; merge any tail into an enclosing box, never truncate. No
    // ordinary-scene loop, allocation, or additional binding.
    const optical=input.opticalBroadphase;
    if(optical?.active){
      u32[15]|=32768;
      const valid=optical.complete&&optical.boxes.every(b=>b.min.every((v,k)=>Number.isFinite(v)&&Number.isFinite(b.max[k])&&v<=b.max[k]!&&Math.abs(v)<=3.402823466e38&&Math.abs(b.max[k]!)<=3.402823466e38));
      if(!valid){u32[15]|=65536;}
      else{
        const boxes=optical.boxes,count=Math.min(8,boxes.length);u32[15]|=count<<17;
        for(let k=0;k<count;k++){
          const first=boxes[k]!;const lo=[...first.min],hi=[...first.max];
          if(k===7)for(let j=8;j<boxes.length;j++)for(let axis=0;axis<3;axis++){lo[axis]=Math.min(lo[axis]!,boxes[j]!.min[axis]!);hi[axis]=Math.max(hi[axis]!,boxes[j]!.max[axis]!);}
          for(let axis=0;axis<3;axis++){
            const a=52+k*8+axis,b=a+4;f32[a]=lo[axis]!;f32[b]=hi[axis]!;
            if(f32[a]!>lo[axis]!){u32[a]=f32[a]===0?0x80000001:(f32[a]!>0?u32[a]!-1:u32[a]!+1)>>>0;}
            if(f32[b]!<hi[axis]!){u32[b]=f32[b]===0?1:(f32[b]!>0?u32[b]!+1:u32[b]!-1)>>>0;}
          }
        }
      }
    }
    f32[115]=windReady?wind!:0; // unused opticalBounds[15].w, actual current source displacement
    this.device.queue.writeBuffer(state.paramsUniform, 0, this.paramsData);

    // Upload edge-stabilize uniform parameters up front so all dispatches coalesce into 1 compute pass.
    const pu32 = this.pixelParamsU32;
    const pf32 = this.pixelParamsF32;
    const hasDepthPyramid = input.nearest.format === "rg32float" && input.nearest.width >= 2 && input.nearest.height >= 2;
    pu32[0] = input.width;
    pu32[1] = input.height;
    pu32[2] = state.gridW;
    pu32[3] = state.gridH;
    pu32[4] = state.pxGridW;
    pu32[5] = state.pxGridH;
    pu32[6] = state.pxDiv;
    pu32[7] = GI_SCREEN_PROBE_TILE;
    pu32[8] = resetHistory ? 1 : 0;
    pu32[9] = typeof input.lightingResponse === "number" ? input.lightingResponse : (input.lightingResponse ? 1 : 0);
    pu32[10] = fastProbeSettle ? 12 : 16;
    pu32[11] = input.frameIndex >>> 0;
    pu32[12] = state.pxGridW;
    pu32[13] = state.pxGridH;
    pu32[14] = hasDepthPyramid ? 1 : 0;
    const exactCurrentReceiver=exactPriorView&&!captureAmortizationOff("revert.gi-complete-current-receiver");
    pu32[15] =
      (captureAmortizationOff("revert.gi-relief-dc") ? 1 : 0) |
      (captureAmortizationOff("revert.m3-gi-energy-conservation") ? 2 : 0) |
      (cameraStatic ? 4 : 0) |
      (captureAmortizationOff("revert.m3-gi-roofline-split") ? 8 : 0) |
      (captureAmortizationOff("revert.r5-receiver-coarse") ? 16 : 0) |
      (captureAmortizationOff("revert.r5-receiver-direct") ? 32 : 0) | (exactCurrentReceiver ? 64 : 0);
    for (let i = 0; i < 16; i++) {
      pf32[16 + i] = (state.hasHistory ? prevGpuVp[i] : state.prevViewProjection[i]) ?? 0;
    }
    pf32[32] = 1.0;
    pf32[33] = 1.0;
    pf32[34] = input.surfaceCache.currentTransportDirtyCount;
    pf32[35] = 0.0;
    this.device.queue.writeBuffer(state.pixelParamsUniform, 0, this.pixelParamsData);

    // GPU-driven camera pre-exposure copy (0 CPU readback): feeds identical live E_pre to GI probes & EdgeStabilize.
    if (input.preExposureBuffer !== undefined) {
      const prevExpBuf = resetHistory
        ? input.preExposureBuffer
        : (input.prevPreExposureBuffer ?? input.preExposureBuffer);
      command.gpu_encoder.copyBufferToBuffer(input.preExposureBuffer, 0, state.paramsUniform, 192, 4);
      command.gpu_encoder.copyBufferToBuffer(prevExpBuf, 0, state.paramsUniform, 196, 4);
      command.gpu_encoder.copyBufferToBuffer(input.preExposureBuffer, 0, state.pixelParamsUniform, 128, 4);
      command.gpu_encoder.copyBufferToBuffer(prevExpBuf, 0, state.pixelParamsUniform, 132, 4);
    }

    if (this.dummyGbufRt2View === null) {
      this.dummyGbufRt2Tex = this.device.createTexture({
        label: "GI/dummy gbuf rt2",
        size: [1, 1],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.dummyGbufRt2View = this.dummyGbufRt2Tex.createView();
      if (this.accounting !== undefined) {
        this.sharedHandles.push(
          this.accounting.created(
            { kind: "texture", category: "resident", owner: "GI/screen probes", label: this.dummyGbufRt2Tex.label, bytes: 8 },
            this.dummyGbufRt2Tex
          )
        );
      }
    }
    if (this.dummyInstanceIdView === null) {
      this.dummyInstanceIdTex = this.device.createTexture({
        label: "GI/dummy instance id",
        size: [1, 1],
        format: "r32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.device.queue.writeTexture(
        { texture: this.dummyInstanceIdTex },
        new Uint32Array([0xffffffff]),
        { bytesPerRow: 4 },
        [1, 1]
      );
      this.dummyInstanceIdView = this.dummyInstanceIdTex.createView();
      if (this.accounting !== undefined) {
        this.sharedHandles.push(
          this.accounting.created(
            { kind: "texture", category: "resident", owner: "GI/screen probes", label: this.dummyInstanceIdTex.label, bytes: 4 },
            this.dummyInstanceIdTex
          )
        );
      }
    }

    const depthView = this.viewOf(input.depth);
    const nearestView = this.viewOf(input.nearest);
    const gbufRt2View = input.gbufRt2 !== undefined ? this.viewOf(input.gbufRt2) : this.dummyGbufRt2View;
    const instanceIdTex = input.instanceId ?? input.visibility;
    const instanceIdView = instanceIdTex !== undefined ? this.viewOf(instanceIdTex) : this.dummyInstanceIdView;
    this.gbufCtrlData[0] = (input.gbufFrameIndex ?? 0) >>> 0;
    this.gbufCtrlData[1] = input.gbufRt2 !== undefined ? 1 : 0;
    this.gbufCtrlData[2] = exactCurrentReceiver?priorReceiver!.currBase:0;
    this.gbufCtrlData[3] = exactCurrentReceiver?priorReceiver!.prevBase:0;
    this.device.queue.writeBuffer(state.gbufCtrlUniform, 0, this.gbufCtrlData);

    const traceRes = input.worldSdf.tracingResources;
    const cacheRes = input.surfaceCache.lookupResources;
    const dummyPrevLit = prevLit === null ? this.getDummyPrevLit() : null;
    const prevLitHdrView = prevLit !== null ? prevLit.hdrView : dummyPrevLit!.hdrView;
    const prevLitDepthView = prevLit !== null ? prevLit.depthView : dummyPrevLit!.depthView;
    const noiseBuf = this.noiseBuffer ?? this.dummyNoise;

    const placeG0 = this.bindGroups.create(this.device, {
      label: "GI/screen place g0",
      layout: pipes.place.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input.camera } },
        { binding: 1, resource: gbufRt2View },
        { binding: 2, resource: depthView },
        { binding: 3, resource: instanceIdView },
        { binding: 4, resource: { buffer: state.gbufCtrlUniform } },
        { binding: 5, resource: { buffer: this.physDynamicMask } },
      ],
    });
    const screenTraceG0 = this.bindGroups.create(this.device, {
      label: "GI/screen march g0",
      layout: octPipes.screenTrace.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input.camera } },
        { binding: 1, resource: { buffer: state.paramsUniform } },
        { binding: 2, resource: depthView },
        { binding: 3, resource: nearestView },
        { binding: 4, resource: { buffer: state.probeGeometry } },
        { binding: 5, resource: { buffer: noiseBuf } },
        { binding: 6, resource: state.octHistoryView[prev] },
        { binding: 7, resource: state.tempMetaView[prev] },
        { binding: 8, resource: instanceIdView },
        { binding: 9, resource: { buffer: this.physDynamicMask } },
        ...(octPipes.balancedCurrent?[
          {binding:10,resource:balancedCurrent?this.viewOf(priorReceiver!.texture):instanceIdView},
          {binding:11,resource:state.probeAgeView[prev]},
          {binding:12,resource:{buffer:balancedCurrent?priorReceiver!.revisions:this.physDynamicMask}},
          {binding:13,resource:{buffer:state.balancedMomentReceipt!}},
        ]:[]),
      ],
    });
    const screenTraceG2 = octPipes.worldGuiding
      ? this.bindGroups.create(this.device, {
          label: "GI/screen march sc g2",
          layout: octPipes.screenTrace.getBindGroupLayout(2),
          entries: [
            { binding: 0, resource: { buffer: cacheRes.keys } },
            { binding: 1, resource: { buffer: cacheRes.life } },
            { binding: 2, resource: { buffer: cacheRes.geometry } },
            { binding: 3, resource: { buffer: cacheRes.worldUniform } },
          ],
        })
      : null;
    // Screen hits occupy the opposite end of rayQueue; the compact fallback
    // consumes only the original miss prefix, so neither queue can overlap.
    const worldMissQueue=broad?state.rayQueue:state.sortedMissQueue;
    const broadG0=broad?this.bindGroups.create(this.device,{layout:broad.trace.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:traceRes.fineTable}},{binding:1,resource:{buffer:traceRes.coarseTable}},
      {binding:2,resource:traceRes.fineAtlasView},{binding:3,resource:traceRes.coarseAtlasView},
      {binding:4,resource:{buffer:traceRes.window}},{binding:7,resource:traceRes.linearSampler},{binding:8,resource:{buffer:traceRes.sdfBlob}}
    ]}):null;
    const broadG1=broad?this.bindGroups.create(this.device,{layout:broad.trace.getBindGroupLayout(1),entries:[{binding:0,resource:{buffer:currentField!.geometry}},{binding:1,resource:{buffer:input.broadUncertainRisk!.buffer,size:input.broadUncertainRisk!.size}}]}):null;
    const broadG2=broad?this.bindGroups.create(this.device,{layout:broad.trace.getBindGroupLayout(2),entries:[
      {binding:0,resource:{buffer:state.sortedMissQueue}},{binding:1,resource:{buffer:state.counters}},
      {binding:2,resource:{buffer:state.rayQueue}},{binding:3,resource:{buffer:state.raySamples}},
      {binding:4,resource:{buffer:state.paramsUniform}},...(brickFeedback?[
        {binding:5,resource:{buffer:state.rayDirs}},{binding:6,resource:{buffer:brickScratch!.packets}}
      ]:[])
    ]}):null;
    const broadG3=broad&&mediumPhysical&&broadMode!=="none"?this.bindGroups.create(this.device,{layout:broad.trace.getBindGroupLayout(3),entries:[
      ...(broadMode==="fog"?[{binding:0,resource:{buffer:input.sourceFog!.parametersBuffer}}]:[]),
      {binding:1,resource:{buffer:mediumPhysical.parameters}},{binding:2,resource:mediumPhysical.luts.views.transmittance},
      {binding:3,resource:mediumPhysical.luts.views.irradiance},{binding:4,resource:mediumPhysical.luts.views.multiScattering},
      {binding:5,resource:mediumPhysical.luts.sampler}
    ]}):null;
    const broadFinalize=broad?this.bindGroups.create(this.device,{layout:broad.finalize.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:state.counters}},{binding:1,resource:{buffer:state.indirectArgs}}]}):null;
    const cs0=currentScreen?this.bindGroups.create(this.device,{layout:currentScreen.resolve.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:state.rayQueue}},{binding:1,resource:{buffer:state.sortedMissQueue}},{binding:2,resource:{buffer:state.counters}},
      {binding:3,resource:{buffer:state.raySamples}},{binding:4,resource:{buffer:state.paramsUniform}},{binding:5,resource:{buffer:state.probeGeometry}},
      {binding:6,resource:instanceIdView},{binding:7,resource:gbufRt2View},{binding:8,resource:{buffer:input.query!.physicalOrdinalBuffer}},
      {binding:9,resource:{buffer:input.query!.instanceSource.sourceSnapshot}},{binding:10,resource:{buffer:state.rayDirs}}
    ]}):null;
    const cs1=currentScreen?this.bindGroups.create(this.device,{layout:currentScreen.resolve.getBindGroupLayout(1),entries:[
      {binding:0,resource:{buffer:currentField!.geometry}},{binding:1,resource:{buffer:input.broadUncertainRisk!.buffer,size:input.broadUncertainRisk!.size}}
    ]}):null;
    const cs3=currentScreen&&mediumPhysical&&broadMode!=="none"?this.bindGroups.create(this.device,{layout:currentScreen.resolve.getBindGroupLayout(2),entries:[
      ...(broadMode==="fog"?[{binding:0,resource:{buffer:input.sourceFog!.parametersBuffer}}]:[]),
      {binding:1,resource:{buffer:mediumPhysical.parameters}},{binding:2,resource:mediumPhysical.luts.views.transmittance},
      {binding:3,resource:mediumPhysical.luts.views.irradiance},{binding:4,resource:mediumPhysical.luts.views.multiScattering},{binding:5,resource:mediumPhysical.luts.sampler}
    ]}):null;
    const csMerge=currentScreen?this.bindGroups.create(this.device,{layout:currentScreen.merge.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:state.counters}},{binding:1,resource:{buffer:state.indirectArgs}}
    ]}):null;
    const sdfWorldPipe = this.sdfWorldTracePipeline;
    const worldTraceG0 =
      !cwbvh8Active && sdfWorldPipe !== null
        ? this.bindGroups.create(this.device, {
            label: "GI/screen world trace sdf g0",
            layout: sdfWorldPipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: traceRes.fineTable } },
              { binding: 1, resource: { buffer: traceRes.coarseTable } },
              { binding: 2, resource: traceRes.fineAtlasView },
              { binding: 3, resource: traceRes.coarseAtlasView },
              { binding: 4, resource: { buffer: traceRes.window } },
              { binding: 7, resource: traceRes.linearSampler },
              { binding: 8, resource: { buffer: traceRes.sdfBlob } },
            ],
          })
        : null;
    const worldTraceG1 =
      !cwbvh8Active && sdfWorldPipe !== null
        ? this.bindGroups.create(this.device, {
            label: "GI/screen world trace sc g1",
            layout: sdfWorldPipe.getBindGroupLayout(1),
            entries: [
              cacheRes.keys,
              cacheRes.life,
              cacheRes.geometry,
              cacheRes.material,
              cacheRes.indirect,
              cacheRes.sun,
              cacheRes.worldUniform,
              cacheRes.local,
            ].map((buffer, binding) => ({ binding, resource: { buffer } })),
          })
        : null;
    const worldTraceG2 =
      !cwbvh8Active && sdfWorldPipe !== null
        ? this.bindGroups.create(this.device, {
            label: "GI/screen world trace io g2",
            layout: sdfWorldPipe.getBindGroupLayout(2),
            entries: [
              { binding: 0, resource: { buffer: worldMissQueue } },
              { binding: 1, resource: { buffer: state.counters } },
              { binding: 2, resource: { buffer: state.raySamples } },
              { binding: 3, resource: { buffer: state.paramsUniform } },
            ],
          })
        : null;
    // Same actual GI owner: a current low-frequency field may answer a true
    // ordinary hit before the follow-up geometry/lighting work, not before
    // the canonical visibility query. Missing/cold field retains the exact route.
    const sourceEligible=(input.sourceExact!==undefined||currentField!==null)&&input.sourcePrimaryEligible===true&&cwbvh8Active&&this.receiverBudget?.()?.underPressure!==true;
    const fieldPrimary=sourceEligible&&currentField!==null&&!physical&&input.sourceFog?.enabled!==true?giSourcePrimaryReady(this.device,command,input.query!,"screen",true):null;
    const sourcePrimary=fieldPrimary??(sourceEligible&&input.sourceExact?giSourcePrimaryReady(this.device,command,input.query!,"screen"):null);
    const sourceScratch=sourcePrimary?this.ensureSourcePrimaryScratch(state):null;
    if(!sourcePrimary&&state.sourcePrimaryScratch)this.retireSourcePrimaryScratch(command,state);
    const sourcePrimaryCore=sourcePrimary&&sourceScratch?input.query!.encodeInlineCore8ShadowGroup(command,sourcePrimary.core,{smoothNormals:false}):null;
    const sourcePrimaryG0=sourcePrimary&&sourcePrimaryCore&&sourceScratch?this.bindGroups.create(this.device,{layout:sourcePrimary.g0,entries:[
      {binding:0,resource:{buffer:worldMissQueue}},{binding:1,resource:{buffer:state.counters}},{binding:2,resource:{buffer:state.cwbvhHits}},
      {binding:3,resource:{buffer:cacheRes.dynamicMask}},{binding:4,resource:{buffer:cacheRes.worldUniform}},{binding:5,resource:{buffer:sourceScratch.facts}},...(sourcePrimary.currentField&&currentField?[{binding:6,resource:{buffer:currentField.geometry}}]:[])
    ]}):null;
    const worldTraceCwbvhG0 = cwbvh8Active
      ? this.bindGroups.create(this.device, {
          label: "GI/screen world trace CWBVH-8 g0",
          layout: cwbvhPipe!.g0Layout,
          entries: [
            { binding: 0, resource: { buffer: worldMissQueue } },
            { binding: 1, resource: { buffer: state.counters } },
            { binding: 2, resource: { buffer: state.cwbvhHits } },
            { binding: 3, resource: { buffer: cacheRes.dynamicMask } },
            { binding: 4, resource: { buffer: cacheRes.worldUniform } },
          ],
        })
      : null;
    const worldTraceCwbvhG1 = cwbvh8Active
      ? input.query!.encodeInlineShadowGroup(command, cwbvhPipe!.g1Layout)
      : null;
    const alphaSource=cwbvh8Active&&input.query!.hasAlphaTestedGeometry
      ?input.query!.resolveInlineShadowAlpha(command,state.maxRays):null;
    if(cwbvh8Active&&input.query!.hasAlphaTestedGeometry)this.ensureCwbvh8AlphaReplay(cwbvhPipe!.g0Layout,withWpo,partial);
    const replay=this.cwbvh8AlphaReplay.get(queryProfile);
    const alphaPlan=alphaSource!==null&&replay!==undefined
      ?prepareGiInlineAlphaReplay(this.device,command,input.query!,alphaSource,replay,
        {capacity:state.maxRays,counts:state.counters,word:0}):null;
    if(cwbvh8Active&&worldTraceCwbvhG1===null)return false;
    if(cwbvh8Active&&input.query!.hasAlphaTestedGeometry&&alphaPlan===null)return false;
    if(alphaPlan!==null)alphaSource!.coverage.materials.resetGatedDispatchArgs(command);
    const wantsDynamicLocal=cwbvh8Active&&input.surfaceCache.hasDynamicLocalDemand(input.lightGrid);
    const resolvedShadeMap=brickFeedback?this.cwbvh8BrickResolvedShadePipelines:this.cwbvh8ResolvedDynamicShadePipelines;
    const resolvedDynamicShade=wantsDynamicLocal?resolvedShadeMap.get(physical)??null:null;
    if(wantsDynamicLocal&&resolvedDynamicShade===null)this.ensureCwbvh8ShadeVariant(physical,true,brickFeedback);
    const dynamicLocalPlan=resolvedDynamicShade&&input.query&&input.lightGrid?input.surfaceCache.prepareDynamicLocal(command,{
      domain:"screen",query:input.query,primary:worldMissQueue,hits:state.cwbvhHits,counts:state.counters,
      lightGrid:input.lightGrid,dispatch:state.indirectArgs,dispatchOffset:0,capacity:state.maxRays}):null;
    const shadePipe=cwbvh8Active?(dynamicLocalPlan&&resolvedDynamicShade?resolvedDynamicShade:brickFeedback?brickShade:cwbvhShadePipe):null;
    const worldShadeCwbvhG0 = shadePipe !== null
      ? this.bindGroups.create(this.device, {
          label: "GI/screen world shade CWBVH-8 io g0",
          layout: shadePipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: worldMissQueue } },
            { binding: 1, resource: { buffer: state.counters } },
            { binding: 2, resource: { buffer: state.raySamples } },
            { binding: 3, resource: { buffer: state.paramsUniform } },
            { binding: 4, resource: { buffer: state.cwbvhHits } },
            ...(dynamicLocalPlan?[{binding:5,resource:{buffer:dynamicLocalPlan.results}}]:[]),
            ...(brickFeedback?[{binding:6,resource:{buffer:state.rayDirs}},{binding:7,resource:{buffer:brickScratch!.packets}}]:[]),
          ],
        })
      : null;
    const worldShadeCwbvhG1 = shadePipe !== null
      ? this.bindGroups.create(this.device, {
          label: "GI/screen world shade CWBVH-8 sc g1",
          layout: shadePipe.getBindGroupLayout(1),
          entries: [
            cacheRes.keys,
            cacheRes.life,
            cacheRes.geometry,
            cacheRes.material,
            cacheRes.indirect,
            cacheRes.sun,
            cacheRes.worldUniform,
            cacheRes.local,
          ].map((buffer, binding) => ({ binding, resource: { buffer } })),
        })
      : null;
    const skyView = physical
      ? (input.physical!.atmosphereView?.skyView ?? input.physical!.luts.views.worldSkyView)
      : (input.authoredEnvironment ?? this.getDummyEnvironment());
    const skyCloudField =
      physical && input.physical!.ibl !== null && input.physical!.ibl.hasDynamicSkyContent
        ? input.physical!.ibl.views.skyCloudField
        : this.getDummyEnvironment();
    let worldShadeCwbvhG2: GPUBindGroup | null = null;
    if (shadePipe !== null) {
      let lightU = input.lightGrid?.uniform;
      let lightR = input.lightGrid?.records;
      let lightD = input.lightGrid?.gridData;
      if (lightU === undefined || lightR === undefined || lightD === undefined) {
        if (this.dummyLightUniform === null) {
          this.dummyLightUniform = this.device.createBuffer({
            label: "GI screen probes dummy light uniform",
            size: 32,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          this.dummyLightRecords = this.device.createBuffer({
            label: "GI screen probes dummy light records",
            size: 64,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          this.dummyLightData = this.device.createBuffer({
            label: "GI screen probes dummy light data",
            size: 512,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
        }
        lightU = this.dummyLightUniform;
        lightR = this.dummyLightRecords!;
        lightD = this.dummyLightData!;
      }
      worldShadeCwbvhG2 = this.bindGroups.create(this.device, {
        label: `GI/screen world shade CWBVH-8 env+light g2 (${physical ? "phys" : "auth"})`,
        layout: shadePipe.getBindGroupLayout(2),
        entries: physical
          ? [
              { binding: 2, resource: skyCloudField },
              { binding: 3, resource: { buffer: input.physical!.parameters } },
              { binding: 4, resource: input.physical!.luts.views.transmittance },
              { binding: 5, resource: skyView },
              { binding: 7, resource: input.physical!.luts.sampler },
              ...(dynamicLocalPlan?[]:[{ binding: 9, resource: { buffer: lightU } },{ binding: 10, resource: { buffer: lightR } },{ binding: 11, resource: { buffer: lightD } }]),
            ]
          : [
              { binding: 2, resource: skyView },
              ...(dynamicLocalPlan?[]:[{ binding: 9, resource: { buffer: lightU } },{ binding: 10, resource: { buffer: lightR } },{ binding: 11, resource: { buffer: lightD } }]),
            ],
      });
    }
    const octSpatialShG2 = physical
      ? this.bindGroups.create(this.device, {
          label: "GI/oct spatial sh env phys g2",
          layout: octSpatialPipe.getBindGroupLayout(2),
          entries: [
            { binding: 2, resource: skyCloudField },
            { binding: 3, resource: { buffer: input.physical!.parameters } },
            { binding: 4, resource: input.physical!.luts.views.transmittance },
            { binding: 5, resource: skyView },
            { binding: 7, resource: input.physical!.luts.sampler },
            { binding: 8, resource: depthView },
          ],
        })
      : this.bindGroups.create(this.device, {
          label: "GI/oct spatial sh env auth g2",
          layout: octSpatialPipe.getBindGroupLayout(2),
          entries: [
            { binding: 2, resource: skyView },
            { binding: 8, resource: depthView },
          ],
        });
    // M3 Roofline: once all screen probes have converged (staticFrames >= 12, zero lighting response,
    // no history reset), s4/s8 are 100% no-op pass-throughs and env_s2 is redundant on smooth sky SH.
    // Run s1 -> s2 (+-32 px coplanar Reverse-Z depth-barrier polish) + direct env_s1 (6 dispatches -> 3 dispatches).
    const steadyLeanShSpatial =
      state.staticFrames >= 12 &&
      !resetHistory &&
      responseCode === 0 &&
      !captureAmortizationOff("revert.m3-gi-roofline-split");
    const shSpatial2DepthG1 = this.bindGroups.create(this.device, {
      label: "GI/sh spatial s1 depth g1",
      layout: pipes.probeShSpatial2.getBindGroupLayout(1),
      entries: [{ binding: 0, resource: depthView }],
    });
    const shSpatial3DepthG1 = this.bindGroups.create(this.device, {
      label: "GI/sh spatial s2 depth g1",
      layout: pipes.probeShSpatial3.getBindGroupLayout(1),
      entries: [{ binding: 0, resource: depthView }],
    });
    const shSpatial4DepthG1 = steadyLeanShSpatial
      ? null
      : this.bindGroups.create(this.device, {
          label: "GI/sh spatial s4 depth g1",
          layout: pipes.probeShSpatial4.getBindGroupLayout(1),
          entries: [{ binding: 0, resource: depthView }],
        });
    const shSpatial8DepthG1 = steadyLeanShSpatial
      ? null
      : this.bindGroups.create(this.device, {
          label: "GI/sh spatial s8 depth g1",
          layout: pipes.probeShSpatial8.getBindGroupLayout(1),
          entries: [{ binding: 0, resource: depthView }],
        });
    const envShSpatialDepthG1 = this.bindGroups.create(this.device, {
      label: "GI/env sh spatial s1 depth g1",
      layout: pipes.probeEnvShSpatial.getBindGroupLayout(1),
      entries: [{ binding: 0, resource: depthView }],
    });
    const envShSpatial2DepthG1 = this.bindGroups.create(this.device, {
      label: "GI/env sh spatial s2 temporal depth g1",
      layout: pipes.probeEnvShSpatial2Temporal.getBindGroupLayout(1),
      entries: [{ binding: 0, resource: depthView }],
    });
    const screenResolveG0 = this.bindGroups.create(this.device, {
      label: "GI/screen hit resolve g0",
      layout: pipes.screenResolve.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.rayQueue } },
        { binding: 1, resource: { buffer: state.counters } },
        { binding: 2, resource: { buffer: state.raySamples } },
        { binding: 3, resource: { buffer: state.paramsUniform } },
        { binding: 4, resource: prevLitHdrView },
        { binding: 5, resource: prevLitDepthView },
        { binding: 6, resource: { buffer: state.probeGeometry } },
        { binding: 7, resource: { buffer: cacheRes.dirtyBoxes } },
      ],
    });
    const screenResolveG1 = this.bindGroups.create(this.device, {
      label: "GI/screen hit resolve sc g1",
      layout: pipes.screenResolve.getBindGroupLayout(1),
      entries: [
        cacheRes.keys,
        cacheRes.life,
        cacheRes.geometry,
        cacheRes.material,
        cacheRes.indirect,
        cacheRes.sun,
        cacheRes.worldUniform,
        cacheRes.local,
      ].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const edgeG0 = this.bindGroups.create(this.device, {
      label: "GI/edge stabilize g0",
      layout: pipes.edgeStabilize.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input.camera } },
        { binding: 1, resource: gbufRt2View },
        { binding: 2, resource: depthView },
        { binding: 3, resource: instanceIdView },
        { binding: 4, resource: { buffer: state.gbufCtrlUniform } },
        { binding: 5, resource: { buffer: this.physDynamicMask } },
        { binding: 6, resource: exactCurrentReceiver?this.viewOf(priorReceiver!.texture):instanceIdView },
        { binding: 7, resource: { buffer: exactCurrentReceiver?priorReceiver!.revisions:this.physDynamicMask } },
      ],
    });
    const probeWorldFeedbackG1 = this.bindGroups.create(this.device, {
      label: "GI/probe world feedback sc g1",
      layout: pipes.probeWorldFeedback.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: cacheRes.keys } },
        { binding: 1, resource: { buffer: cacheRes.life } },
        { binding: 2, resource: { buffer: cacheRes.geometry } },
        { binding: 4, resource: { buffer: cacheRes.indirect } },
        { binding: 6, resource: { buffer: cacheRes.worldUniform } },
      ],
    });
    const edgeG1 = this.bindGroups.create(this.device, {
      label: "GI/edge stabilize sc ro g1",
      layout: pipes.edgeStabilize.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: cacheRes.keys } },
        { binding: 1, resource: { buffer: cacheRes.life } },
        { binding: 2, resource: { buffer: cacheRes.geometry } },
        { binding: 4, resource: { buffer: cacheRes.indirect } },
        { binding: 6, resource: { buffer: cacheRes.worldUniform } },
      ],
    });
    const edgeG2 = this.bindGroups.create(this.device, {
      label: `GI/edge stabilize g2 (${cur}${steadyLeanShSpatial ? ",lean" : ""})`,
      layout: pipes.edgeStabilize.getBindGroupLayout(2),
      entries: [
        { binding: 0, resource: { buffer: state.pixelParamsUniform } },
        { binding: 1, resource: state.probeSh0View },
        { binding: 2, resource: state.probeSh1View },
        { binding: 3, resource: state.probeFiltMetaView },
        { binding: 4, resource: state.outSh0View[prev] },
        { binding: 5, resource: state.outSh1View[prev] },
        { binding: 6, resource: state.outMetaView[prev] },
        { binding: 7, resource: nearestView },
        { binding: 8, resource: state.outSh0View[cur] },
        { binding: 9, resource: state.outSh1View[cur] },
        { binding: 10, resource: state.outMetaView[cur] },
        { binding: 11, resource: { buffer: cacheRes.dirtyBoxes } },
        { binding: 12, resource: { buffer: state.receiverCounter } },
      ],
    });

    const gx = Math.ceil(state.gridW / 8);
    const gy = Math.ceil(state.gridH / 8);
    const edgeGx = Math.ceil(state.pxGridW / 16);
    const edgeGy = Math.ceil(state.pxGridH / 16);

    // Single coalesced Compute Pass Scope (`GI/ScreenProbes`) — replaces 14 separate passes!
    command.clearBuffer(state.receiverCounter,0,12);
    let pass = command.beginComputePass({ label: "GI/ScreenProbes" }, 241);
    // 1. Probe placement (+ counters[0..3] clear)
    pass.setPipeline(pipes.place);
    pass.setBindGroup(0, placeG0);
    pass.setBindGroup(1, state.placeG1![cur]);
    pass.dispatchWorkgroups(gx, gy);

    // 2. Structured octahedral Screen HiZ Trace + Bidirectional Compact (50% WGs when checkerboard active)
    const activeProbes = checkerboard ? Math.ceil(state.gridW / 2) * state.gridH : state.gridW * state.gridH;
    pass.setPipeline(octPipes.screenTrace);
    pass.setBindGroup(0, screenTraceG0);
    pass.setBindGroup(1, state.screenTraceG1!);
    if (screenTraceG2 !== null) {
      pass.setBindGroup(2, screenTraceG2);
    }
    pass.dispatchWorkgroups(Math.ceil((activeProbes * state.spp) / 64));

    // 3. 64-bin direction prefix sum + Indirect dispatch argument preparation (1 workgroup)
    pass.setPipeline(pipes.prepare);
    pass.setBindGroup(0, state.prepareG0!);
    pass.dispatchWorkgroups(1);

    // 3.5. 64-bin octahedral world-miss scatter for coherent SDF marching
    pass.setPipeline(pipes.sortMisses);
    pass.setBindGroup(0, state.sortMissesG0!);
    pass.dispatchWorkgroupsIndirect(state.indirectArgs, 0);

    // Current known-screen Lo consumes real source facts before world tracing.
    // Its rejected lanes append after the sorted original misses in the
    // other buffer, never overwriting the unread two-ended input queue.
    if(currentScreen&&cs0&&cs1&&csMerge){
      pass.setPipeline(currentScreen.resolve);pass.setBindGroup(0,cs0);pass.setBindGroup(1,cs1);
      if(cs3)pass.setBindGroup(2,cs3);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs,16);
      pass.setPipeline(currentScreen.merge);pass.setBindGroup(0,csMerge);pass.dispatchWorkgroups(1);
    }
    // Normal broad production first, before any canonical geometry/Native
    // material or secondary transport. Only actual unresolved lanes enter
    // the original exact route, including when a coarse ray escapes.
    if(broad&&broadG0&&broadG1&&broadG2&&broadFinalize){
      pass.setPipeline(broad.trace);pass.setBindGroup(0,broadG0);pass.setBindGroup(1,broadG1);pass.setBindGroup(2,broadG2);
      if(broadG3)pass.setBindGroup(3,broadG3);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs,0);
      pass.setPipeline(broad.finalize);pass.setBindGroup(0,broadFinalize);pass.dispatchWorkgroups(1);
    }

    // 4. Indirect World Trace + Surface Cache Lookup:
    //    - Primary (M3): Merged-CWBVH-8 exact-triangle trace + lean zero-SDF shade pass (cm-scale bias, real dynamic shading).
    //    - Fallback (revert.m3-gi-cwbvh8 or no CWBVH-8): legacy HW-SDF cone trace + shade pass.
    if (
      cwbvh8Active &&
      shadePipe !== null &&
      worldTraceCwbvhG0 !== null &&
      worldTraceCwbvhG1 !== null &&
      worldShadeCwbvhG0 !== null &&
      worldShadeCwbvhG1 !== null &&
      worldShadeCwbvhG2 !== null
    ) {
      if(sourcePrimary&&sourcePrimaryCore&&sourcePrimaryG0&&sourceScratch){
        pass.end();
        encodeGiSourcePrimary(command,input.query!,sourcePrimary,worldMissQueue,state.counters,sourceScratch.rays,sourceScratch.facts,state.maxRays,state.indirectArgs);
        pass=command.beginComputePass({label:"GI/Screen canonical exact follow-up"},241);
        pass.setPipeline(sourcePrimary.follow);pass.setBindGroup(0,sourcePrimaryG0);pass.setBindGroup(1,sourcePrimaryCore);
        pass.dispatchWorkgroupsIndirect(state.indirectArgs,0);
      }else if(alphaPlan!==null)alphaPlan.encode(pass,worldTraceCwbvhG0);
      else {
        pass.setPipeline(cwbvhPipe!.tracePipeline);
        pass.setBindGroup(0, worldTraceCwbvhG0);
        pass.setBindGroup(1, worldTraceCwbvhG1);
        pass.dispatchWorkgroupsIndirect(state.indirectArgs, 0);
      }

      let exactAdmitted=true;
      if(input.sourceExact){
        pass.end();
        exactAdmitted=input.sourceExact({domain:"screen",rays:worldMissQueue,hits:state.cwbvhHits,counts:state.counters,dispatch:state.indirectArgs,capacity:worldMissQueue.size/GI_SCREEN_PROBE_QUEUE_ITEM_BYTES,...(sourcePrimary&&sourcePrimaryCore&&sourcePrimaryG0&&sourceScratch?{primaryFacts:sourceScratch.facts,primaryRays:sourceScratch.rays}:{})});
        input.flushWorldSource?.();
        pass=command.beginComputePass({label:"GI/ScreenProbes source resolve"},241);
      }
      if(exactAdmitted){
      dynamicLocalPlan?.encode(pass);
      pass.setPipeline(shadePipe);
      pass.setBindGroup(0, worldShadeCwbvhG0);
      pass.setBindGroup(1, worldShadeCwbvhG1);
      pass.setBindGroup(2, worldShadeCwbvhG2);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs, 0);
      }
    } else if (
      !wantsCwbvh8 && !input.sourceExact && sdfWorldPipe !== null &&
      worldTraceG0 !== null &&
      worldTraceG1 !== null &&
      worldTraceG2 !== null
    ) {
      pass.setPipeline(sdfWorldPipe);
      pass.setBindGroup(0, worldTraceG0);
      pass.setBindGroup(1, worldTraceG1);
      pass.setBindGroup(2, worldTraceG2);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs, 0);
    }

    // If no compatible screen primary route existed, the world-only exact
    // product is still owed before any screen radiance resolve. Never consume
    // the prior world field merely because this batch was unavailable.
    if(input.pendingWorldSource?.()){
      pass.end();input.flushWorldSource?.();pass=command.beginComputePass({label:"GI/ScreenProbes world source ready"},241);
    }
    // 5. Indirect Screen-Hit Resolve (shared prev_lit_hdr_half + far LOD 3/4 inject)
    if(!currentScreen){
      pass.setPipeline(pipes.screenResolve);
      pass.setBindGroup(0, screenResolveG0);
      pass.setBindGroup(1, screenResolveG1);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs, 16);
    }

    if(brickFeedback&&brickGather&&brickApply&&brickScratch&&brickWins&&input.query&&currentField){
      // Before any display history, inject the actual independently generated
      // ray's source-qualified incoming energy and directional moment.
      const g0=this.bindGroups.create(this.device,{layout:brickGather.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:state.paramsUniform}},{binding:1,resource:{buffer:state.probeGeometry}},
        {binding:2,resource:{buffer:state.raySamples}},{binding:3,resource:{buffer:state.rayDirs}},
        {binding:4,resource:instanceIdView},{binding:5,resource:{buffer:input.query.physicalOrdinalBuffer}},
        {binding:6,resource:{buffer:input.query.instanceSource.sourceSnapshot}},{binding:7,resource:{buffer:currentField.geometry}},
        {binding:8,resource:{buffer:brickScratch.packets}},{binding:9,resource:{buffer:brickWins}}
      ]});
      const a0=this.bindGroups.create(this.device,{layout:brickApply.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:brickScratch.packets}},{binding:1,resource:{buffer:brickWins}}
      ]});
      const a1=this.bindGroups.create(this.device,{layout:brickApply.getBindGroupLayout(1),entries:[
        {binding:1,resource:{buffer:cacheRes.life}},{binding:2,resource:{buffer:cacheRes.geometry}},
        {binding:3,resource:{buffer:cacheRes.material}},{binding:6,resource:{buffer:cacheRes.worldUniform}}
      ]});
      const groups=Math.ceil(state.gridW*state.gridH/64);
      pass.setPipeline(brickGather);pass.setBindGroup(0,g0);pass.dispatchWorkgroups(groups);
      pass.setPipeline(brickApply);pass.setBindGroup(0,a0);pass.setBindGroup(1,a1);pass.dispatchWorkgroups(groups);
    }

    const octProbesPerWg = giScreenProbeOctProbesPerWg(state.octSize);
    const octDispatchX = Math.ceil(state.gridW / octProbesPerWg);

    // 6. Octahedral Directional Temporal Update (L_local + V_oct_sky)
    pass.setPipeline(octPipes.octTemporal);
    pass.setBindGroup(0, state.octTemporalG0![cur]);
    pass.dispatchWorkgroups(octDispatchX, state.gridH);

    // 7. Octahedral 3x3 Parallax Reuse + Decoupled SH_local / 0-Frame SH_env (zero SHaRC VGPR bloat)
    pass.setPipeline(octSpatialPipe);
    pass.setBindGroup(0, state.octSpatialShG0![cur]);
    pass.setBindGroup(1,octPipes.balancedCurrent?this.device.createBindGroup({layout:octSpatialPipe.getBindGroupLayout(1),entries:[
      {binding:0,resource:instanceIdView},
      {binding:1,resource:balancedCurrent?this.viewOf(priorReceiver!.texture):instanceIdView},
      {binding:2,resource:state.tempMetaView[prev]},
      {binding:3,resource:{buffer:balancedCurrent?priorReceiver!.revisions:this.physDynamicMask}},
      {binding:4,resource:{buffer:cacheRes.worldUniform}},
      {binding:5,resource:{buffer:state.balancedMomentReceipt!}},
    ]}):state.octSpatialShEmptyG1!);
    pass.setBindGroup(2, octSpatialShG2);
    pass.dispatchWorkgroups(octDispatchX, state.gridH);

    // 7B. Dedicated 1-thread-per-probe SHaRC World Surface Cache feedback (8,160 threads vs 522,240 threads)
    if (!resetHistory&&!sceneCandidate) {
      pass.setPipeline(pipes.probeWorldFeedback);
      pass.setBindGroup(0, state.probeWorldFeedbackG0![cur]);
      pass.setBindGroup(1, probeWorldFeedbackG1);
      pass.dispatchWorkgroups(gx, gy);
    }

    // 8-11B. Coplanar Probe-Space SH-L1 À-Trous Filter:
    // - Steady converged (staticFrames >= 12, responseCode == 0): s1 -> s2 (+-32 px depth-barrier) + direct env_s1 (3 dispatches).
    // - Motion / disocclusion / light response: full 4-scale s1->s2->s4->s8 + 2-scale env_s1->env_s2 (6 dispatches).
    pass.setPipeline(pipes.probeShSpatial2);
    pass.setBindGroup(0, state.probeShSpatial2G0!);
    pass.setBindGroup(1, shSpatial2DepthG1);
    pass.dispatchWorkgroups(gx, gy);

    pass.setPipeline(pipes.probeShSpatial3);
    pass.setBindGroup(0, state.probeShSpatial3G0!);
    pass.setBindGroup(1, shSpatial3DepthG1);
    pass.dispatchWorkgroups(gx, gy);

    if (!steadyLeanShSpatial) {
      pass.setPipeline(pipes.probeShSpatial4);
      pass.setBindGroup(0, state.probeShSpatial4G0!);
      pass.setBindGroup(1, shSpatial4DepthG1!);
      pass.dispatchWorkgroups(gx, gy);

      pass.setPipeline(pipes.probeShSpatial8);
      pass.setBindGroup(0, state.probeShSpatial8G0!);
      pass.setBindGroup(1, shSpatial8DepthG1!);
      pass.dispatchWorkgroups(gx, gy);
    }

    // Always run 2-pass EnvDirect s1 -> s2+temporal (120 WGs @1080p ~0.015 ms) so static & dynamic
    // walls never revert to raw single-pass skylight shot noise while flushing in 0 frames on sky/sun change.
    pass.setPipeline(pipes.probeEnvShSpatial);
    pass.setBindGroup(0, state.probeEnvShSpatialG0!);
    pass.setBindGroup(1, envShSpatialDepthG1);
    pass.dispatchWorkgroups(gx, gy);

    pass.setPipeline(pipes.probeEnvShSpatial2Temporal);
    pass.setBindGroup(0, state.probeEnvShSpatial2G0![cur]);
    pass.setBindGroup(1, envShSpatial2DepthG1);
    pass.dispatchWorkgroups(gx, gy);

    // 10. 1-Pass 16x16 (14x14 interior, 10.2 KiB LDS) Edge Stabilizer -> Anchor A6 ping-pong output
    if(!state.receiverDenseAdmission.dense&&(pu32[15]&16)===0){
      const scheduleG0=this.bindGroups.create(this.device,{label:"GI/receiver exact demand reservation",layout:pipes.receiverSchedule.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:state.pixelParamsUniform}},
        {binding:1,resource:{buffer:state.receiverCounter}},
      ]});
      pass.setPipeline(pipes.receiverSchedule);pass.setBindGroup(0,scheduleG0);pass.dispatchWorkgroups(1);
    }
    pass.setPipeline(pipes.edgeStabilize);
    pass.setBindGroup(0, edgeG0);
    pass.setBindGroup(1, edgeG1);
    pass.setBindGroup(2, edgeG2);
    pass.dispatchWorkgroups(edgeGx, edgeGy);
    pass.end();

    // Advance temporal history state, with exact rollback if this command aborts.
    state.ping = prev;
    state.hasHistory = true;
    state.lastGbufFrameIndex=input.gbufFrameIndex??-1;
    for (let i = 0; i < 16; i++) {
      state.prevViewProjection[i] = input.viewProjectionMatrix[i]!;
    }
    if (input.cameraPosition !== undefined) {
      state.prevCamPos[0] = input.cameraPosition[0];
      state.prevCamPos[1] = input.cameraPosition[1];
      state.prevCamPos[2] = input.cameraPosition[2];
      if (input.cameraForward !== undefined) {
        state.prevCamFwd[0] = input.cameraForward[0];
        state.prevCamFwd[1] = input.cameraForward[1];
        state.prevCamFwd[2] = input.cameraForward[2];
      }
      state.hasPrevCamPose = true;
    }
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.stopped || this.views.get(input.view) !== state) return;
        state.ping = rollbackPing;
        state.hasHistory = rollbackHasHistory;
        state.lastGbufFrameIndex=rollbackGbufFrameIndex;
        state.hasPrevCamPose = rollbackHasPrevCamPose;
        state.prevViewProjection.set(state.rollbackPrevVp);
        state.prevCamPos.set(state.rollbackPrevCamPos);
        state.prevCamFwd.set(state.rollbackPrevCamFwd);
      },
      failed: () => {},
    });
    return true;
  }

  releaseView(view: GPUViewContext, fence: Promise<void>): void {
    const state = this.views.get(view);
    if (state === undefined) return;
    this.views.delete(view);
    void fence.catch(() => undefined).then(() => this.destroyViewResources(state));
  }

  /** Resets per-view temporal history & ping-pong phase for deterministic same-pose revisit (Card C C7). */
  resetDiagnosticState(): void {
    if (this.stopped) return;
    for (const state of this.views.values()) {
      state.ping = 0;
      state.hasHistory = false;
      state.lastGbufFrameIndex=-1;
      state.hasPrevCamPose = false;
      state.staticFrames = 0;
      state.stableMotionFrames = 0;
      state.prevViewProjection.fill(0);
      state.prevCamPos.fill(0);
      state.prevCamFwd.fill(0);
      state.rollbackPrevVp.fill(0);
      state.rollbackPrevCamPos.fill(0);
      state.rollbackPrevCamFwd.fill(0);
    }
  }

  async retire(fence: Promise<void> = Promise.resolve()): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await fence.catch(() => undefined);
    // Destroy all VRAM resources immediately after the GPU fence; any in-flight background
    // `createComputePipelineAsync` jobs in `pendingJobs` check `this.stopped` and discard safely.
    for (const state of this.views.values()) {
      this.destroyViewResources(state);
    }
    this.views.clear();
    if(this.brickWinner){this.brickWinner.buffer.destroy();if(this.brickWinner.handle)this.accounting?.destroyed(this.brickWinner.handle);this.brickWinner=null;}
    this.bindGroups.clear();
    this.dummyNoise.destroy();
    this.physDynamicMask.destroy();
    if (this.dummyEnvTex !== null) {
      this.dummyEnvTex.destroy();
      this.dummyEnvTex = null;
      this.dummyEnvView = null;
    }
    if (this.dummyGbufRt2Tex !== null) {
      this.dummyGbufRt2Tex.destroy();
      this.dummyGbufRt2Tex = null;
      this.dummyGbufRt2View = null;
    }
    if (this.dummyInstanceIdTex !== null) {
      this.dummyInstanceIdTex.destroy();
      this.dummyInstanceIdTex = null;
      this.dummyInstanceIdView = null;
    }
    if (this.dummyPrevLitHdrTex !== null) {
      this.dummyPrevLitHdrTex.destroy();
      this.dummyPrevLitHdrTex = null;
      this.dummyPrevLitHdrView = null;
    }
    if (this.dummyPrevLitDepthTex !== null) {
      this.dummyPrevLitDepthTex.destroy();
      this.dummyPrevLitDepthTex = null;
      this.dummyPrevLitDepthView = null;
    }
    if (this.dummyLightUniform !== null) {
      this.dummyLightUniform.destroy();
      this.dummyLightUniform = null;
    }
    if (this.dummyLightRecords !== null) {
      this.dummyLightRecords.destroy();
      this.dummyLightRecords = null;
    }
    if (this.dummyLightData !== null) {
      this.dummyLightData.destroy();
      this.dummyLightData = null;
    }
    for (const handle of this.sharedHandles) {
      this.accounting?.destroyed(handle);
    }
    this.sharedHandles.length = 0;
    if (this.noiseBuffer !== null) {
      this.noiseBuffer.destroy();
      this.noiseBuffer = null;
    }
    if (this.noiseHandle !== null) {
      this.accounting?.destroyed(this.noiseHandle);
      this.noiseHandle = null;
    }
  }
}
