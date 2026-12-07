import type { GpuSceneChangeEntry, GpuSceneChangesResult } from "../../gpu/GpuScene.js";

/** Sliding window length (in World serials) for dynamic classification (design §6.4.1, anchor A8). */
export const GI_DYNAMIC_WINDOW_SERIALS = 60;
/** Transform-patch count within `GI_DYNAMIC_WINDOW_SERIALS` that promotes an instance to dynamic. */
export const GI_DYNAMIC_PATCH_THRESHOLD = 4;
/** Maximum dirty world AABBs uploaded per World serial (anchor A7). */
export const GI_DIRTY_BOX_LIMIT = 64;
/** Influence radius outside a dirty box where indirect bounce count is clamped to <= 2 (1 coarse brick = 7 * 0.5 m). */
export const GI_CACHE_INFLUENCE_RADIUS_M = 3.5;
/** Maximum instance slots tracked by the GPU dynamic bitset (matches G3c 2^16 instance limit). */
export const GI_DYNAMIC_MASK_INSTANCES = 65536;
export const GI_DYNAMIC_MASK_WORDS = GI_DYNAMIC_MASK_INSTANCES / 32; // 2048 u32 = 8 KiB

/** 0 = transform/visibility (clear cell key), 1 = material (re-birth material, keep E_ind), 2 = local-light (reset E_loc, clamp E_ind). */
export const GI_DIRTY_BOX_KIND_TRANSFORM = 0;
export const GI_DIRTY_BOX_KIND_MATERIAL = 1;
export const GI_DIRTY_BOX_KIND_LOCAL_LIGHT = 2;

export type GiDirtyBoxKind =
  | typeof GI_DIRTY_BOX_KIND_TRANSFORM
  | typeof GI_DIRTY_BOX_KIND_MATERIAL
  | typeof GI_DIRTY_BOX_KIND_LOCAL_LIGHT;

export interface GiDirtyBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind: GiDirtyBoxKind;
  readonly influenceRadius: number;
}

export interface GiDynamicStepResult {
  /** True when structural changes or change-log overflow require a full World reset. */
  readonly requiresFullClear: boolean;
  /** True when at least one non-structural patch occurred (needs in-place transform/top-level refresh). */
  readonly needsInPlaceRefresh: boolean;
  /** Bounded dirty world AABBs (<= GI_DIRTY_BOX_LIMIT) for SDF & surface-cache local invalidation. */
  readonly dirtyBoxes: readonly GiDirtyBox[];
  /** Number of box merges performed this serial when raw dirty boxes exceeded GI_DIRTY_BOX_LIMIT. */
  readonly mergedCount: number;
  /** True when the GPU dynamic bitset changed this serial and must be re-uploaded. */
  readonly maskDirty: boolean;
  /** Current number of instances classified as dynamic. */
  readonly dynamicCount: number;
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

/**
 * Merges a raw dirty-box list down to at most `limit` boxes (anchor A7).
 * Prefers merging nearest pairs of the same `kind`; if still above `limit`, merges nearest
 * pairs overall (promoting mixed transform+material to transform so occlusion is never stale).
 */
export function giMergeDirtyBoxes(
  boxes: readonly GiDirtyBox[],
  limit = GI_DIRTY_BOX_LIMIT
): { readonly boxes: GiDirtyBox[]; readonly merges: number } {
  const out = boxes.slice();
  let merges = 0;
  while (out.length > limit) {
    let bestI = 0;
    let bestJ = 1;
    let bestScore = Infinity;
    for (let i = 0; i < out.length; i++) {
      const a = out[i]!;
      for (let j = i + 1; j < out.length; j++) {
        const b = out[j]!;
        const sameKindPenalty = a.kind === b.kind ? 0 : 1e6;
        const score = sameKindPenalty + boxCenterDistSq(a, b);
        if (score < bestScore) {
          bestScore = score;
          bestI = i;
          bestJ = j;
        }
      }
    }
    const a = out[bestI]!;
    const b = out[bestJ]!;
    const kind: GiDirtyBoxKind =
      a.kind === GI_DIRTY_BOX_KIND_TRANSFORM || b.kind === GI_DIRTY_BOX_KIND_TRANSFORM
        ? GI_DIRTY_BOX_KIND_TRANSFORM
        : a.kind === GI_DIRTY_BOX_KIND_MATERIAL || b.kind === GI_DIRTY_BOX_KIND_MATERIAL
          ? GI_DIRTY_BOX_KIND_MATERIAL
          : GI_DIRTY_BOX_KIND_LOCAL_LIGHT;
    out[bestI] = {
      min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
      max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
      kind,
      influenceRadius: Math.max(a.influenceRadius, b.influenceRadius),
    };
    out.splice(bestJ, 1);
    merges++;
  }
  return { boxes: out, merges };
}

/** Packs up to `GI_DIRTY_BOX_LIMIT` dirty boxes into a flat Float32Array (8 floats = 32 B per box). */
export function giPackDirtyBoxes(boxes: readonly GiDirtyBox[]): { readonly count: number; readonly data: Float32Array } {
  const count = Math.min(boxes.length, GI_DIRTY_BOX_LIMIT);
  const data = new Float32Array(new ArrayBuffer(Math.max(1, count) * 32));
  for (let i = 0; i < count; i++) {
    const b = boxes[i]!;
    const o = i * 8;
    data[o] = b.min[0];
    data[o + 1] = b.min[1];
    data[o + 2] = b.min[2];
    data[o + 3] = b.kind;
    data[o + 4] = b.max[0];
    data[o + 5] = b.max[1];
    data[o + 6] = b.max[2];
    data[o + 7] = b.influenceRadius;
  }
  return { count, data };
}

interface SlotTracker {
  /** Serials at which a transform patch was observed for this slot (pruned to last W serials). */
  patchSerials: number[];
  /** Last serial any transform patch occurred. */
  lastPatchSerial: number;
  /** Whether currently classified as dynamic (excluded from World SDF & surface cache). */
  dynamic: boolean;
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
  private dynamicTotal = 0;
  private totalMerges = 0;
  private totalPromotions = 0;
  private totalDemotions = 0;

