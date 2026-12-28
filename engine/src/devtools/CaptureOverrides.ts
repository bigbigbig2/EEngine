// Capture-only amortization overrides (render diagnostics v3, D4 merged card part B; approved 2026-12-09).
//
// Module revert switches (lighting / shading architecture §8.1 rule 2, 2026-12-10): every image-changing change of
// an M-module registers `revert.<module>-<change>` here; armed = the pre-change path, unarmed = production. The V3
// exam attributes a regression by arming them one at a time on the failing poses only (quick/run.mjs --override).
//
// Production owners keep their amortization / throttling heuristics hard-wired. For the knob sweep and the T2
// engine reference mode, the devtools ECP diagnostic capture (visual.set_capture_overrides) can arm a set of
// "amortization off" switches. Each owner reads its switch with one module-level boolean test; while nothing is
// armed (every normal run: Off / Live, and any page without the ECP diagnostic capture) the read returns false
// and the owner's code path is byte-for-byte the production path. No setting, constructor option or exported
// renderer API changes: the switches are not part of the external ABI and are an altered workload by contract
// (the diagnostics ledger records the armed set next to every measurement).

/** Every owner switch. `true` in the armed set = that amortization is disabled (full rate). */
export const CAPTURE_OVERRIDE_IDS = Object.freeze([
  "gi.screen-probe-checkerboard",
  "gi.surface-cache-birth",
  "gi.world-sdf-compose-throttle",
  "sssr.checkerboard",
  "sssr.secondary-capacity",
  "vsm.strided-receiver-demand",
  "vt.bc7-transcode-rate",
  "vt.feedback-rate",
  "geometry.page-streaming-mod8",
  "ao.vbao-noise-rotation",
  // M6 T2 zero-amortization reference cleanliness overrides (mipBias=0, zero-history jittered post_translucency_hdr)
  "t2.mip-bias-zero",
  "t2.taa-passthrough",
  // M1 GI surface cache / screen probes (revert = pre-change path, lighting architecture §8.1 rule 2)
  "revert.gi-probe-clamps",
  "revert.gi-screen-diffuse",
  "revert.gi-sh-exact",
  "revert.gi-relief-dc",
  "revert.gi-hit-neighbor",
  "revert.gi-cache-rate",
  "revert.gi-cache-vsm",
  "revert.gi-cache-service-debt",
  // M1 R1–R6 & queue/birth convergence (2026-12-10..11 code-first refactor)
  "revert.gi-cache-multiray",
  "revert.gi-cache-window",
  "revert.gi-cache-vsm-exact",
  "revert.gi-cache-lit-priority",
  "revert.gi-cache-still",
  "revert.gi-cache-local-light",
  "revert.gi-cache-queue",
  "revert.gi-probe-lag",
  // M2 composition layer C1 + C3 (2026-12-11: single occlusion, single-source diffInd, dielectric diffuse energy)
  "revert.comp-single-ao",
  "revert.comp-single-diff",
  "revert.comp-dielectric-energy",
  // M3 direct lighting & dynamic shadow defects (2026-12-11: Q9/Q10/S1, PCSS umbra cost, dynamic object/light VSM & TAA unlock)
  "revert.direct-local-vsm-normal-bias",
  "revert.direct-local-pcss-umbra",
  "revert.vsm-requested-dirty-priority",
  "revert.vsm-local-dynamic-invalidation",
  "revert.taa-shadow-shift-unlock",
  // M4 reflection hit lighting (§7.3 A) & composition layer C2 (2026-12-11: single convex specInd, no diffuse-as-spec)
  "revert.refl-hit-lighting",
  /** Disable sparse-tile post-temporal glossy reflection spatial polish pass (`Refl/SpatialPolish`). */
  "revert.refl-spatial-polish",
  "revert.comp-single-spec",
  // Card E H31: legacy noise-dependent clamps (8/24 soft-knee, 24.0 ray lum clamp, Pass 4 brightest-tap rejection)
  "revert.gi-h31-bias",
  /** Disable directional Sun -> Glossy/Metallic -> Diffuse GI bounce in screen probes. */
  "revert.gi-probe-sun-spec",
  // Card F: SHaRC 2.0 fast/slow dual-window reset, Local VSM dynamic pages/seams/terminator, OBB/mip0 SDF, plane upsample
  "revert.gi-sharc-dual-window",
  "revert.local-vsm-dynamic-f2",
  "revert.local-vsm-terminator-f4",
  "revert.gi-local-obb-sdf-f5",
  "revert.half-gi-plane-upsample-f6",
  // V2 P1 reflection Hit Lighting A/B & single-contribution fixed-ray ablation switches
  "revert.p1-refl-hit-light",
  "revert.p1-hl-emissive",
  "revert.p1-hl-sun",
  "revert.p1-hl-local",
  "revert.p1-hl-indirect",
  // M1 OpenPBR 1.1 closure pool & micro-geometry A/B liveness switches
  "revert.m1-openpbr-closure",
  "revert.m1-spec-aa",
  "revert.m1-khr-specular",
  // M2 direct lighting & shadows A/B liveness & ABBA switches
  "revert.m2-sun-contact-decouple",
  "revert.m2-sun-temporal-reproj",
  "revert.m2-megalights-roofline",
  "revert.m2-local-vsm-seam",
  "revert.m2-shv-decouple-fog",
  // M2 quality rework (soft-shadow dilation, PCSS/denoise/dynamic-mip, sun edge/lag, MegaLightsV2 local)
  "revert.m2f-local-vsm-dilation",
  "revert.m2f-local-vsm-pcss-quality",
  "revert.m2f-sun-shadow-edge",
  "revert.m2f-megalights-local",
  "revert.transport-direct-demand-skip",
  "revert.transport-exact-zero-alpha",
  "revert.transport-exact-query-staging",
  "revert.transport-shared-exact-pass",
  "revert.transport-certified-query-wave",
  "revert.transport-coverage-fanout",
  "revert.transport-secondary-fanout",
  "revert.transport-owner-first",
  "candidate.transport-optical-reconnect",
  "candidate.transport-current-glass-pilots",
  "transport.enable-static-optical-history",
  "revert.transport-chart-reconstruction",
  "revert.transport-lumen-field",
  // Retained compatibility override ID; production uses the unified scene lighting field by default.
  "candidate.transport-brick-field",
  "revert.sun-smrt-primary",
  "candidate.transport-physical-chart",
  "revert.transport-material-attribute-demand",
  "revert.transport-screen-candidate",
  "revert.transport-adaptive-stratum",
  "transport.enable-static-reflection-estimator",
  "revert.transport-canonical-coverage-profile",
  "revert.transport-exact-secondary-uber",
  "revert.transport-linked-secondary-routes",
  "revert.transport-linked-coverage-routes",
  "revert.transport-coverage-clear",
  "revert.gi-receiver-budget",
  // M3 near-field 32-bit VBAO & multi-bounce unbiased diffuse GI (SHaRC 2.0 + ScreenProbes + Merged-CWBVH-8)
  "revert.m3-vbao-fixes",
  "revert.m3-gi-energy-conservation",
  "revert.m3-gi-cwbvh8",
  "revert.m3-gi-dynamic-shading",
  "revert.m3-gi-roofline-split",
  // M4 hybrid specular reflections & full-roughness C1 continuity (adaptive full-rate, 64-bin compact, HitLight/ShadeWorld, multi-level A-Trous + clearcoat base)
  "revert.m4-full-rate-res",
  "revert.m4-roughness-c1",
  "revert.m4-64bin-compact",
  "revert.r4-hit-visibility-reuse",
  "revert.r4-secondary-batch-plan",
  "revert.r4-mirror-continuation",
  "revert.m4-atrous-clearcoat",
  "revert.m4-history-nearest",
  "revert.m4-fast-bilinear",
  "revert.m4-primary-motion",
  "revert.m4-secondary-motion",
  "revert.m4-secondary-temporal",
  "revert.m4-secondary-cone",
  "revert.m4-secondary-producer",
  "revert.m4-secondary-consumer",
  "revert.m4-secondary-bilinear",
  "revert.m4-confidence-composite",
  "revert.m4-gi-roughness-cap",
  // M5 physical atmosphere, volumetric clouds/fog, WorldWeatherClipmap water-film & solid/thin/nested glass + caustics
  "revert.m5-glass-refraction",
  "revert.m5-caustics",
  "revert.m5-clouds-ibl",
  "revert.m5-froxel-gi-off",
  "revert.m5-weather-clipmap-coat",
  // M6 unified temporal reconstruction (1:1 TAA / Native TSR v2), optical virtual motion, dual-gated RCAS, R5 motion reprojection
  "revert.m6-unified-tsr",
  "revert.m6-resurrection-history",
  "revert.m6-optical-vmotion",
  "revert.m6-edge-rcas",
  "revert.m6-r5-motion-reproj",
  // M6 cross-module upstream fixes (M3 off-frustum local light ScreenProbe flush guard; M4 clearcoat secondary tile overflow fallback + fast-sweep bilinear)
  "revert.m3-gi-offfrustum-light",
  "revert.m4-clearcoat-overflow-fallback",
  "revert.r5-receiver-coarse",
  "revert.r5-receiver-direct",
  "revert.gi-complete-current-receiver",
  "revert.gi-complete-probe-spatial-support",
  "revert.gi-balanced-current-moments",
  // Core Reset Transport physical qualification switches
  "transport.disable-provisional-gi-gap",
  "revert.transport-caustic-demand-truncate",
  "transport.disable-caustic-demand-culling",
  "candidate.transport-secondary-broad-sdf",
  "candidate.transport-screen-broad-sdf",
  "candidate.transport-refl-coarse-sdf"
] as const);

