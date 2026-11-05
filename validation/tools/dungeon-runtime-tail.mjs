// Slow-frame attribution from raw GPU timestamp captures. Pure offline read.
// For each frame, sum per-owner scope durations and compare the slowest 5% of
// frames with the median band. This attributes tail growth, not steady cost.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const base = resolve(root, ".local/validation/dungeon-runtime-2026-11-04");
const outDir = resolve(root, ".local/validation/dungeon-runtime-2026-11-05");
const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const quantile = (v, p) => {
  const a = [...v].filter(Number.isFinite).sort((x, y) => x - y);
  return a[Math.max(0, Math.ceil(a.length * p) - 1)] ?? null;
};
const load = async (p) => JSON.parse(await readFile(p, "utf8"));

function perFrame(capture, scopes) {
  const rows = [];
  for (const f of capture.frames) {
    const full = f.timings.find((t) => t.scopeId === 227 && t.status === "available");
    if (!full) continue;
    const owners = {};
    const intervals = [];
    for (const t of f.timings) {
      if (t.status !== "available" || t.scopeId === 227) continue;
      const s = scopes.get(t.scopeId);
      if (!s || s.domain === "cpu") continue;
      owners[s.owner] = (owners[s.owner] ?? 0) + t.durationMs;
      if (t.rawStartNs && t.rawEndNs)
        intervals.push([
          Number(BigInt(t.rawStartNs) - BigInt(full.rawStartNs)) / 1e6,
          Number(BigInt(t.rawEndNs) - BigInt(full.rawStartNs)) / 1e6,
        ]);
    }
    intervals.sort((a, b) => a[0] - b[0]);
    let end = -Infinity, union = 0;
    for (const [a, b] of intervals) {
      union += Math.max(0, b - Math.max(a, end));
      end = Math.max(end, b);
    }
    rows.push({
      span: full.durationMs,
      owners,
      nativeSum: Object.values(owners).reduce((a, b) => a + b, 0),
      union,
      uncovered: full.durationMs - union,
      completion: f.completionObservedAtHostMs != null && f.issuedAtHostMs != null
        ? f.completionObservedAtHostMs - f.issuedAtHostMs : null,
    });
  }
  return rows;
}

async function collect(dir, pattern) {
  const files = (await readdir(dir)).filter((f) => pattern.test(f) && f.endsWith(".capture.json"));
  const rows = [];
  let scopes = null;
  for (const file of files) {
    const c = await load(resolve(dir, file));
    scopes = new Map(c.catalogs.scopes.map((s) => [s.id, s]));
    rows.push(...perFrame(c, scopes));
  }
  return rows;
}

const sets = {
  "steady-P0": await collect(resolve(base, "baseline"), /^default-gpu-\d+\.capture\.json$/),
  "steady-P1": await collect(resolve(base, "baseline"), /^interior-gpu-\d+\.capture\.json$/),
  "post-motion": await collect(resolve(base, "baseline"), /^post-motion-gpu-\d+\.capture\.json$/),
  "motion": await collect(resolve(base, "motion"), /^motion-gpu-\d+\.capture\.json$/),
};

const result = { schema: "dungeon-tail-attribution-v1", note: "Raw GPU timestamp frames; slow band = top 5% by command-span.", sets: {} };
for (const [name, rows] of Object.entries(sets)) {
  if (!rows.length) continue;
  const spans = rows.map((r) => r.span);
  const slowCut = quantile(spans, 0.95);
  const slow = rows.filter((r) => r.span >= slowCut);
  const normal = rows.filter((r) => r.span < quantile(spans, 0.5) && r.span >= quantile(spans, 0.25));
  const owners = new Set(rows.flatMap((r) => Object.keys(r.owners)));
  const attribution = [...owners].map((owner) => {
    const slowMean = mean(slow.map((r) => r.owners[owner] ?? 0));
    const normalMean = mean(normal.map((r) => r.owners[owner] ?? 0));
    return { owner, normalMean, slowMean, growthMs: +(slowMean - normalMean).toFixed(3) };
  }).sort((a, b) => b.growthMs - a.growthMs);
  result.sets[name] = {
    frames: rows.length,
    slowFrames: slow.length,
    slowCutMs: +slowCut.toFixed(3),
    span: { p50: quantile(spans, 0.5), p95: quantile(spans, 0.95), p99: quantile(spans, 0.99), max: Math.max(...spans) },
    slowBand: {
      spanMean: +mean(slow.map((r) => r.span)).toFixed(3),
      nativeSumMean: +mean(slow.map((r) => r.nativeSum)).toFixed(3),
      uncoveredMean: +mean(slow.map((r) => r.uncovered)).toFixed(3),
      completionMean: +mean(slow.map((r) => r.completion).filter(Number.isFinite)).toFixed(3),
    },
    normalBand: {
      spanMean: +mean(normal.map((r) => r.span)).toFixed(3),
      nativeSumMean: +mean(normal.map((r) => r.nativeSum)).toFixed(3),
      uncoveredMean: +mean(normal.map((r) => r.uncovered)).toFixed(3),
    },
    attribution: attribution.slice(0, 14),
  };
}
await writeFile(resolve(outDir, "tail-attribution.json"), JSON.stringify(result, null, 2));
for (const [k, v] of Object.entries(result.sets)) {
  console.log(k, JSON.stringify({ frames: v.frames, span: v.span, slowBand: v.slowBand,
    topGrowth: v.attribution.slice(0, 6).map((a) => [a.owner, a.growthMs]) }));
}
console.log("tail ->", resolve(outDir, "tail-attribution.json"));
