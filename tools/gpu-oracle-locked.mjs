#!/usr/bin/env node
// Public named-oracle entry. Existing diagnostic owners that already hold the
// machine GPU lock continue to call gpu-oracle.mjs directly, never this wrapper.
// Import into the same process so the lease covers browser setup, rendering,
// --keep-open and actual cleanup (no detached child can outlive this lease).
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireGpuLock } from "./ecp/gpu-lock.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export function inventoryOnly(args) {
  return args.length === 1 && ["--list", "--help", "-h"].includes(args[0]);
}

export async function runLockedOracle({
  args = process.argv.slice(2),
  repoRoot = root,
  acquire = acquireGpuLock,
  run = () => import("./gpu-oracle.mjs"),
  onExit = callback => { process.once("exit", callback); return () => process.off("exit", callback); },
} = {}) {
  if (inventoryOnly(args)) return run();
  const lease = await acquire({ repoRoot, owner: "named-gpu-oracle", waitMs: 0,
    command: ["node", "tools/gpu-oracle-locked.mjs", ...args].join(" ") });
  let released = false;
  const release = () => {
    if (!released) { released = true; lease.release(); }
  };
  // The underlying CLI uses process.exit for some validation paths and SIGINT
  // after it closes its own browser. Exit handling covers those paths too.
  let detach;
  try {
    detach = onExit(release);
    return await run();
  } finally {
    release();
    detach?.();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runLockedOracle(); }
  catch (error) { console.error(`Named GPU oracle not completed: ${error?.message ?? error}`); process.exitCode = 1; }
}
