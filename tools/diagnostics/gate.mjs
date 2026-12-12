#!/usr/bin/env node
// Render diagnostics gate: three tiers over the proving-ground cases plus CPU checks (refactoring plan V2 §2.6, A1).
//   node tools/diagnostics/gate.mjs smoke                                 # fixed gate set, budget 300 s at 1080p
//   node tools/diagnostics/gate.mjs layer [--base <rev>] [--files a,b]    # cases + CPU checks selected by changed files
//   node tools/diagnostics/gate.mjs full [--knobs]                        # every case and pose (+ knob sweep)
//   node tools/diagnostics/gate.mjs plan  [--base <rev>] [--files a,b]    # print the selection, run nothing
// Changed files default to `git diff --name-only HEAD` plus untracked files; an empty working-tree delta without
// --base / --files is an error (after a commit, name the baseline or the files). Every repository path takes
// part: a file uses the union of its matching rules (source-map.json), and a file no rule covers is UNCOVERED.
// An explicit but empty selection is UNCOVERED, never PASS.
// Exit code follows the judgement-state contract (verdict.mjs): 0 PASS, 1 FAIL, 2 INVALID, 3 run error,
// 4 UNCOVERED / PENDING. Sub-runs are merged by priority (a FAIL is never hidden by an INVALID sibling) and each
// sub-run's state is listed in the `gate-done` record.
import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { combine, exitCodeFor, statusForExitCode } from "./verdict.mjs";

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
    else if (argv[i] === "--knobs") o.knobs = true;
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!["smoke", "layer", "full", "plan"].includes(o.tier)) throw new Error("usage: gate.mjs smoke|layer|full|plan [--base rev] [--files a,b] [--knobs]");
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
  const verdict = combine(subruns.map((s) => s.status));
  console.log(JSON.stringify({ stage: "gate-done", verdict, subruns }));
  return exitCodeFor(verdict);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const runner = resolve(REPO_ROOT, "tools/diagnostics/run.mjs");
  const caseRun = (argv) => {
    const code = run(argv);
    return { kind: "case", argv: argv.slice(1), code, status: statusForExitCode(code) };
  };
  if (args.tier === "smoke") process.exit(finish([caseRun([runner, ...MAP.tiers.smoke.cases, ...MAP.tiers.smoke.args])]));
  if (args.tier === "full") {
    const subruns = [caseRun([runner, ...MAP.tiers.full.cases])];
    if (args.knobs) {
      const code = run([resolve(REPO_ROOT, "tools/diagnostics/knobs/sweep.mjs")]);
      subruns.push({ kind: "knobs", code, status: statusForExitCode(code) });
    }
    process.exit(finish(subruns));
  }
  const { files, source } = changedFiles(args);
  const { cases, checks, uncovered, byFile } = selectCases(files);
  console.log(JSON.stringify({ stage: "gate-plan", changed: files.length, source, cases, checks: checks.map(({ files: f, ...c }) => ({ ...c, files: f.length })), uncovered, coverage: uncovered.length ? "gaps" : "complete", byFile }));
  if (args.tier === "plan") return;
  if (uncovered.length) console.warn(`uncovered files (no case and no check): ${uncovered.join(", ")}`);
  const subruns = [];
  // One runner process per distinct pose subset keeps a single browser per process; cases with "all poses" share one.
  const all = cases.filter((c) => c.poses === null).map((c) => c.id);
  if (all.length) subruns.push(caseRun([runner, ...all]));
  for (const c of cases.filter((x) => x.poses !== null)) subruns.push(caseRun([runner, c.id, "--poses", c.poses.join(",")]));
  for (const ch of checks) subruns.push(runCheck(ch));
  if (uncovered.length) subruns.push({ kind: "uncovered", files: uncovered, status: "UNCOVERED" });
  process.exit(finish(subruns));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try { main(); } catch (e) { console.error(e?.stack ?? e); process.exit(3); }
}
