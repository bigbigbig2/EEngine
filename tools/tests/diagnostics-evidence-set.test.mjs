// Judgement-state contract, evidence sets, run receipts and the Cycles parity gate (refactoring plan V2 §2.6, A1).
// Every negative control here must independently stop a PASS.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { combine, evaluateMetrics, exitCodeFor, statusForExitCode } from "../diagnostics/verdict.mjs";
import { buildReceipt, evidenceReference, expectedResultIds, readEvidence, receiptMismatch, selectPoses, summarize } from "../diagnostics/lib/evidence-set.mjs";
import { gate, judgeScorecard } from "../diagnostics/parity.mjs";
import { PHENOMENA_KEYS } from "../diagnostics/lib/phenomena.mjs";
import { ACCEPTS, CHECKS, effective, parse, termsArgs } from "../diagnostics/quick/run.mjs";
import { parseArgs as ledgerArgs } from "../diagnostics/component-ledger.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

test("R0.21: evidence bytes are pinned before JSON consumption; same-length mutation and missing data fail closed", () => {
  const root = mkdtempSync(join(tmpdir(), "ee-evidence-bytes-"));
  try {
    const file = join(root, "original.json");
    writeFileSync(file, '{"value":1}');
    const reference = evidenceReference(root, file);
    const cache = new Map();
    assert.equal(JSON.parse(readEvidence(root, reference, cache).bytes).value, 1);
    assert.equal(cache.size, 1);
    assert.equal(readEvidence(root, reference, cache).sha256, reference.sha256);
    writeFileSync(file, '{"value":2}');
    assert.throws(() => readEvidence(root, reference), /digest mismatch/);
    assert.throws(() => readEvidence(root, { path: "absent.json", sha256: reference.sha256 }), /UNCOVERED/);
    assert.throws(() => readEvidence(root, { path: "original.json" }), /INVALID/);
    assert.throws(() => readEvidence(root, { path: "../outside.json", sha256: reference.sha256 }), /escapes/);
    assert.throws(() => readEvidence(root, null), /empty/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("state contract: empty and INFO-only are UNCOVERED, FAIL outranks INVALID, unknown states throw", () => {
  assert.equal(combine([]), "UNCOVERED");
  assert.equal(combine(["INFO", "INFO"]), "UNCOVERED");
  assert.equal(combine(["PASS", "PASS"]), "PASS");
  assert.equal(combine(["FAIL", "INVALID", "PASS"]), "FAIL");
  assert.equal(combine(["INVALID", "PASS"]), "INVALID");
  assert.equal(combine(["PASS", "PENDING"]), "PENDING");
  assert.equal(combine(["PENDING", "UNCOVERED"]), "UNCOVERED");
  assert.throws(() => combine(["OK"]), /unknown judgement state/);
  assert.deepEqual(["PASS", "FAIL", "INVALID", "ERROR", "UNCOVERED", "PENDING"].map(exitCodeFor), [0, 1, 2, 3, 4, 4]);
  assert.deepEqual([0, 1, 2, 3, 4, 7, null].map(statusForExitCode), ["PASS", "FAIL", "INVALID", "ERROR", "UNCOVERED", "ERROR", "ERROR"]);
});

test("evaluateMetrics: a pose with only INFO checks is UNCOVERED; FAIL and INVALID checks are both kept", () => {
  const th = { metrics: { "d.a": { report: true }, "d.b": { max: 1 }, "d.c": { max: 1 } } };
  assert.equal(evaluateMetrics({ d: { a: 5 } }, { metrics: { "d.a": { report: true } } }).status, "UNCOVERED");
  assert.equal(evaluateMetrics({}, th).status, "UNCOVERED", "no detector ran");
  const r = evaluateMetrics({ d: { a: 0, b: 2 } }, th);
  assert.equal(r.status, "FAIL");
  assert.deepEqual(r.checks.map((c) => c.status), ["INFO", "FAIL", "INVALID"]);
});

test("selectPoses: misspelt, duplicated or empty requests are errors, never a smaller run", () => {
  const c = { id: "c", poses: [{ id: "hall" }, { id: "floor" }], smoke: ["hall"] };
  assert.deepEqual(selectPoses(c).map((p) => p.id), ["hall", "floor"]);
  assert.deepEqual(selectPoses(c, { smoke: true }).map((p) => p.id), ["hall"]);
  assert.throws(() => selectPoses(c, { poses: ["hall", "flor"] }), /unknown pose id\(s\) flor/);
  assert.throws(() => selectPoses(c, { poses: ["hall", "hall"] }), /requested twice/);
  assert.throws(() => selectPoses(c, { poses: [] }), /empty pose selection/);
  assert.throws(() => selectPoses({ id: "c", poses: [{ id: "a" }] }, { smoke: true }), /no smoke pose subset/);
  assert.throws(() => selectPoses({ id: "c", poses: [{ id: "a" }, { id: "a" }] }), /duplicate pose ids/);
});

test("expectedResultIds: one id per static pose, live + settled per motion capture", () => {
  assert.deepEqual(expectedResultIds({ id: "s" }), ["s"]);
  assert.deepEqual(expectedResultIds({ id: "m", motion: {}, capture: [30, 10] }), ["m@f10", "m@f10-settled", "m@f30", "m@f30-settled"]);
  assert.deepEqual(expectedResultIds({ id: "w", sweep: {}, frames: 12, settleCheck: false }), ["w@f12"]);
});

test("summarize: missing results are UNCOVERED, duplicates and strays INVALID, every set is kept", () => {
  const ok = summarize([{ id: "a", status: "PASS" }, { id: "b", status: "PASS" }], ["a", "b"]);
  assert.equal(ok.status, "PASS");
  assert.equal(ok.complete, true);
  const dropped = summarize([{ id: "a", status: "PASS" }], ["a", "b"]);
  assert.equal(dropped.status, "UNCOVERED");
  assert.deepEqual(dropped.missing, ["b"]);
  const dup = summarize([{ id: "a", status: "PASS" }, { id: "a", status: "PASS" }, { id: "b", status: "PASS" }], ["a", "b"]);
  assert.equal(dup.status, "INVALID");
  assert.deepEqual(dup.duplicate, ["a"]);
  const stray = summarize([{ id: "a", status: "PASS" }, { id: "b", status: "PASS" }, { id: "z", status: "PASS" }], ["a", "b"]);
  assert.equal(stray.status, "INVALID");
  assert.deepEqual(stray.unexpected, ["z"]);
  assert.equal(summarize([], ["a"]).status, "UNCOVERED", "empty actual set");
  assert.equal(summarize([], []).status, "UNCOVERED", "empty request");
  const both = summarize([{ id: "a", status: "FAIL" }, { id: "b", status: "INVALID" }], ["a", "b"]);
  assert.equal(both.status, "FAIL");
  assert.deepEqual([both.sets.FAIL, both.sets.INVALID], [["a"], ["b"]]);
});

test("receipt: same HEAD with a different dirty tree, thresholds, tools or args refuses reuse; docs edits do not", () => {
  const dir = mkdtempSync(join(tmpdir(), "ee-receipt-"));
  try {
    const put = (f, s) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); };
    const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
    put("engine/a.ts", "a");
    put("validation/labs/proving-ground/c/pg.case.json", "{}");
    put("validation/labs/proving-ground/c/thresholds.json", "{\"v\":1}");
    put("tools/diagnostics/t.mjs", "t");
    put("tools/diagnostics/source-map.json", "{}");
    put("docs/x.md", "x");
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
    const caseDir = join(dir, "validation/labs/proving-ground/c");
    const rec = (args = { poses: ["hall"] }) => buildReceipt({ repoRoot: dir, caseDir, thresholdsFile: join(caseDir, "thresholds.json"), args, extra: { gpuLock: "L" } });
    const base = rec();
    assert.equal(base.head.length, 40, "full HEAD");
    assert.deepEqual(receiptMismatch(base, rec()), [], "identical tree reproduces the receipt");
    const changed = (fn, undo) => { fn(); const r = rec(); undo(); return receiptMismatch(base, r); };
    assert.deepEqual(changed(() => put("engine/a.ts", "b"), () => put("engine/a.ts", "a")), ["dirty", "dirtyHash"]);
    assert.ok(changed(() => put("validation/labs/proving-ground/c/thresholds.json", "{\"v\":2}"), () => put("validation/labs/proving-ground/c/thresholds.json", "{\"v\":1}")).includes("thresholds"));
    assert.ok(changed(() => put("tools/diagnostics/t.mjs", "u"), () => put("tools/diagnostics/t.mjs", "t")).includes("tools"));
    assert.ok(changed(() => put("engine/new.ts", "n"), () => rmSync(join(dir, "engine/new.ts"))).includes("dirtyHash"), "untracked file");
    assert.deepEqual(changed(() => put("docs/x.md", "y"), () => put("docs/x.md", "x")), [], "docs edits keep evidence");
    assert.deepEqual(receiptMismatch(base, rec({ poses: ["hall", "floor"] })), ["args"]);
    assert.match(receiptMismatch(undefined, base)[0], /no receipt/, "a pre-receipt ledger cannot be resumed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const fullCard = (over = {}) => ({ ...Object.fromEntries(PHENOMENA_KEYS.map((k) => [k, { s: "到位" }])), ...over });
const goodPose = (id) => ({ id, metrics: { engine: { jod: 9.8, flipMean: 0.03, pixelsBelow0_1: 0.95 }, displaySelfCheck: { pass: true } } });
const PARITY = { jodMin: 9.5, flipMeanMax: 0.05, flipBelow01Min: 0.9, scorecardAllPass: true };

test("parity gate: two complete poses pass; each injected defect stops the pass on its own", () => {
  const cards = { hall: fullCard(), floor: fullCard() };
  const metrics = { requested: ["hall", "floor"], poses: [goodPose("hall"), goodPose("floor")] };
  assert.equal(gate(metrics, PARITY, cards).status, "PASS");
  const fast = gate({ ...metrics, reference: { tier: "integrated-fast" } }, PARITY, cards, { requireJudge: true });
  assert.equal(fast.reference.tier, "integrated-fast");
  assert.equal(fast.poses[0].checks.referenceTier, "INVALID");
  // Failed pose recorded by compare-metrics as invalid instead of being skipped.
  assert.equal(gate({ ...metrics, poses: [goodPose("hall")], invalid: [{ id: "floor", reason: "render failed" }] }, PARITY, cards).status, "INVALID");
  // Failed pose silently missing from metrics.json (old behaviour): still caught against the request.
  const dropped = gate({ ...metrics, poses: [goodPose("hall")] }, PARITY, cards);
  assert.equal(dropped.status, "UNCOVERED");
  assert.deepEqual(dropped.evidence.missing, ["floor"]);
  assert.equal(gate(metrics, PARITY, { hall: fullCard(), floor: {} }).status, "INVALID", "empty scorecard");
  assert.equal(gate(metrics, PARITY, { hall: fullCard() }).status, "PENDING", "no scorecard for floor");
  assert.equal(gate({ poses: metrics.poses }, PARITY, cards).status, "INVALID", "no requested set");
  assert.equal(gate(metrics, PARITY, cards, { expected: ["hall", "floor", "glass"] }).status, "UNCOVERED", "CLI request wins");
  const low = { ...metrics, poses: [goodPose("hall"), { ...goodPose("floor"), metrics: { ...goodPose("floor").metrics, engine: { jod: 9.0, flipMean: 0.03, pixelsBelow0_1: 0.95 } } }] };
  assert.equal(gate(low, PARITY, cards).status, "FAIL");
  const noJod = { ...metrics, poses: [goodPose("hall"), { ...goodPose("floor"), metrics: { ...goodPose("floor").metrics, engine: { flipMean: 0.03, pixelsBelow0_1: 0.95 } } }] };
  assert.equal(gate(noJod, PARITY, cards).status, "INVALID", "metric not produced");
  const display = { ...metrics, poses: [goodPose("hall"), { ...goodPose("floor"), metrics: { ...goodPose("floor").metrics, displaySelfCheck: { pass: false } } }] };
  assert.equal(gate(display, PARITY, cards).status, "INVALID", "failed display self-check");
  const failAndInvalid = gate({ ...low, invalid: [{ id: "glass", reason: "x" }], requested: ["hall", "floor", "glass"] }, PARITY, { ...cards, glass: fullCard() });
  assert.equal(failAndInvalid.status, "FAIL");
  assert.deepEqual([failAndInvalid.evidence.sets.FAIL, failAndInvalid.evidence.sets.INVALID], [["floor"], ["glass"]]);
});

test("product decisions preserve raw scores and distinguish automatic evidence from optional manual input", () => {
  const pose = (id) => ({ ...goodPose(id), phenomena: { protocol: "eengine-phenomena-v1", poseId: id, items: fullCard() } });
  const capture = { requested: ["hall", "floor"], poses: [pose("hall"), pose("floor")] };
  const evaluate = (metrics, manual = null) => gate(metrics, { ...PARITY, scorecardAllPass: false }, manual);
  const good = evaluate(capture);
  assert.deepEqual(good.raw, { status: "PASS", exitCode: 0 });
  assert.equal(good.decision.status, "PASS");
  assert.deepEqual(good.decision.issues, []);

  const missing = structuredClone(capture);
  delete missing.poses[1].phenomena;
  const noEvidence = evaluate(missing, { hall: fullCard(), floor: fullCard() });
  assert.equal(noEvidence.raw.exitCode, 0);
  assert.equal(noEvidence.decision.status, "UNCOVERED");
  assert.equal(noEvidence.decision.issues[0].id, "floor");
  for (const override of [{ items: {} }, { protocol: "unknown" }, { poseId: "hall" }, { items: 1 }]) {
    const bad = structuredClone(capture);
    Object.assign(bad.poses[1].phenomena, override);
    const result = evaluate(bad);
    assert.equal(result.raw.exitCode, 0);
    assert.equal(result.decision.status, "INVALID");
  }

  const low = structuredClone(capture);
  low.poses[1].metrics.engine.jod = 8;
  const warning = evaluate(low);
  assert.deepEqual(warning.raw, { status: "FAIL", exitCode: 1 });
  assert.equal(warning.decision.status, "PENDING");
  assert.deepEqual(warning.evidence.sets.FAIL, ["floor"]);
  assert.equal(warning.decision.issues[0].key, "jod");
  assert.equal(warning.poses[1].jod, 8);
  const dropped = evaluate({ ...low, poses: low.poses.slice(0, 1) });
  assert.deepEqual(dropped.raw, { status: "UNCOVERED", exitCode: 4 });
  assert.deepEqual(dropped.evidence.missing, ["floor"]);
  assert.equal(dropped.decision.status, "UNCOVERED");
  assert.equal(evaluate({ poses: capture.poses }).decision.status, "INVALID");
  assert.equal(evaluate({ ...capture, requested: ["hall", "floor", "floor"] }).decision.status, "INVALID");

  low.poses[1].metrics.displaySelfCheck.pass = false;
  assert.equal(evaluate(low).decision.status, "INVALID");
  low.poses[1].phenomena.items.artifacts.s = "差距大";
  const defect = evaluate(low);
  assert.equal(defect.decision.status, "FAIL");
  assert.deepEqual(defect.decision.issues.map((issue) => issue.key), ["jod", "displaySelfCheck", "phenomena"]);
  assert.deepEqual(defect.decision.issues.at(-1).notPass, ["artifacts"]);
  assert.equal(evaluate(capture).decision.status, "PASS");
});

test("receipt aggregation keeps all states and rejects invalid decisions", () => {
  const statuses = ["ERROR", "INVALID", "UNCOVERED", "PENDING", "FAIL"];
  const result = summarize(statuses.map((status) => ({ id: status, status })), statuses);
  assert.deepEqual(result.raw, { status: "FAIL", exitCode: 1 });
  assert.deepEqual(result.decision.issues.map((issue) => issue.id), statuses);
  assert.equal(summarize([{ id: "old", status: "PASS" }], ["old"]).decision.status, "PENDING");
  const decision = { protocol: "eengine-product-decision-v1", status: "PASS", issues: [] };
  const item = { id: "hard", status: "FAIL", decision };
  assert.equal(summarize([item], ["hard"]).decision.status, "FAIL");
  for (const bad of [{ protocol: "v99" }, { issues: null }, { issues: [{ status: "FAIL" }] }]) {
    const invalid = summarize([{ ...item, status: "PASS", decision: { ...decision, ...bad } }], ["hard"]);
    assert.equal(invalid.decision.status, "INVALID");
    assert.equal(invalid.raw.status, "PASS");
  }
});

test("scorecard: all 14 keys, reasons for 不适用, no all-不适用 card, typos caught", () => {
  assert.equal(PHENOMENA_KEYS.length, 14);
  assert.equal(judgeScorecard(fullCard()).status, "PASS");
  assert.equal(judgeScorecard(null).status, "PENDING");
  assert.equal(judgeScorecard(fullCard({ "soft-shadow": { s: "接近" } })).status, "FAIL");
  assert.equal(judgeScorecard(fullCard({ "soft-shadow": { s: "" } })).status, "INVALID", "unfilled key");
  assert.equal(judgeScorecard(fullCard({ transparency: { s: "不适用" } })).status, "INVALID", "不适用 needs a reason");
  assert.equal(judgeScorecard(fullCard({ transparency: { s: "不适用", n: "no glass in view" } })).status, "PASS");
  const allNa = Object.fromEntries(PHENOMENA_KEYS.map((k) => [k, { s: "不适用", n: "r" }]));
  assert.equal(judgeScorecard(allNa).status, "INVALID");
  const { clearcoat, ...missingOne } = fullCard();
  assert.equal(judgeScorecard(missingOne).status, "INVALID");
  assert.equal(judgeScorecard({ ...fullCard(), "clear-coat": { s: "到位" } }).status, "INVALID", "unknown key");
});

test("compare-metrics.py keeps failed poses as invalid and shares the 14 PHENOMENA keys", (t) => {
  const py = process.env.EENGINE_PYTHON ?? "python";
  const script = [
    "import sys, types, json, importlib.util",
    "sys.modules['cv2'] = types.ModuleType('cv2'); sys.modules['numpy'] = types.ModuleType('numpy')",
    "spec = importlib.util.spec_from_file_location('cm', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "summary = json.loads(sys.argv[2])",
    "poses, invalid = m.collect_poses(summary, 'root', lambda d: None if d.endswith('glass') else {'engine': {'jod': 9.9}}, {})",
    "print(json.dumps({'poses': [p['id'] for p in poses], 'phenomena': poses[0]['phenomena'], 'invalid': invalid, 'keys': [k for k, _, _ in m.PHENOMENA]}))"
  ].join("\n");
  const phenomena = { protocol: "eengine-phenomena-v1", poseId: "hall", items: fullCard() };
  const summary = { requested: ["hall", "floor", "glass"], poses: [{ id: "hall", phenomena }, { id: "floor", error: "boom" }, { id: "glass" }] };
  const r = spawnSync(py, ["-c", script, resolve(ROOT, "tools/diagnostics/compare-metrics.py"), JSON.stringify(summary)], { encoding: "utf8" });
  if (r.error?.code === "ENOENT") { t.skip(`no Python at '${py}' (set EENGINE_PYTHON)`); return; }
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.poses, ["hall"]);
  assert.deepEqual(out.phenomena, phenomena);
  assert.deepEqual(out.invalid.map((x) => x.id), ["floor", "glass"]);
  assert.match(out.invalid[0].reason, /boom/);
  assert.deepEqual(out.keys, [...PHENOMENA_KEYS]);
});

test("quick checks: declared options reach the check, unused ones are errors, effective values are echoed", () => {
  assert.deepEqual(Object.keys(ACCEPTS).sort(), Object.keys(CHECKS).sort());
  const t3 = parse(["terms", "--frames", "3", "--query", "gi=0"]);
  const argv = termsArgs(t3);
  assert.equal(argv[argv.indexOf("--frames") + 1], "3", "--frames forwarded to component-ledger");
  assert.equal(argv[argv.indexOf("--query") + 1], "gi=0", "--query forwarded");
  const ledger = ledgerArgs(argv.slice(1));
  assert.equal(ledger.frames, 3);
  assert.equal(ledger.query, "gi=0");
  assert.deepEqual(effective(t3).options, { poses: null, pose: "hall", settle: 2400, frames: 3, override: [], query: "gi=0", out: null });
  assert.equal(termsArgs(parse(["terms"]))[termsArgs(parse(["terms"])).indexOf("--frames") + 1], "1", "terms default stays one frame");
  assert.equal(parse(["noise"]).frames, 64, "noise keeps its effective 64-frame default");
  assert.equal(parse(["converge"]).frames, 2400);
  assert.throws(() => parse(["cells", "--frames", "3"]), /cells does not use --frames/);
  assert.throws(() => parse(["timing", "--query"]), /--query needs a value/);
  assert.throws(() => parse(["noise", "--settle", "abc"]), /positive number/);
  assert.throws(() => parse(["terms", "--bogus"]), /unknown option --bogus/);
  assert.throws(() => parse(["nope"]), /usage/);
});
