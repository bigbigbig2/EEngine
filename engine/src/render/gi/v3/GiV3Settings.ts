/** Settings are internal until the atomic production cutover (W5). Fixed algorithm
 * constants are intentionally absent from user-editable quality controls. */
export type GiWorldProfileName = "performance" | "quality";

export interface GiWorldProfile {
  /** Stored incident-irradiance faces per voxel: dominant-normal octant (3) or all axes (6). */
  readonly faces: 3 | 6;
  /** Occupied voxels refreshed by the four fixed world lighting passes per frame. */
  readonly updatesPerFrame: number;
  /** Fixed per-lane step limit of one world trace; exhaustion returns Unknown. */
  readonly traceMaxSteps: number;
  /** Cosine gather rays per scheduled voxel. */
  readonly gatherRays: number;
  /** Nearest local lights evaluated per scheduled voxel. */
  readonly localLightsPerVoxel: number;
}

export const GI_WORLD_PROFILES: Readonly<Record<GiWorldProfileName, GiWorldProfile>> = Object.freeze({
  performance: Object.freeze({
    faces: 3,
    updatesPerFrame: 8192,
    traceMaxSteps: 48,
    gatherRays: 2,
    localLightsPerVoxel: 4
  }),
  quality: Object.freeze({
    faces: 6,
    updatesPerFrame: 16384,
    traceMaxSteps: 96,
    gatherRays: 3,
    localLightsPerVoxel: 8
  })
});

export interface GiV3Settings {
  readonly enabled: boolean;
  readonly profile: GiWorldProfileName;
  readonly baseVoxelSize: number;
  readonly levels: number;
  readonly logicalBricksPerAxis: number;
  /** Physical brick slots shared by every clipmap level and View. */
  readonly brickCapacity: number;
  /** Bricks built by one bounded cold geometry batch. */
  readonly pendingBrickCapacity: number;
  readonly sourceReferenceCapacity: number;
  /** Source references (brick x cluster pairs) one frame's batch may build (GI world
   * V4): the batch stops at the brick that would exceed it, so a slab of bricks
   * entering with camera motion is spread over frames instead of one long frame.
   * The first brick of a batch is always admitted. */
  readonly buildReferenceBudget: number;
  /** References of each batch brick covered per frame (GI world V4 cross-frame build):
   * a batch takes ceil(densest brick references / window) frames, and one frame's
   * coverage costs about one window of serial references. */
  readonly buildWindowReferences: number;
  /** Compact occupied voxel records, allocated in 64-voxel chunks. */
  readonly voxelCapacity: number;
  /** Newly built voxels awaiting their first lighting update. */
  readonly coldQueueCapacity: number;
  /** Screen-read voxels published by View consumers for the next frame. */
  readonly visibleQueueCapacity: number;
  /** Age (frames) after which a voxel is urgent; also the alpha age normaliser. */
  readonly refreshFrames: number;
  readonly radianceScale: number;
  readonly maxWorldBytes: number;
  readonly sourceReservationBytes: number;
  /** GI world V4 unit A: geometry error each clipmap level tolerates, as a fraction of
   * its voxel size (level k: baseVoxelSize x 2^k x fraction). A coarse cluster stands
   * for its refinement group while the group's certified coverage error is within it;
   * 0 voxelizes the exact source surfaces at every level. In [0, 1]. */
  readonly levelErrorFraction: number;
  readonly diagnostics: boolean;
}

export const GI_V3_DEFAULTS: GiV3Settings = Object.freeze({
  enabled: false,
  profile: "performance",
  baseVoxelSize: 0.2,
  levels: 5,
  logicalBricksPerAxis: 12,
  brickCapacity: 4096,
  pendingBrickCapacity: 64,
  sourceReferenceCapacity: 524288,
  buildReferenceBudget: 2048,
  buildWindowReferences: 16,
  voxelCapacity: 262144,
  coldQueueCapacity: 65536,
  visibleQueueCapacity: 32768,
  refreshFrames: 120,
  radianceScale: 1,
  maxWorldBytes: 256 * 1024 ** 2,
  sourceReservationBytes: 128 * 1024 ** 2,
  levelErrorFraction: 0.5,
  diagnostics: false
});

export function giWorldProfile(settings: Pick<GiV3Settings, "profile">): GiWorldProfile {
  return GI_WORLD_PROFILES[settings.profile];
}

export function giV3Settings(patch: Partial<GiV3Settings> = {}): GiV3Settings {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(GI_V3_DEFAULTS, key)) {
      throw new RangeError(`Unknown GI V3 setting '${key}'`);
    }
  }
  const value = { ...GI_V3_DEFAULTS, ...patch };
  for (const key of Object.keys(GI_V3_DEFAULTS) as Array<keyof GiV3Settings>) {
    if (key === "enabled" || key === "diagnostics") {
      if (typeof value[key] !== "boolean") {
        throw new RangeError(`GI V3 ${key} must be boolean`);
      }
    } else if (key === "profile") {
      if (!Object.hasOwn(GI_WORLD_PROFILES, value.profile)) {
        throw new RangeError("GI V3 profile must be 'performance' or 'quality'");
      }
    } else if (key === "levelErrorFraction") {
      if (!Number.isFinite(value.levelErrorFraction) || value.levelErrorFraction < 0 || value.levelErrorFraction > 1) {
        throw new RangeError("GI V3 levelErrorFraction must be in [0, 1]");
      }
    } else if (key === "baseVoxelSize" || key === "radianceScale") {
      const number = value[key];
      if (!Number.isFinite(Math.fround(number)) || number <= 0 || Math.fround(number) === 0) {
        throw new RangeError(`GI V3 ${key} must be positive finite f32`);
      }
    } else if (!Number.isSafeInteger(value[key]) || (value[key] as number) < 1) {
      throw new RangeError(`GI V3 ${key} must be a positive safe integer`);
    }
  }
  if (value.levels > 16 || value.logicalBricksPerAxis < 2 || value.logicalBricksPerAxis > 256) {
    throw new RangeError("GI V3 clipmap dimensions exceed the planning domain");
  }
  if (value.pendingBrickCapacity > value.brickCapacity || value.pendingBrickCapacity > 256) {
    throw new RangeError("GI V3 pending/brick capacities are inconsistent");
  }
  if (value.voxelCapacity % 64 !== 0 || value.voxelCapacity >= 0x40000000 || value.brickCapacity >= 0xffff) {
    throw new RangeError("GI V3 voxel capacity must be whole 64-voxel chunks and slots must fit 16 bits");
  }
  return Object.freeze(value);
}
