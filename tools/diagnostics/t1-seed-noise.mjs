#!/usr/bin/env node
// T1 reference self-noise from two independent seeds (refactoring plan V2 §2.2 step 5, A3 / Q8).
//   node tools/diagnostics/t1-seed-noise.mjs <compare-dir seed A> <compare-dir seed B> [--out file.json]
// For every pose present in both comparison runs (compare-renderers.mjs summary.json), loads the two Cycles
// main.combined planes and reports, over pixels finite in both, the per-RGB relative mean absolute difference
// Σ|A−B| / Σ((A+B)/2) and the frame luminance ratio. This is the reference's own noise: engine-vs-Cycles
// differences below it are not resolvable and stay undecided (plan V2 §7.3). Negative control: two runs that
// share a seed or a cache directory are INVALID (not independent samples).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "./browser/session.mjs";
import { loadT1 } from "./oracles/t1-cycles/index.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const [dirA, dirB] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const outArg = process.argv.indexOf("--out");
if (!dirA || !dirB) throw new Error("usage: t1-seed-noise.mjs <compare-dir A> <compare-dir B> [--out file.json]");

export function seedNoise(a, b) {
  const n = Math.min(a.length, b.length) / 3;
  const d = [0, 0, 0], m = [0, 0, 0];
  let valid = 0;
  for (let i = 0; i < n; i++) {
    let ok = true;
    for (let c = 0; c < 3; c++) if (!Number.isFinite(a[i * 3 + c]) || !Number.isFinite(b[i * 3 + c])) ok = false;
    if (!ok) continue;
    valid++;
    for (let c = 0; c < 3; c++) { d[c] += Math.abs(a[i * 3 + c] - b[i * 3 + c]); m[c] += 0.5 * (a[i * 3 + c] + b[i * 3 + c]); }
  }
  return { validPixels: valid, relMad: d.map((v, c) => (m[c] > 0 ? +(v / m[c]).toExponential(3) : null)) };
}

const load = (dir) => JSON.parse(readFileSync(join(resolve(dir), "summary.json"), "utf8"));
const sA = load(dirA), sB = load(dirB);
const byId = (s) => Object.fromEntries((s.poses ?? []).filter((p) => !p.error && p.cycles?.dir).map((p) => [p.id, p]));
const pa = byId(sA), pb = byId(sB);
const ids = [...new Set([...(sA.requested ?? Object.keys(pa)), ...(sB.requested ?? Object.keys(pb))])];
const poses = {};
for (const id of ids) {
  if (!pa[id] || !pb[id]) { poses[id] = { status: "UNCOVERED", reason: `missing in ${!pa[id] ? "A" : "B"}` }; continue; }
  const A = loadT1(pa[id].cycles.dir), B = loadT1(pb[id].cycles.dir);
  const seeds = [A.meta.seed ?? 0, B.meta.seed ?? 0];
  if (pa[id].cycles.dir === pb[id].cycles.dir || seeds[0] === seeds[1]) { poses[id] = { status: "INVALID", reason: `not independent (seeds ${seeds.join("/")}, same cache ${pa[id].cycles.dir === pb[id].cycles.dir})` }; continue; }
  const sum = (x) => { let s = 0; for (let i = 0; i < x.length; i += 3) { const l = 0.2126 * x[i] + 0.7152 * x[i + 1] + 0.0722 * x[i + 2]; if (Number.isFinite(l)) s += l; } return s; };
  const r = seedNoise(A.main.combined, B.main.combined);
  poses[id] = { status: "PASS", seeds, samples: A.meta.samples, denoise: A.meta.denoise, blender: A.meta.blenderVersion, ...r, lumRatio: +(sum(B.main.combined) / sum(A.main.combined)).toFixed(5), dirs: [pa[id].cycles.dir, pb[id].cycles.dir] };
}
const status = combine(Object.values(poses).map((p) => p.status));
const summary = { protocol: "eengine-a3-t1-seed-noise-v1", runs: [resolve(dirA), resolve(dirB)], status, poses };
const out = outArg > 0 ? resolve(process.argv[outArg + 1]) : resolve(REPO_ROOT, ".local/validation", `a3-t1-seed-noise-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
mkdirSync(resolve(out, ".."), { recursive: true });
writeFileSync(out, JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ stage: "done", status, poses, out }));
process.exitCode = exitCodeFor(status);
