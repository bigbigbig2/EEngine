import type { ScreenSpaceReflectionsSettings } from "../../engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts";

/** Shared by the reflection gallery and Dungeon; engine-wide defaults are unchanged. */
export const SSSR_KITCHEN_PRESET: Readonly<ScreenSpaceReflectionsSettings> = Object.freeze({
  enabled: true,
  reflectionResolution: "low-rate",
  maxRoughness: 0.6,
  roughnessFadeEnd: 0.55,
  strength: 1,
  thicknessMeters: 0.02,
  metersPerWorldUnit: 1,
  temporalStability: 0.7
});

export const SSSR_V6_PERFORMANCE_PRESET: Readonly<ScreenSpaceReflectionsSettings> = Object.freeze({
  ...SSSR_KITCHEN_PRESET,
  reflectionResolution: "quarter-rate"
});
