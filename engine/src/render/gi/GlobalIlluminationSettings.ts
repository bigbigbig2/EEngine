import type { ScreenSpaceReflectionsSettings } from "../reflections/ScreenSpaceReflectionsSettings.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";

/** Public GI settings (scheme S). `performance` is the default and the only
 * profile measured for production; `quality` exists for comparison only. */
export type GlobalIlluminationProfile = "performance" | "quality";

/** Distance band (metres) where GI-coupled Short-Range AO smoothly widens back to the
 * user's full XeGTAO radius for far direct-light micro-shadowing once sub-voxel 0.35 m
 * crevices subside below 1 px. (M2 C3 removed the separate 34..40 m GI diffuse far fade.) */
export const GI_SHORT_RANGE_AO_FAR_START_METERS = 24;
export const GI_SHORT_RANGE_AO_FAR_END_METERS = 31;

export interface GlobalIlluminationSettings {
  readonly enabled: boolean;
  readonly profile: GlobalIlluminationProfile;
  /** 0..1 opt-in weight of short-range screen AO (XeGTAO) combined via `min(mat_occ, ...)`
   * with authored material AO on GI diffuse. M2 C1 default = 0: GI screen + World SDF rays
   * already resolve macroscopic and contact occlusion, so GI replaces SSAO directly without
   * double-darkening corners or normal-mapped walls. Shading-only: never rebuilds GI. */
  readonly contactOcclusion: number;
  /** Near-field XeGTAO radius ceiling (metres) while GI is active (0.35 m sub-probe / sub-voxel
   * micro-crevice ceiling, architecture review §3.3 Q7/Q11; previously 1.2 m exceeded the 1.0 m
   * default AO radius and never narrowed). Beyond 24..31 m XeGTAO widens back to the user's
   * full radius. 0 disables narrowing. */
  readonly shortRangeAoRadiusMeters: number;
  /** Active SSSR perceptual roughness ceiling while GI is active (0.35 default).
   * Surfaces rougher than this skip noisy redundant SSSR screen tracing and
   * transition smoothly into GI octahedral/SH-L1 specular. 0 disables capping. */
  readonly sssrMaxRoughness: number;
}

export const GLOBAL_ILLUMINATION_DEFAULTS: GlobalIlluminationSettings = Object.freeze({
  enabled: false,
  profile: "performance",
  contactOcclusion: 0,
  shortRangeAoRadiusMeters: 0.35,
  sssrMaxRoughness: 0.35
});

export function globalIlluminationSettings(
  patch: Partial<GlobalIlluminationSettings> = {},
  base: GlobalIlluminationSettings = GLOBAL_ILLUMINATION_DEFAULTS
): GlobalIlluminationSettings {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(GLOBAL_ILLUMINATION_DEFAULTS, key)) {
      throw new RangeError(`Unknown global illumination setting '${key}'`);
    }
  }
  const value = { ...base, ...patch };
  if (typeof value.enabled !== "boolean") {
    throw new RangeError("globalIllumination.enabled must be boolean");
  }
  if (value.profile !== "performance" && value.profile !== "quality") {
    throw new RangeError("globalIllumination.profile must be 'performance' or 'quality'");
  }
  if (
    typeof value.contactOcclusion !== "number" ||
    !Number.isFinite(value.contactOcclusion) ||
    value.contactOcclusion < 0 ||
    value.contactOcclusion > 1
  ) {
    throw new RangeError("globalIllumination.contactOcclusion must be within [0, 1]");
  }
  if (
    typeof value.shortRangeAoRadiusMeters !== "number" ||
    !Number.isFinite(value.shortRangeAoRadiusMeters) ||
    value.shortRangeAoRadiusMeters < 0
  ) {
    throw new RangeError("globalIllumination.shortRangeAoRadiusMeters must be finite >= 0");
  }
  if (
    typeof value.sssrMaxRoughness !== "number" ||
    !Number.isFinite(value.sssrMaxRoughness) ||
    value.sssrMaxRoughness < 0 ||
    value.sssrMaxRoughness > 1
  ) {
    throw new RangeError("globalIllumination.sssrMaxRoughness must be within [0, 1]");
  }
  return Object.freeze(value);
}

/** Computes effective near/far XeGTAO radii (metres) under active GI Short-Range AO coupling. */
export function giEffectiveAoRadiusMeters(
  userRadiusMeters: number,
  giActive: boolean,
  gi: GlobalIlluminationSettings
): { readonly radiusMeters: number; readonly farRadiusMeters: number } {
  if (
    !giActive ||
    gi.shortRangeAoRadiusMeters <= 0 ||
    userRadiusMeters <= gi.shortRangeAoRadiusMeters
  ) {
    return { radiusMeters: userRadiusMeters, farRadiusMeters: 0 };
  }
  return {
    radiusMeters: gi.shortRangeAoRadiusMeters,
    farRadiusMeters: userRadiusMeters
  };
}

/** Caps SSSR perceptual roughness ceiling when GI is active so rough surfaces route directly
 * to GI directional specular without wasting SSSR tiles/rays. Returns `sssr` unchanged when idle. */
export function giEffectiveSssrSettings(
  sssr: Readonly<ScreenSpaceReflectionsSettings>,
  giActive: boolean,
  gi: GlobalIlluminationSettings
): Readonly<ScreenSpaceReflectionsSettings> {
  if (!giActive || !sssr.enabled || gi.sssrMaxRoughness <= 0) {
    return sssr;
  }
  const effectiveCap = captureAmortizationOff("revert.m4-gi-roughness-cap")
    ? Math.min(gi.sssrMaxRoughness, 0.35)
    : gi.sssrMaxRoughness;
  if (sssr.maxRoughness <= effectiveCap) {
    return sssr;
  }
  return Object.freeze({
    ...sssr,
    maxRoughness: effectiveCap
  });
}
