import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
const root = resolve(process.argv[2] ?? ".local/validation/bistro-road-2026-11-11");
const read = async (f) => JSON.parse(await readFile(resolve(root, f), "utf8"));
const save = (f, x) => writeFile(resolve(root, f), JSON.stringify(x, null, 2));
function stats(values) {
  const a = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b),
    n = a.length,
    q = (p) => (n ? a[Math.max(0, Math.ceil(n * p) - 1)] : null);
  return {
    n,
    invalid: values.length - n,
    p50: q(0.5),
    p90: q(0.9),
    p95: q(0.95),
    p99: q(0.99),
    mean: n ? a.reduce((s, x) => s + x, 0) / n : null,
    max: q(1),
    min: q(0)
  };
}
const aggregate = (rows) =>
  Object.fromEntries(
    [...new Set(rows.flatMap((x) => Object.keys(x)))].map((k) => [k, stats(rows.map((x) => x[k] ?? null))])
  );
const key = (k) => (k ? `${k.sessionId}/${k.deviceEpoch}/${k.attemptSerial}` : null);
const summary = await read("summary.json"),
  profileIndex = new Map((await read("gpu-pass-profile-index.json")).map((x) => [x.window, x.file]));
const counters = new Map((await read("workload-counters.json")).map((x) => [x.window + "/" + key(x.key), x]));
const windows = [],
  frames = [],
  normalFrames = [];
let missingPoseJoins = 0;
for (const window of summary) {
  if (!window.name.startsWith("C-road-")) continue;
  const match = /^C-road-(slow|fast)-(\d+)-/.exec(window.name),
    speed = match[1],
    round = +match[2];
  const raw = await read(window.file),
    attempts = raw.attempts.filter((a) => a.after > a.before),
    byKey = new Map(attempts.map((a) => [key(a.key), a]));
  const velocity = [];
  for (let i = 1; i < attempts.length; i++) {
    const a = attempts[i - 1],
      b = attempts[i],
      dt = b.at - a.at,
      distance = Math.hypot(...b.pose.position.map((v, j) => v - a.pose.position[j]));
    if (
      dt > 0 &&
      a.trajectorySample?.phase === b.trajectorySample?.phase &&
      a.trajectorySample?.cycle === b.trajectorySample?.cycle &&
      ["outbound", "return"].includes(b.trajectorySample?.phase)
    )
      velocity.push((distance * 1000) / dt);
  }
  if (window.kind === "normal")
    for (const a of attempts)
      normalFrames.push({
        window: window.name,
        speed,
        round,
        key: a.key,
        phase: a.trajectorySample?.phase ?? "after-stop",
        cycle: a.trajectorySample?.cycle ?? null,
        pose: a.pose,
        at: a.at,
        cpu: a.end - a.at,
        trajectoryCpuMs: a.trajectoryCpuMs
      });
  const first = raw.samples[0],
    last = raw.samples.at(-1);
  const sampleDelta = (owner, k) =>
    first && last ? (last[owner]?.[k] ?? null) - (first[owner]?.[k] ?? null) : null;
  const residency =
    first && last
      ? {
          geometryUploadedBytes:
            last.geometry.scheduler.uploadedBytes - first.geometry.scheduler.uploadedBytes,
          geometryReadBytes: null,
          geometryReadBytesStatus: "unknown: scheduler does not expose totalReadBytes",
          vtUploadBytes: last.texture.virtual.uploadBytes - first.texture.virtual.uploadBytes,
          vtEvictions: last.texture.virtual.evictions - first.texture.virtual.evictions,
          vtReloads: last.texture.virtual.reloads - first.texture.virtual.reloads,
          textureUploadBytes: last.texture.uploadBytes - first.texture.uploadBytes,
          caveat:
            "One-second samples can miss window-edge async activity; see full before/after/raw samples. Delta is not same-frame CPU/GPU attribution."
        }
      : null;
  windows.push({
    name: window.name,
    speed,
    round,
    kind: window.kind,
    fps: window.submittedPerSecond,
    cpu: window.renderSyncSubmitted,
    completionLatency: window.completionLatency,
    submissionIntervals: window.submissionIntervals,
    deferrals: window.deferrals,
    velocityMetersPerSecond: stats(velocity),
    trajectoryCpuMs: stats(attempts.map((a) => a.trajectoryCpuMs)),
    residency,
    gpu: window.gpu
  });
  const profileFile = profileIndex.get(window.name);
  for (const f of profileFile ? (await read(profileFile)).frames : []) {
    const a = byKey.get(key(f.key));
    if (!a) {
      missingPoseJoins++;
      continue;
    }
    const c = counters.get(window.name + "/" + key(f.key));
    const metrics = c
      ? {
          ...c.metrics,
          ...Object.fromEntries(
            Object.entries(c.geometryControl).map(([k, v]) => ["geometryControl." + k, v])
          )
        }
      : null;
    frames.push({
      window: window.name,
      speed,
      round,
      kind: window.kind,
      key: f.key,
      context: f.context,
      phase: a.trajectorySample?.phase ?? "unknown",
      cycle: a.trajectorySample?.cycle ?? null,
      distance: a.trajectorySample?.distance ?? null,
      pose: a.pose,
      cpu: a.end - a.at,
      trajectoryCpuMs: a.trajectoryCpuMs,
      commandMs: f.commandMs,
      unattributedMs: f.unattributedMs,
      productionUnionMs: f.productionUnionMs,
      stages: f.stageDisjoint,
      owners: f.owners,
      metrics
    });
  }
}
const groups = {};
for (const speed of ["slow", "fast"])
  for (const kind of ["capture", "workload"])
    for (const phase of ["outbound", "stop-end", "return", "stop-start"]) {
      const rows = frames.filter((f) => f.speed === speed && f.kind === kind && f.phase === phase);
      if (!rows.length) continue;
      groups[`${speed}/${kind}/${phase}`] = {
        n: rows.length,
        command: stats(rows.map((f) => f.commandMs)),
        unattributed: stats(rows.map((f) => f.unattributedMs)),
        cpu: stats(rows.map((f) => f.cpu)),
        stages: aggregate(rows.map((f) => f.stages)),
        owners: aggregate(rows.map((f) => f.owners)),
        metrics: aggregate(rows.filter((f) => f.metrics).map((f) => f.metrics))
      };
    }
