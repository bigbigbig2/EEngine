import type { RenderDebugView } from "./RenderDebugView.js";

export const NATIVE_SURFACE_DEBUG_MODE = Object.freeze({ wantedMip: 1, actualMip: 2, fallback: 3, fallbackOverlay: 4, pages: 5, baseColor: 6, normal: 7, roughness: 8, pageOverlay: 9 });
export const NATIVE_SURFACE_DEBUG_WORDS = Object.freeze({ borders: 4, mode: 6, source: 7 });
export const NATIVE_SURFACE_DEBUG_SIGNAL = Object.freeze({ absent: -1, invalid: 32, bias: 1, border: 64 });

export const NATIVE_SURFACE_DEBUG_MODES: Readonly<Partial<Record<RenderDebugView, number>>> = Object.freeze({
  "vt-wanted-mip": NATIVE_SURFACE_DEBUG_MODE.wantedMip,
  "vt-actual-mip": NATIVE_SURFACE_DEBUG_MODE.actualMip,
  "vt-fallback": NATIVE_SURFACE_DEBUG_MODE.fallback,
  "vt-fallback-overlay": NATIVE_SURFACE_DEBUG_MODE.fallbackOverlay,
  "vt-pages": NATIVE_SURFACE_DEBUG_MODE.pages,
  "base-color": NATIVE_SURFACE_DEBUG_MODE.baseColor,
  "shading-normal": NATIVE_SURFACE_DEBUG_MODE.normal,
  roughness: NATIVE_SURFACE_DEBUG_MODE.roughness,
  "vt-page-overlay": NATIVE_SURFACE_DEBUG_MODE.pageOverlay
});

export function nativeSurfaceDebugMode(view: RenderDebugView | undefined): number {
  return view === undefined ? 0 : NATIVE_SURFACE_DEBUG_MODES[view] ?? 0;
}

export function isNativeSurfaceOverlay(view: RenderDebugView | undefined): boolean {
  return view === "vt-fallback-overlay" || view === "vt-page-overlay";
}
