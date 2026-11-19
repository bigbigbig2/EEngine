import { GI_V3_ABI } from "./GiV3Abi.js";
import { GI_V3_PROFILE, giV3Settings, type GiV3Settings } from "./GiV3Settings.js";
import { GI_QUERY_ABI } from "./GiQueryAbi.js";
import { GI_RADIANCE_ABI } from "./GiRadianceAbi.js";
import { GI_SCREEN_ABI } from "./GiScreenAbi.js";

export type GiV3Limits = Pick<
  GPUSupportedLimits,
  | "maxBufferSize"
  | "maxStorageBufferBindingSize"
  | "maxComputeWorkgroupsPerDimension"
  | "maxComputeInvocationsPerWorkgroup"
  | "maxComputeWorkgroupSizeX"
  | "maxComputeWorkgroupStorageSize"
  | "maxTextureDimension2D"
  | "maxStorageBuffersPerShaderStage"
>;

export interface GiV3Allocation {
  readonly name: string;
  readonly category: "resident" | "pending" | "scratch" | "history" | "source-reservation";
  readonly bytes: number;
  readonly largestBindingBytes: number;
  readonly banks: number;
}

export interface GiV3Capacity {
  readonly settings: GiV3Settings;
  readonly width: number;
  readonly height: number;
  readonly pixels: number;
  readonly probes: number;
  readonly screenRays: number;
  readonly worldBytes: number;
  readonly viewBytes: number;
  readonly logicalBricks: number;
  readonly world: readonly GiV3Allocation[];
  readonly view: readonly GiV3Allocation[];
}

function checkedProduct(a: number, b: number): number {
  const value = a * b;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("GI V3 capacity multiplication overflow");
  }
  return value;
}

/** Cold admission only: does not allocate resources or imply material/binding
 * capability. Each later pipeline validates its actual complete binding union.
 * Reservation includes local exact AS/geometry pins; shared memory is accounted
 * once by its real owner, with GI-attributable pins charged to this reservation. */
