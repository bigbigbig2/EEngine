// Artifact freshness check (docs/VALIDATION.md; run by `npm run check:quick`).
//
//   node tools/check-artifacts.mjs
//
// Every tracked build receipt (`source.json` beside a vendored .wasm) that records
// `inputs` ({repo path: sha256}) must match the current bytes of those inputs, and
// its `hashes` ({file: sha256}, relative to the receipt) must match the
// shipped artifacts. A mismatch means the artifact was built from other sources:
// rebuild it (see the receipt's build script) in the same commit as the change.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const t0 = Date.now();
const wasmFiles = execFileSync("git", ["ls-files", "-z", "--", "*.wasm"], { cwd: root, encoding: "utf8" })
  .split("\0").filter(Boolean);
const standaloneWasm = new Set(["engine/src/loaders/avif_dec.wasm"]);
const byReceipt = new Map();
for (const wasm of wasmFiles) {
  if (standaloneWasm.has(wasm)) continue;
  const receipt = `${dirname(wasm)}/source.json`;
  const files = byReceipt.get(receipt) ?? [];
  files.push(relative(dirname(wasm), wasm).replaceAll("\\", "/"));
  byReceipt.set(receipt, files);
}
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const problems = [];
let checked = 0;

function verify(receipt, map, kind, expectedFiles = []) {
  if (map === undefined && expectedFiles.length === 0) return;
  if (!map || typeof map !== "object" || Array.isArray(map) || !Object.keys(map).length) {
    problems.push(`${receipt}: ${kind} hashes must be a nonempty map`);
    return;
  }
  for (const file of expectedFiles) {
    if (!Object.hasOwn(map, file)) problems.push(`${receipt}: ${kind} ${file} has no hash`);
  }
  const base = kind === "input" ? root : resolve(root, dirname(receipt));
  for (const [name, expected] of Object.entries(map)) {
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) {
      problems.push(`${receipt}: ${kind} ${name} has an invalid SHA-256`);
      continue;
    }
    const path = resolve(base, name);
    const fromBase = relative(base, path);
    if (isAbsolute(name) || isAbsolute(fromBase) || fromBase === ".." || fromBase.startsWith(`..${sep}`)) {
      problems.push(`${receipt}: ${kind} ${name} is outside its base directory`);
      continue;
    }
    checked++;
    if (!existsSync(path) || !statSync(path).isFile()) problems.push(`${receipt}: ${kind} ${name} is missing`);
    else if (sha(path) !== expected) problems.push(`${receipt}: ${kind} ${name} changed since the artifact was built`);
  }
}

for (const [receipt, files] of byReceipt) {
  let json;
  try { json = JSON.parse(readFileSync(resolve(root, receipt), "utf8")); } catch (error) {
    problems.push(`${receipt}: unreadable receipt (${error.message})`);
    continue;
  }
  verify(receipt, json?.inputs, "input");
  verify(receipt, json?.hashes, "artifact", files);
}

for (const problem of problems) console.log(`FAIL  ${problem}`);
console.log(
  `${problems.length ? "FAIL" : "PASS"}  artifacts   ${((Date.now() - t0) / 1000).toFixed(1)} s ` +
    `(${byReceipt.size} receipts, ${checked} hashes${problems.length ? `, ${problems.length} problems` : ""})`
);
process.exitCode = problems.length ? 1 : 0;
