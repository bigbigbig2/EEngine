import type { RenderDebugView } from "./RenderDebugView.js";

export const NATIVE_SURFACE_DEBUG_MODE = Object.freeze({
  wantedMip: 1,
  actualMip: 2,
  fallback: 3,
  fallbackOverlay: 4,
  pages: 5,
  baseColor: 6,
  normal: 7,
  roughness: 8,
  pageOverlay: 9,
  giDiffuse: 10,
  giValidity: 11,
  giSkyVisibility: 12,
  giIndirectUsed: 13,
  giSkyIblDiffuse: 14,
  giHistoryReject: 15,
  giCachedRays: 16,
  giProbeConfidence: 17,
  metallic: 18,
  occlusion: 19,
  emissive: 20,
  indirectDiffuse: 21,
  indirectSpecular: 22,
  directSun: 23,
  sunShadowVisibility: 24,
  directLocal: 25,
  lightingTotalSplit: 26
});
export const NATIVE_SURFACE_DEBUG_WORDS = Object.freeze({ borders: 4, mode: 6, source: 7 });
export const NATIVE_SURFACE_DEBUG_SIGNAL = Object.freeze({ absent: -1, invalid: 32, bias: 2, border: 64 });

/** Modes whose Native Surface output is a display-ready RGB, passed through as-is. */
export function isNativeSurfaceRgbDebugMode(mode: number): boolean {
  return (
    (mode >= NATIVE_SURFACE_DEBUG_MODE.baseColor && mode <= NATIVE_SURFACE_DEBUG_MODE.roughness) ||
    (mode >= NATIVE_SURFACE_DEBUG_MODE.giDiffuse && mode <= NATIVE_SURFACE_DEBUG_MODE.lightingTotalSplit)
  );
}

/** Same predicate for WGSL, over the mode word `value`. */
export function nativeSurfaceRgbDebugModeWgsl(value: string): string {
  const m = NATIVE_SURFACE_DEBUG_MODE;
  return `((${value} >= ${m.baseColor}u && ${value} <= ${m.roughness}u) || (${value} >= ${m.giDiffuse}u && ${value} <= ${m.lightingTotalSplit}u))`;
}

export const NATIVE_SURFACE_DEBUG_MODES: Readonly<Partial<Record<RenderDebugView, number>>> = Object.freeze({
  "vt-wanted-mip": NATIVE_SURFACE_DEBUG_MODE.wantedMip,
  "vt-actual-mip": NATIVE_SURFACE_DEBUG_MODE.actualMip,
  "vt-fallback": NATIVE_SURFACE_DEBUG_MODE.fallback,
  "vt-fallback-overlay": NATIVE_SURFACE_DEBUG_MODE.fallbackOverlay,
  "vt-pages": NATIVE_SURFACE_DEBUG_MODE.pages,
  "base-color": NATIVE_SURFACE_DEBUG_MODE.baseColor,
  "shading-normal": NATIVE_SURFACE_DEBUG_MODE.normal,
  roughness: NATIVE_SURFACE_DEBUG_MODE.roughness,
  "vt-page-overlay": NATIVE_SURFACE_DEBUG_MODE.pageOverlay,
  "gi-diffuse": NATIVE_SURFACE_DEBUG_MODE.giDiffuse,
  "gi-validity": NATIVE_SURFACE_DEBUG_MODE.giValidity,
  "gi-sky-visibility": NATIVE_SURFACE_DEBUG_MODE.giSkyVisibility,
  "gi-indirect-used": NATIVE_SURFACE_DEBUG_MODE.giIndirectUsed,
  "gi-sky-ibl-diffuse": NATIVE_SURFACE_DEBUG_MODE.giSkyIblDiffuse,
  "gi-history-reject": NATIVE_SURFACE_DEBUG_MODE.giHistoryReject,
  "gi-cached-rays": NATIVE_SURFACE_DEBUG_MODE.giCachedRays,
  "gi-probe-confidence": NATIVE_SURFACE_DEBUG_MODE.giProbeConfidence,
  metallic: NATIVE_SURFACE_DEBUG_MODE.metallic,
  occlusion: NATIVE_SURFACE_DEBUG_MODE.occlusion,
  emissive: NATIVE_SURFACE_DEBUG_MODE.emissive,
  "indirect-diffuse": NATIVE_SURFACE_DEBUG_MODE.indirectDiffuse,
  "indirect-specular": NATIVE_SURFACE_DEBUG_MODE.indirectSpecular,
  "direct-sun": NATIVE_SURFACE_DEBUG_MODE.directSun,
  "sun-shadow-visibility": NATIVE_SURFACE_DEBUG_MODE.sunShadowVisibility,
  "direct-local": NATIVE_SURFACE_DEBUG_MODE.directLocal,
  "lighting-total-split": NATIVE_SURFACE_DEBUG_MODE.lightingTotalSplit
});

export function nativeSurfaceDebugMode(view: RenderDebugView | undefined): number {
  return view === undefined ? 0 : NATIVE_SURFACE_DEBUG_MODES[view] ?? 0;
}

export function isNativeSurfaceOverlay(view: RenderDebugView | undefined): boolean {
  return view === "vt-fallback-overlay" || view === "vt-page-overlay";
}
