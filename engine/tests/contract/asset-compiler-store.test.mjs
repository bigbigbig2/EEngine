import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { AssetCompilerStore, actionKey, canonicalJson, contentHash, hashFile } from "../../tools/asset-compiler-store.mjs";

const recipe = { stage: "test-v1", tools: { encoder: "a" }, profile: "exact", inputs: ["source"], dependencies: [] };
test("a large owned output is sealed as the same file, authenticated and recoverable", async () => {
  const { root, store } = await fixture();
  let original;
  const receipt = await store.action({ ...recipe, stage: "adopt-large" }, async work => {
    const path = join(work, "domain");
    await writeFile(path, Buffer.alloc(128 * 1024 ** 2, 91));
    original = await stat(path, { bigint: true });
    await writeFile(join(work, "metadata"), "complete dictionary");
    return { files: ["domain", "metadata"] };
  });
  const blob = receipt.outputs[0];
  const extent = await store.extent(blob.id, blob.bytes);
  assert.equal((await stat(extent.path, { bigint: true })).ino, original.ino, "adoption renames; it never writes another payload copy");
  assert.equal(extent.offset, 0n);
  assert.equal((await readdir(join(root, "segments"))).length, 1);
  const metadata = receipt.outputs.find(output => output.name === "metadata");
  assert.equal((await store.readBlob(metadata.id, metadata.bytes)).toString(), "complete dictionary");
  assert.equal((await store.action(receipt.descriptor, () => assert.fail())).reused, true);
});
test("bounded sequential hashing preserves exact bytes, EOF progress and cancellation", async () => {
  const root = await mkdtemp(join(tmpdir(), "eengine-hash-"));
  const path = join(root, "source");
  for (const bytes of [Buffer.alloc(0), Buffer.from([0, 255, 13, 10]), Buffer.alloc(4 * 1024 ** 2 + 137, 173)]) {
    await writeFile(path, bytes);
    const events = [];
    assert.equal(await hashFile(path, undefined, event => events.push(event)), contentHash(bytes));
    assert.equal(events.at(-1).bytes, bytes.length);
    assert.equal(events.at(-1).complete, true);
  }
  const controller = new AbortController();
  controller.abort(new Error("hash cancelled"));
  await assert.rejects(hashFile(path, controller.signal), /abort|hash cancelled/i);
  await assert.rejects(hashFile(join(root, "missing")), { code: "ENOENT" });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "eengine-cas-"));
  return { root, store: new AssetCompilerStore(root) };
}


test("segment actions preserve exact identity and authenticate consumed extents", async () => {
  const { root, store } = await fixture();
  const action = await store.action(recipe, async work => {
    await writeFile(join(work, "bytes"), "data"); return { files: ["bytes"] };
  });
  assert.equal((await store.readBlob(action.outputs[0].id, 4)).toString(), "data");
  const source = await store.extent(action.outputs[0].id, 4);
  assert.equal(source.offset, 0n);
  const original = await readFile(source.path);
  await writeFile(source.path, "xxxx");
  assert.equal((await store.actionMetadata(action.key)).key, action.key);
  await assert.rejects(store.extent(action.outputs[0].id, 4), /Corrupt CAS blob/);
  await assert.rejects(store.action(recipe, () => assert.fail("corrupt payload cannot become a cache miss")), /corrupt output/);
  await writeFile(source.path, original);
  assert.equal((await store.action(recipe, () => assert.fail())).reused, true);
  assert.equal((await readdir(root)).includes("blobs"), false);
  assert.equal((await readdir(root)).includes("actions"), false);
});

test("ActionKey invalidates only explicit dependencies", () => {
  assert.equal(actionKey({ b: 2, a: 1 }), actionKey({ a: 1, b: 2 }));
  assert.notEqual(actionKey(recipe), actionKey({ ...recipe, tools: { encoder: "b" } }));
  assert.throws(() => canonicalJson({ value: NaN }), /Nonfinite/);
  assert.throws(() => canonicalJson({ value: undefined }), /Undefined/);
});

