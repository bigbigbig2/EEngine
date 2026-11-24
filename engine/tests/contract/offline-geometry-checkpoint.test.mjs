import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, unlink, readdir, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineSemanticFixture } from "../helpers/offline-semantic-fixture.mjs";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";
import {
  createOfflineGeometryCheckpoint,
  GEOMETRY_HIERARCHY_ALGORITHMS,
  GEOMETRY_BORDER_DILATION,
  geometryAssemblyDescriptor,
  geometryImportDescriptor,
  geometrySourceIndexDescriptor,
  offlineGeometryRecipe
} from "../../tools/offline-geometry-checkpoint.mjs";
import { actionKey } from "../../tools/asset-compiler-store.mjs";
import {
  prepareOfflineGeometry,
  assembleOfflineGeometry,
  compileOfflineGeometry
} from "../../tools/compile-offline-geometry.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { scheduleOfflineAssembly } from "../../tools/offline-assembly-scheduler.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "offline-checkpoint-"));
  const input = join(root, "source.glb"),
    cas = join(root, "cas");
  await writeFile(input, offlineSemanticFixture().glb);
  const catalog = await readOfflineCatalog(input);
  const options = { input, catalog, cas, output: join(root, "prepared") };
  const checkpoint = await prepareOfflineGeometry(options);
  return { root, options, checkpoint, store: new AssetCompilerStore(cas) };
}

