/** Static rest-coordinate domain shared by raster, shadow and point queries.
 * xyz is the root origin; w is a positive power-of-two reciprocal extent. */
export interface AlphaHashProfile {
  readonly scale: number;
  readonly domain: readonly [number, number, number, number];
  /** Optional asset-authored alpha mip ceiling; RGB filtering is independent. */
  readonly maxLod?: number;
}

export function validateAlphaHash(profile: AlphaHashProfile): void {
  const domain = profile.domain;
  if (
    !Number.isFinite(profile.scale) ||
    Math.fround(profile.scale) <= 0 ||
    domain.length !== 4 ||
    !domain.every(Number.isFinite) ||
    Math.fround(domain[3]) <= 0 ||
    !Number.isInteger(Math.log2(domain[3])) ||
    ![profile.scale, ...domain].every((value) => Number.isFinite(Math.fround(value)))
  ) {
    throw new RangeError("Alpha hash requires a finite positive scale and power-of-two object domain");
  }
  if (profile.maxLod !== undefined &&
      (!Number.isFinite(profile.maxLod) || profile.maxLod < 0 || profile.maxLod > 32)) {
    throw new RangeError("Alpha hash maximum LOD must be finite and in [0, 32]");
  }
}

export function sameAlphaHash(a: AlphaHashProfile | undefined, b: AlphaHashProfile | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.scale === b.scale &&
      (a.maxLod ?? 32) === (b.maxLod ?? 32) &&
      a.domain.every((value, index) => Object.is(value, b.domain[index])))
  );
}
