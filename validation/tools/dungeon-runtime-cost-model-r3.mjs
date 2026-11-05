// Cost model for the 2026-11-05 round-3 Dungeon run. Pure arithmetic over the
// measurements in the sibling analysis.json / ablation artifacts and the source
// capacities they were captured with. It is not a performance claim: every row
// states which inputs are measured and which are hypotheses.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const base = resolve(root, process.argv[2] ?? ".local/validation/dungeon-runtime-2026-11-05-r3");
const load = async (p) => JSON.parse(await readFile(resolve(root, p), "utf8"));
const analysis = await load(`${base}/analysis.json`);
const ablation = await load(
  ".local/validation/dungeon-runtime-2026-11-05-r3-ablation/ablation/summary.json",
);
const lease = await load(".local/validation/dungeon-runtime-2026-11-05-r3-ablation/lease-report.json");
const window = (suite, name) => analysis[suite].windows.find((entry) => entry.name === name);
const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

const baseline = window("pilot", "default-gpu-0");
const offBaseline = window("pilot", "default-off-0");
const sliceF = window("vsm-slice-F", "default-gpu-0");
const gi = window("gi", "default-gpu-0");

const span = baseline.gpu.span.p50;
const startInterval = baseline.gpu.gpuStartInterval.p50;
const completion = baseline.gpu.completionObservation.p50;
const cpuEncode = baseline.gpu.attemptWall.p50;
const gap = startInterval - span;

// Owner shares use means over the same frame set, so the fractions are valid
// Amdahl inputs. The span mean is used as the denominator for the same reason.
const spanMean = baseline.gpu.span.mean;
const owners = Object.entries(baseline.gpu.owners)
  .map(([name, value]) => ({ name, mean: value.mean, share: value.mean / spanMean }))
  .sort((a, b) => b.mean - a.mean);
const ownerSum = owners.reduce((total, owner) => total + owner.mean, 0);

const amdahl = (fraction, speedup) => 1 / (1 - fraction + fraction / speedup);
const savedFrame = (savedMs) => span - savedMs;

// Measured isolation deltas, normalised by an unaffected owner as a clock reference.
const sliceDeltaSurface = baseline.gpu.owners.NativeSurface.p50 - sliceF.gpu.owners.NativeSurface.p50;
const sliceClockReference = sliceF.gpu.owners.SssrRuntime.p50 / baseline.gpu.owners.SssrRuntime.p50;
const vsmQueryMs = sliceDeltaSurface / sliceClockReference;

// Half-rate decoupling hypothesis. The pixel-proportional part of each owner loses
// 75% of its cost at half rate; the fixed (output-rate / capacity) term survives.
// Fixed terms come from the round-2 1/0.75/0.5 pixel fit, not from this round.
const halfRateFixedMs = {
  SssrRuntime: 0.556,
  XeGtaoMainPass: 0.029,
  XeGtaoDenoisePass: 0.0
};
const ownerP50 = (name) => baseline.gpu.owners[name].p50;
const halfRateSaved = Object.fromEntries(
  Object.entries(halfRateFixedMs).map(([name, fixed]) => [name, (ownerP50(name) - fixed) * 0.75]),
);
const halfRateTotalSaved = Object.values(halfRateSaved).reduce((total, value) => total + value, 0);
const upsampleHypothesisMs = 1.0;

const coatClassifyMs = baseline.gpu.scopes["SSSR/coat classify"].p50;
const coatEmptyMs = ["SSSR/coat resolve", "SSSR/coat prefilter", "SSSR/coat intersect", "SSSR/coat reproject"]
  .map((name) => baseline.gpu.scopes[name]?.p50 ?? 0)
  .reduce((total, value) => total + value, 0);
const coatTotalMs = coatClassifyMs + coatEmptyMs;

