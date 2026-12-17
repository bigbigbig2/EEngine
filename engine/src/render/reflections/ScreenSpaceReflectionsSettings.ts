export type ScreenSpaceReflectionResolution = "quarter-rate" | "low-rate" | "full-rate";

export function screenSpaceReflectionRate(resolution: ScreenSpaceReflectionResolution): 1 | 2 | 4 {
  switch (resolution) {
    case "full-rate":
      return 1;
    case "low-rate":
      return 2;
    case "quarter-rate":
      return 4;
    default:
      throw new RangeError("Reflections require quarter-rate, low-rate or full-rate resolution");
  }
}

/** Fixed-rate opaque reflections. Quarter-rate and low-rate divide both axes by four and two respectively. Allocation failure throws without changing rate. Settings are device independent; changes
 * are applied to a submitted frame atomically. Invalid patches throw and leave
 * the caller's immutable snapshot intact. The effective roughness ceiling is the
 * minimum of maxRoughness and roughnessFadeEnd. The final 9/11 to 1 of that
 * perceptual range blends the SSR correction back to the original IBL.
 * Cost scales with eligible ray/tile work. */
export interface ScreenSpaceReflectionsSettings {
  readonly enabled: boolean;
  readonly strength: number;
  readonly reflectionResolution: ScreenSpaceReflectionResolution;
  readonly maxRoughness: number;
  readonly roughnessFadeEnd: number;
  readonly thicknessMeters: number;
  readonly metersPerWorldUnit: number;
  readonly temporalStability: number;
}

export const SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS: Readonly<ScreenSpaceReflectionsSettings> =
  Object.freeze({
    enabled: false,
    strength: 1,
    reflectionResolution: "low-rate",
    maxRoughness: 0.55,
    roughnessFadeEnd: 0.6,
    thicknessMeters: 0.015,
    metersPerWorldUnit: 1,
    temporalStability: 0.7
  });

/**
 * M4 adaptive reflection resolution policy:
 *  - Eliminates nested 0.5x downscale whenever `renderScale < 1.0` (`internal < output`), preventing
 *    `0.67x -> 643x362 (0.33x)` reflection aliasing/flicker while staying <= 18 MiB VRAM.
 *  - At native `1.0x` (`internal == output`), promotes default `"low-rate"` to `"full-rate"` (native output &
 *    history resolution fed by 2x2 interleaved tracing, <= 31.5 MiB VRAM) when the memory ceiling allows >= 32 MiB,
 *    and stays compact `"low-rate"` (<= 19.5 MiB) on 4 GB GPUs (<= 24 MiB ceiling).
 *  - When `revertFullRate` (`revert.m4-full-rate-res`) is true, preserves legacy nested `requested` resolution.
 */
export function resolveAdaptiveReflectionResolution(
  requested: ScreenSpaceReflectionResolution,
  internalWidth: number,
  internalHeight: number,
  outputWidth: number,
  outputHeight: number,
  memoryMaxBytes?: number,
  revertFullRate = false
): ScreenSpaceReflectionResolution {
  if (revertFullRate || requested === "quarter-rate") {
    return requested;
  }
  const subNative = internalWidth < outputWidth || internalHeight < outputHeight;
  if (subNative) {
    return "full-rate";
  }
  if (requested === "low-rate") {
    const budget = memoryMaxBytes ?? 384 * 1024 * 1024;
    if (budget >= 32 * 1024 * 1024) {
      return "full-rate";
    }
  }
  return requested;
}

const MIN_NORMAL_F32 = 2 ** -126;

export function resolveScreenSpaceReflectionsSettings(
  current: ScreenSpaceReflectionsSettings,
  patch: Partial<ScreenSpaceReflectionsSettings>
): Readonly<ScreenSpaceReflectionsSettings> {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS, key)) {
      throw new RangeError(`Unknown screen-space reflection setting '${key}'`);
    }
  }
  const next = { ...current, ...patch };
  if (typeof next.enabled !== "boolean") {
    throw new RangeError("Reflections require boolean enabled");
  }
  screenSpaceReflectionRate(next.reflectionResolution);
  for (const name of ["strength", "temporalStability"] as const) {
    if (!Number.isFinite(next[name]) || next[name] < 0 || next[name] > 1) {
      throw new RangeError(`Reflections ${name} must be finite in [0, 1]`);
    }
  }
  for (const name of ["maxRoughness", "roughnessFadeEnd", "thicknessMeters", "metersPerWorldUnit"] as const) {
    if (
      !Number.isFinite(next[name]) ||
      Math.fround(next[name]) < MIN_NORMAL_F32 ||
      !Number.isFinite(Math.fround(next[name]))
    ) {
      throw new RangeError(`Reflections ${name} must be positive finite f32`);
    }
  }
  if (next.maxRoughness > 1 || next.roughnessFadeEnd > 1) {
    throw new RangeError("Reflections roughness limits must be in (0, 1]");
  }
  const thickness = Math.fround(next.thicknessMeters / next.metersPerWorldUnit);
  const alpha = screenSpaceReflectionsMaxAlpha(next);
  if (!Number.isFinite(thickness) || thickness < MIN_NORMAL_F32 || alpha < MIN_NORMAL_F32) {
    throw new RangeError("Reflections derived thickness/roughness exceed f32 capacity");
  }
  return Object.keys(next).every(
    (key) =>
      next[key as keyof ScreenSpaceReflectionsSettings] ===
      current[key as keyof ScreenSpaceReflectionsSettings]
  )
    ? current
    : Object.freeze(next);
}

export function screenSpaceReflectionsMaxAlpha(settings: ScreenSpaceReflectionsSettings): number {
  return Math.fround(Math.min(settings.maxRoughness, settings.roughnessFadeEnd) ** 2);
}

/** Strength is a final color correction, independent of the accumulated signal. */
export function screenSpaceReflectionsHistoryKey(settings: ScreenSpaceReflectionsSettings): string {
  return JSON.stringify([
    settings.reflectionResolution,
    screenSpaceReflectionsMaxAlpha(settings),
    Math.fround(settings.thicknessMeters / settings.metersPerWorldUnit),
    Math.fround(settings.metersPerWorldUnit),
    Math.fround(settings.temporalStability)
  ]);
}
