import type { ScgiAllocationProfile } from "./ScgiCapacity.js";

/** Conservative memberships include the two-cell receiver halo. Lists have no
 * fixed per-cell tail: every admitted surfel contributes all of its cells. */
export function scgiInfluenceLayout(profile: ScgiAllocationProfile) {
  const resolution = profile.resolution + 4;
  const cells = resolution ** 3 * profile.cascades;
  const tiers = profile.spatialRadius === 1 ? 1 : 2;
  const narrowCapacity = profile.patches * 27;
  const wideCapacity = tiers === 1 ? 0 : profile.patches * 125;
  if (!Number.isSafeInteger(wideCapacity) || wideCapacity > 0xffffffff) {
    throw new RangeError("SCGI complete influence memberships exceed the u32 address domain");
  }
  const parts: readonly (readonly [string, number, number])[] = [
    ["control", 16, 4],
    ["counts", cells * tiers, 4],
    ["offsets", cells * tiers, 4],
    ["cursors", cells * tiers, 4],
    ["narrow", narrowCapacity, 4],
    ["wide", wideCapacity, 4],
    ["filterSettings", 24, 4]
  ];
  return { resolution, cells, tiers, narrowCapacity, wideCapacity, parts };
}
