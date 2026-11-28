// G1 step 5 item 5: Sponza World statistics lab wrapper.
// Runs `gi-world-stats` through the real-GPU oracle harness and saves raw JSON
// evidence under `.local/validation/gi/g1/sponza-world-stats.json`.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const outDir = resolve(root, ".local/validation/gi/g1");
mkdirSync(outDir, { recursive: true });

const run = spawnSync(process.execPath, [resolve(root, "tools/gpu-oracle.mjs"), "gi-world-stats", "--json"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});

if (run.stdout) {
  writeFileSync(resolve(outDir, "sponza-world-stats.json"), run.stdout, "utf8");
  process.stdout.write(run.stdout);
}
if (run.stderr) {
  process.stderr.write(run.stderr);
}
process.exit(run.status ?? 1);
