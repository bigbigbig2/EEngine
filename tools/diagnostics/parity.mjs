#!/usr/bin/env node
// One-command Cycles look-parity run: preflight -> compare (engine / EEVEE / Cycles) -> FLIP + JOD + A/B page
// -> gate against the case's parity thresholds. Guide: tools/diagnostics/README.md.
//   node tools/diagnostics/parity.mjs [--case pg-lighting-parity] [--poses a,b] [--reference] [--require-judge]
//        [--seed 0] [--seed-count <K>] [--scorecard <file>] [--metrics-only <compare-dir>] [--check]
//   --check          only verify the environment (no GPU work); exit 0 when everything is ready
//   --require-judge  reject non-judge (`128 spp + OIDN`) iterative references as INVALID (`exit 2`)
//   --seed-count K   average K independent Cycles seeds in linear .f32 radiance (`K * 1024` effective spp)
//   --metrics-only   skip rendering, re-score an existing .local/diagnostics/compare-<stamp> directory
//   --scorecard      phenomenon scorecard JSON (A/B page export) used for the "all 到位" gate item
// Exit code (verdict.mjs contract): 0 PASS, 1 FAIL, 2 INVALID, 3 run error, 4 UNCOVERED / PENDING.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_ROOT, DEFAULT_CHROME } from "./browser/session.mjs";
import { CARD_STATES, PHENOMENA_KEYS } from "./lib/phenomena.mjs";
import { evidenceReference, summarize } from "./lib/evidence-set.mjs";
import { combine, exitCodeFor, parityDecision } from "./verdict.mjs";

const MANIFEST = resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json");
const CALIBRATION = resolve(REPO_ROOT, ".local/diagnostics/t1-calibration.json");
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));

export function parseParityArgs(argv) {
  const o = {
    caseId: "pg-lighting-parity",
    poses: null,
    reference: false,
    requireJudge: false,
    requireScorecard: false,
    scorecard: null,
    metricsOnly: null,
    check: false,
    poseSettle: null,
    coldPoses: false,
    seed: null,
    seedCount: null,
    noGlass: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--case") {
      o.caseId = argv[++i];
    } else if (a === "--poses") {
      o.poses = argv[++i];
    } else if (a === "--build-references") {
      o.buildReferences = true;
    } else if (a === "--reference") {
      o.reference = true;
    } else if (a === "--require-judge") {
      o.requireJudge = true;
      o.reference = true;
    } else if (a === "--require-scorecard") {
      o.requireScorecard = true;
    } else if (a === "--scorecard") {
      o.scorecard = resolve(argv[++i]);
    } else if (a === "--metrics-only") {
      o.metricsOnly = resolve(argv[++i]);
    } else if (a === "--pose-settle") {
      o.poseSettle = Number(argv[++i]);
    } else if (a === "--cold-poses") {
      o.coldPoses = true;
    } else if (a === "--seed") {
      o.seed = Number(argv[++i]);
    } else if (a === "--seed-count") {
      o.seedCount = Number(argv[++i]);
    } else if (a === "--no-glass") {
      o.noGlass = true;
    } else if (a === "--check") {
      o.check = true;
    } else {
      throw new Error(`unknown option ${a}`);
    }
  }
  if (o.seedCount !== null && (!Number.isSafeInteger(o.seedCount) || o.seedCount < 1 || o.seedCount > 64)) {
    throw new Error("--seed-count needs an integer in [1, 64]");
  }
  return o;
}