export type CaptureOverrideId = (typeof CAPTURE_OVERRIDE_IDS)[number];

const KNOWN: ReadonlySet<string> = new Set(CAPTURE_OVERRIDE_IDS);
let armed = false;
const off = new Set<CaptureOverrideId>();
let revision = 0;

/** Owner read: true only while the diagnostic capture has armed this switch. */
export function captureAmortizationOff(id: CaptureOverrideId): boolean {
  return armed && off.has(id);
}

/** Whole-product scene lighting field selector. Enabled by default in
 * production rendering; arming `revert.transport-lumen-field` selects the
 * independent reference path for A/B verification. */
export function captureSceneFieldCandidate(): boolean {
  return !captureAmortizationOff("revert.transport-lumen-field");
}

/** Arms exactly the given set (replaces any previous set). Unknown ids are rejected, not ignored. */
export function armCaptureOverrides(ids: readonly string[]): { armed: boolean; off: CaptureOverrideId[]; revision: number } {
  const unknown = ids.filter((id) => !KNOWN.has(id));
  if (unknown.length) throw new Error(`Unknown capture override(s): ${unknown.join(", ")}`);
  off.clear();
  for (const id of ids) off.add(id as CaptureOverrideId);
  armed = off.size > 0;
  revision++;
  return captureOverrideState();
}

export function clearCaptureOverrides(): { armed: boolean; off: CaptureOverrideId[]; revision: number } {
  off.clear();
  armed = false;
  revision++;
  return captureOverrideState();
}

export function captureOverrideState(): { armed: boolean; off: CaptureOverrideId[]; revision: number } {
  return { armed, off: [...off], revision };
}

export function captureOverrideRevision(): number {
  return revision;
}
