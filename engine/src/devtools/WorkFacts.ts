import type { MetricDescriptor } from "./MetricCatalog.js";

const FACTS = [
  [
    "surface.programRoutes",
    "NativeSurface",
    "program",
    "Prepared native program routes, not material instances or executed GPU lanes"
  ],
  [
    "surface.dispatchCommands",
    "NativeSurface",
    "dispatch",
    "Encoded native shading dispatch commands across actual GI windows, including zero-work indirect commands"
  ],
  [
    "lighting.admittedLocalLights",
    "LocalLightWorkGenerator",
    "light",
    "Published point/spot IDs admitted to this encoded work product, not visible lights or shading evaluations"
  ],
  [
    "gi.queryRevision",
    "ScgiRenderer",
    "revision",
    "Exact query-scene revision used by the encoded SCGI transaction"
  ],
  [
    "gi.historyInputValid",
    "ScgiRenderer",
    "boolean",
    "Input previous-valid flag of the encoded SCGI transaction, not a GPU cache hit ratio"
  ],
  [
    "temporal.historyInputValid",
    "NativeTemporalSeed",
    "boolean",
    "Input identity-history validity after complete frame encoding, not per-pixel acceptance"
  ]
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
  semanticVersion: 1
}));
