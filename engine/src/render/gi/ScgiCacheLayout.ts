import { SCGI_ABI } from "./ScgiAbi.js";

/** Cache-private scratch. Counts are profile capacities, never output pixels.
 * Every scan has a portable hierarchical implementation without inter-group
 * polling. Parent sums are a separate dispatch's input. */
export const SCGI_CACHE_WORKGROUP_SIZE = 128;
export const SCGI_CACHE_DIRTY_CAPACITY = 32;
/** Word offsets in the GPU cacheControl product; optional diagnostics may
 * inspect this buffer after completion without driving production work. */
export const SCGI_CACHE_COUNTER = Object.freeze({
  receiverDomain: 0,
  currentDemand: 1,
  live: 2,
  free: 3,
  winners: 4,
  capacityOverflow: 5,
  conflict: 6,
  deferredReceivers: 7,
  fault: 9,
  unsupported: 10,
  allocated: 11,
  selected: 28,
  refreshed: 29,
  replaced: 30,
  rank1Touch: 31,
  rank1Allocated: 32,
  oldestUpdateAge: 33,
  touchedClearCells: 34,
  seedRepresentatives: 35,
  relocatedRepresentatives: 36
});

export function scgiCacheScratchParts(
  patches: number,
  requests: number,
  bounceRequests: number
): readonly (readonly [string, number, number])[] {
  const parts: [string, number, number][] = [
    ["cacheSettings", 64, 4],
    ["cacheRequestCells", requests + bounceRequests, 4],
    ["cacheActive", patches, 4],
    ["cachePriorityLists", patches * 4, 4],
    ["bounceRequests", bounceRequests, SCGI_ABI.request.stride],
    ["cacheDirtyRegions", SCGI_CACHE_DIRTY_CAPACITY, 32],
    ["cacheControl", 64, 4]
  ];
  for (const [name, capacity, lanes] of scgiCacheScanDomains(patches, requests + bounceRequests)) {
    let count = capacity;
    let level = 0;
    for (;;) {
      parts.push([`${name}Flags${level}`, count, lanes * 4], [`${name}Prefix${level}`, count, lanes * 4]);
      if (count <= SCGI_CACHE_WORKGROUP_SIZE) {
        break;
      }
      count = Math.ceil(count / SCGI_CACHE_WORKGROUP_SIZE);
      level++;
    }
  }
  return parts;
}

export function scgiCacheScanDomains(
  patches: number,
  requests: number
): readonly (readonly [string, number, number])[] {
  return [
    ["cacheSlots", patches, 4],
    ["cacheWinner", requests, 1]
  ];
}
