// Zorah runtime frame budget: one load, about 3 minutes, where frame time goes per phase.
//
//   node validation/labs/zorah-interaction/frame-budget.mjs <new output dir> [origin] [assets-origin]
//
// Phases: static overview → turn → walk → walk with 3 frames in flight → cut to the detail
// viewpoint (load spike) → static detail. Turn and walk use the scripted, time-based camera
// paths of zorah-harness.mjs, so these phases are comparable across runs and versions.
// Each phase opens a probe window first, then (static and motion phases) one all-scope GPU
// capture; timestamps cost GPU time, so the two never overlap.
// Output: summary.json, report.md and capture-*.json. Headed; keep the machine idle and the
// browser window unobscured.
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
const PROBE_MS = Number(process.env.FRAME_BUDGET_PROBE_MS ?? 6000);

const zorah = await openZorah({ origin, assets, output });
const result = { origin, assets, probeMs: PROBE_MS, input: "scripted camera paths", phases: {} };
const save = () => fs.writeFile(resolve(output, "summary.json"), JSON.stringify(result, null, 1));
const phase = async (name, run) => {
  log("phase", name);
  result.phases[name] = await run();
  await save();
};
try {
  result.load = { firstFrameSeconds: zorah.firstFrameSeconds, ...(await zorah.settle("load", 300000)) };
  result.load.totalSeconds = (Date.now() - zorah.loadStart) / 1000;
  log("loaded", JSON.stringify(result.load));
  await zorah.page.waitForTimeout(2000);

  await phase("static-overview", async () => ({
    ...(await zorah.probeWindow(PROBE_MS)),
    gpu: await zorah.capture("static-overview"),
  }));
  for (const path of ["turn", "walk"]) {
    await zorah.viewpoint("overview");
    await zorah.settle(`before ${path}`, 60000);
    await phase(path, async () => {
      await zorah.setPath(path);
      await zorah.page.waitForTimeout(500);
      const probe = await zorah.probeWindow(PROBE_MS);
      const gpu = await zorah.capture(path);
      await zorah.setPath(null);
      return { ...probe, gpu };
    });
  }
  await zorah.viewpoint("overview");
  await zorah.settle("before walk-3-in-flight", 60000);
  await phase("walk-3-in-flight", async () => {
    const previous = await zorah.setAdmission("throughput");
    await zorah.setPath("walk");
    await zorah.page.waitForTimeout(500);
    const probe = await zorah.probeWindow(PROBE_MS);
    await zorah.setPath(null);
    await zorah.setAdmission(previous);
    return { ...probe, admission: "throughput (3)", restored: previous };
  });
  await zorah.viewpoint("overview");
  await zorah.settle("before cut", 60000);
  await phase("cut-to-detail", async () => {
    await zorah.viewpoint("detail");
    return zorah.probeWindow(PROBE_MS + 2000);
  });
  await phase("static-detail", async () => {
    const settled = await zorah.settle("detail", 90000);
    return { settled, ...(await zorah.probeWindow(PROBE_MS)), gpu: await zorah.capture("static-detail") };
  });
  result.totalSeconds = (Date.now() - zorah.loadStart) / 1000;
  await save();
  const text = report(result);
  await fs.writeFile(resolve(output, "report.md"), text);
  console.log(text);
} finally {
  await zorah.close();
}

function report(result) {
  const lines = [
    "# Zorah runtime frame budget",
    "",
    `origin ${result.origin}${result.assets ? `, assets ${result.assets}` : ""}; ${result.input}; probe ${result.probeMs / 1000} s; total ${Math.round(result.totalSeconds)} s.`,
    "",
    `Load: first frame ${result.load?.firstFrameSeconds?.toFixed(1)} s, settled ${result.load?.settled}, total ${result.load?.totalSeconds?.toFixed(1)} s.`,
    "",
    "| phase | FPS | frame interval p50/p90/p99 | >33 ms | GPU completion interval p50 | GPU span p50 | render() CPU p50/p95 | non-submitting render() | uploaded MiB |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const [name, p] of Object.entries(result.phases)) {
    const i = p.frameIntervalMs ?? {};
    lines.push(
      `| ${name} | ${p.fps} | ${i.p50}/${i.p90}/${i.p99} | ${p.over33} | ${p.gpuCompletionIntervalMs?.p50} | ${p.gpu?.gpuSpanP50 ?? "—"} | ${p.renderCpuMs?.p50}/${p.renderCpuMs?.p95} | ${p.nonSubmittingCalls} ${JSON.stringify(p.deferralReasons)} | ${p.streaming?.uploadedMiB} |`,
    );
  }
  for (const [name, p] of Object.entries(result.phases)) {
    if (!p.gpu) continue;
    lines.push(
      "",
      `## ${name}: GPU / CPU scopes (all-scope capture, ms per frame)`,
      "",
      `GPU span p50 ${p.gpu.gpuSpanP50}, named scopes ${p.gpu.namedGpuMean}, unattributed ${p.gpu.unattributedGpuMean}; during capture frame interval p50 ${p.gpu.cadence.issueIntervalP50}, GPU completion interval p50 ${p.gpu.cadence.completionIntervalP50}.`,
      "",
    );
    lines.push(
      "| id | domain | scope | p50 | p90 | calls/frame | near-empty |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const row of p.gpu.rows.filter((r) => r.mean >= 0.03 && r.id !== 227)) {
      lines.push(
        `| ${row.id} | ${row.domain} | ${row.name} | ${row.p50} | ${row.p90} | ${row.calls} | ${row.small} |`,
      );
    }
  }
  return lines.join("\n") + "\n";
}
