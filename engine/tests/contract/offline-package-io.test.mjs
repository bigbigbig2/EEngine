import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetCompilerStore, contentHash } from "../../tools/asset-compiler-store.mjs";
import { planAssetRelease, verifyAssetRelease } from "../../tools/asset-package-planner.mjs";
import { OfflinePackageIO } from "../../tools/offline-package-io.mjs";

async function records(root) {
  const store = new AssetCompilerStore(join(root, "cas"));
  const material = await store.putBytes(
    Buffer.from(JSON.stringify({ schema: "eengine-material-product-v1", bindings: [] }))
  );
  const scene = await store.putBytes(
    Buffer.from(
      JSON.stringify({
        schema: "eengine-scene-product-v1",
        material: material.id,
        images: [],
        models: [],
        cellPages: []
      })
    )
  );
  return {
    store,
    scene: scene.id,
    blobs: [
      { ...material, kind: "material", priority: 0 },
      { ...scene, kind: "scene", priority: 0 }
    ]
  };
}

test("small adjacent extents are aggregated, physical reordering preserves deployment bytes, and commits are bounded", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-aggregate-"));
  const fixture = await records(root);
  const values = Array.from({ length: 4096 }, (_, index) => {
    const bytes = Buffer.alloc(1024, index % 251);
    bytes.writeUInt32LE(index);
    return bytes;
  });
  const sourcePath = join(root, "already-cooked.bin");
  await writeFile(sourcePath, Buffer.concat(values));
  const source = await fixture.store.openFileSlices(sourcePath, values.length * 1024);
  // Reverse each adjacent pair in the deployment stream. The source reader
  // must coalesce/scatter correctly, not assume physical == logical order.
  for (let order = 0; order < values.length; order++) {
    const index = order ^ 1;
    fixture.blobs.push({
      ...fixture.store.registerSlice(source, contentHash(values[index]), 1024, BigInt(index * 1024)),
      kind: "geometry",
      priority: 1,
      affinity: "same-source",
      dependencyGroup: "same-source",
      order
    });
  }
  const output = join(root, "release");
  const result = await planAssetRelease({ output, ...fixture, shardBytes: 256 * 1024, layout: "affinity" });
  const stream = result.shards.filter((shard) => shard.bucket.startsWith("stream/"));
  assert.equal(stream.length, 16);
  for (let shard = 0; shard < stream.length; shard++) {
    const expected = Buffer.concat(
      Array.from({ length: 256 }, (_, index) => values[(shard * 256 + index) ^ 1])
    );
    assert.equal(stream[shard].id, contentHash(expected));
    assert.deepEqual(await readFile(join(output, stream[shard].uri)), expected);
  }
  const metrics = result.ioMetrics;
  assert.ok(metrics.sourceReadCalls < 30, JSON.stringify(metrics));
  assert.ok(metrics.sourceOpens < 5);
  assert.equal(metrics.sourceReadBytes, result.uniqueBytes);
  assert.ok(metrics.peakPreparedBytes <= 2 * 256 * 1024);
  assert.ok(metrics.peakUncommittedBytes <= 128 * 1024 ** 2);
  assert.ok(metrics.commitCohorts < metrics.syncCalls / 2);
  assert.equal(metrics.payload.writeCalls, result.shards.length, JSON.stringify(metrics));
  const independent = await verifyAssetRelease(output);
  assert.equal(independent.rows.length, fixture.blobs.length);
  assert.equal(independent.root.releaseId, result.root.releaseId);
  assert.ok(!(await readdir(join(output, "shards"))).some((name) => name.endsWith(".partial")));
});

