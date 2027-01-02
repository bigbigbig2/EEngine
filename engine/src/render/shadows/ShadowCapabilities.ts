/**
 * WebGPU Core-8 compliant shadow atlas capability negotiation.
 * Replaces legacy 15-storage-buffer VSM page-table preflight negotiation.
 */

export type ShadowAtlasProfile = "vsm-directional-high" | "vsm-directional-bounded" | "shadow-disabled";

export interface ShadowResourceBudget {
  /** Maximum shadow depth atlas allocation in MiB (default 64 MiB => 4096x4096 depth32float). */
  readonly atlasMiB?: number;
  /** Directional shadow cascade/clip count (retained for config compatibility). */
  readonly clipLevels?: number;
}

export interface ShadowCapabilities {
  readonly profile: ShadowAtlasProfile;
  readonly reason: string;
  readonly atlasDimension: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly limits: Readonly<{
    maxTextureDimension2D: number;
    maxStorageBufferBindingSize: number;
    maxBufferSize: number;
    maxUniformBufferBindingSize: number;
    maxStorageBuffersPerShaderStage: number;
    maxComputeWorkgroupsPerDimension: number;
    maxComputeWorkgroupSizeX: number;
    maxComputeInvocationsPerWorkgroup: number;
  }>;
}

const MAX_ATLAS_DIMENSION = 4096;
const MIN_ATLAS_DIMENSION = 1024;
const CORE_MIN_STORAGE_BUFFERS = 8;

function snapshotShadowLimits(device: GPUDevice): ShadowCapabilities["limits"] {
  return Object.freeze({
    maxTextureDimension2D: Number(device.limits.maxTextureDimension2D),
    maxStorageBufferBindingSize: Number(device.limits.maxStorageBufferBindingSize),
    maxBufferSize: Number(device.limits.maxBufferSize),
    maxUniformBufferBindingSize: Number(device.limits.maxUniformBufferBindingSize),
    maxStorageBuffersPerShaderStage: Number(device.limits.maxStorageBuffersPerShaderStage),
    maxComputeWorkgroupsPerDimension: Number(device.limits.maxComputeWorkgroupsPerDimension),
    maxComputeWorkgroupSizeX: Number(device.limits.maxComputeWorkgroupSizeX),
    maxComputeInvocationsPerWorkgroup: Number(device.limits.maxComputeInvocationsPerWorkgroup)
  });
}

export function negotiateShadowCapabilities(
  device: GPUDevice,
  budget: ShadowResourceBudget = {}
): ShadowCapabilities {
  const limits = snapshotShadowLimits(device);
  const atlasMiB = budget.atlasMiB ?? 64;
  if (!Number.isFinite(atlasMiB) || atlasMiB <= 0) {
    throw new RangeError("Shadow atlas budget must be positive");
  }
  if (
    limits.maxStorageBuffersPerShaderStage < CORE_MIN_STORAGE_BUFFERS ||
    limits.maxTextureDimension2D < MIN_ATLAS_DIMENSION ||
    limits.maxComputeWorkgroupSizeX < 64
  ) {
    return Object.freeze({
      profile: "shadow-disabled",
      reason: "Device does not meet WebGPU Core-8 shadow atlas minimums",
      atlasDimension: 0,
      atlasWidth: 0,
      atlasHeight: 0,
      limits
    });
  }
  const maxBytes = Math.floor(atlasMiB * 1024 * 1024);
  const budgetDimension = Math.floor(Math.sqrt(maxBytes / 4));
  let dimension = MAX_ATLAS_DIMENSION;
  while (
    dimension > MIN_ATLAS_DIMENSION &&
    (dimension > limits.maxTextureDimension2D || dimension > budgetDimension)
  ) {
    dimension >>= 1;
  }
  if (dimension > limits.maxTextureDimension2D) {
    return Object.freeze({
      profile: "shadow-disabled",
      reason: `maxTextureDimension2D (${limits.maxTextureDimension2D}) < ${MIN_ATLAS_DIMENSION}`,
      atlasDimension: 0,
      atlasWidth: 0,
      atlasHeight: 0,
      limits
    });
  }
  const profile: ShadowAtlasProfile =
    dimension >= MAX_ATLAS_DIMENSION ? "vsm-directional-high" : "vsm-directional-bounded";
  return Object.freeze({
    profile,
    reason: `Core-8 shadow depth atlas ${dimension}x${dimension} fits device limits`,
    atlasDimension: dimension,
    atlasWidth: dimension,
    atlasHeight: dimension,
    limits
  });
}
