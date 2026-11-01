import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const paths = process.argv.slice(2);
assert(paths.length >= 2, "Pass the interleaved baseline/candidate result.json paths");
const percentile = (values, p) => {
  const a = values.filter(Number.isFinite).sort((a, b) => a - b);
  return a.length ? a[Math.ceil((a.length - 1) * p)] : null;
};
const stats = (values) => ({
  n: values.length,
  p50: percentile(values, 0.5),
  p95: percentile(values, 0.95),
  max: Math.max(...values)
});
const sample = (blocks) => {
  const commands = blocks.flatMap((b) => b.commands);
  assert(commands.every((c) => c.timestampMode === "complete-frame/2-query"));
  return {
    gpuMs: stats(commands.map((c) => c.gpuSpanMs)),
    encodeMs: stats(commands.map((c) => c.finish - c.start)),
    finishMs: stats(commands.map((c) => c.finishCpuMs)),
    wallPerFrameMs:
      blocks.reduce((sum, b) => sum + b.elapsedMs, 0) / blocks.reduce((sum, b) => sum + b.submitted, 0),
    asynchronousPrepareCalls: blocks
      .flatMap((b) => b.cpu)
      .filter((c) => c.owner.includes("prepare") && c.asynchronous).length
  };
};
const rows = [];
for (const input of paths) {
  const r = JSON.parse(await readFile(input, "utf8"));
  assert.equal(r.passed, true, input);
  assert.deepEqual(r.errors, []);
  assert.equal(r.released.teardown.accountingAfterDestroy.totalBytes, 0);
  assert.equal(r.initial.asset.triangles, 262267);
  assert.equal(r.initial.asset.materials, 25);
  assert.equal(r.initial.asset.images, 69);
  assert.equal(r.warmState.refinement.phase, "view-settled");
  const effects = JSON.stringify(r.initial.effects);
  if (rows.length) assert.equal(effects, rows[0].effects, "Same original effect/sample profile");
  rows.push({
    input: resolve(input),
    source: r.environment.source,
    revision: r.revision,
    sourceDiffSha256: r.sourceDiffSha256,
    environment: r.environment,
    effects,
    warmFrames: r.warmState.frame,
    steady: sample(r.steady),
    steadyBlocks: r.steady.map((b) => sample([b])),
    gather720: sample([r.gather720]),
    full1080: sample([r.resizeSample]),
    gather1080: sample([r.gather1080]),
    accounting1080: { total: r.afterResize.accounting.totalBytes, peak: r.afterResize.accounting.peakBytes },
    resizeBoundary: r.resizeBoundary?.accounting,
    thermal: r.thermal.filter((t) => /steady|gather|resize/.test(t.label)),
    multiView: r.multiView
  });
}
const output = resolve(paths[0], "../integrated-comparison.json");
await writeFile(
  output,
  JSON.stringify(
    {
      scope:
        "Same hardware/browser/original scene/preset, full-demand then fixed soak and measurement windows; desktop/thermal pressure observed, not isolated. No samples or outliers removed.",
      percentile: "sorted[ceil((n-1)*p)]",
      rows
    },
    null,
    2
  )
);
for (const row of rows)
  console.log(
    JSON.stringify({
      source: row.source,
      steady: row.steady,
      gather720: row.gather720,
      full1080: row.full1080,
      gather1080: row.gather1080,
      accounting1080: row.accounting1080
    })
  );
console.log(output);
