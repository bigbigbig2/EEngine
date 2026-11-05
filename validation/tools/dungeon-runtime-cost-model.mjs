// Explicit, auditable cost model built on measured GPU timestamp samples.
// This is arithmetic over measurements and source-derived capacities, NOT a
// performance claim. No production code is read for modification here.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const base = resolve(process.argv[2] ?? ".local/validation/dungeon-runtime-2026-11-05");
const load = async (p) => JSON.parse(await readFile(resolve(root, p), "utf8"));
const median = (v) => {
  const a = v.filter(Number.isFinite).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : null;
};

const summary = await load(`${base}/ablation/summary.json`);
const legacy = await load(".local/validation/dungeon-runtime-2026-11-04/analysis.json");
const recheck = await load(".local/validation/dungeon-runtime-2026-11-05/analysis.json");

const pickGpu = (w) => w?.gpu ?? null;
const allOnRaw = summary.windows.filter((w) => w.mode === "gpu" && /^all-on-\d+-gpu$/.test(w.name));
// Only near-nominal-clock windows enter the steady baseline. The second round
// thermal-throttled to 1005 MHz and is retained as a repeat, not pooled here.
const allOn = allOnRaw.filter((w) => (w.sensors.graphicsMHz.p50 ?? 0) >= 1300);
const baselineSpans = allOn.map((w) => w.gpu.span.p50);
const tGpu = median(baselineSpans);
const baselineStarts = allOn.map((w) => w.gpu.gpuStartInterval.p50);
const tStart = median(baselineStarts);
const gap = tStart - tGpu;

// Owner shares come from the same set of frames, using mean rather than a sum
// of medians, so the fraction is a valid Amdahl input.
const ownerMean = {};
for (const w of allOn) {
  for (const [k, v] of Object.entries(w.gpu.owners)) {
    (ownerMean[k] ??= []).push(v.mean);
  }
}
const shares = Object.fromEntries(
  Object.entries(ownerMean).map(([k, v]) => [k, median(v) / tGpu]).sort((a, b) => b[1] - a[1]),
);

const amdahl = (f, s) => 1 / (1 - f + f / s);
const ownerTable = Object.entries(shares)
  .filter(([, f]) => f > 0.004)
  .map(([owner, f]) => ({
    owner,
    share: +f.toFixed(4),
    freeGpuMs: +(median(ownerMean[owner])).toFixed(3),
    speedupIfFree: +amdahl(f, Infinity).toFixed(3),
    speedupIf2x: +amdahl(f, 2).toFixed(3),
    speedupIf15x: +amdahl(f, 1.5).toFixed(3),
  }));

// Pixel-scaling decomposition from the 2026-11-04 1350 MHz windows, which are
// the cleanest thermal slice. a = resolution-independent part, b = full-rate pixel part.
const pick = (suite, name) => legacy[suite].windows.find((w) => w.name === name).gpu;
const A = pick("isolation-retry", "default-0");
const B = pick("isolation-retry", "scale75-0");
const C = pick("isolation-retry", "scale50-0");
const fit = (ys) => {
  const xs = [1, 0.5625, 0.25];
  const mx = xs.reduce((s, x) => s + x, 0) / 3;
  const my = ys.reduce((s, y) => s + y, 0) / 3;
  const sxy = xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0);
  const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  const b = sxy / sxx;
  const a = my - b * mx;
  const ssr = ys.reduce((s, y, i) => s + (y - (a + b * xs[i])) ** 2, 0);
  const sst = ys.reduce((s, y) => s + (y - my) ** 2, 0);
  return { fixedMs: +a.toFixed(3), pixelMsAtFullRate: +b.toFixed(3), r2: +(1 - ssr / sst).toFixed(3) };
};
const pixelDecomposition = Object.fromEntries(
  Object.keys(A.owners)
    .filter((k) => A.owners[k].mean > 0.2)
    .map((k) => [k, fit([A.owners[k].p50, B.owners[k].p50, C.owners[k].p50])]),
);
pixelDecomposition.__span = fit([A.span.p50, B.span.p50, C.span.p50]);

// Ablation deltas, taking the first (cooler) round and the second round as a
// repeat. A difference is never called a recoverable optimisation gain.
const gpuByName = Object.fromEntries(
  summary.windows.filter((w) => w.mode === "gpu").map((w) => [w.name, w.gpu]),
);
const offByName = Object.fromEntries(
  summary.windows.filter((w) => w.mode === "off").map((w) => [w.name, w.fps]),
);
const variantDeltas = {};
for (const variant of ["profile-throughput", "overlap-512", "overlap-512-throughput", "no-sssr", "no-ao", "no-sssr-ao", "no-sssr-ao-temporal", "all-off", "scale75", "scale50"]) {
  const rows = [0, 1].map((r) => ({
    round: r,
    span: gpuByName[`${variant}-${r}-gpu`]?.span.p50 ?? null,
    start: gpuByName[`${variant}-${r}-gpu`]?.gpuStartInterval.p50 ?? null,
    gap: gpuByName[`${variant}-${r}-gpu`]?.gapP50 ?? null,
    fps: offByName[`${variant}-${r}-off`] ?? null,
    mhz: summary.windows.find((w) => w.name === `${variant}-${r}-gpu`)?.sensors.graphicsMHz.p50 ?? null,
  }));
  variantDeltas[variant] = rows;
}

