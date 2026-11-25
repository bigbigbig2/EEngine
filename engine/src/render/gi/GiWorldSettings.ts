/** Settings are internal until the atomic production cutover (W5). Fixed algorithm
 * constants are intentionally absent from user-editable quality controls. */
export type GiWorldProfileName = "performance" | "quality";

export interface GiWorldProfile {
  /** Fixed per-lane step limit of one world sphere trace; exhaustion reads the brick radiance cache. */
  readonly traceMaxSteps: number;
}

export const GI_WORLD_PROFILES: Readonly<Record<GiWorldProfileName, GiWorldProfile>> = Object.freeze({
  performance: Object.freeze({ traceMaxSteps: 48 }),
  quality: Object.freeze({ traceMaxSteps: 96 })
});

/**
 * GI world (P2, mesh SDF): clipmap windows of `levels` levels, `logicalBricksPerAxis`
 * bricks of 8^3 voxels each, voxel size `baseVoxelSize` x 2^level. Each window holds a
 * dense composed distance field; `composeRowsPerFrame` bricks are (re)composed per frame.
 */
export interface GiWorldSettings {
  readonly enabled: boolean;
  readonly profile: GiWorldProfileName;
  readonly baseVoxelSize: number;
  readonly levels: number;
  readonly logicalBricksPerAxis: number;
  /** Clipmap bricks composed from the mesh SDF per frame (coarsest level first). */
  readonly composeRowsPerFrame: number;
  readonly radianceScale: number;
  readonly maxWorldBytes: number;
  readonly diagnostics: boolean;
}

export const GI_WORLD_DEFAULTS: GiWorldSettings = Object.freeze({
  enabled: false,
  profile: "performance",
  baseVoxelSize: 0.2,
  levels: 5,
  logicalBricksPerAxis: 12,
  composeRowsPerFrame: 192,
  radianceScale: 1,
  maxWorldBytes: 64 * 1024 ** 2,
  diagnostics: false
});

export function giWorldProfile(settings: Pick<GiWorldSettings, "profile">): GiWorldProfile {
  return GI_WORLD_PROFILES[settings.profile];
}

export function giWorldSettings(patch: Partial<GiWorldSettings> = {}): GiWorldSettings {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(GI_WORLD_DEFAULTS, key)) {
      throw new RangeError(`Unknown GI world setting '${key}'`);
    }
  }
  const value = { ...GI_WORLD_DEFAULTS, ...patch };
  for (const key of Object.keys(GI_WORLD_DEFAULTS) as Array<keyof GiWorldSettings>) {
    if (key === "enabled" || key === "diagnostics") {
      if (typeof value[key] !== "boolean") {
        throw new RangeError(`GI world ${key} must be boolean`);
      }
    } else if (key === "profile") {
      if (!Object.hasOwn(GI_WORLD_PROFILES, value.profile)) {
        throw new RangeError("GI world profile must be 'performance' or 'quality'");
      }
    } else if (key === "baseVoxelSize" || key === "radianceScale") {
      const number = value[key];
      if (!Number.isFinite(Math.fround(number)) || number <= 0 || Math.fround(number) === 0) {
        throw new RangeError(`GI world ${key} must be positive finite f32`);
      }
    } else if (!Number.isSafeInteger(value[key]) || (value[key] as number) < 1) {
      throw new RangeError(`GI world ${key} must be a positive safe integer`);
    }
  }
  if (value.levels > 16 || value.logicalBricksPerAxis < 2 || value.logicalBricksPerAxis > 64) {
    throw new RangeError("GI world clipmap dimensions exceed the planning domain");
  }
  if (value.composeRowsPerFrame > 65535) {
    throw new RangeError("GI world composeRowsPerFrame exceeds one dispatch dimension");
  }
  return Object.freeze(value);
}
