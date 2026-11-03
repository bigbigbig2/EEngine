/** Per-View persistent diffuse cache. Capacity/cascades changes retire the old
 * working set after its last GPU fence. Unsupported device limits/material
 * inputs fail explicitly; enabling GI can prepare pipelines asynchronously.
 * Diagnostics add optional counters, never current-frame CPU work control. */
export interface SurfelGiSettings {
  readonly enabled: boolean;
  readonly capacity: number;
  readonly cascades: number;
  readonly baseSamples: number;
  readonly guiding: boolean;
  readonly guidingStrength: number;
  readonly radialDepth: boolean;
  readonly diagnostics: boolean;
  readonly multiBounce: boolean;
  readonly environmentScale: number;
  readonly directScale: number;
  readonly indirectScale: number;
  readonly albedoBoost: number;
  readonly debug: SurfelGiDebugView;
}

export const SURFEL_GI_DEBUG_VIEWS = [
  "off",
  "irradiance",
  "availability",
  "positions",
  "normals",
  "radius",
  "age",
  "variance",
  "inconsistency",
  "guiding",
  "radial-depth",
  "visibility",
  "rejected",
  "grid-cascades",
  "resolve-weight",
  "resolve-count",
  "guiding-atlas",
  "radial-atlas"
] as const;
export type SurfelGiDebugView = (typeof SURFEL_GI_DEBUG_VIEWS)[number];

/** Capacities are explicit working-set choices, not estimates of adapter VRAM.
 * The default preserves donor sampling, guiding, MSME and radial precision. */
export const SURFEL_GI_DEFAULTS: SurfelGiSettings = Object.freeze({
  enabled: false,
  capacity: 32768,
  cascades: 8,
  baseSamples: 4,
  guiding: true,
  guidingStrength: 0.9,
  radialDepth: true,
  diagnostics: false,
  multiBounce: true,
  environmentScale: 1,
  directScale: 1,
  indirectScale: 1,
  albedoBoost: 1,
  debug: "off"
});

export const SURFEL_GI_PRESETS = Object.freeze({
  balanced: Object.freeze({ ...SURFEL_GI_DEFAULTS, enabled: true }),
  quality: Object.freeze({ ...SURFEL_GI_DEFAULTS, enabled: true, capacity: 65536 }),
  donor: Object.freeze({ ...SURFEL_GI_DEFAULTS, enabled: true, capacity: 262144 })
});

export function surfelGiSettings(
  patch: Partial<SurfelGiSettings> = {},
  previous = SURFEL_GI_DEFAULTS
): SurfelGiSettings {
  for (const name of Object.keys(patch)) {
    if (!(name in SURFEL_GI_DEFAULTS)) throw new RangeError(`Unknown Surfel GI setting '${name}'`);
  }
  const value = { ...previous, ...patch };
  for (const [name, minimum, maximum] of [
    ["capacity", 1, 262144],
    ["cascades", 1, 8],
    ["baseSamples", 1, 32]
  ] as const) {
    if (!Number.isInteger(value[name]) || value[name] < minimum || value[name] > maximum) {
      throw new RangeError(`Surfel GI ${name} must be in [${minimum}, ${maximum}]`);
    }
  }
  for (const name of ["environmentScale", "directScale", "indirectScale", "albedoBoost"] as const) {
    if (!Number.isFinite(Math.fround(value[name])) || value[name] < 0)
      throw new RangeError(`Surfel GI ${name} must be finite and nonnegative`);
  }
  if (!Number.isFinite(value.guidingStrength) || value.guidingStrength < 0 || value.guidingStrength > 0.9)
    throw new RangeError("Guiding strength must be in [0, .9]");
  for (const name of ["enabled", "guiding", "radialDepth", "multiBounce", "diagnostics"] as const) {
    if (typeof value[name] !== "boolean") throw new RangeError(`Surfel GI ${name} must be boolean`);
  }
  if (!(SURFEL_GI_DEBUG_VIEWS as readonly string[]).includes(value.debug))
    throw new RangeError("Unknown Surfel GI debug view");
  return Object.freeze(value);
}
