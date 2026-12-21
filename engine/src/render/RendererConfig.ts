import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  resolveScreenSpaceReflectionsSettings,
  type ScreenSpaceReflectionsSettings
} from "./reflections/ScreenSpaceReflectionsSettings.js";
import { resolveSssrMemorySettings, type SssrMemorySettings } from "./reflections/SssrAbi.js";
import { resolveExposureSettings, type ExposureSettings } from "./temporal/ExposureSettings.js";
import { VSM_DEFAULT_SETTINGS, resolveVsmSettings, type VsmSettings } from "./vsm/VsmSettings.js";
import {
  DEFAULT_POST_PROCESS_SETTINGS,
  STANDARD_POST_PROCESS_SETTINGS,
  normalizePostProcessSettings,
  type PostProcessSettingsUpdate,
  type ToneMappingMode
} from "./post/PostProcessSettings.js";
import {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  resolveAmbientOcclusionSettings,
  type AmbientOcclusionSettings
} from "./ao/AmbientOcclusionSettings.js";
import {
  DEFAULT_VIEW_GEOMETRY_MAX_BYTES,
  DEFAULT_VIEW_GEOMETRY_OWNER_MAX_BYTES
} from "../gpu/ViewGeometryAbi.js";
import { foliageSettings, type FoliageSettings } from "./foliage/FoliageSettings.js";
import { virtualTextureSettings, type VirtualTextureSettings } from "../gpu/VirtualTextureAbi.js";
import { globalIlluminationSettings, type GlobalIlluminationSettings } from "./gi/GlobalIlluminationSettings.js";
import type { ImageKernelSource } from "../gpu/ImageTextureTranscoder.js";
import type { StoreBudget } from "../devtools/FrameStore.js";
import type { NativeSurfaceCostSlice } from "../shaders/native/native_surface.js";
import { NATIVE_SURFACE_VT_PROBES, type NativeSurfaceVtProbe } from "../shaders/native/native_surface_probes.js";
import type { VirtualGeometryResidencyOptionsV1 } from "../gpu/VirtualGeometryResidency.js";
import type { GpuVramGovernorOptions } from "../gpu/GpuVramGovernor.js";

export interface RendererDiagnosticExperiment {
  readonly nativeCostSlice?: Exclude<NativeSurfaceCostSlice, "Q0">;
  readonly vsmReceiverDemand?: boolean;
  /** NativeSurface shading (scope 193) encodes one compute pass per execution bin,
   * so each bin gets its own timestamp pair (occurrence = bin index). Same shaders
   * and dispatches; only the pass boundaries between bins are added. */
  readonly nativeSurfaceBinTiming?: boolean;
  /** NativeSurface VT cost probe (timing only, altered image); see nativeSurfaceVtProbeWgsl. */
  readonly nativeVtProbe?: NativeSurfaceVtProbe;
  /** Disable Scheme 2B HW Large-Tri MRT (routes all opaque clusters through Compute VisBuffer; parity oracle only). */
  readonly disableScheme2B?: boolean;
}

export type RenderQuality = "quality" | "balanced" | "performance";
export type RendererPreset = "standard" | "minimal";

export interface RenderQualityPreset {
  readonly quality: RenderQuality;
  readonly renderScale: number;
  readonly sseThreshold: number;
  readonly motionSseScale: number;
  readonly peripherySseBoost: number;
  readonly enableTsr: boolean;
}

/**
 * V2-W4A Scheme D4/E quality presets (Card I/TSR-b decouples `balanced` geometry LOD from `renderScale`).
 * - `quality`: native `1.00×` full-rate rendering with crisp LOD (`sse = 1.0`, `peripheryBoost = 0.0`).
 * - `balanced`: AAA `0.67×` Native TSR v2 default (`1286×724 → 1920×1080`, full `sse = 1.0`, `peripheryBoost = 0.0`).
 * - `performance`: `0.58×` TSR high-FPS tier (`sse = 2.0`, `peripheryBoost = 0.60`).
 */
