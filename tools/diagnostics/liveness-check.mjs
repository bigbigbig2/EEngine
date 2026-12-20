#!/usr/bin/env node
// M0 Single-Toggle A/B Liveness Probe (docs/modules/M0-truth-and-roofline.md).
// Verifies that a production pass / feature toggle (`--override revert.*` or `--effect key=val`)
// produces a statistically coherent delta in the final post-translucency display-domain HDR image
// (`post_translucency_hdr`, G-6) above the empirically measured A1-vs-A2 null noise floor.
//
// Methodology (calibrated via live GPU negative control):
//   1. Stride alignment: `flushFrames + settle` is aligned to a multiple of 16 frames so Arm A1, Arm A2,
//      and Arm B land on the exact same Halton TAA sub-pixel jitter index (zero edge-shift mismatch).
//   2. Three-arm A1 / A2 / B protocol in one session:
//        - Arm A1: clean baseline
//        - Arm A2: identical clean baseline (measures true stochastic Monte Carlo / cache-cursor null floor)
//        - Arm B : toggled `--override` / `--effect`
//   3. Dual detector:
//        - Exact-pixel stats (`maxAbsDiff`, `meanAbsDiff`, `p99AbsDiff`, `changedFraction`)
//        - Coherent `16x16` spatial block-mean diff (`blockMaxDiff`, `blockP99Diff`) which suppresses zero-mean
//          per-pixel MC noise by 16x while preserving localized pass outputs (e.g. a 50px reflective sphere) at 100%.
//   4. Verdict (`verdict.mjs`):
//        - Any non-finite pixel => INVALID (exit 2).
//        - Alive iff BOTH `signal > threshold` AND (when null noise > 1e-6) coherent signal exceeds null floor
//          (`blockMaxRatio >= minSignalToNull` OR `p99Ratio >= minSignalToNull`) against BOTH A1 and A2.
//        - Default mode: alive => PASS (0); dead / unconsumed / indistinguishable from null => INVALID (2).
//        - `--expect-zero` guard mode: alive => FAIL (1); dead/unchanged => PASS (0).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS, resetPoseState, waitWorldSdfQuiet } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { exitCodeFor } from "./verdict.mjs";

const W709 = [0.2126, 0.7152, 0.0722];
const JITTER_PERIOD = 16;
const FLUSH_FRAMES = 2;

function parseEffectEntry(spec) {
  const idx = spec.indexOf("=");
  if (idx <= 0 || idx === spec.length - 1) {
    throw new Error(`--effect expects key=value (got ${JSON.stringify(spec)})`);
  }
  const key = spec.slice(0, idx).trim();
  const raw = spec.slice(idx + 1).trim();
  let value;
  if (raw === "true" || raw === "1") value = true;
  else if (raw === "false" || raw === "0") value = false;
  else if (/^-?\d+(\.\d+)?$/.test(raw)) value = Number(raw);
  else value = raw;
  if ((key === "renderScale" || key === "vsmBudget" || key === "sseThreshold" || key === "peripherySseBoost") && typeof value === "boolean") {
    value = value ? 1 : 0;
  }
  return [key, value];
}

