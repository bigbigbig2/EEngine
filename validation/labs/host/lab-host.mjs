import {requireScopedAuthorization} from "../../../tools/execution-authorization.mjs";
import {fileURLToPath as authorizationFileURL} from "node:url";
// Shared startup for browser labs: a resident lab host when one is running,
// otherwise the classic cold start (own Vite server + own Chrome).
//
//   const lab = await openLab({ folder: "sponza", port, chrome: option("chrome", DEFAULT_CHROME) });
//   await lab.page.goto(`${lab.origin}/integrated/sponza/?performanceCapture=1&renderScale=1`);
//   ...
//   await lab.close();
//
// Host mode (validation/labs/host/host.mjs start): Vite servers and Chrome stay up
// between runs, so a run skips Vite startup, dependency optimisation, Chrome launch
// and cold module transforms. Every run still gets a NEW tab and loads the scene
// from scratch, so no page state (pose, lighting, GI history) leaks between runs.
// Vite keeps watching the sources, so edits are served on the next load.
//
// Selection: `host` option or EENGINE_LAB_HOST = auto (default: host if running) |
// off (always cold) | require (fail without a host).
import { createServer } from "../../node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const root = resolve(import.meta.dirname, "../../..");
export const HOST_STATE = resolve(root, ".local/lab-host/state.json");
export const DEFAULT_CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
// --force-high-performance-gpu: on hybrid-GPU laptops Chrome on Windows otherwise
// gives WebGPU the integrated adapter regardless of powerPreference.
// --enable-webgpu-developer-features: unquantised GPU timestamps; by default Chrome
// rounds them to ~65.5 us, which zeroes or inflates every short pass
// (docs/performance/README.md, "Chrome 时间戳量化").
export const CHROME_ARGS = Object.freeze([
  "--force-device-scale-factor=1",
  "--force-high-performance-gpu",
  "--enable-webgpu-developer-features"
]);

export const PROFILES = Object.freeze({ plain: () => ({ plugins: [] }) });

export function viteOptions(folder, profile, port, { watch = false } = {}) {
  const make = PROFILES[profile];
  if (!make) throw new Error(`unknown lab profile ${profile}`);
  return {
    configFile: resolve(root, "examples/vite.config.ts"),
    ...make(),
    clearScreen: false,
    logLevel: "warn",
    server: { hmr: false, host: "127.0.0.1", port, strictPort: true, fs: { allow: [root] },
      ...(watch ? {} : { watch: null }) }
  };
}

export function readHostState() {
  if (!existsSync(HOST_STATE)) return null;
  try { return JSON.parse(readFileSync(HOST_STATE, "utf8")); } catch { return null; }
}

export async function hostRequest(state, path, timeoutMs = 120000) {
  const response = await fetch(`${state.control}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  const body = await response.json();
  if (!response.ok) throw new Error(`lab host ${path}: ${body.error ?? response.status}`);
  return body;
}

async function liveHost() {
  const state = readHostState();
  if (!state) return null;
  try { await hostRequest(state, "/ping", 3000); return state; } catch { return null; }
}

// headed: a visible Chrome window of its own (never the shared lab host, whose
// Chrome is headless).
export async function openLab({ folder, profile = "plain", port = 4199, chrome = DEFAULT_CHROME, host, headed = false } = {}) {
  requireScopedAuthorization(authorizationFileURL(new URL("../../..",import.meta.url)));
  const mode = headed ? "off" : (host ?? process.env.EENGINE_LAB_HOST ?? "auto");
  if (!["auto", "off", "require"].includes(mode)) throw new Error(`EENGINE_LAB_HOST must be auto, off or require (got ${mode})`);
  const state = mode === "off" ? null : await liveHost();
  if (mode === "require" && !state) throw new Error("no lab host running; start it with: node validation/labs/host/host.mjs start");

  if (state) {
    const t0 = Date.now();
    const { port: hostPort } = await hostRequest(state, `/server?folder=${encodeURIComponent(folder)}&profile=${profile}`);
    const browser = await chromium.connectOverCDP(state.endpoint, { timeout: 20000 });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = await context.newPage();
    console.log(JSON.stringify({ stage: "lab", mode: "host", folder, profile, port: hostPort, ms: Date.now() - t0 }));
    let closed = false;
    return {
      mode: "host", page, browser, origin: `http://127.0.0.1:${hostPort}`, port: hostPort,
      chromeVersion: browser.version(), transport: "host",
      async close() {
        if (closed) return;
        closed = true;
        try { await page.close(); } catch {}
        // Disconnects this client only; the host owns the Chrome process.
        try { await browser.close(); } catch {}
      }
    };
  }

  const t0 = Date.now();
  const server = await createServer(viteOptions(folder, profile, port));
  await server.listen();
  let launched;
  try {
    launched = await launchChrome({ chromium, executablePath: chrome, headless: !headed, extraArgs: [...CHROME_ARGS] });
  } catch (error) {
    await server.close();
    throw error;
  }
  console.log(JSON.stringify({ stage: "lab", mode: "cold", folder, profile, port, ms: Date.now() - t0 }));
  return {
    mode: "cold", page: launched.page, browser: launched.browser, origin: `http://127.0.0.1:${port}`, port,
    chromeVersion: launched.chromeVersion, transport: launched.transport,
    async close() {
      await launched.close();
      await server.close();
    }
  };
}
