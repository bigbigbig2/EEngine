// Self-calibration & contract tests for the Automated Hardware Roofline (T_floor, eta) & Lifecycle Gate:
// - Reference GPU physical constants match `docs/performance/README.md` §2.2 to 4 decimal places
// - P1 Steady Roofline (rejects missing timestamp-query; scales internal vs output scopes under FSR3; ranks wasteMs)
// - P2 Dynamic/Streaming Tail-Spike Gate (no fixed 16.67 ms cap; catches 75-824 ms VSM/streaming spikes)
// - P4 Anchor A5 (`0 Pass / 0 B` when disabled)
// - Break-Even Cost Card (`0% / 50% / 100%` hit-rate gate)
// - Serial 4-Leg `A1 -> B1 -> B2 -> A2` ABBA thermal-drift cancellation & >5% drift invalidation
// - End-to-end `roofline-ledger.mjs offline` CLI report generation
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  GPU_PROFILES,
  buildViewportContext,
  computeScopeRoofline,
  evaluateAbba,
  evaluateBreakEvenCard,
  evaluateSteadyRoofline,
  evaluateTailSpikes,
  evaluateZeroWhenOff,
  resolveGpuProfile,
  timingInvalidReason
} from "../diagnostics/lib/roofline-model.mjs";
import { clockInvalidReason, probeGpuClockLock, sampleGpuClocks } from "../diagnostics/lib/gpu-clock.mjs";
import { aggregateMotionTailCaptures, parseRooflineArgs, summarizeCapture } from "../diagnostics/roofline-ledger.mjs";

test("GPU reference profiles reproduce docs/performance/README.md §2.2 physical 1080p bandwidth floors", () => {
  const px1080 = 1920 * 1080;
  const rgba16fBytes = px1080 * 8; // 16,588,800 B

  const g1650 = resolveGpuProfile("NVIDIA GeForce GTX 1650 Ti");
  assert.equal(g1650.id, "gtx-1650-ti");
  const single1650Ms = (rgba16fBytes / (g1650.bandwidthGBps * 1e9)) * 1e3;
  assert.equal(+single1650Ms.toFixed(4), 0.0864);
  assert.equal(+(single1650Ms * 2).toFixed(4), 0.1728);

  const g2060s = resolveGpuProfile("RTX 2060 SUPER");
  assert.equal(g2060s.id, "rtx-2060-super");
  const single2060Ms = (rgba16fBytes / (g2060s.bandwidthGBps * 1e9)) * 1e3;
  assert.equal(+single2060Ms.toFixed(4), 0.0370);
  assert.equal(+(single2060Ms * 2).toFixed(4), 0.0741);
});

test("computeScopeRoofline: internal-res scopes scale with FSR3 renderScale while Present stays at display output", () => {
  const gpu = GPU_PROFILES["gtx-1650-ti"];
  const ctxNative = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 1.0 });
  const ctxFsr3 = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 0.67 });

  const presentNative = computeScopeRoofline({ owner: "SurfacePresentPass", name: "SurfacePresentPass/addToGraph/render-1", p50Ms: 0.35 }, gpu, ctxNative);
  const presentFsr3 = computeScopeRoofline({ owner: "SurfacePresentPass", name: "SurfacePresentPass/addToGraph/render-1", p50Ms: 0.35 }, gpu, ctxFsr3);
  assert.equal(presentNative.tFloorMs, presentFsr3.tFloorMs, "Present pass operates on display pixels regardless of internal scale");
  assert.equal(presentNative.bottleneck, "Bandwidth-bound");
  assert.ok(presentNative.eta > 0.35 && presentNative.eta < 0.45);

  const defNative = computeScopeRoofline({ owner: "OpaqueDeferredLightingPass", name: "Opaque deferred/GI & environment", p50Ms: 1.6 }, gpu, ctxNative);
  const defFsr3 = computeScopeRoofline({ owner: "OpaqueDeferredLightingPass", name: "Opaque deferred/GI & environment", p50Ms: 0.8 }, gpu, ctxFsr3);
  const ratio = defFsr3.tFloorMs / defNative.tFloorMs;
  assert.ok(Math.abs(ratio - 0.67 * 0.67) < 0.02, `internal floor ratio ${ratio} should track renderScale^2`);
  // RendererCore.ts:3193 exact 16-pixel alignment at 1920x1080 @ 0.67 -> 1280x720 (not 1286x724)
  assert.equal(ctxFsr3.internalWidth, 1280);
  assert.equal(ctxFsr3.internalHeight, 720);

  for (const name of ["GI/screen probes fused", "Refl/TraceCwbvh8", "Refl/HitLight", "Refl/HitLightOverflow"]) {
    const unknown = computeScopeRoofline({ owner: "HybridReflectionsRuntime", name, p50Ms: 2 }, gpu, ctxNative);
    assert.equal(unknown.status, "UNCOVERED");
    assert.equal(unknown.eta, null);
  }
});