/** Every prerequisite that is NOT in git (new machine / new session). Returns { ok, items }. */
export function preflight({ fix = true } = {}) {
  const items = [];
  const add = (name, ok, detail, howToFix) => items.push({ name, ok, detail, ...(ok ? {} : { fix: howToFix }) });
  let manifest = null;
  if (existsSync(MANIFEST)) {
    try {
      manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
    } catch (e) {
      manifest = null;
      add("toolchain manifest", false, `unreadable: ${e.message}`, "fix the JSON (template: tools/diagnostics/toolchain-manifest.example.json)");
    }
  }
  add("toolchain manifest", !!manifest, MANIFEST, "copy tools/diagnostics/toolchain-manifest.example.json to .local/tools/toolchain-manifest.json and fill the paths");
  const blender = manifest?.blender;
  add("Blender", !!(blender?.ready && blender.exe && existsSync(blender.exe)), blender?.exe ?? "-", "install Blender 5.3 and set blender.exe / ready=true in the manifest");
  const py = manifest?.pythonAudit;
  const pyOk = !!(py?.ready && py.exe && existsSync(py.exe));
  add("Python audit stack", pyOk, py?.exe ?? "-", "install Python 3.12 and set pythonAudit.exe / sitePackages / ready=true");
  if (pyOk) {
    const r = spawnSync(py.exe, ["-c", "import flip_evaluator, pycvvdp, torch, cv2, numpy; print(torch.cuda.is_available())"], {
      encoding: "utf8",
      env: { ...process.env, PYTHONPATH: py.sitePackages ?? "", PYTHONIOENCODING: "utf-8" },
      timeout: 120_000
    });
    const ok = r.status === 0;
    add("Python packages (flip-evaluator, cvvdp, torch, opencv, numpy)", ok, ok ? `CUDA=${r.stdout.trim()}` : (r.stderr || r.stdout || "").trim().split(/\r?\n/).slice(-1)[0], "pip install --target <sitePackages> flip-evaluator cvvdp opencv-python numpy torch (see README)");
  }
  add("Chrome", existsSync(DEFAULT_CHROME), DEFAULT_CHROME, "install Chrome or set EENGINE_CHROME to chrome.exe");
  for (const [name, p] of [
    ["examples node_modules (vite)", "examples/node_modules/vite/dist/node/index.js"],
    ["validation node_modules (playwright-core)", "validation/node_modules/playwright-core/index.mjs"]
  ]) {
    add(name, existsSync(resolve(REPO_ROOT, p)), p, `npm --prefix ${p.split("/")[0]} install`);
  }
  const dist = resolve(REPO_ROOT, "engine/.test-dist/render/surface/DisplayColorGrading.js");
  if (!existsSync(dist) && fix) {
    log("fix", { item: "engine/.test-dist", run: "npm --prefix engine run build:test" });
    spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["--prefix", "engine", "run", "build:test"], { cwd: REPO_ROOT, stdio: "inherit", shell: process.platform === "win32" });
  }
  add("engine/.test-dist (engine display transform)", existsSync(dist), "engine/.test-dist", "npm --prefix engine run build:test");
  if (!existsSync(CALIBRATION) && fix && blender?.exe && existsSync(blender.exe)) {
    log("fix", { item: "light calibration", run: "calibrate.py (about 1 minute)" });
    spawnSync(blender.exe, ["-b", "--factory-startup", "--python-exit-code", "1", "--python", resolve(REPO_ROOT, "tools/diagnostics/oracles/t1-cycles/calibrate.py"), "--", "--out", CALIBRATION], { stdio: "inherit", timeout: 20 * 60_000 });
  }
  let calOk = false;
  let calDetail = CALIBRATION;
  if (existsSync(CALIBRATION)) {
    const s = JSON.parse(readFileSync(CALIBRATION, "utf8")).scale ?? {};
    calOk = Object.values(s).length > 0 && Object.values(s).every((v) => Math.abs(v - 1) <= 0.01);
    calDetail = JSON.stringify(s);
  }
  add("light calibration (<= 1%)", calOk, calDetail, "blender -b --factory-startup --python tools/diagnostics/oracles/t1-cycles/calibrate.py -- --out .local/diagnostics/t1-calibration.json");
  return { ok: items.every((i) => i.ok), items, manifest };
}