  constructor(
    private readonly windowSerials = GI_DYNAMIC_WINDOW_SERIALS,
    private readonly patchThreshold = GI_DYNAMIC_PATCH_THRESHOLD,
    private readonly maxBoxes = GI_DIRTY_BOX_LIMIT,
    private readonly influenceRadius = GI_CACHE_INFLUENCE_RADIUS_M
  ) {}

  get dynamicMask(): Uint32Array {
    return this.mask;
  }

  get dynamicCount(): number {
    return this.dynamicTotal;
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

  reset(): void {
    this.trackers.clear();
    this.mask.fill(0);
    this.dynamicTotal = 0;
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
        dirtyBoxes: [],
        mergedCount: 0,
        maskDirty: true,
        dynamicCount: 0,
      };
    }

    let requiresFullClear = false;
    let needsInPlaceRefresh = false;
    let maskDirty = false;
    const rawBoxes: GiDirtyBox[] = [];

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
        dirtyBoxes: [],
        mergedCount: 0,
        maskDirty: true,
        dynamicCount: 0,
      };
    }

    const cutoff = serial - this.windowSerials;

    for (const [slot, agg] of perSlot) {
      let tracker = this.trackers.get(slot);
      if (tracker === undefined) {
        tracker = { patchSerials: [], lastPatchSerial: -Infinity, dynamic: false, lastAabb: null };
        this.trackers.set(slot, tracker);
      }
      if (agg.newBox !== null) {
        tracker.lastAabb = agg.newBox;
      }

      if (agg.transform) {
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
          // Emit one-time removal box (old U new) so the dynamic instance leaves SDF & cache.
          const u = unionAabb(agg.oldBox, agg.newBox);
          if (u !== null) {
            rawBoxes.push({
              min: [u[0], u[1], u[2]],
              max: [u[3], u[4], u[5]],
              kind: GI_DIRTY_BOX_KIND_TRANSFORM,
              influenceRadius: this.influenceRadius,
            });
          }
        } else if (!wasDynamic) {
          // Static rigid body moved once (below dynamic threshold): local invalidation box.
          const u = unionAabb(agg.oldBox, agg.newBox);
          if (u !== null) {
            rawBoxes.push({
              min: [u[0], u[1], u[2]],
              max: [u[3], u[4], u[5]],
              kind: GI_DIRTY_BOX_KIND_TRANSFORM,
              influenceRadius: this.influenceRadius,
            });
          }
        }
        // Already-dynamic instance moving again: emit NO dirty box (zero cache churn!).
      }

      if (agg.visibility && !tracker.dynamic) {
        const u = unionAabb(agg.oldBox, agg.newBox);
        if (u !== null) {
          rawBoxes.push({
            min: [u[0], u[1], u[2]],
            max: [u[3], u[4], u[5]],
            kind: GI_DIRTY_BOX_KIND_TRANSFORM,
            influenceRadius: this.influenceRadius,
          });
        }
      }

      if (agg.material && !tracker.dynamic) {
        const u = unionAabb(agg.oldBox, agg.newBox);
        if (u !== null) {
          rawBoxes.push({
            min: [u[0], u[1], u[2]],
            max: [u[3], u[4], u[5]],
            kind: GI_DIRTY_BOX_KIND_MATERIAL,
            influenceRadius: this.influenceRadius,
          });
        }
      }
    }

    // Demote dynamic instances that have been stationary for >= W consecutive serials.
    for (const [slot, tracker] of this.trackers) {
      if (tracker.dynamic && serial - tracker.lastPatchSerial >= this.windowSerials) {
        tracker.dynamic = false;
        tracker.patchSerials.length = 0;
        this.setBit(slot, false);
        this.totalDemotions++;
        maskDirty = true;
        if (tracker.lastAabb !== null) {
          const b = tracker.lastAabb;
          rawBoxes.push({
            min: [b[0], b[1], b[2]],
            max: [b[3], b[4], b[5]],
            kind: GI_DIRTY_BOX_KIND_TRANSFORM,
            influenceRadius: this.influenceRadius,
          });
        }
      } else if (!tracker.dynamic && serial - tracker.lastPatchSerial > this.windowSerials * 2) {
        // Reclaim idle tracker map entry.
        this.trackers.delete(slot);
      }
    }

    const { boxes, merges } = giMergeDirtyBoxes(rawBoxes, this.maxBoxes);
    this.totalMerges += merges;
    return {
      requiresFullClear: false,
      needsInPlaceRefresh,
      dirtyBoxes: boxes,
      mergedCount: merges,
      maskDirty,
      dynamicCount: this.dynamicTotal,
    };
  }
}
