import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  resolveScreenSpaceReflectionsSettings,
  type ScreenSpaceReflectionsSettings
} from "./reflections/ScreenSpaceReflectionsSettings.js";
import { resolveSssrMemorySettings, type SssrMemorySettings } from "./reflections/SssrAbi.js";
import { resolveExposureSettings, type ExposureSettings } from "./temporal/ExposureSettings.js";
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
import { surfelGiSettings, type SurfelGiSettings } from "./gi/surfel/SurfelGiSettings.js";
import type { ImageKernelSource } from "../gpu/ImageTextureTranscoder.js";
import type { StoreBudget } from "../devtools/FrameStore.js";
import type { NativeSurfaceCostSlice } from "../shaders/native_surface.js";
import type { VirtualGeometryResidencyOptionsV1 } from "../gpu/VirtualGeometryResidency.js";

export interface RendererDiagnosticExperiment {
  readonly nativeCostSlice?: Exclude<NativeSurfaceCostSlice, "Q0">;
  readonly vsmReceiverDemand?: boolean;
}

/** Immutable Renderer capability and execution configuration. */
export interface RendererConfig {
  /** Immutable material execution profile in the same native backend. Reference
   * keeps exact 1x1 work; Balanced/Performance admit proven 2x2 samples. This
   * does not change renderScale, Sun or reflection trace resolution. */
  readonly materialQuality?: "Reference" | "Balanced" | "Performance";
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
  readonly surfelGi?: Partial<SurfelGiSettings>;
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
  /** Create physical sky and atmosphere resources. Disabled for geometry-only A-D runs. */
  readonly enablePhysicalEnvironment?: boolean;
  /** Immutable for the renderer lifetime. False skips metering/adaptation and uses fixedExposure. Default true. */
  readonly autoExposure?: boolean;
  /** Fixed scene exposure used when autoExposure is false. Defaults to 1. */
  readonly fixedExposure?: number;
  /** Immutable HDR metering policy. Changes require a new renderer. */
  readonly exposure?: Partial<ExposureSettings>;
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
  readonly requiredFeatures?: readonly GPUFeatureName[];
  readonly requiredLimits?: Readonly<{
    maxStorageBuffersPerShaderStage?: number;
    maxColorAttachmentBytesPerSample?: number;
  }>;
}

export const DEFAULT_RENDERER_CONFIG: RendererConfig = Object.freeze({ renderScale: 1, enableVsm: true });

export function mergeRendererConfig(base: RendererConfig, override?: RendererConfig): RendererConfig {
  if (!override) return base;
  return Object.freeze({
    ...base,
    ...override,
    foliage: Object.freeze({ ...base.foliage, ...override.foliage }),
    diagnosticExperiment: Object.freeze({ ...base.diagnosticExperiment, ...override.diagnosticExperiment }),
    devtoolsBudget: override.devtoolsBudget
      ? Object.freeze({ ...override.devtoolsBudget })
      : base.devtoolsBudget,
    surfelGi: Object.freeze({ ...base.surfelGi, ...override.surfelGi }),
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
    frameGeometry: Object.freeze({ ...base.frameGeometry, ...override.frameGeometry })
  });
}

export function validateRendererConfig(config: RendererConfig): void {
  if (config.materialQuality !== undefined &&
      !["Reference", "Balanced", "Performance"].includes(config.materialQuality)) {
    throw new RangeError("Unknown native material quality profile");
  }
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
  surfelGiSettings(config.surfelGi ?? {});
  virtualTextureSettings(config.virtualTextures);
  resolveScreenSpaceReflectionsSettings(
    SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
    config.screenSpaceReflections ?? {}
  );
  resolveSssrMemorySettings(config.screenSpaceReflectionsMemory);
  resolveAmbientOcclusionSettings(AMBIENT_OCCLUSION_DEFAULT_SETTINGS, config.ambientOcclusion ?? {});
  resolveExposureSettings(config.exposure);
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
