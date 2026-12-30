import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { VSM_DEFERRED_INVALIDATION_BUDGET } from "../../gpu/GpuVsmProjectionAbi.js";

/**
 * Single-source CPU + WGSL contract for full-amplitude VSM foliage WPO and
 * single-pool paired static/dynamic page caching separation (VSM 2.0 / Card H2).
 *
 * Local invalidation structure informed by Sunset-Flock/Timberdoodle
 * (Apache-2.0, commit 4ab9446c07ccaa97a03e6f719275fe98d362be25:
 * invalidate_pages.hlsl, allocate_pages.hlsl, cull_and_draw_directional_pages.hlsl),
 * extended for WebGPU Native with single-pool paired composite_slot caching,
 * DeferredInvalidationBudget <= 48 pages/frame, with demand-bounded physical geometry.
 */

export const VSM_WPO_DEFAULT_DISABLE_DISTANCE = 35;
export const VSM_WPO_MAX_DISABLE_DISTANCE = 512;
export const VSM_WPO_FADE_RATIO = 0.2;
export const VSM_WPO_ORIGIN_DEADZONE_METERS = 1.0;
/** Card H2 (VSM 2.0): DeferredInvalidationBudget soft cap (48 pages/frame) bounds single-frame P99/Max tail. */
export const VSM_WPO_SEPARATED_DIRTY_BUDGET = VSM_DEFERRED_INVALIDATION_BUDGET;
/** Physical Roofline page-caster work ceiling (64 pages x 4,096 casters = 262,144 units) keeping single-frame VSM bursts bounded on 15k..2M+ forests. */
export const VSM_MAX_PAGE_CASTER_WORK_UNITS = 262_144;
export const VSM_MIN_ADAPTIVE_DIRTY_PAGE_BUDGET = 8;
/**
 * Card D4 GPU cluster-page triangle incidence budgets (triangles / frame):
 * - Bounded (4 GiB / mid-tier GPU, e.g., GTX 1650 Ti): 384,000 tris/frame.
 * - High-end (desktop discrete >= 8 GiB / high profile): 768,000 tris/frame.
 * Replaces the legacy low-caster-count bypass so low-instance high-poly
 * meshes and dense forests are both bounded on the same physical triangle metric.
 */
export const VSM_TRIANGLE_INCIDENCE_BUDGET_BOUNDED = 4_000_000;
export const VSM_TRIANGLE_INCIDENCE_BUDGET_HIGH = 8_000_000;
/** Cold-frame prior triangles per dirty page before first GPU `VsmRasterStatus.incidences` measurement (64 x 6k = 384k). */
export const VSM_DEFAULT_SLOT_TRIANGLE_ESTIMATE = 6_000;

export function resolveVsmTriangleIncidenceBudget(
  profile: string,
  adaptive = true
): number {
  if (!adaptive) {
    return 0;
  }
  return profile === "vsm-directional-high"
    ? VSM_TRIANGLE_INCIDENCE_BUDGET_HIGH
    : VSM_TRIANGLE_INCIDENCE_BUDGET_BOUNDED;
}

export function resolveVsmCasterComplexityPageBudget(
  dirtyPageBudget: number,
  activeCasterCount = 0,
  adaptive = true
): number {
  if (
    !adaptive ||
    dirtyPageBudget <= 0 ||
    !Number.isFinite(activeCasterCount) ||
    activeCasterCount <= 0
  ) {
    return dirtyPageBudget;
  }
  const cap = Math.max(
    VSM_MIN_ADAPTIVE_DIRTY_PAGE_BUDGET,
    Math.floor(VSM_MAX_PAGE_CASTER_WORK_UNITS / activeCasterCount)
  );
  return Math.min(dirtyPageBudget, cap);
}

export function resolveVsmStreamingMinDepthQuantum(
  maxClipExtent: number,
  streamingActive: boolean
): number {
  if (!streamingActive || !Number.isFinite(maxClipExtent) || maxClipExtent <= 0) {
    return 0.02;
  }
  const target = Math.max(64, maxClipExtent * 0.25);
  return Math.min(1024, Math.max(64, 2 ** Math.ceil(Math.log2(target))));
}

