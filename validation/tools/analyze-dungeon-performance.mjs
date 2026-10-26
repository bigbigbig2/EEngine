import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseCaptureJson } from "../../OEngine/.test-dist/devtools/CaptureValidation.js";
import { summarizeSeries } from "../../OEngine/.test-dist/devtools/Statistics.js";

const dir = resolve(process.argv[2] ?? ".local/validation/dungeon-performance");
const suite = JSON.parse(await readFile(resolve(dir, "suite.json"), "utf8"));
if (suite.schema !== "dungeon-performance-diagnostic-v2") {
  throw new Error(
    "Expected canonical diagnostic v2 artifacts; historical reports retain their original schema"
  );
}
const output = {
  schema: "dungeon-performance-analysis-v2",
  options: suite.options,
  errors: suite.errors,
  captures: []
};
for (const item of suite.captures) {
  const row = JSON.parse(await readFile(resolve(dir, item.file), "utf8"));
  if (!row.canonical) {
    output.captures.push({ name: row.name, mode: "off", gpu: null, host: row.observations });
    continue;
  }
  const document = parseCaptureJson(JSON.stringify(row.canonical), {
    maxBytes: 512 * 1024 * 1024,
    maxFrames: 512,
    maxMetrics: 256,
    maxScopes: 512,
    maxFrameSamples: 1024,
    maxAuxiliaryRecords: 256,
    maxDirectoryVersions: 256
  });
  const scopes = new Map(document.catalogs.scopes.map((scope) => [scope.id, scope]));
  const topologies = new Map(document.catalogs.topologies.map((topology) => [topology.id, topology]));
  const values = new Map();
  const stages = new Map();
  const frameSums = [];
  let incomplete = 0;
  const append = (map, id, value) => {
    const series = map.get(id) ?? [];
    series.push(value);
    map.set(id, series);
  };
  for (const frame of document.frames) {
    let total = 0,
      complete = frame.finalization === "complete" && frame.incompleteReasons.length === 0,
      count = 0;
    const stageTotals = new Map();
    for (const timing of frame.timings) {
      const descriptor = scopes.get(timing.scopeId);
      if (descriptor?.domain !== "gpu" || descriptor.role !== "production") {
        continue;
      }
      count++;
      const available = timing.status === "available" && timing.durationMs !== null;
      complete &&= available;
      if (!available) {
        continue;
      }
      total += timing.durationMs;
      append(values, descriptor.name, timing.durationMs);
      const pass = topologies.get(timing.topologyId)?.passes.find((pass) => pass.id === timing.passId);
      if (pass) {
        stageTotals.set(pass.stage, (stageTotals.get(pass.stage) ?? 0) + timing.durationMs);
      }
    }
    if (complete && count) {
      frameSums.push(total);
      for (const [id, value] of stageTotals) {
        append(stages, id, value);
      }
    } else {
      incomplete++;
    }
  }
  const summarize = (map) =>
    Object.fromEntries([...map].map(([id, values]) => [id, summarizeSeries(values)]));
  output.captures.push({
    name: row.name,
    state: document.capture.state,
    nativeScopeSumMs: summarizeSeries(frameSums),
    stageNativeScopeSumMs: summarize(stages),
    nativeScopes: summarize(values),
    incompleteFrames: incomplete,
    elapsedGpuFrameMs: null,
    coverage: row.coverage,
    resourceObservation: row.resources,
    host: row.observations
  });
}
await writeFile(resolve(dir, "analysis.json"), JSON.stringify(output, null, 2));
console.log(JSON.stringify(output, null, 2));
