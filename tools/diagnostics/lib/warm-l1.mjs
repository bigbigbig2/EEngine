// Warm-session L1 execution contract on tools/ecp/daemon.mjs (refactoring plan V2 §2.9 R0-4 / Q16).
//
// Rules:
// 1. Every warm L1 run rebuilds all renderer/effect state from zero (destroys any prior Renderer, clears module-level
//    capture taps/overrides/lighting-terms, navigates through about:blank, and runs full settle frames — zero
//    threshold or sample-count relaxation). Reuse is restricted to the persistent Chrome/GPU process, Dawn pipeline
//    compilation cache, and Vite transform server.
// 2. Every run receipt carries `inputFingerprint` (bound to sourceIdentity + case + tools + canonical check args),
//    `harnessFingerprint` (the same basis WITHOUT the engine source: measurement tools, ECP daemon, engine devtools,
//    case, source map, check args) and `stateManifest` (`before` right after zero-state rebuild & scene configure,
//    `after` on check teardown).
// 3. The cold-start ledger is keyed by `harnessFingerprint` (R0b review R1): warm/cold equivalence is a property of the
//    measurement harness, so a production-code edit must not force a fresh cold calibration, otherwise the warm path
//    never speeds up the "edit a little, verify now" loop of plan V2 §2.4. A harness is calibrated once a warm run
//    matched >= 2 cold runs of the SAME `inputFingerprint` (verdict + metrics inside the cold self-noise envelope).
//    Later warm runs with a different engine source are then accepted on the calibrated harness, guarded by the state
//    manifest, the 120 s budget and the periodic cold audit (`auditEvery`, default 5). Warm runs whose
//    `inputFingerprint` has cold runs on record are still compared metric by metric. Any contamination, overdue
//    audit, mismatch, uncalibrated harness or budget overrun downgrades the warm verdict to `UNCOVERED` (exit 4).
//    Acceptance commits still require one cold run (plan V2 §2.9 R0b exit).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ADAPTERS } from "../browser/adapters.mjs";
import { buildReceipt, treeContentHash } from "./evidence-set.mjs";
import { L1_BUDGET_MS } from "./l1-budget.mjs";

export const WARM_L1_PROTOCOL = "eengine-warm-l1-v2";
export const DEFAULT_COLD_AUDIT_EVERY = 5;
export const DEFAULT_COLD_HISTORY = 4;
/** Repo paths whose content defines the measurement harness (engine production source deliberately excluded). */
export const HARNESS_PATHS = Object.freeze(["tools/diagnostics", "tools/ecp", "engine/src/devtools"]);
export const DYNAMICS_OFF = Object.freeze({ shutterAuto: false, movingBox: false, alcoveLightOrbit: false });

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function canonical(v) {
  if (Array.isArray(v)) {
    return v.map(canonical);
  }
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  }
  return v === undefined ? null : v;
}

export function defaultWarmLedgerPath(repoRoot) {
  return resolve(repoRoot, ".local/validation/warm-l1-ledger.json");
}

export function buildL1Receipt({ repoRoot, checkId, caseId, args = {}, mode = "cold", extra = {}, harnessHash = null }) {
  const caseDir = resolve(repoRoot, "validation/labs/proving-ground", caseId);
  const cleanArgs = canonical(args);
  const receipt = buildReceipt({
    repoRoot,
    caseDir,
    args: { checkId, caseId, ...cleanArgs },
    extra: { mode, ...extra }
  });
  const inputBasis = {
    protocol: WARM_L1_PROTOCOL,
    head: receipt.head,
    dirty: receipt.dirty,
    dirtyHash: receipt.dirtyHash,
    case: receipt.case,
    sourceMap: receipt.sourceMap,
    tools: receipt.tools,
    checkId,
    caseId,
    args: cleanArgs
  };
  const inputFingerprint = sha256(JSON.stringify(inputBasis));
  const harness = harnessHash ?? treeContentHash(repoRoot, [...HARNESS_PATHS]).hash;
  const harnessFingerprint = sha256(JSON.stringify({
    protocol: WARM_L1_PROTOCOL,
    harness,
    case: receipt.case,
    sourceMap: receipt.sourceMap,
    checkId,
    caseId,
    args: cleanArgs
  }));
  return { ...receipt, checkId, caseId, mode, inputFingerprint, harnessFingerprint, harness };
}

