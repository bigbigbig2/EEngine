import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import { OFFLINE_SYSTEM_RESERVE_BYTES, scheduleOfflineAssembly } from "../../tools/offline-assembly-scheduler.mjs";

test("default reserve is fixed free memory, independent of total memory", async (t) => {
  const MiB = 1024 ** 2;
  assert.equal(OFFLINE_SYSTEM_RESERVE_BYTES, 512 * MiB);
  const total = t.mock.method(os, "totalmem", () => 64 * 1024 * MiB);
  const free = t.mock.method(os, "freemem", () => 1200 * MiB);
  const options = { concurrency: 1, memoryBudget: 768 * MiB, weight: () => 256 * MiB };
  // 1200 MiB free - 512 MiB reserve admits a 256 MiB small-model worker on any machine size.
  assert.deepEqual(await scheduleOfflineAssembly([7], options, async (value) => value * 2), [14]);
  total.mock.mockImplementation(() => 16 * 1024 * MiB);
  assert.deepEqual(await scheduleOfflineAssembly([7], options, async (value) => value * 2), [14]);
  // Below reserve + job the default still waits (never admits into the reserve).
  free.mock.mockImplementation(() => 700 * MiB);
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
  // An explicit reserve still overrides the default.
  assert.deepEqual(
    await scheduleOfflineAssembly([7], { ...options, systemReserveBytes: 256 * MiB }, async (value) => value * 2),
    [14]
  );
  await assert.rejects(
    scheduleOfflineAssembly([], { ...options, systemReserveBytes: -1 }, async () => 0),
    /Invalid assembly system memory reserve/
  );
});
