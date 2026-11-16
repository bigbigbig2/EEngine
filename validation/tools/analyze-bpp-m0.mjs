import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const directory = resolve(process.argv[2]);
const load = async (name) => JSON.parse(await readFile(resolve(directory, name + ".json"), "utf8"));
const index = await load("index");
if (index.failure || index.errors.length || index.sourceChanged.length || index.cleanupFailure) {
  throw Error("M0 capture failed; preserve original artifacts before diagnosis");
}
const distribution = (values) => {
  if (!values.length || values.some((value) => !Number.isFinite(value)))
    throw Error("Missing finite samples");
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]
  };
};
const output = {
  schema: "bpp-m0-cost-census-v1",
  baselineOnly: true,
  windows: [],
  qualification: "No GPU cost weights or future sparse-kernel tax measured; no performance approval"
};
const directoryInfo = await load("surface-directory");
for (const window of index.windows) {
  const row = await load(window.name);
  if (
    row.intervals.length === 0 ||
    row.intervals.length !== row.canonical.frames.length ||
    row.intervals.some((i) => !i.complete)
  ) {
    throw Error("Incomplete GPU intervals");
  }
  const scopes = new Map(row.canonical.catalogs.scopes.map((scope) => [scope.id, scope]));
  const byScope = {};
  for (const frame of row.canonical.frames) {
    const frameScopes = {};
    for (const timing of frame.timings) {
      if (
        timing.status !== "available" ||
        timing.durationMs === null ||
        timing.scopeId === 227 ||
        scopes.get(timing.scopeId)?.domain !== "gpu"
      )
        continue;
      frameScopes[timing.scopeId] = (frameScopes[timing.scopeId] ?? 0) + timing.durationMs;
    }
    for (const [id, duration] of Object.entries(frameScopes)) (byScope[id] ??= []).push(duration);
  }
  const result = {
    name: window.name,
    kind: row.kind,
    command: distribution(row.intervals.map((i) => i.commandMs)),
    productionUnion: distribution(row.intervals.map((i) => i.productionUnionMs)),
    scopes: Object.fromEntries(
      Object.entries(byScope).map(([id, values]) => [
        id,
        {
          name: scopes.get(Number(id))?.name ?? scopes.get(Number(id))?.label,
          ...distribution(values)
        }
      ])
    ),
    renderSync: distribution(row.attempts.filter((a) => a.after > a.before).map((a) => a.end - a.at)),
    submit: distribution(row.submits.map((s) => s.submitCpuMs)),
    vt: row.after.report.texture?.virtual?.demand ?? null,
    geometry: row.after.report.geometryPages
  };
  if (row.kind === "workload") {
    const metrics = row.canonical.frames.map((frame) =>
      Object.fromEntries(
        frame.metrics
          .filter((metric) => metric.status === "available")
          .map((metric) => [metric.metricId, metric.value])
      )
    );
    const mean = (name) => distribution(metrics.map((m) => m["surface.audit." + name])).mean;
    const names = [
      "validPixels",
      "invalidPixels",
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
      "bppGeometryUpperQuads"
    ];
    const counts = Object.fromEntries(names.map((name) => [name, mean(name)]));
    for (const m of metrics) {
      const get = (name) => m["surface.audit." + name];
      const reasons = names.slice(4, 12).reduce((n, name) => n + get(name), 0);
      const candidateSum = Array.from({ length: 128 }, (_, bin) => get(`bppCandidateBin${bin}Quads`)).reduce(
        (a, b) => a + b,
        0
      );
      const upperSum = Array.from({ length: 128 }, (_, bin) => get(`bppUpperBin${bin}Quads`)).reduce(
        (a, b) => a + b,
        0
      );
      const binPixels = Array.from({ length: 128 }, (_, bin) => get(`bin${bin}Pixels`)).reduce(
        (a, b) => a + b,
        0
      );
      if (
        get("bppValidQuads") !== reasons ||
        get("bppCandidateQuads") !== candidateSum ||
        get("bppGeometryUpperQuads") !== upperSum ||
        get("validPixels") !== binPixels ||
        get("invalidPixels") !== 0 ||
        get("validPixels") !== m["visibility.validKeyPixels"]
      ) {
        throw Error("Independent quad partition/route/visibility invariant failed");
      }
    }
    const routes = directoryInfo.bins.map((route, bin) => {
      const entries = directoryInfo.entries.filter((entry) => entry.bin === bin);
      return {
        bin,
        ...route,
        pixels: mean(`bin${bin}Pixels`),
        candidateQuads: mean(`bppCandidateBin${bin}Quads`),
        samePrimitiveQuads: mean(`bppUpperBin${bin}Quads`),
        textureQueryCalls: [
          ...new Set(entries.map((entry) => entry.textureQueries.reduce((a, b) => a + b, 0)))
        ],
        productQueryCalls: [
          ...new Set(entries.map((entry) => entry.productQueries.reduce((a, b) => a + b, 0)))
        ],
        sourceLines: [...new Set(entries.map((entry) => entry.sourceLines))]
      };
    });
    result.census = {
      counts,
      routes,
      currentExactMaterialSamples: counts.validPixels,
      currentLowMaterialSamples: 0,
      candidateCoverage: (4 * counts.bppCandidateQuads) / counts.validPixels,
      samePrimitiveCoverage: (4 * counts.bppGeometryUpperQuads) / counts.validPixels,
      candidateMaterialSamples: counts.validPixels - 3 * counts.bppCandidateQuads,
      vtSpatialUnknown:
        "Unavailable per quad; owner feedback is delayed page-set evidence, not eligibility proof",
      sunReceiverEligible: null,
      worldQuery:
        directoryInfo.gi === null
          ? "GI disabled in this frozen Surface profile; no ray measurement"
          : directoryInfo.gi,
      costWeightedGpuEligibility: null
    };
  }
  output.windows.push(result);
}
output.sourcePlan = { bins: directoryInfo.plan, reflection: directoryInfo.reflection, gi: directoryInfo.gi };
const staticGpu = output.windows.find((w) => w.name === "M0-static-capture");
const surfaceMs = staticGpu?.scopes[193]?.p50;
output.coverageCards = [0, 0.5, 1].map((coverage) => ({
  coverage,
  exactSamples1080p: 2073600 * (1 - coverage),
  lowSamples1080p: 518400 * coverage,
  totalSamples1080p: 2073600 * (1 - 0.75 * coverage),
  optimisticScope193DeletionMs: surfaceMs === undefined ? null : surfaceMs * 0.75 * coverage,
  addMs: null,
  netMs: null,
  caution:
    "Scope193 includes mandatory full-rate facts. This is an unattainable whole-kernel ceiling, not reducible material timing",
  candidateMinimumQueueBytes: 2073600 * 4 + 518400 * 4,
  lowColorBytes: 518400 * 8,
  worstReceiverBytesDualLobeIfSeparatePools: (2073600 + 518400) * 32
}));
await writeFile(resolve(directory, "analysis.json"), JSON.stringify(output, null, 2) + "\n");
console.log(
  JSON.stringify(
    {
      windows: output.windows.map((w) => ({
        name: w.name,
        command: w.command,
        surface: w.scopes[193],
        census: w.census?.counts,
        candidateCoverage: w.census?.candidateCoverage
      })),
      coverageCards: output.coverageCards
    },
    null,
    2
  )
);
