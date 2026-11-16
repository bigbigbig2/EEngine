import type { MetricDescriptor } from "./MetricCatalog.js";

/** Cold explicit audit profile only. No production counter buffer or shader variant. */
export const SURFACE_AUDIT_BIN_CAPACITY = 128;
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
];
export const SURFACE_AUDIT_METRICS: readonly MetricDescriptor[] = SURFACE_AUDIT_FIELDS.map((name) => ({
  id: `surface.audit.${name}`,
  owner: "SurfaceAudit",
  unit: "count",
  scalar: "u32",
  origin: "gpu",
  group: "surface-audit",
  aggregation: "last",
  semanticVersion: 1,
  definition:
    name === "recoveryEvaluations"
      ? "Predicted winner recoveries from exact bin masks: one for a uniform primitive bin tile, otherwise active pixels; not hardware instructions"
      : name.startsWith("geometryControl")
        ? `Final opaque ViewGeometry control word; decode with ViewGeometryAbi offsets, count is last window, other counters accumulate across batches: ${name}`
        : name.startsWith("sssr")
          ? `Same-command copy of the per-lobe SSSR count/indirect-argument buffer before its next overwrite: ${name}`
          : `Exact final visibility tile census: ${name}; unused bin slots are zero`,
  coverage:
    "Explicit independent census after native shading; no material, light, or VSM dynamic branch evaluation",
  source: "validation/labs/bistro-cost-map/surface-audit.mjs",
}));
