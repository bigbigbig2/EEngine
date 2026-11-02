import type { ScgiFilterSettings } from "./ScgiFilter.js";

/** Runtime quality controls. Capacities select a complete working set; no
 * device-memory-size guess silently changes geometry or material coverage. */
export interface SurfaceCacheGiSettings {
  readonly enabled: boolean;
  /** Diffuse GI field divisor, independently of full-rate Native material shading. */
  readonly screenDivisor: 2 | 4;
  readonly resolution: number;
  readonly cascades: number;
  readonly patches: number;
  /** all-active admits K updates; bounded explicitly limits work to updates. */
  readonly updateMode: "all-active" | "bounded";
  readonly updates: number;
  readonly requests: number;
  readonly bounceRequests: number;
  readonly voxelSize: number;
  /** Null follows the real view camera; an explicit world point keeps an orbit
   * study's bounded cache around its subject. Does not change shading/motion.
   * Copied immutably by surfaceCacheGiSettings; changes scroll, not reset, cache. */
  readonly cacheFocus: readonly [number, number, number] | null;
  readonly hemisphereSamples: number;
  /** Physical query slice ceiling; zero selects capacity automatically, not fewer samples. */
  readonly batchRays: number;
  readonly maximumLights: number;
  readonly primitiveCapacity: number;
  readonly queryMaximumBytes: number;
  readonly multiBounce: boolean;
  readonly spatial: boolean;
  /** Finite A1 reconstruction radius in cells; one reduces cross-feature bias. */
  readonly spatialRadius: 1 | 2;
  readonly post: boolean;
  readonly gather: boolean;
  readonly gatherTile: number;
  readonly gatherDirections: number;
  readonly gatherBatchRays: number;
  readonly gatherDistance: number;
  /** Number of submitted frames between expensive Gather transport updates. */
  readonly gatherUpdatePeriod: number;
  readonly gatherFreeze: boolean;
  readonly debug:
    | "off"
    | "irradiance"
    | "confidence"
    | "world-only"
    | "residual"
    | "gather-confidence"
    | "gather-source"
    | "appearance-world-only"
    | "availability";
}

export const SURFACE_CACHE_GI_DEFAULTS: SurfaceCacheGiSettings = Object.freeze({
  enabled: false,
  screenDivisor: 4,
  resolution: 16,
  cascades: 3,
  patches: 16384,
  updateMode: "bounded",
  updates: 2048,
  requests: 4096,
  bounceRequests: 512,
  voxelSize: 0.5,
  cacheFocus: null,
  hemisphereSamples: 2,
  batchRays: 0,
  maximumLights: 4096,
  primitiveCapacity: 16384,
  queryMaximumBytes: 512 * 1024 * 1024,
  multiBounce: true,
  spatial: true,
  spatialRadius: 1,
  post: true,
  gather: false,
  gatherTile: 8,
  gatherDirections: 64,
  gatherBatchRays: 4096,
  gatherDistance: 3,
  gatherUpdatePeriod: 1,
  gatherFreeze: false,
  debug: "off"
});

/** Explicit quality choices, independent of advertised VRAM. Admission still
 * checks every negotiated buffer/binding/work capacity before allocation. */
export const SURFACE_CACHE_GI_PRESETS = Object.freeze({
  balanced: Object.freeze({ ...SURFACE_CACHE_GI_DEFAULTS, enabled: true }),
  quality: Object.freeze({
    ...SURFACE_CACHE_GI_DEFAULTS,
    enabled: true,
    screenDivisor: 2,
    updates: 4096,
    patches: 32768,
    hemisphereSamples: 4,
    batchRays: 0
  }),
  diagnostic: Object.freeze({
    ...SURFACE_CACHE_GI_DEFAULTS,
    enabled: true,
    updateMode: "bounded" as const,
    updates: 128,
    hemisphereSamples: 16
  })
});

