import type { MetricDescriptor } from "./MetricCatalog.js";

const FACTS = [
  [
    "transparency.routes",
    "NativeTransparency",
    "program",
    "Unique native forward program and physical binding routes",
  ],
  [
    "transparency.indirectDraws",
    "NativeTransparency",
    "draw",
    "Encoded indirect commands including empty buckets",
  ],
  [
    "transparency.attachmentBytes",
    "NativeTransparency",
    "byte",
    "FP32 accumulation plus Reveal logical image bytes",
  ],
  [
    "surface.programRoutes",
    "NativeSurface",
    "program",
    "Prepared native program routes, not material instances or executed GPU lanes",
  ],
  [
    "surface.dispatchCommands",
    "NativeSurface",
    "dispatch",
    "Encoded native shading dispatch commands across actual program bins, including zero-work indirect commands",
  ],
  [
    "lighting.admittedLocalLights",
    "LocalLightWorkGenerator",
    "light",
    "Published point/spot IDs admitted to this encoded work product, not visible lights or shading evaluations",
  ],
  [
    "gi.queryRevision",
    "SurfelGiRenderer",
    "revision",
    "Exact query-scene revision used by the encoded Surfel GI frame",
  ],
  [
    "gi.historyInputValid",
    "SurfelGiRenderer",
    "boolean",
    "Input previous-valid flag of the encoded Surfel GI frame, not a GPU cache hit ratio",
  ],
  [
    "temporal.historyInputValid",
    "NativeTemporalSeed",
    "boolean",
    "Input identity-history validity after complete frame encoding, not per-pixel acceptance",
  ],
] as const;

export const WORK_FACTS: readonly MetricDescriptor[] = FACTS.map(([id, owner, unit, definition]) => ({
  id,
  owner,
  unit,
  definition,
  source: `${owner} actual encode receipt`,
  coverage: definition,
  group: "work",
  origin: "cpu",
  scalar: "f64",
  aggregation: "last",
  semanticVersion: 1,
}));
