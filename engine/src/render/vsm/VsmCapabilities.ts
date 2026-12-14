import { VSM_PAGE_WORK_HEADER_BYTES, VSM_PAGE_WORK_WORDS, vsmDemandWordsBytes } from "../../gpu/GpuVsmAdmissionAbi.js";
/**
 * Device-local VSM profile negotiation.  The negotiated profile is immutable
 * for a device epoch; per-frame demand and residency never participate in it.
 */
import {
  VSM_PAGE_ENTRY_WORDS,
  VSM_DEMAND_RECORD_WORDS,
  vsmEntriesPerClipLevel,
  vsmScanBytes
} from "./VsmPageState.js";
import {
  computeVsmCullAuxLayout,
  VSM_BORDER,
  VSM_DYNAMIC_COMPOSITE_POOL_SLOTS,
  VSM_MAX_CLIP_LEVELS,
  VSM_PAGE_SIZE,
  VSM_PROJECTION_CONSTANT_BYTES,
  type VsmCullAuxLayout
} from "../../gpu/GpuVsmProjectionAbi.js";
import { localVsmSlotQuota } from "../../gpu/GpuLocalVsmAbi.js";

export { VSM_BORDER, VSM_PAGE_SIZE } from "../../gpu/GpuVsmProjectionAbi.js";

export type VsmProfile = "vsm-directional-high" | "vsm-directional-bounded" | "shadow-disabled";

export interface VsmCapabilities {
  readonly profile: VsmProfile;
  readonly reason: string;
  readonly clipLevels: number;
  readonly virtualPagesPerAxis: number;
  readonly virtualEntryCount: number;
  readonly pageSize: number;
  readonly border: number;
  readonly atlasDimension: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly atlasPagesPerAxis: number;
  readonly atlasPagesY: number;
  readonly residentSlots: number;
  readonly localReservedSlots: number;
  readonly dynamicCompositeReservedSlots: number;
  readonly sunSlotsWhenLocalActive: number;
  readonly demandCapacity: number;
  readonly pageTableBytes: number;
  readonly metaTableBytes: number;
  readonly demandBytes: number;
  readonly requestedPagesBytes: number;
  readonly receiverPriorityBytes: number;
  readonly demandScanBytes: number;
  readonly demandWordsBytes: number;
  readonly slotCandidatesBytes: number;
  readonly coarseReservedSlots: number;
  readonly allocationBytes: number;
  readonly cullAuxLayout: VsmCullAuxLayout;
  readonly limits: Readonly<{
    maxTextureDimension2D: number;
    maxStorageBufferBindingSize: number;
    maxBufferSize: number;
    maxUniformBufferBindingSize: number;
    maxStorageBuffersPerShaderStage: number;
    maxComputeWorkgroupsPerDimension: number;
    maxComputeWorkgroupSizeX: number;
    maxComputeInvocationsPerWorkgroup: number;
    maxComputeWorkgroupStorageSize: number;
  }>;
}

export const VSM_VIRTUAL_PAGES_PER_AXIS = 64;
export interface VsmResourceBudget {
  /** Maximum atlas allocation, in MiB. 64 (4096^2) is the default borderless single pool;
   * 32 (4096x2048) is the 4 GiB GpuVramGovernor emergency mode; 256 explicitly opts into 8192^2. */
  readonly atlasMiB?: 16 | 32 | 64 | 256;
  /** Nine converted clips match the old nominal far extent; default ten also
   * covers its forward-offset/snapping fringe. Larger ranges are explicit. */
  readonly clipLevels?: number;
}
const LARGE_ATLAS = 8192;
const HIGH_ATLAS = 4096;
const BOUNDED_ATLAS = 2048;
export const VSM_MAX_RESIDENT_SLOTS = Math.floor(LARGE_ATLAS / (VSM_PAGE_SIZE + VSM_BORDER * 2)) ** 2;

