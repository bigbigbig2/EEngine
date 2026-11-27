// Q 线画质判定器 v2：同分辨率高相位积分参考，形状容差锚定生产 LOD（V0b，2026-11-27 用户批准）。
// 用法：v0-q-metric.mjs <A 种子1> <A 种子2> --anchor <A@细 SSE> <A@生产 SSE> [--negative <目录>]... [候选目录...]
//   参考 A 种子1/2 = 与候选同一采集条件（生产 SSE、同相位数）的全细节 A；候选与负例都对它比较。
// 正式量：
//   能量比、整株覆盖加权亮度比：冻结 0.95–1.05（未改）。
//   形状：σ ∈ {1, 2, 4} px 低通覆盖 L1 误差 E_σ，须全部满足 E_σ ≤ max(3·N_σ, E_lod,σ)。
//     N_σ = 参考 A/A 的 E_σ（噪声底）；E_lod,σ = 同镜头同尺寸下生产 SSE 对细 SSE 的 E_σ，即候选相对生产 A
//     允许的偏离不超过生产 A 自身相对更细一档 LOD 的偏离（引擎自己接受的 LOD 误差）。
// 判定器适用（每档）：A/A 能量/亮度在带内且无截断；锚点能量/亮度在带内（锚点本身不合格的档不签发）；
//   每个 --negative 都被判失败（区分力）。不适用的档候选记 judge-not-applicable。
// 二值 IoU 只作诊断（≥224 px）。样本布局（v0-capture.mjs 积分采集）：[coverage, coverage-weighted luma, depth] × ROI²。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const BAND = [.95, 1.05], K = 3, SIGMAS = [1, 2, 4], IOU_MIN_DIAMETER = 224;

function parseArgs(argv) {
  const positional = [], negatives = [];
  let anchor;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--anchor") { anchor = [argv[++i], argv[++i]]; continue; }
    if (argv[i] === "--negative") { negatives.push(argv[++i]); continue; }
    positional.push(argv[i]);
  }
  const [seedA, seedB, ...candidates] = positional;
  assert(seedA && seedB && anchor?.[0] && anchor?.[1],
    "Usage: v0-q-metric.mjs <A seed1> <A seed2> --anchor <fine SSE> <production SSE> [--negative dir]... [candidate...]");
  return { seedA, seedB, anchor, negatives, candidates };
}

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
  // 生产工作头：节点队列或 packet 截断说明该采集没有画全，不能当参考、锚点，也不能当合格候选。
  const work = report.work;
  const truncated = work ? ["main", "shadow"].some((view) => (work[view]?.traversalDropped ?? 0) > 0 ||
    (work[view]?.packetDroppedTriangles ?? 0) > 0 || (work[view]?.failedStatus ?? 0) > 0) : false;
  return { directory, report, images, truncated };
}