const byDistance = {};
for (const speed of ["slow", "fast"])
  for (let bin = 0; bin < 7; bin++) {
    const rows = frames.filter(
      (f) =>
        f.speed === speed &&
        f.kind === "capture" &&
        Math.floor(f.distance ?? -1) === bin &&
        ["outbound", "return"].includes(f.phase)
    );
    byDistance[`${speed}/${bin}m`] = {
      n: rows.length,
      command: stats(rows.map((f) => f.commandMs)),
      stages: aggregate(rows.map((f) => f.stages))
    };
  }
const result = {
  schema: "bistro-road-audit-v1",
  conditions: await read("road-conditions.json"),
  source: await read("source-fingerprint.json"),
  acceptance: await read("index.json"),
  missingPoseJoins,
  windows,
  groups,
  byDistance,
  normalPhases: Object.fromEntries(
    ["slow", "fast"].flatMap((speed) =>
      ["outbound", "stop-end", "return", "stop-start", "after-stop"].map((phase) => {
        const rows = normalFrames.filter((x) => x.speed === speed && x.phase === phase);
        return [
          `${speed}/${phase}`,
          {
            n: rows.length,
            cpu: stats(rows.map((x) => x.cpu)),
            trajectoryCpuMs: stats(rows.map((x) => x.trajectoryCpuMs))
          }
        ];
      })
    )
  )
};
await save("motion-frame-timeline.json", frames);
await save("motion-normal-timeline.json", normalFrames);
await save("motion-summary.json", result);
await writeFile(
  "docs/performance/2026-11-11-bistro-tavern-front/motion-summary.json",
  JSON.stringify(result, null, 2)
);
console.log("Missing pose joins", missingPoseJoins);
console.log(
  windows
    .filter((x) => x.kind === "normal")
    .map((x) => ({
      name: x.name,
      fps: x.fps,
      cpu: x.cpu.p50,
      speed: x.velocityMetersPerSecond.mean,
      uploads: x.residency
    }))
);
console.log(
  Object.fromEntries(
    Object.entries(groups).map(([k, v]) => [
      k,
      {
        n: v.n,
        gpu: v.command.mean,
        stages: Object.fromEntries(Object.entries(v.stages).map(([k, v]) => [k, v.mean]))
      }
    ])
  )
);
if (missingPoseJoins) throw Error("Road frames missing identity/pose join");
