import { scopedEntry,requireScopedAuthorization } from "../execution-authorization.mjs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

/**
 * Machine-wide GPU lock file (refactoring plan V2 §1.2 / §2.6). One path for every worktree of this machine, so
 * two worktrees can never hold the GPU at the same time; the former `<worktree>/.local/gpu-lock.json` only
 * serialised processes of one worktree. `EENGINE_GPU_LOCK` overrides the path (tests, unusual hosts); the
 * effective path is recorded in run receipts. `repoRoot` is kept for API compatibility and is NOT part of the path.
 */
export function gpuLockPath(_repoRoot) {
  const override = process.env.EENGINE_GPU_LOCK;
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".eengine", "gpu-lock.json");
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function readGpuLockStatus(repoRoot) {
  const lockFile = gpuLockPath(repoRoot);
  if (!fs.existsSync(lockFile)) {
    return { locked: false, stale: false, lockFile, record: null };
  }
  try {
    const raw = fs.readFileSync(lockFile, "utf8");
    const record = JSON.parse(raw);
    const alive = isProcessAlive(record?.pid);
    return {
      locked: alive,
      stale: !alive,
      lockFile,
      record
    };
  } catch {
    return { locked: false, stale: true, lockFile, record: null };
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquire the machine-wide exclusive GPU lock (see gpuLockPath).
 * Recovers automatically from dead PIDs (stale locks) and never races on creation (`wx`).
 */
export async function acquireGpuLock({
  repoRoot,
  owner = "ecp-daemon",
  waitMs = 0,
  pollMs = 200,
  command = process.argv.join(" ")
}) {
  const entry=scopedEntry(repoRoot??process.cwd());
  if(entry&&/^(tools|validation)\//.test(entry)&&!/\.test\.mjs$/.test(entry))requireScopedAuthorization(repoRoot??process.cwd());
  const lockFile = gpuLockPath(repoRoot);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const token = crypto.randomBytes(16).toString("hex");
  const deadline = Date.now() + Math.max(0, waitMs);

  while (true) {
    const payload = {
      owner,
      pid: process.pid,
      token,
      host: os.hostname(),
      repoRoot: repoRoot ? path.resolve(repoRoot) : null,
      acquiredAt: new Date().toISOString(),
      command
    };
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return {
        lockFile,
        token,
        record: payload,
        release() {
          return releaseGpuLock({ lockFile, token });
        }
      };
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      const status = readGpuLockStatus(repoRoot);
      if (status.stale) {
        try {
          fs.unlinkSync(lockFile);
          continue;
        } catch {
          // Another process may have already replaced it; retry below.
        }
      }
      if (Date.now() >= deadline) {
        const holder = status.record
          ? `owner=${status.record.owner} pid=${status.record.pid} worktree=${status.record.repoRoot ?? "?"} since=${status.record.acquiredAt}`
          : "unreadable lock file";
        throw new Error(
          `GPU lock busy (${lockFile}): held by ${holder}. Wait for the active GPU task to finish or stop it first.`
        );
      }
      await delay(pollMs);
    }
  }
}

export function releaseGpuLock(handle) {
  if (!handle || !handle.lockFile) {
    return false;
  }
  try {
    if (!fs.existsSync(handle.lockFile)) {
      return false;
    }
    const raw = fs.readFileSync(handle.lockFile, "utf8");
    const current = JSON.parse(raw);
    if (handle.token && current?.token && current.token !== handle.token) {
      return false;
    }
    fs.unlinkSync(handle.lockFile);
    return true;
  } catch {
    return false;
  }
}
