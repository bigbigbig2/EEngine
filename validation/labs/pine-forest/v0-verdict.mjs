// V0 统一判定汇总：逐项区分 passed / hard-failed / untested / blocked / not-applicable。
// 只读已有比较输出；诊断结果只用于参考可信域与归因，不签发候选资格。冻结门值见工作线集中验收矩阵。
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const [root] = process.argv.slice(2);
assert(root, "Usage: v0-verdict.mjs <vegetation-v0-recovery root>");
const AXIAL = .92, LUMA = [.95, 1.05];
const json = async (path) => JSON.parse(await readFile(join(root, path), "utf8"));
const inLuma = (value) => value !== null && value >= LUMA[0] && value <= LUMA[1];
const items = [];
const item = (id, status, detail) => items.push({ id, status, ...detail });

// 1. 生产基线：卡外共享路径。
const dense = await json("integrated-reference-20261126/dense-attribution.json");
assert.equal(dense.timingEligible, false);
const blocked = [dense.original, dense.capacity].map((run) => ({ mode: run.mode,
  traversalOverCapacity: Math.max(run.mainPeakRequestedWave, run.shadowRequestedWave) > run.traversedNodeCapacityLimit,
  convergenceBehind: run.lastSampleFrame < run.minimumFrame, vsmPending: run.vsmPending, texturesFull: run.texturesFull }));
item("production-baseline", "blocked", { owner: "shared view geometry / streaming convergence / VSM", runs: blocked });

// 2. 参考可信域（诊断）：A/A 在每个光向、尺寸同时满足轴向与整株亮度。
const integrated = join("integrated-reference-20261126");
const names = new Set(await readdir(join(root, integrated)));
const trusted = new Map();
for (const light of ["front", "back", "top"]) {
  for (const file of [`${light}-A.json`, `${light}-256-A.json`]) {
    if (!names.has(file)) continue;
    for (const s of (await json(join(integrated, file))).samples) {
      const ok = (s.axialSpanDiagnostic?.iou ?? 0) >= AXIAL && inLuma(s.wholeSpecimenLumaRatio) && inLuma(s.commonLumaRatio);
      const key = `${light}/${s.diameterPixels}`;
      trusted.set(key, (trusted.get(key) ?? false) || ok);
    }
  }
}
const domain = [...trusted].map(([key, ok]) => ({ key, diagnosticTrusted: ok }));
item("reference-calibration", "untested", { reason: "formal independent 8-phase 2x A/A not calibrated; integrated A/A is diagnostic only",
  pineDiagnosticDomain: domain });

// 3. 候选画质：正式 2x 矩阵上 A/A 未校准 → 不能放行；在参考可信诊断域内的稳定反例记 hard-failed（仅覆盖已测范围）。
const matrix = new Set(await readdir(join(root, "quality-matrix")));
const candidates = [];
for (const specimen of ["pine", "broadleaf"]) for (const light of ["front", "back", "top"]) {
  const aFile = `2x-specimen-${specimen}-${light}-A.json`;
  if (!matrix.has(aFile)) continue;
  const aa = new Map((await json(join("quality-matrix", aFile))).samples.map((s) => [s.diameterPixels, s]));
  for (const candidate of ["B50", "C50", "B25", "C25"]) {
    const file = `2x-specimen-${specimen}-${light}-${candidate}.json`;
    if (!matrix.has(file)) continue;
    const same = matrix.has(`1x-specimen-${specimen}-${light}-${candidate}.json`) ?
      new Map((await json(join("quality-matrix", `1x-specimen-${specimen}-${light}-${candidate}.json`))).samples.map((s) => [s.diameterPixels, s])) : new Map();
    for (const s of (await json(join("quality-matrix", file))).samples) {
      const a = aa.get(s.diameterPixels);
      const aOk = inLuma(a?.wholeSpecimenLumaRatio ?? null) && inLuma(a?.commonLumaRatio ?? null);
      const sameLuma = same.get(s.diameterPixels)?.wholeSpecimenLumaRatio ?? null;
      // 亮度反例：A 正控制整株亮度合格，候选在独立参考与同分辨率都越界 → 可复现硬反例。
      const lumaFail = aOk && !inLuma(s.wholeSpecimenLumaRatio) && sameLuma !== null && !inLuma(sameLuma);
      candidates.push({ specimen, light, candidate, diameterPixels: s.diameterPixels,
        // 整株亮度作为正式汇总口径尚待确认（工作线「待定口径先校准再确认」），只记反例候选，不判硬失败。
        status: s.status === "invalid" ? "hard-failed" : lumaFail ? "counterexample-pending-metric" : "untested",
        reason: s.status === "invalid" ? "invalid capture" : lumaFail ? "whole-specimen luma outside frozen band, reproduced at 1x" :
          "reference not calibrated", wholeLuma: s.wholeSpecimenLumaRatio, sameResolutionWholeLuma: sameLuma, aWholeLuma: a?.wholeSpecimenLumaRatio ?? null });
    }
  }
}
item("candidate-quality", candidates.some((c) => c.status === "hard-failed") ? "hard-failed" : "untested",
  { scope: "counterexamples cover only listed samples", hardFailed: candidates.filter((c) => c.status === "hard-failed"),
    counterexamples: candidates.filter((c) => c.status === "counterexample-pending-metric"),
    untestedCount: candidates.filter((c) => c.status === "untested").length });

