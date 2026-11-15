import type { MetricDescriptor } from "./MetricCatalog.js";

/** Cold explicit audit profile only. No production counter buffer or shader variant. */
export const SURFACE_AUDIT_BIN_CAPACITY = 128;
/** Appended to preserve the existing cold census offsets. Candidate counts are
 * observations of the current full-rate image, not a production rate proof. */
export const BPP_CENSUS_FIELDS = [
  "bppValidQuads",
  "bppPartialQuads",
  "bppIdentityBoundaryQuads",
  "bppMaskQuads",
  "bppDynamicQuads",
  "bppMotionQuads",
  "bppReceiverUnknownQuads",
  "bppNormalRoughnessQuads",
  "bppRadianceBoundaryQuads",
  "bppCandidateQuads",
  "bppGeometryUpperQuads",
  ...Array.from({ length: SURFACE_AUDIT_BIN_CAPACITY }, (_, bin) => `bppCandidateBin${bin}Quads`),
  ...Array.from({ length: SURFACE_AUDIT_BIN_CAPACITY }, (_, bin) => `bppUpperBin${bin}Quads`)
];
export const BPP_CENSUS_WORD_OFFSET = 367;
export const SURFACE_AUDIT_FIELDS = [
  "emptyTiles",
  "fullTiles",
  "partialTiles",
  "validPixels",
  "invalidPixels",
  "primitive1Tiles",
  "primitive2Tiles",
  "primitive3to4Tiles",
  "primitive5to8Tiles",
  "primitive9to16Tiles",
  "primitive17plusTiles",
  "primitiveTileOccurrences",
  "broadcastGroups",
  "mixedGroups",
  "recoveryEvaluations",
  "activeGroups",
  ...Array.from({ length: SURFACE_AUDIT_BIN_CAPACITY }, (_, bin) => `bin${bin}Pixels`),
  ...Array.from({ length: SURFACE_AUDIT_BIN_CAPACITY }, (_, bin) => `bin${bin}Tiles`),
  "sssrBaseRays",
  "sssrBaseTiles",
  "sssrCoatRays",
  "sssrCoatTiles",
  "sssrBaseGroupsX",
  "sssrBaseGroupsY",
  "sssrBaseGroupsZ",
  "sssrCoatGroupsX",
  "sssrCoatGroupsY",
  "sssrCoatGroupsZ",
  ...Array.from({ length: 65 }, (_, pixels) => `active${pixels}Tiles`),
  ...Array.from({ length: 20 }, (_, word) => `geometryControlWord${word}`),
  ...BPP_CENSUS_FIELDS
];
export const SURFACE_AUDIT_METRICS: readonly MetricDescriptor[] = SURFACE_AUDIT_FIELDS.map((name) => ({
  id: `surface.audit.${name}`,
  owner: "SurfaceAudit",
  unit: "count",
  scalar: "u32",
  origin: "gpu",
  group: name.startsWith("bpp") ? "bpp-census" : "surface-audit",
  aggregation: "last",
  semanticVersion: 1,
  definition: name.startsWith("bpp")
    ? `B++ cold census, disjoint first-rejection reasons; current full-rate image candidate, not future sparse eligibility or VT residency proof: ${name}`
    : name === "recoveryEvaluations"
      ? "Predicted winner recoveries from exact bin masks: one for a uniform primitive bin tile, otherwise active pixels; not hardware instructions"
      : name.startsWith("geometryControl")
        ? `Final opaque ViewGeometry control word; decode with ViewGeometryAbi offsets, count is last window, other counters accumulate across batches: ${name}`
        : name.startsWith("sssr")
          ? `Same-command copy of the per-lobe SSSR count/indirect-argument buffer before its next overwrite: ${name}`
          : `Exact final visibility tile census: ${name}; unused bin slots are zero`,
  coverage:
    "Explicit independent census after native shading; no material, light, or VSM dynamic branch evaluation",
  source: "validation/labs/bistro-cost-map/surface-audit.mjs"
}));