function limitsOf(device: GPUDevice): VsmCapabilities["limits"] {
  return Object.freeze({
    maxTextureDimension2D: Number(device.limits.maxTextureDimension2D),
    maxStorageBufferBindingSize: Number(device.limits.maxStorageBufferBindingSize),
    maxBufferSize: Number(device.limits.maxBufferSize),
    maxUniformBufferBindingSize: Number(device.limits.maxUniformBufferBindingSize),
    maxStorageBuffersPerShaderStage: Number(device.limits.maxStorageBuffersPerShaderStage),
    maxComputeWorkgroupsPerDimension: Number(device.limits.maxComputeWorkgroupsPerDimension),
    maxComputeWorkgroupSizeX: Number(device.limits.maxComputeWorkgroupSizeX),
    maxComputeInvocationsPerWorkgroup: Number(device.limits.maxComputeInvocationsPerWorkgroup),
    maxComputeWorkgroupStorageSize: Number(device.limits.maxComputeWorkgroupStorageSize)
  });
}

function makeCapabilities(
  device: GPUDevice,
  profile: VsmProfile,
  reason: string,
  clipLevels: number,
  atlasWidth: number,
  atlasHeight = atlasWidth
): VsmCapabilities {
  const pitch = VSM_PAGE_SIZE + VSM_BORDER * 2;
  const atlasPagesPerAxis = Math.floor(atlasWidth / pitch);
  const atlasPagesY = Math.floor(atlasHeight / pitch);
  const residentSlots = atlasPagesPerAxis * atlasPagesY;
  const localReservedSlots = localVsmSlotQuota(residentSlots);
  const sunSlotsWhenLocalActive = Math.max(0, residentSlots - localReservedSlots);
  const dynamicCompositeReservedSlots =
    sunSlotsWhenLocalActive >= VSM_DYNAMIC_COMPOSITE_POOL_SLOTS * 2
      ? VSM_DYNAMIC_COMPOSITE_POOL_SLOTS
      : Math.floor(sunSlotsWhenLocalActive / 8);
  const virtualEntryCount = clipLevels * vsmEntriesPerClipLevel(VSM_VIRTUAL_PAGES_PER_AXIS);
  const pageTableBytes = virtualEntryCount * VSM_PAGE_ENTRY_WORDS * 4;
  const metaTableBytes = Math.max(256, residentSlots * 32);
  // Fine admission is bounded by resident capacity. Preserve every coarse bit
  // even for a complete plane fixture; allocation still enforces its partition.
  const coarseAxis = (VSM_VIRTUAL_PAGES_PER_AXIS / 32) * 2;
  const demandCapacity = residentSlots + clipLevels * coarseAxis * coarseAxis;
  const demandBytes = Math.max(256, demandCapacity * VSM_DEMAND_RECORD_WORDS * 4 + 16);
  const requestedPagesBytes = Math.max(256, Math.ceil(virtualEntryCount / 32) * 4);
  const receiverPriorityBytes = virtualEntryCount * 4;
  const demandScanBytes = Math.max(256, vsmScanBytes(virtualEntryCount, demandCapacity));
  const slotCandidatesBytes = Math.max(256, residentSlots * 8 + 16);
  const coarseReservedSlots = clipLevels * (VSM_VIRTUAL_PAGES_PER_AXIS / 32 + 1) ** 2;
  const allocationBytes = Math.max(256, residentSlots * VSM_PAGE_WORK_WORDS * 4 + VSM_PAGE_WORK_HEADER_BYTES);
  const cullAuxLayout = computeVsmCullAuxLayout(clipLevels, virtualEntryCount, residentSlots);
  return Object.freeze({
    profile,
    reason,
    clipLevels,
    virtualPagesPerAxis: VSM_VIRTUAL_PAGES_PER_AXIS,
    virtualEntryCount,
    pageSize: VSM_PAGE_SIZE,
    border: VSM_BORDER,
    atlasDimension: atlasWidth,
    atlasWidth,
    atlasHeight,
    atlasPagesPerAxis,
    atlasPagesY,
    residentSlots,
    localReservedSlots,
    dynamicCompositeReservedSlots,
    sunSlotsWhenLocalActive,
    demandCapacity,
    pageTableBytes,
    metaTableBytes,
    demandBytes,
    requestedPagesBytes,
    receiverPriorityBytes,
    demandScanBytes,
    demandWordsBytes: vsmDemandWordsBytes(virtualEntryCount),
    slotCandidatesBytes,
    coarseReservedSlots,
    allocationBytes,
    cullAuxLayout,
    limits: limitsOf(device)
  });
}