function hookForAdapter(adapterId) {
  if (adapterId === "gi-lab") {
    return "giLab";
  }
  if (adapterId === "lighting-parity") {
    return "parityLab";
  }
  return "provingGround";
}

/** Read-only snapshot of live page, renderer, effect switches, and capture state. */
export async function readPageStateManifest(session, { repoRoot, adapterId, readyFrame = null } = {}) {
  const hook = hookForAdapter(adapterId);
  const repoPosix = resolve(repoRoot).replaceAll("\\", "/");
  const prefix = encodeURI(`/@fs/${repoPosix.startsWith("/") ? repoPosix.slice(1) : repoPosix}`);
  const inPage = await withTimeout(
    session.page.evaluate(
      async ({ hook, prefix }) => {
      const lab = globalThis[hook] ?? null;
      const bridge = globalThis.__EENGINE_ECP__ ?? null;
      const r = bridge?.renderer ?? null;
      const report = typeof lab?.report === "function" ? lab.report() : null;
      const res = typeof r?.resolutionEvidence === "function" ? r.resolutionEvidence() : null;
      let captureOverrides = { armed: false, off: [] };
      let captureTaps = { armed: false, taps: [], stagingBytes: 0 };
      let lightingTerms = { armed: false };
      try {
        const [ovMod, tapMod, termMod] = await Promise.all([
          import(`${prefix}/engine/src/devtools/CaptureOverrides.ts`),
          import(`${prefix}/engine/src/devtools/CaptureTaps.ts`),
          import(`${prefix}/engine/src/devtools/LightingTermsCapture.ts`)
        ]);
        if (typeof ovMod.captureOverrideState === "function") {
          const s = ovMod.captureOverrideState();
          captureOverrides = { armed: !!s.armed, off: [...(s.off ?? [])] };
        }
        if (typeof tapMod.captureTapState === "function") {
          const s = tapMod.captureTapState();
          captureTaps = { armed: !!s.armed, taps: [...(s.taps ?? [])], stagingBytes: Number(s.stagingBytes ?? 0) };
        }
        if (typeof termMod.lightingTermsCaptureArmed === "function") {
          lightingTerms = { armed: !!termMod.lightingTermsCaptureArmed() };
        }
      } catch {
        // Fallback for unit-test mocks without a Vite module server.
      }
      const dyn = report?.dynamics ?? null;
      return {
        frameCount: r?.frame_count ?? report?.frame ?? null,
        deviceLost: !!r?.deviceLost,
        viewport: [window.innerWidth, window.innerHeight],
        devicePixelRatio: window.devicePixelRatio ?? 1,
        resolution: res
          ? {
              outputWidth: res.output?.[0] ?? null,
              outputHeight: res.output?.[1] ?? null,
              internalWidth: res.internal?.[0] ?? null,
              internalHeight: res.internal?.[1] ?? null,
              renderScale: Number(res.renderScale ?? 1)
            }
          : null,
        bloomEnabled: !!r?.bloom_enabled,
        debugView: r?.render_debug_view ?? report?.debugView ?? "none",
        autoExposure: r?.autoExposureEnabled === true,
        fixedExposure: typeof r?.fixedExposure === "number" ? Number(r.fixedExposure) : null,
        motionMode: report?.motionMode ?? "off",
        lightingPreset: report?.lightingPreset ?? null,
        effects: {
          gi: r?.globalIlluminationSettings ? !!r.globalIlluminationSettings.enabled : null,
          sssr: r?.screenSpaceReflectionsSettings ? !!r.screenSpaceReflectionsSettings.enabled : null,
          ao: r?.ambientOcclusionSettings ? !!r.ambientOcclusionSettings.enabled : null,
          vsm: typeof r?.shadowVisibilityEnabled === "boolean" ? r.shadowVisibilityEnabled : null
        },
        dynamics: dyn
          ? {
              shutterAuto: !!dyn.shutterAuto,
              movingBox: !!dyn.movingBox,
              alcoveLightOrbit: !!dyn.alcoveLightOrbit
            }
          : null,
        captureOverrides,
        captureTaps,
        lightingTerms,
        gpuErrorCount: Array.isArray(report?.gpuErrors) ? report.gpuErrors.length : 0
      };
    },
      { hook, prefix }
    ),
    15_000,
    "readPageStateManifest"
  );
  return {
    ...(readyFrame !== null ? { readyFrame } : {}),
    ...inPage,
    consoleErrorCount: Array.isArray(session.consoleErrors) ? session.consoleErrors.length : 0
  };
}

