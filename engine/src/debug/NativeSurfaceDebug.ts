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
  giTemporalSupport: 12,
  giOverview: 13,
  opticalClassification: 14,
  opticalRadiance: 15,
  mediaTransmittance: 16,
  giProbeConfidence: 17,
  metallic: 18,
  occlusion: 19,
  emissive: 20,
  indirectDiffuse: 21,
  indirectSpecular: 22,
  directSun: 23,
  sunShadowVisibility: 24,
  directLocal: 25,
  lightingTotalSplit: 26,
  geometricNormal: 27,
  directDiffuse: 28,
  directSpecular: 29,
  mediaInscatter: 30,
  energyClosureError: 31
});
export const NATIVE_SURFACE_DEBUG_WORDS = Object.freeze({ borders: 4, mode: 6, source: 7 });
export const NATIVE_SURFACE_DEBUG_SIGNAL = Object.freeze({ absent: -1, invalid: 32, bias: 2, border: 64 });

/** Modes whose Native Surface output is a display-ready RGB, passed through as-is. */
export function isNativeSurfaceRgbDebugMode(mode: number): boolean {
  return (
    (mode >= NATIVE_SURFACE_DEBUG_MODE.baseColor && mode <= NATIVE_SURFACE_DEBUG_MODE.roughness) ||
    (mode >= NATIVE_SURFACE_DEBUG_MODE.giDiffuse && mode <= NATIVE_SURFACE_DEBUG_MODE.energyClosureError)
  );
}

/** Same predicate for WGSL, over the mode word `value`. */
export function nativeSurfaceRgbDebugModeWgsl(value: string): string {
  const m = NATIVE_SURFACE_DEBUG_MODE;
  return `((${value} >= ${m.baseColor}u && ${value} <= ${m.roughness}u) || (${value} >= ${m.giDiffuse}u && ${value} <= ${m.energyClosureError}u))`;
}

export const NATIVE_SURFACE_DEBUG_MODES: Readonly<Partial<Record<RenderDebugView, number>>> = Object.freeze({
  "vt-wanted-mip": NATIVE_SURFACE_DEBUG_MODE.wantedMip,
  "vt-actual-mip": NATIVE_SURFACE_DEBUG_MODE.actualMip,
  "vt-fallback": NATIVE_SURFACE_DEBUG_MODE.fallback,
  "vt-fallback-overlay": NATIVE_SURFACE_DEBUG_MODE.fallbackOverlay,
  "vt-pages": NATIVE_SURFACE_DEBUG_MODE.pages,
  "base-color": NATIVE_SURFACE_DEBUG_MODE.baseColor,
  "shading-normal": NATIVE_SURFACE_DEBUG_MODE.normal,
  "geometric-normal": NATIVE_SURFACE_DEBUG_MODE.geometricNormal,
  roughness: NATIVE_SURFACE_DEBUG_MODE.roughness,
  "vt-page-overlay": NATIVE_SURFACE_DEBUG_MODE.pageOverlay,
  "gi-diffuse": NATIVE_SURFACE_DEBUG_MODE.giDiffuse,
  "gi-validity": NATIVE_SURFACE_DEBUG_MODE.giValidity,
  "gi-temporal-support": NATIVE_SURFACE_DEBUG_MODE.giTemporalSupport,
  "gi-overview": NATIVE_SURFACE_DEBUG_MODE.giOverview,
  "gi-probe-confidence": NATIVE_SURFACE_DEBUG_MODE.giProbeConfidence,
  "optical-classification": NATIVE_SURFACE_DEBUG_MODE.opticalClassification,
  "optical-radiance": NATIVE_SURFACE_DEBUG_MODE.opticalRadiance,
  "media-transmittance": NATIVE_SURFACE_DEBUG_MODE.mediaTransmittance,
  "media-inscatter": NATIVE_SURFACE_DEBUG_MODE.mediaInscatter,
  metallic: NATIVE_SURFACE_DEBUG_MODE.metallic,
  occlusion: NATIVE_SURFACE_DEBUG_MODE.occlusion,
  emissive: NATIVE_SURFACE_DEBUG_MODE.emissive,
  "indirect-diffuse": NATIVE_SURFACE_DEBUG_MODE.indirectDiffuse,
  "indirect-specular": NATIVE_SURFACE_DEBUG_MODE.indirectSpecular,
  "direct-sun": NATIVE_SURFACE_DEBUG_MODE.directSun,
  "sun-shadow-visibility": NATIVE_SURFACE_DEBUG_MODE.sunShadowVisibility,
  "direct-local": NATIVE_SURFACE_DEBUG_MODE.directLocal,
  "direct-diffuse": NATIVE_SURFACE_DEBUG_MODE.directDiffuse,
  "direct-specular": NATIVE_SURFACE_DEBUG_MODE.directSpecular,
  "lighting-total-split": NATIVE_SURFACE_DEBUG_MODE.lightingTotalSplit,
  "energy-closure-error": NATIVE_SURFACE_DEBUG_MODE.energyClosureError
});

export function nativeSurfaceDebugMode(view: RenderDebugView | undefined): number {
  return view === undefined ? 0 : NATIVE_SURFACE_DEBUG_MODES[view] ?? 0;
}

export function isNativeSurfaceOverlay(view: RenderDebugView | undefined): boolean {
  return view === "vt-fallback-overlay" || view === "vt-page-overlay";
}