function fitsBuffer(bytes: number, limits: VsmCapabilities["limits"]): boolean {
  return bytes <= limits.maxStorageBufferBindingSize && bytes <= limits.maxBufferSize;
}

function profileFits(
  device: GPUDevice,
  atlasWidth: number,
  clipLevels: number,
  atlasHeight = atlasWidth
): boolean {
  const limits = limitsOf(device);
  if (
    !Object.values(limits).every((value) => Number.isFinite(value) && value > 0) ||
    limits.maxTextureDimension2D < Math.max(atlasWidth, atlasHeight) ||
    limits.maxUniformBufferBindingSize < VSM_PROJECTION_CONSTANT_BYTES ||
    // The single production source-preparation closure supports Product's four
    // banks, shared vertices, native classification, bounds and selected pages.
    limits.maxStorageBuffersPerShaderStage < 15 ||
    limits.maxComputeWorkgroupsPerDimension < 1 ||
    limits.maxComputeWorkgroupSizeX < 128 ||
    limits.maxComputeInvocationsPerWorkgroup < 128 ||
    limits.maxComputeWorkgroupStorageSize < 1024
  ) {
    return false;
  }
  const candidate = makeCapabilities(
    device,
    "vsm-directional-bounded",
    "preflight",
    clipLevels,
    atlasWidth,
    atlasHeight
  );
  if (
    candidate.residentSlots <= candidate.coarseReservedSlots ||
    Math.ceil(candidate.virtualEntryCount / 64) > limits.maxComputeWorkgroupsPerDimension
  ) {
    return false;
  }
  return [
    candidate.pageTableBytes,
    candidate.metaTableBytes,
    candidate.demandBytes,
    candidate.allocationBytes,
    candidate.requestedPagesBytes,
    candidate.receiverPriorityBytes,
    candidate.demandScanBytes,
    candidate.demandWordsBytes,
    candidate.demandCapacity * 16,
    candidate.slotCandidatesBytes,
    candidate.cullAuxLayout.totalBytes
  ].every((bytes) => fitsBuffer(bytes, limits));
}

/** Negotiate once after device creation and before any VSM resource allocation. */
export function negotiateVsmCapabilities(device: GPUDevice, budget: VsmResourceBudget = {}): VsmCapabilities {
  const atlasMiB = budget.atlasMiB ?? 64;
  const clipLevels = budget.clipLevels ?? 10;
  if (!Number.isInteger(clipLevels) || clipLevels < 10 || clipLevels > VSM_MAX_CLIP_LEVELS) {
    throw new RangeError("VSM resource clip levels must be an integer in [10, 16]");
  }
  if (![16, 32, 64, 256].includes(atlasMiB)) {
    throw new RangeError("Invalid VSM atlas budget");
  }
  if (atlasMiB === 256 && profileFits(device, LARGE_ATLAS, clipLevels)) {
    return makeCapabilities(
      device,
      "vsm-directional-high",
      "explicit 256 MiB atlas budget",
      clipLevels,
      LARGE_ATLAS
    );
  }
  if (atlasMiB >= 64 && profileFits(device, HIGH_ATLAS, clipLevels)) {
    return makeCapabilities(
      device,
      "vsm-directional-high",
      "device limits satisfy directional high profile",
      clipLevels,
      HIGH_ATLAS
    );
  }
  if (atlasMiB === 32 && profileFits(device, HIGH_ATLAS, clipLevels, BOUNDED_ATLAS)) {
    return makeCapabilities(
      device,
      "vsm-directional-bounded",
      "explicit 32 MiB 4096x2048 emergency single-pool budget",
      clipLevels,
      HIGH_ATLAS,
      BOUNDED_ATLAS
    );
  }
  if (profileFits(device, BOUNDED_ATLAS, clipLevels)) {
    return makeCapabilities(
      device,
      "vsm-directional-bounded",
      atlasMiB === 16
        ? "explicit 16 MiB atlas budget"
        : "high profile limits unavailable; bounded directional profile selected",
      clipLevels,
      BOUNDED_ATLAS
    );
  }
  return makeCapabilities(
    device,
    "shadow-disabled",
    "device cannot satisfy the minimum fixed VSM resource profile",
    0,
    0
  );
}
