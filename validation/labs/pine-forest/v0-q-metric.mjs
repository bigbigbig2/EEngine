// Q 线画质判定器：同分辨率高相位积分参考，按 A/A 噪声底判候选。
// 用法：v0-q-metric.mjs <A 种子1> <A 种子2> [候选目录...]
// 正式量：整株覆盖能量比、整株覆盖加权亮度比（冻结 0.95–1.05）、σ=1 px 低通后的覆盖 L1 误差 E（≤ K×噪声底）。
// 二值 IoU 只作诊断（≥224 px）。样本布局与 v0-compare.mjs 相同：[coverage, coverage-weighted luma, depth] × ROI²。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const LUMA = [.95, 1.05], K = 3, SIGMA = 1, IOU_MIN_DIAMETER = 224;
const [seedA, seedB, ...candidates] = process.argv.slice(2);
assert(seedA && seedB, "Usage: v0-q-metric.mjs <A seed1> <A seed2> [candidate...]");

async function load(directory) {
  const report = JSON.parse(await readFile(join(directory, "result.json")));
  assert.equal(report.status, "quality-captured", `${directory}: ${report.status}`);
  assert.equal(report.factor ?? 1, 1, `${directory}: Q 线只接受同分辨率采集`);
  const images = new Map();
  for (const image of report.images) {
    const decoded = gunzipSync(await readFile(join(directory, image.file)));
    const width = report.capture.roiPixels;
    assert.equal(decoded.length, width * width * 12);
    const raw = new Float32Array(decoded.buffer, decoded.byteOffset, decoded.length / 4);
    const coverage = new Float32Array(width * width), luma = new Float32Array(width * width);
    for (let i = 0; i < coverage.length; i++) { coverage[i] = raw[i * 3]; luma[i] = raw[i * 3 + 1]; }
    images.set(image.diameterPixels, { width, coverage, luma, invalid: image.nonfinite > 0 || image.missingWinner > 0 });
  }
  // 生产工作头（若采集记录了）：节点队列或 packet 截断说明该采集没有画全，不能当参考、也不能当合格候选。
  const work = report.work;
  const truncated = work ? ["main", "shadow"].some((view) => (work[view]?.traversalDropped ?? 0) > 0 ||
    (work[view]?.packetDroppedTriangles ?? 0) > 0 || (work[view]?.failedStatus ?? 0) > 0) : false;
  return { directory, report, images, truncated };
}

function blur(values, width) {
  const radius = Math.ceil(3 * SIGMA), kernel = [];
  for (let i = -radius; i <= radius; i++) kernel.push(Math.exp(-(i * i) / (2 * SIGMA * SIGMA)));
  const sum = kernel.reduce((a, b) => a + b);
  const pass = (input, horizontal) => {
    const output = new Float32Array(input.length);
    for (let row = 0; row < width; row++) for (let col = 0; col < width; col++) {
      let total = 0;
      for (let k = -radius; k <= radius; k++) {
        const r = horizontal ? row : Math.min(width - 1, Math.max(0, row + k));
        const c = horizontal ? Math.min(width - 1, Math.max(0, col + k)) : col;
        total += input[r * width + c] * kernel[k + radius];
      }
      output[row * width + col] = total / sum;
    }
    return output;
  };
  return pass(pass(values, true), false);
}

function measure(a, b) {
  const { width } = a;
  const fa = blur(a.coverage, width), fb = blur(b.coverage, width);
  let areaA = 0, areaB = 0, lumaA = 0, lumaB = 0, l1 = 0, inter = 0, union = 0;
  for (let i = 0; i < fa.length; i++) {
    areaA += a.coverage[i]; areaB += b.coverage[i]; lumaA += a.luma[i]; lumaB += b.luma[i];
    l1 += Math.abs(fa[i] - fb[i]);
    const ca = a.coverage[i] >= .5, cb = b.coverage[i] >= .5;
    if (ca && cb) inter++;
    if (ca || cb) union++;
  }
  return { energyRatio: areaA > 0 ? areaB / areaA : null, wholeLumaRatio: lumaA > 0 ? lumaB / lumaA : null,
    filteredError: areaA > 0 ? l1 / areaA : null, binaryIouDiagnostic: union ? inter / union : null };
}

const inBand = (v) => v !== null && v >= LUMA[0] && v <= LUMA[1];
const [refA, refB] = [await load(seedA), await load(seedB)];
assert.equal(refA.report.releaseId, refB.report.releaseId, "A/A 必须为同一 Release");
assert.equal(refA.report.shotId, refB.report.shotId, "A/A 必须为同一镜头");
const noise = new Map();
for (const [d, a] of refA.images) {
  const b = refB.images.get(d);
  if (!b) continue;
  const m = measure(a, b);
  noise.set(d, { ...m, referenceTruncated: refA.truncated || refB.truncated,
    aaPass: inBand(m.energyRatio) && inBand(m.wholeLumaRatio) && !a.invalid && !b.invalid && !refA.truncated && !refB.truncated });
}

const results = [];
for (const directory of candidates) {
  const cand = await load(directory);
  assert.equal(cand.report.shotId, refA.report.shotId, `${directory}: 镜头不一致`);
  for (const [d, c] of cand.images) {
    const a = refA.images.get(d), n = noise.get(d);
    if (!a || !n) continue;
    const m = measure(a, c);
    const floor = Math.max(n.filteredError, 1e-4);
    const status = c.invalid || cand.truncated ? "hard-failed" : !n.aaPass ? "judge-not-applicable" :
      inBand(m.energyRatio) && inBand(m.wholeLumaRatio) && m.filteredError <= K * floor ? "passed" : "failed";
    results.push({ candidate: directory, releaseId: cand.report.releaseId, diameterPixels: d, status,
      candidateTruncated: cand.truncated, ...m, errorOverNoise: m.filteredError / floor,
      binaryIouDiagnostic: d >= IOU_MIN_DIAMETER ? m.binaryIouDiagnostic : undefined });
  }
}

console.log(JSON.stringify({ qMetricVersion: 1, gates: { luma: LUMA, energy: LUMA, k: K, sigmaPixels: SIGMA },
  shot: refA.report.shotId, reference: [seedA, seedB],
  noiseFloor: [...noise].map(([d, n]) => ({ diameterPixels: d, ...n })), results }, null, 2));
