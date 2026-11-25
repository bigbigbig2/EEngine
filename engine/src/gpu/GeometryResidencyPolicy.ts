import type { GeometryPageDemandV1 } from "./GeometryPageDemandAbiV1.js";

export interface GeometryResidencyBid {
  readonly category: number;
  readonly priority: number;
}

export function geometryResidencyBid(demand: GeometryPageDemandV1): GeometryResidencyBid {
  return {
    category: demand.currentViewMissing ? 3 : demand.shadow || demand.query ? 2 : demand.predictive ? 0 : 1,
    priority: Math.max(1, demand.priority)
  };
}

export interface GeometryReplacementCandidate extends GeometryResidencyBid {
  readonly pageId: number;
  readonly productGeneration: number;
  readonly bytes: number;
  readonly keepScore: number;
}

/**
 * Free-capacity headroom for a full pool. Selects only stale/no-use pages
 * (category 0 and the zero-priority sentinel; a live predictive receipt has a
 * nonzero bid) with the lowest keep score per byte, until `targetBytes` or
 * `maxPages` is reached. It needs no paid exact plan and may run while earlier
 * retirements are still pending: the caller subtracts pending bytes from the
 * target, so pending capacity is never counted twice.
 */
export function selectGeometryUnusedHeadroom<T extends GeometryReplacementCandidate>(
  candidates: readonly T[],
  targetBytes: number,
  maxPages: number
): readonly T[] {
  if (targetBytes <= 0 || maxPages <= 0) {
    return [];
  }
  const unused: T[] = [];
  for (const page of candidates) {
    if (page.category === 0 && page.priority === 0) {
      unused.push(page);
    }
  }
  unused.sort((left, right) => left.keepScore / left.bytes - right.keepScore / right.bytes ||
    left.productGeneration - right.productGeneration || left.pageId - right.pageId);
  const result: T[] = [];
  let bytes = 0;
  for (const page of unused) {
    if (bytes >= targetBytes || result.length >= maxPages) {
      break;
    }
    result.push(page);
    bytes += page.bytes;
  }
  return result;
}

/** Reference: Solstice find_outbid's 2x hysteresis and predictive exclusion.
 * Local adaptation: one bid funds the sum of same-class victims, and a
 * pressure-only allocator preview must prove the complete variable-size fit.
 * No candidate is retired if even the whole affordable set cannot admit it. */
export function planGeometryReplacement<T extends GeometryReplacementCandidate>(
  incoming: GeometryResidencyBid,
  candidates: readonly T[],
  fitsAfterRetiring: (pages: readonly T[]) => boolean
): readonly T[] | undefined {
  if (fitsAfterRetiring([])) {
    return [];
  }
  const ranked: T[] = [];
  for (const candidate of candidates) {
    if (candidate.category > incoming.category ||
        (candidate.category === incoming.category && candidate.category > 0 && candidate.priority * 2 > incoming.priority)) {
      continue;
    }
    ranked.push(candidate);
  }
  ranked.sort((left, right) =>
    left.category - right.category ||
    left.priority - right.priority ||
    left.keepScore / left.bytes - right.keepScore / right.bytes ||
    left.productGeneration - right.productGeneration || left.pageId - right.pageId
  );
  let spent = 0;
  let affordable = 0;
  for (const candidate of ranked) {
    if (candidate.category > incoming.category) {
      break;
    }
    if (candidate.category > 0) {
      // Predictive work may reclaim unwanted pages, never outbid a live view.
      if (incoming.category === 0) {
        break;
      }
      if (candidate.category === incoming.category) {
        spent += candidate.priority;
        if (spent * 2 > incoming.priority) {
          break;
        }
      }
    }
    affordable++;
  }
  if (affordable === 0) {
    return undefined;
  }
  // Most pressure requests need only a handful of leaves. Probe outward from
  // one victim instead of copying/testing all residents before a tiny fit.
  let failed = 0;
  let upper = 1;
  while (!fitsAfterRetiring(ranked.slice(0, upper))) {
    if (upper === affordable) {
      return undefined;
    }
    failed = upper;
    upper = Math.min(affordable, upper * 2);
  }
  let lower = failed + 1;
  while (lower < upper) {
    const count = Math.floor((lower + upper) / 2);
    if (fitsAfterRetiring(ranked.slice(0, count))) {
      upper = count;
    } else {
      lower = count + 1;
    }
  }
  return ranked.slice(0, lower);
}
