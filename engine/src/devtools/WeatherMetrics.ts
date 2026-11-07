import type { MetricDescriptor } from "./MetricCatalog.js";
import { GEOMETRY_SAMPLE_BYTES, WEATHER_COUNTER_WORDS } from "./GeometryMetrics.js";

/** Diagnostic-only u32 words. One command sample; multiple views are summed on GPU. */
export const WEATHER_SAMPLE_OFFSET = GEOMETRY_SAMPLE_BYTES;
export const WEATHER_FIELDS = [
  ["initialRays", "Initial queue length"],
  ["repairRays", "Repair queue length"],
  ["prefixAllocated", "Prefix reservation attempts including overflow"],
  ["historyAccepted", "Classification accepted a history address before phase/demand refresh"],
  ["historyInvalid", "Global history invalid"],
  ["cameraRejected", "Camera displacement/orientation rejects history"],
  ["projectionRejected", "History projection outside view"],
  ["ageRejected", "History age exhausted"],
  ["endpointRejected", "Opaque endpoint mismatch"],
  ["representativeRejected", "Invalid or mismatched representative cloud depth"],
  ["phaseRefresh", "Scheduled phase (may overlap demand or rejection)"],
  ["demandRefresh", "Current transparent demand crosses cloud (may overlap phase/rejection)"],
  ["repairNoSupport", "Reconstruction reject: no current support"],
  ["repairTransmissionRange", "Reconstruction reject: transmission range"],
  ["repairLuminanceRange", "Reconstruction reject: luminance range"],
  ["repairLuminanceOutside", "Reconstruction reject: history luminance outside neighborhood"],
  ["repairTransmissionOutside", "Reconstruction reject: history transmission outside neighborhood"],
  ["initialSteps", "Initial integration cloud_advance iterations"],
  ["initialAirUpdates", "Initial integration cloud_update_air calls"],
  ["initialSourceSteps", "Initial integration nonempty scattering steps"],
  ["initialEmptyRays", "Initial rays without cloud intervals"],
  ["repairSteps", "Repair integration cloud_advance iterations"],
  ["repairAirUpdates", "Repair integration cloud_update_air calls"],
  ["repairSourceSteps", "Repair integration nonempty scattering steps"],
  ["repairEmptyRays", "Repair rays without cloud intervals"],
  ["resolveDepthFallback", "Opaque depth mismatch invokes cloud_to_depth"],
  ["resolveDirectCloud", "Opaque depth query falls back to direct cloud integration"],
  ["resolvePrefixHit", "Opaque depth query uses a prefix page"],
  ["resolveAirOnly", "Opaque depth query intersects no cloud interval"],
  ["counterOverflow", "Diagnostic u32 reduction overflow; all weather counters invalid for this command"],
] as const;
export const WEATHER_SAMPLE_BYTES = WEATHER_FIELDS.length * 4;
if (WEATHER_FIELDS.length !== WEATHER_COUNTER_WORDS) { throw new Error("Weather diagnostic ABI word count mismatch"); }
export const WEATHER_METRICS: readonly MetricDescriptor[] = WEATHER_FIELDS.map(([name, definition]) => ({
  id: `weather.${name}`,
  owner: "CloudDiagnostics",
  unit: "count",
  definition,
  scalar: "u32",
  origin: "gpu",
  group: "weather",
  coverage: "Diagnostic shader variant; summed across encoded views; ordered rejection reasons are exclusive",
  aggregation: "sum",
  semanticVersion: 1,
  source: "CloudView / EnvironmentResolve diagnostic workgroup reduction",
}));
export function weatherWord(name: (typeof WEATHER_FIELDS)[number][0]): number {
  const index = WEATHER_FIELDS.findIndex(([field]) => field === name);
  if (index < 0) {
    throw new Error(`Unknown weather diagnostic ${name}`);
  }
  return WEATHER_SAMPLE_OFFSET / 4 + index;
}
/** One reduction per stage/workgroup. No per-step global atomics; inactive lanes participate. */
export const WEATHER_REDUCTION_WGSL = `
@group(0) @binding(33) var<storage, read_write> weather_stats: array<atomic<u32>>;
var<workgroup> weather_group: array<vec4u, 64>;
fn weather_publish(lane: u32, base: u32, value: vec4u) {
  weather_group[lane] = value;
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride = stride / 2u) {
    if lane < stride {
      weather_group[lane] += weather_group[lane + stride];
    }
    workgroupBarrier();
  }
  if lane == 0u {
    for (var c = 0u; c < 4u; c++) {
      if weather_group[0][c] != 0u {
        let value = weather_group[0][c];
        let before = atomicAdd(&weather_stats[base + c], value);
        if before > 0xffffffffu - value {
          atomicOr(&weather_stats[${weatherWord("counterOverflow")}u], 1u);
        }
      }
    }
  }
  workgroupBarrier();
}
`;