export const RENDER_QUALITY_PRESETS: Readonly<Record<RenderQuality, RenderQualityPreset>> = Object.freeze({
  quality: Object.freeze({
    quality: "quality",
    renderScale: 1,
    sseThreshold: 1,
    motionSseScale: 1.5,
    peripherySseBoost: 0,
    enableTsr: true
  }),
  balanced: Object.freeze({
    quality: "balanced",
    renderScale: 0.67,
    sseThreshold: 1,
    motionSseScale: 1.5,
    peripherySseBoost: 0,
    enableTsr: true
  }),
  performance: Object.freeze({
    quality: "performance",
    renderScale: 0.58,
    sseThreshold: 2,
    motionSseScale: 2.5,
    peripherySseBoost: 0.6,
    enableTsr: true
  })
});

export function resolveRenderQualityPreset(quality: RenderQuality): RenderQualityPreset {
  const preset = RENDER_QUALITY_PRESETS[quality];
  if (!preset) {
    throw new RangeError(`Unknown RenderQuality preset: ${String(quality)}`);
  }
  return preset;
}

/** Smooth motion SSE multiplier: holds at `scale` for `holdMs`, then linearly decays to `1` over `decayMs`. */
export function computeSmoothMotionSseScale(
  scale: number,
  elapsedMs: number,
  holdMs: number,
  decayMs: number
): number {
  if (!(scale > 1) || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return 1;
  }
  const safeHold = Math.max(0, holdMs);
  if (elapsedMs <= safeHold) {
    return scale;
  }
  const safeDecay = Math.max(0, decayMs);
  if (safeDecay <= 0 || elapsedMs >= safeHold + safeDecay) {
    return 1;
  }
  const t = (elapsedMs - safeHold) / safeDecay;
  return scale + (1 - scale) * t;
}

