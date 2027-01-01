import type {GiBroadUncertainRiskResources} from "../gi/GiBroadUncertainRisk.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { OpaqueDeferredLightingDescriptorProfile } from "../../gpu/AppearanceProgramRegistry.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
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
  OPAQUE_DEFERRED_AERIAL_PERSPECTIVE_BINDING,
  OPAQUE_DEFERRED_AERIAL_TRANSMITTANCE_BINDING,
  OPAQUE_DEFERRED_FOG_FRAME_BINDING,
  OPAQUE_DEFERRED_FOG_HORIZON_BINDING,
  OPAQUE_DEFERRED_FOG_INSCATTER_BINDING,
  OPAQUE_DEFERRED_FOG_PARAMS_BINDING,
  OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING,
  OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING,
  OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING,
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
  opaqueDeferredHalfResGiFallbackWgsl,
  opaqueDeferredLocalLightWgsl,
  opaqueDeferredLocalLightTileCullWgsl,
  opaqueDeferredLocalIndirectFinalizeWgsl,
  opaqueDeferredLocalRectOnlyFastWgsl,
  opaqueDeferredLocalRectSpecFastWgsl,
  opaqueDeferredLocalPunctualFastWgsl,
  opaqueDeferredLocalPunctualIndFastWgsl,
  opaqueDeferredLocalLightExtWgsl,
  type LocalLightTileCullOptions,
  type LocalRectOnlyFastOptions,
  type LocalPunctualFastOptions,
  type LocalPunctualIndFastOptions,
  type LocalLightExtOptions
} from "../../shaders/opaque_deferred_lighting.js";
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
import { localShadowMaskResolveWgsl, NATIVE_LOCAL_VSM_SAMPLER_BINDING } from "../../shaders/vsm/vsm_local_sampling.js";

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
  fastSteadyPipeline?: GPUComputePipeline;
  extPipeline?: GPUComputePipeline;
  extSteadyPipeline?: GPUComputePipeline;
  wavePipeline?: GPUComputePipeline;
}

export interface HalfResGiSparseReflDispatch {
  readonly tileArgs: GPUBuffer;
  readonly tileList: GPUBuffer;
  readonly tileState: GPUBuffer;
  readonly frameSeq: number;
  readonly halfTilesX: number;
  readonly halfTilesY: number;
}

const COMPUTE = GPUShaderStage.COMPUTE;
const ENV_EXT_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0]);
const REFL_TILE_ARGS_RESET = new Uint32Array([0, 1, 1, 0]);
const HALF_GI_FB_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0]);
const LOCAL_RECT_SPEC_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0]);
const GI_GAP_STATS_RESET = new Uint32Array([0, 0, 0, 0]);
const LOCAL_EXT_AND_IND_INDIRECT_RESET = new Uint32Array([
  0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 1, 1, 0
]);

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
  const hasSlab2 = profile.hasSlab2 !== false;
  const hasThinFilm = profile.hasThinFilm !== false;
  const debugView = profile.debugView === true;
  const lightingTerms = profile.lightingTerms === true && !debugView;
  const inlineAerial =
    profile.physicalSun &&
    profile.inlineAerial === true &&
    profile.ambientOcclusion === "off" &&
    !clouds &&
    !debugView &&
    !lightingTerms;
  const inlineAnalyticFog =
    profile.physicalSun &&
    profile.inlineAnalyticFog === true &&
    profile.ambientOcclusion === "off" &&
    !clouds &&
    !debugView &&
    !lightingTerms;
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
    Number(hasSlab2),
    Number(hasThinFilm),
    Number(profile.hasIndependentSourceClosures === true),
    Number(inlineAerial),
    Number(inlineAnalyticFog),
    Number(debugView),
    Number(lightingTerms)
  ].join("/");
}

/** Current-command receiver visibility; ready means that the actual Atlas-PCF
 * producer was encoded, not that every possible shadow source is represented by
 * the 16-channel mask. Callers may only consume admitted source channels. */
export type CurrentLocalVisibility = Readonly<{
  frameIndex: number | undefined;
  width: number;
  height: number;
}> & (
  | Readonly<{ status: "ready"; view: GPUTextureView; texture: GPUTexture; tileLitBuffer: GPUBuffer }>
  | Readonly<{ status: "inactive" | "unavailable"; reason: string; view: null; texture: null; tileLitBuffer: null }>
);

interface LocalVisibilitySource {
  readonly frameIndex?: number;
  readonly width: number;
  readonly height: number;
  readonly settings: GPUBuffer;
  readonly depth: GPUTexture;
  readonly rt2View: GPUTextureView;
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  readonly requested: boolean;
}

function sameLocalVisibilityBinding(a: GPUBindingResource | undefined, b: GPUBindingResource | undefined): boolean {
  if (a === b) return true;
  return !!a && !!b && "buffer" in a && "buffer" in b && a.buffer === b.buffer &&
    (a.offset ?? 0) === (b.offset ?? 0) && a.size === b.size;
}

/**
 * Owns the decoupled Pass 2A (Clustered Local Lights + Local VSM) and Pass 2B
 * (Physical Sun Direct + conditional Hybrid Sun Shadow/Clouds + GI + IBL + 32-bit VBAO
 * + SSSR + HDR) compute pipelines for NativeSurface's G-Buffer-First deferred path.
 */
