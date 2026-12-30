import type { GpuSceneChangeEntry, GpuSceneChangesResult } from "../../gpu/GpuScene.js";

/** Sliding window length (in World serials) for dynamic classification (design 搂6.4.1, anchor A8). */
export const GI_DYNAMIC_WINDOW_SERIALS = 60;
/** Transform-patch count within `GI_DYNAMIC_WINDOW_SERIALS` that promotes an instance to dynamic. */
export const GI_DYNAMIC_PATCH_THRESHOLD = 4;
/** Card F5: frames a first-moved static rigid body stays admitted to Plane-2 local OBB/SDF on frame 0
 * before either promoting to `dynamic` (>= 4 patches) or settling back into static SDF bricks. */
export const GI_RECENT_TRANSFORM_TTL_SERIALS = 16;
/** Legacy dirty-box merge cap constant retained for compatibility; active pipeline uses spatial-page bitmask + linear compaction. */
export const GI_DIRTY_BOX_LIMIT = 64;
/** Spatial page edge length in meters for O(1) dirty-page bitmask lookup (matches 3.5 m L1 SDF brick / GiLightGrid page). */
export const GI_DIRTY_PAGE_SPAN_M = 3.5;
/** Number of spatial hash buckets in the GPU dirty-page directory (power of two: 4,096 buckets -> 128 u32 = 512 B L1 bitmask). */
export const GI_DIRTY_PAGE_BUCKETS = 4096;
export const GI_DIRTY_PAGE_BITMASK_WORDS = GI_DIRTY_PAGE_BUCKETS / 32; // 128 u32 = 512 B
/** Linearly compacted exact AABB capacity per serial before per-page 3.5 m bucket coalescing (covers 64+64 and 512+ boxes with 0 merges). */
export const GI_DIRTY_COMPACT_BOX_LIMIT = 1024;
/** Total GPU u32 buffer capacity for `[header(4) | bitmask(128) | bucketMeta(4096) | bucketOffset(4096) | boxes | refs]` (256 KiB). */
export const GI_DIRTY_PAGE_BUFFER_WORDS = 65536;
export const GI_DIRTY_PAGE_BUFFER_BYTES = GI_DIRTY_PAGE_BUFFER_WORDS * 4;
/** Word offset where linearly compacted 8-word (32 B) dirty boxes start inside `gpuWords`. */
export const GI_DIRTY_PAGE_BOXES_WORD_OFFSET = 4 + GI_DIRTY_PAGE_BITMASK_WORDS + GI_DIRTY_PAGE_BUCKETS * 2; // 8324
/** Influence radius outside a dirty box where indirect bounce count is clamped to <= 2 (1 coarse brick = 7 * 0.5 m). */
export const GI_CACHE_INFLUENCE_RADIUS_M = 3.5;
/** Maximum instance slots tracked by the GPU dynamic bitset (matches G3c 2^16 instance limit). */
export const GI_DYNAMIC_MASK_INSTANCES = 65536;
export const GI_DYNAMIC_MASK_WORDS = GI_DYNAMIC_MASK_INSTANCES / 32; // 2048 u32 = 8 KiB

/** 0 = transform/visibility (clear cell key), 1 = material (re-birth material, keep E_ind), 2 = local-light (reset E_loc, clamp E_ind), 3 = sky/environment. */
export const GI_DIRTY_BOX_KIND_TRANSFORM = 0;
export const GI_DIRTY_BOX_KIND_MATERIAL = 1;
export const GI_DIRTY_BOX_KIND_LOCAL_LIGHT = 2;
export const GI_DIRTY_BOX_KIND_SKY = 3;

/** Bitmask encoding of dirty-page invalidation reasons (Card C USGRF): preserves independent transform / material / light / sky bits. */
export const GI_DIRTY_EVENT_TRANSFORM = 1 << 0;
export const GI_DIRTY_EVENT_MATERIAL = 1 << 1;
export const GI_DIRTY_EVENT_LOCAL_LIGHT = 1 << 2;
export const GI_DIRTY_EVENT_SKY = 1 << 3;
export const GI_DIRTY_PAGE_HALO_BIT = 1 << 4;
export const GI_DIRTY_PAGE_SCAN_ALL_BIT = 1 << 5;
/** Smooth continuous local-light motion (e.g. orbiting point light): resets E_loc without hard-wiping E_ind to 0.2. */
export const GI_DIRTY_EVENT_LOCAL_LIGHT_SMOOTH = 1 << 6;
/** Geometry occlusion changed; invalidate transport without deleting static SDF/cache geometry. */
export const GI_DIRTY_EVENT_OCCLUDER_MOTION = 1 << 7;
const GI_DIRTY_EVENT_BOX_BITS =
  GI_DIRTY_EVENT_TRANSFORM |
  GI_DIRTY_EVENT_MATERIAL |
  GI_DIRTY_EVENT_LOCAL_LIGHT |
  GI_DIRTY_EVENT_SKY |
  GI_DIRTY_EVENT_LOCAL_LIGHT_SMOOTH | GI_DIRTY_EVENT_OCCLUDER_MOTION;

export type GiDirtyBoxKind =
  | typeof GI_DIRTY_BOX_KIND_TRANSFORM
  | typeof GI_DIRTY_BOX_KIND_MATERIAL
  | typeof GI_DIRTY_BOX_KIND_LOCAL_LIGHT
  | typeof GI_DIRTY_BOX_KIND_SKY;

export interface GiDirtyBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind: GiDirtyBoxKind;
  readonly influenceRadius: number;
  /** Bitmask of `GI_DIRTY_EVENT_*` preserved across linear compaction; derived from `kind` when omitted. */
  readonly eventMask?: number;
}

export function giDirtyBoxEventMask(box: GiDirtyBox): number {
  if (box.eventMask !== undefined && box.eventMask > 0) {
    return box.eventMask & GI_DIRTY_EVENT_BOX_BITS;
  }
  return box.kind === GI_DIRTY_BOX_KIND_TRANSFORM
    ? GI_DIRTY_EVENT_TRANSFORM
    : box.kind === GI_DIRTY_BOX_KIND_MATERIAL
      ? GI_DIRTY_EVENT_MATERIAL
      : box.kind === GI_DIRTY_BOX_KIND_SKY
        ? GI_DIRTY_EVENT_SKY
        : GI_DIRTY_EVENT_LOCAL_LIGHT;
}