/** Immutable Renderer capability and execution configuration. */
export interface RendererConfig {
  /**
   * High-level capability preset applied before explicit field overrides:
   * - `"standard"`: canonical modern EEngine full-stack default (`balanced` 0.67× Native TSR v2,
   *   VSM, 32-bit VBAO, Multi-Bounce GI, Hybrid Reflections, Physical Environment, Auto-Exposure),
   *   consuming every subsystem's engine default with zero ad-hoc demo overrides.
   * - `"minimal"`: bare-metal OpenPBR raster baseline (VSM/AO/GI/Reflections/Sky/AE/Bloom/Jitter off)
   *   for minimal examples and deterministic harnesses.
   */
  readonly preset?: RendererPreset;
  /** Optional V2-W4A quality preset (`"quality" | "balanced" | "performance"`). Explicit `renderScale` takes precedence. */
  readonly quality?: RenderQuality;
  /** Immutable main-view foliage sampling and temporal protection. No recook. */
  readonly foliage?: Partial<FoliageSettings>;
  /** Shared across every source/world in this device epoch, never per instance. */
  readonly geometryProducts?: Readonly<{
    readonly residency?: VirtualGeometryResidencyOptionsV1;
    readonly metadataBytes?: number;
    /** CPU descriptors shared by all Models on this device. */
    readonly cpuMetadataBytes?: number;
  }>;
  /** CPU diagnostics reservation only; no query/readback resources exist until enabled. */
  readonly devtoolsBudget?: StoreBudget;
  /** Explicit immutable diagnostic shader selection; results must be marked altered-workload. */
  readonly diagnosticExperiment?: RendererDiagnosticExperiment;
  /** Pinned kernels supplied under the caller's applicable Spark rights. The engine
   * does not download evaluation shaders or imply production redistribution rights. */
  readonly imageTextureKernels?: ImageKernelSource;
  /** Scheme S GI: `{ enabled, profile: "performance" | "quality" }`. */
  readonly globalIllumination?: Partial<GlobalIlluminationSettings>;
  /** Immutable atlas/metadata/upload ceilings, admitted before VT allocation.
   * No VT resources are created until a tiled material actually needs them. */
  readonly virtualTextures?: Partial<VirtualTextureSettings>;
  /** Initial reflection controls; runtime edits use the atomic Renderer setter. */
  readonly screenSpaceReflections?: Partial<ScreenSpaceReflectionsSettings>;
  /** Immutable per-view / active+candidate+retired admission ceilings in bytes. */
  readonly screenSpaceReflectionsMemory?: SssrMemorySettings;
  /** Initial AO controls; runtime edits use Renderer.setAmbientOcclusionSettings. */
  readonly ambientOcclusion?: Partial<AmbientOcclusionSettings>;
  /** Opt in to extended Display-P3 when canvas and display report support. */
  readonly displayProfile?: "sdr" | "hdr-auto";
  /** Create the VSM resource and pass owners. Disabled for A-D validation runs. */
  readonly enableVsm?: boolean;
  /** Initial VSM shadow settings; runtime edits use Renderer.setVsmSettings. */
  readonly vsm?: Partial<VsmSettings>;
  /** Create physical sky and atmosphere resources. Disabled for geometry-only A-D runs. */
  readonly enablePhysicalEnvironment?: boolean;
  /** Initial automatic GPU exposure mode (runtime-toggleable via Renderer.setAutoExposure). Default true. */
  readonly autoExposure?: boolean;
  /** Fixed scene exposure used when autoExposure is false. Defaults to 1. */
  readonly fixedExposure?: number;
  /** Initial HDR metering policy; adjustable at runtime with Renderer.setExposureSettings. */
  readonly exposure?: Partial<ExposureSettings>;
  /** Enable physical scatter bloom post-process pass (defaults to true on standard, false on minimal). */
  readonly bloom?: boolean;
  /** Initial display tone-mapping curve (defaults to `"engine"` GT7 photographic curve). */
  readonly toneMapping?: ToneMappingMode;
  /** Default post-processing baseline adopted by untouched `Scene.postProcess` instances. */
  readonly postProcess?: PostProcessSettingsUpdate;
  /** Immutable named error budgets; omitted means exact/full-rate rejection. No shader or resource ownership transfers. */
  /** Internal visibility resolution relative to the output, in (0, 1]. */
  readonly renderScale?: number;
  readonly geometryResidency?: Readonly<{
    readonly maxUploadBytes?: number;
    readonly maxResidentBytes?: number;
  }>;
  /** Immutable frame geometry ceilings. Allocates only admitted work; oversize
   * work or device limits reject before buffer creation. Owner includes all
   * live views and fence-retired worksets. Defaults: 512 MiB/view, 1 GiB/owner. */
  readonly frameGeometry?: Readonly<{
    readonly maxBytes?: number;
    readonly ownerMaxBytes?: number;
  }>;
  /** Optional device VRAM budget tier override for GpuVramGovernor (defaults to 4 GiB / ~3.35 GiB watermark). */
  readonly vramGovernor?: GpuVramGovernorOptions;
  readonly requiredFeatures?: readonly GPUFeatureName[];
  readonly requiredLimits?: Readonly<{
    maxStorageBuffersPerShaderStage?: number;
    maxColorAttachmentBytesPerSample?: number;
  }>;
}

export const DEFAULT_RENDERER_CONFIG: RendererConfig = Object.freeze({ renderScale: 1, enableVsm: true });

/**
 * Calibrated photographic auto-exposure metering profile for `preset: "standard"`.
 * - Center-weighted midtone metering (`low=0.45, high=0.90, centerWeight=0.35`, `keyValue=0.21`) matches
 *   photographic middle grey without sky-slit pumping or dim indoor crushing.
 * - Smooth highlight protection (`p98.5 ± 3%` band, `2.5` stops headroom) prevents masonry/sky clipping while
 *   keeping sunlit rooms crisp and bright.
 * - Bounded eye adaptation (`[-8.0, +10.0]` EV) with a gentle 4-point psychophysical curve keeps dark spaces
 *   rich and daylight vivid.
 */
export const STANDARD_EXPOSURE_SETTINGS: Readonly<ExposureSettings> = Object.freeze({
  minLogLuminance: -12,
  maxLogLuminance: 16,
  lowPercentile: 0.45,
  highPercentile: 0.9,
  highlightPercentile: 0.985,
  highlightHeadroom: 2.5,
  keyValue: 0.21,
  speedUp: 2.8,
  speedDown: 1.6,
  minAdaptedLogLuminance: -8.0,
  maxAdaptedLogLuminance: 10.0,
  compensationCurve: Object.freeze([
    Object.freeze([-8.0, -0.85] as const),
    Object.freeze([-4.5, -0.1] as const),
    Object.freeze([-1.0, 0.0] as const),
    Object.freeze([4.0, 0.25] as const)
  ] as const),
  meteringCenterWeight: 0.35,
  highlightBand: 0.03
});

