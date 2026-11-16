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
  ["cameraRejected", "Retired global camera reject (v2 always zero; projection/endpoint qualify per pixel)"],
  ["projectionRejected", "History projection outside view"],
  ["ageRejected", "History age exhausted"],
  ["endpointRejected", "Opaque endpoint mismatch"],
  ["representativeRejected", "Invalid or mismatched representative cloud depth"],
  ["phaseRefresh", "Scheduled phase (may overlap demand or rejection)"],
  ["demandRefresh", "Current transparent demand crosses cloud (may overlap phase/rejection)"],
  ["repairNoSupport", "Reconstruction reject: no current support"],
  ["repairTransmissionRange", "Motion plus broad cloud boundary: representative-depth parallax repair (v2)"],
  ["repairLuminanceRange", "Retired high luminance range repair (v2 always zero)"],
  ["repairLuminanceOutside", "Retired luminance outside repair (v2 always zero)"],
  ["repairTransmissionOutside", "Invalid numeric reconstruction repair (v2); v1 was transmission-outside"],
  ["initialSteps", "Initial integration density cells"],
  ["initialAirUpdates", "Initial integration cloud_update_air calls"],
  ["initialSourceSteps", "Initial integration nonempty scattering steps"],
  ["initialEmptyRays", "Initial rays without cloud intervals"],
  ["repairSteps", "Repair integration density cells"],
  ["repairAirUpdates", "Repair integration cloud_update_air calls"],
  ["repairSourceSteps", "Repair integration nonempty scattering steps"],
  ["repairEmptyRays", "Repair rays without cloud intervals"],
  ["resolveDepthFallback", "Opaque endpoint classifier queues complete current transport outside Resolve"],
  ["resolveDirectCloud", "Opaque endpoint repair uses direct joint integration"],
  ["resolvePrefixHit", "Opaque endpoint repair uses a transparent prefix page"],
  ["resolveAirOnly", "Opaque endpoint repair intersects no joint media interval"],
  ["initialOpticalSteps", "initial joint optical substeps"],
  ["initialZeroCells", "initial strict zero density cell visits"],
  ["initialClearRuns", "initial merged clear air runs"],
  ["initialAirCandidates", "initial air refinement candidate tests"],
  ["initialAirMacros", "initial accepted air macros"],
  ["initialAirUnconverged", "initial varying minimum-scale air leaves"],
  ["initialAirEndpoints", "initial Bruneton endpoint evaluations"],
  ["initialSecondarySamples", "initial local sun/ground density samples"],
  ["repairOpticalSteps", "repair joint optical substeps"],
  ["repairZeroCells", "repair strict zero density cell visits"],
  ["repairClearRuns", "repair merged clear air runs"],
  ["repairAirCandidates", "repair air refinement candidate tests"],
  ["repairAirMacros", "repair accepted air macros"],
  ["repairAirUnconverged", "repair varying minimum-scale air leaves"],
  ["repairAirEndpoints", "repair Bruneton endpoint evaluations"],
  ["repairSecondarySamples", "repair local sun/ground density samples"],
  ["currentSupportSamples", "Qualified phase lattice taps"],
  ["reconstructionPixels", "Pixels seeking reconstruction"],
  ["lowSupportPixels", "Reconstruction with fewer than three qualified taps"],
  ["invalidReconstruction", "Nonfinite reconstruction routed to complete current repair"],
  ["luminanceClipped", "History luminance clipped to current moment box"],
  ["transmissionClipped", "History transmission clipped to current moment box"],
  ["cloudHistoryPixels", "Reconstructed cloud-hit history pixels"],
  ["airHistoryPixels", "Reconstructed no-cloud history pixels"],
  ["parallaxRepair", "Motion plus broad cloud boundary requires complete current integration"],
  ["reservedQ2a", "Opaque endpoint camera joint prefix hits (N4)"],
  ["reservedQ2b", "Reserved diagnostic word, always zero"],
  ["reservedQ2c", "Reserved diagnostic word, always zero"],
  ["counterOverflow", "Diagnostic u32 reduction overflow; all weather counters invalid for this command"]
] as const;
export const WEATHER_SAMPLE_BYTES = WEATHER_FIELDS.length * 4;
if (WEATHER_FIELDS.length !== WEATHER_COUNTER_WORDS) {
  throw new Error("Weather diagnostic ABI word count mismatch");
}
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
  semanticVersion: 3,
  source: "CloudView / WeatherEndpoints / EnvironmentResolve diagnostic workgroup reduction"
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
