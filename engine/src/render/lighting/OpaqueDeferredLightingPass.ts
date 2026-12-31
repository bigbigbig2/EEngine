import type {GiBroadUncertainRiskResources} from "../gi/GiBroadUncertainRisk.js";
import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from "../../shaders/gi/gi_surface_direct_abi.js";
import { foliageWindConsumerLayoutEntries } from "../../shaders/foliage/foliage_wind.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { OpaqueDeferredLightingDescriptorProfile } from "../../gpu/AppearanceProgramRegistry.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import type { GiSurfaceCache } from "../gi/GiSurfaceCache.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import {
  estimateTextureBytes,
  type AccountedResourceCategory,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { lightingTermsCaptureArmed, sunShadowAuditCaptureArmed } from "../../devtools/LightingTermsCapture.js";
import type { SssrResolvedProduct } from "../reflections/HybridReflectionsRuntime.js";
import { cloudLayoutEntries } from "../environment/CloudResources.js";
import {
  nativeGiDiffuseWgsl,
  NATIVE_LOCAL_CONTACT_SHADOW_BINDING
} from "../../shaders/native/native_surface.js";
import {
  DEFERRED_SUN_SHADOW_MASK_BINDING,
  OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING,
  OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING,
  OPAQUE_DEFERRED_GI_GAP_STATS_BINDING,
  OPAQUE_DEFERRED_GI_GAP_STATS_BYTES,
  OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING,
  OPAQUE_DEFERRED_LIGHTING_TERMS_BINDING,
  OPAQUE_DEFERRED_LIGHTING_TERMS_BYTES,
  OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BINDING,
  OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BYTES,
  OPAQUE_DEFERRED_LOCAL_TERMS_BINDING,
  OPAQUE_DEFERRED_REFL_SECONDARY_BINDING,
  OPAQUE_DEFERRED_VBAO_HALF_BINDING,
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredHalfResGiWgsl,
  opaqueDeferredLocalLightWgsl,
  opaqueDeferredLocalLightFastWgsl,
  opaqueDeferredLocalRectFastWgsl,
  opaqueDeferredLocalLightExtWgsl,
  opaqueDeferredLocalVsmClassifyWgsl,
  opaqueDeferredLocalVsmDenoiseWgsl,
  opaqueDeferredLocalVsmDilateHWgsl,
  opaqueDeferredLocalVsmDilateWgsl,
  opaqueDeferredLocalVsmRefineWgsl
} from "../../shaders/opaque_deferred_lighting.js";
import {
  megaLightsRadianceBufferBytes,
  megaLightsDetRadianceBufferBytes,
  megaLightsPrimaryDirectTailBytes,
  MEGALIGHTS_V2_PARAMS_BYTES,
  MEGALIGHTS_V2_RAY_END_BIAS_M,
  MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL,
  MEGALIGHTS_V2_SORT_BINS,
  megaLightsV2BinScatterWgsl,
  megaLightsV2Cwbvh8TraceWgsl,
  megaLightsV2InlineAlphaResolveWgsl,
  megaLightsV2DetVsmVisWgsl,
  megaLightsV2DetDirectHalfWgsl,
  megaLightsV2DetDirectFastWgsl,
  megaLightsV2DetDirectWgsl,
  megaLightsV2DetUpsampleWgsl,
  megaLightsV2LitIndirectFinalizeWgsl,
  megaLightsV2LocalVsmStochWgsl,
  megaLightsV2ReblurLiteWgsl,
  megaLightsV2WideDiffuseFilterWgsl,
  megaLightsV2ShadeLitStochWgsl,
  megaLightsV2StochRayGenWgsl,
  megaLightsV2StochTileScanWgsl,
  megaLightsV2TemporalAccumWgsl,
  megaLightsV2TraceIndirectFinalizeWgsl,
  packMegaLightsV2Params,
  selectLocalLightRouting
} from "../../shaders/lighting/megalights_v2.js";
import {
  INLINE_VBAO_HALF_TEX_FORMAT,
  INLINE_VBAO_HALF_UNIFORM_BYTES,
  INLINE_VBAO_SLICES,
  INLINE_VBAO_STEPS_PER_SIDE,
  packVbaoHalfUniforms,
  vbaoHalfResComputeWgsl,
  type InlineVbaoParamsInput
} from "../../shaders/ao/inline_vbao.js";
import { AO_PROFILES, type AmbientOcclusionMode } from "../ao/AmbientOcclusionSettings.js";
import {
  createLtcGgxLutData,
  LTC_GGX_TEX_DIM,
  LTC_GGX_TEX_LAYERS,
  NATIVE_LTC_LUT_BINDING,
  NATIVE_LTC_LUT_SAMPLER_BINDING
} from "../../shaders/ltc_ggx.js";
import { NATIVE_LOCAL_VSM_SAMPLER_BINDING } from "../../shaders/vsm/vsm_local_sampling.js";
import {
  NATIVE_TEMPORAL_SEED_VIEW_BYTES
} from "../../gpu/FinalPixelAbi.js";

export interface OpaqueDeferredWaveSpillContext {
  readonly local?: Readonly<{
    readonly pipeline: GPUComputePipeline;
    readonly g0: GPUBindGroup;
    readonly g1: GPUBindGroup;
  }>;
  readonly replayEnvironment: boolean;
  readonly opticalGi: boolean;
  readonly opticalGiReceiverCurrent: boolean;
  readonly opticalGiProvisionalGapFill: boolean;
  readonly opticalGiSingleDiff: boolean;
  readonly opticalGiGapStatsBuffer: GPUBuffer | null;
  readonly opticalReflection: boolean;
  readonly opticalSun: boolean;
  readonly opticalLocal: GPUTexture | null;
  readonly opticalLocalWorld: boolean;
  readonly env?: Readonly<{
    readonly pipeline: GPUComputePipeline;
    readonly g0: GPUBindGroup;
    readonly g1: GPUBindGroup;
  }>;
}

export type ClosureWaveConsumer = (
  pass: GPUComputePassEncoder,
  indirect: GPUBuffer,
  tileIndirectByteOffset: number
) => void;

export interface OpaqueDeferredPrepareDemand {
  /** Active local (point/spot/area) light count; omitted prepares all applicable modes. */
  readonly localLightCount?: number;
  /** Whether any active local light currently casts shadows; omitted follows profile.localShadows. */
  readonly localShadowCasters?: boolean;
  /** Whether screen-space local contact shadows are actually active (false in production FrameProgramLowering). */
  readonly hasLocalContactShadows?: boolean;
  /** Whether any active RectAreaLight casts shadows (always routed to MegaLightsV2 VNDF split-lobe). */
  readonly hasShadowedRectAreaLights?: boolean;
  readonly hasShadowedSpotCoverageRisk?: boolean;
  /** Whether any active RectAreaLight does NOT cast shadows (requires LTC inside MegaLightsV2 DetDirect). */
  readonly hasUnshadowedRectAreaLights?: boolean;
  /** Whether any active punctual (point/spot) local light exists (gates MegaLightsV2 ShadeLitStoch punctual branch). */
  readonly hasPunctualLocalLights?: boolean;
  /** A real admitted independent source closure needs the existing sampled local product. */
  readonly hasIndependentSourceClosures?: boolean;
  readonly hasAuthoredSourceRadiometry?: boolean;
  readonly authoredSourceShadowsRequired?: boolean;
  /** Count of active shadow-casting RectAreaLights (aligns MegaLightsV2 DetDirect demand with runtime encode). */
  readonly activeShadowedRectAreaLightCount?: number;
  /** Whether any authored DirectionalLight is active (evaluated by Pass 2A Direct when localLightCount === 0). */
  readonly hasDirectionalLights?: boolean;
  /** Whether any transparent/refractive shadow caster exists and CWBVH-8 inline shadows are available. */
  readonly hasTransmissiveShadowCasters?: boolean;
  readonly hasShadowedLocalSources?:boolean;
  /** Whether the scene currently has active `ambientFill` RectAreaLights (avoids compiling unused duplicate env-gi PSO). */
  readonly hasAmbientFill?: boolean;
  /** Active AO quality mode (`performance` | `fast` | `directional` | `reference`) so VBAO compiles its exact `(slices:steps)` variant once. */
  readonly aoMode?: AmbientOcclusionMode;
}

/** Last encoded sun-shadow pass inputs, exposed through `lastAuditProducts` for devtools probes only. */
export interface SunShadowProbeInputs {
  active: boolean;
  vsmFilter: "point" | "stable-pcf" | "soft-pcss";
  width: number;
  height: number;
  settings: GPUBuffer | null;
  rt2View: GPUTextureView | null;
  depthView: GPUTextureView | null;
  lightingEntries: readonly GPUBindGroupEntry[];
}

interface LocalPipelineEntry {
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly fastLayouts?: readonly GPUBindGroupLayout[];
  readonly fastPuncLayouts?: readonly GPUBindGroupLayout[];
  readonly halfLayouts?: readonly GPUBindGroupLayout[];
  readonly halfPuncLayouts?: readonly GPUBindGroupLayout[];
  readonly waveLayouts?: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
  fastPipeline?: GPUComputePipeline;
  fastPuncPipeline?: GPUComputePipeline;
  halfPipeline?: GPUComputePipeline;
  halfPuncPipeline?: GPUComputePipeline;
  wavePipeline?: GPUComputePipeline;
}

interface EnvPipelineEntry {
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly fastLayouts?: readonly GPUBindGroupLayout[];
  readonly extLayouts?: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
  fastPipeline?: GPUComputePipeline;
  extPipeline?: GPUComputePipeline;
  wavePipeline?: GPUComputePipeline;
}

const COMPUTE = GPUShaderStage.COMPUTE;
const ML_COUNTS_RESET = new Uint32Array(4 + MEGALIGHTS_V2_SORT_BINS);
const ML_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0]);
const ML_DET_EXACT_JOBS_RESET = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0]);
const ML_STOCH_TILES_RESET = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]);
const LOCAL_VSM_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0]);
const LOCAL_VSM_MASK_INDIRECT_RESET = new Uint32Array(24);
LOCAL_VSM_MASK_INDIRECT_RESET[1] = 1;
LOCAL_VSM_MASK_INDIRECT_RESET[2] = 1;

function localShadeProfileKey(profile: OpaqueDeferredLightingDescriptorProfile): string {
  return [
    Number(profile.localShadows),
    Number(profile.localContactShadows),
    Number(profile.hasRectAreaLights !== false)
  ].join("/");
}

function localProfileKey(profile: OpaqueDeferredLightingDescriptorProfile): string {
  return [
    localShadeProfileKey(profile),
    // Capture-only lighting-terms variant of the deterministic local pass (writes packed RGB diffuse/specular to local_terms_out).
    Number(profile.lightingTerms === true && profile.debugView !== true)
  ].join("/");
}

function envProfileKey(profile: OpaqueDeferredLightingDescriptorProfile): string {
  const sunShadows = profile.physicalSun && profile.sunShadows === true;
  const clouds = profile.physicalSun && profile.clouds === true;
  const hasCoat = profile.hasCoat !== false;
  const hasTranslucency = profile.hasTranslucency !== false;
  const debugView = profile.debugView === true;
  const lightingTerms = profile.lightingTerms === true && !debugView;
  return [
    Number(profile.physicalSun),
    Number(sunShadows),
    Number(clouds),
    Number(profile.globalIllumination),
    profile.ambientOcclusion === "off" ? "off" : "vbao",
    profile.reflections,
    Number(profile.reflections !== "off" && profile.reflHalfRate === true),
    Number(hasCoat),
    Number(hasTranslucency),
    Number(profile.hasIndependentSourceClosures === true),
    Number(debugView),
    Number(lightingTerms)
  ].join("/");
}

/**
 * Owns the decoupled Pass 2A (Clustered Local Lights + Local VSM) and Pass 2B
 * (Physical Sun Direct + conditional Hybrid Sun Shadow/Clouds + GI + IBL + 32-bit VBAO
 * + SSSR + HDR) compute pipelines for NativeSurface's G-Buffer-First deferred path.
 */