export function parseLivenessArgs(argv) {
  const o = {
    caseId: "pg-lighting-parity",
    pose: null,
    overrides: [],
    effects: {},
    query: {},
    warmup: 128,
    settle: 28, // + 2 flushFrames + 4 avgFrames -> aligned to 16-frame Halton period
    avgFrames: 4,
    resetGi: null, // auto: true for GI overrides/effects, false otherwise (keeps GI cache warm -> ultra-low null floor)
    threshold: 1e-4,
    pixelEpsilon: 1e-5,
    minSignalToNull: 2.5,
    blockSize: 8,
    expectZero: false,
    out: null
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--case") o.caseId = argv[++i];
    else if (a === "--pose") o.pose = argv[++i];
    else if (a === "--override" || a === "--overrides") {
      for (const id of String(argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
        o.overrides.push(id);
      }
    } else if (a === "--effect") {
      const [k, v] = parseEffectEntry(String(argv[++i] ?? ""));
      o.effects[k] = v;
    } else if (a === "--query") {
      const spec = String(argv[++i] ?? "");
      const eq = spec.indexOf("=");
      if (eq <= 0) throw new Error(`--query expects key=value (got ${JSON.stringify(spec)})`);
      o.query[spec.slice(0, eq).trim()] = spec.slice(eq + 1).trim();
    } else if (a === "--warmup") {
      o.warmup = Math.max(0, Number(argv[++i]));
    } else if (a === "--settle") {
      o.settle = Math.max(1, Number(argv[++i]));
    } else if (a === "--avg-frames") {
      o.avgFrames = Math.max(1, Math.min(16, Math.floor(Number(argv[++i]))));
    } else if (a === "--reset-gi") {
      o.resetGi = true;
    } else if (a === "--no-reset-gi") {
      o.resetGi = false;
    } else if (a === "--threshold") {
      o.threshold = Math.max(0, Number(argv[++i]));
    } else if (a === "--pixel-epsilon") {
      o.pixelEpsilon = Math.max(0, Number(argv[++i]));
    } else if (a === "--min-snr") {
      o.minSignalToNull = Math.max(1.0, Number(argv[++i]));
    } else if (a === "--block-size") {
      o.blockSize = Math.max(1, Math.floor(Number(argv[++i])));
    } else if (a === "--expect-zero") {
      o.expectZero = true;
    } else if (a === "--out") {
      o.out = argv[++i];
    } else {
      throw new Error(`unknown option ${a}`);
    }
  }
  if (!o.overrides.length && !Object.keys(o.effects).length) {
    throw new Error("liveness-check requires at least one --override <revert.id> or --effect <key=val>");
  }
  if (!Number.isFinite(o.settle) || !Number.isFinite(o.threshold) || !Number.isFinite(o.pixelEpsilon) || !Number.isFinite(o.minSignalToNull)) {
    throw new Error("numeric arguments must be finite");
  }
  return o;
}

/** Compute per-pixel + spatial-block-mean difference statistics between two linear RGB frames. */
export function computeFrameDiffStats(aRgb, bRgb, { width = null, height = null, blockSize = 16, pixelEpsilon = 1e-5 } = {}) {
  if (!aRgb || !bRgb || aRgb.length !== bRgb.length || aRgb.length === 0 || aRgb.length % 3 !== 0) {
    return { valid: false, reason: "frame buffer dimensions invalid or mismatched", pixelCount: 0, nonFiniteCount: 0 };
  }
  const pixelCount = aRgb.length / 3;
  const diffs = new Float32Array(pixelCount);
  let nonFiniteCount = 0;
  let maxAbsDiff = 0;
  let sumAbsDiff = 0;
  let changedPixels = 0;
  let aLumSum = 0;
  let bLumSum = 0;
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 3;
    const ar = aRgb[o], ag = aRgb[o + 1], ab = aRgb[o + 2];
    const br = bRgb[o], bg = bRgb[o + 1], bb = bRgb[o + 2];
    if (
      !Number.isFinite(ar) || !Number.isFinite(ag) || !Number.isFinite(ab) ||
      !Number.isFinite(br) || !Number.isFinite(bg) || !Number.isFinite(bb)
    ) {
      nonFiniteCount++;
      continue;
    }
    const d = Math.max(Math.abs(ar - br), Math.abs(ag - bg), Math.abs(ab - bb));
    diffs[i] = d;
    if (d > maxAbsDiff) maxAbsDiff = d;
    sumAbsDiff += d;
    if (d > pixelEpsilon) changedPixels++;
    aLumSum += W709[0] * ar + W709[1] * ag + W709[2] * ab;
    bLumSum += W709[0] * br + W709[1] * bg + W709[2] * bb;
  }
  if (nonFiniteCount > 0) {
    return { valid: false, reason: `non-finite pixels detected (${nonFiniteCount})`, pixelCount, nonFiniteCount };
  }
  const sorted = Float32Array.from(diffs).sort();
  const p99AbsDiff = sorted[Math.min(pixelCount - 1, Math.floor(pixelCount * 0.99))];

  // Signed per-channel spatial block-mean difference: cancels zero-mean MC noise by sqrt(blockSize^2) = blockSize.
  let blockMaxDiff = maxAbsDiff;
  let blockP99Diff = p99AbsDiff;
  let blockMeanDiff = sumAbsDiff / pixelCount;
  if (width && height && width * height === pixelCount && blockSize > 1 && width >= blockSize && height >= blockSize) {
    const bxCount = Math.floor(width / blockSize);
    const byCount = Math.floor(height / blockSize);
    const bDiffs = new Float32Array(bxCount * byCount);
    const invArea = 1 / (blockSize * blockSize);
    let bMax = 0;
    let bSum = 0;
    let bi = 0;
    for (let by = 0; by < byCount; by++) {
      for (let bx = 0; bx < bxCount; bx++) {
        let dr = 0, dg = 0, db = 0;
        for (let dy = 0; dy < blockSize; dy++) {
          const row = (by * blockSize + dy) * width + bx * blockSize;
          for (let dx = 0; dx < blockSize; dx++) {
            const o = (row + dx) * 3;
            dr += aRgb[o] - bRgb[o];
            dg += aRgb[o + 1] - bRgb[o + 1];
            db += aRgb[o + 2] - bRgb[o + 2];
          }
        }
        const bd = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db)) * invArea;
        bDiffs[bi++] = bd;
        if (bd > bMax) bMax = bd;
        bSum += bd;
      }
    }
    const bSorted = Float32Array.from(bDiffs).sort();
    blockMaxDiff = bMax;
    blockP99Diff = bSorted[Math.min(bSorted.length - 1, Math.floor(bSorted.length * 0.99))];
    blockMeanDiff = bSum / bSorted.length;
  }

  return {
    valid: true,
    pixelCount,
    nonFiniteCount: 0,
    maxAbsDiff: +maxAbsDiff.toPrecision(6),
    meanAbsDiff: +(sumAbsDiff / pixelCount).toPrecision(6),
    p99AbsDiff: +p99AbsDiff.toPrecision(6),
    blockMaxDiff: +blockMaxDiff.toPrecision(6),
    blockP99Diff: +blockP99Diff.toPrecision(6),
    blockMeanDiff: +blockMeanDiff.toPrecision(6),
    changedPixels,
    changedFraction: +(changedPixels / pixelCount).toFixed(6),
    aMeanLum: +(aLumSum / pixelCount).toPrecision(6),
    bMeanLum: +(bLumSum / pixelCount).toPrecision(6)
  };
}

