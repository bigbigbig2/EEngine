import { VSM_PROFILES, type VsmQuality } from "../../gpu/GpuVsmFilterAbi.js";
export type { VsmQuality } from "../../gpu/GpuVsmFilterAbi.js";

export const VSM_DEBUG_VIEWS = {
  none: 0,
  visibility: 1,
  "clip-level": 2,
  "page-state": 3,
  "low-rate-visibility": 4,
} as const;
export type VsmDebugView = keyof typeof VSM_DEBUG_VIEWS;

/** Device-independent tuning. Biases use actual shadow texels, not world units.
 * Changes apply on the next ordinary frame. Filtering never changes depth content;
 * extent changes use the existing projection epoch transaction and rebuild pages.
 * Device-negotiated capacities, page size and border stay fixed. */
export interface VsmSettings {
  /** Depth comparison offset scaled by 1-NdotL; not a normal-position offset. */
  readonly angularBiasTexels: number;
  readonly depthBiasTexels: number;
  /** Manual fixed execution profile, default fast. Changes rebuild material
   * pipelines and the frame graph at the existing publication boundary. */
  readonly quality: VsmQuality;
  readonly clipExtentScale: number;
  /** Donor distance multiplier. >=1 retains the window containment guarantee. */
  readonly clipSelectionBias: number;
  /** Fraction of the distance shell used to blend into the next ready fine clip.
   * Emergency coarse pages never participate in this transition. */
  readonly clipTransitionRatio: number;
  readonly debugView: VsmDebugView;
  /** Maximum geometric LOD error in the finest intersected selected page texels. */
  readonly shadowLodErrorTexels: number;
  /** Bounded complete shadow pages selected for raster work per frame.
   * Prevents unbounded GPU rebuild storms while streaming geometry. */
  readonly dirtyPageBudget: number;
}

export const VSM_DEFAULT_SETTINGS: Readonly<VsmSettings> = Object.freeze({
  angularBiasTexels: 1,
  depthBiasTexels: 1,
  quality: "fast",
  clipExtentScale: 1,
  clipSelectionBias: 1,
  clipTransitionRatio: 0.16,
  debugView: "none",
  shadowLodErrorTexels: 1,
  dirtyPageBudget: 64,
});

export function resolveVsmSettings(current: VsmSettings, patch: Partial<VsmSettings>): Readonly<VsmSettings> {
  for (const key of Object.keys(patch)) {
    if (!Object.prototype.hasOwnProperty.call(VSM_DEFAULT_SETTINGS, key)) {
      throw new RangeError(`Unknown VSM setting '${key}'`);
    }
  }
  const next = { ...current, ...patch };
  if (
    !Number.isFinite(next.shadowLodErrorTexels) ||
    next.shadowLodErrorTexels <= 0 ||
    next.shadowLodErrorTexels > 8
  ) {
    throw new RangeError("VSM shadow LOD error must be finite in (0, 8] texels");
  }
  if (!Number.isFinite(next.clipSelectionBias) || next.clipSelectionBias < 1 || next.clipSelectionBias > 8) {
    throw new RangeError("VSM clip selection bias must be finite in [1, 8]");
  }
  for (const key of ["angularBiasTexels", "depthBiasTexels"] as const) {
    if (!Number.isFinite(next[key]) || next[key] < 0 || next[key] > 16) {
      throw new RangeError(`VSM ${key} must be finite in [0, 16]`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(VSM_PROFILES, next.quality)) {
    throw new RangeError("VSM quality must be fast or quality");
  }
  if (!Number.isFinite(next.clipExtentScale) || next.clipExtentScale < 0.25 || next.clipExtentScale > 4) {
    throw new RangeError("VSM clip extent scale must be finite in [0.25, 4]");
  }
  if (
    !Number.isFinite(next.clipTransitionRatio) ||
    next.clipTransitionRatio < 0 ||
    next.clipTransitionRatio > 0.35
  ) {
    throw new RangeError("VSM clip transition ratio must be finite in [0, 0.35]");
  }
  if (!Object.prototype.hasOwnProperty.call(VSM_DEBUG_VIEWS, next.debugView)) {
    throw new RangeError("Unknown VSM debug view");
  }
  if (!Number.isInteger(next.dirtyPageBudget) || next.dirtyPageBudget < 1 || next.dirtyPageBudget > 2048) {
    throw new RangeError("VSM dirtyPageBudget must be an integer in [1, 2048]");
  }
  return Object.freeze(next);
}