/**
 * Canonical out-of-the-box AAA full-stack EEngine configuration.
 * Every subsystem's parameters are explicitly calibrated from M1–M6 physics & Roofline validation:
 * - `0.67× Native TSR v2` (`balanced`, `sse=1.0`, M6 dual-gated Post-R5/Pre-DoF RCAS `0.72` zero-overshoot)
 * - VSM `soft-pcss` (`lightSize=1.8`) + M2 hybrid CWBVH-8/HZB contact-hardening sun shadows + `soft-pcss` local shadows (`normalBias=1.35`)
 * - 32-bit directional VBAO + bent-normal steering (`directional`, `finalValuePower=2.2`, GI-coupled `0.50 m` near-field)
 * - Scheme S Multi-Bounce GI (`performance`, `contactOcclusion=0` via `W_micro`, `sssrMaxRoughness=0.55`)
 * - Hybrid Reflections (`low-rate` auto-promoted to `full-rate` 2×2 interleaved on 8 GB+ GPUs, `<= 24 MiB` on 4 GB; `thickness=0.035`, `temporalStability=0.82`, `maxRoughness=0.55`)
 * - Hillaire physical sky + `STANDARD_EXPOSURE_SETTINGS` + `STANDARD_POST_PROCESS_SETTINGS` (UE5 Local Exposure + calibrated scatter bloom + photographic GT7 grading + subtle vignette).
 */
export const STANDARD_RENDERER_CONFIG: RendererConfig = Object.freeze({
  preset: "standard",
  quality: "balanced",
  renderScale: 0.67,
  enableVsm: true,
  vsm: Object.freeze({
    filterMode: "soft-pcss",
    filterRadiusTexels: 1.5,
    lightSize: 1.8,
    depthBiasTexels: 1,
    angularBiasTexels: 1,
    clipExtentScale: 1,
    clipSelectionBias: 1,
    clipTransitionRatio: 0.16,
    separateStaticDynamicCache: true,
    adaptiveDirtyPageBudget: true,
    localShadowsEnabled: true,
    localShadowFilterMode: "soft-pcss",
    localShadowNormalBias: 1.35
  }),
  enablePhysicalEnvironment: true,
  autoExposure: true,
  exposure: STANDARD_EXPOSURE_SETTINGS,
  ambientOcclusion: Object.freeze({
    enabled: true,
    mode: "directional",
    radiusMeters: 1,
    metersPerWorldUnit: 1,
    strength: 1,
    finalValuePower: 2.2
  }),
  screenSpaceReflections: Object.freeze({
    enabled: true,
    strength: 1,
    reflectionResolution: "low-rate",
    maxRoughness: 0.55,
    roughnessFadeEnd: 0.6,
    thicknessMeters: 0.035,
    metersPerWorldUnit: 1,
    temporalStability: 0.82
  }),
  globalIllumination: Object.freeze({
    enabled: true,
    profile: "performance",
    contactOcclusion: 0,
    shortRangeAoRadiusMeters: 0.5,
    sssrMaxRoughness: 0.55
  }),
  bloom: true,
  toneMapping: "engine",
  postProcess: STANDARD_POST_PROCESS_SETTINGS
});

/** Bare-metal raster + OpenPBR baseline (no VSM/AO/GI/Reflections/Sky/AE/Bloom/Jitter). */
export const MINIMAL_RENDERER_CONFIG: RendererConfig = Object.freeze({
  preset: "minimal",
  renderScale: 1,
  enableVsm: false,
  enablePhysicalEnvironment: false,
  autoExposure: false,
  fixedExposure: 1,
  bloom: false,
  toneMapping: "engine",
  ambientOcclusion: Object.freeze({ enabled: false }),
  screenSpaceReflections: Object.freeze({ enabled: false }),
  globalIllumination: Object.freeze({ enabled: false })
});

export const RENDERER_PRESETS: Readonly<Record<RendererPreset, RendererConfig>> = Object.freeze({
  standard: STANDARD_RENDERER_CONFIG,
  minimal: MINIMAL_RENDERER_CONFIG
});

