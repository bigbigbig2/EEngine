#!/usr/bin/env node
// Render diagnostics gate (D4 merged card part C): three tiers over the proving-ground cases.
//   node tools/diagnostics/gate.mjs smoke                         # fixed gate set, <= 120 s
//   node tools/diagnostics/gate.mjs layer [--base <rev>] [--files a,b]   # cases selected by changed engine files
//   node tools/diagnostics/gate.mjs full [--knobs]                # every case and pose (+ knob sweep)
//   node tools/diagnostics/gate.mjs plan  [--base <rev>] [--files a,b]   # print the selection, run nothing
// Changed files default to `git diff --name-only HEAD` plus untracked files. Each tier runs ONE runner process
// (one browser, one GPU lock); exit code is the runner's (0 PASS, 1 FAIL, 2 INVALID, 3 error).
import { execSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const MAP = JSON.parse(readFileSync(resolve(REPO_ROOT, "tools/diagnostics/source-map.json"), "utf8"));

export function ruleFor(file, map = MAP) {
  const f = file.replace(/\\/g, "/");
  return map.rules.find((r) => r.match.some((m) => f.startsWith(m))) ?? null;
}

/** Union of cases (and per-case pose subsets; null = all poses) for a set of changed files. */
export function selectCases(files, map = MAP) {
  const sel = new Map();
  const unmapped = [];
  for (const f of files) {
    if (!f.replace(/\\/g, "/").startsWith("engine/src/")) continue;
    const r = ruleFor(f, map);
    if (!r) { unmapped.push(f); continue; }
    for (const c of r.cases) {
      const prev = sel.get(c);
      if (prev === null) continue; // already "all poses"
      if (!r.poses) sel.set(c, null);
      else sel.set(c, [...new Set([...(prev ?? []), ...r.poses])]);
    }
  }
  return { cases: [...sel.entries()].map(([id, poses]) => ({ id, poses })), unmapped };
}

function changedFiles(args) {
  if (args.files) return args.files;
  const base = args.base ?? "HEAD";
  const sh = (c) => execSync(c, { cwd: REPO_ROOT, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  return [...new Set([...sh(`git diff --name-only ${base}`), ...sh("git ls-files --others --exclude-standard")])];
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

function main() {
  const args = parseArgs(process.argv.slice(2));
  const runner = resolve(REPO_ROOT, "tools/diagnostics/run.mjs");
  if (args.tier === "smoke") process.exit(run([runner, ...MAP.tiers.smoke.cases, ...MAP.tiers.smoke.args]));
  if (args.tier === "full") {
    let code = run([runner, ...MAP.tiers.full.cases]);
    if (args.knobs) code = Math.max(code, run([resolve(REPO_ROOT, "tools/diagnostics/knobs/sweep.mjs")]));
    process.exit(code);
  }
  const files = changedFiles(args);
  const { cases, unmapped } = selectCases(files);
  console.log(JSON.stringify({ stage: "gate-plan", changed: files.length, cases, unmapped }));
  if (args.tier === "plan") return;
  if (unmapped.length) console.warn(`unmapped engine files (no proving-ground coverage): ${unmapped.join(", ")}`);
  if (!cases.length) { console.log(JSON.stringify({ stage: "gate-done", verdict: "PASS", note: "no engine source changed" })); return; }
  // One runner process per distinct pose subset keeps a single browser per process; cases with "all poses" share one.
  let code = 0;
  const all = cases.filter((c) => c.poses === null).map((c) => c.id);
  if (all.length) code = Math.max(code, run([runner, ...all]));
  for (const c of cases.filter((x) => x.poses !== null)) code = Math.max(code, run([runner, c.id, "--poses", c.poses.join(",")]));
  process.exit(code);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) main();
