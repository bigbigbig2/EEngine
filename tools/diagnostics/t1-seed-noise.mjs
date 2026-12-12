#!/usr/bin/env node
// T1 reference self-noise from two independent seeds (refactoring plan V2 §2.2 step 5, A3 / Q8).
//   node tools/diagnostics/t1-seed-noise.mjs <compare-dir seed A> <compare-dir seed B> [--out file.json]
// For every pose present in both comparison runs (compare-renderers.mjs summary.json), loads the two Cycles
// main.combined planes and reports, over pixels finite in both, the per-RGB relative mean absolute difference
// Σ|A−B| / Σ((A+B)/2) and the frame luminance ratio. This is the reference's own noise: engine-vs-Cycles
// differences below it are not resolvable and stay undecided (plan V2 §7.3). Negative control: two runs that
// share a seed or a cache directory are INVALID (not independent samples).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { REPO_ROOT } from "./browser/session.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

export function seedNoise(a, b) {
  if (a.length !== b.length || a.length % 3 !== 0) throw new Error("mismatched RGB planes");
  const n = a.length / 3;
  const difference = [0, 0, 0], midpoint = [0, 0, 0];
  const weights = [0.2126, 0.7152, 0.0722];
  let leftLum = 0, rightLum = 0;
  let valid = 0;
  for (let i = 0; i < n; i++) {
    let ok = true;
    for (let c = 0; c < 3; c++) if (!Number.isFinite(a[i * 3 + c]) || !Number.isFinite(b[i * 3 + c])) ok = false;
    if (!ok) continue;
    valid++;
    for (let channel = 0; channel < 3; channel++) {
      const left = a[i * 3 + channel], right = b[i * 3 + channel];
      difference[channel] += Math.abs(left - right);
      midpoint[channel] += 0.5 * (left + right);
      leftLum += weights[channel] * left;
      rightLum += weights[channel] * right;
    }
  }
  const relMad = difference.map((value, channel) => midpoint[channel] > 0 ? +(value / midpoint[channel]).toExponential(3) : null);
  return { validPixels: valid, relMad, lumRatio: leftLum > 0 ? +(rightLum / leftLum).toFixed(5) : null };
}

function referenceIdentity(cycles) {
  const dir = resolve(cycles.dir);
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  const { camera } = JSON.parse(readFileSync(join(dir, "scene.json"), "utf8"));
  if (!camera?.viewMatrix || !camera.projectionMatrix || camera.width !== meta.width || camera.height !== meta.height) {
    throw new Error("missing camera or mismatched image dimensions");
  }
  if (!Number.isSafeInteger(meta.seed) || meta.seed < 0 || (cycles.options?.seed ?? meta.seed) !== meta.seed) {
    throw new Error("missing or inconsistent seed");
  }
  if (meta.settings && meta.settings.seed !== meta.seed) throw new Error("Blender seed readback mismatch");
  const { seed, renderSeconds, outputs, planes, ...config } = meta;
  if (config.settings) delete config.settings.seed;
  return { dir, seed, plane: planes.main.combined, outputs, identity: { sceneHash: basename(dirname(dir)), camera, config } };
}

function readCombined({ dir, plane, outputs, identity }) {
  const record = outputs?.[plane.file];
  const { width, height } = identity.camera;
  const bytes = readFileSync(join(dir, plane.file));
  if (plane.components !== 3 || bytes.length !== width * height * 3 * 4 || bytes.length !== record?.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== record.sha256) {
    throw new Error("invalid main.combined dimensions or digest");
  }
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

export function compareSeedPair(first, second) {
  try {
    const left = referenceIdentity(first);
    const right = referenceIdentity(second);
    if (left.dir === right.dir || left.seed === right.seed) throw new Error("not independent: same seed or cache");
    if (!isDeepStrictEqual(left.identity, right.identity)) throw new Error("scene, camera or reference settings differ beyond seed");
    const result = seedNoise(readCombined(left), readCombined(right));
    if (!result.validPixels) throw new Error("empty finite pixel intersection");
    const meta = left.identity.config;
    return { status: "PASS", seeds: [left.seed, right.seed], samples: meta.samples, denoise: meta.denoise,
      blender: meta.blenderVersion, tier: meta.tier ?? "legacy", ...result, dirs: [left.dir, right.dir] };
  } catch (error) {
    return { status: "INVALID", reason: error.message };
  }
}

function main() {
  const [dirA, dirB] = process.argv.slice(2);
  const outArg = process.argv.indexOf("--out");
  if (!dirA || !dirB) throw new Error("usage: t1-seed-noise.mjs <compare-dir A> <compare-dir B> [--out file.json]");
  const runs = [resolve(dirA), resolve(dirB)];
  const summaries = runs.map((dir) => JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")));
  const ids = new Set(summaries.flatMap((run) => run.requested ?? run.poses.map((pose) => pose.id)));
  const poses = {};
  for (const id of ids) {
    const rows = summaries.map((run) => run.poses.filter((pose) => pose.id === id));
    if (rows.some((matches) => matches.length > 1)) poses[id] = { status: "INVALID", reason: "duplicate pose" };
    else if (rows.some((matches) => !matches.length)) poses[id] = { status: "UNCOVERED", reason: "missing pose" };
    else if (rows.some(([pose]) => pose.error || !pose.cycles?.dir)) poses[id] = { status: "INVALID", reason: "invalid reference" };
    else poses[id] = compareSeedPair(rows[0][0].cycles, rows[1][0].cycles);
  }
  const status = combine(Object.values(poses).map((pose) => pose.status));
  const summary = { protocol: "eengine-a3-t1-seed-noise-v1", runs, status, poses };
  const out = outArg > 0 ? resolve(process.argv[outArg + 1]) : resolve(REPO_ROOT, ".local/validation", `a3-t1-seed-noise-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  mkdirSync(resolve(out, ".."), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ stage: "done", status, poses, out }));
  process.exitCode = exitCodeFor(status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) main();
