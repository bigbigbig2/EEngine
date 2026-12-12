// The 14 phenomenon keys of the Cycles look-parity scorecard. Single list for JS consumers; it must equal
// compare-metrics.py PHENOMENA (checked by tools/tests/diagnostics-evidence-set.test.mjs).
export const PHENOMENA_KEYS = Object.freeze([
  "soft-shadow",
  "contact-shadow",
  "color-bleed",
  "multi-bounce",
  "sky-falloff",
  "roughness-continuity",
  "metal-reflection",
  "clearcoat",
  "specular-occlusion",
  "local-lights",
  "emissive-lighting",
  "transparency",
  "texture-detail",
  "artifacts"
]);

/** Scorecard judgements a human can enter on ab.html. */
export const CARD_STATES = Object.freeze(["到位", "接近", "差距大", "不适用"]);