export function planGiV3Capacity(
  width: number,
  height: number,
  limits: GiV3Limits,
  patch: Partial<GiV3Settings> = {}
): GiV3Capacity {
  const settings = giV3Settings(patch);
  if (limits.maxStorageBuffersPerShaderStage < 8) {
    throw new RangeError("GI V3 planning profile requires eight storage bindings per compute stage");
  }
  for (const size of [width, height]) {
    if (!Number.isSafeInteger(size) || size < 1 || size > limits.maxTextureDimension2D) {
      throw new RangeError("GI V3 viewport exceeds negotiated texture capacity");
    }
  }
  if (
    limits.maxComputeInvocationsPerWorkgroup < GI_V3_ABI.workgroupSize ||
    limits.maxComputeWorkgroupSizeX < GI_V3_ABI.workgroupSize ||
    limits.maxComputeWorkgroupStorageSize < GI_QUERY_ABI.fieldWorkgroupStorageBytes
  ) {
    throw new RangeError("GI V3 requires 128 lanes and 4608B query workgroup scratch");
  }
  const world: GiV3Allocation[] = [];
  const view: GiV3Allocation[] = [];
  const bindingLimit = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const add = (
    target: GiV3Allocation[],
    name: string,
    category: GiV3Allocation["category"],
    count: number,
    stride: number,
    copies = 1,
    binding = true,
    bankRecordCapacity = count
  ): void => {
    const singleBytes = checkedProduct(count, stride);
    const bytes = checkedProduct(singleBytes, copies);
    const banks = binding ? Math.ceil(count / bankRecordCapacity) : 0;
    const bankBytes = checkedProduct(Math.min(count, bankRecordCapacity), stride);
    if (
      binding &&
      (bankBytes > bindingLimit || bankBytes / 4 > 0xffffffff || banks > GI_V3_ABI.maximumBanks)
    ) {
      throw new RangeError(`GI V3 ${name} exceeds one negotiated binding`);
    }
    target.push(
      Object.freeze({ name, category, bytes, largestBindingBytes: binding ? bankBytes : 0, banks })
    );
  };
  const logicalBricks = checkedProduct(settings.levels, settings.logicalBricksPerAxis ** 3);
  const slots = settings.brickCapacity + settings.pendingBrickCapacity;
  if (!Number.isSafeInteger(slots) || slots > 0xffffffff || logicalBricks > 0xffffffff) {
    throw new RangeError("GI V3 brick domain exceeds u32 capacity");
  }
  for (const count of [
    settings.exceptionCapacity,
    settings.sourceReferenceCapacity,
    settings.surfaceDirectoryCapacity,
    settings.worldRayBatchCapacity,
    settings.screenRayBatchCapacity
  ]) {
    if (count > 0xffffffff) {
      throw new RangeError("GI V3 element capacity exceeds u32 before multiplication overflow");
    }
  }
  const voxels = checkedProduct(slots, GI_V3_ABI.voxelsPerBrick);
  // Geometry SoA; radiance roles remain separate complete buffers.
  add(world, "surface-material", "resident", voxels, 64, 1, true, GI_V3_ABI.bankRecordCapacity);
  add(world, "distance", "resident", voxels, 4);
  // M2's 64B record includes locator/identity revisions and the plane patch.
  add(world, "voxel-fragment-directory", "resident", voxels, 32, 1, true, GI_V3_ABI.bankRecordCapacity);
  add(world, "surface-radiance", "resident", voxels, GI_RADIANCE_ABI.recordBytes, 2);
  add(world, "brick-metadata", "resident", slots, GI_V3_ABI.brickMetadataBytes);
  add(world, "brick-occupancy", "resident", slots, GI_V3_ABI.occupancyBytes);
  add(world, "brick-directory", "resident", logicalBricks, GI_V3_ABI.indirectionBytes, 2);
  add(world, "occupancy-hierarchy", "resident", logicalBricks * 2, GI_QUERY_ABI.nodeWords * 4);
  add(world, "query-brick-directory", "resident", logicalBricks, GI_QUERY_ABI.brickWords * 4);
  add(world, "query-cell-masks", "resident", slots, GI_QUERY_ABI.cellMaskWords * 4);
  add(world, "query-node-reduction-order", "scratch", logicalBricks * 2, 4);
  add(world, "brick-allocation-and-dirty", "resident", slots, 32);
  add(
    world,
    "surface-identities",
    "resident",
    settings.surfaceDirectoryCapacity,
    GI_V3_ABI.surfaceIdentityBytes,
    1,
    true,
    GI_V3_ABI.bankRecordCapacity
  );
  add(
    world,
    "exception-surfaces",
    "resident",
    settings.exceptionCapacity,
    GI_V3_ABI.exception.stride,
    1,
    true,
    GI_V3_ABI.bankRecordCapacity
  );
  add(
    world,
    "source-references",
    "resident",
    settings.sourceReferenceCapacity,
    GI_V3_ABI.sourceReferenceBytes
  );
  add(world, "exception-radiance", "resident", settings.exceptionCapacity, GI_RADIANCE_ABI.recordBytes, 2, true, GI_V3_ABI.bankRecordCapacity);
  add(world, "voxel-fragments", "resident", settings.sourceReferenceCapacity, 32);
  add(world, "fragment-material-and-surface", "resident", settings.sourceReferenceCapacity, 48, 1, true, GI_V3_ABI.bankRecordCapacity);
  add(world, "radiance-surface-batch", "scratch", settings.worldRayBatchCapacity, GI_RADIANCE_ABI.surfaceBytes);
  add(world, "radiance-gather-and-direct", "scratch", settings.worldRayBatchCapacity, 64);
  add(world, "active-ordinary-surface-directory", "resident", voxels, 4, 1, true, GI_V3_ABI.bankRecordCapacity);
  add(world, "ordinary-radiance-schedule", "scratch", voxels, 12, 1, true, GI_V3_ABI.bankRecordCapacity);
  add(world, "exception-radiance-schedule", "scratch", settings.exceptionCapacity, 12, 1, true, GI_V3_ABI.bankRecordCapacity);
  add(world, "assignment-count-scan", "scratch", logicalBricks + slots, 16);
  add(world, "voxel-winner-risk", "scratch", settings.pendingBrickCapacity * GI_V3_ABI.voxelsPerBrick, 8);
  add(world, "world-continuation", "scratch", settings.worldRayBatchCapacity, GI_V3_ABI.continuationBytes, 2);
  add(world, "world-query-input", "scratch", settings.worldRayBatchCapacity, GI_QUERY_ABI.inputBytes);
  add(world, "world-query-queues", "scratch", settings.worldRayBatchCapacity, 16);
  add(world, "exact-source-and-build", "source-reservation", settings.sourceReservationBytes, 1, 1, false);
  // Explicit finite control/uniform/counter allowance, not unknown free memory.
  add(world, "world-control-reservation", "scratch", 1024 * 1024, 1);

  const pixels = checkedProduct(width, height);
  const probes = checkedProduct(
    Math.ceil(width / GI_V3_PROFILE.probeSpacing),
    Math.ceil(height / GI_V3_PROFILE.probeSpacing)
  );
  const screenRays = checkedProduct(probes, GI_V3_PROFILE.probeRaysPerAxis ** 2);
  if (settings.screenRayBatchCapacity < GI_SCREEN_ABI.rays) {
    throw new RangeError("GI V3 screen batch must hold one complete probe cohort");
  }
  add(view, "probe-atlas", "scratch", screenRays, GI_V3_ABI.rayResultBytes, 1, false);
  const atlasWidth = Math.ceil(width / GI_V3_PROFILE.probeSpacing) * GI_V3_PROFILE.probeRaysPerAxis;
  const atlasHeight = Math.ceil(height / GI_V3_PROFILE.probeSpacing) * GI_V3_PROFILE.probeRaysPerAxis;
  if (atlasWidth > limits.maxTextureDimension2D || atlasHeight > limits.maxTextureDimension2D) {
    throw new RangeError("GI V3 probe atlas exceeds negotiated texture dimensions");
  }
  add(view, "probe-sh", "scratch", probes, 176, 2);
  add(view, "probe-identities", "scratch", probes, 64);
  add(view, "diffuse-and-outgoing", "history", pixels, 24, 2, false);
  add(view, "history-depth-and-normal", "history", pixels, GI_SCREEN_ABI.guideBytes, 2);
  add(view, "history-identity", "history", pixels, GI_SCREEN_ABI.identityBytes, 2);
  add(view, "reconstructed-diffuse", "scratch", pixels, 8, 1, false);
  add(view, "screen-traced-rays", "scratch", settings.screenRayBatchCapacity, 32);
  add(view, "screen-ray-samples", "scratch", settings.screenRayBatchCapacity, 16);
  const receiverBatch = Math.min(pixels, Math.floor(settings.screenRayBatchCapacity / GI_SCREEN_ABI.rays));
  add(view, "supplementary-receivers", "scratch", receiverBatch, 4);
  add(view, "supplementary-receiver-tiles", "scratch",
    checkedProduct(Math.ceil(width / 8), Math.ceil(height / 8)), GI_SCREEN_ABI.receiverTileBytes);
  add(view, "supplementary-receiver-header-and-cursor", "scratch", 1,
    GI_SCREEN_ABI.receiverHeaderBytes + GI_SCREEN_ABI.receiverCursorBytes);
  add(
    view,
    "screen-continuation",
    "scratch",
    settings.screenRayBatchCapacity,
    GI_QUERY_ABI.stateBytes
  );
  add(view, "screen-query-input", "scratch", settings.screenRayBatchCapacity, GI_QUERY_ABI.inputBytes);
  add(view, "screen-query-queues", "scratch", settings.screenRayBatchCapacity, 16);
  // R32 nearest pyramid reserved even if final-HZB adaptation removes the need.
  let pyramidTexels = 0;
  let mipWidth = 2 ** Math.ceil(Math.log2(width));
  let mipHeight = 2 ** Math.ceil(Math.log2(height));
  while (true) {
    pyramidTexels += checkedProduct(mipWidth, mipHeight);
    if (mipWidth === 1 && mipHeight === 1) {
      break;
    }
    mipWidth = Math.max(1, Math.floor(mipWidth / 2));
    mipHeight = Math.max(1, Math.floor(mipHeight / 2));
  }
  add(view, "nearest-depth-reservation", "scratch", pyramidTexels, 4, 1, false);
  add(view, "view-control-reservation", "scratch", 1024 * 1024, 1);
  const worldBytes = world.reduce((sum, item) => sum + item.bytes, 0);
  const viewBytes = view.reduce((sum, item) => sum + item.bytes, 0);
  if (
    !Number.isSafeInteger(worldBytes + viewBytes) ||
    worldBytes > settings.maxWorldBytes ||
    viewBytes > settings.maxViewBytes ||
    worldBytes + viewBytes > settings.maxOwnerBytes
  ) {
    throw new RangeError("GI V3 complete world/view reservation exceeds its byte ceiling");
  }
  for (const count of [
    slots,
    Math.ceil(pixels / 128),
    settings.worldRayBatchCapacity,
    settings.screenRayBatchCapacity
  ]) {
    // Batches use a bounded 2D indirect dispatch when x is insufficient.
    if (count > limits.maxComputeWorkgroupsPerDimension ** 2) {
      throw new RangeError("GI V3 complete work cannot fit a two-dimensional dispatch");
    }
  }
  return Object.freeze({
    settings,
    width,
    height,
    pixels,
    probes,
    screenRays,
    worldBytes,
    viewBytes,
    logicalBricks,
    world: Object.freeze(world),
    view: Object.freeze(view)
  });
}

/** Include every active View and candidate/retired allocation. Call before
 * admitting a replacement, not after allocating it. No automatic quality drop. */
export function admitGiV3OwnerBytes(
  capacity: GiV3Capacity,
  existingOwnerBytes: number,
  additionalBytes: number
): number {
  if (![existingOwnerBytes, additionalBytes].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new RangeError("GI V3 owner accounting requires nonnegative safe bytes");
  }
  const total = existingOwnerBytes + additionalBytes;
  if (!Number.isSafeInteger(total) || total > capacity.settings.maxOwnerBytes) {
    throw new RangeError("GI V3 active/candidate/retired owner ceiling exceeded");
  }
  return total;
}