test("shared writer deduplicates concurrent actions and batch-commits computed receipts", async () => {
  const { root, store } = await fixture();
  let builds = 0;
  const build = async work => {
    builds++; await writeFile(join(work, "result"), "immutable");
    return { files: ["result"], value: { valid: true } };
  };
  const results = await Promise.all(Array.from({ length: 8 }, () => new AssetCompilerStore(root).action(recipe, build, { deferCommit: true })));
  assert.equal(builds, 1);
  assert.equal(results.filter(value => !value.reused).length, 1);
  await assert.rejects(store.actionMetadata(results[0].key), /Missing committed action/);
  const second = await store.action({ ...recipe, stage: "another-stage" }, build, { deferCommit: true });
  assert.equal(second.outputs[0].id, results[0].outputs[0].id);
  await store.flush();
  assert.equal((await readdir(join(root, "commits"))).length, 1);
  assert.equal((await readdir(join(root, "locks"))).length, 0);
  assert.equal((await store.actionMetadata(second.key)).key, second.key);
});

test("no-op output references preserve exact bytes without writing another payload", async () => {
  const { root, store } = await fixture();
  const original = await store.action(recipe, async work => {
    await writeFile(join(work, "pixels"), "rgba"); return { files: ["pixels"] };
  });
  const reference = await store.action({ ...recipe, stage: "reference" }, async () => ({ files: [], references: original.outputs }));
  const manifests = await Promise.all((await readdir(join(root, "commits"))).map(name => readFile(join(root, "commits", name), "utf8").then(JSON.parse)));
  assert.equal(manifests.reduce((sum, value) => sum + value.bytes, 0), 4);
  assert.deepEqual(reference.outputs, original.outputs);
  assert.equal((await store.readBlob(reference.outputs[0].id, 4)).toString(), "rgba");
});

test("large canonical image extents keep an explicit byte admission separate from metadata reads", async () => {
  const { store } = await fixture(), bytes = Buffer.alloc(64 * 1024 ** 2 + 4, 37);
  const receipt = await store.action({ ...recipe, stage: "large-image" }, async work => {
    await writeFile(join(work, "rgba"), bytes);
    return { files: ["rgba"] };
  });
  const blob = receipt.outputs[0];
  await assert.rejects(store.readBlob(blob.id, blob.bytes), /bounded buffer capacity/);
  const actual = await store.readBlob(blob.id, blob.bytes, { maxBytes: 1024 ** 3 });
  assert.equal(contentHash(actual), contentHash(bytes));
  await assert.rejects(store.readBlob(blob.id, blob.bytes, { maxBytes: 1024 ** 3 + 1 }), /bounded buffer capacity/);
});

test("abort preserves diagnostics without committing an action; retry succeeds", async () => {
  const { root } = await fixture();
  const controller = new AbortController(), store = new AssetCompilerStore(root, controller.signal);
  await assert.rejects(store.action(recipe, async work => {
    await writeFile(join(work, "bytes"), "partial"); controller.abort(new Error("cancelled"));
    return { files: ["bytes"] };
  }), /cancelled/);
  assert.deepEqual(await readdir(join(root, "commits")), []);
  assert.equal((await readdir(join(root, "work"))).length, 1);
  const retry = new AssetCompilerStore(root);
  await assert.rejects(retry.action(recipe, async () => { throw new Error("disk full"); }), /disk full/);
  const value = await retry.action(recipe, async work => {
    await writeFile(join(work, "bytes"), "complete"); return { files: ["bytes"] };
  });
  assert.equal(value.outputs[0].id, contentHash("complete"));
  assert.equal((await readdir(join(root, "locks"))).length, 0);
});

test("processes serialize one action; killed owner never publishes a partial receipt", async () => {
  const { root, store } = await fixture();
  const worker = fileURLToPath(new URL("../helpers/asset-compiler-store-process.mjs", import.meta.url));
  const run = mode => promisify(execFile)(process.execPath, [worker, root, mode], { windowsHide: true });
  await Promise.all([run("normal"), run("normal"), run("normal")]);
  assert.equal((await readdir(root)).filter(name => name.startsWith("build-")).length, 1);
  await assert.rejects(run("crash"), error => error.code === 7);
  assert.equal((await readdir(join(root, "commits"))).length, 1);
  const value = await store.action({ stage: "crash-v1", tools: {}, inputs: [], recipe: {} }, async work => {
    await writeFile(join(work, "output"), "immutable"); return { files: ["output"] };
  });
  assert.equal(value.reused, false);
  assert.equal((await readdir(join(root, "locks"))).length, 0);
  assert.equal((await readdir(join(root, "commits"))).length, 2);
});
