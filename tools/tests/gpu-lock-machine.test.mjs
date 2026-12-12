// Machine-wide GPU lock (refactoring plan V2 §1.2 / §2.6, A1): two worktrees with different roots must exclude
// each other. CPU-only fixture; the real lock path is never touched (EENGINE_GPU_LOCK points into a temp dir).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gpuLockPath } from "../ecp/gpu-lock.mjs";

const LOCK_MODULE = pathToFileURL(resolve(import.meta.dirname, "../ecp/gpu-lock.mjs")).href;

test("the default lock path does not depend on the worktree root", () => {
  const saved = process.env.EENGINE_GPU_LOCK;
  delete process.env.EENGINE_GPU_LOCK;
  try {
    const a = gpuLockPath("D:/code/EEngine - 副本");
    const b = gpuLockPath("D:/code/EEngine-worktrees/scgi-lab");
    assert.equal(a, b);
    assert.equal(a, join(homedir(), ".eengine", "gpu-lock.json"));
    assert.ok(!a.includes(".local"), "no per-worktree .local lock");
  } finally {
    if (saved === undefined) delete process.env.EENGINE_GPU_LOCK;
    else process.env.EENGINE_GPU_LOCK = saved;
  }
});

test("two processes with different roots: only one holds the lock; release hands it over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ee-gpulock-"));
  const lockFile = join(dir, "gpu-lock.json");
  const env = { ...process.env, EENGINE_GPU_LOCK: lockFile };
  const holderSrc = `import { acquireGpuLock } from ${JSON.stringify(LOCK_MODULE)};
const h = await acquireGpuLock({ repoRoot: process.argv[1], owner: "fixture-a" });
console.log("held " + h.lockFile);
process.stdin.resume();
process.stdin.on("end", () => { h.release(); console.log("released"); process.exit(0); });`;
  const tryOnce = (root) => spawnSync(process.execPath, ["--input-type=module", "-e", `import { acquireGpuLock } from ${JSON.stringify(LOCK_MODULE)};
try { const h = await acquireGpuLock({ repoRoot: process.argv[1], owner: "fixture-b", waitMs: 0 }); h.release(); console.log("acquired"); }
catch (e) { console.log("busy " + e.message); process.exitCode = 9; }`, root], { env, encoding: "utf8" });
  const a = spawn(process.execPath, ["--input-type=module", "-e", holderSrc, join(dir, "worktree-a")], { env, stdio: ["pipe", "pipe", "pipe"] });
  try {
    let out = "";
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`holder did not acquire: ${out}`)), 15_000);
      a.stdout.on("data", (d) => { out += d; if (out.includes("held")) { clearTimeout(timer); res(); } });
      a.on("exit", (c) => { clearTimeout(timer); rej(new Error(`holder exited ${c}: ${out}`)); });
    });
    assert.ok(out.includes(lockFile), "holder used the overridden machine path");
    const b = tryOnce(join(dir, "worktree-b"));
    assert.equal(b.status, 9, b.stdout + b.stderr);
    assert.match(b.stdout, /GPU lock busy/);
    assert.match(b.stdout, /worktree-a/, "the busy message names the holding worktree");
    a.removeAllListeners("exit");
    const exited = new Promise((res) => a.on("exit", res));
    a.stdin.end();
    await exited;
    assert.ok(!existsSync(lockFile), "released lock file is removed");
    const c = tryOnce(join(dir, "worktree-b"));
    assert.equal(c.status, 0, c.stdout + c.stderr);
    assert.match(c.stdout, /acquired/);
  } finally {
    a.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