/** Current finite/unbounded physical local source extent for conservative occluder-ray eligibility. */
export interface GiDirtyShadowSource {
  readonly center:readonly [number,number,number];
  readonly radius:number;
  readonly reach:number;
}

export interface GiDynamicStepResult {
  /** True when structural changes or change-log overflow require a full World reset. */
  readonly requiresFullClear: boolean;
  /** True when at least one non-structural patch occurred (needs in-place transform/top-level refresh). */
  readonly needsInPlaceRefresh: boolean;
  /** A real geometry/visibility/material patch can change optical transport, independent of AABB or speed. */
  readonly hasMacroOccluderMotion: boolean;
  /** True when non-small-prop or newly promoted/visibility/material scene motion warrants a global SHaRC burst. */
  readonly hasMacroScaleMotion: boolean;
  /** Bounded dirty world AABBs (<= GI_DIRTY_BOX_LIMIT) for surface-cache local invalidation. */
  readonly dirtyBoxes: readonly GiDirtyBox[];
  /** Card F5: static World SDF dirty AABBs (excludes Plane-2-admitted newBox air so moving bodies
   * never mark clean destination air PAGE_UNKNOWN while living in Plane-2). */
  readonly sdfDirtyBoxes: readonly GiDirtyBox[];
  /** Number of box merges performed this serial when raw dirty boxes exceeded GI_DIRTY_BOX_LIMIT. */
  readonly mergedCount: number;
  /** True when the GPU dynamic bitset changed this serial and must be re-uploaded. */
  readonly maskDirty: boolean;
  /** Card F5: true when the frame-0 recent-transform Plane-2 admission mask changed this serial. */
  readonly recentMaskDirty: boolean;
  /** Current number of instances classified as dynamic. */
  readonly dynamicCount: number;
  /** Card F5: current number of recently transformed instances admitted to Plane-2 on frame 0. */
  readonly recentTransformCount: number;
}

export type GiWorldAabb6 = readonly [number, number, number, number, number, number];

function unionAabb(a: GiWorldAabb6 | null, b: GiWorldAabb6 | null): GiWorldAabb6 | null {
  if (a === null) return b;
  if (b === null) return a;
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.max(a[3], b[3]),
    Math.max(a[4], b[4]),
    Math.max(a[5], b[5]),
  ];
}

function boxCenterDistSq(a: GiDirtyBox, b: GiDirtyBox): number {
  const ax = (a.min[0] + a.max[0]) * 0.5;
  const ay = (a.min[1] + a.max[1]) * 0.5;
  const az = (a.min[2] + a.max[2]) * 0.5;
  const bx = (b.min[0] + b.max[0]) * 0.5;
  const by = (b.min[1] + b.max[1]) * 0.5;
  const bz = (b.min[2] + b.max[2]) * 0.5;
  const dx = ax - bx;
  const dy = ay - by;
  const dz = az - bz;
  return dx * dx + dy * dy + dz * dz;
}

function aabbHalfArea(min0: number, min1: number, min2: number, max0: number, max1: number, max2: number): number {
  const dx = Math.max(0, max0 - min0);
  const dy = Math.max(0, max1 - min1);
  const dz = Math.max(0, max2 - min2);
  return dx * dy + dy * dz + dz * dx;
}

function aabbsIdentical(a: GiWorldAabb6, b: GiWorldAabb6): boolean {
  return (
    a.every((v, i) => v === b[i])
  );
}

function pushSeparateOrSingleBoxes(
  out: GiDirtyBox[],
  oldBox: GiWorldAabb6 | null,
  newBox: GiWorldAabb6 | null,
  kind: GiDirtyBoxKind,
  influenceRadius: number,
  eventOverride?: number
): void {
  const eventMask = eventOverride ?? (
    kind === GI_DIRTY_BOX_KIND_TRANSFORM
      ? GI_DIRTY_EVENT_TRANSFORM
      : kind === GI_DIRTY_BOX_KIND_MATERIAL
        ? GI_DIRTY_EVENT_MATERIAL
        : GI_DIRTY_EVENT_LOCAL_LIGHT);
  if (oldBox !== null && newBox !== null) {
    if (aabbsIdentical(oldBox, newBox)) {
      out.push({
        min: [newBox[0], newBox[1], newBox[2]],
        max: [newBox[3], newBox[4], newBox[5]],
        kind,
        influenceRadius,
        eventMask,
      });
      return;
    }
    // Card C C2: emit old and new AABBs separately so a rigid move across a room never wipes
    // unaffected cells in the swept corridor between `oldBox` and `newBox`.
    out.push(
      {
        min: [oldBox[0], oldBox[1], oldBox[2]],
        max: [oldBox[3], oldBox[4], oldBox[5]],
        kind,
        influenceRadius,
        eventMask,
      },
      {
        min: [newBox[0], newBox[1], newBox[2]],
        max: [newBox[3], newBox[4], newBox[5]],
        kind,
        influenceRadius,
        eventMask,
      }
    );
    return;
  }
  const single = newBox ?? oldBox;
  if (single !== null) {
    out.push({
      min: [single[0], single[1], single[2]],
      max: [single[3], single[4], single[5]],
      kind,
      influenceRadius,
      eventMask,
    });
  }
}

/**
 * Merges a raw dirty-box list down to at most `limit` boxes (anchor A7, Card C C2).
 * Uses surface-area-increase + center-distance cost while preserving 100% geometric containment
 * and the exact union `eventMask` of all merged boxes (never dropping local-light or material semantics).
 */
