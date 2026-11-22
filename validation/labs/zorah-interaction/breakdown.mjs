// Zorah 逐 pass GPU 拆分：读取 ZORAH_PERF_BREAKDOWN=1 生成的 <站点>-gpu-all.json，
// 按 scope 汇总每帧耗时（同一 scope 一帧内多次出现时相加），并汇总 VRAM 采样。
// 用法：node validation/labs/zorah-interaction/breakdown.mjs <运行目录> [vram.csv]

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.argv[2]);
const vramPath = process.argv[3] ? resolve(process.argv[3]) : null;
const percentile = (values, fraction) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
};
const round = (value, digits = 3) => (value === null || value === undefined ? null : Number(value.toFixed(digits)));
const stations = ["initial", "detail", "turn-stop", "walk-stop", "resume", "return"];
const result = { root, stations: [] };

for (const name of stations) {
  const path = resolve(root, `${name}-gpu-all.json`);
  if (!existsSync(path)) continue;
  const doc = JSON.parse(await fs.readFile(path, "utf8"));
  const names = new Map((doc.scopeNames ?? []).map((scope) => [scope.id, scope.name]));
  const perScope = new Map();
  let invalid = 0;
  const frames = doc.frames ?? [];
  for (const frame of frames) {
    const sums = new Map();
    for (const timing of frame.timings ?? []) {
      if (!names.has(timing.scopeId) && names.size) continue;
      if (timing.status !== "available" || !Number.isFinite(timing.durationMs)) {
        invalid++;
        continue;
      }
      sums.set(timing.scopeId, (sums.get(timing.scopeId) ?? 0) + timing.durationMs);
    }
    for (const [scope, ms] of sums) {
      const list = perScope.get(scope) ?? [];
      list.push(ms);
      perScope.set(scope, list);
    }
  }
  const command = perScope.get(227) ?? [];
  const rows = [...perScope]
    .filter(([scope]) => scope !== 227)
    .map(([scope, values]) => ({
      scope,
      name: names.get(scope) ?? String(scope),
      frames: values.length,
      p50: round(percentile(values, 0.5)),
      p95: round(percentile(values, 0.95)),
      mean: round(values.reduce((a, b) => a + b, 0) / frames.length)
    }))
    .sort((a, b) => b.mean - a.mean);
  result.stations.push({
    name,
    state: doc.capture?.state,
    reasons: doc.capture?.reasons,
    frames: frames.length,
    invalidTimings: invalid,
    commandSpanAllScopes: { p50: round(percentile(command, 0.5)), p95: round(percentile(command, 0.95)) },
    sumOfScopeMeans: round(rows.reduce((a, b) => a + b.mean, 0)),
    scopes: rows
  });
}

if (vramPath && existsSync(vramPath)) {
  const lines = (await fs.readFile(vramPath, "utf8")).trim().split(/\r?\n/).slice(1);
  const samples = lines.map((line) => line.split(",").map((cell) => cell.trim()));
  const used = samples.map((cells) => Number(cells[1])).filter(Number.isFinite);
  const util = samples.map((cells) => Number(cells[2])).filter(Number.isFinite);
  result.vram = {
    samples: used.length,
    usedMiB: { min: Math.min(...used), p50: percentile(used, 0.5), max: Math.max(...used) },
    gpuUtilPercent: { p50: percentile(util, 0.5), max: Math.max(...util) },
    note: "nvidia-smi whole-device memory.used, includes desktop and other processes"
  };
}

await fs.writeFile(resolve(root, "breakdown.json"), JSON.stringify(result, null, 2));
for (const station of result.stations) {
  console.log(
    `\n== ${station.name}  frames ${station.frames}  state ${station.state}  command(all scopes) P50 ${station.commandSpanAllScopes.p50} ms  sum of scope means ${station.sumOfScopeMeans} ms  invalid ${station.invalidTimings}`
  );
  for (const row of station.scopes.slice(0, 18)) {
    console.log(`  ${String(row.scope).padStart(4)} ${row.name.padEnd(46).slice(0, 46)} mean ${String(row.mean).padStart(7)}  p50 ${String(row.p50).padStart(7)}  p95 ${String(row.p95).padStart(7)}`);
  }
}
if (result.vram) console.log("\nVRAM", JSON.stringify(result.vram));
