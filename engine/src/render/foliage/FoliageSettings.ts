/** Coverage sampling changes only the main raster view. Cached VSM pages and
 * point queries retain their stable object-space profile. Changing these
 * immutable renderer settings requires a new renderer/history generation. */
export interface FoliageSettings {
  readonly sampling: "stable" | "stratified" | "fast";
  /** Local FSR extension for partially covered hashed foliage clusters. */
  readonly historyProtection: boolean;
}

export function foliageSettings(input: Partial<FoliageSettings> = {}): Readonly<FoliageSettings> {
  const sampling = input.sampling ?? "stratified";
  const historyProtection = input.historyProtection ?? true;
  if (!["stable", "stratified", "fast"].includes(sampling) || typeof historyProtection !== "boolean") {
    throw new RangeError("Unknown foliage sampling or history protection profile");
  }
  return Object.freeze({ sampling, historyProtection });
}