// Time-budget scenarios. q is the fraction of avoidable work actually removed.
// Costs H are explicit host/producer taxes; no percentages are added together.
const scenario = (name, avoidableMs, hostMs, note) => ({
  name,
  avoidableMs,
  hostMs,
  note,
  q0: +(tGpu + hostMs).toFixed(2),
  q50: +(tGpu - 0.5 * avoidableMs + hostMs).toFixed(2),
  q100: +(tGpu - avoidableMs + hostMs).toFixed(2),
  breakEven: +(hostMs / avoidableMs).toFixed(3),
});
const scenarios = [
  scenario("B VSM finite profile specialisation", 2.9, 0,
    "Measured one-page compiler isolation 42.53 -> 39.60 ms; quality equivalence unverified."),
  scenario("D SSSR denoiser data-flow refactor", 2.0, 0.3,
    "Hypothesis only; lower bound of the 2-5 ms planning range, with 0.3 ms producer tax."),
  scenario("X half-rate SSSR+AO with joint upsampling (quality change)", 10.45, 1.0,
    "Pixel slope of SSSR+AO is 20.9 ms/full-rate; half rate removes 10.45 ms, plus a 1 ms upsampling producer. Requires explicit quality authorisation."),
];

const combined = (gpuMs, gapMs) => ({
  gpuMs: +gpuMs.toFixed(2),
  gapMs: +gapMs.toFixed(2),
  submitPeriodMs: +(gpuMs + gapMs).toFixed(2),
  fps: +(1000 / (gpuMs + gapMs)).toFixed(2),
});
const combinations = {
  "measured baseline": combined(tGpu, gap),
  "A-prime only": combined(tGpu, 0),
  "A-prime + B": combined(tGpu - 2.9, 0),
  "A-prime + B + D(2ms gross, 0.3ms tax)": combined(tGpu - 2.9 - (2.0 - 0.3), 0),
  "A-prime + B + D(5ms gross, 0.3ms tax)": combined(tGpu - 2.9 - (5.0 - 0.3), 0),
  "A-prime + B + X": combined(tGpu - 2.9 - 10.45 + 1.0, 0),
  "A-prime + B + D(2) + X": combined(tGpu - 2.9 - (2.0 - 0.3) - 10.45 + 1.0, 0),
  "60 FPS GPU ceiling": { requiredGpuMs: 16.667, requiredRemovalMs: +(tGpu - 16.667).toFixed(2),
    requiredRemovalFraction: +((tGpu - 16.667) / tGpu).toFixed(3) },
};

const output = {
  schema: "dungeon-cost-model-v1",
  kind: "estimate-from-measurements",
  revision: summary.revision,
  inputs: {
    ablation: `${base}/ablation/summary.json`,
    legacyAnalysis: ".local/validation/dungeon-runtime-2026-11-04/analysis.json",
    baselineRecheck: ".local/validation/dungeon-runtime-2026-11-05/analysis.json",
    baselineRecheckGpuSpans: recheck.recheck.windows.filter((w) => w.gpu).map((w) => +w.gpu.span.p50.toFixed(3)),
  },
  baseline: {
    gpuSpanP50Ms: +tGpu.toFixed(3),
    gpuStartIntervalP50Ms: +tStart.toFixed(3),
    interFrameGapMs: +gap.toFixed(3),
    baselineSpansByRound: baselineSpans.map((v) => +v.toFixed(3)),
    note: "gap = GPU start interval - command span; includes host preparation, completion observation and queue idle, not GPU ALU time.",
  },
  ownerShares: shares,
  amdahl: ownerTable,
  pixelDecomposition,
  variantDeltas,
  scenarios,
  combinations,
  rules: [
    "Owner shares use per-frame means divided by the same frames' command-span mean, never a sum of medians.",
    "Effect-off deltas are diagnostic isolation only; dependency removal, resource layout and bottleneck migration make them non-recoverable upper bounds.",
    "Scenario ranges are time-budget arithmetic, not measured end-to-end results of combined implementations.",
    "No two overlapping benefits are added as percentages; only explicit millisecond budgets are combined.",
    "Presented FPS is not measurable here; rAF cadence and submitted FPS are distinct.",
  ],
};
await writeFile(resolve(root, base, "cost-model.json"), JSON.stringify(output, null, 2));
console.log(JSON.stringify({
  baseline: output.baseline,
  topShares: ownerTable.slice(0, 8),
  pixelFixed: Object.entries(pixelDecomposition).filter(([k, v]) => v.fixedMs > 0.4 && k !== "__span"),
  spanFit: pixelDecomposition.__span,
  combinations,
}, null, 2));
console.log("cost model ->", resolve(root, base, "cost-model.json"));