function blur(values, width, sigma) {
  const radius = Math.ceil(3 * sigma), kernel = [];
  for (let i = -radius; i <= radius; i++) kernel.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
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

const cache = new WeakMap();
function blurred(image, sigma) {
  let entry = cache.get(image);
  if (!entry) cache.set(image, entry = new Map());
  if (!entry.has(sigma)) entry.set(sigma, blur(image.coverage, image.width, sigma));
  return entry.get(sigma);
}

function measure(a, b) {
  let areaA = 0, areaB = 0, lumaA = 0, lumaB = 0, inter = 0, union = 0;
  for (let i = 0; i < a.coverage.length; i++) {
    areaA += a.coverage[i]; areaB += b.coverage[i]; lumaA += a.luma[i]; lumaB += b.luma[i];
    const ca = a.coverage[i] >= .5, cb = b.coverage[i] >= .5;
    if (ca && cb) inter++;
    if (ca || cb) union++;
  }
  const error = {};
  for (const sigma of SIGMAS) {
    const fa = blurred(a, sigma), fb = blurred(b, sigma);
    let l1 = 0;
    for (let i = 0; i < fa.length; i++) l1 += Math.abs(fa[i] - fb[i]);
    error[sigma] = areaA > 0 ? l1 / areaA : null;
  }
  return { energyRatio: areaA > 0 ? areaB / areaA : null, wholeLumaRatio: lumaA > 0 ? lumaB / lumaA : null,
    filteredError: error, binaryIouDiagnostic: union ? inter / union : null };
}

const inBand = (v) => v !== null && v >= BAND[0] && v <= BAND[1];
const bandsPass = (m) => inBand(m.energyRatio) && inBand(m.wholeLumaRatio);

const args = parseArgs(process.argv.slice(2));
const [refA, refB, fine, lod] = await Promise.all([load(args.seedA), load(args.seedB), load(args.anchor[0]), load(args.anchor[1])]);
assert.equal(refA.report.releaseId, refB.report.releaseId, "A/A 必须为同一 Release");
assert.equal(fine.report.releaseId, lod.report.releaseId, "锚点两端必须为同一 Release");
for (const x of [refB, fine, lod]) assert.equal(x.report.shotId, refA.report.shotId, `${x.directory}: 镜头不一致`);
const negatives = await Promise.all(args.negatives.map(load));
for (const n of negatives) assert.equal(n.report.shotId, refA.report.shotId, `${n.directory}: 镜头不一致`);

// 每档门限：gate_σ = max(3·N_σ, E_lod,σ)。
function shapePass(m, gate) {
  return SIGMAS.every((sigma) => m.filteredError[sigma] !== null && m.filteredError[sigma] <= gate[sigma]);
}
const judges = new Map();
for (const [d, a] of refA.images) {
  const b = refB.images.get(d), f = fine.images.get(d), l = lod.images.get(d);
  if (!b || !f || !l) continue;
  const noise = measure(a, b), anchor = measure(f, l);
  const gate = Object.fromEntries(SIGMAS.map((sigma) =>
    [sigma, Math.max(K * Math.max(noise.filteredError[sigma] ?? 0, 1e-4), anchor.filteredError[sigma] ?? 0)]));
  const aaPass = bandsPass(noise) && !a.invalid && !b.invalid && !refA.truncated && !refB.truncated;
  const anchorPass = bandsPass(anchor) && !f.invalid && !l.invalid && !fine.truncated && !lod.truncated;
  const negativeResults = negatives.map((n) => {
    const image = n.images.get(d);
    if (!image) return { negative: n.directory, caught: null };
    const m = measure(a, image);
    return { negative: n.directory, caught: image.invalid || n.truncated || !bandsPass(m) || !shapePass(m, gate),
      energyRatio: m.energyRatio, wholeLumaRatio: m.wholeLumaRatio, filteredError: m.filteredError };
  });
  const negativesCaught = negativeResults.every((r) => r.caught !== false);
  judges.set(d, { diameterPixels: d, gate, noise, anchor, aaPass, anchorPass, negatives: negativeResults,
    applicable: aaPass && anchorPass && negativesCaught });
}

const results = [];
for (const directory of args.candidates) {
  const cand = await load(directory);
  assert.equal(cand.report.shotId, refA.report.shotId, `${directory}: 镜头不一致`);
  for (const [d, c] of cand.images) {
    const a = refA.images.get(d), judge = judges.get(d);
    if (!a || !judge) continue;
    const m = measure(a, c);
    const status = c.invalid || cand.truncated ? "hard-failed" : !judge.applicable ? "judge-not-applicable" :
      bandsPass(m) && shapePass(m, judge.gate) ? "passed" : "failed";
    results.push({ candidate: directory, releaseId: cand.report.releaseId, diameterPixels: d, status,
      candidateTruncated: cand.truncated, energyRatio: m.energyRatio, wholeLumaRatio: m.wholeLumaRatio,
      filteredError: m.filteredError,
      errorOverGate: Object.fromEntries(SIGMAS.map((sigma) => [sigma, m.filteredError[sigma] / judge.gate[sigma]])),
      binaryIouDiagnostic: d >= IOU_MIN_DIAMETER ? m.binaryIouDiagnostic : undefined });
  }
}

console.log(JSON.stringify({ qMetricVersion: 2,
  gates: { energy: BAND, luma: BAND, k: K, sigmasPixels: SIGMAS, shape: "E_sigma <= max(k*N_sigma, E_lod_sigma) for every sigma" },
  shot: refA.report.shotId, reference: [args.seedA, args.seedB], anchor: args.anchor, negatives: args.negatives,
  judges: [...judges.values()], results }, null, 2));