export class OpaqueDeferredLightingPass {
  private readonly localPipelines = new Map<string, LocalPipelineEntry>();
  private readonly localFastPipelines = new Map<string, LocalPipelineEntry>();
  private readonly localExtPipelines = new Map<string, LocalPipelineEntry>();
  private localVsmClassifyPipeline: LocalPipelineEntry | null = null;
  private localVsmDilateHPipeline: LocalPipelineEntry | null = null;
  private localVsmDilatePipeline: LocalPipelineEntry | null = null;
  private localVsmRefinePipeline: LocalPipelineEntry | null = null;
  private localVsmDenoisePipeline: LocalPipelineEntry | null = null;
  private localVsmVisBuffer: GPUBuffer | null = null;
  private localVsmVisOutBuffer: GPUBuffer | null = null;
  private localVsmTileFlagsBuffer: GPUBuffer | null = null;
  private localVsmTileFlagsHBuffer: GPUBuffer | null = null;
  private localVsmTilePenumbraMaskBuffer: GPUBuffer | null = null;
  private localVsmPenumbraTilesBuffer: GPUBuffer | null = null;
  private localVsmIndirectBuffer: GPUBuffer | null = null;
  private localVsmVisSize: [number, number] = [0, 0];
  private localExtTilesBuffer: GPUBuffer | null = null;
  private localExtIndirectBuffer: GPUBuffer | null = null;
  private localExtSize: [number, number] = [0, 0];
  private readonly megaLightsV2DetVsmVisPipelines = new Map<boolean, LocalPipelineEntry>();
  private readonly megaLightsV2DetDirectPipelines = new Map<string, LocalPipelineEntry>();
  private megaLightsV2StochTileScanPipeline: LocalPipelineEntry | null = null;
  private readonly megaLightsV2StochRayGenPipelines = new Map<string, LocalPipelineEntry>();
  private megaLightsV2TraceFinalizePipeline: LocalPipelineEntry | null = null;
  private megaLightsV2BinScatterPipeline: LocalPipelineEntry | null = null;
  private megaLightsV2LocalVsmStochPipeline: LocalPipelineEntry | null = null;
  private megaLightsV2LitFinalizePipeline: LocalPipelineEntry | null = null;
  private readonly megaLightsV2TracePipelines = new Map<string, LocalPipelineEntry>();
  private readonly megaLightsAlphaResolve = new Map<boolean,LocalPipelineEntry>();
  private readonly megaLightsV2ShadeLitStochPipelines = new Map<string, LocalPipelineEntry>();
  private readonly megaLightsV2TemporalPipelines = new Map<string, LocalPipelineEntry>();
  private megaLightsV2WideDiffusePipeline: LocalPipelineEntry | null = null;
  private megaLightsV2DetUpsamplePipeline: LocalPipelineEntry | null = null;
  private megaLightsV2ReblurPipeline: LocalPipelineEntry | null = null;
  private megaLightsV2ReblurSparsePipeline: LocalPipelineEntry | null = null;
  private megaLightsV2ReblurTermsPipeline: LocalPipelineEntry | null = null;
  private megaV2RayReqBuffer: GPUBuffer | null = null;
  private megaV2DetBuffer: GPUBuffer | null = null;
  private megaV2DetHalfBuffer: GPUBuffer | null = null;
  private megaV2DetExactJobsBuffer: GPUBuffer | null = null;
  private megaV2DetVsmVisBuffer: GPUBuffer | null = null;
  private megaV2StochTileBuffer: GPUBuffer | null = null;
  private megaV2SortedIdsBuffer: GPUBuffer | null = null;
  private megaV2LitIdsBuffer: GPUBuffer | null = null;
  private megaV2CountsBuffer: GPUBuffer | null = null;
  private megaV2IndirectBuffer: GPUBuffer | null = null;
  private megaV2HistA: GPUBuffer | null = null;
  private megaV2HistB: GPUBuffer | null = null;
  private megaV2Size: readonly [number, number] = [0, 0];
  private megaV2Compact = true;
  private megaV2Ping = 0;
  private megaV2HistoryValid = false;
  private megaV2SparsePrev = false;
  private megaV2OtherHistNeedsClear = false;
  private megaV2LastCwbvhActive = false;
  private megaV2LastTopologyRevision = -1;
  private megaV2LastIndependentSource = false;
  private megaV2LastAuthoredSource = false;
  private megaV2LastLightRevision = -1;
  private megaV2LastPreExposure = 1.0;
  private megaV2PrevJitter: readonly [number, number] = [0, 0];
  private megaV2PrevUnjitteredVp: Float32Array | null = null;
  private megaV2StaticFrames = 0;
  private megaV2FrameCounter = 0;
  private megaV2LastHasDetWork = false;
  private megaV2ParamsBuffer: GPUBuffer | null = null;
  private readonly megaV2ParamsData = new ArrayBuffer(MEGALIGHTS_V2_PARAMS_BYTES);
  private megaV2PrevPreExposureBuffer: GPUBuffer | null = null;
  private dummyPrevDepthTexture: GPUTexture | null = null;
  private dummyPrevDepthView: GPUTextureView | null = null;
  private dummyTemporalSeedViewBuffer: GPUBuffer | null = null;
  private dummyClosureCtrlBuffer: GPUBuffer | null = null;
  private dummyDepthPyramidTexture: GPUTexture | null = null;
  private dummyDepthPyramidView: GPUTextureView | null = null;
  private halfResGiPipeline: LocalPipelineEntry | null = null;
  private halfResGiTermsPipeline: LocalPipelineEntry | null = null;
  private halfGiDiffTexture: GPUTexture | null = null;
  private halfGiDiffView: GPUTextureView | null = null;
  private halfGiSpecTexture: GPUTexture | null = null;
  private halfGiSpecView: GPUTextureView | null = null;
  private halfGiMetaTexture: GPUTexture | null = null;
  private halfGiMetaView: GPUTextureView | null = null;
  private halfGiSize: readonly [number, number] = [0, 0];
  private halfGiEnvBuffer: GPUBuffer | null = null;
  private halfGiEnvSize: readonly [number, number] = [0, 0];
  private dummyGiOctTexture: GPUTexture | null = null;
  private dummyGiOctView: GPUTextureView | null = null;
  private dummyGiEnvShTexture: GPUTexture | null = null;
  private dummyGiEnvShView: GPUTextureView | null = null;
  private dummyGiProbeGeomBuffer: GPUBuffer | null = null;
  private dummyReceiverBuffers: GPUBuffer[] | null=null;
  private halfGiLinearSampler: GPUSampler | null = null;
  private readonly useF16: boolean;
  private readonly envPipelines = new Map<string, EnvPipelineEntry>();
  private readonly bindGroups = new GpuBindGroupCache();
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsData = new ArrayBuffer(32);
  private readonly paramsFloats = new Float32Array(this.paramsData, 0, 4);
  private readonly paramsUints = new Uint32Array(this.paramsData, 16, 4);
  private vbaoHalfLayout0: GPUBindGroupLayout | null = null;
  private readonly vbaoHalfPipelines = new Map<string, LocalPipelineEntry>();
  private vbaoHalfTexture: GPUTexture | null = null;
  private vbaoHalfView: GPUTextureView | null = null;
  private vbaoHalfSize: readonly [number, number] = [0, 0];
  private vbaoHalfUniformBuffer: GPUBuffer | null = null;
  private readonly vbaoHalfUniformData = new ArrayBuffer(INLINE_VBAO_HALF_UNIFORM_BYTES);
  private lastSunShadowMaskTexture: GPUTexture | null = null;
  private auditSunShadowMaskTexture: GPUTexture | null = null;
  private auditSunShadowMaskSize: readonly [number, number] = [0, 0];
  private auditSunShadowMaskFrame = -1;
  /** Capture-only lighting-term buffer & RGB local/env/sun sub-term carriers (M0 / C0 / Card B / Card E); 0 B while unarmed. */
  private lightingTermsBuffer: GPUBuffer | null = null;
  private lightingTermsExtBuffer: GPUBuffer | null = null;
  private giGapStatsBuffer: GPUBuffer | null = null;
  private envExtJobsBuffer: GPUBuffer | null = null;
  private envExtJobsSize: [number, number] = [0, 0];
  lastGiGapStats: Readonly<{
    readonly commandId: number;
    readonly unresolvedGapPixels: number;
    readonly provisionalFillPixels: number;
    readonly provisionalFillAllowed: boolean;
  }> | null = null;
  private lightingTermsInfo: { width: number; height: number; frame: number } | null = null;
  private lightingTermsFrame = 0;
  private committedEnvProfile: OpaqueDeferredLightingDescriptorProfile | null = null;
  private committedEnvKey: string | null = null;
  private committedEnvGiDemand = false;
  private localTermsTexture: GPUTexture | null = null;
  private localTermsView: GPUTextureView | null = null;
  private localTermsSize: readonly [number, number] = [0, 0];
  private neutralLocalTermsTexture: GPUTexture | null = null;
  private neutralLocalTermsView: GPUTextureView | null = null;
  /**
   * Diagnostic: references to the inputs of the last encoded sun-shadow pass (no copies, no GPU work), so a
   * devtools capture can re-evaluate the same frame's visibility decomposition. Reused object; `active` is
   * false when the last frame did not run the pass.
   */
  private readonly directDemandReceipt = {active:false,commandId:null as number|null,frameIndex:-1,
    hybrid:false,allStoch:false,revertDemandSkip:false,detProducer:false,width:0,height:0,
    demandOffsetBytes:0,demandWords:0,buffer:null as GPUBuffer|null};
  get lastDirectDemandReceipt():Readonly<typeof this.directDemandReceipt> {return this.directDemandReceipt;}
  private readonly lastSunShadowInputs: SunShadowProbeInputs = {
    active: false,
    vsmFilter: "stable-pcf",
    width: 0,
    height: 0,
    settings: null,
    rt2View: null,
    depthView: null,
    lightingEntries: []
  };
  private neutralLocalDirectTexture: GPUTexture | null = null;
  private neutralLocalDirectView: GPUTextureView | null = null;
  private ltcLutTexture: GPUTexture | null = null;
  private ltcLutEntries: readonly GPUBindGroupEntry[] | null = null;
  private localVsmCompareEntry: GPUBindGroupEntry | null = null;
  private solarLutSampler: GPUSampler | null = null;
  private readonly trackedHandles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly shaderModules = new Map<string, GPUShaderModule>();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.useF16 = device.features?.has("shader-f16") ?? false;
  }

  private trackBuffer(
    buffer: GPUBuffer,
    bytes: number,
    label: string,
    owner = "OpaqueDeferredLighting",
    category: AccountedResourceCategory = "resident"
  ): GPUBuffer {
    if (this.accounting !== undefined) {
      this.trackedHandles.set(
        buffer,
        this.accounting.created({ kind: "buffer", owner, category, bytes, label })
      );
    }
    return buffer;
  }

  private trackTexture(
    texture: GPUTexture,
    width: number,
    height: number,
    format: GPUTextureFormat,
    label: string,
    owner = "OpaqueDeferredLighting",
    category: AccountedResourceCategory = "resident",
    depthOrArrayLayers = 1
  ): GPUTexture {
    if (this.accounting !== undefined) {
      this.trackedHandles.set(
        texture,
        this.accounting.created({
          kind: "texture",
          owner,
          category,
          bytes: estimateTextureBytes({ format, width, height, depthOrArrayLayers }),
          label
        })
      );
    }
    return texture;
  }

  private releaseTracked(resource: GPUBuffer | GPUTexture | null, immediate = false): void {
    if (resource === null) {
      return;
    }
    const handle = this.trackedHandles.get(resource);
    this.trackedHandles.delete(resource);
    if (immediate) {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
      return;
    }
    if (handle !== undefined) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = () => {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
    };
    const done = this.device.queue?.onSubmittedWorkDone?.();
    if (done !== undefined) {
      void done.then(finalize, finalize);
    } else {
      finalize();
    }
  }

  /** Cold helper for deterministic tests/captures: awaits any in-flight lazy Pass 2B / Pass 2A PSO compilation. */
  async waitForPendingPipelines(): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const entry of this.envPipelines.values()) {
      if (entry.pipeline === undefined) jobs.push(entry.ready);
    }
    for (const entries of [this.localPipelines, this.localFastPipelines, this.localExtPipelines]) {
      for (const entry of entries.values()) {
        if (entry.pipeline === undefined) jobs.push(entry.ready);
      }
    }
    for (const entry of this.megaLightsV2DetDirectPipelines.values()) {
      if (entry.pipeline === undefined) {
        jobs.push(entry.ready);
      }
    }
    if (this.megaLightsV2StochTileScanPipeline !== null && this.megaLightsV2StochTileScanPipeline.pipeline === undefined) {
      jobs.push(this.megaLightsV2StochTileScanPipeline.ready);
    }
    for (const entry of this.megaLightsV2StochRayGenPipelines.values()) {
      if (entry.pipeline === undefined) {
        jobs.push(entry.ready);
      }
    }
    if (this.megaLightsV2TraceFinalizePipeline !== null && this.megaLightsV2TraceFinalizePipeline.pipeline === undefined) {
      jobs.push(this.megaLightsV2TraceFinalizePipeline.ready);
    }
    if (this.megaLightsV2LitFinalizePipeline !== null && this.megaLightsV2LitFinalizePipeline.pipeline === undefined) {
      jobs.push(this.megaLightsV2LitFinalizePipeline.ready);
    }
    for (const entry of this.megaLightsV2TracePipelines.values()) {
      if (entry.pipeline === undefined) {
        jobs.push(entry.ready);
      }
    }
    for (const entry of this.megaLightsV2ShadeLitStochPipelines.values()) {
      if (entry.pipeline === undefined) {
        jobs.push(entry.ready);
      }
    }
    for (const entry of this.megaLightsV2TemporalPipelines.values()) {
      if (entry.pipeline === undefined) {
        jobs.push(entry.ready);
      }
    }
    if (this.megaLightsV2WideDiffusePipeline !== null && this.megaLightsV2WideDiffusePipeline.pipeline === undefined) {
      jobs.push(this.megaLightsV2WideDiffusePipeline.ready);
    }
    if (this.megaLightsV2DetUpsamplePipeline !== null && this.megaLightsV2DetUpsamplePipeline.pipeline === undefined) {
      jobs.push(this.megaLightsV2DetUpsamplePipeline.ready);
    }
    if (this.megaLightsV2ReblurPipeline !== null && this.megaLightsV2ReblurPipeline.pipeline === undefined) {
      jobs.push(this.megaLightsV2ReblurPipeline.ready);
    }
    if (this.megaLightsV2ReblurSparsePipeline !== null && this.megaLightsV2ReblurSparsePipeline.pipeline === undefined) {
      jobs.push(this.megaLightsV2ReblurSparsePipeline.ready);
    }
    if (this.megaLightsV2ReblurTermsPipeline !== null && this.megaLightsV2ReblurTermsPipeline.pipeline === undefined) {
      jobs.push(this.megaLightsV2ReblurTermsPipeline.ready);
    }
    if (jobs.length > 0) {
      await Promise.allSettled(jobs);
    }
  }

  /** Retired ReSTIR Mode B reservoir memory in bytes (always strictly 0 B in Card H2 V2-H2-Ultra). */
  get restirReservoirBytes(): number {
    return 0;
  }

  /** Persistent demodulated RGB9E5 spatio-temporal history bytes for MegaLightsV2 (<= 16 B/px when active, 0 B when off). */
  get megaLightsV2HistoryBytes(): number {
    if (this.megaV2HistA === null) {
      return 0;
    }
    return this.megaV2Size[0]===0||this.megaV2Size[1]===0?0:2*megaLightsRadianceBufferBytes(this.megaV2Size[0]*this.megaV2Size[1]);
  }

  /** Cold diagnostic access to persistent half-res GI and sun-shadow textures (0 B when uncalled). */
  get lastAuditProducts(): Readonly<{
    halfGiDiff: GPUTexture | null;
    halfGiSpec: GPUTexture | null;
    halfGiMeta: GPUTexture | null;
    sunShadowMask: GPUTexture | null;
    sunShadowMaskUnaliased: boolean;
    sunShadowInputs: Readonly<SunShadowProbeInputs>;
    lightingTerms: Readonly<{ buffer: GPUBuffer; extBuffer: GPUBuffer | null; width: number; height: number; frame: number }> | null;
    megaLightsV2RayReq: GPUBuffer | null;
    directDemand:Readonly<{active:boolean;commandId:number|null;frameIndex:number;hybrid:boolean;allStoch:boolean;revertDemandSkip:boolean;detProducer:boolean;width:number;height:number;demandOffsetBytes:number;demandWords:number;buffer:GPUBuffer|null}>;
  }> {
    const hasUnaliasedCopy = this.auditSunShadowMaskTexture !== null && this.auditSunShadowMaskFrame >= 0;
    return {
      halfGiDiff: this.halfGiDiffTexture,
      halfGiSpec: this.halfGiSpecTexture,
      halfGiMeta: this.halfGiMetaTexture,
      sunShadowMask: hasUnaliasedCopy ? this.auditSunShadowMaskTexture : this.lastSunShadowMaskTexture,
      sunShadowMaskUnaliased: hasUnaliasedCopy,
      sunShadowInputs: this.lastSunShadowInputs,
      lightingTerms:
        this.lightingTermsBuffer !== null && this.lightingTermsInfo !== null
          ? { buffer: this.lightingTermsBuffer, extBuffer: this.lightingTermsExtBuffer, ...this.lightingTermsInfo }
          : null,
      megaLightsV2RayReq: this.megaV2RayReqBuffer,
      directDemand:this.directDemandReceipt
    };
  }

  get solarSampler(): GPUSampler {
    if (this.destroyed) {
      throw new Error("Opaque deferred lighting owner is destroyed");
    }
    this.solarLutSampler ??= this.device.createSampler({
      label: "Opaque deferred/solar transmittance LUT sampler",
      minFilter: "linear",
      magFilter: "linear"
    });
    return this.solarLutSampler;
  }

  private obtainShaderModule(label: string, code: string): GPUShaderModule {
    let mod = this.shaderModules.get(code);
    if (mod === undefined) {
      mod = this.device.createShaderModule({ label, code });
      this.shaderModules.set(code, mod);
    }
    return mod;
  }

  private compileComputePipeline(
    label: string,
    layouts: readonly GPUBindGroupLayout[],
    source: string,
    priority: PipelineCompilationPriority,
    constants?: Record<string, GPUPipelineConstantValue>
  ): Promise<GPUComputePipeline> {
    return PipelineCompilationQueue.forDevice(this.device).run(
      async () => {
        const module = this.obtainShaderModule(label, source);
        const layout = this.device.createPipelineLayout({ bindGroupLayouts: [...layouts] });
        return await this.device.createComputePipelineAsync({
          label,
          layout,
          compute: constants ? { module, entryPoint: "main", constants } : { module, entryPoint: "main" }
        });
      },
      label,
      priority
    );
  }

  prepare(
    profile: OpaqueDeferredLightingDescriptorProfile,
    demand?: OpaqueDeferredPrepareDemand
  ): Promise<void> {
    if (this.destroyed) {
      throw new Error("Opaque deferred lighting owner is destroyed");
    }
    const primaryEnvProfile: OpaqueDeferredLightingDescriptorProfile = {
      ...profile,
      ambientFill: false,
      hasIndependentSourceClosures: demand?.hasIndependentSourceClosures ?? profile.hasIndependentSourceClosures,
      hasAuthoredSourceRadiometry: demand?.hasAuthoredSourceRadiometry ?? profile.hasAuthoredSourceRadiometry
    };
    const jobs: Promise<void>[] = [this.prepareEnv(primaryEnvProfile, PipelineCompilationPriority.Material)];
    if (profile.ambientOcclusion !== "off") {
      const revertVbao = captureAmortizationOff("revert.m3-vbao-fixes");
      const vbaoProfile =
        demand?.aoMode !== undefined
          ? AO_PROFILES[demand.aoMode]
          : profile.ambientOcclusion === "directional"
            ? AO_PROFILES.directional
            : AO_PROFILES.fast;
      const vbaoSlices = revertVbao ? INLINE_VBAO_SLICES : vbaoProfile.slices;
      const vbaoSteps = revertVbao ? INLINE_VBAO_STEPS_PER_SIDE : vbaoProfile.steps;
      jobs.push(this.prepareVbaoHalf(PipelineCompilationPriority.Material, vbaoSlices, vbaoSteps, revertVbao));
    }
    if (profile.globalIllumination) {
      jobs.push(this.prepareHalfResGi(PipelineCompilationPriority.Material));
      // Prewarm the steady-state GI env variant with ambientOcclusion: "off" (when VBAO is unconsumed)
      // so steady GI frames drop wg_vbao_half[36] LDS + 14 VGPRs with zero async compile wait.
      if (profile.ambientOcclusion !== "off") {
        jobs.push(
          this.prepareEnv(
            { ...primaryEnvProfile, ambientOcclusion: "off" },
            PipelineCompilationPriority.Material
          )
        );
      }
      // Prewarm the non-GI env variant so GI warmup frames never miss.
      jobs.push(
        this.prepareEnv(
          { ...primaryEnvProfile, globalIllumination: false },
          PipelineCompilationPriority.Material
        )
      );
    }

    if (profile.localLights) {
      const knownCount = demand?.localLightCount;
      const noContact = profile.localContactShadows ? { ...profile, localContactShadows: false } : profile;
      const compactSort = !captureAmortizationOff("revert.m2-megalights-roofline");
      if (knownCount === undefined) {
        jobs.push(
          this.prepareLocal(profile, PipelineCompilationPriority.Material),
          this.prepareLocal({ ...noContact, hasRectAreaLights: false }, PipelineCompilationPriority.Material),
          this.prepareMegaLightsV2StochRayGen(compactSort, PipelineCompilationPriority.Material),
          this.prepareMegaLightsV2Trace(false, compactSort, false, PipelineCompilationPriority.Material),
          ...(this.canUseInlineShadowCwbvh()
            ? [this.prepareMegaLightsV2Trace(true, compactSort, false, PipelineCompilationPriority.Material)]
            : []),
          this.prepareMegaLightsV2ShadeLitStoch(compactSort, true, true, PipelineCompilationPriority.Material),
          this.prepareMegaLightsV2ShadeLitStoch(compactSort, false, true, PipelineCompilationPriority.Material),
          this.prepareMegaLightsV2Temporal(false, PipelineCompilationPriority.Material),
          this.prepareMegaLightsV2Temporal(true, PipelineCompilationPriority.Material),
          this.prepareMegaLightsV2Reblur(PipelineCompilationPriority.Material)
        );
        if (compactSort) {
          jobs.push(
            this.prepareMegaLightsV2TraceFinalize(PipelineCompilationPriority.Material),
            this.prepareMegaLightsV2BinScatter(PipelineCompilationPriority.Material),
            this.prepareMegaLightsV2LitFinalize(PipelineCompilationPriority.Material),
          );
        }
        if (profile.localContactShadows) {
          jobs.push(this.prepareLocal(noContact, PipelineCompilationPriority.Material));
        }
        if (profile.localShadows) {
          jobs.push(
            this.prepareLocalVsmMask(PipelineCompilationPriority.Material),
            this.prepareLocalFast(true, false, PipelineCompilationPriority.Material),
            this.prepareLocalExt({ ...noContact, localShadows: true, hasRectAreaLights: false }, PipelineCompilationPriority.Material),
            this.prepareLocal({ ...noContact, localShadows: false, hasRectAreaLights: false }, PipelineCompilationPriority.Material)
          );
        }
      } else {
        const hasLocalShadows = profile.localShadows && (demand?.localShadowCasters ?? true);
        const hasTransmissive =
          hasLocalShadows && this.canUseInlineShadowCwbvh() && demand?.hasTransmissiveShadowCasters === true;
        const hasShadowedRect = demand?.hasShadowedRectAreaLights === true;
        const hasRect = hasShadowedRect || demand?.hasUnshadowedRectAreaLights === true;
        const hasDetRect = hasRect;
        const hasPunctualLights = demand?.hasPunctualLocalLights ?? true;
        const routing = selectLocalLightRouting({
          localLightCount: knownCount,
          hasDirectionalLights: demand?.hasDirectionalLights === true,
          hasShadowedRectAreaLights: hasShadowedRect,
          hasShadowedSpotCoverageRisk: demand?.hasShadowedSpotCoverageRisk,
          hasLocalShadows,
          hasShadowedLocalSources:demand?.hasShadowedLocalSources ?? demand?.localShadowCasters,
          hasTransmissiveShadowCasters: hasTransmissive,
          hasIndependentSourceClosures: demand?.hasIndependentSourceClosures,
          hasAuthoredSourceRadiometry: demand?.hasAuthoredSourceRadiometry ?? profile.hasAuthoredSourceRadiometry
        });
        if (routing === "megaLightsV2") {
          const hasAuthoredRect = (demand?.hasAuthoredSourceRadiometry ?? profile.hasAuthoredSourceRadiometry) === true;
          const hasIndependent = (demand?.hasIndependentSourceClosures ?? profile.hasIndependentSourceClosures) === true;
          const hasDetWork =
            (hasLocalShadows && (hasPunctualLights || hasShadowedRect)) ||
            demand?.hasDirectionalLights === true ||
            demand?.hasUnshadowedRectAreaLights === true;
          const canSparseStoch =
            compactSort &&
            hasDetWork &&
            (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 10;
          jobs.push(
            ...(hasDetWork && hasLocalShadows
              ? [this.prepareMegaLightsV2DetVsmVis(hasShadowedRect, PipelineCompilationPriority.Material)]
              : []),
            ...(hasDetWork
              ? [this.prepareMegaLightsV2DetDirect(hasLocalShadows, hasDetRect, hasShadowedRect, hasAuthoredRect, hasIndependent, demand?.hasDirectionalLights === true, hasPunctualLights, PipelineCompilationPriority.Material)]
              : []),
            ...(canSparseStoch
              ? [this.prepareMegaLightsV2StochTileScan(PipelineCompilationPriority.Material)]
              : []),
            this.prepareMegaLightsV2StochRayGen(compactSort, PipelineCompilationPriority.Material, canSparseStoch),
            this.prepareMegaLightsV2Trace(false, compactSort, false, PipelineCompilationPriority.Material),
            ...(hasTransmissive
              ? [this.prepareMegaLightsV2Trace(true, compactSort, false, PipelineCompilationPriority.Material)]
              : []),
            this.prepareMegaLightsV2ShadeLitStoch(
              compactSort,
              hasRect,
              hasPunctualLights,
              PipelineCompilationPriority.Material
            ),
            this.prepareMegaLightsV2Temporal(false, PipelineCompilationPriority.Material, canSparseStoch),
            ...(compactSort ? [this.prepareMegaLightsV2Temporal(true, PipelineCompilationPriority.Material, canSparseStoch)] : []),
            this.prepareMegaLightsV2WideDiffuse(PipelineCompilationPriority.Material),
            this.prepareMegaLightsV2Reblur(PipelineCompilationPriority.Material),
            ...(canSparseStoch
              ? [
                  this.prepareMegaLightsV2DetUpsample(PipelineCompilationPriority.Material),
                  this.prepareMegaLightsV2Reblur(PipelineCompilationPriority.Material, false, true)
                ]
              : [])
          );
          if (compactSort) {
            jobs.push(
              this.prepareMegaLightsV2TraceFinalize(PipelineCompilationPriority.Material),
              this.prepareMegaLightsV2BinScatter(PipelineCompilationPriority.Material),
              this.prepareMegaLightsV2LitFinalize(PipelineCompilationPriority.Material)
            );
          }
          if (compactSort && hasLocalShadows && hasPunctualLights) {
            jobs.push(this.prepareMegaLightsV2LocalVsmStoch(PipelineCompilationPriority.Material));
          }
        }
        if (routing === "direct" || (hasTransmissive && knownCount <= 8 && demand?.hasShadowedRectAreaLights !== true)) {
          jobs.push(
            this.prepareLocal(
              { ...noContact, localShadows: hasLocalShadows, hasRectAreaLights: hasRect },
              PipelineCompilationPriority.Material
            )
          );
          if (hasLocalShadows && profile.localContactShadows && demand?.hasLocalContactShadows === true) {
            jobs.push(
              this.prepareLocal(
                { ...profile, localShadows: true, hasRectAreaLights: hasRect },
                PipelineCompilationPriority.Material
              )
            );
          }
          if (routing === "direct" && profile.lightingTerms !== true) {
            const directProfile = { ...noContact, localShadows: hasLocalShadows, hasRectAreaLights: hasRect };
            jobs.push(
              this.prepareLocalFast(hasLocalShadows, false, PipelineCompilationPriority.Material, hasRect ? directProfile : undefined),
              this.prepareLocalExt(directProfile, PipelineCompilationPriority.Material)
            );
            if (hasLocalShadows && profile.localContactShadows && demand?.hasLocalContactShadows === true) {
              const contactProfile = { ...profile, localShadows: true, hasRectAreaLights: hasRect };
              jobs.push(
                this.prepareLocalFast(true, true, PipelineCompilationPriority.Material, hasRect ? contactProfile : undefined),
                this.prepareLocalExt(contactProfile, PipelineCompilationPriority.Material)
              );
            }
          }
          if (hasLocalShadows) {
            jobs.push(this.prepareLocalVsmMask(PipelineCompilationPriority.Material));
            if (routing !== "direct" && !hasRect) jobs.push(
              this.prepareLocalFast(true, false, PipelineCompilationPriority.Material),
              this.prepareLocalExt({ ...noContact, localShadows: true, hasRectAreaLights: false }, PipelineCompilationPriority.Material)
            );
          }
        }
      }
    }
    return Promise.all(jobs).then(() => undefined);
  }

  private prepareLocalVsmMask(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const jobs: Promise<void>[] = [];
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    if (this.localVsmClassifyPipeline === null) {
      const g0Layout = this.device.createBindGroupLayout({
        entries: [uniform(0), texture(1, "depth"), texture(2, "uint"), rw(3), rw(4), rw(5)]
      });
      const g1Layout = this.device.createBindGroupLayout({
        entries: [
          read(0),
          uniform(1),
          read(2),
          read(3),
          uniform(4),
          uniform(9),
          texture(10, "depth"),
          {
            binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING,
            visibility: COMPUTE,
            sampler: { type: "comparison" as const }
          }
        ]
      });
      const layouts = [g0Layout, g1Layout];
      const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
      const ready = this.compileComputePipeline(
        "Opaque deferred local-vsm-classify",
        layouts,
        opaqueDeferredLocalVsmClassifyWgsl(),
        priority
      )
        .then((pipeline) => {
          entry.pipeline = pipeline;
        })
        .catch((error) => {
          if (this.localVsmClassifyPipeline === entry) {
            this.localVsmClassifyPipeline = null;
          }
          throw error;
        });
      Object.assign(entry, { ready });
      this.localVsmClassifyPipeline = entry;
      jobs.push(ready);
    } else {
      jobs.push(this.localVsmClassifyPipeline.ready);
    }
    if (this.localVsmDilateHPipeline === null) {
      const g0Layout = this.device.createBindGroupLayout({
        entries: [uniform(0), read(1), rw(2), read(3)]
      });
      const layouts = [g0Layout];
      const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
      const ready = this.compileComputePipeline(
        "Opaque deferred local-vsm-dilate-h",
        layouts,
        opaqueDeferredLocalVsmDilateHWgsl(),
        priority
      )
        .then((pipeline) => {
          entry.pipeline = pipeline;
        })
        .catch((error) => {
          if (this.localVsmDilateHPipeline === entry) {
            this.localVsmDilateHPipeline = null;
          }
          throw error;
        });
      Object.assign(entry, { ready });
      this.localVsmDilateHPipeline = entry;
      jobs.push(ready);
    } else {
      jobs.push(this.localVsmDilateHPipeline.ready);
    }
    if (this.localVsmDilatePipeline === null) {
      const g0Layout = this.device.createBindGroupLayout({
        entries: [uniform(0), read(1), read(2), rw(3), rw(4), rw(5)]
      });
      const layouts = [g0Layout];
      const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
      const ready = this.compileComputePipeline(
        "Opaque deferred local-vsm-dilate",
        layouts,
        opaqueDeferredLocalVsmDilateWgsl(),
        priority
      )
        .then((pipeline) => {
          entry.pipeline = pipeline;
        })
        .catch((error) => {
          if (this.localVsmDilatePipeline === entry) {
            this.localVsmDilatePipeline = null;
          }
          throw error;
        });
      Object.assign(entry, { ready });
      this.localVsmDilatePipeline = entry;
      jobs.push(ready);
    } else {
      jobs.push(this.localVsmDilatePipeline.ready);
    }
    if (this.localVsmRefinePipeline === null) {
      const g0Layout = this.device.createBindGroupLayout({
        entries: [uniform(0), texture(1, "depth"), texture(2, "uint"), rw(3), read(4)]
      });
      const g1Layout = this.device.createBindGroupLayout({
        entries: [
          read(0),
          read(2),
          uniform(4),
          uniform(9),
          texture(10, "depth"),
          {
            binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING,
            visibility: COMPUTE,
            sampler: { type: "comparison" as const }
          }
        ]
      });
      const layouts = [g0Layout, g1Layout];
      const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
      const ready = this.compileComputePipeline(
        "Opaque deferred local-vsm-refine",
        layouts,
        opaqueDeferredLocalVsmRefineWgsl(),
        priority
      )
        .then((pipeline) => {
          entry.pipeline = pipeline;
        })
        .catch((error) => {
          if (this.localVsmRefinePipeline === entry) {
            this.localVsmRefinePipeline = null;
          }
          throw error;
        });
      Object.assign(entry, { ready });
      this.localVsmRefinePipeline = entry;
      jobs.push(ready);
    } else {
      jobs.push(this.localVsmRefinePipeline.ready);
    }
    if (this.localVsmDenoisePipeline === null) {
      const g0Layout = this.device.createBindGroupLayout({
        entries: [uniform(0), texture(1, "depth"), texture(2, "uint"), read(3), rw(4), read(5), read(6)]
      });
      const layouts = [g0Layout];
      const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
      const ready = this.compileComputePipeline(
        "Opaque deferred local-vsm-denoise",
        layouts,
        opaqueDeferredLocalVsmDenoiseWgsl(),
        priority
      )
        .then((pipeline) => {
          entry.pipeline = pipeline;
        })
        .catch((error) => {
          if (this.localVsmDenoisePipeline === entry) {
            this.localVsmDenoisePipeline = null;
          }
          throw error;
        });
      Object.assign(entry, { ready });
      this.localVsmDenoisePipeline = entry;
      jobs.push(ready);
    } else {
      jobs.push(this.localVsmDenoisePipeline.ready);
    }
    return Promise.all(jobs).then(() => undefined);
  }

  private getReadyLocalVsmMaskOrKickAsync(): {
    readonly classify: LocalPipelineEntry;
    readonly dilateH: LocalPipelineEntry;
    readonly dilate: LocalPipelineEntry;
    readonly refine: LocalPipelineEntry;
    readonly denoise: LocalPipelineEntry;
  } | null {
    const classify = this.localVsmClassifyPipeline;
    const dilateH = this.localVsmDilateHPipeline;
    const dilate = this.localVsmDilatePipeline;
    const refine = this.localVsmRefinePipeline;
    const denoise = this.localVsmDenoisePipeline;
    if (
      classify !== null &&
      classify.pipeline !== undefined &&
      dilateH !== null &&
      dilateH.pipeline !== undefined &&
      dilate !== null &&
      dilate.pipeline !== undefined &&
      refine !== null &&
      refine.pipeline !== undefined &&
      denoise !== null &&
      denoise.pipeline !== undefined
    ) {
      return { classify, dilateH, dilate, refine, denoise };
    }
    void this.prepareLocalVsmMask(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private ensureLocalVsmVisResources(width: number, height: number): {
    readonly visBuffer: GPUBuffer;
    readonly visOutBuffer: GPUBuffer;
    readonly tileFlagsBuffer: GPUBuffer;
    readonly tileFlagsHBuffer: GPUBuffer;
    readonly tilePenumbraMaskBuffer: GPUBuffer;
    readonly penumbraTilesBuffer: GPUBuffer;
    readonly indirectBuffer: GPUBuffer;
  } {
    if (
      this.localVsmVisBuffer !== null &&
      this.localVsmVisOutBuffer !== null &&
      this.localVsmTileFlagsBuffer !== null &&
      this.localVsmTileFlagsHBuffer !== null &&
      this.localVsmTilePenumbraMaskBuffer !== null &&
      this.localVsmPenumbraTilesBuffer !== null &&
      this.localVsmIndirectBuffer !== null &&
      this.localVsmVisSize[0] === width &&
      this.localVsmVisSize[1] === height
    ) {
      return {
        visBuffer: this.localVsmVisBuffer,
        visOutBuffer: this.localVsmVisOutBuffer,
        tileFlagsBuffer: this.localVsmTileFlagsBuffer,
        tileFlagsHBuffer: this.localVsmTileFlagsHBuffer,
        tilePenumbraMaskBuffer: this.localVsmTilePenumbraMaskBuffer,
        penumbraTilesBuffer: this.localVsmPenumbraTilesBuffer,
        indirectBuffer: this.localVsmIndirectBuffer
      };
    }
    this.destroyLocalVsmVisBuffer();
    // Existing two visibility words per pixel plus one packed validity byte per pixel.
    const visBytes = Math.max(12, width * height * 8 + Math.ceil(width * height / 4) * 4);
    const tileCount = Math.ceil(width / 8) * Math.ceil(height / 8);
    const tileFlagsBytes = Math.max(4, tileCount * 4);
    const penumbraBytes = Math.max(8, tileCount * 8 * 8);
    this.localVsmVisBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local VSM visibility mask raw",
        size: visBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      }),
      visBytes,
      "Opaque deferred/local VSM visibility mask raw",
      "LocalVSM",
      "work-cache"
    );
    this.localVsmVisOutBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local VSM visibility mask",
        size: visBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      }),
      visBytes,
      "Opaque deferred/local VSM visibility mask",
      "LocalVSM",
      "work-cache"
    );
    this.localVsmTileFlagsBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local VSM tile flags",
        size: tileFlagsBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      tileFlagsBytes,
      "Opaque deferred/local VSM tile flags",
      "LocalVSM",
      "work-cache"
    );
    this.localVsmTileFlagsHBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local VSM tile flags H",
        size: tileFlagsBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      tileFlagsBytes,
      "Opaque deferred/local VSM tile flags H",
      "LocalVSM",
      "work-cache"
    );
    this.localVsmTilePenumbraMaskBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local VSM tile penumbra mask",
        size: tileFlagsBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      tileFlagsBytes,
      "Opaque deferred/local VSM tile penumbra mask",
      "LocalVSM",
      "work-cache"
    );
    this.localVsmPenumbraTilesBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local VSM penumbra tile queue",
        size: penumbraBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      penumbraBytes,
      "Opaque deferred/local VSM penumbra tile queue",
      "LocalVSM",
      "work-cache"
    );
    this.localVsmIndirectBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local VSM indirect dispatch",
        size: 96,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      }),
      96,
      "Opaque deferred/local VSM indirect dispatch",
      "LocalVSM",
      "work-cache"
    );
    this.localVsmVisSize = [width, height];
    this.bindGroups.clear();
    return {
      visBuffer: this.localVsmVisBuffer,
      visOutBuffer: this.localVsmVisOutBuffer,
      tileFlagsBuffer: this.localVsmTileFlagsBuffer,
      tileFlagsHBuffer: this.localVsmTileFlagsHBuffer,
      tilePenumbraMaskBuffer: this.localVsmTilePenumbraMaskBuffer,
      penumbraTilesBuffer: this.localVsmPenumbraTilesBuffer,
      indirectBuffer: this.localVsmIndirectBuffer
    };
  }

  private destroyLocalVsmVisBuffer(immediate = false): void {
    const hadAny =
      this.localVsmVisBuffer !== null ||
      this.localVsmVisOutBuffer !== null ||
      this.localVsmTileFlagsBuffer !== null ||
      this.localVsmTileFlagsHBuffer !== null ||
      this.localVsmTilePenumbraMaskBuffer !== null ||
      this.localVsmPenumbraTilesBuffer !== null ||
      this.localVsmIndirectBuffer !== null;
    if (hadAny) {
      this.releaseTracked(this.localVsmVisBuffer, immediate);
      this.releaseTracked(this.localVsmVisOutBuffer, immediate);
      this.releaseTracked(this.localVsmTileFlagsBuffer, immediate);
      this.releaseTracked(this.localVsmTileFlagsHBuffer, immediate);
      this.releaseTracked(this.localVsmTilePenumbraMaskBuffer, immediate);
      this.releaseTracked(this.localVsmPenumbraTilesBuffer, immediate);
      this.releaseTracked(this.localVsmIndirectBuffer, immediate);
      this.localVsmVisBuffer = null;
      this.localVsmVisOutBuffer = null;
      this.localVsmTileFlagsBuffer = null;
      this.localVsmTileFlagsHBuffer = null;
      this.localVsmTilePenumbraMaskBuffer = null;
      this.localVsmPenumbraTilesBuffer = null;
      this.localVsmIndirectBuffer = null;
      this.localVsmVisSize = [0, 0];
      this.bindGroups.clear();
    }
  }

  private ensureLocalExtResources(width: number, height: number): {
    readonly tilesBuffer: GPUBuffer;
    readonly indirectBuffer: GPUBuffer;
  } {
    if (
      this.localExtTilesBuffer !== null &&
      this.localExtIndirectBuffer !== null &&
      this.localExtSize[0] === width &&
      this.localExtSize[1] === height
    ) {
      return { tilesBuffer: this.localExtTilesBuffer, indirectBuffer: this.localExtIndirectBuffer };
    }
    this.destroyLocalExtResources();
    // Packed (tile, true receiver mask lo, hi) job, one bounded job per 8x8 tile.
    const tilesBytes = Math.max(12, Math.ceil(width / 8) * Math.ceil(height / 8) * 12);
    this.localExtTilesBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local ext closure tiles",
        size: tilesBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      tilesBytes,
      "Opaque deferred/local ext closure tiles",
      "LocalLights",
      "work-cache"
    );
    this.localExtIndirectBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local ext closure indirect",
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      }),
      16,
      "Opaque deferred/local ext closure indirect",
      "LocalLights",
      "work-cache"
    );
    this.localExtSize = [width, height];
    this.bindGroups.clear();
    return { tilesBuffer: this.localExtTilesBuffer, indirectBuffer: this.localExtIndirectBuffer };
  }

  private destroyLocalExtResources(immediate = false): void {
    if (this.localExtTilesBuffer !== null || this.localExtIndirectBuffer !== null) {
      this.releaseTracked(this.localExtTilesBuffer, immediate);
      this.releaseTracked(this.localExtIndirectBuffer, immediate);
      this.localExtTilesBuffer = null;
      this.localExtIndirectBuffer = null;
      this.localExtSize = [0, 0];
      this.bindGroups.clear();
    }
  }

  private prepareLocalFast(
    localShadows: boolean,
    localContactShadows: boolean,
    priority = PipelineCompilationPriority.Normal,
    rectProfile?: OpaqueDeferredLightingDescriptorProfile
  ): Promise<void> {
    const hasRect = rectProfile !== undefined;
    const key = `${Number(localShadows)}/${Number(localContactShadows)}/${Number(hasRect)}`;
    const existing = this.localFastPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "read-only-storage" } });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "storage" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        uniform(0),
        texture(1, "unfilterable-float"),
        texture(2, "depth"),
        { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        texture(4, "unfilterable-float"),
        texture(5, "uint"),
        read(6),
        ...(localShadows ? [read(8)] : []),
        rw(9),
        rw(10),
        read(11)
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      entries: [
        read(0),
        uniform(1),
        read(2),
        read(3),
        uniform(4),
        uniform(9),
        ...(hasRect ? [
          { binding: NATIVE_LTC_LUT_BINDING, visibility: COMPUTE, texture: { sampleType: "float" as const, viewDimension: "2d-array" as const } },
          { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, visibility: COMPUTE, sampler: { type: "filtering" as const } }
        ] : []),
        ...(localContactShadows
          ? [{ binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } }]
          : [])
      ]
    });
    const layouts = [g0Layout, g1Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred local-fast/${key}`,
      layouts,
      hasRect ? opaqueDeferredLocalRectFastWgsl({ ...rectProfile!, localShadows, localContactShadows, hasRectAreaLights: true, lightingTerms: false }) : opaqueDeferredLocalLightFastWgsl(localShadows, localContactShadows),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localFastPipelines.get(key) === entry) {
          this.localFastPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localFastPipelines.set(key, entry);
    return ready;
  }

  private getReadyLocalFastOrKickAsync(localShadows: boolean, localContactShadows: boolean, rectProfile?: OpaqueDeferredLightingDescriptorProfile): LocalPipelineEntry | null {
    const key = `${Number(localShadows)}/${Number(localContactShadows)}/${Number(rectProfile !== undefined)}`;
    const existing = this.localFastPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareLocalFast(localShadows, localContactShadows, PipelineCompilationPriority.Material, rectProfile).catch(() => undefined);
    return null;
  }

  private prepareLocalExt(
    profile: OpaqueDeferredLightingDescriptorProfile,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const p: OpaqueDeferredLightingDescriptorProfile = { ...profile, lightingTerms: false };
    const key = localProfileKey(p);
    const existing = this.localExtPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "read-only-storage" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        uniform(0),
        texture(1, "unfilterable-float"),
        texture(2, "depth"),
        { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        texture(4, "unfilterable-float"),
        texture(5, "uint"),
        read(6),
        ...(p.localShadows ? [read(8)] : []),
        read(9), read(10)
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      entries: [
        read(0),
        uniform(1),
        read(2),
        read(3),
        uniform(4),
        uniform(9),
        ...(p.hasRectAreaLights !== false ? [
          { binding: NATIVE_LTC_LUT_BINDING, visibility: COMPUTE, texture: { sampleType: "float" as const, viewDimension: "2d-array" as const } },
          { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, visibility: COMPUTE, sampler: { type: "filtering" as const } }
        ] : []),
        ...(p.localContactShadows
          ? [{ binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } }]
          : [])
      ]
    });
    const layouts = [g0Layout, g1Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred local-ext/${key}`,
      layouts,
      opaqueDeferredLocalLightExtWgsl(p),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localExtPipelines.get(key) === entry) {
          this.localExtPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localExtPipelines.set(key, entry);
    return ready;
  }

  private getReadyLocalExtOrKickAsync(profile: OpaqueDeferredLightingDescriptorProfile): LocalPipelineEntry | null {
    const p: OpaqueDeferredLightingDescriptorProfile = { ...profile, lightingTerms: false };
    const key = localProfileKey(p);
    const existing = this.localExtPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareLocalExt(p, PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private prepareLocal(
    profile: OpaqueDeferredLightingDescriptorProfile,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = localProfileKey(profile);
    const existing = this.localPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const { layouts, source } = this.buildLocalResources(profile);
    const entry: LocalPipelineEntry = {
      layouts,
      ready: Promise.resolve()
    };
    const ready = Promise.all([
      this.compileComputePipeline(
        `Opaque deferred local/${key}`,
        layouts,
        source,
        priority,
        { CLOSURE_WAVE_SPILL: 0 }
      ),
      this.compileComputePipeline(
        `Opaque deferred local/${key} (wave spill)`,
        layouts,
        source,
        priority,
        { CLOSURE_WAVE_SPILL: 1 }
      )
    ])
      .then(([pipeline, wavePipeline]) => {
        entry.pipeline = pipeline;
        entry.wavePipeline = wavePipeline;
      })
      .catch((error) => {
        if (this.localPipelines.get(key) === entry) {
          this.localPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localPipelines.set(key, entry);
    return ready;
  }

  private prepareMegaLightsV2DetVsmVis(
    hasShadowedRect = true,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const existing = this.megaLightsV2DetVsmVisPipelines.get(hasShadowedRect);
    if (existing !== undefined) {
      return existing.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const layouts = [
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/DetVsmVis/g0",
        entries: [uniform(0), texture(1, "depth"), texture(2, "uint"), uniform(3), rw(4), read(11)]
      }),
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/DetVsmVis/g1",
        entries: [
          read(0),
          uniform(1),
          read(2),
          read(3),
          uniform(4),
          uniform(9),
          texture(10, "depth"),
          {
            binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING,
            visibility: COMPUTE,
            sampler: { type: "comparison" }
          }
        ]
      })
    ];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred MegaLightsV2 DetVsmVis/${Number(hasShadowedRect)}`,
      layouts,
      megaLightsV2DetVsmVisWgsl(hasShadowedRect),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2DetVsmVisPipelines.get(hasShadowedRect) === entry) {
          this.megaLightsV2DetVsmVisPipelines.delete(hasShadowedRect);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2DetVsmVisPipelines.set(hasShadowedRect, entry);
    return ready;
  }

  private getReadyMegaLightsV2DetVsmVisOrKickAsync(hasShadowedRect = true): LocalPipelineEntry | null {
    const existing = this.megaLightsV2DetVsmVisPipelines.get(hasShadowedRect);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareMegaLightsV2DetVsmVis(hasShadowedRect, PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private prepareMegaLightsV2DetDirect(
    localShadows: boolean,
    hasDetRect: boolean,
    hasShadowedRect = true,
    hasAuthoredRect = true,
    hasIndependent = false,
    hasDirectionalLights = false,
    hasPunctualLights = true,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = `${Number(localShadows)}/${Number(hasDetRect)}/${Number(hasShadowedRect)}/${Number(hasAuthoredRect)}/${Number(hasIndependent)}/${Number(hasDirectionalLights)}/${Number(hasPunctualLights)}`;
    const existing = this.megaLightsV2DetDirectPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const {
      layouts,
      fastLayouts,
      fastPuncLayouts,
      halfLayouts,
      halfPuncLayouts,
      waveLayouts,
      source,
      fastSource,
      fastPuncSource,
      halfSource,
      halfPuncSource,
      waveSource
    } = this.buildMegaLightsV2DetDirectResources(
      localShadows,
      hasDetRect,
      hasShadowedRect,
      hasAuthoredRect,
      hasIndependent,
      hasDirectionalLights,
      hasPunctualLights
    );
    const entry: LocalPipelineEntry = {
      layouts,
      fastLayouts,
      fastPuncLayouts,
      halfLayouts,
      halfPuncLayouts,
      waveLayouts,
      ready: Promise.resolve()
    };
    const ready = Promise.all([
      this.compileComputePipeline(`Opaque deferred MegaLightsV2 DetDirectRefine/${key}`, fastLayouts, fastSource, priority),
      this.compileComputePipeline(`Opaque deferred MegaLightsV2 DetDirectExt/${key}`, layouts, source, priority),
      this.compileComputePipeline(
        `Opaque deferred MegaLightsV2 DetDirect wave/${key}`, waveLayouts, waveSource, priority, { CLOSURE_WAVE_SPILL: 1 }
      ),
      ...(fastPuncSource !== undefined && fastPuncLayouts !== undefined
        ? [this.compileComputePipeline(`Opaque deferred MegaLightsV2 DetDirectRefinePunc/${key}`, fastPuncLayouts, fastPuncSource, priority)]
        : [Promise.resolve(undefined)]),
      this.compileComputePipeline(`Opaque deferred MegaLightsV2 DetDirectHalf/${key}`, halfLayouts, halfSource, priority),
      ...(halfPuncSource !== undefined && halfPuncLayouts !== undefined
        ? [this.compileComputePipeline(`Opaque deferred MegaLightsV2 DetDirectHalfPunc/${key}`, halfPuncLayouts, halfPuncSource, priority)]
        : [Promise.resolve(undefined)])
    ])
      .then(([fastPipeline, pipeline, wavePipeline, fastPuncPipeline, halfPipeline, halfPuncPipeline]) => {
        entry.fastPipeline = fastPipeline;
        entry.pipeline = pipeline;
        entry.wavePipeline = wavePipeline;
        entry.fastPuncPipeline = fastPuncPipeline;
        entry.halfPipeline = halfPipeline;
        entry.halfPuncPipeline = halfPuncPipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2DetDirectPipelines.get(key) === entry) {
          this.megaLightsV2DetDirectPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2DetDirectPipelines.set(key, entry);
    return ready;
  }

  private prepareMegaLightsV2StochTileScan(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.megaLightsV2StochTileScanPipeline !== null) {
      return this.megaLightsV2StochTileScanPipeline.ready;
    }
    const layouts = [
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/StochTileScan/g0",
        entries: [
          { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
          { binding: 1, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } }
        ]
      })
    ];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred MegaLightsV2 StochTileScan",
      layouts,
      megaLightsV2StochTileScanWgsl(),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2StochTileScanPipeline === entry) {
          this.megaLightsV2StochTileScanPipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2StochTileScanPipeline = entry;
    return ready;
  }

  private prepareMegaLightsV2StochRayGen(
    compactSort = true,
    priority = PipelineCompilationPriority.Normal,
    sparseTile = false
  ): Promise<void> {
    const key = `${Number(compactSort)}/${Number(sparseTile)}`;
    const existing = this.megaLightsV2StochRayGenPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const { layouts, source } = this.buildMegaLightsV2StochRayGenResources(compactSort, sparseTile);
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred MegaLightsV2 StochRayGen/${key}`,
      layouts,
      source,
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2StochRayGenPipelines.get(key) === entry) {
          this.megaLightsV2StochRayGenPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2StochRayGenPipelines.set(key, entry);
    return ready;
  }

  private prepareMegaLightsV2TraceFinalize(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.megaLightsV2TraceFinalizePipeline !== null) {
      return this.megaLightsV2TraceFinalizePipeline.ready;
    }
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const layouts = [
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/TraceFinalize/g0",
        entries: [rw(0), rw(1)]
      })
    ];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred MegaLightsV2 TraceIndirectFinalize",
      layouts,
      megaLightsV2TraceIndirectFinalizeWgsl(),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2TraceFinalizePipeline === entry) {
          this.megaLightsV2TraceFinalizePipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2TraceFinalizePipeline = entry;
    return ready;
  }

  private prepareMegaLightsV2BinScatter(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.megaLightsV2BinScatterPipeline !== null) {
      return this.megaLightsV2BinScatterPipeline.ready;
    }
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const layouts = [
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/BinScatter/g0",
        entries: [read(0), rw(1)]
      })
    ];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred MegaLightsV2 BinScatter",
      layouts,
      megaLightsV2BinScatterWgsl(),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2BinScatterPipeline === entry) {
          this.megaLightsV2BinScatterPipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2BinScatterPipeline = entry;
    return ready;
  }

  private prepareMegaLightsV2LocalVsmStoch(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.megaLightsV2LocalVsmStochPipeline !== null) {
      return this.megaLightsV2LocalVsmStochPipeline.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const layouts = [
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/LocalVsmStoch/g0",
        entries: [uniform(0), texture(1, "depth"), texture(2, "uint"), uniform(3), rw(4), read(5), read(6)]
      }),
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/LocalVsmStoch/g1",
        entries: [
          read(0),
          read(2),
          uniform(9),
          texture(10, "depth"),
          {
            binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING,
            visibility: COMPUTE,
            sampler: { type: "comparison" }
          }
        ]
      })
    ];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred MegaLightsV2 LocalVsmStoch",
      layouts,
      megaLightsV2LocalVsmStochWgsl(),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2LocalVsmStochPipeline === entry) {
          this.megaLightsV2LocalVsmStochPipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2LocalVsmStochPipeline = entry;
    return ready;
  }

  private prepareMegaLightsV2LitFinalize(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.megaLightsV2LitFinalizePipeline !== null) {
      return this.megaLightsV2LitFinalizePipeline.ready;
    }
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const layouts = [
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/LitFinalize/g0",
        entries: [read(0), rw(1)]
      })
    ];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred MegaLightsV2 LitIndirectFinalize",
      layouts,
      megaLightsV2LitIndirectFinalizeWgsl(),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2LitFinalizePipeline === entry) {
          this.megaLightsV2LitFinalizePipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2LitFinalizePipeline = entry;
    return ready;
  }


  private prepareMegaLightsV2ShadeLitStoch(
    compactSort = true,
    hasRectAreaLights = true,
    hasPunctualLights = true,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = `${Number(compactSort)}/${Number(hasRectAreaLights)}/${Number(hasPunctualLights)}/${Number(true)}`;
    const existing = this.megaLightsV2ShadeLitStochPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const { layouts, source } = this.buildMegaLightsV2ShadeLitStochResources(
      compactSort,
      hasRectAreaLights,
      hasPunctualLights
    );
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = Promise.all([
      this.compileComputePipeline(`Opaque deferred MegaLightsV2 ShadeLitStoch/${key}`, layouts, source, priority),
      this.compileComputePipeline(
        `Opaque deferred MegaLightsV2 ShadeLitStoch wave/${key}`,
        layouts, megaLightsV2ShadeLitStochWgsl(compactSort, hasRectAreaLights, hasPunctualLights, true, false), priority
      )
    ])
      .then(([pipeline, wavePipeline]) => {
        entry.pipeline = pipeline;
        entry.wavePipeline = wavePipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2ShadeLitStochPipelines.get(key) === entry) {
          this.megaLightsV2ShadeLitStochPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2ShadeLitStochPipelines.set(key, entry);
    return ready;
  }

  private canUseInlineShadowCwbvh(): boolean {
    return (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 14;
  }

  private prepareMegaLightsV2Trace(
    transmissive: boolean,
    compactSort = true,
    hasAlphaOmm = false,
    priority = PipelineCompilationPriority.Normal,
    alphaBatch = false,withWpo=false,partial=false
  ): Promise<void> {
    if (!this.canUseInlineShadowCwbvh()) {
      return Promise.resolve();
    }
    const key = `${Number(transmissive)}/${Number(compactSort)}/${Number(hasAlphaOmm)}/${Number(alphaBatch)}/${Number(withWpo)}/${Number(partial)}`;
    const existing = this.megaLightsV2TracePipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const { layouts, source } = this.buildMegaLightsV2TraceResources(transmissive, compactSort, hasAlphaOmm,alphaBatch,withWpo,partial);
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred MegaLightsV2 Cwbvh8Trace/${key}`,
      layouts,
      source,
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2TracePipelines.get(key) === entry) {
          this.megaLightsV2TracePipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2TracePipelines.set(key, entry);
    return ready;
  }

  private getReadyMegaLightsAlphaResolve(compactSort: boolean): LocalPipelineEntry | null {
    let existing=this.megaLightsAlphaResolve.get(compactSort);
    if(existing!==undefined)return existing.pipeline!==undefined?existing:null;
    const storage=(binding:number,type:GPUBufferBindingType):GPUBindGroupLayoutEntry=>({binding,visibility:COMPUTE,buffer:{type}});
    const layouts=[
      this.device.createBindGroupLayout({entries:[storage(0,"storage"),...(compactSort?[storage(1,"storage"),storage(2,"storage")]:[])]}),
      this.device.createBindGroupLayout({entries:[storage(0,"read-only-storage"),storage(1,"read-only-storage"),storage(2,"uniform")]})
    ];
    const entry:LocalPipelineEntry={layouts,ready:Promise.resolve()};
    const ready=this.compileComputePipeline("MegaLights/Exact Native alpha resolve",layouts,megaLightsV2InlineAlphaResolveWgsl(compactSort),PipelineCompilationPriority.Material)
      .then(p=>{entry.pipeline=p;}).catch(error=>{this.megaLightsAlphaResolve.delete(compactSort);throw error;});
    Object.assign(entry,{ready});this.megaLightsAlphaResolve.set(compactSort,entry);
    void ready.catch(()=>undefined);
    return null;
  }

  private prepareMegaLightsV2Temporal(
    inPlaceStatic = false,
    priority = PipelineCompilationPriority.Normal,
    sparseTile = false
  ): Promise<void> {
    const key = `${Number(inPlaceStatic)}/${Number(sparseTile)}`;
    const existing = this.megaLightsV2TemporalPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const { layouts, source } = this.buildMegaLightsV2TemporalResources(inPlaceStatic, sparseTile);
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred MegaLightsV2 TemporalAccum/${key}`,
      layouts,
      source,
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2TemporalPipelines.get(key) === entry) {
          this.megaLightsV2TemporalPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2TemporalPipelines.set(key, entry);
    return ready;
  }

  private prepareMegaLightsV2DetUpsample(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.megaLightsV2DetUpsamplePipeline !== null) {
      return this.megaLightsV2DetUpsamplePipeline.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const layouts = [
      this.device.createBindGroupLayout({
        label: "MegaLightsV2/DetUpsample/g0",
        entries: [
          uniform(0),
          texture(1, "unfilterable-float"),
          texture(2, "depth"),
          { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
          texture(4, "uint"),
          read(5),
          uniform(6),
          read(7),
          read(8),
          read(9)
        ]
      })
    ];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred MegaLightsV2 DetUpsample",
      layouts,
      megaLightsV2DetUpsampleWgsl(),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2DetUpsamplePipeline === entry) {
          this.megaLightsV2DetUpsamplePipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2DetUpsamplePipeline = entry;
    return ready;
  }

  private prepareMegaLightsV2Reblur(
    priority = PipelineCompilationPriority.Normal,
    lightingTerms = false,
    sparseStochOnly = false
  ): Promise<void> {
    if (lightingTerms) {
      if (this.megaLightsV2ReblurTermsPipeline !== null) {
        return this.megaLightsV2ReblurTermsPipeline.ready;
      }
      const { layouts, source } = this.buildMegaLightsV2ReblurResources(true, false);
      const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
      const ready = this.compileComputePipeline(
        "Opaque deferred MegaLightsV2 ReBLUR-lite/terms",
        layouts,
        source,
        priority
      )
        .then((pipeline) => {
          entry.pipeline = pipeline;
        })
        .catch((error) => {
          if (this.megaLightsV2ReblurTermsPipeline === entry) {
            this.megaLightsV2ReblurTermsPipeline = null;
          }
          throw error;
        });
      Object.assign(entry, { ready });
      this.megaLightsV2ReblurTermsPipeline = entry;
      return ready;
    }
    if (sparseStochOnly) {
      if (this.megaLightsV2ReblurSparsePipeline !== null) {
        return this.megaLightsV2ReblurSparsePipeline.ready;
      }
      const { layouts, source } = this.buildMegaLightsV2ReblurResources(false, true);
      const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
      const ready = this.compileComputePipeline(
        "Opaque deferred MegaLightsV2 ReBLUR-lite/sparse",
        layouts,
        source,
        priority
      )
        .then((pipeline) => {
          entry.pipeline = pipeline;
        })
        .catch((error) => {
          if (this.megaLightsV2ReblurSparsePipeline === entry) {
            this.megaLightsV2ReblurSparsePipeline = null;
          }
          throw error;
        });
      Object.assign(entry, { ready });
      this.megaLightsV2ReblurSparsePipeline = entry;
      return ready;
    }
    if (this.megaLightsV2ReblurPipeline !== null) {
      return this.megaLightsV2ReblurPipeline.ready;
    }
    const { layouts, source } = this.buildMegaLightsV2ReblurResources(false, false);
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred MegaLightsV2 ReBLUR-lite",
      layouts,
      source,
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2ReblurPipeline === entry) {
          this.megaLightsV2ReblurPipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2ReblurPipeline = entry;
    return ready;
  }

  private prepareMegaLightsV2WideDiffuse(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.megaLightsV2WideDiffusePipeline !== null) {
      return this.megaLightsV2WideDiffusePipeline.ready;
    }
    const { layouts, source } = this.buildMegaLightsV2WideDiffuseResources();
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred MegaLightsV2 WideDiffuseFilter",
      layouts,
      source,
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.megaLightsV2WideDiffusePipeline === entry) {
          this.megaLightsV2WideDiffusePipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.megaLightsV2WideDiffusePipeline = entry;
    return ready;
  }

  private buildMegaLightsV2WideDiffuseResources(): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const storage = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const g0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "depth"),
      texture(2, "uint"),
      uniform(3),
      read(4),
      storage(5),
      read(6),
      uniform(7)
    ];
    return {
      layouts: [this.device.createBindGroupLayout({ label: "MegaLightsV2/WideDiffuseFilter/g0", entries: g0 })],
      source: megaLightsV2WideDiffuseFilterWgsl()
    };
  }

  private buildMegaLightsV2DetDirectResources(
    localShadows: boolean,
    hasDetRect: boolean,
    hasShadowedRect = true,
    hasAuthoredRect = true,
    hasIndependent = false,
    hasDirectionalLights = false,
    hasPunctualLights = true
  ): {
    readonly layouts: GPUBindGroupLayout[];
    readonly fastLayouts: GPUBindGroupLayout[];
    readonly fastPuncLayouts?: GPUBindGroupLayout[];
    readonly halfLayouts: GPUBindGroupLayout[];
    readonly halfPuncLayouts?: GPUBindGroupLayout[];
    readonly waveLayouts: GPUBindGroupLayout[];
    readonly source: string;
    readonly fastSource: string;
    readonly fastPuncSource?: string;
    readonly halfSource: string;
    readonly halfPuncSource?: string;
    readonly waveSource: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const g0Base: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "unfilterable-float"),
      texture(2, "depth"),
      texture(3, "unfilterable-float"),
      texture(4, "uint"),
      uniform(5),
      read(6),
      rw(7),
      read(10),
      ...(localShadows ? [read(11)] : [])
    ];
    const g0Half: GPUBindGroupLayoutEntry[] = [...g0Base, rw(8), rw(9)];
    const g0HalfPunc: GPUBindGroupLayoutEntry[] = [...g0Base, rw(8)];
    const g0Exact: GPUBindGroupLayoutEntry[] = [...g0Base, read(8)];
    const g1Base: GPUBindGroupLayoutEntry[] = [
      read(0),
      uniform(1),
      read(2),
      read(3),
      uniform(4),
      uniform(9)
    ];
    const g1: GPUBindGroupLayoutEntry[] = [
      ...g1Base,
      ...(hasDetRect
        ? [
            {
              binding: NATIVE_LTC_LUT_BINDING,
              visibility: COMPUTE,
              texture: { sampleType: "float" as const, viewDimension: "2d-array" as const }
            },
            {
              binding: NATIVE_LTC_LUT_SAMPLER_BINDING,
              visibility: COMPUTE,
              sampler: { type: "filtering" as const }
            }
          ]
        : [])
    ];
    const g1Layout = this.device.createBindGroupLayout({ label: "MegaLightsV2/DetDirect/g1", entries: g1 });
    const g1BaseLayout = this.device.createBindGroupLayout({ label: "MegaLightsV2/DetDirectPunc/g1", entries: g1Base });
    const g0HalfLayout = this.device.createBindGroupLayout({ label: "MegaLightsV2/DetDirectHalf/g0", entries: g0Half });
    const g0HalfPuncLayout = this.device.createBindGroupLayout({ label: "MegaLightsV2/DetDirectHalfPunc/g0", entries: g0HalfPunc });
    const g0ExactLayout = this.device.createBindGroupLayout({ label: "MegaLightsV2/DetDirectExact/g0", entries: g0Exact });
    const g0WaveLayout = this.device.createBindGroupLayout({ label: "MegaLightsV2/DetDirectWave/g0", entries: g0Base });
    const splitFast = hasDetRect && (hasPunctualLights || hasDirectionalLights);
    const fastPuncLayouts = splitFast ? [g0ExactLayout, g1BaseLayout] : undefined;
    const halfPuncLayouts = splitFast ? [g0HalfPuncLayout, g1BaseLayout] : undefined;
    return {
      layouts: [g0ExactLayout, g1Layout],
      fastLayouts: [g0ExactLayout, g1Layout],
      fastPuncLayouts,
      halfLayouts: [g0HalfLayout, g1Layout],
      halfPuncLayouts,
      waveLayouts: [g0WaveLayout, g1Layout],
      source: megaLightsV2DetDirectWgsl(localShadows, hasDetRect, false, hasAuthoredRect, false, true, hasPunctualLights, true),
      waveSource: megaLightsV2DetDirectWgsl(localShadows, hasDetRect, false, hasAuthoredRect, false, true, hasPunctualLights, false),
      fastSource: splitFast
        ? megaLightsV2DetDirectFastWgsl(localShadows, true, hasShadowedRect, hasAuthoredRect, hasIndependent, false, false, false, true)
        : megaLightsV2DetDirectFastWgsl(localShadows, hasDetRect, hasShadowedRect, hasAuthoredRect, hasIndependent, hasDirectionalLights, hasPunctualLights, false, true),
      fastPuncSource: splitFast
        ? megaLightsV2DetDirectFastWgsl(localShadows, false, false, false, hasIndependent, hasDirectionalLights, hasPunctualLights, true, true)
        : undefined,
      halfSource: splitFast
        ? megaLightsV2DetDirectHalfWgsl(localShadows, true, hasShadowedRect, hasAuthoredRect, hasIndependent, false, false, false)
        : megaLightsV2DetDirectHalfWgsl(localShadows, hasDetRect, hasShadowedRect, hasAuthoredRect, hasIndependent, hasDirectionalLights, hasPunctualLights, false),
      halfPuncSource: splitFast
        ? megaLightsV2DetDirectHalfWgsl(localShadows, false, false, false, hasIndependent, hasDirectionalLights, hasPunctualLights, true)
        : undefined
    };
  }

  private buildMegaLightsV2StochRayGenResources(
    compactSort = true,
    sparseTile = false
  ): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const useRisk = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 9;
    return {
      layouts: [
        this.device.createBindGroupLayout({
          label: `MegaLightsV2/StochRayGen/g0/${Number(compactSort)}/${Number(sparseTile)}`,
          entries: [
            uniform(0),
            texture(1, "depth"),
            texture(2, "unfilterable-float"),
            texture(3, "uint"),
            uniform(4),
            texture(5, "uint"),
            rw(6),
            ...(compactSort ? [rw(7), rw(8), rw(9)] : []),
            read(11),
            ...(useRisk ? [read(12)] : []),
            ...(sparseTile ? [read(13)] : [])
          ]
        }),
        this.device.createBindGroupLayout({
          label: "MegaLightsV2/StochRayGen/g1",
          entries: [read(0), uniform(1), read(2), read(3), uniform(4), uniform(9)]
        })
      ],
      source: megaLightsV2StochRayGenWgsl(compactSort, false, useRisk, sparseTile)
    };
  }

  private buildMegaLightsV2ShadeLitStochResources(
    compactSort = true,
    hasRectAreaLights = true,
    hasPunctualLights = true
  ): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    return {
      layouts: [
        this.device.createBindGroupLayout({
          label: `MegaLightsV2/ShadeLitStoch/g0/${Number(compactSort)}`,
          entries: [
            uniform(0),
            texture(1, "unfilterable-float"),
            texture(2, "depth"),
            texture(3, "unfilterable-float"),
            texture(4, "uint"),
            uniform(5),
            read(6),
            rw(7),
            read(10),
            ...(compactSort ? [read(8), read(9)] : [])
          ]
        }),
        this.device.createBindGroupLayout({
          label: `MegaLightsV2/ShadeLitStoch/g1/${Number(hasRectAreaLights)}/${Number(hasPunctualLights)}`,
          entries: [
            read(0),
            ...(hasRectAreaLights
              ? [
                  {
                    binding: NATIVE_LTC_LUT_BINDING,
                    visibility: COMPUTE,
                    texture: { sampleType: "float" as const, viewDimension: "2d-array" as const }
                  },
                  {
                    binding: NATIVE_LTC_LUT_SAMPLER_BINDING,
                    visibility: COMPUTE,
                    sampler: { type: "filtering" as const }
                  }
                ]
              : [])
          ]
        })
      ],
      source: megaLightsV2ShadeLitStochWgsl(compactSort, hasRectAreaLights, hasPunctualLights, false, false)
    };
  }

  private buildMegaLightsV2TraceResources(
    transmissive: boolean,
    compactSort = true,
    hasAlphaOmm = false,
    alphaBatch = false,withWpo=false,partial=false
  ): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    return {
      layouts: [
        this.device.createBindGroupLayout({
          label: `MegaLightsV2/Trace/g0/${Number(compactSort)}`,
          entries: [
            uniform(0),
            texture(1, "depth"),
            texture(2, "uint"),
            uniform(3),
            rw(4),
            ...(compactSort ? [read(5), rw(6), rw(7)] : []),
            ...(alphaBatch ? [rw(8),rw(9),{binding:10,visibility:COMPUTE,buffer:{type:"uniform" as const,hasDynamicOffset:true,minBindingSize:16}}] : [])
          ]
        }),
        this.device.createBindGroupLayout({
          label: "MegaLightsV2/Trace/g1-cwbvh8",
          entries: [
            read(0),
            partial?rw(1):read(1),
            read(2),
            read(3),
            read(4),
            read(5),
            read(6),
            read(7),
            read(8),
            uniform(9),
            read(10),
            ...(withWpo?[uniform(11),...foliageWindConsumerLayoutEntries(12,13,14,COMPUTE)]:[])
          ]
        })
      ],
      source: megaLightsV2Cwbvh8TraceWgsl(transmissive, compactSort, hasAlphaOmm,alphaBatch,withWpo,partial)
    };
  }

  private buildMegaLightsV2TemporalResources(
    inPlaceStatic = false,
    sparseTile = false
  ): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const g0: GPUBindGroupLayoutEntry[] = inPlaceStatic
      ? [
          uniform(0),
          texture(1, "depth"),
          texture(2, "depth"),
          texture(3, "unfilterable-float"),
          texture(4, "uint"),
          uniform(5),
          rw(6),
          read(7),
          uniform(8),
          read(9),
          ...(sparseTile ? [read(12)] : [])
        ]
      : [
          uniform(0),
          texture(1, "depth"),
          texture(2, "depth"),
          texture(3, "unfilterable-float"),
          texture(4, "uint"),
          uniform(5),
          uniform(6),
          read(7),
          rw(8),
          read(9),
          uniform(10),
          read(11),
          ...(sparseTile ? [read(12)] : [])
        ];
    return {
      layouts: [
        this.device.createBindGroupLayout({
          label: `MegaLightsV2/TemporalAccum/g0/${Number(inPlaceStatic)}/${Number(sparseTile)}`,
          entries: g0
        })
      ],
      source: megaLightsV2TemporalAccumWgsl(inPlaceStatic, sparseTile)
    };
  }

  private buildMegaLightsV2ReblurResources(
    lightingTerms = false,
    sparseStochOnly = false
  ): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const g0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "unfilterable-float"),
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      texture(4, "unfilterable-float"),
      texture(5, "uint"),
      uniform(6),
      read(7),
      read(8),
      uniform(9),
      ...(lightingTerms
        ? [{ binding: 10, visibility: COMPUTE, storageTexture: { format: "rgba32uint" as const, access: "write-only" as const } }]
        : []),
      read(11),
      read(12),
      ...(sparseStochOnly ? [read(13)] : [])
    ];
    return {
      layouts: [
        this.device.createBindGroupLayout({
          label: sparseStochOnly ? "MegaLightsV2/ReBlurLiteSparse/g0" : "MegaLightsV2/ReBlurLite/g0",
          entries: g0
        })
      ],
      source: megaLightsV2ReblurLiteWgsl(lightingTerms, true, sparseStochOnly)
    };
  }

  private getReadyMegaLightsV2DetDirectOrKickAsync(
    localShadows: boolean,
    hasDetRect: boolean,
    hasShadowedRect = true,
    hasAuthoredRect = true,
    hasIndependent = false,
    hasDirectionalLights = false,
    hasPunctualLights = true
  ): LocalPipelineEntry | null {
    const key = `${Number(localShadows)}/${Number(hasDetRect)}/${Number(hasShadowedRect)}/${Number(hasAuthoredRect)}/${Number(hasIndependent)}/${Number(hasDirectionalLights)}/${Number(hasPunctualLights)}`;
    const existing = this.megaLightsV2DetDirectPipelines.get(key);
    const splitFast = hasDetRect && (hasPunctualLights || hasDirectionalLights);
    if (
      existing !== undefined &&
      existing.pipeline !== undefined &&
      existing.wavePipeline !== undefined &&
      existing.fastPipeline !== undefined &&
      existing.halfPipeline !== undefined &&
      (!splitFast || (existing.fastPuncPipeline !== undefined && existing.halfPuncPipeline !== undefined))
    ) {
      return existing;
    }
    void this.prepareMegaLightsV2DetDirect(
      localShadows,
      hasDetRect,
      hasShadowedRect,
      hasAuthoredRect,
      hasIndependent,
      hasDirectionalLights,
      hasPunctualLights,
      PipelineCompilationPriority.Material
    ).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2StochTileScanOrKickAsync(): LocalPipelineEntry | null {
    if (this.megaLightsV2StochTileScanPipeline !== null && this.megaLightsV2StochTileScanPipeline.pipeline !== undefined) {
      return this.megaLightsV2StochTileScanPipeline;
    }
    void this.prepareMegaLightsV2StochTileScan(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2StochRayGenOrKickAsync(
    compactSort = true,
    sparseTile = false
  ): LocalPipelineEntry | null {
    const key = `${Number(compactSort)}/${Number(sparseTile)}`;
    const existing = this.megaLightsV2StochRayGenPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareMegaLightsV2StochRayGen(
      compactSort,
      PipelineCompilationPriority.Material,
      sparseTile
    ).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2TraceFinalizeOrKickAsync(): LocalPipelineEntry | null {
    if (this.megaLightsV2TraceFinalizePipeline !== null && this.megaLightsV2TraceFinalizePipeline.pipeline !== undefined) {
      return this.megaLightsV2TraceFinalizePipeline;
    }
    void this.prepareMegaLightsV2TraceFinalize(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2BinScatterOrKickAsync(): LocalPipelineEntry | null {
    if (this.megaLightsV2BinScatterPipeline !== null && this.megaLightsV2BinScatterPipeline.pipeline !== undefined) {
      return this.megaLightsV2BinScatterPipeline;
    }
    void this.prepareMegaLightsV2BinScatter(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2LocalVsmStochOrKickAsync(): LocalPipelineEntry | null {
    if (this.megaLightsV2LocalVsmStochPipeline !== null && this.megaLightsV2LocalVsmStochPipeline.pipeline !== undefined) {
      return this.megaLightsV2LocalVsmStochPipeline;
    }
    void this.prepareMegaLightsV2LocalVsmStoch(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2LitFinalizeOrKickAsync(): LocalPipelineEntry | null {
    if (this.megaLightsV2LitFinalizePipeline !== null && this.megaLightsV2LitFinalizePipeline.pipeline !== undefined) {
      return this.megaLightsV2LitFinalizePipeline;
    }
    void this.prepareMegaLightsV2LitFinalize(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }


  private getReadyMegaLightsV2ShadeLitStochOrKickAsync(
    compactSort = true,
    hasRectAreaLights = true,
    hasPunctualLights = true
  ): LocalPipelineEntry | null {
    const key = `${Number(compactSort)}/${Number(hasRectAreaLights)}/${Number(hasPunctualLights)}/${Number(true)}`;
    const existing = this.megaLightsV2ShadeLitStochPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareMegaLightsV2ShadeLitStoch(
      compactSort,
      hasRectAreaLights,
      hasPunctualLights,
      PipelineCompilationPriority.Material
    ).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2TraceOrKickAsync(
    transmissive: boolean,
    compactSort = true,
    hasAlphaOmm = false,
    alphaBatch = false,withWpo=false,partial=false
  ): LocalPipelineEntry | null {
    const key = `${Number(transmissive)}/${Number(compactSort)}/${Number(hasAlphaOmm)}/${Number(alphaBatch)}/${Number(withWpo)}/${Number(partial)}`;
    const existing = this.megaLightsV2TracePipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareMegaLightsV2Trace(
      transmissive,
      compactSort,
      hasAlphaOmm,
      PipelineCompilationPriority.Material,alphaBatch,withWpo,partial
    ).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2TemporalOrKickAsync(
    inPlaceStatic = false,
    sparseTile = false
  ): LocalPipelineEntry | null {
    const key = `${Number(inPlaceStatic)}/${Number(sparseTile)}`;
    const existing = this.megaLightsV2TemporalPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareMegaLightsV2Temporal(
      inPlaceStatic,
      PipelineCompilationPriority.Material,
      sparseTile
    ).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2WideDiffuseOrKickAsync(): LocalPipelineEntry | null {
    const existing = this.megaLightsV2WideDiffusePipeline;
    if (existing !== null && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareMegaLightsV2WideDiffuse(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2DetUpsampleOrKickAsync(): LocalPipelineEntry | null {
    if (this.megaLightsV2DetUpsamplePipeline !== null && this.megaLightsV2DetUpsamplePipeline.pipeline !== undefined) {
      return this.megaLightsV2DetUpsamplePipeline;
    }
    void this.prepareMegaLightsV2DetUpsample(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private getReadyMegaLightsV2ReblurOrKickAsync(
    lightingTerms = false,
    sparseStochOnly = false
  ): LocalPipelineEntry | null {
    const existing = lightingTerms
      ? this.megaLightsV2ReblurTermsPipeline
      : sparseStochOnly
        ? this.megaLightsV2ReblurSparsePipeline
        : this.megaLightsV2ReblurPipeline;
    if (existing !== null && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareMegaLightsV2Reblur(
      PipelineCompilationPriority.Material,
      lightingTerms,
      sparseStochOnly
    ).catch(() => undefined);
    return null;
  }

  private ensureDummyDepthPyramidView(): GPUTextureView {
    if (this.dummyDepthPyramidView !== null) {
      return this.dummyDepthPyramidView;
    }
    this.dummyDepthPyramidTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/dummy depth pyramid",
        size: [1, 1],
        format: "rg32float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      1,
      1,
      "rg32float",
      "Opaque deferred/dummy depth pyramid"
    );
    this.dummyDepthPyramidView = createNativeTextureView(this.dummyDepthPyramidTexture);
    return this.dummyDepthPyramidView;
  }

  private megaV2DetDemandDirty = false;
  private megaV2Visible=false;

  private ensureMegaLightsV2History(
    width: number,
    height: number,
    compactSort: boolean,
    visible = false,
    hasDetWork = false,
    hasLocalVsm = false
  ): {
    readonly prevHistBuffer: GPUBuffer;
    readonly currHistBuffer: GPUBuffer;
    readonly rayReqBuffer: GPUBuffer;
    readonly detBuffer: GPUBuffer;
    readonly detHalfBuffer: GPUBuffer;
    readonly detExactJobsBuffer: GPUBuffer;
    readonly detVsmVisBuffer: GPUBuffer;
    readonly stochTileBuffer: GPUBuffer;
    readonly stochTileStateBytes: number;
    readonly sortedIdsBuffer: GPUBuffer;
    readonly litIdsBuffer: GPUBuffer;
    readonly countsBuffer: GPUBuffer;
    readonly indirectBuffer: GPUBuffer;
    readonly resized: boolean;
  } {
    let resized = false;
    const np = width * height;
    const exactWords = Math.ceil(np / 32);
    const detExactJobsBytes = hasDetWork
      ? Math.max(48, (12 + exactWords + 2 * np) * 4)
      : 48;
    const tiles16 = Math.ceil(width / 16) * Math.ceil(height / 16);
    const stochStateWords = Math.ceil(tiles16 / 16);
    const stochMaskWords = Math.ceil(tiles16 / 32);
    const stochTileStateBytes = stochStateWords * 4;
    const stochTileBytes = Math.max(32, (8 + stochStateWords + stochMaskWords + 2 * tiles16) * 4);
    const detVsmHalfW = Math.max(1, (width + 1) >> 1);
    const detVsmHalfH = Math.max(1, (height + 1) >> 1);
    const detHalfBytes = hasDetWork
      ? Math.max(16, detVsmHalfW * detVsmHalfH * 5 * 4)
      : 16;
    const detVsmTilesX = Math.max(1, (detVsmHalfW + 7) >> 3);
    const detVsmTilesY = Math.max(1, (detVsmHalfH + 7) >> 3);
    const detVsmVisBytes = hasDetWork && hasLocalVsm
      ? Math.max(16, (detVsmHalfW * detVsmHalfH * 4 + detVsmTilesX * detVsmTilesY * 4) * 4)
      : 16;
    if (
      this.megaV2HistA === null ||
      this.megaV2HistB === null ||
      this.megaV2RayReqBuffer === null ||
      this.megaV2DetBuffer === null ||
      this.megaV2DetHalfBuffer === null ||
      this.megaV2DetExactJobsBuffer === null ||
      this.megaV2DetVsmVisBuffer === null ||
      this.megaV2StochTileBuffer === null ||
      this.megaV2SortedIdsBuffer === null ||
      this.megaV2LitIdsBuffer === null ||
      this.megaV2CountsBuffer === null ||
      this.megaV2IndirectBuffer === null ||
      this.megaV2Size[0] !== width ||
      this.megaV2Size[1] !== height ||
      this.megaV2Compact !== compactSort ||
      this.megaV2Visible !== visible ||
      (hasDetWork && this.megaV2DetBuffer.size < megaLightsDetRadianceBufferBytes(width * height)) ||
      (hasDetWork && this.megaV2DetHalfBuffer.size < detHalfBytes) ||
      (hasDetWork && this.megaV2DetExactJobsBuffer.size < detExactJobsBytes) ||
      (hasDetWork && hasLocalVsm && this.megaV2DetVsmVisBuffer.size < detVsmVisBytes) ||
      this.megaV2StochTileBuffer.size < stochTileBytes
    ) {
      this.destroyMegaLightsV2History();
      const histBufBytes = megaLightsRadianceBufferBytes(width*height);
      const mk = (label: string, category: AccountedResourceCategory) =>
        this.trackBuffer(
          this.device.createBuffer({
            label,
            size: histBufBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
          }),
          histBufBytes,
          label,
          "MegaLightsV2",
          category
        );
      this.megaV2HistA = mk("MegaLightsV2/demod hist A (vec2u RGB9E5)", "history");
      this.megaV2HistB = mk("MegaLightsV2/demod hist B (vec2u RGB9E5)", "history");
      const sampleW = Math.max(1, (width + 1) >> 1);
      const sampleH = compactSort ? Math.max(1, (height + 1) >> 1) : height;
      const samplePixels = Math.max(1, sampleW * sampleH);
      const rayReqBytes = Math.max(16, samplePixels * MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL)+(visible?megaLightsPrimaryDirectTailBytes(width,height):0);
      this.megaV2RayReqBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: compactSort
            ? "MegaLightsV2/ray req quad-res (transient 16 B/2x2-quad)"
            : "MegaLightsV2/ray req half-res (transient 16 B/half-px)",
          size: rayReqBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
        }),
        rayReqBytes,
        compactSort
          ? "MegaLightsV2/ray req quad-res (transient 16 B/2x2-quad)"
          : "MegaLightsV2/ray req half-res (transient 16 B/half-px)",
        "MegaLightsV2",
        "work-cache"
      );
      const detBytes = hasDetWork || visible
        ? megaLightsDetRadianceBufferBytes(width * height) + (visible ? megaLightsPrimaryDirectTailBytes(width, height) : 0)
        : 64;
      this.megaV2DetBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/det direct carry (radiance + demand tail)",
          size: detBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
        }),
        detBytes,
        "MegaLightsV2/det direct carry (transient 8 B/px)",
        "MegaLightsV2",
        "work-cache"
      );
      this.megaV2DetHalfBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/det direct half-res demodulated carry",
          size: detHalfBytes,
          usage: GPUBufferUsage.STORAGE
        }),
        detHalfBytes,
        "MegaLightsV2/det direct half-res demodulated carry",
        "MegaLightsV2",
        "work-cache"
      );
      this.megaV2DetExactJobsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/det direct exact mask + flat pixel jobs",
          size: detExactJobsBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        }),
        detExactJobsBytes,
        "MegaLightsV2/det direct exact mask + flat pixel jobs",
        "MegaLightsV2",
        "work-cache"
      );
      this.megaV2DetVsmVisBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/det local VSM packed 8-bit visibility",
          size: detVsmVisBytes,
          usage: GPUBufferUsage.STORAGE
        }),
        detVsmVisBytes,
        "MegaLightsV2/det local VSM packed 8-bit visibility",
        "MegaLightsV2",
        "work-cache"
      );
      this.megaV2StochTileBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/sparse stochastic 16x16 tile lists + dirty state",
          size: stochTileBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        }),
        stochTileBytes,
        "MegaLightsV2/sparse stochastic 16x16 tile lists + dirty state",
        "MegaLightsV2",
        "work-cache"
      );
      const idBytes = Math.max(16, samplePixels * 4);
      const maxSingleBuf = Math.min(
        this.device.limits?.maxBufferSize ?? 128 * 1024 * 1024,
        this.device.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024
      );
      const sortedIdBytes = compactSort && idBytes * 3 <= maxSingleBuf ? idBytes * 3 : idBytes;
      this.megaV2SortedIdsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/compact tile-sorted ray ids",
          size: sortedIdBytes,
          usage: GPUBufferUsage.STORAGE
        }),
        sortedIdBytes,
        "MegaLightsV2/compact tile-sorted ray ids",
        "MegaLightsV2",
        "work-cache"
      );
      this.megaV2LitIdsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/compact lit quad ids",
          size: idBytes,
          usage: GPUBufferUsage.STORAGE
        }),
        idBytes,
        "MegaLightsV2/compact lit quad ids",
        "MegaLightsV2",
        "work-cache"
      );
      const countsBytes = ML_COUNTS_RESET.byteLength;
      this.megaV2CountsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/compact counters",
          size: countsBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        }),
        countsBytes,
        "MegaLightsV2/compact counters",
        "MegaLightsV2",
        "work-cache"
      );
      const indirectBytes = ML_INDIRECT_RESET.byteLength;
      this.megaV2IndirectBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/compact indirect dispatch",
          size: indirectBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        }),
        indirectBytes,
        "MegaLightsV2/compact indirect dispatch",
        "MegaLightsV2",
        "work-cache"
      );
      this.megaV2Size = [width, height];
      this.megaV2Compact = compactSort;this.megaV2Visible=visible;
      this.megaV2Ping = 0;
      this.megaV2HistoryValid = false;
      this.megaV2SparsePrev = false;
      this.megaV2OtherHistNeedsClear = false;
      this.megaV2DetDemandDirty = false;
      this.bindGroups.clear();
      resized = true;
    }
    const ping = this.megaV2Ping & 1;
    return ping === 0
      ? {
          prevHistBuffer: this.megaV2HistA!,
          currHistBuffer: this.megaV2HistB!,
          rayReqBuffer: this.megaV2RayReqBuffer!,
          detBuffer: this.megaV2DetBuffer!,
          detHalfBuffer: this.megaV2DetHalfBuffer!,
          detExactJobsBuffer: this.megaV2DetExactJobsBuffer!,
          detVsmVisBuffer: this.megaV2DetVsmVisBuffer!,
          stochTileBuffer: this.megaV2StochTileBuffer!,
          stochTileStateBytes,
          sortedIdsBuffer: this.megaV2SortedIdsBuffer!,
          litIdsBuffer: this.megaV2LitIdsBuffer!,
          countsBuffer: this.megaV2CountsBuffer!,
          indirectBuffer: this.megaV2IndirectBuffer!,
          resized
        }
      : {
          prevHistBuffer: this.megaV2HistB!,
          currHistBuffer: this.megaV2HistA!,
          rayReqBuffer: this.megaV2RayReqBuffer!,
          detBuffer: this.megaV2DetBuffer!,
          detHalfBuffer: this.megaV2DetHalfBuffer!,
          detExactJobsBuffer: this.megaV2DetExactJobsBuffer!,
          detVsmVisBuffer: this.megaV2DetVsmVisBuffer!,
          stochTileBuffer: this.megaV2StochTileBuffer!,
          stochTileStateBytes,
          sortedIdsBuffer: this.megaV2SortedIdsBuffer!,
          litIdsBuffer: this.megaV2LitIdsBuffer!,
          countsBuffer: this.megaV2CountsBuffer!,
          indirectBuffer: this.megaV2IndirectBuffer!,
          resized
        };
  }

  private destroyMegaLightsV2History(immediate = false): void {
    if (
      this.megaV2HistA !== null ||
      this.megaV2HistB !== null ||
      this.megaV2RayReqBuffer !== null ||
      this.megaV2DetBuffer !== null ||
      this.megaV2DetHalfBuffer !== null ||
      this.megaV2DetExactJobsBuffer !== null ||
      this.megaV2DetVsmVisBuffer !== null ||
      this.megaV2StochTileBuffer !== null ||
      this.megaV2SortedIdsBuffer !== null ||
      this.megaV2LitIdsBuffer !== null ||
      this.megaV2CountsBuffer !== null ||
      this.megaV2IndirectBuffer !== null ||
      this.megaV2PrevPreExposureBuffer !== null
    ) {
      this.releaseTracked(this.megaV2HistA, immediate);
      this.releaseTracked(this.megaV2HistB, immediate);
      this.releaseTracked(this.megaV2RayReqBuffer, immediate);
      this.releaseTracked(this.megaV2DetBuffer, immediate);
      this.releaseTracked(this.megaV2DetHalfBuffer, immediate);
      this.releaseTracked(this.megaV2DetExactJobsBuffer, immediate);
      this.releaseTracked(this.megaV2DetVsmVisBuffer, immediate);
      this.releaseTracked(this.megaV2StochTileBuffer, immediate);
      this.releaseTracked(this.megaV2SortedIdsBuffer, immediate);
      this.releaseTracked(this.megaV2LitIdsBuffer, immediate);
      this.releaseTracked(this.megaV2CountsBuffer, immediate);
      this.releaseTracked(this.megaV2IndirectBuffer, immediate);
      this.releaseTracked(this.megaV2PrevPreExposureBuffer, immediate);
      this.megaV2HistA = null;
      this.megaV2HistB = null;
      this.megaV2RayReqBuffer = null;
      this.megaV2DetBuffer = null;
      this.megaV2DetHalfBuffer = null;
      this.megaV2DetExactJobsBuffer = null;
      this.megaV2DetVsmVisBuffer = null;
      this.megaV2StochTileBuffer = null;
      this.megaV2SortedIdsBuffer = null;
      this.megaV2LitIdsBuffer = null;
      this.megaV2CountsBuffer = null;
      this.megaV2IndirectBuffer = null;
      this.megaV2PrevPreExposureBuffer = null;
      this.megaV2Size = [0, 0];
      this.megaV2Ping = 0;
      this.megaV2HistoryValid = false;
      this.megaV2SparsePrev = false;
      this.megaV2OtherHistNeedsClear = false;
      this.megaV2PrevUnjitteredVp = null;
      this.megaV2StaticFrames = 0;
      this.bindGroups.clear();
    }
  }

  private ensureMegaV2PrevPreExposureBuffer(): GPUBuffer {
    if (this.megaV2PrevPreExposureBuffer === null) {
      this.megaV2PrevPreExposureBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/prev pre-exposure",
          size: 4,
          usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
        }),
        4,
        "MegaLightsV2/prev pre-exposure",
        "MegaLightsV2",
        "history"
      );
    }
    return this.megaV2PrevPreExposureBuffer;
  }

  private ensureMegaV2ParamsBuffer(): GPUBuffer {
    if (this.megaV2ParamsBuffer === null) {
      this.megaV2ParamsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "MegaLightsV2/params",
          size: MEGALIGHTS_V2_PARAMS_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        }),
        MEGALIGHTS_V2_PARAMS_BYTES,
        "MegaLightsV2/params",
        "MegaLightsV2",
        "work-cache"
      );
    }
    return this.megaV2ParamsBuffer;
  }

  private ensureDummyPrevDepthView(): GPUTextureView {
    if (this.dummyPrevDepthView !== null) {
      return this.dummyPrevDepthView;
    }
    this.dummyPrevDepthTexture = this.trackTexture(
      this.device.createTexture({
        label: "MegaLightsV2/dummy prev depth",
        size: [1, 1],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      1,
      1,
      "depth32float",
      "MegaLightsV2/dummy prev depth",
      "MegaLightsV2",
      "work-cache"
    );
    this.dummyPrevDepthView = createNativeTextureView(this.dummyPrevDepthTexture);
    return this.dummyPrevDepthView;
  }

  private ensureDummyTemporalSeedViewBuffer(): GPUBuffer {
    if (this.dummyTemporalSeedViewBuffer !== null) {
      return this.dummyTemporalSeedViewBuffer;
    }
    this.dummyTemporalSeedViewBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "MegaLightsV2/dummy temporal seed view",
        size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
        usage: GPUBufferUsage.UNIFORM
      }),
      NATIVE_TEMPORAL_SEED_VIEW_BYTES,
      "MegaLightsV2/dummy temporal seed view",
      "MegaLightsV2",
      "work-cache"
    );
    return this.dummyTemporalSeedViewBuffer;
  }

  private ensureDummyClosureCtrlBuffer(): GPUBuffer {
    if (this.dummyClosureCtrlBuffer !== null) {
      return this.dummyClosureCtrlBuffer;
    }
    this.dummyClosureCtrlBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/dummy closure ctrl",
        size: 80,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      }),
      80,
      "Opaque deferred/dummy closure ctrl",
      "OpaqueDeferredLighting",
      "work-cache"
    );
    return this.dummyClosureCtrlBuffer;
  }

  private buildHalfResGiResources(lightingTerms = false): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const g0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "depth"),
      texture(2, "uint"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 5, visibility: COMPUTE, storageTexture: { format: "rg32uint", access: "write-only" } },
      texture(6, "float"),
      texture(7, "float"),
      { binding: 8, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 9, visibility: COMPUTE, sampler: { type: "filtering" } },
      texture(10, "uint"),
      texture(11, "uint"),
      ...(lightingTerms
        ? [{ binding: 12, visibility: COMPUTE, buffer: { type: "storage" as const } }]
        : []),
      texture(13, "uint")
    ];
    const g1: GPUBindGroupLayoutEntry[] = [
      uniform(4),
      texture(5, "float"),
      texture(6, "float"),
      { binding: 15, visibility: COMPUTE, sampler: { type: "filtering" } },
      texture(17, "uint"),
      texture(18, "uint"),
      texture(19, "unfilterable-float")
    ];
    return {
      layouts: [
        this.device.createBindGroupLayout({ entries: g0 }),
        this.device.createBindGroupLayout({ entries: g1 })
      ],
      source: opaqueDeferredHalfResGiWgsl(nativeGiDiffuseWgsl(this.useF16, false), this.useF16, lightingTerms,false)
    };
  }

  private prepareHalfResGi(
    priority = PipelineCompilationPriority.Normal,
    lightingTerms = false
  ): Promise<void> {
    const existing = lightingTerms ? this.halfResGiTermsPipeline : this.halfResGiPipeline;
    if (existing !== null) {
      return existing.ready;
    }
    const { layouts, source } = this.buildHalfResGiResources(lightingTerms);
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const precision = this.useF16 ? "f16" : "f32";
    const baseLabel = lightingTerms
      ? `Opaque deferred/GI half-res resolve/${precision}/terms`
      : `Opaque deferred/GI half-res resolve/${precision}`;
    const ready = this.compileComputePipeline(baseLabel, layouts, source, priority)
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (lightingTerms) {
          if (this.halfResGiTermsPipeline === entry) this.halfResGiTermsPipeline = null;
        } else if (this.halfResGiPipeline === entry) {
          this.halfResGiPipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    if (lightingTerms) {
      this.halfResGiTermsPipeline = entry;
    } else {
      this.halfResGiPipeline = entry;
    }
    return ready;
  }

  private getReadyHalfResGiOrKickAsync(lightingTerms = false): LocalPipelineEntry | null {
    const existing = lightingTerms ? this.halfResGiTermsPipeline : this.halfResGiPipeline;
    if (existing !== null && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareHalfResGi(PipelineCompilationPriority.Material, lightingTerms).catch(() => undefined);
    return null;
  }

  private ensureHalfGiEnvTargets(halfWidth: number, halfHeight: number): GPUBuffer {
    if (
      this.halfGiEnvBuffer !== null &&
      this.halfGiEnvSize[0] === halfWidth &&
      this.halfGiEnvSize[1] === halfHeight
    ) {
      return this.halfGiEnvBuffer;
    }
    this.destroyHalfGiEnvTargets();
    const byteLength = Math.max(16, halfWidth * halfHeight * 16);
    this.halfGiEnvBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/half-res GI env (capture-only)",
        size: byteLength,
        usage: GPUBufferUsage.STORAGE
      }),
      byteLength,
      "Opaque deferred/half-res GI env (capture-only)",
      "OpaqueDeferredLighting",
      "profiler"
    );
    this.halfGiEnvSize = [halfWidth, halfHeight];
    this.bindGroups.clear();
    return this.halfGiEnvBuffer;
  }

  private destroyHalfGiEnvTargets(immediate = false): void {
    if (this.halfGiEnvBuffer !== null) {
      this.releaseTracked(this.halfGiEnvBuffer, immediate);
      this.halfGiEnvBuffer = null;
      this.halfGiEnvSize = [0, 0];
      this.bindGroups.clear();
    }
  }

  private ensureHalfGiTargets(width: number, height: number): {
    readonly diffView: GPUTextureView;
    readonly specView: GPUTextureView;
    readonly metaView: GPUTextureView;
    readonly halfWidth: number;
    readonly halfHeight: number;
  } {
    const halfWidth = Math.max(1, (width + 1) >> 1);
    const halfHeight = Math.max(1, (height + 1) >> 1);
    if (
      this.halfGiDiffTexture !== null &&
      this.halfGiDiffView !== null &&
      this.halfGiSpecTexture !== null &&
      this.halfGiSpecView !== null &&
      this.halfGiMetaTexture !== null &&
      this.halfGiMetaView !== null &&
      this.halfGiSize[0] === halfWidth &&
      this.halfGiSize[1] === halfHeight
    ) {
      return {
        diffView: this.halfGiDiffView,
        specView: this.halfGiSpecView,
        metaView: this.halfGiMetaView,
        halfWidth,
        halfHeight
      };
    }
    this.destroyHalfGiTargets();
    const usage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    this.halfGiDiffTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/half-res GI diffuse",
        size: [halfWidth, halfHeight],
        format: "rgba16float",
        usage
      }),
      halfWidth,
      halfHeight,
      "rgba16float",
      "Opaque deferred/half-res GI diffuse",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiSpecTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/half-res GI specular",
        size: [halfWidth, halfHeight],
        format: "rgba16float",
        usage
      }),
      halfWidth,
      halfHeight,
      "rgba16float",
      "Opaque deferred/half-res GI specular",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiMetaTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/half-res GI meta",
        size: [halfWidth, halfHeight],
        format: "rg32uint",
        usage
      }),
      halfWidth,
      halfHeight,
      "rg32uint",
      "Opaque deferred/half-res GI meta",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiDiffView = createNativeTextureView(this.halfGiDiffTexture);
    this.halfGiSpecView = createNativeTextureView(this.halfGiSpecTexture);
    this.halfGiMetaView = createNativeTextureView(this.halfGiMetaTexture);
    this.halfGiSize = [halfWidth, halfHeight];
    this.bindGroups.clear();
    return {
      diffView: this.halfGiDiffView,
      specView: this.halfGiSpecView,
      metaView: this.halfGiMetaView,
      halfWidth,
      halfHeight
    };
  }

  private destroyHalfGiTargets(immediate = false): void {
    if (
      this.halfGiDiffTexture !== null ||
      this.halfGiSpecTexture !== null ||
      this.halfGiMetaTexture !== null
    ) {
      this.releaseTracked(this.halfGiDiffTexture, immediate);
      this.releaseTracked(this.halfGiSpecTexture, immediate);
      this.releaseTracked(this.halfGiMetaTexture, immediate);
      this.halfGiDiffTexture = null;
      this.halfGiDiffView = null;
      this.halfGiSpecTexture = null;
      this.halfGiSpecView = null;
      this.halfGiMetaTexture = null;
      this.halfGiMetaView = null;
      this.halfGiSize = [0, 0];
      this.bindGroups.clear();
    }
    this.destroyHalfGiEnvTargets(immediate);
  }

  private ensureEnvExtJobsBuffer(groupsX: number, groupsY: number): GPUBuffer {
    const bytes = Math.max(64, (4 + Math.max(1, groupsX * groupsY) * 3) * 4);
    if (
      this.envExtJobsBuffer === null ||
      this.envExtJobsBuffer.size < bytes ||
      this.envExtJobsSize[0] !== groupsX ||
      this.envExtJobsSize[1] !== groupsY
    ) {
      this.releaseTracked(this.envExtJobsBuffer);
      this.envExtJobsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "Opaque deferred/env-gi extended-closure tile jobs",
          size: bytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        }),
        bytes,
        "Opaque deferred/env-gi extended-closure tile jobs",
        "OpaqueDeferredLighting",
        "work-cache"
      );
      this.envExtJobsSize = [groupsX, groupsY];
      this.bindGroups.clear();
    }
    return this.envExtJobsBuffer;
  }

  private destroyEnvExtJobsBuffer(immediate = false): void {
    if (this.envExtJobsBuffer !== null) {
      this.releaseTracked(this.envExtJobsBuffer, immediate);
      this.envExtJobsBuffer = null;
      this.envExtJobsSize = [0, 0];
      this.bindGroups.clear();
    }
  }

  private prepareEnv(
    profile: OpaqueDeferredLightingDescriptorProfile,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = envProfileKey(profile);
    const existing = this.envPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const built = this.buildEnvResources(profile);
    const { layouts, fastLayouts, extLayouts, source, fastSource, extSource, constants } = built;
    const useSplit = fastLayouts !== undefined && extLayouts !== undefined && fastSource !== undefined && extSource !== undefined;
    const entry: EnvPipelineEntry = {
      layouts,
      ...(fastLayouts !== undefined ? { fastLayouts } : {}),
      ...(extLayouts !== undefined ? { extLayouts } : {}),
      ready: Promise.resolve()
    };
    const jobs: Promise<GPUComputePipeline | undefined>[] = [
      this.compileComputePipeline(
        `Opaque deferred env-gi/${key}`,
        layouts,
        source,
        priority,
        { ...constants, CLOSURE_WAVE_SPILL: 0 }
      ),
      this.compileComputePipeline(
        `Opaque deferred env-gi/${key} (wave spill)`,
        layouts,
        source,
        priority,
        { ...constants, CLOSURE_WAVE_SPILL: 1 }
      ),
      ...(useSplit
        ? [
            this.compileComputePipeline(
              `Opaque deferred env-gi-fast/${key}`,
              fastLayouts,
              fastSource,
              priority
            ),
            this.compileComputePipeline(
              `Opaque deferred env-gi-ext/${key}`,
              extLayouts,
              extSource,
              priority,
              constants
            )
          ]
        : [])
    ];
    const ready = Promise.all(jobs)
      .then(([pipeline, wavePipeline, fastPipeline, extPipeline]) => {
        entry.pipeline = pipeline;
        entry.wavePipeline = wavePipeline;
        entry.fastPipeline = fastPipeline;
        entry.extPipeline = extPipeline;
      })
      .catch((error) => {
        if (this.envPipelines.get(key) === entry) {
          this.envPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.envPipelines.set(key, entry);
    return ready;
  }

  private buildLocalResources(profile: OpaqueDeferredLightingDescriptorProfile): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const localTerms = profile.lightingTerms === true && profile.debugView !== true;
    const localG0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "unfilterable-float"),
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      texture(4, "unfilterable-float"),
      texture(5, "uint"),
      read(6),
      ...(localTerms
        ? [{ binding: 7, visibility: COMPUTE, storageTexture: { format: "rgba32uint" as const, access: "write-only" as const } }]
        : []),
      ...(profile.localShadows ? [read(8)] : []),
      read(11)
    ];
    const includeRect = profile.hasRectAreaLights !== false;
    const localG1: GPUBindGroupLayoutEntry[] = [
      read(0),
      uniform(1),
      read(2),
      read(3),
      uniform(4),
      uniform(9),
      ...(includeRect
        ? [
            {
              binding: NATIVE_LTC_LUT_BINDING,
              visibility: COMPUTE,
              texture: { sampleType: "float" as const, viewDimension: "2d-array" as const }
            },
            {
              binding: NATIVE_LTC_LUT_SAMPLER_BINDING,
              visibility: COMPUTE,
              sampler: { type: "filtering" as const }
            }
          ]
        : []),
      ...(profile.localContactShadows
        ? [
            {
              binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING,
              visibility: COMPUTE,
              texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const }
            }
          ]
        : [])
    ];
    return {
      layouts: [
        this.device.createBindGroupLayout({ entries: localG0 }),
        this.device.createBindGroupLayout({ entries: localG1 })
      ],
      source: opaqueDeferredLocalLightWgsl(profile)
    };
  }

  private buildEnvResources(profile: OpaqueDeferredLightingDescriptorProfile): {
    readonly layouts: GPUBindGroupLayout[];
    readonly fastLayouts?: GPUBindGroupLayout[];
    readonly extLayouts?: GPUBindGroupLayout[];
    readonly source: string;
    readonly fastSource?: string;
    readonly extSource?: string;
    readonly constants: Record<string, GPUPipelineConstantValue>;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const hasAo = profile.ambientOcclusion !== "off";
    const sunShadows = profile.physicalSun && profile.sunShadows === true;
    const clouds = profile.physicalSun && profile.clouds === true;

    const reflections = profile.reflections !== "off";
    const envG0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "unfilterable-float"),
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } },
      ...(reflections
        ? [
            texture(5, "uint"),
            uniform(6),
            read(OPAQUE_DEFERRED_REFL_SECONDARY_BINDING),
            texture(19, "uint"),
            read(20)
          ]
        : []),
      texture(7, "unfilterable-float"),
      texture(8, "unfilterable-float"),
      texture(9, "uint"),
      read(10),
      ...(profile.lightingTerms === true && profile.debugView !== true
        ? [
            rw(OPAQUE_DEFERRED_LIGHTING_TERMS_BINDING),
            texture(OPAQUE_DEFERRED_LOCAL_TERMS_BINDING, "uint"),
            rw(OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BINDING)
          ]
        : []),
      ...(hasAo
        ? [texture(OPAQUE_DEFERRED_VBAO_HALF_BINDING, "uint")]
        : []),
      read(OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING)
    ];
    const envTerms = profile.lightingTerms === true && profile.debugView !== true;
    const envG1: GPUBindGroupLayoutEntry[] = [
      uniform(4),
      texture(5, "float"),
      texture(6, "float"),
      texture(7, "float"),
      ...(profile.physicalSun
        ? [
            uniform(12),
            ...(clouds ? cloudLayoutEntries(21, COMPUTE, true) : []),
            ...(sunShadows ? [texture(DEFERRED_SUN_SHADOW_MASK_BINDING, "unfilterable-float")] : [])
          ]
        : []),
      { binding: 15, visibility: COMPUTE, sampler: { type: "filtering" } },
      ...(profile.globalIllumination
        ? [
            texture(17, "unfilterable-float"),
            texture(18, "unfilterable-float"),
            texture(19, "uint"),
            rw(OPAQUE_DEFERRED_GI_GAP_STATS_BINDING),
            ...(envTerms
              ? [{ binding: OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING, visibility: COMPUTE, buffer: { type: "read-only-storage" as const } }]
              : [])
          ]
        : [])
    ];
    const allowCoat = profile.hasCoat !== false;
    const allowTranslucency = profile.hasTranslucency !== false;
    const hasCoatSssr = allowCoat && profile.reflections === "base-coat";
    const useSplit = profile.lightingTerms !== true && profile.debugView !== true;
    const g1Layout = this.device.createBindGroupLayout({ entries: envG1 });
    return {
      layouts: [
        this.device.createBindGroupLayout({ entries: envG0 }),
        g1Layout
      ],
      ...(useSplit
        ? {
            fastLayouts: [
              this.device.createBindGroupLayout({
                entries: [...envG0, rw(OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING)]
              }),
              g1Layout
            ],
            extLayouts: [
              this.device.createBindGroupLayout({
                entries: [...envG0, read(OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING)]
              }),
              g1Layout
            ],
            fastSource: opaqueDeferredEnvGiWgsl(profile, "", this.useF16, "fast"),
            extSource: opaqueDeferredEnvGiWgsl(profile, "", this.useF16, "ext")
          }
        : {}),
      source: opaqueDeferredEnvGiWgsl(profile, "", this.useF16),
      constants: {
        HAS_COAT: allowCoat ? 1 : 0,
        HAS_TRANSLUCENCY: allowTranslucency ? 1 : 0,
        ...(profile.reflections !== "off" ? { HAS_COAT_SSSR: hasCoatSssr ? 1 : 0 } : {})
      } as Record<string, GPUPipelineConstantValue>
    };
  }

  private getReadyLocalOrKickAsync(profile: OpaqueDeferredLightingDescriptorProfile): LocalPipelineEntry | null {
    const key = localProfileKey(profile);
    const existing = this.localPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareLocal(profile, PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  canUseReflectionOffFallback(): boolean {
    const active = this.committedEnvProfile;
    if (!active) return false;
    const off = { ...active, reflections: "off" as const };
    const currentReady = this.getReadyEnvOrKickAsync(off) !== null;
    const warmupReady = !this.committedEnvGiDemand || this.getReadyEnvOrKickAsync({ ...off, globalIllumination: !off.globalIllumination }) !== null;
    return currentReady && warmupReady;
  }

  private getReadyEnvOrKickAsync(profile: OpaqueDeferredLightingDescriptorProfile, key = envProfileKey(profile)): EnvPipelineEntry | null {
    const existing = this.envPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareEnv(profile, PipelineCompilationPriority.Material).catch(() => undefined);
    // Card D3: HAS_COAT / HAS_TRANSLUCENCY are pure WGSL override constants with identical bind-group
    // layouts. While the narrowed override specialization compiles asynchronously, execute the
    // already-prepared superset (hasCoat=true, hasTranslucency=true) for zero black frames & zero sync stalls.
    const reflFallbacks: Array<OpaqueDeferredLightingDescriptorProfile["reflections"]> =
      profile.reflections === "off"
        ? ["off"]
        : profile.reflections === "base-coat"
          ? ["base-coat", "base"]
          : ["base", "base-coat"];
    for (const r of reflFallbacks) {
      for (const [hc, ht] of [
        [true, true],
        [true, false],
        [false, true],
        [false, false]
      ] as const) {
        const candKey = envProfileKey({ ...profile, reflections: r, hasCoat: hc, hasTranslucency: ht });
        const cand = this.envPipelines.get(candKey);
        if (cand !== undefined && cand.pipeline !== undefined) {
          return cand;
        }
      }
    }
    return null;
  }

  private ensureNeutralLocalDirectView(): GPUTextureView {
    if (this.neutralLocalDirectView !== null) {
      return this.neutralLocalDirectView;
    }
    const tex = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/neutral local direct",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      1,
      1,
      "rgba16float",
      "Opaque deferred/neutral local direct"
    );
    this.neutralLocalDirectTexture = tex;
    this.neutralLocalDirectView = createNativeTextureView(tex);
    return this.neutralLocalDirectView;
  }

  private ensureLocalTermsView(width: number, height: number): GPUTextureView {
    if (
      this.localTermsTexture !== null &&
      this.localTermsView !== null &&
      this.localTermsSize[0] === width &&
      this.localTermsSize[1] === height
    ) {
      return this.localTermsView;
    }
    this.releaseTracked(this.localTermsTexture);
    this.localTermsTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/local lobe RGB terms (capture-only)",
        size: [width, height],
        format: "rgba32uint",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      }),
      width,
      height,
      "rgba32uint",
      "Opaque deferred/local lobe RGB terms (capture-only)",
      "OpaqueDeferredLighting",
      "profiler"
    );
    this.localTermsView = createNativeTextureView(this.localTermsTexture);
    this.localTermsSize = [width, height];
    this.bindGroups.clear();
    return this.localTermsView;
  }

  private ensureNeutralLocalTermsView(): GPUTextureView {
    if (this.neutralLocalTermsView !== null) {
      return this.neutralLocalTermsView;
    }
    this.neutralLocalTermsTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/neutral local lobe RGB terms (capture-only)",
        size: [1, 1],
        format: "rgba32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      1,
      1,
      "rgba32uint",
      "Opaque deferred/neutral local lobe RGB terms (capture-only)",
      "OpaqueDeferredLighting",
      "profiler"
    );
    this.neutralLocalTermsView = createNativeTextureView(this.neutralLocalTermsTexture);
    return this.neutralLocalTermsView;
  }

  private ensureParamsBuffer(): GPUBuffer {
    if (this.paramsBuffer === null) {
      this.paramsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "Opaque deferred/reflection params",
          size: 32,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        }),
        32,
        "Opaque deferred/reflection params"
      );
    }
    return this.paramsBuffer;
  }

  private ensureGiGapStatsBuffer(): GPUBuffer {
    if (this.giGapStatsBuffer === null) {
      this.giGapStatsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "Opaque deferred/GI sub-probe gap stats",
          size: OPAQUE_DEFERRED_GI_GAP_STATS_BYTES,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        }),
        OPAQUE_DEFERRED_GI_GAP_STATS_BYTES,
        "Opaque deferred/GI sub-probe gap stats",
        "OpaqueDeferredLighting",
        "work-cache"
      );
    }
    return this.giGapStatsBuffer;
  }

  private destroyGiGapStatsBuffer(immediate = false): void {
    if (this.giGapStatsBuffer !== null) {
      this.releaseTracked(this.giGapStatsBuffer, immediate);
      this.giGapStatsBuffer = null;
      this.bindGroups.clear();
    }
  }

  private ensureLtcLutEntries(): readonly GPUBindGroupEntry[] {
    if (this.ltcLutEntries !== null) {
      return this.ltcLutEntries;
    }
    const lutTex = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/LTC GGX LUT 2d-array",
        size: [LTC_GGX_TEX_DIM, LTC_GGX_TEX_DIM, LTC_GGX_TEX_LAYERS],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      }),
      LTC_GGX_TEX_DIM,
      LTC_GGX_TEX_DIM,
      "rgba16float",
      "Opaque deferred/LTC GGX LUT 2d-array",
      "OpaqueDeferredLighting",
      "resident",
      LTC_GGX_TEX_LAYERS
    );
    this.device.queue.writeTexture(
      { texture: lutTex },
      createLtcGgxLutData(),
      { bytesPerRow: LTC_GGX_TEX_DIM * 8, rowsPerImage: LTC_GGX_TEX_DIM },
      [LTC_GGX_TEX_DIM, LTC_GGX_TEX_DIM, LTC_GGX_TEX_LAYERS]
    );
    const sampler = this.device.createSampler({
      label: "Opaque deferred/LTC GGX LUT sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.ltcLutTexture = lutTex;
    this.ltcLutEntries = [
      {
        binding: NATIVE_LTC_LUT_BINDING,
        resource: lutTex.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: LTC_GGX_TEX_LAYERS })
      },
      { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, resource: sampler }
    ];
    return this.ltcLutEntries;
  }

  private ensureLocalVsmCompareEntry(): GPUBindGroupEntry {
    if (this.localVsmCompareEntry !== null) {
      return this.localVsmCompareEntry;
    }
    const sampler = this.device.createSampler({
      label: "Opaque deferred/Local VSM compare sampler",
      minFilter: "linear",
      magFilter: "linear",
      compare: "greater-equal",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.localVsmCompareEntry = { binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING, resource: sampler };
    return this.localVsmCompareEntry;
  }

  private ensureDummyGiOctView(): GPUTextureView {
    if (this.dummyGiOctView !== null) {
      return this.dummyGiOctView;
    }
    this.dummyGiOctTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/dummy GI octFiltered",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      1,
      1,
      "rgba16float",
      "Opaque deferred/dummy GI octFiltered"
    );
    this.dummyGiOctView = createNativeTextureView(this.dummyGiOctTexture);
    return this.dummyGiOctView;
  }

  private ensureDummyGiEnvShView(): GPUTextureView {
    if (this.dummyGiEnvShView !== null) {
      return this.dummyGiEnvShView;
    }
    this.dummyGiEnvShTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/dummy GI env SH",
        size: [1, 1],
        format: "rgba32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING
      }),
      1,
      1,
      "rgba32uint",
      "Opaque deferred/dummy GI env SH"
    );
    this.dummyGiEnvShView = createNativeTextureView(this.dummyGiEnvShTexture);
    return this.dummyGiEnvShView;
  }

  private ensureDummyGiProbeGeomBuffer(): GPUBuffer {
    if (this.dummyGiProbeGeomBuffer !== null) {
      return this.dummyGiProbeGeomBuffer;
    }
    this.dummyGiProbeGeomBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/dummy GI probe geometry",
        size: 32,
        usage: GPUBufferUsage.STORAGE
      }),
      32,
      "Opaque deferred/dummy GI probe geometry"
    );
    return this.dummyGiProbeGeomBuffer;
  }

  private ensureHalfGiLinearSampler(): GPUSampler {
    if (this.halfGiLinearSampler !== null) {
      return this.halfGiLinearSampler;
    }
    this.halfGiLinearSampler = this.device.createSampler({
      label: "Opaque deferred/half-res GI oct sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    return this.halfGiLinearSampler;
  }

  encode(
    encoder: GPUCommandEncoder,
    frame: {
      readonly profile: OpaqueDeferredLightingDescriptorProfile;
      readonly width: number;
      readonly height: number;
      readonly settings: GPUBuffer;
      readonly deferredGbuf: {
        readonly rt0View: GPUTextureView;
        readonly rt1View: GPUTextureView;
        readonly rt2View: GPUTextureView;
        readonly reflectionLobesView: GPUTextureView;
        readonly closurePoolBuffer: GPUBuffer;
        readonly closureCtrlBuffer?: GPUBuffer;
      };
      readonly consumeLocalClosureWaves?: (consume: ClosureWaveConsumer) => void;
      readonly deferredLocalDirect?: GPUTexture;
      readonly depth: GPUTexture;
      readonly depthPyramid?: GPUTexture;
      readonly sunShadowMask?: GPUTexture;
      readonly hdr: GPUTexture;
      readonly reactive: GPUTexture;
      readonly lightingEntries: readonly GPUBindGroupEntry[];
      readonly hasActiveSunShadows?: boolean;
      readonly hasActiveLocalPassWork?: boolean;
      readonly hasActiveLocalShadows?: boolean;
      readonly hasShadowedLocalSources?:boolean;
      readonly hasActiveLocalContactShadows?: boolean;
      readonly hasShadowedRectAreaLights?: boolean;
      readonly hasShadowedSpotCoverageRisk?: boolean;
      readonly hasUnshadowedRectAreaLights?: boolean;
      readonly hasPunctualLocalLights?: boolean;
      readonly hasIndependentSourceClosures?: boolean;
      readonly hasAuthoredSourceRadiometry?: boolean;
      readonly authoredSourceShadowsRequired?: boolean;
      readonly independentSourceShadowsRequired?: boolean;
      readonly activeShadowedRectAreaLightCount?: number;
      readonly hasDirectionalLights?: boolean;
      readonly admittedLocalLightCount?: number;
      readonly localLightsOverlapTransparentCasters?: boolean;
      readonly broadUncertainRisk?: GiBroadUncertainRiskResources|null;
      readonly hasMovingInstances?: boolean;
      readonly autoExposureEnabled?: boolean;
      readonly cameraUnjitteredViewProj?: ArrayLike<number>;
      readonly lightRevision?: number;
      readonly lightTopologyRevision?: number;
      readonly restirReset?: boolean;
      readonly frameIndex?: number;
      readonly preExposure?: number;
      readonly preExposureBuffer?: GPUBuffer;
      readonly temporalSeedView?: GPUBuffer;
      readonly temporalIdentity?: GPUTexture;
      readonly temporalJitter?: readonly [number, number];
      readonly previousDepth?: GPUTexture;
      readonly shadowQuery?: GiSceneQuery | null;
      readonly command?: GPUCommandContext;
      readonly hasCoat?: boolean;
      readonly hasTranslucency?: boolean;
      readonly hasAmbientFill?: boolean;
      readonly hasDebugView?: boolean;
      readonly reflectionResolved?: SssrResolvedProduct;
      readonly hasActiveGlobalIllumination?: boolean;
      readonly giOctFiltered?: GPUTexture;
      readonly giProbeGeometry?: GPUBuffer;
      readonly giEnvDiffuse?: GPUTexture;
      readonly giEnvVisibility?: GPUTexture;
      readonly disableProvisionalGiGapFill?: boolean;
      readonly giWorldCandidate?: boolean;
      readonly giFade?: number;
      readonly vbaoParams?: InlineVbaoParamsInput;
    }
  ): OpaqueDeferredWaveSpillContext | null {
    // A failed/partial encode must not advertise the preceding capture.
    this.lightingTermsInfo = null;
    this.directDemandReceipt.active=false;this.directDemandReceipt.buffer=null;this.directDemandReceipt.detProducer=false;
    const groupsX = Math.ceil(frame.width / 8);
    const groupsY = Math.ceil(frame.height / 8);
    const depthView = createNativeTextureView(frame.depth);
    const closureCtrlBuffer = frame.deferredGbuf.closureCtrlBuffer ?? this.ensureDummyClosureCtrlBuffer();
    let waveLocal: OpaqueDeferredWaveSpillContext["local"];
    let replayEnvironment = false;
    const debugView = frame.hasDebugView ?? frame.profile.debugView ?? false;
    const termsBytes = frame.width * frame.height * OPAQUE_DEFERRED_LIGHTING_TERMS_BYTES;
    const termsExtBytes = frame.width * frame.height * OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BYTES;
    const lightingTerms =
      lightingTermsCaptureArmed() &&
      !debugView &&
      termsBytes <= this.device.limits.maxStorageBufferBindingSize &&
      termsExtBytes <= this.device.limits.maxStorageBufferBindingSize;
    const wantVisible = false;
    let ranLocalPass = false;
    let ranLocalWorld = false;

    // Pass 2A: Unified 2-Way Local Light Routing (`Direct` vs `MegaLightsV2`; ReSTIR Mode A/B retired).
    if (
      frame.profile.localLights &&
      frame.hasActiveLocalPassWork !== false &&
      frame.deferredLocalDirect !== undefined
    ) {
      ranLocalPass = true;
      const localShadows = frame.profile.localShadows && frame.hasActiveLocalShadows !== false;
      const localContactShadows =
        frame.profile.localContactShadows && frame.hasActiveLocalContactShadows !== false;
      const localTerms = lightingTerms;
      const localTermsView = localTerms ? this.ensureLocalTermsView(frame.width, frame.height) : null;
      const admitted = frame.admittedLocalLightCount ?? 0;
      const hasShadowedRect = frame.hasShadowedRectAreaLights === true;
      const hasUnshadowedRect = frame.hasUnshadowedRectAreaLights === true;
      const hasRectLights = hasShadowedRect || hasUnshadowedRect;
      const localProfile: OpaqueDeferredLightingDescriptorProfile =
        localShadows === frame.profile.localShadows &&
        localContactShadows === frame.profile.localContactShadows &&
        localTerms === (frame.profile.lightingTerms === true) &&
        hasRectLights === (frame.profile.hasRectAreaLights !== false)
          ? frame.profile
          : {
              ...frame.profile,
              localShadows,
              localContactShadows,
              hasRectAreaLights: hasRectLights,
              lightingTerms: localTerms
            };
      const cwbvhReady =
        this.canUseInlineShadowCwbvh() &&
        frame.shadowQuery != null &&
        frame.shadowQuery.shadowInlineReady &&
        frame.command !== undefined;
      const transmissiveLocal =
        localShadows &&
        cwbvhReady &&
        Boolean(frame.shadowQuery?.hasTransparentShadowCasters) &&
        (frame.localLightsOverlapTransparentCasters ?? false);
      const routing = selectLocalLightRouting({
        localLightCount: admitted,
        hasDirectionalLights: frame.hasDirectionalLights === true,
        hasShadowedRectAreaLights: hasShadowedRect,
        hasShadowedSpotCoverageRisk: frame.hasShadowedSpotCoverageRisk,
        hasLocalShadows: localShadows,
        hasShadowedLocalSources:frame.hasShadowedLocalSources,
        hasTransmissiveShadowCasters: transmissiveLocal,
        hasIndependentSourceClosures: frame.hasIndependentSourceClosures,
        hasAuthoredSourceRadiometry: frame.hasAuthoredSourceRadiometry
      });
      const independentSource=frame.hasIndependentSourceClosures===true;
      const authoredSource=frame.hasAuthoredSourceRadiometry===true;
      const needsAuthoredWorld=authoredSource && frame.authoredSourceShadowsRequired===true;
      const needsIndependentWorld=(independentSource && frame.independentSourceShadowsRequired===true)||needsAuthoredWorld;
      const useMegaLightsV2 = routing === "megaLightsV2";

      const localG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9]);
      if (localProfile.localShadows) {
        localG1Wanted.add(10);
      }
      if (localProfile.localContactShadows && !useMegaLightsV2) {
        localG1Wanted.add(NATIVE_LOCAL_CONTACT_SHADOW_BINDING);
      }

      if (useMegaLightsV2) {
        this.destroyLocalVsmVisBuffer();
        this.destroyLocalExtResources();
        const revertRoofline = captureAmortizationOff("revert.m2-megalights-roofline");
        const compactSort = !revertRoofline;
        const transmissive =
          cwbvhReady &&
          Boolean(frame.shadowQuery?.hasTransparentShadowCasters) &&
          (frame.localLightsOverlapTransparentCasters ?? true);
        const hasDetRect = hasRectLights;
        const risk=frame.broadUncertainRisk;
        const riskReady=risk!=null&&risk.commandId===frame.command?.id&&risk.lease>0&&risk.size>=16;
        const riskEntry:GPUBindGroupEntry={binding:11,resource:riskReady?{buffer:risk.buffer,size:risk.size}:{buffer:closureCtrlBuffer}};
        const hasPunctualLights = frame.hasPunctualLocalLights ?? true;
        const hasVsmAtlasEntry = localShadows && frame.lightingEntries.some((entry) => entry.binding === 10);
        const wantDetWork =
          (hasVsmAtlasEntry && (hasPunctualLights || hasShadowedRect)) ||
          frame.hasDirectionalLights === true ||
          frame.hasUnshadowedRectAreaLights === true;
        const compiledDetVsmVis =
          wantDetWork && hasVsmAtlasEntry
            ? this.getReadyMegaLightsV2DetVsmVisOrKickAsync(hasShadowedRect)
            : null;
        const compiledDetDirect = wantDetWork
          ? this.getReadyMegaLightsV2DetDirectOrKickAsync(hasVsmAtlasEntry, hasDetRect, hasShadowedRect, authoredSource, independentSource, frame.hasDirectionalLights === true, hasPunctualLights)
          : null;
        const hasDetWork =
          wantDetWork &&
          compiledDetDirect !== null &&
          (!hasVsmAtlasEntry || compiledDetVsmVis !== null);
        const allStochastic = !hasDetWork;
        const revertDemandSkip = captureAmortizationOff("revert.transport-direct-demand-skip");
        const tiles16 = Math.ceil(frame.width / 16) * Math.ceil(frame.height / 16);
        const maxWgPerDim = this.device.limits?.maxComputeWorkgroupsPerDimension ?? 65535;
        const sparseStoch =
          compactSort &&
          hasDetWork &&
          !allStochastic &&
          !revertDemandSkip &&
          (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 10 &&
          tiles16 * 4 <= maxWgPerDim;
        const compiledStochTileScan = sparseStoch ? this.getReadyMegaLightsV2StochTileScanOrKickAsync() : null;
        const compiledRayGen = this.getReadyMegaLightsV2StochRayGenOrKickAsync(compactSort, sparseStoch);
        const compiledTraceFinalize = compactSort ? this.getReadyMegaLightsV2TraceFinalizeOrKickAsync() : null;
        const compiledBinScatter = compactSort ? this.getReadyMegaLightsV2BinScatterOrKickAsync() : null;
        const compiledLitFinalize = compactSort ? this.getReadyMegaLightsV2LitFinalizeOrKickAsync() : null;
        const useRayGenRisk = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 9;
        const compiledLocalVsmStoch =
          compactSort && allStochastic && hasVsmAtlasEntry && useRayGenRisk && riskReady
            ? this.getReadyMegaLightsV2LocalVsmStochOrKickAsync()
            : null;
        const hasAlphaOmm = cwbvhReady && Boolean(frame.shadowQuery?.hasAlphaOmmShadowCasters);
        const alphaDomain=Math.ceil(frame.width/2)*(compactSort?Math.ceil(frame.height/2):frame.height);
        const alphaSource=cwbvhReady && frame.shadowQuery!.hasAlphaTestedShadowCasters && this.device.limits.maxStorageBuffersPerShaderStage>=16
          ? frame.shadowQuery!.resolveInlineShadowAlpha(frame.command!,alphaDomain):null;
        const alphaResolve=alphaSource!==null?this.getReadyMegaLightsAlphaResolve(compactSort):null;
        const queryWpo=cwbvhReady&&frame.shadowQuery!.hasWindGeometry,queryPartial=cwbvhReady&&frame.shadowQuery!.hasMissingSubtrees;
        const exactTrace=alphaResolve!==null?this.getReadyMegaLightsV2TraceOrKickAsync(transmissive,compactSort,hasAlphaOmm,true,queryWpo,queryPartial):null;
        const useExactAlpha=alphaSource!==null&&alphaResolve!==null&&exactTrace!==null;
        const compiledTrace = useExactAlpha ? exactTrace : cwbvhReady
          ? this.getReadyMegaLightsV2TraceOrKickAsync(transmissive, compactSort, hasAlphaOmm,false,queryWpo,queryPartial)
          : null;
        const compiledShadeLit = this.getReadyMegaLightsV2ShadeLitStochOrKickAsync(
          compactSort,
          hasRectLights,
          hasPunctualLights
        );
        const compiledTemporalPingPong = this.getReadyMegaLightsV2TemporalOrKickAsync(false, sparseStoch);
        const compiledTemporalInPlace = compactSort ? this.getReadyMegaLightsV2TemporalOrKickAsync(true, sparseStoch) : null;
        const canSplitDetUpsample = sparseStoch && !localTerms;
        const compiledDetUpsample = canSplitDetUpsample ? this.getReadyMegaLightsV2DetUpsampleOrKickAsync() : null;
        const compiledReblurSparse = canSplitDetUpsample ? this.getReadyMegaLightsV2ReblurOrKickAsync(false, true) : null;
        const useSplitDetUpsample =
          canSplitDetUpsample && compiledDetUpsample !== null && compiledReblurSparse !== null;
        const compiledReblur = useSplitDetUpsample
          ? compiledReblurSparse
          : this.getReadyMegaLightsV2ReblurOrKickAsync(localTerms, false);
        if (
          (hasDetWork && compiledDetDirect === null) ||
          (sparseStoch && compiledStochTileScan === null) ||
          compiledRayGen === null ||
          compiledShadeLit === null ||
          compiledTemporalPingPong === null ||
          compiledReblur === null ||
          (compactSort && (compiledTraceFinalize === null || compiledBinScatter === null || compiledLitFinalize === null)) ||
          (cwbvhReady && compiledTrace === null) ||
          (needsIndependentWorld && (!cwbvhReady || compiledTrace === null)) ||
          (needsAuthoredWorld && frame.shadowQuery?.hasAlphaTestedShadowCasters && !useExactAlpha)
        ) {
          ranLocalPass = false;
        } else {
          const visibleTailBytes=megaLightsPrimaryDirectTailBytes(frame.width,frame.height);
          const visibleBytes=megaLightsDetRadianceBufferBytes(frame.width*frame.height)+visibleTailBytes;
          const rayBase=Math.max(16,Math.ceil(frame.width/2)*(compactSort?Math.ceil(frame.height/2):frame.height)*MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL);
          const visible=wantVisible&&Math.max(visibleBytes,rayBase+visibleTailBytes)<=this.device.limits.maxStorageBufferBindingSize;
          const hist = this.ensureMegaLightsV2History(frame.width, frame.height, compactSort, visible, hasDetWork, hasVsmAtlasEntry);
          if(visible){const detBase=megaLightsDetRadianceBufferBytes(frame.width*frame.height);encoder.clearBuffer(hist.rayReqBuffer,rayBase,visibleTailBytes);encoder.clearBuffer(hist.detBuffer,detBase,visibleTailBytes);}
          const traceG1 =
            cwbvhReady && compiledTrace !== null
              ? frame.shadowQuery!.encodeInlineShadowGroup(frame.command!, compiledTrace.layouts[1]!)
              : null;
          const runTrace = cwbvhReady && traceG1 !== null;
          if (needsIndependentWorld && !runTrace) {
            // A sampled finite emitter with authored source shadows cannot use a center VSM or no-shadow result.
            ranLocalPass = false;
          } else {
          ranLocalWorld = runTrace;
          const resetHistory =
            !this.megaV2HistoryValid ||
            hist.resized ||
            frame.restirReset === true ||
            frame.temporalSeedView === undefined ||
            runTrace !== this.megaV2LastCwbvhActive ||
            hasDetWork !== this.megaV2LastHasDetWork ||
            independentSource !== this.megaV2LastIndependentSource ||
            authoredSource !== this.megaV2LastAuthoredSource ||
            (frame.lightTopologyRevision !== undefined &&
              frame.lightTopologyRevision !== this.megaV2LastTopologyRevision);
          const lightsMoved =
            !resetHistory &&
            frame.lightRevision !== undefined &&
            this.megaV2LastLightRevision !== -1 &&
            frame.lightRevision !== this.megaV2LastLightRevision;
          const vp = frame.cameraUnjitteredViewProj;
          let cameraStatic = false;
          if (!resetHistory && vp !== undefined && vp.length >= 16 && this.megaV2PrevUnjitteredVp !== null) {
            cameraStatic = true;
            for (let i = 0; i < 16; i++) {
              if (Math.abs((vp[i] ?? 0) - this.megaV2PrevUnjitteredVp[i]!) > 1e-6) {
                cameraStatic = false;
                break;
              }
            }
          }
          if (vp !== undefined && vp.length >= 16) {
            if (this.megaV2PrevUnjitteredVp === null) {
              this.megaV2PrevUnjitteredVp = new Float32Array(16);
            }
            for (let i = 0; i < 16; i++) {
              this.megaV2PrevUnjitteredVp[i] = vp[i] ?? 0;
            }
          } else {
            this.megaV2PrevUnjitteredVp = null;
          }
          const preExposure = Math.min(Math.max(frame.preExposure ?? 1.0, 1e-6), 1e6);
          const prevPreExposure = resetHistory ? preExposure : this.megaV2LastPreExposure;
          const gpuPreExpBuf =
            frame.preExposure === undefined && frame.preExposureBuffer !== undefined
              ? frame.preExposureBuffer
              : null;
          const currJitter: readonly [number, number] = frame.temporalJitter ?? [0, 0];
          const prevJitter: readonly [number, number] = resetHistory ? currJitter : this.megaV2PrevJitter;
          const jitterDeltaPx: readonly [number, number] = [
            currJitter[0] - prevJitter[0],
            currJitter[1] - prevJitter[1]
          ];
          const jitterStatic = Math.abs(jitterDeltaPx[0]) <= 0.02 && Math.abs(jitterDeltaPx[1]) <= 0.02;
          const staticInPlace =
            compactSort &&
            compiledTemporalInPlace !== null &&
            !resetHistory &&
            !lightsMoved &&
            cameraStatic &&
            jitterStatic &&
            frame.hasMovingInstances !== true &&
            frame.autoExposureEnabled !== true &&
            gpuPreExpBuf === null &&
            Math.abs(preExposure - prevPreExposure) <= 1e-4 * Math.max(prevPreExposure, 1e-6);
          const paramsBuf = this.ensureMegaV2ParamsBuffer();
          const hasPrevDepth = frame.previousDepth !== undefined;
          if (resetHistory || !cameraStatic || lightsMoved) {
            this.megaV2StaticFrames = 0;
          } else {
            this.megaV2StaticFrames = Math.min(this.megaV2StaticFrames + 1, 1024);
          }
          const staticStep = compactSort ? 2 : 1;
          const rawStaticAlpha = Math.max(
            0.04,
            1.0 / (1.0 + Math.min(24, Math.floor(this.megaV2StaticFrames / staticStep)))
          );
          const adaptiveStaticAlpha =
            frame.hasMovingInstances === true ? Math.max(0.08, rawStaticAlpha) : rawStaticAlpha;
          const dynamicLightsOrCasters = lightsMoved;
          const historyAlpha = lightsMoved
            ? compactSort
              ? 0.68
              : 0.60
            : !cameraStatic
              ? 0.14
              : adaptiveStaticAlpha;
          const encodedFrame=(frame.frameIndex??this.megaV2FrameCounter)>>>0;
          const packed = packMegaLightsV2Params(
            {
              rayEndBiasM: MEGALIGHTS_V2_RAY_END_BIAS_M,
              // Unbiased running average on static frames (converges cleanly to ~44 effective samples),
              // 0.14 on pure camera motion, and 0.75-0.82 + 2x2 quad share on moving lights/casters (~0.25 frame lag).
              historyAlpha,
              preExposure,
              prevPreExposure,
              frameIndex:encodedFrame,
              cwbvhActive: runTrace,
              localVsmActive: compiledLocalVsmStoch !== null,
              riskLease:riskReady?risk.lease:0,
              temporalValid: !resetHistory,
              hasPrevDepth,
              hasTransparent: transmissive,
              allStochastic,
              independentSource,
              hasDet: hasDetWork,
              compactSort,
              lightsMoved: dynamicLightsOrCasters,
              revertM2fLocal: captureAmortizationOff("revert.m2f-megalights-local"),
              revertDemandSkip,
              admittedLightCount: admitted,
              jitterDeltaPx
            },
            this.megaV2ParamsData
          );
          this.device.queue.writeBuffer(paramsBuf, 0, packed);
          if (compactSort) {
            this.device.queue.writeBuffer(hist.countsBuffer, 0, ML_COUNTS_RESET);
            this.device.queue.writeBuffer(hist.indirectBuffer, 0, ML_INDIRECT_RESET);
          }
          const prevPreExpBuf = gpuPreExpBuf !== null ? this.ensureMegaV2PrevPreExposureBuffer() : null;
          if (gpuPreExpBuf !== null && prevPreExpBuf !== null) {
            encoder.copyBufferToBuffer(gpuPreExpBuf, 0, paramsBuf, 8, 4);
            encoder.copyBufferToBuffer(resetHistory ? gpuPreExpBuf : prevPreExpBuf, 0, paramsBuf, 12, 4);
          }

          const seedViewBuf = frame.temporalSeedView ?? this.ensureDummyTemporalSeedViewBuffer();
          const prevDepthView =
            frame.previousDepth !== undefined
              ? createNativeTextureView(frame.previousDepth)
              : this.ensureDummyPrevDepthView();
          const halfW = Math.max(1, (frame.width + 1) >> 1);
          const halfGroupsX = Math.ceil(halfW / 8);
          const rayGenGroupsY = compactSort ? Math.ceil(Math.max(1, (frame.height + 1) >> 1) / 8) : groupsY;

          // Stage 1 (Scope 382): [optional DetDirect] + parallel StochRayGen + 64-bin global sort.
          const rayGenG0 = this.bindGroups.create(this.device, {
            layout: compiledRayGen.layouts[0]!,
            entries: [
              { binding: 0, resource: { buffer: frame.settings } },
              { binding: 1, resource: depthView },
              { binding: 2, resource: frame.deferredGbuf.rt1View },
              { binding: 3, resource: frame.deferredGbuf.rt2View },
              { binding: 4, resource: { buffer: paramsBuf } },
              { binding: 5, resource: frame.deferredGbuf.reflectionLobesView },
              { binding: 6, resource: { buffer: hist.rayReqBuffer } },
              { binding: 11, resource: { buffer: hist.detBuffer } },
              ...(useRayGenRisk
                ? [{ binding: 12, resource: riskReady ? { buffer: risk!.buffer, size: risk!.size } : { buffer: closureCtrlBuffer } }]
                : []),
              ...(sparseStoch ? [{ binding: 13, resource: { buffer: hist.stochTileBuffer } }] : []),
              ...(compactSort
                ? [
                    { binding: 7, resource: { buffer: hist.sortedIdsBuffer } },
                    { binding: 8, resource: { buffer: hist.litIdsBuffer } },
                    { binding: 9, resource: { buffer: hist.countsBuffer } }
                  ]
                : [])
            ]
          });
          const stochG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9]);
          const rayGenG1 = this.bindGroups.create(this.device, {
            layout: compiledRayGen.layouts[1]!,
            entries: frame.lightingEntries.filter((entry) => stochG1Wanted.has(entry.binding))
          });
          const detDemandOffsetBytes = megaLightsRadianceBufferBytes(frame.width * frame.height);
          const detDemandBytes = Math.ceil((frame.width * frame.height) / 32) * 4;
          if (!(hasDetWork && compiledDetDirect !== null) && this.megaV2DetDemandDirty) {
            encoder.clearBuffer(hist.detBuffer, 0, Math.min(hist.detBuffer.size, detDemandOffsetBytes + detDemandBytes));
            this.megaV2DetDemandDirty = false;
          }
          if (hasDetWork && compiledDetDirect !== null) {
            this.device.queue.writeBuffer(hist.detExactJobsBuffer, 0, ML_DET_EXACT_JOBS_RESET);
            encoder.clearBuffer(hist.detBuffer, detDemandOffsetBytes, detDemandBytes);
            encoder.clearBuffer(hist.detExactJobsBuffer, 48, detDemandBytes);
          }
          if (sparseStoch) {
            this.device.queue.writeBuffer(hist.stochTileBuffer, 0, ML_STOCH_TILES_RESET);
            if (resetHistory || !this.megaV2SparsePrev) {
              encoder.clearBuffer(hist.prevHistBuffer);
              encoder.clearBuffer(hist.currHistBuffer);
              encoder.clearBuffer(hist.stochTileBuffer, 32, hist.stochTileStateBytes);
              this.megaV2OtherHistNeedsClear = false;
            } else if (!staticInPlace && this.megaV2OtherHistNeedsClear) {
              encoder.clearBuffer(hist.currHistBuffer);
              this.megaV2OtherHistNeedsClear = false;
            }
          }
          let megaDetWave: OpaqueDeferredWaveSpillContext["local"];
          const prepPass = beginNativeComputePass(encoder, 382, {
            label: "MegaLights/PrepAndDirect"
          });
          if (hasDetWork && compiledDetDirect !== null) {
            this.megaV2DetDemandDirty = true;
            const vsmGroupsX = Math.max(1, Math.ceil(((frame.width + 1) >> 1) / 8));
            const vsmGroupsY = Math.max(1, Math.ceil(((frame.height + 1) >> 1) / 8));
            if (hasVsmAtlasEntry && compiledDetVsmVis !== null) {
              const vsmVisG0 = this.bindGroups.create(this.device, {
                layout: compiledDetVsmVis.layouts[0]!,
                entries: [
                  { binding: 0, resource: { buffer: frame.settings } },
                  { binding: 1, resource: depthView },
                  { binding: 2, resource: frame.deferredGbuf.rt2View },
                  { binding: 3, resource: { buffer: paramsBuf } },
                  { binding: 4, resource: { buffer: hist.detVsmVisBuffer } },
                  riskEntry
                ]
              });
              const vsmVisG1 = this.bindGroups.create(this.device, {
                layout: compiledDetVsmVis.layouts[1]!,
                entries: [
                  ...frame.lightingEntries.filter((entry) => localG1Wanted.has(entry.binding)),
                  this.ensureLocalVsmCompareEntry()
                ]
              });
              prepPass.setPipeline(compiledDetVsmVis.pipeline!);
              prepPass.setBindGroup(0, vsmVisG0);
              prepPass.setBindGroup(1, vsmVisG1);
              prepPass.dispatchWorkgroups(vsmGroupsX, vsmGroupsY);
            }
            const detShadeG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9]);
            const detG1 = this.bindGroups.create(this.device, {
              layout: compiledDetDirect.layouts[1]!,
              entries: [
                ...frame.lightingEntries.filter((entry) => detShadeG1Wanted.has(entry.binding)),
                ...(hasDetRect ? this.ensureLtcLutEntries() : [])
              ]
            });
            const detHalfBaseEntries: GPUBindGroupEntry[] = [
              { binding: 0, resource: { buffer: frame.settings } },
              { binding: 1, resource: frame.deferredGbuf.rt0View },
              { binding: 2, resource: depthView },
              { binding: 3, resource: frame.deferredGbuf.rt1View },
              { binding: 4, resource: frame.deferredGbuf.rt2View },
              { binding: 5, resource: { buffer: paramsBuf } },
              { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
              { binding: 7, resource: { buffer: hist.detHalfBuffer } },
              { binding: 8, resource: { buffer: hist.detBuffer } },
              { binding: 10, resource: { buffer: closureCtrlBuffer } },
              ...(hasVsmAtlasEntry ? [{ binding: 11, resource: { buffer: hist.detVsmVisBuffer } }] : [])
            ];
            const detHalfG0 = this.bindGroups.create(this.device, {
              layout: compiledDetDirect.halfLayouts![0]!,
              entries: [...detHalfBaseEntries, { binding: 9, resource: { buffer: hist.detExactJobsBuffer } }]
            });
            prepPass.setPipeline(compiledDetDirect.halfPipeline!);
            prepPass.setBindGroup(0, detHalfG0);
            prepPass.setBindGroup(1, detG1);
            prepPass.dispatchWorkgroups(vsmGroupsX, vsmGroupsY);

            const detPuncG1 =
              compiledDetDirect.halfPuncLayouts !== undefined
                ? this.bindGroups.create(this.device, {
                    layout: compiledDetDirect.halfPuncLayouts[1]!,
                    entries: frame.lightingEntries.filter((entry) => detShadeG1Wanted.has(entry.binding))
                  })
                : null;
            if (compiledDetDirect.halfPuncPipeline !== undefined && compiledDetDirect.halfPuncLayouts !== undefined && detPuncG1 !== null) {
              const detHalfPuncG0 = this.bindGroups.create(this.device, {
                layout: compiledDetDirect.halfPuncLayouts[0]!,
                entries: detHalfBaseEntries
              });
              prepPass.setPipeline(compiledDetDirect.halfPuncPipeline);
              prepPass.setBindGroup(0, detHalfPuncG0);
              prepPass.setBindGroup(1, detPuncG1);
              prepPass.dispatchWorkgroups(vsmGroupsX, vsmGroupsY);
            }

            const detCommonEntries: GPUBindGroupEntry[] = [
              { binding: 0, resource: { buffer: frame.settings } },
              { binding: 1, resource: frame.deferredGbuf.rt0View },
              { binding: 2, resource: depthView },
              { binding: 3, resource: frame.deferredGbuf.rt1View },
              { binding: 4, resource: frame.deferredGbuf.rt2View },
              { binding: 5, resource: { buffer: paramsBuf } },
              { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
              { binding: 7, resource: { buffer: hist.detBuffer } },
              { binding: 10, resource: { buffer: closureCtrlBuffer } },
              ...(hasVsmAtlasEntry ? [{ binding: 11, resource: { buffer: hist.detVsmVisBuffer } }] : [])
            ];
            const detExactG0 = this.bindGroups.create(this.device, {
              layout: compiledDetDirect.fastLayouts![0]!,
              entries: [...detCommonEntries, { binding: 8, resource: { buffer: hist.detExactJobsBuffer } }]
            });
            const detWaveG0 = this.bindGroups.create(this.device, {
              layout: compiledDetDirect.waveLayouts![0]!,
              entries: detCommonEntries
            });
            prepPass.setPipeline(compiledDetDirect.fastPipeline!);
            prepPass.setBindGroup(0, detExactG0);
            prepPass.setBindGroup(1, detG1);
            prepPass.dispatchWorkgroupsIndirect(hist.detExactJobsBuffer, 0);
            if (compiledDetDirect.fastPuncPipeline !== undefined && detPuncG1 !== null) {
              prepPass.setPipeline(compiledDetDirect.fastPuncPipeline);
              prepPass.setBindGroup(0, detExactG0);
              prepPass.setBindGroup(1, detPuncG1);
              prepPass.dispatchWorkgroupsIndirect(hist.detExactJobsBuffer, 32);
            }
            prepPass.setPipeline(compiledDetDirect.pipeline!);
            prepPass.setBindGroup(0, detExactG0);
            prepPass.setBindGroup(1, detG1);
            prepPass.dispatchWorkgroupsIndirect(hist.detExactJobsBuffer, 16);
            megaDetWave = { pipeline: compiledDetDirect.wavePipeline!, g0: detWaveG0, g1: detG1 };
          }
          if (sparseStoch && compiledStochTileScan !== null) {
            const stochScanG0 = this.bindGroups.create(this.device, {
              layout: compiledStochTileScan.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: { buffer: hist.detBuffer } },
                { binding: 2, resource: { buffer: hist.stochTileBuffer } }
              ]
            });
            prepPass.setPipeline(compiledStochTileScan.pipeline!);
            prepPass.setBindGroup(0, stochScanG0);
            prepPass.dispatchWorkgroups(Math.max(1, Math.ceil(tiles16 / 64)));
          }
          prepPass.setPipeline(compiledRayGen.pipeline!);
          prepPass.setBindGroup(0, rayGenG0);
          prepPass.setBindGroup(1, rayGenG1);
          if (sparseStoch) {
            prepPass.dispatchWorkgroupsIndirect(hist.stochTileBuffer, 0);
          } else {
            prepPass.dispatchWorkgroups(halfGroupsX, rayGenGroupsY);
          }
          if (compactSort && compiledTraceFinalize !== null && compiledBinScatter !== null) {
            const traceFinG0 = this.bindGroups.create(this.device, {
              layout: compiledTraceFinalize.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: hist.countsBuffer } },
                { binding: 1, resource: { buffer: hist.indirectBuffer } }
              ]
            });
            prepPass.setPipeline(compiledTraceFinalize.pipeline!);
            prepPass.setBindGroup(0, traceFinG0);
            prepPass.dispatchWorkgroups(1);

            const binScatterG0 = this.bindGroups.create(this.device, {
              layout: compiledBinScatter.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: hist.countsBuffer } },
                { binding: 1, resource: { buffer: hist.sortedIdsBuffer } }
              ]
            });
            prepPass.setPipeline(compiledBinScatter.pipeline!);
            prepPass.setBindGroup(0, binScatterG0);
            prepPass.dispatchWorkgroupsIndirect(hist.indirectBuffer, 32);
          }
          if (compactSort && compiledLocalVsmStoch !== null) {
            const localVsmG0 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmStoch.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: depthView },
                { binding: 2, resource: frame.deferredGbuf.rt2View },
                { binding: 3, resource: { buffer: paramsBuf } },
                { binding: 4, resource: { buffer: hist.rayReqBuffer } },
                { binding: 5, resource: { buffer: hist.litIdsBuffer } },
                { binding: 6, resource: { buffer: hist.countsBuffer } }
              ]
            });
            const localVsmWanted = new Set<number>([0, 2, 9, 10]);
            const localVsmG1 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmStoch.layouts[1]!,
              entries: [
                ...frame.lightingEntries.filter((entry) => localVsmWanted.has(entry.binding)),
                this.ensureLocalVsmCompareEntry()
              ]
            });
            prepPass.setPipeline(compiledLocalVsmStoch.pipeline!);
            prepPass.setBindGroup(0, localVsmG0);
            prepPass.setBindGroup(1, localVsmG1);
            prepPass.dispatchWorkgroupsIndirect(hist.indirectBuffer, 16);
          }
          prepPass.end();

          const nodeEntry = frame.lightingEntries.find((entry) => entry.binding === 0)!;
          // Stage 2A (Scope 380): MegaLights/Cwbvh8Trace (Compact Indirect 64-bin sorted rays + lit compaction)
          // No stochastic LocalVSM owner: current qualified maps are deterministic.
          const alphaPartition = useExactAlpha && runTrace
            ? alphaSource!.batch.partition(
                frame.command!,
                alphaDomain,
                compactSort ? 32 : 64,
                1,
                compactSort ? hist.countsBuffer : undefined,
                0,
                compactSort && alphaSource!.batch.capacity >= 65536
              )
            : null;
          const alphaAnyHitFrontier = alphaPartition !== null ? alphaSource!.batch.prepareAnyHitFrontier(frame.command!, frame.shadowQuery!) : false;
          if(alphaPartition!==null) alphaSource!.coverage.materials.resetGatedDispatchArgs(frame.command!);
          if (runTrace && compiledTrace !== null && traceG1 !== null) {
            const tracePass = beginNativeComputePass(encoder, 380, {
              label: "MegaLights/Cwbvh8Trace"
            });
            if (runTrace && compiledTrace !== null && traceG1 !== null) {
              const traceG0 = this.bindGroups.create(this.device, {
                layout: compiledTrace.layouts[0]!,
                entries: [
                  { binding: 0, resource: { buffer: frame.settings } },
                  { binding: 1, resource: depthView },
                  { binding: 2, resource: frame.deferredGbuf.rt2View },
                  { binding: 3, resource: { buffer: paramsBuf } },
                  { binding: 4, resource: { buffer: hist.rayReqBuffer } },
                  ...(compactSort
                    ? [
                        { binding: 5, resource: { buffer: hist.sortedIdsBuffer } },
                        { binding: 6, resource: { buffer: hist.countsBuffer } },
                        { binding: 7, resource: { buffer: hist.litIdsBuffer } }
                      ]
                    : []),
                  ...(alphaPartition!==null ? [
                    {binding:8,resource:{buffer:alphaSource!.batch.requests}},
                    {binding:9,resource:{buffer:alphaSource!.batch.args}},
                    {binding:10,resource:{buffer:alphaPartition.args,size:16}}
                  ] : [])
                ]
              });
              if(alphaPartition!==null && alphaSource!==null && alphaResolve!==null) {
                const batch=alphaSource.batch;
                const r0=this.bindGroups.create(this.device,{layout:alphaResolve.layouts[0]!,entries:[
                  {binding:0,resource:{buffer:hist.rayReqBuffer}},
                  ...(compactSort?[{binding:1,resource:{buffer:hist.countsBuffer}},{binding:2,resource:{buffer:hist.litIdsBuffer}}]:[])
                ]});
                const r1=this.bindGroups.create(this.device,{layout:alphaResolve.layouts[1]!,entries:[
                  {binding:0,resource:{buffer:batch.requests}},{binding:1,resource:{buffer:batch.state}},{binding:2,resource:{buffer:batch.args,size:16}}
                ]});
                alphaPartition.encode(tracePass);
                for(let c=0;c<alphaPartition.chunks;c++) {
                  const offset=c*alphaPartition.stride;
                  const chunkGate={buffer:alphaPartition.args,offset:offset+16};
                  batch.reset(frame.command!,tracePass,chunkGate);
                  tracePass.setPipeline(compiledTrace.pipeline!);tracePass.setBindGroup(0,traceG0,[offset]);tracePass.setBindGroup(1,traceG1);
                  tracePass.dispatchWorkgroupsIndirect(alphaPartition.args,offset);
                  if(batch.encode(frame.command!,tracePass,frame.shadowQuery!,alphaSource.coverage.materials,alphaSource.feedback,chunkGate,alphaAnyHitFrontier)) {
                    tracePass.setPipeline(alphaResolve.pipeline!);tracePass.setBindGroup(0,r0);tracePass.setBindGroup(1,r1);
                    tracePass.dispatchWorkgroupsIndirect(batch.args,0);
                  }
                }
              } else {
                tracePass.setPipeline(compiledTrace.pipeline!);
                tracePass.setBindGroup(0, traceG0);
                tracePass.setBindGroup(1, traceG1);
                if (compactSort) tracePass.dispatchWorkgroupsIndirect(hist.indirectBuffer, 0);
                else tracePass.dispatchWorkgroups(halfGroupsX, groupsY, 1);
              }
              if(compactSort && compiledLitFinalize!==null) {
                const finG0=this.bindGroups.create(this.device,{layout:compiledLitFinalize.layouts[0]!,entries:[
                  {binding:0,resource:{buffer:hist.countsBuffer}},
                  {binding:1,resource:{buffer:hist.indirectBuffer}}
                ]});
                tracePass.setPipeline(compiledLitFinalize.pipeline!);tracePass.setBindGroup(0,finG0);tracePass.dispatchWorkgroups(1);
              }
            }
            tracePass.end();
          }

          // Stage 2B (Scope 383): MegaLights/ShadeLitStoch (Compact Indirect ONLY lit quads, 0 VSM VGPRs!).
          const shadeLitG0 = this.bindGroups.create(this.device, {
            layout: compiledShadeLit.layouts[0]!,
            entries: [
              { binding: 0, resource: { buffer: frame.settings } },
              { binding: 1, resource: frame.deferredGbuf.rt0View },
              { binding: 2, resource: depthView },
              { binding: 3, resource: frame.deferredGbuf.rt1View },
              { binding: 4, resource: frame.deferredGbuf.rt2View },
              { binding: 5, resource: { buffer: paramsBuf } },
              { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
              { binding: 7, resource: { buffer: hist.rayReqBuffer } },
              { binding: 10, resource: { buffer: closureCtrlBuffer } },
              ...(compactSort
                ? [
                    { binding: 8, resource: { buffer: hist.litIdsBuffer } },
                    { binding: 9, resource: { buffer: hist.countsBuffer } }
                  ]
                : [])
            ]
          });
          const shadeLitG1 = this.bindGroups.create(this.device, {
            layout: compiledShadeLit.layouts[1]!,
            entries: [nodeEntry, ...(hasRectLights ? this.ensureLtcLutEntries() : [])]
          });
          const shadeLitPass = beginNativeComputePass(encoder, 383, {
            label: "MegaLights/ShadeLitStoch"
          });
          shadeLitPass.setPipeline(compiledShadeLit.pipeline!);
          shadeLitPass.setBindGroup(0, shadeLitG0);
          shadeLitPass.setBindGroup(1, shadeLitG1);
          if (compactSort) {
            shadeLitPass.dispatchWorkgroupsIndirect(hist.indirectBuffer, 16);
          } else {
            shadeLitPass.dispatchWorkgroups(halfGroupsX, groupsY, 1);
          }
          shadeLitPass.end();

          if (frame.consumeLocalClosureWaves !== undefined) {
            const shadeWave = { pipeline: compiledShadeLit.wavePipeline!, g0: shadeLitG0, g1: shadeLitG1 };
            // Complete the frame's samples before either temporal or spatial filtering reads them.
            frame.consumeLocalClosureWaves((pass, indirect, offset) => {
              if (megaDetWave !== undefined) {
                this.dispatchClosureWave(pass, megaDetWave, indirect, offset);
              }
              this.dispatchClosureWave(pass, shadeWave, indirect, offset);
            });
            replayEnvironment = true;
          }

          // Stage 3 (Scope 374): Clean split TemporalAccum (in-place 75%-skip on static camera vs full ping-pong
          // on motion) + standalone 16x16 ReBLUR-lite (18x18 LDS, <= 24 VGPR, 0 L2 thrash, packed vec2u history).
          const shadingViewEntry = frame.lightingEntries.find((entry) => entry.binding === 4)!;
          const resolvedHistBuffer = staticInPlace ? hist.prevHistBuffer : hist.currHistBuffer;
          const groups16X = Math.ceil(frame.width / 16);
          const groups16Y = Math.ceil(frame.height / 16);
          const reblurPass = beginNativeComputePass(encoder, 374, {
            label: "MegaLights/TemporalAndReBlurLite"
          });
          if (staticInPlace) {
            const tempG0 = this.bindGroups.create(this.device, {
              layout: compiledTemporalInPlace!.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: depthView },
                { binding: 2, resource: prevDepthView },
                { binding: 3, resource: frame.deferredGbuf.rt1View },
                { binding: 4, resource: frame.deferredGbuf.rt2View },
                { binding: 5, resource: { buffer: paramsBuf } },
                { binding: 6, resource: { buffer: hist.prevHistBuffer } },
                { binding: 7, resource: { buffer: hist.rayReqBuffer } },
                { binding: 8, resource: shadingViewEntry.resource },
                { binding: 9, resource: { buffer: hist.detBuffer } },
                ...(sparseStoch ? [{ binding: 12, resource: { buffer: hist.stochTileBuffer } }] : [])
              ]
            });
            reblurPass.setPipeline(compiledTemporalInPlace!.pipeline!);
            reblurPass.setBindGroup(0, tempG0);
            if (sparseStoch) {
              reblurPass.dispatchWorkgroupsIndirect(hist.stochTileBuffer, 16);
            } else {
              reblurPass.dispatchWorkgroups(groupsX, groupsY);
            }
          } else {
            const tempG0 = this.bindGroups.create(this.device, {
              layout: compiledTemporalPingPong.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: depthView },
                { binding: 2, resource: prevDepthView },
                { binding: 3, resource: frame.deferredGbuf.rt1View },
                { binding: 4, resource: frame.deferredGbuf.rt2View },
                { binding: 5, resource: { buffer: paramsBuf } },
                { binding: 6, resource: { buffer: seedViewBuf } },
                { binding: 7, resource: { buffer: hist.prevHistBuffer } },
                { binding: 8, resource: { buffer: hist.currHistBuffer } },
                { binding: 9, resource: { buffer: hist.rayReqBuffer } },
                { binding: 10, resource: shadingViewEntry.resource },
                { binding: 11, resource: { buffer: hist.detBuffer } },
                ...(sparseStoch ? [{ binding: 12, resource: { buffer: hist.stochTileBuffer } }] : [])
              ]
            });
            reblurPass.setPipeline(compiledTemporalPingPong.pipeline!);
            reblurPass.setBindGroup(0, tempG0);
            if (sparseStoch) {
              reblurPass.dispatchWorkgroupsIndirect(hist.stochTileBuffer, 16);
            } else {
              reblurPass.dispatchWorkgroups(groupsX, groupsY);
            }
          }
          if (useSplitDetUpsample && compiledDetUpsample !== null) {
            const detUpG0 = this.bindGroups.create(this.device, {
              layout: compiledDetUpsample.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: frame.deferredGbuf.rt0View },
                { binding: 2, resource: depthView },
                { binding: 3, resource: createNativeTextureView(frame.deferredLocalDirect) },
                { binding: 4, resource: frame.deferredGbuf.rt2View },
                { binding: 5, resource: { buffer: hist.detBuffer } },
                { binding: 6, resource: shadingViewEntry.resource },
                { binding: 7, resource: { buffer: hist.detHalfBuffer } },
                { binding: 8, resource: { buffer: hist.detExactJobsBuffer } },
                { binding: 9, resource: { buffer: hist.stochTileBuffer } }
              ]
            });
            reblurPass.setPipeline(compiledDetUpsample.pipeline!);
            reblurPass.setBindGroup(0, detUpG0);
            reblurPass.dispatchWorkgroups(groups16X, groups16Y);
          }
          const reblurG0 = this.bindGroups.create(this.device, {
            layout: compiledReblur.layouts[0]!,
            entries: [
              { binding: 0, resource: { buffer: frame.settings } },
              { binding: 1, resource: frame.deferredGbuf.rt0View },
              { binding: 2, resource: depthView },
              { binding: 3, resource: createNativeTextureView(frame.deferredLocalDirect) },
              { binding: 4, resource: frame.deferredGbuf.rt1View },
              { binding: 5, resource: frame.deferredGbuf.rt2View },
              { binding: 6, resource: { buffer: paramsBuf } },
              { binding: 7, resource: { buffer: resolvedHistBuffer } },
              { binding: 8, resource: { buffer: hist.detBuffer } },
              { binding: 9, resource: shadingViewEntry.resource },
              ...(localTermsView !== null ? [{ binding: 10, resource: localTermsView }] : []),
              { binding: 11, resource: { buffer: hist.detHalfBuffer } },
              { binding: 12, resource: { buffer: hist.detExactJobsBuffer } },
              ...(useSplitDetUpsample ? [{ binding: 13, resource: { buffer: hist.stochTileBuffer } }] : [])
            ]
          });
          reblurPass.setPipeline(compiledReblur.pipeline!);
          reblurPass.setBindGroup(0, reblurG0);
          if (useSplitDetUpsample) {
            reblurPass.dispatchWorkgroupsIndirect(hist.stochTileBuffer, 0);
          } else {
            reblurPass.dispatchWorkgroups(groups16X, groups16Y);
          }
          reblurPass.end();
          const demandReceipt=this.directDemandReceipt;
          demandReceipt.active=true;demandReceipt.commandId=frame.command?.id??null;demandReceipt.frameIndex=encodedFrame;
          demandReceipt.hybrid=hasDetWork&&!allStochastic;demandReceipt.allStoch=allStochastic;demandReceipt.revertDemandSkip=revertDemandSkip;
          demandReceipt.detProducer=hasDetWork&&compiledDetDirect!==null;demandReceipt.width=frame.width;demandReceipt.height=frame.height;
          demandReceipt.demandOffsetBytes=megaLightsRadianceBufferBytes(frame.width*frame.height);
          demandReceipt.demandWords=Math.ceil(frame.width*frame.height/32);demandReceipt.buffer=hist.detBuffer;

          if (gpuPreExpBuf !== null && prevPreExpBuf !== null) {
            encoder.copyBufferToBuffer(gpuPreExpBuf, 0, prevPreExpBuf, 0, 4);
          }
          if (!staticInPlace) {
            this.megaV2Ping ^= 1;
          } else if (sparseStoch) {
            this.megaV2OtherHistNeedsClear = true;
          }
          this.megaV2SparsePrev = sparseStoch;
          this.megaV2HistoryValid = true;
          this.megaV2LastCwbvhActive = runTrace;
          this.megaV2LastHasDetWork = hasDetWork;
          this.megaV2LastIndependentSource = independentSource;
          this.megaV2LastAuthoredSource = authoredSource;
          if (frame.lightTopologyRevision !== undefined) {
            this.megaV2LastTopologyRevision = frame.lightTopologyRevision;
          }
          if (frame.lightRevision !== undefined) {
            this.megaV2LastLightRevision = frame.lightRevision;
          }
          this.megaV2LastPreExposure = preExposure;
          this.megaV2PrevJitter = [currJitter[0], currJitter[1]];
          this.megaV2FrameCounter = (this.megaV2FrameCounter + 1) >>> 0;
          }
        }
      } else {
        // Direct (N <= 8 shadowed or N <= 16 unshadowed, no shadowed RectAreaLight): immediately release MegaLightsV2 VRAM.
        this.destroyMegaLightsV2History();
        // Direct Rect is no longer an all-pixels extended-capable generic kernel.
        // Both compact base and exact extended queue are admitted atomically;
        // generic Direct remains the complete cold/terms fallback and spill owner.
        const useFastDirect = !localTerms;
        const rectProfile = hasRectLights ? localProfile : undefined;
        const compiledLocalFast = useFastDirect
          ? this.getReadyLocalFastOrKickAsync(localProfile.localShadows, localProfile.localContactShadows, rectProfile)
          : null;
        const compiledLocalExt = useFastDirect ? this.getReadyLocalExtOrKickAsync(localProfile) : null;
        const needsLocalWave = frame.consumeLocalClosureWaves !== undefined;
        const genericDirect = (needsLocalWave || !useFastDirect || compiledLocalFast === null || compiledLocalExt === null)
          ? this.getReadyLocalOrKickAsync(localProfile) : null;
        const canRunFast = useFastDirect && compiledLocalFast !== null && compiledLocalExt !== null &&
          (!needsLocalWave || genericDirect?.wavePipeline !== undefined);
        const compiledLocal = canRunFast ? null : genericDirect;
        const compiledLocalVsmMask = localProfile.localShadows
          ? this.getReadyLocalVsmMaskOrKickAsync()
          : null;
        if (!localProfile.localShadows) {
          this.destroyLocalVsmVisBuffer();
        }
        if (!useFastDirect) {
          this.destroyLocalExtResources();
        }
        if ((!canRunFast && compiledLocal === null) || (localProfile.localShadows && compiledLocalVsmMask === null)) {
          ranLocalPass = false;
        } else {
          const visRes = localProfile.localShadows
            ? this.ensureLocalVsmVisResources(frame.width, frame.height)
            : null;
          if (visRes !== null) {
            this.device.queue.writeBuffer(visRes.indirectBuffer, 0, LOCAL_VSM_MASK_INDIRECT_RESET);
            const tailOffset=frame.width*frame.height*8;
            const tailBytes=Math.ceil(frame.width*frame.height/4)*4;
            encoder.clearBuffer(visRes.visBuffer,tailOffset,tailBytes);
            encoder.clearBuffer(visRes.visOutBuffer,tailOffset,tailBytes);
          }
          const extRes = canRunFast ? this.ensureLocalExtResources(frame.width, frame.height) : null;
          if (extRes !== null) {
            this.device.queue.writeBuffer(extRes.indirectBuffer, 0, LOCAL_VSM_INDIRECT_RESET);
          }
          const localShadeG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9]);
          if (localProfile.localContactShadows) {
            localShadeG1Wanted.add(NATIVE_LOCAL_CONTACT_SHADOW_BINDING);
          }
          const pass = beginNativeComputePass(encoder, 344, {
            label: "Opaque deferred/local lights & VSM"
          });
          if (compiledLocalVsmMask !== null && visRes !== null) {
            const classifyG0 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmMask.classify.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: depthView },
                { binding: 2, resource: frame.deferredGbuf.rt2View },
                { binding: 3, resource: { buffer: visRes.visBuffer } },
                { binding: 4, resource: { buffer: visRes.tileFlagsBuffer } },
                { binding: 5, resource: { buffer: visRes.indirectBuffer } }
              ]
            });
            const classifyG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9, 10]);
            const classifyG1 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmMask.classify.layouts[1]!,
              entries: [
                ...frame.lightingEntries.filter((entry) => classifyG1Wanted.has(entry.binding)),
                this.ensureLocalVsmCompareEntry()
              ]
            });
            pass.setPipeline(compiledLocalVsmMask.classify.pipeline!);
            pass.setBindGroup(0, classifyG0);
            pass.setBindGroup(1, classifyG1);
            pass.dispatchWorkgroups(groupsX, groupsY);

            const dilateHG0 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmMask.dilateH.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: { buffer: visRes.tileFlagsBuffer } },
                { binding: 2, resource: { buffer: visRes.tileFlagsHBuffer } },
                { binding: 3, resource: { buffer: visRes.indirectBuffer } }
              ]
            });
            pass.setPipeline(compiledLocalVsmMask.dilateH.pipeline!);
            pass.setBindGroup(0, dilateHG0);
            pass.dispatchWorkgroups(Math.ceil(groupsX / 8), Math.ceil(groupsY / 8));

            const dilateG0 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmMask.dilate.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: { buffer: visRes.tileFlagsBuffer } },
                { binding: 2, resource: { buffer: visRes.tileFlagsHBuffer } },
                { binding: 3, resource: { buffer: visRes.penumbraTilesBuffer } },
                { binding: 4, resource: { buffer: visRes.tilePenumbraMaskBuffer } },
                { binding: 5, resource: { buffer: visRes.indirectBuffer } }
              ]
            });
            pass.setPipeline(compiledLocalVsmMask.dilate.pipeline!);
            pass.setBindGroup(0, dilateG0);
            pass.dispatchWorkgroups(Math.ceil(groupsX / 8), Math.ceil(groupsY / 8));

            const refineG0 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmMask.refine.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: depthView },
                { binding: 2, resource: frame.deferredGbuf.rt2View },
                { binding: 3, resource: { buffer: visRes.visBuffer } },
                { binding: 4, resource: { buffer: visRes.penumbraTilesBuffer } }
              ]
            });
            const refineG1Wanted = new Set<number>([0, 2, 4, 9, 10]);
            const refineG1 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmMask.refine.layouts[1]!,
              entries: [
                ...frame.lightingEntries.filter((entry) => refineG1Wanted.has(entry.binding)),
                this.ensureLocalVsmCompareEntry()
              ]
            });
            // Classify now evaluates the complete qualified filter for each actual receiver.
            // Replaying the same filter again in edge tiles cannot add qualification or signal.
            void refineG0; void refineG1;

            const denoiseG0 = this.bindGroups.create(this.device, {
              layout: compiledLocalVsmMask.denoise.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: depthView },
                { binding: 2, resource: frame.deferredGbuf.rt2View },
                { binding: 3, resource: { buffer: visRes.visBuffer } },
                { binding: 4, resource: { buffer: visRes.visOutBuffer } },
                { binding: 5, resource: { buffer: visRes.tilePenumbraMaskBuffer } },
                { binding: 6, resource: { buffer: visRes.indirectBuffer } }
              ]
            });
            pass.setPipeline(compiledLocalVsmMask.denoise.pipeline!);
            pass.setBindGroup(0, denoiseG0);
            pass.dispatchWorkgroups(groupsX, groupsY);
          }
          if (canRunFast && extRes !== null) {
            // The actual closure publication is required even for a cold Punctual Fast frame.
            const fastG0 = this.bindGroups.create(this.device, {
              layout: compiledLocalFast!.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: frame.deferredGbuf.rt0View },
                { binding: 2, resource: depthView },
                { binding: 3, resource: createNativeTextureView(frame.deferredLocalDirect) },
                { binding: 4, resource: frame.deferredGbuf.rt1View },
                { binding: 5, resource: frame.deferredGbuf.rt2View },
                { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
                ...(visRes !== null ? [{ binding: 8, resource: { buffer: visRes.visOutBuffer } }] : []),
                { binding: 9, resource: { buffer: extRes.tilesBuffer } },
                { binding: 10, resource: { buffer: extRes.indirectBuffer } },
                { binding: 11, resource: { buffer: closureCtrlBuffer } }
              ]
            });
            const fastG1 = this.bindGroups.create(this.device, {
              layout: compiledLocalFast!.layouts[1]!,
              entries: [
                ...frame.lightingEntries.filter((entry) => localShadeG1Wanted.has(entry.binding)),
                ...(hasRectLights ? this.ensureLtcLutEntries() : [])
              ]
            });
            pass.setPipeline(compiledLocalFast!.pipeline!);
            pass.setBindGroup(0, fastG0);
            pass.setBindGroup(1, fastG1);
            pass.dispatchWorkgroups(groupsX, groupsY);

            const extG0 = this.bindGroups.create(this.device, {
              layout: compiledLocalExt!.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: frame.deferredGbuf.rt0View },
                { binding: 2, resource: depthView },
                { binding: 3, resource: createNativeTextureView(frame.deferredLocalDirect) },
                { binding: 4, resource: frame.deferredGbuf.rt1View },
                { binding: 5, resource: frame.deferredGbuf.rt2View },
                { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
                ...(visRes !== null ? [{ binding: 8, resource: { buffer: visRes.visOutBuffer } }] : []),
                { binding: 9, resource: { buffer: extRes.tilesBuffer } },
                { binding: 10, resource: { buffer: extRes.indirectBuffer } }
              ]
            });
            const extG1 = this.bindGroups.create(this.device, {
              layout: compiledLocalExt!.layouts[1]!,
              entries: [
                ...frame.lightingEntries.filter((entry) => localShadeG1Wanted.has(entry.binding)),
                ...(hasRectLights ? this.ensureLtcLutEntries() : [])
              ]
            });
            pass.setPipeline(compiledLocalExt!.pipeline!);
            pass.setBindGroup(0, extG0);
            pass.setBindGroup(1, extG1);
            pass.dispatchWorkgroupsIndirect(extRes.indirectBuffer, 0);
          } else {
            const g0 = this.bindGroups.create(this.device, {
              layout: compiledLocal!.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: frame.deferredGbuf.rt0View },
                { binding: 2, resource: depthView },
                { binding: 3, resource: createNativeTextureView(frame.deferredLocalDirect) },
                { binding: 4, resource: frame.deferredGbuf.rt1View },
                { binding: 5, resource: frame.deferredGbuf.rt2View },
                { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
                ...(localTermsView !== null ? [{ binding: 7, resource: localTermsView }] : []),
                ...(visRes !== null ? [{ binding: 8, resource: { buffer: visRes.visOutBuffer } }] : []),
                { binding: 11, resource: { buffer: closureCtrlBuffer } }
              ]
            });
            const g1Entries: GPUBindGroupEntry[] = [
              ...frame.lightingEntries.filter((entry) => localShadeG1Wanted.has(entry.binding)),
              ...(localProfile.hasRectAreaLights !== false ? this.ensureLtcLutEntries() : [])
            ];
            const g1 = this.bindGroups.create(this.device, {
              layout: compiledLocal!.layouts[1]!,
              entries: g1Entries
            });
            if (compiledLocal!.wavePipeline !== undefined) {
              waveLocal = { pipeline: compiledLocal!.wavePipeline, g0, g1 };
            }
            pass.setPipeline(compiledLocal!.pipeline!);
            pass.setBindGroup(0, g0);
            pass.setBindGroup(1, g1);
            pass.dispatchWorkgroups(groupsX, groupsY);
          }
          pass.end();
        }
      }
      if (!useMegaLightsV2 && waveLocal === undefined && frame.consumeLocalClosureWaves !== undefined) {
        const compiledWaveLocal = this.getReadyLocalOrKickAsync(localProfile);
        if (compiledWaveLocal !== null && compiledWaveLocal.wavePipeline !== undefined) {
          const visBuf =
            localShadows && this.localVsmVisOutBuffer !== null ? this.localVsmVisOutBuffer : null;
          if (!localShadows || visBuf !== null) {
            const localShadeG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9]);
            if (localContactShadows) {
              localShadeG1Wanted.add(NATIVE_LOCAL_CONTACT_SHADOW_BINDING);
            }
            const g0 = this.bindGroups.create(this.device, {
              layout: compiledWaveLocal.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: frame.deferredGbuf.rt0View },
                { binding: 2, resource: depthView },
                { binding: 3, resource: createNativeTextureView(frame.deferredLocalDirect) },
                { binding: 4, resource: frame.deferredGbuf.rt1View },
                { binding: 5, resource: frame.deferredGbuf.rt2View },
                { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
                ...(localTermsView !== null ? [{ binding: 7, resource: localTermsView }] : []),
                ...(visBuf !== null ? [{ binding: 8, resource: { buffer: visBuf } }] : []),
                { binding: 11, resource: { buffer: closureCtrlBuffer } }
              ]
            });
            const g1 = this.bindGroups.create(this.device, {
              layout: compiledWaveLocal.layouts[1]!,
              entries: [
                ...frame.lightingEntries.filter((entry) => localShadeG1Wanted.has(entry.binding)),
                ...(localProfile.hasRectAreaLights !== false ? this.ensureLtcLutEntries() : [])
              ]
            });
            waveLocal = { pipeline: compiledWaveLocal.wavePipeline, g0, g1 };
          }
        }
      }
    } else {
      this.destroyMegaLightsV2History();
      this.destroyLocalVsmVisBuffer();
      this.destroyLocalExtResources();
    }

    // Card H2 Pillar 1: consume external `rgba8unorm` SunShadowPass mask (`.rgb = T_rgb`, `.a = 1` debug).
    const sunShadows =
      frame.profile.physicalSun &&
      frame.sunShadowMask !== undefined &&
      (frame.hasActiveSunShadows ?? frame.profile.sunShadows === true);
    const clouds =
      frame.profile.physicalSun &&
      frame.profile.clouds === true &&
      frame.lightingEntries.some((entry) => entry.binding === 21);
    const sunShadowMaskView = sunShadows ? createNativeTextureView(frame.sunShadowMask!) : null;
    this.lastSunShadowMaskTexture = sunShadows ? frame.sunShadowMask! : null;
    if (sunShadows && sunShadowAuditCaptureArmed()) {
      const sw = frame.sunShadowMask!.width;
      const sh = frame.sunShadowMask!.height;
      if (
        this.auditSunShadowMaskTexture === null ||
        this.auditSunShadowMaskSize[0] !== sw ||
        this.auditSunShadowMaskSize[1] !== sh
      ) {
        this.auditSunShadowMaskTexture?.destroy();
        this.auditSunShadowMaskTexture = this.device.createTexture({
          label: "Opaque deferred/audit unaliased sunShadowMask",
          size: { width: sw, height: sh },
          format: frame.sunShadowMask!.format,
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
        });
        this.auditSunShadowMaskSize = [sw, sh];
      }
      encoder.copyTextureToTexture(
        { texture: frame.sunShadowMask! },
        { texture: this.auditSunShadowMaskTexture },
        { width: sw, height: sh, depthOrArrayLayers: 1 }
      );
      this.auditSunShadowMaskFrame = frame.frameIndex ?? 0;
    } else if (!sunShadowAuditCaptureArmed() && this.auditSunShadowMaskTexture !== null) {
      this.auditSunShadowMaskTexture.destroy();
      this.auditSunShadowMaskTexture = null;
      this.auditSunShadowMaskSize = [0, 0];
      this.auditSunShadowMaskFrame = -1;
    }
    const probe = this.lastSunShadowInputs;
    if (sunShadows && frame.lightingEntries.some((entry) => entry.binding === 10)) {
      const vsmFilter = frame.profile.vsmFilter ?? "stable-pcf";
      const sunG1Wanted = new Set<number>([2, 4, 8, 9, 10, 12, 16]);
      probe.active = true;
      probe.vsmFilter = vsmFilter;
      probe.width = frame.width;
      probe.height = frame.height;
      probe.settings = frame.settings;
      probe.rt2View = frame.deferredGbuf.rt2View;
      probe.depthView = depthView;
      probe.lightingEntries = frame.lightingEntries.filter((entry) => sunG1Wanted.has(entry.binding));
    } else {
      probe.active = false;
    }

    // Pass 2B: Physical Sun Direct (1-tap precomputed SunShadowPass RGB mask) + GI + IBL + VBAO + SSSR + HDR
    const wantGi =
      frame.profile.globalIllumination && (frame.hasActiveGlobalIllumination ?? true);
    const compiledHalfGi = wantGi
      ? this.getReadyHalfResGiOrKickAsync(lightingTerms)
      : null;
    const effectiveGi = wantGi && compiledHalfGi !== null;
    const effectiveSunShadows = sunShadows && sunShadowMaskView !== null;
    const effectiveReflections =
      frame.profile.reflections !== "off" && frame.reflectionResolved !== undefined
        ? frame.profile.reflections
        : ("off" as const);
    const hasCoat = debugView || (frame.hasCoat ?? frame.profile.hasCoat ?? true);
    const hasTranslucency = frame.hasTranslucency ?? frame.profile.hasTranslucency ?? true;
    const giFadeBits =
      frame.giWorldCandidate === true
        ? Math.max(1, Math.min(65535, Math.round((frame.giFade ?? 1) * 65535)))
        : 0;
    const vbaoConsumedByEnv =
      frame.profile.ambientOcclusion !== "off" &&
      (!effectiveGi ||
        debugView ||
        (frame.profile.physicalSun && !effectiveSunShadows) ||
        frame.giWorldCandidate !== true ||
        (giFadeBits !== 0 && giFadeBits < 65535) ||
        captureAmortizationOff("revert.comp-single-diff") ||
        captureAmortizationOff("revert.comp-single-spec") ||
        captureAmortizationOff("revert.half-gi-plane-upsample-f6"));
    const effectiveAo = vbaoConsumedByEnv ? frame.profile.ambientOcclusion : ("off" as const);
    const reflHalfRate = effectiveReflections !== "off" && frame.reflectionResolved?.rate === 2;
    const envProfile: OpaqueDeferredLightingDescriptorProfile =
      effectiveGi === frame.profile.globalIllumination &&
      effectiveSunShadows === (frame.profile.sunShadows === true) &&
      clouds === (frame.profile.clouds === true) &&
      effectiveAo === frame.profile.ambientOcclusion &&
      effectiveReflections === frame.profile.reflections &&
      reflHalfRate === (frame.profile.reflHalfRate === true) &&
      hasCoat === (frame.profile.hasCoat !== false) &&
      hasTranslucency === (frame.profile.hasTranslucency !== false) &&
      (frame.hasIndependentSourceClosures === true) === (frame.profile.hasIndependentSourceClosures === true) &&
      debugView === (frame.profile.debugView === true) &&
      lightingTerms === (frame.profile.lightingTerms === true)
        ? frame.profile
        : {
            ...frame.profile,
            globalIllumination: effectiveGi,
            sunShadows: effectiveSunShadows,
            clouds,
            ambientOcclusion: effectiveAo,
            reflections: effectiveReflections,
            reflHalfRate,
            hasCoat,
            hasTranslucency,
            ambientFill: false,
            hasIndependentSourceClosures: frame.hasIndependentSourceClosures === true,
            debugView,
            lightingTerms
          };
    // Card D2: release half-res GI targets immediately when GI is off, even if the non-GI env PSO is still compiling asynchronously.
    if (!wantGi) {
      this.destroyHalfGiTargets();
      this.destroyGiGapStatsBuffer();
    }
    if (this.getReadyEnvOrKickAsync(envProfile, envProfileKey(envProfile)) === null) {
      if (frame.profile.ambientOcclusion === "off") {
        this.destroyVbaoHalfResources();
      }
      return null;
    }
    const hasAo = envProfile.ambientOcclusion !== "off";
    if (frame.profile.ambientOcclusion === "off") {
      this.destroyVbaoHalfResources();
    }
    const envG0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: frame.settings } },
      { binding: 1, resource: frame.deferredGbuf.rt0View },
      { binding: 2, resource: depthView },
      { binding: 3, resource: createNativeTextureView(frame.hdr) },
      { binding: 4, resource: createNativeTextureView(frame.reactive) },
      {
        binding: 7,
        resource: ranLocalPass
          ? createNativeTextureView(frame.deferredLocalDirect!)
          : this.ensureNeutralLocalDirectView()
      },
      { binding: 8, resource: frame.deferredGbuf.rt1View },
      { binding: 9, resource: frame.deferredGbuf.rt2View },
      { binding: 10, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
      { binding: OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING, resource: { buffer: closureCtrlBuffer } }
    ];
    if (lightingTerms) {
      if (this.lightingTermsBuffer === null || this.lightingTermsBuffer.size !== termsBytes) {
        this.releaseTracked(this.lightingTermsBuffer);
        this.lightingTermsBuffer = this.trackBuffer(
          this.device.createBuffer({
            label: "Opaque deferred/lighting terms (capture-only)",
            size: termsBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_DST
          }),
          termsBytes,
          "Opaque deferred/lighting terms (capture-only)",
          "OpaqueDeferredLighting",
          "profiler"
        );
      }
      if (this.lightingTermsExtBuffer === null || this.lightingTermsExtBuffer.size !== termsExtBytes) {
        this.releaseTracked(this.lightingTermsExtBuffer);
        this.lightingTermsExtBuffer = this.trackBuffer(
          this.device.createBuffer({
            label: "Opaque deferred/lighting terms ext (capture-only)",
            size: termsExtBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_DST
          }),
          termsExtBytes,
          "Opaque deferred/lighting terms ext (capture-only)",
          "OpaqueDeferredLighting",
          "profiler"
        );
      }
      // Early exits and undispatched spill tiles are uncovered, not previous-frame terms.
      // Clear once before the main environment dispatch; spill replays preserve its writes.
      encoder.clearBuffer(this.lightingTermsBuffer);
      encoder.clearBuffer(this.lightingTermsExtBuffer);
      envG0Entries.push(
        { binding: OPAQUE_DEFERRED_LIGHTING_TERMS_BINDING, resource: { buffer: this.lightingTermsBuffer } },
        {
          binding: OPAQUE_DEFERRED_LOCAL_TERMS_BINDING,
          resource: ranLocalPass
            ? this.ensureLocalTermsView(frame.width, frame.height)
            : this.ensureNeutralLocalTermsView()
        },
        { binding: OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BINDING, resource: { buffer: this.lightingTermsExtBuffer } }
      );
    } else if (
      this.lightingTermsBuffer !== null ||
      this.lightingTermsExtBuffer !== null ||
      this.localTermsTexture !== null ||
      this.neutralLocalTermsTexture !== null ||
      this.halfGiEnvBuffer !== null
    ) {
      this.destroyLightingTerms();
    }
    if (hasAo) {
      const vbaoRes = this.ensureVbaoHalfResources(frame.width, frame.height);
      const revertVbao = captureAmortizationOff("revert.m3-vbao-fixes");
      const vbaoProfile = AO_PROFILES[frame.vbaoParams?.mode ?? "fast"];
      const vbaoSlices = revertVbao ? INLINE_VBAO_SLICES : vbaoProfile.slices;
      const vbaoSteps = revertVbao ? INLINE_VBAO_STEPS_PER_SIDE : vbaoProfile.steps;
      const compiledVbaoHalf = vbaoConsumedByEnv
        ? this.getReadyVbaoHalfOrKickAsync(vbaoSlices, vbaoSteps, revertVbao)
        : null;
      if (compiledVbaoHalf !== null) {
        const vbaoInput: InlineVbaoParamsInput = {
          ...(frame.vbaoParams ?? {
            width: frame.width,
            height: frame.height,
            projection: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, 0.1, 0],
            radiusMeters: 0.35,
            metersPerWorldUnit: 1,
            strength: 0,
            finalValuePower: 1,
            noiseIndex: (frame.frameIndex ?? 0) & 63,
            giActive: envProfile.globalIllumination
          }),
          revertVbaoFixes: revertVbao
        };
        const packedBuf = packVbaoHalfUniforms(
          vbaoInput,
          vbaoRes.halfWidth,
          vbaoRes.halfHeight,
          frame.width,
          frame.height,
          this.vbaoHalfUniformData
        );
        this.device.queue.writeBuffer(vbaoRes.uniformBuffer, 0, packedBuf, 0, INLINE_VBAO_HALF_UNIFORM_BYTES);
        const vbaoPyramidView =
          frame.depthPyramid !== undefined
            ? createNativeTextureView(frame.depthPyramid)
            : this.ensureDummyDepthPyramidView();
        const vbaoBg = this.bindGroups.create(this.device, {
          layout: compiledVbaoHalf.layouts[0]!,
          entries: [
            { binding: 0, resource: depthView },
            { binding: 1, resource: vbaoPyramidView },
            { binding: 2, resource: frame.deferredGbuf.rt1View },
            { binding: 3, resource: frame.deferredGbuf.rt2View },
            { binding: 4, resource: { buffer: vbaoRes.uniformBuffer } },
            { binding: 5, resource: vbaoRes.view },
            { binding: 6, resource: frame.deferredGbuf.reflectionLobesView }
          ]
        });
        const vbaoPass = beginNativeComputePass(encoder, 377, {
          label: "Opaque deferred/VBAO half-res"
        });
        vbaoPass.setPipeline(compiledVbaoHalf.pipeline!);
        vbaoPass.setBindGroup(0, vbaoBg);
        vbaoPass.dispatchWorkgroups(
          Math.ceil(vbaoRes.halfWidth / 8),
          Math.ceil(vbaoRes.halfHeight / 8)
        );
        vbaoPass.end();
      }
      envG0Entries.push({ binding: OPAQUE_DEFERRED_VBAO_HALF_BINDING, resource: vbaoRes.view });
    }
    // Pass 2G (V2-W2 W2-A, Scope 372): Half-Res GI Pre-Resolve (1/4 pixels, f16 SH-L1).
    let halfGiTargets: {
      readonly diffView: GPUTextureView;
      readonly specView: GPUTextureView;
      readonly metaView: GPUTextureView;
      readonly envBuffer?: GPUBuffer;
      readonly halfWidth: number;
      readonly halfHeight: number;
    } | null = null;
    if (envProfile.globalIllumination && compiledHalfGi !== null) {
      const baseHalfGi = this.ensureHalfGiTargets(frame.width, frame.height);
      const envHalfGi = lightingTerms
        ? this.ensureHalfGiEnvTargets(baseHalfGi.halfWidth, baseHalfGi.halfHeight)
        : null;
      if (!lightingTerms) {
        this.destroyHalfGiEnvTargets();
      }
      halfGiTargets = envHalfGi !== null ? { ...baseHalfGi, envBuffer: envHalfGi } : baseHalfGi;
      const halfGiG0Entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: frame.settings } },
        { binding: 1, resource: depthView },
        { binding: 2, resource: frame.deferredGbuf.rt2View },
        { binding: 3, resource: halfGiTargets.diffView },
        { binding: 4, resource: halfGiTargets.specView },
        { binding: 5, resource: halfGiTargets.metaView },
        { binding: 6, resource: frame.deferredGbuf.rt1View },
        {
          binding: 7,
          resource:
            frame.giOctFiltered !== undefined
              ? createNativeTextureView(frame.giOctFiltered)
              : this.ensureDummyGiOctView()
        },
        {
          binding: 8,
          resource: { buffer: frame.giProbeGeometry ?? this.ensureDummyGiProbeGeomBuffer() }
        },
        { binding: 9, resource: this.ensureHalfGiLinearSampler() },
        {
          binding: 10,
          resource:
            frame.giEnvDiffuse !== undefined
              ? createNativeTextureView(frame.giEnvDiffuse)
              : this.ensureDummyGiEnvShView()
        },
        {
          binding: 11,
          resource:
            frame.giEnvVisibility !== undefined
              ? createNativeTextureView(frame.giEnvVisibility)
              : this.ensureDummyGiEnvShView()
        },
        ...(envHalfGi !== null ? [{ binding: 12, resource: { buffer: envHalfGi } }] : []),
        { binding: 13, resource: frame.deferredGbuf.reflectionLobesView }
      ];
      const halfGiG0 = this.bindGroups.create(this.device, {
        layout: compiledHalfGi.layouts[0]!,
        entries: halfGiG0Entries
      });
      const halfGiG1Wanted = new Set<number>([4, 5, 6, 15, 17, 18, 19]);
      const halfGiG1 = this.bindGroups.create(this.device, {
        layout: compiledHalfGi.layouts[1]!,
        entries: frame.lightingEntries.filter((entry) => halfGiG1Wanted.has(entry.binding))
      });
      const halfGiPass = beginNativeComputePass(encoder, 372, {
        label: "Opaque deferred/GI half-res resolve"
      });
      halfGiPass.setPipeline(compiledHalfGi.pipeline!);
      halfGiPass.setBindGroup(0, halfGiG0);
      halfGiPass.setBindGroup(1, halfGiG1);
      halfGiPass.dispatchWorkgroups(
        Math.ceil(halfGiTargets.halfWidth / 8),
        Math.ceil(halfGiTargets.halfHeight / 8)
      );
      halfGiPass.end();
    } else {
      this.destroyHalfGiTargets();
    }

    // The optical consumer runs between these two phases. No second local,
    // AO or GI pass is permitted. Only the true late reflection product changes.
    const complete=(resolved?:SssrResolvedProduct):OpaqueDeferredWaveSpillContext|null=>{
    const reflections=frame.profile.reflections!=="off"&&resolved!==undefined;
    const lateReflHalfRate=reflections&&resolved!.rate===2;
    const lateProfile:OpaqueDeferredLightingDescriptorProfile=
      reflections===(envProfile.reflections!=="off")&&lateReflHalfRate===(envProfile.reflHalfRate===true)
        ?envProfile
        :{...envProfile,reflections:reflections?frame.profile.reflections:"off",reflHalfRate:lateReflHalfRate};
    const actualEnvKey=envProfileKey(lateProfile);
    const compiledEnv=this.getReadyEnvOrKickAsync(lateProfile,actualEnvKey);
    if(compiledEnv===null)return null;
    if (reflections) {
      const refl = resolved!;
      const paramsBuf = this.ensureParamsBuffer();
      this.paramsFloats[0] = refl.maxAlpha;
      this.paramsFloats[1] = refl.strength;
      this.paramsFloats[2] = refl.workWidth;
      this.paramsFloats[3] = refl.workHeight;
      this.paramsUints[0] =
        ((refl.allowCoat ? 1 : 0) |
          refl.compositeDiagnosticBits |
          ((refl.traceMode & 3) << 2) |
          ((refl.secMapBank & 1) << 4) |
          (Number(refl.secFiltered) << 5) |
          (((refl.frameTag ?? 0) & 0xfff) << 16)) >>>
        0;
      this.paramsUints[1] = refl.rate;
      this.paramsUints[2] = refl.workWidth;
      this.paramsUints[3] = refl.workHeight;
      this.device.queue.writeBuffer(paramsBuf, 0, this.paramsData);
      envG0Entries.push(
        { binding: 5, resource: createNativeTextureView(refl.radiance) },
        { binding: 6, resource: { buffer: paramsBuf } },
        { binding: 19, resource: frame.deferredGbuf.reflectionLobesView },
        { binding:20,resource:{buffer:refl.statistics} },
        {
          binding: OPAQUE_DEFERRED_REFL_SECONDARY_BINDING,
          resource: { buffer: refl.secondaryBase }
        }
      );
    }
    const envG1Wanted = new Set<number>([4, 5, 6, 7, 15]);
    if (envProfile.physicalSun) {
      envG1Wanted.add(12);
      if (clouds) {
        envG1Wanted.add(21);
        envG1Wanted.add(22);
      }
    }
    const giGapStatsBuffer = halfGiTargets !== null ? this.ensureGiGapStatsBuffer() : null;
    if (giGapStatsBuffer !== null) {
      encoder.clearBuffer(giGapStatsBuffer, 0, OPAQUE_DEFERRED_GI_GAP_STATS_BYTES);
    }
    const filteredEnvG1 = frame.lightingEntries.filter((entry) => envG1Wanted.has(entry.binding));
    const envG1Entries: GPUBindGroupEntry[] = [
      ...filteredEnvG1,
      ...(halfGiTargets !== null && giGapStatsBuffer !== null
        ? [
            { binding: 17, resource: halfGiTargets.diffView },
            { binding: 18, resource: halfGiTargets.specView },
            { binding: 19, resource: halfGiTargets.metaView },
            { binding: OPAQUE_DEFERRED_GI_GAP_STATS_BINDING, resource: { buffer: giGapStatsBuffer } },
            ...(lightingTerms && halfGiTargets.envBuffer !== undefined
              ? [{ binding: OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING, resource: { buffer: halfGiTargets.envBuffer } }]
              : [])
          ]
        : []),
      ...(sunShadowMaskView !== null
        ? [{ binding: DEFERRED_SUN_SHADOW_MASK_BINDING, resource: sunShadowMaskView }]
        : [])
    ];
    const envG0 = this.bindGroups.create(this.device, {
      layout: compiledEnv.layouts[0]!,
      entries: envG0Entries
    });
    const envG1 = this.bindGroups.create(this.device, {
      layout: compiledEnv.layouts[1]!,
      entries: envG1Entries
    });
    const canSplitEnv =
      !lightingTerms &&
      !debugView &&
      compiledEnv.fastPipeline !== undefined &&
      compiledEnv.extPipeline !== undefined &&
      compiledEnv.fastLayouts !== undefined &&
      compiledEnv.extLayouts !== undefined;
    if (canSplitEnv) {
      const envExtBuf = this.ensureEnvExtJobsBuffer(groupsX, groupsY);
      this.device.queue.writeBuffer(envExtBuf, 0, LOCAL_VSM_INDIRECT_RESET);
      const envFastG0 = this.bindGroups.create(this.device, {
        layout: compiledEnv.fastLayouts![0]!,
        entries: [...envG0Entries, { binding: OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING, resource: { buffer: envExtBuf } }]
      });
      const envExtG0 = this.bindGroups.create(this.device, {
        layout: compiledEnv.extLayouts![0]!,
        entries: [...envG0Entries, { binding: OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING, resource: { buffer: envExtBuf } }]
      });
      const pass = beginNativeComputePass(encoder, 345, {
        label: "Opaque deferred/GI & environment"
      });
      pass.setPipeline(compiledEnv.fastPipeline!);
      pass.setBindGroup(0, envFastG0);
      pass.setBindGroup(1, envG1);
      pass.dispatchWorkgroups(groupsX, groupsY);
      pass.setPipeline(compiledEnv.extPipeline!);
      pass.setBindGroup(0, envExtG0);
      pass.setBindGroup(1, envG1);
      pass.dispatchWorkgroupsIndirect(envExtBuf, 0);
      pass.end();
    } else {
      const pass = beginNativeComputePass(encoder, 345, {
        label: "Opaque deferred/GI & environment"
      });
      pass.setPipeline(compiledEnv.pipeline!);
      pass.setBindGroup(0, envG0);
      pass.setBindGroup(1, envG1);
      pass.dispatchWorkgroups(groupsX, groupsY);
      pass.end();
    }
    if (lightingTerms) {
      this.lightingTermsInfo = { width: frame.width, height: frame.height, frame: ++this.lightingTermsFrame };
    }
    if (frame.command && (actualEnvKey !== this.committedEnvKey || this.committedEnvGiDemand !== frame.profile.globalIllumination)) {
      frame.command.observeSubmission({
        submitted: () => {
          this.committedEnvProfile = lateProfile;
          this.committedEnvKey = actualEnvKey;
          this.committedEnvGiDemand = frame.profile.globalIllumination;
          // An exact OFF sibling is a reachable hot-switch successor only after
          // this real deferred family has actually submitted. Cold prepare and
          // aborted/unused profiles must not schedule speculative variants.
          if (!this.destroyed && frame.profile.reflections !== "off") {
            const off = { ...lateProfile, reflections: "off" as const };
            void this.prepareEnv(off, PipelineCompilationPriority.Normal).catch(() => undefined);
            if (frame.profile.globalIllumination) {
              void this.prepareEnv({ ...off, globalIllumination: !off.globalIllumination }, PipelineCompilationPriority.Normal).catch(() => undefined);
            }
          }
        },
        aborted: () => {}, failed: () => {}
      });
    }
    const waveEnv =
      compiledEnv.wavePipeline !== undefined
        ? { pipeline: compiledEnv.wavePipeline, g0: envG0, g1: envG1 }
        : undefined;
    const disableProvisionalGiGapFill =
      frame.disableProvisionalGiGapFill === true ||
      captureAmortizationOff("transport.disable-provisional-gi-gap");
    return {
      ...(waveLocal !== undefined ? { local: waveLocal } : {}),
      replayEnvironment,
      opticalGi: halfGiTargets !== null,
      opticalGiReceiverCurrent: halfGiTargets !== null,
      opticalGiProvisionalGapFill: halfGiTargets !== null && envProfile.physicalSun && !disableProvisionalGiGapFill,
      opticalGiSingleDiff: halfGiTargets !== null && !captureAmortizationOff("revert.comp-single-diff"),
      opticalGiGapStatsBuffer: giGapStatsBuffer,
      opticalReflection: reflections,
      opticalSun: effectiveSunShadows,
      opticalLocal: ranLocalPass ? (frame.deferredLocalDirect ?? null) : null,
      opticalLocalWorld: ranLocalWorld && ranLocalPass,
      ...(waveEnv !== undefined ? { env: waveEnv } : {})
    };
    };
    return complete(frame.reflectionResolved);
  }

  /** Appends indirect Wave-Spill deferred lighting dispatches (`w >= 1`) into a single fused compute pass. */
  encodeWaveSpillDispatches(
    pass: GPUComputePassEncoder,
    ctx: OpaqueDeferredWaveSpillContext,
    waveIndirect: GPUBuffer,
    tileIndirectByteOffset: number
  ): void {
    if (ctx.local !== undefined) {
      this.dispatchClosureWave(pass, ctx.local, waveIndirect, tileIndirectByteOffset);
    }
    if (ctx.env !== undefined) {
      this.dispatchClosureWave(pass, ctx.env, waveIndirect, tileIndirectByteOffset);
    }
  }

  private dispatchClosureWave(
    pass: GPUComputePassEncoder,
    dispatch: NonNullable<OpaqueDeferredWaveSpillContext["local"]>,
    indirect: GPUBuffer,
    offset: number
  ): void {
    pass.setPipeline(dispatch.pipeline);
    pass.setBindGroup(0, dispatch.g0);
    pass.setBindGroup(1, dispatch.g1);
    pass.dispatchWorkgroupsIndirect(indirect, offset);
  }

  releaseHalfGiTargets(): void {
    this.destroyHalfGiTargets();
    this.destroyGiGapStatsBuffer();
  }

  releaseFrameResources(): void {
    this.bindGroups.clear();
    this.destroyLightingTerms();
    this.destroyMegaLightsV2History();
    this.destroyHalfGiTargets();
    this.lastSunShadowMaskTexture = null;
    this.auditSunShadowMaskTexture?.destroy();
    this.auditSunShadowMaskTexture = null;
    this.auditSunShadowMaskSize = [0, 0];
    this.auditSunShadowMaskFrame = -1;
  }

  destroy(): void {
    this.destroyed = true;
    this.localPipelines.clear();
    this.localFastPipelines.clear();
    this.localExtPipelines.clear();
    this.localVsmClassifyPipeline = null;
    this.localVsmDilateHPipeline = null;
    this.localVsmDilatePipeline = null;
    this.localVsmRefinePipeline = null;
    this.localVsmDenoisePipeline = null;
    this.destroyLocalVsmVisBuffer(true);
    this.destroyLocalExtResources(true);
    this.megaLightsV2DetVsmVisPipelines.clear();
    this.megaLightsV2DetDirectPipelines.clear();
    this.megaLightsV2StochTileScanPipeline = null;
    this.megaLightsV2StochRayGenPipelines.clear();
    this.megaLightsV2TraceFinalizePipeline = null;
    this.megaLightsV2BinScatterPipeline = null;
    this.megaLightsV2LocalVsmStochPipeline = null;
    this.megaLightsV2LitFinalizePipeline = null;
    this.megaLightsV2TracePipelines.clear();
    this.megaLightsAlphaResolve.clear();
    this.megaLightsV2ShadeLitStochPipelines.clear();
    this.megaLightsV2TemporalPipelines.clear();
    this.megaLightsV2WideDiffusePipeline = null;
    this.megaLightsV2DetUpsamplePipeline = null;
    this.megaLightsV2ReblurPipeline = null;
    this.megaLightsV2ReblurSparsePipeline = null;
    this.megaLightsV2ReblurTermsPipeline = null;
    this.halfResGiPipeline = null;
    this.halfResGiTermsPipeline = null;
    this.envPipelines.clear();
    this.shaderModules.clear();
    this.bindGroups.clear();
    this.destroyLightingTerms(true);
    this.destroyMegaLightsV2History(true);
    this.releaseTracked(this.dummyDepthPyramidTexture, true);
    this.dummyDepthPyramidTexture = null;
    this.dummyDepthPyramidView = null;
    this.destroyHalfGiTargets(true);
    this.destroyGiGapStatsBuffer(true);
    this.destroyEnvExtJobsBuffer(true);
    this.releaseTracked(this.dummyGiOctTexture, true);
    this.dummyGiOctTexture = null;
    this.dummyGiOctView = null;
    this.releaseTracked(this.dummyGiEnvShTexture, true);
    this.dummyGiEnvShTexture = null;
    this.dummyGiEnvShView = null;
    this.releaseTracked(this.dummyGiProbeGeomBuffer, true);
    this.dummyGiProbeGeomBuffer = null;
    for(const b of this.dummyReceiverBuffers??[])this.releaseTracked(b,true);
    this.dummyReceiverBuffers=null;
    this.halfGiLinearSampler = null;
    this.releaseTracked(this.megaV2ParamsBuffer, true);
    this.megaV2ParamsBuffer = null;
    this.releaseTracked(this.dummyPrevDepthTexture, true);
    this.dummyPrevDepthTexture = null;
    this.dummyPrevDepthView = null;
    this.releaseTracked(this.dummyTemporalSeedViewBuffer, true);
    this.dummyTemporalSeedViewBuffer = null;
    this.releaseTracked(this.dummyClosureCtrlBuffer, true);
    this.dummyClosureCtrlBuffer = null;
    this.lastSunShadowMaskTexture = null;
    this.auditSunShadowMaskTexture?.destroy();
    this.auditSunShadowMaskTexture = null;
    this.auditSunShadowMaskSize = [0, 0];
    this.auditSunShadowMaskFrame = -1;
    this.releaseTracked(this.paramsBuffer, true);
    this.paramsBuffer = null;
    this.destroyVbaoHalfResources(true);
    this.releaseTracked(this.neutralLocalDirectTexture, true);
    this.neutralLocalDirectTexture = null;
    this.neutralLocalDirectView = null;
    this.releaseTracked(this.ltcLutTexture, true);
    this.ltcLutTexture = null;
    this.ltcLutEntries = null;
    this.localVsmCompareEntry = null;
    this.solarLutSampler = null;
  }

  private destroyLightingTerms(immediate = false): void {
    const hadTextures =
      this.localTermsTexture !== null ||
      this.neutralLocalTermsTexture !== null ||
      this.halfGiEnvBuffer !== null;
    this.releaseTracked(this.lightingTermsBuffer, immediate);
    this.lightingTermsBuffer = null;
    this.releaseTracked(this.lightingTermsExtBuffer, immediate);
    this.lightingTermsExtBuffer = null;
    this.lightingTermsInfo = null;
    this.releaseTracked(this.localTermsTexture, immediate);
    this.localTermsTexture = null;
    this.localTermsView = null;
    this.localTermsSize = [0, 0];
    this.releaseTracked(this.neutralLocalTermsTexture, immediate);
    this.neutralLocalTermsTexture = null;
    this.neutralLocalTermsView = null;
    this.destroyHalfGiEnvTargets(immediate);
    if (hadTextures) {
      this.bindGroups.clear();
    }
  }

  private ensureVbaoHalfLayout(): GPUBindGroupLayout {
    if (this.vbaoHalfLayout0 === null) {
      this.vbaoHalfLayout0 = this.device.createBindGroupLayout({
        label: "Opaque deferred/VBAO half-res g0",
        entries: [
          { binding: 0, visibility: COMPUTE, texture: { sampleType: "depth" } },
          { binding: 1, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 2, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 3, visibility: COMPUTE, texture: { sampleType: "uint" } },
          { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
          {
            binding: 5,
            visibility: COMPUTE,
            storageTexture: { format: INLINE_VBAO_HALF_TEX_FORMAT, access: "write-only" }
          },
          { binding: 6, visibility: COMPUTE, texture: { sampleType: "uint" } }
        ]
      });
    }
    return this.vbaoHalfLayout0;
  }

  private prepareVbaoHalf(
    priority = PipelineCompilationPriority.Normal,
    slices = INLINE_VBAO_SLICES,
    steps = INLINE_VBAO_STEPS_PER_SIDE,
    revertFixes = false
  ): Promise<void> {
    const key = `${slices}:${steps}:${revertFixes ? 1 : 0}`;
    const existing = this.vbaoHalfPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const layout0 = this.ensureVbaoHalfLayout();
    const entry: LocalPipelineEntry = {
      layouts: [layout0],
      ready: Promise.resolve()
    };
    const vbaoSource = vbaoHalfResComputeWgsl(slices, steps, revertFixes);
    const ready = this.compileComputePipeline(
      `Opaque deferred/VBAO half-res (${key})`, entry.layouts, vbaoSource, priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.vbaoHalfPipelines.get(key) === entry) {
          this.vbaoHalfPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.vbaoHalfPipelines.set(key, entry);
    return ready;
  }

  private getReadyVbaoHalfOrKickAsync(
    slices = INLINE_VBAO_SLICES,
    steps = INLINE_VBAO_STEPS_PER_SIDE,
    revertFixes = false
  ): LocalPipelineEntry | null {
    const key = `${slices}:${steps}:${revertFixes ? 1 : 0}`;
    const exact = this.vbaoHalfPipelines.get(key);
    if (exact !== undefined && exact.pipeline !== undefined) {
      return exact;
    }
    void this.prepareVbaoHalf(PipelineCompilationPriority.Material, slices, steps, revertFixes).catch(() => undefined);
    const fallback = this.vbaoHalfPipelines.get(`${INLINE_VBAO_SLICES}:${INLINE_VBAO_STEPS_PER_SIDE}:0`);
    if (fallback !== undefined && fallback.pipeline !== undefined) {
      return fallback;
    }
    return null;
  }

  private ensureVbaoHalfResources(
    width: number,
    height: number
  ): {
    readonly view: GPUTextureView;
    readonly uniformBuffer: GPUBuffer;
    readonly halfWidth: number;
    readonly halfHeight: number;
  } {
    const halfWidth = Math.max(1, (width + 1) >> 1);
    const halfHeight = Math.max(1, (height + 1) >> 1);
    if (this.vbaoHalfUniformBuffer === null) {
      this.vbaoHalfUniformBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "Opaque deferred/VBAO half-res uniforms",
          size: INLINE_VBAO_HALF_UNIFORM_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        }),
        INLINE_VBAO_HALF_UNIFORM_BYTES,
        "Opaque deferred/VBAO half-res uniforms",
        "VBAO",
        "work-cache"
      );
    }
    if (
      this.vbaoHalfTexture === null ||
      this.vbaoHalfView === null ||
      this.vbaoHalfSize[0] !== halfWidth ||
      this.vbaoHalfSize[1] !== halfHeight
    ) {
      this.releaseTracked(this.vbaoHalfTexture);
      this.vbaoHalfTexture = this.trackTexture(
        this.device.createTexture({
          label: "Opaque deferred/VBAO half-res",
          size: [halfWidth, halfHeight],
          format: INLINE_VBAO_HALF_TEX_FORMAT,
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
        }),
        halfWidth,
        halfHeight,
        INLINE_VBAO_HALF_TEX_FORMAT,
        "Opaque deferred/VBAO half-res",
        "VBAO",
        "work-cache"
      );
      this.vbaoHalfView = createNativeTextureView(this.vbaoHalfTexture);
      this.vbaoHalfSize = [halfWidth, halfHeight];
      this.bindGroups.clear();
    }
    return {
      view: this.vbaoHalfView,
      uniformBuffer: this.vbaoHalfUniformBuffer,
      halfWidth,
      halfHeight
    };
  }

  private destroyVbaoHalfResources(immediate = false): void {
    const hadAny = this.vbaoHalfTexture !== null || this.vbaoHalfUniformBuffer !== null;
    if (this.vbaoHalfTexture !== null) {
      this.releaseTracked(this.vbaoHalfTexture, immediate);
      this.vbaoHalfTexture = null;
      this.vbaoHalfView = null;
      this.vbaoHalfSize = [0, 0];
    }
    if (this.vbaoHalfUniformBuffer !== null) {
      this.releaseTracked(this.vbaoHalfUniformBuffer, immediate);
      this.vbaoHalfUniformBuffer = null;
    }
    if (hadAny) {
      this.bindGroups.clear();
    }
  }
}