/**
 * Pure pixel-level & null-calibrated liveness judge.
 * - If `nullRgb` (Arm A2) is omitted, compares `baseRgb` vs `altRgb` directly against `threshold`.
 * - If `nullRgb` (Arm A2) is provided, compares both `(A1, B)` and `(A2, B)` against the empirical `(A1, A2)` null floor:
 *   a live pass must exceed BOTH `threshold` AND `minSignalToNull * nullFloor` coherently (on `blockMaxDiff` or `p99AbsDiff`).
 */
export function compareLivenessFrames(
  baseRgb,
  altRgb,
  {
    nullRgb = null,
    width = null,
    height = null,
    blockSize = 16,
    threshold = 1e-4,
    pixelEpsilon = 1e-5,
    minSignalToNull = 2.5,
    expectZero = false
  } = {}
) {
  const ab = computeFrameDiffStats(baseRgb, altRgb, { width, height, blockSize, pixelEpsilon });
  if (!ab.valid) {
    return { status: "INVALID", alive: false, reason: ab.reason, pixelCount: ab.pixelCount, nonFiniteCount: ab.nonFiniteCount };
  }

  let nullStats = null;
  let a2bStats = null;
  let blockMaxSnr = null;
  let blockP99Snr = null;
  let p99Snr = null;
  let alive;

  if (nullRgb) {
    nullStats = computeFrameDiffStats(baseRgb, nullRgb, { width, height, blockSize, pixelEpsilon });
    a2bStats = computeFrameDiffStats(nullRgb, altRgb, { width, height, blockSize, pixelEpsilon });
    if (!nullStats.valid || !a2bStats.valid) {
      return {
        status: "INVALID",
        alive: false,
        reason: nullStats.reason ?? a2bStats.reason ?? "null calibration arm invalid",
        pixelCount: ab.pixelCount,
        nonFiniteCount: (nullStats.nonFiniteCount ?? 0) + (a2bStats.nonFiniteCount ?? 0)
      };
    }
    const minBlockMax = Math.min(ab.blockMaxDiff, a2bStats.blockMaxDiff);
    const minBlockP99 = Math.min(ab.blockP99Diff, a2bStats.blockP99Diff);
    const minP99 = Math.min(ab.p99AbsDiff, a2bStats.p99AbsDiff);
    const nullBlockFloor = Math.max(nullStats.blockMaxDiff, threshold * 0.25);
    const nullBlockP99Floor = Math.max(nullStats.blockP99Diff, threshold * 0.1);
    const nullP99Floor = Math.max(nullStats.p99AbsDiff, threshold * 0.25);
    blockMaxSnr = +(minBlockMax / nullBlockFloor).toFixed(3);
    blockP99Snr = +(minBlockP99 / nullBlockP99Floor).toFixed(3);
    p99Snr = +(minP99 / nullP99Floor).toFixed(3);

    const exceedsAbs = minBlockMax > threshold || ab.maxAbsDiff > threshold;
    const exceedsNull =
      nullStats.maxAbsDiff <= threshold
        ? ab.maxAbsDiff > threshold
        : blockMaxSnr >= minSignalToNull || blockP99Snr >= minSignalToNull || p99Snr >= minSignalToNull;
    alive = exceedsAbs && exceedsNull;
  } else {
    alive = ab.maxAbsDiff > threshold;
  }

  let status;
  let reason = null;
  if (expectZero) {
    status = alive ? "FAIL" : "PASS";
    if (alive) {
      reason = nullStats
        ? `expected zero visual delta, observed coherent signal above null floor (blockMaxSnr=${blockMaxSnr}x, blockP99Snr=${blockP99Snr}x)`
        : `expected zero visual delta (<= ${threshold}), observed maxAbsDiff=${ab.maxAbsDiff}`;
    }
  } else {
    status = alive ? "PASS" : "INVALID";
    if (!alive) {
      reason = nullStats
        ? `dead pass or unconsumed toggle: delta indistinguishable from A1/A2 null noise floor (blockMaxSnr=${blockMaxSnr}x, blockP99Snr=${blockP99Snr}x, p99Snr=${p99Snr}x < ${minSignalToNull}x)`
        : `dead pass or unconsumed toggle: maxAbsDiff=${ab.maxAbsDiff} <= threshold ${threshold}`;
    }
  }

  return {
    status,
    alive,
    reason,
    pixelCount: ab.pixelCount,
    nonFiniteCount: 0,
    threshold,
    pixelEpsilon,
    minSignalToNull,
    expectZero,
    maxAbsDiff: ab.maxAbsDiff,
    meanAbsDiff: ab.meanAbsDiff,
    p99AbsDiff: ab.p99AbsDiff,
    blockMaxDiff: ab.blockMaxDiff,
    blockP99Diff: ab.blockP99Diff,
    blockMeanDiff: ab.blockMeanDiff,
    changedPixels: ab.changedPixels,
    changedFraction: ab.changedFraction,
    baseMeanLum: ab.aMeanLum,
    altMeanLum: ab.bMeanLum,
    ...(nullStats
      ? {
          nullCalibration: {
            nullMaxAbsDiff: nullStats.maxAbsDiff,
            nullMeanAbsDiff: nullStats.meanAbsDiff,
            nullP99AbsDiff: nullStats.p99AbsDiff,
            nullBlockMaxDiff: nullStats.blockMaxDiff,
            nullBlockP99Diff: nullStats.blockP99Diff,
            blockMaxSnr,
            blockP99Snr,
            p99Snr
          }
        }
      : {})
  };
}