export class OpaqueDeferredLightingPass {
  private readonly localPipelines = new Map<string, LocalPipelineEntry>();
  private readonly localTileCullPipelines = new Map<string, LocalPipelineEntry>();
  private localIndirectFinalizePipeline: LocalPipelineEntry | null = null;
  private readonly localRectFastPipelines = new Map<string, LocalPipelineEntry>();
  private readonly localRectSpecFastPipelines = new Map<string, LocalPipelineEntry>();
  private readonly localPunctualFastPipelines = new Map<string, LocalPipelineEntry>();
  private readonly localPunctualIndFastPipelines = new Map<string, LocalPipelineEntry>();
  private readonly localExtPipelines = new Map<string, LocalPipelineEntry>();
  private localExtTilesBuffer: GPUBuffer | null = null;
  private localExtIndirectBuffer: GPUBuffer | null = null;
  private localExtOnlyIndirectBuffer: GPUBuffer | null = null;
  private localRectSpecJobsBuffer: GPUBuffer | null = null;
  private localTileActiveBuffer: GPUBuffer | null = null;
  private dummyTileActiveBuffer: GPUBuffer | null = null;
  private localExtSize: [number, number, boolean] = [0, 0, false];
  private appliedInlineAerial = false;
  private dummyClosureCtrlBuffer: GPUBuffer | null = null;
  private dummyDepthPyramidTexture: GPUTexture | null = null;
  private dummyDepthPyramidView: GPUTextureView | null = null;
  private halfResGiPipeline: LocalPipelineEntry | null = null;
  private halfResGiReflPipeline: LocalPipelineEntry | null = null;
  private halfResGiFallbackPipeline: LocalPipelineEntry | null = null;
  private halfResGiTermsPipeline: LocalPipelineEntry | null = null;
  private halfGiPackedTexture: GPUTexture | null = null;
  private halfGiPackedView: GPUTextureView | null = null;
  private halfGiFbJobsBuffer: GPUBuffer | null = null;
  private halfGiSize: readonly [number, number] = [0, 0];
  private halfGiEnvBuffer: GPUBuffer | null = null;
  private halfGiEnvSize: readonly [number, number] = [0, 0];
  private halfGiReflTileArgs: GPUBuffer | null = null;
  private halfGiReflTileList: GPUBuffer | null = null;
  private halfGiReflTileState: GPUBuffer | null = null;
  private halfGiReflTileUniform: GPUBuffer | null = null;
  private readonly halfGiReflCtrlData = new ArrayBuffer(16);
  private readonly halfGiReflCtrlU32 = new Uint32Array(this.halfGiReflCtrlData);
  private readonly halfGiReflCtrlF32 = new Float32Array(this.halfGiReflCtrlData);
  private halfGiReflTileSize: [number, number] = [0, 0];
  private halfGiReflSeq = 10;
  private prepassHalfGiFrame: {
    readonly packedView: GPUTextureView;
    readonly halfWidth: number;
    readonly halfHeight: number;
  } | null = null;
  private dummyGiOctTexture: GPUTexture | null = null;
  private dummyGiOctView: GPUTextureView | null = null;
  private dummyGiEnvShTexture: GPUTexture | null = null;
  private dummyGiEnvShView: GPUTextureView | null = null;
  private dummyGiProbeGeomBuffer: GPUBuffer | null = null;
  private dummyReceiverBuffers: GPUBuffer[] | null=null;
  private halfGiLinearSampler: GPUSampler | null = null;
  private readonly useF16: boolean;
  private readonly useSubgroups: boolean;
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
  private localShadowResolvePipeline: LocalPipelineEntry | null = null;
  private currentLocalVisibility: Readonly<{
    encoder: GPUCommandEncoder;
    source: LocalVisibilitySource;
    publication: CurrentLocalVisibility;
  }> | null = null;
  private localShadowMaskTexture: GPUTexture | null = null;
  private localShadowMaskView: GPUTextureView | null = null;
  private localShadowTileLitBuffer: GPUBuffer | null = null;
  private localShadowMaskSize: readonly [number, number] = [0, 0];
  private solarLutSampler: GPUSampler | null = null;
  private readonly trackedHandles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly shaderModules = new Map<string, GPUShaderModule>();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.useF16 = device.features?.has("shader-f16") ?? false;
    this.useSubgroups = device.features?.has("subgroups" as GPUFeatureName) ?? false;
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
    for (const entries of [
      this.localPipelines,
      this.localRectFastPipelines,
      this.localRectSpecFastPipelines,
      this.localPunctualFastPipelines,
      this.localPunctualIndFastPipelines,
      this.localExtPipelines
    ]) {
      for (const entry of entries.values()) {
        if (entry.pipeline === undefined) jobs.push(entry.ready);
      }
    }
    if (jobs.length > 0) {
      await Promise.allSettled(jobs);
    }
  }

  /** True when the most recent encode() fused opaque aerial perspective into Pass 2B env-gi. */
  get lastAppliedInlineAerial(): boolean {
    return this.appliedInlineAerial;
  }

  /** Retired ReSTIR Mode B reservoir memory in bytes (always strictly 0 B in Card H2 V2-H2-Ultra). */
  get restirReservoirBytes(): number {
    return 0;
  }

  /** Persistent demodulated RGB9E5 spatio-temporal history bytes for MegaLightsV2 (<= 16 B/px when active, 0 B when off). */
  get megaLightsV2HistoryBytes(): number {
    return 0;
  }

  /** Cold diagnostic access to persistent half-res GI and sun-shadow textures (0 B when uncalled). */
  get lastAuditProducts(): Readonly<{
    halfGiPacked: GPUTexture | null;
    sunShadowMask: GPUTexture | null;
    sunShadowMaskUnaliased: boolean;
    sunShadowInputs: Readonly<SunShadowProbeInputs>;
    lightingTerms: Readonly<{ buffer: GPUBuffer; extBuffer: GPUBuffer | null; width: number; height: number; frame: number }> | null;
    megaLightsV2RayReq: GPUBuffer | null;
    directDemand:Readonly<{active:boolean;commandId:number|null;frameIndex:number;hybrid:boolean;allStoch:boolean;revertDemandSkip:boolean;detProducer:boolean;width:number;height:number;demandOffsetBytes:number;demandWords:number;buffer:GPUBuffer|null}>;
  }> {
    const hasUnaliasedCopy = this.auditSunShadowMaskTexture !== null && this.auditSunShadowMaskFrame >= 0;
    return {
      halfGiPacked: this.halfGiPackedTexture,
      sunShadowMask: hasUnaliasedCopy ? this.auditSunShadowMaskTexture : this.lastSunShadowMaskTexture,
      sunShadowMaskUnaliased: hasUnaliasedCopy,
      sunShadowInputs: this.lastSunShadowInputs,
      lightingTerms:
        this.lightingTermsBuffer !== null && this.lightingTermsInfo !== null
          ? { buffer: this.lightingTermsBuffer, extBuffer: this.lightingTermsExtBuffer, ...this.lightingTermsInfo }
          : null,
      megaLightsV2RayReq: null,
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
      jobs.push(this.prepareHalfResGi(PipelineCompilationPriority.Material, false, profile.reflections !== "off"));
      // Prewarm the steady-state GI env variant with ambientOcclusion: "off" (when VBAO is unconsumed)
      // so steady GI frames drop wg_vbao_half[36] LDS + 14 VGPRs with zero async compile wait.
      if (profile.ambientOcclusion !== "off") {
        jobs.push(
          this.prepareEnv(
            { ...primaryEnvProfile, ambientOcclusion: "off" },
            PipelineCompilationPriority.Material
          )
        );
        if (profile.physicalSun && !profile.clouds && !profile.debugView && !profile.lightingTerms) {
          jobs.push(
            this.prepareEnv(
              { ...primaryEnvProfile, ambientOcclusion: "off", inlineAerial: true },
              PipelineCompilationPriority.Material
            ),
            this.prepareEnv(
              { ...primaryEnvProfile, ambientOcclusion: "off", inlineAerial: false, inlineAnalyticFog: true },
              PipelineCompilationPriority.Material
            ),
            this.prepareEnv(
              { ...primaryEnvProfile, ambientOcclusion: "off", inlineAerial: true, inlineAnalyticFog: true },
              PipelineCompilationPriority.Material
            )
          );
        }
      } else if (profile.physicalSun && !profile.clouds && !profile.debugView && !profile.lightingTerms) {
        jobs.push(
          this.prepareEnv(
            { ...primaryEnvProfile, inlineAerial: true },
            PipelineCompilationPriority.Material
          ),
          this.prepareEnv(
            { ...primaryEnvProfile, inlineAerial: false, inlineAnalyticFog: true },
            PipelineCompilationPriority.Material
          ),
          this.prepareEnv(
            { ...primaryEnvProfile, inlineAerial: true, inlineAnalyticFog: true },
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
      const noContact = profile.localContactShadows ? { ...profile, localContactShadows: false } : profile;
      const hasLocalShadows = profile.localShadows && (demand?.localShadowCasters ?? true);
      const hasShadowedRect =
        hasLocalShadows && (demand === undefined ? profile.hasRectAreaLights !== false : demand.hasShadowedRectAreaLights === true);
      const hasRect =
        demand === undefined
          ? profile.hasRectAreaLights !== false
          : demand.hasShadowedRectAreaLights === true || demand.hasUnshadowedRectAreaLights === true;
      const hasPunctualOrDir =
        demand === undefined
          ? true
          : demand.hasPunctualLocalLights === true || demand.hasDirectionalLights === true || !hasRect;
      const hasInd = (demand?.hasIndependentSourceClosures ?? profile.hasIndependentSourceClosures) === true;
      const hasAuthoredRect =
        hasRect && (demand?.hasAuthoredSourceRadiometry ?? profile.hasAuthoredSourceRadiometry) === true;
      const runSplitBoth = hasRect && hasPunctualOrDir;
      const directProfile: OpaqueDeferredLightingDescriptorProfile = {
        ...noContact,
        localShadows: hasLocalShadows,
        hasRectAreaLights: hasRect,
        hasIndependentSourceClosures: hasInd,
        hasAuthoredSourceRadiometry: hasAuthoredRect
      };
      jobs.push(
        this.prepareLocal(directProfile, PipelineCompilationPriority.Material),
        this.prepareLocalTileCull(
          {
            hasRectLights: hasRect,
            hasPunctualOrDir,
            hasInd,
            directIndRoute: hasInd && hasPunctualOrDir,
            hasLocalShadows,
            skipEmptyTiles: true
          },
          PipelineCompilationPriority.Material
        ),
        this.prepareLocalIndirectFinalize(PipelineCompilationPriority.Material),
        ...(hasRect
          ? [
              this.prepareLocalRectFast(
                {
                  hasShadowedRect,
                  localContactShadows: false,
                  hasInd,
                  hasAuthoredRect,
                  hasScratchHdr: runSplitBoth
                },
                PipelineCompilationPriority.Material
              )
            ]
          : []),
        ...(hasPunctualOrDir
          ? [
              this.prepareLocalPunctualFast(
                {
                  localShadows: hasLocalShadows,
                  localContactShadows: false,
                  hasInd,
                  hasPrevRectHdr: runSplitBoth
                },
                PipelineCompilationPriority.Material
              ),
              ...(hasInd
                ? [
                    this.prepareLocalPunctualIndFast(
                      {
                        localShadows: hasLocalShadows,
                        localContactShadows: false,
                        hasPrevRectHdr: runSplitBoth
                      },
                      PipelineCompilationPriority.Material
                    )
                  ]
                : [])
            ]
          : []),
        this.prepareLocalExt(
          {
            localShadows: hasLocalShadows,
            localContactShadows: false,
            hasRectAreaLights: hasRect,
            hasAuthoredRect,
            hasPrevRectHdr: runSplitBoth,
            hasInd
          },
          {
            hasCoat: profile.hasCoat !== false,
            hasTranslucency: profile.hasTranslucency !== false,
            hasSlab2: profile.hasSlab2 !== false,
            hasThinFilm: profile.hasThinFilm !== false
          },
          PipelineCompilationPriority.Material
        ),
        ...(profile.localShadows ? [this.prepareLocalShadowResolve(PipelineCompilationPriority.Material)] : [])
      );
      if (hasLocalShadows && profile.localContactShadows && demand?.hasLocalContactShadows === true) {
        const contactProfile: OpaqueDeferredLightingDescriptorProfile = {
          ...profile,
          localShadows: true,
          hasRectAreaLights: hasRect,
          hasIndependentSourceClosures: hasInd,
          hasAuthoredSourceRadiometry: hasAuthoredRect
        };
        jobs.push(
          this.prepareLocal(contactProfile, PipelineCompilationPriority.Material),
          ...(hasRect
            ? [
                this.prepareLocalRectFast(
                  {
                    hasShadowedRect,
                    localContactShadows: hasShadowedRect,
                    hasInd,
                    hasAuthoredRect,
                    hasScratchHdr: runSplitBoth
                  },
                  PipelineCompilationPriority.Material
                )
              ]
            : []),
          ...(hasPunctualOrDir
            ? [
                this.prepareLocalPunctualFast(
                  {
                    localShadows: true,
                    localContactShadows: true,
                    hasInd,
                    hasPrevRectHdr: runSplitBoth
                  },
                  PipelineCompilationPriority.Material
                ),
                ...(hasInd
                  ? [
                      this.prepareLocalPunctualIndFast(
                        {
                          localShadows: true,
                          localContactShadows: true,
                          hasPrevRectHdr: runSplitBoth
                        },
                        PipelineCompilationPriority.Material
                      )
                    ]
                  : [])
              ]
            : []),
          this.prepareLocalExt(
            {
              localShadows: true,
              localContactShadows: true,
              hasRectAreaLights: hasRect,
              hasAuthoredRect,
              hasPrevRectHdr: runSplitBoth,
              hasInd
            },
            {
              hasCoat: profile.hasCoat !== false,
              hasTranslucency: profile.hasTranslucency !== false,
              hasSlab2: profile.hasSlab2 !== false,
              hasThinFilm: profile.hasThinFilm !== false
            },
            PipelineCompilationPriority.Material
          )
        );
      }
    }
    return Promise.all(jobs).then(() => undefined);
  }

  private ensureDummyTileActiveBuffer(): GPUBuffer {
    if (this.dummyTileActiveBuffer === null) {
      this.dummyTileActiveBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "Opaque deferred/dummy local tile active",
          size: 4,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        }),
        4,
        "Opaque deferred/dummy local tile active",
        "LocalLights",
        "resident"
      );
      this.device.queue.writeBuffer(this.dummyTileActiveBuffer, 0, new Uint32Array([1]));
    }
    return this.dummyTileActiveBuffer;
  }

  private ensureLocalExtResources(width: number, height: number, hasInd = false): {
    readonly tilesBuffer: GPUBuffer;
    readonly indirectBuffer: GPUBuffer;
    readonly extIndirectBuffer: GPUBuffer;
    readonly rectSpecJobsBuffer: GPUBuffer;
    readonly tileActiveBuffer: GPUBuffer;
  } {
    if (
      this.localExtTilesBuffer !== null &&
      this.localExtIndirectBuffer !== null &&
      this.localExtOnlyIndirectBuffer !== null &&
      this.localRectSpecJobsBuffer !== null &&
      this.localTileActiveBuffer !== null &&
      this.localExtSize[0] === width &&
      this.localExtSize[1] === height &&
      this.localExtSize[2] === hasInd
    ) {
      return {
        tilesBuffer: this.localExtTilesBuffer,
        indirectBuffer: this.localExtIndirectBuffer,
        extIndirectBuffer: this.localExtOnlyIndirectBuffer,
        rectSpecJobsBuffer: this.localRectSpecJobsBuffer,
        tileActiveBuffer: this.localTileActiveBuffer
      };
    }
    this.destroyLocalExtResources();
    const tileCount = Math.max(2, Math.ceil(width / 8) * Math.ceil(height / 8));
    // 3 compact indirect tile job queues (rect, punctual, per-tile ext masks) + optional 4th queue (ind),
    // followed by a 1D compacted extended-pixel coordinate list (1 u32/px worst-case) for 100%-lane ClusteredLocalExt.
    const queueCount = hasInd ? 4 : 3;
    const pixelCount = Math.max(1, width * height);
    const tilesBytes = Math.max(64, tileCount * 16 * queueCount + pixelCount * 4);
    this.localExtTilesBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local sparse tile jobs",
        size: tilesBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      tilesBytes,
      "Opaque deferred/local sparse tile jobs",
      "LocalLights",
      "work-cache"
    );
    // 2 x 64 B cache-line-isolated indirect dispatch headers (offset 0 = rect, 64 = punctual) + 32 B pure-ind counter at word 35.
    this.localExtIndirectBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local sparse tile indirect",
        size: 160,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      }),
      160,
      "Opaque deferred/local sparse tile indirect",
      "LocalLights",
      "work-cache"
    );
    // 2 x 64 B cache-line-isolated indirect headers (offset 0 = Ext, offset 64 = Ind when hasInd).
    this.localExtOnlyIndirectBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local ext+ind sparse indirect",
        size: 128,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      }),
      128,
      "Opaque deferred/local ext+ind sparse indirect",
      "LocalLights",
      "work-cache"
    );
    // Compacted glossy-only RectAreaLight pixel queue ([0..3]=indirect, [4..4+numTiles-1]=per-tile raw_mask, [4+numTiles..]=packed_xy).
    const rectSpecBytes = Math.max(64, (4 + tileCount + pixelCount) * 4);
    this.localRectSpecJobsBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local rect-spec compacted jobs",
        size: rectSpecBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      }),
      rectSpecBytes,
      "Opaque deferred/local rect-spec compacted jobs",
      "LocalLights",
      "work-cache"
    );
    // Per-8x8-tile active local-light flag (always >= 2 u32s so arrayLength == 1 unambiguously marks dummy fallback).
    const tileActiveBytes = tileCount * 4;
    this.localTileActiveBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/local tile active mask",
        size: tileActiveBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      tileActiveBytes,
      "Opaque deferred/local tile active mask",
      "LocalLights",
      "work-cache"
    );
    this.localExtSize = [width, height, hasInd];
    this.bindGroups.clear();
    return {
      tilesBuffer: this.localExtTilesBuffer,
      indirectBuffer: this.localExtIndirectBuffer,
      extIndirectBuffer: this.localExtOnlyIndirectBuffer,
      rectSpecJobsBuffer: this.localRectSpecJobsBuffer,
      tileActiveBuffer: this.localTileActiveBuffer
    };
  }

  private destroyLocalExtResources(immediate = false): void {
    if (
      this.localExtTilesBuffer !== null ||
      this.localExtIndirectBuffer !== null ||
      this.localExtOnlyIndirectBuffer !== null ||
      this.localRectSpecJobsBuffer !== null ||
      this.localTileActiveBuffer !== null
    ) {
      this.releaseTracked(this.localExtTilesBuffer, immediate);
      this.releaseTracked(this.localExtIndirectBuffer, immediate);
      this.releaseTracked(this.localExtOnlyIndirectBuffer, immediate);
      this.releaseTracked(this.localRectSpecJobsBuffer, immediate);
      this.releaseTracked(this.localTileActiveBuffer, immediate);
      this.localExtTilesBuffer = null;
      this.localExtIndirectBuffer = null;
      this.localExtOnlyIndirectBuffer = null;
      this.localRectSpecJobsBuffer = null;
      this.localTileActiveBuffer = null;
      this.localExtSize = [0, 0, false];
      this.bindGroups.clear();
    }
  }

  private prepareLocalShadowResolve(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.localShadowResolvePipeline !== null) {
      return this.localShadowResolvePipeline.ready;
    }
    const g0Layout = this.device.createBindGroupLayout({
      label: "LocalShadow/Atlas-PCF-Resolve g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 6, visibility: COMPUTE, sampler: { type: "comparison" } },
        { binding: 7, visibility: COMPUTE, storageTexture: { format: "rgba32uint", access: "write-only" } },
        { binding: 8, visibility: COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const layouts = [g0Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "LocalShadow/Atlas-PCF-Resolve",
      layouts,
      localShadowMaskResolveWgsl(),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localShadowResolvePipeline === entry) {
          this.localShadowResolvePipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localShadowResolvePipeline = entry;
    return ready;
  }

  /** Encode the one actual current-view local-shadow resolve before any
   * consumer. The opaque direct pass consumes this publication; non-GI paths
   * call the same producer on demand. Cold/missing inputs never publish a
   * previous texture as current visibility. */
  encodeCurrentLocalVisibility(encoder: GPUCommandEncoder, source: LocalVisibilitySource): CurrentLocalVisibility {
    const already = this.currentLocalVisibility;
    if (already?.encoder === encoder) {
      if (!this.sameLocalVisibilitySource(already.source, source)) {
        throw new Error("OpaqueDeferredLighting: conflicting local visibility source in one command");
      }
      return already.publication;
    }
    const base = { frameIndex: source.frameIndex, width: source.width, height: source.height };
    const publish = (publication: CurrentLocalVisibility): CurrentLocalVisibility => {
      this.currentLocalVisibility = { encoder, source, publication };
      return publication;
    };
    const absent = (status: "inactive" | "unavailable", reason: string) =>
      publish({ ...base, status, reason, view: null, texture: null, tileLitBuffer: null });
    if (!source.requested) {
      this.destroyLocalShadowMask();
      return absent("inactive", "no-local-shadow-demand");
    }
    const directory = source.lightingEntries.find(e => e.binding === 2);
    const ranges = source.lightingEntries.find(e => e.binding === 9);
    const atlas = source.lightingEntries.find(e => e.binding === 10);
    if (!directory || !ranges || !atlas) return absent("unavailable", "current-shadow-input-missing");
    if (this.localShadowResolvePipeline === null) {
      void this.prepareLocalShadowResolve(PipelineCompilationPriority.Material).catch(() => undefined);
    }
    const entry = this.localShadowResolvePipeline;
    if (entry?.pipeline === undefined) return absent("unavailable", "shadow-pipeline-not-ready");
    const halfW = Math.max(1, (source.width + 1) >> 1);
    const halfH = Math.max(1, (source.height + 1) >> 1);
    const shadow = this.ensureLocalShadowMaskResources(halfW, halfH, source.width, source.height);
    const g0 = this.bindGroups.create(this.device, {
      label: "LocalShadow/Atlas-PCF-Resolve g0",
      layout: entry.layouts[0]!,
      entries: [
        { binding: 0, resource: { buffer: source.settings } },
        { binding: 1, resource: createNativeTextureView(source.depth) },
        { binding: 2, resource: source.rt2View },
        { binding: 3, resource: ranges.resource },
        { binding: 4, resource: directory.resource },
        { binding: 5, resource: atlas.resource },
        { binding: 6, resource: this.ensureLocalVsmCompareEntry().resource },
        { binding: 7, resource: shadow.view },
        { binding: 8, resource: shadow.tileLitBuffer }
      ]
    });
    const pass = beginNativeComputePass(encoder, 341, { label: "LocalShadow/Atlas-PCF-Resolve" });
    pass.setPipeline(entry.pipeline);
    pass.setBindGroup(0, g0);
    pass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8));
    pass.end();
    return publish({ ...base, status: "ready", view: shadow.view, texture: this.localShadowMaskTexture!, tileLitBuffer: shadow.tileLitBuffer });
  }

  private sameLocalVisibilitySource(a: LocalVisibilitySource, b: LocalVisibilitySource): boolean {
    return a.frameIndex === b.frameIndex && a.requested === b.requested && a.width === b.width && a.height === b.height &&
      a.settings === b.settings && a.depth === b.depth && a.rt2View === b.rt2View && [2, 9, 10].every(binding =>
        sameLocalVisibilityBinding(a.lightingEntries.find(e => e.binding === binding)?.resource,
          b.lightingEntries.find(e => e.binding === binding)?.resource));
  }

  private consumeLocalVisibility(encoder: GPUCommandEncoder, source: LocalVisibilitySource,
    publication: CurrentLocalVisibility | undefined): CurrentLocalVisibility {
    if (publication === undefined) return this.encodeCurrentLocalVisibility(encoder, source);
    const current = this.currentLocalVisibility;
    if (!current || current.publication !== publication || current.encoder !== encoder ||
      !this.sameLocalVisibilitySource(current.source, source)) {
      throw new Error("OpaqueDeferredLighting: current local visibility source/command mismatch");
    }
    if (publication.status === "ready" && (publication.texture !== this.localShadowMaskTexture ||
      publication.view !== this.localShadowMaskView || publication.tileLitBuffer !== this.localShadowTileLitBuffer)) {
      throw new Error("OpaqueDeferredLighting: current local visibility was retired before use");
    }
    return publication;
  }

  private ensureLocalShadowMaskResources(
    halfW: number,
    halfH: number,
    fullW: number,
    fullH: number
  ): { readonly view: GPUTextureView; readonly tileLitBuffer: GPUBuffer } {
    if (
      this.localShadowMaskTexture !== null &&
      this.localShadowMaskView !== null &&
      this.localShadowTileLitBuffer !== null &&
      this.localShadowMaskSize[0] === halfW &&
      this.localShadowMaskSize[1] === halfH
    ) {
      return { view: this.localShadowMaskView, tileLitBuffer: this.localShadowTileLitBuffer };
    }
    this.destroyLocalShadowMask();
    this.localShadowMaskTexture = this.trackTexture(
      this.device.createTexture({
        label: "LocalShadow/packed visibility mask",
        size: [halfW, halfH],
        format: "rgba32uint",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      }),
      halfW,
      halfH,
      "rgba32uint",
      "LocalShadow/packed visibility mask",
      "LocalLights",
      "work-cache"
    );
    this.localShadowMaskView = createNativeTextureView(this.localShadowMaskTexture);
    const tileLitBytes = Math.max(16, Math.ceil(fullW / 8) * Math.ceil(fullH / 8) * 4);
    this.localShadowTileLitBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "LocalShadow/per-tile lit bitmask",
        size: tileLitBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      tileLitBytes,
      "LocalShadow/per-tile lit bitmask",
      "LocalLights",
      "work-cache"
    );
    this.localShadowMaskSize = [halfW, halfH];
    this.bindGroups.clear();
    return { view: this.localShadowMaskView, tileLitBuffer: this.localShadowTileLitBuffer };
  }

  private destroyLocalShadowMask(immediate = false): void {
    if (this.localShadowMaskTexture !== null || this.localShadowTileLitBuffer !== null) {
      this.releaseTracked(this.localShadowMaskTexture, immediate);
      this.releaseTracked(this.localShadowTileLitBuffer, immediate);
      this.localShadowMaskTexture = null;
      this.localShadowMaskView = null;
      this.localShadowTileLitBuffer = null;
      this.localShadowMaskSize = [0, 0];
      this.bindGroups.clear();
    }
  }

  private localTileCullKey(opts: LocalLightTileCullOptions): string {
    return `${Number(opts.hasRectLights)}/${Number(opts.hasPunctualOrDir)}/${Number(opts.hasInd)}/${Number(opts.directIndRoute === true)}/${Number(opts.hasLocalShadows)}/${Number(opts.skipEmptyTiles)}`;
  }

  private prepareLocalTileCull(
    opts: LocalLightTileCullOptions,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = this.localTileCullKey(opts);
    const existing = this.localTileCullPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const directIndRoute = opts.directIndRoute === true && opts.hasInd && opts.hasPunctualOrDir;
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "read-only-storage" } });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "storage" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        uniform(0),
        texture(2, "unfilterable-float"),
        ...(directIndRoute ? [read(6)] : []),
        rw(9),
        rw(10),
        read(11),
        rw(12),
        ...(opts.hasLocalShadows ? [read(13)] : [])
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      entries: [read(0), uniform(1), read(3), uniform(4)]
    });
    const layouts = [g0Layout, g1Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred local-tile-cull/${key}`,
      layouts,
      opaqueDeferredLocalLightTileCullWgsl(opts),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localTileCullPipelines.get(key) === entry) {
          this.localTileCullPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localTileCullPipelines.set(key, entry);
    return ready;
  }

  private getReadyLocalTileCullOrKickAsync(opts: LocalLightTileCullOptions): LocalPipelineEntry | null {
    const key = this.localTileCullKey(opts);
    const existing = this.localTileCullPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareLocalTileCull(opts, PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private prepareLocalIndirectFinalize(
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.localIndirectFinalizePipeline !== null) {
      return this.localIndirectFinalizePipeline.ready;
    }
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const layouts = [g0Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      "Opaque deferred/local-indirect-finalize",
      layouts,
      opaqueDeferredLocalIndirectFinalizeWgsl(),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localIndirectFinalizePipeline === entry) {
          this.localIndirectFinalizePipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localIndirectFinalizePipeline = entry;
    return ready;
  }

  private getReadyLocalIndirectFinalizeOrKickAsync(): LocalPipelineEntry | null {
    const existing = this.localIndirectFinalizePipeline;
    if (existing !== undefined && existing !== null && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareLocalIndirectFinalize(PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private localRectFastKey(opts: LocalRectOnlyFastOptions): string {
    return `${Number(opts.hasShadowedRect)}/${Number(opts.localContactShadows)}/${Number(opts.hasInd)}/${Number(opts.hasAuthoredRect)}/${Number(opts.hasScratchHdr)}`;
  }

  private prepareLocalRectSpecFast(
    opts: LocalRectOnlyFastOptions,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = this.localRectFastKey(opts);
    const existing = this.localRectSpecFastPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "read-only-storage" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const needRanges = opts.hasShadowedRect || opts.localContactShadows;
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        uniform(0),
        texture(1, "unfilterable-float"),
        texture(2, "depth"),
        { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        texture(4, "unfilterable-float"),
        texture(5, "uint"),
        ...(opts.hasInd ? [read(6)] : []),
        ...(opts.hasScratchHdr
          ? [{ binding: 8, visibility: COMPUTE, storageTexture: { format: "rgba16float" as const, access: "write-only" as const } }]
          : []),
        read(13)
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      entries: [
        read(0),
        read(3),
        uniform(4),
        ...(needRanges ? [uniform(9)] : []),
        ...(opts.hasShadowedRect ? [texture(10, "uint")] : []),
        { binding: NATIVE_LTC_LUT_BINDING, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, visibility: COMPUTE, sampler: { type: "filtering" } },
        ...(opts.localContactShadows
          ? [{ binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } }]
          : [])
      ]
    });
    const layouts = [g0Layout, g1Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred local-rect-spec-fast/${key}`,
      layouts,
      opaqueDeferredLocalRectSpecFastWgsl(opts),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localRectSpecFastPipelines.get(key) === entry) {
          this.localRectSpecFastPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localRectSpecFastPipelines.set(key, entry);
    return ready;
  }

  private prepareLocalRectFast(
    opts: LocalRectOnlyFastOptions,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = this.localRectFastKey(opts);
    const specReady = this.prepareLocalRectSpecFast(opts, priority);
    const existing = this.localRectFastPipelines.get(key);
    if (existing !== undefined) {
      return Promise.all([existing.ready, specReady]).then(() => undefined);
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "read-only-storage" } });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "storage" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const needRanges = opts.hasShadowedRect || opts.localContactShadows;
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        uniform(0),
        texture(1, "unfilterable-float"),
        texture(2, "depth"),
        { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        texture(4, "unfilterable-float"),
        texture(5, "uint"),
        read(6),
        ...(opts.hasScratchHdr
          ? [{ binding: 8, visibility: COMPUTE, storageTexture: { format: "rgba16float" as const, access: "write-only" as const } }]
          : []),
        rw(9),
        read(10),
        read(11),
        rw(12),
        rw(13)
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      entries: [
        read(0),
        read(3),
        uniform(4),
        ...(needRanges ? [uniform(9)] : []),
        ...(opts.hasShadowedRect ? [texture(10, "uint")] : []),
        { binding: NATIVE_LTC_LUT_BINDING, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, visibility: COMPUTE, sampler: { type: "filtering" } },
        ...(opts.localContactShadows
          ? [{ binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } }]
          : [])
      ]
    });
    const layouts = [g0Layout, g1Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred local-rect-fast/${key}`,
      layouts,
      opaqueDeferredLocalRectOnlyFastWgsl({ ...opts, useSubgroups: this.useSubgroups }),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localRectFastPipelines.get(key) === entry) {
          this.localRectFastPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localRectFastPipelines.set(key, entry);
    return Promise.all([ready, specReady]).then(() => undefined);
  }

  private getReadyLocalRectFastOrKickAsync(opts: LocalRectOnlyFastOptions): {
    readonly diff: LocalPipelineEntry;
    readonly spec: LocalPipelineEntry;
  } | null {
    const key = this.localRectFastKey(opts);
    const diff = this.localRectFastPipelines.get(key);
    const spec = this.localRectSpecFastPipelines.get(key);
    if (diff !== undefined && diff.pipeline !== undefined && spec !== undefined && spec.pipeline !== undefined) {
      return { diff, spec };
    }
    void this.prepareLocalRectFast(opts, PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private localPunctualFastKey(opts: LocalPunctualFastOptions): string {
    return `${Number(opts.localShadows)}/${Number(opts.localContactShadows)}/${Number(opts.hasInd)}/${Number(opts.hasPrevRectHdr)}`;
  }

  private prepareLocalPunctualFast(
    opts: LocalPunctualFastOptions,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = this.localPunctualFastKey(opts);
    const existing = this.localPunctualFastPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "read-only-storage" } });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "storage" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const needRanges = opts.localShadows || opts.localContactShadows;
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        uniform(0),
        texture(1, "unfilterable-float"),
        texture(2, "depth"),
        { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        texture(4, "unfilterable-float"),
        texture(5, "uint"),
        read(6),
        ...(opts.hasPrevRectHdr ? [texture(8, "unfilterable-float")] : []),
        rw(9),
        read(10),
        read(11),
        rw(12)
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      entries: [
        read(0),
        read(3),
        uniform(4),
        ...(needRanges ? [uniform(9)] : []),
        ...(opts.localShadows ? [texture(10, "uint")] : []),
        ...(opts.localContactShadows
          ? [{ binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } }]
          : [])
      ]
    });
    const layouts = [g0Layout, g1Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred local-punc-fast/${key}`,
      layouts,
      opaqueDeferredLocalPunctualFastWgsl(opts),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localPunctualFastPipelines.get(key) === entry) {
          this.localPunctualFastPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localPunctualFastPipelines.set(key, entry);
    return ready;
  }

  private getReadyLocalPunctualFastOrKickAsync(opts: LocalPunctualFastOptions): LocalPipelineEntry | null {
    const key = this.localPunctualFastKey(opts);
    const existing = this.localPunctualFastPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareLocalPunctualFast(opts, PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private localPunctualIndFastKey(opts: LocalPunctualIndFastOptions): string {
    return `${Number(opts.localShadows)}/${Number(opts.localContactShadows)}/${Number(opts.hasPrevRectHdr)}`;
  }

  private prepareLocalPunctualIndFast(
    opts: LocalPunctualIndFastOptions,
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = this.localPunctualIndFastKey(opts);
    const existing = this.localPunctualIndFastPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "read-only-storage" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const needRanges = opts.localShadows || opts.localContactShadows;
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        uniform(0),
        texture(1, "unfilterable-float"),
        texture(2, "depth"),
        { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        texture(4, "unfilterable-float"),
        texture(5, "uint"),
        read(6),
        ...(opts.hasPrevRectHdr ? [texture(8, "unfilterable-float")] : []),
        read(9),
        read(10)
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      entries: [
        read(0),
        read(3),
        uniform(4),
        ...(needRanges ? [uniform(9)] : []),
        ...(opts.localShadows ? [texture(10, "uint")] : []),
        ...(opts.localContactShadows
          ? [{ binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } }]
          : [])
      ]
    });
    const layouts = [g0Layout, g1Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred local-punc-ind-fast/${key}`,
      layouts,
      opaqueDeferredLocalPunctualIndFastWgsl(opts),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.localPunctualIndFastPipelines.get(key) === entry) {
          this.localPunctualIndFastPipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.localPunctualIndFastPipelines.set(key, entry);
    return ready;
  }

  private getReadyLocalPunctualIndFastOrKickAsync(opts: LocalPunctualIndFastOptions): LocalPipelineEntry | null {
    const key = this.localPunctualIndFastKey(opts);
    const existing = this.localPunctualIndFastPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareLocalPunctualIndFast(opts, PipelineCompilationPriority.Material).catch(() => undefined);
    return null;
  }

  private localExtKey(
    opts: LocalLightExtOptions,
    spec: Readonly<{ hasCoat: boolean; hasTranslucency: boolean; hasSlab2: boolean; hasThinFilm: boolean }>
  ): string {
    return `${Number(opts.localShadows)}/${Number(opts.localContactShadows)}/${Number(opts.hasRectAreaLights)}/${Number(opts.hasAuthoredRect)}/${Number(opts.hasPrevRectHdr)}/${Number(opts.hasInd === true)}/${Number(spec.hasCoat)}/${Number(spec.hasTranslucency)}/${Number(spec.hasSlab2)}/${Number(spec.hasThinFilm)}`;
  }

  private prepareLocalExt(
    opts: LocalLightExtOptions,
    spec: Readonly<{ hasCoat: boolean; hasTranslucency: boolean; hasSlab2: boolean; hasThinFilm: boolean }> = {
      hasCoat: true,
      hasTranslucency: true,
      hasSlab2: true,
      hasThinFilm: true
    },
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    const key = this.localExtKey(opts, spec);
    const existing = this.localExtPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "read-only-storage" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const needRanges = opts.localShadows || opts.localContactShadows;
    const g0Layout = this.device.createBindGroupLayout({
      entries: [
        uniform(0),
        texture(1, "unfilterable-float"),
        texture(2, "depth"),
        { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        texture(4, "unfilterable-float"),
        texture(5, "uint"),
        read(6),
        ...(opts.hasPrevRectHdr ? [texture(8, "unfilterable-float")] : []),
        read(9),
        read(10)
      ]
    });
    const g1Layout = this.device.createBindGroupLayout({
      entries: [
        read(0),
        read(3),
        uniform(4),
        ...(needRanges ? [uniform(9)] : []),
        ...(opts.localShadows ? [texture(10, "uint")] : []),
        ...(opts.hasRectAreaLights ? [
          { binding: NATIVE_LTC_LUT_BINDING, visibility: COMPUTE, texture: { sampleType: "float" as const, viewDimension: "2d-array" as const } },
          { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, visibility: COMPUTE, sampler: { type: "filtering" as const } }
        ] : []),
        ...(opts.localContactShadows
          ? [{ binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } }]
          : [])
      ]
    });
    const layouts = [g0Layout, g1Layout];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = this.compileComputePipeline(
      `Opaque deferred local-ext/${key}`,
      layouts,
      opaqueDeferredLocalLightExtWgsl(opts),
      priority,
      {
        HAS_COAT: spec.hasCoat ? 1 : 0,
        HAS_TRANSLUCENCY: spec.hasTranslucency ? 1 : 0,
        HAS_SLAB2: spec.hasSlab2 ? 1 : 0,
        HAS_THIN_FILM: spec.hasThinFilm ? 1 : 0
      }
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

  private getReadyLocalExtOrKickAsync(
    opts: LocalLightExtOptions,
    spec: Readonly<{ hasCoat: boolean; hasTranslucency: boolean; hasSlab2: boolean; hasThinFilm: boolean }>
  ): LocalPipelineEntry | null {
    const key = this.localExtKey(opts, spec);
    const existing = this.localExtPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    void this.prepareLocalExt(opts, spec, PipelineCompilationPriority.Material).catch(() => undefined);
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

  private buildHalfResGiResources(lightingTerms = false, skipSmoothOct = false): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
  } {
    const fusedEnv = !lightingTerms;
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
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba32uint", access: "write-only" } },
      texture(6, "float"),
      texture(7, "float"),
      { binding: 8, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 9, visibility: COMPUTE, sampler: { type: "filtering" } },
      ...(fusedEnv && skipSmoothOct
        ? [
            uniform(10),
            { binding: 11, visibility: COMPUTE, buffer: { type: "storage" as const } },
            { binding: 12, visibility: COMPUTE, buffer: { type: "storage" as const } },
            { binding: 14, visibility: COMPUTE, buffer: { type: "storage" as const } }
          ]
        : !fusedEnv
          ? [
              texture(10, "uint"),
              texture(11, "uint"),
              { binding: 12, visibility: COMPUTE, buffer: { type: "storage" as const } }
            ]
          : []),
      texture(13, "uint"),
      ...(fusedEnv ? [{ binding: 15, visibility: COMPUTE, buffer: { type: "storage" as const } }] : [])
    ];
    const g1: GPUBindGroupLayoutEntry[] = [
      uniform(4),
      ...(!fusedEnv
        ? [
            texture(5, "float"),
            texture(6, "float"),
            { binding: 15, visibility: COMPUTE, sampler: { type: "filtering" as const } }
          ]
        : []),
      texture(17, "uint"),
      texture(18, "uint"),
      texture(19, "unfilterable-float")
    ];
    return {
      layouts: [
        this.device.createBindGroupLayout({ entries: g0 }),
        this.device.createBindGroupLayout({ entries: g1 })
      ],
      source: opaqueDeferredHalfResGiWgsl(
        nativeGiDiffuseWgsl(this.useF16, false),
        this.useF16,
        lightingTerms,
        false,
        skipSmoothOct,
        this.useSubgroups
      )
    };
  }

  private prepareHalfResGiFallback(priority = PipelineCompilationPriority.Normal): Promise<void> {
    if (this.halfResGiFallbackPipeline !== null) {
      return this.halfResGiFallbackPipeline.ready;
    }
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, buffer: { type: "uniform" } });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const g0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "depth"),
      texture(2, "uint"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba32uint", access: "write-only" } },
      texture(6, "float"),
      { binding: 8, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      texture(13, "uint"),
      { binding: 15, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
    ];
    const g1: GPUBindGroupLayoutEntry[] = [
      uniform(4),
      texture(17, "uint"),
      texture(18, "uint"),
      texture(19, "unfilterable-float")
    ];
    const layouts = [
      this.device.createBindGroupLayout({ entries: g0 }),
      this.device.createBindGroupLayout({ entries: g1 })
    ];
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const precision = this.useF16 ? "f16" : "f32";
    const ready = this.compileComputePipeline(
      `Opaque deferred/GI half-res fallback/${precision}`,
      layouts,
      opaqueDeferredHalfResGiFallbackWgsl(nativeGiDiffuseWgsl(this.useF16, false), this.useF16),
      priority
    )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.halfResGiFallbackPipeline === entry) {
          this.halfResGiFallbackPipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.halfResGiFallbackPipeline = entry;
    return ready;
  }

  private prepareHalfResGi(
    priority = PipelineCompilationPriority.Normal,
    lightingTerms = false,
    skipSmoothOct = false
  ): Promise<void> {
    const useSkip = !lightingTerms && skipSmoothOct;
    const fbReady = !lightingTerms ? this.prepareHalfResGiFallback(priority) : Promise.resolve();
    const existing = lightingTerms
      ? this.halfResGiTermsPipeline
      : useSkip
        ? this.halfResGiReflPipeline
        : this.halfResGiPipeline;
    if (existing !== null) {
      return !lightingTerms ? Promise.all([existing.ready, fbReady]).then(() => undefined) : existing.ready;
    }
    const { layouts, source } = this.buildHalfResGiResources(lightingTerms, useSkip);
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve() };
    const precision = this.useF16 ? "f16" : "f32";
    const baseLabel = lightingTerms
      ? `Opaque deferred/GI half-res resolve/${precision}/terms`
      : useSkip
        ? `Opaque deferred/GI half-res resolve/${precision}/refl`
        : `Opaque deferred/GI half-res resolve/${precision}`;
    const ready = this.compileComputePipeline(baseLabel, layouts, source, priority)
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (lightingTerms) {
          if (this.halfResGiTermsPipeline === entry) this.halfResGiTermsPipeline = null;
        } else if (useSkip) {
          if (this.halfResGiReflPipeline === entry) this.halfResGiReflPipeline = null;
        } else if (this.halfResGiPipeline === entry) {
          this.halfResGiPipeline = null;
        }
        throw error;
      });
    Object.assign(entry, { ready });
    if (lightingTerms) {
      this.halfResGiTermsPipeline = entry;
    } else if (useSkip) {
      this.halfResGiReflPipeline = entry;
    } else {
      this.halfResGiPipeline = entry;
    }
    return !lightingTerms ? Promise.all([ready, fbReady]).then(() => undefined) : ready;
  }

  private getReadyHalfResGiOrKickAsync(lightingTerms = false, skipSmoothOct = false): LocalPipelineEntry | null {
    const useSkip = !lightingTerms && skipSmoothOct;
    const existing = lightingTerms
      ? this.halfResGiTermsPipeline
      : useSkip
        ? this.halfResGiReflPipeline
        : this.halfResGiPipeline;
    const fbOk = lightingTerms || (this.halfResGiFallbackPipeline !== null && this.halfResGiFallbackPipeline.pipeline !== undefined);
    if (existing !== null && existing.pipeline !== undefined && fbOk) {
      return existing;
    }
    void this.prepareHalfResGi(PipelineCompilationPriority.Material, lightingTerms, useSkip).catch(() => undefined);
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
    readonly packedView: GPUTextureView;
    readonly fbJobsBuffer: GPUBuffer;
    readonly halfWidth: number;
    readonly halfHeight: number;
  } {
    const halfWidth = Math.max(1, (width + 1) >> 1);
    const halfHeight = Math.max(1, (height + 1) >> 1);
    if (
      this.halfGiPackedTexture !== null &&
      this.halfGiPackedView !== null &&
      this.halfGiFbJobsBuffer !== null &&
      this.halfGiSize[0] === halfWidth &&
      this.halfGiSize[1] === halfHeight
    ) {
      return {
        packedView: this.halfGiPackedView,
        fbJobsBuffer: this.halfGiFbJobsBuffer,
        halfWidth,
        halfHeight
      };
    }
    this.destroyHalfGiTargets();
    const usage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    this.halfGiPackedTexture = this.trackTexture(
      this.device.createTexture({
        label: "Opaque deferred/half-res GI packed (rgb9e5 diff/spec + oct/sky/react + depth/conf)",
        size: [halfWidth, halfHeight],
        format: "rgba32uint",
        usage
      }),
      halfWidth,
      halfHeight,
      "rgba32uint",
      "Opaque deferred/half-res GI packed",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiPackedView = createNativeTextureView(this.halfGiPackedTexture);
    const fbBytes = Math.max(64, (4 + halfWidth * halfHeight) * 4);
    this.halfGiFbJobsBuffer = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/half-res GI fallback compacted jobs",
        size: fbBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      }),
      fbBytes,
      "Opaque deferred/half-res GI fallback compacted jobs",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiSize = [halfWidth, halfHeight];
    this.bindGroups.clear();
    return {
      packedView: this.halfGiPackedView,
      fbJobsBuffer: this.halfGiFbJobsBuffer,
      halfWidth,
      halfHeight
    };
  }

  private ensureHalfGiReflTileResources(halfWidth: number, halfHeight: number): {
    readonly tileArgs: GPUBuffer;
    readonly tileList: GPUBuffer;
    readonly tileState: GPUBuffer;
    readonly tileUniform: GPUBuffer;
    readonly halfTilesX: number;
    readonly halfTilesY: number;
  } {
    const halfTilesX = Math.max(1, Math.ceil(halfWidth / 8));
    const halfTilesY = Math.max(1, Math.ceil(halfHeight / 8));
    if (
      this.halfGiReflTileArgs !== null &&
      this.halfGiReflTileList !== null &&
      this.halfGiReflTileState !== null &&
      this.halfGiReflTileUniform !== null &&
      this.halfGiReflTileSize[0] === halfTilesX &&
      this.halfGiReflTileSize[1] === halfTilesY
    ) {
      return {
        tileArgs: this.halfGiReflTileArgs,
        tileList: this.halfGiReflTileList,
        tileState: this.halfGiReflTileState,
        tileUniform: this.halfGiReflTileUniform,
        halfTilesX,
        halfTilesY
      };
    }
    this.destroyHalfGiReflTileResources();
    const tileBytes = Math.max(16, halfTilesX * halfTilesY * 4);
    this.halfGiReflTileArgs = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/half-res GI sparse refl tile args",
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      }),
      16,
      "Opaque deferred/half-res GI sparse refl tile args",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiReflTileList = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/half-res GI sparse refl tile list",
        size: tileBytes,
        usage: GPUBufferUsage.STORAGE
      }),
      tileBytes,
      "Opaque deferred/half-res GI sparse refl tile list",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiReflTileState = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/half-res GI sparse refl tile state",
        size: tileBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      }),
      tileBytes,
      "Opaque deferred/half-res GI sparse refl tile state",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiReflTileUniform = this.trackBuffer(
      this.device.createBuffer({
        label: "Opaque deferred/half-res GI sparse refl ctrl",
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      }),
      16,
      "Opaque deferred/half-res GI sparse refl ctrl",
      "GI/half-res resolve",
      "work-cache"
    );
    this.halfGiReflTileSize = [halfTilesX, halfTilesY];
    this.halfGiReflSeq = 10;
    this.bindGroups.clear();
    return {
      tileArgs: this.halfGiReflTileArgs,
      tileList: this.halfGiReflTileList,
      tileState: this.halfGiReflTileState,
      tileUniform: this.halfGiReflTileUniform,
      halfTilesX,
      halfTilesY
    };
  }

  private destroyHalfGiReflTileResources(immediate = false): void {
    if (
      this.halfGiReflTileArgs !== null ||
      this.halfGiReflTileList !== null ||
      this.halfGiReflTileState !== null ||
      this.halfGiReflTileUniform !== null
    ) {
      this.releaseTracked(this.halfGiReflTileArgs, immediate);
      this.releaseTracked(this.halfGiReflTileList, immediate);
      this.releaseTracked(this.halfGiReflTileState, immediate);
      this.releaseTracked(this.halfGiReflTileUniform, immediate);
      this.halfGiReflTileArgs = null;
      this.halfGiReflTileList = null;
      this.halfGiReflTileState = null;
      this.halfGiReflTileUniform = null;
      this.halfGiReflTileSize = [0, 0];
      this.halfGiReflSeq = 10;
      this.prepassHalfGiFrame = null;
      this.bindGroups.clear();
    }
  }

  clearPrepassHalfResGi(): void {
    this.prepassHalfGiFrame = null;
  }

  /**
   * Zero-overhead HalfResGI prepass invoked directly inside `reflectionPass`:
   * produces `half_gi_packed` AND compacts active + 2-frame-flush 8x8 reflective half-res tiles
   * (`reflTileArgs`, `reflTileList`, `reflTileState`) with zero extra FrameGraph nodes or GPU clears.
   */
  encodeHalfResGiPrepass(
    encoder: GPUCommandEncoder,
    input: Readonly<{
      readonly width: number;
      readonly height: number;
      readonly settings: GPUBuffer;
      readonly deferredGbuf: {
        readonly rt1View: GPUTextureView;
        readonly rt2View: GPUTextureView;
        readonly reflectionLobesView: GPUTextureView;
      };
      readonly depth: GPUTexture;
      readonly lightingEntries: readonly GPUBindGroupEntry[];
      readonly giOctFiltered?: GPUTexture;
      readonly giProbeGeometry?: GPUBuffer;
      readonly maxAlpha: number;
      readonly allowCoat: boolean;
    }>
  ): HalfResGiSparseReflDispatch | null {
    this.prepassHalfGiFrame = null;
    const compiledHalfGi = this.getReadyHalfResGiOrKickAsync(false, true);
    if (compiledHalfGi === null || compiledHalfGi.pipeline === undefined) {
      return null;
    }
    const baseHalfGi = this.ensureHalfGiTargets(input.width, input.height);
    const tileRes = this.ensureHalfGiReflTileResources(baseHalfGi.halfWidth, baseHalfGi.halfHeight);
    if (this.halfGiReflSeq >= 0x7ffffff0) {
      encoder.clearBuffer(tileRes.tileState);
      this.halfGiReflSeq = 10;
    }
    const seq = this.halfGiReflSeq++;
    this.device.queue.writeBuffer(tileRes.tileArgs, 0, REFL_TILE_ARGS_RESET);
    this.device.queue.writeBuffer(baseHalfGi.fbJobsBuffer, 0, HALF_GI_FB_INDIRECT_RESET);
    this.halfGiReflCtrlU32[0] = seq >>> 0;
    this.halfGiReflCtrlF32[1] = input.maxAlpha;
    this.halfGiReflCtrlU32[2] = input.allowCoat ? 1 : 0;
    this.halfGiReflCtrlU32[3] = tileRes.halfTilesX >>> 0;
    this.device.queue.writeBuffer(tileRes.tileUniform, 0, this.halfGiReflCtrlData);

    const depthView = createNativeTextureView(input.depth);
    const halfGiG0 = this.bindGroups.create(this.device, {
      layout: compiledHalfGi.layouts[0]!,
      entries: [
        { binding: 0, resource: { buffer: input.settings } },
        { binding: 1, resource: depthView },
        { binding: 2, resource: input.deferredGbuf.rt2View },
        { binding: 3, resource: baseHalfGi.packedView },
        { binding: 6, resource: input.deferredGbuf.rt1View },
        {
          binding: 7,
          resource:
            input.giOctFiltered !== undefined
              ? createNativeTextureView(input.giOctFiltered)
              : this.ensureDummyGiOctView()
        },
        {
          binding: 8,
          resource: { buffer: input.giProbeGeometry ?? this.ensureDummyGiProbeGeomBuffer() }
        },
        { binding: 9, resource: this.ensureHalfGiLinearSampler() },
        { binding: 10, resource: { buffer: tileRes.tileUniform } },
        { binding: 11, resource: { buffer: tileRes.tileState } },
        { binding: 12, resource: { buffer: tileRes.tileList } },
        { binding: 13, resource: input.deferredGbuf.reflectionLobesView },
        { binding: 14, resource: { buffer: tileRes.tileArgs } },
        { binding: 15, resource: { buffer: baseHalfGi.fbJobsBuffer } }
      ]
    });
    const halfGiG1Wanted = new Set<number>([4, 17, 18, 19]);
    const halfGiG1 = this.bindGroups.create(this.device, {
      layout: compiledHalfGi.layouts[1]!,
      entries: input.lightingEntries.filter((entry) => halfGiG1Wanted.has(entry.binding))
    });
    const halfGiPass = beginNativeComputePass(encoder, 372, {
      label: "Opaque deferred/GI half-res resolve"
    });
    halfGiPass.setPipeline(compiledHalfGi.pipeline);
    halfGiPass.setBindGroup(0, halfGiG0);
    halfGiPass.setBindGroup(1, halfGiG1);
    halfGiPass.dispatchWorkgroups(tileRes.halfTilesX, tileRes.halfTilesY);
    halfGiPass.end();

    const fbPipe = this.halfResGiFallbackPipeline!;
    const halfGiFbG0 = this.bindGroups.create(this.device, {
      layout: fbPipe.layouts[0]!,
      entries: [
        { binding: 0, resource: { buffer: input.settings } },
        { binding: 1, resource: depthView },
        { binding: 2, resource: input.deferredGbuf.rt2View },
        { binding: 3, resource: baseHalfGi.packedView },
        { binding: 6, resource: input.deferredGbuf.rt1View },
        {
          binding: 8,
          resource: { buffer: input.giProbeGeometry ?? this.ensureDummyGiProbeGeomBuffer() }
        },
        { binding: 13, resource: input.deferredGbuf.reflectionLobesView },
        { binding: 15, resource: { buffer: baseHalfGi.fbJobsBuffer } }
      ]
    });
    const halfGiFbG1 = this.bindGroups.create(this.device, {
      layout: fbPipe.layouts[1]!,
      entries: input.lightingEntries.filter((entry) => halfGiG1Wanted.has(entry.binding))
    });
    const halfGiFbPass = beginNativeComputePass(encoder, 372, {
      label: "Opaque deferred/GI half-res fallback"
    });
    halfGiFbPass.setPipeline(fbPipe.pipeline!);
    halfGiFbPass.setBindGroup(0, halfGiFbG0);
    halfGiFbPass.setBindGroup(1, halfGiFbG1);
    halfGiFbPass.dispatchWorkgroupsIndirect(baseHalfGi.fbJobsBuffer, 0);
    halfGiFbPass.end();

    this.prepassHalfGiFrame = {
      packedView: baseHalfGi.packedView,
      halfWidth: baseHalfGi.halfWidth,
      halfHeight: baseHalfGi.halfHeight
    };
    return {
      tileArgs: tileRes.tileArgs,
      tileList: tileRes.tileList,
      tileState: tileRes.tileState,
      frameSeq: seq,
      halfTilesX: tileRes.halfTilesX,
      halfTilesY: tileRes.halfTilesY
    };
  }

  private destroyHalfGiTargets(immediate = false): void {
    if (this.halfGiPackedTexture !== null || this.halfGiFbJobsBuffer !== null) {
      this.releaseTracked(this.halfGiPackedTexture, immediate);
      this.releaseTracked(this.halfGiFbJobsBuffer, immediate);
      this.halfGiPackedTexture = null;
      this.halfGiPackedView = null;
      this.halfGiFbJobsBuffer = null;
      this.halfGiSize = [0, 0];
      this.bindGroups.clear();
    }
    this.destroyHalfGiEnvTargets(immediate);
    this.destroyHalfGiReflTileResources(immediate);
  }

  private ensureEnvExtJobsBuffer(width: number, height: number): GPUBuffer {
    const pixelCount = Math.max(1, width * height);
    const bytes = Math.max(64, (4 + pixelCount) * 4);
    if (
      this.envExtJobsBuffer === null ||
      this.envExtJobsBuffer.size < bytes ||
      this.envExtJobsSize[0] !== width ||
      this.envExtJobsSize[1] !== height
    ) {
      this.releaseTracked(this.envExtJobsBuffer);
      this.envExtJobsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "Opaque deferred/env-gi extended-closure compacted pixel jobs",
          size: bytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        }),
        bytes,
        "Opaque deferred/env-gi extended-closure compacted pixel jobs",
        "OpaqueDeferredLighting",
        "work-cache"
      );
      this.envExtJobsSize = [width, height];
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
              priority,
              profile.globalIllumination ? { GI_STEADY_FADE_ONE: 0 } : undefined
            ),
            ...(profile.globalIllumination
              ? [
                  this.compileComputePipeline(
                    `Opaque deferred env-gi-fast-steady/${key}`,
                    fastLayouts,
                    fastSource,
                    priority,
                    { GI_STEADY_FADE_ONE: 1 }
                  )
                ]
              : []),
            this.compileComputePipeline(
              `Opaque deferred env-gi-ext/${key}`,
              extLayouts,
              extSource,
              priority,
              profile.globalIllumination ? { ...constants, GI_STEADY_FADE_ONE: 0 } : constants
            ),
            ...(profile.globalIllumination
              ? [
                  this.compileComputePipeline(
                    `Opaque deferred env-gi-ext-steady/${key}`,
                    extLayouts,
                    extSource,
                    priority,
                    { ...constants, GI_STEADY_FADE_ONE: 1 }
                  )
                ]
              : [])
          ]
        : [])
    ];
    const ready = Promise.all(jobs)
      .then((built) => {
        entry.pipeline = built[0];
        entry.wavePipeline = built[1];
        if (useSplit) {
          entry.fastPipeline = built[2];
          if (profile.globalIllumination) {
            entry.fastSteadyPipeline = built[3];
            entry.extPipeline = built[4];
            entry.extSteadyPipeline = built[5];
          } else {
            entry.extPipeline = built[3];
          }
        }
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
      ...(profile.localShadows ? [texture(10, "uint")] : []),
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
            texture(19, "uint")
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
    const inlineAerial =
      profile.physicalSun &&
      profile.inlineAerial === true &&
      !hasAo &&
      !clouds &&
      profile.debugView !== true &&
      !envTerms;
    const inlineAnalyticFog =
      profile.physicalSun &&
      profile.inlineAnalyticFog === true &&
      !hasAo &&
      !clouds &&
      profile.debugView !== true &&
      !envTerms;
    const envG1: GPUBindGroupLayoutEntry[] = [
      uniform(4),
      texture(5, "float"),
      texture(6, "float"),
      texture(7, "float"),
      ...(profile.physicalSun
        ? [
            uniform(12),
            ...(clouds ? cloudLayoutEntries(21, COMPUTE, true) : []),
            ...(sunShadows ? [texture(DEFERRED_SUN_SHADOW_MASK_BINDING, "unfilterable-float")] : []),
            ...(inlineAerial
              ? [
                  texture(OPAQUE_DEFERRED_AERIAL_TRANSMITTANCE_BINDING, "float"),
                  {
                    binding: OPAQUE_DEFERRED_AERIAL_PERSPECTIVE_BINDING,
                    visibility: COMPUTE,
                    texture: { sampleType: "float" as const, viewDimension: "3d" as const }
                  }
                ]
              : []),
            ...(inlineAnalyticFog
              ? [
                  texture(OPAQUE_DEFERRED_FOG_INSCATTER_BINDING, "float"),
                  texture(OPAQUE_DEFERRED_FOG_HORIZON_BINDING, "float"),
                  uniform(OPAQUE_DEFERRED_FOG_PARAMS_BINDING),
                  uniform(OPAQUE_DEFERRED_FOG_FRAME_BINDING)
                ]
              : [])
          ]
        : []),
      { binding: 15, visibility: COMPUTE, sampler: { type: "filtering" } },
      ...(profile.globalIllumination
        ? [
            texture(17, "uint"),
            rw(OPAQUE_DEFERRED_GI_GAP_STATS_BINDING),
            ...(envTerms
              ? [{ binding: OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING, visibility: COMPUTE, buffer: { type: "read-only-storage" as const } }]
              : [])
          ]
        : [])
    ];
    const allowCoat = profile.hasCoat !== false;
    const allowTranslucency = profile.hasTranslucency !== false;
    const allowSlab2 = profile.hasSlab2 !== false;
    const allowThinFilm = profile.hasThinFilm !== false;
    const hasCoatSssr = allowCoat && profile.reflections === "base-coat";
    const useSplit = profile.lightingTerms !== true && profile.debugView !== true;
    const g1Layout = this.device.createBindGroupLayout({ entries: envG1 });
    const fastG0Entries = envG0.filter(
      (entry) =>
        entry.binding !== 19 &&
        entry.binding !== OPAQUE_DEFERRED_REFL_SECONDARY_BINDING
    );
    const fastG1Layout = g1Layout;
    return {
      layouts: [
        this.device.createBindGroupLayout({ entries: envG0 }),
        g1Layout
      ],
      ...(useSplit
        ? {
            fastLayouts: [
              this.device.createBindGroupLayout({
                entries: [
                  ...fastG0Entries,
                  rw(OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING),
                  read(OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING)
                ]
              }),
              fastG1Layout
            ],
            extLayouts: [
              this.device.createBindGroupLayout({
                entries: [
                  ...envG0,
                  read(OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING),
                  read(OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING)
                ]
              }),
              g1Layout
            ],
            fastSource: opaqueDeferredEnvGiWgsl(profile, "", this.useF16, "fast", this.useSubgroups),
            extSource: opaqueDeferredEnvGiWgsl(profile, "", this.useF16, "ext")
          }
        : {}),
      source: opaqueDeferredEnvGiWgsl(profile, "", this.useF16),
      constants: {
        HAS_COAT: allowCoat ? 1 : 0,
        HAS_TRANSLUCENCY: allowTranslucency ? 1 : 0,
        HAS_SLAB2: allowSlab2 ? 1 : 0,
        HAS_THIN_FILM: allowThinFilm ? 1 : 0,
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
      for (const hs of [true, false] as const) {
        for (const htf of [true, false] as const) {
          for (const [hc, ht] of [
            [true, true],
            [true, false],
            [false, true],
            [false, false]
          ] as const) {
            const candKey = envProfileKey({ ...profile, reflections: r, hasCoat: hc, hasTranslucency: ht, hasSlab2: hs, hasThinFilm: htf });
            const cand = this.envPipelines.get(candKey);
            if (cand !== undefined && cand.pipeline !== undefined) {
              return cand;
            }
          }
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
      readonly currentLocalVisibility?: CurrentLocalVisibility;
      /** Native GBuffer frame, independent of lighting/AO jitter sequence. */
      readonly localVisibilityFrameIndex?: number;
      readonly hasShadowedLocalSources?:boolean;
      readonly hasActiveLocalContactShadows?: boolean;
      readonly hasShadowedRectAreaLights?: boolean;
      readonly hasShadowedSpotCoverageRisk?: boolean;
      readonly hasUnshadowedRectAreaLights?: boolean;
      readonly hasPunctualLocalLights?: boolean;
      readonly hasIndependentSourceClosures?: boolean;
      readonly hasDeferredFractionalF90?: boolean;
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
      readonly hasSlab2?: boolean;
      readonly hasThinFilm?: boolean;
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
      readonly inlineAerial?: Readonly<{
        readonly transmittance: GPUTextureView;
        readonly aerialPerspective: GPUTextureView;
      }>;
      readonly inlineFog?: Readonly<{
        readonly fogParams: GPUBuffer;
        readonly fogFrame: GPUBuffer;
        readonly inscatterView: GPUTextureView;
        readonly horizonView: GPUTextureView;
      }>;
    }
  ): OpaqueDeferredWaveSpillContext | null {
    // A failed/partial encode must not advertise the preceding capture.
    this.lightingTermsInfo = null;
    this.appliedInlineAerial = false;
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

    // Pass 2A: Deterministic ClusteredLocalDirect + Cached Local Shadow Atlas (MegaLightsV2 & LocalVsmMask retired).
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
      const hasShadowedRect = frame.hasShadowedRectAreaLights === true && localShadows;
      const hasUnshadowedRect = frame.hasUnshadowedRectAreaLights === true;
      const hasRectLights = hasShadowedRect || hasUnshadowedRect;
      const hasPunctualOrDir =
        frame.hasPunctualLocalLights !== false || frame.hasDirectionalLights === true || !hasRectLights;
      const hasIndLocal = frame.hasIndependentSourceClosures === true;
      const hasAuthoredRect = hasRectLights && frame.hasAuthoredSourceRadiometry === true;
      const admittedCount = frame.admittedLocalLightCount ?? 25;
      const runSplitBoth = hasRectLights && hasPunctualOrDir;
      const localProfile: OpaqueDeferredLightingDescriptorProfile =
        localShadows === frame.profile.localShadows &&
        localContactShadows === frame.profile.localContactShadows &&
        localTerms === (frame.profile.lightingTerms === true) &&
        hasRectLights === (frame.profile.hasRectAreaLights !== false) &&
        hasIndLocal === (frame.profile.hasIndependentSourceClosures === true)
          ? frame.profile
          : {
              ...frame.profile,
              localShadows,
              localContactShadows,
              hasRectAreaLights: hasRectLights,
              hasIndependentSourceClosures: hasIndLocal,
              lightingTerms: localTerms
            };

      const needsLocalWave = frame.consumeLocalClosureWaves !== undefined;
      const skipEmptyLocalTiles = !needsLocalWave && !debugView && !localTerms;
      const useFastDirect = !localTerms && admittedCount <= 24 && frame.depthPyramid !== undefined;
      // Per-tile CLOSURE_TILE_FLAG_F90 (256) strictly isolates fractional-F90 tiles from pure-independent tiles.
      const directIndRoute = hasIndLocal && hasPunctualOrDir;
      const compiledTileCull = useFastDirect
        ? this.getReadyLocalTileCullOrKickAsync({
            hasRectLights,
            hasPunctualOrDir,
            hasInd: hasIndLocal,
            directIndRoute,
            hasLocalShadows: localProfile.localShadows,
            skipEmptyTiles: skipEmptyLocalTiles
          })
        : null;
      const compiledFinalize = useFastDirect ? this.getReadyLocalIndirectFinalizeOrKickAsync() : null;
      const compiledRectFast =
        useFastDirect && hasRectLights
          ? this.getReadyLocalRectFastOrKickAsync({
              hasShadowedRect,
              localContactShadows: hasShadowedRect && localProfile.localContactShadows,
              hasInd: hasIndLocal,
              hasAuthoredRect,
              hasScratchHdr: runSplitBoth
            })
          : null;
      const compiledPuncFast =
        useFastDirect && hasPunctualOrDir
          ? this.getReadyLocalPunctualFastOrKickAsync({
              localShadows: localProfile.localShadows,
              localContactShadows: localProfile.localContactShadows,
              hasInd: hasIndLocal,
              hasPrevRectHdr: runSplitBoth
            })
          : null;
      const compiledPuncIndFast =
        useFastDirect && hasPunctualOrDir && hasIndLocal
          ? this.getReadyLocalPunctualIndFastOrKickAsync({
              localShadows: localProfile.localShadows,
              localContactShadows: localProfile.localContactShadows,
              hasPrevRectHdr: runSplitBoth
            })
          : null;
      const compiledLocalExt = useFastDirect
        ? this.getReadyLocalExtOrKickAsync(
            {
              localShadows: localProfile.localShadows,
              localContactShadows: localProfile.localContactShadows,
              hasRectAreaLights: hasRectLights,
              hasAuthoredRect,
              hasPrevRectHdr: runSplitBoth,
              hasInd: hasIndLocal
            },
            {
              hasCoat: frame.hasCoat !== false && frame.profile.hasCoat !== false,
              hasTranslucency: frame.hasTranslucency !== false && frame.profile.hasTranslucency !== false,
              hasSlab2: frame.hasSlab2 !== false && frame.profile.hasSlab2 !== false,
              hasThinFilm: frame.hasThinFilm !== false && frame.profile.hasThinFilm !== false
            }
          )
        : null;
      const fastReady =
        useFastDirect &&
        compiledTileCull !== null &&
        compiledFinalize !== null &&
        (!hasRectLights || compiledRectFast !== null) &&
        (!hasPunctualOrDir || compiledPuncFast !== null) &&
        (!hasPunctualOrDir || !hasIndLocal || compiledPuncIndFast !== null) &&
        compiledLocalExt !== null;
      const genericDirect =
        needsLocalWave || !fastReady ? this.getReadyLocalOrKickAsync(localProfile) : null;
      const canRunFast = fastReady && (!needsLocalWave || genericDirect?.wavePipeline !== undefined);
      const compiledLocal = canRunFast ? null : genericDirect;
      if (!useFastDirect) {
        this.destroyLocalExtResources();
      }

      const visibility = this.consumeLocalVisibility(encoder, {
        frameIndex: frame.localVisibilityFrameIndex ?? frame.frameIndex,
        width: frame.width,
        height: frame.height,
        settings: frame.settings,
        depth: frame.depth,
        rt2View: frame.deferredGbuf.rt2View,
        lightingEntries: frame.lightingEntries,
        requested: localProfile.localShadows
      }, frame.currentLocalVisibility);
      const localShadowMaskView = visibility.view;
      const localShadowTileLitBuf = visibility.tileLitBuffer;

      if ((!canRunFast && compiledLocal === null) || (localProfile.localShadows && localShadowMaskView === null)) {
        ranLocalPass = false;
      } else {
        const extRes = canRunFast ? this.ensureLocalExtResources(frame.width, frame.height, hasIndLocal) : null;
        if (extRes !== null) {
          encoder.clearBuffer(extRes.indirectBuffer, 0, 160);
          this.device.queue.writeBuffer(extRes.extIndirectBuffer, 0, LOCAL_EXT_AND_IND_INDIRECT_RESET);
          if (hasRectLights) {
            this.device.queue.writeBuffer(extRes.rectSpecJobsBuffer, 0, LOCAL_RECT_SPEC_INDIRECT_RESET);
          }
        }
        const localShadeG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9]);
        if (localProfile.localContactShadows) {
          localShadeG1Wanted.add(NATIVE_LOCAL_CONTACT_SHADOW_BINDING);
        }
        const buildG1Entries = (
          includeRectLut: boolean,
          includeShadowMask: boolean,
          wantedSet: ReadonlySet<number> = localShadeG1Wanted
        ): GPUBindGroupEntry[] => [
          ...frame.lightingEntries.filter((entry) => wantedSet.has(entry.binding)),
          ...(includeShadowMask && localShadowMaskView !== null ? [{ binding: 10, resource: localShadowMaskView }] : []),
          ...(includeRectLut ? this.ensureLtcLutEntries() : [])
        ];

        if (canRunFast && extRes !== null && compiledTileCull !== null) {
          const localDirectOutView = createNativeTextureView(frame.deferredLocalDirect);
          const scratchHdrView = runSplitBoth ? createNativeTextureView(frame.hdr) : null;
          const cullWanted = new Set<number>([0, 1, 3, 4]);
          const fastShadeNoRangesWanted = new Set<number>([0, 3, 4]);
          const fastShadeWithRangesWanted = new Set<number>([0, 3, 4, 9]);
          if (localProfile.localContactShadows) {
            fastShadeWithRangesWanted.add(NATIVE_LOCAL_CONTACT_SHADOW_BINDING);
          }

          // Pass 2A-0: HZB-mip2 tile culler (1 thread per 8x8 tile -> ~510 WGs at 1080p!).
          const depthPyrView = createNativeTextureView(frame.depthPyramid!);
          const cullG0 = this.bindGroups.create(this.device, {
            layout: compiledTileCull.layouts[0]!,
            entries: [
              { binding: 0, resource: { buffer: frame.settings } },
              { binding: 2, resource: depthPyrView },
              ...(directIndRoute ? [{ binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } }] : []),
              { binding: 9, resource: { buffer: extRes.tilesBuffer } },
              { binding: 10, resource: { buffer: extRes.indirectBuffer } },
              { binding: 11, resource: { buffer: closureCtrlBuffer } },
              { binding: 12, resource: { buffer: extRes.tileActiveBuffer } },
              ...(localProfile.localShadows && localShadowTileLitBuf !== null
                ? [{ binding: 13, resource: { buffer: localShadowTileLitBuf } }]
                : [])
            ]
          });
          const cullG1 = this.bindGroups.create(this.device, {
            layout: compiledTileCull.layouts[1]!,
            entries: buildG1Entries(false, false, cullWanted)
          });
          const cullPass = beginNativeComputePass(encoder, 407, {
            label: "Opaque deferred/LocalLightTileCull"
          });
          cullPass.setPipeline(compiledTileCull.pipeline!);
          cullPass.setBindGroup(0, cullG0);
          cullPass.setBindGroup(1, cullG1);
          cullPass.dispatchWorkgroups(Math.ceil(groupsX / 8), Math.ceil(groupsY / 8));
          const finG0 = this.bindGroups.create(this.device, {
            layout: compiledFinalize!.layouts[0]!,
            entries: [
              { binding: 0, resource: { buffer: extRes.indirectBuffer } },
              { binding: 1, resource: { buffer: extRes.extIndirectBuffer } }
            ]
          });
          cullPass.setPipeline(compiledFinalize!.pipeline!);
          cullPass.setBindGroup(0, finG0);
          cullPass.dispatchWorkgroups(1, 1, 1);
          cullPass.end();

          // Pass 2A-1a/1b: 2-stage ultra-lean Diffuse-Only RectAreaLight -> Compacted 100%-dense Glossy Spec RectAreaLight.
          if (hasRectLights && compiledRectFast !== null) {
            const rectNeedRanges = hasShadowedRect || localProfile.localContactShadows;
            const rectG0 = this.bindGroups.create(this.device, {
              layout: compiledRectFast.diff.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: frame.deferredGbuf.rt0View },
                { binding: 2, resource: depthView },
                { binding: 3, resource: localDirectOutView },
                { binding: 4, resource: frame.deferredGbuf.rt1View },
                { binding: 5, resource: frame.deferredGbuf.rt2View },
                { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
                ...(scratchHdrView !== null ? [{ binding: 8, resource: scratchHdrView }] : []),
                { binding: 9, resource: { buffer: extRes.tilesBuffer } },
                { binding: 10, resource: { buffer: extRes.indirectBuffer } },
                { binding: 11, resource: { buffer: closureCtrlBuffer } },
                { binding: 12, resource: { buffer: extRes.extIndirectBuffer } },
                { binding: 13, resource: { buffer: extRes.rectSpecJobsBuffer } }
              ]
            });
            const rectG1Entries = buildG1Entries(
              true,
              hasShadowedRect,
              rectNeedRanges ? fastShadeWithRangesWanted : fastShadeNoRangesWanted
            );
            const rectG1 = this.bindGroups.create(this.device, {
              layout: compiledRectFast.diff.layouts[1]!,
              entries: rectG1Entries
            });
            const rectPass = beginNativeComputePass(encoder, 344, {
              label: "Opaque deferred/LocalRectOnlyFast"
            });
            rectPass.setPipeline(compiledRectFast.diff.pipeline!);
            rectPass.setBindGroup(0, rectG0);
            rectPass.setBindGroup(1, rectG1);
            rectPass.dispatchWorkgroupsIndirect(extRes.indirectBuffer, 0);
            rectPass.end();

            const rectSpecG0 = this.bindGroups.create(this.device, {
              layout: compiledRectFast.spec.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: frame.deferredGbuf.rt0View },
                { binding: 2, resource: depthView },
                { binding: 3, resource: localDirectOutView },
                { binding: 4, resource: frame.deferredGbuf.rt1View },
                { binding: 5, resource: frame.deferredGbuf.rt2View },
                ...(hasIndLocal ? [{ binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } }] : []),
                ...(scratchHdrView !== null ? [{ binding: 8, resource: scratchHdrView }] : []),
                { binding: 13, resource: { buffer: extRes.rectSpecJobsBuffer } }
              ]
            });
            const rectSpecG1 = this.bindGroups.create(this.device, {
              layout: compiledRectFast.spec.layouts[1]!,
              entries: rectG1Entries
            });
            const rectSpecPass = beginNativeComputePass(encoder, 344, {
              label: "Opaque deferred/LocalRectSpecFast"
            });
            rectSpecPass.setPipeline(compiledRectFast.spec.pipeline!);
            rectSpecPass.setBindGroup(0, rectSpecG0);
            rectSpecPass.setBindGroup(1, rectSpecG1);
            rectSpecPass.dispatchWorkgroupsIndirect(extRes.rectSpecJobsBuffer, 0);
            rectSpecPass.end();
          }

          // Pass 2A-2: Indirect LDS-cached Punctual fast kernel (active punctual tiles only; 0 work on empty tiles).
          if (hasPunctualOrDir && compiledPuncFast !== null) {
            const puncNeedRanges = localProfile.localShadows || localProfile.localContactShadows;
            const puncG0 = this.bindGroups.create(this.device, {
              layout: compiledPuncFast.layouts[0]!,
              entries: [
                { binding: 0, resource: { buffer: frame.settings } },
                { binding: 1, resource: frame.deferredGbuf.rt0View },
                { binding: 2, resource: depthView },
                { binding: 3, resource: localDirectOutView },
                { binding: 4, resource: frame.deferredGbuf.rt1View },
                { binding: 5, resource: frame.deferredGbuf.rt2View },
                { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
                ...(scratchHdrView !== null ? [{ binding: 8, resource: scratchHdrView }] : []),
                { binding: 9, resource: { buffer: extRes.tilesBuffer } },
                { binding: 10, resource: { buffer: extRes.indirectBuffer } },
                { binding: 11, resource: { buffer: closureCtrlBuffer } },
                { binding: 12, resource: { buffer: extRes.extIndirectBuffer } }
              ]
            });
            const puncG1 = this.bindGroups.create(this.device, {
              layout: compiledPuncFast.layouts[1]!,
              entries: buildG1Entries(
                false,
                localProfile.localShadows,
                puncNeedRanges ? fastShadeWithRangesWanted : fastShadeNoRangesWanted
              )
            });
            const puncPass = beginNativeComputePass(encoder, 406, {
              label: "Opaque deferred/LocalPunctualFast"
            });
            puncPass.setPipeline(compiledPuncFast.pipeline!);
            puncPass.setBindGroup(0, puncG0);
            puncPass.setBindGroup(1, puncG1);
            puncPass.dispatchWorkgroupsIndirect(extRes.indirectBuffer, 64);
            puncPass.end();

            if (hasIndLocal && compiledPuncIndFast !== null) {
              const indG0 = this.bindGroups.create(this.device, {
                layout: compiledPuncIndFast.layouts[0]!,
                entries: [
                  { binding: 0, resource: { buffer: frame.settings } },
                  { binding: 1, resource: frame.deferredGbuf.rt0View },
                  { binding: 2, resource: depthView },
                  { binding: 3, resource: localDirectOutView },
                  { binding: 4, resource: frame.deferredGbuf.rt1View },
                  { binding: 5, resource: frame.deferredGbuf.rt2View },
                  { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
                  ...(scratchHdrView !== null ? [{ binding: 8, resource: scratchHdrView }] : []),
                  { binding: 9, resource: { buffer: extRes.tilesBuffer } },
                  { binding: 10, resource: { buffer: extRes.extIndirectBuffer } }
                ]
              });
              const indG1 = this.bindGroups.create(this.device, {
                layout: compiledPuncIndFast.layouts[1]!,
                entries: buildG1Entries(
                  false,
                  localProfile.localShadows,
                  puncNeedRanges ? fastShadeWithRangesWanted : fastShadeNoRangesWanted
                )
              });
              const indPass = beginNativeComputePass(encoder, 406, {
                label: "Opaque deferred/LocalPunctualIndFast"
              });
              indPass.setPipeline(compiledPuncIndFast.pipeline!);
              indPass.setBindGroup(0, indG0);
              indPass.setBindGroup(1, indG1);
              indPass.dispatchWorkgroupsIndirect(extRes.extIndirectBuffer, 64);
              indPass.end();
            }
          }

          // Pass 2A-3: Indirect active-light-filtered extended-closure kernel.
          const extNeedRanges = localProfile.localShadows || localProfile.localContactShadows;
          const extG0 = this.bindGroups.create(this.device, {
            layout: compiledLocalExt!.layouts[0]!,
            entries: [
              { binding: 0, resource: { buffer: frame.settings } },
              { binding: 1, resource: frame.deferredGbuf.rt0View },
              { binding: 2, resource: depthView },
              { binding: 3, resource: localDirectOutView },
              { binding: 4, resource: frame.deferredGbuf.rt1View },
              { binding: 5, resource: frame.deferredGbuf.rt2View },
              { binding: 6, resource: { buffer: frame.deferredGbuf.closurePoolBuffer } },
              ...(scratchHdrView !== null ? [{ binding: 8, resource: scratchHdrView }] : []),
              { binding: 9, resource: { buffer: extRes.tilesBuffer } },
              { binding: 10, resource: { buffer: extRes.extIndirectBuffer } }
            ]
          });
          const extG1 = this.bindGroups.create(this.device, {
            layout: compiledLocalExt!.layouts[1]!,
            entries: buildG1Entries(
              hasRectLights,
              localProfile.localShadows,
              extNeedRanges ? fastShadeWithRangesWanted : fastShadeNoRangesWanted
            )
          });
          const extPass = beginNativeComputePass(encoder, 403, {
            label: "Opaque deferred/ClusteredLocalExt"
          });
          extPass.setPipeline(compiledLocalExt!.pipeline!);
          extPass.setBindGroup(0, extG0);
          extPass.setBindGroup(1, extG1);
          extPass.dispatchWorkgroupsIndirect(extRes.extIndirectBuffer, 0);
          extPass.end();
        } else {
          const pass = beginNativeComputePass(encoder, 344, {
            label: "Opaque deferred/ClusteredLocalDirect"
          });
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
              { binding: 11, resource: { buffer: closureCtrlBuffer } }
            ]
          });
          const g1 = this.bindGroups.create(this.device, {
            layout: compiledLocal!.layouts[1]!,
            entries: buildG1Entries(localProfile.hasRectAreaLights !== false, localProfile.localShadows)
          });
          if (compiledLocal!.wavePipeline !== undefined) {
            waveLocal = { pipeline: compiledLocal!.wavePipeline, g0, g1 };
          }
          pass.setPipeline(compiledLocal!.pipeline!);
          pass.setBindGroup(0, g0);
          pass.setBindGroup(1, g1);
          pass.dispatchWorkgroups(groupsX, groupsY);
          pass.end();
        }
      }
      if (waveLocal === undefined && frame.consumeLocalClosureWaves !== undefined && (!localProfile.localShadows || localShadowMaskView !== null)) {
        const compiledWaveLocal = this.getReadyLocalOrKickAsync(localProfile);
        if (compiledWaveLocal !== null && compiledWaveLocal.wavePipeline !== undefined) {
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
              { binding: 11, resource: { buffer: closureCtrlBuffer } }
            ]
          });
          const g1 = this.bindGroups.create(this.device, {
            layout: compiledWaveLocal.layouts[1]!,
            entries: [
              ...frame.lightingEntries.filter((entry) => localShadeG1Wanted.has(entry.binding)),
              ...(localShadowMaskView !== null ? [{ binding: 10, resource: localShadowMaskView }] : []),
              ...(localProfile.hasRectAreaLights !== false ? this.ensureLtcLutEntries() : [])
            ]
          });
          waveLocal = { pipeline: compiledWaveLocal.wavePipeline, g0, g1 };
        }
      }
    } else {
      this.destroyLocalExtResources();
      this.destroyLocalShadowMask();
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
      ? this.getReadyHalfResGiOrKickAsync(lightingTerms, frame.profile.reflections !== "off")
      : null;
    const effectiveGi = wantGi && compiledHalfGi !== null;
    const effectiveSunShadows = sunShadows && sunShadowMaskView !== null;
    const effectiveReflections =
      frame.profile.reflections !== "off" && frame.reflectionResolved !== undefined
        ? frame.profile.reflections
        : ("off" as const);
    const hasCoat = debugView || (frame.hasCoat ?? frame.profile.hasCoat ?? true);
    const hasTranslucency = frame.hasTranslucency ?? frame.profile.hasTranslucency ?? true;
    const hasSlab2 = debugView || (frame.hasSlab2 ?? frame.profile.hasSlab2 ?? true);
    const hasThinFilm = debugView || (frame.hasThinFilm ?? frame.profile.hasThinFilm ?? true);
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
    const wantInlineAerial =
      frame.profile.physicalSun &&
      frame.inlineAerial !== undefined &&
      effectiveAo === "off" &&
      !clouds &&
      !debugView &&
      !lightingTerms;
    const wantInlineAnalyticFog =
      frame.profile.physicalSun &&
      frame.inlineFog !== undefined &&
      effectiveAo === "off" &&
      !clouds &&
      !debugView &&
      !lightingTerms;
    const envProfileBase: OpaqueDeferredLightingDescriptorProfile =
      effectiveGi === frame.profile.globalIllumination &&
      effectiveSunShadows === (frame.profile.sunShadows === true) &&
      clouds === (frame.profile.clouds === true) &&
      effectiveAo === frame.profile.ambientOcclusion &&
      effectiveReflections === frame.profile.reflections &&
      reflHalfRate === (frame.profile.reflHalfRate === true) &&
      hasCoat === (frame.profile.hasCoat !== false) &&
      hasTranslucency === (frame.profile.hasTranslucency !== false) &&
      hasSlab2 === (frame.profile.hasSlab2 !== false) &&
      hasThinFilm === (frame.profile.hasThinFilm !== false) &&
      (frame.hasIndependentSourceClosures === true) === (frame.profile.hasIndependentSourceClosures === true) &&
      wantInlineAerial === (frame.profile.inlineAerial === true) &&
      wantInlineAnalyticFog === (frame.profile.inlineAnalyticFog === true) &&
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
            hasSlab2,
            hasThinFilm,
            ambientFill: false,
            hasIndependentSourceClosures: frame.hasIndependentSourceClosures === true,
            inlineAerial: wantInlineAerial,
            inlineAnalyticFog: wantInlineAnalyticFog,
            debugView,
            lightingTerms
          };
    // Card D2: release half-res GI targets immediately when GI is off, even if the non-GI env PSO is still compiling asynchronously.
    if (!wantGi) {
      this.destroyHalfGiTargets();
      this.destroyGiGapStatsBuffer();
    }
    // Seamless inlineAerial/inlineAnalyticFog fallback: if the inline PSO is still compiling asynchronously,
    // fall back to inlineAerial=false (so EnvironmentResolvePass runs fs_aerial on this frame with 0 glitch).
    let envProfile = envProfileBase;
    if (this.getReadyEnvOrKickAsync(envProfile, envProfileKey(envProfile)) === null) {
      if (wantInlineAerial || wantInlineAnalyticFog) {
        const nonAerialProfile: OpaqueDeferredLightingDescriptorProfile = {
          ...envProfileBase,
          inlineAerial: false,
          inlineAnalyticFog: false
        };
        if (this.getReadyEnvOrKickAsync(nonAerialProfile, envProfileKey(nonAerialProfile)) !== null) {
          envProfile = nonAerialProfile;
        } else {
          if (frame.profile.ambientOcclusion === "off") {
            this.destroyVbaoHalfResources();
          }
          return null;
        }
      } else {
        if (frame.profile.ambientOcclusion === "off") {
          this.destroyVbaoHalfResources();
        }
        return null;
      }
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
    // Pass 2G (V2-W2 W2-A, Scope 372): Half-Res GI Pre-Resolve (1/4 pixels, fused rgba32uint).
    // When `encodeHalfResGiPrepass` already ran inside `reflectionPass`, reuse it directly (0 duplicate work!).
    const prepassHalfGi = this.prepassHalfGiFrame;
    this.prepassHalfGiFrame = null;
    let halfGiTargets: {
      readonly packedView: GPUTextureView;
      readonly envBuffer?: GPUBuffer;
      readonly halfWidth: number;
      readonly halfHeight: number;
    } | null = null;
    if (envProfile.globalIllumination && compiledHalfGi !== null) {
      const expectHalfW = Math.max(1, (frame.width + 1) >> 1);
      const expectHalfH = Math.max(1, (frame.height + 1) >> 1);
      if (
        !lightingTerms &&
        frame.profile.reflections !== "off" &&
        prepassHalfGi !== null &&
        prepassHalfGi.halfWidth === expectHalfW &&
        prepassHalfGi.halfHeight === expectHalfH
      ) {
        this.destroyHalfGiEnvTargets();
        halfGiTargets = {
          packedView: prepassHalfGi.packedView,
          halfWidth: prepassHalfGi.halfWidth,
          halfHeight: prepassHalfGi.halfHeight
        };
      } else {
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
          { binding: 3, resource: halfGiTargets.packedView },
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
          { binding: 9, resource: this.ensureHalfGiLinearSampler() }
        ];
        if (lightingTerms) {
          halfGiG0Entries.push(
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
            { binding: 12, resource: { buffer: envHalfGi! } }
          );
        } else if (frame.profile.reflections !== "off") {
          const tileRes = this.ensureHalfGiReflTileResources(baseHalfGi.halfWidth, baseHalfGi.halfHeight);
          this.halfGiReflCtrlU32[0] = 0;
          this.halfGiReflCtrlF32[1] = 0;
          this.halfGiReflCtrlU32[2] = 0;
          this.halfGiReflCtrlU32[3] = tileRes.halfTilesX >>> 0;
          this.device.queue.writeBuffer(tileRes.tileUniform, 0, this.halfGiReflCtrlData);
          halfGiG0Entries.push(
            { binding: 10, resource: { buffer: tileRes.tileUniform } },
            { binding: 11, resource: { buffer: tileRes.tileState } },
            { binding: 12, resource: { buffer: tileRes.tileList } },
            { binding: 14, resource: { buffer: tileRes.tileArgs } }
          );
        }
        halfGiG0Entries.push({ binding: 13, resource: frame.deferredGbuf.reflectionLobesView });
        if (!lightingTerms) {
          this.device.queue.writeBuffer(baseHalfGi.fbJobsBuffer, 0, HALF_GI_FB_INDIRECT_RESET);
          halfGiG0Entries.push({ binding: 15, resource: { buffer: baseHalfGi.fbJobsBuffer } });
        }
        const halfGiG0 = this.bindGroups.create(this.device, {
          layout: compiledHalfGi.layouts[0]!,
          entries: halfGiG0Entries
        });
        const halfGiG1Wanted = lightingTerms
          ? new Set<number>([4, 5, 6, 15, 17, 18, 19])
          : new Set<number>([4, 17, 18, 19]);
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
        if (!lightingTerms && this.halfResGiFallbackPipeline?.pipeline !== undefined) {
          const fbPipe = this.halfResGiFallbackPipeline;
          const halfGiFbG0 = this.bindGroups.create(this.device, {
            layout: fbPipe.layouts[0]!,
            entries: [
              { binding: 0, resource: { buffer: frame.settings } },
              { binding: 1, resource: depthView },
              { binding: 2, resource: frame.deferredGbuf.rt2View },
              { binding: 3, resource: baseHalfGi.packedView },
              { binding: 6, resource: frame.deferredGbuf.rt1View },
              {
                binding: 8,
                resource: { buffer: frame.giProbeGeometry ?? this.ensureDummyGiProbeGeomBuffer() }
              },
              { binding: 13, resource: frame.deferredGbuf.reflectionLobesView },
              { binding: 15, resource: { buffer: baseHalfGi.fbJobsBuffer } }
            ]
          });
          const halfGiFbG1 = this.bindGroups.create(this.device, {
            layout: fbPipe.layouts[1]!,
            entries: frame.lightingEntries.filter((entry) => halfGiG1Wanted.has(entry.binding))
          });
          const halfGiFbPass = beginNativeComputePass(encoder, 372, {
            label: "Opaque deferred/GI half-res fallback"
          });
          halfGiFbPass.setPipeline(fbPipe.pipeline!);
          halfGiFbPass.setBindGroup(0, halfGiFbG0);
          halfGiFbPass.setBindGroup(1, halfGiFbG1);
          halfGiFbPass.dispatchWorkgroupsIndirect(baseHalfGi.fbJobsBuffer, 0);
          halfGiFbPass.end();
        }
      }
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
    const effectiveInlineAerial = lateProfile.inlineAerial === true && frame.inlineAerial !== undefined;
    const effectiveInlineAnalyticFog =
      lateProfile.inlineAnalyticFog === true && frame.inlineFog !== undefined;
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
      this.device.queue.writeBuffer(giGapStatsBuffer, 0, GI_GAP_STATS_RESET);
    }
    const filteredEnvG1 = frame.lightingEntries.filter((entry) => envG1Wanted.has(entry.binding));
    const envG1Entries: GPUBindGroupEntry[] = [
      ...filteredEnvG1,
      ...(halfGiTargets !== null && giGapStatsBuffer !== null
        ? [
            { binding: 17, resource: halfGiTargets.packedView },
            { binding: OPAQUE_DEFERRED_GI_GAP_STATS_BINDING, resource: { buffer: giGapStatsBuffer } },
            ...(lightingTerms && halfGiTargets.envBuffer !== undefined
              ? [{ binding: OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING, resource: { buffer: halfGiTargets.envBuffer } }]
              : [])
          ]
        : []),
      ...(sunShadowMaskView !== null
        ? [{ binding: DEFERRED_SUN_SHADOW_MASK_BINDING, resource: sunShadowMaskView }]
        : []),
      ...(effectiveInlineAerial
        ? [
            { binding: OPAQUE_DEFERRED_AERIAL_TRANSMITTANCE_BINDING, resource: frame.inlineAerial!.transmittance },
            { binding: OPAQUE_DEFERRED_AERIAL_PERSPECTIVE_BINDING, resource: frame.inlineAerial!.aerialPerspective }
          ]
        : []),
      ...(effectiveInlineAnalyticFog
        ? [
            { binding: OPAQUE_DEFERRED_FOG_INSCATTER_BINDING, resource: frame.inlineFog!.inscatterView },
            { binding: OPAQUE_DEFERRED_FOG_HORIZON_BINDING, resource: frame.inlineFog!.horizonView },
            { binding: OPAQUE_DEFERRED_FOG_PARAMS_BINDING, resource: { buffer: frame.inlineFog!.fogParams } },
            { binding: OPAQUE_DEFERRED_FOG_FRAME_BINDING, resource: { buffer: frame.inlineFog!.fogFrame } }
          ]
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
      const envExtBuf = this.ensureEnvExtJobsBuffer(frame.width, frame.height);
      this.device.queue.writeBuffer(envExtBuf, 0, ENV_EXT_INDIRECT_RESET);
      const envTileActiveBuf =
        ranLocalPass && this.localTileActiveBuffer !== null && this.localExtSize[0] === frame.width && this.localExtSize[1] === frame.height
          ? this.localTileActiveBuffer
          : this.ensureDummyTileActiveBuffer();
      const envFastG0Entries = envG0Entries.filter(
        (entry) =>
          entry.binding !== 19 &&
          entry.binding !== OPAQUE_DEFERRED_REFL_SECONDARY_BINDING
      );
      const envFastG0 = this.bindGroups.create(this.device, {
        layout: compiledEnv.fastLayouts![0]!,
        entries: [
          ...envFastG0Entries,
          { binding: OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING, resource: { buffer: envExtBuf } },
          { binding: OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING, resource: { buffer: envTileActiveBuf } }
        ]
      });
      const envFastG1 = envG1;
      const envExtG0 = this.bindGroups.create(this.device, {
        layout: compiledEnv.extLayouts![0]!,
        entries: [
          ...envG0Entries,
          { binding: OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING, resource: { buffer: envExtBuf } },
          { binding: OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING, resource: { buffer: envTileActiveBuf } }
        ]
      });
      const useSteadyFast =
        envProfile.globalIllumination &&
        compiledEnv.fastSteadyPipeline !== undefined &&
        (giFadeBits === 0 || giFadeBits === 65535);
      const pass = beginNativeComputePass(encoder, 345, {
        label: "Opaque deferred/GI & environment"
      });
      pass.setPipeline(useSteadyFast ? compiledEnv.fastSteadyPipeline! : compiledEnv.fastPipeline!);
      pass.setBindGroup(0, envFastG0);
      pass.setBindGroup(1, envFastG1);
      pass.dispatchWorkgroups(groupsX, groupsY);
      pass.end();
      const extPass = beginNativeComputePass(encoder, 405, {
        label: "Opaque deferred/GI & environment (Ext)"
      });
      extPass.setPipeline(
        useSteadyFast && compiledEnv.extSteadyPipeline !== undefined
          ? compiledEnv.extSteadyPipeline
          : compiledEnv.extPipeline!
      );
      extPass.setBindGroup(0, envExtG0);
      extPass.setBindGroup(1, envG1);
      extPass.dispatchWorkgroupsIndirect(envExtBuf, 0);
      extPass.end();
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
    this.appliedInlineAerial =
      (effectiveInlineAerial || effectiveInlineAnalyticFog) &&
      (frame.inlineAerial === undefined || effectiveInlineAerial) &&
      (frame.inlineFog === undefined || effectiveInlineAnalyticFog);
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
    this.localTileCullPipelines.clear();
    this.localIndirectFinalizePipeline = null;
    this.localRectFastPipelines.clear();
    this.localPunctualFastPipelines.clear();
    this.localPunctualIndFastPipelines.clear();
    this.localExtPipelines.clear();
    this.destroyLocalExtResources(true);
    this.releaseTracked(this.dummyTileActiveBuffer, true);
    this.dummyTileActiveBuffer = null;
    this.destroyLocalShadowMask(true);
    this.currentLocalVisibility = null;
    this.halfResGiPipeline = null;
    this.halfResGiReflPipeline = null;
    this.halfResGiTermsPipeline = null;
    this.envPipelines.clear();
    this.shaderModules.clear();
    this.bindGroups.clear();
    this.destroyLightingTerms(true);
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
