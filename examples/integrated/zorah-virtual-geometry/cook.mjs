import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localAssetPaths } from "../../lib/local-asset-paths.mjs";
import { DiagnosticFileWriter } from "../../../engine/tools/diagnostic-file-writer.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const paths = localAssetPaths(repo, "zorah");
const input = resolve(process.env.ZORAH_SOURCE ?? join(repo, ".local/validation/nyx-zorah/extracted/zorah_main_public.v2.gltf"));
const cooker = resolve(process.env.EENGINE_NATIVE_COOKER_OUTPUT ?? join(repo, ".local/bin/eengine-asset-cooker.exe"));
const GiB = 1024 ** 3;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const build = JSON.parse(await readFile(join(dirname(cooker), "source.json"), "utf8"));
assert.equal(hash(await readFile(cooker)), build.binarySha256, "Native binary identity differs");
for (const [name, expected] of Object.entries(build.inputs)) {
  const filename = name.startsWith("asset-core/")
    ? join(repo, "engine/tools", name)
    : resolve(name);
  assert.equal(hash(await readFile(filename)), expected, "Native build is stale: " + filename);
}
const document = JSON.parse(await readFile(input, "utf8"));
assert.equal(document.nodes.length, 16988, "Expected the complete public Zorah v2 scene");
assert.equal(document.meshes.length, 2068);
assert.equal(document.images?.length ?? 0, 0, "This geometry-only export has no authored images");
const free = await statfs(dirname(input));
if (Number(free.bavail) * Number(free.bsize) < 180 * GiB) {
  throw new Error("Complete Zorah cook needs at least 180GiB available for CAS, work, publication and validation. No automatic deletion.");
}
const configuration = {
  input, output: paths.root, cooker, cas: join(paths.cook, "cas"),
  resumePublication: process.env.ZORAH_RESUME_PUBLICATION === "1",
  prepareConcurrency: 4, assemblyConcurrency: 2, compressionConcurrency: 2,
  prepareOutputBudgetBytes: 16 * GiB, memoryLimit: 12 * GiB,
  prepareMemoryBudget: 32 * GiB, assemblyMemoryBudget: 32 * GiB,
  domainCapacityBytes: 2 * GiB, prototypeTargetBytes: 512 * 1024 ** 2
};
const run = join(paths.cook, new Date().toISOString().replaceAll(/[:.]/g, "-"));
await mkdir(run, { recursive: true });
await writeFile(join(run, "configuration.json"), JSON.stringify({ ...configuration, build, head: process.env.EENGINE_RUN_HEAD ?? null, osCache: "retained; application CAS reuse reported per action" }, null, 2));
const start = performance.now(), cpu = process.cpuUsage();
const abort = new AbortController();
process.once("SIGINT", () => abort.abort(new Error("Cook interrupted")));
process.once("SIGTERM", () => abort.abort(new Error("Cook terminated")));
let lastProgress = null, phase = "catalog", monitoring = false, stopped = false, runFailure;
const diagnostics = new DiagnosticFileWriter({ logPath: join(run, "events.jsonl"), snapshotPath: join(run, "live.json") });
const record = (event) => {
  const entry = { atMs: performance.now() - start, time: new Date().toISOString(), ...event };
  diagnostics.record(entry);
};
const heartbeat = setInterval(async () => {
  if (monitoring) return;
  monitoring = true;
  try {
    const disk = await statfs(paths.root);
    if (stopped) return;
    const freeBytes = Number(disk.bavail) * Number(disk.bsize);
    const live = { phase, elapsedSeconds: (performance.now() - start) / 1000, lastProgress, node: process.memoryUsage(), nodeCpuUs: process.cpuUsage(cpu), freeBytes };
    // stdout can itself be a synchronous D-drive file redirection. Keep
    // periodic telemetry off both stdout and the shared filesystem pool.
    diagnostics.snapshot(live);
    if (freeBytes < 24 * GiB) abort.abort(new Error("Output volume free space fell below the 24GiB safety reserve"));
  } catch (error) { abort.abort(error); }
  finally { monitoring = false; }
}, 15000);
try {
  const { cookRangeScene } = await import("../../../engine/tools/cook-range-gltf-scene.mjs");
  const { verifyOfflineScene } = await import("../../../engine/tools/verify-offline-scene.mjs");
  phase = "cook-and-publish";
  const report = await cookRangeScene({ ...configuration, signal: abort.signal, onProgress(event) { lastProgress = event; record({ kind: "cook", ...event }); } });
  const cookWallMs = performance.now() - start;
  assert.equal(report.fullScene, true);
  assert.equal(report.source.triangles, 1627207159);
  await writeFile(join(run, "cook-result.json"), JSON.stringify({ cookWallMs, report }, null, 2));
  phase = "independent-verification";
  const verificationStart = performance.now();
  const verified = await verifyOfflineScene(paths.root, { cooker, workers: 3, ioConcurrency: 2, signal: abort.signal, onProgress(event) { lastProgress = event; record({ kind: "verification", ...event }); } });
  assert.equal(verified.leafTriangles, 1627207159);
  const result = { scope: "Complete public Zorah v2; all 16988 original nodes, including mountains; no subset selection", run, configuration, cookWallMs, verificationWallMs: performance.now() - verificationStart, totalMs: performance.now() - start, nodeCpuUs: process.cpuUsage(cpu), report, verified };
  await writeFile(join(run, "summary.json"), JSON.stringify(result, null, 2));
  await writeFile(join(paths.root, "scene-info.json"), JSON.stringify({ source: report.source, originalNodes: 16988, expandedSourceTriangles: 18937042387, primitivePlacements: 19144, releaseId: verified.releaseId, run, qualityEvaluated: false }, null, 2));
  phase = "complete";
  console.log(JSON.stringify({ phase, run, totalMs: result.totalMs, verified }));
} catch (error) {
  runFailure = error;
  phase = "failed";
  await writeFile(join(run, "failure.json"), JSON.stringify({ error: String(error.stack ?? error), elapsedMs: performance.now() - start, lastProgress }, null, 2));
  throw error;
} finally {
  stopped = true;
  clearInterval(heartbeat);
  try { await diagnostics.close(); }
  catch (error) { throw runFailure ? new AggregateError([runFailure, error], "Cook and diagnostics failed") : error; }
}
