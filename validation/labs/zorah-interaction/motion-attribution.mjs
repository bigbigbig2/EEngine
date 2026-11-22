// Zorah motion attribution (review 10.16 T1 + T5): which work makes motion frames slow.
//
//   node validation/labs/zorah-interaction/motion-attribution.mjs <new output dir> [origin] [assets-origin]
//
// One load. The same scripted, time-based camera paths ("walk", "turn") run under four
// variants, each from the settled overview viewpoint:
//   normal-1   streaming as shipped (cold for this path)
//   no-stream  no new reads and no staging: GPU and CPU cost of the frame alone
//   no-upload  pages are still read and decoded, but never staged or published
//   normal-2   streaming again (warm: the path was already visited)
// Each run: a probe window over the first part of the path, then an all-scope GPU
// capture while the path continues. Comparing variants separates the frame itself,
// read/decode work, and upload + publication. Headed; keep the machine idle.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { log, openZorah } from "./zorah-harness.mjs";

const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5177";
const assets = process.argv[4] ?? "";
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
await fs.mkdir(output, { recursive: true });
const PROBE_MS = Number(process.env.MOTION_PROBE_MS ?? 6000);
const VARIANTS = (process.env.MOTION_VARIANTS ?? "normal-1,no-stream,no-upload,normal-2").split(",");
const PATHS = (process.env.MOTION_PATHS ?? "walk,turn").split(",");

const zorah = await openZorah({ origin, assets, output });
const result = { origin, assets, probeMs: PROBE_MS, firstFrameSeconds: zorah.firstFrameSeconds, runs: {} };
const save = () => fs.writeFile(resolve(output, "summary.json"), JSON.stringify(result, null, 1));
try {
  result.load = await zorah.settle("load", 300000);
  result.load.totalSeconds = (Date.now() - zorah.loadStart) / 1000;
  log("loaded", JSON.stringify(result.load));
  for (const variant of VARIANTS) {
    for (const path of PATHS) {
      const name = `${path}-${variant}`;
      await zorah.freeze("none");
      await zorah.viewpoint("overview");
      const settled = await zorah.settle(`${name} start`, 60000);
      await zorah.freeze(variant.startsWith("normal") ? "none" : variant);
      log("run", name);
      await zorah.setPath(path);
      await zorah.page.waitForTimeout(500);
      const probe = await zorah.probeWindow(PROBE_MS);
      const gpu = await zorah.capture(name);
      await zorah.setPath(null);
      await zorah.freeze("none");
      result.runs[name] = { path, variant, startSettled: settled, ...probe, gpu };
      await save();
    }
  }
  await zorah.viewpoint("overview");
  result.totalSeconds = (Date.now() - zorah.loadStart) / 1000;
  await save();
  const text = report(result);
  await fs.writeFile(resolve(output, "report.md"), text);
  console.log(text);
} finally {
  await zorah.freeze("none").catch(() => undefined);
  await zorah.close();
}

function report(result) {
  const lines = [
    "# Zorah motion attribution",
    "",
    `origin ${result.origin}${result.assets ? `, assets ${result.assets}` : ""}; probe ${result.probeMs / 1000} s; total ${Math.round(result.totalSeconds)} s; load settled ${result.load?.settled} in ${result.load?.totalSeconds?.toFixed(1)} s.`,
    "",
    "| run | FPS | frame interval p50/p90 | GPU completion interval p50 | GPU span p50 (capture) | completion − span | render() CPU p50/p95 | non-submitting | uploaded MiB | ranges | writeBuffer MiB | envelope rebuilds/s | envelope proofs done | packet calls |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const [name, r] of Object.entries(result.runs)) {
    const span = r.gpu?.gpuSpanP50;
    const completion = r.gpu?.cadence?.completionIntervalP50;
    lines.push(
      `| ${name} | ${r.fps} | ${r.frameIntervalMs.p50}/${r.frameIntervalMs.p90} | ${r.gpuCompletionIntervalMs.p50} | ${span ?? "—"} | ${span != null && completion != null ? Math.round((completion - span) * 100) / 100 : "—"} | ${r.renderCpuMs.p50}/${r.renderCpuMs.p95} | ${r.nonSubmittingCalls} | ${r.streaming.uploadedMiB} | ${r.streaming.httpRangesDelta ?? "—"} | ${r.queueWrites.MiB} | ${r.envelope?.rebuildsPerSecond ?? "—"} | ${r.envelope?.envelopeProofsCompleted ?? "—"} | ${r.gpu?.rows.find((row) => row.id === 249)?.calls ?? "—"} |`,
    );
  }
  for (const [name, r] of Object.entries(result.runs)) {
    if (!r.gpu) continue;
    lines.push(
      "",
      `## ${name}`,
      "",
      `GPU span p50 ${r.gpu.gpuSpanP50}; capture cadence ${JSON.stringify(r.gpu.cadence)}`,
      "",
    );
    lines.push(
      "| id | domain | scope | p50 | p90 | calls | near-empty |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const row of r.gpu.rows.filter((x) => x.mean >= 0.03 && x.id !== 227)) {
      lines.push(
        `| ${row.id} | ${row.domain} | ${row.name} | ${row.p50} | ${row.p90} | ${row.calls} | ${row.small} |`,
      );
    }
  }
  return lines.join("\n") + "\n";
}