/**
 * Tear down any prior page/renderer, navigate fresh in the session, configure dynamics OFF, and optionally inject a
 * deliberate state tamper for negative-control testing.
 */
export async function prepareZeroStateL1Session(session, { repoRoot, caseDef, tearDownFirst = false, tamper = null }) {
  const adapter = ADAPTERS[caseDef.adapter];
  const hook = hookForAdapter(caseDef.adapter);
  const t0 = Date.now();
  let resetMs = 0;

  if (tearDownFirst && !tamper?.skipPageRelease) {
    const tr = Date.now();
    await session.ecp("visual", "clear_capture_taps", {}).catch(() => {});
    await session.ecp("visual", "clear_capture_overrides", {}).catch(() => {});
    await session.ecp("visual", "set_lighting_terms", { on: false }).catch(() => {});
    await session.page
      .evaluate(async ({ hook }) => {
        if (typeof globalThis[hook]?.release === "function") {
          await globalThis[hook].release();
        }
      }, { hook })
      .catch(() => {});
    await session.page.goto("about:blank", { waitUntil: "domcontentloaded" });
    resetMs = Date.now() - tr;
  }

  const tl = Date.now();
  if (Array.isArray(caseDef.viewport) && caseDef.viewport.length === 2 && typeof session.page.setViewportSize === "function") {
    await session.page.setViewportSize({ width: caseDef.viewport[0], height: caseDef.viewport[1] });
  }
  if (Array.isArray(session.consoleErrors)) {
    session.consoleErrors.length = 0;
  }

  let ready;
  let appliedDynamics = { ...DYNAMICS_OFF };
  if (tamper?.skipPageRelease && tearDownFirst) {
    // Negative control: reuse the already-running dirty page without rebuilding effect state from zero!
    ready = await adapter.report(session);
  } else {
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    ready = await adapter.ready(session);
    await withTimeout(
      (async () => {
        await adapter.configure(session, caseDef);
        await adapter.setDynamics(session, DYNAMICS_OFF);
        if (!(await adapter.waitForFrames(session)).ready) {
          throw new Error("no frame after configuring the scene");
        }
      })(),
      90_000,
      `${caseDef.adapter} scene configure`
    );
  }
  const loadMs = Date.now() - tl;

  // Optional negative-control state contamination injected before reading `stateManifest.before`.
  if (tamper) {
    if (Array.isArray(tamper.captureOverrides) && tamper.captureOverrides.length) {
      await session.ecp("visual", "set_capture_overrides", { off: tamper.captureOverrides });
    }
    if (Array.isArray(tamper.captureTaps) && tamper.captureTaps.length) {
      await session.ecp("visual", "set_capture_taps", { taps: tamper.captureTaps });
    }
    if (typeof tamper.renderScale === "number" || typeof tamper.bloom === "boolean") {
      const patch = {};
      if (typeof tamper.renderScale === "number") {
        patch.renderScale = tamper.renderScale;
      }
      if (typeof tamper.bloom === "boolean") {
        patch.bloom = tamper.bloom;
      }
      await session.ecp("perf", "set_effects", patch);
      await adapter.step(session, 2);
    }
    if (typeof tamper.debugView === "string") {
      await session.ecp("visual", "set_debug_view", { view: tamper.debugView });
      await adapter.step(session, 1);
    }
    if (tamper.dynamics) {
      appliedDynamics = { ...DYNAMICS_OFF, ...tamper.dynamics };
      await adapter.setDynamics(session, appliedDynamics);
      await adapter.step(session, 2);
    }
  }

  const rawBefore = await readPageStateManifest(session, {
    repoRoot,
    adapterId: caseDef.adapter,
    readyFrame: typeof ready?.frame === "number" ? ready.frame : null
  });
  const before = { ...rawBefore, dynamics: rawBefore.dynamics ?? appliedDynamics };
  return { adapter, before, timings: { resetMs, loadMs, setupTotalMs: Date.now() - t0 } };
}