export function giMergeDirtyBoxes(
  boxes: readonly GiDirtyBox[],
  limit = GI_DIRTY_BOX_LIMIT
): { readonly boxes: GiDirtyBox[]; readonly merges: number } {
  const out: GiDirtyBox[] = boxes.map((b) => ({
    ...b,
    eventMask: giDirtyBoxEventMask(b),
  }));
  let merges = 0;
  while (out.length > limit) {
    let bestI = 0;
    let bestJ = 1;
    let bestScore = Infinity;
    for (let i = 0; i < out.length; i++) {
      const a = out[i]!;
      const areaA = aabbHalfArea(a.min[0], a.min[1], a.min[2], a.max[0], a.max[1], a.max[2]);
      const maskA = giDirtyBoxEventMask(a);
      for (let j = i + 1; j < out.length; j++) {
        const b = out[j]!;
        const areaB = aabbHalfArea(b.min[0], b.min[1], b.min[2], b.max[0], b.max[1], b.max[2]);
        const uArea = aabbHalfArea(
          Math.min(a.min[0], b.min[0]),
          Math.min(a.min[1], b.min[1]),
          Math.min(a.min[2], b.min[2]),
          Math.max(a.max[0], b.max[0]),
          Math.max(a.max[1], b.max[1]),
          Math.max(a.max[2], b.max[2])
        );
        const maskB = giDirtyBoxEventMask(b);
        // Prefer merging same-eventMask pairs first so TRANSFORM (which clears cells) avoids absorbing
        // distant LOCAL_LIGHT / MATERIAL boxes until same-kind reduction is exhausted.
        const sameMaskPenalty = maskA === maskB ? 0 : 1e6;
        const areaIncrease = Math.max(0, uArea - (areaA + areaB));
        const score = sameMaskPenalty + areaIncrease + 0.25 * boxCenterDistSq(a, b);
        if (score < bestScore) {
          bestScore = score;
          bestI = i;
          bestJ = j;
        }
      }
    }
    const a = out[bestI]!;
    const b = out[bestJ]!;
    const eventMask = giDirtyBoxEventMask(a) | giDirtyBoxEventMask(b);
    const kind: GiDirtyBoxKind =
      (eventMask & GI_DIRTY_EVENT_TRANSFORM) !== 0
        ? GI_DIRTY_BOX_KIND_TRANSFORM
        : (eventMask & GI_DIRTY_EVENT_MATERIAL) !== 0
          ? GI_DIRTY_BOX_KIND_MATERIAL
          : GI_DIRTY_BOX_KIND_LOCAL_LIGHT;
    out[bestI] = {
      min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
      max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
      kind,
      influenceRadius: Math.max(a.influenceRadius, b.influenceRadius),
      eventMask,
    };
    out.splice(bestJ, 1);
    merges++;
  }
  return { boxes: out, merges };
}

function mix32(input: number): number {
  let x = input >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x >>> 0;
}

/** Deterministic spatial-page bucket hash matching WGSL `gi_dirty_page_bucket(vec3i)` bit-for-bit. */
export function giDirtyPageBucket(px: number, py: number, pz: number): number {
  const h =
    (Math.imul(px | 0, 73856093) ^
      Math.imul(py | 0, 19349663) ^
      Math.imul(pz | 0, 83492791)) >>>
    0;
  return mix32(h) & (GI_DIRTY_PAGE_BUCKETS - 1);
}

function kindFromEventMask(eventMask: number): GiDirtyBoxKind {
  if ((eventMask & GI_DIRTY_EVENT_TRANSFORM) !== 0) return GI_DIRTY_BOX_KIND_TRANSFORM;
  if ((eventMask & GI_DIRTY_EVENT_MATERIAL) !== 0) return GI_DIRTY_BOX_KIND_MATERIAL;
  if ((eventMask & (GI_DIRTY_EVENT_LOCAL_LIGHT | GI_DIRTY_EVENT_LOCAL_LIGHT_SMOOTH | GI_DIRTY_EVENT_OCCLUDER_MOTION)) !== 0) {
    return GI_DIRTY_BOX_KIND_LOCAL_LIGHT;
  }
  return GI_DIRTY_BOX_KIND_SKY;
}

/**
 * O(N) linear dirty-box compaction without global pairwise O(N^3) merging or 64-box truncation (Card C USGRF).
 * 1. Deduplicates identical AABBs in O(N) while preserving the union of `transform / material / light / sky` bits.
 * 2. Keeps up to `maxCompactBoxes` (default 1,024) exact disjoint AABBs with ZERO cross-room corridor inflation.
 * 3. Only if distinct AABBs exceed `maxCompactBoxes`, coalesces boxes strictly within the same 3.5 m spatial page
 *    in a single O(N) hash-bucket pass (100% coverage, zero cross-page corridor merge).
 */
