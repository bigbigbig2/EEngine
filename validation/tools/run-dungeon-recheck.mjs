// Serial orchestration over the existing Dungeon diagnostic. Start each source
// revision's Vite server separately; this runner never changes production code.
import { spawn, execFileSync } from "node:child_process";
import { mkdir, appendFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const option = (key, fallback) => (args.includes(`--${key}`) ? args[args.indexOf(`--${key}`) + 1] : fallback);
const root = resolve(import.meta.dirname, "../..");
const output = resolve(option("out", ".local/validation/dungeon-production-recheck-attribution"));
const sources = {
  P: { root: resolve(option("pre-scratch", "D:/code/EEngine-perf/pre-scratch")), port: 5175 },
  S: { root: resolve(option("scratch", "D:/code/EEngine-perf/scratch")), port: 5176 },
  B: { root, port: 5173 }
};
await mkdir(output, { recursive: true });
const order = [];
for (let round = 0; round < Number(option("rounds", "3")); round++)
  for (const [index, label] of ["P", "S", "S", "P", "S", "B", "B", "S"].entries())
    order.push({ round, index, label, name: `attribution${round}-${index}-${label}` });
const manifest = { startedAt: new Date().toISOString(), order, phase: "running" };
const save = () => writeFile(resolve(output, "sequence.json"), JSON.stringify(manifest, null, 2));
await save();
for (const item of order) {
  for (let check = 0; check < 120; check++) {
    const raw = execFileSync(
      "nvidia-smi",
      ["--query-gpu=temperature.gpu,clocks.gr", "--format=csv,noheader,nounits"],
      { encoding: "utf8", windowsHide: true }
    ).trim();
    await appendFile(
      resolve(output, "cooling.jsonl"),
      JSON.stringify({ at: Date.now(), run: item.name, raw }) + "\n"
    );
    if (Number(raw.split(",")[0]) <= Number(option("cool-c", "79"))) break;
    if (check === 119) throw new Error("Cooling threshold not reached");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const source = sources[item.label];
  console.log("START", item.name, new Date().toISOString());
  const child = spawn(
    process.execPath,
    [
      resolve(root, "validation/tools/dungeon-runtime-analysis.mjs"),
      "--suite",
      "recheck",
      "--static-only",
      "--rounds",
      "1",
      "--frames",
      option("frames", "64"),
      "--window-ms",
      "2000",
      "--warmup",
      "60",
      "--source-root",
      source.root,
      "--url",
      `http://localhost:${source.port}/integrated/dungeon-warkarma-texture-compression/index.html`,
      "--out",
      resolve(output, item.name)
    ],
    { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
  );
  child.stdout.on("data", (data) => {
    process.stdout.write(data);
    void appendFile(resolve(output, item.name + ".log"), data);
  });
  child.stderr.on("data", (data) => {
    process.stderr.write(data);
    void appendFile(resolve(output, item.name + ".log"), data);
  });
  item.code = await new Promise((resolve) => child.on("exit", resolve));
  item.endedAt = new Date().toISOString();
  await save();
  if (item.code !== 0) throw new Error("Diagnostic failed: " + item.name);
}
manifest.phase = "complete";
manifest.endedAt = new Date().toISOString();
await save();