export function verifyStateManifest(stateManifest, expected = {}) {
  const reasons = [];
  const before = stateManifest?.before;
  const after = stateManifest?.after;
  if (!before || !after) {
    return { ok: false, reasons: ["missing before/after stateManifest"] };
  }
  const wantViewport = expected.viewport ?? [1920, 1080];
  const wantScale = expected.renderScale ?? 1;

  if (before.readyFrame !== 0) {
    reasons.push(`page did not start from a zero-rebuilt renderer (readyFrame=${before.readyFrame}, expected 0)`);
  }
  if (!Array.isArray(before.viewport) || before.viewport[0] !== wantViewport[0] || before.viewport[1] !== wantViewport[1]) {
    reasons.push(`viewport ${JSON.stringify(before.viewport)} != expected ${JSON.stringify(wantViewport)}`);
  }
  if (before.devicePixelRatio !== 1) {
    reasons.push(`devicePixelRatio ${before.devicePixelRatio} != 1`);
  }
  if (before.resolution && Math.abs((before.resolution.renderScale ?? 1) - wantScale) > 1e-4) {
    reasons.push(`renderScale ${before.resolution.renderScale} != expected ${wantScale}`);
  }
  if (before.bloomEnabled !== false) {
    reasons.push("bloomEnabled was true before L1 check");
  }
  if (before.debugView && before.debugView !== "none") {
    reasons.push(`debugView '${before.debugView}' != 'none'`);
  }
  if (before.autoExposure !== false) {
    reasons.push("autoExposure was true (L1 requires fixed exposure)");
  }
  if (before.captureOverrides?.armed || before.captureOverrides?.off?.length) {
    reasons.push(`captureOverrides contaminated before check: ${JSON.stringify(before.captureOverrides.off)}`);
  }
  if (before.captureTaps?.armed || (before.captureTaps?.stagingBytes ?? 0) > 0) {
    reasons.push(`captureTaps contaminated before check: ${JSON.stringify(before.captureTaps)}`);
  }
  if (before.lightingTerms?.armed) {
    reasons.push("lightingTerms armed before check");
  }
  if (before.dynamics && (before.dynamics.shutterAuto || before.dynamics.movingBox || before.dynamics.alcoveLightOrbit)) {
    reasons.push(`scene dynamics active before check: ${JSON.stringify(before.dynamics)}`);
  }
  if (before.deviceLost || after.deviceLost) {
    reasons.push("WebGPU deviceLost detected");
  }
  if ((before.gpuErrorCount ?? 0) > 0 || (after.gpuErrorCount ?? 0) > 0) {
    reasons.push(`uncaptured WebGPU errors (${before.gpuErrorCount ?? 0} -> ${after.gpuErrorCount ?? 0})`);
  }
  if ((before.consoleErrorCount ?? 0) > 0 || (after.consoleErrorCount ?? 0) > 0) {
    reasons.push(`page console errors (${before.consoleErrorCount ?? 0} -> ${after.consoleErrorCount ?? 0})`);
  }
  if (after.captureOverrides?.armed || after.captureOverrides?.off?.length) {
    reasons.push(`captureOverrides leaked after check: ${JSON.stringify(after.captureOverrides.off)}`);
  }
  if (after.captureTaps?.armed || (after.captureTaps?.stagingBytes ?? 0) > 0) {
    reasons.push(`captureTaps leaked after check: ${JSON.stringify(after.captureTaps)}`);
  }
  if (after.lightingTerms?.armed) {
    reasons.push("lightingTerms leaked after check");
  }
  return { ok: reasons.length === 0, reasons };
}

const METRIC_FLOORS = Object.freeze({
  velocity: {
    "pan.p95ErrorPx": 0.002,
    "pan.meanErrorPx": 0.002,
    "still.p95ErrorPx": 0.002,
    "rigid.movingFraction": 0.02
  },
  capture: {
    "jitter.rel": 0.015,
    "jitter.inputOverOutputMean": 0.015,
    "sssrStages.rel": 0.03
  },
  terms: {
    badFraction: 0.0002,
    maxFrameAbsResidual: 0.0002
  }
});

