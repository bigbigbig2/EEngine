// Full Node contract / unit run with a known-failure ledger (docs/VALIDATION.md §2).
//
//   npm run test:node                     (build:test, then this script)
//   node tools/test-node.mjs [--all] [--update-known] [--json=<file>] [glob ...]
//
// Runs engine/tests/**/*.test.mjs (or the given globs) from the repository root and
// compares every failing test with tools/test-node-known-failures.json. Exit code:
//   0  no failure outside the ledger (known failures are summarised by category);
//   1  a NEW failure, or a ledger entry that now passes (remove it, keep the ledger tight).
// Ledger entries with `skip: true` (known 90 s timeouts) are not run unless --all;
// `flaky: true` entries may pass or fail.
// --update-known rewrites the ledger from this run, keeping categories and reasons.
import { run } from "node:test";
import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ledgerPath = resolve(root, "tools/test-node-known-failures.json");
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const patterns = args.filter((a) => !a.startsWith("--"));
const t0 = Date.now();
const seconds = () => ((Date.now() - t0) / 1000).toFixed(0);
const rel = (file) => relative(root, file).replaceAll("\\", "/");
const key = (f) => `${f.file}::${f.test}`;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const ledger = existsSync(ledgerPath) ? JSON.parse(await readFile(ledgerPath, "utf8")) : { failures: [] };
const known = new Map(ledger.failures.map((f) => [key(f), f]));
const skipped = flag("all") ? [] : ledger.failures.filter((f) => f.skip);

const files = [];
for (const pattern of patterns.length ? patterns : ["engine/tests/**/*.test.mjs"]) {
  for await (const file of glob(pattern, { cwd: root })) files.push(resolve(root, file));
}
files.sort();
const selectedFiles = new Set(files.map(rel));

const results = { pass: 0, fail: [], passed: new Set(), fileMs: new Map() };
let topLevel = 0;
const stream = run({
  files,
  concurrency: true,
  timeout: 90000,
  cwd: root,
  ...(skipped.length ? { testSkipPatterns: skipped.map((f) => new RegExp(`^${escape(f.test)}$`)) } : {})
});
for await (const { type, data: d } of stream) {
  if (type !== "test:pass" && type !== "test:fail") continue;
  if (d.details?.type === "suite") continue;
  const file = d.file ? rel(d.file) : "?";
  if (d.nesting === 0) {
    results.fileMs.set(file, (results.fileMs.get(file) ?? 0) + (d.details?.duration_ms ?? 0));
    if (++topLevel % 200 === 0) console.log(`[${seconds()}s] ${topLevel} top-level tests done`);
  }
  if (type === "test:pass") {
    if (d.skip) continue;
    results.pass++;
    results.passed.add(`${file}::${d.name}`);
    continue;
  }
  const error = d.details?.error;
  const cause = error?.cause ?? error;
  const message = String(cause?.message ?? cause ?? "").split("\n").find((l) => l.trim()) ?? "";
  results.fail.push({ file, test: d.name, failureType: error?.failureType ?? null, message: message.slice(0, 240) });
}

const fresh = results.fail.filter((f) => !known.has(key(f)));
const still = results.fail.filter((f) => known.has(key(f)));
// Flaky entries may pass or fail; they never count as a stale ledger.
const nowPassing = ledger.failures.filter((f) => !f.flaky && results.passed.has(key(f)));

if (option("json")) {
  const out = resolve(root, option("json"));
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify({ pass: results.pass, fail: results.fail, skipped: skipped.map(key),
    fileMs: Object.fromEntries([...results.fileMs].sort((a, b) => b[1] - a[1])) }, null, 2));
}
if (flag("update-known")) {
  const failures = results.fail.map((f) => {
    const old = known.get(key(f));
    return { file: f.file, test: f.test, category: old?.category ?? "unclassified", reason: old?.reason ?? f.message,
      ...(old?.skip || f.failureType === "testTimeoutFailure" ? { skip: true } : {}), ...(old?.flaky ? { flaky: true } : {}) };
  });
  // Keep entries this run could not observe: skipped, or in files outside the selection.
  for (const f of ledger.failures) {
    if (!results.fail.some((x) => key(x) === key(f)) && (f.flaky || (!results.passed.has(key(f)) &&
        (f.skip || !selectedFiles.has(f.file))))) failures.push(f);
  }
  failures.sort((a, b) => key(a).localeCompare(key(b)));
  await writeFile(ledgerPath, JSON.stringify({ ...ledger, updated: new Date().toISOString().slice(0, 10), failures }, null, 2) + "\n");
}

const byCategory = {};
for (const f of still) byCategory[known.get(key(f)).category] = (byCategory[known.get(key(f)).category] ?? 0) + 1;
console.log(`\ntest:node ${seconds()} s  files ${files.length}  pass ${results.pass}  fail ${results.fail.length} (known ${still.length}, new ${fresh.length})  skipped ${skipped.length}`);
for (const [c, n] of Object.entries(byCategory).sort()) console.log(`  known  ${c.padEnd(28)} ${n}`);
for (const f of skipped) console.log(`  skip   ${f.file} :: ${f.test.slice(0, 80)}  (${f.category}; --all runs it)`);
if (fresh.length) {
  console.log(`\nNEW failures (${fresh.length}):`);
  for (const f of fresh) console.log(`  ✖ ${f.file} :: ${f.test}\n      ${f.failureType ?? ""} ${f.message}`);
}
if (nowPassing.length && !flag("update-known")) {
  console.log(`\nLedger entries that now pass (${nowPassing.length}); delete them or run --update-known:`);
  for (const f of nowPassing) console.log(`  ✔ ${f.file} :: ${f.test}`);
}
process.exitCode = fresh.length || (nowPassing.length && !flag("update-known")) ? 1 : 0;