const ablationRows = ablation.windows
  .filter((entry) => entry.mode === "gpu")
  .map((entry) => ({
    name: entry.name,
    span: entry.gpu?.span?.p50 ?? null,
    gap: entry.gpu?.gap ?? null,
    start: entry.gpu?.start ?? null,
    fps: entry.fps,
    inFlight: entry.negotiated?.coordinator?.peakInFlight ?? null,
    leaseMiB: entry.negotiated?.coordinator?.transientInFlightBytes
      ? +(entry.negotiated.coordinator.transientInFlightBytes / 1024 ** 2).toFixed(2)
      : null,
    budgetMiB: entry.negotiated?.coordinator?.transientOverlapBudget
      ? entry.negotiated.coordinator.transientOverlapBudget / 1024 ** 2
      : null,
    mhz: entry.sensors?.graphicsMHz?.p50 ?? null,
  }));

const report = {
  measured: {
    submittedFpsOff: offBaseline.fps,
    intervalP50: offBaseline.intervals.p50,
    intervalP95: offBaseline.intervals.p95,
    rafP50: offBaseline.raf.p50,
    rafFps: offBaseline.rafFps,
    spanP50: span,
    spanP95: baseline.gpu.span.p95,
    spanP99: baseline.gpu.span.p99,
    startIntervalP50: startInterval,
    gapP50: gap,
    completionObservationP50: completion,
    fenceObservationLag: completion - span,
    cpuEncodeP50: cpuEncode,
    synchronousCpuP50: baseline.gpu.synchronousScopes.p50,
    nativeSumP50: baseline.gpu.nativeSum.p50,
    nativeUnionP50: baseline.gpu.nativeUnion.p50,
    uncoveredP50: baseline.gpu.uncovered.p50,
    frames: baseline.gpu.span.n,
    leaseMiB: +(225499884 / 1024 ** 2).toFixed(2),
    budgetMiB: 256,
    framesInFlight: 1,
    longTasksInWindow: offBaseline.longTasks.n ?? 0,
  },
  gapDecomposition: {
    total: gap,
    fenceObservation: completion - span,
    cpuEncode,
    residual: gap - (completion - span) - cpuEncode,
    note: "With one frame in flight the next submit can only follow CPU observation of the previous fence.",
  },
  ownerShares: {
    spanMean,
    ownerMeanSum: ownerSum,
    rows: owners.slice(0, 14).map((owner) => ({
      name: owner.name,
      mean: +owner.mean.toFixed(3),
      share: +(owner.share * 100).toFixed(1),
      freeCeiling: +amdahl(owner.share, Infinity).toFixed(3),
      doubleSpeedCeiling: +amdahl(owner.share, 2).toFixed(3),
    })),
  },
  isolation: {
    vsmSliceF: {
      span: sliceF.gpu.span.p50,
      surface: sliceF.gpu.owners.NativeSurface.p50,
      sssr: sliceF.gpu.owners.SssrRuntime.p50,
      clockReference: +sliceClockReference.toFixed(4),
      surfaceDelta: +sliceDeltaSurface.toFixed(3),
      normalisedQueryMs: +vsmQueryMs.toFixed(3),
      share: +((vsmQueryMs / span) * 100).toFixed(1),
    },
    giOn: {
      span: gi.gpu.span.p50,
      fps: gi.fps,
      surfelGi: gi.gpu.owners.SurfelGI.p50,
      share: +((gi.gpu.owners.SurfelGI.p50 / gi.gpu.span.p50) * 100).toFixed(1),
    },
  },
  candidates: {
    gapRemoval: {
      // The gap is dead GPU time between submissions: removing it shortens the
      // submission interval to the span, it does not shorten the span itself.
      intervalBeforeMs: +(span + gap).toFixed(2),
      intervalAfterMs: +span.toFixed(2),
      fpsBefore: +(1000 / (span + gap)).toFixed(2),
      fpsAfter: +(1000 / span).toFixed(2),
      gainPercent: +((gap / span) * 100).toFixed(1),
      evidence:
        "measured admission threshold (215.05 MiB lease vs 256 MiB budget keeps one frame in flight); gap removal measured in the previous round's clean ABBA and re-measured here at reduced size",
    },
    coatLobeRemoval: {
      savedMs: +coatTotalMs.toFixed(3),
      share: +((coatTotalMs / span) * 100).toFixed(2),
      leaseSavedMiB: 15.83,
      evidence: "measured scope timings; base-coat profile runs with zero coat receivers",
    },
    vsmQuerySpecialisation: {
      upperBoundMs: +vsmQueryMs.toFixed(2),
      share: +((vsmQueryMs / span) * 100).toFixed(1),
      evidence: "measured slice F vs production G, SSSR used as clock reference",
    },
    halfRateEffects: {
      saved: Object.fromEntries(Object.entries(halfRateSaved).map(([k, v]) => [k, +v.toFixed(2)])),
      totalSavedMs: +halfRateTotalSaved.toFixed(2),
      hypothesisMs: upsampleHypothesisMs,
      netMs: +(halfRateTotalSaved - upsampleHypothesisMs).toFixed(2),
      spanAfter: +(span - halfRateTotalSaved + upsampleHypothesisMs).toFixed(2),
      fpsAfterWithGapRemoved: +(1000 / (span - halfRateTotalSaved + upsampleHypothesisMs)).toFixed(2),
      fpsAfterWithGap: +(1000 / (span - halfRateTotalSaved + upsampleHypothesisMs + gap)).toFixed(2),
      qualityChange: true,
    },
    combined: {
      note: "GPU work reduction and gap removal are applied to the measured span, never multiplied together.",
      spanAfterMs: +(span - halfRateTotalSaved + upsampleHypothesisMs - coatTotalMs).toFixed(2),
      fpsAfterMs: +(
        1000 /
        (span - halfRateTotalSaved + upsampleHypothesisMs - coatTotalMs)
      ).toFixed(2),
      gainPercentOverMeasuredFps: +(
        ((1000 / (span - halfRateTotalSaved + upsampleHypothesisMs - coatTotalMs)) /
          offBaseline.fps -
          1) *
        100
      ).toFixed(1),
    },
  },
  lease: {
    measuredMiB: lease.measuredLeaseMiB,
    budgetMiB: lease.budgetMiB,
    twoFramesNeedMiB: lease.budgetMiB / 2,
    overByMiB: +(lease.measuredLeaseMiB - lease.budgetMiB / 2).toFixed(2),
    byOwner: lease.byOwner,
    topResources: lease.rows.slice(0, 12).map((row) => ({ name: row.name, mib: row.mib, kind: row.kind })),
    halfRateProjection: {
      note: "SSSR and XeGTAO intermediates are internal-full; quartering them at half rate keeps every other owner unchanged.",
      sssrAfterMiB: +(lease.byOwner.SSSR.mib / 4).toFixed(2),
      aoAfterMiB: +(lease.byOwner.XeGTAO.mib / 4).toFixed(2),
      totalAfterMiB: +(
        lease.measuredLeaseMiB -
        lease.byOwner.SSSR.mib * 0.75 -
        lease.byOwner.XeGTAO.mib * 0.75
      ).toFixed(2),
    },
  },
  ablation: ablationRows,
};
await writeFile(resolve(base, "cost-model-r3.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.measured, null, 2));
console.log(JSON.stringify(report.gapDecomposition, null, 2));
console.log(
  JSON.stringify(
    { owners: report.ownerShares.rows, ownerMeanSum: report.ownerShares.ownerMeanSum },
    null,
    2,
  ),
);
console.log(JSON.stringify({ isolation: report.isolation, candidates: report.candidates }, null, 2));
console.log(JSON.stringify({ lease: { measuredMiB: report.lease.measuredMiB, overByMiB: report.lease.overByMiB, projection: report.lease.halfRateProjection, byOwner: report.lease.byOwner } }, null, 2));