async function grabPostTranslucency(session, g6Armed) {
  const ch = await captureChannels(
    session,
    g6Armed ? ["post_translucency_hdr", "linear_hdr"] : ["linear_hdr"],
    { float32: true }
  );
  const useG6 = Boolean(ch.post_translucency_hdr?.available);
  const rec = useG6 ? ch.post_translucency_hdr : ch.linear_hdr;
  if (!rec?.available) {
    throw new Error(`HDR readback unavailable: ${rec?.reason ?? "unknown"}`);
  }
  const frameCount = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?._defaultViewState?.frameCount ?? 0);
  return {
    channel: useG6 ? "post_translucency_hdr" : "linear_hdr",
    width: rec.width,
    height: rec.height,
    frameCount,
    rgb: pick(rec, [0, 1, 2])
  };
}

async function grabAveragedArm(session, adapter, g6Armed, avgFrames) {
  const first = await grabPostTranslucency(session, g6Armed);
  if (avgFrames <= 1) return first;
  const acc = Float32Array.from(first.rgb);
  let lastFrame = first.frameCount;
  for (let k = 1; k < avgFrames; k++) {
    await adapter.step(session, 1, 1 / 60);
    const next = await grabPostTranslucency(session, g6Armed);
    if (next.frameCount <= lastFrame) {
      throw new Error(`liveness capture stalled during averaging (frameCount stayed at ${next.frameCount})`);
    }
    lastFrame = next.frameCount;
    for (let i = 0; i < acc.length; i++) acc[i] += next.rgb[i];
  }
  const inv = 1 / avgFrames;
  for (let i = 0; i < acc.length; i++) acc[i] *= inv;
  return { ...first, frameCount: lastFrame, rgb: acc };
}

