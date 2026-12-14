import { VSM_FILTER_MODES, type VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { VSM_DEFERRED_INVALIDATION_BUDGET } from "../../gpu/GpuVsmProjectionAbi.js";
import {
  VSM_WPO_DEFAULT_DISABLE_DISTANCE,
  VSM_WPO_MAX_DISABLE_DISTANCE
} from "../../shaders/vsm/vsm_foliage_wpo.js";
export type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";

export const VSM_DEBUG_VIEWS = { none: 0, visibility: 1, "clip-level": 2, "page-state": 3 } as const;
export type VsmDebugView = keyof typeof VSM_DEBUG_VIEWS;

/** Device-independent tuning. Bias/legacy radius use shadow texels; PCSS size uses world units.
 * Changes apply on the next ordinary frame. Filtering never changes depth content;
 * extent changes use the existing projection epoch transaction and rebuild pages.
 * Device-negotiated capacities, page size and border stay fixed. */
export interface VsmSettings {
  /** Depth comparison offset scaled by 1-NdotL; not a normal-position offset. */
  readonly angularBiasTexels: number;
  readonly depthBiasTexels: number;
  readonly filterMode: VsmFilterMode;
  /** Diagnostic/legacy radius in shadow texels. */
  readonly filterRadiusTexels: number;
  /** World-space blocker search size and donor penumbra scale in the independent view shadow projection. */
  readonly lightSize: number;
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
  /** World-space distance from the camera beyond which WindAnimated casters
   * disable VSM WPO displacement and stay 100% rigid/cached (0 disables VSM WPO). */
  readonly wpoDisableDistance: number;
  /** Lazily maintain a separate static depth atlas layer when dynamic WPO
   * casters are active so static terrain/buildings are never re-rasterized on
   * dynamic-only wind frames. */
  readonly separateStaticDynamicCache: boolean;
  /** World-space distance from the camera beyond which AlphaTested casters
   * skip VSM shadow rasterization (0 = unlimited; opaque trunks/terrain unaffected). */
  readonly alphaTestedShadowMaxDistance: number;
  /** Multiplier applied to `shadowLodErrorTexels` for AlphaTested shadow casters
   * so distant masked foliage selects coarser shadow clusters (1.0 = identical to opaque). */
  readonly alphaTestedLodErrorScale: number;
  /** Enable Scheme A Local Light Virtual Shadow Maps (PointLight 6-face + SpotLight 1-face). */
  readonly localShadowsEnabled: boolean;
  /** Filter mode for Local Light VSM sampling ("point" | "stable-pcf" | "soft-pcss"). */
  readonly localShadowFilterMode: VsmFilterMode;
  /** World-space normal offset bias multiplier (in resolved virtual texels) for local lights. */
  readonly localShadowNormalBias: number;
  /** Minimum sun angular delta (radians) before invalidating the directional VSM cache
   * (0 = invalidate on every f32 change; default 0.002 rad prevents 24h sky cache thrashing). */
  readonly sunDirectionHysteresisRad: number;
  /** Adaptively bounds per-frame static dirty-page selection on high-density scenes
   * (> 4,096 active instances) by page-caster work product without reallocating raster buffers. */
  readonly adaptiveDirtyPageBudget: boolean;
}

export const VSM_DEFAULT_SETTINGS: Readonly<VsmSettings> = Object.freeze({
  angularBiasTexels: 1,
  depthBiasTexels: 1,
  filterMode: "stable-pcf",
  filterRadiusTexels: 1.5,
  lightSize: 1,
  clipExtentScale: 1,
  clipSelectionBias: 1,
  clipTransitionRatio: 0.16,
  debugView: "none",
  shadowLodErrorTexels: 1,
  dirtyPageBudget: VSM_DEFERRED_INVALIDATION_BUDGET,
  wpoDisableDistance: VSM_WPO_DEFAULT_DISABLE_DISTANCE,
  separateStaticDynamicCache: true,
  alphaTestedShadowMaxDistance: 0,
  alphaTestedLodErrorScale: 1,
  localShadowsEnabled: true,
  localShadowFilterMode: "soft-pcss",
  localShadowNormalBias: 1.5,
  sunDirectionHysteresisRad: 0.002,
  adaptiveDirtyPageBudget: true
});

/** Return the active filter profile. */
export function effectiveVsmFilterMode(settings: VsmSettings): VsmFilterMode {
  return settings.filterMode;
}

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
  if (!Object.prototype.hasOwnProperty.call(VSM_FILTER_MODES, next.filterMode)) {
    throw new RangeError("VSM filter mode must be point, stable-pcf or soft-pcss");
  }
  if (
    !Number.isFinite(next.filterRadiusTexels) ||
    next.filterRadiusTexels < 0 ||
    next.filterRadiusTexels > 3
  ) {
    throw new RangeError("VSM filter radius must be finite in [0, 3] shadow texels");
  }
  if (
    !Number.isFinite(next.lightSize) ||
    next.lightSize < 0 ||
    next.lightSize > 16
  ) {
    throw new RangeError("VSM light size must be finite in [0, 16]");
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
  if (
    !Number.isFinite(next.wpoDisableDistance) ||
    next.wpoDisableDistance < 0 ||
    next.wpoDisableDistance > VSM_WPO_MAX_DISABLE_DISTANCE
  ) {
    throw new RangeError(`VSM wpoDisableDistance must be finite in [0, ${VSM_WPO_MAX_DISABLE_DISTANCE}]`);
  }
  if (typeof next.separateStaticDynamicCache !== "boolean") {
    throw new RangeError("VSM separateStaticDynamicCache must be a boolean");
  }
  if (
    !Number.isFinite(next.alphaTestedShadowMaxDistance) ||
    next.alphaTestedShadowMaxDistance < 0 ||
    next.alphaTestedShadowMaxDistance > 2048
  ) {
    throw new RangeError("VSM alphaTestedShadowMaxDistance must be finite in [0, 2048]");
  }
  if (
    !Number.isFinite(next.alphaTestedLodErrorScale) ||
    next.alphaTestedLodErrorScale < 1 ||
    next.alphaTestedLodErrorScale > 16
  ) {
    throw new RangeError("VSM alphaTestedLodErrorScale must be finite in [1, 16]");
  }
  if (typeof next.localShadowsEnabled !== "boolean") {
    throw new RangeError("VSM localShadowsEnabled must be a boolean");
  }
  if (!Object.prototype.hasOwnProperty.call(VSM_FILTER_MODES, next.localShadowFilterMode)) {
    throw new RangeError("VSM localShadowFilterMode must be point, stable-pcf or soft-pcss");
  }
  if (
    !Number.isFinite(next.localShadowNormalBias) ||
    next.localShadowNormalBias < 0 ||
    next.localShadowNormalBias > 8
  ) {
    throw new RangeError("VSM localShadowNormalBias must be finite in [0, 8] shadow texels");
  }
  if (
    !Number.isFinite(next.sunDirectionHysteresisRad) ||
    next.sunDirectionHysteresisRad < 0 ||
    next.sunDirectionHysteresisRad > 0.1
  ) {
    throw new RangeError("VSM sunDirectionHysteresisRad must be finite in [0, 0.1] radians");
  }
  if (typeof next.adaptiveDirtyPageBudget !== "boolean") {
    throw new RangeError("VSM adaptiveDirtyPageBudget must be a boolean");
  }
  return Object.freeze(next);
}