function run(cmd, args, env) {
  return new Promise((res) => {
    const out = [];
    const child = spawn(cmd, args, { cwd: REPO_ROOT, env: { ...process.env, ...env } });
    const onLine = (buf) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (!line.trim() || /\[ WARN:/.test(line)) {
          continue;
        }
        out.push(line);
        console.log(line.length > 600 ? `${line.slice(0, 600)}…` : line);
      }
    };
    child.stdout.on("data", onLine);
    child.stderr.on("data", onLine);
    child.on("close", (code) => res({ code, out }));
  });
}

/**
 * One pose's phenomenon card: PENDING without a card (human input missing); INVALID for a missing, unknown or
 * unfilled key, a "不适用" without reason, or an all-"不适用" card; FAIL for any 接近 / 差距大; else PASS.
 */
export function judgeScorecard(card) {
  if (!card) {
    return { status: "PENDING", reasons: ["no scorecard for this pose (fill ab.html, export, re-run with --metrics-only --scorecard)"], notPass: [] };
  }
  if (typeof card !== "object" || Array.isArray(card)) {
    return { status: "INVALID", reasons: ["malformed scorecard"], notPass: [] };
  }
  const reasons = [];
  const missing = PHENOMENA_KEYS.filter((k) => !(k in card));
  const unknown = Object.keys(card).filter((k) => !PHENOMENA_KEYS.includes(k));
  const unfilled = PHENOMENA_KEYS.filter((k) => k in card && !CARD_STATES.includes(card[k]?.s));
  const naNoReason = PHENOMENA_KEYS.filter((k) => card[k]?.s === "不适用" && !String(card[k]?.n ?? "").trim());
  if (missing.length) {
    reasons.push(`missing keys: ${missing.join(",")}`);
  }
  if (unknown.length) {
    reasons.push(`unknown keys: ${unknown.join(",")}`);
  }
  if (unfilled.length) {
    reasons.push(`unfilled keys: ${unfilled.join(",")}`);
  }
  if (naNoReason.length) {
    reasons.push(`不适用 without a written reason: ${naNoReason.join(",")}`);
  }
  if (PHENOMENA_KEYS.every((k) => card[k]?.s === "不适用")) {
    reasons.push("every key is 不适用");
  }
  const notPass = PHENOMENA_KEYS.filter((k) => card[k]?.s === "接近" || card[k]?.s === "差距大");
  const status = reasons.length ? (notPass.length ? "FAIL" : "INVALID") : notPass.length ? "FAIL" : "PASS";
  return { status, reasons, notPass };
}

const metricState = (v, ok) => (typeof v === "number" && Number.isFinite(v) ? (ok(v) ? "PASS" : "FAIL") : "INVALID");

function judgeReferenceState(pose, enforceJudge, minSeedCount = 8) {
  if (!enforceJudge) {
    return null;
  }
  const opts = pose.cycles?.options;
  if (
    !opts ||
    opts.judge !== true ||
    opts.denoise !== false ||
    opts.caustics !== true ||
    (opts.filterGlossy ?? 0) !== 0 ||
    !(typeof opts.samples === "number" && opts.samples >= 1024) ||
    !(typeof (opts.sunSamples ?? 64) === "number" && (opts.sunSamples ?? 64) >= 64) ||
    Boolean(opts.lobeBounces) ||
    (opts.maxBounces !== undefined && !(typeof opts.maxBounces === "number" && opts.maxBounces >= 8))
  ) {
    return "INVALID";
  }
  if (minSeedCount > 1) {
    const ens = pose.cycles?.seedEnsemble;
    const seeds = Array.isArray(ens?.seeds) ? ens.seeds : [];
    const uniqueSeeds = new Set(seeds.filter((s) => Number.isSafeInteger(s)));
    const dirsOk = !Array.isArray(ens?.dirs) || new Set(ens.dirs).size >= minSeedCount;
    const effSamplesOk =
      typeof ens?.effectiveSamples === "number" &&
      Number.isFinite(ens.effectiveSamples) &&
      ens.effectiveSamples >= minSeedCount * 1024;
    if (
      !ens ||
      !(typeof ens.seedCount === "number" && ens.seedCount >= minSeedCount) ||
      uniqueSeeds.size < minSeedCount ||
      !dirsOk ||
      !effSamplesOk
    ) {
      return "INVALID";
    }
  }
  return "PASS";
}