function alignSettleToJitterPeriod(settle, flushFrames = FLUSH_FRAMES, avgFrames = 1, period = JITTER_PERIOD) {
  const extra = flushFrames + Math.max(0, avgFrames - 1);
  const total = Math.ceil((settle + extra) / period) * period;
  return Math.max(1, total - extra);
}

async function main() {
  const args = parseLivenessArgs(process.argv.slice(2));
  const alignedSettle = alignSettleToJitterPeriod(args.settle, FLUSH_FRAMES, args.avgFrames);
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  if (!adapter) throw new Error(`unknown adapter ${caseDef.adapter}`);
  const pose = args.pose ? caseDef.poses.find((p) => p.id === args.pose) : caseDef.poses[0];
  if (!pose) throw new Error(`unknown pose ${args.pose} in ${args.caseId}`);

  const t0 = Date.now();
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "m0-liveness-check", waitMs: 120_000 });
  let session;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    const urlCaseDef = Object.keys(args.query).length
      ? { ...caseDef, query: { ...(caseDef.query ?? {}), ...args.query } }
      : caseDef;
    await session.page.goto(`${session.origin}${adapter.url(urlCaseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    if (pose.lighting) await adapter.setLighting(session, pose.lighting);
    if (caseDef.compare?.dynamicsOff) await adapter.setDynamics(session, caseDef.compare.dynamicsOff);
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring scene");
    await waitWorldSdfQuiet(session, adapter);
    await adapter.setPose(session, pose);

    let g6Armed = false;
    try {
      await session.ecp("visual", "set_capture_taps", { taps: ["present.input"] });
      g6Armed = true;
    } catch {
      g6Armed = false;
    }

    const autoResetGi =
      args.overrides.some((id) => id.includes("gi-") || id.includes("sharc")) ||
      Object.prototype.hasOwnProperty.call(args.effects, "gi");
    const resetGiBetweenArms = args.resetGi ?? autoResetGi;
    const resetVsmBetweenArms =
      args.overrides.some((id) => id.includes("vsm") || id.includes("direct-local")) ||
      Object.prototype.hasOwnProperty.call(args.effects, "shadows");

    // Initial one-time warmup so GI surface cache and VSM converge before A1 / A2 / B comparison.
    await session.ecp("visual", "clear_capture_overrides", {});
    await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: FLUSH_FRAMES });
    if (args.warmup > 0) {
      await adapter.step(session, args.warmup, 1 / 60);
    }

    // Arm A1: clean production baseline.
    await resetPoseState(session, adapter, { giCache: resetGiBetweenArms, vsm: resetVsmBetweenArms, flushFrames: FLUSH_FRAMES });
    await adapter.step(session, alignedSettle, 1 / 60);
    const armA1 = await grabAveragedArm(session, adapter, g6Armed, args.avgFrames);

    // Arm A2: identical baseline repetition on exact same jitter phase -> empirical null noise floor.
    await resetPoseState(session, adapter, { giCache: resetGiBetweenArms, vsm: resetVsmBetweenArms, flushFrames: FLUSH_FRAMES });
    await adapter.step(session, alignedSettle, 1 / 60);
    const armA2 = await grabAveragedArm(session, adapter, g6Armed, args.avgFrames);
    if (armA2.frameCount <= armA1.frameCount) {
      throw new Error(`Arm A2 rendered 0 frames (frameCount stayed at ${armA2.frameCount})`);
    }

    // Arm B: single-toggle override and/or effect patch on exact same jitter phase.
    let overrideResult = null;
    if (args.overrides.length) {
      overrideResult = await session.ecp("visual", "set_capture_overrides", { off: args.overrides });
      if (Array.isArray(overrideResult.unknown) && overrideResult.unknown.length > 0) {
        const report = {
          protocol: "eengine-m0-liveness-v2",
          status: "INVALID",
          reason: `unknown capture override id(s): ${overrideResult.unknown.join(", ")}`,
          caseId: args.caseId,
          pose: pose.id,
          overrides: args.overrides,
          effects: args.effects,
          unknownOverrides: overrideResult.unknown,
          wallMs: Date.now() - t0
        };
        if (args.out) {
          mkdirSync(dirname(resolve(REPO_ROOT, args.out)), { recursive: true });
          writeFileSync(resolve(REPO_ROOT, args.out), JSON.stringify(report, null, 2));
        }
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = exitCodeFor("INVALID");
        return;
      }
    }
    let effectResult = null;
    if (Object.keys(args.effects).length) {
      effectResult = await session.ecp("perf", "set_effects", args.effects);
      // Toggling effects (e.g. sssr=false) can trigger async FrameProgram/shader recompilation;
      // wait until frames genuinely resume rendering before starting the aligned Arm B settle.
      if (!(await adapter.waitForFrames(session)).ready) {
        throw new Error("Arm B did not resume rendering after perf.set_effects");
      }
    }
    await resetPoseState(session, adapter, { giCache: resetGiBetweenArms, vsm: resetVsmBetweenArms, flushFrames: FLUSH_FRAMES });
    await adapter.step(session, alignedSettle, 1 / 60);
    const armB = await grabAveragedArm(session, adapter, g6Armed, args.avgFrames);
    if (armB.frameCount <= armA2.frameCount) {
      throw new Error(`Arm B rendered 0 frames (frameCount stayed at ${armB.frameCount})`);
    }

    await session.ecp("visual", "clear_capture_overrides", {}).catch(() => {});
    if (g6Armed) await session.ecp("visual", "clear_capture_taps", {}).catch(() => {});

    const cmp = compareLivenessFrames(armA1.rgb, armB.rgb, {
      nullRgb: armA2.rgb,
      width: armA1.width,
      height: armA1.height,
      blockSize: args.blockSize,
      threshold: args.threshold,
      pixelEpsilon: args.pixelEpsilon,
      minSignalToNull: args.minSignalToNull,
      expectZero: args.expectZero
    });
    const report = {
      protocol: "eengine-m0-liveness-v2",
      caseId: args.caseId,
      pose: pose.id,
      settleFramesRequested: args.settle,
      settleFramesAligned: alignedSettle,
      strideFrames: alignedSettle + FLUSH_FRAMES,
      width: armA1.width,
      height: armA1.height,
      hdrChannel: armA1.channel,
      armBChannel: armB.channel,
      overrides: args.overrides,
      effects: args.effects,
      overrideArmed: overrideResult?.armed ?? [],
      effectApplied: effectResult ? { before: effectResult.before, after: effectResult.after } : null,
      wallMs: Date.now() - t0,
      ...cmp
    };
    if (args.out) {
      const target = resolve(REPO_ROOT, args.out);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = exitCodeFor(report.status);
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exitCode = 3;
  });
}