// 4. 组合判例：硬失败（无主深度/接收面空洞/非有限）直接判；阴影形状与同档时域口径待校准。
const composite = [];
for (const file of (await readdir(root)).filter((n) => /^compare2?-composite-.*\.json$/.test(n))) {
  const r = await json(file);
  const hard = r.samples.filter((s) => s.invalid || s.receiverHole > 0);
  // 期望赢家：每个像素要么植株、要么接收面胜出；混合无主像素与 A 自身相比不得新增。
  const ownerless = r.samples.reduce((n, s) => n + Math.max(0, (s.mixedOwnerB ?? 0) - (s.mixedOwnerA ?? 0)), 0);
  const notReady = r.samples.filter((s) => s.vsmValid?.includes(false) || s.historyValid?.includes(false)).length;
  composite.push({ file, status: hard.length ? "hard-failed" : "untested", hardSamples: hard.length,
    expectedWinner: { extraOwnerlessPixels: ownerless, samplesNotReady: notReady },
    reason: hard.length ? "invalid winner/depth or receiver hole" : "shadow-shape and temporal quality metric not yet confirmed" });
}
item("composite", composite.some((c) => c.status === "hard-failed") ? "hard-failed" : "untested", { cases: composite });

// 5. Q 线判定器（2026-11-26 批准口径）：每档 A/A 合格且至少一个已知负例被判失败 → 判定器适用。
const qDir = "q-line-20261126";
const qCells = [];
if ((await readdir(root)).includes(qDir)) {
  for (const file of (await readdir(join(root, qDir))).filter((n) => n.endsWith("-q.json"))) {
    const q = await json(join(qDir, file));
    for (const n of q.noiseFloor) {
      const rows = q.results.filter((r) => r.diameterPixels === n.diameterPixels);
      const negatives = rows.filter((r) => /B25|broadleaf-back-B50/.test(r.candidate));
      const caught = negatives.some((r) => r.status === "failed");
      qCells.push({ file, diameterPixels: n.diameterPixels, aaPass: n.aaPass, negativeCaught: caught,
        judge: n.aaPass && caught ? "applicable" : n.aaPass && !negatives.length ? "no-negative" : "not-applicable",
        candidates: rows.filter((r) => !negatives.includes(r)).map((r) => ({ candidate: r.candidate.split(/[\\/]/).pop(), status: r.status })) });
    }
  }
}
item("q-judge", qCells.length ? "passed" : "untested", { scope: "only listed cells; not-applicable cells issue no candidate verdict", cells: qCells });

// 6. 净收益与冷启动：双门未过。
item("takeover-timing", "blocked", { reason: "requires both quality gate and production baseline" });
item("cold-start-peak", "blocked", { reason: "requires settled production baseline" });
item("directional-proxy", "not-applicable", { reason: "trigger requires calibrated geometry comparison showing B/C has no useful domain" });

const exit = items.find((i) => i.id === "production-baseline").status === "blocked" ||
  items.find((i) => i.id === "reference-calibration").status !== "passed" ? "not-closed" : "pending";
console.log(JSON.stringify({ verdictVersion: 1, root, frozenGates: { axialIou: AXIAL, luma: LUMA }, exit, items }, null, 2));
