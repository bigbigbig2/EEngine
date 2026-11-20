// Resident lab host: keeps Chrome and the example Vite servers running between
// browser lab runs (see lab-host.mjs for how labs attach).
//
//   node validation/labs/host/host.mjs start [--idle=30]   start in the background (idle minutes before auto-exit)
//   node validation/labs/host/host.mjs status
//   node validation/labs/host/host.mjs stop
//
// One headless Chrome (CDP transport, same flags as the labs) and one Vite server
// per (example folder, profile), created on first use and kept with file watching
// on. The host exits by itself after --idle minutes without requests and without
// open lab tabs. State: .local/lab-host/state.json, log: .local/lab-host/host.log.
// GPU jobs stay serial: run one lab at a time against a host.
import { createServer as createViteServer } from "../../node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { CHROME_ARGS, DEFAULT_CHROME, HOST_STATE, PROFILES, hostRequest, readHostState, viteOptions } from "./lab-host.mjs";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { appendFileSync, mkdirSync, openSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const command = args[0] ?? "status";
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const self = fileURLToPath(import.meta.url);
const stateDir = dirname(HOST_STATE);
const print = (data) => console.log(JSON.stringify(data, null, 2));

async function alive() {
  const state = readHostState();
  if (!state) return null;
  try { return { state, ping: await hostRequest(state, "/ping", 3000) }; } catch { return null; }
}

if (command === "status") {
  const live = await alive();
  print(live ? { running: true, ...live.ping } : { running: false });
} else if (command === "stop") {
  const live = await alive();
  if (!live) { print({ running: false }); process.exit(0); }
  try { await hostRequest(live.state, "/stop", 30000); } catch {}
  for (let i = 0; i < 60 && readHostState(); i++) await new Promise((ok) => setTimeout(ok, 250));
  print({ stopped: true });
} else if (command === "start") {
  const live = await alive();
  if (live) { print({ running: true, alreadyRunning: true, ...live.ping }); process.exit(0); }
  rmSync(HOST_STATE, { force: true });
  mkdirSync(stateDir, { recursive: true });
  if (process.platform === "win32") {
    // Start-Process creates the host without inheriting this process's handles; a
    // plain detached spawn would inherit the caller's stdout pipe and keep the
    // calling shell (or agent tool) waiting until the host exits.
    const quote = (x) => `'${String(x).replaceAll("'", "''")}'`;
    const argList = [`"${self}"`, "serve", ...args.slice(1)].map(quote).join(",");
    const ps = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Start-Process -WindowStyle Hidden -FilePath ${quote(process.execPath)} -ArgumentList @(${argList})`], { stdio: "ignore", windowsHide: true });
    if (ps.status !== 0) { console.error("Start-Process failed"); process.exit(1); }
  } else {
    const out = openSync(resolve(stateDir, "host.log"), "a");
    spawn(process.execPath, [self, "serve", ...args.slice(1)], { detached: true, stdio: ["ignore", out, out] }).unref();
  }
  const deadline = Date.now() + 60000;
  for (;;) {
    const now = await alive();
    if (now) { print({ running: true, started: true, ...now.ping }); break; }
    if (Date.now() > deadline) { console.error(`lab host did not start; see ${resolve(stateDir, "host.log")}`); process.exitCode = 1; break; }
    await new Promise((ok) => setTimeout(ok, 300));
  }
} else if (command === "serve") {
  await serve();
} else {
  console.error("usage: host.mjs start [--idle=30] | status | stop");
  process.exitCode = 2;
}

function freePort() {
  return new Promise((ok, fail) => {
    const s = createNetServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}

async function serve() {
  const idleMs = Number(option("idle", "30")) * 60000;
  const startedAt = Date.now();
  mkdirSync(stateDir, { recursive: true });
  const logFile = resolve(stateDir, "host.log");
  // The host has no console (Start-Process, hidden): log straight to the file.
  const log = (stage, data = {}) => appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), stage, ...data }) + "\n");
  process.on("uncaughtException", (error) => { log("crash", { error: String(error?.stack ?? error) }); rmSync(HOST_STATE, { force: true }); process.exit(1); });
  process.on("unhandledRejection", (error) => log("unhandled", { error: String(error?.stack ?? error) }));
  const chrome = await launchChrome({ chromium, executablePath: option("chrome", DEFAULT_CHROME), headless: true,
    transport: "cdp", extraArgs: [...CHROME_ARGS] });
  log("chrome", { version: chrome.chromeVersion, endpoint: chrome.endpoint });
  const servers = new Map(); // "folder|profile" -> { port, server } or a pending promise
  let lastActivity = Date.now();
  let stopping = false;

  async function ensureServer(folder, profile) {
    if (!/^[\w.-]+$/.test(folder) || !PROFILES[profile]) throw new Error(`bad folder/profile ${folder}/${profile}`);
    const key = `${folder}|${profile}`;
    if (!servers.has(key)) {
      servers.set(key, (async () => {
        const port = await freePort();
        const server = await createViteServer(viteOptions(folder, profile, port, { watch: true }));
        await server.listen();
        log("vite", { folder, profile, port });
        return { port, server };
      })().catch((error) => { servers.delete(key); throw error; }));
    }
    return servers.get(key);
  }

  async function shutdown(reason) {
    if (stopping) return;
    stopping = true;
    log("stop", { reason });
    rmSync(HOST_STATE, { force: true });
    for (const entry of servers.values()) { try { await (await entry).server.close(); } catch {} }
    await chrome.close();
    http.close();
    setTimeout(() => process.exit(0), 200).unref();
  }

  const http = createHttpServer(async (req, res) => {
    lastActivity = Date.now();
    const url = new URL(req.url, "http://127.0.0.1");
    const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    try {
      if (url.pathname === "/ping") {
        const ready = await Promise.all([...servers.entries()].map(async ([key, entry]) => [key, (await entry).port]));
        return reply(200, { pid: process.pid, uptimeS: Math.round((Date.now() - startedAt) / 1000), chrome: chrome.chromeVersion,
          endpoint: chrome.endpoint, servers: Object.fromEntries(ready), openTabs: Math.max(0, chrome.context.pages().length - 1),
          idleExitMin: idleMs / 60000 });
      }
      if (url.pathname === "/server") {
        const entry = await ensureServer(url.searchParams.get("folder") ?? "", url.searchParams.get("profile") ?? "gi-visual");
        return reply(200, { port: entry.port });
      }
      if (url.pathname === "/stop") { reply(200, { stopping: true }); return shutdown("request"); }
      reply(404, { error: "unknown route" });
    } catch (error) {
      reply(500, { error: String(error?.message ?? error) });
    }
  });
  await new Promise((ok) => http.listen(0, "127.0.0.1", ok));
  const control = `http://127.0.0.1:${http.address().port}`;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(`${HOST_STATE}.tmp`, JSON.stringify({ pid: process.pid, control, endpoint: chrome.endpoint, startedAt: new Date(startedAt).toISOString() }, null, 2));
  renameSync(`${HOST_STATE}.tmp`, HOST_STATE);
  log("ready", { control, idleMin: idleMs / 60000 });

  // Idle exit: no request for idleMs and no lab tab open (the host keeps one blank tab).
  setInterval(() => {
    const busy = chrome.context.pages().length > 1;
    if (busy) lastActivity = Date.now();
    else if (Date.now() - lastActivity > idleMs) void shutdown("idle");
  }, 15000).unref();
  chrome.onProcessExit?.(() => void shutdown("chrome exited"));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void shutdown(signal));
}