test("official Range CLI prepares a checkpoint and resumes a complete release in the selected CAS", async () => {
  const root = await mkdtemp(join(tmpdir(), "offline-checkpoint-cli-"));
  const input = join(root, "source.glb"),
    output = join(root, "release"),
    cas = join(root, "cas");
  await writeFile(
    input,
    offlineSemanticFixture({
      edit(document) {
        document.images = [];
        document.textures = [];
        document.materials = document.materials.map(() => ({}));
      }
    }).glb
  );
  const cli = fileURLToPath(new URL("../../tools/cook-range-gltf-scene.mjs", import.meta.url));
  const checkpoint = join(root, "prepared.json");
  const run = (args) =>
    promisify(execFile)(process.execPath, [cli, input, output, "--cas", cas, ...args], { windowsHide: true });
  await run(["--prepare-checkpoint", checkpoint]);
  const prepared = JSON.parse(await readFile(checkpoint));
  assert.equal(prepared.tasks.length, 3);
  await run(["--checkpoint", checkpoint]);
  const report = JSON.parse(await readFile(join(output, "cook-report.json")));
  assert.equal(report.fullScene, true);
  assert.ok(report.jobs.every((job) => job.importExecutions === 0 && job.lodExecutions === 0));
  const verifier = fileURLToPath(new URL("../../tools/verify-offline-scene.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [verifier, output], { windowsHide: true });
  assert.equal(JSON.parse(stdout).instances, report.instances);
});

test("checkpoint assembly matches fresh native packs without source semantic rehash or canonical payload reads", async () => {
  const { root, options, checkpoint, store } = await fixture();
  const baselineOutput = join(root, "baseline");
  const baseline = await compileOfflineGeometry({
    ...options,
    cas: join(root, "baseline-cas"),
    output: baselineOutput
  });
  assert.ok(
    checkpoint.tasks.every((task) => !("canonicalBlob" in task)),
    "fused checkpoints persist LOD domains, not full canonical duplicates"
  );
  const events = [];
  const output = join(root, "resumed");
  const resumed = await assembleOfflineGeometry({
    ...options,
    output,
    checkpoint,
    catalog: {
      ...options.catalog,
      semanticInput() {
        assert.fail("resume must consume its bound checkpoint");
      }
    },
    onProgress: (event) => events.push(event)
  });
  assert.deepEqual(resumed.packs, baseline.packs);
  assert.deepEqual(resumed.prototypes, baseline.prototypes);
  assert.deepEqual(
    await Array.fromAsync(resumed.modelPlacements),
    await Array.fromAsync(baseline.modelPlacements)
  );
  assert.ok(resumed.jobs.every((job) => job.importExecutions === 0 && job.lodExecutions === 0));
  assert.ok(events.some((event) => event.stage === "verify-lod" && event.complete));
  assert.ok(events.some((event) => event.phase === "assemble" && event.completed === event.total));
  const baselineStore = new AssetCompilerStore(join(root, "baseline-cas"));
  for (const pack of resumed.packs)
    assert.deepEqual(
      await store.readBlob(pack.blob.id, pack.blob.bytes),
      await baselineStore.readBlob(pack.blob.id, pack.blob.bytes)
    );
  await compileAssetRelease({ output, compiled: resumed, catalog: options.catalog, cas: options.cas });
  const verifier = fileURLToPath(new URL("../../tools/verify-offline-scene.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [verifier, output], { windowsHide: true });
  const verified = JSON.parse(stdout);
  assert.equal(verified.leafTriangles, resumed.sourceTriangles);
  assert.equal(verified.instances, resumed.modelPlacements.length);
});

test("changed source, producer, task coverage/order and checkpoint tampering are rejected", async () => {
  const { root, options, checkpoint } = await fixture();
  const rebuild = (edit) => {
    const { checkpointHash, ...value } = structuredClone(checkpoint);
    edit(value);
    return createOfflineGeometryCheckpoint(value);
  };
  for (const bad of [
    { ...checkpoint, sourceSnapshot: "0".repeat(64) },
    rebuild((value) => {
      value.sourceSnapshot = "0".repeat(64);
    }),
    rebuild((value) => {
      value.cookerHash = "0".repeat(64);
    }),
    rebuild((value) => {
      value.geometryRecipe = { hierarchyAlgorithm: GEOMETRY_HIERARCHY_ALGORITHMS.maxError };
    }),
    rebuild((value) => {
      value.tasks.pop();
    }),
    rebuild((value) => {
      value.tasks.reverse();
    }),
    rebuild((value) => {
      value.tasks[0].lodBlob.bytes++;
    }),
    rebuild((value) => {
      value.tasks[0].lodBlob.id = "0".repeat(64);
    })
  ])
    await assert.rejects(
      assembleOfflineGeometry({ ...options, output: join(root, "bad"), checkpoint: bad }),
      /checkpoint|changed|coverage|identity|mismatch|recipe/i
    );
  assert.deepEqual(await readdir(join(options.cas, "locks")), []);
});

test("corrupt consumed LOD fails before native assembly; restoring it permits retry", async () => {
  const { root, options, checkpoint, store } = await fixture();
  const blob = checkpoint.tasks[0].lodBlob;
  const extent = await store.extent(blob.id, blob.bytes),
    path = extent.path,
    original = await readFile(path);
  const corrupt = Buffer.from(original);
  corrupt[Number(extent.offset) + blob.bytes - 1] ^= 1;
  await writeFile(path, corrupt);
  await assert.rejects(
    assembleOfflineGeometry({ ...options, checkpoint, output: join(root, "bad-lod") }),
    /Corrupt CAS blob/
  );
  await writeFile(path, original);
  const result = await assembleOfflineGeometry({ ...options, checkpoint, output: join(root, "retry") });
  assert.equal(result.jobs.length, checkpoint.tasks.length);
  assert.ok(result.jobs.every((job) => job.importExecutions === 0 && job.lodExecutions === 0));
});

test("abort at LOD verification publishes no assembly action and retry remains usable", async () => {
  const { root, options, checkpoint } = await fixture();
  const before = await readdir(join(options.cas, "commits"));
  const controller = new AbortController();
  await assert.rejects(
    assembleOfflineGeometry({
      ...options,
      checkpoint,
      output: join(root, "abort"),
      signal: controller.signal,
      onProgress(event) {
        if (event.stage === "verify-lod") controller.abort(new Error("checkpoint assembly cancelled"));
      }
    }),
    /cancel|abort/i
  );
  assert.deepEqual(await readdir(join(options.cas, "commits")), before);
  const result = await assembleOfflineGeometry({ ...options, checkpoint, output: join(root, "after-abort") });
  assert.equal(result.jobs.length, checkpoint.tasks.length);
});

test("two Native assembly tasks overlap and preserve serial pack bytes and product ordering", async () => {
  const root = await mkdtemp(join(tmpdir(), "offline-parallel-"));
  const input = join(root, "source.glb"),
    cas = join(root, "serial-cas"),
    parallelCas = join(root, "parallel-cas");
  await writeFile(
    input,
    offlineSemanticFixture({
      edit(document) {
        document.materials[1].alphaMode = "MASK";
        document.materials[2].doubleSided = true;
      }
    }).glb
  );
  const catalog = await readOfflineCatalog(input);
  const options = { input, catalog, cas, output: join(root, "prepared") };
  const checkpoint = await prepareOfflineGeometry(options);
  await cp(cas, parallelCas, { recursive: true });
  const serialOutput = join(root, "serial"),
    parallelOutput = join(root, "parallel");
  const serial = await assembleOfflineGeometry({
    ...options,
    checkpoint,
    output: serialOutput,
    assemblyConcurrency: 1
  });
  let active = 0,
    maxActive = 0;
  const parallel = await assembleOfflineGeometry({
    ...options,
    checkpoint,
    cas: parallelCas,
    output: parallelOutput,
    assemblyConcurrency: 2,
    onProgress(event) {
      if (event.stage === "start") {
        active++;
        maxActive = Math.max(maxActive, active);
      }
      if (event.stage === "built") active--;
    }
  });
  assert.ok(maxActive >= 2, "Native assembly work must actually overlap");
  assert.deepEqual(parallel.packs, serial.packs);
  assert.deepEqual(parallel.prototypes, serial.prototypes);
  assert.deepEqual(
    await Array.fromAsync(parallel.modelPlacements),
    await Array.fromAsync(serial.modelPlacements)
  );
  const parallelStore = new AssetCompilerStore(parallelCas),
    serialStore = new AssetCompilerStore(cas);
  for (const pack of parallel.packs)
    assert.deepEqual(
      await parallelStore.readBlob(pack.blob.id, pack.blob.bytes),
      await serialStore.readBlob(pack.blob.id, pack.blob.bytes)
    );
});

test("assembly scheduler drains siblings on failure, preserves result order and enforces commit bounds", async (t) => {
  const os = (await import("node:os")).default;
  t.mock.method(os, "freemem", () => 8 * 1024 ** 3);
  t.mock.method(os, "totalmem", () => 16 * 1024 ** 3);
  let reserved = 0,
    peak = 0,
    drained = false;
  const result = await scheduleOfflineAssembly(
    [3, 1, 2],
    { concurrency: 2, memoryBudget: 2, weight: () => 1 },
    async (value) => {
      reserved++;
      peak = Math.max(peak, reserved);
      await new Promise((resolve) => setTimeout(resolve, value * 10));
      reserved--;
      return value;
    }
  );
  assert.deepEqual(result, [3, 1, 2]);
  assert.equal(peak, 2);
  await assert.rejects(
    scheduleOfflineAssembly(
      [0, 1],
      { concurrency: 2, memoryBudget: 2, weight: () => 1 },
      async (value, index, signal) => {
        if (index === 0) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error("primary failure");
        }
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        drained = true;
      }
    ),
    /primary failure/
  );
  assert.equal(drained, true);
  await assert.rejects(
    scheduleOfflineAssembly([0], { concurrency: 2, memoryBudget: 1, weight: () => 2 }, () => assert.fail()),
    /commit budget/
  );
});

test("a vanished cached assembly can rebuild only under a full real assembly reservation", async () => {
  const { root, options, checkpoint } = await fixture();
  const first = await assembleOfflineGeometry({ ...options, checkpoint, output: join(root, "first") });
  let removed = false;
  const rebuilt = await assembleOfflineGeometry({
    ...options,
    checkpoint,
    output: join(root, "race"),
    assemblyConcurrency: 2,
    onProgress(event) {
      if (event.stage === "start" && !removed) {
        removed = true;
        // The event occurs before store.action opens its receipt.
        for (const name of readdirSync(join(options.cas, "commits"))) {
          const path = join(options.cas, "commits", name);
          const value = JSON.parse(readFileSync(path));
          if (value.actions.some((action) => action.key === first.jobs[0].actionKey)) unlinkSync(path);
        }
      }
    }
  });
  assert.deepEqual(rebuilt.packs, first.packs);
  const retry = await assembleOfflineGeometry({
    ...options,
    checkpoint,
    output: join(root, "retry"),
    assemblyConcurrency: 2
  });
  assert.deepEqual(retry.packs, first.packs);
});

test("the geometry recipe is part of import-index, LOD and assembly identity", () => {
  const task = { mesh: 0, primitive: 0, attributes: ["POSITION", "NORMAL"] };
  const usage = { geometry: { attributeMask: 3, normalUvSet: -1, uvWeights: [0.1, 0.1, 0.1, 0.1] } };
  const compatibility = { alphaMode: "OPAQUE", twoSided: true };
  const hash = "a".repeat(64);
  const recipes = [
    ...Object.values(GEOMETRY_HIERARCHY_ALGORITHMS).map((hierarchyAlgorithm) =>
      offlineGeometryRecipe({ hierarchyAlgorithm })
    ),
    offlineGeometryRecipe({ borderDilation: GEOMETRY_BORDER_DILATION.foliage })
  ];
  const keys = (describe) =>
    recipes.map((recipe) => actionKey({ schema: "eengine-action-v1", ...describe(recipe) }));
  for (const row of [
    keys((recipe) => geometrySourceIndexDescriptor(task, usage, compatibility, hash, hash, recipe)),
    keys((recipe) => geometryImportDescriptor(task, usage, compatibility, hash, hash, recipe)),
    keys((recipe) => geometryAssemblyDescriptor(hash, [hash], recipe, [1], [null]))
  ])
    assert.equal(new Set(row).size, row.length);
  assert.equal(offlineGeometryRecipe().borderDilation, GEOMETRY_BORDER_DILATION.twoSided);
  assert.throws(() => offlineGeometryRecipe({ borderDilation: "x" }), /Unsupported border dilation policy/);
  assert.equal(offlineGeometryRecipe().hierarchyAlgorithm, GEOMETRY_HIERARCHY_ALGORITHMS.certifiedCoverage);
  assert.throws(
    () => offlineGeometryRecipe({ hierarchyAlgorithm: "unknown" }),
    /Unsupported geometry hierarchy algorithm/
  );
});