export function resolveRendererPreset(preset: RendererPreset): RendererConfig {
  const resolved = RENDERER_PRESETS[preset];
  if (!resolved) {
    throw new RangeError(`Unknown Renderer preset: ${String(preset)}`);
  }
  return resolved;
}

/** Recommended AAA `0.67× TSR` balanced renderer preset (V2-W4A Scheme E). */
export const BALANCED_TSR_RENDERER_CONFIG: RendererConfig = Object.freeze({
  quality: "balanced",
  renderScale: 0.67,
  enableVsm: true
});

function mergePostProcessUpdate(
  base?: PostProcessSettingsUpdate,
  override?: PostProcessSettingsUpdate
): PostProcessSettingsUpdate | undefined {
  if (!base && !override) return undefined;
  return Object.freeze({
    ...(base?.colorGrading || override?.colorGrading
      ? { colorGrading: Object.freeze({ ...base?.colorGrading, ...override?.colorGrading }) }
      : {}),
    ...(base?.filmFinish || override?.filmFinish
      ? { filmFinish: Object.freeze({ ...base?.filmFinish, ...override?.filmFinish }) }
      : {}),
    ...(base?.bloom || override?.bloom
      ? { bloom: Object.freeze({ ...base?.bloom, ...override?.bloom }) }
      : {}),
    ...(base?.lensFlare || override?.lensFlare
      ? { lensFlare: Object.freeze({ ...base?.lensFlare, ...override?.lensFlare }) }
      : {}),
    ...(base?.localExposure || override?.localExposure
      ? { localExposure: Object.freeze({ ...base?.localExposure, ...override?.localExposure }) }
      : {}),
    ...(base?.depthOfField || override?.depthOfField
      ? { depthOfField: Object.freeze({ ...base?.depthOfField, ...override?.depthOfField }) }
      : {}),
    ...(base?.motionBlur || override?.motionBlur
      ? { motionBlur: Object.freeze({ ...base?.motionBlur, ...override?.motionBlur }) }
      : {})
  });
}

function mergeRendererConfigLayer(base: RendererConfig, override: RendererConfig): RendererConfig {
  const qualityRenderScale =
    override.quality !== undefined && override.renderScale === undefined
      ? RENDER_QUALITY_PRESETS[override.quality]?.renderScale
      : undefined;
  const rawMergedPostProcess = mergePostProcessUpdate(base.postProcess, override.postProcess);
  const mergedPostProcess =
    rawMergedPostProcess &&
    override.toneMapping !== undefined &&
    override.postProcess?.colorGrading?.toneMapping === undefined
      ? mergePostProcessUpdate(rawMergedPostProcess, { colorGrading: { toneMapping: override.toneMapping } })
      : rawMergedPostProcess;
  return Object.freeze({
    ...base,
    ...override,
    ...(qualityRenderScale !== undefined ? { renderScale: qualityRenderScale } : {}),
    foliage: Object.freeze({ ...base.foliage, ...override.foliage }),
    diagnosticExperiment: Object.freeze({ ...base.diagnosticExperiment, ...override.diagnosticExperiment }),
    devtoolsBudget: override.devtoolsBudget
      ? Object.freeze({ ...override.devtoolsBudget })
      : base.devtoolsBudget,
    globalIllumination: Object.freeze({ ...base.globalIllumination, ...override.globalIllumination }),
    virtualTextures: Object.freeze({ ...base.virtualTextures, ...override.virtualTextures }),
    screenSpaceReflections: Object.freeze({
      ...base.screenSpaceReflections,
      ...override.screenSpaceReflections
    }),
    screenSpaceReflectionsMemory: Object.freeze({
      ...base.screenSpaceReflectionsMemory,
      ...override.screenSpaceReflectionsMemory
    }),
    ambientOcclusion: Object.freeze({ ...base.ambientOcclusion, ...override.ambientOcclusion }),
    ...(base.vsm || override.vsm ? { vsm: Object.freeze({ ...base.vsm, ...override.vsm }) } : {}),
    ...(base.exposure || override.exposure ? { exposure: Object.freeze({ ...base.exposure, ...override.exposure }) } : {}),
    ...(mergedPostProcess ? { postProcess: mergedPostProcess } : {}),
    requiredFeatures: Object.freeze([...(base.requiredFeatures ?? []), ...(override.requiredFeatures ?? [])]),
    requiredLimits: Object.freeze({ ...base.requiredLimits, ...override.requiredLimits }),
    geometryResidency: Object.freeze({ ...base.geometryResidency, ...override.geometryResidency }),
    geometryProducts: Object.freeze({
      ...base.geometryProducts,
      ...override.geometryProducts,
      residency: Object.freeze({
        ...base.geometryProducts?.residency,
        ...override.geometryProducts?.residency
      })
    }),
    frameGeometry: Object.freeze({ ...base.frameGeometry, ...override.frameGeometry }),
    ...(override.vramGovernor || base.vramGovernor
      ? { vramGovernor: Object.freeze({ ...base.vramGovernor, ...override.vramGovernor }) }
      : {})
  });
}

