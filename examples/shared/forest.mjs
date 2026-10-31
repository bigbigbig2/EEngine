/** Deterministic placements, shared by the interactive example and 100k GPU oracle. */
export function forestRegionTransforms(region, count = 10_000) {
  if (!Number.isSafeInteger(region) || region < 0 || !Number.isSafeInteger(count) || count < 1) {
    throw new RangeError("Forest region/count must be nonnegative/positive safe integers");
  }
  const transforms = new Float32Array(count * 16);
  for (let i = 0; i < count; i++) {
    const at = i * 16;
    transforms[at] = transforms[at + 5] = transforms[at + 10] = transforms[at + 15] = 1;
    transforms[at + 12] = region * 200 + (i % 100);
    transforms[at + 14] = Math.floor(i / 100);
  }
  return transforms;
}
