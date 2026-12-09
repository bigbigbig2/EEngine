import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";

export const SPONZA_CENTER = [-0.484151390183456, 5.211963168697533, -0.3095244287641208] as const;

// Scheme S GI, performance profile (half-resolution D), on by default.
export const SPONZA_GI = globalIlluminationSettings({ enabled: true, profile: "performance" });

// Display adjustment only: photographic GT7 (0.18 -> sRGB 117/255) requires 0 EV display boost.
export const SPONZA_PRESENTATION_EV = 0;

/**
 * Interactive exposure: eye adaptation (auto), measured 2026-11-21 on the live
 * meter (log2 un-pre-exposed luminance; the target is highlight-limited in all
 * three poses, i.e. max(metered, p98 - 2 stops)):
 *   atrium  target -4.54  (fixed 5 = -4.85)   arcade target -9.39 (metered -11.1)
 *   upper   target -9.61
 * - keyValue 0.215 reproduces the authored atrium look of fixed exposure 5
 *   (default 0.18 lands 0.25 stop darker).
 * - The histogram keeps the engine range (-12..16), so the meter is exact.
 *   minAdaptedLogLuminance -10 is only the adaptation floor (UE min EV): the
 *   eye may adapt to every covered space here, but not to near-black corners.
 * - compensationCurve keeps dark spaces darker than a full adaptation, as the
 *   eye does: -0.75 EV at -9.5 rising to 0 EV at -5 (the sunlit atrium).
 *   Measured with this preset (full-range meter): atrium adapted -4.54, 0 EV,
 *   exposure 5.0; arcade metered -11.56, adapted -10 (floor), -0.75 EV,
 *   exposure 131 (0 EV would be 220).
 * - speedUp 3 / speedDown 1.5 per second (exponential, log domain): stepping
 *   into the sun settles 95% in ~1 s, into shade in ~2 s.
 * 2026-11-22 retune (recording 20261122_021345: turning from the sunlit court back
 * into the same shaded room dropped the image ~2.6 stops for 1.5-2 s; a sunlit
 * patch at the image border darkened the whole frame; the target jumped while the
 * sunlit area crossed 2% of the image). Not re-measured on the live meter:
 * - low/high 0.5 / 0.9: the meter no longer reads only the brightest 40%.
 * - highlightHeadroom 2 -> 2.5, highlightBand 0.03: the highlight protection reads
 *   the mean of ranks 0.95..1 and so follows the sunlit area smoothly.
 * - meteringCenterWeight 0.5: a border opening counts about half as much.
 * - minAdaptedLogLuminance -10 -> -11: the arcades (metered -11.1..-11.6) adapt
 *   most of the way; compensation -0.75 -> -0.6 EV at -9.5. (A first retune used
 *   -11.5 / -0.4: the arcades came out ~1.8 stops brighter than before and exposed
 *   the GI noise of moving probes in shade; recording 20261122_024715.)
 * - speedDown 1.5 -> 2: back into shade settles 95% in ~1.5 s.
 * The sunlit atrium may come out up to ~0.5 stop brighter than fixed exposure 5
 * (headroom +0.5); highlightHeadroom 2 or a negative bright curve EV restores it.
 * All metering fields are live (Renderer.setExposureSettings); only auto vs
 * fixed needs a reload. Validation captures (?performanceCapture,
 * ?fixedExposure) keep the fixed exposure their evidence was recorded with;
 * ?exposure=auto|fixed overrides.
 */
export const SPONZA_EXPOSURE = Object.freeze({
  mode: "auto" as "auto" | "fixed",
  fixedExposure: 5,
  settings: Object.freeze({
    lowPercentile: 0.5,
    highPercentile: 0.9,
    highlightHeadroom: 2.6,
    highlightBand: 0.03,
    meteringCenterWeight: 0.5,
    keyValue: 0.22,
    minAdaptedLogLuminance: -11,
    maxAdaptedLogLuminance: 16,
    compensationCurve: Object.freeze([
      Object.freeze([-9.5, -0.25] as const),
      Object.freeze([-5, 0] as const)
    ]) as readonly (readonly [number, number])[],
    speedUp: 3,
    speedDown: 2
  })
});

export const SPONZA_RESOURCE_BUDGET = Object.freeze({
  geometryCapacityBytes: 512 * 1024 ** 2,
  metadataBytes: 32 * 1024 ** 2,
  note: "Explicit capacity, not a 4 GB adapter guarantee; effect and retirement bytes are additional"
});

export const SPONZA_VIEWS = Object.freeze({
  // three.js XYZ Euler (1.6505, -1.5008, 1.6507), transformed local -Z.
  atrium: {
    position: [-10.25, 4.99, 0.4],
    target: [-9.252448742839027, 5.059717150238534, 0.40556850960120605]
  },
  arcade: { position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  upper: { position: [-9, 5, 3.5], target: [5, 2, 0] }
} satisfies Record<string, { position: [number, number, number]; target: [number, number, number] }>);