/**
 * Gate every requested pose's engine scores and scorecard against thresholds.parity.
 * `expected` is the requested pose set; without it the `requested` list recorded by compare-renderers is used,
 * and without either the whole verdict is INVALID (the remainder of a run cannot define its own scope).
 */
export function gate(metrics, parity, scorecard, { expected = null, requireJudge = false, requireScorecard = false, minSeedCount = null } = {}) {
  const enforceJudge = requireJudge || parity.requireJudgeReference === true;
  const enforceScorecard = requireScorecard || parity.scorecardAllPass === true;
  const requiredJudgeSeeds =
    typeof minSeedCount === "number" && Number.isSafeInteger(minSeedCount) && minSeedCount >= 1
      ? minSeedCount
      : typeof parity.minSeedCount === "number" && Number.isSafeInteger(parity.minSeedCount) && parity.minSeedCount >= 1
        ? parity.minSeedCount
        : 8;
  const rows = [];
  for (const p of metrics.poses ?? []) {
    const e = p.metrics?.engine ?? {};
    const poseCard = scorecard?.[p.id] ?? null;
    const card = judgeScorecard(poseCard);
    const checks = {
      jod: metricState(e.jod, (v) => v >= parity.jodMin),
      flipMean: metricState(e.flipMean, (v) => v <= parity.flipMeanMax),
      flipBelow01: metricState(e.pixelsBelow0_1, (v) => v >= parity.flipBelow01Min),
      displaySelfCheck: p.metrics?.displaySelfCheck?.pass === true ? "PASS" : "INVALID",
      // Automated hard gate (M0): when scorecardAllPass is false and no manual scorecard is supplied,
      // scorecard is INFO (never blocks on PENDING). If a scorecard IS explicitly supplied, it is validated & graded.
      scorecard: enforceScorecard || poseCard !== null ? card.status : "INFO"
    };
    if (parity.flipMedianMax !== undefined || e.flipMedian !== undefined) {
      const medianCap = parity.flipMedianMax ?? parity.flipMeanMax;
      checks.flipMedian = metricState(e.flipMedian, (v) => v <= medianCap);
    }
    if (parity.flipP95Max !== undefined) {
      const p95Val = e.local?.flipP95 ?? e.flipP95;
      checks.flipP95 = metricState(p95Val, (v) => v <= parity.flipP95Max);
    }
    if (parity.flipP99Max !== undefined) {
      checks.flipP99 = metricState(e.local?.flipP99, (v) => v <= parity.flipP99Max);
    }
    if (parity.worstRoiMeanMax !== undefined) {
      checks.worstRoiMean = metricState(e.local?.worstRoiMean, (v) => v <= parity.worstRoiMeanMax);
    }
    if (parity.edgeBandMeanMax !== undefined) {
      checks.edgeBandMean = metricState(e.local?.edgeBand?.mean, (v) => v <= parity.edgeBandMeanMax);
    }
    if (parity.edgeBandP95Max !== undefined) {
      checks.edgeBandP95 = metricState(e.local?.edgeBand?.p95, (v) => v <= parity.edgeBandP95Max);
    }
    if (parity.hdrFlipMeanMax !== undefined) {
      checks.hdrFlipMean = metricState(e.hdr?.hdrFlipMean, (v) => v <= parity.hdrFlipMeanMax);
    }
    const tier = metrics.reference?.tier;
    const refState = tier && tier !== "judge" && enforceJudge ? "INVALID" : judgeReferenceState(p, enforceJudge, requiredJudgeSeeds);
    if (refState !== null) {
      checks.referenceTier = refState;
    }
    const status = combine(Object.values(checks));
    let phenomena = { status: "UNCOVERED", reasons: ["missing required phenomenon evidence"], notPass: [] };
    if (p.phenomena !== undefined) {
      const evidence = p.phenomena;
      phenomena = evidence?.protocol === "eengine-phenomena-v1" && evidence.poseId === p.id && evidence.items
        ? judgeScorecard(evidence.items)
        : { status: "INVALID", reasons: ["invalid phenomenon schema or pose identity"], notPass: [] };
    }
    rows.push({
      id: p.id,
      status,
      decision: parityDecision(checks, phenomena),
      pass: status === "PASS",
      jod: e.jod,
      flipMean: e.flipMean,
      ...(e.flipMedian !== undefined ? { flipMedian: e.flipMedian } : {}),
      ...(e.flipP95 !== undefined ? { flipP95: e.flipP95 } : {}),
      ...(e.local?.worstRoiMean !== undefined ? { worstRoiMean: e.local.worstRoiMean } : {}),
      ...(e.local?.edgeBand?.mean !== undefined ? { edgeBandMean: e.local.edgeBand.mean } : {}),
      ...(e.local?.edgeBand?.p95 !== undefined ? { edgeBandP95: e.local.edgeBand.p95 } : {}),
      flipBelow01: e.pixelsBelow0_1,
      checks,
      scorecardNotPass: card.notPass,
      scorecardReasons: card.reasons
    });
  }
  for (const inv of metrics.invalid ?? []) {
    rows.push({ id: inv.id, status: "INVALID", pass: false, reason: inv.reason });
  }
  const request = expected ?? metrics.requested ?? null;
  const evidence = summarize(rows, request);
  return { reference: metrics.reference ?? null, status: evidence.status, pass: evidence.status === "PASS", raw: evidence.raw, decision: evidence.decision, thresholds: parity, poses: rows, evidence };
}