export function giCompactDirtyBoxesLinear(
  boxes: readonly GiDirtyBox[],
  maxCompactBoxes = GI_DIRTY_COMPACT_BOX_LIMIT
): { readonly boxes: GiDirtyBox[]; readonly merges: number } {
  if (boxes.length === 0) {
    return { boxes: [], merges: 0 };
  }
  const exactMap = new Map<
    string,
    { min: [number, number, number]; max: [number, number, number]; influenceRadius: number; eventMask: number }
  >();
  let merges = 0;
  for (const b of boxes) {
    const mask = giDirtyBoxEventMask(b);
    const q0 = Math.round(b.min[0] * 1e4);
    const q1 = Math.round(b.min[1] * 1e4);
    const q2 = Math.round(b.min[2] * 1e4);
    const q3 = Math.round(b.max[0] * 1e4);
    const q4 = Math.round(b.max[1] * 1e4);
    const q5 = Math.round(b.max[2] * 1e4);
    const key = `${q0},${q1},${q2}:${q3},${q4},${q5}`;
    const existing = exactMap.get(key);
    if (existing !== undefined) {
      existing.min[0] = Math.min(existing.min[0], b.min[0]);
      existing.min[1] = Math.min(existing.min[1], b.min[1]);
      existing.min[2] = Math.min(existing.min[2], b.min[2]);
      existing.max[0] = Math.max(existing.max[0], b.max[0]);
      existing.max[1] = Math.max(existing.max[1], b.max[1]);
      existing.max[2] = Math.max(existing.max[2], b.max[2]);
      existing.influenceRadius = Math.max(existing.influenceRadius, b.influenceRadius);
      existing.eventMask |= mask;
      merges++;
    } else {
      exactMap.set(key, {
        min: [b.min[0], b.min[1], b.min[2]],
        max: [b.max[0], b.max[1], b.max[2]],
        influenceRadius: b.influenceRadius,
        eventMask: mask,
      });
    }
  }

  if (exactMap.size <= maxCompactBoxes) {
    const out: GiDirtyBox[] = [];
    for (const v of exactMap.values()) {
      out.push({
        min: v.min,
        max: v.max,
        kind: kindFromEventMask(v.eventMask),
        influenceRadius: v.influenceRadius,
        eventMask: v.eventMask,
      });
    }
    return { boxes: out, merges };
  }

  // O(N) per-spatial-page coalescing fallback (> 1,024 distinct boxes in a single serial):
  // merges ONLY boxes whose centers fall inside the same 3.5 m spatial page (never across rooms/corridors).
  const pageMap = new Map<
    string,
    { min: [number, number, number]; max: [number, number, number]; influenceRadius: number; eventMask: number }
  >();
  for (const v of exactMap.values()) {
    const cx = Math.floor(((v.min[0] + v.max[0]) * 0.5) / GI_DIRTY_PAGE_SPAN_M);
    const cy = Math.floor(((v.min[1] + v.max[1]) * 0.5) / GI_DIRTY_PAGE_SPAN_M);
    const cz = Math.floor(((v.min[2] + v.max[2]) * 0.5) / GI_DIRTY_PAGE_SPAN_M);
    const pKey = `${cx},${cy},${cz}`;
    const existing = pageMap.get(pKey);
    if (existing !== undefined) {
      existing.min[0] = Math.min(existing.min[0], v.min[0]);
      existing.min[1] = Math.min(existing.min[1], v.min[1]);
      existing.min[2] = Math.min(existing.min[2], v.min[2]);
      existing.max[0] = Math.max(existing.max[0], v.max[0]);
      existing.max[1] = Math.max(existing.max[1], v.max[1]);
      existing.max[2] = Math.max(existing.max[2], v.max[2]);
      existing.influenceRadius = Math.max(existing.influenceRadius, v.influenceRadius);
      existing.eventMask |= v.eventMask;
      merges++;
    } else {
      pageMap.set(pKey, {
        min: [v.min[0], v.min[1], v.min[2]],
        max: [v.max[0], v.max[1], v.max[2]],
        influenceRadius: v.influenceRadius,
        eventMask: v.eventMask,
      });
    }
  }
  const out: GiDirtyBox[] = [];
  for (const v of pageMap.values()) {
    if (out.length < maxCompactBoxes) {
      out.push({
        min: v.min,
        max: v.max,
        kind: kindFromEventMask(v.eventMask),
        influenceRadius: v.influenceRadius,
        eventMask: v.eventMask,
      });
    } else {
      // Fold any >1,024 overflow into the spatially nearest compacted box to preserve 100% coverage without corridor bloat.
      const vcx = (v.min[0] + v.max[0]) * 0.5;
      const vcy = (v.min[1] + v.max[1]) * 0.5;
      const vcz = (v.min[2] + v.max[2]) * 0.5;
      let bestIdx = out.length - 1;
      let bestDist2 = Infinity;
      for (let j = 0; j < out.length; j++) {
        const cand = out[j]!;
        const dx = (cand.min[0] + cand.max[0]) * 0.5 - vcx;
        const dy = (cand.min[1] + cand.max[1]) * 0.5 - vcy;
        const dz = (cand.min[2] + cand.max[2]) * 0.5 - vcz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bestDist2) {
          bestDist2 = d2;
          bestIdx = j;
        }
      }
      const target = out[bestIdx]!;
      const unionMask = giDirtyBoxEventMask(target) | v.eventMask;
      out[bestIdx] = {
        min: [Math.min(target.min[0], v.min[0]), Math.min(target.min[1], v.min[1]), Math.min(target.min[2], v.min[2])],
        max: [Math.max(target.max[0], v.max[0]), Math.max(target.max[1], v.max[1]), Math.max(target.max[2], v.max[2])],
        kind: kindFromEventMask(unionMask),
        influenceRadius: Math.max(target.influenceRadius, v.influenceRadius),
        eventMask: unionMask,
      };
      merges++;
    }
  }
  return { boxes: out, merges };
}

/**
 * Builds the GPU Spatial-Page Joint Dirty Bitmask + Linearly Compacted Box Directory (Card C USGRF):
 * - Eliminates the 64-box truncation and O(N^3) `giMergeDirtyBoxes` merge loop (`64+64` and `512` boxes achieve
 *   100% geometric + halo + independent `transform / material / light / sky` reason coverage with 0 corridor bloat).
 * - Produces an L1-resident 512 B (`128 u32`) spatial-page dirty bitmask + per-bucket compacted reference lists so
 *   clean GPU cells reject in O(1) (`1` bit test) and dirty pages inspect only their local 3.5 m bucket boxes.
 */
