import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { AssetCompilerStore, actionKey, canonicalJson, contentHash, hashFile } from "../../tools/asset-compiler-store.mjs";

const recipe = { stage: "test-v1", tools: { encoder: "a" }, profile: "exact", inputs: ["source"], dependencies: [] };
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

test("action metadata authenticates identity without claiming payload validation", async () => {
  const { root, store } = await fixture();
  const action = await store.action(recipe, async work => {
    await writeFile(join(work, "bytes"), "data");
    return { files: ["bytes"] };
  });
  const path = await store.blob(action.outputs[0].id, 4);
  await writeFile(path, "xxxx");
  assert.equal((await store.actionMetadata(action.key)).key, action.key);
  await assert.rejects(store.blob(action.outputs[0].id, 4), /Corrupt CAS blob/);
  const receiptPath = join(root, "actions", action.key + ".json");
  const receipt = JSON.parse(await readFile(receiptPath));
  receipt.value = { tampered: true };
  await writeFile(receiptPath, JSON.stringify(receipt));
  await assert.rejects(store.actionMetadata(action.key), /receipt content hash/);
});

test("ActionKey is canonical and invalidates only its explicit dependencies", () => {
  assert.equal(actionKey({ b: 2, a: 1 }), actionKey({ a: 1, b: 2 }));
  assert.notEqual(actionKey(recipe), actionKey({ ...recipe, tools: { encoder: "b" } }));
  assert.notEqual(actionKey(recipe), actionKey({ ...recipe, profile: "compact" }));
  assert.throws(() => canonicalJson({ value: NaN }), /Nonfinite/);
  assert.throws(() => canonicalJson({ value: undefined }), /Undefined/);
});

test("independent concurrent stores publish one action and verified shared blobs", async () => {
  const { root } = await fixture();
  let builds = 0;
  const build = async work => {
    builds++;
    await writeFile(join(work, "result"), "immutable");
    return { files: ["result"], value: { valid: true } };
  };
  const results = await Promise.all(Array.from({ length: 8 }, () => new AssetCompilerStore(root).action(recipe, build)));
  assert.equal(builds, 1);
  assert.equal(new Set(results.map(result => result.key)).size, 1);
  assert.equal(results.filter(result => !result.reused).length, 1);
  const store = new AssetCompilerStore(root);
  const second = await store.action({ ...recipe, stage: "another-stage" }, build);
  assert.equal(second.outputs[0].id, results[0].outputs[0].id);
  await store.materialize(second, join(root, "release"));
  assert.equal(await readFile(join(root, "release/result"), "utf8"), "immutable");
  await assert.rejects(store.materialize({ outputs: [{ ...second.outputs[0], name: "../escape" }] }, join(root, "release")), /escapes/);
});

test("missing or corrupt outputs and receipts never become cache hits", async () => {
  const { root, store } = await fixture();
  const result = await store.action(recipe, async work => {
    await writeFile(join(work, "bytes"), "data");
    return { files: ["bytes"] };
  });
  const blob = await store.blob(result.outputs[0].id, 4);
  await writeFile(blob, "xxxx");
  await assert.rejects(store.action(recipe, () => assert.fail("corruption must fail closed")), /corrupt output/);
  await writeFile(blob, "data");
  const path = join(root, "actions", result.key + ".json");
  const receipt = JSON.parse(await readFile(path));
  receipt.value = { forged: true };
  await writeFile(path, JSON.stringify(receipt));
  await assert.rejects(store.action(recipe, () => assert.fail()), /receipt content hash/);
  delete receipt.value;
  await rm(blob);
  await assert.rejects(store.blob(result.outputs[0].id, 4), /ENOENT/);
});

test("abort and failed output preserve diagnostics without publishing; retry succeeds", async () => {
  const { root } = await fixture();
  const controller = new AbortController();
  const store = new AssetCompilerStore(root, controller.signal);
  await assert.rejects(store.action(recipe, async work => {
    await writeFile(join(work, "bytes"), "partial");
    controller.abort(new Error("cancelled"));
    return { files: ["bytes"] };
  }), /cancelled/);
  assert.deepEqual(await readdir(join(root, "actions")), []);
  assert.equal((await readdir(join(root, "work"))).length, 1);
  const retry = new AssetCompilerStore(root);
  await assert.rejects(retry.action(recipe, async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }), /disk full/);
  assert.deepEqual(await readdir(join(root, "actions")), []);
  const success = await retry.action(recipe, async work => {
    await writeFile(join(work, "bytes"), "complete");
    return { files: ["bytes"] };
  });
  assert.equal(success.outputs[0].id, contentHash("complete"));
  assert.equal((await readdir(join(root, "locks"))).length, 0);
});

test("processes serialize one action and a killed owner is recoverable without a partial receipt", async () => {
  const { root, store } = await fixture();
  const worker = fileURLToPath(new URL("../helpers/asset-compiler-store-process.mjs", import.meta.url));
  const run = mode => promisify(execFile)(process.execPath, [worker, root, mode], { windowsHide: true });
  await Promise.all([run("normal"), run("normal"), run("normal")]);
  assert.equal((await readdir(root)).filter(name => name.startsWith("build-")).length, 1);
  await assert.rejects(run("crash"), error => error.code === 7);
  assert.equal((await readdir(join(root, "actions"))).length, 1);
  const result = await store.action({ stage: "crash-v1", tools: {}, inputs: [], recipe: {} }, async work => {
    await writeFile(join(work, "output"), "immutable");
    return { files: ["output"] };
  });
  assert.equal(result.reused, false);
  assert.equal((await readdir(join(root, "locks"))).length, 0);
  assert.equal((await readdir(join(root, "actions"))).length, 2);
});
