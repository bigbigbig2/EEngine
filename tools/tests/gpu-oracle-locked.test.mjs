import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLockedOracle, inventoryOnly } from "../gpu-oracle-locked.mjs";
import { acquireGpuLock, readGpuLockStatus } from "../ecp/gpu-lock.mjs";

test("inventory is read-only and cannot accidentally opt a named run out of lock", async () => {
  for (const args of [["--list"], ["--help"], ["-h"]]) {
    assert.equal(inventoryOnly(args), true);
    assert.equal(await runLockedOracle({ args, acquire: () => assert.fail("inventory lock"), run: () => "list" }), "list");
  }
  for (const args of [[], ["t3-closed-cavity-furnace"], ["oracle", "--list"], ["--timeout", "--list"]]) assert.equal(inventoryOnly(args), false);
});

test("actual named work runs only inside the lease and releases once in both normal and failure paths", async () => {
  for (const failure of [false, true]) {
    const seen = [];
    const args = ["k-cal0-stream", "--json"];
    const work = runLockedOracle({ args, acquire: async options => {
      assert.equal(options.waitMs, 0); assert.match(options.command, /k-cal0-stream/);
      seen.push("acquire"); return { release: () => seen.push("release") };
    }, run: async () => {
      seen.push("run"); await Promise.resolve(); seen.push("complete");
      if (failure) throw new Error("fixture"); return 42;
    }, onExit: fn => { seen.push("exit hook"); return () => { seen.push("detach"); fn(); }; } });
    if (failure) await assert.rejects(work, /fixture/); else assert.equal(await work, 42);
    assert.deepEqual(seen, ["acquire", "exit hook", "run", "complete", "release", "detach"]);
  }
});

test("an already held machine lock rejects the wrapper before the browser/oracle import", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "eengine-named-oracle-lock-")), old = process.env.EENGINE_GPU_LOCK;
  process.env.EENGINE_GPU_LOCK = join(tmp, "gpu-lock.json");
  try {
    const lease = await acquireGpuLock({ repoRoot: tmp, owner: "test existing owner" });
    try {
      await assert.rejects(runLockedOracle({ repoRoot: tmp, args: ["k-cal0-stream", "--json"], run: () => assert.fail("GPU owner bypassed") }), /GPU lock busy/);
      assert.equal(readGpuLockStatus(tmp).record.token, lease.token);
    } finally { lease.release(); }
  } finally {
    if (old === undefined) delete process.env.EENGINE_GPU_LOCK; else process.env.EENGINE_GPU_LOCK = old;
    // A unique, explicitly created temporary fixture. Never touch the real lock.
    rmSync(tmp, { recursive: true, force: true });
  }
});