/** The saved source carries metrics and the original capture receipt, never a fresh identity for old samples. */
export function buildParityEvidence({ caseId, receipt, metrics, parity, options = {}, scorecard = null, contexts = [], inputs = null, attachments = [] }) {
  return {
    protocol: "eengine-diagnostics-parity-evidence-v1",
    caseId,
    scene: caseId,
    producer: "tools/diagnostics/compare-renderers.mjs",
    consumer: "tools/diagnostics/parity.mjs",
    receipt,
    metrics,
    options,
    scorecard,
    contexts,
    inputs,
    attachments,
    report: gate(metrics, parity, scorecard, { ...options, expected: receipt.args.poses })
  };
}

async function main() {
  const args = parseParityArgs(process.argv.slice(2));
  const pf = preflight({ fix: !args.check && args.buildReferences === true });
  for (const i of pf.items) {
    log("preflight", i);
  }
  if (!pf.ok) {
    log("preflight-failed", { status: "PENDING", missing: pf.items.filter((i) => !i.ok).map((i) => i.name) });
    process.exitCode = exitCodeFor("PENDING");
    return;
  }
  if (args.check) {
    log("ready");
    return;
  }
  const caseDir = resolve(REPO_ROOT, "validation/labs/proving-ground", args.caseId);
  const thresholds = JSON.parse(readFileSync(join(caseDir, "thresholds.json"), "utf8"));
  const parity = thresholds.parity;
  if (!parity) {
    throw new Error(`${args.caseId}/thresholds.json has no "parity" section`);
  }

  let dir = args.metricsOnly;
  if (!dir) {
    const cmpArgs = [resolve(REPO_ROOT, "tools/diagnostics/compare-renderers.mjs"), "--case", args.caseId];
    if (args.poses) {
      cmpArgs.push("--poses", args.poses);
    }
    if (args.buildReferences) cmpArgs.push("--build-references");
    if (args.reference) {
      cmpArgs.push("--reference");
    }
    if (args.poseSettle) {
      cmpArgs.push("--pose-settle", String(args.poseSettle));
    }
    if (args.coldPoses) {
      cmpArgs.push("--cold-poses");
    }
    if (args.seed !== null) {
      cmpArgs.push("--seed", String(args.seed));
    }
    const effectiveSeedCount =
      args.seedCount !== null ? args.seedCount : args.reference || args.requireJudge ? (parity.minSeedCount ?? 8) : null;
    if (effectiveSeedCount !== null) {
      cmpArgs.push("--seed-count", String(effectiveSeedCount));
    }
    if (args.noGlass) {
      cmpArgs.push("--no-glass");
    }
    const r = await run(process.execPath, cmpArgs);
    const done = r.out.map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).find((j) => j?.stage === "done");
    if (r.code !== 0 || !done) {
      log("compare-failed", { code: r.code });
      process.exitCode = r.code === 4 || r.code === 2 ? r.code : 3;
      return;
    }
    dir = done.out;
  }
  const py = pf.manifest.pythonAudit;
  const thresholdsPath = join(caseDir, "thresholds.json");
  const mArgs = [resolve(REPO_ROOT, "tools/diagnostics/compare-metrics.py"), dir, "--thresholds", thresholdsPath];
  if (args.scorecard) {
    mArgs.push("--scorecard", args.scorecard);
  }
  const m = await run(py.exe, mArgs, { PYTHONPATH: py.sitePackages ?? "", PYTHONIOENCODING: "utf-8" });
  if (m.code === 2) {
    log("metrics-invalid", { code: m.code, reason: "viewing geometry (tools/diagnostics/viewing-geometry.json)" });
    process.exitCode = 2;
    return;
  }
  if (m.code !== 0) {
    log("metrics-failed", { code: m.code });
    process.exitCode = 3;
    return;
  }
  const metrics = JSON.parse(readFileSync(join(dir, "metrics.json"), "utf8"));
  const scorecard = args.scorecard && existsSync(args.scorecard) ? JSON.parse(readFileSync(args.scorecard, "utf8")) : null;
  if (args.scorecard && !scorecard) {
    throw new Error(`--scorecard ${args.scorecard} does not exist`);
  }
  const g = gate(metrics, parity, scorecard, {
    expected: args.poses ? args.poses.split(",").filter(Boolean) : null,
    requireJudge: args.requireJudge,
    requireScorecard: args.requireScorecard,
    minSeedCount: args.seedCount
  });
  writeFileSync(join(dir, "gate.json"), JSON.stringify(g, null, 2));
  const summaryFile = join(dir, "summary.json");
  const summary = existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, "utf8")) : {};
  if (summary.receipt) {
    const source = buildParityEvidence({
      caseId: args.caseId,
      receipt: summary.receipt,
      metrics,
      parity,
      options: { requireJudge: args.requireJudge, requireScorecard: args.requireScorecard, minSeedCount: args.seedCount },
      scorecard,
      contexts: summary.contexts ?? [],
      inputs: Object.fromEntries([["summary", "summary.json"], ["metrics", "metrics.json"], ["report", "gate.json"]].map(([role, file]) => [role, evidenceReference(REPO_ROOT, join(dir, file))])),
      attachments: ["summary.json", "metrics.json", "gate.json"].map(file => evidenceReference(REPO_ROOT, join(dir, file)))
    });
    source.report = g;
    writeFileSync(join(dir, "product-source.json"), JSON.stringify(source, null, 2));
  } else {
    log("product-source-uncovered", { reason: "legacy capture has no source receipt; recapture before product reuse" });
  }
  for (const r of g.poses) {
    log("gate-pose", r);
  }
  log("gate", {
    status: g.status,
    raw: g.raw,
    decision: g.decision,
    pass: g.pass,
    sets: g.evidence.sets,
    missing: g.evidence.missing,
    duplicate: g.evidence.duplicate,
    unexpected: g.evidence.unexpected,
    dir,
    page: join(dir, "ab.html"),
    thresholds: parity,
    reference: args.reference,
    requireJudge: args.requireJudge
  });
  process.exitCode = exitCodeFor(g.status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => {
    console.error(e?.stack ?? e);
    process.exitCode = 3;
  });
}
