import { run } from "node:test";
import { requireScopedAuthorization } from "./execution-authorization.mjs";
import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ledgerPath = resolve(root, "tools/test-node-known-failures.json");
const args = process.argv.slice(2);
const usage = "Usage: node tools/test-node.mjs [--all | --strict] [--json=<file>] [glob ...]";
if (args.includes("--help")) {
  console.log(usage);
  process.exit(0);
}
const invalid = args.find(
  (arg) => arg.startsWith("-") && !["--all", "--strict"].includes(arg) && !/^--json=.+/.test(arg)
);
if (invalid) throw new Error(`${usage}\nUnknown option: ${invalid}`);
const strict = args.includes("--strict");
const reportPath = args.find((arg) => arg.startsWith("--json="))?.slice("--json=".length);
const reportFile = reportPath ? resolve(root, reportPath) : null;
if (reportFile && relPathKey(reportFile) === relPathKey(ledgerPath)) {
  throw new Error("Node test reports cannot overwrite the known-failure ledger");
}
const patterns = args.filter((arg) => !arg.startsWith("--"));
if(!patterns.length)throw new Error("No default test sweep. Supply explicit named CPU test file(s).");
if(args.includes("--all")||patterns.some(p=>/[?*\[\]{}]/.test(p)))requireScopedAuthorization(root,{kind:"FULL_TEST"});
const t0 = Date.now();
const seconds = () => ((Date.now() - t0) / 1000).toFixed(0);
const rel = (file) => relative(root, file).replaceAll("\\", "/");
const key = (f) => `${f.file}::${f.test}`;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function relPathKey(path) {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
const known = new Map(ledger.failures.map((f) => [key(f), f]));

const selected = new Map();
for (const pattern of patterns) {
  let matched = false;
  for await (const file of glob(pattern, { cwd: root })) {
    matched = true;
    const fullPath = resolve(root, file);
    selected.set(relPathKey(fullPath), fullPath);
  }
  if (!matched) throw new Error(`No Node test files match ${pattern}`);
}
const files = [...selected.values()].sort();
const selectedFiles = new Set(files.map(rel));
const skipByFile = new Map();
if (!strict && !args.includes("--all")) {
  for (const entry of ledger.failures) {
    if (!entry.skip || !selectedFiles.has(entry.file)) continue;
    const names = skipByFile.get(entry.file) ?? [];
    names.push(entry.test);
    skipByFile.set(entry.file, names);
  }
}
const groups = new Map();
for (const file of files) {
  const names = skipByFile.get(rel(file)) ?? [];
  const signature = JSON.stringify(names.sort());
  const group = groups.get(signature) ?? { files: [], patterns: names.map((name) => new RegExp(`^${escape(name)}$`)) };
  group.files.push(file);
  groups.set(signature, group);
}

const results = { pass: 0, fail: [], passed: new Set(), skipped: [], todo: 0, fileMs: new Map() };
let topLevel = 0;
for (const group of groups.values()) {
  const stream = run({
    files: group.files,
    concurrency: true,
    timeout: 90000,
    cwd: root,
    ...(group.patterns.length ? { testSkipPatterns: group.patterns } : {})
  });
  for await (const { type, data } of stream) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    if (data.details?.type === "suite") continue;
    const file = data.file ? rel(resolve(root, data.file)) : "?";
    const test = data.nesting === 0 && isAbsolute(data.name) && rel(data.name) === file ? "<file>" : data.name;
    if (data.nesting === 0) {
      results.fileMs.set(file, (results.fileMs.get(file) ?? 0) + (data.details?.duration_ms ?? 0));
      if (++topLevel % 200 === 0) console.log(`[${seconds()}s] ${topLevel} top-level tests done`);
    }
    if (type === "test:pass" && test === "<file>") continue;
    if (data.skip !== undefined && data.skip !== false) {
      results.skipped.push(key({ file, test }));
    } else if (data.todo !== undefined && data.todo !== false) {
      results.todo++;
    } else if (type === "test:pass") {
      results.pass++;
      results.passed.add(key({ file, test }));
    } else {
      const error = data.details?.error;
      const cause = error?.cause ?? error;
      const message = String(cause?.message ?? cause ?? "").split("\n").find((line) => line.trim()) ?? "";
      results.fail.push({ file, test, failureType: error?.failureType ?? null, message: message.slice(0, 240) });
    }
  }
}

const fresh = results.fail.filter((f) => !known.has(key(f)));
const still = results.fail.filter((f) => known.has(key(f)));
const nowPassing = ledger.failures.filter((f) => !f.flaky && !f.category.startsWith("env:") && results.passed.has(key(f)));
const empty = results.pass + results.fail.length === 0;
const excluded = [...skipByFile].flatMap(([file, names]) => names.map((test) => key({ file, test })));

if (reportFile) {
  await mkdir(dirname(reportFile), { recursive: true });
  const report = {
    pass: results.pass,
    fail: results.fail,
    skipped: results.skipped,
    excluded,
    todo: results.todo,
    fileMs: Object.fromEntries([...results.fileMs].sort((left, right) => right[1] - left[1]))
  };
  await writeFile(reportFile, JSON.stringify(report, null, 2) + "\n");
}

const byCategory = {};
for (const f of still) byCategory[known.get(key(f)).category] = (byCategory[known.get(key(f)).category] ?? 0) + 1;
console.log(`\ntest:node ${strict ? "strict  " : ""}${seconds()} s  files ${files.length}  pass ${results.pass}  fail ${results.fail.length} (known ${still.length}, new ${fresh.length})  skipped ${results.skipped.length}  ledger exclusions ${excluded.length}  todo ${results.todo}`);
for (const [c, n] of Object.entries(byCategory).sort()) console.log(`  known  ${c.padEnd(28)} ${n}`);
for (const id of results.skipped) console.log(`  skip   ${id}`);
for (const id of excluded) console.log(`  ledger exclusion   ${id}`);
const blocking = strict ? results.fail : fresh;
if (blocking.length) {
  console.log(`\n${strict ? "Strict" : "NEW"} failures (${blocking.length}):`);
  for (const f of blocking) console.log(`  ✖ ${f.file} :: ${f.test}\n      ${f.failureType ?? ""} ${f.message}`);
}
if (nowPassing.length) {
  console.log(`\nLedger entries that now pass (${nowPassing.length}); review and remove confirmed fixed entries:`);
  for (const f of nowPassing) console.log(`  ✔ ${f.file} :: ${f.test}`);
}
if (empty) console.error("No Node test cases passed or failed; skip/todo are not evidence.");
process.exitCode = empty || blocking.length || (!strict && nowPassing.length) ? 1 : 0;
