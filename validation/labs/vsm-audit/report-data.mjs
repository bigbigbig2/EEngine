import { readFile, writeFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
const root = resolve(import.meta.dirname, "../../..");
const directory = resolve(root, ".local/validation/vsm-audit-2026-11-11");
const read = (name) => readFile(resolve(directory, name), "utf8").then(JSON.parse);
const main = await read("results.json"),
  followup = await read("followup.json"),
  controlled = await read("controlled.json"),
  resolution = await read("resolution.json");
const rows = [];
for (const [group, document] of Object.entries({ main, followup, controlled, resolution }))
  for (const run of document.runs ?? []) {
    if (!run.summary) continue;
    const file = run.file ?? `${run.name}.json`;
    const capture = (await read(file)).capture;
    const scopes = new Map(capture.catalogs.scopes.map((scope) => [scope.id, scope]));
    const med = (values) => {
      values.sort((left, right) => left - right);
      return values.length ? values[Math.ceil(values.length / 2) - 1] : null;
    };
    const timing = (id) =>
      med(
        capture.frames.flatMap((frame) => {
          const spans = frame.timings.filter((span) => span.scopeId === id);
          return spans.length && spans.every((span) => span.status === "available")
            ? [spans.reduce((sum, span) => sum + span.durationMs, 0)]
            : [];
        })
      );
    rows.push({
      group,
      name: run.name,
      actualSuite: run.conditions?.suite,
      excluded: run.name === "static-contact",
      frames: run.summary.frames,
      gpu: run.summary.commandMs,
      producer: run.summary.vsmProducerScopeSumMs,
      surface: timing(193),
      receiver: timing(209),
      allocation: timing(198),
      raster: timing(199),
      cpu: run.cpu,
      counters: run.summary.counters
    });
  }
const rebuild = [];
for (const budget of [16, 64, 256]) {
  const capture = await read(`rebuild-${budget}.json`);
  const frames = capture.frames.map((frame, index) => ({
    index,
    metrics: Object.fromEntries(
      frame.metrics
        .filter((metric) => metric.metricId.startsWith("vsm."))
        .map((metric) => [metric.metricId, { value: metric.value, status: metric.status }])
    )
  }));
  rebuild.push({
    budget,
    frames: frames.length,
    firstCleanIndex: frames.find((frame) => frame.metrics["vsm.dirtyPages"]?.value === 0)?.index ?? null,
    first: frames[0],
    last: frames.at(-1)
  });
}
const manifest = [];
for (const file of [
  "engine/src/shaders/vsm_sampling.ts",
  "engine/src/shaders/vsm_depth_bounds.ts",
  "engine/src/shaders/vsm_caster_invalidation.ts",
  "engine/src/shaders/vsm_allocate_pages.ts",
  "engine/src/render/vsm/VsmReceiverDemandPass.ts",
  "engine/src/render/vsm/VsmGeneration.ts",
  "engine/src/render/vsm/VsmGeometryRaster.ts",
  "engine/src/render/program/FrameProgramLowering.ts",
  "examples/modules/vsm-lab/main.ts",
  "examples/modules/vsm-lab/scene.ts",
  "validation/labs/vsm-audit/observer.mjs",
  "validation/labs/vsm-audit/run.mjs",
  "validation/labs/vsm-audit/analyze.mjs",
  "validation/labs/vsm-audit/controlled.mjs",
  "validation/labs/vsm-audit/followup.mjs",
  "validation/labs/vsm-audit/temporal.mjs",
  "validation/labs/vsm-audit/resolution.mjs",
  "validation/labs/vsm-audit/blocker-probe.mjs",
  "validation/labs/vsm-audit/edges.mjs"
]) {
  const bytes = await readFile(resolve(root, file));
  manifest.push({ file, sha256: createHash("sha256").update(bytes).digest("hex") });
}
const data = {
  rows,
  rebuild,
  manifest,
  errors: {
    main: main.errors,
    followup: followup.errors,
    controlled: controlled.errors,
    resolution: resolution.errors
  },
  invalidRuns: [
    {
      file: "static-contact.json",
      reason:
        "runner omitted switching from ground-only; this is a duplicate ground-only run, excluded from contact conclusions"
    },
    {
      file: "followup.json",
      reason:
        "240-frame capture rejected by diagnostic byte admission; preserved failure, reran rebuild with 120 frames in controlled.mjs"
    }
  ]
};
const files = await readdir(directory);
const captures = [];
for (const file of files.filter((file) => file.endsWith(".json"))) {
  if (
    ["analysis.json", "report-data.json"].includes(file) ||
    file.endsWith("-gpu.json") ||
    file.includes("invalid")
  )
    continue;
  const document = await read(file);
  const capture =
    document.format === "eengine-devtools-capture"
      ? document
      : document.capture?.format === "eengine-devtools-capture"
        ? document.capture
        : null;
  if (capture) captures.push({ file, frames: capture.frames.length, state: capture.capture.state });
}
data.captureInventory = captures;
data.independentQualityObservations = files.filter((file) => file.endsWith("-gpu.json")).length;
await writeFile(resolve(directory, "report-data.json"), JSON.stringify(data, null, 2));
console.table(
  rows.map((row) => ({
    group: row.group,
    name: row.name,
    p50: row.gpu.p50,
    p95: row.gpu.p95,
    surface: row.surface,
    producer: row.producer.p50,
    receiver: row.receiver,
    allocation: row.allocation,
    excluded: row.excluded
  }))
);
console.log(
  "rebuild",
  rebuild.map((row) => ({ budget: row.budget, firstClean: row.firstCleanIndex }))
);
