/** Settings are internal until the atomic production cutover. Fixed algorithm
 * constants are intentionally absent from user-editable quality controls. */
export interface GiV3Settings {
  readonly enabled: boolean;
  readonly baseVoxelSize: number;
  readonly levels: number;
  readonly logicalBricksPerAxis: number;
  readonly brickCapacity: number;
  readonly pendingBrickCapacity: number;
  readonly exceptionCapacity: number;
  readonly sourceReferenceCapacity: number;
  readonly surfaceDirectoryCapacity: number;
  readonly worldRayBatchCapacity: number;
  readonly screenRayBatchCapacity: number;
  readonly surfaceUpdatesPerFrame: number;
  readonly maxWorldBytes: number;
  readonly maxViewBytes: number;
  readonly maxOwnerBytes: number;
  readonly sourceReservationBytes: number;
  readonly diagnostics: boolean;
}

export const GI_V3_PROFILE = Object.freeze({
  brickEdge: 8,
  probeSpacing: 16,
  probeRaysPerAxis: 6,
  sphericalHarmonicCoefficients: 9,
  worldGatherRays: 3,
  spatialFilterSteps: Object.freeze([1, 2]),
  geometryCut: "exact-source",
  traversal: "occupancy-dda-with-exact-intervals",
  radianceUpdate: "previous-read-candidate-write",
  historySignal: "diffuse-outgoing-scene-linear"
} as const);

export const GI_V3_DEFAULTS: GiV3Settings = Object.freeze({
  enabled: false,
  baseVoxelSize: 0.2,
  levels: 5,
  logicalBricksPerAxis: 12,
  brickCapacity: 4096,
  pendingBrickCapacity: 64,
  exceptionCapacity: 1048576,
  sourceReferenceCapacity: 4194304,
  surfaceDirectoryCapacity: 1048576,
  worldRayBatchCapacity: 32768,
  screenRayBatchCapacity: 65536,
  surfaceUpdatesPerFrame: 8192,
  maxWorldBytes: 1152 * 1024 ** 2,
  maxViewBytes: 1024 * 1024 ** 2,
  maxOwnerBytes: 3328 * 1024 ** 2,
  sourceReservationBytes: 128 * 1024 ** 2,
  diagnostics: false
});

/** Conservative source-AABB study profile, not measured resident occupancy.
 * Four fixed exception banks; no geometry or ray quality is reduced. */
export const GI_V3_SPONZA_PLANNING = Object.freeze({
  exceptionCapacity: 4194304,
  maxWorldBytes: 1792 * 1024 ** 2,
  maxOwnerBytes: 3840 * 1024 ** 2
} satisfies Partial<GiV3Settings>);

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
    } else if (key === "baseVoxelSize") {
      if (!Number.isFinite(Math.fround(value[key])) || value[key] <= 0 || Math.fround(value[key]) === 0) {
        throw new RangeError("GI V3 baseVoxelSize must be positive finite f32");
      }
    } else if (!Number.isSafeInteger(value[key]) || value[key] < 1) {
      throw new RangeError(`GI V3 ${key} must be a positive safe integer`);
    }
  }
  if (value.levels > 16 || value.logicalBricksPerAxis < 2 || value.logicalBricksPerAxis > 256) {
    throw new RangeError("GI V3 clipmap dimensions exceed the planning domain");
  }
  if (value.pendingBrickCapacity > value.brickCapacity || value.maxOwnerBytes < value.maxWorldBytes ||
      value.maxOwnerBytes < value.maxViewBytes) {
    throw new RangeError("GI V3 pending/owner capacities are inconsistent");
  }
  return Object.freeze(value);
}
