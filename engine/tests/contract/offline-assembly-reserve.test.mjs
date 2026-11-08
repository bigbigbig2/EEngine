import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import { scheduleOfflineAssembly } from "../../tools/offline-assembly-scheduler.mjs";

test("explicit small-scene reserve admits bounded work without changing the default", async (t) => {
  const MiB = 1024 ** 2;
  t.mock.method(os, "totalmem", () => 16 * 1024 * MiB);
  t.mock.method(os, "freemem", () => 2 * 1024 * MiB);
  const options = { concurrency: 1, memoryBudget: 768 * MiB, weight: () => 512 * MiB };
  const result = await scheduleOfflineAssembly(
    [7],
    { ...options, systemReserveBytes: 512 * MiB },
    async (value) => value * 2
  );
  assert.deepEqual(result, [14]);
  const abort = new AbortController();
  let waited = false;
  await assert.rejects(
    scheduleOfflineAssembly(
      [7],
      {
        ...options,
        signal: abort.signal,
        onWait: () => {
          waited = true;
          abort.abort(new Error("default reserve remains active"));
        }
      },
      async () => {
        throw new Error("must not admit");
      }
    ),
    /default reserve remains active/
  );
  assert.equal(waited, true);
  await assert.rejects(
    scheduleOfflineAssembly([], { ...options, systemReserveBytes: -1 }, async () => 0),
    /Invalid assembly system memory reserve/
  );
});