export function mergeRendererConfig(base: RendererConfig, override?: RendererConfig): RendererConfig {
  if (!override) return base;
  const presetBase =
    override.preset !== undefined && RENDERER_PRESETS[override.preset]
      ? mergeRendererConfigLayer(base, RENDERER_PRESETS[override.preset])
      : base;
  return mergeRendererConfigLayer(presetBase, override);
}

export function validateRendererConfig(config: RendererConfig): void {
  foliageSettings(config.foliage);
  for (const [name, bytes] of Object.entries({
    cpuMetadataBytes: config.geometryProducts?.cpuMetadataBytes,
    queryCpuBytes: config.geometryProducts?.residency?.queryCpuBytes
  })) {
    if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 8 * 1024 ** 3)) {
      throw new RangeError(`geometryProducts.${name} must be in 1 byte..8 GiB`);
    }
  }
  const metadataBytes = config.geometryProducts?.metadataBytes;
  if (
    metadataBytes !== undefined &&
    (!Number.isSafeInteger(metadataBytes) || metadataBytes <= 0 || metadataBytes % 4 !== 0)
  ) {
    throw new RangeError("geometryProducts.metadataBytes must be a positive 4-byte-aligned integer");
  }
  if (
    config.diagnosticExperiment?.nativeCostSlice !== undefined &&
    !["A", "B0", "B", "C", "D", "E", "F", "G", "K"].includes(config.diagnosticExperiment.nativeCostSlice)
  ) {
    throw new RangeError("Unknown or retired Native diagnostic kernel slice");
  }
  if (
    config.diagnosticExperiment?.nativeVtProbe !== undefined &&
    !NATIVE_SURFACE_VT_PROBES.includes(config.diagnosticExperiment.nativeVtProbe)
  ) {
    throw new RangeError("Unknown Native VT diagnostic probe");
  }
  globalIlluminationSettings(config.globalIllumination ?? {});
  virtualTextureSettings(config.virtualTextures);
  resolveScreenSpaceReflectionsSettings(
    SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
    config.screenSpaceReflections ?? {}
  );
  resolveSssrMemorySettings(config.screenSpaceReflectionsMemory);
  resolveAmbientOcclusionSettings(AMBIENT_OCCLUSION_DEFAULT_SETTINGS, config.ambientOcclusion ?? {});
  if (config.vsm !== undefined) {
    resolveVsmSettings(VSM_DEFAULT_SETTINGS, config.vsm);
  }
  resolveExposureSettings(config.exposure);
  if (config.postProcess !== undefined) {
    normalizePostProcessSettings(DEFAULT_POST_PROCESS_SETTINGS, config.postProcess);
  }
  if (config.bloom !== undefined && typeof config.bloom !== "boolean") {
    throw new RangeError("Renderer bloom must be boolean");
  }
  if (
    config.toneMapping !== undefined &&
    config.toneMapping !== "engine" &&
    config.toneMapping !== "agx" &&
    config.toneMapping !== "agx-punchy" &&
    config.toneMapping !== "aces" &&
    config.toneMapping !== "neutral" &&
    config.toneMapping !== "reinhard"
  ) {
    throw new RangeError(`Unknown Renderer toneMapping: ${String(config.toneMapping)}`);
  }
  if (
    config.preset !== undefined &&
    config.preset !== "standard" &&
    config.preset !== "minimal"
  ) {
    throw new RangeError(`Unknown Renderer preset: ${String(config.preset)}`);
  }
  if (
    config.quality !== undefined &&
    config.quality !== "quality" &&
    config.quality !== "balanced" &&
    config.quality !== "performance"
  ) {
    throw new RangeError(`Unknown Renderer quality preset: ${String(config.quality)}`);
  }
  if (
    config.renderScale !== undefined &&
    (!Number.isFinite(config.renderScale) || config.renderScale <= 0 || config.renderScale > 1)
  ) {
    throw new RangeError("Renderer renderScale must be in (0, 1]");
  }
  if (
    config.fixedExposure !== undefined &&
    (!Number.isFinite(config.fixedExposure) || config.fixedExposure < 1e-6 || config.fixedExposure > 64)
  ) {
    throw new RangeError("fixedExposure must be finite and in [1e-6, 64]");
  }
  for (const [name, value] of Object.entries(config.geometryResidency ?? {})) {
    if (!Number.isSafeInteger(value) || value <= 0 || value % 4 !== 0) {
      throw new RangeError(`geometryResidency.${name} must be a positive 4-byte-aligned integer`);
    }
  }
  for (const [name, value] of Object.entries(config.frameGeometry ?? {})) {
    if (!Number.isSafeInteger(value) || value <= 0 || value % 4 !== 0) {
      throw new RangeError(`frameGeometry.${name} must be a positive 4-byte-aligned integer`);
    }
  }
  if (
    (config.frameGeometry?.maxBytes ?? DEFAULT_VIEW_GEOMETRY_MAX_BYTES) >
    (config.frameGeometry?.ownerMaxBytes ?? DEFAULT_VIEW_GEOMETRY_OWNER_MAX_BYTES)
  ) {
    throw new RangeError("frameGeometry.maxBytes exceeds ownerMaxBytes");
  }
  for (const feature of config.requiredFeatures ?? []) {
    if (!feature) throw new Error("Required WebGPU feature must not be empty");
  }
  for (const [name, limit] of Object.entries(config.requiredLimits ?? {})) {
    if (!Number.isFinite(limit) || limit <= 0)
      throw new RangeError(`requiredLimits.${name} must be positive`);
  }
}

