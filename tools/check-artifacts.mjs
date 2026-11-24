// Artifact freshness check (docs/VALIDATION.md; run by `npm run check:quick`).
//
//   node tools/check-artifacts.mjs
//
// Every tracked build receipt (`source.json` beside a vendored .wasm) that records
// `inputs` ({repo path: sha256}) must match the current bytes of those inputs, and
// its `hashes` ({file: sha256}, relative to the receipt or repo) must match the
// shipped artifacts. A mismatch means the artifact was built from other sources:
// rebuild it (see the receipt's build script) in the same commit as the change.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const t0 = Date.now();
const receipts = execFileSync("git", ["ls-files", "-z", "--", "*source.json"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter((f) => f && existsSync(resolve(root, f)))
  .filter((f) => execFileSync("git", ["ls-files", "--", `${dirname(f)}/*.wasm`], { cwd: root, encoding: "utf8" }).trim());
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const problems = [];
let checked = 0;

function verify(receipt, map, kind) {
  if (!map || typeof map !== "object") return;
  for (const [name, expected] of Object.entries(map)) {
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) continue;
    const candidates = [resolve(root, name), resolve(root, dirname(receipt), name)];
    const path = candidates.find((p) => existsSync(p));
    checked++;
    if (!path) problems.push(`${receipt}: ${kind} ${name} is missing`);
    else if (sha(path) !== expected) problems.push(`${receipt}: ${kind} ${name} changed since the artifact was built`);
  }
}

for (const receipt of receipts) {
  let json;
  try { json = JSON.parse(readFileSync(resolve(root, receipt), "utf8")); } catch (error) {
    problems.push(`${receipt}: unreadable receipt (${error.message})`);
    continue;
  }
  verify(receipt, json.inputs, "input");
  verify(receipt, json.hashes, "artifact");
}

for (const problem of problems) console.log(`FAIL  ${problem}`);
console.log(
  `${problems.length ? "FAIL" : "PASS"}  artifacts   ${((Date.now() - t0) / 1000).toFixed(1)} s ` +
    `(${receipts.length} receipts, ${checked} hashes${problems.length ? `, ${problems.length} problems` : ""})`
);
process.exitCode = problems.length ? 1 : 0;
