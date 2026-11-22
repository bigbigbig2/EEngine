// Compare run.mjs outputs. The first directory supplies the reference image
// (its smallest SSE); every run, including the first, is compared against it.
// Usage: node validation/labs/geometry-error-profile/compare.mjs <reference run> <run> [<run> ...]
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodePng, LINEAR } from "../gi-visual/png.mjs";

const dirs = process.argv.slice(2).map((dir) => resolve(dir));
if (dirs.length < 2) throw new Error("Usage: compare.mjs <reference run> <run> [<run> ...]");
const load = async (dir) => ({
  dir,
  identity: JSON.parse(await readFile(resolve(dir, "identity.json"), "utf8")),
  rows: JSON.parse(await readFile(resolve(dir, "results.json"), "utf8"))
});
const runs = await Promise.all(dirs.map(load));
const reference = runs[0];
const referenceSse = Math.min(...reference.rows.filter((r) => !r.level).map((r) => r.sse));
const images = new Map();
const image = async (dir, name) => {
  const key = resolve(dir, name);
  if (!images.has(key)) images.set(key, decodePng(await readFile(key)));
  return images.get(key);
};
function difference(a, b) {
  if (a.width !== b.width || a.height !== b.height) throw new Error("Image sizes differ");
  let squared = 0,
    linear = 0,
    linearSum = 0,
    over16 = 0;
  const pixels = a.width * a.height;
  for (let pixel = 0; pixel < pixels; pixel++) {
    let worst = 0;
    for (let channel = 0; channel < 3; channel++) {
      const i = pixel * 3 + channel,
        d = a.rgb[i] - b.rgb[i];
      squared += d * d;
      linear += Math.abs(LINEAR[a.rgb[i]] - LINEAR[b.rgb[i]]);
      linearSum += LINEAR[a.rgb[i]];
      worst = Math.max(worst, Math.abs(d));
    }
    if (worst > 16) over16++;
  }
  const mse = squared / (pixels * 3);
  return {
    psnrDb: mse === 0 ? Infinity : Number((10 * Math.log10((255 * 255) / mse)).toFixed(2)),
    relativeError: Number((linear / Math.max(linearSum, 1e-9)).toFixed(5)),
    over16: Number((over16 / pixels).toFixed(5))
  };
}
const label = (run) => run.dir.split(/[\\/]/).at(-1);
const views = [...new Set(reference.rows.filter((r) => !r.level).map((r) => r.view))];
const ssesOf = (run) =>
  [...new Set(run.rows.filter((r) => !r.level).map((r) => r.sse))].sort((a, b) => b - a);
const report = { reference: { run: label(reference), sse: referenceSse }, runs: [] };
for (const run of runs) {
  if (
    run.identity.placements !== reference.identity.placements ||
    run.identity.sourceTriangles !== reference.identity.sourceTriangles
  )
    throw new Error(`${label(run)} has different scene content`);
  for (const sse of ssesOf(run)) {
    const perView = [];
    for (const view of views) {
      const row = run.rows.find((r) => !r.level && r.view === view && r.sse === sse);
      const ref = reference.rows.find((r) => !r.level && r.view === view && r.sse === referenceSse);
      if (!row || !ref) continue;
      const diff =
        row === ref
          ? { psnrDb: Infinity, relativeError: 0, over16: 0 }
          : difference(await image(reference.dir, ref.image), await image(run.dir, row.image));
      perView.push({
        view,
        triangles: row.work?.emittedTriangles ?? null,
        selectedTriangles: row.work?.selectedTriangles ?? null,
        clusters: row.work?.selectedClusters ?? null,
        settleSeconds: row.settleSeconds,
        gpuMs: row.gpuMs ?? null,
        ...diff
      });
    }
    const level = run.rows.find((r) => r.level && r.sse === sse);
    const sum = (key) => perView.reduce((total, v) => total + (v[key] ?? 0), 0);
    const finite = perView.filter((v) => Number.isFinite(v.psnrDb));
    report.runs.push({
      run: label(run),
      sse,
      triangles: sum("triangles"),
      clusters: sum("clusters"),
      residentPages: level?.residentPages ?? null,
      residentMiB: level ? Number((level.residentBytes / 2 ** 20).toFixed(1)) : null,
      settleSeconds: Number(sum("settleSeconds").toFixed(1)),
      minPsnrDb: finite.length ? Math.min(...finite.map((v) => v.psnrDb)) : Infinity,
      meanRelativeError: Number(
        (perView.reduce((t, v) => t + v.relativeError, 0) / Math.max(1, perView.length)).toFixed(5)
      ),
      maxOver16: Math.max(...perView.map((v) => v.over16)),
      perView
    });
  }
}
console.log("reference", report.reference.run, "SSE", referenceSse);
console.log(
  "run".padEnd(22),
  "SSE".padStart(5),
  "triangles".padStart(12),
  "clusters".padStart(9),
  "pages".padStart(7),
  "MiB".padStart(8),
  "minPSNR".padStart(8),
  "relErr".padStart(8),
  "over16".padStart(8)
);
for (const r of report.runs)
  console.log(
    r.run.padEnd(22),
    String(r.sse).padStart(5),
    String(r.triangles).padStart(12),
    String(r.clusters).padStart(9),
    String(r.residentPages).padStart(7),
    String(r.residentMiB).padStart(8),
    String(r.minPsnrDb).padStart(8),
    String(r.meanRelativeError).padStart(8),
    String(r.maxOver16).padStart(8)
  );
console.log(JSON.stringify(report));
