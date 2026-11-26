import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [releaseParent, protocolPath, outputPath] = process.argv.slice(2);
assert(releaseParent && protocolPath && outputPath,
  "Usage: v0-matrix.mjs <parent of case-A, case-B50, ...> <specimen protocol.json> <new matrix directory>");
const root = resolve(releaseParent);
const protocol = resolve(protocolPath);
const output = resolve(outputPath);
const here = fileURLToPath(new URL(".", import.meta.url));
const shots = ["pine", "broadleaf"].flatMap((plant) => ["front", "back", "top"].map((light) => `specimen-${plant}-${light}`));
const cases = ["A", "B50", "C50", "B25", "C25"];
const input = JSON.parse(await readFile(protocol));
assert(shots.every((shot) => input.shots[shot]?.capture));
for (const variant of cases) {
  const receipt = JSON.parse(await readFile(join(root, `case-${variant}`, "result.json")));
  const release = JSON.parse(await readFile(join(root, `case-${variant}`, "release", "release.json")));
  assert.equal(receipt.status, "published-v7");
  assert.equal(receipt.releaseId, release.releaseId);
}
await mkdir(output);

async function run(script, args, report) {
  const file = report && await open(report, "wx");
  try {
    await new Promise((accept, reject) => {
      const child = spawn(process.execPath, [join(here, script), ...args], {
        windowsHide: true, stdio: ["ignore", file?.fd ?? "inherit", "inherit"]
      });
      child.once("error", reject);
      child.once("close", (code, signal) => code === 0 ? accept() : reject(new Error(`${script}: ${signal ?? code}`)));
    });
  } finally {
    await file?.close();
  }
}

for (const shot of shots) {
  const reference = join(output, `${shot}-2xA`);
  await run("v0-run.mjs", [join(root, "case-A", "release"), protocol, reference, shot, "reference"]);
  for (const variant of cases) {
    const current = join(output, `${shot}-${variant}`);
    await run("v0-run.mjs", [join(root, `case-${variant}`, "release"), protocol, current, shot, "quality"]);
    await run("v0-compare.mjs", [reference, current], join(output, `2x-${shot}-${variant}.json`));
    if (variant !== "A") {
      await run("v0-compare.mjs", [join(output, `${shot}-A`), current, "--same-resolution"],
        join(output, `1x-${shot}-${variant}.json`));
    }
  }
}
const decision = join(output, "decision.json");
await run("v0-decision.mjs", [output], decision);
const result = JSON.parse(await readFile(decision));
assert.equal(result.complete, true);
await writeFile(join(output, "status.json"), JSON.stringify({ status: "screening-complete", decision: "decision.json" }) + "\n", { flag: "wx" });