export function giPackDirtyBoxes(boxes: readonly GiDirtyBox[], sources:readonly GiDirtyShadowSource[]=[]): {
  readonly count: number;
  readonly merges: number;
  readonly dirtyBucketCount: number;
  readonly unionEventMask: number;
  readonly boxes: readonly GiDirtyBox[];
  readonly data: Float32Array;
  readonly pageBitmask: Uint32Array;
  readonly bucketMeta: Uint32Array;
  readonly gpuWords: Uint32Array;
  readonly uploadBytes: number;
} {
  // Source records use the same private dirty-page allocation, ahead of reference words.
  // Extreme capacity pressure is an explicitly conservative local radiance invalidation,
  // never a truncated positive source list. No extra resident allocation.
  const sourceOverflow=sources.length>Math.floor((GI_DIRTY_PAGE_BUFFER_WORDS-GI_DIRTY_PAGE_BOXES_WORD_OFFSET-GI_DIRTY_COMPACT_BOX_LIMIT*8)/8);
  if(sourceOverflow)sources=[];
  const compacted = giCompactDirtyBoxesLinear(boxes, GI_DIRTY_COMPACT_BOX_LIMIT);
  const count = compacted.boxes.length;
  if (count === 0) {
    const emptyWords = new Uint32Array(16);
    return {
      count: 0,
      merges: 0,
      dirtyBucketCount: 0,
      unionEventMask: 0,
      boxes: [],
      data: new Float32Array(8),
      pageBitmask: new Uint32Array(GI_DIRTY_PAGE_BITMASK_WORDS),
      bucketMeta: new Uint32Array(GI_DIRTY_PAGE_BUCKETS),
      gpuWords: emptyWords,
      uploadBytes: 16,
    };
  }

  const pageBitmask = new Uint32Array(GI_DIRTY_PAGE_BITMASK_WORDS);
  const bucketReason = new Uint8Array(GI_DIRTY_PAGE_BUCKETS);
  const bucketLists = new Map<number, number[]>();
  let unionEventMask = 0;

  const invPageSpanF32 = Math.fround(1 / GI_DIRTY_PAGE_SPAN_M);
  // Cover both f64 floor(v / 3.5) and GPU f32 floor(f32(v) * f32(1/3.5)) so negative multiples of 3.5
  // (e.g. -10.5 where f32 product rounds to -3.0000001 -> page -4) never miss GPU bitmask invalidation.
  const pageMin = (v: number): number =>
    Math.min(Math.floor(v / GI_DIRTY_PAGE_SPAN_M), Math.floor(Math.fround(Math.fround(v) * invPageSpanF32)));
  const pageMax = (v: number): number =>
    Math.max(Math.floor(v / GI_DIRTY_PAGE_SPAN_M), Math.floor(Math.fround(Math.fround(v) * invPageSpanF32)));

  for (let i = 0; i < count; i++) {
    const b = compacted.boxes[i]!;
    const mask = giDirtyBoxEventMask(b);
    unionEventMask |= mask;
    const r = Math.max(0, b.influenceRadius);
    const coreMinX = pageMin(b.min[0]);
    const coreMaxX = pageMax(b.max[0]);
    const coreMinY = pageMin(b.min[1]);
    const coreMaxY = pageMax(b.max[1]);
    const coreMinZ = pageMin(b.min[2]);
    const coreMaxZ = pageMax(b.max[2]);

    const haloMinX = pageMin(b.min[0] - r);
    const haloMaxX = pageMax(b.max[0] + r);
    const haloMinY = pageMin(b.min[1] - r);
    const haloMaxY = pageMax(b.max[1] + r);
    const haloMinZ = pageMin(b.min[2] - r);
    const haloMaxZ = pageMax(b.max[2] + r);

    const spanPages = (haloMaxX - haloMinX + 1) * (haloMaxY - haloMinY + 1) * (haloMaxZ - haloMinZ + 1);
    if (spanPages > GI_DIRTY_PAGE_BUCKETS) {
      // Huge world-spanning dirty box: mark all buckets with SCAN_ALL_BIT in O(4096) instead of enumerating millions of pages.
      pageBitmask.fill(0xffffffff);
      for (let bk = 0; bk < GI_DIRTY_PAGE_BUCKETS; bk++) {
        bucketReason[bk] = (bucketReason[bk]! | mask | GI_DIRTY_PAGE_HALO_BIT | GI_DIRTY_PAGE_SCAN_ALL_BIT) & 0xff;
      }
      continue;
    }

    const seenInBox = new Set<number>();
    for (let pz = haloMinZ; pz <= haloMaxZ; pz++) {
      const coreZ = pz >= coreMinZ && pz <= coreMaxZ;
      for (let py = haloMinY; py <= haloMaxY; py++) {
        const coreY = py >= coreMinY && py <= coreMaxY;
        for (let px = haloMinX; px <= haloMaxX; px++) {
          const core = coreZ && coreY && px >= coreMinX && px <= coreMaxX;
          const bk = giDirtyPageBucket(px, py, pz);
          pageBitmask[bk >>> 5] = (pageBitmask[bk >>> 5]! | (1 << (bk & 31))) >>> 0;
          bucketReason[bk] = (bucketReason[bk]! | (core ? mask : GI_DIRTY_PAGE_HALO_BIT)) & 0xff;
          if (!seenInBox.has(bk)) {
            seenInBox.add(bk);
            let list = bucketLists.get(bk);
            if (list === undefined) {
              list = [];
              bucketLists.set(bk, list);
            }
            list.push(i);
          }
        }
      }
    }
  }

  const sourceWordOffset=GI_DIRTY_PAGE_BOXES_WORD_OFFSET+count*8;
  const refWordOffset = sourceWordOffset + sources.length*8;
  const maxRefWords = Math.max(0, GI_DIRTY_PAGE_BUFFER_WORDS - refWordOffset);
  let totalRefWords = 0;
  let dirtyBucketCount = 0;
  const bucketMeta = new Uint32Array(GI_DIRTY_PAGE_BUCKETS);
  const bucketRefOffset = new Uint32Array(GI_DIRTY_PAGE_BUCKETS);

  for (let bk = 0; bk < GI_DIRTY_PAGE_BUCKETS; bk++) {
    const rMask = bucketReason[bk]!;
    if (rMask === 0) continue;
    dirtyBucketCount++;
    if ((rMask & GI_DIRTY_PAGE_SCAN_ALL_BIT) !== 0) {
      bucketMeta[bk] = rMask >>> 0;
      bucketRefOffset[bk] = 0;
      continue;
    }
    const list = bucketLists.get(bk);
    const listLen = list?.length ?? 0;
    if (totalRefWords + listLen <= maxRefWords) {
      bucketMeta[bk] = (((listLen & 0xffffff) << 8) | rMask) >>> 0;
      bucketRefOffset[bk] = refWordOffset + totalRefWords;
      totalRefWords += listLen;
    } else {
      // Ref pool full: mark this bucket to scan `0..count` compacted boxes directly (100% exact, 0 truncation).
      bucketMeta[bk] = (rMask | GI_DIRTY_PAGE_SCAN_ALL_BIT) >>> 0;
      bucketRefOffset[bk] = 0;
    }
  }

  const totalWords = Math.min(GI_DIRTY_PAGE_BUFFER_WORDS, Math.max(refWordOffset + totalRefWords, GI_DIRTY_PAGE_BOXES_WORD_OFFSET + 8));
  const alignedWords = (totalWords + 3) & ~3;
  const buf = new ArrayBuffer(alignedWords * 4);
  const gpuWords = new Uint32Array(buf);
  const gpuFloats = new Float32Array(buf);

  gpuWords[0] = count >>> 0;
  gpuWords[1] = (((sourceOverflow?0xffff:sources.length)<<16)|dirtyBucketCount) >>> 0;
  gpuWords[2] = refWordOffset >>> 0;
  gpuWords[3] = unionEventMask >>> 0;
  gpuWords.set(pageBitmask, 4);
  gpuWords.set(bucketMeta, 4 + GI_DIRTY_PAGE_BITMASK_WORDS);
  gpuWords.set(bucketRefOffset, 4 + GI_DIRTY_PAGE_BITMASK_WORDS + GI_DIRTY_PAGE_BUCKETS);

  for (let i = 0; i < count; i++) {
    const b = compacted.boxes[i]!;
    const o = GI_DIRTY_PAGE_BOXES_WORD_OFFSET + i * 8;
    const fDown = (v: number): number => {
      const f = Math.fround(v);
      return f > v ? Math.fround(f - Math.max(Math.abs(f) * 1.2e-7, 1e-7)) : f;
    };
    const fUp = (v: number): number => {
      const f = Math.fround(v);
      return f < v ? Math.fround(f + Math.max(Math.abs(f) * 1.2e-7, 1e-7)) : f;
    };
    gpuFloats[o] = fDown(b.min[0]);
    gpuFloats[o + 1] = fDown(b.min[1]);
    gpuFloats[o + 2] = fDown(b.min[2]);
    gpuFloats[o + 3] = giDirtyBoxEventMask(b);
    gpuFloats[o + 4] = fUp(b.max[0]);
    gpuFloats[o + 5] = fUp(b.max[1]);
    gpuFloats[o + 6] = fUp(b.max[2]);
    gpuFloats[o + 7] = fUp(b.influenceRadius);
  }

  for(let i=0;i<sources.length;i++){
    const l=sources[i]!,o=sourceWordOffset+i*8;
    const inflate=(x:number)=>Math.fround(x+Math.max(1e-7,Math.abs(x)*1.2e-7));
    gpuFloats[o]=l.center[0];gpuFloats[o+1]=l.center[1];gpuFloats[o+2]=l.center[2];
    gpuFloats[o+3]=inflate(l.radius);gpuFloats[o+4]=inflate(l.reach);
  }

  for (const [bk, list] of bucketLists) {
    const meta = bucketMeta[bk]!;
    if ((meta & GI_DIRTY_PAGE_SCAN_ALL_BIT) !== 0) continue;
    const len = meta >>> 8;
    const base = bucketRefOffset[bk]!;
    for (let k = 0; k < len; k++) {
      gpuWords[base + k] = list[k]! >>> 0;
    }
  }

  const data = new Float32Array(buf, GI_DIRTY_PAGE_BOXES_WORD_OFFSET * 4, count * 8);
  return {
    count,
    merges: compacted.merges,
    dirtyBucketCount,
    unionEventMask,
    boxes: compacted.boxes,
    data,
    pageBitmask,
    bucketMeta,
    gpuWords,
    uploadBytes: alignedWords * 4,
  };
}

