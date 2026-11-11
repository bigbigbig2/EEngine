import { readFile, writeFile } from "node:fs/promises";
const base = ".local/validation/bistro-front-2026-11-11-r2";
const read = async (p) => JSON.parse(await readFile(p, "utf8"));
const results = {
  schema: "bistro-explicit-native-slices-v1",
  baseline: base,
  slices: {},
  differences: {},
  caveat:
    "Changed shader specialization/output. Same final diagnostic instrumentation source, full scene, locked tavern-front camera, default quality configuration. Separate cold browser sessions in G/F/E/D then diagnostic-repaired A/B/C order, not randomized interleaved A/B. DCE/liveness/cache/occupancy and downstream image/history changes confound all deltas. Not exact instruction time, additive savings, or equivalent-quality optimization."
};
for (const slice of ["G", "F", "E", "D", "A", "B", "C"]) {
  const path = `${base}-slice-${slice}${["A", "B", "C"].includes(slice) ? "-fixed" : ""}`;
  const rows = (await read(path + "/summary.json")).filter((x) => x.gpu);
  const index = await read(path + "/index.json");
  results.slices[slice] = {
    path,
    source: await read(path + "/source-fingerprint.json"),
    completeFrames: rows.reduce((s, r) => s + r.gpu.complete, 0),
    auxDrops: rows.reduce((s, r) => s + r.gpu.capture.auxiliaryDroppedRecords, 0),
    errors: index.errors,
    sourceChanged: index.sourceChanged,
    finalResourceBytes: index.postRelease.resources.totalBytes,
    rounds: rows.map((x) => ({
      name: x.name,
      command: x.gpu.command,
      surface: x.gpu.owners.NativeSurface,
      stages: x.gpu.stages
    })),
    surfaceMean: rows.reduce((s, r) => s + r.gpu.owners.NativeSurface.mean, 0) / 3,
    commandMean: rows.reduce((s, r) => s + r.gpu.command.mean, 0) / 3
  };
}
for (const [name, a, b] of [
  ["G-minus-F-inline-VSM", "G", "F"],
  ["E-minus-D-IBL-unit-irradiance", "E", "D"],
  ["F-minus-E-physical-sun-coupling", "F", "E"],
  ["B-minus-A-input-footprint-anchor", "B", "A"],
  ["C-minus-B-material-anchor", "C", "B"]
])
  results.differences[name] = {
    surfaceMs: results.slices[a].surfaceMean - results.slices[b].surfaceMean,
    commandMs: results.slices[a].commandMean - results.slices[b].commandMean
  };
await writeFile(base + "/ablation-results.json", JSON.stringify(results, null, 2));
await writeFile(
  "docs/performance/2026-11-11-bistro-tavern-front/ablation-results.json",
  JSON.stringify(
    {
      ...results,
      slices: Object.fromEntries(
        Object.entries(results.slices).map(([k, { source, ...v }]) => [
          k,
          { ...v, sourceFingerprint: source.head, sourceStatus: source.status }
        ])
      )
    },
    null,
    2
  )
);
console.log(
  Object.fromEntries(
    Object.entries(results.slices).map(([k, v]) => [
      k,
      { surface: v.surfaceMean, command: v.commandMean, frames: v.completeFrames, drops: v.auxDrops }
    ])
  )
);
console.log(results.differences);