test("P1 evaluateSteadyRoofline: rejects missing timestamp-query; passes healthy frame; flags low-eta debt & dead resources", () => {
  const noTs = evaluateSteadyRoofline({
    capture: { hasTimestampQuery: false, gpuCommandMs: { p50: 10 }, gpuProductionUnionMs: { p50: 9.5 } },
    gpuProfile: "gtx-1650-ti"
  });
  assert.equal(noTs.status, "INVALID");

  const healthyCapture = {
    hasTimestampQuery: true, timestampResolution: { samples: 64, gcdNs: "1", quantized: false }, clock: { before: { available: true, smMHz: 1500, memMHz: 5000 }, after: { available: true, smMHz: 1500, memMHz: 5000 } },
    gpuCommandMs: { p50: 2.1, p95: 2.3, p99: 2.4, max: 2.6 },
    gpuProductionUnionMs: { p50: 1.95 },
    gpuUnattributedMs: { p50: 0.15 },
    topScopes: [
      { owner: "OpaqueDeferredLightingPass", name: "Opaque deferred/GI & environment", p50Ms: 1.45, p95Ms: 1.55 },
      { owner: "SurfacePresentPass", name: "SurfacePresentPass/addToGraph/render-1", p50Ms: 0.36, p95Ms: 0.39 },
      { owner: "HierarchicalZBuffer", name: "HierarchicalZBuffer/build/compute-1", p50Ms: 0.14, p95Ms: 0.16 }
    ]
  };
  healthyCapture.scopeFrames = [{ serial: 1, commandMs: 2.1, scopes: healthyCapture.topScopes.map(scope => ({
    key: scope.name.startsWith(scope.owner + "/") ? scope.name : scope.owner + "/" + scope.name, ms: scope.p50Ms, occurrences: 1
  })) }];
  const fgClean = {
    available: true,
    summary: { livePassCount: 18, culledPassCount: 4, deadOrSingleUseResourceCount: 0, historyStormCount: 0 }
  };
  const ok = evaluateSteadyRoofline({ capture: healthyCapture, frameGraph: fgClean, gpuProfile: "gtx-1650-ti", thresholds: { maxLivePasses: 20 } });
  assert.equal(ok.status, "PASS");
  assert.equal(ok.debtScopes.length, 0);
  assert.ok(Math.abs(ok.frame.modeledAggregateEta - ok.frame.modeledFloorSumMs / 2.1) < 0.0001);
  const alternate = structuredClone(healthyCapture);
  alternate.scopeFrames.push({ serial: 2, commandMs: 2.3, scopes: [alternate.scopeFrames[0].scopes[0]] });
  const mixed = evaluateSteadyRoofline({ capture: alternate, gpuProfile: "gtx-1650-ti" });
  assert.ok(mixed.frame.modeledFloorSumMs < ok.frame.modeledFloorSumMs);
  alternate.scopeFrames[1].serial = 1;
  assert.equal(evaluateSteadyRoofline({ capture: alternate, gpuProfile: "gtx-1650-ti" }).status, "INVALID");

  // Inject severe Roofline bloat on Present (3.2 ms vs ~0.13 ms physical floor -> eta ~ 4.1 % < 15 %)
  const bloated = structuredClone(healthyCapture);
  bloated.topScopes[1].p50Ms = 3.2;
  const bad = evaluateSteadyRoofline({ capture: bloated, frameGraph: fgClean, gpuProfile: "gtx-1650-ti" });
  assert.equal(bad.status, "FAIL");
  assert.equal(bad.debtScopes.length, 1);
  assert.ok(bad.debtScopes[0].key.includes("SurfacePresentPass"));
  assert.equal(bad.scopes[0].key, bad.debtScopes[0].key, "scopes are ranked by recoverable wasteMs");
});

