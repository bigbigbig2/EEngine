/** Public GI settings (scheme S). `performance` is the default and the only
 * profile measured for production; `quality` exists for comparison only. */
export type GlobalIlluminationProfile = "performance" | "quality";

export interface GlobalIlluminationSettings {
  readonly enabled: boolean;
  readonly profile: GlobalIlluminationProfile;
  /** 0..1 weight of screen AO (XeGTAO, multi-bounce) applied on top of GI
   * diffuse, restoring contact occlusion finer than the GI voxels / probe
   * spacing (cf. Lumen short-range AO). 0 = GI diffuse uses no screen AO.
   * Screen AO already overlaps GI's own occlusion beyond ~a voxel, so full
   * weight with a large AO radius double-darkens; a radius near the voxel
   * scale is the aligned configuration. Shading-only: never rebuilds GI. */
  readonly contactOcclusion: number;
}

export const GLOBAL_ILLUMINATION_DEFAULTS: GlobalIlluminationSettings = Object.freeze({
  enabled: false,
  profile: "performance",
  contactOcclusion: 0.5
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
  return Object.freeze(value);
}
