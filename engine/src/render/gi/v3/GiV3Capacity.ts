import { GI_V3_ABI, GI_WORLD_STORE_ABI as STORE, giWorldVoxelWords } from "./GiV3Abi.js";
import { giV3Settings, giWorldProfile, type GiV3Settings, type GiWorldProfile } from "./GiV3Settings.js";

export type GiV3Limits = Pick<
  GPUSupportedLimits,
  | "maxBufferSize"
  | "maxStorageBufferBindingSize"
  | "maxStorageBuffersPerShaderStage"
  | "maxComputeWorkgroupsPerDimension"
  | "maxComputeInvocationsPerWorkgroup"
  | "maxComputeWorkgroupSizeX"
  | "maxComputeWorkgroupStorageSize"
>;

export interface GiWorldAllocation {
  readonly name: string;
  readonly bytes: number;
}

/** Complete persistent world store plan. Every buffer below is allocated once per
 * device epoch; candidate/retired stores are admitted against the same ceiling. */
export interface GiWorldCapacity {
  readonly settings: GiV3Settings;
  readonly profile: GiWorldProfile;
  readonly ringCount: number;
  readonly chunkCapacity: number;
  readonly voxelWords: number;
  readonly lookupWordBase: number;
  readonly chunkOwnerWordBase: number;
  readonly slotWordBase: number;
  readonly bricksBytes: number;
  readonly voxelsBytes: number;
  /** Brick radiance cache and its per-frame accumulator, one entry per ring row. */
  readonly cacheBytes: number;
  readonly cacheAccumulateBytes: number;
  readonly controlWords: number;
  readonly coldQueueWordBase: number;
  readonly visibleQueueWordBase: number;
  readonly buildScratchWords: number;
  readonly buildListWordBase: number;
  readonly buildCellWordBase: number;
  readonly liveSlotWordBase: number;
  readonly workItemStride: number;
  readonly workBytes: number;
  readonly parts: readonly GiWorldAllocation[];
  readonly worldBytes: number;
}

/** Reject the whole configuration before allocation; never clamp work or capacity. */
export function planGiWorldCapacity(limits: GiV3Limits, patch: Partial<GiV3Settings> = {}): GiWorldCapacity {
  const settings = giV3Settings(patch);
  const profile = giWorldProfile(settings);
  const ringCount = settings.levels * settings.logicalBricksPerAxis ** 3;
  const chunkCapacity = settings.voxelCapacity / STORE.chunkVoxels;
  const voxelWords = giWorldVoxelWords(profile.faces);
  const lookupWordBase = 0;
  const chunkOwnerWordBase = lookupWordBase + ringCount * STORE.lookupWords;
  const slotWordBase = chunkOwnerWordBase + chunkCapacity;
  const bricksBytes = (slotWordBase + settings.brickCapacity * STORE.slotWords) * 4;
  const voxelsBytes = settings.voxelCapacity * voxelWords * 4;
  const cacheBytes = ringCount * STORE.cacheWords * 4;
  const cacheAccumulateBytes = ringCount * STORE.cacheAccumulateWords * 4;
  const coldQueueWordBase = STORE.controlHeaderWords + chunkCapacity;
  const visibleQueueWordBase = coldQueueWordBase + settings.coldQueueCapacity;
  const controlWords = visibleQueueWordBase + settings.visibleQueueCapacity;
  const buildListWordBase = STORE.buildScratchHeaderWords;
  const buildCellWordBase = buildListWordBase + settings.pendingBrickCapacity * STORE.buildEntryWords;
  const liveSlotWordBase =
    buildCellWordBase + settings.pendingBrickCapacity * GI_V3_ABI.voxelsPerBrick * STORE.buildCellWords;
  const buildScratchWords = liveSlotWordBase + settings.brickCapacity;
  // Header, direct faces, then (radiance, direction) per gather ray.
  const workItemStride = 1 + profile.faces + profile.gatherRays * 2;
  const workBytes = profile.updatesPerFrame * workItemStride * STORE.workItemWords * 4;
  const parts: GiWorldAllocation[] = [
    { name: "bricks (lookup, chunk owners, header/occupancy/distance)", bytes: bricksBytes },
    { name: "compact voxels (material, shape, history, faces)", bytes: voxelsBytes },
    { name: "brick radiance cache", bytes: cacheBytes },
    { name: "brick radiance cache accumulator", bytes: cacheAccumulateBytes },
    { name: "store control and queues", bytes: controlWords * 4 },
    { name: "cold build scratch", bytes: buildScratchWords * 4 },
    { name: "build arguments", bytes: 16 },
    { name: "world parameters", bytes: 80 },
    { name: "lighting work", bytes: workBytes },
    { name: "lighting parameters", bytes: 96 }
  ];
  let worldBytes = 0;
  for (const part of parts) {
    if (!Number.isSafeInteger(part.bytes) || part.bytes <= 0) {
      throw new RangeError(`GI world ${part.name} overflow`);
    }
    worldBytes += part.bytes;
  }
  const binding = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  for (const part of parts) {
    if (part.bytes > binding) {
      throw new RangeError(`GI world ${part.name} exceeds the negotiated storage binding`);
    }
  }
  if (worldBytes > settings.maxWorldBytes) {
    throw new RangeError("GI world store exceeds the admitted world byte ceiling");
  }
  if (
    limits.maxStorageBuffersPerShaderStage < 16 ||
    limits.maxComputeInvocationsPerWorkgroup < GI_V3_ABI.workgroupSize ||
    limits.maxComputeWorkgroupSizeX < GI_V3_ABI.workgroupSize ||
    limits.maxComputeWorkgroupStorageSize < 8192
  ) {
    throw new RangeError("GI world requires 16 storage buffers, 128-lane workgroups and 8 KiB workgroup scratch");
  }
  const dispatch = Math.max(
    Math.ceil((profile.updatesPerFrame * profile.gatherRays) / 64),
    Math.ceil(ringCount / 128),
    Math.ceil(settings.brickCapacity / 128)
  );
  if (dispatch > limits.maxComputeWorkgroupsPerDimension) {
    throw new RangeError("GI world dispatch exceeds the negotiated one-dimensional work capacity");
  }
  return Object.freeze({
    settings,
    profile,
    ringCount,
    chunkCapacity,
    voxelWords,
    lookupWordBase,
    chunkOwnerWordBase,
    slotWordBase,
    bricksBytes,
    voxelsBytes,
    cacheBytes,
    cacheAccumulateBytes,
    controlWords,
    coldQueueWordBase,
    visibleQueueWordBase,
    buildScratchWords,
    buildListWordBase,
    buildCellWordBase,
    liveSlotWordBase,
    workItemStride,
    workBytes,
    parts: Object.freeze(parts.map((part) => Object.freeze(part))),
    worldBytes
  });
}
