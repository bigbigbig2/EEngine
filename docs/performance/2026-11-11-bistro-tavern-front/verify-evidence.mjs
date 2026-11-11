import fs from "node:fs";
import path from "node:path";
const base = ".local/validation/bistro-front-2026-11-11-r2",
  dirs = [
    base,
    ...["G", "F", "E", "D", "A", "B", "C"].map(
      (s) => base + "-slice-" + s + (["A", "B", "C"].includes(s) ? "-fixed" : "")
    ),
    ".local/validation/bistro-road-2026-11-11"
  ];
const read = (p) => JSON.parse(fs.readFileSync(p));
const stats = (a) => {
  a = a.filter(Number.isFinite).sort((a, b) => a - b);
  return {
    n: a.length,
    min: a[0] ?? null,
    p50: a[Math.max(0, Math.ceil(a.length * 0.5) - 1)] ?? null,
    max: a.at(-1) ?? null,
    mean: a.length ? a.reduce((s, x) => s + x, 0) / a.length : null
  };
};
const canonicalQuality = (c) =>
  JSON.stringify(
    Object.fromEntries(
      [
        "vsmSettings",
        "ambientOcclusionSettings",
        "fsr3",
        "bloom",
        "jitter",
        "hzb",
        "sse",
        "renderScale",
        "exposure",
        "sunCalendar",
        "ssr"
      ].map((k) => [k, c.report.renderState[k]])
    )
  );
const sensorWindows = {},
  acceptance = [];
const firstSource = read(base + "/source-fingerprint.json");
const coreQuality = canonicalQuality(read(base + "/baseline-conditions.json"));
for (const dir of dirs) {
  const index = read(dir + "/index.json"),
    baseline = read(dir + "/baseline-conditions.json"),
    summary = read(dir + "/summary.json"),
    source = read(dir + "/source-fingerprint.json");
  const origin = baseline.report.load.rendererInitialization.timeOriginMs;
  const sensors = fs
    .readFileSync(dir + "/nvidia-smi.csv", "utf8")
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((l) => {
      const c = l.split(/,\s*/);
      return {
        at: Date.parse(c[0].replaceAll("/", "-").replace(" ", "T") + "+08:00"),
        clock: parseFloat(c[7]),
        memory: parseFloat(c[8]),
        temperature: parseFloat(c[9]),
        power: parseFloat(c[10]),
        utilization: parseFloat(c[11])
      };
    });
  let census = [],
    qualityFailures = [];
  for (const win of summary) {
    const raw = read(dir + "/" + win.file);
    if (
      canonicalQuality(raw.conditions) !== coreQuality ||
      JSON.stringify(raw.conditions.resolution.internal) !== "[1920,1080]" ||
      raw.conditions.admission.admissionProfile !== "latency" ||
      raw.conditions.admission.inFlightLimit !== 2
    )
      qualityFailures.push(win.name);
    const rows = sensors.filter((s) => s.at >= origin + raw.started && s.at <= origin + raw.ended);
    sensorWindows[path.basename(dir) + "/" + win.name] = {
      n: rows.length,
      ...Object.fromEntries(
        ["clock", "memory", "temperature", "power", "utilization"].map((k) => [
          k,
          stats(rows.map((r) => r[k]))
        ])
      )
    };
    if (raw.kind === "workload")
      for (const frame of raw.canonical.frames) {
        const t = frame.timings.find((t) => t.scopeId === 296);
        census.push(t?.status === "available" ? t.durationMs : null);
      }
  }
  const gpu = summary.filter((s) => s.gpu && !s.canonicalRetainedOnly);
  const engineSourceChanges = Object.entries(source.files)
    .filter(([p, h]) => p.startsWith("engine/src/") && firstSource.files[p] !== h)
    .map(([p]) => p);
  const row = {
    directory: dir,
    windows: index.windows.length,
    head: source.head,
    engineSourceChanges,
    completeFrames: gpu.reduce((n, x) => n + x.gpu.complete, 0),
    frames: gpu.reduce((n, x) => n + x.gpu.frames, 0),
    missing: gpu.reduce((n, x) => n + x.gpu.missing, 0),
    invalid: gpu.reduce((n, x) => n + x.gpu.invalidIntervals, 0),
    identityMissing: gpu.reduce((n, x) => n + x.gpu.identityMissing, 0),
    auxiliaryDrops: gpu.reduce((n, x) => n + x.gpu.capture.auxiliaryDroppedRecords, 0),
    overlapMax: Math.max(...gpu.map((x) => x.gpu.overlap.max)),
    censusMs: stats(census),
    qualityFailures,
    errors: index.errors,
    sourceChanged: index.sourceChanged,
    failure: index.failure ?? null,
    textureOwnerZero: index.release.teardown.textureOwnerZero,
    finalGeometryBytes: index.postRelease.geometry.totalBytes,
    finalResourceBytes: index.postRelease.resources.totalBytes
  };
  if (
    row.frames !== row.completeFrames ||
    row.errors.length ||
    row.sourceChanged.length ||
    row.failure ||
    qualityFailures.length ||
    row.auxiliaryDrops ||
    row.identityMissing ||
    row.finalResourceBytes !== 0
  )
    throw Error(JSON.stringify(row));
  acceptance.push(row);
}
const doc = "docs/performance/2026-11-11-bistro-tavern-front/";
fs.writeFileSync(doc + "sensor-windows.json", JSON.stringify(sensorWindows, null, 2));
fs.writeFileSync(
  doc + "acceptance.json",
  JSON.stringify(
    {
      totalFrames: acceptance.reduce((s, x) => s + x.frames, 0),
      sessions: acceptance,
      notes: [
        "Live retained tail excluded from complete capture counts",
        "A/B/C diagnostic raster_flags repair changes engine source hash; 80 production/sun/IBL variants had identical generated shader text",
        "Offline export repaired after GPU sampling; all runtime sourceChanged arrays empty"
      ]
    },
    null,
    2
  )
);
console.log(
  acceptance.map((x) => ({
    dir: x.directory,
    frames: x.frames,
    census: x.censusMs,
    coreDiff: x.engineSourceChanges
  }))
);
for (const [k, v] of Object.entries(sensorWindows).filter(([k]) => /slice-.*-capture$/.test(k)))
  console.log(k, { clock: v.clock.mean, temp: v.temperature.mean });