export function extractCheckSignals(checkId, summary) {
  if (checkId === "velocity") {
    const r = summary?.results ?? {};
    const rigidCnt = r.rigid?.rigid?.count ?? 0;
    const rigidMov = r.rigid?.rigid?.moving ?? 0;
    return {
      statuses: {
        overall: summary?.status ?? null,
        pan: r.pan?.status ?? null,
        still: r.still?.status ?? null,
        rigid: r.rigid?.status ?? null
      },
      metrics: {
        "pan.p95ErrorPx": r.pan?.p95ErrorPx ?? null,
        "pan.meanErrorPx": r.pan?.meanErrorPx ?? null,
        "still.p95ErrorPx": r.still?.p95ErrorPx ?? null,
        "rigid.movingFraction": rigidCnt > 0 ? rigidMov / rigidCnt : null
      },
      floors: METRIC_FLOORS.velocity
    };
  }
  if (checkId === "capture") {
    const r = summary?.results ?? {};
    return {
      statuses: {
        overall: summary?.status ?? null,
        unarmed: r.unarmed?.status ?? null,
        stale: r.stale?.status ?? null,
        tap: r.tap?.status ?? null,
        jitter: r.jitter?.status ?? null,
        poison: r.poison?.status ?? null,
        sssrStages: r.sssrStages?.status ?? null,
        off: r.off?.status ?? null
      },
      metrics: {
        "jitter.rel": r.jitter?.frameToFrame?.rel ?? null,
        "jitter.inputOverOutputMean": r.jitter?.reconstructionEnergy?.inputOverOutputMean ?? null,
        "sssrStages.rel": r.sssrStages?.traceVsResolved?.rel ?? null
      },
      floors: METRIC_FLOORS.capture
    };
  }
  if (checkId === "terms") {
    const views = summary?.views ?? {};
    const statuses = { overall: summary?.status ?? null };
    const metrics = {};
    const floors = {};
    for (const [v, row] of Object.entries(views)) {
      statuses[`view.${v}`] = row?.status ?? null;
      metrics[`${v}.badFraction`] = typeof row?.badFraction === "number" ? row.badFraction : null;
      const res = Array.isArray(row?.frameAbsResidual) ? row.frameAbsResidual.filter((x) => typeof x === "number" && Number.isFinite(x)) : [];
      metrics[`${v}.maxFrameAbsResidual`] = res.length ? Math.max(...res) : null;
      floors[`${v}.badFraction`] = METRIC_FLOORS.terms.badFraction;
      floors[`${v}.maxFrameAbsResidual`] = METRIC_FLOORS.terms.maxFrameAbsResidual;
    }
    return { statuses, metrics, floors };
  }
  throw new Error(`Unknown L1 checkId '${checkId}'`);
}

/**
 * Compare a warm L1 summary against >= 1 cold-start reference runs of the same `inputFingerprint`.
 * When >= 2 cold runs are supplied, `coldSelfNoise` is measured directly as `max - min` per metric and the admissible
 * warm-to-cold deviation is `max(3 * coldSelfNoise, metricFloor)`.
 */