test("P2 evaluateTailSpikes: abolishes 16.67 ms fixed cap while catching catastrophic VSM/streaming frame spikes", () => {
  // Heavy 22 ms scene with tight frame-pacing (no spikes) MUST PASS (no 16.67 ms ceiling!).
  const heavySmooth = evaluateTailSpikes({ count: 120, p50: 22.0, p95: 24.1, p99: 25.0, max: 26.5 });
  assert.equal(heavySmooth.status, "PASS");

  // Fast 11 ms scene with M8-style 92 ms VSM invalidation spike MUST FAIL.
  const spiked = evaluateTailSpikes({ count: 120, p50: 11.2, p95: 78.4, p99: 92.1, max: 106.5 });
  assert.equal(spiked.status, "FAIL");
  assert.equal(spiked.checks.maxRatioOk, false);
  assert.equal(spiked.checks.spikeExcessOk, false);

  // 3 x 32-frame chunked perf.capture payloads from roofline-ledger --motion must aggregate frameSamples.commandMs cleanly.
  const smoothChunks = [0, 1, 2].map(() => ({
    gpuCommandMs: { p50: 15.0, p95: 16.0, max: 16.5 },
    frameSamples: { commandMs: Array.from({ length: 32 }, (_, i) => 14.5 + (i % 4) * 0.3) },
    hostAttemptWallMs: { max: 19.2 }
  }));
  const smoothTail = aggregateMotionTailCaptures(smoothChunks);
  assert.equal(smoothTail.status, "PASS");
  assert.equal(smoothTail.metrics.count, 96);
  assert.equal(smoothTail.metrics.hostMaxMs, 19.2);

  const spikedChunks = structuredClone(smoothChunks);
  spikedChunks[1].frameSamples.commandMs[10] = 68.4;
  spikedChunks[1].hostAttemptWallMs.max = 75.0;
  const spikedTail = aggregateMotionTailCaptures(spikedChunks);
  assert.equal(spikedTail.status, "FAIL");
  assert.equal(spikedTail.metrics.count, 96);
  assert.equal(spikedTail.metrics.maxMs, 68.4);
  assert.equal(spikedTail.metrics.hostMaxMs, 75.0);
  assert.equal(aggregateMotionTailCaptures([{ gpuCommandMs: { p50: 15 } }]).status, "INVALID");
});

test("P4 evaluateZeroWhenOff: enforces strict 0 Pass / 0 B on disabled subsystems", () => {
  const cleanFg = { available: true, passes: [{ name: "SurfacePresentPass/addToGraph/render-1", owner: "SurfacePresentPass", culled: false }] };
  const cleanMem = { topOwners: [{ owner: "NativeTaaRuntime", bytes: 16588800 }] };
  assert.equal(evaluateZeroWhenOff({ feature: "ao", frameGraph: cleanFg, memoryAudit: cleanMem }).status, "PASS");

  const leakyFg = {
    available: true,
    passes: [
      ...cleanFg.passes,
      { name: "XeGTAO/Temporal scalar", owner: "XeGtaoTemporal", culled: false }
    ]
  };
  const leakyMem = { topOwners: [...cleanMem.topOwners, { owner: "XeGtaoTemporal", bytes: 4194304 }] };
  const fail = evaluateZeroWhenOff({ feature: "ao", frameGraph: leakyFg, memoryAudit: leakyMem });
  assert.equal(fail.status, "FAIL");
  assert.equal(fail.residualPassCount, 1);
  assert.equal(fail.residualBytes, 4194304);
});

