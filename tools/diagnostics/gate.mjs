#!/usr/bin/env node
// Render diagnostics gate: three tiers over the proving-ground cases plus CPU checks (refactoring plan V2 §2.6, A1).
//   node tools/diagnostics/gate.mjs smoke                                 # fixed gate set, budget 300 s at 1080p
//   node tools/diagnostics/gate.mjs layer [--base <rev>] [--files a,b]    # cases + CPU checks selected by changed files
//   node tools/diagnostics/gate.mjs full [--knobs]                        # legacy runner cases (+ knob sweep)
//   node tools/diagnostics/gate.mjs plan  [--base <rev>] [--files a,b]    # print the selection, run nothing
// Changed files default to `git diff --name-only HEAD` plus untracked files; an empty working-tree delta without
// --base / --files is an error (after a commit, name the baseline or the files). Every repository path takes
// part: a file uses the union of its matching rules (source-map.json), and a file no rule covers is UNCOVERED.
// An explicit but empty selection is UNCOVERED, never PASS.
// Exit code follows the judgement-state contract (verdict.mjs): 0 PASS, 1 FAIL, 2 INVALID, 3 run error,
// 4 UNCOVERED / PENDING. Sub-runs are merged by priority (a FAIL is never hidden by an INVALID sibling) and each
// sub-run's state is listed in the `gate-done` record.
import { execSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { coverageDecision, productPlan } from "./lib/product-coverage.mjs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DECISION_PROTOCOL, STATES, dualVerdict, exitCodeFor, statusForExitCode } from "./verdict.mjs";
import { expectedResultIds, selectPoses, sourceIdentity, summarize } from "./lib/evidence-set.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const MAP = JSON.parse(readFileSync(resolve(REPO_ROOT, "tools/diagnostics/source-map.json"), "utf8"));

const norm = (f) => f.replace(/\\/g, "/").replace(/^\.\//, "");
const matches = (rule, f) => (rule.match ?? []).some((m) => f.startsWith(m)) || (rule.suffix ?? []).some((s) => f.endsWith(s));

/** Every rule that owns `file`: exclusive matches replace all others, fallback rules apply only when no specific rule matches. */
export function rulesFor(file, map = MAP) {
  const f = norm(file);
  const hits = map.rules.filter((r) => matches(r, f));
  const exclusive = hits.filter((r) => r.exclusive);
  if (exclusive.length) return exclusive;
  const specific = hits.filter((r) => !r.fallback);
  return specific.length ? specific : hits;
}

/** First owning rule (coverage checks); selection uses rulesFor. */
export function ruleFor(file, map = MAP) {
  return rulesFor(file, map)[0] ?? null;
}

function ruleCases(rule, f, root) {
  if (!rule.caseFromPath) return rule.cases.map((id) => ({ id, poses: rule.poses ?? null }));
  const prefix = rule.match.find((m) => f.startsWith(m));
  const id = f.slice(prefix.length).split("/")[0];
  if (!id || !existsSync(resolve(root, prefix, id, "pg.case.json"))) return [];
  return [{ id, poses: null }];
}

/**
 * Union of cases (per-case pose subsets; null = all poses) and CPU checks for a set of changed files.
 * `uncovered` lists files no rule turns into a case or a check.
 */
export function selectCases(files, map = MAP, { root = REPO_ROOT } = {}) {
  const sel = new Map();
  const checks = new Map();
  const uncovered = [];
  const byFile = {};
  for (const raw of files) {
    const f = norm(raw);
    const rules = rulesFor(f, map);
    let covered = false;
    for (const r of rules) {
      const cs = ruleCases(r, f, root);
      for (const c of cs) {
        const prev = sel.get(c.id);
        if (prev === null) continue; // already "all poses"
        if (!c.poses) sel.set(c.id, null);
        else sel.set(c.id, [...new Set([...(prev ?? []), ...c.poses])]);
      }
      for (const ch of r.checks ?? []) {
        const key = JSON.stringify([ch.kind, ch.tests ?? null, ch.command ?? null]);
        const entry = checks.get(key) ?? { ...ch, rules: [], files: [] };
        if (!entry.rules.includes(r.id)) entry.rules.push(r.id);
        entry.files.push(f);
        checks.set(key, entry);
      }
      if (cs.length || (r.checks ?? []).length) covered = true;
    }
    byFile[f] = rules.map((r) => r.id);
    if (!covered) uncovered.push(f);
  }
  return { cases: [...sel.entries()].map(([id, poses]) => ({ id, poses })), checks: [...checks.values()], uncovered, unmapped: uncovered, byFile };
}

export function changedFiles(args, root = REPO_ROOT) {
  if (args.files) return { files: args.files.map(norm), source: "--files" };
  const base = args.base ?? "HEAD";
  const sh = (c) => execSync(c, { cwd: root, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  const files = [...new Set([...sh(`git diff --name-only ${base}`), ...sh("git ls-files --others --exclude-standard")])].map(norm);
  if (!args.base && files.length === 0) {
    throw new Error("no changed files in the working tree: pass --base <rev> or --files a,b to name what is being verified");
  }
  return { files, source: args.base ? `--base ${args.base}` : "working tree vs HEAD" };
}

function parseArgs(argv) {
  const o = { tier: argv[0], base: null, files: null, knobs: false };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--base") o.base = argv[++i];
    else if (argv[i] === "--files") o.files = argv[++i].split(",").filter(Boolean);
    else if (argv[i] === "--receipt") o.receipt = argv[++i];
    else if (argv[i] === "--knobs") o.knobs = true;
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!["smoke", "layer", "full", "plan", "product"].includes(o.tier)) throw new Error("usage: gate.mjs smoke|layer|full|plan|product [--receipt file] [--base rev] [--files a,b] [--knobs]");
  return o;
}

function run(cmdArgs) {
  console.log(JSON.stringify({ stage: "gate-run", argv: cmdArgs }));
  const r = spawnSync(process.execPath, cmdArgs, { cwd: REPO_ROOT, stdio: "inherit" });
  return r.status ?? 3;
}

/** CPU checks: named unit tests and the docs check run; metrics-only recompute is not automated yet (UNCOVERED). */
function runCheck(ch) {
  if (ch.kind === "unit-tests") {
    const code = run([resolve(REPO_ROOT, "tools/test-node.mjs"), "--strict", ...ch.tests]);
    return { kind: ch.kind, tests: ch.tests, code, status: code === 0 ? "PASS" : code === 1 ? "FAIL" : "ERROR" };
  }
  if (ch.kind === "docs") {
    const code = run(ch.command.map((c) => resolve(REPO_ROOT, c)));
    return { kind: ch.kind, code, status: code === 0 ? "PASS" : code === 1 ? "FAIL" : "ERROR" };
  }
  if (ch.kind === "metrics-only") {
    return { kind: ch.kind, rules: ch.rules, status: "UNCOVERED", reason: "diagnostics tool changed: recompute a prior same-domain run with --metrics-only / offline and attach it (not automated before A3)" };
  }
  return { kind: ch.kind, status: "INVALID", reason: `unknown check kind ${ch.kind}` };
}

/** Merge sub-run states by contract priority and exit with the merged code. */
export function finish(subruns) {
  const { raw, decision } = dualVerdict(subruns.map((subrun, index) => ({ id: index, ...subrun })));
  console.log(JSON.stringify({ stage: "gate-done", verdict: raw.status, raw, decision, subruns }));
  return raw.exitCode;
}

export function requestedCases(argv) {
  const firstOption = argv.findIndex((arg) => arg.startsWith("--"));
  const ids = firstOption < 0 ? argv : argv.slice(0, firstOption);
  const poseIndex = argv.indexOf("--poses");
  const poses = poseIndex < 0 ? null : argv[poseIndex + 1].split(",");
  const smoke = argv.includes("--smoke");
  return new Map(ids.map((id) => {
    const file = resolve(REPO_ROOT, "validation/labs/proving-ground", id, "pg.case.json");
    const definition = JSON.parse(readFileSync(file, "utf8"));
    if (definition.id !== id) throw new Error("case identity mismatch: " + id);
    return [id, selectPoses(definition, { poses, smoke }).flatMap(expectedResultIds)];
  }));
}

function validCase(row, expected) {
  if (!expected || !isDeepStrictEqual(row?.expected, expected) || !Array.isArray(row.items) ||
      row.items.some((item) => typeof item?.id !== "string" || !STATES.includes(item.status))) return false;
  const poses = summarize(row.items, expected);
  return poses.status === row.verdict && poses.complete === row.complete &&
    isDeepStrictEqual(poses.raw, row.raw) && isDeepStrictEqual(poses.sets, row.sets) &&
    isDeepStrictEqual(poses.decision, row.decision);
}

export function caseResult(argv, code, report, plan) {
  const status = statusForExitCode(code);
  const result = { kind: "case", argv, code, status };
  if (status === "ERROR") return result;
  const cases = report?.cases;
  if (report?.decision?.protocol !== DECISION_PROTOCOL || !Array.isArray(cases) ||
      !cases.every((row) => validCase(row, plan.get(row?.caseId)))) {
    return { ...result, decision: null, cases, reason: "missing or malformed case report" };
  }
  const evidence = summarize(cases.map(({ caseId, verdict, decision }) => ({ id: caseId, status: verdict, decision })), [...plan.keys()]);
  if (report.raw?.status !== evidence.status || report.raw?.exitCode !== code || exitCodeFor(evidence.status) !== code ||
      !isDeepStrictEqual(report.decision, evidence.decision)) {
    return { ...result, decision: null, cases, evidence, reason: "case report does not match exit status or evidence" };
  }
  return { ...result, status: evidence.status, decision: evidence.decision, cases };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.tier === "product") {
    if (args.base || args.files || args.knobs) throw new Error("product requires the full declared coverage");
    const plan = productPlan(REPO_ROOT, MAP);
    const identity = sourceIdentity(REPO_ROOT);
    let receipt = { protocol: plan.protocol, identity, items: [] };
    if (args.receipt) {
      try {
        receipt = JSON.parse(readFileSync(args.receipt, "utf8"));
      } catch (error) {
        const status = error.code === "ENOENT" ? "UNCOVERED" : "INVALID";
        const decision = { protocol: DECISION_PROTOCOL, status,
          issues: [{ id: "receipt", status, reason: error.code === "ENOENT" ? "coverage receipt does not exist" : "coverage receipt is unreadable or malformed" }] };
        console.log(JSON.stringify({ stage: "product-coverage", plan, identity, decision }));
        return exitCodeFor(status);
      }
    }
    const decision = coverageDecision(plan, receipt, identity, REPO_ROOT);
    console.log(JSON.stringify({ stage: "product-coverage", plan, identity, decision }));
    return exitCodeFor(decision.status);
  }
  const runner = resolve(REPO_ROOT, "tools/diagnostics/run.mjs");
  const caseRun = (argv) => {
    const plan = requestedCases(argv.slice(1));
    const directory = mkdtempSync(resolve(tmpdir(), "eengine-gate-"));
    const file = resolve(directory, "result.json");
    try {
      const code = run([...argv, "--gate-result", file]);
      let report;
      if (existsSync(file)) {
        try { report = JSON.parse(readFileSync(file, "utf8")); } catch { report = null; }
      }
      return caseResult(argv.slice(1), code, report, plan);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  if (args.tier === "smoke") return finish([caseRun([runner, ...MAP.tiers.smoke.cases, ...MAP.tiers.smoke.args])]);
  if (args.tier === "full") {
    const subruns = [caseRun([runner, ...MAP.tiers.full.cases])];
    if (args.knobs) {
      const code = run([resolve(REPO_ROOT, "tools/diagnostics/knobs/sweep.mjs")]);
      subruns.push({ kind: "knobs", code, status: statusForExitCode(code) });
    }
    return finish(subruns);
  }
  const { files, source } = changedFiles(args);
  const selection = selectCases(files);
  const { cases, checks, uncovered, byFile } = selection;
  const product = productPlan(REPO_ROOT, MAP, selection);
  console.log(JSON.stringify({ stage: "gate-plan", changed: files.length, source, cases, checks: checks.map(({ files: f, ...c }) => ({ ...c, files: f.length })), uncovered, coverage: product.review.length ? "gaps" : "complete", byFile, product }));
  if (args.tier === "plan") return;
  if (product.review.length) return finish([{ kind: "uncovered", files: product.review, status: "UNCOVERED" }]);
  const subruns = [];
  // One runner process per distinct pose subset keeps a single browser per process; cases with "all poses" share one.
  const runnable = cases.filter((item) => !product.probes.some((probe) => probe.id === item.id && probe.runner === "parity"));
  const all = runnable.filter((c) => c.poses === null).map((c) => c.id);
  if (all.length) subruns.push(caseRun([runner, ...all]));
  for (const c of runnable.filter((x) => x.poses !== null)) subruns.push(caseRun([runner, c.id, "--poses", c.poses.join(",")]));
  for (const ch of checks) subruns.push(runCheck(ch));
  if (runnable.length !== cases.length) subruns.push({ kind: "parity", status: "UNCOVERED", reason: "requires independent parity evidence" });
  return finish(subruns);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try { process.exitCode = main() ?? 0; } catch (e) { console.error(e?.stack ?? e); process.exitCode = 3; }
}