interface SlotTracker {
  /** Serials at which a transform patch was observed for this slot (pruned to last W serials). */
  patchSerials: number[];
  /** Last serial any transform patch occurred. */
  lastPatchSerial: number;
  /** Whether currently classified as dynamic (excluded from World SDF & surface cache). */
  dynamic: boolean;
  /** Card F5: whether currently admitted to Plane-2 via a recent frame-0 transform patch. */
  recent: boolean;
  /** Last known world AABB (used when restoring dynamic -> static). */
  lastAabb: GiWorldAabb6 | null;
}

/**
 * Pure CPU dynamic-instance classifier & local-invalidation planner (G3a, anchor A8).
 * Tracks per-slot transform patch frequency over `W` serials:
 *   - >= N_dyn transform patches in W serials -> promote to dynamic (emit 1 removal box,
 *     then silence further transform invalidations so continuous motion causes 0 full clears);
 *   - W consecutive serials without transform patch -> demote back to static (emit 1 restore box).
 */
export class GiDynamicClassifier {
  private readonly trackers = new Map<number, SlotTracker>();
  private readonly mask = new Uint32Array(new ArrayBuffer(GI_DYNAMIC_MASK_WORDS * 4));
  private readonly recentMask = new Uint32Array(new ArrayBuffer(GI_DYNAMIC_MASK_WORDS * 4));
  private dynamicTotal = 0;
  private recentTotal = 0;
  private totalMerges = 0;
  private totalPromotions = 0;
  private totalDemotions = 0;

  constructor(
    private readonly windowSerials = GI_DYNAMIC_WINDOW_SERIALS,
    private readonly patchThreshold = GI_DYNAMIC_PATCH_THRESHOLD,
    private readonly maxBoxes = GI_DIRTY_COMPACT_BOX_LIMIT,
    private readonly influenceRadius = GI_CACHE_INFLUENCE_RADIUS_M,
    private readonly recentTtlSerials = GI_RECENT_TRANSFORM_TTL_SERIALS
  ) {}

  get dynamicMask(): Uint32Array {
    return this.mask;
  }

  get recentTransformMask(): Uint32Array {
    return this.recentMask;
  }

  get dynamicCount(): number {
    return this.dynamicTotal;
  }

  get recentTransformCount(): number {
    return this.recentTotal;
  }

  get dirtyBoxMerges(): number {
    return this.totalMerges;
  }

  get promotions(): number {
    return this.totalPromotions;
  }

  get demotions(): number {
    return this.totalDemotions;
  }

  isDynamic(slot: number): boolean {
    if (slot < 0 || slot >= GI_DYNAMIC_MASK_INSTANCES) return false;
    return ((this.mask[slot >>> 5]! >>> (slot & 31)) & 1) !== 0;
  }

  isRecentlyTransformed(slot: number): boolean {
    if (slot < 0 || slot >= GI_DYNAMIC_MASK_INSTANCES) return false;
    return ((this.recentMask[slot >>> 5]! >>> (slot & 31)) & 1) !== 0;
  }

  private setBit(slot: number, value: boolean): void {
    if (slot < 0 || slot >= GI_DYNAMIC_MASK_INSTANCES) return;
    const word = slot >>> 5;
    const bit = 1 << (slot & 31);
    if (value) {
      if ((this.mask[word]! & bit) === 0) {
        this.mask[word] = (this.mask[word]! | bit) >>> 0;
        this.dynamicTotal++;
      }
    } else {
      if ((this.mask[word]! & bit) !== 0) {
        this.mask[word] = (this.mask[word]! & ~bit) >>> 0;
        this.dynamicTotal = Math.max(0, this.dynamicTotal - 1);
      }
    }
  }

