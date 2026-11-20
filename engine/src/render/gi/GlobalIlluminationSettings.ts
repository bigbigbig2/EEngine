/** Public GI settings (scheme S). `performance` is the default and the only
 * profile measured for production; `quality` exists for comparison only. */
export type GlobalIlluminationProfile = "performance" | "quality";

export interface GlobalIlluminationSettings {
  readonly enabled: boolean;
  readonly profile: GlobalIlluminationProfile;
}

export const GLOBAL_ILLUMINATION_DEFAULTS: GlobalIlluminationSettings = Object.freeze({
  enabled: false,
  profile: "performance"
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
  return Object.freeze(value);
}