export function compareWarmToCold(checkId, warmSummary, coldSummaries) {
  const reasons = [];
  if (!Array.isArray(coldSummaries) || coldSummaries.length === 0) {
    return { ok: false, reasons: ["no cold-start reference runs for this inputFingerprint"] };
  }
  const warmFp = warmSummary?.receipt?.inputFingerprint ?? null;
  for (let i = 0; i < coldSummaries.length; i++) {
    const coldFp = coldSummaries[i]?.receipt?.inputFingerprint ?? null;
    if (!warmFp || !coldFp || warmFp !== coldFp) {
      reasons.push(`inputFingerprint mismatch against cold#${i + 1} (${warmFp} != ${coldFp})`);
    }
  }

  const warmSig = extractCheckSignals(checkId, warmSummary);
  const coldSigs = coldSummaries.map((c) => extractCheckSignals(checkId, c));

  const allStatusKeys = new Set([
    ...Object.keys(warmSig.statuses),
    ...coldSigs.flatMap((s) => Object.keys(s.statuses))
  ]);
  for (const k of allStatusKeys) {
    const wv = warmSig.statuses[k];
    for (let i = 0; i < coldSigs.length; i++) {
      const cv = coldSigs[i].statuses[k];
      if (wv !== cv) {
        reasons.push(`status '${k}' differs: warm=${wv} vs cold#${i + 1}=${cv}`);
      }
    }
  }

  const metricComparisons = {};
  const allMetricKeys = new Set([
    ...Object.keys(warmSig.metrics),
    ...coldSigs.flatMap((s) => Object.keys(s.metrics))
  ]);
  for (const k of allMetricKeys) {
    const wv = warmSig.metrics[k];
    const cvs = coldSigs.map((s) => s.metrics[k]);
    if (typeof wv !== "number" || !Number.isFinite(wv) || cvs.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
      reasons.push(`metric '${k}' missing or non-finite (warm=${wv}, cold=${JSON.stringify(cvs)})`);
      continue;
    }
    const coldMin = Math.min(...cvs);
    const coldMax = Math.max(...cvs);
    const coldMean = cvs.reduce((a, b) => a + b, 0) / cvs.length;
    const coldNoise = coldSummaries.length >= 2 ? coldMax - coldMin : 0;
    const floor = warmSig.floors[k] ?? 1e-3;
    const bound = Math.max(3 * coldNoise, floor);
    const delta = Math.abs(wv - coldMean);
    metricComparisons[k] = {
      warm: +wv.toFixed(6),
      coldMean: +coldMean.toFixed(6),
      coldNoise: +coldNoise.toFixed(6),
      delta: +delta.toFixed(6),
      bound: +bound.toFixed(6),
      withinNoise: delta <= bound
    };
    if (delta > bound) {
      reasons.push(`metric '${k}' warm delta ${delta.toExponential(3)} exceeds bound ${bound.toExponential(3)} (coldNoise=${coldNoise.toExponential(3)})`);
    }
  }

  return {
    ok: reasons.length === 0,
    coldCount: coldSummaries.length,
    metricComparisons,
    reasons
  };
}

export function loadWarmLedger(ledgerPath) {
  if (!ledgerPath || !existsSync(ledgerPath)) {
    return { protocol: WARM_L1_PROTOCOL, entries: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, "utf8"));
    if (parsed?.protocol === WARM_L1_PROTOCOL && parsed.entries && typeof parsed.entries === "object") {
      return parsed;
    }
  } catch {
    // Re-initialize corrupt ledger.
  }
  return { protocol: WARM_L1_PROTOCOL, entries: {} };
}

export function saveWarmLedger(ledgerPath, ledger) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
}

export function ledgerKey(checkId, harnessFingerprint) {
  return `${checkId}:${harnessFingerprint}`;
}

export function recordColdRunInLedger(ledger, checkId, coldSummary, maxColdHistory = DEFAULT_COLD_HISTORY) {
  const fp = coldSummary?.receipt?.inputFingerprint;
  const hfp = coldSummary?.receipt?.harnessFingerprint;
  if (!fp || !hfp) {
    return ledger;
  }
  if (coldSummary.status !== "PASS" && coldSummary.status !== "FAIL") {
    return ledger;
  }
  const key = ledgerKey(checkId, hfp);
  const prev = ledger.entries[key] ?? { checkId, harnessFingerprint: hfp, coldRuns: [], warmRunsSinceCold: 0, calibration: null };
  const compact = {
    status: coldSummary.status,
    wallMs: coldSummary.wallMs,
    at: new Date().toISOString(),
    inputFingerprint: fp,
    receipt: coldSummary.receipt,
    results: coldSummary.results ?? undefined,
    views: coldSummary.views ?? undefined
  };
  const coldRuns = [...prev.coldRuns, compact].slice(-Math.max(2, maxColdHistory));
  ledger.entries[key] = {
    checkId,
    harnessFingerprint: hfp,
    coldRuns,
    warmRunsSinceCold: 0,
    calibration: prev.calibration ?? null,
    updatedAt: new Date().toISOString()
  };
  return ledger;
}