test("Break-Even Cost Card: enforces 0 / 50 / 100 % hit-rate payback gate", () => {
  const loseAlways = evaluateBreakEvenCard({ addFixedMs: 0.4, deleteMaxMs: 0.25 });
  assert.equal(loseAlways.status, "REJECT");

  const highHitNeeded = evaluateBreakEvenCard({ addFixedMs: 0.35, deleteMaxMs: 0.5, maxBreakEvenHitRate: 0.5 });
  assert.equal(highHitNeeded.status, "REJECT"); // needs 70 % hit rate > 50 % cap
  assert.equal(highHitNeeded.breakEvenHitRate, 0.7);

  const winner = evaluateBreakEvenCard({ addFixedMs: 0.15, deleteMaxMs: 0.6, maxBreakEvenHitRate: 0.5 });
  assert.equal(winner.status, "PASS"); // breaks even at 25 % hit rate, saves 0.15 ms @ 50 %, 0.45 ms @ 100 %
  assert.equal(winner.breakEvenHitRate, 0.25);
});

test("Serial 4-Leg ABBA: cancels linear thermal drift and invalidates > 5 % drift", () => {
  const leg = (p50, s1) => ({
    hasTimestampQuery: true, timestampResolution: { samples: 64, gcdNs: "1", quantized: false }, clock: { before: { available: true, smMHz: 1500, memMHz: 5000 }, after: { available: true, smMHz: 1500, memMHz: 5000 } },
    gpuProductionUnionMs: { p50 },
    topScopes: [{ owner: "SssrRuntime", name: "SssrRuntime/Refl/Trace", p50Ms: s1 }]
  });
  // Linear +0.2 ms thermal warm-up across A1->B1->B2->A2: true B improvement is -1.50 ms (-10 %).
  const valid = evaluateAbba({
    A1: leg(14.9, 2.4),
    B1: leg(13.47, 0.97),
    B2: leg(13.53, 1.03),
    A2: leg(15.1, 2.6)
  });
  assert.equal(valid.status, "PASS");
  assert.equal(valid.aMeanMs, 15.0);
  assert.equal(valid.bMeanMs, 13.5);
  assert.equal(valid.deltaMs, -1.5);
  assert.equal(valid.deltaPct, -10.0);
  assert.equal(valid.scopeDeltas[0].deltaMs, -1.5);

  // 8 % thermal throttle spike between A1 and A2 -> INVALID
  const drifted = evaluateAbba({
    A1: leg(15.0, 2.5),
    B1: leg(14.0, 1.5),
    B2: leg(14.1, 1.6),
    A2: leg(16.3, 2.8)
  });
  assert.equal(drifted.status, "INVALID");
  assert.ok(drifted.aDriftPct > 5);
});

