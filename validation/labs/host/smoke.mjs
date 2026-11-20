// Smoke test for the resident lab host (no scene load, ~15 s):
//   node validation/labs/host/smoke.mjs
// Starts a host if none runs, attaches twice (the second attach must reuse the same
// Vite server and Chrome), checks that closing a lab tab leaves the host alive.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { hostRequest, openLab, readHostState, root } from "./lab-host.mjs";

const host = resolve(root, "validation/labs/host/host.mjs");
const node = (...a) => spawnSync(process.execPath, [host, ...a], { encoding: "utf8" });
const started = !readHostState();
if (started) node("start", "--idle=5");
const state = readHostState();
if (!state) throw new Error("host did not start");
const times = [];
for (let i = 0; i < 2; i++) {
  const t0 = Date.now();
  const lab = await openLab({ folder: "sponza", host: "require" });
  await lab.page.goto(`${lab.origin}/integrated/sponza/`, { waitUntil: "domcontentloaded" });
  const gpu = await lab.page.evaluate(async () => !!(await navigator.gpu?.requestAdapter()));
  await lab.close();
  times.push({ attachAndLoadMs: Date.now() - t0, webgpu: gpu, origin: lab.origin });
}
const ping = await hostRequest(state, "/ping");
console.log(JSON.stringify({ times, hostAliveAfterClose: !!ping.pid, openTabs: ping.openTabs, servers: ping.servers }, null, 2));
if (started) node("stop");
if (!ping.pid || ping.openTabs !== 0 || times[0].origin !== times[1].origin) process.exitCode = 1;