/**
 * Apply the R0-4 / Q16 warm-session gate:
 * - State manifest contamination -> downgrade to UNCOVERED
 * - Exceeded 120 s L1 wall budget -> downgrade to UNCOVERED
 * - No cold run for this `harnessFingerprint`, or `warmRunsSinceCold >= auditEvery` -> downgrade to UNCOVERED
 * - Cold runs of the same `inputFingerprint` on record: any status or metric mismatch -> downgrade to UNCOVERED;
 *   a match against >= 2 such cold runs calibrates the harness
 * - Different engine source on an uncalibrated harness -> downgrade to UNCOVERED; on a calibrated harness the warm
 *   verdict stands (mode `harness-calibrated`)
 */
export function gateWarmL1Run({
  checkId,
  warmSummary,
  expectedState = {},
  ledger,
  auditEvery = DEFAULT_COLD_AUDIT_EVERY,
  budgetMs = L1_BUDGET_MS
}) {
  const reasons = [];
  const manifestCheck = verifyStateManifest(warmSummary.stateManifest, expectedState);
  if (!manifestCheck.ok) {
    reasons.push(...manifestCheck.reasons.map((r) => `stateManifest: ${r}`));
  }
  if (typeof warmSummary.wallMs === "number" && warmSummary.wallMs > budgetMs) {
    reasons.push(`warm L1 wallMs ${warmSummary.wallMs} exceeded ${budgetMs} ms budget`);
  }

  const fp = warmSummary?.receipt?.inputFingerprint ?? null;
  const hfp = warmSummary?.receipt?.harnessFingerprint ?? null;
  const key = hfp ? ledgerKey(checkId, hfp) : null;
  const entry = key && ledger?.entries ? ledger.entries[key] : null;
  let equivalence = null;
  let calibrate = false;

  if (!entry || !Array.isArray(entry.coldRuns) || entry.coldRuns.length === 0) {
    reasons.push(`no cold-start calibration recorded for ${checkId} harnessFingerprint ${hfp ?? "none"}`);
  } else if ((entry.warmRunsSinceCold ?? 0) >= auditEvery) {
    reasons.push(`periodic cold-start control due (warmRunsSinceCold=${entry.warmRunsSinceCold} >= auditEvery=${auditEvery})`);
  } else {
    const sameInput = entry.coldRuns.filter((c) => (c.inputFingerprint ?? c.receipt?.inputFingerprint) === fp);
    if (sameInput.length > 0) {
      equivalence = { mode: "same-input", ...compareWarmToCold(checkId, warmSummary, sameInput) };
      if (!equivalence.ok) {
        reasons.push(...equivalence.reasons.map((r) => `coldEquivalence: ${r}`));
      } else if (sameInput.length >= 2) {
        calibrate = true;
      }
    } else if (entry.calibration) {
      equivalence = {
        mode: "harness-calibrated",
        ok: true,
        coldCount: 0,
        calibratedAt: entry.calibration.at,
        calibratedInputFingerprint: entry.calibration.inputFingerprint,
        metricComparisons: {},
        reasons: []
      };
    } else {
      reasons.push(`harness not yet calibrated and no cold run for inputFingerprint ${fp ?? "none"}`);
    }
  }

  if (reasons.length > 0) {
    return {
      ...warmSummary,
      rawWarmStatus: warmSummary.status,
      status: "UNCOVERED",
      downgraded: true,
      warmGate: {
        ok: false,
        manifestOk: manifestCheck.ok,
        auditEvery,
        warmRunsSinceCold: entry?.warmRunsSinceCold ?? null,
        equivalence,
        reasons
      }
    };
  }

  if (entry) {
    entry.warmRunsSinceCold = (entry.warmRunsSinceCold ?? 0) + 1;
    entry.lastWarmAt = new Date().toISOString();
    if (calibrate) {
      entry.calibration = { at: entry.lastWarmAt, inputFingerprint: fp, coldCount: equivalence.coldCount };
    }
  }

  return {
    ...warmSummary,
    downgraded: false,
    warmGate: {
      ok: true,
      manifestOk: true,
      auditEvery,
      warmRunsSinceCold: entry?.warmRunsSinceCold ?? 1,
      equivalence,
      reasons: []
    }
  };
}
