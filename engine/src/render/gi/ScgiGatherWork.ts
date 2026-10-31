/** One GPU-owned request publication. All offsets are u32 words. Requests use
 * half-pixel identity; Native additionally checks the exact full source pixel.
 * Request lookup is (ticket + 1, exact sourcePixel + 1), 8B per half pixel.
 * Direction mapping is (half pixel + 1, distance), 8B.
 * Header: unique, current shadow count, fault, Native writes; words4..6 source
 * dispatch, 8..10 shadow dispatch, 11 validated directions, 12 missing rays,
 * 13 reused visibility; 16 active probes, 17 batch rays, 18 batch probes,
 * 20..22 ray dispatch, 24..26 probe dispatch, 28 compact overflow.
 * Counts are bounded by admitted Q/light inventory.
 * Preparation is diffuse/instance flags, base radiance/valid, normal/sun visibility;
 * diffuse includes the camera-dependent coat underlayer, 48B per unique source.
 * No accepted-hit geometry survives the pre/post boundary. */
export const SCGI_GATHER_PREPARATION_BYTES = 48;

export function planScgiGatherWork(halfPixels: number, directions: number, batch: number, probes: number) {
  const capacity = Math.min(halfPixels, directions);
  const bits = 32;
  const requests = bits + Math.ceil(halfPixels / 32);
  const ids = requests + halfPixels * 2;
  const preparation = ids + capacity;
  const mapping = preparation + capacity * (SCGI_GATHER_PREPARATION_BYTES / 4);
  const shadow = mapping + directions * 2;
  const activeProbes = shadow + batch;
  return Object.freeze({
    capacity,
    bits,
    requests,
    ids,
    preparation,
    mapping,
    shadow,
    activeProbes,
    bytes: (activeProbes + probes) * 4,
    countByteOffset: 4,
    indirectByteOffset: 32
  });
}