export function resolveVsmTier0CoarseAndFineTakeCpu(
  staticRem: number,
  tier0CoarseCount: number,
  tier1FineCount: number
): { readonly take0: number; readonly take1: number } {
  const rem = Math.max(0, staticRem >>> 0);
  const c0 = Math.max(0, tier0CoarseCount >>> 0);
  const c1 = Math.max(0, tier1FineCount >>> 0);
  const coarseCap = c1 > 0 && rem > 1 ? Math.max(1, Math.floor((rem + 1) / 2)) : rem;
  const take0Initial = Math.min(c0, coarseCap);
  const rem1 = rem - take0Initial;
  const take1 = Math.min(c1, rem1);
  const take0 = take0Initial + Math.min(c0 - take0Initial, rem1 - take1);
  return { take0, take1 };
}

export function resolveVsmEffectivePageBudget(
  residentSlots: number,
  dirtyPageBudget: number,
  separated: boolean
): number {
  if (dirtyPageBudget === 0) return residentSlots;
  const target = separated ? Math.max(dirtyPageBudget, VSM_WPO_SEPARATED_DIRTY_BUDGET) : dirtyPageBudget;
  return Math.max(1, Math.min(residentSlots, target));
}

/**
 * Encodes `identity.w` for `vsm_allocate_pages::publish_dirty`:
 * - Unified mode (`separated === false`): plain `dirtyPageBudget` (bit-exact legacy ABI).
 * - Separated mode (`separated === true`): low 16 bits = static-dirty page cap
 *   (`dirtyPageBudget`), high 16 bits = total dirty page cap (`>= 256` for
 *   dynamic-only `< D_wpo` pages). Prevents dense cold-start / camera-cut scenes
 *   from rasterizing 256 static pages in one frame while keeping dynamic-only
 *   wind frames sharp and overflow-free.
 */
export function packVsmDirtyPageBudgets(
  residentSlots: number,
  dirtyPageBudget: number,
  separated: boolean
): number {
  if (!separated) return dirtyPageBudget;
  const staticBudget =
    dirtyPageBudget === 0
      ? Math.min(residentSlots, 0xffff)
      : Math.max(1, Math.min(residentSlots, dirtyPageBudget, 0xffff));
  const totalBudget = Math.min(
    resolveVsmEffectivePageBudget(residentSlots, dirtyPageBudget, true),
    0xffff
  );
  if (totalBudget <= staticBudget) return dirtyPageBudget;
  return ((totalBudget & 0xffff) << 16) | (staticBudget & 0xffff);
}

/** Bit 5 of VsmPageEntry.flags / VsmMetaEntry.flags: page is dirty ONLY from dynamic WPO casters (staticAtlasDepth valid). */
export const VSM_PAGE_FLAG_DYNAMIC_ONLY = 1 << 5; // 32
/** Bit 6 of VsmPageEntry.flags / VsmMetaEntry.flags: staticAtlasDepth holds a valid static snapshot. */
export const VSM_PAGE_FLAG_STATIC_CACHED = 1 << 6; // 64
/** Bit 1 of CasterDamage.caster_enabled.x/.y: damage belongs to the static layer. */
export const VSM_CASTER_DAMAGE_STATIC_BIT = 2;

export interface VsmFoliageWpoFrame {
  readonly enabled: boolean;
  readonly separateStaticDynamic: boolean;
  readonly origin: readonly [number, number, number];
  /** Legacy field name; positive only when the frozen physical WPO frame is active. */
  readonly disableDistance: number;
  readonly fadeRatio: number;
  readonly maxDisplacement: number;
  readonly windTicked: boolean;
  readonly windGeneration: number;
}

export const VSM_WPO_INACTIVE_FRAME: Readonly<VsmFoliageWpoFrame> = Object.freeze({
  enabled: false,
  separateStaticDynamic: false,
  origin: Object.freeze([0, 0, 0] as const),
  disableDistance: 0,
  fadeRatio: VSM_WPO_FADE_RATIO,
  maxDisplacement: 0,
  windTicked: false,
  windGeneration: 0
});

/**
 * Exact CPU mirror of WGSL `vsm_wpo_weight`.
 * The frame's positive WPO marker means that the shared physical deformation
 * is active. Camera distance must not change caster geometry relative to
 * Native visibility or world queries. Retain the old parameter slots for
 * source compatibility; page demand and swept bounds, not a distance fade,
 * limit the work.
 */
export function vsmWpoWeightCpu(
  _pivotWorld: readonly [number, number, number],
  instanceFlags: number,
  _wpoOrigin: readonly [number, number, number],
  wpoFrameActiveMarker: number,
  windMaxDisplacement: number,
  _fadeRatio = VSM_WPO_FADE_RATIO
): number {
  return (instanceFlags & GPU_INSTANCE_FLAGS.WindAnimated) !== 0 &&
    wpoFrameActiveMarker > 0 && windMaxDisplacement > 0 ? 1 : 0;
}

