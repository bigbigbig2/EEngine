import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineSemanticFixture } from "../helpers/offline-semantic-fixture.mjs";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { NativeCookerPool } from "../../tools/native-cooker-pool.mjs";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";
import { accountAssetRelease } from "../../tools/asset-release-accounting.mjs";
import {
  verifyAssetRelease,
  OfflineReleaseVerificationSession
} from "../../tools/offline-release-verifier.mjs";

test("reused Native commit includes its measured idle heap before the next task allowance", async () => {
  const directory = await mkdtemp(join(tmpdir(), "offline-idle-commit-"));
  const input = join(directory, "source.glb");
  await writeFile(input, offlineSemanticFixture().glb);
  const allowance = 256 * 1024 ** 2;
  const pool = new NativeCookerPool(NATIVE_COOKER_PATH, 1, undefined, allowance * 4);
  const command = [input, "--prepare-only", "1", "--mesh", "0", "--primitive", "0",
    "--prototype", "1", "--memory-limit", String(allowance)];
  try {
    const first = await pool.acquire(allowance);
    await first.run(command);
    const retained = JSON.parse(await first.run(["release"])).retainedBytes;
    first.release();
    const record = [...pool.memory.records][0];
    assert.equal(record.bytes, retained);
    const second = await pool.acquire(allowance);
    assert.equal([...pool.memory.records][0], record, "test must really reuse the same process");
    assert.equal(record.bytes, allowance + retained);
    assert.equal(second.reservedBytes, allowance + retained);
    await second.run(command);
    await second.run(["release"]);
    second.release();
    const idle = record.bytes;
    const small = await pool.acquire(Math.max(1, Math.floor(idle / 2)));
    assert.equal([...pool.memory.records][0], record,
      "a small task reuses an idle heap larger than its additional allowance");
    assert.equal(small.reservedBytes, idle + Math.max(1, Math.floor(idle / 2)));
    await small.run(["release"]);
    small.release();
  } finally { await pool.close(); }
  assert.equal(pool.memory.records.size, 0);
});

test("immutable source lease authenticates once, denies mutation and releases on close", async () => {
  const directory = await mkdtemp(join(tmpdir(), "offline-source-session-"));
  const input = join(directory, "source.glb");
  const bytes = offlineSemanticFixture().glb;
  await writeFile(input, bytes);
  const catalog = await readOfflineCatalog(input);
  try {
    const reads = catalog.metrics.sourceHashReads;
    await catalog.assertSnapshot();
    await catalog.assertSnapshot();
    assert.equal(catalog.metrics.sourceHashReads, reads);
    await assert.rejects(writeFile(input, bytes), /EPERM|EACCES|EBUSY/);
    assert.deepEqual(new Uint8Array(await readFile(input)), bytes);
  } finally {
    await catalog.close();
  }
  await writeFile(input, bytes);
});

test("source import index skips Native import/LOD, while independent release verification stays available", async () => {
  const directory = await mkdtemp(join(tmpdir(), "offline-import-index-"));
  const input = join(directory, "source.glb"),
    cas = join(directory, "cas"),
    output = join(directory, "release");
  await writeFile(input, offlineSemanticFixture().glb);
  const catalog = await readOfflineCatalog(input);
  const session = new OfflineReleaseVerificationSession();
  try {
    const options = { input, cas, output, catalog, prepareConcurrency: 2, assemblyConcurrency: 2 };
    const first = await compileOfflineGeometry(options);
    const second = await compileOfflineGeometry({ ...options, output: join(directory, "reused") });
    assert.ok(first.jobs.every((job) => job.importExecutions === 1 && job.lodExecutions === 1));
    assert.ok(second.jobs.every((job) => job.importExecutions === 0 && job.lodExecutions === 0));
    assert.deepEqual(
      first.packs.map((pack) => pack.blob.id),
      second.packs.map((pack) => pack.blob.id)
    );
    const release = await compileAssetRelease({
      output,
      cas,
      catalog,
      compiled: first,
      verificationSession: session
    });
    const verified = await verifyAssetRelease(output, null, undefined, { verificationSession: session });
    assert.equal(verified.root.releaseId, release.root.releaseId);
    const shard = [...verified.files.values()].find((file) => file.kind === "shard");
    await assert.rejects(writeFile(shard.path, new Uint8Array()), /EPERM|EACCES|EBUSY/);
    const report = await accountAssetRelease(output, { workers: 1, verificationSession: session });
    assert.ok(report);
    assert.equal((await verifyAssetRelease(output)).root.releaseId, release.root.releaseId);
  } finally {
    await session.close();
    await catalog.close();
  }
});

test("a committed cohort assembles while an unrelated source import is still pending", async () => {
  const directory = await mkdtemp(join(tmpdir(), "offline-ready-cohort-"));
  const input = join(directory, "source.glb");
  await writeFile(
    input,
    offlineSemanticFixture({
      placements: 2,
      edit(document, accessor) {
        const primitive = document.meshes[0].primitives[0];
        document.meshes[0].primitives = Array.from({ length: 65 }, (_, index) => ({
          ...primitive,
          attributes: {
            ...primitive.attributes,
            POSITION: accessor(new Float32Array([0, 0, index, 1, 0, index, 0, 1, index]), "VEC3")
          }
        }));
      }
    }).glb
  );
  const signal = AbortSignal.timeout(15000);
  let ready,
    assembling = false,
    delayed = false;
  const gate = new Promise((resolve) => {
    ready = resolve;
  });
  const acquire = NativeCookerPool.prototype.acquire;
  NativeCookerPool.prototype.acquire = async function (...args) {
    const worker = await acquire.apply(this, args),
      run = worker.run;
    worker.run = async (args) => {
      if (args.includes("--domain-list")) {
        assembling = true;
        ready();
      }
      if (args.includes("--prepare-only") && args[args.indexOf("--primitive") + 1] === "64") {
        delayed = true;
        await Promise.race([
          gate,
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          )
        ]);
        assert.equal(assembling, true);
      }
      return run(args);
    };
    return worker;
  };
  try {
    const result = await compileOfflineGeometry({
      input,
      output: join(directory, "output"),
      cas: join(directory, "cas"),
      signal,
      prepareConcurrency: 2,
      assemblyConcurrency: 1
    });
    assert.equal(delayed, true);
    assert.equal(result.sourceTriangles, 65);
    assert.equal(result.jobs.length, 65);
  } finally {
    NativeCookerPool.prototype.acquire = acquire;
    ready();
  }
});