test("roofline-ledger.mjs CLI: argument parsing & offline JSON->HTML report pipeline", () => {
  const args = parseRooflineArgs(["abba", "--a-override", "revert.m5-ao", "--pose", "atrium", "--frames", "64"]);
  assert.equal(args.mode, "abba");
  assert.deepEqual(args.aOverride, ["revert.m5-ao"]);
  assert.equal(args.pose, "atrium");

  const tmp = mkdtempSync(join(tmpdir(), "eengine-roofline-"));
  try {
    const inFile = join(tmp, "sample-capture.json");
    writeFileSync(inFile, JSON.stringify({
      pose: "hall",
      viewport: [1920, 1080],
      renderScale: 1.0,
      capture: {
        hasTimestampQuery: true, timestampResolution: { samples: 64, gcdNs: "1", quantized: false }, clock: { before: { available: true, smMHz: 1500, memMHz: 5000 }, after: { available: true, smMHz: 1500, memMHz: 5000 } },
        gpuCommandMs: { p50: 1.9, p95: 2.0, p99: 2.1, max: 2.2 },
        gpuProductionUnionMs: { p50: 1.8 },
        gpuUnattributedMs: { p50: 0.1 },
        topScopes: [
          { owner: "OpaqueDeferredLightingPass", name: "Opaque deferred/GI & environment", p50Ms: 1.42, p95Ms: 1.5 },
          { owner: "SurfacePresentPass", name: "SurfacePresentPass/addToGraph/render-1", p50Ms: 0.34, p95Ms: 0.37 }
        ]
      },
      frameGraph: { available: true, summary: { livePassCount: 19, culledPassCount: 5, deadOrSingleUseResourceCount: 0, historyStormCount: 0 } }
    }));

    const script = resolve(import.meta.dirname, "../diagnostics/roofline-ledger.mjs");
    const r = spawnSync(process.execPath, [script, "offline", inFile, "--gpu", "gtx-1650-ti"], { encoding: "utf8" });
    assert.equal(r.status, 4, r.stderr || r.stdout);
    const done = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(done.status, "UNCOVERED");
    assert.ok(existsSync(done.report));
    const html = readFileSync(done.report, "utf8");
    assert.ok(html.includes("Opaque deferred/GI &amp; environment"));
    // Clean up generated output directory inside .local/diagnostics so test leaves zero clutter
    rmSync(done.out, { recursive: true, force: true });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Q17 timing self-proof: multi-segment clocks prevent start/end masking and probeGpuClockLock resets on success", () => {
  const clk = (sm, mem = 6000) => ({ available: true, smMHz: sm, memMHz: mem });
  const tsOk = { samples: 64, gcdNs: "1", quantized: false };

  // Matching start (1860 MHz) and end (1860 MHz) MUST NOT mask a mid-leg dip to 1710 MHz (8.8% > 2%).
  const maskedLeg = {
    hasTimestampQuery: true,
    timestampResolution: tsOk,
    clock: { before: clk(1860), after: clk(1860), samples: [clk(1860), clk(1860), clk(1710), clk(1710), clk(1860), clk(1860)] },
    segments: [
      { timestampResolution: tsOk, clock: { before: clk(1860), after: clk(1860) } },
      { timestampResolution: tsOk, clock: { before: clk(1710), after: clk(1710) } },
      { timestampResolution: tsOk, clock: { before: clk(1860), after: clk(1860) } }
    ]
  };
  assert.match(clockInvalidReason(maskedLeg.clock), /across 6 capture samples/);
  assert.match(timingInvalidReason(maskedLeg), /moved/);

  // Segment-level quantized timestamps must be caught even if top-level looks fine.
  const segQuantized = {
    hasTimestampQuery: true,
    timestampResolution: tsOk,
    clock: { before: clk(1860), after: clk(1860) },
    segments: [
      { timestampResolution: tsOk, clock: { before: clk(1860), after: clk(1860) } },
      { timestampResolution: { samples: 64, gcdNs: "65536", quantized: true }, clock: { before: clk(1860), after: clk(1860) } }
    ]
  };
  assert.match(timingInvalidReason(segQuantized), /segment 1: GPU timestamps are quantized/);

  // sampleGpuClocks parses 6-column CSV with driverVersion.
  const parsed = sampleGpuClocks({
    run: () => ({ status: 0, stdout: "NVIDIA GeForce GTX 1650 Ti, 581.42, 1860, 6000, 1950, 0x0000000000000004\n" })
  });
  assert.equal(parsed.available, true);
  assert.equal(parsed.driverVersion, "581.42");
  assert.equal(parsed.smMHz, 1860);

  // probeGpuClockLock: unsupported / insufficient permission on mobile GPU falls back to bracketed sampling.
  const callsUnsup = [];
  const unsup = probeGpuClockLock({
    sample: parsed,
    run: (_exe, args) => {
      callsUnsup.push(args.join(" "));
      return { status: 3, stderr: "Setting applications clocks is not supported for GPU 00000000:01:00.0." };
    }
  });
  assert.equal(unsup.attempted, true);
  assert.equal(unsup.supported, false);
  assert.equal(unsup.policy, "bracketed-sampling-2pct-gate");
  assert.deepEqual(callsUnsup, ["-lgc 1860,1860", "-lmc 6000,6000"]);

  // probeGpuClockLock: if locking succeeds, immediately resets with -rgc / -rmc.
  const callsSup = [];
  const sup = probeGpuClockLock({
    sample: parsed,
    run: (_exe, args) => {
      callsSup.push(args.join(" "));
      return { status: 0, stdout: "Clocks set." };
    }
  });
  assert.equal(sup.supported, true);
  assert.deepEqual(callsSup, ["-lgc 1860,1860", "-rgc", "-lmc 6000,6000", "-rmc"]);
});

test("NativeTaa and 3-Pass NativeTSR scopes enforce single-output rgba16f write floor and 1/16 block-shading scaling", () => {
  const gpu = GPU_PROFILES["gtx-1650-ti"];
  const ctx1x = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 1.0 });
  const ctx067 = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 0.67 });

  const taa1x = computeScopeRoofline({ owner: "NativeTaaRuntime", name: "NativeTaa/reconstruct", p50Ms: 0.45 }, gpu, ctx1x);
  assert.equal(taa1x.modeled, true);
  assert.equal(taa1x.writeMiB, +(1920 * 1080 * 10 / 1048576).toFixed(3), "unified 1:1 writes output_history rgba16f (8 B) + rg8unorm convergence (2 B)");

  const prep = computeScopeRoofline({ owner: "NativeTaaRuntime", name: "Temporal/NativeTSR prepare", p50Ms: 0.25 }, gpu, ctx067);
  const block = computeScopeRoofline({ owner: "NativeTaaRuntime", name: "Temporal/NativeTSR block shading", p50Ms: 0.04 }, gpu, ctx067);
  const accum = computeScopeRoofline({ owner: "NativeTaaRuntime", name: "Temporal/NativeTSR accumulate", p50Ms: 0.35 }, gpu, ctx067);
  assert.equal(prep.modeled, true);
  assert.equal(block.modeled, true);
  assert.equal(accum.modeled, true);
  assert.equal(block.activeElements, Math.ceil(ctx067.internalWidth / 4) * Math.ceil(ctx067.internalHeight / 4));
  assert.equal(accum.writeMiB, +(1920 * 1080 * 10 / 1048576).toFixed(3), "accumulate writes single output_history rgba16f (8 B) + next_convergence rg8unorm (2 B)");
  assert.ok(block.tFloorMs < prep.tFloorMs && block.tFloorMs < accum.tFloorMs);
});