  private setRecentBit(slot: number, value: boolean): boolean {
    if (slot < 0 || slot >= GI_DYNAMIC_MASK_INSTANCES) return false;
    const word = slot >>> 5;
    const bit = 1 << (slot & 31);
    if (value) {
      if ((this.recentMask[word]! & bit) === 0) {
        this.recentMask[word] = (this.recentMask[word]! | bit) >>> 0;
        this.recentTotal++;
        return true;
      }
    } else {
      if ((this.recentMask[word]! & bit) !== 0) {
        this.recentMask[word] = (this.recentMask[word]! & ~bit) >>> 0;
        this.recentTotal = Math.max(0, this.recentTotal - 1);
        return true;
      }
    }
    return false;
  }

  reset(): void {
    this.trackers.clear();
    this.mask.fill(0);
    this.recentMask.fill(0);
    this.dynamicTotal = 0;
    this.recentTotal = 0;
  }

  /**
   * Consumes `GpuScene.changesSince(lastRevision)` for the current World `serial`.
   * Pure CPU, deterministic, zero GPU readbacks.
   */
  observe(serial: number, changes: GpuSceneChangesResult): GiDynamicStepResult {
    if (changes.kind === "overflow") {
      this.reset();
      return {
        requiresFullClear: true,
        needsInPlaceRefresh: false,
        hasMacroOccluderMotion: false,
        hasMacroScaleMotion: false,
        dirtyBoxes: [],
        sdfDirtyBoxes: [],
        mergedCount: 0,
        maskDirty: true,
        recentMaskDirty: true,
        dynamicCount: 0,
        recentTransformCount: 0,
      };
    }

    let requiresFullClear = false;
    let needsInPlaceRefresh = false;
    let hasMacroOccluderMotion = false;
    let hasMacroScaleMotion = false;
    let maskDirty = false;
    let recentMaskDirty = false;
    const rawBoxes: GiDirtyBox[] = [];
    const rawSdfBoxes: GiDirtyBox[] = [];

    // Aggregate per-slot changes in this serial so multiple entries for one slot collapse cleanly.
    const perSlot = new Map<
      number,
      { transform: boolean; material: boolean; visibility: boolean; oldBox: GiWorldAabb6 | null; newBox: GiWorldAabb6 | null }
    >();

    for (const entry of changes.entries) {
      if (entry.kind === "structural") {
        requiresFullClear = true;
        break;
      }
      needsInPlaceRefresh = true;
      let agg = perSlot.get(entry.physicalSlot);
      if (agg === undefined) {
        agg = {
          transform: false,
          material: false,
          visibility: false,
          oldBox: entry.oldWorldAabb,
          newBox: entry.newWorldAabb,
        };
        perSlot.set(entry.physicalSlot, agg);
      } else {
        agg.oldBox = unionAabb(agg.oldBox, entry.oldWorldAabb);
        agg.newBox = unionAabb(agg.newBox, entry.newWorldAabb);
      }
      if (entry.kind === "transform") agg.transform = true;
      else if (entry.kind === "material") agg.material = true;
      else if (entry.kind === "visibility") agg.visibility = true;
    }

    if (requiresFullClear) {
      this.reset();
      return {
        requiresFullClear: true,
        needsInPlaceRefresh: false,
        hasMacroOccluderMotion: false,
        hasMacroScaleMotion: false,
        dirtyBoxes: [],
        sdfDirtyBoxes: [],
        mergedCount: 0,
        maskDirty: true,
        recentMaskDirty: true,
        dynamicCount: 0,
        recentTransformCount: 0,
      };
    }

    const cutoff = serial - this.windowSerials;

    for (const [slot, agg] of perSlot) {
      let tracker = this.trackers.get(slot);
      if (tracker === undefined) {
        tracker = { patchSerials: [], lastPatchSerial: -Infinity, dynamic: false, recent: false, lastAabb: null };
        this.trackers.set(slot, tracker);
      }
      if (agg.newBox !== null) {
        tracker.lastAabb = agg.newBox;
      }

      if ((agg.transform || agg.visibility || agg.material) && (agg.oldBox === null || agg.newBox === null)) {
        hasMacroScaleMotion = true;
        // A source with unknown old/new bounds cannot certify any disjoint visibility.
        // Revoke transport, not the entire static geometry table.
        rawBoxes.push({ min: [-3e30, -3e30, -3e30], max: [3e30, 3e30, 3e30],
          kind: GI_DIRTY_BOX_KIND_LOCAL_LIGHT, influenceRadius: 0, eventMask: GI_DIRTY_EVENT_OCCLUDER_MOTION });
      }
      if (agg.transform) {
        // Card F5: immediately admit any transformed rigid body into Plane-2 on Frame 0 (before the
        // 4-patch dynamic promotion threshold) so a stationary door/shutter/box moving for the first
        // time has 0-frame SDF occlusion without waiting for static clipmap brick re-rasterization.
        const wasRecent = tracker.recent;
        if (!wasRecent) {
          tracker.recent = true;
          if (this.setRecentBit(slot, true)) {
            recentMaskDirty = true;
          }
        }
        // Prune timestamps outside sliding window [serial - W, serial].
        let keep = 0;
        for (let i = 0; i < tracker.patchSerials.length; i++) {
          if (tracker.patchSerials[i]! > cutoff) {
            tracker.patchSerials[keep++] = tracker.patchSerials[i]!;
          }
        }
        tracker.patchSerials.length = keep;
        if (tracker.lastPatchSerial !== serial) {
          tracker.patchSerials.push(serial);
          tracker.lastPatchSerial = serial;
        }

        const wasDynamic = tracker.dynamic;
        if (!wasDynamic && tracker.patchSerials.length >= this.patchThreshold) {
          tracker.dynamic = true;
          this.setBit(slot, true);
          this.totalPromotions++;
          maskDirty = true;
          // Emit separate old and new removal boxes so the dynamic instance leaves SDF & cache without wiping interior air.
          pushSeparateOrSingleBoxes(rawBoxes, agg.oldBox, agg.newBox, GI_DIRTY_BOX_KIND_TRANSFORM, this.influenceRadius);
          if (!wasRecent && agg.oldBox !== null) {
            pushSeparateOrSingleBoxes(rawSdfBoxes, agg.oldBox, null, GI_DIRTY_BOX_KIND_TRANSFORM, this.influenceRadius);
          }
        } else if (!wasDynamic) {
          // Static rigid body moved once (below dynamic threshold): emit separate old & new local invalidation boxes.
          // Static World SDF only needs oldBox erased on the 1st move (newBox is already clean air while the
          // body lives in Plane-2; subsequent moves within recentTtlSerials avoid any static SDF brick churn).
          pushSeparateOrSingleBoxes(rawBoxes, agg.oldBox, agg.newBox, GI_DIRTY_BOX_KIND_TRANSFORM, this.influenceRadius);
          if (!wasRecent && agg.oldBox !== null) {
            pushSeparateOrSingleBoxes(rawSdfBoxes, agg.oldBox, null, GI_DIRTY_BOX_KIND_TRANSFORM, this.influenceRadius);
          }
        }
        // Plane-2 promotion only changes geometric storage. Every actual transform still changes
        // possible transport, including tiny translations and rotations with identical AABB.
        if (wasDynamic) {
          pushSeparateOrSingleBoxes(rawBoxes, agg.oldBox, agg.newBox, GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
            this.influenceRadius, GI_DIRTY_EVENT_OCCLUDER_MOTION);
          if (agg.oldBox === null || agg.newBox === null) {
            hasMacroScaleMotion = true;
          } else {
            const oldExt = Math.max(agg.oldBox[3] - agg.oldBox[0], agg.oldBox[4] - agg.oldBox[1], agg.oldBox[5] - agg.oldBox[2]);
            const newExt = Math.max(agg.newBox[3] - agg.newBox[0], agg.newBox[4] - agg.newBox[1], agg.newBox[5] - agg.newBox[2]);
            const dxC = ((agg.newBox[0] + agg.newBox[3]) - (agg.oldBox[0] + agg.oldBox[3])) * 0.5;
            const dyC = ((agg.newBox[1] + agg.newBox[4]) - (agg.oldBox[1] + agg.oldBox[4])) * 0.5;
            const dzC = ((agg.newBox[2] + agg.newBox[5]) - (agg.oldBox[2] + agg.oldBox[5])) * 0.5;
            const disp = Math.hypot(dxC, dyC, dzC);
            if (Math.max(oldExt, newExt) > 1.5 || disp > 0.5) {
              hasMacroScaleMotion = true;
            }
          }
        } else {
          hasMacroScaleMotion = true;
        }
        hasMacroOccluderMotion = true;
      }

      if (agg.visibility) {
        hasMacroOccluderMotion = true;
        hasMacroScaleMotion = true;
        if (!tracker.dynamic) {
          pushSeparateOrSingleBoxes(rawBoxes, agg.oldBox, agg.newBox, GI_DIRTY_BOX_KIND_TRANSFORM, this.influenceRadius);
          if (!tracker.recent) {
            pushSeparateOrSingleBoxes(rawSdfBoxes, agg.oldBox, agg.newBox, GI_DIRTY_BOX_KIND_TRANSFORM, this.influenceRadius);
          }
        } else {
          pushSeparateOrSingleBoxes(rawBoxes, agg.oldBox, agg.newBox, GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
            this.influenceRadius, GI_DIRTY_EVENT_OCCLUDER_MOTION);
        }
      }

      if (agg.material) {
        hasMacroOccluderMotion = true;
        hasMacroScaleMotion = true;
        if (!tracker.dynamic) {
          pushSeparateOrSingleBoxes(rawBoxes, agg.oldBox, agg.newBox, GI_DIRTY_BOX_KIND_MATERIAL, this.influenceRadius);
        } else {
          pushSeparateOrSingleBoxes(rawBoxes, agg.oldBox, agg.newBox, GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
            this.influenceRadius, GI_DIRTY_EVENT_OCCLUDER_MOTION);
        }
      }
    }

    // Demote dynamic instances stationary for >= W serials, and settle one-shot frame-0 moved
    // instances back into static SDF bricks after recentTtlSerials silent frames.
    for (const [slot, tracker] of this.trackers) {
      if (tracker.dynamic && serial - tracker.lastPatchSerial >= this.windowSerials) {
        tracker.dynamic = false;
        tracker.recent = false;
        tracker.patchSerials.length = 0;
        this.setBit(slot, false);
        if (this.setRecentBit(slot, false)) {
          recentMaskDirty = true;
        }
        this.totalDemotions++;
        maskDirty = true;
        if (tracker.lastAabb !== null) {
          const b = tracker.lastAabb;
          const restoreBox: GiDirtyBox = {
            min: [b[0], b[1], b[2]],
            max: [b[3], b[4], b[5]],
            kind: GI_DIRTY_BOX_KIND_TRANSFORM,
            influenceRadius: this.influenceRadius,
          };
          rawBoxes.push(restoreBox);
          rawSdfBoxes.push(restoreBox);
        }
      } else if (!tracker.dynamic && tracker.recent && serial - tracker.lastPatchSerial >= this.recentTtlSerials) {
        tracker.recent = false;
        if (this.setRecentBit(slot, false)) {
          recentMaskDirty = true;
        }
        if (tracker.lastAabb !== null) {
          const b = tracker.lastAabb;
          const restoreBox: GiDirtyBox = {
            min: [b[0], b[1], b[2]],
            max: [b[3], b[4], b[5]],
            kind: GI_DIRTY_BOX_KIND_TRANSFORM,
            influenceRadius: this.influenceRadius,
          };
          rawBoxes.push(restoreBox);
          rawSdfBoxes.push(restoreBox);
        }
      } else if (!tracker.dynamic && !tracker.recent && serial - tracker.lastPatchSerial > this.windowSerials * 2) {
        // Reclaim idle tracker map entry.
        this.trackers.delete(slot);
      }
    }

    const { boxes, merges } = giCompactDirtyBoxesLinear(rawBoxes, this.maxBoxes);
    const sdfCompacted = giCompactDirtyBoxesLinear(rawSdfBoxes, this.maxBoxes);
    this.totalMerges += merges;
    return {
      requiresFullClear: false,
      needsInPlaceRefresh,
      hasMacroOccluderMotion: hasMacroOccluderMotion || boxes.length > 0,
      hasMacroScaleMotion: hasMacroScaleMotion || maskDirty,
      dirtyBoxes: boxes,
      sdfDirtyBoxes: sdfCompacted.boxes,
      mergedCount: merges,
      maskDirty,
      recentMaskDirty,
      dynamicCount: this.dynamicTotal,
      recentTransformCount: this.recentTotal,
    };
  }
}