test("a Blob larger than the layout target survives publication, locator validation and full hash verification", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-large-unit-"));
  const fixture = await records(root), output = join(root, "release");
  const payload = Buffer.alloc(20255488, 37);
  const large = await fixture.store.putBytes(payload);
  fixture.blobs.push({ ...large, kind: "geometry", priority: 1, dependencyGroup: "large" });
  const result = await planAssetRelease({ output, ...fixture });
  const row = result.rows.find((row) => row.id === large.id);
  assert.equal(row.bytes, payload.length);
  assert.equal(BigInt(row.offset), 0n);
  assert.equal(BigInt(row.objectBytes), BigInt(payload.length));
  assert.deepEqual(await readFile(join(output, row.uri)), payload);
  const verified = await verifyAssetRelease(output);
  assert.equal(verified.root.releaseId, result.root.releaseId);
  assert.equal(verified.rows.find((row) => row.id === large.id).bytes, payload.length);
});

test("failed late publication retains the old root, drains work and permits a full retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-atomic-"));
  const fixture = await records(root),
    output = join(root, "release");
  const original = await planAssetRelease({ output, ...fixture });
  const originalRoot = await readFile(join(output, "release.json"));
  const extra = await fixture.store.putBytes(Buffer.alloc(4096, 71));
  fixture.blobs.push({ ...extra, kind: "geometry", priority: 1 });
  const abort = new AbortController();
  await assert.rejects(
    planAssetRelease({
      output,
      ...fixture,
      signal: abort.signal,
      beforePublish: () => abort.abort(new Error("cancel before root"))
    }),
    /cancel before root/
  );
  assert.deepEqual(await readFile(join(output, "release.json")), originalRoot);
  assert.equal((await verifyAssetRelease(output)).root.releaseId, original.root.releaseId);
  assert.ok(!(await readdir(output)).some((name) => name.endsWith(".partial") || name === ".release-lock"));
  const retried = await planAssetRelease({ output, ...fixture });
  assert.equal((await verifyAssetRelease(output)).root.releaseId, retried.root.releaseId);
  assert.notEqual(retried.root.releaseId, original.root.releaseId);
});

test("commit failure drains unstarted siblings, closes sources and leaves no partial output", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-drain-"));
  const io = new OfflinePackageIO();
  const jobs = Array.from({ length: 24 }, (_, index) => ({
    directory: root,
    target: (id) => join(root, `${index}-${id}`),
    index
  }));
  let callbacks = 0;
  try {
    await assert.rejects(
      io.write(
        jobs,
        async (job) => {
          const buffer = Buffer.alloc(16384, job.index);
          return { buffer, id: contentHash(buffer) };
        },
        () => {
          callbacks++;
          throw new Error("completion rejected");
        }
      ),
      /completion rejected/
    );
  } finally {
    await io.close();
  }
  const after = callbacks;
  assert.ok(after > 0);
  assert.ok(!(await readdir(root)).some((name) => name.endsWith(".partial")));
  // The original writer is fully drained: another real writer can retry all
  // outputs, including already committed immutable files, without a bridge.
  const retry = new OfflinePackageIO();
  try {
    await retry.write(jobs, async (job) => {
      const buffer = Buffer.alloc(16384, job.index);
      return { buffer, id: contentHash(buffer) };
    });
  } finally {
    await retry.close();
  }
  assert.equal(callbacks, after);
  assert.equal((await readdir(root)).length, jobs.length);
});

test("immutable target conflict fails the whole cohort without replacing existing bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-conflict-"));
  const existing = join(root, "conflict");
  await writeFile(existing, "keep this existing file");
  const jobs = Array.from({ length: 16 }, (_, index) => ({
    directory: root,
    target: () => (index === 0 ? existing : join(root, `item-${index}`)),
    index
  }));
  const io = new OfflinePackageIO();
  try {
    await assert.rejects(
      io.write(jobs, async (job) => {
        const buffer = Buffer.alloc(4096, job.index);
        return { buffer, id: contentHash(buffer) };
      }),
      /Immutable package conflict/
    );
  } finally {
    await io.close();
  }
  assert.equal(await readFile(existing, "utf8"), "keep this existing file");
  assert.ok(!(await readdir(root)).some((name) => name.endsWith(".partial")));
});
