import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DiagnosticFileWriter } from "../../tools/diagnostic-file-writer.mjs";

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "eengine-diagnostics-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("task records enqueue synchronously, drain in order and retain the latest complete snapshot", async (t) => {
  const root = await directory(t);
  const writer = new DiagnosticFileWriter({ logPath: join(root, "events.jsonl"), snapshotPath: join(root, "live.json") });
  const expected = Array.from({ length: 200 }, (_, id) => ({ id, stage: "任务", text: "🌲" }));
  // No awaits on this producer path, including while the storage worker starts.
  for (const event of expected) {
    assert.equal(writer.record(event), true);
    assert.equal(writer.snapshot({ last: event.id }), true);
  }
  const status = await writer.close();
  const actual = (await readFile(join(root, "events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(actual, expected);
  assert.deepEqual(JSON.parse(await readFile(join(root, "live.json"), "utf8")), { last: 199 });
  assert.deepEqual((await readdir(root)).sort(), ["events.jsonl", "live.json"]);
  assert.equal(status.writtenEvents, expected.length);
  assert.equal(status.bufferedBytes, 0);
  assert.equal(status.error, null);
  assert.throws(() => writer.record({ late: true }), /closed/);
  assert.strictEqual(await writer.close(), status);
});

test("blocked worker admission stays bounded and reports measurement loss at drain", async (t) => {
  const root = await directory(t);
  const writer = new DiagnosticFileWriter({ logPath: join(root, "events.jsonl"), maxBufferedBytes: 128 });
  // The main thread has not yielded: the worker cannot have acknowledged IO.
  const first = { id: 0, payload: "a".repeat(60) };
  assert.equal(writer.record(first), true);
  assert.equal(writer.record({ id: 1, payload: "b".repeat(60) }), false);
  assert.ok(writer.status.bufferedBytes <= 128);
  assert.equal(writer.status.rejectedEvents, 1);
  await assert.rejects(writer.close(), /queue exceeded.*diagnostics incomplete/);
  assert.equal(await readFile(join(root, "events.jsonl"), "utf8"), JSON.stringify(first) + "\n");
});

test("pending heartbeats replace each other without building an unbounded write queue", async (t) => {
  const root = await directory(t);
  const writer = new DiagnosticFileWriter({ logPath: join(root, "events.jsonl"), snapshotPath: join(root, "live.json"), maxBufferedBytes: 64 });
  for (let generation = 0; generation < 1000; generation++) {
    assert.equal(writer.snapshot({ generation }), true);
    assert.ok(writer.status.bufferedBytes <= 64);
  }
  await writer.close();
  assert.equal(JSON.parse(await readFile(join(root, "live.json"), "utf8")).generation, 999);
});

test("a diagnostic IO error cannot reject an independent task, and is reported by close", async (t) => {
  const root = await directory(t);
  const parent = join(root, "not-a-directory");
  await writeFile(parent, "existing data");
  const writer = new DiagnosticFileWriter({ logPath: join(parent, "events.jsonl") });
  const task = async () => {
    writer.record({ kind: "start" });
    await Promise.resolve();
    writer.record({ kind: "end" });
    return 42;
  };
  assert.equal(await task(), 42);
  await assert.rejects(writer.close(), /EEXIST|ENOTDIR/);
  assert.equal(await readFile(parent, "utf8"), "existing data");
});

test("existing measurement identities cannot be overwritten", async (t) => {
  const root = await directory(t);
  const logPath = join(root, "events.jsonl");
  await writeFile(logPath, "previous measurement\n");
  const writer = new DiagnosticFileWriter({ logPath });
  writer.record({ replacement: true });
  await assert.rejects(writer.close(), /EEXIST/);
  assert.equal(await readFile(logPath, "utf8"), "previous measurement\n");
});
