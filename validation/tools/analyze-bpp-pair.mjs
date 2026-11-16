import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
const root = resolve(process.argv[2] ?? ".local/validation/bpp-paired-2026-11-16");
const load = async (...parts) => JSON.parse(await readFile(resolve(root, ...parts), "utf8"));
const censusOverrides = JSON.parse(process.env.BPP_CENSUS_OVERRIDES ?? "{}");
const distribution = (values) => {
  if (!values.length || values.some((v) => !Number.isFinite(v))) throw Error("missing samples");
  const a = [...values].sort((a, b) => a - b);
  return {
    n: a.length,
    mean: values.reduce((a, b) => a + b, 0) / a.length,
    p50: a[Math.ceil(a.length * 0.5) - 1],
    p95: a[Math.ceil(a.length * 0.95) - 1]
  };
};
const runs = [];
for (const name of process.argv.slice(3).length
  ? process.argv.slice(3)
  : ["old-full-valid", "current-full", "current-low", "old-low"]) {
  const index = await load(name, "index.json");
  if (index.failure || index.errors.length || index.sourceChanged.length || index.cleanupFailure)
    throw Error("invalid run " + name);
  const fingerprint = await load(name, "source-fingerprint.json"),
    conditions = await load(name, "baseline-conditions.json"),
    directory = await load(name, "surface-directory.json");
  const phases = [];
  for (const phase of ["static", "moving"]) {
    const frames = [],
      poses = [],
      jitter = [];
    for (const window of index.windows.filter((w) => new RegExp("^pair-" + phase + "-\\d+$").test(w.name))) {
      const row = await load(name, window.file);
      if (row.canonical.frames.length !== 120 || row.intervals.some((i) => !i.complete) || row.errors.length)
        throw Error("incomplete window");
      const dispatches = new Map();
      for (const dispatch of row.dispatches) {
        if (!dispatch.key) continue;
        const serial = dispatch.key.attemptSerial;
        if (!dispatches.has(serial)) dispatches.set(serial, new Map());
        const map = dispatches.get(serial);
        if (!map.has(dispatch.scopeId)) map.set(dispatch.scopeId, []);
        map.get(dispatch.scopeId).push(dispatch.stage);
      }
      const attempts = row.attempts.filter((a) => a.after > a.before);
      poses.push(attempts.slice(0, 120).map((a) => a.pose));
      jitter.push(row.before.temporal.jitter);
      for (const frame of row.canonical.frames) {
        const values = {},
          occurrences = {};
        for (const t of frame.timings) {
          if (t.status !== "available") continue;
          const id = t.scopeId;
          values["scope" + id] = (values["scope" + id] ?? 0) + t.durationMs;
          if (id === 184 || id === 185) {
            const ordinal = occurrences[id] ?? 0;
            occurrences[id] = ordinal + 1;
            const stages = dispatches.get(frame.key.attemptSerial)?.get(id);
            if (!stages?.[ordinal]) throw Error("missing SSSR stage");
            const stage = stages[ordinal];
            values[stage] = (values[stage] ?? 0) + t.durationMs;
          }
        }
        const bins = values.scope186 ?? 0,
          seed = values.scope191 ?? 0,
          shading = values.scope193 ?? 0,
          resolve = values.scope304 ?? 0;
        frames.push({
          ...values,
          surfaceBins: bins,
          surfaceSeed: seed,
          materialShadingIncludingAssignedSeedAndReceiver: shading,
          surfaceResolve: resolve,
          surfaceTotal: bins + seed + shading + resolve,
          sssrTotal: (values.scope184 ?? 0) + (values.scope185 ?? 0),
          frame: values.scope227
        });
      }
    }
    const censusName = censusOverrides[name] ?? name;
    if (censusName !== name) {
      const censusIndex = await load(censusName, "index.json");
      const censusFingerprint = await load(censusName, "source-fingerprint.json");
      if (
        censusIndex.failure ||
        censusIndex.errors.length ||
        censusIndex.sourceChanged.length ||
        censusIndex.cleanupFailure ||
        censusFingerprint.head !== fingerprint.head
      ) {
        throw Error("invalid census override " + censusName);
      }
    }
    const work = await load(censusName, phase + "-work.json");
    if (work.remaining || work.samples.length !== 6) throw Error("incomplete queue census");
    const counts = work.samples.map((sample) => {
      let exact = 0,
        low = 0,
        texturedExact = 0,
        texturedLow = 0;
      const routes = sample.routes.map((route) => {
        const entries = directory.entries.filter((entry) => entry.bin === route.index);
        const textured = entries.some((entry) => entry.textureQueries.some((n) => n > 0));
        if (!route.unlit) {
          exact += route.exactSamples;
          low += route.lowSamples;
          if (textured) {
            texturedExact += route.exactSamples;
            texturedLow += route.lowSamples;
          }
        }
        return { ...route, textured };
      });
      return {
        frame: sample.frame,
        exact,
        low,
        texturedExact,
        texturedLow,
        queueBytes: sample.queueBytes,
        scratchBytes: sample.scratchBytes,
        receiverBytes: sample.receiverBytes,
        plan: sample.plan,
        geometryWork: sample.geometryWork ?? null,
        routes
      };
    });
    const fields = [
      "frame",
      "surfaceBins",
      "surfaceSeed",
      "materialShadingIncludingAssignedSeedAndReceiver",
      "surfaceResolve",
      "surfaceTotal",
      "sssrTotal",
      "workPrepare",
      "intersectAir",
      "intersect",
      "temporal",
      "spatial",
      "finish",
      "scope299"
    ];
    phases.push({
      phase,
      censusName,
      timings: Object.fromEntries(
        fields.map((field) => [field, distribution(frames.map((f) => f[field] ?? 0))])
      ),
      samples: Object.fromEntries(
        ["exact", "low", "texturedExact", "texturedLow"].map((field) => [
          field,
          distribution(counts.map((c) => c[field]))
        ])
      ),
      counts,
      jitter,
      poses
    });
  }
  runs.push({ name, revision: fingerprint.head, sourceStatus: fingerprint.status, conditions, phases });
}
const nameIncludesPhase = (name) => name.endsWith("-phase");
const base = runs[0];
for (const run of runs.slice(1)) {
  if (JSON.stringify(run.conditions.resolution) !== JSON.stringify(base.conditions.resolution))
    throw Error("resolution drift");
  for (const key of [
    "vsmSettings",
    "ambientOcclusionSettings",
    "fsr3",
    "bloom",
    "jitter",
    "hzb",
    "sse",
    "renderScale",
    "exposure",
    "sunCalendar"
  ]) {
    if (
      JSON.stringify(run.conditions.report.renderState[key]) !==
      JSON.stringify(base.conditions.report.renderState[key])
    )
      throw Error("quality drift " + key);
  }
  for (let phase = 0; phase < 2; phase++) {
    if (JSON.stringify(run.phases[phase].poses[0]) !== JSON.stringify(base.phases[phase].poses[0]))
      throw Error("trajectory drift");
    if (
      nameIncludesPhase(run.name) &&
      nameIncludesPhase(base.name) &&
      JSON.stringify(run.phases[phase].jitter[0].committed) !==
        JSON.stringify(base.phases[phase].jitter[0].committed)
    )
      throw Error("raster jitter phase drift");
    if (censusOverrides[run.name] && censusOverrides[base.name]) {
      const submittedWork = (p) =>
        p.counts.map((c) => ({
          geometry: c.geometryWork,
          exact: c.exact,
          low: c.low,
          texturedExact: c.texturedExact,
          texturedLow: c.texturedLow
        }));
      if (
        run.phases[phase].counts.some((c) => !c.geometryWork || c.geometryWork.status !== 0) ||
        base.phases[phase].counts.some((c) => !c.geometryWork || c.geometryWork.status !== 0) ||
        JSON.stringify(submittedWork(run.phases[phase])) !== JSON.stringify(submittedWork(base.phases[phase]))
      ) {
        throw Error("supplementary submitted work drift");
      }
    }
  }
}
const result = {
  scope:
    "same full cooked Bistro; scene paired GPU timestamps; queue census in separate untimed replay; SSSR stage order joined by exact attemptSerial",
  limitations: [
    "GPU timestamp quantization approx65.536us observed",
    "Assigned Seed and receiver writer are fused into material; cannot independently subtract their scene cost",
    "Primary aligned runs assert identical initial raster jitter; earlier cycles are corroborating, not the strict pair",
    "Snapshot difference includes all changed native shader/receiver logic; isolated receiver diagnostic is not additive causal attribution",
    "Resident cached pages differ; supplementary untimed full-rate census verifies matching selected clusters, triangles and material work, not identical physical residency during every timed frame"
  ],
  runs
};
await writeFile(resolve(root, process.env.BPP_SUMMARY_NAME ?? "paired-summary.json"), JSON.stringify(result));
for (const run of runs)
  for (const p of run.phases)
    console.log(run.name, p.phase, JSON.stringify({ samples: p.samples, timings: p.timings }));
