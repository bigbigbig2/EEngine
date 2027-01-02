import type { MetricDescriptor } from "./MetricCatalog.js";

const FACTS = [
  ["fog.cells","FogView","cell","Camera column prefix cells; complex profiles also publish incident cells"],
  ["fog.bytes","FogView","byte","View media records and current camera joint prefix bytes"],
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
    "transparency.refractiveIndirectDraws",
    "NativeTransparency",
    "draw",
    "Encoded solid-glass refractive indirect commands including empty buckets",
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
    "temporal.historyInputValid",
    "NativeTemporalSeed",
    "boolean",
    "Input identity-history validity after complete frame encoding, not per-pixel acceptance",
  ],
  ["weather.gridPixels", "CloudView", "pixel", "Encoded half-grid pixels summed over views"],
  ["weather.historyValid", "CloudTemporal", "boolean", "Last encoded view global history validity"],
  [
    "weather.historyResetMask",
    "CloudTemporal",
    "bits",
    "Invalid bits: 1 uninitialized, 2 renderer reset, 4 key changed, 8 backwards time, 16 gap > 0.5s",
  ],
  ["weather.time", "CloudTemporal", "second", "Last encoded view sampled weather time"],
  ["weather.solarUpdated", "CloudResources", "boolean", "Last solar selection generated a new product"],
  [
    "weather.iblStage",
    "PhysicalSkyIblResources",
    "stage",
    "Last cloud IBL stage: -2 reuse, -1 bootstrap all, 0..5 stage, 6 urgent completion",
  ],
  [
    "weather.iblAge",
    "PhysicalSkyIblResources",
    "second",
    "Selected published cloud IBL age in weather seconds",
  ],
  [
    "weather.iblPublishPending",
    "PhysicalSkyIblResources",
    "boolean",
    "Complete IBL publication staged; effective only on submit",
  ],
  ["transport.worldPreparationOnly","WorldSceneQuery","count","Number of observations held only for their actual scene preparation"],
  ["transport.worldProbeCapacity","WorldProbeTransport","count","Bounded world direction probe storage, not the number of physically valid probes"],
  ["transport.worldProbeRayCapacity","WorldProbeTransport","count","Bounded actual angular ray update capacity, not the number of measured active rays"],
  ["transport.worldProbeSpatialBytes","WorldProbeSpatial","bytes","Current accounted geometry occupancy and occlusion resources"],
  ["transport.worldProbeLightingBytes","WorldProbeTransport","bytes","Current accounted directional world field and compact angular work"],
  ["transport.hddaSourceBytes","HddaSourceField","bytes","Actual accounted HDR source records, demand queues and bounded source/tail scratch"],
  ["transport.hddaSourceFaceCapacity","HddaSourceField","count","Allocated geometry face addresses, not measured active source faces"],
  ["transport.hddaSourceRayCapacity","HddaSourceField","count","Bounded actual source update event capacity, not measured submitted events"],
  ["transport.hddaSourceDemandCapacity","HddaSourceField","count","Allocated unique face demand queue capacity, not consumed or pending work"],
] as const;

export type WorkFactId = (typeof FACTS)[number][0];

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