export function surfaceCacheGiSettings(
  input: Partial<SurfaceCacheGiSettings>,
  base = SURFACE_CACHE_GI_DEFAULTS
): SurfaceCacheGiSettings {
  const value = { ...base, ...input };
  if (input.updates === undefined && input.patches !== undefined) {
    value.updates = Math.min(base.updates, value.patches);
  }
  if (value.screenDivisor !== 2 && value.screenDivisor !== 4) {
    throw new RangeError("SCGI screen divisor must select the half or quarter quality domain");
  }
  if (value.spatialRadius !== 1 && value.spatialRadius !== 2) {
    throw new RangeError("SCGI spatial radius must select one or two cells");
  }
  for (const key of ["enabled", "multiBounce", "spatial", "post", "gather", "gatherFreeze"] as const) {
    if (typeof value[key] !== "boolean") {
      throw new TypeError(`SCGI ${key} must be boolean`);
    }
  }
  for (const key of [
    "resolution",
    "cascades",
    "patches",
    "updates",
    "requests",
    "bounceRequests",
    "hemisphereSamples",
    "maximumLights",
    "primitiveCapacity",
    "queryMaximumBytes",
    "gatherTile",
    "gatherDirections",
    "gatherBatchRays",
    "gatherUpdatePeriod"
  ] as const) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 1 || value[key] > 0xfffffffd) {
      throw new RangeError(`SCGI ${key} must be a positive bounded integer`);
    }
  }
  if (!Number.isSafeInteger(value.batchRays) || value.batchRays < 0 || value.batchRays > 0xfffffffd) {
    throw new RangeError("SCGI batchRays must be zero (automatic) or a positive bounded ceiling");
  }
  if (
    value.cascades > 4 ||
    !["all-active", "bounded"].includes(value.updateMode) ||
    value.updates > value.patches ||
    !Number.isFinite(Math.fround(value.voxelSize)) ||
    value.voxelSize <= 0 ||
    value.gatherTile < 4 ||
    value.gatherTile % 2 !== 0 ||
    value.gatherDirections > 256 ||
    value.gatherBatchRays < value.gatherDirections ||
    value.gatherUpdatePeriod > 16 ||
    !Number.isFinite(Math.fround(value.gatherDistance)) ||
    value.gatherDistance <= 0 ||
    ![
      "off",
      "irradiance",
      "confidence",
      "world-only",
      "residual",
      "gather-confidence",
      "gather-source",
      "appearance-world-only",
      "availability"
    ].includes(value.debug)
  ) {
    throw new RangeError("Invalid SCGI quality/representation settings");
  }
  if (value.cacheFocus !== null) {
    const focus = value.cacheFocus;
    if (
      !Array.isArray(focus) ||
      focus.length !== 3 ||
      [0, 1, 2].some((axis) => typeof focus[axis] !== "number" || !Number.isFinite(Math.fround(focus[axis]!)))
    ) {
      throw new RangeError("SCGI cache focus must be null or a finite world position");
    }
    value.cacheFocus = Object.freeze([focus[0], focus[1], focus[2]]) as readonly [number, number, number];
  }
  return Object.freeze(value);
}

export function surfaceCacheGiFilter(
  settings: SurfaceCacheGiSettings,
  frame: number,
  geometryEpoch: number
): ScgiFilterSettings {
  return {
    frame,
    geometryEpoch,
    filterEpoch: 7,
    spatial: settings.spatial,
    post: settings.post,
    spatialRadius: settings.spatialRadius,
    normalCosine: 0.9,
    planeDistanceScale: 0.02,
    shortHysteresis: 0.85,
    longHysteresis: 0.97,
    driftScale: 0.25,
    maximumAge: 120,
    invalidDecay: 0.8,
    revisionDecay: 0.5
  };
}

/** Exact admitted update capacity. all-active never silently clamps to a CPU
 * budget; allocations and all ray-window arithmetic use this same capacity. */
export function surfaceCacheGiUpdateCapacity(settings: SurfaceCacheGiSettings): number {
  return settings.updateMode === "all-active" ? settings.patches : settings.updates;
}