test("R0.08: aggregate repeated IDs only inside a submission; missing clocks invalidate the entire capture", () => {
  const timing = (scopeId, occurrence, start, end) => ({ scopeId, occurrence, clockDomain: "gpu", status: "available",
    rawStartNs: String(start * 1000000), rawEndNs: String(end * 1000000) });
  const document = {
    scopes: [227, 393, 396].map(id => ({ id, owner: "Refl", name: String(id), domain: "gpu", role: id === 227 ? "instrumentation" : "production" })),
    frames: [1, 2].map(serial => ({ key: { attemptSerial: serial }, outcome: "submitted", finalization: "complete", incompleteReasons: [],
      context: { submissionSerial: serial, rendererFrameIndex: serial - 1 }, timings: [timing(227, 0, 0, 12), timing(393, 0, 1, 3),
        timing(393, 1, 5, 7), ...(serial === 2 ? [timing(396, 0, 8, 9)] : [])] }))
  };
  const capture = summarizeCapture({ document }, 2);
  assert.deepEqual(capture.frameSamplesMs, [12, 12]);
  assert.equal(capture.allScopes[0].p50Ms, 4);
  assert.equal(capture.allScopes[1].samples, 1);
  document.frames[1].timings[1].rawStartNs = null;
  assert.throws(() => summarizeCapture({ document }, 2), /incomplete/);
});
