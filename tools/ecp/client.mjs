import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { isProcessAlive, readGpuLockStatus } from "./gpu-lock.mjs";

export const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
export const ECP_DIR = path.join(REPO_ROOT, ".local", "ecp");
export const STATE_PATH = path.join(ECP_DIR, "state.json");
export const DAEMON_LOG_PATH = path.join(ECP_DIR, "daemon.log");

export function readDaemonState() {
  if (!fs.existsSync(STATE_PATH)) {
    return null;
  }
  try {
    const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    if (!state || !state.url || !state.token) {
      return null;
    }
    return state;
  } catch {
    return null;
  }
}

export async function pingDaemon(state = readDaemonState(), timeoutMs = 2500) {
  if (!state) {
    return null;
  }
  if (state.pid && !isProcessAlive(state.pid)) {
    return null;
  }
  try {
    const res = await fetch(`${state.url}/ping`, {
      headers: { Authorization: `Bearer ${state.token}` },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      return null;
    }
    const json = await res.json();
    return { state, ping: json };
  } catch {
    return null;
  }
}

export async function startDaemon(options = {}) {
  const existing = await pingDaemon();
  if (existing) {
    return { alreadyRunning: true, ...existing };
  }
  fs.mkdirSync(ECP_DIR, { recursive: true });
  const daemonScript = path.join(REPO_ROOT, "tools", "ecp", "daemon.mjs");
  const args = [daemonScript];
  if (options.headed) {
    args.push("--headed");
  }
  if (options.port) {
    args.push("--port", String(options.port));
  }
  if (options.vitePort) {
    args.push("--vite-port", String(options.vitePort));
  }
  if (options.width) {
    args.push("--width", String(options.width));
  }
  if (options.height) {
    args.push("--height", String(options.height));
  }
  if (options.idleMinutes !== undefined) {
    args.push("--idle-min", String(options.idleMinutes));
  }
  if (options.chrome) {
    args.push("--chrome", String(options.chrome));
  }

  const outFd = fs.openSync(DAEMON_LOG_PATH, "w");
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ["ignore", outFd, outFd],
      windowsHide: !options.headed
    });
    child.unref();
  } finally {
    fs.closeSync(outFd);
  }

  const deadline = Date.now() + (options.timeoutMs ?? 45000);
  while (Date.now() < deadline) {
    const live = await pingDaemon(readDaemonState(), 2000);
    if (live && live.state.pid === child.pid) {
      return { alreadyRunning: false, ...live };
    }
    if (!isProcessAlive(child.pid)) {
      const log = fs.existsSync(DAEMON_LOG_PATH) ? fs.readFileSync(DAEMON_LOG_PATH, "utf8") : "";
      throw new Error(`ECP daemon exited prematurely (pid ${child.pid}). Log:\n${log.slice(-2000)}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const log = fs.existsSync(DAEMON_LOG_PATH) ? fs.readFileSync(DAEMON_LOG_PATH, "utf8") : "";
  throw new Error(`Timed out waiting for ECP daemon to become ready. Log:\n${log.slice(-2000)}`);
}

export async function stopDaemon() {
  const live = await pingDaemon();
  if (!live) {
    // Clean stale state file if process is dead.
    const stale = readDaemonState();
    if (stale && (!stale.pid || !isProcessAlive(stale.pid))) {
      try {
        fs.unlinkSync(STATE_PATH);
      } catch {}
    }
    return { stopped: false, wasRunning: false, gpuLock: readGpuLockStatus(REPO_ROOT) };
  }
  try {
    await fetch(`${live.state.url}/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${live.state.token}` },
      signal: AbortSignal.timeout(5000)
    });
  } catch {}
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && isProcessAlive(live.state.pid)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (isProcessAlive(live.state.pid)) {
    try {
      process.kill(live.state.pid, "SIGTERM");
    } catch {}
  }
  return {
    stopped: true,
    wasRunning: true,
    pid: live.state.pid,
    gpuLock: readGpuLockStatus(REPO_ROOT)
  };
}

export async function daemonRpc(domain, action, args = {}, options = {}) {
  let live = await pingDaemon();
  if (!live) {
    if (options.autoStart !== false) {
      live = await startDaemon(options.startOptions || {});
    } else {
      throw new Error("ECP daemon is not running. Start it with: node tools/ecp.mjs start");
    }
  }
  const res = await fetch(`${live.state.url}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${live.state.token}`
    },
    body: JSON.stringify({ domain, action, args }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 180000)
  });
  const body = await res.json();
  if (!res.ok || !body.ok) {
    throw new Error(body?.error || `ECP RPC failed (${res.status})`);
  }
  return body.result;
}
