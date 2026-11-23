import assert from "node:assert/strict";
import test from "node:test";
import { scheduleOfflineAssembly } from "../../tools/offline-assembly-scheduler.mjs";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";
import { mkdtemp, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const deferred = () => {
  let resolve;
  const promise = new Promise((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
};

test("one geometry producer reuses bounded workspaces without overwriting earlier committed payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "geometry-producer-workspaces-"));
  const store = new AssetCompilerStore(root), producer = await store.acquireGeometryProducer(2);
  const workspaces = new Set(), actions = [];
  try {
    for (let index = 0; index < 12; index++) {
      const action = await store.action({ stage: "geometry-workspace-contract", inputs: [index], recipe: {} }, async (work) => {
        workspaces.add(work);
        await writeFile(join(work, "domain.oelod"), Buffer.alloc(1024, index));
        return { files: ["domain.oelod"] };
      }, { deferCommit: true, producer });
      actions.push(action);
    }
    assert.ok(workspaces.size <= 2);
    await store.flush();
    for (let index = 0; index < actions.length; index++) {
      const blob = actions[index].outputs[0];
      assert.deepEqual(await store.readBlob(blob.id, blob.bytes), Buffer.alloc(1024, index));
    }
  } finally { await producer.close(); }
  assert.deepEqual(await readdir(join(root, "locks")), []);
  assert.deepEqual(await readdir(join(root, "work")), []);
  await assert.rejects(store.action({ stage: "geometry-after-close" }, () => assert.fail(), { producer }), /live exclusive producer/);
});

test("consuming a sealed dependency does not force unrelated pending output to commit", async () => {
  const root = await mkdtemp(join(tmpdir(), "geometry-sealed-dependency-"));
  const store = new AssetCompilerStore(root);
  const sealed = await store.putBytes(Buffer.from("sealed dependency"));
  const pending = await store.action({ stage: "geometry-pending-output", inputs: [], recipe: {} }, async (work) => {
    await writeFile(join(work, "domain.oelod"), Buffer.from("pending output"));
    return { files: ["domain.oelod"] };
  }, { deferCommit: true });
  assert.equal(await store.hasAction(pending.key), false);
  await store.extent(sealed.id, sealed.bytes);
  assert.equal(await store.hasAction(pending.key), false, "a dependency read cannot publish a different stage");
  const output = pending.outputs[0];
  await store.extent(output.id, output.bytes);
  assert.equal(await store.hasAction(pending.key), true, "consuming the pending extent seals its own batch");
});

test("active memory is not subtracted again from live free memory", async () => {
  let free = 800,
    active = 0,
    peak = 0;
  const both = deferred();
  const result = await scheduleOfflineAssembly(
    [0, 1],
    {
      concurrency: 2,
      memoryBudget: 600,
      weight: () => 300,
      memory: { totalmem: () => 1000, freemem: () => free },
      // Synthetic byte units: the fixed default reserve (512 MiB) would exceed them.
      systemReserveBytes: 180
    },
    async (value) => {
      free -= 300;
      peak = Math.max(peak, ++active);
      if (active === 2) both.resolve();
      await both.promise;
      free += 300;
      active--;
      return value;
    }
  );
  assert.equal(peak, 2);
  assert.deepEqual(result, [0, 1]);
});

test("compute handoff overlaps storage but cannot exceed output bytes/tasks", async () => {
  const gates = [deferred(), deferred(), deferred()];
  const twoStarted = deferred(),
    thirdStarted = deferred();
  const started = [];
  const run = scheduleOfflineAssembly(
    [0, 1, 2],
    {
      concurrency: 1,
      memoryBudget: 1,
      weight: () => 1,
      outputBudget: 6,
      outputTasks: 3,
      outputWeight: () => 3
    },
    async (value, _index, _signal, _bytes, handoff) => {
      started.push(value);
      handoff();
      handoff(); // returning a lease twice cannot manufacture credit
      if (started.length === 2) twoStarted.resolve();
      if (started.length === 3) thirdStarted.resolve();
      await gates[value].promise;
      return value;
    }
  );
  await twoStarted.promise;
  assert.deepEqual(started, [0, 1]);
  gates[0].resolve();
  await thirdStarted.promise;
  gates[1].resolve();
  gates[2].resolve();
  assert.deepEqual(await run, [0, 1, 2]);
});

test("failure after compute handoff cancels admission and drains storage siblings", async () => {
  const both = deferred();
  let entered = 0,
    drained = false;
  await assert.rejects(
    scheduleOfflineAssembly(
      [0, 1, 2],
      {
        concurrency: 1,
        memoryBudget: 1,
        weight: () => 1,
        outputBudget: 2,
        outputTasks: 2,
        outputWeight: () => 1
      },
      async (value, _index, signal, _bytes, handoff) => {
        entered++;
        handoff();
        if (value === 0) {
          await both.promise;
          throw new Error("storage failure");
        }
        assert.equal(value, 1);
        both.resolve();
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        drained = true;
      }
    ),
    /storage failure/
  );
  assert.equal(entered, 2);
  assert.equal(drained, true);
});