/**
 * Transactional 1m deadzone hysteresis for `wpoOrigin`.
 * Prevents sub-meter camera jitter from oscillating trees across `D_wpo`.
 */
export function resolveVsmWpoOriginCpu(
  committedOrigin: readonly [number, number, number] | null,
  cameraPosition: readonly [number, number, number],
  forceReset = false,
  deadzoneMeters = VSM_WPO_ORIGIN_DEADZONE_METERS
): { readonly origin: readonly [number, number, number]; readonly changed: boolean } {
  if (forceReset || committedOrigin === null) {
    return {
      origin: Object.freeze([cameraPosition[0], cameraPosition[1], cameraPosition[2]] as const),
      changed: true
    };
  }
  const dist = Math.hypot(
    cameraPosition[0] - committedOrigin[0],
    cameraPosition[1] - committedOrigin[1],
    cameraPosition[2] - committedOrigin[2]
  );
  if (!Number.isFinite(dist) || dist >= deadzoneMeters) {
    return {
      origin: Object.freeze([cameraPosition[0], cameraPosition[1], cameraPosition[2]] as const),
      changed: true
    };
  }
  return { origin: committedOrigin, changed: false };
}

/**
 * Pure CPU mirror of the 2-bit static/dynamic physical page flag transition
 * in `vsm_caster_invalidation.ts` and `vsm_page_commit.ts` for unit verification.
 */
export function vsmPageInvalidationNextFlagsCpu(
  currentFlags: number,
  staticDamage: boolean,
  dynamicDamage: boolean,
  separateStaticDynamic: boolean
): number {
  const alreadyStaticDirty = (currentFlags & 2) !== 0 && (currentFlags & VSM_PAGE_FLAG_DYNAMIC_ONLY) === 0;
  const effectiveStatic =
    staticDamage ||
    (dynamicDamage &&
      (!separateStaticDynamic || (currentFlags & VSM_PAGE_FLAG_STATIC_CACHED) === 0 || alreadyStaticDirty));
  if (effectiveStatic) {
    return ((currentFlags | 2) & ~(4 | VSM_PAGE_FLAG_DYNAMIC_ONLY | VSM_PAGE_FLAG_STATIC_CACHED)) >>> 0;
  }
  if (dynamicDamage) {
    return ((currentFlags | 2 | VSM_PAGE_FLAG_DYNAMIC_ONLY) & ~4) >>> 0;
  }
  return currentFlags >>> 0;
}

export function vsmPageCommitNextFlagsCpu(currentFlags: number, separateStaticDynamic: boolean, fullUnified = false): number {
  const cleared = currentFlags & ~(6 | VSM_PAGE_FLAG_DYNAMIC_ONLY | VSM_PAGE_FLAG_STATIC_CACHED);
  return (separateStaticDynamic && !fullUnified ? cleared | VSM_PAGE_FLAG_STATIC_CACHED : cleared) >>> 0;
}

/**
 * Shared WGSL pure function used identically across `vsm_depth_bounds`,
 * `vsm_spatial_coverage`, `shadow_tile_domain` (`cull_instances` /
 * `view_geometry_selection`), `shadow_meshlet_bounds`, `vsm_geometry`, and
 * `vsm_prepared_raster`.
 */
export const VSM_WPO_WEIGHT_WGSL = /* wgsl */ `
const VSM_PAGE_DYNAMIC_ONLY: u32 = ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u;
const VSM_PAGE_STATIC_CACHED: u32 = ${VSM_PAGE_FLAG_STATIC_CACHED}u;
const VSM_CASTER_DAMAGE_STATIC_BIT: u32 = ${VSM_CASTER_DAMAGE_STATIC_BIT}u;

fn vsm_wpo_weight(
  pivot_world: vec3f,
  instance_flags: u32,
  wpo_origin_dist: vec4f,
  wind_max_disp: f32,
  fade_ratio: f32
) -> f32 {
  // wpo_origin_dist.w is the frozen frame's active marker. xyz remains
  // available to other view-domain consumers, never to deformation weight.
  return select(0.0, 1.0,
    (instance_flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u &&
    wpo_origin_dist.w > 0.0 && wind_max_disp > 0.0);
}
`;