const DESKTOP_AUTO_LIMIT_THRESHOLD_BYTES = 512 * 1024 * 1024;
const DESKTOP_AUTO_GEOMETRY_CAPACITY_BYTES = 384 * 1024 * 1024;

/**
 * R2 / Wave 2 residency wiring: honors explicit `geometryProducts.residency.configuredCapacityBytes`,
 * bridges legacy `geometryResidency.maxResidentBytes`, and promotes unconfigured desktop
 * devices (negotiated limit >= 512 MiB) from the 128 MiB portable ceiling to a lazy-growing
 * 384 MiB unified single-bank `geometry_pool` ceiling without guessing physical VRAM.
 */
export function resolveRendererGeometryProductsConfig(
  limits: Readonly<{ maxBufferSize: number; maxStorageBufferBindingSize: number }>,
  config?: RendererConfig | null
): RendererConfig["geometryProducts"] {
  const products = config?.geometryProducts;
  const residency = products?.residency;
  if (residency?.configuredCapacityBytes !== undefined) {
    return products;
  }
  const legacyCapacity = config?.geometryResidency?.maxResidentBytes;
  if (legacyCapacity !== undefined) {
    return Object.freeze({
      ...products,
      residency: Object.freeze({
        ...residency,
        configuredCapacityBytes: legacyCapacity
      })
    });
  }
  const requestedProfile = residency?.requestedProfile ?? "auto";
  const effectiveLimit = Math.min(Number(limits.maxBufferSize), Number(limits.maxStorageBufferBindingSize));
  if (requestedProfile === "auto" && effectiveLimit >= DESKTOP_AUTO_LIMIT_THRESHOLD_BYTES) {
    return Object.freeze({
      ...products,
      residency: Object.freeze({
        ...residency,
        configuredCapacityBytes: DESKTOP_AUTO_GEOMETRY_CAPACITY_BYTES
      })
    });
  }
  return products;
}
